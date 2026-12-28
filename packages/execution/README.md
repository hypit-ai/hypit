# `@hypit/execution`

Internal workspace package owning the official Capability Descriptor reader, 10 request/output
protocols, internal backend handler contract (`./backend`), and durable local Execution Invocations
and Publications (`./node`).

Execution is dedicated exclusively to Hypit's official hosted cloud paid capabilities (backed by
[`@hypit/hypihub`](../hypihub/README.md)). The [Hypit distribution](../../src/model-catalog-node.ts)
opens the official single-file model snapshot (`models/snapshot.json`, hot-updated in the background
from `https://cdn.hypit.ai/models/v1/latest.json` into `<hypit-cache-root>/channels/models/`).

The [protocol registry](src/protocol.ts) defines input and output types across 10 protocols. Each
model descriptor selects its fields and constraints. [Backend handlers](src/backend.ts) bind
supported models to direct requests or asynchronous jobs, and the runtime exposes each capability's
live support and field restrictions.

A quote identifies the model, opaque `binding` version, and availability (`estimate`, `rates`, or
`unavailable`). An unavailable signed-out quote can carry an explicit public reference estimate
(`origin`, `scope: "public-reference"`, `updatedAt`, `freshness: "live" | "cached"`, `fetchedAt`)
issued by HypiHub's public catalog endpoint. Only an actionable account quote can be used for a
Canvas submission. `LocalExecutionRuntimeHandle.updateCatalog(...)` atomically swaps catalog,
handlers, and official defaults while retaining handlers for in-flight Invocations and invalidating
stale pre-update quotes. Pass `expectedBinding` to `start` to require the same binding at admission.
The service settles actual usage.

- **Lifecycle**: `queued <-> submitting -> running -> collecting -> received -> complete (Publication) -> released` (or `failed` / `cancelled`), addressed directly by UUID `invocation: string`. Separates KB-level control-plane checkpoints (`invocations/<uuid>/invocation.json`, keeping a 7-day idempotency tombstone) from the ephemeral Delivery Spool (`spoolRoot/<uuid>/`, inputs cleared on entering `running`, payloads deleted immediately on `release(invocation)` with self-governed orphan fallback under `LocalExecutionRetentionOptions`: 1h `graceMs`, 24h `maxAgeMs`, 2 GiB hard `maxBytes` cap down to 80%, 15m periodic sweep, never evicting in-flight or actively-read publications). Pre-dispatch backend deferrals (`BackendDeferred`, such as HTTP 429 rate limits before a receipt exists) return the Invocation to `queued` with a persisted `wakeAt` timer, releasing its capacity slot until retry time; `LocalExecutionRuntimeHandle.updateCapacities(...)` updates concurrency limits live without cancelling in-flight work. Recoverable jobs resume from remote receipts across restarts and handovers.
- **Exports**: `.` (client, runtime, Invocation & Publication contracts, `selectPublicationResources`, `runAndCollect` bracket helper), `./model` (Capability Descriptor reader & 10 protocol schemas), `./backend` (internal `CapabilityHandler` contract), `./node` (local `openLocalExecutionRuntime`, embedded `/api/execution/*` HTTP router & `createHttpExecutionRuntime` wire adapter).
