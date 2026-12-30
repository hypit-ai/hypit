# `@hypit/render-local`

Internal workspace package owning Stage 4 audiovisual execution through four orthogonal ports (`MediaToolchain`, `AudioExecutor`, `ContainerMuxer`, `PictureExecutor`), decoupled `HostCpuGate` + `RenderClientGpuGate` scheduling, multi-adapter `HostMediaProfile` + `HostGpuDriverInfo` (`probeHostGpuDriverInfo` with 30s failure retry cooldown) + `RenderClientProfile` hardware probing, locality-scoped `buildPictureRuntimeConfig({ isLoopback })` & `LocalRenderRuntimeOptions.preferredBackend` routing, same-origin `RenderStageRegistry` (`/__render-stage/:stageId/*`, serving `runtime-config.json`, `picture-worker.js`, `picture-webgl2-backend.js`, and versioned immutable `naga_bg.wasm?v=<hash>`), `/api/render-worker` `RemoteBrowserBridge` + `createRoutingPictureBackend` (browser Dedicated Web Worker first with local `--remote-debugging-pipe` Chromium fallback or `disableLocalBrowser` cloud mode, with `REMOTE_RAW_RGBA_DISALLOWED` for uncompressed output and one `openPictureWorkerSession` owning every worker call, cancellation and timeout), `planDeliveryExecution` (lossless copy of project Media, or a list of segments) + `LocalRenderSegmentStore` (the only producer of H.264 segments, for prerendering and exports alike), `LocalAudioMixdownStore` (synchronous priority preemption & `allowBackgroundPrewarm`-gated far-ahead slicing), host-wide `LocalDiskCacheQuotaManager` across 6 cache classes under `HYPIT_CACHE_ROOT`, shared encoding and mux helpers (`webcodecs-chunk.ts`, `media/audio-mux-args.ts`, with an acyclic internal module graph enforced by `render-local-no-cycles` in `scripts/check-arch.mjs`), `executeForBrowser` (movies a remote browser joins itself), dual-sink WebGPU/WebGL 2 & pure-FFmpeg video/audio/stems delivery, and local `ffprobe`/`ffmpeg` inspection, 16-bit CST transcode, lossless remux, and proxy encoding (`media/transcode.ts`, shared with Tier A transcodes: hardware decoding, scaling and encoding where available, with every frame's time checked against the source).

## Where rendering happens

`RemoteBrowserBridge` decides whether a connected browser runs on the Host's machine. `resolveRenderRoute()` turns that into one of two routes, and nothing else branches on it.

| | On the Host's machine | Remote |
|---|---|---|
| Renders | The open Studio, or a headless Chromium started by the Host when none is open | The user's browser. Without one, the export fails with `NO_RENDER_CLIENT_CONNECTED` |
| Stores segments | Host disk (`render-segments`) | The browser's own storage (`hypit-opfs://`), shared by its tabs |
| Joins the MP4 | Host FFmpeg, without re-encoding | The browser for a download; Host FFmpeg for an export to the project |
| ProRes, HEVC, VP9, alpha, GIF, WebP | Supported | `REMOTE_RAW_RGBA_DISALLOWED` |

An export asks `renderDeliverySegments()` for every segment it needs. Stored ones are reused, missing ones are rendered with priority over prerendering and kept, so a cancelled or failed export continues where it stopped. When the rendering page is reloaded or closed, the export waits up to 30 seconds for a browser that can go on: the same remote browser, or any browser on the Host's machine. Segments whose encoding differs from the rest are rendered again before joining.

Background work (prerendering, covers, thumbnails) runs while a Studio is connected. `HostCpuGate` pauses proxy transcodes while the preview plays or an export runs.

- **Exports**: `.` (ports, runtime, `RemoteBrowserBridge`, `createRoutingPictureBackend`, `LocalDiskCacheQuotaManager`, dual gates/profiles, `probeHostGpuDriverInfo`, `buildPictureRuntimeConfig`, `isLoopbackHttpRequest`, `RenderStageRegistry`, capture core), `./chromium` (`localChromiumPictureBackend` & `SharedChromiumBrowser`), `./video` (`PictureVideoExecutor` facade over the four ports), `./media`, `./media/probe`.
