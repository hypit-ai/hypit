import type {
  PictureProgramUpdate,
  PictureNodeOverride,
  PictureWorkerDeviceStateEvent,
  PictureWorkerDiagnosticsSnapshot,
  PictureWorkerPresentOptions,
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
import { toOpfsUrl } from "@hypit/picture-program";
import { getBrowserId } from "../api.js";
import type { GpuLeaseCoordinator } from "../gpu-lease-coordinator.js";
import { createPictureWorkerRpcClient } from "../picture-worker-rpc.js";
import {
  fetchPictureRuntimeConfig,
  recordStudioRenderDiagnostic,
  recordVerifiedWorkerGpuInfo,
  registerPreviewDiagnosticsProvider,
} from "../shared/render-diagnostics.js";

type FrameRequest = Extract<ParentToProgrammeMessage, { readonly kind: "programme-seek" | "programme-play" }> & {
  readonly reportPresented?: boolean;
};
type OverrideRequest = Extract<ParentToProgrammeMessage, { readonly kind: "programme-override" }>;
type UpdateRequest = Extract<ParentToProgrammeMessage, { readonly kind: "programme-update" }>;

type ActiveOp =
  | {
      readonly kind: "update";
      phase: "fetch" | "commit";
      readonly target: UpdateRequest;
      readonly controller: AbortController;
    }
  | {
      readonly kind: "frame";
      phase: "run" | "commit";
      readonly request: FrameRequest;
      readonly controller: AbortController;
    };

const SLOW_FRAME_MS = 250;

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
  readonly gpuLease: GpuLeaseCoordinator;
  readonly onMessage: (message: ProgrammeToParentMessage) => void;
  readonly onReady: (host: ProgrammeWorkerHost) => void;
}): ProgrammeWorkerHost {
  const { gpuLease } = input;
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-label", input.title);
  canvas.tabIndex = -1;
  canvas.className = "studio-programme-preview-canvas";
  input.container.replaceChildren(canvas);

  const offscreen = canvas.transferControlToOffscreen();

  let disposed = false;
  let initialized = false;
  let initFailure: string | undefined;
  const initController = new AbortController();

  let generation = input.initialGeneration;
  let base = new URL("./", new URL(input.stateUrl, window.location.href)).href;
  let workerFrameCount = 0;
  let workerRevision = 0;
  let supportsSegmentDecode = false;
  let workerDeviceState: "idle" | "ready" | "recovering" | "failed" = "idle";
  const currentDeviceState = (): "idle" | "ready" | "recovering" | "failed" => workerDeviceState;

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
  let segmentMapVersion = 0;
  const reportedSlowSegments = new Set<string>();
  const brokenSegments = new Set<string>();
  /** A frame that misses its time by this much is dropped for a newer one, but never two in a row. */
  let abandonTimer: number | undefined;
  let abandonDue = false;
  let abandonedLast = false;

  let pending: FrameRequest | undefined;
  let active: ActiveOp | undefined;
  let desiredUpdate: UpdateRequest | undefined;
  let deferredSeek: FrameRequest | undefined;
  let deviceFailureMessage: string | undefined;
  let hibernated = false;
  let sequence = 0;
  let reportedSamples = false;
  let prefetched: number | undefined;
  let lastPrefetchedSegmentKey: string | undefined;
  let prefetchController: AbortController | undefined;
  let lastPresentedFrame: number | undefined;
  let lastPresentedSegmentSignature: string | undefined;
  let lastWasPlaying = false;
  let pendingOverride: OverrideRequest | undefined;
  let overrideRaf: number | undefined;
  let lastAbortRetrySequence = -1;

  function isAbortLikeError(error: unknown): boolean {
    if (error === null || typeof error !== "object") return false;
    return (error as { readonly name?: unknown }).name === "AbortError";
  }

  function isPaused(): boolean {
    return hibernated || workerDeviceState === "recovering";
  }

  function fatalReason(): string | undefined {
    if (initFailure !== undefined) return initFailure;
    if (workerDeviceState === "failed") {
      return deviceFailureMessage ?? "Preview interrupted; click Reload preview.";
    }
    return undefined;
  }

  function abortActiveIfInterruptible(): void {
    if (active === undefined || active.phase === "commit") return;
    active.controller.abort();
  }

  function deferUserSeek(request: FrameRequest | undefined): void {
    if (request !== undefined && request.kind === "programme-seek" && !request.internal) {
      deferredSeek = request;
    }
  }

  const report = (message: ProgrammeToParentMessage): void => {
    if (disposed) return;
    input.onMessage(message);
  };

  const rpc = createPictureWorkerRpcClient({
    workerUrl: input.workerUrl,
    label: "Programme Worker",
    onDeviceState(detail) {
      handleDeviceState(detail);
    },
    onError(err) {
      recordStudioRenderDiagnostic("preview-worker-error", err);
      if (!disposed) {
        handleDeviceState({
          state: "failed",
          epoch: 0,
          failureKind: "unknown",
          reason: err.message,
          message: err.message,
        });
      }
    },
  });

  const unregisterDiagnostics = registerPreviewDiagnosticsProvider(async () => {
    if (disposed || rpc.isDisposed()) return null;
    try {
      return await rpc.call<PictureWorkerDiagnosticsSnapshot | null>("getDiagnostics", {});
    } catch {
      return null;
    }
  });

  function callWorker<T>(
    kind: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    transfer?: Transferable[],
  ): Promise<T> {
    return rpc.call<T>(kind, payload, { signal, transfer });
  }

  function applyPresentation(presentation: NleStudioProgrammePresentation, generationChanged: boolean): void {
    fps = presentation.fps ?? fps;
    canvas.style.background = presentation.background;
    if (generationChanged) {
      segmentMap = null;
      lastPresentedSegmentSignature = undefined;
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
      recordStudioRenderDiagnostic("preview-device-recovering", detail.reason ?? detail.message, {
        epoch: detail.epoch,
      });
      if (active?.kind === "frame") deferUserSeek(active.request);
      deferUserSeek(pending);
      pending = undefined;
      abortActiveIfInterruptible();
      report({
        kind: "programme-device-state",
        generation,
        state: "recovering",
        silent: detail.silent ?? true,
        gpuBusy: detail.gpuBusy ?? true,
        ...(detail.reason === undefined ? {} : { reason: detail.reason }),
        ...(detail.message === undefined ? {} : { message: detail.message }),
      });
      return;
    }
    if (detail.state === "ready") {
      deviceFailureMessage = undefined;
      recordVerifiedWorkerGpuInfo({
        ...(detail.gpuBackend === undefined ? {} : { backend: detail.gpuBackend }),
        ...(detail.gpuBackendReason === undefined ? {} : { backendReason: detail.gpuBackendReason }),
        ...(detail.gpuVendor === undefined ? {} : { vendor: detail.gpuVendor }),
        ...(detail.gpuArchitecture === undefined ? {} : { architecture: detail.gpuArchitecture }),
        ...(detail.gpuRenderer === undefined ? {} : { renderer: detail.gpuRenderer }),
        ...(typeof detail.hardwareGpu === "boolean" ? { hardwareAccelerated: detail.hardwareGpu } : {}),
        ...(typeof detail.isFallbackAdapter === "boolean" ? { isFallbackAdapter: detail.isFallbackAdapter } : {}),
      });
      recordStudioRenderDiagnostic("preview-device-ready", detail.gpuRenderer, {
        epoch: detail.epoch,
        ...(detail.gpuBackend === undefined ? {} : { backend: detail.gpuBackend }),
        ...(detail.gpuBackendReason === undefined ? {} : { backendReason: detail.gpuBackendReason }),
        ...(typeof detail.hardwareGpu === "boolean" ? { hardwareGpu: detail.hardwareGpu } : {}),
        ...(typeof detail.isFallbackAdapter === "boolean" ? { isFallbackAdapter: detail.isFallbackAdapter } : {}),
      });
      report({
        kind: "programme-device-state",
        generation,
        state: "ready",
        gpuBusy: false,
        ...(detail.gpuBackend === undefined ? {} : { gpuBackend: detail.gpuBackend }),
        ...(detail.gpuBackendReason === undefined ? {} : { gpuBackendReason: detail.gpuBackendReason }),
        ...(typeof detail.hardwareGpu === "boolean" ? { hardwareGpu: detail.hardwareGpu } : {}),
        ...(detail.gpuVendor === undefined ? {} : { gpuVendor: detail.gpuVendor }),
        ...(detail.gpuArchitecture === undefined ? {} : { gpuArchitecture: detail.gpuArchitecture }),
        ...(detail.gpuRenderer === undefined ? {} : { gpuRenderer: detail.gpuRenderer }),
        ...(typeof detail.isFallbackAdapter === "boolean" ? { isFallbackAdapter: detail.isFallbackAdapter } : {}),
      });
      if (
        desiredUpdate === undefined
        && pending === undefined
        && deferredSeek !== undefined
        && deferredSeek.generation === generation
      ) {
        pending = deferredSeek;
        deferredSeek = undefined;
      }
      void drain();
      return;
    }
    if (detail.state === "failed") {
      recordStudioRenderDiagnostic("preview-device-failed", detail.reason ?? detail.message, {
        epoch: detail.epoch,
        ...(detail.failureKind === undefined ? {} : { failureKind: detail.failureKind }),
      });
      const message = detail.message ?? "Preview interrupted; click Reload preview.";
      deviceFailureMessage = message;
      if (active?.kind === "frame") deferUserSeek(active.request);
      deferUserSeek(pending);
      pending = undefined;
      abortActiveIfInterruptible();
      report({
        kind: "programme-device-state",
        generation,
        state: "failed",
        silent: false,
        gpuBusy: true,
        ...(detail.failureKind === undefined ? {} : { failureKind: detail.failureKind }),
        ...(detail.reason === undefined ? {} : { reason: detail.reason }),
        message,
      });
      void drain();
    }
  }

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
          const explicitOpacity = entry.opacity !== undefined && Number.isFinite(entry.opacity)
            ? Math.max(0, Math.min(1, entry.opacity))
            : undefined;
          const mergeOpacityIntoPose = explicitOpacity !== undefined && binding.opacityNode === binding.position;
          const poseOpacity = entry.culled
            ? 0
            : mergeOpacityIntoPose
              ? explicitOpacity
              : binding.positionKind === "spatial"
                ? 1
                : undefined;
          if (binding.positionKind === "spatial") {
            changes.push({
              node: binding.position,
              kind: "spatial",
              transform: poseMatrix,
              ...(poseOpacity === undefined ? {} : { opacity: poseOpacity }),
            });
          } else {
            changes.push({
              node: binding.position,
              kind: "remap",
              matrix: poseMatrix,
              ...(poseOpacity === undefined ? {} : { opacity: poseOpacity }),
            });
          }
          if (explicitOpacity !== undefined && !mergeOpacityIntoPose) {
            const op = entry.culled ? 0 : explicitOpacity;
            if (binding.opacityKind === "box") {
              changes.push({ node: binding.opacityNode, kind: "box", opacity: op });
            } else if (binding.opacityKind === "spatial") {
              changes.push({ node: binding.opacityNode, kind: "spatial", opacity: op });
            } else {
              changes.push({ node: binding.opacityNode, kind: "remap", opacity: op });
            }
          }
        } else if (entry.opacity !== undefined && Number.isFinite(entry.opacity)) {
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

  /** Where the player reads a finished segment, or undefined when this browser cannot play it. */
  function playableSegmentUrl(seg: NleStudioRenderSegmentEntry | null | undefined): string | undefined {
    const location = seg?.location;
    if (!supportsSegmentDecode || seg?.status !== "clean" || location === undefined || brokenSegments.has(seg.signature)) return undefined;
    if (location.kind === "client-opfs") {
      return location.browserIds.includes(getBrowserId()) ? toOpfsUrl(location.opfsKey) : undefined;
    }
    return new URL(`../../${location.url.replace(/^api\//u, "")}`, base).href;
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
  }): PictureWorkerPresentOptions {
    return {
      density: options.density,
      draft: options.draft,
      lookAhead: options.lookAhead,
      sourceRenditions: options.sourceRenditions,
      ...(extra?.policyMode === undefined ? {} : { policyMode: extra.policyMode }),
      ...(extra?.nodeOverrides === undefined ? {} : { nodeOverrides: extra.nodeOverrides }),
    };
  }

  function prefetchUpcomingSegment(frame: number, currentSeg: NleStudioRenderSegmentEntry): void {
    if (!segmentMap?.segments) return;
    if (currentSeg.endFrameExclusive - frame > Math.ceil(fps * 1.5)) return;
    const next = segmentMap.segments[currentSeg.index + 1];
    const url = playableSegmentUrl(next);
    if (next && url !== undefined) {
      const key = `${next.signature}\u0000${url}`;
      if (lastPrefetchedSegmentKey === key) return;
      lastPrefetchedSegmentKey = key;
      void callWorker("prefetchSegment", { signature: next.signature, url }).catch(() => {
        if (lastPrefetchedSegmentKey === key) lastPrefetchedSegmentKey = undefined;
      });
    } else if (next) {
      const nextFrame = next.startFrame;
      if (nextFrame >= coverage.start && nextFrame < coverage.end && nextFrame < workerFrameCount) {
        const key = `warm:${next.signature}:${nextFrame}`;
        if (lastPrefetchedSegmentKey === key) return;
        lastPrefetchedSegmentKey = key;
        void callWorker("warmFrame", { frame: nextFrame, options: presentOptions() }).catch(() => undefined);
      }
    }
  }

  function scheduleOverride(): void {
    if (disposed || !pendingOverride || active || pending || desiredUpdate || overrideRaf !== undefined) return;
    overrideRaf = requestAnimationFrame(() => {
      overrideRaf = undefined;
      if (disposed || active || pending || desiredUpdate) return;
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
      void drain();
    });
  }

  async function install(
    targetBase: string,
    frame: number,
    signal: AbortSignal,
    hooks: {
      readonly onBeforeCommit: () => void;
      readonly onAfterCommit: () => void;
    },
  ): Promise<void> {
    // Phase 1 (abortable): fetch stateless update payload keyed by client baseline `(base, window)`.
    const activeClientId = gpuLease.getActiveBridgeClientId();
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
    hooks.onBeforeCommit();

    // Phase 2 (atomic, non-abortable except via dispose()): mutate Worker state and
    // commit main-thread mirror + programme-installed report in one indivisible step.
    const generationChanged = next.generation !== generation;
    try {
      const updated = await callWorker<{ readonly revision: number; readonly frameCount: number }>(
        "update",
        { update: next.update, baseUrl: targetBase },
      );
      if (disposed) return;
      workerRevision = updated.revision;
      workerFrameCount = updated.frameCount;
      generation = next.generation;
      base = targetBase;
      pendingOverride = undefined;
      applyPresentation(next.presentation, generationChanged);
      if (generationChanged) {
        if (pending !== undefined && pending.generation !== generation) pending = undefined;
        if (deferredSeek !== undefined && deferredSeek.generation !== generation) deferredSeek = undefined;
        report({ kind: "programme-installed", generation, revision: workerRevision });
      }
    } finally {
      hooks.onAfterCommit();
    }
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

  const unregisterHibernator = gpuLease.registerForegroundPreviewHibernator({
    async setHibernated(nextHibernated: boolean, reason?: string): Promise<void> {
      if (disposed) return;
      if (nextHibernated) {
        const wasHibernated = hibernated;
        hibernated = true;
        if (overrideRaf !== undefined) {
          cancelAnimationFrame(overrideRaf);
          overrideRaf = undefined;
        }
        pendingOverride = undefined;
        if (active?.kind === "frame") deferUserSeek(active.request);
        deferUserSeek(pending);
        pending = undefined;
        abortActiveIfInterruptible();
        if (initialized) {
          const timeoutController = new AbortController();
          const timer = window.setTimeout(() => timeoutController.abort(), 900);
          try {
            await callWorker("hibernate", {}, timeoutController.signal);
          } catch {
            // Best-effort hibernation if worker is recovering or uninitialized.
          } finally {
            window.clearTimeout(timer);
          }
        }
        if (!wasHibernated) {
          recordStudioRenderDiagnostic("preview-hibernated", reason);
        }
        return;
      }
      if (!hibernated) return;
      hibernated = false;
      recordStudioRenderDiagnostic("preview-resumed");
      if (!initialized) return;
      if (desiredUpdate === undefined && pending === undefined && fatalReason() === undefined) {
        const restore = deferredSeek?.generation === generation
          ? deferredSeek
          : (lastPresentedFrame !== undefined
              ? {
                  kind: "programme-seek" as const,
                  generation,
                  frame: lastPresentedFrame,
                  sequence,
                  internal: true,
                }
              : undefined);
        deferredSeek = undefined;
        if (restore !== undefined) pending = restore;
      }
      void drain();
    },
  });

  function abandonSlowFrame(): void {
    if (!abandonDue || abandonedLast || pending?.kind !== "programme-play"
      || active?.kind !== "frame" || active.request.kind !== "programme-play") return;
    abandonedLast = true;
    abortActiveIfInterruptible();
  }

  async function drain(): Promise<void> {
    if (disposed || !initialized) return;

    // 1. Single fatal-error settlement choke point (covers initFailure and device "failed" identically).
    const fatal = fatalReason();
    if (fatal !== undefined) {
      if (
        desiredUpdate !== undefined
        && !(active?.kind === "update" && active.phase === "commit" && active.target.generation === desiredUpdate.generation)
      ) {
        const failed = desiredUpdate;
        desiredUpdate = undefined;
        // When the worker already reported a fatal GPU device state (`deviceFailureMessage`),
        // keep the UI on the manual-recovery device banner instead of emitting `programme-install-error`
        // (which triggers an automatic remount loop).
        if (deviceFailureMessage === undefined) {
          report({ kind: "programme-install-error", generation, target: failed.generation, message: fatal });
        }
      }
      const failedSeek = pending !== undefined && !pending.internal
        ? pending
        : (deferredSeek !== undefined && !deferredSeek.internal ? deferredSeek : undefined);
      pending = undefined;
      deferredSeek = undefined;
      if (failedSeek !== undefined) {
        report({
          kind: "programme-error",
          generation: failedSeek.generation,
          sequence: failedSeek.sequence,
          ...(failedSeek.transport === undefined ? {} : { transport: failedSeek.transport }),
          message: fatal,
        });
      }
      return;
    }

    if (active !== undefined) return;

    // 2. Single paused gate (hibernation OR GPU recovering): keep desiredUpdate intact so it
    //    resumes automatically when unhibernated or when the GPU device reports ready.
    if (isPaused()) {
      deferUserSeek(pending);
      pending = undefined;
      return;
    }

    // 3. Reconcile desiredUpdate before any frame presentation.
    if (desiredUpdate !== undefined) {
      const next = desiredUpdate;
      if (next.generation === generation) {
        desiredUpdate = undefined;
      } else {
        const controller = new AbortController();
        const op: ActiveOp = { kind: "update", phase: "fetch", target: next, controller };
        active = op;
        try {
          await install(next.base, next.frame, controller.signal, {
            onBeforeCommit: () => {
              if (
                disposed
                || isPaused()
                || fatalReason() !== undefined
                || desiredUpdate?.generation !== next.generation
              ) {
                throw new DOMException("Preview update superseded or paused before commit.", "AbortError");
              }
              op.phase = "commit";
            },
            onAfterCommit: () => {},
          });
          if (desiredUpdate?.generation === next.generation) {
            desiredUpdate = undefined;
          }
        } catch (error) {
          const superseded = desiredUpdate?.generation !== next.generation;
          if (!disposed && !superseded && !isPaused()) {
            desiredUpdate = undefined;
            const message = error instanceof Error ? error.message : String(error);
            report({ kind: "programme-install-error", generation, target: next.generation, message });
          }
        } finally {
          active = undefined;
          if (!disposed) void drain();
        }
        return;
      }
    }

    // 4. Present the latest pending frame once generation is aligned.
    const request = pending;
    pending = undefined;
    if (!request) {
      scheduleOverride();
      return;
    }

    const clampedFrame = Math.max(0, Math.min(request.frame, coverage.frameCount - 1));
    const seg = request.transforms !== undefined || request.nodeOverrides !== undefined || options.draft
      ? null : segmentAt(clampedFrame);

    const controller = new AbortController();
    const frameOp: ActiveOp = { kind: "frame", phase: "run", request, controller };
    active = frameOp;
    const releaseBackgroundPause = gpuLease.acquireBackgroundPrerenderPause();
    if (request.kind === "programme-play") {
      abandonTimer = window.setTimeout(() => { abandonDue = true; abandonSlowFrame(); }, SLOW_FRAME_MS);
    }
    try {
      const frame = Math.max(0, Math.min(request.frame, coverage.frameCount - 1));
      lastWasPlaying = request.kind === "programme-play";
      let presentedBySegment = false;
      const segmentUrl = playableSegmentUrl(seg);
      if (seg && segmentUrl !== undefined) {
        const segVersionAtStart = segmentMapVersion;
        try {
          presentedBySegment = await callWorker<boolean>(
            "presentSegmentFrame",
            { signature: seg.signature, url: segmentUrl, localFrame: frame - seg.startFrame },
            controller.signal,
          );
          if (presentedBySegment && segmentMapVersion !== segVersionAtStart) {
            const latestSeg = segmentAt(frame);
            const stillValid = latestSeg !== null
              && latestSeg.status === "clean"
              && latestSeg.signature === seg.signature;
            if (!stillValid) presentedBySegment = false;
          }
          if (presentedBySegment && lastWasPlaying) prefetchUpcomingSegment(frame, seg);
        } catch (error) {
          const err = error as { code?: string } | null;
          if (err?.code === "GPU_DEVICE_LOST" || controller.signal.aborted || isAbortLikeError(error)) throw error;
          brokenSegments.add(seg.signature);
          recordStudioRenderDiagnostic("preview-segment-broken", error, { frame });
          report({ kind: "programme-segment-broken", generation, signature: seg.signature });
        }
      }
      let didPresent = presentedBySegment;
      if (!presentedBySegment) {
        if (lastWasPlaying && seg) prefetchUpcomingSegment(frame, seg);
        let installedWindowDuringSeek = false;
        if (frame < coverage.start || frame >= coverage.end) {
          await install(base, frame, controller.signal, {
            onBeforeCommit: () => {
              if (disposed || isPaused() || fatalReason() !== undefined || desiredUpdate !== undefined || controller.signal.aborted) {
                throw new DOMException("Window slide superseded or paused before commit.", "AbortError");
              }
              frameOp.phase = "commit";
            },
            onAfterCommit: () => {
              frameOp.phase = "run";
            },
          });
          installedWindowDuringSeek = true;
          controller.signal.throwIfAborted();
        }
        let nodeOverrides: PictureNodeOverride[] | undefined;
        if (
          !installedWindowDuringSeek
          && request.generation === generation
          && (request.transforms !== undefined || request.nodeOverrides !== undefined)
        ) {
          const resolved = overridesFor(request.transforms, request.nodeOverrides);
          if (resolved !== undefined && resolved.length > 0) nodeOverrides = resolved;
        }
        const callOpts = presentOptions({
          ...(request.policyMode === undefined ? {} : { policyMode: request.policyMode }),
          ...(nodeOverrides === undefined ? {} : { nodeOverrides }),
        });
        const renderStart = performance.now();
        const presentResult = await callWorker<{ readonly presented?: boolean } | undefined>(
          request.kind === "programme-play" ? "playFrame" : "seekFrame",
          { frame, options: callOpts },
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
      if (didPresent) {
        abandonedLast = false;
        lastPresentedFrame = frame;
        lastPresentedSegmentSignature = presentedBySegment ? seg?.signature : undefined;
      }
      if (request.kind === "programme-seek" && !controller.signal.aborted && (!request.internal || request.reportPresented === true)) {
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
            const nextFrame = frame + 1;
            if (nextFrame >= coverage.start && nextFrame < coverage.end && nextFrame < workerFrameCount) {
              void callWorker("warmFrame", { frame: nextFrame, options: presentOptions() }).catch(() => undefined);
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
        && coverage.end < coverage.frameCount
        && frame >= coverage.end - Math.ceil(options.lookAhead)
        && prefetched !== coverage.end
      ) {
        prefetched = coverage.end;
        prefetchController = new AbortController();
        const target = prefetched;
        const activeClientId = gpuLease.getActiveBridgeClientId();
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
      const stateNow = currentDeviceState();
      if (err?.code === "GPU_DEVICE_LOST" && (stateNow === "recovering" || stateNow === "failed")) {
        if (stateNow === "recovering") deferUserSeek(request);
      } else if (
        controller.signal.aborted
        || isAbortLikeError(error)
        || disposed
        || isPaused()
        || fatalReason() !== undefined
        || request.generation !== generation
      ) {
        // Normal preemption, cancellation, hibernation, or stale revision control flow:
        // never surface as a fatal preview error overlay. If a worker-internal AbortError
        // interrupted an active user seek with no newer request pending, retry once cleanly.
        if (
          !disposed
          && !isPaused()
          && fatalReason() === undefined
          && !controller.signal.aborted
          && request.kind === "programme-seek"
          && !request.internal
          && request.generation === generation
          && request.sequence === sequence
          && pending === undefined
          && desiredUpdate === undefined
          && lastAbortRetrySequence !== request.sequence
        ) {
          lastAbortRetrySequence = request.sequence;
          pending = {
            kind: "programme-seek",
            generation,
            frame: request.frame,
            sequence,
            ...(request.transport === undefined ? {} : { transport: request.transport }),
            internal: true,
            reportPresented: true,
          };
        }
      } else if (request.internal && (request.transforms !== undefined || request.nodeOverrides !== undefined)) {
        pendingOverride = undefined;
        report({ kind: "programme-override-error", generation, sequence: request.sequence, message: String(err?.message ?? error) });
        pending ??= { kind: "programme-seek", generation, frame: request.frame, sequence, internal: true };
      } else if (!request.internal) {
        recordStudioRenderDiagnostic("preview-frame-error", error, {
          frame: request.frame,
          kind: request.kind,
        });
        report({
          kind: "programme-error",
          generation,
          sequence: request.sequence,
          ...(request.transport === undefined ? {} : { transport: request.transport }),
          message: String(err?.message ?? error),
        });
      }
    } finally {
      releaseBackgroundPause();
      window.clearTimeout(abandonTimer);
      abandonDue = false;
      active = undefined;
      if (!disposed) {
        if (pending || desiredUpdate || fatalReason() !== undefined) void drain();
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
      if (request.kind === "programme-update") {
        // Idempotent desired-target declaration: no-op when already aligned with no
        // competing target, or when re-declaring the exact in-flight target.
        if (desiredUpdate === undefined && request.generation === generation) return;
        if (
          desiredUpdate !== undefined
          && desiredUpdate.generation === request.generation
          && desiredUpdate.base === request.base
        ) {
          return;
        }
        pendingOverride = undefined;
        desiredUpdate = request;
        pending = undefined;
        abortActiveIfInterruptible();
        void drain();
        return;
      }
      if (request.kind === "programme-density" && request.generation === generation && typeof request.density === "number" && request.density > 0) {
        if (options.density === request.density) return;
        options = { ...options, density: request.density };
        if (!lastWasPlaying && lastPresentedFrame !== undefined && !pending && !active && !desiredUpdate) {
          pending = { kind: "programme-seek", generation, frame: lastPresentedFrame, sequence, internal: true };
          void drain();
        }
        return;
      }
      if (request.kind === "programme-renditions" && request.generation === generation) {
        void refreshRenditions();
        return;
      }
      if (request.kind === "programme-segments" && request.generation === generation) {
        segmentMap = request.segments ?? null;
        // A segment that is being rendered again is no longer the broken one.
        for (const { signature, status } of segmentMap?.segments ?? []) if (status !== "clean") brokenSegments.delete(signature);
        segmentMapVersion += 1;
        if (lastPresentedSegmentSignature !== undefined && !lastWasPlaying && lastPresentedFrame !== undefined && !pending && !active && !desiredUpdate) {
          const currentSeg = segmentAt(lastPresentedFrame);
          const stillValid = currentSeg !== null
            && currentSeg.status === "clean"
            && currentSeg.signature === lastPresentedSegmentSignature;
          if (!stillValid) {
            lastPresentedSegmentSignature = undefined;
            pending = { kind: "programme-seek", generation, frame: lastPresentedFrame, sequence, internal: true };
            void drain();
          }
        }
        return;
      }
      if (request.generation !== generation) return;
      if (request.kind === "programme-override") {
        if (request.sequence === sequence && !desiredUpdate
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
        active !== undefined
        && (request.kind !== "programme-play"
          || active.kind !== "frame"
          || active.request.kind !== "programme-play"
          || active.request.transport !== request.transport)
      ) {
        abortActiveIfInterruptible();
      }
      abandonSlowFrame();
      void drain();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unregisterDiagnostics();
      unregisterHibernator();
      initController.abort();
      active?.controller.abort();
      prefetchController?.abort();
      window.clearTimeout(abandonTimer);
      if (overrideRaf !== undefined) {
        cancelAnimationFrame(overrideRaf);
        overrideRaf = undefined;
      }
      rpc.dispose("Programme Worker disposed.");
      canvas.remove();
    },
  };

  void (async () => {
    try {
      const initialUrl = new URL(input.stateUrl, window.location.href);
      const activeClientId = gpuLease.getActiveBridgeClientId();
      if (activeClientId !== undefined) initialUrl.searchParams.set("clientId", activeClientId);
      const configUrl = new URL("./runtime-config.json", new URL(input.workerUrl, window.location.href)).href;
      const [response, runtimeConfig] = await Promise.all([
        fetch(initialUrl.href, { cache: "no-store", signal: initController.signal }),
        fetchPictureRuntimeConfig(configUrl, initController.signal),
      ]);
      if (!response.ok) {
        const issue = await response.json().catch(() => undefined) as { error?: string } | undefined;
        throw new Error(issue?.error ?? `Failed to load preview state (${response.status}).`);
      }
      const payload = await response.json() as NleStudioProgrammeStateResponse;
      if (disposed) return;
      generation = payload.generation;
      applyPresentation(payload.presentation, true);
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
          ...(runtimeConfig.preferredBackend === undefined ? {} : { preferredBackend: runtimeConfig.preferredBackend }),
          ...(runtimeConfig.hostGpuDriverInfo === undefined ? {} : { hostGpuDriverInfo: runtimeConfig.hostGpuDriverInfo }),
        },
        initController.signal,
        [offscreen],
      );
      if (disposed) return;
      workerFrameCount = initResult.frameCount;
      workerRevision = initResult.revision;
      supportsSegmentDecode = Boolean(initResult.supportsSegmentDecode);
      initialized = true;
      input.onReady(host);
      void drain();
    } catch (error) {
      if (disposed) return;
      initFailure = error instanceof Error ? error.message : String(error);
      initialized = true;
      input.onReady(host);
      if (pending === undefined && deferredSeek === undefined && desiredUpdate === undefined && deviceFailureMessage === undefined) {
        report({ kind: "programme-install-error", generation, target: generation, message: initFailure });
      }
      void drain();
    }
  })();

  return host;
}
