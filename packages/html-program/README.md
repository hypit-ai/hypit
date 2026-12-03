# `@hypit/html-program`

Portable, frame-addressed HTML terminal programmes. A programme closes one visual render request into a structured
document, usage-scoped Artifacts, explicit Video Source sampling plans and the `prepare()` / `applyFrame(frame)` page
ABI. A Video Source closes its selected stream, Picture interpretation and exact sided Source observation for every
output frame. Local execution may select the prepared-source-frame ABI so decoded bitmaps, rather than browser video
seeking, satisfy those observations. HTML Visuals can join current-frame readiness through
`hypit-frame.detail.waitUntil(promise)`. Timed media enters through compiler-owned Picture inputs. The program
can run on any capture backend that implements its frame interface.

Component and effect packages publish `HtmlVisual` values. The NLE delivery compiler composes those values into one
`HtmlProgram`; browser implementations execute that same programme without learning component identities.
Studio uses `seekFrame(frame, options, signal)` to reuse the mounted document across paused seeks. The executor
selects native video candidates and supplies a URL for exact source frames. The runtime loads the current inputs,
runs the active visuals and acknowledges the frame after paint.

A source visual returns `render(sourceTime)`, receiving a read-only exact rational time selected by the element's
`sourceTimes` table. Its setup context provides resources and instance lifetime only. Processing visuals receive a
logical output frame and can read explicitly declared Control plans and a frozen `context.reference` rectangle. Compact batches address
source samples by batch index; logical output indices remain internal to transport and processing.

The document stores each distinct setup script and Control sampling table once. Setup factories are reused while
each occurrence keeps its own runtime instance and Control values. `prepare([])` opens a page without activating
an output range. `applyFrame` waits for the requested frame's images, drawable inputs and fonts, including images
introduced by its Component callbacks.

A Video Source may also carry a closed Picture reconstruction plan. The current local implementation supports exact
nearest-frame selection; default sided sampling remains the behavior when no reconstruction is selected.

Local preview workers call `cancelFrame` to abort an outstanding `applyFrame` without unloading the program. Prepared
source fetches, image waits and drawable painting share that frame's AbortSignal. The `hypit-frame` event exposes
`detail.signal`; asynchronous listeners must honor it before publishing their work. Synchronous component render
functions finish before cancellation can run. Finite capture and delivery use the same `applyFrame` semantics.

`HtmlProgram.document` contains a root reference, stable node shells and child references, separately addressed styles and static transforms,
setup definitions, instance data and execution plans. `materializeHtmlProgram` derives the executable HTML document.
`diffHtmlProgramState` produces an explicit `HtmlProgramUpdate` against the last installed revision: node and style
upserts/removals, transform changes, RGB-stage changes and changed plan tables. Unchanged sampling tables and setup code are omitted.

The shared runtime installs updates at a frame boundary and acknowledges its revision. A mismatched base fails.
Unchanged DOM and component instances survive. Changed instance data or code recreates only that instance; setup
receives `context.signal` and `context.onDispose(callback)` for owned work and cleanup, including failed initialization.
Changed enclosing styles recreate already initialized instances because setup may capture layout. Styles with no affected live setup and RGB-transfer stages update in place. Activity indexes are rebuilt with structural changes;
component callbacks and timed visibility query half-open frame intervals while preserving declaration order.
Chromium, Electron and Studio use this same runtime. Recovery creates a full installation of the same structured value.

`HtmlPictureCompilation` owns a preview's element records. It updates supplied changed elements independently of their
child shells, retains execution tables, and accounts for shared resource and font ownership. Additional interned tables
have a configurable retention limit; compaction runs when that limit is exceeded. `HtmlProgramMaterializer` retains
resource bindings and immutable record conversions within one origin, so unchanged sampling tables are not walked again.

Compact sample batches carry `document.outputFrames` and `document.outputFrameCount`: the former maps local sample
indices to logical output frames, while the latter preserves the full output duration for transport.
Updating only source sampling or Control plans retains an unchanged setup instance;
its frame reads observe the newly installed plans. Code, data, resource or relevant style changes still recreate it.

The terminal owns a working scene and a separate completed-frame presentation buffer. DOM updates, media decoding,
component rendering and intermediate picture compositing affect only the working scene. Once the entire frame is
ready and cancellation has been checked, the terminal publishes its pixels synchronously. Installation, pending work,
errors and cancellation leave the displayed frame untouched. Preview and capture share this completion boundary.
All visual assets participate in drawable origin binding, including programs without picture effects.

## Picture processing space

A processing `HtmlVisual` may declare `spatial: HtmlPictureSpatialState`, or `spatial: "render"` and return that
state from its synchronous render callback. `context.reference` supplies logical input coordinates explicitly;
source callbacks do not receive it. The state fields, in evaluation order, are:

- `includeReference`: include the reference rectangle for decorations that draw beyond their input content;
- `outset`: nonnegative `left`, `top`, `right`, `bottom` expansion in local coordinates for painted support;
- `clip: "reference"`: clip the resulting support to that fixed frame;
- `transform`: 16 finite column-major CSS `matrix3d` coefficients acting on the input z=0 plane.

The executor applies `transform` itself. An effect must not separately apply the same matrix in its HTML.
`clip` is applied to the visual root; `includeReference` and `outset` describe pixels painted by the visual.
Unspecified operations are identities. A visual without `spatial` promises to preserve input support.
State must be independent of frame request order. The operator owns all interpolation; the executor owns neither
motion presets nor per-package branches. `picture-space.ts` is the exact public spatial state contract.

Compiler-owned `HtmlPictureGeometry` describes input connections and reference rectangles. Its coordinate origins
are independent of raster windows. Per-frame support is resolved lazily along those connections and shared within
the frame. Rasters are translated to their support's origin before capture, including negative coordinates.
Alpha snapshots use the same coordinate window; reference-based detail effects retain their reference coordinates.
The executor accounts for ancestor transform magnification when allocating intermediate rasters.

Projection accepts finite front-facing input support, including singular flat poses with zero area. Wholly
behind-viewer support is empty; input crossing the near plane fails explicitly. A raster is currently limited to
16,384 pixels per axis and 64 Mi pixels by the local terminal allocation policy. These limits fail the frame
without replacing the last completed preview. This does not define a scene depth buffer or temporal motion blur.
