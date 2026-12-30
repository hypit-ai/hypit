# `@hypit/application`

Internal workspace package owning the single-engine `ApplicationHost`: shell-independent project registry (`projects.json`), decoupled `SessionRegistry` (document-level Product Sessions) and `SurfaceRegistry` (transient live browser/shell viewport context over `WS /api/application/ws`, exposed via `GET /api/application/context`), one-way navigation intent (`POST /api/application/open` -> `surface.navigate`), UDS/HTTP/WS server and release handover, settings, unified Pack store & project adopter (`ApplicationHost.packs`), active background jobs, and embedded official HypiHub Execution Runtime binding.

The HTTP event stream sends keepalive comments during idle periods. Reconnecting clients read the
current state on the ready event. A closed session can be attached again using the same tab identity.
Project-scoped HTTP endpoints serve immutable content-addressed previews (`GET /api/projects/:id/assets/preview`
owned by `@hypit/media`, `GET /api/projects/:id/nle/preview` owned by `@hypit/nle`), unified project media writes
(`POST /api/projects/:id/assets/{import,adopt-execution,asset,rename,reinterpret,remove}` supporting CLI JSON `sourcePath`, browser
binary upload streaming, cross-owner streaming Execution adoption via `adoptExecutionToProject` with automatic
Delivery Spool release, real directory operations, atomic path-rewriting renames/moves, and cross-document strong-reference deletion protection), standalone
project feedback (`GET/POST /api/projects/:id/comments`, forwarding `ProjectHost` `document.saved` as
`project.document.changed` over `WS /api/application/ws`), and capability-gated local file-manager reveal
(`POST /api/projects/:id/reveal`, enforcing `capabilities.localFilesystem` and Project Boundary path validation).
In-flight Execution Invocations mirror into `ApplicationHost.jobs` (`kind: "invocation"`), and
`ApplicationHost.runProjectBackgroundTask` keeps project leases alive for post-disconnect Canvas materialization.

[Application Packs](src/node/packs/index.ts) indexes read-only local Packs under `<HYPIT_DATA_ROOT>/packs/<packId>/`
(including configured bundled official Packs) and installs others from the community as single-archive
`1 Pack = 1 .zip` packages with streaming progress in `ApplicationHost.jobs`. An installation asks HypiHub for the
archive of a version, checks its size and SHA-256, and saves the version (`.install.json`) and what the server read
from the Pack (`contents.json`) beside its files. A download stops when no data arrives for 60 seconds. An archive that
unpacks to more than 1 GB or 2,000 files, or that leads out of its directory, is refused. `packs.checkUpdates` asks
which installed Packs have a new version or were taken down. `packs.adopt` copies components (at optional Offering
granularity) and assets into a project, together with the components they need. It loads them in another folder first.
When the project has another version of a component, it changes nothing and throws `PackComponentExistsError` until the
caller chooses `existing: "keep" | "replace"`. When the timeline of the project would no longer open, it changes nothing
and throws `PackComponentIncompatibleError` with what the timeline is missing. `packs.newProjectFromPack` creates a
starter project with the bundled components that the timeline or the components of the Pack name.
`GET /api/packs/cards` returns the cards of every installed Pack from its `display.json` (texts and previews) and
`contents.json` (card category, audio duration and waveform). Their files are served from `/api/packs/:packId/media/*`
and `/api/packs/:packId/assets/*`. All of it is read from disk, so the editor's left panel works offline.

The host product supplies two services that the HTTP server exposes. [Community](src/community.ts) sends requests to
HypiHub with the account's access token: `/api/community/*` passes `/v1/community/*` through unchanged, and
`PATCH /api/application/account/profile` and `POST /api/application/account/avatar` edit the profile. The token stays
in the Host. [Pack authoring](src/pack-authoring.ts) serves `GET /api/projects/:id/pack-contents` and
`/api/packs/{build,checkout,validate,submit,draft,draft/media,draft/file}`, which turn a project into a submission
directory, read and write its documents and media, check it and submit it.

The Host stores per-protocol Agent model preferences in `application/settings.json` under `settings.defaultModels`.
`GET /api/application/execution/defaults` queries the embedded Execution Runtime's live catalog and official
defaults and returns `defaultModels`,
`officialDefaults` and resolved `effectiveDefaults`, optionally filtered by `protocol`. The Models pane
requests `models=1` to include active model options. `PATCH /api/application/settings` merges individual
choices (`<vendor>/<model>` sets a preference and `null` clears it). Official catalog defaults and saved user
preferences have independent lifetimes. Reading or clearing saved IDs works offline. The embedded
[Execution](../execution/README.md) runtime runs exclusively on the Host's Hypit account via [`@hypit/hypihub`](../hypihub/README.md).

- **Exports**: `.` (`openApplicationHost`, host contracts), `./projection` (browser-safe application projection & protocol types), `./node` (Node project provider, modular UDS/HTTP/WS server, shared CDN Channel Syncer, Packs & runtime integration).
