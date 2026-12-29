# Production Paradigms, Hypit Seams & Frontier Seams

How modern coding engines, 3D/spatial pipelines, and frontier diffusion models connect into Hypit's
architecture — without boxing the director into static format templates. For the full external tool
index (CV conditioning, 3DGS reconstruction, audio separation/structure, ComfyUI/VACE, upscaling,
and capture tools), read [External Toolchain](toolchain.md).

---

## 1. Use Your Native Capability (Anti-Bureaucracy Rule)

- **Own the directing and engineering judgment**: do not follow rigid format templates or generate
  ceremonial planning paperwork (`ANALYSIS.md`, `TIMELINE.md`, etc.) unless the user asks for it.
  Bring the user into real decisions (creative goal, private/factual claims, auth/budget boundaries,
  Studio review) and solve routine craft autonomously.
- **Match inspection to your runtime**: if your model perceives raw video and audio natively, watch
  and listen to source clips and exports directly; otherwise inspect contact sheets, full-res stills
  (`hypit nle preview-frames`), and `transcription.v1` word timings.
- **Choose tools by physical truth, not habit**: whenever exact geometry, typography, math, data, or
  factual UI text defines the shot, **code it deterministically**. Reserve diffusion for high-entropy
  organic/real-world rendering (human performance, organic materials, atmospherics, non-procedural
  art styles, or neural look-dev over 3D proxies).

---

## 2. Paradigm Selection × Hypit's 4 Integration Seams

Every video-making technique enters Hypit cleanly through one of four seams (see
[External Toolchain](toolchain.md) for concrete tools and [Components & Render](contracts/components-and-render.md)
for exact `@hypit/sdk` APIs):

| Seam | When to choose it | Typical paradigms |
| --- | --- | --- |
| **Seam 1 · Native `components/` (WebGPU)** | Deterministic offline 2D/3D/shader graphics that benefit from live Studio parameters, zero intermediate files, or live timeline video textures (`p.picture()` / `context.input()`) | HTML/CSS/SVG typography & UI, Lottie/Rive, charts & generative sketches, real-time Three.js / `.glb` / `.spz` 3DGS flythroughs, `.vrm` avatars, WGSL optical FX & **2D-to-3D depth-map parallax** |
| **Seam 2 · External deterministic render → `hypit asset import`** | Needs offline raytracing, heavy physics, Python math engines, live network/browser state, or crisp terminal recordings that cannot run inside the offline browser sandbox | Headless Blender CGI & **matchmoved 3D insertion**, Manim explainers, Playwright/Puppeteer SaaS & online-map capture, VHS terminal demos, algorithmic audio stems |
| **Seam 3 · Proxy / Pre-Design → Diffusion (`canvas.json` / `execution`)** | Needs organic realism, human performance, lighting/atmosphere, or **matte + relight** while keeping camera/spatial geometry locked | Asset Bibles & 2x2/3x3 storyboard grids, Blender/Three.js/3DGS blockout proxies or CV depth/pose streams wired as Media Nodes into `image-generation.v1` / `video-generation.v1` (or local ComfyUI) |
| **Seam 4 · Signal analysis → `hypit nle` batch edits** | Timing, cuts, masks, or motion trajectories should be computed from real audio/video evidence rather than eyeballed manually | **Music-structure & beat-synced auto-edits**, silence cutting, word-timed shared-style captions, dense point/face-tracked `<animate type="vec2">` reframing & callouts |

**Do not over-code what NLE already composites natively on GPU:**
- Multi-card 3D perspective staging & camera moves → SVML `<space>` + `<camera>/<shot>` + `<rig>`.
- Track mattes, video-inside-text, or portrait cutouts → offscreen `<signal>` + `<picture-input>` (`@hypit.motion/motion-fine#media-matte`) or `<mask kind="picture">`.
- **Unifying mixed-paradigm footage** (Blender + Diffusion + 3DGS + Three.js + Playwright + HTML): converge everything in `timeline.svml` with shared `<parameter-record>` color grades / `.cube` LUTs (`@hypit.color/color-fine#grade`), physical `<motion-blur>`, and separated `<bus>` audio mixing with sidechain ducking (`@hypit.audio/audio-fine#audio-duck`).

---

## 3. Frontier Diffusion Strategies (Control First, Not Prompt Lottery)

Check active model modes and reference limits via `hypit execution catalog <vendor/model>`
before designing a graph. Four control patterns outperform blind text-to-video:

1. **Pre-Design Before Shooting (Asset Bible / Turnaround Sheets):**
   - Lock recurring people, props, and hero sets first with `image-generation.v1` — generate clean
     multi-angle character turnarounds and location/prop sheets, or stage rough 3D/sketch framing
     into `image-generation.v1` (`mode: "edit"`) to establish exact look-dev before any video call.
   - For exact recurring 3D products/props, a generated or authored `.glb` staged in Blender gives
     exact perspective plates for every angle.
2. **Single-Pass Storyboard Contact-Sheet Grids (2x2 / 3x3):**
   - When multiple shots share one character, wardrobe, and lighting setup, generating a high-res
     2x2 or 3x3 storyboard grid in **one** image-generation call keeps every panel inside the same
     latent lighting and identity context. Slice panels cleanly (e.g. via `sharp` / `magick`) into
     `assets/` (locally refining with `edit` if needed) and wire them as locked `firstFrame` /
     `lastFrame` / `referenceImages` anchors.
3. **3D Blockout / 3DGS Proxy → Neural Renderer (Know Where It Shines & Where It Hurts):**
   - **Use blockout / clay / 3DGS / depth proxies** when spatial layout, perspective, occlusion,
     camera choreography (dolly/orbit/crane), or multi-shot architectural persistence matters.
     Verify the cheap deterministic proxy first, then feed it via `referenceVideos` / `frames` /
     `edit` (or local Wan-VACE / LTX-2.5) so diffusion acts as a neural shader/relighter.
   - **Do NOT force rigid 3D mannequin proxies onto close-up human acting or subtle speech:** stiff
     3D puppets flatten facial performance and mismatched body proportions cause rubbery/morphed
     joints. For expressive human acting, drive with locked character stills + `referenceAudios` or
     a proportion-matched real performance reference video.
4. **Incremental `edit` / `extend` Over Blind Re-Rolls:**
   - Re-rolling an entire prompt to tweak one small detail often breaks the 90% that already worked.
     Prefer NLE fixes (reframe, 2.5D pose, masked grade, audio swap, overlay component) or
     model-supported `mode: "edit"` / `mode: "extend"` before regenerating from scratch.

---

## 4. Reference-to-Target Adaptation Boundaries

When the user asks to recreate or adapt an existing reference video (local file or URL downloaded
via `yt-dlp` to a scratch/reference directory):

1. **Keep reference truth and target truth strictly isolated:** never accidentally leak reference
   audio tracks, frames, watermarks, or copy into the target timeline unless the user explicitly
   asked to retain/edit that source footage.
2. **Preserve the function, then audit every recurrence of the old identity:** when swapping a
   person, brand, or product, trace *every* place the original identity appeared — voice, B-roll,
   held props, screen recordings, captions, jokes, and closing CTA — so no old identity bleeds
   through later in the piece.
3. **Separate "watching to understand" from "wiring into generation":** watching a reference tells
   you structure and pacing; do not blindly feed the whole reference video into `referenceVideos`.
   Trim and attach a reference excerpt only when its *temporal evolution* (performance rhythm,
   contact choreography, camera trajectory) cannot be expressed via stills/code — and clearly
   distinguish motion/behavior transfer (`references`) from strict source editing (`edit`).
4. **Never substitute a reference or old draft for new delivery:** finding an existing video on disk
   establishes available material, never completion of the requested work.

---

## 5. Non-Obvious Physical & Engineering Pitfalls

1. **Schema parameters, lean single-role references, and 1-hop discipline:**
   - Pass `aspectRatio`, `resolution`, `duration`, and `mode` in schema fields, never prose.
   - **Avoid multi-reference overload:** even when a model accepts 10–50 inputs, piling conflicting
     style images + videos + dense prose into one pass muddies the latent space. Give each wired
     reference one clear job (identity vs. camera/motion vs. lighting/world), and derive shots
     **1-hop** from authoritative parent assets instead of chaining `v1 → v2 → v3`.
2. **Hard-surface melting & occlusion amnesia:**
   - Even with 3D proxies, probabilistic video diffusion still melts crisp text, logos, dashboards,
     and intricate mechanical details across fast camera orbits or occlusions. Render exact hero
     surfaces and readable UI/typography with Blender, Three.js, Playwright, or NLE components.
3. **Speaking duration, B-roll audio & native co-generation (`generateAudio`):**
   - **Estimate spoken seconds before picking video `duration`:** roughly `3.5–4.5` Chinese chars/s or
     `2.2–2.8` English words/s so spoken lines fit cleanly without rushed delivery or clipped endings.
   - **Mute or remove unwanted B-roll source audio explicitly:** `media.materialize` pairs Picture +
     Audio `<present>` items whenever source footage has sound — a visual B-roll role does not mute
     its audio automatically. Strip/silence B-roll audio unless its sound belongs in the mix, and
     remember intentional silence is an expressive tool.
   - **Native audio-video co-generation vs. decoupled NLE sound:** keep native generated audio for
     organic foley/ambience when sync holds (bridging hard cuts with a subtle continuous ambience bed
     on its own `<bus>`, or splitting stems via BS-RoFormer/Demucs if cleanup is needed). For precise
     scripts, consistent recurring voices across shots, or tight pacing, decouple speech to
     `speech-generation.v1` (reuse one clean ~5s voice reference across `design`/`clone`, and separate
     spoken pronunciation from displayed caption spelling), pair with `sound-effect.v1` /
     `music-generation.v1`, and mix via `<bus>` + `@hypit.audio/audio-fine#audio-duck` sidechaining.
   - Never apply duration-eating visual transitions across adjacent speaking A-roll clips; use clean
     cuts or J/L-cuts on separated `<picture>` / `<audio>` tracks with `0.02s–0.06s` `<crossfade>`
     de-clicking.
4. **Alpha channels & editable overlays:**
   - Transparent PNG references never produce transparent AI video. To layer moving subjects over
     NLE graphics, either run accepted footage through `video-matting.v1` (or MatAnyone 2 for
     non-human/fine hair) and wire via `<signal>` / `<picture-input>` into
     `@hypit.motion/motion-fine#media-matte` (optionally relighting with IC-Light if background lighting
     differs strongly), or render native alpha from Blender / WebGPU / Playwright (`--alpha straight`).
   - Leave clean framing room in generated footage for captions, callouts, and charts; never bake
     editable text into diffusion pixels.
5. **Cross-OS portable fonts, CJK/Latin stacks & Emoji:**
   - Locate real standalone weight files (`.ttf` / `.otf` / `.woff2`) — e.g. macOS
     `/Library/Fonts` & `~/Library/Fonts`, Windows `%WINDIR%\Fonts`, Linux `fc-list` — and import
     into `assets/fonts/` (`hypit asset import`) so renders stay identical across machines.
   - The renderer disables synthetic bold/italic (supply real weight files), `.ttc`/`.otc`
     collections have no face selector (use standalone faces), and fallback stack order sets
     mixed Latin/CJK glyph shaping (check visual weight balance on actual lines, not just numeric
     `fontWeight`). For Emoji, include an explicit Emoji font in the stack and use explicit Unicode
     presentation sequences (e.g. `☎️`) when Emoji form is intended.
   - Share subtitle styling across all cues with one `<parameter-record>`
     (`symbol: "caption"`, `group: "style"`).

---

## 6. Fix at the Owning Fact

After inspecting rendered frames and deliverables (see [Review & Delivery](contracts/review-and-delivery.md)),
always repair the actual owner instead of layering workarounds:

| Review finding | Fix owner |
| --- | --- |
| Story arc, paradigm choice, or visual cohesion is wrong | Rethink plan, paradigm split, or timeline structure |
| Spoken timing, cut rhythm, or audio balance is wrong | `timeline.svml` (`hypit nle edit-timeline` / `nle mix-and-shared`) or `speech-generation.v1` |
| Camera path, staging, or CGI geometry is wrong | Fix external proxy / Blender / Three.js script → re-import (`media.replace` or re-run downstream node) |
| Diffusion look-dev, identity, or action misses | Tighten `canvas.json` references / contact-sheet anchor / `edit` pass → `canvas wait` → `media.replace` |
| Layout, 2.5D pose, matte, grade, or keyframe curve is wrong | `hypit nle patch-items` / `nle animate` / `nle mix-and-shared` (`item.patch`, `<signal>`, `<animate>`, `<parameter-record>`) |
| Reusable visual system or shader cannot express the design | Edit local `components/<slug>/` (`hypit component write`) → `hypit component inspect --mode check` |
