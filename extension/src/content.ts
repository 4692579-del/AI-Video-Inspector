import { MSG_PAGE_UPDATED, MSG_SCAN_PAGE, MSG_SEEK_VIDEO } from './protocol'
import { scanDocument } from './scanner'

const scope = globalThis as typeof globalThis & { aviWorkbenchReady?: boolean }

if (!scope.aviWorkbenchReady) {
  scope.aviWorkbenchReady = true

  let debounceTimer = 0
  let lastSignature = ''

  function emitIfChanged(force = false) {
    const snap = scanDocument(document)
    const sig = JSON.stringify([
      snap.questionKey,
      snap.context?.queueName,
      snap.context?.taskId,
      snap.context?.batchId,
      snap.context?.questionUrl,
      snap.context?.totalQuestions,
      snap.context?.inspector,
      snap.videos?.map(v => [v.src, v.uiFrame, v.uiTotalFrames, v.uiFps, v.paused, v.readyState, v.spatialUp]),
    ])
    if (!force && sig === lastSignature) return
    lastSignature = sig
    chrome.runtime.sendMessage({ type: MSG_PAGE_UPDATED, snapshot: { status: 'READY', ...snap } }).catch(() => {
      // Side panel or service worker may be idle; safe to ignore.
    })
  }

  function scheduleUpdate(delay = 180) {
    window.clearTimeout(debounceTimer)
    debounceTimer = window.setTimeout(() => emitIfChanged(false), delay)
  }

  function collectVideos(doc: Document): HTMLVideoElement[] {
    const list: HTMLVideoElement[] = []
    function visit(root: Document | ShadowRoot) {
      for (const el of root.querySelectorAll('*')) {
        if (el.localName === 'video' && el.namespaceURI === 'http://www.w3.org/1999/xhtml') {
          list.push(el as HTMLVideoElement)
        }
        if (el.shadowRoot) visit(el.shadowRoot)
        if (el.localName === 'iframe' || el.localName === 'frame') {
          try {
            const inner = (el as HTMLIFrameElement).contentDocument
            if (inner) visit(inner)
          } catch {
            // Cross-origin iframe
          }
        }
      }
    }
    visit(doc)
    return list
  }

  function seekPageVideo(targetTime: number, videoSrc?: string, videoIndex?: number): { ok: boolean; time?: number } {
    if (!Number.isFinite(targetTime) || targetTime < 0) return { ok: false }
    const list = collectVideos(document)
    if (!list.length) return { ok: false }
    let target: HTMLVideoElement | undefined
    if (videoSrc) {
      target = list.find(v => {
        const raw = v.currentSrc || v.getAttribute('src') || v.querySelector('source[src]')?.getAttribute('src') || ''
        if (!raw) return false
        try {
          return new URL(raw, v.baseURI).href === videoSrc
        } catch {
          return raw === videoSrc
        }
      })
    }
    if (!target && typeof videoIndex === 'number' && videoIndex >= 0 && videoIndex < list.length) {
      target = list[videoIndex]
    }
    if (!target) {
      target = list.find(v => Boolean(v.currentSrc || v.getAttribute('src'))) || list[0]
    }
    if (!target) return { ok: false }
    const dur = Number.isFinite(target.duration) && target.duration > 0 ? target.duration : null
    const clamped = dur !== null ? Math.max(0, Math.min(dur, targetTime)) : Math.max(0, targetTime)
    try {
      target.pause()
      target.currentTime = clamped
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }
    } catch {
      return { ok: false }
    }
    scheduleUpdate(40)
    return { ok: true, time: clamped }
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return
    if (message === MSG_SCAN_PAGE || message?.type === MSG_SCAN_PAGE) {
      const snap = scanDocument(document)
      reply({ status: 'READY', ...snap })
      return false
    }
    if (message?.type === MSG_SEEK_VIDEO) {
      reply(seekPageVideo(Number(message.time), message.videoSrc, message.videoIndex))
      return false
    }
  })

  // Passive read-only listeners: never mutate page DOM, never block events, never close panel.
  const observer = new MutationObserver(() => scheduleUpdate(180))
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['src', 'data-task-id', 'data-batch-id', 'data-data-id'],
    })
  }

  window.addEventListener('hashchange', () => scheduleUpdate(80), { passive: true })
  window.addEventListener('popstate', () => scheduleUpdate(80), { passive: true })
  document.addEventListener('seeked', () => scheduleUpdate(60), { capture: true, passive: true })
  document.addEventListener('pause', () => scheduleUpdate(60), { capture: true, passive: true })
  document.addEventListener('loadedmetadata', () => scheduleUpdate(100), { capture: true, passive: true })
}
