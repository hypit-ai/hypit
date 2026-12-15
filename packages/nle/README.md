# `@hypit/nle`

Internal workspace package owning NLE final composition (`timeline.svml`), exact rational edit transactions, Editing Surface & Inspector projections, unified authoring SDK (`defineComponent`/`defineProcess`/`defineTransition`/`definePictureReconstruction`/`clientModule`), Picture/Audio/Video delivery compilation, and the interactive NLE Product Session.

- **SVML specification**: [SVML.md](SVML.md) (complete canonical element, attribute, `<val>` shared value channels, dynamic framing/anchor & 3D→2D point projection, `posterize` & `frame-blend`, `<picture color-space="linear-srgb">`, multi-process `<adjust>`, `<rig>`/`<xform>`, `<stack isolate="false|true">`, `<space>`/`<camera>`/`<shot>`, `<signal>`, `<picture-input>`, `<animate>`, 2.5D/3D pose, `<motion-blur />`, `<mask>`, `<audio>` bus/crossfade, and validation contract).
- **Exports**: `.`, `./node`, `./surface`, `./sdk`, `./delivery`, `./timeline`, `./session`, `./session/operations`, `./session/protocol`, `./session/shared`, `./session/node`.

## Picture timing and shutter

The [delivery compiler](src/delivery/compiler/compile-picture.ts) composes each use's source and control clocks
through nested Compositions into exact piecewise [`PictureTimeMap`](../picture-program/src/time-map.ts) programs
and carries each authored shutter angle as an exact frame ratio (`angle / 360`). The WebGPU compositor evaluates
those maps directly in exact rational arithmetic at any subframe or echo sample without per-frame clock tables
or quality-coupled precomputation. The [SVML specification](SVML.md) defines the authored shutter and which
content is sampled. After building the workspace, run `node scripts/verify-shutter.mjs` from the repository
root to exercise MP4 delivery, sparse capture and retiming.

## Studio playback & headless timeline

The NLE Product Session caches recent programme generations and prepared audio keyed by
`NleServiceSnapshot.stateId` (alongside a `WeakMap<NleProject>` `SegmentPlan` cache in
`ProjectPrerenderCoordinator`). Switching compositions or stepping undo/redo reuses matching
generations and segment plans without recompiling when project state, composition, edit rate,
media, and file inputs match. Studio installs updates into one Dedicated Web Worker (`OffscreenCanvas`), drives 0-HTTP
WebGPU `programme-override` patches for 2D/2.5D spatial and opacity edits plus zero-recompile
single-node `liveOverrides` via `NleStudioProgramme.tryLiveOverrides` for GPU operator sliders,
and fetches immutable rendered composition/component preview blocks from
`GET /api/projects/:id/nle/preview`. The session releases retained resources when it closes.

The DOM-free headless timeline engine (`@hypit/nle/timeline`) owns the interval and exact-time
index, track/clip layout, unified floating-clip and pending-slot overlays, hit-testing, logical
focus stops, snapping, and boundary/move/reorder/seek solvers over the
[timeline projection](src/surface/projection-types.ts) and Session editing limits. Studio snaps
handles to fractional edit points and submits exact-time edits through the same NLE operations
as the CLI.

## Discover and preview edits

Use the offline catalog to find an operation, then inspect the operation or a named input type.

```sh
hypit nle apply --schema --compact --json
hypit nle apply --schema track.create --json
hypit nle apply --schema process.update --json
hypit nle apply --schema NleProcessControlTime --json
hypit nle apply --schema NlePictureFrame
hypit nle apply --schema NlePictureTransform
```

[NLE operation definitions](src/session/operations.ts) supply the Reader, TypeScript inputs, typed
step results and CLI descriptions for all 70 batch operations (including `composition.move`). An exact name selects one entry with
`inputSchema`, `resultSchema` and `examples`. A family such as `audio-mixing` selects all its members.
Studio UI routes all timeline, inspector, and composition mutations through semantic `operate`; session
navigation, track locks and clipboard edits stay in Studio. The batch form
of `composition.select` changes the destination of subsequent edits without moving the Studio viewport.

The CLI accepts one operation, an array or an object containing `operations` and an optional
`composition`. Frame literals use the edit rate at the beginning of each step. This applies inside
keyframes, sends, speed curves and process control mappings. Keep package-owned parameter values in
their declared representation. The low-level `project.transact` envelope accepts raw
[`NleCommand` values](src/transaction.ts) with exact times. The transaction owner interprets the
commands. Its step reports a command count and omits the result object (`resultSchema` is null).

Assign IDs when later steps need them. Generated IDs from a preview can change on commit.
The static schema describes input structure. Preview checks references, timing, placement,
package availability and edits against the current document.

For a project with the grading package installed and an existing item named `shot`, query placement
options, parameter fields and the current item's animation targets.

```sh
hypit component inspect '@hypit/color-fine#grade' --compact --json
hypit component inspect '@hypit/color-fine#grade' --json
hypit nle inspect --item shot --compact --json
hypit nle inspect --item shot --json
```

The full offering includes `parameterSchema`. The full item view includes `parameterTargets` for
components, adjustments and item processes. A described target exposes the declared `fields`, resolved
`values`, active asset slots and shared groups. Use a list row's actual `id` in asset and animation paths.
For a variant, look up its current `kind` in the field's `options`. A package can leave its parameter
description undeclared. A failed description carries a diagnostic. Parameter descriptions are independent
of the Inspector's controls.

A group bound to a shared record reads all its keys from that record, including keys using defaults.
Edit the record with `parameter-record.update` or detach it with `parameterRefs: null` before assigning
local values. A compact item query keeps `animationTargets`, including unavailable paths and their
asset requirements or shared record IDs.

The returned `revision` is an opaque content token scoped to the project and NLE document. It includes
unsaved edits and survives reopening unchanged content. Supply the token with `--if-revision` on
`apply`, `undo` or `redo`. Use the same composition and token for preview and commit.
Reinspect after a conflict. The token covers document content only. Installed code and asset availability
can change independently. Interactive Studio commands use an open Service's numeric generation.

```sh
hypit nle apply --input edits.json --if-revision "$revision" --dry-run --json
hypit nle apply --input edits.json --if-revision "$revision" --json
hypit nle validate
```

Preview plans the entire batch without committing it. Opening a new project can initialize its default
timeline. The receipt reports checks on changed item animation tracks with declared rules and identifies
tracks without declarations. Validation prepares compilation and samples the first picture frame for
nonempty compositions. Use a real export to check output media.

With `--json`, inspect the error's `category`, `code` and `subject`. Step numbers start at zero.
When available, `subject.pointer` locates the field in the submitted JSON. Invalid input exits with 2.
Conflicts and unmet preconditions exit with 4. A save failure with `subject.applied` equal to `"true"`
means the edit reached the in-memory document. Inspect it before retrying.
