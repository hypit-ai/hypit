# `@hypit/application`

Internal workspace package owning the single-engine `ApplicationHost`: shell-independent project registry (`projects.json`), UDS/HTTP/WS server and release handover, settings, Global Library distribution cache & project adopter (`ApplicationHost.library`), active background jobs, per-Surface Product Session orchestration, and embedded local Execution Environment binding.

The HTTP event stream sends keepalive comments during idle periods. Reconnecting clients read the
current state on the ready event. A closed session can be attached again using the same tab identity.
Project-scoped HTTP endpoints serve immutable content-addressed previews (`GET /api/projects/:id/assets/preview`
owned by `@hypit/media`, `GET /api/projects/:id/nle/preview` owned by `@hypit/nle`), unified project media writes
(`POST /api/projects/:id/assets/{import,library,asset}` supporting both CLI JSON `sourcePath` and browser binary upload
streaming plus cross-document reference protection on deletion), standalone project feedback
(`GET/POST /api/projects/:id/comments`, forwarding `ProjectHost` `feedback.changed` as `project.feedback.changed`
over `WS /api/application/ws`), and capability-gated local file-manager reveal (`POST /api/projects/:id/reveal`,
enforcing `capabilities.localFilesystem` and Project Boundary path validation).

[Application Library](src/node/library/catalog-source.ts) syncs `https://cdn.hypit.ai/library/v1/latest.json`
via the shared CDN Channel Syncer (ETag `304`, SHA-256 single-file snapshot verification, atomic disk cache and
bundled fallback) and stores downloaded packages and assets under hash-keyed local cache paths. Use
`HYPIT_LIBRARY_CATALOG_URL` to override the library source when `settings.registryUrl` is unset. Project
services adopt selected resources into the project.

The Host stores per-protocol Agent model preferences in `application/settings.json` under `settings.defaultModels`.
`GET /api/application/execution/defaults` queries the active Execution Environment's live catalog and official
defaults (falling back to the local model catalog when disconnected) and returns `defaultModels`,
`officialDefaults` and resolved `effectiveDefaults`, optionally filtered by `protocol`. The Models pane
requests `models=1` to include active model options. `PATCH /api/application/settings` merges individual
choices (`<vendor>/<model>` sets a preference and `null` clears it). Official catalog defaults and saved user
preferences have independent lifetimes. Reading or clearing saved IDs works offline. [Execution](../execution/README.md)
selects the Endpoint and reports which account pays for the request. The embedded HypiHub deployment uses the
Host's Hypit account.

- **Exports**: `.` (`openApplicationHost`, host contracts), `./projection` (browser-safe application projection & protocol types), `./node` (Node project provider, UDS/HTTP/WS server, Global Library & runtime integration).
