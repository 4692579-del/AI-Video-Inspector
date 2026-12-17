"""Purely local computer-vision video visual quality inspection engine (v2).

Strictly local (FFmpeg/FFprobe + OpenCV + NumPy + Pillow):
- Zero LLM / AI API calls, zero external network traffic, zero API costs.
- Completely decoupled from providers.py, annotator.py, and ledger/cost tracking.
- Reuses existing local verified video cache (.avi-cache/<role>/<key>/video.mp4 & frames.json).
- High precision / low false-positive design: filters out imperceptible 1-frame (0.04s)
  micro-glitches, normal scene cuts (including same-color-palette indoor cuts), foreground
  hand/object motion, shallow DOF bokeh, night scenes, film fades, and smooth pans.
"""
from __future__ import annotations

import base64
from io import BytesIO
import json
import math
from pathlib import Path
import re
import subprocess
import threading
import time
from typing import Callable

import cv2
import numpy as np
from PIL import Image

from decode import tool
from extract import load_frame_table, validate_video_ref

ALGO_VERSION = 'vq-cv-2.1'
CACHE_FILENAME = 'video_quality_v2.json'

# Immerkaer 3x3 fast noise estimation kernel (sums to 0, suppresses linear gradients).
_IMMERKAER_KERNEL = np.array(
    [[1.0, -2.0, 1.0],
     [-2.0, 4.0, -2.0],
     [1.0, -2.0, 1.0]],
    dtype=np.float32,
)

# FFmpeg decode corruption patterns (strictly real bitstream/macroblock damage).
_CORRUPT_PATTERNS = (
    re.compile(r'error while decoding MB', re.I),
    re.compile(r'concealing \d+ DC', re.I),
    re.compile(r'corrupt decoded frame', re.I),
    re.compile(r'corrupted macroblock', re.I),
    re.compile(r'invalid data found when processing input', re.I),
    re.compile(r'cabac decode', re.I),
    re.compile(r'negative number of zero coeffs', re.I),
    re.compile(r'illegal short term buffer', re.I),
    re.compile(r'damaged|malformed|bitstream error', re.I),
)


class InspectionCancelled(Exception):
    pass


def _check_cancel(cancel_event: threading.Event | None):
    if cancel_event is not None and cancel_event.is_set():
        raise InspectionCancelled('已停止本地画面质量检测')


def _fmt_sec(sec: float) -> str:
    return f'{max(0.0, float(sec)):.2f}s'


def _fmt_time_span(start: float, end: float) -> str:
    if abs(end - start) < 0.05:
        return _fmt_sec(start)
    return f'{_fmt_sec(start)}–{_fmt_sec(end)}'


def _fmt_duration(dur: float, frame_count: int) -> str:
    if frame_count <= 1 or dur < 0.05:
        return f'约 {max(0.01, dur):.2f}s（{max(1, frame_count)}帧）'
    return f'{dur:.2f}s（{frame_count}帧）'


def _encode_bgr_thumb(bgr: np.ndarray, max_size=(220, 136)) -> str:
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    im = Image.fromarray(rgb)
    im.thumbnail(max_size)
    buf = BytesIO()
    im.save(buf, 'JPEG', quality=78)
    return 'data:image/jpeg;base64,' + base64.b64encode(buf.getvalue()).decode()


def _extract_peak_thumbs(movie: Path, frame_indices: list[int]) -> dict[int, str]:
    """Extract compact thumbnails ONLY for the handful of detected anomaly peak frames."""
    unique = sorted({int(i) for i in frame_indices if i >= 0})
    if not unique:
        return {}
    thumbs: dict[int, str] = {}
    cap = cv2.VideoCapture(str(movie))
    if not cap.isOpened():
        return thumbs
    try:
        for idx in unique:
            cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
            ok, frame = cap.read()
            if ok and frame is not None and frame.size > 0:
                thumbs[idx] = _encode_bgr_thumb(frame)
    finally:
        cap.release()
    return thumbs


def _probe_stream_fast(movie: Path, cancel_event: threading.Event | None = None) -> dict:
    """Fast local stream-header + multithreaded decode-error scan (avoids slow per-frame ffprobe!)."""
    _check_cancel(cancel_event)
    decode_errors: list[str] = []
    sar_ratio = 1.0

    # 1. Fast stream header read (~30ms) for SAR/DAR validation
    try:
        probe = subprocess.run(
            [
                tool('ffprobe'), '-v', 'error', '-select_streams', 'v:0',
                '-show_entries', 'stream=width,height,sample_aspect_ratio,display_aspect_ratio',
                '-of', 'json', str(movie),
            ],
            capture_output=True,
            timeout=15,
            encoding='utf-8',
            errors='replace',
        )
        if probe.returncode == 0 and probe.stdout.strip():
            streams = json.loads(probe.stdout).get('streams') or []
            if streams:
                sar_str = str(streams[0].get('sample_aspect_ratio') or '1:1')
                if ':' in sar_str:
                    sn, sd = sar_str.split(':', 1)
                    try:
                        nv, dv = float(sn), float(sd)
                        if nv > 0 and dv > 0:
                            sar_ratio = nv / dv
                    except ValueError:
                        pass
    except (OSError, subprocess.SubprocessError, ValueError):
        pass

    _check_cancel(cancel_event)

    # 2. Fast multithreaded FFmpeg decode-integrity check
    try:
        proc = subprocess.run(
            [
                tool('ffmpeg'), '-nostdin', '-hide_banner', '-nostats', '-v', 'warning',
                '-threads', '0', '-protocol_whitelist', 'file', '-i', str(movie),
                '-map', '0:v:0', '-an', '-sn', '-dn', '-f', 'null', '-',
            ],
            capture_output=True,
            timeout=45,
            encoding='utf-8',
            errors='replace',
        )
        for line in proc.stderr.splitlines():
            clean = line.strip()
            if clean and any(p.search(clean) for p in _CORRUPT_PATTERNS):
                decode_errors.append(clean[:180])
    except (OSError, subprocess.SubprocessError):
        pass

    return {
        'decodeErrors': decode_errors,
        'sarRatio': sar_ratio,
    }


def _blockiness_ratio(gray_f: np.ndarray, block: int) -> tuple[float, float, float]:
    """Compute grid-boundary step vs intra-block step ratio (blockiness / pixelation detector)."""
    h, w = gray_f.shape
    if h < block * 4 or w < block * 4:
        return 1.0, 1.0, 0.0

    dx = np.abs(np.diff(gray_f, axis=1))
    dy = np.abs(np.diff(gray_f, axis=0))

    bx_mask = (np.arange(w - 1) % block) == (block - 1)
    by_mask = (np.arange(h - 1) % block) == (block - 1)

    bx_vals = dx[:, bx_mask]
    ix_vals = dx[:, ~bx_mask]
    by_vals = dy[by_mask, :]
    iy_vals = dy[~by_mask, :]

    mean_bx = float(np.mean(bx_vals)) if bx_vals.size else 0.0
    mean_ix = float(np.mean(ix_vals)) if ix_vals.size else 0.0
    mean_by = float(np.mean(by_vals)) if by_vals.size else 0.0
    mean_iy = float(np.mean(iy_vals)) if iy_vals.size else 0.0

    rx = (mean_bx + 0.15) / (mean_ix + 0.15)
    ry = (mean_by + 0.15) / (mean_iy + 0.15)
    return rx, ry, 0.5 * (mean_bx + mean_by)


def _immerkaer_noise_sigma(gray_f: np.ndarray) -> float:
    """Estimate additive high-frequency noise sigma ONLY in structurally smooth regions."""
    h, w = gray_f.shape
    if h < 32 or w < 32:
        return 0.0
    struct = cv2.GaussianBlur(gray_f, (5, 5), 1.4)
    gx = cv2.Sobel(struct, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(struct, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.hypot(gx, gy)
    smooth = (grad < 65.0) & (gray_f > 18.0) & (gray_f < 240.0)
    if int(np.count_nonzero(smooth)) < max(256, int(0.05 * h * w)):
        return 0.0
    resp = np.abs(cv2.filter2D(gray_f, cv2.CV_32F, _IMMERKAER_KERNEL))
    mean_abs = float(np.mean(resp[smooth]))
    return mean_abs * 0.208885


def _patch_laplacian_grid(gray: np.ndarray, grid: int = 4) -> np.ndarray:
    """Compute 4-neighbor Laplacian variance on a grid x grid partition."""
    h, w = gray.shape
    lap = cv2.Laplacian(gray, cv2.CV_32F, ksize=1)
    vals = np.zeros((grid, grid), dtype=np.float32)
    ys = np.linspace(0, h, grid + 1, dtype=int)
    xs = np.linspace(0, w, grid + 1, dtype=int)
    for r in range(grid):
        for c in range(grid):
            patch = lap[ys[r]:ys[r + 1], xs[c]:xs[c + 1]]
            vals[r, c] = float(np.var(patch)) if patch.size else 0.0
    return vals


def _measure_black_borders(gray: np.ndarray) -> tuple[float, float, float, float]:
    """Return normalized black-border thickness ratios (top, bottom, left, right) in [0, 0.42]."""
    h, w = gray.shape
    if h < 40 or w < 40:
        return 0.0, 0.0, 0.0, 0.0
    max_v = int(h * 0.42)
    max_h = int(w * 0.42)

    row_mean = np.mean(gray, axis=1)
    row_p95 = np.percentile(gray, 95, axis=1)
    row_black = (row_mean <= 10.0) & (row_p95 <= 18.0)

    col_mean = np.mean(gray, axis=0)
    col_p95 = np.percentile(gray, 95, axis=0)
    col_black = (col_mean <= 10.0) & (col_p95 <= 18.0)

    top = 0
    while top < max_v and row_black[top]:
        top += 1
    bottom = 0
    while bottom < max_v and row_black[h - 1 - bottom]:
        bottom += 1
    left = 0
    while left < max_h and col_black[left]:
        left += 1
    right = 0
    while right < max_h and col_black[w - 1 - right]:
        right += 1

    return top / h, bottom / h, left / w, right / w


def _normalized_corr(a: np.ndarray, b: np.ndarray) -> float:
    """Zero-mean normalized cross-correlation (invariant to brightness offset/scale)."""
    af = a.astype(np.float32)
    bf = b.astype(np.float32)
    af = af - np.mean(af)
    bf = bf - np.mean(bf)
    denom = float(np.linalg.norm(af) * np.linalg.norm(bf))
    if denom < 1e-5:
        return 1.0 if float(np.mean(np.abs(a.astype(np.float32) - b.astype(np.float32)))) < 3.0 else 0.0
    return float(np.sum(af * bf) / denom)


def _hist_corr(bgr_a: np.ndarray, bgr_b: np.ndarray) -> float:
    """HSV color-histogram correlation."""
    ha = cv2.cvtColor(bgr_a, cv2.COLOR_BGR2HSV)
    hb = cv2.cvtColor(bgr_b, cv2.COLOR_BGR2HSV)
    hist_a = cv2.calcHist([ha], [0, 1], None, [16, 8], [0, 180, 0, 256])
    hist_b = cv2.calcHist([hb], [0, 1], None, [16, 8], [0, 180, 0, 256])
    cv2.normalize(hist_a, hist_a)
    cv2.normalize(hist_b, hist_b)
    return float(cv2.compareHist(hist_a, hist_b, cv2.HISTCMP_CORREL))


def _verify_global_translation(prev_g: np.ndarray, cur_g: np.ndarray, dx: float, dy: float) -> tuple[bool, float]:
    """Physically verify whether (dx, dy) truly describes a global camera shift rather than foreground motion or a cut.

    Warps prev_g by (dx, dy) and compares overlap NCC & MAD improvement against unwarped overlap.
    """
    h, w = prev_g.shape
    ix = int(round(dx))
    iy = int(round(dy))
    if abs(ix) >= w // 2 or abs(iy) >= h // 2:
        return False, 0.0
    x1_p = max(0, -ix)
    x2_p = min(w, w - ix)
    y1_p = max(0, -iy)
    y2_p = min(h, h - iy)

    x1_c = max(0, ix)
    x2_c = min(w, w + ix)
    y1_c = max(0, iy)
    y2_c = min(h, h + iy)

    if (x2_p - x1_p) < w * 0.45 or (y2_p - y1_p) < h * 0.45:
        return False, 0.0

    crop_p = prev_g[y1_p:y2_p, x1_p:x2_p]
    crop_c = cur_g[y1_c:y2_c, x1_c:x2_c]
    warped_ncc = _normalized_corr(crop_p, crop_c)
    if warped_ncc < 0.84:
        return False, warped_ncc
    unwarped_mad = float(np.mean(np.abs(prev_g.astype(np.float32) - cur_g.astype(np.float32))))
    warped_mad = float(np.mean(np.abs(crop_p.astype(np.float32) - crop_c.astype(np.float32))))
    if warped_mad > min(9.0, unwarped_mad * 0.62):
        return False, warped_ncc
    return True, warped_ncc


def _group_boolean_runs(
    flags: np.ndarray,
    timestamps: list[float],
    *,
    max_gap_sec: float = 0.25,
) -> list[tuple[int, int]]:
    """Group True indices into merged (start_idx, end_idx) inclusive runs."""
    idxs = np.flatnonzero(flags)
    if idxs.size == 0:
        return []
    runs: list[tuple[int, int]] = []
    s = int(idxs[0])
    e = int(idxs[0])
    for k in idxs[1:]:
        ki = int(k)
        if ki == e + 1 or (timestamps[ki] - timestamps[e]) <= max_gap_sec:
            e = ki
        else:
            runs.append((s, e))
            s = ki
            e = ki
    runs.append((s, e))
    return runs


def _span_duration(s: int, e: int, timestamps: list[float], dt_nom: float) -> float:
    if s > e or not timestamps:
        return 0.0
    return max(dt_nom, float(timestamps[e] - timestamps[s]) + dt_nom)


def _overlaps(a_start: float, a_end: float, intervals: list[tuple[float, float]], margin: float = 0.08) -> bool:
    for b_start, b_end in intervals:
        if a_start <= b_end + margin and a_end >= b_start - margin:
            return True
    return False


def inspect_video_quality(
    cache: Path,
    video_ref: dict | None,
    *,
    progress_cb: Callable[[int, str], None] | None = None,
    cancel_event: threading.Event | None = None,
    use_cache: bool = True,
) -> dict:
    """Run full local CV visual quality inspection on a cached video.

    Returns a structured dictionary with status, summary, metrics, and anomaly list.
    Never makes any AI / external network calls.
    """
    started = time.perf_counter()

    def report(pct: int, stage: str):
        if progress_cb:
            progress_cb(max(0, min(100, int(pct))), stage)

    if not isinstance(video_ref, dict) or not video_ref.get('key'):
        return {
            'status': 'unavailable',
            'summary': '未获取到本地同步视频，未执行画面质量检测',
            'anomalies': [],
            'stats': {},
            'elapsedSeconds': 0.0,
            'algorithmVersion': ALGO_VERSION,
            'localOnly': True,
        }

    role = str(video_ref.get('role') or 'generated')
    key = str(video_ref.get('key') or '')
    folder = validate_video_ref(cache, role, key)
    movie = folder / 'video.mp4'
    meta_path = folder / 'result.json'
    cache_path = folder / CACHE_FILENAME

    video_sha = ''
    try:
        video_sha = str(json.loads(meta_path.read_text(encoding='utf8')).get('sha256') or '')
    except (OSError, ValueError):
        pass

    if use_cache and cache_path.is_file() and video_sha:
        try:
            cached = json.loads(cache_path.read_text(encoding='utf8'))
            if cached.get('algorithmVersion') == ALGO_VERSION and cached.get('videoSha256') == video_sha:
                report(100, '已复用本地检测缓存')
                return {**cached, 'cached': True}
        except (OSError, ValueError):
            pass

    _check_cancel(cancel_event)
    report(4, '读取帧时间索引与技术参数…')
    table = load_frame_table(cache, role, key)
    timestamps: list[float] = [float(x) for x in table['timestamps']]
    raw_frames = table['frames']
    total_frames = len(timestamps)
    duration = max(float(table['duration']), timestamps[-1] if timestamps else 0.0, 0.04)
    width = int(table['width'])
    height = int(table['height'])
    fps_declared = float(table['fpsNumeric'] or (total_frames / duration if duration > 0 else 24.0))
    dts = np.diff(np.array(timestamps, dtype=np.float64)) if total_frames > 1 else np.array([1.0 / max(fps_declared, 1.0)])
    positive_dts = dts[dts > 0]
    dt_nom = float(np.median(positive_dts)) if positive_dts.size else (1.0 / max(fps_declared, 1.0))

    # Stage 1: Fast stream header & multithreaded decode-integrity scan
    report(10, '校验解码完整性与技术参数…')
    tech_probe = _probe_stream_fast(movie, cancel_event=cancel_event)

    # Stage 2: Single sequential pass through video frames using OpenCV
    report(15, '逐帧扫描画面与时序特征…')
    cap = cv2.VideoCapture(str(movie))
    if not cap.isOpened():
        raise ValueError('OpenCV 无法打开本地缓存视频文件')

    # Compact working resolutions for fast high-throughput analysis
    # - small_w (256px): luminance, freeze, borders, sharpness (2.3x faster than 384px)
    # - flow_w (160px): phaseCorrelate global camera translation (6x faster FFT)
    target_w = min(width, 256)
    target_h = max(32, int(round(height * (target_w / max(width, 1)))))
    flow_w = min(target_w, 160)
    flow_h = max(24, int(round(height * (flow_w / max(width, 1)))))
    hann = cv2.createHanningWindow((flow_w, flow_h), cv2.CV_32F)

    # Strides for heavier spatial checks that only care about sustained defects (>= 0.35s)
    spatial_stride = max(1, total_frames // 12) if total_frames > 12 else 1
    sharp_stride = max(1, int(round(fps_declared / 8.0))) if total_frames > 150 else 1

    y_mean = np.zeros(total_frames, dtype=np.float32)
    y_std = np.zeros(total_frames, dtype=np.float32)
    y_p02 = np.zeros(total_frames, dtype=np.float32)
    y_p95 = np.zeros(total_frames, dtype=np.float32)
    y_p98 = np.zeros(total_frames, dtype=np.float32)
    over_pct = np.zeros(total_frames, dtype=np.float32)
    under_pct = np.zeros(total_frames, dtype=np.float32)
    solid_flag = np.zeros(total_frames, dtype=bool)
    black_flag = np.zeros(total_frames, dtype=bool)
    white_flag = np.zeros(total_frames, dtype=bool)

    lab_a = np.zeros(total_frames, dtype=np.float32)
    lab_b = np.zeros(total_frames, dtype=np.float32)
    sat_mean = np.zeros(total_frames, dtype=np.float32)
    sat_high_pct = np.zeros(total_frames, dtype=np.float32)
    rgb_clip_pct = np.zeros(total_frames, dtype=np.float32)
    channel_dead = np.zeros(total_frames, dtype=bool)

    mad_prev = np.zeros(total_frames, dtype=np.float32)
    p99_diff_prev = np.zeros(total_frames, dtype=np.float32)
    ncc_prev = np.ones(total_frames, dtype=np.float32)
    hist_prev = np.ones(total_frames, dtype=np.float32)
    shift_dx = np.zeros(total_frames, dtype=np.float32)
    shift_dy = np.zeros(total_frames, dtype=np.float32)
    shift_resp = np.zeros(total_frames, dtype=np.float32)
    shift_verified = np.zeros(total_frames, dtype=bool)

    lap_global = np.zeros(total_frames, dtype=np.float32)
    lap_top3 = np.zeros(total_frames, dtype=np.float32)
    sobel_p95 = np.zeros(total_frames, dtype=np.float32)
    patch_grids: list[np.ndarray | None] = [None] * total_frames
    borders = np.zeros((total_frames, 4), dtype=np.float32)
    res_changes: list[dict] = []

    native_samples: list[dict] = []
    micro_bgr: list[np.ndarray | None] = [None] * total_frames
    micro_gray: list[np.ndarray | None] = [None] * total_frames

    prev_small_gray: np.ndarray | None = None
    prev_tiny_bgr: np.ndarray | None = None
    prev_tiny_gray: np.ndarray | None = None
    prev_flow_f32: np.ndarray | None = None
    prev_flow_u8: np.ndarray | None = None
    prev_wh: tuple[int, int] | None = None
    last_lap_g = 0.0
    last_lap_t3 = 0.0
    last_sobel = 0.0
    last_border = (0.0, 0.0, 0.0, 0.0)

    decoded_count = 0
    try:
        for i in range(total_frames):
            _check_cancel(cancel_event)
            ok, bgr_native = cap.read()
            if not ok or bgr_native is None or bgr_native.size == 0:
                break
            decoded_count += 1

            nh, nw = bgr_native.shape[:2]
            if prev_wh is not None and (nw, nh) != prev_wh:
                res_changes.append({
                    'frame': i,
                    'time': timestamps[i],
                    'from': f'{prev_wh[0]}×{prev_wh[1]}',
                    'to': f'{nw}×{nh}',
                })
            prev_wh = (nw, nh)

            if nw != target_w or nh != target_h:
                small_bgr = cv2.resize(bgr_native, (target_w, target_h), interpolation=cv2.INTER_AREA)
            else:
                small_bgr = bgr_native
            small_gray = cv2.cvtColor(small_bgr, cv2.COLOR_BGR2GRAY)

            flow_u8 = cv2.resize(small_gray, (flow_w, flow_h), interpolation=cv2.INTER_AREA) if flow_w != target_w else small_gray
            flow_f32 = flow_u8.astype(np.float32)

            tiny_bgr = cv2.resize(small_bgr, (64, 36), interpolation=cv2.INTER_AREA)
            tiny_gray = cv2.cvtColor(tiny_bgr, cv2.COLOR_BGR2GRAY)
            micro_bgr[i] = tiny_bgr
            micro_gray[i] = tiny_gray

            # Luminance stats
            ym = float(np.mean(small_gray))
            ys = float(np.std(small_gray))
            p02, p95, p98 = np.percentile(small_gray, [2, 95, 98])
            y_mean[i] = ym
            y_std[i] = ys
            y_p02[i] = float(p02)
            y_p95[i] = float(p95)
            y_p98[i] = float(p98)
            over_pct[i] = float(np.mean(small_gray >= 248))
            under_pct[i] = float(np.mean(small_gray <= 16))

            is_black = ym <= 10.0 and p98 <= 22.0 and ys <= 8.0
            is_white = ym >= 245.0 and p02 >= 232.0 and ys <= 8.0
            black_flag[i] = is_black
            white_flag[i] = is_white

            if not is_black and not is_white:
                b_std = float(np.std(tiny_bgr[:, :, 0]))
                g_std = float(np.std(tiny_bgr[:, :, 1]))
                r_std = float(np.std(tiny_bgr[:, :, 2]))
                if b_std <= 5.5 and g_std <= 5.5 and r_std <= 5.5 and (p98 - p02) <= 16.0:
                    solid_flag[i] = True
                else:
                    med_bgr = np.median(tiny_bgr.reshape(-1, 3), axis=0)
                    near_dom = np.all(np.abs(tiny_bgr.astype(np.int16) - med_bgr.astype(np.int16)) <= 6, axis=2)
                    if float(np.mean(near_dom)) >= 0.93:
                        solid_flag[i] = True

                c_stds = sorted([b_std, g_std, r_std])
                if c_stds[0] < 2.5 and c_stds[1] > 22.0 and c_stds[2] > 22.0:
                    channel_dead[i] = True

            # Color stats on tiny_bgr
            lab = cv2.cvtColor(tiny_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
            valid_px = (tiny_gray > 18) & (tiny_gray < 240)
            if int(np.count_nonzero(valid_px)) >= 64:
                lab_a[i] = float(np.mean(lab[:, :, 1][valid_px])) - 128.0
                lab_b[i] = float(np.mean(lab[:, :, 2][valid_px])) - 128.0
            else:
                lab_a[i] = float(np.mean(lab[:, :, 1])) - 128.0
                lab_b[i] = float(np.mean(lab[:, :, 2])) - 128.0

            hsv = cv2.cvtColor(tiny_bgr, cv2.COLOR_BGR2HSV)
            sat_ch = hsv[:, :, 1]
            sat_mean[i] = float(np.mean(sat_ch))
            sat_high_pct[i] = float(np.mean(sat_ch >= 245))
            rgb_clip_pct[i] = float(np.mean(np.any((tiny_bgr <= 2) | (tiny_bgr >= 253), axis=2)))

            # Sharpness & borders (computed at sharp_stride, carried forward for fast sustained checks)
            if i % sharp_stride == 0 or i == total_frames - 1:
                lap_map = cv2.Laplacian(small_gray, cv2.CV_32F, ksize=1)
                last_lap_g = float(np.var(lap_map))
                pgrid = _patch_laplacian_grid(small_gray, grid=4)
                patch_grids[i] = pgrid
                flat_p = np.sort(pgrid.ravel())
                last_lap_t3 = float(np.mean(flat_p[-3:]))
                small_f32 = small_gray.astype(np.float32)
                gx = cv2.Sobel(small_f32, cv2.CV_32F, 1, 0, ksize=3)
                gy = cv2.Sobel(small_f32, cv2.CV_32F, 0, 1, ksize=3)
                last_sobel = float(np.percentile(np.hypot(gx, gy), 95))
                last_border = _measure_black_borders(small_gray)
            lap_global[i] = last_lap_g
            lap_top3[i] = last_lap_t3
            sobel_p95[i] = last_sobel
            borders[i] = last_border

            # Frame-to-frame temporal metrics
            if prev_small_gray is not None and prev_tiny_bgr is not None and prev_tiny_gray is not None and prev_flow_f32 is not None and prev_flow_u8 is not None:
                diff = cv2.absdiff(small_gray, prev_small_gray)
                mad_prev[i] = float(np.mean(diff))
                p99_diff_prev[i] = float(np.percentile(diff, 99))
                ncc_prev[i] = _normalized_corr(prev_tiny_gray, tiny_gray)
                hist_prev[i] = _hist_corr(prev_tiny_bgr, tiny_bgr)
                if not is_black and not is_white and not black_flag[i - 1] and not white_flag[i - 1]:
                    (dx, dy), resp = cv2.phaseCorrelate(prev_flow_f32, flow_f32, window=hann)
                    shift_dx[i] = float(dx)
                    shift_dy[i] = float(dy)
                    shift_resp[i] = float(resp)
                    # Physically verify large claimed camera shifts to reject foreground hand motion & scene cuts!
                    mag = math.hypot(dx, dy)
                    if resp >= 0.30 and mag >= max(2.5, 0.015 * flow_w):
                        ok_warp, _ = _verify_global_translation(prev_flow_u8, flow_u8, dx, dy)
                        shift_verified[i] = ok_warp

            prev_small_gray = small_gray
            prev_tiny_bgr = tiny_bgr
            prev_tiny_gray = tiny_gray
            prev_flow_f32 = flow_f32
            prev_flow_u8 = flow_u8

            # Native-resolution spatial quality checks on sampled frames (16px-aligned 1:1 native center crop keeps 8x8 DCT grid exact & 4x faster on 1080p/4K!)
            if i % spatial_stride == 0 or i == total_frames - 1:
                if not is_black and not is_white and not solid_flag[i]:
                    crop_h = min(nh, 544)
                    crop_w = min(nw, 960)
                    y0 = ((nh - crop_h) // 2) & ~15
                    x0 = ((nw - crop_w) // 2) & ~15
                    bgr_crop = bgr_native[y0:y0 + crop_h, x0:x0 + crop_w]
                    nat_f32_use = cv2.cvtColor(bgr_crop, cv2.COLOR_BGR2GRAY).astype(np.float32)

                    rx4, ry4, step4 = _blockiness_ratio(nat_f32_use, 4)
                    rx8, ry8, step8 = _blockiness_ratio(nat_f32_use, 8)
                    rx16, ry16, step16 = _blockiness_ratio(nat_f32_use, 16)
                    noise_sig = _immerkaer_noise_sigma(nat_f32_use)

                    rgb_shift_px = 0.0
                    rgb_shift_resp = 0.0
                    if last_sobel >= 35.0:
                        ch_scale = 1.0
                        ch_bgr = bgr_crop
                        if ch_bgr.shape[1] > 480:
                            ch_scale = ch_bgr.shape[1] / 480.0
                            ch_bgr = cv2.resize(ch_bgr, (480, max(64, int(round(ch_bgr.shape[0] / ch_scale)))), interpolation=cv2.INTER_AREA)
                        ch_h, ch_w = ch_bgr.shape[:2]
                        ch_win = cv2.createHanningWindow((ch_w, ch_h), cv2.CV_32F)
                        b_ch = ch_bgr[:, :, 0].astype(np.float32)
                        g_ch = ch_bgr[:, :, 1].astype(np.float32)
                        r_ch = ch_bgr[:, :, 2].astype(np.float32)
                        if float(np.std(r_ch)) > 15 and float(np.std(g_ch)) > 15 and float(np.std(b_ch)) > 15:
                            (rdx, rdy), rresp = cv2.phaseCorrelate(g_ch, r_ch, window=ch_win)
                            (bdx, bdy), bresp = cv2.phaseCorrelate(g_ch, b_ch, window=ch_win)
                            r_mag = math.hypot(rdx, rdy) * ch_scale
                            b_mag = math.hypot(bdx, bdy) * ch_scale
                            if r_mag >= b_mag:
                                rgb_shift_px, rgb_shift_resp = r_mag, float(rresp)
                            else:
                                rgb_shift_px, rgb_shift_resp = b_mag, float(bresp)

                    native_samples.append({
                        'frame': i,
                        'time': timestamps[i],
                        'yMean': ym,
                        'rx4': rx4, 'ry4': ry4, 'step4': step4,
                        'rx8': rx8, 'ry8': ry8, 'step8': step8,
                        'rx16': rx16, 'ry16': ry16, 'step16': step16,
                        'noise': noise_sig,
                        'rgbShiftPx': rgb_shift_px,
                        'rgbShiftResp': rgb_shift_resp,
                    })

            if i % max(1, total_frames // 25) == 0 or i == total_frames - 1:
                pct = 15 + int(67 * ((i + 1) / max(1, total_frames)))
                report(pct, f'分析画面特征 ({i + 1}/{total_frames} 帧)…')
    finally:
        cap.release()

    if decoded_count == 0:
        raise ValueError('未能从视频中解码任何有效帧')

    n = decoded_count
    timestamps = timestamps[:n]
    y_mean, y_std, y_p02, y_p95, y_p98 = y_mean[:n], y_std[:n], y_p02[:n], y_p95[:n], y_p98[:n]
    over_pct, under_pct = over_pct[:n], under_pct[:n]
    solid_flag, black_flag, white_flag = solid_flag[:n], black_flag[:n], white_flag[:n]
    lab_a, lab_b = lab_a[:n], lab_b[:n]
    sat_mean, sat_high_pct, rgb_clip_pct, channel_dead = sat_mean[:n], sat_high_pct[:n], rgb_clip_pct[:n], channel_dead[:n]
    mad_prev, p99_diff_prev, ncc_prev, hist_prev = mad_prev[:n], p99_diff_prev[:n], ncc_prev[:n], hist_prev[:n]
    shift_dx, shift_dy, shift_resp, shift_verified = shift_dx[:n], shift_dy[:n], shift_resp[:n], shift_verified[:n]
    lap_global, lap_top3, sobel_p95 = lap_global[:n], lap_top3[:n], sobel_p95[:n]
    borders = borders[:n]

    _check_cancel(cancel_event)
    report(84, '综合判定异常并过滤瞬时微噪与正常转场…')

    # =========================================================================
    # SCENE-CUT BOUNDARY MAP (protects ALL temporal detectors from normal cuts!)
    # =========================================================================
    # A cut occurs when BOTH structural correlation (NCC) drops significantly OR histogram drops sharply,
    # even between two warm-toned indoor shots with similar color palettes!
    scene_cut = np.zeros(n, dtype=bool)
    for i in range(1, n):
        if black_flag[i] or white_flag[i] or black_flag[i - 1] or white_flag[i - 1]:
            continue
        if not shift_verified[i] and (ncc_prev[i] < 0.65 or (ncc_prev[i] < 0.84 and hist_prev[i] < 0.75)):
            scene_cut[i] = True

    def near_scene_cut(idx: int, radius: int = 2) -> bool:
        lo = max(1, idx - radius)
        hi = min(n - 1, idx + radius)
        return bool(np.any(scene_cut[lo:hi + 1]))

    raw_anomalies: list[dict] = []

    def add_anomaly(
        category: str,
        anomaly_type: str,
        severity: str,
        start_idx: int,
        end_idx: int,
        peak_idx: int,
        metric_summary: str,
        confidence: float,
    ):
        s_i = max(0, min(n - 1, int(start_idx)))
        e_i = max(s_i, min(n - 1, int(end_idx)))
        p_i = max(s_i, min(e_i, int(peak_idx)))
        st = float(timestamps[s_i])
        et = float(timestamps[e_i])
        dur = _span_duration(s_i, e_i, timestamps, dt_nom)
        raw_anomalies.append({
            'category': category,
            'anomalyType': anomaly_type,
            'severity': severity,
            'startFrame': s_i,
            'endFrame': e_i,
            'peakFrame': p_i,
            'startTime': round(st, 3),
            'endTime': round(et, 3),
            'peakTime': round(float(timestamps[p_i]), 3),
            'duration': round(dur, 3),
            'timeDisplay': _fmt_time_span(st, et),
            'durationDisplay': _fmt_duration(dur, e_i - s_i + 1),
            'metricSummary': metric_summary,
            'confidence': round(max(0.0, min(1.0, float(confidence))), 2),
        })

    blank_intervals: list[tuple[float, float]] = []
    flash_intervals: list[tuple[float, float]] = []
    flicker_intervals: list[tuple[float, float]] = []
    freeze_intervals: list[tuple[float, float]] = []

    # Minimum perceptible step persistence (at least 0.20s / 5 frames) for step changes!
    min_step_frames = max(4, int(round(0.20 / max(dt_nom, 0.01))))

    # =========================================================================
    # CATEGORY 1: 画面异常
    # =========================================================================

    # 1.1 黑屏检测
    for s, e in _group_boolean_runs(black_flag, timestamps, max_gap_sec=0.12):
        dur = _span_duration(s, e, timestamps, dt_nom)
        at_start = s == 0 and dur < 0.75
        at_end = e == n - 1 and dur < 0.75
        pre_ramp = s >= 4 and (y_mean[max(0, s - 6)] - y_mean[s - 1]) > 18.0 and y_mean[s - 1] < 38.0
        post_ramp = e <= n - 5 and (y_mean[min(n - 1, e + 6)] - y_mean[e + 1]) > 18.0 and y_mean[e + 1] < 38.0
        if (at_start and post_ramp) or (at_end and pre_ramp):
            continue
        if pre_ramp and post_ramp and dur <= 0.65:
            continue
        abrupt_entry = s > 0 and (y_mean[s - 1] - y_mean[s]) >= 45.0
        abrupt_exit = e < n - 1 and (y_mean[e + 1] - y_mean[e]) >= 45.0
        full_clip = (e - s + 1) >= int(0.8 * n)
        if full_clip or dur >= 0.45 or (dur >= 0.25 and (abrupt_entry or abrupt_exit)):
            peak = s + int(np.argmin(y_mean[s:e + 1]))
            sev = 'confirmed' if (full_clip or dur >= 0.5 or (abrupt_entry and abrupt_exit)) else 'suspected'
            blank_intervals.append((timestamps[s], timestamps[e]))
            add_anomaly(
                '画面异常', '黑屏', sev, s, e, peak,
                f'平均亮度 {float(np.mean(y_mean[s:e + 1])):.1f} · P98 亮度 {float(np.max(y_p98[s:e + 1])):.1f}',
                0.95 if sev == 'confirmed' else 0.72,
            )

    # 1.2 白屏检测
    for s, e in _group_boolean_runs(white_flag, timestamps, max_gap_sec=0.12):
        dur = _span_duration(s, e, timestamps, dt_nom)
        at_edge = (s == 0 or e == n - 1) and dur < 0.5
        pre_ramp = s >= 4 and (y_mean[s - 1] - y_mean[max(0, s - 6)]) > 18.0 and y_mean[s - 1] > 215.0
        post_ramp = e <= n - 5 and (y_mean[e + 1] - y_mean[min(n - 1, e + 6)]) > 18.0 and y_mean[e + 1] > 215.0
        if at_edge and (pre_ramp or post_ramp):
            continue
        if pre_ramp and post_ramp and dur <= 0.5:
            continue
        if dur >= 0.25:
            peak = s + int(np.argmax(y_mean[s:e + 1]))
            sev = 'confirmed' if dur >= 0.45 else 'suspected'
            blank_intervals.append((timestamps[s], timestamps[e]))
            add_anomaly(
                '画面异常', '白屏', sev, s, e, peak,
                f'平均亮度 {float(np.mean(y_mean[s:e + 1])):.1f} · P02 亮度 {float(np.min(y_p02[s:e + 1])):.1f}',
                0.94 if sev == 'confirmed' else 0.74,
            )

    # 1.3 大面积纯色画面检测
    for s, e in _group_boolean_runs(solid_flag, timestamps, max_gap_sec=0.12):
        dur = _span_duration(s, e, timestamps, dt_nom)
        if dur >= 0.35 and (e - s + 1) >= 4:
            peak = s + int(np.argmin(y_std[s:e + 1]))
            sev = 'confirmed' if dur >= 0.6 else 'suspected'
            blank_intervals.append((timestamps[s], timestamps[e]))
            add_anomaly(
                '画面异常', '大面积纯色画面', sev, s, e, peak,
                f'画面标准差仅 {float(np.mean(y_std[s:e + 1])):.1f} · 极差 {float(np.mean(y_p98[s:e + 1] - y_p02[s:e + 1])):.1f}',
                0.9 if sev == 'confirmed' else 0.7,
            )

    # 1.4 异常闪黑、闪白检测 (2-4 frames perceptible flash, OR extreme glaring 1-frame pure black/white flash)
    if n >= 6:
        i = 1
        while i < n - 1:
            is_dark_dip = (y_mean[i] <= 22.0) and (y_mean[i - 1] - y_mean[i] >= 65.0)
            is_bright_spike = (y_mean[i] >= 235.0) and (y_mean[i] - y_mean[i - 1] >= 65.0)
            if is_dark_dip or is_bright_spike:
                j = i
                while j < min(n - 1, i + 4):
                    if is_dark_dip and y_mean[j] <= 26.0:
                        j += 1
                    elif is_bright_spike and y_mean[j] >= 230.0:
                        j += 1
                    else:
                        break
                span_len = j - i
                if 1 <= span_len <= 4 and j < n:
                    pre_idx = max(0, i - 1)
                    post_idx = j
                    peak = i + (int(np.argmin(y_mean[i:j])) if is_dark_dip else int(np.argmax(y_mean[i:j])))
                    delta = abs(float(y_mean[peak]) - float(y_mean[pre_idx]))
                    # Single-frame flash only flagged if genuinely extreme & blinding (delta >= 95 & pure black/white)
                    perceptible = (span_len >= 2) or (
                        delta >= 95.0 and ((is_dark_dip and y_mean[peak] <= 10.0) or (is_bright_spike and y_mean[peak] >= 246.0))
                    )
                    recovered_luma = abs(float(y_mean[post_idx]) - float(y_mean[pre_idx])) <= 25.0
                    same_shot = (
                        micro_bgr[pre_idx] is not None
                        and micro_bgr[post_idx] is not None
                        and _hist_corr(micro_bgr[pre_idx], micro_bgr[post_idx]) >= 0.82
                    )
                    if perceptible and recovered_luma and same_shot and not _overlaps(timestamps[i], timestamps[j - 1], blank_intervals):
                        kind = '异常闪黑' if is_dark_dip else '异常闪白'
                        flash_intervals.append((timestamps[i], timestamps[j - 1]))
                        add_anomaly(
                            '画面异常', kind, 'confirmed' if span_len >= 2 else 'suspected', i, j - 1, peak,
                            f'亮度瞬时跳变 {delta:.0f}（{y_mean[pre_idx]:.0f}→{y_mean[peak]:.0f}→{y_mean[post_idx]:.0f}）',
                            0.93 if span_len >= 2 else 0.78,
                        )
                        i = j + 1
                        continue
            i += 1

    # 1.5 画面冻结检测 & 连续重复帧检测
    if n >= 8:
        active_mads = mad_prev[1:][~(black_flag[1:] | white_flag[1:] | solid_flag[1:])]
        clip_p75_mad = float(np.percentile(active_mads, 75)) if active_mads.size else 0.0
        clip_is_mostly_static = clip_p75_mad < 1.2

        frozen_mask = (mad_prev <= 0.38) & (p99_diff_prev <= 2.2) & (~black_flag) & (~white_flag) & (~solid_flag)
        frozen_mask[0] = False
        exact_dup_mask = (mad_prev <= 0.12) & (p99_diff_prev <= 1.0) & (~black_flag) & (~white_flag) & (~solid_flag)
        exact_dup_mask[0] = False

        for s, e in _group_boolean_runs(frozen_mask, timestamps, max_gap_sec=0.06):
            span_start = max(0, s - 1)
            dur = _span_duration(span_start, e, timestamps, dt_nom)
            if _overlaps(timestamps[span_start], timestamps[e], blank_intervals):
                continue
            pre_m = float(np.median(mad_prev[max(1, span_start - 10):span_start])) if span_start > 2 else 0.0
            post_m = float(np.median(mad_prev[e + 1:min(n, e + 11)])) if e + 2 < n else 0.0
            surrounding = max(pre_m, post_m)
            mean_seg_mad = float(np.mean(mad_prev[s:e + 1]))

            if not clip_is_mostly_static and dur >= 0.45 and (e - s + 1) >= 6 and (surrounding >= 1.5 or mean_seg_mad <= 0.08):
                sev = 'confirmed' if (dur >= 0.65 and (surrounding >= 2.0 or mean_seg_mad <= 0.05)) else 'suspected'
                freeze_intervals.append((timestamps[span_start], timestamps[e]))
                add_anomaly(
                    '画面异常', '画面冻结', sev, span_start, e, (span_start + e) // 2,
                    f'平均帧差 MAD {mean_seg_mad:.3f} · 周边运动 {surrounding:.1f}',
                    0.92 if sev == 'confirmed' else 0.74,
                )
            elif clip_is_mostly_static and dur >= 1.8 and mean_seg_mad <= 0.02:
                freeze_intervals.append((timestamps[span_start], timestamps[e]))
                add_anomaly(
                    '画面异常', '画面冻结', 'suspected', span_start, e, (span_start + e) // 2,
                    f'静态画面连续完全静止（MAD {mean_seg_mad:.3f}），请核实是否为有意静止镜头',
                    0.62,
                )

        for s, e in _group_boolean_runs(exact_dup_mask, timestamps, max_gap_sec=0.02):
            span_start = max(0, s - 1)
            run_frames = e - s + 1
            if _overlaps(timestamps[span_start], timestamps[e], blank_intervals) or _overlaps(timestamps[span_start], timestamps[e], freeze_intervals):
                continue
            if not clip_is_mostly_static and run_frames >= 5:
                add_anomaly(
                    '画面异常', '连续重复帧', 'confirmed' if run_frames >= 7 else 'suspected',
                    span_start, e, s,
                    f'连续 {run_frames} 帧与前帧几乎完全一致（MAD {float(np.mean(mad_prev[s:e + 1])):.3f}）',
                    0.86 if run_frames >= 7 else 0.72,
                )

    # 1.6 连续画面亮度异常闪烁 (requires sustained alternating luminance oscillations >= 0.30s)
    if n >= 10:
        dy_series = np.diff(y_mean)
        flicker_flags = np.zeros(n, dtype=bool)
        for i in range(2, n - 2):
            if black_flag[i] or white_flag[i]:
                continue
            w_s = max(1, i - 3)
            w_e = min(n - 1, i + 3)
            if float(np.min(ncc_prev[w_s:w_e + 1])) < 0.78:
                continue
            seg_dy = dy_series[w_s - 1:w_e]
            flips = 0
            amps = []
            for k in range(1, len(seg_dy)):
                a, b = float(seg_dy[k - 1]), float(seg_dy[k])
                if a * b < 0 and min(abs(a), abs(b)) >= 7.5:
                    flips += 1
                    amps.append(0.5 * (abs(a) + abs(b)))
            if flips >= 4 and amps and float(np.mean(amps)) >= 9.0:
                flicker_flags[i] = True

        for s, e in _group_boolean_runs(flicker_flags, timestamps, max_gap_sec=0.35):
            if _overlaps(timestamps[s], timestamps[e], blank_intervals) or _overlaps(timestamps[s], timestamps[e], flash_intervals):
                continue
            dur = _span_duration(s, e, timestamps, dt_nom)
            seg_amp = float(np.mean(np.abs(dy_series[max(0, s - 1):min(len(dy_series), e)])))
            if dur >= 0.30 and seg_amp >= 8.5:
                peak = s + int(np.argmax(np.abs(dy_series[s:min(len(dy_series), e + 1)]))) if e > s else s
                sev = 'confirmed' if (dur >= 0.45 and seg_amp >= 13.0) else 'suspected'
                flicker_intervals.append((timestamps[s], timestamps[e]))
                add_anomaly(
                    '亮度与曝光', '连续画面亮度异常闪烁', sev, s, e, peak,
                    f'相邻帧亮度高频交替波动（均幅 ±{seg_amp:.1f}）',
                    0.88 if sev == 'confirmed' else 0.72,
                )

    # 1.7 视频解码损坏 / 花屏检测
    if tech_probe['decodeErrors']:
        err_preview = tech_probe['decodeErrors'][0]
        add_anomaly(
            '画面异常', '视频解码损坏', 'confirmed', 0, n - 1, 0,
            f'FFmpeg 检测到 {len(tech_probe["decodeErrors"])} 条码流损坏报错：{err_preview[:90]}',
            0.96,
        )
    elif n >= 6:
        # Strict visual garbling detector: requires >= 2 corrupted frames OR extreme structural collapse
        # surrounded by nearly identical clean neighbors (prevents fast foreground motion false alarms!).
        garble_flags = np.zeros(n, dtype=bool)
        garble_scores = np.zeros(n, dtype=np.float32)
        for i in range(1, n - 1):
            if black_flag[i] or white_flag[i] or solid_flag[i]:
                continue
            if micro_gray[i - 1] is None or micro_gray[i + 1] is None or micro_gray[i] is None:
                continue
            neighbor_ncc = _normalized_corr(micro_gray[i - 1], micro_gray[i + 1])
            if neighbor_ncc >= 0.93:
                cur_ncc = min(ncc_prev[i], _normalized_corr(micro_gray[i], micro_gray[i + 1]))
                if cur_ncc <= 0.30 and abs(float(y_mean[i]) - float(y_mean[i - 1])) < 45.0:
                    garble_flags[i] = True
                    garble_scores[i] = 1.0 - cur_ncc
        for s, e in _group_boolean_runs(garble_flags, timestamps, max_gap_sec=0.2):
            if _overlaps(timestamps[s], timestamps[e], flash_intervals):
                continue
            peak = s + int(np.argmax(garble_scores[s:e + 1]))
            add_anomaly(
                '画面异常', '疑似花屏/帧损坏', 'suspected', s, e, peak,
                f'前后帧高度一致（NCC≥0.93）但当前帧突发严重失真（偏离度 {garble_scores[peak]:.2f}）',
                0.76,
            )

    # =========================================================================
    # CATEGORY 2: 画面清晰度
    # =========================================================================
    valid_sharp_mask = (~black_flag) & (~white_flag) & (~solid_flag) & (y_mean >= 24.0) & (y_std >= 14.0)

    if int(np.count_nonzero(valid_sharp_mask)) >= 3:
        clip_p80_top3 = float(np.percentile(lap_top3[valid_sharp_mask], 80))
        motion_mag = np.hypot(shift_dx, shift_dy)
        fast_pan = (motion_mag > 0.035 * flow_w) & (shift_resp >= 0.25)

        severe_blur = (
            valid_sharp_mask
            & (~fast_pan)
            & (lap_top3 < 24.0)
            & (lap_global < 18.0)
            & (sobel_p95 < 75.0)
        )
        if clip_p80_top3 >= 160.0:
            sudden_defocus = (
                valid_sharp_mask
                & (~fast_pan)
                & (lap_top3 < min(30.0, clip_p80_top3 * 0.14))
                & (sobel_p95 < 85.0)
            )
            severe_blur = severe_blur | sudden_defocus

        for s, e in _group_boolean_runs(severe_blur, timestamps, max_gap_sec=0.30):
            if _overlaps(timestamps[s], timestamps[e], blank_intervals):
                continue
            dur = _span_duration(s, e, timestamps, dt_nom)
            if dur >= 0.55 or (e - s + 1) >= int(0.6 * n):
                peak = s + int(np.argmin(lap_top3[s:e + 1]))
                sev = 'confirmed' if (float(lap_top3[peak]) < 12.0 and dur >= 0.7) else 'suspected'
                add_anomaly(
                    '画面清晰度', '整体严重模糊', sev, s, e, peak,
                    f'最清晰区域锐度仅 {lap_top3[peak]:.1f} · 边缘梯度P95 {sobel_p95[peak]:.1f}（片内基线 {clip_p80_top3:.0f}）',
                    0.9 if sev == 'confirmed' else 0.72,
                )

        # 2.2 局部异常模糊 (sustained >= 0.45s, surrounded by sharp neighbors + temporal proof)
        local_blur_flags = np.zeros(n, dtype=bool)
        local_blur_ratio = np.zeros(n, dtype=np.float32)
        if n >= 12:
            for i in range(2, n - 2):
                if not valid_sharp_mask[i] or patch_grids[i] is None:
                    continue
                g = patch_grids[i]
                if float(np.median(g)) < 110.0:
                    continue
                for r in (1, 2):
                    for c in (1, 2):
                        center_v = float(g[r, c])
                        nbrs = [float(g[r - 1, c]), float(g[r + 1, c]), float(g[r, c - 1]), float(g[r, c + 1])]
                        if center_v < 9.0 and min(nbrs) >= 100.0:
                            win_s, win_e = max(0, i - 18), min(n - 1, i + 18)
                            same_shot_vals = [
                                float(patch_grids[k][r, c])
                                for k in range(win_s, win_e + 1)
                                if patch_grids[k] is not None and abs(k - i) >= 3
                            ]
                            if same_shot_vals and max(same_shot_vals) >= 95.0:
                                local_blur_flags[i] = True
                                local_blur_ratio[i] = max(local_blur_ratio[i], float(np.mean(nbrs)) / max(center_v, 0.5))

            for s, e in _group_boolean_runs(local_blur_flags, timestamps, max_gap_sec=0.35):
                dur = _span_duration(s, e, timestamps, dt_nom)
                if dur >= 0.45:
                    peak = s + int(np.argmax(local_blur_ratio[s:e + 1]))
                    add_anomaly(
                        '画面清晰度', '局部异常模糊', 'suspected', s, e, peak,
                        f'局部区域持续锐度骤降（与周边清晰区域比值达 {local_blur_ratio[peak]:.1f}×）',
                        0.72,
                    )

    # 2.3 明显像素化 / 2.4 严重压缩失真 / 2.5 异常噪点 / 4.4 RGB通道空间偏移
    if native_samples:
        pix_frames: list[dict] = []
        block_frames: list[dict] = []
        noise_frames: list[dict] = []
        rgb_shift_frames: list[dict] = []

        for smp in native_samples:
            best_pix_r = 1.0
            best_pix_b = 8
            for bsize, rx, ry, stp in (
                (4, smp['rx4'], smp['ry4'], smp['step4']),
                (8, smp['rx8'], smp['ry8'], smp['step8']),
                (16, smp['rx16'], smp['ry16'], smp['step16']),
            ):
                min_r = min(rx, ry)
                if min_r >= 2.25 and stp >= 3.0 and min_r > best_pix_r:
                    best_pix_r = min_r
                    best_pix_b = bsize
            if best_pix_r >= 2.25:
                pix_frames.append({**smp, 'pixRatio': best_pix_r, 'pixBlock': best_pix_b})
            else:
                min_r8 = min(smp['rx8'], smp['ry8'])
                if min_r8 >= 1.75 and smp['step8'] >= 2.8:
                    block_frames.append({**smp, 'blockRatio': min_r8})

            noise_thresh = 20.0 if smp['yMean'] < 55.0 else 14.0
            if smp['noise'] >= noise_thresh:
                noise_frames.append({**smp, 'noiseThresh': noise_thresh})

            if smp['rgbShiftPx'] >= 3.5 and smp['rgbShiftResp'] >= 0.35:
                rgb_shift_frames.append(smp)

        min_sample_hits = 2 if len(native_samples) >= 4 else 1

        if len(pix_frames) >= min_sample_hits:
            peak_s = max(pix_frames, key=lambda x: x['pixRatio'])
            sev = 'confirmed' if peak_s['pixRatio'] >= 2.8 else 'suspected'
            add_anomaly(
                '画面清晰度', '明显像素化', sev,
                pix_frames[0]['frame'], pix_frames[-1]['frame'], peak_s['frame'],
                f'{peak_s["pixBlock"]}×{peak_s["pixBlock"]} 网格边界阶跃比 {peak_s["pixRatio"]:.2f}×',
                0.9 if sev == 'confirmed' else 0.74,
            )

        if len(block_frames) >= max(2, min_sample_hits):
            peak_s = max(block_frames, key=lambda x: x['blockRatio'])
            sev = 'confirmed' if peak_s['blockRatio'] >= 2.05 else 'suspected'
            add_anomaly(
                '画面清晰度', '严重压缩失真', sev,
                block_frames[0]['frame'], block_frames[-1]['frame'], peak_s['frame'],
                f'8×8 块效应指标 {peak_s["blockRatio"]:.2f}×（命中 {len(block_frames)}/{len(native_samples)} 采样帧）',
                0.85 if sev == 'confirmed' else 0.70,
            )

        if len(noise_frames) >= max(2, min_sample_hits):
            peak_s = max(noise_frames, key=lambda x: x['noise'])
            sev = 'confirmed' if peak_s['noise'] >= peak_s['noiseThresh'] * 1.35 else 'suspected'
            add_anomaly(
                '画面清晰度', '异常噪点', sev,
                noise_frames[0]['frame'], noise_frames[-1]['frame'], peak_s['frame'],
                f'平滑区高频噪声估计 σ={peak_s["noise"]:.1f}（阈值 {peak_s["noiseThresh"]:.1f}）',
                0.88 if sev == 'confirmed' else 0.72,
            )

        if len(rgb_shift_frames) >= max(2, min_sample_hits):
            peak_s = max(rgb_shift_frames, key=lambda x: x['rgbShiftPx'])
            sev = 'confirmed' if peak_s['rgbShiftPx'] >= 5.0 else 'suspected'
            add_anomaly(
                '色彩异常', 'RGB通道异常偏移', sev,
                rgb_shift_frames[0]['frame'], rgb_shift_frames[-1]['frame'], peak_s['frame'],
                f'RGB 通道空间错位约 {peak_s["rgbShiftPx"]:.1f}px（相关性 {peak_s["rgbShiftResp"]:.2f}）',
                0.88 if sev == 'confirmed' else 0.72,
            )

    # =========================================================================
    # CATEGORY 3: 亮度与曝光 (all step jumps require >= 0.20s persistence!)
    # =========================================================================

    # 3.1 大面积过曝检测
    over_flags = (over_pct >= 0.42) & (~white_flag) & (~solid_flag)
    for s, e in _group_boolean_runs(over_flags, timestamps, max_gap_sec=0.25):
        if _overlaps(timestamps[s], timestamps[e], blank_intervals):
            continue
        dur = _span_duration(s, e, timestamps, dt_nom)
        if dur >= 0.50:
            peak = s + int(np.argmax(over_pct[s:e + 1]))
            pct_v = float(over_pct[peak]) * 100.0
            sev = 'confirmed' if pct_v >= 55.0 else 'suspected'
            add_anomaly(
                '亮度与曝光', '大面积过曝', sev, s, e, peak,
                f'高光溢出像素占比 {pct_v:.1f}% · 平均亮度 {y_mean[peak]:.1f}',
                0.9 if sev == 'confirmed' else 0.74,
            )

    # 3.2 大面积欠曝检测
    under_flags = (under_pct >= 0.78) & (y_mean <= 22.0) & (y_p95 <= 55.0) & (~black_flag) & (~solid_flag)
    for s, e in _group_boolean_runs(under_flags, timestamps, max_gap_sec=0.25):
        if _overlaps(timestamps[s], timestamps[e], blank_intervals):
            continue
        dur = _span_duration(s, e, timestamps, dt_nom)
        if dur >= 0.80:
            peak = s + int(np.argmax(under_pct[s:e + 1]))
            pct_v = float(under_pct[peak]) * 100.0
            sev = 'confirmed' if (pct_v >= 88.0 and float(y_p95[peak]) <= 36.0) else 'suspected'
            add_anomaly(
                '亮度与曝光', '大面积欠曝', sev, s, e, peak,
                f'暗部死黑占比 {pct_v:.1f}% · P95 亮度仅 {y_p95[peak]:.1f}',
                0.86 if sev == 'confirmed' else 0.68,
            )

    # 3.3 亮度突然异常跳变 (persistent step >= 0.20s inside SAME shot, never 1-frame blips!)
    if n >= min_step_frames + 4:
        i = 3
        while i <= n - min_step_frames:
            if (
                np.any(black_flag[max(0, i - 3):min(n, i + min_step_frames)])
                or np.any(white_flag[max(0, i - 3):min(n, i + min_step_frames)])
                or near_scene_cut(i, radius=2)
                or _overlaps(timestamps[max(0, i - 3)], timestamps[i], flash_intervals)
                or _overlaps(timestamps[i], timestamps[i], flicker_intervals)
                or _overlaps(timestamps[max(0, i - 3)], timestamps[i], blank_intervals)
            ):
                i += 1
                continue
            dy_inst = float(y_mean[i]) - float(y_mean[i - 1])
            if abs(dy_inst) >= 32.0 and ncc_prev[i] >= 0.86:
                pre_med = float(np.median(y_mean[max(0, i - 3):i]))
                post_slice = y_mean[i:min(n, i + min_step_frames)]
                # Must STAY shifted across the entire post-window (not a 1-frame transient!)
                if (dy_inst > 0 and float(np.min(post_slice - pre_med)) >= 24.0) or (
                    dy_inst < 0 and float(np.max(post_slice - pre_med)) <= -24.0
                ):
                    # Verify no scene cut happened inside the post-window either
                    if not np.any(scene_cut[i:min(n, i + min_step_frames)]):
                        end_i = min(n - 1, i + min_step_frames - 1)
                        step_mag = abs(float(np.median(post_slice)) - pre_med)
                        sev = 'confirmed' if step_mag >= 42.0 else 'suspected'
                        add_anomaly(
                            '亮度与曝光', '亮度突然异常跳变', sev, i, end_i, i,
                            f'同镜头亮度阶跃跳变 {step_mag:.1f}（{pre_med:.0f}→{float(np.median(post_slice)):.0f}）',
                            0.9 if sev == 'confirmed' else 0.75,
                        )
                        i = end_i + 2
                        continue
            i += 1

    # =========================================================================
    # CATEGORY 4: 色彩异常 (persistent step >= 0.20s inside SAME shot — zero 0.04s noise!)
    # =========================================================================
    for s, e in _group_boolean_runs(channel_dead, timestamps, max_gap_sec=0.2):
        if _overlaps(timestamps[s], timestamps[e], blank_intervals):
            continue
        dur = _span_duration(s, e, timestamps, dt_nom)
        if dur >= 0.40:
            add_anomaly(
                '色彩异常', 'RGB通道异常偏移', 'confirmed', s, e, (s + e) // 2,
                '检测到单个 RGB 色彩通道数值锁死/缺失',
                0.92,
            )

    if n >= min_step_frames + 4:
        i = 3
        while i <= n - min_step_frames:
            if (
                np.any(black_flag[max(0, i - 3):min(n, i + min_step_frames)])
                or np.any(white_flag[max(0, i - 3):min(n, i + min_step_frames)])
                or near_scene_cut(i, radius=2)
                or _overlaps(timestamps[max(0, i - 3)], timestamps[i], flash_intervals)
                or _overlaps(timestamps[max(0, i - 3)], timestamps[i], blank_intervals)
                or ncc_prev[i] < 0.86
            ):
                i += 1
                continue

            post_end = min(n, i + min_step_frames)
            if np.any(scene_cut[i:post_end]):
                i += 1
                continue

            pre_a = float(np.median(lab_a[max(0, i - 3):i]))
            pre_b = float(np.median(lab_b[max(0, i - 3):i]))
            pre_s = float(np.median(sat_mean[max(0, i - 3):i]))
            post_a_arr = lab_a[i:post_end]
            post_b_arr = lab_b[i:post_end]
            post_s_arr = sat_mean[i:post_end]

            da_med = float(np.median(post_a_arr)) - pre_a
            db_med = float(np.median(post_b_arr)) - pre_b
            dab_med = math.hypot(da_med, db_med)
            ds_med = float(np.median(post_s_arr)) - pre_s

            # Require EVERY frame in the persistence window to stay shifted (eliminates 0.04s 1-frame blips!)
            b_persists = (db_med > 0 and float(np.min(post_b_arr - pre_b)) >= 10.0) or (
                db_med < 0 and float(np.max(post_b_arr - pre_b)) <= -10.0
            )
            ab_persists = float(np.min(np.hypot(post_a_arr - pre_a, post_b_arr - pre_b))) >= 12.0
            s_persists = (ds_med > 0 and float(np.min(post_s_arr - pre_s)) >= 32.0) or (
                ds_med < 0 and float(np.max(post_s_arr - pre_s)) <= -32.0
            )

            triggered = False
            end_i = post_end - 1
            if abs(db_med) >= 13.0 and abs(db_med) >= abs(da_med) * 1.4 and b_persists:
                sev = 'confirmed' if abs(db_med) >= 18.0 else 'suspected'
                add_anomaly(
                    '色彩异常', '异常色温变化', sev, i, end_i, i,
                    f'同镜头持续色温突变 Δb*={abs(db_med):.1f}',
                    0.88 if sev == 'confirmed' else 0.74,
                )
                triggered = True
            elif dab_med >= 15.0 and ab_persists:
                sev = 'confirmed' if dab_med >= 21.0 else 'suspected'
                add_anomaly(
                    '色彩异常', '相邻画面色彩突变', sev, i, end_i, i,
                    f'同镜头持续 Lab 色度突变 Δab={dab_med:.1f}',
                    0.9 if sev == 'confirmed' else 0.74,
                )
                triggered = True
            elif abs(ds_med) >= 42.0 and s_persists:
                sev = 'confirmed' if abs(ds_med) >= 58.0 else 'suspected'
                add_anomaly(
                    '色彩异常', '饱和度异常变化', sev, i, end_i, i,
                    f'同镜头持续饱和度骤变 ΔS={abs(ds_med):.1f}（{pre_s:.0f}→{float(np.median(post_s_arr)):.0f}）',
                    0.88 if sev == 'confirmed' else 0.74,
                )
                triggered = True

            if triggered:
                i = end_i + 2
            else:
                i += 1

    # Sustained extreme oversaturation clipping
    oversat_flags = (sat_mean >= 218.0) & (sat_high_pct >= 0.48) & (rgb_clip_pct >= 0.48) & (~solid_flag) & (~black_flag) & (~white_flag)
    for s, e in _group_boolean_runs(oversat_flags, timestamps, max_gap_sec=0.25):
        dur = _span_duration(s, e, timestamps, dt_nom)
        if dur >= 0.60:
            peak = s + int(np.argmax(sat_mean[s:e + 1]))
            add_anomaly(
                '色彩异常', '饱和度异常变化', 'suspected', s, e, peak,
                f'画面持续极度过饱和（均饱和度 {sat_mean[peak]:.0f} · 通道溢色 {rgb_clip_pct[peak] * 100:.0f}%）',
                0.72,
            )

    # =========================================================================
    # CATEGORY 5: 画面稳定性 (physically warp-verified global camera motion ONLY!)
    # =========================================================================
    if n >= 10:
        # 5.1 异常画面抖动 (verified high-frequency camera shake, >= 0.35s)
        jitter_flags = np.zeros(n, dtype=bool)
        jitter_amp = np.zeros(n, dtype=np.float32)
        min_rev_px = max(2.8, 0.018 * flow_w)
        for i in range(2, n - 2):
            w_s, w_e = max(1, i - 4), min(n - 1, i + 4)
            if np.any(scene_cut[w_s:w_e + 1]):
                continue
            revs = 0
            mags = []
            for k in range(w_s + 1, w_e + 1):
                if shift_resp[k] < 0.30 or shift_resp[k - 1] < 0.30:
                    continue
                if not (shift_verified[k] or shift_verified[k - 1]):
                    continue
                rev_x = (shift_dx[k] * shift_dx[k - 1] < 0) and (abs(shift_dx[k] - shift_dx[k - 1]) >= min_rev_px)
                rev_y = (shift_dy[k] * shift_dy[k - 1] < 0) and (abs(shift_dy[k] - shift_dy[k - 1]) >= min_rev_px)
                if rev_x or rev_y:
                    revs += 1
                    mags.append(math.hypot(shift_dx[k] - shift_dx[k - 1], shift_dy[k] - shift_dy[k - 1]))
            if revs >= 4 and mags:
                jitter_flags[i] = True
                jitter_amp[i] = float(np.mean(mags))

        for s, e in _group_boolean_runs(jitter_flags, timestamps, max_gap_sec=0.35):
            dur = _span_duration(s, e, timestamps, dt_nom)
            if dur >= 0.35:
                peak = s + int(np.argmax(jitter_amp[s:e + 1]))
                pct_w = (jitter_amp[peak] / max(flow_w, 1)) * 100.0
                sev = 'confirmed' if pct_w >= 3.2 else 'suspected'
                add_anomaly(
                    '画面稳定性', '异常画面抖动', sev, s, e, peak,
                    f'高频往复抖动幅度约画面宽度 {pct_w:.1f}%',
                    0.88 if sev == 'confirmed' else 0.74,
                )

        # 5.2 非正常画面跳跃 & 5.4 连续画面运动不连续
        # STRICT: MUST be physically warp-verified global camera shift (shift_verified[i] == True),
        # high phase-correlation confidence (>= 0.45), NOT near any scene cut, and NOT a lone 1-frame micro-hiccup!
        jump_flags = np.zeros(n, dtype=bool)
        jump_mag = np.zeros(n, dtype=np.float32)
        discont_events: list[tuple[int, float]] = []
        shifts = np.hypot(shift_dx, shift_dy)

        for i in range(2, n - 1):
            if black_flag[i] or white_flag[i] or black_flag[i - 1] or white_flag[i - 1]:
                continue
            if near_scene_cut(i, radius=2) or not shift_verified[i] or shift_resp[i] < 0.45:
                continue
            nbr_shifts = [
                float(shifts[k])
                for k in range(max(1, i - 4), min(n, i + 4))
                if k != i and shift_resp[k] >= 0.30 and not scene_cut[k]
            ]
            if len(nbr_shifts) < 4:
                continue
            med_shift = float(np.median(nbr_shifts))
            cur_s = float(shifts[i])
            acc = math.hypot(float(shift_dx[i] - shift_dx[i - 1]), float(shift_dy[i] - shift_dy[i - 1]))
            if cur_s >= max(0.09 * flow_w, 12.0) and med_shift <= max(0.02 * flow_w, 3.0):
                jump_flags[i] = True
                jump_mag[i] = cur_s
            elif acc >= max(0.075 * flow_w, 10.0) and acc >= max(med_shift * 6.0, 10.0):
                discont_events.append((i, acc))

        jump_intervals: list[tuple[float, float]] = []
        for s, e in _group_boolean_runs(jump_flags, timestamps, max_gap_sec=0.35):
            if _overlaps(timestamps[s], timestamps[e], flash_intervals):
                continue
            peak = s + int(np.argmax(jump_mag[s:e + 1]))
            pct_w = (jump_mag[peak] / max(flow_w, 1)) * 100.0
            # Require either >= 2 jump frames or massive unmistakable verified jump (>= 14% width)
            if (e - s + 1) >= 2 or pct_w >= 14.0:
                jump_intervals.append((timestamps[s], timestamps[e]))
                add_anomaly(
                    '画面稳定性', '非正常画面跳跃', 'confirmed' if pct_w >= 14.0 else 'suspected', s, e, peak,
                    f'同镜头全局画面突跳约画面宽度 {pct_w:.1f}%',
                    0.86 if pct_w >= 14.0 else 0.74,
                )

        # Motion discontinuity: require repeated verified breaks (>= 2 within 1.5s) — never a single 0.04s blip!
        if len(discont_events) >= 2:
            grp = [discont_events[0]]
            for ev in discont_events[1:]:
                if timestamps[ev[0]] - timestamps[grp[-1][0]] <= 1.5:
                    grp.append(ev)
                else:
                    if len(grp) >= 2 and not _overlaps(timestamps[grp[0][0]], timestamps[grp[-1][0]], jump_intervals):
                        peak_ev = max(grp, key=lambda x: x[1])
                        pct_w = (peak_ev[1] / max(flow_w, 1)) * 100.0
                        add_anomaly(
                            '画面稳定性', '连续画面运动不连续', 'suspected',
                            grp[0][0], grp[-1][0], peak_ev[0],
                            f'同镜头内连续出现 {len(grp)} 次全局运动突变（峰值 {pct_w:.1f}%）',
                            0.74,
                        )
                    grp = [ev]
            if len(grp) >= 2 and not _overlaps(timestamps[grp[0][0]], timestamps[grp[-1][0]], jump_intervals):
                peak_ev = max(grp, key=lambda x: x[1])
                pct_w = (peak_ev[1] / max(flow_w, 1)) * 100.0
                add_anomaly(
                    '画面稳定性', '连续画面运动不连续', 'suspected',
                    grp[0][0], grp[-1][0], peak_ev[0],
                    f'同镜头内连续出现 {len(grp)} 次全局运动突变（峰值 {pct_w:.1f}%）',
                    0.74,
                )

        # 5.3 运动过程中的异常卡顿
        # IMPORTANT: Ignore 1-frame (0.04s) repeat cadence such as anime "on twos" (12fps->24fps)
        # or 16/18/20fps->24fps pulldown! Real visible motion stutter requires multi-frame stalls
        # (>= 2 consecutive near-identical frames, i.e., >= 3 held frames / >= 0.12s hitch)
        # interrupting active motion and resuming with a motion jump, NOT uniform whole-clip cadence.
        stall_mask = (
            (mad_prev <= 0.35)
            & (p99_diff_prev <= 2.2)
            & (~black_flag)
            & (~white_flag)
            & (~solid_flag)
        )
        stall_mask[0] = False
        stall_runs = _group_boolean_runs(stall_mask, timestamps, max_gap_sec=0.01)

        # Detect uniform whole-clip animation cadence (e.g. entire clip drawn "on threes" = 8fps in 24fps)
        non_blank_total = int(np.count_nonzero((~black_flag) & (~white_flag) & (~solid_flag)))
        stall_run_lengths = [e - s + 1 for s, e in stall_runs]
        is_uniform_cadence = False
        if len(stall_runs) >= 6 and non_blank_total > 0:
            # Uniform cadence has almost identical run lengths and regular spacing across the whole clip
            med_len = float(np.median(stall_run_lengths))
            same_len_frac = sum(1 for L in stall_run_lengths if abs(L - med_len) <= 1) / len(stall_run_lengths)
            run_gaps = [stall_runs[k][0] - stall_runs[k - 1][0] for k in range(1, len(stall_runs))]
            med_gap = float(np.median(run_gaps)) if run_gaps else 0.0
            regular_gap_frac = sum(1 for g in run_gaps if abs(g - med_gap) <= 1) / max(1, len(run_gaps))
            if med_len <= 2.0 and same_len_frac >= 0.80 and regular_gap_frac >= 0.65:
                is_uniform_cadence = True

        stutter_spans: list[tuple[int, int]] = []
        if not is_uniform_cadence:
            for s, e in stall_runs:
                run_len = e - s + 1  # number of repeated diff frames (run_len=2 means 3 held frames = 0.125s at 24fps)
                if run_len < 2:
                    continue  # Strictly ignore 1-frame (0.04s) repeats (anime on twos / pulldown)!
                span_start = max(0, s - 1)
                dur_hitch = _span_duration(span_start, e, timestamps, dt_nom)
                if dur_hitch < 0.11:
                    continue
                if _overlaps(timestamps[span_start], timestamps[e], freeze_intervals) or _overlaps(timestamps[span_start], timestamps[e], blank_intervals):
                    continue
                if near_scene_cut(span_start, radius=2) or near_scene_cut(e, radius=2):
                    continue
                # Must interrupt genuinely active motion before AND resume with active motion after
                pre_mads = [float(mad_prev[k]) for k in range(max(1, span_start - 8), span_start) if not stall_mask[k]]
                post_mads = [float(mad_prev[k]) for k in range(e + 1, min(n, e + 9)) if not stall_mask[k]]
                if len(pre_mads) < 2 or len(post_mads) < 2:
                    continue
                pre_med = float(np.median(pre_mads))
                post_med = float(np.median(post_mads))
                resume_mad = float(mad_prev[e + 1]) if (e + 1) < n else 0.0
                if pre_med >= 2.8 and post_med >= 2.8 and resume_mad >= max(pre_med * 1.15, 3.5):
                    stutter_spans.append((span_start, e))

        if len(stutter_spans) >= 2:
            grp = [stutter_spans[0]]
            for sp in stutter_spans[1:]:
                if timestamps[sp[0]] - timestamps[grp[-1][1]] <= 2.5:
                    grp.append(sp)
                else:
                    if len(grp) >= 2:
                        add_anomaly(
                            '画面稳定性', '运动过程异常卡顿', 'confirmed' if len(grp) >= 3 else 'suspected',
                            grp[0][0], grp[-1][1], grp[len(grp) // 2][0],
                            f'运动片段内出现 {len(grp)} 次明显多帧卡顿（单次停滞 ≥0.12s）',
                            0.86 if len(grp) >= 3 else 0.74,
                        )
                    grp = [sp]
            if len(grp) >= 2:
                add_anomaly(
                    '画面稳定性', '运动过程异常卡顿', 'confirmed' if len(grp) >= 3 else 'suspected',
                    grp[0][0], grp[-1][1], grp[len(grp) // 2][0],
                    f'运动片段内出现 {len(grp)} 次明显多帧卡顿（单次停滞 ≥0.12s）',
                    0.86 if len(grp) >= 3 else 0.74,
                )

    # =========================================================================
    # CATEGORY 6: 视频技术质量
    # =========================================================================
    if res_changes:
        first_rc = res_changes[0]
        f_idx = max(0, min(n - 1, int(first_rc['frame'])))
        add_anomaly(
            '视频技术质量', '分辨率异常变化', 'confirmed', f_idx, f_idx, f_idx,
            f'中途分辨率由 {first_rc["from"]} 变为 {first_rc["to"]}（共 {len(res_changes)} 次）',
            0.98,
        )

    if width > 0 and height > 0:
        dar_val = (width * float(tech_probe.get('sarRatio', 1.0))) / height
        if dar_val < 0.25 or dar_val > 4.2:
            add_anomaly(
                '视频技术质量', '宽高比异常', 'suspected', 0, n - 1, 0,
                f'视频显示宽高比 {dar_val:.2f}:1（{width}×{height}）超出常见比例范围',
                0.74,
            )

    # 6.3 视频中途异常黑边
    bright_valid = (~black_flag) & (~white_flag) & (~solid_flag) & (y_mean >= 24.0)
    if int(np.count_nonzero(bright_valid)) >= 8:
        base_b = np.median(borders[bright_valid], axis=0)
        border_delta = np.max(np.abs(borders - base_b), axis=1)
        mid_bar_flags = bright_valid & (border_delta >= 0.07) & (np.max(borders, axis=1) >= 0.08)
        for s, e in _group_boolean_runs(mid_bar_flags, timestamps, max_gap_sec=0.30):
            if _overlaps(timestamps[s], timestamps[e], blank_intervals):
                continue
            dur = _span_duration(s, e, timestamps, dt_nom)
            if dur >= 0.40 and (e - s + 1) < int(0.85 * n):
                peak = s + int(np.argmax(border_delta[s:e + 1]))
                add_anomaly(
                    '视频技术质量', '视频中途异常黑边', 'confirmed' if border_delta[peak] >= 0.12 else 'suspected',
                    s, e, peak,
                    f'中途黑边宽度相对全片基线突变 {border_delta[peak] * 100:.1f}%',
                    0.88 if border_delta[peak] >= 0.12 else 0.72,
                )

    # 6.4 时间戳异常 & 6.5 异常帧间隔 & 6.6 视频帧率异常
    if total_frames > 2:
        pts_bad = np.zeros(total_frames, dtype=bool)
        gap_bad = np.zeros(total_frames, dtype=bool)
        gap_vals = np.zeros(total_frames, dtype=np.float32)

        for i in range(1, total_frames):
            raw_dt = float(raw_frames[i]['seconds']) - float(raw_frames[i - 1]['seconds'])
            if raw_dt <= 0 or raw_frames[i]['pts'] <= raw_frames[i - 1]['pts']:
                pts_bad[i] = True
            elif raw_dt > max(3.5 * dt_nom, 0.18):
                gap_bad[i] = True
                gap_vals[i] = raw_dt

        for s, e in _group_boolean_runs(pts_bad[:n], timestamps, max_gap_sec=0.5):
            add_anomaly(
                '视频技术质量', '时间戳异常', 'confirmed', s, e, s,
                f'检测到 {e - s + 1} 处 PTS 非单调递增/回退',
                0.98,
            )

        for s, e in _group_boolean_runs(gap_bad[:n], timestamps, max_gap_sec=0.5):
            peak = s + int(np.argmax(gap_vals[s:e + 1]))
            ratio = gap_vals[peak] / max(dt_nom, 1e-4)
            add_anomaly(
                '视频技术质量', '异常帧间隔', 'confirmed' if ratio >= 4.5 else 'suspected', s, e, peak,
                f'帧间隔 {gap_vals[peak] * 1000:.0f}ms（标称 {dt_nom * 1000:.0f}ms，{ratio:.1f}×）',
                0.92 if ratio >= 4.5 else 0.76,
            )

        effective_fps = total_frames / max(duration, 1e-3)
        fps_mismatch = abs(effective_fps - fps_declared) / max(fps_declared, 1.0)
        vfr_cv = float(np.std(positive_dts) / max(dt_nom, 1e-4)) if positive_dts.size > 4 else 0.0
        irregular_frac = float(np.mean(np.abs(positive_dts - dt_nom) > 0.35 * dt_nom)) if positive_dts.size else 0.0
        if fps_declared < 12.0 or effective_fps < 12.0 or fps_declared > 125.0:
            add_anomaly(
                '视频技术质量', '视频帧率异常', 'confirmed' if (effective_fps < 10.0 or fps_declared > 125.0) else 'suspected',
                0, n - 1, 0,
                f'标称帧率 {fps_declared:.2f}fps · 实际有效帧率 {effective_fps:.2f}fps',
                0.9,
            )
        elif fps_mismatch > 0.22 or (vfr_cv > 0.35 and irregular_frac > 0.15):
            add_anomaly(
                '视频技术质量', '视频帧率异常', 'suspected',
                0, n - 1, 0,
                f'帧率波动异常（标称 {fps_declared:.2f}fps · 实际 {effective_fps:.2f}fps · 离散系数 {vfr_cv:.2f}）',
                0.76,
            )

    # Sort chronologically & keep top findings cleanly capped
    raw_anomalies.sort(key=lambda a: (a['startTime'], 0 if a['severity'] == 'confirmed' else 1, -a['confidence']))
    anomalies = raw_anomalies[:24]

    # Stage 3: Extract representative thumbnails ONLY for detected anomaly peaks
    _check_cancel(cancel_event)
    report(92, f'生成代表性异常画面 ({len(anomalies)} 项)…' if anomalies else '汇总本地检测结果…')
    thumbs = _extract_peak_thumbs(movie, [a['peakFrame'] for a in anomalies])
    for idx, item in enumerate(anomalies):
        item['id'] = f'vq_{idx + 1}'
        item['thumb'] = thumbs.get(item['peakFrame'], '')

    confirmed_count = sum(1 for a in anomalies if a['severity'] == 'confirmed')
    suspected_count = sum(1 for a in anomalies if a['severity'] == 'suspected')
    if confirmed_count > 0:
        status = 'issue'
        summary = f'发现 {confirmed_count} 项画面异常' + (f'、{suspected_count} 项疑似异常' if suspected_count else '')
    elif suspected_count > 0:
        status = 'review'
        summary = f'发现 {suspected_count} 项疑似画面异常，建议人工复核'
    else:
        status = 'pass'
        summary = '检测完成，未发现明显画面质量异常。'

    elapsed = round(time.perf_counter() - started, 3)
    result = {
        'status': status,
        'summary': summary,
        'anomalies': anomalies,
        'stats': {
            'width': width,
            'height': height,
            'fps': round(fps_declared, 2),
            'duration': round(duration, 2),
            'totalFrames': n,
            'confirmedCount': confirmed_count,
            'suspectedCount': suspected_count,
        },
        'elapsedSeconds': elapsed,
        'algorithmVersion': ALGO_VERSION,
        'videoSha256': video_sha,
        'localOnly': True,
        'cached': False,
    }

    if video_sha:
        try:
            tmp = cache_path.with_suffix('.json.tmp')
            tmp.write_text(json.dumps(result, ensure_ascii=False), encoding='utf8')
            tmp.replace(cache_path)
        except OSError:
            pass

    report(100, '本地画面质量检测完成')
    return result
