import { backendPost } from '../transfer'

type Step = { title: string; detail: string }
type Content = { summary: string; timeline: Step[]; constraints: string[] }

function renderList(content: Step[] | string[], field: 'timeline' | 'constraints') {
  const section = document.createElement('div')
  if (field === 'timeline') {
    const list = document.createElement('ol')
    list.className = 'reference-timeline'
    for (const step of content as Step[]) {
      const node = document.createElement('li')
      const title = document.createElement('strong')
      title.textContent = step.title
      const detail = document.createElement('p')
      detail.textContent = step.detail
      node.append(title, detail)
      list.append(node)
    }
    if (list.childElementCount) section.append(list)
    else section.textContent = '原文未明确描述画面事件。'
  } else {
    const heading = document.createElement('strong')
    heading.textContent = '全程约束'
    section.append(heading)
    const list = document.createElement('ul')
    list.className = 'reference-constraints'
    for (const rule of content as string[]) {
      const item = document.createElement('li')
      item.textContent = rule
      list.append(item)
    }
    if (list.childElementCount) section.append(list)
    else section.append(document.createElement('br'), '原文未明确指定全程约束。')
  }
  return section
}
async function storageKey(key: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
  return 'avi_pe_rm:reference:v1:' + Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
}

type Entry = { storage?: string; restoring?: boolean; field: keyof Content | 'original'; result?: Content; loading?: boolean; error?: string }
type Context = { spatial: boolean; question: string; text: string; authorized: boolean }

export function createReferenceMenu(panel: HTMLElement, context: () => Context) {
  const tabs = panel.querySelector<HTMLElement>('#referenceTabs')!
  const buttons = Array.from(tabs.querySelectorAll('button'))
  const run = panel.querySelector<HTMLButtonElement>('#referenceRun')!
  const original = panel.querySelector<HTMLButtonElement>('#referenceOriginal')!
  const title = panel.querySelector<HTMLElement>('.topbar-popover-title')!
  const trigger = document.querySelector<HTMLButtonElement>('#upPromptMenuBtn')!
  const body = panel.querySelector<HTMLElement>('#upPromptPopoverBody')!
  const error = panel.querySelector<HTMLElement>('#upPromptTranslateError')!
  const translate = panel.querySelector<HTMLElement>('#translateUpPromptBtn')!
  const entries = new Map<string, Entry>()
  let current: Entry | undefined
  let displayedList: Step[] | string[] | undefined

  async function restore(entry: Entry, key: string) {
    entry.restoring = true
    try {
      entry.storage = await storageKey(key)
      const saved = (await chrome.storage.local.get(entry.storage))[entry.storage] as Content | undefined
      if (saved && typeof saved.summary === 'string' && Array.isArray(saved.timeline) &&
          Array.isArray(saved.constraints)) entry.result = saved
    } catch {
      entry.error = '无法读取本机提炼记录。'
    } finally {
      entry.restoring = false
      if (entry === current && context().spatial) render()
    }
  }

  function render() {
    const { spatial, question, text, authorized } = context()
    const label = spatial ? '参考文案提炼' : '本题 User Prompt'
    title.textContent = label
    trigger.title = '查看' + label
    trigger.setAttribute('aria-label', trigger.title)
    panel.setAttribute('aria-label', label)
    panel.classList.toggle('is-reference', spatial)
    tabs.hidden = run.hidden = original.hidden = !spatial
    if (!spatial) {
      current = undefined
      displayedList = undefined
      return false
    }
    translate.hidden = true
    // Shared A/B text reuses one request. A different question or source text has its own view.
    const key = JSON.stringify([question, text])
    const entry: Entry = entries.get(key) ?? { field: 'summary' }
    if (!entries.has(key) && question && text) void restore(entry, key)
    entries.delete(key)
    entries.set(key, entry)
    if (entries.size > 12) entries.delete(entries.keys().next().value!)
    if (entry !== current) body.scrollTop = 0
    current = entry
    const warning = !text ? '未读取到参考文案，请在题目中展开原文。'
      : !question ? '请先同步当前题目。'
      : !authorized ? '空间标注外发已关闭，请在「授权与帧」中开启。' : ''
    run.disabled = !!warning || !!entry.loading || !!entry.restoring
    run.textContent = entry.restoring ? '读取中…' : entry.loading ? '提炼中…' : entry.result ? '重新提炼' : '一键提炼'
    run.title = warning || '使用千问 3.7 Flash 提炼当前参考文案'
    original.disabled = !text
    original.setAttribute('aria-pressed', String(entry.field === 'original'))
    for (const btn of buttons) btn.setAttribute('aria-pressed', String(btn.dataset.field === entry.field))
    error.textContent = entry.error || ''
    error.hidden = !entry.error
    const content = entry.field === 'original' ? text : entry.result?.[entry.field]
    const display = content || warning || (entry.restoring ? '正在读取本机提炼记录…' : entry.loading ? '正在提炼参考文案…' : '点击「一键提炼」，生成摘要、时间线和参考约束。')
    if (typeof display === 'string') {
      if (displayedList || body.textContent !== display) body.textContent = display
      displayedList = undefined
    } else if (displayedList !== display && (entry.field === 'timeline' || entry.field === 'constraints')) {
      body.replaceChildren(renderList(display, entry.field))
      displayedList = display
      body.scrollTop = 0
    }
    body.classList.toggle('is-empty', !content)
    return true
  }

  function select(field: Entry['field']) {
    if (!current) return
    current.field = field
    body.scrollTop = 0
    render()
  }
  original.onclick = () => select('original')
  for (const btn of buttons) btn.onclick = () => select(btn.dataset.field as keyof Content)
  run.onclick = async () => {
    const { spatial, question, text, authorized } = context()
    if (!spatial || !question || !text || !authorized) return
    render()
    const entry = current
    if (!entry || entry.loading || entry.restoring) return
    entry.loading = true
    entry.error = ''
    select(entry.field === 'original' ? 'summary' : entry.field)
    try {
      const result = await backendPost<Content>('/spatial/reference', { text, authorized }, {}, undefined, 95000)
      if (!Array.isArray(result.timeline) || !Array.isArray(result.constraints)) {
        throw new Error('提炼格式已更新，请重启本地服务后重新提炼。')
      }
      entry.result = result
      try {
        const id = entry.storage ?? await storageKey(JSON.stringify([question, text]))
        await chrome.storage.local.set({ [id]: result })
      } catch {
        entry.error = '提炼已完成，但未能保存到本机，请检查浏览器存储空间。'
      }
    } catch (err) {
      entry.error = err instanceof Error ? err.message : '提炼失败，请重试'
    } finally {
      entry.loading = false
      if (entry === current && context().spatial) render()
    }
  }
  return render
}
