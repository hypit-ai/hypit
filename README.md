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

## Workspace architecture (17 packages + `@hypit/hypit` CLI)

- `@hypit/temporal` — exact rational temporal domains, rates and algebra (`./algebra`).
- `@hypit/media` — media interpretation (`averageFrameRate`, 10-bit/HDR/P3/Log/premultiplied/multi-audio streams, analytical CST, binary preview wire framing), `.media.json` Media Assets (`./asset`), and generalized Project Asset Service (`./asset/service`, indexing `assets/` for AV media, `.cube` LUTs, fonts, Lottie, 3D models & data, plus non-temporal `asset.reinterpret`, content-addressed derived previews, and playable renditions).
- `@hypit/execution` — data-driven Capability Catalog (JSON model descriptors), protocols (`./model`), provider bindings (`./provider`), durable Capability Invocations and Publications (`./node`).
- `@hypit/provider-hypihub` — HypiHub Provider Endpoint and credential integration.
- `@hypit/project` — Project Boundary (`hypit.project.json`), zero-`node_modules/` `ProjectComponentService` (`components/`, including esbuild browser `scene.ts` → `client.mjs` bundling), optional npm escape hatch, unified Error envelope, and project comments (`./comments`).
- `@hypit/picture-program` — picture, audio (`./audio`), and video (`./video`) terminal programme IR and unified WebGPU/WGSL compositor runtime (including on-demand `rgba16float` HDR surfaces, physical rotary-shutter motion blur, and non-destructive single-frame `policy.nodeOverrides` live overrides).
- `@hypit/render-local` — local Chromium (`./chromium`, native `--remote-debugging-pipe` warm worker & Windows D3D12 acceleration) capture, dual-sink WebGPU & pure-FFmpeg video/audio/stems delivery (`./video`), and local media probing/16-bit CST decoding/proxy encoding (`./media`, `./media/probe`).
- `@hypit/application` — single-engine `ApplicationHost` (UDS/HTTP/WS, handover, settings, per-Surface sessions, Global Library distribution cache & project adopter, capability-gated local host actions, embedded local Execution Environment).
- `@hypit/canvas` — Canvas recipe graph (`canvas.json`) and interactive Canvas Product Session (`./session`).
- `@hypit/nle` — durable SVML composition (`SVML.md`, including unified `<animate>`, 2.5D pose, and `<motion-blur />`), Editing Surface (`./surface`), unified authoring SDK (`./sdk`), delivery compiler (`./delivery`), DOM-free headless timeline engine (`./timeline`), and interactive NLE Product Session + `stateId`-keyed preview cache (`./session`).
- `@hypit/studio` — unified browser SPA (`/new-tab`, `/projects`, `/projects/:projectId/{canvas,timeline,comments}`, `/settings`) with a single Vite build, pure imperative single Canvas 2D timeline surface, shared immutable preview cache, and shared design tokens.
- `@hypit/text-fine`, `@hypit/picture-elements`, `@hypit/color-fine`, `@hypit/motion-fine`, `@hypit/audio-fine` — 5 bundled official baseline packages covering typography & full timed captions, Hypit logo stickers & parametric shapes (`path` morphing / `Trim Paths` / `Repeater`), unified color grading (`grade` + LUT), spatial styles / layer masks / clip animations / pure-adjust effects / Picture transitions, and audio mixing DSP (`gain`, `filter`, `eq`, `channel-map`, `compressor`, `limiter`, `deesser`, `reverb`, `delay`, `pitch`, `denoise`, `loudness`, sidechain `duck`; clip/track/bus volume automation and cut crossfades are first-class NLE `<audio>` primitives).
- `@hypit/ranking-board` — standalone official Global Library component package (`tier-board`) demonstrating variable-length `p.list` entries, per-row media binding, conditional `p.variant` timings, and configurable showcase fly-in geometry (adopted directly into `<project>/components/library/` as editable source).
- `@hypit/hypit` — root CLI (`hypit`) and default local Engine distribution.

## Quick start

For AI coding agents (Claude Code, Codex, etc.), install the Hypit Skill first so the agent can
inspect your machine (`hypit doctor`) and guide local setup on demand:

```sh
npx skills add hypit-ai/hypit -g
```

In a source checkout, run `pnpm build`, then `pnpm studio` to launch the unified Studio App through
the local `ApplicationHost`. Use `pnpm application` to run the Engine in the foreground, or
`hypit --help` for the full CLI surface:

```sh
hypit doctor
hypit open /path/to/project
hypit open /path/to/project --mode canvas
hypit nle inspect --project /path/to/project
hypit nle apply --schema --compact
hypit nle apply --schema track.create --json
hypit nle export --project /path/to/project --to exports/draft.mp4
hypit auth status
hypit execution environments
hypit execution doctor
hypit execution capabilities
hypit execution capabilities google/nano-banana-2
hypit execution defaults --protocol image-generation.v1 --json
hypit execution quote openai/gpt-image-2 --input request.json
```

See [Discover and preview edits](packages/nle/README.md#discover-and-preview-edits) for component placement,
parameter fields, shared records, item animation targets, conditional edits and field diagnostics.

Local media and render executors look up `ffmpeg`, `ffprobe`, and Chrome/Chromium from `PATH` by default,
or explicit overrides `HYPIT_FFMPEG_PATH`, `HYPIT_FFPROBE_PATH`, and `HYPIT_CHROME_PATH`.

## Find models and check availability

The local Execution Environment opens the official single-file model snapshot ([`models/snapshot.json`](models/snapshot.json), pinned by [`models/latest.json`](models/latest.json)), hot-updates it in the background from `https://cdn.hypit.ai/models/v1/latest.json`, and merges local user descriptors from `<hypit-data-root>/capabilities/`. Each descriptor defines a model's protocol, inputs, parameter defaults and constraints. Run `hypit execution capabilities` to check the connected environment's models, Endpoints and restrictions. The [HypiHub Provider](packages/provider-hypihub/README.md) checks the selected account's live service catalog (`/v1/models`). Use `hypit execution quote <model> --input <file>` to see the target and pricing for a specific request. Each additional service needs an installed Provider that implements its request and result protocols. Studio uses the quoted account for sign-in and billing. Generation and retry both check the quote before starting work.

Studio Canvas displays credit pricing and balance only on the official HypiHub host channel (`billing: "host"`). When sign-in is required, the generation button shows a sign-in icon. Non-official channels (`billing: "provider"`, such as local or BYOK providers) omit credit price badges. For CLI and SDK callers, an unavailable signed-out quote can include an explicit public reference estimate fetched directly from HypiHub (`https://hypit.ai/api/hub/public/models`, cached locally with ETag) carrying `provider`, `origin`, `scope: "public-reference"`, `updatedAt`, `freshness: "live" | "cached"` and `fetchedAt`. Offline without a prior cache, no reference price is fabricated. Account-specific pricing, allowances and settlement come from HypiHub.

## Bundle an official model release

The [Hypit Content repository](https://github.com/hypit-ai/hypit-content) owns provider-neutral official descriptors and protocol defaults under `models/`, components under `module/`, stock media under `assets/` and templates under `template/`. Merging to `main` automatically validates, builds and publishes affected channels to `https://cdn.hypit.ai`.

A regular `pnpm build` verifies the bundled single-file snapshot ([`models/snapshot.json`](models/snapshot.json) + [`models/latest.json`](models/latest.json)) offline. To update the bundled fallback directly from the official CDN (or a specific historical revision):

```sh
pnpm models:sync
pnpm models:sync --revision <sha256>
```

[Sync](scripts/sync-models.mjs) verifies the pointer, SHA-256 digest and strict snapshot schema before atomically updating `models/`. The Node SDK can also open a snapshot directory directly with `modelDirectory` or override the remote channel URL via `HYPIT_MODELS_CATALOG_URL`.

When model protocols, library catalog validation or package entry resolution change, run `pnpm content:validators` here. It bundles the pure contract validators as `scripts/dist/hypit-content-validators.mjs` for `tools/hypit-content-validators.mjs` in Hypit Content.

## Save model preferences for an Agent

In Studio Settings, open Models to save one model per protocol for future Agent requests.
ApplicationHost stores explicit choices in `<hypit-data-root>/application/settings.json`, combines them with the active Execution catalog's official defaults, and shares them across projects. The CLI reads and writes the same choices.

```sh
hypit execution defaults --set image-generation.v1=openai/gpt-image-2
hypit execution defaults --protocol image-generation.v1 --json
hypit execution defaults --clear image-generation.v1
```

`GET /api/application/execution/defaults` returns `defaultModels` (saved user preferences), `officialDefaults` (active catalog defaults) and `effectiveDefaults` (per-protocol resolved model with `source: "preference" | "official" | "none"` and `invalidPreference` when a saved ID is unavailable). Callers check model support and pricing separately and supply a concrete ID when quoting or submitting a request. Changing this setting leaves Canvas menus and saved recipes unchanged.

## Run AIGC from a Node project program

In local single-user setups, `ApplicationHost` embeds the default local Execution Environment directly; use
`hypit execution start` only for a dedicated headless/remote `ExecutionHost`. See
[packages/execution/README.md](packages/execution/README.md) and
[packages/provider-hypihub/README.md](packages/provider-hypihub/README.md) for the invocation and credential contracts.

```ts
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { openNodeHypiHubEnvironment } from "@hypit/hypit/execution/node";
import type { ExecutionClient, InvocationRequest } from "@hypit/hypit/execution";

async function generate(
  client: ExecutionClient, request: InvocationRequest, options?: Parameters<ExecutionClient["start"]>[1],
) {
  const address = await client.start(request, options);
  const result = await client.wait(address);
  if (result.phase !== "complete") throw new Error(result.failure?.message ?? result.phase);
  return address;
}

const environment = await openNodeHypiHubEnvironment({ apiKey, dataRoot });
const lease = environment.connect();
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

  const video = await client.openResource(shot, "video", "video-1");
  await pipeline(video.bytes, createWriteStream(destination, { flags: "wx" }));
} finally {
  await lease.close();
  await environment.close();
}
```
