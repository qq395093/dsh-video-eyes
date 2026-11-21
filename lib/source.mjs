/**
 * Turning "a thing a human pasted" into a local file.
 *
 * Order matters: local path, direct media URL, yt-dlp (covers most platforms
 * including Douyin when cookies are supplied), then a last-resort page scrape.
 * Every failure names the next step, because a video plugin that just says
 * "download failed" is useless to the agent holding it.
 */

import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { downloadMedia, dshHome, locateFfmpeg, run } from './ffmpeg.mjs'

const MEDIA_EXT = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.flv', '.avi', '.ts', '.m3u8'])
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const verified = new Map()

/** A binary is only usable if it actually starts; a half-downloaded exe is not. */
function usableBinary(path) {
  try {
    const stat = statSync(path)
    const key = `${path}:${stat.size}:${stat.mtimeMs}`
    if (verified.has(key)) return verified.get(key)
    const probe = spawnSync(path, ['--version'], { timeout: 10_000, windowsHide: true, encoding: 'utf8' })
    const ok = probe.status === 0
    verified.set(key, ok)
    return ok
  } catch {
    return false
  }
}

/** True for http(s) inputs. */
export function isUrl(value) {
  return /^https?:\/\//i.test(String(value || '').trim())
}

/** Locate yt-dlp: config, env, DSH bin, then PATH. */
export function locateYtdlp(configured) {
  const name = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  const candidates = []
  if (configured) candidates.push(configured)
  if (process.env.DSH_YTDLP) candidates.push(process.env.DSH_YTDLP)
  candidates.push(join(dshHome(), 'bin', name), join(dshHome(), 'bin', 'yt-dlp'))
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile() && usableBinary(candidate)) return candidate
    } catch { /* keep looking */ }
  }
  return null
}

/** yt-dlp cookie arguments: an exported cookies.txt wins over a live browser. */
function cookieArgs(cfg) {
  if (cfg.cookiesFile) return ['--cookies', cfg.cookiesFile]
  if (cfg.cookiesFromBrowser) return ['--cookies-from-browser', cfg.cookiesFromBrowser]
  return []
}

function shortHash(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 16)
}

/** Cache directories for downloaded media. */
export function downloadDir(cacheDir) {
  return join(cacheDir, 'downloads')
}

/** Extract the first http(s) URL from a share blob ("复制打开抖音…"). */
export function firstUrl(text) {
  const match = /https?:\/\/[^\s，。；、"'<>）)】]+/i.exec(String(text || ''))
  return match ? match[0].replace(/[.,;)]+$/, '') : ''
}

function looksLikeMediaUrl(url) {
  try {
    const parsed = new URL(url)
    const ext = extname(parsed.pathname).toLowerCase()
    if (MEDIA_EXT.has(ext)) return true
    if (/mime_type=video|\.m3u8|video_mp4|playwm|play\/\?/i.test(url)) return true
    return false
  } catch {
    return false
  }
}

async function ytdlpJson(exe, url, cfg, signal) {
  const args = ['-J', '--no-warnings', '--no-playlist', '--no-check-certificates', ...cookieArgs(cfg)]
  args.push(url)
  const { stdout, code, stderr } = await run(exe, args, { signal, timeoutMs: 90_000, maxBytes: 32 * 1024 * 1024 })
  if (code !== 0) throw new Error(`yt-dlp could not read this page: ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400)}`)
  const data = JSON.parse(stdout)
  if (data._type === 'playlist' && Array.isArray(data.entries)) return data.entries[0]
  return data
}

async function ytdlpDownload(exe, url, cfg, outPath, signal) {
  const ffmpeg = locateFfmpeg(cfg.ffmpegPath)
  const args = ['--no-warnings', '--no-playlist', '--no-part', '--no-check-certificates',
    '-f', `bv*[height<=${cfg.maxHeight}]+ba/b[height<=${cfg.maxHeight}]/b`,
    '--merge-output-format', 'mp4', '-o', outPath]
  // Only point yt-dlp at a real directory; a bare `ffmpeg` from PATH has none.
  if (ffmpeg.includes('/') || ffmpeg.includes('\\')) args.push('--ffmpeg-location', dirname(ffmpeg))
  args.push(...cookieArgs(cfg))
  args.push(url)
  const { code, stderr } = await run(exe, args, { signal, timeoutMs: 1800_000, maxBytes: 4 * 1024 * 1024 })
  const produced = findDownloaded(outPath)
  if (!produced) throw new Error(`yt-dlp download failed: ${stderr.trim().split('\n').slice(-4).join(' ').slice(0, 600)}`)
  return produced
}

/** yt-dlp may add a container suffix; accept whatever it really wrote. */
function findDownloaded(outPath) {
  if (existsSync(outPath)) return outPath
  const dir = dirname(outPath)
  const base = outPath.slice(0, outPath.length - extname(outPath).length)
  try {
    for (const name of readdirSync(dir)) {
      if (join(dir, name).startsWith(base)) return join(dir, name)
    }
  } catch { /* nothing to recover */ }
  return ''
}

async function scrapePage(url, cfg, signal) {
  const response = await fetch(url, {
    signal,
    redirect: 'follow',
    headers: {
      'user-agent': UA,
      referer: 'https://www.douyin.com/',
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  })
  if (!response.ok) throw new Error(`page returned HTTP ${response.status}`)
  const html = await response.text()
  const patterns = [
    /<meta[^>]+property=["']og:video(?::url)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:video/i,
    /"playAddr"\s*:\s*"([^"]+)"/,
    /"play_addr"\s*:\s*\{[^}]*"url_list"\s*:\s*\[\s*"([^"]+)"/,
    /<video[^>]+src=["']([^"']+)["']/i,
    /"(https?:\\?\/\\?\/[^"]+?\.mp4[^"]*)"/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(html)
    if (!match) continue
    const raw = match[1].replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&')
    if (/^https?:\/\//.test(raw)) return raw
  }
  return ''
}

/**
 * Resolve an input into a local playable file.
 *
 * @param {string} input local path, direct media URL, or a page/share URL
 * @param {object} cfg resolved plugin config
 * @param {AbortSignal} [signal]
 * @returns {Promise<{path:string, kind:string, pageUrl?:string, info:object}>}
 */
export async function resolveSource(input, cfg, signal, baseDir) {
  const raw = String(input || '').trim()
  if (!raw) throw new Error('no video source given')
  const home = dshHome()
  const cacheDir = cfg.cacheDir || join(home, 'cache', 'dsh-video')
  const mediaDir = downloadDir(cacheDir)
  mkdirSync(mediaDir, { recursive: true })

  // 1. A local file, absolute or relative to the session directory.
  if (!isUrl(raw)) {
    const candidate = isAbsolute(raw) ? raw : resolvePath(baseDir || process.cwd(), raw)
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { path: candidate, kind: 'local', info: { bytes: statSync(candidate).size } }
    }
    throw new Error(`no such file: ${raw}. If this came from a chat app, the file must be downloaded to disk first.`)
  }

  const ytdlp = locateYtdlp(cfg.ytdlpPath)

  // 2. A direct media URL: hand it straight to ffmpeg.
  if (looksLikeMediaUrl(raw)) {
    const out = join(mediaDir, `${shortHash(raw)}.mp4`)
    if (!(existsSync(out) && statSync(out).size > 0)) await downloadMedia(raw, out, locateFfmpeg(cfg.ffmpegPath), { signal })
    return { path: out, kind: 'url', pageUrl: raw, info: { bytes: statSync(out).size } }
  }

  // 3. yt-dlp: the only path that reliably handles platform pages.
  const attempts = []
  if (ytdlp) {
    const out = join(mediaDir, `${shortHash(raw)}.mp4`)
    let info = {}
    try {
      info = await ytdlpJson(ytdlp, raw, cfg, signal)
    } catch (error) {
      attempts.push(`yt-dlp metadata: ${error.message}`)
    }
    if (info && info.id) {
      if (!(existsSync(out) && statSync(out).size > 0)) {
        try {
          const produced = await ytdlpDownload(ytdlp, raw, cfg, out, signal)
          return {
            path: produced,
            kind: 'platform',
            pageUrl: raw,
            info: {
              title: info.title,
              uploader: info.uploader || info.channel || info.creator,
              description: typeof info.description === 'string' ? info.description.slice(0, 1200) : undefined,
              duration: info.duration,
              viewCount: info.view_count,
              likeCount: info.like_count,
              commentCount: info.comment_count,
              tags: Array.isArray(info.tags) ? info.tags.slice(0, 12) : undefined,
              webpageUrl: info.webpage_url,
            },
          }
        } catch (error) {
          attempts.push(`yt-dlp download: ${error.message}`)
        }
      } else {
        return { path: out, kind: 'platform', pageUrl: raw, info: { title: info.title, duration: info.duration } }
      }
    }
  } else {
    attempts.push('yt-dlp is not installed')
  }

  // 4. Last resort: some pages embed a playable URL in the HTML.
  try {
    const media = await scrapePage(raw, cfg, signal)
    if (media) {
      const out = join(mediaDir, `${shortHash(media)}.mp4`)
      if (!(existsSync(out) && statSync(out).size > 0)) {
        await downloadMedia(media, out, locateFfmpeg(cfg.ffmpegPath), { signal })
      }
      return { path: out, kind: 'scraped', pageUrl: raw, info: { bytes: statSync(out).size } }
    }
    attempts.push('page HTML contained no playable media URL')
  } catch (error) {
    attempts.push(`page scrape: ${error.message}`)
  }

  throw new Error([
    'could not obtain this video.',
    ...attempts.map((line) => `- ${line}`),
    'Fixes: install yt-dlp into <DSH_HOME>/bin (single executable from its GitHub releases),',
    'for Douyin: automatic download is blocked by its anti-bot layer, so export a cookies.txt from a logged-in browser',
    'and set cookiesFile (or set cookiesFromBrowser while that browser is closed),',
    'or open the video page in the browser and pass the media URL from the <video> element.',
  ].join('\n'))
}
