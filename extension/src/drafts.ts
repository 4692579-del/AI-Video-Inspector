import type {
  AudioInspectionResult,
  PageContext,
  PageVideo,
  ProblemCard,
  QuestionDraft,
  SupportingFrame,
  SyncedVideoMeta,
} from './protocol'

const DRAFT_PREFIX = 'avi_draft:'
const CONSENT_KEY = 'avi_api_consent_v1'
const AUDIO_CHECK_KEY = 'avi_audio_check_enabled_v1'
const UP_CONFLICT_CHECK_KEY = 'avi_up_conflict_check_enabled_v1'
const VIDEO_QUALITY_CHECK_KEY = 'avi_video_quality_check_enabled_v1'

let cardSeq = 0
export function createBlankCard(): ProblemCard {
  cardSeq += 1
  return {
    id: `c_${Date.now().toString(36)}_${cardSeq}`,
    collapsed: false,
    frames: [],
    timeRange: '',
    rangeManuallyEdited: false,
    description: '',
  }
}

export function createDefaultDraft(questionKey: string, defaultVideoIndex = 0): QuestionDraft {
  return {
    questionKey,
    updatedAt: Date.now(),
    selectedVideoIndex: defaultVideoIndex,
    frameOffsetOverride: null,
    cards: [createBlankCard()],
    overrides: {},
  }
}

export function parseDiscreteFrameInput(raw: string): { frames: number[]; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { frames: [], error: '请输入至少一个帧编号' }

  // Explicitly block interval / range syntax such as "48-72" or "48~72" or "48..72"
  if (/\d+\s*(?:[-–—~至到]|\.{2,})\s*\d+/.test(trimmed)) {
    return {
      frames: [],
      error: '仅支持输入独立佐证帧编号（如 48, 72, 105），请勿输入连续帧区间',
    }
  }

  const tokens = trimmed.split(/[,，;；、\s]+/).filter(Boolean)
  const seen = new Set<number>()
  const frames: number[] = []
  const bad: string[] = []

  for (const tok of tokens) {
    if (!/^\d+$/.test(tok)) {
      bad.push(tok)
      continue
    }
    const num = Number(tok)
    if (!Number.isSafeInteger(num) || num < 0) {
      bad.push(tok)
      continue
    }
    if (!seen.has(num)) {
      seen.add(num)
      frames.push(num)
    }
  }

  if (bad.length > 0) {
    return {
      frames,
      error: `无效帧编号: ${bad.slice(0, 4).join(', ')}（帧号须为非负整数）`,
    }
  }
  return { frames, error: '' }
}

export function calibrateFrameOffset(
  video: PageVideo | undefined,
  meta: SyncedVideoMeta | undefined,
  override?: 0 | 1 | null,
): { offset: 0 | 1; source: 'override' | 'verified' | 'default' } {
  if (override === 0 || override === 1) {
    return { offset: override, source: 'override' }
  }
  if (video && meta && video.uiFrame !== null && meta.timestamps.length > 0) {
    const total = meta.timestamps.length
    const uf = video.uiFrame
    if (uf === 0) return { offset: 0, source: 'verified' }
    if (uf === total) return { offset: 1, source: 'verified' }

    const refTime = video.uiTimeSeconds ?? (video.paused ? video.time : null)
    if (refTime !== null && refTime >= 0) {
      const t0 = uf >= 0 && uf < total ? meta.timestamps[uf] : Number.POSITIVE_INFINITY
      const t1 = uf >= 1 && uf - 1 < total ? meta.timestamps[uf - 1] : Number.POSITIVE_INFINITY
      const err0 = Math.abs(refTime - t0)
      const err1 = Math.abs(refTime - t1)
      if (err1 + 0.014 < err0) return { offset: 1, source: 'verified' }
      if (err0 + 0.014 < err1) return { offset: 0, source: 'verified' }
    }
  }
  return { offset: 0, source: 'default' }
}

function formatSeconds(sec: number, precision: 1 | 2): string {
  const fixed = Number(sec.toFixed(precision))
  return Object.is(fixed, -0) ? '0' : String(fixed)
}

export function computeTimeRangeFromFrames(frames: SupportingFrame[]): string {
  if (!frames.length) return ''
  const sorted = [...frames].sort((a, b) => a.seconds - b.seconds)
  const minS = sorted[0].seconds
  const maxS = sorted[sorted.length - 1].seconds

  if (sorted.length === 1 || Math.abs(maxS - minS) < 1e-4) {
    const s1 = formatSeconds(minS, 1)
    // Preserve 2 decimals if < 0.05s above 0 so 0.04s doesn't collapse to 0s when non-zero
    if (minS > 0.01 && s1 === '0') return `${formatSeconds(minS, 2)}秒`
    return `${s1}秒`
  }

  const narrow = maxS - minS < 0.2
  const a = formatSeconds(minS, narrow ? 2 : 1)
  const b = formatSeconds(maxS, narrow ? 2 : 1)
  if (a === b) {
    return `${formatSeconds(minS, 2)}-${formatSeconds(maxS, 2)}秒`
  }
  return `${a}-${b}秒`
}

export function computeExactTwentyPercent(rawTotal: string): string {
  const s = rawTotal.trim()
  if (!s || !/^\d+(?:\.\d+)?$/.test(s)) return ''

  // Exact decimal arithmetic: multiply by 2 and shift decimal point left by 1 place (no float rounding!)
  const [intPart, fracPart = ''] = s.split('.')
  const digits = (intPart + fracPart).replace(/^0+(?=\d)/, '') || '0'
  const scale = fracPart.length + 1 // dividing by 10 adds 1 decimal place
  const doubled = (BigInt(digits) * 2n).toString()

  if (doubled === '0') return '0'

  const padded = doubled.padStart(scale + 1, '0')
  const whole = padded.slice(0, padded.length - scale)
  const decimals = padded.slice(padded.length - scale).replace(/0+$/, '')
  return decimals ? `${whole}.${decimals}` : whole
}

export function formatSingleAnnotationLine(
  dimension: string,
  subtype: string,
  severity: string,
  timeRange: string,
  description: string,
): string {
  const tr = timeRange.replace(/\s+/g, ' ').trim()
  const desc = description.replace(/\s+/g, ' ').trim().replace(/[；;。.，,]+$/, '')
  const body = tr ? `${tr} ${desc}` : desc
  return `${dimension}-${subtype}（${severity}）：${body}；`
}

export function buildMergedAnnotationText(
  cards: ProblemCard[],
  audioInspection?: AudioInspectionResult,
): string {
  const lines: string[] = []
  for (const card of cards) {
    const v = card.verdict
    if (!v || v.status !== 'report' || !v.dimension || !v.subtype || !v.severity || !v.normalizedDescription) {
      continue
    }
    const line = formatSingleAnnotationLine(
      v.dimension,
      v.subtype,
      v.severity,
      card.timeRange,
      v.normalizedDescription,
    )
    if (line && !lines.includes(line)) {
      lines.push(line)
    }
  }
  if (audioInspection?.status === 'issue' && audioInspection.confirmedText?.trim()) {
    for (const rawLine of audioInspection.confirmedText.split(/\r?\n/)) {
      const clean = rawLine.trim()
      if (clean && !lines.includes(clean)) {
        lines.push(clean)
      }
    }
  }
  return lines.join('\n')
}

export interface EightOutputFields {
  annotationResult: string
  queueName: string
  taskId: string
  batchId: string
  questionUrl: string
  totalQuestions: string
  twentyPercent: string
  inspector: string
}

export interface ResolveOutputOptions {
  audioCheckEnabled?: boolean
  currentAudioSource?: string
}

export function resolveEightOutputFields(
  ctx: PageContext | undefined,
  draft: Pick<QuestionDraft, 'overrides' | 'cards' | 'audioInspection'>,
  options: ResolveOutputOptions = {},
): EightOutputFields {
  const ov = draft.overrides
  const audioOn = options.audioCheckEnabled !== false
  const audio = draft.audioInspection
  const audioStale = Boolean(
    options.currentAudioSource && audio?.source && audio.source !== options.currentAudioSource,
  )
  const activeAudio = audioOn && !audioStale ? audio : undefined
  const annotationResult = ov.annotationManuallyEdited
    ? (ov.annotationResult ?? '')
    : buildMergedAnnotationText(draft.cards, activeAudio)

  const queueName = ov.queueName !== undefined ? ov.queueName : (ctx?.queueName ?? '')
  const taskId = ov.taskId !== undefined ? ov.taskId : (ctx?.taskId ?? '')
  const batchId = ov.batchId !== undefined ? ov.batchId : (ctx?.batchId ?? '')
  const questionUrl = ov.questionUrl !== undefined ? ov.questionUrl : (ctx?.questionUrl ?? '')
  const totalQuestions = ov.totalQuestions !== undefined ? ov.totalQuestions : (ctx?.totalQuestions ?? '')
  const twentyPercent = ov.twentyPercentManuallyEdited
    ? (ov.twentyPercent ?? '')
    : computeExactTwentyPercent(totalQuestions)
  const inspector = ov.inspector !== undefined ? ov.inspector : (ctx?.inspector ?? '')

  return {
    annotationResult,
    queueName,
    taskId,
    batchId,
    questionUrl,
    totalQuestions,
    twentyPercent,
    inspector,
  }
}

export function chooseDefaultVideoIndex(videos: PageVideo[]): number {
  const genIdx = videos.findIndex(v => v.role === '生成视频' && Boolean(v.src))
  if (genIdx >= 0) return genIdx
  const anyGen = videos.findIndex(v => v.role === '生成视频')
  if (anyGen >= 0) return anyGen
  const anyWithSrc = videos.findIndex(v => Boolean(v.src))
  return anyWithSrc >= 0 ? anyWithSrc : 0
}

export async function loadDraft(questionKey: string, defaultVideoIndex = 0): Promise<QuestionDraft> {
  const storageKey = DRAFT_PREFIX + questionKey
  try {
    const res = await chrome.storage.local.get(storageKey)
    const saved = res?.[storageKey] as QuestionDraft | undefined
    if (saved && saved.questionKey === questionKey && Array.isArray(saved.cards) && saved.cards.length > 0) {
      return saved
    }
  } catch {
    // Fallback to clean draft
  }
  return createDefaultDraft(questionKey, defaultVideoIndex)
}

export async function saveDraft(draft: QuestionDraft): Promise<void> {
  draft.updatedAt = Date.now()
  const storageKey = DRAFT_PREFIX + draft.questionKey
  try {
    await chrome.storage.local.set({ [storageKey]: draft })
  } catch {
    // Ignore transient storage errors in headless contexts without storage shim
  }
}

export async function clearSingleQuestionDraft(questionKey: string, defaultVideoIndex = 0): Promise<QuestionDraft> {
  const storageKey = DRAFT_PREFIX + questionKey
  try {
    await chrome.storage.local.remove(storageKey)
  } catch {
    // Ignore
  }
  const fresh = createDefaultDraft(questionKey, defaultVideoIndex)
  await saveDraft(fresh)
  return fresh
}

export async function loadApiConsent(): Promise<boolean> {
  try {
    const res = await chrome.storage.local.get(CONSENT_KEY)
    return Boolean(res?.[CONSENT_KEY]?.confirmed)
  } catch {
    return false
  }
}

export async function saveApiConsent(confirmed: boolean): Promise<void> {
  try {
    await chrome.storage.local.set({
      [CONSENT_KEY]: { confirmed, updatedAt: Date.now() },
    })
  } catch {
    // Ignore
  }
}

export async function loadAudioCheckEnabled(): Promise<boolean> {
  try {
    const res = await chrome.storage.local.get(AUDIO_CHECK_KEY)
    const val = res?.[AUDIO_CHECK_KEY]?.enabled
    return typeof val === 'boolean' ? val : true
  } catch {
    return true
  }
}

export async function saveAudioCheckEnabled(enabled: boolean): Promise<void> {
  try {
    await chrome.storage.local.set({
      [AUDIO_CHECK_KEY]: { enabled, updatedAt: Date.now() },
    })
  } catch {
    // Ignore
  }
}

export async function loadUpConflictCheckEnabled(): Promise<boolean> {
  try {
    const res = await chrome.storage.local.get(UP_CONFLICT_CHECK_KEY)
    const val = res?.[UP_CONFLICT_CHECK_KEY]?.enabled
    return typeof val === 'boolean' ? val : true
  } catch {
    return true
  }
}

export async function saveUpConflictCheckEnabled(enabled: boolean): Promise<void> {
  try {
    await chrome.storage.local.set({
      [UP_CONFLICT_CHECK_KEY]: { enabled, updatedAt: Date.now() },
    })
  } catch {
    // Ignore
  }
}

export async function loadVideoQualityCheckEnabled(): Promise<boolean> {
  try {
    const res = await chrome.storage.local.get(VIDEO_QUALITY_CHECK_KEY)
    const val = res?.[VIDEO_QUALITY_CHECK_KEY]?.enabled
    return typeof val === 'boolean' ? val : true
  } catch {
    return true
  }
}

export async function saveVideoQualityCheckEnabled(enabled: boolean): Promise<void> {
  try {
    await chrome.storage.local.set({
      [VIDEO_QUALITY_CHECK_KEY]: { enabled, updatedAt: Date.now() },
    })
  } catch {
    // Ignore
  }
}
