# Hypit

Hypit is a federated, modular, local-first video production system.

A local Project Boundary (`hypit.project.json`) holds canonical root documents (`timeline.svml`, `canvas.json`,
`comments.json`, lazily initialized on first use), accepted `assets/`, project-local `components/`, `exports/`,
and explicit references. Studio, Desktop shells, CLI, Agents and project programs call the same single-engine
`ApplicationHost` through owner Services and specialized Executors.

Repository work follows [AGENTS.md](AGENTS.md).

```text
Studio / CLI / Canvas -> NLE Project (timeline.svml) -> PictureProgram + AudioProgram -> video delivery
```

## Workspace architecture (12 packages + `@hypit/hypit` CLI)

- `@hypit/temporal` — exact rational temporal domains, rates and algebra (`./algebra`).
- `@hypit/media` — media interpretation (`averageFrameRate`, 10-bit/HDR/P3/Log/premultiplied/multi-audio streams, analytical CST, binary preview wire framing), portable bare-file Asset references (`./asset`) with optional sparse root `assets.json` overrides, and generalized Project Asset Service (`./asset/service`, indexing bare files and real directories under `assets/` for AV media, `.cube` LUTs, fonts, Lottie, 3D models & data, plus probe cache, non-temporal `asset.reinterpret`, atomic path rewriting, content-addressed derived previews, and playable renditions).
- `@hypit/execution` — official Capability Catalog (JSON model descriptors), 10 protocols (`./model`), backend handler contract (`./backend`), and durable local Execution Invocations and Publications (`./node`).
- `@hypit/hypihub` — official HypiHub cloud service package (unified `HypiHubCredentialSource` for OAuth / static API keys, live account catalog & pricing, Pack content grants, and 10 protocol wire adapters).
- `@hypit/project` — Project Boundary (`hypit.project.json`), zero-`node_modules/` `ProjectComponentService` (path-based IDs such as `color/grade` for component folders or single files under `components/`, per-component `offerings/<id>.json` + optional `poster`/`motion` covers, and esbuild browser `scene.ts` → `client.mjs` bundling), optional npm escape hatch, unified Error envelope, and project comments (`./comments`).
- `@hypit/picture-program` — picture, audio (`./audio`), and video (`./video`) terminal programme IR and unified WebGPU/WGSL compositor runtime (including on-demand `rgba16float` HDR surfaces, physical rotary-shutter motion blur, and non-destructive single-frame `policy.nodeOverrides` live overrides).
- `@hypit/render-local` — local Chromium (`./chromium`, native `--remote-debugging-pipe` warm worker & Windows D3D12 acceleration) capture, dual-sink WebGPU & pure-FFmpeg video/audio/stems delivery (`./video`), and local media probing/16-bit CST decoding/proxy encoding (`./media`, `./media/probe`).
- `@hypit/application` — single-engine `ApplicationHost` (UDS/HTTP/WS, handover, settings, per-Surface sessions, community access & Pack download, capability-gated local host actions, embedded HypiHub Execution Runtime).
- `@hypit/canvas` — Canvas recipe graph (`canvas.json`) and interactive Canvas Product Session (`./session`).
- `@hypit/nle` — durable SVML composition (`SVML.md`, including unified `use="..."`, built-in `<media reconstruction="..." />`, `<animate>`, 2.5D pose, and `<motion-blur />`), Editing Surface (`./surface`), unified authoring SDK (`./sdk` = `@hypit/sdk`, including typography & color-grade engines), the [bundled Pack](packages/nle/builtin/) with 47 editable components, delivery compiler (`./delivery`), DOM-free headless timeline engine (`./timeline`), and interactive NLE Product Session + `stateId`-keyed preview cache (`./session`).
- `@hypit/studio` — unified browser SPA (`/new-tab`, `/projects`, `/projects/:projectId/{canvas,timeline,comments}`, `/settings`) with a single Vite build, 2-tab StudioBin (`Assets` + flat `Components` offering grid), pure imperative single Canvas 2D timeline surface, shared immutable preview cache, and shared design tokens.
- `@hypit/ranking-board` — standalone reference component (`@hypit/ranking-board/hypit`) demonstrating variable-length `p.list` entries, per-row media binding, conditional `p.variant` timings, and configurable showcase fly-in geometry.
- `@hypit/hypit` — unified Action Catalog (`./actions`), root CLI (`hypit`), stdio MCP server (`hypit-mcp` / `./mcp`), default local Engine distribution, and the [validation and submission of Packs](src/packs), which HypiHub runs on submitted Packs through [`dist/pack-check.js`](src/pack-check.ts).

## Building from source

Run `pnpm build` to build the workspace in dependency order. Each package clears its own generated
output before compiling. Studio keeps the previous browser page available until Vite writes the new
bundle, then removes files the new page no longer ships. After building dependencies, use
`pnpm --filter @hypit/project build` to rebuild one package. Packing a workspace package also runs its build.

## Quick start

For AI coding agents (Claude Code, Codex, etc.), install the Hypit Skill first so the agent can
inspect your machine (`hypit host status`) and guide local setup on demand:

```sh
npx skills add hypit-ai/hypit -g
```

In a source checkout, run `pnpm build`, then `pnpm studio` to launch the unified Studio App through
the local `ApplicationHost`. Use `pnpm application` to run the Engine in the foreground, `hypit-mcp`
(or `hypit mcp`) to start the stdio MCP server, or `hypit --help` for the full CLI surface:

```sh
hypit host status
hypit studio open /path/to/project
hypit studio open /path/to/project --mode canvas
hypit nle inspect --project /path/to/project
hypit nle place --schema
hypit nle export exports/draft.mp4 --project /path/to/project
hypit auth status
hypit execution catalog --view doctor
hypit execution catalog
hypit execution catalog google/nano-banana-2
hypit execution catalog --view defaults --protocol image-generation.v1 --json
hypit execution quote openai/gpt-image-2 --input request.json
```

See [Discover and preview edits](packages/nle/README.md#discover-and-preview-edits) for component placement,
parameter fields, shared records, item animation targets, conditional edits and field diagnostics.

Local media and render executors look up `ffmpeg`, `ffprobe`, and Chrome/Chromium from `PATH` by default,
or explicit overrides `HYPIT_FFMPEG_PATH`, `HYPIT_FFPROBE_PATH`, and `HYPIT_CHROME_PATH`.

## Sharing a Pack

Choose a trusted directory or ZIP with `pack.json` at its root. Use `hypit project inspect . --usage`
for asset and component hints. To share only part of a project, copy the chosen files to a separate
folder and preserve their relative paths. Validation reports paths, sizes and problems without
uploading or running Pack code. The community checks component loading after submission.
Directory input skips local project files and exports.

New projects and directories initialized with `project setup init` receive missing content from the
bundled Pack. Existing single-file components and component folders both take precedence. Its `pack.json` stays with the
installation. Reopening a project leaves the project files alone.

Validation, submission and updates from a directory omit files identical to the bundled Pack.
Changing, adding or deleting a file in a component keeps the entire remaining component folder.
Recipients get omitted content from their installed Hypit version, so a deleted default component
can return on initialization. Supply a ZIP to preserve specific component copies in the archive.
ZIP input is checked and uploaded as supplied.

A Pack accepts the same single-file and folder component layouts as a project. Keep relative imports
inside one component folder. Use `hypit project inspect . --usage` for references across all available
asset kinds. In `pack validate --json`, `paths` lists the files selected for upload, `assetCount` counts
their Project assets, and `contents.assets` lists only media eligible for community previews.

```sh
hypit pack validate ./release --json
hypit pack validate ./release.zip --json
```

When ready to publish, run `hypit pack submit ./release.zip`. A submission can go live automatically.
To change just the cover of an owned Pack, use `hypit pack update author.example --cover cover.jpg`.
To replace the archive, use `hypit pack update author.example --zip ./release.zip`. Omitted listing
fields are preserved. See `hypit pack update --help` for version checks and video edits.

## Find models and check availability

The embedded HypiHub Execution Runtime opens the official single-file model snapshot ([`models/snapshot.json`](models/snapshot.json)) and hot-updates it in the background from `https://cdn.hypit.ai/models/v1/latest.json` into `<HYPIT_CACHE_ROOT>/channels/models/`. Each descriptor defines a model's protocol, inputs, parameter defaults and constraints. Run `hypit execution catalog` to check live models, support and restrictions. [`@hypit/hypihub`](packages/hypihub/README.md) queries the signed-in Hypit account's live service catalog and pricing. Use `hypit execution quote <model> --input <file>` to see the availability and credit estimate for a specific request. Generation and retry both verify the quote before starting work.

Execution is dedicated exclusively to Hypit's official hosted cloud paid capabilities (HypiHub); any local inference tools stay in the same local tool layer as local FFmpeg and cross into projects explicitly via `hypit asset import`. Studio Canvas displays Hypit credit pricing and balance (or a sign-in prompt when signed out). For CLI and SDK callers, an unavailable signed-out quote can include an explicit public reference estimate fetched directly from HypiHub (`https://hypit.ai/api/hub/public/models`, cached locally with ETag) carrying `origin`, `scope: "public-reference"`, `updatedAt`, `freshness: "live" | "cached"` and `fetchedAt`. Offline without a prior cache, no reference price is fabricated. Account-specific pricing, allowances and settlement come from HypiHub.

## Sync the bundled model snapshot

A regular `pnpm build` verifies the bundled single-file snapshot ([`models/snapshot.json`](models/snapshot.json), including `updatedAt`, all model descriptors, and protocol defaults) offline. To update the bundled fallback directly from the official CDN (or a specific historical revision):

```sh
pnpm models:sync
pnpm models:sync --revision <sha256>
```

[Sync](scripts/sync-models.mjs) verifies the remote pointer, SHA-256 digest and strict snapshot schema before atomically updating `models/snapshot.json`. The Node SDK can also open a snapshot directory directly with `modelDirectory` or override the remote channel URL via `HYPIT_MODELS_CATALOG_URL`.

## Save model preferences for an Agent

In Studio Settings, open Models to save one model per protocol for future Agent requests.
ApplicationHost stores explicit choices in `<hypit-data-root>/application/settings.json`, combines them with the active Execution catalog's official defaults, and shares them across projects. Both CLI and MCP read and write the same choices.

```sh
hypit execution set-default image-generation.v1 --model openai/gpt-image-2
hypit execution catalog --view defaults --protocol image-generation.v1 --json
hypit execution set-default image-generation.v1 --model null
```

`GET /api/application/execution/defaults` returns `defaultModels` (saved user preferences), `officialDefaults` (active catalog defaults) and `effectiveDefaults` (per-protocol resolved model with `source: "preference" | "official" | "none"` and `invalidPreference` when a saved ID is unavailable). Callers check model support and pricing separately and supply a concrete ID when quoting or submitting a request. Changing this setting leaves Canvas menus and saved recipes unchanged.

## Run AIGC from a Node project program

`ApplicationHost` embeds the official HypiHub Execution Runtime directly. Standalone Node project scripts can also open the same durable runtime directly with a unified `HypiHubCredentialSource` (for example `createStaticHypiHubCredential(apiKey)` or the local OAuth store). See [packages/execution/README.md](packages/execution/README.md) and [packages/hypihub/README.md](packages/hypihub/README.md) for the invocation and credential contracts.

```ts
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createStaticHypiHubCredential, openNodeHypiHubRuntime } from "@hypit/hypit/execution/node";
import type { ExecutionClient, InvocationRequest } from "@hypit/hypit/execution";

async function generate(
  client: ExecutionClient, request: InvocationRequest, options?: Parameters<ExecutionClient["start"]>[1],
) {
  const invocation = await client.start(request, options);
  const result = await client.wait(invocation);
  if (result.phase !== "complete") throw new Error(result.failure?.message ?? result.phase);
  return invocation;
}

const runtime = await openNodeHypiHubRuntime({
  credential: createStaticHypiHubCredential(apiKey),
  dataRoot,
});
const lease = runtime.connect();
try {
  const { client } = lease;
  const still = await generate(client, {
    capability: "openai/gpt-image-2",
    input: { mode: "text", prompt: "A quiet mountain lake at dawn", aspectRatio: "16:9" },
  });
  const firstFrame = await client.openResource(still, "image", "image-1");
  const shot = await generate(client, {
    capability: "bytedance/seedance-2.5-flash",
    input: {
      mode: "frames", prompt: "Glide slowly across the water", duration: 4,
      firstFrame: { resource: "opening-frame" },
    },
  }, { inputs: { "opening-frame": firstFrame } });
  await client.release(still);

  const video = await client.openResource(shot, "video", "video-1");
  await pipeline(video.bytes, createWriteStream(destination, { flags: "wx" }));
  await client.release(shot);
} finally {
  await lease.close();
  await runtime.close();
}
```
