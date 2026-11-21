# Changelog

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
