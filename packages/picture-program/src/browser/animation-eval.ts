import { srgbToLinearScalar } from "@hypit/media";
import {
  divideRational,
  exactTemporalRational,
  rationalToNumber,
} from "@hypit/temporal/algebra";
import {
  evaluatePictureAnimatedTrack,
  evaluatePictureAnimatedTrackTangent,
  evaluatePictureAnimatedTrackVisible,
  parseHexRgba,
} from "../animation.js";
import type {
  PictureAnimatedTrack,
  PictureAnimatedValue,
  PictureBlendMode,
  PictureDissolveEasing,
  PictureUniformBinding,
  PictureUniformValue,
} from "../gpu-compositor.js";
import type { SampleInstant } from "../temporal-footprint.js";
import type { TimeMapEvaluator } from "./time-map-eval.js";

/** Shared quadratic easing curve for dissolve & declarative control-progress uniform bindings. */
export function evalDissolveEasing(x: number, kind: PictureDissolveEasing): number {
  if (kind === "ease-in") return x * x;
  if (kind === "ease-out") return 1 - (1 - x) * (1 - x);
  if (kind === "ease-in-out") return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
  return x;
}

/** Browser compositor bridge over the shared `@hypit/picture-program` animation kernel, plus blend modes and CSS color parsing. */

export const BLEND_MODES: Readonly<Record<PictureBlendMode, number>> = {
  normal: 0,
  multiply: 1,
  screen: 2,
  overlay: 3,
  darken: 4,
  lighten: 5,
  add: 6,
  difference: 7,
  "soft-light": 8,
  "hard-light": 9,
  hue: 10,
  saturation: 11,
  color: 12,
  luminosity: 13,
  "source-atop": 14,
  "stencil-alpha": 15,
  "silhouette-alpha": 16,
  "stencil-luma": 17,
  "silhouette-luma": 18,
};

export function parseColorRgb(val: unknown, fallback: readonly [number, number, number]): readonly [number, number, number] {
  if (typeof val === "string" && val.startsWith("#") && val.length >= 7) {
    const rgba = parseHexRgba(val);
    return [rgba[0], rgba[1], rgba[2]];
  }
  if (Array.isArray(val) && val.length >= 3) return [Number(val[0]), Number(val[1]), Number(val[2])];
  return fallback;
}

export function parseCssColor(value: string | undefined | null): [number, number, number, number] {
  if (!value || value === "transparent") return [0, 0, 0, 0];
  const s = value.trim().toLowerCase();
  if (s === "black") return [0, 0, 0, 1];
  if (s === "white") return [1, 1, 1, 1];
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16) / 255;
      const g = parseInt(hex[1]! + hex[1]!, 16) / 255;
      const b = parseInt(hex[2]! + hex[2]!, 16) / 255;
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      return [r * a, g * a, b * a, a];
    }
    if (hex.length === 6 || hex.length === 8) {
      const [r, g, b, a] = parseHexRgba(s);
      return [r * a, g * a, b * a, a];
    }
  }
  const rgba = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
  if (rgba) {
    const r = Number(rgba[1]) / 255;
    const g = Number(rgba[2]) / 255;
    const b = Number(rgba[3]) / 255;
    const a = rgba[4] !== undefined ? Number(rgba[4]) : 1;
    return [r * a, g * a, b * a, a];
  }
  return [0, 0, 0, 1];
}

export type AnimatedParamHost = {
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>> | undefined;
  readonly controls?: Readonly<Record<string, number>> | undefined;
  readonly uniformBindings?: Readonly<Record<string, PictureUniformBinding>> | undefined;
};

export function evalAnimatedParamOn<T = unknown>(
  timeEval: TimeMapEvaluator,
  host: AnimatedParamHost | null | undefined,
  name: string,
  instant: SampleInstant,
  fallback?: T,
): T {
  const track = host?.animatedParams?.[name];
  if (!track) return fallback as T;
  const tRat = timeEval.readControlTimeRat(host.controls, track.control ?? "time", instant);
  return evaluatePictureAnimatedTrack(track, tRat) as unknown as T;
}

export function evalAnimatedParamTangentOn(
  timeEval: TimeMapEvaluator,
  host: AnimatedParamHost | null | undefined,
  name: string,
  instant: SampleInstant,
): readonly number[] | null {
  const track = host?.animatedParams?.[name];
  if (!track) return null;
  const tRat = timeEval.readControlTimeRat(host.controls, track.control ?? "time", instant);
  return evaluatePictureAnimatedTrackTangent(track, tRat);
}

export function evalAnimatedParamVisibleOn(
  timeEval: TimeMapEvaluator,
  host: AnimatedParamHost | null | undefined,
  name: string,
  instant: SampleInstant,
): boolean {
  const track = host?.animatedParams?.[name];
  if (!track || !track.project3d) return true;
  const tRat = timeEval.readControlTimeRat(host.controls, track.control ?? "time", instant);
  return evaluatePictureAnimatedTrackVisible(track, tRat);
}

function clampOptional(value: number, min: number | undefined, max: number | undefined): number {
  let v = value;
  if (min !== undefined && v < min) v = min;
  if (max !== undefined && v > max) v = max;
  return v;
}

export function evalUniformBindings(
  timeEval: TimeMapEvaluator,
  node: AnimatedParamHost,
  instant: SampleInstant,
): Record<string, PictureUniformValue> | null {
  const bindings = node.uniformBindings;
  if (!bindings) return null;
  const out: Record<string, PictureUniformValue> = {};
  for (const [uName, spec] of Object.entries(bindings)) {
    if (typeof spec === "object" && "kind" in spec) {
      if (spec.kind === "vec") {
        const vec = new Array<number>(spec.components.length);
        for (let i = 0; i < spec.components.length; i += 1) {
          const comp = spec.components[i]!;
          if (typeof comp === "number") {
            vec[i] = comp;
          } else {
            const raw = evalAnimatedParamOn<number>(timeEval, node, comp.param, instant, comp.fallback ?? 0);
            const num = typeof raw === "number" && Number.isFinite(raw) ? raw : (comp.fallback ?? 0);
            vec[i] = clampOptional(num * (comp.scale ?? 1) + (comp.offset ?? 0), comp.min, comp.max);
          }
        }
        out[uName] = vec;
        continue;
      }
      if (spec.kind === "polar") {
        const rawAngle = spec.angleParam !== undefined
          ? evalAnimatedParamOn<number>(timeEval, node, spec.angleParam, instant, spec.angleFallback ?? 0)
          : (spec.angleFallback ?? 0);
        const angleVal = typeof rawAngle === "number" && Number.isFinite(rawAngle) ? rawAngle : (spec.angleFallback ?? 0);
        const rad = spec.angleUnit === "rad" ? angleVal : (angleVal * Math.PI) / 180;
        const rawRadius = spec.radiusParam !== undefined
          ? evalAnimatedParamOn<number>(timeEval, node, spec.radiusParam, instant, spec.radiusFallback ?? 0)
          : (spec.radiusFallback ?? 0);
        const radiusVal = typeof rawRadius === "number" && Number.isFinite(rawRadius) ? rawRadius : (spec.radiusFallback ?? 0);
        const r = clampOptional(radiusVal * (spec.radiusScale ?? 1), spec.minRadius, spec.maxRadius);
        out[uName] = [Math.cos(rad) * r, Math.sin(rad) * r];
        continue;
      }
      if (spec.kind === "control-progress") {
        const tRat = timeEval.readControlTimeRat(node.controls, spec.control, instant);
        const durRat = exactTemporalRational(spec.duration);
        const rawP = durRat.numerator > 0n
          ? Math.max(0, Math.min(1, rationalToNumber(divideRational(tRat, durRat))))
          : 1;
        out[uName] = evalDissolveEasing(rawP, spec.easing ?? "linear");
        continue;
      }
      continue;
    }
    const paramName = typeof spec === "string" ? spec : spec.param;
    const track = node.animatedParams?.[paramName];
    if (!track) continue;
    const val = evalAnimatedParamOn<PictureAnimatedValue | undefined>(timeEval, node, paramName, instant);
    if (val === undefined) continue;
    const scale = typeof spec === "object" && spec.scale !== undefined ? spec.scale : 1;
    const offset = typeof spec === "object" && spec.offset !== undefined ? spec.offset : 0;
    const min = typeof spec === "object" ? spec.min : undefined;
    const max = typeof spec === "object" ? spec.max : undefined;
    if (track.type === "number") {
      out[uName] = clampOptional((val as number) * scale + offset, min, max);
    } else if (track.type === "vec2" || track.type === "vec3") {
      out[uName] = (val as readonly number[]).map(v => clampOptional(v * scale + offset, min, max));
    } else if (track.type === "color") {
      const rgba = parseHexRgba(val as string);
      const colorFormat = typeof spec === "object" ? spec.colorFormat : undefined;
      if (colorFormat === "linear-rgba") {
        out[uName] = [srgbToLinearScalar(rgba[0]), srgbToLinearScalar(rgba[1]), srgbToLinearScalar(rgba[2]), rgba[3]];
      } else if (colorFormat === "linear-rgb") {
        out[uName] = [srgbToLinearScalar(rgba[0]), srgbToLinearScalar(rgba[1]), srgbToLinearScalar(rgba[2])];
      } else if (colorFormat === "rgba") {
        out[uName] = rgba;
      } else {
        out[uName] = [rgba[0], rgba[1], rgba[2]];
      }
    } else if (track.type === "boolean") {
      out[uName] = val ? 1 : 0;
    }
  }
  return out;
}
