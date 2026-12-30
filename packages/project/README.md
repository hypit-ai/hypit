# `@hypit/project`

Internal workspace package owning the Project Boundary (`hypit.project.json`), zero-`node_modules/` `ProjectComponentService` (recursive organization folders under `components/` stopping at `index.{ts,tsx,js,mjs}`, path-based component IDs such as `color/grade` or `my-badge`, per-component `offerings/<id>.json` + optional `poster`/`motion` covers, and esbuild browser `scene.ts` → `client.mjs` bundling), capability-based resource gateway, unified `HypitErrorEnvelope`, `ProjectHost` lifecycle, and project comments (`comments.json`).

- **Exports**: `.` (manifest, errors, component/resource contracts), `./node` (`openNodeProjectHost`, `ProjectComponentService`), `./comments`, `./comments/node`.
