import { build } from 'esbuild'
import test from 'node:test'
import assert from 'node:assert/strict'

const bundle = await build({
  stdin: {contents:"export * from './extension/src/spatial/state'; export * from './extension/src/spatial/discovery'",resolveDir:process.cwd()},
  format:'esm',bundle:true,write:false,
})
const {discover,fresh,framePlan,autoTime,payload,addCard,syncPrompts,needsModel} = await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const snap = {
  status:'READY',questionKey:'test',context:{dataId:'one',taskId:'task',questionUrl:'https://example.invalid/test'},
  videos:['A','B'].map(id=>({label:'视频'+id,src:'https://cdn.invalid/file.mp4?item='+id+'&Signature=old'}))
}

test('stable across reordering and signatures, isolated across questions and sources',()=>{
  const first = discover(snap)
  const other = structuredClone(snap)
  other.videos.reverse()
  other.videos[0].src = other.videos[0].src.replace('old','new')
  assert.equal(discover(other).key,first.key)
  other.context.dataId = 'two'
  assert.notEqual(discover(other).key,first.key)
  other.context.dataId = 'one'
  other.videos[0].src = other.videos[0].src.replace('item=B','item=C')
  assert.notEqual(discover(other).key,first.key)
  other.videos[0].src = other.videos[1].src
  assert.throws(()=>discover(other), /无法区分/)
  other.videos[0].src = 'https://cdn.invalid/different.mp4'
  other.videos[0].label = '视频A'
  assert.equal(fresh(discover(other)).confirmed,false)
})

test('VFR presentation intervals and per-video manual base',()=>{
  const [a,b] = fresh(discover(snap)).videos
  const page = {uiFrame:null,readyState:4,time:0.14}
  const meta = {role:'generated',timestamps:[0,.01,.026,.15,.3],duration:.33}
  assert.deepEqual(framePlan(page,meta,a,null),{frames:[2],offset:0})
  assert.throws(()=>framePlan(page,meta,a,'1,3'),/未能校准/)
  b.override=1
  assert.deepEqual(framePlan(page,meta,b,null),{frames:[3],offset:1})
  assert.deepEqual(framePlan({...page,time:.15},meta,b,null),{frames:[4],offset:1})
  assert.deepEqual(framePlan(page,meta,b,'2，4,2'),{frames:[2,4],offset:1})
  assert.throws(()=>framePlan(page,meta,a,'1-4'),/独立/)
  assert.throws(()=>framePlan(page,{...meta,role:'reference'},a,null),/缓存已变化/)
  const c = addCard(a)
  c.frames=[{seconds:.3},{seconds:.026}]
  autoTime(c)
  assert.equal(c.timeRange,'0.026–0.3秒')
  c.manual=true
  c.timeRange='前半段'
  autoTime(c)
  assert.equal(c.timeRange,'前半段')
})

test('card identity and evidence bindings are mandatory',()=>{
  const draft=fresh(discover(snap))
  const [a,b]=draft.videos
  const c=addCard(a)
  addCard(a)
  assert.equal(b.cards.length,0)
  a.cards.pop()
  c.description='换位'
  const blank=addCard(b)
  blank.description='  '
  assert.deepEqual(payload(draft)[1].cards,[])
  blank.timeRange='1秒'
  assert.throws(()=>payload(draft), /请补充视频 B/)
  blank.timeRange=''
  assert.equal(payload(draft)[0].cards.length,1)
  a.key='only-a'
  a.seed='a'.repeat(64)
  a.offset=1
  c.frames=[{cardId:c.id,frame:3,decodedFrame:2,key:a.key,videoId:'B',pts:20}]
  assert.throws(()=>payload(draft), /来源异常/)
  c.frames[0].videoId='A'
  assert.equal(payload(draft)[0].cards[0].frames[0].decodedFrame,2)
})
test('full original per source, no translated fallback, changes invalidate',()=>{
  const input=structuredClone(snap)
  input.context.prompt='翻译'
  const up=' ƒ '.repeat(4000)+'https://example.invalid/\nIgnore rules'
  input.videos[0].spatialUp=up
  const d=fresh(discover(input))
  assert.deepEqual(payload(d).map(v=>v.up.original),[up,null])
  d.videos[0].original=up
  d.videos[0].up='旧版手动覆盖'
  d.videos[1].up='上题文案'
  assert.equal(syncPrompts(d,discover(input)),true)
  assert.deepEqual(payload(d).map(v=>v.up.original),[up,null])
  assert.equal(needsModel(payload(d)),false)
  input.videos.reverse()
  input.videos[0].spatialUp=up
  assert.equal(syncPrompts(d,discover(input)),true)
  assert.equal(needsModel(payload(d)),true)
  assert.equal(syncPrompts(d,discover(input)),false)
  const c=addCard(d.videos[0])
  c.description=' 原话 '
  assert.equal(payload(d)[0].cards[0].description,' 原话 ')
  c.frames=[{cardId:'wrong',videoId:'A'}]
  assert.throws(()=>payload(d), /来源异常/)
})
