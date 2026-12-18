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

// PE-RM uses 参考文案 for the original UP. The adjacent 文本1 is a task identifier.
const promptLabel = /^\s*(参\s*考\s*文\s*案|up(?:\s*提示词)?|user[\s_-]*prompt|原始生成提示词|生成提示词|prompt)(?:\s*(?:[（(]\s*(?:原文|original)\s*[）)]|原文))?\s*(?:[:：]([\s\S]*))?$/i
const controls = 'button,svg,script,style,[role=button],.anticon'
const boundary = /^(?:回答区|内容区|空间一致性综合\s*GSB|综合\s*Margin|(?:文本\s*\d+|参考(?:文案|图[片像]?|视频|素材)\s*\d*|视频\s*[A-Z0-9]+|PE\s*(?:prompt|output)|dataId|batchId)(?:\s*[:：]|$))/i

function promptBody(label: Element, start: Node): string {
  if (label instanceof HTMLLabelElement && label.control) {
    const field = label.control
    if (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) return field.value
  }
  // The title, copy icon and collapse control can be nested several levels above the text.
  for (let n: Node | null = start, depth = 0; n && depth < 6; n = n.parentElement, depth++) {
    for (let next = n.nextSibling; next; next = next.nextSibling) {
      if (next.nodeType === Node.TEXT_NODE) {
        if (next.textContent?.trim() && !/^[:：]$/.test(next.textContent.trim())) {
          return boundary.test(next.textContent.trim()) ? '' : next.textContent
        }
        continue
      }
      if (!(next instanceof Element) || next.matches(controls)) continue
      if (next.matches('aside,video,iframe,form,[contenteditable=true]') ||
          next.querySelector('video,iframe,form,[role=radio],input[type=radio],input[type=checkbox]')) return ''
      if (next instanceof HTMLTextAreaElement || next instanceof HTMLInputElement) {
        return /^(textarea|text)$/.test(next.type) ? next.value : ''
      }
      const body = next.querySelector(controls) ? next.cloneNode(true) as Element : next
      if (body !== next) body.querySelectorAll(controls).forEach(child => child.remove())
      const text = body.textContent || ''
      if (!text.trim() && (body.matches('pre,p,td,dd') || body.querySelector('pre,textarea'))) return ''
      if (!text.trim() || /^(复制|展开|收起|查看|[:：])$/.test(text.trim())) continue
      const first = body.querySelector('span,b,strong,label,dt,h3,h4')?.textContent?.trim()
      if (boundary.test(text.trim()) || (first && boundary.test(first) && text.trim().startsWith(first))) return ''
      if (!body.querySelector('br,p,div,li')) return text
      // Preserve hard breaks even in a collapsed container, without changing the page.
      const copy = body === next ? body.cloneNode(true) as Element : body
      copy.querySelectorAll('br').forEach(br => br.replaceWith('\n'))
      copy.querySelectorAll('p,div,li').forEach(block => {
        if (block.nextSibling && !block.textContent?.endsWith('\n')) block.after('\n')
      })
      return copy.textContent || ''
    }
    if (n.parentElement?.matches('body,html,section,article,td,dd') || n.parentElement?.querySelector('video')) break
  }
  return ''
}

export function spatialPrompts(root: Document | ShadowRoot) {
  const copy = new Map<HTMLVideoElement | null, Set<string>>()
  const fallback = new Map<HTMLVideoElement | null, Set<string>>()
  for (const el of root.querySelectorAll('label,th,td,span,div,b,strong,p,dt,h1,h2,h3,h4,h5,h6,legend,[role=heading]')) {
    if (el.closest('footer,button,[contenteditable=true],pre,textarea')) continue
    const title = el.childElementCount
      ? Array.from(el.childNodes).find(n=>n.nodeType === Node.TEXT_NODE && promptLabel.test(n.textContent || ''))
      : el
    const match = title?.textContent?.match(promptLabel)
    if (!match || !title) continue
    let owner: HTMLVideoElement | null = null
    for (let parent = el.parentElement; parent && !parent.matches('body,html'); parent = parent.parentElement) {
      const players = parent.querySelectorAll('video')
      if (!players.length) continue
      if (players.length === 1) owner = players[0]
      break
    }
    const values = match[1].startsWith('参') ? copy : fallback
    if (!values.has(owner)) values.set(owner,new Set())
    const original = match[2]?.trim() ? match[2] : promptBody(el, title)
    if (!original.trim() || /^(中文|翻译|原文|--|—|未设置|up_[\w-]+)$/.test(original.trim())) continue
    values.get(owner)!.add(original)
  }
  return (video: HTMLVideoElement) => {
    const choices = copy.get(video) ?? copy.get(null) ?? fallback.get(video) ?? fallback.get(null)
    return choices?.size === 1 ? [...choices][0] : ''
  }
}

export type Player = PageVideo
export interface Candidate { up: string; source: string; id: string; page: Player }
export interface Scene { context?: PageSnapshot['context']; prompt: string; key: string; candidates: Candidate[]; references: number }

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
    candidates.push({ page, source, up: page.spatialUp || '', id: /^[A-Z]$|^\d{1,4}$/.test(label) ? label : '' })
  }
  if (!candidates.length) throw Error('未识别到待评视频，请打开题目后刷新')
  const ctx = snap.context
  const question = ctx?.dataId ? [ctx.questionUrl?.split(/[?#]/)[0], ctx.projectId, ctx.taskId, ctx.batchId, ctx.subTaskId, ctx.dataId]
    : ctx?.questionUrl ? [ctx.questionUrl, ctx.prompt] : [snap.questionKey]
  const signature = candidates.map(c => c.source + ':' + c.id).sort()
  const key = 'avi_pe_rm:v1:' + simpleHash(JSON.stringify([question, signature]))
  const prompt = JSON.stringify(candidates.map(c => [c.source, c.up]).sort())
  return { key, candidates, references, prompt, context: ctx }
}
