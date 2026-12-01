# @hypit/nle-delivery

Compiles an accepted NLE snapshot using Project Media and the project’s selected npm packages.
`prepareNleCompilation` accepts an in-memory snapshot or reads the selected SVML document. Its result exposes the
exact programme duration and compiles one-frame capture requests, audio programs and video delivery plans for
the selected output profile. Studio can reuse preparation across requests for one revision and Composition.

`prepareNleComponentPicture` selects one placed Component by Composition and Item identity. It compiles the
Component within its own Picture region, using sample indices on the owning Composition's edit grid and the
same source and Item time mapping used in the programme. It resolves the selected Component's Media inputs.
Preparation callers provide `measurePictures` from their HTML executor when compiling intrinsic Component Pictures.

The Project-scoped delivery Service owns Action handles, destination validation, progress and cancellation.
It submits closed plans to the injected HTML Video Executor. A completed Action returns a Media resource.

## Project package render contributions

A selected project package exports a contribution entry with kind `hypit.nle-render`. Its value follows
`NleRenderContribution`, exported by this package. Each implementation declares the package-local `symbol`
referenced by the edit and a `render(value, context)` function. The function receives closed values and, for
Components, closed parameters and resolved Media inputs.

- A Component returns its local Picture `region` and an `HtmlVisual`. A `region` of `"intrinsic"` requests a measurement
  of the Visual's in-flow HTML with its resolved dependencies, before setup and Item fitting. The measured region
  starts at `(0, 0)`. Its installed Component definition declares
  a constant or timed Source, with an optional finite bound for timed Sources. The package's compile-time
  renderer receives the authored Item, the finite `requestedSourceDuration` and `space.frame` at the Item start.
  When the visual has a setup function, its `render(localFrame, outputFrame, sample)` callback always receives
  a read-only `NleComponentSample`. Its `time.source` is the selected Source time, `time.item` is elapsed time
  from the current Item's visible start, and `time.itemDuration` is the current Item's duration. All three use
  exact rational time values. A constant Source reads zero. Transition samples outside the visible Item clamp
  the Item clock at its edge while the Source clock can select handles. For a given sample, behavior is independent
  of render order. `sample.space.frame` gives the resolved Layout width and height in logical Composition pixels,
  including Layout Item samples at that time. The returned Source Picture has its own region. Delivery still
  applies Source crop, fit, Item Processes and placement in that order.
  The [example Flag](../../examples/ranking-jensen/packages/studio-components/flag.js) uses all three observations
  to render its wave, entry and exit, and portrait layout.
- A Picture Process or Adjust can return an `HtmlVisual` using `{{input:signal}}` and declare the local control
  names it reads. It can also return `{ rgbTransfer: { linear, correction, lut, detail } }` for a drawable colour pass.
  Stages are optional. `linear` carries numeric coefficients, `correction` carries closed colour samples,
  `lut` carries a project-root-relative `.cube` path and a strength from 0 to 1, and `detail` carries raster controls such as vignette and frame-sampled grain.
  Transitions use `outgoing` and `incoming`. NLE Mattes composite the source
  Picture's alpha with the content Picture before the result enters a Transition or the Composition stack.
- An Audio Process or Adjust returns an audio filter expression and its control names. Source reads use accepted Project Media.
- A Picture Reconstruction returns the sampling implementation for one timed Media Picture.

The compiler binds inputs and computes exact control mappings from the edit. Authoring, Inspector and Timeline
contributions remain independently selectable for the same package symbol. See the selected packages in
[the Jensen project](../../examples/ranking-jensen/) for complete examples.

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

The project's render context resolves references through `resolveTextFont`. `nleTextFragment` compiles a text
tree, its base typography and per-run overrides, using the requested weight and style. Fontsource uses the
published variable weight range or matches an available static weight and style in CSS order. The requested
value stays in the text parameters. Fontsource CSS selects the published character subsets. The HTML Program
embeds face declarations and stages the files required for the requested frames.
