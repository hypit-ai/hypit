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
  PictureUniformBinding,
  PictureUniformValue,
} from "../gpu-compositor.js";
import type { SampleInstant } from "../temporal-footprint.js";
import type { TimeMapEvaluator } from "./time-map-eval.js";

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

export function evalUniformBindings(
  timeEval: TimeMapEvaluator,
  node: AnimatedParamHost,
  instant: SampleInstant,
): Record<string, PictureUniformValue> | null {
  const bindings = node.uniformBindings;
  if (!bindings) return null;
  const out: Record<string, PictureUniformValue> = {};
  for (const [uName, spec] of Object.entries(bindings)) {
    const paramName = typeof spec === "string" ? spec : spec.param;
    const track = node.animatedParams?.[paramName];
    if (!track) continue;
    const val = evalAnimatedParamOn<PictureAnimatedValue | undefined>(timeEval, node, paramName, instant);
    if (val === undefined) continue;
    const scale = typeof spec === "object" && spec.scale !== undefined ? spec.scale : 1;
    const offset = typeof spec === "object" && spec.offset !== undefined ? spec.offset : 0;
    if (track.type === "number") {
      out[uName] = (val as number) * scale + offset;
    } else if (track.type === "vec2" || track.type === "vec3") {
      out[uName] = (val as readonly number[]).map(v => v * scale + offset);
    } else if (track.type === "color") {
      const rgba = parseHexRgba(val as string);
      out[uName] = typeof spec === "object" && spec.colorFormat === "rgba" ? rgba : [rgba[0], rgba[1], rgba[2]];
    } else if (track.type === "boolean") {
      out[uName] = val ? 1 : 0;
    }
  }
  return out;
}
