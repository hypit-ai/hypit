import type { PictureOutset } from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { rectExpand, rectExpandUniform, rectIntersect, rectShift, rectUnion } from "../../space-math.js";
import { MAX_RENDER_DENSITY, MIN_RENDER_DENSITY } from "../display-surface.js";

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
