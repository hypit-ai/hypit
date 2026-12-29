import {
  PICTURE_GAUSSIAN_BLUR,
  resolveShaderBypassInputId,
  type PictureCompositorNode,
  type PictureOutset,
  type PictureSpatialEvaluation,
} from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import {
  mapAxisAlignedRect,
  mat4TranslateScale,
  projectPicture,
  rectEmpty,
  rectExpand,
  rectExpandUniform,
  rectIntersect,
  rectShift,
  rectUnion,
} from "../../space-math.js";
import {
  computeShaderTemporalTapInstant,
  type SampleClock,
  type SampleInstant,
  type TemporalSamplePoint,
} from "../../temporal-footprint.js";
import { MAX_RENDER_DENSITY, MIN_RENDER_DENSITY } from "../display-surface.js";
import type { ShaderDynamicResult } from "./eval-shader.js";
import type { RuntimeCompositorNode } from "./types.js";

/** Extra anti-aliasing padding (in logical pixels) around rasterized vector path masks. */
export const PATH_MASK_AA_MARGIN_PX = 2;

/**
 * Unified NF-5 spatial geometry, ROI/DoD work-region solver, density quantization,
 * and region-alignment helpers shared across compositor frame evaluation.
 */

const DENSITY_QUANTIZATION_STEPS_PER_OCTAVE = 8;

export type NodeWorkRegionSpec = {
  /** Node's full output domain (after pass/effect outset and clip). */
  readonly outputDomain: PictureRect;
  /** Maximum valid upstream sampling bounds (defaults to `outputDomain`). */
  readonly samplingBounds?: PictureRect;
  /** Optional parent-requested visible ROI (`null` = evaluate full `outputDomain`). */
  readonly requestedRegion: PictureRect | null;
  /**
   * Optional directional/uniform upstream sampling margin in local pixels:
   * - `number`: symmetric uniform margin (blur, feather, detail kernel, shadow blur).
   * - `PictureOutset`: directional margin (shader `inputMargin`).
   * - `"unbounded"`: non-local sampling (shader without explicit `inputMargin`); evaluates full domain.
   */
  readonly inputMargin?: number | PictureOutset | "unbounded" | undefined;
  /** Optional shifted upstream sampling offset (e.g. shadow caster shifted by `(-offsetX, -offsetY)`). */
  readonly inputShift?: readonly [number, number];
  /** When true, always evaluates the full `outputDomain` (e.g. stateful `shader.feedback` buffers). */
  readonly lockToFullDomain?: boolean;
};

/**
 * Single authoritative NF-5 ROI/DoD work-region solver replacing the 3 separate blur/shadow/shader
 * formulas. Returns both the tight `outputRegion` and the expanded `workRegion` required to
 * sample upstream pixels without border clamping artifacts.
 */
export function solveNodeWorkRegion(
  spec: NodeWorkRegionSpec,
): { readonly outputRegion: PictureRect; readonly workRegion: PictureRect } {
  const {
    outputDomain,
    samplingBounds = outputDomain,
    requestedRegion,
    inputMargin = 0,
    inputShift,
    lockToFullDomain = false,
  } = spec;

  if (lockToFullDomain) {
    return { outputRegion: outputDomain, workRegion: outputDomain };
  }
  if (inputMargin === "unbounded") {
    const workRegion = samplingBounds === outputDomain
      ? outputDomain
      : rectUnion([outputDomain, samplingBounds]);
    return { outputRegion: outputDomain, workRegion };
  }

  const outputRegion = requestedRegion ? rectIntersect(outputDomain, requestedRegion) : outputDomain;
  if (outputRegion.width <= 0 || outputRegion.height <= 0) {
    return { outputRegion, workRegion: outputRegion };
  }
  if (!requestedRegion) {
    const workRegion = inputShift !== undefined ? samplingBounds : outputDomain;
    return { outputRegion, workRegion };
  }

  let expanded: PictureRect;
  if (typeof inputMargin === "number") {
    const shifted = inputShift !== undefined
      ? rectShift(outputRegion, inputShift[0], inputShift[1])
      : outputRegion;
    expanded = inputMargin > 0 ? rectExpandUniform(shifted, inputMargin) : shifted;
    if (inputShift !== undefined) {
      expanded = rectUnion([outputRegion, expanded]);
    }
  } else {
    expanded = rectExpand(outputRegion, inputMargin);
  }

  const clamped = rectIntersect(samplingBounds, expanded);
  const workRegion = clamped.width > 0 && clamped.height > 0
    ? rectUnion([outputRegion, clamped])
    : outputRegion;
  return { outputRegion, workRegion };
}

export function computeSpatialClip(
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
 * Single parameterized geometric density quantizer (`2^(ceil(log2(scale) * stepsPerOctave) / stepsPerOctave)`),
 * unifying 2D child zoom bucketing, 3D surface density estimation, and static leaf rasterization.
 */
export function quantizeDensityScale(
  scale: number,
  options: { readonly min?: number; readonly max?: number; readonly stepsPerOctave?: number } = {},
): number {
  const min = options.min ?? MIN_RENDER_DENSITY;
  const max = options.max ?? MAX_RENDER_DENSITY;
  const steps = options.stepsPerOctave ?? DENSITY_QUANTIZATION_STEPS_PER_OCTAVE;
  if (!Number.isFinite(scale) || scale <= 0) return Math.max(min, Math.min(max, 1));
  if (Math.abs(scale - 1) <= 1e-4 && min <= 1 && max >= 1) return 1;
  const clamped = Math.max(min, Math.min(max, scale));
  return Math.pow(2, Math.ceil(Math.log2(clamped) * steps) / steps);
}

/**
 * Geometric scale bucketing (1/8-octave steps = 2^(1/8) ≈ +9.05% max oversampling), following
 * browser compositor scale-bucket patterns so smooth 2D zoom animations reuse pooled offscreen
 * textures instead of allocating a distinct 1px-apart float16 texture on every frame/subframe.
 */
export function quantize2dChildDensity(baseDensity: number, factor: number): number {
  if (!Number.isFinite(factor) || factor <= 0) return baseDensity;
  if (Math.abs(factor - 1) <= 1e-4) return baseDensity;
  return baseDensity * quantizeDensityScale(factor);
}

export function quantizeRegion(
  rect: PictureRect,
  density: number,
  maxTexSize: number,
): { readonly region: PictureRect; readonly width: number; readonly height: number } {
  const d = Math.max(1e-3, density);
  const x = Math.floor(rect.x * d) / d;
  const y = Math.floor(rect.y * d) / d;
  const rawW = Math.max(1, Math.ceil((rect.x + rect.width - x) * d));
  const rawH = Math.max(1, Math.ceil((rect.y + rect.height - y) * d));
  let w = rawW;
  let h = rawH;
  if (w > maxTexSize || h > maxTexSize) {
    const k = Math.min(maxTexSize / w, maxTexSize / h);
    w = Math.max(1, Math.floor(w * k));
    h = Math.max(1, Math.floor(h * k));
  }
  return { region: { x, y, width: rawW / d, height: rawH / d }, width: w, height: h };
}

export function rectsApproxEqual(a: PictureRect, b: PictureRect, eps = 1e-3): boolean {
  return Math.abs(a.x - b.x) <= eps
    && Math.abs(a.y - b.y) <= eps
    && Math.abs(a.width - b.width) <= eps
    && Math.abs(a.height - b.height) <= eps;
}

export function isIdentityMat4Approx(m: readonly number[] | undefined): boolean {
  if (!m || m.length !== 16) return true;
  return Math.abs(m[0]! - 1) <= 1e-5 && Math.abs(m[1]!) <= 1e-5 && Math.abs(m[2]!) <= 1e-5 && Math.abs(m[3]!) <= 1e-5
    && Math.abs(m[4]!) <= 1e-5 && Math.abs(m[5]! - 1) <= 1e-5 && Math.abs(m[6]!) <= 1e-5 && Math.abs(m[7]!) <= 1e-5
    && Math.abs(m[8]!) <= 1e-5 && Math.abs(m[9]!) <= 1e-5 && Math.abs(m[10]! - 1) <= 1e-5 && Math.abs(m[11]!) <= 1e-5
    && Math.abs(m[12]!) <= 1e-5 && Math.abs(m[13]!) <= 1e-5 && Math.abs(m[14]!) <= 1e-5 && Math.abs(m[15]! - 1) <= 1e-5;
}

type TemporalNode = Extract<PictureCompositorNode, { readonly kind: "temporal" }>;
type PathMaskNode = Extract<PictureCompositorNode, { readonly kind: "path-mask" }>;

type EvaluatedPathMaskSupportState = {
  readonly opacity: number;
  readonly expansion: number;
  readonly feather: number;
  readonly shapes: readonly {
    readonly invert?: boolean;
    readonly path: {
      readonly points: readonly {
        readonly p: readonly [number, number];
        readonly in?: readonly [number, number];
        readonly out?: readonly [number, number];
      }[];
    };
  }[];
};

export type NodeSupportEvaluatorDeps = {
  readonly compNodes: Readonly<Record<string, RuntimeCompositorNode>>;
  readonly rootInstant: SampleInstant;
  readonly clock: SampleClock;
  readonly maxProgFrame: number;
  readonly activeDiscreteFrame: (inst: SampleInstant) => number;
  readonly instantCacheKey: (inst: SampleInstant) => string;
  readonly isNodeActive: (nodeId: string, frame: number) => boolean;
  readonly evalDynamic: (nodeId: string, node: RuntimeCompositorNode, inst?: SampleInstant) => unknown;
  readonly temporalScheduleFor: (node: TemporalNode, center: SampleInstant) => readonly TemporalSamplePoint[];
  readonly evalPathMaskState: (node: PathMaskNode, inst: SampleInstant) => EvaluatedPathMaskSupportState;
};

export type NodeSupportEvaluator = {
  nodeSupport(nodeId: string, inst?: SampleInstant): PictureRect;
  shaderPreTransformSupport(
    nodeId: string,
    node: Extract<RuntimeCompositorNode, { readonly kind: "shader" }>,
    inst: SampleInstant,
  ): PictureRect;
};

/**
 * Per-frame cached geometric support-bounds evaluator (`nodeSupport` & `shaderPreTransformSupport`)
 * for all Layer 2 compositor DAG node kinds.
 */
export function createNodeSupportEvaluator(deps: NodeSupportEvaluatorDeps): NodeSupportEvaluator {
  const {
    compNodes,
    rootInstant,
    clock,
    maxProgFrame,
    activeDiscreteFrame,
    instantCacheKey,
    isNodeActive,
    evalDynamic,
    temporalScheduleFor,
    evalPathMaskState,
  } = deps;
  const supportCache = new Map<string, PictureRect>();

  function shaderPreTransformSupport(
    nodeId: string,
    node: Extract<RuntimeCompositorNode, { readonly kind: "shader" }>,
    inst: SampleInstant,
  ): PictureRect {
    const ev = evalDynamic(nodeId, node, inst) as ShaderDynamicResult | null;
    const sp = ev?.spatial ?? {};
    const bypassId = resolveShaderBypassInputId(node, ev?.uniforms, sp);
    if (bypassId !== null) {
      return nodeSupport(bypassId, inst);
    }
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
      const st = evalPathMaskState(node, inst);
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

  return {
    nodeSupport,
    shaderPreTransformSupport,
  };
}
