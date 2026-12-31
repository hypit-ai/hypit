# `@hypit/application`

Internal workspace package owning the single-engine `ApplicationHost`: shell-independent project registry (`projects.json`), decoupled `SessionRegistry` (document-level Product Sessions) and `SurfaceRegistry` (transient live browser/shell viewport context over `WS /api/application/ws`, exposed via `GET /api/application/context`), one-way navigation intent (`POST /api/application/open` -> `surface.navigate`), UDS/HTTP/WS server and release handover, settings, Pack download, validation and submission actions, active background jobs, and embedded official HypiHub Execution Runtime binding.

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

Community searches use `GET /api/community/packs` with the server's order, count and cursor.
[Pack downloads](src/node/packs/index.ts) write to an empty directory through
`POST /api/packs/:id/download`, with streaming progress in `ApplicationHost.jobs`. A download asks
HypiHub for the current published archive, checks its size and SHA-256, tries again when the connection breaks off, and
stops when no data arrives for 60 seconds. An archive that unpacks to more than 1 GB or 2,000 files, or that leads out
of its directory, is refused. The download contains the submitted archive. Storefront covers and demo videos remain separate.
The download reports the directory, whether it contains a timeline or canvas, and
`skillPath` when the archive includes a root `SKILL.md` file. Studio initializes each download
as an independent project through `initializeDirectory`. If initialization fails, retrying in the same dialog reuses
the downloaded directory. The optional `downloadId` UUID identifies one transfer for progress and cancellation. The Host generates a UUID
when the caller omits it. The Pack ID identifies the community Pack across versions and local copies.

[Community](src/community.ts) sends requests to
HypiHub with the account's access token: `/api/community/*` passes `/v1/community/*` through unchanged, and
`PATCH /api/application/account/profile` and `POST /api/application/account/avatar` edit the profile. The token stays
in the Host. [Pack authoring](src/pack-authoring.ts) serves `POST /api/packs/{validate,submit,update}`.
The Host tracks submission from archive preparation through upload.
Validation and submission take an absolute `source` path to a directory or ZIP. Validation runs
locally, including tag format checks. Submission and updates check tag IDs against the community
before creating a submission. The Host inspects the same private archive that it uploads.
Only blocking `problems` prevent submission. Validation lists archive `paths`, non-blocking `warnings`
and separate `publicPreview.archive` and `publicPreview.listing` candidates for a public listing at
the requested `access` (default `free`). Offering covers and listing media can be public at every level.
Only free releases also expose supported assets and the root `SKILL.md` separately. Downloaders
receive every archive file, including Canvas recipes and saved results. Pending tasks block sharing.
Empty timelines, missing media references found in documents and literal defaults, missing optional
Offering covers and stale asset metadata produce warnings. Missing timeline components block submission.
The Host never executes Pack code during validation, submission or updates. CLI and MCP send
`requireStaticCheck: true` with archive requests so a Host that does not recognize the requirement
rejects the request before opening the source. This field stays local. The Host reads Offering documents
through Project and lists selected cover paths. Only the community computes fingerprints and waveforms
and loads submitted components to determine the final Offerings. Its component loading step receives
the component sources and optional timeline. Pack assets stay in the inspection step.
Offering titles allow 200 Unicode code points per language on a single line. Descriptions allow
1,000 per language, including tabs and line feeds. Both support up to 40 languages.
The checker also validates titles supplied by the component when it loads.
Submission and updates require sign-in before local preparation. Supply the validation result's
`sha256` as `expectedSha256` to reject changed archives before extraction. Optional `cover`,
`preview` and `videos` refer to separate local files. Updates take `packId`, an optional `source`,
listing changes and an optional `baseVersion`. Only supplied files are uploaded.

`GET /api/projects/:id/usage` uses the [Project usage inspector](src/node/project-inspect.ts)
independently of community and Pack operations. It reports authored components and available project
assets, including formats without a community preview. Open documents supply current edits.

The Host stores per-protocol Agent model preferences in `application/settings.json` under `settings.defaultModels`.
`GET /api/application/execution/defaults` queries the embedded Execution Runtime's live catalog and official
defaults and returns `defaultModels`,
`officialDefaults` and resolved `effectiveDefaults`, optionally filtered by `protocol`. The Models pane
requests `models=1` to include active model options. `PATCH /api/application/settings` merges individual
choices (`<vendor>/<model>` sets a preference and `null` clears it). Official catalog defaults and saved user
preferences have independent lifetimes. Reading or clearing saved IDs works offline. The embedded
[Execution](../execution/README.md) runtime runs exclusively on the Host's Hypit account via [`@hypit/hypihub`](../hypihub/README.md).

- **Exports**: `.` (`openApplicationHost`, host contracts), `./projection` (browser-safe application projection & protocol types), `./node` (Node project provider, modular UDS/HTTP/WS server, shared CDN Channel Syncer, Packs & runtime integration).
