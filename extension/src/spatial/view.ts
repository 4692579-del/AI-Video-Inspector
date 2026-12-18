import { comparisonOptions, included } from './policy'
import bundled from '../../../rules/spatial.json'
import { sourceCardId, type Draft, type Decisions, type Pair, type Report } from './state'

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
type Book = typeof bundled
const names: Record<string, string> = {
  ...Object.fromEntries(Object.entries(bundled.labels).map(([k,v])=>[k,v.name])),
  ...Object.fromEntries(Object.entries(bundled.exclude).map(([k,v])=>[k,v.split('：')[0]])),
  OUT:'不满足定义', DUP:'同根重复', Q01:'适用条件待确认', Q02:'播放异常',
}

const state = (code:string) => code.startsWith('Q') ? '待确认' : code==='DUP' ? '同根重复' : '不属于'
function evidence(book:Book, ids:string[], heading:string) {
  const details = el('details')
  details.append(el('summary',heading))
  const refs:Record<string,{location:string;quote:string;example?:string}> = book.refs
  for (const id of ids) {
    const ref = refs[id]
    details.append(el('b',id+' · '+ref.location),el('p',ref.quote,'pe-quote'))
    if (ref.example) details.append(el('p','原例　'+ref.example))
  }
  return details
}

export const reportSections = {
  comparison: '比较规则原文',
  contrast: '相近类别辨析',
  context: '其他参考条款',
}
export type ReportSection = keyof typeof reportSections

function optionalEvidence(book: Book, ids: string[], key: ReportSection) {
  const details = evidence(book, ids, reportSections[key])
  details.dataset.reportSection = key
  return details
}

function overviewCards(d?: Draft, decisions?: Decisions, running = false) {
  const overview = el('div','','pe-stack pe-overview')
  overview.setAttribute('aria-live','polite')
  const pair = decisions?.comparison
  function field(title: string, value?: string, cls = '', pending = false) {
    const card = el('div','','detect-card')
    card.dataset.status = decisions ? 'idle' : running ? 'running' : 'disabled'
    const status = decisions ? (pending ? '待确认' : value == null ? '未比较' : '已判定') : running ? '判定中...' : '待判定'
    const tag = el('span',status,'detect-status-tag')
    tag.dataset.tone = running ? 'running' : pending ? 'confirm' : 'idle'
    const head = el('div','','detect-card-head')
    head.append(el('span',title,'detect-card-title'),tag)
    card.append(head)
    card.append(el('span',value ?? '—',value == null ? 'detect-card-body' : ('detect-card-body '+cls).trim()))
    overview.append(card)
  }
  field('空间一致性综合GSB',pair?.gsb,'pe-verdict')
  field('综合MARGIN',pair?.margin.toString(),'pe-margin')
  const ids = d?.confirmed ? d.videos.filter(v=>v.id!=='ref').map(v=>v.id).sort() : ['A','B']
  for (const id of ids) {
    const items = decisions?.videos.find(v=>v.id===id)?.items
    const labels = [...new Set(items?.filter(i=>included(i.ruleId)).map(i=>names[i.ruleId]))]
    const pending = items?.some(i=>i.ruleId.startsWith('Q'))
    const summary = labels.join('、') || (pending ? '待确认' : '无')
    field('视频'+id+' 问题标签',items ? summary : undefined,'',pending)
  }
  return overview
}

export function pendingReport(d?: Draft, running = false) {
  const box = el('section','','pe-box pe-pending')
  box.append(el('strong','AI 判定建议'),overviewCards(d,undefined,running))
  return box
}

export function showConditions(container: HTMLElement, report: Report) {
  const p = report.decisions.comparison
  if (!p) return
  if (p.mainRelation && p.extent) {
    for (const side of ['A','B'] as const) {
      container.append(el('small',side+' · 主要空间关系 '+p.mainRelation[side]+' · 影响范围 '+p.extent[side]))
    }
  } else container.append(el('small','旧版报告未记录双方比较条件'))
  for (const warning of report.warnings ?? []) container.append(el('p',warning,'pe-notice'))
}

export function renderReport(d: Draft, book: Book, copy: (s:string) => Promise<boolean>,
                             edit:()=>void) {
  const r = d.report!
  const generated = r.attempts > 0 && !r.edited
  const hasContent = (text: string | null) => !!text?.trim() && !['不适用','无','N/A','-'].includes(text.trim())
  function markGenerated(heading: HTMLElement, show = true) {
    if (generated && show) {
      heading.classList.add('pe-ai-title')
    }
    return heading
  }
  const results = el('section','','pe-stack pe-results')
  const box = el('section','','pe-box')
  results.append(box)
  function copyBtn(text:string) {
    const b = button('复制',async()=>{
      b.textContent = await copy(text) ? '已复制' : '已拦截'
      setTimeout(()=> b.textContent='复制',1200)
    })
    return b
  }
  const {videos, comparison:p} = r.decisions
  box.append(row(el('strong', r.edited ? '已人工修订' : r.attempts ? 'AI 判定建议' : '检查记录'), button('人工修订',edit)),
    el('small','本地硬性校验通过 · 规则适用和最终结论请人工确认','pe-ok'))
  box.append(overviewCards(d,r.decisions))
  if (p) {
    if (videos.some(v=>v.items.some(i=>i.ruleId==='Q01'))) box.append(el('b','有待确认事项 · 请复核对比较的影响','pe-notice'))
    box.append(markGenerated(el('b','比较依据','pe-comparison-title')),el('span',p.reason))
    showConditions(box,r)
    if (p.dispute) box.append(el('span','争议位置　'+p.dispute))
    const sources=optionalEvidence(book,['D1','D2','PAIR','WEIGH',p.scoreRef,...(p.dispute?['DISPUTE']:[])],'comparison')
    const basis=videos.flatMap(v=>v.items.flatMap((i,n)=>p.basis.includes(i.id)?[v.id+' · 问题 '+(n+1)]:[]))
    sources.append(el('b','纳入本次比较的独立问题'),el('p',basis.join('、')||'无'))
    box.append(sources)
  } else {
    const fail = videos.some(v=>v.items.some(i=>i.ruleId==='Q02'))
    const pair = videos.map(v=>v.id).sort().join(',')==='A,B'
    box.append(el('b',fail ? '无法标注 · 请登记播放异常' : !pair ? '仅分类 · 正式规则只适用于 A/B 配对'
      : d.videos.filter(v=>v.id!=='ref').some((v,_,all)=>v.up!==all[0].up) ? '参考文案不同 · 请核对同一请求后再比较' : '待确认 · 暂缓比较'),
      evidence(book,[fail?'FAIL':'TASK',...(pair&&!fail?['DISPUTE']:[])],'适用范围'))
  }
  const selected = d.videos.find(x=>x.source===d.selected)
  for (const v of videos) {
    if (!selected || v.id !== selected.id) continue
    const cards = selected.cards
    v.items.forEach((i,n)=>{
      const source = cards.findIndex(c => c.id === sourceCardId(i))
      const card = cards[source]
      const section = el('article','','pe-box pe-entry')
      const title = '问题 '+(n+1)
      const label = included(i.ruleId) ? names[i.ruleId] : state(i.ruleId)+' · '+names[i.ruleId]
      // Workflow outcomes have no S/E label of their own. Never promote a candidate
      // category to a final match just because the model cited it first.
      const workflow: Record<string,string> = { OUT:'SCOPE', DUP:'ROOT', Q01:'TASK', Q02:'FAIL' }
      const primary = workflow[i.ruleId] ?? i.ruleId
      const info = evidence(book,i.refs.filter(id => id === primary),'判定依据')
      if (i.id !== card.id) info.append(el('b','对应原文片段'),el('p',i.observation,'pe-quote'))
      info.append(el('b','人工原文 · 输入卡 '+(source+1)),el('p',card.description),markGenerated(el('b','条件分析'), hasContent(i.analysis)),el('p',i.analysis),
        markGenerated(el('b','影响范围与依据'), hasContent(i.impact)),el('p',i.impact || '不适用'))
      if (i.upQuote) info.append(el('b','参考文案原文'),el('p',i.upQuote,'pe-quote'))
      info.append(markGenerated(el('b','参考文案影响'), hasContent(i.upEffect)),el('p',i.upEffect || (r.missingUp.includes(v.id)?'上下文缺失':'不适用')))
      if(i.duplicateOf) info.append(el('p','同根首条 · 问题 '+(v.items.findIndex(item=>item.id===i.duplicateOf)+1)))
      const heading = el('div','','pe-issue-heading')
      heading.append(el('b',title),el('strong',label,included(i.ruleId)?'pe-included':''))
      section.append(heading,row(el('span',i.description,'pe-grow'),copyBtn(i.description)))
      if (i.severity) {
        const severity = el('span','程度　'+i.severity,'pe-severity')
        severity.hidden = true
        const toggle = button('',()=>{
          severity.hidden = !severity.hidden
          toggle.setAttribute('aria-expanded',String(!severity.hidden))
        },'pe-severity-toggle')
        toggle.setAttribute('aria-label',title+' 程度')
        toggle.setAttribute('aria-expanded','false')
        heading.append(toggle)
        section.append(severity)
      }
      if (i.confirm) section.append(el('b','请确认　'+i.confirm,'pe-notice'))
      section.append(info)
      const other = i.refs.filter(id => id !== primary)
      const categories = other.filter(id => Object.hasOwn(book.labels,id) || Object.hasOwn(book.exclude,id))
      const context = other.filter(id => !categories.includes(id))
      const contrast = i.contrast.trim()
      if (categories.length || hasContent(contrast)) {
        const comparison = optionalEvidence(book,categories,'contrast')
        const heading = comparison.querySelector('summary')!
        if (hasContent(contrast)) heading.after(markGenerated(el('b','区别说明')), el('p',contrast))
        else heading.after(el('p','本次判定未说明具体区别，请结合下方条款核对。'))
        if (categories.length) heading.after(el('p','仅供对照，未判定为 ' + categories.join('、') + '。','section-hint'))
        section.append(comparison)
      }
      if (context.length) section.append(optionalEvidence(book,context,'context'))
      results.append(section)
    })
  }
  return results
}

export function editor(d:Draft, data:Decisions, apply:()=>void, cancel:()=>void) {
  const box=el('section','','pe-box pe-results')
  const warning=el('small','修订中 · 原结果暂不可复制。请逐项核对依据，比较项须重新填写。','pe-notice')
  const pairBox=el('div','','pe-stack')
  const vlist=d.videos.filter(v=>v.id!=='ref')
  const eligible=vlist.map(v=>v.id).sort().join(',')==='A,B' && (vlist[0].up||'')===(vlist[1].up||'')
  box.append(row(el('b','人工修订'),button('取消修订',cancel)),warning)
  function resetComparison() {
    data.comparison=null
    pairBox.replaceChildren()
    if(!eligible || data.videos.some(v=>v.items.some(i=>i.ruleId==='Q02'))) return
    const mainRelation: NonNullable<Pair['mainRelation']>={A:'未说明',B:'未说明'}
    const extent: NonNullable<Pair['extent']>={A:'未说明',B:'未说明'}
    const p:Pair={mainRelation,extent,gsb:'',margin:-1,scoreRef:'',reason:'',basis:[],dispute:null}
    const pending=data.videos.some(v=>v.items.some(i=>i.ruleId==='Q01'))
    const options=comparisonOptions(data)
    const margin=select('Margin',[],'',s=>{
      p.margin=s ? Number(s) : -1
      p.scoreRef=s ? 'M'+s : ''
    })
    function resetMargin(gsb: string) {
      const values = gsb ? options.margins(gsb) : [...new Set(options.allow.flatMap(options.margins))]
      margin.replaceChildren(new Option('分差',''), ...values.sort((a,b)=>a-b).map(n=>new Option(String(n),String(n))))
      p.margin=-1
      p.scoreRef=''
    }
    resetMargin('')
    pairBox.append(el('small',options.when+'，可选 '+options.allow.join('、'),'pe-notice'),
      el('b',pending?'请核对未决项的影响，可暂缓比较':'重新确认 A/B 相对比较'),
      ...(['A','B'] as const).map(side=>row(el('small',side),
        select(side+' 主要空间关系',[['未说明','关系未说明'],['基本成立','基本成立'],['明显受损','明显受损']],
          mainRelation[side],s=>{mainRelation[side]=s as typeof mainRelation.A}),
        select(side+' 影响范围',[['未说明','范围未说明'],['局部','局部'],['多处','多处']],
          extent[side],s=>{extent[side]=s as typeof extent.A}))),
      row(select('GSB',[['','待确认'],...options.allow.map((g):[string,string]=>[g,g])],'',s=>{
        p.gsb=s
        data.comparison=s?p:null
        resetMargin(s)
      }),margin),
      input('','重新填写比较依据',s=>{p.reason=s},true),
      input('','如有争议，写明位置和原因',s=>{p.dispute=s||null}))
  }
  for(const v of data.videos) v.items.forEach((i,n)=>{
    const card=el('section','','pe-entry')
    const source = vlist.find(x=>x.id===v.id)!.cards.findIndex(c=>c.id===sourceCardId(i))
    card.append(el('b',v.id+' · 问题 '+(n+1)+' · 输入卡 '+(source+1)),el('small',i.observation))
    const fields=el('div','','pe-stack')
    function drawFields(){
      fields.replaceChildren()
      const props = ['description','analysis','reason','contrast','upQuote','upEffect'] as const
      const labels = ['专业描述','条件对应','判定理由','相近类别辨析','参考文案原文片段','参考文案影响']
      props.forEach((k,j)=>fields.append(el('small',labels[j]),input(i[k]||'',labels[j],s=>{
        if(k==='upQuote'||k==='upEffect') i[k]=s||null
        else i[k]=s
        resetComparison()
      },true)))
      fields.append(el('small','规则索引（逗号分隔）'),input(i.refs.join(','),'规则索引',s=>{i.refs=s.split(/[,，\s]+/).filter(Boolean);resetComparison()}))
      if(included(i.ruleId)) fields.append(input(i.severity||'','严重程度',s=>{i.severity=s;resetComparison()}),
        input(i.impact||'','影响依据',s=>{i.impact=s;resetComparison()},true))
      if(i.ruleId.startsWith('Q')) fields.append(input(i.confirm||'','待确认事项',s=>{i.confirm=s;resetComparison()}))
      if(i.ruleId==='DUP') fields.append(select('同根首条',[['','选择首条'],...v.items.slice(0,n).flatMap((x,j):[string,string][]=>included(x.ruleId) && sourceCardId(x)!==sourceCardId(i) ? [[x.id,'问题 '+(j+1)]] : [])],
        i.duplicateOf||'',s=>{i.duplicateOf=s;resetComparison()}))
    }
    card.append(select('修订分类',Object.entries(names).map(([key,value])=>[key,key+' · '+value]),i.ruleId,code=>{
      i.ruleId=code
      i.refs=[({DUP:'ROOT',OUT:'SCOPE',Q01:'TASK',Q02:'FAIL'} as Record<string,string>)[code]||code]
      i.severity=i.impact=i.confirm=i.duplicateOf=i.upQuote=i.upEffect=null
      i.reason=i.analysis=i.contrast=''
      drawFields()
      resetComparison()
    }),fields)
    drawFields()
    box.append(card)
  })
  resetComparison()
  box.append(pairBox,button('校验并保存修订',()=>{
    if(data.comparison) data.comparison.basis=data.videos.flatMap(v=>v.items.filter(i=>included(i.ruleId)).map(i=>i.id))
    apply()
  },'pe-solid'))
  return box
}
