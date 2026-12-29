import type {
  PictureCompositorNode,
  PictureSpatialEvaluation,
  PictureUniformValue,
} from "../../gpu-compositor.js";
import type { SampleInstant } from "../../temporal-footprint.js";
import { evalAnimatedParamOn, evalUniformBindings } from "../animation-eval.js";
import type { ShaderDynamicResult } from "./eval-shader.js";
import { isIdentityMat4Approx } from "./frame-geometry.js";
import type { ShaderAndGradePasses } from "./passes.js";
import type { CompositorHostDeps, RuntimeCompositorNode } from "./types.js";

/**
 * Per-frame cached dynamic node evaluator (`evalDynamic`, Tier 0 override merging,
 * alpha-mix matte control evaluation, and identity-path `space-3d` lookup for depth AOVs).
 */

type AlphaMixNode = Extract<PictureCompositorNode, { readonly kind: "alpha-mix" }>;

export type DynamicNodeEvaluatorDeps = {
  readonly compNodes: Readonly<Record<string, RuntimeCompositorNode>>;
  readonly host: CompositorHostDeps;
  readonly passes: ShaderAndGradePasses;
  readonly rootInstant: SampleInstant;
  readonly rootDensity: number;
  readonly activeDiscreteFrame: (inst: SampleInstant) => number;
  readonly instantCacheKey: (inst: SampleInstant) => string;
  readonly isNodeActive: (nodeId: string, frame: number) => boolean;
};

export type DynamicNodeEvaluator = {
  evalDynamic(nodeId: string, node: RuntimeCompositorNode, inst?: SampleInstant): unknown;
  evalMatteControl(node: AlphaMixNode, inst: SampleInstant): { readonly feather: number; readonly opacity: number };
  findSpace3dNodeId(startId: string, sampleInst: SampleInstant): string | null;
};

export function createDynamicNodeEvaluator(deps: DynamicNodeEvaluatorDeps): DynamicNodeEvaluator {
  const {
    compNodes,
    host,
    passes,
    rootInstant,
    rootDensity,
    activeDiscreteFrame,
    instantCacheKey,
    isNodeActive,
  } = deps;
  const evalCache = new Map<string, unknown>();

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

  function evalMatteControl(node: AlphaMixNode, inst: SampleInstant): { readonly feather: number; readonly opacity: number } {
    const feather = Math.max(0, node.featherParam
      ? evalAnimatedParamOn<number>(host.timeEval, node, node.featherParam, inst, node.feather ?? 0)
      : (node.feather ?? 0));
    const rawOpacity = node.opacityParam
      ? evalAnimatedParamOn<number>(host.timeEval, node, node.opacityParam, inst, node.opacity ?? 1) * (node.opacityScale ?? 1)
      : (node.opacity ?? 1);
    return { feather, opacity: Math.max(0, Math.min(1, rawOpacity)) };
  }

  function findSpace3dNodeId(startId: string, sampleInst: SampleInstant): string | null {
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
  }

  return {
    evalDynamic,
    evalMatteControl,
    findSpace3dNodeId,
  };
}
