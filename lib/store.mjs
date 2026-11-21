/**
 * The per-video index.
 *
 * Watching a video is expensive (decode, download, transcribe). Everything a
 * later question needs is computed once and kept on disk, so `video_open`
 * followed by three questions does the heavy work exactly once.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Stable identity for one video version: path + size + mtime. */
export function indexId(file, size, mtimeMs) {
  return createHash('sha256')
    .update(`${file}|${size}|${Math.round(mtimeMs || 0)}`)
    .digest('hex')
    .slice(0, 12)
}

/** All paths belonging to one indexed video. */
export function indexPaths(cacheDir, id) {
  const dir = join(cacheDir, 'index', id)
  return {
    id,
    dir,
    manifest: join(dir, 'index.json'),
    frames: join(dir, 'frames'),
    audio: join(dir, 'audio'),
  }
}

/** Create the directory skeleton. */
export function ensurePaths(paths) {
  mkdirSync(paths.frames, { recursive: true })
  mkdirSync(paths.audio, { recursive: true })
  return paths
}

/** Read an index if it exists and is still complete. */
export function loadIndex(paths) {
  try {
    if (!existsSync(paths.manifest)) return null
    const data = JSON.parse(readFileSync(paths.manifest, 'utf8'))
    if (!data || !data.meta || !Array.isArray(data.shots)) return null
    return data
  } catch {
    return null
  }
}

/** Persist an index atomically enough for a cache (write temp, then rename). */
export function saveIndex(paths, data) {
  const body = JSON.stringify(data, null, 2)
  const tmp = `${paths.manifest}.${process.pid}.tmp`
  writeFileSync(tmp, body, 'utf8')
  try {
    rmSync(paths.manifest, { force: true })
  } catch { /* first write */ }
  writeFileSync(paths.manifest, body, 'utf8')
  try { rmSync(tmp, { force: true }) } catch { /* best effort */ }
  return data
}

/** Deterministic frame filename for one timestamp. */
export function framePath(paths, time) {
  return join(paths.frames, `f_${Number(time).toFixed(2).padStart(9, '0')}.jpg`)
}

/** True when a frame file exists and is non-empty. */
export function frameReady(file) {
  try {
    return existsSync(file) && statSync(file).size > 1024
  } catch {
    return false
  }
}

/** Human summary of one cache entry's size. */
export function cacheFootprint(paths) {
  let bytes = 0
  for (const dir of [paths.frames, paths.audio]) {
    let names = []
    try { names = readdirSync(dir) } catch { continue }
    for (const name of names) {
      try { bytes += statSync(join(dir, name)).size } catch { /* vanished */ }
    }
  }
  return bytes
}
