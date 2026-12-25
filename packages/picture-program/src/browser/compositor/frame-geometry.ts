import type { PictureOutset } from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { rectExpand, rectExpandUniform, rectIntersect, rectShift, rectUnion } from "../../space-math.js";
import { MAX_RENDER_DENSITY, MIN_RENDER_DENSITY } from "../display-surface.js";

/**
 * Unified NF-5 spatial geometry, ROI/DoD work-region expansion, density quantization,
 * and region-alignment helpers shared across compositor frame evaluation.
 */

const DENSITY_QUANTIZATION_STEPS_PER_OCTAVE = 8;

export function expandOptionalOutset(rect: PictureRect, outset: PictureOutset | undefined): PictureRect {
  return outset ? rectExpand(rect, outset) : rect;
}

export function computeBlurWorkRegion(input: {
  readonly sup: PictureRect;
  readonly target: PictureRect;
  readonly requestedRegion: PictureRect | null;
  readonly blurMargin: number;
}): PictureRect {
  const { sup, target, requestedRegion, blurMargin } = input;
  return requestedRegion && blurMargin > 0
    ? rectIntersect(sup, rectExpandUniform(target, blurMargin))
    : target;
}

export function computeShadowWorkRegion(input: {
  readonly sup: PictureRect;
  readonly inputSup: PictureRect;
  readonly target: PictureRect;
  readonly requestedRegion: PictureRect | null;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly blurMargin: number;
}): PictureRect {
  const { sup, inputSup, target, requestedRegion, offsetX, offsetY, blurMargin } = input;
  const workBounds = rectUnion([sup, inputSup]);
  if (!requestedRegion) return workBounds;
  const casterRoi = rectExpandUniform(rectShift(target, -offsetX, -offsetY), blurMargin);
  return rectIntersect(workBounds, rectUnion([target, casterRoi]));
}

export function computeShaderWorkRegion(input: {
  readonly baseRegion: PictureRect;
  readonly currentRegion: PictureRect;
  readonly neighborUnion?: PictureRect | null;
  readonly requestedRegion: PictureRect | null;
  readonly inputMargin: PictureOutset | undefined;
  readonly hasFeedback: boolean;
}): { readonly outputRegion: PictureRect; readonly workRegion: PictureRect } {
  const { baseRegion, currentRegion, neighborUnion, requestedRegion, inputMargin, hasFeedback } = input;
  if (hasFeedback) {
    return { outputRegion: currentRegion, workRegion: currentRegion };
  }
  const boundUnion = neighborUnion && neighborUnion.width > 0 && neighborUnion.height > 0
    ? rectUnion([baseRegion, neighborUnion, currentRegion])
    : rectUnion([baseRegion, currentRegion]);
  if (inputMargin !== undefined) {
    const outputRegion = requestedRegion ? rectIntersect(currentRegion, requestedRegion) : currentRegion;
    if (outputRegion.width <= 0 || outputRegion.height <= 0) {
      return { outputRegion, workRegion: outputRegion };
    }
    const padded = rectIntersect(boundUnion, rectExpand(outputRegion, inputMargin));
    const workRegion = padded.width > 0 && padded.height > 0 ? rectUnion([outputRegion, padded]) : outputRegion;
    return { outputRegion, workRegion };
  }
  // Shaders without an explicit `inputMargin` may sample arbitrary non-local UVs across their full domain.
  const workRegion = neighborUnion && neighborUnion.width > 0 && neighborUnion.height > 0
    ? rectUnion([currentRegion, neighborUnion])
    : currentRegion;
  return { outputRegion: currentRegion, workRegion };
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
 * Geometric scale bucketing (1/8-octave steps = 2^(1/8) ≈ +9.05% max oversampling), following
 * browser compositor scale-bucket patterns so smooth 2D zoom animations reuse pooled offscreen
 * textures instead of allocating a distinct 1px-apart float16 texture on every frame/subframe.
 */
export function quantize2dChildDensity(baseDensity: number, factor: number): number {
  if (!Number.isFinite(factor) || factor <= 0) return baseDensity;
  if (Math.abs(factor - 1) <= 1e-4) return baseDensity;
  const clamped = Math.max(MIN_RENDER_DENSITY, Math.min(MAX_RENDER_DENSITY, factor));
  const quantized = Math.pow(
    2,
    Math.ceil(Math.log2(clamped) * DENSITY_QUANTIZATION_STEPS_PER_OCTAVE) / DENSITY_QUANTIZATION_STEPS_PER_OCTAVE,
  );
  return baseDensity * quantized;
}

export function quantizeRegion(
  rect: PictureRect,
  density: number,
  maxTexSize: number,
): { readonly region: PictureRect; readonly width: number; readonly height: number } {
  const d = Math.max(1e-3, density);
  const x = Math.floor(rect.x * d) / d;
  const y = Math.floor(rect.y * d) / d;
  let w = Math.max(1, Math.ceil((rect.x + rect.width - x) * d));
  let h = Math.max(1, Math.ceil((rect.y + rect.height - y) * d));
  if (w > maxTexSize || h > maxTexSize) {
    const k = Math.min(maxTexSize / w, maxTexSize / h);
    w = Math.max(1, Math.floor(w * k));
    h = Math.max(1, Math.floor(h * k));
  }
  return { region: { x, y, width: w / d, height: h / d }, width: w, height: h };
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
