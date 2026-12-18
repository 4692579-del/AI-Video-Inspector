"""Loopback-only local workbench service for video frame indexing, discrete frame extraction, and single-model AI rule matching."""
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import threading
import time

from annotator import annotate_question
from audio_quality import inspect_audio
from costs import summarize_ledger
from decode import ROOT, decode, digest
from extract import extract_requested_frames, get_full_frame_preview, load_frame_table
from providers import Control, Stopped, load_raw_config, public_config_view, save_config
from spatial import dispatch_spatial
from rulebook import build as rebuild_rulebook, load_rulebook
from translate import translate_up_prompt
from video_quality import InspectionCancelled, inspect_video_quality

CACHE = ROOT / '.avi-cache'
PINNED_EXT_ID = os.getenv('AVI_EXTENSION_ID', '').strip()
HOST = '127.0.0.1:4177'

decode_pool = ThreadPoolExecutor(max_workers=2)
jobs = {}
jobs_lock = threading.Lock()

active_ai = {}
ai_lock = threading.Lock()

vq_pool = ThreadPoolExecutor(max_workers=2)
vq_jobs = {}
vq_lock = threading.Lock()


class VideoQualityJob:
    def __init__(self, job_id: str, video_ref: dict):
        self.job_id = job_id
        self.video_ref = video_ref
        self.cancel_event = threading.Event()
        self.created = time.monotonic()
        self.lock = threading.Lock()
        self.state = {
            'jobId': job_id,
            'phase': 'running',
            'progress': 0,
            'stage': '准备本地画面质量检测…',
        }

    def snapshot(self) -> dict:
        with self.lock:
            return dict(self.state)

    def _on_progress(self, pct: int, stage: str):
        with self.lock:
            if self.state['phase'] == 'running':
                self.state['progress'] = int(pct)
                self.state['stage'] = str(stage)

    def run(self):
        try:
            result = inspect_video_quality(
                CACHE,
                self.video_ref,
                progress_cb=self._on_progress,
                cancel_event=self.cancel_event,
            )
            with self.lock:
                self.state = {
                    'jobId': self.job_id,
                    'phase': 'done',
                    'progress': 100,
                    'stage': '检测完成',
                    'result': result,
                }
        except InspectionCancelled:
            with self.lock:
                self.state = {
                    'jobId': self.job_id,
                    'phase': 'cancelled',
                    'progress': 0,
                    'stage': '已停止检测',
                }
        except Exception as ex:
            with self.lock:
                self.state = {
                    'jobId': self.job_id,
                    'phase': 'error',
                    'progress': 0,
                    'error': str(ex) if isinstance(ex, ValueError) else f'本地画面质量检测异常 ({type(ex).__name__})',
                }

    def stop(self):
        self.cancel_event.set()


def valid_origin(origin: str | None) -> bool:
    if not origin:
        return False
    if PINNED_EXT_ID:
        return origin == 'chrome-extension://' + PINNED_EXT_ID
    return bool(re.fullmatch(r'chrome-extension://[a-p]{32}', origin))


class VideoIndexJob:
    def __init__(self, folder: Path, size: int):
        self.folder = folder
        folder.mkdir(parents=True, exist_ok=True)
        self.size = size
        self.part = folder / 'upload.part'
        self.movie = folder / 'video.mp4'
        self.index = folder / 'frames.json'
        self.meta = folder / 'result.json'
        self.offset = 0
        self.hash = hashlib.sha256()
        self.created = time.monotonic()
        self.state = {'phase': 'upload'}

    def begin(self):
        if self.meta.is_file() and self.movie.is_file() and self.index.is_file():
            try:
                data = json.loads(self.meta.read_text(encoding='utf8'))
                if (self.movie.stat().st_size == self.size
                        and digest(self.movie) == data.get('sha256')
                        and digest(self.index) == data.get('indexHash')):
                    idx_raw = json.loads(self.index.read_text(encoding='utf8'))
                    frames = idx_raw.get('index') or []
                    first_sec = float(frames[0]['seconds']) if frames else 0.0
                    timestamps = [round(max(0.0, float(f['seconds']) - first_sec), 6) for f in frames]
                    self.state = {**data, 'phase': 'done', 'cached': True, 'timestamps': timestamps}
                    return self.state
            except (OSError, ValueError, KeyError):
                pass
        self.part.write_bytes(b'')
        return self.state

    def append(self, offset: int, data: bytes, checksum: str):
        if self.state['phase'] != 'upload' or offset != self.offset or offset + len(data) > self.size:
            raise ValueError('视频数据段位置错误')
        if hashlib.sha256(data).hexdigest() != checksum:
            raise ValueError('视频分段 SHA-256 校验不一致')
        with self.part.open('ab') as f:
            f.write(data)
        self.hash.update(data)
        self.offset += len(data)
        if self.offset == self.size:
            self.state = {'phase': 'decode'}
            decode_pool.submit(self.finish)
        return self.state

    def finish(self):
        try:
            sha = digest(self.part)
            if self.hash.hexdigest() != sha:
                raise ValueError('落盘文件 SHA-256 校验不一致')
            tmp = self.folder / 'frames.tmp'
            info = decode(self.part, tmp, self.size)
            self.part.replace(self.movie)
            tmp.replace(self.index)
            data = dict(
                phase='done',
                size=self.size,
                sha256=sha,
                indexHash=digest(self.index),
                cached=False,
                **info,
            )
            manifest = self.folder / 'result.tmp'
            manifest.write_text(json.dumps(data, ensure_ascii=False), encoding='utf8')
            manifest.replace(self.meta)
            idx_raw = json.loads(self.index.read_text(encoding='utf8'))
            frames = idx_raw.get('index') or []
            first_sec = float(frames[0]['seconds']) if frames else 0.0
            timestamps = [round(max(0.0, float(f['seconds']) - first_sec), 6) for f in frames]
            self.state = {**data, 'timestamps': timestamps}
        except Exception as ex:
            self.state = {
                'phase': 'error',
                'error': str(ex) if isinstance(ex, ValueError) else '本机视频解码失败，请检查 FFmpeg 与磁盘空间',
            }


def dispatch(action: str, headers, data: bytes):
    if action == '/spatial/config/get':
        return public_config_view(spatial=True)
    if action == '/spatial/config/save':
        return save_config(json.loads(data), spatial=True)
    if action.startswith('/spatial/'):
        return dispatch_spatial(CACHE, action, json.loads(data or b'{}'))

    if action == '/ping':
        return {'ok': True, 'service': 'avi-workbench'}

    # Video upload & FFmpeg PTS indexing endpoints
    if action == '/begin':
        req = json.loads(data)
        size, role, key = int(req['size']), req['role'], req['key']
        if role not in ('reference', 'generated', 'unknown') or not re.fullmatch(r'[0-9a-f]{64}', key) or not 0 < size <= 2**33:
            raise ValueError('视频同步参数无效')
        folder = CACHE / role / key
        with jobs_lock:
            for uid, old in list(jobs.items()):
                if old.state['phase'] == 'decode':
                    if old.folder == folder:
                        return {'id': uid, **old.state}
                elif old.folder == folder or time.monotonic() - old.created > 3600:
                    del jobs[uid]
            job = VideoIndexJob(folder, size)
            state = job.begin()
            uid = secrets.token_hex(16)
            if state['phase'] in ('upload', 'decode'):
                jobs[uid] = job
            return {'id': uid, **state}

    if action == '/chunk':
        with jobs_lock:
            job = jobs.get(headers.get('X-Job', ''))
            if not job:
                raise ValueError('同步任务不存在或已过期')
            return job.append(int(headers['X-Offset']), data, headers['X-SHA256'])

    if action == '/status':
        with jobs_lock:
            job = jobs.get(headers.get('X-Job', ''))
            if not job:
                raise ValueError('同步任务不存在或已过期')
            return job.state

    # Discrete frame extraction & timestamp endpoints
    if action == '/frames/meta':
        req = json.loads(data)
        table = load_frame_table(CACHE, req['role'], req['key'])
        return {k: v for k, v in table.items() if k != 'frames'}

    if action == '/frames/extract':
        req = json.loads(data)
        return extract_requested_frames(
            CACHE,
            req.get('role', 'generated'),
            req['key'],
            req.get('frames', []),
            int(req.get('frameOffset', 0)),
        )

    if action == '/frames/full':
        req = json.loads(data)
        return get_full_frame_preview(
            CACHE,
            req.get('role', 'generated'),
            req['key'],
            int(req['frame']),
            int(req.get('frameOffset', 0)),
        )

    # Independent local basic audio quality inspection endpoint
    if action == '/audio/check':
        req = json.loads(data) if data else {}
        return inspect_audio(CACHE, req.get('video'))

    # Independent local CV video visual quality inspection endpoints (zero AI API calls)
    if action == '/video-quality/start':
        req = json.loads(data) if data else {}
        video_ref = req.get('video')
        if not isinstance(video_ref, dict) or not video_ref.get('key'):
            raise ValueError('未提供有效的本地视频标识')
        job_id = str(req.get('jobId') or ('vq_' + secrets.token_hex(8)))
        job = VideoQualityJob(job_id, video_ref)
        with vq_lock:
            now = time.monotonic()
            for old_id, old_job in list(vq_jobs.items()):
                if now - old_job.created > 1800:
                    del vq_jobs[old_id]
            vq_jobs[job_id] = job
        vq_pool.submit(job.run)
        return job.snapshot()

    if action == '/video-quality/status':
        req = json.loads(data) if data else {}
        job_id = str(req.get('jobId') or '').strip()
        with vq_lock:
            job = vq_jobs.get(job_id)
        if not job:
            raise ValueError('本地画面检测任务不存在或已过期')
        return job.snapshot()

    if action == '/video-quality/stop':
        req = json.loads(data) if data else {}
        job_id = str(req.get('jobId') or '').strip()
        stopped_ids = []
        with vq_lock:
            if job_id:
                job = vq_jobs.get(job_id)
                if job:
                    job.stop()
                    stopped_ids.append(job_id)
            else:
                for jid, job in list(vq_jobs.items()):
                    job.stop()
                    stopped_ids.append(jid)
        return {'stopped': True, 'stoppedIds': stopped_ids}

    # Single-model AI generation & instant cancellation endpoints
    if action == '/ai/generate':
        req = json.loads(data)
        req_id = str(req.get('requestId') or secrets.token_hex(8))
        req['requestId'] = req_id
        ctrl = Control()
        with ai_lock:
            old = active_ai.get(req_id)
            if old:
                old.stop()
            active_ai[req_id] = ctrl
        try:
            return annotate_question(CACHE, req, control=ctrl)
        except Stopped:
            return {'cancelled': True, 'requestId': req_id, 'phase': 'stopped'}
        finally:
            with ai_lock:
                if active_ai.get(req_id) is ctrl:
                    del active_ai[req_id]

    if action == '/ai/stop':
        req = json.loads(data) if data else {}
        req_id = str(req.get('requestId') or '').strip()
        stopped_ids = []
        with ai_lock:
            if req_id:
                ctrl = active_ai.get(req_id)
                if ctrl:
                    ctrl.stop()
                    stopped_ids.append(req_id)
            else:
                for rid, ctrl in list(active_ai.items()):
                    ctrl.stop()
                    stopped_ids.append(rid)
        return {'stopped': True, 'stoppedIds': stopped_ids}

    if action == '/ai/translate':
        return translate_up_prompt(json.loads(data) if data else {})

    # Settings: Model config, Structured Rules, Token & Cost Ledger
    if action == '/config/get':
        return public_config_view()

    if action == '/config/save':
        return save_config(json.loads(data))

    if action == '/rules/get':
        book = load_rulebook()
        return {
            'title': book.get('title', 'R2V RFT数据标注规则V4-对外文档'),
            'version': book['version'],
            'count': len(book['categories']),
            'categories': book['categories'],
        }

    if action == '/rules/rebuild':
        book = rebuild_rulebook()
        return {
            'title': book.get('title', 'R2V RFT数据标注规则V4-对外文档'),
            'version': book['version'],
            'count': len(book['categories']),
            'categories': book['categories'],
        }

    if action == '/stats/get':
        req = json.loads(data) if data else {}
        date_filter = str(req.get('date') or '').strip() or None if isinstance(req, dict) else None
        project = req.get('project', 'quality')
        cfg = load_raw_config(spatial=project == 'spatial')
        stats = summarize_ledger(CACHE / 'ledger', cfg, date_filter=date_filter, project=project)
        return dict(stats, project=project)

    raise ValueError('未知请求路径: ' + action)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if (self.headers.get('Host') != HOST
                or not valid_origin(self.headers.get('Origin'))
                or self.headers.get('X-AVI') != '1'):
            return self.send_error(403)
        try:
            n = int(self.headers.get('Content-Length', 0))
            limit = 2 * 1048576 if self.path == '/chunk' else 1048576
            if not 0 <= n <= limit:
                raise ValueError('请求体超过限制')
            data = self.rfile.read(n)
            if len(data) != n:
                raise ValueError('请求数据被截断')
            answer = dispatch(self.path, self.headers, data)
        except Exception as ex:
            answer = {
                'phase': 'error',
                'error': str(ex) if isinstance(ex, ValueError) else f'本地服务异常 ({type(ex).__name__})',
            }
        body = json.dumps(answer, ensure_ascii=False).encode('utf8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class ExclusiveThreadingHTTPServer(ThreadingHTTPServer):
    # On Windows, SO_REUSEADDR lets a second server bind the same port silently
    # while traffic still routes to an older zombie process.
    allow_reuse_address = False


if __name__ == '__main__':
    try:
        srv = ExclusiveThreadingHTTPServer(('127.0.0.1', 4177), Handler)
    except OSError as ex:
        raise SystemExit(
            f'端口 127.0.0.1:4177 已被旧的后端进程占用（{ex}），请先关闭之前的后端窗口再启动。'
        )
    print('AI 辅助人工标注工作台本地服务已启动: http://127.0.0.1:4177 （保持窗口运行，按 Ctrl+C 退出）', flush=True)
    srv.serve_forever()
