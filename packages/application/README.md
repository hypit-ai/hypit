# `@hypit/application`

Internal workspace package owning the single-engine `ApplicationHost`: shell-independent project registry (`projects.json`), decoupled `SessionRegistry` (document-level Product Sessions) and `SurfaceRegistry` (transient live browser/shell viewport context over `WS /api/application/ws`, exposed via `GET /api/application/context`), one-way navigation intent (`POST /api/application/open` -> `surface.navigate`), UDS/HTTP/WS server and release handover, settings, unified Pack store & project adopter (`ApplicationHost.packs`), active background jobs, and embedded local Execution Environment binding.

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

[Application Packs](src/node/packs/index.ts) discovers local Packs under `<HYPIT_DATA_ROOT>/packs/<packId>/`
(including the pre-seeded `hypit.core` Pack, user-authored `my.*` Packs, and `hypit pack link` mounts),
syncs `https://cdn.hypit.ai/packs/v1/latest.json` via the shared CDN Channel Syncer (ETag `304`, SHA-256
snapshot verification, atomic cache under `<HYPIT_CACHE_ROOT>/packs/catalog/`), downloads single-archive
`1 Pack = 1 .zip` releases with streaming progress in `ApplicationHost.jobs`, and performs pure-local
idempotent batch adoption (`packs.adopt`) and starter-project creation (`packs.newProjectFromPack`). Use
`HYPIT_PACKS_CATALOG_URL` to override the Pack catalog source.

The Host stores per-protocol Agent model preferences in `application/settings.json` under `settings.defaultModels`.
`GET /api/application/execution/defaults` queries the active Execution Environment's live catalog and official
defaults (falling back to the local model catalog when disconnected) and returns `defaultModels`,
`officialDefaults` and resolved `effectiveDefaults`, optionally filtered by `protocol`. The Models pane
requests `models=1` to include active model options. `PATCH /api/application/settings` merges individual
choices (`<vendor>/<model>` sets a preference and `null` clears it). Official catalog defaults and saved user
preferences have independent lifetimes. Reading or clearing saved IDs works offline. [Execution](../execution/README.md)
selects the Endpoint and reports which account pays for the request. The embedded HypiHub deployment uses the
Host's Hypit account.

- **Exports**: `.` (`openApplicationHost`, host contracts), `./bridge` (zero-dependency Host Bridge v1 protocol, guards, env constants & JSON Schema), `./projection` (browser-safe application projection & protocol types), `./node` (Node project provider, modular UDS/HTTP/WS server, shared CDN Channel Syncer, Packs & runtime integration).
