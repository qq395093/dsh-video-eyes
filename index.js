/**
 * dsh-video — let the agent actually watch a video.
 *
 * DSH models take text and images, not video. So "watching" is a pipeline:
 * resolve the source, index it once (shots + frames + transcript + loudness),
 * then hand the model a compact, timestamped evidence pack as image blocks.
 *
 * The tools stay dumb about meaning and precise about evidence; the model does
 * the understanding. @module dsh-video
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  audioEnergy, detectCuts, dshHome, extractFrame, locateFfmpeg, probe, readAverageColor, stamp,
} from './lib/ffmpeg.mjs'
import { firstUrl, isUrl, locateYtdlp, resolveSource } from './lib/source.mjs'
import { buildShots, digestBrief, planTimes, renderMeta, renderMotion, renderShots, renderSound, renderTranscript, renderVelocity, shotStats, teardownBrief, watchBrief } from './lib/evidence.mjs'
import { ensurePaths, framePath, frameReady, indexId, indexPaths, loadIndex, saveIndex } from './lib/store.mjs'
import { transcribeVideo } from './lib/asr.mjs'
import { captureScript, createCaptureStore, finalizeCapture } from './lib/capture.mjs'

export const name = 'dsh-video-eyes'
export const inject = ['tools']

/** Everything the plugin accepts, with defaults a normal user never changes. */
const DEFAULTS = {
  ffmpegPath: '',
  ytdlpPath: '',
  cacheDir: '',
  /** Download ceiling for platform videos; frames are scaled separately. */
  maxHeight: 1080,
  /** Long edge of one evidence frame. Above ~960 costs vision tokens without adding legibility. */
  frameLongEdge: 960,
  /** Scene-change threshold on the 64x36 RGB proxy; ~0.10-0.16 works for most edits. */
  cutThreshold: 0.12,
  /** Proxy sample rate for cut detection and the motion curve. */
  scanFps: 5,
  /** Cap the scene scan so a two-hour file still answers in reasonable time. */
  maxScanSeconds: 3600,
  framesOpen: 8,
  framesWatch: 6,
  framesDigest: 16,
  framesTeardown: 14,
  /** Hard cap per tool result: more than this in one message dilutes attention. */
  maxFramesPerResult: 16,
  /** A JPEG below this size is treated as a possible fade/black card and checked. */
  blankFrameBytes: 12_000,
  /** Mean luma under which a frame counts as blank. */
  blankLuma: 0.07,
  transcriptChars: 12_000,
  /** "edge" / "chrome" lets yt-dlp use the browser's session; a cookies.txt wins when both are set. */
  cookiesFromBrowser: '',
  /** Netscape-format cookies.txt exported from a logged-in browser. */
  cookiesFile: '',
  /** Ceiling for one browser-capture upload. */
  captureMaxBytes: 512 * 1024 * 1024,
  asr: {
    enabled: true,
    /** `auto` lets SenseVoice pick the language; forcing `zh` turns English clips into noise. */
    language: 'auto',
    /** Downloading a ~1GB local model inside a tool call must be opt-in. */
    prepare: false,
    prepareTimeoutMs: 600_000,
    downloadSource: '',
    chunkSeconds: 30,
    maxChunks: 240,
    baseURL: '',
    apiKey: '',
    model: 'whisper-1',
  },
}

function resolveConfig(raw) {
  const merged = { ...DEFAULTS, ...(raw || {}) }
  merged.asr = { ...DEFAULTS.asr, ...((raw && raw.asr) || {}) }
  merged.cacheDir = merged.cacheDir || join(dshHome(), 'cache', 'dsh-video')
  return merged
}

function log(...args) {
  try { console.log('[dsh-video]', ...args) } catch { /* logging must never break a tool */ }
}

/** Run `items` through `fn` with bounded concurrency. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/** Refuse early when the active route cannot see images at all. */
async function assertImageRoute(ctx, exec) {
  const llm = ctx.get('llm')
  const routed = exec.agent?.session?.requestHeader?.()?.config
  const provider = routed?.provider ?? exec.agent?.options?.provider
  const model = routed?.model ?? exec.agent?.options?.model
  if (!llm || !provider || !model) {
    throw new Error('cannot resolve the active model route; video watching needs a model that accepts images')
  }
  const info = await llm.resolveModelInfo(provider, model, exec.signal)
  if (!info.inputModalities?.includes('image')) {
    throw new Error(`model "${model}" does not declare image input; switch to an image-capable model to watch videos`)
  }
}

/** Collapse a 5 Hz motion curve to one value per second so the index stays small. */
function downsample(values, scanFps) {
  const perSecond = Math.max(1, Math.round(scanFps || 5))
  const out = []
  for (let i = 0; i < values.length; i += perSecond) {
    const slice = values.slice(i, i + perSecond)
    if (!slice.length) continue
    out.push(Number((slice.reduce((a, b) => a + b, 0) / slice.length).toFixed(3)))
  }
  return out
}

/** Resolve the session's working directory so relative paths mean what the user means. */
function sessionBaseDir(ctx, exec) {
  try {
    const service = ctx.get('workingDirectory')
    const session = exec.agent?.session
    if (service && session) return service.get(session) || process.cwd()
  } catch { /* fall through */ }
  return process.cwd()
}

/** Resolve one request parameter into an indexed video, building the index on first use. */
async function openVideo(ctx, cfg, source, exec) {
  const exe = locateFfmpeg(cfg.ffmpegPath)
  const resolved = await resolveSource(source, cfg, exec.signal, sessionBaseDir(ctx, exec))
  const stat = statSync(resolved.path)
  const id = indexId(resolved.path, stat.size, stat.mtimeMs)
  const paths = ensurePaths(indexPaths(cfg.cacheDir, id))
  const cached = loadIndex(paths)
  if (cached) return { index: cached, paths, resolved, exe, fresh: false }

  const meta = await probe(resolved.path, exe, exec.signal)
  if (!meta.duration || meta.duration < 0.2) throw new Error('this file has no readable video stream')
  const { cuts, motion } = await detectCuts(resolved.path, exe, {
    signal: exec.signal,
    threshold: cfg.cutThreshold,
    scanFps: cfg.scanFps,
    maxSeconds: cfg.maxScanSeconds,
    duration: meta.duration,
  })
  const shots = buildShots(cuts, meta.duration)
  const stats = shotStats(shots, meta.duration)
  const energy = meta.hasAudio
    ? await audioEnergy(resolved.path, exe, { signal: exec.signal, maxSeconds: Math.min(meta.duration, cfg.maxScanSeconds) }).catch(() => null)
    : null
  // Keep one value per second: the curve is for a future waveform UI, not for
  // per-frame analysis, and the raw 4 Hz curve would bloat every later read.
  const energyIndex = energy
    ? { ...energy, curve: downsample(energy.curve, 1 / energy.windowSec) }
    : null
  const asr = await transcribeVideo(ctx, resolved.path, exe, cfg, paths, meta, exec.signal, log)
  const index = {
    id,
    createdAt: Date.now(),
    file: resolved.path,
    source: { kind: resolved.kind, pageUrl: resolved.pageUrl, info: resolved.info || {} },
    meta,
    shots,
    stats,
    motion: downsample(motion, cfg.scanFps),
    energy: energyIndex,
    transcript: asr.segments,
    transcriptNote: asr.note || '',
    transcriptLowConfidence: Boolean(asr.lowConfidence),
    asrProvider: asr.provider || '',
  }
  saveIndex(paths, index)
  log(`indexed ${id} (${meta.duration.toFixed(1)}s, ${shots.length} shots, ${asr.segments.length} transcript segments)`)
  return { index, paths, resolved, exe, fresh: true }
}

/** Load an index by id, or index a fresh source. */
async function loadVideo(ctx, cfg, video, exec) {
  const value = String(video || '').trim()
  if (!value) throw new Error('video is required')
  if (/^[0-9a-f]{12}$/i.test(value)) {
    const paths = indexPaths(cfg.cacheDir, value)
    const index = loadIndex(paths)
    if (!index) throw new Error(`unknown videoId "${value}" (the cache may have been cleared); pass the path or URL again`)
    return { index, paths, exe: locateFfmpeg(cfg.ffmpegPath), resolved: { path: index.file, kind: index.source?.kind, pageUrl: index.source?.pageUrl, info: index.source?.info }, fresh: false }
  }
  return await openVideo(ctx, cfg, value, exec)
}

/** Make sure frames exist on disk, then commit them as durable attachments. */
async function framesAsBlocks(attachments, ctx, cfg, paths, index, times, exec, caption) {
  const exe = locateFfmpeg(cfg.ffmpegPath)
  const usable = times.slice(0, cfg.maxFramesPerResult)
  const built = await mapLimit(usable, 3, async (requested) => {
    // A fade or black card is a wasted slot: if the extracted frame looks blank,
    // step forward and take the first neighbour that is actually visible.
    const candidates = [requested, requested + 0.8, requested + 1.6]
      .filter((time) => time <= index.meta.duration - 0.05)
    let chosen = null
    for (const time of candidates) {
      const file = framePath(paths, time)
      if (!frameReady(file)) {
        const ok = await extractFrame(index.file, time, file, exe, {
          signal: exec.signal,
          longEdge: cfg.frameLongEdge,
          width: index.meta.width,
          height: index.meta.height,
        })
        if (!ok) continue
      }
      const small = statSync(file).size < cfg.blankFrameBytes
      const luma = small ? (await readAverageColor(index.file, time, exe, { signal: exec.signal }))?.luma : 1
      if (luma === null || luma === undefined || luma >= cfg.blankLuma) {
        chosen = { time, file }
        break
      }
      if (!chosen) chosen = { time, file }
    }
    if (!chosen) return null
    const data = readFileSync(chosen.file)
    const ref = await attachments.saveImage({ data, mediaType: 'image/jpeg', name: `t${chosen.time.toFixed(1)}s.jpg` })
    return { time: chosen.time, ref }
  })
  const blocks = []
  for (const item of built) {
    if (!item) continue
    blocks.push({ type: 'text', text: `${caption} t=${stamp(item.time)} (${item.time.toFixed(1)}s)` })
    blocks.push({
      type: 'image',
      attachment: {
        attachmentId: item.ref.attachmentId,
        mediaType: item.ref.mediaType,
        bytes: item.ref.bytes,
        width: item.ref.width,
        height: item.ref.height,
        ...(item.ref.name ? { name: item.ref.name } : {}),
      },
    })
  }
  return blocks
}

/** The text half of a tool result. */
function header(index, resolved, cfg) {
  const lines = [`videoId: ${index.id}`, `file: ${index.file}`, renderMeta(index.meta, resolved)]
  lines.push('', 'shot stats: ' + [
    `${index.stats.count} shots`,
    `avg ${index.stats.asl}s`,
    `${index.stats.cutsPerMinute} cuts/min`,
    `pace: ${index.stats.pace}`,
    index.stats.acceleration ? `second half / first half = ${index.stats.acceleration}` : '',
  ].filter(Boolean).join(', '))
  const velocity = renderVelocity(index.stats)
  if (velocity) lines.push(velocity)
  const motionLine = renderMotion(index.motion)
  if (motionLine) lines.push(motionLine)
  if (index.energy) lines.push(renderSound(index.energy, index.shots))
  const ifMissing = (index.transcript || []).length
  if (ifMissing) {
    const warn = index.transcriptLowConfidence ? ' ⚠ LOW CONFIDENCE — audio is probably music/effects/foreign; do not quote these lines as dialogue' : ''
    lines.push(`transcript: ${ifMissing} lines from ${index.asrProvider || 'speech service'}${warn}`)
  } else {
    const reason = index.transcriptNote
      || (index.meta.hasAudio ? 'audio present but no speech recognised' : 'no audio track')
    lines.push(`transcript: none (${reason}) — rely on visuals and burned-in captions`)
  }
  return lines.join('\n')
}

/** Register the video tools on a context that has an attachment store. */
function registerTools(ctx, tools, attachments, cfg, capture) {

  tools.register({
    name: 'video_capture',
    description: 'Fallback for pages that refuse to be downloaded (Douyin plays MSE and signs every request). '
      + 'Call it without a token to get a token plus a JS snippet; run that snippet in the open page so the page records itself. '
      + 'Then call it again with the token to collect the recording, and pass the returned path to video_open.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        token: { type: 'string', description: 'Collect mode: the token returned by the first call.' },
        rate: { type: 'number', description: 'Playback rate while recording (default 1). Above 1 records faster but pitch-shifts audio, so transcription degrades.' },
        maxSeconds: { type: 'number', description: 'Cap on how much of the video to record (default 300).' },
        timeoutSec: { type: 'number', description: 'Collect mode: how long to wait for the upload (default 180, max 300).' },
      },
    },
    output: { schema: { type: 'object' }, render: (_args, value) => value.blocks },
    execute: async (args) => {
      if (args.token) {
        const session = await capture.wait(args.token, (Number(args.timeoutSec) || 180) * 1000)
        const result = await finalizeCapture(session, cfg)
        return {
          blocks: [{
            type: 'text',
            text: `recording ready\npath: ${result.path}\nbytes: ${result.bytes}\n`
              + 'Duration and rhythm reflect the recording rate, not real time. Pass this path to video_open.',
          }],
        }
      }
      const webServer = ctx.get('webServer')
      if (!webServer || typeof webServer.getOrigin !== 'function') {
        throw new Error('browser capture needs the local web server, which this composition does not provide')
      }
      const session = capture.start({ rate: args.rate, maxSeconds: args.maxSeconds })
      const endpoint = `${webServer.getOrigin()}/api/dsh-video/capture?token=${session.token}`
      const js = captureScript(endpoint, { rate: args.rate, maxSeconds: args.maxSeconds })
      const text = [
        'Browser capture prepared.',
        `token: ${session.token}`,
        '',
        '1. Open the page in the shared browser and let the video start.',
        '2. Run this JS there:',
        '',
        '```js',
        js,
        '```',
        '',
        '3. Call video_capture again with this token; it waits for the upload and returns a local path.',
        `4. Pass that path to video_open.`,
        '',
        'Caveats: recording runs in real time; rate > 1 finishes sooner but pitch-shifts the audio;',
        'the page must be able to play the video at all (login/region gates apply).',
      ].join('\n')
      return { blocks: [{ type: 'text', text }] }
    },
  })

  tools.register({
    name: 'video_asr',
    description: 'Speech-recognition utilities: "status" lists the host recognisers and whether their model is ready, '
      + '"prepare" starts downloading a local model, "transcribe" (re)runs transcription for an already-indexed video and saves it into the index.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'prepare', 'transcribe'] },
        video: { type: 'string', description: 'transcribe: videoId or path/URL.' },
        provider: { type: 'string', description: 'prepare: recogniser id (default: the selected one).' },
        language: { type: 'string', description: 'transcribe: force a language ("zh", "en", "ja", "ko", "yue", "auto"). Use "en" for English clips instead of forcing "zh".' },
      },
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: String(value.text || '') }] },
    execute: async (args, exec) => {
      const speech = ctx.get('speechToText')
      if (!speech) throw new Error('this host has no speech-to-text service')
      const snapshot = speech.snapshot()

      if (args.action === 'status') {
        const lines = [`selected: ${snapshot.selection?.providerId || '-'} / ${snapshot.selection?.language || '-'}`]
        if (!snapshot.providers.length) lines.push('no recogniser is registered')
        for (const provider of snapshot.providers) {
          lines.push(`- ${provider.id} (${provider.location}): ${provider.preparation?.phase ?? 'ready'}`
            + ` [${(provider.languages || []).join(',')}]`)
        }
        return { text: lines.join('\n') }
      }

      if (args.action === 'prepare') {
        const id = args.provider || snapshot.selection?.providerId || snapshot.providers[0]?.id
        const provider = snapshot.providers.find((entry) => entry.id === id)
        if (!provider) throw new Error(`unknown speech provider "${id}"`)
        if ((provider.preparation?.phase ?? 'ready') === 'ready') return { text: `${id} is already ready` }
        speech.prepare(id, cfg.asr.downloadSource ? { downloadSource: cfg.asr.downloadSource } : undefined)
        return {
          text: `preparation started for ${id} (was ${provider.preparation?.phase ?? 'ready'}).\n`
            + 'The download can take a while; call video_asr with action=status to watch it.',
        }
      }

      // transcribe
      const opened = await loadVideo(ctx, cfg, args.video, exec)
      const exe = locateFfmpeg(cfg.ffmpegPath)
      const effective = args.language ? { ...cfg, asr: { ...cfg.asr, language: args.language } } : cfg
      const result = await transcribeVideo(ctx, opened.index.file, exe, effective, opened.paths, opened.index.meta, exec.signal, log)
      if (!result.segments.length) {
        throw new Error(`no speech recognised: ${result.note || 'the recogniser returned no text'}`)
      }
      opened.index.transcript = result.segments
      opened.index.transcriptNote = result.note || ''
      opened.index.transcriptLowConfidence = Boolean(result.lowConfidence)
      opened.index.asrProvider = result.provider || ''
      saveIndex(opened.paths, opened.index)
      const preview = result.segments.slice(0, 12).map((line) => `[${stamp(line.start)}] ${line.text}`).join('\n')
      const warning = result.lowConfidence ? `\n\n⚠ ${result.note || 'low-confidence transcript; trust the frames instead'}` : ''
      return { text: `${result.segments.length} lines written to ${opened.index.id} (${result.provider})${warning}\n\n${preview}\n…` }
    },
  })

  tools.register({
    name: 'video_open',
    description: 'Open a video and index it: local path, direct media URL, or a platform link (Douyin/Bilibili/YouTube/…). '
      + 'Returns metadata, the shot list, audio facts and the first keyframes. Do this once per video, then use the returned videoId.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['source'],
      properties: {
        source: { type: 'string', description: 'Local path, http(s) media URL, or a page/share URL. A share text containing a URL also works.' },
        frames: { type: 'number', description: 'How many keyframes to attach (default 8, max 16).' },
      },
    },
    output: { schema: { type: 'object' }, render: (_args, value) => value.blocks },
    execute: async (args, exec) => {
      await assertImageRoute(ctx, exec)
      const source = isUrl(args.source) ? args.source : firstUrl(args.source) || args.source
      const opened = await openVideo(ctx, cfg, source, exec)
      const count = Math.min(Number(args.frames) || cfg.framesOpen, cfg.maxFramesPerResult)
      const times = planTimes({ duration: opened.index.meta.duration, shots: opened.index.shots, count, mode: 'open' })
      const blocks = [{ type: 'text', text: header(opened.index, opened.resolved, cfg) }]
      if (opened.index.shots.length) {
        blocks.push({ type: 'text', text: 'shot list:\n' + renderShots(opened.index.shots, 80) })
      }
      const head = renderTranscript(opened.index.transcript, { maxChars: Math.min(3000, cfg.transcriptChars) })
      if (head) blocks.push({ type: 'text', text: 'speech (first part):\n' + head })
      blocks.push({ type: 'text', text: `keyframes below (${times.length}). Use video_watch with a start/end range to look closer, video_digest for a summary, video_teardown for how it was made.` })
      blocks.push(...await framesAsBlocks(attachments, ctx, cfg, opened.paths, opened.index, times, exec, 'frame'))
      return { blocks }
    },
  })

  tools.register({
    name: 'video_watch',
    description: 'Look at a specific part of an already-opened video: returns keyframes in the range plus the spoken lines there. '
      + 'Use it to answer a question, check a detail, or resolve something the summary guessed at.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['video'],
      properties: {
        video: { type: 'string', description: 'videoId from video_open, or a path/URL to open it first.' },
        question: { type: 'string', description: 'What you are trying to see or confirm.' },
        start: { type: 'number', description: 'Range start in seconds (default 0).' },
        end: { type: 'number', description: 'Range end in seconds (default: end of video).' },
        frames: { type: 'number', description: 'How many frames (default 6, max 16).' },
      },
    },
    output: { schema: { type: 'object' }, render: (_args, value) => value.blocks },
    execute: async (args, exec) => {
      await assertImageRoute(ctx, exec)
      const opened = await loadVideo(ctx, cfg, args.video, exec)
      const duration = opened.index.meta.duration
      const start = Math.max(0, Number(args.start) || 0)
      const end = Math.min(duration, args.end === undefined ? duration : Number(args.end))
      if (!(end > start)) throw new Error(`empty range ${start}-${end}s`)
      const count = Math.min(Number(args.frames) || cfg.framesWatch, cfg.maxFramesPerResult)
      const times = planTimes({ duration, shots: opened.index.shots, count, start, end, mode: 'range' })
      if (!times.length) throw new Error(`range ${start.toFixed(1)}-${end.toFixed(1)}s is too short to sample; widen it`)
      const blocks = [{ type: 'text', text: `videoId: ${opened.index.id}\nrange: ${stamp(start)}–${stamp(end)}\n` + (args.question ? `question: ${args.question}` : '') }]
      const speech = renderTranscript(opened.index.transcript, { from: start, to: end, maxChars: 4000 })
      if (speech) blocks.push({ type: 'text', text: 'spoken lines in range:\n' + speech })
      const shots = opened.index.shots.filter((shot) => shot.end >= start && shot.start <= end)
      if (shots.length) blocks.push({ type: 'text', text: 'shots in range:\n' + renderShots(shots, 40) })
      blocks.push(...await framesAsBlocks(attachments, ctx, cfg, opened.paths, opened.index, times, exec, 'frame'))
      blocks.push({ type: 'text', text: watchBrief(args.question) })
      return { blocks }
    },
  })

  tools.register({
    name: 'video_digest',
    description: 'Watch the whole video and produce a content digest: what happens, what it says, what it is for. '
      + 'Returns the full evidence pack (frames across the video, shot list, transcript) plus a writing brief.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['video'],
      properties: {
        video: { type: 'string', description: 'videoId from video_open, or a path/URL.' },
        focus: { type: 'string', description: 'Optional emphasis, e.g. "the argument" or "the punchline".' },
        frames: { type: 'number', description: 'How many frames (default 16, max 16).' },
      },
    },
    output: { schema: { type: 'object' }, render: (_args, value) => value.blocks },
    execute: async (args, exec) => {
      await assertImageRoute(ctx, exec)
      const opened = await loadVideo(ctx, cfg, args.video, exec)
      const count = Math.min(Number(args.frames) || cfg.framesDigest, cfg.maxFramesPerResult)
      const times = planTimes({ duration: opened.index.meta.duration, shots: opened.index.shots, count, mode: 'open' })
      const blocks = [{ type: 'text', text: header(opened.index, opened.resolved, cfg) }]
      const transcript = renderTranscript(opened.index.transcript, { maxChars: cfg.transcriptChars })
      if (transcript) blocks.push({ type: 'text', text: (opened.index.transcriptLowConfidence ? '⚠ transcript is low confidence (music/effects/foreign audio); do not quote it as dialogue.\n' : '') + 'full transcript with timestamps:\n' + transcript })
      blocks.push({ type: 'text', text: 'shot list:\n' + renderShots(opened.index.shots, 80) })
      blocks.push(...await framesAsBlocks(attachments, ctx, cfg, opened.paths, opened.index, times, exec, 'frame'))
      blocks.push({ type: 'text', text: digestBrief() + (args.focus ? `\nFocus requested by the user: ${args.focus}` : '') })
      return { blocks }
    },
  })

  tools.register({
    name: 'video_teardown',
    description: 'Reverse-engineer how a video was made: hook, structure, shot table, editing rhythm, caption system, sound design, '
      + 'asset sources and a reproducible recipe. Returns craft-focused evidence and a writing brief.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['video'],
      properties: {
        video: { type: 'string', description: 'videoId from video_open, or a path/URL.' },
      },
    },
    output: { schema: { type: 'object' }, render: (_args, value) => value.blocks },
    execute: async (args, exec) => {
      await assertImageRoute(ctx, exec)
      const opened = await loadVideo(ctx, cfg, args.video, exec)
      const index = opened.index
      const times = planTimes({
        duration: index.meta.duration,
        shots: index.shots,
        count: Math.min(cfg.framesTeardown, cfg.maxFramesPerResult),
        mode: 'teardown',
      })
      const blocks = [{ type: 'text', text: header(index, opened.resolved, cfg) }]
      blocks.push({ type: 'text', text: 'shot list (edit rhythm evidence):\n' + renderShots(index.shots, 120) })
      blocks.push({
        type: 'text',
        text: [
          'rhythm numbers:',
          `- shots: ${index.stats.count}, average shot length ${index.stats.asl}s, ${index.stats.cutsPerMinute} cuts/min`,
          `- longest ${index.stats.longest}s, shortest ${index.stats.shortest}s, pace ${index.stats.pace}`,
          index.stats.acceleration ? `- second half / first half shot length = ${index.stats.acceleration} (below 1 means it speeds up)` : '',
          renderVelocity(index.stats),
          renderMotion(index.motion),
          renderSound(index.energy, index.shots),
        ].filter(Boolean).join('\n'),
      })
      const transcript = renderTranscript(index.transcript, { maxChars: Math.min(8000, cfg.transcriptChars) })
      if (transcript) blocks.push({ type: 'text', text: (index.transcriptLowConfidence ? '⚠ transcript is low confidence (music/effects/foreign audio); treat it as noise, not dialogue.\n' : '') + 'transcript (for hook line, narration style, pacing):\n' + transcript })
      blocks.push(...await framesAsBlocks(attachments, ctx, cfg, opened.paths, index, times, exec, 'frame'))
      blocks.push({ type: 'text', text: teardownBrief() })
      return { blocks }
    },
  })
}

/**
 * Plugin entry.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config] row config
 */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  mkdirSync(cfg.cacheDir, { recursive: true })
  const ffmpeg = locateFfmpeg(cfg.ffmpegPath)
  const ytdlp = locateYtdlp(cfg.ytdlpPath)
  const capture = createCaptureStore(cfg)
  log(`ready: ffmpeg=${ffmpeg} ytdlp=${ytdlp || 'missing'}`)

  // Loopback receiver for browser recordings. The page posts a WebM body;
  // nothing is read from the user's session or credentials.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: '/api/dsh-video/capture',
      handler: (req, res) => {
        let url
        try {
          url = new URL(req.url || '/', 'http://127.0.0.1')
        } catch {
          res.writeHead(400)
          res.end()
          return
        }
        capture.handle(req, res, url)
      },
    }))
    log('capture route ready at /api/dsh-video/capture')
  })

  // Images can only be committed when an attachment store is mounted, exactly
  // like the built-in read_image tool.
  ctx.inject(['attachments'], (attachmentsCtx) => {
    registerTools(attachmentsCtx, ctx.tools, attachmentsCtx.attachments, cfg, capture)
  })
}

