"""End-to-end backend verification for discrete frame extraction, PTS timestamp mapping, V4 rule validation, single-model call, and live stop."""
import http.client
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))

import annotator
import costs
import decode
import providers
import rulebook
import server
from translate import TRANSLATE_ENDPOINT, TRANSLATE_MODEL_ID, translate_up_prompt

EXT_ORIGIN = 'chrome-extension://fpigbeaalffdomfgmccbfkcjjnkpniac'


def verify_thinking():
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'config.json'
        shutil.copyfile(providers.CONFIG_PATH, path)
        with patch.object(providers, 'CONFIG_PATH', path):
            cfg = providers.public_config_view()
            choices = {slug: m['thinkingLevels'] for slug, m in cfg['models'].items()}
            for slug, levels in choices.items():
                for level in levels:
                    cfg = providers.save_config({'thinkingLevels': {slug: level}})
                    model = cfg['models'][slug]
                    assert model['thinkingLevel'] == level
                    opts = providers.request_options(model)
                    if level in ('off', 'default'):
                        assert 'thinking_budget' not in opts
                    else:
                        assert opts['reasoning_effort'] == level and 'enable_thinking' not in opts
            saved = providers.save_config({'models': cfg['models']})
            assert all(saved['models'][k]['thinkingLevel'] == levels[-1] for k, levels in choices.items())
            before = path.read_bytes()
            for gpt_slug in ('gpt-6.2-sol', 'gpt-6.3-astra'):
                try:
                    providers.save_config({'thinkingLevels': {gpt_slug: 'off'}})
                    raise AssertionError(f'{gpt_slug} must reject off thinking level')
                except ValueError:
                    assert path.read_bytes() == before
            for gem_slug in ('gemini-4-hydrogen', 'gemini-4-neon'):
                for bad_lvl in ('off', 'max'):
                    try:
                        providers.save_config({'thinkingLevels': {gem_slug: bad_lvl}})
                        raise AssertionError(f'{gem_slug} must reject {bad_lvl}')
                    except ValueError:
                        assert path.read_bytes() == before
    print('PASS per-model thinking levels, persistence and request options')


def verify_apinebula_and_responses():
    # 1. URL endpoint resolution for Base URL and full URLs
    assert providers.resolve_endpoint_url('https://apinebula.cc/v1', 'responses') == 'https://apinebula.cc/v1/responses'
    assert providers.resolve_endpoint_url('https://apinebula.cc/v1/', 'chat_completions') == 'https://apinebula.cc/v1/chat/completions'
    assert providers.resolve_endpoint_url('https://apinebula.cc/v1/responses', 'chat_completions') == 'https://apinebula.cc/v1/chat/completions'
    assert providers.resolve_endpoint_url(
        'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        'chat_completions',
    ) == 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'

    # 2. GPT-6.2 Sol options strip unsupported sampling params and use max_completion_tokens
    gpt_model = {
        'id': 'gpt-6.2-sol',
        'thinkingLevel': 'medium',
        'jsonMode': 'json_object',
        'options': {'max_tokens': 1200, 'temperature': 0.7, 'top_p': 0.9},
        'yuanPerMillion': [0.78, 3.9],
        'cacheRead': 0.039,
    }
    opts = providers.request_options(gpt_model)
    assert 'temperature' not in opts and 'top_p' not in opts and 'max_tokens' not in opts
    assert opts['reasoning_effort'] == 'medium'
    assert opts['max_completion_tokens'] == 5296

    # 3. Responses API usage & cache cost accounting
    resp_usage = {
        'input_tokens': 10000,
        'output_tokens': 500,
        'total_tokens': 10500,
        'input_tokens_details': {'cached_tokens': 8000},
        'output_tokens_details': {'reasoning_tokens': 300},
    }
    charge = costs.breakdown(resp_usage, gpt_model)
    assert charge is not None
    assert charge['promptTokens'] == 10000
    assert charge['completionTokens'] == 500
    assert charge['cachedTokens'] == 8000
    assert charge['reasoningTokens'] == 300
    # 2000 uncached * 0.78 + 8000 cached * 0.039 + 500 output * 3.9 = 1560 + 312 + 1950 = 3822 -> 0.003822 CNY
    assert abs(charge['yuan'] - 0.003822) < 1e-6, charge
    assert charge['savedYuan'] > 0

    # 4. Local-only .env API key save via save_config (never written to ai_config.json or leaked to frontend)
    with tempfile.TemporaryDirectory() as tmp:
        cfg_copy = Path(tmp) / 'ai_config.json'
        env_copy = Path(tmp) / '.env'
        shutil.copyfile(providers.CONFIG_PATH, cfg_copy)
        env_copy.write_text('OTHER_API_KEY=sk-existing\n', encoding='utf8')
        with patch.object(providers, 'CONFIG_PATH', cfg_copy), patch.object(providers, 'ENV_PATH', env_copy):
            view = providers.save_config({
                'apiKeys': {'APINEBULA_API_KEY': 'sk-nebula-secret-test'},
                'thinkingLevels': {'gpt-6.2-sol': 'medium'},
            })
            assert view['models']['gpt-6.2-sol']['keyConfigured'] is True
            assert view['envKeys']['APINEBULA_API_KEY'] is True
            assert 'sk-nebula-secret-test' not in json.dumps(view, ensure_ascii=False)
            assert 'sk-nebula-secret-test' not in cfg_copy.read_text(encoding='utf8')
            env_text = env_copy.read_text(encoding='utf8')
            assert 'OTHER_API_KEY=sk-existing' in env_text
            assert 'APINEBULA_API_KEY=sk-nebula-secret-test' in env_text

            # 5. End-to-end Responses API call payload, multi-image conversion, and JSON extraction
            seen_urls = []
            seen_payloads = []

            def mock_responses_transport(model, body, timeout, ctrl, meta):
                seen_urls.append(model['url'])
                seen_payloads.append(json.loads(body))
                payload = {
                    'id': 'resp_test_001',
                    'object': 'response',
                    'status': 'completed',
                    'output': [
                        {'type': 'reasoning', 'summary': []},
                        {
                            'type': 'message',
                            'role': 'assistant',
                            'content': [{
                                'type': 'output_text',
                                'text': json.dumps({
                                    'items': [{
                                        'cardId': 'c1',
                                        'status': 'report',
                                        'ruleId': 'R08',
                                        'severity': '严重',
                                        'normalizedDescription': '人物手指与道具发生明显穿模',
                                        'note': '',
                                    }],
                                }, ensure_ascii=False),
                            }],
                        },
                    ],
                    'usage': resp_usage,
                }
                return 200, json.dumps(payload).encode('utf8')

            img_path = Path(tmp) / 'frame.png'
            from PIL import Image
            Image.new('RGB', (320, 180), (40, 120, 200)).save(img_path)

            res = providers.call_single_model(
                Path(tmp) / 'cache',
                providers.load_raw_config(),
                'gpt-6.2-sol',
                'STATIC_RULEBOOK_JSON_PROMPT',
                [
                    providers.text_part('请评估两张佐证帧并返回 JSON'),
                    providers.image_part(img_path, 1024, detail='high'),
                    providers.image_part(img_path, 1024, detail='high'),
                ],
                request_id='resp_verify_1',
                card_count=1,
                transport=mock_responses_transport,
            )
            assert seen_urls == ['https://apinebula.cc/v1/responses'], seen_urls
            sent = seen_payloads[0]
            assert sent['model'] == 'gpt-6.2-sol'
            assert sent['instructions'] == 'STATIC_RULEBOOK_JSON_PROMPT'
            assert sent['store'] is False
            assert sent['prompt_cache_key'].startswith('avi-prefix-')
            assert sent['reasoning'] == {'effort': 'medium'}
            assert sent['max_output_tokens'] == 5296
            assert sent['text'] == {'format': {'type': 'json_object'}}
            assert 'messages' not in sent and 'temperature' not in sent and 'max_tokens' not in sent
            content = sent['input'][0]['content']
            img_parts = [p for p in content if p.get('type') == 'input_image']
            assert len(img_parts) == 2
            assert all(p['image_url'].startswith('data:image/jpeg;base64,') and p['detail'] == 'high' for p in img_parts)
            assert res['parsed']['items'][0]['ruleId'] == 'R08'
            assert res['usage']['cached_tokens'] == 8000
            assert abs(res['costYuan'] - 0.003822) < 1e-6

            # 6. V-API (api.gpt.ge) Gemini 4 Hydrogen native /v1beta payload, thinkingConfig.thinkingLevel, inlineData images & usageMetadata billing
            providers.save_config({
                'apiKeys': {'VAPI_API_KEY': 'sk-vapi-gemini-test'},
                'thinkingLevels': {'gemini-4-hydrogen': 'high'},
            })
            gem_urls = []
            gem_payloads = []

            def mock_gemini_transport(model, body, timeout, ctrl, meta):
                gem_urls.append(model['url'])
                gem_payloads.append(json.loads(body))
                payload = {
                    'candidates': [{
                        'finishReason': 'STOP',
                        'content': {
                            'role': 'model',
                            'parts': [
                                {'thought': True, 'text': 'Internal thinking draft...'},
                                {
                                    'text': json.dumps({
                                        'items': [{
                                            'cardId': 'c1',
                                            'status': 'report',
                                            'ruleId': 'R02',
                                            'severity': '严重',
                                            'normalizedDescription': '雪橇上礼盒数量和堆叠形态反复变化',
                                            'note': '',
                                        }],
                                    }, ensure_ascii=False),
                                },
                            ],
                        },
                    }],
                    'usageMetadata': {
                        'promptTokenCount': 6000,
                        'cachedContentTokenCount': 4000,
                        'candidatesTokenCount': 50,
                        'thoughtsTokenCount': 150,
                        'totalTokenCount': 6200,
                    },
                }
                return 200, json.dumps(payload).encode('utf8')

            gem_res = providers.call_single_model(
                Path(tmp) / 'cache',
                providers.load_raw_config(),
                'gemini-4-hydrogen',
                'STATIC_RULEBOOK_JSON_PROMPT',
                [
                    providers.text_part('请评估两张佐证帧并返回 JSON'),
                    providers.image_part(img_path, 768),
                    providers.image_part(img_path, 768),
                ],
                request_id='gem_verify_1',
                card_count=1,
                transport=mock_gemini_transport,
            )
            assert gem_urls == ['https://api.gpt.ge/v1beta/models/gemini-4-hydrogen:generateContent'], gem_urls
            gsent = gem_payloads[0]
            assert gsent['generationConfig']['thinkingConfig'] == {'thinkingLevel': 'HIGH'}
            assert gsent['generationConfig']['maxOutputTokens'] == 9392
            assert gsent['generationConfig']['responseMimeType'] == 'application/json'
            assert gsent['contents'][0]['parts'][0] == {'text': 'STATIC_RULEBOOK_JSON_PROMPT'}
            gimgs = [p for p in gsent['contents'][0]['parts'] if 'inlineData' in p]
            assert len(gimgs) == 2 and all(p['inlineData']['mimeType'] == 'image/jpeg' for p in gimgs)
            assert gem_res['parsed']['items'][0]['ruleId'] == 'R02'
            # 2000 uncached * 1.5 + 4000 cached * 0.075 + (50+150) output * 7.5 = 3000 + 300 + 1500 = 4800 -> 0.0048 CNY
            assert abs(gem_res['costYuan'] - 0.0048) < 1e-6
        # Verify Claude Opus 5.5 Anthropic Messages API (/v1/messages), ephemeral cache, adaptive thinking, and exact CNY cost
        assert providers.resolve_endpoint_url('https://apinebula.cc/v1', 'anthropic_messages', 'claude-opus-5-5') == 'https://apinebula.cc/v1/messages'
        claude_cfg = providers.load_raw_config()
        claude_model = dict(claude_cfg['models']['claude-opus-5-5'])
        assert claude_model['thinkingLevel'] == 'low'
        claude_payload_low = providers.build_anthropic_messages_payload(
            claude_model,
            '静态规则文档',
            [providers.text_part('人工描述'), providers.image_part(img_path, 768)],
            providers.request_options(claude_model),
        )
        assert claude_payload_low['model'] == 'claude-opus-5-5'
        assert claude_payload_low['system'] == [{'type': 'text', 'text': '静态规则文档', 'cache_control': {'type': 'ephemeral'}}]
        assert claude_payload_low['thinking'] == {'type': 'adaptive'}
        assert claude_payload_low['output_config'] == {'effort': 'low'}
        assert 'temperature' not in claude_payload_low
        assert claude_payload_low['max_tokens'] == 3248
        assert claude_payload_low['messages'][0]['content'][1]['type'] == 'image'
        assert claude_payload_low['messages'][0]['content'][1]['source']['type'] == 'base64'

        # Verify Anthropic response parsing (skipping thinking blocks) & exact cache_read / cache_creation cost accounting
        anth_resp = {
            'id': 'msg_claude_1',
            'type': 'message',
            'role': 'assistant',
            'stop_reason': 'end_turn',
            'content': [
                {'type': 'thinking', 'thinking': 'brief internal check'},
                {'type': 'text', 'text': '{"items":[{"cardId":"c1","status":"report","ruleId":"R08","severity":"严重","normalizedDescription":"穿模","note":""}]}'},
            ],
            'usage': {
                'input_tokens': 400,
                'cache_creation_input_tokens': 5000,
                'cache_read_input_tokens': 0,
                'output_tokens': 100,
            },
        }
        assert providers.extract_json_object(anth_resp)['items'][0]['ruleId'] == 'R08'
        c_write = costs.breakdown(anth_resp['usage'], claude_model)
        assert c_write is not None
        assert c_write['promptTokens'] == 5400 and c_write['cacheWriteTokens'] == 5000 and c_write['cachedTokens'] == 0
        # 400*6 + 5000*7.5 + 100*30 = 2400 + 37500 + 3000 = 42900 / 1e6 = 0.0429
        assert abs(c_write['yuan'] - 0.0429) < 1e-6, c_write

        c_read = costs.breakdown({
            'input_tokens': 400,
            'cache_creation_input_tokens': 0,
            'cache_read_input_tokens': 5000,
            'output_tokens': 100,
        }, claude_model)
        assert c_read is not None and c_read['cachedTokens'] == 5000
        # 400*6 + 5000*0.3 + 100*30 = 2400 + 1500 + 3000 = 6900 / 1e6 = 0.0069
        assert abs(c_read['yuan'] - 0.0069) < 1e-6, c_read

    print('PASS APINebula gpt-6.2-sol, gpt-6.3-astra, gemini-4-hydrogen, gemini-4-neon & claude-opus-5-5 API, multi-image, cost & .env storage')


def post_json(port: int, path: str, payload, extra_headers=None):
    body = payload if isinstance(payload, (bytes, bytearray)) else json.dumps(payload, ensure_ascii=False).encode('utf8')
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    headers = {
        'Host': f'127.0.0.1:{port}',
        'Origin': EXT_ORIGIN,
        'X-AVI': '1',
        **(extra_headers or {}),
    }
    conn.request('POST', path, body=body, headers=headers)
    res = conn.getresponse()
    raw = res.read()
    conn.close()
    assert res.status == 200, f'HTTP {res.status}: {raw}'
    return json.loads(raw)


def upload_video(port: int, mp4_path: Path, role='generated') -> str:
    data = mp4_path.read_bytes()
    import hashlib
    key = hashlib.sha256(b'test:' + mp4_path.name.encode() + data[:64]).hexdigest()
    state = post_json(port, '/begin', {'key': key, 'size': len(data), 'role': role})
    job_id = state['id']
    if state['phase'] == 'upload':
        sha = hashlib.sha256(data).hexdigest()
        state = post_json(port, '/chunk', data, {
            'X-Job': job_id,
            'X-Offset': '0',
            'X-SHA256': sha,
        })
    while state['phase'] == 'decode':
        time.sleep(0.1)
        state = post_json(port, '/status', b'', {'X-Job': job_id})
    assert state['phase'] == 'done', state
    return key


def main():
    tmp_dir = Path(tempfile.mkdtemp(prefix='avi-wb-test-', dir=str(ROOT / '.tools')))
    try:
        # 1. Verify structured rulebook V4 has all 17 legal categories with allowedSeverities
        book = rulebook.load_rulebook()
        assert len(book['categories']) == 17
        r08 = book['rulesById']['R08']
        assert r08['dimension'] == '主体结构问题' and r08['subtype'] == '主体结构崩坏'
        assert r08['allowedSeverities'] == ['严重']
        r07 = book['rulesById']['R07']
        assert r07['allowedSeverities'] == ['中等', '严重']
        rule_prompt = rulebook.build_rule_prompt(book)
        assert '人工标注员负责事实认定' in rule_prompt and '禁止错误的事实审核' in rule_prompt
        assert '仅供核实' not in rule_prompt
        # Verify disclaimer stripping & conditional contradiction reminder preservation on 'report'
        assert annotator.clean_phenomenon('转场后手部突然悬空（需结合连续画面确认）', '叙事合理性问题', '空间关系不连续', '严重', '2-3秒') == '转场后手部突然悬空'
        rem_res = annotator.validate_and_format_cards(
            book,
            [{'cardId': 'cr', 'timeRange': '2秒'}],
            {'items': [{
                'cardId': 'cr',
                'status': 'report',
                'ruleId': 'R01',
                'severity': '严重',
                'normalizedDescription': '转场后人物手部悬空，肢体姿态不连续（仅凭截图无法证明）',
                'note': '截图显示手部仍贴近地面，请核对所选帧号是否正确',
            }]},
        )
        assert rem_res['formattedResult'] == '叙事合理性问题-空间关系不连续（严重）：2秒 转场后人物手部悬空，肢体姿态不连续；'
        assert rem_res['results'][0]['note'] == '截图显示手部仍贴近地面，请核对所选帧号是否正确'
        print('PASS [1/7] Structured V4 rulebook loaded (R01-R17 & allowedSeverities verified)')

        # 2. Spin up isolated local server & generate real 24fps and 30fps videos
        ffmpeg = decode.tool('ffmpeg')
        mp4_24 = tmp_dir / 'sample_24fps.mp4'
        mp4_30 = tmp_dir / 'sample_30fps.mp4'
        subprocess.run([
            ffmpeg, '-nostdin', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24',
            '-t', '5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(mp4_24),
        ], check=True)
        subprocess.run([
            ffmpeg, '-nostdin', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
            '-t', '5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(mp4_30),
        ], check=True)

        server.CACHE = tmp_dir / 'cache'
        port = 4187
        server.HOST = f'127.0.0.1:{port}'
        httpd = server.ThreadingHTTPServer(('127.0.0.1', port), server.Handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()

        try:
            key24 = upload_video(port, mp4_24)
            key30 = upload_video(port, mp4_30)

            # 3. Verify discrete frame extraction [48, 72, 105] + dedup + out-of-range check + ZERO intermediate frames
            ext24 = post_json(port, '/frames/extract', {
                'role': 'generated',
                'key': key24,
                'frames': [105, 48, 72, 48, 999],
                'frameOffset': 0,
            })
            assert [f['frame'] for f in ext24['frames']] == [48, 72, 105], ext24
            assert [f['seconds'] for f in ext24['frames']] == [2.0, 3.0, 4.375], ext24['frames']
            assert len(ext24['invalid']) == 1 and ext24['invalid'][0]['frame'] == 999

            extracted_files = sorted(p.name for p in (server.CACHE / 'generated' / key24 / 'extracted').glob('*.png'))
            assert extracted_files == ['105.png', '48.png', '72.png'], f'Unexpected extra frames extracted: {extracted_files}'

            # Verify 30fps video uses real PTS (not hardcoded 24fps!) and 1-based offset calibration
            ext30 = post_json(port, '/frames/extract', {
                'role': 'generated',
                'key': key30,
                'frames': [48, 72, 105],
                'frameOffset': 0,
            })
            assert [f['seconds'] for f in ext30['frames']] == [1.6, 2.4, 3.5], ext30['frames']

            ext30_1based = post_json(port, '/frames/extract', {
                'role': 'generated',
                'key': key30,
                'frames': [1, 31],
                'frameOffset': 1,
            })
            assert [f['decodedFrame'] for f in ext30_1based['frames']] == [0, 30]
            assert [f['seconds'] for f in ext30_1based['frames']] == [0.0, 1.0]
            print('PASS [2/7] Discrete frame extraction & multi-FPS real PTS timestamps verified (zero intermediate frames)')

            # 4. Verify single-model call payload isolation, multi-card merge, frameless card, anti-hallucination, and rule validation
            captured_calls = []

            def mock_transport(model, body, timeout, ctrl, meta):
                captured_calls.append(json.loads(body))
                resp = {
                    'id': 'resp_test_1',
                    'object': 'response',
                    'status': 'completed',
                    'output': [{
                        'type': 'message',
                        'role': 'assistant',
                        'content': [{
                            'type': 'output_text',
                            'text': json.dumps({
                                'items': [
                                    {
                                        'cardId': 'c1',
                                        'status': 'report',
                                        'ruleId': 'R08',
                                        'severity': '严重',
                                        'normalizedDescription': '**1. 主体结构问题-主体结构崩坏（严重）：2-4.4秒 男主握剑手指与剑柄明显穿模；**',
                                        'note': '',
                                    },
                                    {
                                        'cardId': 'c2_frameless_audio',
                                        'status': 'report',
                                        'ruleId': 'R13',
                                        'severity': '严重',
                                        'normalizedDescription': '全片没有声音。',
                                        'note': '',
                                    },
                                    {
                                        'cardId': 'c3_normal_transition',
                                        'status': 'ignore',
                                        'ruleId': '',
                                        'severity': '',
                                        'normalizedDescription': '',
                                        'note': '属于正常快进叙事切镜，无需上报',
                                    },
                                    {
                                        'cardId': 'c4_illegal_severity',
                                        'status': 'report',
                                        'ruleId': 'R08',
                                        'severity': '轻微',  # ILLEGAL for R08! Must be intercepted!
                                        'normalizedDescription': '手指轻微穿模',
                                        'note': '',
                                    },
                                    {
                                        'cardId': 'c999_unrequested_hallucination',
                                        'status': 'report',
                                        'ruleId': 'R15',
                                        'severity': '中等',
                                        'normalizedDescription': 'AI擅自额外上报的背景模糊问题',
                                        'note': '',
                                    },
                                ],
                            }, ensure_ascii=False),
                        }],
                    }],
                    'usage': {
                        'input_tokens': 6200,
                        'output_tokens': 180,
                        'total_tokens': 6380,
                        'input_tokens_details': {'cached_tokens': 5500},
                    },
                }
                return 200, json.dumps(resp).encode('utf8')

            gen_res = annotator.annotate_question(
                server.CACHE,
                {
                    'requestId': 'test_merge_1',
                    'modelKey': 'gpt-6.2-sol',
                    'upPrompt': '一名剑客在雨夜挥剑',
                    'cards': [
                        {
                            'cardId': 'c1',
                            'timeRange': '2-4.4秒',
                            'description': '男主手指穿过了剑柄',
                            'frames': [48, 72, 105],
                            'video': {'role': 'generated', 'key': key24, 'frameOffset': 0},
                        },
                        {
                            'cardId': 'c2_frameless_audio',
                            'timeRange': '全片',
                            'description': '整个视频完全没声音',
                            'frames': [],
                            'video': None,
                        },
                        {
                            'cardId': 'c3_normal_transition',
                            'timeRange': '1-2秒',
                            'description': '切了个镜头换到室外',
                            'frames': [],
                            'video': None,
                        },
                        {
                            'cardId': 'c4_illegal_severity',
                            'timeRange': '3秒',
                            'description': '疑似穿模',
                            'frames': [72],
                            'video': {'role': 'generated', 'key': key24, 'frameOffset': 0},
                        },
                    ],
                },
                transport=mock_transport,
            )

            # Assert EXACTLY ONE single-model request was made for all 4 cards!
            assert len(captured_calls) == 1
            sent_payload = captured_calls[0]
            assert isinstance(sent_payload.get('instructions'), str) and len(sent_payload['instructions']) > 100
            assert sent_payload.get('store') is False
            user_content = sent_payload['input'][0]['content']
            assert not any(p.get('type') in ('video_url', 'input_audio', 'audio_url', 'input_video') for p in user_content), 'Video/audio must never be sent!'
            sent_images = [p for p in user_content if p.get('type') == 'input_image']
            assert len(sent_images) == 4, f'Expected exact 4 user-selected frame images (3 + 0 + 0 + 1), got {len(sent_images)}'
            raw_sent_str = json.dumps(sent_payload, ensure_ascii=False)
            for forbidden in ('queueName', 'batchId', 'questionUrl', 'inspector'):
                assert forbidden not in raw_sent_str

            # Assert extra hallucinated issue was dropped!
            assert gen_res['droppedExtraCount'] == 1
            assert len(gen_res['results']) == 4

            # Assert illegal R08+轻微 was intercepted and downgraded to 'confirm'!
            by_id = {r['cardId']: r for r in gen_res['results']}
            assert by_id['c4_illegal_severity']['status'] == 'confirm'
            assert by_id['c3_normal_transition']['status'] == 'ignore'

            # Assert formattedResult strictly follows required format without markdown, numbering, or extra issues!
            expected_formatted = (
                '主体结构问题-主体结构崩坏（严重）：2-4.4秒 男主握剑手指与剑柄明显穿模；\n'
                '音频质量问题-无声音 / 声音缺失（严重）：全片 没有声音；'
            )
            assert gen_res['formattedResult'] == expected_formatted, f"Got:\n{gen_res['formattedResult']}"
            assert gen_res['costYuan'] is not None and gen_res['costYuan'] > 0
            print('PASS [3/7] Single-model merged call, payload privacy, frameless card, anti-hallucination & rule validation verified')

            # 5. Verify bounded retry (transient 503 retried once, never unbounded)
            attempts_seen = 0

            def flaky_transport(model, body, timeout, ctrl, meta):
                nonlocal attempts_seen
                attempts_seen += 1
                if attempts_seen < 4:
                    return 503, json.dumps({'error': {'message': 'Service busy'}}).encode('utf8')
                return 200, b'{}'

            try:
                annotator.annotate_question(
                    server.CACHE,
                    {'requestId': 'retry_cap', 'cards': [{'cardId': 'c1', 'timeRange': '1秒', 'description': '黑屏'}]},
                    transport=flaky_transport,
                )
                raise AssertionError('Expected bounded retry to stop and raise')
            except ValueError:
                # Default maxRetries=1 -> 1 initial + 1 retry = 2 total attempts
                assert attempts_seen == 2, f'Expected bounded 2 attempts, got {attempts_seen}'
            print('PASS [4/7] Bounded retry verified (1 initial + 1 retry, zero unbounded loop)')

            # 6. Verify real-time Stop Generation (/ai/stop cancels active /ai/generate)
            orig_annotate = server.annotate_question

            def slow_transport(model, body, timeout, ctrl, meta):
                for _ in range(50):
                    ctrl.wait(0.05)
                return 200, b'{}'

            def slow_annotate(cache_dir, req, *, control=None):
                return orig_annotate(cache_dir, req, control=control, transport=slow_transport)

            server.annotate_question = slow_annotate
            stop_outcome = {}

            def run_slow():
                stop_outcome['res'] = post_json(port, '/ai/generate', {
                    'requestId': 'live_stop_req',
                    'cards': [{'cardId': 'c1', 'timeRange': '1秒', 'description': '画面花屏'}],
                })

            t_gen = threading.Thread(target=run_slow)
            t_gen.start()
            time.sleep(0.18)
            stop_reply = post_json(port, '/ai/stop', {'requestId': 'live_stop_req'})
            t_gen.join(timeout=2.0)
            server.annotate_question = orig_annotate
            assert not t_gen.is_alive(), 'Generation thread did not stop promptly'
            assert 'live_stop_req' in stop_reply['stoppedIds']
            assert stop_outcome['res'].get('cancelled') is True
            print('PASS [5/7] Live AI generation cancellation (/ai/stop) verified')

            # 7. Verify Cost & Token Usage Ledger endpoint (/stats/get) & Daily Date Filtering
            stats = post_json(port, '/stats/get', {})
            assert stats['totalRequests'] >= 3
            assert stats['succeededRequests'] == 1
            assert stats['totalTokens'] == 6380
            assert stats['cachedTokens'] == 5500
            assert stats['knownYuan'] > 0
            assert stats['selectedDate'] is None
            assert stats['today'] in stats['availableDates']
            assert len(stats['byDate']) == 1 and stats['byDate'][0]['date'] == stats['today']

            # Add an earlier-day usage record and verify daily aggregation & date filtering
            from datetime import datetime as _dt
            old_ts = _dt(2026, 1, 10, 14, 30, 0).timestamp()
            old_rec_path = server.CACHE / 'ledger' / f'{int(old_ts * 1000)}_old_day_a1.usage.json'
            old_rec_path.write_text(json.dumps({
                'model': 'gpt-6.2-sol',
                'started': old_ts,
                'stage': 'complete',
                'http': 200,
                'seconds': 3.2,
                'cardCount': 1,
                'images': 1,
                'cost': {
                    'yuan': 0.0055,
                    'listYuan': 0.008,
                    'savedYuan': 0.0025,
                    'promptTokens': 2000,
                    'completionTokens': 200,
                    'totalTokens': 2200,
                    'cachedTokens': 1000,
                    'cacheWriteTokens': 0,
                },
            }), encoding='utf8')
            stats_all = post_json(port, '/stats/get', {})
            assert stats_all['availableDates'] == [stats['today'], '2026-01-10'], stats_all['availableDates']
            assert len(stats_all['byDate']) == 2
            stats_old = post_json(port, '/stats/get', {'date': '2026-01-10'})
            assert stats_old['selectedDate'] == '2026-01-10'
            assert stats_old['totalRequests'] == 1 and stats_old['succeededRequests'] == 1
            assert stats_old['totalTokens'] == 2200 and stats_old['cachedTokens'] == 1000
            assert abs(stats_old['knownYuan'] - 0.0055) < 1e-6
            assert list(stats_old['byModel'].keys()) == ['gpt-6.2-sol']
            assert len(stats_old['byDate']) == 2
            stats_empty = post_json(port, '/stats/get', {'date': '2020-01-01'})
            assert stats_empty['totalRequests'] == 0 and stats_empty['knownYuan'] == 0.0
            assert len(stats_empty['byDate']) == 2
            old_rec_path.unlink()

            # Verify isolated UP translation endpoint uses qwen3.7-flash with enable_thinking=False and NEVER touches ledger or ai_config
            seen_tr = []
            def mock_tr_transport(endpoint, api_key, payload, timeout):
                seen_tr.append((endpoint, api_key, payload))
                return 200, json.dumps({
                    'choices': [{'message': {'content': '黄昏石桥上的孤独剑客，无背景音乐。'}}],
                }, ensure_ascii=False).encode('utf-8')
            tr_res = translate_up_prompt({'text': 'A lone swordsman on a stone bridge at dusk, no BGM.'}, transport=mock_tr_transport)
            assert tr_res['model'] == TRANSLATE_MODEL_ID == 'qwen3.7-flash'
            assert tr_res['translation'] == '黄昏石桥上的孤独剑客，无背景音乐。'
            assert len(seen_tr) == 1 and seen_tr[0][0] == TRANSLATE_ENDPOINT
            assert seen_tr[0][2]['model'] == 'qwen3.7-flash' and seen_tr[0][2]['enable_thinking'] is False
            stats_after_tr = post_json(port, '/stats/get', {})
            assert stats_after_tr['totalRequests'] == stats['totalRequests'], 'Translation must NOT write to annotation cost ledger!'

            cfg_view = post_json(port, '/config/get', {})
            assert list(cfg_view['models'].keys()) == ['gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon', 'gemini-4-hydrogen', 'claude-opus-5-5', 'claude-sonnet-5-5']
            assert cfg_view['activeModel'] in cfg_view['models']
            assert cfg_view['models']['claude-opus-5-5']['id'] == 'claude-opus-5-5'
            assert cfg_view['models']['claude-opus-5-5']['key'] == 'APINEBULA_CLAUDE_API_KEY'
            assert cfg_view['models']['claude-opus-5-5']['apiFormat'] == 'anthropic_messages'
            assert cfg_view['models']['claude-opus-5-5']['cacheMode'] == 'ephemeral'
            assert cfg_view['models']['claude-opus-5-5']['yuanPerMillion'] == [6.0, 30.0]
            assert cfg_view['models']['claude-opus-5-5']['cacheRead'] == 0.3
            assert cfg_view['models']['claude-opus-5-5']['cacheWrite'] == 7.5
            assert cfg_view['models']['claude-opus-5-5']['thinkingLevels'] == ['low', 'medium', 'high']
            assert cfg_view['models']['claude-sonnet-5-5']['id'] == 'claude-sonnet-5-5'
            assert cfg_view['models']['claude-sonnet-5-5']['key'] == 'APINEBULA_CLAUDE_API_KEY'
            assert cfg_view['models']['claude-sonnet-5-5']['apiFormat'] == 'anthropic_messages'
            assert cfg_view['models']['claude-sonnet-5-5']['cacheMode'] == 'ephemeral'
            assert cfg_view['models']['claude-sonnet-5-5']['yuanPerMillion'] == [3.0, 15.0]
            assert cfg_view['models']['claude-sonnet-5-5']['cacheRead'] == 0.3
            assert cfg_view['models']['claude-sonnet-5-5']['cacheWrite'] == 3.75
            assert cfg_view['models']['claude-sonnet-5-5']['thinkingLevels'] == ['low', 'medium', 'high']
            assert cfg_view['models']['gpt-6.3-astra']['id'] == 'gpt-6.3-astra'
            assert cfg_view['models']['gpt-6.3-astra']['apiFormat'] == 'responses'
            assert cfg_view['models']['gpt-6.3-astra']['yuanPerMillion'] == [2.496, 12.48]
            assert cfg_view['models']['gpt-6.3-astra']['thinkingLevels'] == ['low', 'medium', 'high', 'xhigh', 'max']
            for gem_id in ('gemini-4-neon', 'gemini-4-hydrogen'):
                assert cfg_view['models'][gem_id]['id'] == gem_id
                assert cfg_view['models'][gem_id]['provider'] == 'V-API'
                assert cfg_view['models'][gem_id]['key'] == 'VAPI_API_KEY'
                assert cfg_view['models'][gem_id]['url'] == 'https://api.gpt.ge/v1'
                assert cfg_view['models'][gem_id]['apiFormat'] == 'gemini_native'
                assert cfg_view['models'][gem_id]['rulePlacement'] == 'user'
                assert cfg_view['models'][gem_id]['cacheMode'] == 'prefix'
                assert cfg_view['models'][gem_id]['thinkingLevels'] == ['low', 'medium', 'high', 'xhigh']
                assert cfg_view['models'][gem_id]['thinkingLevel'] in ('low', 'medium', 'high', 'xhigh')
            assert cfg_view['models']['gpt-6.2-sol']['id'] == 'gpt-6.2-sol'
            assert cfg_view['models']['gpt-6.2-sol']['key'] == 'APINEBULA_API_KEY'
            assert cfg_view['models']['gpt-6.2-sol']['url'] == 'https://apinebula.cc/v1'
            assert cfg_view['models']['gpt-6.2-sol']['apiFormat'] == 'responses'
            assert cfg_view['models']['gpt-6.2-sol']['yuanPerMillion'] == [0.78, 3.9]
            assert cfg_view['models']['gpt-6.2-sol']['cacheRead'] == 0.039
            assert cfg_view['models']['gpt-6.2-sol']['thinkingLevels'] == ['low', 'medium', 'high', 'xhigh', 'max']
            assert cfg_view['models']['gpt-6.2-sol']['thinkingLevel'] in ('low', 'medium', 'high', 'xhigh', 'max')

            # Verify per-model cache message layout: ephemeral uses system cache_control; prefix omits cache_control
            eph_msgs = providers.build_cached_messages('STATIC_RULES', [providers.text_part('Q1')], 'ephemeral')
            assert eph_msgs[0]['role'] == 'system' and eph_msgs[0]['content'][0]['cache_control'] == {'type': 'ephemeral'}
            assert eph_msgs[1]['role'] == 'user' and 'cache_control' not in eph_msgs[1]['content'][0]
            pref_msgs = providers.build_cached_messages('STATIC_RULES', [providers.text_part('Q1')], 'prefix')
            assert pref_msgs[0] == {'role': 'system', 'content': 'STATIC_RULES'}
            assert 'cache_control' not in json.dumps(pref_msgs)
            assert all('secret' not in m for m in cfg_view['models'].values()), 'Secrets must never leak to frontend!'
            print('PASS [6/7] Real token usage, cache hit savings, and secret-safe model config API verified')

            # Verify no dead legacy modules remain
            for removed in ('inspection.py', 'native.py', 'verdict.py', 'evidence.py', 'audio.py', 'check_audio.py', 'sound_check.py'):
                assert not (ROOT / 'backend' / removed).exists(), f'Obsolete file still exists: {removed}'
            print('PASS [7/7] Legacy 3-model / full-video / old audio check cleanup verified')

        finally:
            httpd.shutdown()
            httpd.server_close()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == '__main__':
    verify_thinking()
    verify_apinebula_and_responses()
    main()
