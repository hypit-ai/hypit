# Review, Verification & Delivery

Preview, segment caching, and final export execute through one unified **WebGPU / WGSL** pipeline
(8-bit SDR BT.709 output contract, with on-demand `rgba16f` intermediate passes). A composition is
**not done** until it validates cleanly, key frames are visually inspected, sound and timing are
checked, and (when exporting) the deliverable file itself is verified.

---

## 1. Structural & Compilation Check

Run after any non-trivial timeline or component change:

```sh
hypit component inspect --mode check                  # Verify local components/ bundle cleanly
hypit nle validate --json                             # Verify SVML, asset refs, components, operator records, animations, Picture & Audio compile
```

Missing packages or asset slots report exact diagnostics naming the referring item and required
package/asset — fix the owning reference instead of papering over it.

---

## 2. Visual Frame & Contact-Sheet Inspection (`hypit nle preview-frames`)

Visual review runs through the exact same `NleDeliveryService` WebGPU Dedicated Web Worker pipeline as final export
(sharing `HostCpuGate` / `RenderClientGpuGate`, warm browser workers, and compressed subtree caches).
`hypit nle preview-frames` (MCP: `nle_preview_frames`) writes strictly inside `<project>/.hypit/review/`
(safe idempotent scratch overwrites) and in MCP mode attaches rendered images directly for multimodal inspection:

```sh
# Fast pacing & composition overview: 4x3 labeled contact sheet (defaults to .hypit/review/sheet.jpg)
hypit nle preview-frames --grid 4x3

# Paginated contact sheets over an I/O range with custom cell width
hypit nle preview-frames --grid 4x3 --count 24 --cell 480 --in-time 0 --out-time 30 --to .hypit/review/sheets

# Single full-res frame at exact second or frame index (for typography, safe margins, micro-details)
hypit nle preview-frames --at 4.5 --to .hypit/review/frame-4.5s.png

# Multi-timestamp or interval still sequence into a directory (verify entrances, handoffs, caption reveals)
hypit nle preview-frames --at 0.5,2.0,2.25,2.5,5.0,8.0 --to .hypit/review/pass-1
hypit nle preview-frames --in-time 1.0 --out-time 6.0 --every 0.5 --format jpg --to .hypit/review/cut-check

# Straight-alpha transparency verification (overlays / lower thirds / animated graphics)
hypit nle preview-frames --at 1.5 --alpha straight --to .hypit/review/overlay.png
```

- `--grid <cols>x<rows>` uses `--cell <width|WxH>` (default: 480px long-edge cell, aspect-preserved)
  and stamps crisp `MM:SS.cc f:<frame>` badges onto each cell (omit badges with `--no-label`). Do
  not pass `--width` or `--height` with `--grid`; those flags size non-grid stills.
- When neither `--format` nor the file extension specifies an image type, `--grid` defaults to `jpg`
  for opaque output and `png` for `--alpha straight`; non-grid frame sampling defaults to `png`.
- Never clutter `assets/` or `exports/` with temporary `.hypit/review/` inspection outputs.

### What to Verify on Real Frames
- **Three-layer geometry**: Canvas → outer card/frame → inner content; check safe margins (`9:16` vs
  `16:9`), optical alignment, and no unintentional overlap with faces, mouths, or focal proof.
- **Typography & overflow**: no unexpected line wraps, clipped descenders/shadows (missing `outset`),
  or unreadable contrast against bright/busy footage.
- **Motion handoffs & cuts**: inspect consecutive frames before, during, and after cuts, transitions,
  and reveals to catch one-frame flashes, mid-flight collisions, or missed timing anchors.
- **Color & alpha**: no double-premultiplied dark fringes on transparent graphics, no washed-out
  Log/HDR footage (use `hypit asset reinterpret` if source color interpretation was missed).

---

## 3. Collaborative Studio & Comments Review

Browser review and final file export are separate milestones:
- Once the cut is substantially assembled, open Studio so the user can play the live edit with
  sound, scrub the timeline, tweak exposed component controls, or leave timestamped annotations:

```sh
hypit studio open --mode comments                     # Direct to timestamped Comments review
hypit studio open --mode timeline                     # Direct to NLE timeline & Inspector
```

- Read user feedback from `comments.json` (`hypit comments list --status open --json`) and active
  Studio focus (`hypit studio context --json`), apply surgical fixes via the domain NLE commands
  (`hypit nle patch-items`, `nle edit-timeline`, etc.), re-verify affected timestamps with
  `hypit nle preview-frames`, and resolve addressed comments
  (`hypit comments write resolve --comment-id <id> --text "..."`).

---

## 4. Final Delivery (`hypit nle export`)

Visual delivery acquires `RenderClientGpuGate`'s top-priority export lock (preempting background preview/proxy
work) and runs one unified WebGPU Dedicated Web Worker pipeline over an online Studio browser client (or local headless Chromium fallback):
- **Opaque H.264 MP4 (`--format mp4`)**: uses Smart Render `-c:v copy` passthrough / closed-GOP
  cached segments / parallel WebCodecs `VideoEncoder` chunks when eligible.
- **Single frames & contact sheets (`png` / `jpg` / `--grid`)**: rendered and encoded directly inside the Dedicated Web Worker (`OffscreenCanvas`) with zero raw RGBA stream transfer.
- **Other local visual formats** (`mp4-hevc`, `mov-prores422hq`, `mov-prores4444`, `webm-vp9`, `gif`,
  `webp`, plus FFmpeg H.264 fallback): async `raw-rgba` WebGPU readback → FFmpeg on loopback hosts.
- **Pure audio & Bus Stems**: executes purely in `AudioExecutor` (FFmpeg) with zero browser startup.

Outputs write to new project-relative paths (conventionally under `exports/`; `nle export` never
overwrites existing deliverables — choose a fresh filename when re-exporting). Pass `--no-wait` to
submit asynchronously and track/cancel via `hypit jobs list` / `hypit jobs cancel <job-id>`:

```sh
# Standard H.264 MP4 (or async with --no-wait)
hypit nle export exports/final.mp4 --quality high
hypit nle export exports/final-v2.mp4 --quality high --no-wait

# Range export (I/O slice) or nested composition export (read exact composition ID via hypit nle inspect)
hypit nle export exports/clip-cut.mp4 --composition <comp-id> --in-time 10.0 --out-time 25.0

# Transparent / intermediate / animated / still visual formats
hypit nle export exports/overlay.mov --format mov-prores4444 --alpha straight
hypit nle export exports/overlay.webm --format webm-vp9 --alpha straight
hypit nle export exports/master.mov --format mov-prores422hq
hypit nle export exports/final-hevc.mp4 --format mp4-hevc
hypit nle export exports/sticker.gif --format gif --alpha straight --loop 0
hypit nle export exports/preview.webp --format webp

# Pure audio or sample-aligned Audio Bus Stems
hypit nle export exports/mix.wav --format wav-24
hypit nle export exports/mix.mp3 --format mp3 --bitrate 320
hypit nle export exports/stems --stems --buses dialogue,music,sfx --format wav-24
```

### Supported `--format` Values
- **Video**: `mp4` (H.264 + AAC, default), `mp4-hevc` (HEVC `hvc1` + AAC), `mov-prores422hq`
  (ProRes 422 HQ + PCM24), `mov-prores4444` (ProRes 4444 + PCM24, supports `--alpha straight`),
  `webm-vp9` (VP9 + Opus, supports `--alpha straight`).
- **Animated / Still images**: `gif` (supports `--alpha straight`, `--loop <n>`), `webp`, `png`, `jpg`
  (for scratch QC frames & contact sheets, use `hypit nle preview-frames`).
- **Pure Audio & Stems**: `wav-16`, `wav-24`, `flac`, `mp3`, `aac` (optional `--sample-rate`,
  `--channels 1|2`, `--bitrate`, `--stems`, `--buses`).

### Post-Export Sanity Check
After exporting a video or audio deliverable, verify observable media facts (`ffprobe` duration,
dimensions, frame rate, audio stream presence, non-zero size) and spot-check rendered frames or
audio levels (e.g. `ffmpeg` `ebur128` loudness check and `blackdetect`/`freezedetect`) before
presenting the finished file to the user.
