# `@hypit/nle`

Internal workspace package owning NLE final composition (`timeline.svml`), exact rational edit transactions, Editing Surface & Inspector projections, unified authoring SDK (`defineComponent`/`defineProcess`/`defineTransition`/`definePictureReconstruction`/`clientModule`), Picture/Audio/Video delivery compilation, and the interactive NLE Product Session.

- **SVML specification**: [SVML.md](SVML.md) (complete canonical element, attribute, `<val>` shared value channels, dynamic framing/anchor & 3D→2D point projection, `posterize` & `frame-blend`, `<picture color-space="linear-srgb">`, multi-process `<adjust>`, `<rig>`/`<xform>`, `<stack isolate="false|true">`, `<space>`/`<camera>`/`<shot>`, `<signal>`, `<picture-input>`, `<animate>`, 2.5D/3D pose, `<motion-blur />`, `<mask>`, `<audio>` bus/crossfade, and validation contract).
- **Exports**: `.`, `./node`, `./surface`, `./sdk`, `./delivery`, `./timeline`, `./session`, `./session/operations`, `./session/protocol`, `./session/shared`, `./session/node`, `./pack/node`.

[Loading Pack components](src/pack/index.ts) (`loadPackComponents`) compiles and runs the components of a Pack in a
Worker with limited time and memory, opens the timeline of the Pack with them, and lists their Offerings and errors. The
check of a Pack uses it. `inspectNleTimelinePackages` in `./session/node` tells what a timeline is missing with a set of
packages, which decides whether a component of a project can be replaced.

## Picture timing and shutter

The [delivery compiler](src/delivery/compiler/compile-picture.ts) composes each use's source and control clocks
through nested Compositions into exact piecewise [`PictureTimeMap`](../picture-program/src/time-map.ts) programs
and carries each authored shutter angle as an exact frame ratio (`angle / 360`). The WebGPU compositor evaluates
those maps directly in exact rational arithmetic at any subframe or echo sample without per-frame clock tables
or quality-coupled precomputation. The [SVML specification](SVML.md) defines the authored shutter and which
content is sampled.

## Studio playback & headless timeline

The NLE Product Session caches recent programme generations and prepared audio keyed by a memoized
content digest of the active composition's dependency closure (alongside a `WeakMap<NleProject>`
`SegmentPlan` cache in the multi-viewport `ProjectPrerenderCoordinator`). Switching compositions or
stepping per-session undo/redo reuses matching generations and segment plans without recompiling when
composition content, edit rate, media, and file inputs match. Studio installs updates into one
Dedicated Web Worker (`OffscreenCanvas`), drives 0-HTTP WebGPU `programme-override` patches for
2D/2.5D spatial and opacity edits plus zero-recompile single-node `liveOverrides` via
`NleStudioProgramme.tryLiveOverrides` for GPU operator sliders, and fetches immutable rendered
composition/component preview blocks from `GET /api/projects/:id/nle/preview`. Headless CLI/MCP
sessions omit the preview/prerender subsystem altogether, and interactive sessions release retained
resources when they close.

The DOM-free headless timeline engine (`@hypit/nle/timeline`) owns the interval and exact-time
index, track/clip layout, unified floating-clip and pending-slot overlays, hit-testing, logical
focus stops, snapping, and boundary/move/reorder/seek solvers over the
[timeline projection](src/surface/projection-types.ts) and Session editing limits. Studio snaps
handles to fractional edit points and submits exact-time edits through the same NLE operations
as the CLI.

## Discover and preview edits

The CLI and MCP server expose 9 domain-grouped NLE batch actions (`compositions`, `structure`,
`place`, `edit-timeline`, `patch-items`, `effects`, `animate`, `mix-and-shared`, and destructive
`remove`) covering all 69 semantic editing operations. Print the exact closed JSON Schema for any
action offline with `--schema`:

```sh
hypit nle structure --schema
hypit nle place --schema
hypit nle patch-items --schema
hypit nle effects --schema
hypit nle animate --schema
```

[NLE operation definitions](src/session/operations.ts) supply the single source of truth for
structural validation, typed step results, and projected CLI/MCP JSON Schemas. Studio UI routes all
timeline, inspector, and composition mutations through semantic `operate`; session navigation, track
locks, and clipboard edits stay in Studio. The batch form of `composition.select` changes the
destination of subsequent edits without moving the Studio viewport.

Each NLE batch command accepts a single operation, an array of operations, or an object containing
`operations` and an optional `composition`. Frame literals (`"f:45"`) use the edit rate at the
beginning of each step across keyframes, sends, speed curves, and process control mappings. Keep
package-owned parameter values in their declared representation.

Assign IDs when later steps need them. Generated IDs from a preview can change on commit.
The static schema describes input structure. `--dry-run` checks references, timing, placement,
package availability, and edits against the current document without saving.

For a project with the grading package installed and an existing item named `shot`, query placement
options, parameter fields, and the current item's animation targets:

```sh
hypit component inspect '@hypit.color/color-fine#grade' --compact --json
hypit component inspect '@hypit.color/color-fine#grade' --json
hypit nle inspect --item shot --compact --json
hypit nle inspect --item shot --json
```

The full offering includes `parameterSchema`. The full item view includes `parameterTargets` for
components, adjustments, and item processes. A described target exposes the declared `fields`, resolved
`values`, active asset slots, and shared groups. Use a list row's actual `id` in asset and animation paths.
For a variant, look up its current `kind` in the field's `options`. A package can leave its parameter
description undeclared. A failed description carries a diagnostic. Parameter descriptions are independent
of the Inspector's controls.

A group bound to a shared record reads all its keys from that record, including keys using defaults.
Edit the record with `parameter-record.update` or detach it with `parameterRefs: null` before assigning
local values. A compact item query keeps `animationTargets`, including unavailable paths and their
asset requirements or shared record IDs.

The returned `revision` is the single canonical write-through file revision token (`<mtimeNs>-<size>-<ino>`)
shared by Studio, CLI, and MCP. Every accepted edit writes atomically through to `timeline.svml`
(no in-memory dirty buffer or autosave timer), and external disk edits are absorbed automatically
via `refresh()`. Supply the token with `--if-revision` on NLE edit commands or
`hypit nle history undo|redo`. Undo/redo histories are strictly isolated per caller session
(ephemeral Studio tab UUID, `"cli"`, or `"mcp:<serverInstanceId>"`) with address-level conflict
checking so concurrent disjoint edits never overwrite or undo each other. Use the same composition
and token for preview and commit, and reinspect after a conflict. The token covers document content
only; installed code and asset availability can change independently.

```sh
hypit nle patch-items --input edits.json --if-revision "$revision" --dry-run --json
hypit nle patch-items --input edits.json --if-revision "$revision" --json
hypit nle validate
```

Preview plans the entire batch without committing it. Opening a new project can initialize its default
timeline. Validation checks SVML structure, component definitions, operator parameter records, item
animation tracks, Picture compilation, and Audio mix graph compilation. Use `hypit nle preview-frames`
or `hypit nle export` to verify rendered audiovisual output.

With `--json`, inspect the error's `category`, `code`, and `subject`. Step numbers start at zero.
When available, `subject.pointer` locates the field in the submitted JSON. Invalid input exits with 2.
Conflicts and unmet preconditions exit with 4. Failed writes leave the document unchanged; reinspect
before retrying.
