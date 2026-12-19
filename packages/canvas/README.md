# `@hypit/canvas`

Internal workspace package owning the canonical Project Canvas recipe document (`canvas.json`), typed input links, Execution Capability parameter projection, in-flight Invocation tracking, Host-backed background materialization of completed Publications into project `assets/canvas/` (via `ProjectAssetService.adoptStream`, immediately releasing the Execution Delivery Spool and persisting terminal errors as `lastFailure`), and interactive Canvas Product Session. Depends only on `@hypit/execution`, `@hypit/media`, and `@hypit/project` (zero `@hypit/render-local` dependency).

Run `hypit canvas quote <node> --json` to inspect the target, billing and any remaining input or pricing
issues. An unavailable signed-out account quote can include an explicit public reference estimate in
`quote.reference` (`provider`, `origin`, `scope`, `updatedAt`, `freshness`, `fetchedAt`) for CLI and SDK callers.
A complete quote includes a `quoteId`. To require that quote, pass its ID and revision to
`hypit canvas invoke <node> --if-revision <revision> --if-quote <quoteId>`. Repeat any explicitly
selected `--environment` and `--endpoint`. Canvas checks the recipe dependencies and revalidates the
quote before reserving an Invocation. The service settles actual usage, moves failed/expired/empty runs
out of `pending[]` into self-contained `lastFailure`, and keeps steady-state `canvas.json` 100% local to
the Project Boundary.

- **Exports**: `.` (document reader/serializer, transactions, service, shared read-only wiring rules), `./node` (`createNodeCanvas`, `openNodeCanvas` with optional `historyKey` retention and `trackSettlement` hook), `./board` (DOM-free headless Canvas board engine: geometry, Bézier math, placement, snapping, wiring re-exported from `.`, deterministic scene snapshot, hit-testing, pointer/wheel FSM, 3D perspective projection), `./session` (`CanvasStudioProductSession` exposing 18 semantic `CanvasStudioOperation` kinds via `operate`/`apply`, plus `wait`/`quote`/`invoke`/`cancel` and decoupled `observe` channels), `./session/protocol` (browser-safe protocol), `./session/node` (HTTP/SSE adapter over `/api/{observe,operate,apply,history/*,quote,invocations*}`).
