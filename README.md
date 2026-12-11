# Hypit

Hypit is a federated, modular, local-first video production system.

A local Project Boundary (`hypit.project.json`) holds canonical root documents (`timeline.svml`, `canvas.json`,
`comments.json`, lazily initialized on first use), accepted `assets/`, project-local `components/`, `exports/`,
and explicit references. Studio, Desktop shells, CLI, Agents and project programs call the same single-engine
`ApplicationHost` through owner Services and specialized Executors.

Repository work follows [AGENTS.md](AGENTS.md).

```text
TSX author program / Canvas -> NLE Project (timeline.svml) -> PictureProgram + AudioProgram -> video delivery
```

## Workspace architecture (17 packages + `@hypit/hypit` CLI)

- `@hypit/temporal` — exact rational temporal domains, rates and algebra (`./algebra`).
- `@hypit/media` — media interpretation (`averageFrameRate`, 10-bit/HDR/P3/Log/premultiplied/multi-audio streams, analytical CST), `.media.json` Media Assets (`./asset`), and generalized Project Asset Service (`./asset/service`, indexing `assets/` for AV media, `.cube` LUTs, fonts, Lottie, 3D models & data, plus non-temporal `asset.reinterpret` and playable renditions).
- `@hypit/execution` — data-driven Capability Catalog (JSON model descriptors), protocols (`./protocol`), durable Capability Invocations and Publications.
- `@hypit/provider-hypihub` — HypiHub Provider Endpoint and credential integration.
- `@hypit/project` — Project Boundary (`hypit.project.json`), zero-`node_modules/` `ProjectComponentService` (`components/`), package environment, unified Error envelope, and project comments (`./comments`).
- `@hypit/picture-program` — picture, audio (`./audio`), and video (`./video`) terminal programme IR and GPU compositor runtime.
- `@hypit/render-local` — local Chromium (`./chromium`) and Electron (`./electron`) capture, FFmpeg video delivery (`./video`), and local media probing/proxy encoding (`./media`).
- `@hypit/application` — single-engine `ApplicationHost` (UDS/HTTP/WS, handover, settings, per-Surface sessions, Global Library distribution cache & project adopter, embedded local Execution Environment).
- `@hypit/canvas` — Canvas recipe graph (`canvas.json`) and interactive Canvas Product Session (`./session`).
- `@hypit/nle` — durable SVML composition, Editing Surface (`./surface`), unified authoring SDK (`./sdk`), TSX authoring (`./authoring`), delivery compiler (`./delivery`), and interactive NLE Product Session + preview cache (`./session`).
- `@hypit/studio` — unified browser SPA (`/new-tab`, `/projects/:projectId/{canvas,timeline,comments}`, `/settings`) with a single Vite build and shared design tokens.
- `@hypit/text-fine`, `@hypit/picture-elements`, `@hypit/color-fine`, `@hypit/motion-fine`, `@hypit/audio-fine` — 5 bundled official baseline packages covering typography & full timed captions, Hypit logo stickers & parametric shapes (`path` morphing / `Trim Paths` / `Repeater`), unified color grading (`grade` + LUT), spatial styles / layer masks / clip animations / pure-adjust effects / Picture transitions, and audio mixing DSP (`gain`, `filter`, `eq`, `channel-map`, `compressor`, `limiter`, `deesser`, `reverb`, `delay`, `pitch`, `denoise`, `loudness`, sidechain `duck`; clip/track/bus volume automation and cut crossfades are first-class NLE `<audio>` primitives).
- `@hypit/ranking-board` — standalone official Global Library component package (`tier-board`) demonstrating variable-length `p.list` entries, per-row media binding, conditional `p.variant` timings, and configurable showcase fly-in geometry (preserving `src/` for COW Eject).
- `@hypit/hypit` — root CLI (`hypit`) and default local Engine distribution.

## Quick start

Run `pnpm build`, then `pnpm studio` to launch the unified Studio App through the local `ApplicationHost`.
Use `pnpm application` to run the Engine in the foreground, or `hypit --help` for the full CLI surface:

```sh
hypit open /path/to/project
hypit nle inspect timeline.svml --project /path/to/project
hypit nle export timeline.svml --project /path/to/project --to exports/draft.mp4
hypit canvas open canvas.json --project /path/to/project
hypit auth login
hypit execution doctor
hypit execution capabilities
hypit execution quote openai/gpt-image-2 --input request.json
```

Local media and render executors look up `ffmpeg`, `ffprobe`, Chrome/Chromium, and Electron from `PATH` by default,
or explicit overrides `HYPIT_FFMPEG_PATH`, `HYPIT_FFPROBE_PATH`, `HYPIT_CHROME_PATH`, and `HYPIT_ELECTRON_PATH`.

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
