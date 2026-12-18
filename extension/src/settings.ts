import { reportSections, type ReportSection } from './spatial/view'
import { spatialBook as SpatialBook } from './spatial/policy'
import { saveApiConsent } from './drafts'
import { createModelIconEl, getModelIconPath } from './modelIcons'
import type { QuestionDraft } from './protocol'
import {
  createGptThinkingSlider,
  getShortModelDisplayName,
  getThinkingLevelName,
  isGptThinkingModel,
} from './thinkingControl'
import {
  backendPost, getSpatialConfig, saveSpatialConfig,
  getConfigApi,
  getRulesApi,
  getStatsApi,
  rebuildRulesApi,
  saveConfigApi,
} from './transfer'

export interface RuleCategory {
  id: string
  dimension: string
  subtype: string
  allowedSeverities: string[]
  standards: Record<string, string>
}

export interface SettingsCallbacks {
  getConsent: () => boolean
  setConsent: (v: boolean) => void
  getActiveDraft: () => Pick<QuestionDraft, 'frameOffsetOverride'> | null
  spatial?: {
    readonly preferences: { allowed: boolean; host: string; offset: 0 | 1 | null; video?: string; locked: boolean }
    loadRules(): Promise<void>
    displayReady: Promise<void>
    sectionVisible(key: ReportSection): boolean
    setSectionVisible(key: ReportSection, show: boolean): void
  }
  onFrameOffsetChanged: (val: 0 | 1 | null) => void
  onConfigUpdated: (cfg: any) => void
  onRulesUpdated: (rules: RuleCategory[]) => void
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

export function initSettingsController(container: HTMLElement, callbacks: SettingsCallbacks) {
  const spatial = callbacks.spatial
  const project = spatial ? 'spatial' : 'quality'
  const envFile = spatial ? '.env.spatial' : '.env'
  const save = spatial ? saveSpatialConfig : saveConfigApi
  let generation = 0
  let activeTab = 'models'
  let cachedConfig: any = null
  let editingModelSlug = ''
  let selectedStatsDate = ''

  function localTodayKey(): string {
    const d = new Date()
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }

  function shiftDateKey(dateKey: string, deltaDays: number): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey)
    if (!m) return ''
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  function formatCallTime(started: number | null | undefined, includeDate: boolean): string {
    if (!started || !Number.isFinite(started)) return ''
    const d = new Date(started * 1000)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    const ss = String(d.getSeconds()).padStart(2, '0')
    if (!includeDate) return `${hh}:${mm}:${ss}`
    const mo = String(d.getMonth() + 1).padStart(2, '0')
    const da = String(d.getDate()).padStart(2, '0')
    return `${mo}-${da} ${hh}:${mm}:${ss}`
  }

  async function renderTab(tab: string) {
    const seq = ++generation
    activeTab = tab
    container.scrollTop = 0
    document.querySelectorAll<HTMLButtonElement>('.settings-tabs .tab-btn').forEach(btn => {
      const isActive = btn.dataset.tab === tab
      btn.classList.toggle('active', isActive)
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false')
    })
    container.replaceChildren(el('div', 'settings-card', '正在读取…'))

    try {
      if (tab === 'models') await renderModelsTab()
      else if (tab === 'rules') await renderRulesTab()
      else if (tab === 'costs') await renderCostsTab()
      else if (tab === 'prefs') renderPrefsTab()
    } catch (err: any) {
      if (seq !== generation) return
      const box = el('div', 'settings-card')
      box.append(
        el('h3', '', '无法连接本地服务'),
        el('div', 'inline-error', err?.message || String(err)),
      )
      if (tab === 'rules' && spatial && container.querySelector('.pe-display-settings')) container.lastElementChild?.replaceWith(box)
      else container.replaceChildren(box)
    }
  }

  async function renderModelsTab() {
    const seq = generation
    const loaded = await (spatial ? getSpatialConfig() : getConfigApi())
    if (seq !== generation) return
    cachedConfig = loaded
    callbacks.onConfigUpdated(cachedConfig)
    const models: Record<string, any> = cachedConfig.models || {}
    const slugs = Object.keys(models)
    if (!editingModelSlug || (!models[editingModelSlug] && editingModelSlug !== '__new__')) {
      editingModelSlug = cachedConfig.activeModel || slugs[0] || '__new__'
    }

    const wrap = document.createDocumentFragment()

    // Card 1: Active Model Switcher + Global Request Settings
    const globalCard = el('section', 'settings-card')
    globalCard.append(el('h3', '', '当前启用模型与请求策略'))

    const globalGrid = el('div', 'form-grid')

    const activeItem = el('div', 'form-item full')
    activeItem.append(el('label', '', '当前调用模型（每道题仅合并调用一次）'))
    const activeSelectWrap = el('div', 'icon-select-wrap')
    const activeIconImg = document.createElement('img')
    activeIconImg.className = 'model-brand-icon'
    activeIconImg.alt = ''
    activeIconImg.setAttribute('aria-hidden', 'true')
    const activeSelect = el('select')
    activeSelect.setAttribute('aria-label', spatial ? '空间模型' : '视频质量模型')
    for (const slug of slugs) {
      const m = models[slug]
      const keyState = m.keyConfigured ? '✓密钥就绪' : `⚠未配 ${m.key}`
      activeSelect.add(new Option(`${m.label || m.id} [${keyState}]`, slug, false, slug === cachedConfig.activeModel))
    }
    const syncActiveSelectIcon = () => {
      const m = models[activeSelect.value]
      const src = m ? getModelIconPath(m.id || activeSelect.value, m.label || '') : ''
      if (src) {
        activeIconImg.src = src
        activeIconImg.hidden = false
        activeSelectWrap.classList.add('has-icon')
      } else {
        activeIconImg.hidden = true
        activeSelectWrap.classList.remove('has-icon')
      }
    }
    activeSelectWrap.append(activeIconImg, activeSelect)
    const activeKeyHint = el('div', 'section-hint')
    activeKeyHint.hidden = true
    activeItem.append(activeSelectWrap, activeKeyHint)

    const effortItem = el('div', 'form-item full')
    const effortLabel = el('label', '', '思考程度')
    const effort = el('select')
    effort.id = 'thinkingLevel'
    effortLabel.htmlFor = effort.id
    const hint = el('div', 'section-hint')
    const pending = new Map<string, string>()
    const settingsGptSlider = createGptThinkingSlider({
      onChange: level => {
        effort.value = level
        pending.set(activeSelect.value, level)
      },
    })
    settingsGptSlider.el.hidden = true
    function showEffort() {
      syncActiveSelectIcon()
      const slug = activeSelect.value
      const model = models[slug]
      const levels: string[] = model?.thinkingLevels || []
      effort.replaceChildren()
      effort.disabled = !levels.length
      const selectedLevel = pending.get(slug) ?? model?.thinkingLevel ?? levels[0] ?? ''
      for (const level of levels) {
        const budget = model.thinkingBudgets?.[level]
        const base = getThinkingLevelName(level, model, slug, 'settings')
        const label = budget ? base + ' · 最多 ' + budget + ' 思考 Token' : base
        effort.add(new Option(label, level, false, level === selectedLevel))
      }
      const useGptSlider = isGptThinkingModel(model, slug) && levels.length > 1
      effort.classList.toggle('sr-only', useGptSlider)
      effort.tabIndex = useGptSlider ? -1 : 0
      settingsGptSlider.el.hidden = !useGptSlider
      if (useGptSlider) {
        settingsGptSlider.update({
          modelName: getShortModelDisplayName(model, slug),
          levels,
          value: selectedLevel,
          getLabel: lvl => getThinkingLevelName(lvl, model, slug, 'settings'),
        })
        settingsGptSlider.setDisabled(effort.disabled)
      }
      hint.textContent = !levels.length ? '请重启本地后端以加载思考程度选项' :
        levels.includes('default') ? '自定义模型需支持 reasoning_effort，未确认时请沿用原配置。' :
        '按模型独立保存。提高思考程度可能增加耗时和费用。'
      if (model && !model.keyConfigured && model.key) {
        activeKeyHint.textContent = `⚠ 尚未配置 ${model.key}，可在下方「模型库管理」选中该模型直接填写并保存至本机 ${envFile}。`
        activeKeyHint.hidden = false
      } else {
        activeKeyHint.hidden = true
      }
    }
    activeSelect.onchange = showEffort
    effort.onchange = () => {
      const slug = activeSelect.value
      pending.set(slug, effort.value)
      const model = models[slug]
      if (model && isGptThinkingModel(model, slug) && (model.thinkingLevels || []).length > 1) {
        settingsGptSlider.update({
          modelName: getShortModelDisplayName(model, slug),
          levels: model.thinkingLevels,
          value: effort.value,
          getLabel: lvl => getThinkingLevelName(lvl, model, slug, 'settings'),
        })
      }
    }
    showEffort()
    effortItem.append(effortLabel, effort, settingsGptSlider.el, hint)

    const strategyGrid = el('div', 'form-grid-3')

    const timeoutItem = el('div', 'form-item')
    timeoutItem.append(el('label', '', '超时 (秒)'))
    const timeoutInput = el('input')
    timeoutInput.type = 'number'
    timeoutInput.min = '10'
    timeoutInput.max = '300'
    timeoutInput.value = String(cachedConfig.timeout ?? 60)
    timeoutItem.append(timeoutInput)

    const retryItem = el('div', 'form-item')
    retryItem.append(el('label', '', '重试 (次)'))
    const retryInput = el('input')
    retryInput.type = 'number'
    retryInput.min = '0'
    retryInput.max = '2'
    retryInput.value = String(cachedConfig.maxRetries ?? 1)
    retryItem.append(retryInput)

    const edgeItem = el('div', 'form-item')
    edgeItem.append(el('label', '', '图片长边 (px)'))
    const edgeInput = el('input')
    edgeInput.type = 'number'
    edgeInput.min = '384'
    edgeInput.max = '1536'
    edgeInput.step = '64'
    edgeInput.value = String(cachedConfig.imageEdge ?? 768)
    edgeItem.append(edgeInput)

    strategyGrid.append(timeoutItem, retryItem, edgeItem)
    globalGrid.append(activeItem, effortItem)

    const globalNotice = el('div', 'run-feedback')
    globalNotice.hidden = true

    const saveGlobalBtn = el('button', 'primary-btn', '切换并保存请求策略')
    saveGlobalBtn.onclick = async () => {
      saveGlobalBtn.disabled = true
      activeSelect.disabled = true
      effort.disabled = true
      settingsGptSlider.setDisabled(true)
      try {
        cachedConfig = await save({
          activeModel: activeSelect.value,
          thinkingLevels: Object.fromEntries(pending),
          timeout: Number(timeoutInput.value),
          maxRetries: Math.min(2, Math.max(0, Number(retryInput.value))),
          imageEdge: Number(edgeInput.value),
        })
        callbacks.onConfigUpdated(cachedConfig)
        Object.assign(models, cachedConfig.models)
        pending.clear()
        showEffort()
        const savedModel = cachedConfig.models?.[cachedConfig.activeModel]
        const savedLevelName = effort.value
          ? getThinkingLevelName(effort.value, savedModel, cachedConfig.activeModel, 'settings')
          : ''
        globalNotice.dataset.tone = 'ok'
        globalNotice.textContent = '已保存 · ' + cachedConfig.activeModel + (savedLevelName ? ' · 思考程度 ' + savedLevelName : '')
        globalNotice.hidden = false
      } catch (e: any) {
        globalNotice.dataset.tone = 'error'
        globalNotice.textContent = e?.message || String(e)
        globalNotice.hidden = false
      } finally {
        saveGlobalBtn.disabled = false
        activeSelect.disabled = false
        showEffort()
      }
    }

    globalCard.append(globalGrid, strategyGrid, saveGlobalBtn, globalNotice)
    wrap.append(globalCard)

    // Card 2: Model Library Management / Add Custom Model
    const editorCard = el('section', 'settings-card')
    const headRow = el('div', 'section-bar')
    headRow.append(el('h3', '', '模型库管理'))
    const addModelBtn = el('button', 'secondary-btn', '+ 新增模型')
    addModelBtn.onclick = () => {
      editingModelSlug = '__new__'
      void renderTab('models')
    }
    headRow.append(addModelBtn)
    editorCard.append(headRow)

    const pickItem = el('div', 'form-item full')
    pickItem.append(el('label', '', '选择要编辑的配置项'))
    const pickSelectWrap = el('div', 'icon-select-wrap')
    const pickSelect = el('select')
    for (const slug of slugs) {
      pickSelect.add(new Option(`${slug} · ${models[slug].label || models[slug].id}`, slug, false, slug === editingModelSlug))
    }
    if (editingModelSlug === '__new__') {
      pickSelect.add(new Option('（新建自定义模型配置）', '__new__', true, true))
    }
    const pickModelObj = editingModelSlug !== '__new__' ? models[editingModelSlug] : null
    const pickIcon = pickModelObj ? createModelIconEl(pickModelObj.id || editingModelSlug, pickModelObj.label || '') : null
    if (pickIcon) {
      pickSelectWrap.classList.add('has-icon')
      pickSelectWrap.append(pickIcon)
    }
    pickSelect.onchange = () => {
      editingModelSlug = pickSelect.value
      void renderTab('models')
    }
    pickSelectWrap.append(pickSelect)
    pickItem.append(pickSelectWrap)

    const isNew = editingModelSlug === '__new__'
    const current = isNew
      ? {
          provider: 'APINebula',
          label: '',
          id: '',
          key: 'APINEBULA_API_KEY',
          url: 'https://apinebula.cc/v1',
          apiFormat: 'responses',
          cacheMode: 'prefix',
          jsonMode: 'json_object',
          yuanPerMillion: [0.78, 3.9],
          cacheRead: 0.039,
          cacheWrite: '',
          options: { max_tokens: 1200 },
        }
      : models[editingModelSlug]

    const grid = el('div', 'form-grid')
    const mkInput = (labelText: string, val: string, full = false, placeholder = '') => {
      const box = el('div', full ? 'form-item full' : 'form-item')
      box.append(el('label', '', labelText))
      const inp = el('input')
      inp.type = 'text'
      inp.value = val
      if (placeholder) inp.placeholder = placeholder
      box.append(inp)
      grid.append(box)
      return inp
    }

    const slugInp = mkInput('配置标识 (唯一英文键)', isNew ? '' : editingModelSlug, false, '如 gpt-6.2-sol')
    if (!isNew) slugInp.readOnly = true
    const labelInp = mkInput('显示名称', current.label || '', false, '如 GPT-6.2 Sol')
    const idInp = mkInput('服务端 Model ID', current.id || '', false, '如 gpt-6.2-sol')
    const keyInp = mkInput(envFile + ' 密钥变量名', current.key || 'APINEBULA_API_KEY', false, '如 APINEBULA_API_KEY')

    const apiSecHead = el('div', 'settings-subhead form-item full', '接口协议与本地密钥')
    grid.append(apiSecHead)

    const urlInp = mkInput('HTTPS 接口地址 (Base URL 或完整端点)', current.url || '', true, '如 https://apinebula.cc/v1')

    const apiKeyBox = el('div', 'form-item full')
    const curEnvKey = String(current.key || '').trim()
    const curKeyOk = Boolean(curEnvKey && cachedConfig.envKeys?.[curEnvKey])
    const apiKeyLabel = el(
      'label',
      '',
      `API Key（仅写入本机 ${envFile}，不存入扩展 · ${curKeyOk ? '✓当前已配置，留空保持不变' : '⚠当前未配置'}）`,
    )
    const apiKeyInp = el('input')
    apiKeyInp.id = 'modelApiKeyInput'
    apiKeyInp.type = 'password'
    apiKeyInp.autocomplete = 'new-password'
    apiKeyInp.spellcheck = false
    apiKeyInp.placeholder = curKeyOk
      ? '已配置（输入新密钥并点击保存可覆盖本机 ' + envFile + '）'
      : `请输入 ${curEnvKey || 'API'} Key（仅保存在本地后端 ${envFile}）`
    apiKeyLabel.htmlFor = apiKeyInp.id
    apiKeyBox.append(apiKeyLabel, apiKeyInp)
    grid.append(apiKeyBox)

    const formatBox = el('div', 'form-item full')
    formatBox.append(el('label', '', 'API 接口协议'))
    const formatSel = el('select')
    formatSel.id = 'modelApiFormat'
    formatSel.add(new Option('Chat Completions (/chat/completions)', 'chat_completions', false, current.apiFormat !== 'responses' && current.apiFormat !== 'gemini_native' && current.apiFormat !== 'anthropic_messages'))
    formatSel.add(new Option('Responses API (/responses · OpenAI 推荐)', 'responses', false, current.apiFormat === 'responses'))
    formatSel.add(new Option('Gemini 原生 (/v1beta generateContent · Gemini 推荐)', 'gemini_native', false, current.apiFormat === 'gemini_native'))
    formatSel.add(new Option('Anthropic Messages (/messages · Claude 推荐)', 'anthropic_messages', false, current.apiFormat === 'anthropic_messages'))
    formatBox.append(formatSel)
    grid.append(formatBox)

    const cacheBox = el('div', 'form-item')
    cacheBox.append(el('label', '', '规则上下文缓存模式'))
    const cacheSel = el('select')
    cacheSel.add(new Option('隐式前缀缓存 (自动命中·不发 cache_control)', 'prefix', false, current.cacheMode === 'prefix'))
    cacheSel.add(new Option('显式 ephemeral 缓存', 'ephemeral', false, current.cacheMode === 'ephemeral'))
    cacheSel.add(new Option('不标记缓存', 'none', false, current.cacheMode === 'none'))
    cacheBox.append(cacheSel)

    const jsonBox = el('div', 'form-item')
    jsonBox.append(el('label', '', 'JSON 结构约束'))
    const jsonSel = el('select')
    jsonSel.add(new Option('response_format: json_object', 'json_object', false, current.jsonMode !== 'none'))
    jsonSel.add(new Option('仅提示词约束 JSON', 'none', false, current.jsonMode === 'none'))
    jsonBox.append(jsonSel)
    grid.append(cacheBox, jsonBox)

    const pricingSecHead = el('div', 'settings-subhead form-item full', '计费单价与视觉精细度')
    grid.append(pricingSecHead)

    const inRateInp = mkInput('输入单价 (¥/百万Token)', String(current.yuanPerMillion?.[0] ?? 0.8))
    const outRateInp = mkInput('输出单价 (¥/百万Token)', String(current.yuanPerMillion?.[1] ?? 2.7))
    const cacheReadInp = mkInput('缓存读单价 (¥/百万Token, 选填)', current.cacheRead !== undefined ? String(current.cacheRead) : '')
    const cacheWriteInp = mkInput('缓存写单价 (¥/百万Token, 选填)', current.cacheWrite !== undefined ? String(current.cacheWrite) : '')

    const detailBox = el('div', 'form-item')
    detailBox.append(el('label', '', '图片理解精细度 (detail)'))
    const detailSel = el('select')
    detailSel.add(new Option('默认（不指定）', '', false, !current.imageDetail))
    detailSel.add(new Option('xhigh（超高精度视觉）', 'xhigh', false, current.imageDetail === 'xhigh'))
    detailSel.add(new Option('high（高清视觉）', 'high', false, current.imageDetail === 'high'))
    detailSel.add(new Option('low（低分辨率省费）', 'low', false, current.imageDetail === 'low'))
    detailBox.append(detailSel)
    grid.append(detailBox)

    const modelEdgeInp = mkInput(
      '模型图片长边下限 (px, 选填)',
      current.imageEdge !== undefined ? String(current.imageEdge) : '',
      false,
      '留空沿用全局设置',
    )

    const envChips = el('div', 'env-chips-row')
    for (const [k, ok] of Object.entries(cachedConfig.envKeys || {})) {
      const chip = el('span', `env-chip ${ok ? 'is-ok' : 'is-missing'}`, `${k} · ${ok ? '已配置' : '未配置'}`)
      envChips.append(chip)
    }

    const editorNotice = el('div', 'run-feedback')
    editorNotice.hidden = true

    const btnRow = el('div', 'generate-row')
    const saveModelBtn = el('button', 'primary-btn', isNew ? '保存新模型并启用' : '保存模型配置')
    saveModelBtn.onclick = async () => {
      const slug = slugInp.value.trim()
      if (!slug) {
        editorNotice.dataset.tone = 'error'
        editorNotice.textContent = '请填写配置标识'
        editorNotice.hidden = false
        return
      }
      saveModelBtn.disabled = true
      try {
        const envKeyName = keyInp.value.trim()
        const rawSecret = apiKeyInp.value.trim()
        const nextModels = { ...models }
        nextModels[slug] = {
          ...(current.provider ? { provider: current.provider } : {}),
          label: labelInp.value.trim() || idInp.value.trim(),
          id: idInp.value.trim(),
          key: envKeyName,
          url: urlInp.value.trim(),
          apiFormat: formatSel.value,
          cacheMode: cacheSel.value,
          jsonMode: jsonSel.value,
          options: current.options || { max_tokens: 1200 },
          yuanPerMillion: [Number(inRateInp.value || 0), Number(outRateInp.value || 0)],
          ...(cacheReadInp.value.trim() !== '' ? { cacheRead: Number(cacheReadInp.value) } : {}),
          ...(cacheWriteInp.value.trim() !== '' ? { cacheWrite: Number(cacheWriteInp.value) } : {}),
          imageDetail: detailSel.value || '',
          imageEdge: modelEdgeInp.value.trim() !== '' ? Number(modelEdgeInp.value) : '',
        }
        cachedConfig = await save({
          models: nextModels,
          activeModel: isNew ? slug : cachedConfig.activeModel,
          ...(rawSecret && envKeyName ? { apiKeys: { [envKeyName]: rawSecret } } : {}),
        })
        apiKeyInp.value = ''
        callbacks.onConfigUpdated(cachedConfig)
        editingModelSlug = slug
        if (seq === generation) await renderModelsTab()
      } catch (e: any) {
        editorNotice.dataset.tone = 'error'
        editorNotice.textContent = e?.message || String(e)
        editorNotice.hidden = false
      } finally {
        saveModelBtn.disabled = false
      }
    }
    btnRow.append(saveModelBtn)

    if (!isNew && slugs.length > 1) {
      const delModelBtn = el('button', 'ghost-btn danger-hover', '删除此模型')
      delModelBtn.onclick = async () => {
        const nextModels = { ...models }
        delete nextModels[editingModelSlug]
        const fallback = Object.keys(nextModels)[0]
        cachedConfig = await save({
          models: nextModels,
          activeModel: cachedConfig.activeModel === editingModelSlug ? fallback : cachedConfig.activeModel,
        })
        callbacks.onConfigUpdated(cachedConfig)
        editingModelSlug = cachedConfig.activeModel
        if (seq === generation) await renderModelsTab()
      }
      btnRow.append(delModelBtn)
    }

    editorCard.append(pickItem, grid, envChips, btnRow, editorNotice)
    wrap.append(editorCard)
    container.replaceChildren(wrap)
  }

  async function spatialRules() {
    const book = await backendPost<typeof SpatialBook>('/spatial/rules')
    if (JSON.stringify(book)!==JSON.stringify(SpatialBook)) throw Error('空间规则与扩展不一致，请更新后重新加载')
    const categories: RuleCategory[] = Object.entries(book.refs).map(([id,ref]) => {
      const example = 'example' in ref && ref.example ? '\n原例　' + ref.example : ''
      return { id, dimension: '', subtype: ref.location, allowedSeverities: ['条款'],
        standards: { '条款': ref.quote + example } }
    })
    book.supplement.cases.forEach((c,i)=>categories.push({ id: '补充'+(i+1), dimension: '',
      subtype: c.title ?? ('项目补充 · '+c.ref), allowedSeverities: ['案例'], standards: { '案例': c.text } }))
    categories.push({ id: '人工', dimension: '', subtype: '人工核对项与案例',
      allowedSeverities: ['说明'], standards: { '说明': [...book.manual,
        ...book.cases.map(c => c.location + ' · PDF 第' + c.page + '页 · ' + c.purpose)].join('\n') } })
    return { title: book.title, version: book.version, count: categories.length, categories }
  }

  async function renderRulesTab() {
    const seq = generation
    if (spatial) {
      await spatial.displayReady
      if (seq !== generation) return
      const display = el('section', 'settings-card pe-display-settings')
      display.append(el('h3', '', '结果显示设置'),
        el('div', 'section-hint', '仅控制显示，不影响 AI 生成。重新开启即可查看已有内容。'))
      for (const key of Object.keys(reportSections) as ReportSection[]) {
        const label = el('label','audio-toggle-wrap pe-section-switch')
        const toggle = el('input','audio-toggle-input')
        toggle.type = 'checkbox'
        toggle.setAttribute('role','switch')
        toggle.checked = spatial.sectionVisible(key)
        toggle.onchange = () => spatial.setSectionVisible(key,toggle.checked)
        label.append(el('span','',reportSections[key]),toggle,el('span','audio-toggle-track'))
        display.append(label)
      }
      container.replaceChildren(display,el('div','settings-card','正在读取规则…'))
    }
    const data = spatial ? await spatialRules() : await getRulesApi()
    if (seq !== generation) return
    if (!spatial) callbacks.onRulesUpdated(data.categories || [])

    const card = el('section', 'settings-card')
    const bar = el('div', 'section-bar')
    bar.append(el('h3', '', data.title || 'R2V RFT数据标注规则V4'))
    const rebuildBtn = el('button', 'secondary-btn', '从 DOCX 重建')
    const notice = el('div', 'run-feedback')
    notice.hidden = true

    rebuildBtn.onclick = async () => {
      rebuildBtn.disabled = true
      rebuildBtn.textContent = '正在解析 DOCX…'
      try {
        if (spatial) {
          await backendPost('/spatial/rules/rebuild')
          await spatial.loadRules()
        } else {
          const fresh = await rebuildRulesApi()
          callbacks.onRulesUpdated(fresh.categories || [])
        }
        if (seq === generation) await renderRulesTab()
      } catch (e: any) {
        notice.dataset.tone = 'error'
        notice.textContent = e?.message || String(e)
        notice.hidden = false
      } finally {
        rebuildBtn.disabled = false
        rebuildBtn.textContent = '从 DOCX 重建'
      }
    }
    bar.append(rebuildBtn)

    const metaLine = el(
      'div',
      'section-hint',
      spatial ? `${data.version} · 空间条款、判定示例与人工核对项` : `共 ${data.count} 条合法分类规则 · 版本摘要 ${(data.version || '').slice(0, 12)} · 程序强制校验合法组合`,
    )

    const searchInp = el('input', 'rules-search-input')
    searchInp.type = 'search'
    searchInp.placeholder = '按编号、分类名称或标准关键词快速筛选…'
    searchInp.setAttribute('aria-label', '筛选标注规则')

    const listEl = el('div', 'rules-list')
    const categories = (data.categories || []) as RuleCategory[]

    const renderFiltered = (q: string) => {
      const kw = q.trim().toLowerCase()
      const frag = document.createDocumentFragment()
      let shown = 0
      for (const cat of categories) {
        const hay = `${cat.id} ${cat.dimension} ${cat.subtype} ${Object.values(cat.standards || {}).join(' ')}`.toLowerCase()
        if (kw && !hay.includes(kw)) continue
        shown += 1
        const item = el('details', 'rule-item')
        const sum = el('summary')
        const mainWrap = el('span', 'rule-summary-main')
        const chevSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        chevSvg.setAttribute('class', 'ui-icon ui-icon-xs rule-chev')
        chevSvg.setAttribute('viewBox', '0 0 16 16')
        chevSvg.setAttribute('fill', 'none')
        chevSvg.setAttribute('aria-hidden', 'true')
        const chevPath = document.createElementNS('http://www.w3.org/2000/svg', 'path')
        chevPath.setAttribute('d', 'M6.25 4.25L10 8L6.25 11.75')
        chevPath.setAttribute('stroke', 'currentColor')
        chevPath.setAttribute('stroke-width', '1.6')
        chevPath.setAttribute('stroke-linecap', 'round')
        chevPath.setAttribute('stroke-linejoin', 'round')
        chevSvg.append(chevPath)

        const fullName = spatial ? cat.subtype : `${cat.dimension}-${cat.subtype}`
        const nameSpan = el('span', 'rule-name-text', fullName)
        nameSpan.title = `${cat.id} · ${fullName}`
        mainWrap.append(
          chevSvg,
          el('span', 'rule-id-badge', cat.id),
          nameSpan,
        )
        const sevPill = el('span', 'count-pill rule-sev-pill', cat.allowedSeverities.join('/'))
        sum.append(mainWrap, sevPill)
        const detail = el('div', 'rule-detail')
        const parts: string[] = []
        if (cat.standards?.['无问题']) parts.push(`【无问题 / 无需上报】\n${cat.standards['无问题']}`)
        for (const sev of cat.allowedSeverities) {
          if (cat.standards?.[sev]) parts.push(`【${sev}】\n${cat.standards[sev]}`)
        }
        detail.textContent = parts.join('\n\n')
        item.append(sum, detail)
        frag.append(item)
      }
      if (shown === 0) {
        frag.append(el('div', 'section-hint', `未找到包含「${q.trim()}」的规则条款`))
      }
      listEl.replaceChildren(frag)
    }

    searchInp.oninput = () => renderFiltered(searchInp.value)
    renderFiltered('')

    card.append(bar, metaLine, searchInp, notice, listEl)
    if (spatial) container.lastElementChild?.replaceWith(card)
    else container.replaceChildren(card)
  }

  async function renderCostsTab() {
    const seq = generation
    const stats = await getStatsApi(project, selectedStatsDate || undefined)
    if (seq !== generation) return
    const todayKey = String(stats.today || localTodayKey())
    const yesterdayKey = shiftDateKey(todayKey, -1)
    const activeDate = String(stats.selectedDate || selectedStatsDate || '')
    const byDateEntries = (stats.byDate || []) as any[]

    const card = el('section', 'settings-card')
    const bar = el('div', 'section-bar')
    bar.append(el('h3', '', spatial ? '空间一致性 · 用量与费用' : '视频质量 · 用量与费用'))
    const refreshBtn = el('button', 'ghost-btn', '刷新统计')
    refreshBtn.onclick = () => void renderTab('costs')
    bar.append(refreshBtn)

    const dateBar = el('div', 'stats-date-bar')
    const seg = el('div', 'stats-seg')
    const mkSegBtn = (label: string, targetDate: string) => {
      const btn = el('button', 'stats-seg-btn', label)
      btn.type = 'button'
      const isSelected = activeDate === targetDate
      btn.classList.toggle('active', isSelected)
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false')
      btn.onclick = () => {
        selectedStatsDate = targetDate
        void renderTab('costs')
      }
      seg.append(btn)
    }
    mkSegBtn('全部', '')
    mkSegBtn('今日', todayKey)
    mkSegBtn('昨日', yesterdayKey)

    const dateInput = document.createElement('input')
    dateInput.type = 'date'
    dateInput.className = 'stats-date-input'
    dateInput.value = activeDate
    if (todayKey) dateInput.max = todayKey
    dateInput.setAttribute('aria-label', '选择日期查看当日用量与费用')
    dateInput.onchange = () => {
      selectedStatsDate = dateInput.value.trim()
      void renderTab('costs')
    }
    dateBar.append(seg, dateInput)

    const grid = el('div', 'stat-grid')
    const mkStat = (title: string, val: string, sub = '') => {
      const b = el('div', 'stat-box')
      b.append(el('span', '', title), el('strong', '', val))
      if (sub) b.append(el('small', 'stat-sub', sub))
      grid.append(b)
    }
    const dayTag = activeDate
      ? (activeDate === todayKey ? `今日 · ${activeDate}` : activeDate)
      : (byDateEntries.length ? `累计 ${byDateEntries.length} 天` : '')
    mkStat(activeDate ? '当日已知费用' : '累计已知费用', `¥${Number(stats.knownYuan || 0).toFixed(5)}`, dayTag)
    mkStat(activeDate ? '当日缓存节省' : '缓存节省估算', `¥${Number(stats.savedYuan || 0).toFixed(5)}`)
    mkStat(
      activeDate ? '当日成功 / 总请求' : '成功 / 总请求',
      `${stats.succeededRequests || 0} / ${stats.totalRequests || 0}`,
      stats.unknownCostRequests ? `待核 ${stats.unknownCostRequests} 次` : '全部计费已核实',
    )
    mkStat(
      activeDate ? '当日 Token 用量' : '总 Token 用量',
      Number(stats.totalTokens || 0).toLocaleString(),
      `缓存命中 ${Number(stats.cachedTokens || 0).toLocaleString()}`,
    )
    card.append(bar, dateBar, grid)

    if (byDateEntries.length > 0) {
      const dailyHead = el('div', 'settings-subhead-row')
      dailyHead.append(el('div', 'settings-subhead', '每日用量与计费'))
      if (activeDate) {
        const clearBtn = el('button', 'stats-link-btn', '返回全部累计')
        clearBtn.type = 'button'
        clearBtn.onclick = () => {
          selectedStatsDate = ''
          void renderTab('costs')
        }
        dailyHead.append(clearBtn)
      } else {
        dailyHead.append(el('span', 'stats-subhead-hint', '点击日期筛选'))
      }
      card.append(dailyHead)

      const wrapDaily = el('div', 'table-scroll-wrap daily-table-wrap')
      const tblDaily = el('table', 'compact-table')
      tblDaily.innerHTML = '<thead><tr><th>日期</th><th class="num">调用</th><th class="num">总 Token</th><th class="num">缓存</th><th class="num">费用 ¥</th></tr></thead>'
      const tbDaily = el('tbody')
      for (const d of byDateEntries) {
        const dayKey = String(d.date || '')
        const tr = el('tr', 'daily-row')
        const isRowActive = activeDate === dayKey
        tr.classList.toggle('is-active-day', isRowActive)
        tr.title = isRowActive
          ? '点击取消筛选，返回全部累计'
          : `查看 ${dayKey} 明细（成功 ${d.succeededRequests || 0} / 总计 ${d.totalRequests || 0}）`
        tr.onclick = () => {
          selectedStatsDate = isRowActive ? '' : dayKey
          void renderTab('costs')
        }
        const dateTd = el('td', 'mono date-cell')
        dateTd.append(el('span', '', dayKey))
        if (dayKey === todayKey) {
          dateTd.append(el('span', 'today-tag', '今日'))
        }
        tr.append(
          dateTd,
          el('td', 'num', String(d.totalRequests || 0)),
          el('td', 'mono num', Number(d.totalTokens || 0).toLocaleString()),
          el('td', 'mono num', Number(d.cachedTokens || 0).toLocaleString()),
          el('td', 'mono num', `¥${Number(d.knownYuan || 0).toFixed(5)}`),
        )
        tbDaily.append(tr)
      }
      tblDaily.append(tbDaily)
      wrapDaily.append(tblDaily)
      card.append(wrapDaily)
    }

    const byModelEntries = Object.values(stats.byModel || {}) as any[]
    if (byModelEntries.length > 0) {
      card.append(el('div', 'settings-subhead', activeDate ? `分模型明细 · ${activeDate}` : '分模型明细'))
      const wrapTbl = el('div', 'table-scroll-wrap')
      const tbl = el('table', 'compact-table')
      tbl.innerHTML = '<thead><tr><th>模型</th><th class="num">调用</th><th class="num">总 Token</th><th class="num">缓存</th><th class="num">费用 ¥</th></tr></thead>'
      const tb = el('tbody')
      for (const m of byModelEntries) {
        const tr = el('tr')
        const mName = String(m.model || '')
        const mTd = el('td', 'mono model-cell')
        mTd.title = mName
        const inner = el('span', 'model-cell-inner')
        const mIcon = createModelIconEl(mName, '', 'model-brand-icon-sm')
        if (mIcon) inner.append(mIcon)
        inner.append(el('span', 'model-cell-text', mName))
        mTd.append(inner)
        tr.append(
          mTd,
          el('td', 'num', String(m.requests)),
          el('td', 'mono num', Number(m.totalTokens || 0).toLocaleString()),
          el('td', 'mono num', Number(m.cachedTokens || 0).toLocaleString()),
          el('td', 'mono num', `¥${Number(m.knownYuan || 0).toFixed(5)}`),
        )
        tb.append(tr)
      }
      tbl.append(tb)
      wrapTbl.append(tbl)
      card.append(wrapTbl)
    }

    const recent = (stats.recent || []) as any[]
    if (recent.length > 0) {
      card.append(el('div', 'settings-subhead', activeDate ? `当日调用记录 · ${activeDate}` : '最近调用记录'))
      const wrapTbl = el('div', 'table-scroll-wrap')
      const tbl = el('table', 'compact-table')
      tbl.innerHTML = '<thead><tr><th>模型</th><th>卡片/图</th><th class="num">Token</th><th class="num">耗时</th><th class="num">费用</th></tr></thead>'
      const tb = el('tbody')
      for (const r of recent.slice(0, activeDate ? 25 : 15)) {
        const tr = el('tr')
        const timeStr = formatCallTime(r.started, !activeDate)
        if (timeStr) tr.title = `时间 ${timeStr}`
        const costText = r.cancelled
          ? '已停止'
          : r.yuan !== null && r.yuan !== undefined
            ? `¥${Number(r.yuan).toFixed(5)}`
            : '待核'
        const rModel = String(r.model || '')
        const mTd = el('td', 'mono model-cell')
        mTd.title = timeStr ? `${rModel} · ${timeStr}` : rModel
        const inner = el('span', 'model-cell-inner')
        const mIcon = createModelIconEl(rModel, '', 'model-brand-icon-sm')
        if (mIcon) inner.append(mIcon)
        inner.append(el('span', 'model-cell-text', rModel))
        mTd.append(inner)
        tr.append(
          mTd,
          el('td', '', `${r.cards}卡/${r.images}图`),
          el('td', 'mono num', r.totalTokens != null ? Number(r.totalTokens).toLocaleString() : '—'),
          el('td', 'mono num', r.seconds != null ? `${Number(r.seconds).toFixed(1)}s` : '—'),
          el('td', 'mono num', costText),
        )
        tb.append(tr)
      }
      tbl.append(tb)
      wrapTbl.append(tbl)
      card.append(wrapTbl)
    } else {
      card.append(
        el(
          'div',
          'section-hint',
          activeDate ? `该日期（${activeDate}）暂无模型调用记录。` : '暂无模型请求记录。',
        ),
      )
    }

    container.replaceChildren(card)
  }

  function renderPrefsTab() {
    const card = el('section', 'settings-card')
    card.append(el('h3', '', '外部 API 数据合规与帧编号校准'))

    const consentLabel = el('label', 'consent-bar')
    const cb = el('input')
    cb.type = 'checkbox'
    const prefs = spatial?.preferences
    cb.checked = callbacks.getConsent()
    cb.onchange = () => {
      callbacks.setConsent(cb.checked)
      if (!spatial) void saveApiConsent(cb.checked)
    }
    consentLabel.append(
      cb,
      el(
        'span',
        '',
        prefs ? '允许空间标注在生成时将参考文案、问题描述、时间、选定帧及空间规则发送至所选模型服务' + (prefs.host ? '（当前为 ' + prefs.host + '）' : '') + '。此设置适用于所有题目和模型。' :
        '已确认公司允许将人工选定的视频佐证帧图片、问题描述、必要 UP 提示词及标注规则发送至所配置的外部大模型 API 处理。队列名称、任务 ID、Batch ID、本题链接、总题数、质检人及完整视频文件始终保留在本机，绝不外发。',
      ),
    )

    const draft = callbacks.getActiveDraft()
    const offsetItem = el('div', 'form-item full')
    offsetItem.append(el('label', '', '当前题目网页帧编号起始基准（插件默认根据网页播放器时间与 PTS 自动核实）'))
    const offsetSel = el('select')
    if (prefs) {
      offsetSel.disabled = prefs.locked
      offsetItem.append(el('div','section-hint', prefs.video ? '当前为 ' + prefs.video + '视频，取帧后锁定基准。' : '暂无可校准的视频'))
    }
    const curOv = draft?.frameOffsetOverride ?? null
    offsetSel.add(new Option('自动核实网页帧索引与视频 PTS 时间戳（推荐）', 'auto', false, curOv === null))
    offsetSel.add(new Option('强制按 0 起始帧号解释（网页第 0 帧 = 视频首帧）', '0', false, curOv === 0))
    offsetSel.add(new Option('强制按 1 起始帧号解释（网页第 1 帧 = 视频首帧）', '1', false, curOv === 1))
    offsetSel.onchange = () => {
      const val = offsetSel.value === '0' ? 0 : offsetSel.value === '1' ? 1 : null
      callbacks.onFrameOffsetChanged(val)
    }
    offsetItem.append(offsetSel)

    card.append(consentLabel, offsetItem)
    container.replaceChildren(card)
  }

  return {
    close() { generation++ },
    open(tab = activeTab) {
      document.querySelectorAll<HTMLButtonElement>('.settings-tabs .tab-btn').forEach(btn => {
        btn.onclick = () => void renderTab(btn.dataset.tab || 'models')
      })
      return renderTab(tab)
    },
  }
}
