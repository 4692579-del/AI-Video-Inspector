"""End-to-end tests for the purely local CV Video Visual Quality Inspection engine.

Verifies:
1. Zero AI API calls, zero external network calls, zero ledger/cost entries.
2. Positive detection across all 6 defect categories (black screen, white screen, solid color,
   freeze, flash black/white, flicker, global blur, pixelation, noise, overexposure, color/temp
   jump, RGB channel shift, high-frequency jitter, mid-video black borders, abnormal frame interval).
3. False-positive suppression on normal scenes (smooth fast pan, night scene, fade-to-black film
   transition, normal scene cut between differently colored scenes, shallow DOF bokeh, consistent
   cinematic letterboxing, gradual exposure ramp, smooth slow-motion).
4. Async /video-quality/start + /video-quality/status + caching via server.dispatch.
"""
import http.client
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))

import decode  # noqa: E402
import providers  # noqa: E402
import server  # noqa: E402
import video_quality  # noqa: E402


def _make_textured_canvas(h: int, w: int, seed: int = 42, warm: bool = True) -> np.ndarray:
    """Create a rich natural-looking textured canvas (buildings/shapes/gradients) with crisp edges."""
    rng = np.random.default_rng(seed)
    canvas = np.zeros((h, w, 3), dtype=np.uint8)
    # Smooth sky/ground gradient
    ys = np.linspace(0, 1, h, dtype=np.float32)[:, None]
    xs = np.linspace(0, 1, w, dtype=np.float32)[None, :]
    if warm:
        canvas[:, :, 0] = np.clip(90 + 50 * ys + 20 * xs, 0, 255).astype(np.uint8)
        canvas[:, :, 1] = np.clip(120 + 45 * ys + 15 * xs, 0, 255).astype(np.uint8)
        canvas[:, :, 2] = np.clip(150 + 40 * ys - 10 * xs, 0, 255).astype(np.uint8)
    else:
        canvas[:, :, 0] = np.clip(165 - 40 * ys + 15 * xs, 0, 255).astype(np.uint8)
        canvas[:, :, 1] = np.clip(130 - 20 * ys + 10 * xs, 0, 255).astype(np.uint8)
        canvas[:, :, 2] = np.clip(85 + 20 * ys, 0, 255).astype(np.uint8)

    # Crisp geometric structures & patterns (give natural sharp edges across the frame)
    for _ in range(36):
        x1 = int(rng.integers(0, w - 40))
        y1 = int(rng.integers(0, h - 40))
        bw = int(rng.integers(24, 90))
        bh = int(rng.integers(24, 90))
        col = tuple(int(c) for c in rng.integers(35, 225, size=3))
        cv2.rectangle(canvas, (x1, y1), (min(w - 1, x1 + bw), min(h - 1, y1 + bh)), col, -1)
        cv2.rectangle(canvas, (x1, y1), (min(w - 1, x1 + bw), min(h - 1, y1 + bh)), (240, 240, 240), 2)
    for _ in range(28):
        cx = int(rng.integers(20, w - 20))
        cy = int(rng.integers(20, h - 20))
        rad = int(rng.integers(8, 28))
        col = tuple(int(c) for c in rng.integers(30, 230, size=3))
        cv2.circle(canvas, (cx, cy), rad, col, -1, cv2.LINE_AA)
        cv2.circle(canvas, (cx, cy), rad, (25, 25, 25), 2, cv2.LINE_AA)
    return canvas


def _pan_frames(n: int = 72, w: int = 384, h: int = 216, speed: float = 2.0, seed: int = 42, warm: bool = True) -> list[np.ndarray]:
    canvas_w = w + int(abs(speed) * n) + 80
    canvas_h = h + 60
    canvas = _make_textured_canvas(canvas_h, canvas_w, seed=seed, warm=warm)
    frames = []
    for i in range(n):
        x0 = 40 + int(round(i * speed))
        y0 = 30
        frames.append(canvas[y0:y0 + h, x0:x0 + w].copy())
    return frames


def _encode_and_cache(cache_dir: Path, name: str, frames: list[np.ndarray], fps: int = 24) -> dict:
    """Encode BGR frames to a real H.264 MP4 via FFmpeg and index via decode.decode()."""
    h, w = frames[0].shape[:2]
    key = f'{abs(hash(name)) % (10**16):016x}' * 4
    folder = cache_dir / 'generated' / key
    folder.mkdir(parents=True, exist_ok=True)
    movie = folder / 'video.mp4'

    cmd = [
        decode.tool('ffmpeg'), '-y', '-v', 'error', '-nostdin',
        '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{w}x{h}', '-r', str(fps),
        '-i', '-',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p',
        str(movie),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdin is not None
    for f in frames:
        proc.stdin.write(f.tobytes())
    proc.stdin.close()
    err = proc.stderr.read().decode('utf-8', 'replace') if proc.stderr else ''
    rc = proc.wait(timeout=30)
    assert rc == 0, f'FFmpeg encode failed for {name}: {err}'

    size = movie.stat().st_size
    info = decode.decode(movie, folder / 'frames.json', size)
    meta = {
        'phase': 'done',
        'size': size,
        'sha256': decode.digest(movie),
        'indexHash': decode.digest(folder / 'frames.json'),
        **info,
    }
    (folder / 'result.json').write_text(json.dumps(meta), encoding='utf8')
    return {'role': 'generated', 'key': key}


def _has_type(res: dict, *keywords: str) -> bool:
    for a in res.get('anomalies', []):
        text = f'{a.get("category", "")} {a.get("anomalyType", "")}'
        if any(kw in text for kw in keywords):
            return True
    return False


def main():
    # Hard guard: forbid ANY AI or external HTTPS call anywhere in this entire test!
    def _forbid(*args, **kwargs):
        raise AssertionError('FORBIDDEN: Local video quality engine attempted an AI or external HTTPS call!')

    orig_send_https = providers.send_https
    orig_call_single = providers.call_single_model
    orig_https_connect = http.client.HTTPSConnection.connect
    providers.send_https = _forbid
    providers.call_single_model = _forbid
    http.client.HTTPSConnection.connect = _forbid

    tmp = Path(tempfile.mkdtemp(prefix='avi-vq-test-'))
    orig_cache = server.CACHE
    try:
        server.CACHE = tmp

        # =====================================================================
        # PART A: Positive Defect Detection Tests (known injected defects)
        # =====================================================================

        # 1. Black Screen mid-video (1.0s - 2.0s)
        f_black = _pan_frames(72, speed=2.0)
        for i in range(24, 48):
            f_black[i][:] = 0
        ref_black = _encode_and_cache(tmp, 'black_screen', f_black)
        res_black = video_quality.inspect_video_quality(tmp, ref_black)
        assert _has_type(res_black, '黑屏'), f'Failed to detect black screen: {res_black}'
        assert res_black['anomalies'][0]['thumb'].startswith('data:image/jpeg;base64,')
        assert res_black['localOnly'] is True
        print('PASS [Defect 1] Black screen detected with thumbnail')

        # 2. White Screen mid-video
        f_white = _pan_frames(72, speed=2.0)
        for i in range(24, 42):
            f_white[i][:] = 255
        ref_white = _encode_and_cache(tmp, 'white_screen', f_white)
        res_white = video_quality.inspect_video_quality(tmp, ref_white)
        assert _has_type(res_white, '白屏'), f'Failed to detect white screen: {res_white}'
        print('PASS [Defect 2] White screen detected')

        # 3. Solid Color mid-video (green screen)
        f_solid = _pan_frames(72, speed=2.0)
        for i in range(20, 38):
            f_solid[i][:] = (40, 210, 40)
        ref_solid = _encode_and_cache(tmp, 'solid_color', f_solid)
        res_solid = video_quality.inspect_video_quality(tmp, ref_solid)
        assert _has_type(res_solid, '纯色'), f'Failed to detect solid color: {res_solid}'
        print('PASS [Defect 3] Solid color screen detected')

        # 4. Freeze mid-video (1.0s frozen frame inside active pan)
        f_freeze = _pan_frames(72, speed=2.5)
        for i in range(24, 48):
            f_freeze[i] = f_freeze[23].copy()
        ref_freeze = _encode_and_cache(tmp, 'freeze', f_freeze)
        res_freeze = video_quality.inspect_video_quality(tmp, ref_freeze)
        assert _has_type(res_freeze, '冻结'), f'Failed to detect video freeze: {res_freeze}'
        print('PASS [Defect 4] Video freeze detected')

        # 5. Flash Black & Flash White (2-frame glitches inside continuous shot)
        f_flash = _pan_frames(72, speed=1.5)
        f_flash[20][:] = 2
        f_flash[21][:] = 2
        f_flash[45][:] = 252
        f_flash[46][:] = 252
        ref_flash = _encode_and_cache(tmp, 'flash_bw', f_flash)
        res_flash = video_quality.inspect_video_quality(tmp, ref_flash)
        assert _has_type(res_flash, '闪黑') and _has_type(res_flash, '闪白'), f'Failed to detect flash black/white: {res_flash}'
        print('PASS [Defect 5] Flash black & flash white detected')

        # 6. Continuous Luminance Flicker
        f_flicker = _pan_frames(72, speed=1.0)
        for i in range(18, 46):
            delta = 32 if (i % 2 == 0) else -32
            f_flicker[i] = np.clip(f_flicker[i].astype(np.int16) + delta, 0, 255).astype(np.uint8)
        ref_flicker = _encode_and_cache(tmp, 'flicker', f_flicker)
        res_flicker = video_quality.inspect_video_quality(tmp, ref_flicker)
        assert _has_type(res_flicker, '闪烁'), f'Failed to detect flicker: {res_flicker}'
        print('PASS [Defect 6] Luminance flicker detected')

        # 7. Global Severe Blur
        f_blur = _pan_frames(60, speed=1.5)
        for i in range(15, 45):
            f_blur[i] = cv2.GaussianBlur(f_blur[i], (31, 31), 12)
        ref_blur = _encode_and_cache(tmp, 'global_blur', f_blur)
        res_blur = video_quality.inspect_video_quality(tmp, ref_blur)
        assert _has_type(res_blur, '模糊'), f'Failed to detect global blur: {res_blur}'
        print('PASS [Defect 7] Severe global blur detected')

        # 8. Obvious Pixelation (8x8 mosaic)
        f_pix = _pan_frames(48, speed=1.5)
        for i in range(len(f_pix)):
            h, w = f_pix[i].shape[:2]
            small = cv2.resize(f_pix[i], (w // 8, h // 8), interpolation=cv2.INTER_AREA)
            f_pix[i] = cv2.resize(small, (w, h), interpolation=cv2.INTER_NEAREST)
        ref_pix = _encode_and_cache(tmp, 'pixelation', f_pix)
        res_pix = video_quality.inspect_video_quality(tmp, ref_pix)
        assert _has_type(res_pix, '像素化'), f'Failed to detect pixelation: {res_pix}'
        print('PASS [Defect 8] Obvious pixelation detected')

        # 9. Abnormal Noise (heavy additive noise on smooth scene)
        rng = np.random.default_rng(7)
        base_smooth = np.full((216, 384, 3), 120, dtype=np.uint8)
        cv2.rectangle(base_smooth, (60, 50), (140, 150), (170, 140, 110), -1)
        f_noise = [
            np.clip(base_smooth.astype(np.int16) + rng.normal(0, 32, base_smooth.shape), 0, 255).astype(np.uint8)
            for _ in range(48)
        ]
        ref_noise = _encode_and_cache(tmp, 'noise', f_noise)
        res_noise = video_quality.inspect_video_quality(tmp, ref_noise)
        assert _has_type(res_noise, '噪点'), f'Failed to detect abnormal noise: {res_noise}'
        print('PASS [Defect 9] Abnormal noise detected')

        # 10. Large-Area Overexposure
        f_over = _pan_frames(60, speed=1.0)
        for i in range(15, 45):
            f_over[i][:140, :] = 255  # ~65% clipped white, bottom 35% normal
        ref_over = _encode_and_cache(tmp, 'overexposure', f_over)
        res_over = video_quality.inspect_video_quality(tmp, ref_over)
        assert _has_type(res_over, '过曝'), f'Failed to detect overexposure: {res_over}'
        print('PASS [Defect 10] Large-area overexposure detected')

        # 11. Sudden Color Temperature / Chromatic Shift inside same shot
        f_color = _pan_frames(60, speed=1.0)
        for i in range(30, 60):
            # Shift strongly blue-cold on same shot
            shifted = f_color[i].astype(np.int16)
            shifted[:, :, 0] = np.clip(shifted[:, :, 0] + 60, 0, 255)
            shifted[:, :, 2] = np.clip(shifted[:, :, 2] - 55, 0, 255)
            f_color[i] = shifted.astype(np.uint8)
        ref_color = _encode_and_cache(tmp, 'color_temp_jump', f_color)
        res_color = video_quality.inspect_video_quality(tmp, ref_color)
        assert _has_type(res_color, '色彩', '色温'), f'Failed to detect color/temp jump: {res_color}'
        print('PASS [Defect 11] Sudden color/temperature shift detected')

        # 12. RGB Channel Spatial Shift
        f_rgb = _pan_frames(48, speed=1.0)
        for i in range(len(f_rgb)):
            f_rgb[i][:, :, 2] = np.roll(f_rgb[i][:, :, 2], 7, axis=1)
        ref_rgb = _encode_and_cache(tmp, 'rgb_shift', f_rgb)
        res_rgb = video_quality.inspect_video_quality(tmp, ref_rgb)
        assert _has_type(res_rgb, 'RGB'), f'Failed to detect RGB channel shift: {res_rgb}'
        print('PASS [Defect 12] RGB channel spatial shift detected')

        # 13. High-Frequency Abnormal Jitter
        canvas_j = _make_textured_canvas(260, 460, seed=99)
        f_jitter = []
        for i in range(60):
            ox = 35 + (14 if (18 <= i < 42 and i % 2 == 0) else (-14 if (18 <= i < 42) else 0))
            f_jitter.append(canvas_j[20:236, ox:ox + 384].copy())
        ref_jitter = _encode_and_cache(tmp, 'jitter', f_jitter)
        res_jitter = video_quality.inspect_video_quality(tmp, ref_jitter)
        assert _has_type(res_jitter, '抖动'), f'Failed to detect high-freq jitter: {res_jitter}'
        print('PASS [Defect 13] High-frequency jitter detected')

        # 14. Mid-Video Abnormal Black Borders
        f_bars = _pan_frames(72, speed=1.5)
        for i in range(25, 48):
            f_bars[i][:34, :] = 0
            f_bars[i][-34:, :] = 0
        ref_bars = _encode_and_cache(tmp, 'mid_bars', f_bars)
        res_bars = video_quality.inspect_video_quality(tmp, ref_bars)
        assert _has_type(res_bars, '黑边'), f'Failed to detect mid-video black borders: {res_bars}'
        print('PASS [Defect 14] Mid-video abnormal black borders detected')

        # 15. Abnormal Frame Interval (simulated PTS stall in frames.json)
        f_gap = _pan_frames(48, speed=1.5)
        ref_gap = _encode_and_cache(tmp, 'pts_gap', f_gap)
        idx_path = tmp / 'generated' / ref_gap['key'] / 'frames.json'
        idx_data = json.loads(idx_path.read_text(encoding='utf8'))
        for k in range(24, len(idx_data['index'])):
            idx_data['index'][k]['seconds'] = round(idx_data['index'][k]['seconds'] + 0.35, 6)
            idx_data['index'][k]['pts'] += 4000
        idx_path.write_text(json.dumps(idx_data), encoding='utf8')
        res_gap = video_quality.inspect_video_quality(tmp, ref_gap, use_cache=False)
        assert _has_type(res_gap, '帧间隔'), f'Failed to detect abnormal frame interval: {res_gap}'
        print('PASS [Defect 15] Abnormal frame interval detected')

        # 16. Real Multi-Frame Motion Stutter (3 visible 4-frame hitches inside active fast pan)
        f_stutter = _pan_frames(72, speed=4.0, seed=71)
        for hold_at in (16, 32, 48):
            for k in range(1, 4):
                f_stutter[hold_at + k] = f_stutter[hold_at].copy()
        ref_stutter = _encode_and_cache(tmp, 'real_stutter', f_stutter)
        res_stutter = video_quality.inspect_video_quality(tmp, ref_stutter)
        assert _has_type(res_stutter, '卡顿'), f'Failed to detect real multi-frame motion stutter: {res_stutter}'
        print('PASS [Defect 16] Real multi-frame motion stutter detected')

        # =====================================================================
        # PART B: False-Positive Resistance Tests (Normal Cinematic Scenarios)
        # =====================================================================

        # FP 1. Normal Smooth Fast Pan (fast camera movement, continuous velocity)
        f_fast_pan = _pan_frames(60, speed=8.0, seed=11)
        ref_fp1 = _encode_and_cache(tmp, 'fp_fast_pan', f_fast_pan)
        res_fp1 = video_quality.inspect_video_quality(tmp, ref_fp1)
        assert res_fp1['status'] == 'pass', f'False positive on normal fast pan: {res_fp1}'
        print('PASS [No-FP 1] Normal fast pan -> 0 false alarms')

        # FP 2. Normal Night / Dark Scene (dark shadows + crisp bright city lights)
        canvas_night = np.full((260, 520, 3), (18, 16, 15), dtype=np.uint8)
        rng_n = np.random.default_rng(123)
        for _ in range(45):
            x = int(rng_n.integers(20, 500))
            y = int(rng_n.integers(20, 240))
            cv2.rectangle(canvas_night, (x, y), (x + 18, y + 26), (110, 175, 225), -1)
            cv2.circle(canvas_night, (x + 9, y - 5), 5, (235, 245, 255), -1, cv2.LINE_AA)
        f_night = [canvas_night[20:236, 20 + i:20 + i + 384].copy() for i in range(60)]
        ref_fp2 = _encode_and_cache(tmp, 'fp_night', f_night)
        res_fp2 = video_quality.inspect_video_quality(tmp, ref_fp2)
        assert not _has_type(res_fp2, '黑屏', '欠曝'), f'False positive on normal night scene: {res_fp2}'
        print('PASS [No-FP 2] Normal night scene -> not flagged as black/underexposed')

        # FP 3. Normal Film Fade-In / Fade-To-Black Transition / Fade-Out
        f_fade = _pan_frames(84, speed=1.5, seed=21)
        for i in range(10):
            f_fade[i] = (f_fade[i].astype(np.float32) * (i / 10.0)).astype(np.uint8)
        # Smooth dip-to-black transition around frame 38-46 (6-frame fade down, 3 black, 6-frame fade up)
        for k, i in enumerate(range(32, 38)):
            f_fade[i] = (f_fade[i].astype(np.float32) * (1.0 - (k + 1) / 6.0)).astype(np.uint8)
        for i in range(38, 41):
            f_fade[i][:] = 0
        for k, i in enumerate(range(41, 47)):
            f_fade[i] = (f_fade[i].astype(np.float32) * ((k + 1) / 6.0)).astype(np.uint8)
        for k, i in enumerate(range(74, 84)):
            f_fade[i] = (f_fade[i].astype(np.float32) * (1.0 - (k + 1) / 10.0)).astype(np.uint8)
        ref_fp3 = _encode_and_cache(tmp, 'fp_fade', f_fade)
        res_fp3 = video_quality.inspect_video_quality(tmp, ref_fp3)
        assert not _has_type(res_fp3, '黑屏', '跳变', '闪黑'), f'False positive on film fade transition: {res_fp3}'
        print('PASS [No-FP 3] Normal film fade-in/out & fade-to-black transition -> 0 false alarms')

        # FP 4. Normal Scene Cut between warm shot and cool shot (style/scene cut)
        shot_a = _pan_frames(36, speed=1.5, seed=31, warm=True)
        shot_b = _pan_frames(36, speed=1.5, seed=77, warm=False)
        ref_fp4 = _encode_and_cache(tmp, 'fp_scene_cut', shot_a + shot_b)
        res_fp4 = video_quality.inspect_video_quality(tmp, ref_fp4)
        assert not _has_type(res_fp4, '色彩', '色温', '饱和度', '跳变', '跳跃'), f'False positive on normal scene cut: {res_fp4}'
        print('PASS [No-FP 4] Normal scene cut & color grade change -> 0 false alarms')

        # FP 5. Normal Shallow Depth-of-Field (blurred bokeh background + sharp center subject)
        f_dof = _pan_frames(60, speed=1.5, seed=55)
        for i in range(len(f_dof)):
            blurred = cv2.GaussianBlur(f_dof[i], (25, 25), 9)
            # Keep sharp subject in center 40%
            blurred[55:165, 110:275] = f_dof[i][55:165, 110:275]
            f_dof[i] = blurred
        ref_fp5 = _encode_and_cache(tmp, 'fp_dof', f_dof)
        res_fp5 = video_quality.inspect_video_quality(tmp, ref_fp5)
        assert not _has_type(res_fp5, '模糊'), f'False positive on shallow DOF bokeh: {res_fp5}'
        print('PASS [No-FP 5] Normal shallow depth-of-field bokeh -> not flagged as blur')

        # FP 6. Consistent Cinematic 2.39:1 Letterboxing (entire clip has constant bars)
        f_cinema = _pan_frames(60, speed=1.5, seed=66)
        for i in range(len(f_cinema)):
            f_cinema[i][:28, :] = 0
            f_cinema[i][-28:, :] = 0
        ref_fp6 = _encode_and_cache(tmp, 'fp_cinema_bars', f_cinema)
        res_fp6 = video_quality.inspect_video_quality(tmp, ref_fp6)
        assert not _has_type(res_fp6, '黑边'), f'False positive on constant cinematic bars: {res_fp6}'
        print('PASS [No-FP 6] Constant cinematic letterboxing -> not flagged as mid-video black borders')

        # FP 7. Normal Gradual Exposure Ramp
        f_ramp = _pan_frames(60, speed=1.2, seed=88)
        for i in range(len(f_ramp)):
            gain = 0.75 + 0.45 * (i / max(1, len(f_ramp) - 1))
            f_ramp[i] = np.clip(f_ramp[i].astype(np.float32) * gain, 0, 255).astype(np.uint8)
        ref_fp7 = _encode_and_cache(tmp, 'fp_exposure_ramp', f_ramp)
        res_fp7 = video_quality.inspect_video_quality(tmp, ref_fp7)
        assert not _has_type(res_fp7, '跳变', '闪烁'), f'False positive on smooth exposure ramp: {res_fp7}'
        print('PASS [No-FP 7] Smooth exposure ramp -> 0 false alarms')

        # FP 8. Same-Color-Palette Indoor Scene Cuts (e.g. warm kitchen wide shot <-> close-up)
        warm_shot_1 = _pan_frames(30, speed=1.0, seed=101, warm=True)
        warm_shot_2 = _pan_frames(30, speed=1.0, seed=202, warm=True)
        warm_shot_3 = _pan_frames(30, speed=1.0, seed=101, warm=True)
        ref_fp8 = _encode_and_cache(tmp, 'fp_same_palette_cuts', warm_shot_1 + warm_shot_2 + warm_shot_3)
        res_fp8 = video_quality.inspect_video_quality(tmp, ref_fp8)
        assert res_fp8['status'] == 'pass', f'False positive on same-palette indoor scene cuts: {res_fp8}'
        print('PASS [No-FP 8] Same-color-palette indoor scene cuts -> 0 false alarms')

        # FP 9. Fast Foreground Hand/Object Motion over Static Background
        bg_static = _make_textured_canvas(216, 384, seed=303, warm=True)
        f_hand = []
        for i in range(60):
            frame = bg_static.copy()
            # Fast moving foreground object/hand crossing the center
            cx = 60 + int(240 * (0.5 + 0.45 * np.sin(i * 0.45)))
            cy = 108 + int(40 * np.cos(i * 0.6))
            cv2.circle(frame, (cx, cy), 34, (130, 165, 215), -1, cv2.LINE_AA)
            cv2.circle(frame, (cx, cy), 34, (60, 80, 120), 2, cv2.LINE_AA)
            f_hand.append(frame)
        ref_fp9 = _encode_and_cache(tmp, 'fp_foreground_hand', f_hand)
        res_fp9 = video_quality.inspect_video_quality(tmp, ref_fp9)
        assert not _has_type(res_fp9, '不连续', '跳跃', '抖动'), f'False positive on fast foreground hand motion: {res_fp9}'
        print('PASS [No-FP 9] Fast foreground hand/object motion -> 0 stability false alarms')

        # FP 10. Imperceptible Single-Frame (0.04s) Saturation / Brightness Blip
        f_blip = _pan_frames(60, speed=1.2, seed=404, warm=True)
        hsv_b = cv2.cvtColor(f_blip[30], cv2.COLOR_BGR2HSV).astype(np.int16)
        hsv_b[:, :, 1] = np.clip(hsv_b[:, :, 1] + 75, 0, 255)
        f_blip[30] = cv2.cvtColor(hsv_b.astype(np.uint8), cv2.COLOR_HSV2BGR)
        ref_fp10 = _encode_and_cache(tmp, 'fp_1frame_sat_blip', f_blip)
        res_fp10 = video_quality.inspect_video_quality(tmp, ref_fp10)
        assert res_fp10['status'] == 'pass', f'False positive on 0.04s 1-frame saturation blip: {res_fp10}'
        print('PASS [No-FP 10] Single-frame (0.04s) saturation blip -> 0 false alarms')

        # FP 11. Anime "On Twos" (12fps animation held 2 frames each in a 24fps MP4)
        base_12 = _pan_frames(36, speed=4.0, seed=505, warm=True)
        f_on_twos = []
        for fr in base_12:
            f_on_twos.append(fr.copy())
            f_on_twos.append(fr.copy())
        ref_fp11 = _encode_and_cache(tmp, 'fp_anime_on_twos', f_on_twos)
        res_fp11 = video_quality.inspect_video_quality(tmp, ref_fp11)
        assert not _has_type(res_fp11, '卡顿', '冻结', '重复帧'), f'False positive on anime on-twos (12fps->24fps): {res_fp11}'
        print('PASS [No-FP 11] Anime on-twos (12fps in 24fps) -> 0 stutter/freeze false alarms')

        # =====================================================================
        # PART C: Async Server Dispatch, Cache Reuse & Zero Ledger Guarantee
        # =====================================================================
        started = server.dispatch('/video-quality/start', {}, json.dumps({'video': ref_black}).encode())
        assert started['jobId']
        deadline = time.monotonic() + 15.0
        final_status = started
        while final_status['phase'] == 'running' and time.monotonic() < deadline:
            time.sleep(0.05)
            final_status = server.dispatch('/video-quality/status', {}, json.dumps({'jobId': started['jobId']}).encode())
        assert final_status['phase'] == 'done', f'Async job did not complete: {final_status}'
        assert final_status['result']['cached'] is True, 'Second run should reuse local video_quality_v1.json cache'
        assert _has_type(final_status['result'], '黑屏')

        # Verify ZERO ledger / token / cost files were ever created!
        ledger_dir = tmp / 'ledger'
        ledger_files = list(ledger_dir.glob('*')) if ledger_dir.exists() else []
        assert len(ledger_files) == 0, f'Local video quality check must NEVER create ledger/billing files: {ledger_files}'
        print('PASS [Zero-AI & Async Cache] Server /video-quality/* async flow, cache reuse & zero AI/ledger verified!')

    finally:
        server.CACHE = orig_cache
        providers.send_https = orig_send_https
        providers.call_single_model = orig_call_single
        http.client.HTTPSConnection.connect = orig_https_connect
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    main()
