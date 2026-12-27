import {
  evalSpatialSpanAtProgress,
  evaluateAnimationEasing,
  evaluateCompiledSpatialRawWithTangent,
  evaluatePictureAnimatedTrack,
  evaluatePictureAnimatedTrackWithTangent,
  getCompiledKeyframeRats,
  getSpatialPlan,
  interpolateOklabHexColor,
  interpolatePicturePaths,
  isZeroSpatialTangent,
  makeSpatialSubSegment,
  subdivideSpatialCubic,
  type PictureAnimatedTrack,
  type PicturePointProjection3d,
  type SpatialVec,
} from "@hypit/picture-program";
import {
  addExactTemporalValues,
  addRational,
  assertExactTemporalValue,
  compareExactTemporalValues,
  compareRational,
  decimalToRational,
  divideRational,
  exactTemporalRational,
  exactTemporalZero,
  formatExactRationalWire,
  multiplyRational,
  parseExactRationalWire,
  rational,
  rationalToNumber,
  subtractExactTemporalValues,
  subtractRational,
  type ExactRationalWire,
  type ExactTemporalValue,
  type Rational,
  type TemporalRange,
} from "@hypit/temporal/algebra";

export const nleEasingNames = ["linear", "hold", "ease", "ease-in", "ease-out", "ease-in-out"] as const;
export type NleEasingName = typeof nleEasingNames[number];

export type NleCubicBezierEasing = {
  readonly cubicBezier: readonly [number, number, number, number];
};

export type NleEasing = NleEasingName | NleCubicBezierEasing;

export const nleAnimationLoops = ["cycle", "pingpong", "offset", "continue"] as const;
export type NleAnimationLoop = typeof nleAnimationLoops[number];
export type NleDiscreteAnimationLoop = "cycle" | "pingpong";

export const nleAnimatedValueTypes = ["number", "vec2", "vec3", "color", "boolean", "string", "path"] as const;
export type NleAnimatedValueType = typeof nleAnimatedValueTypes[number];

export type NleAnimatedVec2 = readonly [number, number];
export type NleAnimatedVec3 = readonly [number, number, number];

export type NlePathPoint = {
  /** Vertex position [x, y] (normalized [0..1] relative to reference box for masks & vector shapes). */
  readonly p: NleAnimatedVec2;
  /** Optional incoming cubic Bezier handle offset relative to `p` (default [0, 0]). */
  readonly in?: NleAnimatedVec2;
  /** Optional outgoing cubic Bezier handle offset relative to `p` (default [0, 0]). */
  readonly out?: NleAnimatedVec2;
};

export type NleAnimatedPath = {
  readonly closed: boolean;
  readonly points: readonly NlePathPoint[];
};

export type NleAnimatedValue = number | NleAnimatedVec2 | NleAnimatedVec3 | string | boolean | NleAnimatedPath;

export type NleKeyframe<V extends NleAnimatedValue = number> = {
  /** Exact offset from the anchored edge (start: from 0; end: signed offset from item duration, typically <= 0). */
  readonly at: ExactTemporalValue;
  readonly value: V;
  /** Anchor edge. Defaults to "start". Forbidden on Composition-clock hosts. */
  readonly edge?: "start" | "end";
  /** Interpolation from this keyframe to the next keyframe. Defaults to "linear" (continuous) or "hold" (discrete). */
  readonly easing?: NleEasing;
};

export type NleSpatialAnchorKeyframe<V extends NleAnimatedVec2 | NleAnimatedVec3> = NleKeyframe<V> & {
  /** Incoming spatial cubic Bezier handle offset relative to `value` (default zero). */
  readonly inTangent?: V;
  /** Outgoing spatial cubic Bezier handle offset relative to `value` (default zero). */
  readonly outTangent?: V;
  readonly roving?: false;
};

export type NleSpatialRovingKeyframe<V extends NleAnimatedVec2 | NleAnimatedVec3> = {
  /** Interior floating waypoint timed automatically by arc length across its enclosing anchor span. */
  readonly roving: true;
  readonly value: V;
  /** Incoming spatial cubic Bezier handle offset relative to `value` (default zero). */
  readonly inTangent?: V;
  /** Outgoing spatial cubic Bezier handle offset relative to `value` (default zero). */
  readonly outTangent?: V;
};

export type NleSpatialKeyframe<V extends NleAnimatedVec2 | NleAnimatedVec3> =
  | NleSpatialAnchorKeyframe<V>
  | NleSpatialRovingKeyframe<V>;

export const nleValueComponents = ["x", "y", "z"] as const;
export type NleValueComponent = typeof nleValueComponents[number];

export function nleValueComponentIndex(component: NleValueComponent): 0 | 1 | 2 {
  return component === "x" ? 0 : component === "y" ? 1 : 2;
}

export type NleNumberKeyframeTrack = {
  readonly type?: "number";
  readonly loop?: NleAnimationLoop;
  readonly keyframes: readonly NleKeyframe<number>[];
};

export type NleVec2KeyframeTrack = {
  readonly type: "vec2";
  readonly loop?: NleAnimationLoop;
  readonly keyframes: readonly NleSpatialKeyframe<NleAnimatedVec2>[];
};

export type NleVec3KeyframeTrack = {
  readonly type: "vec3";
  readonly loop?: NleAnimationLoop;
  readonly keyframes: readonly NleSpatialKeyframe<NleAnimatedVec3>[];
};

export type NleColorKeyframeTrack = {
  readonly type: "color";
  readonly loop?: NleDiscreteAnimationLoop;
  readonly keyframes: readonly NleKeyframe<string>[];
};

export type NleBooleanKeyframeTrack = {
  readonly type: "boolean";
  readonly loop?: NleDiscreteAnimationLoop;
  readonly keyframes: readonly NleKeyframe<boolean>[];
};

export type NleStringKeyframeTrack = {
  readonly type: "string";
  readonly loop?: NleDiscreteAnimationLoop;
  readonly keyframes: readonly NleKeyframe<string>[];
};

export type NlePathKeyframeTrack = {
  readonly type: "path";
  readonly loop?: NleDiscreteAnimationLoop;
  readonly keyframes: readonly NleKeyframe<NleAnimatedPath>[];
};

export type NleKeyframeAnimatedTrack =
  | NleNumberKeyframeTrack
  | NleVec2KeyframeTrack
  | NleVec3KeyframeTrack
  | NleColorKeyframeTrack
  | NleBooleanKeyframeTrack
  | NleStringKeyframeTrack
  | NlePathKeyframeTrack;

type NleAffineRemapValue<T extends NleAnimatedValueType> =
  T extends "number" ? number
    : T extends "vec2" ? number | NleAnimatedVec2
    : T extends "vec3" ? number | NleAnimatedVec3
    : number | NleAnimatedVec2 | NleAnimatedVec3;

/** Reference to a Composition-level `<val>` channel on the Composition clock, with optional component extraction & affine remap. */
export type NleValueChannelRefTrack<T extends NleAnimatedValueType = NleAnimatedValueType> = {
  readonly ref: string;
  readonly type?: T;
  readonly component?: NleValueComponent;
  readonly scale?: NleAffineRemapValue<T>;
  readonly offset?: NleAffineRemapValue<T>;
  readonly min?: number;
  readonly max?: number;
};

/** Deterministic 3D->2D point projection from a `<space>` surface item or `<rig>` onto the Composition canvas. */
export type NlePointProjection3dTrack<T extends "vec2" | "number" = "vec2" | "number"> = {
  readonly projectSpace: string;
  readonly projectTarget?: string;
  readonly projectRig?: string;
  readonly projectPoint?: NleAnimatedVec3;
  readonly type?: T;
  readonly component?: "x" | "y";
  readonly scale?: T extends "number" ? number : number | NleAnimatedVec2;
  readonly offset?: T extends "number" ? number : number | NleAnimatedVec2;
  readonly min?: number;
  readonly max?: number;
};

export type NleNumberAnimatedTrack =
  | NleNumberKeyframeTrack
  | NleValueChannelRefTrack<"number">
  | NlePointProjection3dTrack<"number">;

export type NleVec2AnimatedTrack =
  | NleVec2KeyframeTrack
  | NleValueChannelRefTrack<"vec2">
  | NlePointProjection3dTrack<"vec2">;

export type NleVec3AnimatedTrack =
  | NleVec3KeyframeTrack
  | NleValueChannelRefTrack<"vec3">;

export type NleColorAnimatedTrack =
  | NleColorKeyframeTrack
  | NleValueChannelRefTrack<"color">;

export type NleBooleanAnimatedTrack =
  | NleBooleanKeyframeTrack
  | NleValueChannelRefTrack<"boolean">;

export type NleStringAnimatedTrack =
  | NleStringKeyframeTrack
  | NleValueChannelRefTrack<"string">;

export type NlePathAnimatedTrack =
  | NlePathKeyframeTrack
  | NleValueChannelRefTrack<"path">;

export type NleAnimatedTrack =
  | NleKeyframeAnimatedTrack
  | NleValueChannelRefTrack
  | NlePointProjection3dTrack;

export type NleAnimationMap = Readonly<Record<string, NleAnimatedTrack>>;

export type NleAnimatedNumber = number | NleNumberAnimatedTrack;

export type NleAnimatedBounds = {
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: number;
  readonly exclusiveMax?: number;
};

export type NleAnimatedTrackAssertOptions = {
  readonly expectedType?: NleAnimatedValueType | readonly NleAnimatedValueType[];
  readonly allowEndEdge?: boolean;
  readonly allowAutoOrient?: boolean;
  readonly allowRef?: boolean;
  readonly allowProject3d?: boolean;
  readonly bounds?: NleAnimatedBounds;
};

export type NleAnimationCompileContext = {
  readonly resolveVal?: (id: string) => NleKeyframeAnimatedTrack | undefined;
  readonly resolveProject3d?: (track: NlePointProjection3dTrack) => PicturePointProjection3d;
  readonly compDuration?: ExactTemporalValue;
};

const HEX_COLOR = /^#(?:[\da-f]{6}|[\da-f]{8})$/iu;
const PROPERTY_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/u;

const ZERO_RATIONAL: Rational = rational(0n, 1n);

function offsetToRat(offset: number | ExactTemporalValue): Rational {
  if (typeof offset === "number") return offset === 0 ? ZERO_RATIONAL : decimalToRational(offset);
  return exactTemporalRational(offset);
}

function toEvalRational(at: ExactTemporalValue | Rational): Rational {
  return "ticks" in at ? exactTemporalRational(at) : at;
}

function resolvedKeyframeTime(
  kf: { readonly at: ExactTemporalValue; readonly edge?: "start" | "end" },
  itemDuration: ExactTemporalValue,
  timeOffset: number | ExactTemporalValue,
): { readonly t: ExactRationalWire; readonly rat: Rational } {
  const resolved = kf.edge === "end" ? addExactTemporalValues(itemDuration, kf.at) : kf.at;
  const r = exactTemporalRational(resolved);
  const offR = offsetToRat(timeOffset);
  const rat = offR.numerator === 0n ? r : addRational(r, offR);
  return {
    t: formatExactRationalWire(rat),
    rat,
  };
}

export function isNleKeyframeAnimatedTrack(value: unknown): value is NleKeyframeAnimatedTrack {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Array.isArray((value as { keyframes?: unknown }).keyframes);
}

export function isNleValueChannelRefTrack(value: unknown): value is NleValueChannelRefTrack {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && typeof (value as { ref?: unknown }).ref === "string";
}

export function isNlePointProjection3dTrack(value: unknown): value is NlePointProjection3dTrack {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && typeof (value as { projectSpace?: unknown }).projectSpace === "string";
}

export function nleAnimatedTrackType(track: NleAnimatedTrack): NleAnimatedValueType {
  if (isNlePointProjection3dTrack(track)) {
    return track.component !== undefined ? "number" : "vec2";
  }
  if (isNleValueChannelRefTrack(track)) {
    if (track.component !== undefined) return "number";
    return track.type ?? "number";
  }
  return track.type ?? "number";
}

export function isNleAnimatedTrack(value: unknown): value is NleAnimatedTrack {
  return isNleKeyframeAnimatedTrack(value) || isNleValueChannelRefTrack(value) || isNlePointProjection3dTrack(value);
}

export function assertNleAnimatedPropertyPath(path: unknown, label: string): asserts path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > 256) {
    throw new Error(`${label} must be a non-empty property path.`);
  }
  const segments = path.split(".");
  if (segments.some(segment => !PROPERTY_SEGMENT.test(segment))) {
    throw new Error(`${label} "${path}" has an invalid property path segment.`);
  }
}

export function assertNleEasing(value: unknown, label: string): asserts value is NleEasing {
  if (typeof value === "string") {
    if (!nleEasingNames.some(name => name === value)) {
      throw new Error(`${label} must be a supported easing name.`);
    }
    return;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an easing name or cubicBezier object.`);
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "cubicBezier") {
    throw new Error(`${label} must contain only cubicBezier.`);
  }
  const bezier = (value as { cubicBezier: unknown }).cubicBezier;
  if (!Array.isArray(bezier) || bezier.length !== 4
    || !bezier.every(entry => typeof entry === "number" && Number.isFinite(entry))) {
    throw new Error(`${label}.cubicBezier requires four finite numbers.`);
  }
  const [x1, , x2] = bezier as unknown as readonly [number, number, number, number];
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) {
    throw new Error(`${label}.cubicBezier X control points must lie in [0, 1].`);
  }
}

export function parseNleEasing(raw: string, label: string): NleEasing {
  if (nleEasingNames.some(name => name === raw)) return raw as NleEasingName;
  const match = /^cubic-bezier\(\s*([^,\s]+)\s*,\s*([^,\s]+)\s*,\s*([^,\s]+)\s*,\s*([^,\s]+)\s*\)$/u.exec(raw);
  if (match === null) throw new Error(`${label} has invalid easing ${raw}.`);
  const parsed = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  const easing: NleCubicBezierEasing = { cubicBezier: parsed };
  assertNleEasing(easing, label);
  return easing;
}

export function formatNleEasing(easing: NleEasing): string {
  if (typeof easing === "string") return easing;
  const [x1, y1, x2, y2] = easing.cubicBezier;
  return `cubic-bezier(${x1},${y1},${x2},${y2})`;
}

function assertNumericBounds(value: number, label: string, bounds?: NleAnimatedBounds): void {
  if (!Number.isFinite(value)) throw new Error(`${label} must be a finite number.`);
  if (bounds?.min !== undefined && value < bounds.min) {
    throw new Error(`${label} must be at least ${bounds.min}.`);
  }
  if (bounds?.exclusiveMin !== undefined && value <= bounds.exclusiveMin) {
    throw new Error(`${label} must be greater than ${bounds.exclusiveMin}.`);
  }
  if (bounds?.max !== undefined && value > bounds.max) {
    throw new Error(`${label} must be at most ${bounds.max}.`);
  }
  if (bounds?.exclusiveMax !== undefined && value >= bounds.exclusiveMax) {
    throw new Error(`${label} must be less than ${bounds.exclusiveMax}.`);
  }
}

function normalizeScalar(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function isZeroPair(pair: NleAnimatedVec2 | undefined): boolean {
  return pair === undefined || (pair[0] === 0 && pair[1] === 0);
}

export function assertNlePath(value: unknown, label: string): asserts value is NleAnimatedPath {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a path object.`);
  }
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (key !== "closed" && key !== "points") {
      throw new Error(`${label} contains unknown property ${key}.`);
    }
  }
  if (typeof candidate.closed !== "boolean") {
    throw new Error(`${label}.closed must be a boolean.`);
  }
  if (!Array.isArray(candidate.points) || candidate.points.length < 2) {
    throw new Error(`${label}.points must contain at least 2 vertices.`);
  }
  for (let i = 0; i < candidate.points.length; i += 1) {
    const pt = candidate.points[i];
    if (typeof pt !== "object" || pt === null || Array.isArray(pt)) {
      throw new Error(`${label}.points[${i}] must be an object.`);
    }
    const rec = pt as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (key !== "p" && key !== "in" && key !== "out") {
        throw new Error(`${label}.points[${i}] contains unknown property ${key}.`);
      }
    }
    const assertPair = (v: unknown, field: string) => {
      if (!Array.isArray(v) || v.length !== 2 || !v.every(n => typeof n === "number" && Number.isFinite(n))) {
        throw new Error(`${label}.points[${i}].${field} must be a finite [x, y] pair.`);
      }
    };
    assertPair(rec.p, "p");
    if (rec.in !== undefined) assertPair(rec.in, "in");
    if (rec.out !== undefined) assertPair(rec.out, "out");
  }
}

export function normalizeNlePath(path: NleAnimatedPath): NleAnimatedPath {
  return {
    closed: path.closed,
    points: path.points.map(pt => {
      const p: NleAnimatedVec2 = [normalizeScalar(pt.p[0]), normalizeScalar(pt.p[1])];
      const inH: NleAnimatedVec2 | undefined = isZeroPair(pt.in)
        ? undefined
        : [normalizeScalar(pt.in![0]), normalizeScalar(pt.in![1])];
      const outH: NleAnimatedVec2 | undefined = isZeroPair(pt.out)
        ? undefined
        : [normalizeScalar(pt.out![0]), normalizeScalar(pt.out![1])];
      return {
        p,
        ...(inH === undefined ? {} : { in: inH }),
        ...(outH === undefined ? {} : { out: outH }),
      };
    }),
  };
}

function parseFinitePair(raw: string, label: string): NleAnimatedVec2 {
  const parts = raw.split(",");
  if (parts.length !== 2) throw new Error(`${label} must be an x,y pair.`);
  const x = Number(parts[0]!.trim());
  const y = Number(parts[1]!.trim());
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${label} must contain finite numbers.`);
  return [normalizeScalar(x), normalizeScalar(y)];
}

/**
 * Parse canonical SVML path syntax:
 * `x,y[(ix,iy|ox,oy)];...;Z` (omit trailing `;Z` for open paths).
 */
export function parseNlePathString(raw: string, label = "path"): NleAnimatedPath {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error(`${label} must be a non-empty path string.`);
  const tokens = trimmed.split(";").map(part => part.trim()).filter(part => part.length > 0);
  if (tokens.length === 0) throw new Error(`${label} must contain vertices.`);
  let closed = false;
  if (tokens[tokens.length - 1] === "Z" || tokens[tokens.length - 1] === "z") {
    closed = true;
    tokens.pop();
  }
  if (tokens.length < 2) throw new Error(`${label} must contain at least 2 vertices.`);
  const points: NlePathPoint[] = tokens.map((token, index) => {
    const openIdx = token.indexOf("(");
    if (openIdx < 0) {
      return { p: parseFinitePair(token, `${label}[${index}]`) };
    }
    if (!token.endsWith(")")) {
      throw new Error(`${label}[${index}] handle group is not closed with ')'.`);
    }
    const p = parseFinitePair(token.slice(0, openIdx), `${label}[${index}].p`);
    const handlesRaw = token.slice(openIdx + 1, -1).split("|");
    if (handlesRaw.length !== 2) {
      throw new Error(`${label}[${index}] handles must be formatted as (ix,iy|ox,oy).`);
    }
    const inH = parseFinitePair(handlesRaw[0]!, `${label}[${index}].in`);
    const outH = parseFinitePair(handlesRaw[1]!, `${label}[${index}].out`);
    return {
      p,
      ...(isZeroPair(inH) ? {} : { in: inH }),
      ...(isZeroPair(outH) ? {} : { out: outH }),
    };
  });
  return { closed, points };
}

function formatNum(value: number): string {
  const n = normalizeScalar(value);
  return String(Number.isInteger(n) ? n : Number(n.toPrecision(10)));
}

/** Serialize an NleAnimatedPath into canonical lossless SVML attribute syntax. */
export function formatNlePathString(path: NleAnimatedPath): string {
  const normalized = normalizeNlePath(path);
  const parts = normalized.points.map(pt => {
    const pStr = `${formatNum(pt.p[0])},${formatNum(pt.p[1])}`;
    if (pt.in === undefined && pt.out === undefined) return pStr;
    const inH = pt.in ?? [0, 0];
    const outH = pt.out ?? [0, 0];
    return `${pStr}(${formatNum(inH[0])},${formatNum(inH[1])}|${formatNum(outH[0])},${formatNum(outH[1])})`;
  });
  if (normalized.closed) parts.push("Z");
  return parts.join(";");
}

export function interpolateNlePaths(from: NleAnimatedPath, to: NleAnimatedPath, p: number): NleAnimatedPath {
  return interpolatePicturePaths(from, to, p);
}

function assertKeyframeValue(
  value: unknown,
  type: NleAnimatedValueType,
  label: string,
  bounds?: NleAnimatedBounds,
): void {
  if (type === "number") {
    if (typeof value !== "number") throw new Error(`${label} must be a finite number.`);
    assertNumericBounds(value, label, bounds);
    return;
  }
  if (type === "vec2" || type === "vec3") {
    const expectedLen = type === "vec2" ? 2 : 3;
    if (!Array.isArray(value) || value.length !== expectedLen) {
      throw new Error(`${label} must be a ${type} tuple of ${expectedLen} finite numbers.`);
    }
    for (let i = 0; i < expectedLen; i += 1) {
      const entry = value[i];
      if (typeof entry !== "number") throw new Error(`${label}[${i}] must be a finite number.`);
      assertNumericBounds(entry, `${label}[${i}]`, bounds);
    }
    return;
  }
  if (type === "color") {
    if (typeof value !== "string" || !HEX_COLOR.test(value)) {
      throw new Error(`${label} must be a 6- or 8-digit hex color (#rrggbb or #rrggbbaa).`);
    }
    return;
  }
  if (type === "boolean") {
    if (typeof value !== "boolean") throw new Error(`${label} must be a boolean.`);
    return;
  }
  if (type === "path") {
    assertNlePath(value, label);
    return;
  }
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string.`);
  }
}

export function isNleZeroSpatialTangent(value: readonly number[] | undefined): boolean {
  return isZeroSpatialTangent(value);
}

export function isNleSpatialRovingKeyframe<V extends NleAnimatedVec2 | NleAnimatedVec3>(
  kf: NleSpatialKeyframe<V>,
): kf is NleSpatialRovingKeyframe<V> {
  return kf.roving === true;
}

function assertScaleOrOffset(value: unknown, label: string, maxDims: 1 | 2 | 3 = 3): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${label} must be a finite number.`);
    return;
  }
  if (Array.isArray(value) && (value.length === 2 || (maxDims === 3 && value.length === 3))
    && value.every(entry => typeof entry === "number" && Number.isFinite(entry))) {
    if (maxDims === 1) throw new Error(`${label} must be a finite number.`);
    return;
  }
  throw new Error(maxDims === 1
    ? `${label} must be a finite number.`
    : `${label} must be a finite number or vector tuple.`);
}

export function assertNleAnimatedTrack(
  value: unknown,
  label: string,
  boundsOrOptions?: NleAnimatedBounds | NleAnimatedTrackAssertOptions,
): asserts value is NleAnimatedTrack {
  const options: NleAnimatedTrackAssertOptions = boundsOrOptions === undefined
    ? {}
    : ("expectedType" in boundsOrOptions || "allowEndEdge" in boundsOrOptions || "allowAutoOrient" in boundsOrOptions
        || "allowRef" in boundsOrOptions || "allowProject3d" in boundsOrOptions || "bounds" in boundsOrOptions)
      ? boundsOrOptions as NleAnimatedTrackAssertOptions
      : { bounds: boundsOrOptions as NleAnimatedBounds };

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const candidate = value as Record<string, unknown>;
  const hasRef = candidate.ref !== undefined;
  const hasProject = candidate.projectSpace !== undefined || candidate.projectTarget !== undefined || candidate.projectRig !== undefined || candidate.projectPoint !== undefined;
  const hasKeyframes = candidate.keyframes !== undefined;
  const formCount = Number(hasRef) + Number(hasProject) + Number(hasKeyframes);
  if (formCount > 1) {
    throw new Error(`${label} must specify exactly one of keyframes, ref, or projectSpace.`);
  }

  if (hasRef) {
    if (options.allowRef === false) {
      throw new Error(`${label} cannot reference a <val> channel here.`);
    }
    for (const key of Object.keys(candidate)) {
      if (key !== "ref" && key !== "type" && key !== "component" && key !== "scale"
        && key !== "offset" && key !== "min" && key !== "max" && key !== "autoOrient") {
        throw new Error(`${label} contains unknown property ${key}.`);
      }
    }
    if (typeof candidate.ref !== "string" || candidate.ref.trim().length === 0 || candidate.ref.length > 128) {
      throw new Error(`${label}.ref must be a non-empty <val> channel ID.`);
    }
    let explicitType: NleAnimatedValueType | undefined;
    if (candidate.type !== undefined) {
      if (typeof candidate.type !== "string" || !nleAnimatedValueTypes.some(entry => entry === candidate.type)) {
        throw new Error(`${label}.type is invalid.`);
      }
      explicitType = candidate.type as NleAnimatedValueType;
    }
    if (candidate.component !== undefined) {
      if (candidate.component !== "x" && candidate.component !== "y" && candidate.component !== "z") {
        throw new Error(`${label}.component must be "x", "y", or "z".`);
      }
      if (explicitType !== undefined && explicitType !== "number") {
        throw new Error(`${label}.type must be "number" when component is specified.`);
      }
      explicitType = "number";
    }
    if (explicitType !== undefined && options.expectedType !== undefined) {
      const allowed = Array.isArray(options.expectedType) ? options.expectedType : [options.expectedType];
      if (!allowed.includes(explicitType)) {
        throw new Error(`${label}.type must be ${allowed.join(" or ")}.`);
      }
    }
    const isNonNumeric = explicitType === "color" || explicitType === "boolean" || explicitType === "string" || explicitType === "path";
    if (candidate.scale !== undefined) {
      if (isNonNumeric) throw new Error(`${label}.scale is only supported on numeric/vector tracks.`);
      assertScaleOrOffset(candidate.scale, `${label}.scale`, explicitType === "number" ? 1 : explicitType === "vec2" ? 2 : 3);
    }
    if (candidate.offset !== undefined) {
      if (isNonNumeric) throw new Error(`${label}.offset is only supported on numeric/vector tracks.`);
      assertScaleOrOffset(candidate.offset, `${label}.offset`, explicitType === "number" ? 1 : explicitType === "vec2" ? 2 : 3);
    }
    if (candidate.min !== undefined) {
      if (isNonNumeric) throw new Error(`${label}.min is only supported on numeric/vector tracks.`);
      if (typeof candidate.min !== "number" || !Number.isFinite(candidate.min)) {
        throw new Error(`${label}.min must be a finite number.`);
      }
    }
    if (candidate.max !== undefined) {
      if (isNonNumeric) throw new Error(`${label}.max is only supported on numeric/vector tracks.`);
      if (typeof candidate.max !== "number" || !Number.isFinite(candidate.max)) {
        throw new Error(`${label}.max must be a finite number.`);
      }
    }
    if (typeof candidate.min === "number" && typeof candidate.max === "number" && candidate.min > candidate.max) {
      throw new Error(`${label}.min cannot exceed max.`);
    }
    if (candidate.autoOrient !== undefined) {
      if (!options.allowAutoOrient || (explicitType !== undefined && explicitType !== "vec2" && explicitType !== "vec3")) {
        throw new Error(`${label}.autoOrient is only supported on position (vec2 or vec3) tracks.`);
      }
      if (typeof candidate.autoOrient !== "boolean") {
        throw new Error(`${label}.autoOrient must be a boolean.`);
      }
    }
    return;
  }

  if (hasProject) {
    if (options.allowProject3d === false) {
      throw new Error(`${label} cannot use 3D point projection here.`);
    }
    for (const key of Object.keys(candidate)) {
      if (key !== "projectSpace" && key !== "projectTarget" && key !== "projectRig" && key !== "projectPoint"
        && key !== "type" && key !== "component" && key !== "scale" && key !== "offset"
        && key !== "min" && key !== "max" && key !== "autoOrient") {
        throw new Error(`${label} contains unknown property ${key}.`);
      }
    }
    if (typeof candidate.projectSpace !== "string" || candidate.projectSpace.trim().length === 0 || candidate.projectSpace.length > 128) {
      throw new Error(`${label}.projectSpace must be a non-empty <space> ID.`);
    }
    const hasTarget = candidate.projectTarget !== undefined;
    const hasRig = candidate.projectRig !== undefined;
    if (hasTarget === hasRig) {
      throw new Error(`${label} must specify exactly one of projectTarget or projectRig.`);
    }
    if (hasTarget && (typeof candidate.projectTarget !== "string" || candidate.projectTarget.trim().length === 0 || candidate.projectTarget.length > 128)) {
      throw new Error(`${label}.projectTarget must be a non-empty item ID.`);
    }
    if (hasRig && (typeof candidate.projectRig !== "string" || candidate.projectRig.trim().length === 0 || candidate.projectRig.length > 128)) {
      throw new Error(`${label}.projectRig must be a non-empty rig ID.`);
    }
    if (candidate.projectPoint !== undefined) {
      assertKeyframeValue(candidate.projectPoint, "vec3", `${label}.projectPoint`);
    }
    if (candidate.component !== undefined && candidate.component !== "x" && candidate.component !== "y") {
      throw new Error(`${label}.component on a 3D projection must be "x" or "y".`);
    }
    const inferredType: "number" | "vec2" = candidate.component !== undefined ? "number" : "vec2";
    if (candidate.type !== undefined && candidate.type !== inferredType) {
      throw new Error(`${label}.type must be "${inferredType}".`);
    }
    if (options.expectedType !== undefined) {
      const allowed = Array.isArray(options.expectedType) ? options.expectedType : [options.expectedType];
      if (!allowed.includes(inferredType)) {
        throw new Error(`${label}.type must be ${allowed.join(" or ")}.`);
      }
    }
    if (candidate.scale !== undefined) {
      assertScaleOrOffset(candidate.scale, `${label}.scale`, inferredType === "number" ? 1 : 2);
    }
    if (candidate.offset !== undefined) {
      assertScaleOrOffset(candidate.offset, `${label}.offset`, inferredType === "number" ? 1 : 2);
    }
    if (candidate.min !== undefined && (typeof candidate.min !== "number" || !Number.isFinite(candidate.min))) {
      throw new Error(`${label}.min must be a finite number.`);
    }
    if (candidate.max !== undefined && (typeof candidate.max !== "number" || !Number.isFinite(candidate.max))) {
      throw new Error(`${label}.max must be a finite number.`);
    }
    if (typeof candidate.min === "number" && typeof candidate.max === "number" && candidate.min > candidate.max) {
      throw new Error(`${label}.min cannot exceed max.`);
    }
    if (candidate.autoOrient !== undefined) {
      if (!options.allowAutoOrient || inferredType !== "vec2") {
        throw new Error(`${label}.autoOrient is only supported on position (vec2) projection tracks.`);
      }
      if (typeof candidate.autoOrient !== "boolean") {
        throw new Error(`${label}.autoOrient must be a boolean.`);
      }
    }
    return;
  }

  for (const key of Object.keys(candidate)) {
    if (key !== "type" && key !== "loop" && key !== "keyframes" && key !== "autoOrient") {
      throw new Error(`${label} contains unknown property ${key}.`);
    }
  }
  const rawType = candidate.type;
  let type: NleAnimatedValueType = "number";
  if (rawType !== undefined) {
    if (typeof rawType !== "string" || !nleAnimatedValueTypes.some(entry => entry === rawType)) {
      throw new Error(`${label}.type is invalid.`);
    }
    type = rawType as NleAnimatedValueType;
  }
  if (options.expectedType !== undefined) {
    const allowed = Array.isArray(options.expectedType) ? options.expectedType : [options.expectedType];
    if (!allowed.includes(type)) {
      throw new Error(`${label}.type must be ${allowed.join(" or ")}.`);
    }
  }
  if (candidate.autoOrient !== undefined) {
    if (!options.allowAutoOrient || (type !== "vec2" && type !== "vec3")) {
      throw new Error(`${label}.autoOrient is only supported on position (vec2 or vec3) tracks.`);
    }
    if (typeof candidate.autoOrient !== "boolean") {
      throw new Error(`${label}.autoOrient must be a boolean.`);
    }
  }
  if (candidate.loop !== undefined) {
    if (typeof candidate.loop !== "string" || !nleAnimationLoops.some(entry => entry === candidate.loop)) {
      throw new Error(`${label}.loop is invalid.`);
    }
    if ((type === "color" || type === "boolean" || type === "string" || type === "path")
      && (candidate.loop === "offset" || candidate.loop === "continue")) {
      throw new Error(`${label}.loop "${candidate.loop}" is only supported on numeric/vector tracks.`);
    }
  }

  const keyframes = candidate.keyframes;
  if (!Array.isArray(keyframes) || keyframes.length === 0) {
    throw new Error(`${label}.keyframes must be a non-empty array.`);
  }
  const allowEndEdge = options.allowEndEdge !== false;
  const discrete = type === "boolean" || type === "string";
  const spatial = type === "vec2" || type === "vec3";
  const zero = exactTemporalZero();
  let lastStart: ExactTemporalValue | undefined;
  let lastEnd: ExactTemporalValue | undefined;
  let lastAnchorEasing: NleEasing | undefined;
  for (let i = 0; i < keyframes.length; i += 1) {
    const kf = keyframes[i];
    const kfLabel = `${label}.keyframes[${i}]`;
    if (typeof kf !== "object" || kf === null || Array.isArray(kf)) {
      throw new Error(`${kfLabel} must be an object.`);
    }
    const kfRecord = kf as Record<string, unknown>;
    const isRoving = kfRecord.roving === true;
    if (kfRecord.roving !== undefined && typeof kfRecord.roving !== "boolean") {
      throw new Error(`${kfLabel}.roving must be a boolean.`);
    }
    if (isRoving && !spatial) {
      throw new Error(`${kfLabel}.roving is only supported on vec2 and vec3 tracks.`);
    }
    if ((kfRecord.inTangent !== undefined || kfRecord.outTangent !== undefined) && !spatial) {
      throw new Error(`${kfLabel} spatial tangents are only supported on vec2 and vec3 tracks.`);
    }
    if (isRoving) {
      for (const key of Object.keys(kfRecord)) {
        if (key !== "roving" && key !== "value" && key !== "inTangent" && key !== "outTangent") {
          throw new Error(`${kfLabel} roving keyframe cannot contain property ${key}.`);
        }
      }
      if (i === 0 || i === keyframes.length - 1) {
        throw new Error(`${kfLabel} roving keyframe must lie strictly between non-roving anchor keyframes.`);
      }
      if (lastAnchorEasing === "hold") {
        throw new Error(`${kfLabel} roving keyframe cannot follow a hold easing anchor.`);
      }
      assertKeyframeValue(kfRecord.value, type, `${kfLabel}.value`, options.bounds);
      if (kfRecord.inTangent !== undefined) assertKeyframeValue(kfRecord.inTangent, type, `${kfLabel}.inTangent`);
      if (kfRecord.outTangent !== undefined) assertKeyframeValue(kfRecord.outTangent, type, `${kfLabel}.outTangent`);
      continue;
    }

    for (const key of Object.keys(kfRecord)) {
      if (spatial) {
        if (key !== "at" && key !== "value" && key !== "edge" && key !== "easing"
          && key !== "inTangent" && key !== "outTangent" && key !== "roving") {
          throw new Error(`${kfLabel} contains unknown property ${key}.`);
        }
      } else if (key !== "at" && key !== "value" && key !== "edge" && key !== "easing") {
        throw new Error(`${kfLabel} contains unknown property ${key}.`);
      }
    }
    assertExactTemporalValue(kfRecord.at as ExactTemporalValue, `${kfLabel}.at`);
    const at = kfRecord.at as ExactTemporalValue;
    assertKeyframeValue(kfRecord.value, type, `${kfLabel}.value`, options.bounds);
    if (kfRecord.inTangent !== undefined) assertKeyframeValue(kfRecord.inTangent, type, `${kfLabel}.inTangent`);
    if (kfRecord.outTangent !== undefined) assertKeyframeValue(kfRecord.outTangent, type, `${kfLabel}.outTangent`);
    if (kfRecord.edge !== undefined && kfRecord.edge !== "start" && kfRecord.edge !== "end") {
      throw new Error(`${kfLabel}.edge must be start or end.`);
    }
    const edge = kfRecord.edge === "end" ? "end" : "start";
    if (edge === "end" && !allowEndEdge) {
      throw new Error(`${kfLabel}.edge "end" is not allowed on a Composition-clock animation.`);
    }
    if (!allowEndEdge && compareExactTemporalValues(at, zero) < 0) {
      throw new Error(`${kfLabel}.at must be non-negative on a Composition-clock animation.`);
    }
    if (kfRecord.easing !== undefined) {
      assertNleEasing(kfRecord.easing, `${kfLabel}.easing`);
      if (discrete && kfRecord.easing !== "hold") {
        throw new Error(`${kfLabel}.easing on a ${type} track must be "hold".`);
      }
    }
    lastAnchorEasing = kfRecord.easing as NleEasing | undefined;
    if (edge === "start") {
      if (lastStart !== undefined && compareExactTemporalValues(at, lastStart) <= 0) {
        throw new Error(`${kfLabel}.at must strictly increase within start-anchored keyframes.`);
      }
      lastStart = at;
    } else {
      if (lastEnd !== undefined && compareExactTemporalValues(at, lastEnd) <= 0) {
        throw new Error(`${kfLabel}.at must strictly increase within end-anchored keyframes.`);
      }
      lastEnd = at;
    }
  }
}

export function assertNleAnimationMap(
  value: unknown,
  label: string,
  options: { readonly allowEndEdge?: boolean; readonly allowRef?: boolean; readonly allowProject3d?: boolean } = {},
): asserts value is NleAnimationMap {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const keys: string[] = [];
  for (const [property, track] of entries) {
    if (track === undefined) continue;
    assertNleAnimatedPropertyPath(property, `${label} property`);
    keys.push(property);
    assertNleAnimatedTrack(track, `${label}.${property}`, {
      ...(options.allowEndEdge === undefined ? {} : { allowEndEdge: options.allowEndEdge }),
      ...(options.allowRef === undefined ? {} : { allowRef: options.allowRef }),
      ...(options.allowProject3d === undefined ? {} : { allowProject3d: options.allowProject3d }),
    });
  }
  keys.sort();
  for (let i = 0; i < keys.length - 1; i += 1) {
    const current = keys[i]!;
    const next = keys[i + 1]!;
    if (next.startsWith(`${current}.`)) {
      throw new Error(`${label} animates both "${current}" and nested path "${next}".`);
    }
  }
}

export function assertNleAnimatedNumber(
  value: unknown,
  label: string,
  bounds?: NleAnimatedBounds,
): asserts value is NleAnimatedNumber {
  if (typeof value === "number") {
    assertNumericBounds(value, label, bounds);
    return;
  }
  assertNleAnimatedTrack(value, label, { expectedType: "number", ...(bounds === undefined ? {} : { bounds }) });
}

export function evaluateNleEasing(easing: NleEasing | undefined, t: number): number {
  return evaluateAnimationEasing(easing, t);
}

export { interpolateOklabHexColor };

export function resolveNleKeyframeTime<V extends NleAnimatedValue>(
  keyframe: NleKeyframe<V>,
  itemDuration: ExactTemporalValue,
): ExactTemporalValue {
  return keyframe.edge === "end" ? addExactTemporalValues(itemDuration, keyframe.at) : keyframe.at;
}

export type CompiledNleAnimatedKeyframe<V extends NleAnimatedValue = NleAnimatedValue> = {
  readonly t: ExactRationalWire;
  readonly v: V;
  readonly e?: NleEasing;
  readonly it?: NleAnimatedVec2 | NleAnimatedVec3;
  readonly ot?: NleAnimatedVec2 | NleAnimatedVec3;
  readonly rv?: true;
};

export type CompiledNleAnimatedTrack<V extends NleAnimatedValue = NleAnimatedValue> = {
  readonly type: NleAnimatedValueType;
  readonly loop?: NleAnimationLoop;
  readonly control?: string;
  readonly keyframes: readonly CompiledNleAnimatedKeyframe<V>[];
  readonly sourceType?: "vec2" | "vec3";
  readonly component?: 0 | 1 | 2;
  readonly scale?: number | readonly number[];
  readonly offset?: number | readonly number[];
  readonly min?: number;
  readonly max?: number;
  readonly project3d?: PicturePointProjection3d;
};

/** Pre-resolve exact keyframe times (and roving arc-length timestamps), `<val>` references, and 3D point projections for zero-allocation per-frame evaluation. */
export function compileNleAnimatedTrack<V extends NleAnimatedValue = NleAnimatedValue>(
  track: NleAnimatedTrack,
  itemDuration: ExactTemporalValue,
  timeOffset: number | ExactTemporalValue = 0,
  context?: NleAnimationCompileContext,
): CompiledNleAnimatedTrack<V> {
  if (isNleValueChannelRefTrack(track)) {
    const valTrack = context?.resolveVal?.(track.ref);
    if (valTrack === undefined) {
      throw new Error(`Cannot compile <animate ref="${track.ref}"> without resolving Composition <val> channel "${track.ref}".`);
    }
    const valType = nleAnimatedTrackType(valTrack);
    const compDur = context?.compDuration ?? exactTemporalZero();
    const compiledVal = compileNleAnimatedTrack(valTrack, compDur, 0);
    const outType: NleAnimatedValueType = track.component !== undefined ? "number" : valType;
    const compIdx = track.component !== undefined ? nleValueComponentIndex(track.component) : undefined;
    return {
      type: outType,
      control: "comp",
      ...(compiledVal.loop === undefined ? {} : { loop: compiledVal.loop }),
      keyframes: compiledVal.keyframes as readonly CompiledNleAnimatedKeyframe<V>[],
      ...(compIdx === undefined ? {} : { sourceType: valType as "vec2" | "vec3", component: compIdx }),
      ...(track.scale === undefined ? {} : { scale: structuredClone(track.scale) }),
      ...(track.offset === undefined ? {} : { offset: structuredClone(track.offset) }),
      ...(track.min === undefined ? {} : { min: track.min }),
      ...(track.max === undefined ? {} : { max: track.max }),
    };
  }
  if (isNlePointProjection3dTrack(track)) {
    const project3d = context?.resolveProject3d?.(track);
    if (project3d === undefined) {
      throw new Error(`Cannot compile 3D projection for <space id="${track.projectSpace}"> without Composition projection context.`);
    }
    const outType: "number" | "vec2" = track.component !== undefined ? "number" : "vec2";
    const compIdx = track.component !== undefined ? nleValueComponentIndex(track.component) : undefined;
    return {
      type: outType,
      control: "comp",
      keyframes: [],
      ...(compIdx === undefined ? {} : { component: compIdx }),
      ...(track.scale === undefined ? {} : { scale: structuredClone(track.scale) }),
      ...(track.offset === undefined ? {} : { offset: structuredClone(track.offset) }),
      ...(track.min === undefined ? {} : { min: track.min }),
      ...(track.max === undefined ? {} : { max: track.max }),
      project3d,
    };
  }
  const type = nleAnimatedTrackType(track);
  const discrete = type === "boolean" || type === "string";
  const spatial = type === "vec2" || type === "vec3";
  const rawKfs = track.keyframes as readonly (NleKeyframe<NleAnimatedValue> | NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>)[];

  if (!spatial) {
    const keyframes = (rawKfs as readonly NleKeyframe<NleAnimatedValue>[]).map((kf, order) => {
      const resolved = resolvedKeyframeTime(kf, itemDuration, timeOffset);
      return {
        t: resolved.t,
        rat: resolved.rat,
        v: structuredClone(kf.value),
        ...(discrete
          ? {}
          : (kf.easing === undefined || kf.easing === "linear" ? {} : { e: structuredClone(kf.easing) })),
        order,
      };
    }).sort((a, b) => compareRational(a.rat, b.rat) || a.order - b.order)
      .map(({ t, v, e }) => (e === undefined ? { t, v } : { t, v, e }));
    return {
      type,
      ...(track.loop === undefined ? {} : { loop: track.loop }),
      keyframes: keyframes as unknown as readonly CompiledNleAnimatedKeyframe<V>[],
    };
  }

  const spatialKfs = rawKfs as readonly NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>[];
  const hasRoving = spatialKfs.some(kf => kf.roving === true);
  if (!hasRoving) {
    const keyframes = (spatialKfs as readonly NleSpatialAnchorKeyframe<NleAnimatedVec2 | NleAnimatedVec3>[]).map((kf, order) => {
      const resolved = resolvedKeyframeTime(kf, itemDuration, timeOffset);
      return {
        t: resolved.t,
        rat: resolved.rat,
        v: structuredClone(kf.value),
        ...(kf.easing === undefined || kf.easing === "linear" ? {} : { e: structuredClone(kf.easing) }),
        ...(isNleZeroSpatialTangent(kf.inTangent) ? {} : { it: structuredClone(kf.inTangent) }),
        ...(isNleZeroSpatialTangent(kf.outTangent) ? {} : { ot: structuredClone(kf.outTangent) }),
        order,
      };
    }).sort((a, b) => compareRational(a.rat, b.rat) || a.order - b.order)
      .map(({ order: _order, rat: _rat, ...entry }) => entry);
    return {
      type,
      ...(track.loop === undefined ? {} : { loop: track.loop }),
      keyframes: keyframes as unknown as readonly CompiledNleAnimatedKeyframe<V>[],
    };
  }

  // Roving path: keep authored waypoint order and derive each roving keyframe's reference timestamp from cumulative arc length.
  const mutable: {
    t: ExactRationalWire;
    v: NleAnimatedVec2 | NleAnimatedVec3;
    e?: NleEasing;
    it?: NleAnimatedVec2 | NleAnimatedVec3;
    ot?: NleAnimatedVec2 | NleAnimatedVec3;
    rv?: true;
  }[] = spatialKfs.map(kf => {
    const it = isNleZeroSpatialTangent(kf.inTangent) ? undefined : structuredClone(kf.inTangent);
    const ot = isNleZeroSpatialTangent(kf.outTangent) ? undefined : structuredClone(kf.outTangent);
    if (kf.roving === true) {
      return {
        t: ["0", "1"] as const,
        v: structuredClone(kf.value),
        rv: true,
        ...(it === undefined ? {} : { it }),
        ...(ot === undefined ? {} : { ot }),
      };
    }
    const resolved = resolvedKeyframeTime(kf, itemDuration, timeOffset);
    return {
      t: resolved.t,
      v: structuredClone(kf.value),
      ...(kf.easing === undefined || kf.easing === "linear" ? {} : { e: structuredClone(kf.easing) }),
      ...(it === undefined ? {} : { it }),
      ...(ot === undefined ? {} : { ot }),
    };
  });

  let startIdx = 0;
  while (startIdx < mutable.length - 1) {
    let endIdx = startIdx + 1;
    while (endIdx < mutable.length - 1 && mutable[endIdx]!.rv === true) endIdx += 1;
    if (endIdx > startIdx + 1) {
      const cumLens: number[] = [0];
      let total = 0;
      for (let j = startIdx; j < endIdx; j += 1) {
        const sub = makeSpatialSubSegment(j, mutable[j]!, mutable[j + 1]!, total);
        total = sub.cumEnd;
        cumLens.push(total);
      }
      const t0Rat = parseExactRationalWire(mutable[startIdx]!.t);
      const t1Rat = parseExactRationalWire(mutable[endIdx]!.t);
      const spanRat = compareRational(t1Rat, t0Rat) > 0 ? subtractRational(t1Rat, t0Rat) : rational(0n);
      for (let j = startIdx + 1; j < endIdx; j += 1) {
        const fracRat = total > 1e-12
          ? decimalToRational(cumLens[j - startIdx]! / total)
          : rational(BigInt(j - startIdx), BigInt(endIdx - startIdx));
        const tRat = addRational(t0Rat, multiplyRational(spanRat, fracRat));
        mutable[j]!.t = formatExactRationalWire(tRat);
      }
    }
    startIdx = endIdx;
  }

  return {
    type,
    ...(track.loop === undefined ? {} : { loop: track.loop }),
    keyframes: mutable as unknown as readonly CompiledNleAnimatedKeyframe<V>[],
  };
}

export function evaluateCompiledNleAnimatedTrackWithTangent<V extends NleAnimatedValue>(
  compiled: CompiledNleAnimatedTrack<V>,
  tRat: Rational,
): { readonly value: V; readonly tangent: (V extends NleAnimatedVec2 | NleAnimatedVec3 ? V : never) | null } {
  return evaluatePictureAnimatedTrackWithTangent<V>(compiled as PictureAnimatedTrack, tRat) as {
    readonly value: V;
    readonly tangent: (V extends NleAnimatedVec2 | NleAnimatedVec3 ? V : never) | null;
  };
}

export function evaluateCompiledNleAnimatedTrack<V extends NleAnimatedValue>(
  compiled: CompiledNleAnimatedTrack<V>,
  tRat: Rational,
): V {
  return evaluatePictureAnimatedTrack<V>(compiled as PictureAnimatedTrack, tRat);
}

/** Bake a compiled numeric track (including `<val>` component extraction, affine scale/offset, clamp, and optional clock shift) into plain scalar keyframes for Audio evaluation. */
export function bakeCompiledNleNumberTrack(
  compiled: CompiledNleAnimatedTrack<number>,
  timeShift: number | ExactTemporalValue = 0,
): CompiledNleAnimatedTrack<number> {
  if (compiled.project3d !== undefined) {
    throw new Error("3D point projection tracks cannot drive Audio parameters.");
  }
  const shiftRat = offsetToRat(timeShift);
  const hasModifiers = compiled.component !== undefined || compiled.scale !== undefined || compiled.offset !== undefined
    || compiled.min !== undefined || compiled.max !== undefined;
  if (!hasModifiers && shiftRat.numerator === 0n) return compiled;

  const s = Array.isArray(compiled.scale) ? (compiled.scale[0] ?? 1) : (compiled.scale ?? 1);
  const o = Array.isArray(compiled.offset) ? (compiled.offset[0] ?? 0) : (compiled.offset ?? 0);
  const hasClamp = compiled.min !== undefined || compiled.max !== undefined;
  const clampNum = (v: number): number => {
    let n = v;
    if (compiled.min !== undefined && n < compiled.min) n = compiled.min;
    if (compiled.max !== undefined && n > compiled.max) n = compiled.max;
    return n;
  };
  const extract = (v: NleAnimatedValue): number => {
    const raw = compiled.component !== undefined && Array.isArray(v) ? (v[compiled.component] ?? 0) as number : (v as number);
    return raw * s + o;
  };

  const kfs = compiled.keyframes;
  const rats = getCompiledKeyframeRats(compiled as PictureAnimatedTrack);
  const isSpatialSource = compiled.sourceType === "vec2" || compiled.sourceType === "vec3";
  const isCurvedSpatial = isSpatialSource && kfs.some(kf => kf.rv === true || kf.it !== undefined || kf.ot !== undefined);

  const preserveBounds = compiled.loop === "offset" || compiled.loop === "continue";
  const applyValue = (v: number): number => (preserveBounds ? v : clampNum(v));

  if (!isCurvedSpatial && (!hasClamp || preserveBounds)) {
    return {
      type: "number",
      ...(compiled.loop === undefined ? {} : { loop: compiled.loop }),
      ...(preserveBounds && compiled.min !== undefined ? { min: compiled.min } : {}),
      ...(preserveBounds && compiled.max !== undefined ? { max: compiled.max } : {}),
      keyframes: kfs.map((kf, idx) => {
        const shiftedR = shiftRat.numerator === 0n ? rats[idx]! : addRational(rats[idx]!, shiftRat);
        return {
          t: formatExactRationalWire(shiftedR),
          v: applyValue(extract(kf.v)),
          ...(kf.e === undefined ? {} : { e: kf.e }),
        };
      }),
    };
  }

  // Piecewise sample segments that are curved spatial or touch min/max clamp bounds (non-accumulating loops only).
  const out: CompiledNleAnimatedKeyframe<number>[] = [];
  const outRats: Rational[] = [];
  const shiftRatAt = (r: Rational): Rational => (shiftRat.numerator === 0n ? r : addRational(r, shiftRat));
  const push = (tRat: Rational, v: number, e?: NleEasing, preserveCoincidentStep = false) => {
    const entry: CompiledNleAnimatedKeyframe<number> = {
      t: formatExactRationalWire(tRat),
      v,
      ...(e === undefined ? {} : { e }),
    };
    const prevRat = outRats[outRats.length - 1];
    if (prevRat !== undefined && compareRational(prevRat, tRat) === 0) {
      const prevEntry = out[out.length - 1]!;
      if (preserveCoincidentStep && prevEntry.v !== v) {
        out.push(entry);
        outRats.push(tRat);
        return;
      }
      out[out.length - 1] = entry;
      outRats[outRats.length - 1] = tRat;
      return;
    }
    out.push(entry);
    outRats.push(tRat);
  };
  if (kfs.length === 1) {
    push(shiftRatAt(rats[0]!), applyValue(extract(kfs[0]!.v)));
  } else {
    const { loop: _loop, min: _min, max: _max, ...unclampedNoLoop } = compiled;
    const evalBase = preserveBounds ? unclampedNoLoop : { ...unclampedNoLoop, ...(compiled.min === undefined ? {} : { min: compiled.min }), ...(compiled.max === undefined ? {} : { max: compiled.max }) };
    let justStepped = false;
    for (let i = 0; i < kfs.length - 1; i += 1) {
      const left = kfs[i]!;
      const right = kfs[i + 1]!;
      const leftRat = rats[i]!;
      const rightRat = rats[i + 1]!;
      if (compareRational(rightRat, leftRat) <= 0) {
        // Coincident keyframe pair encodes an instantaneous step jump at `leftRat`: preserve the
        // pre-jump arrival value before emitting the post-jump value on the next segment (or tail).
        push(shiftRatAt(leftRat), applyValue(extract(left.v)), "hold");
        justStepped = true;
        if (i === kfs.length - 2) {
          push(shiftRatAt(rightRat), applyValue(extract(right.v)), undefined, true);
        }
        continue;
      }
      if (left.e === "hold") {
        push(shiftRatAt(leftRat), applyValue(extract(left.v)), "hold", justStepped);
        justStepped = false;
        if (i === kfs.length - 2) {
          push(shiftRatAt(rightRat), applyValue(extract(right.v)));
        }
        continue;
      }
      const v0 = extract(left.v);
      const v1 = extract(right.v);
      const needsSample = isCurvedSpatial
        || (!preserveBounds && (
          (compiled.min !== undefined && (v0 < compiled.min || v1 < compiled.min || left.e !== undefined))
          || (compiled.max !== undefined && (v0 > compiled.max || v1 > compiled.max || left.e !== undefined))
        ));
      if (!needsSample) {
        push(shiftRatAt(leftRat), applyValue(v0), left.e, justStepped);
        justStepped = false;
        if (i === kfs.length - 2) {
          push(shiftRatAt(rightRat), applyValue(v1));
        }
      } else {
        const steps = 12;
        const spanRat = subtractRational(rightRat, leftRat);
        for (let step = 0; step < steps; step += 1) {
          const tStepRat = step === 0
            ? leftRat
            : addRational(leftRat, multiplyRational(spanRat, rational(BigInt(step), BigInt(steps))));
          push(shiftRatAt(tStepRat), evaluateCompiledNleAnimatedTrack(evalBase, tStepRat), undefined, step === 0 && justStepped);
        }
        justStepped = false;
        if (i === kfs.length - 2) {
          push(shiftRatAt(rightRat), evaluateCompiledNleAnimatedTrack(evalBase, rightRat));
        }
      }
    }
  }
  return {
    type: "number",
    ...(compiled.loop === undefined ? {} : { loop: compiled.loop }),
    ...(preserveBounds && compiled.min !== undefined ? { min: compiled.min } : {}),
    ...(preserveBounds && compiled.max !== undefined ? { max: compiled.max } : {}),
    keyframes: out,
  };
}

export function evaluateNleAnimatedTrack<V extends NleAnimatedValue = NleAnimatedValue>(
  track: NleAnimatedTrack,
  at: ExactTemporalValue | Rational,
  itemDuration: ExactTemporalValue,
  context?: NleAnimationCompileContext,
): V {
  return evaluateCompiledNleAnimatedTrack(
    compileNleAnimatedTrack<V>(track, itemDuration, 0, context),
    toEvalRational(at),
  );
}

export function evaluateNleAnimatedTrackTangent(
  track: NleVec2AnimatedTrack | NleVec3AnimatedTrack,
  at: ExactTemporalValue | Rational,
  itemDuration: ExactTemporalValue,
  context?: NleAnimationCompileContext,
): NleAnimatedVec2 | NleAnimatedVec3 | null {
  return evaluateCompiledNleAnimatedTrackWithTangent(
    compileNleAnimatedTrack<NleAnimatedVec2 | NleAnimatedVec3>(track, itemDuration, 0, context),
    toEvalRational(at),
  ).tangent;
}

export function evaluateNleAnimatedNumber(
  value: NleAnimatedNumber,
  at: ExactTemporalValue | Rational,
  itemDuration: ExactTemporalValue,
  context?: NleAnimationCompileContext,
): number {
  if (typeof value === "number") return value;
  return evaluateNleAnimatedTrack<number>(value, at, itemDuration, context);
}

/** Compute conservative scalar [min, max] envelope of a pre-compiled numeric track (including component extraction, affine remap, clamp, and cubic-bezier overshoot). */
export function computeCompiledNleNumberBounds(
  compiled: CompiledNleAnimatedTrack<number>,
  duration?: number | ExactTemporalValue | Rational,
): { readonly min: number; readonly max: number } {
  if (compiled.project3d !== undefined || compiled.keyframes.length === 0) {
    const lo = compiled.min ?? 0;
    const hi = compiled.max ?? lo;
    return { min: Math.min(lo, hi), max: Math.max(lo, hi) };
  }
  const applyScalar = (raw: number): number => {
    const s = Array.isArray(compiled.scale) ? (compiled.scale[0] ?? 1) : (compiled.scale ?? 1);
    const o = Array.isArray(compiled.offset) ? (compiled.offset[0] ?? 0) : (compiled.offset ?? 0);
    let n = raw * s + o;
    if (compiled.min !== undefined && n < compiled.min) n = compiled.min;
    if (compiled.max !== undefined && n > compiled.max) n = compiled.max;
    return n;
  };
  if (compiled.sourceType === "vec2" || compiled.sourceType === "vec3") {
    const idx = compiled.component ?? 0;
    const rawCompiled: CompiledNleAnimatedTrack<NleAnimatedVec2 | NleAnimatedVec3> = {
      type: compiled.sourceType,
      ...(compiled.loop === undefined ? {} : { loop: compiled.loop }),
      keyframes: compiled.keyframes as unknown as readonly CompiledNleAnimatedKeyframe<NleAnimatedVec2 | NleAnimatedVec3>[],
    };
    const axis = computeCompiledNleSpatialBounds(rawCompiled, duration)[idx]!;
    const a = applyScalar(axis.min);
    const b = applyScalar(axis.max);
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const kfs = compiled.keyframes;
  const rats = getCompiledKeyframeRats(compiled as PictureAnimatedTrack);
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  const include = (v: number) => {
    const mapped = applyScalar(v);
    if (mapped < min) min = mapped;
    if (mapped > max) max = mapped;
  };
  for (const kf of kfs) include(kf.v);
  for (let i = 0; i < kfs.length - 1; i += 1) {
    const left = kfs[i]!;
    const right = kfs[i + 1]!;
    if (left.e === "hold" || compareRational(rats[i + 1]!, rats[i]!) <= 0) continue;
    for (let s = 1; s < 16; s += 1) {
      const p = evaluateNleEasing(left.e, s / 16);
      include(left.v + (right.v - left.v) * p);
    }
  }
  if (duration !== undefined && (compiled.loop === "offset" || compiled.loop === "continue")) {
    const durRat = typeof duration === "number" ? decimalToRational(duration) : toEvalRational(duration);
    const lastRat = rats[rats.length - 1]!;
    if (compareRational(durRat, lastRat) > 0) {
      const v = evaluateCompiledNleAnimatedTrack(compiled, durRat);
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return { min, max };
}

/** Compute conservative scalar [min, max] envelope across all segments of a numeric track (including cubic-bezier overshoot). */
export function computeNleNumberTrackBounds(
  track: NleNumberAnimatedTrack,
  itemDuration: ExactTemporalValue,
  context?: NleAnimationCompileContext,
): { readonly min: number; readonly max: number } {
  const compiled = compileNleAnimatedTrack<number>(track, itemDuration, 0, context);
  const dur = compiled.control === "comp" && context?.compDuration !== undefined
    ? context.compDuration
    : itemDuration;
  return computeCompiledNleNumberBounds(compiled, dur);
}

/** Compute conservative per-axis [min, max] bounds of a pre-compiled spatial vec2/vec3 track (including Bezier handles, affine remap, clamp, & overshoot). */
export function computeCompiledNleSpatialBounds(
  compiled: CompiledNleAnimatedTrack<NleAnimatedVec2 | NleAnimatedVec3>,
  duration?: number | ExactTemporalValue | Rational,
): readonly { readonly min: number; readonly max: number }[] {
  const dims = compiled.type === "vec2" ? 2 : 3;
  if (compiled.project3d !== undefined || compiled.keyframes.length === 0) {
    const lo = compiled.min ?? 0;
    const hi = compiled.max ?? lo;
    return Array.from({ length: dims }, () => ({ min: Math.min(lo, hi), max: Math.max(lo, hi) }));
  }
  const plan = getSpatialPlan(compiled as PictureAnimatedTrack);
  const rats = getCompiledKeyframeRats(compiled as PictureAnimatedTrack);
  const mins = Array<number>(dims).fill(Number.POSITIVE_INFINITY);
  const maxs = Array<number>(dims).fill(Number.NEGATIVE_INFINITY);
  const includeRaw = (vec: readonly number[]) => {
    for (let d = 0; d < dims; d += 1) {
      if (vec[d]! < mins[d]!) mins[d] = vec[d]!;
      if (vec[d]! > maxs[d]!) maxs[d] = vec[d]!;
    }
  };
  for (const kf of compiled.keyframes) includeRaw(kf.v as readonly number[]);
  for (const span of plan.spans) {
    for (const sub of span.segments) {
      includeRaw(sub.p0);
      includeRaw(sub.c1);
      includeRaw(sub.c2);
      includeRaw(sub.p3);
    }
    if (
      span.easing !== undefined && span.easing !== "linear" && span.easing !== "hold"
      && compareRational(rats[span.endIdx]!, rats[span.startIdx]!) > 0
    ) {
      for (let s = 1; s < 16; s += 1) {
        const p = evaluateNleEasing(span.easing, s / 16);
        if (p < 0 || p > 1) includeRaw(evalSpatialSpanAtProgress(span, p).value);
      }
    }
  }
  if (duration !== undefined && (compiled.loop === "offset" || compiled.loop === "continue")) {
    const durRat = typeof duration === "number" ? decimalToRational(duration) : toEvalRational(duration);
    const lastRat = rats[rats.length - 1]!;
    if (compareRational(durRat, lastRat) > 0) {
      includeRaw(evaluateCompiledSpatialRawWithTangent(compiled as PictureAnimatedTrack, durRat).value);
    }
  }
  return mins.map((rawMin, d) => {
    const s = Array.isArray(compiled.scale) ? (compiled.scale[d] ?? 1) : (compiled.scale ?? 1);
    const o = Array.isArray(compiled.offset) ? (compiled.offset[d] ?? 0) : (compiled.offset ?? 0);
    const apply = (x: number): number => {
      let n = x * s + o;
      if (compiled.min !== undefined && n < compiled.min) n = compiled.min;
      if (compiled.max !== undefined && n > compiled.max) n = compiled.max;
      return n;
    };
    const a = apply(rawMin);
    const b = apply(maxs[d]!);
    return { min: Math.min(a, b), max: Math.max(a, b) };
  });
}

/** Compute conservative per-axis [min, max] bounds of a spatial vec2/vec3 track (including Bezier handles & overshoot). */
export function computeNleSpatialTrackBounds(
  track: NleVec2AnimatedTrack | NleVec3AnimatedTrack,
  itemDuration: ExactTemporalValue,
  context?: NleAnimationCompileContext,
): readonly { readonly min: number; readonly max: number }[] {
  const compiled = compileNleAnimatedTrack<NleAnimatedVec2 | NleAnimatedVec3>(track, itemDuration, 0, context);
  const dur = compiled.control === "comp" && context?.compDuration !== undefined
    ? context.compDuration
    : itemDuration;
  return computeCompiledNleSpatialBounds(compiled, dur);
}

function dedupeAnchorKeyframes<K extends Record<string, unknown>>(keyframes: readonly K[]): K[] {
  const out: K[] = [];
  let lastStartIdx = -1;
  let lastEndIdx = -1;
  for (const kf of keyframes) {
    if (kf.roving === true) {
      out.push(kf);
      continue;
    }
    const edge = kf.edge === "end" ? "end" : "start";
    const at = kf.at as ExactTemporalValue;
    const prevIdx = edge === "end" ? lastEndIdx : lastStartIdx;
    if (prevIdx >= 0 && compareExactTemporalValues(at, out[prevIdx]!.at as ExactTemporalValue) <= 0) {
      if (prevIdx === out.length - 1) {
        out[prevIdx] = kf;
      } else {
        let onlyRovingAfter = true;
        for (let i = prevIdx + 1; i < out.length; i += 1) {
          if (out[i]!.roving !== true) { onlyRovingAfter = false; break; }
        }
        if (onlyRovingAfter) {
          out.length = prevIdx;
          out.push(kf);
          if (edge === "end") lastEndIdx = out.length - 1;
          else lastStartIdx = out.length - 1;
        } else {
          out.splice(prevIdx, 1);
          if (lastStartIdx > prevIdx) lastStartIdx -= 1;
          if (lastEndIdx > prevIdx) lastEndIdx -= 1;
          out.push(kf);
          if (edge === "end") lastEndIdx = out.length - 1;
          else lastStartIdx = out.length - 1;
        }
      }
      continue;
    }
    out.push(kf);
    if (edge === "end") lastEndIdx = out.length - 1;
    else lastStartIdx = out.length - 1;
  }
  while (out.length > 0 && out[0]!.roving === true) out.shift();
  while (out.length > 0 && out[out.length - 1]!.roving === true) out.pop();
  return out;
}

function sliceSpatialTrack<T extends NleVec2KeyframeTrack | NleVec3KeyframeTrack>(
  track: T,
  oldDuration: ExactTemporalValue,
  range: TemporalRange,
  splitFragment: "start" | "end",
): T {
  const autoOrient = "autoOrient" in track && (track as { readonly autoOrient?: boolean }).autoOrient === true;
  const baseMeta = {
    type: track.type,
    ...(autoOrient ? { autoOrient: true } : {}),
  };
  const compiled = compileNleAnimatedTrack(track, oldDuration);
  const plan = getSpatialPlan(compiled as PictureAnimatedTrack);
  const kfs = track.keyframes as readonly NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>[];
  const splitAt = splitFragment === "start" ? range.end : range.start;
  const splitRat = exactTemporalRational(splitAt);
  const zero = exactTemporalZero();
  const hasRoving = kfs.some(kf => kf.roving === true);

  const compRats = getCompiledKeyframeRats(compiled as PictureAnimatedTrack);
  const ordered = hasRoving
    ? kfs.map((kf, idx) => ({
        kf,
        rat: compRats[idx]!,
        exactTime: kf.roving === true ? undefined : resolveNleKeyframeTime(kf, oldDuration),
      }))
    : (kfs as readonly NleSpatialAnchorKeyframe<NleAnimatedVec2 | NleAnimatedVec3>[]).map((kf, order) => {
        const exactTime = resolveNleKeyframeTime(kf, oldDuration);
        return {
          kf,
          rat: exactTemporalRational(exactTime),
          exactTime,
          order,
        };
      }).sort((a, b) => compareRational(a.rat, b.rat) || a.order - b.order);

  const lastRat = compRats[compRats.length - 1]!;
  const firstRat = compRats[0]!;
  const tangentFields = (it: readonly number[] | undefined, ot: readonly number[] | undefined) => ({
    ...(isNleZeroSpatialTangent(it) ? {} : { inTangent: structuredClone(it) }),
    ...(isNleZeroSpatialTangent(ot) ? {} : { outTangent: structuredClone(ot) }),
  });

  if (splitFragment === "start") {
    if (track.loop !== undefined && compareRational(lastRat, splitRat) < 0) {
      const next = dedupeAnchorKeyframes(ordered.map(entry => {
        if (entry.kf.roving === true) return structuredClone(entry.kf) as Record<string, unknown>;
        return {
          at: structuredClone(entry.exactTime!),
          value: structuredClone(entry.kf.value),
          ...(entry.kf.easing === undefined ? {} : { easing: structuredClone(entry.kf.easing) }),
          ...tangentFields(entry.kf.inTangent, entry.kf.outTangent),
        };
      }));
      return { ...baseMeta, loop: track.loop, keyframes: next } as unknown as T;
    }
    if (compareRational(splitRat, firstRat) <= 0) {
      const firstVal = evaluateCompiledNleAnimatedTrack(compiled, splitRat);
      return { ...baseMeta, keyframes: [{ at: structuredClone(splitAt), value: structuredClone(firstVal) }] } as unknown as T;
    }
    if (compareRational(splitRat, lastRat) >= 0) {
      const next = dedupeAnchorKeyframes(ordered.map(entry => {
        if (entry.kf.roving === true) return structuredClone(entry.kf) as Record<string, unknown>;
        return {
          at: structuredClone(entry.exactTime!),
          value: structuredClone(entry.kf.value),
          ...(entry.kf.easing === undefined ? {} : { easing: structuredClone(entry.kf.easing) }),
          ...tangentFields(entry.kf.inTangent, entry.kf.outTangent),
        };
      }));
      return { ...baseMeta, keyframes: next } as unknown as T;
    }
    const next: Record<string, unknown>[] = [];
    for (const span of plan.spans) {
      const spanStartRat = compRats[span.startIdx]!;
      const spanEndRat = compRats[span.endIdx]!;
      const cmpEnd = compareRational(splitRat, spanEndRat);
      if (cmpEnd >= 0) {
        for (let idx = span.startIdx; idx < span.endIdx; idx += 1) {
          const entry = ordered[idx]!;
          if (entry.kf.roving === true) next.push(structuredClone(entry.kf));
          else {
            next.push({
              at: structuredClone(entry.exactTime!),
              value: structuredClone(entry.kf.value),
              ...(entry.kf.easing === undefined ? {} : { easing: structuredClone(entry.kf.easing) }),
              ...tangentFields(entry.kf.inTangent, entry.kf.outTangent),
            });
          }
        }
        if (cmpEnd === 0) {
          const endEntry = ordered[span.endIdx]!;
          next.push({
            at: structuredClone(splitAt),
            value: structuredClone(endEntry.kf.value),
            ...tangentFields(endEntry.kf.inTangent, undefined),
          });
          return { ...baseMeta, keyframes: dedupeAnchorKeyframes(next) } as unknown as T;
        }
        continue;
      }
      const startEntry = ordered[span.startIdx]!;
      if (span.easing === "hold") {
        next.push({
          at: structuredClone(startEntry.exactTime!),
          value: structuredClone(startEntry.kf.value),
          easing: "hold",
        });
        next.push({ at: structuredClone(splitAt), value: structuredClone(startEntry.kf.value) });
        return { ...baseMeta, keyframes: dedupeAnchorKeyframes(next) } as unknown as T;
      }
      const frac = rationalToNumber(divideRational(subtractRational(splitRat, spanStartRat), subtractRational(spanEndRat, spanStartRat)));
      const p = evaluateNleEasing(span.easing, frac);
      const sampled = evalSpatialSpanAtProgress(span, p);
      const cutSub = span.segments.find(s => s.leftIdx === sampled.subIdx)!;
      for (let idx = span.startIdx; idx < sampled.subIdx; idx += 1) {
        const entry = ordered[idx]!;
        if (entry.kf.roving === true) next.push(structuredClone(entry.kf));
        else {
          next.push({
            at: structuredClone(entry.exactTime!),
            value: structuredClone(entry.kf.value),
            ...tangentFields(entry.kf.inTangent, entry.kf.outTangent),
          });
        }
      }
      const leftEntry = ordered[sampled.subIdx]!;
      if (sampled.u <= 1e-6) {
        if (sampled.subIdx === span.startIdx && compareRational(splitRat, spanStartRat) > 0) {
          next.push({
            at: structuredClone(leftEntry.exactTime!),
            value: structuredClone(leftEntry.kf.value),
            ...tangentFields(leftEntry.kf.inTangent, undefined),
          });
          next.push({
            at: structuredClone(splitAt),
            value: structuredClone(leftEntry.kf.value),
          });
        } else {
          next.push({
            at: structuredClone(splitAt),
            value: structuredClone(leftEntry.kf.value),
            ...tangentFields(leftEntry.kf.inTangent, undefined),
          });
        }
      } else {
        const subDiv = cutSub.curved
          ? subdivideSpatialCubic(cutSub.p0, cutSub.c1, cutSub.c2, cutSub.p3, sampled.u)
          : undefined;
        if (leftEntry.kf.roving === true) {
          next.push({
            roving: true,
            value: structuredClone(leftEntry.kf.value),
            ...tangentFields(leftEntry.kf.inTangent, subDiv?.leftOut),
          });
        } else {
          next.push({
            at: structuredClone(leftEntry.exactTime!),
            value: structuredClone(leftEntry.kf.value),
            ...tangentFields(leftEntry.kf.inTangent, subDiv?.leftOut),
          });
        }
        next.push({
          at: structuredClone(splitAt),
          value: structuredClone(subDiv ? subDiv.splitPoint : sampled.value),
          ...tangentFields(subDiv?.splitIn, undefined),
        });
      }
      return { ...baseMeta, keyframes: dedupeAnchorKeyframes(next) } as unknown as T;
    }
    return { ...baseMeta, keyframes: dedupeAnchorKeyframes(next) } as unknown as T;
  }

  // splitFragment === "end"
  if (track.loop !== undefined) {
    const shifted = dedupeAnchorKeyframes(ordered.map(entry => {
      if (entry.kf.roving === true) return structuredClone(entry.kf) as Record<string, unknown>;
      return {
        at: subtractExactTemporalValues(entry.exactTime!, splitAt),
        value: structuredClone(entry.kf.value),
        ...(entry.kf.easing === undefined ? {} : { easing: structuredClone(entry.kf.easing) }),
        ...tangentFields(entry.kf.inTangent, entry.kf.outTangent),
      };
    }));
    return {
      ...baseMeta,
      loop: track.loop,
      keyframes: shifted,
    } as unknown as T;
  }
  const emitRightEntry = (entry: typeof ordered[number], overrideInTangent?: readonly number[]): Record<string, unknown> => {
    const it = overrideInTangent !== undefined ? overrideInTangent : entry.kf.inTangent;
    if (entry.kf.roving === true) {
      return {
        roving: true,
        value: structuredClone(entry.kf.value),
        ...tangentFields(it, entry.kf.outTangent),
      };
    }
    if (entry.kf.edge === "end") {
      const cloned = structuredClone(entry.kf) as Record<string, unknown>;
      delete cloned.inTangent;
      if (!isNleZeroSpatialTangent(it)) cloned.inTangent = structuredClone(it);
      return cloned;
    }
    return {
      at: subtractExactTemporalValues(entry.kf.at, splitAt),
      value: structuredClone(entry.kf.value),
      ...(entry.kf.easing === undefined ? {} : { easing: structuredClone(entry.kf.easing) }),
      ...tangentFields(it, entry.kf.outTangent),
    };
  };

  if (compareRational(splitRat, lastRat) >= 0) {
    const endVal = evaluateCompiledNleAnimatedTrack(compiled, splitRat);
    return { ...baseMeta, keyframes: [{ at: zero, value: structuredClone(endVal) }] } as unknown as T;
  }
  if (compareRational(splitRat, firstRat) <= 0) {
    const next = dedupeAnchorKeyframes(ordered.map(entry => emitRightEntry(entry)));
    return {
      ...baseMeta,
      keyframes: next,
    } as unknown as T;
  }

  const next: Record<string, unknown>[] = [];
  let started = false;
  for (const span of plan.spans) {
    const spanStartRat = compRats[span.startIdx]!;
    const spanEndRat = compRats[span.endIdx]!;
    if (!started) {
      const cmpEnd = compareRational(splitRat, spanEndRat);
      if (cmpEnd >= 0) {
        if (cmpEnd === 0) {
          const endEntry = ordered[span.endIdx]!;
          next.push({
            at: zero,
            value: structuredClone(endEntry.kf.value),
            ...(endEntry.kf.roving !== true && endEntry.kf.easing !== undefined ? { easing: structuredClone(endEntry.kf.easing) } : {}),
            ...tangentFields(undefined, endEntry.kf.outTangent),
          });
          started = true;
        }
        continue;
      }
      started = true;
      if (span.easing === "hold") {
        next.push({ at: zero, value: structuredClone(ordered[span.startIdx]!.kf.value), easing: "hold" });
        next.push(emitRightEntry(ordered[span.endIdx]!));
        continue;
      }
      const frac = rationalToNumber(divideRational(subtractRational(splitRat, spanStartRat), subtractRational(spanEndRat, spanStartRat)));
      const p = evaluateNleEasing(span.easing, frac);
      const sampled = evalSpatialSpanAtProgress(span, p);
      const cutSub = span.segments.find(s => s.leftIdx === sampled.subIdx)!;
      if (sampled.u >= 1 - 1e-6) {
        const rightEntry = ordered[sampled.subIdx + 1]!;
        if (sampled.subIdx + 1 === span.endIdx && compareRational(splitRat, spanEndRat) < 0) {
          next.push({ at: zero, value: structuredClone(rightEntry.kf.value) });
          next.push(emitRightEntry(rightEntry, []));
        } else {
          next.push({
            at: zero,
            value: structuredClone(rightEntry.kf.value),
            ...(rightEntry.kf.roving !== true && rightEntry.kf.easing !== undefined ? { easing: structuredClone(rightEntry.kf.easing) } : {}),
            ...tangentFields(undefined, rightEntry.kf.outTangent),
          });
          for (let idx = sampled.subIdx + 2; idx <= span.endIdx; idx += 1) {
            next.push(emitRightEntry(ordered[idx]!));
          }
        }
      } else {
        const subDiv = cutSub.curved
          ? subdivideSpatialCubic(cutSub.p0, cutSub.c1, cutSub.c2, cutSub.p3, sampled.u)
          : undefined;
        next.push({
          at: zero,
          value: structuredClone(subDiv ? subDiv.splitPoint : sampled.value),
          ...tangentFields(undefined, subDiv?.splitOut),
        });
        const nextEntry = ordered[sampled.subIdx + 1]!;
        const nextRec = emitRightEntry(nextEntry, subDiv ? subDiv.rightIn : []);
        if (subDiv === undefined) delete nextRec.inTangent;
        next.push(nextRec);
        for (let idx = sampled.subIdx + 2; idx <= span.endIdx; idx += 1) {
          next.push(emitRightEntry(ordered[idx]!));
        }
      }
      continue;
    }
    for (let idx = span.startIdx + 1; idx <= span.endIdx; idx += 1) {
      next.push(emitRightEntry(ordered[idx]!));
    }
  }

  return {
    ...baseMeta,
    keyframes: dedupeAnchorKeyframes(next),
  } as unknown as T;
}

/** Trim or split an NleAnimatedTrack across an Item-local range edit, preserving edge anchoring, type, spatial tangents, roving, autoOrient, loop, `<val>` refs, 3D projections and split continuity. */
export function sliceNleAnimatedTrack<T extends NleAnimatedTrack>(
  track: T,
  oldDuration: ExactTemporalValue,
  range: TemporalRange,
  splitFragment?: "start" | "end",
): T {
  if (!isNleKeyframeAnimatedTrack(track)) {
    return structuredClone(track);
  }
  const type = nleAnimatedTrackType(track);
  const discrete = type === "boolean" || type === "string";
  const autoOrient = "autoOrient" in track && (track as { readonly autoOrient?: boolean }).autoOrient === true;
  const prefix = {
    ...(track.type === undefined ? {} : { type: track.type }),
    ...(track.loop === undefined ? {} : { loop: track.loop }),
    ...(autoOrient ? { autoOrient: true } : {}),
  };

  if (splitFragment === undefined) {
    const zero = exactTemporalZero();
    const startShift = range.start;
    const isStartZero = compareExactTemporalValues(startShift, zero) === 0;
    return {
      ...prefix,
      keyframes: (track.keyframes as readonly (NleKeyframe<NleAnimatedValue> | NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>)[]).map((kf) => {
        if ("roving" in kf && kf.roving === true) return structuredClone(kf);
        const anchor = kf as NleKeyframe<NleAnimatedValue>;
        if (anchor.edge === "end" || isStartZero) return structuredClone(kf);
        return {
          ...structuredClone(kf),
          at: subtractExactTemporalValues(anchor.at, startShift),
        };
      }),
    } as unknown as T;
  }

  if (type === "vec2" || type === "vec3") {
    return sliceSpatialTrack(track as unknown as NleVec2KeyframeTrack | NleVec3KeyframeTrack, oldDuration, range, splitFragment) as unknown as T;
  }

  const resolved = (track.keyframes as readonly NleKeyframe<NleAnimatedValue>[]).map((kf, order) => ({
    kf,
    time: resolveNleKeyframeTime(kf, oldDuration),
    order,
  })).sort((a, b) => compareExactTemporalValues(a.time, b.time) || a.order - b.order);

  if (splitFragment === "start") {
    const splitAt = range.end;
    const before = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) < 0);
    const exact = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) === 0);
    const after = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) > 0);
    const next: Record<string, unknown>[] = before.map(({ kf, time }) => ({
      at: structuredClone(time),
      value: structuredClone(kf.value),
      ...(kf.easing === undefined ? {} : { easing: structuredClone(kf.easing) }),
    }));
    const lastResolvedTime = resolved[resolved.length - 1]!.time;
    const loopActiveBeforeSplit = track.loop !== undefined && compareExactTemporalValues(lastResolvedTime, splitAt) < 0;
    if (loopActiveBeforeSplit) {
      const deduped = dedupeAnchorKeyframes(next);
      return {
        ...prefix,
        keyframes: deduped.length > 0 ? deduped : [{ at: structuredClone(splitAt), value: structuredClone(evaluateNleAnimatedTrack(track, splitAt, oldDuration)) }],
      } as unknown as T;
    }
    if (exact.length > 0) {
      const lastExact = exact[exact.length - 1]!;
      next.push({ at: structuredClone(splitAt), value: structuredClone(lastExact.kf.value) });
    } else if (after.length > 0 || next.length === 0) {
      const vSplit = evaluateNleAnimatedTrack(track, splitAt, oldDuration);
      next.push({ at: structuredClone(splitAt), value: structuredClone(vSplit) });
    }
    return {
      ...(track.type === undefined ? {} : { type: track.type }),
      keyframes: dedupeAnchorKeyframes(next),
    } as unknown as T;
  }

  // splitFragment === "end"
  const splitAt = range.start;
  const zero = exactTemporalZero();
  if (track.loop !== undefined) {
    const shifted = dedupeAnchorKeyframes(resolved.map(({ kf, time }) => ({
      at: subtractExactTemporalValues(time, splitAt),
      value: structuredClone(kf.value),
      ...(kf.easing === undefined ? {} : { easing: structuredClone(kf.easing) }),
    })));
    return {
      ...prefix,
      keyframes: shifted,
    } as unknown as T;
  }
  const before = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) < 0);
  const exact = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) === 0);
  const after = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) > 0);
  const next: Record<string, unknown>[] = [];

  if (exact.length > 0) {
    const firstExact = exact[exact.length - 1]!;
    if (firstExact.kf.edge === "end") {
      next.push(structuredClone(firstExact.kf) as Record<string, unknown>);
    } else {
      next.push({
        at: zero,
        value: structuredClone(firstExact.kf.value),
        ...(firstExact.kf.easing === undefined ? {} : { easing: structuredClone(firstExact.kf.easing) }),
      });
    }
  } else if (before.length > 0 || after.length === 0) {
    const vSplit = evaluateNleAnimatedTrack(track, splitAt, oldDuration);
    const activeBefore = before[before.length - 1];
    const easing = !discrete && activeBefore?.kf.easing === "hold" ? "hold" : undefined;
    next.push({
      at: zero,
      value: structuredClone(vSplit),
      ...(easing === undefined ? {} : { easing }),
    });
  }

  for (const { kf } of after) {
    if (kf.edge === "end") {
      next.push(structuredClone(kf) as Record<string, unknown>);
    } else {
      next.push({
        at: subtractExactTemporalValues(kf.at, splitAt),
        value: structuredClone(kf.value),
        ...(kf.easing === undefined ? {} : { easing: structuredClone(kf.easing) }),
      });
    }
  }
  return {
    ...(track.type === undefined ? {} : { type: track.type }),
    keyframes: dedupeAnchorKeyframes(next),
  } as unknown as T;
}
