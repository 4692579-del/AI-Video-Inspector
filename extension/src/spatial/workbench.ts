import { MSG_SCAN_PAGE, type PageSnapshot, type SyncedVideoMeta } from '../protocol'
import { backendPost, extractFramesApi, fetchFullFrameApi, getConfigApi, syncVideoToBackend } from '../transfer'
import { discover, type Scene } from './discovery'
import { addCard, autoTime, framePlan, fresh, payload, type Card, type Draft, type Evidence, type Offset, type Policy, type Report, type Video } from './state'
import { button, check, el, input, renderReport, row, rules, select } from './view'

const POLICY = 'avi_pe_rm:policy:v1'
const MODE = 'avi_project:v1'
const byId = (id: string) => document.getElementById(id)!
const message = (err: unknown) => err instanceof Error ? err.message : String(err)
const evaluated = (d: Draft) => d.videos.filter(v => v.id !== 'ref')
const locked = (v: Video) => v.cards.some(c => c.frames.length)

async function scan(): Promise<Scene> {
  const windowId = (await chrome.windows.getCurrent()).id
  return discover(await chrome.runtime.sendMessage({ type: MSG_SCAN_PAGE, windowId }) as PageSnapshot)
}

interface Job { requestId: string; abort: AbortController }
interface Sync { meta?: SyncedVideoMeta; status: string; loading: boolean }

export function installProjects(resume: () => void, copy: (s: string) => Promise<boolean>) {
  const view = byId('spatialView')
  const main = byId('peMain')
  const footer = byId('peFooter')
  const toolbar = byId('peToolbar')
  const dialog = byId('pePreview') as HTMLDialogElement
  const quality = byId('qualityProject')
  const spatial = byId('spatialProject')
  const notice = el('div', '', 'pe-notice')
  notice.setAttribute('role', 'status')
  const settings = el('details')
  const controls = el('div', '', 'pe-stack')
  settings.append(el('summary', '模型与请求策略'), controls)
  const guide = rules()
  let scene: Scene | undefined
  let draft: Draft | undefined
  let sequence = 0
  let previewSeq = 0
  let policy: Policy | undefined
  let levels: Record<string, string> = {}
  let authorized = ''
  let touched = false
  let configRequest = 0
  let saving = Promise.resolve()
  const jobs = new Map<Draft, Job>()
  const syncs = new WeakMap<Video, Sync>()
  const extracting = new WeakSet<Card>()
  const drafts = new Map<string, Draft>()
  // Persist every question, retain only active work and a small recent set in memory.
  function remember(d: Draft) {
    drafts.delete(d.key)
    drafts.set(d.key, d)
    for (const [key, old] of drafts) {
      if (drafts.size <= 6) break
      if (old !== d && !jobs.has(old) && !old.videos.some(v => syncs.get(v)?.loading)) drafts.delete(key)
    }
  }
  const isSpatial = () => !view.hidden
  const notify = (text: string) => { notice.textContent = text }
  function store(key: string, value: unknown) {
    const snapshot = structuredClone(value)
    saving = saving.then(() => chrome.storage.local.set({ [key]: snapshot }))
      .catch(() => notify('本机保存失败，请检查浏览器存储空间'))
  }
  function save(d: Draft) {
    if (drafts.get(d.key) === d) store(d.key, d)
  }
  function invalidate(d: Draft) {
    d.revision++
    d.report = undefined
    d.edited = false
    if (d === draft) {
      main.querySelector('.pe-results')?.remove()
      notify('')
    }
    save(d)
  }
  function closePreview() {
    previewSeq++
    dialog.close()
    dialog.replaceChildren()
  }
  async function preview(frame: Evidence, v: Video) {
    if (v.key !== frame.key || v.id !== frame.videoId || v.offset == null) return notify('帧绑定无效')
    const seq = ++previewSeq
    const img = el('img')
    img.alt = '佐证原图'
    img.src = frame.thumb
    const title = el('strong', `视频 ${v.id} · #${frame.frame} · ${frame.seconds}s`)
    dialog.replaceChildren(row(title, button('关闭', closePreview)), img)
    dialog.showModal()
    try {
      const full = await fetchFullFrameApi('generated', frame.key, frame.frame, v.offset)
      if (seq === previewSeq && full.pts === frame.pts && full.decodedFrame === frame.decodedFrame) img.src = full.image
    } catch (err) { if (seq === previewSeq) title.textContent = message(err) }
  }

  async function loadSettings() {
    const seq = ++configRequest
    try {
      await saving
      const [cfg, saved] = await Promise.all([getConfigApi(), chrome.storage.local.get(POLICY)])
      if (seq !== configRequest) return
      const previous = saved[POLICY]
      levels = previous?.levels || Object.fromEntries(Object.entries<any>(cfg.models).map(([k,m]) => [k,m.thinkingLevel]))
      const selected = previous?.model || cfg.activeModel
      if (!cfg.models[selected]) authorized = ''
      const model = cfg.models[selected] ? selected : cfg.activeModel
      policy = { model, endpoint: cfg.models[model].url, thinking: levels[model] || cfg.models[model].thinkingLevel,
        timeout: previous?.timeout ?? cfg.timeout, maxRetries: previous?.maxRetries ?? cfg.maxRetries }
      function paint(p: Policy) {
        const current = cfg.models[p.model]
        const persist = () => {
          levels[p.model] = p.thinking
          store(POLICY, { model: p.model, levels, timeout: p.timeout, maxRetries: p.maxRetries })
        }
        const models = select('空间模型', Object.entries<any>(cfg.models).map(([k,m]) => [k,m.label || k]), p.model, k => {
          authorized = ''
          Object.assign(p, { model: k, endpoint: cfg.models[k].url, thinking: levels[k] || cfg.models[k].thinkingLevel })
          paint(p)
          renderFooter()
        })
        const level = select('思考程度', current.thinkingLevels.map((s:string) => [s,s]), p.thinking, s => { p.thinking = s; persist() })
        const timeout = el('input')
        timeout.type = 'number'
        timeout.min = '10'
        timeout.max = '300'
        timeout.value = String(p.timeout)
        timeout.onchange = () => {
          p.timeout = Math.min(300, Math.max(10, Math.round(Number(timeout.value))))
          timeout.value = String(p.timeout)
          persist()
        }
        const retries = select('重试', ['0','1','2'].map(s => [s,s]), String(p.maxRetries), s => { p.maxRetries = Number(s); persist() })
        controls.replaceChildren(models, row(el('span','思考程度'), level, el('span','重试'), retries),
          row(el('span', '超时（秒）'), timeout), el('small', current.keyConfigured ? '密钥已配置 · 独立策略自动保存' : '请在视频质量标注设置的共享模型库配置密钥'))
        persist()
      }
      paint(policy)
      renderFooter()
    } catch (err) {
      policy = undefined
      controls.replaceChildren(el('span', message(err)), button('重试', loadSettings))
      renderFooter()
    }
  }

  function switchProject(pe: boolean) {
    sequence++
    closePreview()
    view.hidden = !pe
    byId('workbenchView').hidden = pe
    byId('settingsView').hidden = true
    spatial.setAttribute('aria-pressed', String(pe))
    quality.setAttribute('aria-pressed', String(!pe))
    if (pe) {
      void loadSettings()
      void refresh()
    } else resume()
  }
  function choose(pe: boolean) {
    touched = true
    if (isSpatial() !== pe) {
      store(MODE, pe ? 'spatial' : 'quality')
      switchProject(pe)
    }
  }
  spatial.onclick = () => choose(true)
  quality.onclick = () => choose(false)
  const ready = chrome.storage.local.get(MODE).then(data => {
    if (!touched && data[MODE] === 'spatial') switchProject(true)
  }).catch(() => {})

  async function refresh() {
    const seq = ++sequence
    try {
      const next = await scan()
      if (seq !== sequence || !isSpatial()) return
      scene = next
      if (draft?.key === next.key) return
      closePreview()
      authorized = ''
      draft = undefined
      notify('')
      main.replaceChildren(el('p', '正在恢复本题…'))
      toolbar.replaceChildren()
      renderFooter()
      let d = drafts.get(next.key)
      if (!d) {
        await saving
        const data = await chrome.storage.local.get(next.key)
        if (seq !== sequence || !isSpatial()) return
        d = data[next.key] || fresh(next)
        if (!d || d.key !== next.key) throw Error('无法读取草稿')
      }
      remember(d)
      draft = d
      draw()
      main.scrollTop = 0
    } catch (err) {
      if (seq !== sequence || !isSpatial()) return
      draft = scene = undefined
      closePreview()
      toolbar.replaceChildren(button('刷新', refresh))
      main.replaceChildren(el('p', message(err), 'pe-box'))
      renderFooter()
    }
  }

  function stop(d: Draft) {
    const job = jobs.get(d)
    if (!job) return
    jobs.delete(d)
    job.abort.abort()
    void backendPost('/spatial/stop', { requestId: job.requestId }).catch(() => {})
    if (draft === d) { notify('已停止本题生成'); renderFooter() }
  }

  async function run(d: Draft) {
    if (jobs.has(d)) return stop(d)
    const job = { requestId: crypto.randomUUID(), abort: new AbortController() }
    const revision = d.revision
    try {
      const videos = payload(d)
      if (d.videos.some(v => v.cards.some(c => extracting.has(c)))) throw Error('请等待佐证帧提取完成')
      const needsAI = videos.some(v => v.cards.length)
      const p = policy && { ...policy }
      if (needsAI && (!p || authorized !== p.endpoint)) throw Error('请确认空间项目外发权限与模型配置')
      jobs.set(d, job)
      notify('正在判定…')
      renderFooter()
      if ((await scan()).key !== d.key || draft !== d || revision !== d.revision) throw Error('题目或输入已变化，请重新生成')
      if (jobs.get(d) !== job) return
      if (needsAI && authorized !== p?.endpoint) throw Error('授权已变化，请重新确认')
      const timeout = p ? (p.timeout * (1 + p.maxRetries) + 60) * 1000 : 20000
      const res = await backendPost<Report & { requestId: string; cancelled?: boolean }>('/spatial/generate',
        { requestId: job.requestId, authorized: needsAI, policy: needsAI ? p : undefined, videos }, {}, job.abort.signal, timeout)
      if (jobs.get(d) !== job || res.cancelled || res.requestId !== job.requestId || revision !== d.revision) return
      d.report = res
      d.edited = false
      save(d)
      if (draft === d) {
        notify('')
        draw()
        main.querySelector('.pe-results')?.scrollIntoView({ block: 'start' })
      }
    } catch (err) {
      if (draft === d && !job.abort.signal.aborted) notify(message(err))
    } finally {
      if (jobs.get(d) === job) jobs.delete(d)
      if (draft === d) renderFooter()
    }
  }

  function renderFooter() {
    const d = draft
    footer.replaceChildren(notice)
    if (!d?.confirmed) return
    const active = jobs.has(d)
    const count = evaluated(d).reduce((n,v) => n + v.cards.length, 0)
    if (count && policy) {
      const endpoint = policy.endpoint
      const consent = check('已获准向 ' + new URL(endpoint).host + ' 发送本题描述、指定帧及空间规则',
        authorized === endpoint, yes => { authorized = yes ? endpoint : '' })
      footer.append(consent)
    }
    const remaining = evaluated(d).filter(v => !v.checked).length
    const label = active ? '停止生成' : remaining ? '还有 ' + remaining + ' 条视频待检查'
      : count ? '生成判定 · ' + (policy?.model || '检查服务') : '本地判定 · 无模型调用'
    const submit = button(label, () => run(d), active ? 'pe-stop' : 'pe-primary')
    submit.disabled = !active && remaining > 0
    footer.append(submit)
  }

  function status(v: Video) {
    const sync = syncs.get(v)
    const m = sync?.meta
    return m ? `${m.totalFrames} 帧 · ${m.fpsNumeric?.toFixed(2) ?? m.fps} fps · ${v.offset ?? '待定'} 起始` :
      sync?.status || (v.key ? '已保存帧索引' : '按需同步 · 可仅填描述')
  }
  async function capture(d: Draft, v: Video, card?: Card, raw: string | null = null) {
    const sync: Sync = syncs.get(v) || { loading:false, status:'' }
    if (sync.loading) return notify('本视频正在处理，请稍候')
    syncs.set(v, sync)
    sync.loading = true
    const offsetControl = main.querySelector<HTMLSelectElement>('[aria-label="网页帧基准"]')
    if (offsetControl) offsetControl.disabled = true
    if (card) extracting.add(card)
    function progress(text: string) {
      sync.status = text
      if (draft === d && d.selected === v.source) {
        const node = main.querySelector('.pe-sync')
        if (node) node.textContent = text
      }
    }
    try {
      notify('')
      progress('正在核对播放器…')
      const now = await scan()
      const player = now.candidates.find(c => c.source === v.source)?.page
      if (now.key !== d.key || !player || drafts.get(d.key) !== d) throw Error('题目或播放器已变化，请刷新')
      const meta = sync.meta ?? await syncVideoToBackend(player.src, '生成视频',
        (s, pct) => progress(s + (pct ? ' ' + pct + '%' : '')), d.key + ':' + v.source)
      if (drafts.get(d.key) !== d || !d.videos.includes(v)) return
      if (locked(v) && meta.key !== v.key) throw Error('来源变化，请核对已有帧')
      sync.meta = meta
      v.key = meta.key
      save(d)
      if (!card || !v.cards.includes(card)) return
      const plan = framePlan(player, meta, v, raw)
      const frames = plan.frames.filter(n => !card.frames.some(f => f.frame === n))
      if (frames.length) {
        progress('提取指定帧…')
        const data = await extractFramesApi('generated', meta.key, frames, plan.offset)
        if (drafts.get(d.key) !== d || !v.cards.includes(card)) return
        if (data.invalid.length) throw Error(data.invalid[0].reason)
        if (data.video.key !== meta.key || data.video.frameOffset !== plan.offset || data.frames.length !== frames.length ||
          data.frames.some(f => !frames.includes(f.frame) || f.decodedFrame !== f.frame - plan.offset || f.seconds !== meta.timestamps[f.decodedFrame])) {
          throw Error('帧索引与视频不符，已拦截')
        }
        v.offset = plan.offset
        card.frames.push(...data.frames.map(f => ({ ...f, key: meta.key, videoId: v.id })))
        card.frames.sort((a,b) => a.decodedFrame - b.decodedFrame)
        autoTime(card)
        invalidate(d)
      }
      if (card.input === raw) card.input = ''
      save(d)
    } catch (err) {
      sync.status = '同步或提取未完成'
      if (draft === d) notify('视频 ' + v.id + ' · ' + message(err))
    } finally {
      sync.loading = false
      if (card) extracting.delete(card)
      if (draft === d && d.selected === v.source) draw()
    }
  }

  function cardView(d: Draft, v: Video, c: Card, index: number) {
    const box = el('section', '', 'pe-box pe-card')
    const fold = button((c.collapsed ? '▸ ' : '▾ ') + '问题 ' + (index + 1), () => {
      c.collapsed = !c.collapsed
      save(d)
      draw()
    })
    const remove = button('删除', () => {
      if ((c.description || c.frames.length) && !confirm('删除此问题及其佐证帧？')) return
      v.cards = v.cards.filter(x => x !== c)
      v.checked = false
      invalidate(d)
      draw()
    })
    const header = row(fold, el('small', c.frames.length + ' 帧', 'pe-grow'), remove)
    box.append(header)
    if (c.collapsed) {
      box.append(el('small', c.description.slice(0,60) || '待填写'))
      return box
    }
    const desc = input(c.description, '描述你观察到的现象、位置关系和持续时间', s => {
      c.description = s
      invalidate(d)
    }, true)
    const frames = input(c.input, '离散帧号，如 12, 38', s => { c.input = s; save(d) })
    const add = () => capture(d,v,c,c.input)
    frames.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) void add() }
    box.append(desc, row(frames, button('提取', add), button('+ 当前帧', () => capture(d,v,c))))
    if (c.frames.length) {
      const thumbs = el('div', '', 'pe-thumbs')
      for (const f of c.frames) {
        const tile = el('div')
        const show = button('', () => preview(f,v))
        const image = el('img')
        image.src = f.thumb
        image.alt = '视频 ' + v.id + ' 第 ' + f.frame + ' 帧'
        show.title = `${f.seconds}s · PTS ${f.pts} · 解码帧 ${f.decodedFrame}`
        show.append(image, '#' + f.frame)
        const del = button('×', () => {
          c.frames = c.frames.filter(x => x !== f)
          autoTime(c)
          invalidate(d)
          draw()
        })
        del.title = '移除此帧'
        tile.append(show, del)
        thumbs.append(tile)
      }
      box.append(thumbs)
    }
    box.append(row(input(c.timeRange, '问题时间范围（可选）', s => {
      c.manual = true
      c.timeRange = s
      invalidate(d)
    }), button('按 PTS', () => { c.manual = false; autoTime(c); invalidate(d); draw() })))
    return box
  }

  function mapPlayers(d: Draft, current: Scene) {
    const box = el('section', '', 'pe-box')
    box.append(el('strong','请核对视频对应关系'), el('small','按网页播放器确认标识，参考素材请选择“参考”。'))
    for (const v of d.videos) {
      const page = current.candidates.find(x => x.source === v.source)!.page
      const id = input(v.id === 'ref' ? '参考' : v.id, 'A、B、C…或参考', s => {
        v.id = s.trim() === '参考' ? 'ref' : s.trim().toUpperCase()
        save(d)
      })
      const title = el('span', `播放器 ${page.index + 1} · ${page.label} · ${page.pathname.split('/').pop()?.slice(-23)}`)
      box.append(row(title, id))
    }
    box.append(button('确认对应关系', () => {
      const videos = evaluated(d)
      if (!videos.length || d.videos.some(v => !/^(?:[A-Z]|\d{1,4}|ref)$/.test(v.id)) ||
        new Set(videos.map(v => v.id)).size !== videos.length) return notify('请填写不重复的字母或数字标识，或标为参考')
      d.confirmed = true
      d.selected = videos[0].source
      invalidate(d)
      draw()
    }, 'pe-primary'))
    return box
  }

  function draw() {
    const d = draft
    const current = scene
    if (!d || !current || d.key !== current.key) return
    const scroll = main.scrollTop
    const clear = button('清空本题', () => {
      if (!confirm('仅清空本题的空间记录与结果？')) return
      stop(d)
      closePreview()
      draft = fresh(current)
      remember(draft)
      save(draft)
      authorized = ''
      notify('')
      draw()
    })
    const refreshButton = button('刷新', () => { void loadSettings(); void refresh() })
    const count = evaluated(d).length
    const tabs = el('div', '', 'pe-tabs')
    const excluded = current.references + d.videos.length - count
    const title = `${count} 条待评` + (excluded ? ` · 已排除 ${excluded} 条参考视频` : '')
    toolbar.replaceChildren(row(el('strong', d.confirmed ? title : '确认视频', 'pe-grow'), refreshButton, clear))
    main.replaceChildren()
    renderFooter()
    if (!d.confirmed) {
      main.append(mapPlayers(d,current))
      return
    }
    const videos = evaluated(d)
    const v = videos.find(x => x.source === d.selected)!
    for (const entry of videos) {
      const tab = button(`视频 ${entry.id} · ${entry.cards.length}${entry.checked ? ' ✓' : ''}`, () => {
        d.selected = entry.source
        save(d)
        draw()
        main.scrollTop = 0
      })
      tab.setAttribute('aria-pressed', String(v === entry))
      tabs.append(tab)
    }
    toolbar.append(tabs)
    const offset = select('网页帧基准', [['','自动校准'],['0','0 起始'],['1','1 起始']], String(v.override ?? ''), s => {
      v.override = v.offset = s ? Number(s) as Offset : undefined
      save(d)
      draw()
    })
    offset.disabled = locked(v) || !!syncs.get(v)?.loading
    const info = el('section', '', 'pe-box')
    const statusLine = el('small', status(v), 'pe-grow pe-sync')
    const checked = check(v.checked ? (v.cards.length ? '已完整检查' : '已检查，未发现问题') : '尚未检查 · 看完后勾选',
      v.checked, yes => { v.checked = yes; invalidate(d); draw() })
    const add = button('+ 新增问题', () => {
      addCard(v)
      v.checked = false
      invalidate(d)
      draw()
      const areas = main.querySelectorAll('textarea')
      areas[areas.length - 1]?.focus()
    }, 'pe-solid')
    info.append(row(statusLine, offset, button('同步', () => capture(d,v))), row(checked, add))
    main.append(info)
    if (!v.cards.length) main.append(el('p', v.checked ? '已记录为人工检查无问题。' : '完整观看视频后，新增问题或勾选已检查。', 'pe-empty'))
    v.cards.forEach((c,i) => main.append(cardView(d,v,c,i)))
    if (d.report) main.append(renderReport(d, () => { d.revision++; save(d) }, draw, copy))
    main.append(el('small', '参考图、参考视频、IP 及场景布局一致性请在原平台人工判断。播放异常时请走异常流程。'), guide, settings)
    main.scrollTop = scroll
  }
  return { get spatial() { return isSpatial() }, refresh, ready }
}
