/**
 * From measurements to evidence.
 *
 * The tools never decide what a video means; they hand the model a compact,
 * timestamped evidence pack and a precise brief. That split is deliberate:
 * judgement stays in the model, grounding stays in the measurements.
 */

import { stamp } from './ffmpeg.mjs'

/** Minimum shot length worth reporting; shorter gaps are transition noise. */
const MIN_SHOT = 0.25

/**
 * Turn change points into shots.
 * A video with no detected cut is one continuous shot, not an error.
 */
export function buildShots(cuts, duration) {
  const total = Math.max(0, Number(duration) || 0)
  if (!total) return []
  const points = [0]
  for (const cut of cuts || []) {
    const time = Number(cut.time ?? cut)
    if (!Number.isFinite(time) || time <= 0.15 || time >= total - 0.15) continue
    if (time - points[points.length - 1] < MIN_SHOT) continue
    points.push(time)
  }
  points.push(total)
  const shots = []
  for (let i = 0; i < points.length - 1; i += 1) {
    const start = points[i]
    const end = points[i + 1]
    const dur = end - start
    if (dur < MIN_SHOT) continue
    shots.push({ index: shots.length + 1, start: Number(start.toFixed(2)), end: Number(end.toFixed(2)), dur: Number(dur.toFixed(2)) })
  }
  return shots
}

/** Cut rhythm facts: the numbers a teardown needs to talk about pacing. */
export function shotStats(shots, duration) {
  const total = Math.max(0.1, Number(duration) || 0)
  if (!shots.length) {
    return { count: 0, asl: total, cutsPerMinute: 0, longest: total, shortest: total, pace: 'single-take', velocity: [] }
  }
  const durs = shots.map((shot) => shot.dur)
  const asl = durs.reduce((a, b) => a + b, 0) / durs.length
  const half = Math.floor(shots.length / 2) || 1
  const firstHalf = shots.slice(0, half).reduce((a, s) => a + s.dur, 0) / half
  const secondHalf = shots.slice(half).reduce((a, s) => a + s.dur, 0) / Math.max(1, shots.length - half)
  const buckets = new Map()
  for (const shot of shots) {
    const bucket = Math.floor(shot.start / 10)
    buckets.set(bucket, (buckets.get(bucket) || 0) + 1)
  }
  const maxBucket = Math.floor(total / 10)
  const velocity = []
  for (let i = 0; i <= maxBucket; i += 1) velocity.push(buckets.get(i) || 0)
  const pace = asl < 1.2 ? 'very fast' : asl < 2.5 ? 'fast' : asl < 5 ? 'medium' : 'slow'
  return {
    count: shots.length,
    asl: Number(asl.toFixed(2)),
    cutsPerMinute: Number((((shots.length - 1) / total) * 60).toFixed(1)),
    longest: Number(Math.max(...durs).toFixed(2)),
    shortest: Number(Math.min(...durs).toFixed(2)),
    pace,
    acceleration: Number((secondHalf / Math.max(0.1, firstHalf)).toFixed(2)),
    velocity,
  }
}

/**
 * Candidate frame times inside a range.
 *
 * Three probes per shot (a quarter, half, three quarters in) plus a one-second
 * grid. Picking from candidates instead of snapping one centre per shot is what
 * keeps repeated calls from collapsing onto the same frame.
 */
function candidates(shots, from, to) {
  const out = []
  for (const shot of shots || []) {
    if (shot.end <= from || shot.start >= to) continue
    for (const fraction of [0.25, 0.5, 0.75]) {
      const time = shot.start + shot.dur * fraction
      if (time > from + 0.05 && time < to - 0.05) out.push(Number(time.toFixed(2)))
    }
  }
  // Adaptive grid: a 200 ms range still needs a candidate, a long range does not.
  const step = Math.max(0.1, Math.min(1, (to - from) / 4))
  for (let time = from + step / 2; time < to; time += step) out.push(Number(time.toFixed(2)))
  out.sort((a, b) => a - b)
  const unique = []
  for (const time of out) {
    if (!unique.length || time - unique[unique.length - 1] >= 0.15) unique.push(time)
  }
  return unique
}

/** Take `count` entries spread evenly across a sorted list. */
function pickEven(list, count) {
  if (count <= 0) return []
  if (list.length <= count) return list.slice()
  if (count === 1) return [list[Math.floor(list.length / 2)]]
  const picked = []
  for (let i = 0; i < count; i += 1) {
    picked.push(list[Math.round((i * (list.length - 1)) / (count - 1))])
  }
  return [...new Set(picked)]
}

/** Pick the frames one request should carry. */
export function planTimes({ duration, shots, count = 8, start, end, mode = 'open' }) {
  const total = Number(duration) || 0
  if (mode === 'hook') {
    const limit = Math.min(total, 3.2)
    const n = Math.max(4, Math.min(count, 8))
    const times = []
    for (let i = 0; i < n; i += 1) times.push(Number(((limit * i) / (n - 1 || 1)).toFixed(2)))
    return [...new Set(times)]
  }
  const from = Math.max(0, mode === 'range' || start !== undefined ? Number(start) || 0 : 0)
  const to = Math.min(total, end === undefined ? total : Number(end))
  if (!(to > from)) return []
  const list = candidates(shots, from, to)
  if (mode === 'teardown') {
    const hook = planTimes({ duration: total, shots, count: 5, mode: 'hook' })
    const body = pickEven(list, Math.max(6, count - 9))
    const tail = pickEven(list.filter((time) => time > total * 0.25), 4)
    return [...new Set([...hook, ...body, ...tail])].sort((a, b) => a - b).slice(0, count)
  }
  return pickEven(list, count)
}

/** Median inter-beat interval expressed as BPM, for the sound section. */
export function estimateBpm(beats) {
  if (!beats || beats.length < 4) return 0
  const gaps = []
  for (let i = 1; i < beats.length; i += 1) gaps.push(beats[i] - beats[i - 1])
  gaps.sort((a, b) => a - b)
  const median = gaps[Math.floor(gaps.length / 2)]
  if (!median || median <= 0) return 0
  let bpm = 60 / median
  while (bpm > 180) bpm /= 2
  while (bpm < 60) bpm *= 2
  return Math.round(bpm)
}

/** Share of cuts that land within 150 ms of a detected beat. */
export function beatAlignment(beats, shots) {
  if (!beats.length || shots.length < 2) return { ratio: 0, matched: 0, cuts: shots.length }
  let matched = 0
  for (const shot of shots.slice(1)) {
    const hit = beats.some((beat) => Math.abs(beat - shot.start) <= 0.15)
    if (hit) matched += 1
  }
  return { ratio: Number((matched / Math.max(1, shots.length - 1)).toFixed(2)), matched, cuts: shots.length - 1 }
}

function aspectLabel(width, height) {
  if (!width || !height) return 'unknown'
  const ratio = width / height
  if (Math.abs(ratio - 9 / 16) < 0.04) return `${width}x${height} vertical 9:16 (phone/short-video)`
  if (Math.abs(ratio - 16 / 9) < 0.04) return `${width}x${height} horizontal 16:9`
  if (Math.abs(ratio - 1) < 0.04) return `${width}x${height} square 1:1`
  return `${width}x${height} (${ratio.toFixed(2)}:1)`
}

/** How much the picture moves: separates talking-head from action/edit-heavy footage. */
export function motionStats(motion) {
  if (!motion || !motion.length) return null
  const mean = motion.reduce((a, b) => a + b, 0) / motion.length
  const still = motion.filter((v) => v < 0.012).length
  const peak = Math.max(...motion)
  return {
    mean: Number(mean.toFixed(3)),
    stillRatio: Number((still / motion.length).toFixed(2)),
    peak: Number(peak.toFixed(3)),
  }
}

/** One-line motion summary, or '' when the index predates motion capture. */
export function renderMotion(motion) {
  const stats = motionStats(motion)
  if (!stats) return ''
  return `image motion: mean ${stats.mean}, peak ${stats.peak}, ${(stats.stillRatio * 100).toFixed(0)}% of seconds nearly static`
}

/** One-line header the model reads before the frames. */
export function renderMeta(meta, source) {
  const lines = []
  lines.push(`duration: ${stamp(meta.duration)} (${(meta.duration || 0).toFixed(1)}s)`)
  lines.push(`frame: ${aspectLabel(meta.width, meta.height)}${meta.fps ? `, ${meta.fps} fps` : ''}`)
  if (meta.bitrateKbps) lines.push(`bitrate: ${meta.bitrateKbps} kb/s`)
  lines.push(`audio track: ${meta.hasAudio ? `yes (${meta.audioCodec || 'unknown'})` : 'none'}`)
  if (source?.info?.title) lines.push(`title: ${source.info.title}`)
  if (source?.info?.uploader) lines.push(`author: ${source.info.uploader}`)
  if (source?.pageUrl) lines.push(`source: ${source.pageUrl}`)
  if (source?.info?.description) lines.push(`caption/description: ${source.info.description.replace(/\s+/g, ' ').slice(0, 700)}`)
  if (source?.info?.viewCount !== undefined) lines.push(`stats: ${source.info.viewCount} views, ${source.info.likeCount ?? '?'} likes, ${source.info.commentCount ?? '?'} comments`)
  return lines.join('\n')
}

/** Compact shot table, with optional per-shot note slots for the model to fill. */
export function renderShots(shots, limit = 60) {
  if (!shots.length) return 'shots: no cut detected (single continuous take)'
  const shown = shots.slice(0, limit)
  const lines = shown.map((shot) => `#${String(shot.index).padStart(2, '0')} ${stamp(shot.start)}–${stamp(shot.end)}  ${shot.dur.toFixed(2)}s`)
  if (shots.length > limit) lines.push(`… ${shots.length - limit} more shots omitted`)
  return lines.join('\n')
}

/** Transcript window as timestamped lines. */
export function renderTranscript(transcript, options = {}) {
  const { from = 0, to = Infinity, maxChars = 12_000 } = options
  if (!transcript || !transcript.length) return ''
  const lines = []
  let chars = 0
  for (const item of transcript) {
    if (item.end < from || item.start > to) continue
    const text = String(item.text || '').trim()
    if (!text) continue
    const line = `[${stamp(item.start)}] ${text}`
    chars += line.length
    if (chars > maxChars) {
      lines.push('… transcript truncated; ask for a narrower range')
      break
    }
    lines.push(line)
  }
  return lines.join('\n')
}

/** Sound section: energy, pace, beat match. */
export function renderSound(energy, shots) {
  if (!energy) return 'sound: audio track was not analysed'
  const bpm = estimateBpm(energy.beats)
  const align = beatAlignment(energy.beats, shots)
  const parts = [
    `peak loudness ${(energy.peak * 100).toFixed(0)}%`,
    `silence ${(energy.silenceRatio * 100).toFixed(0)}%`,
    `${energy.beats.length} onset estimates${bpm ? ` (~${bpm} BPM)` : ''}`,
    align.cuts ? `${align.matched}/${align.cuts} cuts land near an onset (${(align.ratio * 100).toFixed(0)}%)` : 'no cuts to compare',
  ]
  return `sound: ${parts.join(', ')} — onset timing is a rough estimate on music`
}

/** A tiny bar chart of cut density, 10s per column. */
export function renderVelocity(stats) {
  if (!stats.velocity || !stats.velocity.length) return ''
  const max = Math.max(...stats.velocity)
  const bars = stats.velocity.map((v) => '▁▂▃▄▅▆▇█'[Math.min(7, Math.round((v / Math.max(1, max)) * 7))]).join('')
  return `cut density, one column per 10s (max ${max} cuts): ${bars}`
}

/** The brief that turns evidence into a content summary. */
export function digestBrief() {
  return [
    'Read the evidence above (metadata, shot table, frames with timestamps, transcript) and write a content digest.',
    'Rules:',
    '- Cite timestamps like [0:12.4] for every specific claim; never invent a timestamp you did not receive.',
    '- Separate what is shown/heard (fact) from your inference (guess). Say "推断" when guessing.',
    '- Cover: one-sentence verdict; what actually happens in order; the key information or argument;',
    '  the emotional beat / joke / twist; who it is for and what it wants the viewer to do or feel.',
    '- Quote the most load-bearing spoken lines verbatim when a transcript exists.',
    '- If the frames and transcript are not enough to answer confidently, say exactly which range needs a closer look.',
    '- Answer in the language the user is using; keep it tight, no filler.',
  ].join('\n')
}

/** The brief for a production teardown ("how was this made"). */
export function teardownBrief() {
  return [
    'Read the evidence above and reverse-engineer how this video was produced.',
    'Use only the supplied evidence; mark anything inferred as 推断 and say what would confirm it.',
    'Required sections:',
    '1. One-line verdict on format and genre (e.g. 口播讲解 / 剧情反转 / 混剪 / 图文号 / AI 生成).',
    '2. Structure: how the seconds are allocated, what the hook is, where the turn happens, how it ends. Cite timestamps.',
    '3. Shot table: for the key shots, shot size (特写/近景/中景/全景), subject, camera movement, and why the editor chose it.',
    '4. Rhythm: average shot length, cuts per minute, acceleration, and whether cuts land on the beat.',
    '5. Text system: caption/subtitle style, position, density, on-screen titles, emoji or stickers, and how text drives retention.',
    '6. Sound: voice vs music vs effects, BPM, silence, and any obvious sound-design choice.',
    '7. Assets: live footage / stock / screen recording / AI generation / memes / film clips, and the evidence for each.',
    '8. Reproducible recipe: ordered steps, the software that would do it (剪映/CapCut, Premiere, After Effects, AI tools),',
    '   the asset list, and an honest effort estimate. Call out the one step that is hardest to copy.',
    '9. Difficulty 1-5 and the single biggest quality risk.',
    '- Answer in the language the user is using. Prefer concrete numbers over adjectives.',
  ].join('\n')
}

/** The brief for a single question about a range. */
export function watchBrief(question) {
  return [
    question ? `Question: ${question}` : 'Describe what happens in this range.',
    'Answer only from the frames and transcript above; cite timestamps; say "看不出来" when the evidence does not settle it.',
  ].join('\n')
}
