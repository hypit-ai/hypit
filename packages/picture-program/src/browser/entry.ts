import { pictureNeedsColorSpaceTransform, type PictureInterpretation, type VideoPackedAlpha } from "@hypit/media";
import { isOpfsUrl } from "./opfs-cache.js";
import {
  addRational,
  compareRational,
  decimalToRational,
  exactTemporalRational,
  multiplyRational,
  rational,
  rationalToNumber,
  subtractRational,
  type ExactTemporalValue,
  type Rational,
} from "@hypit/temporal/algebra";
import { PICTURE_MOTION_BLUR_SAMPLES } from "../gpu-compositor.js";
import type { PictureDocument } from "../picture-program.js";
import type { PictureProgramState, PictureProgramUpdate, PictureProgramVideoSourceOverride, PictureProgramVideoSourceState } from "../program.js";
import {
  collectFrameTemporalFootprint,
  makeSampleInstant,
  type FrameTemporalFootprint,
  type SampleClock,
  type ShutterHost,
  type VideoTemporalQuery,
} from "../temporal-footprint.js";
import { isFrameInUsage, nextFrameInUsage } from "../time-map.js";
import type { PictureFrameSpan } from "../types.js";
import type {
  PictureWorkerDeviceStateEvent,
  PictureWorkerExportRequest,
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
import {
  videoSlotKey,
  type DecodedImage16,
  type LoadedImageSource,
  type PlanarYuvFrame,
  type VideoFrameSlot,
} from "./compositor/types.js";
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
  animatedParams?: Readonly<Record<string, import("../gpu-compositor.js").PictureAnimatedTrack>>;
};

type WorkerVideoEntry = RuntimeVideoEntry;

type AcquiredVideoSample = {
  readonly entry: WorkerVideoEntry;
  readonly slot: VideoFrameSlot;
  readonly renditionUrl: string;
  readonly primaryDecodeIndex?: number;
  readonly secondaryDecodeIndex?: number;
  readonly subframeVarying: boolean;
  readonly needsL2: boolean;
  readonly release: () => void;
};

type ImageNodeRecord = {
  readonly url: string;
  readonly needsCst: boolean;
  spans: FrameSpanPair[];
  started: boolean;
  disposed: boolean;
  bitmap: ImageBitmap | null;
  image16: DecodedImage16 | null;
  promise: Promise<void> | null;
};

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode standard non-interlaced 16-bit PNGs into exact RGBA16 straight samples using built-in `DecompressionStream`. */
async function tryDecode16BitPng(bytes: Uint8Array): Promise<DecodedImage16 | null> {
  if (bytes.byteLength < 33) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null; // "IHDR"
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const bitDepth = bytes[24]!;
  const colorType = bytes[25]!;
  const compression = bytes[26]!;
  const filterMethod = bytes[27]!;
  const interlace = bytes[28]!;
  if (
    bitDepth !== 16
    || compression !== 0
    || filterMethod !== 0
    || interlace !== 0
    || width <= 0
    || height <= 0
    || width > 16384
    || height > 16384
    || (colorType !== 0 && colorType !== 2 && colorType !== 4 && colorType !== 6)
  ) {
    return null;
  }
  if (typeof DecompressionStream !== "function") return null;

  const idatChunks: Uint8Array[] = [];
  let pos = 8;
  while (pos + 12 <= bytes.byteLength) {
    const len = view.getUint32(pos);
    const type = view.getUint32(pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.byteLength) break;
    if (type === 0x49444154) { // "IDAT"
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 0x49454e44) { // "IEND"
      break;
    }
    pos = dataEnd + 4;
  }
  if (idatChunks.length === 0) return null;

  const totalIdat = idatChunks.reduce((sum, c) => sum + c.byteLength, 0);
  const compressed = new Uint8Array(totalIdat);
  let writeOff = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, writeOff);
    writeOff += chunk.byteLength;
  }

  let inflated: Uint8Array;
  try {
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate"));
    inflated = new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const bpp = channels * 2;
  const rowBytes = width * bpp;
  if (inflated.byteLength < height * (rowBytes + 1)) return null;

  const recon = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (rowBytes + 1);
    const filter = inflated[srcRow]!;
    const dstRow = y * rowBytes;
    const prevRow = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const raw = inflated[srcRow + 1 + x]!;
      const a = x >= bpp ? recon[dstRow + x - bpp]! : 0;
      const b = y > 0 ? recon[prevRow + x]! : 0;
      const c = (x >= bpp && y > 0) ? recon[prevRow + x - bpp]! : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      recon[dstRow + x] = val;
    }
  }

  const out = new Uint16Array(width * height * 4);
  const readBe16 = (off: number): number => (recon[off]! << 8) | recon[off + 1]!;
  let dst = 0;
  for (let y = 0; y < height; y++) {
    let src = y * rowBytes;
    for (let x = 0; x < width; x++) {
      if (colorType === 6) {
        out[dst++] = readBe16(src);
        out[dst++] = readBe16(src + 2);
        out[dst++] = readBe16(src + 4);
        out[dst++] = readBe16(src + 6);
        src += 8;
      } else if (colorType === 2) {
        out[dst++] = readBe16(src);
        out[dst++] = readBe16(src + 2);
        out[dst++] = readBe16(src + 4);
        out[dst++] = 65535;
        src += 6;
      } else if (colorType === 4) {
        const g = readBe16(src);
        out[dst++] = g;
        out[dst++] = g;
        out[dst++] = g;
        out[dst++] = readBe16(src + 2);
        src += 4;
      } else {
        const g = readBe16(src);
        out[dst++] = g;
        out[dst++] = g;
        out[dst++] = g;
        out[dst++] = 65535;
        src += 2;
      }
    }
  }
  return { width, height, data: out };
}

type PlanarYuvFormatSpec = {
  readonly format: PlanarYuvFrame["format"];
  readonly bitDepth: 8 | 10 | 12;
  readonly bitShift: 0 | 6;
  readonly biplanar: boolean;
  readonly subX: 1 | 2;
  readonly subY: 1 | 2;
  readonly bytesPerSample: 1 | 2;
  readonly highBitDepth: boolean;
};

const PLANAR_YUV_FORMAT_SPECS: Readonly<Record<string, PlanarYuvFormatSpec>> = {
  I420P10: { format: "I420P10", bitDepth: 10, bitShift: 0, biplanar: false, subX: 2, subY: 2, bytesPerSample: 2, highBitDepth: true },
  I420P12: { format: "I420P12", bitDepth: 12, bitShift: 0, biplanar: false, subX: 2, subY: 2, bytesPerSample: 2, highBitDepth: true },
  I422P10: { format: "I422P10", bitDepth: 10, bitShift: 0, biplanar: false, subX: 2, subY: 1, bytesPerSample: 2, highBitDepth: true },
  I422P12: { format: "I422P12", bitDepth: 12, bitShift: 0, biplanar: false, subX: 2, subY: 1, bytesPerSample: 2, highBitDepth: true },
  I444P10: { format: "I444P10", bitDepth: 10, bitShift: 0, biplanar: false, subX: 1, subY: 1, bytesPerSample: 2, highBitDepth: true },
  I444P12: { format: "I444P12", bitDepth: 12, bitShift: 0, biplanar: false, subX: 1, subY: 1, bytesPerSample: 2, highBitDepth: true },
  P010: { format: "P010", bitDepth: 10, bitShift: 6, biplanar: true, subX: 2, subY: 2, bytesPerSample: 2, highBitDepth: true },
  I420: { format: "I420", bitDepth: 8, bitShift: 0, biplanar: false, subX: 2, subY: 2, bytesPerSample: 1, highBitDepth: false },
  I422: { format: "I422", bitDepth: 8, bitShift: 0, biplanar: false, subX: 2, subY: 1, bytesPerSample: 1, highBitDepth: false },
  I444: { format: "I444", bitDepth: 8, bitShift: 0, biplanar: false, subX: 1, subY: 1, bytesPerSample: 1, highBitDepth: false },
  NV12: { format: "NV12", bitDepth: 8, bitShift: 0, biplanar: true, subX: 2, subY: 2, bytesPerSample: 1, highBitDepth: false },
};

async function maybeExtractPlanarYuvFrame(
  frame: VideoFrame,
  interpretation: PictureProgramVideoSourceState["interpretation"] | undefined,
): Promise<PlanarYuvFrame | null> {
  const fmt = frame.format;
  if (typeof fmt !== "string") return null;
  const spec = PLANAR_YUV_FORMAT_SPECS[fmt];
  if (!spec) return null;
  const pic = interpretation?.picture;
  const isHdrTransfer = pic?.colorTransfer === "smpte2084" || pic?.colorTransfer === "arib-std-b67";
  // Keep 8-bit SDR/Log on zero-copy `importExternalTexture`; extract raw planes for all 10/12-bit YUV and HDR transfers.
  if (!spec.highBitDepth && !isHdrTransfer) return null;
  const vis = frame.visibleRect;
  const width = vis ? vis.width : frame.codedWidth;
  const height = vis ? vis.height : frame.codedHeight;
  if (width <= 0 || height <= 0) return null;
  try {
    const alloc = frame.allocationSize();
    if (alloc <= 0) return null;
    const buffer = new Uint8Array(alloc);
    const layouts = await frame.copyTo(buffer);
    if (!layouts || layouts.length < (spec.biplanar ? 2 : 3)) return null;
    return {
      format: spec.format,
      bitDepth: spec.bitDepth,
      bitShift: spec.bitShift,
      biplanar: spec.biplanar,
      width,
      height,
      chromaWidth: Math.max(1, Math.ceil(width / spec.subX)),
      chromaHeight: Math.max(1, Math.ceil(height / spec.subY)),
      bytesPerSample: spec.bytesPerSample,
      buffer,
      planes: layouts.map(l => ({ offset: l.offset, stride: l.stride })),
    };
  } catch {
    return null;
  }
}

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

function createPictureRuntime(input: {
  readonly initialState: PictureProgramState;
  readonly baseUrl: string;
  readonly mode?: DisplaySurfaceMode;
  readonly canvas?: OffscreenCanvas;
  readonly onDeviceState?: (event: PictureWorkerDeviceStateEvent) => void;
}) {
  let state: PictureProgramState = input.initialState;
  let baseUrl = input.baseUrl;
  let entries = state.document.entries;
  let setups = state.document.setups;
  const setupFactories = new Map<string, (...args: unknown[]) => unknown>();
  const prepareFactories = new Map<string, (...args: unknown[]) => Promise<unknown>>();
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
    gpuDevice.getCurrentCompositor()?.invalidateLeaf(id, true);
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
        reference: leafMeta === undefined ? undefined : Object.freeze({ ...leafMeta.reference }),
        outset: normalizedOutset,
        frameRate: state.frameRate.numerator / state.frameRate.denominator,
        input: (name: string) => runtime.currentInputs?.get(name) ?? null,
        param: (name: string, frame?: number, fallback?: unknown) => {
          const inst = frame === undefined || (runtime.activeInstant !== undefined && frame === runtime.activeInstant.progFrame)
            ? (runtime.activeInstant ?? makeSampleInstant(rational(0n), sampleClock()))
            : makeSampleInstant(Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame), sampleClock());
          return evalAnimatedParamOn(timeEval, runtime, name, inst, fallback);
        },
        paramTangent: (name: string, frame?: number) => {
          const inst = frame === undefined || (runtime.activeInstant !== undefined && frame === runtime.activeInstant.progFrame)
            ? (runtime.activeInstant ?? makeSampleInstant(rational(0n), sampleClock()))
            : makeSampleInstant(Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame), sampleClock());
          return evalAnimatedParamTangentOn(timeEval, runtime, name, inst);
        },
        paramVisible: (name: string, frame?: number) => {
          const inst = frame === undefined || (runtime.activeInstant !== undefined && frame === runtime.activeInstant.progFrame)
            ? (runtime.activeInstant ?? makeSampleInstant(rational(0n), sampleClock()))
            : makeSampleInstant(Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame), sampleClock());
          return evalAnimatedParamVisibleOn(timeEval, runtime, name, inst);
        },
        controlPosition: (name: string, frame?: number) => {
          const inst = frame === undefined || (runtime.activeInstant !== undefined && frame === runtime.activeInstant.progFrame)
            ? (runtime.activeInstant ?? makeSampleInstant(rational(0n), sampleClock()))
            : makeSampleInstant(Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame), sampleClock());
          return timeEval.controlPosition(runtime.controls, name, inst);
        },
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
      currentFrameSubframeVarying: false,
      resolvedSlots: null,
    };
  }

  let videos: WorkerVideoEntry[] = sourcePlans.map(createVideo);
  let videosById = new Map<string, WorkerVideoEntry>(videos.map(entry => [entry.id, entry]));

  function evalVideoAtDiscreteFrame(
    entry: WorkerVideoEntry,
    frame: number,
  ): { readonly pos: Rational; readonly sec: number; readonly side: "before" | "after" } | null {
    if (frame < 0 || frame >= state.frameCount || !isFrameInUsage(entry.usage, frame)) return null;
    const res = timeEval.evalTimeMapAtProgrammeFrameRat(entry.sourceTime, rational(BigInt(frame)));
    if (res === null) return null;
    return { pos: res.pos, sec: rationalToNumber(res.pos), side: res.side };
  }

  function findAdjacentDistinctFrame(
    entry: WorkerVideoEntry,
    startFrame: number,
    step: -1 | 1,
    originSec: number,
  ): { readonly frame: number; readonly sec: number } | null {
    const maxScan = 128;
    for (let i = 1; i <= maxScan; i++) {
      const f = startFrame + step * i;
      const sample = evalVideoAtDiscreteFrame(entry, f);
      if (sample === null) break;
      if (Math.abs(sample.sec - originSec) > 1e-6) {
        return { frame: f, sec: sample.sec };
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
    const fromSample = evalVideoAtDiscreteFrame(entry, fromFrame);
    const toSample = evalVideoAtDiscreteFrame(entry, toFrame);
    if (fromSample === null || toSample === null) return false;
    const fromSec = fromSample.sec;
    const toSec = toSample.sec;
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
      ...(liveComp
        ? {
            getFeedbackPrerollStart: (nodeId, targetPf, prerollFrames, clipOriginPf) =>
              liveComp.getFeedbackPrerollStart(nodeId, targetPf, prerollFrames, clipOriginPf, policy, density),
            getCanvasLeafPrerollStart: (nodeId, targetPf, prerollFrames, clipOriginPf) =>
              liveComp.getCanvasLeafPrerollStart(nodeId, targetPf, prerollFrames, clipOriginPf, policy),
          }
        : {}),
    });
  }

  const spansOverlap = (values: readonly FrameSpanPair[], selection: readonly PictureFrameSpan[] | undefined): boolean =>
    selection === undefined || values.some(left => selection.some(right => left.start < right.endFrameExclusive && right.startFrame < left.end));

  const imageNodes = new Map<string, ImageNodeRecord>();

  function disposeImageRecord(rec: ImageNodeRecord): void {
    rec.disposed = true;
    if (rec.bitmap) {
      try { rec.bitmap.close(); } catch {}
      rec.bitmap = null;
    }
    rec.image16 = null;
    rec.promise = null;
  }

  function startImageLoad(rec: ImageNodeRecord): Promise<void> {
    if (rec.promise) return rec.promise;
    rec.started = true;
    const url = resolveRuntimeUrl(rec.url);
    const load = (async (): Promise<void> => {
      const response = await fetch(url);
      if (!response.ok) throw new Error("Cannot load image " + url + " (" + response.status + ").");
      const rawBuf = await response.arrayBuffer();
      const rawBytes = new Uint8Array(rawBuf);
      const decoded16 = await tryDecode16BitPng(rawBytes);
      if (rec.disposed) {
        throw new DOMException("Image load cancelled.", "AbortError");
      }
      if (decoded16 !== null) {
        rec.image16 = decoded16;
        return;
      }
      const mime = response.headers.get("content-type") || undefined;
      const blob = mime ? new Blob([rawBytes], { type: mime }) : new Blob([rawBytes]);
      const bitmap = rec.needsCst
        ? await createImageBitmap(blob, { colorSpaceConversion: "none" })
        : await createImageBitmap(blob);
      if (rec.disposed) {
        try { bitmap.close(); } catch {}
        throw new DOMException("Image load cancelled.", "AbortError");
      }
      rec.bitmap = bitmap;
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
      const needsCst = node.picture !== undefined && pictureNeedsColorSpaceTransform(node.picture);
      if (prev && prev.url === node.url && prev.needsCst === needsCst) {
        prev.spans = nodeSpans;
      } else {
        if (prev) disposeImageRecord(prev);
        imageNodes.set(id, {
          url: node.url,
          needsCst,
          spans: nodeSpans,
          started: false,
          disposed: false,
          bitmap: null,
          image16: null,
          promise: null,
        });
      }
    }
    for (const [id, rec] of [...imageNodes]) {
      if (!liveIds.has(id)) {
        disposeImageRecord(rec);
        imageNodes.delete(id);
      }
    }
  }

  function getImageBitmap(
    nodeId: string,
    node: { readonly url: string; readonly picture?: PictureInterpretation },
  ): LoadedImageSource | null {
    const needsCst = node.picture !== undefined && pictureNeedsColorSpaceTransform(node.picture);
    let rec = imageNodes.get(nodeId);
    if (!rec || rec.url !== node.url || rec.needsCst !== needsCst) {
      if (rec) disposeImageRecord(rec);
      rec = {
        url: node.url,
        needsCst,
        spans: spansById(nodeId),
        started: false,
        disposed: false,
        bitmap: null,
        image16: null,
        promise: null,
      };
      imageNodes.set(nodeId, rec);
    }
    if (!rec.started) void startImageLoad(rec);
    if (rec.image16) return { kind: "rgba16", image16: rec.image16, url: rec.url };
    if (rec.bitmap) return { kind: "bitmap", bitmap: rec.bitmap, url: rec.url };
    return null;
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
    const baseResolved = rawUrl ? resolveRuntimeUrl(rawUrl) : "";
    const streamIndex = override?.streamIndex ?? (override !== undefined ? 0 : entry.streamIndex);
    return {
      url: baseResolved && streamIndex > 0 ? `${baseResolved}#hypit-stream=${streamIndex}` : baseResolved,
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
    return `${url}\u0000${decodeIndex}\u0000${origin}\u0000${outputLinear ? "1" : "0"}\u0000${rendition.packedAlpha ?? ""}\u0000${interp?.rotationDegrees ?? 0}\u0000${sar ? `${sar.numerator}/${sar.denominator}` : "1/1"}\u0000${pic ? `${pic.colorPrimaries}:${pic.colorTransfer}:${pic.colorMatrix}:${pic.colorRange}:${pic.bitDepth}:${pic.alphaMode}` : ""}`;
  }

  function isHighPrecisionOrHdrRendition(rendition: {
    readonly interpretation: PictureProgramVideoSourceState["interpretation"];
  }): boolean {
    const pic = rendition.interpretation?.picture;
    if (!pic) return false;
    return pic.bitDepth > 8 || pic.colorTransfer === "smpte2084" || pic.colorTransfer === "arib-std-b67";
  }

  function isReverseVideoFrame(entry: WorkerVideoEntry, frame: number): boolean {
    const cur = evalVideoAtDiscreteFrame(entry, frame);
    if (cur === null) return false;
    const curSec = cur.sec;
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

  type DecodedPart = {
    readonly source: VideoSourceLike | null;
    readonly planarYuv?: PlanarYuvFrame | null;
    readonly gpuCacheKey: string | null;
    readonly decodeIndex: number;
    readonly release: () => void;
  };

  type PlannedVideoQuery = {
    readonly progFrameKey: string;
    readonly progFrame: number;
    readonly shutterHostKey: string | null;
    readonly outputLinear: boolean;
    readonly insideShutter: boolean;
    readonly primaryDecodeIndex: number;
    readonly primaryPtsUs: number;
    readonly secondaryDecodeIndex?: number;
    readonly secondaryPtsUs?: number;
    readonly blendAlpha: number;
  };

  /**
   * NF-1 single-track flat VideoFrameDepot: resolves every active `(instant, outputLinear)`
   * query for `entry` from `collectFrameTemporalFootprint`, applies exact Voronoi shutter centering
   * isolated by `shutterHostKey`, deduplicates `(decodeIndex, outputLinear)`, performs ascending-PTS /
   * reverse block-window L2 decoding, and returns ref-counted `AcquiredVideoSample` slots with
   * deterministic `contentToken`s.
   */
  async function prepareVideoSourceForQueries(
    entry: WorkerVideoEntry,
    queries: readonly VideoTemporalQuery[],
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
    signal.throwIfAborted();
    if (queries.length === 0) return [];
    const rendition = effectiveVideoRendition(entry, options);
    if (!videoPool.supported || !rendition.url) {
      throw new Error("WebCodecs VideoDecoder is unavailable for video source " + entry.id + ".");
    }
    if (videoPool.getTrackFrameDurationRat(rendition.url) === null) {
      const ok = await videoPool.probe(rendition.url, signal);
      signal.throwIfAborted();
      if (!ok) {
        throw new Error("WebCodecs decoder cannot decode video source " + entry.id + " (" + rendition.url + ").");
      }
    }

    const reconstruction = entry.reconstruction ?? "sided";
    const isPairedRecon = reconstruction === "frame-blend" || reconstruction === "optical-flow";
    const ZERO_RAT = rational(0n, 1n);
    const HALF_RAT = rational(1n, 2n);
    const clampNonNegRat = (r: Rational): Rational => (compareRational(r, ZERO_RAT) < 0 ? ZERO_RAT : r);
    const defaultFrameDurRat = videoPool.getTrackFrameDurationRat(rendition.url)
      ?? (entry.sourceFrameRate
        ? rational(BigInt(entry.sourceFrameRate.denominator), BigInt(Math.max(1, entry.sourceFrameRate.numerator)))
        : rational(BigInt(state.frameRate.denominator), BigInt(Math.max(1, state.frameRate.numerator))));

    type HostResolution = {
      readonly baseRat: Rational;
      readonly resolved: NonNullable<ReturnType<WebCodecsVideoPool["resolveSampleAtTime"]>>;
      readonly centerRat: Rational;
    };
    const hostCache = new Map<string, HostResolution | null>();

    const resolveHost = (shutterHost: ShutterHost): HostResolution | null => {
      const key = shutterHost.key;
      if (hostCache.has(key)) return hostCache.get(key)!;
      const hostRes = timeEval.evalTimeMapAtProgrammeFrameRat(entry.sourceTime, shutterHost.progFrameRat);
      if (hostRes === null) {
        hostCache.set(key, null);
        return null;
      }
      const baseRat = hostRes.pos;
      const resolved = videoPool.resolveSampleAtTime(rendition.url, clampNonNegRat(baseRat), hostRes.side, reconstruction);
      if (resolved === null) {
        hostCache.set(key, null);
        return null;
      }
      const frameDurRat = resolved.frameDurationRat ?? defaultFrameDurRat;
      const centerRat = reconstruction === "nearest"
        ? resolved.primaryPtsRat
        : addRational(resolved.primaryPtsRat, multiplyRational(HALF_RAT, frameDurRat));
      const val: HostResolution = { baseRat, resolved, centerRat };
      hostCache.set(key, val);
      return val;
    };

    const resolveQuery = (q: VideoTemporalQuery): {
      readonly planned: PlannedVideoQuery;
      readonly variesFromHost: boolean;
    } | null => {
      let targetRat: Rational;
      let side: "before" | "after";
      let hostInfo: HostResolution | null = null;
      const shutterHost = q.instant.shutterHost;
      if (shutterHost !== undefined) {
        hostInfo = resolveHost(shutterHost);
        if (hostInfo === null) return null;
        const subRes = timeEval.evalTimeMapAtProgrammeFrameRat(
          entry.sourceTime,
          q.instant.progFrameRat,
          shutterHost.progFrameRat,
        );
        if (subRes === null) return null;
        side = subRes.side;
        // Continuous reconstructions evaluate exact trajectory; discrete reconstructions center the
        // shutter on the host coded frame's exact rational Voronoi midpoint so 1x playback (including
        // 24->30fps, reverse, and freeze frames) never ghosts across adjacent frames.
        targetRat = isPairedRecon
          ? clampNonNegRat(subRes.pos)
          : clampNonNegRat(addRational(hostInfo.centerRat, subtractRational(subRes.pos, hostInfo.baseRat)));
      } else {
        const subRes = timeEval.evalTimeMapAtProgrammeFrameRat(entry.sourceTime, q.instant.progFrameRat);
        if (subRes === null) return null;
        targetRat = clampNonNegRat(subRes.pos);
        side = subRes.side;
      }
      const resolved = videoPool.resolveSampleAtTime(rendition.url, targetRat, side, reconstruction);
      if (resolved === null) return null;
      const blendAlpha = resolved.blendAlpha ?? 0;
      let variesFromHost = false;
      if (shutterHost !== undefined && hostInfo !== null) {
        const hostAlpha = hostInfo.resolved.blendAlpha ?? 0;
        if (
          resolved.primaryDecodeIndex !== hostInfo.resolved.primaryDecodeIndex
          || resolved.secondaryDecodeIndex !== hostInfo.resolved.secondaryDecodeIndex
          || Math.abs(blendAlpha - hostAlpha) > 1e-3
        ) {
          variesFromHost = true;
        }
      }
      return {
        planned: {
          progFrameKey: q.instant.key,
          progFrame: q.instant.progFrame,
          shutterHostKey: shutterHost?.key ?? null,
          outputLinear: q.outputLinear,
          insideShutter: shutterHost !== undefined,
          primaryDecodeIndex: resolved.primaryDecodeIndex,
          primaryPtsUs: resolved.primaryPtsUs,
          ...(resolved.secondaryDecodeIndex === undefined ? {} : {
            secondaryDecodeIndex: resolved.secondaryDecodeIndex,
            secondaryPtsUs: resolved.secondaryPtsUs,
          }),
          blendAlpha,
        },
        variesFromHost,
      };
    };

    const plannedBySlot = new Map<string, PlannedVideoQuery>();
    let anyShutterVariation = false;
    let hasNonShutterTemporal = false;
    let hasShutterQueries = false;
    const rootFrameKey = `${frame}/1`;
    for (const q of queries) {
      if (q.instant.shutterHost !== undefined) hasShutterQueries = true;
      else if (q.instant.key !== rootFrameKey) hasNonShutterTemporal = true;
      const out = resolveQuery(q);
      if (out === null) continue;
      if (out.variesFromHost) anyShutterVariation = true;
      const slotK = videoSlotKey(out.planned.progFrameKey, out.planned.outputLinear, out.planned.shutterHostKey);
      plannedBySlot.set(slotK, out.planned);
    }
    const planned = [...plannedBySlot.values()];
    if (planned.length === 0) return [];

    // Collect every unique `(decodeIndex, outputLinear)` requirement and unique `decodeIndex`.
    type DecodeRequirement = {
      readonly decodeIndex: number;
      readonly ptsUs: number;
      readonly colorSpaces: Set<boolean>;
    };
    const reqByDecodeIndex = new Map<number, DecodeRequirement>();
    const colorSpacesUsed = new Set<boolean>();
    const addReq = (idx: number, ptsUs: number, outputLinear: boolean): void => {
      colorSpacesUsed.add(outputLinear);
      let req = reqByDecodeIndex.get(idx);
      if (!req) {
        req = { decodeIndex: idx, ptsUs, colorSpaces: new Set<boolean>() };
        reqByDecodeIndex.set(idx, req);
      }
      req.colorSpaces.add(outputLinear);
    };
    for (const p of planned) {
      addReq(p.primaryDecodeIndex, p.primaryPtsUs, p.outputLinear);
      if (p.secondaryDecodeIndex !== undefined && p.secondaryPtsUs !== undefined && p.blendAlpha > 1e-4) {
        addReq(p.secondaryDecodeIndex, p.secondaryPtsUs, p.outputLinear);
      }
    }

    const isReverse = isReverseVideoFrame(entry, frame);
    let uniqueColorPairs = 0;
    for (const req of reqByDecodeIndex.values()) uniqueColorPairs += req.colorSpaces.size;
    const needsL2 = (
      l2Options.isInteractiveOverride
      || isReverse
      || uniqueColorPairs > 1
      || hasNonShutterTemporal
      || isPairedRecon
      || rendition.packedAlpha === "vertical-stack"
      || l2Options.sharedUrlCount > 1
      || isHighPrecisionOrHdrRendition(rendition)
    );
    const comp = needsL2 && (l2Options.allowL2Read || l2Options.allowL2Bake) ? getCurrentCompositor() : null;
    const canReadL2 = Boolean(needsL2 && l2Options.allowL2Read && comp && comp.isAlive());
    const canBakeL2 = Boolean(needsL2 && l2Options.allowL2Bake && comp && comp.isAlive());

    const partKey = (decodeIndex: number, outputLinear: boolean): string => `${decodeIndex}|${outputLinear ? 1 : 0}`;
    const resolvedParts = new Map<string, { readonly part: DecodedPart; refs: number }>();

    const cleanupParts = (): void => {
      const seenReleases = new Set<() => void>();
      for (const rec of resolvedParts.values()) {
        if (!seenReleases.has(rec.part.release)) {
          seenReleases.add(rec.part.release);
          try { rec.part.release(); } catch {}
        }
      }
      resolvedParts.clear();
    };

    try {
      // Phase 1: Check L2 cache for every required `(decodeIndex, outputLinear)`.
      const uncachedByDecodeIndex = new Map<number, { readonly ptsUs: number; readonly colorSpaces: Set<boolean> }>();
      for (const req of reqByDecodeIndex.values()) {
        for (const outputLinear of req.colorSpaces) {
          if (canReadL2) {
            const key = videoL2CacheKey(rendition.url, req.decodeIndex, "coded", rendition, outputLinear);
            const hit = comp!.acquireCachedVideoFrame(key);
            if (hit !== null) {
              resolvedParts.set(partKey(req.decodeIndex, outputLinear), {
                part: { source: null, gpuCacheKey: hit.key, decodeIndex: req.decodeIndex, release: hit.release },
                refs: 0,
              });
              continue;
            }
          }
          let miss = uncachedByDecodeIndex.get(req.decodeIndex);
          if (!miss) {
            miss = { ptsUs: req.ptsUs, colorSpaces: new Set<boolean>() };
            uncachedByDecodeIndex.set(req.decodeIndex, miss);
          }
          miss.colorSpaces.add(outputLinear);
        }
      }

      // Phase 2: Decode remaining uncached frames (reverse block-window L2 prefill or contiguous ascending-PTS decode).
      if (uncachedByDecodeIndex.size > 0) {
        const budget = state.document.compositor?.videoTemporalBudgets?.[entry.id];
        let didReversePrefill = false;

        if (isReverse && canBakeL2) {
          const dims = videoPool.getTrackDimensions(rendition.url);
          const srcPixels = dims ? dims.width * dims.height : (state.canvas.width * state.canvas.height);
          const anyLinear = colorSpacesUsed.has(true);
          const maxBlock = srcPixels > 2560 * 1440 ? (anyLinear ? 3 : 6) : (anyLinear ? 8 : 16);
          const blockByDecodeIndex = new Map<number, { ptsUs: number; maxDelta: number; colorSpaces: Set<boolean> }>();
          for (const [idx, miss] of uncachedByDecodeIndex) {
            blockByDecodeIndex.set(idx, { ptsUs: miss.ptsUs, maxDelta: 0, colorSpaces: new Set(miss.colorSpaces) });
          }
          let prevF = frame;
          const curDiscrete = evalVideoAtDiscreteFrame(entry, frame);
          let prevSec = curDiscrete ? curDiscrete.sec : 0;
          const expandFutureTemporal = hasShutterQueries || hasNonShutterTemporal;
          for (let f = frame + 1; f < state.frameCount && blockByDecodeIndex.size < maxBlock; f++) {
            const s = evalVideoAtDiscreteFrame(entry, f);
            if (s === null) break;
            if (s.sec > prevSec + 1e-6 || isTrajectoryDiscontinuity(entry, prevF, f)) break;
            prevF = f;
            prevSec = s.sec;
            const delta = f - frame;
            const addFutureIndex = (idx: number, ptsUs: number, linear: boolean): boolean => {
              const existing = blockByDecodeIndex.get(idx);
              if (existing !== undefined) {
                if (delta > existing.maxDelta) existing.maxDelta = delta;
                existing.colorSpaces.add(linear);
                return true;
              }
              if (blockByDecodeIndex.size >= maxBlock) return false;
              blockByDecodeIndex.set(idx, { ptsUs, maxDelta: delta, colorSpaces: new Set([linear]) });
              return true;
            };
            if (expandFutureTemporal) {
              const futureQueries = collectFrameFootprint(f, options).videosBySource.get(entry.id);
              if (futureQueries && futureQueries.length > 0) {
                let full = false;
                for (const fq of futureQueries) {
                  const res = resolveQuery(fq);
                  if (res === null) continue;
                  if (!addFutureIndex(res.planned.primaryDecodeIndex, res.planned.primaryPtsUs, fq.outputLinear)) {
                    full = true;
                    break;
                  }
                  if (res.planned.secondaryDecodeIndex !== undefined && res.planned.secondaryPtsUs !== undefined && res.planned.blendAlpha > 1e-4) {
                    if (!addFutureIndex(res.planned.secondaryDecodeIndex, res.planned.secondaryPtsUs, fq.outputLinear)) {
                      full = true;
                      break;
                    }
                  }
                }
                if (full) break;
                continue;
              }
            }
            const res = videoPool.resolveSampleAtTime(rendition.url, clampNonNegRat(s.pos), s.side, reconstruction);
            if (res === null) break;
            let full = false;
            for (const linear of colorSpacesUsed) {
              if (!addFutureIndex(res.primaryDecodeIndex, res.primaryPtsUs, linear)) {
                full = true;
                break;
              }
              if (res.secondaryDecodeIndex !== undefined && res.secondaryPtsUs !== undefined) {
                addFutureIndex(res.secondaryDecodeIndex, res.secondaryPtsUs, linear);
              }
            }
            if (full) break;
          }

          if (blockByDecodeIndex.size > uncachedByDecodeIndex.size || blockByDecodeIndex.size > 1) {
            const sortedBlock = [...blockByDecodeIndex.entries()].sort((a, b) => a[1].ptsUs - b[1].ptsUs);
            try {
              for (const [idx, info] of sortedBlock) {
                signal.throwIfAborted();
                const neededNow = uncachedByDecodeIndex.get(idx);
                const toBake: boolean[] = [];
                for (const linear of info.colorSpaces) {
                  const k = videoL2CacheKey(rendition.url, idx, "coded", rendition, linear);
                  const existing = comp!.acquireCachedVideoFrame(k);
                  if (existing !== null) {
                    if (neededNow?.colorSpaces.has(linear)) {
                      resolvedParts.set(partKey(idx, linear), {
                        part: { source: null, gpuCacheKey: existing.key, decodeIndex: idx, release: existing.release },
                        refs: 0,
                      });
                    } else {
                      existing.release();
                    }
                  } else {
                    toBake.push(linear);
                  }
                }
                if (toBake.length === 0) continue;
                const acq = await videoPool.decodeAtDecodeIndex(rendition.url, idx, signal, entry.id, "sequential", 0);
                if (acq === null) continue;
                const planarYuv = await maybeExtractPlanarYuvFrame(acq.frame, rendition.interpretation);
                let rawRefCount = 0;
                const retainRaw = (): (() => void) => {
                  rawRefCount += 1;
                  let released = false;
                  return () => {
                    if (released) return;
                    released = true;
                    rawRefCount -= 1;
                    if (rawRefCount <= 0) acq.release();
                  };
                };
                try {
                  for (const linear of toBake) {
                    const k = videoL2CacheKey(rendition.url, idx, "coded", rendition, linear);
                    const isCurrentNeed = Boolean(neededNow?.colorSpaces.has(linear));
                    const baked = comp!.isAlive()
                      ? comp!.bakeVideoFrameToCache({
                          key: k,
                          url: rendition.url,
                          source: planarYuv ? null : acq.frame,
                          ...(planarYuv ? { planarYuv } : {}),
                          origin: "coded",
                          interpretation: rendition.interpretation,
                          packedAlpha: rendition.packedAlpha,
                          outputLinear: linear,
                          ...(info.maxDelta > 0 ? { retainFrames: info.maxDelta + 1 } : {}),
                        })
                      : null;
                    if (baked !== null) {
                      if (isCurrentNeed) {
                        resolvedParts.set(partKey(idx, linear), {
                          part: { source: null, gpuCacheKey: baked.key, decodeIndex: idx, release: baked.release },
                          refs: 0,
                        });
                      } else {
                        baked.release();
                      }
                    } else if (isCurrentNeed) {
                      resolvedParts.set(partKey(idx, linear), {
                        part: planarYuv
                          ? { source: null, planarYuv, gpuCacheKey: null, decodeIndex: idx, release: () => {} }
                          : { source: acq.frame, gpuCacheKey: null, decodeIndex: idx, release: retainRaw() },
                        refs: 0,
                      });
                    }
                  }
                } finally {
                  if (rawRefCount === 0) acq.release();
                }
              }
              didReversePrefill = true;
            } catch (err) {
              if (err && typeof err === "object" && (err as { code?: string }).code === "GPU_DEVICE_LOST") throw err;
              if (signal.aborted) throw err;
              didReversePrefill = false;
            }
          }
        }

        if (!didReversePrefill) {
          // Partition timeline-ordered samples at any loop-wrap discontinuity so each contiguous
          // segment decodes in ascending PTS order (pre-wrap tail first while hot in L1/L2, then
          // post-wrap head with one clean reset), and size `retainBehindUs` per contiguous segment.
          const timelinePlanned = [...planned].sort((a, b) => a.progFrame - b.progFrame);
          const orderedDecodeIndices: number[] = [];
          const addedOrder = new Set<number>();
          let maxSegmentSpanUs = 0;
          let segStart = 0;
          for (let i = 1; i <= timelinePlanned.length; i++) {
            let isWrap = false;
            if (i < timelinePlanned.length) {
              const prevP = timelinePlanned[i - 1]!;
              const currP = timelinePlanned[i]!;
              const stepDir = currP.primaryPtsUs > prevP.primaryPtsUs + 1 ? 1 : currP.primaryPtsUs < prevP.primaryPtsUs - 1 ? -1 : 0;
              if (stepDir !== 0) {
                const nextP = timelinePlanned[i + 1];
                const beforeP = timelinePlanned[i - 2];
                if (nextP) {
                  const afterDir = nextP.primaryPtsUs > currP.primaryPtsUs + 1 ? 1 : nextP.primaryPtsUs < currP.primaryPtsUs - 1 ? -1 : 0;
                  if (afterDir !== 0 && afterDir === -stepDir) isWrap = true;
                } else if (beforeP) {
                  const beforeDir = prevP.primaryPtsUs > beforeP.primaryPtsUs + 1 ? 1 : prevP.primaryPtsUs < beforeP.primaryPtsUs - 1 ? -1 : 0;
                  if (beforeDir !== 0 && beforeDir === -stepDir) isWrap = true;
                }
              }
            }
            if (i === timelinePlanned.length || isWrap) {
              const segIndices = new Map<number, number>();
              let segMinPts = Number.POSITIVE_INFINITY;
              let segMaxPts = Number.NEGATIVE_INFINITY;
              for (let j = segStart; j < i; j++) {
                const p = timelinePlanned[j]!;
                segIndices.set(p.primaryDecodeIndex, p.primaryPtsUs);
                if (p.primaryPtsUs < segMinPts) segMinPts = p.primaryPtsUs;
                if (p.primaryPtsUs > segMaxPts) segMaxPts = p.primaryPtsUs;
                if (p.secondaryDecodeIndex !== undefined && p.secondaryPtsUs !== undefined && p.blendAlpha > 1e-4) {
                  segIndices.set(p.secondaryDecodeIndex, p.secondaryPtsUs);
                  if (p.secondaryPtsUs < segMinPts) segMinPts = p.secondaryPtsUs;
                  if (p.secondaryPtsUs > segMaxPts) segMaxPts = p.secondaryPtsUs;
                }
              }
              if (Number.isFinite(segMaxPts - segMinPts) && segMaxPts - segMinPts > maxSegmentSpanUs) {
                maxSegmentSpanUs = segMaxPts - segMinPts;
              }
              const sortedSeg = [...segIndices.entries()].sort((a, b) => a[1] - b[1]);
              for (const [idx] of sortedSeg) {
                if (uncachedByDecodeIndex.has(idx) && !addedOrder.has(idx)) {
                  addedOrder.add(idx);
                  orderedDecodeIndices.push(idx);
                }
              }
              segStart = i;
            }
          }
          for (const idx of uncachedByDecodeIndex.keys()) {
            if (!addedOrder.has(idx)) orderedDecodeIndices.push(idx);
          }

          const dynamicRetainUs = orderedDecodeIndices.length > 1 || hasNonShutterTemporal
            ? Math.min(8_000_000, Math.max(0, Math.ceil(maxSegmentSpanUs) + 300_000))
            : Math.ceil(maxSegmentSpanUs);
          const spanRetainUs = Math.max(dynamicRetainUs, budget?.maxRetainBehindUs ?? 0);

          for (const decodeIndex of orderedDecodeIndices) {
            signal.throwIfAborted();
            const miss = uncachedByDecodeIndex.get(decodeIndex)!;
            const remainingLinear: boolean[] = [];
            for (const linear of miss.colorSpaces) {
              if (!resolvedParts.has(partKey(decodeIndex, linear))) remainingLinear.push(linear);
            }
            if (remainingLinear.length === 0) continue;

            const acquired = await videoPool.decodeAtDecodeIndex(
              rendition.url,
              decodeIndex,
              signal,
              entry.id,
              mode,
              spanRetainUs,
            );
            if (acquired === null) {
              throw new Error("WebCodecs decoder cannot decode video source " + entry.id + " (" + rendition.url + ").");
            }
            const planarYuv = await maybeExtractPlanarYuvFrame(acquired.frame, rendition.interpretation);
            const unbakedLinear: boolean[] = [];
            try {
              for (const linear of remainingLinear) {
                if (canBakeL2 && comp!.isAlive()) {
                  const key = videoL2CacheKey(rendition.url, decodeIndex, "coded", rendition, linear);
                  try {
                    const baked = comp!.bakeVideoFrameToCache({
                      key,
                      url: rendition.url,
                      source: planarYuv ? null : acquired.frame,
                      ...(planarYuv ? { planarYuv } : {}),
                      origin: "coded",
                      interpretation: rendition.interpretation,
                      packedAlpha: rendition.packedAlpha,
                      outputLinear: linear,
                    });
                    if (baked !== null) {
                      resolvedParts.set(partKey(decodeIndex, linear), {
                        part: { source: null, gpuCacheKey: baked.key, decodeIndex, release: baked.release },
                        refs: 0,
                      });
                      continue;
                    }
                  } catch (bakeErr) {
                    if (bakeErr && typeof bakeErr === "object" && (bakeErr as { code?: string }).code === "GPU_DEVICE_LOST") {
                      throw bakeErr;
                    }
                  }
                }
                unbakedLinear.push(linear);
              }
            } catch (err) {
              acquired.release();
              throw err;
            }
            if (unbakedLinear.length === 0 || planarYuv !== null) {
              // All needed color spaces were baked into L2 GPUTextures (or raw YUV planes were copied into CPU buffer)
              // — release hardware/software DPB VideoFrame immediately.
              acquired.release();
              if (planarYuv !== null) {
                for (const linear of unbakedLinear) {
                  resolvedParts.set(partKey(decodeIndex, linear), {
                    part: { source: null, planarYuv, gpuCacheKey: null, decodeIndex, release: () => {} },
                    refs: 0,
                  });
                }
              }
            } else {
              // Share one raw VideoFrame across any unbaked color-space slots via ref-counted release.
              let rawRefs = unbakedLinear.length;
              const releaseRaw = (): void => {
                rawRefs -= 1;
                if (rawRefs <= 0) acquired.release();
              };
              for (const linear of unbakedLinear) {
                resolvedParts.set(partKey(decodeIndex, linear), {
                  part: { source: acquired.frame, gpuCacheKey: null, decodeIndex, release: releaseRaw },
                  refs: 0,
                });
              }
            }
          }
        }
      }

      // Phase 3: Assemble ref-counted AcquiredVideoSample slots with deterministic contentTokens.
      const out: AcquiredVideoSample[] = [];
      for (const p of planned) {
        const refA = resolvedParts.get(partKey(p.primaryDecodeIndex, p.outputLinear));
        if (!refA) {
          throw new Error("WebCodecs decoder missing frame " + p.primaryDecodeIndex + " for video source " + entry.id + ".");
        }
        refA.refs += 1;
        const hasSecondary = p.secondaryDecodeIndex !== undefined && p.blendAlpha > 1e-4;
        const refB = hasSecondary ? (resolvedParts.get(partKey(p.secondaryDecodeIndex!, p.outputLinear)) ?? null) : null;
        if (refB !== null) refB.refs += 1;

        const primaryToken = videoL2CacheKey(rendition.url, p.primaryDecodeIndex, "coded", rendition, p.outputLinear);
        const secondaryToken = refB !== null && p.secondaryDecodeIndex !== undefined
          ? videoL2CacheKey(rendition.url, p.secondaryDecodeIndex, "coded", rendition, p.outputLinear)
          : undefined;
        const contentToken = secondaryToken !== undefined
          ? `${reconstruction}:${primaryToken}\u0000${secondaryToken}@${Math.round(p.blendAlpha * 1_000_000)}`
          : primaryToken;

        const slot: VideoFrameSlot = {
          progFrameKey: p.progFrameKey,
          shutterHostKey: p.shutterHostKey,
          outputLinear: p.outputLinear,
          source: refA.part.source,
          secondarySource: refB ? refB.part.source : null,
          ...(refA.part.planarYuv ? { planarYuv: refA.part.planarYuv } : {}),
          ...(refB?.part.planarYuv ? { secondaryPlanarYuv: refB.part.planarYuv } : {}),
          gpuCacheKey: refA.part.gpuCacheKey,
          secondaryGpuCacheKey: refB ? refB.part.gpuCacheKey : null,
          blendAlpha: refB ? p.blendAlpha : 0,
          origin: "coded",
          interpretation: rendition.interpretation,
          ...(rendition.packedAlpha === undefined ? {} : { packedAlpha: rendition.packedAlpha }),
          contentToken,
          primaryToken,
          ...(secondaryToken === undefined ? {} : { secondaryToken }),
        };

        let released = false;
        out.push({
          entry,
          slot,
          renditionUrl: rendition.url,
          primaryDecodeIndex: p.primaryDecodeIndex,
          ...(refB !== null && p.secondaryDecodeIndex !== undefined ? { secondaryDecodeIndex: p.secondaryDecodeIndex } : {}),
          subframeVarying: anyShutterVariation,
          needsL2,
          release() {
            if (released) return;
            released = true;
            refA.refs -= 1;
            if (refA.refs <= 0) refA.part.release();
            if (refB !== null) {
              refB.refs -= 1;
              if (refB.refs <= 0) refB.part.release();
            }
          },
        });
      }
      // Release any unused prefetched parts (should be zero, defensive).
      for (const rec of resolvedParts.values()) {
        if (rec.refs === 0) {
          try { rec.part.release(); } catch {}
        }
      }
      return out;
    } catch (err) {
      cleanupParts();
      throw err;
    }
  }

  function countActiveVideoUrls(
    queriesBySource: ReadonlyMap<string, readonly VideoTemporalQuery[]>,
    options?: PictureWorkerPresentOptions,
  ): Map<string, number> {
    const counts = new Map<string, number>();
    for (const [sourceId, qList] of queriesBySource) {
      if (qList.length === 0) continue;
      const entry = videosById.get(sourceId);
      if (!entry) continue;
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
  function promoteBatchToL2(values: AcquiredVideoSample[]): void {
    const comp = getCurrentCompositor();
    if (!comp || !comp.isAlive()) return;
    for (let i = 0; i < values.length; i++) {
      const val = values[i]!;
      const slot = val.slot;
      const hasPrimaryRaw = slot.source !== null || (slot.planarYuv ?? null) !== null;
      const hasSecondaryRaw = (slot.secondarySource ?? null) !== null || (slot.secondaryPlanarYuv ?? null) !== null;
      if (!val.needsL2 || !val.renditionUrl || (!hasPrimaryRaw && !hasSecondaryRaw)) continue;
      const outputLinear = slot.outputLinear;
      let nextSource = slot.source;
      let nextSecondarySource = slot.secondarySource ?? null;
      let nextPlanarYuv = slot.planarYuv ?? null;
      let nextSecondaryPlanarYuv = slot.secondaryPlanarYuv ?? null;
      let nextKey = slot.gpuCacheKey ?? null;
      let nextSecondaryKey = slot.secondaryGpuCacheKey ?? null;
      const cleanups: (() => void)[] = [];
      let bakedAny = false;

      if (hasPrimaryRaw && val.primaryDecodeIndex !== undefined) {
        const key = videoL2CacheKey(val.renditionUrl, val.primaryDecodeIndex, slot.origin, {
          interpretation: slot.interpretation,
          packedAlpha: slot.packedAlpha,
        }, outputLinear);
        try {
          const baked = comp.bakeVideoFrameToCache({
            key,
            url: val.renditionUrl,
            source: nextPlanarYuv ? null : slot.source,
            ...(nextPlanarYuv ? { planarYuv: nextPlanarYuv } : {}),
            origin: slot.origin,
            interpretation: slot.interpretation,
            packedAlpha: slot.packedAlpha,
            outputLinear,
          });
          if (baked !== null) {
            nextSource = null;
            nextPlanarYuv = null;
            nextKey = baked.key;
            cleanups.push(baked.release);
            bakedAny = true;
          }
        } catch { /* leave original source intact */ }
      }
      if (hasSecondaryRaw && val.secondaryDecodeIndex !== undefined) {
        const key = videoL2CacheKey(val.renditionUrl, val.secondaryDecodeIndex, slot.origin, {
          interpretation: slot.interpretation,
          packedAlpha: slot.packedAlpha,
        }, outputLinear);
        try {
          const baked = comp.bakeVideoFrameToCache({
            key,
            url: val.renditionUrl,
            source: nextSecondaryPlanarYuv ? null : nextSecondarySource,
            ...(nextSecondaryPlanarYuv ? { planarYuv: nextSecondaryPlanarYuv } : {}),
            origin: slot.origin,
            interpretation: slot.interpretation,
            packedAlpha: slot.packedAlpha,
            outputLinear,
          });
          if (baked !== null) {
            nextSecondarySource = null;
            nextSecondaryPlanarYuv = null;
            nextSecondaryKey = baked.key;
            cleanups.push(baked.release);
            bakedAny = true;
          }
        } catch { /* leave original secondarySource intact */ }
      }
      if (!bakedAny) continue;
      const nextSlot: VideoFrameSlot = {
        ...slot,
        source: nextSource,
        secondarySource: nextSecondarySource,
        planarYuv: nextPlanarYuv,
        secondaryPlanarYuv: nextSecondaryPlanarYuv,
        gpuCacheKey: nextKey,
        secondaryGpuCacheKey: nextSecondaryKey,
      };
      if (nextSource === null && nextSecondarySource === null && nextPlanarYuv === null && nextSecondaryPlanarYuv === null) {
        try { val.release(); } catch {}
        let released = false;
        values[i] = {
          ...val,
          slot: nextSlot,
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
          slot: nextSlot,
          release() {
            if (released) return;
            released = true;
            for (const fn of cleanups) fn();
            origRelease();
          },
        };
      }
    }
  }

  function applyVideoBatch(values: readonly AcquiredVideoSample[]): void {
    for (const entry of videos) {
      entry.currentFrameSubframeVarying = false;
      entry.resolvedSlots = null;
    }
    const byEntry = new Map<WorkerVideoEntry, AcquiredVideoSample[]>();
    for (const val of values) {
      let arr = byEntry.get(val.entry);
      if (!arr) { arr = []; byEntry.set(val.entry, arr); }
      arr.push(val);
    }
    for (const [entry, arr] of byEntry) {
      entry.currentFrameSubframeVarying = arr.some(v => v.subframeVarying);
      const map = new Map<string, VideoFrameSlot>();
      for (const val of arr) {
        map.set(videoSlotKey(val.slot.progFrameKey, val.slot.outputLinear, val.slot.shutterHostKey), val.slot);
      }
      entry.resolvedSlots = map;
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
    lastActiveCanvasIds = activeCanvasIds;
    for (const entry of neededEntries) {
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

  function decodeImages(
    frame: number,
    signal: AbortSignal,
    extraImageIds?: ReadonlySet<string>,
  ): Promise<unknown> | null {
    if (imageNodes.size === 0) return null;
    const pending: Promise<void>[] = [];
    for (const [id, rec] of imageNodes) {
      if (!inFrame(rec.spans, frame) && !extraImageIds?.has(id)) continue;
      if ((rec.bitmap && rec.bitmap.width > 0) || (rec.image16 && rec.image16.width > 0)) continue;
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
    const limit = Math.min(state.frameCount, frame + horizon + 1);
    const upcoming: { readonly entry: WorkerVideoEntry; readonly nextFrame: number }[] = [];
    for (const entry of videos) {
      if (isFrameInUsage(entry.usage, frame)) continue;
      const next = nextFrameInUsage(entry.usage, frame, limit);
      if (next !== null) upcoming.push({ entry, nextFrame: next });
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
    getRgbTransfers: () => rgbTransfers,
    getLutTables: () => lutTables,
    getVideosById: () => videosById,
    getRendersById: () => rendersById as Map<string, RuntimeVisualEntry>,
    getImageBitmap,
    getFontCatalogKey,
    waitForFrame,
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

  const gpuDevice = createDisplaySurface({
    getCanvasSize: () => state.canvas,
    ...(input.canvas === undefined ? {} : { externalCanvas: input.canvas }),
    ...(input.mode === undefined ? {} : { initialMode: input.mode }),
    createCompositor: (canvas, epoch, onDeviceLost) => createPictureCompositor(canvas, epoch, onDeviceLost, compositorHostDeps),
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
    const hasFrames = selection === undefined || selection.length > 0;
    const firstFootprint = hasFrames && firstFrame >= 0 && firstFrame < state.frameCount
      ? collectFrameFootprint(firstFrame, undefined)
      : EMPTY_FOOTPRINT;
    activate(selection);
    for (const id of firstFootprint.activeImageIds) {
      const rec = imageNodes.get(id);
      if (rec && !rec.started) void startImageLoad(rec);
    }
    const pendingImages = [...imageNodes.values()]
      .filter(rec => rec.started && rec.bitmap === null && rec.image16 === null && rec.promise !== null)
      .map(rec => waitForFrame(rec.promise!, signal));
    if (pendingImages.length > 0) await Promise.all(pendingImages);
    await ensureFontsReady(signal);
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
        const urlCounts = countActiveVideoUrls(queriesBySource, options);
        for (const entry of videos) {
          const qList = queriesBySource.get(entry.id);
          if (!qList || qList.length === 0) {
            entry.currentFrameSubframeVarying = false;
            entry.resolvedSlots = null;
            continue;
          }
          const rendition = effectiveVideoRendition(entry, options);
          const sharedUrlCount = rendition.url ? (urlCounts.get(rendition.url) ?? 1) : 1;
          tasks.push((async () => {
            const list = await prepareVideoSourceForQueries(entry, qList, frame, decodeMode, options, signal, {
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
        promoteBatchToL2(prepared);
      }
      applyVideoBatch(prepared);
      if (!waitCanvasBeforeVideo && pendingCanvas.length > 0) {
        await waitForFrame(Promise.all(pendingCanvas.map(entry => entry.readyPromise)), signal);
        signal.throwIfAborted();
      }
      checkActiveEntries(activeEntries);
      if (warmPlaybackDecoder) warmDecoder(frame, options);
      if (fontsDirty) await ensureFontsReady(signal);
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
    if (fontsDirty) await ensureFontsReady(signal);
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

    if (
      Object.keys(update.state).length === 0
      && Object.keys(update.spans.upsert).length === 0
      && update.spans.remove.length === 0
      && Object.keys(update.document).every(key => key === "lutTables" || key === "compositor" || key === "segments" || key === "fonts")
      && !fontsChanged
    ) {
      state = { ...state, document: { ...state.document, ...update.document, spans: nodeSpans, transfers: typedTransfers } };
      rgbTransfers = state.document.transfers;
      if (update.document.lutTables !== undefined || transfersChanged) {
        gpuDevice.getCurrentCompositor()?.clearTables();
      }
      if (update.document.lutTables !== undefined) {
        lutTables = structuredClone(state.document.lutTables) as LutTableEntry[];
      }
      syncImageNodes();
      if (update.document.compositor !== undefined) {
        gpuDevice.getCurrentCompositor()?.pruneLive(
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
    for (const script of [...setupFactories.keys()]) if (!liveSetups.has(script)) setupFactories.delete(script);
    for (const script of [...prepareFactories.keys()]) if (!liveSetups.has(script)) prepareFactories.delete(script);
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
    const didFontsChange = syncFonts() || fontsChanged;
    syncImageNodes();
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
        entries = state.document.entries;
        setups = state.document.setups;
        timeMaps = state.document.timeMaps;
        sourcePlans = state.sources;
        rgbTransfers = state.document.transfers;
        lutTables = prevLutTables;
        videos = sourcePlans.map(plan => createVideo(plan));
        videosById = new Map(videos.map(entry => [entry.id, entry]));
        syncFonts();
        syncImageNodes();
        entriesById = new Map(entries.map(entry => [entry.id, entry]));
        renderEntries = entries.map(entry => ({ entry, spans: spansById(entry.id) }));
        renderAt = indexFrameWork(renderEntries);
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

  function releaseVideoBatch(batch: { readonly values: readonly AcquiredVideoSample[] } | undefined): void {
    if (!batch) return;
    for (const value of batch.values) {
      if (value) {
        const subKey = videoSlotKey(value.slot.progFrameKey, value.slot.outputLinear, value.slot.shutterHostKey);
        if (value.entry.resolvedSlots && value.entry.resolvedSlots.get(subKey) === value.slot) {
          value.entry.resolvedSlots.delete(subKey);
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
    precomputedQueriesBySource?: ReadonlyMap<string, readonly VideoTemporalQuery[]>,
  ): Promise<{ readonly values: AcquiredVideoSample[] }> {
    if (videos.length === 0) return Promise.resolve({ values: [] });
    const mode: WebCodecsDecodeMode = captureSequentialMode ? "sequential" : "scrub";
    const queriesBySource = precomputedQueriesBySource ?? collectFrameFootprint(frame, undefined).videosBySource;
    const urlCounts = countActiveVideoUrls(queriesBySource, undefined);
    const activeSources: { readonly entry: WorkerVideoEntry; readonly queries: readonly VideoTemporalQuery[] }[] = [];
    for (const entry of videos) {
      const qList = queriesBySource.get(entry.id);
      if (qList && qList.length > 0) activeSources.push({ entry, queries: qList });
    }
    if (activeSources.length === 0) return Promise.resolve({ values: [] });
    return Promise.allSettled(activeSources.map(({ entry, queries }) => {
      const rendition = effectiveVideoRendition(entry, undefined);
      const sharedUrlCount = rendition.url ? (urlCounts.get(rendition.url) ?? 1) : 1;
      return prepareVideoSourceForQueries(entry, queries, frame, mode, undefined, signal, {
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

  async function prepareFrameForCapture(
    frame: number,
    signal: AbortSignal,
  ): Promise<{ readonly release: () => void; readonly dagUseCounts: ReadonlyMap<string, number> }> {
    signal.throwIfAborted();
    if (fontsDirty) await ensureFontsReady(signal);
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
    allowRecover = true,
    dagUseCounts?: ReadonlyMap<string, number>,
  ): Promise<void> {
    const prevMode = gpuDevice.getMode();
    gpuDevice.setMode("headless");
    try {
      const maxAttempts = allowRecover ? 2 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const comp = (await gpuDevice.ensureReady(signal)) as PictureCompositor;
        try {
          await comp.renderFrame(frame, signal, density, null, presentToScreen, packOutput, dagUseCounts ?? null);
          return;
        } catch (error) {
          if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST" && attempt === 0 && allowRecover) {
            gpuDevice.markLost((error as Error).message || "capture-render");
            continue;
          }
          throw error;
        }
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
        await renderCompositorFrameForCapture(frame, signal, 1, true, null, true, prepared.dagUseCounts);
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
    async renderFrameToPackSlot(frame, slot, alpha, bitDepth, background, allowRecover, signal, nextPrefetchFrame) {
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
          allowRecover,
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
        true,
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
    update: updateProgram,
    precompileShaders: () => gpuDevice.getCurrentCompositor()?.precompileShaders?.() ?? Promise.resolve(),
    getGpuInfo: () => gpuDevice.getCurrentCompositor()?.getGpuInfo() ?? null,
    async ensureGpuReady(signal?: AbortSignal) {
      const prevMode = gpuDevice.getMode();
      gpuDevice.setMode("headless");
      try {
        const comp = await gpuDevice.ensureReady(signal);
        return comp.getGpuInfo();
      } finally {
        gpuDevice.setMode(prevMode);
      }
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
