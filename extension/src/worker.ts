import { MSG_SCAN_PAGE, MSG_SEEK_VIDEO, MSG_TAB_CHANGED, type PageSnapshot } from './protocol'

function enableSidePanelOnClick() {
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})
  }
}

enableSidePanelOnClick()
chrome.runtime.onInstalled.addListener(enableSidePanelOnClick)
chrome.runtime.onStartup.addListener(enableSidePanelOnClick)

async function queryActiveNormalTab(windowId?: number): Promise<chrome.tabs.Tab | undefined> {
  if (typeof windowId === 'number' && windowId >= 0) {
    const [tab] = await chrome.tabs.query({ active: true, windowId })
    if (tab?.id !== undefined) return tab
  }
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (focused?.id !== undefined && !focused.url?.startsWith('chrome-extension://')) {
    return focused
  }
  const allActive = await chrome.tabs.query({ active: true })
  return allActive.find(t => t.id !== undefined && /^https?:\/\//i.test(t.url || '')) ?? allActive[0]
}

async function scanActiveTab(windowId?: number): Promise<PageSnapshot> {
  const tab = await queryActiveNormalTab(windowId)
  if (tab?.id === undefined) return { status: 'NO_TAB' }
  if (!tab.url || !/^https?:\/\//i.test(tab.url)) {
    return { status: 'BLOCKED', tabId: tab.id }
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content.js'],
    })
  } catch {
    return { status: 'BLOCKED', tabId: tab.id }
  }
  try {
    const reply = await chrome.tabs.sendMessage(tab.id, { type: MSG_SCAN_PAGE }, { frameId: 0 })
    if (!reply || reply.status !== 'READY') return { status: 'NO_REPLY', tabId: tab.id }
    return { ...reply, tabId: tab.id }
  } catch {
    return { status: 'NO_REPLY', tabId: tab.id }
  }
}

function seekVideoInFrame(
  targetTime: number,
  videoSrc: string,
  videoIndex: number,
): { ok: boolean; matchQuality: number; time?: number } {
  if (!Number.isFinite(targetTime) || targetTime < 0) return { ok: false, matchQuality: 0 }

  const list: HTMLVideoElement[] = []
  function visit(root: Document | ShadowRoot) {
    for (const el of root.querySelectorAll('*')) {
      if (el.localName === 'video' && el.namespaceURI === 'http://www.w3.org/1999/xhtml') {
        list.push(el as HTMLVideoElement)
      }
      if (el.shadowRoot) visit(el.shadowRoot)
    }
  }
  visit(document)
  if (!list.length) return { ok: false, matchQuality: 0 }

  function resolveUrl(v: HTMLVideoElement): string {
    const raw = v.currentSrc || v.getAttribute('src') || v.querySelector('source[src]')?.getAttribute('src') || ''
    if (!raw.trim()) return ''
    try {
      return new URL(raw, v.baseURI).href
    } catch {
      return raw.trim()
    }
  }

  function urlPathKey(u: string): string {
    if (!u) return ''
    try {
      const p = new URL(u)
      return p.origin + p.pathname
    } catch {
      return u.split('?')[0]
    }
  }

  const targetPathKey = urlPathKey(videoSrc)
  let target: HTMLVideoElement | undefined
  let quality = 0

  if (videoSrc) {
    target = list.find(v => resolveUrl(v) === videoSrc)
    if (target) quality = 3
  }
  if (!target && targetPathKey) {
    target = list.find(v => urlPathKey(resolveUrl(v)) === targetPathKey)
    if (target) quality = 2
  }
  if (!target && Number.isInteger(videoIndex) && videoIndex >= 0 && videoIndex < list.length) {
    target = list[videoIndex]
    quality = 1
  }
  if (!target) {
    target = list.find(v => Boolean(resolveUrl(v)) || v.readyState > 0) || list[0]
    quality = 1
  }
  if (!target) return { ok: false, matchQuality: 0 }

  const applySeek = (v: HTMLVideoElement): number => {
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null
    const clamped = dur !== null ? Math.max(0, Math.min(Math.max(0, dur - 0.001), targetTime)) : Math.max(0, targetTime)
    v.pause()
    v.currentTime = clamped
    return clamped
  }

  try {
    let applied = targetTime
    if (target.readyState === 0) {
      const v = target
      v.addEventListener('loadedmetadata', () => {
        try {
          applySeek(v)
        } catch {
          // Ignore
        }
      }, { once: true })
      v.load()
      try {
        applied = applySeek(v)
      } catch {
        // Metadata pending
      }
    } else {
      applied = applySeek(target)
    }
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
    return { ok: true, matchQuality: quality, time: applied }
  } catch {
    return { ok: false, matchQuality: 0 }
  }
}

async function seekActiveTabVideo(
  time: number,
  videoSrc = '',
  videoIndex = -1,
  windowId?: number,
  tabId?: number,
): Promise<{ ok: boolean; time?: number }> {
  let targetTabId: number | undefined
  if (typeof tabId === 'number' && tabId >= 0) {
    try {
      const t = await chrome.tabs.get(tabId)
      if (t?.id !== undefined && t.url && /^https?:\/\//i.test(t.url)) {
        targetTabId = t.id
      }
    } catch {
      targetTabId = undefined
    }
  }
  if (targetTabId === undefined) {
    const tab = await queryActiveNormalTab(windowId)
    if (tab?.id !== undefined && tab.url && /^https?:\/\//i.test(tab.url)) {
      targetTabId = tab.id
    }
  }
  if (targetTabId === undefined) {
    return { ok: false }
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: targetTabId, allFrames: true },
      func: seekVideoInFrame,
      args: [time, String(videoSrc || ''), typeof videoIndex === 'number' ? videoIndex : -1],
    })
    const best = results
      .map(r => r.result as { ok: boolean; matchQuality: number; time?: number } | undefined)
      .filter((r): r is { ok: boolean; matchQuality: number; time?: number } => Boolean(r?.ok))
      .sort((a, b) => b.matchQuality - a.matchQuality)[0]
    if (best) {
      return { ok: true, time: best.time }
    }
  } catch {
    // Fallback to content script message below
  }

  try {
    const reply = await chrome.tabs.sendMessage(
      targetTabId,
      { type: MSG_SEEK_VIDEO, time, videoSrc, videoIndex },
      { frameId: 0 },
    )
    return reply && typeof reply.ok === 'boolean' ? reply : { ok: false }
  } catch {
    return { ok: false }
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return
  if (message === MSG_SCAN_PAGE || message?.type === MSG_SCAN_PAGE) {
    scanActiveTab(message?.windowId)
      .catch(() => ({ status: 'NO_TAB' } as PageSnapshot))
      .then(reply)
    return true
  }
  if (message?.type === MSG_SEEK_VIDEO) {
    seekActiveTabVideo(
      Number(message.time),
      message.videoSrc,
      message.videoIndex,
      message.windowId,
      message.tabId,
    )
      .catch(() => ({ ok: false }))
      .then(reply)
    return true
  }
})

function notifyTabChange(tabId: number, windowId?: number) {
  chrome.runtime.sendMessage({ type: MSG_TAB_CHANGED, tabId, windowId }).catch(() => {
    // Side panel not open; ignore safely.
  })
}

chrome.tabs.onActivated.addListener(info => {
  notifyTabChange(info.tabId, info.windowId)
})

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.status === 'complete' || changeInfo.url)) {
    notifyTabChange(tabId, tab.windowId)
  }
})
