import book from '../../../rules/spatial.json'
import { reconcile, type Draft, type Item } from './state'

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}
export function button(text: string, action: () => void, cls = '') {
  const b = el('button', text, cls)
  b.type = 'button'
  b.onclick = action
  return b
}
export function row(...nodes: HTMLElement[]) {
  const group = el('div', '', 'pe-row')
  group.append(...nodes)
  return group
}
export function input(value: string, hint: string, change: (value: string) => void, multi = false) {
  const field = multi ? el('textarea') : el('input')
  if (field instanceof HTMLInputElement) field.type = 'text'
  field.value = value
  field.placeholder = hint
  field.setAttribute('aria-label', hint)
  field.oninput = () => change(field.value)
  return field
}
export function select(title: string, choices: [string, string][], value: string, change: (s: string) => void) {
  const field = el('select')
  field.setAttribute('aria-label', title)
  field.title = title
  for (const [key, label] of choices) field.add(new Option(label, key))
  field.value = value
  field.onchange = () => change(field.value)
  return field
}
export function check(label: string, checked: boolean, change: (value: boolean) => void) {
  const wrap = el('label', '', 'pe-check')
  const field = el('input')
  field.type = 'checkbox'
  field.checked = checked
  field.onchange = () => change(field.checked)
  wrap.append(field, label)
  return wrap
}
export function rules() {
  const details = el('details')
  details.append(el('summary', '判定规则与人工核对项'), el('p', book.scope))
  for (const [name, rule] of Object.entries(book.labels)) details.append(el('b', name), el('p', rule))
  for (const s of book.exclude) details.append(el('p', s))
  details.append(el('b', 'GSB 与 Margin'), el('p', book.comparison))
  book.margin.forEach((s, i) => details.append(el('p', i + ' · ' + s)))
  details.append(el('p', book.exceptions), el('b', '仅供人工核对 · 不发送给模型'))
  for (const s of book.manual) details.append(el('p', s))
  return details
}

const labels = Object.keys(book.labels).filter(x => x !== '无')
export function renderReport(d: Draft, save: () => void, redraw: () => void, copy: (s: string) => Promise<boolean>) {
  const report = d.report!
  const result = report.result
  const box = el('section', '', 'pe-box pe-results')
  const heading = el('strong')
  const title = () => heading.textContent = d.edited ? '已人工修订' : report.attempts ? 'AI 判定建议' : '本地判定'
  title()
  function edit(reset = false) {
    if (reset) reconcile(report, true)
    d.edited = true
    title()
    save()
  }
  function copyBtn(get: () => string) {
    const b = button('复制', async () => {
      b.textContent = await copy(get()) ? '已复制' : '无内容'
      setTimeout(() => b.textContent = '复制', 1100)
    })
    return b
  }
  const canScore = reconcile(report)
  const stats = report.usage
  const price = report.costYuan == null ? '费用未知' : '¥' + report.costYuan
  box.append(heading, el('small', `${report.modelLabel} · ${report.attempts} 次 · ${report.elapsedSeconds}s · ${stats.total_tokens} Token（缓存 ${stats.cached_tokens}）· ${price}`))
  const entries = el('div', '', 'pe-stack')
  for (const v of result.videos) {
    const text = () => v.labels.join('、') || '待确认'
    box.append(row(el('b', '视频 ' + v.id), el('span', text(), 'pe-grow'), copyBtn(text)))
    for (const item of v.items) {
      const cards = d.videos.find(x => x.id === v.id)!.cards
      const idx = cards.findIndex(c => c.id === item.id)
      const time = cards[idx].timeRange
      const choices = [...labels, '不纳入评价', '待确认']
      const badge = el('b', v.id + ' · 问题 ' + (idx + 1) + ' · ' + item.status, item.label ? 'pe-included' : '')
      const category = select('修订分类', choices.map(x => [x,x]), item.label || item.status, s => {
        item.label = labels.includes(s) ? s : null
        item.status = item.label ? '纳入评价' : s as Item['status']
        edit(true)
        redraw()
      })
      const entry = el('div', '', 'pe-entry')
      entry.append(row(badge, copyBtn(() => [v.id, time, item.label || item.status, item.description, item.reason].filter(Boolean).join(' '))),
        el('small', [time, item.observation].filter(Boolean).join(' · ')), category,
        row(input(item.description, '专业描述', s => { item.description = s; edit() }, true), copyBtn(() => item.description)),
        row(input(item.reason, '判定依据', s => { item.reason = s; edit() }, true), copyBtn(() => item.reason)))
      entries.append(entry)
    }
  }
  if (canScore) {
    const choices = ['相当', 'A好', 'B好'].filter(s => s === '相当' ||
      result.videos.some(v => v.id !== s[0] && !v.labels.includes('无')))
    const gsb = select('GSB', [['','待确认'], ...choices.map((s): [string,string] => [s,s])], result.gsb || '', s => {
      result.gsb = s || null
      result.margin = !s ? null : s === '相当' ? 0 : Math.max(1, result.margin || 1)
      edit()
      redraw()
    })
    const margin = select('Margin', (result.gsb === '相当' ? ['0'] : result.gsb ? ['1','2','3','4','5'] : ['']).map(s => [s,s || '—']),
      String(result.margin ?? ''), s => { result.margin = Number(s); edit() })
    margin.disabled = !result.gsb || result.gsb === '相当'
    box.append(row(el('b', 'GSB'), gsb, copyBtn(() => result.gsb || ''), el('b','Margin'), margin, copyBtn(() => String(result.margin ?? ''))))
  } else {
    box.append(el('b', result.videos.map(v => v.id).sort().join(',') === 'A,B' ? '待确认 · 暂缓评分' : '仅分类 · 暂无正式比较规则'))
  }
  box.append(row(el('b', '综合依据'), copyBtn(() => result.reason)),
    input(result.reason, '请核对时间及关键差异，填写综合依据', s => { result.reason = s; edit() }, true), entries)
  return box
}
