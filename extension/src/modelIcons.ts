export function getModelIconPath(idOrSlug: string, label = ''): string {
  const hay = `${idOrSlug || ''} ${label || ''}`.toLowerCase()
  if (/claude|anthropic|opus|sonnet|haiku/.test(hay)) {
    return 'assets/models/claude.svg'
  }
  if (/gemini|hydrogen|neon|carbon/.test(hay)) {
    return 'assets/models/gemini.svg'
  }
  if (/gpt|openai|astra|sol/.test(hay)) {
    return 'assets/models/openai.png'
  }
  return ''
}

export function createModelIconEl(
  idOrSlug: string,
  label = '',
  className = 'model-brand-icon',
): HTMLImageElement | null {
  const src = getModelIconPath(idOrSlug, label)
  if (!src) return null
  const img = document.createElement('img')
  img.className = className
  img.src = src
  img.alt = ''
  img.setAttribute('aria-hidden', 'true')
  return img
}
