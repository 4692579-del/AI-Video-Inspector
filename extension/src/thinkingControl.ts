export const GPT_THINKING_MODEL_IDS = new Set(['gpt-6.2-sol', 'gpt-6.3-astra'])

export const GPT_THINKING_LEVEL_NAMES: Record<string, string> = {
  low: '轻度',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: 'Max',
}

export const DEFAULT_THINKING_LEVEL_NAMES: Record<string, string> = {
  default: '默认',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极高',
}

export const SETTINGS_THINKING_LEVEL_NAMES: Record<string, string> = {
  default: '沿用原配置',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极高',
}

export function isGptThinkingModel(model: any, slug = ''): boolean {
  const id = String(model?.id || '').trim().toLowerCase()
  const key = String(slug || '').trim().toLowerCase()
  return GPT_THINKING_MODEL_IDS.has(id) || GPT_THINKING_MODEL_IDS.has(key)
}

export function getShortModelDisplayName(model: any, slug = ''): string {
  const rawLabel = String(model?.label || '').split('（')[0].trim()
  return rawLabel || String(model?.id || slug || '').trim()
}

export function getThinkingLevelName(
  level: string,
  model: any,
  slug = '',
  variant: 'short' | 'settings' = 'short',
): string {
  if (!level) return ''
  if (isGptThinkingModel(model, slug) && GPT_THINKING_LEVEL_NAMES[level]) {
    return GPT_THINKING_LEVEL_NAMES[level]
  }
  const table = variant === 'settings' ? SETTINGS_THINKING_LEVEL_NAMES : DEFAULT_THINKING_LEVEL_NAMES
  return table[level] || level
}

export interface GptThinkingSliderUpdate {
  modelName: string
  levels: string[]
  value: string
  getLabel: (level: string) => string
}

export interface GptThinkingSliderController {
  el: HTMLElement
  sliderEl: HTMLElement
  update: (cfg: GptThinkingSliderUpdate) => void
  setDisabled: (disabled: boolean) => void
  isDragging: () => boolean
}

function addMaxParticles(fill: HTMLElement) {
  // Stagger the drift cycles so neither the clusters nor their brightness move in lockstep.
  const positions = [3, 9, 14, 22, 28, 35, 41, 47, 51, 55, 58, 62, 65, 67, 71, 73, 77, 81, 88, 94]
  positions.forEach((x, i) => {
    const particle = document.createElement('span')
    particle.className = 'gpt-thinking-particle'
    particle.style.left = x + '%'
    particle.style.top = (28 + (i * 29) % 45) + '%'
    particle.style.setProperty('--size', (1 + (i * 7) % 5 * 0.45) + 'px')
    particle.style.setProperty('--drift', (i % 2 ? -1 : 1) * (4 + i % 6) + 'px')
    particle.style.animationDuration = (5 + (i * 13) % 9 * 0.6) + 's'
    particle.style.animationDelay = -(i * 2.37) + 's'
    fill.append(particle)
  })
}

export function createGptThinkingSlider(options: {
  onChange: (level: string) => void
}): GptThinkingSliderController {
  const card = document.createElement('div')
  card.className = 'gpt-thinking-card'

  const head = document.createElement('div')
  head.className = 'gpt-thinking-head'

  const levelEl = document.createElement('div')
  levelEl.className = 'gpt-thinking-level'

  head.append(levelEl)

  const sliderEl = document.createElement('div')
  sliderEl.className = 'gpt-thinking-slider'
  sliderEl.setAttribute('role', 'slider')
  sliderEl.setAttribute('aria-label', '思考程度')
  sliderEl.tabIndex = 0

  const trackEl = document.createElement('div')
  trackEl.className = 'gpt-thinking-track'

  const fillEl = document.createElement('div')
  fillEl.className = 'gpt-thinking-fill'
  fillEl.setAttribute('aria-hidden', 'true')

  const dotsEl = document.createElement('div')
  dotsEl.className = 'gpt-thinking-dots'
  dotsEl.setAttribute('aria-hidden', 'true')

  trackEl.append(fillEl, dotsEl)

  const thumbEl = document.createElement('div')
  thumbEl.className = 'gpt-thinking-thumb'
  thumbEl.setAttribute('aria-hidden', 'true')

  sliderEl.append(trackEl, thumbEl)
  card.append(head, sliderEl)

  let levels: string[] = []
  let labels: string[] = []
  let dotNodes: HTMLSpanElement[] = []
  let currentIndex = 0
  let disabled = false
  let dragging = false
  let pointerActive = false

  function indexToProgress(index: number): number {
    if (levels.length <= 1) return 0
    return Math.max(0, Math.min(1, index / (levels.length - 1)))
  }

  function progressToIndex(progress: number): number {
    if (levels.length <= 1) return 0
    return Math.max(0, Math.min(levels.length - 1, Math.round(progress * (levels.length - 1))))
  }

  function applyVisual(progress: number, previewIndex: number) {
    const clamped = Math.max(0, Math.min(1, progress))
    sliderEl.style.setProperty('--slider-progress', clamped.toFixed(4))
    sliderEl.classList.toggle('is-at-start', clamped <= 0.002)
    const label = labels[previewIndex] || levels[previewIndex] || ''
    levelEl.textContent = label
    sliderEl.setAttribute('aria-valuenow', String(previewIndex))
    sliderEl.setAttribute('aria-valuetext', label)
    sliderEl.dataset.level = levels[previewIndex] || ''
    if (levels[previewIndex] === 'max' && !fillEl.childElementCount) addMaxParticles(fillEl)
    for (let i = 0; i < dotNodes.length; i += 1) {
      const dotPos = levels.length > 1 ? i / (levels.length - 1) : 0
      dotNodes[i].classList.toggle('is-passed', dotPos < clamped - 0.001)
      dotNodes[i].classList.toggle('is-current', i === previewIndex)
    }
  }

  function clientXToProgress(clientX: number): number {
    const rect = sliderEl.getBoundingClientRect()
    const thumbSize = parseFloat(getComputedStyle(sliderEl).getPropertyValue('--slider-thumb-size')) || 30
    const span = Math.max(1, rect.width - thumbSize)
    const raw = (clientX - (rect.left + thumbSize / 2)) / span
    return Math.max(0, Math.min(1, raw))
  }

  function commitIndex(nextIndex: number) {
    if (!levels.length) return
    const clamped = Math.max(0, Math.min(levels.length - 1, nextIndex))
    const changed = clamped !== currentIndex
    currentIndex = clamped
    applyVisual(indexToProgress(currentIndex), currentIndex)
    if (changed) {
      options.onChange(levels[currentIndex])
    }
  }

  sliderEl.addEventListener('click', ev => {
    ev.stopPropagation()
  })

  sliderEl.addEventListener('pointerdown', ev => {
    if (disabled || !levels.length) return
    if (ev.pointerType === 'mouse' && ev.button !== 0) return
    ev.preventDefault()
    sliderEl.focus({ preventScroll: true })

    pointerActive = true
    dragging = false
    const pointerId = ev.pointerId
    const startX = ev.clientX
    let latestProgress = clientXToProgress(ev.clientX)
    const initialSnapIdx = progressToIndex(latestProgress)
    applyVisual(indexToProgress(initialSnapIdx), initialSnapIdx)

    try {
      sliderEl.setPointerCapture(pointerId)
    } catch {
      // Ignore synthetic PointerEvents without active pointerId
    }

    const onMove = (moveEv: PointerEvent) => {
      if (!pointerActive) return
      if (moveEv.pointerId !== pointerId && pointerId !== 0) return
      if (!dragging && Math.abs(moveEv.clientX - startX) >= 3) {
        dragging = true
        sliderEl.classList.add('is-dragging')
      }
      latestProgress = clientXToProgress(moveEv.clientX)
      if (dragging) {
        applyVisual(latestProgress, progressToIndex(latestProgress))
      } else {
        const snapIdx = progressToIndex(latestProgress)
        applyVisual(indexToProgress(snapIdx), snapIdx)
      }
    }

    const finish = (endEv: PointerEvent) => {
      if (!pointerActive) return
      if (endEv.pointerId !== pointerId && pointerId !== 0) return
      pointerActive = false
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      try {
        if (sliderEl.hasPointerCapture(pointerId)) {
          sliderEl.releasePointerCapture(pointerId)
        }
      } catch {
        // Ignore
      }
      const wasDragging = dragging
      dragging = false
      sliderEl.classList.remove('is-dragging')
      if (endEv.type === 'pointerup') {
        if (Number.isFinite(endEv.clientX) && (wasDragging || endEv.clientX !== 0)) {
          latestProgress = clientXToProgress(endEv.clientX)
        }
        commitIndex(progressToIndex(latestProgress))
      } else {
        applyVisual(indexToProgress(currentIndex), currentIndex)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  })

  sliderEl.addEventListener('keydown', ev => {
    if (disabled || !levels.length) return
    let next: number | null = null
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') {
      next = Math.max(0, currentIndex - 1)
    } else if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') {
      next = Math.min(levels.length - 1, currentIndex + 1)
    } else if (ev.key === 'Home') {
      next = 0
    } else if (ev.key === 'End') {
      next = levels.length - 1
    }
    if (next !== null) {
      ev.preventDefault()
      commitIndex(next)
    }
  })

  function update(cfg: GptThinkingSliderUpdate) {
    const nextLevels = [...cfg.levels]
    const nextLabels = nextLevels.map(lvl => cfg.getLabel(lvl))
    const levelsChanged =
      nextLevels.length !== levels.length ||
      nextLevels.some((v, i) => v !== levels[i])

    levels = nextLevels
    labels = nextLabels

    if (levelsChanged) {
      dotsEl.replaceChildren()
      dotNodes = []
      const count = levels.length
      for (let i = 0; i < count; i += 1) {
        const dot = document.createElement('span')
        dot.className = 'gpt-thinking-dot'
        const pos = count > 1 ? i / (count - 1) : 0
        dot.style.setProperty('--dot-pos', pos.toFixed(6))
        dotsEl.append(dot)
        dotNodes.push(dot)
      }
      sliderEl.setAttribute('aria-valuemin', '0')
      sliderEl.setAttribute('aria-valuemax', String(Math.max(0, count - 1)))
    }

    const foundIdx = levels.indexOf(cfg.value)
    currentIndex = foundIdx >= 0 ? foundIdx : 0
    if (!pointerActive) {
      applyVisual(indexToProgress(currentIndex), currentIndex)
    }
  }

  function setDisabled(nextDisabled: boolean) {
    disabled = nextDisabled
    card.classList.toggle('is-disabled', disabled)
    sliderEl.setAttribute('aria-disabled', disabled ? 'true' : 'false')
    sliderEl.tabIndex = disabled ? -1 : 0
  }

  return {
    el: card,
    sliderEl,
    update,
    setDisabled,
    isDragging: () => pointerActive || dragging,
  }
}
