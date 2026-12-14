# dsh-video-eyes

Let a DeepSeek Harness agent actually watch a video.

DSH models take **text and images**, not video. So this plugin does the honest
version of "watching": it resolves the source, indexes the file once, and hands
the model a compact evidence pack — timestamped keyframes, a shot list, a
transcript, loudness and motion curves — so the model can answer from what is
actually in the video instead of guessing from a thumbnail or the comment
section.

```
video_open → video_watch → video_digest / video_teardown
```

## What you get

| Tool | What it does |
|---|---|
| `video_open` | Download + probe + index a video (local path, direct media URL, or a platform link). Returns metadata, the shot list, audio facts and the first keyframes. |
| `video_watch` | Look at one range: keyframes inside it plus the spoken lines there. Answers "what is happening at 1:20?". |
| `video_digest` | Whole-video content digest: what happens, what it says, who it is for. |
| `video_teardown` | Reverse-engineer the production: hook, structure, shot table, editing rhythm, caption system, sound design, asset sources, reproducible recipe. |
| `video_capture` | Fallback for pages that block downloads (Douyin): the page records itself and posts the WebM to a loopback route. |
| `video_asr` | Speech utilities: `status`, `prepare` (download a local model), `transcribe` (re-run transcription for an indexed video). |

Two implementation notes worth keeping:

- Frame audio chunks with `-fflags +bitexact -map_metadata -1`. Without it
  ffmpeg writes a `LIST/INFO` chunk at byte 36, and sherpa-onnx's WAV reader
  expects `data` there — it then returns an empty transcript instead of an error.
- A speech worker that started before its VAD model existed keeps returning
  empty text for its whole lifetime. Restart the worker (or the host) after the
  first preparation completes.
- Transcripts are flagged `lowConfidence` when the text is too sparse for the
  duration or its script contradicts the requested language. AI-generated clips
  with English dialogue and a music bed land here: the evidence pack then says
  "do not quote these lines as dialogue", and the model reads burned-in captions
  instead of inventing a transcript.

Every frame is delivered as a normal DSH image attachment, so the model reasons
over it exactly like a screenshot. `video_teardown` also measures what a viewer
feels: average shot length, cuts per minute, whether cuts land on the beat,
how much the picture moves, how much of the audio is silence.

## How it compares

Other DSH video plugins exist, and two of them are good. This one is not a
sampler; it is a *shot-aware* evidence builder with a production-teardown mode.
Comparison below is from their READMEs as of 2026-11 — check them yourself.

| | [dsh-video-see](https://github.com/HongtaoWang75/dsh-video-see) | [dsh-video-kit](https://github.com/shisuiqingqian/dsh-video-kit) | [dsh-video-understand](https://dshbase.com/plugins/dsh-video-understand/) | this plugin |
|---|---|---|---|---|
| Frame selection | fixed interval / explicit times | every N seconds | info-layer compression | **shot detection** (RGB diff), then pick per shot |
| Returns | real image blocks | file paths → `read_image` | summary text | real image blocks |
| Transcript | no | Paraformer (local) | yes | local SenseVoice + optional cloud, **with a low-confidence flag** |
| Shot list / rhythm / beat alignment | no | no | no | **yes** |
| Production teardown (how it was made) | no | no | no | **yes** |
| Platform links | local files | yt-dlp + Douyin/B站 search | Bilibili/local | yt-dlp + direct URL |
| MSE/`blob:` pages (Douyin player) | no | no | no | **`video_capture`** |

If you only need "show me a few frames", `dsh-video-see` is smaller than this
one and does exactly that. If you need to *search* Douyin and read transcripts,
`dsh-video-kit` already does it. Use this one when the question is
"how was this video made" or "what exactly happens at 1:20".

## Requirements

- **ffmpeg** — one binary, no ffprobe needed. Auto-detected in this order:
  `ffmpegPath` config → `$DSH_FFMPEG` → `<DSH_HOME>/bin/ffmpeg` → `PATH`.
- **yt-dlp** (optional but recommended) — handles Douyin, Bilibili, YouTube,
  TikTok, X and most other platform pages. Put the single executable at
  `<DSH_HOME>/bin/yt-dlp` (or `yt-dlp.exe` on Windows) or on `PATH`.
- A model that declares **image** input. Without one the tools fail loudly
  instead of silently degrading to text.
- An audio recogniser is optional. Without one, transcripts are skipped and the
  evidence pack says so; burned-in captions are still read from the frames.

## Install

1. In DSH: **Plugins → Add plugin**, and give it `dsh-video-eyes` (npm), or point
   it at this directory for a local install.
2. CLI: `dsh plugin --profile <profile> add dsh-video-eyes`
3. Restart DSH and open a **new session** — existing sessions keep the tool table
   they were created with. This is the usual reason a fresh plugin "did not install".
4. The plugin row in **Plugins** shows whether it is active.

## Quickstart (中文)

```text
把这条抖音发给 dsh 看看: https://v.douyin.com/xxxxxxx/
```

模型会先 `video_open`（下载 + 建索引），再 `video_digest` 出摘要；
想拆解拍摄手法就说“这条是怎么做出来的”，它会走 `video_teardown`。

- 抖音链接：页面给直链就直接 `video_open`；给 `blob:` 就用 `video_capture`
  （页面自己录，见下一节），**不要指望 cookies**。
- B站/YouTube 等：装个 yt-dlp 到 `<DSH_HOME>/bin` 就能直接喂链接。
- QQ 里收到的视频：把落盘后的文件路径交给 `video_open` 即可。
- 本地文件、直链 mp4、m3u8 都直接支持。

## Configuration

All keys are optional; defaults are in `index.js`.

| Key | Default | Meaning |
|---|---|---|
| `ffmpegPath` | auto | Explicit ffmpeg binary. |
| `ytdlpPath` | auto | Explicit yt-dlp binary. |
| `cacheDir` | `<DSH_HOME>/cache/dsh-video` | Index + download cache. |
| `maxHeight` | `1080` | Download ceiling for platform videos. |
| `frameLongEdge` | `960` | Long edge of one evidence frame. |
| `cutThreshold` | `0.12` | Shot-change sensitivity on the RGB proxy (lower = more cuts). |
| `scanFps` | `5` | Proxy sample rate for cut detection and motion. |
| `maxScanSeconds` | `3600` | Cap on the scanned portion of very long files. |
| `framesOpen` / `framesWatch` / `framesDigest` / `framesTeardown` | `8/6/16/14` | Frames per call. |
| `maxFramesPerResult` | `16` | Hard cap per tool result. |
| `blankFrameBytes` / `blankLuma` | `12000` / `0.07` | A suspiciously small JPEG is luma-checked and replaced by a visible neighbour, so fades do not eat evidence slots. |
| `transcriptChars` | `12000` | Transcript budget per result. |
| `cookiesFile` | `''` | Path to a Netscape `cookies.txt`; needed for Douyin. |
| `cookiesFromBrowser` | `''` | `edge` / `chrome` / `firefox`; only works while that browser is closed. |
| `asr.enabled` | `true` | Try to transcribe. |
| `asr.language` | `auto` | Recognition language. Forcing `zh` on English clips yields noise; pass `language` to `video_asr` when you know better. |
| `asr.prepare` | `false` | Allow downloading a local speech model (~1 GB) on first use. |
| `asr.baseURL` / `asr.apiKey` / `asr.model` | empty | Any OpenAI-compatible transcription endpoint. |

## How it works

1. **Resolve** — local path, direct media URL, yt-dlp, then a last-resort page
   scrape. Failures name the next step (install yt-dlp, set a cookie browser,
   or pass the media URL).
2. **Index once** — probe (`ffmpeg -i`), cut detection on a 64×36 RGB proxy,
   loudness curve, optional transcript. Cached per file version, so follow-up
   questions never pay for decoding twice.
3. **Serve evidence** — each tool picks the timestamps that answer the question,
   extracts JPEGs on demand, commits them as attachments, and returns
   `text` + `image` blocks with a brief that demands timestamps and separates
   fact from inference.

## Douyin, and links that block downloaders

**Short version: cookies do not fix Douyin.** yt-dlp's Douyin extractor calls
the detail API without the `a_bogus` signature and gives up with "fresh cookies
are needed"; its source carries a `TODO: run verification challenge code`.
Evidence gathered here: page cookies + a minted `ttwid` + a matching
user-agent/referer still returned no detail; the page's signed detail URL cannot
be replayed; mobile and crawler user-agents get no server-rendered play address.

What actually works is **browser capture** — the page records itself and hands
the recording to the plugin:

```
video_capture()                        → token + a JS snippet
  (run the snippet in the open page)   → the page posts a WebM to loopback
video_capture({ token })               → waits, remuxes, returns a local path
video_open({ source: <that path> })    → index, frames, digest, teardown
```

The plugin starts its own loopback listener (`127.0.0.1`, random port) for the
recording and closes it with the plugin. It cannot use DSH's web server: since
0.3, `api-request-trust` refuses cross-site browser requests before route policy
runs, and a page recording itself posts from the video site's origin. Uploads
need the random per-session token in the query string. Nothing is read from the
browser's session: the page only records the frames it is already decoding.

Costs: recording runs in real time; `rate: 2` halves the wait but pitch-shifts
the audio; the page must be able to play the video at all. For platforms that
merely need a login (Bilibili members-only, YouTube age gates), a
`cookiesFile` still works, because yt-dlp handles those properly.

## QQ videos

The QQ channel discards media unless its inbound layer hands the file over.
`dsh-qq-onebot` 1.2.0 renders a video segment as `[视频]` and drops the URL, so
the agent never sees the file. A companion change in that plugin's
`onebot/segment.js` + `inbound.js` downloads the video and appends its path to
the prompt; the patch lives upstream (or in your own copy) rather than in this
package. With it, a video someone sends in QQ reaches `video_open` like any
local file.

## Privacy

- Local files never leave the machine except as the frames the model needs.
- Transcripts come from DSH's local speech service by default. If you configure
  a cloud endpoint, audio chunks are uploaded there — your choice.
- Downloads and indexes stay in `cacheDir`; delete that directory to reclaim
  space.

## Limitations

- DRM-protected streams are not supported.
- Douyin blocks anonymous extraction, so it goes through `video_capture`
  (real-time page recording) unless you already have a direct media URL.
- Cut detection is a heuristic: a long crossfade is one shot, a whip-pan can
  read as two. The evidence says "shots" and the brief asks the model to treat
  them as estimates where it matters.
- Very long videos are scanned only up to `maxScanSeconds`; frames beyond that
  are still available through `video_watch`.

## Development

```bash
node scripts/selftest.mjs   # builds a synthetic clip with known cuts
node scripts/tooltest.mjs   # registers the tools against a stub host and runs them end to end
```

Both scripts create their own fixtures in the temp directory and need only
ffmpeg. CI runs them on Linux.

MIT licensed. Issues and pull requests welcome.
Maintainer notes live in [docs/PUBLISHING.md](docs/PUBLISHING.md).
