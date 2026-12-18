import { mp4Header } from './range'
import type { AudioInspectionResult, SyncedVideoMeta, VideoQualityInspectionResult, VideoRole } from './protocol'

const LOCAL_API = 'http://127.0.0.1:4177'
const CHUNK_SIZE = 1024 * 1024

export class ApiError extends Error {}
export class LocalConnectionError extends ApiError {}

async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
}

export async function backendPost<T = any>(
  path: string,
  body: BodyInit | object = {},
  headers: Record<string, string> = {},
  signal?: AbortSignal,
  timeoutMs = 20000,
): Promise<T> {
  const payload: BodyInit =
    typeof body === 'string' || body instanceof ArrayBuffer || body instanceof Blob || ArrayBuffer.isView(body)
      ? (body as BodyInit)
      : JSON.stringify(body)

  const combinedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  let res: Response
  try {
    res = await fetch(LOCAL_API + path, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      body: payload,
      headers: { 'X-AVI': '1', ...headers },
      signal: combinedSignal,
    })
  } catch (err) {
    if (signal?.aborted) throw new ApiError('已停止生成')
    if (combinedSignal.aborted || (err instanceof DOMException && err.name === 'TimeoutError')) {
      throw new ApiError('模型响应超时，请稍后重试或切换其他模型')
    }
    throw new LocalConnectionError('无法连接本地服务 (127.0.0.1:4177)，请确认已启动 python -B backend/server.py')
  }
  if (!res.ok) {
    throw new ApiError('本地服务响应异常 (HTTP ' + res.status + ')')
  }
  const data = await res.json()
  if (data?.error) {
    throw new ApiError(String(data.error))
  }
  return data as T
}

async function fetchRangeSegment(src: string, start: number, end: number) {
  const res = await fetch(src, {
    credentials: 'omit',
    redirect: 'follow',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(25000),
    headers: { Range: `bytes=${start}-${end}` },
  }).catch(() => {
    throw new ApiError('视频资源请求失败或超时')
  })

  if (res.status === 200 && start === 0) {
    // Server ignored Range header and returned full body (common on simple local dev servers)
    const full = await res.arrayBuffer()
    return { mode: 'full' as const, data: full, tag: res.headers.get('ETag') || '', size: full.byteLength }
  }

  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(res.headers.get('Content-Range') ?? '')
  const size = Number(range?.[3])
  const tag = res.headers.get('ETag') || ''
  if (
    res.status !== 206 ||
    !range ||
    Number(range[1]) !== start ||
    Number(range[2]) !== end ||
    !Number.isSafeInteger(size) ||
    size <= end
  ) {
    await res.body?.cancel()
    throw new ApiError(`视频分段读取失败 (HTTP ${res.status})`)
  }
  const data = await res.arrayBuffer()
  if (data.byteLength !== end - start + 1) {
    throw new ApiError('视频分段字节长度不匹配')
  }
  return { mode: 'range' as const, data, tag, size }
}

export function toBackendRole(role: VideoRole): 'generated' | 'reference' | 'unknown' {
  if (role === '参考视频') return 'reference'
  if (role === '生成视频') return 'generated'
  return 'unknown'
}

const inflightVideos = new Map<string, Promise<SyncedVideoMeta>>()

export function syncVideoToBackend(
  src: string,
  role: VideoRole,
  onStage?: (text: string, percent?: number) => void,
  binding = '',
): Promise<SyncedVideoMeta> {
  const bRole = toBackendRole(role)
  const dedupKey = JSON.stringify([bRole, src, binding])
  const existing = inflightVideos.get(dedupKey)
  if (existing) return existing

  const task = (async (): Promise<SyncedVideoMeta> => {
    let parsed: URL
    try {
      parsed = new URL(src)
    } catch {
      throw new ApiError('视频地址无效或尚未加载')
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ApiError('仅支持 HTTP/HTTPS 视频源提取帧')
    }

    onStage?.('校验视频头…', 5)
    const firstEnd = 1023
    const first = await fetchRangeSegment(src, 0, firstEnd)
    if (first.size < 16 || !mp4Header(new Uint8Array(first.data.slice(0, Math.min(1024, first.data.byteLength))))) {
      throw new ApiError('当前视频不是标准 MP4 格式（无法通过 ftyp 校验）')
    }

    const identitySeed = first.tag && !first.tag.startsWith('W/')
      ? [parsed.origin, parsed.pathname, first.tag, first.size]
      : [parsed.origin, parsed.pathname, first.size, await sha256Hex(first.data.slice(0, Math.min(1024, first.data.byteLength)))]
    // Spatial sources can differ solely by query, even with identical MP4 headers.
    const seed = await sha256Hex(new TextEncoder().encode(JSON.stringify(identitySeed)).buffer)
    const key = binding ? await sha256Hex(new TextEncoder().encode(binding + ':' + seed).buffer) : seed

    let state = await backendPost<any>('/begin', { key, size: first.size, role: bRole })
    const jobId = state.id

    if (state.phase === 'upload') {
      if (first.mode === 'full') {
        let offset = 0
        while (offset < first.size) {
          const slice = first.data.slice(offset, Math.min(first.size, offset + CHUNK_SIZE))
          const uploadPct = Math.floor((offset / first.size) * 100)
          onStage?.(`同步视频 ${uploadPct}%…`, Math.round(8 + (offset / first.size) * 77))
          state = await backendPost(
            '/chunk',
            slice,
            {
              'X-Job': jobId,
              'X-Offset': String(offset),
              'X-SHA256': await sha256Hex(slice),
            },
            undefined,
            30000,
          )
          offset += slice.byteLength
        }
      } else {
        let received = 0
        let part: Awaited<ReturnType<typeof fetchRangeSegment>> = first
        while (received < first.size) {
          if (received > 0) {
            const end = Math.min(first.size, received + CHUNK_SIZE) - 1
            part = await fetchRangeSegment(src, received, end)
            if (first.tag && part.tag !== first.tag) {
              throw new ApiError('远端视频对象发生变化，请重试')
            }
          }
          const uploadPct = Math.floor((received / first.size) * 100)
          onStage?.(`同步视频 ${uploadPct}%…`, Math.round(8 + (received / first.size) * 77))
          state = await backendPost(
            '/chunk',
            part.data,
            {
              'X-Job': jobId,
              'X-Offset': String(received),
              'X-SHA256': await sha256Hex(part.data),
            },
            undefined,
            30000,
          )
          received += part.data.byteLength
        }
      }
    }

    onStage?.('建立精确帧时间索引…', 92)
    while (state.phase === 'decode') {
      await new Promise(r => setTimeout(r, 250))
      state = await backendPost('/status', '', { 'X-Job': jobId })
    }

    if (state.phase !== 'done' || state.frames !== state.probeFrames) {
      throw new ApiError(state.error || '视频帧索引校验未通过')
    }

    let timestamps: number[] = state.timestamps
    if (!Array.isArray(timestamps) || timestamps.length !== state.frames) {
      const meta = await backendPost<any>('/frames/meta', { role: bRole, key })
      timestamps = meta.timestamps
    }

    return {
      role: bRole,
      key,
      width: state.width,
      height: state.height,
      fps: state.fps,
      fpsNumeric: state.fpsNumeric ?? null,
      duration: state.duration,
      totalFrames: state.frames,
      timestamps,
        ...(binding ? { seed } : {}),
      cached: Boolean(state.cached),
    }
  })()

  inflightVideos.set(dedupKey, task)
  return task.finally(() => inflightVideos.delete(dedupKey))
}

export function extractFramesApi(
  role: 'generated' | 'reference' | 'unknown',
  key: string,
  frames: number[],
  frameOffset: number,
) {
  return backendPost<{
    video: { key: string; totalFrames: number; fps: string; fpsNumeric: number | null; duration: number; frameOffset: number }
    frames: { frame: number; decodedFrame: number; pts: number; seconds: number; thumb: string }[]
    invalid: { frame: number; reason: string }[]
  }>('/frames/extract', { role, key, frames, frameOffset }, {}, undefined, 45000)
}

export function fetchFullFrameApi(
  role: 'generated' | 'reference' | 'unknown',
  key: string,
  frame: number,
  frameOffset: number,
) {
  return backendPost<{
    frame: number
    decodedFrame: number
    seconds: number
    pts: number
    width: number
    height: number
    fps: string
    image: string
  }>('/frames/full', { role, key, frame, frameOffset }, {}, undefined, 30000)
}

export function checkAudioApi(
  video: { role: 'generated'; key: string } | null,
  signal?: AbortSignal,
) {
  return backendPost<Omit<AudioInspectionResult, 'source'>>('/audio/check', { video }, {}, signal, 45000)
}

export interface VideoQualityJobStatus {
  jobId: string
  phase: 'running' | 'done' | 'error' | 'cancelled'
  progress: number
  stage?: string
  error?: string
  result?: Omit<VideoQualityInspectionResult, 'source'>
}

export function startVideoQualityApi(
  video: { role: 'generated' | 'reference' | 'unknown'; key: string },
  jobId?: string,
  signal?: AbortSignal,
) {
  return backendPost<VideoQualityJobStatus>('/video-quality/start', { video, jobId }, {}, signal, 20000)
}

export function getVideoQualityStatusApi(jobId: string, signal?: AbortSignal) {
  return backendPost<VideoQualityJobStatus>('/video-quality/status', { jobId }, {}, signal, 15000)
}

export function stopVideoQualityApi(jobId: string) {
  return backendPost<{ stopped: boolean }>('/video-quality/stop', { jobId }, {}, undefined, 8000)
}

export function generateAnnotationApi(
  payload: object,
  signal: AbortSignal,
  timeoutSec = 120,
  maxRetries = 1,
) {
  const attempts = Math.max(1, Math.min(3, Math.floor(maxRetries) + 1))
  return backendPost<any>('/ai/generate', payload, {}, signal, (timeoutSec * attempts + 15) * 1000)
}

export function translateUpPromptApi(text: string, signal?: AbortSignal) {
  return backendPost<{ translation: string; model: string }>('/ai/translate', { text }, {}, signal, 35000)
}

export function stopGenerationApi(requestId: string) {
  return backendPost<{ stopped: boolean }>('/ai/stop', { requestId }, {}, undefined, 8000)
}

export const getConfigApi = () => backendPost<any>('/config/get')
export const saveConfigApi = (update: object) => backendPost<any>('/config/save', update)
export const getRulesApi = () => backendPost<any>('/rules/get')
export const rebuildRulesApi = () => backendPost<any>('/rules/rebuild', {}, {}, undefined, 45000)
export const getStatsApi = async (project: 'quality' | 'spatial', date?: string) => {
  const stats = await backendPost<any>('/stats/get', { project, date })
  if (stats.project !== project) throw Error('请重启新版后端，以分开统计两个板块的费用')
  return stats
}

export const saveSpatialConfig = (update: object) => backendPost<any>('/spatial/config/save', update)

let migration: Promise<any> | undefined
export function getSpatialConfig(): Promise<any> {
  if (migration) return migration
  migration = (async () => {
    const key = 'avi_pe_rm:policy:v1'
    const [cfg, saved] = await Promise.all([backendPost<any>('/spatial/config/get'), chrome.storage.local.get(key)])
    const old = saved[key]
    if (!old) return cfg
    const thinkingLevels = Object.fromEntries(Object.entries(old.levels || {}).filter(([id,level]) =>
      cfg.models[id]?.thinkingLevels.includes(level)))
    const migrated = await saveSpatialConfig({
      migrateLegacy: true,
      activeModel: cfg.models[old.model] ? old.model : cfg.activeModel,
      timeout: old.timeout, maxRetries: old.maxRetries, thinkingLevels,
    })
    await chrome.storage.local.remove(key)
    return migrated
  })().finally(() => { migration = undefined })
  return migration
}
export const pingBackend = () => backendPost<{ ok: boolean }>('/ping', {}, {}, undefined, 4000)
