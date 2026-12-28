import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompositorBackendPreference, PictureProgramState } from "@hypit/picture-program";
import {
  supportsWebCodecsEncodedH264,
  type PictureClientDownloadPlan,
  type PictureClientDownloadSegment,
  type PictureClientDownloadSession,
  type PictureRenderSegmentStore,
  type PictureVideoDeliveryPlan,
} from "@hypit/picture-program/video";
import { planDeliveryExecution } from "../execution-plan.js";
import { computeH264TargetBitrate } from "../hardware.js";
import type { RenderClientGpuGate } from "../hardware-gate.js";
import type { RenderStageRegistry } from "../server.js";
import { stagePictureProgram } from "../stage.js";
import type { PictureWorkerBackend } from "../types.js";
import { computeClosedGopFrames } from "../webcodecs-chunk.js";
import type { AudioExecutor } from "./audio-port.js";
import type { MediaToolchain } from "./media-port.js";
import type { ContainerMuxer } from "./muxer-port.js";

/** Browser-local MP4 download session preparation (OPFS reuse + host passthrough + staged GPU gaps). */

export async function prepareClientDownloadSession(
  deps: {
    readonly media: MediaToolchain;
    readonly audio: AudioExecutor;
    readonly muxer: ContainerMuxer;
    readonly gpuGate: RenderClientGpuGate;
    readonly stageRegistry: RenderStageRegistry;
    readonly preferredBackend?: CompositorBackendPreference;
    readonly backend?: PictureWorkerBackend;
    readonly segmentStore?: PictureRenderSegmentStore;
    readonly allowHevcDirectForClient: () => boolean;
  },
  plan: PictureVideoDeliveryPlan,
  dlOptions: { readonly clientId?: string; readonly signal?: AbortSignal } = {},
): Promise<PictureClientDownloadSession> {
  const { media, audio, muxer, gpuGate, stageRegistry, preferredBackend, backend, segmentStore, allowHevcDirectForClient } = deps;
  const signal = dlOptions.signal;
  signal?.throwIfAborted();
  await media.checkReady();
  signal?.throwIfAborted();
  const format = plan.format ?? "mp4";
  if (!supportsWebCodecsEncodedH264(format, plan.visual.picture.alpha)) {
    throw new Error('Browser local download currently supports opaque "mp4" delivery only.');
  }
  const program = plan.visual.program;
  const range = plan.visual.range ?? { startFrame: 0, endFrameExclusive: program.frameCount };
  const totalFrames = Math.max(0, range.endFrameExclusive - range.startFrame);
  if (totalFrames <= 0) {
    throw new Error("Cannot prepare browser download for an empty frame range.");
  }

  const workDir = await mkdtemp(join(tmpdir(), "hypit-client-dl-"));
  let mounted: Awaited<ReturnType<RenderStageRegistry["mount"]>> | undefined;
  let releaseGpu: (() => void) | undefined;
  let releaseLease: (() => void) | undefined;
  let unsubDisconnect: (() => void) | undefined;
  let releaseCachePins: (() => void) | undefined;
  const activityListeners = new Set<() => void>();
  const notifyActivity = () => {
    for (const listener of activityListeners) {
      try { listener(); } catch { /* ignore */ }
    }
  };
  try {
    const execPlan = await planDeliveryExecution({
      program,
      range,
      quality: plan.visual.quality,
      format: "mp4",
      alpha: "opaque",
      allowEncodedReuse: true,
      materializeClientOpfs: false,
      ...(plan.smartRender === undefined ? {} : { smartRender: plan.smartRender }),
      ...(segmentStore === undefined ? {} : { segmentStore }),
      ...(plan.cache === undefined ? {} : { cache: plan.cache }),
      ffprobePath: media.paths.ffprobePath,
      ...(signal === undefined ? {} : { signal }),
    });
    releaseCachePins = execPlan.releasePins;
    signal?.throwIfAborted();

    const referencedArtifacts = new Map<string, string>();
    let audioSubpath: string | undefined;
    const audioTask = (async () => {
      if (plan.audio === undefined) return;
      const audioDest = join(workDir, "audio.aac");
      await audio.executeAudio(
        {
          audio: plan.audio,
          format: "aac",
          bitrateKbps: 192,
          ...(plan.cache === undefined ? {} : { cache: { scope: plan.cache.scope } }),
          ...(plan.range === undefined ? {} : { range: plan.range }),
        },
        {
          destination: audioDest,
          overwrite: true,
          ...(signal === undefined ? {} : { signal }),
        },
      );
      const info = await stat(audioDest).catch(() => undefined);
      if (info !== undefined && info.isFile() && info.size > 0) {
        audioSubpath = "__hypit_download/audio.aac";
        referencedArtifacts.set(`/${audioSubpath}`, audioDest);
      }
    })();

    let stagedState: PictureProgramState | undefined;
    let stageRoot = workDir;
    const needsGpuStage = execPlan.gpuFrames > 0 || execPlan.segments.some(
      seg => seg.kind === "cached-segment" && seg.artifact.location?.kind === "client-opfs",
    );
    const allowHevcDirect = allowHevcDirectForClient();
    if (needsGpuStage) {
      const stageDir = join(workDir, "stage");
      const stagedFiles = await stagePictureProgram(
        program,
        stageDir,
        [range],
        undefined,
        {
          ffmpegPath: media.paths.ffmpegPath,
          ffprobePath: media.paths.ffprobePath,
          ...(media.remuxCacheRoot === undefined ? {} : { cacheDir: media.remuxCacheRoot }),
          ...(media.onRemuxWrite === undefined ? {} : { onCacheWrite: media.onRemuxWrite }),
          allowHevcDirect,
          ...(signal === undefined ? {} : { signal }),
        },
      );
      stageRoot = stagedFiles.directory;
      stagedState = stagedFiles.state;
      for (const [key, filePath] of stagedFiles.referencedArtifacts) {
        referencedArtifacts.set(key, filePath);
      }
    }

    const rawSegments: (
      | { readonly kind: "client-opfs"; readonly startFrame: number; readonly endFrameExclusive: number; readonly signature: string; readonly clientId: string; readonly opfsKey: string }
      | { readonly kind: "host-mp4"; readonly startFrame: number; readonly endFrameExclusive: number; readonly subpath: string }
      | { readonly kind: "gpu-render"; readonly startFrame: number; readonly endFrameExclusive: number }
    )[] = [];
    let cachedOpfsFrames = 0;

    for (let idx = 0; idx < execPlan.segments.length; idx += 1) {
      signal?.throwIfAborted();
      const seg = execPlan.segments[idx]!;
      if (seg.kind === "cached-segment") {
        const loc = seg.artifact.location;
        if (
          loc?.kind === "client-opfs"
          && dlOptions.clientId !== undefined
          && loc.clientId === dlOptions.clientId
        ) {
          cachedOpfsFrames += seg.endFrameExclusive - seg.startFrame;
          rawSegments.push({
            kind: "client-opfs",
            startFrame: seg.startFrame,
            endFrameExclusive: seg.endFrameExclusive,
            signature: seg.signature,
            clientId: loc.clientId,
            opfsKey: loc.opfsKey,
          });
        } else if (loc?.kind === "host-disk" || !seg.artifact.resource.address.startsWith("hypit-opfs://")) {
          const subpath = `__hypit_download/seg-${idx}.mp4`;
          referencedArtifacts.set(`/${subpath}`, seg.artifact.resource.address);
          rawSegments.push({
            kind: "host-mp4",
            startFrame: seg.startFrame,
            endFrameExclusive: seg.endFrameExclusive,
            subpath,
          });
        } else {
          rawSegments.push({
            kind: "gpu-render",
            startFrame: seg.startFrame,
            endFrameExclusive: seg.endFrameExclusive,
          });
        }
      } else if (seg.kind === "passthrough-copy") {
        const passDest = join(workDir, `pass-${idx}.mp4`);
        await muxer.extractPassthroughSegment({
          segment: seg,
          frameRate: program.frameRate,
          destination: passDest,
          faststart: true,
          ...(signal === undefined ? {} : { signal }),
        });
        const subpath = `__hypit_download/pass-${idx}.mp4`;
        referencedArtifacts.set(`/${subpath}`, passDest);
        rawSegments.push({
          kind: "host-mp4",
          startFrame: seg.startFrame,
          endFrameExclusive: seg.endFrameExclusive,
          subpath,
        });
      } else {
        rawSegments.push({
          kind: "gpu-render",
          startFrame: seg.startFrame,
          endFrameExclusive: seg.endFrameExclusive,
        });
      }
    }

    await audioTask;
    signal?.throwIfAborted();

    const needsStage = stagedState !== undefined || referencedArtifacts.size > 0;
    let stagePrefix = "";
    if (needsStage) {
      mounted = await stageRegistry.mount(stageRoot, {
        getState: () => {
          if (stagedState === undefined) {
            throw new Error("Client download stage does not include a GPU picture programme.");
          }
          return stagedState;
        },
        referencedArtifacts,
        ...(preferredBackend === undefined ? {} : { preferredBackend }),
        onAccess: notifyActivity,
      });
      stagePrefix = stageRegistry.mountedOrigin() !== undefined
        ? new URL(mounted.url).pathname
        : mounted.url;
      if (!stagePrefix.endsWith("/")) stagePrefix = `${stagePrefix}/`;
    }

    const segments: PictureClientDownloadSegment[] = rawSegments.map((seg) =>
      seg.kind === "host-mp4"
        ? {
            kind: "host-mp4",
            startFrame: seg.startFrame,
            endFrameExclusive: seg.endFrameExclusive,
            url: `${stagePrefix}${seg.subpath}`,
          }
        : seg,
    );
    const fps = program.frameRate.numerator / program.frameRate.denominator;
    const sessionId = randomUUID();
    const gpuFrames = segments
      .filter((seg) => seg.kind === "gpu-render")
      .reduce((sum, seg) => sum + (seg.endFrameExclusive - seg.startFrame), 0);
    if (gpuFrames > 0) {
      const targetClientId = dlOptions.clientId ?? backend?.clientProfile()?.clientId;
      const targetProfile = targetClientId !== undefined
        ? (backend?.clientProfileFor?.(targetClientId) ?? backend?.clientProfile())
        : backend?.clientProfile();
      const isLoopback = targetProfile !== undefined
        ? targetProfile.locality === "loopback"
        : backend?.locality === "loopback";
      releaseGpu = gpuGate.beginExport(
        "Paused for client browser download GPU export.",
        isLoopback ? undefined : targetClientId,
      );
      if (backend?.acquireGpuHibernationLease !== undefined && (isLoopback || targetClientId !== undefined)) {
        releaseLease = await backend.acquireGpuHibernationLease({
          scope: isLoopback ? "loopback" : "client",
          ...(targetClientId === undefined ? {} : { targetClientId, executingClientId: targetClientId }),
          reason: "Paused for client browser download GPU export.",
          ...(signal === undefined ? {} : { signal }),
        });
      }
      if (targetClientId !== undefined && backend?.onTopologyChanged !== undefined) {
        unsubDisconnect = backend.onTopologyChanged(() => {
          if (backend.isClientConnected?.(targetClientId) === false) {
            unsubDisconnect?.();
            unsubDisconnect = undefined;
            releaseLease?.();
            releaseLease = undefined;
            releaseGpu?.();
            releaseGpu = undefined;
          }
        });
      }
    }

    const downloadPlan: PictureClientDownloadPlan = {
      sessionId,
      ...(stagedState === undefined ? {} : { stagePath: stagePrefix }),
      ...(audioSubpath === undefined ? {} : { audioUrl: `${stagePrefix}${audioSubpath}` }),
      width: program.canvas.width,
      height: program.canvas.height,
      frameRate: program.frameRate,
      totalFrames,
      quality: plan.visual.quality,
      bitrate: computeH264TargetBitrate(plan.visual.quality, program.canvas.width, program.canvas.height, fps),
      gopFrames: computeClosedGopFrames(program.frameRate, totalFrames),
      ...(execPlan.expectedColorimetry === undefined ? {} : { colorimetry: execPlan.expectedColorimetry }),
      segments,
      cachedOpfsFrames,
      passthroughFrames: execPlan.passthroughFrames,
      gpuFrames,
    };

    let closed = false;
    return {
      plan: downloadPlan,
      onActivity(listener: () => void) {
        activityListeners.add(listener);
        return () => { activityListeners.delete(listener); };
      },
      async close() {
        if (closed) return;
        closed = true;
        activityListeners.clear();
        unsubDisconnect?.();
        unsubDisconnect = undefined;
        releaseLease?.();
        releaseLease = undefined;
        releaseGpu?.();
        releaseGpu = undefined;
        releaseCachePins?.();
        releaseCachePins = undefined;
        await mounted?.close().catch(() => undefined);
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  } catch (error) {
    activityListeners.clear();
    unsubDisconnect?.();
    unsubDisconnect = undefined;
    releaseLease?.();
    releaseLease = undefined;
    releaseGpu?.();
    releaseGpu = undefined;
    releaseCachePins?.();
    releaseCachePins = undefined;
    await mounted?.close().catch(() => undefined);
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
