import { simpleHash } from '../context'
import type { PageSnapshot, PageVideo } from '../protocol'

// Use only labels from a single-player container. Never assign A/B by DOM position.
export function spatialLabel(video: HTMLVideoElement): string {
  const found = new Set<string>()
  function inspect(raw: string | null) {
    if (!raw || raw.length > 48) return
    const s = raw.replace(/[\s:：]/g, '')
    if (/^(?:参考(?:视频|素材|资料|内容|片)|原片|reference(?:video)?)(?:[-_#]?[a-z0-9]+|[（(]\d+[）)])?$/i.test(s)) found.add('ref')
    const match = s.match(/^(?:(?:AI)?生成)?(?:视频|video|成片)[-_]?([a-z]|\d{1,4})$/i)
    if (match) found.add(match[1].toUpperCase())
  }
  for (let p: Element | null = video; p && !p.matches('body,html'); p = p.parentElement) {
    if (p !== video && p.querySelectorAll('video').length !== 1) break
    inspect(p.getAttribute('aria-label'))
    inspect(p.getAttribute('title'))
    for (const id of p.getAttribute('aria-labelledby')?.split(/\s+/) || []) {
      inspect((p.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? null)
    }
    for (const child of p.childNodes) {
      if (child.nodeType === 3) inspect(child.textContent)
      else if (!child.contains(video) && !(child as Element).matches?.('input,textarea,button')) inspect(child.textContent)
    }
  }
  return found.has('ref') ? 'ref' : found.size === 1 ? [...found][0] : ''
}

export interface Player extends PageVideo { spatialLabel?: string }
export interface Candidate { source: string; id: string; page: Player }
export interface Scene { key: string; candidates: Candidate[]; references: number }

function identity(src: string) {
  const url = new URL(src)
  // Ignore expiring signatures, retain content-selecting query parameters.
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:expires|signature|OSSAccessKeyId|x-(?:oss|amz)-(?:signature|credential|algorithm|date|expires|signedheaders|security-token)|auth_key)$/i.test(key)) url.searchParams.delete(key)
  }
  url.searchParams.sort()
  return simpleHash(url.href)
}

export function discover(snap: PageSnapshot): Scene {
  if (snap.status !== 'READY' || !snap.questionKey) throw Error('请打开标注题目页')
  const candidates: Candidate[] = []
  let references = 0
  for (const page of (snap.videos || []) as Player[]) {
    const label = page.spatialLabel ?? page.label.replace(/^(?:生成)?视频\s*/,'').toUpperCase()
    if (page.role === '参考视频' || label === 'ref' || /^参考/.test(page.label)) { references++; continue }
    if (!page.src) throw Error('视频源尚未加载，请等待或刷新题目')
    const source = identity(page.src)
    if (candidates.some(c => c.source === source)) throw Error('多个播放器来源无法区分，请核对页面后重试')
    candidates.push({ page, source, id: /^[A-Z]$|^\d{1,4}$/.test(label) ? label : '' })
  }
  if (!candidates.length) throw Error('未识别到待评视频，请打开题目后刷新')
  const ctx = snap.context
  const question = ctx?.dataId ? [ctx.questionUrl?.split(/[?#]/)[0], ctx.projectId, ctx.taskId, ctx.batchId, ctx.subTaskId, ctx.dataId]
    : ctx?.questionUrl ? [ctx.questionUrl, ctx.prompt] : [snap.questionKey]
  const signature = candidates.map(c => c.source + ':' + c.id).sort()
  const key = 'avi_pe_rm:v1:' + simpleHash(JSON.stringify([question, signature]))
  return { key, candidates, references }
}
