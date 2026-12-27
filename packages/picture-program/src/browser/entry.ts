import type { VideoPackedAlpha } from "@hypit/media";
import { isOpfsUrl } from "./opfs-cache.js";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { compositorChildIds } from "../compositor-graph.js";
import { PICTURE_MOTION_BLUR_SAMPLES } from "../gpu-compositor.js";
import type { PictureDocument } from "../picture-program.js";
import type { PictureProgramState, PictureProgramUpdate, PictureProgramVideoSourceOverride, PictureProgramVideoSourceState } from "../program.js";
import type { PictureFrameSpan } from "../types.js";
import type {
  PictureWorkerDeviceStateEvent,
  PictureWorkerExportRequest,
  PictureWorkerGpuBackendPreference,
  PictureWorkerHostGpuDriverInfo,
  PictureWorkerPresentOptions,
  PictureWorkerRpcMessage,
  PictureWorkerRpcRequest,
  PictureWorkerStillExportRequest,
} from "../worker-protocol.js";
import {
  evalAnimatedParamOn,
  evalAnimatedParamTangentOn,
  evalAnimatedParamVisibleOn,
} from "./animation-eval.js";
import {
  createDeviceLostError,
  createPictureCompositor,
  type CompositorHostDeps,
  type CompositorNodeOverride,
  type CompositorPolicy,
  type LutTableEntry,
  type PictureCompositor,
  type RenderFrameResult,
  type RuntimeVideoEntry,
  type RuntimeVisualEntry,
  type VideoSourceLike,
} from "./compositor/index.js";
import { createDisplaySurface, type DisplaySurfaceMode } from "./display-surface.js";
import { createTimeMapEvaluator } from "./time-map-eval.js";
import { createBrowserVisualExporter } from "./visual-exporter.js";
import { createWebCodecsVideoPool, type WebCodecsDecodeMode, type WebCodecsVideoPool } from "./webcodecs-video-pool.js";

/** Pure Dedicated Web Worker Stage 3 Picture Runtime (zero DOM globals). */

type FrameSpanPair = { readonly start: number; readonly end: number };
type VisualDocEntry = PictureDocument["entries"][number];

type WorkerVisualRuntime = RuntimeVisualEntry & {
  dispose: () => void;
  state: "preparing" | "ready" | "failed";
  error?: unknown;
  lastUsedFrame?: number;
  canvasContextKind?: string;
  sourceTime?: number;
  controls?: Readonly<Record<string, number>>;
};

type TemporalVideoSpec = {
  readonly samples: number;
  readonly shutter: number;
  readonly anchor: "centered" | "trailing" | "leading";
};

type WorkerVideoEntry = RuntimeVideoEntry & {
  temporalSpecs: TemporalVideoSpec[][] | null;
  outputColorMode: "srgb" | "linear" | "mixed";
};

type AcquiredVideoSample = {
  readonly entry: WorkerVideoEntry;
  readonly sampleFrame: number;
  readonly source: VideoSourceLike | null;
  readonly secondarySource: VideoSourceLike | null;
  readonly gpuCacheKey: string | null;
  readonly secondaryGpuCacheKey: string | null;
  readonly blendAlpha: number;
  readonly origin: "coded" | "normalized";
  readonly interpretation: PictureProgramVideoSourceState["interpretation"];
  readonly packedAlpha?: VideoPackedAlpha | undefined;
  readonly renditionUrl?: string;
  readonly primaryDecodeIndex?: number;
  readonly secondaryDecodeIndex?: number;
  readonly release?: () => void;
};

type ImageNodeRecord = {
  readonly url: string;
  spans: FrameSpanPair[];
  started: boolean;
  disposed: boolean;
  bitmap: ImageBitmap | null;
  promise: Promise<ImageBitmap> | null;
};

type MutableFontFaceSet = FontFaceSet & {
  add?(font: FontFace): unknown;
  delete?(font: FontFace): unknown;
};

type LoadedFontRecord = {
  readonly key: string;
  readonly family: string;
  readonly face: FontFace;
  readonly loadPromise: Promise<FontFace>;
};

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...fnArgs: unknown[]) => Promise<unknown>;

function resolveQueryGpuBackend(): PictureWorkerGpuBackendPreference | undefined {
  try {
    if (typeof self === "undefined" || typeof self.location?.search !== "string") return undefined;
    const raw = new URLSearchParams(self.location.search).get("gpuBackend")?.trim().toLowerCase();
    if (raw === "webgpu" || raw === "webgl2" || raw === "auto") return raw;
  } catch { /* ignore */ }
  return undefined;
}

function createPictureRuntime(input: {
  readonly initialState: PictureProgramState;
  readonly baseUrl: string;
  readonly mode?: DisplaySurfaceMode;
  readonly canvas?: OffscreenCanvas;
  readonly preferredBackend?: PictureWorkerGpuBackendPreference;
  readonly hostGpuDriverInfo?: PictureWorkerHostGpuDriverInfo;
  readonly onDeviceState?: (event: PictureWorkerDeviceStateEvent) => void;
}) {
  let state: PictureProgramState = input.initialState;
  let baseUrl = input.baseUrl;
  let entries = state.document.entries;
  let setups = state.document.setups;
  const setupFactories = new Map<string, (...args: unknown[]) => unknown>();
  const prepareFactories = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  let timeMaps = state.document.timeMaps;
  let outputFrames = state.document.outputFrames;
  let sampleIndices: Map<number, number> | null = outputFrames === null
    ? null
    : new Map(outputFrames.map((frame, index) => [frame, index]));
  const programmeFrameAt = (index: number): number => (outputFrames === null ? index : outputFrames[index]!);
  function nearestSlot(pf: number): number {
    if (outputFrames === null) {
      return Math.max(0, Math.min(state.frameCount - 1, Math.round(pf)));
    }
    const rounded = Math.round(pf);
    const exact = sampleIndices!.get(rounded);
    if (exact !== undefined) return exact;
    let lo = 0;
    let hi = outputFrames.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (outputFrames[mid]! < pf) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(outputFrames[lo - 1]! - pf) <= Math.abs(outputFrames[lo]! - pf)) return lo - 1;
    return lo;
  }
  const grainFrameAt = (index: number): number => Number(BigInt(programmeFrameAt(index)) & 0xffffffffn);
  let sourcePlans = state.sources;
  const failures: unknown[] = [];
  let rgbTransfers = state.document.transfers;
  let lutTables: LutTableEntry[] = structuredClone(state.document.lutTables) as LutTableEntry[];

  const timeEval = createTimeMapEvaluator({
    getFrameRate: () => state.frameRate,
    getOrigin: () => state.document.origin,
    getTimeMaps: () => timeMaps,
  });

  const seconds = (value: ExactTemporalValue): number =>
    (Number(value.ticks) * value.timeBase.numerator) / value.timeBase.denominator;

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

  const rendersById = new Map<string, WorkerVisualRuntime | undefined>();
  const MAX_WEBGL_CANVAS_CONTEXTS = 4;
  const MAX_OTHER_CANVAS_LEAVES = 16;
  let peakWebGlCanvasContexts = 0;
  let lastActiveCanvasIds = new Set<string>();

  function countLiveWebGlCanvasContexts(extraRuntime: WorkerVisualRuntime | null = null): number {
    let count = 0;
    for (const entry of rendersById.values()) if (entry?.canvasContextKind === "webgl") count++;
    if (extraRuntime && extraRuntime.canvasContextKind === "webgl" && rendersById.get(extraRuntime.id) !== extraRuntime) count++;
    return count;
  }

  function recordWebGlPeak(extraRuntime: WorkerVisualRuntime | null = null): void {
    const live = countLiveWebGlCanvasContexts(extraRuntime);
    if (live > peakWebGlCanvasContexts) peakWebGlCanvasContexts = live;
  }

  function evictCanvasEntry(id: string, entry: WorkerVisualRuntime): void {
    if (entry.temporal?.mode === "sequential" && typeof entry.captureState === "function") {
      try { gpuDevice.getCurrentCompositor()?.saveCanvasCheckpoint?.(id, entry); } catch {}
    }
    try { entry.dispose(); } catch {}
    rendersById.delete(id);
    gpuDevice.getCurrentCompositor()?.invalidateLeaf(id);
  }

  function canvasEvictionPriority(entry: WorkerVisualRuntime): number {
    if (entry.temporal?.mode !== "sequential") return 0;
    if (typeof entry.captureState === "function" && typeof entry.restoreState === "function") return 1;
    return 2;
  }

  function evictWebGlBudget(activeIds: ReadonlySet<string>, reserveSlots = 0): void {
    const limit = Math.max(0, MAX_WEBGL_CANVAS_CONTEXTS - reserveSlots);
    let liveWebGl = countLiveWebGlCanvasContexts();
    if (liveWebGl <= limit) return;
    const evictable = [...rendersById.entries()]
      .filter((pair): pair is [string, WorkerVisualRuntime] =>
        pair[1]?.canvasContextKind === "webgl" && !activeIds.has(pair[0]),
      )
      .sort((a, b) => {
        const pa = canvasEvictionPriority(a[1]), pb = canvasEvictionPriority(b[1]);
        if (pa !== pb) return pa - pb;
        return (a[1].lastUsedFrame ?? -1) - (b[1].lastUsedFrame ?? -1);
      });
    for (const [id, entry] of evictable) {
      if (liveWebGl <= limit) break;
      evictCanvasEntry(id, entry);
      liveWebGl--;
    }
  }

  function evictOtherCanvasBudget(activeIds: ReadonlySet<string>): void {
    let liveOther = 0;
    for (const entry of rendersById.values()) if (entry && entry.canvasContextKind !== "webgl") liveOther++;
    if (liveOther <= MAX_OTHER_CANVAS_LEAVES) return;
    const evictable = [...rendersById.entries()]
      .filter((pair): pair is [string, WorkerVisualRuntime] =>
        Boolean(pair[1]) && pair[1]!.canvasContextKind !== "webgl" && !activeIds.has(pair[0]) && canvasEvictionPriority(pair[1]!) < 2,
      )
      .sort((a, b) => {
        const pa = canvasEvictionPriority(a[1]), pb = canvasEvictionPriority(b[1]);
        if (pa !== pb) return pa - pb;
        return (a[1].lastUsedFrame ?? -1) - (b[1].lastUsedFrame ?? -1);
      });
    for (const [id, entry] of evictable) {
      if (liveOther <= MAX_OTHER_CANVAS_LEAVES) break;
      evictCanvasEntry(id, entry);
      liveOther--;
    }
  }

  function formatComponentError(
    entry: { readonly id?: string } | undefined,
    stage: "setup" | "prepare" | "render",
    error: unknown,
    frame?: number,
  ): unknown {
    if (error && typeof error === "object") {
      const e = error as { name?: unknown; code?: unknown; __hypitComponentAttributed?: unknown };
      if (e.name === "AbortError" || e.code === "GPU_DEVICE_LOST" || e.__hypitComponentAttributed) {
        return error;
      }
    }
    const label = entry?.id || "unknown";
    const rawMessage = error instanceof Error ? error.message : String(error);
    const framePart = typeof frame === "number" && Number.isFinite(frame) ? " at frame " + Math.round(frame) : "";
    const wrapped = new Error("Component " + label + " failed during " + stage + framePart + ": " + rawMessage, { cause: error }) as Error & { __hypitComponentAttributed?: boolean };
    wrapped.__hypitComponentAttributed = true;
    return wrapped;
  }

  function prepareRender(entry: VisualDocEntry): WorkerVisualRuntime {
    const lifetime = new AbortController();
    const releases: (() => void)[] = [];
    let releaseCanvasContext: (() => void) | null = null;
    const dispose = (): void => {
      lifetime.abort();
      for (const release of releases.splice(0).reverse()) {
        try { release(); } catch (error) { failures.push(error); }
      }
      if (releaseCanvasContext) {
        const fn = releaseCanvasContext;
        releaseCanvasContext = null;
        try { fn(); } catch {}
      }
    };
    try {
      const normalizedOutset = Object.freeze({
        top: Math.max(0, Math.ceil(entry.outset?.top ?? 0)),
        right: Math.max(0, Math.ceil(entry.outset?.right ?? 0)),
        bottom: Math.max(0, Math.ceil(entry.outset?.bottom ?? 0)),
        left: Math.max(0, Math.ceil(entry.outset?.left ?? 0)),
      });
      const initW = Math.max(1, Math.round((entry.reference?.width ?? state.canvas.width) + normalizedOutset.left + normalizedOutset.right));
      const initH = Math.max(1, Math.round((entry.reference?.height ?? state.canvas.height) + normalizedOutset.top + normalizedOutset.bottom));
      const canvas = new OffscreenCanvas(initW, initH);
      const runtime: WorkerVisualRuntime = {
        ...entry,
        outset: normalizedOutset,
        canvas,
        dispose,
        ready: false,
        state: "preparing",
      };
      const loadImage = async (id: string): Promise<ImageBitmap> => {
        const rawUrl = entry.resources[id];
        if (typeof rawUrl !== "string" || rawUrl.length === 0) throw new Error("Undeclared image resource " + String(id));
        lifetime.signal.throwIfAborted();
        const url = resolveRuntimeUrl(rawUrl);
        const response = await fetch(url, { signal: lifetime.signal });
        if (!response.ok) throw new Error("Cannot load image resource " + String(id) + " (" + response.status + ").");
        const blob = await response.blob();
        lifetime.signal.throwIfAborted();
        const bitmap = await createImageBitmap(blob);
        if (lifetime.signal.aborted) {
          bitmap.close();
          lifetime.signal.throwIfAborted();
        }
        releases.push(() => { try { bitmap.close(); } catch {} });
        return bitmap;
      };
      let contextKind: string | null = null;
      let activeContext: unknown = null;
      const rawGetContext = canvas.getContext.bind(canvas) as (type: string, ...args: unknown[]) => unknown;
      (canvas as unknown as { getContext: (type: string, ...args: unknown[]) => unknown }).getContext = (type, ...args) => {
        const isWebGl = type === "webgl2" || type === "webgl" || type === "experimental-webgl";
        if (contextKind === null && isWebGl) evictWebGlBudget(lastActiveCanvasIds, 1);
        const ctx = rawGetContext(type, ...args);
        if (ctx && contextKind === null) {
          contextKind = isWebGl ? "webgl" : (type === "webgpu" ? "webgpu" : String(type));
          activeContext = ctx;
          runtime.canvasContextKind = contextKind;
          if (contextKind === "webgl") recordWebGlPeak(runtime);
        }
        return ctx;
      };
      releaseCanvasContext = () => {
        try {
          if (contextKind === "webgl" && activeContext) {
            (activeContext as WebGLRenderingContext).getExtension?.("WEBGL_lose_context")?.loseContext();
          } else if (contextKind === "webgpu" && activeContext) {
            (activeContext as { unconfigure?: () => void }).unconfigure?.();
          }
        } catch {}
        activeContext = null;
        canvas.width = 0;
        canvas.height = 0;
      };
      const canvasBaseContext = {
        signal: lifetime.signal,
        onDispose(release: unknown) {
          if (typeof release !== "function") throw new Error("Invalid visual release.");
          releases.push(release as () => void);
        },
        resource: (id: string) => {
          const u = entry.resources[id];
          return u === undefined ? undefined : resolveRuntimeUrl(u);
        },
        loadImage,
        reference: entry.reference === undefined ? undefined : Object.freeze({ ...entry.reference }),
        outset: normalizedOutset,
        frameRate: state.frameRate.numerator / state.frameRate.denominator,
        input: (name: string) => runtime.currentInputs?.get(name) ?? null,
        param: (name: string, frame?: number, fallback?: unknown) =>
          evalAnimatedParamOn(timeEval, runtime, name, frame === undefined ? (runtime.currentFrame ?? 0) : frame, fallback),
        paramTangent: (name: string, frame?: number) =>
          evalAnimatedParamTangentOn(timeEval, runtime, name, frame === undefined ? (runtime.currentFrame ?? 0) : frame),
        paramVisible: (name: string, frame?: number) =>
          evalAnimatedParamVisibleOn(timeEval, runtime, name, frame === undefined ? (runtime.currentFrame ?? 0) : frame),
        controlPosition: (name: string, frame?: number) =>
          timeEval.controlPosition(runtime.controls, name, frame ?? runtime.currentFrame ?? 0),
      };
      const installCanvas = (prepared: unknown): void => {
        const setupSrc = setups[entry.setup]!;
        let setup = setupFactories.get(setupSrc);
        if (setup === undefined) {
          setup = new Function("canvas", "data", "context", setupSrc) as (...args: unknown[]) => unknown;
          setupFactories.set(setupSrc, setup);
        }
        const handle = setup(canvas, structuredClone(entry.data), Object.freeze({ ...canvasBaseContext, prepared }));
        let renderFn: RuntimeVisualEntry["render"];
        let atlasFn: RuntimeVisualEntry["atlas"];
        let drawFn: RuntimeVisualEntry["draw"];
        let seekFn: RuntimeVisualEntry["seek"];
        let captureStateFn: RuntimeVisualEntry["captureState"];
        let restoreStateFn: RuntimeVisualEntry["restoreState"];
        if (typeof handle === "function") {
          renderFn = handle as RuntimeVisualEntry["render"];
        } else if (handle && typeof handle === "object") {
          const obj = handle as {
            render?: RuntimeVisualEntry["render"];
            atlas?: RuntimeVisualEntry["atlas"];
            draw?: RuntimeVisualEntry["draw"];
            seek?: RuntimeVisualEntry["seek"];
            captureState?: RuntimeVisualEntry["captureState"];
            restoreState?: RuntimeVisualEntry["restoreState"];
            dispose?: () => void;
          };
          if (typeof obj.render === "function") renderFn = obj.render.bind(obj);
          if (typeof obj.atlas === "function") atlasFn = obj.atlas.bind(obj);
          if (typeof obj.draw === "function") drawFn = obj.draw.bind(obj);
          if (typeof obj.seek === "function") seekFn = obj.seek.bind(obj);
          if (typeof obj.captureState === "function") captureStateFn = obj.captureState.bind(obj);
          if (typeof obj.restoreState === "function") restoreStateFn = obj.restoreState.bind(obj);
          if (typeof obj.dispose === "function") releases.push(() => obj.dispose!());
          if (!renderFn && !(atlasFn && drawFn)) {
            throw new Error("Canvas visual setup must return a render function or { render?, atlas?, draw?, seek?, captureState?, restoreState?, dispose? }.");
          }
        } else {
          throw new Error("Canvas visual setup must return a render function or { render?, atlas?, draw?, seek?, captureState?, restoreState?, dispose? }.");
        }
        if (renderFn) runtime.render = renderFn;
        if (atlasFn) runtime.atlas = atlasFn;
        if (drawFn) runtime.draw = drawFn;
        if (seekFn) runtime.seek = seekFn;
        if (captureStateFn) runtime.captureState = captureStateFn;
        if (restoreStateFn) runtime.restoreState = restoreStateFn;
        runtime.ready = true;
        runtime.state = "ready";
      };
      if (entry.prepare === undefined) {
        installCanvas(undefined);
        runtime.readyPromise = Promise.resolve();
      } else {
        const prepSrc = setups[entry.prepare]!;
        let prep = prepareFactories.get(prepSrc);
        if (prep === undefined) {
          prep = new AsyncFunction("data", "context", prepSrc);
          prepareFactories.set(prepSrc, prep);
        }
        runtime.readyPromise = Promise.resolve()
          .then(() => prep!(structuredClone(entry.data), Object.freeze({ ...canvasBaseContext })))
          .then(prepared => {
            if (lifetime.signal.aborted) return;
            try {
              installCanvas(prepared);
            } catch (err) {
              throw formatComponentError(runtime, "setup", err);
            }
          })
          .catch(error => {
            if (!lifetime.signal.aborted) {
              const attributed = formatComponentError(runtime, "prepare", error);
              runtime.state = "failed";
              runtime.ready = true;
              runtime.error = attributed;
              throw attributed;
            }
            throw error;
          });
        runtime.readyPromise.catch(() => {});
      }
      return runtime;
    } catch (error) {
      dispose();
      const attributed = formatComponentError({ id: entry.id }, "setup", error);
      return {
        ...entry,
        dispose,
        ready: true,
        state: "failed",
        error: attributed,
        readyPromise: Promise.resolve(),
      };
    }
  }

  function createVideo(plan: PictureProgramVideoSourceState): WorkerVideoEntry {
    return {
      ...plan,
      currentFrameSource: null,
      currentSecondarySource: null,
      currentGpuCacheKey: null,
      currentSecondaryGpuCacheKey: null,
      currentBlendAlpha: 0,
      currentFrameOrigin: "coded",
      activeInterpretation: plan.interpretation,
      activePackedAlpha: plan.packedAlpha,
      temporalSpecs: null,
      outputColorMode: "srgb",
      frameSources: null,
    };
  }

  let videos: WorkerVideoEntry[] = sourcePlans.map(createVideo);
  let videosById = new Map<string, WorkerVideoEntry>(videos.map(entry => [entry.id, entry]));

  function refreshVideoTemporalSpecs(): void {
    const comp = state.document?.compositor;
    const bySource = new Map<string, TemporalVideoSpec[][]>();
    const colorModeBySource = new Map<string, "srgb" | "linear" | "mixed">();
    const rootIsLinear = (state.document?.workingSpace?.colorSpace ?? comp?.workingSpace?.colorSpace) === "linear-srgb";
    if (comp && comp.nodes && comp.root) {
      const visited = new Set<string>();
      const walk = (nodeId: string, stack: TemporalVideoSpec[], stackKey: string): void => {
        const visitKey = nodeId + "|" + stackKey;
        if (visited.has(visitKey)) return;
        visited.add(visitKey);
        const node = comp.nodes[nodeId];
        if (!node) return;
        if (node.kind === "video") {
          const isLinear = (comp.nodeColorSpaces?.[nodeId] ?? (rootIsLinear ? "linear-srgb" : "srgb")) === "linear-srgb";
          const nextMode: "srgb" | "linear" = isLinear ? "linear" : "srgb";
          const prevMode = colorModeBySource.get(node.sourceId);
          colorModeBySource.set(
            node.sourceId,
            prevMode === undefined ? nextMode : (prevMode === nextMode ? prevMode : "mixed"),
          );
          if (stack.length > 0) {
            let list = bySource.get(node.sourceId);
            if (!list) { list = []; bySource.set(node.sourceId, list); }
            list.push(stack);
          }
          return;
        }
        let nextStack = stack;
        let nextKey = stackKey;
        if (node.kind === "temporal" && node.semantics !== "shutter" && node.samples > 1) {
          const spec: TemporalVideoSpec = {
            samples: node.samples,
            shutter: node.shutterRatio ? (node.shutterRatio.numerator / node.shutterRatio.denominator) : node.shutter,
            anchor: node.anchor ?? "centered",
          };
          nextStack = [...stack, spec];
          nextKey = stackKey + ">" + spec.samples + ":" + spec.shutter + ":" + spec.anchor;
        }
        for (const cid of compositorChildIds(node)) walk(cid, nextStack, nextKey);
      };
      walk(comp.root, [], "");
    }
    for (const entry of videos) {
      entry.temporalSpecs = bySource.get(entry.id) ?? null;
      entry.outputColorMode = colorModeBySource.get(entry.id) ?? (rootIsLinear ? "linear" : "srgb");
    }
  }

  function findAdjacentDistinctFrame(
    entry: WorkerVideoEntry,
    startFrame: number,
    step: -1 | 1,
    originSec: number,
  ): { readonly frame: number; readonly sec: number } | null {
    for (let f = startFrame + step; f >= 0 && f < entry.frames.length; f += step) {
      const s = entry.frames[f];
      if (s == null) break;
      const sec = seconds(s.position);
      if (Math.abs(sec - originSec) > 1e-6) {
        return { frame: f, sec };
      }
    }
    return null;
  }

  /**
   * Symmetric local sign-continuity detector for loop wraps and seek discontinuities
   * (zero hardcoded time-jump thresholds):
   * - A step with direction `d ∈ {-1, +1}` whose next distinct motion flips back to `-d`
   *   (forward loop wrap `+ , - , +`, or reverse loop wrap `- , + , -`), or at span end
   *   whose prior distinct motion was `-d`, is a discontinuity (`true`).
   * - Continuous forward (`+ , +`), continuous reverse (`- , -`), and ping-pong turnarounds
   *   (`+ , - , -` / `- , + , +`) return `false`.
   */
  function isTrajectoryDiscontinuity(
    entry: WorkerVideoEntry,
    fromFrame: number,
    toFrame: number,
  ): boolean {
    const fromSample = entry.frames[fromFrame];
    const toSample = entry.frames[toFrame];
    if (fromSample == null || toSample == null) return false;
    const fromSec = seconds(fromSample.position);
    const toSec = seconds(toSample.position);
    const stepDir = toSec > fromSec + 1e-6 ? 1 : toSec < fromSec - 1e-6 ? -1 : 0;
    if (stepDir === 0) return false;
    const after = findAdjacentDistinctFrame(entry, toFrame, 1, toSec);
    if (after !== null) {
      const afterDir = after.sec > toSec + 1e-6 ? 1 : after.sec < toSec - 1e-6 ? -1 : 0;
      if (afterDir !== 0) return afterDir === -stepDir;
    }
    const before = findAdjacentDistinctFrame(entry, fromFrame, -1, fromSec);
    if (before !== null) {
      const beforeDir = fromSec > before.sec + 1e-6 ? 1 : fromSec < before.sec - 1e-6 ? -1 : 0;
      if (beforeDir !== 0) return beforeDir === -stepDir;
    }
    return false;
  }

  function videoTemporalSamplesFor(entry: WorkerVideoEntry, frame: number): { readonly frames: number[]; readonly retainBehindUs: number } | null {
    if (!entry.temporalSpecs || entry.temporalSpecs.length === 0) return null;
    const maxProgFrame = Math.max(0, (state.document.outputFrameCount ?? state.frameCount) - 1);
    const frameSet = new Set<number>();
    if (entry.frames[frame] != null) frameSet.add(frame);
    const rootPf = programmeFrameAt(frame);
    for (const stack of entry.temporalSpecs) {
      let frontier = [rootPf];
      for (const spec of stack) {
        const next: number[] = [];
        const count = spec.samples;
        const shutter = spec.shutter;
        const anchor = spec.anchor;
        for (const centerPf of frontier) {
          for (let i = 0; i < count; i++) {
            let off: number;
            if (anchor === "trailing") off = -((count - 1 - i) / (count - 1)) * shutter;
            else if (anchor === "leading") off = (i / (count - 1)) * shutter;
            else off = ((2 * i - (count - 1)) / (2 * (count - 1))) * shutter;
            const clampedPf = Math.max(0, Math.min(maxProgFrame, Math.round(centerPf + off)));
            next.push(clampedPf);
          }
        }
        frontier = [...new Set(next)];
      }
      for (const pf of frontier) {
        const slot = nearestSlot(pf);
        if (entry.frames[slot] != null) frameSet.add(slot);
      }
    }
    if (frameSet.size === 0) return { frames: [], retainBehindUs: 0 };
    let list = [...frameSet];
    if (list.length > 64) {
      list.sort((a, b) => Math.abs(a - frame) - Math.abs(b - frame));
      list = list.slice(0, 64);
    }
    list.sort((a, b) => a - b);
    // Partition the timeline-ordered sample window at any loop-wrap discontinuity so each
    // contiguous segment decodes monotonically in ascending source-time order (pre-wrap tail
    // first while still hot in L1/L2, post-wrap head second with one clean wrap reset), and
    // compute `dynamicRetainUs` per contiguous segment rather than across the wrap gap.
    const ordered: number[] = [];
    let maxSegmentSpanSec = 0;
    let segStart = 0;
    for (let i = 1; i <= list.length; i++) {
      const isWrap = i < list.length && isTrajectoryDiscontinuity(entry, list[i - 1]!, list[i]!);
      if (i === list.length || isWrap) {
        const seg = list.slice(segStart, i)
          .sort((a, b) => seconds(entry.frames[a]!.position) - seconds(entry.frames[b]!.position));
        const segSpan = seconds(entry.frames[seg[seg.length - 1]!]!.position) - seconds(entry.frames[seg[0]!]!.position);
        if (segSpan > maxSegmentSpanSec) maxSegmentSpanSec = segSpan;
        for (const idx of seg) ordered.push(idx);
        segStart = i;
      }
    }
    list = ordered;
    const planned = state.document.compositor?.videoTemporalBudgets?.[entry.id];
    const dynamicRetainUs = Math.min(8_000_000, Math.max(0, Math.ceil(maxSegmentSpanSec * 1e6) + 300_000));
    const retainBehindUs = Math.max(dynamicRetainUs, planned?.maxRetainBehindUs ?? 0);
    return { frames: list, retainBehindUs };
  }

  refreshVideoTemporalSpecs();

  const spansOverlap = (values: readonly FrameSpanPair[], selection: readonly PictureFrameSpan[] | undefined): boolean =>
    selection === undefined || values.some(left => selection.some(right => left.start < right.endFrameExclusive && right.startFrame < left.end));

  const imageNodes = new Map<string, ImageNodeRecord>();

  function disposeImageRecord(rec: ImageNodeRecord): void {
    rec.disposed = true;
    if (rec.bitmap) {
      try { rec.bitmap.close(); } catch {}
      rec.bitmap = null;
    }
    rec.promise = null;
  }

  function startImageLoad(rec: ImageNodeRecord): Promise<ImageBitmap> {
    if (rec.promise) return rec.promise;
    rec.started = true;
    const url = resolveRuntimeUrl(rec.url);
    const load = (async (): Promise<ImageBitmap> => {
      const response = await fetch(url);
      if (!response.ok) throw new Error("Cannot load image " + url + " (" + response.status + ").");
      const blob = await response.blob();
      const bitmap = await createImageBitmap(blob);
      if (rec.disposed) {
        try { bitmap.close(); } catch {}
        throw new DOMException("Image load cancelled.", "AbortError");
      }
      rec.bitmap = bitmap;
      return bitmap;
    })();
    load.catch(() => {
      if (rec.promise === load) {
        rec.promise = null;
        rec.started = false;
      }
    });
    rec.promise = load;
    return load;
  }

  function syncImageNodes(): void {
    const compNodes = state.document?.compositor?.nodes || {};
    const liveIds = new Set<string>();
    for (const [id, node] of Object.entries(compNodes)) {
      if (node.kind !== "image") continue;
      liveIds.add(id);
      const prev = imageNodes.get(id);
      const nodeSpans = spansById(id);
      if (prev && prev.url === node.url) {
        prev.spans = nodeSpans;
      } else {
        if (prev) disposeImageRecord(prev);
        imageNodes.set(id, { url: node.url, spans: nodeSpans, started: false, disposed: false, bitmap: null, promise: null });
      }
    }
    for (const [id, rec] of [...imageNodes]) {
      if (!liveIds.has(id)) {
        disposeImageRecord(rec);
        imageNodes.delete(id);
      }
    }
  }

  function getImageBitmap(nodeId: string, node: { readonly url: string }): { readonly bitmap: ImageBitmap; readonly url: string } | null {
    let rec = imageNodes.get(nodeId);
    if (!rec || rec.url !== node.url) {
      if (rec) disposeImageRecord(rec);
      rec = { url: node.url, spans: spansById(nodeId), started: false, disposed: false, bitmap: null, promise: null };
      imageNodes.set(nodeId, rec);
    }
    if (!rec.started) void startImageLoad(rec);
    return rec.bitmap ? { bitmap: rec.bitmap, url: rec.url } : null;
  }

  syncImageNodes();

  function activate(selection: readonly PictureFrameSpan[] | undefined): void {
    for (const rec of imageNodes.values()) {
      if (!rec.started && spansOverlap(rec.spans, selection)) {
        void startImageLoad(rec);
      }
    }
  }

  const loadedFonts = new Map<string, LoadedFontRecord>();
  let fontCatalogKey = "";
  let captureSequentialMode = false;
  let fontsDirty = false;

  function getFontSet(): MutableFontFaceSet | undefined {
    const g = globalThis as { readonly fonts?: MutableFontFaceSet };
    return g.fonts;
  }

  function syncFonts(): boolean {
    const fontSet = getFontSet();
    const desired = new Map<string, { readonly font: PictureDocument["fonts"][number]; readonly url: string }>();
    const keyParts: string[] = [];
    for (const font of state.document.fonts) {
      const url = resolveRuntimeUrl(font.url);
      const key = font.id + "|" + url + "|" + font.family + "|" + (font.weight ?? "") + "|" + (font.style ?? "") + "|" + (font.unicodeRange ?? "");
      desired.set(key, { font, url });
      keyParts.push(key);
    }
    let changed = false;
    for (const [key, rec] of [...loadedFonts]) {
      if (!desired.has(key)) {
        try { fontSet?.delete?.(rec.face); } catch {}
        loadedFonts.delete(key);
        changed = true;
      }
    }
    for (const [key, { font, url }] of desired) {
      if (loadedFonts.has(key)) continue;
      const descriptors: FontFaceDescriptors = {};
      if (font.weight !== undefined) descriptors.weight = font.weight;
      if (font.style !== undefined) descriptors.style = font.style;
      if (font.unicodeRange !== undefined) descriptors.unicodeRange = font.unicodeRange;
      const face = new FontFace(font.family, "url(" + JSON.stringify(url) + ")", descriptors);
      fontSet?.add?.(face);
      const loadPromise = face.load();
      loadPromise.catch(() => {});
      loadedFonts.set(key, { key, family: font.family, face, loadPromise });
      changed = true;
    }
    fontCatalogKey = keyParts.join(";");
    if (changed) fontsDirty = true;
    return changed;
  }

  function getFontCatalogKey(): string {
    return fontCatalogKey;
  }

  async function ensureFontsReady(signal?: AbortSignal): Promise<void> {
    if (!fontsDirty) return;
    const pending = [...loadedFonts.values()].map(rec => rec.loadPromise.catch(err => {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error("Cannot load font " + rec.family + ": " + msg, { cause: err });
    }));
    if (pending.length > 0) {
      await waitForFrame(Promise.all(pending), signal);
    }
    const fontSet = getFontSet();
    if (fontSet) {
      await waitForFrame(fontSet.ready, signal);
    }
    for (const rec of loadedFonts.values()) {
      if (rec.face.status === "error") throw new Error("Cannot load font " + rec.family);
    }
    fontsDirty = false;
  }

  syncFonts();

  function effectiveVideoRendition(entry: WorkerVideoEntry, options?: PictureWorkerPresentOptions) {
    const override: PictureProgramVideoSourceOverride | undefined = options?.sourceRenditions?.[entry.id];
    const rawUrl = override?.url || entry.url;
    return {
      url: rawUrl ? resolveRuntimeUrl(rawUrl) : "",
      interpretation: override?.interpretation || entry.interpretation,
      packedAlpha: override !== undefined ? override.packedAlpha : entry.packedAlpha,
    };
  }

  function videoL2CacheKey(
    url: string,
    decodeIndex: number,
    origin: "coded" | "normalized",
    rendition: {
      readonly interpretation: PictureProgramVideoSourceState["interpretation"];
      readonly packedAlpha: VideoPackedAlpha | undefined;
    },
    outputLinear: boolean,
  ): string {
    const interp = rendition.interpretation;
    const pic = interp?.picture;
    const sar = interp?.sampleAspectRatio;
    return `${url}\u0000${decodeIndex}\u0000${origin}\u0000${outputLinear ? "1" : "0"}\u0000${rendition.packedAlpha ?? ""}\u0000${interp?.rotationDegrees ?? 0}\u0000${sar ? `${sar.numerator}/${sar.denominator}` : "1/1"}\u0000${pic ? `${pic.colorPrimaries}:${pic.colorTransfer}:${pic.colorMatrix}:${pic.colorRange}:${pic.alphaMode}` : ""}`;
  }

  function isReverseVideoFrame(entry: WorkerVideoEntry, frame: number): boolean {
    const cur = entry.frames[frame];
    if (cur == null) return false;
    const curSec = seconds(cur.position);
    const next = findAdjacentDistinctFrame(entry, frame, 1, curSec);
    if (next !== null) {
      if (next.sec > curSec + 1e-6) return false;
      return !isTrajectoryDiscontinuity(entry, frame, next.frame);
    }
    const prev = findAdjacentDistinctFrame(entry, frame, -1, curSec);
    if (prev !== null && prev.sec > curSec + 1e-6) {
      return !isTrajectoryDiscontinuity(entry, prev.frame, frame);
    }
    return false;
  }

  function shouldUseL2VideoCache(
    entry: WorkerVideoEntry,
    rendition: { readonly packedAlpha: VideoPackedAlpha | undefined },
    _mode: WebCodecsDecodeMode,
    isInteractiveOverride: boolean,
    sharedUrlCount: number,
    isReverse = false,
  ): boolean {
    if (entry.outputColorMode === "mixed") return false;
    // Keep Preview and Export on identical GPU sampling paths:
    // - Plain single-use forward videos (both sRGB and linear-sRGB) render directly or via pooled
    //   per-frame surfaces without flooding the shared L2 video texture cache or forcing extra submits.
    // - Temporal echo/motion-blur, frame-blend, vertical-stack alpha, shared-URL fan-out, reverse clips,
    //   and Tier-0 interactive overrides bake into L2 `GPUTexture` and close raw `VideoFrame`s immediately to free DPB.
    return (
      isInteractiveOverride
      || isReverse
      || entry.temporalSpecs !== null
      || entry.reconstruction === "frame-blend"
      || rendition.packedAlpha === "vertical-stack"
      || sharedUrlCount > 1
    );
  }

  type SingleDecodedPart = {
    readonly source: VideoSourceLike | null;
    readonly gpuCacheKey: string | null;
    readonly decodeIndex?: number;
    readonly release: () => void;
  };

  async function readVideoFrame(
    entry: WorkerVideoEntry,
    frame: number,
    mode: WebCodecsDecodeMode,
    options: PictureWorkerPresentOptions | undefined,
    signal: AbortSignal,
    retainBehindUs = 0,
    l2Options: {
      readonly allowL2Read: boolean;
      readonly allowL2Bake: boolean;
      readonly isInteractiveOverride: boolean;
      readonly sharedUrlCount: number;
    } = { allowL2Read: false, allowL2Bake: false, isInteractiveOverride: false, sharedUrlCount: 1 },
  ): Promise<AcquiredVideoSample | undefined> {
    signal.throwIfAborted();
    const sample = entry.frames[frame];
    if (sample == null) return undefined;
    const rendition = effectiveVideoRendition(entry, options);
    if (!videoPool.supported || !rendition.url) {
      throw new Error("WebCodecs VideoDecoder is unavailable for video source " + entry.id + ".");
    }
    const budget = state.document.compositor?.videoTemporalBudgets?.[entry.id];
    const effectiveRetainUs = Math.max(retainBehindUs, budget?.maxRetainBehindUs ?? 0);
    const reconstruction = entry.reconstruction ?? "sided";
    const targetSec = seconds(sample.position);
    const outputLinear = entry.outputColorMode === "linear";
    const isReverse = isReverseVideoFrame(entry, frame);
    const useL2 = shouldUseL2VideoCache(entry, rendition, mode, l2Options.isInteractiveOverride, l2Options.sharedUrlCount, isReverse);
    const comp = useL2 && (l2Options.allowL2Read || l2Options.allowL2Bake) ? getCurrentCompositor() : null;
    const canReadL2 = Boolean(useL2 && l2Options.allowL2Read && comp && comp.isAlive());
    const canBakeL2 = Boolean(useL2 && l2Options.allowL2Bake && comp && comp.isAlive());

    // Block-window reverse L2 prefill: decode up to B upcoming reverse source frames in ascending
    // PTS order (1 GOP seek, 0 B-frame/sequential resets) into existing L2 GPUTextures so reverse
    // playback drops from O(G^2) to O(G^2/B).
    const prefillReverseBlockToL2 = async (targetDecodeIndex: number, targetPtsUs: number): Promise<SingleDecodedPart | null> => {
      const dims = videoPool.getTrackDimensions(rendition.url);
      const srcPixels = dims ? dims.width * dims.height : (state.canvas.width * state.canvas.height);
      const maxBlock = srcPixels > 2560 * 1440 ? (outputLinear ? 3 : 6) : (outputLinear ? 8 : 16);
      const blockByDecodeIndex = new Map<number, { ptsUs: number; maxDelta: number }>([
        [targetDecodeIndex, { ptsUs: targetPtsUs, maxDelta: 0 }],
      ]);
      let prevFrame = frame;
      let prevSec = targetSec;
      for (let f = frame + 1; f < entry.frames.length; f++) {
        const s = entry.frames[f];
        if (s == null) break;
        const sSec = seconds(s.position);
        if (sSec > prevSec + 1e-6 || isTrajectoryDiscontinuity(entry, prevFrame, f)) break;
        prevFrame = f;
        prevSec = sSec;
        const res = videoPool.resolveSampleAtTime(rendition.url, sSec, s.side, reconstruction);
        if (res === null) break;
        const delta = f - frame;
        const existingPrimary = blockByDecodeIndex.get(res.primaryDecodeIndex);
        if (existingPrimary !== undefined) {
          existingPrimary.maxDelta = delta;
        } else if (blockByDecodeIndex.size < maxBlock) {
          blockByDecodeIndex.set(res.primaryDecodeIndex, { ptsUs: res.primaryPtsUs, maxDelta: delta });
        } else {
          break;
        }
        if (res.secondaryDecodeIndex !== undefined && res.secondaryPtsUs !== undefined) {
          const existingSec = blockByDecodeIndex.get(res.secondaryDecodeIndex);
          if (existingSec !== undefined) {
            existingSec.maxDelta = delta;
          } else if (blockByDecodeIndex.size < maxBlock) {
            blockByDecodeIndex.set(res.secondaryDecodeIndex, { ptsUs: res.secondaryPtsUs, maxDelta: delta });
          }
        }
      }
      if (blockByDecodeIndex.size <= 1) return null;
      // Sort strictly by presentation timestamp (`ptsUs`) ascending so B-frame streams never step
      // backwards in PTS order and cause sequential L1 pruning / decoder resets.
      const sorted = [...blockByDecodeIndex.entries()]
        .sort((a, b) => a[1].ptsUs - b[1].ptsUs);
      let targetPart: SingleDecodedPart | null = null;
      try {
        for (const [idx, info] of sorted) {
          signal.throwIfAborted();
          const idxKey = videoL2CacheKey(rendition.url, idx, "coded", rendition, outputLinear);
          if (idx !== targetDecodeIndex) {
            const existing = comp!.acquireCachedVideoFrame(idxKey);
            if (existing !== null) { existing.release(); continue; }
          }
          const acq = await videoPool.decodeAtDecodeIndex(rendition.url, idx, signal, entry.id, "sequential", 0);
          if (acq === null) continue;
          try {
            const baked = comp!.isAlive()
              ? comp!.bakeVideoFrameToCache({
                  key: idxKey,
                  url: rendition.url,
                  source: acq.frame,
                  origin: "coded",
                  interpretation: rendition.interpretation,
                  packedAlpha: rendition.packedAlpha,
                  outputLinear,
                  ...(idx === targetDecodeIndex ? {} : { retainFrames: info.maxDelta + 1 }),
                })
              : null;
            if (baked !== null) {
              acq.release();
              if (idx === targetDecodeIndex) {
                targetPart = { source: null, gpuCacheKey: baked.key, decodeIndex: idx, release: baked.release };
              } else {
                baked.release();
              }
            } else if (idx === targetDecodeIndex) {
              targetPart = { source: acq.frame, gpuCacheKey: null, decodeIndex: idx, release: acq.release };
            } else {
              acq.release();
            }
          } catch (bakeErr) {
            acq.release();
            throw bakeErr;
          }
        }
        return targetPart;
      } catch (err) {
        targetPart?.release();
        if (err && typeof err === "object" && (err as { code?: string }).code === "GPU_DEVICE_LOST") throw err;
        if (signal.aborted) throw err;
        return null;
      }
    };

    const acquireSinglePart = async (
      decodeIndex: number | null,
      decodePtsUs?: number,
      extraRetainUs = 0,
    ): Promise<SingleDecodedPart> => {
      const partRetainUs = Math.max(effectiveRetainUs, extraRetainUs);
      if (canReadL2 && decodeIndex !== null) {
        const key = videoL2CacheKey(rendition.url, decodeIndex, "coded", rendition, outputLinear);
        const hit = comp!.acquireCachedVideoFrame(key);
        if (hit !== null) {
          return { source: null, gpuCacheKey: hit.key, decodeIndex, release: hit.release };
        }
      }
      if (isReverse && canBakeL2 && decodeIndex !== null && decodePtsUs !== undefined) {
        const prefilled = await prefillReverseBlockToL2(decodeIndex, decodePtsUs);
        if (prefilled !== null) return prefilled;
      }
      const acquired = decodeIndex !== null
        ? await videoPool.decodeAtDecodeIndex(rendition.url, decodeIndex, signal, entry.id, mode, partRetainUs)
        : await videoPool.decodeAtTime(
            rendition.url,
            targetSec,
            sample.side,
            reconstruction === "frame-blend" ? "sided" : reconstruction,
            signal,
            entry.id,
            mode,
            partRetainUs,
          );
      if (acquired === null) {
        throw new Error("WebCodecs decoder cannot decode video source " + entry.id + " (" + rendition.url + ").");
      }
      const resolvedIdx = decodeIndex ?? videoPool.resolveSampleAtTime(
        rendition.url,
        targetSec,
        sample.side,
        reconstruction === "frame-blend" ? "sided" : reconstruction,
      )?.primaryDecodeIndex ?? null;
      if (canBakeL2 && resolvedIdx !== null && comp!.isAlive()) {
        const key = videoL2CacheKey(rendition.url, resolvedIdx, "coded", rendition, outputLinear);
        try {
          const baked = comp!.bakeVideoFrameToCache({
            key,
            url: rendition.url,
            source: acquired.frame,
            origin: "coded",
            interpretation: rendition.interpretation,
            packedAlpha: rendition.packedAlpha,
            outputLinear,
          });
          if (baked !== null) {
            // Hardware DPB surface is already submitted into L2 GPUTexture — release VideoFrame immediately.
            acquired.release();
            return { source: null, gpuCacheKey: baked.key, decodeIndex: resolvedIdx, release: baked.release };
          }
        } catch (bakeErr) {
          if (bakeErr && typeof bakeErr === "object" && (bakeErr as { code?: string }).code === "GPU_DEVICE_LOST") {
            acquired.release();
            throw bakeErr;
          }
          // Fall back cleanly to keeping the owned VideoFrame for this render.
        }
      }
      return {
        source: acquired.frame,
        gpuCacheKey: null,
        ...(resolvedIdx === null ? {} : { decodeIndex: resolvedIdx }),
        release: acquired.release,
      };
    };

    if (reconstruction === "frame-blend") {
      let resolved = videoPool.resolveSampleAtTime(rendition.url, targetSec, sample.side, "frame-blend");
      if (resolved === null) {
        const ok = await videoPool.probe(rendition.url, signal);
        signal.throwIfAborted();
        if (!ok) {
          throw new Error("WebCodecs decoder cannot decode video source " + entry.id + " (" + rendition.url + ").");
        }
        resolved = videoPool.resolveSampleAtTime(rendition.url, targetSec, sample.side, "frame-blend");
      }
      if (resolved !== null) {
        const pairRetainUs = resolved.secondaryPtsUs !== undefined
          ? Math.max(0, Math.ceil(Math.abs(resolved.secondaryPtsUs - resolved.primaryPtsUs)))
          : 0;
        const partA = await acquireSinglePart(resolved.primaryDecodeIndex, resolved.primaryPtsUs, pairRetainUs);
        if (resolved.secondaryDecodeIndex === undefined || !(resolved.blendAlpha !== undefined && resolved.blendAlpha > 1e-4)) {
          return {
            entry,
            sampleFrame: frame,
            source: partA.source,
            secondarySource: null,
            gpuCacheKey: partA.gpuCacheKey,
            secondaryGpuCacheKey: null,
            blendAlpha: 0,
            origin: "coded",
            interpretation: rendition.interpretation,
            ...(rendition.packedAlpha === undefined ? {} : { packedAlpha: rendition.packedAlpha }),
            renditionUrl: rendition.url,
            ...(partA.decodeIndex === undefined ? {} : { primaryDecodeIndex: partA.decodeIndex }),
            release: partA.release,
          };
        }
        let partB: SingleDecodedPart;
        try {
          partB = await acquireSinglePart(resolved.secondaryDecodeIndex, resolved.secondaryPtsUs, pairRetainUs);
        } catch (err) {
          partA.release();
          throw err;
        }
        let released = false;
        return {
          entry,
          sampleFrame: frame,
          source: partA.source,
          secondarySource: partB.source,
          gpuCacheKey: partA.gpuCacheKey,
          secondaryGpuCacheKey: partB.gpuCacheKey,
          blendAlpha: resolved.blendAlpha,
          origin: "coded",
          interpretation: rendition.interpretation,
          ...(rendition.packedAlpha === undefined ? {} : { packedAlpha: rendition.packedAlpha }),
          renditionUrl: rendition.url,
          ...(partA.decodeIndex === undefined ? {} : { primaryDecodeIndex: partA.decodeIndex }),
          ...(partB.decodeIndex === undefined ? {} : { secondaryDecodeIndex: partB.decodeIndex }),
          release() {
            if (released) return;
            released = true;
            partA.release();
            partB.release();
          },
        };
      }
    }

    let resolved = videoPool.resolveSampleAtTime(rendition.url, targetSec, sample.side, reconstruction);
    if (resolved === null && isReverse) {
      const ok = await videoPool.probe(rendition.url, signal);
      signal.throwIfAborted();
      if (ok) resolved = videoPool.resolveSampleAtTime(rendition.url, targetSec, sample.side, reconstruction);
    }
    const part = await acquireSinglePart(resolved?.primaryDecodeIndex ?? null, resolved?.primaryPtsUs);
    return {
      entry,
      sampleFrame: frame,
      source: part.source,
      secondarySource: null,
      gpuCacheKey: part.gpuCacheKey,
      secondaryGpuCacheKey: null,
      blendAlpha: 0,
      origin: "coded",
      interpretation: rendition.interpretation,
      ...(rendition.packedAlpha === undefined ? {} : { packedAlpha: rendition.packedAlpha }),
      renditionUrl: rendition.url,
      ...(part.decodeIndex === undefined ? {} : { primaryDecodeIndex: part.decodeIndex }),
      release: part.release,
    };
  }

  async function readVideoEntryForFrame(
    entry: WorkerVideoEntry,
    frame: number,
    mode: WebCodecsDecodeMode,
    options: PictureWorkerPresentOptions | undefined,
    signal: AbortSignal,
    l2Options: {
      readonly allowL2Read: boolean;
      readonly allowL2Bake: boolean;
      readonly isInteractiveOverride: boolean;
      readonly sharedUrlCount: number;
    },
  ): Promise<AcquiredVideoSample[]> {
    const temporal = videoTemporalSamplesFor(entry, frame);
    if (temporal === null) {
      const single = await readVideoFrame(entry, frame, mode, options, signal, 0, l2Options);
      return single ? [single] : [];
    }
    if (temporal.frames.length === 0) return [];
    const list: AcquiredVideoSample[] = [];
    try {
      for (const df of temporal.frames) {
        signal.throwIfAborted();
        const val = await readVideoFrame(entry, df, mode, options, signal, temporal.retainBehindUs, l2Options);
        if (val) list.push(val);
      }
      return list;
    } catch (err) {
      releaseVideoBatch({ values: list });
      throw err;
    }
  }

  function countActiveVideoUrls(frame: number, options?: PictureWorkerPresentOptions): Map<string, number> {
    const counts = new Map<string, number>();
    for (const entry of videos) {
      if (!entry.temporalSpecs && entry.frames[frame] == null) continue;
      const rendition = effectiveVideoRendition(entry, options);
      if (!rendition.url) continue;
      counts.set(rendition.url, (counts.get(rendition.url) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * Promotes any eligible raw-VideoFrame items from a background-prefetched capture batch into L2 GPUTextures
   * once the GPU command encoder is idle, immediately closing raw VideoFrames to free hardware DPB surfaces.
   */
  function promoteBatchToL2(
    values: AcquiredVideoSample[],
    mode: WebCodecsDecodeMode,
    urlCounts: ReadonlyMap<string, number>,
  ): void {
    const comp = getCurrentCompositor();
    if (!comp || !comp.isAlive()) return;
    for (let i = 0; i < values.length; i++) {
      const val = values[i]!;
      if (!val.renditionUrl || (val.source === null && val.secondarySource === null)) continue;
      const sharedUrlCount = urlCounts.get(val.renditionUrl) ?? 1;
      const isReverse = isReverseVideoFrame(val.entry, val.sampleFrame);
      if (!shouldUseL2VideoCache(val.entry, { packedAlpha: val.packedAlpha }, mode, false, sharedUrlCount, isReverse)) continue;
      const outputLinear = val.entry.outputColorMode === "linear";
      let nextSource = val.source;
      let nextSecondarySource = val.secondarySource;
      let nextKey = val.gpuCacheKey;
      let nextSecondaryKey = val.secondaryGpuCacheKey;
      const cleanups: (() => void)[] = [];
      let bakedAny = false;

      if (val.source !== null && val.primaryDecodeIndex !== undefined) {
        const key = videoL2CacheKey(val.renditionUrl, val.primaryDecodeIndex, val.origin, {
          interpretation: val.interpretation,
          packedAlpha: val.packedAlpha,
        }, outputLinear);
        try {
          const baked = comp.bakeVideoFrameToCache({
            key,
            url: val.renditionUrl,
            source: val.source,
            origin: val.origin,
            interpretation: val.interpretation,
            packedAlpha: val.packedAlpha,
            outputLinear,
          });
          if (baked !== null) {
            nextSource = null;
            nextKey = baked.key;
            cleanups.push(baked.release);
            bakedAny = true;
          }
        } catch { /* leave original source intact */ }
      }
      if (val.secondarySource !== null && val.secondaryDecodeIndex !== undefined) {
        const key = videoL2CacheKey(val.renditionUrl, val.secondaryDecodeIndex, val.origin, {
          interpretation: val.interpretation,
          packedAlpha: val.packedAlpha,
        }, outputLinear);
        try {
          const baked = comp.bakeVideoFrameToCache({
            key,
            url: val.renditionUrl,
            source: val.secondarySource,
            origin: val.origin,
            interpretation: val.interpretation,
            packedAlpha: val.packedAlpha,
            outputLinear,
          });
          if (baked !== null) {
            nextSecondarySource = null;
            nextSecondaryKey = baked.key;
            cleanups.push(baked.release);
            bakedAny = true;
          }
        } catch { /* leave original secondarySource intact */ }
      }
      if (!bakedAny) continue;
      if (nextSource === null && nextSecondarySource === null) {
        try { val.release?.(); } catch {}
        let released = false;
        values[i] = {
          ...val,
          source: null,
          secondarySource: null,
          gpuCacheKey: nextKey,
          secondaryGpuCacheKey: nextSecondaryKey,
          release() {
            if (released) return;
            released = true;
            for (const fn of cleanups) fn();
          },
        };
      } else {
        const origRelease = val.release;
        let released = false;
        values[i] = {
          ...val,
          source: nextSource,
          secondarySource: nextSecondarySource,
          gpuCacheKey: nextKey,
          secondaryGpuCacheKey: nextSecondaryKey,
          release() {
            if (released) return;
            released = true;
            for (const fn of cleanups) fn();
            origRelease?.();
          },
        };
      }
    }
  }

  function applyVideoBatch(values: readonly AcquiredVideoSample[], frame: number): void {
    for (const entry of videos) {
      entry.currentFrameSource = null;
      entry.currentSecondarySource = null;
      entry.currentGpuCacheKey = null;
      entry.currentSecondaryGpuCacheKey = null;
      entry.currentBlendAlpha = 0;
      entry.frameSources = null;
    }
    const byEntry = new Map<WorkerVideoEntry, AcquiredVideoSample[]>();
    for (const val of values) {
      let arr = byEntry.get(val.entry);
      if (!arr) { arr = []; byEntry.set(val.entry, arr); }
      arr.push(val);
    }
    for (const [entry, arr] of byEntry) {
      if (entry.temporalSpecs && entry.temporalSpecs.length > 0) {
        const map = new Map<number, AcquiredVideoSample>();
        for (const val of arr) map.set(val.sampleFrame, val);
        entry.frameSources = map;
        const center = map.get(frame) ?? arr[arr.length - 1];
        if (center) {
          entry.currentFrameSource = center.source;
          entry.currentSecondarySource = center.secondarySource ?? null;
          entry.currentGpuCacheKey = center.gpuCacheKey ?? null;
          entry.currentSecondaryGpuCacheKey = center.secondaryGpuCacheKey ?? null;
          entry.currentBlendAlpha = center.blendAlpha ?? 0;
          entry.currentFrameOrigin = center.origin;
          entry.activeInterpretation = center.interpretation;
          entry.activePackedAlpha = center.packedAlpha;
        }
      } else if (arr.length > 0) {
        const val = arr[0]!;
        entry.currentFrameSource = val.source;
        entry.currentSecondarySource = val.secondarySource ?? null;
        entry.currentGpuCacheKey = val.gpuCacheKey ?? null;
        entry.currentSecondaryGpuCacheKey = val.secondaryGpuCacheKey ?? null;
        entry.currentBlendAlpha = val.blendAlpha ?? 0;
        entry.currentFrameOrigin = val.origin;
        entry.activeInterpretation = val.interpretation;
        entry.activePackedAlpha = val.packedAlpha;
      }
    }
  }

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
  let renderEntries: RenderEntrySpan[] = entries.map(entry => ({ entry, spans: spansById(entry.id) }));
  let renderAt = indexFrameWork(renderEntries);

  function activeRenders(frame: number): WorkerVisualRuntime[] {
    const active: WorkerVisualRuntime[] = [];
    const frameEntries = renderAt(frame);
    const activeCanvasIds = new Set<string>();
    for (const { entry } of frameEntries) activeCanvasIds.add(entry.id);
    lastActiveCanvasIds = activeCanvasIds;
    for (const { entry } of frameEntries) {
      if (!rendersById.has(entry.id)) rendersById.set(entry.id, prepareRender(entry));
      const render = rendersById.get(entry.id);
      if (render) {
        active.push(render);
        render.lastUsedFrame = frame;
      }
    }
    recordWebGlPeak();
    evictWebGlBudget(activeCanvasIds, 0);
    evictOtherCanvasBudget(activeCanvasIds);
    return active;
  }

  function decodeImages(frame: number, signal: AbortSignal): Promise<unknown> | null {
    if (imageNodes.size === 0) return null;
    const pending: Promise<ImageBitmap>[] = [];
    for (const rec of imageNodes.values()) {
      if (!inFrame(rec.spans, frame)) continue;
      if (rec.bitmap && rec.bitmap.width > 0) continue;
      pending.push(waitForFrame(startImageLoad(rec), signal));
    }
    return pending.length ? Promise.all(pending) : null;
  }

  function warmUpcomingImages(frame: number, horizon: number): void {
    const end = Math.min(state.frameCount, frame + horizon + 1);
    for (const rec of imageNodes.values()) {
      if (rec.started) continue;
      if (rec.spans.some(span => span.end > frame && span.start < end)) {
        void startImageLoad(rec);
      }
    }
  }

  function warmDecoder(frame: number, options?: PictureWorkerPresentOptions): void {
    const horizon = Math.max(options?.lookAhead || 0, 60);
    warmUpcomingImages(frame, Math.max(horizon, 90));
    const limit = frame + horizon + 1;
    const upcoming: { readonly entry: WorkerVideoEntry; readonly nextFrame: number }[] = [];
    for (const entry of videos) {
      if (entry.frames[frame] !== null) continue;
      for (let future = frame + 1; future < Math.min(limit, entry.frames.length); future++) {
        if (entry.frames[future] == null) continue;
        upcoming.push({ entry, nextFrame: future });
        break;
      }
    }
    upcoming.sort((a, b) => a.nextFrame - b.nextFrame);
    for (const item of upcoming.slice(0, 3)) {
      const rendition = effectiveVideoRendition(item.entry, options);
      if (videoPool.supported && rendition.url) {
        videoPool.prefetch(rendition.url);
      }
    }
  }

  function disposeCanvasLeaves(): void {
    for (const [id, entry] of [...rendersById]) {
      if (entry) {
        try { entry.dispose(); } catch {}
        rendersById.delete(id);
      }
    }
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
    getOutputFrames: () => outputFrames,
    getRgbTransfers: () => rgbTransfers,
    getLutTables: () => lutTables,
    getVideosById: () => videosById,
    getRendersById: () => rendersById as Map<string, RuntimeVisualEntry>,
    getImageBitmap,
    getFontCatalogKey,
    waitForFrame,
    programmeFrameAt,
    nearestSlot,
    grainFrameAt,
    timeEval,
    readTime,
    seconds,
    formatComponentError,
  };

  let videoPool!: WebCodecsVideoPool;
  let prefetchedCapture: {
    readonly frame: number;
    readonly controller: AbortController;
    readonly promise: Promise<{ readonly values: AcquiredVideoSample[] }>;
  } | null = null;

  const resolvedPreferredBackend = input.preferredBackend ?? resolveQueryGpuBackend();
  const gpuDevice = createDisplaySurface({
    getCanvasSize: () => state.canvas,
    ...(input.canvas === undefined ? {} : { externalCanvas: input.canvas }),
    ...(input.mode === undefined ? {} : { initialMode: input.mode }),
    createCompositor: (canvas, epoch, onDeviceLost) =>
      createPictureCompositor(canvas, epoch, onDeviceLost, compositorHostDeps, {
        ...(resolvedPreferredBackend === undefined ? {} : { preferredBackend: resolvedPreferredBackend }),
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

  if (input.onDeviceState) {
    gpuDevice.subscribe((event) => {
      const gpuInfo = event.state === "ready"
        ? (gpuDevice.getCurrentCompositor()?.getGpuInfo() as { readonly hardwareAccelerated?: boolean } | undefined)
        : undefined;
      input.onDeviceState!({
        ...event,
        ...(typeof gpuInfo?.hardwareAccelerated === "boolean" ? { hardwareGpu: gpuInfo.hardwareAccelerated } : {}),
      });
    });
  }

  const getCurrentCompositor = (): PictureCompositor | undefined =>
    gpuDevice.getCurrentCompositor() as PictureCompositor | undefined;
  const getCompositor = (): PictureCompositor => gpuDevice.ensureCompositor() as PictureCompositor;
  const isSoftwareGpu = (): boolean => getCurrentCompositor()?.getGpuInfo().hardwareAccelerated === false;

  videoPool = createWebCodecsVideoPool({
    waitForFrame,
    presentExternalFrame: (source, density) => gpuDevice.presentExternalFrame(source, density),
    maxActiveDecoders: input.mode === "headless" ? 4 : 6,
    preferSoftware: isSoftwareGpu,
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
    activate(selection);
    const pendingImages = [...imageNodes.values()]
      .filter(rec => rec.started && rec.bitmap === null && rec.promise !== null)
      .map(rec => waitForFrame(rec.promise!, signal));
    if (pendingImages.length > 0) await Promise.all(pendingImages);
    await ensureFontsReady(signal);
    if (selection === undefined || selection.length > 0) {
      const active = activeRenders(firstFrame);
      await waitForFrame(Promise.all(active.filter(entry => !entry.ready).map(entry => entry.readyPromise)), signal);
      checkActiveEntries(active);
    }
    try { getCompositor().precompileShaders?.(); } catch {}
    checkVisual();
  }

  async function presentFrame(
    frame: number,
    options: PictureWorkerPresentOptions | undefined,
    signal: AbortSignal,
    playing: boolean,
  ): Promise<RenderFrameResult> {
    assertFrame(frame);
    if (fontsDirty) await ensureFontsReady(signal);
    signal.throwIfAborted();
    const activeEntries = activeRenders(frame);
    checkActiveEntries(activeEntries);
    const pendingCanvas = activeEntries.filter(entry => !entry.ready);
    if (playing && pendingCanvas.length > 0) {
      checkVisual();
      warmDecoder(frame, options);
      return { hit: "hold", provisional: true, cached: false, presented: false };
    }
    const nodeOverrides = options?.nodeOverrides as readonly CompositorNodeOverride[] | undefined;
    const density = gpuDevice.getEffectiveDensity(options?.density ?? 1);
    const comp = (await gpuDevice.ensureReady(signal)) as PictureCompositor;
    const framePolicy: CompositorPolicy | null = nodeOverrides?.length
      ? { nodeOverrides, motionBlurSamplesCap: PICTURE_MOTION_BLUR_SAMPLES.draft, ...(playing ? { holdOnProvisional: true } : {}) }
      : options?.draft || (options?.policyMode === "realtime" && density < 1)
        ? { motionBlurSamplesCap: PICTURE_MOTION_BLUR_SAMPLES.draft, ...(playing ? { holdOnProvisional: true } : {}) }
        : playing ? { holdOnProvisional: true } : null;
    try {
      if (nodeOverrides && interactiveFrame?.frame === frame && interactiveFrame.comp === comp) {
        signal.throwIfAborted();
        const result = await comp.renderFrame(frame, signal, density, framePolicy, true);
        if (!nodeOverrides.length) releaseInteractiveFrame();
        return result;
      }
      releaseInteractiveFrame();
      const prepared: AcquiredVideoSample[] = [];
      try {
        const imgWait = decodeImages(frame, signal);
        const tasks: Promise<unknown>[] = [];
        if (imgWait) tasks.push(imgWait);
        const urlCounts = countActiveVideoUrls(frame, options);
        const decodeMode: WebCodecsDecodeMode = playing ? "sequential" : "scrub";
        const isInteractiveOverride = Boolean(nodeOverrides?.length);
        for (const entry of videos) {
          if (!entry.temporalSpecs && entry.frames[frame] == null) {
            entry.currentFrameSource = null;
            entry.currentSecondarySource = null;
            entry.currentGpuCacheKey = null;
            entry.currentSecondaryGpuCacheKey = null;
            entry.currentBlendAlpha = 0;
            entry.frameSources = null;
            continue;
          }
          const rendition = effectiveVideoRendition(entry, options);
          const sharedUrlCount = rendition.url ? (urlCounts.get(rendition.url) ?? 1) : 1;
          tasks.push((async () => {
            const list = await readVideoEntryForFrame(entry, frame, decodeMode, options, signal, {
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
        applyVideoBatch(prepared, frame);
        if (!playing && pendingCanvas.length > 0) {
          await waitForFrame(Promise.all(pendingCanvas.map(entry => entry.readyPromise)), signal);
          signal.throwIfAborted();
        }
        checkActiveEntries(activeEntries);
        warmDecoder(frame, options);
        if (fontsDirty) await ensureFontsReady(signal);
        signal.throwIfAborted();
        checkVisual();
        const rendered = await comp.renderFrame(
          frame,
          signal,
          density,
          framePolicy,
          true,
        );
        if (nodeOverrides?.length && !signal.aborted && comp === gpuDevice.getCurrentCompositor()) {
          interactiveFrame = { frame, comp, values: prepared };
        }
        return rendered;
      } finally {
        if (interactiveFrame?.values !== prepared) releaseVideoBatch({ values: prepared });
      }
    } catch (error) {
      releaseInteractiveFrame();
      if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST") {
        gpuDevice.markLost((error as Error).message || "present");
      }
      throw error;
    }
  }

  let installedRevision = 0;
  let activeCaptureCount = 0;

  function applyProgramUpdate(update: PictureProgramUpdate, nextBaseUrl?: string): { readonly revision: number } {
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

    if (
      Object.keys(update.state).length === 0
      && Object.keys(update.spans.upsert).length === 0
      && update.spans.remove.length === 0
      && Object.keys(update.document).every(key => key === "lutTables" || key === "compositor" || key === "segments" || key === "fonts")
      && !fontsChanged
    ) {
      state = { ...state, document: { ...state.document, ...update.document, spans: nodeSpans, transfers: typedTransfers } };
      rgbTransfers = state.document.transfers;
      if (update.document.lutTables !== undefined) {
        gpuDevice.getCurrentCompositor()?.clearTables();
        lutTables = structuredClone(state.document.lutTables) as LutTableEntry[];
      }
      if (update.document.compositor !== undefined) refreshVideoTemporalSpecs();
      syncImageNodes();
      installedRevision = update.revision;
      return { revision: installedRevision };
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
      if (
        fontsChanged || !old || !same(old.data, entry.data) || !same(old.resources, entry.resources)
        || !same(old.reference, entry.reference) || !same(old.outset, entry.outset)
        || setups[old.setup] !== next.document.setups[entry.setup]
        || (old.prepare === undefined ? undefined : setups[old.prepare]) !== (entry.prepare === undefined ? undefined : next.document.setups[entry.prepare])
        || !same(old.temporal, entry.temporal)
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
        if (entry.sourceTime === undefined) delete runtime.sourceTime;
        if (entry.controls === undefined) delete runtime.controls;
        Object.assign(runtime, entry);
      }
    }
    const liveSetups = new Set(setups);
    for (const script of [...setupFactories.keys()]) if (!liveSetups.has(script)) setupFactories.delete(script);
    for (const script of [...prepareFactories.keys()]) if (!liveSetups.has(script)) prepareFactories.delete(script);
    outputFrames = state.document.outputFrames;
    sampleIndices = outputFrames === null
      ? null
      : new Map(outputFrames.map((frame, index) => [frame, index]));
    sourcePlans = state.sources;
    rgbTransfers = state.document.transfers;
    if (update.document.lutTables !== undefined) {
      gpuDevice.getCurrentCompositor()?.clearTables();
      lutTables = structuredClone(state.document.lutTables) as LutTableEntry[];
    }
    videos = sourcePlans.map(plan => {
      const old = oldVideos.get(plan.id);
      if (old) {
        oldVideos.delete(plan.id);
        return Object.assign(old, plan, {
          activeInterpretation: plan.interpretation,
          activePackedAlpha: plan.packedAlpha,
        });
      }
      return createVideo(plan);
    });
    videosById = new Map(videos.map(entry => [entry.id, entry]));
    refreshVideoTemporalSpecs();
    const liveVideoUrls = new Set(videos.map(entry => entry.url ? resolveRuntimeUrl(entry.url) : "").filter(Boolean));
    for (const entry of oldVideos.values()) {
      videoPool.releaseStream(entry.id);
      const resolved = entry.url ? resolveRuntimeUrl(entry.url) : "";
      if (resolved && !liveVideoUrls.has(resolved)) {
        videoPool.releaseUrl(resolved);
        getCurrentCompositor()?.releaseCachedVideoFramesForUrl(resolved);
      }
    }
    if (liveVideoUrls.size === 0) {
      videoPool.clear();
      getCurrentCompositor()?.clearVideoFrameCache();
    }
    const didFontsChange = syncFonts() || fontsChanged;
    syncImageNodes();
    renderEntries = entries.map(entry => ({ entry, spans: spansById(entry.id) }));
    renderAt = indexFrameWork(renderEntries);
    if (didFontsChange) gpuDevice.getCurrentCompositor()?.invalidateAllLeaves();
    else for (const id of resetEntries) gpuDevice.getCurrentCompositor()?.invalidateLeaf(id);
    gpuDevice.getCurrentCompositor()?.pruneLive(liveCompIds, new Set(videos.map(entry => entry.id)));
    if (canvasResized) gpuDevice.getCurrentCompositor()?.clearSurfacePool?.();
    gpuDevice.getCurrentCompositor()?.precompileShaders?.();
    installedRevision = update.revision;
    return { revision: installedRevision };
  }

  function releaseVideoBatch(batch: { readonly values: readonly AcquiredVideoSample[] } | undefined): void {
    if (!batch) return;
    for (const value of batch.values) {
      if (value && value.release) {
        if (
          (value.source !== null && value.entry.currentFrameSource === value.source)
          || (value.gpuCacheKey !== null && value.entry.currentGpuCacheKey === value.gpuCacheKey)
        ) {
          value.entry.currentFrameSource = null;
          value.entry.currentSecondarySource = null;
          value.entry.currentGpuCacheKey = null;
          value.entry.currentSecondaryGpuCacheKey = null;
          value.entry.currentBlendAlpha = 0;
        }
        if (value.entry.frameSources && value.entry.frameSources.get(value.sampleFrame) === value) {
          value.entry.frameSources.delete(value.sampleFrame);
        }
        try { value.release(); } catch {}
      }
    }
  }

  function clearCapturePrefetch(): void {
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
  ): Promise<{ readonly values: AcquiredVideoSample[] }> {
    if (videos.length === 0) return Promise.resolve({ values: [] });
    const mode: WebCodecsDecodeMode = captureSequentialMode ? "sequential" : "scrub";
    const urlCounts = countActiveVideoUrls(frame, undefined);
    return Promise.allSettled(videos.map(entry => {
      const rendition = effectiveVideoRendition(entry, undefined);
      const sharedUrlCount = rendition.url ? (urlCounts.get(rendition.url) ?? 1) : 1;
      return readVideoEntryForFrame(entry, frame, mode, undefined, signal, {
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
      if (isReverseVideoFrame(entry, frame)) return;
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

  async function prepareFrameForCapture(frame: number, signal: AbortSignal): Promise<{ readonly release: () => void }> {
    signal.throwIfAborted();
    const preImg = decodeImages(frame, signal);
    if (preImg) await waitForFrame(preImg, signal);
    if (fontsDirty) await ensureFontsReady(signal);
    signal.throwIfAborted();
    const activeEntries = activeRenders(frame);
    checkActiveEntries(activeEntries);
    const pendingCanvas = activeEntries.filter(entry => !entry.ready);
    if (pendingCanvas.length > 0) await waitForFrame(Promise.all(pendingCanvas.map(entry => entry.readyPromise)), signal);
    signal.throwIfAborted();
    checkActiveEntries(activeEntries);
    let videoPromise: Promise<{ readonly values: AcquiredVideoSample[] }>;
    let fromPrefetch = false;
    if (prefetchedCapture && prefetchedCapture.frame === frame) {
      const hit = prefetchedCapture;
      prefetchedCapture = null;
      fromPrefetch = true;
      videoPromise = waitForFrame(hit.promise, signal);
    } else {
      if (prefetchedCapture) clearCapturePrefetch();
      videoPromise = decodeVideosBatch(frame, signal, true);
    }
    const batch = await videoPromise;
    const releaseAll = (): void => releaseVideoBatch(batch);
    try {
      signal.throwIfAborted();
      if (fromPrefetch && batch.values.length > 0) {
        const mode: WebCodecsDecodeMode = captureSequentialMode ? "sequential" : "scrub";
        promoteBatchToL2(batch.values, mode, countActiveVideoUrls(frame, undefined));
      }
      applyVideoBatch(batch.values, frame);
      if (fontsDirty) await ensureFontsReady(signal);
      signal.throwIfAborted();
      checkVisual();
      return { release: releaseAll };
    } catch (error) {
      releaseAll();
      throw error;
    }
  }

  async function renderCompositorFrameForCapture(
    frame: number,
    signal: AbortSignal,
    density: number,
    presentToScreen: boolean | undefined,
    packOutput: { readonly alpha: "opaque" | "straight"; readonly background?: string; readonly readbackSlot: 0 | 1 } | null = null,
    allowRecover = true,
  ): Promise<void> {
    gpuDevice.setMode("headless");
    const maxAttempts = allowRecover ? 2 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const comp = (await gpuDevice.ensureReady(signal)) as PictureCompositor;
      try {
        await comp.renderFrame(frame, signal, density, null, presentToScreen, null, null, packOutput);
        return;
      } catch (error) {
        if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST" && attempt === 0 && allowRecover) {
          gpuDevice.markLost((error as Error).message || "capture-render");
          continue;
        }
        throw error;
      }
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
        await renderCompositorFrameForCapture(frame, signal, 1, true, null, true);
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
    async renderFrameToPackSlot(frame, slot, alpha, background, allowRecover, signal, nextPrefetchFrame) {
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
            ...(background !== undefined ? { background } : {}),
            readbackSlot: slot,
          },
          allowRecover,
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
      peakWebGlCanvasContexts = countLiveWebGlCanvasContexts();
      try { gpuDevice.getCurrentCompositor()?.resetRenderStats?.(); } catch {}
    },
    getRenderStats() {
      const base = (() => {
        try { return gpuDevice.getCurrentCompositor()?.getRenderStats?.() ?? { leafRasterizations: 0 }; }
        catch { return { leafRasterizations: 0 }; }
      })();
      return { ...base, peakWebGlCanvasContexts: Math.max(peakWebGlCanvasContexts, countLiveWebGlCanvasContexts()) };
    },
  });

  let captureRgbaScratch: Uint8Array | null = null;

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
      release = (await prepareFrameForCapture(frame, signal)).release;
      const alpha: "opaque" | "straight" = transparent ? "straight" : "opaque";
      const background = transparent ? undefined : state.canvas.background;
      await renderCompositorFrameForCapture(
        frame,
        signal,
        1,
        false,
        { alpha, ...(background !== undefined ? { background } : {}), readbackSlot: 0 },
        true,
      );
      const { width, height } = state.canvas;
      const needed = width * height * 4;
      if (captureRgbaScratch === null || captureRgbaScratch.byteLength !== needed) {
        captureRgbaScratch = new Uint8Array(needed);
      }
      await getCompositor().readPackedSlot(0, captureRgbaScratch, signal);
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
      activeCaptureCount -= 1;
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
      }
      throw error;
    } finally {
      clearCapturePrefetch();
      captureSequentialMode = false;
      activeCaptureCount -= 1;
      if (activeCaptureCount === 0 && pendingBackgroundHibernate && backgroundPaused) {
        pendingBackgroundHibernate = false;
        hibernateIdleResources();
      }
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
      activeCaptureCount -= 1;
      if (activeCaptureCount === 0 && pendingBackgroundHibernate && backgroundPaused) {
        pendingBackgroundHibernate = false;
        hibernateIdleResources();
      }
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
    clearCapturePrefetch();
    videoPool.resetDecoders();
    disposeCanvasLeaves();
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
    for (const rec of imageNodes.values()) disposeImageRecord(rec);
    imageNodes.clear();
    const fontSet = getFontSet();
    for (const rec of loadedFonts.values()) {
      try { fontSet?.delete?.(rec.face); } catch {}
    }
    loadedFonts.clear();
    videoPool.clear();
    gpuDevice.dispose();
  }

  async function disposeAsync(): Promise<void> {
    await waitGpuQueueIdle();
    dispose();
  }

  return {
    get frameCount() { return state.frameCount; },
    get revision() { return installedRevision; },
    get supportsSegmentDecode() { return videoPool.supported; },
    prepare,
    update: applyProgramUpdate,
    getGpuInfo: () => gpuDevice.getCurrentCompositor()?.getGpuInfo() ?? null,
    async ensureGpuReady(signal?: AbortSignal) {
      gpuDevice.setMode("headless");
      const comp = await gpuDevice.ensureReady(signal);
      return comp.getGpuInfo();
    },
    getDeviceState: () => gpuDevice.getState(),
    warmFrame(frame: number, options?: PictureWorkerPresentOptions) {
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= state.frameCount) return;
      warmDecoder(Math.max(0, frame - 1), options);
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
    clearSegmentDecoders: () => {
      videoPool.clear();
      getCurrentCompositor()?.clearVideoFrameCache();
    },
    captureFrame,
    exportVisualRange,
    exportStills,
    isSafeToHibernate,
    hibernateIdleResources,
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
      } else {
        pendingBackgroundHibernate = true;
      }
    }, BACKGROUND_PAUSE_HIBERNATE_MS);
  } else {
    clearBackgroundHibernateTimer();
    pendingBackgroundHibernate = false;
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
    const code = (error as { readonly code?: unknown }).code;
    return {
      message: error.message || String(error),
      ...(error.name ? { name: error.name } : {}),
      ...(typeof code === "string" ? { code } : {}),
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

      if (runtime === null) {
        throw new Error("Picture Worker is not initialized.");
      }

      switch (req.kind) {
        case "prepare":
          await runtime.prepare(req.selection, controller.signal);
          postWorkerMessage({ kind: "result", id: req.id, value: true });
          return;
        case "update": {
          const updated = runtime.update(req.update, req.baseUrl);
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
          runtime.clearSegmentDecoders();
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
