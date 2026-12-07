# `@hypit/happywan`

Exact Hypit model package for Alibaba Cloud Model Studio's **HappyWan** (`happywan`) and **HappyWan Prime** (`happywan-prime`) all-in-one video generation models.

## Models

- `happywan` — Standard version
- `happywan-prime` — PrimeFast version (same API parameters, prioritized inference speed)

## Capabilities & Parameters

- **Modes**: Text-to-Video (`TextVideo`), Image-to-Video (`FrameVideo`: first frame, last frame, or first + last frame), Omni-Modal Reference-to-Video / Video Edit / Video Extend (`ReferenceVideo`).
- **Prompt**: up to 25,000 characters (`prompt` or at least one media input required).
- **References**: up to 50 images (<= 30 MB each), 10 videos (<= 45s total, <= 200 MB each), 10 audio clips (<= 45s total, <= 15 MB each), max 70 total; mutually exclusive with `firstFrame`/`lastFrame`.
- **Parameters**:
  - `referenceTaskType`: `auto` (default), `reference`, `edit` (requires `referenceVideo`, `aspectRatio="adaptive"`, `duration=-1`), `extend` (requires `referenceVideo`, `aspectRatio="adaptive"`).
  - `resolution`: `480p`, `720p`, `1080p` (default `1080p`).
  - `aspectRatio`: `adaptive` (default), `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`.
  - `duration`: `-1` (smart duration, default) or integer `2..45` seconds.
  - `generateAudio`: boolean (default `true`).
  - `returnLastFrame`: boolean (default `false`).
  - `outputFormat`: `mp4` (default) or `mov`.
  - `watermark`: boolean (default `false`).
