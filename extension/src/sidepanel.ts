import { createReferenceMenu } from './spatial/reference'
import { makeIcon, autoSizeTextarea, ICON_PLUS, ICON_CLOSE, ICON_ALERT, ICON_CHECK, ICON_CHEVRON_DOWN, paintGeneration, generationMetrics } from './composer'
import {
  buildMergedAnnotationText,
  calibrateFrameOffset,
  chooseDefaultVideoIndex,
  clearSingleQuestionDraft,
  computeExactTwentyPercent,
  computeTimeRangeFromFrames,
  createBlankCard,
  createDefaultDraft,
  formatSingleAnnotationLine,
  loadApiConsent,
  loadAudioCheckEnabled,
  loadUpConflictCheckEnabled,
  loadVideoQualityCheckEnabled,
  loadDraft,
  parseDiscreteFrameInput,
  resolveEightOutputFields,
  saveApiConsent,
  saveAudioCheckEnabled,
  saveUpConflictCheckEnabled,
  saveVideoQualityCheckEnabled,
  saveDraft,
  type EightOutputFields,
} from './drafts'
import {
  MSG_PAGE_UPDATED,
  MSG_SCAN_PAGE,
  MSG_SEEK_VIDEO,
  MSG_TAB_CHANGED,
  type AudioInspectionResult,
  type CardAiVerdict,
  type PageSnapshot,
  type PageVideo,
  type ProblemCard,
  type QuestionDraft,
  type SyncedVideoMeta,
  type UpConflictInspectionResult,
  type VideoQualityAnomaly,
  type VideoQualityInspectionResult,
} from './protocol'
import { initSettingsController, type RuleCategory } from './settings'
import { installProjects } from './spatial/workbench'
import { createModelIconEl, getModelIconPath } from './modelIcons'
import {
  createGptThinkingSlider,
  getShortModelDisplayName,
  getThinkingLevelName,
  isGptThinkingModel,
} from './thinkingControl'
import {
  extractFramesApi,
  fetchFullFrameApi,
  generateAnnotationApi,
  getConfigApi, getSpatialConfig, saveSpatialConfig,
  getRulesApi,
  getVideoQualityStatusApi,
  saveConfigApi,
  startVideoQualityApi,
  stopGenerationApi,
  stopVideoQualityApi,
  syncVideoToBackend,
  translateUpPromptApi,
} from './transfer'

// DOM references
const workbenchView = document.querySelector<HTMLElement>('#workbenchView')!
const settingsView = document.querySelector<HTMLElement>('#settingsView')!
const topbarEl = document.querySelector<HTMLElement>('body > .topbar')!
const videoProgressRing = document.querySelector<HTMLElement>('#videoProgressRing')!
const videoProgressArc = document.querySelector<SVGCircleElement>('#videoProgressArc')!
const videoProgressText = document.querySelector<HTMLElement>('#videoProgressText')!
const upPromptMenuBtn = document.querySelector<HTMLButtonElement>('#upPromptMenuBtn')!
const upPromptPopover = document.querySelector<HTMLElement>('#upPromptPopover')!
const upPromptPopoverBody = document.querySelector<HTMLElement>('#upPromptPopoverBody')!
const translateUpPromptBtn = document.querySelector<HTMLButtonElement>('#translateUpPromptBtn')!
const upPromptTranslateError = document.querySelector<HTMLElement>('#upPromptTranslateError')!
const packageMenuBtn = document.querySelector<HTMLButtonElement>('#packageMenuBtn')!
const packageMissingDot = document.querySelector<HTMLElement>('#packageMissingDot')!
const packageMenuPopover = document.querySelector<HTMLElement>('#packageMenuPopover')!
const clearQuestionBtn = document.querySelector<HTMLButtonElement>('#clearQuestionBtn')!
const openSettingsBtn = document.querySelector<HTMLButtonElement>('#openSettingsBtn')!
const backToWorkbenchBtn = document.querySelector<HTMLButtonElement>('#backToWorkbenchBtn')!
const appVersion = document.querySelector<HTMLElement>('#appVersion')!

const cardCountBadge = document.querySelector<HTMLElement>('#cardCountBadge')!
const addCardBtn = document.querySelector<HTMLButtonElement>('#addCardBtn')!
const cardsContainer = document.querySelector<HTMLElement>('#cardsContainer')!
const cardVerdictsContainer = document.querySelector<HTMLElement>('#cardVerdictsContainer')!

const consentBar = document.querySelector<HTMLElement>('#consentBar')!
const consentCheckbox = document.querySelector<HTMLInputElement>('#consentCheckbox')!
const modelQuickWrap = document.querySelector<HTMLElement>('.model-quick-wrap')!
const qualityActions = modelQuickWrap.parentElement!
const modelQuickBtn = document.querySelector<HTMLButtonElement>('#modelQuickBtn')!
const activeModelIcon = document.querySelector<HTMLImageElement>('#activeModelIcon')!
const activeModelName = document.querySelector<HTMLElement>('#activeModelName')!
const activeThinkingTag = document.querySelector<HTMLElement>('#activeThinkingTag')!
const modelQuickPopover = document.querySelector<HTMLElement>('#modelQuickPopover')!
const quickModelSelect = document.querySelector<HTMLSelectElement>('#quickModelSelect')!
const quickModelList = document.querySelector<HTMLElement>('#quickModelList')!
const quickThinkingSelect = document.querySelector<HTMLSelectElement>('#quickThinkingSelect')!
const quickThinkingSliderMount = document.querySelector<HTMLElement>('#quickThinkingSliderMount')!
const quickModelStatus = document.querySelector<HTMLElement>('#quickModelStatus')!
const quickOpenSettingsBtn = document.querySelector<HTMLButtonElement>('#quickOpenSettingsBtn')!
const generateBtn = document.querySelector<HTMLButtonElement>('#generateBtn')!
const generateBtnLabel = document.querySelector<HTMLElement>('#generateBtnLabel')!
const runFeedback = document.querySelector<HTMLElement>('#runFeedback')!
const syncAnnotationBtn = document.querySelector<HTMLButtonElement>('#syncAnnotationBtn')!
const audioInspectionSection = document.querySelector<HTMLElement>('#audioInspectionSection')!
const audioCheckToggle = document.querySelector<HTMLInputElement>('#audioCheckToggle')!
const audioStatusTag = document.querySelector<HTMLElement>('#audioStatusTag')!
const audioInspectionBody = document.querySelector<HTMLElement>('#audioInspectionBody')!
const upConflictSection = document.querySelector<HTMLElement>('#upConflictSection')!
const upConflictToggle = document.querySelector<HTMLInputElement>('#upConflictToggle')!
const upConflictStatusTag = document.querySelector<HTMLElement>('#upConflictStatusTag')!
const upConflictBody = document.querySelector<HTMLElement>('#upConflictBody')!
const videoQualitySection = document.querySelector<HTMLElement>('#videoQualitySection')!
const videoQualityToggle = document.querySelector<HTMLInputElement>('#videoQualityToggle')!
const videoQualityStatusTag = document.querySelector<HTMLElement>('#videoQualityStatusTag')!
const videoQualityFoldBtn = document.querySelector<HTMLButtonElement>('#videoQualityFoldBtn')!
const videoQualityFoldText = document.querySelector<HTMLElement>('#videoQualityFoldText')!
const videoQualityProgress = document.querySelector<HTMLElement>('#videoQualityProgress')!
const videoQualityProgressFill = document.querySelector<HTMLElement>('#videoQualityProgressFill')!
const videoQualityProgressText = document.querySelector<HTMLElement>('#videoQualityProgressText')!
const videoQualityBody = document.querySelector<HTMLElement>('#videoQualityBody')!
const videoQualityList = document.querySelector<HTMLElement>('#videoQualityList')!

const lightboxModal = document.querySelector<HTMLElement>('#lightboxModal')!
const lightboxTitle = document.querySelector<HTMLElement>('#lightboxTitle')!
const lightboxImg = document.querySelector<HTMLImageElement>('#lightboxImg')!
const lightboxPrev = document.querySelector<HTMLButtonElement>('#lightboxPrev')!
const lightboxNext = document.querySelector<HTMLButtonElement>('#lightboxNext')!
const lightboxClose = document.querySelector<HTMLButtonElement>('#lightboxClose')!

const OUTPUT_KEYS: (keyof EightOutputFields)[] = [
  'annotationResult',
  'queueName',
  'taskId',
  'batchId',
  'questionUrl',
  'totalQuestions',
  'twentyPercent',
  'inspector',
]

// Workbench State
let currentSnapshot: PageSnapshot = { status: 'NO_TAB' }
let activeQuestionKey = 'q_initial'
let activeDraft: QuestionDraft = createDefaultDraft(activeQuestionKey)
let clearEpoch = 0
let apiConsent = false
let audioCheckEnabled = true
let upConflictCheckEnabled = true
let videoQualityCheckEnabled = true
let videoQualityCollapsed = false
let backendConfig: any = null
let ruleCategories: RuleCategory[] = []

// Cache of synced video metadata by video.src
const syncedVideos = new Map<string, SyncedVideoMeta>()
let videoSyncError = ''
let videoSyncStage = ''
let videoSyncPercent = 0
const PROGRESS_RING_CIRCUMFERENCE = 2 * Math.PI * 17

// In-flight AI request tracking (isolated by questionKey + clearEpoch!)
let inflightJob: {
  requestId: string
  questionKey: string
  epoch: number
  abort: AbortController
  startedAt: number
  tickTimer: number
  stopping: boolean
  runAudioCheck: boolean
  runUpConflictCheck: boolean
} | null = null

// Completely decoupled local CV video quality inspection job (zero AI API calls)
let inflightVqJob: {
  jobId: string
  questionKey: string
  epoch: number
  abort: AbortController
  progress: number
  stage: string
} | null = null

// Lightbox navigation context
let lightboxState: { cardId: string; index: number } | null = null

// Clear confirmation state
let clearConfirmTimer = 0
let clearConfirmArmed = false

// Isolated UP translation state (keyed by exact original UP text; completely independent from annotation jobs)
const upTranslationCache = new Map<string, string>()
let upPromptDisplayMode: 'original' | 'translated' = 'original'
let upTranslateLastPrompt = ''
let upTranslateErrorText = ''
let upTranslatingPrompt = ''
let upTranslateAbort: AbortController | null = null

appVersion.textContent = 'V' + (chrome.runtime?.getManifest?.()?.version || '1.0.0')

function getSelectedPageVideo(): PageVideo | undefined {
  const videos = currentSnapshot.videos || []
  if (!videos.length) return undefined
  return videos[chooseDefaultVideoIndex(videos)]
}

function generatedVideo() {
  const selected = getSelectedPageVideo()
  return selected?.role === '生成视频' ? selected :
    currentSnapshot.videos?.find(v => v.role === '生成视频' && v.src)
}

function generatedVideoSrc(): string {
  return generatedVideo()?.src || ''
}

function getSelectedVideoMeta(): SyncedVideoMeta | undefined {
  const v = getSelectedPageVideo()
  return v?.src ? syncedVideos.get(v.src) : undefined
}

function getEffectiveFrameOffset(): { offset: 0 | 1; source: 'override' | 'verified' | 'default' } {
  return calibrateFrameOffset(
    getSelectedPageVideo(),
    getSelectedVideoMeta(),
    activeDraft.frameOffsetOverride,
  )
}

function formatFpsDisplay(fpsRaw?: string, fpsNum?: number | null, uiFps?: number | null): string {
  const n = fpsNum || uiFps
  if (n) return Number.isInteger(n) ? `${n}fps` : `${Number(n.toFixed(2))}fps`
  return fpsRaw ? `${fpsRaw}fps` : ''
}

function setProgressRing(tone: 'idle' | 'syncing' | 'ready' | 'warn' | 'error', percent: number, label: string, tooltip: string) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)))
  videoProgressRing.dataset.tone = tone
  videoProgressRing.title = tooltip
  videoProgressArc.style.strokeDashoffset = String(
    Number((PROGRESS_RING_CIRCUMFERENCE * (1 - clamped / 100)).toFixed(3)),
  )
  videoProgressText.textContent = label
}

function updateTopbarInPlace() {
  if (projects.spatial) return
  if (currentSnapshot.status !== 'READY') {
    const tip =
      currentSnapshot.status === 'BLOCKED'
        ? '当前标签页不可注入脚本，请在浏览器标签页打开标注任务网页'
        : '等待打开标注页面'
    setProgressRing('warn', 0, '0%', tip)
    updateLiveCurrentFrameButtons()
    return
  }

  const ctx = currentSnapshot.context
  const idLabel =
    ctx?.dataId
      ? `题目 ${ctx.dataId}`
      : ctx?.taskId
        ? `任务 ${ctx.taskId}${ctx.batchId ? ' · 批次 ' + ctx.batchId : ''}`
        : '当前页面题目'

  const v = getSelectedPageVideo()
  const meta = getSelectedVideoMeta()
  if (!v) {
    setProgressRing('idle', 0, '0%', `${idLabel}\n未检测到视频播放器（支持无帧文本标注）`)
  } else if (videoSyncStage) {
    const pct = Math.max(1, Math.min(99, videoSyncPercent || 5))
    setProgressRing('syncing', pct, `${pct}%`, `${idLabel}\n${v.label} · ${videoSyncStage}`)
  } else if (meta) {
    const cal = getEffectiveFrameOffset()
    const maxF = meta.totalFrames - 1 + cal.offset
    const fpsTxt = formatFpsDisplay(meta.fps, meta.fpsNumeric, v.uiFps)
    const curFrameTxt = v.uiFrame !== null ? ` · 网页当前 #${v.uiFrame}` : ''
    const detail =
      `${v.label} · 帧 ${cal.offset}–${maxF} (共${meta.totalFrames}帧)` +
      (fpsTxt ? ` · ${fpsTxt}` : '') +
      ` · ${meta.duration.toFixed(2)}s` +
      curFrameTxt
    setProgressRing('ready', 100, '100%', `${idLabel}\n${detail}`)
  } else if (videoSyncError) {
    setProgressRing('error', 100, '!', `${idLabel}\n${v.label} · ${videoSyncError}`)
  } else {
    setProgressRing('warn', 0, '0%', `${idLabel}\n${v.label} · 等待视频资源加载`)
  }

  updateLiveCurrentFrameButtons()
}

function updateLiveCurrentFrameButtons() {
  const v = getSelectedPageVideo()
  const hasLiveFrame = v !== undefined && v.uiFrame !== null && Number.isInteger(v.uiFrame)
  cardsContainer.querySelectorAll<HTMLButtonElement>('.quick-frame-btn').forEach(btn => {
    const labelEl = btn.querySelector<HTMLSpanElement>('.quick-frame-label')
    if (hasLiveFrame) {
      btn.disabled = false
      const txt = `添加当前帧 #${v!.uiFrame}`
      if (labelEl) labelEl.textContent = txt
      else btn.textContent = txt
      btn.dataset.liveFrame = String(v!.uiFrame)
      btn.title = `提取网页播放器当前第 #${v!.uiFrame} 帧作为佐证帧`
    } else {
      btn.disabled = true
      if (labelEl) labelEl.textContent = '等待当前帧…'
      else btn.textContent = '等待当前帧…'
      btn.title = '请先在网页视频播放器定位到目标帧'
      delete btn.dataset.liveFrame
    }
  })
}

async function ensureVideoSynced(): Promise<SyncedVideoMeta | undefined> {
  const v = getSelectedPageVideo()
  if (!v || !v.src) return undefined
  const cached = syncedVideos.get(v.src)
  if (cached) return cached

  videoSyncError = ''
  videoSyncStage = '同步帧索引…'
  videoSyncPercent = 5
  updateTopbarInPlace()
  try {
    const meta = await syncVideoToBackend(v.src, v.role, (stage, pct) => {
      videoSyncStage = stage
      if (typeof pct === 'number') videoSyncPercent = pct
      updateTopbarInPlace()
    })
    syncedVideos.set(v.src, meta)
    videoSyncStage = ''
    videoSyncError = ''
    videoSyncPercent = 100
    updateTopbarInPlace()
    return meta
  } catch (err: any) {
    videoSyncStage = ''
    videoSyncPercent = 0
    videoSyncError = err?.message || '帧索引失败'
    updateTopbarInPlace()
    throw err
  }
}

function renderAudioInspectionSection(running = false) {
  audioCheckToggle.checked = audioCheckEnabled

  if (!audioCheckEnabled) {
    audioInspectionSection.dataset.status = 'disabled'
    audioStatusTag.dataset.tone = 'idle'
    audioStatusTag.textContent = '已关闭'
    audioInspectionBody.textContent = '已关闭音频基础检测，生成标注时将跳过音频检测'
    return
  }

  if (running) {
    audioInspectionSection.dataset.status = 'running'
    audioStatusTag.dataset.tone = 'running'
    audioStatusTag.textContent = '检测中…'
    audioInspectionBody.textContent = '正在执行本地音频基础质量检测…'
    return
  }

  const audio = activeDraft.audioInspection
  if (!audio) {
    audioInspectionSection.dataset.status = 'idle'
    audioStatusTag.dataset.tone = 'idle'
    audioStatusTag.textContent = '待检测'
    audioInspectionBody.textContent = '点击「生成标注结果」后自动执行独立音频基础质量检测'
    return
  }

  const currentSrc = generatedVideoSrc()
  const stale = Boolean(currentSrc && audio.source && audio.source !== currentSrc)
  if (stale) {
    audioInspectionSection.dataset.status = 'idle'
    audioStatusTag.dataset.tone = 'idle'
    audioStatusTag.textContent = '待更新'
    audioInspectionBody.textContent = '生成视频已变化，请重新点击生成以更新音频基础检测'
    return
  }

  audioInspectionSection.dataset.status = audio.status
  audioStatusTag.dataset.tone = audio.status
  audioStatusTag.textContent =
    audio.status === 'issue'
      ? '发现问题'
      : audio.status === 'review'
        ? '建议复核'
        : audio.status === 'pass'
          ? '正常'
          : '未检测'
  audioInspectionBody.textContent = audio.displayText || '未发现明确的基础音频质量问题'
}

function renderUpConflictSection(running = false) {
  upConflictToggle.checked = upConflictCheckEnabled

  if (!upConflictCheckEnabled) {
    upConflictSection.dataset.status = 'disabled'
    upConflictStatusTag.dataset.tone = 'idle'
    upConflictStatusTag.textContent = '已关闭'
    upConflictBody.textContent = '已关闭UP冲突检测，生成标注时将跳过UP冲突检测'
    return
  }

  if (running) {
    upConflictSection.dataset.status = 'running'
    upConflictStatusTag.dataset.tone = 'running'
    upConflictStatusTag.textContent = '检测中…'
    upConflictBody.textContent = '正在顺带检测UP是否存在前后自相冲突…'
    return
  }

  const res = activeDraft.upConflictInspection
  if (!res) {
    upConflictSection.dataset.status = 'idle'
    upConflictStatusTag.dataset.tone = 'idle'
    upConflictStatusTag.textContent = '待检测'
    upConflictBody.textContent = '点击「生成标注结果」后顺带检测UP是否存在前后自相冲突'
    return
  }

  const currentPrompt = String(currentSnapshot.context?.prompt || '').trim()
  if (currentPrompt && res.sourcePrompt && res.sourcePrompt !== currentPrompt) {
    upConflictSection.dataset.status = 'idle'
    upConflictStatusTag.dataset.tone = 'idle'
    upConflictStatusTag.textContent = '待更新'
    upConflictBody.textContent = '本题UP已变化，请重新点击生成以更新冲突检测'
    return
  }

  upConflictSection.dataset.status = res.status
  upConflictStatusTag.dataset.tone = res.status
  upConflictStatusTag.textContent =
    res.status === 'issue' ? '疑似冲突' : res.status === 'pass' ? '正常' : '未检测'
  upConflictBody.textContent = res.displayText || '未发现明显的UP冲突'
}

function getTargetVideoForQuality(): PageVideo | undefined {
  return generatedVideo() || getSelectedPageVideo()
}

async function seekWebpageVideo(seconds: number, video?: PageVideo): Promise<boolean> {
  try {
    let winId: number | undefined
    try {
      const win = await chrome.windows.getCurrent()
      winId = win?.id
    } catch {
      winId = undefined
    }
    const res = await chrome.runtime.sendMessage({
      type: MSG_SEEK_VIDEO,
      time: seconds,
      videoSrc: video?.src || '',
      videoIndex: video?.index,
      tabId: currentSnapshot.tabId,
      windowId: winId,
    })
    if (res?.ok) {
      window.setTimeout(() => void refreshPageSnapshot(), 120)
      return true
    }
    return false
  } catch {
    return false
  }
}

function openAnomalyThumbLightbox(item: VideoQualityAnomaly) {
  if (!item.thumb) return
  lightboxState = null
  lightboxModal.hidden = false
  lightboxImg.src = item.thumb
  lightboxTitle.textContent = `${item.category} · ${item.anomalyType} · ${item.timeDisplay}`
  lightboxPrev.disabled = true
  lightboxNext.disabled = true
}

function syncVideoQualityFoldUI(hasList: boolean) {
  videoQualityFoldBtn.hidden = !hasList
  if (!hasList) {
    videoQualitySection.classList.remove('is-vq-collapsed')
    return
  }
  const expanded = !videoQualityCollapsed
  videoQualityFoldBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
  videoQualityFoldText.textContent = expanded ? '收起' : '展开'
  videoQualitySection.classList.toggle('is-vq-collapsed', videoQualityCollapsed)
  videoQualityList.hidden = videoQualityCollapsed
}

function renderVideoQualitySection() {
  videoQualityToggle.checked = videoQualityCheckEnabled

  if (!videoQualityCheckEnabled) {
    videoQualitySection.dataset.status = 'disabled'
    videoQualityStatusTag.dataset.tone = 'idle'
    videoQualityStatusTag.textContent = '已关闭'
    videoQualityProgress.hidden = true
    videoQualityBody.textContent = '已关闭视频画面质量检测，生成标注时将跳过本地画面检测'
    videoQualityList.hidden = true
    videoQualityList.replaceChildren()
    syncVideoQualityFoldUI(false)
    return
  }

  const running = Boolean(inflightVqJob && inflightVqJob.questionKey === activeQuestionKey)
  if (running && inflightVqJob) {
    const pct = Math.max(0, Math.min(100, Math.round(inflightVqJob.progress)))
    videoQualitySection.dataset.status = 'running'
    videoQualityStatusTag.dataset.tone = 'running'
    videoQualityStatusTag.textContent = '检测中'
    videoQualityProgress.hidden = false
    videoQualityProgressFill.style.width = `${pct}%`
    videoQualityProgressText.textContent = `${pct}%`
    videoQualityBody.textContent = inflightVqJob.stage || '正在执行本地计算机视觉画面质量检测…'
    videoQualityList.hidden = true
    videoQualityList.replaceChildren()
    syncVideoQualityFoldUI(false)
    return
  }

  videoQualityProgress.hidden = true
  const res = activeDraft.videoQualityInspection
  if (!res) {
    videoQualitySection.dataset.status = 'idle'
    videoQualityStatusTag.dataset.tone = 'idle'
    videoQualityStatusTag.textContent = '待检测'
    videoQualityBody.textContent = '点击「生成标注结果」后自动执行本地视频画面质量检测'
    videoQualityList.hidden = true
    videoQualityList.replaceChildren()
    syncVideoQualityFoldUI(false)
    return
  }

  const targetVideo = getTargetVideoForQuality()
  const currentSrc = targetVideo?.src || ''
  if (currentSrc && res.source && res.source !== currentSrc) {
    videoQualitySection.dataset.status = 'idle'
    videoQualityStatusTag.dataset.tone = 'idle'
    videoQualityStatusTag.textContent = '待更新'
    videoQualityBody.textContent = '当前视频已变化，请重新点击「生成标注结果」更新本地画面质量检测'
    videoQualityList.hidden = true
    videoQualityList.replaceChildren()
    syncVideoQualityFoldUI(false)
    return
  }

  if (res.status === 'error') {
    videoQualitySection.dataset.status = 'issue'
    videoQualityStatusTag.dataset.tone = 'issue'
    videoQualityStatusTag.textContent = '检测失败'
    videoQualityBody.textContent = res.error || res.summary || '本地视频画面质量检测失败'
    videoQualityList.hidden = true
    videoQualityList.replaceChildren()
    syncVideoQualityFoldUI(false)
    return
  }

  if (res.status === 'unavailable') {
    videoQualitySection.dataset.status = 'idle'
    videoQualityStatusTag.dataset.tone = 'idle'
    videoQualityStatusTag.textContent = '待检测'
    videoQualityBody.textContent = res.summary || '未获取到本地视频，未执行画面质量检测'
    videoQualityList.hidden = true
    videoQualityList.replaceChildren()
    syncVideoQualityFoldUI(false)
    return
  }

  const anomalies = Array.isArray(res.anomalies) ? res.anomalies : []
  if (anomalies.length === 0 || res.status === 'pass') {
    videoQualitySection.dataset.status = 'pass'
    videoQualityStatusTag.dataset.tone = 'pass'
    videoQualityStatusTag.textContent = '检测完成'
    const metaSuffix =
      typeof res.elapsedSeconds === 'number' && res.elapsedSeconds > 0
        ? `（本地耗时 ${res.elapsedSeconds.toFixed(1)}s${res.cached ? ' · 已复用缓存' : ''}）`
        : ''
    videoQualityBody.textContent = `检测完成，未发现明显画面质量异常。${metaSuffix}`
    videoQualityList.hidden = true
    videoQualityList.replaceChildren()
    syncVideoQualityFoldUI(false)
    return
  }

  const isConfirmedIssue = res.status === 'issue'
  videoQualitySection.dataset.status = isConfirmedIssue ? 'issue' : 'review'
  videoQualityStatusTag.dataset.tone = isConfirmedIssue ? 'issue' : 'review'
  videoQualityStatusTag.textContent = isConfirmedIssue ? '发现异常' : '疑似异常'
  const metaSuffix =
    typeof res.elapsedSeconds === 'number' && res.elapsedSeconds > 0
      ? ` · 本地耗时 ${res.elapsedSeconds.toFixed(1)}s`
      : ''
  videoQualityBody.textContent = `${res.summary || `发现 ${anomalies.length} 项画面异常`}${metaSuffix}`

  const frag = document.createDocumentFragment()
  for (const item of anomalies) {
    const row = document.createElement('div')
    row.className = 'vq-item'
    row.dataset.severity = item.severity
    row.tabIndex = 0
    row.setAttribute('role', 'button')
    row.title = `点击定位视频到 ${item.timeDisplay}`

    if (item.thumb) {
      const thumbBtn = document.createElement('button')
      thumbBtn.type = 'button'
      thumbBtn.className = 'vq-thumb-btn'
      thumbBtn.title = '点击查看大图'
      thumbBtn.setAttribute('aria-label', `预览 ${item.anomalyType} 代表画面`)
      const img = document.createElement('img')
      img.src = item.thumb
      img.alt = `${item.anomalyType} ${item.timeDisplay}`
      thumbBtn.append(img)
      thumbBtn.onclick = ev => {
        ev.stopPropagation()
        openAnomalyThumbLightbox(item)
      }
      row.append(thumbBtn)
    }

    const info = document.createElement('div')
    info.className = 'vq-item-info'

    const topLine = document.createElement('div')
    topLine.className = 'vq-item-top'

    const catTag = document.createElement('span')
    catTag.className = 'vq-cat-tag'
    catTag.textContent = item.category

    const typeName = document.createElement('span')
    typeName.className = 'vq-type-name'
    typeName.textContent = item.anomalyType

    const sevTag = document.createElement('span')
    sevTag.className = 'vq-sev-tag'
    sevTag.dataset.severity = item.severity
    sevTag.textContent = item.severity === 'confirmed' ? '发现异常' : '疑似异常'

    topLine.append(catTag, typeName, sevTag)

    const timeLine = document.createElement('div')
    timeLine.className = 'vq-item-meta'
    const timeText = document.createElement('span')
    timeText.textContent = `时间 ${item.timeDisplay} · 持续 ${item.durationDisplay}`
    const seekHint = document.createElement('span')
    seekHint.className = 'vq-seek-hint'
    seekHint.textContent = '定位'
    timeLine.append(timeText, seekHint)

    const metricLine = document.createElement('div')
    metricLine.className = 'vq-item-metric'
    metricLine.textContent = item.metricSummary

    info.append(topLine, timeLine, metricLine)
    row.append(info)

    const doSeek = async () => {
      const targetSec = item.duration < 0.12 ? item.peakTime : item.startTime
      const liveVideo = getTargetVideoForQuality()
      const ok = await seekWebpageVideo(targetSec, liveVideo)
      seekHint.textContent = ok ? `已定位 ${targetSec.toFixed(2)}s` : '未找到播放器'
      row.classList.add('is-seeked')
      window.setTimeout(() => {
        seekHint.textContent = '定位'
        row.classList.remove('is-seeked')
      }, 1600)
    }
    row.onclick = () => void doSeek()
    row.onkeydown = ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        void doSeek()
      }
    }

    frag.append(row)
  }

  const refNote = document.createElement('div')
  refNote.className = 'vq-ref-note'
  refNote.textContent = '以上结果由本地算法自动检测，仅作人工质检辅助参考，不自动进入标准化输出。'
  frag.append(refNote)

  videoQualityList.replaceChildren(frag)
  syncVideoQualityFoldUI(true)
}

function getActiveAudioForOutput(draft: QuestionDraft): AudioInspectionResult | undefined {
  if (!audioCheckEnabled) return undefined
  const audio = draft.audioInspection
  if (!audio) return undefined
  const currentSrc = generatedVideoSrc()
  if (currentSrc && audio.source && audio.source !== currentSrc) return undefined
  return audio
}

function updateOutputFieldsUI(preserveFocused = true) {
  if (!projects.spatial) {
    renderAudioInspectionSection(
      Boolean(inflightJob && inflightJob.questionKey === activeQuestionKey && inflightJob.runAudioCheck),
    )
    renderUpConflictSection(
      Boolean(inflightJob && inflightJob.questionKey === activeQuestionKey && inflightJob.runUpConflictCheck),
    )
    renderVideoQualitySection()
  }
  const resolved = projects.spatial
    ? resolveEightOutputFields(projects.context, { overrides: projects.overrides, cards: [] })
    : resolveEightOutputFields(currentSnapshot.context, activeDraft, {
        audioCheckEnabled,
        currentAudioSource: generatedVideoSrc(),
      })
  syncAnnotationBtn.hidden = !activeDraft.overrides.annotationManuallyEdited

  let missingPackageCount = 0
  for (const key of OUTPUT_KEYS) {
    if (projects.spatial && key === 'annotationResult') continue
    const inputEl = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#out-${key}`)!
    const badgeEl = document.querySelector<HTMLElement>(`#badge-${key}`)
    const copyBtn = document.querySelector<HTMLButtonElement>(`.copy-btn[data-copy="${key}"]`)!
    const val = resolved[key] ?? ''

    if (!preserveFocused || document.activeElement !== inputEl) {
      if (inputEl.value !== val) {
        inputEl.value = val
      }
    }

    const isEmpty = !inputEl.value.trim()
    if (key !== 'annotationResult') {
      inputEl.classList.toggle('is-missing', isEmpty)
      if (badgeEl) badgeEl.hidden = !isEmpty
      if (isEmpty) missingPackageCount += 1
    } else if (badgeEl) {
      badgeEl.hidden = !isEmpty
    }
    copyBtn.disabled = isEmpty
  }

  packageMissingDot.hidden = missingPackageCount === 0
  packageMenuBtn.title =
    missingPackageCount > 0
      ? `查看分包信息（有 ${missingPackageCount} 项未获取，可点击手动补充）`
      : '查看并快捷复制当前分包信息'

  renderUpPromptPopover()
}

async function writeClipboardText(content: string): Promise<boolean> {
  if (!content.trim()) return false
  try {
    await navigator.clipboard.writeText(content)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = content
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.append(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  }
}

function setUpPromptPopoverOpen(open: boolean) {
  upPromptPopover.hidden = !open
  upPromptMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
  if (open) {
    setPackagePopoverOpen(false)
    setModelPopoverOpen(false)
    renderUpPromptPopover()
  }
}

function setPackagePopoverOpen(open: boolean) {
  packageMenuPopover.hidden = !open
  packageMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
  if (open) {
    setUpPromptPopoverOpen(false)
    setModelPopoverOpen(false)
  }
}

function needsChineseTranslation(text: string): boolean {
  const s = text.trim()
  if (!s) return false
  const hanCount = (s.match(/[\u4E00-\u9FFF]/g) || []).length
  // Strictly match real Japanese Hiragana/Katakana letters — exclude punctuation like '・' (U+30FB) and 'ー' (U+30FC)
  const kanaCount = (s.match(/[\u3041-\u3096\u30A1-\u30FA]/g) || []).length
  const hangulCount = (s.match(/[\uAC00-\uD7AF]/g) || []).length
  if (kanaCount >= 2 && (hanCount === 0 || kanaCount * 6 >= hanCount)) return true
  if (hangulCount >= 2 && (hanCount === 0 || hangulCount * 6 >= hanCount)) return true
  const otherLetterCount = (
    s.match(/[A-Za-z\u00C0-\u024F\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F]/g) || []
  ).length
  if (hanCount === 0) return otherLetterCount >= 2
  return otherLetterCount >= 20 && hanCount * 3 < otherLetterCount
}

function topbarPrompt() {
  return (projects.spatial ? projects.prompt : currentSnapshot.context?.prompt || '').trim()
}

function getDisplayedUpPromptText(): string {
  const original = topbarPrompt()
  if (!original) return ''
  if (upPromptDisplayMode === 'translated') {
    const cached = upTranslationCache.get(original)
    if (cached) return cached
  }
  return original
}

const referenceMenu = createReferenceMenu(upPromptPopover, () => ({
  spatial: projects.spatial, question: projects.referenceKey, text: topbarPrompt(),
  authorized: projects.preferences.allowed,
}))

function renderUpPromptPopover() {
  if (referenceMenu()) return
  const promptText = topbarPrompt()
  if (promptText !== upTranslateLastPrompt) {
    upTranslateLastPrompt = promptText
    upPromptDisplayMode = 'original'
    upTranslateErrorText = ''
  }

  const translatable = needsChineseTranslation(promptText)
  const cachedTranslation = promptText ? upTranslationCache.get(promptText) : undefined
  const isTranslating = Boolean(promptText && upTranslatingPrompt === promptText)

  if (!translatable) {
    translateUpPromptBtn.hidden = true
    translateUpPromptBtn.disabled = true
  } else {
    translateUpPromptBtn.hidden = false
    if (isTranslating) {
      translateUpPromptBtn.disabled = true
      translateUpPromptBtn.textContent = '翻译中…'
    } else if (cachedTranslation) {
      translateUpPromptBtn.disabled = false
      translateUpPromptBtn.textContent = upPromptDisplayMode === 'translated' ? '查看原文' : '查看译文'
    } else {
      translateUpPromptBtn.disabled = false
      translateUpPromptBtn.textContent = '一键翻译'
    }
  }

  if (upTranslateErrorText && translatable) {
    upPromptTranslateError.hidden = false
    upPromptTranslateError.textContent = upTranslateErrorText
  } else {
    upPromptTranslateError.hidden = true
    upPromptTranslateError.textContent = ''
  }

  const displayText = getDisplayedUpPromptText()
  upPromptPopoverBody.textContent = displayText || '当前页面未获取到 User Prompt'
  upPromptPopoverBody.classList.toggle('is-empty', !promptText)
}

function syncAnnotationIfAuto() {
  if (!activeDraft.overrides.annotationManuallyEdited) {
    updateOutputFieldsUI(true)
  }
}

function summarizeCard(card: ProblemCard): string {
  const parts: string[] = []
  if (card.frames.length) parts.push(`${card.frames.length}帧`)
  if (card.timeRange.trim()) parts.push(card.timeRange.trim())
  if (card.description.trim()) parts.push(card.description.trim())
  return parts.join(' · ') || '空白卡片'
}

async function handleExtractFramesForCard(card: ProblemCard, rawInput: string, inputBox?: HTMLInputElement) {
  const parsed = parseDiscreteFrameInput(rawInput)
  card.frameInputError = parsed.error || undefined
  if (!parsed.frames.length) {
    await saveDraft(activeDraft)
    renderCards()
    return
  }

  let meta: SyncedVideoMeta | undefined
  try {
    meta = await ensureVideoSynced()
  } catch (err: any) {
    card.frameInputError = err?.message || '无法提取视频帧，请检查本地服务与视频源'
    await saveDraft(activeDraft)
    renderCards()
    return
  }
  if (!meta) {
    card.frameInputError = '当前页面未检测到可提取帧的 MP4 视频源'
    await saveDraft(activeDraft)
    renderCards()
    return
  }

  const cal = getEffectiveFrameOffset()
  // Merge existing frame numbers + newly requested discrete numbers (deduplicated, NEVER expanding intervals!)
  const existingMap = new Map(card.frames.map(f => [f.frame, f]))
  const needExtract = parsed.frames.filter(n => !existingMap.has(n))

  try {
    if (needExtract.length > 0) {
      const res = await extractFramesApi(meta.role, meta.key, needExtract, cal.offset)
      for (const item of res.frames) {
        existingMap.set(item.frame, item)
      }
      if (res.invalid.length > 0) {
        const invMsg = res.invalid.map(x => `#${x.frame}: ${x.reason}`).join('；')
        card.frameInputError = card.frameInputError ? `${card.frameInputError}；${invMsg}` : invMsg
      }
    } else if (!parsed.error) {
      card.frameInputError = undefined
    }

    card.frames = [...existingMap.values()].sort((a, b) => a.decodedFrame - b.decodedFrame)
    card.rangeManuallyEdited = false
    card.timeRange = computeTimeRangeFromFrames(card.frames)
    syncAnnotationIfAuto()
    if (inputBox && !card.frameInputError) {
      inputBox.value = ''
    }
    await saveDraft(activeDraft)
    renderCards()
  } catch (err: any) {
    card.frameInputError = err?.message || '提取指定帧失败'
    await saveDraft(activeDraft)
    renderCards()
  }
}

function renderCardVerdictCard(card: ProblemCard, index: number): HTMLElement | null {
  const v = card.verdict
  if (!v) return null

  const box = document.createElement('div')
  box.className = 'detect-card verdict-detect-card'
  box.dataset.status = v.status

  const head = document.createElement('div')
  head.className = 'detect-card-head'

  const title = document.createElement('span')
  title.className = 'detect-card-title'

  const tag = document.createElement('span')
  tag.className = 'detect-status-tag'
  tag.dataset.tone = v.status

  const body = document.createElement('div')
  body.className = 'detect-card-body'

  if (v.status === 'report') {
    title.textContent = `问题 ${index + 1} · ${v.ruleId} ${v.dimension}-${v.subtype}（${v.severity}）`
    tag.textContent = '已匹配'
    body.textContent = `规范描述：${v.normalizedDescription}`
  } else if (v.status === 'ignore') {
    title.textContent = `问题 ${index + 1} · 规则检测`
    tag.textContent = '无需上报'
    body.textContent = v.note || '属于规则允许的正常表现或未达上报门槛'
  } else {
    title.textContent = `问题 ${index + 1} · 规则检测`
    tag.textContent = '待确认'
    body.textContent = v.note || '请补充描述或在下方手动选定合法规则与严重程度'
  }

  head.append(title, tag)
  box.append(head, body)

  if (v.status === 'report' && v.note) {
    const reminder = document.createElement('div')
    reminder.className = 'verdict-reminder'
    const icon = makeIcon(ICON_ALERT, 'ui-icon ui-icon-xs', '1.6')
    const txt = document.createElement('span')
    txt.textContent = `核对提醒：${v.note}`
    reminder.append(icon, txt)
    box.append(reminder)
  }

  // Allow human override / confirmation strictly within legal V4 (ruleId + allowedSeverities)
  if (ruleCategories.length > 0 && (v.status === 'confirm' || v.status === 'ignore')) {
    const row = document.createElement('div')
    row.className = 'manual-rule-row'
    const ruleSel = document.createElement('select')
    ruleSel.add(new Option('人工指定合法规则分类…', ''))
    for (const r of ruleCategories) {
      ruleSel.add(new Option(`${r.id} ${r.dimension}-${r.subtype}`, r.id, false, r.id === v.ruleId))
    }
    const sevSel = document.createElement('select')
    const populateSev = (rid: string, currentSev = '') => {
      sevSel.replaceChildren()
      const found = ruleCategories.find(r => r.id === rid)
      if (!found) {
        sevSel.add(new Option('严重程度', ''))
        sevSel.disabled = true
        return
      }
      sevSel.disabled = false
      for (const s of found.allowedSeverities) {
        sevSel.add(new Option(s, s, false, s === currentSev))
      }
    }
    populateSev(v.ruleId, v.severity)
    ruleSel.onchange = () => populateSev(ruleSel.value)

    const applyBtn = document.createElement('button')
    applyBtn.type = 'button'
    applyBtn.className = 'mini-btn'
    applyBtn.textContent = '确认归入结果'
    applyBtn.onclick = async () => {
      const found = ruleCategories.find(r => r.id === ruleSel.value)
      const sev = sevSel.value
      if (!found || !found.allowedSeverities.includes(sev)) return
      const cleanDesc = (v.normalizedDescription || card.description).replace(/\s+/g, ' ').trim().replace(/[；;。.]+$/, '')
      if (!cleanDesc) return
      card.verdict = {
        status: 'report',
        ruleId: found.id,
        dimension: found.dimension,
        subtype: found.subtype,
        severity: sev,
        normalizedDescription: cleanDesc,
        formattedLine: formatSingleAnnotationLine(found.dimension, found.subtype, sev, card.timeRange, cleanDesc),
        note: '',
      }
      await saveDraft(activeDraft)
      renderCards()
      syncAnnotationIfAuto()
    }
    row.append(ruleSel, sevSel, applyBtn)
    box.append(row)
  }

  return box
}

function renderCardVerdicts() {
  const frag = document.createDocumentFragment()
  let count = 0
  activeDraft.cards.forEach((card, index) => {
    const item = renderCardVerdictCard(card, index)
    if (item) {
      frag.append(item)
      count += 1
    }
  })

  if (count === 0) {
    const empty = document.createElement('div')
    empty.className = 'detect-card verdict-detect-card'
    empty.dataset.status = 'idle'
    const head = document.createElement('div')
    head.className = 'detect-card-head'
    const title = document.createElement('span')
    title.className = 'detect-card-title'
    title.textContent = '问题规则检测'
    const tag = document.createElement('span')
    tag.className = 'detect-status-tag'
    tag.dataset.tone = 'idle'
    tag.textContent = '待检测'
    head.append(title, tag)
    const body = document.createElement('div')
    body.className = 'detect-card-body'
    body.textContent = '填写问题描述并点击「生成标注结果」后在此展示逐条规则判定'
    empty.append(head, body)
    frag.append(empty)
  }

  cardVerdictsContainer.replaceChildren(frag)
}

function updateCardCountBadge() {
  const filledCount = activeDraft.cards.filter(
    c => c.description.trim().length > 0 || c.frames.length > 0,
  ).length
  cardCountBadge.hidden = filledCount === 0
  cardCountBadge.textContent = filledCount > 0 ? String(filledCount) : ''
}

function renderCards() {
  const cards = activeDraft.cards
  updateCardCountBadge()

  const liveVideo = getSelectedPageVideo()
  const hasLiveFrame = liveVideo !== undefined && liveVideo.uiFrame !== null && Number.isInteger(liveVideo.uiFrame)

  const frag = document.createDocumentFragment()

  cards.forEach((card, index) => {
    const isPristineSingle =
      cards.length === 1 && !card.description.trim() && card.frames.length === 0 && !card.verdict
    const elCard = document.createElement('article')
    elCard.className =
      'problem-card' +
      (card.collapsed ? ' is-collapsed' : '') +
      (isPristineSingle ? ' is-pristine' : '')
    elCard.dataset.cardId = card.id

    // Compact Composer Header
    const head = document.createElement('div')
    head.className = 'problem-card-head'

    const foldBtn = document.createElement('button')
    foldBtn.type = 'button'
    foldBtn.className = 'card-fold-btn'
    foldBtn.setAttribute('aria-expanded', card.collapsed ? 'false' : 'true')
    const chev = document.createElement('span')
    chev.className = 'card-chevron'
    chev.append(makeIcon(ICON_CHEVRON_DOWN, 'ui-icon ui-icon-xs', '1.7'))
    const title = document.createElement('span')
    title.className = 'card-title'
    title.textContent = `问题 ${index + 1}`
    const summary = document.createElement('span')
    summary.className = 'card-summary'
    summary.textContent = card.collapsed ? summarizeCard(card) : ''
    foldBtn.append(chev, title, summary)
    foldBtn.onclick = async () => {
      card.collapsed = !card.collapsed
      elCard.classList.toggle('is-collapsed', card.collapsed)
      foldBtn.setAttribute('aria-expanded', card.collapsed ? 'false' : 'true')
      summary.textContent = card.collapsed ? summarizeCard(card) : ''
      await saveDraft(activeDraft)
    }
    head.append(foldBtn)

    if (card.verdict) {
      const pill = document.createElement('span')
      pill.className = 'verdict-pill'
      pill.dataset.status = card.verdict.status
      pill.textContent =
        card.verdict.status === 'report'
          ? `${card.verdict.subtype}（${card.verdict.severity}）`
          : card.verdict.status === 'ignore'
            ? '无需上报'
            : '待确认'
      head.append(pill)
    }

    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'card-del-btn'
    const delLabel = cards.length > 1 ? `删除问题 ${index + 1}` : `重置问题 ${index + 1}`
    delBtn.title = delLabel
    delBtn.setAttribute('aria-label', delLabel)
    delBtn.append(makeIcon(ICON_CLOSE, 'ui-icon ui-icon-xs', '1.7'))
    delBtn.onclick = async () => {
      if (activeDraft.cards.length > 1) {
        activeDraft.cards = activeDraft.cards.filter(c => c.id !== card.id)
      } else {
        activeDraft.cards = [createBlankCard()]
      }
      await saveDraft(activeDraft)
      renderCards()
      syncAnnotationIfAuto()
    }
    head.append(delBtn)
    elCard.append(head)

    // Unified Composer Body (Auto-grow frameless description + inline filmstrip + bottom toolbar)
    const bodyWrap = document.createElement('div')
    bodyWrap.className = 'problem-card-body-wrap'
    const body = document.createElement('div')
    body.className = 'problem-card-body'

    const descArea = document.createElement('textarea')
    descArea.id = `desc-${card.id}`
    descArea.className = 'desc-textarea'
    descArea.rows = 2
    descArea.setAttribute('aria-label', `问题 ${index + 1} 描述`)
    descArea.placeholder = '描述观察到的实际问题现象…'
    descArea.value = card.description
    descArea.oninput = () => {
      card.description = descArea.value
      autoSizeTextarea(descArea)
      updateCardCountBadge()
      elCard.classList.toggle(
        'is-pristine',
        activeDraft.cards.length === 1 && !card.description.trim() && card.frames.length === 0 && !card.verdict,
      )
      void saveDraft(activeDraft)
    }
    body.append(descArea)

    if (card.frameInputError) {
      const errEl = document.createElement('div')
      errEl.className = 'inline-error composer-inline-error'
      errEl.textContent = card.frameInputError
      body.append(errEl)
    }

    if (card.frames.length > 0) {
      const grid = document.createElement('div')
      grid.className = 'thumb-grid'
      card.frames.forEach((f, fIdx) => {
        const item = document.createElement('div')
        item.className = 'thumb-item'
        item.tabIndex = 0
        item.setAttribute('role', 'button')
        item.setAttribute('aria-label', `预览佐证帧 #${f.frame} (${f.seconds.toFixed(2)}秒)`)
        item.title = `点击查看大图 · 帧 #${f.frame} (${f.seconds.toFixed(3)}s)`
        const img = document.createElement('img')
        img.src = f.thumb
        img.alt = `帧 #${f.frame}`
        const cap = document.createElement('span')
        cap.className = 'thumb-caption'
        cap.textContent = `#${f.frame} · ${f.seconds.toFixed(2)}s`
        const rm = document.createElement('button')
        rm.type = 'button'
        rm.className = 'thumb-remove'
        rm.title = `删除佐证帧 #${f.frame}`
        rm.setAttribute('aria-label', `删除佐证帧 #${f.frame}`)
        rm.append(makeIcon(ICON_CLOSE, 'ui-icon ui-icon-xs', '1.8'))
        rm.onclick = async ev => {
          ev.stopPropagation()
          card.frames = card.frames.filter(x => x.frame !== f.frame)
          card.rangeManuallyEdited = false
          card.timeRange = computeTimeRangeFromFrames(card.frames)
          syncAnnotationIfAuto()
          await saveDraft(activeDraft)
          renderCards()
        }
        item.onclick = () => void openLightbox(card.id, fIdx)
        item.onkeydown = ev => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault()
            void openLightbox(card.id, fIdx)
          }
        }
        item.append(img, cap, rm)
        grid.append(item)
      })
      body.append(grid)
    }

    // Bottom Composer Toolbar: Tactile Add-Frame Button (left) + Quiet Read-Only Range Metadata (right)
    const toolbar = document.createElement('div')
    toolbar.className = 'composer-toolbar'

    const addCurrentBtn = document.createElement('button')
    addCurrentBtn.type = 'button'
    addCurrentBtn.className = 'quick-frame-btn'
    addCurrentBtn.append(makeIcon(ICON_PLUS, 'ui-icon ui-icon-xs quick-frame-icon', '1.8'))
    const quickFrameLabel = document.createElement('span')
    quickFrameLabel.className = 'quick-frame-label'
    if (hasLiveFrame) {
      addCurrentBtn.disabled = false
      quickFrameLabel.textContent = `添加当前帧 #${liveVideo!.uiFrame}`
      addCurrentBtn.dataset.liveFrame = String(liveVideo!.uiFrame)
      addCurrentBtn.title = `提取网页播放器当前第 #${liveVideo!.uiFrame} 帧作为佐证帧`
    } else {
      addCurrentBtn.disabled = true
      quickFrameLabel.textContent = '等待当前帧…'
      addCurrentBtn.title = '请先在网页视频播放器定位到目标帧'
    }
    addCurrentBtn.append(quickFrameLabel)
    addCurrentBtn.onclick = () => {
      const lf = addCurrentBtn.dataset.liveFrame
      if (lf !== undefined) {
        void handleExtractFramesForCard(card, lf)
      }
    }

    const rangeMeta = document.createElement('div')
    rangeMeta.className = 'frame-range-meta' + (card.timeRange ? '' : ' is-empty')
    rangeMeta.setAttribute('aria-readonly', 'true')
    rangeMeta.title = card.timeRange
      ? `已选 ${card.frames.length} 张佐证帧，自动换算问题范围：${card.timeRange}`
      : '添加佐证帧后自动计算问题范围'
    if (card.frames.length > 0) {
      const cnt = document.createElement('span')
      cnt.className = 'frame-range-count'
      cnt.textContent = `${card.frames.length}帧 ·`
      rangeMeta.append(cnt)
    }
    const rangeMetaValue = document.createElement('span')
    rangeMetaValue.className = 'frame-range-value'
    rangeMetaValue.textContent = card.timeRange || '未选帧'
    rangeMeta.append(rangeMetaValue)

    toolbar.append(addCurrentBtn, rangeMeta)
    body.append(toolbar)

    bodyWrap.append(body)
    elCard.append(bodyWrap)

    frag.append(elCard)
  })

  cardsContainer.replaceChildren(frag)
  cardsContainer.querySelectorAll<HTMLTextAreaElement>('.desc-textarea').forEach(autoSizeTextarea)
  renderCardVerdicts()
}

async function openLightbox(cardId: string, frameIdx: number) {
  const card = activeDraft.cards.find(c => c.id === cardId)
  if (!card || !card.frames[frameIdx]) return
  lightboxState = { cardId, index: frameIdx }
  const target = card.frames[frameIdx]

  lightboxModal.hidden = false
  lightboxImg.src = target.thumb
  lightboxTitle.textContent = `帧 #${target.frame} · ${target.seconds.toFixed(3)}s · 正在加载原图…`
  lightboxPrev.disabled = frameIdx <= 0
  lightboxNext.disabled = frameIdx >= card.frames.length - 1

  const meta = getSelectedVideoMeta()
  if (!meta) {
    lightboxTitle.textContent = `帧 #${target.frame} · ${target.seconds.toFixed(3)}s`
    return
  }
  try {
    const cal = getEffectiveFrameOffset()
    const full = await fetchFullFrameApi(meta.role, meta.key, target.frame, cal.offset)
    if (lightboxState?.cardId === cardId && lightboxState?.index === frameIdx) {
      lightboxImg.src = full.image
      lightboxTitle.textContent = `帧 #${full.frame} · ${full.seconds.toFixed(3)}s · ${full.width}×${full.height}`
    }
  } catch {
    lightboxTitle.textContent = `帧 #${target.frame} · ${target.seconds.toFixed(3)}s`
  }
}

lightboxPrev.onclick = () => {
  if (lightboxState && lightboxState.index > 0) {
    void openLightbox(lightboxState.cardId, lightboxState.index - 1)
  }
}
lightboxNext.onclick = () => {
  if (lightboxState) {
    void openLightbox(lightboxState.cardId, lightboxState.index + 1)
  }
}
lightboxClose.onclick = () => {
  lightboxModal.hidden = true
  lightboxState = null
}
lightboxModal.onclick = ev => {
  if (ev.target === lightboxModal) {
    lightboxModal.hidden = true
    lightboxState = null
  }
}
window.addEventListener('keydown', ev => {
  if (!lightboxModal.hidden) {
    if (ev.key === 'Escape') lightboxClose.click()
    else if (ev.key === 'ArrowLeft') lightboxPrev.click()
    else if (ev.key === 'ArrowRight') lightboxNext.click()
  }
})

// Generate / Stop Single-Model AI Annotation
function syncGenerateButtonState() {
  consentBar.hidden = apiConsent
  consentCheckbox.checked = apiConsent

  const job = inflightJob?.questionKey === activeQuestionKey ? inflightJob : null
  generateBtn.disabled = !!job?.stopping
  paintGeneration(generateBtn, generateBtnLabel, job)
}

function showRunFeedback(text: string, tone: 'neutral' | 'ok' | 'error' = 'neutral') {
  if (!text) {
    runFeedback.hidden = true
    return
  }
  runFeedback.hidden = false
  runFeedback.dataset.tone = tone
  runFeedback.textContent = text
}

function renderLastMetricsBanner() {
  const m = activeDraft.lastRunMetrics
  if (!m) {
    runFeedback.hidden = true
    return
  }
  showRunFeedback(generationMetrics(m.modelLabel, m.elapsedSeconds, m.totalTokens, m.cachedTokens, m.costYuan), 'ok')
}

function normalizeAudioInspection(raw: any, source: string): AudioInspectionResult {
  if (!raw || typeof raw !== 'object') {
    return {
      source,
      status: 'unavailable',
      issues: [],
      suspected: [],
      confirmedText: '',
      displayText: '未获取到生成视频，未执行音频基础检测',
    }
  }
  return {
    source,
    status: raw.status || 'unavailable',
    issues: Array.isArray(raw.issues) ? raw.issues : [],
    suspected: Array.isArray(raw.suspected) ? raw.suspected : [],
    confirmedText: String(raw.confirmedText || ''),
    displayText: String(raw.displayText || '未发现明确的基础音频质量问题'),
  }
}

function normalizeUpConflictInspection(raw: any, sourcePrompt: string): UpConflictInspectionResult {
  if (!raw || typeof raw !== 'object') {
    return {
      sourcePrompt,
      status: sourcePrompt ? 'pass' : 'unavailable',
      hasConflict: false,
      summary: '',
      displayText: sourcePrompt ? '未发现明显的UP冲突' : '当前页面未获取到UP，未执行UP冲突检测',
    }
  }
  const status = raw.status === 'issue' || raw.status === 'pass' || raw.status === 'unavailable'
    ? raw.status
    : (raw.hasConflict ? 'issue' : 'pass')
  return {
    sourcePrompt,
    status,
    hasConflict: Boolean(raw.hasConflict || status === 'issue'),
    summary: String(raw.summary || ''),
    displayText: String(
      raw.displayText ||
        (status === 'issue'
          ? `检测到疑似 UP 冲突：${raw.summary || ''}`
          : status === 'unavailable'
            ? '当前页面未获取到UP，未执行UP冲突检测'
            : '未发现明显的UP冲突'),
    ),
  }
}

async function startLocalVideoQualityCheck(
  targetQuestionKey: string,
  targetEpoch: number,
  video: PageVideo | undefined,
  source: string,
) {
  // Cancel any prior local CV job before launching a new one
  if (inflightVqJob) {
    const prev = inflightVqJob
    prev.abort.abort()
    if (prev.jobId) void stopVideoQualityApi(prev.jobId).catch(() => {})
    inflightVqJob = null
  }

  if (!video?.src) {
    const unavailableRes: VideoQualityInspectionResult = {
      source: '',
      status: 'unavailable',
      summary: '当前页面未获取到可检测的视频源',
      anomalies: [],
    }
    if (activeQuestionKey === targetQuestionKey && clearEpoch === targetEpoch) {
      activeDraft.videoQualityInspection = unavailableRes
      await saveDraft(activeDraft)
      renderVideoQualitySection()
    }
    return
  }

  const abort = new AbortController()
  const jobId = `vq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  const jobState = {
    jobId,
    questionKey: targetQuestionKey,
    epoch: targetEpoch,
    abort,
    progress: 2,
    stage: '准备本地视频缓存…',
  }
  inflightVqJob = jobState
  renderVideoQualitySection()

  const persistVqResult = async (result: VideoQualityInspectionResult) => {
    if (activeQuestionKey === targetQuestionKey && clearEpoch === targetEpoch) {
      videoQualityCollapsed = false
      activeDraft.videoQualityInspection = result
      await saveDraft(activeDraft)
      renderVideoQualitySection()
    } else if (activeQuestionKey !== targetQuestionKey) {
      const bg = await loadDraft(targetQuestionKey)
      bg.videoQualityInspection = result
      await saveDraft(bg)
    }
  }

  try {
    let synced = syncedVideos.get(video.src)
    if (!synced) {
      jobState.stage = '同步本地视频缓存…'
      jobState.progress = 5
      renderVideoQualitySection()
      synced = await syncVideoToBackend(video.src, video.role)
      syncedVideos.set(video.src, synced)
    }
    if (abort.signal.aborted) return

    let status = await startVideoQualityApi({ role: synced.role, key: synced.key }, jobId, abort.signal)
    while (status.phase === 'running') {
      if (abort.signal.aborted) return
      jobState.progress = Math.max(jobState.progress, Number(status.progress || 0))
      if (status.stage) jobState.stage = status.stage
      renderVideoQualitySection()
      await new Promise<void>(resolve => {
        const t = window.setTimeout(resolve, 220)
        abort.signal.addEventListener('abort', () => {
          window.clearTimeout(t)
          resolve()
        }, { once: true })
      })
      if (abort.signal.aborted) return
      status = await getVideoQualityStatusApi(status.jobId || jobId, abort.signal)
    }

    if (abort.signal.aborted || status.phase === 'cancelled') return

    if (status.phase === 'error' || !status.result) {
      await persistVqResult({
        source,
        status: 'error',
        summary: status.error || '本地视频画面质量检测失败',
        error: status.error || '本地视频画面质量检测失败',
        anomalies: [],
      })
      return
    }

    const raw = status.result
    await persistVqResult({
      source,
      status: raw.status || 'pass',
      summary: raw.summary || '检测完成，未发现明显画面质量异常。',
      anomalies: Array.isArray(raw.anomalies) ? raw.anomalies : [],
      stats: raw.stats,
      elapsedSeconds: raw.elapsedSeconds,
      cached: raw.cached,
    })
  } catch (err: any) {
    if (abort.signal.aborted) return
    const msg = err?.message || String(err)
    await persistVqResult({
      source,
      status: 'error',
      summary: msg,
      error: msg,
      anomalies: [],
    })
  } finally {
    if (inflightVqJob === jobState) {
      inflightVqJob = null
    }
    renderVideoQualitySection()
  }
}

async function startOrStopGeneration() {
  // If currently generating on this question -> Stop immediately!
  if (inflightJob && inflightJob.questionKey === activeQuestionKey) {
    const job = inflightJob
    job.stopping = true
    syncGenerateButtonState()
    job.abort.abort()
    void stopGenerationApi(job.requestId).catch(() => {})
    if (inflightVqJob && inflightVqJob.questionKey === activeQuestionKey) {
      const vq = inflightVqJob
      vq.abort.abort()
      void stopVideoQualityApi(vq.jobId).catch(() => {})
      inflightVqJob = null
      renderVideoQualitySection()
    }
    return
  }

  const filledCards = activeDraft.cards.filter(c => c.description.trim().length > 0)
  const runAudioCheck = audioCheckEnabled
  const runUpConflictCheck = upConflictCheckEnabled
  const runVideoQualityCheck = videoQualityCheckEnabled
  const upPromptText = String(currentSnapshot.context?.prompt || '').trim()
  const video = generatedVideo()
  const vqVideo = getTargetVideoForQuality()
  const source = generatedVideoSrc()
  const vqSource = vqVideo?.src || ''
  const targetQuestionKey = activeQuestionKey
  const targetEpoch = clearEpoch

  // If ONLY local video quality check is active (0 cards, audio OFF, UP conflict OFF),
  // run purely locally with ZERO AI calls and WITHOUT requiring external API consent!
  if (!filledCards.length && !runAudioCheck && !runUpConflictCheck) {
    if (runVideoQualityCheck && vqVideo?.src) {
      showRunFeedback('已关闭音频基础检测与UP冲突检测，正在仅执行本地视频画面质量检测（不消耗模型额度）', 'neutral')
      void startLocalVideoQualityCheck(targetQuestionKey, targetEpoch, vqVideo, vqSource)
      return
    }
    showRunFeedback('已关闭音频基础检测与UP冲突检测，请在问题卡片中填写观察到的问题描述后再生成', 'error')
    return
  }

  if (!apiConsent) {
    consentBar.hidden = false
    showRunFeedback('调用外部模型前，请先勾选上方外部 API 数据处理授权确认', 'error')
    return
  }

  if (!filledCards.length && !(runAudioCheck && video?.src) && !(runUpConflictCheck && upPromptText)) {
    if (runVideoQualityCheck && vqVideo?.src) {
      showRunFeedback('正在仅执行本地视频画面质量检测（不消耗模型额度）', 'neutral')
      void startLocalVideoQualityCheck(targetQuestionKey, targetEpoch, vqVideo, vqSource)
      return
    }
    showRunFeedback('请在问题卡片中填写观察到的问题描述，或等待视频与UP加载完成', 'error')
    return
  }

  // Launch independent local CV video quality check in parallel if enabled (completely decoupled from AI!)
  if (runVideoQualityCheck) {
    void startLocalVideoQualityCheck(targetQuestionKey, targetEpoch, vqVideo, vqSource)
  }

  // Cancel any stale background job if user started a brand new run
  if (inflightJob) {
    const prev = inflightJob
    prev.abort.abort()
    void stopGenerationApi(prev.requestId).catch(() => {})
    window.clearInterval(prev.tickTimer)
    inflightJob = null
  }

  generateBtn.disabled = true
  showRunFeedback(runAudioCheck ? '正在准备同步视频资源…' : '正在准备检测请求…')
  let meta = getSelectedVideoMeta()
  let audioVideo: { role: 'generated'; key: string } | null = null
  try {
    // Frames may come from a reference clip. Basic audio check always targets the generated clip.
    if (filledCards.some(c => c.frames.length > 0) && !meta) {
      try {
        meta = await ensureVideoSynced()
      } catch (err: any) {
        showRunFeedback(err?.message || '佐证帧视频索引未就绪', 'error')
        return
      }
    }

    if (runAudioCheck && video?.src) {
      try {
        const cached = syncedVideos.get(video.src)
        const generated = cached?.role === 'generated' ? cached : await syncVideoToBackend(video.src, video.role)
        syncedVideos.set(video.src, generated)
        if (generated.role === 'generated') {
          audioVideo = { role: 'generated', key: generated.key }
        }
      } catch {
        // Keep visual/card generation usable even if generated video cannot be synced for audio check.
      }
    }
    if (targetQuestionKey !== activeQuestionKey || targetEpoch !== clearEpoch || (runAudioCheck && source !== generatedVideoSrc())) return
  } finally {
    syncGenerateButtonState()
  }

  const cal = getEffectiveFrameOffset()
  const reqId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  const abort = new AbortController()

  inflightJob = {
    requestId: reqId,
    questionKey: targetQuestionKey,
    epoch: targetEpoch,
    abort,
    startedAt: Date.now(),
    stopping: false,
    runAudioCheck,
    runUpConflictCheck,
    tickTimer: window.setInterval(() => syncGenerateButtonState(), 200),
  }
  syncGenerateButtonState()
  if (runAudioCheck) {
    renderAudioInspectionSection(true)
  }
  if (runUpConflictCheck) {
    renderUpConflictSection(true)
  }
  const extraChecks: string[] = []
  if (runAudioCheck) extraChecks.push('音频基础检测')
  if (runUpConflictCheck) extraChecks.push('UP冲突检测')
  showRunFeedback(
    filledCards.length
      ? (extraChecks.length
          ? `正在匹配 ${filledCards.length} 张问题卡片，并顺带执行${extraChecks.join('与')}…`
          : `正在匹配 ${filledCards.length} 张问题卡片…`)
      : `正在执行${extraChecks.join('与')}…`,
  )

  try {
    // Unified single-model endpoint:
    // - Cards, audio check (if toggled ON), and UP conflict check (if toggled ON) all execute in ONE AI call.
    const payload: Record<string, any> = {
      requestId: reqId,
      modelKey: backendConfig?.activeModel || undefined,
      upPrompt: upPromptText,
      checkUpConflict: runUpConflictCheck,
      cards: filledCards.map(c => ({
        cardId: c.id,
        timeRange: c.timeRange.trim(),
        description: c.description.trim(),
        frames: c.frames.map(f => f.frame),
        video:
          c.frames.length > 0 && meta
            ? { role: meta.role, key: meta.key, frameOffset: cal.offset }
            : null,
      })),
    }
    if (runAudioCheck) {
      payload.audioVideo = audioVideo
    }

    const res = await generateAnnotationApi(
      payload,
      abort.signal,
      backendConfig?.timeout || 60,
      backendConfig?.maxRetries ?? 1,
    )

    if (res?.cancelled || abort.signal.aborted) {
      if (activeQuestionKey === targetQuestionKey) {
        showRunFeedback('已手动停止生成', 'neutral')
      }
      return
    }

    const audioInspection = runAudioCheck ? normalizeAudioInspection(res.audioInspection, source) : undefined
    const upConflictInspection = runUpConflictCheck
      ? normalizeUpConflictInspection(res.upConflict, upPromptText)
      : undefined

    if (!filledCards.length) {
      const hasAiRun = Number(res.attempts || 0) > 0
      const standaloneMetrics = hasAiRun
        ? {
            modelLabel: res.modelLabel || res.modelId || 'AI',
            elapsedSeconds: Number(res.elapsedSeconds || 0),
            totalTokens: Number(res.usage?.total_tokens || 0),
            cachedTokens: Number(res.usage?.cached_tokens || 0),
            costYuan: res.costYuan ?? null,
            attempts: Number(res.attempts || 1),
          }
        : undefined

      if (activeQuestionKey === targetQuestionKey && clearEpoch === targetEpoch) {
        if (audioInspection) activeDraft.audioInspection = audioInspection
        if (upConflictInspection) activeDraft.upConflictInspection = upConflictInspection
        if (standaloneMetrics) activeDraft.lastRunMetrics = standaloneMetrics
        if (audioInspection) {
          activeDraft.overrides.annotationManuallyEdited = false
          activeDraft.overrides.annotationResult = buildMergedAnnotationText(
            activeDraft.cards,
            audioCheckEnabled ? activeDraft.audioInspection : undefined,
          )
        }
        await saveDraft(activeDraft)
        updateOutputFieldsUI(false)
        if (standaloneMetrics) {
          renderLastMetricsBanner()
        } else {
          showRunFeedback('基础检测已完成（本地检测，未消耗模型额度）', 'ok')
        }
      } else if (activeQuestionKey !== targetQuestionKey) {
        const backgroundDraft = await loadDraft(targetQuestionKey)
        if (audioInspection) backgroundDraft.audioInspection = audioInspection
        if (upConflictInspection) backgroundDraft.upConflictInspection = upConflictInspection
        if (standaloneMetrics) backgroundDraft.lastRunMetrics = standaloneMetrics
        if (audioInspection) {
          backgroundDraft.overrides.annotationManuallyEdited = false
          backgroundDraft.overrides.annotationResult = buildMergedAnnotationText(
            backgroundDraft.cards,
            audioInspection,
          )
        }
        await saveDraft(backgroundDraft)
      }
      return
    }

    const verdictMap = new Map<string, CardAiVerdict>()
    for (const item of res.results || []) {
      verdictMap.set(String(item.cardId), {
        status: item.status,
        ruleId: item.ruleId || '',
        dimension: item.dimension || '',
        subtype: item.subtype || '',
        severity: item.severity || '',
        normalizedDescription: item.normalizedDescription || '',
        formattedLine: item.formattedLine || '',
        note: item.note || '',
      })
    }

    const metrics = {
      modelLabel: res.modelLabel || res.modelId || 'AI',
      elapsedSeconds: Number(res.elapsedSeconds || 0),
      totalTokens: Number(res.usage?.total_tokens || 0),
      cachedTokens: Number(res.usage?.cached_tokens || 0),
      costYuan: res.costYuan ?? null,
      attempts: Number(res.attempts || 1),
    }

    // Strict isolation: NEVER overwrite a newly switched question's activeDraft or UI!
    if (activeQuestionKey === targetQuestionKey && clearEpoch === targetEpoch) {
      for (const card of activeDraft.cards) {
        if (verdictMap.has(card.id)) {
          card.verdict = verdictMap.get(card.id)
        } else if (!card.description.trim()) {
          card.verdict = undefined
        }
      }
      if (audioInspection) {
        activeDraft.audioInspection = audioInspection
      }
      if (upConflictInspection) {
        activeDraft.upConflictInspection = upConflictInspection
      }
      activeDraft.lastRunMetrics = metrics
      // Reset manual annotation flag on fresh explicit generation so new AI result displays immediately
      activeDraft.overrides.annotationManuallyEdited = false
      activeDraft.overrides.annotationResult = buildMergedAnnotationText(
        activeDraft.cards,
        getActiveAudioForOutput(activeDraft),
      )
      await saveDraft(activeDraft)
      renderCards()
      updateOutputFieldsUI(false)
      renderLastMetricsBanner()
    } else if (activeQuestionKey !== targetQuestionKey) {
      // Save quietly into the original question's isolated draft in storage without touching current UI!
      const backgroundDraft = await loadDraft(targetQuestionKey)
      let matched = false
      for (const card of backgroundDraft.cards) {
        if (verdictMap.has(card.id)) {
          card.verdict = verdictMap.get(card.id)
          matched = true
        }
      }
      if (matched) {
        if (audioInspection) {
          backgroundDraft.audioInspection = audioInspection
        }
        if (upConflictInspection) {
          backgroundDraft.upConflictInspection = upConflictInspection
        }
        backgroundDraft.lastRunMetrics = metrics
        backgroundDraft.overrides.annotationManuallyEdited = false
        backgroundDraft.overrides.annotationResult = buildMergedAnnotationText(
          backgroundDraft.cards,
          audioInspection ?? backgroundDraft.audioInspection,
        )
        await saveDraft(backgroundDraft)
      }
    }
  } catch (err: any) {
    if (activeQuestionKey === targetQuestionKey) {
      const stopped = abort.signal.aborted || String(err?.message || '').includes('已停止')
      showRunFeedback(stopped ? '已手动停止生成' : err?.message || String(err), stopped ? 'neutral' : 'error')
    }
  } finally {
    if (inflightJob?.requestId === reqId) {
      window.clearInterval(inflightJob.tickTimer)
      inflightJob = null
    }
    syncGenerateButtonState()
    renderAudioInspectionSection(
      Boolean(inflightJob && inflightJob.questionKey === activeQuestionKey && inflightJob.runAudioCheck),
    )
    renderUpConflictSection(
      Boolean(inflightJob && inflightJob.questionKey === activeQuestionKey && inflightJob.runUpConflictCheck),
    )
  }
}

// Page Snapshot & Question Switching
async function applySnapshot(snap: PageSnapshot) {
  if (projects.spatial) return
  currentSnapshot = snap
  if (snap.status !== 'READY' || !snap.questionKey) {
    updateTopbarInPlace()
    updateOutputFieldsUI(true)
    return
  }

  const videos = snap.videos || []
  const nextKey = snap.questionKey

  if (nextKey !== activeQuestionKey) {
    activeQuestionKey = nextKey
    const epoch = ++clearEpoch
    clearConfirmArmed = false
    clearQuestionBtn.classList.remove('confirming')
    clearQuestionBtn.textContent = '清空本题'
    lightboxClose.click()
    videoQualityCollapsed = false
    videoSyncError = ''
    videoSyncStage = ''
    videoSyncPercent = 0
    const nextDraft = await loadDraft(nextKey, chooseDefaultVideoIndex(videos))
    if (activeQuestionKey !== nextKey || epoch !== clearEpoch) return
    activeDraft = nextDraft
    if (activeDraft.selectedVideoIndex >= videos.length) {
      activeDraft.selectedVideoIndex = chooseDefaultVideoIndex(videos)
    }
    updateTopbarInPlace()
    renderCards()
    updateOutputFieldsUI(false)
    syncGenerateButtonState()
    if (activeDraft.lastRunMetrics) {
      renderLastMetricsBanner()
    } else {
      showRunFeedback('')
    }
    const selVideo = getSelectedPageVideo()
    if (selVideo?.src && !projects.spatial) {
      void ensureVideoSynced().catch(() => {})
    }
    return
  }

  // Same question: update metadata fields (if not manually overridden) & live frame button WITHOUT disturbing user typing!
  updateTopbarInPlace()
  updateOutputFieldsUI(true)
  const selVideo = getSelectedPageVideo()
  if (selVideo?.src && !syncedVideos.has(selVideo.src) && !videoSyncStage && !videoSyncError) {
    void ensureVideoSynced().catch(() => {})
  }
}

const projects = installProjects(() => void refreshPageSnapshot(), writeClipboardText, {
  progress: setProgressRing,
  modelQuickWrap,
  syncModel: cfg => syncQuickModelUI(cfg, true),
  update: () => updateOutputFieldsUI(true),
  reset: () => {
    setModelPopoverOpen(false)
    if (!projects.spatial) qualityActions.prepend(modelQuickWrap)
    syncQuickModelUI(currentModelConfig(), projects.spatial)
    setPackagePopoverOpen(false)
    setUpPromptPopoverOpen(false)
    clearConfirmArmed = false
    window.clearTimeout(clearConfirmTimer)
    clearQuestionBtn.classList.remove('confirming')
    clearQuestionBtn.textContent = '清空本题'
    const title = projects.spatial ? '空间一致性设置' : '模型配置、规则库与费用统计'
    openSettingsBtn.title = title
    openSettingsBtn.setAttribute('aria-label', title)
    if (!projects.spatial) updateTopbarInPlace()
    updateOutputFieldsUI(false)
  },
})
let scanSequence = 0
async function refreshPageSnapshot() {
  if (projects.spatial) return projects.refresh()
  const seq = ++scanSequence
  try {
    let winId: number | undefined
    try {
      const win = await chrome.windows.getCurrent()
      winId = win?.id
    } catch {
      winId = undefined
    }
    const snap: PageSnapshot = await chrome.runtime.sendMessage({ type: MSG_SCAN_PAGE, windowId: winId })
    if (snap && seq === scanSequence && !projects.spatial) await applySnapshot(snap)
  } catch {
    // Ignore transient worker wake delay
  }
}

// Wire Output Fields Editing & Independent Copy Buttons
for (const key of OUTPUT_KEYS) {
  const inputEl = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#out-${key}`)!
  inputEl.addEventListener('input', () => {
    const val = inputEl.value
    if (projects.spatial && key !== 'annotationResult') {
      const overrides = projects.overrides
      overrides[key] = val
      if (key === 'twentyPercent') overrides.twentyPercentManuallyEdited = !!val.trim()
      projects.saveOverrides()
      updateOutputFieldsUI()
      return
    }
    if (key === 'annotationResult') {
      activeDraft.overrides.annotationManuallyEdited = true
      activeDraft.overrides.annotationResult = val
    } else if (key === 'totalQuestions') {
      activeDraft.overrides.totalQuestions = val
      if (!activeDraft.overrides.twentyPercentManuallyEdited) {
        const calc = computeExactTwentyPercent(val)
        const twentyEl = document.querySelector<HTMLInputElement>('#out-twentyPercent')!
        twentyEl.value = calc
      }
    } else if (key === 'twentyPercent') {
      if (!val.trim()) {
        activeDraft.overrides.twentyPercentManuallyEdited = false
        delete activeDraft.overrides.twentyPercent
      } else {
        activeDraft.overrides.twentyPercentManuallyEdited = true
        activeDraft.overrides.twentyPercent = val
      }
    } else {
      activeDraft.overrides[key] = val
    }
    void saveDraft(activeDraft)
    updateOutputFieldsUI(true)
  })
}

document.querySelectorAll<HTMLButtonElement>('.copy-btn[data-copy]').forEach(btn => {
  let resetTimer = 0
  btn.onclick = async () => {
    const key = btn.dataset.copy as keyof EightOutputFields
    const inputEl = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#out-${key}`)!
    const content = inputEl.value
    if (!content.trim()) return

    let ok = false
    try {
      await navigator.clipboard.writeText(content)
      ok = true
    } catch {
      // Fallback copy
      const ta = document.createElement('textarea')
      ta.value = content
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.append(ta)
      ta.select()
      ok = document.execCommand('copy')
      ta.remove()
    }
    if (!ok) return

    window.clearTimeout(resetTimer)
    btn.classList.add('copied')
    btn.textContent = '✓ 已复制'
    resetTimer = window.setTimeout(() => {
      btn.classList.remove('copied')
      btn.textContent = '复制'
    }, 1400)
  }
})

syncAnnotationBtn.onclick = async () => {
  activeDraft.overrides.annotationManuallyEdited = false
  activeDraft.overrides.annotationResult = buildMergedAnnotationText(
    activeDraft.cards,
    getActiveAudioForOutput(activeDraft),
  )
  await saveDraft(activeDraft)
  updateOutputFieldsUI(false)
}

// Topbar & Section Buttons
addCardBtn.onclick = async () => {
  const newCard = createBlankCard()
  activeDraft.cards.push(newCard)
  await saveDraft(activeDraft)
  renderCards()
  const lastTextarea = cardsContainer.querySelector<HTMLTextAreaElement>(
    `article[data-card-id="${newCard.id}"] .desc-textarea`,
  )
  lastTextarea?.focus()
}

clearQuestionBtn.onclick = async () => {
  if (projects.spatial) return projects.clear()
  if (!clearConfirmArmed) {
    clearConfirmArmed = true
    clearQuestionBtn.classList.add('confirming')
    clearQuestionBtn.textContent = '确认清空?'
    window.clearTimeout(clearConfirmTimer)
    clearConfirmTimer = window.setTimeout(() => {
      clearConfirmArmed = false
      clearQuestionBtn.classList.remove('confirming')
      clearQuestionBtn.textContent = '清空本题'
    }, 2600)
    return
  }

  clearConfirmArmed = false
  window.clearTimeout(clearConfirmTimer)
  clearQuestionBtn.classList.remove('confirming')
  clearQuestionBtn.textContent = '清空本题'

  // Cancel in-flight request for this question if running
  if (inflightJob && inflightJob.questionKey === activeQuestionKey) {
    const job = inflightJob
    job.abort.abort()
    void stopGenerationApi(job.requestId).catch(() => {})
    window.clearInterval(job.tickTimer)
    inflightJob = null
    syncGenerateButtonState()
  }
  if (inflightVqJob && inflightVqJob.questionKey === activeQuestionKey) {
    const vq = inflightVqJob
    vq.abort.abort()
    void stopVideoQualityApi(vq.jobId).catch(() => {})
    inflightVqJob = null
  }

  const epoch = ++clearEpoch
  const defVid = chooseDefaultVideoIndex(currentSnapshot.videos || [])
  const cleared = await clearSingleQuestionDraft(activeQuestionKey, defVid)
  if (clearEpoch !== epoch) return
  activeDraft = cleared
  renderCards()
  updateOutputFieldsUI(false)
  showRunFeedback('已清空当前题目内容（其他题目的草稿不受影响）', 'neutral')
}

consentCheckbox.onchange = () => {
  apiConsent = consentCheckbox.checked
  void saveApiConsent(apiConsent)
  if (apiConsent) {
    consentBar.hidden = true
  }
}

audioCheckToggle.onchange = () => {
  audioCheckEnabled = audioCheckToggle.checked
  void saveAudioCheckEnabled(audioCheckEnabled)
  updateOutputFieldsUI(true)
}

upConflictToggle.onchange = () => {
  upConflictCheckEnabled = upConflictToggle.checked
  void saveUpConflictCheckEnabled(upConflictCheckEnabled)
  renderUpConflictSection(
    Boolean(inflightJob && inflightJob.questionKey === activeQuestionKey && inflightJob.runUpConflictCheck),
  )
}

videoQualityToggle.onchange = () => {
  videoQualityCheckEnabled = videoQualityToggle.checked
  void saveVideoQualityCheckEnabled(videoQualityCheckEnabled)
  if (!videoQualityCheckEnabled && inflightVqJob && inflightVqJob.questionKey === activeQuestionKey) {
    const vq = inflightVqJob
    vq.abort.abort()
    void stopVideoQualityApi(vq.jobId).catch(() => {})
    inflightVqJob = null
  }
  renderVideoQualitySection()
}

videoQualityFoldBtn.onclick = () => {
  videoQualityCollapsed = !videoQualityCollapsed
  syncVideoQualityFoldUI(!videoQualityFoldBtn.hidden)
}

generateBtn.onclick = () => void startOrStopGeneration()

let spatialConfig: any = null
function currentModelConfig() {
  return projects.spatial ? spatialConfig : backendConfig
}

const quickGptSlider = createGptThinkingSlider({
  onChange: nextLevel => {
    const slug = quickModelSelect.value || currentModelConfig()?.activeModel
    if (!slug) return
    quickThinkingSelect.value = nextLevel
    void persistQuickModelChange(slug, nextLevel)
  },
})
quickThinkingSliderMount.append(quickGptSlider.el)

function setModelPopoverOpen(open: boolean) {
  modelQuickPopover.hidden = !open
  modelQuickBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
}

function renderQuickThinkingOptions(model: any, slug = '') {
  const levels: string[] = model?.thinkingLevels || []
  quickThinkingSelect.replaceChildren()
  quickThinkingSelect.disabled = !levels.length
  if (!levels.length) {
    quickThinkingSelect.classList.remove('sr-only')
    quickThinkingSelect.tabIndex = 0
    quickThinkingSliderMount.hidden = true
    quickGptSlider.setDisabled(true)
    quickThinkingSelect.add(new Option('无可选档位', '', true, true))
    return
  }
  const curLevel = model?.thinkingLevel || levels[0]
  for (const lvl of levels) {
    const budget = model?.thinkingBudgets?.[lvl]
    const base = getThinkingLevelName(lvl, model, slug, 'short')
    const label = budget ? `${base} · 最多 ${budget} Token` : base
    quickThinkingSelect.add(new Option(label, lvl, false, lvl === curLevel))
  }

  const useGptSlider = isGptThinkingModel(model, slug) && levels.length > 1
  quickThinkingSelect.classList.toggle('sr-only', useGptSlider)
  quickThinkingSelect.tabIndex = useGptSlider ? -1 : 0
  quickThinkingSliderMount.hidden = !useGptSlider
  if (useGptSlider) {
    quickGptSlider.update({
      modelName: getShortModelDisplayName(model, slug),
      levels,
      value: curLevel,
      getLabel: lvl => getThinkingLevelName(lvl, model, slug, 'short'),
    })
    quickGptSlider.setDisabled(quickThinkingSelect.disabled)
  }
}

function setQuickModelControlsDisabled(disabled: boolean) {
  quickModelSelect.disabled = disabled
  quickModelList.querySelectorAll<HTMLButtonElement>('.model-option-item').forEach(btn => {
    btn.disabled = disabled
  })
}

function syncQuickModelUI(cfg: any, spatial = false) {
  if (spatial) spatialConfig = cfg
  else backendConfig = cfg
  if (projects.spatial !== spatial) return
  const models: Record<string, any> = cfg?.models || {}
  const slugs = Object.keys(models)
  const activeSlug = cfg?.activeModel && models[cfg.activeModel] ? cfg.activeModel : slugs[0] || ''
  const active = activeSlug ? models[activeSlug] : null

  const activeIconSrc = active ? getModelIconPath(active.id || activeSlug, active.label || '') : ''
  if (activeIconSrc) {
    activeModelIcon.src = activeIconSrc
    activeModelIcon.hidden = false
  } else {
    activeModelIcon.hidden = true
  }
  activeModelName.textContent = getShortModelDisplayName(active, activeSlug) || '未配置模型'
  const level = active?.thinkingLevel || ''
  const levelLabel = getThinkingLevelName(level, active, activeSlug, 'short')
  if (level && levelLabel) {
    activeThinkingTag.textContent = levelLabel
    activeThinkingTag.hidden = false
  } else {
    activeThinkingTag.hidden = true
  }

  quickModelSelect.replaceChildren()
  const listFrag = document.createDocumentFragment()
  for (const slug of slugs) {
    const m = models[slug]
    const shortName = getShortModelDisplayName(m, slug)
    const keyMark = m?.keyConfigured ? '' : ' [未配密钥]'
    const isActive = slug === activeSlug
    quickModelSelect.add(new Option(`${shortName}${keyMark}`, slug, false, isActive))

    const optBtn = document.createElement('button')
    optBtn.type = 'button'
    optBtn.className = 'model-option-item' + (isActive ? ' is-active' : '')
    optBtn.setAttribute('role', 'option')
    optBtn.setAttribute('aria-selected', isActive ? 'true' : 'false')
    optBtn.dataset.slug = slug
    const iconEl = createModelIconEl(m?.id || slug, m?.label || '', 'model-brand-icon')
    if (iconEl) optBtn.append(iconEl)
    const labelSpan = document.createElement('span')
    labelSpan.className = 'model-option-label'
    labelSpan.textContent = shortName
    optBtn.append(labelSpan)
    if (!m?.keyConfigured) {
      const warn = document.createElement('span')
      warn.className = 'model-option-key-warn'
      warn.textContent = '未配密钥'
      optBtn.append(warn)
    }
    if (isActive) {
      optBtn.append(makeIcon(ICON_CHECK, 'model-option-check', '1.8'))
    }
    optBtn.onclick = () => {
      if (slug === quickModelSelect.value) return
      quickModelSelect.value = slug
      const nextModel = currentModelConfig()?.models?.[slug]
      if (nextModel) renderQuickThinkingOptions(nextModel, slug)
      void persistQuickModelChange(slug)
    }
    listFrag.append(optBtn)
  }
  quickModelList.replaceChildren(listFrag)
  setQuickModelControlsDisabled(!slugs.length)
  renderQuickThinkingOptions(active, activeSlug)
}

async function persistQuickModelChange(nextSlug: string, nextThinking?: string) {
  const spatial = projects.spatial
  setQuickModelControlsDisabled(true)
  quickThinkingSelect.disabled = true
  quickGptSlider.setDisabled(true)
  quickModelStatus.textContent = '正在保存…'
  try {
    const payload: Record<string, any> = { activeModel: nextSlug }
    if (nextThinking) {
      payload.thinkingLevels = { [nextSlug]: nextThinking }
    }
    if (spatial) projects.setModelSaving(true)
    const updated = await (spatial ? saveSpatialConfig(payload) : saveConfigApi(payload))
    if (spatial) projects.applyConfig(updated)
    else syncQuickModelUI(updated)
    if (projects.spatial !== spatial) return
    const activeKey = updated?.activeModel || nextSlug
    const m = updated?.models?.[activeKey]
    const lvlName = getThinkingLevelName(m?.thinkingLevel || '', m, activeKey, 'short')
    quickModelStatus.textContent = lvlName ? `✓ 已切换 · 思考 ${lvlName}` : '✓ 已保存'
  } catch (err: any) {
    if (projects.spatial !== spatial) return
    quickModelStatus.textContent = err?.message || String(err)
    if (currentModelConfig()) syncQuickModelUI(currentModelConfig(), spatial)
  } finally {
    if (spatial) projects.setModelSaving(false)
    if (projects.spatial === spatial) {
      const config = currentModelConfig()
      setQuickModelControlsDisabled(!Object.keys(config?.models || {}).length)
      const thinkingDisabled = !config?.models?.[quickModelSelect.value]?.thinkingLevels?.length
      quickThinkingSelect.disabled = thinkingDisabled
      quickGptSlider.setDisabled(thinkingDisabled)
    }
  }
}

quickModelSelect.onchange = () => {
  const nextSlug = quickModelSelect.value
  const nextModel = currentModelConfig()?.models?.[nextSlug]
  if (nextModel) renderQuickThinkingOptions(nextModel, nextSlug)
  void persistQuickModelChange(nextSlug)
}

quickThinkingSelect.onchange = () => {
  const slug = quickModelSelect.value || currentModelConfig()?.activeModel
  if (!slug) return
  const model = currentModelConfig()?.models?.[slug]
  if (model && isGptThinkingModel(model, slug) && (model.thinkingLevels || []).length > 1) {
    quickGptSlider.update({
      modelName: getShortModelDisplayName(model, slug),
      levels: model.thinkingLevels,
      value: quickThinkingSelect.value,
      getLabel: lvl => getThinkingLevelName(lvl, model, slug, 'short'),
    })
  }
  void persistQuickModelChange(slug, quickThinkingSelect.value)
}

// Settings Navigation
const settingsCtrl = initSettingsController(document.querySelector<HTMLElement>('#settingsContent')!, {
  getConsent: () => apiConsent,
  setConsent: val => {
    apiConsent = val
    syncGenerateButtonState()
  },
  getActiveDraft: () => activeDraft,
  onFrameOffsetChanged: val => {
    activeDraft.frameOffsetOverride = val
    void saveDraft(activeDraft)
    updateTopbarInPlace()
    renderCards()
  },
  onConfigUpdated: cfg => {
    syncQuickModelUI(cfg)
  },
  onRulesUpdated: rules => {
    ruleCategories = rules
  },
})

const spatialSettings = initSettingsController(document.querySelector<HTMLElement>('#settingsContent')!, {
  spatial: projects,
  getConsent: () => projects.preferences.allowed,
  setConsent: projects.setConsent,
  getActiveDraft: () => ({ frameOffsetOverride: projects.preferences.offset }),
  onFrameOffsetChanged: projects.setOffset,
  onConfigUpdated: projects.applyConfig,
  onRulesUpdated: () => {},
})

translateUpPromptBtn.onclick = async () => {
  const promptText = topbarPrompt()
  if (!promptText || !needsChineseTranslation(promptText)) return

  // Instant toggle between cached translation and original (0 network calls)
  if (upTranslationCache.has(promptText)) {
    upPromptDisplayMode = upPromptDisplayMode === 'translated' ? 'original' : 'translated'
    upTranslateErrorText = ''
    renderUpPromptPopover()
    return
  }

  if (upTranslatingPrompt === promptText) return
  upTranslateAbort?.abort()
  const ctrl = new AbortController()
  upTranslateAbort = ctrl
  upTranslatingPrompt = promptText
  upTranslateErrorText = ''
  renderUpPromptPopover()

  try {
    const res = await translateUpPromptApi(promptText, ctrl.signal)
    const translated = String(res?.translation || '').trim()
    if (!translated) throw new Error('翻译结果为空')
    upTranslationCache.set(promptText, translated)
    if (topbarPrompt() === promptText) {
      upPromptDisplayMode = 'translated'
      upTranslateErrorText = ''
    }
  } catch (err: any) {
    if (ctrl.signal.aborted) return
    if (topbarPrompt() === promptText) {
      upTranslateErrorText = err?.message || '翻译失败，请稍后重试'
    }
  } finally {
    if (upTranslatingPrompt === promptText) {
      upTranslatingPrompt = ''
    }
    if (upTranslateAbort === ctrl) {
      upTranslateAbort = null
    }
    renderUpPromptPopover()
  }
}

upPromptMenuBtn.onclick = () => {
  setUpPromptPopoverOpen(upPromptPopover.hidden)
}

packageMenuBtn.onclick = () => {
  setPackagePopoverOpen(packageMenuPopover.hidden)
}

function openModelSettings() {
  setModelPopoverOpen(false)
  setUpPromptPopoverOpen(false)
  setPackagePopoverOpen(false)
  workbenchView.hidden = true
  settingsView.hidden = false
  settingsView.querySelector('.settings-heading')!.textContent = projects.spatial ? '空间一致性设置' : '视频质量设置'
  const controller = projects.spatial ? spatialSettings : settingsCtrl
  void controller.open('models')
}

openSettingsBtn.onclick = openModelSettings
quickOpenSettingsBtn.onclick = openModelSettings

modelQuickBtn.onclick = async () => {
  const willOpen = modelQuickPopover.hidden
  if (!willOpen) {
    setModelPopoverOpen(false)
    return
  }
  setUpPromptPopoverOpen(false)
  setPackagePopoverOpen(false)
  const spatial = projects.spatial
  if (!currentModelConfig()) {
    quickModelStatus.textContent = '正在读取模型配置…'
    setModelPopoverOpen(true)
    try {
      if (spatial) projects.applyConfig(await getSpatialConfig())
      else syncQuickModelUI(await getConfigApi())
      if (projects.spatial !== spatial) return
      quickModelStatus.textContent = '切换后自动保存'
    } catch {
      if (projects.spatial === spatial) quickModelStatus.textContent = '无法连接本地服务'
    }
    return
  }
  syncQuickModelUI(currentModelConfig(), spatial)
  quickModelStatus.textContent = '切换后自动保存'
  setModelPopoverOpen(true)
}

document.addEventListener('click', ev => {
  const target = ev.target as Node
  if (!modelQuickPopover.hidden && !quickGptSlider.isDragging() && !modelQuickWrap.contains(target)) {
    setModelPopoverOpen(false)
  }
  if (!upPromptPopover.hidden && !topbarEl.contains(target)) {
    setUpPromptPopoverOpen(false)
  }
  if (!packageMenuPopover.hidden && !topbarEl.contains(target)) {
    setPackagePopoverOpen(false)
  }
})

document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape') {
    if (!modelQuickPopover.hidden) {
      setModelPopoverOpen(false)
      modelQuickBtn.focus()
    }
    if (!upPromptPopover.hidden) {
      setUpPromptPopoverOpen(false)
      upPromptMenuBtn.focus()
    }
    if (!packageMenuPopover.hidden) {
      setPackagePopoverOpen(false)
      packageMenuBtn.focus()
    }
  }
})

backToWorkbenchBtn.onclick = () => {
  settingsView.hidden = true
  settingsCtrl.close()
  spatialSettings.close()
  if (projects.spatial) {
    void projects.refresh()
    return
  }
  workbenchView.hidden = false
  syncGenerateButtonState()
  renderCards()
}

// Runtime Message Listeners for Real-Time Page Sync
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id) return
  if (projects.spatial) {
    if (!settingsView.hidden) return
    if (message?.type === MSG_PAGE_UPDATED || message?.type === MSG_TAB_CHANGED) void projects.refresh()
    return
  }
  if (message?.type === MSG_PAGE_UPDATED && message.snapshot) {
    ++scanSequence
    void applySnapshot(message.snapshot)
  } else if (message?.type === MSG_TAB_CHANGED) {
    void refreshPageSnapshot()
  }
})

// Boot Sequence
async function bootstrap() {
  await projects.ready
  apiConsent = await loadApiConsent()
  audioCheckEnabled = await loadAudioCheckEnabled()
  upConflictCheckEnabled = await loadUpConflictCheckEnabled()
  videoQualityCheckEnabled = await loadVideoQualityCheckEnabled()
  renderCards()
  updateOutputFieldsUI(false)
  syncGenerateButtonState()

  // Load local backend config & structured rulebook in parallel
  void getConfigApi()
    .then(cfg => {
      syncQuickModelUI(cfg)
    })
    .catch(() => {
      if (projects.spatial) return
      activeModelIcon.hidden = true
      activeModelName.textContent = '本地服务未启动'
      activeThinkingTag.hidden = true
    })

  void getRulesApi()
    .then(data => {
      ruleCategories = data?.categories || []
      renderCardVerdicts()
    })
    .catch(() => {})

  await refreshPageSnapshot()

  // Lightweight background heartbeat while side panel stays open
  window.setInterval(() => {
    if (!document.hidden && settingsView.hidden && (!workbenchView.hidden || projects.spatial)) {
      void refreshPageSnapshot()
    }
  }, 1600)
}

void bootstrap()
