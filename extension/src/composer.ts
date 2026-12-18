const SVG_NS = 'http://www.w3.org/2000/svg'
export function makeIcon(pathD: string, className = 'ui-icon', strokeWidth = '1.65'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', className)
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS(SVG_NS, 'path')
  p.setAttribute('d', pathD)
  p.setAttribute('stroke', 'currentColor')
  p.setAttribute('stroke-width', strokeWidth)
  p.setAttribute('stroke-linecap', 'round')
  p.setAttribute('stroke-linejoin', 'round')
  svg.append(p)
  return svg
}
export const ICON_CHEVRON_DOWN = 'M4.25 6.25L8 10L11.75 6.25'
export const ICON_CLOSE = 'M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5'
export const ICON_ALERT = 'M8 2.25L14 13H2L8 2.25ZM8 6.5V9.25M8 11.25H8.01'
export const ICON_SPARKLE = 'M8 2L9.45 6.55L14 8L9.45 9.45L8 14L6.55 9.45L2 8L6.55 6.55L8 2Z'
export const ICON_STOP = 'M4.5 4.5H11.5V11.5H4.5Z'
export const ICON_CHECK = 'M3.5 8.25L6.5 11.25L12.5 5.25'
export const ICON_PLUS = 'M8 3.5V12.5M3.5 8H12.5'

export function autoSizeTextarea(area: HTMLTextAreaElement) {
  area.style.height = 'auto'
  const next = Math.min(180, Math.max(58, area.scrollHeight))
  area.style.height = `${next}px`
}


export function paintGeneration(button: HTMLButtonElement, label: HTMLElement,
  job?: { startedAt: number; stopping?: boolean } | null, idle = '生成标注结果') {
  button.classList.toggle('is-stopping', !!job)
  const path = button.querySelector('.btn-icon path')
  path?.setAttribute('d', job ? ICON_STOP : ICON_SPARKLE)
  path?.setAttribute('fill', job ? 'currentColor' : 'none')
  label.textContent = !job ? idle : job.stopping ? '正在停止…' :
    `停止生成 (${((Date.now() - job.startedAt) / 1000).toFixed(1)}s)`
}

export function generationMetrics(model: string, elapsed: number, tokens: number, cached: number, cost: number | null) {
  const cache = cached > 0 ? ` (缓存命中 ${cached.toLocaleString()})` : ''
  const price = cost == null ? '费用待核' : '¥' + cost.toFixed(5)
  return `${model} · ${elapsed.toFixed(1)}s · ${tokens.toLocaleString()} tok${cache} · ${price}`
}
