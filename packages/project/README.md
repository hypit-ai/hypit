# `@hypit/project`

Internal workspace package owning the flat Project Boundary (`hypit.project.json`), zero-`node_modules/` `ProjectComponentService` (`components/` & adopted `components/packs/<packId>/<slug>`, including esbuild browser `scene.ts` → `client.mjs` bundling), capability-based resource gateway, unified `HypitErrorEnvelope`, `ProjectHost` lifecycle, and project comments (`comments.json`).

[Pack formats](src/packs.ts) defines `pack.json`, `display.json` and `community.json`. [Component sources](src/node/component-sources.ts) reads component code with esbuild without running it: imports, page APIs, default assets, named components, and a fingerprint that stays the same when a component is renamed.

- **Exports**: `.` (manifest, errors, component/resource contracts, Pack formats), `./node` (`openNodeProjectHost`, `ProjectComponentService`, component source readers), `./comments`, `./comments/node`.
