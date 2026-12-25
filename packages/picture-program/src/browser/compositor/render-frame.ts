import {
  addRational,
  compareRational,
  divideRational,
  exactTemporalRational,
  rational,
  rationalToNumber,
  subtractRational,
} from "@hypit/temporal/algebra";
import { compositorChildIds, type WorkingColorSpace } from "../../compositor-graph.js";
import {
  DEFAULT_MOTION_AOV_DIRECTION,
  PICTURE_GAUSSIAN_BLUR,
  shaderFeedbackPrerollFrames,
  type PictureDissolveEasing,
  type PictureSpatialEvaluation,
  type PictureUniformValue,
  type PictureCompositorDocument,
  type PictureCompositorNode,
} from "../../gpu-compositor.js";
import type { PictureSegment } from "../../picture-program.js";
import type { PictureRect } from "../../picture-space.js";
import {
  activeDiscreteFrameForInstant,
  collectFrameTemporalFootprint,
  computeMotionNeighborInstants,
  computeShaderTemporalTapInstant,
  computeTemporalSampleSchedule,
  makeSampleInstant,
  resolveSpanOriginProgFrame,
  type SampleClock,
  type SampleInstant,
  type TemporalSamplePoint,
} from "../../temporal-footprint.js";
import { isFrameInUsage } from "../../time-map.js";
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
  rectUnion,
  unmapAxisAlignedRect,
  type Mat4,
} from "../../space-math.js";
import type { GpuBindGroupEntry, GpuTexture } from "../webgpu-types.js";
import { MAX_RENDER_DENSITY } from "../display-surface.js";
import {
  computeBlurWorkRegion,
  computeShaderWorkRegion,
  computeShadowWorkRegion,
  computeSpatialClip,
  isIdentityMat4Approx,
  quantize2dChildDensity,
  quantizeRegion as quantizeRegionBounded,
  rectsApproxEqual,
} from "./frame-geometry.js";
import {
  applyNodeOverrides,
  computeRootOutputDimensions,
  computeSubtreeOverrideSig,
} from "./frame-overrides.js";
import {
  srgbToLinearRgb,
  srgbToLinearRgba,
  surfTarget,
  surfView,
  type GpuContext,
} from "./gpu-context.js";
import { PATH_MASK_AA_MARGIN_PX, type LeafRenderer } from "./leaves.js";
import type { MediaSurfaces } from "./media-surfaces.js";
import type { OpticalFlowEngine } from "./optical-flow.js";
import type { ShaderAndGradePasses } from "./passes.js";
import type { FeedbackBufferSpec, ShaderFeedbackManager } from "./shader-feedback.js";
import {
  createSpace3dBspCache,
  renderSpace3dNode,
  space3dShutterIsStationary,
  type Space3dEvaluation,
} from "./space3d-bsp.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  lookupVideoFrameSlot,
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

export function createFrameRenderer(
  gpu: GpuContext,
  host: CompositorHostDeps,
  media: MediaSurfaces,
  leaves: LeafRenderer,
  passes: ShaderAndGradePasses,
  opticalFlow: OpticalFlowEngine,
  shaderFeedback: ShaderFeedbackManager,
): FrameRenderer {
  let lastInstalledComp: PictureCompositorDocument | null = null;
  let compInstanceSeq = 0;
  const space3dBspCache = createSpace3dBspCache();

  function clearCaches(_destroy = false): void {
    space3dBspCache.clear();
    shaderFeedback.clearAll();
    compInstanceSeq += 1;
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
    const installed = state.document.compositor;
    if (!installed) throw new Error("Missing Picture compositor document.");

    const { comp, compNodes, overridesByNode } = applyNodeOverrides(installed, policy?.nodeOverrides);

    if (lastInstalledComp !== installed) {
      if (lastInstalledComp !== null) clearCaches(false);
      else compInstanceSeq += 1;
      lastInstalledComp = installed;
    }
    const subtreeOverrideSigCache = new Map<string, string>();
    const getSubtreeOverrideSig = (nodeId: string): string => {
      if (overridesByNode === null) return "";
      let sig = subtreeOverrideSigCache.get(nodeId);
      if (sig === undefined) {
        sig = computeSubtreeOverrideSig(nodeId, compNodes, overridesByNode);
        subtreeOverrideSigCache.set(nodeId, sig);
      }
      return sig;
    };
    const rootSpace: WorkingColorSpace = (state.document.workingSpace?.colorSpace ?? installed.workingSpace?.colorSpace) === "linear-srgb"
      ? "linear-srgb"
      : "srgb";
    const rootIsLinear = rootSpace === "linear-srgb";
    const rootDisplayTransformName = rootIsLinear
      ? (state.document.workingSpace?.displayTransform ?? installed.workingSpace?.displayTransform ?? "standard")
      : "standard";
    const rootDisplayTransform = rootDisplayTransformName === "filmic" ? 1 : rootDisplayTransformName === "agx" ? 2 : 0;
    const rootDitherStep8 = rootIsLinear ? 1 / 255 : 0;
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
    const rootDims = computeRootOutputDimensions(canvasW, canvasH, outputDensity);
    const { pixelW, pixelH, rootDensity, densityKey: rootDensityKey } = rootDims;

    const clock: SampleClock = { frameRate: state.frameRate };
    const maxProgFrame = Math.max(0, state.frameCount - 1);
    const rootInstant = makeSampleInstant(rational(BigInt(frame)), clock);
    const activeDiscreteFrame = (inst: SampleInstant): number => activeDiscreteFrameForInstant(inst, maxProgFrame);
    const instantCacheKey = (inst: SampleInstant): string =>
      inst.shutterHost !== undefined ? `${inst.key}@s${inst.shutterHost.key}` : inst.key;
    const temporalScheduleFor = (node: TemporalNode, center: SampleInstant): readonly TemporalSamplePoint[] =>
      computeTemporalSampleSchedule({
        node,
        center,
        maxProgFrame,
        clock,
        ...(policy?.motionBlurSamplesCap === undefined ? {} : { motionBlurSamplesCap: policy.motionBlurSamplesCap }),
      });
    let subframeInvariantCache: Map<string, { readonly surf: CompositorSurface } | null> | null = null;
    const evalCache = new Map<string, unknown>();
    const supportCache = new Map<string, PictureRect>();
    let dagUseCountsMap: Map<string, number> | null = null;
    const dagSurfaceCache = new Map<string, DagCacheEntry>();
    const sequentialFrameResults = new Map<string, { readonly nodeId: string; readonly surf: CompositorSurface | null }>();
    const deferredSequentialReleases: CompositorSurface[] = [];
    const invalidateSequentialNodeCache = (nodeId: string): void => {
      for (const [k, rec] of [...sequentialFrameResults.entries()]) {
        if (rec.nodeId !== nodeId) continue;
        sequentialFrameResults.delete(k);
        // Defer releasing pooled surfaces until end of frame so any earlier in-frame consumer
        // still holding a non-pooled handle to `rec.surf` cannot alias a recycled texture mid-frame.
        if (rec.surf?.pooled) deferredSequentialReleases.push(rec.surf);
      }
    };
    const releaseSequentialFrameResults = (): void => {
      for (const rec of sequentialFrameResults.values()) {
        if (rec.surf?.pooled) gpu.releaseSurface(rec.surf);
      }
      sequentialFrameResults.clear();
      for (const surf of deferredSequentialReleases.splice(0)) {
        gpu.releaseSurface(surf);
      }
    };
    const requestedDepthNodes = new Map<string, CompositorSurface | null>();
    const depthNodeKey = (id: string, sampleInst: SampleInstant, d: number): string =>
      `${id}@${instantCacheKey(sampleInst)}@${Math.round(d * 1000)}`;
    const releaseRequestedDepthNodes = (): void => {
      for (const surf of requestedDepthNodes.values()) {
        if (surf) gpu.releaseSurface(surf);
      }
      requestedDepthNodes.clear();
    };
    const makeEmptyAovSurface = (region: PictureRect): CompositorSurface => ({
      tex: null,
      view: gpu.empty2dView,
      width: 1,
      height: 1,
      format: OFFSCREEN_FORMAT,
      region,
      pooled: false,
      contentToken: "aov-empty",
    });
    const findSpace3dNodeId = (startId: string, sampleInst: SampleInstant): string | null => {
      const sampleDf = activeDiscreteFrame(sampleInst);
      const seen = new Set<string>();
      const visit = (cid: string): string | null => {
        if (seen.has(cid)) return null;
        seen.add(cid);
        const cn = compNodes[cid];
        if (!cn || !isNodeActive(cid, sampleDf)) return null;
        if (cn.kind === "space-3d") return cid;
        if (
          cn.kind === "rgb-transfer"
          || cn.kind === "color-space-convert"
          || cn.kind === "crop"
          || cn.kind === "border"
          || cn.kind === "shadow"
          || cn.kind === "blur"
          || cn.kind === "temporal"
        ) {
          return visit(cn.input);
        }
        if (cn.kind === "remap") {
          if (!isIdentityMat4Approx(cn.matrix)) return null;
          return visit(cn.input);
        }
        if (cn.kind === "alpha-mix") {
          const fromEffect = visit(cn.effect);
          if (fromEffect !== null) return fromEffect;
          return cn.content !== undefined ? visit(cn.content) : null;
        }
        if (cn.kind === "spatial") {
          const sp = evalDynamic(cid, cn, sampleInst) as PictureSpatialEvaluation | null;
          if (sp && sp.transform !== undefined && !isIdentityMat4Approx(sp.transform)) return null;
          return visit(cn.input);
        }
        if (cn.kind === "box") {
          if (cn.matrix !== undefined && !isIdentityMat4Approx(cn.matrix)) return null;
          if (cn.scale !== undefined && Math.abs(cn.scale - 1) > 1e-5) return null;
          if (cn.offset !== undefined && (Math.abs(cn.offset[0]) > 1e-5 || Math.abs(cn.offset[1]) > 1e-5)) return null;
          for (let i = cn.children.length - 1; i >= 0; i--) {
            const found = visit(cn.children[i]!);
            if (found !== null) return found;
          }
        }
        return null;
      };
      return visit(startId);
    };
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
          inv = true;
          break;
        case "video": {
          const ve = videosById.get(node.sourceId);
          inv = ve?.currentFrameSubframeVarying !== true;
          break;
        }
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
          inv = (node.contract?.temporal === "static" || node.feedback !== undefined)
            && Object.values(node.inputs).every(isRuntimeSubframeInvariant);
          break;
        case "space-3d":
          inv = node.contract?.temporal === "static"
            && Object.values(node.inputs).every(isRuntimeSubframeInvariant);
          break;
      }
      runtimeInvariantVisiting.delete(nodeId);
      runtimeInvariantCache.set(nodeId, inv);
      return inv;
    }

    async function acquireSubframeInvariantSurface(
      nodeId: string,
      density: number,
      inst: SampleInstant,
      mipmapped = false,
    ): Promise<CompositorSurface | null> {
      const key = nodeId + "@" + Math.round(density * 1000) + (mipmapped ? ":mip" : "");
      const hit = subframeInvariantCache!.get(key);
      if (hit !== undefined) {
        gpu.stats.temporalInvariantHits += 1;
        return hit ? { ...hit.surf, pooled: false } : null;
      }
      const hostInstant = makeSampleInstant(inst.shutterHost!.progFrameRat, clock);
      const prevCache = subframeInvariantCache;
      subframeInvariantCache = null;
      let surf: CompositorSurface | null;
      try {
        surf = await evalToSurface(nodeId, density, null, hostInstant, true, mipmapped);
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

    function evalShutterTransformSample(
      chain: readonly ShutterChainEntry[],
      sampleInstant: SampleInstant,
    ): { readonly mat: Mat4; readonly op: number } | null {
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
          const ev = (evalDynamic(id, node, sampleInstant) as PictureSpatialEvaluation | null) ?? {};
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
      schedule: readonly TemporalSamplePoint[],
      hostInstant: SampleInstant,
      density: number,
    ): boolean {
      const s3d = compNodes[inputId];
      if (!s3d || s3d.kind !== "space-3d") return false;
      const hostDf = activeDiscreteFrame(hostInstant);
      const evaluations: (Space3dEvaluation | null)[] = [];
      for (const cid of Object.values(s3d.inputs)) {
        if (!isNodeActive(cid, hostDf)) continue;
        if (isRuntimeSubframeInvariant(cid)) continue;
        const analyzed = tryAnalyzeShutterTransformChain(cid, hostDf);
        if (!analyzed) return false;
        const evaluated: { readonly mat: Mat4; readonly op: number }[] = [];
        for (let i = 0; i < schedule.length; i++) {
          const ev = evalShutterTransformSample(analyzed.chain, schedule[i]!.instant);
          if (!ev) return false;
          evaluated.push(ev);
        }
        const baseSup = nodeSupport(analyzed.baseId, hostInstant);
        if (baseSup.width > 0 && baseSup.height > 0 && !shutterChainIsStationary(baseSup, evaluated)) {
          return false;
        }
      }
      for (let i = 0; i < schedule.length; i++) {
        evaluations.push(evalDynamic(inputId, s3d, schedule[i]!.instant) as Space3dEvaluation | null);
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
        case "shader":
          return inputNode.spatial === undefined
            || (inputNode.spatial !== "render" && isIdentityMat4Approx(inputNode.spatial.transform));
        default:
          return false;
      }
    }

    function dagUseCountFor(nodeId: string, inst: SampleInstant): number {
      if (dagUseCountsMap === null) {
        dagUseCountsMap = collectFrameTemporalFootprint({
          compositor: comp,
          spans: state.document.spans,
          workingSpace: rootSpace,
          frame,
          frameCount: state.frameCount,
          clock,
          ...(policy?.motionBlurSamplesCap === undefined ? {} : { motionBlurSamplesCap: policy.motionBlurSamplesCap }),
          getFeedbackPrerollStart: (fbNodeId, targetPf, prerollFrames, clipOriginPf) =>
            shaderFeedback.planPrerollStart(fbNodeId, targetPf, prerollFrames, clipOriginPf, getSubtreeOverrideSig(fbNodeId), rootDensityKey),
          getCanvasLeafPrerollStart: (leafNodeId, targetPf, prerollFrames, clipOriginPf) =>
            leaves.planPrerollStart(leafNodeId, targetPf, prerollFrames, clipOriginPf),
        }).dagUseCounts;
      }
      const key = `${nodeId}|${inst.key}|${inst.shutterHost?.key ?? ""}`;
      return dagUseCountsMap.get(key) ?? 1;
    }

    async function acquireSharedSurface(
      nodeId: string,
      density: number,
      inst: SampleInstant,
      mipmapped = false,
    ): Promise<DagCacheEntry | null> {
      const useCount = dagUseCountFor(nodeId, inst);
      const key = `${nodeId}|${inst.key}|${inst.shutterHost?.key ?? ""}@${Math.round(density * 1000)}${mipmapped ? ":mip" : ""}`;
      let entry = dagSurfaceCache.get(key);
      if (!entry) {
        let surf = await evalToSurface(nodeId, density, null, inst, true, mipmapped);
        if (!surf) return null;
        if (surf.externalSource) surf = media.materializeExternalSurface(surf, mipmapped);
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

    function evalDynamic(nodeId: string, node: RuntimeCompositorNode, inst: SampleInstant = rootInstant): unknown {
      const cacheKey = inst === rootInstant ? nodeId : `${nodeId}@${instantCacheKey(inst)}`;
      if (evalCache.has(cacheKey)) return evalCache.get(cacheKey);
      const pf = inst.progFrame;
      let result: unknown = null;
      if (node.kind === "spatial") {
        const fn = passes.getEvaluator(nodeId, node);
        const base = (fn ? fn(inst) : (node.state ?? {})) as PictureSpatialEvaluation;
        result = node.stateOverride ? { ...base, ...node.stateOverride } : base;
      } else if (node.kind === "shader") {
        const fn = passes.getEvaluator(nodeId, node);
        const tSourceExact = node.sourceTime !== undefined ? host.timeEval.readSourceTimeExact(node.sourceTime, inst) : null;
        const bound = evalUniformBindings(host.timeEval, node, inst);
        const dyn = (fn ? fn(inst, tSourceExact ?? pf, rootDensity) : {}) as {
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
        result = fn ? fn(inst) : null;
      } else if (node.kind === "rgb-transfer") {
        const fn = passes.getEvaluator(nodeId, node);
        result = fn ? fn(inst) : null;
      }
      evalCache.set(cacheKey, result);
      return result;
    }

    function nodeSupport(nodeId: string, inst: SampleInstant = rootInstant): PictureRect {
      const cacheKey = inst === rootInstant ? nodeId : `${nodeId}@${instantCacheKey(inst)}`;
      if (supportCache.has(cacheKey)) return supportCache.get(cacheKey)!;
      const node = compNodes[nodeId];
      const df = activeDiscreteFrame(inst);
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
        rect = rectIntersect(nodeSupport(node.input, inst), node.rect);
      } else if (node.kind === "remap") {
        rect = node.opacity !== undefined && node.opacity <= 0
          ? rectEmpty()
          : projectPicture(nodeSupport(node.input, inst), node.matrix);
      } else if (node.kind === "rgb-transfer" || node.kind === "color-space-convert") {
        rect = nodeSupport(node.input, inst);
      } else if (node.kind === "blur") {
        const base = nodeSupport(node.input, inst);
        rect = node.outset ? rectExpand(base, node.outset) : base;
      } else if (node.kind === "border") {
        rect = node.fitToInput ? nodeSupport(node.input, inst) : rectUnion([nodeSupport(node.input, inst), node.reference]);
      } else if (node.kind === "shadow") {
        const base = nodeSupport(node.input, inst);
        rect = node.outset ? rectExpand(base, node.outset) : base;
      } else if (node.kind === "dissolve") {
        rect = rectUnion([nodeSupport(node.outgoing, inst), nodeSupport(node.incoming, inst)]);
      } else if (node.kind === "temporal") {
        if (node.semantics === "shutter" && inst.shutterHost !== undefined) {
          rect = nodeSupport(node.input, inst);
        } else {
          const schedule = temporalScheduleFor(node, inst);
          rect = rectUnion(schedule.map(s => nodeSupport(node.input, s.instant)));
        }
      } else if (node.kind === "alpha-mix") {
        if (node.content !== undefined) {
          rect = rectUnion([nodeSupport(node.content, inst), nodeSupport(node.effect, inst)]);
        } else {
          const hasFeather = (node.feather ?? 0) > PICTURE_GAUSSIAN_BLUR.zeroEpsilon || node.featherParam !== undefined;
          rect = (node.invert || hasFeather) ? nodeSupport(node.effect, inst) : rectIntersect(nodeSupport(node.effect, inst), nodeSupport(node.matte, inst));
        }
      } else if (node.kind === "path-mask") {
        const st = leaves.evalPathMaskState(node, inst);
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
          rect = rectUnion(node.children.map(cid => nodeSupport(cid, inst)));
          if (node.clip) rect = rectIntersect(rect, node.reference);
          if (node.matrix) rect = projectPicture(rect, node.matrix);
          else if (node.scale !== undefined || node.offset !== undefined) {
            const s = node.scale ?? 1;
            const [ox, oy] = node.offset ?? [0, 0];
            rect = mapAxisAlignedRect(rect, mat4TranslateScale(ox, oy, s, s));
          }
        }
      } else if (node.kind === "spatial") {
        const ev = (evalDynamic(nodeId, node, inst) as PictureSpatialEvaluation | null) ?? {};
        if (ev.opacity !== undefined && ev.opacity <= 0) rect = rectEmpty();
        else {
          rect = nodeSupport(node.input, inst);
          if (ev.includeReference) rect = rectUnion([rect, node.reference]);
          if (ev.outset) rect = rectExpand(rect, ev.outset);
          const clipRect = computeSpatialClip(node.reference, ev.clip, ev.clipInset);
          if (clipRect) rect = rectIntersect(rect, clipRect);
          if (ev.transform) rect = projectPicture(rect, ev.transform);
        }
      } else if (node.kind === "shader") {
        const ev = evalDynamic(nodeId, node, inst) as ShaderDynamicResult | null;
        const sp = ev?.spatial ?? {};
        rect = shaderPreTransformSupport(nodeId, node, inst);
        if (sp.transform) rect = projectPicture(rect, sp.transform);
      } else if (node.kind === "space-3d") {
        rect = node.reference;
      } else {
        rect = rectEmpty();
      }
      supportCache.set(cacheKey, rect);
      return rect;
    }

    function shaderPreTransformSupport(
      nodeId: string,
      node: Extract<RuntimeCompositorNode, { readonly kind: "shader" }>,
      inst: SampleInstant,
    ): PictureRect {
      const ev = evalDynamic(nodeId, node, inst) as ShaderDynamicResult | null;
      const sp = ev?.spatial ?? {};
      let rect: PictureRect;
      if (node.feedback !== undefined) {
        // Persistent feedback buffers anchor on the temporally invariant reference domain so moving subjects never resize or reset state.
        rect = node.reference;
      } else {
        const inputIds = Object.values(node.inputs);
        const supportRects: PictureRect[] = [];
        for (const cid of inputIds) supportRects.push(nodeSupport(cid, inst));
        if (node.temporalInputs !== undefined) {
          for (const tap of Object.values(node.temporalInputs)) {
            const cid = node.inputs[tap.input];
            if (cid === undefined) continue;
            const tapInst = computeShaderTemporalTapInstant({ tap, center: inst, maxProgFrame, clock });
            if (tapInst !== null) supportRects.push(nodeSupport(cid, tapInst));
          }
        }
        rect = supportRects.length === 0 ? node.reference : rectUnion(supportRects);
        if (sp.includeReference) rect = rectUnion([rect, node.reference]);
      }
      for (const pass of node.passes) if (pass.outset) rect = rectExpand(rect, pass.outset);
      if (sp.outset) rect = rectExpand(rect, sp.outset);
      const clipRect = computeSpatialClip(node.reference, sp.clip, sp.clipInset);
      if (clipRect) rect = rectIntersect(rect, clipRect);
      return rect;
    }

    function quantizeRegion(rect: PictureRect, density: number): { readonly region: PictureRect; readonly width: number; readonly height: number } {
      return quantizeRegionBounded(rect, density, gpu.maxTexSize);
    }

    function evalMatteControl(node: AlphaMixNode, inst: SampleInstant): { readonly feather: number; readonly opacity: number } {
      const feather = Math.max(0, node.featherParam
        ? evalAnimatedParamOn<number>(host.timeEval, node, node.featherParam, inst, node.feather ?? 0)
        : (node.feather ?? 0));
      const rawOpacity = node.opacityParam
        ? evalAnimatedParamOn<number>(host.timeEval, node, node.opacityParam, inst, node.opacity ?? 1) * (node.opacityScale ?? 1)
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

    const mediaDrivenSubtreeCache = new Map<string, boolean>();
    const mediaDrivenSubtreeVisiting = new Set<string>();
    function isSubtreeDrivenSolelyByMedia(nodeId: string): boolean {
      const cached = mediaDrivenSubtreeCache.get(nodeId);
      if (cached !== undefined) return cached;
      if (mediaDrivenSubtreeVisiting.has(nodeId)) return false;
      const n = compNodes[nodeId];
      if (!n) return true;
      mediaDrivenSubtreeVisiting.add(nodeId);
      let ok = false;
      switch (n.kind) {
        case "image":
        case "video":
          ok = true;
          break;
        case "box":
          ok = n.children.every(isSubtreeDrivenSolelyByMedia);
          break;
        case "crop":
        case "remap":
        case "color-space-convert":
          ok = isSubtreeDrivenSolelyByMedia(n.input);
          break;
        case "rgb-transfer": {
          const baseTransfer = host.getRgbTransfers()[n.transfer];
          const hasGrain = (baseTransfer?.detail?.grain ?? 0) !== 0
            || (n.transferOverride?.detail?.grain ?? 0) !== 0;
          ok = n.contract?.temporal === "static" && !hasGrain && isSubtreeDrivenSolelyByMedia(n.input);
          break;
        }
        case "blur":
        case "border":
        case "shadow":
        case "spatial":
          ok = n.contract?.temporal === "static" && isSubtreeDrivenSolelyByMedia(n.input);
          break;
        case "dissolve":
          ok = n.contract?.temporal === "static"
            && isSubtreeDrivenSolelyByMedia(n.outgoing)
            && isSubtreeDrivenSolelyByMedia(n.incoming);
          break;
        case "alpha-mix":
          ok = n.contract?.temporal === "static"
            && (n.content === undefined || isSubtreeDrivenSolelyByMedia(n.content))
            && isSubtreeDrivenSolelyByMedia(n.effect)
            && isSubtreeDrivenSolelyByMedia(n.matte);
          break;
        case "path-mask":
          ok = n.contract?.temporal === "static";
          break;
        default:
          ok = false;
          break;
      }
      mediaDrivenSubtreeVisiting.delete(nodeId);
      mediaDrivenSubtreeCache.set(nodeId, ok);
      return ok;
    }

    function collectSubtreeMediaTokens(rootId: string, inst: SampleInstant): string {
      const tokens: string[] = [];
      const seen = new Set<string>();
      const df = activeDiscreteFrame(inst);
      const visit = (id: string): void => {
        if (seen.has(id)) return;
        seen.add(id);
        const n = compNodes[id];
        if (!n || !isNodeActive(id, df)) return;
        if (n.kind === "video") {
          const ve = videosById.get(n.sourceId);
          const hit = ve ? lookupVideoFrameSlot(ve, inst, nodeIsLinear(id)) : null;
          tokens.push(hit ? `${id}=${hit.contentToken}` : `${id}=vid-miss:${n.sourceId}@${instantCacheKey(inst)}`);
          return;
        }
        if (n.kind === "image") {
          tokens.push(`${id}=img:${n.url}`);
          return;
        }
        tokens.push(id);
        for (const cid of compositorChildIds(n)) visit(cid);
      };
      visit(rootId);
      return tokens.join(",");
    }

    function compositeContentToken(
      childId: string,
      inst: SampleInstant,
      q: { readonly region: PictureRect; readonly width: number; readonly height: number },
    ): string {
      const mediaSig = collectSubtreeMediaTokens(childId, inst);
      const subOv = getSubtreeOverrideSig(childId);
      const timeTag = isSubtreeDrivenSolelyByMedia(childId) ? "" : `@${instantCacheKey(inst)}`;
      return `sub:${compInstanceSeq}:${childId}${timeTag}@${q.width}x${q.height}@${q.region.x.toFixed(1)},${q.region.y.toFixed(1)},${q.region.width.toFixed(1)},${q.region.height.toFixed(1)}|m=${mediaSig}${subOv ? `|ov=${subOv}` : ""}`;
    }

    async function acquireInputSurfaceOrHandoff(
      childId: string,
      q: { readonly region: PictureRect; readonly width: number; readonly height: number },
      requiredFmt: OffscreenSurfaceFormat,
      density: number,
      inst: SampleInstant,
      requireOwnedCopy = false,
      mipmapped = false,
    ): Promise<CompositorSurface> {
      const childNode = compNodes[childId];
      if (childNode !== undefined && DIRECT_SURFACE_PRODUCER_KINDS.has(childNode.kind)) {
        const childSup = nodeSupport(childId, inst);
        const childTarget = rectIntersect(childSup, q.region);
        if (rectsApproxEqual(childTarget, q.region)) {
          const direct = await evalToSurface(childId, density, q.region, inst, false, mipmapped);
          if (!direct) {
            const empty = gpu.acquireSurface(q.width, q.height, q.region, requiredFmt, mipmapped);
            gpu.clearTarget(surfTarget(empty), [0, 0, 0, 0]);
            if (mipmapped && (empty.mipLevelCount ?? 1) > 1 && empty.tex) {
              gpu.flushPendingClear(empty.renderView ?? empty.view);
              gpu.generateMipmaps(empty.tex, empty.width, empty.height, requiredFmt, empty.mipLevelCount!, empty.renderView ?? undefined);
            }
            empty.contentToken = `empty:${q.width}x${q.height}`;
            return empty;
          }
          const directFmt = direct.format ?? OFFSCREEN_FORMAT;
          const fmtOk = requiredFmt === OFFSCREEN_FORMAT || directFmt === FLOAT16_FORMAT;
          const mipOk = !mipmapped || (direct.mipLevelCount ?? 1) > 1;
          const safeOwnership = !requireOwnedCopy || direct.pooled || direct.immutable === true;
          const subOv = getSubtreeOverrideSig(childId);
          const baseToken = direct.contentToken.length > 0
            ? (subOv ? `${direct.contentToken}|ov=${subOv}` : direct.contentToken)
            : compositeContentToken(childId, inst, q);
          if (
            safeOwnership
            && mipOk
            && !direct.externalSource
            && !direct.uvRot
            && direct.view != null
            && fmtOk
            && direct.width === q.width
            && direct.height === q.height
            && rectsApproxEqual(direct.region, q.region)
          ) {
            direct.contentToken = baseToken;
            gpu.stats.directSurfaceHandoffs += 1;
            return direct;
          }
          // Already evaluated `direct` — blit it once into a fresh pooled surface (ensures ownership & mipmap isolation).
          const inp = gpu.acquireSurface(q.width, q.height, q.region, requiredFmt, mipmapped);
          try {
            const inpTarget = surfTarget(inp);
            gpu.clearTarget(inpTarget, [0, 0, 0, 0]);
            gpu.drawQuad(
              inpTarget, q.region, q.width, q.height,
              direct.externalSource ? null : surfView(direct),
              direct.region, mat4Identity(), 1, null, 0,
              "over", null, direct.uvRot || 0, direct.externalSource || null,
            );
            if (mipmapped && (inp.mipLevelCount ?? 1) > 1 && inp.tex) {
              gpu.flushPendingClear(inp.renderView ?? inp.view);
              gpu.generateMipmaps(inp.tex, inp.width, inp.height, requiredFmt, inp.mipLevelCount!, inp.renderView ?? undefined);
            }
            inp.contentToken = `${baseToken}|blit:${q.width}x${q.height}@${q.region.x.toFixed(1)},${q.region.y.toFixed(1)},${q.region.width.toFixed(1)},${q.region.height.toFixed(1)}`;
            return inp;
          } catch (err) {
            gpu.releaseSurface(inp);
            throw err;
          } finally {
            gpu.releaseSurface(direct);
          }
        }
      }
      const inp = gpu.acquireSurface(q.width, q.height, q.region, requiredFmt, mipmapped);
      try {
        const inpTarget = surfTarget(inp);
        gpu.clearTarget(inpTarget, [0, 0, 0, 0]);
        await renderIntoTarget(childId, inpTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, inst);
        if (mipmapped && (inp.mipLevelCount ?? 1) > 1 && inp.tex) {
          gpu.flushPendingClear(inp.renderView ?? inp.view);
          gpu.generateMipmaps(inp.tex, inp.width, inp.height, requiredFmt, inp.mipLevelCount!, inp.renderView ?? undefined);
        }
        inp.contentToken = compositeContentToken(childId, inst, q);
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
      inst: SampleInstant = rootInstant,
      bypassShared = false,
      mipmapped = false,
    ): Promise<CompositorSurface | null> {
      signal?.throwIfAborted();
      const node = compNodes[nodeId];
      const df = activeDiscreteFrame(inst);
      if (!node || !isNodeActive(nodeId, df)) return null;
      const sup = nodeSupport(nodeId, inst);
      if (sup.width <= 0 || sup.height <= 0) return null;
      const target = requestedRegion ? rectIntersect(sup, requestedRegion) : sup;
      if (target.width <= 0 || target.height <= 0) return null;
      if (
        inst.shutterHost !== undefined && subframeInvariantCache !== null && isRuntimeSubframeInvariant(nodeId)
        && !(node.kind === "box" && node.blendMode && node.blendMode !== "normal")
      ) {
        return await acquireSubframeInvariantSurface(nodeId, density, inst, mipmapped);
      }
      if (!bypassShared && sharedNodeSet !== null && sharedNodeSet.has(nodeId) && dagUseCountFor(nodeId, inst) > 1) {
        const entry = await acquireSharedSurface(nodeId, density, inst, mipmapped);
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
        sampleInstant: SampleInstant,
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
        if (!curNode || !isNodeActive(curId, activeDiscreteFrame(sampleInstant))) return null;
        if (!nodeIsLinear(curId)) {
          if (curNode.kind === "image" && !curNode.picture) {
            const img = host.getImageBitmap(curId, curNode);
            return img && img.kind === "bitmap" && img.bitmap.width > 0 ? img.bitmap : null;
          }
          if (curNode.kind === "video") {
            const videoEntry = videosById.get(curNode.sourceId);
            const hit = videoEntry ? lookupVideoFrameSlot(videoEntry, sampleInstant, false) : null;
            if (!hit || !videoEntry || !hit.source || hit.planarYuv) return null;
            const activeInterp = hit.interpretation ?? videoEntry.interpretation;
            const packed = hit.packedAlpha ?? videoEntry.packedAlpha;
            if (
              !hit.secondarySource
              && !hit.secondaryPlanarYuv
              && !hit.gpuCacheKey
              && packed === undefined
              && media.videoNormalizationPlan(hit.origin, activeInterp, hit.source) === null
              && activeInterp?.picture?.alphaMode !== "premultiplied"
            ) {
              return hit.source as CanvasImageSource;
            }
          }
        }
        const surf = await evalToSurface(childId, inputDensity, null, sampleInstant);
        if (!surf) return null;
        try {
          return await media.surfaceToInputCanvas(ownerNodeId, inputKey, surf, signal, nodeIsLinear(childId));
        } finally {
          gpu.releaseSurface(surf);
        }
      }

      if (node.kind === "image") return media.getImageSurface(nodeId, node, nodeIsLinear(nodeId));
      if (node.kind === "video") return media.getVideoSurface(nodeId, node, inst, surfaceFormatFor(nodeId), nodeIsLinear(nodeId), mipmapped);
      if (node.kind === "canvas-leaf") {
        const leaf = rendersById.get(nodeId);
        const tm = leaf?.temporal ?? node.temporal;
        const isSeq = tm?.mode === "sequential";
        const effInstant = isSeq && inst.shutterHost !== undefined
          ? makeSampleInstant(inst.shutterHost.progFrameRat, clock)
          : inst;
        const seqKey = `${nodeId}@${effInstant.key}@${Math.round(density * 1000)}`;
        let res: CompositorSurface | null;
        if (isSeq && sequentialFrameResults.has(seqKey)) {
          const cachedSeq = sequentialFrameResults.get(seqKey)!.surf;
          res = cachedSeq ? { ...cachedSeq, pooled: false } : null;
        } else {
          if (isSeq) invalidateSequentialNodeCache(nodeId);
          const hasLeafInputs = Boolean(node.inputs && Object.keys(node.inputs).length > 0);
          const resolveAllInputsAt = async (sampleInst: SampleInstant): Promise<Map<string, CanvasImageSource> | null> => {
            if (!hasLeafInputs || !node.inputs) return null;
            const out = new Map<string, CanvasImageSource>();
            for (const [name, childId] of Object.entries(node.inputs)) {
              const src = await resolveCanvasInputSource(nodeId, childId, nodeId + ":" + name, density, sampleInst);
              if (src !== null) out.set(name, src);
            }
            return out;
          };
          const resolvedInputs = hasLeafInputs ? await resolveAllInputsAt(effInstant) : null;
          const rawRes = await leaves.renderCanvasLeaf(
            nodeId,
            node,
            effInstant,
            density,
            signal,
            resolvedInputs,
            isSeq && hasLeafInputs ? resolveAllInputsAt : undefined,
          );
          if (isSeq) {
            sequentialFrameResults.set(seqKey, { nodeId, surf: rawRes });
            res = rawRes ? { ...rawRes, pooled: false } : null;
          } else {
            res = rawRes;
          }
        }
        if (res && nodeIsLinear(nodeId)) {
          const lin = gpu.runColorSpaceConvertPass(res, "srgb-to-linear", FLOAT16_FORMAT);
          lin.contentToken = res.contentToken + "|lin";
          if (res.pooled) gpu.releaseSurface(res);
          return lin;
        }
        return res;
      }
      if (node.kind === "temporal") {
        const isShutter = node.semantics === "shutter";
        if (isShutter && inst.shutterHost !== undefined) {
          return await evalToSurface(node.input, density, requestedRegion, inst);
        }
        const schedule = temporalScheduleFor(node, inst);
        if (schedule.length <= 1) {
          return await evalToSurface(node.input, density, requestedRegion, schedule[0]!.instant);
        }
        if (isShutter && node.mode !== "max") {
          const hostInstant = inst;
          const hostDf = activeDiscreteFrame(hostInstant);
          if (tryCheckSpace3dShutterStationary(node.input, schedule, hostInstant, density)) {
            gpu.stats.temporalShutterBypassed += 1;
            return await evalToSurface(node.input, density, requestedRegion, hostInstant);
          }
          const analyzed = tryAnalyzeShutterTransformChain(node.input, hostDf);
          if (analyzed) {
            const evaluated: { readonly mat: Mat4; readonly op: number; readonly weight: number }[] = [];
            let chainOk = true;
            for (let i = 0; i < schedule.length; i++) {
              const ev = evalShutterTransformSample(analyzed.chain, schedule[i]!.instant);
              if (!ev) { chainOk = false; break; }
              evaluated.push({ mat: ev.mat, op: ev.op, weight: schedule[i]!.weight });
            }
            if (chainOk) {
              const baseSup = nodeSupport(analyzed.baseId, hostInstant);
              if (baseSup.width <= 0 || baseSup.height <= 0) return null;
              if (shutterChainIsStationary(baseSup, evaluated)) {
                gpu.stats.temporalShutterBypassed += 1;
                return await evalToSurface(node.input, density, requestedRegion, hostInstant);
              }
              let maxMag = 1;
              for (let i = 0; i < evaluated.length; i++) {
                if (evaluated[i]!.op <= 1e-5) continue;
                const mag = pictureMagnification(baseSup, evaluated[i]!.mat);
                if (mag > maxMag) maxMag = mag;
              }
              const baseDensity = Math.min(density * Math.min(MAX_RENDER_DENSITY, maxMag), gpu.maxTexSize / Math.max(1, Math.max(baseSup.width, baseSup.height)));
              const baseSurf = await evalToSurface(analyzed.baseId, Math.max(1e-3, baseDensity), null, hostInstant, true);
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
                const subOv = getSubtreeOverrideSig(nodeId);
                acc.contentToken = `tfast:${compInstanceSeq}:${nodeId}:${ownedBase.contentToken}@${instantCacheKey(inst)}@${q.width}x${q.height}${subOv ? `|ov=${subOv}` : ""}`;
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
        const acc = gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(nodeId));
        const sampleSurf = directInput ? null : gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(node.input));
        const accTarget = surfTarget(acc);
        const sampleTarget = sampleSurf ? surfTarget(sampleSurf) : null;
        const blend = node.mode === "max" ? "max" : "add";
        const maxScheduleWeight = node.mode === "max"
          ? (schedule.reduce((m, s) => (s.weight > m ? s.weight : m), 0) || 1)
          : 1;
        const prevInvCache = subframeInvariantCache;
        const localInvCache = isShutter ? new Map<string, { readonly surf: CompositorSurface } | null>() : null;
        subframeInvariantCache = localInvCache;
        try {
          gpu.clearTarget(accTarget, [0, 0, 0, 0]);
          for (const { instant: sampleInstant, weight } of schedule) {
            signal?.throwIfAborted();
            if (weight <= 0) continue;
            const sampleOpacity = node.mode === "max" ? (weight / maxScheduleWeight) : weight;
            if (directInput) {
              const s = await evalToSurface(node.input, density, q.region, sampleInstant);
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
              await renderIntoTarget(node.input, sampleTarget!, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, sampleInstant);
              gpu.drawQuad(accTarget, q.region, q.width, q.height, sampleSurf!.view!, q.region, mat4Identity(), sampleOpacity, null, 0, blend);
            }
          }
          const subOv = getSubtreeOverrideSig(nodeId);
          acc.contentToken = `temp:${compInstanceSeq}:${nodeId}@${instantCacheKey(inst)}@${q.width}x${q.height}|m=${collectSubtreeMediaTokens(nodeId, inst)}${subOv ? `|ov=${subOv}` : ""}`;
          return acc;
        } catch (err) {
          gpu.releaseSurface(acc);
          throw err;
        } finally {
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
            ? ((evalDynamic(innerId, innerNode, inst) as RgbTransferOverride | null) ?? null)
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
              await renderIntoTarget(innerNode.input, inpTarget, inp.region, inp.width, inp.height, mat4Identity(), 1, null, 0, density, inst);
              inp.contentToken = compositeContentToken(innerNode.input, inst, q);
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
          const directSurf = await evalToSurface(innerId, density, target, inst);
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
          await renderIntoTarget(node.input, inpTarget, inp.region, inp.width, inp.height, mat4Identity(), 1, null, 0, density, inst);
          inp.contentToken = compositeContentToken(node.input, inst, q);
          return gpu.runColorSpaceConvertPass(inp, node.direction, surfaceFormatFor(nodeId));
        } finally {
          gpu.releaseSurface(inp);
        }
      }
      if (node.kind === "rgb-transfer") {
        const evalOverride = (node.evaluate !== undefined || node.builtinEvaluator !== undefined)
          ? ((evalDynamic(nodeId, node, inst) as RgbTransferOverride | null) ?? null)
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
          const directSurf = await evalToSurface(sourceId, density, target, inst);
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
          await renderIntoTarget(sourceId, inpTarget, inp.region, inp.width, inp.height, mat4Identity(), 1, null, 0, density, inst);
          inp.contentToken = compositeContentToken(sourceId, inst, q);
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
        const radius = Math.max(0, node.radiusParam ? evalAnimatedParamOn<number>(host.timeEval, node, node.radiusParam, inst, node.radius) : node.radius);
        if (radius <= PICTURE_GAUSSIAN_BLUR.zeroEpsilon) {
          return await evalToSurface(node.input, density, target, inst);
        }
        const blurMargin = gaussianSupportMargin(radius);
        const workRegion = computeBlurWorkRegion({ sup, target, requestedRegion, blurMargin });
        const q = quantizeRegion(workRegion, density);
        const fmt = surfaceFormatFor(nodeId);
        const inpFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inp = await acquireInputSurfaceOrHandoff(node.input, q, inpFmt, density, inst);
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
            out.contentToken = `blur:${inp.contentToken}|r=${radius.toFixed(3)}|${bw}x${bh}|${fmt}`;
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
        const width = Math.max(0, node.widthParam ? evalAnimatedParamOn<number>(host.timeEval, node, node.widthParam, inst, node.width) : node.width);
        if (width <= 1e-6) {
          return await evalToSurface(node.input, density, target, inst);
        }
        const color = node.colorParam ? parseColorRgb(evalAnimatedParamOn(host.timeEval, node, node.colorParam, inst, null), node.color) : node.color;
        const q = quantizeRegion(target, density);
        const fmt = surfaceFormatFor(nodeId);
        const inpFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inp = await acquireInputSurfaceOrHandoff(node.input, q, inpFmt, density, inst);
        const out = gpu.acquireSurface(q.width, q.height, q.region, fmt);
        try {
          const bRef = node.fitToInput ? nodeSupport(node.input, inst) : node.reference;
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
          out.contentToken = `border:${inp.contentToken}|w=${width.toFixed(3)}|c=${color[0].toFixed(3)},${color[1].toFixed(3)},${color[2].toFixed(3)}|${q.width}x${q.height}|${fmt}`;
          return out;
        } catch (err) {
          gpu.releaseSurface(out);
          throw err;
        } finally {
          gpu.releaseSurface(inp);
        }
      }
      if (node.kind === "shadow") {
        const color = node.colorParam ? parseColorRgb(evalAnimatedParamOn(host.timeEval, node, node.colorParam, inst, null), node.color) : node.color;
        const rawOp = node.opacityParam
          ? evalAnimatedParamOn<number>(host.timeEval, node, node.opacityParam, inst, node.opacity) * (node.opacityScale ?? 1)
          : node.opacity;
        const shadowOpacity = Math.max(0, Math.min(1, rawOp));
        if (shadowOpacity <= 1e-6) {
          return await evalToSurface(node.input, density, target, inst);
        }
        let ox = node.offset[0], oy = node.offset[1];
        if (node.offsetParam) {
          const v = evalAnimatedParamOn<readonly [number, number]>(host.timeEval, node, node.offsetParam, inst, node.offset);
          if (Array.isArray(v)) { ox = v[0]; oy = v[1]; }
        }
        if (node.offsetXParam) ox = evalAnimatedParamOn<number>(host.timeEval, node, node.offsetXParam, inst, ox);
        if (node.offsetYParam) oy = evalAnimatedParamOn<number>(host.timeEval, node, node.offsetYParam, inst, oy);
        const blur = Math.max(0, node.blurParam ? evalAnimatedParamOn<number>(host.timeEval, node, node.blurParam, inst, node.blur) : node.blur);
        const blurMargin = gaussianSupportMargin(blur);
        const inputSup = nodeSupport(node.input, inst);
        const workRegion = computeShadowWorkRegion({ sup, inputSup, target, requestedRegion, offsetX: ox, offsetY: oy, blurMargin });
        const q = quantizeRegion(workRegion, density);
        const blurScale = blur > PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx
          ? 0.25
          : blur > PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx ? 0.5 : 1;
        const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.width * blurScale)));
        const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(q.height * blurScale)));
        const fmt = surfaceFormatFor(nodeId);
        const inpFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inp = await acquireInputSurfaceOrHandoff(node.input, q, inpFmt, density, inst);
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
          out.contentToken = `shadow:${inp.contentToken}|b=${blur.toFixed(3)}|o=${shadowOpacity.toFixed(3)}|off=${ox.toFixed(2)},${oy.toFixed(2)}|c=${color[0].toFixed(3)},${color[1].toFixed(3)},${color[2].toFixed(3)}|${q.width}x${q.height}|${fmt}`;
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
        let progress: number;
        if (node.progressParam) {
          const v = evalAnimatedParamOn<number>(host.timeEval, node, node.progressParam, inst, node.progress ?? 1);
          progress = Math.max(0, Math.min(1, typeof v === "number" && Number.isFinite(v) ? v : (node.progress ?? 1)));
        } else if (typeof node.progress === "number") {
          progress = Math.max(0, Math.min(1, node.progress));
        } else {
          const ctrlName = node.progressControl ?? "progress";
          const tRat = host.timeEval.readControlTimeRat(node.controls, ctrlName, inst);
          const durRat = node.duration !== undefined ? exactTemporalRational(node.duration) : rational(1n);
          const rawP = durRat.numerator > 0n
            ? Math.max(0, Math.min(1, rationalToNumber(divideRational(tRat, durRat))))
            : 1;
          progress = evalDissolveEasing(rawP, node.easing ?? "linear");
        }
        if (progress <= 1e-6) {
          return await evalToSurface(node.outgoing, density, target, inst);
        }
        if (progress >= 1 - 1e-6) {
          return await evalToSurface(node.incoming, density, target, inst);
        }
        const q = quantizeRegion(target, density);
        const fmt = surfaceFormatFor(nodeId);
        const outFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.outgoing) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inFmt: OffscreenSurfaceFormat = (surfaceFormatFor(node.incoming) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        let outSurf: CompositorSurface | null = null;
        let inSurf: CompositorSurface | null = null;
        let res: CompositorSurface | null = null;
        try {
          outSurf = await acquireInputSurfaceOrHandoff(node.outgoing, q, outFmt, density, inst);
          inSurf = await acquireInputSurfaceOrHandoff(node.incoming, q, inFmt, density, inst);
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
          res.contentToken = `diss:${outSurf.contentToken}\0${inSurf.contentToken}|p=${progress.toFixed(5)}|${q.width}x${q.height}|${fmt}`;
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
        const { feather, opacity: matteOp } = evalMatteControl(node, inst);
        const hasContent = node.content !== undefined;
        if (matteOp <= 1e-6) {
          if (node.invert) return await evalToSurface(node.effect, density, target, inst);
          return hasContent ? await evalToSurface(node.content!, density, target, inst) : null;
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
            contentSurf = await acquireInputSurfaceOrHandoff(node.content!, q, contentFmt, density, inst);
          }
          effectSurf = await acquireInputSurfaceOrHandoff(node.effect, q, effectFmt, density, inst);
          rawMatteSurf = await acquireInputSurfaceOrHandoff(node.matte, q, matteFmt, density, inst);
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
          out.contentToken = `amix:${contentSurf?.contentToken ?? ""}\0${effectSurf.contentToken}\0${rawMatteSurf.contentToken}|f=${feather.toFixed(3)}|o=${matteOp.toFixed(3)}|${node.mode ?? "alpha"}|${node.invert ? 1 : 0}|${q.width}x${q.height}|${fmt}`;
          return out;
        } finally {
          if (preparedMatte && preparedMatte.owned) gpu.releaseSurface(preparedMatte.surf);
          if (contentSurf) gpu.releaseSurface(contentSurf);
          if (effectSurf) gpu.releaseSurface(effectSurf);
          if (rawMatteSurf) gpu.releaseSurface(rawMatteSurf);
        }
      }
      if (node.kind === "path-mask") {
        return leaves.rasterizePathMask(nodeId, node, quantizeRegion(target, density), density, inst);
      }
      if (node.kind === "shader") {
        const hasFeedback = node.feedback !== undefined;
        const effInst = hasFeedback && inst.shutterHost !== undefined
          ? makeSampleInstant(inst.shutterHost.progFrameRat, clock)
          : inst;
        const rootEv = evalDynamic(nodeId, node, effInst) as ShaderDynamicResult | null;
        const rootSp = rootEv?.spatial ?? {};
        const inputIds = Object.values(node.inputs);
        const tapEntries = node.temporalInputs !== undefined ? Object.entries(node.temporalInputs) : [];
        const aovEntries = node.aovInputs !== undefined ? Object.entries(node.aovInputs) : [];
        const multiSampledInputNames = new Set<string>();
        for (const [, tap] of tapEntries) {
          multiSampledInputNames.add(tap.input);
        }
        for (const [, aov] of aovEntries) {
          if (aov.kind === "motion") {
            multiSampledInputNames.add(aov.input);
          } else if (aov.kind === "motion-pair") {
            multiSampledInputNames.add(aov.from);
            multiSampledInputNames.add(aov.to);
          }
        }

        let baseRegion: PictureRect;
        let neighborUnion: PictureRect | null = null;
        if (hasFeedback) {
          baseRegion = node.reference;
        } else {
          const supportRects: PictureRect[] = [];
          for (const cid of inputIds) supportRects.push(nodeSupport(cid, effInst));
          for (const [, tap] of tapEntries) {
            const childId = node.inputs[tap.input]!;
            const tapInst = computeShaderTemporalTapInstant({ tap, center: effInst, maxProgFrame, clock });
            if (tapInst !== null) supportRects.push(nodeSupport(childId, tapInst));
          }
          baseRegion = supportRects.length === 0 ? node.reference : rectUnion(supportRects);
          if (rootSp.includeReference) baseRegion = rectUnion([baseRegion, node.reference]);
          const motionAovs = aovEntries.filter(([, a]) => a.kind === "motion");
          if (motionAovs.length > 0) {
            const nbrs = computeMotionNeighborInstants({ center: effInst, maxProgFrame, clock });
            const nbrRects: PictureRect[] = [];
            for (const [, aov] of motionAovs) {
              if (aov.kind !== "motion") continue;
              const childId = node.inputs[aov.input];
              if (childId === undefined) continue;
              const dir = aov.direction ?? DEFAULT_MOTION_AOV_DIRECTION;
              if ((dir === "backward" || dir === "centered") && nbrs.prev !== null) {
                nbrRects.push(nodeSupport(childId, nbrs.prev));
              }
              if ((dir === "forward" || dir === "centered") && nbrs.next !== null) {
                nbrRects.push(nodeSupport(childId, nbrs.next));
              }
            }
            if (nbrRects.length > 0) neighborUnion = rectUnion(nbrRects);
          }
        }
        if (baseRegion.width <= 0 || baseRegion.height <= 0) return null;
        let currentRegion = baseRegion;
        for (const pass of node.passes) if (pass.outset) currentRegion = rectExpand(currentRegion, pass.outset);
        if (rootSp.outset) currentRegion = rectExpand(currentRegion, rootSp.outset);
        const clipRect = computeSpatialClip(node.reference, rootSp.clip, rootSp.clipInset);
        if (clipRect) currentRegion = rectIntersect(currentRegion, clipRect);
        if (currentRegion.width <= 0 || currentRegion.height <= 0) return null;
        const { outputRegion, workRegion } = computeShaderWorkRegion({
          baseRegion,
          currentRegion,
          neighborUnion,
          requestedRegion,
          inputMargin: node.inputMargin,
          hasFeedback,
        });
        if (outputRegion.width <= 0 || outputRegion.height <= 0) return null;

        const qFull = quantizeRegion(outputRegion, density);
        const qWork = workRegion === outputRegion || rectsApproxEqual(workRegion, outputRegion)
          ? qFull
          : quantizeRegion(workRegion, density);
        const nodeFmt = surfaceFormatFor(nodeId);
        const frameDurationSec = state.frameRate.denominator / Math.max(1, state.frameRate.numerator);

        // Resolve unambiguous active upstream video source at `sampleDf` for analytic `u_source_velocity`
        // (skips inactive sibling clips under an adjust-layer box).
        const resolvePrimaryVideoSourceId = (sampleDf: number): string | null => {
          if (node.sourceTime !== undefined || inputIds.length === 0) return null;
          let foundVideoId: string | null = null;
          let ambiguous = false;
          const seenVel = new Set<string>();
          const findVid = (cid: string): void => {
            if (ambiguous || seenVel.has(cid)) return;
            seenVel.add(cid);
            if (!isNodeActive(cid, sampleDf)) return;
            const cn = compNodes[cid];
            if (!cn) return;
            if (cn.kind === "video") {
              if (foundVideoId === null) foundVideoId = cn.sourceId;
              else if (foundVideoId !== cn.sourceId) ambiguous = true;
              return;
            }
            for (const sub of compositorChildIds(cn)) findVid(sub);
          };
          for (const cid of inputIds) findVid(cid);
          return ambiguous ? null : foundVideoId;
        };

        const mipmappedSources = new Set<string>();
        for (const pass of node.passes) {
          if (pass.mipmapped === true) mipmappedSources.add(pass.id);
          if (pass.samplers !== undefined) {
            for (const [bindingName, samplerSpec] of Object.entries(pass.samplers)) {
              if (samplerSpec.filter === "mipmap-linear") {
                const srcKey = pass.inputs[bindingName];
                if (srcKey !== undefined) mipmappedSources.add(srcKey);
              }
            }
          }
        }

        const feedbackSourcePrec = new Map<string, OffscreenSurfaceFormat>();
        if (node.feedback !== undefined) {
          for (const spec of Object.values(node.feedback.buffers)) {
            const want = spec.precision === "rgba8" ? OFFSCREEN_FORMAT : FLOAT16_FORMAT;
            if (feedbackSourcePrec.get(spec.source) !== FLOAT16_FORMAT) {
              feedbackSourcePrec.set(spec.source, want);
            }
          }
        }

        const lastUsePass = new Map<string, number>();
        for (let pIdx = 0; pIdx < node.passes.length; pIdx++) {
          const pass = node.passes[pIdx]!;
          for (const sourceKey of Object.values(pass.inputs)) {
            lastUsePass.set(sourceKey, pIdx);
          }
        }
        if (node.feedback !== undefined) {
          for (const spec of Object.values(node.feedback.buffers)) {
            lastUsePass.set(spec.source, node.passes.length);
          }
        }

        const runShaderStep = async (
          stepInst: SampleInstant,
          stepPf: number,
          isTargetStep: boolean,
          clipOriginPf: number,
          feedbackSurfaces: ReadonlyMap<string, CompositorSurface> | null,
        ): Promise<CompositorSurface | null> => {
          const ev = stepInst === effInst ? rootEv : (evalDynamic(nodeId, node, stepInst) as ShaderDynamicResult | null);
          const pf = stepInst.progFrame;
          const tSec = rationalToNumber(stepInst.timeRat);
          const sourceTimeSec = node.sourceTime !== undefined
            ? (host.timeEval.readSourceTimeSec(node.sourceTime, stepInst) ?? tSec)
            : tSec;
          let sourceVelocity = 1;
          if (node.sourceTime !== undefined) {
            sourceVelocity = host.timeEval.readSourceTimeVelocity(node.sourceTime, stepInst) ?? 1;
          } else {
            const activeVideoSourceId = resolvePrimaryVideoSourceId(activeDiscreteFrame(stepInst));
            if (activeVideoSourceId !== null) {
              const ve = videosById.get(activeVideoSourceId);
              if (ve?.sourceTime !== undefined) {
                sourceVelocity = host.timeEval.evalTimeMapVelocityAtInstant(ve.sourceTime, stepInst) ?? 1;
              }
            }
          }

          const resolvedTaps: readonly { readonly name: string; readonly childId: string; readonly tapInst: SampleInstant | null }[] =
            tapEntries.map(([tapName, tap]) => {
              const childId = node.inputs[tap.input]!;
              return {
                name: tapName,
                childId,
                tapInst: computeShaderTemporalTapInstant({ tap, center: stepInst, maxProgFrame, clock }),
              };
            });

          const buffers = new Map<string, CompositorSurface>();
          const ownedBuffers = new Set<CompositorSurface>();
          const aovReleases: (() => void)[] = [];
          const depthSpaceByAovName = new Map<string, string | null>();
          const registeredDepthKeys = new Map<string, string>();
          if (feedbackSurfaces !== null) {
            for (const [fbName, fbSurf] of feedbackSurfaces) {
              buffers.set(fbName, fbSurf);
            }
          }

          try {
            // Pre-register on-demand analytical 3D depth requests before evaluating inputs so `space-3d`
            // emits color + depth in one pass with zero overhead when no depth AOV is requested.
            for (const [aovName, aov] of aovEntries) {
              if (aov.kind !== "depth") continue;
              const childId = node.inputs[aov.input];
              const space3dId = childId !== undefined ? findSpace3dNodeId(childId, stepInst) : null;
              depthSpaceByAovName.set(aovName, space3dId);
              if (space3dId !== null) {
                const dKey = depthNodeKey(space3dId, stepInst, density);
                if (!registeredDepthKeys.has(space3dId) && !requestedDepthNodes.has(dKey)) {
                  requestedDepthNodes.set(dKey, null);
                  registeredDepthKeys.set(space3dId, dKey);
                }
              }
            }

            const inputTokenParts: string[] = [];
            for (const [inputName, childId] of Object.entries(node.inputs)) {
              const needsMip = mipmappedSources.has(inputName);
              const inputFmt = surfaceFormatFor(childId);
              const needOwned = !isTargetStep || multiSampledInputNames.has(inputName);
              let surf: CompositorSurface;
              if (!isNodeActive(childId, activeDiscreteFrame(stepInst))) {
                surf = gpu.acquireSurface(qWork.width, qWork.height, qWork.region, inputFmt, needsMip);
                gpu.clearTarget(surfTarget(surf), [0, 0, 0, 0]);
                if (needsMip && (surf.mipLevelCount ?? 1) > 1 && surf.tex) {
                  gpu.flushPendingClear(surf.renderView ?? surf.view);
                  gpu.generateMipmaps(surf.tex, surf.width, surf.height, inputFmt, surf.mipLevelCount!, surf.renderView ?? undefined);
                }
                surf.contentToken = `empty:${qWork.width}x${qWork.height}`;
              } else {
                surf = await acquireInputSurfaceOrHandoff(childId, qWork, inputFmt, density, stepInst, needOwned, needsMip);
              }
              inputTokenParts.push(`${inputName}=${surf.contentToken}`);
              buffers.set(inputName, surf);
              ownedBuffers.add(surf);
            }
            if (resolvedTaps.length > 0) {
              const prevInvCache = subframeInvariantCache;
              subframeInvariantCache = null;
              try {
                for (const tap of resolvedTaps) {
                  const needsMip = mipmappedSources.has(tap.name);
                  const tapFmt = surfaceFormatFor(tap.childId);
                  let surf: CompositorSurface;
                  if (tap.tapInst === null || !isNodeActive(tap.childId, activeDiscreteFrame(tap.tapInst))) {
                    surf = gpu.acquireSurface(qWork.width, qWork.height, qWork.region, tapFmt, needsMip);
                    gpu.clearTarget(surfTarget(surf), [0, 0, 0, 0]);
                    if (needsMip && (surf.mipLevelCount ?? 1) > 1 && surf.tex) {
                      gpu.flushPendingClear(surf.renderView ?? surf.view);
                      gpu.generateMipmaps(surf.tex, surf.width, surf.height, tapFmt, surf.mipLevelCount!, surf.renderView ?? undefined);
                    }
                    surf.contentToken = `empty:${qWork.width}x${qWork.height}`;
                  } else {
                    surf = await acquireInputSurfaceOrHandoff(tap.childId, qWork, tapFmt, density, tap.tapInst, true, needsMip);
                  }
                  inputTokenParts.push(`${tap.name}=${surf.contentToken}`);
                  buffers.set(tap.name, surf);
                  ownedBuffers.add(surf);
                }
              } finally {
                subframeInvariantCache = prevInvCache;
              }
            }

            if (aovEntries.length > 0) {
              const resolvedDepthBySpaceId = new Map<string, CompositorSurface>();
              const motionNeighborsByInput = new Map<string, { prevSurf: CompositorSurface | null; nextSurf: CompositorSurface | null; prevFetched: boolean; nextFetched: boolean }>();
              const aovNeighbors = aovEntries.some(([, a]) => a.kind === "motion")
                ? computeMotionNeighborInstants({ center: stepInst, maxProgFrame, clock })
                : null;
              const getMotionNeighbor = async (inputName: string, side: "prev" | "next"): Promise<CompositorSurface | null> => {
                let rec = motionNeighborsByInput.get(inputName);
                if (!rec) {
                  rec = { prevSurf: null, nextSurf: null, prevFetched: false, nextFetched: false };
                  motionNeighborsByInput.set(inputName, rec);
                }
                if (side === "prev" && rec.prevFetched) return rec.prevSurf;
                if (side === "next" && rec.nextFetched) return rec.nextSurf;
                const nbrInst = side === "prev" ? aovNeighbors?.prev ?? null : aovNeighbors?.next ?? null;
                const childId = node.inputs[inputName]!;
                let surf: CompositorSurface | null = null;
                if (nbrInst !== null && isNodeActive(childId, activeDiscreteFrame(nbrInst))) {
                  const prevInvCache = subframeInvariantCache;
                  subframeInvariantCache = null;
                  try {
                    surf = await acquireInputSurfaceOrHandoff(childId, qWork, surfaceFormatFor(childId), density, nbrInst, true, false);
                  } finally {
                    subframeInvariantCache = prevInvCache;
                  }
                  ownedBuffers.add(surf);
                }
                if (side === "prev") {
                  rec.prevSurf = surf;
                  rec.prevFetched = true;
                } else {
                  rec.nextSurf = surf;
                  rec.nextFetched = true;
                }
                return surf;
              };

              const shaderLinear = nodeIsLinear(nodeId);
              const unitRect: PictureRect = { x: 0, y: 0, width: 1, height: 1 };
              for (const [aovName, aov] of aovEntries) {
                if (aov.kind === "depth") {
                  const space3dId = depthSpaceByAovName.get(aovName) ?? null;
                  if (space3dId === null) {
                    buffers.set(aovName, makeEmptyAovSurface(qWork.region));
                    continue;
                  }
                  let depthSurf = resolvedDepthBySpaceId.get(space3dId) ?? null;
                  if (depthSurf === null) {
                    const dKey = registeredDepthKeys.get(space3dId) ?? depthNodeKey(space3dId, stepInst, density);
                    let rawDepth = requestedDepthNodes.get(dKey) ?? null;
                    if (registeredDepthKeys.delete(space3dId)) {
                      requestedDepthNodes.delete(dKey);
                    }
                    if (rawDepth === null) {
                      const s3dNode = compNodes[space3dId];
                      if (s3dNode && s3dNode.kind === "space-3d" && isNodeActive(space3dId, activeDiscreteFrame(stepInst))) {
                        const s3dEv = evalDynamic(space3dId, s3dNode, stepInst) as Space3dEvaluation | null;
                        const s3dFull = quantizeRegion(s3dNode.reference, density);
                        const discardedColor = await renderSpace3dNode({
                          gpu,
                          nodeId: space3dId,
                          node: s3dNode,
                          ev: s3dEv,
                          qFull: s3dFull,
                          nodeFmt: surfaceFormatFor(space3dId),
                          density,
                          instant: stepInst,
                          bspCache: space3dBspCache,
                          evalChildSurface: (cid, texDensity, ci) => evalToSurface(cid, texDensity, null, ci, false, true),
                          materializeExternalSurface: surf => media.materializeExternalSurface(surf, true),
                          onDepthSurface: d => { rawDepth = d; },
                        });
                        gpu.releaseSurface(discardedColor);
                      }
                    }
                    if (rawDepth === null) {
                      depthSurf = makeEmptyAovSurface(qWork.region);
                    } else {
                      if (rawDepth.width !== qWork.width || rawDepth.height !== qWork.height || !rectsApproxEqual(rawDepth.region, qWork.region)) {
                        const aligned = gpu.acquireSurface(qWork.width, qWork.height, qWork.region, FLOAT16_FORMAT);
                        try {
                          const aTarget = surfTarget(aligned);
                          gpu.clearTarget(aTarget, [0, 0, 0, 0]);
                          gpu.flushPendingClear(rawDepth.view);
                          // Depth AOV must resample with nearest filtering to avoid phantom mid-air depth values across edges.
                          gpu.drawQuad(aTarget, qWork.region, qWork.width, qWork.height, rawDepth.view!, rawDepth.region, mat4Identity(), 1, null, 0, "none", null, 0, null, true);
                          aligned.contentToken = `${rawDepth.contentToken}|align:${qWork.width}x${qWork.height}`;
                        } catch (err) {
                          gpu.releaseSurface(aligned);
                          gpu.releaseSurface(rawDepth);
                          throw err;
                        }
                        gpu.releaseSurface(rawDepth);
                        rawDepth = aligned;
                      }
                      ownedBuffers.add(rawDepth);
                      depthSurf = rawDepth;
                    }
                    resolvedDepthBySpaceId.set(space3dId, depthSurf);
                  }
                  buffers.set(aovName, depthSurf);
                } else if (aov.kind === "motion-pair") {
                  const surfA = buffers.get(aov.from)!;
                  const surfB = buffers.get(aov.to)!;
                  const tokA = surfA.contentToken;
                  const tokB = surfB.contentToken;
                  const pairKey = tokA.length > 0 && tokB.length > 0
                    ? `aovPair:${tokA}\0${tokB}:${surfA.width}x${surfA.height}:${shaderLinear ? 1 : 0}`
                    : null;
                  const handle = opticalFlow.computeFlowAov({ cacheKey: pairKey, surfA, surfB, isLinear: shaderLinear });
                  aovReleases.push(handle.release);
                  buffers.set(aovName, handle.flowSurf);
                  if (aov.cut !== undefined) buffers.set(aov.cut, handle.cutSurf);
                } else {
                  const currSurf = buffers.get(aov.input)!;
                  const direction = aov.direction ?? DEFAULT_MOTION_AOV_DIRECTION;
                  const inputLinear = nodeIsLinear(node.inputs[aov.input]!);
                  if (direction === "forward") {
                    const nextSurf = await getMotionNeighbor(aov.input, "next");
                    if (!nextSurf) {
                      buffers.set(aovName, makeEmptyAovSurface(qWork.region));
                      if (aov.cut !== undefined) buffers.set(aov.cut, makeEmptyAovSurface(unitRect));
                    } else {
                      const cTok = currSurf.contentToken;
                      const nTok = nextSurf.contentToken;
                      const fwdKey = cTok.length > 0 && nTok.length > 0
                        ? `pmb:${cTok}\0${nTok}:${currSurf.width}x${currSurf.height}:${inputLinear ? 1 : 0}`
                        : null;
                      const handle = opticalFlow.computeFlowAov({ cacheKey: fwdKey, surfA: currSurf, surfB: nextSurf, isLinear: inputLinear });
                      aovReleases.push(handle.release);
                      buffers.set(aovName, handle.flowSurf);
                      if (aov.cut !== undefined) buffers.set(aov.cut, handle.cutSurf);
                    }
                  } else if (direction === "backward") {
                    const prevSurf = await getMotionNeighbor(aov.input, "prev");
                    if (!prevSurf) {
                      buffers.set(aovName, makeEmptyAovSurface(qWork.region));
                      if (aov.cut !== undefined) buffers.set(aov.cut, makeEmptyAovSurface(unitRect));
                    } else {
                      const pTok = prevSurf.contentToken;
                      const cTok = currSurf.contentToken;
                      const bwdKey = pTok.length > 0 && cTok.length > 0
                        ? `pmb:${pTok}\0${cTok}:${currSurf.width}x${currSurf.height}:${inputLinear ? 1 : 0}`
                        : null;
                      const handle = opticalFlow.computeFlowAov({ cacheKey: bwdKey, surfA: prevSurf, surfB: currSurf, isLinear: inputLinear });
                      aovReleases.push(handle.release);
                      buffers.set(aovName, handle.flowSurf);
                      if (aov.cut !== undefined) buffers.set(aov.cut, handle.cutSurf);
                    }
                  } else {
                    const readScalarUniform = (name: string, fallback: number): number => {
                      const raw = ev?.uniforms?.[name];
                      return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
                    };
                    let velocityScale = aov.velocityScaleMultiplier ?? 1;
                    if (aov.velocityScaleUniforms !== undefined) {
                      for (const uName of aov.velocityScaleUniforms) {
                        velocityScale *= Math.max(0, readScalarUniform(uName, 1));
                      }
                    }
                    const maxRadiusPx = aov.maxRadiusUniform !== undefined
                      ? Math.max(0, readScalarUniform(aov.maxRadiusUniform, 1e6))
                      : 1e6;
                    if (velocityScale <= 1e-4 || maxRadiusPx <= 0.1) {
                      buffers.set(aovName, makeEmptyAovSurface(qWork.region));
                      if (aov.neighborMax !== undefined) buffers.set(aov.neighborMax, makeEmptyAovSurface(qWork.region));
                      if (aov.cut !== undefined) buffers.set(aov.cut, makeEmptyAovSurface(unitRect));
                    } else {
                      const prevSurf = await getMotionNeighbor(aov.input, "prev");
                      const nextSurf = await getMotionNeighbor(aov.input, "next");
                      const handle = opticalFlow.computeCenteredVelocityAov({
                        currSurf,
                        prevSurf,
                        nextSurf,
                        isLinear: inputLinear,
                        needCut: aov.cut !== undefined,
                        needNeighborMax: aov.neighborMax !== undefined,
                        velocityScale,
                        maxRadiusPx,
                      });
                      aovReleases.push(handle.release);
                      buffers.set(aovName, handle.flowSurf);
                      if (aov.neighborMax !== undefined) {
                        buffers.set(aov.neighborMax, handle.neighborMaxSurf ?? makeEmptyAovSurface(qWork.region));
                      }
                      if (aov.cut !== undefined) buffers.set(aov.cut, handle.cutSurf);
                    }
                  }
                }
              }
            }

            let spatialVelComputed = false;
            let spatialVelX = 0;
            let spatialVelY = 0;
            const ensureSpatialVelocity = (): void => {
              if (spatialVelComputed) return;
              spatialVelComputed = true;
              const halfRat = rational(1n, 2n);
              let minBound = 0;
              let maxBound = maxProgFrame;
              const nodeSpans = state.document.spans[nodeId];
              if (nodeSpans !== undefined) {
                const curDf = activeDiscreteFrame(stepInst);
                for (let si = 0; si < nodeSpans.length; si++) {
                  const sp = nodeSpans[si]!;
                  if (curDf >= sp.startFrame && curDf < sp.endFrameExclusive) {
                    minBound = Math.max(minBound, sp.startFrame);
                    maxBound = Math.min(maxBound, Math.max(sp.startFrame, sp.endFrameExclusive - 1));
                    break;
                  }
                }
              }
              const minRat = rational(BigInt(minBound), 1n);
              const maxRat = rational(BigInt(maxBound), 1n);
              let prevRat = subtractRational(stepInst.progFrameRat, halfRat);
              if (compareRational(prevRat, minRat) < 0) prevRat = minRat;
              let nextRat = addRational(stepInst.progFrameRat, halfRat);
              if (compareRational(nextRat, maxRat) > 0) nextRat = maxRat;
              const centerAt = (sample: SampleInstant): readonly [number, number] | null => {
                let r = inputIds.length === 0 ? node.reference : rectUnion(inputIds.map(cid => nodeSupport(cid, sample)));
                if (r.width <= 0 || r.height <= 0) return null;
                const sampleEv = evalDynamic(nodeId, node, sample) as ShaderDynamicResult | null;
                if (sampleEv?.spatial?.transform) r = projectPicture(r, sampleEv.spatial.transform);
                return [r.x + r.width * 0.5, r.y + r.height * 0.5];
              };
              let p0Inst = makeSampleInstant(prevRat, clock);
              let p1Inst = makeSampleInstant(nextRat, clock);
              let c0 = centerAt(p0Inst);
              let c1 = centerAt(p1Inst);
              if (c0 === null && c1 !== null) {
                p0Inst = stepInst;
                c0 = centerAt(stepInst);
              } else if (c1 === null && c0 !== null) {
                p1Inst = stepInst;
                c1 = centerAt(stepInst);
              }
              const dtSec = rationalToNumber(p1Inst.timeRat) - rationalToNumber(p0Inst.timeRat);
              if (dtSec > 1e-6 && c0 !== null && c1 !== null) {
                spatialVelX = (c1[0] - c0[0]) / dtSec;
                spatialVelY = (c1[1] - c0[1]) / dtSec;
              }
            };

            let lastSurf: CompositorSurface | null = null;
            const lastPassIdx = node.passes.length - 1;
            for (let pIdx = 0; pIdx < node.passes.length; pIdx++) {
              const pass = node.passes[pIdx]!;
              const passScale = pass.scale ?? 1;
              const passW = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qWork.width * passScale)));
              const passH = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qWork.height * passScale)));
              const fbFmt = feedbackSourcePrec.get(pass.id);
              const passFmt: OffscreenSurfaceFormat = pass.precision === "rgba16f"
                ? FLOAT16_FORMAT
                : pass.precision === "rgba8"
                  ? OFFSCREEN_FORMAT
                  : fbFmt !== undefined
                    ? fbFmt
                    : (node.precision === "rgba16f" || (pIdx === lastPassIdx && nodeFmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
              const passMipmapped = pass.mipmapped === true || mipmappedSources.has(pass.id) || (pIdx === lastPassIdx && isTargetStep && mipmapped);
              const outSurf = gpu.acquireSurface(passW, passH, qWork.region, passFmt, passMipmapped, pass.kind === "compute");
              ownedBuffers.add(outSurf);

              const fillBuiltins = (): void => {
                gpu.customBuiltinsU[0] = qWork.region.x; gpu.customBuiltinsU[1] = qWork.region.y;
                gpu.customBuiltinsU[2] = qWork.region.width; gpu.customBuiltinsU[3] = qWork.region.height;
                gpu.customBuiltinsU[4] = node.reference.x; gpu.customBuiltinsU[5] = node.reference.y;
                gpu.customBuiltinsU[6] = node.reference.width; gpu.customBuiltinsU[7] = node.reference.height;
                gpu.customBuiltinsU[8] = passW; gpu.customBuiltinsU[9] = passH;
                gpu.customBuiltinsU[10] = density * passScale;
                gpu.customBuiltinsU[11] = inputIds.length === 0 ? sourceTimeSec : tSec;
                gpu.customBuiltinsU[12] = pf;
                gpu.customBuiltinsU[13] = sourceTimeSec;
                gpu.customBuiltinsU[14] = sourceVelocity;
                gpu.customBuiltinsU[15] = frameDurationSec;
                gpu.customBuiltinsU[16] = spatialVelX;
                gpu.customBuiltinsU[17] = spatialVelY;
                gpu.customBuiltinsU[18] = nodeIsLinear(nodeId) ? 1 : 0;
                gpu.customBuiltinsU[19] = policy?.motionBlurSamplesCap !== undefined
                  ? 0
                  : (comp.quality === "draft" ? 0 : comp.quality === "high" ? 2 : 1);
              };

              if (pass.kind === "compute") {
                const entry = await passes.ensureCustomComputePipeline(
                  pass.shader,
                  pass.inputs,
                  passFmt,
                  { nodeId, passId: pass.id },
                  pass.samplers,
                  pass.workgroupSize,
                );
                if (entry.usesSpatialVelocity) ensureSpatialVelocity();
                fillBuiltins();

                const executeComputePass = (): void => {
                  const bBinding = gpu.writeUniformFloats(gpu.customBuiltinsU);
                  const bg0Entries: GpuBindGroupEntry[] = [
                    { binding: 0, resource: bBinding },
                    { binding: 1, resource: gpu.linearSampler },
                    { binding: 2, resource: outSurf.renderView ?? outSurf.view! },
                  ];
                  for (let idx = 0; idx < entry.sortedNames.length; idx++) {
                    const bindingName = entry.sortedNames[idx]!;
                    const sourceKey = pass.inputs[bindingName]!;
                    const src = buffers.get(sourceKey);
                    if (!src) throw new Error("Missing shader compute pass input " + sourceKey);
                    gpu.flushPendingClear(src.renderView ?? src.view);
                    bg0Entries.push({ binding: 3 + idx, resource: src.view! });
                  }
                  for (let sIdx = 0; sIdx < entry.sortedSamplerNames.length; sIdx++) {
                    bg0Entries.push({
                      binding: 3 + entry.sortedNames.length + sIdx,
                      resource: gpu.getSampler(entry.samplerSpecs[sIdx]!),
                    });
                  }
                  const bg0 = gpu.device.createBindGroup({ layout: entry.bgl0, entries: bg0Entries });
                  let bg1 = null;
                  if (entry.layout) {
                    const uBinding = passes.packCustomParams(entry, ev?.uniforms);
                    bg1 = gpu.device.createBindGroup({ layout: gpu.customGroup1Bgl, entries: [{ binding: 0, resource: uBinding }] });
                  }

                  const enc = gpu.ensureEncoder();
                  const cPass = enc.beginComputePass();
                  cPass.setPipeline(entry.pipeline);
                  cPass.setBindGroup(0, bg0);
                  if (bg1) cPass.setBindGroup(1, bg1);
                  const [wx, wy] = entry.workgroupSize;
                  cPass.dispatchWorkgroups(Math.ceil(passW / wx), Math.ceil(passH / wy), 1);
                  cPass.end();
                };

                if (!entry.validatedDispatch) {
                  gpu.flushEncoder();
                  await gpu.runValidatedGpuWork(`compute-shader ${nodeId}/${pass.id}`, () => {
                    executeComputePass();
                    gpu.flushEncoder();
                  });
                  entry.validatedDispatch = true;
                } else {
                  executeComputePass();
                }
              } else {
                const entry = await passes.ensureCustomPipeline(pass.shader, pass.inputs, passFmt, { nodeId, passId: pass.id }, pass.samplers);
                if (entry.usesSpatialVelocity) ensureSpatialVelocity();
                fillBuiltins();

                const executePassDraw = (): void => {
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
                    gpu.flushPendingClear(src.renderView ?? src.view);
                    bg0Entries.push({ binding: 2 + idx, resource: src.view! });
                  }
                  for (let sIdx = 0; sIdx < entry.sortedSamplerNames.length; sIdx++) {
                    bg0Entries.push({
                      binding: 2 + entry.sortedNames.length + sIdx,
                      resource: gpu.getSampler(entry.samplerSpecs[sIdx]!),
                    });
                  }
                  const bg0 = gpu.device.createBindGroup({ layout: entry.bgl0, entries: bg0Entries });
                  let bg1 = null;
                  if (entry.layout) {
                    const uBinding = passes.packCustomParams(entry, ev?.uniforms);
                    bg1 = gpu.device.createBindGroup({ layout: gpu.customGroup1Bgl, entries: [{ binding: 0, resource: uBinding }] });
                  }

                  const enc = gpu.ensureEncoder();
                  const rPass = enc.beginRenderPass({
                    colorAttachments: [{ view: outSurf.renderView ?? outSurf.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
                  });
                  rPass.setViewport(0, 0, passW, passH, 0, 1);
                  rPass.setPipeline(entry.pipeline);
                  rPass.setBindGroup(0, bg0);
                  if (bg1) rPass.setBindGroup(1, bg1);
                  rPass.draw(3);
                  rPass.end();
                };

                if (!entry.validatedDraw) {
                  gpu.flushEncoder();
                  await gpu.runValidatedGpuWork(`shader ${nodeId}/${pass.id}`, () => {
                    executePassDraw();
                    gpu.flushEncoder();
                  });
                  entry.validatedDraw = true;
                } else {
                  executePassDraw();
                }
              }

              if (passMipmapped && (outSurf.mipLevelCount ?? 1) > 1 && outSurf.tex) {
                gpu.generateMipmaps(outSurf.tex, outSurf.width, outSurf.height, passFmt, outSurf.mipLevelCount!, outSurf.renderView ?? undefined);
              }

              buffers.set(pass.id, outSurf);
              lastSurf = outSurf;
              // Release any input or intermediate buffer that is no longer read by subsequent passes (or feedback commit).
              for (const [key, buf] of [...buffers.entries()]) {
                if (buf === lastSurf) continue;
                if ((lastUsePass.get(key) ?? -1) <= pIdx) {
                  buffers.delete(key);
                  let stillReferenced = false;
                  for (const other of buffers.values()) {
                    if (other === buf) { stillReferenced = true; break; }
                  }
                  if (!stillReferenced && ownedBuffers.delete(buf)) gpu.releaseSurface(buf);
                }
              }
            }
            if (isTargetStep && lastSurf !== null) {
              if (qWork !== qFull && !rectsApproxEqual(qWork.region, qFull.region)) {
                const cropped = gpu.acquireSurface(qFull.width, qFull.height, qFull.region, lastSurf.format, mipmapped);
                ownedBuffers.add(cropped);
                const cTarget = surfTarget(cropped);
                gpu.clearTarget(cTarget, [0, 0, 0, 0]);
                gpu.drawQuad(cTarget, qFull.region, qFull.width, qFull.height, lastSurf.view!, lastSurf.region, mat4Identity(), 1, null, 0);
                if (mipmapped && (cropped.mipLevelCount ?? 1) > 1 && cropped.tex) {
                  gpu.flushPendingClear(cropped.renderView ?? cropped.view);
                  gpu.generateMipmaps(cropped.tex, cropped.width, cropped.height, lastSurf.format ?? OFFSCREEN_FORMAT, cropped.mipLevelCount!, cropped.renderView ?? undefined);
                }
                lastSurf = cropped;
              }
              const subOv = getSubtreeOverrideSig(nodeId);
              const isStaticShader = node.contract?.temporal === "static"
                && !hasFeedback
                && tapEntries.length === 0
                && aovEntries.length === 0;
              const timeTag = isStaticShader ? "" : `@${instantCacheKey(stepInst)}`;
              lastSurf.contentToken = `shader:${compInstanceSeq}:${nodeId}${timeTag}|${lastSurf.width}x${lastSurf.height}|in=${inputTokenParts.join(",")}${subOv ? `|ov=${subOv}` : ""}`;
            }
            if (node.feedback !== undefined) {
              shaderFeedback.commitStep({
                nodeId,
                pf: stepPf,
                clipOriginPf,
                passOutputs: buffers,
                feedback: node.feedback,
                finalOutput: isTargetStep ? lastSurf : null,
                isTargetFrame: isTargetStep,
              });
            }
            const keepSurf = isTargetStep ? lastSurf : null;
            for (const s of ownedBuffers) if (s !== keepSurf) gpu.releaseSurface(s);
            return keepSurf;
          } catch (err) {
            for (const s of ownedBuffers) gpu.releaseSurface(s);
            throw err;
          } finally {
            for (const rel of aovReleases) rel();
            for (const dKey of registeredDepthKeys.values()) {
              const unclaimed = requestedDepthNodes.get(dKey);
              if (unclaimed) gpu.releaseSurface(unclaimed);
              requestedDepthNodes.delete(dKey);
            }
          }
        };

        if (!hasFeedback) {
          return await runShaderStep(effInst, activeDiscreteFrame(effInst), true, 0, null);
        }

        const feedbackSpec = node.feedback!;
        const targetPf = Math.max(0, Math.min(maxProgFrame, Math.round(effInst.progFrame)));
        const clipOriginPf = resolveSpanOriginProgFrame(state.document.spans[nodeId], targetPf);
        const prerollFrames = shaderFeedbackPrerollFrames(feedbackSpec, state.frameRate);
        const fbOverrideSig = getSubtreeOverrideSig(nodeId);
        const densityKey = Math.round(density * 1000);
        const historyKey = `${compInstanceSeq}|${qWork.width}x${qWork.height}|${qWork.region.x.toFixed(2)},${qWork.region.y.toFixed(2)},${qWork.region.width.toFixed(2)},${qWork.region.height.toFixed(2)}|${densityKey}|${fbOverrideSig}`;
        const passById = new Map(node.passes.map(p => [p.id, p] as const));
        const bufferSpecs: FeedbackBufferSpec[] = Object.entries(feedbackSpec.buffers).map(([bufName, bufSpec]) => {
          const srcPass = passById.get(bufSpec.source);
          const passScale = srcPass?.scale ?? 1;
          const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qWork.width * passScale)));
          const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qWork.height * passScale)));
          const format: OffscreenSurfaceFormat = bufSpec.precision === "rgba8" ? OFFSCREEN_FORMAT : FLOAT16_FORMAT;
          return { name: bufName, width: bw, height: bh, format, mipmapped: mipmappedSources.has(bufName) };
        });

        const plan = shaderFeedback.beginStep({
          nodeId,
          targetPf,
          historyKey,
          overrideSig: fbOverrideSig,
          densityKey: rootDensityKey,
          clipOriginPf,
          prerollFrames,
          bufferSpecs,
          wantMipmappedOutput: mipmapped,
        });
        if (plan.kind === "same-frame") {
          return plan.output;
        }

        const prevInvCache = subframeInvariantCache;
        subframeInvariantCache = null;
        try {
          let resultSurf: CompositorSurface | null = null;
          for (let stepPf = plan.startPf; stepPf <= targetPf; stepPf += 1) {
            signal?.throwIfAborted();
            const stepInst = makeSampleInstant(rational(BigInt(stepPf)), clock);
            const readableFb = shaderFeedback.getReadableSurfaces(nodeId, qWork.region);
            const isTarget = stepPf === targetPf;
            const out = await runShaderStep(stepInst, stepPf, isTarget, clipOriginPf, readableFb);
            if (isTarget) {
              resultSurf = out;
            } else if ((stepPf - plan.startPf) % 4 === 3) {
              // Flush periodically during multi-frame preroll to avoid WDDM 2s TDR on Windows.
              gpu.flushEncoder();
            }
          }
          return resultSurf;
        } finally {
          subframeInvariantCache = prevInvCache;
          shaderFeedback.finishNodeStep(nodeId);
        }
      }

      if (node.kind === "space-3d") {
        const ev = evalDynamic(nodeId, node, inst) as Space3dEvaluation | null;
        const qFull = quantizeRegion(node.reference, density);
        const nodeFmt = surfaceFormatFor(nodeId);
        const depthKey = depthNodeKey(nodeId, inst, density);
        const wantDepth = requestedDepthNodes.has(depthKey);
        return await renderSpace3dNode({
          gpu,
          nodeId,
          node,
          ev,
          qFull,
          nodeFmt,
          density,
          instant: inst,
          bspCache: space3dBspCache,
          evalChildSurface: (cid, texDensity, ci) => evalToSurface(cid, texDensity, null, ci, false, true),
          materializeExternalSurface: surf => media.materializeExternalSurface(surf, true),
          ...(wantDepth ? {
            onDepthSurface: (depthSurf: CompositorSurface) => {
              const prev = requestedDepthNodes.get(depthKey);
              if (prev) gpu.releaseSurface(prev);
              requestedDepthNodes.set(depthKey, depthSurf);
            },
          } : {}),
        });
      }

      // General fallback: render node into a tight pooled surface
      const q = quantizeRegion(target, density);
      const outFmt = surfaceFormatFor(nodeId);
      const out = gpu.acquireSurface(q.width, q.height, q.region, outFmt, mipmapped);
      try {
        const t = surfTarget(out);
        gpu.clearTarget(t, [0, 0, 0, 0]);
        await renderIntoTarget(nodeId, t, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, inst, true);
        if ((out.mipLevelCount ?? 1) > 1 && out.tex) {
          gpu.generateMipmaps(out.tex, out.width, out.height, outFmt, out.mipLevelCount!, out.renderView ?? undefined);
        }
        out.contentToken = compositeContentToken(nodeId, inst, q);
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
      inst: SampleInstant = rootInstant,
      bypassShared = false,
    ): Promise<void> {
      signal?.throwIfAborted();
      const node = compNodes[nodeId];
      const df = activeDiscreteFrame(inst);
      if (!node || !isNodeActive(nodeId, df)) return;
      if (node.kind === "temporal" && node.semantics === "shutter") {
        if (inst.shutterHost !== undefined) {
          await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, inst, bypassShared);
          return;
        }
        const schedule = temporalScheduleFor(node, inst);
        if (schedule.length <= 1) {
          await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, schedule[0]!.instant, bypassShared);
          return;
        }
        if (node.mode !== "max") {
          const hostInstant = inst;
          const hostDf = activeDiscreteFrame(hostInstant);
          if (tryCheckSpace3dShutterStationary(node.input, schedule, hostInstant, density)) {
            gpu.stats.temporalShutterBypassed += 1;
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, hostInstant, bypassShared);
            return;
          }
          const analyzed = tryAnalyzeShutterTransformChain(node.input, hostDf);
          if (analyzed) {
            const evaluated: { readonly mat: Mat4; readonly op: number }[] = [];
            let chainOk = true;
            for (let i = 0; i < schedule.length; i++) {
              const ev = evalShutterTransformSample(analyzed.chain, schedule[i]!.instant);
              if (!ev) { chainOk = false; break; }
              evaluated.push({ mat: ev.mat, op: ev.op });
            }
            if (chainOk) {
              const baseSup = nodeSupport(analyzed.baseId, hostInstant);
              if (baseSup.width <= 0 || baseSup.height <= 0) return;
              if (shutterChainIsStationary(baseSup, evaluated)) {
                gpu.stats.temporalShutterBypassed += 1;
                await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, hostInstant, bypassShared);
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
      const sup = nodeSupport(nodeId, inst);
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
        inst.shutterHost !== undefined && subframeInvariantCache !== null && isRuntimeSubframeInvariant(nodeId)
        && !(node.kind === "box" && node.blendMode && node.blendMode !== "normal")
      ) {
        const invSurf = await acquireSubframeInvariantSurface(nodeId, density, inst);
        if (!invSurf) return;
        gpu.drawQuad(target, targetRegion, targetW, targetH, surfView(invSurf), invSurf.region, worldMatrix, opacity, clipRect, clipRadius);
        return;
      }

      if (!bypassShared && node.kind !== "shader" && sharedNodeSet !== null && sharedNodeSet.has(nodeId) && dagUseCountFor(nodeId, inst) > 1) {
        const entry = await acquireSharedSurface(nodeId, density, inst);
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
            const uniformBlendMatrix = isUniformAxisAligned2d(localMatrix);
            if (!clipRect) {
              for (const childId of node.children) {
                await renderIntoTarget(childId, layerT, targetRegion, targetW, targetH, nextWorld, 1, node.clip ? node.reference : null, 0, childDensity, inst);
              }
            } else if (!node.clip && isAxisAligned2d(localMatrix) && (clipRadius === 0 || uniformBlendMatrix)) {
              const mappedClip = unmapAxisAlignedRect(clipRect, localMatrix);
              const mappedRadius = clipRadius > 0 ? (clipRadius / localMatrix[0]!) : 0;
              for (const childId of node.children) {
                await renderIntoTarget(childId, layerT, targetRegion, targetW, targetH, nextWorld, 1, mappedClip, mappedRadius, childDensity, inst);
              }
            } else if (node.clip && clipRadius === 0 && isAxisAligned2d(localMatrix)) {
              const mergedClip = rectIntersect(unmapAxisAlignedRect(clipRect, localMatrix), node.reference);
              if (mergedClip.width > 0 && mergedClip.height > 0) {
                for (const childId of node.children) {
                  await renderIntoTarget(childId, layerT, targetRegion, targetW, targetH, nextWorld, 1, mergedClip, 0, childDensity, inst);
                }
              }
            } else {
              // Preserve both box-local clip and ancestor (clipRect, clipRadius) under rotation or rounded corners.
              const qIso = quantizeRegion(sup, density);
              const isoSurf = gpu.acquireSurface(qIso.width, qIso.height, qIso.region, blendFmt);
              try {
                const isoTarget = surfTarget(isoSurf);
                gpu.clearTarget(isoTarget, [0, 0, 0, 0]);
                for (const childId of node.children) {
                  await renderIntoTarget(childId, isoTarget, qIso.region, qIso.width, qIso.height, localMatrix, 1, node.clip ? node.reference : null, 0, childDensity, inst);
                }
                gpu.drawQuad(layerT, targetRegion, targetW, targetH, isoSurf.view!, isoSurf.region, worldMatrix, 1, clipRect, clipRadius);
              } finally {
                gpu.releaseSurface(isoSurf);
              }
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
            ? rectIntersect(rectUnion(node.children.map(cid => nodeSupport(cid, inst))), node.reference)
            : rectUnion(node.children.map(cid => nodeSupport(cid, inst)));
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
              await renderIntoTarget(childId, sTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, childDensity, inst);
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
              await renderIntoTarget(childId, sTarget, q.region, q.width, q.height, localMatrix, 1, null, 0, childDensity, inst);
            }
            gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, opacity * boxOpacity, clipRect, clipRadius);
          } finally {
            gpu.releaseSurface(surf);
          }
          return;
        }
        for (const childId of node.children) {
          await renderIntoTarget(childId, target, targetRegion, targetW, targetH, nextWorld, opacity * boxOpacity, childClip, childClipRadius, childDensity, inst);
        }
        return;
      }

      if (node.kind === "remap") {
        const remapOpacity = node.opacity ?? 1;
        if (remapOpacity <= 0) return;
        const nextOpacity = opacity * remapOpacity;
        const nextWorld = mat4Multiply(worldMatrix, node.matrix);
        const childDensity = quantize2dChildDensity(density, pictureMagnification(nodeSupport(node.input, inst), node.matrix));
        const inputNode = compNodes[node.input];
        const isGroup = inputNode?.kind === "box" && inputNode.children.length > 1;
        if (nextOpacity < 1 && isGroup) {
          const inputRect = nodeSupport(node.input, inst);
          if (inputRect.width <= 0 || inputRect.height <= 0) return;
          const q = quantizeRegion(inputRect, childDensity);
          const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            gpu.clearTarget(sTarget, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, childDensity, inst);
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
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, nextOpacity, unmapAxisAlignedRect(clipRect, node.matrix), scaledRadius, childDensity, inst);
          } else {
            const q = quantizeRegion(sup, density);
            const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
            const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
            try {
              const sTarget = surfTarget(surf);
              gpu.clearTarget(sTarget, [0, 0, 0, 0]);
              await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, node.matrix, 1, null, 0, childDensity, inst);
              gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, nextOpacity, clipRect, clipRadius);
            } finally {
              gpu.releaseSurface(surf);
            }
          }
          return;
        }
        await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, nextOpacity, null, 0, childDensity, inst);
        return;
      }

      if (node.kind === "crop") {
        if (clipRadius > 0 && clipRect) {
          if (rectContains(node.rect, clipRect)) {
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, inst);
            return;
          }
          const q = quantizeRegion(sup, density);
          const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            gpu.clearTarget(sTarget, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, mat4Identity(), 1, node.rect, 0, density, inst);
            gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, opacity, clipRect, clipRadius);
          } finally {
            gpu.releaseSurface(surf);
          }
          return;
        }
        const nextClip = clipRect ? rectIntersect(clipRect, node.rect) : node.rect;
        if (nextClip.width <= 0 || nextClip.height <= 0) return;
        await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, nextClip, 0, density, inst);
        return;
      }

      if (node.kind === "spatial") {
        const ev = (evalDynamic(nodeId, node, inst) as PictureSpatialEvaluation | null) ?? {};
        const op = ev.opacity ?? 1;
        if (op <= 0) return;
        const m = ev.transform ?? mat4Identity();
        const nextWorld = mat4Multiply(worldMatrix, m);
        const childDensity = ev.transform ? quantize2dChildDensity(density, pictureMagnification(nodeSupport(node.input, inst), m)) : density;
        const localClip = computeSpatialClip(node.reference, ev.clip, ev.clipInset);
        const localClipRadius = (localClip && ev.clipRadius && ev.clipRadius > 0) ? ev.clipRadius : 0;
        const inputNode = compNodes[node.input];
        const isGroup = inputNode?.kind === "box" && inputNode.children.length > 1;
        const uniformAxisAligned = isUniformAxisAligned2d(m);
        const needIsolation = (opacity * op < 1 && isGroup)
          || (clipRect !== null && (!isAxisAligned2d(m) || localClipRadius > 0 || (clipRadius > 0 && (localClip !== null || !uniformAxisAligned))))
          || (localClipRadius > 0 && (isGroup || clipRadius > 0));
        if (needIsolation) {
          let inputRect = nodeSupport(node.input, inst);
          if (localClip) inputRect = rectIntersect(inputRect, localClip);
          if (inputRect.width <= 0 || inputRect.height <= 0) return;
          const q = quantizeRegion(inputRect, childDensity);
          const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const surf = gpu.acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            gpu.clearTarget(sTarget, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, mat4Identity(), 1, localClip, localClipRadius, childDensity, inst);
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
        await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, opacity * op, nextClip, nextClipRadius, childDensity, inst);
        return;
      }

      if (node.kind === "space-3d") {
        const surf = await evalToSurface(nodeId, density, null, inst);
        if (!surf) return;
        try {
          gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, opacity, clipRect, clipRadius);
        } finally {
          gpu.releaseSurface(surf);
        }
        return;
      }

      if (node.kind === "shader") {
        const ev = evalDynamic(nodeId, node, inst) as ShaderDynamicResult | null;
        const sp = ev?.spatial ?? {};
        const m = sp.transform ?? mat4Identity();
        const nextWorld = mat4Multiply(worldMatrix, m);
        const preTransformSup = sp.transform ? shaderPreTransformSupport(nodeId, node, inst) : sup;
        const childDensity = sp.transform ? quantize2dChildDensity(density, pictureMagnification(preTransformSup, m)) : density;
        let shaderRequestedRegion: PictureRect | null = null;
        if (node.feedback === undefined && node.inputMargin !== undefined) {
          if (isAxisAligned2d(nextWorld)) {
            shaderRequestedRegion = unmapAxisAlignedRect(targetRegion, nextWorld);
            if (clipRect && isAxisAligned2d(m)) {
              shaderRequestedRegion = rectIntersect(shaderRequestedRegion, unmapAxisAlignedRect(clipRect, m));
            }
          } else if (clipRect && isAxisAligned2d(m)) {
            shaderRequestedRegion = unmapAxisAlignedRect(clipRect, m);
          }
        }
        const surf = await evalToSurface(nodeId, childDensity, shaderRequestedRegion, inst);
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
      const surf = await evalToSurface(nodeId, density, requestedRegion, inst);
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
      const isSlotReady = (hit: {
        readonly gpuCacheKey?: string | null;
        readonly planarYuv?: { readonly width: number; readonly height: number } | null;
        readonly source: unknown;
        readonly origin: "coded" | "normalized";
      }): boolean => {
        if (hit.gpuCacheKey) return true;
        if (hit.planarYuv) return hit.planarYuv.width > 0 && hit.planarYuv.height > 0;
        const src = hit.source;
        if (!src) return false;
        const isCoded = hit.origin === "coded";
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
        return w > 0 && h > 0;
      };
      const seen = new Set<string>();
      const hasUnreadyDirectMedia = (nodeId: string, underTemporal = false): boolean => {
        const visitKey = underTemporal ? `t:${nodeId}` : nodeId;
        if (seen.has(visitKey)) return false;
        seen.add(visitKey);
        const node = compNodes[nodeId];
        if (!node || !isNodeActive(nodeId, frame)) return false;
        if (node.kind === "image") {
          const img = host.getImageBitmap(nodeId, node);
          if (!img) return true;
          return img.kind === "rgba16" ? img.image16.width === 0 : img.bitmap.width === 0;
        }
        if (node.kind === "video") {
          const videoEntry = videosById.get(node.sourceId);
          if (!videoEntry || !isFrameInUsage(videoEntry.usage, frame)) return false;
          const wantLinear = nodeIsLinear(nodeId);
          const hit = lookupVideoFrameSlot(videoEntry, rootInstant, wantLinear);
          if (hit) return !isSlotReady(hit);
          if (underTemporal && videoEntry.resolvedSlots !== null) {
            let matched = 0;
            for (const slot of videoEntry.resolvedSlots.values()) {
              if (slot.outputLinear !== wantLinear) continue;
              matched += 1;
              if (!isSlotReady(slot)) return true;
            }
            if (matched > 0) return false;
          }
          return true;
        }
        if (node.kind === "temporal") {
          return hasUnreadyDirectMedia(node.input, true);
        }
        if (node.kind === "box") {
          for (const cid of node.children) if (hasUnreadyDirectMedia(cid, underTemporal)) return true;
          return false;
        }
        if (node.kind === "dissolve") return hasUnreadyDirectMedia(node.outgoing, underTemporal) || hasUnreadyDirectMedia(node.incoming, underTemporal);
        if (node.kind === "alpha-mix") {
          return (node.content !== undefined && hasUnreadyDirectMedia(node.content, underTemporal))
            || hasUnreadyDirectMedia(node.effect, underTemporal)
            || hasUnreadyDirectMedia(node.matte, underTemporal);
        }
        if (node.kind === "shader" || node.kind === "space-3d") {
          const childTemporal = underTemporal || (
            node.kind === "shader"
            && (
              node.temporalInputs !== undefined
              || (node.aovInputs !== undefined && Object.values(node.aovInputs).some(a => a.kind === "motion"))
            )
          );
          for (const cid of Object.values(node.inputs)) if (hasUnreadyDirectMedia(cid, childTemporal)) return true;
          return false;
        }
        if ("input" in node && typeof node.input === "string") return hasUnreadyDirectMedia(node.input, underTemporal);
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
    try {
      if (overrideTargetSurf !== null) {
        if (rootIsLinear && overrideTargetSurf.format !== FLOAT16_FORMAT) {
          const rootSurf = gpu.acquireSurface(pixelW, pixelH, canvasRegion, FLOAT16_FORMAT);
          try {
            const rootT = surfTarget(rootSurf);
            gpu.clearTarget(rootT, [0, 0, 0, 0]);
            await renderIntoTarget(comp.root, rootT, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
            gpu.runPackPass(overrideTargetSurf.view!, overrideTargetSurf.format || OFFSCREEN_FORMAT, pixelW, pixelH, rootSurf.view!, workingBgRgba, effectiveAlpha === "straight" ? 2 : 0, true, rootDisplayTransform, rootDitherStep8);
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
        gpu.consumeGpuError("renderFrame-override-commit");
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
          gpu.startPackedReadback(
            packOutput.readbackSlot,
            rootSurf.view!,
            pixelW,
            pixelH,
            workingBgRgba,
            effectiveAlpha === "straight" ? 1 : 0,
            rootIsLinear,
            rootDisplayTransform,
            packOutput.bitDepth,
            packOutput.bitDepth === 8 ? rootDitherStep8 : 0,
          );
        } finally {
          gpu.releaseSurface(rootSurf);
        }
        gpu.assertAlive("renderFrame-pack-commit");
        gpu.consumeGpuError("renderFrame-pack-commit");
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
                  gpu.runPackPass(presentSurf.view!, OFFSCREEN_FORMAT, pixelW, pixelH, rootSurf.view!, workingBgRgba, effectiveAlpha === "straight" ? 2 : 0, true, rootDisplayTransform, rootDitherStep8);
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
                gpu.runPackPass(screenTarget.view, gpu.presentationFormat, pixelW, pixelH, rootSurf.view!, workingBgRgba, effectiveAlpha === "straight" ? 2 : 0, true, rootDisplayTransform, rootDitherStep8);
              } else {
                gpu.clearTarget(screenTarget, bgRgba);
                gpu.drawQuad(screenTarget, canvasRegion, pixelW, pixelH, rootSurf.view!, canvasRegion, mat4Identity(), 1, null, 0);
              }
            }
            if (packOutput !== null) {
              gpu.startPackedReadback(
                packOutput.readbackSlot,
                rootSurf.view!,
                pixelW,
                pixelH,
                workingBgRgba,
                effectiveAlpha === "straight" ? 1 : 0,
                rootIsLinear,
                rootDisplayTransform,
                packOutput.bitDepth,
                packOutput.bitDepth === 8 ? rootDitherStep8 : 0,
              );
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
      releaseSequentialFrameResults();
      releaseRequestedDepthNodes();
      gpu.endFrame();
    }
    gpu.assertAlive("renderFrame-commit");
    gpu.consumeGpuError("renderFrame-commit");
    return { hit: "miss", provisional: gpu.currentFrameProvisional, cached: false, presented: Boolean(presentToScreen) };
  }

  return {
    segmentAt,
    staticSignatureAt,
    clearCaches,
    renderFrame,
  };
}
