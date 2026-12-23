# `@hypit/execution`

Internal workspace package owning the Capability Descriptor reader, request and output protocols,
Provider bindings and durable local Execution Invocations and Publications.

The [Hypit distribution](../../src/model-catalog-node.ts) opens the official single-file model snapshot
(hot-updated from `https://cdn.hypit.ai/models/v1/latest.json` with atomic disk cache and bundled fallback)
and merges descriptors from `<hypit-data-root>/capabilities/`. Local descriptors can add model IDs without
being touched by official updates. On duplicate IDs, official descriptors win and the loader reports a
`capability-duplicate` diagnostic while preserving the local file. An installed Provider supplies each
executable binding.

The [protocol registry](src/protocol.ts) defines input and output types. Each model selects its fields
and constraints. A [Provider](src/provider.ts) binds supported models to Endpoints and implements direct
requests or asynchronous jobs. The environment lists each Endpoint's support and restrictions and
publishes the first eligible Endpoint in deployment order as the default. A caller can name an Endpoint.

A quote identifies the environment, model, Endpoint, billing account type and opaque binding version.
An Endpoint can return an estimate, unit rates, explicit external billing or an unavailable reason.
An unavailable quote can carry an explicit public reference estimate (`provider`, `origin`,
`scope: "public-reference"`, `updatedAt`, `freshness: "live" | "cached"`, `fetchedAt`) issued directly by
the Provider's public endpoint. Only an actionable account quote can be used for a Canvas submission.
`LocalExecutionEnvironmentHandle.updateCatalog(...)` atomically swaps catalog, bindings and official
defaults while retaining endpoints for in-flight Invocations and invalidating stale pre-update quotes.
Pass the quoted Endpoint and `expectedBinding` to `start` to require the same binding at admission.
The version tracks the running deployment and account changes. The service settles actual usage.

- **Lifecycle**: `queued <-> submitting -> running -> collecting -> received -> complete (Publication) -> released` (or `failed` / `cancelled`), separating KB-level control-plane checkpoints (`invocations/<uuid>/invocation.json`, keeping a 7-day idempotency tombstone) from the ephemeral Delivery Spool (`spoolRoot/<uuid>/`, inputs cleared on entering `running`, payloads deleted immediately on `release(address)` with self-governed orphan fallback under `LocalExecutionRetentionOptions`: 1h `graceMs`, 24h `maxAgeMs`, 2 GiB hard `maxBytes` cap down to 80%, 15m periodic sweep, never evicting in-flight or actively-read publications). Pre-dispatch provider deferrals (`ProviderDeferred`, such as HTTP 429 rate limits before a receipt exists) return the Invocation to `queued` with a persisted `wakeAt` timer, releasing its capacity slot until retry time; `LocalExecutionEnvironmentHandle.updateCapacities(...)` updates concurrency limits live without cancelling in-flight work. Recoverable jobs resume from Provider receipts across restarts and handovers.
- **Exports**: `.` (client, Invocation & Publication contracts, `runAndCollect` bracket helper), `./model` (Capability Descriptor reader & protocol schemas), `./provider` (Provider binding interface), `./node` (local `ExecutionEnvironment` & loopback `ExecutionHost`).
