"""Decode video stream zero in presentation order and index every output frame."""
from fractions import Fraction
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]


def tool(name):
    local = ROOT / '.tools' / (name + '.exe')
    if local.exists():
        return str(local)
    return shutil.which(name) or name


def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def dump(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + '.tmp')
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf8')
    temp.replace(path)


def run(name, *args, timeout=300):
    p = subprocess.run(
        [tool(name), *args],
        capture_output=True,
        timeout=timeout,
        encoding='utf-8',
        errors='replace',
    )
    if p.returncode:
        raise ValueError(name + ' 执行失败，文件可能损坏')
    return p


def parse_fps(fps_str):
    if not fps_str:
        return None
    try:
        frac = Fraction(str(fps_str))
        return round(float(frac), 6) if frac > 0 else None
    except (ValueError, ZeroDivisionError):
        return None


def decode(path, index, expected):
    started = time.perf_counter()
    options = ['-protocol_whitelist', 'file', '-f', 'mov', '-i', str(path)]
    with path.open('rb') as source:
        header = source.read(8)
    if path.stat().st_size != expected or header[4:] != b'ftyp':
        raise ValueError('文件长度或 MP4 文件头无效')
    check = run(
        'ffprobe', '-v', 'error', '-select_streams', 'v:0', '-count_frames',
        '-show_entries',
        'stream=width,height,avg_frame_rate,r_frame_rate,time_base,nb_frames,nb_read_frames,duration:format=format_name,duration,size',
        '-of', 'json', *options
    )
    meta = json.loads(check.stdout)
    fmt = meta['format']
    if check.stderr.strip() or 'mp4' not in fmt['format_name'] or int(fmt['size']) != expected or not meta.get('streams'):
        raise ValueError('FFprobe 无法验证 MP4 视频流')
    stream = meta['streams'][0]
    count = int(stream['nb_read_frames'])
    # showinfo receives decoded frames in presentation order before any output fps conversion.
    start_decode = time.perf_counter()
    proc = run(
        'ffmpeg', '-nostdin', '-hide_banner', '-nostats', '-xerror', '-err_detect', 'explode',
        '-copyts', *options, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', 'showinfo',
        '-vsync', '0', '-f', 'null', '-'
    )
    decode_seconds = time.perf_counter() - start_decode
    tb = Fraction(stream['time_base'])
    frames = []
    for line in proc.stderr.splitlines():
        if 'Parsed_showinfo' not in line:
            continue
        base = re.search(r'config in time_base:\s*(\d+/\d+)', line)
        if base and Fraction(base[1]) != tb:
            raise ValueError('解码时间基变化')
        m = re.search(r'\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:', line)
        if not m:
            continue
        number, pts = map(int, m.groups())
        if number != len(frames):
            raise ValueError('帧索引不连续')
        frames.append({
            'frame': number,
            'pts': pts,
            'seconds': float(pts * tb),
            'keyframe': 'iskey:1' in line,
        })
    if not frames or len(frames) != count:
        raise ValueError('FFprobe 与 FFmpeg 帧数不一致或缺失时间戳')
    fps_raw = stream.get('avg_frame_rate') or stream.get('r_frame_rate') or ''
    info = dict(
        width=stream['width'],
        height=stream['height'],
        fps=fps_raw,
        fpsNumeric=parse_fps(fps_raw),
        duration=float(stream.get('duration', fmt.get('duration'))),
        timeBase=str(tb),
        frames=len(frames),
        probeFrames=count,
        declaredFrames=stream.get('nb_frames'),
        firstSeconds=frames[0]['seconds'],
        decodeSeconds=round(decode_seconds, 4),
        analysisSeconds=round(time.perf_counter() - started, 4),
    )
    index.write_text(json.dumps({'stream': 'v:0', **info, 'index': frames}), encoding='utf8')
    return info
