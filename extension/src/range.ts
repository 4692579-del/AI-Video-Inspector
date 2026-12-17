export interface Probe {
  status?: number
  type?: string
  range?: string
  length?: string
  bytes: number
  mp4?: boolean
  error?: string
}

// Validate the initial FileTypeBox, not the rest of the movie.
export function mp4Header(data: Uint8Array) {
  if (data.length < 16) return false
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const size = view.getUint32(0)
  if (view.getUint32(4) !== 0x66747970 || size < 16 || size > data.length || size % 4) return false
  const brands = new Set(['isom','mp41','mp42','avc1','M4V ','dash','cmfc','cmfs','hvc1','hev1'])
  for (let i = 8; i < size; i += 4) {
    if (i === 12) continue // minor version
    const brand = String.fromCharCode(...data.subarray(i, i + 4))
    if (brands.has(brand) || /^iso[2-9]$/.test(brand)) return true
  }
  return false
}

export async function probe(url: string): Promise<Probe> {
  const info: Probe = { bytes: 0 }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-1023' }, credentials: 'omit', redirect: 'manual',
      cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal
    })
    if (res.type === 'opaqueredirect') return { ...info, error: '发生重定向，已停止' }
    info.status = res.status
    const type = res.headers.get('Content-Type')?.split(';')[0].trim()
    info.type = type && /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : '未知'
    const range = res.headers.get('Content-Range')
    const match = /^bytes 0-1023\/(\d+)$/i.exec(range ?? '')
    info.range = range && /^bytes (?:\d+-\d+|\*)\/(?:\d+|\*)$/i.test(range) ? range : '缺失或无效'
    const length = res.headers.get('Content-Length')
    info.length = length ?? '未提供'
    if (res.status !== 206) {
      info.error = res.status === 200 ? '服务器忽略了 Range，已停止' :
        res.status === 403 ? '访问被拒绝' : '预期 HTTP 206'
    } else if (!match || Number(match[1]) < 1024) info.error = 'Content-Range 不匹配'
    else if (length !== null && Number(length) !== 1024) info.error = 'Content-Length 不匹配'
    else if (!res.body) info.error = '响应体为空'
    if (info.error || !res.body) return info

    const reader = res.body.getReader()
    const data = new Uint8Array(1024)
    while (info.bytes < data.length) {
      const { value, done } = await reader.read()
      if (done) break
      if (info.bytes + value.length > data.length) return { ...info, error: '响应超过 1024 字节' }
      data.set(value, info.bytes)
      info.bytes += value.length
    }
    if (info.bytes !== 1024) info.error = '响应不足 1024 字节'
    else {
      info.mp4 = mp4Header(data)
      if (!info.mp4) info.error = '未识别到 MP4 ftyp 文件头'
      else if (!/^(video\/mp4|application\/(mp4|octet-stream))$/i.test(info.type)) info.error = '媒体类型异常'
    }
  } catch {
    info.error = controller.signal.aborted ? '读取超时' : '网络请求失败，浏览器未提供 HTTP 状态'
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  return info
}
