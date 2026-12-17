import type { PageContext, PageVideo } from './protocol'

const LABEL_MAP: Record<string, keyof PageContext> = {
  队列名称: 'queueName',
  队列名: 'queueName',
  所属队列: 'queueName',
  质检队列: 'queueName',
  验收队列: 'queueName',
  标注队列: 'queueName',
  队列: 'queueName',
  项目名称: 'queueName',
  项目名: 'queueName',
  任务id: 'taskId',
  taskid: 'taskId',
  任务编号: 'taskId',
  batchid: 'batchId',
  批次id: 'batchId',
  批次编号: 'batchId',
  批次号: 'batchId',
  数据id: 'dataId',
  题目id: 'dataId',
  dataid: 'dataId',
  子任务id: 'subTaskId',
  subtaskid: 'subTaskId',
  总题数: 'totalQuestions',
  题目总数: 'totalQuestions',
  本包题数: 'totalQuestions',
  子任务题数: 'totalQuestions',
  任务总题数: 'totalQuestions',
  数据总数: 'totalQuestions',
  总条数: 'totalQuestions',
  质检人: 'inspector',
  质检员: 'inspector',
  质检人员: 'inspector',
  质检同学: 'inspector',
  初检人: 'inspector',
  一检人: 'inspector',
  质检账号: 'inspector',
  质检姓名: 'inspector',
  inspector: 'inspector',
  qcuser: 'inspector',
  原始生成提示词: 'prompt',
  生成提示词: 'prompt',
  提示词: 'prompt',
  prompt: 'prompt',
  up: 'prompt',
  userprompt: 'prompt',
  userprompt中文: 'prompt',
  prompt中文: 'prompt',
}

const EXPLICIT_QUEUE_KEYS = new Set([
  '队列名称', '队列名', '所属队列', '质检队列', '验收队列', '标注队列', '队列',
])

function normalizeKey(raw: string): string {
  return raw.toLowerCase().replace(/[\s_\-：:（）()【】[\]]/g, '')
}

function matchLabel(raw: string): keyof PageContext | undefined {
  const k = normalizeKey(raw)
  return Object.hasOwn(LABEL_MAP, k) ? LABEL_MAP[k] : undefined
}

function readNodeText(el: Element): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value.trim()
  if (el.querySelector('br,p,div')) return ((el as HTMLElement).innerText ?? el.textContent ?? '').trim()
  return (el.textContent ?? '').trim()
}

function isPlayerToolbarNode(el: Element): boolean {
  const txt = (el.parentElement?.textContent ?? el.textContent ?? '')
  return /帧索引|常驻进度条|显示模式|固定高度/.test(txt)
}

function validateFieldValue(key: keyof PageContext, raw: string): string {
  const val = raw.trim()
  if (!val) return ''
  if (/^(中文|展开|收起|复制|查看|编辑|未设置|--|—|-)$/.test(val)) return ''
  if (matchLabel(val)) return ''
  if (/^(参考图片|生成视频|参考视频|生成图片|视频[a-dA-D])$/.test(val)) return ''
  if (/^(pe\s*prompt|pe\s*output|pe)\s*[:：\n]?$/i.test(val)) return ''

  if (key === 'taskId' || key === 'batchId' || key === 'subTaskId' || key === 'dataId') {
    const clean = val.replace(/^[:：\s]+/, '').trim()
    if (!/^[\w.#:-]{1,200}$/.test(clean)) return ''
    return clean
  }
  if (key === 'totalQuestions') {
    const m = val.match(/^(\d{1,7})\s*(?:道?题|条数据|条)?$/)
    return m ? m[1] : ''
  }
  if (key === 'inspector') {
    if (val.length > 48 || /\n/.test(val) || /^(全部|请选择|未分配|暂无)$/.test(val)) return ''
    return val
  }
  if (key === 'queueName') {
    if (val.length > 180 || /\n/.test(val)) return ''
    return val
  }
  return val
}

function findSiblingValue(node: Element, key: keyof PageContext): string {
  if (node instanceof HTMLLabelElement && node.control) {
    return validateFieldValue(key, readNodeText(node.control))
  }
  // Table / Ant Descriptions pair: th -> td, or .ant-descriptions-item-label -> .ant-descriptions-item-content
  for (let n: Element | null = node, depth = 0; n && depth < 5; n = n.parentElement, depth++) {
    for (let next = n.nextElementSibling; next; next = next.nextElementSibling) {
      if (next.matches('button,svg,img,script,style,[role=button]')) continue
      if (next.querySelector('video') || next.childElementCount > 12) return ''
      const raw = readNodeText(next)
      if (!raw || /^(中文|展开|收起|复制)$/.test(raw)) continue
      const checked = validateFieldValue(key, raw)
      if (checked) return checked
      return ''
    }
  }
  return ''
}

// Task counters may be split across nested badges. Inspect the counter group
// itself, since its parent can also contain the video player.
function taskCounters(el: Element): { total?: string; progress?: string } | undefined {
  const text = el.textContent?.trim() ?? ''
  if (!text || text.length > 500 || !/(?:总数|完成)\s*[:：]/.test(text)) return
  if (/帧索引|显示模式|常驻进度条/.test(text) ||
      el.closest('footer,pre,textarea,[contenteditable=true]') || el.querySelector('video,script')) return

  const progress = text.match(/(?:已)?完成\s*[:：]\s*(\d{1,7})\s*[/／]\s*(\d{1,7})(?![\d.])/)
  const total = text.match(/(?:^|[^\u4e00-\u9fff])总数\s*[:：]\s*(\d{1,7})(?![\d.])/)
  // Do not treat generic counts in the prompt or answer area as question totals.
  if (!el.closest('header,.toolbar,[class*="header" i],[role="banner"]') &&
      !/子任务标注|验证任务|准确率\s*[:：]|错误\s*[:：]/.test(text)) return
  return {
    total: total?.[1],
    progress: progress && Number(progress[2]) > 0 && Number(progress[1]) <= Number(progress[2])
      ? progress[2] : undefined,
  }
}

function extractPaginationTotal(doc: Document): string {
  // 1. Explicit pagination total text: e.g. "共 50 题" / "共 50 条"
  const pagers = doc.querySelectorAll(
    '.ant-pagination-total-text, .pagination-total, [class*="pagination"], header, .toolbar, [class*="header"]'
  )
  for (const el of pagers) {
    if (el.querySelector('video') || isPlayerToolbarNode(el)) continue
    const txt = (el.textContent ?? '').trim()
    if (txt.length > 120) continue
    const mTotal = txt.match(/共\s*(\d{1,6})\s*(?:道?题|条数据|条)/)
    if (mTotal) return mTotal[1]
    const mLabeledRatio = txt.match(/(?:题目|进度|题号|当前)\s*[:：]?\s*\d{1,6}\s*\/\s*(\d{1,6})(?!\s*fps)/i)
    if (mLabeledRatio) return mLabeledRatio[1]
  }

  // 2. Question switcher ratio adjacent to 上一题/下一题/上一条/下一条/切换 (e.g. "1/50 键盘 ← / → 切换")
  for (const el of doc.querySelectorAll('body *:not(script,style,svg)')) {
    if (el.childElementCount > 6 || el.querySelector('video') || isPlayerToolbarNode(el)) continue
    const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (!txt || txt.length > 90) continue
    if (/(?:上一[题条]|下一[题条]|←\s*\/\s*→\s*切换|题目切换)/.test(txt)) {
      const m = txt.match(/\b(\d{1,6})\s*\/\s*(\d{1,6})\b/)
      if (m && Number(m[1]) >= 1 && Number(m[2]) >= Number(m[1])) {
        return m[2]
      }
    }
  }
  return ''
}

export function extractPageContext(doc: Document): PageContext {
  let parsedUrl: URL | null = null
  try {
    parsedUrl = new URL(doc.URL)
  } catch {
    parsedUrl = null
  }
  const hashQuery = parsedUrl?.hash.includes('?') ? parsedUrl.hash.slice(parsedUrl.hash.indexOf('?') + 1) : ''
  const hashParams = new URLSearchParams(hashQuery)
  const param = (...names: string[]) => {
    for (const k of names) {
      const v = parsedUrl?.searchParams.get(k) || hashParams.get(k)
      if (v && v.trim()) return v.trim()
    }
    return ''
  }

  const result: PageContext = {
    queueName: param('queueName', 'queue', 'projectName'),
    taskId: param('taskId', 'task_id'),
    batchId: param('batchId', 'batch_id'),
    questionUrl: doc.URL || '',
    totalQuestions: validateFieldValue('totalQuestions', param('totalQuestions', 'totalCount', 'total')),
    inspector: param('inspector', 'qcUser', 'qc_user'),
    dataId: param('dataId', 'data_id', 'questionId', 'itemId'),
    subTaskId: param('subTaskId', 'sub_task_id'),
    projectId: param('projectId', 'project_id'),
    prompt: '',
  }

  let explicitQueue = result.queueName
  let upPrompt = ''
  let taskTotal = ''
  let progressTotal = ''

  for (const el of doc.querySelectorAll('body *:not(script,style,svg)')) {
    if (el.matches('[data-task-id]')) result.taskId ||= (el.getAttribute('data-task-id') ?? '').trim()
    if (el.matches('[data-batch-id]')) result.batchId ||= (el.getAttribute('data-batch-id') ?? '').trim()
    if (el.matches('[data-data-id]')) result.dataId ||= (el.getAttribute('data-data-id') ?? '').trim()
    if (el.matches('[data-queue-name]')) {
      const q = (el.getAttribute('data-queue-name') ?? '').trim()
      if (q) { result.queueName = q; explicitQueue = q }
    }
    if (el.matches('[data-total-questions],[data-total-count]')) {
      const t = (el.getAttribute('data-total-questions') ?? el.getAttribute('data-total-count') ?? '').trim()
      result.totalQuestions ||= validateFieldValue('totalQuestions', t)
    }
    if (el.matches('[data-inspector],[data-qc-user]')) {
      const insp = (el.getAttribute('data-inspector') ?? el.getAttribute('data-qc-user') ?? '').trim()
      result.inspector ||= validateFieldValue('inspector', insp)
    }

    if (!result.totalQuestions && !taskTotal && (el.childElementCount || el.matches('span,div,header'))) {
      const counters = taskCounters(el)
      taskTotal = counters?.total ?? ''
      progressTotal ||= counters?.progress ?? ''
    }

    if (el.childElementCount > 2 || el.closest('footer,[contenteditable=true]') || isPlayerToolbarNode(el)) {
      continue
    }

    const raw = (el.textContent ?? '').trim()
    if (!raw) continue

    const norm = normalizeKey(raw)
    const key = raw.length < 32 ? matchLabel(raw) : undefined
    if (key) {
      const val = findSiblingValue(el, key)
      if (val) {
        if (key === 'queueName' && EXPLICIT_QUEUE_KEYS.has(norm)) {
          explicitQueue ||= val
          result.queueName = explicitQueue
        } else if (!result[key]) {
          result[key] = val
        }
      }
    }

    // Inline key:value inside leaf elements (e.g. "batchId: 59706007", "质检人：张三", "总题数：40")
    if (!el.childElementCount && raw.length <= 240) {
      const inline = raw.match(/^([^:：\n]{1,20})[：:]\s*([\s\S]+)$/)
      if (inline) {
        const iNorm = normalizeKey(inline[1])
        const iKey = matchLabel(inline[1])
        if (iKey) {
          const val = validateFieldValue(iKey, inline[2])
          if (val) {
            if (iKey === 'queueName' && EXPLICIT_QUEUE_KEYS.has(iNorm)) {
              explicitQueue ||= val
              result.queueName = explicitQueue
            } else if (!result[iKey]) {
              result[iKey] = val
            }
          }
        }
      }

      if (key === 'prompt' || (inline && matchLabel(inline[1]) === 'prompt')) {
        const heading = normalizeKey(inline?.[1] ?? raw)
        if (/^(up|userprompt(中文)?|原始生成提示词)$/.test(heading)) {
          upPrompt ||= inline ? inline[2].trim() : findSiblingValue(el, 'prompt')
        }
      }
    } else if (key === 'prompt') {
      const heading = normalizeKey(raw)
      if (/^(up|userprompt(中文)?|原始生成提示词)$/.test(heading)) {
        upPrompt ||= findSiblingValue(el, 'prompt')
      }
    }
  }

  if (upPrompt) result.prompt = upPrompt

  if (!result.queueName) {
    const trail = [...doc.querySelectorAll('nav li, .ant-breadcrumb li, .ant-breadcrumb-link, [role=navigation] li')]
      .map(el => readNodeText(el))
      .filter(v => v && !/^[/›>]$/.test(v))
    const end = trail.findIndex(v => /子任务标注|任务详情|质检详情|验收详情|数据标注/.test(v))
    if (end > 0) result.queueName = trail[end - 1]
  }

  if (!result.totalQuestions) {
    result.totalQuestions = taskTotal || progressTotal || extractPaginationTotal(doc)
  }

  return result
}

export function simpleHash(input: string): string {
  let h1 = 0xdeadbeef ^ input.length
  let h2 = 0x41c6ce57 ^ input.length
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
}

export function deriveQuestionKey(ctx: PageContext, videos: PageVideo[]): string {
  let urlBase = ctx.questionUrl
  try {
    const u = new URL(ctx.questionUrl)
    // Keep pathname + hash route + stable ID params, strip expiring tokens
    const stableParams = ['projectId', 'taskId', 'batchId', 'subTaskId', 'dataId', 'questionId', 'itemId', 'index', 'page']
      .map(k => u.searchParams.get(k) ? `${k}=${u.searchParams.get(k)}` : '')
      .filter(Boolean)
      .join('&')
    urlBase = `${u.origin}${u.pathname}${stableParams ? '?' + stableParams : ''}${u.hash.split('&token=')[0]}`
  } catch {
    // keep raw urlBase
  }

  if (ctx.dataId) {
    return 'q_' + simpleHash(JSON.stringify([ctx.taskId, ctx.batchId, ctx.subTaskId, ctx.dataId]))
  }

  const videoPaths = videos.map(v => `${v.role}:${v.host}${v.pathname}`).join('|')
  if (ctx.taskId || ctx.batchId || ctx.subTaskId || videoPaths) {
    return 'q_' + simpleHash(JSON.stringify([urlBase, ctx.taskId, ctx.batchId, ctx.subTaskId, videoPaths, ctx.prompt.slice(0, 200)]))
  }

  return 'q_' + simpleHash(urlBase || 'blank')
}
