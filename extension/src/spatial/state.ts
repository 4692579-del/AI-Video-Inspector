import { calibrateFrameOffset, parseDiscreteFrameInput } from '../drafts'
import type { SupportingFrame, SyncedVideoMeta } from '../protocol'
import type { Player, Scene } from './discovery'

export type Offset = 0 | 1
export interface Evidence extends SupportingFrame { key: string; videoId: string }
export interface Card {
  id: string; description: string; timeRange: string; manual: boolean; input: string
  frames: Evidence[]; collapsed: boolean
}
export interface Video {
  source: string; id: string; checked: boolean; cards: Card[]
  key?: string; offset?: Offset; override?: Offset
}
export interface Item {
  id: string; status: '纳入评价' | '不纳入评价' | '待确认'
  label: string | null; description: string; reason: string; observation: string
}
export interface Report {
  result: { videos: { id: string; items: Item[]; labels: string[] }[]; gsb: string | null; margin: number | null; reason: string }
  modelLabel: string; elapsedSeconds: number; attempts: number; costYuan: number | null
  usage: { total_tokens: number; cached_tokens: number }
}
export interface Draft {
  key: string; videos: Video[]; selected: string; revision: number
  report?: Report; edited?: boolean; confirmed: boolean
}
export interface Policy {
  model: string; thinking: string; maxRetries: number; timeout: number; endpoint: string
}

export function fresh(scene: Scene): Draft {
  const videos = scene.candidates.map(({ id, source }) => ({ id, source, checked: false, cards: [] }))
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

export function payload(d: Draft) {
  if (!d.confirmed) throw Error('请先确认播放器对应关系')
  return d.videos.filter(v => v.id !== 'ref').map(v => {
    if (!v.checked) throw Error('视频 ' + v.id + ' 尚未完整检查')
    return {
      id: v.id, role: 'generated', checked: v.checked, key: v.key, offset: v.offset,
      cards: v.cards.map(c => {
        if (!c.description.trim()) throw Error('请填写视频 ' + v.id + ' 的问题描述或删除空卡')
        if (c.input.trim()) throw Error('视频 ' + v.id + ' 有尚未提取的帧号')
        return {
          id: c.id, videoId: v.id, description: c.description.trim(), timeRange: c.timeRange.trim(),
          frames: c.frames.map(({ videoId, key, frame, decodedFrame, pts }) => {
            if (key !== v.key || videoId !== v.id || frame - (v.offset ?? -1) !== decodedFrame) throw Error('帧来源异常')
            return { videoId, key, frame, decodedFrame, pts }
          }),
        }
      }),
    }
  })
}

export function reconcile(report: Report, reset = false) {
  const r = report.result
  let pending = false
  for (const v of r.videos) {
    const unknown = v.items.some(c => c.status === '待确认')
    pending ||= unknown
    v.labels = [...new Set(v.items.flatMap(c => c.label ? [c.label] : []))]
    if (!v.labels.length && !unknown) v.labels.push('无')
  }
  const pair = r.videos.map(v => v.id).sort().join(',') === 'A,B'
  if (reset || !pair || pending) r.gsb = r.margin = null
  if (reset) r.reason = ''
  return pair && !pending
}
