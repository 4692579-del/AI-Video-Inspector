"""Local objective audio signal analysis + R2V V4 integration helpers.

Core principles:
- NEVER upload audio files or raw audio data to AI models.
- Only detect 5 high-precision, objectively reliable signal defects locally via FFprobe/FFmpeg:
  1. Missing audio stream / whole-clip digital silence
  2. Abnormal long digital silence / mid-clip audio dropout
  3. Audio stream ending early / abrupt trailing truncation
  4. Clear hard clipping / sustained saturation distortion
  5. Clear abnormal impulsive transient spikes (pops/clicks)
- Drop high-false-positive heuristics (hum, broadband noise/hiss, subjective loudness).
- Strictly use R2V V4 audio labels (R12, R13, R14) and legal severities (轻微/中等/严重).
  Whole-clip silence is always enforced as R13 严重 (MOS 1, no silence exemption).
"""
from __future__ import annotations

import json
from pathlib import Path
import re
import subprocess

import numpy as np

from decode import run
from extract import validate_video_ref
from rulebook import load_rulebook

NO_ISSUE_TEXT = '未发现明确的基础音频质量问题'
UNAVAILABLE_TEXT = '未获取到生成视频，未执行音频基础检测'
REVIEW_PREFIX = '疑似异常，建议人工复核'
UP_MISMATCH_PREFIX = 'UP 音频要求与生成结果不一致'

LEGAL_AUDIO_RULES = ('R12', 'R13', 'R14')
ALL_AUDIO_SECTION_RULES = ('R05', 'R12', 'R13', 'R14')
SEVERITY_RANK = {'轻微': 1, '中等': 2, '严重': 3}
MAX_ANALYZE_SECONDS = 600


def _fmt_sec(sec: float) -> str:
    val = round(max(0.0, float(sec)), 1)
    if val == 0.0:
        return '0'
    return str(int(val)) if val.is_integer() else f'{val:.1f}'


def _fmt_range(start: float, end: float, total_dur: float) -> str:
    start = max(0.0, float(start))
    end = max(start, float(end))
    if total_dur > 0 and start <= 0.35 and end >= total_dur - 0.35 and (end - start) >= total_dur * 0.85:
        return '全片'
    s_txt = _fmt_sec(start)
    e_txt = _fmt_sec(end)
    if end - start < 0.1 or s_txt == e_txt:
        return f'{s_txt}秒'
    return f'{s_txt}-{e_txt}秒'


def _merge_intervals(intervals: list[tuple[float, float]], max_gap: float = 0.6) -> list[tuple[float, float]]:
    if not intervals:
        return []
    ordered = sorted(intervals, key=lambda x: (x[0], x[1]))
    merged = [ordered[0]]
    for s, e in ordered[1:]:
        ps, pe = merged[-1]
        if s <= pe + max_gap:
            merged[-1] = (ps, max(pe, e))
        else:
            merged.append((s, e))
    return merged


def _summarize_ranges(intervals: list[tuple[float, float]], total_dur: float) -> str:
    merged = _merge_intervals(intervals)
    if not merged:
        return '全片'
    covered = sum(max(0.0, e - s) for s, e in merged)
    if total_dur > 0 and covered >= total_dur * 0.82 and merged[0][0] <= 0.4 and merged[-1][1] >= total_dur - 0.4:
        return '全片'
    labels = [_fmt_range(s, e, total_dur) for s, e in merged]
    if len(labels) <= 3:
        return '、'.join(labels)
    return f'{labels[0]}、{labels[1]}等多处（共{len(labels)}处）'


def _mask_to_intervals(mask: np.ndarray, hop_sec: float, win_sec: float, total_dur: float) -> list[tuple[float, float]]:
    if mask.size == 0 or not np.any(mask):
        return []
    padded = np.concatenate(([0], mask.astype(np.int8), [0]))
    diff = np.diff(padded)
    starts = np.where(diff == 1)[0]
    ends = np.where(diff == -1)[0]
    out = []
    for s, e in zip(starts, ends):
        t0 = float(s) * hop_sec
        t1 = min(total_dur, float(e - 1) * hop_sec + win_sec)
        if t1 > t0:
            out.append((t0, t1))
    return out


def _overlaps_any(interval: tuple[float, float], others: list[tuple[float, float]], pad: float = 0.2) -> bool:
    s, e = interval
    for os_, oe in others:
        if s <= oe + pad and e >= os_ - pad:
            return True
    return False


def _normalize_audio_rule_id(raw_id) -> str:
    s = str(raw_id or '').strip().upper()
    m = re.fullmatch(r'R0*(\d{1,2})', s)
    if not m:
        return ''
    rid = f'R{int(m.group(1)):02d}'
    return rid if rid in LEGAL_AUDIO_RULES else ''


def _clean_text(raw: str) -> str:
    text = ' '.join(str(raw or '').splitlines()).strip()
    text = re.sub(r'\*\*|__|`|#+', '', text).strip(' \t"“”\'‘’')
    text = re.sub(r'^[^：:\n]{2,18}-[^：:\n]{2,18}[（(](?:轻微|中等|严重)[）)]\s*[：:]\s*', '', text)
    return text.rstrip(' \t；;。.，,！!？?').strip()


def _make_confirmed_issue(book: dict, rule_id: str, severity: str, time_range: str, description: str) -> dict:
    if rule_id not in ALL_AUDIO_SECTION_RULES:
        raise ValueError(f'音频基础检测仅允许使用 V4 合法标签 ({", ".join(ALL_AUDIO_SECTION_RULES)})，收到: {rule_id}')
    rule = book['rulesById'][rule_id]
    if severity not in rule['allowedSeverities']:
        raise ValueError(f'规则 {rule_id} 不允许严重程度 {severity}')
    tr = ' '.join(str(time_range or '').split()).strip()
    desc = _clean_text(description)
    if tr and desc.startswith(tr):
        desc = desc[len(tr):].lstrip(' ，,：:、')
    body = f'{tr} {desc}' if tr else desc
    line = f"{rule['dimension']}-{rule['subtype']}（{severity}）：{body}；"
    return {
        'ruleId': rule_id,
        'dimension': rule['dimension'],
        'subtype': rule['subtype'],
        'severity': severity,
        'timeRange': tr,
        'description': desc,
        'formattedLine': line,
    }


def _make_suspected(time_range: str, description: str) -> dict:
    tr = ' '.join(str(time_range or '').split()).strip()
    desc = _clean_text(description)
    if tr and desc.startswith(tr):
        desc = desc[len(tr):].lstrip(' ，,：:、')
    body = f'{tr} {desc}' if tr else desc
    return {
        'timeRange': tr,
        'description': desc,
        'formattedLine': f'{REVIEW_PREFIX}：{body}',
    }


def _build_response(status: str, issues: list[dict], suspected: list[dict], fallback_text: str = '') -> dict:
    confirmed_lines = [item['formattedLine'] for item in issues]
    suspected_lines = [item['formattedLine'] for item in suspected]
    if issues:
        return {
            'status': 'issue',
            'issues': issues,
            'suspected': suspected,
            'confirmedText': '\n'.join(confirmed_lines),
            'displayText': '\n'.join([*confirmed_lines, *suspected_lines]),
        }
    if suspected:
        return {
            'status': 'review',
            'issues': [],
            'suspected': suspected,
            'confirmedText': '',
            'displayText': '\n'.join(suspected_lines),
        }
    return {
        'status': status,
        'issues': [],
        'suspected': [],
        'confirmedText': '',
        'displayText': fallback_text or NO_ISSUE_TEXT,
    }


def _probe_and_decode(movie_path: Path) -> tuple[str, dict]:
    """Probe MP4 streams via ffprobe and decode default audio track to float32 PCM locally."""
    source = ['-protocol_whitelist', 'file', '-f', 'mov', '-i', str(movie_path)]
    probe = run(
        'ffprobe', '-v', 'error',
        '-show_entries',
        'format=duration:stream=index,codec_type,sample_rate,channels,duration:stream_disposition=default',
        '-of', 'json',
        *source,
        timeout=15,
    )
    if probe.stderr.strip():
        return 'error', {'reason': '音轨元数据读取异常'}

    meta = json.loads(probe.stdout)
    streams = meta.get('streams') or []
    fmt_dur = float(meta.get('format', {}).get('duration') or 0.0)
    v_streams = [s for s in streams if s.get('codec_type') == 'video']
    a_streams = [s for s in streams if s.get('codec_type') == 'audio']

    v_dur = fmt_dur
    if v_streams and v_streams[0].get('duration'):
        try:
            v_dur = max(v_dur, float(v_streams[0]['duration']))
        except (TypeError, ValueError):
            pass

    if not a_streams:
        return 'no_stream', {'videoDuration': v_dur}

    track = next((s for s in a_streams if s.get('disposition', {}).get('default')), a_streams[0])
    sr = int(track.get('sample_rate') or 48000)
    channels = max(1, int(track.get('channels') or 1))
    stream_idx = int(track['index'])

    proc = subprocess.run(
        [
            run.__globals__['tool']('ffmpeg'),
            '-nostdin', '-v', 'error', '-xerror',
            *source,
            '-t', str(MAX_ANALYZE_SECONDS),
            '-map', f'0:{stream_idx}',
            '-vn', '-sn', '-dn',
            '-f', 'f32le', '-acodec', 'pcm_f32le',
            '-',
        ],
        capture_output=True,
        timeout=30,
    )
    if proc.returncode != 0:
        return 'error', {'reason': '音频流解码失败'}

    raw = np.frombuffer(proc.stdout, dtype=np.float32)
    usable = (len(raw) // channels) * channels
    if usable == 0:
        return 'empty', {'videoDuration': v_dur}

    samples = raw[:usable].reshape(-1, channels)
    if not np.all(np.isfinite(samples)):
        samples = np.nan_to_num(samples, nan=0.0, posinf=1.0, neginf=-1.0)

    audio_dur = samples.shape[0] / float(sr)
    return 'ok', {
        'samples': samples,
        'sr': sr,
        'channels': channels,
        'audioDuration': audio_dur,
        'videoDuration': max(v_dur, audio_dur),
    }


def _detect_silence_and_truncation(
    samples: np.ndarray,
    sr: int,
    audio_dur: float,
    video_dur: float,
) -> tuple[list[dict], bool]:
    """Detect objective missing audio: whole-clip silence, stream truncation, hard cut-off, dropouts."""
    eps = 1e-12
    peak_per_sample = np.max(np.abs(samples), axis=1)
    energy_per_sample = np.mean(samples.astype(np.float64) ** 2, axis=1)

    overall_peak_db = float(20.0 * np.log10(float(np.max(peak_per_sample)) + eps))
    overall_rms_db = float(10.0 * np.log10(float(np.mean(energy_per_sample)) + eps))

    # 1. Whole-clip digital silence (always R13 严重, MOS 1, no silence exemption)
    if overall_peak_db <= -68.0 or overall_rms_db <= -72.0:
        return [{
            'type': 'whole_silence',
            'kind': 'confirmed',
            'mandatory': True,
            'ruleId': 'R13',
            'severity': '严重',
            'timeRange': '全片',
            'description': '全片无声音',
            'evidence': f'全片音频峰值 {overall_peak_db:.1f}dBFS，均方根电平 {overall_rms_db:.1f}dBFS',
        }], True

    findings: list[dict] = []
    win_sec = 0.05
    win = max(1, int(round(sr * win_sec)))
    n_frames = len(peak_per_sample) // win
    if n_frames < 4:
        return [], False

    trimmed_e = energy_per_sample[:n_frames * win].reshape(n_frames, win)
    trimmed_p = peak_per_sample[:n_frames * win].reshape(n_frames, win)
    frame_rms_db = 10.0 * np.log10(np.mean(trimmed_e, axis=1) + eps)
    frame_peak_db = 20.0 * np.log10(np.max(trimmed_p, axis=1) + eps)

    active_frames = frame_rms_db > -55.0
    if not np.any(active_frames):
        return [], False
    active_rms_db = float(np.percentile(frame_rms_db[active_frames], 60))

    # 2. Container-level stream truncation (audio ends >= 1.0s earlier than video)
    stream_gap = video_dur - audio_dur
    has_stream_truncation = video_dur >= 2.0 and stream_gap >= 1.0

    # 3. Dead digital silence segments (<= -70 dBFS RMS & <= -62 dBFS peak)
    dead_mask = (frame_rms_db <= -70.0) & (frame_peak_db <= -62.0)
    padded = np.concatenate(([0], dead_mask.astype(np.int8), [0]))
    diff = np.diff(padded)
    starts = np.where(diff == 1)[0]
    ends = np.where(diff == -1)[0]

    trailing_handled = False
    mid_confirmed: list[tuple[float, float, str]] = []
    mid_suspected: list[tuple[float, float]] = []

    for s, e in zip(starts, ends):
        t0 = float(s) * win_sec
        t1 = min(audio_dur, float(e) * win_sec)
        dur = t1 - t0
        if dur < 0.35:
            continue

        pre_slice = frame_rms_db[max(0, s - 8):s]
        post_slice = frame_rms_db[e:min(n_frames, e + 8)]
        pre_rms = float(np.max(pre_slice)) if pre_slice.size else -120.0
        post_rms = float(np.max(post_slice)) if post_slice.size else -120.0

        pre_near = float(np.max(frame_rms_db[max(0, s - 2):s])) if s > 0 else -120.0
        post_near = float(np.max(frame_rms_db[e:min(n_frames, e + 2)])) if e < n_frames else -120.0
        pre_early = float(np.max(frame_rms_db[max(0, s - 8):max(0, s - 3)])) if s >= 4 else pre_near
        post_late = float(np.max(frame_rms_db[min(n_frames, e + 3):min(n_frames, e + 8)])) if e + 4 <= n_frames else post_near

        smooth_fade_out = (s >= 4) and (
            ((pre_early - pre_near) >= 8.0 and float(frame_rms_db[s - 1]) < float(frame_rms_db[s - 2]) - 2.0)
            or (
                (pre_early - float(frame_rms_db[s - 1])) >= 14.0
                and float(frame_rms_db[s - 1]) < float(frame_rms_db[s - 2]) - 4.0
                and float(frame_rms_db[s - 2]) < float(frame_rms_db[s - 4]) - 3.0
            )
        )
        smooth_fade_in = (e + 4 <= n_frames) and (
            ((post_late - post_near) >= 8.0 and float(frame_rms_db[e]) < float(frame_rms_db[e + 1]) - 2.0)
            or (
                (post_late - float(frame_rms_db[e])) >= 14.0
                and float(frame_rms_db[e]) < float(frame_rms_db[e + 1]) - 4.0
                and float(frame_rms_db[e + 1]) < float(frame_rms_db[e + 3]) - 3.0
            )
        )
        abrupt_in = s > 0 and pre_near > -38.0 and not smooth_fade_out
        abrupt_out = e < n_frames and post_near > -38.0 and not smooth_fade_in

        # Trailing dead silence reaching end of clip
        if e >= n_frames - 1:
            end_t = video_dur if has_stream_truncation else t1
            tail_dur = end_t - t0
            if has_stream_truncation or (abrupt_in and tail_dur >= 0.8):
                trailing_handled = True
                sev = '严重' if (tail_dur >= 2.0 or tail_dur / video_dur >= 0.25) else '中等'
                desc = '音频明显截断，后段持续无声' if abrupt_in else '音轨提前结束，后段声音明显截断'
                findings.append({
                    'type': 'trailing_truncation',
                    'kind': 'confirmed',
                    'ruleId': 'R13',
                    'severity': sev,
                    'timeRange': _fmt_range(t0, end_t, video_dur),
                    'description': desc,
                    'evidence': f'后段无声时长 {tail_dur:.1f}s（总时长 {video_dur:.1f}s，{"突发截断" if abrupt_in else "音轨提前结束"}）',
                })
            elif tail_dur >= 3.0 and tail_dur / video_dur >= 0.35:
                trailing_handled = True
                findings.append({
                    'type': 'trailing_silence_suspected',
                    'kind': 'suspected',
                    'ruleId': '',
                    'severity': '',
                    'timeRange': _fmt_range(t0, end_t, video_dur),
                    'description': '后段持续数字静音，请人工确认是否为合理淡出或声音截断',
                    'evidence': f'后段持续数字静音 {tail_dur:.1f}s（非突发硬截断）',
                })
            continue

        # Leading dead silence at clip start
        if s == 0:
            if dur >= 2.5 and dur / video_dur >= 0.30 and active_rms_db > -45.0:
                sev = '严重' if dur / video_dur >= 0.45 else '中等'
                findings.append({
                    'type': 'leading_silence',
                    'kind': 'confirmed',
                    'ruleId': 'R13',
                    'severity': sev,
                    'timeRange': _fmt_range(0.0, t1, video_dur),
                    'description': '开头长时间无声音',
                    'evidence': f'开头持续数字静音 {dur:.1f}s（总时长 {video_dur:.1f}s）',
                })
            continue

        # Mid-clip dead digital silence / dropout
        if dur >= 2.0 and (pre_rms > -48.0 or post_rms > -48.0):
            mid_confirmed.append((t0, t1, '严重'))
        elif dur >= 0.8 and (abrupt_in or abrupt_out or (pre_rms > -40.0 and post_rms > -40.0)):
            mid_confirmed.append((t0, t1, '中等'))
        elif dur >= 0.35 and abrupt_in and abrupt_out:
            mid_confirmed.append((t0, t1, '轻微'))
        elif dur >= 1.5 and pre_rms > -45.0 and post_rms > -45.0:
            mid_suspected.append((t0, t1))

    if has_stream_truncation and not trailing_handled:
        sev = '严重' if (stream_gap >= 2.0 or stream_gap / video_dur >= 0.25) else '中等'
        findings.append({
            'type': 'stream_truncation',
            'kind': 'confirmed',
            'ruleId': 'R13',
            'severity': sev,
            'timeRange': _fmt_range(audio_dur, video_dur, video_dur),
            'description': '音轨提前结束，后段声音明显截断',
            'evidence': f'音轨时长 {audio_dur:.1f}s，视频时长 {video_dur:.1f}s，尾部缺失 {stream_gap:.1f}s',
        })

    if mid_confirmed:
        total_mid = sum(e - s for s, e, _ in mid_confirmed)
        max_sev = max((sev for _, _, sev in mid_confirmed), key=lambda x: SEVERITY_RANK[x])
        if total_mid >= 2.5 or total_mid / video_dur >= 0.25:
            max_sev = '严重'
        elif max_sev == '轻微' and (len(mid_confirmed) >= 3 or total_mid >= 1.0):
            max_sev = '中等'
        ivs = [(s, e) for s, e, _ in mid_confirmed]
        desc = '音频中途明显中断，持续无声' if max_sev == '严重' else (
            '音频中途出现明显中断静音' if max_sev == '中等' else '音频中途出现短暂中断无声'
        )
        findings.append({
            'type': 'mid_dropout',
            'kind': 'confirmed',
            'ruleId': 'R13',
            'severity': max_sev,
            'timeRange': _summarize_ranges(ivs, video_dur),
            'description': desc,
            'evidence': f'中途数字静音中断累计 {total_mid:.1f}s（共 {len(ivs)} 段）',
        })

    if mid_suspected:
        ivs = _merge_intervals(mid_suspected)
        total_s = sum(e - s for s, e in ivs)
        findings.append({
            'type': 'mid_silence_suspected',
            'kind': 'suspected',
            'ruleId': '',
            'severity': '',
            'timeRange': _summarize_ranges(ivs, video_dur),
            'description': '中途存在较长数字静音段，请人工确认是否为合理停顿或音频中断',
            'evidence': f'中途非突发数字静音累计 {total_s:.1f}s',
        })

    return findings, False


def _detect_clipping(samples: np.ndarray, sr: int, audio_dur: float) -> tuple[list[dict], list[tuple[float, float]]]:
    """Detect objective hard clipping & sustained saturation distortion (immune to AAC 1-2 sample overshoots)."""
    n_samples, n_ch = samples.shape
    if n_samples < int(sr * 0.2):
        return [], []

    win_sec = 0.25
    win = max(1, int(round(sr * win_sec)))
    n_win = n_samples // win
    if n_win == 0:
        return [], []

    clipped_run_mask = np.zeros(n_samples, dtype=bool)
    run_starts_all = []

    for ch in range(n_ch):
        sig = samples[:, ch]
        abs_sig = np.abs(sig)
        dx = np.abs(np.diff(sig, prepend=sig[0]))

        # Full-scale / AAC-quantized flat-top saturated runs
        sat = abs_sig >= 0.95
        if np.any(sat):
            p = np.concatenate(([0], sat.astype(np.int8), [0]))
            d = np.diff(p)
            for s, e in zip(np.where(d == 1)[0], np.where(d == -1)[0]):
                length = e - s
                if length >= 5 and float(np.mean(dx[s + 1:e])) <= 0.015:
                    clipped_run_mask[s:e] = True
                    run_starts_all.append(s)
                elif length >= 4 and float(np.min(abs_sig[s:e])) >= 0.992:
                    clipped_run_mask[s:e] = True
                    run_starts_all.append(s)

        # Attenuated literal PCM flat-top clipping
        flat = (abs_sig >= 0.45) & (dx <= 1e-5)
        if np.any(flat):
            p = np.concatenate(([0], flat.astype(np.int8), [0]))
            d = np.diff(p)
            for s, e in zip(np.where(d == 1)[0], np.where(d == -1)[0]):
                if e - s >= 6:
                    clipped_run_mask[s:e] = True
                    run_starts_all.append(s)

    if not run_starts_all:
        return [], []

    run_starts_arr = np.array(run_starts_all, dtype=np.int64)
    runs_per_win = np.bincount(np.minimum(run_starts_arr // win, n_win - 1), minlength=n_win)
    clip_frac_per_win = np.mean(clipped_run_mask[:n_win * win].reshape(n_win, win), axis=1)

    mono = np.mean(samples, axis=1)
    confirmed_win = np.zeros(n_win, dtype=bool)
    suspected_win = np.zeros(n_win, dtype=bool)

    for w_idx in range(n_win):
        r_cnt = int(runs_per_win[w_idx])
        c_frac = float(clip_frac_per_win[w_idx])
        if r_cnt < 4 and c_frac < 0.006:
            continue
        seg = mono[w_idx * win:(w_idx + 1) * win]
        trim = len(seg) // 6
        core = seg[trim:len(seg) - trim] if len(seg) >= 64 else seg
        spec = np.abs(np.fft.rfft(core * np.hanning(len(core)))) ** 2
        total_e = float(np.sum(spec)) + 1e-18
        peak_bin = int(np.argmax(spec))
        pure_tone_ratio = float(np.sum(spec[max(0, peak_bin - 3):min(len(spec), peak_bin + 4)]) / total_e)
        if pure_tone_ratio > 0.95:
            continue

        if c_frac >= 0.015 or (c_frac >= 0.008 and r_cnt >= 8):
            confirmed_win[w_idx] = True
        elif c_frac >= 0.006 and r_cnt >= 5:
            suspected_win[w_idx] = True

    confirmed_ivs = _merge_intervals(_mask_to_intervals(confirmed_win, win_sec, win_sec, audio_dur))
    suspected_ivs = _merge_intervals(_mask_to_intervals(suspected_win, win_sec, win_sec, audio_dur))
    suspected_ivs = [iv for iv in suspected_ivs if not _overlaps_any(iv, confirmed_ivs)]

    findings: list[dict] = []
    if confirmed_ivs:
        total_dur = sum(e - s for s, e in confirmed_ivs)
        coverage = total_dur / max(audio_dur, 0.1)
        max_frac = float(np.max(clip_frac_per_win[confirmed_win]))
        if (coverage >= 0.35 and max_frac >= 0.02) or (total_dur >= 3.0 and max_frac >= 0.03) or coverage >= 0.55:
            sev = '严重'
            desc = '大范围严重削波失真与破音'
        elif coverage >= 0.12 or total_dur >= 1.0 or len(confirmed_ivs) >= 3 or max_frac >= 0.025:
            sev = '中等'
            desc = '反复出现明显削波失真与破音'
        else:
            sev = '轻微'
            desc = '局部出现轻微削波破音'
        findings.append({
            'type': 'clipping_distortion',
            'kind': 'confirmed',
            'ruleId': 'R12',
            'severity': sev,
            'timeRange': _summarize_ranges(confirmed_ivs, audio_dur),
            'description': desc,
            'evidence': f'平顶饱和削波累计 {total_dur:.1f}s（占比 {coverage:.0%}，峰值窗口削波率 {max_frac:.1%}）',
        })
    elif suspected_ivs:
        total_sus = sum(e - s for s, e in suspected_ivs)
        if total_sus >= 0.5 or len(suspected_ivs) >= 2:
            findings.append({
                'type': 'clipping_suspected',
                'kind': 'suspected',
                'ruleId': '',
                'severity': '',
                'timeRange': _summarize_ranges(suspected_ivs, audio_dur),
                'description': '局部峰值接近削波门限，请人工确认是否存在轻微破音失真',
                'evidence': f'疑似削波窗口累计 {total_sus:.1f}s',
            })

    return findings, confirmed_ivs


def _detect_transient_spikes(
    samples: np.ndarray,
    sr: int,
    audio_dur: float,
    already_clipped: list[tuple[float, float]],
) -> list[dict]:
    """Detect clear abnormal impulsive transient spikes (digital pops/clicks/glitches)."""
    hop_sec = 0.01
    hop = max(1, int(round(sr * hop_sec)))
    if samples.shape[0] < hop * 20:
        return []

    d1 = np.max(np.abs(np.diff(samples, axis=0)), axis=1)
    d2 = np.max(np.abs(samples[2:] - 2.0 * samples[1:-1] + samples[:-2]), axis=1)
    nf = min(len(d1) // hop, len(d2) // hop)
    if nf < 20:
        return []

    step_peak = np.max(d1[:nf * hop].reshape(nf, hop), axis=1)
    d2_peak = np.max(d2[:nf * hop].reshape(nf, hop), axis=1)

    confirmed_times: list[float] = []
    suspected_times: list[float] = []

    for i in range(nf):
        sp = float(step_peak[i])
        if sp < 0.48:
            continue
        dp = float(d2_peak[i])
        if dp < 0.65:
            continue

        t = (i + 0.5) * hop_sec
        if t < 0.05 or t > audio_dur - 0.05:
            continue
        if _overlaps_any((t, t), already_clipped, pad=0.15):
            continue

        left = step_peak[max(0, i - 15):max(0, i - 2)]
        right = step_peak[min(nf, i + 3):min(nf, i + 16)]
        neighbors = np.concatenate((left, right)) if (left.size or right.size) else np.array([0.05])
        base = float(np.median(neighbors))
        ratio = sp / (base + 0.015)

        if sp >= 0.58 and dp >= 0.75 and ratio >= 8.0:
            if not confirmed_times or (t - confirmed_times[-1]) >= 0.15:
                confirmed_times.append(t)
        elif sp >= 0.48 and dp >= 0.65 and ratio >= 10.0:
            if not suspected_times or (t - suspected_times[-1]) >= 0.20:
                suspected_times.append(t)

    if confirmed_times:
        cnt = len(confirmed_times)
        ivs = _merge_intervals([(max(0.0, t - 0.05), min(audio_dur, t + 0.05)) for t in confirmed_times], max_gap=0.5)
        if cnt >= 10:
            sev, desc = '严重', '频繁出现明显异常爆音'
        elif cnt >= 3:
            sev, desc = '中等', '多次出现明显异常爆音'
        else:
            sev, desc = '轻微', '偶发明显异常爆音'
        return [{
            'type': 'transient_spike',
            'kind': 'confirmed',
            'ruleId': 'R12',
            'severity': sev,
            'timeRange': _summarize_ranges(ivs, audio_dur),
            'description': desc,
            'evidence': f'检测到 {cnt} 处极端波形瞬态跳变（远高于前后局部基线）',
        }]

    if len(suspected_times) >= 2:
        ivs = _merge_intervals([(max(0.0, t - 0.05), min(audio_dur, t + 0.05)) for t in suspected_times], max_gap=0.5)
        return [{
            'type': 'transient_spike_suspected',
            'kind': 'suspected',
            'ruleId': '',
            'severity': '',
            'timeRange': _summarize_ranges(ivs, audio_dur),
            'description': '检测到瞬态脉冲尖峰，请人工确认是否为正常音效或偶发爆音',
            'evidence': f'检测到 {len(suspected_times)} 处中等强度瞬态尖峰',
        }]

    return []


def analyze_local_audio_file(movie_path: Path) -> dict:
    """Run local-only objective FFprobe/FFmpeg signal analysis on an MP4 file."""
    try:
        state, data = _probe_and_decode(movie_path)
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        return {
            'available': True,
            'hasAudioStream': None,
            'hasAudibleSound': None,
            'videoDuration': 0.0,
            'findings': [{
                'type': 'decode_error',
                'kind': 'suspected',
                'ruleId': '',
                'severity': '',
                'timeRange': '全片',
                'description': '音频流读取或解码异常，请人工播放复核',
                'evidence': '本地 FFprobe/FFmpeg 解析超时或失败',
            }],
            'wholeSilent': False,
        }

    if state == 'error':
        return {
            'available': True,
            'hasAudioStream': None,
            'hasAudibleSound': None,
            'videoDuration': 0.0,
            'findings': [{
                'type': 'decode_error',
                'kind': 'suspected',
                'ruleId': '',
                'severity': '',
                'timeRange': '全片',
                'description': f"{data.get('reason') or '音频流解析异常'}，请人工播放复核",
                'evidence': str(data.get('reason') or '解析异常'),
            }],
            'wholeSilent': False,
        }

    if state == 'no_stream':
        return {
            'available': True,
            'hasAudioStream': False,
            'hasAudibleSound': False,
            'videoDuration': float(data.get('videoDuration') or 0.0),
            'findings': [{
                'type': 'no_audio_stream',
                'kind': 'confirmed',
                'mandatory': True,
                'ruleId': 'R13',
                'severity': '严重',
                'timeRange': '全片',
                'description': '无音轨，全片无声音',
                'evidence': 'FFprobe 未检测到任何音频流',
            }],
            'wholeSilent': True,
        }

    if state == 'empty':
        return {
            'available': True,
            'hasAudioStream': True,
            'hasAudibleSound': False,
            'videoDuration': float(data.get('videoDuration') or 0.0),
            'findings': [{
                'type': 'empty_audio_stream',
                'kind': 'confirmed',
                'mandatory': True,
                'ruleId': 'R13',
                'severity': '严重',
                'timeRange': '全片',
                'description': '音轨无有效音频数据，全片无声音',
                'evidence': '音频流解码后采样数为 0',
            }],
            'wholeSilent': True,
        }

    samples = data['samples']
    sr = data['sr']
    audio_dur = data['audioDuration']
    video_dur = data['videoDuration']

    findings, whole_silent = _detect_silence_and_truncation(samples, sr, audio_dur, video_dur)
    if whole_silent:
        return {
            'available': True,
            'hasAudioStream': True,
            'hasAudibleSound': False,
            'videoDuration': video_dur,
            'findings': findings,
            'wholeSilent': True,
        }

    clip_findings, clipped_ivs = _detect_clipping(samples, sr, audio_dur)
    spike_findings = _detect_transient_spikes(samples, sr, audio_dur, clipped_ivs)
    findings.extend(clip_findings)
    findings.extend(spike_findings)

    return {
        'available': True,
        'hasAudioStream': True,
        'hasAudibleSound': True,
        'videoDuration': video_dur,
        'findings': findings,
        'wholeSilent': False,
    }


def analyze_local_audio(cache_dir: Path, video: dict | None) -> dict:
    """Run local-only objective audio analysis on a cached generated video reference."""
    if not isinstance(video, dict) or video.get('role') != 'generated' or not video.get('key'):
        return {
            'available': False,
            'hasAudioStream': None,
            'hasAudibleSound': None,
            'videoDuration': 0.0,
            'findings': [],
            'wholeSilent': False,
        }
    try:
        folder = validate_video_ref(cache_dir, 'generated', video['key'])
    except ValueError:
        return {
            'available': False,
            'hasAudioStream': None,
            'hasAudibleSound': None,
            'videoDuration': 0.0,
            'findings': [],
            'wholeSilent': False,
        }
    return analyze_local_audio_file(folder / 'video.mp4')


def format_local_report(local_report: dict, book: dict | None = None) -> dict:
    """Deterministically format local objective findings into R2V V4 audioInspection output."""
    if not local_report.get('available'):
        return _build_response('unavailable', [], [], UNAVAILABLE_TEXT)

    rb = book or load_rulebook()
    findings = local_report.get('findings') or []
    if not findings:
        return _build_response('pass', [], [], NO_ISSUE_TEXT)

    issues: list[dict] = []
    suspected: list[dict] = []
    for f in findings:
        if f.get('kind') == 'confirmed' and f.get('ruleId') in LEGAL_AUDIO_RULES:
            issues.append(_make_confirmed_issue(
                rb,
                f['ruleId'],
                f['severity'],
                f.get('timeRange', '全片'),
                f.get('description', ''),
            ))
        else:
            suspected.append(_make_suspected(
                f.get('timeRange', '全片'),
                f.get('description', '音频信号存在异常，请人工复核'),
            ))
    return _build_response('pass', issues, suspected)


def build_audio_integration_prompt(local_report: dict, *, has_up_prompt: bool = False) -> dict | None:
    """Build a concise text-only summary of local audio status & findings for the existing AI call.

    Returns None when audio is unavailable, or when audio is clean and no UP prompt is present (0 extra tokens).
    """
    if not local_report.get('available'):
        return None
    findings = local_report.get('findings') or []
    if not findings and not has_up_prompt:
        return None

    compact_findings = [
        {
            'type': f.get('type', ''),
            'confidence': 'high' if f.get('kind') == 'confirmed' else 'suspected',
            'suggestedRuleId': f.get('ruleId', ''),
            'suggestedSeverity': f.get('severity', ''),
            'timeRange': f.get('timeRange', ''),
            'signalSummary': f.get('evidence', ''),
            'preliminaryDesc': f.get('description', ''),
        }
        for f in findings
    ]
    status_summary = {
        'hasAudioStream': local_report.get('hasAudioStream'),
        'hasAudibleSound': local_report.get('hasAudibleSound'),
        'wholeSilent': bool(local_report.get('wholeSilent')),
        'videoDurationSec': round(float(local_report.get('videoDuration') or 0.0), 2),
        'findings': compact_findings,
    }

    if has_up_prompt:
        instruction = (
            '请结合上方【本地音频客观状态摘要】、已提供的 UP 提示词与 R2V V4 规则，在顶层 JSON 中额外返回独立字段 "audioInspection"，'
            '绝对不要为此在卡片数组 "items" 中新增、拆分或修改任何问题卡片。'
            '严格要求：'
            '1) 音频质量问题（items）：仅评估摘要 findings 中已检出的客观信号问题（findings 为空时 items 必须为 []）；'
            '仅允许使用 V4 三个音频二级标签（R12 破音 / 杂音、R13 无声音 / 声音缺失、R14 唇音不同步）及合法严重程度（轻微/中等/严重），严禁自造分类，严禁将“UP音频要求不一致”归入 R12、R13 或 R17；'
            '全片无音轨或全片无声音必须严格按 R13 严重判定（MOS 1分，V4 无静音豁免），不能因 UP 要求静音而取消或降级；'
            '无法确认的疑似信号异常设为 suspected。'
            '2) UP 音频要求核对（upAudioCheck）：仅判断 UP 是否【明确要求全片/全程完全无任何声音】，'
            '仅禁止背景音乐、对白、旁白或要求特定音效/音色均不属于全片无声（此类需人工试听确认，确认出现则归入 R05 参考理解错误）；严禁臆测音频内容。'
            '格式：{"status":"pass 或 issue 或 review","items":[{"kind":"confirmed 或 suspected",'
            '"ruleId":"R12/R13/R14（仅confirmed填）","severity":"轻微/中等/严重（仅confirmed填）",'
            '"timeRange":"时间范围","description":"简洁客观表现"}],'
            '"upAudioCheck":{"requiresWholeSilence":true或false,"note":"仅当requiresWholeSilence为true时简述UP依据，否则空字符串"}}'
        )
    else:
        instruction = (
            '请基于上方【本地音频客观状态摘要】与 R2V V4 规则，在顶层 JSON 中额外返回独立字段 "audioInspection"，'
            '绝对不要为此在卡片数组 "items" 中新增、拆分或修改任何问题卡片。'
            '严格要求：1) 仅使用 V4 三个音频二级标签（R12 破音 / 杂音、R13 无声音 / 声音缺失、R14 唇音不同步）及合法严重程度（轻微/中等/严重），严禁自造分类；'
            '2) 仅评估摘要 findings 中已检出的客观问题，禁止臆测音频内容或未检出的音频问题；'
            '3) 全片无音轨或全片无声音必须严格按 R13 严重判定（MOS 1分，无静音豁免）；'
            '4) 无法确认的疑似项设为 suspected（提示人工复核，不出正式标签）。'
            '格式：{"status":"issue 或 review 或 pass","items":[{"kind":"confirmed 或 suspected",'
            '"ruleId":"R12/R13/R14（仅confirmed填）","severity":"轻微/中等/严重（仅confirmed填）",'
            '"timeRange":"时间范围","description":"简洁客观表现"}]}'
        )

    return {
        '本地音频客观状态摘要（仅客观信号，未上传任何音频数据）': status_summary,
        '音频基础检测整合要求': instruction,
    }


def build_standalone_audio_rule_prompt(book: dict) -> str:
    """Compact V4 rule prompt used ONLY when running standalone 0-card AI audio basic inspection."""
    lines = [
        '你是一名严谨的 R2V 视频音频基础质检助手。请严格依据《R2V RFT数据标注规则V4-对外文档》与本地音频客观状态摘要及 UP 提示词，完成音频基础质量与 UP 静音要求核对。',
        '【工作边界】',
        '1. 不分析、不臆测音频内容（如台词语义、音色、口音、情绪、背景音乐或人声），只依据本地客观信号摘要与 UP 文本判断。',
        '2. 仅允许使用下方 V4 合法规则编号与严重程度，严禁自造分类。',
        '3. 全片无音轨或全片无声音必须严格按 R13 严重判定（MOS 1分，V4 无静音豁免）。',
        '4. UP 明确要求全片无声但实际存在声音属于参考理解错误（R05，切勿归入 R12/R13/R17），在 upAudioCheck.requiresWholeSilence 中标为 true。',
        '5. 仅禁止背景音乐、对白、旁白或特定音效不属于全片无声要求（因未上传音频，不臆测具体声音内容）。',
        '',
        '【相关 V4 规则】',
    ]
    for rid in ALL_AUDIO_SECTION_RULES:
        cat = book['rulesById'][rid]
        lines.append(
            f"- {cat['id']} | {cat['dimension']}-{cat['subtype']} | 合法严重程度：{' / '.join(cat['allowedSeverities'])}"
        )
        for sev in cat['allowedSeverities']:
            crit = str(cat['standards'].get(sev, '')).strip()
            if crit:
                lines.append(f"  [{sev}]：{crit}")
    lines.extend([
        '',
        '【严格 JSON 输出格式】',
        '只返回一个合法 JSON 对象，格式如下：',
        '{"audioInspection":{"status":"pass 或 issue 或 review",'
        '"items":[{"kind":"confirmed 或 suspected","ruleId":"R12/R13/R14（仅confirmed填）",'
        '"severity":"轻微/中等/严重（仅confirmed填）","timeRange":"时间范围","description":"简洁客观表现"}],'
        '"upAudioCheck":{"requiresWholeSilence":true或false,"note":"仅当requiresWholeSilence为true时简述UP依据，否则空字符串"}}}',
    ])
    return '\n'.join(lines)


def finalize_audio_inspection(
    local_report: dict,
    ai_audio_payload,
    book: dict | None = None,
    *,
    has_up_prompt: bool = False,
) -> dict:
    """Programmatically validate AI-integrated audioInspection & UP audio check against R2V V4 rules."""
    if not local_report.get('available'):
        return _build_response('unavailable', [], [], UNAVAILABLE_TEXT)

    rb = book or load_rulebook()
    local_findings = local_report.get('findings') or []
    local_fallback = format_local_report(local_report, rb)

    issues: list[dict] = []
    suspected: list[dict] = []

    # 1. Validate local audio signal quality items (strictly scoped to local objective findings)
    if local_findings:
        if not isinstance(ai_audio_payload, dict) or not isinstance(ai_audio_payload.get('items'), list):
            ai_status = str(ai_audio_payload.get('status') or '').strip().lower() if isinstance(ai_audio_payload, dict) else ''
            if not (ai_status == 'pass' and not local_report.get('wholeSilent')):
                issues = list(local_fallback['issues'])
                suspected = list(local_fallback['suspected'])
        else:
            for entry in ai_audio_payload['items']:
                if not isinstance(entry, dict):
                    continue
                kind = str(entry.get('kind') or '').strip().lower()
                tr = str(entry.get('timeRange') or '').strip()
                desc = _clean_text(entry.get('description') or '')
                if not desc:
                    continue
                # Never allow UP requirement mismatch to be classified as R12/R13 audio quality defect
                if re.search(r'UP.{0,8}(要求|一致|冲突|无声|静音)', desc, re.I):
                    continue

                if kind in ('confirmed', 'issue', 'report'):
                    rid = _normalize_audio_rule_id(entry.get('ruleId'))
                    sev = str(entry.get('severity') or '').strip()
                    rule = rb['rulesById'].get(rid) if rid else None
                    if rule and sev in rule['allowedSeverities']:
                        issues.append(_make_confirmed_issue(rb, rid, sev, tr, desc))
                    else:
                        suspected.append(_make_suspected(tr, f'{desc}（分类或严重程度待确认，请人工复核）'))
                elif kind in ('suspected', 'review', 'confirm'):
                    suspected.append(_make_suspected(tr, desc))

            # Enforce mandatory V4 rule: whole-clip no-track / silence is ALWAYS R13 严重 (MOS 1, no exemption)
            if local_report.get('wholeSilent'):
                has_r13_severe = any(i['ruleId'] == 'R13' and i['severity'] == '严重' for i in issues)
                if not has_r13_severe:
                    issues = list(local_fallback['issues'])
            elif not issues and not suspected:
                ai_status = str(ai_audio_payload.get('status') or '').strip().lower()
                if ai_status != 'pass':
                    issues = list(local_fallback['issues'])
                    suspected = list(local_fallback['suspected'])

    # 2. UP explicit whole-clip silence mismatch:
    #    - If UP explicitly requires whole-clip silence AND actual video has sound ->
    #      report directly as V4 R05 (参考对齐问题-参考理解错误（严重）) in the red issue card (NOT R12/R13/R17!).
    #    - If actual video is already whole-clip silent -> formal V4 R13 严重 (MOS 1) is already enforced above.
    if has_up_prompt and isinstance(ai_audio_payload, dict):
        up_check = ai_audio_payload.get('upAudioCheck')
        requires_whole_silence = isinstance(up_check, dict) and (up_check.get('requiresWholeSilence') is True)
        if requires_whole_silence and local_report.get('hasAudibleSound') is True:
            issues.append(_make_confirmed_issue(
                rb,
                'R05',
                '严重',
                '全片',
                'UP明确要求全片无声，但实际生成视频存在声音',
            ))

    return _build_response('pass', issues, suspected)


def inspect_audio_file(movie_path: Path, book: dict | None = None) -> dict:
    """Run local-only audio quality check and return formatted V4 result (0 AI calls)."""
    return format_local_report(analyze_local_audio_file(movie_path), book)


def inspect_audio(cache_dir: Path, video: dict | None, book: dict | None = None) -> dict:
    """Run local-only audio quality check on a cached generated video reference (0 AI calls)."""
    return format_local_report(analyze_local_audio(cache_dir, video), book)
