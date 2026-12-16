import { compositorChildIds, type WorkingColorSpace } from "../../compositor-graph.js";
import {
  PICTURE_GAUSSIAN_BLUR,
  shutterMidpoint,
  type PictureDissolveEasing,
  type PictureSpatialEvaluation,
  type PictureUniformValue,
  type PictureCompositorDocument,
  type PictureCompositorNode,
} from "../../gpu-compositor.js";
import type { PictureSegment } from "../../picture-program.js";
import type { PictureRect } from "../../picture-space.js";
import {
  BLEND_MODES,
  evalAnimatedParamOn,
  evalUniformBindings,
  parseColorRgb,
  parseCssColor,
} from "../animation-eval.js";
import {
  gaussianSupportMargin,
  isAxisAligned2d,
  isUniformAxisAligned2d,
  mapAxisAlignedRect,
  mat4Identity,
  mat4Multiply,
  mat4TranslateScale,
  pictureMagnification,
  projectPicture,
  rectContains,
  rectEmpty,
  rectExpand,
  rectExpandUniform,
  rectIntersect,
  rectShift,
  rectUnion,
  unmapAxisAlignedRect,
  type Mat4,
} from "../../space-math.js";
import {
  decimalToRat,
  ratAdd,
  ratCmp,
  ratMul,
  ratNorm,
  ratSub,
  ratToSec,
  type BigRat,
} from "../time-map-eval.js";
import type { GpuBindGroupEntry, GpuTexture } from "../webgpu-types.js";
import { MAX_RENDER_DENSITY, MIN_RENDER_DENSITY } from "../display-surface.js";
import {
  GPU_CACHE_POOL_BUDGET_BYTES,
  srgbToLinearRgb,
  srgbToLinearRgba,
  surfTarget,
  surfView,
  type GpuContext,
} from "./gpu-context.js";
import { PATH_MASK_AA_MARGIN_PX, type LeafRenderer } from "./leaves.js";
import type { MediaSurfaces } from "./media-surfaces.js";
import type { ShaderAndGradePasses } from "./passes.js";
import {
  createSpace3dBspCache,
  renderSpace3dNode,
  space3dShutterIsStationary,
  type Space3dEvaluation,
} from "./space3d-bsp.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  isDetachedGpuVideoFrame,
  type CompositorHostDeps,
  type CompositorPolicy,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
  type PackOutputRequest,
  type RenderFrameResult,
  type RenderTarget,
  type RgbTransferOverride,
  type RuntimeCompositorNode,
} from "./types.js";

/** Frame DAG evaluator: temporal sampling, support bounds, pre-rasterization, and WebGPU compositing. */

type TemporalNode = Extract<PictureCompositorNode, { readonly kind: "temporal" }>;
type AlphaMixNode = Extract<PictureCompositorNode, { readonly kind: "alpha-mix" }>;

type ShaderDynamicResult = {
  readonly uniforms: Record<string, PictureUniformValue>;
  readonly spatial?: PictureSpatialEvaluation;
};

type ShutterChainEntry = {
  readonly id: string;
  readonly node: Extract<RuntimeCompositorNode, { readonly kind: "spatial" | "remap" | "box" }>;
};

type DagCacheEntry = {
  readonly key: string;
  readonly surf: CompositorSurface;
  remaining: number;
  released: boolean;
};

export type FrameRenderer = {
  segmentAt(frame: number): PictureSegment | null;
  staticSignatureAt(frame: number): string | null;
  clearCaches(destroy?: boolean): void;
  renderFrame(
    frame: number,
    signal: AbortSignal | undefined,
    outputDensity?: number,
    policy?: CompositorPolicy | null,
    presentToScreen?: boolean,
    overrideTargetSurf?: CompositorSurface | null,
    overrideBgRgba?: readonly [number, number, number, number] | null,
    packOutput?: PackOutputRequest | null,
  ): Promise<RenderFrameResult>;
};

function evalDissolveEasing(x: number, kind: PictureDissolveEasing): number {
  if (kind === "ease-in") return x * x;
  if (kind === "ease-out") return 1 - (1 - x) * (1 - x);
  if (kind === "ease-in-out") return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
  return x;
}

function computeSpatialClip(
  ref: PictureRect,
  clip: PictureRect | "reference" | null | undefined,
  clipInset: readonly [number, number, number, number] | undefined,
): PictureRect | null {
  let rect: PictureRect | null = clip === "reference"
    ? { ...ref }
    : (clip && typeof clip === "object"
      ? { x: clip.x, y: clip.y, width: Math.max(0, clip.width), height: Math.max(0, clip.height) }
      : null);
  if (clipInset) {
    const [t, r, b, l] = clipInset;
    const insetRect: PictureRect = {
      x: ref.x + ref.width * l,
      y: ref.y + ref.height * t,
      width: Math.max(0, ref.width * (1 - l - r)),
      height: Math.max(0, ref.height * (1 - t - b)),
    };
    rect = rect ? rectIntersect(rect, insetRect) : insetRect;
  }
  return rect;
}

/**
 * Geometric scale bucketing (1/8-octave steps = 2^(1/8) ≈ +9.05% max oversampling), following
 * browser compositor scale-bucket patterns so smooth 2D zoom animations reuse pooled offscreen
 * textures instead of allocating a distinct 1px-apart float16 texture on every frame/subframe.
 * Clamped to the shared `[MIN_RENDER_DENSITY, MAX_RENDER_DENSITY]` bounds from `display-surface.ts`.
 */
const DENSITY_QUANTIZATION_STEPS_PER_OCTAVE = 8;

function quantize2dChildDensity(baseDensity: number, factor: number): number {
  if (!Number.isFinite(factor) || factor <= 0) return baseDensity;
  if (Math.abs(factor - 1) <= 1e-4) return baseDensity;
  const clamped = Math.max(MIN_RENDER_DENSITY, Math.min(MAX_RENDER_DENSITY, factor));
  const quantized = Math.pow(
    2,
    Math.ceil(Math.log2(clamped) * DENSITY_QUANTIZATION_STEPS_PER_OCTAVE) / DENSITY_QUANTIZATION_STEPS_PER_OCTAVE,
  );
  return baseDensity * quantized;
}

export function createFrameRenderer(
  gpu: GpuContext,
  host: CompositorHostDeps,
  media: MediaSurfaces,
  leaves: LeafRenderer,
  passes: ShaderAndGradePasses,
): FrameRenderer {
  type EchoCacheEntry = {
    readonly key: string;
    readonly surf: CompositorSurface;
    readonly byteSize: number;
  };
  const MAX_ECHO_CACHE_ENTRIES = 16;
  const echoCache = new Map<string, EchoCacheEntry>();
  let echoCacheBytes = 0;
  let echoTouchedThisFrame = false;
  let lastEchoComp: PictureCompositorDocument | null = null;
  const space3dBspCache = createSpace3dBspCache();

  function releaseEchoEntry(entry: EchoCacheEntry, destroy: boolean): void {
    echoCacheBytes = Math.max(0, echoCacheBytes - entry.byteSize);
    if (!destroy && gpu.isAlive() && entry.surf.tex) {
      gpu.releaseSurface({ ...entry.surf, pooled: true });
    } else if (entry.surf.tex) {
      gpu.destroyResource(entry.surf.tex);
    }
  }

  function clearEchoCache(destroy = false): void {
    for (const entry of echoCache.values()) {
      releaseEchoEntry(entry, destroy);
    }
    echoCache.clear();
    echoCacheBytes = 0;
  }

  function trimEchoCacheToBudget(keepKey?: string): void {
    while (echoCache.size > MAX_ECHO_CACHE_ENTRIES || echoCacheBytes > GPU_CACHE_POOL_BUDGET_BYTES) {
      const oldest = echoCache.values().next().value;
      if (!oldest || oldest.key === keepKey) break;
      echoCache.delete(oldest.key);
      releaseEchoEntry(oldest, false);
    }
  }

  function putEchoCache(key: string, surf: CompositorSurface): CompositorSurface {
    const owned: CompositorSurface = { ...surf, pooled: false };
    const bpp = owned.format === FLOAT16_FORMAT ? 8 : 4;
    const byteSize = Math.max(1, owned.width) * Math.max(1, owned.height) * bpp;
    if (byteSize > GPU_CACHE_POOL_BUDGET_BYTES) {
      return surf;
    }
    const existing = echoCache.get(key);
    if (existing) {
      echoCache.delete(key);
      releaseEchoEntry(existing, false);
    }
    echoCache.set(key, { key, surf: owned, byteSize });
    echoCacheBytes += byteSize;
    trimEchoCacheToBudget(key);
    return owned;
  }

  function clearCaches(destroy = false): void {
    clearEchoCache(destroy);
    space3dBspCache.clear();
  }

  function segmentAt(frame: number): PictureSegment | null {
    const segs = host.getState().document.segments;
    if (!Array.isArray(segs) || segs.length === 0) return null;
    let lo = 0;
    let hi = segs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const seg = segs[mid]!;
      if (frame < seg.startFrame) hi = mid - 1;
      else if (frame >= seg.endFrameExclusive) lo = mid + 1;
      else return seg;
    }
    return null;
  }

  function staticSignatureAt(frame: number): string | null {
    const seg = segmentAt(frame);
    return seg && seg.temporal === "static" ? seg.signature : null;
  }

  function isNodeActive(nodeId: string, frame: number): boolean {
    const s = host.getState().document.spans[nodeId];
    if (!s || s.length === 0) return false;
    for (let i = 0; i < s.length; i++) {
      const span = s[i]!;
      if (frame >= span.startFrame && frame < span.endFrameExclusive) return true;
    }
    return false;
  }

  function temporalSampleSchedule(
    node: TemporalNode,
    centerFrame: number,
    centerPf: number,
    policy: CompositorPolicy | null = null,
  ): { readonly sampleFrame: number; readonly weight: number }[] {
    const state = host.getState();
    const isShutter = node.semantics === "shutter";
    let count = node.samples;
    if (
      isShutter && policy && typeof policy.motionBlurSamplesCap === "number"
      && Number.isFinite(policy.motionBlurSamplesCap) && policy.motionBlurSamplesCap >= 1
    ) {
      count = Math.min(count, Math.max(1, Math.floor(policy.motionBlurSamplesCap)));
    }
    if (count <= 1) {
      return [{ sampleFrame: centerFrame, weight: 1 }];
    }
    const shutterRat = node.shutterRatio
      ? ratNorm(BigInt(node.shutterRatio.numerator), BigInt(node.shutterRatio.denominator))
      : decimalToRat(node.shutter);
    const anchor = node.anchor ?? "centered";
    const centerProgRat: BigRat = Number.isInteger(centerPf)
      ? [BigInt(centerPf), 1n]
      : (host.timeEval.getExactProgrammeFrameRat(centerPf) ?? decimalToRat(centerPf));
    const centerHostProg = host.programmeFrameAt(host.nearestSlot(centerPf));
    const offsets: number[] = [];
    const offsetRats: BigRat[] = [];
    for (let i = 0; i < count; i++) {
      let offRat: BigRat;
      if (isShutter) {
        offRat = ratMul(ratNorm(BigInt(shutterMidpoint(i, count, anchor)), BigInt(2 * count)), shutterRat);
      } else if (anchor === "trailing") {
        offRat = ratMul(ratNorm(-BigInt(count - 1 - i), BigInt(count - 1)), shutterRat);
      } else if (anchor === "leading") {
        offRat = ratMul(ratNorm(BigInt(i), BigInt(count - 1)), shutterRat);
      } else {
        offRat = ratMul(ratNorm(BigInt(2 * i - (count - 1)), BigInt(2 * (count - 1))), shutterRat);
      }
      offsetRats.push(offRat);
      offsets.push(ratToSec(offRat));
    }
    let weights: number[];
    if (Array.isArray(node.weights) && node.weights.length === count) {
      const sum = node.weights.reduce((a, b) => a + b, 0) || 1;
      weights = node.weights.map(w => w / sum);
    } else if (!isShutter && node.decay !== undefined && node.decay < 1) {
      const decay = node.decay;
      const raw = offsets.map(off => Math.pow(decay, Math.abs(off)));
      const sum = raw.reduce((a, b) => a + b, 0) || 1;
      weights = raw.map(w => w / sum);
    } else {
      weights = new Array<number>(count).fill(1 / count);
    }
    const maxProgRat: BigRat = [BigInt(Math.max(0, (state.document.outputFrameCount ?? state.frameCount) - 1)), 1n];
    const zeroRat: BigRat = [0n, 1n];
    return offsets.map((off, i) => {
      let pfRat = ratAdd(centerProgRat, offsetRats[i]!);
      let effOff = off;
      if (!isShutter) {
        if (ratCmp(pfRat, zeroRat) < 0) {
          pfRat = zeroRat;
          effOff = ratToSec(ratSub(pfRat, centerProgRat));
        } else if (ratCmp(pfRat, maxProgRat) > 0) {
          pfRat = maxProgRat;
          effOff = ratToSec(ratSub(pfRat, centerProgRat));
        }
      }
      const sampleFrame = centerFrame + effOff;
      const pfDirect = centerPf + effOff;
      host.timeEval.registerExactProgrammeFrame(pfDirect, pfRat, centerHostProg);
      return { sampleFrame, weight: weights[i]! };
    });
  }

  async function renderFrame(
    frame: number,
    signal: AbortSignal | undefined,
    outputDensity = 1,
    policy: CompositorPolicy | null = null,
    presentToScreen = true,
    overrideTargetSurf: CompositorSurface | null = null,
    overrideBgRgba: readonly [number, number, number, number] | null = null,
    packOutput: PackOutputRequest | null = null,
  ): Promise<RenderFrameResult> {
    gpu.assertAlive("renderFrame-enter");
    const state = host.getState();
    const outputFrames = host.getOutputFrames();
    const installed = state.document.compositor;
    if (!installed) throw new Error("Missing Picture compositor document.");

    let compNodes = installed.nodes as Record<string, RuntimeCompositorNode>;
    let comp: PictureCompositorDocument = installed;
    let overrideUsesBackdropBlend = false;
    if (policy?.nodeOverrides?.length) {
      const nodes = Object.create(installed.nodes) as Record<string, RuntimeCompositorNode>;
      for (const change of policy.nodeOverrides) {
        const node = nodes[change.node] ?? (installed.nodes[change.node] as RuntimeCompositorNode | undefined);
        if (!node || node.kind !== change.kind) {
          throw new Error("Unavailable Picture node override for " + change.node);
        }
        switch (change.kind) {
          case "remap":
            nodes[change.node] = {
              ...node,
              ...(change.matrix !== undefined ? { matrix: change.matrix } : {}),
              ...(change.opacity !== undefined ? { opacity: change.opacity } : {}),
            } as RuntimeCompositorNode;
            break;
          case "crop":
            nodes[change.node] = { ...node, rect: change.rect, reference: change.rect } as RuntimeCompositorNode;
            break;
          case "spatial": {
            const spatialNode = node as Extract<RuntimeCompositorNode, { readonly kind: "spatial" }>;
            nodes[change.node] = {
              ...spatialNode,
              stateOverride: {
                ...(spatialNode.stateOverride ?? {}),
                ...(change.transform !== undefined ? { transform: change.transform } : {}),
                ...(change.opacity !== undefined ? { opacity: change.opacity } : {}),
                ...(change.clip !== undefined ? { clip: change.clip } : {}),
                ...(change.clipRadius !== undefined ? { clipRadius: change.clipRadius } : {}),
              },
            } as RuntimeCompositorNode;
            break;
          }
          case "box":
            if (change.blendMode !== undefined && change.blendMode !== "normal") {
              overrideUsesBackdropBlend = true;
            }
            nodes[change.node] = {
              ...node,
              ...(change.opacity !== undefined ? { opacity: change.opacity } : {}),
              ...(change.blendMode !== undefined ? { blendMode: change.blendMode } : {}),
            } as RuntimeCompositorNode;
            break;
          case "rgb-transfer": {
            const rgbNode = node as Extract<RuntimeCompositorNode, { readonly kind: "rgb-transfer" }>;
            nodes[change.node] = {
              ...rgbNode,
              transferOverride: {
                ...(rgbNode.transferOverride ?? {}),
                ...(Object.prototype.hasOwnProperty.call(change, "linear") ? { linear: change.linear } : {}),
                ...(Object.prototype.hasOwnProperty.call(change, "correction") ? { correction: change.correction } : {}),
                ...(Object.prototype.hasOwnProperty.call(change, "detail") ? { detail: change.detail } : {}),
                ...(change.lutAmount !== undefined ? { lutAmount: change.lutAmount } : {}),
              },
            } as RuntimeCompositorNode;
            break;
          }
          case "blur": {
            const { radiusParam: _rp, ...rest } = node as Extract<RuntimeCompositorNode, { readonly kind: "blur" }>;
            nodes[change.node] = { ...rest, radius: change.radius } as RuntimeCompositorNode;
            break;
          }
          case "border": {
            const bNode = node as Extract<RuntimeCompositorNode, { readonly kind: "border" }>;
            const next: Record<string, unknown> = { ...bNode };
            if (change.color !== undefined) { next.color = change.color; delete next.colorParam; }
            if (change.width !== undefined) { next.width = change.width; delete next.widthParam; }
            nodes[change.node] = next as unknown as RuntimeCompositorNode;
            break;
          }
          case "shadow": {
            const sNode = node as Extract<RuntimeCompositorNode, { readonly kind: "shadow" }>;
            const next: Record<string, unknown> = { ...sNode };
            if (change.color !== undefined) { next.color = change.color; delete next.colorParam; }
            if (change.opacity !== undefined) { next.opacity = change.opacity; delete next.opacityParam; }
            if (change.offset !== undefined) {
              next.offset = change.offset;
              delete next.offsetParam;
              delete next.offsetXParam;
              delete next.offsetYParam;
            }
            if (change.blur !== undefined) { next.blur = change.blur; delete next.blurParam; }
            if (change.outset !== undefined) { next.outset = change.outset; }
            nodes[change.node] = next as unknown as RuntimeCompositorNode;
            break;
          }
          case "shader": {
            const shNode = node as Extract<RuntimeCompositorNode, { readonly kind: "shader" }>;
            nodes[change.node] = {
              ...shNode,
              ...(change.uniforms !== undefined ? { uniformsOverride: { ...(shNode.uniformsOverride ?? {}), ...change.uniforms } } : {}),
            } as RuntimeCompositorNode;
            break;
          }
          default:
            throw new Error("Unsupported Picture node override for " + (change as { readonly node: string }).node);
        }
      }
      compNodes = nodes;
      comp = {
        ...installed,
        nodes,
        ...(overrideUsesBackdropBlend ? { usesBackdropBlend: true, canRenderDirectToScreen: false } : {}),
      };
    }

    if (lastEchoComp !== installed) {
      if (lastEchoComp !== null) clearCaches(false);
      lastEchoComp = installed;
    }
    const rootSpace: WorkingColorSpace = (state.document.workingSpace?.colorSpace ?? installed.workingSpace?.colorSpace) === "linear-srgb"
      ? "linear-srgb"
      : "srgb";
    const rootIsLinear = rootSpace === "linear-srgb";
    const precomputedSpaces = installed.nodeColorSpaces;
    const precomputedFormats = installed.nodeSurfaceFormats;
    const nodeIsLinear = (id: string): boolean => (precomputedSpaces?.[id] ?? rootSpace) === "linear-srgb";
    const surfaceFormatFor = (id: string): OffscreenSurfaceFormat =>
      precomputedFormats?.[id] === "rgba16f" ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const sharedNodeSet = installed.sharedNodes !== undefined && installed.sharedNodes.length > 0
      ? new Set(installed.sharedNodes)
      : null;
    gpu.currentFrameProvisional = false;
    const { width: canvasW, height: canvasH, background, alpha } = state.canvas;
    const requestedDensity = (typeof outputDensity === "number" && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    const rootDensity = pixelW / canvasW;

    host.timeEval.clearExactProgrammeFrames();
    const rootPf = outputFrames === null ? frame : outputFrames[frame]!;
    let shutterHostFrame: number | null = null;
    let shutterHostSampleFrame: number | null = null;
    const pFrameAt = (f: number): number => (outputFrames === null ? f : rootPf + (f - frame));
    const nearestDiscrete = (f: number): number => host.nearestSlot(pFrameAt(f));
    let subframeInvariantCache: Map<string, { readonly surf: CompositorSurface } | null> | null = null;
    const activeDiscreteFrame = (f: number): number => (shutterHostFrame !== null ? shutterHostFrame : nearestDiscrete(f));
    const timeSecAt = (f: number): number => ratToSec(host.timeEval.programmeFrameToRat(pFrameAt(f)));
    const evalCache = new Map<string, unknown>();
    const supportCache = new Map<string, PictureRect>();
    const dagCountsByFrame = new Map<number, Map<string, number>>();
    const dagSurfaceCache = new Map<string, DagCacheEntry>();
    const sequentialFrameResults = new Map<string, CompositorSurface | null>();
    const runtimeInvariantCache = new Map<string, boolean>();
    const runtimeInvariantVisiting = new Set<string>();
    const rendersById = host.getRendersById();
    const videosById = host.getVideosById();

    function isRuntimeSubframeInvariant(nodeId: string): boolean {
      if (runtimeInvariantCache.has(nodeId)) return runtimeInvariantCache.get(nodeId)!;
      if (runtimeInvariantVisiting.has(nodeId)) return false;
      const node = compNodes[nodeId];
      if (!node) return true;
      runtimeInvariantVisiting.add(nodeId);
      let inv = false;
      switch (node.kind) {
        case "image":
        case "video":
          inv = true;
          break;
        case "canvas-leaf": {
          const leaf = rendersById.get(nodeId);
          const tm = leaf?.temporal ?? node.temporal;
          const hasAnimParams = Boolean(leaf?.animatedParams && Object.keys(leaf.animatedParams).length > 0);
          const selfInv = node.contract?.temporal === "static"
            || tm?.mode === "sequential"
            || (tm?.mode === "static" && !hasAnimParams);
          inv = selfInv && (!node.inputs || Object.values(node.inputs).every(isRuntimeSubframeInvariant));
          break;
        }
        case "path-mask":
          inv = node.contract?.temporal === "static";
          break;
        case "box":
          inv = node.children.every(isRuntimeSubframeInvariant);
          break;
        case "crop":
        case "remap":
          inv = isRuntimeSubframeInvariant(node.input);
          break;
        case "temporal":
          inv = node.semantics === "shutter" && isRuntimeSubframeInvariant(node.input);
          break;
        case "spatial":
        case "rgb-transfer":
        case "color-space-convert":
        case "blur":
        case "border":
        case "shadow":
          inv = node.contract?.temporal === "static" && isRuntimeSubframeInvariant(node.input);
          break;
        case "dissolve":
          inv = node.contract?.temporal === "static"
            && isRuntimeSubframeInvariant(node.outgoing)
            && isRuntimeSubframeInvariant(node.incoming);
          break;
        case "alpha-mix":
          inv = node.contract?.temporal === "static"
            && (node.content === undefined || isRuntimeSubframeInvariant(node.content))
            && isRuntimeSubframeInvariant(node.effect)
            && isRuntimeSubframeInvariant(node.matte);
          break;
        case "shader":
        case "space-3d":
          inv = node.contract?.temporal === "static"
            && Object.values(node.inputs).every(isRuntimeSubframeInvariant);
          break;
      }
      runtimeInvariantVisiting.delete(nodeId);
      runtimeInvariantCache.set(nodeId, inv);
      return inv;
    }

    async function acquireSubframeInvariantSurface(nodeId: string, density: number, mipmapped = false): Promise<CompositorSurface | null> {
      const key = nodeId + "@" + Math.round(density * 1000) + (mipmapped ? ":mip" : "");
      const hit = subframeInvariantCache!.get(key);
      if (hit !== undefined) {
        gpu.stats.temporalInvariantHits += 1;
        return hit ? { ...hit.surf, pooled: false } : null;
      }
      const prevCache = subframeInvariantCache;
      subframeInvariantCache = null;
      let surf: CompositorSurface | null;
      try {
        surf = await evalToSurface(nodeId, density, null, shutterHostSampleFrame!, true, mipmapped);
      } finally {
        subframeInvariantCache = prevCache;
      }
      if (!surf) {
        subframeInvariantCache!.set(key, null);
        return null;
      }
      if (surf.externalSource) surf = media.materializeExternalSurface(surf, mipmapped);
      subframeInvariantCache!.set(key, { surf });
      return { ...surf, pooled: false };
    }

    function releaseSubframeInvariantCache(cache: Map<string, { readonly surf: CompositorSurface } | null> | null): void {
      if (!cache) return;
      for (const entry of cache.values()) {
        if (entry && entry.surf) gpu.releaseSurface(entry.surf);
      }
      cache.clear();
    }

    function tryAnalyzeShutterTransformChain(startId: string, hostDf: number): { readonly chain: ShutterChainEntry[]; readonly baseId: string } | null {
      const chain: ShutterChainEntry[] = [];
      const seen = new Set<string>();
      let curId: string | undefined = startId;
      while (curId && !seen.has(curId)) {
        seen.add(curId);
        const cur: RuntimeCompositorNode | undefined = compNodes[curId];
        if (!cur || !isNodeActive(curId, hostDf)) return null;
        if (cur.kind === "spatial") {
          if (isRuntimeSubframeInvariant(curId)) {
            return chain.length > 0 ? { chain, baseId: curId } : null;
          }
          chain.push({ id: curId, node: cur });
          curId = cur.input;
          continue;
        }
        if (cur.kind === "remap") {
          chain.push({ id: curId, node: cur });
          curId = cur.input;
          continue;
        }
        if (
          cur.kind === "box"
          && cur.children.length === 1
          && !cur.clip
          && !cur.isolate
          && (cur.blendMode === undefined || cur.blendMode === "normal")
        ) {
          if (isRuntimeSubframeInvariant(curId)) {
            return chain.length > 0 ? { chain, baseId: curId } : null;
          }
          chain.push({ id: curId, node: cur });
          curId = cur.children[0];
          continue;
        }
        if (isRuntimeSubframeInvariant(curId)) {
          return chain.length > 0 ? { chain, baseId: curId } : null;
        }
        return null;
      }
      return null;
    }

    function evalShutterTransformSample(chain: readonly ShutterChainEntry[], sampleFrame: number): { readonly mat: Mat4; readonly op: number } | null {
      let mat: Mat4 = mat4Identity();
      let op = 1;
      for (let i = 0; i < chain.length; i++) {
        const { id, node } = chain[i]!;
        if (node.kind === "remap") {
          mat = mat4Multiply(mat, node.matrix);
        } else if (node.kind === "box") {
          op *= (node.opacity ?? 1);
          if (node.matrix) mat = mat4Multiply(mat, node.matrix);
          else if (node.scale !== undefined || node.offset !== undefined) {
            const s = node.scale ?? 1;
            const [ox, oy] = node.offset ?? [0, 0];
            mat = mat4Multiply(mat, mat4TranslateScale(ox, oy, s, s));
          }
        } else if (node.kind === "spatial") {
          const ev = (evalDynamic(id, node, sampleFrame) as PictureSpatialEvaluation | null) ?? {};
          if (ev.clip || ev.clipInset || (ev.clipRadius && ev.clipRadius > 0)) return null;
          op *= (ev.opacity ?? 1);
          if (ev.transform) mat = mat4Multiply(mat, ev.transform);
        }
      }
      return { mat, op };
    }

    function shutterChainIsStationary(baseSup: PictureRect, samples: readonly { readonly mat: Mat4; readonly op: number }[]): boolean {
      let refCorners: number[] | null = null;
      let refOp: number | null = null;
      const x0 = baseSup.x, y0 = baseSup.y, x1 = baseSup.x + baseSup.width, y1 = baseSup.y + baseSup.height;
      const corners: readonly (readonly [number, number])[] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i]!;
        if (refOp === null) refOp = s.op;
        else if (Math.abs(s.op - refOp) > 0.002) return false;
        if (s.op <= 1e-5) continue;
        const m = s.mat;
        const projected: number[] = [];
        for (let c = 0; c < 4; c++) {
          const px = corners[c]![0], py = corners[c]![1];
          const w = m[3]! * px + m[7]! * py + m[15]!;
          const invW = Math.abs(w) > 1e-6 ? 1 / w : 1;
          projected.push((m[0]! * px + m[4]! * py + m[12]!) * invW, (m[1]! * px + m[5]! * py + m[13]!) * invW);
        }
        if (refCorners === null) {
          refCorners = projected;
        } else {
          for (let j = 0; j < 8; j += 2) {
            if (Math.hypot(projected[j]! - refCorners[j]!, projected[j + 1]! - refCorners[j + 1]!) >= 0.25) return false;
          }
        }
      }
      return true;
    }

    function tryCheckSpace3dShutterStationary(
      inputId: string,
      schedule: readonly { readonly sampleFrame: number; readonly weight: number }[],
      hostDf: number,
      hostSampleFrame: number,
      density: number,
    ): boolean {
      const s3d = compNodes[inputId];
      if (!s3d || s3d.kind !== "space-3d") return false;
      const prevHost = shutterHostFrame;
      const prevSample = shutterHostSampleFrame;
      shutterHostFrame = hostDf;
      shutterHostSampleFrame = hostSampleFrame;
      const evaluations: (Space3dEvaluation | null)[] = [];
      try {
        for (const cid of Object.values(s3d.inputs)) {
          if (!isNodeActive(cid, hostDf)) continue;
          if (isRuntimeSubframeInvariant(cid)) continue;
          const analyzed = tryAnalyzeShutterTransformChain(cid, hostDf);
          if (!analyzed) return false;
          const evaluated: { readonly mat: Mat4; readonly op: number }[] = [];
          for (let i = 0; i < schedule.length; i++) {
            const ev = evalShutterTransformSample(analyzed.chain, schedule[i]!.sampleFrame);
            if (!ev) return false;
            evaluated.push(ev);
          }
          const baseSup = nodeSupport(analyzed.baseId, hostSampleFrame);
          if (baseSup.width > 0 && baseSup.height > 0 && !shutterChainIsStationary(baseSup, evaluated)) {
            return false;
          }
        }
        for (let i = 0; i < schedule.length; i++) {
          evaluations.push(evalDynamic(inputId, s3d, schedule[i]!.sampleFrame) as Space3dEvaluation | null);
        }
      } finally {
        shutterHostFrame = prevHost;
        shutterHostSampleFrame = prevSample;
      }
      return space3dShutterIsStationary(s3d, evaluations, density);
    }

    function isDirectSurfaceTemporalInput(inputId: string): boolean {
      const inputNode = compNodes[inputId];
      if (!inputNode) return false;
      switch (inputNode.kind) {
        case "space-3d":
        case "blur":
        case "border":
        case "shadow":
        case "rgb-transfer":
        case "color-space-convert":
        case "dissolve":
        case "alpha-mix":
        case "video":
        case "image":
        case "canvas-leaf":
          return true;
        default:
          return false;
      }
    }

    function dagUseCountsFor(df: number): Map<string, number> {
      let counts = dagCountsByFrame.get(df);
      if (counts) return counts;
      counts = new Map<string, number>();
      const expanded = new Set<string>();
      const visit = (id: string): void => {
        const node = compNodes[id];
        if (!node || !isNodeActive(id, df)) return;
        counts!.set(id, (counts!.get(id) || 0) + 1);
        if (expanded.has(id)) return;
        expanded.add(id);
        for (const childId of compositorChildIds(node)) visit(childId);
      };
      visit(comp.root);
      dagCountsByFrame.set(df, counts);
      return counts;
    }

    async function acquireSharedSurface(nodeId: string, density: number, f: number): Promise<DagCacheEntry | null> {
      const df = activeDiscreteFrame(f);
      const useCount = dagUseCountsFor(df).get(nodeId) || 1;
      const key = nodeId + "@" + f + "@" + Math.round(density * 1000);
      let entry = dagSurfaceCache.get(key);
      if (!entry) {
        let surf = await evalToSurface(nodeId, density, null, f, true);
        if (!surf) return null;
        if (surf.externalSource) surf = media.materializeExternalSurface(surf);
        entry = { key, surf, remaining: useCount, released: false };
        dagSurfaceCache.set(key, entry);
      }
      return entry;
    }

    function consumeDagEntry(entry: DagCacheEntry | null | undefined): void {
      if (!entry || entry.released) return;
      entry.remaining -= 1;
      if (entry.remaining <= 0) {
        entry.released = true;
        dagSurfaceCache.delete(entry.key);
        gpu.releaseSurface(entry.surf);
      }
    }

    function releaseDagCache(): void {
      for (const entry of dagSurfaceCache.values()) {
        if (!entry.released) {
          entry.released = true;
          gpu.releaseSurface(entry.surf);
        }
      }
      dagSurfaceCache.clear();
    }

    function evalDynamic(nodeId: string, node: RuntimeCompositorNode, f = frame): unknown {
      const cacheKey = f === frame ? nodeId : nodeId + "@" + f;
      if (evalCache.has(cacheKey)) return evalCache.get(cacheKey);
      const pf = pFrameAt(f);
      node.__currentFrame = pf;
      let result: unknown = null;
      if (node.kind === "spatial") {
        const fn = passes.getEvaluator(nodeId, node);
        const base = (fn ? fn(pf) : (node.state ?? {})) as PictureSpatialEvaluation;
        result = node.stateOverride ? { ...base, ...node.stateOverride } : base;
      } else if (node.kind === "shader") {
        const fn = passes.getEvaluator(nodeId, node);
        const tSourceExact = node.sourceTime !== undefined ? host.timeEval.readSourceTimeExact(node.sourceTime, pf) : null;
        const bound = evalUniformBindings(host.timeEval, node, pf);
        const dyn = (fn ? fn(tSourceExact ?? pf, rootDensity) : {}) as {
          readonly uniforms?: Readonly<Record<string, PictureUniformValue>>;
          readonly spatial?: PictureSpatialEvaluation;
        } | null;
        const spatial = dyn?.spatial ?? (node.spatial && node.spatial !== "render" ? (node.spatial as PictureSpatialEvaluation) : undefined);
        result = {
          uniforms: { ...(node.uniforms ?? {}), ...(bound ?? {}), ...(dyn?.uniforms ?? {}), ...(node.uniformsOverride ?? {}) },
          ...(spatial !== undefined ? { spatial } : {}),
        } satisfies ShaderDynamicResult;
      } else if (node.kind === "space-3d") {
        const fn = passes.getEvaluator(nodeId, node);
        result = fn ? fn(pf) : null;
      } else if (node.kind === "rgb-transfer") {
        const fn = passes.getEvaluator(nodeId, node);
        result = fn ? fn(pf) : null;
      }
      evalCache.set(cacheKey, result);
      return result;
    }

    function nodeSupport(nodeId: string, f = frame): PictureRect {
      const cacheKey = (shutterHostFrame !== null ? "s" + shutterHostFrame + ":" : "") + (f === frame ? nodeId : nodeId + "@" + f);
      if (supportCache.has(cacheKey)) return supportCache.get(cacheKey)!;
      const node = compNodes[nodeId];
      const df = activeDiscreteFrame(f);
      if (!node || !isNodeActive(nodeId, df)) {
        const e = rectEmpty();
        supportCache.set(cacheKey, e);
        return e;
      }
      let rect: PictureRect;
      if (node.kind === "image" || node.kind === "video") {
        rect = node.reference;
      } else if (node.kind === "canvas-leaf") {
        rect = node.outset ? rectExpand(node.reference, node.outset) : node.reference;
      } else if (node.kind === "crop") {
        rect = rectIntersect(nodeSupport(node.input, f), node.rect);
      } else if (node.kind === "remap") {
        rect = node.opacity !== undefined && node.opacity <= 0
          ? rectEmpty()
          : projectPicture(nodeSupport(node.input, f), node.matrix);
      } else if (node.kind === "rgb-transfer" || node.kind === "color-space-convert") {
        rect = nodeSupport(node.input, f);
      } else if (node.kind === "blur") {
        const base = nodeSupport(node.input, f);
        rect = node.outset ? rectExpand(base, node.outset) : base;
      } else if (node.kind === "border") {
        rect = node.fitToInput ? nodeSupport(node.input, f) : rectUnion([nodeSupport(node.input, f), node.reference]);
      } else if (node.kind === "shadow") {
        const base = nodeSupport(node.input, f);
        rect = node.outset ? rectExpand(base, node.outset) : base;
      } else if (node.kind === "dissolve") {
        rect = rectUnion([nodeSupport(node.outgoing, f), nodeSupport(node.incoming, f)]);
      } else if (node.kind === "temporal") {
        if (node.semantics === "shutter" && shutterHostFrame !== null) {
          rect = nodeSupport(node.input, f);
        } else {
          const schedule = temporalSampleSchedule(node, f, pFrameAt(f), policy);
          const prevHost = shutterHostFrame;
          const prevSample = shutterHostSampleFrame;
          if (node.semantics === "shutter") {
            shutterHostFrame = nearestDiscrete(f);
            shutterHostSampleFrame = f;
          } else {
            shutterHostFrame = null;
            shutterHostSampleFrame = null;
          }
          try {
            rect = rectUnion(schedule.map(s => nodeSupport(node.input, s.sampleFrame)));
          } finally {
            shutterHostFrame = prevHost;
            shutterHostSampleFrame = prevSample;
          }
        }
      } else if (node.kind === "alpha-mix") {
        if (node.content !== undefined) {
          rect = rectUnion([nodeSupport(node.content, f), nodeSupport(node.effect, f)]);
        } else {
          const hasFeather = (node.feather ?? 0) > PICTURE_GAUSSIAN_BLUR.zeroEpsilon || node.featherParam !== undefined;
          rect = (node.invert || hasFeather) ? nodeSupport(node.effect, f) : rectIntersect(nodeSupport(node.effect, f), nodeSupport(node.matte, f));
        }
      } else if (node.kind === "path-mask") {
        const st = leaves.evalPathMaskState(node, pFrameAt(f));
        if (st.opacity <= 0 || st.shapes.length === 0) {
          rect = rectEmpty();
        } else {
          const ref = node.reference;
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          let hasInvertedShape = false;
          for (const sh of st.shapes) {
            if (sh.invert) hasInvertedShape = true;
            for (const pt of sh.path.points) {
              const px = ref.x + pt.p[0] * ref.width;
              const py = ref.y + pt.p[1] * ref.height;
              if (px < minX) minX = px;
              if (py < minY) minY = py;
              if (px > maxX) maxX = px;
              if (py > maxY) maxY = py;
              if (pt.in) {
                const ix = px + pt.in[0] * ref.width, iy = py + pt.in[1] * ref.height;
                if (ix < minX) minX = ix;
                if (iy < minY) minY = iy;
                if (ix > maxX) maxX = ix;
                if (iy > maxY) maxY = iy;
              }
              if (pt.out) {
                const ox = px + pt.out[0] * ref.width, oy = py + pt.out[1] * ref.height;
                if (ox < minX) minX = ox;
                if (oy < minY) minY = oy;
                if (ox > maxX) maxX = ox;
                if (oy > maxY) maxY = oy;
              }
            }
          }
          if (!Number.isFinite(minX)) {
            rect = rectEmpty();
          } else {
            rect = { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) };
            if (hasInvertedShape) rect = rectUnion([rect, ref]);
            const pad = Math.max(0, st.expansion)
              + Math.max(0, st.feather) * PICTURE_GAUSSIAN_BLUR.sigmaRatio * PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier
              + PATH_MASK_AA_MARGIN_PX;
            rect = rectExpand(rect, { top: pad, right: pad, bottom: pad, left: pad });
            if (node.outset) rect = rectUnion([rect, rectExpand(ref, node.outset)]);
          }
        }
      } else if (node.kind === "box") {
        if (node.opacity !== undefined && node.opacity <= 0) rect = rectEmpty();
        else {
          rect = rectUnion(node.children.map(cid => nodeSupport(cid, f)));
          if (node.clip) rect = rectIntersect(rect, node.reference);
          if (node.matrix) rect = projectPicture(rect, node.matrix);
          else if (node.scale !== undefined || node.offset !== undefined) {
            const s = node.scale ?? 1;
            const [ox, oy] = node.offset ?? [0, 0];
            rect = mapAxisAlignedRect(rect, mat4TranslateScale(ox, oy, s, s));
          }
        }
      } else if (node.kind === "spatial") {
        const ev = (evalDynamic(nodeId, node, f) as PictureSpatialEvaluation | null) ?? {};
        if (ev.opacity !== undefined && ev.opacity <= 0) rect = rectEmpty();
        else {
          rect = nodeSupport(node.input, f);
          if (ev.includeReference) rect = rectUnion([rect, node.reference]);
          if (ev.outset) rect = rectExpand(rect, ev.outset);
          const clipRect = computeSpatialClip(node.reference, ev.clip, ev.clipInset);
          if (clipRect) rect = rectIntersect(rect, clipRect);
          if (ev.transform) rect = projectPicture(rect, ev.transform);
        }
      } else if (node.kind === "shader") {
        const ev = evalDynamic(nodeId, node, f) as ShaderDynamicResult | null;
        const sp = ev?.spatial ?? {};
        const inputIds = Object.values(node.inputs);
        rect = inputIds.length === 0 ? node.reference : rectUnion(inputIds.map(cid => nodeSupport(cid, f)));
        if (sp.includeReference) rect = rectUnion([rect, node.reference]);
        for (const pass of node.passes) if (pass.outset) rect = rectExpand(rect, pass.outset);
        if (sp.outset) rect = rectExpand(rect, sp.outset);
        const clipRect = computeSpatialClip(node.reference, sp.clip, sp.clipInset);
        if (clipRect) rect = rectIntersect(rect, clipRect);
        if (sp.transform) rect = projectPicture(rect, sp.transform);
      } else if (node.kind === "space-3d") {
        rect = node.reference;
      } else {
        rect = rectEmpty();
      }
      supportCache.set(cacheKey, rect);
      return rect;
    }

    function quantizeRegion(rect: PictureRect, density: number): { readonly region: PictureRect; readonly width: number; readonly height: number } {
      const d = Math.max(1e-3, density);
      const x = Math.floor(rect.x * d) / d;
      const y = Math.floor(rect.y * d) / d;
      let w = Math.max(1, Math.ceil((rect.x + rect.width - x) * d));
      let h = Math.max(1, Math.ceil((rect.y + rect.height - y) * d));
      if (w > gpu.maxTexSize || h > gpu.maxTexSize) {
        const k = Math.min(gpu.maxTexSize / w, gpu.maxTexSize / h);
        w = Math.max(1, Math.floor(w * k));
        h = Math.max(1, Math.floor(h * k));
      }
      return { region: { x, y, width: w / d, height: h / d }, width: w, height: h };
    }

    function evalMatteControl(node: AlphaMixNode, pf: number): { readonly feather: number; readonly opacity: number } {
      const feather = Math.max(0, node.featherParam
        ? evalAnimatedParamOn<number>(host.timeEval, node, node.featherParam, pf, node.feather ?? 0)
        : (node.feather ?? 0));
      const rawOpacity = node.opacityParam
        ? evalAnimatedParamOn<number>(host.timeEval, node, node.opacityParam, pf, node.opacity ?? 1) * (node.opacityScale ?? 1)
        : (node.opacity ?? 1);
      return { feather, opacity: Math.max(0, Math.min(1, rawOpacity)) };
    }

    const DIRECT_SURFACE_PRODUCER_KINDS = new Set<string>([
      "blur",
      "border",
      "shadow",
      "rgb-transfer",
      "color-space-convert",
      "dissolve",
      "alpha-mix",
      "path-mask",
      "shader",
      "space-3d",
      "temporal",
      "video",
      "image",
      "canvas-leaf",
    ]);

    function rectsApproxEqual(a: PictureRect, b: PictureRect, eps = 1e-3): boolean {
      return Math.abs(a.x - b.x) <= eps
        && Math.abs(a.y - b.y) <= eps
        && Math.abs(a.width - b.width) <= eps
        && Math.abs(a.height - b.height) <= eps;
    }

    async function acquireInputSurfaceOrHandoff(
      childId: string,
      q: { readonly region: PictureRect; readonly width: number; readonly height: number },
      requiredFmt: OffscreenSurfaceFormat,
      density: number,
      f: number,
    ): Promise<CompositorSurface> {
      const childNode = compNodes[childId];
      if (childNode !== undefined && DIRECT_SURFACE_PRODUCER_KINDS.has(childNode.kind)) {
        const childSup = nodeSupport(childId, f);
        const childTarget = rectIntersect(childSup, q.region);
        if (rectsApproxEqual(childTarget, q.region)) {
          const direct = await evalToSurface(childId, density, q.region, f);
          if (!direct) {
            const empty = gpu.acquireSurface(q.width, q.height, q.region, requiredFmt);
            gpu.clearTarget(surfTarget(empty), [0, 0, 0, 0]);
            return empty;
          }
          const directFmt = direct.format ?? OFFSCREEN_FORMAT;
          const fmtOk = requiredFmt === OFFSCREEN_FORMAT || directFmt === FLOAT16_FORMAT;
          if (
            !direct.externalSource
            && !direct.uvRot
            && direct.view != null
            && fmtOk
            && direct.width === q.width
            && direct.height === q.height
            && rectsApproxEqual(direct.region, q.region)
          ) {
            gpu.stats.directSurfaceHandoffs += 1;
            return direct;
          }
          // Already evaluated `direct` — blit it once into the requested surface instead of re-evaluating `childId`.
          const inp = gpu.acquireSurface(q.width, q.height, q.region, requiredFmt);
          try {
            const inpTarget = surfTarget(inp);
            gpu.clearTarget(inpTarget, [0, 0, 0, 0]);
            gpu.drawQuad(
              inpTarget, q.region, q.width, q.height,
              direct.externalSource ? null : surfView(direct),
              direct.region, mat4Identity(), 1, null, 0,
              "over", null, direct.uvRot || 0, direct.externalSource || null,
            );
            return inp;
          } catch (err) {
            gpu.releaseSurface(inp);
            throw err;
          } finally {
            gpu.releaseSurface(direct);
          }
        }
      }
      const inp = gpu.acquireSurface(q.width, q.height, q.region, requiredFmt);
      try {
        const inpTarget = surfTarget(inp);
        gpu.clearTarget(inpTarget, [0, 0, 0, 0]);
        await renderIntoTarget(childId, inpTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
        return inp;
      } catch (err) {
        gpu.releaseSurface(inp);
        throw err;
      }
    }

    function prepareMatteSurface(
      rawMatteSurf: CompositorSurface,
      mode: "alpha" | "luma" | undefined,
      feather: number,
      opacity: number,
      q: { readonly region: PictureRect; readonly width: number; readonly height: number },
      density: number,
    ): { readonly surf: CompositorSurface; readonly owned: boolean; readonly effectiveMode: number; readonly effectiveOpacity: number } {
      if (feather <= PICTURE_GAUSSIAN_BLUR.zeroEpsilon) {
        return { surf: rawMatteSurf, owned: false, effectiveMode: mode === "luma" ? 1 : 0, effectiveOpacity: opacity };
      }
      const blurScale = feather > PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx
        ? 0.25
        : feather > PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx ? 0.5 : 1;
      const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.width * blurScale)));
      const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.height * blurScale)));
      const blurX = gpu.acquireSurface(bw, bh, q.region, rawMatteSurf.format);
      const blurY = gpu.acquireSurface(bw, bh, q.region, rawMatteSurf.format);
      try {
        gpu.runGaussianBlurPass(blurX, rawMatteSurf.view!, 1, 0, q.region.width, q.region.height, feather, density * blurScale, 1, mode === "luma" ? 2 : 1);
        gpu.runGaussianBlurPass(blurY, blurX.view!, 0, 1, q.region.width, q.region.height, feather, density * blurScale, opacity, 1);
        return { surf: blurY, owned: true, effectiveMode: 0, effectiveOpacity: 1 };
      } finally {
        gpu.releaseSurface(blurX);
      }
    }

    async function evalToSurface(
      nodeId: string,
      density: number,
      requestedRegion: PictureRect | null,
      f = frame,
      bypassShared = false,
      mipmapped = false,
    ): Promise<CompositorSurface | null> {
      signal?.throwIfAborted();
      const node = compNodes[nodeId];
      const df = activeDiscreteFrame(f);
      if (!node || !isNodeActive(nodeId, df)) return null;
      const sup = nodeSupport(nodeId, f);
      if (sup.width <= 0 || sup.height <= 0) return null;
      const target = requestedRegion ? rectIntersect(sup, requestedRegion) : sup;
      if (target.width <= 0 || target.height <= 0) return null;
      if (
        shutterHostFrame !== null && subframeInvariantCache !== null && isRuntimeSubframeInvariant(nodeId)
        && !(node.kind === "box" && node.blendMode && node.blendMode !== "normal")
      ) {
        return await acquireSubframeInvariantSurface(nodeId, density, mipmapped);
      }
      if (!bypassShared && sharedNodeSet !== null && sharedNodeSet.has(nodeId) && (dagUseCountsFor(df).get(nodeId) || 0) > 1) {
        const entry = await acquireSharedSurface(nodeId, density, f);
        if (!entry) return null;
        let consumed = false;
        return {
          ...entry.surf,
          pooled: false,
          __consumeDag() {
            if (consumed) return;
            consumed = true;
            consumeDagEntry(entry);
          },
        };
      }

      async function resolveCanvasInputSource(
        ownerNodeId: string,
        childId: string,
        inputKey: string,
        inputDensity: number,
        sampleFrame: number,
      ): Promise<CanvasImageSource | null> {
        let curId = childId;
        let curNode = compNodes[curId];
        while (
          curNode && curNode.kind === "box" && curNode.children.length === 1
          && curNode.opacity === undefined && (curNode.blendMode === undefined || curNode.blendMode === "normal")
          && !curNode.clip && !curNode.matrix && curNode.scale === undefined && curNode.offset === undefined
        ) {
          curId = curNode.children[0]!;
          curNode = compNodes[curId];
        }
        if (!curNode || !isNodeActive(curId, activeDiscreteFrame(sampleFrame))) return null;
        if (!nodeIsLinear(curId)) {
          if (curNode.kind === "image" && !curNode.picture) {
            const img = host.getImageBitmap(curId, curNode);
            return img && img.bitmap.width > 0 ? img.bitmap : null;
          }
          if (curNode.kind === "video") {
            const videoEntry = videosById.get(curNode.sourceId);
            const src = videoEntry?.currentFrameSource ?? null;
            if (!src || !videoEntry) return null;
            const activeInterp = videoEntry.activeInterpretation ?? videoEntry.interpretation;
            const packed = videoEntry.activePackedAlpha ?? videoEntry.packedAlpha;
            if (
              !isDetachedGpuVideoFrame(src)
              && !videoEntry.frameSources && !videoEntry.currentSecondarySource
              && packed === undefined
              && media.videoNormalizationPlan(videoEntry, src) === null
              && activeInterp?.picture?.alphaMode !== "premultiplied"
            ) {
              return src as CanvasImageSource;
            }
          }
        }
        const surf = await evalToSurface(childId, inputDensity, null, sampleFrame);
        if (!surf) return null;
        try {
          return await media.surfaceToInputCanvas(ownerNodeId, inputKey, surf, signal, nodeIsLinear(childId));
        } finally {
          gpu.releaseSurface(surf);
        }
      }

      if (node.kind === "image") return media.getImageSurface(nodeId, node, nodeIsLinear(nodeId));
      if (node.kind === "video") return media.getVideoSurface(nodeId, node, df, surfaceFormatFor(nodeId), nodeIsLinear(nodeId));
      if (node.kind === "canvas-leaf") {
        const leaf = rendersById.get(nodeId);
        const tm = leaf?.temporal ?? node.temporal;
        const isSeq = tm?.mode === "sequential";
        let res: CompositorSurface | null;
        if (isSeq && sequentialFrameResults.has(nodeId)) {
          res = sequentialFrameResults.get(nodeId) ?? null;
        } else {
          const effFrame = isSeq && shutterHostSampleFrame !== null ? shutterHostSampleFrame : f;
          let resolvedInputs: Map<string, CanvasImageSource> | null = null;
          if (node.inputs && Object.keys(node.inputs).length > 0) {
            resolvedInputs = new Map();
            for (const [name, childId] of Object.entries(node.inputs)) {
              const src = await resolveCanvasInputSource(nodeId, childId, nodeId + ":" + name, density, effFrame);
              if (src !== null) resolvedInputs.set(name, src);
            }
          }
          res = leaves.renderCanvasLeaf(nodeId, node, effFrame, density, signal, resolvedInputs, pFrameAt, shutterHostSampleFrame ?? frame);
          if (isSeq) sequentialFrameResults.set(nodeId, res);
        }
        if (res && nodeIsLinear(nodeId)) {
          const lin = gpu.runColorSpaceConvertPass(res, "srgb-to-linear", FLOAT16_FORMAT);
          if (res.pooled && !isSeq) gpu.releaseSurface(res);
          return lin;
        }
        return res;
      }
      if (node.kind === "temporal") {
        const isShutter = node.semantics === "shutter";
        if (isShutter && shutterHostFrame !== null) {
          return await evalToSurface(node.input, density, requestedRegion, f);
        }
        const schedule = temporalSampleSchedule(node, f, pFrameAt(f), policy);
        if (schedule.length <= 1) {
          return await evalToSurface(node.input, density, requestedRegion, schedule[0]!.sampleFrame);
        }
        if (isShutter && node.mode !== "max") {
          const hostDf = nearestDiscrete(f);
          if (tryCheckSpace3dShutterStationary(node.input, schedule, hostDf, f, density)) {
            gpu.stats.temporalShutterBypassed += 1;
            return await evalToSurface(node.input, density, requestedRegion, f);
          }
          const analyzed = tryAnalyzeShutterTransformChain(node.input, hostDf);
          if (analyzed) {
            const prevHost = shutterHostFrame;
            const prevSample = shutterHostSampleFrame;
            shutterHostFrame = hostDf;
            shutterHostSampleFrame = f;
            const evaluated: { readonly mat: Mat4; readonly op: number; readonly weight: number }[] = [];
            let chainOk = true;
            try {
              for (let i = 0; i < schedule.length; i++) {
                const ev = evalShutterTransformSample(analyzed.chain, schedule[i]!.sampleFrame);
                if (!ev) { chainOk = false; break; }
                evaluated.push({ mat: ev.mat, op: ev.op, weight: schedule[i]!.weight });
              }
            } finally {
              shutterHostFrame = prevHost;
              shutterHostSampleFrame = prevSample;
            }
            if (chainOk) {
              const baseSup = nodeSupport(analyzed.baseId, f);
              if (baseSup.width <= 0 || baseSup.height <= 0) return null;
              if (shutterChainIsStationary(baseSup, evaluated)) {
                gpu.stats.temporalShutterBypassed += 1;
                return await evalToSurface(node.input, density, requestedRegion, f);
              }
              let maxMag = 1;
              for (let i = 0; i < evaluated.length; i++) {
                if (evaluated[i]!.op <= 1e-5) continue;
                const mag = pictureMagnification(baseSup, evaluated[i]!.mat);
                if (mag > maxMag) maxMag = mag;
              }
              const baseDensity = Math.min(density * Math.min(MAX_RENDER_DENSITY, maxMag), gpu.maxTexSize / Math.max(1, Math.max(baseSup.width, baseSup.height)));
              const baseSurf = await evalToSurface(analyzed.baseId, Math.max(1e-3, baseDensity), null, f, true);
              if (!baseSurf) return null;
              let ownedBase = baseSurf;
              if (baseSurf.externalSource) {
                ownedBase = media.materializeExternalSurface(baseSurf);
                gpu.releaseSurface(baseSurf);
              }
              const q = quantizeRegion(target, density);
              const acc = gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(nodeId));
              const accTarget = surfTarget(acc);
              try {
                gpu.clearTarget(accTarget, [0, 0, 0, 0]);
                for (let i = 0; i < evaluated.length; i++) {
                  const s = evaluated[i]!;
                  if (s.op <= 1e-5 || s.weight <= 0) continue;
                  gpu.drawQuad(accTarget, q.region, q.width, q.height, surfView(ownedBase), ownedBase.region, s.mat, s.op * s.weight, null, 0, "add");
                }
                gpu.stats.temporalShutterFastDraws += 1;
                return acc;
              } catch (err) {
                gpu.releaseSurface(acc);
                throw err;
              } finally {
                gpu.releaseSurface(ownedBase);
              }
            }
          }
        }
        const q = quantizeRegion(target, density);
        const directInput = isDirectSurfaceTemporalInput(node.input);
        const inputNode = compNodes[node.input];
        const subtreeSig = comp.subtreeSignatures?.[node.input];
        const hasSequentialDescendant = (rootId: string): boolean => {
          const visited = new Set<string>();
          const stack = [rootId];
          while (stack.length > 0) {
            const cur = stack.pop()!;
            if (visited.has(cur)) continue;
            visited.add(cur);
            const n = compNodes[cur];
            if (!n) continue;
            if (n.kind === "canvas-leaf") {
              const leaf = rendersById.get(cur);
              const tm = leaf?.temporal ?? n.temporal;
              if (tm?.mode === "sequential") return true;
            }
            for (const cid of compositorChildIds(n)) stack.push(cid);
          }
          return false;
        };
        const collectDescendantVideos = (rootId: string): readonly string[] => {
          const visited = new Set<string>();
          const found: string[] = [];
          const stack = [rootId];
          while (stack.length > 0) {
            const cur = stack.pop()!;
            if (visited.has(cur)) continue;
            visited.add(cur);
            const n = compNodes[cur];
            if (!n) continue;
            if (n.kind === "video") found.push(n.sourceId);
            for (const cid of compositorChildIds(n)) stack.push(cid);
          }
          return found;
        };
        const echoCacheEnabled = !isShutter
          && subtreeSig !== undefined
          && inputNode !== undefined
          && inputNode.kind !== "image"
          && !(policy?.nodeOverrides?.length)
          && !hasSequentialDescendant(node.input);
        const echoDescendantVideoIds = echoCacheEnabled ? collectDescendantVideos(node.input) : [];
        const echoMbCap = policy && typeof policy.motionBlurSamplesCap === "number"
          ? Math.floor(policy.motionBlurSamplesCap)
          : 0;
        const echoFontKey = echoCacheEnabled ? (host.getFontCatalogKey?.() ?? "") : "";
        const echoInputFmt = surfaceFormatFor(node.input);
        const echoInputLinear = nodeIsLinear(node.input) ? 1 : 0;
        const echoDensityKey = Math.round(density * 10000);

        const echoInputIsVideo = inputNode?.kind === "video";
        const buildEchoSampleKey = (sampleFrame: number, clipRegion: PictureRect | null): string => {
          const sampleKey = echoInputIsVideo
            ? String(activeDiscreteFrame(sampleFrame))
            : Number.isInteger(sampleFrame) ? String(sampleFrame) : String(Math.round(sampleFrame * 10000));
          const clipKey = echoInputIsVideo || !clipRegion
            ? "*"
            : `${clipRegion.x.toFixed(3)},${clipRegion.y.toFixed(3)},${clipRegion.width.toFixed(3)},${clipRegion.height.toFixed(3)}`;
          let vidKey = "";
          if (echoDescendantVideoIds.length > 0) {
            const df = activeDiscreteFrame(sampleFrame);
            const parts: string[] = [];
            for (let i = 0; i < echoDescendantVideoIds.length; i++) {
              const sid = echoDescendantVideoIds[i]!;
              const ve = videosById.get(sid);
              if (!ve) { parts.push(sid + ":none"); continue; }
              const slot = ve.frameSources?.get(df);
              const src = slot?.source ?? ve.currentFrameSource;
              let dims = "";
              if (src) {
                const s = src as {
                  readonly timestamp?: number;
                  readonly codedWidth?: number; readonly codedHeight?: number;
                  readonly width?: number; readonly height?: number;
                };
                dims = `${s.codedWidth ?? s.width ?? 0}x${s.codedHeight ?? s.height ?? 0}@${s.timestamp ?? -1}`;
              }
              const interp = slot?.interpretation ?? ve.activeInterpretation;
              const interpKey = interp ? JSON.stringify(interp) : "";
              parts.push(`${sid}:${slot?.origin ?? ve.currentFrameOrigin}:${interpKey}:${slot?.packedAlpha ?? ve.activePackedAlpha ?? ""}:${dims}`);
            }
            vidKey = parts.join(",");
          }
          const dKey = echoInputIsVideo ? 0 : echoDensityKey;
          return `${subtreeSig}|${sampleKey}|${clipKey}|${dKey}|${echoInputFmt}|${echoInputLinear}|${echoMbCap}|${echoFontKey}|${vidKey}`;
        };

        const acc = gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(nodeId));
        const sampleSurf = (directInput || echoCacheEnabled) ? null : gpu.acquireSurface(q.width, q.height, q.region, echoInputFmt);
        const accTarget = surfTarget(acc);
        const sampleTarget = sampleSurf ? surfTarget(sampleSurf) : null;
        const blend = node.mode === "max" ? "max" : "add";
        const prevHost = shutterHostFrame;
        const prevSample = shutterHostSampleFrame;
        const prevInvCache = subframeInvariantCache;
        const localInvCache = isShutter ? new Map<string, { readonly surf: CompositorSurface } | null>() : null;
        if (isShutter) {
          shutterHostFrame = nearestDiscrete(f);
          shutterHostSampleFrame = f;
          subframeInvariantCache = localInvCache;
        } else {
          shutterHostFrame = null;
          shutterHostSampleFrame = null;
          subframeInvariantCache = null;
        }
        try {
          gpu.clearTarget(accTarget, [0, 0, 0, 0]);
          for (const { sampleFrame, weight } of schedule) {
            signal?.throwIfAborted();
            if (weight <= 0) continue;
            const sampleOpacity = node.mode === "max" ? 1 : weight;
            if (echoCacheEnabled) {
              echoTouchedThisFrame = true;
              const sampleSup = nodeSupport(node.input, sampleFrame);
              if (sampleSup.width <= 0 || sampleSup.height <= 0) continue;
              const sampleClipRegion = rectContains(q.region, sampleSup) ? null : q.region;
              const cacheKey = buildEchoSampleKey(sampleFrame, sampleClipRegion);
              const hit = echoCache.get(cacheKey);
              if (hit !== undefined) {
                echoCache.delete(cacheKey);
                echoCache.set(cacheKey, hit);
                gpu.stats.temporalInvariantHits += 1;
                gpu.drawQuad(
                  accTarget, q.region, q.width, q.height,
                  surfView(hit.surf), hit.surf.region, mat4Identity(), sampleOpacity, null, 0, blend,
                );
                continue;
              }
              const provBefore = gpu.currentFrameProvisional;
              if (directInput) {
                const s = await evalToSurface(node.input, density, sampleClipRegion, sampleFrame);
                if (s) {
                  let cached = false;
                  try {
                    gpu.drawQuad(
                      accTarget, q.region, q.width, q.height,
                      s.externalSource ? null : surfView(s),
                      s.region, mat4Identity(), sampleOpacity, null, 0, blend,
                      null, s.uvRot || 0, s.externalSource || null,
                    );
                    if (
                      s.pooled && !s.externalSource && !s.uvRot && s.tex && s.view
                      && !provBefore && !gpu.currentFrameProvisional
                    ) {
                      const stored = putEchoCache(cacheKey, s);
                      cached = !stored.pooled;
                    }
                  } finally {
                    if (!cached) gpu.releaseSurface(s);
                  }
                }
              } else {
                const effRegion = sampleClipRegion ? rectIntersect(sampleSup, sampleClipRegion) : sampleSup;
                if (effRegion.width <= 0 || effRegion.height <= 0) continue;
                const sq = quantizeRegion(effRegion, density);
                const s = gpu.acquireSurface(sq.width, sq.height, sq.region, echoInputFmt);
                let cached = false;
                try {
                  const st = surfTarget(s);
                  gpu.clearTarget(st, [0, 0, 0, 0]);
                  await renderIntoTarget(node.input, st, sq.region, sq.width, sq.height, mat4Identity(), 1, null, 0, density, sampleFrame);
                  gpu.drawQuad(accTarget, q.region, q.width, q.height, s.view!, sq.region, mat4Identity(), sampleOpacity, null, 0, blend);
                  if (s.tex && s.view && !provBefore && !gpu.currentFrameProvisional) {
                    const stored = putEchoCache(cacheKey, s);
                    cached = !stored.pooled;
                  }
                } finally {
                  if (!cached) gpu.releaseSurface(s);
                }
              }
              continue;
            }
            if (directInput) {
              const s = await evalToSurface(node.input, density, q.region, sampleFrame);
              if (s) {
                try {
                  gpu.drawQuad(
                    accTarget, q.region, q.width, q.height,
                    s.externalSource ? null : surfView(s),
                    s.region, mat4Identity(), sampleOpacity, null, 0, blend,
                    null, s.uvRot || 0, s.externalSource || null,
                  );
                } finally {
                  gpu.releaseSurface(s);
                }
              }
            } else {
              gpu.clearTarget(sampleTarget!, [0, 0, 0, 0]);
              await renderIntoTarget(node.input, sampleTarget!, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, sampleFrame);
              gpu.drawQuad(accTarget, q.region, q.width, q.height, sampleSurf!.view!, q.region, mat4Identity(), sampleOpacity, null, 0, blend);
            }
          }
          return acc;
        } catch (err) {
          gpu.releaseSurface(acc);
          throw err;
        } finally {
          shutterHostFrame = prevHost;
          shutterHostSampleFrame = prevSample;
          subframeInvariantCache = prevInvCache;
          releaseSubframeInvariantCache(localInvCache);
          if (sampleSurf) gpu.releaseSurface(sampleSurf);
        }
      }
      if (node.kind === "color-space-convert") {
        const innerId = node.input;
        const innerNode = compNodes[innerId];
        const innerNotShared = sharedNodeSet === null || !sharedNodeSet.has(innerId);
        // C4-B Fusion 1: fuse `color-space-convert(rgb-transfer(x))` directly into rgb-transfer's outLinear flag
        // when the inner rgb-transfer is unshared and has no spatial detail blur kernel.
        if (innerNode?.kind === "rgb-transfer" && innerNotShared && isNodeActive(innerId, df)) {
          const evalOverride = (innerNode.evaluate !== undefined || innerNode.builtinEvaluator !== undefined)
            ? ((evalDynamic(innerId, innerNode, f) as RgbTransferOverride | null) ?? null)
            : null;
          const override = innerNode.transferOverride
            ? (evalOverride ? { ...evalOverride, ...innerNode.transferOverride } : innerNode.transferOverride)
            : evalOverride;
          const baseTransfer = host.getRgbTransfers()[innerNode.transfer];
          const detail = override && Object.prototype.hasOwnProperty.call(override, "detail") ? (override.detail ?? undefined) : baseTransfer?.detail;
          const lutAmount = override && override.lutAmount !== undefined ? Math.max(0, Math.min(1, override.lutAmount)) : (baseTransfer?.lut?.amount ?? 0);
          if (
            (detail?.sharpen ?? 0) === 0
            && (detail?.clarity ?? 0) === 0
            && (detail?.vignette ?? 0) === 0
            && (detail?.grain ?? 0) === 0
            && lutAmount === 0
          ) {
            const q = quantizeRegion(target, density);
            const inp = gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(innerNode.input));
            try {
              const inpTarget = surfTarget(inp);
              gpu.clearTarget(inpTarget, [0, 0, 0, 0]);
              await renderIntoTarget(innerNode.input, inpTarget, inp.region, inp.width, inp.height, mat4Identity(), 1, null, 0, density, f);
              gpu.stats.fusedColorTransferPasses += 1;
              return passes.runRgbTransfer(
                inp,
                innerNode.transfer,
                df,
                innerNode.reference,
                override,
                surfaceFormatFor(nodeId),
                node.direction === "srgb-to-linear",
                nodeIsLinear(innerNode.input),
              );
            } catch (err) {
              gpu.releaseSurface(inp);
              throw err;
            }
          }
        }
        // Zero-copy direct convert when input is an unshared rasterizing surface producer (skips extra copy surface).
        if (
          innerNode && innerNotShared
          && (innerNode.kind === "blur" || innerNode.kind === "dissolve" || innerNode.kind === "alpha-mix"
            || innerNode.kind === "shader" || innerNode.kind === "space-3d" || innerNode.kind === "temporal")
        ) {
          const directSurf = await evalToSurface(innerId, density, target, f);
          if (!directSurf) return null;
          if (!directSurf.externalSource) {
            try {
              return gpu.runColorSpaceConvertPass(directSurf, node.direction, surfaceFormatFor(nodeId));
            } finally {
              gpu.releaseSurface(directSurf);
            }
          }
          gpu.releaseSurface(directSurf);
        }
        const q = quantizeRegion(target, density);
        const inpFmt = surfaceFormatFor(node.input);
        const inp = gpu.acquireSurface(q.width, q.height, q.region, inpFmt);
        try {
          const inpTarget = surfTarget(inp);
          gpu.clearTarget(inpTarget, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, inpTarget, inp.region, inp.width, inp.height, mat4Identity(), 1, null, 0, density, f);
          return gpu.runColorSpaceConvertPass(inp, node.direction, surfaceFormatFor(nodeId));
        } finally {
          gpu.releaseSurface(inp);
        }
      }
      if (node.kind === "rgb-transfer") {
        const evalOverride = (node.evaluate !== undefined || node.builtinEvaluator !== undefined)
          ? ((evalDynamic(nodeId, node, f) as RgbTransferOverride | null) ?? null)
          : null;
        const override = node.transferOverride
          ? (evalOverride ? { ...evalOverride, ...node.transferOverride } : node.transferOverride)
          : evalOverride;
        const baseTransfer = host.getRgbTransfers()[node.transfer];
        const detail = override && Object.prototype.hasOwnProperty.call(override, "detail") ? (override.detail ?? undefined) : baseTransfer?.detail;
        const hasDetailKernel = Boolean((detail?.sharpen ?? 0) !== 0 || (detail?.clarity ?? 0) !== 0);
        const workRegion = requestedRegion && hasDetailKernel
          ? rectIntersect(sup, rectExpandUniform(target, Math.ceil(Math.min(node.reference.width, node.reference.height) / 40) + 4))
          : target;
        const q = quantizeRegion(workRegion, density);
        // C4-B Fusion 2: fuse `rgb-transfer(color-space-convert(x))` directly into rgb-transfer's inLinear flag.
        const innerId = node.input;
        const innerNode = compNodes[innerId];
        const fuseInnerCsc = innerNode?.kind === "color-space-convert"
          && (sharedNodeSet === null || !sharedNodeSet.has(innerId))
          && isNodeActive(innerId, df);
        const sourceId = fuseInnerCsc ? innerNode.input : node.input;
        const sourceNode = compNodes[sourceId];
        const sourceNotShared = sharedNodeSet === null || !sharedNodeSet.has(sourceId);
        // C5-C: Zero-copy direct-surface handoff into rgb-transfer when source is an unshared rasterizing surface producer
        // with matching region & bounded resolution (skips intermediate copy surface allocation & drawQuad copy pass).
        if (
          !hasDetailKernel
          && sourceNode !== undefined
          && sourceNotShared
          && (sourceNode.kind === "blur" || sourceNode.kind === "rgb-transfer" || sourceNode.kind === "dissolve"
            || sourceNode.kind === "alpha-mix" || sourceNode.kind === "shader" || sourceNode.kind === "space-3d"
            || sourceNode.kind === "temporal" || sourceNode.kind === "video")
        ) {
          const directSurf = await evalToSurface(sourceId, density, target, f);
          if (!directSurf) return null;
          if (
            !directSurf.externalSource
            && !directSurf.uvRot
            && directSurf.view != null
            && directSurf.width <= q.width + 64
            && directSurf.height <= q.height + 64
            && ((detail?.grain ?? 0) === 0 || (directSurf.width >= q.width - 2 && directSurf.height >= q.height - 2))
            && rectContains(directSurf.region, q.region)
          ) {
            if (fuseInnerCsc) gpu.stats.fusedColorTransferPasses += 1;
            gpu.stats.directSurfaceHandoffs += 1;
            try {
              return passes.runRgbTransfer(
                directSurf,
                node.transfer,
                df,
                node.reference,
                override,
                surfaceFormatFor(nodeId),
                nodeIsLinear(nodeId),
                fuseInnerCsc ? nodeIsLinear(sourceId) : nodeIsLinear(nodeId),
              );
            } catch (err) {
              gpu.releaseSurface(directSurf);
              throw err;
            }
          }
          gpu.releaseSurface(directSurf);
        }
        const inp = gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(sourceId));
        try {
          const inpTarget = surfTarget(inp);
          gpu.clearTarget(inpTarget, [0, 0, 0, 0]);
          await renderIntoTarget(sourceId, inpTarget, inp.region, inp.width, inp.height, mat4Identity(), 1, null, 0, density, f);
          if (fuseInnerCsc) gpu.stats.fusedColorTransferPasses += 1;
          return passes.runRgbTransfer(
            inp,
            node.transfer,
            df,
            node.reference,
            override,
            surfaceFormatFor(nodeId),
            nodeIsLinear(nodeId),
            fuseInnerCsc ? nodeIsLinear(sourceId) : nodeIsLinear(nodeId),
          );
        } catch (err) {
          gpu.releaseSurface(inp);
          throw err;
        }
      }
      if (node.kind === "blur") {
        const pf = pFrameAt(f);
        const radius = Math.max(0, node.radiusParam ? evalAnimatedParamOn<number>(host.timeEval, node, node.radiusParam, pf, node.radius) : node.radius);
        if (radius <= PICTURE_GAUSSIAN_BLUR.zeroEpsilon) {
          return await evalToSurface(node.input, density, target, f);
        }
        const blurMargin = gaussianSupportMargin(radius);
        const workRegion = requestedRegion && blurMargin > 0
          ? rectIntersect(sup, rectExpandUniform(target, blurMargin))
          : target;
        const q = quantizeRegion(workRegion, density);
        const fmt = surfaceFormatFor(nodeId);
        const inpFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inp = await acquireInputSurfaceOrHandoff(node.input, q, inpFmt, density, f);
        try {
          const blurScale = radius > PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx
            ? 0.25
            : radius > PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx ? 0.5 : 1;
          const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.width * blurScale)));
          const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.height * blurScale)));
          const blurX = gpu.acquireSurface(bw, bh, q.region, fmt);
          const out = gpu.acquireSurface(bw, bh, q.region, fmt);
          try {
            gpu.flushPendingClear(inp.view);
            gpu.runGaussianBlurPass(blurX, inp.view!, 1, 0, q.region.width, q.region.height, radius, density * blurScale, 1, 0);
            gpu.runGaussianBlurPass(out, blurX.view!, 0, 1, q.region.width, q.region.height, radius, density * blurScale, 1, 0);
            return out;
          } catch (err) {
            gpu.releaseSurface(out);
            throw err;
          } finally {
            gpu.releaseSurface(blurX);
          }
        } finally {
          gpu.releaseSurface(inp);
        }
      }
      if (node.kind === "border") {
        const pf = pFrameAt(f);
        const width = Math.max(0, node.widthParam ? evalAnimatedParamOn<number>(host.timeEval, node, node.widthParam, pf, node.width) : node.width);
        if (width <= 1e-6) {
          return await evalToSurface(node.input, density, target, f);
        }
        const color = node.colorParam ? parseColorRgb(evalAnimatedParamOn(host.timeEval, node, node.colorParam, pf, null), node.color) : node.color;
        const q = quantizeRegion(target, density);
        const fmt = surfaceFormatFor(nodeId);
        const inpFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inp = await acquireInputSurfaceOrHandoff(node.input, q, inpFmt, density, f);
        const out = gpu.acquireSurface(q.width, q.height, q.region, fmt);
        try {
          const bRef = node.fitToInput ? nodeSupport(node.input, f) : node.reference;
          const bColor = nodeIsLinear(nodeId) ? srgbToLinearRgb(color) : color;
          gpu.borderU[0] = q.region.x; gpu.borderU[1] = q.region.y; gpu.borderU[2] = q.region.width; gpu.borderU[3] = q.region.height;
          gpu.borderU[4] = bRef.x; gpu.borderU[5] = bRef.y; gpu.borderU[6] = bRef.width; gpu.borderU[7] = bRef.height;
          gpu.borderU[8] = bColor[0]; gpu.borderU[9] = bColor[1]; gpu.borderU[10] = bColor[2]; gpu.borderU[11] = width;
          gpu.borderU[12] = q.width; gpu.borderU[13] = q.height; gpu.borderU[14] = 0; gpu.borderU[15] = 0;
          const uBinding = gpu.writeUniformFloats(gpu.borderU);
          const bg = gpu.device.createBindGroup({
            layout: gpu.bglU1Tex1Samp,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: gpu.linearSampler },
              { binding: 2, resource: inp.view! },
            ],
          });
          gpu.flushPendingClear(inp.view);
          const enc = gpu.ensureEncoder();
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
          pass.setViewport(0, 0, q.width, q.height, 0, 1);
          pass.setPipeline(gpu.getFullPipeline("border", fmt));
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          return out;
        } catch (err) {
          gpu.releaseSurface(out);
          throw err;
        } finally {
          gpu.releaseSurface(inp);
        }
      }
      if (node.kind === "shadow") {
        const pf = pFrameAt(f);
        const color = node.colorParam ? parseColorRgb(evalAnimatedParamOn(host.timeEval, node, node.colorParam, pf, null), node.color) : node.color;
        const rawOp = node.opacityParam
          ? evalAnimatedParamOn<number>(host.timeEval, node, node.opacityParam, pf, node.opacity) * (node.opacityScale ?? 1)
          : node.opacity;
        const shadowOpacity = Math.max(0, Math.min(1, rawOp));
        if (shadowOpacity <= 1e-6) {
          return await evalToSurface(node.input, density, target, f);
        }
        let ox = node.offset[0], oy = node.offset[1];
        if (node.offsetParam) {
          const v = evalAnimatedParamOn<readonly [number, number]>(host.timeEval, node, node.offsetParam, pf, node.offset);
          if (Array.isArray(v)) { ox = v[0]; oy = v[1]; }
        }
        if (node.offsetXParam) ox = evalAnimatedParamOn<number>(host.timeEval, node, node.offsetXParam, pf, ox);
        if (node.offsetYParam) oy = evalAnimatedParamOn<number>(host.timeEval, node, node.offsetYParam, pf, oy);
        const blur = Math.max(0, node.blurParam ? evalAnimatedParamOn<number>(host.timeEval, node, node.blurParam, pf, node.blur) : node.blur);
        const blurMargin = gaussianSupportMargin(blur);
        const inputSup = nodeSupport(node.input, f);
        const workBounds = rectUnion([sup, inputSup]);
        const casterRoi = rectExpandUniform(rectShift(target, -ox, -oy), blurMargin);
        const workRegion = requestedRegion
          ? rectIntersect(workBounds, rectUnion([target, casterRoi]))
          : workBounds;
        const q = quantizeRegion(workRegion, density);
        const blurScale = blur > PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx
          ? 0.25
          : blur > PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx ? 0.5 : 1;
        const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.width * blurScale)));
        const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.height * blurScale)));
        const fmt = surfaceFormatFor(nodeId);
        const inpFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inp = await acquireInputSurfaceOrHandoff(node.input, q, inpFmt, density, f);
        const blurX = gpu.acquireSurface(bw, bh, q.region);
        const blurY = gpu.acquireSurface(bw, bh, q.region);
        const out = gpu.acquireSurface(q.width, q.height, q.region, fmt);
        try {
          gpu.flushPendingClear(inp.view);
          gpu.runGaussianBlurPass(blurX, inp.view!, 1, 0, q.region.width, q.region.height, blur, density * blurScale, 1, 3);
          gpu.runGaussianBlurPass(blurY, blurX.view!, 0, 1, q.region.width, q.region.height, blur, density * blurScale, 1, 3);
          const sColor = nodeIsLinear(nodeId) ? srgbToLinearRgb(color) : color;
          gpu.shadowCompU[0] = q.region.x; gpu.shadowCompU[1] = q.region.y; gpu.shadowCompU[2] = q.region.width; gpu.shadowCompU[3] = q.region.height;
          gpu.shadowCompU[4] = sColor[0]; gpu.shadowCompU[5] = sColor[1]; gpu.shadowCompU[6] = sColor[2]; gpu.shadowCompU[7] = shadowOpacity;
          gpu.shadowCompU[8] = ox; gpu.shadowCompU[9] = oy; gpu.shadowCompU[10] = 0; gpu.shadowCompU[11] = 0;
          const uBinding = gpu.writeUniformFloats(gpu.shadowCompU);
          const bg = gpu.device.createBindGroup({
            layout: gpu.bglU1Tex2Samp,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: gpu.linearSampler },
              { binding: 2, resource: inp.view! },
              { binding: 3, resource: blurY.view! },
            ],
          });
          const enc = gpu.ensureEncoder();
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
          pass.setViewport(0, 0, q.width, q.height, 0, 1);
          pass.setPipeline(gpu.getFullPipeline("shadowComp", fmt));
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          return out;
        } catch (err) {
          gpu.releaseSurface(out);
          throw err;
        } finally {
          gpu.releaseSurface(inp);
          gpu.releaseSurface(blurX);
          gpu.releaseSurface(blurY);
        }
      }
      if (node.kind === "dissolve") {
        const pf = pFrameAt(f);
        let progress: number;
        if (node.progressParam) {
          const v = evalAnimatedParamOn<number>(host.timeEval, node, node.progressParam, pf, node.progress ?? 1);
          progress = Math.max(0, Math.min(1, typeof v === "number" && Number.isFinite(v) ? v : (node.progress ?? 1)));
        } else if (typeof node.progress === "number") {
          progress = Math.max(0, Math.min(1, node.progress));
        } else {
          const ctrlName = node.progressControl ?? "progress";
          const tSec = host.timeEval.readControlTimeSec(node.controls, ctrlName, pf);
          const rawP = Math.max(0, Math.min(1, tSec / Math.max(1e-6, node.durationSeconds ?? 1)));
          progress = evalDissolveEasing(rawP, node.easing ?? "linear");
        }
        if (progress <= 1e-6) {
          return await evalToSurface(node.outgoing, density, target, f);
        }
        if (progress >= 1 - 1e-6) {
          return await evalToSurface(node.incoming, density, target, f);
        }
        const q = quantizeRegion(target, density);
        const fmt = surfaceFormatFor(nodeId);
        const outFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.outgoing) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.incoming) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        let outSurf: CompositorSurface | null = null;
        let inSurf: CompositorSurface | null = null;
        let res: CompositorSurface | null = null;
        try {
          outSurf = await acquireInputSurfaceOrHandoff(node.outgoing, q, outFmt, density, f);
          inSurf = await acquireInputSurfaceOrHandoff(node.incoming, q, inFmt, density, f);
          res = gpu.acquireSurface(q.width, q.height, q.region, fmt);
          gpu.dissolveU[0] = progress; gpu.dissolveU[1] = 0; gpu.dissolveU[2] = 0; gpu.dissolveU[3] = 0;
          const uBinding = gpu.writeUniformFloats(gpu.dissolveU);
          const bg = gpu.device.createBindGroup({
            layout: gpu.bglU1Tex2Samp,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: gpu.linearSampler },
              { binding: 2, resource: outSurf.view! },
              { binding: 3, resource: inSurf.view! },
            ],
          });
          gpu.flushPendingClear(outSurf.view);
          gpu.flushPendingClear(inSurf.view);
          const enc = gpu.ensureEncoder();
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: res.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
          pass.setViewport(0, 0, q.width, q.height, 0, 1);
          pass.setPipeline(gpu.getFullPipeline("dissolve", fmt));
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          return res;
        } catch (err) {
          if (res) gpu.releaseSurface(res);
          throw err;
        } finally {
          if (outSurf) gpu.releaseSurface(outSurf);
          if (inSurf) gpu.releaseSurface(inSurf);
        }
      }
      if (node.kind === "alpha-mix") {
        const pf = pFrameAt(f);
        const { feather, opacity: matteOp } = evalMatteControl(node, pf);
        const hasContent = node.content !== undefined;
        if (matteOp <= 1e-6) {
          if (node.invert) return await evalToSurface(node.effect, density, target, f);
          return hasContent ? await evalToSurface(node.content!, density, target, f) : null;
        }
        const featherMargin = gaussianSupportMargin(feather);
        const workRegion = requestedRegion && featherMargin > 0
          ? rectIntersect(sup, rectExpandUniform(target, featherMargin))
          : target;
        const q = quantizeRegion(workRegion, density);
        const fmt = surfaceFormatFor(nodeId);
        const contentFmt: OffscreenSurfaceFormat = (hasContent && (surfaceFormatFor(node.content!) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT)) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const effectFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.effect) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const matteNode = compNodes[node.matte];
        // Path-masks and 8-bit mattes always supply [0, 1] scalar coverage weights;
        // preserve float16 precision when a linear-light matte source requires high dynamic range / dark-tone precision.
        const matteNeedsFloat16 = matteNode?.kind !== "path-mask"
          && surfaceFormatFor(node.matte) === FLOAT16_FORMAT;
        const matteFmt: OffscreenSurfaceFormat = matteNeedsFloat16 ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        let contentSurf: CompositorSurface | null = null;
        let effectSurf: CompositorSurface | null = null;
        let rawMatteSurf: CompositorSurface | null = null;
        let preparedMatte: ReturnType<typeof prepareMatteSurface> | null = null;
        try {
          if (hasContent) {
            contentSurf = await acquireInputSurfaceOrHandoff(node.content!, q, contentFmt, density, f);
          }
          effectSurf = await acquireInputSurfaceOrHandoff(node.effect, q, effectFmt, density, f);
          rawMatteSurf = await acquireInputSurfaceOrHandoff(node.matte, q, matteFmt, density, f);
          gpu.flushPendingClear(rawMatteSurf.view);
          preparedMatte = prepareMatteSurface(rawMatteSurf, node.mode, feather, matteOp, q, density);
          const out = gpu.acquireSurface(q.width, q.height, q.region, fmt);
          gpu.matteU[0] = preparedMatte.effectiveMode;
          gpu.matteU[1] = node.invert ? 1 : 0;
          gpu.matteU[2] = preparedMatte.effectiveOpacity;
          gpu.matteU[3] = hasContent ? 1 : 0;
          const uBinding = gpu.writeUniformFloats(gpu.matteU);
          const bg = gpu.device.createBindGroup({
            layout: gpu.bglU1Tex3Samp,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: gpu.linearSampler },
              { binding: 2, resource: contentSurf ? contentSurf.view! : gpu.empty2dView },
              { binding: 3, resource: effectSurf.view! },
              { binding: 4, resource: preparedMatte.surf.view! },
            ],
          });
          gpu.flushPendingClear(contentSurf?.view);
          gpu.flushPendingClear(effectSurf.view);
          gpu.flushPendingClear(preparedMatte.surf.view);
          const enc = gpu.ensureEncoder();
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
          pass.setViewport(0, 0, q.width, q.height, 0, 1);
          pass.setPipeline(gpu.getFullPipeline("alphaMix", fmt));
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          return out;
        } finally {
          if (preparedMatte && preparedMatte.owned) gpu.releaseSurface(preparedMatte.surf);
          if (contentSurf) gpu.releaseSurface(contentSurf);
          if (effectSurf) gpu.releaseSurface(effectSurf);
          if (rawMatteSurf) gpu.releaseSurface(rawMatteSurf);
        }
      }
      if (node.kind === "path-mask") {
        return leaves.rasterizePathMask(nodeId, node, quantizeRegion(target, density), density, pFrameAt(f));
      }
      if (node.kind === "shader") {
        const ev = evalDynamic(nodeId, node, f) as ShaderDynamicResult | null;
        const sp = ev?.spatial ?? {};
        const inputIds = Object.values(node.inputs);
        let baseRegion = inputIds.length === 0 ? node.reference : rectUnion(inputIds.map(cid => nodeSupport(cid, f)));
        if (sp.includeReference) baseRegion = rectUnion([baseRegion, node.reference]);
        if (baseRegion.width <= 0 || baseRegion.height <= 0) return null;
        let currentRegion = baseRegion;
        for (const pass of node.passes) if (pass.outset) currentRegion = rectExpand(currentRegion, pass.outset);
        if (sp.outset) currentRegion = rectExpand(currentRegion, sp.outset);
        const clipRect = computeSpatialClip(node.reference, sp.clip, sp.clipInset);
        if (clipRect) currentRegion = rectIntersect(currentRegion, clipRect);
        if (currentRegion.width <= 0 || currentRegion.height <= 0) return null;
        const pf = pFrameAt(f);
        const tSec = timeSecAt(f);
        const sourceTimeSec = node.sourceTime !== undefined ? (host.timeEval.readSourceTimeSec(node.sourceTime, pf) ?? tSec) : tSec;

        const qFull = quantizeRegion(currentRegion, density);
        const nodeFmt = surfaceFormatFor(nodeId);
        const buffers = new Map<string, CompositorSurface>();
        const ownedBuffers = new Set<CompositorSurface>();
        const lastUsePass = new Map<string, number>();
        for (let pIdx = 0; pIdx < node.passes.length; pIdx++) {
          const pass = node.passes[pIdx]!;
          for (const sourceKey of Object.values(pass.inputs)) {
            lastUsePass.set(sourceKey, pIdx);
          }
        }
        try {
          for (const [inputName, childId] of Object.entries(node.inputs)) {
            const surf = await acquireInputSurfaceOrHandoff(childId, qFull, surfaceFormatFor(childId), density, f);
            buffers.set(inputName, surf);
            ownedBuffers.add(surf);
          }

          let lastSurf: CompositorSurface | null = null;
          const lastPassIdx = node.passes.length - 1;
          for (let pIdx = 0; pIdx < node.passes.length; pIdx++) {
            const pass = node.passes[pIdx]!;
            const passScale = pass.scale ?? 1;
            const passW = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qFull.width * passScale)));
            const passH = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qFull.height * passScale)));
            const passFmt: OffscreenSurfaceFormat = pass.precision === "rgba16f"
              ? FLOAT16_FORMAT
              : pass.precision === "rgba8"
                ? OFFSCREEN_FORMAT
                : (node.precision === "rgba16f" || (pIdx === lastPassIdx && nodeFmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
            const outSurf = gpu.acquireSurface(passW, passH, qFull.region, passFmt);
            const entry = passes.getCustomPipeline(pass.shader, pass.inputs, passFmt);

            gpu.customBuiltinsU[0] = qFull.region.x; gpu.customBuiltinsU[1] = qFull.region.y;
            gpu.customBuiltinsU[2] = qFull.region.width; gpu.customBuiltinsU[3] = qFull.region.height;
            gpu.customBuiltinsU[4] = node.reference.x; gpu.customBuiltinsU[5] = node.reference.y;
            gpu.customBuiltinsU[6] = node.reference.width; gpu.customBuiltinsU[7] = node.reference.height;
            gpu.customBuiltinsU[8] = passW; gpu.customBuiltinsU[9] = passH;
            gpu.customBuiltinsU[10] = density * passScale;
            gpu.customBuiltinsU[11] = inputIds.length === 0 ? sourceTimeSec : tSec;
            gpu.customBuiltinsU[12] = pf;
            gpu.customBuiltinsU[13] = sourceTimeSec;
            gpu.customBuiltinsU[14] = 0; gpu.customBuiltinsU[15] = 0;

            const bBinding = gpu.writeUniformFloats(gpu.customBuiltinsU);
            const bg0Entries: GpuBindGroupEntry[] = [
              { binding: 0, resource: bBinding },
              { binding: 1, resource: gpu.linearSampler },
            ];
            for (let idx = 0; idx < entry.sortedNames.length; idx++) {
              const bindingName = entry.sortedNames[idx]!;
              const sourceKey = pass.inputs[bindingName]!;
              const src = buffers.get(sourceKey);
              if (!src) throw new Error("Missing shader pass input " + sourceKey);
              gpu.flushPendingClear(src.view);
              bg0Entries.push({ binding: 2 + idx, resource: src.view! });
            }
            const bg0 = gpu.device.createBindGroup({ layout: entry.bgl0, entries: bg0Entries });
            let bg1 = null;
            if (entry.layout) {
              const uBinding = passes.packCustomParams(entry, ev?.uniforms);
              bg1 = gpu.device.createBindGroup({ layout: gpu.customGroup1Bgl, entries: [{ binding: 0, resource: uBinding }] });
            }

            const enc = gpu.ensureEncoder();
            const rPass = enc.beginRenderPass({
              colorAttachments: [{ view: outSurf.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
            });
            rPass.setViewport(0, 0, passW, passH, 0, 1);
            rPass.setPipeline(entry.pipeline);
            rPass.setBindGroup(0, bg0);
            if (bg1) rPass.setBindGroup(1, bg1);
            rPass.draw(3);
            rPass.end();

            buffers.set(pass.id, outSurf);
            ownedBuffers.add(outSurf);
            lastSurf = outSurf;
            // Release any input or intermediate buffer that is no longer read by subsequent passes.
            for (const [key, buf] of [...buffers.entries()]) {
              if (buf === lastSurf) continue;
              if ((lastUsePass.get(key) ?? -1) <= pIdx) {
                buffers.delete(key);
                if (ownedBuffers.delete(buf)) gpu.releaseSurface(buf);
              }
            }
          }
          for (const s of ownedBuffers) if (s !== lastSurf) gpu.releaseSurface(s);
          return lastSurf;
        } catch (err) {
          for (const s of ownedBuffers) gpu.releaseSurface(s);
          throw err;
        }
      }

      if (node.kind === "space-3d") {
        const ev = evalDynamic(nodeId, node, f) as Space3dEvaluation | null;
        const qFull = quantizeRegion(node.reference, density);
        const nodeFmt = surfaceFormatFor(nodeId);
        return await renderSpace3dNode({
          gpu,
          nodeId,
          node,
          ev,
          qFull,
          nodeFmt,
          density,
          f,
          bspCache: space3dBspCache,
          evalChildSurface: (cid, texDensity, cf) => evalToSurface(cid, texDensity, null, cf, false, true),
          materializeExternalSurface: surf => media.materializeExternalSurface(surf, true),
        });
      }

      // General fallback: render node into a tight pooled surface
      const q = quantizeRegion(target, density);
      const outFmt = surfaceFormatFor(nodeId);
      const out = gpu.acquireSurface(q.width, q.height, q.region, outFmt, mipmapped);
      try {
        const t = surfTarget(out);
        gpu.clearTarget(t, [0, 0, 0, 0]);
        await renderIntoTarget(nodeId, t, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f, true);
        if ((out.mipLevelCount ?? 1) > 1 && out.tex) {
          gpu.generateMipmaps(out.tex, out.width, out.height, outFmt, out.mipLevelCount!, out.renderView ?? undefined);
        }
        return out;
      } catch (err) {
        gpu.releaseSurface(out);
        throw err;
      }
    }

    async function renderIntoTarget(
      nodeId: string,
      target: RenderTarget,
      targetRegion: PictureRect,
      targetW: number,
      targetH: number,
      worldMatrix: Mat4,
      opacity: number,
      clipRect: PictureRect | null,
      clipRadius: number,
      density: number,
      f = frame,
      bypassShared = false,
    ): Promise<void> {
      signal?.throwIfAborted();
      const node = compNodes[nodeId];
      const df = activeDiscreteFrame(f);
      if (!node || !isNodeActive(nodeId, df)) return;
      if (node.kind === "temporal" && node.semantics === "shutter") {
        if (shutterHostFrame !== null) {
          await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, f, bypassShared);
          return;
        }
        const schedule = temporalSampleSchedule(node, f, pFrameAt(f), policy);
        if (schedule.length <= 1) {
          await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, schedule[0]!.sampleFrame, bypassShared);
          return;
        }
        if (node.mode !== "max") {
          const hostDf = nearestDiscrete(f);
          if (tryCheckSpace3dShutterStationary(node.input, schedule, hostDf, f, density)) {
            gpu.stats.temporalShutterBypassed += 1;
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, f, bypassShared);
            return;
          }
          const analyzed = tryAnalyzeShutterTransformChain(node.input, hostDf);
          if (analyzed) {
            const prevHost = shutterHostFrame;
            const prevSample = shutterHostSampleFrame;
            shutterHostFrame = hostDf;
            shutterHostSampleFrame = f;
            const evaluated: { readonly mat: Mat4; readonly op: number }[] = [];
            let chainOk = true;
            try {
              for (let i = 0; i < schedule.length; i++) {
                const ev = evalShutterTransformSample(analyzed.chain, schedule[i]!.sampleFrame);
                if (!ev) { chainOk = false; break; }
                evaluated.push({ mat: ev.mat, op: ev.op });
              }
            } finally {
              shutterHostFrame = prevHost;
              shutterHostSampleFrame = prevSample;
            }
            if (chainOk) {
              const baseSup = nodeSupport(analyzed.baseId, f);
              if (baseSup.width <= 0 || baseSup.height <= 0) return;
              if (shutterChainIsStationary(baseSup, evaluated)) {
                gpu.stats.temporalShutterBypassed += 1;
                await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, f, bypassShared);
                return;
              }
            }
          }
        }
      }
      const isDestructiveStencil = node.kind === "box" && (node.blendMode === "stencil-alpha" || node.blendMode === "stencil-luma");
      if (opacity <= 0) {
        if (isDestructiveStencil && !target.isScreen) gpu.clearTarget(target, [0, 0, 0, 0]);
        return;
      }
      const sup = nodeSupport(nodeId, f);
      if (sup.width <= 0 || sup.height <= 0) {
        if (isDestructiveStencil && !target.isScreen) gpu.clearTarget(target, [0, 0, 0, 0]);
        return;
      }

      const worldSup = projectPicture(sup, worldMatrix);
      const visibleWorld = rectIntersect(worldSup, targetRegion);
      if (visibleWorld.width <= 0 || visibleWorld.height <= 0) {
        if (isDestructiveStencil && !target.isScreen) gpu.clearTarget(target, [0, 0, 0, 0]);
        return;
      }

      if (
        shutterHostFrame !== null && subframeInvariantCache !== null && isRuntimeSubframeInvariant(nodeId)
        && !(node.kind === "box" && node.blendMode && node.blendMode !== "normal")
      ) {
        const invSurf = await acquireSubframeInvariantSurface(nodeId, density);
        if (!invSurf) return;
        gpu.drawQuad(target, targetRegion, targetW, targetH, surfView(invSurf), invSurf.region, worldMatrix, opacity, clipRect, clipRadius);
        return;
      }

      if (!bypassShared && node.kind !== "shader" && sharedNodeSet !== null && sharedNodeSet.has(nodeId) && (dagUseCountsFor(df).get(nodeId) || 0) > 1) {
        const entry = await acquireSharedSurface(nodeId, density, f);
        if (!entry) return;
        try {
          gpu.drawQuad(target, targetRegion, targetW, targetH, surfView(entry.surf), entry.surf.region, worldMatrix, opacity, clipRect, clipRadius);
        } finally {
          consumeDagEntry(entry);
        }
        return;
      }

      if (node.kind === "box") {
        const boxOpacity = node.opacity ?? 1;
        const blendMode = node.blendMode ?? "normal";
        if (boxOpacity <= 0) {
          if (isDestructiveStencil && !target.isScreen) gpu.clearTarget(target, [0, 0, 0, 0]);
          return;
        }
        let localMatrix: Mat4 = mat4Identity();
        let childDensity = density;
        if (node.matrix) {
          localMatrix = node.matrix;
          childDensity = quantize2dChildDensity(density, pictureMagnification(sup, node.matrix));
        } else if (node.scale !== undefined || node.offset !== undefined) {
          const s = node.scale ?? 1;
          const [ox, oy] = node.offset ?? [0, 0];
          localMatrix = mat4TranslateScale(ox, oy, s, s);
          childDensity = quantize2dChildDensity(density, Math.abs(s));
        }
        const nextWorld = mat4Multiply(worldMatrix, localMatrix);

        if (blendMode !== "normal" && !target.isScreen) {
          const blendFmt: OffscreenSurfaceFormat = target.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const layer = gpu.acquireSurface(targetW, targetH, targetRegion, blendFmt);
          const backdrop = gpu.acquireSurface(targetW, targetH, targetRegion, blendFmt);
          try {
            const layerT = surfTarget(layer);
            gpu.clearTarget(layerT, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, layerT, targetRegion, targetW, targetH, nextWorld, 1, node.clip ? node.reference : null, 0, childDensity, f);
            }
            gpu.flushPendingClear(target.view);
            gpu.flushPendingClear(layer.view);
            const enc = gpu.ensureEncoder();
            enc.copyTextureToTexture(
              { texture: target.tex! },
              { texture: backdrop.tex as GpuTexture },
              [targetW, targetH, 1],
            );
            gpu.blendU[0] = BLEND_MODES[blendMode] ?? 0;
            gpu.blendU[1] = opacity * boxOpacity;
            gpu.blendU[2] = blendFmt === FLOAT16_FORMAT ? 1 : 0;
            gpu.blendU[3] = 0;
            const uBinding = gpu.writeUniformFloats(gpu.blendU);
            const bg = gpu.device.createBindGroup({
              layout: gpu.bglBlend,
              entries: [
                { binding: 0, resource: uBinding },
                { binding: 1, resource: backdrop.view! },
                { binding: 2, resource: layer.view! },
              ],
            });
            const pass = enc.beginRenderPass({
              colorAttachments: [{ view: target.view, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
            });
            pass.setViewport(0, 0, targetW, targetH, 0, 1);
            pass.setPipeline(gpu.getFullPipeline("blend", blendFmt));
            pass.setBindGroup(0, bg);
            pass.draw(3);
            pass.end();
          } finally {
            gpu.releaseSurface(layer);
            gpu.releaseSurface(backdrop);
          }
          return;
        }

        const uniformBoxMatrix = isUniformAxisAligned2d(localMatrix);
        const needIsolation = node.isolate === true
          || (opacity * boxOpacity < 1 && node.children.length > 1)
          || (Boolean(node.clip) && (!isAxisAligned2d(nextWorld) || clipRadius > 0));
        const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        if (needIsolation) {
          let childRect = node.clip
            ? rectIntersect(rectUnion(node.children.map(cid => nodeSupport(cid, f))), node.reference)
            : rectUnion(node.children.map(cid => nodeSupport(cid, f)));
          if (isAxisAligned2d(nextWorld)) {
            childRect = rectIntersect(childRect, unmapAxisAlignedRect(targetRegion, nextWorld));
          }
          if (clipRect && isAxisAligned2d(localMatrix)) {
            childRect = rectIntersect(childRect, unmapAxisAlignedRect(clipRect, localMatrix));
          }
          if (childRect.width <= 0 || childRect.height <= 0) return;
          const q = quantizeRegion(childRect, childDensity);
          const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            gpu.clearTarget(sTarget, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, sTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, childDensity, f);
            }
            if (clipRect && (!isAxisAligned2d(localMatrix) || (clipRadius > 0 && !uniformBoxMatrix))) {
              const q2 = quantizeRegion(sup, density);
              const surf2 = gpu.acquireSurface(q2.width, q2.height, q2.region, isoFmt);
              try {
                const s2Target = surfTarget(surf2);
                gpu.clearTarget(s2Target, [0, 0, 0, 0]);
                gpu.drawQuad(s2Target, q2.region, q2.width, q2.height, surf.view!, surf.region, localMatrix, boxOpacity, null, 0);
                gpu.drawQuad(target, targetRegion, targetW, targetH, surf2.view!, surf2.region, worldMatrix, opacity, clipRect, clipRadius);
              } finally { gpu.releaseSurface(surf2); }
            } else {
              const mappedClip = clipRect ? unmapAxisAlignedRect(clipRect, localMatrix) : null;
              const mappedRadius = (clipRect && clipRadius > 0) ? (clipRadius / localMatrix[0]!) : 0;
              gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, nextWorld, opacity * boxOpacity, mappedClip, mappedRadius);
            }
          } finally {
            gpu.releaseSurface(surf);
          }
          return;
        }

        let childClip = clipRect;
        let childClipRadius = clipRadius;
        if (node.clip && isAxisAligned2d(nextWorld)) {
          childClipRadius = 0;
          if (childClip && isAxisAligned2d(localMatrix)) {
            childClip = rectIntersect(unmapAxisAlignedRect(childClip, localMatrix), node.reference);
          } else {
            childClip = node.reference;
          }
        } else if (childClip && isAxisAligned2d(localMatrix) && (childClipRadius === 0 || uniformBoxMatrix)) {
          childClip = unmapAxisAlignedRect(childClip, localMatrix);
          childClipRadius = childClipRadius > 0 ? (childClipRadius / localMatrix[0]!) : 0;
        } else if (childClip) {
          const q = quantizeRegion(sup, density);
          const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            gpu.clearTarget(sTarget, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, sTarget, q.region, q.width, q.height, localMatrix, 1, null, 0, childDensity, f);
            }
            gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, opacity * boxOpacity, clipRect, clipRadius);
          } finally {
            gpu.releaseSurface(surf);
          }
          return;
        }
        for (const childId of node.children) {
          await renderIntoTarget(childId, target, targetRegion, targetW, targetH, nextWorld, opacity * boxOpacity, childClip, childClipRadius, childDensity, f);
        }
        return;
      }

      if (node.kind === "remap") {
        const remapOpacity = node.opacity ?? 1;
        if (remapOpacity <= 0) return;
        const nextOpacity = opacity * remapOpacity;
        const nextWorld = mat4Multiply(worldMatrix, node.matrix);
        const childDensity = quantize2dChildDensity(density, pictureMagnification(nodeSupport(node.input, f), node.matrix));
        const inputNode = compNodes[node.input];
        const isGroup = inputNode?.kind === "box" && inputNode.children.length > 1;
        if (nextOpacity < 1 && isGroup) {
          const inputRect = nodeSupport(node.input, f);
          if (inputRect.width <= 0 || inputRect.height <= 0) return;
          const q = quantizeRegion(inputRect, childDensity);
          const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            gpu.clearTarget(sTarget, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, childDensity, f);
            if (clipRect && (!isAxisAligned2d(node.matrix) || (clipRadius > 0 && !isUniformAxisAligned2d(node.matrix)))) {
              const q2 = quantizeRegion(sup, density);
              const surf2 = gpu.acquireSurface(q2.width, q2.height, q2.region, isoFmt);
              try {
                const s2Target = surfTarget(surf2);
                gpu.clearTarget(s2Target, [0, 0, 0, 0]);
                gpu.drawQuad(s2Target, q2.region, q2.width, q2.height, surf.view!, surf.region, node.matrix, remapOpacity, null, 0);
                gpu.drawQuad(target, targetRegion, targetW, targetH, surf2.view!, surf2.region, worldMatrix, opacity, clipRect, clipRadius);
              } finally { gpu.releaseSurface(surf2); }
            } else {
              const mappedClip = clipRect ? unmapAxisAlignedRect(clipRect, node.matrix) : null;
              const mappedRadius = (clipRect && clipRadius > 0) ? (clipRadius / node.matrix[0]!) : 0;
              gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, nextWorld, nextOpacity, mappedClip, mappedRadius);
            }
          } finally { gpu.releaseSurface(surf); }
          return;
        }
        if (clipRect) {
          const canPassThroughClip = isAxisAligned2d(node.matrix)
            && (clipRadius === 0 || isUniformAxisAligned2d(node.matrix));
          if (canPassThroughClip) {
            const scaledRadius = clipRadius > 0 ? (clipRadius / node.matrix[0]!) : 0;
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, nextOpacity, unmapAxisAlignedRect(clipRect, node.matrix), scaledRadius, childDensity, f);
          } else {
            const q = quantizeRegion(sup, density);
            const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
            const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
            try {
              const sTarget = surfTarget(surf);
              gpu.clearTarget(sTarget, [0, 0, 0, 0]);
              await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, node.matrix, 1, null, 0, childDensity, f);
              gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, nextOpacity, clipRect, clipRadius);
            } finally {
              gpu.releaseSurface(surf);
            }
          }
          return;
        }
        await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, nextOpacity, null, 0, childDensity, f);
        return;
      }

      if (node.kind === "crop") {
        if (clipRadius > 0 && clipRect) {
          if (rectContains(node.rect, clipRect)) {
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, f);
            return;
          }
          const q = quantizeRegion(sup, density);
          const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            gpu.clearTarget(sTarget, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, mat4Identity(), 1, node.rect, 0, density, f);
            gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, opacity, clipRect, clipRadius);
          } finally {
            gpu.releaseSurface(surf);
          }
          return;
        }
        const nextClip = clipRect ? rectIntersect(clipRect, node.rect) : node.rect;
        if (nextClip.width <= 0 || nextClip.height <= 0) return;
        await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, nextClip, 0, density, f);
        return;
      }

      if (node.kind === "spatial") {
        const ev = (evalDynamic(nodeId, node, f) as PictureSpatialEvaluation | null) ?? {};
        const op = ev.opacity ?? 1;
        if (op <= 0) return;
        const m = ev.transform ?? mat4Identity();
        const nextWorld = mat4Multiply(worldMatrix, m);
        const childDensity = ev.transform ? quantize2dChildDensity(density, pictureMagnification(nodeSupport(node.input, f), m)) : density;
        const localClip = computeSpatialClip(node.reference, ev.clip, ev.clipInset);
        const localClipRadius = (localClip && ev.clipRadius && ev.clipRadius > 0) ? ev.clipRadius : 0;
        const inputNode = compNodes[node.input];
        const isGroup = inputNode?.kind === "box" && inputNode.children.length > 1;
        const uniformAxisAligned = isUniformAxisAligned2d(m);
        const needIsolation = (opacity * op < 1 && isGroup)
          || (clipRect !== null && (!isAxisAligned2d(m) || localClipRadius > 0 || (clipRadius > 0 && (localClip !== null || !uniformAxisAligned))))
          || (localClipRadius > 0 && (isGroup || clipRadius > 0));
        if (needIsolation) {
          let inputRect = nodeSupport(node.input, f);
          if (localClip) inputRect = rectIntersect(inputRect, localClip);
          if (inputRect.width <= 0 || inputRect.height <= 0) return;
          const q = quantizeRegion(inputRect, childDensity);
          const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            gpu.clearTarget(sTarget, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, mat4Identity(), 1, localClip, localClipRadius, childDensity, f);
            if (clipRect && (!isAxisAligned2d(m) || (clipRadius > 0 && !uniformAxisAligned))) {
              const q2 = quantizeRegion(sup, density);
              const surf2 = gpu.acquireSurface(q2.width, q2.height, q2.region, isoFmt);
              try {
                const s2Target = surfTarget(surf2);
                gpu.clearTarget(s2Target, [0, 0, 0, 0]);
                gpu.drawQuad(s2Target, q2.region, q2.width, q2.height, surf.view!, surf.region, m, op, null, 0);
                gpu.drawQuad(target, targetRegion, targetW, targetH, surf2.view!, surf2.region, worldMatrix, opacity, clipRect, clipRadius);
              } finally { gpu.releaseSurface(surf2); }
            } else {
              const mappedClip = clipRect ? unmapAxisAlignedRect(clipRect, m) : null;
              const mappedRadius = (clipRect && clipRadius > 0) ? (clipRadius / m[0]!) : 0;
              gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, nextWorld, opacity * op, mappedClip, mappedRadius);
            }
          } finally {
            gpu.releaseSurface(surf);
          }
          return;
        }
        let nextClip = localClip;
        let nextClipRadius = localClipRadius;
        if (clipRect) {
          const mappedClip = unmapAxisAlignedRect(clipRect, m);
          if (nextClip) {
            nextClip = rectIntersect(nextClip, mappedClip);
            nextClipRadius = 0;
          } else {
            nextClip = mappedClip;
            nextClipRadius = clipRadius > 0 ? (clipRadius / m[0]!) : 0;
          }
        }
        await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, opacity * op, nextClip, nextClipRadius, childDensity, f);
        return;
      }

      if (node.kind === "space-3d") {
        const surf = await evalToSurface(nodeId, density, null, f);
        if (!surf) return;
        try {
          gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, opacity, clipRect, clipRadius);
        } finally {
          gpu.releaseSurface(surf);
        }
        return;
      }

      if (node.kind === "shader") {
        const ev = evalDynamic(nodeId, node, f) as ShaderDynamicResult | null;
        const sp = ev?.spatial ?? {};
        const m = sp.transform ?? mat4Identity();
        const nextWorld = mat4Multiply(worldMatrix, m);
        const childDensity = sp.transform ? quantize2dChildDensity(density, pictureMagnification(sup, m)) : density;
        const surf = await evalToSurface(nodeId, childDensity, null, f);
        if (!surf) return;
        try {
          if (clipRect && (!isAxisAligned2d(m) || (clipRadius > 0 && !isUniformAxisAligned2d(m)))) {
            const q = quantizeRegion(sup, density);
            const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
            const clipped = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
            try {
              const cTarget = surfTarget(clipped);
              gpu.clearTarget(cTarget, [0, 0, 0, 0]);
              gpu.drawQuad(cTarget, q.region, q.width, q.height, surf.view!, surf.region, m, 1, null, 0);
              gpu.drawQuad(target, targetRegion, targetW, targetH, clipped.view!, clipped.region, worldMatrix, opacity, clipRect, clipRadius);
            } finally { gpu.releaseSurface(clipped); }
          } else {
            const nextClip = clipRect ? unmapAxisAlignedRect(clipRect, m) : null;
            const nextRadius = (clipRect && clipRadius > 0) ? (clipRadius / m[0]!) : 0;
            gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, nextWorld, opacity, nextClip, nextRadius);
          }
        } finally {
          gpu.releaseSurface(surf);
        }
        return;
      }

      // Leaf or rasterizing node
      let requestedRegion: PictureRect | null = null;
      if (isAxisAligned2d(worldMatrix)) {
        requestedRegion = unmapAxisAlignedRect(targetRegion, worldMatrix);
        if (clipRect) requestedRegion = rectIntersect(requestedRegion, clipRect);
      } else if (clipRect) {
        requestedRegion = clipRect;
      }
      const surf = await evalToSurface(nodeId, density, requestedRegion, f);
      if (!surf) return;
      try {
        gpu.drawQuad(
          target, targetRegion, targetW, targetH,
          surf.externalSource ? null : surfView(surf),
          surf.region, worldMatrix, opacity, clipRect, clipRadius,
          "over", null, surf.uvRot || 0, surf.externalSource || null,
        );
      } finally {
        gpu.releaseSurface(surf);
      }
    }

    const effectiveAlpha = packOutput ? packOutput.alpha : alpha;
    const effectiveBackground = packOutput?.background ?? background;
    const bgRgba = overrideBgRgba ?? (effectiveAlpha === "straight" ? [0, 0, 0, 0] as const : parseCssColor(effectiveBackground));
    const workingBgRgba = rootIsLinear ? srgbToLinearRgba(bgRgba) : bgRgba;
    const rootFormat: OffscreenSurfaceFormat = rootIsLinear ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const canvasRegion: PictureRect = { x: 0, y: 0, width: canvasW, height: canvasH };
    const directFastPath = !rootIsLinear && presentToScreen && packOutput === null && !gpu.brokenCanvasSwapchain && comp.canRenderDirectToScreen === true;

    if (directFastPath && policy?.holdOnProvisional) {
      const seen = new Set<string>();
      const hasUnreadyDirectMedia = (nodeId: string): boolean => {
        if (seen.has(nodeId)) return false;
        seen.add(nodeId);
        const node = compNodes[nodeId];
        if (!node || !isNodeActive(nodeId, frame)) return false;
        if (node.kind === "image") {
          const img = host.getImageBitmap(nodeId, node);
          return !img || img.bitmap.width === 0;
        }
        if (node.kind === "video") {
          const videoEntry = videosById.get(node.sourceId);
          if (!videoEntry || videoEntry.frames?.[frame] == null) return false;
          const src = videoEntry.currentFrameSource;
          if (!src) return true;
          const isCoded = videoEntry.currentFrameOrigin === "coded";
          const s = src as {
            readonly visibleRect?: { readonly width: number; readonly height: number };
            readonly codedWidth?: number; readonly codedHeight?: number;
            readonly displayWidth?: number; readonly displayHeight?: number;
            readonly naturalWidth?: number; readonly naturalHeight?: number;
            readonly width?: number; readonly height?: number;
          };
          const w = isCoded
            ? (s.visibleRect?.width || s.codedWidth || s.displayWidth || s.width || 0)
            : (s.displayWidth || s.codedWidth || s.naturalWidth || s.width || 0);
          const h = isCoded
            ? (s.visibleRect?.height || s.codedHeight || s.displayHeight || s.height || 0)
            : (s.displayHeight || s.codedHeight || s.naturalHeight || s.height || 0);
          return w <= 0 || h <= 0;
        }
        if (node.kind === "box") {
          for (const cid of node.children) if (hasUnreadyDirectMedia(cid)) return true;
          return false;
        }
        if (node.kind === "dissolve") return hasUnreadyDirectMedia(node.outgoing) || hasUnreadyDirectMedia(node.incoming);
        if (node.kind === "alpha-mix") {
          return (node.content !== undefined && hasUnreadyDirectMedia(node.content))
            || hasUnreadyDirectMedia(node.effect)
            || hasUnreadyDirectMedia(node.matte);
        }
        if (node.kind === "shader" || node.kind === "space-3d") {
          for (const cid of Object.values(node.inputs)) if (hasUnreadyDirectMedia(cid)) return true;
          return false;
        }
        if ("input" in node && typeof node.input === "string") return hasUnreadyDirectMedia(node.input);
        return false;
      };
      if (hasUnreadyDirectMedia(comp.root)) {
        return { hit: "hold", provisional: true, cached: false, presented: false };
      }
    }

    if (overrideTargetSurf === null && !gpu.brokenCanvasSwapchain) {
      if (gpu.canvas.width !== pixelW) gpu.canvas.width = pixelW;
      if (gpu.canvas.height !== pixelH) gpu.canvas.height = pixelH;
    }
    gpu.beginFrame();
    echoTouchedThisFrame = false;
    try {
      if (overrideTargetSurf !== null) {
        if (rootIsLinear && overrideTargetSurf.format !== FLOAT16_FORMAT) {
          const rootSurf = gpu.acquireSurface(pixelW, pixelH, canvasRegion, FLOAT16_FORMAT);
          try {
            const rootT = surfTarget(rootSurf);
            gpu.clearTarget(rootT, [0, 0, 0, 0]);
            await renderIntoTarget(comp.root, rootT, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
            gpu.runPackPass(overrideTargetSurf.view!, overrideTargetSurf.format || OFFSCREEN_FORMAT, pixelW, pixelH, rootSurf.view!, workingBgRgba, effectiveAlpha === "straight" ? 2 : 0, true);
            gpu.flushEncoder();
          } finally {
            gpu.releaseSurface(rootSurf);
          }
        } else {
          const oTarget = surfTarget(overrideTargetSurf);
          gpu.clearTarget(oTarget, workingBgRgba);
          await renderIntoTarget(comp.root, oTarget, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
          gpu.flushEncoder();
        }
        signal?.throwIfAborted();
        gpu.assertAlive("renderFrame-override-commit");
        return { hit: "miss", provisional: gpu.currentFrameProvisional, cached: false, presented: false };
      }
      if (packOutput !== null && !presentToScreen) {
        const rootSurf = gpu.acquireSurface(pixelW, pixelH, canvasRegion, rootFormat);
        try {
          const rootT = surfTarget(rootSurf);
          gpu.clearTarget(rootT, [0, 0, 0, 0]);
          await renderIntoTarget(comp.root, rootT, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
          signal?.throwIfAborted();
          gpu.assertAlive("renderFrame-pack-post-render");
          const pack = gpu.ensurePackSurface(pixelW, pixelH);
          gpu.runPackPass(pack.view, OFFSCREEN_FORMAT, pixelW, pixelH, rootSurf.view!, workingBgRgba, effectiveAlpha === "straight" ? 1 : 0, rootIsLinear);
          gpu.startReadbackSlot(packOutput.readbackSlot, pack.tex, pixelW, pixelH);
        } finally {
          gpu.releaseSurface(rootSurf);
        }
        return { hit: "miss", provisional: gpu.currentFrameProvisional, cached: false, presented: false };
      }
      if (directFastPath) {
        if (gpu.canvas.width !== pixelW) gpu.canvas.width = pixelW;
        if (gpu.canvas.height !== pixelH) gpu.canvas.height = pixelH;
        const screenTex = gpu.ctx!.getCurrentTexture();
        const screenTarget: RenderTarget = { tex: screenTex, view: screenTex.createView(), format: gpu.presentationFormat, isScreen: true };
        gpu.clearTarget(screenTarget, bgRgba);
        await renderIntoTarget(comp.root, screenTarget, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
        gpu.flushEncoder();
        signal?.throwIfAborted();
        gpu.assertAlive("renderFrame-direct-commit");
      } else {
        const rootSurf = gpu.acquireSurface(pixelW, pixelH, canvasRegion, rootFormat);
        try {
          const rootT = surfTarget(rootSurf);
          gpu.clearTarget(rootT, [0, 0, 0, 0]);
          await renderIntoTarget(comp.root, rootT, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
          signal?.throwIfAborted();
          gpu.assertAlive("renderFrame-post-render");
          if (presentToScreen) {
            if (gpu.currentFrameProvisional && policy?.holdOnProvisional) {
              return { hit: "hold", provisional: true, cached: false, presented: false };
            }
            if (gpu.brokenCanvasSwapchain) {
              const presentSurf = gpu.acquireSurface(pixelW, pixelH, canvasRegion);
              try {
                if (rootIsLinear) {
                  gpu.runPackPass(presentSurf.view!, OFFSCREEN_FORMAT, pixelW, pixelH, rootSurf.view!, workingBgRgba, effectiveAlpha === "straight" ? 2 : 0, true);
                } else {
                  const presentT = surfTarget(presentSurf);
                  gpu.clearTarget(presentT, bgRgba);
                  gpu.drawQuad(presentT, canvasRegion, pixelW, pixelH, rootSurf.view!, canvasRegion, mat4Identity(), 1, null, 0);
                }
                await gpu.presentTextureViaReadback(presentSurf.tex as GpuTexture, pixelW, pixelH, alpha === "straight", signal);
              } finally {
                gpu.releaseSurface(presentSurf);
              }
            } else {
              if (gpu.canvas.width !== pixelW) gpu.canvas.width = pixelW;
              if (gpu.canvas.height !== pixelH) gpu.canvas.height = pixelH;
              const screenTex = gpu.ctx!.getCurrentTexture();
              const screenTarget: RenderTarget = { tex: screenTex, view: screenTex.createView(), format: gpu.presentationFormat, isScreen: true };
              if (rootIsLinear) {
                gpu.runPackPass(screenTarget.view, gpu.presentationFormat, pixelW, pixelH, rootSurf.view!, workingBgRgba, effectiveAlpha === "straight" ? 2 : 0, true);
              } else {
                gpu.clearTarget(screenTarget, bgRgba);
                gpu.drawQuad(screenTarget, canvasRegion, pixelW, pixelH, rootSurf.view!, canvasRegion, mat4Identity(), 1, null, 0);
              }
            }
            if (packOutput !== null) {
              const pack = gpu.ensurePackSurface(pixelW, pixelH);
              gpu.runPackPass(pack.view, OFFSCREEN_FORMAT, pixelW, pixelH, rootSurf.view!, workingBgRgba, effectiveAlpha === "straight" ? 1 : 0, rootIsLinear);
              gpu.startReadbackSlot(packOutput.readbackSlot, pack.tex, pixelW, pixelH);
            } else if (!gpu.brokenCanvasSwapchain) {
              gpu.flushEncoder();
            }
          } else {
            gpu.flushEncoder();
          }
        } finally {
          gpu.releaseSurface(rootSurf);
        }
      }
    } finally {
      gpu.discardPendingEncoder();
      releaseDagCache();
      // Drop cross-frame echo textures immediately once the playhead leaves echo clips
      // so idle float16 echo buffers do not stay resident in VRAM for the rest of the timeline.
      if (!echoTouchedThisFrame && echoCache.size > 0) {
        clearEchoCache(true);
      }
      gpu.endFrame();
    }
    gpu.assertAlive("renderFrame-commit");
    return { hit: "miss", provisional: gpu.currentFrameProvisional, cached: false, presented: Boolean(presentToScreen) };
  }

  return {
    segmentAt,
    staticSignatureAt,
    clearCaches,
    renderFrame,
  };
}
