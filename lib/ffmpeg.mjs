/**
 * Thin, dependency-free ffmpeg layer.
 *
 * Everything here answers one question: how do we turn a video file into the
 * three things a text+image model can actually reason about — a handful of
 * frames, a shot list, and an audio energy curve. We deliberately do not
 * require ffprobe: only `ffmpeg` is mandatory, and its `-i` banner carries the
 * same stream facts. That keeps install friction at "one binary".
 */

import { spawn } from 'node:child_process'
import { existsSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const IS_WIN = process.platform === 'win32'
const FFMPEG_NAME = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg'

/** DSH home, used for cache and for the `bin/` directory users already keep tools in. */
export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/**
 * Locate an ffmpeg binary: explicit config, explicit env, DSH's own bin dir, then PATH.
 * @param {string|undefined} configured path from plugin config
 * @returns {string} a path or the bare command name (PATH lookup)
 */
export function locateFfmpeg(configured) {
  const candidates = []
  if (configured) candidates.push(configured)
  if (process.env.DSH_FFMPEG) candidates.push(process.env.DSH_FFMPEG)
  candidates.push(join(dshHome(), 'bin', FFMPEG_NAME), join(dshHome(), 'bin', 'ffmpeg'))
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    } catch {
      // unreadable candidate: keep looking
    }
  }
  return 'ffmpeg'
}

/** Human-readable remedy shown when no ffmpeg can be spawned. */
export const FFMPEG_MISSING_HINT =
  'ffmpeg was not found. Install it (winget install Gyan.FFmpeg / brew install ffmpeg / apt install ffmpeg), '
  + 'or drop a build at <DSH_HOME>/bin/ffmpeg, or set ffmpegPath in this plugin\'s config.'

/**
 * Spawn a process and collect text output with hard caps.
 * @param {string} exe
 * @param {string[]} args
 * @param {{signal?: AbortSignal, timeoutMs?: number, maxBytes?: number}} [options]
 * @returns {Promise<{code:number|null, stdout:string, stderr:string, bytes:number}>}
 */
export function run(exe, args, options = {}) {
  const { signal, timeoutMs = 120_000, maxBytes = 8 * 1024 * 1024 } = options
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    const out = []
    const err = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
        if (!settled) {
          settled = true
          reject(new Error(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`))
        }
      }, timeoutMs)
      : null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length
      if (outBytes <= maxBytes) out.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length
      if (errBytes <= maxBytes) err.push(chunk)
    })
    child.on('error', (error) => {
      if (error && error.code === 'ENOENT') {
        finish(new Error(FFMPEG_MISSING_HINT))
        return
      }
      if (error && (error.code === 'EBUSY' || error.code === 'EACCES' || error.code === 'EPERM')) {
        finish(new Error(`cannot execute ${exe}: the file is locked or not executable (still downloading, quarantined by security software, or not executable)`))
        return
      }
      finish(error)
    })
    child.on('close', (code) => {
      finish(null, {
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        bytes: outBytes,
      })
    })
    if (signal) {
      const onAbort = () => {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
        finish(new Error('aborted'))
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/** Seconds as `m:ss.d` for model-facing timestamps. */
export function stamp(seconds) {
  const s = Math.max(0, Number(seconds) || 0)
  const m = Math.floor(s / 60)
  const rest = s - m * 60
  return `${m}:${rest.toFixed(1).padStart(4, '0')}`
}

/**
 * Parse the `ffmpeg -i` banner into the facts we need.
 * @param {string} file absolute media path
 * @param {string} exe
 * @param {AbortSignal} [signal]
 */
export async function probe(file, exe, signal) {
  // ffmpeg exits 1 when only asked for its banner; that is the success path here.
  const { stderr } = await run(exe, ['-hide_banner', '-nostdin', '-i', file], { signal, timeoutMs: 30_000 })
  const durationMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr)
  const duration = durationMatch
    ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
    : 0
  const videoLine = /Stream #\d+:\d+[^\n]*?: Video: ([a-zA-Z0-9_]+)[^\n]*/.exec(stderr)?.[0] ?? ''
  const sizeMatch = /,\s*(\d{2,5})x(\d{2,5})/.exec(videoLine)
  const fpsMatch = /,\s*([\d.]+)\s*fps/.exec(videoLine) ?? /,\s*([\d.]+)\s*tbr/.exec(videoLine)
  const audioLine = /Stream #\d+:\d+[^\n]*?: Audio: ([a-zA-Z0-9_]+)[^\n]*/.exec(stderr)?.[0] ?? ''
  const bitrateMatch = /bitrate:\s*(\d+)\s*kb\/s/.exec(stderr)
  let bytes = 0
  try { bytes = statSync(file).size } catch { bytes = 0 }
  return {
    duration: Number.isFinite(duration) ? duration : 0,
    width: sizeMatch ? Number(sizeMatch[1]) : 0,
    height: sizeMatch ? Number(sizeMatch[2]) : 0,
    fps: fpsMatch ? Number(fpsMatch[1]) : 0,
    videoCodec: videoLine.split('Video: ')[1]?.split(' ')[0] ?? '',
    audioCodec: audioLine.split('Audio: ')[1]?.split(' ')[0] ?? '',
    hasAudio: audioLine !== '',
    bitrateKbps: bitrateMatch ? Number(bitrateMatch[1]) : 0,
    bytes,
  }
}

/** Fit a source size inside a long-edge budget without upscaling. */
function fit(width, height, longEdge) {
  const w = Number(width) || 0
  const h = Number(height) || 0
  if (!w || !h) return null
  const scale = Math.min(1, longEdge / Math.max(w, h))
  return {
    width: Math.max(2, Math.round((w * scale) / 2) * 2),
    height: Math.max(2, Math.round((h * scale) / 2) * 2),
  }
}

/**
 * Extract one frame at a timestamp. `-ss` before `-i` keeps this a fast seek,
 * which is what makes 20 frames of a two-hour file cheap.
 */
export async function extractFrame(file, time, outPath, exe, options = {}) {
  const { signal, longEdge = 960, width = 0, height = 0 } = options
  const size = fit(width, height, longEdge)
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error',
    '-ss', Number(time).toFixed(3), '-i', file, '-frames:v', '1']
  if (size) args.push('-vf', `scale=${size.width}:${size.height}`)
  else args.push('-vf', `scale=-2:${longEdge}`)
  args.push('-q:v', '3', '-y', outPath)
  await run(exe, args, { signal, timeoutMs: 45_000 })
  return existsSync(outPath)
}

/**
 * Detect shot changes by decoding a tiny RGB proxy and diffing frames.
 *
 * Why not ffmpeg's `scene`/`scdet` filter: both score luma histograms only, so
 * a cut between two equally bright shots (colour swap, same-lighting locations)
 * scores near zero. Sampling at 64x36 lets us compare all three channels for a
 * fraction of a full decode, and the same pass yields a motion curve we reuse
 * in the teardown.
 *
 * @returns {Promise<{cuts:Array<{time:number,score:number}>, motion:number[]}>}
 */
export async function detectCuts(file, exe, options = {}) {
  const {
    signal, threshold = 0.12, scanFps = 5, maxSeconds = 3600, duration = 0, width = 64, height = 36,
  } = options
  const frameBytes = width * height * 3
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error',
    '-t', String(Math.min(duration || maxSeconds, maxSeconds)), '-i', file, '-an',
    '-vf', `fps=${scanFps},scale=${width}:${height}`,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
  return await new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    const cuts = []
    const motion = []
    let carry = Buffer.alloc(0)
    let previous = null
    let index = 0
    const evaluate = (frame) => {
      if (previous) {
        let sum = 0
        for (let i = 0; i < frameBytes; i += 1) sum += Math.abs(frame[i] - previous[i])
        const score = sum / frameBytes / 255
        motion.push(Number(score.toFixed(4)))
        if (score >= threshold) {
          const time = index / scanFps
          const last = cuts[cuts.length - 1]
          if (!last || time - last.time >= 0.3) cuts.push({ time: Number(time.toFixed(3)), score: Number(score.toFixed(3)) })
        }
      }
      previous = frame
      index += 1
    }
    child.stdout.on('data', (chunk) => {
      let buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk
      let offset = 0
      while (buffer.length - offset >= frameBytes) {
        evaluate(buffer.subarray(offset, offset + frameBytes))
        offset += frameBytes
      }
      carry = buffer.subarray(offset)
    })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
    }, 300_000)
    if (signal) {
      const onAbort = () => { try { child.kill('SIGKILL') } catch { /* gone */ } }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', () => {
      clearTimeout(timer)
      // A cut near the very start is the first frame, not an edit.
      resolve({ cuts: cuts.filter((cut) => cut.time > 0.15), motion })
    })
  })
}

/**
 * Stream mono 8 kHz PCM and fold it into a coarse loudness curve.
 *
 * This is how the teardown can say "the cut lands on the beat" without any
 * audio model: beats and cuts are both just onsets in time.
 * @returns {Promise<{curve:number[], windowSec:number, peak:number, silenceRatio:number, beats:number[]}>}
 */
export async function audioEnergy(file, exe, options = {}) {
  const { signal, maxSeconds = 3600, windowSec = 0.25, sampleRate = 8000 } = options
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error',
    '-t', String(maxSeconds), '-i', file, '-vn', '-ac', '1', '-ar', String(sampleRate),
    '-f', 's16le', '-']
  return await new Promise((resolve, reject) => {
    const samplesPerWindow = Math.max(1, Math.round(sampleRate * windowSec))
    let child
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    const curve = []
    let carry = Buffer.alloc(0)
    let sumSquares = 0
    let count = 0
    const flush = () => {
      if (count === 0) return
      curve.push(Math.min(1, Math.sqrt(sumSquares / count)))
      sumSquares = 0
      count = 0
    }
    child.stdout.on('data', (chunk) => {
      let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk
      const usable = buf.length - (buf.length % 2)
      for (let i = 0; i + 1 < usable; i += 2) {
        const value = buf.readInt16LE(i) / 32768
        sumSquares += value * value
        count += 1
        if (count >= samplesPerWindow) flush()
      }
      carry = buf.subarray(usable)
    })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
    }, 240_000)
    if (signal) {
      const onAbort = () => { try { child.kill('SIGKILL') } catch { /* gone */ } }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', () => {
      clearTimeout(timer)
      flush()
      const peak = curve.reduce((a, b) => Math.max(a, b), 0)
      const floor = peak * 0.06
      const silent = curve.filter((v) => v < floor).length
      const beats = detectBeats(curve, windowSec)
      resolve({
        curve: curve.map((v) => Number(v.toFixed(3))),
        windowSec,
        peak: Number(peak.toFixed(3)),
        silenceRatio: curve.length ? Number((silent / curve.length).toFixed(2)) : 0,
        beats,
      })
    })
  })
}

/** Onset detection over an RMS curve: rising local maxima, with a minimum gap. */
function detectBeats(curve, windowSec) {
  if (curve.length < 8) return []
  const mean = curve.reduce((a, b) => a + b, 0) / curve.length
  const threshold = Math.max(mean * 1.35, 0.02)
  const beats = []
  let last = -1
  for (let i = 2; i < curve.length - 1; i += 1) {
    const value = curve[i]
    if (value < threshold) continue
    if (!(value >= curve[i - 1] && value >= curve[i + 1])) continue
    if (value < curve[i - 2] * 1.15) continue
    const time = i * windowSec
    if (time - last < 0.16) continue
    beats.push(Number(time.toFixed(2)))
    last = time
  }
  return beats
}

/**
 * Mean colour of one frame, decoded at 1x1.
 *
 * Fades and black cards are common at the head and tail of a video, and a
 * pure-black frame is a wasted evidence slot. This is the cheap check that
 * lets a caller replace it with a neighbour.
 */
export async function readAverageColor(file, time, exe, options = {}) {
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error',
    '-ss', Number(time).toFixed(3), '-i', file, '-frames:v', '1',
    '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
  return await new Promise((resolve) => {
    let child
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      resolve(null)
      return
    }
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
    }, 15_000)
    if (options.signal) {
      const onAbort = () => { try { child.kill('SIGKILL') } catch { /* gone */ } }
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.on('data', (chunk) => { buffer = Buffer.concat([buffer, chunk]) })
    child.on('error', () => { clearTimeout(timer); resolve(null) })
    child.on('close', () => {
      clearTimeout(timer)
      if (buffer.length < 3) {
        resolve(null)
        return
      }
      const r = buffer[0] / 255
      const g = buffer[1] / 255
      const b = buffer[2] / 255
      resolve({ r, g, b, luma: Number((0.2126 * r + 0.7152 * g + 0.0722 * b).toFixed(3)) })
    })
  })
}

/** Write a 16 kHz mono WAV slice, the shape the host speech service accepts. */
export async function extractAudioWav(file, start, duration, outPath, exe, options = {}) {
  // `-fflags +bitexact` drops the LIST/INFO chunk ffmpeg would otherwise put at
  // byte 36. sherpa-onnx's WAV reader expects `data` there and silently returns
  // an empty transcript when it finds `LIST` instead.
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error',
    '-ss', Number(start).toFixed(3), '-t', Number(duration).toFixed(3), '-i', file,
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-fflags', '+bitexact', '-map_metadata', '-1',
    '-y', outPath]
  const { code, stderr } = await run(exe, args, { signal: options.signal, timeoutMs: 90_000 })
  const ok = existsSync(outPath)
  return { ok, code, error: ok ? '' : (stderr.trim().split('\n').pop() || `ffmpeg exit ${code}`).slice(0, 240) }
}

/**
 * Download any media URL or HLS playlist to a local file.
 * Streaming copy keeps this O(1) memory and works for `m3u8`.
 */
export async function downloadMedia(url, outPath, exe, options = {}) {
  const { signal, maxSeconds = 1800 } = options
  const common = ['-hide_banner', '-nostdin', '-loglevel', 'error',
    '-user_agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    '-i', url, '-c', 'copy']
  // ADTS audio needs conversion when the source is HLS; plain files reject it.
  const attempts = [
    [...common, '-bsf:a', 'aac_adtstoasc', '-y', outPath],
    [...common, '-y', outPath],
  ]
  let lastError = ''
  for (const args of attempts) {
    try { rmSync(outPath, { force: true }) } catch { /* nothing to clear */ }
    const { stderr } = await run(exe, args, { signal, timeoutMs: maxSeconds * 1000, maxBytes: 2 * 1024 * 1024 })
    try {
      if (statSync(outPath).size > 0) return outPath
    } catch { /* not written */ }
    lastError = stderr.trim().slice(-300)
  }
  throw new Error(`could not download media: ${lastError || 'ffmpeg produced no file'}`)
}
