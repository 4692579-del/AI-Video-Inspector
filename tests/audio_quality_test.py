"""Verify streamlined 5-check local audio analysis + single-call AI V4 integration (zero audio upload)."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))

from annotator import annotate_question
from audio_quality import (
    ALL_AUDIO_SECTION_RULES,
    NO_ISSUE_TEXT,
    REVIEW_PREFIX,
    UNAVAILABLE_TEXT,
    inspect_audio,
    inspect_audio_file,
)
from decode import tool
from rulebook import build_rule_prompt, load_rulebook
import server

FFMPEG = tool('ffmpeg')
SR = 48000


def make_mp4(tmp: Path, name: str, audio: np.ndarray | None, video_dur: float = 6.0) -> Path:
    out = tmp / f'{name}.mp4'
    if audio is None:
        subprocess.run([
            FFMPEG, '-y', '-v', 'error',
            '-f', 'lavfi', '-i', f'color=s=64x64:d={video_dur}:r=24',
            '-c:v', 'mpeg4', str(out),
        ], check=True)
        return out
    pcm = tmp / f'{name}.f32'
    audio.astype(np.float32).tofile(pcm)
    subprocess.run([
        FFMPEG, '-y', '-v', 'error',
        '-f', 'lavfi', '-i', f'color=s=64x64:d={video_dur}:r=24',
        '-f', 'f32le', '-ar', str(SR), '-ac', '1', '-i', str(pcm),
        '-c:v', 'mpeg4', '-c:a', 'aac', '-b:a', '128k',
        str(out),
    ], check=True)
    return out


def setup_cached_video(cache_root: Path, key: str, mp4_src: Path) -> dict:
    folder = cache_root / 'generated' / key
    folder.mkdir(parents=True, exist_ok=True)
    for name in ('frames.json', 'result.json'):
        (folder / name).touch()
    mp4_src.replace(folder / 'video.mp4')
    return {'role': 'generated', 'key': key}


def assert_v4_compliant(res: dict):
    for issue in res['issues']:
        assert issue['ruleId'] in ALL_AUDIO_SECTION_RULES, issue
        if issue['ruleId'] == 'R05':
            assert issue['dimension'] == '参考对齐问题' and issue['subtype'] == '参考理解错误', issue
        else:
            assert issue['dimension'] == '音频质量问题', issue
            assert issue['subtype'] in ('破音 / 杂音', '无声音 / 声音缺失', '唇音不同步'), issue
        assert issue['severity'] in ('轻微', '中等', '严重'), issue
        assert issue['formattedLine'].startswith(
            f"{issue['dimension']}-{issue['subtype']}（{issue['severity']}）："
        ), issue
        assert issue['formattedLine'].endswith('；'), issue
    for sus in res['suspected']:
        assert sus['formattedLine'].startswith(REVIEW_PREFIX + '：'), sus
        assert '音频质量问题-' not in sus['formattedLine'], sus


def main():
    book = load_rulebook()
    prompt = build_rule_prompt(book)
    assert 'audioPolicy' not in prompt, 'Legacy audioPolicy leaked into rulebook prompt'

    t = np.arange(int(SR * 6.0)) / SR
    base = (
        0.15 * np.sin(2 * np.pi * 220 * t)
        + 0.10 * np.sin(2 * np.pi * 440 * t)
        + 0.05 * np.sin(2 * np.pi * 660 * t)
    ) * (0.6 + 0.4 * np.sin(2 * np.pi * 2.5 * t))
    rng = np.random.default_rng(42)

    with TemporaryDirectory() as td:
        tmp = Path(td)

        # 1. Normal / non-defect cases MUST PASS (including ambiance, fade-out, pause, quiet hiss/bass)
        fade_out = base.copy()
        fade_out[int(SR * 3.7):int(SR * 4.2)] *= np.linspace(1.0, 0.0, int(SR * 0.5))
        fade_out[int(SR * 4.2):] = 0.0

        room_pause = base.copy()
        room_pause[int(SR * 2.0):int(SR * 2.6)] = 0.003 * rng.normal(0, 1, int(SR * 0.6))

        white = rng.normal(0, 1, len(t))
        freqs = np.fft.rfftfreq(len(white), 1.0 / SR)
        pink = np.fft.irfft(np.fft.rfft(white) / (1.0 + (freqs / 800.0) ** 1.5), n=len(white))
        pink = pink / (np.sqrt(np.mean(pink ** 2)) + 1e-9) * 0.06

        # Moderate hiss / low-freq drone should NOT false-positive (removed fragile complex detectors)
        mild_hiss = base + 0.03 * rng.normal(0, 1, len(t))
        bass_drone = base * 0.5 + 0.12 * np.sin(2 * np.pi * 50 * t)

        for name, arr in [
            ('normal_speech_music', base),
            ('normal_pure_sine', 0.999 * np.sin(2 * np.pi * 440 * t)),
            ('normal_fade_out', fade_out),
            ('normal_room_pause', room_pause),
            ('normal_rain_ambiance', base * 0.5 + pink),
            ('normal_mild_hiss', mild_hiss),
            ('normal_bass_drone', bass_drone),
        ]:
            res = inspect_audio_file(make_mp4(tmp, name, arr), book)
            assert res['status'] == 'pass', (name, res)
            assert res['displayText'] == NO_ISSUE_TEXT, (name, res)
            assert res['confirmedText'] == '', (name, res)

        # 2. The 5 high-precision objective checks
        # (a) No audio stream & whole-clip digital silence -> R13 严重
        res_no_track = inspect_audio_file(make_mp4(tmp, 'no_track', None), book)
        assert_v4_compliant(res_no_track)
        assert res_no_track['status'] == 'issue' and res_no_track['issues'][0]['ruleId'] == 'R13'
        assert res_no_track['issues'][0]['severity'] == '严重' and res_no_track['issues'][0]['timeRange'] == '全片'

        res_silent = inspect_audio_file(make_mp4(tmp, 'digital_silence', np.zeros_like(t)), book)
        assert_v4_compliant(res_silent)
        assert res_silent['status'] == 'issue' and res_silent['issues'][0]['ruleId'] == 'R13'
        assert res_silent['issues'][0]['severity'] == '严重' and res_silent['issues'][0]['timeRange'] == '全片'

        # (b) Stream truncation & abrupt trailing cutoff -> R13
        res_trunc = inspect_audio_file(make_mp4(tmp, 'stream_trunc', base[:int(SR * 3.0)], 6.0), book)
        assert_v4_compliant(res_trunc)
        assert res_trunc['status'] == 'issue' and res_trunc['issues'][0]['ruleId'] == 'R13'
        assert res_trunc['issues'][0]['severity'] == '严重'

        abrupt_tail = base.copy()
        abrupt_tail[int(SR * 3.5):] = 0.0
        res_cut = inspect_audio_file(make_mp4(tmp, 'abrupt_cut', abrupt_tail), book)
        assert_v4_compliant(res_cut)
        assert res_cut['status'] == 'issue' and res_cut['issues'][0]['ruleId'] == 'R13'

        # (c) Mid-clip audio dropout & abnormal long silence -> R13
        mid_drop = base.copy()
        mid_drop[int(SR * 2.0):int(SR * 3.5)] = 0.0
        res_mid = inspect_audio_file(make_mp4(tmp, 'mid_drop', mid_drop), book)
        assert_v4_compliant(res_mid)
        assert res_mid['status'] == 'issue' and res_mid['issues'][0]['ruleId'] == 'R13'
        assert res_mid['issues'][0]['severity'] == '中等'

        brief_drop = base.copy()
        brief_drop[int(SR * 2.0):int(SR * 2.5)] = 0.0
        res_brief = inspect_audio_file(make_mp4(tmp, 'brief_drop', brief_drop), book)
        assert_v4_compliant(res_brief)
        assert res_brief['status'] == 'issue' and res_brief['issues'][0]['ruleId'] == 'R13'
        assert res_brief['issues'][0]['severity'] == '轻微'

        # (d) Hard clipping / sustained saturation distortion -> R12
        clipped = np.clip(base * 25.0, -1.0, 1.0)
        res_clip = inspect_audio_file(make_mp4(tmp, 'clipped', clipped), book)
        assert_v4_compliant(res_clip)
        assert res_clip['status'] == 'issue' and res_clip['issues'][0]['ruleId'] == 'R12'

        # (e) Clear abnormal transient spikes -> R12
        pops = base.copy()
        for sec in (1.2, 2.4, 3.6, 4.8):
            idx = int(SR * sec)
            pops[idx:idx + 8] = [0.95, -0.92, 0.88, -0.85, 0.70, -0.60, 0.40, -0.20]
        res_pops = inspect_audio_file(make_mp4(tmp, 'pops', pops), book)
        assert_v4_compliant(res_pops)
        assert res_pops['status'] == 'issue' and res_pops['issues'][0]['ruleId'] == 'R12'

        # 3. Single-call AI integration tests (REUSE existing model call, ZERO audio upload, ZERO extra calls)
        vid_clean = setup_cached_video(tmp, '1' * 64, make_mp4(tmp, 'c_clean', base))
        vid_drop = setup_cached_video(tmp, '2' * 64, make_mp4(tmp, 'c_drop', mid_drop))
        vid_silent = setup_cached_video(tmp, '3' * 64, make_mp4(tmp, 'c_silent', None))

        captured = []

        def make_mock_transport(ai_audio_obj, ai_up_conflict_obj=None):
            def mock_transport(model, body, timeout, ctrl, meta):
                req_json = json.loads(body)
                captured.append(req_json)
                turns = req_json.get('messages') or req_json.get('input') or []
                parts = [
                    p
                    for msg in turns
                    for p in (msg['content'] if isinstance(msg['content'], list) else [])
                    if isinstance(p, dict)
                ]
                assert not any(p.get('type') in ('video_url', 'input_audio', 'audio_url', 'input_video') for p in parts), 'Audio/video must NEVER be sent!'
                payload = {
                    'items': [{
                        'cardId': 'c1',
                        'status': 'report',
                        'ruleId': 'R08',
                        'severity': '严重',
                        'normalizedDescription': '人物手指穿模',
                        'note': '',
                    }],
                }
                if ai_audio_obj is not None:
                    payload['audioInspection'] = ai_audio_obj
                if ai_up_conflict_obj is not None:
                    payload['upConflict'] = ai_up_conflict_obj
                resp = {
                    'id': 'cmpl_audio_int',
                    'choices': [{'finish_reason': 'stop', 'message': {'content': json.dumps(payload, ensure_ascii=False)}}],
                    'usage': {'prompt_tokens': 1000, 'completion_tokens': 80, 'total_tokens': 1080},
                }
                return 200, json.dumps(resp).encode('utf8')
            return mock_transport

        card_req = {'cardId': 'c1', 'timeRange': '1-2秒', 'description': '手指穿模', 'frames': [], 'video': None}

        # 3a. Clean video + no UP -> 1 single AI call, 0 audio summary injected, pass result
        captured.clear()
        out_clean = annotate_question(
            tmp,
            {'requestId': 'r_clean', 'modelKey': 'gpt-6.2-sol', 'audioVideo': vid_clean, 'cards': [card_req]},
            transport=make_mock_transport(None),
        )
        assert len(captured) == 1
        assert '本地音频客观状态摘要' not in json.dumps(captured[0], ensure_ascii=False)
        assert out_clean['formattedResult'] == '主体结构问题-主体结构崩坏（严重）：1-2秒 人物手指穿模；'
        assert out_clean['audioInspection']['status'] == 'pass'
        assert out_clean['audioInspection']['displayText'] == NO_ISSUE_TEXT

        # 3b. Defective video -> STILL 1 single AI call, concise text summary sent, AI classifies & integrates cleanly
        captured.clear()
        out_drop = annotate_question(
            tmp,
            {'requestId': 'r_drop', 'modelKey': 'gpt-6.2-sol', 'audioVideo': vid_drop, 'cards': [card_req]},
            transport=make_mock_transport({
                'status': 'issue',
                'items': [{
                    'kind': 'confirmed',
                    'ruleId': 'R13',
                    'severity': '中等',
                    'timeRange': '2-3.5秒',
                    'description': '音频中途明显中断无声',
                }],
            }),
        )
        assert len(captured) == 1, 'Must reuse existing single AI call!'
        sent_text = json.dumps(captured[0], ensure_ascii=False)
        assert '本地音频客观状态摘要' in sent_text
        assert out_drop['formattedResult'] == (
            '主体结构问题-主体结构崩坏（严重）：1-2秒 人物手指穿模；\n'
            '音频质量问题-无声音 / 声音缺失（中等）：2-3.5秒 音频中途明显中断无声；'
        )
        assert_v4_compliant(out_drop['audioInspection'])
        assert out_drop['audioInspection']['status'] == 'issue'
        assert out_drop['audioInspection']['confirmedText'] == '音频质量问题-无声音 / 声音缺失（中等）：2-3.5秒 音频中途明显中断无声；'

        # 3c. Clean audible video + UP explicitly requires whole-clip silence -> directly report V4 R05 严重 (参考对齐问题-参考理解错误) and merge into formattedResult
        captured.clear()
        out_up_mismatch = annotate_question(
            tmp,
            {
                'requestId': 'r_up_mismatch',
                'modelKey': 'gpt-6.2-sol',
                'audioVideo': vid_clean,
                'upPrompt': '海面静谧航拍，全程完全无声',
                'cards': [card_req],
            },
            transport=make_mock_transport({
                'status': 'issue',
                'items': [
                    # Even if AI mistakenly tries to emit R13 here, clean local signal must block it!
                    {'kind': 'confirmed', 'ruleId': 'R13', 'severity': '严重', 'timeRange': '全片', 'description': 'UP要求无声但有声音'},
                ],
                'upAudioCheck': {'requiresWholeSilence': True, 'note': 'UP要求全程完全无声'},
            }),
        )
        assert len(captured) == 1, 'UP check must reuse existing single AI call!'
        sent_turns = captured[0].get('messages') or captured[0].get('input')
        sent_up_part = sent_turns[-1]['content'][-1]['text']
        assert '"hasAudibleSound": true' in sent_up_part
        assert '"hasAudioStream": true' in sent_up_part
        assert_v4_compliant(out_up_mismatch['audioInspection'])
        assert out_up_mismatch['audioInspection']['status'] == 'issue'
        assert len(out_up_mismatch['audioInspection']['issues']) == 1
        assert out_up_mismatch['audioInspection']['issues'][0]['ruleId'] == 'R05'
        assert out_up_mismatch['audioInspection']['issues'][0]['severity'] == '严重'
        expected_up_line = '参考对齐问题-参考理解错误（严重）：全片 UP明确要求全片无声，但实际生成视频存在声音；'
        assert out_up_mismatch['audioInspection']['confirmedText'] == expected_up_line
        assert out_up_mismatch['audioInspection']['displayText'] == expected_up_line
        assert out_up_mismatch['formattedResult'] == (
            '主体结构问题-主体结构崩坏（严重）：1-2秒 人物手指穿模；\n' + expected_up_line
        )

        # 3d. Clean audible video + normal UP ("不要背景音乐") -> pass, no false UP conflict
        out_up_normal = annotate_question(
            tmp,
            {
                'requestId': 'r_up_normal',
                'modelKey': 'gpt-6.2-sol',
                'audioVideo': vid_clean,
                'upPrompt': '雨夜街头行走，不要背景音乐',
                'cards': [card_req],
            },
            transport=make_mock_transport({
                'status': 'pass',
                'items': [],
                'upAudioCheck': {'requiresWholeSilence': False, 'note': ''},
            }),
        )
        assert out_up_normal['audioInspection']['status'] == 'pass'
        assert out_up_normal['audioInspection']['displayText'] == NO_ISSUE_TEXT

        # 3e. Whole-clip silent video + UP explicitly requires silence -> directly report formal V4 R13 严重 (red issue card, MOS 1)
        out_up_v4_conflict = annotate_question(
            tmp,
            {
                'requestId': 'r_up_v4_conflict',
                'modelKey': 'gpt-6.2-sol',
                'audioVideo': vid_silent,
                'upPrompt': '全片静音无任何声音',
                'cards': [card_req],
            },
            transport=make_mock_transport({
                'status': 'pass',
                'items': [],
                'upAudioCheck': {'requiresWholeSilence': True, 'note': 'UP要求全片静音'},
            }),
        )
        assert_v4_compliant(out_up_v4_conflict['audioInspection'])
        assert out_up_v4_conflict['audioInspection']['status'] == 'issue'
        assert out_up_v4_conflict['audioInspection']['issues'][0]['ruleId'] == 'R13'
        assert out_up_v4_conflict['audioInspection']['issues'][0]['severity'] == '严重'
        assert out_up_v4_conflict['audioInspection']['confirmedText'] == '音频质量问题-无声音 / 声音缺失（严重）：全片 无音轨，全片无声音；'
        assert out_up_v4_conflict['audioInspection']['displayText'] == out_up_v4_conflict['audioInspection']['confirmedText']

        # 3e2. Standalone 0-card AI audio basic check (with UP -> calls model once; without UP & clean -> 0 AI calls!)
        captured.clear()
        out_standalone_ai = annotate_question(
            tmp,
            {
                'requestId': 'r_standalone_ai',
                'modelKey': 'gpt-6.2-sol',
                'audioVideo': vid_clean,
                'upPrompt': '全程静音，不要任何声音',
                'cards': [],
            },
            transport=make_mock_transport({
                'status': 'issue',
                'items': [],
                'upAudioCheck': {'requiresWholeSilence': True, 'note': '全程静音'},
            }),
        )
        assert len(captured) == 1
        assert out_standalone_ai['formattedResult'] == expected_up_line
        assert out_standalone_ai['results'] == []
        assert out_standalone_ai['audioInspection']['status'] == 'issue'
        assert out_standalone_ai['audioInspection']['confirmedText'] == expected_up_line

        captured.clear()
        out_standalone_local = annotate_question(
            tmp,
            {
                'requestId': 'r_standalone_local',
                'modelKey': 'gpt-6.2-sol',
                'audioVideo': vid_clean,
                'upPrompt': '',
                'cards': [],
            },
            transport=make_mock_transport(None),
        )
        assert len(captured) == 0, 'Clean 0-card with no UP must not call AI model!'
        assert out_standalone_local['audioInspection']['status'] == 'pass'

        # 3f. Illegal ruleId from AI -> downgraded to suspected human review, never fabricates a label
        out_bad_label = annotate_question(
            tmp,
            {'requestId': 'r_bad', 'modelKey': 'gpt-6.2-sol', 'audioVideo': vid_drop, 'cards': [card_req]},
            transport=make_mock_transport({
                'status': 'issue',
                'items': [{
                    'kind': 'confirmed',
                    'ruleId': 'R08',  # Illegal for audio section!
                    'severity': '严重',
                    'timeRange': '2-3.5秒',
                    'description': '非法标签测试',
                }],
            }),
        )
        assert_v4_compliant(out_bad_label['audioInspection'])
        assert out_bad_label['audioInspection']['status'] == 'review'
        assert out_bad_label['audioInspection']['confirmedText'] == ''

        # 3g. Whole-clip silence without UP ALWAYS enforced as R13 严重 (MOS 1), even if AI attempts to mark pass!
        out_force_silent = annotate_question(
            tmp,
            {'requestId': 'r_sil', 'modelKey': 'gpt-6.2-sol', 'audioVideo': vid_silent, 'cards': [card_req]},
            transport=make_mock_transport({'status': 'pass', 'items': []}),
        )
        assert_v4_compliant(out_force_silent['audioInspection'])
        assert out_force_silent['audioInspection']['status'] == 'issue'
        assert out_force_silent['audioInspection']['issues'][0]['ruleId'] == 'R13'
        assert out_force_silent['audioInspection']['issues'][0]['severity'] == '严重'

        # 3h. AI omits audioInspection -> clean fallback to local V4 result
        out_fallback = annotate_question(
            tmp,
            {'requestId': 'r_fb', 'modelKey': 'gpt-6.2-sol', 'audioVideo': vid_drop, 'cards': [card_req]},
            transport=make_mock_transport(None),
        )
        assert_v4_compliant(out_fallback['audioInspection'])
        assert out_fallback['audioInspection']['status'] == 'issue'

        # 3i. UP prompt self-conflict check: single-call integration (with cards + audio, 0-card combined, 0-card UP-only, OFF, empty UP)
        # Never enters formattedResult!
        captured.clear()
        out_conflict_all = annotate_question(
            tmp,
            {
                'requestId': 'r_conf_all',
                'modelKey': 'gpt-6.2-sol',
                'audioVideo': vid_clean,
                'checkUpConflict': True,
                'upPrompt': '开头要求完全无声，末尾又要求加入激昂交响乐配乐',
                'cards': [card_req],
            },
            transport=make_mock_transport(
                {'status': 'pass', 'items': [], 'upAudioCheck': {'requiresWholeSilence': False, 'note': ''}},
                {'hasConflict': True, 'summary': '开头要求完全无声，末尾又要求加入激昂交响乐配乐'},
            ),
        )
        assert len(captured) == 1, 'Cards + audio + UP conflict must run in ONE single AI call!'
        assert '提示词冲突检测要求' in json.dumps(captured[0], ensure_ascii=False)
        assert out_conflict_all['upConflict']['status'] == 'issue'
        assert out_conflict_all['upConflict']['displayText'] == '检测到疑似 UP 冲突：开头要求完全无声，末尾又要求加入激昂交响乐配乐'
        assert out_conflict_all['formattedResult'] == '主体结构问题-主体结构崩坏（严重）：1-2秒 人物手指穿模；', 'UP conflict must NEVER enter formattedResult!'

        # 0-card + audio ON + UP conflict ON -> ONE lightweight single AI call
        captured.clear()
        out_0card_both = annotate_question(
            tmp,
            {
                'requestId': 'r_0card_both',
                'modelKey': 'gpt-6.2-sol',
                'audioVideo': vid_clean,
                'checkUpConflict': True,
                'upPrompt': '白天正午阳光直射，同时要求是午夜漆黑星空',
                'cards': [],
            },
            transport=make_mock_transport(
                {'status': 'pass', 'items': [], 'upAudioCheck': {'requiresWholeSilence': False, 'note': ''}},
                {'hasConflict': True, 'summary': '同时要求白天正午阳光与午夜漆黑星空'},
            ),
        )
        assert len(captured) == 1, '0-card audio + UP conflict must merge into ONE single lightweight call!'
        assert out_0card_both['audioInspection']['status'] == 'pass'
        assert out_0card_both['upConflict']['status'] == 'issue'
        assert out_0card_both['formattedResult'] == ''

        # 0-card + audio OFF + UP conflict ON -> ONE lightweight text-only AI call
        captured.clear()
        out_0card_up_only = annotate_question(
            tmp,
            {
                'requestId': 'r_0card_up',
                'modelKey': 'gpt-6.2-sol',
                'checkUpConflict': True,
                'upPrompt': '人物穿红衣，镜头全程保持静止，同时要求人物穿蓝衣并快速环绕运镜',
                'cards': [],
            },
            transport=make_mock_transport(
                None,
                {'hasConflict': True, 'summary': '服装颜色与运镜方式前后冲突'},
            ),
        )
        assert len(captured) == 1
        assert 'audioInspection' not in out_0card_up_only
        assert out_0card_up_only['upConflict']['status'] == 'issue'
        assert out_0card_up_only['formattedResult'] == ''

        # 0-card + UP conflict ON + empty UP -> 0 AI calls, unavailable
        captured.clear()
        out_0card_empty_up = annotate_question(
            tmp,
            {'requestId': 'r_0card_empty_up', 'modelKey': 'gpt-6.2-sol', 'checkUpConflict': True, 'upPrompt': '', 'cards': []},
            transport=make_mock_transport(None),
        )
        assert len(captured) == 0
        assert out_0card_empty_up['upConflict']['status'] == 'unavailable'

        # 4. Unavailable video & local-only /audio/check dispatch (0 AI calls)
        res_unavail = inspect_audio(tmp, None)
        assert res_unavail['status'] == 'unavailable' and res_unavail['displayText'] == UNAVAILABLE_TEXT

        orig_cache = server.CACHE
        try:
            server.CACHE = tmp
            http_res = server.dispatch('/audio/check', {}, json.dumps({'video': vid_clean}).encode('utf8'))
            assert http_res['status'] == 'pass' and http_res['displayText'] == NO_ISSUE_TEXT
        finally:
            server.CACHE = orig_cache

    print('PASS streamlined 5-check local audio analysis + single-call AI V4 integration (0 audio upload, 0 extra calls)')


if __name__ == '__main__':
    main()
