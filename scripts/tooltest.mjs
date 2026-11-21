/**
 * Tool-level smoke test with a stub host.
 *
 * Exercises registration and the real execute path (ffmpeg, indexing, frame
 * extraction) without needing a live DSH, so shape mistakes surface here
 * instead of in a chat turn.
 *
 *   node scripts/tooltest.mjs [path-to-video]
 */

import { mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { locateFfmpeg, run } from '../lib/ffmpeg.mjs'

const dir = join(tmpdir(), 'dsh-video-tooltest')
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir, { recursive: true })
const file = join(dir, 'cuts.mp4')
const exe = locateFfmpeg()
await run(exe, [
  '-hide_banner', '-nostdin', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=2',
  '-f', 'lavfi', '-i', 'color=c=green:s=320x180:d=2',
  '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=2',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
  '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
  '-map', '[v]', '-map', '3:a', '-shortest', '-pix_fmt', 'yuv420p', '-y', file,
], { timeoutMs: 60_000 })
if (!statSync(file, { throwIfNoEntry: false })) throw new Error('fixture failed')

const registered = new Map()
const fakeAttachments = {
  async saveImage({ data, mediaType, name }) {
    return {
      attachmentId: `sha256:${'a'.repeat(64)}`,
      mediaType,
      bytes: data.length,
      width: 320,
      height: 180,
      name,
    }
  },
}
const fakeCtx = {
  tools: { register: (definition) => { registered.set(definition.name, definition); return () => {} } },
  inject: (names, callback) => {
    if (!names.includes('attachments')) return
    // A real injected context inherits every service; the stub mirrors that.
    callback({ ...fakeCtx, attachments: fakeAttachments })
  },
  get: (name) => (name === 'llm'
    ? { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) }
    : undefined),
}

const { apply } = await import('../index.js')
apply(fakeCtx, { cacheDir: join(dir, 'cache'), asr: { enabled: false } })

console.log('registered tools:', [...registered.keys()].join(', '))

const exec = {
  signal: new AbortController().signal,
  agent: { session: { requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash' } }) } },
}

const open = registered.get('video_open')
if (!open) throw new Error('video_open not registered')
const value = await open.execute({ source: file, frames: 4 }, exec)
const blocks = value.blocks
const images = blocks.filter((block) => block.type === 'image')
const texts = blocks.filter((block) => block.type === 'text')
console.log('open -> blocks:', blocks.length, 'images:', images.length, 'text chars:', texts.reduce((n, b) => n + b.text.length, 0))
console.log('--- header ---')
console.log(texts[0].text.slice(0, 600))
if (images.length !== 4) throw new Error(`expected 4 image blocks, got ${images.length}`)
if (images[0].attachment.mediaType !== 'image/jpeg') throw new Error('bad attachment ref')

const digest = registered.get('video_digest')
const id = /videoId: ([0-9a-f]{12})/.exec(texts[0].text)?.[1]
if (!id) throw new Error('no videoId in header')
const digestResult = await digest.execute({ video: id }, exec)
console.log('digest -> images:', digestResult.blocks.filter((b) => b.type === 'image').length,
  'text blocks:', digestResult.blocks.filter((b) => b.type === 'text').length)

const teardown = registered.get('video_teardown')
const teardownResult = await teardown.execute({ video: id }, exec)
console.log('teardown -> images:', teardownResult.blocks.filter((b) => b.type === 'image').length)
const last = teardownResult.blocks[teardownResult.blocks.length - 1]
console.log('--- brief tail ---')
console.log(last.text.slice(0, 300))

const watch = registered.get('video_watch')
const watchResult = await watch.execute({ video: id, start: 0, end: 2, question: 'what colour is the first shot?' }, exec)
console.log('watch -> images:', watchResult.blocks.filter((b) => b.type === 'image').length)

console.log('\nOK — tools execute end to end')
