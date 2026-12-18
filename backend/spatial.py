"""PE-RM only. Images are re-opened from the owning generated video's verified PTS index."""
import base64
import hashlib
import hmac
import json
import secrets
import re
import threading
import time

from spatial_reference import distill_reference
from spatial_policy import load_policy, SHA256 as POLICY_HASH
from spatial_rules import (PRE_SLIM_V2_HASH, PRE_DEFAULT_V2_HASH, PRE_VIEWPOINT_V2_HASH, PRE_DISAPPEARANCE_V2_HASH, V1_PROMPT_HASH, snapshot,
                           PRE_SUPPLEMENT_PROMPT_HASH, SINGLE_ITEM_PROMPT_HASH, MULTI_ITEM_PROMPT_HASH,
                           PRE_LABEL_TIE_PROMPT_HASH)
from spatial_guard import comparison_warnings, audit, require, exact, nonempty
from decode import digest
from extract import ensure_discrete_frames
from providers import Control, Stopped, call_single_model, image_part, load_raw_config, send_https, text_part, thinking_levels

_lock = threading.Lock()
_active = {}
_cancelled = {}


def pair_eligible(videos):
    return ({v['id'] for v in videos} == {'A','B'}
            and len({v['up']['original'] for v in videos}) == 1)


def prepare(req):
    require('upPrompt' not in req and 'includeUp' not in req, '旧版全局 UP 已停用，请重载插件')
    require(nonempty(req.get('question')), '缺少题目绑定')
    sources = set()
    videos = req.get('videos')
    require(isinstance(videos, list) and videos, '请确认待评视频')
    ids, cards, keys = set(), set(), set()
    for v in videos:
        require(isinstance(v, dict) and v.get('role') == 'generated' and v.get('checked') is True,
                '仅接受人工已完整检查的生成视频')
        vid = v.get('id')
        require(isinstance(vid, str) and re.fullmatch(r'[A-Z]|[0-9]{1,4}', vid) and vid not in ids,
                '视频标识重复或未确认')
        ids.add(vid)
        source = v.get('source')
        require(nonempty(source) and source not in sources, '视频来源为空或重复')
        sources.add(source)
        up = v.get('up')
        exact(up, 'videoId source original')
        require(up['videoId'] == vid and up['source'] == source and (up['original'] is None or nonempty(up['original'])),
                'UP 缺失标记或视频归属不符')
        require(isinstance(v.get('cards'), list), '缺少问题列表')
        for card in v['cards']:
            require(isinstance(card, dict) and card.get('videoId') == vid and nonempty(card.get('id'))
                    and '.' not in card['id'] and card['id'] not in cards and nonempty(card.get('description'))
                    and isinstance(card.get('timeRange'), str), '请检查卡片归属、编号和描述')
            cards.add(card['id'])
            frame_list = card.get('frames')
            require(isinstance(frame_list, list), '缺少佐证帧列表')
            seen = set()
            for frame in frame_list:
                offset = v.get('offset')
                require(isinstance(frame, dict) and frame.get('videoId') == vid and frame.get('key') == v.get('key')
                        and nonempty(v.get('key')) and type(offset) is int and offset in (0, 1)
                        and all(type(frame.get(k)) is int for k in ('frame', 'decodedFrame', 'pts'))
                        and frame['frame'] - offset == frame['decodedFrame'] >= 0
                        and frame.get('cardId') == card['id'] and frame['decodedFrame'] not in seen, '佐证帧与视频、帧基准不匹配')
                seen.add(frame['decodedFrame'])
        if v.get('key'):
            seed = v.get('seed')
            require(nonempty(seed) and re.fullmatch('[a-f0-9]{64}', seed)
                    and hashlib.sha256(f"{req['question']}:{source}:{seed}".encode()).hexdigest() == v['key'],
                    '缓存与本题视频来源不符，请重新同步')
            require(nonempty(v['key']) and v['key'] not in keys, '重复的视频缓存，请重新确认来源')
            keys.add(v['key'])
    return videos, len(cards)


def strategy(req):
    cfg = load_raw_config(spatial=True)
    policy = req.get('policy', {})
    require(isinstance(policy, dict), '缺少模型策略')
    key = policy.get('model')
    require(isinstance(key, str) and key in cfg['models'], '请重新选择空间模式模型')
    model = cfg['models'][key]
    require(req.get('authorized') is True and policy.get('endpoint') == model['url'], '请确认本项目数据允许发送至当前模型服务')
    require(policy.get('thinking') in thinking_levels(model), '思考程度无效')
    model['thinkingLevel'] = policy['thinking']
    for name, lo, hi in [('maxRetries', 0, 2), ('timeout', 10, 300)]:
        value = policy.get(name)
        require(type(value) is int and lo <= value <= hi, '请求策略无效')
        cfg[name] = value
    return cfg, key, model


def parts_for(cache, videos, cfg, model, ctrl, images=None):
    # Responses json_object checks input messages separately from instructions.
    parts = [text_part('请按空间一致性规则逐视频、逐卡判定，仅返回符合指定结构的 JSON 对象。')]
    parts.append(text_part({'pairEligible': pair_eligible(videos)}))
    # Put the exact shared text before changing card counts and images so repeat
    # requests can reuse a longer prefix. Keep the per-video originals for audit.
    owners = {}
    for v in videos:
        up = v['up']['original']
        if up is not None:
            owners.setdefault(up, []).append(v['id'])
    for up, ids in owners.items():
        if len(ids) > 1:
            parts.append(text_part({'videos': sorted(ids), 'UP': up, '用途': '仅列出的视频共用此完整参考文案'}))
    aliases = {}
    count = 0
    for video in videos:
        vid = video['id']
        parts.append(text_part({'video': vid, 'checked': True, 'cardCount': len(video['cards'])}))
        up = video['up']['original']
        if up is None or len(owners[up]) == 1:
            parts.append(text_part({'video': vid, 'UP': up, '用途': '完整原文，null 代表上下文缺失'}))
        numbers = {f['decodedFrame'] for c in video['cards'] for f in c['frames']}
        count += len(numbers)
        require(count <= cfg['maxImages'], '佐证帧超过本次模型上限，请精简后重试')
        if numbers:
            ctrl.check()
            folder = cache / 'generated' / video['key']
            meta = json.loads((folder / 'result.json').read_text(encoding='utf8'))
            require(digest(folder/'frames.json') == meta.get('indexHash') and
                    digest(folder/'video.mp4') == meta.get('sha256'), '视频或帧索引已变化，请重新同步')
            table, paths = ensure_discrete_frames(cache, 'generated', video['key'], sorted(numbers))
        sent = set()
        for card in video['cards']:
            ctrl.check()
            alias = 'c' + str(len(aliases) + 1)
            aliases[alias] = card['id']
            frames = []
            for f in card['frames']:
                n = f['decodedFrame']
                require(n in paths and table['frames'][n]['pts'] == f['pts'], '佐证帧越界或 PTS 不匹配')
                frames.append({'frame': f['frame'], 'seconds': table['timestamps'][n]})
            parts.append(text_part({'video': vid, 'id': alias, 'description': card['description'],
                                    'timeRange': card['timeRange'], 'frames': frames}))
            for f in card['frames']:
                n = f['decodedFrame']
                if n not in sent:
                    ctrl.check()
                    sent.add(n)
                    parts.append(text_part(f"视频{vid} 佐证帧 #{f['frame']}"))
                    image = image_part(paths[n], max(cfg['imageEdge'], model.get('imageEdge') or 0),
                                       detail=model.get('imageDetail'))
                    if images is not None:
                        jpeg = base64.b64decode(image['image_url']['url'].split(',', 1)[1], validate=True)
                        images.append(dict(video=vid, decodedFrame=n, png=digest(paths[n]),
                                           jpeg=hashlib.sha256(jpeg).hexdigest()))
                    parts.append(image)
    return parts, aliases


def budget(cfg, model, prefix, parts, count):
    # Conservative byte bound for text and explicit image/output reserves. Never slice input.
    from providers import request_options
    options = request_options(model)
    base = max(int(options.get(k) or 0) for k in ('max_tokens','max_completion_tokens','max_output_tokens'))
    limit = max(base, 4096) + 900 * count
    estimate = len(prefix.encode()) + sum(len(p['text'].encode()) if 'text' in p else 4096 for p in parts)
    require(estimate + limit + 1024 <= int(model.get('contextWindow', 128000)) and limit <= 65536,
            '完整规则与输入超出上下文安全预算，已停止，未截断 UP 或规则。请减少佐证或分批按视频判定')
    opts = dict(model.get('options', {}))
    for k in ('max_tokens','max_completion_tokens','max_output_tokens'):
        opts.pop(k, None)
    model['options'] = dict(opts, max_tokens=limit)


def restore_ids(raw, aliases):
    exact(raw, 'videos comparison')
    def restore(key):
        require(nonempty(key), '缺少问题编号')
        base, dot, suffix = key.partition('.')
        require(base in aliases and (not dot or re.fullmatch(r'[1-9][0-9]*', suffix)), '模型引用未知问题编号')
        return aliases[base] + dot + suffix
    require(isinstance(raw['videos'], list), '视频结构错误')
    for row in raw['videos']:
        require(isinstance(row, dict) and isinstance(row.get('items'), list), '卡片结构错误')
        for i in row['items']:
            require(isinstance(i, dict), '问题结构错误')
            i['id'] = restore(i.get('id'))
            if i.get('duplicateOf') is not None:
                i['duplicateOf'] = restore(i['duplicateOf'])
    pair = raw['comparison']
    if pair is not None:
        require(isinstance(pair, dict) and isinstance(pair.get('basis'), list), '缺少比较依据列表')
        pair['basis'] = [restore(key) for key in pair['basis']]
    return raw


def seal(cache, req, report):
    # Local integrity tag for restored reports and copy/edit. No work data written here.
    path = cache / 'spatial-v4.key'
    with _lock:
        cache.mkdir(parents=True, exist_ok=True)
        if not path.exists():
            with path.open('xb') as f:
                f.write(secrets.token_bytes(32))
        key = path.read_bytes()
    require(len(key) == 32, '本地结果校验密钥异常')
    # JSON numbers round-trip through JavaScript without a float/integer distinction.
    normalized = {**report, **{k: str(float(report[k])) for k in ('elapsedSeconds','costYuan')
                              if type(report.get(k)) in (int,float)}}
    body = json.dumps([req['question'], req['videos'], normalized], sort_keys=True, ensure_ascii=False,
                      separators=(',', ':'), allow_nan=False).encode()
    return hmac.digest(key, body, 'sha256').hex()


def check_output(videos, raw, refs, aliases=None, *, legacy=False, old_items=False):
    try:
        if aliases is not None:
            restore_ids(raw, aliases)
        audit(videos, raw, pair_eligible(videos), refs, legacy=legacy, old_items=old_items)
    except ValueError as exc:
        # Never use arbitrary words from model field names as rule identifiers.
        match = re.match(r'^(?:\w+ 第\d+条 · )?([A-Z]+\d*) ', str(exc))
        ref = refs.get(match[1]) if match else None
        detail = (f"{ref['location']}\n{ref['quote']}" if ref else '输出协议或证据链校验失败')
        raise ValueError(f"已拦截 · {exc}。请核对后重试或人工复核。\n{detail}") from exc

def checked_report(cache, req, raw, meta, book, prompt_hash, aliases=None):
    videos = req['videos']
    check_output(videos, raw, book['refs'], aliases)
    require(snapshot()[2] == prompt_hash, '规则已变化，请重新生成')
    report = dict(meta, decisions=raw, warnings=comparison_warnings(raw['comparison']),
                  ruleVersion=book['version'], promptHash=prompt_hash,
                  missingUp=[v['id'] for v in videos if v['up']['original'] is None])
    return dict(report, seal=seal(cache, req, report))


def verify(cache, req, revise=False):
    videos, _ = prepare(req)
    book, _, ph = snapshot()
    v2_hashes = (ph, PRE_SLIM_V2_HASH, PRE_DEFAULT_V2_HASH, PRE_VIEWPOINT_V2_HASH, PRE_DISAPPEARANCE_V2_HASH)
    report = req.get('report')
    require(isinstance(report, dict) and report.get('ruleVersion') == req.get('ruleVersion') == book['version']
            and report.get('promptHash') in (*v2_hashes, V1_PROMPT_HASH, PRE_SUPPLEMENT_PROMPT_HASH, SINGLE_ITEM_PROMPT_HASH, MULTI_ITEM_PROMPT_HASH, PRE_LABEL_TIE_PROMPT_HASH),
            '规则或判定版本已过期，请重新生成')
    report = dict(report)
    tag = report.pop('seal', None)
    require(nonempty(tag) and tag.isascii() and hmac.compare_digest(tag, seal(cache, req, report)),
            '结果未经校验、已被修改或与当前输入不符')
    # Only a verified signature over a known older prompt permits the v1 shape.
    legacy = report['promptHash'] not in v2_hashes
    check_output(videos, report['decisions'], book['refs'], legacy=legacy, old_items=report['promptHash'] != ph)
    if not legacy:
        require(report.get('warnings') == comparison_warnings(report['decisions']['comparison']),
                '比较条件提示与结果不符')
    if not revise:
        return dict(report, seal=tag)
    new = req.get('decisions')
    require(isinstance(new, dict), '缺少修订内容')
    check_output(videos, new, book['refs'])
    def sources(decisions):
        return [(i['id'], i['observation']) for row in decisions['videos'] for i in row['items']]
    require(sources(new) == sources(report['decisions']), '修订不能改动原始问题分段')
    if new.get('comparison') is not None:
        body = json.dumps([tag, new], ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()
        require(req.get('reviewedComparison') == hashlib.sha256(body).hexdigest(), '修订后须重新核对当前比较及依据')
    return checked_report(cache, req, new, dict(report, edited=True), book, ph)


def fingerprint(value):
    encoded = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    return hashlib.sha256(encoded.encode()).hexdigest()


def fact_hash(videos, images):
    # Array order matters. Ignore random client IDs and local file/cache identifiers.
    inputs = [dict(video=v['id'], source=v['source'], up=v['up']['original'],
                   cards=[dict(description=c['description'], timeRange=c['timeRange'],
                               frames=[[f['frame'], f['decodedFrame'], f['pts']] for f in c['frames']])
                          for c in v['cards']]) for v in videos]
    return fingerprint([inputs, [i['png'] for i in images]])


def generate(cache, req, ctrl, transport=send_https):
    ctrl.check()
    videos, count = prepare(req)
    book, prefix, ph = snapshot()
    require(req.get('ruleVersion') == book['version'], '空间规则已更新或未加载，请刷新后重新生成')
    images = []
    trace = dict(protocol=fingerprint([book['pdfSha256'], book['sourceSha256'], POLICY_HASH, ph,
                                       'spatial-guard-v2']), images=images, body=None)

    def traced_send(model, body, timeout, control, ledger):
        trace.update(body=hashlib.sha256(body).hexdigest(), apiFormat=ledger['apiFormat'],
                     endpoint=fingerprint(model['url']))
        ledger['fingerprints'] = trace
        return transport(model, body, timeout, control, ledger)

    aliases = None
    if not count:
        trace['facts'] = fact_hash(videos, images)
        raw = dict(videos=[dict(id=v['id'], items=[]) for v in videos], comparison=None)
        if pair_eligible(videos):
            raw['comparison'] = dict(
                basis=[], mainRelation=dict(A='基本成立', B='基本成立'), extent=dict(A='未说明', B='未说明'),
                dispute=None, reason='A、B 均已完成人工检查，双方均无问题记录。按场景 1 判为相当。',
                gsb='相当', margin=0, scoreRef='M0')
        meta = dict(attempts=0, modelLabel='本地检查记录', elapsedSeconds=0, costYuan=0,
                    usage=dict(total_tokens=0, cached_tokens=0))
    else:
        cfg, key, model = strategy(req)
        parts, aliases = parts_for(cache, videos, cfg, model, ctrl, images)
        trace['facts'] = fact_hash(videos, images)
        trace['thinking'] = model['thinkingLevel']
        budget(cfg, model, prefix, parts, count)
        meta = call_single_model(cache, cfg, key, prefix, parts, request_id='pe_' + req['requestId'],
                                 card_count=count, control=ctrl, transport=traced_send, strict_json=True, spatial=True)
        ctrl.check()
        raw = meta.pop('parsed')
    meta['fingerprints'] = trace
    return checked_report(cache, req, raw, meta, book, ph, aliases)


def dispatch_spatial(cache, action, req):
    if action == '/spatial/reference':
        return distill_reference(req)
    if action in ('/spatial/rules', '/spatial/rules/rebuild'):
        return dict(snapshot(force=action.endswith('/rebuild'))[0], supplement=load_policy())
    if action in ('/spatial/verify', '/spatial/revise'):
        return verify(cache, req, action.endswith('/revise'))
    rid = req.get('requestId')
    require(isinstance(rid, str) and re.fullmatch(r'[a-zA-Z0-9_-]{1,80}', rid), '请求编号无效')
    with _lock:
        now = time.monotonic()
        for old in [k for k, expiry in _cancelled.items() if expiry < now]:
            del _cancelled[old]
        if action == '/spatial/stop':
            _cancelled[rid] = now + 60
            if rid in _active:
                _active[rid].stop()
            return {'stopped': True}
        require(action == '/spatial/generate' and rid not in _active, '无效或重复的空间请求')
        if rid in _cancelled:
            return {'cancelled': True}
        ctrl = _active[rid] = Control()
    try:
        return {'requestId': rid, 'report': generate(cache, req, ctrl)}
    except Stopped:
        return {'cancelled': True}
    finally:
        with _lock:
            del _active[rid]
