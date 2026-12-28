import type { PictureSpatialEvaluation } from "../../gpu-compositor.js";
import { compositorChildIds } from "../../node-descriptors.js";
import type { PictureRect } from "../../picture-space.js";
import { mat4Identity, mat4Multiply, mat4TranslateScale, type Mat4 } from "../../space-math.js";
import type { SampleInstant, TemporalSamplePoint } from "../../temporal-footprint.js";
import { evalAnimatedParamOn } from "../animation-eval.js";
import type { TimeMapEvaluator } from "../time-map-eval.js";
import { space3dShutterIsStationary, type Space3dEvaluation } from "./space3d-bsp.js";
import type { RuntimeCompositorNode } from "./types.js";

/**
 * Physical rotary shutter analysis: transform-chain collapse detection and table-driven
 * general subtree stationarity folding (`f(t_i) === f(t_0)` for all shutter samples).
 */

export type ShutterChainEntry = {
  readonly id: string;
  readonly node: Extract<RuntimeCompositorNode, { readonly kind: "spatial" | "remap" | "box" }>;
};

export type ShutterAnalysisContext = {
  readonly compNodes: Readonly<Record<string, RuntimeCompositorNode>>;
  readonly canvas: { readonly width: number; readonly height: number };
  readonly timeEval: TimeMapEvaluator;
  readonly isNodeActive: (nodeId: string, frame: number) => boolean;
  readonly isRuntimeSubframeInvariant: (nodeId: string) => boolean;
  readonly activeDiscreteFrame: (inst: SampleInstant) => number;
  readonly evalDynamic: (nodeId: string, node: RuntimeCompositorNode, inst: SampleInstant) => unknown;
  readonly nodeSupport: (nodeId: string, inst: SampleInstant) => PictureRect;
};

export function tryAnalyzeShutterTransformChain(
  ctx: ShutterAnalysisContext,
  startId: string,
  hostDf: number,
): { readonly chain: ShutterChainEntry[]; readonly baseId: string } | null {
  const chain: ShutterChainEntry[] = [];
  const seen = new Set<string>();
  let curId: string | undefined = startId;
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    const cur: RuntimeCompositorNode | undefined = ctx.compNodes[curId];
    if (!cur || !ctx.isNodeActive(curId, hostDf)) return null;
    if (cur.kind === "spatial") {
      if (ctx.isRuntimeSubframeInvariant(curId)) {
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
      if (ctx.isRuntimeSubframeInvariant(curId)) {
        return chain.length > 0 ? { chain, baseId: curId } : null;
      }
      chain.push({ id: curId, node: cur });
      curId = cur.children[0];
      continue;
    }
    if (ctx.isRuntimeSubframeInvariant(curId)) {
      return chain.length > 0 ? { chain, baseId: curId } : null;
    }
    return null;
  }
  return null;
}

export function evalShutterTransformSample(
  ctx: ShutterAnalysisContext,
  chain: readonly ShutterChainEntry[],
  sampleInstant: SampleInstant,
): { readonly mat: Mat4; readonly op: number } | null {
  let mat: Mat4 = mat4Identity();
  let op = 1;
  for (let i = 0; i < chain.length; i += 1) {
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
      const ev = (ctx.evalDynamic(id, node, sampleInstant) as PictureSpatialEvaluation | null) ?? {};
      if (ev.clip || ev.clipInset || (ev.clipRadius && ev.clipRadius > 0)) return null;
      op *= (ev.opacity ?? 1);
      if (ev.transform) mat = mat4Multiply(mat, ev.transform);
    }
  }
  return { mat, op };
}

export function shutterChainIsStationary(
  baseSup: PictureRect,
  samples: readonly { readonly mat: Mat4; readonly op: number }[],
): boolean {
  let refCorners: number[] | null = null;
  let refOp: number | null = null;
  const x0 = baseSup.x, y0 = baseSup.y, x1 = baseSup.x + baseSup.width, y1 = baseSup.y + baseSup.height;
  const corners: readonly (readonly [number, number])[] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    if (refOp === null) refOp = s.op;
    else if (Math.abs(s.op - refOp) > 0.002) return false;
    if (s.op <= 1e-5) continue;
    const m = s.mat;
    const projected: number[] = [];
    for (let c = 0; c < 4; c += 1) {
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

export function dynamicValuesClose(a: unknown, b: unknown, depth = 0): boolean {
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

export function isShutterSubtreeStationary(
  ctx: ShutterAnalysisContext,
  rootId: string,
  schedule: readonly TemporalSamplePoint[],
  hostInstant: SampleInstant,
  density: number,
): boolean {
  const hostDf = ctx.activeDiscreteFrame(hostInstant);
  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();

  const visit = (id: string): boolean => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return false;
    const node = ctx.compNodes[id];
    if (!node) return true;

    const hostActive = ctx.isNodeActive(id, hostDf);
    for (let i = 0; i < schedule.length; i += 1) {
      if (ctx.isNodeActive(id, ctx.activeDiscreteFrame(schedule[i]!.instant)) !== hostActive) {
        memo.set(id, false);
        return false;
      }
    }
    if (!hostActive) {
      memo.set(id, true);
      return true;
    }
    if (ctx.isRuntimeSubframeInvariant(id)) {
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
          const refEv = (ctx.evalDynamic(id, node, hostInstant) as PictureSpatialEvaluation | null) ?? {};
          const evaluated: { readonly mat: Mat4; readonly op: number }[] = [];
          let clipMatches = true;
          let allZeroOp = (refEv.opacity ?? 1) <= 1e-5;
          for (let i = 0; i < schedule.length; i += 1) {
            const ev = (ctx.evalDynamic(id, node, schedule[i]!.instant) as PictureSpatialEvaluation | null) ?? {};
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
              const childSup = ctx.nodeSupport(node.input, hostInstant);
              const testSup = childSup.width > 0 && childSup.height > 0
                ? childSup
                : { x: 0, y: 0, width: ctx.canvas.width, height: ctx.canvas.height };
              stationary = shutterChainIsStationary(testSup, evaluated) && visit(node.input);
            }
          }
          break;
        }
        case "space-3d": {
          const evaluations: (Space3dEvaluation | null)[] = [];
          for (let i = 0; i < schedule.length; i += 1) {
            evaluations.push(ctx.evalDynamic(id, node, schedule[i]!.instant) as Space3dEvaluation | null);
          }
          stationary = space3dShutterIsStationary(node, evaluations, density)
            && compositorChildIds(node).every(visit);
          break;
        }
        case "shader":
          stationary = (node.contract.temporal === "static" || node.feedback !== undefined)
            && compositorChildIds(node).every(visit);
          break;
        case "rgb-transfer": {
          let selfStationary = node.contract.temporal === "static";
          if (!selfStationary) {
            const refEv = ctx.evalDynamic(id, node, hostInstant);
            if (refEv !== null) {
              selfStationary = true;
              for (let i = 0; i < schedule.length; i += 1) {
                if (!dynamicValuesClose(ctx.evalDynamic(id, node, schedule[i]!.instant), refEv)) {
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
                const refVal = evalAnimatedParamOn(ctx.timeEval, node, paramName, hostInstant, undefined);
                for (let i = 0; i < schedule.length; i += 1) {
                  const val = evalAnimatedParamOn(ctx.timeEval, node, paramName, schedule[i]!.instant, undefined);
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
              const refVal = evalAnimatedParamOn<number>(ctx.timeEval, node, node.progressParam, hostInstant, node.progress ?? 1);
              selfStationary = true;
              for (let i = 0; i < schedule.length; i += 1) {
                const val = evalAnimatedParamOn<number>(ctx.timeEval, node, node.progressParam, schedule[i]!.instant, node.progress ?? 1);
                if (!dynamicValuesClose(val, refVal)) {
                  selfStationary = false;
                  break;
                }
              }
            } else if (typeof node.progress === "number") {
              selfStationary = true;
            } else {
              const ctrlName = node.progressControl ?? "progress";
              const refRat = ctx.timeEval.readControlTimeRat(node.controls, ctrlName, hostInstant);
              selfStationary = true;
              for (let i = 0; i < schedule.length; i += 1) {
                const rat = ctx.timeEval.readControlTimeRat(node.controls, ctrlName, schedule[i]!.instant);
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
