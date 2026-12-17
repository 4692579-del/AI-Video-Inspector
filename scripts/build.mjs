import { build } from 'esbuild'
import { copyFile, cp, mkdir, rm } from 'node:fs/promises'

const outdir = 'extension/dist'
await rm(outdir, { recursive: true, force: true })
await mkdir(outdir, { recursive: true })
await build({
  entryPoints: ['worker', 'content', 'sidepanel'].map(name => 'extension/src/' + name + '.ts'),
  bundle: true,
  format: 'iife',
  target: 'edge114',
  outdir,
  logLevel: 'info',
})
for (const file of ['manifest.json', 'sidepanel.css', 'spatial.css', 'sidepanel.html']) {
  await copyFile('extension/' + file, outdir + '/' + file)
}
await cp('extension/assets', outdir + '/assets', { recursive: true })
