# `@hypit/project`

Internal workspace package owning the flat Project Boundary (`hypit.project.json`), zero-`node_modules/` `ProjectComponentService` (`components/` & adopted `components/library/`, including esbuild browser `scene.ts` → `client.mjs` bundling), capability-based resource gateway, unified `HypitErrorEnvelope`, `ProjectHost` lifecycle, and project comments (`comments.json`).

- **Exports**: `.` (manifest, errors, component/resource contracts), `./node` (`openNodeProjectHost`, `ProjectComponentService`), `./comments`, `./comments/node`.
- **Authority**: `design/project-and-host.md` and `src/` types.
