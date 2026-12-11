# SVML

SVML is the XML-like persistent spelling of one `NleProject`. The TypeScript `NleProject` value is the semantic
schema; the SVML Reader, serializer, Project validator and delivery compiler must agree on every persisted fact.

SVML is data, not an evaluator. It contains no imports, variables, functions, conditions, loops, package code,
renderer program, execution request or editor state. A TypeScript/TSX author program may materialize ordinary NLE
facts, but reopening, editing and lowering the accepted SVML never reruns that program.

## Closed project structure, open package values

NLE owns the finite structure that every direct edit needs: Compositions, separated Picture and Audio domains,
Tracks, Items, exact time, Picture layout, Processes, Adjusts, Picture Transitions, Audio Buses, Audio Crossfades,
Groups and explicit references. Installed packages own Component and Operator behavior. SVML stores package-owned
behavior as an unversioned package symbol plus a closed JSON object.

SVML expresses only document structure and runtime capability facts (Picture vs Audio domain, attachment kind, Picture
track role, scope and exact time). Product shelf categories, subcategories, catalog cards and visual copy live strictly
downstream in Catalog/Studio layers and never appear in SVML.

“Closed JSON” means JSON-compatible data with an object at its root. Nested objects, arrays, strings, finite numbers,
booleans and `null` are allowed. Functions, `undefined`, non-finite numbers, cyclic objects and runtime handles are not.
The package validates the fields and meaning of its values; NLE preserves the value without interpreting its paths.

This is the extension seam. A new Component, filter, transform, animation, caption style or audio treatment can define
a new closed value without adding an SVML element. Package versions remain selected by `hypit.project.json` (for official
Global Library packages), local `components/` discovery, or optional `package.json` + lockfile, so package names and
symbols in SVML are unversioned.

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
| `parameter-record` | `id`, `name`, `package`, `symbol`, `group` | `target` (`component` \| `operator`) | one `parameters` |
| `composition` | `id`, `name` | none | one `picture`, zero or one `audio`, zero or more `group` |
| `picture` | `width`, `height` | none | `track`, `transition` |
| `audio` | none | none | `track`, `bus`, `crossfade` |
| `picture > track` | `id`, `role`, `enabled` | `name` | `present`, `adjust` |
| `audio > track` | `id`, `enabled` | `name`, `bus`, `gain`, `pan` | `animate`, `send`, `process`, `present` |
| `bus` | `id`, `name`, `enabled` | `gain`, `pan`, `to` | `animate`, `send`, `process` |
| `send` | `to` | `gain` | `animate` |

`root` references one Project-owned Composition. Sibling `composition` elements are listed in authored order.
Root selection and nested Composition references resolve by ID. `edit-rate` is a positive rational frame grid such as
`24000/1001`, defaulting to `30/1`. It is shared by all Compositions. Item times stay exact and delivery has its own rate.

Picture and Audio live in separate domain blocks inside each `<composition>`:

- `<picture width="..." height="...">` defines the positive, unit-neutral Picture canvas and owns Picture `<track>`
  elements (ordered bottom-to-top to define paint order) and Picture `<transition>` relations.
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

Picture Tracks declare a `role`: `picture`, `component`, `sticker`, `shape`, `text`, `subtitle`, `filter` or `effect`.
`component`, `sticker`, `shape`, `text` and `subtitle` Tracks contain Component Presents; `picture` Tracks carry Media,
Media Frame and Composition Presents. Components use the Track role their definition declares. `filter` and `effect`
Tracks contain Adjust Items. The authored Picture Track order determines paint order and the signal available to each
Adjust. Audio Tracks carry no `role` attribute. A Track `name` is an optional user label; an unnamed Track is presented
by its Picture role (or Audio Track label) in the reader's locale.

## Picture Present Items

Every Picture `<present>` lives directly inside `<picture><track>`, owns exact Programme placement, one source child,
one `<source-time>`, one `<layout>`, and optional compositing attributes, `<crop>`, `<animate>` tracks and ordered
Picture `<process>` children:

```xml
<present id="take-v" name="Take" source="media"
         start="0/1" duration="10/1" enabled="true"
         opacity="0.85" blend-mode="screen">
  <media path="media/take.media.json">
    <reconstruction package="@project/picture" symbol="nearest">
      <parameters>{}</parameters>
    </reconstruction>
  </media>
  <source-time>
    <linear target-start="0/1" target-end="10/1"
            source-start="0/1" rate="1/1" />
  </source-time>
  <crop left="0.25" />
  <layout x="0" y="0" width="1920" height="1080"
          fit="cover" content-x="0.5" content-y="0.5" anchor-x="0.5" anchor-y="0.5" rotation-z="15" />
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
| `picture > track > present` | `id`, `source`, `start`, `duration`, `enabled` | `name`, `opacity`, `blend-mode` | one source child, `source-time`, optional `crop`, `layout`, `animate`, `process` |
| `media` (Picture) | `path` | none | optional `reconstruction` |
| `component` | `package`, `symbol` | `source-width`, `source-height`, `source-duration` | `parameters`, `parameter-ref`, `asset-input`, `animate` |
| `composition` inside a Present | `ref` | none | none |

The `source` attribute on a Picture `<present>` selects exactly one shape:

- `media`: one `<media>` child (with optional `<reconstruction>`) on a `picture` role Track;
- `media-frame`: one `<media>` child (with optional `<reconstruction>`) on a `picture` role Track. The `<source-time>`
  consists of one unwrapped `<linear>` with `rate="0/1"` spanning the Item. `source-start` identifies a readable video
  sample on the accepted Media clock;
- `component`: one `<component>` child (carrying `<parameters>`, plus zero or more `<parameter-ref>`, `<asset-input>`
  and open-parameter `<animate>` children) on the Component's declared role Track;
- `composition`: one `<composition ref="..." />` child on a `picture` role Track, reading only the child Composition's
  Picture output. Audiovisual Media and Compositions are placed as a Picture Present and an Audio Present linked by an
  ordinary `<group>`.

Media paths are portable project-root-relative paths. Opening SVML does not inspect the target Media Asset.
A Composition occurrence references a sibling definition by id; definitions are reusable and cycles are invalid.

### Picture compositing, crop and layout

Picture `<present>` supports optional first-class compositing attributes: `opacity` (a finite number in `[0, 1]`,
default `1`) and `blend-mode` (`normal`, `multiply`, `screen`, `overlay`, `darken`, `lighten`, `add`, `difference`,
`soft-light`, `hard-light`, `hue`, `saturation`, `color`, `luminosity`, `source-atop`, `stencil-alpha`,
`silhouette-alpha`, `stencil-luma`, `silhouette-luma`; default `normal`). Nested `<composition>` occurrences isolate
their internal compositing group so non-normal blend modes inside a child Composition never leak onto tracks in the
parent Composition. Default values are omitted on canonical serialization.

An optional `<crop>` selects a rectangle from the original displayed Source before `<layout>` fits it to the frame.
The `left`, `top`, `right` and `bottom` insets are fractions of the Source width or height. Each defaults to zero,
and opposing insets must sum to less than one. For Media the Source uses its display interpretation. For a Component
or a nested Composition it uses the extent of the published Picture. The crop belongs to the Item and remains
independent of frame placement.

`<layout>` stores one base frame with explicit positive `width` and `height` defining the Item's local source-fitting
and texture-processing frame, plus optional transform attributes `scale-x` and `scale-y` (positive finite scale factors
about the anchor, default `1`), `anchor-x` and `anchor-y` (finite normalized frame coordinates, default `0.5`),
`mirrored="true"` (reversing the local X axis), three-axis rotations `rotation-x` (signed pitch degrees around the local
horizontal axis, default `0`), `rotation-y` (signed yaw degrees around the local vertical axis, default `0`), and
`rotation-z` (clockwise roll degrees about the anchor in parent Composition space, normalized to `[0°, 360)`), optional
anchor-centered `perspective` (positive logical pixels, default `1200`), and `backface-visible` (`true` default; when
`false`, hides the layer whenever its 2.5D plane faces away from the viewer). When `rotation-x` and `rotation-y` are zero
and `backface-visible` is `true`, placement reduces identically to 2D affine projection with zero overhead. `fit` is
`fill`, `contain` or `cover`, with optional normalized focal coordinates `content-x` and `content-y`. `cover` clips its
fitted Picture at the frame edges before local Processes. Defaults are omitted on canonical serialization. New Media and
nested Composition Picture materialization use a centered frame with the selected Source aspect and `fit="fill"` when no
layout is supplied.

### Component parameters and Asset inputs

```xml
<present id="board" source="component" start="2/1" duration="6/1" enabled="true">
  <component package="@hypit/ranking-board" symbol="tier-board">
    <parameters>{"entries":[{"id":"first","tier":"s"}]}</parameters>
    <asset-input name="entries.first.media" path="assets/first/first.media.json" />
  </component>
  <source-time>
    <linear target-start="0/1" target-end="6/1" source-start="0/1" rate="1/1" />
  </source-time>
  <layout x="120" y="80" width="1680" height="920" fit="contain" />
</present>
```

`<parameters>` contains the closed local parameters for this occurrence. `<asset-input>` maps one package-owned
input name to one project-relative Asset path managed by `ProjectAssetService` (audiovisual `.media.json` manifests,
`.cube` LUTs, fonts, Lottie JSON, 3D models or data files). Input names are unique within an occurrence.
Typography font stacks inside a Component may reference a bound font `asset-input` slot using `asset:<name>`
(alongside `./path`, `package:<pkg>:<path>`, `@fontsource/<name>`, or a system family name).

Optional source-side envelope attributes on `<component>`—`source-width` with `source-height` (positive logical source
dimensions, supplied together) and `source-duration` (positive exact seconds rational)—declare the Component's own
source canvas and source clock before NLE applies `crop`, `layout` fitting, or `source-time` retiming. They never leak
retimed Item duration or cropped layout dimensions into the Component.

| Element | Required attributes | Optional attributes | Content |
| --- | --- | --- | --- |
| `asset-input` | `name`, `path` | none | empty |
| `parameter-ref` | `ref` | none | empty |

A component definition may declare disjoint groups of top-level parameter keys. A root-level `<parameter-record>` stores
either one component group (`target="component"`, the default) or a shared operator parameter preset (`target="operator"`).
Each `parameter-ref` names a matching record for the same component or operator symbol. For components, processes,
adjusts and transitions alike, each referenced group has one source for an occurrence, referenced parameter keys
are disjoint from local `parameters` and from one another, and local `<animate>` tracks cannot target a parameter whose
top-level key is owned by a referenced `parameter-record`. Record names are unique within the target symbol and
group. References use the record ID.

## Audio Present Items

Every Audio `<present>` lives directly inside `<audio><track>`, has `source="media"` or `source="composition"`, and
carries optional first-class mixing attributes `gain` (`>= 0`, default `1`) and `pan` (`[-1, 1]`, default `0`,
equal-power stereo panning; defaults omitted on canonical serialization), `<source-time>`, optional `<animate>` tracks
for `gain` and `pan`, and ordered Audio `<process>` children:

```xml
<present id="take-a" name="Take Audio" source="media"
         start="0/1" duration="10/1" enabled="true"
         gain="0.8" pan="-0.25">
  <media path="media/take.media.json" />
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

A zero linear rate is a hold. A negative rate is reverse. Wrap bounds must be supplied together. `source-time` maps
Item-local visible time to Media, Component or child-Composition time. `control-time` maps Item-local visible time to
one package Operator's stable Control domain.

A Composition Present can give `source-time` both `window-start` and `window-duration`. They store the visible
read offset and the full target extent of the authored mapping, respectively. The visible read has the Present's
`duration`, measured from `window-start`. With no explicit window the mapping spans the visible Item clock.
For example, a two-second Item with `window-start="1/1" window-duration="5/1"` reads the authored map over `[1, 3)`.
An extended clock may also include `window-boundaries`, an ordered comma-separated list of joins between the original
pieces and their outward continuations. These joins keep each read's audio processing phase independent.

## Unified Keyframe Animation (`<animate>`)

Optional `<animate property="..." type?="..." loop?="..." auto-orient?="...">` elements define keyframed automation
curves directly on any property-owning host:

- **Finite-duration hosts** (`edge="start"` default or `edge="end"` relative to host window duration):
  - Picture `<present>`: built-in scalar properties `x`, `y`, `scaleX`, `scaleY`, `rotationX`, `rotationY`, `rotationZ`, `perspective` (`>= 1`), `opacity`, plus coupled `vec2` properties `position` (mutually exclusive with `x`/`y`, optionally carrying `auto-orient="true"` to add the path tangent angle `atan2(dy, dx)` onto `rotationZ`) and `scale` (`>= 0`, mutually exclusive with `scaleX`/`scaleY`).
  - Audio `<present>`: built-in scalar properties `gain` (`>= 0`, default `1`) and `pan` (`[-1, 1]`, default `0`).
  - `<component>`, `<process>` (item-scoped, or track/bus-scoped with explicit `active-start`/`active-end`), `<adjust>`, `<transition>`: open dot-separated parameter paths validated by the owning package's schema (e.g. `radius`, `color`, `offset` or `offset.0`/`offset.1`, `hsl.range-1.hue`, `entries.wife.scale`).
  - `<mask>`: built-in effect mask properties (`paths.<id>.path`, `paths.<id>.opacity`, `feather`, `expansion`, `opacity`).
- **Composition-clock hosts** (`edge="start"` only, `at >= 0`):
  - Audio `<track>` and `<bus>`: `gain`, `pan`.
  - `<send>`: `gain`.
  - Track-scoped and Bus-scoped `<process>` without `active-start`/`active-end`: open package parameter paths.

Each `<animate>` carries:
- `property`: dot-separated property path (segments `[A-Za-z0-9_-]+`); prefix conflicts (e.g. animating both `offset` and `offset.0` on the same host) are rejected structurally.
- `type`: optional value kind — `number` (default, omitted in canonical XML), `vec2` (`"x,y"`), `vec3` (`"x,y,z"`), `color` (`"#rrggbb"` or `"#rrggbbaa"`, interpolated perceptually in OKLab), `boolean` (`"true" | "false"`, discrete `hold`-only), `string` (discrete `hold`-only), or `path` (`"x,y[(ix,iy|ox,oy)];...;Z"`, normalized cubic Bezier vertices with optional relative handles and trailing `;Z` when closed; interpolated vertex-wise with deterministic De Casteljau subdivision when point counts differ on matching `closed` paths).
- `loop`: optional post-last-keyframe extrapolation — `cycle`, `pingpong`, `offset`, or `continue` (`offset` and `continue` apply only to numeric / vector types).
- `auto-orient`: optional boolean (`"true"`, default `"false"` omitted canonically), allowed only on Picture `<present>` `<animate property="position" type="vec2">`.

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
<process id="glow" package="@hypit/motion-fine" symbol="blur" enabled="true"
         active-start="1/1" active-end="4/1">
  <parameters>{"radius":12}</parameters>
  <parameter-ref ref="shared-blur" />
  <asset-input name="mask" path="assets/mask/mask.media.json" />
</process>
```

Its closed local parameters are stored in the `<parameters>` child. Optional `<parameter-ref>` children reference
`target="operator"` parameter records, and optional `<asset-input>` children bind explicit Project Asset references
tracked by `indexNleProject`. Optional `active-start` and `active-end` attributes (supplied together, inside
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

An Adjust processes the Picture accumulated below its Track position using one package Operator (including color grading
via `@hypit/color-fine` or GPU effects via `@hypit/motion-fine`), and accepts the same optional `parameter-ref`,
`asset-input`, `mask`, `animate`, and optional `control-time` (explicit map or edge alignment) as a Picture Process:

```xml
<adjust id="look" name="Color Grading"
        package="@hypit/color-fine" symbol="grade"
        start="0/1" duration="10/1" enabled="true">
  <parameters>{"exposure":0.2,"saturation":-0.05}</parameters>
</adjust>
```

An Adjust lives on a Picture `filter` or `effect` Track. Its active window is the intersection of the Adjust interval
and the programme. An Operator reads its authored control clock (`<control-time>`) and optional `<animate>` parameter
tracks (evaluated on the host's own clock) through that window. Static parameter values live in `<parameters>` JSON
while time-varying parameter keyframes live in sibling `<animate>` elements.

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
<adjust id="grade-window" package="@hypit/color-fine" symbol="grade"
        start="0/1" duration="5/1" enabled="true">
  <parameters>{"exposure":1.2,"saturation":-0.5}</parameters>
  <mask kind="path" feather="12" expansion="4">
    <path id="outer" value="0.1,0.1;0.9,0.1;0.9,0.9;0.1,0.9;Z" />
    <path id="hole" mode="subtract" value="0.35,0.35;0.65,0.35;0.65,0.65;0.35,0.65;Z" />
    <animate property="paths.outer.path" type="path">
      <keyframe at="0/1" value="0.1,0.1;0.5,0.1;0.5,0.9;0.1,0.9;Z" />
      <keyframe at="5/1" value="0.1,0.1;0.9,0.1;0.9,0.9;0.1,0.9;Z" />
    </animate>
  </mask>
</adjust>
```

- **Media channel mask (`kind="media"`)**: reads a Project Media Asset (`path` ending in `.media.json`, tracked by
  `indexNleProject`) using `channel` (`alpha` default, or `luma`), `feather` (`>= 0`, default `0`), `opacity` (`[0, 1]`,
  default `1`), `invert` (`false` default), `fit` (`fill` default, `contain`, `cover`), `timing-mode` (`sync` default,
  `loop`, `hold`), and `speed` (`> 0`, default `1`), with optional child `<animate>` tracks for `feather` and `opacity`:

```xml
<mask kind="media" path="assets/luma-mask.media.json" channel="luma" feather="4" fit="cover" />
```

| Element | Required attributes | Optional attributes | Children |
| --- | --- | --- | --- |
| `mask` (`kind="path"`) | `kind` | `feather`, `expansion`, `opacity`, `invert` | one or more `path`, zero or more `animate` |
| `path` | `id`, `value` | `mode`, `opacity`, `invert` | none |
| `mask` (`kind="media"`) | `kind`, `path` | `channel`, `feather`, `opacity`, `invert`, `fit`, `timing-mode`, `speed` | zero or more `animate` |

## Picture Transitions

```xml
<transition id="cut" name="Soft dissolve" outgoing="a" incoming="b" duration="1/5"
            package="@hypit/motion-fine" symbol="dissolve">
  <parameters>{}</parameters>
  <parameter-ref ref="shared-dissolve" />
  <asset-input name="luma" path="assets/wipes/luma.media.json" />
</transition>
```

A Picture `<transition>` lives inside `<picture>` and joins two adjacent Picture Presents on the same Picture Track.
Optional `enabled` defaults to `true` (omitted on canonical serialization when `true`); a disabled Transition, or one
whose Track or endpoint Item is disabled, reserves its cut while bypassing evaluation. Its positive exact duration
centers on their common cut. Each half fits within its endpoint and may touch the nearest Transition window. Its
package Controls use that authored duration. Optional `parameter-ref` children reference `target="operator"` parameter
records, optional `asset-input` children bind explicit Project Asset references tracked by `indexNleProject`, and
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
    <process id="a1-hp" package="@hypit/audio-fine" symbol="filter" enabled="true">
      <parameters>{"mode":"highpass","frequency":120,"width":1200}</parameters>
    </process>
    <present id="voice-a" source="media" start="0/1" duration="4/1" enabled="true">
      <media path="media/take-1.media.json" />
      <source-time>
        <linear target-start="0/1" target-end="4/1" source-start="0/1" rate="1/1" />
      </source-time>
    </present>
    <present id="voice-b" source="media" start="4/1" duration="4/1" enabled="true">
      <media path="media/take-2.media.json" />
      <source-time>
        <linear target-start="0/1" target-end="4/1" source-start="0/1" rate="1/1" />
      </source-time>
    </present>
  </track>

  <bus id="dialogue" name="Dialogue" enabled="true" />
  <bus id="music" name="Music" enabled="true" gain="0.5">
    <process id="duck" package="@hypit/audio-fine" symbol="duck" enabled="true">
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
