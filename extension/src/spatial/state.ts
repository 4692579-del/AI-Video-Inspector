import { calibrateFrameOffset, parseDiscreteFrameInput } from '../drafts'
import type { OutputFieldOverrides, SupportingFrame, SyncedVideoMeta } from '../protocol'
import type { Player, Scene } from './discovery'

export type Offset = 0 | 1
export interface Evidence extends SupportingFrame { key: string; videoId: string; cardId: string }
export interface Card {
  id: string; description: string; timeRange: string; manual: boolean; input: string
  frames: Evidence[]; collapsed: boolean
}
export interface Video {
  source: string; id: string; cards: Card[]
  seed?: string; up?: string; key?: string; offset?: Offset; override?: Offset
}
export interface Item {
  id: string; observation: string; description: string; ruleId: string
  analysis: string; reason: string; contrast: string; refs: string[]
  upQuote: string | null; upEffect: string | null; confirm: string | null
  duplicateOf: string | null; severity: string | null; impact: string | null
}
export function sourceCardId(item: Item) {
  return item.id.split('.', 1)[0]
}

export interface Pair {
  // Signed reports before v2 have no side assessments.
  mainRelation?: Record<'A'|'B', '基本成立'|'明显受损'|'未说明'>
  extent?: Record<'A'|'B', '局部'|'多处'|'未说明'>
  gsb: string; margin: number; scoreRef: string; basis: string[]; reason: string; dispute: string | null
}
export interface Decisions {videos: {id: string; items: Item[]}[]; comparison: Pair | null}
export interface Report {
  warnings?: string[]
  ruleVersion: string; promptHash: string; seal: string; edited?: boolean; missingUp: string[]
  fingerprints?: { facts: string; protocol: string; body: string | null; endpoint?: string
    apiFormat?: string; thinking?: string; images: {video:string; decodedFrame:number; png:string; jpeg:string}[] }
  decisions: Decisions
  modelLabel: string; elapsedSeconds: number; attempts: number; costYuan: number | null
  usage: { total_tokens: number; cached_tokens: number }
}
export interface Draft {
  overrides?: OutputFieldOverrides
  key: string; videos: Video[]; selected: string; revision: number
  previousReport?: Report
  report?: Report; confirmed: boolean
  pendingReport?: { prompts: string[]; report: Report }
}
export interface Policy {
  model: string; thinking: string; maxRetries: number; timeout: number; endpoint: string
}

export function fresh(scene: Scene): Draft {
  const videos = scene.candidates.map(({ id, source, up }) => ({ id, source, up, cards: [] }))
  const confirmed = videos.every(v => v.id) && new Set(videos.map(v => v.id)).size === videos.length
  return { key: scene.key, videos, selected: videos[0].source, confirmed, revision: 0 }
}

export function addCard(v: Video) {
  const card: Card = { id: crypto.randomUUID(), description: '', timeRange: '', manual: false, input: '', frames: [], collapsed: false }
  v.cards.push(card)
  return card
}

export function autoTime(card: Card) {
  if (card.manual) return
  const times = card.frames.map(f => f.seconds).sort((a,b) => a-b)
  const fmt = (n: number) => Number(n.toFixed(3))
  card.timeRange = !times.length ? '' : times.length === 1 ? fmt(times[0]) + '秒'
    : `${fmt(times[0])}–${fmt(times[times.length - 1])}秒`
}

export function framePlan(page: Player, meta: SyncedVideoMeta, v: Video, input: string | null) {
  if (meta.role !== 'generated' || (v.key && v.key !== meta.key && v.cards.some(c => c.frames.length))) {
    throw Error('视频缓存已变化，请先核对并移除原佐证帧')
  }
  const cal = calibrateFrameOffset(page, meta, v.override)
  const verified = cal.source !== 'default' ? cal.offset : undefined
  if (v.override == null && verified != null && v.offset != null && v.offset !== verified && v.cards.some(c => c.frames.length)) {
    throw Error('帧基准发生变化，请核对原佐证帧')
  }
  const base = verified ?? v.offset
  if (input !== null) {
    const { frames, error } = parseDiscreteFrameInput(input)
    if (error) throw Error(error)
    if (base == null && !frames.includes(0)) throw Error('未能校准，请选择 0 或 1 起始后再添加指定帧')
    return { frames, offset: base ?? 0 }
  }
  if (page.uiFrame != null && base != null) return { frames: [page.uiFrame], offset: base }
  if (page.readyState < 2 || page.time == null) throw Error('请先加载视频并暂停在目标画面')
  // Presentation interval [PTS_i, PTS_i+1), also for variable frame rate.
  const time = page.time
  let n = meta.timestamps.findIndex(t => t > time + 0.000001)
  n = (n < 0 ? meta.timestamps.length : n) - 1
  if (n < 0) throw Error('播放器时间不在已同步索引内')
  const offset = base ?? 0
  return { frames: [n + offset], offset }
}

export function hasInput(c: Card) {
  return !!(c.description.trim() || c.timeRange.trim() || c.input.trim() || c.frames.length)
}

export function payload(d: Draft) {
  if (!d.confirmed) throw Error('请先确认播放器对应关系')
  return d.videos.filter(v => v.id !== 'ref').map(v => {
    return {
      id: v.id, source: v.source, role: 'generated', checked: true,
      up: { videoId: v.id, source: v.source, original: v.up?.trim() ? v.up : null },
      ...(v.cards.some(c => c.frames.length) ? {key: v.key, seed: v.seed, offset: v.offset} : {}),
      cards: v.cards.filter(hasInput).map(c => {
        if (!c.description.trim()) throw Error('请补充视频 ' + v.id + ' 的问题描述，或清除帧和时间')
        if (c.input.trim()) throw Error('视频 ' + v.id + ' 有尚未提取的帧号')
        return {
          id: c.id, videoId: v.id, description: c.description, timeRange: c.timeRange,
          frames: c.frames.map(({ cardId, videoId, key, frame, decodedFrame, pts }) => {
            if (!v.seed || cardId !== c.id || key !== v.key || videoId !== v.id || frame - (v.offset ?? -1) !== decodedFrame) throw Error('帧来源异常，请移除失效帧后重新提取')
            return { cardId, videoId, key, frame, decodedFrame, pts }
          }),
        }
      }),
    }
  })
}

export function needsModel(videos: ReturnType<typeof payload>) {
  return videos.some(v => v.cards.length) || (videos.map(v => v.id).sort().join(',') === 'A,B'
    && videos[0].up.original === videos[1].up.original)
}

export function syncPrompts(d: Draft, scene: Scene) {
  const prompts = d.videos.map(v => v.up ?? '')
  let changed = false
  for (const v of d.videos) {
    const entry = scene.candidates.find(c => c.source === v.source)
    if (!entry || (entry.id && entry.id !== v.id && d.confirmed && v.id !== 'ref' &&
        scene.candidates.filter(c => c.id === entry.id).length === 1)) throw Error('视频来源或标识已变化，请重新核对')
    // Ignore a legacy draft's manual UP override, including when the page has no text.
    if ('original' in v) delete v.original
    if (v.up !== entry.up) {
      v.up = entry.up
      changed = true
    }
  }
  if (changed) {
    // A cold page scan can precede the reference text. Never use stale UP as input.
    if (d.report) d.pendingReport = { prompts, report: d.report }
    d.report = undefined
    const saved = d.pendingReport
    if (saved && d.videos.every((v,i) => (v.up ?? '') === saved.prompts[i])) {
      d.report = saved.report
      delete d.pendingReport
    }
  }
  return changed
}
