/**
 * Audio → timestamped text.
 *
 * Two paths, in order:
 *  1. the host's own `speechToText` registry (local SenseVoice on this machine),
 *  2. any OpenAI-compatible transcription endpoint the user configures.
 *
 * Neither is guaranteed, and neither is allowed to break a video analysis:
 * a missing recogniser yields "audio not transcribed", never a failed tool.
 */

import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { extractAudioWav } from './ffmpeg.mjs'

const DEFAULT_CHUNK_SECONDS = 30

/** Inspect the host speech registry without preparing anything. */
export function inspectSpeech(ctx) {
  const service = ctx.get('speechToText')
  if (!service || typeof service.snapshot !== 'function') return { available: false, providers: [] }
  try {
    const snapshot = service.snapshot()
    return {
      available: snapshot.providers.length > 0,
      providers: snapshot.providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        location: provider.location,
        languages: provider.languages,
        phase: provider.preparation?.phase ?? 'ready',
      })),
      selection: snapshot.selection,
    }
  } catch {
    return { available: false, providers: [] }
  }
}

/** Wait until a local recogniser reports ready, or give up politely. */
async function awaitReady(service, id, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = service.snapshot()
    const provider = snapshot.providers.find((entry) => entry.id === id)
    if (!provider) return false
    const phase = provider.preparation?.phase
    if (phase === 'ready' || phase === undefined) return true
    if (phase === 'failed' || phase === 'cancelled') return false
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

function pickProvider(snapshot, wantedLanguage) {
  const candidates = snapshot.providers || []
  if (!candidates.length) return null
  const preferred = snapshot.selection?.providerId
  const ordered = [...candidates].sort((a, b) => (a.id === preferred ? -1 : b.id === preferred ? 1 : 0))
  return ordered.find((provider) => provider.languages.includes(wantedLanguage)) || ordered.find((provider) => provider.languages.includes('auto')) || ordered[0]
}

/** Remove old chunk files so a retry never mixes lengths. */
function clearChunks(dir) {
  try {
    for (const name of readdirSync(dir)) if (name.endsWith('.wav')) rmSync(join(dir, name), { force: true })
  } catch { /* first run */ }
}

/**
 * Transcribe through the host registry.
 * @returns {Promise<{segments:Array, provider:string, note:string}>}
 */
async function transcribeWithHost(ctx, file, exe, cfg, paths, meta, signal, log) {
  const service = ctx.get('speechToText')
  const snapshot = service.snapshot()
  const language = cfg.asr.language || 'zh'
  const provider = pickProvider(snapshot, language)
  if (!provider) return { segments: [], provider: '', note: 'host speech service has no provider that supports this language' }

  const phase = provider.phase ?? 'ready'
  if (phase !== 'ready') {
    if (!cfg.asr.prepare) {
      return { segments: [], provider: provider.id, note: `local speech model "${provider.id}" is ${phase}; enable asr.prepare to download it, or configure a cloud endpoint` }
    }
    log(`preparing speech model ${provider.id} (${phase})`)
    service.prepare(provider.id, cfg.asr.downloadSource ? { downloadSource: cfg.asr.downloadSource } : undefined)
    const ready = await awaitReady(service, provider.id, cfg.asr.prepareTimeoutMs || 600_000)
    if (!ready) return { segments: [], provider: provider.id, note: `speech model "${provider.id}" did not become ready in time` }
  }

  const chunk = cfg.asr.chunkSeconds || DEFAULT_CHUNK_SECONDS
  const duration = meta.duration || 0
  const chunks = Math.ceil(duration / chunk)
  clearChunks(paths.audio)
  const segments = []
  let attempted = 0
  let extracted = 0
  let extractError = ''
  const limit = Math.min(chunks, cfg.asr.maxChunks || 240)
  for (let i = 0; i < limit; i += 1) {
    if (signal?.aborted) break
    const start = i * chunk
    const length = Math.min(chunk, duration - start)
    if (length <= 0.6) continue
    attempted += 1
    const wavPath = join(paths.audio, `chunk_${String(i).padStart(4, '0')}.wav`)
    if (!existsSync(wavPath)) {
      const extraction = await extractAudioWav(file, start, length, wavPath, exe, { signal })
      if (!extraction.ok) {
        log(`chunk ${i} extraction failed: ${extraction.error}`)
        if (!extractError) extractError = extraction.error
        continue
      }
    }
    extracted += 1
    const { readFileSync } = await import('node:fs')
    const audio = readFileSync(wavPath)
    try {
      const spec = service.resolve({ audio, language, providerId: provider.id })
      const result = await service.transcribe(spec, signal || new AbortController().signal)
      const text = String(result?.text || '').trim()
      if (text) segments.push({ start, end: start + length, text })
    } catch (error) {
      // One bad chunk should not discard the rest of the audio.
      log(`chunk ${i} failed: ${error?.message || error}`)
      segments.push({ start, end: start + length, text: '', failed: true })
    } finally {
      rmSync(wavPath, { force: true })
    }
  }
  const failed = segments.filter((item) => item.failed).length
  const spoken = segments.filter((item) => item.text)
  const chars = spoken.reduce((total, item) => total + item.text.length, 0)
  const text = spoken.map((item) => item.text).join(' ')
  const letters = (text.match(/[A-Za-z]/g) || []).length
  const han = (text.match(/[\u4e00-\u9fff]/g) || []).length
  // Two independent smells: text far too sparse for the duration (music/effects),
  // or a script that contradicts the requested language (English clip read as zh).
  // Latin scripts carry far more characters per second than Chinese, so the
  // density floor differs by language.
  const minDensity = language === 'en' ? 4 : 0.8
  const sparse = duration > 10 && chars / Math.max(1, duration) < minDensity
  const scriptMismatch = language === 'zh'
    ? letters > 12 && letters / Math.max(1, letters + han) > 0.4
    : language === 'en' ? han > 8 : false
  const lowConfidence = sparse || scriptMismatch
  return {
    segments: spoken.map((item) => ({ start: Number(item.start.toFixed(2)), end: Number(item.end.toFixed(2)), text: item.text })),
    provider: provider.id,
    lowConfidence,
    note: failed
      ? `${failed} audio chunks could not be transcribed`
      : spoken.length === 0
        ? `speech provider returned no text (extracted ${extracted}/${attempted} chunks, phase ${phase}, language ${language}${extractError ? `; audio error: ${extractError}` : ''}) — its local model may be unprepared; set asr.prepare or configure asr.baseURL`
        : scriptMismatch && language === 'zh'
          ? 'the audio looks non-Chinese (mostly Latin letters); retry with language="en" and treat these lines as unreliable'
          : lowConfidence
            ? 'low-confidence transcript (audio is probably music, effects, or a language this recogniser does not handle) — trust the frames and burned-in captions, do not quote these lines as dialogue'
            : '',
  }
}

/** Transcribe through an OpenAI-compatible endpoint (whisper-style). */
async function transcribeWithEndpoint(file, exe, cfg, paths, meta, signal, log) {
  const { baseURL, apiKey, model } = cfg.asr
  if (!baseURL || !apiKey) return { segments: [], provider: '', note: '' }
  const endpoint = `${String(baseURL).replace(/\/+$/, '')}/audio/transcriptions`
  const chunk = cfg.asr.chunkSeconds || DEFAULT_CHUNK_SECONDS
  const duration = meta.duration || 0
  const chunks = Math.min(Math.ceil(duration / chunk), cfg.asr.maxChunks || 240)
  clearChunks(paths.audio)
  const segments = []
  for (let i = 0; i < chunks; i += 1) {
    if (signal?.aborted) break
    const start = i * chunk
    const length = Math.min(chunk, duration - start)
    if (length <= 0.6) continue
    const wavPath = join(paths.audio, `chunk_${String(i).padStart(4, '0')}.wav`)
    if (!existsSync(wavPath) && !(await extractAudioWav(file, start, length, wavPath, exe, { signal }))) continue
    try {
      const { readFileSync } = await import('node:fs')
      const data = readFileSync(wavPath)
      const form = new FormData()
      form.append('file', new Blob([data], { type: 'audio/wav' }), 'chunk.wav')
      form.append('model', model || 'whisper-1')
      form.append('response_format', 'verbose_json')
      form.append('language', (cfg.asr.language || 'zh').slice(0, 2))
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}` },
        body: form,
        signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`)
      const payload = await response.json()
      if (Array.isArray(payload.segments)) {
        for (const segment of payload.segments) {
          const text = String(segment.text || '').trim()
          if (text) segments.push({ start: Number((start + Number(segment.start || 0)).toFixed(2)), end: Number((start + Number(segment.end || 0)).toFixed(2)), text })
        }
      } else if (payload.text) {
        segments.push({ start, end: start + length, text: String(payload.text).trim() })
      }
    } catch (error) {
      log(`cloud chunk ${i} failed: ${error?.message || error}`)
      return { segments, provider: 'endpoint', note: `cloud transcription stopped early: ${error?.message || error}` }
    } finally {
      rmSync(wavPath, { force: true })
    }
  }
  return { segments, provider: `endpoint:${model || 'whisper-1'}`, note: '' }
}

/**
 * Transcribe a whole video into timestamped segments.
 * Never throws for a recoverable reason: the caller reports what it got.
 */
export async function transcribeVideo(ctx, file, exe, cfg, paths, meta, signal, log = () => {}) {
  if (!meta.hasAudio) return { segments: [], provider: '', note: 'no audio track', lowConfidence: false }
  if (!cfg.asr.enabled) return { segments: [], provider: '', note: 'transcription disabled in config', lowConfidence: false }

  let hostResult = { segments: [], provider: '', note: '' }
  try {
    if (ctx.get('speechToText')) hostResult = await transcribeWithHost(ctx, file, exe, cfg, paths, meta, signal, log)
    else hostResult = { segments: [], provider: '', note: 'this host has no speech-to-text service; configure asr.baseURL/asr.apiKey for cloud transcription' }
  } catch (error) {
    hostResult = { segments: [], provider: '', note: `host speech service failed: ${error?.message || error}` }
  }
  if (hostResult.segments.length) return hostResult

  if (cfg.asr.baseURL && cfg.asr.apiKey) {
    try {
      const cloud = await transcribeWithEndpoint(file, exe, cfg, paths, meta, signal, log)
      if (cloud.segments.length) return cloud
      return { segments: [], provider: cloud.provider, note: cloud.note || hostResult.note }
    } catch (error) {
      return { segments: [], provider: '', note: `cloud transcription failed: ${error?.message || error}` }
    }
  }
  return hostResult
}
