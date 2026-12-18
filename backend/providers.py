"""Model-agnostic Chat Completions & Responses API client with socket-level cancellation, bounded retry, and prefix caching."""
import base64
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import select
import socket
import ssl
import threading
import time
from urllib.parse import urlsplit, urlunsplit

from dotenv import dotenv_values
from PIL import Image, ImageOps
from costs import breakdown
from decode import ROOT, dump

CONFIG_PATH = Path(__file__).with_name('ai_config.json')
ENV_PATH = ROOT / '.env'
MAX_ALLOWED_RETRIES = 2
RETRYABLE_HTTP = {429, 500, 502, 503, 504}
ENV_KEY_PATTERN = re.compile(r'^[A-Z][A-Z0-9_]{1,63}$')


class Stopped(Exception):
    pass


class Control:
    def __init__(self):
        self.event = threading.Event()
        self.lock = threading.Lock()
        self.sockets = set()

    def check(self):
        if self.event.is_set():
            raise Stopped('已停止生成')

    def stop(self):
        with self.lock:
            self.event.set()
            for sock in list(self.sockets):
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def wait(self, seconds: float):
        if self.event.wait(seconds):
            raise Stopped('已停止生成')


def env_map() -> dict[str, str]:
    vals = dotenv_values(ENV_PATH, encoding='utf-8-sig') if ENV_PATH.exists() else {}
    merged = dict(os.environ)
    for k, v in vals.items():
        if v is not None and str(v).strip() != '':
            merged[k] = str(v).strip()
    return {k: str(v).strip() for k, v in merged.items() if v is not None}


def _format_env_value(val: str) -> str:
    if any(ch in val for ch in (' ', '\t', '#', '"', "'", '=')):
        escaped = val.replace('\\', '\\\\').replace('"', '\\"')
        return f'"{escaped}"'
    return val


def save_env_keys(api_keys: dict[str, str], path: Path | None = None) -> None:
    """Persist API keys ONLY into local .env (never ai_config.json or browser extension storage)."""
    path = path or ENV_PATH
    cleaned: dict[str, str] = {}
    for raw_k, raw_v in api_keys.items():
        k = str(raw_k or '').strip()
        if not ENV_KEY_PATTERN.fullmatch(k):
            raise ValueError(f'无效的环境变量名: {k or "空"}')
        if raw_v is None:
            continue
        v = str(raw_v).strip()
        if not v:
            continue
        if '\n' in v or '\r' in v:
            raise ValueError(f'密钥 {k} 不能包含换行符')
        cleaned[k] = v
    if not cleaned:
        return

    existing_lines: list[str] = []
    if path.exists():
        existing_lines = path.read_text(encoding='utf-8-sig').splitlines()

    remaining = dict(cleaned)
    out_lines: list[str] = []
    assign_re = re.compile(r'^\s*(?:export\s+)?([A-Z][A-Z0-9_]{1,63})\s*=')
    for line in existing_lines:
        m = assign_re.match(line)
        if m and m.group(1) in remaining:
            key = m.group(1)
            out_lines.append(f'{key}={_format_env_value(remaining.pop(key))}')
        else:
            out_lines.append(line)
    for key, val in remaining.items():
        out_lines.append(f'{key}={_format_env_value(val)}')

    tmp = path.with_name(path.name + '.tmp')
    tmp.write_text('\n'.join(out_lines) + '\n', encoding='utf8')
    tmp.replace(path)


_config_lock = threading.RLock()


def _spatial_path():
    return CONFIG_PATH.with_name('ai_config.spatial.json')


def _spatial_env():
    return ENV_PATH.with_name('.env.spatial')


def _project_env(spatial):
    path = _spatial_env()
    if spatial and path.exists():
        return dotenv_values(path, encoding='utf-8-sig', interpolate=False)
    return env_map()


def load_raw_config(spatial=False) -> dict:
    path = _spatial_path() if spatial and _spatial_path().exists() else CONFIG_PATH
    cfg = json.loads(path.read_text(encoding='utf8'))
    cfg['maxRetries'] = min(max(0, int(cfg.get('maxRetries', 1))), MAX_ALLOWED_RETRIES)
    cfg['timeout'] = min(max(10, int(cfg.get('timeout', 60))), 300)
    cfg['imageEdge'] = min(max(256, int(cfg.get('imageEdge', 768))), 1536)
    cfg['maxImages'] = min(max(1, int(cfg.get('maxImages', 24))), 60)
    cfg['maxMiB'] = min(max(2, int(cfg.get('maxMiB', 20))), 48)
    return cfg


THINKING_LEVELS = {
    'gpt-6.2-sol': ('low', 'medium', 'high', 'xhigh', 'max'),
    'gpt-6.3-astra': ('low', 'medium', 'high', 'xhigh', 'max'),
    'gemini-4-hydrogen': ('low', 'medium', 'high', 'xhigh'),
    'gemini-4-neon': ('low', 'medium', 'high', 'xhigh'),
    'claude-opus-5-5': ('low', 'medium', 'high'),
    'claude-sonnet-5-5': ('low', 'medium', 'high'),
}
IMAGE_DETAILS = ('low', 'high', 'xhigh', 'auto')
API_FORMATS = ('chat_completions', 'responses', 'gemini_native', 'anthropic_messages')
REASONING_MAX_COMPLETION_MODELS = ('gpt-6.2-sol', 'gpt-6.3-astra')
GEMINI_THINKING_MODELS = ('gemini-4-hydrogen', 'gemini-4-neon')
CLAUDE_THINKING_MODELS = ('claude-opus-5-5', 'claude-sonnet-5-5')
RULE_PLACEMENTS = ('system', 'user')


def get_api_format(model: dict) -> str:
    fmt = model.get('apiFormat')
    return fmt if fmt in API_FORMATS else 'chat_completions'


def resolve_endpoint_url(raw_url: str, api_format: str, model_id: str = '') -> str:
    """Resolve either a base URL (e.g. https://apinebula.cc/v1) or a full endpoint URL to the target API path."""
    parts = urlsplit(str(raw_url or '').strip())
    path = (parts.path or '').rstrip('/')
    if api_format == 'gemini_native':
        if path.endswith(':generateContent'):
            resolved_path = path
        else:
            for suffix in ('/v1/chat/completions', '/v1/responses', '/v1/messages', '/chat/completions', '/responses', '/messages', '/v1beta', '/v1'):
                if path.endswith(suffix):
                    path = path[:-len(suffix)]
                    break
            resolved_path = f'{path}/v1beta/models/{model_id}:generateContent'
        return urlunsplit((parts.scheme, parts.netloc, resolved_path, parts.query, ''))
    if api_format == 'anthropic_messages':
        if path.endswith('/messages'):
            resolved_path = path
        else:
            for suffix in ('/chat/completions', '/responses'):
                if path.endswith(suffix):
                    path = path[:-len(suffix)]
                    break
            resolved_path = path + '/messages'
        return urlunsplit((parts.scheme, parts.netloc, resolved_path, parts.query, ''))
    target_suffix = '/responses' if api_format == 'responses' else '/chat/completions'
    other_suffixes = ('/chat/completions', '/messages') if api_format == 'responses' else ('/responses', '/messages')
    if path.endswith(target_suffix):
        resolved_path = path
    else:
        for other_suffix in other_suffixes:
            if path.endswith(other_suffix):
                path = path[:-len(other_suffix)]
                break
        resolved_path = path + target_suffix
    return urlunsplit((parts.scheme, parts.netloc, resolved_path, parts.query, ''))


def thinking_levels(model):
    # Unknown compatible endpoints keep their original options unless explicitly configured.
    return THINKING_LEVELS.get(model['id'], ('default', 'off', 'low', 'medium', 'high'))


def request_options(model):
    options = dict(model.get('options') or {})
    level = model.get('thinkingLevel', 'default')
    model_id = model['id']
    if level != 'default':
        if level not in thinking_levels(model):
            raise ValueError('该模型不支持所选思考程度')
        for key in ('enable_thinking', 'thinking_budget', 'reasoning_effort', 'thinking'):
            options.pop(key, None)
        enabled = level != 'off'
        options['reasoning_effort'] = level if enabled else 'none'
        if enabled and model_id in THINKING_LEVELS:
            # Leave room for reasoning on APIs that count it against the answer limit.
            if options.get('max_tokens') == 1200:
                options['max_tokens'] += {
                    'low': 2048,
                    'medium': 4096,
                    'high': 8192,
                    'xhigh': 16384,
                    'max': 32768,
                }[level]
    if model_id in GEMINI_THINKING_MODELS and level in thinking_levels(model):
        # Also pass Google native thinking_config for relays that ignore OpenAI reasoning_effort on Chat Completions.
        options['extra_body'] = {'google': {'thinking_config': {'thinking_level': level}}}
    if model_id in REASONING_MAX_COMPLETION_MODELS:
        # GPT-6.2 reasoning models reject legacy sampling parameters and require max_completion_tokens on Chat Completions.
        for unsupported in ('temperature', 'top_p', 'logprobs', 'top_logprobs'):
            options.pop(unsupported, None)
        if 'max_tokens' in options:
            options.setdefault('max_completion_tokens', options.pop('max_tokens'))
    if model.get('jsonMode') == 'json_object':
        options.setdefault('response_format', {'type': 'json_object'})
    return options


def public_config_view(spatial=False) -> dict:
    """Return config and key-presence status without ever exposing API secrets."""
    cfg = load_raw_config(spatial)
    env = _project_env(spatial)
    models_out = {}
    for key_name, m in (cfg.get('models') or {}).items():
        env_var = str(m.get('key') or '').strip()
        models_out[key_name] = {
            **{k: v for k, v in m.items() if k != 'secret'},
            'apiFormat': get_api_format(m),
            'thinkingLevels': thinking_levels(m),
            'thinkingLevel': m.get('thinkingLevel', thinking_levels(m)[0]),
            'thinkingBudgets': {},
            'keyConfigured': bool(env_var and env.get(env_var)),
        }
    known_env_keys = sorted({
        *(m.get('key', '') for m in models_out.values() if m.get('key')),
        *(k for k in env if k.endswith('_API_KEY')),
    })
    return {
        'activeModel': cfg.get('activeModel', ''),
        'timeout': cfg['timeout'],
        'maxRetries': cfg['maxRetries'],
        'imageEdge': cfg['imageEdge'],
        'maxImages': cfg['maxImages'],
        'maxMiB': cfg['maxMiB'],
        'models': models_out,
        'envKeys': {k: bool(env.get(k)) for k in known_env_keys if k},
    }


def save_config(update: dict, spatial=False) -> dict:
    with _config_lock:
        return _save_config(update, spatial)


def _save_config(update, spatial):
    cfg = load_raw_config(spatial)
    if spatial and update.get('migrateLegacy') and cfg.get('spatialConfigured'):
        return public_config_view(True)
    if spatial:
        cfg['spatialConfigured'] = True
    pending_api_keys: dict[str, str] = {}
    if 'apiKeys' in update:
        raw_keys = update['apiKeys']
        if not isinstance(raw_keys, dict):
            raise ValueError('API Key 配置格式无效')
        for raw_k, raw_v in raw_keys.items():
            k = str(raw_k or '').strip()
            if not ENV_KEY_PATTERN.fullmatch(k):
                raise ValueError(f'无效的环境变量名: {k or "空"}')
            if raw_v is None:
                continue
            v = str(raw_v).strip()
            if not v:
                continue
            if '\n' in v or '\r' in v:
                raise ValueError(f'密钥 {k} 不能包含换行符')
            pending_api_keys[k] = v
    if 'timeout' in update:
        cfg['timeout'] = min(max(10, int(update['timeout'])), 300)
    if 'maxRetries' in update:
        cfg['maxRetries'] = min(max(0, int(update['maxRetries'])), MAX_ALLOWED_RETRIES)
    if 'imageEdge' in update:
        cfg['imageEdge'] = min(max(256, int(update['imageEdge'])), 1536)
    if 'models' in update and isinstance(update['models'], dict):
        existing_models = cfg.get('models') or {}
        cleaned = {}
        for k, m in update['models'].items():
            slug = str(k).strip()
            if not slug or not isinstance(m, dict):
                continue
            url = str(m.get('url') or '').strip()
            if urlsplit(url).scheme != 'https':
                raise ValueError(f'模型 {slug} 的接口地址必须使用 HTTPS')
            model_id = str(m.get('id') or '').strip()
            env_key = str(m.get('key') or '').strip()
            if not model_id or not env_key:
                raise ValueError(f'模型 {slug} 缺少模型 ID 或密钥环境变量名')
            rates = m.get('yuanPerMillion') or [0, 0]
            if not isinstance(rates, list) or len(rates) != 2:
                raise ValueError(f'模型 {slug} 的输入/输出单价格式无效')
            in_rate, out_rate = float(rates[0]), float(rates[1])
            if in_rate < 0 or out_rate < 0:
                raise ValueError(f'模型 {slug} 的单价不能为负数')
            prev = existing_models.get(slug) if isinstance(existing_models.get(slug), dict) else {}
            provider_name = str(m.get('provider') or prev.get('provider') or '').strip()
            raw_api_format = m.get('apiFormat') if 'apiFormat' in m else prev.get('apiFormat')
            api_format = raw_api_format if raw_api_format in API_FORMATS else None
            raw_placement = m.get('rulePlacement') if 'rulePlacement' in m else prev.get('rulePlacement')
            rule_placement = raw_placement if raw_placement in RULE_PLACEMENTS else None
            entry = {
                **({'provider': provider_name} if provider_name else {}),
                'label': str(m.get('label') or model_id).strip(),
                'id': model_id,
                'key': env_key,
                'url': url,
                **({'apiFormat': api_format} if api_format in ('responses', 'gemini_native', 'anthropic_messages') else {}),
                **({'rulePlacement': rule_placement} if rule_placement == 'user' else {}),
                'cacheMode': m.get('cacheMode') if m.get('cacheMode') in ('ephemeral', 'prefix', 'none') else 'prefix',
                'jsonMode': m.get('jsonMode') if m.get('jsonMode') in ('json_object', 'none') else 'json_object',
                'options': m.get('options') if isinstance(m.get('options'), dict) else {},
                'yuanPerMillion': [in_rate, out_rate],
            }
            if m.get('cacheRead') is not None and str(m.get('cacheRead')) != '':
                cr = float(m['cacheRead'])
                if cr < 0:
                    raise ValueError(f'模型 {slug} 的缓存读单价不能为负数')
                entry['cacheRead'] = cr
            if m.get('cacheWrite') is not None and str(m.get('cacheWrite')) != '':
                cw = float(m['cacheWrite'])
                if cw < 0:
                    raise ValueError(f'模型 {slug} 的缓存写单价不能为负数')
                entry['cacheWrite'] = cw
            raw_detail = m['imageDetail'] if 'imageDetail' in m else prev.get('imageDetail')
            if raw_detail is not None and str(raw_detail).strip() != '':
                detail_val = str(raw_detail).strip().lower()
                if detail_val not in IMAGE_DETAILS:
                    raise ValueError(f'模型 {slug} 的图片理解精细度仅支持 {", ".join(IMAGE_DETAILS)}')
                entry['imageDetail'] = detail_val
            raw_edge = m['imageEdge'] if 'imageEdge' in m else prev.get('imageEdge')
            if raw_edge is not None and str(raw_edge).strip() != '':
                entry['imageEdge'] = min(max(256, int(raw_edge)), 2048)
            if prev.get('id') == model_id and 'thinkingLevel' in prev:
                entry['thinkingLevel'] = prev['thinkingLevel']
            cleaned[slug] = entry
        if not cleaned:
            raise ValueError('至少需要保留一个模型配置')
        cfg['models'] = cleaned
    changes = update.get('thinkingLevels', {})
    if not isinstance(changes, dict):
        raise ValueError('思考程度配置无效')
    for slug, level in changes.items():
        model = cfg['models'].get(slug)
        if not model or level not in thinking_levels(model):
            raise ValueError('该模型不支持所选思考程度，请刷新配置')
        model['thinkingLevel'] = level
    if 'activeModel' in update:
        active = str(update['activeModel']).strip()
        if active not in cfg['models']:
            raise ValueError('所选默认模型不存在')
        cfg['activeModel'] = active
    elif cfg.get('activeModel') not in cfg['models']:
        cfg['activeModel'] = next(iter(cfg['models']))
    # Freeze the old shared defaults before either project changes them.
    if not spatial and not _spatial_path().exists():
        dump(_spatial_path(), load_raw_config())
    if pending_api_keys:
        if not _spatial_env().exists():
            original = env_map()
            keys = {m['key'] for m in load_raw_config(True)['models'].values()}
            snapshot = {k: original[k] for k in keys if original.get(k)}
            if snapshot:
                save_env_keys(snapshot, _spatial_env())
            else:
                _spatial_env().touch()
        save_env_keys(pending_api_keys, _spatial_env() if spatial else ENV_PATH)
    dump(_spatial_path() if spatial else CONFIG_PATH, cfg)
    return public_config_view(spatial)


def resolve_model(cfg: dict, model_key: str | None = None, *, spatial=False) -> tuple[str, dict]:
    selected = (model_key or cfg.get('activeModel') or '').strip()
    models = cfg.get('models') or {}
    if selected not in models:
        raise ValueError(f'未找到模型配置: {selected or "空"}')
    model = dict(models[selected])
    env = _project_env(spatial)
    secret = env.get(model['key'], '')
    if not secret:
        raise ValueError(f"未配置环境变量 {model['key']}，请在项目根目录 .env 中填写密钥")
    model['secret'] = secret
    return selected, model


def text_part(value, *, cache_ephemeral=False) -> dict:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    part = {'type': 'text', 'text': text}
    if cache_ephemeral:
        part['cache_control'] = {'type': 'ephemeral'}
    return part


def image_part(path: Path, edge: int, *, detail: str | None = None) -> dict:
    with Image.open(path) as src:
        im = ImageOps.exif_transpose(src).convert('RGB')
        if edge and max(im.size) > edge:
            im.thumbnail((edge, edge))
        buf = io.BytesIO()
        im.save(buf, 'JPEG', quality=90 if detail in ('high', 'xhigh') else 88)
    b64 = base64.b64encode(buf.getvalue()).decode()
    img_obj: dict[str, str] = {'url': 'data:image/jpeg;base64,' + b64}
    if detail in IMAGE_DETAILS:
        img_obj['detail'] = detail
    return {'type': 'image_url', 'image_url': img_obj}


class EarlyResponse(http.client.HTTPResponse):
    def __init__(self, sock, prefix):
        super().__init__(sock)

        class Prefixed(io.RawIOBase):
            def readable(self):
                return True

            def readinto(self, b):
                nonlocal prefix
                if not prefix:
                    return sock.recv_into(b)
                n = min(len(b), len(prefix))
                b[:n], prefix = prefix[:n], prefix[n:]
                return n

        self.fp.close()
        self.fp = io.BufferedReader(Prefixed())


def send_https(model: dict, body: bytes, timeout: int, control: Control, meta: dict) -> tuple[int, bytes]:
    url = urlsplit(model['url'])
    if url.scheme != 'https':
        raise ValueError('模型地址必须使用 HTTPS')
    conn = http.client.HTTPSConnection(url.hostname, url.port, timeout=min(timeout, 15))
    # Local durations only. No request content is recorded. Response headers on
    # non-streaming endpoints may arrive after the model has completed generation.
    phases = meta['timingMs'] = {}
    mark = time.monotonic()

    def finish(name):
        nonlocal mark
        now = time.monotonic()
        phases[name] = round((now - mark) * 1000)
        mark = now

    sock = None
    try:
        control.check()
        meta['stage'] = 'connect'
        conn.connect()
        finish('connect')
        sock = conn.sock
        with control.lock:
            control.check()
            control.sockets.add(sock)
        sock.settimeout(timeout)
        conn.putrequest('POST', url.path + ('?' + url.query if url.query else ''))
        conn.putheader('Authorization', 'Bearer ' + model['secret'])
        fmt = get_api_format(model)
        if fmt == 'gemini_native':
            conn.putheader('x-goog-api-key', model['secret'])
        elif fmt == 'anthropic_messages':
            conn.putheader('x-api-key', model['secret'])
            conn.putheader('anthropic-version', '2023-06-01')
        conn.putheader('Content-Type', 'application/json')
        conn.putheader('Content-Length', str(len(body)))
        meta.update(stage='upload', sentBytes=0)
        conn.endheaders()
        for i in range(0, len(body), 32768):
            control.check()
            if select.select([sock], [], [], 0)[0]:
                sock.setblocking(False)
                try:
                    prefix = sock.recv(16384)
                except (BlockingIOError, ssl.SSLWantReadError):
                    prefix = None
                finally:
                    sock.settimeout(timeout)
                if prefix is not None:
                    if not prefix:
                        raise ConnectionResetError('TLS EOF')
                    response = EarlyResponse(sock, prefix)
                    finish('upload')
                    response.begin()
                    break
            chunk = body[i:i + 32768]
            sock.sendall(chunk)
            meta['sentBytes'] += len(chunk)
        else:
            meta['stage'] = 'response'
            finish('upload')
            response = conn.getresponse()
        finish('waitForHeaders')
        with response:
            meta.update(
                stage='read',
                http=response.status,
                requestId=response.getheader('X-Request-Id') or response.getheader('X-Tt-Logid'),
            )
            data = response.read()
            finish('readBody')
            return response.status, data
    finally:
        with control.lock:
            control.sockets.discard(sock)
        conn.close()


def _extract_response_text(data: dict) -> str:
    """Extract assistant text from Chat Completions API, OpenAI Responses API, or Gemini native generateContent."""
    if 'choices' in data:
        choices = data.get('choices') or []
        if not choices:
            raise ValueError('模型未返回候选内容')
        choice = choices[0]
        if choice.get('finish_reason') not in ('stop', None):
            raise ValueError(f"模型输出未正常结束 ({choice.get('finish_reason')})")
        content = (choice.get('message') or {}).get('content', '')
        if isinstance(content, list):
            content = ''.join(p.get('text', '') for p in content if isinstance(p, dict))
        return str(content)

    if 'output' in data or 'output_text' in data or data.get('object') == 'response':
        status = data.get('status')
        if status == 'incomplete':
            reason = (data.get('incomplete_details') or {}).get('reason') or 'incomplete'
            raise ValueError(f'模型输出未正常结束 ({reason})')
        if status in ('failed', 'cancelled'):
            raise ValueError(f'模型请求未完成 ({status})')
        direct = data.get('output_text')
        if isinstance(direct, str) and direct.strip():
            return direct
        chunks: list[str] = []
        for item in data.get('output') or []:
            if not isinstance(item, dict):
                continue
            for part in item.get('content') or []:
                if not isinstance(part, dict):
                    continue
                p_type = part.get('type')
                if p_type in ('output_text', 'text'):
                    chunks.append(str(part.get('text') or ''))
                elif p_type == 'refusal':
                    raise ValueError(f"模型拒绝输出: {str(part.get('refusal') or '')[:200]}")
        joined = ''.join(chunks)
        if not joined.strip():
            raise ValueError('模型未返回有效文本内容')
        return joined

    if 'candidates' in data:
        candidates = data.get('candidates') or []
        if not candidates:
            raise ValueError('模型未返回候选内容')
        cand = candidates[0]
        finish = cand.get('finishReason')
        if finish not in ('STOP', None):
            raise ValueError(f'模型输出未正常结束 ({finish})')
        parts = (cand.get('content') or {}).get('parts') or []
        chunks = [str(p.get('text') or '') for p in parts if isinstance(p, dict) and not p.get('thought') and p.get('text')]
        joined = ''.join(chunks)
        if not joined.strip():
            raise ValueError('模型未返回有效文本内容')
        return joined

    if data.get('type') == 'message' or isinstance(data.get('content'), list):
        stop_reason = data.get('stop_reason')
        if stop_reason not in ('end_turn', 'stop_sequence', None):
            raise ValueError(f'模型输出未正常结束 ({stop_reason})')
        blocks = data.get('content') or []
        chunks = [
            str(b.get('text') or '')
            for b in blocks
            if isinstance(b, dict) and b.get('type') == 'text' and b.get('text')
        ]
        joined = ''.join(chunks)
        if not joined.strip():
            raise ValueError('模型未返回有效文本内容')
        return joined

    raise ValueError('模型未返回候选内容')


def extract_json_object(data: dict, *, strict=False) -> dict:
    content = _extract_response_text(data).strip()
    content = re.sub(r'^<think>.*?</think>\s*', '', content, flags=re.S)
    fence = re.fullmatch(r'```(?:json)?\s*(.*?)\s*```', content, flags=re.S | re.I)
    if fence:
        content = fence.group(1).strip()
    if strict:
        def unique(pairs):
            obj = dict(pairs)
            if len(obj) != len(pairs):
                raise ValueError('模型 JSON 字段重复，已拦截')
            return obj
        try:
            obj = json.loads(content, object_pairs_hook=unique)
        except json.JSONDecodeError as exc:
            raise ValueError('模型 JSON 不完整或含额外内容') from exc
        if not isinstance(obj, dict):
            raise ValueError('必须返回单一 JSON 对象')
        return obj
    try:
        parsed = json.loads(content)
    except json.JSONDecodeError:
        start = content.find('{')
        end = content.rfind('}')
        if start >= 0 and end > start:
            parsed = json.loads(content[start:end + 1])
        else:
            raise ValueError('模型返回内容不是有效 JSON') from None
    if isinstance(parsed, list):
        return {'items': parsed}
    if not isinstance(parsed, dict):
        raise ValueError('模型返回 JSON 顶层必须是对象')
    return parsed


def build_cached_messages(
    static_rule_text: str,
    dynamic_parts: list[dict],
    cache_mode: str,
    *,
    rule_placement: str = 'system',
) -> list[dict]:
    """Place the immutable rulebook prefix in a dedicated system message (or user-turn prefix when a relay drops system)."""
    if rule_placement == 'user':
        prefix_part = text_part(static_rule_text, cache_ephemeral=(cache_mode == 'ephemeral'))
        return [{'role': 'user', 'content': [prefix_part, *dynamic_parts]}]
    if cache_mode == 'ephemeral':
        system_msg = {'role': 'system', 'content': [text_part(static_rule_text, cache_ephemeral=True)]}
    else:
        system_msg = {'role': 'system', 'content': static_rule_text}
    return [system_msg, {'role': 'user', 'content': list(dynamic_parts)}]


def _prompt_cache_key(static_rule_text: str) -> str:
    return 'avi-prefix-' + hashlib.sha256(static_rule_text.encode('utf8')).hexdigest()[:16]


def build_responses_payload(model: dict, static_rule_text: str, dynamic_parts: list[dict], options: dict) -> dict:
    """Build an OpenAI Responses API payload with immutable instructions prefix, multi-image input, and reasoning effort."""
    input_content: list[dict] = []
    for part in dynamic_parts:
        if not isinstance(part, dict):
            continue
        p_type = part.get('type')
        if p_type == 'text':
            input_content.append({'type': 'input_text', 'text': str(part.get('text') or '')})
        elif p_type == 'image_url':
            img = part.get('image_url')
            if isinstance(img, dict):
                item: dict[str, str] = {'type': 'input_image', 'image_url': str(img.get('url') or '')}
                if img.get('detail') in IMAGE_DETAILS:
                    item['detail'] = img['detail']
                input_content.append(item)
            elif isinstance(img, str):
                input_content.append({'type': 'input_image', 'image_url': img})
        elif p_type in ('input_text', 'input_image'):
            input_content.append(part)

    payload: dict = {
        'model': model['id'],
        'instructions': static_rule_text,
        'input': [{'role': 'user', 'content': input_content}],
        'store': False,
        'stream': False,
    }
    if model.get('cacheMode', 'prefix') != 'none':
        payload['prompt_cache_key'] = _prompt_cache_key(static_rule_text)
    effort = options.get('reasoning_effort')
    if effort and effort != 'none':
        payload['reasoning'] = {'effort': effort}
    max_out = options.get('max_output_tokens') or options.get('max_completion_tokens') or options.get('max_tokens')
    if max_out:
        payload['max_output_tokens'] = int(max_out)
    if model.get('jsonMode') == 'json_object':
        payload['text'] = {'format': {'type': 'json_object'}}
    return payload


def build_gemini_native_payload(model: dict, static_rule_text: str, dynamic_parts: list[dict], options: dict) -> dict:
    """Build a Google Gemini native /v1beta generateContent payload with native thinkingConfig.thinkingLevel."""
    rule_placement = str(model.get('rulePlacement') or 'system')
    parts: list[dict] = []
    if rule_placement == 'user':
        parts.append({'text': static_rule_text})

    for part in dynamic_parts:
        if not isinstance(part, dict):
            continue
        p_type = part.get('type')
        if p_type == 'text':
            parts.append({'text': str(part.get('text') or '')})
        elif p_type == 'image_url':
            img = part.get('image_url')
            url = img.get('url', '') if isinstance(img, dict) else (img if isinstance(img, str) else '')
            if url.startswith('data:') and ';base64,' in url:
                header, b64 = url.split(';base64,', 1)
                mime = header[5:] or 'image/jpeg'
                parts.append({'inlineData': {'mimeType': mime, 'data': b64}})

    gen_cfg: dict = {}
    max_out = options.get('max_tokens') or options.get('max_output_tokens')
    if max_out:
        gen_cfg['maxOutputTokens'] = int(max_out)
    if model.get('jsonMode') == 'json_object':
        gen_cfg['responseMimeType'] = 'application/json'
    effort = options.get('reasoning_effort')
    if effort and effort != 'none':
        gen_cfg['thinkingConfig'] = {'thinkingLevel': str(effort).upper()}

    payload: dict = {
        'contents': [{'role': 'user', 'parts': parts}],
        'generationConfig': gen_cfg,
    }
    if rule_placement != 'user':
        payload['systemInstruction'] = {'parts': [{'text': static_rule_text}]}
    return payload


def build_anthropic_messages_payload(model: dict, static_rule_text: str, dynamic_parts: list[dict], options: dict) -> dict:
    """Build an Anthropic native /v1/messages payload with ephemeral rulebook prompt caching and bounded thinking."""
    user_blocks: list[dict] = []
    for part in dynamic_parts:
        if not isinstance(part, dict):
            continue
        p_type = part.get('type')
        if p_type == 'text':
            user_blocks.append({'type': 'text', 'text': str(part.get('text') or '')})
        elif p_type == 'image_url':
            img = part.get('image_url')
            url = img.get('url', '') if isinstance(img, dict) else (img if isinstance(img, str) else '')
            if url.startswith('data:') and ';base64,' in url:
                header, b64 = url.split(';base64,', 1)
                mime = header[5:] or 'image/jpeg'
                user_blocks.append({
                    'type': 'image',
                    'source': {'type': 'base64', 'media_type': mime, 'data': b64},
                })

    max_out = int(options.get('max_tokens') or options.get('max_output_tokens') or 1200)
    cache_mode = str(model.get('cacheMode') or 'ephemeral')
    system_val: str | list[dict] = (
        [{'type': 'text', 'text': static_rule_text, 'cache_control': {'type': 'ephemeral'}}]
        if cache_mode != 'none'
        else static_rule_text
    )

    payload: dict = {
        'model': model['id'],
        'max_tokens': max_out,
        'system': system_val,
        'messages': [{'role': 'user', 'content': user_blocks}],
        'stream': False,
    }
    effort = options.get('reasoning_effort')
    if effort and effort != 'none':
        # Claude Opus 5.5 uses Anthropic Adaptive Thinking + output_config.effort (and deprecates temperature).
        payload['thinking'] = {'type': 'adaptive'}
        payload['output_config'] = {'effort': effort}
    return payload


def call_single_model(
    cache_dir: Path,
    cfg: dict,
    model_key: str | None,
    static_rule_text: str,
    dynamic_parts: list[dict],
    *,
    request_id: str,
    card_count: int,
    control: Control | None = None,
    transport=send_https,
    strict_json=False,
    spatial=False,
) -> dict:
    """Invoke the configured single model once (with bounded retry on transient failures only)."""
    ctrl = control or Control()
    ctrl.check()
    selected_key, model = resolve_model(cfg, model_key, spatial=spatial)

    if any(isinstance(p, dict) and p.get('type') in ('video_url', 'input_audio', 'audio_url', 'input_video') for p in dynamic_parts):
        raise ValueError('禁止向模型发送视频或音频文件')
    image_count = sum(1 for p in dynamic_parts if isinstance(p, dict) and p.get('type') in ('image_url', 'input_image'))
    if image_count > cfg['maxImages']:
        raise ValueError(f"佐证帧总数 ({image_count}) 超过单次上限 ({cfg['maxImages']})，请精简代表性佐证帧")

    api_format = get_api_format(model)
    options = request_options(model)

    if api_format == 'responses':
        payload_obj = build_responses_payload(model, static_rule_text, dynamic_parts, options)
    elif api_format == 'gemini_native':
        payload_obj = build_gemini_native_payload(model, static_rule_text, dynamic_parts, options)
    elif api_format == 'anthropic_messages':
        payload_obj = build_anthropic_messages_payload(model, static_rule_text, dynamic_parts, options)
    else:
        cache_mode = str(model.get('cacheMode') or 'prefix')
        rule_placement = str(model.get('rulePlacement') or 'system')
        messages = build_cached_messages(static_rule_text, dynamic_parts, cache_mode, rule_placement=rule_placement)
        payload_obj = {
            'model': model['id'],
            'messages': messages,
            'stream': False,
            **options,
        }
        if model['id'] in REASONING_MAX_COMPLETION_MODELS and cache_mode != 'none':
            payload_obj['prompt_cache_key'] = _prompt_cache_key(static_rule_text)

    model_for_send = {**model, 'url': resolve_endpoint_url(model['url'], api_format, model['id'])}
    body = json.dumps(payload_obj, ensure_ascii=False).encode('utf8')
    if len(body) > cfg['maxMiB'] * 1048576:
        raise ValueError(f"请求大小超出 {cfg['maxMiB']} MiB 上限，请减少佐证帧数量")

    max_retries = min(max(0, int(cfg.get('maxRetries', 1))), MAX_ALLOWED_RETRIES)
    ledger_dir = cache_dir / 'ledger'
    ledger_dir.mkdir(parents=True, exist_ok=True)

    total_usage = {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0, 'cached_tokens': 0}
    total_yuan = 0.0
    cost_known = True
    started_all = time.monotonic()
    last_error = None

    for attempt in range(1, max_retries + 2):
        ctrl.check()
        stamp = int(time.time() * 1000)
        safe_req = re.sub(r'[^a-zA-Z0-9_-]', '', request_id)[:32] or 'req'
        usage_file = ledger_dir / f'{stamp}_{safe_req}_a{attempt}.usage.json'
        attempt_start = time.monotonic()
        meta = {
            'requestId': None,
            'clientRequestId': safe_req,
            'project': 'spatial' if spatial else 'quality',
            'attempt': attempt,
            'modelKey': selected_key,
            'model': model['id'],
            'apiFormat': api_format,
            'started': time.time(),
            'stage': 'pending',
            'http': None,
            'requestBytes': len(body),
            'cardCount': card_count,
            'images': image_count,
            'usage': None,
            'cost': None,
            'yuan': None,
            'cancelled': False,
        }
        dump(usage_file, meta)
        retryable = False
        try:
            if transport is send_https:
                code, raw = send_https(model_for_send, body, cfg['timeout'], ctrl, meta)
            else:
                code, raw = transport(model_for_send, body, cfg['timeout'], ctrl, meta)
            meta['http'] = code
            try:
                data = json.loads(raw)
            except ValueError:
                data = {}
            err_obj = data.get('error') or {}
            if not isinstance(err_obj, dict):
                err_obj = {'message': str(err_obj)}
            meta['requestId'] = meta.get('requestId') or data.get('request_id') or data.get('id')
            usage = data.get('usage') or data.get('usageMetadata') or {}
            meta['usage'] = usage
            charge = breakdown(usage, model)
            if charge:
                meta['cost'] = charge
                meta['yuan'] = charge['yuan']
                total_yuan += charge['yuan']
                total_usage['prompt_tokens'] += charge['promptTokens']
                total_usage['completionTokens'] = total_usage.get('completionTokens', 0) + charge['completionTokens']
                total_usage['completion_tokens'] += charge['completionTokens']
                total_usage['total_tokens'] += charge['totalTokens']
                total_usage['cached_tokens'] += charge['cachedTokens']
            elif code == 200:
                cost_known = False

            if code != 200 or err_obj:
                detail = str(err_obj.get('message') or f'HTTP {code}')[:360]
                if model.get('secret'):
                    detail = detail.replace(model['secret'], '***')
                meta['providerError'] = {'code': err_obj.get('code'), 'message': detail}
                retryable = code in RETRYABLE_HTTP
                raise ValueError(f'模型请求失败 (HTTP {code}): {detail}')

            parsed = extract_json_object(data, strict=strict_json)
            meta['stage'] = 'complete'
            return {
                'parsed': parsed,
                'modelKey': selected_key,
                'modelId': model['id'],
                'modelLabel': model.get('label') or model['id'],
                'attempts': attempt,
                'elapsedSeconds': round(time.monotonic() - started_all, 3),
                'usage': total_usage,
                'costYuan': round(total_yuan, 6) if cost_known else None,
            }
        except Stopped:
            meta['cancelled'] = True
            raise
        except (OSError, http.client.HTTPException) as ex:
            ctrl.check()
            retryable = True
            cost_known = False
            meta['networkError'] = f'{type(ex).__name__}: {str(ex)[:200]}'
            last_error = ValueError(f'网络连接或超时异常 ({type(ex).__name__})')
        except ValueError as ex:
            ctrl.check()
            last_error = ex
        finally:
            meta['seconds'] = round(time.monotonic() - attempt_start, 3)
            meta['cancelled'] = meta['cancelled'] or (ctrl.event.is_set() and meta.get('stage') != 'complete')
            dump(usage_file, meta)

        if not retryable or attempt > max_retries:
            raise last_error or ValueError('模型调用失败')
        ctrl.wait(1.0)

    raise last_error or ValueError('模型调用失败')
