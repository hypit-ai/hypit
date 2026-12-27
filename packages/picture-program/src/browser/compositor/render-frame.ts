import { srgbToLinearRgba } from "@hypit/media";
import { rational } from "@hypit/temporal/algebra";
import { hashLutTable, type WorkingColorSpace } from "../../compositor-graph.js";
import {
  compositorChildIds,
  isDirectSurfaceProducer,
  isNodeMediaDrivenOnly,
  isNodeShutterSubframeInvariant,
} from "../../node-descriptors.js";
import {
  PICTURE_GAUSSIAN_BLUR,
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
  computeShaderTemporalTapInstant,
  computeTemporalSampleSchedule,
  makeSampleInstant,
  type SampleClock,
  type SampleInstant,
  type TemporalSamplePoint,
} from "../../temporal-footprint.js";
import { isFrameInUsage } from "../../time-map.js";
import {
  BLEND_MODES,
  evalAnimatedParamOn,
  evalUniformBindings,
  parseCssColor,
} from "../animation-eval.js";
import {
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
  rectIntersect,
  rectUnion,
  unmapAxisAlignedRect,
  type Mat4,
} from "../../space-math.js";
import type { GpuTexture } from "../webgpu-types.js";
import { evalBuiltinEffectNode, type EffectsEvalContext } from "./eval-effects.js";
import { evalShaderNode, type ShaderDynamicResult, type ShaderEvalContext } from "./eval-shader.js";
import { evalTemporalNode, type TemporalEvalContext } from "./eval-temporal.js";
import {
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
  surfTarget,
  surfView,
  type GpuContext,
} from "./gpu-context.js";
import { PATH_MASK_AA_MARGIN_PX, type LeafRenderer } from "./leaves.js";
import type { MediaSurfaces } from "./media-surfaces.js";
import type { OpticalFlowEngine } from "./optical-flow.js";
import type { ShaderAndGradePasses } from "./passes.js";
import type { ShaderFeedbackManager } from "./shader-feedback.js";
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
  type RuntimeCompositorNode,
} from "./types.js";

/** Frame DAG evaluator: temporal sampling, support bounds, pre-rasterization, and WebGPU compositing. */

type TemporalNode = Extract<PictureCompositorNode, { readonly kind: "temporal" }>;
type AlphaMixNode = Extract<PictureCompositorNode, { readonly kind: "alpha-mix" }>;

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
  syncInstalledProgram(): void;
  getFeedbackHistoryKey(
    nodeId: string,
    overrideSig: string,
    outputDensity?: number,
  ): string | undefined;
  clearCaches(destroy?: boolean): void;
  renderFrame(
    frame: number,
    signal: AbortSignal | undefined,
    outputDensity?: number,
    policy?: CompositorPolicy | null,
    presentToScreen?: boolean,
    packOutput?: PackOutputRequest | null,
    precomputedDagUseCounts?: ReadonlyMap<string, number> | null,
  ): Promise<RenderFrameResult>;
};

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
  const lastFeedbackFingerprints = new Map<string, string>();
  const feedbackFpCacheByDoc = new WeakMap<object, Map<string, string>>();
  const space3dBspCache = createSpace3dBspCache();

  function clearCaches(resetFeedback = false): void {
    space3dBspCache.clear();
    compInstanceSeq += 1;
    if (resetFeedback) {
      lastFeedbackFingerprints.clear();
      shaderFeedback.clearAll();
    }
  }

  function feedbackSubtreeFingerprintForState(
    state: ReturnType<CompositorHostDeps["getState"]>,
    rootId: string,
  ): string {
    const doc = state.document;
    let byNode = feedbackFpCacheByDoc.get(doc);
    if (!byNode) {
      byNode = new Map();
      feedbackFpCacheByDoc.set(doc, byNode);
    }
    const cached = byNode.get(rootId);
    if (cached !== undefined) return cached;
    const comp = doc.compositor;
    const entriesById = new Map(doc.entries.map(e => [e.id, e] as const));
    const sourcesById = new Map(state.sources.map(s => [s.id, s] as const));
    const visited = new Set<string>();
    const parts: unknown[] = [];
    const visit = (id: string): void => {
      if (visited.has(id)) return;
      visited.add(id);
      const n = comp.nodes[id];
      if (!n) {
        parts.push([id, null]);
        return;
      }
      const extras: Record<string, unknown> = {
        spans: doc.spans[id] ?? null,
      };
      if ("evaluate" in n && n.evaluate !== undefined) {
        extras.evaluator = comp.evaluators[n.evaluate] ?? null;
      }
      if ("controls" in n && n.controls !== undefined) {
        const ctrlMaps: Record<string, unknown> = {};
        for (const [k, idx] of Object.entries(n.controls)) ctrlMaps[k] = doc.timeMaps[idx] ?? null;
        extras.controlMaps = ctrlMaps;
      }
      if (n.kind === "shader") {
        extras.passShaders = n.passes.map(p => comp.shaders[p.shader] ?? null);
        if (n.sourceTime !== undefined) extras.sourceTimeMap = doc.timeMaps[n.sourceTime] ?? null;
      } else if (n.kind === "rgb-transfer") {
        const tr = doc.transfers[n.transfer];
        extras.transferDef = tr ?? null;
        if (tr?.lut !== undefined) {
          const tbl = doc.lutTables[tr.lut.table];
          extras.lutHash = tbl ? hashLutTable(tbl) : null;
        }
      } else if (n.kind === "canvas-leaf") {
        const entry = entriesById.get(id);
        if (entry) {
          extras.entry = {
            setup: doc.setups[entry.setup] ?? null,
            prepare: entry.prepare === undefined ? null : (doc.setups[entry.prepare] ?? null),
            data: entry.data ?? null,
            sourceTimeMap: entry.sourceTime === undefined ? null : (doc.timeMaps[entry.sourceTime] ?? null),
          };
        }
      } else if (n.kind === "video") {
        const src = sourcesById.get(n.sourceId);
        if (src) {
          extras.video = [src.url, src.streamIndex, src.sourceTime, src.reconstruction, src.packedAlpha, src.interpretation];
        }
      }
      parts.push([id, n, extras]);
      for (const cid of compositorChildIds(n)) visit(cid);
    };
    visit(rootId);
    const fp = JSON.stringify(parts);
    byNode.set(rootId, fp);
    return fp;
  }

  function syncInstalledProgram(): void {
    const state = host.getState();
    const installed = state.document.compositor;
    if (!installed || lastInstalledComp === installed) return;
    compInstanceSeq += 1;
    if (lastInstalledComp !== null) {
      space3dBspCache.clear();
    }
    const liveFeedbackIds = new Set<string>();
    for (const [id, node] of Object.entries(installed.nodes)) {
      if (node.kind !== "shader" || node.feedback === undefined) continue;
      liveFeedbackIds.add(id);
      const nextFp = feedbackSubtreeFingerprintForState(state, id);
      const prevFp = lastFeedbackFingerprints.get(id);
      if (prevFp !== undefined && prevFp !== nextFp) {
        shaderFeedback.invalidateNode(id);
      }
      lastFeedbackFingerprints.set(id, nextFp);
    }
    for (const id of [...lastFeedbackFingerprints.keys()]) {
      if (!liveFeedbackIds.has(id)) lastFeedbackFingerprints.delete(id);
    }
    lastInstalledComp = installed;
  }

  function getFeedbackHistoryKey(
    nodeId: string,
    overrideSig: string,
    outputDensity = 1,
  ): string | undefined {
    syncInstalledProgram();
    const state = host.getState();
    const installed = state.document.compositor;
    const node = installed?.nodes[nodeId];
    if (!node || node.kind !== "shader" || node.feedback === undefined) return undefined;
    // Dynamic evaluators may return dynamic `spatial.outset`/`spatial.clip`; leave geometry matching
    // to `beginStep` in that rare case while still having `syncInstalledProgram()` handle invalidation.
    if (node.evaluate !== undefined || node.spatial === "render") return undefined;
    const { rootDensity, densityKey } = computeRootOutputDimensions(state.canvas.width, state.canvas.height, outputDensity);
    let region = node.reference;
    for (const pass of node.passes) if (pass.outset) region = rectExpand(region, pass.outset);
    if (node.spatial?.outset) region = rectExpand(region, node.spatial.outset);
    const clipRect = computeSpatialClip(node.reference, node.spatial?.clip, undefined);
    if (clipRect) region = rectIntersect(region, clipRect);
    if (region.width <= 0 || region.height <= 0) return undefined;
    const qWork = quantizeRegionBounded(region, rootDensity, gpu.maxTexSize);
    const subtreeFp = feedbackSubtreeFingerprintForState(state, nodeId);
    return `${subtreeFp}|${qWork.width}x${qWork.height}|${qWork.region.x.toFixed(2)},${qWork.region.y.toFixed(2)},${qWork.region.width.toFixed(2)},${qWork.region.height.toFixed(2)}|${densityKey}|${overrideSig}`;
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
    packOutput: PackOutputRequest | null = null,
    precomputedDagUseCounts: ReadonlyMap<string, number> | null = null,
  ): Promise<RenderFrameResult> {
    gpu.assertAlive("renderFrame-enter");
    const state = host.getState();
    const installed = state.document.compositor;
    if (!installed) throw new Error("Missing Picture compositor document.");

    const { comp, compNodes, overridesByNode } = applyNodeOverrides(installed, policy?.nodeOverrides);
    syncInstalledProgram();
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
    const rootSpace: WorkingColorSpace = installed.workingSpace?.colorSpace === "linear-srgb"
      ? "linear-srgb"
      : "srgb";
    const rootIsLinear = rootSpace === "linear-srgb";
    const rootDisplayTransformName = rootIsLinear
      ? (installed.workingSpace?.displayTransform ?? "standard")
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
    let dagUseCountsMap: ReadonlyMap<string, number> | null = precomputedDagUseCounts;
    const dagSurfaceCache = new Map<string, DagCacheEntry>();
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
        if (cn.kind === "shader") {
          if (
            cn.spatial !== undefined
            && cn.spatial !== "render"
            && cn.spatial.transform !== undefined
            && !isIdentityMat4Approx(cn.spatial.transform)
          ) {
            return null;
          }
          if (cn.evaluate !== undefined) {
            const ev = evalDynamic(cid, cn, sampleInst) as ShaderDynamicResult | null;
            if (ev?.spatial?.transform !== undefined && !isIdentityMat4Approx(ev.spatial.transform)) {
              return null;
            }
          }
          return cn.inputs.signal !== undefined ? visit(cn.inputs.signal) : null;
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
      const inv = isNodeShutterSubframeInvariant(node, {
        isChildInvariant: isRuntimeSubframeInvariant,
        isVideoSourceDynamic: sourceId => videosById.get(sourceId)?.currentFrameSubframeVarying === true,
        isCanvasLeafSelfInvariant: canvasNode => {
          const leaf = rendersById.get(nodeId);
          const tm = leaf?.temporal ?? canvasNode.temporal;
          const hasAnimParams = Boolean(leaf?.animatedParams && Object.keys(leaf.animatedParams).length > 0);
          return canvasNode.contract?.temporal === "static"
            || tm?.mode === "sequential"
            || (tm?.mode === "static" && !hasAnimParams);
        },
      });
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

    function dynamicValuesClose(a: unknown, b: unknown, depth = 0): boolean {
      if (Object.is(a, b)) return true;
      if (depth > 4) return false;
      if (typeof a === "number" && typeof b === "number") {
        return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-4;
      }
      if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
      if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i += 1) {
          if (!dynamicValuesClose(a[i], b[i], depth + 1)) return false;
        }
        return true;
      }
      const recA = a as Record<string, unknown>;
      const recB = b as Record<string, unknown>;
      const keysA = Object.keys(recA);
      const keysB = Object.keys(recB);
      if (keysA.length !== keysB.length) return false;
      for (let i = 0; i < keysA.length; i += 1) {
        const key = keysA[i]!;
        if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
        if (!dynamicValuesClose(recA[key], recB[key], depth + 1)) return false;
      }
      return true;
    }

    /**
     * Table-driven general subtree stationary predicate for physical rotary shutters:
     * reuses `isRuntimeSubframeInvariant` (`node-descriptors.ts`) and `compositorChildIds`
     * to prove when `f(t_i) === f(t_0)` for every shutter sample `t_i`, collapsing N-sample
     * accumulation identically to 1× `hostInstant` without extra cache state.
     */
    function isShutterSubtreeStationary(
      rootId: string,
      schedule: readonly TemporalSamplePoint[],
      hostInstant: SampleInstant,
      density: number,
    ): boolean {
      const hostDf = activeDiscreteFrame(hostInstant);
      const memo = new Map<string, boolean>();
      const visiting = new Set<string>();

      const visit = (id: string): boolean => {
        const cached = memo.get(id);
        if (cached !== undefined) return cached;
        if (visiting.has(id)) return false;
        const node = compNodes[id];
        if (!node) return true;

        const hostActive = isNodeActive(id, hostDf);
        for (let i = 0; i < schedule.length; i += 1) {
          if (isNodeActive(id, activeDiscreteFrame(schedule[i]!.instant)) !== hostActive) {
            memo.set(id, false);
            return false;
          }
        }
        if (!hostActive) {
          memo.set(id, true);
          return true;
        }
        if (isRuntimeSubframeInvariant(id)) {
          memo.set(id, true);
          return true;
        }

        visiting.add(id);
        let stationary = false;
        try {
          switch (node.kind) {
            case "box":
            case "crop":
            case "remap":
              stationary = compositorChildIds(node).every(visit);
              break;
            case "spatial": {
              const refEv = (evalDynamic(id, node, hostInstant) as PictureSpatialEvaluation | null) ?? {};
              const evaluated: { readonly mat: Mat4; readonly op: number }[] = [];
              let clipMatches = true;
              let allZeroOp = (refEv.opacity ?? 1) <= 1e-5;
              for (let i = 0; i < schedule.length; i += 1) {
                const ev = (evalDynamic(id, node, schedule[i]!.instant) as PictureSpatialEvaluation | null) ?? {};
                const op = ev.opacity ?? 1;
                if (op > 1e-5) allZeroOp = false;
                if (
                  !dynamicValuesClose(ev.clip ?? null, refEv.clip ?? null)
                  || !dynamicValuesClose(ev.clipInset ?? null, refEv.clipInset ?? null)
                  || Math.abs((ev.clipRadius ?? 0) - (refEv.clipRadius ?? 0)) > 0.1
                ) {
                  clipMatches = false;
                  break;
                }
                evaluated.push({ mat: ev.transform ?? mat4Identity(), op });
              }
              if (clipMatches) {
                if (allZeroOp) {
                  stationary = true;
                } else {
                  const childSup = nodeSupport(node.input, hostInstant);
                  const testSup = childSup.width > 0 && childSup.height > 0
                    ? childSup
                    : { x: 0, y: 0, width: state.canvas.width, height: state.canvas.height };
                  stationary = shutterChainIsStationary(testSup, evaluated) && visit(node.input);
                }
              }
              break;
            }
            case "space-3d": {
              const evaluations: (Space3dEvaluation | null)[] = [];
              for (let i = 0; i < schedule.length; i += 1) {
                evaluations.push(evalDynamic(id, node, schedule[i]!.instant) as Space3dEvaluation | null);
              }
              stationary = space3dShutterIsStationary(node, evaluations, density)
                && compositorChildIds(node).every(visit);
              break;
            }
            case "shader":
              // Non-static shaders may read `b.u_time` in WGSL; fold only self-invariant/feedback shaders.
              stationary = (node.contract.temporal === "static" || node.feedback !== undefined)
                && compositorChildIds(node).every(visit);
              break;
            case "rgb-transfer": {
              let selfStationary = node.contract.temporal === "static";
              if (!selfStationary) {
                const refEv = evalDynamic(id, node, hostInstant);
                if (refEv !== null) {
                  selfStationary = true;
                  for (let i = 0; i < schedule.length; i += 1) {
                    if (!dynamicValuesClose(evalDynamic(id, node, schedule[i]!.instant), refEv)) {
                      selfStationary = false;
                      break;
                    }
                  }
                }
              }
              stationary = selfStationary && compositorChildIds(node).every(visit);
              break;
            }
            case "blur":
            case "border":
            case "shadow":
            case "alpha-mix":
            case "path-mask": {
              let selfStationary = node.contract.temporal === "static";
              if (!selfStationary) {
                const animKeys = node.animatedParams ? Object.keys(node.animatedParams) : [];
                if (animKeys.length > 0) {
                  selfStationary = true;
                  for (let k = 0; k < animKeys.length && selfStationary; k += 1) {
                    const paramName = animKeys[k]!;
                    const refVal = evalAnimatedParamOn(host.timeEval, node, paramName, hostInstant, undefined);
                    for (let i = 0; i < schedule.length; i += 1) {
                      const val = evalAnimatedParamOn(host.timeEval, node, paramName, schedule[i]!.instant, undefined);
                      if (!dynamicValuesClose(val, refVal)) {
                        selfStationary = false;
                        break;
                      }
                    }
                  }
                }
              }
              stationary = selfStationary && compositorChildIds(node).every(visit);
              break;
            }
            case "dissolve": {
              let selfStationary = node.contract.temporal === "static";
              if (!selfStationary) {
                if (node.progressParam) {
                  const refVal = evalAnimatedParamOn<number>(host.timeEval, node, node.progressParam, hostInstant, node.progress ?? 1);
                  selfStationary = true;
                  for (let i = 0; i < schedule.length; i += 1) {
                    const val = evalAnimatedParamOn<number>(host.timeEval, node, node.progressParam, schedule[i]!.instant, node.progress ?? 1);
                    if (!dynamicValuesClose(val, refVal)) {
                      selfStationary = false;
                      break;
                    }
                  }
                } else if (typeof node.progress === "number") {
                  selfStationary = true;
                } else {
                  const ctrlName = node.progressControl ?? "progress";
                  const refRat = host.timeEval.readControlTimeRat(node.controls, ctrlName, hostInstant);
                  selfStationary = true;
                  for (let i = 0; i < schedule.length; i += 1) {
                    const rat = host.timeEval.readControlTimeRat(node.controls, ctrlName, schedule[i]!.instant);
                    if (rat.numerator * refRat.denominator !== refRat.numerator * rat.denominator) {
                      selfStationary = false;
                      break;
                    }
                  }
                }
              }
              stationary = selfStationary && compositorChildIds(node).every(visit);
              break;
            }
            case "color-space-convert":
              stationary = node.contract.temporal === "static" && compositorChildIds(node).every(visit);
              break;
            case "temporal":
              stationary = node.semantics === "shutter" && visit(node.input);
              break;
            case "image":
              stationary = true;
              break;
            case "video":
            case "canvas-leaf":
              stationary = false;
              break;
          }
        } finally {
          visiting.delete(id);
        }
        memo.set(id, stationary);
        return stationary;
      };

      return visit(rootId);
    }

    function isDirectSurfaceTemporalInput(inputId: string): boolean {
      const inputNode = compNodes[inputId];
      return inputNode !== undefined && inputNode.kind !== "temporal" && isDirectSurfaceProducer(inputNode);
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
          getFeedbackPrerollStart: (fbNodeId, targetPf, prerollFrames, clipOriginPf) => {
            const ovSig = getSubtreeOverrideSig(fbNodeId);
            const hKey = getFeedbackHistoryKey(fbNodeId, ovSig, outputDensity);
            return shaderFeedback.planPrerollStart(fbNodeId, targetPf, prerollFrames, clipOriginPf, ovSig, rootDensityKey, hKey);
          },
          getCanvasLeafPrerollStart: (leafNodeId, targetPf, prerollFrames, clipOriginPf) =>
            leaves.planPrerollStart(leafNodeId, targetPf, prerollFrames, clipOriginPf, getSubtreeOverrideSig(leafNodeId), rootDensity),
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
        let resolvedSpatial = base;
        if (node.clipRadiusParam !== undefined) {
          const r = Math.max(0, evalAnimatedParamOn<number>(host.timeEval, node, node.clipRadiusParam, inst, base.clipRadius ?? 0));
          if (r > 0) {
            resolvedSpatial = { ...base, clipRadius: r };
          } else if (base.clipRadius !== undefined) {
            const { clipRadius: _droppedRadius, ...rest } = base;
            resolvedSpatial = rest;
          }
        }
        if (node.stateOverride) {
          const merged: Record<string, unknown> = { ...resolvedSpatial };
          const ov = node.stateOverride;
          if (Object.prototype.hasOwnProperty.call(ov, "transform")) {
            if (ov.transform === null || ov.transform === undefined) delete merged.transform;
            else merged.transform = ov.transform;
          }
          if (Object.prototype.hasOwnProperty.call(ov, "opacity")) {
            if (ov.opacity === null || ov.opacity === undefined) delete merged.opacity;
            else merged.opacity = ov.opacity;
          }
          if (Object.prototype.hasOwnProperty.call(ov, "clip")) {
            if (ov.clip === null || ov.clip === undefined) delete merged.clip;
            else merged.clip = ov.clip;
          }
          if (ov.clipRadius !== undefined) {
            if (ov.clipRadius > 0) merged.clipRadius = ov.clipRadius;
            else delete merged.clipRadius;
          }
          result = merged as PictureSpatialEvaluation;
        } else {
          result = resolvedSpatial;
        }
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

    const mediaDrivenSubtreeCache = new Map<string, boolean>();
    const mediaDrivenSubtreeVisiting = new Set<string>();
    function isSubtreeDrivenSolelyByMedia(nodeId: string): boolean {
      const cached = mediaDrivenSubtreeCache.get(nodeId);
      if (cached !== undefined) return cached;
      if (mediaDrivenSubtreeVisiting.has(nodeId)) return false;
      const n = compNodes[nodeId];
      if (!n) return true;
      mediaDrivenSubtreeVisiting.add(nodeId);
      const ok = isNodeMediaDrivenOnly(n, {
        isChildMediaDriven: isSubtreeDrivenSolelyByMedia,
        rgbTransferHasGrain: rgbNode => {
          const baseTransfer = host.getRgbTransfers()[rgbNode.transfer];
          const rtNode = rgbNode as Extract<RuntimeCompositorNode, { readonly kind: "rgb-transfer" }>;
          return (baseTransfer?.detail?.grain ?? 0) !== 0
            || (rtNode.transferOverride?.detail?.grain ?? 0) !== 0;
        },
      });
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
      if (childNode !== undefined && isDirectSurfaceProducer(childNode)) {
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

    async function withSubframeInvariantCache<T>(enabled: boolean, fn: () => Promise<T>): Promise<T> {
      const prevInvCache = subframeInvariantCache;
      const localInvCache = enabled ? new Map<string, { readonly surf: CompositorSurface } | null>() : null;
      subframeInvariantCache = localInvCache;
      try {
        return await fn();
      } finally {
        subframeInvariantCache = prevInvCache;
        releaseSubframeInvariantCache(localInvCache);
      }
    }

    async function withSuspendedSubframeInvariantCache<T>(fn: () => Promise<T>): Promise<T> {
      const prevInvCache = subframeInvariantCache;
      subframeInvariantCache = null;
      try {
        return await fn();
      } finally {
        subframeInvariantCache = prevInvCache;
      }
    }

    const effectsEvalCtx: EffectsEvalContext = {
      gpu,
      host,
      leaves,
      passes,
      compNodes,
      sharedNodeSet,
      nodeIsLinear,
      surfaceFormatFor,
      nodeSupport,
      evalDynamic,
      evalMatteControl,
      quantizeRegion,
      compositeContentToken,
      acquireInputSurfaceOrHandoff,
      evalToSurface,
      renderIntoTarget,
    };

    const temporalEvalCtx: TemporalEvalContext = {
      gpu,
      media,
      signal,
      compInstanceSeq,
      activeDiscreteFrame,
      instantCacheKey,
      temporalScheduleFor,
      surfaceFormatFor,
      nodeSupport,
      quantizeRegion,
      getSubtreeOverrideSig,
      collectSubtreeMediaTokens,
      isShutterSubtreeStationary,
      tryAnalyzeShutterTransformChain,
      evalShutterTransformSample,
      shutterChainIsStationary,
      isDirectSurfaceTemporalInput,
      withSubframeInvariantCache,
      evalToSurface,
      renderIntoTarget,
    };

    const shaderEvalCtx: ShaderEvalContext = {
      gpu,
      host,
      media,
      passes,
      opticalFlow,
      shaderFeedback,
      space3dBspCache,
      comp,
      compNodes,
      videosById,
      policy,
      signal,
      clock,
      maxProgFrame,
      rootDensity,
      rootDensityKey,
      compInstanceSeq,
      feedbackSubtreeFingerprint: id => feedbackSubtreeFingerprintForState(state, id),
      requestedDepthNodes,
      isNodeActive,
      activeDiscreteFrame,
      instantCacheKey,
      nodeIsLinear,
      surfaceFormatFor,
      nodeSupport,
      evalDynamic,
      quantizeRegion,
      getSubtreeOverrideSig,
      makeEmptyAovSurface,
      findSpace3dNodeId,
      depthNodeKey,
      withSuspendedSubframeInvariantCache,
      acquireInputSurfaceOrHandoff,
      evalToSurface,
    };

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
      ): Promise<{ readonly source: CanvasImageSource; readonly contentToken: string } | null> {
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
            return img && img.kind === "bitmap" && img.bitmap.width > 0
              ? { source: img.bitmap, contentToken: `img:${curId}:${curNode.url}` }
              : null;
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
              && media.videoNormalizationPlan(activeInterp, hit.source) === null
              && activeInterp?.picture?.alphaMode !== "premultiplied"
            ) {
              return { source: hit.source as CanvasImageSource, contentToken: hit.contentToken };
            }
          }
        }
        const surf = await evalToSurface(childId, inputDensity, null, sampleInstant);
        if (!surf) return null;
        try {
          const canvas = await media.surfaceToInputCanvas(ownerNodeId, inputKey, surf, signal, nodeIsLinear(childId));
          return { source: canvas, contentToken: surf.contentToken };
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
        const hasLeafInputs = Boolean(node.inputs && Object.keys(node.inputs).length > 0);
        const resolveAllInputsWithSig = async (
          sampleInst: SampleInstant,
        ): Promise<{ readonly inputs: Map<string, CanvasImageSource> | null; readonly sig: string }> => {
          if (!hasLeafInputs || !node.inputs) return { inputs: null, sig: "" };
          const out = new Map<string, CanvasImageSource>();
          const parts: string[] = [];
          for (const [name, childId] of Object.entries(node.inputs)) {
            const resolved = await resolveCanvasInputSource(nodeId, childId, nodeId + ":" + name, density, sampleInst);
            if (resolved !== null) {
              out.set(name, resolved.source);
              parts.push(`${name}=${resolved.contentToken}`);
            } else {
              parts.push(`${name}=null`);
            }
          }
          return { inputs: out, sig: parts.join("|") };
        };
        const resolved = hasLeafInputs ? await resolveAllInputsWithSig(effInstant) : { inputs: null, sig: "" };
        const res = await leaves.renderCanvasLeaf(
          nodeId,
          node,
          effInstant,
          density,
          signal,
          resolved.inputs,
          isSeq && hasLeafInputs ? async stepInst => (await resolveAllInputsWithSig(stepInst)).inputs : undefined,
          getSubtreeOverrideSig(nodeId),
          resolved.sig,
        );
        if (res && nodeIsLinear(nodeId)) {
          const lin = gpu.runColorSpaceConvertPass(res, "srgb-to-linear", FLOAT16_FORMAT);
          lin.contentToken = res.contentToken + "|lin";
          if (res.pooled) gpu.releaseSurface(res);
          return lin;
        }
        return res;
      }
      if (node.kind === "temporal") {
        return await evalTemporalNode(temporalEvalCtx, nodeId, node, target, requestedRegion, density, inst);
      }
      if (
        node.kind === "color-space-convert"
        || node.kind === "rgb-transfer"
        || node.kind === "blur"
        || node.kind === "border"
        || node.kind === "shadow"
        || node.kind === "dissolve"
        || node.kind === "alpha-mix"
        || node.kind === "path-mask"
      ) {
        return await evalBuiltinEffectNode(effectsEvalCtx, nodeId, node, sup, target, requestedRegion, density, inst, df);
      }
      if (node.kind === "shader") {
        const ev = evalDynamic(nodeId, node, inst) as ShaderDynamicResult | null;
        const hasNonIdentityTransform = ev?.spatial?.transform !== undefined && !isIdentityMat4Approx(ev.spatial.transform);
        if (!hasNonIdentityTransform) {
          return await evalShaderNode(shaderEvalCtx, nodeId, node, requestedRegion, density, inst, mipmapped);
        }
        // Shader carries a non-identity spatial transform: fall through to general `renderIntoTarget`
        // rasterization so every `evalToSurface` caller receives the post-transform surface.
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
          isLinear: nodeIsLinear(nodeId),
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

    function drawTransformedWithClipIsolation(
      target: RenderTarget,
      targetRegion: PictureRect,
      targetW: number,
      targetH: number,
      surf: CompositorSurface,
      localMatrix: Mat4,
      worldMatrix: Mat4,
      nextWorld: Mat4,
      localOpacity: number,
      parentOpacity: number,
      clipRect: PictureRect | null,
      clipRadius: number,
      sup: PictureRect,
      density: number,
      isoFmt: OffscreenSurfaceFormat,
    ): void {
      if (clipRect && (!isAxisAligned2d(localMatrix) || (clipRadius > 0 && !isUniformAxisAligned2d(localMatrix)))) {
        const q2 = quantizeRegion(sup, density);
        const surf2 = gpu.acquireSurface(q2.width, q2.height, q2.region, isoFmt);
        try {
          const s2Target = surfTarget(surf2);
          gpu.clearTarget(s2Target, [0, 0, 0, 0]);
          gpu.drawQuad(s2Target, q2.region, q2.width, q2.height, surf.view!, surf.region, localMatrix, localOpacity, null, 0);
          gpu.drawQuad(target, targetRegion, targetW, targetH, surf2.view!, surf2.region, worldMatrix, parentOpacity, clipRect, clipRadius);
        } finally {
          gpu.releaseSurface(surf2);
        }
      } else {
        const mappedClip = clipRect ? unmapAxisAlignedRect(clipRect, localMatrix) : null;
        const mappedRadius = (clipRect && clipRadius > 0) ? (clipRadius / localMatrix[0]!) : 0;
        gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, nextWorld, parentOpacity * localOpacity, mappedClip, mappedRadius);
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
          if (isShutterSubtreeStationary(node.input, schedule, hostInstant, density)) {
            gpu.stats.temporalShutterBypassed += 1;
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, hostInstant, bypassShared);
            return;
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

      const isoFormatFor = (targetFmt: string, id: string): OffscreenSurfaceFormat =>
        (targetFmt === FLOAT16_FORMAT || surfaceFormatFor(id) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;

      const withOffscreenIsolation = async (
        region: PictureRect,
        isoDensity: number,
        fmt: OffscreenSurfaceFormat,
        render: (surf: CompositorSurface, sTarget: RenderTarget) => Promise<void>,
      ): Promise<void> => {
        if (region.width <= 0 || region.height <= 0) return;
        const q = quantizeRegion(region, isoDensity);
        const surf = gpu.acquireSurface(q.width, q.height, q.region, fmt);
        try {
          const sTarget = surfTarget(surf);
          gpu.clearTarget(sTarget, [0, 0, 0, 0]);
          await render(surf, sTarget);
        } finally {
          gpu.releaseSurface(surf);
        }
      };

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
              await withOffscreenIsolation(sup, density, blendFmt, async (isoSurf, isoTarget) => {
                for (const childId of node.children) {
                  await renderIntoTarget(childId, isoTarget, isoSurf.region, isoSurf.width, isoSurf.height, localMatrix, 1, node.clip ? node.reference : null, 0, childDensity, inst);
                }
                gpu.drawQuad(layerT, targetRegion, targetW, targetH, isoSurf.view!, isoSurf.region, worldMatrix, 1, clipRect, clipRadius);
              });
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
            gpu.blendU[3] = nodeIsLinear(nodeId) ? 1 : 0;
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
        const isoFmt = isoFormatFor(target.format, nodeId);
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
          await withOffscreenIsolation(childRect, childDensity, isoFmt, async (surf, sTarget) => {
            for (const childId of node.children) {
              await renderIntoTarget(childId, sTarget, surf.region, surf.width, surf.height, mat4Identity(), 1, null, 0, childDensity, inst);
            }
            drawTransformedWithClipIsolation(
              target, targetRegion, targetW, targetH,
              surf, localMatrix, worldMatrix, nextWorld,
              boxOpacity, opacity, clipRect, clipRadius, sup, density, isoFmt,
            );
          });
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
          await withOffscreenIsolation(sup, density, isoFmt, async (surf, sTarget) => {
            for (const childId of node.children) {
              await renderIntoTarget(childId, sTarget, surf.region, surf.width, surf.height, localMatrix, 1, null, 0, childDensity, inst);
            }
            gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, opacity * boxOpacity, clipRect, clipRadius);
          });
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
          const isoFmt = isoFormatFor(target.format, nodeId);
          await withOffscreenIsolation(nodeSupport(node.input, inst), childDensity, isoFmt, async (surf, sTarget) => {
            await renderIntoTarget(node.input, sTarget, surf.region, surf.width, surf.height, mat4Identity(), 1, null, 0, childDensity, inst);
            drawTransformedWithClipIsolation(
              target, targetRegion, targetW, targetH,
              surf, node.matrix, worldMatrix, nextWorld,
              remapOpacity, opacity, clipRect, clipRadius, sup, density, isoFmt,
            );
          });
          return;
        }
        if (clipRect) {
          const canPassThroughClip = isAxisAligned2d(node.matrix)
            && (clipRadius === 0 || isUniformAxisAligned2d(node.matrix));
          if (canPassThroughClip) {
            const scaledRadius = clipRadius > 0 ? (clipRadius / node.matrix[0]!) : 0;
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, nextOpacity, unmapAxisAlignedRect(clipRect, node.matrix), scaledRadius, childDensity, inst);
          } else {
            await withOffscreenIsolation(sup, density, isoFormatFor(target.format, nodeId), async (surf, sTarget) => {
              await renderIntoTarget(node.input, sTarget, surf.region, surf.width, surf.height, node.matrix, 1, null, 0, childDensity, inst);
              gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, nextOpacity, clipRect, clipRadius);
            });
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
          await withOffscreenIsolation(sup, density, isoFormatFor(target.format, nodeId), async (surf, sTarget) => {
            await renderIntoTarget(node.input, sTarget, surf.region, surf.width, surf.height, mat4Identity(), 1, node.rect, 0, density, inst);
            gpu.drawQuad(target, targetRegion, targetW, targetH, surf.view!, surf.region, worldMatrix, opacity, clipRect, clipRadius);
          });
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
          const isoFmt = isoFormatFor(target.format, nodeId);
          await withOffscreenIsolation(inputRect, childDensity, isoFmt, async (surf, sTarget) => {
            await renderIntoTarget(node.input, sTarget, surf.region, surf.width, surf.height, mat4Identity(), 1, localClip, localClipRadius, childDensity, inst);
            drawTransformedWithClipIsolation(
              target, targetRegion, targetW, targetH,
              surf, m, worldMatrix, nextWorld,
              op, opacity, clipRect, clipRadius, sup, density, isoFmt,
            );
          });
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
        const surf = await evalShaderNode(shaderEvalCtx, nodeId, node, shaderRequestedRegion, childDensity, inst, false);
        if (!surf) return;
        try {
          const isoFmt: OffscreenSurfaceFormat = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          drawTransformedWithClipIsolation(
            target, targetRegion, targetW, targetH,
            surf, m, worldMatrix, nextWorld,
            1, opacity, clipRect, clipRadius, sup, density, isoFmt,
          );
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
    const bgRgba = effectiveAlpha === "straight" ? [0, 0, 0, 0] as const : parseCssColor(effectiveBackground);
    const workingBgRgba = rootIsLinear ? srgbToLinearRgba(bgRgba) : bgRgba;
    const rootFormat: OffscreenSurfaceFormat = rootIsLinear ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const canvasRegion: PictureRect = { x: 0, y: 0, width: canvasW, height: canvasH };
    const directFastPath = !rootIsLinear && presentToScreen && packOutput === null && !gpu.brokenCanvasSwapchain && comp.canRenderDirectToScreen === true;

    if (directFastPath && policy?.holdOnProvisional) {
      const isSlotReady = (hit: {
        readonly gpuCacheKey?: string | null;
        readonly planarYuv?: { readonly width: number; readonly height: number } | null;
        readonly source: unknown;
      }): boolean => {
        if (hit.gpuCacheKey) return true;
        if (hit.planarYuv) return hit.planarYuv.width > 0 && hit.planarYuv.height > 0;
        const src = hit.source;
        if (!src) return false;
        const s = src as {
          readonly visibleRect?: { readonly width: number; readonly height: number };
          readonly codedWidth?: number; readonly codedHeight?: number;
          readonly displayWidth?: number; readonly displayHeight?: number;
          readonly width?: number; readonly height?: number;
        };
        const w = s.visibleRect?.width || s.codedWidth || s.displayWidth || s.width || 0;
        const h = s.visibleRect?.height || s.codedHeight || s.displayHeight || s.height || 0;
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
        const childTemporal = underTemporal
          || node.kind === "temporal"
          || (node.kind === "shader" && (
            node.temporalInputs !== undefined
            || (node.aovInputs !== undefined && Object.values(node.aovInputs).some(a => a.kind === "motion"))
          ));
        for (const cid of compositorChildIds(node)) {
          if (hasUnreadyDirectMedia(cid, childTemporal)) return true;
        }
        return false;
      };
      if (hasUnreadyDirectMedia(comp.root)) {
        return { hit: "hold", provisional: true, presented: false };
      }
    }

    const finishRootToTarget = (
      rootSurf: CompositorSurface,
      destTarget: RenderTarget,
      destFormat: string,
    ): void => {
      if (rootIsLinear) {
        gpu.runPackPass(
          destTarget.view,
          destFormat,
          pixelW,
          pixelH,
          rootSurf.view!,
          workingBgRgba,
          effectiveAlpha === "straight" ? 2 : 0,
          true,
          rootDisplayTransform,
          rootDitherStep8,
        );
      } else {
        gpu.clearTarget(destTarget, bgRgba);
        gpu.drawQuad(destTarget, canvasRegion, pixelW, pixelH, rootSurf.view!, canvasRegion, mat4Identity(), 1, null, 0);
      }
    };

    if (!gpu.brokenCanvasSwapchain) {
      if (gpu.canvas.width !== pixelW) gpu.canvas.width = pixelW;
      if (gpu.canvas.height !== pixelH) gpu.canvas.height = pixelH;
    }
    gpu.beginFrame();
    try {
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
              return { hit: "hold", provisional: true, presented: false };
            }
            if (gpu.brokenCanvasSwapchain) {
              const presentSurf = gpu.acquireSurface(pixelW, pixelH, canvasRegion);
              try {
                finishRootToTarget(rootSurf, surfTarget(presentSurf), OFFSCREEN_FORMAT);
                await gpu.presentTextureViaReadback(presentSurf.tex as GpuTexture, pixelW, pixelH, effectiveAlpha === "straight", signal);
              } finally {
                gpu.releaseSurface(presentSurf);
              }
            } else {
              if (gpu.canvas.width !== pixelW) gpu.canvas.width = pixelW;
              if (gpu.canvas.height !== pixelH) gpu.canvas.height = pixelH;
              const screenTex = gpu.ctx!.getCurrentTexture();
              const screenTarget: RenderTarget = { tex: screenTex, view: screenTex.createView(), format: gpu.presentationFormat, isScreen: true };
              finishRootToTarget(rootSurf, screenTarget, gpu.presentationFormat);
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
          } else if (!presentToScreen || !gpu.brokenCanvasSwapchain) {
            gpu.flushEncoder();
          }
        } finally {
          gpu.releaseSurface(rootSurf);
        }
      }
    } finally {
      gpu.discardPendingEncoder();
      releaseDagCache();
      releaseRequestedDepthNodes();
      gpu.endFrame();
    }
    gpu.assertAlive("renderFrame-commit");
    gpu.consumeGpuError("renderFrame-commit");
    return { hit: "miss", provisional: gpu.currentFrameProvisional, presented: Boolean(presentToScreen) };
  }

  return {
    segmentAt,
    staticSignatureAt,
    syncInstalledProgram,
    getFeedbackHistoryKey,
    clearCaches,
    renderFrame,
  };
}
