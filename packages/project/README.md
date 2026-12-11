# `@hypit/project`

`@hypit/project` opens one Hypit Project Boundary (`hypit.project.json`). It owns the Project manifest Reader,
zero-`node_modules/` `ProjectComponentService` (`components/` & adopted `components/library/`), optional npm package
environment, typed owner-Service leases, project comments (`./comments`), unified Error envelopes, and the
`ProjectHost` lifecycle.

The package does not interpret Media, NLE, Canvas or another owner's documents. `ProjectHost` shares one
`ProjectAssetService` (`project.assets`), one `ProjectComponentService` (`project.components`), one capability-based
resource gateway, and one open-document registry among product sessions.

`ProjectHost.observe()` provides the finite component, Asset Catalog and document inventory projection.
`ProjectHost.subscribe()` reports Asset/Component Catalog generations and document lease changes for the open Project.

```ts
import { openNodeProjectHost } from "@hypit/project/node";

const project = await openNodeProjectHost({ root: "/work/documentary" });
const catalog = await project.assets.observe();
const resource = await project.resources.openMedia(catalog.entries[0]!.reference);
await project.close();
```

Resource tokens contain no filesystem path. A trusted product adapter resolves a token only while serving its own
session, and revokes it when that session closes. The Node resolver canonicalizes the selected file inside the Project
Boundary before the gateway accepts it.

Project-local `components/` (user-authored `local/<slug>` and adopted official packages under `components/library/`)
are the primary runtime truth; optional `package.json` + lockfile serve only as an escape hatch for external third-party
npm packages. A package exports a named `hypitPackage` value from its `./hypit` subpath (constructed via
`defineHypitPackage()` or `@hypit/nle/sdk`). Catalog offering ids are stable package-local author choices.
