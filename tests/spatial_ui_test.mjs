import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const edge = process.env.AVI_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const dir = mkdtempSync(resolve('.tools', 'pe-ui-'))
const dist = resolve('extension/dist')
const href = name => pathToFileURL(resolve(dist, name)).href

function harness(book) {
  const q = selector => document.querySelector(selector)
  const qa = selector => [...document.querySelectorAll(selector)]
  const click = selector => q(selector).click()
  const button = text => qa('#spatialView button').find(b => b.textContent === text).click()
  const assert = (ok, hint) => { if (!ok) throw Error(hint + ' ' + q('#peFooter').innerText) }
  const type = (selector, value, event='input') => {
    const field = q(selector)
    assert(field, selector + ' missing ' + q('#peMain').textContent.slice(-180))
    field.value = value
    field.dispatchEvent(new Event(event))
  }
  const tick = () => new Promise(r => setTimeout(r, 80))
  const listeners = []
  const checkpointData = localStorage.getItem('pe-reload')
  const storage = JSON.parse(checkpointData || 'null') ||
    { 'avi_pe_rm:policy:v1':{model:'mock',timeout:72,maxRetries:2,levels:{mock:'high'}}, avi_api_consent_v1: {confirmed:true}, avi_audio_check_enabled_v1:false }
  const calls = []
  const requests = []
  let resolveAI, resolveFrame, rejectVerify=false
  const page = document.createElement('div')
  let snapshot
  let prompts=0
  window.confirm = text => {
    if (!text.includes('发送至')) return true
    prompts++
    return false
  }
  let copied
  Object.defineProperty(navigator, 'clipboard', {value:{writeText: async text => {copied = text}}})
  window.chrome = {
    windows:{getCurrent: async () => ({id:1})},
    storage:{local:{remove:async k=>{delete storage[k]},get:async k=>({[k]:structuredClone(storage[k])}),set:async data=>Object.assign(storage,structuredClone(data))}},
    runtime:{id:'test', getManifest:()=>({version:'1.1.0'}),onMessage:{addListener:fn=>listeners.push(fn)},
      sendMessage:async msg=>msg.type === 'avi/scan-page' ? structuredClone(snapshot) : null}
  }
  // Real content scanner running on single-player wrappers observed on the platform.
  const reference = '【01｜场次规格】\n原始 English 文案 @图片1\n\n【02｜场景】\n' + '场景与位置'.repeat(1800) + '\n最后一行'
  function checkExtraction() {
    const player = id=>'<section><span>视频'+id+'</span><video src="https://media.invalid/'+id+'.mp4"></video></section>'
    const both=player('A')+player('B')
    function scan(markup) {
      page.innerHTML=markup
      listeners[0]({type:'avi/scan-page'},{id:'test'},s=>{snapshot=s})
      return snapshot.videos.map(v=>v.spatialUp).join('|')
    }
    assert(scan('<b>参考文案：原始文字</b>'+both)==='原始文字|原始文字','inline shared')
    assert(scan('<div>参考文案<button>复制</button><div><p>第一段<br>下一行</p><p>末段</p></div></div>'+both)
      ==='第一段\n下一行\n末段|第一段\n下一行\n末段','multiline shared')
    assert(scan('<div><b>参考文案</b><pre></pre></div><div><b>文本1</b><span>up_private</span></div>'+both)==='|','missing body')
    assert(scan('<div><b>参考文案</b><pre>共享</pre></div><div><span>参考文案</span><pre>只给A</pre>'+player('A')+'</div>'+player('B'))
      ==='只给A|共享','per-player copy')
    assert(scan('<div>参考文案：一</div><div>参考文案：二</div>'+both)==='|','ambiguous shared copy')
    assert(scan('<div><b>UP</b><pre>Fallback</pre></div>'+both)==='Fallback|Fallback','original UP fallback')
  }
  function question(id, players, original=reference) {
    page.innerHTML = '<button>dataId: ' + id + '</button><div><b>userprompt中文</b><span>翻译</span></div>' +
      '<section><span>文本1</span><div>up_fake_id_r2</div></section>'+
      '<section><div><div><span>参考文案</span></div><span><svg></svg></span><button>复制</button><button>展开</button></div>'+
      '<div class="copy-body" style="max-height:20px;overflow:hidden"><pre></pre></div></section>'+
      '<aside>回答区 <span>空间一致性综合GSB</span> B好</aside><div>' + players.map(name => {
      const label = name === 'ref' ? '参考视频' : name === '?' ? '未知' : '视频'+name
      return '<div><span>'+label+'</span><div><b>UP</b><pre>Teleport https://example.com/secret</pre></div><div class="dt-video-container">显示模式：自适应 '+
        (name==='B'?'00.167 / 04.000 帧索引 6 / 120 30 fps':'00.250 / 05.000 帧索引 6 / 120 24 fps')+
        '<div class="dt-video-wrapper"><video preload="none" src="https://media.invalid/v.mp4?clip='+name+'"></video></div></div></div>'
    }).join('') + '</div>'
    page.querySelector('.copy-body pre').textContent=original
    listeners[0]({type:'avi/scan-page'},{id:'test'},s=>{snapshot=s})
    listeners.slice(1).forEach(fn=>fn({type:'avi/tab-changed'},{id:'test'}))
  }

  const fetched = []
  let releaseB
  const reply = obj => new Response(JSON.stringify(obj))
  window.fetch = async (url, opt) => {
    if (url.startsWith('https://media.invalid/')) {
      const clip = new URL(url).searchParams.get('clip')
      fetched.push(clip)
      if (clip==='B' && !releaseB && !checkpointData) await new Promise(r=>releaseB=r)
      const data = new Uint8Array(1024)
      data.set([0,0,0,24,...new TextEncoder().encode('ftypisom')])
      return new Response(data, {status:200})
    }
    const path = new URL(url).pathname
    calls.push(path)
    const req = JSON.parse(opt.body)
    if (path === '/spatial/reference') {
      assert(req.text===reference && req.authorized && Object.keys(req).length===2,'only full UP sent')
      return reply({summary:'一辆车停在路旁，男子将三个红袋放进后排后走向驾驶座。',
        timeline:[{title:'初始状态',detail:'黑衣男子站在汽车左侧，手持三个红色袋子。'},
          {title:'打开车门',detail:'男子打开后排车门。'},{title:'放置物品',detail:'将三个红色袋子放在后排座椅上。'},
          {title:'关闭车门',detail:'男子关闭后排车门。'},{title:'位置变化',detail:'男子绕过车头。'},
          {title:'最终状态',detail:'男子走向驾驶座。'}],
        constraints:['汽车保持静止。','镜头始终跟随男子移动。']})
    }
    if (path === '/stats/get') return reply({project:req.project,knownYuan:req.project==='spatial'?1.5:2.5})
    if (['/config/get','/spatial/config/get','/spatial/config/save'].includes(path)) {
      const model = {id:'gpt-6.2-sol',label:'GPT-6.2 Sol',key:'TEST_API_KEY',keyConfigured:true,url:'https://demo.invalid/v1',thinkingLevels:['low','medium','high','xhigh','max'],thinkingLevel:'low'}
      const base = {activeModel:'mock', models:{mock:model, second:{...model,id:'second',label:'second',thinkingLevels:['low','high']}}, timeout:60,maxRetries:1}
      if (path==='/config/get') return reply(base)
      const cfg=JSON.parse(localStorage.getItem('spatialConfig') || 'null') || base
      if (path==='/spatial/config/save') {
        for(const [id,level] of Object.entries(req.thinkingLevels || {})) cfg.models[id].thinkingLevel=level
        Object.assign(cfg,req)
        localStorage.setItem('spatialConfig',JSON.stringify(cfg))
      }
      return reply(cfg)
    }
    if (path === '/spatial/rules') {
      if (checkpointData && calls.filter(p=>p===path).length===1) throw new TypeError('offline')
      return reply(book)
    }
    if (path === '/spatial/rules/rebuild') return reply(book)
    if (path === '/rules/get') return reply({categories:[]})
    if (path === '/begin') return reply({phase:'done',frames:120,probeFrames:120,fps:'24/1',duration:5,
      timestamps:Array.from({length:120},(_,i)=>i/24)})
    if (path === '/frames/extract') {
      if (req.frameOffset === 0) await new Promise(r=>resolveFrame=r)
      return reply({video:{key:req.key,frameOffset:req.frameOffset},invalid:[],frames:req.frames.map(frame=>{
        const decodedFrame = frame-req.frameOffset
        return {frame,decodedFrame,pts:decodedFrame*512,seconds:decodedFrame/24,thumb:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='}
      })})
    }
    if (path === '/frames/full') return reply({pts:2560,decodedFrame:5,image:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='})
    if (path === '/spatial/generate') {
      requests.push(req)
      const decisions = {videos:req.videos.map(v=>({id:v.id,
        items:v.cards.map(c=>({id:c.id,ruleId:'S02',refs:v.id==='A'?['S01','S02','ROOT']:['S02'],observation:c.description,description:'杯子跳位',reason:'连续动作',
          analysis:'道具换位',contrast:v.id==='A'?'发生跳变的是道具，人物位置保持不变。':'不适用',severity:'轻微',impact:'局部',confirm:null,upQuote:null,upEffect:null,duplicateOf:null}))})),
        comparison:{gsb:'相当',margin:0,scoreRef:'M0',reason:'程度接近',basis:req.videos.flatMap(v=>v.cards.map(c=>c.id)),dispute:null}}
      const first = decisions.videos[0].items[0]
      if (first?.observation==='A 的杯子跳位，右腿穿墙') {
        const id = first.id
        first.id = id+'.1'
        first.observation = 'A 的杯子跳位'
        decisions.videos[0].items.push({...first,id:id+'.2',observation:'右腿穿墙',description:'右腿穿过墙面',
          analysis:'墙体与右腿重叠',ruleId:'S05',refs:['S05','S03'],contrast:null})
        Object.assign(decisions.comparison,{gsb:'B好',margin:2,scoreRef:'M2'})
        decisions.comparison.basis.splice(0,1,id+'.1',id+'.2')
      }
      if (req.videos.some(v=>v.cards.length)) await new Promise(r=>resolveAI=r)
      const v2=requests.length>1 && first
      if (v2) for(const v of decisions.videos) for(const i of v.items) delete i.reason
      if (v2) Object.assign(decisions.comparison,{mainRelation:{A:'基本成立',B:'基本成立'},extent:{A:'多处',B:'未说明'},margin:4,scoreRef:'M4'})
      return reply({requestId:req.requestId,report:{decisions,...(v2?{warnings:['M4 条件需复核 · A 侧主要空间关系基本成立']}:{}),ruleVersion:book.version,promptHash:'hash',seal:'validated',missingUp:[],
        modelLabel:'mock',attempts:1,costYuan:0.00177,elapsedSeconds:4,usage:{total_tokens:2056,cached_tokens:0}}})
    }
    if(path==='/spatial/verify') return reply(!rejectVerify && req.report.seal==='validated'?req.report:{error:'invalid seal'})
    if(path==='/spatial/revise') {
      assert(req.decisions.videos.every(v=>v.items.every(i=>!('reason' in i))),'revision removes old item reason')
      if(!req.decisions.comparison) assert(req.decisions.videos[0].items[0].contrast===null,'blank contrast normalized')
      if(req.decisions.comparison) {
        assert(req.decisions.comparison.mainRelation.A==='明显受损' && req.decisions.comparison.extent.B==='未说明','manual evidence')
        const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([req.report.seal,req.decisions])))
        assert(req.reviewedComparison===Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join(''),'review mismatch')
      }
      return reply({...req.report,decisions:req.decisions,edited:true})
    }
    return reply({})
  }
  window.addEventListener('DOMContentLoaded', async ()=>{
    try {
      page.hidden = true
      document.body.style.width = location.hash === '#preview' ? '370px' : '320px'
      document.body.append(page)
      checkExtraction()
      if (checkpointData) {
        question('example-1',['ref','A','B'],'')
        await tick()
        assert(!q('.pe-results') && q('#peFooter').textContent.includes('已保留上次结果'),'pending original UP')
        assert(q('#peMain').textContent.includes('临时描述'),'scratch survives reload')
      }
      question('example-1',['ref','A','B'])
      await tick()
      if (checkpointData) {
        assert(!q('.pe-results') && q('#peFooter').textContent.includes('本机已保存结果'),'waiting for backend')
        await new Promise(r=>setTimeout(r,3200))
        assert(!requests.length && calls.includes('/spatial/verify'),'local verification without generation')
        assert(!q('#projectPicker').open && q('#projectName').textContent==='空间一致性标注','restore picker')
        assert(getComputedStyle(q('#projectName')).fontSize==='14px','spatial title size')
        assert(!q('#spatialView').hidden && q('.pe-card textarea').value==='A 的杯子跳位，右腿穿墙','reload cards')
        assert(q('.pe-entry').innerText.includes('待确认') && q('.pe-thumbs img').alt.includes('A'),'reload report and evidence')
        assert(q('#peFooter .model-pill-name').textContent==='second' && !q('#peFooter input'),'reload preferences')
        assert(q('#peMain').scrollWidth<=q('#peMain').clientWidth,'narrow panel overflow')
        click('#upPromptMenuBtn')
        await tick()
        assert(q('#upPromptPopoverBody').textContent.startsWith('一辆车'),'reload reference summary')
        click('#referenceTabs [data-field=timeline]')
        assert(qa('.reference-timeline li').length===6,'reload timeline')
        click('#referenceTabs [data-field=constraints]')
        assert(qa('.reference-constraints li').length===2 && !calls.includes('/spatial/reference'),'reload constraints without AI')
        click('#upPromptMenuBtn')
        rejectVerify=true
        click('.pe-entry .pe-row button')
        await tick()
        assert(!copied && !q('.pe-results') && q('#peFooter').innerText.includes('复制已拦截'),'verify failure blocked copy')
        document.title='PE_PASS'
        return
      }
      assert(q('#projectName').textContent==='视频质量标注' && q('#projects').offsetHeight<=48,'compact project bar')
      click('#projectPicker summary')
      assert(q('#projectPicker').open && q('#spatialProject').offsetHeight>0,'open picker')
      assert(getComputedStyle(q('#projectName')).fontSize==='15px' && getComputedStyle(q('#qualityProject strong')).fontSize==='15px','quality title size')
      assert(getComputedStyle(q('#spatialProject strong')).fontSize==='14px','spatial menu size')
      assert(qa('.project-options button').every(b=>b.scrollWidth<=b.clientWidth),'project menu fits')
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))
      assert(!q('#projectPicker').open,'close picker')
      type('.desc-textarea','V4 独立记录')
      fetched.length = 0
      snapshot = {status:'BLOCKED'}
      click('#projectPicker summary')
      click('#spatialProject')
      await tick()
      assert(q('.pe-card textarea') && !q('#peMain details') && !q('#peMain [aria-label="空间模型"]'),'workbench outside question')
      let pendingHeight
      const checkOverview = (status,text,count=4) => {
        const cards = qa('.pe-overview .detect-card')
        if (status==='disabled') pendingHeight = cards[0].offsetHeight
        if (status!=='idle') assert(cards.every(c=>c.querySelector('.detect-card-body')?.textContent==='—'),'empty result placeholders')
        assert(cards[0].offsetHeight===pendingHeight && pendingHeight>0,'stable single-line card height')
        assert(cards.length===count && cards.every(c=>c.dataset.status===status &&
          c.querySelector('.detect-status-tag').textContent===text &&
          getComputedStyle(c).borderTopStyle===(status==='disabled'?'dashed':'solid')),'overview '+text)
      }
      checkOverview('disabled','待判定')
      type('.pe-card textarea','临时描述')
      question('example-1',['ref','A','B'])
      await tick()
      assert(qa('.pe-card').length===1 && !q('.pe-card textarea').value && q('#peMain').textContent.includes('临时描述'),'scratch stays separate')
      checkOverview('disabled','待判定')
      if(location.hash==='#pending') { q('.pe-overview').scrollIntoView({block:'center'}); return }
      const tab = n=>qa('.pe-tabs button')[n].click()
      const generate = ()=>click('#peFooter .primary-btn')
      const tabs = () => qa('.pe-tabs button').map(b=>b.dataset.videoId).join('')
      const counts = () => qa('.pe-tabs .title-count-sup').map(b=>b.hidden ? 0 : Number(b.textContent)).join(',')
      assert(qa('.pe-tabs button').map(b=>b.textContent).join() === 'A视频,B视频' && counts()==='0,0','video labels and empty counts')
      assert(tabs()==='AB','reference or title')
      assert(fetched.join(',')==='A,B' && q('#videoProgressRing').dataset.tone==='syncing','start both videos without tab selection '+JSON.stringify(fetched)+q('#videoProgressRing').title)
      click('#packageMenuBtn')
      assert(!q('#packageMenuPopover').hidden,'spatial package')
      type('#out-totalQuestions','55')
      assert(q('#out-twentyPercent').value==='11','spatial package calculation')
      click('#upPromptMenuBtn')
      assert(!q('#referenceTabs').hidden && !calls.includes('/spatial/reference'),'manual extraction only')
      click('#referenceOriginal')
      assert(q('#upPromptPopoverBody').textContent.includes(reference),'spatial UP')
      await tick()
      click('#referenceRun')
      assert(q('#referenceRun').disabled,'no duplicate requests')
      await tick()
      assert(q('#upPromptPopoverBody').textContent.startsWith('一辆车'),'summary')
      assert(q('#referenceRun').getBoundingClientRect().right<=q('.topbar').getBoundingClientRect().right,'extract button fits')
      if(location.hash==='#reference') return
      click('#referenceTabs [data-field=timeline]')
      assert(qa('.reference-timeline li').length===6 && q('.reference-timeline strong').textContent==='初始状态' &&
        !q('#upPromptPopoverBody').textContent.includes('汽车保持静止'),'numbered timeline only')
      if(location.hash==='#timeline') return
      click('#referenceTabs [data-field=constraints]')
      assert(qa('.reference-constraints li').length===2 && !q('.reference-timeline') && calls.filter(p=>p==='/spatial/reference').length===1,'constraints from same call')
      if(location.hash==='#constraints') return
      click('#openSettingsBtn')
      await tick()
      assert(!q('#settingsView').hidden && !q('#spatialView').offsetHeight && q('[aria-label="空间模型"]') && qa('.settings-tabs button').length===4,'spatial settings')
      if (location.hash==='#settings') return
      assert(q('#thinkingLevel').value==='high' && !storage['avi_pe_rm:policy:v1'],'migrate original policy')
      type('[aria-label="空间模型"]','second','change')
      click('#settingsContent .primary-btn')
      await tick()
      const settingsTab = async name => { click('.settings-tabs [data-tab="'+name+'"]'); await tick() }
      await settingsTab('rules')
      assert(q('#settingsContent').textContent.includes(book.refs.S02.quote) && !q('#settingsContent').textContent.includes('R2V'),'spatial rule book')
      assert(book.supplement.cases.every(c=>q('#settingsContent').textContent.includes(c.text)),'all supplements visible')
      const tenth = qa('#settingsContent .rule-item').find(item=>item.querySelector('.rule-id-badge')?.textContent==='补充10')
      assert(tenth?.querySelector('summary').textContent.includes('禁止滥用反打/切镜排除') &&
        tenth.querySelector('.rule-detail').textContent.includes(book.supplement.cases[9].text),'viewpoint title and body')
      const ninth = qa('#settingsContent .rule-item').find(item=>item.querySelector('.rule-id-badge')?.textContent==='补充9')
      assert(ninth?.querySelector('summary').textContent.includes('无故消失按是否有生命区分归类（S03 / S02）') &&
        ninth.querySelector('.rule-detail').textContent.includes(book.supplement.cases[8].text),'disappearance title and body')
      const switches = () => qa('#settingsContent > :first-child [role=switch]')
      assert(switches().map(s=>s.checked).join() === 'false,true,false','default evidence visibility')
      if (location.hash==='#rules') return
      switches()[1].click()
      click('#settingsContent .secondary-btn')
      await tick()
      assert(calls.includes('/spatial/rules/rebuild') && q('#settingsContent').textContent.includes(book.version),'rebuild from settings')
      await settingsTab('costs')
      assert(q('#settingsContent').innerText.includes('1.50000'),'spatial costs')
      await settingsTab('prefs')
      assert(q('#settingsContent input').checked && q('#settingsContent').textContent.includes('A视频'),'default consent and frame')
      click('#settingsContent input')
      click('#backToWorkbenchBtn')
      await tick()
      assert(!q('#spatialView').hidden && q('#workbenchView').hidden,'return spatial')
      click('#peFooter #modelQuickBtn')
      assert(!q('#modelQuickPopover').hidden && q('#settingsView').hidden && q('#quickModelSelect').value==='second','shared spatial popover')
      click('#quickModelList [data-slug="mock"]')
      await tick()
      assert(!q('#modelQuickPopover').hidden && !q('#quickThinkingSliderMount').hidden,'GPT slider')
      const gptSlider = q('#quickThinkingSliderMount .gpt-thinking-slider')
      const sliderKey = key => gptSlider.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}))
      sliderKey('End')
      await tick()
      const fill = gptSlider.querySelector('.gpt-thinking-fill')
      const dot = fill.querySelector('.gpt-thinking-particle')
      assert(gptSlider.dataset.level==='max' && dot && getComputedStyle(dot).display==='block' &&
        getComputedStyle(gptSlider.querySelector('.gpt-thinking-dots')).visibility==='hidden','Max particle effect')
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        assert(getComputedStyle(fill,'::after').animationName==='gpt-max-glow' &&
          getComputedStyle(dot).animationName==='gpt-max-drift','Max animations')
      }
      if (location.hash==='#quick') return
      sliderKey('ArrowLeft')
      await tick()
      assert(gptSlider.dataset.level==='xhigh' && getComputedStyle(dot).display==='none' &&
        getComputedStyle(fill,'::after').animationName==='none','no effect below Max')
      sliderKey('ArrowLeft')
      await tick()
      q('#quickThinkingSliderMount .gpt-thinking-slider').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))
      await tick()
      assert(q('#activeThinkingTag').textContent==='中','save spatial slider')
      click('#quickModelList [data-slug="second"]')
      await tick()
      type('#quickThinkingSelect','high','change')
      await tick()
      assert(q('#activeThinkingTag').textContent==='高' && q('#quickThinkingSliderMount').hidden,'save spatial select')
      click('#quickOpenSettingsBtn')
      await tick()
      assert(q('[aria-label="空间模型"]').value==='second' && q('#thinkingLevel').value==='high','quick model settings shortcut')
      click('#backToWorkbenchBtn')
      await tick()
      assert(!q('.pe-sync') && !q('[aria-label="网页帧基准"]').offsetHeight && !q('#peToolbar button'),'no standalone frame toolbar')
      const focused = q('.pe-card textarea')
      focused.focus()
      releaseB()
      await tick()
      assert(document.activeElement===focused && q('#videoProgressText').textContent==='100%','background sync preserves focus')
      assert(q('#peFooter .primary-btn').textContent.includes('保存检查记录'),'empty pair uses local check')
      assert(q('.pe-input .section-bar .pe-tabs') && q('.pe-card .desc-textarea') && q('.pe-input .model-pill'),'shared composer')
      click('.pe-input .add-card-inline-btn')
      assert(qa('.pe-card').length===2 && counts()==='0,0','add empty card')
      type('.pe-card textarea','第一条')
      type('.pe-card:last-child textarea','第二条')
      assert(counts()==='2,0','two issues on A')
      click('.pe-card:last-child .card-del-btn')
      assert(qa('.pe-card').length===1 && counts()==='1,0','remove extra')
      type('.pe-card textarea','  ')
      assert(counts()==='0,0','clear empty badge')
      type('.pe-card textarea','A 的杯子跳位，右腿穿墙')
      snapshot = {status:'NO_REPLY'}
      listeners.slice(1).forEach(fn=>fn({type:'avi/tab-changed'},{id:'test'}))
      await tick()
      assert(q('.pe-card textarea').value==='A 的杯子跳位，右腿穿墙' && q('.pe-card input').disabled,'keep previous work outside question')
      question('example-1',['ref','A','B'])
      await tick()
      assert(!q('.pe-card input').disabled,'reconnect to question')
      click('.pe-card .frame-range-meta')
      assert(q('[aria-label="网页帧基准"]').offsetHeight>0,'manual calibration in frame options')
      type('.pe-card input','6, 8')
      button('提取')
      await tick()
      tab(1)
      assert(fetched.join(',')==='A,B','no repeated sync on scan or tab switch')
      assert(counts()==='1,0','A count survives switch')
      type('.pe-card textarea','B 的杯子跳位')
      assert(counts()==='1,1','separate counts')
      const bounds=q('.pe-tabs').getBoundingClientRect()
      for (const badge of qa('.pe-tabs .title-count-sup')) {
        const rect=badge.getBoundingClientRect()
        assert(rect.top>=bounds.top && rect.right<=bounds.right && rect.width>0,'badge fits narrow panel')
      }
      click('.pe-card .quick-frame-btn')
      await tick()
      resolveFrame()
      await tick()
      assert(qa('.pe-thumbs img').length===1 && q('.pe-thumbs img').alt.includes('B'),'late frame crossed videos')
      click('.pe-thumbs img')
      await tick()
      assert(q('dialog').open,'preview')
      button('关闭')
      question('example-1',['B','ref','A'])
      await tick()
      tab(0)
      assert(qa('.pe-thumbs img').length===2 && q('.pe-card textarea').value.startsWith('A'),'reorder')
      click('.pe-thumbs div:last-child button:last-child')
      click('.pe-card .frame-range-meta')
      type('.pe-card input:last-of-type[aria-label^="问题时间"]','约1秒')
      click('.pe-card button')
      assert(q('.pe-card.is-collapsed'),'collapse')
      click('.pe-card button')
      generate()
      await tick()
      assert(!requests.length && !prompts && storage['avi_pe_rm:consent:v1']===false,'disabled blocks requests')
      click('#openSettingsBtn')
      await tick()
      await settingsTab('prefs')
      assert(!q('#settingsContent input').checked,'opt out persists')
      click('#settingsContent input')
      click('#backToWorkbenchBtn')
      await tick()
      assert(!q('#peMain details textarea') && !q('#peMain').textContent.includes('恢复页面原文'),'no UP editor')
      assert(!q('#peMain').textContent.includes('最后一行'),'no separate prompt card')
      question('example-1',['ref','A','B'],'')
      await tick()
      click('#upPromptMenuBtn')
      assert(q('#referenceRun').disabled && !q('#upPromptPopoverBody').textContent.includes('一辆车'),'missing UP clears extraction')
      click('#upPromptMenuBtn')
      assert(q('#peFooter').innerText.includes('未读取到') && !q('#peFooter input'),'missing copy warning')
      question('example-1',['ref','A','B'],'临时替换的文案')
      await tick()
      assert(!q('#peFooter input') && !q('#peFooter').textContent.includes('留空'),'no persistent consent or hint')
      question('example-1',['ref','A','B'])
      await tick()
      assert(!q('#peFooter').innerText.includes('未读取到'), 'shared original present')
      generate()
      await tick()
      const running = q('#peFooter .primary-btn.is-stopping')
      assert(running && getComputedStyle(running.querySelector('.btn-icon')).animationName==='softPulse' &&
        running.querySelector('path').getAttribute('fill')==='currentColor','animated stop icon')
      checkOverview('running','判定中...')
      const firstTime = running.textContent
      await new Promise(r=>setTimeout(r,420))
      assert(running.textContent!==firstTime && running.textContent.includes('停止生成 (') && q('#peFooter .run-feedback').textContent.includes('空间一致性'),'elapsed time')
      assert(requests[0].videos.length===2 && requests[0].videos.every(v=>v.up.videoId===v.id && v.up.original===reference),'full shared 参考文案')
      assert(!/(up_fake_id|回答区|翻译|example.com)/.test(JSON.stringify(requests[0])), 'unrelated page content excluded')
      assert(!/一辆车停在路旁|男子绕过车头|汽车保持静止/.test(JSON.stringify(requests[0])),'reference summaries stay out of annotation')
      assert(requests[0].ruleVersion===book.version,'rule version')
      const [a,b] = requests[0].videos
      assert(a.key!==b.key && a.offset===0 && b.offset===1 && b.cards[0].frames[0].decodedFrame===5,'frame ownership')
      assert(a.cards[0].timeRange==='约1秒' && a.cards[0].frames.length===1 && !JSON.stringify(requests).includes('thumb'),'selected only')
      assert(requests[0].policy.model==='second' && requests[0].policy.thinking==='high' && !calls.includes('/config/save'),'model isolation')
      question('example-2',['A','B','C','D','E'])
      await tick()
      resolveAI()
      await tick()
      assert(fetched.slice(-5).join('')==='ABCDE' && q('#videoProgressText').textContent==='100%','queue all five')
      checkOverview('disabled','待判定',7)
      assert(tabs()==='ABCDE' && !q('.pe-results') && qa('.pe-card').length===1 && !q('.pe-card textarea').value,'late result')
      question('example-1',['ref','A','B'])
      await tick()
      assert(q('.pe-results') && !q('#peFooter input'),'restored')
      assert(q('#peFooter .run-feedback').textContent.includes('mock · 4.0s · 2,056 tok · ¥0.00177') && !q('#peFooter .is-stopping'),'completed metrics')
      assert(q('.pe-results').textContent.includes('旧版报告未记录'),'legacy report')
      assert(q('.pe-verdict').textContent==='B好' && !q('[aria-label="Margin"]'),'no unchecked score controls')
      checkOverview('idle','已判定')
      const titles = qa('.pe-overview .detect-card-title')
      assert(titles.map(t=>t.textContent).join()==='空间一致性综合GSB,综合MARGIN,视频A 问题标签,视频B 问题标签' &&
        titles.every((t,i)=>!i || t.getBoundingClientRect().top>titles[i-1].getBoundingClientRect().top) && q('.pe-margin').textContent==='2' &&
        !qa('.pe-results > section button').some(b=>b.textContent==='复制') &&
        !q('.pe-results > section').textContent.includes(book.version),'four ordered result rows without copy buttons or version')
      const overviewValues = qa('.pe-overview .detect-card-body')
      assert(overviewValues.length===4 && overviewValues.every(value=>
        getComputedStyle(value).fontSize===getComputedStyle(overviewValues[2]).fontSize &&
        getComputedStyle(value).textAlign==='right' && getComputedStyle(value).fontWeight==='400'),'uniform regular overview values')
      if(location.hash==='#overview') { q('.pe-overview').scrollIntoView({block:'center'}); return }
      const beforeSwitch = requests.length
      assert(qa('.pe-entry').length===2 && q('.pe-issue-heading b').textContent==='问题 1','only A results')
      tab(1)
      assert(qa('.pe-entry').length===1 && q('.pe-issue-heading b').textContent==='问题 1' &&
        q('.pe-verdict').textContent==='B好','B results and shared comparison')
      tab(0)
      const entries=qa('.pe-results > article.pe-box')
      assert(requests.length===beforeSwitch && entries.length===2 && entries[1].getBoundingClientRect().top>entries[0].getBoundingClientRect().bottom &&
        !q('#peMain').textContent.includes('判定规则与人工核对项'),'separate issue cards without workbench guide')
      assert(entries[1].querySelector('.pe-issue-heading b').textContent==='问题 2' &&
        entries[1].querySelector('.pe-issue-heading .pe-included').textContent===book.labels.S05.name &&
        entries[1].querySelectorAll('.pe-row button').length===1 && !entries[1].textContent.includes('右腿与墙体穿插') &&
        entries[1].querySelector('.pe-quote').textContent===book.refs.S05.quote &&
        entries[1].textContent.includes('人工原文 · 输入卡 1') && entries[1].textContent.includes('对应原文片段右腿穿墙') &&
        q('.pe-card .verdict-pill').textContent==='S02 · S05','multiple results bound to one input')
      const severityToggle = entries[0].querySelector('.pe-issue-heading .pe-severity-toggle')
      assert(entries.every(e=>!e.querySelector('.pe-severity').offsetHeight),'severity collapsed by default')
      severityToggle.click()
      assert(severityToggle.getAttribute('aria-expanded')==='true' && entries[0].innerText.includes('轻微') &&
        !entries[1].innerText.includes('轻微'),'expand severity independently')
      severityToggle.click()
      assert(severityToggle.getAttribute('aria-expanded')==='false' && !entries[0].innerText.includes('轻微'),'collapse severity')
      click('.pe-entry:nth-of-type(2) .pe-row button')
      await tick()
      assert(copied==='右腿穿过墙面','copy second finding')
      const primary = entries[0].querySelector('details')
      assert(primary.querySelector('summary').textContent==='判定依据' && primary.textContent.includes(book.refs.S02.quote)
        && !primary.textContent.includes(book.refs.S01.quote) && !primary.textContent.includes(book.refs.ROOT.quote),'only final rule')
      const shown = () => qa('.pe-results details').filter(e=>e.offsetHeight).map(e=>e.querySelector('summary').textContent)
      assert(shown().join()==='判定依据,判定依据','all optional sections off during generation')
      const countBefore = requests.length
      click('#openSettingsBtn')
      await tick()
      await settingsTab('rules')
      assert(switches().every(s=>!s.checked),'display choices retained')
      for (const [n,title] of ['比较规则原文','相近类别辨析','其他参考条款'].entries()) {
        switches()[n].click()
        assert(qa('.pe-results [data-report-section]').filter(e=>getComputedStyle(e).display!=='none').length===n+1,'independent visibility')
        await tick()
        assert(storage['avi_pe_rm:reportSections:v1'].length===n+1 && switches()[n].parentElement.textContent===title,'independent switches')
      }
      click('#backToWorkbenchBtn')
      await tick()
      assert(shown().join()==='比较规则原文,判定依据,相近类别辨析,其他参考条款,判定依据' &&
        q('[data-report-section=contrast]').textContent.includes('人物位置保持不变') &&
        q('[data-report-section=context]').textContent.includes(book.refs.ROOT.quote) &&
        requests.length===countBefore,'show original sections without regenerating')
      const marked = qa('.pe-results .pe-ai-title')
      assert(marked.some(h=>h.textContent==='条件分析') &&
        marked.every(h=>h.matches('b') && ['比较依据','条件分析','影响范围与依据','参考文案影响','区别说明'].includes(h.textContent)) &&
        marked.every(h=>getComputedStyle(h,'::after').maskImage.includes('data:image/svg+xml') &&
          getComputedStyle(h,'::after').backgroundColor===getComputedStyle(h).color),'AI headings inherit text color')
      if(location.hash==='#contrast') {
        primary.open=true
        entries[0].scrollIntoView()
        return
      }
      button('人工修订')
      assert(qa('[aria-label="修订分类"]').length===3 && qa('[aria-label="修订分类"]')[1].value==='S05','edit split items separately')
      assert(!q('.pe-verdict') && !q('.pe-results button[title="复制"]'),'withhold old score')
      assert(qa('[aria-label="GSB"] option').map(o=>o.value).join()===',A好,B好','distinct multi labels forbid tie')
      type('[aria-label="GSB"]','B好','change')
      type('[aria-label="A 主要空间关系"]','明显受损','change')
      type('[aria-label="Margin"]','2','change')
      type('[aria-label="重新填写比较依据"]','A 另有穿墙问题')
      button('校验并保存修订')
      await tick()
      assert(q('.pe-verdict')?.textContent==='B好' && q('.pe-results').textContent.includes('A 另有穿墙问题'),'reviewed pair')
      assert(!q('.pe-results .pe-ai-title'),'no AI icon on manual revision')
      button('人工修订')
      const secondLabel=qa('[aria-label="修订分类"]')[1]
      secondLabel.value='S02'
      secondLabel.dispatchEvent(new Event('change'))
      assert(qa('[aria-label="GSB"] option').map(o=>o.value).join()===',相当' &&
        qa('[aria-label="Margin"] option').map(o=>o.value).join()===',0','matching labels enforce tie')
      button('取消修订')
      button('人工修订')
      assert(qa('[aria-label="GSB"] option').length===3,'different labels allow comparison')
      type('[aria-label="GSB"]','A好','change')
      type('[aria-label="修订分类"]','Q01','change')
      assert(!q('[aria-label="GSB"]').value,'stale comparison reset')
      type('[aria-label="条件对应"]','视角待核对')
      assert(!q('[aria-label="判定理由"]'),'no redundant item reason')
      type('[aria-label="相近类别辨析"]','  ')
      type('[aria-label="待确认事项"]','是否可比视角')
      button('校验并保存修订')
      await tick()
      assert(!q('.pe-verdict') && calls.includes('/spatial/revise'),'pending score')
      click('.pe-entry .pe-row button')
      await tick()
      assert(copied===q('.pe-entry .pe-grow').textContent,'copy revised description')
      click('#projectPicker summary')
      click('#qualityProject')
      assert(!q('#projectPicker').open && q('#projectName').textContent==='视频质量标注','quality picker')
      await tick()
      assert(q('#workbenchView #modelQuickBtn') && q('#quickModelSelect').value==='mock' && q('#quickThinkingSelect').value==='low','quality quick config unchanged')
      assert(q('#workbenchView .desc-textarea').value==='V4 独立记录','V4 draft overwritten')
      click('#openSettingsBtn')
      await tick()
      assert(q('#settingsContent select').value==='mock','quality config unchanged')
      await settingsTab('costs')
      assert(q('#settingsContent').innerText.includes('2.50000') && !q('#settingsContent').innerText.includes('1.50000'),'quality costs')
      click('#backToWorkbenchBtn')
      click('#projectPicker summary')
      click('#spatialProject')
      await tick()
      assert(q('.pe-entry').innerText.includes('待确认'),'manual edits')
      const checkpoint = JSON.stringify(storage)
      if (location.hash==='#preview') { q('.pe-entry').scrollIntoView(); return }
      generate()
      await tick()
      generate()
      resolveAI()
      await tick()
      assert(q('.pe-entry').innerText.includes('待确认') && !q('#peFooter .is-stopping'),'stop restores signed revision')
      rejectVerify=true
      generate()
      await tick()
      resolveAI()
      await tick()
      rejectVerify=false
      assert(q('.pe-entry').innerText.includes('待确认'),'failed verification keeps previous revision')
      generate()
      await tick()
      resolveAI()
      await tick()
      button('对比上次判定')
      await tick()
      assert(q('.pe-history').textContent.includes('人工修订') && q('.pe-history').textContent.includes('B好 / 4') && q('.pe-history').textContent.includes('M4 条件需复核') && q('.pe-history').textContent.includes('影响范围 多处'),'compare verified reports')
      assert(prompts===0,'no authorization prompt on return')
      assert(calls.includes('/spatial/stop') && !calls.includes('/ai/stop') && !q('[aria-label="GSB"]'),'stop')
      generate()
      await tick()
      assert(prompts===0,'no repeat prompt')
      click('#clearQuestionBtn')
      resolveAI()
      await tick()
      checkOverview('disabled','待判定')
      assert(qa('.pe-card').length===1 && !q('.pe-card textarea').value && !q('.pe-results'),'clear race')
      tab(1)
      generate()
      await tick()
      assert(q('.pe-verdict')?.textContent==='相当' && !requests.at(-1).authorized && !requests.at(-1).policy && requests.at(-1).videos.every(v=>v.checked && !v.cards.length),'empty A/B means no issues')
      question('example-3',['A','?','C'])
      await tick()
      assert(!tabs() && qa('#peMain > .pe-box .pe-row input').length===3,'ambiguous')
      type('#peMain .pe-row:nth-of-type(2) input','参考')
      button('确认对应关系')
      assert(tabs()==='AC','manual confirmation')
      assert(!calls.some(p=>/^\/(audio|video-quality|ai)\//.test(p)), 'V4 detection leaked')
      assert(Object.keys(storage).some(k=>k.startsWith('avi_draft:')) && Object.keys(storage).some(k=>k.startsWith('avi_pe_rm:v1:')), 'namespace')
      assert(storage.avi_audio_check_enabled_v1===false,'V4 preference')
      localStorage.setItem('pe-reload',checkpoint)
      document.title='PE_SAVED'
    } catch (e) { document.title='FAIL '+e.message+' '+e.stack }
  })
}

try {
  const html = readFileSync(resolve(dist,'sidepanel.html'),'utf8').replace('<head>',
    `<head><base href="${href('sidepanel.html')}"><script>(${harness.toString() })({...${readFileSync('rules/spatial.json','utf8')},supplement:${readFileSync('rules/spatial_supplement.json','utf8')}})</script><script defer src="content.js"></script>`)
  const path = resolve(dir,'panel.html')
  writeFileSync(path,html)
  // Start a new browser process against the same isolated profile, with no session state.
  for (const expected of ['PE_SAVED','PE_PASS']) {
    const output = execFileSync(edge,['--headless=new','--no-first-run','--disable-background-networking',
      '--user-data-dir='+resolve(dir,'edge'),'--window-size=340,870','--virtual-time-budget=6500','--dump-dom',pathToFileURL(path).href],
      {timeout:40000,encoding:'utf8',stdio:['ignore','pipe','ignore']})
    assert.equal(output.match(/<title>(.*?)<\/title>/s)?.[1],expected)
  }
  if (process.env.AVI_TEST_SCREENSHOT) execFileSync(edge, ['--headless=new','--no-first-run','--disable-background-networking',
    '--user-data-dir='+resolve(dir,'preview'),'--window-size=370,920','--force-device-scale-factor=1','--virtual-time-budget=4000',
    '--screenshot='+resolve('.tools','pe-preview.png'),pathToFileURL(path).href+(['timeline','constraints'].includes(process.env.AVI_TEST_SCREENSHOT)?'#'+process.env.AVI_TEST_SCREENSHOT:process.env.AVI_TEST_SCREENSHOT==='reference'?'#reference':process.env.AVI_TEST_SCREENSHOT==='pending'?'#pending':process.env.AVI_TEST_SCREENSHOT==='overview'?'#overview':process.env.AVI_TEST_SCREENSHOT==='rules'?'#rules':process.env.AVI_TEST_SCREENSHOT==='contrast'?'#contrast':process.env.AVI_TEST_SCREENSHOT==='quick'?'#quick':process.env.AVI_TEST_SCREENSHOT==='settings'?'#settings':'#preview')],
    {timeout:40000,stdio:'ignore'})
  console.log('PASS Edge · PE-RM scanner, consent, A/B frames, five videos, races, stop, edit, copy and V4 isolation')
} finally {
  rmSync(dir,{recursive:true,force:true})
}
