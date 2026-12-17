"""Discrete frame extraction and PTS timestamp lookup from verified local video cache."""
import base64
from io import BytesIO
import json
from pathlib import Path
import re
import secrets

from PIL import Image, ImageOps
from decode import run, parse_fps

ROLES = ('generated', 'reference', 'unknown')


def validate_video_ref(cache: Path, role: str, key: str) -> Path:
    if role not in ROLES or not isinstance(key, str) or not re.fullmatch(r'[0-9a-f]{64}', key):
        raise ValueError('视频缓存标识无效')
    folder = cache / role / key
    movie = folder / 'video.mp4'
    index = folder / 'frames.json'
    meta = folder / 'result.json'
    if not (movie.is_file() and index.is_file() and meta.is_file()):
        raise ValueError('视频帧索引尚未就绪，请等待视频同步完成')
    return folder


def load_frame_table(cache: Path, role: str, key: str) -> dict:
    folder = validate_video_ref(cache, role, key)
    raw = json.loads((folder / 'frames.json').read_text(encoding='utf8'))
    frames = raw.get('index') or []
    if not frames:
        raise ValueError('视频帧索引为空')
    first_pts_sec = float(frames[0]['seconds'])
    timestamps = [round(max(0.0, float(f['seconds']) - first_pts_sec), 6) for f in frames]
    fps_str = raw.get('fps') or ''
    return {
        'role': role,
        'key': key,
        'width': raw['width'],
        'height': raw['height'],
        'fps': fps_str,
        'fpsNumeric': raw.get('fpsNumeric') or parse_fps(fps_str),
        'duration': float(raw['duration']),
        'timeBase': raw['timeBase'],
        'totalFrames': len(frames),
        'firstSeconds': first_pts_sec,
        'timestamps': timestamps,
        'frames': frames,
    }


def _make_thumbnail_data_url(png_path: Path, size=(240, 150)) -> str:
    with Image.open(png_path) as src:
        im = ImageOps.exif_transpose(src).convert('RGB')
        im.thumbnail(size)
        buf = BytesIO()
        im.save(buf, 'JPEG', quality=82)
    return 'data:image/jpeg;base64,' + base64.b64encode(buf.getvalue()).decode()


def _make_full_data_url(png_path: Path, max_edge=1600) -> tuple[str, int, int]:
    with Image.open(png_path) as src:
        im = ImageOps.exif_transpose(src).convert('RGB')
        w, h = im.size
        if max(w, h) > max_edge:
            im.thumbnail((max_edge, max_edge))
        buf = BytesIO()
        im.save(buf, 'JPEG', quality=90)
    return 'data:image/jpeg;base64,' + base64.b64encode(buf.getvalue()).decode(), w, h


def ensure_discrete_frames(cache: Path, role: str, key: str, decoded_frames: list[int]) -> tuple[dict, dict[int, Path]]:
    """Extract ONLY the exact requested 0-based decoded frame indices. Never extract ranges or neighbors."""
    table = load_frame_table(cache, role, key)
    total = table['totalFrames']
    folder = cache / role / key
    movie = folder / 'video.mp4'
    out_dir = folder / 'extracted'
    out_dir.mkdir(parents=True, exist_ok=True)

    unique_sorted = sorted({int(f) for f in decoded_frames if 0 <= int(f) < total})
    missing = [f for f in unique_sorted if not (out_dir / f'{f}.png').is_file()]
    if missing:
        token = secrets.token_hex(6)
        select_expr = 'select=' + '+'.join(f'eq(n\\,{f})' for f in missing)
        pattern = out_dir / f'pick-{token}-%05d.png'
        try:
            run(
                'ffmpeg', '-v', 'error', '-nostdin', '-protocol_whitelist', 'file',
                '-noautorotate', '-i', str(movie), '-map', '0:v:0', '-an', '-sn', '-dn',
                '-vf', select_expr, '-vsync', '0', '-frames:v', str(len(missing)),
                '-start_number', '0', str(pattern)
            )
            for idx, frame_no in enumerate(missing):
                picked = out_dir / f'pick-{token}-{idx:05d}.png'
                if not picked.is_file():
                    raise ValueError(f'未能提取第 {frame_no} 帧')
                picked.replace(out_dir / f'{frame_no}.png')
        finally:
            for leftover in out_dir.glob(f'pick-{token}-*.png'):
                leftover.unlink(missing_ok=True)

    paths = {f: out_dir / f'{f}.png' for f in unique_sorted}
    return table, paths


def extract_requested_frames(cache: Path, role: str, key: str, requested_frames: list, frame_offset: int = 0) -> dict:
    """
    Validate, deduplicate, and extract ONLY user-specified independent frame numbers.
    frame_offset: 0 when webpage frame index is 0-based, 1 when calibrated as 1-based.
    """
    if not isinstance(requested_frames, list):
        raise ValueError('佐证帧参数必须是帧编号数组')
    if frame_offset not in (0, 1):
        raise ValueError('帧起始偏移仅支持 0 或 1')
    table = load_frame_table(cache, role, key)
    total = table['totalFrames']
    min_valid = frame_offset
    max_valid = total - 1 + frame_offset

    seen = set()
    valid_pairs = []
    invalid = []
    for raw in requested_frames:
        if isinstance(raw, bool) or not isinstance(raw, int):
            invalid.append({'frame': raw, 'reason': '帧编号必须为整数'})
            continue
        if raw in seen:
            continue
        seen.add(raw)
        decoded_idx = raw - frame_offset
        if not (0 <= decoded_idx < total):
            invalid.append({
                'frame': raw,
                'reason': f'超出有效帧范围 ({min_valid}–{max_valid}，共 {total} 帧)',
            })
            continue
        valid_pairs.append((raw, decoded_idx))

    valid_pairs.sort(key=lambda pair: pair[1])
    _, paths = ensure_discrete_frames(cache, role, key, [d for _, d in valid_pairs])

    items = []
    for user_frame, decoded_idx in valid_pairs:
        f_meta = table['frames'][decoded_idx]
        rel_sec = table['timestamps'][decoded_idx]
        items.append({
            'frame': user_frame,
            'decodedFrame': decoded_idx,
            'pts': f_meta['pts'],
            'seconds': rel_sec,
            'thumb': _make_thumbnail_data_url(paths[decoded_idx]),
        })

    return {
        'video': {
            'role': role,
            'key': key,
            'width': table['width'],
            'height': table['height'],
            'fps': table['fps'],
            'fpsNumeric': table['fpsNumeric'],
            'duration': table['duration'],
            'totalFrames': total,
            'frameOffset': frame_offset,
        },
        'frames': items,
        'invalid': invalid,
    }


def get_full_frame_preview(cache: Path, role: str, key: str, user_frame: int, frame_offset: int = 0) -> dict:
    if isinstance(user_frame, bool) or not isinstance(user_frame, int):
        raise ValueError('帧编号无效')
    table = load_frame_table(cache, role, key)
    decoded_idx = user_frame - frame_offset
    if not (0 <= decoded_idx < table['totalFrames']):
        raise ValueError('帧编号超出视频范围')
    _, paths = ensure_discrete_frames(cache, role, key, [decoded_idx])
    data_url, w, h = _make_full_data_url(paths[decoded_idx])
    return {
        'frame': user_frame,
        'decodedFrame': decoded_idx,
        'seconds': table['timestamps'][decoded_idx],
        'pts': table['frames'][decoded_idx]['pts'],
        'width': w,
        'height': h,
        'fps': table['fps'],
        'image': data_url,
    }
