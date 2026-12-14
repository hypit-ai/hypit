# `@hypit/canvas`

Internal workspace package owning the canonical Project Canvas recipe document (`canvas.json`), typed input links, Execution Capability parameter projection, Invocation/Publication tracking, explicit asset adoption, and interactive Canvas Product Session.

Run `hypit canvas quote <node> --json` to inspect the target, billing and any remaining input or pricing
issues. An unavailable signed-out account quote can include an explicit public reference estimate in
`quote.reference` (`provider`, `origin`, `scope`, `updatedAt`, `freshness`, `fetchedAt`) for CLI and SDK callers.
A complete quote includes a `quoteId`. To require that quote, pass its ID and revision to
`hypit canvas invoke <node> --if-revision <revision> --if-quote <quoteId>`. Repeat any explicitly
selected `--environment` and `--endpoint`. Canvas checks the recipe dependencies and revalidates the
quote before reserving an Invocation. The service settles actual usage.

- **Exports**: `.` (document reader/serializer, transactions, service, shared read-only wiring rules), `./node` (`createNodeCanvas`, `openNodeCanvas` with optional `historyKey` retention), `./board` (DOM-free headless Canvas board engine: geometry, Bézier math, placement, snapping, wiring re-exported from `.`, deterministic scene snapshot, hit-testing, pointer/wheel FSM, 3D perspective projection), `./session` (`CanvasStudioProductSession` exposing 17 semantic `CanvasStudioOperation` kinds via `operate`/`apply`, plus `wait`/`quote`/`invoke`/`cancel`/`adopt`), `./session/protocol` (browser-safe protocol), `./session/node` (HTTP/SSE adapter over `/api/{observe,operate,apply,history/*,quote,invocations*,adoptions}`).
