// Run with Node 24+ at project root. Verifies 30fps MP4 transfer, cache hit, and discrete frame extraction.
import { build } from 'esbuild'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, mkdirSync, readdirSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import assert from 'node:assert/strict'

mkdirSync('.tools', { recursive: true })
execFileSync('.tools/ffmpeg.exe', [
  '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
  'testsrc2=size=1280x720:rate=30', '-t', '6', '-c:v', 'libx264', '-threads', '4',
  '-preset', 'veryfast', '-crf', '27', '-movflags', '+faststart', '.tools/long.mp4',
])
const source = readFileSync('.tools/long.mp4')
const hash = createHash('sha256').update(source).digest('hex')
const built = await build({ entryPoints: ['extension/src/transfer.ts'], format: 'esm', bundle: true, write: false })
const { syncVideoToBackend, extractFramesApi } = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64')
)

const server = spawn('python', ['-B', '-u', '-c', [
  'import sys; sys.path.insert(0,"backend"); import server as s',
  's.CACHE=s.ROOT/".tools"/"long-cache"; s.HOST="127.0.0.1:4178"',
  'http=s.ThreadingHTTPServer(("127.0.0.1",4178),s.Handler)',
  'print("ready"); http.serve_forever()',
].join('\n')], { stdio: ['ignore', 'pipe', 'inherit'] })

const src = 'https://media.invalid/' + randomUUID() + '.mp4'
let ranges = 0
const send = globalThis.fetch
globalThis.fetch = async (url, options) => {
  if (url === src) {
    const [, start, end] = options.headers.Range.match(/^bytes=(\d+)-(\d+)$/).map(Number)
    ranges++
    return new Response(source.subarray(start, end + 1), {
      status: 206,
      headers: {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + source.length,
        ETag: '"' + hash + '"',
      },
    })
  }
  assert.ok(url.startsWith('http://127.0.0.1:4177/'))
  options.headers = { ...options.headers, Origin: 'chrome-extension://fpigbeaalffdomfgmccbfkcjjnkpniac' }
  return send(url.replace(':4177/', ':4178/'), options)
}

try {
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve)
    server.once('exit', () => reject(Error('test service exited')))
    server.once('error', reject)
  })
  let lastMeta
  for (const cached of [false, true]) {
    ranges = 0
    lastMeta = await syncVideoToBackend(src, '生成视频')
    assert.equal(lastMeta.totalFrames, 180)
    assert.equal(lastMeta.cached, cached)
    assert.equal(ranges, cached ? 1 : 1 + Math.ceil((source.length - 1024) / 1048576))
  }
  const extracted = await extractFramesApi(lastMeta.role, lastMeta.key, [48, 72, 105], 0)
  assert.deepEqual(extracted.frames.map(f => f.frame), [48, 72, 105])
  assert.deepEqual(extracted.frames.map(f => f.seconds), [1.6, 2.4, 3.5])
  const filesOnDisk = readdirSync(`.tools/long-cache/${lastMeta.role}/${lastMeta.key}/extracted`)
    .filter(n => n.endsWith('.png'))
    .sort()
  assert.deepEqual(filesOnDisk, ['105.png', '48.png', '72.png'])
  console.log('PASS 30fps sync, cache hit, and exact discrete frames [48, 72, 105] @ [1.6s, 2.4s, 3.5s]')
} finally {
  server.kill()
}
