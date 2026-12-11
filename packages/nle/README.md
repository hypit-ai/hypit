# `@hypit/nle`

Durable direct audiovisual composition, exact edit transactions, one open Service per Project document.

An ordinary TypeScript/TSX author program may materialize an initial Project through an explicit authoring action,
but the Project document is the authority for subsequent edits. Its current SVML serialization is owned by this
package; it is not a separate authoring or renderer IR. NLE edits reopen and lower the saved Project
without re-running the TSX program.

The NLE Project owns an ordered set of reusable Composition definitions, one root Composition ID, separated Picture
(`canvas`, role-typed Picture Tracks, Picture Transitions) and Audio (Audio Tracks, Composition-local Audio Buses,
first-class Audio Crossfades) domains, Items and their exact time, spatial placement and Edit Groups. Selection,
playhead, zoom, previews and delivery policy live in the host and product layers. The document stores portable Media
references and package symbols.

Components, Processes, Adjusts and Transitions use closed parameters. Component Items can store a declared parameter
group inline or reference a named Project record. The Editing Surface resolves the group and plans an edit to its authored source.
Picture `<layout>` defines the static occurrence-local source-fitting frame and optional 2.5D perspective pose
(`rotation-x`, `rotation-y`, `rotation-z`, `perspective`, `backface-visible`), while unified `<animate>` tracks animate
first-class Picture/Audio properties (including 2D spatial Bezier motion paths, `roving` waypoints, `auto-orient`,
and 2.5D rotation/perspective tracks) as well as open package parameters on Components, Processes, Adjusts, Masks,
Transitions, Audio Tracks, Buses, and Sends. Package Processes also support explicit Control time and optional
`active-range` clock windows.

Component Items may bind package-defined input names to portable Media Asset references. The Host resolves those
references before rendering the Component Picture. Multi-layer `NleComponentScene` outputs support nested `group`
layers (with optional isolation), `offscreen` layers, and topological `layerInputs` DAG references across `canvas`
and `shader` layers. A timed Media Picture can select a package sampling implementation for its exact source read.

`NleProjectService` owns the process-local revision, undo/redo, dirty/savepoint state and observation for one open
Project. The Project file contains none of those session facts. Saving and reload remain explicit Host operations;
the Service does not hash or monitor files in the background.

Readers and Service snapshots return immutable Project values. Owner transactions attach process-local change
lineage to those snapshots so preview consumers can locate changed inputs without comparing every Item. The
lineage is not serialized into SVML; an unrelated snapshot requires fresh preparation.

`@hypit/nle/node` opens SVML in a Node ProjectHost through `openNodeNleProject`. The lease exposes the canonical
file path and the shared Project Service. The Node owner provider handles revision-checked save and reload.

Pure Project commands cover direct move, trim, slip and retime as well as exact split, roll, explicit-scope ripple
trim and attached-Audio detachment. A Composition Group records the author's linked-movement intent across Items.
Pure materialization, spatial-authoring and Process-parameter planners produce those same transactions, while the
disposable Composition index derives reverse lookups without adding persistent facts.

A Composition Present references another definition in the same Project. References are reusable and acyclic; all
definitions share one Project Service and save lifetime. Compilation evaluates each child in its own canvas and clock,
through the Item's source-time map. This supports nested affine and curved Picture reads. Split and trim within the
authored clock select a new reading window on the same map.

Present appearances may own ordered occurrence-local Picture and Audio Processes. Independently timed Adjust Items
process the Picture accumulated below their Track position. Picture Processes and Adjust Items may carry an optional
self-contained `<mask>` (multi-path vector Power Window or project Media alpha/luma channel) to localize their effect
via `alpha-mix`. Audio routes through Composition-local Audio Buses, whose Processes may read other Buses as sidechain
inputs. All retain exact Control time, explicit enablement and closed parameters, and compile to their selected effect
implementations; package UI metadata and executor plans are not persisted.

Items have disjoint temporal windows within each Track. Transitions are explicit multi-Item Project relations owning a
duration centered on an adjacent cut, and lower to effects with named `outgoing` and `incoming` inputs.

The persistent root is `<svml>`. Project-local `components/` (including adopted `components/library/` packages) are the
primary runtime source, with optional `package.json` + lockfile when external npm dependencies are installed.
The complete current element, attribute, closed-JSON and validation contract is documented in [SVML](SVML.md).

## Composition Source subpath

`@hypit/nle/authoring` provides a JSX factory and `materializeComposition` for project programs. A caller resolves
accepted inputs and passes them to the synchronous Composition Source. The result is an ordinary, validated
`NleProject` that can be serialized with `serializeNleProject`. The subpath does not load files, run models, or
write to an existing edit. `projectSourceInstant` and `projectSourceRange` map exact source-local evidence through
a selected finite forward affine placement.

## Editing projections

`projectNleTimeline` joins the active Composition with session Track locks and finite invocation-local Item
observations. Each Track exposes its required SVML role. Component definitions declare a fixed role and readable
source time per symbol. Text and subtitle definitions read plain text from the authored Item parameters.

The Surface exposes trim and split for Present sources with the applicable Track locks and relation constraints.
NLE defines time-window edits for source maps and Process Control time. Packages own their internal parameter values.
Inspector contributions provide finite fields whose process-local operation projectors are stripped from the Scene.
Only a separately installed authoring contribution can turn such an operation into an ordinary Project transaction.
This is bounded decentralized editability rather than package-owned UI. The Project's `(package, symbol)` resolves
facets only from explicitly selected installed packages. Component definitions provide placement, readable source time
and plain text. Authoring declares parameter operations, and Inspector fields expose controls whose functions stay behind
the transport boundary. An authoring reducer replaces only its owned closed value, after which the Host submits an
ordinary guarded Project transaction. Packages cannot inject markup, invent Track commands or persist session
state.

Inspector sections may also contain finite collections. Rows retain stable package-owned identities, while their
finite fields reuse the same backend-projected operation and guarded transaction path as scalar fields. The browser
never addresses a closed value by array index or arbitrary JSON path.

`projectNleCanvas` exposes active-Composition Item frames and fitted Source rectangles without inspecting package
render trees. Spatial handles follow session locks and a product affordance policy. Inspector and Canvas scenes remain
rebuildable projections and carry neither persistent format markers nor Service revisions.

## Editing Surface subpath

`@hypit/nle/surface` composes one open `NleProjectService`, caller-supplied editing context and explicitly
selected package contributions. The context carries the active Composition, Track locks and Track layout linking.
The Surface builds finite Timeline, Canvas and Inspector projections. Its typed `observe` and `command` ports are
the shared application boundary for a frontend, local product adapter or Agent tool.

The Surface checks the Project revision and current session locks before mutation and returns transient projection-invalidation receipts. File persistence,
preview/export Actions and transport adapters remain Host responsibilities.

The Editing Surface owns a session-local candidate draft over the shared Project Service. Its typed begin,
replace, commit and cancel operations reuse accepted edit planners and guards. Candidates are disposable preview
inputs; only commit changes the owner document. See `src/surface/draft-types.ts`.
The Node adapter offers an explicitly acquired document autosave lease. `captureSave()` and `markSaved(snapshot)`
acknowledge the exact written history state while edits continue.
