export const MSG_SCAN_PAGE = 'avi/scan-page'
export const MSG_PAGE_UPDATED = 'avi/page-updated'
export const MSG_SYNC_VIDEO = 'avi/sync-video'
export const MSG_TAB_CHANGED = 'avi/tab-changed'
export const MSG_SEEK_VIDEO = 'avi/seek-video'

export type VideoRole = '生成视频' | '参考视频' | '待确认'

export interface PageContext {
  queueName: string
  taskId: string
  batchId: string
  questionUrl: string
  totalQuestions: string
  inspector: string
  dataId: string
  subTaskId: string
  projectId: string
  prompt: string
}

export interface PageVideo {
  spatialUp?: string
  spatialLabel?: string
  index: number
  label: string
  role: VideoRole
  src: string
  pathname: string
  host: string
  protocol: string
  width: number
  height: number
  duration: number | null
  time: number | null
  paused: boolean
  readyState: number
  uiFrame: number | null
  uiTotalFrames: number | null
  uiFps: number | null
  uiTimeSeconds: number | null
}

export interface PageSnapshot {
  status: 'READY' | 'NO_TAB' | 'BLOCKED' | 'NO_REPLY'
  tabId?: number
  questionKey?: string
  context?: PageContext
  videos?: PageVideo[]
  capturedAt?: number
}

export interface SyncedVideoMeta {
  seed?: string
  role: 'generated' | 'reference' | 'unknown'
  key: string
  width: number
  height: number
  fps: string
  fpsNumeric: number | null
  duration: number
  totalFrames: number
  timestamps: number[]
  cached?: boolean
}

export interface SupportingFrame {
  frame: number
  decodedFrame: number
  seconds: number
  pts?: number
  thumb: string
}

export type CardAiStatus = 'report' | 'ignore' | 'confirm'

export interface CardAiVerdict {
  status: CardAiStatus
  ruleId: string
  dimension: string
  subtype: string
  severity: string
  normalizedDescription: string
  formattedLine: string
  note: string
}

export interface ProblemCard {
  id: string
  collapsed: boolean
  frames: SupportingFrame[]
  frameInputError?: string
  timeRange: string
  rangeManuallyEdited: boolean
  description: string
  verdict?: CardAiVerdict
}

export interface OutputFieldOverrides {
  annotationResult?: string
  annotationManuallyEdited?: boolean
  queueName?: string
  taskId?: string
  batchId?: string
  questionUrl?: string
  totalQuestions?: string
  twentyPercent?: string
  twentyPercentManuallyEdited?: boolean
  inspector?: string
}

export interface AudioConfirmedIssue {
  ruleId: 'R05' | 'R12' | 'R13' | 'R14'
  dimension: string
  subtype: string
  severity: string
  timeRange: string
  description: string
  formattedLine: string
}

export interface AudioSuspectedIssue {
  timeRange: string
  description: string
  formattedLine: string
}

export interface AudioInspectionResult {
  source: string
  status: 'pass' | 'issue' | 'review' | 'unavailable'
  issues: AudioConfirmedIssue[]
  suspected: AudioSuspectedIssue[]
  confirmedText: string
  displayText: string
}

export interface UpConflictInspectionResult {
  sourcePrompt: string
  status: 'pass' | 'issue' | 'unavailable'
  hasConflict: boolean
  summary: string
  displayText: string
}

export interface VideoQualityAnomaly {
  id: string
  category: string
  anomalyType: string
  severity: 'confirmed' | 'suspected'
  startFrame: number
  endFrame: number
  peakFrame: number
  startTime: number
  endTime: number
  peakTime: number
  duration: number
  timeDisplay: string
  durationDisplay: string
  metricSummary: string
  confidence: number
  thumb: string
}

export interface VideoQualityInspectionResult {
  source: string
  status: 'pass' | 'issue' | 'review' | 'error' | 'unavailable'
  summary: string
  anomalies: VideoQualityAnomaly[]
  stats?: {
    width?: number
    height?: number
    fps?: number
    duration?: number
    totalFrames?: number
    confirmedCount?: number
    suspectedCount?: number
  }
  elapsedSeconds?: number
  cached?: boolean
  error?: string
}

export interface QuestionDraft {
  questionKey: string
  updatedAt: number
  selectedVideoIndex: number
  frameOffsetOverride?: 0 | 1 | null
  cards: ProblemCard[]
  overrides: OutputFieldOverrides
  audioInspection?: AudioInspectionResult
  upConflictInspection?: UpConflictInspectionResult
  videoQualityInspection?: VideoQualityInspectionResult
  lastRunMetrics?: {
    modelLabel: string
    elapsedSeconds: number
    totalTokens: number
    cachedTokens: number
    costYuan: number | null
    attempts: number
  }
}
