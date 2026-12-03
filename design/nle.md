# NLE Project

> Status: current owner design for direct audiovisual composition and its persisted editing grid.

## Purpose

An NLE Project is the durable author document that says what one edit is now. It owns named Composition definitions,
one Root Composition entry, direct Programme time, Track order, Present occurrences, Media,
component and local Composition references, source-time relations and NLE-owned spatial placement. It does not
persist renderer programmes, editor UI state or execution plans.

The Project is one owner object inside the wider Hypit Project Boundary. “Project” here means one editable NLE
document, not the directory-wide collection of Media, Generation, Scene and other owners.

An ordinary TypeScript/TSX author program may create the initial Project through an explicit materialization action.
That program is reusable source/module input to materialization. Once materialized, NLE commands edit the Project
directly; the Project serializes the current edit and delivers from that saved edit. SVML is
the NLE Project's current document representation.

The authoring boundary is described in [Component authoring](authoring.md). It deliberately keeps AIGC recipes,
semantic evidence, Scene state and renderer execution outside this document. Their selected results enter NLE through
ordinary References, Publications, Media adoption or explicit materialization.

## SVML document and NLE surface

The durable NLE Project is serialized as **SVML**, an XML-like markup representation owned by NLE. The NLE Reader and
serializer enforce the current Project schema, and delivery compilation consumes the resulting NLE Project snapshot.
The complete current element, attribute and closed-value contract lives beside the owner implementation in
[`packages/nle/SVML.md`](../packages/nle/SVML.md).

The SVML surface covers these author facts.

- `Composition` is a reusable local time and Picture-canvas definition;
- a `Present` is a temporal Item with a Media, Media Frame, Component or Composition source;
- a Composition Present is the parent timeline's Picture Item for the nested Composition, with Picture and Audio appearances;
- a `Track` is an ordered Picture or Audio editing row with a required role;
- text and subtitle Tracks contain Component Presents and display their authored text;
- sticker and shape Tracks contain Picture Presents for graphical overlays. A shape is a Component Present and can
  supply a Matte through its Picture alpha;
- a Picture Track with the filter role contains timed Adjust Items for named Picture looks;
- a Picture Track with the adjustment role contains timed Adjust Items for picture controls, including LUT grading;
- Item-local source-time mappings and Processes are stored on the Present;
- an `Adjust` is a timed Process over the signal accumulated below its Track position;
- a Transition is an explicit relation around an adjacent Picture cut;

NLE derives two time boundaries. The edit range reaches the last authored Item. The programme reaches the last
Present that directly places Picture into composition or Audio into the mix. Each signal's authored destination
determines the programme boundary. A Picture reserved as a Matte input supplies alpha to its consumer. Audio on
that same Present can still place sound in the mix. A nested Composition's authored Audio routes or its occurrence
Audio Processes supply that occurrence's Audio placement. Adjust Items supply processing windows.
Their authored ranges remain editable. An Adjust is evaluated over the intersection of its own range and the programme.
The Track signal and Item switches gate evaluation and preserve the programme boundary.
A timed black Picture Present at the tail places the desired black interval. A positive programme with no active
Picture produces the requested background at delivery. A nested Composition with an empty Picture canvas
contributes transparency to its parent. A nested Composition with no active Audio supplies silence.

The current SVML shape includes:

```xml
<svml id="edit" name="Edit" root="root">
  <composition id="root" name="Main" width="1920" height="1080">
    <track id="picture" name="Picture" kind="picture" role="picture" picture-enabled="true" audio-enabled="true">
      <present id="take" source="media" start="0/1" duration="10/1" enabled="true">
        <media path="media/take.media.json" />
        <source-time>
          <linear target-start="0/1" target-end="10/1" source-start="0/1" rate="1/1" />
        </source-time>
        <picture>
          <layout x="0" y="0" width="1920" height="1080" fit="cover" />
          <process id="grade" package="@hypit/picture-filter" symbol="filter"
                   enabled="true">
            <parameters>{"contrast":1.1}</parameters>
            <control-time>
              <linear target-start="0/1" target-end="10/1" source-start="0/1" rate="1/1" />
            </control-time>
          </process>
        </picture>
      </present>
    </track>
  </composition>
</svml>
```

SVML has a closed structural vocabulary and open package-owned values. It fixes Composition, Track, Item, exact time,
layout, Process and relationship structure. A Component, Operator or Reconstruction is selected by one unversioned
npm package symbol and carries one closed JSON object owned by that package. Nested objects and arrays are allowed,
while functions, expressions, runtime handles and non-finite values are not. NLE preserves these values, package
contributions validate and edit them, and npm plus the project lockfile select their implementation.

This boundary lets new Components, filters, transforms, caption styles and audio treatments enter without adding a
central NLE field or SVML element. Static values, keyframes and interpolation remain inside the exact package-owned
parameter value. NLE owns only the common temporal placement, Control mapping, ordered application and explicit
sharing of that value.

The Reader owns the exact complete schema. A Component Present references an installed package symbol. A Composition
Present references a local Composition definition whose child Items can be edited on their own timeline.

A Component occurrence maps package-declared Media slot identities to project-relative Media references. Its
installed authoring contribution can describe the current slots from the occurrence's closed parameters. Each slot
declares the required Picture or Audio members, including the distinction between constant and sampled Picture.
Editing a binding changes one occurrence. An unbound required slot is an editable draft and the Component
reports the missing input when evaluated.

SVML does not persist a second Display tree. The Host derives a frame-local display from the active Composition,
Track order, active Items, Item-local Processes and explicit audiovisual relations. The Composition owns one Track
order from bottom to top. Its Picture Tracks define local paint order;
there is no global `z` field. A nested Composition starts a new local ordering and appears in its parent as one
Present. The minimal syntax therefore does not need a generic stack or scope language. Lowering may build private
evaluation structures, but those are not NLE author facts.

Items on one Track occupy disjoint half-open time windows. This applies to every role and to disabled Items.
Picture layers use Track order. Audio contributions on independent Tracks mix on the Composition clock.

A Present-local Process uses exact Item-local Control time. A Process can align its Control interval to one edge of
its Present. Processing that covers several Presents uses a timed Adjust Item on a real Track; wrapping
the Presents in a nested Composition and applying an outer Process remains another explicit authoring choice.

### Filters, adjustments and effects

| Picture Track role | What the author selects | Timeline form and parameter owner |
| --- | --- | --- |
| `filter` | A named Picture look | An Adjust. The look's Operator defines which controls it exposes and how they produce the look. |
| `adjustment` | A set of standard Picture controls | An Adjust. The [standard adjustment Operator](nle-picture-adjustment.md) owns its parameter space for colour, tone and detail. |
| `effect` | A visual behaviour on an existing signal or a new contribution | An Adjust with an Operator, or a Present with a Component. Its exact symbol owns the behaviour and editable controls. |

Adjustment preserves the input Picture's geometry and alpha coverage. It may use position or neighbouring pixels for
controls such as vignette and sharpening. A ripple remaps Picture coordinates and belongs to effects even when held
at one instant. A named look and an adjustment preset may yield the same pixels. Each offering resolves through its
own exact package symbol and parameter contract. They can share ordinary rendering functions. The Track role
governs placement and product presentation. The symbol governs validation, rendering and editable fields. A
Present-local Process stays on its signal's processing chain and uses its own symbol there.

NLE owns the Picture's source crop and layout. A crop selects a rectangle in the Source's display coordinates.
The layout fits that rectangle into an Item frame with focal alignment and places the frame in the parent
Composition. A layout's `mirrored` bit reverses its local X axis and its clockwise rotation then turns
the frame about its centre. The angle is normalized to one turn. The stored position and positive dimensions
describe the unrotated frame. Source selection and placement are independent. Default Media and Composition placement creates
a centred source-proportional frame with `fill`. `contain` shows the entire selected source while preserving its
aspect ratio. `cover` preserves aspect ratio and clips the excess at the frame boundary. `fill` scales the two axes
independently. Picture Processes receive the fitted result in Item coordinates. The parent placement reflects
and rotates the processed Picture together with its frame. Item-local content transforms, opacity, colour treatment, frame
decoration and animated variants are package Operators. Audio gain, fades, envelopes and similar treatments are
Audio Operators. A product may install standard packages and present their fields as ordinary editing controls without
giving those fields central SVML meaning.

## Project, session and projections

| Layer | Responsibility | Lifetime |
| --- | --- | --- |
| NLE Project | Composition, tracks, Items, relations and the edit frame grid | SVML document |
| Product Session | Active Composition, navigation, Track locks and Track layout linking | Open editing session |
| Browser | Selection, playhead, zoom, scroll, tools and pointer gestures | Editor interaction |
| Projection | Timeline, Canvas and Inspector scenes | Rebuilt from current inputs |

The SVML root declares a positive rational edit rate through `edit-rate`, with a default of 30 frames per second.
Every Composition in the file uses that grid for frame addressing. Item placement, duration and source-time mapping
remain exact across grid changes. Delivery compiles the accepted Project with selected implementations and uses the
requested output rate.

## Bounded decentralized editability

SVML is the narrow durable waist between author-time programs and execution-time audiovisual programs. An author
program or package may compute initial facts, but SVML stores only the accepted Composition structure, exact time,
explicit references and closed values. In the other direction, SVML does not attempt to spell every renderer
operation: package Components and Operators render from their owned closed values. Variables, expressions,
functions and renderer graphs therefore belong on opposite sides of the Project document rather than becoming its
syntax.

### Document fields and editor bindings

The NLE Reader uses the document's discriminants, including `kind`, `source` and `role`, to identify the applicable
fields and their meaning. A `Present` reads the reference and source time for its declared source. An `Adjust`
reads its Operator, parameters and control time. A Track's signal and role determine the editing lane and its
presentation. The exact Component or Operator symbol selects the implementation for the package-owned values.

Every authored value displayed or edited in an NLE panel comes from an explicit SVML field or a referenced
SVML declaration. This includes occurrence names, text content, parameters and layout. A finite
editor projection can format those values, and it can follow explicit references for read-only observations such
as a Media Asset's dimensions. The referenced owner's facts, the form's control definitions and computed display
summaries retain their respective owners. The [NLE Editing Surface](nle-surface.md#field-display-and-writeback)
defines how forms bind back to SVML.

Editable package behavior is decentralized by the exact unversioned `(package, symbol)` already present in the
Project. The Project manifest and lockfile select the installed module; the Host indexes only that module's bounded
facets for symbols it owns. That selected module is the lookup authority for editing and lowering facets. A package
may contribute independently:

- lowering and terminal behavior for the real audiovisual result;
- a fixed Track role and readable source time for each Component symbol, plus a reader for authored text on text and subtitle Tracks;
- finite Inspector sections for Component and Operator parameters;
- pure authoring reducers that turn semantic operations into replacement closed values.

These facets never grant Project authority. They cannot inject product markup, create Tracks, persist session
state, choose transaction boundaries or mutate the Project directly. The Host recreates a facet from the current
snapshot, checks the Project revision and session locks, asks the owning package to reduce only its closed value, wraps the result
in an ordinary NLE transaction and submits it to the Project Service.

The three product surfaces retain different authority:

| Surface | NLE-owned edit | Package-owned contribution | Never an SVML fact |
| --- | --- | --- | --- |
| Canvas | Picture frame, fit, focus and occurrence selection | actual rendered pixels; a future proven need may add bounded semantic handles | selection outlines, guides and preview resource addresses |
| Inspector | occurrence, layout, source, Process timing and relationship structure | Component, Process and Reconstruction fields plus semantic reducers | control chrome and open/closed panel state |
| Timeline | placement, Track structure, Item names and move/trim/split | Component Track role, readable source time and factual text | color, row height, thumbnails, waveform, playhead and pointer drafts |

Moving an unlocked Item is NLE placement. Media, Components, local Compositions and Adjusts share the same trim
and split operations. NLE slices each Source or Control relation and the occurrence's attached Processes.
Studio allows splitting writable Items outside their Transition windows. A Matte content split keeps the original
relation on the left and gives the right fragment its own relation to the same source. Matte sources stay intact.
An edge-aligned Process follows the NLE rules below. The package owns the values sampled in its Control domain.

## First Project document

The first document format is the SVML representation of the NLE Project. npm and the project lockfile select its
implementation. The Reader and serializer operate on the current owner shape.

One Project contains an ordered, non-empty list of named Composition definitions and selects one by ID as its Root.
SVML sibling order is the Project's presentation order for listing definitions. The Root is the default preview,
lowering and delivery entry. Nested occurrences reference definitions by ID. `composition.move` changes the list
order by moving a definition before another definition or to the end. A Composition owns:

- a finite logical Picture canvas extent;
- ordered Picture and Audio Tracks;
- Track name and independent Picture and Audio switches;
- ordered Media and component Present Items plus optional explicitly timed Adjust Items;
- occurrences referencing other Composition definitions in the same Project;
- exact Programme-local start and visible duration;
- an Item-local piecewise source-time relation;
- optional Picture and Audio participation;
- one NLE-owned Picture frame, fit mode and focal alignment;
- ordered occurrence-local Picture and Audio Processes;
- exact Item-local Control time for Processes and Adjusts;
- explicit Picture Transitions between Presents and Mattes targeting Picture Presents or Adjusts;
- portable Media Asset document references;
- installed component package symbols, closed local parameters and optional Project parameter record references, and
  package-defined Media input references;
- optional package-owned reconstruction for an exact mapped Media Picture read.

Picture Tracks are ordered back-to-front. Their Item order is the direct paint order within a Track. Audio
contributions mix additively from both Track kinds. A Media Present uses Picture, Audio or both. Media placement
uses all accepted signals. Audio detachment repartitions an audiovisual Media Present into Picture and Audio
Presents of the same source, with independent edits thereafter. A Media Frame Present reads a fixed video sample
on a `picture` role Track and contributes Picture only. A Component Present supplies a Picture. A Composition
Present uses Picture and Audio together on a `picture` role Track.

The canvas is a unit-neutral logical Picture domain. It does not choose output pixels, frame rate or a background
colour. A visible background is an explicit Picture contribution; delivery policy may separately composite
transparency.

## Present and source time

A Present owns one Media, Media Frame, Component or local Composition occurrence. Its placement selects the span in the current
Composition and its source-time map selects the positions to read.

`sourceTime.pieces` are stored in the Item-local target domain `[0, duration]`, or in the retained authored clock
of a Composition Present with a [reading window](#nested-composition). The Project can validate that
target relation while the Source is offline. Lowering attaches the resolved finite Source domain and rejects a
relation that reads outside it. Move changes Programme placement; trim slices and rebases source time; slip shifts
source coordinates. Retime replaces the explicit relation and can update the visible duration in the same command.
The visible duration limits evaluation of that occurrence's authored Process timing.

A Source supplies readable time independently of the Present's placement. Timed Media and Compositions supply a
finite duration. Each Component definition declares readable source time as constant, timed with a finite duration,
or timed from zero onward. Trim preserves the source position of the retained time
and can expose more source where the boundary mapping has a valid extension. Constant sources continue to supply
the same picture while a window extends. A split creates two windows into the same authored source. Internal words,
animation events and other parameter values keep their original source coordinates. Delivery supplies each Component's
render callback with only its selected exact Source time. Content dimensions, internal events and animation rates
belong to Component parameters. For an open-ended timed Source, the compiler closes the finite read extent needed
by the occurrence internally; this extent does not become an authored Component duration.

Slicing retains authored mapping boundaries inside the selected range. Extending an edge continues its
boundary piece over the enlarged range. An edit computes cubic subdivisions in
exact rational arithmetic. A derived coordinate outside the exact wire range is stored at the nearest picosecond.
Both fragments of a split use the same projection of their shared source boundary.

An audiovisual Media Present uses the same Source mapping for both signals. Audio execution follows forward
curves by preserving local pitch on the output PCM grid. Picture execution selects samples from the mapped
Picture clock.

Media Present Items reference portable Media Asset documents. Opening and saving the Project performs no Media
inspection. The Host resolves a used reference only while lowering and supplies invocation-local `ResolvedMedia`.

A component Present stores an unversioned npm package symbol, closed parameters and optional package-defined names
mapped to portable Media Asset references. During lowering the Host resolves those references to invocation-local
Media resources before calling the selected package render contribution. The component supplies its local Picture extent and visual.
Missing packages, Media inputs and outputs fail with the exact Item and requested material.

Package authoring may derive a finite, potentially dynamic list of Media input roles from one Component occurrence's
closed parameters. The Project still stores a flat explicit name-to-Media-reference map. The package validates how
those names correspond to its internal rows or roles; NLE validates identity and portability without learning the
package's parameter structure. When a parameter edit removes a declared input, NLE removes the occurrence's binding
in the same transaction. An optional input can remain unbound during authoring, with the resulting picture defined by the Component.

## Item parameters and layout

Component Presents, Processes, Adjusts and Transitions store closed parameters. Package authoring and delivery select
their behavior by the exact package symbol. Presets supply initial parameters at placement. A Component definition may
declare disjoint groups of top-level parameters. A Component Present supplies each group inline or references one named
SVML Project record for its component symbol and group. NLE resolves one owner for each parameter key and routes edits there.
Creating a record copies the current effective group and binds its occurrence in one transaction. Returning to local
values copies the selected group inline. The resulting combined parameters drive text, timing, authoring and delivery.
A Picture stores its static frame directly. Source crop stays on the occurrence.
Timed content transforms belong to package Operators used through Processes and explicit Control time.
Their curves and perspective parameters remain package-owned closed values. NLE does not interpret motion paths,
projection angles or package interpolation rules. A processing implementation may declare spatial behavior through
its terminal visual contract. Reference coordinates, output support and raster allocation remain distinct: effects
may enlarge or move their content without changing the reference frame or the authored occurrence Layout.
These execution facts are disposable and never written back to the Project. Source Components retain their
source-only input contract; a Process consumes the fitted upstream Picture and its explicit Control clock.

Selection belongs to the NLE Product Session. A batch edit can target explicit occurrences and update their
own fields through one Project transaction. The resulting document records the edited values on each occurrence.
Track layout linking applies the current spatial edit to the Track's Items with their own Picture layouts.
The gesture carries relative movement, size and orientation. Inspector fields assign only the addressed values.
Crop and source timing belong to each occurrence and have separate edits.

A timed Media Picture can select package-owned reconstruction for its exact source read after source-time mapping.

A Media Frame references an accepted video and holds a single exact point in its Media clock. Its source-time
mapping is one unwrapped zero-rate segment covering the occurrence. The occurrence carries Picture layout,
optional crop and Picture processes. Move, trim and split use the ordinary Present operations. Trim and split
change the held interval and preserve the sample coordinate.

## Nested Composition

A Composition Present references another Project-owned Composition by local id; it never embeds another Project or a
recursive JSON subtree. The referenced Composition retains its own local Timeline and Picture canvas. The occurrence
owns parent placement, Picture layout and separate occurrence-local Picture and Audio Processes. One definition may
be used repeatedly by any number of Compositions. Unreferenced definitions remain valid author material, while direct
or indirect reference cycles are rejected with their path.

Composition definitions do not accept package parameters or Media inputs. Reusable parameterized visual concepts are
Components; nested Composition is direct NLE author structure. All definitions remain inside one NLE Project Service,
revision, undo history and savepoint.

Compilation keeps each referenced Composition in its own clock and canvas. Each parent Picture sample evaluates the
Composition Item's source-time relation, then samples the child at the resulting rational local position and boundary
side. Child cuts, control clocks and nested references resolve there. The Item applies its own layout and Processes
in the parent. This supports successive curved mappings without solving for child events in parent time.

A Composition Item may store an explicit reading window on its authored source-time clock. Its start is the offset
of the visible read and its duration is the full authored clock extent. Split, inward trim and roll within that clock
move the window edges while keeping the same mapping. Outward trim reveals retained time first, then adds a separate
continuation of the edge piece where the child supplies a valid range. The mapping retains the original coefficients
and records the boundary of the continuation so the original read keeps its audio processing phase. An explicit
speed edit authors a new source-time clock.
Audio evaluates each child mix in the child's clock and retimes it at the parent read, preserving the original
reader phase across a split or inward trim at the same Programme placement.

## Process and Adjust

SVML serializes occurrence-local processing as `process` and independently timed stack processing as `adjust`.
Neither is reconstructed from a hidden Display tree.

A Process is an authored use of one installed package Operator. A Present appearance owns an ordered list of
Processes, evaluated inner-to-outer after Source fitting for Picture or after Source use for Audio. Each Process stores
its stable package symbol, enablement, a closed parameter value and exact Item-local Control time.
Package display metadata and Inspector implementations are not Project facts.

An Adjust is an independently timed Timeline Item applying one Operator to the Picture or Audio accumulated below
its ordered Track position. The Track kind selects its medium. Outside the Adjust range, the accumulated signal
passes through unchanged. Compilation limits the Adjust to its authored range. A Track's role classifies the
Item for editing. The Operator and its parameters specify the processing.

A programme look is a Picture Adjust spanning the desired section. Its position in the Track order selects the
Picture it grades. Tracks above it compose onto the graded Picture. A look scoped to one Present instead uses a
Process with the same Operator and parameters in that Present's Picture appearance.
An Operator can grade its input with a 3D lookup table selected by its parameters. The Adjust owns the range and
stack position through the same fields as any other Picture Adjust.

The selected package Process or Adjust uses the `signal` input. The compiler maps Item-local Control time into
programme time. A Process can store explicit map pieces or align a fixed-duration interval to the Present's start
or end. Alignment maps that interval linearly to the stable Control domain and holds its boundary values outside
the interval. A shorter Present shows the portion next to the aligned edge at the same rate.

An explicit Process map has its own authored extent. It can extend beyond the current Item duration.
Playback intersects the map with the visible occurrence and preserves the full Operator Control domain. Retime
preserves the authored map, and restoring the Item duration makes previously hidden portions visible again.
Trim and roll slice explicit maps and resolve aligned intervals against the edited edges. Split preserves the
sampled curve on both fragments. The fragment with the original aligned edge retains the alignment, and the other
fragment keeps an explicit slice of the original map with the same Control duration.

## Transitions and Mattes

Transition and Matte are explicit relationships in one Composition.
A Picture Transition joins two adjacent Items on one Picture Track. Their common edge sets its cut. The Transition
owns a positive exact duration, centered on that cut. Both halves fit within their respective Items. Windows of
consecutive Transitions may touch. During the window, a package Operator receives both Picture inputs and
Control time over the authored duration. Each Item contributes its normal Picture elsewhere.

Roll moves the common edge by trimming both Items in one transaction. The two outer edges and the Transition
duration stay fixed. A split outside a Transition's half-window, including its outer boundary, preserves the
relationship on the fragment that retains the common edge. Both fragments keep their original Group membership.

The compiler extends the Picture read of each endpoint into the opposite half of the window. It follows the
terminal source mapping inside the readable Source and holds the exact readable edge when it reaches a source
boundary. A curved edge extends along its terminal tangent, with the same precision policy for derived
coordinates. Item-local Picture controls hold at the authored Item boundaries. Audio follows the authored Item
windows.

A Matte uses an enabled Picture Present as its source. Its alpha is sampled at the target's Composition
time and coordinates. For a Picture Present target, alpha weights that Item's Picture contribution.
For a Picture Adjust target, the Operator processes its complete accumulated input and the result is mixed with
that input per pixel. Alpha zero retains the input, alpha one selects the processed Picture, and intermediate
alpha interpolates the premultiplied Pictures. The Adjust's time window and Track position select when and
what it processes. Both targets must be enabled. The source must cover the complete target range, and its Picture
is drawn only as an input to the relationship. One target has at most one direct Matte, dependencies must be acyclic, and a Transition cannot
consume an Item reserved as a matte source. Audio evaluation follows each Item's Audio settings.
When splitting Matte content, the Item split command supplies `rightMatteId` for the new relation to the original
source. Both fragments must remain covered.

Transition Controls receive implicit linear mappings over the centered window. Compilation resolves Present Mattes
before Transition chains and applies Adjust Mattes at their Track position.

## Transactions and open lifetime

One opened NLE Project document has one NLE Project Service instance inside its Host. Views, Agents, CLIs and other
callers sharing that open document submit commands through the same Service. The Service owns its process-local
revision, serial command order, undo and redo history, dirty state, savepoint and observation. Reopening the document
creates a new Service and resets its revision; the number is never serialized in the Project.

One user or Agent gesture submits one revisioned Service transaction. Its commands are applied to a private Project
clone, the complete result is validated once, and either the Service publishes one new snapshot and revision or its
state remains untouched. A stale expected revision is rejected before mutation. The first command vocabulary covers
Project metadata, Composition add/update/remove, Track add/move/update/remove and Item
add/update/move/trim/slip/retime/split/roll/ripple-trim/detach-audio/replace/remove.
The transaction removes Tracks that had Items before the edit and are empty after all
commands run. Empty Tracks authored explicitly are valid, and a Track refilled within the same edit keeps its identity.
Undo restores the original Track together with its Items. Ripple scope is always an explicit Item set supplied by
the caller; Project editing does not infer a hidden selection, Track suffix or magnetic Timeline policy. Processes have direct ordered
add/move/replace/retime/remove commands rather than generic graph mutation. Transitions and Mattes each have direct
add/replace/remove commands; edits that invalidate their referenced Items reject the complete transaction.
Composition Groups record authored linked movement by Item identity. A Group has at least two distinct Items
from the same Composition, and each Item belongs to at most one Group. `group.link` links the given Items and
requires every member of any Group they touch. Extending one Group preserves its ID. Creating a Group or merging
several Groups uses the supplied ID. `group.unlink` takes a Group ID and its departing members. Both unlinking
and Item deletion retain the Group ID while at least two members remain and remove the Group otherwise.
Add, replace and remove commands address complete Group records. A move or ripple displacement supplies the
entire Group with one delta. Trimming and other Item-local edits address their chosen Item. Splitting adds the
new piece to the same Group.

The same package exposes the pure Project transaction underneath the Service so explicit programs can
transform a value without inventing an open lifetime. That pure function has no revision: concurrency is meaningful
only among callers of one open Service.

Owner readers, transactions and Services publish deeply immutable snapshots. A snapshot can be shared across
callers without copying author data; edits still go through owner transactions. Owner transactions also retain a
process-local change lineage over these snapshots. It records the
addresses touched by the transaction, including shared parameter records. Snapshot observations supplied by the Service
and Surface preserve that lineage. Preview compilation can compare committed revisions, undo/redo and sibling draft
candidates through their common base without diffing the complete Project. Container membership/order changes
invalidate the address space. Unrelated snapshots or an unavailable bounded ancestry request fresh preparation.
These observations do not authorize arbitrary path writes, change optimistic revision checks or enter SVML.

Persistence stays explicit. A Host captures an owner save snapshot, serializes that Project, performs the file
write, and acknowledges that exact captured history state. Editing may continue during I/O; acknowledgement of an
older state leaves newer edits dirty. A reload invalidates outstanding save snapshots. Studio selects a shared
document autosave policy; the Service itself does not initiate file writes. External file changes are accepted only through explicit reload or reopen; the Service performs no
background hash comparison. File watching and platform file I/O remain Host or adapter concerns.

## Authoring planners and disposable indexes

Pure materialization planners translate explicit caller choices into ordinary Project transactions for Media Asset,
component and local Composition Presents, Adjust Items and Transitions. At a direct Picture cut, the outgoing Item ends where the incoming Item begins. Transition materialization stores the
pair, duration and selected Operator as one relation. The planners perform no file access, package evaluation or
Service mutation. A direct spatial planner translates crop, frame, fit and focal alignment into Item transactions. The Editing Surface owns candidate drafts through these same planners;
pointer geometry and snapping remain browser interaction.

An author-program materializer is another explicit caller of these planners. It evaluates a finite TSX author program
at author time, assigns stable ids and emits ordinary Project transactions. It may leave a Component Present opaque or
materialize an editable local Composition when the component publishes that boundary. It never stores TSX source text,
arbitrary expressions or an AIGC graph in the Project.

A disposable Composition or Project index accelerates lookup of Items, Media Asset users, component users,
Composition users and relation participants. It is rebuilt from one exact snapshot and is
never serialized or treated as another authority.

## Delivery compilation

The delivery compiler reads one accepted NLE snapshot, its resolved Media, and selected npm render contributions.
The compiler consumes NLE's authored signal destinations and programme boundary for the selected Composition.
Each Track's Picture switch gates its Presents, Picture Adjusts and Matte source contributions. With the source
Track's Picture switched off, the target evaluates in full and the Matte relation is retained.
The Audio switch gates the Track's Audio Presents and Adjusts, including Audio carried by Picture Presents.
Picture fitting places source content in the Item's local
frame, then places that frame on the Composition canvas. Picture and Audio of one Media Present share exact placement
and source-time mapping. The compilation request selects how the resulting programme is sampled.

When a Picture branch is restricted to an interval, compilation carries that frame coverage through every
descendant, including nested Composition clocks, Media reads, Component samples and Control mappings.
Disjoint branches stop before expanding their inputs. Timed Adjusts therefore compile only the portions of
the underlying Picture each branch can display; stacking Adjusts does not repeatedly expand the complete programme.

The Component receives its effective parameters and resolved Media inputs. Component delivery either supplies the bounds of its
Picture directly or measures the intrinsic extent of its in-flow HTML with resolved resources before spatial compilation.
Component source dimensions come from its parameters or intrinsic content. Source measurement determines the input
region for crop and fit. Item Layout determines only the downstream fit and placement, independently of source rendering.
The compiler produces a frame-addressed `HtmlProgram` and a continuous `AudioProgram` as requested.
See [delivery compilation](html-video-delivery.md).

The [incremental preview protocol](html-video-delivery.md#增量预览协议) defines closed inputs, compilation records and
versioned execution updates. NLE retains parameter values, explicit source relations,
Process scopes and Adjust placement. The delivery compiler owns disposable dependency records and resolves closed
Component and Operator inputs. Inspector presentation does not define render dependencies, and Adjust continues to
use the same Operator as occurrence-local processing.

## Current implementation boundary

The following capabilities are outside the current implementation:

- local file/process implementations.

Known structural gaps in SVML expressiveness, Surface guards, incremental change lineage and delivery/preview
execution are tracked in [NLE and SVML architecture review](nle-architecture-review.md).

## Package shape and required behavior

`@hypit/nle` is the first release boundary. Project schema, the current document Reader and serializer, exact time
editing, Picture fitting and the per-document Project Service share one owner and release lifecycle.
The TSX materializer is exposed through `@hypit/nle/authoring`. The editing port and its projections begin at `@hypit/nle/surface`. Platform
file I/O and audiovisual execution remain outside it.

The implementation preserves these invariants:

- strict parse/serialize preserves the current Project facts;
- failed multi-command transactions do not mutate their input;
- Project serialization contains no session revision;
- stale Service revisions are rejected without mutation, while undo, redo and savepoints remain session-local;
- trim, slip and retime preserve exact piecewise source-time meaning;
- split and roll exactly subdivide or extend source-time relations while preserving their stated outer edges;
- ripple moves only its explicit scope, and detached Audio becomes an independent valid Present;
- ordered occurrence Processes and Programme Adjusts compile with exact control mappings;
- Transition chains and acyclic Matte dependencies bind their named Picture inputs without painting
  Matte sources independently;
- Media and component Presents compile headlessly into Picture or Audio programs for the requested output;
- component Media inputs resolve at the Host seam and reconstruction remains attached to the selected mapped read;
- Operator parameters and static Picture layouts belong to each occurrence. Components can also reference named Project
  parameter records;
- materialization and direct spatial planners produce ordinary atomic Project transactions;
- disposable indexes derive reverse references from canonical Project facts;
- one Project owns a Root plus reusable acyclic Composition definitions, whose Picture reads evaluate exact rate, reverse,
  hold, wrap and curves in each child's local clock;
- Picture contain, cover, fill and focal placement lower to the expected spatial maps;
- disabled Tracks, Items and Processes and missing materials produce precise observable behavior;
- lowering consumes SVML facts and selected implementations.
