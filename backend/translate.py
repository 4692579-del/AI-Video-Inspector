"""Isolated UP translation service pinned exclusively to DashScope qwen3.7-flash.

Completely decoupled from the main annotation pipeline:
- Never touches ai_config.json or active annotation model selection.
- Never writes to the annotation cost/token ledger.
- Never interferes with in-flight annotation jobs or rulebook prefix caching.
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

from providers import env_map

TRANSLATE_MODEL_ID = 'qwen3.7-flash'
TRANSLATE_ENDPOINT = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
TRANSLATE_KEY_NAME = 'DASHSCOPE_API_KEY'
TRANSLATE_TIMEOUT = 30

TRANSLATE_SYSTEM_PROMPT = (
    '你是一名专业的视频生成提示词（User Prompt）翻译助手。'
    '请将用户提供的外语视频提示词准确、自然、流畅地翻译为简体中文。'
    '严格要求：1) 完整保留镜头运动、人物外观、动作、场景、光影、风格、音频/静音约束等全部细节，不增删、不篡改原意；'
    '2) 保留原文合理的段落换行结构；'
    '3) 只输出中文译文本身，不要添加任何解释、引号、前后缀或 Markdown 代码块。'
)


def _post_translate_https(endpoint: str, api_key: str, payload: dict, timeout: int = TRANSLATE_TIMEOUT) -> tuple[int, bytes]:
    body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(
        endpoint,
        data=body,
        method='POST',
        headers={
            'Authorization': f'Bearer {api_key}',
            'Content-Type': 'application/json',
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()
    except urllib.error.URLError as err:
        raise ValueError(f'翻译网络请求失败：{err.reason}') from err
    except TimeoutError as err:
        raise ValueError('翻译请求超时，请稍后重试') from err


def _extract_choice_text(data: dict) -> str:
    choices = data.get('choices') or []
    if not choices or not isinstance(choices[0], dict):
        raise ValueError('翻译接口返回内容为空')
    msg = choices[0].get('message') or {}
    content = msg.get('content')
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and isinstance(item.get('text'), str):
                parts.append(item['text'])
        return ''.join(parts).strip()
    return ''


def translate_up_prompt(request_data: dict, *, transport=_post_translate_https) -> dict:
    raw_text = str((request_data or {}).get('text') or '').strip()
    if not raw_text:
        raise ValueError('没有可翻译的 UP 内容')

    env_vals = env_map()
    api_key = (env_vals.get(TRANSLATE_KEY_NAME) or os.environ.get(TRANSLATE_KEY_NAME) or '').strip()
    if not api_key:
        raise ValueError(f'本机 .env 未配置 {TRANSLATE_KEY_NAME}，无法调用 {TRANSLATE_MODEL_ID} 翻译')

    payload = {
        'model': TRANSLATE_MODEL_ID,
        'messages': [
            {'role': 'system', 'content': TRANSLATE_SYSTEM_PROMPT},
            {'role': 'user', 'content': raw_text[:12000]},
        ],
        'temperature': 0.1,
        'enable_thinking': False,
    }

    status, raw_body = transport(TRANSLATE_ENDPOINT, api_key, payload, TRANSLATE_TIMEOUT)
    text_body = raw_body.decode('utf-8', errors='replace') if isinstance(raw_body, (bytes, bytearray)) else str(raw_body)
    if status != 200:
        err_detail = text_body[:240]
        try:
            err_json = json.loads(text_body)
            err_detail = (
                (err_json.get('error') or {}).get('message')
                or err_json.get('message')
                or err_detail
            )
        except Exception:
            pass
        raise ValueError(f'翻译请求失败 (HTTP {status})：{err_detail}')

    try:
        parsed = json.loads(text_body)
    except json.JSONDecodeError as err:
        raise ValueError('翻译接口返回非 JSON 数据') from err

    translated = _extract_choice_text(parsed)
    if not translated:
        raise ValueError('翻译结果为空，请重试')

    return {
        'translation': translated,
        'model': TRANSLATE_MODEL_ID,
    }
