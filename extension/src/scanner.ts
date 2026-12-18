import { deriveQuestionKey, extractPageContext } from './context'
import { spatialLabel, spatialPrompts } from './spatial/discovery'
import type { PageSnapshot, PageVideo, VideoRole } from './protocol'

const TITLE_SELECTOR = 'h1,h2,h3,h4,h5,h6,legend,figcaption,label,[role="heading"],.title,.label,.video-title,.video-label'

function classifyVideo(video: HTMLVideoElement): { role: VideoRole; label: string } {
  const candidates = new Map<VideoRole, string>()
  let detectedLabel = ''

  function consider(raw: string | null) {
    if (!raw || raw.length > 48) return
    const clean = raw.trim().replace(/[：:]$/, '').trim()
    const compact = clean.replace(/\s+/g, '')
    const stripped = compact.replace(/(?:[（(]?\d+[）)]?)$/, '')

    if (/^(参考视频|参考素材|参考资料|referencevideo)$/i.test(stripped) || /原片/.test(stripped)) {
      candidates.set('参考视频', clean)
      detectedLabel ||= clean
      return
    }
    if (/^(?:AI)?生成视频$|^(?:ai)?generatedvideo$|^(?:生成素材|生成结果)$/i.test(stripped)) {
      candidates.set('生成视频', clean)
      detectedLabel ||= clean
      return
    }
    if (/^视频[a-d1-4]$/i.test(compact) || /成片/.test(stripped)) {
      candidates.set('生成视频', clean)
      detectedLabel ||= clean
    }
  }

  function inspectLabels(node: Element) {
    consider(node.getAttribute('aria-label'))
    consider(node.getAttribute('title'))
    const root = node.getRootNode() as Document | ShadowRoot
    for (const id of node.getAttribute('aria-labelledby')?.split(/\s+/) ?? []) {
      const el = root.getElementById(id)
      if (el && !el.children.length) consider(el.textContent)
    }
  }

  inspectLabels(video)
  let parent = video.parentElement
  for (let depth = 0; parent && depth < 7; depth++, parent = parent.parentElement) {
    if (parent.matches('body,html')) break
    if ([...parent.children].some(c => !c.contains(video) && c.querySelector('video') && c.querySelector(TITLE_SELECTOR))) {
      break
    }
    inspectLabels(parent)
    for (const child of parent.children) {
      if (child.matches(TITLE_SELECTOR) && !child.querySelector('video,input,textarea,[contenteditable]')) {
        consider(child.textContent)
      }
      if (child.contains(video) || child.matches('[contenteditable]') || child.querySelector('video,img')) continue
      for (const leaf of [child, ...child.querySelectorAll(':scope > span, :scope > div, :scope > strong')]) {
        if (leaf.childNodes.length === 1 && leaf.firstChild instanceof Text && leaf.firstChild.length <= 20) {
          consider(leaf.firstChild.data)
        }
      }
    }
  }

  const role: VideoRole = candidates.size === 1 ? [...candidates.keys()][0] : '待确认'
  const label = candidates.get(role) || detectedLabel || role
  return { role, label }
}

function readPlayerToolbar(video: HTMLVideoElement): {
  uiFrame: number | null
  uiTotalFrames: number | null
  uiFps: number | null
  uiTimeSeconds: number | null
} {
  let uiFrame: number | null = null
  let uiTotalFrames: number | null = null
  let uiFps: number | null = null
  let uiTimeSeconds: number | null = null

  let container: HTMLElement | null = video.parentElement
  for (let depth = 0; container && depth < 6; depth++, container = container.parentElement) {
    if (container.matches('body,html')) break
    // Stop if this ancestor wraps multiple videos so we never mix toolbars between的视频a and 视频b!
    if (container.querySelectorAll('video').length > 1) break

    const text = (container.innerText || container.textContent || '').replace(/\s+/g, ' ')
    if (uiFrame === null) {
      // Matches e.g. "帧索引: 48 / 361", "帧索引 48/361", "当前帧: 48"
      const mRatio = text.match(/(?:帧索引|当前帧|帧号)\s*[:：]?\s*(\d+)\s*\/\s*(\d+)/)
      if (mRatio) {
        uiFrame = Number(mRatio[1])
        uiTotalFrames = Number(mRatio[2])
      } else {
        const mSingle = text.match(/(?:帧索引|当前帧|帧号)\s*[:：]\s*(\d+)\b/)
        if (mSingle) uiFrame = Number(mSingle[1])
      }
    }
    if (uiFps === null) {
      const mFps = text.match(/(?:^|\s)(\d{1,3}(?:\.\d{1,3})?)\s*fps\b/i)
      if (mFps && Number(mFps[1]) > 0) {
        uiFps = Number(mFps[1])
      }
    }
    if (uiTimeSeconds === null) {
      // Matches player's millisecond display e.g. "02.000 / 04.101" or "00:02.000 / 00:04.101"
      const mMs = text.match(/(?:(\d{1,2}):)?(\d{2}\.\d{3})\s*\/\s*(?:(\d{1,2}):)?(\d{2}\.\d{3})/)
      if (mMs) {
        const mins = mMs[1] ? Number(mMs[1]) : 0
        uiTimeSeconds = mins * 60 + Number(mMs[2])
      }
    }
    if (uiFrame !== null && uiFps !== null) break
  }

  return { uiFrame, uiTotalFrames, uiFps, uiTimeSeconds }
}

function parseSource(video: HTMLVideoElement) {
  const raw = video.currentSrc || video.getAttribute('src') || video.querySelector('source[src]')?.getAttribute('src') || ''
  if (!raw.trim() || video.srcObject) {
    return { src: '', pathname: '', host: '', protocol: video.srcObject ? 'srcObject' : '' }
  }
  try {
    const u = new URL(raw, video.baseURI)
    return {
      src: u.href,
      pathname: u.pathname,
      host: u.hostname,
      protocol: u.protocol,
    }
  } catch {
    return { src: '', pathname: '', host: '', protocol: '' }
  }
}

function finiteSeconds(n: number): number | null {
  return Number.isFinite(n) && n >= 0 ? n : null
}

export function scanDocument(doc: Document): Omit<PageSnapshot, 'status'> {
  const videos: PageVideo[] = []

  function visit(root: Document | ShadowRoot) {
    const promptFor = root.querySelector('video') ? spatialPrompts(root) : () => ''
    for (const el of root.querySelectorAll('*')) {
      if (el.localName === 'video' && el.namespaceURI === 'http://www.w3.org/1999/xhtml') {
        const v = el as HTMLVideoElement
        const { role, label } = classifyVideo(v)
        const srcInfo = parseSource(v)
        const toolbar = readPlayerToolbar(v)
        videos.push({
          index: videos.length,
          spatialLabel: spatialLabel(v),
          spatialUp: promptFor(v),
          label: label === role && videos.length > 0 ? `${label} #${videos.length + 1}` : label,
          role,
          ...srcInfo,
          width: v.videoWidth,
          height: v.videoHeight,
          duration: finiteSeconds(v.duration),
          time: finiteSeconds(v.currentTime),
          paused: v.paused || v.ended,
          readyState: v.readyState,
          ...toolbar,
        })
      }
      if (el.shadowRoot) visit(el.shadowRoot)
      if (el.localName === 'iframe' || el.localName === 'frame') {
        try {
          const inner = (el as HTMLIFrameElement).contentDocument
          if (inner) visit(inner)
        } catch {
          // Cross-origin isolated iframe skipped safely
        }
      }
    }
  }

  visit(doc)
  const context = extractPageContext(doc)
  const questionKey = deriveQuestionKey(context, videos)
  return {
    questionKey,
    context,
    videos,
    capturedAt: Date.now(),
  }
}
