"""Single-model AI rule matcher and programmatic R2V V4 annotation formatter."""
from pathlib import Path
import re

from audio_quality import (
    analyze_local_audio,
    build_audio_integration_prompt,
    build_standalone_audio_rule_prompt,
    finalize_audio_inspection,
    format_local_report,
)
from extract import ensure_discrete_frames, load_frame_table
from providers import (
    Control,
    call_single_model,
    image_part,
    load_raw_config,
    send_https,
    text_part,
)
from rulebook import build_rule_prompt, load_rulebook

STATUS_ALIASES = {
    'report': 'report',
    '上报': 'report',
    '需上报': 'report',
    '通过': 'report',
    'ignore': 'ignore',
    '无需上报': 'ignore',
    '无问题': 'ignore',
    '不需上报': 'ignore',
    'confirm': 'confirm',
    '待确认': 'confirm',
    '无法判断': 'confirm',
}

UP_CONFLICT_NO_ISSUE_TEXT = '未发现明显的UP冲突'
UP_CONFLICT_UNAVAILABLE_TEXT = '当前页面未获取到UP，未执行UP冲突检测'
UP_CONFLICT_PREFIX = '检测到疑似 UP 冲突'


def build_up_conflict_integration_prompt() -> dict:
    return {
        'UP 提示词冲突检测要求（独立于问题卡片与音频检测）': (
            '请对上方提供的 UP 提示词文本自身做一次独立、逐项的内部自相矛盾核查，重点对照以下 5 类硬冲突：'
            '1) 总则/空间锁定 vs 分镜细则（如明确要求“从左向右行进 / 前后位置不颠倒 / 不换手 / 不出现某物”，但具体分镜的机位构图、行进方向或动作打破了该约定）；'
            '2) 人物/坐骑/道具绑定与物理位置关系（如不同角色各自绑定不同坐骑或道具，后文却串用、反超或出现物理高度/占位矛盾）；'
            '3) 原文对应与详细分镜的时间切分或核心设定前后打架（如同一分镜起止秒数不一致、时间断档）；'
            '4) 音频与台词约束自相矛盾（如开头要求无声/无BGM/无台词，后文却要求配乐、对话或口音等）；'
            '5) 同一镜头内场景、昼夜、人物数量、服装道具等硬约束前后互相否定。'
            '在顶层 JSON 中额外返回独立字段 "upConflict"，绝对不要为此在 "items" 或 "audioInspection" 中新增、拆分或修改任何条目。'
            '边界要求：仅检查 UP 文本自身的内部自相矛盾，不与视频画面或本地音频状态混淆；正常的剧情推进、时间推移、景别/转场变化（如白天过渡到黑夜、室内走到室外、动作递进）或合理细节补充不属于冲突，不得无中生有。'
            '若存在明确内部矛盾，hasConflict 设为 true，并用 1-2 句简洁客观的话指出最核心的冲突点；否则 hasConflict 设为 false、summary 为空字符串。'
            '格式：{"hasConflict":true或false,"summary":"具体冲突内容或空字符串"}'
        )
    }


def build_standalone_up_conflict_prompt() -> str:
    return '\n'.join([
        '你是一名严谨的 R2V 视频提示词（UP）冲突检测助手。请仅对 UP 提示词文本自身做逐项内部自相矛盾核查，重点对照 5 类硬冲突：',
        '1. 总则/空间锁定 vs 分镜细则（如要求“始终从左向右行进 / 前后位置不颠倒 / 不换手”，但后文机位构图、行进方向或动作打破了该锁定）。',
        '2. 人物/坐骑/道具绑定与物理位置关系（如不同主体绑定不同坐骑或道具，后文串用、反超或出现明显物理占位/高度矛盾）。',
        '3. 原文对应与详细分镜的时间切分或核心事件前后不一致（如同一镜头起止秒数打架、时间断档）。',
        '4. 音频与台词约束自相矛盾（如要求无声/无BGM/无台词，后文却要求配乐、对话或口音等）。',
        '5. 同一镜头内昼夜、场景、人物数量、服装道具等硬约束直接互相否定。',
        '【工作边界】',
        '1. 仅分析 UP 文本本身的内部指令矛盾，不臆测未提供的视频画面或音频内容。',
        '2. 正常的剧情推进、景别/转场变化、时间推移、动作递进或合理细节补充不属于冲突；无明确硬矛盾时必须返回 hasConflict=false，不得过度挑刺。',
        '3. 存在明显矛盾时，用 1-2 句简洁客观的话精准点出最核心的 1-2 处前后矛盾，不要输出多余解释。',
        '【严格 JSON 输出格式】',
        '只返回一个合法 JSON 对象：{"upConflict":{"hasConflict":true或false,"summary":"具体冲突内容（无冲突时为空字符串）"}}',
    ])


def finalize_up_conflict(up_prompt: str, raw_payload) -> dict:
    if not str(up_prompt or '').strip():
        return {
            'status': 'unavailable',
            'hasConflict': False,
            'summary': '',
            'displayText': UP_CONFLICT_UNAVAILABLE_TEXT,
        }
    obj = raw_payload if isinstance(raw_payload, dict) else {}
    has_conflict = obj.get('hasConflict') is True
    summary = ' '.join(str(obj.get('summary') or '').splitlines()).strip()
    summary = re.sub(r'\*\*|__|`|#+', '', summary).strip(' \t"“”\'‘’')
    summary = re.sub(r'^(?:检测到)?(?:疑似\s*)?UP\s*(?:提示词)?冲突[：:]\s*', '', summary, flags=re.I)
    summary = summary.rstrip(' \t；;。.，,').strip()
    if has_conflict and summary:
        return {
            'status': 'issue',
            'hasConflict': True,
            'summary': summary,
            'displayText': f'{UP_CONFLICT_PREFIX}：{summary}',
        }
    return {
        'status': 'pass',
        'hasConflict': False,
        'summary': '',
        'displayText': UP_CONFLICT_NO_ISSUE_TEXT,
    }


def normalize_rule_id(raw_id) -> str:
    s = str(raw_id or '').strip().upper()
    m = re.fullmatch(r'R0*(\d{1,2})', s)
    if not m:
        return ''
    return f"R{int(m.group(1)):02d}"


def clean_phenomenon(raw_text: str, dimension: str, subtype: str, severity: str, time_range: str) -> str:
    text = ' '.join(str(raw_text or '').splitlines()).strip()
    # Remove markdown formatting and outer quotes
    text = re.sub(r'\*\*|__|`|#+', '', text)
    text = text.strip(' \t"“”\'‘’')
    # Remove leading numbering or bullet points
    text = re.sub(r'^(?:(?:\d+|[一二三四五六七八九十]+)[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩]|[-•·*])\s*', '', text)
    # Remove accidental category-severity prefix if model echoed it
    exact_prefix = f'{dimension}-{subtype}（{severity}）'
    for candidate in (
        exact_prefix + '：',
        exact_prefix + ':',
        f'{dimension}-{subtype}({severity})：',
        f'{dimension}-{subtype}({severity}):',
    ):
        if text.startswith(candidate):
            text = text[len(candidate):].strip()
    text = re.sub(
        r'^[^：:\n]{2,18}-[^：:\n]{2,18}[（(](?:轻微|中等|严重)[）)]\s*[：:]\s*',
        '',
        text,
    )
    # Remove accidental duplicate leading time range
    tr = (time_range or '').strip()
    if tr and text.startswith(tr):
        text = text[len(tr):].lstrip(' ，,：:、')
    # Remove accidental trailing meta-disclaimers about static frames / verification
    text = re.sub(
        r'[（(][^）)]{0,40}(?:连续画面|连续视频|仅凭截图|证据不足|人工复核|无法验证|无法证明|需进一步确认)[^）)]{0,20}[）)]\s*$',
        '',
        text,
    )
    # Strip trailing punctuation; Chinese semicolon is added uniformly by formatter
    text = text.rstrip(' \t；;。.，,！!？?')
    return text.strip()


def format_annotation_line(dimension: str, subtype: str, severity: str, time_range: str, description: str) -> str:
    tr = ' '.join(str(time_range or '').split()).strip()
    desc = ' '.join(str(description or '').split()).strip().rstrip('；;。.，,')
    body = f'{tr} {desc}' if tr else desc
    return f'{dimension}-{subtype}（{severity}）：{body}；'


def validate_and_format_cards(book: dict, submitted_cards: list[dict], ai_payload: dict) -> dict:
    """
    Programmatically enforce R2V V4 rule constraints:
    - Never output extra cards not submitted by the human annotator.
    - Never use free-form AI category names; derive dimension & subtype strictly from legal ruleId.
    - Verify severity belongs to rule's allowedSeverities in V4 table.
    - Downgrade illegal/incomplete outputs to 'confirm' (待确认) rather than fabricating conclusions.
    """
    rules_by_id = book['rulesById']
    raw_items = ai_payload.get('items')
    if not isinstance(raw_items, list):
        raise ValueError('模型返回缺少 items 数组')

    submitted_ids = {str(c['cardId']) for c in submitted_cards}
    ai_by_card = {}
    dropped_extra = 0
    for entry in raw_items:
        if not isinstance(entry, dict):
            continue
        cid = str(entry.get('cardId') or '').strip()
        if cid not in submitted_ids:
            dropped_extra += 1
            continue
        if cid not in ai_by_card:
            ai_by_card[cid] = entry

    card_results = []
    formatted_lines = []

    for card in submitted_cards:
        cid = str(card['cardId'])
        time_range = str(card.get('timeRange') or '').strip()
        item = ai_by_card.get(cid)
        if not item:
            card_results.append({
                'cardId': cid,
                'status': 'confirm',
                'ruleId': '',
                'dimension': '',
                'subtype': '',
                'severity': '',
                'normalizedDescription': '',
                'formattedLine': '',
                'note': '模型未返回该问题卡片的判断，请人工确认',
            })
            continue

        raw_status = str(item.get('status') or '').strip().lower()
        status = STATUS_ALIASES.get(raw_status) or STATUS_ALIASES.get(str(item.get('status') or '').strip(), 'confirm')
        rule_id = normalize_rule_id(item.get('ruleId'))
        rule = rules_by_id.get(rule_id)
        severity = str(item.get('severity') or '').strip()
        note_text = ' '.join(str(item.get('note') or '').splitlines()).strip()

        if status == 'ignore':
            card_results.append({
                'cardId': cid,
                'status': 'ignore',
                'ruleId': '',
                'dimension': '',
                'subtype': '',
                'severity': '',
                'normalizedDescription': '',
                'formattedLine': '',
                'note': note_text or '依据 V4 规则属于正常表现或未达上报标准，无需上报',
            })
            continue

        if status == 'confirm':
            valid_hint_id = rule_id if rule else ''
            valid_hint_sev = severity if (rule and severity in rule['allowedSeverities']) else ''
            desc_hint = clean_phenomenon(
                item.get('normalizedDescription', ''),
                rule['dimension'] if rule else '',
                rule['subtype'] if rule else '',
                valid_hint_sev,
                time_range,
            )
            card_results.append({
                'cardId': cid,
                'status': 'confirm',
                'ruleId': valid_hint_id,
                'dimension': rule['dimension'] if rule else '',
                'subtype': rule['subtype'] if rule else '',
                'severity': valid_hint_sev,
                'normalizedDescription': desc_hint,
                'formattedLine': '',
                'note': note_text or '缺少规则判定所需的关键条件（如影响范围或受损程度信息），请人工补充或手动选定规则',
            })
            continue

        # status == 'report': strict programmatic validation
        if not rule:
            card_results.append({
                'cardId': cid,
                'status': 'confirm',
                'ruleId': '',
                'dimension': '',
                'subtype': '',
                'severity': '',
                'normalizedDescription': '',
                'formattedLine': '',
                'note': f"模型返回的规则编号 ({item.get('ruleId') or '空'}) 不在合法规则库 R01–R17 内，已转为待确认",
            })
            continue

        if severity not in rule['allowedSeverities']:
            allowed_str = ' / '.join(rule['allowedSeverities'])
            card_results.append({
                'cardId': cid,
                'status': 'confirm',
                'ruleId': rule['id'],
                'dimension': rule['dimension'],
                'subtype': rule['subtype'],
                'severity': '',
                'normalizedDescription': clean_phenomenon(
                    item.get('normalizedDescription', ''),
                    rule['dimension'],
                    rule['subtype'],
                    severity,
                    time_range,
                ),
                'formattedLine': '',
                'note': f"规则 {rule['id']}（{rule['subtype']}）仅允许严重程度 [{allowed_str}]，模型返回“{severity or '空'}”，已拦截并转为待确认",
            })
            continue

        clean_desc = clean_phenomenon(
            item.get('normalizedDescription', ''),
            rule['dimension'],
            rule['subtype'],
            severity,
            time_range,
        )
        if not clean_desc:
            card_results.append({
                'cardId': cid,
                'status': 'confirm',
                'ruleId': rule['id'],
                'dimension': rule['dimension'],
                'subtype': rule['subtype'],
                'severity': severity,
                'normalizedDescription': '',
                'formattedLine': '',
                'note': '模型未生成有效的问题现象描述，请人工补充确认',
            })
            continue

        line = format_annotation_line(rule['dimension'], rule['subtype'], severity, time_range, clean_desc)
        formatted_lines.append(line)
        # Preserve an optional contradiction reminder on 'report' cards without ever polluting formattedLine
        reminder = note_text[:140] if note_text else ''
        card_results.append({
            'cardId': cid,
            'status': 'report',
            'ruleId': rule['id'],
            'dimension': rule['dimension'],
            'subtype': rule['subtype'],
            'severity': severity,
            'normalizedDescription': clean_desc,
            'formattedLine': line,
            'note': reminder,
        })

    return {
        'formattedResult': '\n'.join(formatted_lines),
        'results': card_results,
        'droppedExtraCount': dropped_extra,
    }


def _merge_formatted_results(card_text: str, audio_inspection: dict | None) -> str:
    lines = [ln.strip() for ln in str(card_text or '').splitlines() if ln.strip()]
    if isinstance(audio_inspection, dict) and audio_inspection.get('status') == 'issue':
        for ln in str(audio_inspection.get('confirmedText') or '').splitlines():
            clean = ln.strip()
            if clean and clean not in lines:
                lines.append(clean)
    return '\n'.join(lines)


def annotate_question(
    cache_dir: Path,
    request_data: dict,
    *,
    control: Control | None = None,
    transport=send_https,
) -> dict:
    """
    Merge all user problem cards of one question into ONE single-model request.
    Only sends: V4 rules, optional UP prompt, user descriptions, and explicitly selected supporting frames.
    """
    ctrl = control or Control()
    ctrl.check()

    raw_cards = request_data.get('cards')
    if not isinstance(raw_cards, list):
        raise ValueError('请至少填写一张有效的问题卡片')

    active_cards = []
    for idx, c in enumerate(raw_cards, start=1):
        if not isinstance(c, dict):
            continue
        desc = str(c.get('description') or '').strip()
        if not desc:
            continue
        active_cards.append({
            'cardId': str(c.get('cardId') or f'card_{idx}'),
            'description': desc,
            'timeRange': str(c.get('timeRange') or '').strip(),
            'frames': c.get('frames') if isinstance(c.get('frames'), list) else [],
            'video': c.get('video') if isinstance(c.get('video'), dict) else None,
        })

    has_audio_ref = 'audioVideo' in request_data
    check_up_conflict = bool(request_data.get('checkUpConflict'))
    if not active_cards and not has_audio_ref and not check_up_conflict:
        raise ValueError('请在问题卡片中填写观察到的问题描述后再生成')

    local_audio = analyze_local_audio(cache_dir, request_data.get('audioVideo')) if has_audio_ref else None
    ctrl.check()

    cfg = load_raw_config()
    book = load_rulebook()
    req_id = str(request_data.get('requestId') or 'req')
    model_key = request_data.get('modelKey') or None
    up_prompt = str(request_data.get('upPrompt') or '').strip()

    audio_summary_part = (
        build_audio_integration_prompt(local_audio, has_up_prompt=bool(up_prompt))
        if local_audio else None
    )
    need_up_conflict_ai = bool(check_up_conflict and up_prompt)

    # Standalone 0-card lightweight check:
    # - Combines enabled audio basic inspection and/or UP self-conflict check into AT MOST ONE lightweight text-only AI call.
    # - If neither needs AI (e.g. clean audio & no UP, or UP conflict enabled with empty UP): 0 AI calls, 0 cost.
    if not active_cards:
        if not audio_summary_part and not need_up_conflict_ai:
            local_only_audio = format_local_report(local_audio, book) if local_audio is not None else None
            out_local = {
                'requestId': req_id,
                'modelKey': '',
                'modelId': '',
                'modelLabel': '本地检测',
                'attempts': 0,
                'elapsedSeconds': 0.0,
                'usage': {},
                'costYuan': 0.0,
                'formattedResult': _merge_formatted_results('', local_only_audio),
                'results': [],
                'droppedExtraCount': 0,
            }
            if local_only_audio is not None:
                out_local['audioInspection'] = local_only_audio
            if check_up_conflict:
                out_local['upConflict'] = finalize_up_conflict(up_prompt, None)
            return out_local

        standalone_parts = []
        if up_prompt:
            up_label = (
                '任务生成提示词_UP（用于核对音频要求与提示词前后冲突）'
                if (audio_summary_part and need_up_conflict_ai)
                else ('任务生成提示词_UP（仅供检测提示词内部冲突）' if need_up_conflict_ai else '任务生成提示词_UP（仅供核对音频要求）')
            )
            standalone_parts.append(text_part({up_label: up_prompt[:8000]}))
        if audio_summary_part:
            standalone_parts.append(text_part(audio_summary_part))
        if need_up_conflict_ai:
            standalone_parts.append(text_part(build_up_conflict_integration_prompt()))

        sys_prompt = (
            build_standalone_audio_rule_prompt(book)
            if audio_summary_part
            else build_standalone_up_conflict_prompt()
        )
        call_res = call_single_model(
            cache_dir,
            cfg,
            model_key,
            sys_prompt,
            standalone_parts,
            request_id=req_id,
            card_count=0,
            control=ctrl,
            transport=transport,
        )
        parsed = call_res['parsed']
        out_standalone = {
            'requestId': req_id,
            'modelKey': call_res['modelKey'],
            'modelId': call_res['modelId'],
            'modelLabel': call_res['modelLabel'],
            'attempts': call_res['attempts'],
            'elapsedSeconds': call_res['elapsedSeconds'],
            'usage': call_res['usage'],
            'costYuan': call_res['costYuan'],
            'formattedResult': '',
            'results': [],
            'droppedExtraCount': 0,
        }
        if local_audio is not None:
            if audio_summary_part:
                ai_audio = parsed.get('audioInspection') if isinstance(parsed.get('audioInspection'), dict) else parsed
                final_audio = finalize_audio_inspection(
                    local_audio,
                    ai_audio,
                    book,
                    has_up_prompt=bool(up_prompt),
                )
            else:
                final_audio = format_local_report(local_audio, book)
            out_standalone['audioInspection'] = final_audio
            out_standalone['formattedResult'] = _merge_formatted_results('', final_audio)
        if check_up_conflict:
            ai_conflict = parsed.get('upConflict') if isinstance(parsed.get('upConflict'), dict) else (
                parsed if not audio_summary_part else None
            )
            out_standalone['upConflict'] = finalize_up_conflict(up_prompt, ai_conflict)
        return out_standalone

    static_rule_text = build_rule_prompt(book)

    dynamic_parts = []
    if up_prompt:
        dynamic_parts.append(text_part({
            '任务生成提示词_UP（用于理解生成要求、创作意图、参考约束与规则豁免条件，非待检问题列表）': up_prompt[:8000]
        }))

    dynamic_parts.append(text_part(
        f'以下共 {len(active_cards)} 张人工观察问题卡片（人工已观看完整视频确认现象发生）。'
        '请以人工描述为事实前提，结合辅助参考帧（如有）识别主体、位置与视觉细节，'
        '严格依据 V4 规则判断上报价值、匹配分类与定级，并重构为专业简洁的标注说明；'
        '按 cardId 一一对应返回 JSON，禁止新增未提及问题：'
    ))

    selected_model_cfg = (cfg.get('models') or {}).get(model_key or cfg.get('activeModel') or '') or {}
    effective_image_edge = max(cfg['imageEdge'], int(selected_model_cfg.get('imageEdge') or 0))
    image_detail = selected_model_cfg.get('imageDetail') or None

    for card in active_cards:
        ctrl.check()
        cid = card['cardId']
        frame_nums = []
        frame_attachments = []

        if card['frames'] and card['video']:
            v_info = card['video']
            role = str(v_info.get('role') or 'generated')
            key = str(v_info.get('key') or '')
            offset = int(v_info.get('frameOffset') or 0)
            if key:
                table = load_frame_table(cache_dir, role, key)
                total = table['totalFrames']
                decoded_map = []
                seen = set()
                for raw_f in card['frames']:
                    f_int = int(raw_f) if not isinstance(raw_f, dict) else int(raw_f.get('frame'))
                    if f_int in seen:
                        continue
                    seen.add(f_int)
                    dec_idx = f_int - offset
                    if 0 <= dec_idx < total:
                        decoded_map.append((f_int, dec_idx))
                decoded_map.sort(key=lambda p: p[1])
                if decoded_map:
                    _, paths = ensure_discrete_frames(cache_dir, role, key, [d for _, d in decoded_map])
                    for user_f, dec_idx in decoded_map:
                        ts = table['timestamps'][dec_idx]
                        frame_nums.append({'frame': user_f, 'seconds': round(ts, 3)})
                        frame_attachments.append((
                            f'卡片 {cid} 辅助参考帧 #{user_f}（真实时间 {ts:.3f}s，用于识别主体/动作/位置与优化专业表达，不用于审核问题是否发生）',
                            paths[dec_idx],
                        ))

        card_payload = {
            'cardId': cid,
            'userTimeRange': card['timeRange'] or '未指定',
            'userDescription': card['description'],
            'selectedFrames': frame_nums,
        }
        if len(frame_nums) >= 2:
            card_payload['frameSpanSeconds'] = round(frame_nums[-1]['seconds'] - frame_nums[0]['seconds'], 3)
        dynamic_parts.append(text_part(card_payload))
        for caption, img_path in frame_attachments:
            dynamic_parts.append(text_part(caption))
            dynamic_parts.append(image_part(img_path, effective_image_edge, detail=image_detail))

    if audio_summary_part:
        dynamic_parts.append(text_part(audio_summary_part))
    if need_up_conflict_ai:
        dynamic_parts.append(text_part(build_up_conflict_integration_prompt()))

    call_res = call_single_model(
        cache_dir,
        cfg,
        model_key,
        static_rule_text,
        dynamic_parts,
        request_id=req_id,
        card_count=len(active_cards),
        control=ctrl,
        transport=transport,
    )
    parsed = call_res['parsed']
    validated = validate_and_format_cards(book, active_cards, parsed)
    out = {
        'requestId': req_id,
        'modelKey': call_res['modelKey'],
        'modelId': call_res['modelId'],
        'modelLabel': call_res['modelLabel'],
        'attempts': call_res['attempts'],
        'elapsedSeconds': call_res['elapsedSeconds'],
        'usage': call_res['usage'],
        'costYuan': call_res['costYuan'],
        **validated,
    }
    if local_audio is not None:
        audio_res = finalize_audio_inspection(
            local_audio,
            parsed.get('audioInspection'),
            book,
            has_up_prompt=bool(up_prompt),
        )
        out['audioInspection'] = audio_res
        out['formattedResult'] = _merge_formatted_results(out['formattedResult'], audio_res)
    if check_up_conflict:
        out['upConflict'] = finalize_up_conflict(up_prompt, parsed.get('upConflict'))
    return out
