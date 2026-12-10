# SVML

SVML is the XML-like persistent spelling of one `NleProject`. The TypeScript `NleProject` value is the semantic
schema; the SVML Reader, serializer, Project validator and delivery compiler must agree on every persisted fact.

SVML is data, not an evaluator. It contains no imports, variables, functions, conditions, loops, package code,
renderer program, execution request or editor state. A TypeScript/TSX author program may materialize ordinary NLE
facts, but reopening, editing and lowering the accepted SVML never reruns that program.

## Closed project structure, open package values

NLE owns the finite structure that every direct edit needs: Compositions, Tracks, Items, exact time, Picture layout,
Processes, Adjusts, Audio Buses, Transitions, Mattes and explicit references. Installed packages own Component and Operator
behavior. SVML stores package-owned behavior as an unversioned package symbol plus a closed JSON object.

SVML expresses only document structure and runtime capability facts (medium, attachment kind, track role, scope and exact
time). Product shelf categories, subcategories, catalog cards and visual copy live strictly downstream in Catalog/Studio
layers and never appear in SVML.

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

## Root and definitions

```xml
<svml id="edit" name="Main edit" root="main">
  <!-- composition definitions -->
</svml>
```

| Element | Required attributes | Optional attributes | Children |
| --- | --- | --- | --- |
| `svml` | `id`, `name`, `root` | `edit-rate` | `composition`, `parameter-record` |
| `parameter-record` | `id`, `name`, `package`, `symbol`, `group` | `target` (`component` \| `operator`) | one `parameters` |
| `composition` | `id`, `name`, `width`, `height` | none | `track`, `audio-bus`, `transition`, `matte`, `group` |
| `track` | `id`, `kind`, `role`, `enabled` | `name`; Audio Tracks also accept `audio-bus`, `gain`, `pan` | Picture Tracks: `present`, `adjust`; Audio Tracks: `animate`, `send`, `process`, `present` |
| `audio-bus` | `id`, `name`, `enabled` | `gain`, `pan`, `to` | `animate`, `send`, `process` |
| `send` | `to` | `gain` | `animate` |

`root` references one Project-owned Composition. Sibling `composition` elements are listed in authored order.
Root selection and nested Composition references resolve by ID. `edit-rate` is a positive rational frame grid such as
`24000/1001`, defaulting to `30/1`. It is shared by all Compositions. Item times stay exact and delivery has its own rate. `width` and `height` define its positive, unit-neutral Picture
canvas. `track.kind` is `picture` or `audio`, and `enabled` selects whether that Track participates in the active programme. Picture and Audio are strictly separated: Picture Tracks carry only Picture items (never Audio or `audio-bus`), and Audio Tracks carry only Audio items (never Picture). Picture Tracks are authored bottom-to-top to define paint order; Audio Tracks mix independently.
Each Item reserves its half-open time window within its Track. Windows on one Track are disjoint, including
disabled Items. Picture Track order defines paint order. Audio contributions on different Tracks mix.
An accepted edit removes a previously occupied Track that becomes empty in the same transaction. Until that edit
commits, all commands in the transaction can still refer to the Track.

The active programme ends at the latest enabled Present (on an enabled Track) with direct Picture or Audio output. A
Picture used as a Matte source supplies only the alpha/luma input to its relation and does not extend the programme.
Adjust windows apply inside the active programme. The edit range reaches the end of the last authored Item (including
disabled Tracks, disabled Items, Adjusts and Matte sources). Item and Track `enabled` switches select active programme
membership rather than deleting or disturbing timeline placement.

Picture Tracks declare a `picture`, `component`, `sticker`, `shape`, `text`, `subtitle`, `filter` or `effect` role. Audio Tracks
declare the `audio` role. `component`, `sticker`, `shape`, `text` and `subtitle` Tracks contain Component Presents; `picture` Tracks carry Media, Media frame and Composition Presents. Components use the Track role their definition declares. `filter` and `effect`
Tracks contain Adjust Items. Adjust Items use a Picture `filter` or `effect` Track. Items on those roles carry a name.
The authored Track order determines Picture paint order and the signal available to each Adjust.
A Track `name` is an optional user label; an unnamed Track is presented by its role in the reader's locale.

## Present Items

Every Present has one source kind, exact Programme placement and one source-time mapping:

```xml
<present id="take-v" name="Take" source="media"
         start="0/1" duration="10/1" enabled="true">
  <media path="media/take.media.json" />
  <source-time>
    <linear target-start="0/1" target-end="10/1"
            source-start="0/1" rate="1/1" />
  </source-time>
  <picture>
    <layout x="0" y="0" width="1920" height="1080" fit="cover" />
  </picture>
</present>
```

| Element | Required attributes | Optional attributes | Children |
| --- | --- | --- | --- |
| `present` | `id`, `source`, `start`, `duration`, `enabled` | `name` | one source child, one `source-time`, and exactly one of `picture` (on Picture Track) or `audio` (on Audio Track) |
| `media` | `path` | none | none |
| `component` | `package`, `symbol` | `source-width`, `source-height`, `source-duration` | none |
| `composition` inside a Present | `ref` | none | none |

The `source` attribute selects exactly one shape:

- `media`: one `media` child and either one `picture` child (on a `picture` role Track) or one `audio` child (on an `audio` role Track);
- `media-frame`: one `media` and one `picture` child on a `picture` role Track. The `source-time` consists of
  one unwrapped `linear` with `rate="0/1"` spanning the Item. `source-start` identifies a readable video sample on
  the accepted Media clock;
- `component`: one `component`, one `parameters`, one `picture`, zero or more `parameter-ref`, `asset-input`, and `animate` children;
- `composition`: one `composition ref` and either one `picture` child (on a `picture` role Track, reading only the child Composition's Picture output) or one `audio` child (on an `audio` role Track, reading only the child Composition's closed Audio mix). Audiovisual Media and Compositions are placed as a Picture Present and an Audio Present linked by an ordinary `<group>`.

Media paths are portable project-root-relative paths. Opening SVML does not inspect the target Media Asset.
A Composition occurrence references a sibling definition by id; definitions are reusable and cycles are invalid.

### Component parameters and Asset inputs

```xml
<present id="board" source="component" start="2/1" duration="6/1" enabled="true">
  <component package="@hypit/ranking-board" symbol="tier-board" />
  <parameters>{"entries":[{"id":"first","tier":"s"}]}</parameters>
  <asset-input name="entries.first.media" path="assets/first/first.media.json" />
  <source-time>
    <linear target-start="0/1" target-end="6/1" source-start="0/1" rate="1/1" />
  </source-time>
  <picture>
    <layout x="120" y="80" width="1680" height="920" fit="contain" />
  </picture>
</present>
```

`parameters` contains the closed local parameters for this occurrence. `asset-input` maps one package-owned
input name to one project-relative Asset path managed by `ProjectAssetService` (audiovisual `.media.json` manifests,
`.cube` LUTs, fonts, Lottie JSON, 3D models or data files). Input names are unique within an occurrence.

Optional source-side envelope attributes on `<component>`—`source-width` with `source-height` (positive logical source
dimensions, supplied together) and `source-duration` (positive exact seconds rational)—declare the Component's own
source canvas and source clock before NLE applies `crop`, `layout` fitting, or `source-time` retiming. They never leak
retimed Item duration or cropped layout dimensions into the Component.

| Element | Required attributes | Optional attributes | Content |
| --- | --- | --- | --- |
| `asset-input` | `name`, `path` | none | empty |
| `parameter-ref` | `ref` | none | empty |

A component definition may declare disjoint groups of top-level parameter keys. A root-level record stores either
one component group (`target="component"`, the default) or a shared operator parameter preset (`target="operator"`).
Each `parameter-ref` names a matching record for the same component or operator symbol. For components, processes,
adjusts and transitions alike, each referenced group has one source for an occurrence, referenced parameter keys
are disjoint from local `parameters` and from one another, and local `<animate>` tracks cannot target a parameter whose
top-level key is owned by a referenced `parameter-record`. Record names are unique within the target symbol and
group. References use the record ID.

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

## Picture and Audio appearances

```xml
<picture opacity="0.85" blend-mode="screen">
  <crop left="0.25" />
  <layout x="0" y="0" width="1920" height="1080"
          fit="cover" content-x="0.5" content-y="0.5" anchor-x="0.5" anchor-y="0.5" rotation-degrees="15" />
  <animate property="opacity">
    <keyframe at="0/1" value="0" easing="ease-out" />
    <keyframe at="1/2" value="1" />
    <keyframe edge="end" at="-1/2" value="1" easing="ease-in" />
    <keyframe edge="end" at="0/1" value="0" />
  </animate>
  <reconstruction package="@project/picture" symbol="nearest">
    <parameters>{}</parameters>
  </reconstruction>
  <!-- ordered process elements -->
</picture>
```

`<picture>` supports optional first-class compositing attributes: `opacity` (a finite number in `[0, 1]`, default `1`)
and `blend-mode` (`normal`, `multiply`, `screen`, `overlay`, `darken`, `lighten`, `add`, `difference`, `soft-light`,
`hard-light`; default `normal`). Default values are omitted on canonical serialization.

`<layout>` supports optional transform attributes `scale-x` and `scale-y` (positive finite scale factors about the anchor,
default `1`), plus `anchor-x` and `anchor-y` (finite normalized frame coordinates, default `0.5`); defaults are omitted on
canonical serialization. Static `width` and `height` define the Item's local source-fitting and texture-processing frame, while
`scale-x`/`scale-y` (and `scale`/`scaleX`/`scaleY` animations) scale that frame about its anchor in parent Composition space.

Optional `<animate property="..." type?="..." loop?="..." auto-orient?="...">` elements define keyframed automation curves directly on any property-owning host:

- **Finite-duration hosts** (`edge="start"` default or `edge="end"` relative to host window duration):
  - `<picture>`: built-in scalar properties `x`, `y`, `scaleX`, `scaleY`, `rotationDegrees`, `opacity`, plus coupled `vec2` properties `position` (mutually exclusive with `x`/`y`, optionally carrying `auto-orient="true"` to add the path tangent angle `atan2(dy, dx)` onto `rotationDegrees`) and `scale` (`>= 0`, mutually exclusive with `scaleX`/`scaleY`).
  - `<audio>`: built-in scalar properties `gain` (`>= 0`, default `1`) and `pan` (`[-1, 1]`, default `0`).
  - `<present source="component">`, `<process>` (item-scoped, or track/bus-scoped with explicit `active-start`/`active-end`), `<adjust>`, `<transition>`: open dot-separated parameter paths validated by the owning package's schema (e.g. `radius`, `color`, `offset` or `offset.0`/`offset.1`, `hsl.range-1.hue`, `entries.wife.scale`).
- **Composition-clock hosts** (`edge="start"` only, `at >= 0`):
  - Audio `<track>` and `<audio-bus>`: `gain`, `pan`.
  - `<send>`: `gain`.
  - Track-scoped and Bus-scoped `<process>` without `active-start`/`active-end`: open package parameter paths.

Each `<animate>` carries:
- `property`: dot-separated property path (segments `[A-Za-z0-9_-]+`); prefix conflicts (e.g. animating both `offset` and `offset.0` on the same host) are rejected structurally.
- `type`: optional value kind — `number` (default, omitted in canonical XML), `vec2` (`"x,y"`), `vec3` (`"x,y,z"`), `color` (`"#rrggbb"` or `"#rrggbbaa"`, interpolated perceptually in OKLab), `boolean` (`"true" | "false"`, discrete `hold`-only), or `string` (discrete `hold`-only).
- `loop`: optional post-last-keyframe extrapolation — `cycle`, `pingpong`, `offset`, or `continue` (`offset` and `continue` apply only to numeric / vector types).
- `auto-orient`: optional boolean (`"true"`, default `"false"` omitted canonically), allowed only on `<picture>` `<animate property="position" type="vec2">`.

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

`trim` shifts start-anchored keyframes while keeping end-anchored and roving keyframes pinned to their anchors; `split` preserves continuity across the cut on `<picture>`, `<audio>`, `<present source="component">`, `<adjust>`, and item `<process>` hosts (subdividing curved `vec2`/`vec3` Bezier segments with De Casteljau so path geometry matches seamlessly on both sides) while retaining start-anchoring on the left fragment and end-anchoring on the right fragment.

`<audio>` supports optional first-class mixing attributes `gain` (`>= 0`, default `1`) and `pan` (`[-1, 1]`, default `0`, equal-power stereo panning; defaults omitted on canonical serialization), plus optional `<animate property="gain|pan">` and ordered `<process>` children:

```xml
<audio gain="0.8" pan="-0.25">
  <animate property="pan">
    <keyframe at="0/1" value="-1" easing="ease-in-out" />
    <keyframe at="2/1" value="1" />
  </animate>
  <!-- ordered audio process elements -->
</audio>
```

`layout` stores one base frame with explicit dimensions.

An optional `crop` selects a rectangle from the original displayed Source before `layout` fits it to the frame.
The `left`, `top`, `right` and `bottom` insets are fractions of the Source width or height. Each defaults to zero,
and opposing insets must sum to less than one. For Media the Source uses its display interpretation. For a
Component or a nested Composition it uses the extent of the published Picture. The crop belongs to the Item
and remains independent of frame placement.

`fit` is `fill`, `contain` or `cover`. `content-x` and `content-y` are optional normalized focal coordinates.
`cover` clips its fitted Picture at the frame edges before local Processes. Optional `mirrored="true"`
reverses the frame's local X axis. Optional `rotation-degrees` then turns the frame clockwise about its centre
in the parent Composition. Zero rotation and unmirrored orientation are the defaults. The writer normalizes
rotation to `[0°, 360°)`. The `x`, `y`, `width` and `height` attributes describe the unrotated frame.
New Media and nested Composition Picture
materialization use a centered frame with the selected Source aspect and `fit="fill"` when no layout is supplied.
Media and Composition Presents carry either a `picture` appearance (on a Picture Track) or an `audio` appearance (on an Audio Track). Component and Media Frame
Presents carry a `picture` appearance.
Each appearance may contain ordered `process` elements. A Media Picture may select a package
`reconstruction` for its mapped read, including a held Media Frame. The selected implementation samples a timed Picture.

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

Its closed local parameters are stored in the `parameters` child. Optional `parameter-ref` children reference
`target="operator"` parameter records, and optional `asset-input` children bind explicit Project Asset references tracked
by `indexNleProject`. Optional `active-start` and `active-end` attributes (supplied together, inside `[0, duration]` for
Item Processes or `0 <= active-start < active-end` for Track/Bus Processes) define the Process's active clock window:
outside that interval the upstream signal passes through unchanged, while inside it both `<animate>` (`at`, `edge="start"|"end"`)
and `<control-time>` evaluate on `[0, active-end - active-start]`, and trim/split edits slice `active-range`, `<control-time>`,
and `<animate>` together against that window.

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
`asset-input`, and optional `control-time` (explicit map or edge alignment) as a Process:

```xml
<adjust id="look" name="Color Grading"
        package="@hypit/color-fine" symbol="grade"
        start="0/1" duration="10/1" enabled="true">
  <parameters>{"exposure":0.2,"saturation":-0.05}</parameters>
</adjust>
```

An Adjust lives on a Picture `filter` or `effect` Track. Its active window is the intersection of the Adjust interval and the programme.
An Operator reads its authored control clock (`<control-time>`) and optional `<animate>` parameter tracks (evaluated on the host's own clock) through that window. Static parameter values live in `<parameters>` JSON while time-varying parameter keyframes live in sibling `<animate>` elements.

## Audio Tracks and Buses

Audio mixing is Composition-local and independent of Track order. Each enabled Audio Track sums its Items and Audio Transitions, applies its ordered Track-level `<process>` elements, applies its linear Track `gain` (`>= 0`, default `1`), equal-power stereo `pan` (`[-1, 1]`, default `0`) and optional Composition-clock `<animate property="gain|pan">` automation, routes its primary output to `audio-bus` (defaulting to `master`), and optionally taps post-fader parallel `<send to="..." gain="...">` signals (with optional `<animate property="gain">`) into other declared Buses of the same Composition.

```xml
<track id="a1" name="Dialogue" kind="audio" role="audio" enabled="true" audio-bus="dialogue" gain="0.9">
  <send to="reverb" gain="0.25" />
  <process id="a1-hp" package="@hypit/audio-fine" symbol="filter" enabled="true">
    <parameters>{"mode":"highpass","frequency":120,"width":1200}</parameters>
  </process>
  <!-- audio presents -->
</track>

<audio-bus id="dialogue" name="Dialogue" enabled="true" />
<audio-bus id="music" name="Music" enabled="true" gain="0.5">
  <process id="duck" package="@hypit/audio-fine" symbol="duck" enabled="true">
    <parameters>{"thresholdDb":-36,"ratio":10,"attackMs":30,"releaseMs":500}</parameters>
    <bus-input name="sidechain" bus="dialogue" />
  </process>
</audio-bus>
<audio-bus id="reverb" name="Reverb" enabled="true" gain="1" />
```

Every Bus ID referenced by an Audio Track, `<send>`, Bus `to`, or `<bus-input>` must be either the built-in `master` sink or an `<audio-bus>` explicitly declared in the same Composition. An `audio-bus` sums its incoming Track routes, upstream Buses, and parallel `<send>` taps, applies its enabled Processes in order, then its linear `gain` (`>= 0`, default `1`), stereo `pan` (`[-1, 1]`, default `0`), and optional Composition-clock `<animate property="gain|pan">` automation. Non-master Buses route their output to `to` (defaulting to `master`) and may also declare parallel `<send>` elements. `master` is the unique closed Audio output of the Composition and cannot declare `to`; it may be declared explicitly when adding master Processes, gain, pan, or automation. A disabled Bus emits silence and drops everything routed through it.

A nested Composition is a closed Audio box emitting its `master` mix: an Audio `<present source="composition">` reads that single mixed output on its parent Audio Track, identically to an Audio Media Present.

Track and Bus Processes operate on the Composition clock: `active-start` and `active-end` are Composition times and `control-time` maps Composition time. A Bus Process's primary input is `signal`, and each `<bus-input>` child binds another named Operator input to the processed, post-gain output of another declared Bus in the same Composition (for example, a sidechain key). Primary routing (`to`), parallel `<send>` taps, and `<bus-input>` references form one acyclic graph per Composition.

## Transitions and Mattes

```xml
<transition id="cut" name="Soft dissolve" outgoing="a" incoming="b" duration="1/5"
            package="@hypit/motion-fine" symbol="dissolve">
  <parameters>{}</parameters>
  <parameter-ref ref="shared-dissolve" />
  <asset-input name="luma" path="assets/wipes/luma.media.json" />
</transition>

<transition id="xfade" enabled="true" outgoing="voice-a" incoming="voice-b" duration="1/2"
            package="@hypit/audio-fine" symbol="crossfade">
  <parameters>{"curve":"equal-power"}</parameters>
</transition>

<matte id="mask" content="title" matte="shape" mode="luma" invert="true" />
```

A Transition joins adjacent Presents on one Track. Its medium is determined uniquely by that Track's `kind` (`picture` or `audio`). Optional `enabled` defaults to `true` (omitted on canonical
serialization when `true`); a disabled Transition, or one whose Track or endpoint Item is disabled, reserves its cut while bypassing evaluation. Its positive exact
duration centers on their common cut. Each half fits within its endpoint and may touch the nearest Transition window. Its package Controls use that authored duration. Optional `parameter-ref` children reference
`target="operator"` parameter records, optional `asset-input` children bind explicit Project Asset references
tracked by `indexNleProject`, and optional `<animate>` children animate package-declared parameters across the Transition duration. The optional `name` labels this relation in the editor.

A Matte names a Picture Present as `matte` and a Picture Present or Picture Adjust as `content` in
the same Composition. Optional attributes are `mode` (`alpha` default, or `luma`), `invert` (`false` default), and
`enabled` (`true` default). The source covers the full target time range and is reserved from direct Picture emission.
When enabled and its `matte` source Item and Track are both enabled, its sampled alpha or Rec. 709 luma (optionally inverted) in Composition coordinates weights the Present
contribution or mixes the Adjust's processed Picture with the accumulated Picture below the Adjust.

## Edit Groups

```xml
<group id="reveal">
  <member item="reveal-picture" />
  <member item="reveal-sound" />
</group>
```

A Group contains at least two distinct Item IDs in its Composition. An Item belongs to at most one Group.
Members can occupy different Tracks and time ranges (for example, paired Picture and Audio Presents from an audiovisual Media Asset or nested Composition). A move supplies all members and one shared time displacement; individual edge trims remain independent (enabling J-cuts and L-cuts without ungrouping).
Splitting grouped Items at one cut separates the right fragments into a new Group when at least two members are split together. Unlinking members or deleting their Items retains the Group ID
while at least two members remain and removes the Group otherwise.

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
