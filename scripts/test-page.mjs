import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'

const media = new Map(['a', 'b'].map(id => [
  '/' + id + '.webm', readFileSync(new URL('../tests/fixtures/' + id + '.webm', import.meta.url))
]))
const a = '<video controls muted preload="auto" crossorigin="anonymous" src="/a.webm"></video>'
// The second origin deliberately omits CORS response headers.
const b = '<video controls muted autoplay loop src="http://127.0.0.1:4176/b.webm?dummy=PRIVATE_TEST#fragment"></video>'
const pending = '<video controls preload="none" src="/a.webm"></video>'
const pair = '<section><h2>生成视频</h2>' + b + '</section><section><h2>参考视频</h2>' + a + '</section>'
const cases = {
  pair: ['双视频', pair],
  none: ['无视频', '<p>这里没有播放器。</p>'],
  single: ['单视频', a.replace('<video', '<video aria-label="参考视频"')],
  pending: ['未加载', pending],
  missing: ['缺失数据', '<video controls></video>'],
  unknown: ['无角色', '<section><h2>预览</h2>' + a + b + '</section>'],
  many: ['多视频', pair + pending + '<video controls></video>'],
  conflict: ['标签冲突', '<figure><figcaption>参考视频</figcaption>' + a.replace('<video', '<video title="生成视频"') + '</figure>'],
  frames: ['框架', '<iframe src="/single"></iframe><iframe sandbox srcdoc="<video></video>"></iframe><div><template shadowrootmode="open">' + a + '</template></div>']
}
const nav = Object.entries(cases).map(([path, [label]]) => '<a href="/' + path + '">' + label + '</a>').join('')

function serve(req, res) {
  const path = req.url.split('?')[0]
  const file = media.get(path)
  if (file) {
    res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': file.length, 'Cache-Control': 'no-store' })
    return res.end(file)
  }
  const key = path === '/' ? 'pair' : path.slice(1)
  if (req.socket.localPort !== 4175 || !Object.hasOwn(cases, key)) {
    res.writeHead(404)
    return res.end()
  }
  const [title, html] = cases[key]
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; media-src 'self' http://127.0.0.1:4176; frame-src 'self'"
  })
  res.end(`<!doctype html><meta charset="utf-8"><title>AVI Test · ${title}</title>
    <style>body{font:16px/1.6 system-ui;color:#173047;background:#f3f7fa;margin:5%}
    a{color:#007469;margin-right:18px}main{display:flex;gap:20px;flex-wrap:wrap}
    section,figure{background:white;padding:20px;border-radius:16px;margin:0}
    video{display:block;width:min(38vw,480px);background:#172d43;border-radius:8px}
    h2{margin:0 0 12px;font-size:18px}</style>
    <nav>${nav}</nav><h1>AVI 本地验收 · ${title}</h1>
    <p>点击 Edge 扩展中的「扫描当前页面」。重新扫描可查看新的播放时间。</p><main>${html}</main>`)
}

for (const port of [4175, 4176]) {
  createServer(serve).listen(port, '127.0.0.1', () => console.log('Listening on loopback', port))
}

