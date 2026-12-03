# Hypit architecture from project source to delivery

This guide follows a project from its files and installed packages through Studio editing, preview and export.
The [system constitution](system-constitution.md) defines the cross-owner rules.

## Project files and the running application

A Hypit project is an ordinary directory. Its files record the edit, its inputs and the selected implementations.

| File or directory | What it controls |
| --- | --- |
| `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` | npm dependencies, their exact resolved versions or workspace links, and the local packages included in the workspace. |
| `hypit.project.json` | Which installed packages Hypit activates and which package offerings appear in creation surfaces. An activated package can resolve an existing item's symbol even when its offering is hidden. |
| `packages/` inside the project | Project-owned Component and Operator implementations. These are ordinary npm packages and use the same activation mechanism as installed official packages. |
| `authors/` or `scripts/` | Ordinary project code that prepares inputs, materializes an edit, or calls an owner Service explicitly. The project chooses its organization. |
| `film.svml` or another `.svml` file | The editable NLE document, including Compositions, tracks, placed items, exact time, spatial placement and relationships. |
| `media/` and other owner files | Accepted Media Asset records and resources, as well as separate owner documents such as Script, aligned transcripts, Canvas and Feedback. |
| `exports/` and `.hypit/cache/` | Delivered files and rebuildable working data, respectively. A delivery becomes a Project Media Asset through an explicit Media adoption. |

The [Project Boundary design](project-host.md) specifies the manifest, package loading and document lifetimes.
The [owner map](project-owners-and-hosts.md#local-filesystem-layout) records project and per-user data locations.

In the local distribution, `@hypit/hypit` wires the ApplicationHost, installed Product Providers and Executor
ports. Desktop, the browser, CLI and Agent are callers of that backend. An open project has one ProjectHost
within that ApplicationHost. It resolves the project packages, shares the Media Service and leases owner
Services to callers that open specific files. An NLE Studio Product Session leases the NLE Service for its
chosen SVML document and keeps session-level navigation and track locks. The ProjectHost lifetime can span
several Product Sessions, including Canvas and Studio. See the [distribution entry point](../src/application-node.ts)
and the [host hierarchy](project-host.md#host-hierarchy-and-lifetimes).

## Representation boundaries

| Layer | What lives there |
| --- | --- |
| Project author program | TSX and ordinary modules assemble a Composition from explicitly selected inputs. A caller can materialize that source into a new NLE document. |
| Editable NLE document | SVML stores the current edit. Studio saves edits here, including changes to the parameters or Media bindings of a placed component. Re-materializing from TSX is a separate operation. |
| Execution programs | The delivery compiler resolves one accepted NLE revision, Media and installed render contributions into request-specific `HtmlProgram` and `AudioProgram` values. Preview and delivery use the same underlying compiler semantics. |
| Local execution | The selected Executor runs browser capture or frame preparation and Audio processing as required by the request. It owns the relevant processes, caches and output encoding. |

The project and component sources can be read and changed independently of a particular delivery.
See [Component authoring](authoring.md), [SVML](../packages/nle/SVML.md) and
[HTML delivery](html-video-delivery.md) for the boundaries between these representations.

## Current release shape

Selected source dependencies show the release boundaries:

```text
Composition Sources -> @hypit/nle/authoring
@hypit/script/timing -> @hypit/temporal + @hypit/timed-transcript
@hypit/media -> @hypit/temporal
@hypit/media-asset -> @hypit/media + @hypit/temporal
@hypit/nle -> @hypit/media + @hypit/project + @hypit/temporal
@hypit/project    -> @hypit/media-asset + @hypit/execution (client types)
@hypit/html-render-local -> @hypit/html-program + @hypit/media-local
@hypit/html-chromium-local -> @hypit/html-render-local
@hypit/html-electron-local -> @hypit/html-render-local
@hypit/html-video -> @hypit/html-program + @hypit/audio-program
@hypit/html-video-local -> @hypit/html-video + local HTML/Audio execution
@hypit/nle-delivery -> @hypit/nle + @hypit/project + @hypit/html-video + @hypit/html-program + @hypit/audio-program
@hypit/text-fine -> @hypit/nle + @hypit/nle-delivery + @hypit/html-program
@hypit/picture-adjustments -> @hypit/nle + @hypit/nle-delivery + @hypit/html-program + @hypit/project
@hypit/seedance   -> @hypit/execution/model
@hypit/provider-hypihub -> @hypit/seedance + @hypit/execution/provider
@hypit/application -> @hypit/project + @hypit/execution (environment types)
@hypit/application-home -> @hypit/application
@hypit/feedback -> @hypit/project + @hypit/temporal
@hypit/nle-studio -> @hypit/application + @hypit/project + @hypit/nle + @hypit/nle-delivery + @hypit/feedback
@hypit/hypit     -> Application + Home + selected Products + selected AIGC Execution Environments
```

The arrows describe source dependencies, not authority. `@hypit/temporal` supplies exact values and mappings. Media
packages interpret accepted media. `@hypit/nle` owns the Project document, transactions and materialization target.
`@hypit/nle-delivery` owns compilation for preview and delivery. `@hypit/nle/authoring` provides the TSX authoring
vocabulary and pure materialization to the NLE document within the NLE release.

The NLE release contains the SVML Reader, serializer and current schema. A separate serialization release becomes
justified when an independent owner consumes the same format with its own release lifecycle.

## Repository source map

| To understand or change | Start here |
| --- | --- |
| Local CLI and Host wiring | [CLI entry point](../src/cli.ts) and [Node distribution](../src/application-node.ts) |
| Project package activation and owner leases | [Project Host](../packages/project/src/host.ts), [Node package lookup](../packages/project/src/node/index.ts) and [package environment](../packages/project/src/package-environment.ts) |
| SVML shape, author programs and edit transactions | [SVML Reader and writer](../packages/nle/src/svml.ts), [JSX authoring](../packages/nle/src/authoring.ts) and [Project Service](../packages/nle/src/service.ts) |
| What a Component declares and how an Inspector edit reaches it | [Component definition](../packages/nle/src/surface/component-definition.ts), [Inspector contract](../packages/nle/src/surface/inspector.ts) and the [Editing Surface](../packages/nle/src/surface/surface.ts) |
| Studio session and browser UI | [Product session backend](../packages/nle-studio/src/host.ts), [session protocol](../packages/nle-studio/src/protocol.ts) and [Studio browser entry](../packages/nle-studio/src/browser/Studio.tsx) |
| Compilation and local export | [Render contribution types](../packages/nle-delivery/src/render-contribution.ts), [Delivery Service](../packages/nle-delivery/src/index.ts) and [local video Executor](../packages/html-video-local/src/index.ts) |

Add a new project's reusable behavior inside that project's `packages/`. Change the framework packages above
when the shared loading, editor or execution contract itself needs to change.

## Core package responsibilities

### `@hypit/temporal`

Owns exact temporal values, finite local domains, target-to-source maps, composition and preimage
operations. It does not own NLE placement, media selection, frame grids or renderer policy.

### `@hypit/media` and `@hypit/media-asset`

`@hypit/media` owns execution-independent stream observations and interpretations. `@hypit/media-asset` owns
portable accepted-media documents and adoption. Neither owns NLE placement or authoring components.

### `@hypit/script` and `@hypit/timed-transcript`

`@hypit/script` owns the Script Reader and its speech, caption and boundary projection. Its `timing` subpath
binds a parsed Segment to measured word times in the caller-selected source window. Both entry points are in
the same release. `@hypit/timed-transcript` owns the transcript format and explicit authored-word alignment.
The project program selects both inputs, and the chosen subtitle component owns its parameter shape.

### `@hypit/nle`

Owns the durable NLE Project document and SVML schema, Reader and serializer, Project Service, edit transactions,
Composition and Track facts, Present occurrences, source-time relations, Present-local Processes and timed Adjusts,
Transitions, Mattes and linked-edit Groups.

The `authoring` subpath validates the declarations of a synchronous Composition Source into a new Project value.
Local input resolution and file creation are responsibilities of the calling project program.
The `node` subpath opens the canonical Project file through its owner Service and owns revision-checked file persistence. Studio leases the Service and owns its session.

NLE Project serialization is the SVML representation of the edit. It contains no TSX source text, editor
selection, Service revision or execution plan.

`@hypit/text-fine` is a selectable component package. It supplies rich text layout, text motion and editing facets.
NLE owns each Item’s placement and source-time map. The component produces its Picture using the shared HTML text renderer.

`@hypit/picture-elements` is a selectable component package for basic shapes and stickers. It owns the geometry,
intrinsic bounds, paint, catalog defaults and editable parameters. NLE owns the Picture Tracks,
occurrence placement, source crop and explicit Matte relations.

`@hypit/picture-adjustments` is a selectable Operator package. It owns the standard SDR grade parameters,
presets and Inspector fields. It contributes closed RGB transfer coefficients and an optional project file reference
to the delivery compiler. The HTML Programme owns the pixel execution of the resulting RGB transfer.

### `@hypit/html-program` and `@hypit/audio-program`

`@hypit/html-program` owns a portable, resource-complete HTML document with finite frame count, canvas, frame rate and
the `prepare/applyFrame` page ABI. It owns the Picture resources and source-frame observations for execution.

`@hypit/audio-program` owns the renderer-facing continuous audio graph after package implementations and Media have
been resolved.

### Executors and product adapters

Preview, review and delivery executors own output clocks, decoding, browser or native processes, GPU plans, caches,
encoding, progress, cancellation and recovery. Hosts select installed component packages and executor capabilities;
execution state belongs to each request.

`@hypit/html-video` owns the platform-neutral delivery plan and Executor contract. `@hypit/html-render-local`
owns request-local staging, HTTP serving, worker supervision, ordered frame joining and the `HtmlCaptureBackend`
contract. `@hypit/html-chromium-local` captures frame buffers. `@hypit/html-electron-local` can transfer committed shared
GPU textures into WebCodecs, and provides a frame-buffer path for fallback. `@hypit/media-local` closes and inspects
the selected local FFmpeg/FFprobe toolchain,
executes the closed Audio graph and muxes terminal outputs.
`@hypit/html-video-local` composes these operating-system capabilities as a local `HtmlVideoExecutor`.

`@hypit/nle-delivery` is the Project-scoped orchestration seam: it resolves one accepted SVML snapshot, Project Media
and selected package contributions. Its internal compiler prepares Picture and Audio programs, then the delivery
Service submits a `HtmlVideoDeliveryPlan` to its injected Executor. Its Service owns Action handles, observation, cancellation and Project destination validation; it
owns neither the document nor the exported resource.

`@hypit/nle-studio` supplies the NLE Product Provider and browser artifact registered by ApplicationHost. Its product
lifecycle and visual consumer justify a release boundary outside headless `@hypit/nle`. It composes the Project Service with its session navigation and locks through the NLE Editing Surface, and accepts Project Media Service and preview Executor ports without
absorbing their facts or execution state.

`@hypit/canvas` owns the Canvas document, revision transactions and shared Service. Its `node` subpath
provides Project file persistence, one-card request preparation, Invocation attachments and history observations,
and explicit adoption into Project Media. It uses the Project's installed Model
contributions and its scoped Execution clients.

`@hypit/canvas-studio` owns the Canvas Product Provider, browser artifact and session protocol. The browser
uses a Canvas Product Session. The CLI and project programs can open the Canvas owner through Project leases.

`@hypit/application` owns the generic ApplicationHost lifecycle, ProjectHost and Product Session registries,
AIGC Execution connection directory and Node loopback adapter. It knows Product Providers by stable product identity and opaque
session interface only. Product-specific protocols and browser artifacts remain in their product packages.

`@hypit/application-home` owns the application-level browser Surface and its Node static adapter. It consumes the
finite Application projection, temporarily leases a selected project while launching a product, and presents returned
Product Session capabilities. Product Providers retain their launch-input meaning and validation.

`@hypit/hypit` composes the long-lived ApplicationHost distribution. It registers ProjectHost, selected Product
Providers, Application Home, selected AIGC Execution Environments, specialized Executor dependencies and local adapters.
Its Node distribution publishes the live loopback endpoint used by Desktop, Agent and CLI callers. Installed AIGC
Execution Environment packages retain their own
deployment and recovery boundaries.

`@hypit/project` owns the Project manifest Reader, explicit installed-package activation, package contribution and
catalog provenance, open owner-Service leases and the ProjectHost lifecycle. Its `node` subpath supplies local path,
file and npm-resolution adapters. It does not depend on NLE, Canvas or another optional owner. The full boundary,
manifest and Host API are defined in [Project Boundary and Project Host](project-host.md).

## AIGC package and deployment boundaries

Model and Provider packages are independent npm releases. A Model package such as `@hypit/seedance` owns its exact
Capabilities, request validation and output types, and may supply project authoring contributions. A Provider package
such as `@hypit/provider-hypihub` owns the mapping to its service, request support, credential requirements and the
Provider-side submission, polling and collection protocol. It declares compatible ranges for the Model contracts
it implements and for the Provider API.

Model authoring fields describe the same available choices, defaults and integer ranges enforced by the request
contract. For a field whose options vary with request mode, the Model declares the override alongside its base
options. The Canvas Service and Studio resolve that description for the active mode.

A Model package follows the model family. Separately selectable model variants retain separate Capability IDs,
and input modes stay inside the Capability request. A Provider maps each supported mode to the service route it uses.
For example, Seedance 2.5 and Seedance 2.5 Flash share one npm package, and each accepts text, frame and reference modes.
GPT Image 2.5 Flare and Sunburst each keep one Capability while HypiHub selects a text or edit service model ID.

`@hypit/execution` is the AIGC execution release. Its public contracts support Model authors, Provider authors,
Invocation callers and Environment deployments. Keep these contracts and the initial Node Environment in one release
with separate entry points:

- `@hypit/execution/model` supplies the small Capability declaration contract consumed by Model packages.
- `@hypit/execution/provider` supplies the Endpoint adapter contract consumed by Provider packages.
- `@hypit/execution` exposes the Invocation and Publication client contract.
- `@hypit/execution/node` implements the local Environment, capacity admission, durable Invocation recovery, and
  Publication storage. Its Node ExecutionHost serves the same client contract across the process boundary.
  Scheduler, journal, storage and transport are modules inside this release.

The Model and Provider entry points load independently of the Node runtime and storage modules. The execution
package consumes explicit Capability declarations and Endpoint adapters supplied by the deployment. The Environment
receives scoped input resources and publishes completed outputs through its own contract.

```text
Model packages    -> @hypit/execution/model
Provider packages -> Model contracts + @hypit/execution/provider
Node distribution -> @hypit/application + selected Environment implementations and Provider packages
```

`@hypit/application` retains environment registration, discovery and project client leases. `@hypit/hypit` selects
the available Environment instances in its distribution. The default Node distribution starts its
local ExecutionHost independently. A program embedding the Environment directly uses the same client contract.
Credential sources, capacity and the data root are deployment configuration. The local data root owns its persisted Environment ID.

Project dependencies and the project lockfile select Model packages used by authoring. Deployment dependencies and
its lockfile select the Environment and Provider implementations; deployment configuration explicitly enables the
capabilities it supplies. Published npm artifacts use the same public import specifiers as development source and
declare ordinary compatibility ranges. Verify release closure by installing the packed artifacts outside the
monorepo in the roles they serve.

See [Invocation ownership and capacity](explicit-programs-and-execution.md#capability-invocation-and-publication).

## Component package contract

A project package exports a named `hypitPackage` from the npm subpath `./hypit`. The manifest activates the
package. SVML references a specific implementation by `(package, symbol)`. The package can expose several
symbols and several creation recipes for one symbol without creating separate npm packages.

| Contribution | What the package supplies | What consumes it |
| --- | --- | --- |
| `hypitPackage.catalog` | Stable offering IDs, labels, optional previews and concrete creation recipes with initial parameters. | The Project selects offering IDs. Studio shows the selected recipes and requests their materialization. |
| `hypit.nle-component-definition` | The Component symbol's track role and readable source time. Text and subtitle symbols also supply `readText`. A symbol can declare groups eligible for named managed values. | The NLE owner validates the item and projects its placement and plain text. |
| `hypit.nle-inspector-presentation` | A title and a finite form whose fields and collections describe values the package can expose. | The Editing Surface projects the form. Studio supplies controls, sections and the interaction. |
| `hypit.nle-authoring` | Package parameter edits and explicitly named Media inputs, including inputs derived from collection rows. | The Host resolves a field operation against the current projection. The package validates the change and returns closed values for an NLE transaction. |
| `hypit.nle-render` | Rendering for the symbol. A Picture Component returns its local region and an `HtmlVisual`. | The delivery compiler resolves Media inputs and prepares Picture sampling for preview or delivery. |

Package code owns parameter meaning and local rendering. The SVML occurrence owns its selected values, source-time
map, placement and Media bindings. The compiler gives the visual read-only Source time, Item time, Item duration
and resolved layout frame dimensions. A visual produces the same result at a given sample regardless of sampling
order. The [Editing Surface](nle-surface.md#presentation-and-authoring-facets) and
[render contribution contract](../packages/nle-delivery/README.md#project-package-render-contributions) specify the
interfaces in detail. [Distribution](distribution.md#component-package-releases) defines how a released component
package is divided, previewed, listed and installed.

## Dependency and ownership rules

1. A package boundary follows an independent release and lifecycle, not a type namespace.
2. A source module remains inside its owner package while its consumers and release lifetime are shared.
3. Authoring depends on NLE facts; NLE does not depend on a project component's source language.
4. The Project document stores package symbols and closed values. The compiler reads accepted Media members
   and resolves component rendering through the explicit Project package selection.
5. AIGC and semantic owners enter through Publications, References and materialization; they never become renderer
   nodes by implication.
6. Executor-private plans, caches and process handles never enter any durable owner document.

## Trace a placed component

1. Start at the Component Present in SVML. Its `package` and `symbol` identify the implementation. Its parameters,
   Media bindings, source-time map and layout describe this occurrence.
2. Resolve the package through the project's npm dependencies and lockfile. Check its activation and offered
   creation recipes in `hypit.project.json`. The package's `./hypit` entry point contributes the symbol definition
   and its authoring, Inspector and render implementations.
3. Look at the placement's authoring path. A TSX author program can materialize the occurrence into an SVML file.
   In Studio, a catalog recipe supplies initial values for the same kind of occurrence. Subsequent Inspector edits
   commit instance values and bindings to the open SVML document through the NLE owner.
4. Follow preview and export to the render contribution. The compiler resolves the occurrence and its resources
   from one accepted revision. A Delivery Action sends the compiled Picture and Audio programs to the selected
   Executor, which writes the output file. A separate Media adoption can bring the output back into the project.
