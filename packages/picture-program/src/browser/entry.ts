import { isOpfsUrl } from "./opfs-cache.js";
import {
  exactTemporalRational,
  rationalToNumber,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  PICTURE_MOTION_BLUR_SAMPLES,
  resolveShaderBypassInputId,
  type PictureUniformValue,
} from "../gpu-compositor.js";
import { evalUniformBindings } from "./animation-eval.js";
import type { CompositorBackendPreference, HostGpuDriverInfo } from "../backend-policy.js";
import type { PictureProgramState, PictureProgramUpdate, PictureProgramVideoSourceState } from "../program.js";
import {
  collectFrameTemporalFootprint,
  type FrameTemporalFootprint,
  type SampleClock,
  type VideoTemporalQuery,
} from "../temporal-footprint.js";
import type { PictureFrameSpan } from "../types.js";
import type {
  PictureWorkerDeviceStateEvent,
  PictureWorkerDiagnosticEvent,
  PictureWorkerDiagnosticsSnapshot,
  PictureWorkerExportRequest,
  PictureWorkerPresentOptions,
  PictureWorkerRpcMessage,
  PictureWorkerRpcRequest,
  PictureWorkerStillExportRequest,
} from "../worker-protocol.js";
import {
  createDeviceLostError,
  createPictureCompositor,
  type CompositorHostDeps,
  type CompositorPolicy,
  type LutTableEntry,
  type PictureCompositor,
  type RenderFrameResult,
  type RuntimeVisualEntry,
} from "./compositor/index.js";
import { createDisplaySurface, type DisplaySurfaceMode } from "./display-surface.js";
import { createImageAndFontCatalog } from "./image-font-catalog.js";
import { clearPlanarYuvBufferPool } from "./png16-decoder.js";
import { createTimeMapEvaluator } from "./time-map-eval.js";
import { createBrowserVisualExporter } from "./visual-exporter.js";
import { createWebCodecsVideoPool, type WebCodecsDecodeMode, type WebCodecsVideoPool } from "./webcodecs-video-pool.js";
import {
  createWorkerCanvasLeafRegistry,
  formatComponentError,
  type VisualDocEntry,
  type WorkerVisualRuntime,
} from "./worker-canvas-budget.js";
import {
  createWorkerVideoPlanner,
  releaseVideoBatch,
  type AcquiredVideoSample,
  type WorkerVideoEntry,
} from "./worker-video-planner.js";

/** Pure Dedicated Web Worker Stage 3 Picture Runtime (zero DOM globals). */

type FrameSpanPair = { readonly start: number; readonly end: number };

function createPictureRuntime(input: {
  readonly initialState: PictureProgramState;
  readonly baseUrl: string;
  readonly mode?: DisplaySurfaceMode;
  readonly canvas?: OffscreenCanvas;
  readonly preferredBackend?: CompositorBackendPreference;
  readonly hostGpuDriverInfo?: HostGpuDriverInfo | null;
  readonly onDeviceState?: (event: PictureWorkerDeviceStateEvent) => void;
}) {
  let state: PictureProgramState = input.initialState;
  let baseUrl = input.baseUrl;
  let entries = state.document.entries;
  let setups = state.document.setups;
  let timeMaps = state.document.timeMaps;
  const sampleClock = (): SampleClock => ({ frameRate: state.frameRate });
  const grainFrameAt = (progFrame: number): number => Number(BigInt(Math.round(progFrame)) & 0xffffffffn);
  let sourcePlans = state.sources;
  const failures: unknown[] = [];
  let rgbTransfers = state.document.transfers;
  let lutTables: LutTableEntry[] = structuredClone(state.document.lutTables) as LutTableEntry[];

  const timeEval = createTimeMapEvaluator({
    getFrameRate: () => state.frameRate,
    getTimeMaps: () => timeMaps,
  });

  const seconds = (value: ExactTemporalValue): number =>
    rationalToNumber(exactTemporalRational(value));

  const spansById = (id: string | undefined | null): FrameSpanPair[] =>
    ((id && state.document.spans[id]) || []).map(span => ({ start: span.startFrame, end: span.endFrameExclusive }));

  function resolveRuntimeUrl(rawUrl: string): string {
    if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:") || isOpfsUrl(rawUrl)) return rawUrl;
    const base = baseUrl || (typeof self !== "undefined" && typeof self.location?.href === "string" ? self.location.href : "");
    return base ? new URL(rawUrl, base).href : rawUrl;
  }

  type IndexedSpanItem<T> = { readonly start: number; readonly end: number; readonly order: number; readonly value: T };
  type IntervalNode<T> = {
    readonly center: number;
    readonly start: readonly IndexedSpanItem<T>[];
    readonly end: readonly IndexedSpanItem<T>[];
    readonly left: IntervalNode<T> | null;
    readonly right: IntervalNode<T> | null;
  };

  function indexFrameWork<T extends { readonly spans: readonly FrameSpanPair[] }>(values: readonly T[]): (frame: number) => T[] {
    const build = (items: readonly IndexedSpanItem<T>[]): IntervalNode<T> | null => {
      if (!items.length) return null;
      const centers = items.map(item => item.start + (item.end - item.start) / 2).sort((a, b) => a - b);
      const center = centers[Math.floor(centers.length / 2)]!;
      const left: IndexedSpanItem<T>[] = [];
      const right: IndexedSpanItem<T>[] = [];
      const overlaps: IndexedSpanItem<T>[] = [];
      for (const item of items) {
        if (item.end <= center) left.push(item);
        else if (item.start > center) right.push(item);
        else overlaps.push(item);
      }
      return {
        center,
        start: [...overlaps].sort((a, b) => a.start - b.start),
        end: [...overlaps].sort((a, b) => b.end - a.end),
        left: build(left),
        right: build(right),
      };
    };
    const root = build(values.flatMap((value, order) => value.spans.map(span => ({ ...span, order, value }))));
    return (frame: number): T[] => {
      const found = new Map<number, T>();
      const visit = (node: IntervalNode<T> | null): void => {
        if (!node) return;
        if (frame < node.center) {
          for (const item of node.start) {
            if (item.start > frame) break;
            found.set(item.order, item.value);
          }
          visit(node.left);
        } else {
          for (const item of node.end) {
            if (item.end <= frame) break;
            found.set(item.order, item.value);
          }
          visit(node.right);
        }
      };
      visit(root);
      return [...found].sort((a, b) => a[0] - b[0]).map(entry => entry[1]);
    };
  }

  const canvasLeaves = createWorkerCanvasLeafRegistry({
    getState: () => state,
    getSetups: () => setups,
    getCompositor: () => getCurrentCompositor(),
    resolveRuntimeUrl,
    sampleClock,
    timeEval,
    recordFailure: (error) => { failures.push(error); },
  });
  const rendersById = canvasLeaves.rendersById;

  function createVideo(plan: PictureProgramVideoSourceState): WorkerVideoEntry {
    return {
      ...plan,
      currentFrameSubframeVarying: false,
      resolvedSlots: null,
    };
  }

  let videos: WorkerVideoEntry[] = sourcePlans.map(createVideo);
  let videosById = new Map<string, WorkerVideoEntry>(videos.map(entry => [entry.id, entry]));

  function computeMotionBlurSamplesCap(options?: PictureWorkerPresentOptions): number | undefined {
    const density = gpuDevice.getEffectiveDensity(options?.density ?? 1);
    const isDraftCap = Boolean(
      options?.nodeOverrides?.length
      || options?.draft
      || (options?.policyMode === "realtime" && density < 1),
    );
    return isDraftCap ? PICTURE_MOTION_BLUR_SAMPLES.draft : undefined;
  }

  const EMPTY_FOOTPRINT: FrameTemporalFootprint = {
    videosBySource: new Map(),
    activeImageIds: new Set(),
    activeCanvasIds: new Set(),
    dagUseCounts: new Map(),
  };

  function collectFrameFootprint(
    frame: number,
    options?: PictureWorkerPresentOptions,
  ): FrameTemporalFootprint {
    const comp = state.document?.compositor;
    if (!comp || !comp.nodes || !comp.root) return EMPTY_FOOTPRINT;
    const cap = computeMotionBlurSamplesCap(options);
    const liveComp = getCurrentCompositor();
    const policy: CompositorPolicy | null = options?.nodeOverrides?.length
      ? { nodeOverrides: options.nodeOverrides }
      : null;
    const shaderUniformOverrides = options?.nodeOverrides?.length
      ? new Map(
          options.nodeOverrides
            .filter((ov): ov is Extract<typeof ov, { readonly kind: "shader" }> => ov.kind === "shader" && ov.uniforms !== undefined)
            .map(ov => [ov.node, ov.uniforms!] as const),
        )
      : null;
    const density = gpuDevice.getEffectiveDensity(options?.density ?? 1);
    return collectFrameTemporalFootprint({
      compositor: comp,
      spans: state.document.spans,
      ...(comp.workingSpace?.colorSpace === undefined
        ? {}
        : { workingSpace: comp.workingSpace.colorSpace }),
      frame,
      frameCount: state.frameCount,
      clock: sampleClock(),
      ...(cap === undefined ? {} : { motionBlurSamplesCap: cap }),
      resolveShaderBypass: (nodeId, shaderNode, sInst) => {
        if (
          shaderNode.feedback !== undefined
          || shaderNode.bypassWhen === undefined
          || shaderNode.bypassWhen.length === 0
          || shaderNode.evaluate !== undefined
          || shaderNode.spatial === "render"
        ) {
          return null;
        }
        const bound = evalUniformBindings(timeEval, shaderNode, sInst);
        const ovUniforms = shaderUniformOverrides?.get(nodeId);
        const uniforms: Readonly<Record<string, PictureUniformValue>> | undefined = (bound !== null || ovUniforms !== undefined)
          ? { ...(shaderNode.uniforms ?? {}), ...(bound ?? {}), ...(ovUniforms ?? {}) }
          : shaderNode.uniforms;
        return resolveShaderBypassInputId(shaderNode, uniforms);
      },
      ...(liveComp
        ? {
            getFeedbackPrerollStart: (nodeId, targetPf, prerollFrames, clipOriginPf) =>
              liveComp.getFeedbackPrerollStart(nodeId, targetPf, prerollFrames, clipOriginPf, policy, density),
            getCanvasLeafPrerollStart: (nodeId, targetPf, prerollFrames, clipOriginPf) =>
              liveComp.getCanvasLeafPrerollStart(nodeId, targetPf, prerollFrames, clipOriginPf, policy, density),
          }
        : {}),
    });
  }

  const catalog = createImageAndFontCatalog({
    getDocument: () => state.document,
    getFrameCount: () => state.frameCount,
    resolveRuntimeUrl,
    spansById,
    inFrame: (frameSpans, frame) => inFrame(frameSpans, frame),
    waitForFrame,
  });
  let captureSequentialMode = false;

  const videoPlanner = createWorkerVideoPlanner({
    getState: () => state,
    getVideos: () => videos,
    getVideosById: () => videosById,
    getCompositor: () => getCurrentCompositor(),
    getVideoPool: () => videoPool,
    timeEval,
    resolveRuntimeUrl,
    collectFrameFootprint,
  });

  const inFrame = (frameSpans: readonly FrameSpanPair[], frame: number): boolean =>
    frameSpans.some(span => frame >= span.start && frame < span.end);

  function assertFrame(frame: number): void {
    if (!Number.isSafeInteger(frame) || frame < 0 || frame >= state.frameCount) throw new Error("Frame is outside Programme.");
  }

  function readTime(value: ExactTemporalValue): ExactTemporalValue {
    Object.freeze(value.timeBase);
    return Object.freeze(value);
  }

  function waitForFrame<T>(value: Promise<T> | T, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!signal) {
        Promise.resolve(value).then(resolve, reject);
        return;
      }
      const cleanup = (): void => signal.removeEventListener("abort", abort);
      const abort = (): void => {
        cleanup();
        reject(signal.reason);
      };
      Promise.resolve(value).then(
        result => { cleanup(); resolve(result); },
        error => { cleanup(); reject(error); },
      );
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  }

  function checkVisual(): void {
    if (failures.length) throw failures[0];
  }

  function checkActiveEntries(activeEntries: readonly WorkerVisualRuntime[]): void {
    for (const entry of activeEntries) {
      if (entry.state === "failed") throw entry.error;
    }
  }

  type RenderEntrySpan = { readonly entry: VisualDocEntry; readonly spans: FrameSpanPair[] };
  let entriesById = new Map<string, VisualDocEntry>(entries.map(entry => [entry.id, entry]));
  let renderEntries: RenderEntrySpan[] = entries.map(entry => ({ entry, spans: spansById(entry.id) }));
  let renderAt = indexFrameWork(renderEntries);

  function activeRenders(frame: number, extraCanvasIds?: ReadonlySet<string>): WorkerVisualRuntime[] {
    const active: WorkerVisualRuntime[] = [];
    const frameEntries = renderAt(frame);
    const activeCanvasIds = new Set<string>();
    const neededEntries: VisualDocEntry[] = [];
    for (const { entry } of frameEntries) {
      activeCanvasIds.add(entry.id);
      neededEntries.push(entry);
    }
    if (extraCanvasIds) {
      for (const id of extraCanvasIds) {
        if (activeCanvasIds.has(id)) continue;
        const entry = entriesById.get(id);
        if (!entry) continue;
        activeCanvasIds.add(id);
        neededEntries.push(entry);
      }
    }
    canvasLeaves.setLastActiveCanvasIds(activeCanvasIds);
    for (const entry of neededEntries) {
      if (!rendersById.has(entry.id)) rendersById.set(entry.id, canvasLeaves.prepareRender(entry));
      const render = rendersById.get(entry.id);
      if (render) {
        active.push(render);
        render.lastUsedFrame = frame;
      }
    }
    canvasLeaves.recordWebGlPeak();
    canvasLeaves.evictWebGlBudget(activeCanvasIds, 0);
    canvasLeaves.evictOtherCanvasBudget(activeCanvasIds);
    return active;
  }

  const decodeImages = catalog.decodeImages;

  function warmDecoder(
    frame: number,
    options?: PictureWorkerPresentOptions,
    includeCurrent = false,
  ): void {
    videoPool.cancelPrefetches();
    const horizon = Math.max(options?.lookAhead || 0, 60);
    catalog.warmUpcomingImages(frame, Math.max(horizon, 90));
    videoPlanner.warmVideoDecoders(frame, horizon, options, includeCurrent);
  }

  function disposeCanvasLeaves(): void {
    canvasLeaves.disposeAll();
  }

  type InteractiveFrameHold = {
    readonly frame: number;
    readonly comp: PictureCompositor;
    readonly values: readonly AcquiredVideoSample[];
  };

  let interactiveFrame: InteractiveFrameHold | undefined;
  function releaseInteractiveFrame(): void {
    const held = interactiveFrame;
    interactiveFrame = undefined;
    releaseVideoBatch(held);
  }

  const compositorHostDeps: CompositorHostDeps = {
    getState: () => state,
    getRgbTransfers: () => rgbTransfers,
    getLutTables: () => lutTables,
    getVideosById: () => videosById,
    getRendersById: () => rendersById as Map<string, RuntimeVisualEntry>,
    getImageBitmap: catalog.getImageBitmap,
    getFontCatalogKey: catalog.getFontCatalogKey,
    waitForFrame,
    grainFrameAt,
    timeEval,
    readTime,
    seconds,
    formatComponentError,
  };

  const MAX_DIAGNOSTIC_EVENTS = 50;
  const diagnosticEvents: PictureWorkerDiagnosticEvent[] = [];

  function sanitizeDiagnosticDetail(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    const text = raw instanceof Error ? (raw.message || raw.name) : String(raw);
    const cleaned = text
      .replace(/(?:https?|blob|data|file|hypit-opfs):\/\/\S+/giu, "<url>")
      .replace(/[A-Za-z]:\\[^\s)'"]+|\/(?:Users|home|var|tmp|opt|mnt)\/[^\s)'"]+/gu, "<path>")
      .trim()
      .slice(0, 240);
    return cleaned.length > 0 ? cleaned : undefined;
  }

  function pushDiagnostic(
    kind: PictureWorkerDiagnosticEvent["kind"],
    detail?: unknown,
    data?: Readonly<Record<string, string | number | boolean>>,
  ): void {
    const cleanDetail = sanitizeDiagnosticDetail(detail);
    diagnosticEvents.push({
      at: new Date().toISOString(),
      kind,
      ...(cleanDetail === undefined ? {} : { detail: cleanDetail }),
      ...(data === undefined ? {} : { data }),
    });
    if (diagnosticEvents.length > MAX_DIAGNOSTIC_EVENTS) {
      diagnosticEvents.splice(0, diagnosticEvents.length - MAX_DIAGNOSTIC_EVENTS);
    }
  }

  let videoPool!: WebCodecsVideoPool;
  let prefetchedCapture: {
    readonly frame: number;
    readonly controller: AbortController;
    readonly promise: Promise<{ readonly values: AcquiredVideoSample[] }>;
  } | null = null;

  const gpuDevice = createDisplaySurface({
    getCanvasSize: () => state.canvas,
    ...(input.canvas === undefined ? {} : { externalCanvas: input.canvas }),
    ...(input.mode === undefined ? {} : { initialMode: input.mode }),
    createCompositor: (canvas, epoch, onDeviceLost) =>
      createPictureCompositor(canvas, epoch, onDeviceLost, compositorHostDeps, {
        ...(input.preferredBackend === undefined ? {} : { preferredBackend: input.preferredBackend }),
        ...(input.hostGpuDriverInfo === undefined ? {} : { hostGpuDriverInfo: input.hostGpuDriverInfo }),
      }),
    createDeviceLostError: stage => createDeviceLostError(stage),
    onInvalidate: () => {
      clearCapturePrefetch();
      videoPool?.resetDecoders();
      releaseInteractiveFrame();
      disposeCanvasLeaves();
    },
  });

  const baseMaxActiveDecoders = input.mode === "headless" ? 4 : 6;

  gpuDevice.subscribe((event) => {
    const gpuInfo = event.state === "ready"
      ? gpuDevice.getCurrentCompositor()?.getGpuInfo()
      : undefined;
    if (event.state === "ready") {
      if (gpuInfo?.constrainedGpu === true) {
        videoPool?.setMaxActiveDecoders(Math.min(baseMaxActiveDecoders, 3));
      } else if (gpuInfo !== undefined) {
        videoPool?.setMaxActiveDecoders(baseMaxActiveDecoders);
      }
      pushDiagnostic("device-ready", gpuInfo?.renderer, {
        epoch: event.epoch,
        ...(gpuInfo === undefined ? {} : {
          backend: gpuInfo.backend,
          backendReason: gpuInfo.backendReason,
          hardwareAccelerated: gpuInfo.hardwareAccelerated,
          isFallbackAdapter: gpuInfo.isFallbackAdapter,
          vendor: gpuInfo.vendor,
          architecture: gpuInfo.architecture,
        }),
      });
    } else if (event.state === "recovering" || event.state === "failed") {
      pushDiagnostic(
        event.failureKind === "device-lost" ? "device-lost" : "device-failed",
        event.reason ?? event.message,
        {
          epoch: event.epoch,
          state: event.state,
          ...(event.failureKind === undefined ? {} : { failureKind: event.failureKind }),
        },
      );
    }
    if (input.onDeviceState) {
      input.onDeviceState({
        ...event,
        ...(gpuInfo === undefined ? {} : {
          gpuBackend: gpuInfo.backend,
          ...(gpuInfo.backendReason === undefined ? {} : { gpuBackendReason: gpuInfo.backendReason }),
          hardwareGpu: gpuInfo.hardwareAccelerated,
          gpuVendor: gpuInfo.vendor,
          gpuArchitecture: gpuInfo.architecture,
          gpuRenderer: gpuInfo.renderer,
          isFallbackAdapter: gpuInfo.isFallbackAdapter,
        }),
      });
    }
  });

  const getCurrentCompositor = (): PictureCompositor | undefined =>
    gpuDevice.getCurrentCompositor() as PictureCompositor | undefined;
  const getCompositor = (): PictureCompositor => gpuDevice.ensureCompositor() as PictureCompositor;
  const isSoftwareGpu = (): boolean => getCurrentCompositor()?.getGpuInfo().hardwareAccelerated === false;

  videoPool = createWebCodecsVideoPool({
    waitForFrame,
    presentExternalFrame: (source, density) => gpuDevice.presentExternalFrame(source, density),
    maxActiveDecoders: baseMaxActiveDecoders,
    preferSoftware: isSoftwareGpu,
    onDiagnostic: (event) => {
      pushDiagnostic(event.kind, event.detail, event.data);
    },
  });

  // Serialize frame presentation so aborted rapid-scrub requests never interleave
  // `applyVideoBatch` or `comp.renderFrame` on the shared command encoder.
  let presentSerial: Promise<void> = Promise.resolve();
  function runSerializedPresent<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      signal.throwIfAborted();
      return await task();
    };
    const next = presentSerial.then(run, run);
    presentSerial = next.then(() => undefined, () => undefined);
    return next;
  }

  async function prepare(selection?: readonly PictureFrameSpan[], signal?: AbortSignal): Promise<void> {
    const firstFrame = selection?.[0]?.startFrame ?? 0;
    const hasFrames = selection === undefined || selection.length > 0;
    const firstFootprint = hasFrames && firstFrame >= 0 && firstFrame < state.frameCount
      ? collectFrameFootprint(firstFrame, undefined)
      : EMPTY_FOOTPRINT;
    catalog.activateImages(selection);
    for (const id of firstFootprint.activeImageIds) {
      catalog.ensureImageStarted(id);
    }
    await catalog.waitStartedImages(signal);
    await catalog.ensureFontsReady(signal);
    if (hasFrames) {
      const active = activeRenders(firstFrame, firstFootprint.activeCanvasIds);
      await waitForFrame(Promise.all(active.filter(entry => !entry.ready).map(entry => entry.readyPromise)), signal);
      checkActiveEntries(active);
    }
    await getCurrentCompositor()?.precompileShaders?.();
    checkVisual();
  }

  type PreparedFrameAssets = {
    readonly values: AcquiredVideoSample[];
    readonly dagUseCounts: ReadonlyMap<string, number>;
    readonly release: () => void;
  };

  /**
   * Unified per-frame asset preparation shared by interactive presentation (`presentFrame`)
   * and offline capture/export (`prepareFrameForCapture`): fonts, temporal footprint, active
   * canvas readiness, concurrent image + video decoding (or capture prefetch hit + L2 promote),
   * and final visual error check.
   */
  async function prepareFrameAssets(params: {
    readonly frame: number;
    readonly signal: AbortSignal;
    readonly options: PictureWorkerPresentOptions | undefined;
    readonly footprint: FrameTemporalFootprint;
    readonly decodeMode: WebCodecsDecodeMode;
    readonly isInteractiveOverride: boolean;
    readonly useCapturePrefetch: boolean;
    readonly waitCanvasBeforeVideo: boolean;
    readonly warmPlaybackDecoder: boolean;
  }): Promise<PreparedFrameAssets> {
    const {
      frame,
      signal,
      options,
      footprint,
      decodeMode,
      isInteractiveOverride,
      useCapturePrefetch,
      waitCanvasBeforeVideo,
      warmPlaybackDecoder,
    } = params;
    const activeEntries = activeRenders(frame, footprint.activeCanvasIds);
    checkActiveEntries(activeEntries);
    const pendingCanvas = activeEntries.filter(entry => !entry.ready);
    if (waitCanvasBeforeVideo && pendingCanvas.length > 0) {
      await waitForFrame(Promise.all(pendingCanvas.map(entry => entry.readyPromise)), signal);
      signal.throwIfAborted();
      checkActiveEntries(activeEntries);
    }

    const prepared: AcquiredVideoSample[] = [];
    const releaseAll = (): void => releaseVideoBatch({ values: prepared });
    try {
      const imgWait = decodeImages(frame, signal, footprint.activeImageIds);
      let fromPrefetch = false;
      if (useCapturePrefetch && prefetchedCapture && prefetchedCapture.frame === frame) {
        const hit = prefetchedCapture;
        prefetchedCapture = null;
        fromPrefetch = true;
        const [imgRes, vidRes] = await Promise.allSettled([
          imgWait ? waitForFrame(imgWait, signal) : Promise.resolve(),
          waitForFrame(hit.promise, signal),
        ]);
        signal.throwIfAborted();
        if (vidRes.status === "fulfilled") {
          for (const value of vidRes.value.values) prepared.push(value);
        }
        if (imgRes.status === "rejected") throw imgRes.reason;
        if (vidRes.status === "rejected") throw vidRes.reason;
      } else {
        if (useCapturePrefetch && prefetchedCapture) clearCapturePrefetch();
        const tasks: Promise<unknown>[] = [];
        if (imgWait) tasks.push(useCapturePrefetch ? waitForFrame(imgWait, signal) : imgWait);
        const queriesBySource = footprint.videosBySource;
        const urlCounts = videoPlanner.countActiveVideoUrls(queriesBySource, options);
        for (const entry of videos) {
          const qList = queriesBySource.get(entry.id);
          if (!qList || qList.length === 0) {
            entry.currentFrameSubframeVarying = false;
            entry.resolvedSlots = null;
            continue;
          }
          const rendition = videoPlanner.effectiveVideoRendition(entry, options);
          const sharedUrlCount = rendition.url ? (urlCounts.get(rendition.url) ?? 1) : 1;
          tasks.push((async () => {
            const list = await videoPlanner.prepareVideoSourceForQueries(entry, qList, frame, decodeMode, options, signal, {
              allowL2Read: true,
              allowL2Bake: true,
              isInteractiveOverride,
              sharedUrlCount,
            });
            for (const value of list) prepared.push(value);
          })());
        }
        if (tasks.length > 0) {
          const results = await Promise.allSettled(tasks);
          signal.throwIfAborted();
          const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
          if (failed) throw failed.reason;
        }
      }

      if (fromPrefetch && prepared.length > 0) {
        videoPlanner.promoteBatchToL2(prepared);
      }
      videoPlanner.applyVideoBatch(prepared);
      if (!waitCanvasBeforeVideo && pendingCanvas.length > 0) {
        await waitForFrame(Promise.all(pendingCanvas.map(entry => entry.readyPromise)), signal);
        signal.throwIfAborted();
      }
      checkActiveEntries(activeEntries);
      if (warmPlaybackDecoder) warmDecoder(frame, options);
      if (catalog.isFontsDirty()) await catalog.ensureFontsReady(signal);
      signal.throwIfAborted();
      checkVisual();
      return { values: prepared, dagUseCounts: footprint.dagUseCounts, release: releaseAll };
    } catch (error) {
      releaseAll();
      throw error;
    }
  }

  async function presentFrame(
    frame: number,
    options: PictureWorkerPresentOptions | undefined,
    signal: AbortSignal,
    playing: boolean,
  ): Promise<RenderFrameResult> {
    assertFrame(frame);
    if (catalog.isFontsDirty()) await catalog.ensureFontsReady(signal);
    signal.throwIfAborted();
    const footprint = collectFrameFootprint(frame, options);
    const activeEntries = activeRenders(frame, footprint.activeCanvasIds);
    checkActiveEntries(activeEntries);
    if (playing && activeEntries.some(entry => !entry.ready)) {
      checkVisual();
      warmDecoder(frame, options);
      return { hit: "hold", provisional: true, presented: false };
    }
    const nodeOverrides = options?.nodeOverrides;
    const density = gpuDevice.getEffectiveDensity(options?.density ?? 1);
    const comp = (await gpuDevice.ensureReady(signal)) as PictureCompositor;
    const framePolicy: CompositorPolicy | null = nodeOverrides?.length
      ? { nodeOverrides, motionBlurSamplesCap: PICTURE_MOTION_BLUR_SAMPLES.draft, ...(playing ? { holdOnProvisional: true } : {}) }
      : options?.draft || (options?.policyMode === "realtime" && density < 1)
        ? { motionBlurSamplesCap: PICTURE_MOTION_BLUR_SAMPLES.draft, ...(playing ? { holdOnProvisional: true } : {}) }
        : playing ? { holdOnProvisional: true } : null;
    try {
      if (nodeOverrides?.length && interactiveFrame?.frame === frame && interactiveFrame.comp === comp) {
        signal.throwIfAborted();
        return await comp.renderFrame(frame, signal, density, framePolicy, true, null, footprint.dagUseCounts);
      }
      releaseInteractiveFrame();
      videoPool.cancelPrefetches();
      const assets = await prepareFrameAssets({
        frame,
        signal,
        options,
        footprint,
        decodeMode: playing ? "sequential" : "scrub",
        isInteractiveOverride: Boolean(nodeOverrides?.length),
        useCapturePrefetch: false,
        waitCanvasBeforeVideo: false,
        warmPlaybackDecoder: true,
      });
      try {
        const rendered = await comp.renderFrame(
          frame,
          signal,
          density,
          framePolicy,
          true,
          null,
          assets.dagUseCounts,
        );
        if (nodeOverrides?.length && !signal.aborted && comp === gpuDevice.getCurrentCompositor()) {
          interactiveFrame = { frame, comp, values: assets.values };
        }
        return rendered;
      } finally {
        if (interactiveFrame?.values !== assets.values) assets.release();
      }
    } catch (error) {
      releaseInteractiveFrame();
      if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST") {
        gpuDevice.markLost((error as Error).message || "present");
      } else if (!(error instanceof Error && error.name === "AbortError")) {
        const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
        pushDiagnostic(
          code === "FATAL_GPU_RENDER_ERROR" ? "gpu-error" : "render-error",
          error,
          { stage: playing ? "playFrame" : "seekFrame", frame },
        );
      }
      throw error;
    }
  }

  let installedRevision = 0;
  let activeCaptureCount = 0;

  function applyProgramUpdate(update: PictureProgramUpdate, nextBaseUrl?: string): number {
    if (update.baseRevision !== installedRevision || !Number.isSafeInteger(update.revision) || update.revision <= installedRevision) {
      throw new Error("Picture Program update base does not match installed revision " + installedRevision + ".");
    }
    if (activeCaptureCount > 0) throw new Error("Cannot update an executing Picture frame.");
    if (typeof nextBaseUrl === "string" && nextBaseUrl.length > 0) baseUrl = nextBaseUrl;
    releaseInteractiveFrame();
    clearCapturePrefetch();
    const nodeSpans: Record<string, readonly PictureFrameSpan[]> = { ...state.document.spans, ...update.spans.upsert };
    for (const id of update.spans.remove) delete nodeSpans[id];
    const transfers = state.document.transfers.slice(0, update.transfers.length) as Record<string, unknown>[];
    for (const change of update.transfers.changes) {
      if (!Number.isSafeInteger(change.index) || change.index < 0 || change.index >= update.transfers.length) {
        throw new Error("Invalid RGB transfer index.");
      }
      const value: Record<string, unknown> = { ...(transfers[change.index] ?? {}), ...change.set };
      for (const key of change.remove) delete value[key as string];
      transfers[change.index] = value;
    }
    if (transfers.length !== update.transfers.length || Array.from(transfers).some(value => !value)) {
      throw new Error("Missing RGB transfer.");
    }
    const typedTransfers = transfers as unknown as PictureProgramState["document"]["transfers"];
    const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
    const fontsChanged = update.document.fonts !== undefined && !same(state.document.fonts, update.document.fonts);
    const transfersChanged = update.transfers.changes.length > 0
      || update.transfers.length !== state.document.transfers.length;

    const canFastPathCompositor = (): boolean => {
      if (update.document.compositor === undefined) return true;
      for (const [id, leaf] of rendersById) {
        if (!leaf) continue;
        const oldNode = state.document.compositor.nodes[id];
        const nextNode = update.document.compositor.nodes[id];
        if (oldNode?.kind !== "canvas-leaf" || nextNode?.kind !== "canvas-leaf") return false;
        if (
          !same(oldNode.reference, nextNode.reference)
          || !same(oldNode.outset, nextNode.outset)
          || !same(oldNode.temporal, nextNode.temporal)
        ) {
          return false;
        }
      }
      return true;
    };

    if (
      Object.keys(update.state).length === 0
      && Object.keys(update.spans.upsert).length === 0
      && update.spans.remove.length === 0
      && Object.keys(update.document).every(key => key === "lutTables" || key === "compositor" || key === "segments" || key === "fonts")
      && !fontsChanged
      && canFastPathCompositor()
    ) {
      const prevCompNodes = state.document.compositor.nodes;
      state = { ...state, document: { ...state.document, ...update.document, spans: nodeSpans, transfers: typedTransfers } };
      rgbTransfers = state.document.transfers;
      if (update.document.lutTables !== undefined || transfersChanged) {
        gpuDevice.getCurrentCompositor()?.clearTables();
      }
      if (update.document.lutTables !== undefined) {
        lutTables = structuredClone(state.document.lutTables) as LutTableEntry[];
      }
      catalog.syncImageNodes();
      if (update.document.compositor !== undefined) {
        const comp = gpuDevice.getCurrentCompositor();
        for (const [id, leaf] of rendersById) {
          if (!leaf) continue;
          const prevNode = prevCompNodes[id];
          const nextNode = state.document.compositor.nodes[id];
          if (prevNode?.kind === "canvas-leaf" && nextNode?.kind === "canvas-leaf") {
            if (!same(prevNode.controls, nextNode.controls) || !same(prevNode.animatedParams, nextNode.animatedParams)) {
              leaf.controls = nextNode.controls;
              leaf.animatedParams = nextNode.animatedParams;
              comp?.invalidateLeaf(id);
            }
          }
        }
        comp?.pruneLive(
          new Set(Object.keys(state.document.compositor.nodes)),
          new Set(videos.map(entry => entry.id)),
        );
      }
      return update.revision;
    }

    const next: PictureProgramState = {
      ...state,
      ...update.state,
      document: { ...state.document, ...update.document, spans: nodeSpans, transfers: typedTransfers },
    };
    const liveCompIds = new Set(Object.keys(next.document.compositor.nodes));
    const oldEntries = new Map(entries.map(entry => [entry.id, entry]));
    const resetEntries = new Set<string>();
    for (const entry of next.document.entries) {
      const old = oldEntries.get(entry.id);
      const oldComp = state.document.compositor.nodes[entry.id];
      const nextComp = next.document.compositor.nodes[entry.id];
      const oldLeaf = oldComp?.kind === "canvas-leaf" ? oldComp : undefined;
      const nextLeaf = nextComp?.kind === "canvas-leaf" ? nextComp : undefined;
      if (
        fontsChanged || !old || !same(old.data, entry.data) || !same(old.resources, entry.resources)
        || !same(oldLeaf?.reference, nextLeaf?.reference) || !same(oldLeaf?.outset, nextLeaf?.outset)
        || setups[old.setup] !== next.document.setups[entry.setup]
        || (old.prepare === undefined ? undefined : setups[old.prepare]) !== (entry.prepare === undefined ? undefined : next.document.setups[entry.prepare])
        || !same(oldLeaf?.temporal, nextLeaf?.temporal)
        || (old.sourceTime === undefined) !== (entry.sourceTime === undefined)
        || (entry.sourceTime === undefined && !same(state.frameRate, next.frameRate))
      ) {
        resetEntries.add(entry.id);
      }
    }
    failures.length = 0;
    for (const [id, entry] of [...rendersById]) {
      if (!liveCompIds.has(id) || resetEntries.has(id)) {
        entry?.dispose();
        rendersById.delete(id);
      }
    }
    const canvasResized = state.canvas.width !== next.canvas.width || state.canvas.height !== next.canvas.height;
    const oldVideos = new Map(videos.map(entry => [entry.id, entry]));
    state = next;
    entries = state.document.entries;
    setups = state.document.setups;
    timeMaps = state.document.timeMaps;
    for (const entry of entries) {
      const runtime = rendersById.get(entry.id);
      if (runtime) {
        const compNode = state.document.compositor.nodes[entry.id];
        const leafMeta = compNode?.kind === "canvas-leaf" ? compNode : undefined;
        if (entry.sourceTime === undefined) delete runtime.sourceTime;
        if (leafMeta?.controls === undefined) delete runtime.controls;
        if (leafMeta?.animatedParams === undefined) delete runtime.animatedParams;
        Object.assign(
          runtime,
          entry,
          leafMeta?.controls === undefined ? {} : { controls: leafMeta.controls },
          leafMeta?.animatedParams === undefined ? {} : { animatedParams: leafMeta.animatedParams },
        );
      }
    }
    const liveSetups = new Set(setups);
    canvasLeaves.pruneSetupFactories(liveSetups);
    sourcePlans = state.sources;
    rgbTransfers = state.document.transfers;
    if (update.document.lutTables !== undefined || transfersChanged) {
      gpuDevice.getCurrentCompositor()?.clearTables();
    }
    if (update.document.lutTables !== undefined) {
      lutTables = structuredClone(state.document.lutTables) as LutTableEntry[];
    }
    const trackUrlFor = (rawUrl: string, streamIndex: number): string => {
      if (!rawUrl) return "";
      const resolved = resolveRuntimeUrl(rawUrl);
      return resolved && streamIndex > 0 ? `${resolved}#hypit-stream=${streamIndex}` : resolved;
    };
    const replacedUrls: string[] = [];
    videos = sourcePlans.map(plan => {
      const old = oldVideos.get(plan.id);
      if (old) {
        oldVideos.delete(plan.id);
        if (old.url !== plan.url || old.streamIndex !== plan.streamIndex) {
          videoPool.releaseStream(old.id);
          const oldTrackUrl = trackUrlFor(old.url, old.streamIndex);
          const nextTrackUrl = trackUrlFor(plan.url, plan.streamIndex);
          if (oldTrackUrl && oldTrackUrl !== nextTrackUrl) replacedUrls.push(oldTrackUrl);
        }
      }
      return createVideo(plan);
    });
    videosById = new Map(videos.map(entry => [entry.id, entry]));
    const liveVideoUrls = new Set(videos.map(entry => trackUrlFor(entry.url, entry.streamIndex)).filter(Boolean));
    for (const entry of oldVideos.values()) {
      videoPool.releaseStream(entry.id);
      const resolved = trackUrlFor(entry.url, entry.streamIndex);
      if (resolved && !liveVideoUrls.has(resolved)) {
        videoPool.releaseUrl(resolved);
        getCurrentCompositor()?.releaseCachedVideoFramesForUrl(resolved);
      }
    }
    for (const resolved of replacedUrls) {
      if (resolved && !liveVideoUrls.has(resolved)) {
        videoPool.releaseUrl(resolved);
        getCurrentCompositor()?.releaseCachedVideoFramesForUrl(resolved);
      }
    }
    if (liveVideoUrls.size === 0) {
      videoPool.clear();
      getCurrentCompositor()?.clearVideoFrameCache();
    }
    const didFontsChange = catalog.syncFonts() || fontsChanged;
    catalog.syncImageNodes();
    entriesById = new Map(entries.map(entry => [entry.id, entry]));
    renderEntries = entries.map(entry => ({ entry, spans: spansById(entry.id) }));
    renderAt = indexFrameWork(renderEntries);
    if (didFontsChange) gpuDevice.getCurrentCompositor()?.invalidateAllLeaves();
    else for (const id of resetEntries) gpuDevice.getCurrentCompositor()?.invalidateLeaf(id);
    gpuDevice.getCurrentCompositor()?.pruneLive(liveCompIds, new Set(videos.map(entry => entry.id)));
    if (canvasResized) gpuDevice.getCurrentCompositor()?.clearSurfacePool?.();
    return update.revision;
  }

  async function updateProgram(
    update: PictureProgramUpdate,
    nextBaseUrl?: string,
    signal?: AbortSignal,
  ): Promise<{ readonly revision: number }> {
    const run = async (): Promise<{ readonly revision: number }> => {
      const prevState = state;
      const prevBaseUrl = baseUrl;
      const prevRevision = installedRevision;
      const prevLutTables = lutTables;
      const nextRevision = applyProgramUpdate(update, nextBaseUrl);
      try {
        await (gpuDevice.getCurrentCompositor()?.precompileShaders?.() ?? Promise.resolve());
        installedRevision = nextRevision;
        return { revision: installedRevision };
      } catch (error) {
        state = prevState;
        baseUrl = prevBaseUrl;
        installedRevision = prevRevision;
        disposeCanvasLeaves();
        videoPool.resetDecoders();
        entries = state.document.entries;
        setups = state.document.setups;
        timeMaps = state.document.timeMaps;
        sourcePlans = state.sources;
        rgbTransfers = state.document.transfers;
        lutTables = prevLutTables;
        videos = sourcePlans.map(plan => createVideo(plan));
        videosById = new Map(videos.map(entry => [entry.id, entry]));
        catalog.syncFonts();
        catalog.syncImageNodes();
        entriesById = new Map(entries.map(entry => [entry.id, entry]));
        renderEntries = entries.map(entry => ({ entry, spans: spansById(entry.id) }));
        renderAt = indexFrameWork(renderEntries);
        gpuDevice.getCurrentCompositor()?.invalidateAllLeaves();
        gpuDevice.getCurrentCompositor()?.clearTables();
        gpuDevice.getCurrentCompositor()?.pruneLive(
          new Set(Object.keys(state.document.compositor.nodes)),
          new Set(videos.map(entry => entry.id)),
        );
        throw error;
      }
    };
    const effectiveSignal = signal ?? new AbortController().signal;
    return await runSerializedPresent(effectiveSignal, run);
  }

  function clearCapturePrefetch(): void {
    videoPool.cancelPrefetches();
    const pending = prefetchedCapture;
    prefetchedCapture = null;
    if (!pending) return;
    pending.controller.abort();
    void pending.promise.then(releaseVideoBatch, () => {});
  }

  function decodeVideosBatch(
    frame: number,
    signal: AbortSignal,
    allowL2Bake: boolean,
    precomputedQueriesBySource?: ReadonlyMap<string, readonly VideoTemporalQuery[]>,
  ): Promise<{ readonly values: AcquiredVideoSample[] }> {
    if (videos.length === 0) return Promise.resolve({ values: [] });
    const mode: WebCodecsDecodeMode = captureSequentialMode ? "sequential" : "scrub";
    const queriesBySource = precomputedQueriesBySource ?? collectFrameFootprint(frame, undefined).videosBySource;
    const urlCounts = videoPlanner.countActiveVideoUrls(queriesBySource, undefined);
    const activeSources: { readonly entry: WorkerVideoEntry; readonly queries: readonly VideoTemporalQuery[] }[] = [];
    for (const entry of videos) {
      const qList = queriesBySource.get(entry.id);
      if (qList && qList.length > 0) activeSources.push({ entry, queries: qList });
    }
    if (activeSources.length === 0) return Promise.resolve({ values: [] });
    return Promise.allSettled(activeSources.map(({ entry, queries }) => {
      const rendition = videoPlanner.effectiveVideoRendition(entry, undefined);
      const sharedUrlCount = rendition.url ? (urlCounts.get(rendition.url) ?? 1) : 1;
      return videoPlanner.prepareVideoSourceForQueries(entry, queries, frame, mode, undefined, signal, {
        allowL2Read: true,
        allowL2Bake,
        isInteractiveOverride: false,
        sharedUrlCount,
      });
    })).then(results => {
      const values: AcquiredVideoSample[] = [];
      let firstError: unknown = null;
      for (const res of results) {
        if (res.status === "fulfilled") {
          for (const item of res.value) values.push(item);
        } else if (firstError === null) {
          firstError = res.reason;
        }
      }
      if (firstError !== null) {
        releaseVideoBatch({ values });
        throw firstError;
      }
      return { values };
    });
  }

  function startCapturePrefetch(frame: number, signal: AbortSignal): void {
    if (videos.length === 0 || frame < 0 || frame >= state.frameCount) return;
    if (prefetchedCapture && prefetchedCapture.frame === frame) return;
    // Reverse clips use idle-encoder block-window L2 prefill in `prepareFrameForCapture`; skip
    // concurrent `allowL2Bake=false` prefetch so reverse frames never trigger single-frame resets.
    for (const entry of videos) {
      if (videoPlanner.isReverseVideoFrame(entry, frame)) return;
    }
    clearCapturePrefetch();
    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort(signal.reason);
    if (signal.aborted) { controller.abort(signal.reason); return; }
    signal.addEventListener("abort", onParentAbort, { once: true });
    // Prefetch runs concurrently with the current frame's GPU render: read-only L2 lookup is safe,
    // while L2 GPU baking is deferred until `prepareFrameForCapture` runs with the command encoder idle.
    const promise = decodeVideosBatch(frame, controller.signal, false).finally(() => {
      signal.removeEventListener("abort", onParentAbort);
    });
    promise.catch(() => {});
    prefetchedCapture = { frame, controller, promise };
  }

  async function prepareFrameForCapture(
    frame: number,
    signal: AbortSignal,
  ): Promise<{ readonly release: () => void; readonly dagUseCounts: ReadonlyMap<string, number> }> {
    signal.throwIfAborted();
    if (!gpuDevice.getCurrentCompositor()?.isAlive()) {
      const prevMode = gpuDevice.getMode();
      gpuDevice.setMode("headless");
      try {
        await gpuDevice.ensureReady(signal);
      } finally {
        gpuDevice.setMode(prevMode);
      }
      signal.throwIfAborted();
    }
    if (catalog.isFontsDirty()) await catalog.ensureFontsReady(signal);
    signal.throwIfAborted();
    const footprint = collectFrameFootprint(frame, undefined);
    const assets = await prepareFrameAssets({
      frame,
      signal,
      options: undefined,
      footprint,
      decodeMode: captureSequentialMode ? "sequential" : "scrub",
      isInteractiveOverride: false,
      useCapturePrefetch: true,
      waitCanvasBeforeVideo: true,
      warmPlaybackDecoder: false,
    });
    return { release: assets.release, dagUseCounts: assets.dagUseCounts };
  }

  async function renderCompositorFrameForCapture(
    frame: number,
    signal: AbortSignal,
    density: number,
    presentToScreen: boolean | undefined,
    packOutput: { readonly alpha: "opaque" | "straight"; readonly bitDepth: 8 | 16; readonly background?: string; readonly readbackSlot: 0 | 1 } | null = null,
    dagUseCounts?: ReadonlyMap<string, number>,
  ): Promise<void> {
    const prevMode = gpuDevice.getMode();
    gpuDevice.setMode("headless");
    try {
      const comp = (await gpuDevice.ensureReady(signal)) as PictureCompositor;
      try {
        await comp.renderFrame(frame, signal, density, null, presentToScreen, packOutput, dagUseCounts ?? null);
      } catch (error) {
        if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST") {
          // Never silently retry against a brand-new GPUDevice without re-baking prepared frame inputs
          // (which would miss L2 and emit silent black frames with exit code 0). Fail honestly instead.
          gpuDevice.markLost((error as Error).message || "capture-render");
        }
        throw error;
      }
    } finally {
      gpuDevice.setMode(prevMode);
    }
  }

  const visualExporter = createBrowserVisualExporter({
    async renderFrameToCanvas(frame, signal, nextPrefetchFrame) {
      const decodeStart = performance.now();
      const prepared = await prepareFrameForCapture(frame, signal);
      const decodeMs = performance.now() - decodeStart;
      if (nextPrefetchFrame !== undefined) startCapturePrefetch(nextPrefetchFrame, signal);
      try {
        const renderStart = performance.now();
        await renderCompositorFrameForCapture(frame, signal, 1, true, null, prepared.dagUseCounts);
        const renderMs = performance.now() - renderStart;
        const comp = gpuDevice.getCurrentCompositor();
        return {
          canvas: comp?.getOutputCanvas?.() ?? gpuDevice.getPresentationCanvas(),
          isReadback2d: comp?.isCpuReadbackOutput?.() === true,
          decodeMs,
          renderMs,
        };
      } finally {
        prepared.release();
      }
    },
    async renderFrameToPackSlot(frame, slot, alpha, bitDepth, background, signal, nextPrefetchFrame) {
      const decodeStart = performance.now();
      const prepared = await prepareFrameForCapture(frame, signal);
      const decodeMs = performance.now() - decodeStart;
      if (nextPrefetchFrame !== undefined) startCapturePrefetch(nextPrefetchFrame, signal);
      try {
        const renderStart = performance.now();
        await renderCompositorFrameForCapture(
          frame,
          signal,
          1,
          false,
          {
            alpha,
            bitDepth,
            ...(background !== undefined ? { background } : {}),
            readbackSlot: slot,
          },
          prepared.dagUseCounts,
        );
        const renderMs = performance.now() - renderStart;
        return { decodeMs, renderMs };
      } finally {
        prepared.release();
      }
    },
    readPackedSlot(slot, dst, signal) {
      return getCompositor().readPackedSlot(slot, dst, signal);
    },
    discardPackedSlot(slot) {
      try { gpuDevice.getCurrentCompositor()?.discardPackedSlot?.(slot); } catch {}
    },
    clearPrefetch() { clearCapturePrefetch(); },
    waitSubmittedWorkDone() {
      return gpuDevice.getCurrentCompositor()?.waitSubmittedWorkDone?.() ?? Promise.resolve();
    },
    isPaused() {
      return backgroundPaused;
    },
    waitIfPaused(signal) {
      return waitIfBackgroundPaused(signal);
    },
    preferSoftware: isSoftwareGpu,
    getStaticSignature(frame) {
      try { return getCompositor().staticSignatureAt(frame); } catch { return null; }
    },
    resetDecodeStats() { videoPool.resetStats(); },
    getDecodeStats() { return videoPool.getStats(); },
    resetRenderStats() {
      canvasLeaves.resetPeakWebGlCanvasContexts();
      try { gpuDevice.getCurrentCompositor()?.resetRenderStats?.(); } catch {}
    },
    getRenderStats() {
      const compositor = gpuDevice.getCurrentCompositor();
      const base = (() => {
        try { return compositor?.getRenderStats?.() ?? { leafRasterizations: 0 }; }
        catch { return { leafRasterizations: 0 }; }
      })();
      const activeFramebuffers = (() => {
        try { return compositor?.getGpuInfo?.().activeFramebuffers; }
        catch { return undefined; }
      })();
      const gpuLedgerPeakBytes = (() => {
        try { return compositor?.getLedgerStats?.().peakBytes; }
        catch { return undefined; }
      })();
      return {
        ...base,
        peakWebGlCanvasContexts: canvasLeaves.getPeakWebGlCanvasContexts(),
        ...(activeFramebuffers === undefined ? {} : { activeFramebuffers }),
        ...(gpuLedgerPeakBytes === undefined ? {} : { gpuLedgerPeakBytes }),
      };
    },
  });

  let captureRgbaScratch: Uint8Array | null = null;

  function finishActiveCaptureWork(): void {
    activeCaptureCount = Math.max(0, activeCaptureCount - 1);
    if (activeCaptureCount === 0 && pendingBackgroundHibernate) {
      pendingBackgroundHibernate = false;
      hibernateIdleResources();
      flushPendingHibernateWaiters();
    }
  }

  async function captureFrame(
    frame: number,
    transparent: boolean,
    format: "png" | "jpg",
    quality: number,
    signal: AbortSignal,
  ): Promise<ArrayBuffer> {
    assertFrame(frame);
    activeCaptureCount += 1;
    let release: (() => void) | undefined;
    try {
      const preparedCapture = await prepareFrameForCapture(frame, signal);
      release = preparedCapture.release;
      const alpha: "opaque" | "straight" = transparent ? "straight" : "opaque";
      const background = transparent ? undefined : state.canvas.background;
      await renderCompositorFrameForCapture(
        frame,
        signal,
        1,
        false,
        { alpha, bitDepth: 8, ...(background !== undefined ? { background } : {}), readbackSlot: 0 },
        preparedCapture.dagUseCounts,
      );
      const { width, height } = state.canvas;
      const needed = width * height * 4;
      if (captureRgbaScratch === null || captureRgbaScratch.byteLength !== needed) {
        captureRgbaScratch = new Uint8Array(needed);
      }
      await getCompositor().readPackedSlot(0, captureRgbaScratch, signal);
      await getCompositor().waitSubmittedWorkDone?.();
      signal.throwIfAborted();
      const blob = await visualExporter.encodeRgbaBufferToBlob(captureRgbaScratch, width, height, format, quality);
      signal.throwIfAborted();
      return await blob.arrayBuffer();
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST") {
        gpuDevice.markLost((error as Error).message || "captureFrame");
      }
      throw error;
    } finally {
      try { gpuDevice.getCurrentCompositor()?.discardPackedSlot?.(0); } catch {}
      release?.();
      finishActiveCaptureWork();
    }
  }

  async function exportVisualRange(request: PictureWorkerExportRequest, signal: AbortSignal) {
    activeCaptureCount += 1;
    captureSequentialMode = true;
    try {
      return await visualExporter.exportRange(request, signal);
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST") {
        gpuDevice.markLost((error as Error).message || "exportVisualRange");
      } else if (!(error instanceof Error && error.name === "AbortError")) {
        const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
        pushDiagnostic(
          code === "FATAL_GPU_RENDER_ERROR" ? "gpu-error" : "render-error",
          error,
          { stage: "exportVisualRange", sink: request.sink },
        );
      }
      throw error;
    } finally {
      clearCapturePrefetch();
      captureSequentialMode = false;
      finishActiveCaptureWork();
    }
  }

  async function exportStills(request: PictureWorkerStillExportRequest, signal: AbortSignal) {
    activeCaptureCount += 1;
    captureSequentialMode = true;
    try {
      return await visualExporter.exportStills(request, signal);
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST") {
        gpuDevice.markLost((error as Error).message || "exportStills");
      }
      throw error;
    } finally {
      clearCapturePrefetch();
      captureSequentialMode = false;
      finishActiveCaptureWork();
    }
  }

  function isSafeToHibernate(): boolean {
    return activeCaptureCount === 0 || backgroundPauseWaiters.size > 0;
  }

  /**
   * Release idle VideoDecoders, L1/L2 caches, offscreen surfaces, and leaf canvases while
   * keeping the warm `GPUDevice` and compiled WGSL pipeline cache intact so background workers
   * yield 100% hardware decoder slots & texture VRAM during sustained foreground editing.
   */
  function hibernateIdleResources(): void {
    releaseInteractiveFrame();
    clearCapturePrefetch();
    videoPool.resetDecoders();
    clearPlanarYuvBufferPool();
    disposeCanvasLeaves();
    gpuDevice.getCurrentCompositor()?.invalidateAllLeaves();
    gpuDevice.getCurrentCompositor()?.clearSurfacePool?.(true);
  }

  async function waitGpuQueueIdle(timeoutMs = 1_000): Promise<void> {
    const pending = gpuDevice.getCurrentCompositor()?.waitSubmittedWorkDone?.();
    if (pending === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function dispose(): void {
    releaseInteractiveFrame();
    clearCapturePrefetch();
    disposeCanvasLeaves();
    catalog.dispose();
    videoPool.clear();
    gpuDevice.dispose();
  }

  async function disposeAsync(): Promise<void> {
    await waitGpuQueueIdle();
    dispose();
  }

  function runSerializedOp<T>(task: () => Promise<T> | T): Promise<T> {
    const next = presentSerial.then(() => task(), () => task());
    presentSerial = next.then(() => undefined, () => undefined);
    return next;
  }

  return {
    get frameCount() { return state.frameCount; },
    get revision() { return installedRevision; },
    get supportsSegmentDecode() { return videoPool.supported; },
    prepare: (selection?: readonly PictureFrameSpan[], signal?: AbortSignal) =>
      signal !== undefined
        ? runSerializedPresent(signal, () => prepare(selection, signal))
        : runSerializedOp(() => prepare(selection, signal)),
    update: updateProgram,
    precompileShaders: () => gpuDevice.getCurrentCompositor()?.precompileShaders?.() ?? Promise.resolve(),
    getGpuInfo: () => gpuDevice.getCurrentCompositor()?.getGpuInfo() ?? null,
    getDiagnostics(): PictureWorkerDiagnosticsSnapshot {
      const comp = gpuDevice.getCurrentCompositor();
      const gpuInfo = comp?.getGpuInfo() ?? null;
      const ledger = comp?.getLedgerStats() ?? null;
      const pool = videoPool.getStats();
      return {
        mode: gpuDevice.getMode(),
        deviceState: gpuDevice.getState(),
        epoch: gpuDevice.getEpoch(),
        gpu: gpuInfo === null
          ? null
          : {
              backend: gpuInfo.backend,
              ...(gpuInfo.backendReason === undefined ? {} : { backendReason: gpuInfo.backendReason }),
              vendor: gpuInfo.vendor,
              architecture: gpuInfo.architecture,
              renderer: gpuInfo.renderer,
              hardwareAccelerated: gpuInfo.hardwareAccelerated,
              isFallbackAdapter: gpuInfo.isFallbackAdapter,
            },
        ledger,
        videoPool: {
          maxActiveDecoders: videoPool.maxActiveDecoders,
          activeDecoders: pool.activeDecoders,
          l1Frames: pool.l1Frames,
          peakL1Frames: pool.peakL1Frames,
          peakInFlightSurfaces: pool.peakInFlightSurfaces,
          decoderResets: pool.decoderResets,
          decoderMode: pool.decoderMode,
        },
        canvasLeaves: {
          activeCount: rendersById.size,
          peakWebGlContexts: canvasLeaves.getPeakWebGlCanvasContexts(),
        },
        recentEvents: [...diagnosticEvents],
      };
    },
    ensureGpuReady(signal?: AbortSignal) {
      const task = async () => {
        const prevMode = gpuDevice.getMode();
        gpuDevice.setMode("headless");
        try {
          const comp = await gpuDevice.ensureReady(signal);
          return comp.getGpuInfo();
        } finally {
          gpuDevice.setMode(prevMode);
        }
      };
      return signal !== undefined ? runSerializedPresent(signal, task) : runSerializedOp(task);
    },
    getDeviceState: () => gpuDevice.getState(),
    warmFrame(frame: number, options?: PictureWorkerPresentOptions) {
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= state.frameCount) return;
      warmDecoder(frame, options, true);
    },
    seekFrame: (frame: number, options: PictureWorkerPresentOptions | undefined, signal: AbortSignal) =>
      runSerializedPresent(signal, () => presentFrame(frame, options, signal, false)),
    playFrame: (frame: number, options: PictureWorkerPresentOptions | undefined, signal: AbortSignal) =>
      runSerializedPresent(signal, () => presentFrame(frame, options, signal, true)),
    prefetchSegment: (_signature: string, url: string) => videoPool.prefetch(resolveRuntimeUrl(url)),
    // Cached prerender segments are already decoded at full composition resolution; always present
    // them at native density 1 so lower live-render preview tiers never blur cached segments.
    presentSegmentFrame: (_signature: string, url: string, localFrame: number, signal: AbortSignal) =>
      runSerializedPresent(signal, () => {
        releaseInteractiveFrame();
        return videoPool.presentAtIndex(resolveRuntimeUrl(url), localFrame, 1, signal);
      }),
    clearSegmentDecoders: () => runSerializedOp(() => {
      videoPool.clear();
      getCurrentCompositor()?.clearVideoFrameCache();
    }),
    captureFrame: (
      frame: number,
      transparent: boolean,
      format: "png" | "jpg",
      quality: number,
      signal: AbortSignal,
    ) => runSerializedPresent(signal, () => captureFrame(frame, transparent, format, quality, signal)),
    exportVisualRange: (request: PictureWorkerExportRequest, signal: AbortSignal) =>
      runSerializedPresent(signal, () => exportVisualRange(request, signal)),
    exportStills: (request: PictureWorkerStillExportRequest, signal: AbortSignal) =>
      runSerializedPresent(signal, () => exportStills(request, signal)),
    isSafeToHibernate,
    hibernateIdleResources: () => {
      if (!backgroundPaused) return;
      if (backgroundPauseWaiters.size > 0) {
        // Export loop is cleanly parked at a frame boundary inside `waitIfBackgroundPaused`
        // (while holding `presentSerial`): run synchronous hibernation immediately instead of
        // deadlocking behind `presentSerial`.
        hibernateIdleResources();
        return;
      }
      void runSerializedOp(() => {
        if (backgroundPaused && isSafeToHibernate()) {
          hibernateIdleResources();
        }
      });
    },
    hibernateNow: async (): Promise<boolean> => {
      const perform = async (): Promise<boolean> => {
        releaseInteractiveFrame();
        hibernateIdleResources();
        await waitGpuQueueIdle(400);
        return true;
      };
      if (backgroundPauseWaiters.size > 0) {
        return await perform();
      }
      if (backgroundPaused && activeCaptureCount > 0) {
        // Export/capture is mid-frame holding `presentSerial` and will park in
        // `waitIfBackgroundPaused` at the next frame boundary (or finish and reset
        // `activeCaptureCount` to 0). Never queue behind `presentSerial` or we deadlock.
        pendingBackgroundHibernate = true;
        await new Promise<void>((resolve) => {
          pendingHibernateWaiters.add(resolve);
        });
        await waitGpuQueueIdle(400);
        return true;
      }
      return await runSerializedOp(perform);
    },
    dispose,
    disposeAsync,
  };
}

type PictureRuntimeInstance = ReturnType<typeof createPictureRuntime>;

type PictureWorkerScope = {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<PictureWorkerRpcRequest>) => void): void;
};

// Dedicated Web Worker message loop
const workerScope = globalThis as unknown as PictureWorkerScope;
let runtime: PictureRuntimeInstance | null = null;
const activeControllers = new Map<number, AbortController>();
const activeTasks = new Set<Promise<void>>();
const BACKGROUND_PAUSE_HIBERNATE_MS = 3_000;
let backgroundPaused = false;
let pendingBackgroundHibernate = false;
let backgroundHibernateTimer: ReturnType<typeof setTimeout> | null = null;
const backgroundPauseWaiters = new Set<() => void>();
const pendingHibernateWaiters = new Set<() => void>();

function flushPendingHibernateWaiters(): void {
  if (pendingHibernateWaiters.size === 0) return;
  for (const resolve of [...pendingHibernateWaiters]) resolve();
  pendingHibernateWaiters.clear();
}

function clearBackgroundHibernateTimer(): void {
  if (backgroundHibernateTimer !== null) {
    clearTimeout(backgroundHibernateTimer);
    backgroundHibernateTimer = null;
  }
}

function setBackgroundPaused(paused: boolean): void {
  if (backgroundPaused === paused) return;
  backgroundPaused = paused;
  if (paused) {
    clearBackgroundHibernateTimer();
    backgroundHibernateTimer = setTimeout(() => {
      backgroundHibernateTimer = null;
      if (!backgroundPaused || runtime === null) return;
      if (runtime.isSafeToHibernate()) {
        runtime.hibernateIdleResources();
        flushPendingHibernateWaiters();
      } else {
        pendingBackgroundHibernate = true;
      }
    }, BACKGROUND_PAUSE_HIBERNATE_MS);
  } else {
    clearBackgroundHibernateTimer();
    pendingBackgroundHibernate = false;
    flushPendingHibernateWaiters();
    for (const wake of backgroundPauseWaiters) wake();
    backgroundPauseWaiters.clear();
  }
}

async function waitIfBackgroundPaused(signal: AbortSignal): Promise<void> {
  while (backgroundPaused) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        backgroundPauseWaiters.delete(wake);
        reject(signal.reason ?? new DOMException("Picture Worker request aborted while paused.", "AbortError"));
      };
      backgroundPauseWaiters.add(wake);
      signal.addEventListener("abort", onAbort, { once: true });
      if (pendingBackgroundHibernate && runtime !== null) {
        pendingBackgroundHibernate = false;
        runtime.hibernateIdleResources();
        flushPendingHibernateWaiters();
      }
    });
  }
}

function postWorkerMessage(message: PictureWorkerRpcMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) workerScope.postMessage(message, transfer);
  else workerScope.postMessage(message);
}

function serializeError(error: unknown): { readonly message: string; readonly name?: string; readonly code?: string } {
  if (error instanceof Error) {
    let resolvedCode: string | undefined;
    let current: unknown = error;
    for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
      const candidate = (current as { readonly code?: unknown }).code;
      if (typeof candidate === "string" && candidate.length > 0) {
        resolvedCode = candidate;
        break;
      }
      current = (current as { readonly cause?: unknown }).cause;
    }
    return {
      message: error.message || String(error),
      ...(error.name ? { name: error.name } : {}),
      ...(resolvedCode !== undefined ? { code: resolvedCode } : {}),
    };
  }
  return { message: String(error) };
}

workerScope.addEventListener("message", (event: MessageEvent<PictureWorkerRpcRequest>) => {
  const req = event.data;
  if (!req || typeof req !== "object") return;

  if (req.kind === "setPaused") {
    setBackgroundPaused(req.paused === true);
    postWorkerMessage({ kind: "result", id: req.id, value: true });
    return;
  }

  if (req.kind === "getDiagnostics") {
    postWorkerMessage({ kind: "result", id: req.id, value: runtime?.getDiagnostics() ?? null });
    return;
  }

  if (req.kind === "cancel") {
    const reason = new DOMException("Picture Worker request cancelled.", "AbortError");
    if (req.targetId !== undefined) {
      const target = activeControllers.get(req.targetId);
      if (target) target.abort(reason);
    } else {
      for (const ctrl of activeControllers.values()) ctrl.abort(reason);
    }
    postWorkerMessage({ kind: "result", id: req.id, value: true });
    return;
  }

  const controller = new AbortController();
  activeControllers.set(req.id, controller);

  const task = (async () => {
    try {
      if (req.kind === "init") {
        if (runtime !== null) {
          await runtime.disposeAsync();
          runtime = null;
        }
        runtime = createPictureRuntime({
          initialState: req.state,
          baseUrl: req.baseUrl,
          ...(req.mode === undefined ? {} : { mode: req.mode }),
          ...(req.canvas instanceof OffscreenCanvas ? { canvas: req.canvas } : {}),
          ...(req.preferredBackend === undefined ? {} : { preferredBackend: req.preferredBackend }),
          ...(req.hostGpuDriverInfo === undefined ? {} : { hostGpuDriverInfo: req.hostGpuDriverInfo }),
          onDeviceState(detail) {
            postWorkerMessage({ kind: "device-state", detail });
          },
        });
        postWorkerMessage({
          kind: "result",
          id: req.id,
          value: {
            frameCount: runtime.frameCount,
            revision: runtime.revision,
            supportsSegmentDecode: runtime.supportsSegmentDecode,
          },
        });
        return;
      }

      if (req.kind === "dispose") {
        setBackgroundPaused(false);
        for (const [id, ctrl] of activeControllers) {
          if (id !== req.id) ctrl.abort(new DOMException("Picture Worker disposed.", "AbortError"));
        }
        if (activeTasks.size > 0) {
          await Promise.allSettled([...activeTasks]);
        }
        if (runtime !== null) {
          await runtime.disposeAsync();
          runtime = null;
        }
        postWorkerMessage({ kind: "result", id: req.id, value: true });
        return;
      }

      if (req.kind === "hibernate") {
        if (runtime !== null) {
          await runtime.hibernateNow();
        }
        postWorkerMessage({ kind: "result", id: req.id, value: true });
        return;
      }

      if (runtime === null) {
        throw new Error("Picture Worker is not initialized.");
      }

      switch (req.kind) {
        case "prepare":
          await runtime.prepare(req.selection, controller.signal);
          postWorkerMessage({ kind: "result", id: req.id, value: true });
          return;
        case "update": {
          const updated = await runtime.update(req.update, req.baseUrl, controller.signal);
          postWorkerMessage({
            kind: "result",
            id: req.id,
            value: { revision: updated.revision, frameCount: runtime.frameCount },
          });
          return;
        }
        case "ensureGpuReady": {
          const info = await runtime.ensureGpuReady(controller.signal);
          postWorkerMessage({ kind: "result", id: req.id, value: info });
          return;
        }
        case "getGpuInfo":
          postWorkerMessage({ kind: "result", id: req.id, value: runtime.getGpuInfo() });
          return;
        case "getDeviceState":
          postWorkerMessage({ kind: "result", id: req.id, value: runtime.getDeviceState() });
          return;
        case "warmFrame":
          runtime.warmFrame(req.frame, req.options);
          postWorkerMessage({ kind: "result", id: req.id, value: true });
          return;
        case "seekFrame": {
          const res = await runtime.seekFrame(req.frame, req.options, controller.signal);
          postWorkerMessage({ kind: "result", id: req.id, value: res });
          return;
        }
        case "playFrame": {
          const res = await runtime.playFrame(req.frame, req.options, controller.signal);
          postWorkerMessage({ kind: "result", id: req.id, value: res });
          return;
        }
        case "prefetchSegment":
          runtime.prefetchSegment(req.signature, req.url);
          postWorkerMessage({ kind: "result", id: req.id, value: true });
          return;
        case "presentSegmentFrame": {
          const ok = await runtime.presentSegmentFrame(req.signature, req.url, req.localFrame, controller.signal);
          postWorkerMessage({ kind: "result", id: req.id, value: ok });
          return;
        }
        case "clearSegmentDecoders":
          await runtime.clearSegmentDecoders();
          postWorkerMessage({ kind: "result", id: req.id, value: true });
          return;
        case "captureFrame": {
          const buffer = await runtime.captureFrame(
            req.frame,
            req.transparent,
            req.format ?? "png",
            req.quality ?? 0.92,
            controller.signal,
          );
          postWorkerMessage({ kind: "result", id: req.id, value: buffer }, [buffer]);
          return;
        }
        case "exportVisualRange": {
          const summary = await runtime.exportVisualRange(req.request, controller.signal);
          const transfer = summary.inlineMp4 !== undefined ? [summary.inlineMp4] : undefined;
          postWorkerMessage({ kind: "result", id: req.id, value: summary }, transfer);
          return;
        }
        case "exportStills": {
          const summary = await runtime.exportStills(req.request, controller.signal);
          postWorkerMessage({ kind: "result", id: req.id, value: summary });
          return;
        }
      }
    } catch (error) {
      const err = serializeError(error);
      postWorkerMessage({ kind: "error", id: req.id, ...err });
    } finally {
      activeControllers.delete(req.id);
    }
  })();
  if (req.kind !== "dispose") {
    activeTasks.add(task);
    void task.finally(() => {
      activeTasks.delete(task);
    });
  }
});
