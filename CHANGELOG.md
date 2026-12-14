# Changelog

## 0.1.1 — 2026-12-14

- Fix `video_capture` on DSH 0.3: the recording now lands on a loopback listener
  owned by the plugin (127.0.0.1, random port, random per-session token, closed
  with the plugin) instead of a route on DSH's web server. DSH 0.3's
  `api-request-trust` refuses cross-site browser requests (foreign `Origin` /
  `Sec-Fetch-Site: cross-site`) before route policy runs, so a page-side POST to
  the DSH web server could never reach the plugin.
- README: documented the listener change.

## 0.1.0 — 2026-11-21

First public release.

- `video_open` / `video_watch` / `video_digest` / `video_teardown`: index a video once, then ask questions
  against timestamped keyframes, a shot list, a transcript and audio/image motion curves.
- Shot detection by RGB proxy diffing instead of ffmpeg's luma-only `scene` score, so colour-only cuts
  are not missed. Same pass yields the motion curve.
- `video_capture`: loopback receiver plus a page-side recorder for sites that play over MSE and sign
  their APIs (Douyin). No cookies or credentials are read.
- `video_asr`: inspect/prepare the host speech recogniser, re-transcribe an indexed video, and a
  `language` override. Transcripts are flagged low-confidence when too sparse for the duration or
  when their script contradicts the requested language.
- Audio extraction writes canonical WAV (`-fflags +bitexact`) — the sherpa-onnx reader silently returns
  an empty transcript when the `LIST` chunk sits at byte 36.
- Blank/fade frames are luma-checked and replaced by a visible neighbour.
- Zero runtime dependencies; ffmpeg is the only external requirement (ffprobe not needed).
