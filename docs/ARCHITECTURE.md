# Architecture notes

## Why not just call a video model?

DSH's request layer has two input modalities: `text` and `image`. A plugin that
sent a raw video would have nothing to put in the request. The two real options
are therefore:

1. convert video into images + text and let the agent's own model reason over
   it (this plugin), or
2. call an external video-understanding API and return plain text.

Option 2 is simpler but loses the property that makes this useful: the same
model that answers also saw the frames, so it can cite a timestamp and be
corrected by another frame. It also moves the judgment out of the harness and
into a black box. This plugin is option 1, with the door open for an external
capability later as an extra evidence source.

## Pipeline

```
source ──► resolve ──► index ──► evidence ──► model
             │           │          │
             │           │          └─ frames + shot list + transcript + brief
             │           └─ probe, cuts, motion, loudness, transcript
             └─ local path | direct URL | yt-dlp | page scrape
```

### Resolve

`lib/source.mjs`. Ordered fallbacks, each of which explains itself on failure.
Direct media URLs go straight to ffmpeg so HLS works without a downloader.

### Index

`lib/ffmpeg.mjs` + `lib/store.mjs`. One index per (path, size, mtime) under
`cacheDir/index/<id>/`, containing `index.json` and lazily extracted frames.

Cut detection deliberately does not use ffmpeg's `scene`/`scdet` filters: both
score luma histograms, so a cut between equally bright shots is invisible. A
64×36 RGB proxy compared per channel catches colour cuts and yields the motion
curve for free.

### Evidence

`lib/evidence.mjs`. Measurements in, timestamped text plus a writing brief out.
The prompts are short and specific on purpose: cite timestamps, separate fact
from inference, say when the evidence does not settle something.

## Token economics

The DeepSeek image path caps one image at 1024 vision tokens and upscales
anything below 544×544. So a 960px long edge is the sweet spot: legible text,
bounded cost. A 16-frame digest is ≈16k vision tokens plus transcript, well
inside a 1M window — the constraint is attention, not budget, which is why the
default is 16 frames and not 200.

## Failure policy

A video tool must never fail because an optional stage is missing:

| Missing | Behaviour |
|---|---|
| transcript | evidence says "none", model relies on visuals and captions |
| audio track | sound section says "not analysed" |
| yt-dlp | resolve error lists the exact remedy |
| image-capable model | tool refuses before doing any work |
