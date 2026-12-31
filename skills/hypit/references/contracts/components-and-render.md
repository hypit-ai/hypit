# Project Components & WebGPU Render Boundaries

Writing a component, sticker, shape, filter, effect, or custom scene under `<project>/components/`
is ordinary video production. `ProjectComponentService` discovers, bundles (via `esbuild`), bridges
`@hypit/sdk` (and `@hypit/*`), and hot-reloads everything with **zero `node_modules/`**.

---

## 1. Reuse Built-In Components & Remote Packs First

Before writing custom code, inspect what is already in `<project>/components/`. Every new project
is automatically seeded with **47 built-in components** organized into 6 category folders (editable in
place):

- **Typography (`typography/`)**: `typography/text` (flow/point/path text, `timeline: "text"`) and
  `typography/caption` (timed highlighted captions, offerings `default`, `outline`, `pill`, `pop`,
  `wipe`, GPU sprite atlas + shared `<parameter-record>` style)
- **Elements (`elements/`)**: `elements/hypit-logo` and `elements/shape` (`timeline: "stamp"`,
  offerings `rectangle`/`circle`/`capsule`/etc., `path` morphing, `Trim Paths`, `Repeater`)
- **Color & Cinema Optics (`color/`)**: `color/grade` (8-section GPU color grading + `.cube` LUT
  slot), `color/bloom`, `color/halation`, `color/anamorphic-flare`, `color/depth-fog`,
  `color/depth-grade`
- **Motion, Styles & Effects (`effects/`)**: spatial styles (`effects/rounding`, `effects/border`,
  `effects/shadow`, `effects/mask`, `effects/media-matte` via `p.picture()`), clip animations
  (`effects/wipe-animation`, `effects/perspective-flight`), and GPU effects (`effects/blur`,
  `effects/directional-blur`, `effects/radial-blur`, `effects/zoom-blur`, `effects/bokeh-blur`,
  `effects/anisotropic-bokeh`, `effects/chromatic`, `effects/lens-distortion`,
  `effects/film-gate-weave`, `effects/motion-tile`, `effects/pixelate`, `effects/pixel-motion-blur`,
  `effects/echo`, `effects/trail-feedback`)
- **Transitions (`transitions/`)**: Picture transitions (`transitions/dissolve`, `transitions/wipe`,
  `transitions/optical-morph`)
- **Audio DSP (`audio/`)**: `audio/gain`, `audio/filter`, `audio/eq`, `audio/channel-map`,
  `audio/compressor`, `audio/limiter`, `audio/deesser`, `audio/reverb`, `audio/delay`, `audio/pitch`,
  `audio/denoise`, `audio/loudness`, and bus sidechain `audio/duck`
- **Community Packs**: [start a project from a Pack](pack-authoring.md#download-and-use).
  Its components and assets are ordinary editable project files. When reusing a component in
  another project, copy its dependencies too and preserve relative paths.

---

## 2. Project Component Layout, Offerings & SDK (`@hypit/sdk`)

Every component in `<project>/components/` is addressed by its portable relative path under
`components/` (1–6 `/`-separated segments, each matching `/^[a-z0-9][a-z0-9._-]{0,63}$/`):
1. **Organization folders**: any directory without `index.{ts,tsx,js,mjs}` (and without `offerings/`
   or `scene.*`/`client.*`) is traversed recursively as a folder (`components/color/`,
   `components/my-pack/`). Studio renders these folders read-only and flattens each contained
   component's offerings directly inside its parent folder.
2. **Single file**: `components/callout-badge.tsx` or `components/brand/callout-badge.ts` → addressed
   as `callout-badge` or `brand/callout-badge`.
3. **Folder bundle**: `components/<path>/{index.ts, scene.ts?, offerings/<id>.json?}` → recursion
   stops as soon as `index.{ts,tsx,js,mjs}` is found; `index.ts` runs in Node preparation; optional
   `scene.ts` (or `client.ts`) is bundled independently for the browser (`platform: "browser"`, ESM)
   into `.hypit/cache/components/.../client.mjs` and exposed to `index.ts` via `clientModule()`
   (supporting multi-file local TS imports and third-party libraries like `three` via an optional
   project `package.json`, with full hot-reload on edits).
4. **Offerings & optional covers (`components/<path>/offerings/`)**: each `<id>.json` declares an
   instantiable preset (`title`, `description?`, `parameters?`, `assets?`, `duration?`, `timing?`,
   `poster?`, `motion?`) with optional sibling cover files (`<id>.webp|.png|.jpg|.jpeg` poster and
   `<id>.mp4|.webm` hover motion preview). `title` and `description` carry their own languages in the
   JSON: a plain string, or a locale map such as `{ "en": "Circle", "zh-CN": "圆形" }` (at least one
   language; shown as current language → English → first available). The component's in-code
   `localization` table only names parameters, options and the component itself. A component without
   `offerings/` automatically synthesizes one `default` offering named after the component.

Import from `@hypit/sdk` (bridged automatically by `ProjectComponentService`):
- Builders: `defineComponent`, `defineProcess`, `defineTransition`, and localization `msg` (each
  component module default-exports one builder; its component ID comes from its filename/folder name).
- `defineComponent` declares `timeline?: "card" | "text" | "stamp"` (default `"card"`, independent of canvas `placement`; `"bar"` is exclusive to `<adjust>`); `timeline: "text"` requires `readText: (props) => string`.
- `defineProcess` declares `scopes`: Picture processes accept `("item" | "adjust")[]` (default `["item"]`, optional `duration` when `"adjust"` is included); Audio processes accept `("item" | "track" | "bus")[]`.
- Orthogonal schema primitives `p.*` (generate types, defaults, validation, Inspector UI, asset
  slots, and picture input ports):
  - Scalars: `p.text`, `p.multiline`, `p.number` (`min`, `max`, `step`, `unit`, `slider`, `animatable`),
    `p.boolean` (`animatable`), `p.select` (`display: "segments"`, `animatable`), `p.color` (`animatable`),
    `p.time` (`unit: "frames"`, `positive`), `p.timeRange`
  - Composites: `p.vec2` (`prefixes`, `animatable`), `p.path` (cubic Bezier, `animatable`)
  - Assets, Pictures & Fonts:
    - `p.asset({ label, kinds?, required?, defaultAsset? })` (`kinds`: `"video" | "image" | "audio" | "lut" | "font" | "lottie" | "model-3d" | "data"`) — wires SVML `<asset-input>` and resolves in `render({ assets })` as a typed `SdkBoundAsset` (`asMediaInput`, `asDependency(id?)`, `readBytes()`, `readText()`, `readJson()`, `asLut(amount?)`, `asFont(options?)`). `defaultAsset` and an Offering's `assets` values are project asset paths written exactly as in `timeline.svml` (for example `assets/fonts/title.ttf`).
    - `p.picture({ label, required?, defaultFit?, space?: "frame" | "source" })` — declares a named
      live timeline Picture input port (SVML `<picture-input>`), readable via `render({ pictures })`
      as `{ bound, defaultFit, space, sourceSize? }`. Not allowed on audio processes; port names
      cannot be `"signal"`, `"outgoing"`, `"incoming"`, or collide with asset slots.
    - `p.font({ label, defaultAssets?, fallback? })` — unified project font `<asset-input>` slots plus pure system font families.
  - Containers: `p.group({ label, collapsed?, shared?, flat?, fields })` (strictly 2-layer parameter tree; `shared: true` declares a root-level `<parameter-record>` subtree that atomically hosts both its value fields and its `<asset-input>` slots), `p.list({ label, item, default?, minItems? })`,
    `p.variant({ label, default, options, display? })`

Always validate and inspect declared offerings, placement `uses`, asset slots, and animatable
parameter paths after editing:

```sh
hypit component inspect [<name>] --mode check
hypit component inspect --json
hypit component inspect <name>[#<offering>] --compact --json  # Uses, assetSlots, animatablePaths, shared groups
hypit component inspect <name>[#<offering>] --json            # Adds parameterSchema, default parameters & inspector
hypit component read components/<name>.ts                     # Read source strictly inside <project>/components/
hypit component write components/<name>.ts --file ./draft.ts  # Write & hot-compile inside <project>/components/
```

### Studio Editability & Cross-Project Sharing

- **Expose real directorial choices, not implementation debris:** parameterize what an editor will
  actually revise in Hypit Studio (copy, brand accent colors, media slots via `p.asset`, shared
  styles via `shared: true`, and key motion intensity) rather than hardcoding text into HTML or
  cluttering the Inspector with internal pixel offsets and debug flags.
- **Name authored objects for humans:** give meaningful `name` labels to tracks, items, Canvas
  nodes, `<bus>` lanes, and `<parameter-record>` presets (e.g. `"Opening Hook"`, `"Dialogue"`,
  `"Main Captions"`) instead of leaving raw machine IDs.
- **Reuse or share a local component across projects:** because `components/<slug>/` is pure
  zero-`node_modules` source, copy the folder directly into another project's `components/` for
  instant hot-reload. Bind all external media, fonts, LUTs, 3D models, Lottie files, and JSON data
  through `p.asset` (using `defaultAsset` when packaging companion files in a Pack) so every asset is
  tracked transparently by `ProjectAssetService`, and mirror any optional `package.json` browser
  libraries (such as `three`) into the destination project.

---

## 3. Choosing the Right Visual Backend (WebGPU / WGSL)

All preview, segment caching, and export run through one unified **WebGPU / WGSL** GPU pipeline
where every frame is a pure function of exact rational time `t`:

| Scenario | Backend | Contract & why |
| --- | --- | --- |
| Rich text, captions, lower thirds, badges, tables, static/light 2D cards, charts | **`canvas` (`OffscreenCanvas` 2D + `temporal: "static"` or GPU Sprite Atlas)** | Return `{ region, visual: { kind: "canvas", outset?, temporal: { mode: "static" }, data?, setup } }`. Worker-native `OffscreenCanvas` 2D / `Path2D` with `FontFace` font loading, quantized-density GPU caching, `render() === false` skip-upload, and `atlas()`/`draw(time, ctx)` GPU sprite quads. |
| Card/board/layout combining static 2D UI with live video/image slots, rounding, shadows, 2.5D motion, nested isolation groups, or offscreen shader inputs | **`scene` (`NleComponentScene`)** | Return `{ kind: "scene", region, layers, motionBlur? }`. Layer content kinds: `media`, `canvas`, `shader`, or nested `group` (`isolate` defaults to `true`). Supports per-layer `rect`, `fit`, `clip`, `blendMode`, `opacity`, `offscreen`, `layerInputs` (downstream `canvas`/`shader` layers sample earlier layers' GPU textures), `spatial`, `motionBlur`, `processes`, and `controls`. Static `canvas` layers rasterize once; live video & 2.5D/3D run on GPU. |
| Curved 3D video folding, 3D mockups, particles, Lottie, Canvas2D/WebGL procedural graphics | **`canvas` (`PictureCanvasVisual` / `scene.ts`)** | Worker-native `OffscreenCanvas` uploaded zero-readback via `copyExternalImageToTexture`. Use `clientModule()` in `index.ts` (available on components, picture processes, and picture transitions) to bind bundled `scene.ts` (`dependencies: [client.dependency]`, `prepare: client.prepare`, `setup: client.setup`) — or inline string `setup` for tiny Canvas2D leaves. `scene.ts` exports optional `async function prepare(data, context)` and default `(canvas, data, context) => renderFn \| { seek?, render?, atlas?, draw?, captureState?, restoreState?, dispose? }`. Read live media/upstream signals via `context.input(name)`, static images via `context.loadImage(id)` (`Promise<ImageBitmap>`), and bound project assets via `assets.<slot>.asDependency(id)` + `context.resource(id)`. Declare `temporal`: `static` \| `pure` \| `seekable` \| `sequential`. Active WebGL/WebGPU contexts are governed under a strict budget with automatic eviction outside active windows. |
| Color grading, 3D LUTs, blur, border, shadow, rounding, vector/channel masks, dissolves, custom GPU FX | **WebGPU Kernel Primitives & WGSL Shaders** | Prefer first-class renderer-neutral IR primitives (`rgbTransfer`, `spatial` with 4×4 2.5D pose & `clipRadius`, `blur`, `border`, `shadow`, `dissolve`, `pathMask`, `mediaMatte`, `temporal`) over hand-written shaders. Custom `shader` passes author **WGSL** with optional `precision: "rgba16f"` for unclamped float16 intermediate math. |

---

## 4. `canvas-leaf` Hard Rules & Worker-Native Contract

Treat `canvas-leaf` as an **isolated, offline, deterministic Worker-native `OffscreenCanvas` surface**:

### Four Mandatory Rules
1. **Compute deterministic logical `region` and separate visual `outset`**: compute `region: { x, y, width, height }`
   deterministically in Stage 1 `render()` (using `sourceSize` or `frame` when provided) so alignment,
   selection, and `fit="contain"` stay stable. Declare `outset: { top, right, bottom, left }` whenever
   shadows, strokes, glows, or overshoot extend past `region`, and offset drawing inside `setup` by
   `ctx.outset.left` / `ctx.outset.top`.
2. **Choose the narrowest `temporal` mode**: set `temporal: { mode: "static" }` for constant graphics
   (cached once per quantized density), return `false` from `render()` when step-animated visuals have
   not changed, use `atlas()` + `draw(time, ctx)` for word/card sprite motion (supports fractional shutter
   subframes with zero re-rasterization), and reserve `sequential` (`preroll` + `checkpointable: true`)
   for stateful simulations.
3. **Declare all local fonts, images, and bundles explicitly**: bind project assets via `p.asset` / `p.font`
   and convert them via `assets.<slot>.asFont()` / `assets.<slot>.asDependency(id)` (loaded into
   `self.fonts`, `context.loadImage(id)` → `ImageBitmap`, or `context.resource(id)`). Never fetch
   external network URLs at render time.
4. **Stay strictly Worker-safe and frame-deterministic**: drive every frame purely from `(time, density, ctx)`
   without `window`, `document`, `requestAnimationFrame`, `setInterval`, or `Date.now()`.

---

## 5. Pure-Code Asset & Picture Input Contract

- **Never bundle audiovisual media inside a component package or hardcode remote URLs.**
- Use **`p.asset({ label, kinds: ["video", "image"] })`** (or `lut` / `font` / `lottie` / `model-3d`
  / `data`) for static project asset bindings (`<asset-input>`), and render a clean placeholder when
  unbound.
- Use **`p.picture({ label, defaultFit?, space? })`** when an operator or component consumes a live
  timeline Picture input (`<picture-input>` routed from an offscreen `<signal>` track, `<media>`
  including `rate="0/1"` freeze frames, or nested `<composition>`). Check `pictures.<port>.bound` before referencing the
  port in `mediaMatte` or shader `inputs`.
- Every declared `NlePictureMediaInput` (`{ media, timing?: { mode: "sync"|"loop"|"hold", offset?, speed? }, fit? }`)
  lowers automatically to standard GPU `image`/`video` IR nodes — inheriting WebCodecs decoding,
  color/rotation CST normalization, proxy substitution, and content-addressed cache fingerprints.
- Components never receive external NLE timeline duration; NLE pre-compiles attached `<animate>`
  tracks before preparation (`animated.compilePictureParams()`).

---

## 6. Custom WGSL Shader Contract (`shader` Passes)

When built-in kernel primitives (`blur`, `border`, `shadow`, `dissolve`, `pathMask`, `mediaMatte`,
`rgbTransfer`, `spatial`, `temporal`) are not enough, author a WGSL fragment pass:

```wgsl
struct Params {
  u_intensity: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let px = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  // Built-in uniforms on `b`: b.u_region, b.u_reference, b.u_resolution, b.u_time, b.u_frame, b.u_source_time
  // User uniforms on `u` (auto-packed from `struct Params`): u.u_intensity
  // Declared texture inputs (via pass.inputs) sample with `samp` via textureSampleLevel(...)
  return vec4<f32>(px.rgb * mix(1.0, 1.25, u.u_intensity), px.a);
}
```

- Supported `struct Params` types: `f32`, `i32`, `u32`, `vec2f`/`vec2<f32>`, `vec3f`/`vec3<f32>`,
  `vec4f`/`vec4<f32>`, `mat3x3f`/`mat3x3<f32>`, `mat4x4f`/`mat4x4<f32>`.
- Set `precision: "rgba16f"` on a pass (or shader program) whenever multi-pass math needs unclamped
  or >8-bit intermediate precision.

---

## 7. Working Minimal Examples

### A. Static OffscreenCanvas Component (`components/callout-badge.ts`)

```ts
import { defineComponent, p } from "@hypit/sdk";

export default defineComponent({
  title: "Callout Badge",
  timeline: "card",
  duration: 3,
  sourceTime: () => ({ kind: "constant" }),
  props: {
    label: p.text({ label: "Label", default: "KEY INSIGHT" }),
    accent: p.color({ label: "Accent", default: "#78ff18" }),
  },
  render: ({ props, sourceSize }) => {
    const width = sourceSize?.width ?? 420;
    const height = sourceSize?.height ?? 84;
    return {
      region: { x: 0, y: 0, width, height },
      visual: {
        kind: "canvas",
        temporal: { mode: "static" },
        outset: { top: 16, right: 20, bottom: 24, left: 20 },
        data: { label: props.label, accent: props.accent, width, height },
        setup: `
          const ctx = canvas.getContext("2d");
          return (_time, density, rctx) => {
            const padL = rctx.outset.left, padT = rctx.outset.top;
            ctx.setTransform(density, 0, 0, density, 0, 0);
            ctx.clearRect(0, 0, canvas.width / density, canvas.height / density);
            ctx.save();
            ctx.translate(padL, padT);
            ctx.shadowColor = "rgba(0,0,0,0.45)";
            ctx.shadowBlur = 24;
            ctx.shadowOffsetY = 10;
            ctx.beginPath();
            ctx.roundRect(1, 1, data.width - 2, data.height - 2, data.height / 2);
            ctx.fillStyle = "#111111";
            ctx.fill();
            ctx.shadowColor = "transparent";
            ctx.lineWidth = 2;
            ctx.strokeStyle = data.accent;
            ctx.stroke();
            ctx.fillStyle = "#ffffff";
            ctx.font = "700 28px sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(data.label, data.width / 2, data.height / 2);
            ctx.restore();
          };
        `,
      },
    };
  },
});
```

### B. Hybrid Static Canvas + Live Video Slot Scene (`components/video-card.ts`)

```ts
import { defineComponent, p, type NleComponentSceneLayer } from "@hypit/sdk";

export default defineComponent({
  title: "Video Card",
  timeline: "card",
  duration: 5,
  sourceTime: () => ({ kind: "timed" }),
  props: {
    caption: p.text({ label: "Caption", default: "LIVE DEMO" }),
    clip: p.asset({ label: "Clip", kinds: ["image", "video"] }),
  },
  render: ({ props, assets, sourceSize }) => {
    const width = sourceSize?.width ?? 640;
    const height = sourceSize?.height ?? 420;
    const clipInput = assets.clip?.asMediaInput({ fit: "cover", timing: { mode: "loop" } });
    const layers: NleComponentSceneLayer[] = [
      {
        id: "frame",
        content: {
          kind: "canvas",
          visual: {
            kind: "canvas",
            temporal: { mode: "static" },
            data: { caption: props.caption, width, height },
            setup: `
              const ctx = canvas.getContext("2d");
              return (_time, density) => {
                ctx.setTransform(density, 0, 0, density, 0, 0);
                ctx.clearRect(0, 0, data.width, data.height);
                ctx.beginPath();
                ctx.roundRect(0.5, 0.5, data.width - 1, data.height - 1, 20);
                ctx.fillStyle = "#151518";
                ctx.fill();
                ctx.strokeStyle = "rgba(255,255,255,0.14)";
                ctx.lineWidth = 1;
                ctx.stroke();
                ctx.fillStyle = "#ffffff";
                ctx.font = "600 22px sans-serif";
                ctx.textBaseline = "bottom";
                ctx.fillText(data.caption, 20, data.height - 16);
              };
            `,
          },
        },
      },
      ...(clipInput !== undefined ? [{
        id: "video-slot",
        rect: { x: 16, y: 16, width: width - 32, height: height - 76 },
        fit: "cover" as const,
        content: { kind: "media" as const, input: clipInput },
        processes: [{ spatial: { state: { clip: "reference" as const, clipRadius: 12 } } }],
      }] : []),
    ];
    return { kind: "scene", region: { x: 0, y: 0, width, height }, layers };
  },
});
```

### C. Folder Canvas Component with `clientModule()` and `p.asset` (`components/sweep-card/{index.ts, scene.ts}`)

```ts
// components/sweep-card/index.ts
import { defineComponent, p } from "@hypit/sdk";

export default defineComponent({
  title: "Sweep Card",
  timeline: "card",
  duration: 4,
  sourceTime: () => ({ kind: "timed" }),
  props: {
    bg: p.color({ label: "Background", default: "#102040" }),
    palette: p.asset({ label: "Palette JSON", kinds: ["data"] }),
  },
  render: ({ props, assets, clientModule }) => {
    const client = clientModule();
    const palette = assets.palette?.asDependency("palette");
    return {
      region: { x: 0, y: 0, width: 640, height: 360 },
      visual: {
        kind: "canvas",
        temporal: { mode: "pure" }, // or { mode: "sequential", preroll: ..., checkpointable: true }
        dependencies: [client.dependency, ...(palette ? [palette.dependency] : [])],
        data: { bg: props.bg, hasPalette: palette !== undefined },
        prepare: client.prepare,
        setup: client.setup,
      },
    };
  },
});
```

```ts
// components/sweep-card/scene.ts (bundled as browser ESM; may import ./helpers.js or npm packages like three)
export async function prepare(data: { hasPalette: boolean }, context: { resource(id: string): string }) {
  if (!data.hasPalette) return { accent: "#78ff18" };
  const res = await fetch(context.resource("palette"));
  return await res.json() as { accent: string };
}

export default function createScene(
  canvas: OffscreenCanvas,
  data: { bg: string },
  context: { prepared?: { accent?: string }; input?(name: string): CanvasImageSource | null },
) {
  const ctx = canvas.getContext("2d")!;
  const accent = context.prepared?.accent ?? "#78ff18";
  // For `temporal.mode === "sequential"`, return `{ seek(time), render(time), captureState?(), restoreState?(s), dispose?() }`.
  return (time: { ticks: string; timeBase: { numerator: number; denominator: number } }) => {
    const sec = (Number(time.ticks) * time.timeBase.numerator) / time.timeBase.denominator;
    ctx.fillStyle = data.bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = accent;
    ctx.fillRect(Math.round(((sec * 240) % (canvas.width - 80))), 60, 80, canvas.height - 120);
  };
}
```

### D. Custom WGSL Picture Process Operator (`components/rgb-shift.ts`)

```ts
import { defineProcess, p } from "@hypit/sdk";

const fragment = `
struct Params {
  u_offset: f32,
  u_intensity: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let base = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  let dx = vec2<f32>(u.u_offset / max(b.u_region.z, 1.0), 0.0);
  let r = textureSampleLevel(u_signal, samp, clamp(in.uv + dx, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).r;
  let bCh = textureSampleLevel(u_signal, samp, clamp(in.uv - dx, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).b;
  return mix(base, vec4<f32>(r, base.g, bCh, base.a), clamp(u.u_intensity, 0.0, 1.0));
}`;

export default defineProcess({
  title: "RGB Shift",
  medium: "picture",
  props: {
    offset: p.number({ label: "Offset", default: 10, min: 0, max: 60, unit: "px", slider: true, animatable: true }),
    intensity: p.number({ label: "Intensity", default: 100, min: 0, max: 100, unit: "%", slider: true, animatable: true }),
  },
  render: ({ props, animated }) => ({
    ...(animated.any ? { controls: ["time"] } : {}),
    shader: {
      passes: [{ id: "rgb-shift", fragment, inputs: { u_signal: "signal" } }],
      uniforms: { u_offset: props.offset, u_intensity: props.intensity / 100 },
      ...(animated.any ? {
        animatedParams: animated.compilePictureParams(),
        uniformBindings: {
          ...(animated.has("offset") ? { u_offset: { param: "offset" } } : {}),
          ...(animated.has("intensity") ? { u_intensity: { param: "intensity", scale: 0.01 } } : {}),
        },
      } : {}),
    },
  }),
});
```
