import { makeIcon, autoSizeTextarea, ICON_PLUS, ICON_CLOSE, ICON_CHEVRON_DOWN, ICON_SPARKLE, paintGeneration, generationMetrics } from '../composer'
import { spatialBook as SpatialBook, checkComparison } from './policy'
import { MSG_SCAN_PAGE, type PageSnapshot, type SyncedVideoMeta } from '../protocol'
import { backendPost, extractFramesApi, fetchFullFrameApi, getSpatialConfig, LocalConnectionError, syncVideoToBackend } from '../transfer'
import { discover, type Scene } from './discovery'
import { sourceCardId, hasInput, addCard, autoTime, framePlan, fresh, payload, syncPrompts, needsModel, type Decisions, type Card, type Draft, type Evidence, type Offset, type Policy, type Report, type Video } from './state'
import { showConditions, button, editor, el, input, pendingReport, renderReport, type ReportSection, row, select } from './view'

const MODE = 'avi_project:v1'
const byId = (id: string) => document.getElementById(id)!
const message = (err: unknown) => err instanceof Error ? err.message : String(err)
const evaluated = (d: Draft) => d.videos.filter(v => v.id !== 'ref')
const locked = (v: Video) => v.cards.some(c => c.frames.length)

async function scan(): Promise<Scene> {
  const windowId = (await chrome.windows.getCurrent()).id
  return discover(await chrome.runtime.sendMessage({ type: MSG_SCAN_PAGE, windowId }) as PageSnapshot)
}

interface Job { requestId: string; abort: AbortController; startedAt: number; tickTimer: number; stage: string }
interface Sync { percent?: number; failed?: boolean; meta?: SyncedVideoMeta; status: string; loading: boolean }

interface Topbar {
  progress(tone: 'idle' | 'syncing' | 'ready' | 'error', percent: number, label: string, tooltip: string): void
  update(): void
  reset(): void
  modelQuickWrap: HTMLElement
  syncModel(cfg: any): void
}

export function installProjects(resume: () => void, copy: (s: string) => Promise<boolean>, bar: Topbar) {
  const view = byId('spatialView')
  const main = byId('peMain')
  const footer = byId('peFooter')
  const toolbar = byId('peToolbar')
  const dialog = byId('pePreview') as HTMLDialogElement
  const picker = byId('projectPicker') as HTMLDetailsElement
  const quality = byId('qualityProject')
  const spatial = byId('spatialProject')
  const notice = el('div', '', 'pe-notice')
  notice.setAttribute('role', 'status')
  let ruleVersion: string | undefined
  let ruleRequest = 0
  let verified = new WeakSet<Report>()
  const editing = new WeakMap<Draft,Decisions>()
  let retryTimer = 0
  function retryRestore() {
    window.clearTimeout(retryTimer)
    retryTimer = window.setTimeout(() => {
      if (isSpatial() && draft?.report && !verified.has(draft.report) && !jobs.has(draft)) {
        void loadSettings()
      }
    }, 3000)
  }
  let offline = false
  async function loadRules() {
    window.clearTimeout(retryTimer)
    const seq = ++ruleRequest
    ruleVersion = undefined
    verified = new WeakSet()
    main.querySelector('.pe-results')?.replaceWith(pendingReport(draft,!!draft && jobs.has(draft)))
    try {
      const book = await backendPost<typeof SpatialBook>('/spatial/rules')
      if (seq !== ruleRequest) return
      if (JSON.stringify(book)!==JSON.stringify(SpatialBook)) throw Error('空间规则库与扩展不一致，请更新后端并重新构建、加载扩展')
      ruleVersion = book.version
      offline = false
      if (draft) { renderFooter(); void restore(draft) }
    } catch (err) {
      if (seq === ruleRequest) {
        offline = err instanceof LocalConnectionError
        if (offline) retryRestore()
        notify('规则校验失败，判定和复制已暂停。' + message(err))
        renderFooter()
      }
    }
  }
  let scene: Scene | undefined
  let draft: Draft | undefined
  let disconnected = ''
  const scratch: Draft = {
    key: 'scratch', selected: 'scratch', confirmed: false, revision: 0,
    videos: [{ source: 'scratch', id: '', cards: [] }],
  }
  addCard(scratch.videos[0])
  const scratchKey = 'avi_pe_rm:scratch:v1'
  let scratchTouched = false
  const scratchReady = chrome.storage.local.get(scratchKey).then(data => {
    const saved = data[scratchKey]
    if (!scratchTouched && saved?.key === scratch.key && Array.isArray(saved.videos?.[0]?.cards)) {
      Object.assign(scratch, saved)
      if (isSpatial()) draw()
    }
  }).catch(() => notify('无法读取空间标注临时记录'))
  let sequence = 0
  let previewSeq = 0
  let policy: Policy | undefined
  let modelSaving = false
  const displayKey = 'avi_pe_rm:reportSections:v1'
  const visibleSections = new Set<ReportSection>(['contrast'])
  function applyDisplay() {
    view.dataset.visibleSections = [...visibleSections].join(' ')
  }
  applyDisplay()
  const displayReady = chrome.storage.local.get(displayKey).then(data => {
    const saved = data[displayKey]
    if (!Array.isArray(saved)) return
    visibleSections.clear()
    for (const key of saved) visibleSections.add(key)
    applyDisplay()
  }).catch(() => notify('无法读取结果显示设置，已使用默认值。'))
  const consentKey = 'avi_pe_rm:consent:v1'
  let authorized = false
  let consentChanged = false
  const consentReady = chrome.storage.local.get(consentKey).then(data => {
    if (!consentChanged) authorized = data[consentKey] !== false
  }).catch(() => notify('无法读取空间标注授权，请在设置中检查。'))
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
  const notify = (text: string) => {
    notice.textContent = text
    notice.classList.toggle('pe-ok', /^(已核对|修订已校验|正在判定)/.test(text))
  }
  function store(key: string, value: unknown) {
    const snapshot = structuredClone(value)
    saving = saving.then(() => chrome.storage.local.set({ [key]: snapshot }))
      .catch(() => notify('本机保存失败，请检查浏览器存储空间'))
  }
  function save(d: Draft) {
    if (d === scratch) {
      scratchTouched = true
      store(scratchKey, d)
      return
    }
    if (drafts.get(d.key) === d) store(d.key, d)
  }
  function invalidate(d: Draft, promptChange = false) {
    if (jobs.has(d)) stop(d)
    d.revision++
    delete d.previousReport
    if (!promptChange) {
      d.report = undefined
      delete d.pendingReport
    }
    editing.delete(d)
    if (d === draft) {
      main.querySelector('.pe-results')?.replaceWith(pendingReport(d))
      main.querySelectorAll('.pe-card .verdict-pill').forEach(node => node.remove())
      const state = main.querySelector('.pe-progress')
      if (state) state.textContent = '输入已变更 · 请重新生成'
      notify('')
      renderFooter()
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

  function applyConfig(cfg: any) {
    configRequest++
    const model = cfg.activeModel
    const current = cfg.models[model]
    policy = { model, endpoint: current.url, thinking: current.thinkingLevel,
      timeout: cfg.timeout, maxRetries: cfg.maxRetries }
    bar.syncModel(cfg)
    renderFooter()
  }

  async function loadSettings() {
    void loadRules()
    const seq = ++configRequest
    try {
      const cfg = await getSpatialConfig()
      if (seq === configRequest) applyConfig(cfg)
    } catch (err) {
      if (seq !== configRequest) return
      policy = undefined
      bar.syncModel(null)
      notify('无法读取空间模型配置，请检查本地后端。' + message(err))
      renderFooter()
    }
  }

  function switchProject(pe: boolean) {
    sequence++
    closePreview()
    view.hidden = !pe
    byId('workbenchView').hidden = pe
    byId('settingsView').hidden = true
    byId('projectName').textContent = (pe ? spatial : quality).querySelector('strong')!.textContent
    spatial.setAttribute('aria-pressed', String(pe))
    quality.setAttribute('aria-pressed', String(!pe))
    bar.reset()
    if (pe) {
      if (!draft) drawScratch()
      else { renderFooter(); updateProgress() }
      void loadSettings()
      void refresh()
    } else resume()
  }
  function closePicker() {
    picker.open = false
    picker.querySelector('summary')!.focus()
  }
  document.addEventListener('click', event => {
    if (!picker.contains(event.target as Node)) picker.open = false
  }, true)
  picker.addEventListener('focusout', event => {
    if (event.relatedTarget && !picker.contains(event.relatedTarget as Node)) picker.open = false
  })
  document.addEventListener('keydown', event => {
    if (picker.open && event.key === 'Escape') closePicker()
  })
  function choose(pe: boolean) {
    closePicker()
    touched = true
    if (isSpatial() !== pe) {
      store(MODE, pe ? 'spatial' : 'quality')
      switchProject(pe)
    }
  }
  spatial.onclick = () => choose(true)
  quality.onclick = () => choose(false)
  const ready = Promise.all([chrome.storage.local.get(MODE),consentReady,displayReady,scratchReady]).then(([data]) => {
    if (!touched && data[MODE] === 'spatial') switchProject(true)
  }).catch(() => {})

  async function refresh() {
    const seq = ++sequence
    try {
      const next = await scan()
      if (seq !== sequence || !isSpatial()) return
      const same = draft?.key === next.key
      const changed = scene?.prompt !== next.prompt
      const reconnect = !!disconnected
      if (same && draft) {
        disconnected = ''
        scene = next
        if (!changed) {
          if (reconnect) draw()
          else {
            updateFrameButtons()
            bar.update()
            startVideos()
          }
          return
        }
        if (syncPrompts(draft,next)) invalidate(draft,true)
        draw()
        void restore(draft)
        return
      }
      closePreview()
      let d = drafts.get(next.key)
      if (!d) {
        await saving
        const data = await chrome.storage.local.get(next.key)
        if (seq !== sequence || !isSpatial()) return
        d = data[next.key] || fresh(next)
        if (!d || d.key !== next.key) throw Error('无法读取草稿')
      }
      notify('')
      disconnected = ''
      scene = next
      remember(d)
      draft = d
      bar.reset()
      if (syncPrompts(d,next)) invalidate(d,true)
      if (d.report) verified.delete(d.report)
      draw()
      void restore(d)
      main.scrollTop = 0
    } catch (err) {
      if (seq !== sequence || !isSpatial()) return
      const reason = message(err)
      if (disconnected === reason) return
      disconnected = reason
      bar.reset()
      closePreview()
      if (draft) draw()
      else drawScratch()
    }
  }

  async function validate(d:Draft, report:Report, changes?:Decisions, expected: Report | null = report) {
    const version=ruleVersion
    const revision=d.revision
    if (!version || report.ruleVersion!==version || !report.seal) throw Error('规则未加载或旧协议结果已失效，请重新生成')
    const decisions=changes && structuredClone(changes)
    checkComparison(decisions ?? report.decisions)
    // Bind the comparison entered in this edit to this exact revision, even if the margin stays the same.
    const reviewedComparison=decisions?.comparison
      ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
          new TextEncoder().encode(JSON.stringify([report.seal,decisions])))), b=>b.toString(16).padStart(2,'0')).join('')
      : undefined
    const res=await backendPost<Report>(changes?'/spatial/revise':'/spatial/verify',{
      question:d.key, videos:payload(d), ruleVersion:version, report, decisions, reviewedComparison,
    })
    if (revision!==d.revision || (d.report ?? null)!==expected || version!==ruleVersion || !res.seal || res.ruleVersion!==version ||
        (!changes && res.seal!==report.seal)) throw Error('输入、结果或规则已变化，请重新核对')
    verified.add(res)
    return res
  }
  async function restore(d:Draft) {
    const report=d.report
    if (report && !ruleVersion && offline) retryRestore()
    if(!report || !ruleVersion || verified.has(report)) return
    try {
      d.report=await validate(d,report)
      if(d===draft) {
        if (/^(规则校验失败|无法读取空间模型配置|本机已保存结果|已拦截旧结果)/.test(notice.textContent || '')) notify('')
        draw()
      }
    } catch(err) {
      if (draft!==d || d.report!==report) return
      if (err instanceof LocalConnectionError) {
        notify('本机已保存结果，等待本地服务启动后自动校验')
        retryRestore()
      } else notify('已拦截旧结果 · '+message(err))
    }
  }
  function reportView(d:Draft, report:Report) {
    const changes=editing.get(d)
    const secureCopy=async (value:string)=>{
      try {
        const latest=await scan()
        if(d!==draft || !isSpatial() || latest.key!==d.key || scene?.prompt!==latest.prompt || editing.has(d)) throw Error('题目或输入已变化')
        const checked=await validate(d,report)
        if (draft!==d || editing.has(d) || checked.seal!==report.seal) throw Error('结果已变化')
        return await copy(value)
      } catch(err) {
        if(d===draft && report===d.report) {
          verified.delete(report)
          draw()
          notify('复制已拦截 · '+message(err))
        }
        return false
      }
    }
    if (!changes) {
      const result = renderReport(d,SpatialBook,secureCopy,()=>{
        const changes = structuredClone(report.decisions)
        for (const v of changes.videos) for (const item of v.items) delete item.reason
        editing.set(d,changes)
        draw()
      })
      const previous = d.previousReport
      if (previous) {
        const history = el('section','','pe-box pe-history')
        const compare = button('对比上次判定',async()=>{
          compare.disabled=true
          try {
            const old=await validate(d,previous,undefined,report)
            if (d.previousReport!==previous || draft!==d || jobs.has(d)) return
            history.replaceChildren(el('b','两次判定对比'))
            for (const [title,entry] of [['上次',old],['本次',report]] as const) {
              const p=entry.decisions.comparison
              history.append(el('p',title+' · '+entry.modelLabel+(entry.edited?'（人工修订）':'')+' · '+
                (p ? p.gsb+' / '+p.margin : '未比较')))
              for (const v of entry.decisions.videos) {
                history.append(el('p',v.id+' · '+(v.items.map(i=>i.ruleId+' '+i.observation).join('；') || '无')))
              }
              showConditions(history,entry)
              if (p) history.append(el('p',p.reason))
            }
            const a=old.fingerprints,b=report.fingerprints
            if (a && b) {
              const match=(x:unknown,y:unknown)=>x===y?'相同':'不同'
              history.append(el('small','观察事实'+match(a.facts,b.facts)+' · 协议'+match(a.protocol,b.protocol)+
                ' · 请求体'+(a.body && b.body ? match(a.body,b.body) : '不可比')+
                ' · JPEG '+match(a.images.map(i=>i.jpeg).join(),b.images.map(i=>i.jpeg).join())))
            } else history.append(el('small','旧版记录缺少完整指纹'))
          } catch(err) {
            compare.disabled=false
            notify('上次判定校验失败 · '+message(err))
          }
        })
        history.append(compare)
        result.append(history)
      }
      return result
    }
    return editor(d,changes,async()=>{
      const before=JSON.stringify(changes)
      try {
        const next=await validate(d,report,changes)
        if (editing.get(d)!==changes || before!==JSON.stringify(changes)) return
        d.report=next
        d.revision++
        editing.delete(d)
        save(d)
        if (draft===d) { notify('修订已校验'); draw() }
      } catch(err) { if(draft===d) notify('修订未通过 · '+message(err)) }
    },()=>{editing.delete(d);notify('');draw()})
  }

  function stop(d: Draft) {
    const job = jobs.get(d)
    if (!job) return
    jobs.delete(d)
    window.clearInterval(job.tickTimer)
    job.abort.abort()
    void backendPost('/spatial/stop', { requestId: job.requestId }).catch(() => {})
    if (draft === d) {
      draw()
      notify('已停止本题生成')
      renderFooter()
    }
  }

  async function run(d: Draft) {
    if (jobs.has(d)) return stop(d)
    const job: Job = { requestId: crypto.randomUUID(), abort: new AbortController(),
      startedAt: 0, tickTimer: 0, stage: '正在核对视频与参考文案…' }
    const revision = d.revision
    try {
      const videos = payload(d)
      if (d.videos.some(v => v.cards.some(c => extracting.has(c)))) throw Error('请等待佐证帧提取完成')
      if (!ruleVersion) throw Error('请先刷新并完成空间规则校验')
      const needsAI = needsModel(videos)
      const p = policy && { ...policy }
      if (needsAI) {
        if (!p) throw Error('请检查空间模型配置')
        if (!authorized) throw Error('空间标注外发已关闭，可在设置的「授权与帧」中开启。')
      }
      const previous = d.report
      editing.delete(d)
      save(d)
      notify('')
      job.startedAt = Date.now()
      jobs.set(d, job)
      job.tickTimer = window.setInterval(() => {
        if (draft !== d || jobs.get(d) !== job || !isSpatial()) return
        const submit = footer.querySelector<HTMLButtonElement>('.primary-btn')
        const label = submit?.querySelector('span')
        if (submit && label) paintGeneration(submit,label,job)
      },200)
      draw()
      const latest = await scan()
      if (latest.prompt !== scene?.prompt) throw Error('参考文案已变化，请刷新后重新核对')
      if (latest.key !== d.key || draft !== d || revision !== d.revision) throw Error('题目或输入已变化，请重新生成')
      if (jobs.get(d) !== job) return
      if (needsAI && (!authorized || policy?.endpoint !== p?.endpoint || policy?.model !== p?.model)) throw Error('授权或模型已变化，请重新生成')
      job.stage = needsAI ? '正在判定空间一致性…' : '正在保存检查记录…'
      if (draft === d) renderFooter()
      const timeout = p ? (p.timeout * (1 + p.maxRetries) + 60) * 1000 : 20000
      const res = await backendPost<{report:Report;requestId:string;cancelled?:boolean}>('/spatial/generate',
        { requestId:job.requestId, question:d.key, ruleVersion, authorized:needsAI && authorized, policy:needsAI?p:undefined, videos },
        {},job.abort.signal,timeout)
      if(jobs.get(d)!==job || res.cancelled || res.requestId!==job.requestId || revision!==d.revision) return
      if(!res.report?.seal || res.report.ruleVersion!==ruleVersion) throw Error('结果缺少校验或规则已变化')
      job.stage = '正在校验判定结果…'
      if (draft === d) renderFooter()
      const checked=await validate(d,res.report,undefined,previous ?? null)
      if(jobs.get(d)!==job || d.report!==previous || revision!==d.revision) return
      if (previous && verified.has(previous)) d.previousReport=previous
      d.report=checked
      delete d.pendingReport
      save(d)
      if (draft === d) {
        notify('')
        footer.scrollIntoView({ block: 'nearest' })
      }
    } catch (err) {
      if (draft === d && !job.abort.signal.aborted) notify(message(err))
    } finally {
      window.clearInterval(job.tickTimer)
      if (jobs.get(d) === job) {
        jobs.delete(d)
        if (draft === d) draw()
      }
      if (draft === d) renderFooter()
    }
  }

  function renderFooter() {
    const d = draft
    const actions = footer.querySelector<HTMLElement>('.generate-row') || el('div','','generate-row')
    for (const child of Array.from(footer.children)) if (child !== actions && child !== notice) child.remove()
    if (!footer.contains(notice)) footer.append(notice)
    if (!d?.confirmed || (disconnected && !jobs.has(d))) {
      actions.remove()
      return
    }
    const active = jobs.get(d)
    if (!active && d.pendingReport) footer.append(el('small','已保留上次结果，参考文案与上次不一致，原文恢复后将自动校验。','pe-notice'))
    if (!active && d.report && !ruleVersion) footer.append(el('small',offline ? '本机已保存结果，等待本地服务启动后自动校验。' : '本机已保存结果，等待规则校验。','pe-notice'))
    const report = d.report && verified.has(d.report) ? d.report : undefined
    if (active || report) {
      const feedback = el('div','','run-feedback')
      feedback.setAttribute('role','status')
      if (active) feedback.textContent = active.stage
      else if (report) {
        feedback.textContent = generationMetrics(report.modelLabel,report.elapsedSeconds,
          report.usage.total_tokens,report.usage.cached_tokens,report.costYuan)
        feedback.title = '请求次数 ' + report.attempts
      }
      footer.append(feedback)
    }
    const count = evaluated(d).reduce((n,v) => n + v.cards.filter(hasInput).length, 0)
    const all=evaluated(d)
    const modelNeeded=count>0
    if (modelNeeded && policy) {
      const missing=all.filter(v=>!v.up?.trim()).map(v=>v.id)
      if (missing.length) footer.append(el('small','未读取到视频 '+missing.join('、')+' 的参考文案，请在网页展开文案，等待自动读取。','pe-notice'))
    }
    const label = el('span')
    const submit = button('', () => run(d), 'primary-btn')
    submit.append(makeIcon(ICON_SPARKLE,'ui-icon ui-icon-sm btn-icon','1.45'),label)
    paintGeneration(submit,label,active,modelNeeded ? '生成标注结果' : '保存检查记录')
    submit.disabled = !active && (modelSaving || !ruleVersion || editing.has(d))
    if (isSpatial() && !actions.contains(bar.modelQuickWrap)) actions.prepend(bar.modelQuickWrap)
    actions.querySelector('.primary-btn')?.remove()
    actions.append(submit)
    if (!footer.contains(actions)) footer.append(actions)
  }

  function updateProgress() {
    if (!isSpatial()) return
    const videos = draft?.confirmed && !disconnected ? evaluated(draft) : []
    if (!videos.length) return bar.progress('idle', 0, '0%', disconnected || '等待识别或确认视频')
    const items = videos.map(v => syncs.get(v))
    const complete = items.every(item => item?.meta)
    const failed = items.some(item => item?.failed && !item.meta)
    const percent = Math.floor(items.reduce((n,item) => n + (item?.meta ? 100 : Math.min(99,item?.percent || 0)), 0) / videos.length)
    const tip = videos.map(v => '视频 ' + v.id + ' · ' + status(v)).join('\n')
    bar.progress(complete ? 'ready' : failed ? 'error' : 'syncing', percent, failed ? '!' : percent + '%', tip)
  }

  // Limit background indexing across question changes. Only schedule the active question.
  let running = 0
  function startVideos() {
    const d = draft
    if (!isSpatial() || !d?.confirmed || disconnected || scene?.key !== d.key) return updateProgress()
    for (const v of evaluated(d)) {
      if (running >= 2) break
      if (syncs.has(v)) continue
      const player = scene.candidates.find(c => c.source === v.source)?.page
      if (!player?.src) continue
      running++
      void capture(d, v, undefined, null, player).finally(() => {
        running--
        startVideos()
      })
    }
    updateProgress()
  }

  function status(v: Video) {
    const sync = syncs.get(v)
    const m = sync?.meta
    return m ? `${m.totalFrames} 帧 · ${m.fpsNumeric?.toFixed(2) ?? m.fps} fps · ${v.offset ?? '待定'} 起始` :
      sync?.status || (v.key ? '已保存帧索引' : '等待自动解析')
  }
  async function capture(d: Draft, v: Video, card?: Card, raw: string | null = null, autoPlayer?: Scene['candidates'][number]['page']) {
    const sync: Sync = syncs.get(v) || { loading:false, status:'' }
    if (sync.loading) return notify('本视频正在处理，请稍候')
    syncs.set(v, sync)
    sync.loading = true
    sync.failed = false
    if (draft === d && d.selected === v.source) updateBaseControls(v)
    if (card) extracting.add(card)
    function progress(text: string, percent?: number) {
      if (percent != null) sync.percent = percent
      sync.status = text
      if (draft === d) updateProgress()
    }
    try {
      if (!autoPlayer) notify('')
      progress('正在核对播放器…')
      const now = autoPlayer ? scene : await scan()
      const player = autoPlayer ?? now?.candidates.find(c => c.source === v.source)?.page
      if (now?.key !== d.key || !player || drafts.get(d.key) !== d) throw Error('题目或播放器已变化，请刷新')
      const meta = sync.meta ?? await syncVideoToBackend(player.src, '生成视频',
        (s, pct) => progress(s + (pct ? ' ' + pct + '%' : ''), pct), d.key + ':' + v.source)
      if (drafts.get(d.key) !== d || !d.videos.includes(v)) return
      if (locked(v) && meta.key !== v.key) throw Error('来源变化，请核对已有帧')
      sync.meta = meta
      v.key = meta.key
      v.seed = meta.seed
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
        card.frames.push(...data.frames.map(f => ({ ...f, cardId: card!.id, key: meta.key, videoId: v.id })))
        card.frames.sort((a,b) => a.decodedFrame - b.decodedFrame)
        autoTime(card)
        invalidate(d)
      }
      if (card.input === raw) card.input = ''
      save(d)
    } catch (err) {
      sync.failed = !sync.meta
      sync.status = '解析失败 · ' + message(err)
      if (draft === d && !autoPlayer) notify('视频 ' + v.id + ' · ' + message(err))
    } finally {
      sync.loading = false
      if (card) extracting.delete(card)
      if (draft === d) {
        updateProgress()
        if (d.selected === v.source) {
          if (card) draw()
          else {
            updateBaseControls(v)
            const retry = main.querySelector<HTMLButtonElement>('.pe-retry')
            if (retry) retry.hidden = !sync.failed
          }
        }
      }
    }
  }

  function updateBaseControls(v: Video) {
    for (const control of main.querySelectorAll<HTMLSelectElement>('[aria-label="网页帧基准"]')) {
      control.disabled = !!disconnected || locked(v) || !!syncs.get(v)?.loading
      control.value = String(v.override ?? '')
    }
  }

  function updateFrameButtons() {
    const player = !disconnected && scene?.candidates.find(x => x.source === draft?.selected)?.page
    const frame = player ? player.uiFrame : null
    const available = player && (frame != null || (player.readyState >= 2 && player.time != null))
    for (const btn of main.querySelectorAll<HTMLButtonElement>('.quick-frame-btn')) {
      btn.disabled = !available
      const label = btn.querySelector('.quick-frame-label')!
      const text = !available ? '等待当前帧…' : '添加当前帧' + (frame == null ? '' : ' #' + frame)
      if (label.textContent !== text) label.textContent = text
    }
  }

  function cardView(d: Draft, v: Video, c: Card, index: number) {
    const box = el('article', '', 'problem-card pe-card')
    const head = el('div','','problem-card-head')
    const summary = el('span','','card-summary')
    const fold = button('', () => {
      c.collapsed = !c.collapsed
      paintFold()
      save(d)
    }, 'card-fold-btn')
    const chevron = el('span','','card-chevron')
    chevron.append(makeIcon(ICON_CHEVRON_DOWN,'ui-icon ui-icon-xs','1.7'))
    fold.append(chevron,el('span','问题 ' + (index+1),'card-title'),summary)
    head.append(fold)
    if (!jobs.has(d) && d.report && verified.has(d.report)) {
      const items = d.report.decisions.videos.find(x=>x.id===v.id)?.items.filter(i=>sourceCardId(i)===c.id) || []
      if (items.length) {
        const labels = items.map(i=>i.ruleId.startsWith('Q') ? '待确认' : i.ruleId).join(' · ')
        const pill = el('span',labels,'verdict-pill')
        pill.title = labels
        head.append(pill)
      }
    }
    const remove = button('', () => {
      if (hasInput(c) && !confirm('删除此问题及其佐证帧？')) return
      v.cards = v.cards.filter(x => x !== c)
      invalidate(d)
      draw()
    },'card-del-btn')
    remove.title = (v.cards.length === 1 ? '重置问题 ' : '删除问题 ') + (index+1)
    remove.setAttribute('aria-label',remove.title)
    remove.append(makeIcon(ICON_CLOSE,'ui-icon ui-icon-xs','1.7'))
    head.append(remove)
    const wrap = el('div','','problem-card-body-wrap')
    const body = el('div','','problem-card-body')
    wrap.append(body)
    box.append(head,wrap)
    function paintFold() {
      box.classList.toggle('is-collapsed',c.collapsed)
      wrap.inert = c.collapsed
      fold.setAttribute('aria-expanded',String(!c.collapsed))
      summary.textContent = c.collapsed ? c.description.trim() || '未填写' : ''
    }
    paintFold()
    function changed() {
      updateCount(v, main.querySelector<HTMLElement>('.pe-tabs [aria-pressed=true]') || main)
      invalidate(d)
    }
    const desc = el('textarea','','desc-textarea')
    desc.rows = 2
    desc.placeholder = '描述观察到的实际问题现象…'
    desc.setAttribute('aria-label','问题 ' + (index+1) + ' 描述')
    desc.value = c.description
    desc.oninput = () => {
      c.description = desc.value
      autoSizeTextarea(desc)
      changed()
    }
    body.append(desc)
    if (c.frames.length) {
      const thumbs = el('div','','thumb-grid pe-thumbs')
      for (const f of c.frames) {
        const tile = el('div','','thumb-item')
        tile.tabIndex = 0
        tile.setAttribute('role','button')
        tile.title = '预览第 ' + f.frame + ' 帧 · ' + f.seconds + 's'
        tile.onclick = () => void preview(f,v)
        tile.onkeydown = e => {
          if (e.target===tile && (e.key==='Enter' || e.key===' ')) { e.preventDefault(); void preview(f,v) }
        }
        const image = el('img')
        image.src = f.thumb
        image.alt = '视频 ' + v.id + ' 第 ' + f.frame + ' 帧'
        const del = el('button','','thumb-remove')
        del.type = 'button'
        del.onclick = e => {
          e.stopPropagation()
          c.frames = c.frames.filter(x => x !== f)
          autoTime(c)
          invalidate(d)
          draw()
        }
        del.title = '移除第 ' + f.frame + ' 帧'
        del.setAttribute('aria-label',del.title)
        del.append(makeIcon(ICON_CLOSE,'ui-icon ui-icon-xs','1.8'))
        tile.append(image,el('span','#'+f.frame+' · '+f.seconds.toFixed(2)+'s','thumb-caption'),del)
        thumbs.append(tile)
      }
      body.append(thumbs)
    }
    const tools = el('div','','composer-toolbar')
    const current = button('', () => capture(d,v,c),'quick-frame-btn')
    current.append(makeIcon(ICON_PLUS,'ui-icon ui-icon-xs quick-frame-icon','1.8'),el('span','','quick-frame-label'))
    const extra = el('div','','pe-frame-options')
    extra.hidden = !c.input
    const range = button('', () => {
      extra.hidden = !extra.hidden
      range.setAttribute('aria-expanded',String(!extra.hidden))
      if (!extra.hidden) extra.querySelector('input')?.focus()
    },'frame-range-meta')
    range.title = '指定帧号或修改时间范围'
    range.setAttribute('aria-expanded',String(!extra.hidden))
    const value = el('span','','frame-range-value')
    function paintRange() {
      value.textContent = c.timeRange || '未选帧'
      range.classList.toggle('is-empty',!c.timeRange)
    }
    paintRange()
    if (c.frames.length) range.append(el('span',c.frames.length+'帧 ·','frame-range-count'))
    range.append(value,makeIcon(ICON_CHEVRON_DOWN,'ui-icon ui-icon-xs'))
    tools.append(current,range)
    if (d !== scratch) {
      const frames = input(c.input, '离散帧号，如 12, 38', s => { c.input = s; changed() })
      const add = () => capture(d,v,c,c.input)
      frames.onkeydown = e => { if (e.key==='Enter' && !e.isComposing) void add() }
      const extract = button('提取', add)
      frames.disabled = extract.disabled = !!disconnected
      const offset = select('网页帧基准', [['','自动校准'],['0','0 起始'],['1','1 起始']], String(v.override ?? ''), s => {
        v.override = v.offset = s ? Number(s) as Offset : undefined
        save(d)
        updateBaseControls(v)
        updateProgress()
      })
      extra.append(row(frames,extract),row(el('span','网页帧基准'),offset))
    }
    const time = input(c.timeRange, '问题时间范围（可选）', s => {
      c.manual = true
      c.timeRange = s
      paintRange()
      changed()
    })
    extra.append(row(time,button('按 PTS', () => { c.manual=false; autoTime(c); invalidate(d); draw() })))
    body.append(tools,extra)
    return box
  }

  function updateCount(v: Video, container: HTMLElement = main) {
    const badge = container.querySelector<HTMLElement>('.title-count-sup')
    if (!badge) return
    const count = v.cards.filter(hasInput).length
    badge.hidden = !count
    badge.textContent = count ? String(count) : ''
    badge.closest('button')?.setAttribute('aria-label', v.id + '视频，' + count + '个问题')
  }

  function composer(d: Draft,v: Video,tabs?: HTMLElement) {
    if (!v.cards.length) addCard(v)
    const zone = el('section','','panel-section zone-section pe-input')
    const bar = el('div','','section-bar')
    const heading = el('div','','section-title-wrap section-title-with-sup')
    heading.append(el('h2','问题输入','section-title'))
    if (!tabs) heading.append(el('span','','title-count-sup'))
    const add = button('新增问题', () => {
      addCard(v)
      save(d)
      draw()
      main.querySelector<HTMLTextAreaElement>('.pe-card:last-child textarea')?.focus()
    },'add-card-inline-btn')
    add.prepend(makeIcon(ICON_PLUS,'ui-icon ui-icon-xs','1.7'))
    bar.append(heading)
    if (tabs) bar.append(tabs)
    bar.append(add)
    const cards = el('div','','cards-list')
    cards.append(...v.cards.map((c,i) => cardView(d,v,c,i)))
    zone.append(bar,cards,footer)
    main.append(zone)
    if (!tabs) updateCount(v)
    updateFrameButtons()
    cards.querySelectorAll('textarea').forEach(autoSizeTextarea)
    tabs?.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest',inline:'nearest'})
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

  function drawScratch() {
    updateProgress()
    const v = scratch.videos[0]
    toolbar.replaceChildren()
    main.replaceChildren()
    composer(scratch,v)
    main.append(pendingReport())
    main.append(row(el('small',disconnected || '正在识别当前页面…','pe-grow'),button('刷新',refresh)),
      el('small','临时记录保存在本机，不会自动写入题目。'))
    renderFooter()
  }

  function draw() {
    const d = draft
    if (!d) return drawScratch()
    const current = scene
    if (!current || d.key !== current.key) return
    const scroll = main.scrollTop
    bar.update()
    const refreshButton = button('刷新', () => {
      for (const v of evaluated(d)) if (syncs.get(v)?.failed) syncs.delete(v)
      void loadSettings()
      void refresh()
    })
    const count = evaluated(d).length
    const tabs = el('div', '', 'pe-tabs')
    const excluded = current.references + d.videos.length - count
    const title = `${count} 条待评` + (excluded ? ` · 已排除 ${excluded} 条参考视频` : '')
    tabs.title = title
    tabs.setAttribute('aria-label', title)
    toolbar.replaceChildren()
    main.replaceChildren()
    if (disconnected) main.append(el('small', '保留上次题目 · ' + disconnected))
    if (scratch.videos[0].cards.some(c => c.description || c.timeRange)) {
      const notes = el('details')
      notes.append(el('summary', '查看临时记录'))
      for (const c of scratch.videos[0].cards) notes.append(el('p', [c.timeRange,c.description].filter(Boolean).join(' ')))
      main.append(notes)
    }
    renderFooter()
    if (!d.confirmed) {
      updateProgress()
      toolbar.append(row(el('strong','确认视频','pe-grow'),refreshButton))
      main.append(mapPlayers(d,current),footer,pendingReport())
      return
    }
    const videos = evaluated(d)
    const v = videos.find(x => x.source === d.selected)!
    for (const entry of videos) {
      const tab = button(entry.id + '视频', () => {
        d.selected = entry.source
        save(d)
        draw()
        main.scrollTop = 0
      })
      tab.dataset.videoId = entry.id
      tab.append(el('span','','title-count-sup'))
      updateCount(entry,tab)
      tab.setAttribute('aria-pressed', String(v === entry))
      tabs.append(tab)
    }
    const retry = button('重试', () => {
      retry.hidden = true
      void capture(d,v)
    }, 'pe-retry')
    retry.hidden = !syncs.get(v)?.failed
    retry.disabled = !!disconnected
    composer(d,v,tabs)
    updateBaseControls(v)
    main.append(retry)
    if (!jobs.has(d) && d.report && ruleVersion && verified.has(d.report)) main.append(reportView(d,d.report))
    else main.append(pendingReport(d,jobs.has(d)))
    main.append(el('small', '参考图、参考视频、IP 及场景布局一致性请在原平台人工判断。播放异常时请走异常流程。'))
    main.scrollTop = scroll
    startVideos()
  }

  function clear() {
    if (!draft || !scene) {
      if (!confirm('清空空间标注临时记录？')) return
      scratch.videos[0].cards = []
      delete scratch.overrides
      addCard(scratch.videos[0])
      save(scratch)
      drawScratch()
      return
    }
    if (!confirm('仅清空本题的空间记录与结果？')) return
    stop(draft)
    closePreview()
    draft = fresh(scene)
    remember(draft)
    save(draft)
    notify('')
    bar.reset()
    draw()
  }

  return {
    get spatial() { return isSpatial() },
    get context() { return scene?.context },
    get referenceKey() { return disconnected ? '' : draft?.key || '' },
    get prompt() { return draft?.videos.find(v => v.source === draft?.selected)?.up || '' },
    get overrides() { return (draft || scratch).overrides ??= {} },
    saveOverrides() { save(draft || scratch) },
    applyConfig,
    setModelSaving(value: boolean) { modelSaving = value; renderFooter() },
    loadRules,
    displayReady,
    sectionVisible(key: ReportSection) { return visibleSections.has(key) },
    setSectionVisible(key: ReportSection, show: boolean) {
      if (show) visibleSections.add(key)
      else visibleSections.delete(key)
      applyDisplay()
      store(displayKey,[...visibleSections])
    },
    get preferences() {
      const current = draft
      const video = current?.videos.find(v => v.source === current.selected)
      const endpoint = policy?.endpoint
      return {
        allowed: authorized,
        host: endpoint ? new URL(endpoint).host : '',
        offset: video?.override ?? null,
        video: video?.id,
        locked: !current?.confirmed || !video || !!disconnected || locked(video) || !!syncs.get(video)?.loading,
      }
    },
    setConsent(yes: boolean) {
      consentChanged = true
      authorized = yes
      store(consentKey,yes)
    },
    setOffset(offset: Offset | null) {
      const video = draft?.videos.find(v => v.source === draft?.selected)
      if (!draft || !video || locked(video) || syncs.get(video)?.loading) return
      video.override = video.offset = offset ?? undefined
      save(draft)
      updateBaseControls(video)
    },
    clear, refresh, ready,
  }
}
