# NLE Editing Surface

The NLE Editing Surface exposes Project transactions and finite Timeline, Canvas and Inspector projections.
It composes one open `NleProjectService`, selected package contributions and an editing context supplied by the caller.

```text
NLE Editing Surface
├─ NLE Project Service        SVML facts, revision, history and savepoint
├─ Editing context            active Composition, locked Tracks and layout-linked Tracks
├─ Selected package contributions
└─ Timeline, Canvas and Inspector projections
```

A Studio Product Session owns its editing context. A new session starts at the SVML root with empty sets of locked and layout-linked Tracks.
When a Project edit removes the active Composition, Studio returns to the current root. It discards locks for removed
Tracks and any layout linking associated with them. The direct Surface API defaults to the root Composition with
unlocked and unlinked Tracks when the caller supplies no context.

## Commands and observations

The Surface exposes status, open, Timeline, Canvas, Item Inspector and Transition Inspector observations. It projects
frame coordinates using the Project's edit rate. Observation resources and package projections are invocation-local.

Every mutation checks the expected Project revision. The Surface resolves current capabilities and checks session
locks against the touched Tracks before and after the complete transaction. A Transition mutation touches its
endpoint Tracks. Project undo and redo replay the one owner history. A lock or navigation change
affects the current session and invalidates its relevant projections.

Receipts report the current Project revision, dirty and history state, whether the Project changed and the
invalidated projections. The Surface forwards Project Service changes and releases its subscription when closed.
File writes, transports, Media catalogs and audiovisual Executors belong to the caller's composition.

## Session drafts

Each Editing Surface owns at most one candidate draft over its shared Project Service. The browser keeps raw
input, pointer geometry and a transport handle; it does not own a second editable Project. The candidate has an
open-Surface lifetime and is never serialized to SVML. Closing or cancelling it discards the candidate.

`begin` pins the accepted Project revision and editing context. `replace` carries a monotonically sequenced,
complete list of semantic edits relative to that base, rather than deltas relative to a previous request.
The Surface uses the same authoring planners, Track guards and component validation as accepted commands.
An invalid newest replacement removes the preceding candidate from preview. Stale sequence numbers, reuse of a
sequence for different edits and changes to the base revision or editing context reject without committing.
The caller must cancel and begin again after a conflict; there is no implicit rebase.

`commit` carries the final edit payload and an operation identity. It validates and submits one owner transaction,
creating one undo step, independently of preview completion or file I/O. The most recent 64 commit receipts can be
retried by the same operation identity and payload. Closed draft identities remain closed throughout the Surface
lifetime, including after receipt eviction. A cancelled draft cannot be resurrected by delayed traffic.

`draftSnapshot()` exposes a valid candidate to the preview caller, preserving the owner transaction change lineage
through immutable snapshot observations. Replacing a draft compares through its pinned base; cancellation can return to that base
without pretending the last candidate was committed. Ordinary owner observations and export continue
to read the accepted Service snapshot. Candidate changes do not advance the accepted revision, dirty state, history
or savepoint. The protocol types live in `packages/nle/src/surface/draft-types.ts`; transport is a Studio adapter.

## Presentation and authoring facets

Explicitly selected installed component packages may contribute bounded presentation and authoring facets. Timeline
presentation supplies readable titles and text from the Item and its authored values. Inspector presentation can
provide finite fields and process-local operation projectors.
Neither can inject markup, create Track structure, persist UI state or acquire Project authority. A separate
authoring contribution must accept an Inspector operation and plan an ordinary Project transaction before an edit is
possible. npm installation and the selected Host decide which contributions exist; a missing or duplicate symbol is
observable.

Presentation and authoring remain separate facets even when one package supplies both. Studio owns Timeline styling
and reads source previews from the Media or audiovisual executor. An Inspector contribution uses the product's finite control vocabulary;
its process-local operation projector is removed from the Scene before transport. The browser returns a stable
section/field address and scalar value, then the Host recomputes the operation from the current snapshot. It never
submits a package JSON path or executes package code.

The Inspector vocabulary includes scalar fields and finite collections. A collection contains package-owned stable
row ids, finite row fields and optional actions. Field ids are unique in their section. A row action is addressed
by section, collection, row and action ids and is resolved from a fresh projection at the expected revisions. The
browser receives data and action availability. The owner reducer replaces the current closed value. Canvas remains
Item-level until a selected package proves a need for bounded semantic handles.

A foldout collection can declare `listEdits` and project one or more rows. Studio numbers each foldout from
the collection's title and current row order. The package supplies row fields, stable row ids, and one projector
for append, remove and move. `inspector.list` addresses the Item, section and collection at the expected Project
revision. Move identifies a row and its next neighbour, with `null` for the end. The Surface checks the row
addresses and prevents removal of the last row. The package validates the resulting parameters and supplies the
new row's defaults. The authored array records order.

A collection can project its rows as selectable swatches. Each row supplies an sRGB colour and keeps its stable id.
The package can mark a swatch as modified. Selection stays in Studio. A collection can provide a colour sampling field, which submits a hex value via the same
section and field address as other scalar edits.

A bounded number with a step can opt into a slider beside its number field. The presentation can choose the rail's
fill origin, a predefined color scale, or an sRGB sample and the color channel to vary. Both controls share a field
address and numeric value. A row action can request the trash icon and provides its tooltip and accessible label.

An `exact-time` field projects and edits a nonnegative `ExactTemporalValue`. A field can require a positive time.
It can request frame display at the Project's edit rate. Both seconds and frame input produce exact seconds for
the same operation. An `exact-time-range` field projects and edits a start and end together, or `null` for an
unset interval. The Surface validates the exact values and the interval before invoking the package operation.

A form may declare colour curve plots. The package provides input axes, ordered points, initial points, point limits and an
operation projector. Mapping curves share a graph. Selective curves can be stacked with signed output bounds.
Studio draws shape-preserving curves, holds selection and sampling locally, and submits insertion, movement,
removal or reset as one revisioned edit.
An insertion supplies the point's stable id so following operations can address it before the Inspector projection arrives.

A form can declare color wheels with shared bounds and strength and separate OKLab offsets for each tonal range.
The package owns the published values and resolves each operation. The client submits both chromatic coordinates together
and uses the same revisioned gesture handoff as curve points.

Component, Operator and Transition presentations can each publish one root form with fields and optional
foldouts and collections. The standard adjustment operator publishes forms for its defined editing areas.
NLE assigns stable section addresses and Studio arranges the forms into sections and pages. Attached Processes
each carry a form in chain order. The Studio subtitle list is derived from the Timeline projection. Edits use
the section and field or collection addresses in the Inspector projection.

A managed-parameter field exposes the current reference and the compatible Project records for its declared group.
Each option reports its use count across the Project. The field accepts selecting a record, keeping a local copy,
creating and selecting a new record from the effective values, renaming a record, or removing an unused record.
NLE checks the addressed group, name uniqueness and reference integrity on the current revision.

A timed-text collection associates each row's display text with an `exact-time-range` field in source time. The package binds
text, whitespace, paired time and list operations to its own values. Reordering supplies the moving text and timing
row and the row it should precede, or the end of the list. Studio keeps the available separator and deletion controls
at their display positions during a reorder and renders the table before the form's scalar fields.

### Field display and writeback

NLE binds structural controls to the fields selected by the SVML Item's kind and source and its Track's role. For Component and
Operator values, the selected package binds its field and row ids to the explicit parameters it owns. The binding defines what to read, how to format it in a finite control and which authored value to replace
when edited. The Host applies the write to the addressed occurrence through a revisioned Project transaction.

An Item or Transition name in SVML is an authored label. The Editing Surface projects display titles from the source.
Media and frozen frames use the Media display filename, and a Composition reference uses the referenced Composition's name. Component, Adjust, attached Process and Transition titles come from the exact
installed symbol's presentation. A presentation declares a nonempty default title, can provide a `titleMessage`
key and can localize form labels with the package message resolver supplied to `project(context, text)`.
The same field and option identities and writeback operations apply across locales.
A bare symbol remains readable through its symbol identifier.

The Project owner, Surface and Delivery resolve the same installed Component definition for Track role and readable
Source clock. SVML reading is structural and works independently of the installed packages. Text and subtitle Components
provide a pure `readText` function over their authored parameters. The Surface supplies both the plain text and title,
and the Timeline uses the text when present.

The [Studio Inspector design](nle-studio-inspector.md) defines how the product arranges these projections for each selection state.

The selected Item and its Track determine the Inspector write target and lock guard.

The Canvas projection exposes only Item-level Picture frames owned by NLE. It does not inspect a Component's private
render tree merely because the renderer can expose pixels or DOM. Source extent is an invocation-local observation;
the authored crop, frame, orientation, fit and focus stay Project facts. The projected fitted content uses the selected Source
extent. Session track locks constrain the spatial capabilities offered through that editing surface. Editing a crop
checks the selected Item's Track.
The Timeline reports the count of Items with Picture layouts and the Track's session linking state.
A linked spatial edit plans one transaction over those Items. Canvas gestures replay movement, rotation, scale and
handedness about each Item's corresponding anchor. Inspector input replaces the addressed field on each target.
Crop addresses the selected Item.

## Package

`@hypit/nle/surface` is the NLE release's typed editing port and the entry point for Timeline, Canvas and Inspector
projections and their authoring and presentation contributions.
