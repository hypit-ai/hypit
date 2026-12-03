# SVML

SVML is the XML-like persistent spelling of one `NleProject`. The TypeScript `NleProject` value is the semantic
schema; the SVML Reader, serializer, Project validator and delivery compiler must agree on every persisted fact.

SVML is data, not an evaluator. It contains no imports, variables, functions, conditions, loops, package code,
renderer program, execution request or editor state. A TypeScript/TSX author program may materialize ordinary NLE
facts, but reopening, editing and lowering the accepted SVML never reruns that program.

## Closed project structure, open package values

NLE owns the finite structure that every direct edit needs: Compositions, Tracks, Items, exact time, Picture layout,
Processes, Adjusts, Transitions, Mattes and explicit references. Installed packages own Component and Operator
behavior. SVML stores package-owned behavior as an unversioned npm package symbol plus a closed JSON object.

“Closed JSON” means JSON-compatible data with an object at its root. Nested objects, arrays, strings, finite numbers,
booleans and `null` are allowed. Functions, `undefined`, non-finite numbers, cyclic objects and runtime handles are not.
The package validates the fields and meaning of its values; NLE preserves the value without interpreting its paths.

This is the extension seam. A new Component, filter, transform, animation, caption style or audio treatment can define
a new closed value without adding an SVML element. Package versions remain selected by `package.json` and the project
lockfile, so package names and symbols in SVML are unversioned.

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
| `composition` | `id`, `name`, `width`, `height` | none | `track`, `transition`, `matte`, `group` |
| `track` | `id`, `name`, `kind`, `role`, `picture-enabled`, `audio-enabled` | none | `present`, `adjust` |

`root` references one Project-owned Composition. Sibling `composition` elements are listed in authored order.
Root selection and nested Composition references resolve by ID. `edit-rate` is a positive rational frame grid such as
`24000/1001`, defaulting to `30/1`. It is shared by all Compositions. Item times stay exact and delivery has its own rate. `width` and `height` define its positive, unit-neutral Picture
canvas. `track.kind` is `picture` or `audio`. The independent `picture-enabled` and `audio-enabled` booleans
gate the Track's contributions in each signal. Audio Tracks set `picture-enabled="false"`. A Picture Track can
carry Audio from its Presents. Tracks are authored bottom-to-top in one list.
Each Item reserves its half-open time window within its Track. Windows on one Track are disjoint, including
disabled Items. Picture Track order defines paint order. Audio contributions on different Tracks mix.
An accepted edit removes a previously occupied Track that becomes empty in the same transaction. Until that edit
commits, all commands in the transaction can still refer to the Track.

The programme ends at the latest Present's directly placed Picture or Audio edge. A Picture used as a Matte source
supplies only the alpha input to its relation. Audio on that Present can still extend the mix. Adjust windows apply
inside the programme. The edit range reaches the end of the
last authored Item. Item enablement and Track signal switches gate evaluation while preserving those boundaries.

Picture Tracks declare a `picture`, `text`, `subtitle`, `sticker`, `shape`, `filter`, `adjustment` or `effect` role. Audio Tracks
declare an `audio` or `effect` role. Text, subtitle and shape Tracks contain Component Presents. Stickers use Component
or Media Presents with a Picture appearance. Filter and adjustment
Tracks contain Adjust Items. Adjust Items use a filter, adjustment or effect Track. Items on those roles carry a name.
The authored Track order determines Picture paint order and the signal available to each Adjust.

## Present Items

Every Present has one source kind, exact Programme placement and one source-time mapping:

```xml
<present id="take" name="Take" source="media"
         start="0/1" duration="10/1" enabled="true">
  <media path="media/take.media.json" />
  <source-time>
    <linear target-start="0/1" target-end="10/1"
            source-start="0/1" rate="1/1" />
  </source-time>
  <picture>
    <layout x="0" y="0" width="1920" height="1080" fit="cover" />
  </picture>
  <audio />
</present>
```

| Element | Required attributes | Optional attributes | Children |
| --- | --- | --- | --- |
| `present` | `id`, `source`, `start`, `duration`, `enabled` | `name` | one source child, one `source-time`, optional `picture`, optional `audio` |
| `media` | `path` | none | none |
| `component` | `package`, `symbol` | `source-width`, `source-height`, `source-duration` | none |
| `composition` inside a Present | `ref` | none | none |

The `source` attribute selects exactly one shape:

- `media`: one `media` child and at least one of `picture` and `audio`;
- `media-frame`: one `media` and one `picture` child on a `picture` role Track. The `source-time` consists of
  one unwrapped `linear` with `rate="0/1"` spanning the Item. `source-start` identifies a readable video sample on
  the accepted Media clock;
- `component`: one `component`, one `parameters`, one `picture`, zero or more `parameter-ref` and `media-input` children;
- `composition`: one `composition ref`, one `picture` and one `audio` child on a `picture` role Track. An empty
  `audio` child reads the nested mix without occurrence-local Audio Processes.

Media paths are portable project-root-relative paths. Opening SVML does not inspect the target Media Asset.
A Composition occurrence references a sibling definition by id; definitions are reusable and cycles are invalid.

### Component parameters and Media inputs

```xml
<present id="board" source="component" start="2/1" duration="6/1" enabled="true">
  <component package="@project/ranking" symbol="board" />
  <parameters>{"entries":[{"id":"first","label":"First"}]}</parameters>
  <media-input name="entry:first" path="media/first.media.json" />
  <source-time>
    <linear target-start="0/1" target-end="6/1" source-start="0/1" rate="1/1" />
  </source-time>
  <picture>
    <layout x="120" y="80" width="1680" height="920" fit="contain" />
  </picture>
</present>
```

`parameters` contains the closed local parameters for this occurrence. `media-input` maps one package-owned
input name to one Media Asset. Input names are unique within an occurrence.

Optional source-side envelope attributes on `<component>`—`source-width` with `source-height` (positive logical source
dimensions, supplied together) and `source-duration` (positive exact seconds rational)—declare the Component's own
source canvas and source clock before NLE applies `crop`, `layout` fitting, or `source-time` retiming. They never leak
retimed Item duration or cropped layout dimensions into the Component.

| Element | Required attributes | Optional attributes | Content |
| --- | --- | --- | --- |
| `media-input` | `name`, `path` | none | empty |
| `parameter-ref` | `ref` | none | empty |

A component definition may declare disjoint groups of top-level parameter keys. A root-level record stores either
one component group (`target="component"`, the default) or a shared operator parameter preset (`target="operator"`).
Each `parameter-ref` names a matching record for the same component or operator symbol. For components, each group has
one source for an occurrence and referenced keys are absent from its local `parameters`. For Processes and Adjusts,
referenced operator records merge in order before local `parameters` overrides. Record names are unique within the
target symbol and group. References use the record ID.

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

`<layout>` supports optional transform pivot attributes `anchor-x` and `anchor-y` (finite normalized frame coordinates,
default `0.5`, omitted on canonical serialization when default).

Optional `<animate property="...">` elements inside `<picture>` define keyframed tracks over `x`, `y`, `width`,
`height`, `rotationDegrees`, or `opacity`. Each `<keyframe>` carries exact rational `at`, finite numeric `value`,
optional `edge` (`start` default, or `end` measured relative to Item duration), and optional `easing` (`linear` default,
`hold`, `ease`, `ease-in`, `ease-out`, `ease-in-out`, or `cubic-bezier(x1,y1,x2,y2)`). `trim` shifts start-anchored
keyframes while keeping end-anchored keyframes pinned to the end edge; `split` preserves continuity across the cut while
retaining start-anchoring on the left fragment and end-anchoring on the right fragment.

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
New Media and nested Composition
materialization use a centered frame with the selected Source aspect and `fit="fill"` when no layout is supplied.
Media Presents use their selected appearances. Composition Presents have both appearances. Component and Media Frame
Presents have a Picture appearance.
Each appearance may contain ordered `process` elements. A Media Picture may select a package
`reconstruction` for its mapped read, including a held Media Frame. The selected implementation samples a timed Picture.

## Processes and Adjusts

A Process is ordered, occurrence-local use of one package Operator:

```xml
<process id="grade" package="@project/picture-adjustments" symbol="grade" enabled="true"
         active-start="1/1" active-end="4/1">
  <parameters>{}</parameters>
  <parameter-ref ref="shared-grade" />
  <media-input name="reference" path="media/ref.media.json" />
</process>
```

Its closed local parameters are stored in the `parameters` child. Optional `parameter-ref` children reference
`target="operator"` parameter records, and optional `media-input` children bind explicit Media Asset references tracked
by `indexNleProject`. Optional `active-start` and `active-end` attributes (supplied together, inside `[0, duration]`)
restrict when the Process is applied in Item-local time; outside that interval the upstream signal passes through
unchanged, and trim/split edits slice or drop `active-range` accordingly.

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

An Adjust applies one package Operator to the signal accumulated below its Track position, and accepts the same
optional `parameter-ref`, `media-input`, and optional `control-time` (explicit map or edge alignment):

```xml
<adjust id="look" name="Programme look"
        package="@project/picture-effects" symbol="grade"
        start="0/1" duration="10/1" enabled="true">
  <parameters>{"contrast":1.1}</parameters>
</adjust>
```

The containing Track selects Picture or Audio. Its active window is the intersection of the Adjust interval and the programme.
The Operator reads its authored control clock through that window. Static values, keyframes and interpolation are package-owned JSON;
SVML does not add one element per effect or animated property.

## Transitions and Mattes

```xml
<transition id="cut" name="Soft dissolve" outgoing="a" incoming="b" duration="1/5"
            package="@project/transitions" symbol="dissolve">
  <parameters>{"softness":0.5}</parameters>
</transition>

<transition id="xfade" medium="audio" outgoing="voice-a" incoming="voice-b" duration="1/2"
            package="@hypit/audio-effects" symbol="crossfade">
  <parameters>{"curve":"equal-power"}</parameters>
</transition>

<matte id="mask" content="title" matte="shape" mode="luma" invert="true" />
```

A Transition joins adjacent enabled Presents on one Track. Optional `medium` is `picture` (default) or `audio`,
requiring both endpoints to carry the matching signal. Its positive exact duration centers on their common cut. Each
half fits within its endpoint and may touch the nearest Transition window. Its package Controls use that authored
duration. The optional `name` labels this relation in the editor.

A Matte names an enabled Picture Present as `matte` and an enabled Picture Present or Picture Adjust as `content` in
the same Composition. Optional attributes are `mode` (`alpha` default, or `luma`), `invert` (`false` default), and
`enabled` (`true` default). The source covers the full target time range and is reserved from direct Picture emission.
When enabled, its sampled alpha or Rec. 709 luma (optionally inverted) in Composition coordinates weights the Present
contribution or mixes the Adjust's processed Picture with the accumulated Picture below the Adjust.

## Edit Groups

```xml
<group id="reveal">
  <member item="reveal-picture" />
  <member item="reveal-sound" />
</group>
```

A Group contains at least two distinct Item IDs in its Composition. An Item belongs to at most one Group.
Members can occupy different Tracks and time ranges. A move supplies all members and one shared time displacement.
A split adds the right piece to the same Group. Unlinking members or deleting their Items retains the Group ID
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
