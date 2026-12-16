import type {
  PictureProgramUpdate,
  PictureNodeOverride,
  PictureWorkerDeviceStateEvent,
  PictureWorkerPresentOptions,
  PictureWorkerRpcMessage,
} from "@hypit/picture-program";
import type {
  NleStudioPictureTransform,
  NleStudioPlacementBinding,
  NleStudioProgrammePresentation,
  NleStudioProgrammeSample,
  NleStudioProgrammeSourceRendition,
  NleStudioProgrammeStateResponse,
  NleStudioRenderSegmentEntry,
  NleStudioRenderSegmentsProjection,
  ParentToProgrammeMessage,
  ProgrammeToParentMessage,
} from "@hypit/nle/session/protocol";
import { nleStudioPreviewTierScale } from "@hypit/nle/session/shared";
import {
  getActiveStudioRenderClientId,
  registerPictureWorkerDecoderConsumer,
  reportStudioSegmentCaptureDone,
  terminatePictureWorkerGracefully,
} from "../render-worker-host.js";

type FrameRequest = Extract<ParentToProgrammeMessage, { readonly kind: "programme-seek" | "programme-play" }>;
type OverrideRequest = Extract<ParentToProgrammeMessage, { readonly kind: "programme-override" }>;
type UpdateRequest = Extract<ParentToProgrammeMessage, { readonly kind: "programme-update" }>;

type PendingRpc = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
};

export type ProgrammeWorkerHost = {
  readonly isConnected: boolean;
  send(message: ParentToProgrammeMessage): void;
  dispose(): void;
};

/**
 * Main-thread controller driving a Stage 3 Dedicated Web Worker bound to an
 * OffscreenCanvas transferred from Studio's preview stage. Shares the exact
 * `PictureWorkerRpcRequest` / `PictureProgramState` / `PictureProgramUpdate` protocol
 * with headless Chromium render workers (zero `<iframe>`, zero `index.html`).
 */
export function createProgrammeWorkerHost(input: {
  readonly container: HTMLElement;
  readonly title: string;
  readonly stateUrl: string;
  readonly workerUrl: string;
  readonly initialGeneration: string;
  readonly onMessage: (message: ProgrammeToParentMessage) => void;
  readonly onReady: (host: ProgrammeWorkerHost) => void;
}): ProgrammeWorkerHost {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-label", input.title);
  canvas.tabIndex = -1;
  canvas.className = "studio-programme-preview-canvas";
  input.container.replaceChildren(canvas);

  const offscreen = canvas.transferControlToOffscreen();
  const worker = new Worker(input.workerUrl, { type: "module" });

  let disposed = false;
  let initialized = false;
  const decoderBudget = registerPictureWorkerDecoderConsumer("foreground", (maxActiveDecoders) => {
    if (disposed) return;
    try {
      worker.postMessage({ id: nextRpcId++, kind: "setMaxActiveDecoders", maxActiveDecoders });
    } catch { /* ignore */ }
  });
  let initFailure: string | undefined;
  let nextRpcId = 1;
  const pendingRpc = new Map<number, PendingRpc>();
  const initController = new AbortController();

  let generation = input.initialGeneration;
  let base = new URL("./", new URL(input.stateUrl, window.location.href)).href;
  let workerFrameCount = 0;
  let workerRevision = 0;
  let supportsSegmentDecode = false;
  let workerDeviceState: "idle" | "ready" | "recovering" | "failed" = "idle";

  let coverage = { key: "", start: 0, end: 0, frameCount: 0 };
  let options: {
    density: number;
    draft: boolean;
    sourceRenditions: Readonly<Record<string, NleStudioProgrammeSourceRendition>>;
    lookAhead: number;
  } = {
    density: 1,
    draft: false,
    sourceRenditions: {},
    lookAhead: 1,
  };
  let fps = 30;
  let samples: readonly NleStudioProgrammeSample[] = [];
  let bindings = new Map<string, NleStudioPlacementBinding>();

  let segmentMap: NleStudioRenderSegmentsProjection | null = null;
  const reportedSlowSegments = new Set<string>();

  let pending: FrameRequest | undefined;
  let active: { readonly controller: AbortController; readonly request?: FrameRequest } | undefined;
  let pendingUpdate: UpdateRequest | undefined;
  let deferredRequest: FrameRequest | undefined;
  let sequence = 0;
  let reportedSamples = false;
  let prefetched: number | undefined;
  let lastPrefetchedSegmentKey: string | undefined;
  let prefetchController: AbortController | undefined;
  let lastPresentedFrame: number | undefined;
  let lastWasPlaying = false;
  let pendingOverride: OverrideRequest | undefined;
  let overrideRaf: number | undefined;
  let installationConfirmed = false;

  const report = (message: ProgrammeToParentMessage): void => {
    if (disposed) return;
    input.onMessage(message);
  };

  function callWorker<T>(
    kind: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    transfer?: Transferable[],
  ): Promise<T> {
    if (disposed) {
      return Promise.reject(new DOMException("Programme Worker disposed.", "AbortError"));
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("Aborted.", "AbortError"));
    }
    const id = nextRpcId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (!disposed) {
          try {
            worker.postMessage({ id: nextRpcId++, kind: "cancel", targetId: id });
          } catch { /* ignore */ }
        }
      };
      const wrappedResolve = (value: unknown) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value as T);
      };
      const wrappedReject = (reason: unknown) => {
        signal?.removeEventListener("abort", onAbort);
        reject(reason);
      };
      pendingRpc.set(id, { resolve: wrappedResolve, reject: wrappedReject });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const message = { id, kind, ...payload };
        if (transfer && transfer.length > 0) worker.postMessage(message, transfer);
        else worker.postMessage(message);
      } catch (error) {
        pendingRpc.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      }
    });
  }

  function applyPresentation(presentation: NleStudioProgrammePresentation, generationChanged: boolean): void {
    fps = presentation.fps ?? fps;
    canvas.style.background = presentation.background;
    if (generationChanged) {
      segmentMap = null;
      reportedSlowSegments.clear();
    }
    samples = presentation.samples;
    bindings = new Map(presentation.placements.map(entry => [entry.item, entry]));
    coverage = {
      key: presentation.window,
      start: presentation.start,
      end: presentation.end,
      frameCount: presentation.frameCount,
    };
    options = {
      density: presentation.density ?? options.density,
      draft: Boolean(presentation.draft),
      sourceRenditions: presentation.sourceRenditions ?? {},
      lookAhead: presentation.lookAhead,
    };
    reportedSamples = false;
    prefetchController?.abort();
    prefetched = undefined;
    lastPrefetchedSegmentKey = undefined;
  }

  function handleDeviceState(detail: PictureWorkerDeviceStateEvent): void {
    workerDeviceState = detail.state;
    if (detail.state === "recovering" || detail.state === "failed") pendingOverride = undefined;
    if (detail.state === "recovering") {
      if (active?.request && active.request.kind === "programme-seek" && !active.request.internal) {
        deferredRequest = active.request;
      }
      if (pending && pending.kind === "programme-seek" && !pending.internal) {
        deferredRequest = pending;
        pending = undefined;
      }
      if (active) active.controller.abort();
      report({
        kind: "programme-device-state",
        generation,
        state: "recovering",
        silent: detail.silent ?? true,
        gpuBusy: detail.gpuBusy ?? true,
        ...(detail.message === undefined ? {} : { message: detail.message }),
      });
      return;
    }
    if (detail.state === "ready") {
      report({
        kind: "programme-device-state",
        generation,
        state: "ready",
        recovered: Boolean(detail.recovered),
        gpuBusy: false,
        ...(typeof detail.hardwareGpu === "boolean" ? { hardwareGpu: detail.hardwareGpu } : {}),
      });
      if (detail.recovered) {
        if (deferredRequest) {
          const resume = deferredRequest;
          deferredRequest = undefined;
          if (!pending) {
            pending = resume;
            void presentLatest();
          }
        } else if (!pending && lastPresentedFrame !== undefined) {
          pending = {
            kind: "programme-seek",
            generation,
            frame: lastPresentedFrame,
            sequence,
            internal: true,
          };
          void presentLatest();
        }
      }
      return;
    }
    if (detail.state === "failed") {
      if (active) active.controller.abort();
      const message = detail.message ?? "Preview interrupted; click Reload preview.";
      if (deferredRequest) {
        const failed = deferredRequest;
        deferredRequest = undefined;
        report({
          kind: "programme-error",
          generation,
          sequence: failed.sequence,
          ...(failed.transport === undefined ? {} : { transport: failed.transport }),
          message,
        });
      }
      report({
        kind: "programme-device-state",
        generation,
        state: "failed",
        silent: false,
        gpuBusy: true,
        message,
      });
    }
  }

  worker.addEventListener("message", (event: MessageEvent<PictureWorkerRpcMessage>) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "device-state") {
      handleDeviceState(msg.detail);
      return;
    }
    if (msg.kind === "segment-capture-done") {
      reportStudioSegmentCaptureDone({
        ticketId: msg.ticketId,
        bytesWritten: msg.bytesWritten,
        codec: msg.codec,
        hardwareEncoder: msg.hardwareEncoder,
        ...(msg.colorimetry === undefined ? {} : { colorimetry: msg.colorimetry }),
      });
      return;
    }
    const entry = pendingRpc.get(msg.id);
    if (!entry) return;
    pendingRpc.delete(msg.id);
    if (msg.kind === "error") {
      let err: Error;
      if (msg.name === "AbortError") {
        err = new DOMException(msg.message || "Programme Worker aborted.", "AbortError");
      } else {
        err = new Error(msg.message || "Programme Worker request failed.");
        if (msg.name) err.name = msg.name;
      }
      if (msg.code) (err as Error & { code?: string }).code = msg.code;
      entry.reject(err);
    } else {
      entry.resolve(msg.value);
    }
  });

  worker.addEventListener("error", (event: ErrorEvent) => {
    const err = new Error(event.message || "Programme Worker terminated unexpectedly.");
    for (const entry of pendingRpc.values()) entry.reject(err);
    pendingRpc.clear();
    if (!disposed) {
      report({
        kind: "programme-device-state",
        generation,
        state: "failed",
        silent: false,
        gpuBusy: true,
        message: err.message,
      });
    }
  });

  function overridesFor(
    transforms: readonly NleStudioPictureTransform[] | undefined,
    rawOverrides: readonly PictureNodeOverride[] | undefined,
  ): PictureNodeOverride[] | undefined {
    const changes: PictureNodeOverride[] = [];
    if (transforms !== undefined) {
      for (const entry of transforms) {
        const binding = bindings.get(entry.item);
        if (!binding) return undefined;
        if (entry.transform !== undefined && entry.fit !== undefined && entry.width !== undefined && entry.height !== undefined) {
          if (entry.transform.length !== 16 || entry.fit.length !== 16
            || !entry.transform.every(Number.isFinite) || !entry.fit.every(Number.isFinite)) return undefined;
          const sameDims = Math.abs(entry.width - binding.baseWidth) < 1e-4
            && Math.abs(entry.height - binding.baseHeight) < 1e-4;
          let poseMatrix: readonly number[] = entry.transform;
          if (binding.fitEditable || sameDims) {
            changes.push({ node: binding.fit, kind: "remap", matrix: entry.fit });
            if (binding.clip !== undefined) {
              changes.push({ node: binding.clip, kind: "crop", rect: { x: 0, y: 0, width: entry.width, height: entry.height } });
            }
          } else if (binding.baseWidth > 0 && binding.baseHeight > 0) {
            const sx = entry.width / binding.baseWidth;
            const sy = entry.height / binding.baseHeight;
            poseMatrix = [
              entry.transform[0]! * sx, entry.transform[1]! * sx, entry.transform[2]! * sx, entry.transform[3]! * sx,
              entry.transform[4]! * sy, entry.transform[5]! * sy, entry.transform[6]! * sy, entry.transform[7]! * sy,
              entry.transform[8]!, entry.transform[9]!, entry.transform[10]!, entry.transform[11]!,
              entry.transform[12]!, entry.transform[13]!, entry.transform[14]!, entry.transform[15]!,
            ];
          }
          if (binding.positionKind === "spatial") {
            const restoredOpacity = !entry.culled && entry.opacity === undefined && binding.baseOpacity !== undefined
              ? binding.baseOpacity
              : undefined;
            changes.push({
              node: binding.position,
              kind: "spatial",
              transform: poseMatrix,
              ...(entry.culled ? { opacity: 0 } : restoredOpacity !== undefined ? { opacity: restoredOpacity } : {}),
            });
          } else {
            changes.push({
              node: binding.position,
              kind: "remap",
              matrix: poseMatrix,
              ...(entry.culled ? { opacity: 0 } : {}),
            });
          }
        }
        if (entry.opacity !== undefined && Number.isFinite(entry.opacity)) {
          const op = entry.culled ? 0 : Math.max(0, Math.min(1, entry.opacity));
          if (binding.opacityKind === "box") {
            changes.push({ node: binding.opacityNode, kind: "box", opacity: op });
          } else if (binding.opacityKind === "spatial") {
            changes.push({ node: binding.opacityNode, kind: "spatial", opacity: op });
          } else {
            changes.push({ node: binding.opacityNode, kind: "remap", opacity: op });
          }
        }
      }
    }
    if (rawOverrides !== undefined) {
      for (const change of rawOverrides) changes.push(change);
    }
    return changes;
  }

  function resolveSegmentUrl(seg: NleStudioRenderSegmentEntry): string {
    if (
      seg.location?.kind === "client-opfs"
      && seg.location.opfsUrl.startsWith("hypit-opfs://")
      && seg.location.clientId === getActiveStudioRenderClientId()
    ) {
      return seg.location.opfsUrl;
    }
    const rel = seg.url;
    if (!rel) return "";
    if (rel.startsWith("hypit-opfs://")) return rel;
    const relFromProgramme = rel.startsWith("api/") ? `../../${rel.slice(4)}` : rel;
    return new URL(relFromProgramme, base).href;
  }

  function segmentAt(frame: number): NleStudioRenderSegmentEntry | null {
    const list = segmentMap?.segments;
    if (!list || list.length === 0) return null;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const seg = list[mid]!;
      if (frame < seg.startFrame) hi = mid - 1;
      else if (frame >= seg.endFrameExclusive) lo = mid + 1;
      else return seg;
    }
    return null;
  }

  function presentOptions(extra?: {
    readonly policyMode?: "realtime" | "paused" | "render-locked";
    readonly nodeOverrides?: readonly PictureNodeOverride[];
    readonly captureTicket?: NleStudioRenderSegmentEntry["captureTicket"];
    readonly captureMode?: "render-locked" | "realtime";
    readonly captureGlobalFrame?: number;
  }): PictureWorkerPresentOptions {
    return {
      density: options.density,
      draft: options.draft,
      lookAhead: options.lookAhead,
      sourceRenditions: options.sourceRenditions,
      ...(extra?.policyMode === undefined ? {} : { policyMode: extra.policyMode }),
      ...(extra?.nodeOverrides === undefined ? {} : { nodeOverrides: extra.nodeOverrides }),
      ...(extra?.captureTicket === undefined ? {} : { captureTicket: extra.captureTicket }),
      ...(extra?.captureMode === undefined ? {} : { captureMode: extra.captureMode }),
      ...(extra?.captureGlobalFrame === undefined ? {} : { captureGlobalFrame: extra.captureGlobalFrame }),
    };
  }

  function prefetchUpcomingSegment(frame: number, currentSeg: NleStudioRenderSegmentEntry): void {
    if (!segmentMap?.segments || !supportsSegmentDecode) return;
    if (currentSeg.endFrameExclusive - frame > Math.ceil(fps * 1.5)) return;
    const next = segmentMap.segments[currentSeg.index + 1];
    if (next && next.status === "clean" && (next.url || next.location?.kind === "client-opfs")) {
      const url = resolveSegmentUrl(next);
      const key = `${next.signature}\u0000${url}`;
      if (lastPrefetchedSegmentKey === key) return;
      lastPrefetchedSegmentKey = key;
      void callWorker("prefetchSegment", { signature: next.signature, url }).catch(() => {
        if (lastPrefetchedSegmentKey === key) lastPrefetchedSegmentKey = undefined;
      });
    } else if (next) {
      const nextLocal = next.startFrame - coverage.start;
      if (nextLocal >= 0 && nextLocal < workerFrameCount) {
        const key = `warm:${next.signature}:${nextLocal}`;
        if (lastPrefetchedSegmentKey === key) return;
        lastPrefetchedSegmentKey = key;
        void callWorker("warmFrame", { frame: nextLocal, options: presentOptions() }).catch(() => undefined);
      }
    }
  }

  function scheduleOverride(): void {
    if (disposed || !pendingOverride || active || pending || pendingUpdate || overrideRaf !== undefined) return;
    overrideRaf = requestAnimationFrame(() => {
      overrideRaf = undefined;
      if (disposed || active || pending || pendingUpdate) return;
      const next = pendingOverride;
      pendingOverride = undefined;
      if (!next || next.generation !== generation || next.sequence !== sequence
        || next.frame !== lastPresentedFrame || lastWasPlaying) return;
      pending = {
        kind: "programme-seek",
        generation: next.generation,
        frame: next.frame,
        sequence: next.sequence,
        ...(next.transforms === undefined ? {} : { transforms: next.transforms }),
        ...(next.nodeOverrides === undefined ? {} : { nodeOverrides: next.nodeOverrides }),
        internal: true,
      };
      void presentLatest();
    });
  }

  async function confirmInstallation(signal: AbortSignal): Promise<void> {
    if (installationConfirmed) return;
    const response = await fetch(`${base}installed?window=${encodeURIComponent(coverage.key)}`, { method: "POST", signal });
    if (!response.ok) {
      const issue = await response.json().catch(() => undefined) as { error?: string } | undefined;
      throw new Error(issue?.error ?? "Unable to confirm preview window.");
    }
    installationConfirmed = true;
  }

  async function install(_target: string, targetBase: string, frame: number, signal: AbortSignal): Promise<void> {
    const activeClientId = getActiveStudioRenderClientId();
    const query = new URLSearchParams({
      base: generation,
      revision: String(workerRevision),
      window: coverage.key,
      frame: String(frame),
      ...(activeClientId === undefined ? {} : { clientId: activeClientId }),
    });
    const response = await fetch(`${targetBase}update.json?${query}`, { signal });
    if (!response.ok) {
      const issue = await response.json().catch(() => undefined) as { error?: string } | undefined;
      throw new Error(issue?.error ?? "Unable to prepare preview window.");
    }
    const next = await response.json() as {
      readonly generation: string;
      readonly update: PictureProgramUpdate;
      readonly presentation: NleStudioProgrammePresentation;
    };
    signal.throwIfAborted();
    const generationChanged = next.generation !== generation;
    const updated = await callWorker<{ readonly revision: number; readonly frameCount: number }>(
      "update",
      { update: next.update, baseUrl: targetBase },
      signal,
    );
    workerRevision = updated.revision;
    workerFrameCount = updated.frameCount;
    generation = next.generation;
    base = targetBase;
    applyPresentation(next.presentation, generationChanged);
    installationConfirmed = false;
    await confirmInstallation(signal);
  }

  async function refreshRenditions(): Promise<void> {
    if (!initialized || disposed) return;
    try {
      const response = await fetch(`${base}renditions.json?window=${encodeURIComponent(coverage.key)}`);
      if (!response.ok) return;
      const next = await response.json() as {
        readonly sourceRenditions?: Readonly<Record<string, NleStudioProgrammeSourceRendition>>;
      };
      options = {
        ...options,
        sourceRenditions: next.sourceRenditions ?? options.sourceRenditions,
      };
    } catch { /* ignore transient rendition refresh failures */ }
  }

  async function presentLatest(): Promise<void> {
    if (disposed || !initialized || active) return;
    if (pendingUpdate) {
      const next = pendingUpdate;
      pendingUpdate = undefined;
      const controller = new AbortController();
      active = { controller };
      try {
        await confirmInstallation(controller.signal);
        await install(next.generation, next.base, next.frame, controller.signal);
        report({ kind: "programme-installed", generation, revision: workerRevision });
      } catch (error) {
        if (!controller.signal.aborted && !disposed) {
          const message = error instanceof Error ? error.message : String(error);
          report({ kind: "programme-install-error", generation, target: next.generation, message });
        }
      } finally {
        active = undefined;
      }
    }
    const request = pending;
    pending = undefined;
    if (!request) {
      if (pendingUpdate) void presentLatest();
      return;
    }

    const clampedFrame = Math.max(0, Math.min(request.frame, coverage.frameCount - 1));
    const seg = request.transforms !== undefined || request.nodeOverrides !== undefined || options.draft
      ? null : segmentAt(clampedFrame);
    const canSegmentFallbackDuringRecovery = seg !== null && seg.status === "clean" && Boolean(seg.url || seg.location?.kind === "client-opfs") && supportsSegmentDecode;

    if (workerDeviceState === "recovering" && !canSegmentFallbackDuringRecovery) {
      if (request.kind === "programme-seek" && !request.internal) deferredRequest = request;
      return;
    }

    const controller = new AbortController();
    active = { controller, request };
    try {
      await confirmInstallation(controller.signal);
      const frame = Math.max(0, Math.min(request.frame, coverage.frameCount - 1));
      lastWasPlaying = request.kind === "programme-play";
      let presentedBySegment = false;
      if (seg && seg.status === "clean" && (seg.url || seg.location?.kind === "client-opfs") && supportsSegmentDecode) {
        try {
          const url = resolveSegmentUrl(seg);
          presentedBySegment = await callWorker<boolean>(
            "presentSegmentFrame",
            { signature: seg.signature, url, localFrame: frame - seg.startFrame },
            controller.signal,
          );
          if (presentedBySegment && lastWasPlaying) prefetchUpcomingSegment(frame, seg);
        } catch (error) {
          const err = error as { code?: string } | null;
          if (err?.code === "GPU_DEVICE_LOST") throw error;
          presentedBySegment = false;
        }
      }
      let didPresent = presentedBySegment;
      if (!presentedBySegment) {
        if (lastWasPlaying && seg) prefetchUpcomingSegment(frame, seg);
        if (frame < coverage.start || frame >= coverage.end) {
          await install(generation, base, frame, controller.signal);
        }
        const localFrame = frame - coverage.start;
        let nodeOverrides: PictureNodeOverride[] | undefined;
        if (request.transforms !== undefined || request.nodeOverrides !== undefined) {
          const resolved = overridesFor(request.transforms, request.nodeOverrides);
          if (resolved !== undefined) nodeOverrides = resolved;
          else {
            report({
              kind: "programme-override-error",
              generation,
              sequence: request.sequence,
              message: "Picture placement changed during preview.",
            });
          }
        }
        const expectedDensity = segmentMap?.tier === undefined ? 1 : nleStudioPreviewTierScale[segmentMap.tier];
        const liveCaptureMode = request.policyMode === "render-locked" || request.policyMode === "realtime"
          ? request.policyMode
          : undefined;
        const captureTicket = liveCaptureMode !== undefined
          && seg !== null
          && seg.status !== "clean"
          && seg.captureTicket !== undefined
          && nodeOverrides === undefined
          && !options.draft
          && Math.abs(options.density - expectedDensity) < 1e-3
          ? seg.captureTicket
          : undefined;
        const callOpts = presentOptions({
          ...(request.policyMode === undefined ? {} : { policyMode: request.policyMode }),
          ...(nodeOverrides === undefined ? {} : { nodeOverrides }),
          ...(captureTicket === undefined || liveCaptureMode === undefined
            ? {}
            : { captureTicket, captureMode: liveCaptureMode, captureGlobalFrame: frame }),
        });
        const renderStart = performance.now();
        const presentResult = await callWorker<{ readonly presented?: boolean } | undefined>(
          request.kind === "programme-play" ? "playFrame" : "seekFrame",
          { frame: localFrame, options: callOpts },
          controller.signal,
        );
        didPresent = presentResult?.presented !== false;
        const renderMs = performance.now() - renderStart;
        if (
          lastWasPlaying
          && seg
          && seg.status === "light"
          && !reportedSlowSegments.has(seg.signature)
          && (!didPresent || renderMs > (1000 / Math.max(1, fps)) * 0.7)
        ) {
          reportedSlowSegments.add(seg.signature);
          report({ kind: "programme-slow-frame", generation, frame, durationMs: Math.round(renderMs) });
        }
      }
      if (didPresent) lastPresentedFrame = frame;
      if (request.kind === "programme-seek" && !controller.signal.aborted && !request.internal) {
        report({
          kind: "programme-presented",
          generation,
          sequence: request.sequence,
          frame,
          frameCount: coverage.frameCount,
          ...(request.transport === undefined ? {} : { transport: request.transport }),
          ...(reportedSamples ? {} : { samples }),
          editable: frame < coverage.start || frame >= coverage.end || options.draft ? []
            : [...bindings.values()].map(entry => [entry.item, entry.sample] as const),
        });
        reportedSamples = true;
        if (!pending) {
          if (presentedBySegment && seg) {
            prefetchUpcomingSegment(frame, seg);
          } else {
            const nextLocal = frame + 1 - coverage.start;
            if (nextLocal >= 0 && nextLocal < workerFrameCount) {
              void callWorker("warmFrame", { frame: nextLocal, options: presentOptions() }).catch(() => undefined);
            }
          }
        }
      }
      if (request.kind === "programme-play" && didPresent && !controller.signal.aborted) {
        report({
          kind: "programme-presented",
          generation,
          sequence: request.sequence,
          frame,
          frameCount: coverage.frameCount,
          ...(request.transport === undefined ? {} : { transport: request.transport }),
        });
      }
      if (
        request.kind === "programme-play"
        && !presentedBySegment
        && coverage.end < coverage.frameCount
        && frame >= coverage.end - Math.ceil(options.lookAhead)
        && prefetched !== coverage.end
      ) {
        prefetched = coverage.end;
        prefetchController = new AbortController();
        const target = prefetched;
        const activeClientId = getActiveStudioRenderClientId();
        const prefetchQuery = new URLSearchParams({
          frame: String(target),
          ...(activeClientId === undefined ? {} : { clientId: activeClientId }),
        });
        void fetch(`${base}prepare-window?${prefetchQuery}`, { signal: prefetchController.signal })
          .then((response) => {
            if (!response.ok && prefetched === target) prefetched = undefined;
          })
          .catch(() => {
            if (prefetched === target) prefetched = undefined;
          });
      }
    } catch (error) {
      const err = error as { code?: string; message?: string } | null;
      if (err?.code === "GPU_DEVICE_LOST" && workerDeviceState === "recovering") {
        if (request.kind === "programme-seek" && !request.internal) deferredRequest = request;
      } else if (!controller.signal.aborted && request.internal && (request.transforms !== undefined || request.nodeOverrides !== undefined)) {
        pendingOverride = undefined;
        report({ kind: "programme-override-error", generation, sequence: request.sequence, message: String(err?.message ?? error) });
        pending ??= { kind: "programme-seek", generation, frame: request.frame, sequence, internal: true };
      } else if (!controller.signal.aborted && !request.internal) {
        report({
          kind: "programme-error",
          generation,
          sequence: request.sequence,
          ...(request.transport === undefined ? {} : { transport: request.transport }),
          message: String(err?.message ?? error),
        });
      }
    } finally {
      active = undefined;
      if (!disposed) {
        if (pending || pendingUpdate) void presentLatest();
        else scheduleOverride();
      }
    }
  }

  const host: ProgrammeWorkerHost = {
    get isConnected() {
      return !disposed && input.container.isConnected && canvas.isConnected;
    },
    send(request: ParentToProgrammeMessage) {
      if (disposed) return;
      if (initFailure !== undefined) {
        if (request.kind === "programme-seek" && request.generation === generation) {
          report({ kind: "programme-error", generation, sequence: request.sequence, message: initFailure });
        }
        return;
      }
      if (request.kind === "programme-update") {
        pendingOverride = undefined;
        pendingUpdate = request;
        pending = undefined;
        if (active) active.controller.abort();
        void presentLatest();
        return;
      }
      if (request.kind === "programme-density" && request.generation === generation && typeof request.density === "number" && request.density > 0) {
        if (options.density === request.density) return;
        options = { ...options, density: request.density };
        if (!lastWasPlaying && lastPresentedFrame !== undefined && !pending && !active) {
          pending = { kind: "programme-seek", generation, frame: lastPresentedFrame, sequence, internal: true };
          void presentLatest();
        }
        return;
      }
      if (request.kind === "programme-renditions" && request.generation === generation) {
        void refreshRenditions();
        return;
      }
      if (request.kind === "programme-segments" && request.generation === generation) {
        segmentMap = request.segments ?? null;
        return;
      }
      if (request.kind === "programme-recover" && request.generation === generation) {
        void callWorker("recoverDevice", {}).catch(() => undefined);
        return;
      }
      if (request.generation !== generation) return;
      if (request.kind === "programme-override") {
        if (request.sequence === sequence && !pendingUpdate
          && (!options.draft || (request.transforms === undefined && request.nodeOverrides !== undefined))) {
          pendingOverride = request;
          scheduleOverride();
        }
        return;
      }
      if (
        (request.kind !== "programme-seek" && request.kind !== "programme-play")
        || !Number.isSafeInteger(request.sequence)
        || request.sequence <= sequence
        || !Number.isSafeInteger(request.frame)
      ) {
        return;
      }
      pendingOverride = undefined;
      sequence = request.sequence;
      pending = request;
      if (
        active
        && (request.kind !== "programme-play"
          || active.request?.kind !== "programme-play"
          || active.request.transport !== request.transport)
      ) {
        active.controller.abort();
      }
      void presentLatest();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      initController.abort();
      active?.controller.abort();
      prefetchController?.abort();
      if (overrideRaf !== undefined) {
        cancelAnimationFrame(overrideRaf);
        overrideRaf = undefined;
      }
      const abortErr = new DOMException("Programme Worker disposed.", "AbortError");
      for (const entry of pendingRpc.values()) entry.reject(abortErr);
      pendingRpc.clear();
      decoderBudget.dispose();
      terminatePictureWorkerGracefully(worker, nextRpcId++);
      canvas.remove();
    },
  };

  void (async () => {
    try {
      const initialUrl = new URL(input.stateUrl, window.location.href);
      const activeClientId = getActiveStudioRenderClientId();
      if (activeClientId !== undefined) initialUrl.searchParams.set("clientId", activeClientId);
      const response = await fetch(initialUrl.href, { cache: "no-store", signal: initController.signal });
      if (!response.ok) {
        const issue = await response.json().catch(() => undefined) as { error?: string } | undefined;
        throw new Error(issue?.error ?? `Failed to load preview state (${response.status}).`);
      }
      const payload = await response.json() as NleStudioProgrammeStateResponse;
      if (disposed) return;
      generation = payload.generation;
      applyPresentation(payload.presentation, true);
      const initBudget = decoderBudget.currentBudget();
      const initResult = await callWorker<{
        readonly frameCount: number;
        readonly revision: number;
        readonly supportsSegmentDecode: boolean;
      }>(
        "init",
        {
          state: payload.state,
          baseUrl: base,
          mode: "interactive",
          canvas: offscreen,
          maxActiveDecoders: initBudget,
        },
        initController.signal,
        [offscreen],
      );
      if (disposed) return;
      workerFrameCount = initResult.frameCount;
      workerRevision = initResult.revision;
      supportsSegmentDecode = Boolean(initResult.supportsSegmentDecode);
      initialized = true;
      decoderBudget.markInitialized(initBudget);
      input.onReady(host);
    } catch (error) {
      if (disposed) return;
      initFailure = error instanceof Error ? error.message : String(error);
      initialized = true;
      input.onReady(host);
    }
  })();

  return host;
}
