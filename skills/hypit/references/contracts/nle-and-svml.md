# NLE, SVML & Timeline Editing

`timeline.svml` is the canonical, directly editable NLE document of a project. All `hypit nle`
commands target canonical `timeline.svml` directly (no file-path argument). Every edit runs
through `NleProjectService` (single-writer, revisioned, undoable, and pushed live to Studio via SSE).

---

## 1. Core NLE & SVML Invariants

- **Separated `<picture>` and `<audio>` domains inside every `<composition>`**:
  - `<picture width="..." height="..." color-space?="srgb|linear-srgb">` owns Z-ordered layers (universal `<track id="..." enabled="true">`, coaxial
    `<stack isolate="false|true">`, and shared 3D `<space>` with optional `<camera>/<shot>`),
    Composition-local offscreen `<signal>` tracks, null `<rig>/<xform>` transform tracks, and
    Picture `<transition>` relations. `<composition>` also owns optional shared time-varying `<val>` channels.
  - Any Picture Track outside `<space>` holds either disjoint Picture `<present>` items (`media`
    — including `rate="0/1"` freeze frames — `component`, nested `composition`) or disjoint multi-process `<adjust>` items —
    never both on the same Track.
  - `<audio>` owns order-independent Audio `<track>`s (with `gain`, `pan`, primary `bus`, parallel
    `<send>` taps, and Track `<process>` chains), Composition-local `<bus>` DAGs converging to
    `master`, and first-class acoustic `<crossfade>` relations (`equal-power` default, or `linear`).
  - Audiovisual clips or nested compositions materialize as a paired Picture `<present>` + Audio
    `<present>` linked by an ordinary `<group>`. Trim edges remain independent for J/L-cuts.
- **Exact rational time**: all item starts, durations, keyframes, and speed maps use exact
  rationals (`numerator/denominator`, e.g. `24000/1001`, `3/2`). Never rely on lossy float drift.
- **Stage-1 `<frame>` vs Stage-3 `<transform>`, null rigs & motion blur**:
  - `<frame width height fit content-x? content-y? crop-left? crop-top? crop-right? crop-bottom?>` defines Stage-1
    source cropping and fitting into the item's local `[0, width] × [0, height]` texture-processing frame before
    item `processes[]` (`fill` | `contain` | `cover`).
  - Optional Stage-3 `<transform>` places that processed frame in parent Composition space around `anchor-x` /
    `anchor-y` (default `0.5`) without resampling frame size: `x`, `y`, `z`, `scale-x`, `scale-y`, `mirrored`,
    three-axis 2.5D/3D rotations `rotation-x` (pitch), `rotation-y` (yaw), `rotation-z` (roll), anchor-centered
    `perspective` (positive logical pixels, default `1200`), `backface-visible` (`true` default), and optional
    `parent="<rig-id>"` referencing a Composition-local `<rig>` null transform track.
  - First-class physical-shutter motion blur `<motion-blur shutter-angle="180" anchor="centered" />`
    attaches directly to Picture `<present>`, isolated `<stack>`, `<space>`, and
    `NleComponentSceneLayer`; shutter sample count scales deterministically with delivery `quality`
    (`draft` / `standard` / `high`), and static items fold to zero overhead.
- **Zero implicit ghost processes**: clips carry no automatic default color grade or audio filter.
  Apply `@hypit.color/color-fine`, `@hypit.motion/motion-fine`, or `@hypit.audio/audio-fine` explicitly.
- **Picture routing, mattes, and masks (zero cross-item visual ID coupling)**:
  - Layer clipping / knockout / one-matte-many-layers use `blend-mode` (`source-atop`,
    `stencil-alpha`, `silhouette-alpha`, `stencil-luma`, `silhouette-luma`, plus standard & HSL
    modes) scoped by an isolated `<stack isolate="true">` or nested `<composition>`.
  - Named live Picture inputs (`<picture-input name="..." source="signal|media|composition">`)
    attach to any Picture `<process>`, `<adjust>`, `<component>`, or `<transition>`. Use an
    offscreen `<signal>` track when feeding a timed track, clip, or component into a matte or
    shader port (e.g. `@hypit.motion/motion-fine#media-matte`).
  - Ordered layer clipping uses `<process>` (`@hypit.motion/motion-fine#mask` or `media-matte`) so you
    control stacking order relative to `border`, `shadow`, and `blur`.
  - Localized effect selection (Power Window / frosted glass card / selective grade) uses a
    self-contained `<mask kind="path|picture">` child directly on Picture `<process>`, `<adjust>`,
    isolated `<stack>`, or `<space>`.

---

## 2. Introspect Before Editing (`hypit nle inspect` & `hypit component`)

Always read exact IDs, tracks, revisions, and installed offerings before editing:

```sh
hypit nle inspect --json                                   # Overview: compositions, tracks, items, revision
hypit nle inspect --composition <id> --at 4.5 --json       # Exact active picture/audio stack & screenBounds at 4.5s (or f:108)
hypit nle inspect --item <id> --compact --json             # Item layout, 2.5D pose, crop, processes, bounds
hypit nle inspect --track <id> --json                      # Track items & transitions
hypit nle inspect --mode mix --json                        # Audio tracks, buses, sends, sidechains, crossfades
hypit nle inspect --mode svml                              # Read-only serialized timeline.svml XML
hypit component inspect --json                             # Installed local & adopted official offerings + reconstructions
hypit component inspect <pkg#offering> --compact --json    # Offering uses, assetSlots, animatablePaths, shared groups
hypit nle validate --json                                  # Full structural + component + operator + animation + Picture + Audio compile check
```

Omit `--compact` on `nle inspect --item` or `component inspect` when you need full parameter values
or the full parameter/inspector schema.

---

## 3. Atomic Incremental Edits (9 Orthogonal NLE Batch Commands)

All timeline mutations run through 9 orthogonal atomic batch commands (8 non-destructive + 1
destructive `remove`, mirrored 1:1 as `nle_*` MCP tools). Each call runs all operations in order on
one working snapshot, creates **one consolidated Undo step** in this caller's isolated history,
validates everything before writing through to `timeline.svml`, and pushes live updates to Studio:

| CLI command (`hypit nle ...`) / MCP tool | Semantic operations covered (69 total — zero `project.transact`) |
| --- | --- |
| `compositions` / `nle_compositions` | `project.update`, `composition.{select,create,update,move,compound,duplicate,make-unique,explode}` |
| `structure` / `nle_structure` | `track.{create,update}`, `timeline.track-reorder`, `picture-container.{create,update}`, `camera-shot.{create,update}`, `rig-item.{create,update}` |
| `place` / `nle_place` | `media.{materialize,drop,place-on-new-tracks,freeze}`, `component.materialize` (with `sourceSize`/`sourceDuration`/`sourceTime`), `adjust.materialize`, `composition.materialize` |
| `edit-timeline` / `nle_edit_timeline` | `timeline.{trim,ripple-trim,slip,roll,slide,retime,rate-stretch,speed-curve,split,drop,close-gap}`, `media.replace`, `attributes.paste` |
| `patch-items` / `nle_patch_items` | `item.patch` (`frame`, `transform`, `motionBlur`, `opacity`, `blendMode`, `sourceTime`, `sourceWindow`, `sourceDuration`, `posterize`, `reconstruction`, `sourceSize`, `gain`, `pan`, `audioStream`, `parameters`, `parameterRefs`, `assets`, `pictureInputs`, `mask`) |
| `effects` / `nle_effects` | `process.{materialize,update,move,timing}`, `transition.{materialize,replace,update}`, `crossfade.{add,update}` |
| `animate` / `nle_animate` | `val.{create,update}`, `animate.set` |
| `mix-and-shared` / `nle_mix_and_shared` | `audio-bus.{create,update}`, `parameter-record.{create,update}`, `group.{link,unlink}` |
| `remove` / `nle_remove` `[destructive]` | `composition.remove`, `track.remove`, `picture-container.remove`, `timeline.{remove,ripple-remove}`, `process.remove`, `transition.remove`, `crossfade.remove`, `val.remove`, `animate.remove`, `audio-bus.remove`, `parameter-record.remove` |

Query the exact closed JSON Schema for any command offline whenever needed:

```sh
hypit nle place --schema
hypit nle patch-items --schema
hypit nle effects --schema
```

### Accepted Input Shapes & Value Syntax

- **Input shapes**: a single op `{ "kind": ... }`, an array `[ op1, op2 ]`, or an envelope
  `{ "composition"?: "<id>", "operations": [ ... ] }` passed via `--input <ops.json|->` (or the
  `operations` array in MCP). Omit `composition` to target the root composition automatically (a fresh
  project's root composition ID is derived from the project name, not hardcoded `"main"` — read exact
  IDs via `hypit nle inspect --json`).
- **Time values**: seconds number (`1.5`, `-0.25`), rational string (`"1/2"`), frame string
  (`"f:45"`), or exact `{ "ticks": "3", "timeBase": { "numerator": 1, "denominator": 2 } }`. Frame
  literals use the project `editRate` active at that step in the batch.
- **Rate values**: numeric speed (`0.5`, `1.5`), rational string (`"24000/1001"`), or exact
  `{ "numerator": 1, "denominator": 5 }`.
- **Path values**: `NleAnimatedPath` objects or SVML path strings such as
  `"0.1,0.1;0.9,0.1;0.9,0.9;Z"`.
- **Safety flags** include `--dry-run` to preflight large batches and `--if-revision <rev>` for
  optimistic concurrency (address-level conflict control).
- **Undo and redo** with `hypit nle history undo|redo` write through to `timeline.svml`. CLI calls share
  the `cli` history by default. To isolate conversations, set the `HYPIT_HISTORY_KEY` environment variable
  to a unique value per conversation. Reuse it for every edit, undo and redo. History lasts only as long
  as the Host retains it.

### High-Frequency Operation Families

1. **Timeline editing**: `timeline.trim`, `timeline.ripple-trim`, `timeline.slip`, `timeline.roll`,
   `timeline.slide`, `timeline.rate-stretch`, `timeline.retime`, `timeline.speed-curve`,
   `timeline.split`, `timeline.close-gap`, `timeline.drop`, `media.freeze` (`timeline.remove` and
   `timeline.ripple-remove` run via `hypit nle remove` / `nle_remove`).
   - *High-FPS slow motion*: inspect `averageFrameRate` via `hypit asset inspect`, then apply exact
     `timeline.retime` (`rate = editRate / sourceAvgFps`, e.g. `"24/120"` → `"1/5"`). Never mutate
     the media manifest's timebase.
2. **Replace & copy**: `media.replace` (swaps media while preserving frame/transform/processes/transitions),
   `attributes.paste` (copies selected `frame`, `transform`, `motionBlur`, `opacity`, `blendMode`,
   `pictureProcesses`, `audioProcesses`, `retime` across clips).
3. **Materialization**: `media.materialize`, `component.materialize` (supports caller-supplied `id`,
   `parameterRefs`, `replaceParameters`, `assets`, `pictureInputs`, `frame`, and `transform`),
   `adjust.materialize`, `composition.materialize`.
   - Bind project assets and live picture ports directly via `assets` and `pictureInputs` on
     materialize operations or `item.patch` / `process.update`.
4. **Item, Process, Animation & Transition**:
   - `item.patch` supports **partial `frame` and `transform` merges** (pass only changed fields such as
     `frame: { fit: "cover", cropLeft: 0.1 }` or `transform: { rotationY: -12, perspective: 1200, parent: "rig-1" }`,
     or `null` to clear an optional field), `motionBlur` (`{ "shutterAngle"?: 1..360, "anchor"?: "centered"|"trailing"|"leading" }`
     or `null`), plus `opacity`, `blendMode`, `gain`, `pan`, `audioStream`, deep-merged
     `parameters`, `parameterRefs`, `assets`, `pictureInputs`, and `mask`.
   - `animate.set` (and `animate.remove` via `hypit nle remove`) author keyframe, shared `<val ref>`, or 3D→2D `project-space` `<animate>` tracks
     on any supported target (`item`, `component`, `process`, `mask`, `stack`, `stack-process`, `stack-mask`, `space`,
     `space-mask`, `transition`, `track`, `track-process`, `track-send`, `bus`, `bus-process`, `bus-send`), with
     end-anchored times (`"edge": "end"` with negative offsets such as `-0.4`). Shared `<val>` channels use
     `val.create|update` (and `val.remove` via `hypit nle remove`).
   - Unified `process.materialize` / `update` / `move` (targeting `items`, isolated `stack`, `audio-track`,
     or `audio-bus` via `target: { kind, ... }`, with `pictureInputs`, `mask`, and `busInputs` directly on the op) plus
     `process.timing` and `transition.materialize` / `replace` / `update` (Picture-only; pair
     Audio cuts explicitly via `crossfade.add`; remove entities via `hypit nle remove` / `nle_remove`).
   - **Offering ID vs. symbol**: `*.materialize` ops take the **catalog offering ID** from
     `hypit component inspect` / `hypit component inspect <pkg#offering>` (which also reports exact
     `uses`, e.g. `audio-duck`, `audio-eq-vocal`, `caption-outline`, `grade`, `dissolve`), whereas
     `<parameter-record>` binds to the underlying `{ "package", "symbol" }` (e.g. `"symbol": "caption"`).
5. **Tracks, containers, rigs & 3D spaces**: `track.create|update` (`trackKind: "picture" | "audio" | "signal" | "rig"`),
   `picture-container.create|update` (`containerKind: "stack" | "space"`),
   `camera-shot.create|update`, `rig-item.create|update` (remove tracks, containers, shots, or xforms via `hypit nle remove`).
   Query `hypit nle structure --schema` or `hypit nle remove --schema` for exact fields.
6. **Audio mixing**: `crossfade.add|update`, `track.create|update` (`gain`, `pan`,
   `audioBus`, `sends`), `audio-bus.create|update`, and unified `process.materialize|update|move`
   targeting `audio-track` / `audio-bus` (bind sidechains via `busInputs: { "sidechain": "dialogue" }`; remove via `hypit nle remove`).
7. **Project, Composition & shared styles**:
   - `project.update` edits project `name`, `rootComposition`, and **`editRate`** (e.g.
     `{ "kind": "project.update", "editRate": 24 }`). Later frame literals in the same batch use
     the updated `editRate`.
   - `composition.create|update|move|select|compound|duplicate|make-unique|explode`
     (`composition.update` edits `name`, `width`, `height`, and `colorSpace`: `"srgb" | "linear-srgb"` — e.g.
     `{ "kind": "composition.update", "width": 1080, "height": 1920, "colorSpace": "linear-srgb" }`; remove via `hypit nle remove`).
   - `group.link|unlink` and `parameter-record.create|update` (`hypit nle mix-and-shared`; remove via `hypit nle remove`).

### Example Atomic Batches (Place Clip, Grade, Sidechain Music Bus)

```sh
# Adopt needed core Pack components into <project>/components/packs/<packId>/ once per project:
hypit pack adopt hypit.color --component color-fine
hypit pack adopt hypit.audio --component audio-fine

hypit nle place --input - <<'EOF'
[{ "kind": "media.materialize", "id": "shot-1", "media": "assets/takes/take-1.mp4", "at": 0 }]
EOF

hypit nle mix-and-shared --input - <<'EOF'
[
  { "kind": "audio-bus.create", "id": "dialogue", "name": "Dialogue" },
  { "kind": "audio-bus.create", "id": "music", "name": "Music" },
  { "kind": "audio-bus.update", "bus": "music", "gain": 0.45 }
]
EOF

hypit nle effects --dry-run --input - <<'EOF'
[
  { "kind": "process.materialize", "id": "grade-1", "package": "@hypit.color/color-fine", "offering": "grade",
    "target": { "kind": "items", "items": ["shot-1"] }, "parameters": { "exposure": 0.15, "contrast": 0.1 } },
  { "kind": "process.materialize", "id": "duck-1", "target": { "kind": "audio-bus", "bus": "music" },
    "package": "@hypit.audio/audio-fine", "offering": "audio-duck",
    "parameters": { "thresholdDb": -32, "ratio": 8, "attackMs": 25, "releaseMs": 450 },
    "busInputs": { "sidechain": "dialogue" } }
]
EOF
```

---

## 4. Keyframe Automation (`<animate>`) & Shared `<parameter-record>`

- `<animate property="..." ...>` supports local keyframes (`type?`, `loop?`, `auto-orient?`), shared Composition
  `<val>` channel references (`ref`, `component?`, `scale?`, `offset?`, `min?`, `max?`), and deterministic 3D→2D
  point projection (`project-space`, `project-target|project-rig`, `project-point?`), attaching uniformly to
  Picture `<present>` (`position`/`x`/`y`/`z`, `size`/`width`/`height`, `content`/`contentX`/`contentY`,
  `cropLeft`/`cropTop`/`cropRight`/`cropBottom`, `anchor`/`anchorX`/`anchorY`, `scale`/`scaleX`/`scaleY`,
  `rotationX`, `rotationY`, `rotationZ`, `perspective`, `opacity`), Audio `<present>` (`gain`, `pan`), `<component>`,
  `<process>` (scoped to `active-start`/`active-end` when set), `<adjust>`, `<mask>`
  (`paths.<id>.path`, `paths.<id>.opacity`, `feather`, `expansion`, `opacity`), `<stack>`,
  `<space>`, `<shot>`, `<xform>`, `<transition>`, Audio `<track>`, `<bus>`, and `<send>`.
- Supported types: `number` (default), `vec2` (with spatial Bezier `in-tangent`/`out-tangent`,
  arc-length uniform speed, `roving="true"` waypoints, and `auto-orient="true"` on `position`
  adding tangent angle onto `rotationZ`), `vec3`, `color` (perceptual OKLab), `boolean`, `string`,
  and `path` (cubic Bezier morphing).
- **Single-authority rule with `<parameter-record>`**: when an item references a shared
  `<parameter-record>` (e.g. a shared caption style across 40 subtitle cues via `parameterRefs`),
  keys owned by that record cannot be duplicated in local `parameters` or targeted by local
  `<animate>`. Edit the shared record once to restyle every cue atomically.

---

## 5. Programmatic Bulk Builds (Timed Captions & Data-Driven Timelines)

Never rewrite `timeline.svml` directly or scaffold `node_modules` just to generate repetitive items.
For large structured edits (dozens of word-timed subtitles from `transcription.v1`, beat-synced
cuts, or data-driven lower thirds), create the shared record via `hypit nle mix-and-shared` and
pipe the generated cue operations array straight into `hypit nle place --input -`.

Caption contract for `@hypit.text/text-fine` (`symbol: "caption"`, offerings `caption`, `caption-outline`,
`caption-pill`, `caption-pop`, `caption-wipe`):
- `parameters.caption` accepts **only** `{ "parts": [...], "timings": { ... } }`; each part may carry optional `"attributes": [{ "name": "...", "value": ... }]` matched by `style.attributeFaces` for per-word typography overrides.
- Any part carrying `"segment"` **must not contain whitespace** — put spaces in separate plain
  parts without `"segment"` (e.g. `{ "text": "Build", "segment": "u1" }, { "text": " " }, { "text": "faster", "segment": "u2" }`).
- `<frame fit="contain">` acts as a safe bounding box for captions: text lays out 1:1 at its authored `fontSizePx` and shrinks proportionally only when overflowing the frame.
- When using `parameterRefs` + `replaceParameters: true`, supply the complete `style` object in the
  shared `<parameter-record>` (`group: "style"`), and pass only `"caption"` in each cue's local
  `parameters`.

```sh
hypit pack adopt hypit.text --component text-fine

hypit nle mix-and-shared --input - <<'EOF'
[{
  "kind": "parameter-record.create",
  "id": "caption-style",
  "name": "Main Captions",
  "component": { "package": "@hypit.text/text-fine", "symbol": "caption" },
  "group": "style",
  "parameters": {
    "style": {
      "motionRate": { "numerator": 30, "denominator": 1 },
      "typography": { "fonts": ["system-ui", "sans-serif"], "fontSizePx": 58, "fontWeight": 800, "lineHeight": 1.15, "letterSpacingPx": 0 },
      "textAlign": "center",
      "color": "#ffffff",
      "outlineColor": "#0a0d14",
      "outlineWidth": 3.2
    }
  }
}]
EOF

hypit nle place --dry-run --input - <<'EOF'
[{
  "kind": "component.materialize",
  "id": "sub-1",
  "package": "@hypit.text/text-fine",
  "offering": "caption-outline",
  "at": 0.4,
  "duration": 1.8,
  "parameterRefs": ["caption-style"],
  "replaceParameters": true,
  "parameters": {
    "caption": {
      "parts": [
        { "text": "Build", "segment": "u1" },
        { "text": " " },
        { "text": "faster", "segment": "u2" }
      ],
      "timings": {
        "u1": {
          "start": { "ticks": "0", "timeBase": { "numerator": 1, "denominator": 1 } },
          "end": { "ticks": "8", "timeBase": { "numerator": 1, "denominator": 10 } }
        },
        "u2": {
          "start": { "ticks": "8", "timeBase": { "numerator": 1, "denominator": 10 } },
          "end": { "ticks": "18", "timeBase": { "numerator": 1, "denominator": 10 } }
        }
      }
    }
  }
}]
EOF
```

All generated items commit in one validated, single-Undo transaction and appear immediately in Studio.
