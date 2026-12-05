# @hypit/nle-delivery

Compiles an accepted NLE snapshot using Project Media and the project’s selected npm packages.
`prepareNleCompilation` accepts an in-memory snapshot or reads the selected SVML document. Its result exposes the
exact programme duration and compiles one-frame capture requests, audio programs and video delivery plans for
the selected output profile. Studio can reuse preparation across requests for one revision and Composition.
Picture compilation propagates timed branch coverage into nested Compositions, Media reads and Component and
Control samples. Empty branches are discarded before their inputs expand, so overlapping timed Adjusts do not
duplicate the complete programme beneath each branch. Preview and delivery use this same compilation path.

`prepareNleComponentPicture` selects one placed Component by Composition and Item identity. It compiles the
Component within its own Picture region, using sample indices on the owning Composition's edit grid and the
same source and Item time mapping used in the programme. It resolves the selected Component's Media inputs.
Preparation callers provide `measurePictures` from their HTML executor when compiling intrinsic Component Pictures.

The Project-scoped delivery Service owns Action handles, destination validation, progress and cancellation.
It submits closed plans to the injected HTML Video Executor. A completed Action returns a Media resource.

## Project package render contributions

A selected project package exports a contribution entry with kind `hypit.nle-render`. Its value follows
`NleRenderContribution`, exported by this package. Each implementation declares the package-local `symbol`
referenced by the edit. Components expose `prepare(input)` with `NleComponentPreparation`.
Operators expose `render(value, context)` with their closed processing inputs.

- A Component returns its local Picture `region` and an `HtmlVisual`. A `region` of `"intrinsic"` requests a measurement
  of the Visual's in-flow HTML with its resolved dependencies, before setup and Item fitting. The measured region
  starts at `(0, 0)`. Its installed Component definition declares
  a constant or timed Source, with an optional finite bound for timed Sources. The package's compile-time
  preparation receives `{ id, parameters, resources }`; `resources` contains named resolved Media and
  `resolveTextFont`. Source dimensions, internal events and animation rates are owned by the Component's parameters.
  Setup receives `(root, data, context)` and returns synchronous `render(sourceTime)`. The argument is a read-only
  `ExactTemporalValue`; a constant Source reads zero. The context exposes only `resource(id)`, `signal` and
  `onDispose(callback)`. Evaluation must be independent of request order. NLE selects Source samples through the
  authored mapping, including transition handles, then applies Source crop, fit, Item Processes and placement.
  Component preparation and behavior are independent of the occurrence's Layout, Item duration and output frame rate.
  Closed finite read extents for open-ended Sources belong to compilation and do not alter Component parameters.
- A Picture Process or Adjust can return an `HtmlVisual` using `{{input:signal}}` and declare the local control
  names it reads. It can also return `{ rgbTransfer: { linear, correction, lut, detail } }` for a drawable colour pass.
  Stages are optional. `linear` carries numeric coefficients, `correction` carries closed colour samples,
  `lut` carries a project-root-relative `.cube` path and a strength from 0 to 1, and `detail` carries raster controls such as vignette and frame-sampled grain.
  Transitions use `outgoing` and `incoming`. NLE Mattes composite the source
  Picture's alpha with the content Picture before the result enters a Transition or the Composition stack.
- A Picture visual may declare `spatial` operations through `@hypit/html-program`. The compiler wires a stable
  reference rectangle and input geometry independently of content support. Package callbacks return one transform
  state per requested Control sample; terminal rendering and support propagation consume that same state.
  These records are execution data, not SVML facts. Source Components cannot declare processing geometry.
- An Audio Process, including a Bus Process, returns an audio filter expression and its control names. Bus Processes
  receive auxiliary `busInputs` (such as `sidechain`) beside `signal`. Source reads use accepted Project Media.
- A Picture Reconstruction returns the sampling implementation for one timed Media Picture.

The compiler binds inputs and computes exact control mappings from the edit. Authoring, Inspector and Timeline
contributions remain independently selectable for the same package symbol. See the selected packages in
[the Jensen project](../../examples/ranking-jensen/) for complete examples.

An open monitor owns a disposable `NleCompilationCache`. Contribution records compare their closed inputs,
implementation identity and observed Project file versions, including missing optional files. Unchanged contributions
reuse their output. Picture templates retain exact time, layout and source sampling when only visual content changes.
This cache is bounded and is not an author document. Structural edits still lower the snapshot and rebuild affected
sampling templates. Static affine translation refreshes transform bindings while retaining temporal samples and
component instances. Changes in linear scale still recompute raster density. An owner transaction change journal selects Item lowering units through retained reverse dependencies on Items,
shared parameter records. Nested Composition references propagate changed graph records.
Picture templates follow that journal and update only bound elements; no whole-graph structural fingerprint is computed.
Unrelated snapshots and changed connection inputs rebuild the connection graph. Changes to sampling or spatial shape
still rebuild the Picture sampling template. A shared parameter edit evaluates each affected consumer before publishing;
inactive consumers are not yet deferred to a frame demand.

Process inputs are `{ id, parameters }` and `{ parameters, controlDuration }`; transition context is its local domain.
The compiler wires upstream signals for both Process and Adjust. Contributions must be deterministic from these inputs
and the provided resource ports. Ambient filesystem, network or global reads are not tracked dependencies.

To make the internal objects of a scene directly editable on the timeline, a project program can materialize them
as NLE Items in a Composition. [Component authoring](../../design/authoring.md#component-instances-and-expansion)

## RGB transfer and 3D LUTs

The compiler reads the selected `.cube` once per prepared compilation. It supports RGB 3D tables with 2–65
samples per axis and an optional input domain. The HTML Programme applies the colour coefficients and closed
correction samples, converts back to SDR sRGB, then evaluates the table with trilinear interpolation and blends by strength.
It carries the raster alpha through the colour pass and the optional spatial detail stage.
Each Adjust affects the Picture accumulated below it during its authored interval.

## Text fonts

Text Fine and Caption Fine use `typography.fonts` as an ordered list of font sources. Each entry is a system family
such as `system-ui`, a project-root-relative path such as `./assets/fonts/brand.woff2`, or an installed
`@fontsource/...` or `@fontsource-variable/...` package. The project package manifest and lockfile select the
installed version. Project files may be WOFF, WOFF2, TTF or OTF. Use concrete font sources when the text needs
to retain its glyphs and metrics across machines.

The preparation input resolves fonts through `resources.resolveTextFont`. `nleTextFragment` compiles a text
tree, its base typography and per-run overrides, using the requested weight and style. Fontsource uses the
published variable weight range or matches an available static weight and style in CSS order. The requested
value stays in the text parameters. Fontsource CSS selects the published character subsets. The HTML Program
embeds face declarations and stages the files required for the requested frames.

Picture-only preparation accepts `pictureDemand: { frameRate, frames }`. This closes a finite set of programme
samples over Item time intervals, transitions, mattes and nested Composition clocks before resolving Components.
`compilePicture` must consume the same frame rate and frame addresses. Complete export preparation has no finite
demand. Sampling subtrees retain their dependency records; changes invalidate consumers and changed clock, density,
coverage or layout context prevents reuse. Unknown graph ancestry safely rebuilds the current demand.

`prepareNleCompositionAudio` returns `undefined` when no enabled Audio output is selected. A picture-only
composition can play without constructing an empty executable Audio programme.
