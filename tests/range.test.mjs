import test from 'node:test'
import assert from 'node:assert/strict'
import { probe } from '../extension/src/range.ts'

const data = Buffer.alloc(1024)
data.writeUInt32BE(24)
data.write('ftypisom', 4)
data.write('isommp42', 16)
const headers = { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-1023/4000', 'Content-Length': '1024' }

for (const [name, status, body, extra, expected] of [
  ['MP4', 206, data, {}, 1024],
  ['Range ignored', 200, data, {}, 0],
  ['Forbidden', 403, null, {}, 0],
  ['Wrong start', 206, data, { 'Content-Range': 'bytes 1-1024/4000' }, 0],
  ['Wrong length', 206, data, { 'Content-Length': '1025' }, 0],
  ['Truncated', 206, data.subarray(0, 16), {}, 16],
  ['Invalid header', 206, Buffer.alloc(1024), {}, 1024],
  ['HTML', 206, data, { 'Content-Type': 'text/html' }, 1024],
  ['Network failure', 0, null, {}, 0]
]) {
  test(name, async t => {
    const request = t.mock.method(globalThis, 'fetch', async (_, init) => {
      assert.equal(init.headers.Range, 'bytes=0-1023')
      assert.equal(init.credentials, 'omit')
      if (!status) throw new TypeError('network')
      return new Response(body, { status, headers: { ...headers, ...extra } })
    })
    const result = await probe('https://example.invalid/test')
    assert.equal(request.mock.callCount(), 1)
    assert.equal(result.status, status || undefined)
    assert.equal(result.bytes, expected)
    assert.equal(!result.error, name === 'MP4')
    if (name === 'MP4') assert.equal(result.mp4, true)
  })
}
