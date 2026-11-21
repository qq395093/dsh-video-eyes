/**
 * Self-test for the media layer. Builds a synthetic clip with known cuts,
 * then checks probe / scene detection / loudness / frame extraction.
 *
 *   node scripts/selftest.mjs
 */

import { mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { audioEnergy, detectCuts, extractFrame, locateFfmpeg, probe, run } from '../lib/ffmpeg.mjs'
import { buildShots, planTimes, shotStats, estimateBpm } from '../lib/evidence.mjs'

const exe = locateFfmpeg(process.env.FFMPEG_PATH)
const dir = join(tmpdir(), 'dsh-video-selftest')
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir, { recursive: true })
const file = join(dir, 'cuts.mp4')

console.log('ffmpeg:', exe)

// Four 3s colour segments -> three hard cuts at 3s, 6s, 9s.
const made = await run(exe, [
  '-hide_banner', '-nostdin', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=3',
  '-f', 'lavfi', '-i', 'color=c=green:s=640x360:d=3',
  '-f', 'lavfi', '-i', 'color=c=blue:s=640x360:d=3',
  '-f', 'lavfi', '-i', 'color=c=yellow:s=640x360:d=3',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
  '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]',
  '-map', '[v]', '-map', '4:a', '-shortest', '-pix_fmt', 'yuv420p', '-y', file,
], { timeoutMs: 60_000 })
if (!statSync(file, { throwIfNoEntry: false })) throw new Error('fixture not created: ' + made.stderr)
console.log('fixture:', file, statSync(file).size, 'bytes')

const meta = await probe(file, exe)
console.log('probe:', JSON.stringify(meta))
if (Math.abs(meta.duration - 12) > 0.5) throw new Error('wrong duration')
if (!meta.hasAudio) throw new Error('audio track not detected')

const { cuts, motion } = await detectCuts(file, exe, { duration: meta.duration, threshold: 0.08 })
console.log('cuts:', cuts.map((c) => `${c.time}s/${c.score}`), 'motion samples:', motion.length)
const shots = buildShots(cuts, meta.duration)
console.log('shots:', shots)
if (shots.length !== 4) throw new Error(`expected 4 shots, got ${shots.length}`)

const stats = shotStats(shots, meta.duration)
console.log('stats:', stats)
if (Math.abs(stats.asl - 3) > 0.4) throw new Error('bad average shot length')

const energy = await audioEnergy(file, exe)
console.log('energy: windows=%d peak=%s silence=%s beats=%d bpm=%d', energy.curve.length, energy.peak, energy.silenceRatio, energy.beats.length, estimateBpm(energy.beats))

const times = planTimes({ duration: meta.duration, shots, count: 6, mode: 'open' })
console.log('planned times:', times)

const out = join(dir, 'frame.jpg')
const ok = await extractFrame(file, 4.5, out, exe, { longEdge: 480, width: meta.width, height: meta.height })
console.log('frame extracted:', ok, statSync(out, { throwIfNoEntry: false })?.size, 'bytes')
if (!ok) throw new Error('frame extraction failed')

console.log('\nOK — media layer works')
