import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const edge = process.env.AVI_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const dir = mkdtempSync(resolve('.tools', 'pe-ui-'))
const dist = resolve('extension/dist')
const href = name => pathToFileURL(resolve(dist, name)).href

function harness() {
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
  const storage = JSON.parse(sessionStorage.getItem('pe-reload') || 'null') ||
    { avi_api_consent_v1: {confirmed:true}, avi_audio_check_enabled_v1:false }
  const calls = []
  const requests = []
  let resolveAI, resolveFrame
  const page = document.createElement('div')
  let snapshot
  window.confirm = () => true
  let copied
  Object.defineProperty(navigator, 'clipboard', {value:{writeText: async text => {copied = text}}})
  window.chrome = {
    windows:{getCurrent: async () => ({id:1})},
    storage:{local:{get:async k=>({[k]:structuredClone(storage[k])}),set:async data=>Object.assign(storage,structuredClone(data))}},
    runtime:{id:'test', getManifest:()=>({version:'1.1.0'}),onMessage:{addListener:fn=>listeners.push(fn)},
      sendMessage:async msg=>msg.type === 'avi/scan-page' ? structuredClone(snapshot) : null}
  }
  // Real content scanner running on single-player wrappers observed on the platform.
  function question(id, players) {
    page.innerHTML = '<button>dataId: ' + id + '</button><div>' + players.map(name => {
      const label = name === 'ref' ? '参考视频' : name === '?' ? '未知' : '视频'+name
      return '<div><span>'+label+'</span><div class="dt-video-container">显示模式：自适应 '+
        (name==='B'?'00.167 / 04.000 帧索引 6 / 120 30 fps':'00.250 / 05.000 帧索引 6 / 120 24 fps')+
        '<div class="dt-video-wrapper"><video preload="none" src="https://media.invalid/v.mp4?clip='+name+'"></video></div></div></div>'
    }).join('') + '</div>'
    listeners[0]({type:'avi/scan-page'},{id:'test'},s=>snapshot=s)
    listeners.slice(1).forEach(fn=>fn({type:'avi/tab-changed'},{id:'test'}))
  }

  const reply = obj => new Response(JSON.stringify(obj))
  window.fetch = async (url, opt) => {
    if (url.startsWith('https://media.invalid/')) {
      const data = new Uint8Array(1024)
      data.set([0,0,0,24,...new TextEncoder().encode('ftypisom')])
      return new Response(data, {status:200})
    }
    const path = new URL(url).pathname
    calls.push(path)
    const req = JSON.parse(opt.body)
    if (path === '/config/get') {
      const model = {id:'mock',url:'https://demo.invalid/v1',thinkingLevels:['low','high'],thinkingLevel:'low'}
      return reply({activeModel:'mock', models:{mock:model, second:{...model,id:'second'}}, timeout:60,maxRetries:1})
    }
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
      const label = '场景布局 / 道具连续性'
      const result = {videos:req.videos.map(v=>({id:v.id,labels:v.cards.length?[label]:['无'],
        items:v.cards.map(c=>({id:c.id,status:'纳入评价',observation:c.description,label,description:'杯子跳位',reason:'连续动作'}))})),
        gsb:'相当',margin:0,reason:'程度接近'}
      if (req.authorized) await new Promise(r=>resolveAI=r)
      return reply({requestId:req.requestId,result,modelLabel:'mock',attempts:req.authorized?1:0,costYuan:0,elapsedSeconds:0,
        usage:{total_tokens:0,cached_tokens:0}})
    }
    return reply({})
  }
  window.addEventListener('DOMContentLoaded', async ()=>{
    try {
      page.hidden = true
      document.body.style.width = location.hash === '#preview' ? '370px' : '320px'
      document.body.append(page)
      question('example-1',['ref','A','B'])
      await tick()
      if (sessionStorage.getItem('pe-reload')) {
        assert(!q('#spatialView').hidden && q('.pe-card textarea').value==='A 的杯子跳位','reload cards')
        assert(q('.pe-entry').innerText.includes('待确认') && q('.pe-thumbs img').alt.includes('A'),'reload report and evidence')
        assert(q('[aria-label="空间模型"]').value==='second' && !q('#peFooter input').checked,'reload preferences')
        assert(q('#peMain').scrollWidth<=q('#peMain').clientWidth,'narrow panel overflow')
        document.title='PE_PASS'
        return
      }
      type('.desc-textarea','V4 独立记录')
      click('#spatialProject')
      await tick()
      const tab = n=>qa('.pe-tabs button')[n].click()
      const checked = ()=>click('#peMain .pe-check input')
      const generate = ()=>click('#peFooter button')
      const tabs = () => qa('.pe-tabs button').map(b=>b.textContent.slice(3,4)).join('')
      assert(tabs()==='AB','reference or title')
      generate()
      await tick()
      assert(!requests.length && q('#peFooter button').disabled,'unchecked')
      type('[aria-label="空间模型"]','second','change')
      click('.pe-solid')
      type('.pe-card textarea','A 的杯子跳位')
      type('.pe-card input','6, 8')
      button('提取')
      await tick()
      checked()
      tab(1)
      click('.pe-solid')
      type('.pe-card textarea','B 的杯子跳位')
      button('+ 当前帧')
      await tick()
      resolveFrame()
      await tick()
      assert(qa('.pe-thumbs img').length===1 && q('.pe-thumbs img').alt.includes('B'),'late frame crossed videos')
      click('.pe-thumbs img')
      await tick()
      assert(q('dialog').open,'preview')
      button('关闭')
      checked()
      question('example-1',['B','ref','A'])
      await tick()
      tab(0)
      assert(qa('.pe-thumbs img').length===2 && q('.pe-card textarea').value.startsWith('A'),'reorder')
      click('.pe-thumbs div:last-child button:last-child')
      type('.pe-card input:last-of-type[aria-label^="问题时间"]','约1秒')
      click('.pe-card button')
      assert(!q('.pe-card textarea'),'collapse')
      click('.pe-card button')
      generate()
      await tick()
      assert(!requests.length, 'V4 consent leaked')
      click('#peFooter input')
      generate()
      await tick()
      const [a,b] = requests[0].videos
      assert(a.key!==b.key && a.offset===0 && b.offset===1 && b.cards[0].frames[0].decodedFrame===5,'frame ownership')
      assert(a.cards[0].timeRange==='约1秒' && a.cards[0].frames.length===1 && !JSON.stringify(requests).includes('thumb'),'selected only')
      assert(requests[0].policy.model==='second' && !calls.includes('/config/save'),'model isolation')
      question('example-2',['A','B','C','D','E'])
      await tick()
      resolveAI()
      await tick()
      assert(tabs()==='ABCDE' && !q('.pe-results') && !q('.pe-card'),'late result')
      question('example-1',['ref','A','B'])
      await tick()
      assert(q('.pe-results') && !q('#peFooter input').checked,'restored')
      type('[aria-label="GSB"]','A好','change')
      assert(q('[aria-label="Margin"]').value==='1','margin')
      type('[aria-label="修订分类"]','待确认','change')
      assert(!q('[aria-label="GSB"]'),'pending score')
      click('.pe-entry button')
      await tick()
      assert(copied.includes('待确认'),'copy')
      click('#qualityProject')
      await tick()
      assert(q('.desc-textarea').value==='V4 独立记录','V4 draft overwritten')
      click('#spatialProject')
      await tick()
      assert(q('.pe-entry').innerText.includes('待确认'),'manual edits')
      const checkpoint = JSON.stringify(storage)
      if (location.hash==='#preview') return
      click('#peFooter input')
      generate()
      await tick()
      generate()
      resolveAI()
      await tick()
      assert(calls.includes('/spatial/stop') && !calls.includes('/ai/stop') && !q('[aria-label="GSB"]'),'stop')
      generate()
      await tick()
      button('清空本题')
      resolveAI()
      await tick()
      assert(!q('.pe-card') && !q('.pe-results'),'clear race')
      checked()
      tab(1)
      checked()
      generate()
      await tick()
      assert(q('[aria-label="Margin"]').value==='0' && !requests.at(-1).authorized,'local tie')
      question('example-3',['A','?','C'])
      await tick()
      assert(!tabs() && qa('#peMain input').length===3,'ambiguous')
      type('#peMain .pe-row:nth-of-type(2) input','参考')
      button('确认对应关系')
      assert(tabs()==='AC','manual confirmation')
      assert(!calls.some(p=>/^\/(audio|video-quality|ai)\//.test(p)), 'V4 detection leaked')
      assert(Object.keys(storage).some(k=>k.startsWith('avi_draft:')) && Object.keys(storage).some(k=>k.startsWith('avi_pe_rm:v1:')), 'namespace')
      assert(storage.avi_audio_check_enabled_v1===false,'V4 preference')
      sessionStorage.setItem('pe-reload',checkpoint)
      location.reload()
    } catch (e) { document.title='FAIL '+e.message+' '+e.stack }
  })
}

try {
  const html = readFileSync(resolve(dist,'sidepanel.html'),'utf8').replace('<head>',
    `<head><base href="${href('sidepanel.html')}"><script>(${harness.toString()})()</script><script defer src="content.js"></script>`)
  const path = resolve(dir,'panel.html')
  writeFileSync(path,html)
  const output = execFileSync(edge,['--headless=new','--no-first-run','--disable-background-networking',
    '--user-data-dir='+resolve(dir,'edge'),'--window-size=340,870','--virtual-time-budget=6500','--dump-dom',pathToFileURL(path).href],
    {timeout:40000,encoding:'utf8',stdio:['ignore','pipe','ignore']})
  assert.equal(output.match(/<title>(.*?)<\/title>/s)?.[1],'PE_PASS')
  if (process.env.AVI_TEST_SCREENSHOT) execFileSync(edge, ['--headless=new','--no-first-run','--disable-background-networking',
    '--user-data-dir='+resolve(dir,'preview'),'--window-size=370,920','--force-device-scale-factor=1','--virtual-time-budget=4000',
    '--screenshot='+resolve('.tools','pe-preview.png'),pathToFileURL(path).href+'#preview'],
    {timeout:40000,stdio:'ignore'})
  console.log('PASS Edge · PE-RM scanner, consent, A/B frames, five videos, races, stop, edit, copy and V4 isolation')
} finally {
  rmSync(dir,{recursive:true,force:true})
}
