/**
 * Browser-capture fallback.
 *
 * Some sites (Douyin among them) play video over MSE and sign every request,
 * so there is no URL a downloader can fetch. The page itself, however, can
 * hand out the frames it is already decoding. This module receives that
 * recording over a loopback route and turns it into an ordinary video file.
 *
 * No credentials are read or transmitted: the page only records itself.
 */

import { randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { locateFfmpeg, run } from './ffmpeg.mjs'

/** The token is the authorization boundary: 96 random bits, one live session each. */
function newToken() {
  return randomUUID().replace(/-/g, '').slice(0, 24)
}

/**
 * Loopback listener owned by this plugin, for the page to post its recording to.
 *
 * DSH 0.3 fences its own web server with `api-request-trust`: a request from a
 * public site (Sec-Fetch-Site: cross-site / foreign Origin) is refused before
 * route policy runs, so `auth: 'anonymous'` is not enough for a page-side POST.
 * The upload therefore needs its own listener, bound to 127.0.0.1 and closed
 * with the plugin. Only requests carrying a live session token are accepted.
 */
export async function startCaptureServer(store) {
  const server = createServer((req, res) => {
    let url
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(400)
      res.end()
      return
    }
    store.handle(req, res, url)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** The JS the agent runs in the page. Kept as data so the tool can hand it out verbatim. */
export function captureScript(endpoint, options = {}) {
  const rate = Number(options.rate) > 0 ? Number(options.rate) : 1
  const maxSeconds = Number(options.maxSeconds) > 0 ? Number(options.maxSeconds) : 300
  return `(async () => {
  const v = [...document.querySelectorAll('video')].sort((a, b) => (b.duration || 0) - (a.duration || 0))[0];
  if (!v) return 'no <video> element on this page';
  const rate = ${rate};
  const cap = ${maxSeconds} * 1000 / rate;
  const stream = v.captureStream();
  const mime = stream.getAudioTracks().length ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8';
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2500000 });
  const parts = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) parts.push(e.data); };
  try { v.pause(); v.currentTime = 0; } catch (e) {}
  rec.start(1000);
  v.playbackRate = rate;
  v.play().catch(() => {});
  const recordMs = Math.min(((v.duration || ${maxSeconds}) * 1000) / rate, cap);
  setTimeout(() => { try { if (rec.state !== 'inactive') rec.stop(); } catch (e) {} }, recordMs);
  (async () => {
    await new Promise((resolve) => { rec.onstop = resolve; });
    stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(parts, { type: 'video/webm' });
    try {
      await fetch(${JSON.stringify(endpoint)}, { method: 'POST', mode: 'no-cors', body: blob });
      window.__dshVideoCapture = { ok: true, bytes: blob.size };
    } catch (e) {
      window.__dshVideoCapture = { ok: false, error: String(e) };
    }
  })();
  return { started: true, duration: v.duration, rate, recordMs: Math.round(recordMs), audio: stream.getAudioTracks().length };
})()`
}

/**
 * One in-memory capture store per plugin instance.
 * @param {object} cfg resolved plugin config
 */
export function createCaptureStore(cfg) {
  const dir = join(cfg.cacheDir, 'captures')
  mkdirSync(dir, { recursive: true })
  const sessions = new Map()

  return {
    dir,
    /** Open a session and return its token and file paths. */
    start(options = {}) {
      const token = newToken()
      const session = {
        token,
        raw: join(dir, `${token}.webm`),
        file: join(dir, `${token}.mp4.webm`),
        bytes: 0,
        done: false,
        error: '',
        startedAt: Date.now(),
        options,
      }
      sessions.set(token, session)
      return session
    },
    get(token) {
      return sessions.get(String(token || ''))
    },
    /**
     * Route handler for `POST /api/dsh-video/capture?token=…`.
     * Bodies are capped; an unknown or already-used token is refused.
     */
    handle(req, res, url) {
      const token = url.searchParams.get('token') || ''
      const session = sessions.get(token)
      if (!session || session.done) {
        res.writeHead(404)
        res.end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405)
        res.end()
        return
      }
      const cap = cfg.captureMaxBytes
      let bytes = 0
      let refused = false
      const out = createWriteStream(session.raw)
      req.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > cap && !refused) {
          refused = true
          session.error = `upload exceeded ${cap} bytes`
          req.destroy()
          out.destroy()
        }
      })
      req.pipe(out)
      out.on('finish', () => {
        session.bytes = bytes
        session.done = true
        res.writeHead(204, { 'access-control-allow-origin': '*' })
        res.end()
      })
      out.on('error', (error) => {
        session.error = String(error?.message || error)
        session.done = true
        try {
          res.writeHead(500)
          res.end()
        } catch { /* headers already sent */ }
      })
    },
    /** Poll until the upload lands or the deadline passes. */
    async wait(token, timeoutMs) {
      const session = sessions.get(String(token || ''))
      if (!session) throw new Error(`unknown capture token "${token}"`)
      const deadline = Date.now() + Math.min(Math.max(timeoutMs, 1000), 300_000)
      while (Date.now() < deadline) {
        if (session.done) return session
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
      throw new Error(`no recording arrived within ${Math.round((deadline - session.startedAt) / 1000)}s; did the page script run?`)
    },
  }
}

/**
 * MediaRecorder writes WebM without a duration header, which makes a plain
 * probe useless. Remuxing once recovers timestamps at almost no cost.
 */
export async function finalizeCapture(session, cfg) {
  if (session.error) throw new Error(session.error)
  try {
    if (statSync(session.raw).size === 0) throw new Error('recording is empty')
  } catch {
    throw new Error('recording is empty')
  }
  const exe = locateFfmpeg(cfg.ffmpegPath)
  const fixed = session.file
  const { code } = await run(exe, ['-hide_banner', '-nostdin', '-loglevel', 'error',
    '-fflags', '+genpts', '-i', session.raw, '-c', 'copy', '-y', fixed], { timeoutMs: 120_000 })
  const target = code === 0 && statSync(fixed).size > 0 ? fixed : session.raw
  return { path: target, bytes: statSync(target).size }
}
