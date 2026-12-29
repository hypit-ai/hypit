# External Audiovisual, CV, 3DGS & VFX Toolchain

Hypit deliberately keeps general OS utilities, CV models, offline 3D engines, and audio analysis
outside the `hypit` CLI. Follow the detection & isolation rules in
[Install & Machine Setup](contracts/install-and-setup.md) (never pre-install, reuse existing GUI
installs & system Chromium, isolate Python/JS deps), and bring only clean outputs across Hypit's
explicit seams (`hypit asset import`, `canvas.json` Media Nodes, `components/`, or `hypit nle` batch edits).

---

## 1. Capture, Recording & Acquisition

| Need | Current Tools | Practical Rules & Hypit Seam |
| --- | --- | --- |
| **Live web app / SaaS / online map capture** | **Playwright**, **Puppeteer** | Pass `doctor.checks.chromium.path` from `hypit host status --no-include-hardware --json`, set `deviceScaleFactor: 2`, target the true scrolling container, save PNG/MP4/WebM (or transparent PNG) → `hypit asset import`. |
| **Deterministic CLI / terminal demos** | **VHS** (Charmbracelet), **asciinema + agg** | Author a short `.tape` script to render crisp 60fps MP4/WebM terminal demos with deterministic typing and themes → `hypit asset import`. |
| **Reference video download from URL** | **yt-dlp** | Quote URLs, pass `--no-playlist` for single clips, prefer 1080p H.264 MP4 (`-S res:1080,vcodec:h264`). Save creative references to a scratch/reference directory outside `assets/`; call `hypit asset import` only when footage actually enters the target project. |

---

## 2. Image, Diagram, Subtitle & LUT Prep

| Need | Current Tools | Practical Rules & Hypit Seam |
| --- | --- | --- |
| **Pixel prep & contact-sheet slicing** | **sharp** (Node), **Pillow / OpenCV** (Python), **ImageMagick (`magick`)** | Slice 4K 2x2 / 3x3 storyboard grids into clean panels, create aspect-padded reference crops, fix alpha premultiplication, or extract palettes → `hypit asset import` or `canvas.json` Media Node. *Boundary:* pixel stitching does not understand 3D perspective or lighting — use `image-generation.v1` to fuse references into one coherent shot, and keep independently animated layers as separate NLE tracks. |
| **Architecture diagrams, whiteboards & slides** | **Mermaid**, **D2**, **Excalidraw**, **Typst** | Export vector SVG / high-DPI PNG (`hypit asset import` → bind via `p.asset({ kinds: ["image"] })` + `assets.<slot>.asDependency(id)` + `context.loadImage(id)` inside a `canvas` component) so technical diagrams and equations stay razor-sharp. |
| **External subtitle import** | Ordinary Python / Node script | Parse user-supplied `.srt` / `.vtt` / `.ass` into `@hypit.text/text-fine` `caption` cues linked to one shared `<parameter-record>` (`group: "style"`) and pipe straight into `hypit nle place --input -`. |
| **Custom 3D LUT authoring** | Python / Node / **OpenColorIO (OCIO)** | Generate or convert `.cube` 3D LUTs → `hypit asset import ... --to assets/looks/<name>.cube` → bind to `@hypit.color/color-fine#grade`. |

---

## 3. Native-in-Hypit Creative Coding Libraries (`components/<slug>/scene.ts`)

Install browser libraries **only in the project's optional `package.json`** (never globally);
`ProjectComponentService` bundles `scene.ts` via `esbuild` (`platform: "browser"`) with live
hot-reload and exact rational `time` clocks (never `Date.now()` or `requestAnimationFrame`):

- **2D vector, charts & sketch aesthetics**: `lottie-web` (`p.asset({ kinds: ["lottie"] })`),
  `@rive-app/canvas`, `d3`, `echarts`, `p5.js`, `pixi.js`, `roughjs` (hand-drawn explainer visuals).
- **Deterministic 2D/3D physics**: `matter-js`, `@dimforge/rapier2d` / `rapier3d` (use
  `temporal: { mode: "sequential", checkpointable: true }` when simulation depends on prior state).
- **Real-time 3D, 3DGS & avatars**: `three` (native `GaussianSplat` in r186+ via TSL WebGPU/WebGL2),
  `@sparkjsdev/spark` (`SplatMesh` with LoD streaming and mesh occlusion), `@pixiv/three-vrm`
  (`.vrm` animated avatars driven by audio energy / phonemes), `.glb` assets via
  `p.asset({ kinds: ["model-3d"] })`, and live timeline textures via `p.picture()` / `context.input(name)`.

---

## 4. Computer Vision, Conditioning Channels & VFX Cleanup

Extract structural control streams for conditioned diffusion or drive NLE automation directly:

| Signal / Task | Current Tools | Hypit Seam |
| --- | --- | --- |
| **Temporally consistent video depth / normals** | **Video Depth Anything**, **Depth Anything 3 (DA3)**, **Depth Pro** | ① Feed to depth-conditioned video/image diffusion (ComfyUI Wan-VACE / LTX-2.5 IC-LoRA); ② Import and wire via `<picture-input>` into a custom WGSL parallax/DOF shader component. |
| **Object segmentation & fine alpha matting** | **SAM 2 / SAM 3 / EdgeTAM** (video segmentation), **MatAnyone / MatAnyone 2** (hair & translucent alpha); for standard portraits prefer Hypit cloud `video-matting.v1` | Import matte video → attach to offscreen `<signal>` + `<picture-input>` on `@hypit.motion/motion-fine#media-matte` or `<mask kind="picture">`, or use as a regional edit mask. |
| **Dense point tracking, pose & face tracking** | **CoTracker3** (dense pixel/non-rigid tracking), **DWPose / ViTPose / Sapiens** (skeleton pose), **MediaPipe** (lightweight face/hands) | ① Feed skeleton video to pose-conditioned diffusion; ② Convert tracked `[0, 1]` coordinates into `<animate type="vec2">` or `<mask kind="path">` keyframes via `hypit nle animate` / `nle patch-items` (16:9→9:16 auto-reframe, pinned callouts, head-following captions). |
| **Edge / lineart & shot boundary detection** | **PySceneDetect**, **TransNetV2** (hard cut detection), Canny / Lineart / HED | ① Use cut timestamps to segment reference or long raw footage via `hypit nle edit-timeline`; ② Use lineart/edge streams to lock stylized restyling. |
| **Video object removal / clean plates** | **ProPainter**, **DiffuEraser** | Pair with SAM 2 masks to erase unwanted objects, old captions, or rig hardware → `hypit asset import` clean plate. |

---

## 5. Offline 3D, Physics & 3D Gaussian Splatting (3DGS)

- **Headless CGI & Math**: **Blender** (`blender -b --python script.py`, Geometry Nodes, Cycles/Eevee,
  **Blender 5.3+ native `.ply`/`.spz` 3DGS import**, alpha ProRes4444/WebM/PNG sequences, clay/depth
  blockout proxies) and **Manim** (Python math/algorithm/LaTeX explainers) → `hypit asset import`.
- **Single-image / text to 3D assets**: **Hunyuan3D**, **TRELLIS 2** (structured latent PBR),
  **Rodin** → `.glb` staged in Blender or loaded directly in Three.js via `p.asset({ kinds: ["model-3d"] })`.
- **Full Video → 3DGS Reconstruction Pipeline**:
  1. **Frames & Camera Solve (SfM / Matchmoving)**: `ffmpeg` frame extraction (2–5 fps) →
     **COLMAP + GLOMAP** (fast global SfM) or feed-forward **VGGT** (instant camera poses + dense
     geometry — also ideal for matchmoving 3D objects onto live-action footage).
  2. **Train 3DGS (`.ply`)**: **gsplat** (CUDA / Nerfstudio), **Brush** (WebGPU — runs locally on
     Apple Silicon Macs and AMD GPUs without CUDA), or **Postshot** (desktop with exposure compensation).
  3. **Clean & Compress**: **SuperSplat** (remove floaters, align orientation/scale) → export
     compact **`.spz`** (shrinks multi-hundred-MB `.ply` to a few MB).
  4. **Enter Hypit via 3 routes**: (a) native real-time camera flythrough in `components/<slug>/scene.ts`
     (Three.js `GaussianSplat` / Spark 2.0); (b) mixed CGI/physics render in Blender 5.3+ →
     `asset import`; or (c) smooth RGB + depth proxy video → `canvas.json` / diffusion neural
     renderer to synthesize occluded areas, lighting, and atmosphere with zero spatial drift.

---

## 6. Audio Separation, Structure Analysis & Algorithmic Sound

| Need | Current Tools | Hypit Seam |
| --- | --- | --- |
| **Stem separation & speech restoration** | **BS-RoFormer / Mel-Band RoFormer** (SOTA vocal/instrumental split), **Demucs v4** (4/6 stems), **DeepFilterNet / ClearerVoice** (denoise) | Split mixed or co-generated audio into clean dialogue, music, and ambience stems → `hypit asset import` onto separate NLE `<bus>` lanes with EQ and `audio-duck` sidechaining. |
| **Beat, downbeat & song structure** | **Beat This!** (neural beat/downbeat), **allin1** (intro/verse/chorus/drop segmentation), **librosa** (RMS energy/onset), **FFmpeg `silencedetect`** | Export timestamps/energy JSON → generate beat-synced cuts, drop transitions, silence removal, or audio-reactive `<animate>` curves via `hypit nle edit-timeline` / `nle animate --input -`. |
| **Offline transcription fallback** | Default to Hypit cloud **`transcription.v1`**; if strict offline/privacy is required: **`faster-whisper`**, **`whisper.cpp`**, **`pyannote`** (diarization) | Convert word timestamps into `@hypit.text/text-fine` `caption` batches via `hypit nle place`. |
| **Algorithmic SFX & music** | **Strudel / TidalCycles**, **Tone.js**, **SoX / FFmpeg `lavfi`** | Render 48kHz WAV (+ event marker JSON) → `hypit asset import` + exact rational placement in `timeline.svml`. |

---

## 7. Local Multi-Condition Diffusion, Upscaling & Automated Delivery QC

| Need | Current Tools | Hypit Seam |
| --- | --- | --- |
| **Local open-weights conditioned video / relighting** | **ComfyUI + `comfy-cli`** (headless workflow JSON API): **Wan-VACE** (depth/canny/pose/mask unified video editing), **LTX-2.5 IC-LoRA** (multi-control), **IC-Light** (foreground relighting to match background lighting) | Execute workflow JSON via script outside Hypit → `hypit asset import` finished plates (or `media.replace` in `timeline.svml`). |
| **Video restoration, upscaling & frame interpolation** | **SeedVR2** (one-step diffusion 4K video restoration), **Real-ESRGAN / Video2X**, **RIFE** (optical-flow frame interpolation for smooth slow-mo) | Upscale or interpolate approved takes → `hypit asset import` / `media.replace`, or post-process delivered master. |
| **Automated delivery QC** | **FFmpeg** (`ebur128` loudness, `blackdetect`, `freezedetect`) | Verify integrated loudness after `hypit nle export` (typical targets: ~`-14 LUFS` web/social, `-16 LUFS` podcast, `-23/-24 LUFS` broadcast) and catch accidental black or frozen frames automatically alongside visual review. |
