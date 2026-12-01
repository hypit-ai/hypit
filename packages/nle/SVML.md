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
| `parameter-record` | `id`, `name`, `package`, `symbol`, `group` | none | one `parameters` |
| `composition` | `id`, `name`, `width`, `height` | none | `track`, `transition`, `matte`, `group` |
| `track` | `id`, `name`, `kind`, `role`, `picture-enabled`, `audio-enabled` | none | `present`, `adjust`, `layout-item` |

`root` references one Project-owned Composition. Sibling `composition` elements are listed in authored order.
Root selection and nested Composition references resolve by ID. `edit-rate` is a positive rational frame grid such as
`24000/1001`, defaulting to `30/1`. It is shared by all Compositions. Item times stay exact and delivery has its own rate. `width` and `height` define its positive, unit-neutral Picture
canvas. `track.kind` is `picture`, `audio` or `layout`. The independent `picture-enabled` and `audio-enabled` booleans
gate the Track's contributions in each signal. Audio Tracks set `picture-enabled="false"`. A Picture Track can
carry Audio from its Presents. Tracks are authored bottom-to-top in one list.
Each Item reserves its half-open time window within its Track. Windows on one Track are disjoint, including
disabled Items. Picture Track order defines paint order. Audio contributions on different Tracks mix.
An accepted edit removes a previously occupied Track that becomes empty in the same transaction. Until that edit
commits, all commands in the transaction can still refer to the Track.

The programme ends at the latest Present's directly placed Picture or Audio edge. A Picture used as a Matte source
supplies only the alpha input to its relation. Audio on that Present can still extend the mix. Adjust windows apply
inside the programme. Layout Items supply layout values to their consumers. The edit range reaches the end of the
last authored Item. Item enablement and Track signal switches gate evaluation while preserving those boundaries.

Picture Tracks declare a `picture`, `text`, `subtitle`, `sticker`, `shape`, `filter`, `adjustment` or `effect` role. Audio Tracks
declare an `audio` or `effect` role. Text, subtitle and shape Tracks contain Component Presents. Stickers use Component
or Media Presents with a Picture appearance. Filter and adjustment
Tracks contain Adjust Items. Adjust Items use a filter, adjustment or effect Track. Items on those roles carry a name.
The authored Track order determines Picture paint order and the signal available to each Adjust.

## Layout Items

```xml
<track id="layout" name="Layout" kind="layout" role="layout"
       picture-enabled="false" audio-enabled="false">
  <layout-item id="follow-speaker" path="layouts/interview.layout.json"
               start="3/1" duration="1/1" enabled="true">
    <source-time>
      <linear target-start="0/1" target-end="1/1" source-start="0/1" rate="1/1" />
    </source-time>
  </layout-item>
</track>
```

A Layout Item accepts `id`, `path`, `start`, `duration`, `enabled` and an optional `name`. Its `source-time`
covers the Item's whole duration. The file path is relative to the Project root. A Picture's `<layout item="…" />`
references an enabled Layout Item in the same Composition that covers its full interval. Several Picture Items can
use the same Layout Item. A Layout track accepts only Layout Items and contributes no Picture, Audio or delivery
duration.

The UTF-8 `.layout.json` file has exactly these top-level keys.

```json
{
  "format": "hypit.layout-source",
  "sampleRate": { "numerator": 2, "denominator": 1 },
  "samples": [
    { "x": 120, "y": 80, "width": 1680, "height": 920, "fit": "cover" },
    { "x": 160, "y": 96, "width": 1400, "height": 920, "fit": "cover", "contentX": 0.6 }
  ]
}
```

Each sample has the exact shape of an inline layout in the NLE API. Optional values use the ordinary layout
defaults on every sample. The ordered samples occupy half-open intervals at the stated rational samples per
second. Source duration equals the sample count divided by the sample rate. The Layout Item's own mapping selects
samples in that finite range. Transition edge extension holds the consumer's first or last layout according to the
side being extended.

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
| `component` | `package`, `symbol` | none | none |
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

| Element | Required attributes | Optional attributes | Content |
| --- | --- | --- | --- |
| `media-input` | `name`, `path` | none | empty |
| `parameter-ref` | `ref` | none | empty |

A component definition may declare disjoint groups of top-level parameter keys. A root-level record stores exactly the
keys of one group for one component symbol. Each `parameter-ref` names a record for the same component symbol.
Each group has one source for an occurrence. Referenced keys are absent from its local `parameters`. The installed
component receives the combined parameters for text, source-time validation and rendering. Record names are unique
within the component and group. References use the record ID.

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
<picture>
  <crop left="0.25" />
  <layout x="0" y="0" width="1920" height="1080"
          fit="cover" content-x="0.5" content-y="0.5" rotation-degrees="15" />
  <reconstruction package="@project/picture" symbol="nearest">
    <parameters>{}</parameters>
  </reconstruction>
  <!-- ordered process elements -->
</picture>
```

`layout` accepts a frame with explicit dimensions or a Composition-local Layout Item:

```xml
<layout item="follow-speaker" />
```

An optional `crop` selects a rectangle from the original displayed Source before `layout` fits it to the frame.
The `left`, `top`, `right` and `bottom` insets are fractions of the Source width or height. Each defaults to zero,
and opposing insets must sum to less than one. For Media the Source uses its display interpretation. For a
Component or a nested Composition it uses the extent of the published Picture. The crop belongs to the Item
and remains independent of a linked layout.

`fit` is `fill`, `contain` or `cover`. `content-x` and `content-y` are optional normalized focal coordinates.
A Layout Item reference supplies the complete layout from its sample, including fit and focal alignment.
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
<process id="motion" package="@project/picture-effects" symbol="transform" enabled="true">
  <parameters>{"kind":"constant","state":{"rotationDegrees":0}}</parameters>
  <control-time>
    <linear target-start="0/1" target-end="10/1"
            source-start="0/1" rate="1/1" />
  </control-time>
</process>
```

Its closed parameters are stored in the `parameters` child.

An occurrence-local Process can align the start or end of its Control interval to the corresponding Present edge:

```xml
<control-time edge="end" duration="1/6" control-duration="1/4" />
```

`duration` measures the interval on the Present, and `control-duration` measures the complete Operator Control
domain. The example plays a quarter-second curve in the last sixth of a second of the Present. The curve holds at
its boundaries outside that interval. A short Present crops the curve at the free end. An explicit Process map may
also specify `control-duration` to retain the complete domain when a split preserves only part of the curve.
The explicit map may extend past the current Item end. Evaluation uses its visible portion, and retime preserves the
authored map.

An Adjust applies one package Operator to the signal accumulated below its Track position:

```xml
<adjust id="look" name="Programme look"
        package="@project/picture-effects" symbol="grade"
        start="0/1" duration="10/1" enabled="true">
  <parameters>{"contrast":1.1}</parameters>
  <control-time>
    <linear target-start="0/1" target-end="10/1"
            source-start="0/1" rate="1/1" />
  </control-time>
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

<matte id="mask" content="title" matte="shape" />
```

A Transition joins adjacent enabled Picture Presents on one Track. Its positive exact duration centers on their
common cut. Each half fits within its endpoint
and may touch the nearest Transition window. Its package Controls use that authored duration. The optional `name`
labels this relation in the editor. A Matte names an enabled Picture Present as `matte` and an enabled Picture
Present or Picture Adjust as `content` in the same Composition. The source covers the full target time range.
Its alpha in Composition coordinates weights the Present contribution or mixes the Adjust's processed Picture
with the accumulated Picture below the Adjust.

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
