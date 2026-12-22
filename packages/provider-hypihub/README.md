# `@hypit/provider-hypihub`

Internal workspace package binding a HypiHub account (OS-backed OAuth credential slot — macOS Keychain, Windows Credential Manager, or owner-private Linux JSON — or API key) to `@hypit/execution`'s Capability Catalog.

[Provider creation](src/index.ts) receives the deployment's neutral model descriptors and binds every model whose protocol HypiHub translates, exposing `updateCatalog(catalog)` for zero-downtime CDN hot-updates without discarding cached service cards.

An image or video family can publish separately priced operations on the same endpoint. The [visual selection](src/visual.ts) matches each operation to its own variants, and the [catalog](src/catalog.ts) and [pricing calculator](src/pricing.ts) resolve variant selection, input media allowances, and quotes together. Before uploading inputs, [job submission](src/jobs.ts) verifies the account's latest model detail and stops if the operation or input binding has drifted.

The [account catalog](src/catalog.ts) reads the account's live model catalog on demand with short-lived caching and invalidates automatically when authorization changes. When a signed-out quote is unavailable, `models.reference()` fetches HypiHub's unauthenticated public model catalogue with `If-None-Match` ETag revalidation and atomic local disk caching (`public-catalog.json`), returning explicit provenance (`provider`, `origin`, `scope: "public-reference"`, `updatedAt`, `freshness: "live" | "cached"`, `fetchedAt`), or omitting `reference` when offline without a prior cache.

- **Exports**: `.` (`createHypiHubProvider`, `HypiHubClient`, OAuth credential store & authorization helpers).
