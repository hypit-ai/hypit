# Review, Verification & Delivery

Preview, segment caching, and final export execute through one unified **WebGPU / WGSL** pipeline
(8-bit SDR BT.709 output contract, with on-demand `rgba16f` intermediate passes). A composition is
**not done** until it validates cleanly, key frames are visually inspected, sound and timing are
checked, and (when exporting) the deliverable file itself is verified.

---

## 1. Structural & Compilation Check

Run after any non-trivial timeline or component change:

```sh
hypit component check                                 # Verify local components/ bundle cleanly
hypit nle validate --json                             # Verify SVML, asset refs, components & picture frame-0 compile
```

Missing packages or asset slots report exact diagnostics naming the referring item and required
package/asset — fix the owning reference instead of papering over it.

---

## 2. Visual Frame & Contact-Sheet Inspection (`hypit nle export`)

Visual review runs through the exact same `NleDeliveryService` WebGPU Dedicated Web Worker pipeline as final export
(sharing `HostCpuGate` / `RenderClientGpuGate`, warm browser workers, and compressed subtree caches). Output paths stay inside the
Project Boundary — save scratch review stills and contact sheets under `.hypit/review/` and pass
`--overwrite` when iterating in place:

```sh
# Fast pacing & composition overview: 4x3 labeled contact sheet (auto-samples 12 frames across timeline)
hypit nle export --grid 4x3 --to .hypit/review/sheet.jpg --overwrite

# Paginated contact sheets over an I/O range with custom cell width (writes sheet-01.jpg, sheet-02.jpg, ...)
hypit nle export --grid 4x3 --count 24 --cell 480 --in 0 --out 30 --to .hypit/review/sheets --overwrite

# Single full-res frame at exact second or frame index (for typography, safe margins, micro-details)
hypit nle export --at 4.5 --to .hypit/review/frame-4.5s.png --overwrite

# Multi-timestamp or interval still sequence into a directory (verify entrances, handoffs, caption reveals)
hypit nle export --at 0.5,2.0,2.25,2.5,5.0,8.0 --to .hypit/review/pass-1 --overwrite
hypit nle export --in 1.0 --out 6.0 --every 0.5 --format jpg --to .hypit/review/cut-check --overwrite

# Straight-alpha transparency verification (overlays / lower thirds / animated graphics)
hypit nle export --at 1.5 --alpha straight --to .hypit/review/overlay.png --overwrite
```

- `--grid <cols>x<rows>` uses `--cell <width|WxH>` (default: 480px long-edge cell, aspect-preserved)
  and stamps crisp `MM:SS.cc f:<frame>` badges onto each cell (omit badges with `--no-label`). Do
  not pass `--width` or `--height` with `--grid`; those flags size video and non-grid still exports.
- When neither `--format` nor the file extension specifies an image type, `--grid` defaults to `jpg`
  for opaque output and `png` for `--alpha straight`; non-grid frame sampling defaults to `png`.
- Without `--overwrite`, `nle export` refuses to clobber existing files atomically.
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
hypit open --mode comments                            # Direct to timestamped Comments review
hypit open --mode timeline                            # Direct to NLE timeline & Inspector
```

- Read user feedback from `comments.json` (`hypit comments list --status open --json`) and active
  Studio focus (`hypit context --json` / `hypit inbox list --json`), apply surgical fixes via
  `hypit nle apply`, re-verify affected timestamps with `hypit nle export --at ...` / `--grid ...`,
  and resolve addressed comments (`hypit comments resolve <id> --text "..."`).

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

Outputs write to project-relative paths (conventionally under `exports/`):

```sh
# Standard H.264 MP4
hypit nle export --to exports/final.mp4 --quality high

# Range export (I/O slice) or nested composition export (read exact composition ID via hypit nle inspect)
hypit nle export --composition <comp-id> --in 10.0 --out 25.0 --to exports/clip-cut.mp4

# Transparent / intermediate / animated / still visual formats
hypit nle export --format mov-prores4444 --alpha straight --to exports/overlay.mov
hypit nle export --format webm-vp9 --alpha straight --to exports/overlay.webm
hypit nle export --format mov-prores422hq --to exports/master.mov
hypit nle export --format mp4-hevc --to exports/final-hevc.mp4
hypit nle export --format gif --alpha straight --loop 0 --to exports/sticker.gif
hypit nle export --format webp --to exports/preview.webp
hypit nle export --format png --at 3.0 --alpha straight --to exports/poster.png
hypit nle export --format jpg --at 3.0 --to exports/thumb.jpg

# Pure audio or sample-aligned Audio Bus Stems
hypit nle export --format wav-24 --to exports/mix.wav
hypit nle export --format mp3 --bitrate 320 --to exports/mix.mp3
hypit nle export --stems --buses dialogue,music,sfx --format wav-24 --to exports/stems/
```

### Supported `--format` Values
- **Video**: `mp4` (H.264 + AAC, default), `mp4-hevc` (HEVC `hvc1` + AAC), `mov-prores422hq`
  (ProRes 422 HQ + PCM24), `mov-prores4444` (ProRes 4444 + PCM24, supports `--alpha straight`),
  `webm-vp9` (VP9 + Opus, supports `--alpha straight`).
- **Animated / Still images**: `gif` (supports `--alpha straight`, `--loop <n>`), `webp`, `png`
  (single frame via `--at`, multi-frame via `--at t1,t2,...` / `--count` / `--every`, or contact
  sheets via `--grid <cols>x<rows> [--cell <width|WxH>] [--no-label]`, supports `--alpha straight`),
  `jpg` (single frame, multi-frame sequence, or contact sheet). Pass `--overwrite` to atomically
  replace existing output files.
- **Pure Audio & Stems**: `wav-16`, `wav-24`, `flac`, `mp3`, `aac` (optional `--sample-rate`,
  `--channels 1|2`, `--bitrate`, `--stems`, `--buses`).

### Post-Export Sanity Check
After exporting a video or audio deliverable, verify observable media facts (`ffprobe` duration,
dimensions, frame rate, audio stream presence, non-zero size) and spot-check rendered frames or
audio levels (e.g. `ffmpeg` `ebur128` loudness check and `blackdetect`/`freezedetect`) before
presenting the finished file to the user.
