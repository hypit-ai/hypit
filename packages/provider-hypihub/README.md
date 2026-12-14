# `@hypit/provider-hypihub`

Internal workspace package binding a HypiHub account (OS-backed OAuth credential slot — macOS Keychain, Windows Credential Manager, or owner-private Linux JSON — or API key) to `@hypit/execution`'s Capability Catalog.

[Provider creation](src/index.ts) receives the deployment's neutral model descriptors and binds every model whose protocol HypiHub translates, exposing `updateCatalog(catalog)` for zero-downtime CDN hot-updates without discarding cached service cards. By default, logical model IDs map 1:1 to live HypiHub service cards (`capability.id === card.id`), with a small internal [compatibility fallback](src/legacy-routes.ts) for historical split-mode cards and Seedance person-reference upload flags when not yet declared on the card itself.

An image or video family can publish separately priced operations on the same endpoint. The [visual selection](src/visual.ts) matches each operation to its own variants. The [catalog](src/catalog.ts) uses the input mode, media roles, counts and parameters to select a variant and its price together. Families with a shared specification and rate use the family card. The [calculator](src/pricing.ts) counts input images, including frames and masks, and applies any included image allowance.

For example, PixVerse V6 accepts one frame in `frames` mode and one to seven images in `references` mode. Both use `reference_image_urls`. [Job submission](src/jobs.ts) sends the family ID and the selected `model_operation` so that a single image keeps the intended role and price. Before uploading, the Provider checks the account's latest model detail and stops if the operation or input role has changed.

The [account catalog](src/catalog.ts) reads `/v1/models` on demand with no static snapshot clipping and shares successful results for five minutes by default. The embedded deployment invalidates this cache when authorization changes. When a signed-out quote is unavailable, `models.reference()` fetches HypiHub's unauthenticated public model catalogue (`GET /api/hub/public/models`) with `If-None-Match` ETag revalidation and atomic local disk caching (`public-catalog.json`), returning explicit provenance (`provider`, `origin`, `scope: "public-reference"`, `updatedAt`, `freshness: "live" | "cached"`, `fetchedAt`), or omitting `reference` when offline without a prior cache.

- **Exports**: `.` (`createHypiHubProvider`, `HypiHubClient`, OAuth credential store & authorization helpers).
- **Authority**: `design/execution.md` and `src/` types.
