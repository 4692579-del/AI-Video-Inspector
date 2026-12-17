// Headless Edge end-to-end verification of the Side Panel Workbench UI, content script extraction,
// 8 independent copy buttons, 20% exact math, draft persistence, question switching & race-condition isolation.
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const edge = process.env.AVI_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const dist = resolve('extension/dist')
const dir = mkdtempSync(resolve('.tools', 'wb-ui-test-'))

try {
  // 1. Verify Manifest V3 Native Side Panel setup & removal of obsolete popup
  const manifest = JSON.parse(readFileSync(resolve(dist, 'manifest.json'), 'utf8'))
  assert.equal(manifest.manifest_version, 3)
  assert.equal(manifest.side_panel?.default_path, 'sidepanel.html')
  assert.equal(manifest.action?.default_popup, undefined, 'default_popup must be removed so clicking webpage never closes panel!')
  assert.ok(manifest.permissions.includes('sidePanel'))
  assert.ok(manifest.permissions.includes('storage'))
  assert.ok(!existsSync(resolve('extension/popup.html')), 'Legacy popup.html must be removed')
  console.log('PASS [1/4] Manifest V3 native Side Panel verified (no transient popup)')

  // 2. Verify content.js real DOM extraction on simulated company pages in headless Edge
  const contentJs = readFileSync(resolve(dist, 'content.js'), 'utf8')
  const domTestHtml = resolve(dir, 'company_page.html')
  writeFileSync(
    domTestHtml,
    `<!doctype html><meta charset="utf-8"><body>
    <nav class="ant-breadcrumb">
      <li>首页</li>
      <li>PE RFT R2V V4_1路_正式_云稷_1211_标注_69999条</li>
      <li>子任务标注</li>
    </nav>
    <header class="toolbar">
      <span>任务ID: 105553</span>
      <span>batchId: 65825656</span>
      <span>总题数：38</span>
      <span>质检人：李质检</span>
    </header>
    <div><div>数据id</div><div>R2V-095618</div></div>
    <div><div>User Prompt中文</div><pre>海面狂风暴雨中举起玻璃瓶</pre></div>
    <div><div>PE Prompt</div><pre>不应提取的PE内容</pre></div>
    <section>
      <h2>视频a</h2>
      <div class="player-bar">显示模式: 自适应 分辨率: 848 × 480 02.000 / 05.000 帧索引: 48 / 120 &lt; &gt; 24 fps</div>
      <video preload="none" src="https://futurelab-dpro-zjk.oss-cn-zhangjiakou.aliyuncs.com/v1.mp4?Expires=111"></video>
    </section>
    <script>
      let listener;
      window.chrome = {
        runtime: {
          id: 'test-ext',
          sendMessage: async () => {},
          onMessage: { addListener: fn => { listener = fn } }
        }
      };
      ${contentJs}
      let snap1, snap2;
      listener({ type: 'avi/scan-page' }, { id: 'test-ext' }, r => { snap1 = r });
      // Simulate clicking webpage & missing total/inspector on another question
      document.body.click();
      document.querySelector('.toolbar').innerHTML = '<span>任务ID: 105553</span><span>batchId: 65825656</span>';
      document.querySelector('.player-bar').textContent = '显示模式: 自适应 00.000 / 05.000 帧索引: - / - - fps';
      document.querySelector('div > div + div').textContent = 'R2V-095619';
      listener({ type: 'avi/scan-page' }, { id: 'test-ext' }, r => { snap2 = r });
      const totals = [];
      function scanCounters(html) {
        document.querySelector('.toolbar').innerHTML = html;
        listener({ type: 'avi/scan-page' }, { id: 'test-ext' }, r => totals.push(r.context.totalQuestions));
      }
      document.querySelector('.player-bar').textContent = '帧索引 218 / 721 24 fps';
      scanCounters('<span>完成：13 / 40</span><span>错误：2</span><span>总数：40</span><span>准确率：95.00%</span>');
      scanCounters('<span>完成: 13 / 38</span><span>总数 : <b>40</b></span>');
      scanCounters('<span>已完成：<b>0</b> / <b>40</b></span>');
      scanCounters('<span>完成：44 / 40</span>');
      scanCounters('<span>总数：40</span>');
      scanCounters('<span>错误：2</span><span>准确率：95.00%</span>');
      document.title = 'CONTENT_DONE';
      document.body.setAttribute('data-out', JSON.stringify({ snap1, snap2, totals }));
    </script></body>`,
  )

  const domOut = execFileSync(
    edge,
    [
      '--headless=new', '--no-first-run', '--disable-background-networking',
      '--user-data-dir=' + resolve(dir, 'edge-content'),
      '--dump-dom', pathToFileURL(domTestHtml).href,
    ],
    { timeout: 30000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
  assert.ok(domOut.includes('<title>CONTENT_DONE</title>'), domOut.slice(0, 300))
  const rawAttr = domOut.match(/data-out="([^"]+)"/)[1]
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
  const { snap1, snap2, totals } = JSON.parse(rawAttr)
  assert.deepEqual(totals, ['40', '40', '40', '', '40', ''])
  assert.equal(snap1.context.queueName, 'PE RFT R2V V4_1路_正式_云稷_1211_标注_69999条')
  assert.equal(snap1.context.taskId, '105553')
  assert.equal(snap1.context.batchId, '65825656')
  assert.equal(snap1.context.totalQuestions, '38')
  assert.equal(snap1.context.inspector, '李质检')
  assert.equal(snap1.context.prompt, '海面狂风暴雨中举起玻璃瓶')
  assert.equal(snap1.videos[0].role, '生成视频')
  assert.equal(snap1.videos[0].uiFrame, 48)
  assert.equal(snap1.videos[0].uiFps, 24)
  assert.notEqual(snap1.questionKey, snap2.questionKey, 'Question key must distinguish R2V-095618 vs R2V-095619')
  assert.equal(snap2.context.totalQuestions, '')
  assert.equal(snap2.context.inspector, '')
  assert.equal(snap2.videos[0].uiFrame, null, 'Unloaded "- / -" frame index must not fabricate a frame number')
  console.log('PASS [2/4] Content script real DOM extraction, live frame index reading, and missing-field honesty verified')

  // 3 & 4. Run full Side Panel Workbench UI in headless Edge across all interactive workflows!
  const panelHtmlRaw = readFileSync(resolve(dist, 'sidepanel.html'), 'utf8')
  const harnessPath = resolve(dir, 'harness.js')
  const testPanelHtml = panelHtmlRaw.replace(
    '<head>',
    `<head><base href="${pathToFileURL(dist + '/').href}"><script src="${pathToFileURL(harnessPath).href}"></script>`,
  )
  const panelPath = resolve(dir, 'sidepanel_test.html')
  writeFileSync(panelPath, testPanelHtml)

  function harness() {
    const storageData = {}
    const clipboardHistory = []
    let messageListeners = []
    let activePage = 'Q1'
    let generateCalls = 0
    let audioCheckCalls = 0
    let translateCalls = 0
    let vqStartCalls = 0
    let vqStatusCalls = 0
    let vqReturnMode = 'issue'
    const seekHistory = []
    let lastGenerateReq = null
    let stopCalls = 0
    let pendingQ1Resolve = null
    let savedConfig
    const savedThinking = { 'gpt-6.3-astra': 'low', 'gpt-6.2-sol': 'medium', 'gemini-4-neon': 'xhigh', 'custom-model': 'default' }
    let hasNebulaKey = false

    const pages = {
      Q1: {
        status: 'READY',
        tabId: 1,
        questionKey: 'q_question_1',
        context: {
          queueName: 'PE RFT R2V V4_1路_正式_云稷_1211_标注_69999条',
          taskId: '105553',
          batchId: '65825656',
          questionUrl: 'https://annot.company.internal/task?taskId=105553&dataId=Q1',
          totalQuestions: '40',
          inspector: '张质检',
          dataId: 'R2V-Q1',
          subTaskId: '101',
          projectId: '5508',
          prompt: '剑客挥剑与对白',
        },
        videos: [{
          index: 0, label: '视频a', role: '生成视频',
          src: 'https://oss.example.com/q1.mp4', pathname: '/q1.mp4', host: 'oss.example.com', protocol: 'https:',
          width: 1920, height: 1080, duration: 5.0, time: 2.0, paused: true, readyState: 4,
          uiFrame: 48, uiTotalFrames: 120, uiFps: 24, uiTimeSeconds: 2.0,
        }],
      },
      Q2: {
        status: 'READY',
        tabId: 1,
        questionKey: 'q_question_2',
        context: {
          queueName: 'PE RFT R2V V4_1路_正式_嘉创_1212_标注_38906条',
          taskId: '104785',
          batchId: '65440877',
          questionUrl: 'https://annot.company.internal/task?taskId=104785&dataId=Q2',
          totalQuestions: '', // Intentionally missing to test 未获取 + manual edit!
          inspector: '',
          dataId: 'R2V-Q2',
          subTaskId: '102',
          projectId: '5508',
          prompt: 'A misty neon city street at midnight, slow dolly forward.',
        },
        videos: [{
          index: 0, label: '生成视频', role: '生成视频',
          src: 'https://oss.example.com/q2.mp4', pathname: '/q2.mp4', host: 'oss.example.com', protocol: 'https:',
          width: 1920, height: 1080, duration: 5.0, time: 0, paused: true, readyState: 4,
          uiFrame: null, uiTotalFrames: null, uiFps: null, uiTimeSeconds: null,
        }],
      },
    }

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async text => {
          clipboardHistory.push(text)
        },
      },
    })

    window.chrome = {
      windows: { getCurrent: async () => ({ id: 1 }) },
      storage: {
        local: {
          get: async key => (typeof key === 'string' ? { [key]: storageData[key] } : { ...storageData }),
          set: async obj => { Object.assign(storageData, obj) },
          remove: async key => { delete storageData[key] },
        },
      },
      runtime: {
        id: 'ext-id',
        getManifest: () => ({ version: '1.0.0' }),
        onMessage: { addListener: fn => messageListeners.push(fn) },
        sendMessage: async msg => {
          if (msg?.type === 'avi/scan-page') return JSON.parse(JSON.stringify(pages[activePage]))
          if (msg?.type === 'avi/seek-video') {
            seekHistory.push({ time: msg.time, videoSrc: msg.videoSrc })
            return { ok: true, time: msg.time }
          }
          return null
        },
      },
    }

    const fakeThumb = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const timestamps120 = Array.from({ length: 120 }, (_, i) => Number((i / 24).toFixed(6)))

    window.fetch = async (url, opt = {}) => {
      if (url.startsWith('https://oss.example.com/')) {
        const buf = new Uint8Array(1024)
        const dv = new DataView(buf.buffer)
        dv.setUint32(0, 24)
        ;[0x66,0x74,0x79,0x70, 0x69,0x73,0x6f,0x6d, 0,0,0,0, 0x69,0x73,0x6f,0x6d, 0x6d,0x70,0x34,0x32].forEach((b, idx) => { buf[4 + idx] = b })
        return new Response(buf, {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-1023/1024', ETag: '"etag1"' },
        })
      }
      const path = new URL(url).pathname
      const req = opt.body && typeof opt.body === 'string' && opt.body.startsWith('{') ? JSON.parse(opt.body) : {}

      if (path === '/config/save') {
        savedConfig = req
        if (req.thinkingLevels) Object.assign(savedThinking, req.thinkingLevels)
        if (req.apiKeys?.APINEBULA_API_KEY) hasNebulaKey = true
      }
      if (path === '/config/get' || path === '/config/save') {
        return new Response(JSON.stringify({
          activeModel: savedConfig?.activeModel || 'gpt-6.2-sol', timeout: 60, maxRetries: 1, imageEdge: 768,
          models: {
            'gpt-6.3-astra': { provider: 'APINebula', label: 'GPT-6.3 Astra（旗舰推理）', id: 'gpt-6.3-astra', key: 'APINEBULA_API_KEY', url: 'https://apinebula.cc/v1', apiFormat: 'responses', keyConfigured: hasNebulaKey, yuanPerMillion: [2.496, 12.48], cacheRead: 0.1248,
              thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'], thinkingLevel: savedThinking['gpt-6.3-astra'] },
            'gpt-6.2-sol': { provider: 'APINebula', label: 'GPT-6.2 Sol（APINebula · 视觉推理）', id: 'gpt-6.2-sol', key: 'APINEBULA_API_KEY', url: 'https://apinebula.cc/v1', apiFormat: 'responses', keyConfigured: hasNebulaKey, yuanPerMillion: [0.78, 3.9], cacheRead: 0.039,
              thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'], thinkingLevel: savedThinking['gpt-6.2-sol'] },
            'gemini-4-neon': { provider: 'V-API', label: 'Gemini 4 Neon（旗舰多模态）', id: 'gemini-4-neon', key: 'VAPI_API_KEY', url: 'https://api.gpt.ge/v1', apiFormat: 'gemini_native', keyConfigured: true, yuanPerMillion: [3.0, 15.0],
              thinkingLevels: ['low', 'medium', 'high', 'xhigh'], thinkingLevel: savedThinking['gemini-4-neon'] },
            'custom-model': { label: 'Custom Model', id: 'custom-model', key: 'CUSTOM_API_KEY', url: 'https://example.com/v1/chat/completions', apiFormat: 'chat_completions', keyConfigured: true, yuanPerMillion: [1.0, 2.0],
              thinkingLevels: ['default', 'off', 'low', 'medium', 'high'], thinkingLevel: savedThinking['custom-model'] },
          },
          envKeys: { APINEBULA_API_KEY: hasNebulaKey, VAPI_API_KEY: true, CUSTOM_API_KEY: true },
        }))
      }
      if (path === '/rules/get') {
        return new Response(JSON.stringify({
          title: 'R2V V4', version: '57f55584', count: 2,
          categories: [
            { id: 'R08', dimension: '主体结构问题', subtype: '主体结构崩坏', allowedSeverities: ['严重'], standards: { 严重: '穿模变形' } },
            { id: 'R13', dimension: '音频质量问题', subtype: '无声音 / 声音缺失', allowedSeverities: ['轻微', '中等', '严重'], standards: { 严重: '无声' } },
          ],
        }))
      }
      if (path === '/begin') {
        return new Response(JSON.stringify({
          id: 'job1', phase: 'done', cached: true, size: 1024, frames: 120, probeFrames: 120,
          width: 1920, height: 1080, fps: '24/1', fpsNumeric: 24, duration: 5.0, timestamps: timestamps120,
        }))
      }
      if (path === '/frames/extract') {
        const items = req.frames.filter(f => f >= 0 && f < 120).map(f => ({
          frame: f, decodedFrame: f, pts: f * 512, seconds: Number((f / 24).toFixed(4)), thumb: fakeThumb,
        }))
        const invalid = req.frames.filter(f => f < 0 || f >= 120).map(f => ({ frame: f, reason: '超出范围' }))
        return new Response(JSON.stringify({
          video: { totalFrames: 120, fps: '24/1', fpsNumeric: 24, duration: 5.0, frameOffset: 0 },
          frames: items, invalid,
        }))
      }
      if (path === '/frames/full') {
        return new Response(JSON.stringify({
          frame: req.frame, decodedFrame: req.frame, seconds: req.frame / 24, pts: req.frame * 512,
          width: 1920, height: 1080, fps: '24/1', image: fakeThumb,
        }))
      }
      if (path === '/ai/translate') {
        translateCalls += 1
        return new Response(JSON.stringify({
          translation: '午夜雾气弥漫的霓虹城市街道，镜头缓慢前推。',
          model: 'qwen3.7-flash',
        }))
      }
      if (path === '/ai/stop') {
        stopCalls += 1
        if (pendingQ1Resolve) {
          const r = pendingQ1Resolve
          pendingQ1Resolve = null
          r(new Response(JSON.stringify({ cancelled: true, requestId: req.requestId })))
        }
        return new Response(JSON.stringify({ stopped: true }))
      }
      if (path === '/audio/check') {
        audioCheckCalls += 1
        if (req.video?.role !== 'generated' || !req.video.key) throw Error('Missing generated video for /audio/check')
        const line = '音频质量问题-无声音 / 声音缺失（严重）：全片 无音轨，全片无声音；'
        return new Response(JSON.stringify({
          status: 'issue',
          issues: [{
            ruleId: 'R13', dimension: '音频质量问题', subtype: '无声音 / 声音缺失',
            severity: '严重', timeRange: '全片', description: '无音轨，全片无声音',
            formattedLine: line,
          }],
          suspected: [],
          confirmedText: line,
          displayText: line,
        }))
      }
      if (path === '/video-quality/start') {
        vqStartCalls += 1
        if (!req.video?.key) throw Error('Missing video ref for /video-quality/start')
        return new Response(JSON.stringify({
          jobId: req.jobId || 'vq_job_1',
          phase: 'done',
          progress: 100,
          stage: '检测完成',
          result: vqReturnMode === 'pass'
            ? {
                status: 'pass',
                summary: '检测完成，未发现明显画面质量异常。',
                anomalies: [],
                elapsedSeconds: 0.4,
                localOnly: true,
              }
            : {
                status: 'issue',
                summary: '发现 1 项画面异常',
                anomalies: [{
                  id: 'vq_1',
                  category: '画面异常',
                  anomalyType: '黑屏',
                  severity: 'confirmed',
                  startFrame: 30,
                  endFrame: 54,
                  peakFrame: 42,
                  startTime: 1.25,
                  endTime: 2.25,
                  peakTime: 1.75,
                  duration: 1.04,
                  timeDisplay: '1.25s–2.25s',
                  durationDisplay: '1.04s（25帧）',
                  metricSummary: '平均亮度 1.2 · P98 亮度 2.0',
                  confidence: 0.95,
                  thumb: fakeThumb,
                }],
                elapsedSeconds: 0.5,
                localOnly: true,
              },
        }))
      }
      if (path === '/video-quality/status') {
        vqStatusCalls += 1
        return new Response(JSON.stringify({ jobId: req.jobId, phase: 'done', progress: 100, result: { status: 'pass', summary: '检测完成，未发现明显画面质量异常。', anomalies: [] } }))
      }
      if (path === '/video-quality/stop') {
        return new Response(JSON.stringify({ stopped: true }))
      }
      if (path === '/ai/generate') {
        lastGenerateReq = req
        if (!req.cards.length) {
          const hasAudio = 'audioVideo' in req
          const hasConflict = Boolean(req.checkUpConflict)
          if (hasAudio && (req.audioVideo?.role !== 'generated' || !req.audioVideo.key)) {
            throw Error('0-card /ai/generate with audio toggle ON should include generated audioVideo ref')
          }
          if (hasAudio) audioCheckCalls += 1
          const line = '参考对齐问题-参考理解错误（严重）：全片 UP明确要求全片无声，但实际生成视频存在声音；'
          return new Response(JSON.stringify({
            requestId: req.requestId,
            modelKey: 'gpt-6.2-sol', modelId: 'gpt-6.2-sol', modelLabel: 'GPT-6.2 Sol',
            attempts: 1, elapsedSeconds: 0.6,
            usage: { prompt_tokens: 420, completion_tokens: 45, total_tokens: 465, cached_tokens: 0 },
            costYuan: 0.0005,
            formattedResult: hasAudio ? line : '',
            results: [],
            ...(hasAudio ? {
              audioInspection: {
                status: 'issue',
                issues: [{
                  ruleId: 'R05', dimension: '参考对齐问题', subtype: '参考理解错误',
                  severity: '严重', timeRange: '全片', description: 'UP明确要求全片无声，但实际生成视频存在声音',
                  formattedLine: line,
                }],
                suspected: [],
                confirmedText: line,
                displayText: line,
              },
            } : {}),
            ...(hasConflict ? {
              upConflict: {
                status: 'issue',
                hasConflict: true,
                summary: '开头要求无声，结尾又要求配乐',
                displayText: '检测到疑似 UP 冲突：开头要求无声，结尾又要求配乐',
              },
            } : {}),
          }))
        }
        generateCalls += 1
        if (generateCalls === 2 || generateCalls === 3) {
          return new Promise(res => { pendingQ1Resolve = res })
        }
        const results = req.cards.map((c, idx) => ({
          cardId: c.cardId,
          status: 'report',
          ruleId: idx === 0 ? 'R08' : 'R13',
          dimension: idx === 0 ? '主体结构问题' : '音频质量问题',
          subtype: idx === 0 ? '主体结构崩坏' : '无声音 / 声音缺失',
          severity: '严重',
          normalizedDescription: idx === 0 ? '人物手指与剑柄明显穿模' : '全片无声音',
          formattedLine: idx === 0
            ? `主体结构问题-主体结构崩坏（严重）：${c.timeRange} 人物手指与剑柄明显穿模；`
            : `音频质量问题-无声音 / 声音缺失（严重）：${c.timeRange ? c.timeRange + ' ' : ''}全片无声音；`,
          note: '',
        }))
        return new Response(JSON.stringify({
          requestId: req.requestId,
          modelKey: 'gpt-6.2-sol', modelId: 'gpt-6.2-sol', modelLabel: 'GPT-6.2 Sol',
          attempts: 1, elapsedSeconds: 1.2,
          usage: { prompt_tokens: 5800, completion_tokens: 120, total_tokens: 5920, cached_tokens: 5400 },
          costYuan: 0.0042,
          formattedResult: results.map(r => r.formattedLine).join('\n'),
          ...(req.audioVideo ? {
            audioInspection: {
              status: 'pass',
              issues: [],
              suspected: [],
              confirmedText: '',
              displayText: '未发现明确的基础音频质量问题',
            },
          } : {}),
          results,
        }))
      }
      return new Response(JSON.stringify({ ok: true }))
    }

    const wait = (ms = 40) => new Promise(r => setTimeout(r, ms))
    const q = sel => document.querySelector(sel)
    const qa = sel => [...document.querySelectorAll(sel)]

    window.addEventListener('load', async () => {
      try {
        await wait(80)
        // A. Verify 7 metadata fields and the task counter calculation (40 * 20% = 8)
        if (q('#out-queueName').value !== 'PE RFT R2V V4_1路_正式_云稷_1211_标注_69999条') throw Error('queueName mismatch')
        if (q('#out-taskId').value !== '105553') throw Error('taskId mismatch')
        if (q('#out-batchId').value !== '65825656') throw Error('batchId mismatch')
        if (q('#out-totalQuestions').value !== '40') throw Error('totalQuestions mismatch')
        if (q('#out-twentyPercent').value !== '8') throw Error('20% exact decimal mismatch: ' + q('#out-twentyPercent').value)
        if (q('#out-inspector').value !== '张质检') throw Error('inspector mismatch')
        if (qa('.copy-btn').length !== 8) throw Error('Must have exact 8 independent copy buttons')

        // A2. Verify bottom packageZone, topbar refresh/videoSelect, and audio copy button are removed; topbar progress + popovers work!
        if (q('#packageZone')) throw Error('Bottom packageZone should be removed')
        if (q('#refreshPageBtn')) throw Error('Topbar refresh button should be removed')
        if (q('#videoSelect')) throw Error('Topbar video selector should be removed')
        if (q('#copyAudioBtn')) throw Error('Audio copy button should be removed')
        if (q('.progress-ring-label')?.textContent !== '本题解析进度') throw Error('Missing topbar progress label')
        q('#upPromptMenuBtn').click()
        await wait(30)
        if (q('#upPromptPopover').hidden || q('#upPromptPopoverBody').textContent !== '剑客挥剑与对白') {
          throw Error('User Prompt popover did not display current UP: ' + q('#upPromptPopoverBody').textContent)
        }
        if (!q('#translateUpPromptBtn').hidden) {
          throw Error('Chinese UP must NOT show translate button!')
        }
        q('#packageMenuBtn').click()
        await wait(30)
        if (!q('#upPromptPopover').hidden || q('#packageMenuPopover').hidden) {
          throw Error('Package Info popover should open and close User Prompt popover')
        }
        const pkgRows = qa('#packagePopoverList .field-row')
        if (pkgRows.length !== 7) throw Error('Expected 7 package info rows in topbar popover, got ' + pkgRows.length)
        q('#packagePopoverList .copy-btn[data-copy="taskId"]').click()
        await wait(20)
        if (clipboardHistory.pop() !== '105553') throw Error('Package popover copy button did not copy pure taskId')
        q('#packageMenuBtn').click()
        await wait(20)
        if (!q('#packageMenuPopover').hidden) throw Error('Package Info popover did not close on toggle')

        // B. Verify manual frame input box is removed & "+ 添加当前帧" adds discrete frames (#48, #72, #105, dedup #72)
        if (q('.frame-input-row')) throw Error('Manual frame input row should be removed')
        const quickBtn = () => q('.quick-frame-btn')
        if (!quickBtn() || quickBtn().disabled || !quickBtn().textContent.includes('#48')) {
          throw Error('Quick current frame button missing or disabled')
        }
        quickBtn().click()
        await wait(60)
        for (const fNum of [72, 105, 72]) {
          pages.Q1.videos[0].uiFrame = fNum
          pages.Q1.videos[0].uiTimeSeconds = fNum / 24
          for (const fn of messageListeners) fn({ type: 'avi/page-updated', snapshot: pages.Q1 }, { id: 'ext-id' })
          await wait(30)
          quickBtn().click()
          await wait(50)
        }
        if (q('#videoProgressRing').dataset.tone !== 'ready' || q('#videoProgressText').textContent !== '100%') {
          throw Error('Topbar progress ring did not reach 100% ready: ' + q('#videoProgressText').textContent)
        }
        if (q('.range-input-row')) throw Error('Manual range input row and full-clip button should be removed')
        if (qa('.thumb-item').length !== 3) throw Error('Expected 3 deduplicated thumbnails, got ' + qa('.thumb-item').length)
        if (q('.frame-range-value').textContent !== '2-4.4秒') {
          throw Error('Expected auto PTS range 2-4.4秒, got ' + q('.frame-range-value').textContent)
        }

        // Click thumbnail to open Lightbox modal, then close, then delete frame #105 -> range updates to 2-3秒
        qa('.thumb-item')[0].click()
        await wait(40)
        if (q('#lightboxModal').hidden) throw Error('Lightbox did not open')
        q('#lightboxClose').click()
        qa('.thumb-remove')[2].click()
        await wait(40)
        if (qa('.thumb-item').length !== 2 || q('.frame-range-value').textContent !== '2-3秒') {
          throw Error('Deleting single frame did not update range to 2-3秒')
        }

        // Fill card 1 description
        const desc1 = q('.desc-textarea')
        desc1.value = '男主握剑手指穿过了剑柄'
        desc1.dispatchEvent(new Event('input'))

        // C. Add Card 2 (frameless audio issue!) & test fold/unfold
        q('#addCardBtn').click()
        await wait(40)
        if (qa('.problem-card').length !== 2) throw Error('Add card failed')
        const card2 = qa('.problem-card')[1]
        if (card2.querySelector('.frame-range-value').textContent !== '未选帧') {
          throw Error('Frameless card range chip should show 未选帧')
        }
        const desc2 = card2.querySelector('.desc-textarea')
        desc2.value = '整个视频完全没声音'
        desc2.dispatchEvent(new Event('input'))

        if (q('.card-title')?.textContent !== '问题 1') {
          throw Error('Problem card title should omit # symbol, got ' + q('.card-title')?.textContent)
        }
        // D. Confirm API consent & Generate merged single-model annotation (call #1)
        q('#consentCheckbox').checked = true
        q('#consentCheckbox').dispatchEvent(new Event('change'))
        q('#generateBtn').click()
        await wait(80)
        if (generateCalls !== 1) throw Error('Expected 1 merged AI call, got ' + generateCalls)
        if (audioCheckCalls !== 0) throw Error('With cards present, must reuse single /ai/generate call (no extra /audio/check)')
        const audioSec = q('#audioInspectionSection')
        if (audioSec.dataset.status !== 'pass' || q('#audioInspectionBody').textContent !== '未发现明确的基础音频质量问题') {
          throw Error('Standalone audio section pass state mismatch: ' + q('#audioInspectionBody').textContent)
        }
        const expectedField1 =
          '主体结构问题-主体结构崩坏（严重）：2-3秒 人物手指与剑柄明显穿模；\n' +
          '音频质量问题-无声音 / 声音缺失（严重）：全片无声音；'
        if (q('#out-annotationResult').value !== expectedField1) {
          throw Error('Field 1 format mismatch:\n' + q('#out-annotationResult').value)
        }

        // E. Test independent Copy buttons on all 8 fields (pure value only, no field labels!)
        for (const key of ['annotationResult', 'queueName', 'taskId', 'batchId', 'questionUrl', 'totalQuestions', 'twentyPercent', 'inspector']) {
          q(`.copy-btn[data-copy="${key}"]`).click()
          await wait(15)
        }
        if (clipboardHistory.length !== 8) throw Error('Expected 8 independent clipboard writes, got ' + clipboardHistory.length)
        if (clipboardHistory[0] !== expectedField1) throw Error('Copied Field 1 mismatch')
        if (clipboardHistory[1] !== 'PE RFT R2V V4_1路_正式_云稷_1211_标注_69999条') throw Error('Copied Field 2 mismatch')
        if (clipboardHistory[6] !== '8') throw Error('Copied Field 7 (20%) mismatch')
        if (clipboardHistory.some(v => v.includes('队列名称') || v.includes('问题标注结果'))) {
          throw Error('Copied text must never include field label!')
        }

        // F. Test Stop Generation & Question-Switch Race Condition Protection!
        // Trigger slow generation #2 on Q1, then switch to Q2 mid-flight!
        q('#generateBtn').click()
        await wait(40)
        if (!q('#generateBtn').classList.contains('is-stopping')) throw Error('Stop button state not active')

        // Switch page to Q2 while Q1 generation is in flight!
        activePage = 'Q2'
        for (const fn of messageListeners) fn({ type: 'avi/page-updated', snapshot: pages.Q2 }, { id: 'ext-id' })
        await wait(60)

        // Verify Q2 shows Q2's own data & explicit 未获取 badges for missing totalQuestions/inspector!
        if (q('#out-taskId').value !== '104785') throw Error('Q2 taskId did not update on switch')
        if (q('#out-annotationResult').value !== '') throw Error('Q2 annotationResult must be clean on switch')
        if (q('#badge-totalQuestions').hidden || q('#badge-inspector').hidden) throw Error('Missing fields on Q2 must show 未获取')

        // Verify English UP shows 一键翻译, toggles cleanly between 查看原文 / 查看译文 without affecting annotation jobs!
        q('#upPromptMenuBtn').click()
        await wait(30)
        if (q('#translateUpPromptBtn').hidden || q('#translateUpPromptBtn').textContent !== '一键翻译') {
          throw Error('English UP should show 一键翻译 button, got hidden=' + q('#translateUpPromptBtn').hidden + ' text=' + q('#translateUpPromptBtn').textContent)
        }
        q('#translateUpPromptBtn').click()
        await wait(60)
        if (translateCalls !== 1 || q('#upPromptPopoverBody').textContent !== '午夜雾气弥漫的霓虹城市街道，镜头缓慢前推。' || q('#translateUpPromptBtn').textContent !== '查看原文') {
          throw Error('UP translation did not display Chinese translation & 查看原文 button: ' + q('#upPromptPopoverBody').textContent)
        }
        q('#translateUpPromptBtn').click()
        await wait(20)
        if (translateCalls !== 1 || q('#upPromptPopoverBody').textContent !== 'A misty neon city street at midnight, slow dolly forward.' || q('#translateUpPromptBtn').textContent !== '查看译文') {
          throw Error('Toggle back to original UP failed or triggered redundant call')
        }
        q('#translateUpPromptBtn').click()
        await wait(20)
        if (translateCalls !== 1 || q('#upPromptPopoverBody').textContent !== '午夜雾气弥漫的霓虹城市街道，镜头缓慢前推。' || q('#translateUpPromptBtn').textContent !== '查看原文') {
          throw Error('Toggle back to cached translation failed or triggered redundant call')
        }
        q('#upPromptMenuBtn').click()
        await wait(20)

        // Now resolve Q1's delayed AI response while user is on Q2 -> MUST NOT overwrite Q2!
        pendingQ1Resolve(new Response(JSON.stringify({
          requestId: 'late_q1', modelKey: 'gpt-6.2-sol', modelId: 'gpt-6.2-sol', modelLabel: 'GPT-6.2 Sol',
          attempts: 1, elapsedSeconds: 2.0, usage: { total_tokens: 100 }, costYuan: 0.001,
          formattedResult: '主体结构问题-主体结构崩坏（严重）：2-3秒 Q1延迟返回结果；',
          audioInspection: {
            status: 'pass', issues: [], suspected: [], confirmedText: '',
            displayText: '未发现明确的基础音频质量问题',
          },
          results: [{
            cardId: JSON.parse(JSON.stringify(storageData['avi_draft:q_question_1'])).cards[0].id,
            status: 'report', ruleId: 'R08', dimension: '主体结构问题', subtype: '主体结构崩坏',
            severity: '严重', normalizedDescription: 'Q1延迟返回结果',
            formattedLine: '主体结构问题-主体结构崩坏（严重）：2-3秒 Q1延迟返回结果；', note: '',
          }],
        })))
        await wait(60)
        if (q('#out-annotationResult').value !== '' || q('#out-taskId').value !== '104785') {
          throw Error('RACE CONDITION: Late Q1 AI response polluted Q2 UI!')
        }

        // Manually fill totalQuestions=45 on Q2 -> twentyPercent auto-updates to 9, then test 清空本题 ONLY clears Q2!
        q('#out-totalQuestions').value = '38'
        q('#out-totalQuestions').dispatchEvent(new Event('input'))
        if (q('#out-twentyPercent').value !== '7.6') throw Error('Fractional 20% mismatch')
        q('#out-totalQuestions').value = '45'
        q('#out-totalQuestions').dispatchEvent(new Event('input'))
        if (q('#out-twentyPercent').value !== '9') throw Error('Manual totalQuestions=45 did not compute 9')

        q('#clearQuestionBtn').click() // arm confirm
        q('#clearQuestionBtn').click() // confirm clear Q2
        await wait(50)

        const prevGenCalls = generateCalls
        q('#generateBtn').click()
        await wait(100)
        if (generateCalls !== prevGenCalls || audioCheckCalls !== 1) {
          throw Error('0-card generate must run standalone AI audio check via /ai/generate')
        }
        const q2AudioLine = '参考对齐问题-参考理解错误（严重）：全片 UP明确要求全片无声，但实际生成视频存在声音；'
        if (q('#out-annotationResult').value !== q2AudioLine) {
          throw Error('Confirmed standalone audio issue must auto-fill into field 1 (and NEVER include UP conflict): ' + q('#out-annotationResult').value)
        }
        if (q('#upConflictSection').dataset.status !== 'issue' || !q('#upConflictBody').textContent.includes('检测到疑似 UP 冲突')) {
          throw Error('0-card combined check did not render red UP conflict card: ' + q('#upConflictBody').textContent)
        }
        if (q('#audioInspectionSection').dataset.status !== 'issue' || q('#audioInspectionBody').textContent !== q2AudioLine) {
          throw Error('Standalone audio issue section mismatch: ' + q('#audioInspectionBody').textContent)
        }
        q('.copy-btn[data-copy="annotationResult"]').click()
        await wait(20)
        if (clipboardHistory[clipboardHistory.length - 1] !== q2AudioLine) {
          throw Error('Standardized output copy button did not copy auto-filled audio V4 line')
        }

        // Switch back to Q1 (simulating return / refresh recovery) -> Q1's draft & cards must still be intact!
        activePage = 'Q1'
        for (const fn of messageListeners) fn({ type: 'avi/page-updated', snapshot: pages.Q1 }, { id: 'ext-id' })
        await wait(60)
        if (qa('.problem-card').length !== 2 || !q('#out-annotationResult').value.includes('Q1延迟返回结果')) {
          throw Error('Q1 draft recovery failed or was damaged by clearing Q2: ' + q('#out-annotationResult').value)
        }
        if (q('#audioInspectionSection').dataset.status !== 'pass' || q('#audioInspectionBody').textContent !== '未发现明确的基础音频质量问题') {
          throw Error('Q1 standalone audio section did not isolate/restore properly: ' + q('#audioInspectionBody').textContent)
        }

        // Test live Stop button click on Q1
        q('#generateBtn').click()
        await wait(35)
        q('#generateBtn').click() // click "■ 停止生成"
        await wait(50)
        if (stopCalls < 1 || q('#generateBtn').classList.contains('is-stopping')) {
          throw Error('Stop button did not abort generation cleanly')
        }

        // Test Audio Check Toggle OFF -> skips audioVideo on /ai/generate and blocks 0-card audio-only run
        const audioToggle = q('#audioCheckToggle')
        if (!audioToggle.checked) throw Error('Audio toggle should default to ON')
        audioToggle.checked = false
        audioToggle.dispatchEvent(new Event('change'))
        await wait(30)
        if (q('#audioInspectionSection').dataset.status !== 'disabled' || q('#audioStatusTag').textContent !== '已关闭') {
          throw Error('Audio section did not switch to disabled state')
        }
        q('#generateBtn').click()
        await wait(80)
        if ('audioVideo' in lastGenerateReq) {
          throw Error('When audio toggle is OFF, /ai/generate must NOT include audioVideo')
        }
        if (q('#audioInspectionSection').dataset.status !== 'disabled') {
          throw Error('Audio section must stay disabled after generating with toggle OFF')
        }
        // Switch to Q2 (0 cards) with audio toggle OFF & UP conflict toggle ON -> runs UP-conflict-only check (no audioVideo), field 1 stays empty!
        activePage = 'Q2'
        for (const fn of messageListeners) fn({ type: 'avi/page-updated', snapshot: pages.Q2 }, { id: 'ext-id' })
        await wait(50)
        const callsBeforeOff0Card = audioCheckCalls
        q('#generateBtn').click()
        await wait(80)
        if (audioCheckCalls !== callsBeforeOff0Card || 'audioVideo' in lastGenerateReq || !lastGenerateReq.checkUpConflict) {
          throw Error('0-card generate with audio OFF & UP conflict ON should run UP-conflict-only check without audioVideo')
        }
        if (q('#out-annotationResult').value !== '') {
          throw Error('UP conflict alone must NEVER enter standardized output: ' + q('#out-annotationResult').value)
        }
        // Now turn UP conflict toggle OFF too -> 0-card generate must be blocked cleanly!
        const upConflictToggle = q('#upConflictToggle')
        upConflictToggle.checked = false
        upConflictToggle.dispatchEvent(new Event('change'))
        await wait(30)
        if (q('#upConflictSection').dataset.status !== 'disabled' || q('#upConflictStatusTag').textContent !== '已关闭') {
          throw Error('UP conflict section did not switch to disabled state')
        }
        const prevReq = lastGenerateReq
        q('#generateBtn').click()
        await wait(60)
        if (lastGenerateReq !== prevReq || !q('#runFeedback').textContent.includes('已关闭音频基础检测')) {
          throw Error('0-card generate with both toggles OFF should be blocked without calling /ai/generate')
        }
        // Re-enable toggles -> restores saved Q2 audio & UP conflict sections cleanly
        upConflictToggle.checked = true
        upConflictToggle.dispatchEvent(new Event('change'))
        audioToggle.checked = true
        audioToggle.dispatchEvent(new Event('change'))
        await wait(30)
        if (q('#audioInspectionSection').dataset.status !== 'issue' || q('#upConflictSection').dataset.status !== 'issue') {
          throw Error('Re-enabling toggles did not restore saved Q2 audio & UP conflict states')
        }

        // Verify 4th detection card: 视频画面质量检测 (local CV only, zero AI calls, collapsible panel, click-to-seek, toggle isolation)
        const vqSec = q('#videoQualitySection')
        const vqToggle = q('#videoQualityToggle')
        const vqFoldBtn = q('#videoQualityFoldBtn')
        if (!vqSec || !vqToggle || !vqFoldBtn) throw Error('Missing 4th detection card #videoQualitySection or fold button')
        if (vqSec.querySelector('.vq-desc')) {
          throw Error('Static .vq-desc description should be removed from 视频画面质量检测 card')
        }
        // Anomaly list from Q2 run should be visible, collapsible, and NEVER mixed into standardized output!
        const vqItem = q('#videoQualityList .vq-item')
        if (!vqItem || !vqItem.textContent.includes('黑屏') || !vqItem.textContent.includes('1.25s–2.25s')) {
          throw Error('Video quality anomaly item did not render expected details: ' + q('#videoQualityList')?.textContent)
        }
        if (vqFoldBtn.hidden || q('#videoQualityList').hidden) {
          throw Error('Video quality fold button and anomaly list should be visible when anomalies exist')
        }
        vqFoldBtn.click()
        if (!q('#videoQualityList').hidden || vqFoldBtn.getAttribute('aria-expanded') !== 'false') {
          throw Error('Clicking fold button did not collapse video quality anomaly panel')
        }
        vqFoldBtn.click()
        if (q('#videoQualityList').hidden || vqFoldBtn.getAttribute('aria-expanded') !== 'true') {
          throw Error('Clicking fold button again did not re-expand video quality anomaly panel')
        }
        if (q('#out-annotationResult').value.includes('黑屏')) {
          throw Error('Video quality findings must NEVER pollute standardized output!')
        }
        // Click anomaly item -> seeks webpage video to 1.25s
        vqItem.click()
        await wait(30)
        if (!seekHistory.length || Math.abs(seekHistory[seekHistory.length - 1].time - 1.25) > 0.01) {
          throw Error('Clicking video quality anomaly did not seek video to 1.25s: ' + JSON.stringify(seekHistory))
        }
        // Click representative thumbnail -> opens lightbox preview
        q('#videoQualityList .vq-thumb-btn').click()
        await wait(30)
        if (q('#lightboxModal').hidden) throw Error('Clicking video quality thumbnail did not open lightbox')
        q('#lightboxClose').click()
        // Turn OFF videoQualityToggle -> must show 已关闭 and NOT trigger /video-quality/start
        vqToggle.checked = false
        vqToggle.dispatchEvent(new Event('change'))
        await wait(30)
        if (vqSec.dataset.status !== 'disabled' || q('#videoQualityStatusTag').textContent !== '已关闭') {
          throw Error('Video quality card did not switch to 已关闭 state')
        }
        const vqCallsBeforeOff = vqStartCalls
        q('#generateBtn').click()
        await wait(70)
        if (vqStartCalls !== vqCallsBeforeOff) {
          throw Error('When video quality toggle is OFF, /video-quality/start must NOT be called!')
        }
        // Turn ON videoQualityToggle ONLY (audio OFF, UP conflict OFF, 0 cards) -> runs local CV with ZERO /ai/generate calls & pass state!
        audioToggle.checked = false
        audioToggle.dispatchEvent(new Event('change'))
        upConflictToggle.checked = false
        upConflictToggle.dispatchEvent(new Event('change'))
        vqToggle.checked = true
        vqToggle.dispatchEvent(new Event('change'))
        vqReturnMode = 'pass'
        const reqBeforeLocalOnly = lastGenerateReq
        const vqCallsBeforeLocalOnly = vqStartCalls
        q('#generateBtn').click()
        await wait(80)
        if (lastGenerateReq !== reqBeforeLocalOnly) {
          throw Error('Local-only video quality check must NOT call /ai/generate!')
        }
        if (vqStartCalls !== vqCallsBeforeLocalOnly + 1) {
          throw Error('Local-only video quality check did not call /video-quality/start')
        }
        if (q('#videoQualityStatusTag').textContent !== '检测完成' || !q('#videoQualityBody').textContent.includes('检测完成，未发现明显画面质量异常。')) {
          throw Error('Clean pass video quality card text mismatch: ' + q('#videoQualityBody').textContent)
        }
        // Restore toggles
        audioToggle.checked = true
        audioToggle.dispatchEvent(new Event('change'))
        upConflictToggle.checked = true
        upConflictToggle.dispatchEvent(new Event('change'))

        // Verify inline quick model & GPT smooth thinking slider popover right next to Generate button
        q('#modelQuickBtn').click()
        await wait(50)
        if (q('#modelQuickPopover').hidden) throw Error('Quick model popover did not open')
        const quickModel = q('#quickModelSelect')
        const quickThink = q('#quickThinkingSelect')
        const quickSliderMount = q('#quickThinkingSliderMount')
        const quickSlider = quickSliderMount.querySelector('.gpt-thinking-slider')
        const quickSliderLevel = quickSliderMount.querySelector('.gpt-thinking-level')
        if (quickModel.value !== 'gpt-6.2-sol' || quickThink.value !== 'medium') {
          throw Error('Quick model popover initial values wrong: ' + quickModel.value + '/' + quickThink.value)
        }
        if (quickSliderMount.hidden || !quickThink.classList.contains('sr-only')) {
          throw Error('GPT-6.2 Sol must render smooth thinking slider and visually hide native select')
        }
        if (quickSliderLevel.textContent !== '中' || quickSliderMount.querySelector('.gpt-thinking-model')) {
          throw Error('GPT slider header mismatch (no model subtitle expected): ' + quickSliderLevel.textContent)
        }
        if (quickSliderMount.querySelectorAll('.gpt-thinking-dot').length !== 5) {
          throw Error('GPT slider must have 5 stops matching low/medium/high/xhigh/max')
        }
        // Smooth keyboard/slider transitions through all 5 GPT labels: 轻度, 中, 高, 极高, Max
        quickSlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
        await wait(50)
        if (savedConfig.thinkingLevels?.['gpt-6.2-sol'] !== 'low' || q('#activeThinkingTag').textContent !== '轻度' || quickSliderLevel.textContent !== '轻度') {
          throw Error('GPT low level must map to 轻度: ' + q('#activeThinkingTag').textContent)
        }
        quickSlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
        await wait(50)
        if (savedConfig.thinkingLevels?.['gpt-6.2-sol'] !== 'max' || q('#activeThinkingTag').textContent !== 'Max' || quickSliderLevel.textContent !== 'Max') {
          throw Error('GPT max level must map to Max: ' + q('#activeThinkingTag').textContent)
        }
        quickSlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
        await wait(50)
        if (savedConfig.thinkingLevels?.['gpt-6.2-sol'] !== 'xhigh' || q('#activeThinkingTag').textContent !== '极高' || quickSliderLevel.textContent !== '极高') {
          throw Error('GPT xhigh level must map to 极高: ' + q('#activeThinkingTag').textContent)
        }
        // Pointer drag on slider to high
        const sliderRect = quickSlider.getBoundingClientRect()
        const midX = sliderRect.left + sliderRect.width * 0.5
        quickSlider.dispatchEvent(new PointerEvent('pointerdown', { clientX: sliderRect.left + sliderRect.width * 0.75, pointerId: 1, button: 0, pointerType: 'mouse', bubbles: true }))
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: midX, pointerId: 1, pointerType: 'mouse', bubbles: true }))
        window.dispatchEvent(new PointerEvent('pointerup', { clientX: midX, pointerId: 1, pointerType: 'mouse', bubbles: true }))
        await wait(60)
        if (savedConfig.thinkingLevels?.['gpt-6.2-sol'] !== 'high' || q('#activeThinkingTag').textContent !== '高') {
          throw Error('GPT slider pointer drag to high failed: ' + savedConfig.thinkingLevels?.['gpt-6.2-sol'] + '/' + q('#activeThinkingTag').textContent)
        }
        // Switch to GPT-6.3 Astra -> also uses slider with 轻度 for low
        quickModel.value = 'gpt-6.3-astra'
        quickModel.dispatchEvent(new Event('change'))
        await wait(60)
        if (quickSliderMount.hidden || quickSliderLevel.textContent !== '轻度' || q('#activeThinkingTag').textContent !== '轻度') {
          throw Error('GPT-6.3 Astra slider/label mismatch: ' + quickSliderLevel.textContent)
        }
        // Switch to non-GPT model (Gemini 4 Neon) -> must keep native select and original labels (超高 for xhigh, 低 for low)
        quickModel.value = 'gemini-4-neon'
        quickModel.dispatchEvent(new Event('change'))
        await wait(60)
        if (!quickSliderMount.hidden || quickThink.classList.contains('sr-only')) {
          throw Error('Non-GPT Gemini model must NOT show GPT slider')
        }
        if (q('#activeThinkingTag').textContent !== '超高') {
          throw Error('Non-GPT Gemini xhigh label must remain 超高, got: ' + q('#activeThinkingTag').textContent)
        }
        const geminiOptionLabels = [...quickThink.options].map(o => o.textContent)
        if (geminiOptionLabels.join(',') !== '低,中,高,超高') {
          throw Error('Non-GPT Gemini option labels must remain untouched: ' + geminiOptionLabels.join(','))
        }
        quickModel.value = 'custom-model'
        quickModel.dispatchEvent(new Event('change'))
        await wait(60)
        if (savedConfig.activeModel !== 'custom-model' || q('#activeModelName').textContent !== 'Custom Model') {
          throw Error('Quick model switch did not save/update pill: ' + q('#activeModelName').textContent)
        }

        // Switch back via Settings page & verify full Settings controls (GPT slider vs non-GPT select)
        q('#quickOpenSettingsBtn').click()
        await wait(60)
        if (!q('#modelQuickPopover').hidden) throw Error('Quick popover should close when opening Settings')
        const model = q('#settingsContent select')
        const effort = q('#thinkingLevel')
        model.value = 'gpt-6.2-sol'
        model.dispatchEvent(new Event('change'))
        const settingsGptCard = q('#settingsContent .gpt-thinking-card')
        if (!settingsGptCard || settingsGptCard.hidden || !effort.classList.contains('sr-only')) {
          throw Error('Settings page must show GPT slider card for gpt-6.2-sol')
        }
        if (effort.value !== 'high' || settingsGptCard.querySelector('.gpt-thinking-level').textContent !== '高') {
          throw Error('Unexpected thinking value in Settings: ' + effort.value)
        }
        settingsGptCard.querySelector('.gpt-thinking-slider').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
        if (effort.value !== 'xhigh' || settingsGptCard.querySelector('.gpt-thinking-level').textContent !== '极高') {
          throw Error('Settings GPT slider did not advance to xhigh/极高: ' + effort.value)
        }
        model.value = 'custom-model'
        model.dispatchEvent(new Event('change'))
        if (!settingsGptCard.hidden || effort.classList.contains('sr-only')) {
          throw Error('Settings page must hide GPT slider for non-GPT model')
        }
        if (effort.value !== 'default') throw Error('Model choices leaked: ' + effort.value)
        effort.value = 'high'
        effort.dispatchEvent(new Event('change'))
        q('#settingsContent .primary-btn').click()
        await wait(60)
        if (savedConfig.thinkingLevels['custom-model'] !== 'high' || savedConfig.thinkingLevels['gpt-6.2-sol'] !== 'xhigh') {
          throw Error('Wrong per-model settings')
        }
        q('#backToWorkbenchBtn').click()
        q('#openSettingsBtn').click()
        await wait(60)
        if (q('#thinkingLevel').value !== 'high') throw Error('Thinking setting not restored')
        // Verify Settings Card 2 supports API protocol selection and local-only .env API key input for gpt-6.2-sol
        const editorCard = qa('#settingsContent .settings-card')[1]
        const pickModel = editorCard.querySelector('select')
        pickModel.value = 'gpt-6.2-sol'
        pickModel.dispatchEvent(new Event('change'))
        await wait(60)
        const apiFmt = q('#modelApiFormat')
        const apiKeyInp = q('#modelApiKeyInput')
        if (!apiFmt || apiFmt.value !== 'responses') throw Error('gpt-6.2-sol apiFormat should default to responses')
        if (!apiKeyInp || apiKeyInp.type !== 'password') throw Error('API key field must be password-masked')
        apiKeyInp.value = 'sk-ui-test-nebula'
        qa('#settingsContent .settings-card')[1].querySelector('.primary-btn').click()
        await wait(60)
        if (savedConfig?.apiKeys?.APINEBULA_API_KEY !== 'sk-ui-test-nebula') {
          throw Error('Saving model config did not send apiKeys to local backend')
        }
        if (q('#modelApiKeyInput').value !== '') {
          throw Error('API key input must be cleared immediately after saving')
        }
        document.title = 'WORKBENCH_UI_PASS'
      } catch (err) {
        document.title = 'FAIL: ' + (err?.message || String(err))
      }
    })
  }

  writeFileSync(harnessPath, `(${harness.toString()})()`)

  const uiDom = execFileSync(
    edge,
    [
      '--headless=new', '--no-first-run', '--disable-background-networking',
      '--user-data-dir=' + resolve(dir, 'edge-panel'),
      '--virtual-time-budget=5000',
      '--dump-dom', pathToFileURL(panelPath).href,
    ],
    { timeout: 40000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const titleMatch = uiDom.match(/<title>(.*?)<\/title>/s)?.[1] || ''
  assert.equal(titleMatch, 'WORKBENCH_UI_PASS', 'Headless Edge UI result: ' + titleMatch)
  console.log('PASS [3/4] Side Panel problem cards, discrete frames, Lightbox, frameless card, 8 independent copy buttons & 20% math verified')
  console.log('PASS [4/4] Question switching, late-response race protection, single-question clear & draft recovery verified')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
