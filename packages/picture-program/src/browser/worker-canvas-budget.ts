import { decimalToRational, rational } from "@hypit/temporal/algebra";
import type { PictureAnimatedTrack } from "../gpu-compositor.js";
import type { PictureDocument } from "../picture-program.js";
import type { PictureProgramState } from "../program.js";
import { makeSampleInstant, type SampleClock } from "../temporal-footprint.js";
import {
  evalAnimatedParamOn,
  evalAnimatedParamTangentOn,
  evalAnimatedParamVisibleOn,
} from "./animation-eval.js";
import type { PictureCompositor, RuntimeVisualEntry } from "./compositor/index.js";
import type { TimeMapEvaluator } from "./time-map-eval.js";

export type VisualDocEntry = PictureDocument["entries"][number];

export type WorkerVisualRuntime = RuntimeVisualEntry & {
  dispose: () => void;
  state: "preparing" | "ready" | "failed";
  error?: unknown;
  lastUsedFrame?: number;
  canvasContextKind?: string;
  sourceTime?: number;
  controls?: Readonly<Record<string, number>> | undefined;
  animatedParams?: Readonly<Record<string, PictureAnimatedTrack>> | undefined;
};

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...fnArgs: unknown[]) => Promise<unknown>;

const MAX_WEBGL_CANVAS_CONTEXTS = 4;
const MAX_OTHER_CANVAS_LEAVES = 16;

export function formatComponentError(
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

export type WorkerCanvasLeafRegistryDeps = {
  readonly getState: () => PictureProgramState;
  readonly getSetups: () => readonly string[];
  readonly getCompositor: () => PictureCompositor | undefined;
  readonly resolveRuntimeUrl: (rawUrl: string) => string;
  readonly sampleClock: () => SampleClock;
  readonly timeEval: TimeMapEvaluator;
  readonly recordFailure: (error: unknown) => void;
};

export type WorkerCanvasLeafRegistry = {
  readonly rendersById: Map<string, WorkerVisualRuntime | undefined>;
  prepareRender(entry: VisualDocEntry): WorkerVisualRuntime;
  countLiveWebGlCanvasContexts(extraRuntime?: WorkerVisualRuntime | null): number;
  recordWebGlPeak(extraRuntime?: WorkerVisualRuntime | null): void;
  getPeakWebGlCanvasContexts(): number;
  resetPeakWebGlCanvasContexts(): void;
  setLastActiveCanvasIds(ids: Set<string>): void;
  evictWebGlBudget(activeIds: ReadonlySet<string>, reserveSlots?: number): void;
  evictOtherCanvasBudget(activeIds: ReadonlySet<string>): void;
  pruneSetupFactories(liveSetups: ReadonlySet<string>): void;
  disposeAll(): void;
};

export function createWorkerCanvasLeafRegistry(deps: WorkerCanvasLeafRegistryDeps): WorkerCanvasLeafRegistry {
  const rendersById = new Map<string, WorkerVisualRuntime | undefined>();
  const setupFactories = new Map<string, (...args: unknown[]) => unknown>();
  const prepareFactories = new Map<string, (...args: unknown[]) => Promise<unknown>>();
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
    const comp = deps.getCompositor();
    if (entry.temporal?.mode === "sequential" && typeof entry.captureState === "function") {
      try { comp?.saveCanvasCheckpoint?.(id, entry); } catch {}
    }
    try { entry.dispose(); } catch {}
    rendersById.delete(id);
    comp?.invalidateLeaf(id, true);
  }

  function canvasEvictionPriority(entry: WorkerVisualRuntime): number {
    if (entry.temporal?.mode !== "sequential") return 0;
    if (typeof entry.captureState === "function" && typeof entry.restoreState === "function") return 1;
    return 2;
  }

  function evictWebGlBudget(activeIds: ReadonlySet<string>, reserveSlots = 0): void {
    const compositorWebGlSlot = deps.getCompositor()?.getGpuInfo().reservedWebGlContextSlots ?? 0;
    const limit = Math.max(0, MAX_WEBGL_CANVAS_CONTEXTS - compositorWebGlSlot - reserveSlots);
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

  function prepareRender(entry: VisualDocEntry): WorkerVisualRuntime {
    const lifetime = new AbortController();
    const releases: (() => void)[] = [];
    let releaseCanvasContext: (() => void) | null = null;
    const dispose = (): void => {
      lifetime.abort();
      for (const release of releases.splice(0).reverse()) {
        try { release(); } catch (error) { deps.recordFailure(error); }
      }
      if (releaseCanvasContext) {
        const fn = releaseCanvasContext;
        releaseCanvasContext = null;
        try { fn(); } catch {}
      }
    };
    try {
      const state = deps.getState();
      const setups = deps.getSetups();
      const compNode = state.document.compositor.nodes[entry.id];
      const leafMeta = compNode?.kind === "canvas-leaf" ? compNode : undefined;
      const normalizedOutset = Object.freeze({
        top: Math.max(0, Math.ceil(leafMeta?.outset?.top ?? 0)),
        right: Math.max(0, Math.ceil(leafMeta?.outset?.right ?? 0)),
        bottom: Math.max(0, Math.ceil(leafMeta?.outset?.bottom ?? 0)),
        left: Math.max(0, Math.ceil(leafMeta?.outset?.left ?? 0)),
      });
      const initW = Math.max(1, Math.round((leafMeta?.reference.width ?? state.canvas.width) + normalizedOutset.left + normalizedOutset.right));
      const initH = Math.max(1, Math.round((leafMeta?.reference.height ?? state.canvas.height) + normalizedOutset.top + normalizedOutset.bottom));
      const canvas = new OffscreenCanvas(initW, initH);
      const runtime: WorkerVisualRuntime = {
        ...entry,
        ...(leafMeta?.controls === undefined ? {} : { controls: leafMeta.controls }),
        ...(leafMeta?.animatedParams === undefined ? {} : { animatedParams: leafMeta.animatedParams }),
        ...(leafMeta?.temporal === undefined ? {} : { temporal: leafMeta.temporal }),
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
        const url = deps.resolveRuntimeUrl(rawUrl);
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
            (activeContext as { getExtension?: (name: string) => { loseContext?: () => void } | null })
              .getExtension?.("WEBGL_lose_context")?.loseContext?.();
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
          return u === undefined ? undefined : deps.resolveRuntimeUrl(u);
        },
        loadImage,
        reference: leafMeta === undefined ? undefined : Object.freeze({ ...leafMeta.reference }),
        outset: normalizedOutset,
        frameRate: state.frameRate.numerator / state.frameRate.denominator,
        input: (name: string) => runtime.currentInputs?.get(name) ?? null,
        param: (name: string, frame?: number, fallback?: unknown) => {
          const inst = frame === undefined || (runtime.activeInstant !== undefined && frame === runtime.activeInstant.progFrame)
            ? (runtime.activeInstant ?? makeSampleInstant(rational(0n), deps.sampleClock()))
            : makeSampleInstant(Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame), deps.sampleClock());
          return evalAnimatedParamOn(deps.timeEval, runtime, name, inst, fallback);
        },
        paramTangent: (name: string, frame?: number) => {
          const inst = frame === undefined || (runtime.activeInstant !== undefined && frame === runtime.activeInstant.progFrame)
            ? (runtime.activeInstant ?? makeSampleInstant(rational(0n), deps.sampleClock()))
            : makeSampleInstant(Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame), deps.sampleClock());
          return evalAnimatedParamTangentOn(deps.timeEval, runtime, name, inst);
        },
        paramVisible: (name: string, frame?: number) => {
          const inst = frame === undefined || (runtime.activeInstant !== undefined && frame === runtime.activeInstant.progFrame)
            ? (runtime.activeInstant ?? makeSampleInstant(rational(0n), deps.sampleClock()))
            : makeSampleInstant(Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame), deps.sampleClock());
          return evalAnimatedParamVisibleOn(deps.timeEval, runtime, name, inst);
        },
        controlPosition: (name: string, frame?: number) => {
          const inst = frame === undefined || (runtime.activeInstant !== undefined && frame === runtime.activeInstant.progFrame)
            ? (runtime.activeInstant ?? makeSampleInstant(rational(0n), deps.sampleClock()))
            : makeSampleInstant(Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame), deps.sampleClock());
          return deps.timeEval.controlPosition(runtime.controls, name, inst);
        },
      };
      const installCanvas = (prepared: unknown): void => {
        const setupSrc = deps.getSetups()[entry.setup]!;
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

  function pruneSetupFactories(liveSetups: ReadonlySet<string>): void {
    for (const script of [...setupFactories.keys()]) if (!liveSetups.has(script)) setupFactories.delete(script);
    for (const script of [...prepareFactories.keys()]) if (!liveSetups.has(script)) prepareFactories.delete(script);
  }

  function disposeAll(): void {
    for (const [id, entry] of [...rendersById]) {
      if (entry) {
        try { entry.dispose(); } catch {}
        rendersById.delete(id);
      }
    }
  }

  return {
    rendersById,
    prepareRender,
    countLiveWebGlCanvasContexts,
    recordWebGlPeak,
    getPeakWebGlCanvasContexts: () => Math.max(peakWebGlCanvasContexts, countLiveWebGlCanvasContexts()),
    resetPeakWebGlCanvasContexts: () => { peakWebGlCanvasContexts = countLiveWebGlCanvasContexts(); },
    setLastActiveCanvasIds: (ids: Set<string>) => { lastActiveCanvasIds = ids; },
    evictWebGlBudget,
    evictOtherCanvasBudget,
    pruneSetupFactories,
    disposeAll,
  };
}
