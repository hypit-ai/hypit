import type { NleCanvas } from "@hypit/nle";
import { rational } from "@hypit/temporal/algebra";

export const CANVAS_MIN_SIDE = 2;
export const CANVAS_MAX_SIDE = 8192;

export type CanvasAspectPreset = {
  readonly id: string;
  readonly label: string;
  readonly numerator: number;
  readonly denominator: number;
};

export const CANVAS_ASPECT_PRESETS: readonly CanvasAspectPreset[] = [
  { id: "16:9", label: "16:9", numerator: 16, denominator: 9 },
  { id: "9:16", label: "9:16", numerator: 9, denominator: 16 },
  { id: "1:1", label: "1:1", numerator: 1, denominator: 1 },
  { id: "3:4", label: "3:4", numerator: 3, denominator: 4 },
  { id: "4:5", label: "4:5", numerator: 4, denominator: 5 },
  { id: "4:3", label: "4:3", numerator: 4, denominator: 3 },
  { id: "21:9", label: "21:9", numerator: 21, denominator: 9 },
] as const;

export type CanvasResolutionTier = {
  readonly id: string;
  readonly label: string;
  readonly shortEdge: number;
};

export const CANVAS_RESOLUTION_TIERS: readonly CanvasResolutionTier[] = [
  { id: "720p", label: "720p", shortEdge: 720 },
  { id: "1080p", label: "1080p", shortEdge: 1080 },
  { id: "1440p", label: "2K", shortEdge: 1440 },
  { id: "2160p", label: "4K", shortEdge: 2160 },
] as const;

export function clampEvenCanvasSide(value: number): number {
  const finite = Number.isFinite(value) ? value : 2;
  const clamped = Math.max(CANVAS_MIN_SIDE, Math.min(CANVAS_MAX_SIDE, Math.round(finite)));
  return Math.max(CANVAS_MIN_SIDE, Math.min(CANVAS_MAX_SIDE, Math.round(clamped / 2) * 2));
}

export function matchCanvasAspectPreset(canvas: NleCanvas): CanvasAspectPreset | undefined {
  if (canvas.width <= 0 || canvas.height <= 0) return undefined;
  const current = canvas.width / canvas.height;
  for (const preset of CANVAS_ASPECT_PRESETS) {
    const target = preset.numerator / preset.denominator;
    if (Math.abs(current - target) / target <= 0.02) return preset;
  }
  return undefined;
}

export function matchCanvasResolutionTier(canvas: NleCanvas): CanvasResolutionTier | undefined {
  const shortEdge = Math.min(canvas.width, canvas.height);
  return CANVAS_RESOLUTION_TIERS.find(tier => tier.shortEdge === shortEdge);
}

/**
 * Compute even-pixel canvas dimensions for a target aspect preset while preserving the active short edge
 * (e.g. `1920×1080` -> `9:16` yields `1080×1920`; `1080×1920` -> `4K` yields `2160×3840`).
 */
export function canvasForAspectPreset(preset: CanvasAspectPreset, shortEdge: number): NleCanvas {
  const baseShort = clampEvenCanvasSide(shortEdge);
  const portrait = preset.numerator < preset.denominator;
  if (portrait) {
    return {
      width: baseShort,
      height: clampEvenCanvasSide(baseShort * (preset.denominator / preset.numerator)),
    };
  }
  return {
    width: clampEvenCanvasSide(baseShort * (preset.numerator / preset.denominator)),
    height: baseShort,
  };
}

/**
 * Scale an arbitrary canvas to a target short-edge resolution tier while preserving its aspect ratio.
 */
export function canvasForResolutionTier(canvas: NleCanvas, shortEdge: number): NleCanvas {
  const matchedPreset = matchCanvasAspectPreset(canvas);
  if (matchedPreset !== undefined) {
    return canvasForAspectPreset(matchedPreset, shortEdge);
  }
  const baseShort = clampEvenCanvasSide(shortEdge);
  const ratio = canvas.width > 0 && canvas.height > 0 ? canvas.width / canvas.height : 16 / 9;
  if (canvas.width < canvas.height) {
    return {
      width: baseShort,
      height: clampEvenCanvasSide(baseShort / ratio),
    };
  }
  return {
    width: clampEvenCanvasSide(baseShort * ratio),
    height: baseShort,
  };
}

export function swapCanvasOrientation(canvas: NleCanvas): NleCanvas {
  return { width: canvas.height, height: canvas.width };
}

export function formatCanvasRatioLabel(canvas: NleCanvas): string {
  const preset = matchCanvasAspectPreset(canvas);
  if (preset !== undefined) return preset.label;
  if (Number.isSafeInteger(canvas.width) && Number.isSafeInteger(canvas.height) && canvas.width > 0 && canvas.height > 0) {
    const reduced = rational(BigInt(canvas.width), BigInt(canvas.height));
    if (reduced.numerator <= 32n && reduced.denominator <= 32n) {
      return `${reduced.numerator}:${reduced.denominator}`;
    }
  }
  const ratio = canvas.height > 0 ? canvas.width / canvas.height : 1;
  return `${Number(ratio.toPrecision(3))}:1`;
}

export function formatCanvasPixels(canvas: NleCanvas): string {
  return `${canvas.width}×${canvas.height}`;
}
