# SVML

SVML is the XML-like persistent spelling of one `NleProject`. The TypeScript `NleProject` value is the semantic
schema; the SVML Reader, serializer, Project validator and delivery compiler must agree on every persisted fact.

SVML is data, not an evaluator. It contains no imports, variables, functions, conditions, loops, package code,
renderer program, execution request or editor state. Explicit callers (Studio, CLI, Agents, or project scripts)
mutate accepted SVML through `NleProjectService`, and reopening, editing and lowering SVML never reruns any external script.

## Closed project structure, open package values

NLE owns the finite structure that every direct edit needs: Compositions, shared time-varying Value Channels (`<val>`), separated Picture and Audio domains,
Tracks, Stacks, 3D Spaces, Null Rig Tracks, Camera Tracks, Items, exact time, Picture Stage-1 framing & Stage-3 transforms, Processes, multi-process
Adjusts, Picture Transitions, Audio Buses, Audio Crossfades, Groups and explicit references. Installed packages own
Component and Operator behavior. SVML stores package-owned behavior as an unversioned package symbol plus a closed JSON object.

SVML expresses only document structure and runtime capability facts (Picture vs Audio domain, attachment kind,
scope and exact time). Product shelf categories, subcategories, catalog cards and visual copy live strictly
downstream in Catalog/Studio layers and never appear in SVML.

“Closed JSON” means JSON-compatible data with an object at its root. Nested objects, arrays, strings, finite numbers,
booleans and `null` are allowed. Functions, `undefined`, non-finite numbers, cyclic objects and runtime handles are not.
The package validates the fields and meaning of its values; NLE preserves the value without interpreting its paths.

This is the extension seam. A new Component, filter, transform, animation, caption style or audio treatment can define
a new closed value without adding an SVML element. Adopted official Pack components (`components/packs/<packId>/<slug>/`),
local project components (`components/`), and optional `package.json` + lockfile provide the active package code, so package
names and symbols in SVML are unversioned.

## XML subset

The current Reader accepts:

- one optional XML declaration;
- elements and quoted attributes;
- text with XML entities;
- comments;
- the elements and attributes listed below.

It does not accept DTDs, processing instructions after the XML declaration, namespaces, CDATA or mixed domain markup.
Unknown elements and attributes fail structurally. Comments and formatting are not NLE facts; serialization produces
canonical indentation and does not preserve them.

All ids use the current NLE identity grammar and are unique in the scope enforced by the Project validator. References
name current Project objects directly. There are no query, expression or fallback references.

## Root and Composition domains

```xml
<svml id="edit" name="Main edit" root="main">
  <composition id="main" name="Main">
    <picture width="1920" height="1080">
      <!-- picture tracks and transitions -->
    </picture>
    <audio>
      <!-- audio tracks, buses and crossfades (omitted when empty) -->
    </audio>
    <!-- edit groups spanning picture and/or audio items -->
  </composition>
</svml>
```

| Element | Required attributes | Optional attributes | Children |
| --- | --- | --- | --- |
| `svml` | `id`, `name`, `root` | `edit-rate` | `parameter-record`, `composition` |
| `parameter-record` | `id`, `name`, `package`, `symbol`, `group` | `target` (`component` \| `operator`) | one `parameters`, zero or more `asset-input` |
| `composition` | `id`, `name` | none | zero or more `val`, one `picture`, zero or one `audio`, zero or more `group` |
| `val` | `id` | `name`, `type`, `loop` | one or more `keyframe` |
| `picture` | `width`, `height` | `color-space` (`srgb` \| `linear-srgb`), `display-transform` (`standard` \| `filmic` \| `agx`) | `track`, `stack`, `space`, `signal`, `rig`, `transition` |
| `audio` | none | none | `track`, `bus`, `crossfade` |
| `picture > track` | `id`, `enabled` | `name` | `present`, `adjust` |
| `picture > stack` | `id`, `enabled`, `isolate` | `name`, `opacity` (`isolate="true"`), `blend-mode` (`isolate="true"`) | optional `transform`, `clip`, `motion-blur`, `animate`, `mask`, `process`, nested `track` / `stack` / `space` |
| `picture > space` | `id`, `enabled` | `name`, `opacity`, `blend-mode` | optional `camera`, `motion-blur`, `animate`, `mask`, child `track` |
| `space > camera` | `id`, `enabled` | `name` | `shot` |
| `picture > signal` | `id`, `enabled` | `name` | `present` |
| `picture > rig` | `id`, `enabled` | `name` | `xform` |
| `audio > track` | `id`, `enabled` | `name`, `bus`, `gain`, `pan` | `animate`, `send`, `process`, `present` |
| `bus` | `id`, `name`, `enabled` | `gain`, `pan`, `to` | `animate`, `send`, `process` |
| `send` | `to` | `gain` | `animate` |

`root` references one Project-owned Composition. Sibling `composition` elements are listed in authored order.
Root selection and nested Composition references resolve by ID. `edit-rate` is a positive rational frame grid such as
`24000/1001`, defaulting to `30/1`. It is shared by all Compositions. Item times stay exact and delivery has its own rate.

Picture and Audio live in separate domain blocks inside each `<composition>`:

- `<val id="..." name?="..." type?="..." loop?="...">` declares optional Composition-local shared time-varying value
  channels evaluated on the Composition clock and consumable by both Picture and Audio `<animate ref="...">` bindings.
- `<picture width="..." height="..." color-space?="srgb|linear-srgb" display-transform?="standard|filmic|agx">` defines the positive, unit-neutral Picture canvas
  and owns Z-ordered Picture layers (`<track>`, recursive coaxial `<stack isolate="false|true">`, and shared 3D `<space>`
  containers ordered bottom-to-top to define paint order), optional offscreen Picture `<signal>` tracks (Composition-local
  auxiliary Picture buses that never enter main Z-order compositing or extend programme duration), optional Null `<rig>`
  transform carrier tracks (Composition-local 4×4 transform timelines that emit no pixels and never extend programme
  duration), and Picture `<transition>` relations (on both main Tracks outside `<space>` and `<signal>` tracks). Optional
  `color-space` defaults to `srgb` (omitted on canonical serialization, `uint8` compositing); setting
  `color-space="linear-srgb"` opts the Composition into full-pipeline `rgba16float` linear-light compositing (retaining
  `> 1.0` HDR energy through blurs, shutters, bloom, halation, and additive/HDR blends before encoding back to BT.709/sRGB at delivery).
  Optional `display-transform` defaults to `standard` (omitted on canonical serialization); when `color-space="linear-srgb"`,
  setting `display-transform="filmic"` (mid-gray anchored ACES fit) or `display-transform="agx"` (canonical Blender 4 / AgX inset-log2-outset
  view transform) applies cinematic highlight roll-off and chroma desaturation once at root display/delivery exit (nested sub-compositions
  never apply display transform prematurely).
  When a nested `<composition>` differs in `color-space` from its parent (via `<present source="composition">` or
  `<picture-input source="composition">`), delivery lowering inserts a transparent boundary conversion automatically
  with no additional SVML syntax.
- `<audio>` is optional (omitted on canonical serialization when it has no Tracks, Buses or Crossfades) and owns Audio
  `<track>` elements (which mix independently of order), Composition-local `<bus>` nodes and `<crossfade>` relations.
- `<group>` lives at the `<composition>` level because an Edit Group may link Picture and Audio Items across both domains.

Each Item reserves its half-open time window within its Track. Windows on one Track are disjoint, including disabled
Items. `enabled` on a Track or Item selects whether it participates in the active programme rather than deleting or
disturbing timeline placement. An accepted edit removes a previously occupied Track that becomes empty in the same
transaction. Until that edit commits, all commands in the transaction can still refer to the Track.

The active programme ends at the latest enabled Present (on an enabled Track) with direct Picture or Audio output.
Adjust windows apply inside the active programme. The edit range reaches the end of the last authored Item (including
disabled Tracks, disabled Items and Adjusts).

Picture Tracks are universal ordered layers (`<track id="..." name?="..." enabled="true">`) with no `role` attribute.
Any Picture Track outside `<space>` holds either disjoint Picture `<present>` items (Media, Composition,
or Component) or disjoint `<adjust>` items — never both on the same Track. The authored Picture Track order determines
paint order and the signal available to each `<adjust>`. Audio Tracks also carry no `role` attribute. A Track `name` is
an optional user label; an unnamed Track is presented by its derived Track kind (Picture / Adjustment / Audio
Track label) in the reader's locale.

## Picture Present Items

Every Picture `<present>` lives directly inside `<picture><track>`, owns exact Programme placement, one source child,
one `<source-time>`, one Stage-1 `<frame>`, optional Stage-3 `<transform>`, and optional compositing attributes,
`<motion-blur />`, `<animate>` tracks and ordered Picture `<process>` children:

```xml
<present id="take-v" name="Take" source="media"
         start="0/1" duration="10/1" enabled="true"
         opacity="0.85" blend-mode="screen">
  <media path="assets/take.mp4">
    <reconstruction package="@hypit.motion/motion-fine" symbol="frame-blend">
      <parameters>{}</parameters>
    </reconstruction>
  </media>
  <source-time>
    <linear target-start="0/1" target-end="10/1"
            source-start="0/1" rate="1/1" />
  </source-time>
  <frame width="1920" height="1080" fit="cover"
         content-x="0.5" content-y="0.5" crop-left="0.25" />
  <transform x="0" y="0" anchor-x="0.5" anchor-y="0.5" rotation-z="15" />
  <motion-blur shutter-angle="180" />
  <animate property="opacity">
    <keyframe at="0/1" value="0" easing="ease-out" />
    <keyframe at="1/2" value="1" />
    <keyframe edge="end" at="-1/2" value="1" easing="ease-in" />
    <keyframe edge="end" at="0/1" value="0" />
  </animate>
  <!-- ordered picture process elements -->
</present>
```

| Element | Required attributes | Optional attributes | Children |
| --- | --- | --- | --- |
| `picture > track > present` | `id`, `source`, `start`, `duration`, `enabled` | `name`, `opacity`, `blend-mode` | one source child, `source-time`, `frame`, optional `transform`, `motion-blur`, `animate`, `process` |
| `frame` | `width`, `height`, `fit` | `content-x`, `content-y`, `crop-left`, `crop-top`, `crop-right`, `crop-bottom` | none |
| `transform` (`present`) | none | `x`, `y`, `z`, `scale-x`, `scale-y`, `rotation-x`, `rotation-y`, `rotation-z`, `perspective`, `backface-visible`, `mirrored`, `anchor-x`, `anchor-y`, `parent` | none |
| `transform` (`stack`) | none | `x`, `y`, `z`, `scale-x`, `scale-y`, `scale-z`, `rotation-x`, `rotation-y`, `rotation-z`, `anchor-x`, `anchor-y`, `perspective`, `parent` | none |
| `motion-blur` | none | `shutter-angle`, `anchor` | none |
| `media` (Picture) | `path` | none | optional `reconstruction` |
| `component` | `package`, `symbol` | `source-width`, `source-height`, `source-duration` | `parameters`, `parameter-ref`, `asset-input`, `picture-input`, `animate` |
| `composition` inside a Present | `ref` | none | none |

The `source` attribute on a Picture `<present>` selects exactly one shape:

- `media`: one `<media>` child (with optional `<reconstruction>`) on a Picture Track (or `<signal>` track). Freeze-frames use the same
  `source="media"` shape with a single unwrapped `rate="0/1"` `<linear>` `<source-time>` piece holding the target video sample;
- `component`: one `<component>` child (carrying `<parameters>`, plus zero or more `<parameter-ref>`, `<asset-input>`,
  `<picture-input>` and open-parameter `<animate>` children) on a Picture Track (or any `<signal>` track);
- `composition`: one `<composition ref="..." />` child on a Picture Track (or `<signal>` track), reading only the child Composition's
  Picture output. Audiovisual Media and Compositions are placed as a Picture Present and an Audio Present linked by an
  ordinary `<group>`.

Media paths are portable project-root-relative paths. Opening SVML does not inspect the target Media Asset.
A Composition occurrence references a sibling definition by id; definitions are reusable and cycles are invalid.

### Picture compositing, Stage-1 framing (`<frame>`) and Stage-3 placement (`<transform>`)

Picture `<present>` supports optional first-class compositing attributes: `opacity` (a finite number in `[0, 1]`,
default `1`) and `blend-mode` (`normal`, `multiply`, `screen`, `overlay`, `darken`, `lighten`, `add`, `difference`,
`soft-light`, `hard-light`, `hue`, `saturation`, `color`, `luminosity`, `source-atop`, `stencil-alpha`,
`silhouette-alpha`, `stencil-luma`, `silhouette-luma`; default `normal`). Nested `<composition>` occurrences isolate
their internal compositing group so non-normal blend modes inside a child Composition never leak onto tracks in the
parent Composition. Default values are omitted on canonical serialization.

Picture Present evaluation cleanly separates **Stage 1 (source framing before local `processes[]`)** from **Stage 3
(parent-space placement after local `processes[]`)**:

- **`<frame>` (Stage 1 — pre-process local framing)**: declares explicit positive `width` and `height` defining the
  Item's local `[0, width] × [0, height]` texture-processing frame, `fit` (`fill`, `contain`, or `cover`), optional
  normalized focal coordinates `content-x` and `content-y` (default `0.5`), and optional source crop insets
  `crop-left`, `crop-top`, `crop-right`, and `crop-bottom` (fractions in `[0, 1)` of the original displayed Source;
  opposing insets must sum to less than one, default `0`). Crop selects a sub-rectangle of the original Source
  (display interpretation for Media, published Picture extent for a Component or nested Composition) before `fit` fits
  it into `[0, width] × [0, height]`; `cover` clips the fitted Picture at the frame edges before local `processes[]`.
  Source Space-Time (`source-width`, `source-height`, `source-duration`, Media resolution, and nested Composition
  canvas size) remains strictly static, while external Stage-1 framing (`width`/`height`/`size`,
  `contentX`/`contentY`/`content`, `cropLeft`/`cropTop`/`cropRight`/`cropBottom`) and Stage-3 pivot
  (`anchorX`/`anchorY`/`anchor`) may be animated on Picture `<present>` purely on the GPU.
- **`<transform>` (Stage 3 — post-process parent placement, optional)**: maps the local `[0, width] × [0, height]`
  frame (after all Item `processes[]`) into parent Composition coordinates. Every attribute is optional and omitted
  when default — and the entire `<transform>` element is omitted on canonical serialization when all attributes are at
  their identity defaults: translation `x`, `y`, and depth `z` (finite logical pixels, default `0`), scale `scale-x`
  and `scale-y` (positive finite scale factors about the anchor, default `1`), normalized frame pivot `anchor-x` and
  `anchor-y` (default `0.5`), `mirrored="true"` (reversing the local X axis), three-axis rotations `rotation-x` (signed
  pitch degrees, default `0`), `rotation-y` (signed yaw degrees, default `0`), and `rotation-z` (clockwise roll degrees
  normalized to `[0°, 360)`), anchor-centered `perspective` (positive logical pixels, default `1200`),
  `backface-visible` (`true` default; when `false`, hides the layer whenever its 2.5D/3D plane faces away from the
  viewer), and optional `parent` (static acyclic reference to a `<rig>` track ID in the same Composition, composing
  $M_{\text{world}}(t) = M_{\text{parent}}(t) \cdot M_{\text{local}}(t)$). When `z`, `rotation-x`, and `rotation-y` are
  zero, `parent` is unset, and `backface-visible` is `true`, placement reduces identically to 2D affine projection with
  zero overhead. New Media and nested Composition Picture materialization use a centered frame with the selected Source
  aspect and `fit="fill"` (plus optional centering `<transform>` when offset from `(0, 0)`) when no explicit frame is
  supplied.

An optional `<motion-blur />` child declares physical rotary shutter motion blur for the Present, integrating its
spatial transforms, 2.5D pose, item Processes and Component motion across each output frame's exposure window before
compositing with `blend-mode`. Optional `shutter-angle` is a finite number in `(0, 360]` degrees (default `180`,
omitted on canonical serialization — representing a `shutter-angle / 360` fraction of one output frame interval,
invariant across delivery frame rates); optional `anchor` is `centered` (default, omitted canonically), `trailing`,
or `leading`. Omitting `<motion-blur />` disables physical shutter blur. Numerical integration sample count is a
compilation/delivery quality parameter and never appears in SVML.

Within an exposure, animation controls and timed Component visuals follow the source-time mapping through
each enclosing Composition. Two holds separated by a jump contribute only the sampled poses. A continuous
move between the same two frame centres can also contribute intermediate poses. Reverse playback and loops
retain the selected side of a time boundary. Previewing an isolated frame uses the same exposure interval
as rendering that frame in sequence. Preview quality can reduce the number of samples.

The frame centre selects active items, decoded video frames and sequential Component state. A moving video
plane can blur from its animated placement. Motion recorded inside that video requires its own reconstruction
data. A shutter on a Composition reference integrates its layers together, with one outer shutter schedule for
the group. Separate shutters on sibling items integrate each item before the siblings are composited.

### Component parameters and Asset inputs

```xml
<present id="board" source="component" start="2/1" duration="6/1" enabled="true">
  <component package="@hypit/ranking-board" symbol="tier-board">
    <parameters>{"entries":[{"id":"first","tier":"s"}]}</parameters>
    <asset-input name="entries.first.media" path="assets/first.png" />
  </component>
  <source-time>
    <linear target-start="0/1" target-end="6/1" source-start="0/1" rate="1/1" />
  </source-time>
  <frame width="1680" height="920" fit="contain" />
  <transform x="120" y="80" />
</present>
```

`<parameters>` contains the closed local parameters for this occurrence. `<asset-input>` maps one package-owned
input name to one project-relative Asset path managed by `ProjectAssetService` (bare audiovisual files,
`.cube` LUTs, fonts, Lottie JSON, 3D models or data files). Input names are unique within an occurrence.
Typography font stacks combine ordered project font `<asset-input>` slots (such as `style.font`, `style.font.1`, ...)
with system font family names stored in `<parameters>`.

Optional source-side envelope attributes on `<component>`—`source-width` with `source-height` (positive logical source
dimensions, supplied together) and `source-duration` (positive exact seconds rational)—declare the Component's own
source canvas and source clock before NLE applies Stage-1 `<frame>` cropping/fitting or `<source-time>` retiming. They
never leak retimed Item duration or cropped frame dimensions into the Component.

| Element | Required attributes | Optional attributes | Content |
| --- | --- | --- | --- |
| `asset-input` | `name`, `path` | none | empty |
| `parameter-ref` | `ref` | none | empty |

A component definition or operator authoring declaration uses a strict two-layer parameter tree: top-level instance-private
fields plus zero or more named second-layer parameter subtrees (`group` IDs such as `style`, `grade`, `eq`, or `compressor`)
that may be marked shareable. A root-level `<parameter-record>` atomically hosts one shareable subtree (`target="component"`,
the default, or `target="operator"`), storing both that subtree's value JSON (`<parameters>`) and any subtree-local
`<asset-input>` bindings (whose relative slot names project to `"<group>.<slot>"` on the referencing host). Each
`parameter-ref` names a matching record for the same component or operator symbol. For components, processes, adjusts and
transitions alike, each referenced group has one source for an occurrence: referencing a record for group `S` is mutually
exclusive with local `parameters[S]`, local `<asset-input name="S.*">`, and local `<animate property="S.*">` on the same
occurrence. Record names are unique within the target symbol and group. References use the record ID.

## Audio Present Items

Every Audio `<present>` lives directly inside `<audio><track>`, has `source="media"` or `source="composition"`, and
carries optional first-class mixing attributes `gain` (`>= 0`, default `1`) and `pan` (`[-1, 1]`, default `0`,
equal-power stereo panning; defaults omitted on canonical serialization), `<source-time>`, optional `<animate>` tracks
for `gain` and `pan`, and ordered Audio `<process>` children:

```xml
<present id="take-a" name="Take Audio" source="media"
         start="0/1" duration="10/1" enabled="true"
         gain="0.8" pan="-0.25">
  <media path="assets/take.mp4" />
  <source-time>
    <linear target-start="0/1" target-end="10/1"
            source-start="0/1" rate="1/1" />
  </source-time>
  <animate property="pan">
    <keyframe at="0/1" value="-1" easing="ease-in-out" />
    <keyframe at="2/1" value="1" />
  </animate>
  <!-- ordered audio process elements -->
</present>
```

| Element | Required attributes | Optional attributes | Children |
| --- | --- | --- | --- |
| `audio > track > present` | `id`, `source` (`media` \| `composition`), `start`, `duration`, `enabled` | `name`, `gain`, `pan` | `<media path="..." stream?="..." />` or `<composition ref="..." />`, `source-time`, `animate`, `process` |

An Audio `<media>` element may specify an optional non-negative integer `stream` attribute naming a container audio stream index recorded in the Media Asset's `audioStreams`; omitting `stream` reads the asset's default selected `audio` stream.

## Exact time mappings

Times use exact seconds rationals `numerator/denominator` with a positive denominator. A mapping contains ordered,
non-overlapping pieces within its target domain. An uncovered region, including an empty map, contributes no source sample.

```xml
<source-time>
  <linear target-start="0/1" target-end="2/1"
          source-start="4/1" rate="1/1" />
  <linear target-start="2/1" target-end="4/1"
          source-start="6/1" rate="-1/1" />
</source-time>
```

| Piece | Required attributes | Optional attributes |
| --- | --- | --- |
| `linear` | `target-start`, `target-end`, `source-start`, `rate` | both `wrap-start` and `wrap-end` |
| `cubic` | `target-start`, `target-end`, `source-start`, `source-control-1`, `source-control-2`, `source-end` | none |

A zero linear rate is a hold. A negative rate is reverse. Wrap bounds must be supplied together. Both `<source-time>`
and `<control-time>` accept an optional `posterize="num/den"` positive rational attribute (steps per second, e.g. `12/1`)
that stair-step quantizes the mapped clock in exact rational arithmetic. `source-time` maps Item-local visible time to
Media, Component or child-Composition time. `control-time` maps Item-local visible time to one package Operator's stable
Control domain.

A Composition Present can give `source-time` both `window-start` and `window-duration`. They store the visible
read offset and the full target extent of the authored mapping, respectively. The visible read has the Present's
`duration`, measured from `window-start`. With no explicit window the mapping spans the visible Item clock.
For example, a two-second Item with `window-start="1/1" window-duration="5/1"` reads the authored map over `[1, 3)`.
An extended clock may also include `window-boundaries`, an ordered comma-separated list of joins between the original
pieces and their outward continuations. These joins keep each read's audio processing phase independent.

## Unified Keyframe Animation (`<animate>`) and Shared Value Channels (`<val>`)

Optional `<animate property="..." ...>` elements define time-varying automation directly on any property-owning host
using one of three forms: **local keyframes** (`<keyframe>` children), **shared `<val>` channel reference** (`ref`),
or **deterministic 3D→2D point projection** (`project-space`):

- **Finite-duration hosts** (`edge="start"` default or `edge="end"` relative to host window duration):
  - Picture `<present>`: built-in scalar properties `x`, `y`, `z`, `width` (`> 0`), `height` (`> 0`), `scaleX`, `scaleY`, `anchorX`, `anchorY`, `contentX`, `contentY`, `cropLeft`, `cropTop`, `cropRight`, `cropBottom`, `rotationX`, `rotationY`, `rotationZ`, `perspective` (`>= 1`), `opacity`, plus coupled `vec2`/`vec3` `position` (mutually exclusive with `x`/`y`/`z`, optionally carrying `auto-orient="true"` to add the path tangent angle `atan2(dy, dx)` onto `rotationZ`), `vec2` `size` (`> 0`, mutually exclusive with `width`/`height`), `vec2` `scale` (`>= 0`, mutually exclusive with `scaleX`/`scaleY`), `vec2` `anchor` (mutually exclusive with `anchorX`/`anchorY`), and `vec2` `content` (mutually exclusive with `contentX`/`contentY`).
  - Picture `<adjust>`: built-in scalar property `opacity` (`[0, 1]`).
  - Null `<rig>` `<xform>`: built-in scalar properties `x`, `y`, `z`, `scaleX`, `scaleY`, `scaleZ`, `rotationX`, `rotationY`, `rotationZ`, plus coupled `vec2`/`vec3` `position` and `vec2`/`vec3` `scale`.
  - 3D `<space>` `<camera>` `<shot>`: built-in scalar properties `x`, `y`, `z`, `targetX`, `targetY`, `targetZ`, `fov` (`(0, 180)`), `roll`, `rotationX`, `rotationY`, `rotationZ`, plus coupled `vec3` `position` and `vec3` `target`.
  - Audio `<present>`: built-in scalar properties `gain` (`>= 0`, default `1`) and `pan` (`[-1, 1]`, default `0`).
  - `<component>`, `<process>` (item-scoped, adjust-scoped, or track/stack/bus-scoped with explicit `active-start`/`active-end`), `<transition>`: open dot-separated parameter paths validated by the owning package's schema (e.g. `radius`, `color`, `offset` or `offset.0`/`offset.1`, `hsl.range-1.hue`, `entries.wife.scale`).
  - `<mask>`: built-in effect mask properties (`paths.<id>.path`, `paths.<id>.opacity`, `feather`, `expansion`, `opacity`).
- **Composition-clock hosts** (`edge="start"` only, `at >= 0`):
  - `<composition>` `<val>`: shared named time-varying value channel (`type`: `number`, `vec2`, `vec3`, `color`, `boolean`, `string`, `path`; optional `loop`).
  - Picture `<stack>`: `x`, `y`, `z`, `position`, `scaleX`, `scaleY`, `scaleZ`, `scale`, `rotationX`, `rotationY`, `rotationZ` (plus `opacity` on `isolate="true"` stacks).
  - Picture `<space>`: `opacity`.
  - Audio `<track>` and `<bus>`: `gain`, `pan`.
  - `<send>`: `gain`.
  - Track-scoped, Stack-scoped and Bus-scoped `<process>` without `active-start`/`active-end`: open package parameter paths.

Each `<animate>` carries:
- `property`: dot-separated property path (segments `[A-Za-z0-9_-]+`); prefix conflicts (e.g. animating both `offset` and `offset.0` on the same host) are rejected structurally.
- **Form 1 — Local keyframes**: optional `type` (`number` default, `vec2`, `vec3`, `color` interpolated in OKLab, `boolean`/`string` discrete `hold`-only, or `path`), optional `loop` (`cycle`, `pingpong`, `offset`, `continue`), optional `auto-orient="true"` (only on Picture `<present>` `position`), and one or more `<keyframe>` children.
- **Form 2 — Shared `<val>` reference (`ref`)**: `<animate property="..." ref="<val-id>" type?="..." component?="x|y|z" scale?="..." offset?="..." min?="..." max?="..." auto-orient?="..." />` (no `<keyframe>` children). Samples the Composition-level `<val>` on the Composition clock, optionally extracts a scalar axis (`component="x|y|z"` from `vec2`/`vec3`), and applies a pure affine remap `clamp(v * scale + offset, min, max)`. Works identically across Picture and Audio hosts; `<val>` deletion is guarded while referenced.
- **Form 3 — 3D→2D point projection (`project-space`)**: `<animate property="..." project-space="<space-id>" project-target?="<item-id>" project-rig?="<rig-id>" project-point?="x,y,z" type?="vec2|number" component?="x|y" scale?="..." offset?="..." min?="..." max?="..." auto-orient?="..." />` (no `<keyframe>` children). Deterministically projects a local 3D point (default `0,0,0`) on a `<present>` inside `<space>` (`project-target`) or a Composition `<rig>` (`project-rig`) through `<space>`'s active `<camera>` onto 2D Composition canvas coordinates, driving `vec2` (`position`, operator `vec2` params) or scalar (`x`, `y`, operator `number` params via `component="x|y"`). When a projected `position`/`x`/`y` lies behind the camera near plane, the driven Picture `<present>` is deterministically hidden (`opacity: 0`). Self-references and projection cycles are rejected statically.

```xml
<val id="beat" name="Beat Pulse" type="number" loop="cycle">
  <keyframe at="0/1" value="0" easing="ease-out" />
  <keyframe at="1/2" value="1" easing="ease-in" />
  <keyframe at="1/1" value="0" />
</val>

<!-- Shared Picture + Audio binding -->
<animate property="opacity" ref="beat" scale="0.5" offset="0.5" min="0" max="1" />
<animate property="gain" ref="beat" scale="-0.5" offset="1" min="0" />

<!-- 3D-to-2D callout tracking -->
<animate property="position" type="vec2"
         project-space="stage-3d" project-target="card-a"
         project-point="120,0,0" offset="12,-16" />
```

Each `<keyframe>` carries exact rational `at`, typed `value`, optional `edge` (`start` default, or `end` on finite-duration hosts), and optional `easing` (`linear` default, `hold`, `ease`, `ease-in`, `ease-out`, `ease-in-out`, or `cubic-bezier(x1,y1,x2,y2)`). On `vec2` and `vec3` tracks, `<keyframe>` also supports:
- **Spatial Bezier handles**: optional relative `in-tangent` and `out-tangent` offsets (all-zero handles omitted on canonical serialization). Curved spans are reparameterized by cumulative arc length so temporal `easing` controls speed along the curve uniformly.
- **Roving keyframes**: interior waypoints may declare `roving="true"` instead of `at` (omitting `at`, `edge`, and `easing`; invalid on the first or last keyframe or immediately after a `hold` anchor). Roving waypoints have their timing derived automatically from arc length across the enclosing anchor-to-anchor span so velocity flows smoothly through the waypoint:

```xml
<animate property="position" type="vec2" auto-orient="true">
  <keyframe at="0/1" value="80,260" out-tangent="120,-220" easing="ease-in-out" />
  <keyframe roving="true" value="320,80" in-tangent="-100,0" out-tangent="100,0" />
  <keyframe edge="end" at="0/1" value="560,260" in-tangent="-120,-220" />
</animate>
```

`trim` shifts start-anchored keyframes while keeping end-anchored and roving keyframes pinned to their anchors; `split` preserves continuity across the cut on Picture `<present>`, Audio `<present>`, `<component>`, `<adjust>`, `<mask>`, and item `<process>` hosts (subdividing curved `vec2`/`vec3` Bezier segments with De Casteljau so path geometry matches seamlessly on both sides) while retaining start-anchoring on the left fragment and end-anchoring on the right fragment.

## Processes and Adjusts

A Process is ordered, occurrence-local use of one package Operator:

```xml
<process id="glow" package="@hypit.motion/motion-fine" symbol="blur" enabled="true"
         active-start="1/1" active-end="4/1">
  <parameters>{"radius":12}</parameters>
  <parameter-ref ref="shared-blur" />
  <asset-input name="mask" path="assets/mask.png" />
</process>
```

Its closed local parameters are stored in the `<parameters>` child. Optional `<parameter-ref>` children reference
`target="operator"` parameter records, optional `<asset-input>` children bind explicit Project Asset references
tracked by `indexNleProject`, and optional `<picture-input>` children bind live Picture signal inputs on Picture
Processes, Adjusts, Components, and Transitions. Optional `active-start` and `active-end` attributes (supplied together, inside
`[0, duration]` for Item Processes or `0 <= active-start < active-end` for Track/Bus Processes) define the Process's
active clock window: outside that interval the upstream signal passes through unchanged, while inside it both
`<animate>` (`at`, `edge="start"|"end"`) and `<control-time>` evaluate on `[0, active-end - active-start]`, and
trim/split edits slice `active-range`, `<control-time>`, and `<animate>` together against that window.

`<control-time>` is optional: static Operators omit it entirely (lowering supplies an identity control clock covering
the active interval). Animated Operators declare explicit pieces or edge alignment:

```xml
<control-time edge="end" duration="1/6" control-duration="1/4" />
```

`duration` measures the interval on the Present, and `control-duration` measures the complete Operator Control
domain. The example plays a quarter-second curve in the last sixth of a second of the Present. The curve holds at
its boundaries outside that interval. A short Present crops the curve at the free end. An explicit Process map may
also specify `control-duration` to retain the complete domain when a split preserves only part of the curve.
The explicit map may extend past the current Item end. Evaluation uses its visible portion, and retime preserves the
authored map.

An Adjust Item branches the Picture accumulated below its Track position ($B$), applies an ordered stack of one or
more Picture `<process>` children sequentially ($B \to P_1 \to \dots \to P_k$), and composites the final processed
result back over $B$ once using the Adjust's optional `blend-mode` (default `normal`), `opacity` (`[0, 1]`, default `1`,
animatable via `<animate property="opacity">`), and optional whole-Adjust `<mask>` ($\text{mix}(B, \text{blend}(B, P_k), \alpha \cdot M)$):

```xml
<adjust id="orton-look" name="Orton Glow"
        start="0/1" duration="10/1" enabled="true"
        opacity="0.35" blend-mode="screen">
  <animate property="opacity">
    <keyframe at="0/1" value="0" />
    <keyframe at="2/1" value="0.35" />
  </animate>
  <process id="p-blur" package="@hypit.motion/motion-fine" symbol="blur" enabled="true">
    <parameters>{"radius":18}</parameters>
  </process>
  <process id="p-grade" package="@hypit.color/color-fine" symbol="grade" enabled="true">
    <parameters>{"grade":{"exposure":1.2,"saturation":-0.05}}</parameters>
  </process>
</adjust>
```

An Adjust lives on any Picture Track outside `<space>`. Its active window is the intersection of
the Adjust interval and the programme. Each child `<process>` carries its own `parameters`, optional `parameter-ref`,
`asset-input`, `picture-input`, `mask`, `animate`, `active-start`/`active-end`, and `control-time` evaluated on the
Adjust's clock; splitting an Adjust slices its `opacity` animation, whole-Adjust `<mask>`, and every child `<process>`
together.

### Offscreen Picture Signal Tracks (`<signal>`) and `<picture-input>`

A `<picture>` block may declare zero or more Composition-local offscreen `<signal id="..." enabled="true">` tracks
(analogous to `<audio><bus>`). Each `<signal>` holds disjoint Picture `<present>` items (`media`,
`component`, or `composition`) and may participate in in-track `<transition>` relations on the same
Composition clock. Offscreen `<signal>` tracks never enter main Z-order compositing and never extend `programmeEnd` or
`sourceEnd`; they are evaluated strictly on demand and form a static acyclic DAG inside the Composition (cycles between
`<signal>` tracks are rejected by `assertNleProject`).

Any Picture `<process>`, `<adjust>`, `<component>`, or `<transition>` may carry named `<picture-input name="..." source="...">`
children (declared in SDK via `p.picture({ label, required?, defaultFit?, space? })`). Port names cannot be `"signal"`
(nor `"outgoing"` / `"incoming"` on `<transition>`) and cannot collide with `<asset-input>` on the same host. Every
`<picture-input>` selects one of three unified sources:

- `source="signal"` (`signal="<id>"`): reads a sibling `<signal>` track in the same Composition on the shared clock
  (no `<source-time>` child; optional `crop-left`/`crop-top`/`crop-right`/`crop-bottom` and `fit`).
- `source="media"` (`path="<asset>"`): reads a Project Media Asset (including fixed `rate="0/1"` freeze-frames) with an
  explicit exact rational `<source-time>` child (plus optional `<reconstruction>`, `crop-left`/`crop-top`/`crop-right`/`crop-bottom`, and `fit`).
- `source="composition"` (`ref="<comp-id>"`): reads another Composition's Picture output with an explicit exact rational
  `<source-time>` child (plus optional `<source-window>`, `crop-left`/`crop-top`/`crop-right`/`crop-bottom`, and `fit`; cross-Composition cycles are rejected).

```xml
<signal id="matte-sig" name="Track Matte" enabled="true">
  <present id="matte-clip" source="media" start="0/1" duration="5/1" enabled="true">
    <media path="assets/matte.mp4" />
    <source-time><linear target-start="0/1" target-end="5/1" source-start="0/1" rate="1/1" /></source-time>
    <frame width="1920" height="1080" fit="fill" />
  </present>
</signal>
```

```xml
<process id="clip-matte" package="@hypit.motion/motion-fine" symbol="media-matte" enabled="true">
  <parameters>{"channel":"luma","invert":false,"feather":4,"opacity":100}</parameters>
  <picture-input name="matte" source="signal" signal="matte-sig" fit="fill" />
</process>
```

| Element | Required attributes | Optional attributes | Children |
| --- | --- | --- | --- |
| `picture > signal` | `id`, `enabled` | `name` | `present` |
| `picture-input` (`source="signal"`) | `name`, `source`, `signal` | `crop-left`, `crop-top`, `crop-right`, `crop-bottom`, `fit` | none |
| `picture-input` (`source="media"`) | `name`, `source`, `path` | `crop-left`, `crop-top`, `crop-right`, `crop-bottom`, `fit` | `source-time`, optional `reconstruction` |
| `picture-input` (`source="composition"`) | `name`, `source`, `ref` | `crop-left`, `crop-top`, `crop-right`, `crop-bottom`, `fit` | `source-time`, optional `source-window` |

### Effect selection masks (`<mask>`)

Any Picture `<process>` (inside a Picture `<present>`) or `<adjust>` Item may carry an optional self-contained `<mask>`
child that scopes the operator's effect by mixing the upstream Picture (`input`) with the processed Picture (`effect`)
through the mask weight. Audio Processes cannot carry `<mask>`.

- **Vector path mask (`kind="path"`)**: combines one or more ordered `<path>` shapes in normalized `[0, 1]` coordinates
  (Item-local frame for `<process>`, Composition canvas for `<adjust>`) using boolean `mode` (`add` default, `subtract`,
  `intersect`), per-path `opacity` (`[0, 1]`, default `1`) and `invert` (`false` default), plus overall `feather`
  (logical pixels `>= 0`, default `0`), `expansion` (signed logical pixels, default `0`), `opacity` (`[0, 1]`, default `1`),
  and `invert` (`false` default). Optional child `<animate>` tracks target `paths.<id>.path` (`type="path"`),
  `paths.<id>.opacity`, `feather`, `expansion`, and `opacity`, evaluated on the enclosing host's clock and sliced
  automatically by `trim` and `split`:

```xml
<adjust id="grade-window" start="0/1" duration="5/1" enabled="true">
  <mask kind="path" feather="12" expansion="4">
    <path id="outer" value="0.1,0.1;0.9,0.1;0.9,0.9;0.1,0.9;Z" />
    <path id="hole" mode="subtract" value="0.35,0.35;0.65,0.35;0.65,0.65;0.35,0.65;Z" />
    <animate property="paths.outer.path" type="path">
      <keyframe at="0/1" value="0.1,0.1;0.5,0.1;0.5,0.9;0.1,0.9;Z" />
      <keyframe at="5/1" value="0.1,0.1;0.9,0.1;0.9,0.9;0.1,0.9;Z" />
    </animate>
  </mask>
  <process id="p-grade" package="@hypit.color/color-fine" symbol="grade" enabled="true">
    <parameters>{"grade":{"exposure":1.2,"saturation":-0.5}}</parameters>
  </process>
</adjust>
```

- **Picture channel mask (`kind="picture"`)**: shares the exact same unified `NlePictureInput` source grammar
  (`source="signal" | "media" | "composition"`) using `channel` (`alpha` default, or `luma`), `feather`
  (`>= 0`, default `0`), `opacity` (`[0, 1]`, default `1`), and `invert` (`false` default), with optional child `<animate>`
  tracks for `feather` and `opacity`:

```xml
<mask kind="picture" source="media" path="assets/luma-mask.mp4" channel="luma" feather="4" fit="cover">
  <source-time><linear target-start="0/1" target-end="5/1" source-start="0/1" rate="1/1" /></source-time>
</mask>
```

| Element | Required attributes | Optional attributes | Children |
| --- | --- | --- | --- |
| `mask` (`kind="path"`) | `kind` | `feather`, `expansion`, `opacity`, `invert` | one or more `path`, zero or more `animate` |
| `path` | `id`, `value` | `mode`, `opacity`, `invert` | none |
| `mask` (`kind="picture"`, `source="signal"`) | `kind`, `source`, `signal` | `channel`, `feather`, `opacity`, `invert`, `crop-left`, `crop-top`, `crop-right`, `crop-bottom`, `fit` | zero or more `animate` |
| `mask` (`kind="picture"`, `source="media"`) | `kind`, `source`, `path` | `channel`, `feather`, `opacity`, `invert`, `crop-left`, `crop-top`, `crop-right`, `crop-bottom`, `fit` | `source-time`, optional `reconstruction`, zero or more `animate` |
| `mask` (`kind="picture"`, `source="composition"`) | `kind`, `source`, `ref` | `channel`, `feather`, `opacity`, `invert`, `crop-left`, `crop-top`, `crop-right`, `crop-bottom`, `fit` | `source-time`, optional `source-window`, zero or more `animate` |

## Null Rig Tracks (`<rig>`), Coaxial Stacks (`<stack>`) and 3D Spaces (`<space>`)

### Null Rig Tracks (`<rig>` / `<xform>`)

A `<picture>` block may declare zero or more Composition-local `<rig id="..." enabled="true">` transform-carrier tracks
holding disjoint `<xform>` items (required `id`, `start`, `duration`, `enabled`, `x`, `y`; optional `name`, `z`,
`scale-x`, `scale-y`, `scale-z`, `rotation-x`, `rotation-y`, `rotation-z`, pixel pivot `anchor-x`/`anchor-y`, and
`parent`). A `<rig>` emits no pixels and never extends `programmeEnd`; outside an active
`<xform>` (or when disabled), it evaluates to the 4×4 identity matrix $I_4$. Any Picture `<present>` `<transform>`,
`<xform>`, `<stack>` `<transform>`, or `<camera>` `<shot>` in the same Composition may set `parent="<rig-id>"` to compose
its parent chain forward ($M_{\text{world}}(t) = M_{\text{parent}}(t) \cdot M_{\text{local}}(t)$) with zero deferred
evaluation; rig parent cycles are rejected statically by `assertNleProject`.

```xml
<rig id="rig-root" name="Camera Shake" enabled="true">
  <xform id="xf-shake" start="0/1" duration="4/1" enabled="true" x="0" y="0" z="0" rotation-z="0">
    <animate property="x">
      <keyframe at="0/1" value="0" />
      <keyframe at="4/1" value="120" />
    </animate>
  </xform>
</rig>
```

### Coaxial Picture Track Stacks (`<stack isolate="false|true">`)

A `<stack>` lives in `<picture>`'s Z-ordered layer list and recursively groups child `<track>`, `<stack>`, and `<space>`
layers on the same Composition clock:

- **`isolate="false"` (non-isolated coaxial group)**: shares an optional `<transform>` (including `parent` and
  Composition-clock `<animate>` tracks) across its descendants while keeping the enclosing backdrop $B$ live for child
  blend modes and `<adjust>` items. `opacity`, `blend-mode`, `<clip>`, `<motion-blur />`, `<mask>`, and `<process>` are
  statically rejected on `isolate="false"`.
- **`isolate="true"` (isolated coaxial group)**: evaluates its child layers against transparent empty canvas $\varnothing$
  without clipping overhangs at the Composition frame, then applies optional explicit `<clip x y width height />`, group
  `<transform>` (with Composition-clock `<animate>`, omitted on canonical serialization when identity), group `<motion-blur />`, post-transform `<process>` stack
  (with unbounded blur outset), `opacity` (or `<animate property="opacity">`), `blend-mode`, and `<mask>` before
  compositing once over the enclosing backdrop.

```xml
<stack id="card-group" name="Card Group" enabled="true" isolate="true" opacity="0.85">
  <transform x="60" />
  <clip x="0" y="0" width="640" height="360" />
  <motion-blur shutter-angle="180" />
  <process id="grp-blur" package="@hypit.motion/motion-fine" symbol="blur" enabled="true">
    <parameters>{"radius":8}</parameters>
  </process>
  <track id="card-bg" enabled="true">...</track>
  <track id="card-fg" enabled="true">...</track>
</stack>
```

### Shared 3D Projection Spaces (`<space>`) & Camera Tracks (`<camera>` / `<shot>`)

A `<space>` lives in `<picture>`'s Z-ordered layer list (or inside a `<stack>`) and projects all child `<track>` Picture
`<present>` items into one shared 3D world coordinate system with analytical plane-intersection depth sorting (BSP),
true camera perspective, alpha transparency through intersecting seams, and all 19 blend modes, outputting one closed
2D Picture back into the main Z-order (with optional outer `opacity`, `<animate property="opacity">`, `blend-mode`,
`<motion-blur />`, and `<mask>`). `<adjust>` items and `<transition>` relations are statically rejected inside `<space>`.

An optional `<camera id="..." enabled="true">` child holds disjoint `<shot>` items on the Composition clock (supporting
Look-At mode via `target-x`/`target-y`/`target-z` or Free-Euler mode via `rotation-x`/`rotation-y`/`rotation-z`, plus
`fov`, `near`, `far`, `roll`, `parent="<rig-id>"`, and `<animate>` tracks; outside any active `<shot>`, `<space>` falls
back to the default straight-on camera at `(canvasWidth / 2, canvasHeight / 2, 1200)`).

```xml
<space id="stage-3d" name="3D Stage" enabled="true">
  <camera id="cam-main" name="Main Camera" enabled="true">
    <shot id="shot-1" start="0/1" duration="2/1" enabled="true"
          x="160" y="90" z="1200" target-x="160" target-y="90" target-z="0" fov="35" />
  </camera>
  <track id="card-a" enabled="true">...</track>
  <track id="card-b" enabled="true">...</track>
</space>
```

## Picture Transitions

```xml
<transition id="cut" name="Soft dissolve" outgoing="a" incoming="b" duration="1/5"
            package="@hypit.motion/motion-fine" symbol="dissolve">
  <parameters>{}</parameters>
  <parameter-ref ref="shared-dissolve" />
  <asset-input name="luma" path="assets/wipes/luma.png" />
</transition>
```

A Picture `<transition>` lives inside `<picture>` and joins two adjacent Picture Presents on the same Picture Track
(outside `<space>`) or offscreen `<signal>` track.
Optional `enabled` defaults to `true` (omitted on canonical serialization when `true`); a disabled Transition, or one
whose Track or endpoint Item is disabled, reserves its cut while bypassing evaluation. Its positive exact duration
centers on their common cut. Each half fits within its endpoint and may touch the nearest Transition window. Its
package Controls use that authored duration. Optional `parameter-ref` children reference `target="operator"` parameter
records, optional `asset-input` children bind explicit Project Asset references tracked by `indexNleProject`, optional
`<picture-input>` children bind live Picture inputs (cannot use reserved `"signal"`, `"outgoing"`, or `"incoming"`), and
optional `<animate>` children animate package-declared parameters across the Transition duration. The optional `name`
labels this relation in the editor.

## Audio Tracks, Buses and Crossfades

Audio mixing is Composition-local and independent of Track order. Inside `<audio>`:

- Each enabled Audio `<track>` sums its Audio Presents and active Audio Crossfades, applies its ordered Track-level
  `<process>` elements, applies its linear Track `gain` (`>= 0`, default `1`), equal-power stereo `pan` (`[-1, 1]`,
  default `0`) and optional Composition-clock `<animate property="gain|pan">` automation, routes its primary output to
  `bus` (defaulting to `master`), and optionally taps post-fader parallel `<send to="..." gain="...">` signals (with
  optional `<animate property="gain">`) into other declared Buses of the same Composition.
- Each `<bus>` sums its incoming Track routes, upstream Buses, and parallel `<send>` taps, applies its enabled Processes
  in order, then its linear `gain` (`>= 0`, default `1`), stereo `pan` (`[-1, 1]`, default `0`), and optional
  Composition-clock `<animate property="gain|pan">` automation. Non-master Buses route their output to `to` (defaulting
  to `master`) and may also declare parallel `<send>` elements. `master` is the unique closed Audio output of the
  Composition and cannot declare `to`; it may be declared explicitly when adding master Processes, gain, pan, or
  automation. A disabled Bus emits silence and drops everything routed through it.
- Each `<crossfade>` joins two adjacent Audio Presents on the same Audio Track across a positive exact `duration`
  centered on their common cut, using acoustic curve `equal-power` (default, omitted on canonical serialization;
  constant-power $\cos / \sin$ crossfade) or `linear`. Optional `enabled` defaults to `true` (omitted when `true`).
  Lowering compiles `<crossfade>` directly to complementary `automation` envelopes plus `mix` in `AudioGraph`, running
  natively in both FFmpeg delivery and WebAudio preview without an external DSP operator.

```xml
<audio>
  <track id="a1" name="Dialogue" enabled="true" bus="dialogue" gain="0.9">
    <send to="reverb" gain="0.25" />
    <process id="a1-hp" package="@hypit.audio/audio-fine" symbol="filter" enabled="true">
      <parameters>{"mode":"highpass","frequency":120,"width":1200}</parameters>
    </process>
    <present id="voice-a" source="media" start="0/1" duration="4/1" enabled="true">
      <media path="assets/take-1.wav" />
      <source-time>
        <linear target-start="0/1" target-end="4/1" source-start="0/1" rate="1/1" />
      </source-time>
    </present>
    <present id="voice-b" source="media" start="4/1" duration="4/1" enabled="true">
      <media path="assets/take-2.wav" />
      <source-time>
        <linear target-start="0/1" target-end="4/1" source-start="0/1" rate="1/1" />
      </source-time>
    </present>
  </track>

  <bus id="dialogue" name="Dialogue" enabled="true" />
  <bus id="music" name="Music" enabled="true" gain="0.5">
    <process id="duck" package="@hypit.audio/audio-fine" symbol="duck" enabled="true">
      <parameters>{"thresholdDb":-36,"ratio":10,"attackMs":30,"releaseMs":500}</parameters>
      <bus-input name="sidechain" bus="dialogue" />
    </process>
  </bus>
  <bus id="reverb" name="Reverb" enabled="true" />

  <crossfade id="xf-1" outgoing="voice-a" incoming="voice-b" duration="1/2" />
</audio>
```

Every Bus ID referenced by an Audio Track `bus`, `<send>`, Bus `to`, or `<bus-input>` must be either the built-in
`master` sink or a `<bus>` explicitly declared in the same Composition.

A nested Composition is a closed Audio box emitting its `master` mix: an Audio `<present source="composition">` reads
that single mixed output on its parent Audio Track, identically to an Audio Media Present.

Track and Bus Processes operate on the Composition clock: `active-start` and `active-end` are Composition times and
`control-time` maps Composition time. A Bus Process's primary input is `signal`, and each `<bus-input>` child binds
another named Operator input to the processed, post-gain output of another declared Bus in the same Composition (for
example, a sidechain key). Primary routing (`to`), parallel `<send>` taps, and `<bus-input>` references form one
acyclic graph per Composition.

## Edit Groups

```xml
<group id="reveal">
  <member item="reveal-picture" />
  <member item="reveal-sound" />
</group>
```

A Group contains at least two distinct Item IDs in its Composition. An Item belongs to at most one Group.
Members can occupy different Tracks and time ranges (for example, paired Picture and Audio Presents from an audiovisual
Media Asset or nested Composition). A move supplies all members and one shared time displacement; individual edge trims
remain independent (enabling J-cuts and L-cuts without ungrouping).
Splitting grouped Items at one cut separates the right fragments into a new Group when at least two members are split
together. Unlinking members or deleting their Items retains the Group ID while at least two members remain and removes
the Group otherwise.

## Validation and package responsibility

Reading proceeds without executing package code or inspecting Media:

1. the XML Reader validates the exact element and attribute structure;
2. the NLE Project validator validates ids, references, time, track rules and relations;
3. a selected package contribution validates and edits its own closed Component or Operator values;
4. Delivery compilation resolves installed implementations and Media for one accepted Project snapshot.

A missing package or package-owned input is reported with the referring NLE object. Unknown SVML structure fails by
the current structural rules. The Reader does not infer another schema.

## Canonical serialization

`serializeNleProject(project)` validates the Project first, escapes XML text and attributes, prints exact rational
time, emits package values as JSON and uses stable indentation. For every valid current Project value:

```text
readNleProject(serializeNleProject(project)) == project
```

The equality is semantic Project equality. Original whitespace, attribute order and comments are not persisted facts.
A future source-preserving file adapter may retain them, but it must still submit the same `NleProject` commands and
cannot become a second author authority.
