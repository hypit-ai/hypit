import {
  assertExactRationalWire,
  assertExactTemporalValue,
  ceilRational,
  exactTemporalRational,
  multiplyRational,
  parseExactRationalWire,
  rational,
  rationalToNumber,
  type ExactRationalWire,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  assertPictureSpatialState,
  type PictureRect,
  type PictureSpatialEffect,
  type PictureSpatialState,
} from "./picture-space.js";
import type { PictureFrameRate, PictureTemporalSemantics, PictureWorkingSpace } from "./types.js";
import type {
  PictureLinearRgbTransfer,
  PictureDetail,
  PictureRgbCorrection,
  PictureRgbTransferAnimatedStages,
} from "./rgb-transfer.js";
import {
  validateWgslFragmentPass,
  wgslShaderUsesTimeUniforms,
  type WgslParamsLayout,
} from "./wgsl-params.js";

/** Authoritative execution-time classification for any Picture compositor node or segment. */
export type PictureNodeTemporalMode = "static" | "pure" | "sequential";

export type PictureNodeContract = {
  /**
   * - "static": frame-independent (safe to reuse across frames when inputs are static).
   * - "pure": time-dependent stateless function f(t, inputs) (safe for random seek & parallel splitting).
   * - "sequential": stateful history machine (requires ordered stepping across frames).
   */
  readonly temporal: PictureNodeTemporalMode;
  /** True when the node has an async preparation barrier before first render. */
  readonly asyncPrepare?: boolean;
  /** True when a sequential node supports captureState/restoreState checkpointing. */
  readonly checkpointable?: boolean;
};

const TEMPORAL_RANK: Readonly<Record<PictureNodeTemporalMode, number>> = {
  static: 0,
  pure: 1,
  sequential: 2,
};

/** Lattice join over PictureNodeTemporalMode (`static < pure < sequential`). */
export function joinPictureTemporalMode(
  left: PictureNodeTemporalMode,
  right: PictureNodeTemporalMode,
): PictureNodeTemporalMode {
  return TEMPORAL_RANK[left] >= TEMPORAL_RANK[right] ? left : right;
}

/** True when any WGSL pass references a time-varying built-in uniform (`b.u_time`, `b.u_frame`, `b.u_source_time`, `b.u_source_velocity`, or `b.u_spatial_velocity`). */
export function shaderUsesTimeUniforms(
  passes: readonly { readonly fragment?: string }[],
): boolean {
  return wgslShaderUsesTimeUniforms(passes);
}

export type PictureBlendMode =
  | "normal"
  | "multiply"
  | "screen"
  | "overlay"
  | "darken"
  | "lighten"
  | "add"
  | "difference"
  | "soft-light"
  | "hard-light"
  | "hue"
  | "saturation"
  | "color"
  | "luminosity"
  | "source-atop"
  | "stencil-alpha"
  | "silhouette-alpha"
  | "stencil-luma"
  | "silhouette-luma";

export const pictureBlendModes: readonly PictureBlendMode[] = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten", "add", "difference", "soft-light", "hard-light",
  "hue", "saturation", "color", "luminosity",
  "source-atop", "stencil-alpha", "silhouette-alpha", "stencil-luma", "silhouette-luma",
];

/** Shared deterministic separable Gaussian blur policy across compositor and GPU operators. */
export const PICTURE_GAUSSIAN_BLUR = {
  /** Radius-to-sigma ratio (`sigma = radius * sigmaRatio`). */
  sigmaRatio: 0.5,
  /** Floor Gaussian sigma in local pixels when blur is active. */
  minSigma: 0.25,
  /** Kernel truncation radius in multiples of sigma (`3σ` ≈ 99.73% energy). */
  supportSigmaMultiplier: 3,
  /** Maximum 1D separable taps per side. */
  maxTaps: 48,
  /** Floor density factor for tap count calculation. */
  minDensity: 0.125,
  /** Blur radii at or below this epsilon skip blur passes. */
  zeroEpsilon: 0.01,
  /** Radius thresholds for deterministic downsampling (`1 -> 0.5 -> 0.25`). */
  halfScaleThresholdPx: 16,
  quarterScaleThresholdPx: 64,
} as const;

export function gaussianBlurSupportRadius(radius: number): number {
  return Math.max(0, radius) * PICTURE_GAUSSIAN_BLUR.sigmaRatio * PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier;
}

export function gaussianBlurDownsampleScale(radius: number): 1 | 0.5 | 0.25 {
  if (radius > PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx) return 0.25;
  if (radius > PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx) return 0.5;
  return 1;
}

export type PictureUniformValue =
  | number
  | readonly [number, number]
  | readonly [number, number, number]
  | readonly [number, number, number, number]
  | readonly number[];

export type PictureAnimatedEasing =
  | "linear"
  | "hold"
  | "ease"
  | "ease-in"
  | "ease-out"
  | "ease-in-out"
  | { readonly cubicBezier: readonly [number, number, number, number] };

export type PicturePathPoint = {
  /** Vertex position [x, y] (normalized [0..1] relative to reference box for masks & shapes). */
  readonly p: readonly [number, number];
  /** Optional incoming cubic Bezier handle offset relative to `p` (default [0, 0]). */
  readonly in?: readonly [number, number];
  /** Optional outgoing cubic Bezier handle offset relative to `p` (default [0, 0]). */
  readonly out?: readonly [number, number];
};

export type PicturePath = {
  readonly closed: boolean;
  readonly points: readonly PicturePathPoint[];
};

export type PicturePathMaskMode = "add" | "subtract" | "intersect";

export type PicturePathMaskShape = {
  readonly path: PicturePath;
  readonly mode?: PicturePathMaskMode;
  /** Optional key in `animatedParams` supplying an animated `PicturePath` overriding `path`. */
  readonly pathParam?: string;
  readonly opacity?: number;
  readonly opacityParam?: string;
  readonly opacityScale?: number;
  readonly invert?: boolean;
};

export type PicturePathMaskProgram = {
  readonly shapes: readonly PicturePathMaskShape[];
  /** Morphological circular expansion/contraction in local pixels (+ expands, - contracts). */
  readonly expansion?: number;
  readonly expansionParam?: string;
  /** Separable Gaussian feather radius in local pixels (>= 0). */
  readonly feather?: number;
  readonly featherParam?: string;
  /** Overall mask opacity in [0, 1]. */
  readonly opacity?: number;
  readonly opacityParam?: string;
  readonly opacityScale?: number;
  /** When true, the enclosing alpha-mix inverts the composed mask (preserving unbounded exterior). */
  readonly invert?: boolean;
  readonly outset?: PictureOutset;
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type PictureAnimatedValue =
  | number
  | readonly [number, number]
  | readonly [number, number, number]
  | string
  | boolean
  | PicturePath;

export type PictureAnimatedKeyframe = {
  /** Exact rational timestamp `[numerator, denominator]` (base-10 BigInt strings). */
  readonly t: ExactRationalWire;
  readonly v: PictureAnimatedValue;
  readonly e?: PictureAnimatedEasing;
  /** Optional incoming spatial cubic Bezier handle offset relative to `v` (for vec2/vec3). */
  readonly it?: readonly [number, number] | readonly [number, number, number];
  /** Optional outgoing spatial cubic Bezier handle offset relative to `v` (for vec2/vec3). */
  readonly ot?: readonly [number, number] | readonly [number, number, number];
  /** True when this interior vec2/vec3 keyframe roves in time by arc length between surrounding anchors. */
  readonly rv?: true;
};

export type PicturePointProjection3d = {
  readonly canvasW: number;
  readonly canvasH: number;
  readonly canvasCx: number;
  readonly canvasCy: number;
  /** Exact rational composition duration in seconds. */
  readonly compDuration: ExactRationalWire;
  readonly defaultPersp: number;
  readonly defaultFov: number;
  readonly defaultNear: number;
  readonly defaultFar: number;
  readonly cameraShots: readonly Record<string, unknown>[];
  readonly target:
    | { readonly kind: "surface"; readonly spec: Record<string, unknown> }
    | { readonly kind: "rig"; readonly rig: string };
  readonly point: readonly [number, number, number];
  readonly rigs?: Readonly<Record<string, readonly Record<string, unknown>[]>>;
  readonly outerStacks?: readonly Record<string, unknown>[];
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type PictureAnimatedTrack = {
  readonly type: "number" | "vec2" | "vec3" | "color" | "boolean" | "string" | "path";
  readonly loop?: "cycle" | "pingpong" | "offset" | "continue";
  /** Control clock name in `controls` used to sample `t` (defaults to "time"). */
  readonly control?: string;
  readonly keyframes: readonly PictureAnimatedKeyframe[];
  /** Optional source keyframe value type when extracting a scalar component from vec2/vec3. */
  readonly sourceType?: "vec2" | "vec3";
  /** Optional vector component index (`0`=x, `1`=y, `2`=z) extracted before affine remap. */
  readonly component?: 0 | 1 | 2;
  /** Optional affine scale factor(s) applied after interpolation/extraction. */
  readonly scale?: number | readonly number[];
  /** Optional affine offset(s) applied after scale. */
  readonly offset?: number | readonly number[];
  /** Optional clamp lower bound applied to numeric/vector output. */
  readonly min?: number;
  /** Optional clamp upper bound applied to numeric/vector output. */
  readonly max?: number;
  /** Optional deterministic 3D->2D point projection program (evaluates on Composition clock; keyframes empty). */
  readonly project3d?: PicturePointProjection3d;
};

export type PictureUniformComponentBinding =
  | number
  | {
      readonly param: string;
      readonly fallback?: number;
      readonly scale?: number;
      readonly offset?: number;
      readonly min?: number;
      readonly max?: number;
    };

export type PictureUniformBinding =
  | string
  | {
      readonly param: string;
      readonly fallback?: number;
      readonly scale?: number;
      readonly offset?: number;
      readonly min?: number;
      readonly max?: number;
      readonly colorFormat?: "rgb" | "rgba" | "linear-rgb" | "linear-rgba";
    }
  | {
      readonly kind: "vec";
      readonly components: readonly PictureUniformComponentBinding[];
    }
  | {
      readonly kind: "polar";
      readonly angleParam?: string;
      readonly angleFallback?: number;
      readonly angleUnit?: "deg" | "rad";
      readonly radiusParam?: string;
      readonly radiusFallback?: number;
      readonly radiusScale?: number;
      readonly minRadius?: number;
      readonly maxRadius?: number;
    }
  | {
      readonly kind: "control-progress";
      readonly control: string;
      readonly duration: ExactTemporalValue;
      readonly easing?: PictureDissolveEasing;
    };

export type PictureOutset = {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
};

export type PictureSpatialEvaluation = PictureSpatialState & {
  readonly opacity?: number;
  readonly clipInset?: readonly [number, number, number, number];
};

export const PICTURE_BUILTIN_EVALUATORS = [
  "nle-opacity",
  "nle-framing",
  "nle-stack-transform",
  "nle-world-transform",
  "nle-space-3d",
  "spatial-edge-wipe",
  "spatial-perspective-flight",
  "rgb-transfer-params",
] as const;

export type PictureBuiltinEvaluatorId = (typeof PICTURE_BUILTIN_EVALUATORS)[number];

export function assertPictureBuiltinEvaluatorId(value: unknown, label: string): asserts value is PictureBuiltinEvaluatorId {
  if (typeof value !== "string" || !(PICTURE_BUILTIN_EVALUATORS as readonly string[]).includes(value)) {
    throw new Error(`${label} must be one of ${PICTURE_BUILTIN_EVALUATORS.join(", ")}.`);
  }
}

export type PictureSpatialProgram = {
  readonly state?: PictureSpatialEvaluation;
  /** Declarative animated parameter key in `animatedParams` driving `clipRadius` (clamped `>= 0`). */
  readonly clipRadiusParam?: string;
  /** Built-in native TypeScript evaluator ID (zero `new Function` overhead). */
  readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
  /** Synchronous JS function body `(data, context) => (frame) => PictureSpatialEvaluation`. */
  readonly evaluate?: string;
  readonly data?: unknown;
  /** Built-in compiled parameter tracks accessible via `context.param(name, frame)`. */
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type PictureSurfacePrecision = "rgba8" | "rgba16f";

export const PICTURE_SAMPLER_ADDRESS_MODES = [
  "clamp-to-edge",
  "mirror-repeat",
  "repeat",
  "transparent-border",
] as const;

export type PictureSamplerAddressMode = (typeof PICTURE_SAMPLER_ADDRESS_MODES)[number];

export const PICTURE_SAMPLER_FILTER_MODES = [
  "linear",
  "nearest",
  "mipmap-linear",
] as const;

export type PictureSamplerFilterMode = (typeof PICTURE_SAMPLER_FILTER_MODES)[number];

export type PictureSamplerSpec = {
  readonly addressMode?: PictureSamplerAddressMode;
  readonly addressModeU?: PictureSamplerAddressMode;
  readonly addressModeV?: PictureSamplerAddressMode;
  readonly filter?: PictureSamplerFilterMode;
};

/** Hardware sampler state plus the axes whose out-of-range samples a shader helper turns transparent. */
export type NormalizedPictureSampler = {
  readonly key: string;
  readonly addressModeU: Exclude<PictureSamplerAddressMode, "transparent-border">;
  readonly addressModeV: Exclude<PictureSamplerAddressMode, "transparent-border">;
  readonly filter: PictureSamplerFilterMode;
  readonly transparentU: boolean;
  readonly transparentV: boolean;
};

/** Single owner of sampler defaults, per-axis overrides and `transparent-border` lowering to `clamp-to-edge`. */
export function normalizePictureSampler(spec: PictureSamplerSpec | "linear" | "nearest" | "mip"): NormalizedPictureSampler {
  const s: PictureSamplerSpec = typeof spec === "string" ? { filter: spec === "mip" ? "mipmap-linear" : spec } : spec;
  const u = s.addressModeU ?? s.addressMode ?? "clamp-to-edge";
  const v = s.addressModeV ?? s.addressMode ?? "clamp-to-edge";
  const addressModeU = u === "transparent-border" ? "clamp-to-edge" : u;
  const addressModeV = v === "transparent-border" ? "clamp-to-edge" : v;
  const filter = s.filter ?? "linear";
  return {
    key: `${addressModeU}|${addressModeV}|${filter}`,
    addressModeU,
    addressModeV,
    filter,
    transparentU: u === "transparent-border",
    transparentV: v === "transparent-border",
  };
}

export type PictureShaderTemporalInput = {
  /** Upstream input key declared on the enclosing shader node's `inputs` (e.g. `"signal"`, `"outgoing"`, `"incoming"`). */
  readonly input: string;
  /** Orthogonal offset in output frames (`kind: "frame"`) or physical rational seconds (`kind: "time"`). */
  readonly offset: PictureTemporalOffset;
  /** Boundary behavior when the offset falls outside `[0, frameCount - 1]` (defaults to `"clamp"`). */
  readonly boundary?: "clamp" | "transparent";
};

/** Maximum passes permitted in a single `PictureShaderProgram` (Windows WDDM 2s TDR guardrail). */
export const PICTURE_SHADER_MAX_PASSES = 16;

export type PictureShaderFeedbackBuffer = {
  /** Pass ID whose rendered output updates this persistent feedback buffer for the next frame. */
  readonly source: string;
  /** Offscreen precision for the persistent feedback texture (defaults to `"rgba16f"`). */
  readonly precision?: PictureSurfacePrecision;
};

export type PictureShaderFeedback = {
  /** 1..4 named persistent GPU state buffers exposed as readable texture inputs (previous frame's state). */
  readonly buffers: Readonly<Record<string, PictureShaderFeedbackBuffer>>;
  /** Maximum deterministic preroll duration on random/backward seek (defaults to 2s; max 10s). */
  readonly preroll?: ExactTemporalValue;
};

export type PictureShaderMotionDirection = "forward" | "backward" | "centered";

/** Single authoritative default direction when a `motion` AOV omits `direction`. */
export const DEFAULT_MOTION_AOV_DIRECTION: PictureShaderMotionDirection = "forward";

/**
 * Declarative on-demand Auxiliary Output Variable (AOV) requested by a `shader` node.
 * Allocated and computed strictly when declared (zero unused overhead).
 */
export type PictureShaderAovInput =
  | {
      readonly kind: "motion";
      /** Upstream input key declared on the shader node (`inputs`) whose adjacent frame(s) drive optical flow. */
      readonly input: string;
      /**
       * - `"forward"` (default): `curr -> next` bidirectional UV flow `(fwdU, fwdV, bwdU, bwdV)`.
       * - `"backward"`: `prev -> curr` bidirectional UV flow `(fwdU, fwdV, bwdU, bwdV)`.
       */
      readonly direction?: "forward" | "backward";
      /** Optional companion 1x1 scene-cut metric input name (`(cutFlag, mWarp, mRaw, mFb)`). */
      readonly cut?: string;
    }
  | {
      readonly kind: "motion";
      /** Upstream input key declared on the shader node (`inputs`) whose adjacent frame(s) drive optical flow. */
      readonly input: string;
      /** Symmetric 1-frame velocity `(velU, velV, speedFlowPx, valid)` combining prev/next with cut guard. */
      readonly direction: "centered";
      /** Optional companion 1x1 scene-cut metric input name (`(cutFlag, mWarp, mRaw, mFb)`). */
      readonly cut?: string;
      /**
       * Optional McGuire dilated tile-max velocity AOV input name (`direction: "centered"` only).
       * Computed alongside the centered velocity field via separable fragment passes.
       */
      readonly neighborMax?: string;
      /**
       * Optional shader uniform names whose product (times `velocityScaleMultiplier`) scales the
       * centered velocity field. When `<= 1e-4`, optical flow is skipped.
       */
      readonly velocityScaleUniforms?: readonly string[];
      /** Optional constant multiplier combined with `velocityScaleUniforms` (defaults to `1`). */
      readonly velocityScaleMultiplier?: number;
      /**
       * Optional shader uniform name clamping logical-pixel velocity magnitude and sizing
       * `neighborMax` tile dilation. When `<= 0.1`, optical flow is skipped.
       */
      readonly maxRadiusUniform?: string;
    }
  | {
      readonly kind: "motion-pair";
      /** First upstream input key declared on the shader node (e.g. `"outgoing"`). */
      readonly from: string;
      /** Second upstream input key declared on the shader node (e.g. `"incoming"`). */
      readonly to: string;
      /** Optional companion 1x1 scene-cut metric input name (`(cutFlag, mWarp, mRaw, mFb)`). */
      readonly cut?: string;
    }
  | {
      readonly kind: "depth";
      /** Upstream input key from which to pull the analytical 3D depth AOV (`(viewZ, normDepth, valid, 1)` in `rgba16f`). */
      readonly input: string;
    };

type PictureShaderPassBase = {
  readonly id: string;
  /** Maps WGSL `texture_2d<f32>` binding names to upstream input names ("signal", "outgoing", "incoming", temporal tap name, feedback buffer name, optional input name, or prior pass id). */
  readonly inputs: Readonly<Record<string, string>>;
  /** Optional per-binding sampler specifications keyed by WGSL texture binding name in `inputs` (exposes `samp_<name>` and `sample_<name>(uv, lod)`). */
  readonly samplers?: Readonly<Record<string, PictureSamplerSpec>>;
  /** Optional per-pass constant uniforms merged on top of node uniforms (e.g. pass direction vectors or scale factors). */
  readonly uniforms?: Readonly<Record<string, PictureUniformValue>>;
  /** Optional resolution scale factor relative to upstream density (e.g. 0.5 for downsampled blur). */
  readonly scale?: number;
  /** Optional support expansion in local signal coordinates. */
  readonly outset?: PictureOutset;
  /** Optional offscreen surface precision for this pass (`"rgba8"` or `"rgba16f"`). */
  readonly precision?: PictureSurfacePrecision;
  /** When true, generates a full GPU mipmap pyramid on this pass's output texture for downstream `mipmap-linear` / `textureSampleLevel` sampling. */
  readonly mipmapped?: boolean;
};

export type PictureShaderFragmentPass = PictureShaderPassBase & {
  readonly kind?: "fragment";
  /** WGSL fragment shader source defining `@fragment fn main(in: FullOut) -> @location(0) vec4<f32>`. */
  readonly fragment: string;
};

export type PictureShaderPass = PictureShaderFragmentPass;

export type PictureShaderBypassCondition = {
  /** Scalar uniform name evaluated after `uniforms` / `uniformBindings` / overrides; when `<= threshold`, all passes and AOVs are skipped. */
  readonly uniform: string;
  /** Zero-strength threshold (defaults to `1e-4`). */
  readonly threshold?: number;
  /** Upstream input key forwarded zero-copy on bypass (defaults to `"signal"`). */
  readonly input?: string;
};

type PictureCompositorShaderPassBase = {
  readonly id: string;
  readonly shader: number;
  readonly inputs: Readonly<Record<string, string>>;
  readonly samplers?: Readonly<Record<string, PictureSamplerSpec>>;
  readonly uniforms?: Readonly<Record<string, PictureUniformValue>>;
  readonly scale?: number;
  readonly outset?: PictureOutset;
  readonly precision?: PictureSurfacePrecision;
  readonly mipmapped?: boolean;
};

export type PictureCompositorShaderPass = PictureCompositorShaderPassBase & {
  readonly kind?: "fragment";
};

/**
 * Pure single-source-of-truth declarative zero-strength bypass evaluator for `shader` nodes.
 * Shared across `temporal-footprint.ts` (neighbor decoding), `render-frame.ts` (pre-transform
 * support / `outset`), and `eval-shader.ts` (runtime execution) so bypassed shaders never
 * inflate bounding regions or decode unused neighbor frames.
 */
export function resolveShaderBypassInputId(
  node: {
    readonly inputs: Readonly<Record<string, string>>;
    readonly feedback?: PictureShaderFeedback;
    readonly bypassWhen?: readonly PictureShaderBypassCondition[];
    readonly spatial?: PictureSpatialEffect;
  },
  uniforms: Readonly<Record<string, PictureUniformValue>> | null | undefined,
  spatial?: PictureSpatialEvaluation | null,
): string | null {
  if (node.feedback !== undefined || node.bypassWhen === undefined || node.bypassWhen.length === 0) {
    return null;
  }
  const effSpatial = spatial ?? (node.spatial !== undefined && node.spatial !== "render" ? node.spatial : undefined);
  if (
    effSpatial !== undefined
    && (effSpatial.clip !== undefined || ("clipInset" in effSpatial && effSpatial.clipInset !== undefined))
  ) {
    return null;
  }
  for (const cond of node.bypassWhen) {
    const raw = uniforms?.[cond.uniform];
    const scalar = typeof raw === "number"
      ? raw
      : (Array.isArray(raw) && typeof raw[0] === "number" ? raw[0] : Number.NaN);
    const threshold = cond.threshold ?? 1e-4;
    if (Number.isFinite(scalar) && scalar <= threshold) {
      const forwardKey = cond.input ?? "signal";
      const forwardId = node.inputs[forwardKey];
      if (forwardId !== undefined) return forwardId;
    }
  }
  return null;
}

export type PictureShaderProgram = {
  readonly passes: readonly PictureShaderPass[];
  /** Optional declarative temporal taps sampling upstream inputs at orthogonal frame or physical-time offsets. */
  readonly temporalInputs?: Readonly<Record<string, PictureShaderTemporalInput>>;
  /** Optional declarative on-demand AOV inputs (`motion`, `motion-pair`, `depth`). */
  readonly aovInputs?: Readonly<Record<string, PictureShaderAovInput>>;
  /** Optional GPU-native persistent feedback state buffers (turns node `sequential`, `checkpointable: true`). */
  readonly feedback?: PictureShaderFeedback;
  /** Optional NF-5 upstream sampling margin in local pixels (propagated to input acquisition & temporal neighbors). */
  readonly inputMargin?: PictureOutset;
  /** Optional declarative zero-strength bypass conditions (forward upstream input zero-copy without executing passes or AOVs). */
  readonly bypassWhen?: readonly PictureShaderBypassCondition[];
  /** Optional upstream input keys that passes may bind even when omitted from the enclosing node's `inputs` (bound to an empty transparent/zero surface at runtime). */
  readonly optionalInputs?: readonly string[];
  readonly uniforms?: Readonly<Record<string, PictureUniformValue>>;
  /** Declarative uniform bindings driven directly by `animatedParams` without custom JS evaluator strings. */
  readonly uniformBindings?: Readonly<Record<string, PictureUniformBinding>>;
  /** Built-in compiled parameter tracks accessible via `uniformBindings` and `context.param(name, frame)`. */
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
  /** Synchronous JS function body `(data, context) => (frame) => { uniforms?, spatial? }`. */
  readonly evaluate?: string;
  readonly data?: unknown;
  readonly spatial?: PictureSpatialEffect;
  /** Optional default surface precision for this shader's passes and output (`"rgba8"` or `"rgba16f"`). */
  readonly precision?: PictureSurfacePrecision;
  /**
   * Optional container-level NF-3 working color space requirement:
   * - `"inherit"` (default): execute directly in the enclosing composition color space.
   * - `"linear-srgb"`: Stage 2 guarantees scene-linear float16 inputs/outputs by inserting
   *   minimal boundary `color-space-convert` nodes when enclosed in `"srgb"` (and cancelling
   *   adjacent inverse conversions across consecutive linear shaders).
   */
  readonly workingColorSpace?: "inherit" | "linear-srgb";
  /**
   * Optional per-input semantic encoding keyed by input name (`"color"` default vs `"data"`).
   * Inputs marked `"data"` (e.g. depth maps, mattes, normal maps, masks) bypass automatic
   * color-space conversion (`srgb-to-linear`) so raw numeric channels are never gamma-warped.
   */
  readonly inputEncodings?: Readonly<Record<string, "color" | "data">>;
};

export type PictureBlurProgram = {
  readonly radius: number;
  readonly radiusParam?: string;
  readonly outset?: PictureOutset;
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type PictureBorderProgram = {
  readonly color: readonly [number, number, number];
  readonly colorParam?: string;
  readonly width: number;
  readonly widthParam?: string;
  readonly fitToInput?: boolean;
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type PictureShadowProgram = {
  readonly color: readonly [number, number, number];
  readonly colorParam?: string;
  readonly opacity: number;
  readonly opacityParam?: string;
  readonly opacityScale?: number;
  readonly offset: readonly [number, number];
  readonly offsetParam?: string;
  readonly offsetXParam?: string;
  readonly offsetYParam?: string;
  readonly blur: number;
  readonly blurParam?: string;
  readonly outset?: PictureOutset;
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type PictureMediaMatteProgram = {
  readonly mode?: "alpha" | "luma";
  readonly invert?: boolean;
  readonly feather?: number;
  readonly featherParam?: string;
  readonly opacity?: number;
  readonly opacityParam?: string;
  readonly opacityScale?: number;
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type PictureDissolveEasing = "linear" | "ease-in" | "ease-out" | "ease-in-out";

export type PictureDissolveProgram = {
  readonly easing?: PictureDissolveEasing;
  /** Exact transition duration used when computing normalized progress from `progressControl`. */
  readonly duration?: ExactTemporalValue;
  readonly progressControl?: string;
  /** Optional constant mix weight in [0, 1] (used instead of time-based progress when provided). */
  readonly progress?: number;
  /** Optional animated parameter name overriding `progress` from `animatedParams`. */
  readonly progressParam?: string;
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type PictureSpace3dSurface = {
  readonly id: string;
  readonly blendMode?: PictureBlendMode;
  readonly backfaceVisible?: boolean;
};

export type PictureSpace3dProgram = {
  readonly surfaces: readonly PictureSpace3dSurface[];
  readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
  readonly evaluate?: string;
  readonly data?: unknown;
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type PictureTemporalFilterSemantics = "shutter" | "echo";

/** Orthogonal signed temporal offset in discrete output frames or physical rational seconds. */
export type PictureTemporalOffset =
  | {
      readonly kind: "frame";
      readonly offset: ExactRationalWire;
    }
  | {
      readonly kind: "time";
      readonly offset: ExactTemporalValue;
    };

/** Orthogonal positive temporal span in output frames or physical rational seconds. */
export type PictureTemporalSpan =
  | {
      readonly kind: "frame";
      readonly frames: ExactRationalWire;
    }
  | {
      readonly kind: "time";
      readonly duration: ExactTemporalValue;
    };

export function assertPictureTemporalOffset(value: unknown, label = "Picture temporal offset"): asserts value is PictureTemporalOffset {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const offset = value as Record<string, unknown>;
  if (offset.kind === "frame") {
    assertExactRationalWire(offset.offset, `${label}.offset`);
    return;
  }
  if (offset.kind === "time") {
    assertExactTemporalValue(offset.offset as ExactTemporalValue, `${label}.offset`);
    return;
  }
  throw new Error(`${label}.kind must be 'frame' or 'time'.`);
}

export function assertPictureTemporalSpan(value: unknown, label = "Picture temporal span"): asserts value is PictureTemporalSpan {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const span = value as Record<string, unknown>;
  if (span.kind === "frame") {
    const framesRat = parseExactRationalWire(span.frames as ExactRationalWire, `${label}.frames`);
    if (framesRat.numerator <= 0n || framesRat.numerator > framesRat.denominator * 60n) {
      throw new Error(`${label}.frames must be in (0, 60] frames.`);
    }
    return;
  }
  if (span.kind === "time") {
    assertExactTemporalValue(span.duration as ExactTemporalValue, `${label}.duration`);
    const durRat = exactTemporalRational(span.duration as ExactTemporalValue);
    if (durRat.numerator <= 0n || durRat.numerator > durRat.denominator * 60n) {
      throw new Error(`${label}.duration must be in (0, 60] seconds.`);
    }
    return;
  }
  throw new Error(`${label}.kind must be 'frame' or 'time'.`);
}

/** Deterministic physical shutter sample counts keyed strictly by delivery/preview quality tier. */
export const PICTURE_MOTION_BLUR_SAMPLES = {
  draft: 5,
  standard: 11,
  high: 17,
} as const;

export function motionBlurSamplesForQuality(quality: "draft" | "standard" | "high" = "standard"): number {
  return PICTURE_MOTION_BLUR_SAMPLES[quality];
}

/** Signed midpoint in units of 1/(2 * count) of an exposure. Also embedded in the browser. */
export function shutterMidpoint(index: number, count: number, anchor: "centered" | "leading" | "trailing"): number {
  return 2 * index + 1 - (anchor === "leading" ? 0 : anchor === "trailing" ? 2 * count : count);
}

export type TemporalSupportSpec = {
  /** Backward stateless frame support radius per output frame (non-negative). */
  readonly back: number;
  /** Forward stateless frame support radius per output frame (non-negative). */
  readonly fwd: number;
  /** Sequential preroll history depth in frames (cold-start / random-access / cache boundary). */
  readonly prerollBack?: number;
  /** True when the forward bound is strictly exclusive (physical shutter midpoints stay `< fwd`). */
  readonly strictFwd?: boolean;
};

export const ZERO_TEMPORAL_SUPPORT: TemporalSupportSpec = Object.freeze({ back: 0, fwd: 0 });

/** Total backward frame reach including both per-frame stateless support and sequential preroll. */
export function totalTemporalBackFrames(spec: TemporalSupportSpec): number {
  return spec.back + (spec.prerollBack ?? 0);
}

/** Least upper bound (union) of two parallel temporal support demands. */
export function joinTemporalSupport(a: TemporalSupportSpec, b: TemporalSupportSpec): TemporalSupportSpec {
  const back = Math.max(a.back, b.back);
  const fwd = Math.max(a.fwd, b.fwd);
  const prerollBack = Math.max(a.prerollBack ?? 0, b.prerollBack ?? 0);
  const strictFwd = fwd > 0 && (
    a.fwd > b.fwd
      ? a.strictFwd === true
      : b.fwd > a.fwd
        ? b.strictFwd === true
        : a.strictFwd === true && b.strictFwd === true
  );
  return {
    back,
    fwd,
    ...(prerollBack > 0 ? { prerollBack } : {}),
    ...(strictFwd ? { strictFwd: true as const } : {}),
  };
}

/** Sequential composition (`outer` reading `inner`): adds stateless radii and preroll depths. */
export function composeTemporalSupport(outer: TemporalSupportSpec, inner: TemporalSupportSpec): TemporalSupportSpec {
  const back = outer.back + inner.back;
  const fwd = outer.fwd + inner.fwd;
  const prerollBack = (outer.prerollBack ?? 0) + (inner.prerollBack ?? 0);
  const strictFwd = fwd > 0 && (outer.strictFwd === true || inner.strictFwd === true);
  return {
    back,
    fwd,
    ...(prerollBack > 0 ? { prerollBack } : {}),
    ...(strictFwd ? { strictFwd: true as const } : {}),
  };
}

export type TemporalRadiusDescriptor = {
  readonly kind: "temporal";
  readonly semantics?: PictureTemporalFilterSemantics;
  readonly samples?: number;
  readonly shutterAngle?: number;
  readonly span?: PictureTemporalSpan;
  readonly anchor?: "centered" | "trailing" | "leading";
};

/**
 * Single source of truth for the frame-space temporal support `{ back, fwd, strictFwd }` of a temporal operator.
 * Shared across `compositor-graph.ts`, `compile-picture.ts`, `optimize-graph.ts`, `temporal-footprint.ts`, `segment-plan.ts`, and `programme.ts`.
 */
export function temporalOperatorFrameRadius(
  spec: TemporalRadiusDescriptor,
  frameRate: PictureFrameRate,
): TemporalSupportSpec {
  if (spec.samples !== undefined && spec.samples <= 1) {
    return ZERO_TEMPORAL_SUPPORT;
  }
  const fpsRat = rational(BigInt(frameRate.numerator), BigInt(frameRate.denominator));
  let rawShutter: number;
  if (spec.span !== undefined) {
    if (spec.span.kind === "time") {
      rawShutter = rationalToNumber(multiplyRational(exactTemporalRational(spec.span.duration), fpsRat));
    } else {
      rawShutter = rationalToNumber(parseExactRationalWire(spec.span.frames));
    }
  } else {
    rawShutter = spec.shutterAngle !== undefined ? spec.shutterAngle / 360 : 0;
  }
  const shutter = Number.isFinite(rawShutter) ? Math.max(0, rawShutter) : 0;
  if (shutter === 0) return ZERO_TEMPORAL_SUPPORT;
  const anchor = spec.anchor ?? "centered";
  const back = anchor === "trailing" ? shutter : anchor === "leading" ? 0 : shutter / 2;
  const fwd = anchor === "leading" ? shutter : anchor === "trailing" ? 0 : shutter / 2;
  return { back, fwd, ...(spec.semantics === "shutter" ? { strictFwd: true as const } : {}) };
}

/**
 * Single source of truth for the integer preroll frame budget of a sequential `canvas-leaf`.
 * Shared across `compile-picture.ts`, `temporal-footprint.ts`, `segment-plan.ts`, and `leaves.ts`.
 */
export function canvasSequentialPrerollFrames(
  temporal: PictureTemporalSemantics | undefined,
  frameRate: PictureFrameRate,
): number {
  if (temporal?.mode !== "sequential") return 0;
  const prerollRat = exactTemporalRational(temporal.preroll);
  if (prerollRat.numerator <= 0n) return 0;
  const frames = ceilRational(multiplyRational(
    prerollRat,
    rational(BigInt(frameRate.numerator), BigInt(frameRate.denominator)),
  ));
  return frames >= 600n ? 600 : Math.max(0, Number(frames));
}

/**
 * Single source of truth for the frame-space temporal support `{ back, fwd }` required by
 * declarative `temporalInputs` on a `shader` node.
 */
export function shaderTemporalFrameRadius(
  temporalInputs: Readonly<Record<string, PictureShaderTemporalInput>> | undefined,
  frameRate: PictureFrameRate,
): TemporalSupportSpec {
  if (temporalInputs === undefined) return ZERO_TEMPORAL_SUPPORT;
  const fpsRat = rational(BigInt(frameRate.numerator), BigInt(frameRate.denominator));
  let back = 0;
  let fwd = 0;
  for (const tap of Object.values(temporalInputs)) {
    const rawOffset = tap.offset.kind === "time"
      ? rationalToNumber(multiplyRational(exactTemporalRational(tap.offset.offset), fpsRat))
      : rationalToNumber(parseExactRationalWire(tap.offset.offset));
    if (!Number.isFinite(rawOffset)) continue;
    if (rawOffset < 0) back = Math.max(back, -rawOffset);
    else if (rawOffset > 0) fwd = Math.max(fwd, rawOffset);
  }
  return { back, fwd };
}

/** Default deterministic preroll window (in seconds) when `PictureShaderFeedback.preroll` is omitted. */
export const PICTURE_SHADER_FEEDBACK_DEFAULT_PREROLL_SEC = 2;

/**
 * Single source of truth for the integer preroll frame budget of a `shader` node's `feedback` state.
 * Shared across `compile-picture.ts`, `temporal-footprint.ts`, `segment-plan.ts`, and `render-frame.ts`.
 */
export function shaderFeedbackPrerollFrames(
  feedback: PictureShaderFeedback | undefined,
  frameRate: PictureFrameRate,
): number {
  if (feedback === undefined) return 0;
  const prerollRat = feedback.preroll !== undefined
    ? exactTemporalRational(feedback.preroll)
    : rational(BigInt(PICTURE_SHADER_FEEDBACK_DEFAULT_PREROLL_SEC));
  if (prerollRat.numerator <= 0n) return 0;
  const framesRat = multiplyRational(
    prerollRat,
    rational(BigInt(frameRate.numerator), BigInt(frameRate.denominator)),
  );
  const frames = ceilRational(framesRat);
  return frames >= 600n ? 600 : Math.max(0, Number(frames));
}

/**
 * Single source of truth for the frame-space temporal support `{ back, fwd }` required by
 * declarative `aovInputs` (`kind: "motion"`).
 */
export function shaderAovFrameRadius(
  aovInputs: Readonly<Record<string, PictureShaderAovInput>> | undefined,
): TemporalSupportSpec {
  if (aovInputs === undefined) return ZERO_TEMPORAL_SUPPORT;
  let back = 0;
  let fwd = 0;
  for (const aov of Object.values(aovInputs)) {
    if (aov.kind !== "motion") continue;
    const dir = aov.direction ?? DEFAULT_MOTION_AOV_DIRECTION;
    if (dir === "backward" || dir === "centered") back = Math.max(back, 1);
    if (dir === "forward" || dir === "centered") fwd = Math.max(fwd, 1);
  }
  return { back, fwd };
}

export type ShaderNodeTemporalSupport = {
  /** Aggregate support of the shader itself (combining `feedback`, `temporalInputs`, and `aovInputs`). */
  readonly self: TemporalSupportSpec;
  /** Aggregate per-frame stateless support (combining `temporalInputs` and `aovInputs`, excluding sequential preroll). */
  readonly stateless: TemporalSupportSpec;
  /** Exact composed support required on a specific named input (including feedback preroll). */
  forInput(inputName: string): TemporalSupportSpec;
  /** Exact per-frame stateless support required on a specific named input (excluding feedback preroll). */
  statelessForInput(inputName: string): TemporalSupportSpec;
};

/**
 * Unified temporal support algebra for any `shader` node (`feedback`, `temporalInputs`, `aovInputs`).
 * Single authority shared across compiler, DAG budget analysis, segment caching, and runtime staging.
 */
export function shaderNodeTemporalSupport(
  shader: {
    readonly temporalInputs?: Readonly<Record<string, PictureShaderTemporalInput>> | undefined;
    readonly aovInputs?: Readonly<Record<string, PictureShaderAovInput>> | undefined;
    readonly feedback?: PictureShaderFeedback | undefined;
  },
  frameRate: PictureFrameRate,
): ShaderNodeTemporalSupport {
  const feedbackPreroll = shaderFeedbackPrerollFrames(shader.feedback, frameRate);
  const feedbackSpec: TemporalSupportSpec = feedbackPreroll > 0
    ? { back: 0, fwd: 0, prerollBack: feedbackPreroll }
    : ZERO_TEMPORAL_SUPPORT;
  const perInputStateless = new Map<string, TemporalSupportSpec>();
  const addInputSpec = (name: string, spec: TemporalSupportSpec): void => {
    const prev = perInputStateless.get(name);
    perInputStateless.set(name, prev === undefined ? spec : joinTemporalSupport(prev, spec));
  };
  let stateless = ZERO_TEMPORAL_SUPPORT;
  if (shader.temporalInputs !== undefined) {
    for (const tap of Object.values(shader.temporalInputs)) {
      const tapSpec = shaderTemporalFrameRadius({ _: tap }, frameRate);
      stateless = joinTemporalSupport(stateless, tapSpec);
      addInputSpec(tap.input, tapSpec);
    }
  }
  if (shader.aovInputs !== undefined) {
    for (const aov of Object.values(shader.aovInputs)) {
      if (aov.kind !== "motion") continue;
      const aovSpec = shaderAovFrameRadius({ _: aov });
      stateless = joinTemporalSupport(stateless, aovSpec);
      addInputSpec(aov.input, aovSpec);
    }
  }
  const self = composeTemporalSupport(feedbackSpec, stateless);
  return {
    self,
    stateless,
    forInput(inputName: string): TemporalSupportSpec {
      const inner = perInputStateless.get(inputName);
      return inner === undefined ? feedbackSpec : composeTemporalSupport(feedbackSpec, inner);
    },
    statelessForInput(inputName: string): TemporalSupportSpec {
      return perInputStateless.get(inputName) ?? ZERO_TEMPORAL_SUPPORT;
    },
  };
}

export type PictureTemporalProgram = {
  /** Number of temporal samples to accumulate per output frame (2..32). */
  readonly samples: number;
  /** Orthogonal temporal span in output frames (`kind: "frame"`) or physical rational seconds (`kind: "time"`). */
  readonly span: PictureTemporalSpan;
  /** Semantic execution mode: "shutter" (physical rotary shutter in (0, 1] frames) or "echo" (creative multi-frame trails). */
  readonly semantics?: PictureTemporalFilterSemantics;
  /** How the temporal window is anchored around the current frame: "centered" (default), "trailing", or "leading". */
  readonly anchor?: "centered" | "trailing" | "leading";
  /** Optional explicit positive weights (length === samples); normalized automatically. */
  readonly weights?: readonly number[];
  /** Optional exponential decay factor in (0, 1] for trailing echo/ghosting (1 = uniform). */
  readonly decay?: number;
  /** Combination mode: "average" (default, motion blur / temporal denoise) or "max" (light trails). */
  readonly mode?: "average" | "max";
};

type PictureCompositorNodeBase = {
  readonly reference: PictureRect;
  readonly contract: PictureNodeContract;
};

export type PictureCompositorNode = PictureCompositorNodeBase & (
  | {
      readonly kind: "box";
      readonly children: readonly string[];
      readonly clip?: boolean;
      readonly offset?: readonly [number, number];
      readonly scale?: number;
      readonly matrix?: readonly number[];
      readonly blendMode?: PictureBlendMode;
      readonly opacity?: number;
      /** True when this box defines an isolated compositing group (e.g. nested composition or component scene). */
      readonly isolate?: boolean;
    }
  | { readonly kind: "crop"; readonly input: string; readonly rect: PictureRect }
  | { readonly kind: "remap"; readonly input: string; readonly matrix: readonly number[] }
  | { readonly kind: "image"; readonly url: string; readonly picture?: import("@hypit/media").PictureInterpretation }
  | { readonly kind: "video"; readonly sourceId: string }
  | {
      readonly kind: "canvas-leaf";
      readonly inputs?: Readonly<Record<string, string>>;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
      readonly outset?: PictureOutset;
      readonly temporal?: PictureTemporalSemantics;
    }
  | {
      readonly kind: "rgb-transfer";
      readonly input: string;
      readonly transfer: number;
      readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
      readonly evaluate?: number;
      readonly animatedStages?: PictureRgbTransferAnimatedStages;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
      /** Optional Stage-2 fused input color space (when fused with an inner `color-space-convert`). */
      readonly inputSpace?: "srgb" | "linear-srgb";
      /** Optional Stage-2 fused output color space (when fused with an outer `color-space-convert`). */
      readonly outputSpace?: "srgb" | "linear-srgb";
    }
  | {
      readonly kind: "alpha-mix";
      /** Optional background/unmasked picture; when omitted, mixes against transparent. */
      readonly content?: string;
      readonly effect: string;
      readonly matte: string;
      readonly mode?: "alpha" | "luma";
      readonly invert?: boolean;
      readonly feather?: number;
      readonly featherParam?: string;
      readonly opacity?: number;
      readonly opacityParam?: string;
      readonly opacityScale?: number;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "blur";
      readonly input: string;
      readonly radius: number;
      readonly radiusParam?: string;
      readonly outset?: PictureOutset;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "border";
      readonly input: string;
      readonly color: readonly [number, number, number];
      readonly colorParam?: string;
      readonly width: number;
      readonly widthParam?: string;
      readonly fitToInput?: boolean;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "shadow";
      readonly input: string;
      readonly color: readonly [number, number, number];
      readonly colorParam?: string;
      readonly opacity: number;
      readonly opacityParam?: string;
      readonly opacityScale?: number;
      readonly offset: readonly [number, number];
      readonly offsetParam?: string;
      readonly offsetXParam?: string;
      readonly offsetYParam?: string;
      readonly blur: number;
      readonly blurParam?: string;
      readonly outset?: PictureOutset;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "dissolve";
      readonly outgoing: string;
      readonly incoming: string;
      readonly easing?: PictureDissolveEasing;
      readonly duration?: ExactTemporalValue;
      readonly progressControl?: string;
      readonly progress?: number;
      readonly progressParam?: string;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "path-mask";
      readonly shapes: readonly PicturePathMaskShape[];
      readonly expansion?: number;
      readonly expansionParam?: string;
      readonly feather?: number;
      readonly featherParam?: string;
      readonly opacity?: number;
      readonly opacityParam?: string;
      readonly opacityScale?: number;
      readonly outset?: PictureOutset;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "spatial";
      readonly input: string;
      readonly state?: PictureSpatialEvaluation;
      readonly clipRadiusParam?: string;
      readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "shader";
      readonly inputs: Readonly<Record<string, string>>;
      readonly temporalInputs?: Readonly<Record<string, PictureShaderTemporalInput>>;
      readonly aovInputs?: Readonly<Record<string, PictureShaderAovInput>>;
      readonly feedback?: PictureShaderFeedback;
      readonly inputMargin?: PictureOutset;
      readonly bypassWhen?: readonly PictureShaderBypassCondition[];
      readonly optionalInputs?: readonly string[];
      readonly passes: readonly PictureCompositorShaderPass[];
      readonly uniforms?: Readonly<Record<string, PictureUniformValue>>;
      readonly uniformBindings?: Readonly<Record<string, PictureUniformBinding>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly sourceTime?: number;
      readonly resources?: Readonly<Record<string, string>>;
      readonly spatial?: PictureSpatialEffect;
      readonly precision?: PictureSurfacePrecision;
      readonly workingColorSpace?: "inherit" | "linear-srgb";
      readonly inputEncodings?: Readonly<Record<string, "color" | "data">>;
    }
  | {
      readonly kind: "space-3d";
      readonly inputs: Readonly<Record<string, string>>;
      readonly surfaces: readonly PictureSpace3dSurface[];
      readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "color-space-convert";
      readonly input: string;
      readonly direction: "srgb-to-linear" | "linear-to-srgb";
    }
  | {
      readonly kind: "temporal";
      readonly input: string;
      readonly samples: number;
      readonly span: PictureTemporalSpan;
      readonly semantics?: PictureTemporalFilterSemantics;
      readonly anchor?: "centered" | "trailing" | "leading";
      readonly weights?: readonly number[];
      readonly decay?: number;
      readonly mode?: "average" | "max";
    }
);

export type PictureVideoTemporalBudget = {
  /** Worst-case programme-frame spread across nested temporal operators & frame-blend reconstruction. */
  readonly maxSampleSpanFrames: number;
  /** Recommended source PTS retention window in microseconds for zero-reset WebCodecs decoding. */
  readonly maxRetainBehindUs: number;
};

export type PictureCompositorDocument = {
  readonly root: string;
  readonly nodes: Readonly<Record<string, PictureCompositorNode>>;
  readonly shaders: readonly string[];
  /** Pre-computed WGSL uniform layouts aligned 1:1 with `shaders` (null when a pass declares no `struct Params`). */
  readonly shaderLayouts?: readonly (WgslParamsLayout | null)[];
  readonly evaluators: readonly string[];
  /** Highest temporal execution dependency across the compiled compositor DAG. */
  readonly temporal: PictureNodeTemporalMode;
  /** Optional explicit delivery/preview quality tier driving shader Builtins `u_quality` (`draft`=0, `standard`=1, `high`=2). */
  readonly quality?: "draft" | "standard" | "high";
  /** Optional explicit working color space & surface precision (defaults to sRGB uint8). */
  readonly workingSpace?: PictureWorkingSpace;
  /** True when any reachable node requires reading the destination backdrop (non-normal blendMode). */
  readonly usesBackdropBlend?: boolean;
  /** True when the compositor DAG can render directly to the swapchain canvas without an offscreen root surface blit. */
  readonly canRenderDirectToScreen?: boolean;
  /** Pre-computed working color space per reachable node (eliminates runtime graph walks). */
  readonly nodeColorSpaces?: Readonly<Record<string, "srgb" | "linear-srgb">>;
  /** Pre-computed offscreen surface precision per reachable node (`"rgba8"` or `"rgba16f"`). */
  readonly nodeSurfaceFormats?: Readonly<Record<string, PictureSurfacePrecision>>;
  /** Sorted list of reachable node IDs with static fan-out > 1 (shared across multiple DAG consumers). */
  readonly sharedNodes?: readonly string[];
  /** Sparse per-video-source temporal support budgets driving Stage 3/4 WebCodecs ring sizing (omitted when empty). */
  readonly videoTemporalBudgets?: Readonly<Record<string, PictureVideoTemporalBudget>>;
};

export function assertPictureOutset(outset: PictureOutset, label = "Picture outset"): void {
  if (outset === null || typeof outset !== "object" || Array.isArray(outset)
    || ![outset.top, outset.right, outset.bottom, outset.left].every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) {
    throw new Error(`${label} requires four finite nonnegative lengths.`);
  }
}

export function assertPictureUniformValue(value: PictureUniformValue, name: string): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Picture uniform ${name} must be finite.`);
    return;
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > 16
    || !value.every(item => typeof item === "number" && Number.isFinite(item))) {
    throw new Error(`Picture uniform ${name} must be a finite number or numeric vector (length 1..16).`);
  }
}

export function assertPictureSpatialEvaluation(value: PictureSpatialEvaluation): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Picture spatial evaluation must be an object.");
  }
  const { opacity, clipInset, ...spatial } = value;
  assertPictureSpatialState(spatial);
  if (opacity !== undefined && (typeof opacity !== "number" || !Number.isFinite(opacity) || opacity < 0 || opacity > 1)) {
    throw new Error("Picture spatial opacity must be between 0 and 1.");
  }
  if (clipInset !== undefined && (!Array.isArray(clipInset) || clipInset.length !== 4
    || !clipInset.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1))) {
    throw new Error("Picture spatial clipInset requires four fractions in [0, 1].");
  }
}

export function assertPicturePath(value: unknown, label = "Picture path"): asserts value is PicturePath {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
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
    if (pt === null || typeof pt !== "object" || Array.isArray(pt)) {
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

export function assertPicturePathMaskProgram(value: PicturePathMaskProgram, label = "Picture path-mask"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  if (!Array.isArray(value.shapes)) {
    throw new Error(`${label}.shapes must be an array.`);
  }
  assertPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
  const validModes = new Set(["add", "subtract", "intersect"]);
  for (let i = 0; i < value.shapes.length; i += 1) {
    const shape = value.shapes[i];
    if (shape === null || typeof shape !== "object" || Array.isArray(shape)) {
      throw new Error(`${label}.shapes[${i}] must be an object.`);
    }
    assertPicturePath(shape.path, `${label}.shapes[${i}].path`);
    if (shape.mode !== undefined && !validModes.has(shape.mode)) {
      throw new Error(`${label}.shapes[${i}].mode is invalid.`);
    }
    if (shape.pathParam !== undefined) {
      const track = value.animatedParams?.[shape.pathParam];
      if (track === undefined || track.type !== "path") {
        throw new Error(`${label}.shapes[${i}].pathParam references undeclared or non-path param ${shape.pathParam}.`);
      }
    }
    if (shape.opacity !== undefined && (typeof shape.opacity !== "number" || !Number.isFinite(shape.opacity) || shape.opacity < 0 || shape.opacity > 1)) {
      throw new Error(`${label}.shapes[${i}].opacity must lie in [0, 1].`);
    }
    if (shape.opacityParam !== undefined && value.animatedParams?.[shape.opacityParam] === undefined) {
      throw new Error(`${label}.shapes[${i}].opacityParam references undeclared param ${shape.opacityParam}.`);
    }
    if (shape.opacityScale !== undefined && (typeof shape.opacityScale !== "number" || !Number.isFinite(shape.opacityScale))) {
      throw new Error(`${label}.shapes[${i}].opacityScale must be finite.`);
    }
    if (shape.invert !== undefined && typeof shape.invert !== "boolean") {
      throw new Error(`${label}.shapes[${i}].invert must be boolean.`);
    }
  }
  if (value.expansion !== undefined && (typeof value.expansion !== "number" || !Number.isFinite(value.expansion))) {
    throw new Error(`${label}.expansion must be finite.`);
  }
  if (value.expansionParam !== undefined && value.animatedParams?.[value.expansionParam] === undefined) {
    throw new Error(`${label}.expansionParam references undeclared param ${value.expansionParam}.`);
  }
  if (value.feather !== undefined && (typeof value.feather !== "number" || !Number.isFinite(value.feather) || value.feather < 0)) {
    throw new Error(`${label}.feather must be finite and non-negative.`);
  }
  if (value.featherParam !== undefined && value.animatedParams?.[value.featherParam] === undefined) {
    throw new Error(`${label}.featherParam references undeclared param ${value.featherParam}.`);
  }
  if (value.opacity !== undefined && (typeof value.opacity !== "number" || !Number.isFinite(value.opacity) || value.opacity < 0 || value.opacity > 1)) {
    throw new Error(`${label}.opacity must lie in [0, 1].`);
  }
  if (value.opacityParam !== undefined && value.animatedParams?.[value.opacityParam] === undefined) {
    throw new Error(`${label}.opacityParam references undeclared param ${value.opacityParam}.`);
  }
  if (value.opacityScale !== undefined && (typeof value.opacityScale !== "number" || !Number.isFinite(value.opacityScale))) {
    throw new Error(`${label}.opacityScale must be finite.`);
  }
  if (value.invert !== undefined && typeof value.invert !== "boolean") {
    throw new Error(`${label}.invert must be boolean.`);
  }
  if (value.outset !== undefined) assertPictureOutset(value.outset, `${label} outset`);
}

export function assertPictureAnimatedParams(
  params: Readonly<Record<string, PictureAnimatedTrack>> | undefined,
  label = "Picture animatedParams",
): void {
  if (params === undefined) return;
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new Error(`${label} must be an object.`);
  }
  const validTypes = new Set(["number", "vec2", "vec3", "color", "boolean", "string", "path"]);
  const validLoops = new Set(["cycle", "pingpong", "offset", "continue"]);
  const validEasings = new Set(["linear", "hold", "ease", "ease-in", "ease-out", "ease-in-out"]);
  for (const [name, track] of Object.entries(params)) {
    if (name.length === 0 || track === null || typeof track !== "object" || Array.isArray(track)) {
      throw new Error(`${label}.${name} is invalid.`);
    }
    if (!validTypes.has(track.type)) throw new Error(`${label}.${name}.type is invalid.`);
    if (track.loop !== undefined && !validLoops.has(track.loop)) throw new Error(`${label}.${name}.loop is invalid.`);
    if (track.control !== undefined && (typeof track.control !== "string" || track.control.length === 0)) {
      throw new Error(`${label}.${name}.control must be a non-empty string.`);
    }
    if (track.sourceType !== undefined && track.sourceType !== "vec2" && track.sourceType !== "vec3") {
      throw new Error(`${label}.${name}.sourceType must be vec2 or vec3.`);
    }
    if (track.component !== undefined && track.component !== 0 && track.component !== 1 && track.component !== 2) {
      throw new Error(`${label}.${name}.component must be 0, 1, or 2.`);
    }
    const checkScaleOrOffset = (field: "scale" | "offset", val: unknown): void => {
      if (val === undefined) return;
      if (typeof val === "number") {
        if (!Number.isFinite(val)) throw new Error(`${label}.${name}.${field} must be finite.`);
        return;
      }
      if (!Array.isArray(val) || (val.length !== 2 && val.length !== 3) || !val.every((n: unknown) => typeof n === "number" && Number.isFinite(n))) {
        throw new Error(`${label}.${name}.${field} must be a finite number or vec2/vec3.`);
      }
    };
    checkScaleOrOffset("scale", track.scale);
    checkScaleOrOffset("offset", track.offset);
    if (track.min !== undefined && (typeof track.min !== "number" || !Number.isFinite(track.min))) {
      throw new Error(`${label}.${name}.min must be finite.`);
    }
    if (track.max !== undefined && (typeof track.max !== "number" || !Number.isFinite(track.max))) {
      throw new Error(`${label}.${name}.max must be finite.`);
    }
    if (track.min !== undefined && track.max !== undefined && track.min > track.max) {
      throw new Error(`${label}.${name}.min cannot exceed max.`);
    }
    if (track.project3d !== undefined) {
      const p = track.project3d;
      if (p === null || typeof p !== "object" || Array.isArray(p)
        || !Array.isArray(p.point) || p.point.length !== 3 || !p.point.every((n: unknown) => typeof n === "number" && Number.isFinite(n))
        || !Array.isArray(p.cameraShots)) {
        throw new Error(`${label}.${name}.project3d is invalid.`);
      }
      assertExactRationalWire(p.compDuration, `${label}.${name}.project3d.compDuration`);
      if (track.type !== "vec2" && track.type !== "number") {
        throw new Error(`${label}.${name}.project3d requires type vec2 or number.`);
      }
      assertPictureAnimatedParams(p.animatedParams, `${label}.${name}.project3d.animatedParams`);
      continue;
    }
    const kfType = track.sourceType ?? track.type;
    if (!Array.isArray(track.keyframes) || track.keyframes.length === 0) {
      throw new Error(`${label}.${name}.keyframes must be non-empty.`);
    }
    for (const kf of track.keyframes) {
      if (kf === null || typeof kf !== "object") {
        throw new Error(`${label}.${name} keyframe must be an object.`);
      }
      assertExactRationalWire(kf.t, `${label}.${name} keyframe time`);
      if (kfType === "number") {
        if (typeof kf.v !== "number" || !Number.isFinite(kf.v)) throw new Error(`${label}.${name} keyframe value must be finite.`);
      } else if (kfType === "vec2" || kfType === "vec3") {
        const len = kfType === "vec2" ? 2 : 3;
        if (!Array.isArray(kf.v) || kf.v.length !== len || !kf.v.every((n: unknown) => typeof n === "number" && Number.isFinite(n))) {
          throw new Error(`${label}.${name} keyframe value must be a finite ${kfType}.`);
        }
      } else if (kfType === "color") {
        if (typeof kf.v !== "string" || !/^#(?:[\da-f]{6}|[\da-f]{8})$/iu.test(kf.v)) {
          throw new Error(`${label}.${name} keyframe value must be a hex color.`);
        }
      } else if (kfType === "boolean") {
        if (typeof kf.v !== "boolean") throw new Error(`${label}.${name} keyframe value must be boolean.`);
      } else if (kfType === "path") {
        assertPicturePath(kf.v, `${label}.${name} keyframe value`);
      } else if (typeof kf.v !== "string") {
        throw new Error(`${label}.${name} keyframe value must be string.`);
      }
      if (kf.e !== undefined) {
        if (typeof kf.e === "string") {
          if (!validEasings.has(kf.e)) throw new Error(`${label}.${name} keyframe easing is invalid.`);
        } else if (kf.e === null || typeof kf.e !== "object" || !Array.isArray(kf.e.cubicBezier)
          || kf.e.cubicBezier.length !== 4 || !kf.e.cubicBezier.every((n: unknown) => typeof n === "number" && Number.isFinite(n))) {
          throw new Error(`${label}.${name} keyframe cubicBezier easing is invalid.`);
        }
      }
      const isSpatial = kfType === "vec2" || kfType === "vec3";
      if (kf.rv !== undefined && (!isSpatial || kf.rv !== true)) {
        throw new Error(`${label}.${name} keyframe roving flag is only supported on vec2/vec3 tracks.`);
      }
      for (const tangentKey of ["it", "ot"] as const) {
        const tan = kf[tangentKey];
        if (tan === undefined) continue;
        if (!isSpatial) throw new Error(`${label}.${name} keyframe spatial tangent is only supported on vec2/vec3 tracks.`);
        const expectedLen = kfType === "vec2" ? 2 : 3;
        if (!Array.isArray(tan) || tan.length !== expectedLen || !tan.every((n: unknown) => typeof n === "number" && Number.isFinite(n))) {
          throw new Error(`${label}.${name} keyframe ${tangentKey} must be a finite ${kfType}.`);
        }
      }
    }
  }
}

export function assertPictureUniformBindings(
  bindings: Readonly<Record<string, PictureUniformBinding>> | undefined,
  animatedParams: Readonly<Record<string, PictureAnimatedTrack>> | undefined,
  label = "Picture shader uniformBindings",
): void {
  if (bindings === undefined) return;
  if (bindings === null || typeof bindings !== "object" || Array.isArray(bindings)) {
    throw new Error(`${label} must be an object.`);
  }
  const assertFiniteOptional = (val: unknown, field: string): void => {
    if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val))) {
      throw new Error(`${field} must be finite.`);
    }
  };
  const assertParamRef = (paramName: unknown, field: string): void => {
    if (typeof paramName !== "string" || paramName.length === 0) {
      throw new Error(`${field} requires a param name.`);
    }
    if (animatedParams?.[paramName] === undefined) {
      throw new Error(`${field} references undeclared animated param ${paramName}.`);
    }
  };
  const validColorFormats = new Set(["rgb", "rgba", "linear-rgb", "linear-rgba"]);
  const validEasings = new Set(["linear", "ease-in", "ease-out", "ease-in-out"]);
  for (const [uniformName, entry] of Object.entries(bindings)) {
    if (uniformName.length === 0) throw new Error(`${label} uniform name cannot be empty.`);
    if (typeof entry === "string") {
      assertParamRef(entry, `${label}.${uniformName}`);
      continue;
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${label}.${uniformName} is invalid.`);
    }
    if ("kind" in entry) {
      if (entry.kind === "vec") {
        if (!Array.isArray(entry.components) || entry.components.length < 1 || entry.components.length > 16) {
          throw new Error(`${label}.${uniformName}.components must have length 1..16.`);
        }
        for (let i = 0; i < entry.components.length; i += 1) {
          const comp = entry.components[i]!;
          const cLabel = `${label}.${uniformName}.components[${i}]`;
          if (typeof comp === "number") {
            if (!Number.isFinite(comp)) throw new Error(`${cLabel} must be finite.`);
            continue;
          }
          if (comp === null || typeof comp !== "object" || Array.isArray(comp)) {
            throw new Error(`${cLabel} is invalid.`);
          }
          assertParamRef(comp.param, cLabel);
          assertFiniteOptional(comp.fallback, `${cLabel}.fallback`);
          assertFiniteOptional(comp.scale, `${cLabel}.scale`);
          assertFiniteOptional(comp.offset, `${cLabel}.offset`);
          assertFiniteOptional(comp.min, `${cLabel}.min`);
          assertFiniteOptional(comp.max, `${cLabel}.max`);
          if (comp.min !== undefined && comp.max !== undefined && comp.min > comp.max) {
            throw new Error(`${cLabel}.min cannot exceed max.`);
          }
        }
        continue;
      }
      if (entry.kind === "polar") {
        if (entry.angleParam === undefined && entry.radiusParam === undefined) {
          throw new Error(`${label}.${uniformName} polar binding requires angleParam or radiusParam.`);
        }
        if (entry.angleParam !== undefined) assertParamRef(entry.angleParam, `${label}.${uniformName}.angleParam`);
        if (entry.radiusParam !== undefined) assertParamRef(entry.radiusParam, `${label}.${uniformName}.radiusParam`);
        assertFiniteOptional(entry.angleFallback, `${label}.${uniformName}.angleFallback`);
        assertFiniteOptional(entry.radiusFallback, `${label}.${uniformName}.radiusFallback`);
        assertFiniteOptional(entry.radiusScale, `${label}.${uniformName}.radiusScale`);
        assertFiniteOptional(entry.minRadius, `${label}.${uniformName}.minRadius`);
        assertFiniteOptional(entry.maxRadius, `${label}.${uniformName}.maxRadius`);
        if (entry.minRadius !== undefined && entry.maxRadius !== undefined && entry.minRadius > entry.maxRadius) {
          throw new Error(`${label}.${uniformName}.minRadius cannot exceed maxRadius.`);
        }
        if (entry.angleUnit !== undefined && entry.angleUnit !== "deg" && entry.angleUnit !== "rad") {
          throw new Error(`${label}.${uniformName}.angleUnit must be 'deg' or 'rad'.`);
        }
        continue;
      }
      if (entry.kind === "control-progress") {
        if (typeof entry.control !== "string" || entry.control.length === 0) {
          throw new Error(`${label}.${uniformName}.control must be a non-empty string.`);
        }
        assertExactTemporalValue(entry.duration, `${label}.${uniformName}.duration`);
        if (exactTemporalRational(entry.duration).numerator <= 0n) {
          throw new Error(`${label}.${uniformName}.duration must be positive.`);
        }
        if (entry.easing !== undefined && !validEasings.has(entry.easing)) {
          throw new Error(`${label}.${uniformName}.easing is invalid.`);
        }
        continue;
      }
      throw new Error(`${label}.${uniformName}.kind is invalid.`);
    }
    assertParamRef(entry.param, `${label}.${uniformName}`);
    assertFiniteOptional(entry.fallback, `${label}.${uniformName}.fallback`);
    assertFiniteOptional(entry.scale, `${label}.${uniformName}.scale`);
    assertFiniteOptional(entry.offset, `${label}.${uniformName}.offset`);
    assertFiniteOptional(entry.min, `${label}.${uniformName}.min`);
    assertFiniteOptional(entry.max, `${label}.${uniformName}.max`);
    if (entry.min !== undefined && entry.max !== undefined && entry.min > entry.max) {
      throw new Error(`${label}.${uniformName}.min cannot exceed max.`);
    }
    if (entry.colorFormat !== undefined && !validColorFormats.has(entry.colorFormat)) {
      throw new Error(`${label}.${uniformName}.colorFormat must be rgb, rgba, linear-rgb, or linear-rgba.`);
    }
  }
}

export function assertPictureSpatialProgram(value: PictureSpatialProgram): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Picture spatial program must be an object.");
  }
  if (value.state !== undefined) assertPictureSpatialEvaluation(value.state);
  if (value.builtinEvaluator !== undefined) assertPictureBuiltinEvaluatorId(value.builtinEvaluator, "Picture spatial builtinEvaluator");
  if (value.evaluate !== undefined && (typeof value.evaluate !== "string" || value.evaluate.trim().length === 0)) {
    throw new Error("Picture spatial evaluator must be a non-empty string.");
  }
  assertPictureAnimatedParams(value.animatedParams, "Picture spatial animatedParams");
  if (value.clipRadiusParam !== undefined) {
    if (typeof value.clipRadiusParam !== "string" || value.clipRadiusParam.length === 0) {
      throw new Error("Picture spatial clipRadiusParam must be a non-empty string.");
    }
    if (value.animatedParams?.[value.clipRadiusParam] === undefined) {
      throw new Error(`Picture spatial clipRadiusParam references undeclared animated param ${value.clipRadiusParam}.`);
    }
  }
  if (value.state === undefined && value.evaluate === undefined && value.builtinEvaluator === undefined && value.clipRadiusParam === undefined) {
    throw new Error("Picture spatial program requires state, clipRadiusParam, builtinEvaluator, or evaluate.");
  }
}

function assertPictureSamplerSpec(value: unknown, label: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const spec = value as Record<string, unknown>;
  for (const key of ["addressMode", "addressModeU", "addressModeV"] as const) {
    if (spec[key] !== undefined
      && (typeof spec[key] !== "string" || !(PICTURE_SAMPLER_ADDRESS_MODES as readonly string[]).includes(spec[key] as string))) {
      throw new Error(`${label}.${key} must be one of ${PICTURE_SAMPLER_ADDRESS_MODES.join(", ")}.`);
    }
  }
  if (spec.filter !== undefined
    && (typeof spec.filter !== "string" || !(PICTURE_SAMPLER_FILTER_MODES as readonly string[]).includes(spec.filter))) {
    throw new Error(`${label}.filter must be one of ${PICTURE_SAMPLER_FILTER_MODES.join(", ")}.`);
  }
}

export type ValidatedPictureShaderPass = {
  readonly layout: WgslParamsLayout | null;
  readonly usesTimeUniforms: boolean;
};

export type ValidatedPictureShaderProgram = {
  readonly usesTimeUniforms: boolean;
  readonly passes: readonly ValidatedPictureShaderPass[];
};

export function validatePictureShaderProgram(
  value: PictureShaderProgram,
  availableInputs?: Iterable<string>,
): ValidatedPictureShaderProgram {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || !Array.isArray(value.passes) || value.passes.length === 0) {
    throw new Error("Picture shader program requires at least one pass.");
  }
  if (value.passes.length > PICTURE_SHADER_MAX_PASSES) {
    throw new Error(`Picture shader program cannot declare more than ${PICTURE_SHADER_MAX_PASSES} passes.`);
  }
  if (value.inputMargin !== undefined) {
    assertPictureOutset(value.inputMargin, "Picture shader inputMargin");
  }
  const baseAvailable = availableInputs !== undefined ? new Set(availableInputs) : undefined;
  const available = baseAvailable !== undefined ? new Set(baseAvailable) : undefined;
  const temporalNames = new Set<string>();
  if (value.temporalInputs !== undefined) {
    if (value.temporalInputs === null || typeof value.temporalInputs !== "object" || Array.isArray(value.temporalInputs)) {
      throw new Error("Picture shader temporalInputs must be an object.");
    }
    const entries = Object.entries(value.temporalInputs);
    if (entries.length > 16) {
      throw new Error("Picture shader temporalInputs cannot declare more than 16 temporal taps.");
    }
    for (const [tapName, tap] of entries) {
      if (tapName.length === 0) {
        throw new Error("Picture shader temporalInputs key cannot be empty.");
      }
      if (baseAvailable !== undefined && baseAvailable.has(tapName)) {
        throw new Error(`Picture shader temporal input "${tapName}" collides with an existing input name.`);
      }
      if (tap === null || typeof tap !== "object" || Array.isArray(tap)
        || typeof tap.input !== "string" || tap.input.length === 0) {
        throw new Error(`Picture shader temporal input "${tapName}" requires a non-empty input name.`);
      }
      if (baseAvailable !== undefined && !baseAvailable.has(tap.input)) {
        throw new Error(`Picture shader temporal input "${tapName}" references unknown input "${tap.input}".`);
      }
      assertPictureTemporalOffset(tap.offset, `Picture shader temporal input "${tapName}".offset`);
      if (tap.offset.kind === "frame") {
        const offRat = parseExactRationalWire(tap.offset.offset, `Picture shader temporal input "${tapName}".offset`);
        const absNum = offRat.numerator < 0n ? -offRat.numerator : offRat.numerator;
        if (absNum > offRat.denominator * 60n) {
          throw new Error(`Picture shader temporal input "${tapName}" frame offset must be within [-60, 60].`);
        }
      } else {
        const offRat = exactTemporalRational(tap.offset.offset);
        const absNum = offRat.numerator < 0n ? -offRat.numerator : offRat.numerator;
        if (absNum > offRat.denominator * 10n) {
          throw new Error(`Picture shader temporal input "${tapName}" physical-time offset must be within [-10, 10] seconds.`);
        }
      }
      if (tap.boundary !== undefined && tap.boundary !== "clamp" && tap.boundary !== "transparent") {
        throw new Error(`Picture shader temporal input "${tapName}".boundary must be 'clamp' or 'transparent'.`);
      }
      temporalNames.add(tapName);
      if (available !== undefined) available.add(tapName);
    }
  }
  const feedbackNames = new Set<string>();
  if (value.feedback !== undefined) {
    if (value.feedback === null || typeof value.feedback !== "object" || Array.isArray(value.feedback)) {
      throw new Error("Picture shader feedback must be an object.");
    }
    const { buffers, preroll } = value.feedback;
    if (buffers === null || typeof buffers !== "object" || Array.isArray(buffers)) {
      throw new Error("Picture shader feedback.buffers must be an object.");
    }
    const bufEntries = Object.entries(buffers);
    if (bufEntries.length < 1 || bufEntries.length > 4) {
      throw new Error("Picture shader feedback.buffers must declare between 1 and 4 buffers.");
    }
    for (const [bufName, spec] of bufEntries) {
      if (bufName.length === 0) {
        throw new Error("Picture shader feedback buffer name cannot be empty.");
      }
      if ((baseAvailable !== undefined && baseAvailable.has(bufName)) || temporalNames.has(bufName)) {
        throw new Error(`Picture shader feedback buffer "${bufName}" collides with an existing input name.`);
      }
      if (spec === null || typeof spec !== "object" || Array.isArray(spec)
        || typeof spec.source !== "string" || spec.source.length === 0) {
        throw new Error(`Picture shader feedback buffer "${bufName}" requires a non-empty source pass id.`);
      }
      if (spec.precision !== undefined && spec.precision !== "rgba8" && spec.precision !== "rgba16f") {
        throw new Error(`Picture shader feedback buffer "${bufName}" precision must be 'rgba8' or 'rgba16f'.`);
      }
      feedbackNames.add(bufName);
      if (available !== undefined) available.add(bufName);
    }
    if (preroll !== undefined) {
      assertExactTemporalValue(preroll, "Picture shader feedback.preroll");
      const prerollRat = exactTemporalRational(preroll);
      if (prerollRat.numerator < 0n || prerollRat.numerator > prerollRat.denominator * 10n) {
        throw new Error("Picture shader feedback.preroll must be in [0, 10] seconds.");
      }
    }
  }
  const aovNames = new Set<string>();
  if (value.aovInputs !== undefined) {
    if (value.aovInputs === null || typeof value.aovInputs !== "object" || Array.isArray(value.aovInputs)) {
      throw new Error("Picture shader aovInputs must be an object.");
    }
    const aovEntries = Object.entries(value.aovInputs);
    if (aovEntries.length > 8) {
      throw new Error("Picture shader aovInputs cannot declare more than 8 AOV inputs.");
    }
    const checkAovKey = (name: string, label: string): void => {
      if (name.length === 0) throw new Error(`${label} name cannot be empty.`);
      if ((baseAvailable !== undefined && baseAvailable.has(name))
        || temporalNames.has(name)
        || feedbackNames.has(name)
        || aovNames.has(name)) {
        throw new Error(`${label} "${name}" collides with an existing input name.`);
      }
      aovNames.add(name);
      if (available !== undefined) available.add(name);
    };
    for (const [aovName, aov] of aovEntries) {
      if (aov === null || typeof aov !== "object" || Array.isArray(aov)) {
        throw new Error(`Picture shader AOV input "${aovName}" must be an object.`);
      }
      checkAovKey(aovName, "Picture shader AOV input");
      if (aov.kind === "motion") {
        const rawMotion = aov as Record<string, unknown>;
        if (typeof aov.input !== "string" || aov.input.length === 0) {
          throw new Error(`Picture shader motion AOV "${aovName}" requires a non-empty input name.`);
        }
        if (baseAvailable !== undefined && !baseAvailable.has(aov.input)) {
          throw new Error(`Picture shader motion AOV "${aovName}" references unknown input "${aov.input}".`);
        }
        if (aov.direction !== undefined && aov.direction !== "forward" && aov.direction !== "backward" && aov.direction !== "centered") {
          throw new Error(`Picture shader motion AOV "${aovName}".direction must be 'forward', 'backward', or 'centered'.`);
        }
        if (aov.cut !== undefined) {
          if (typeof aov.cut !== "string") {
            throw new Error(`Picture shader motion AOV "${aovName}".cut must be a non-empty string.`);
          }
          checkAovKey(aov.cut, `Picture shader motion AOV "${aovName}".cut`);
        }
        const effectiveDir = aov.direction ?? DEFAULT_MOTION_AOV_DIRECTION;
        if (rawMotion.neighborMax !== undefined) {
          if (effectiveDir !== "centered") {
            throw new Error(`Picture shader motion AOV "${aovName}".neighborMax requires direction "centered".`);
          }
          if (typeof rawMotion.neighborMax !== "string") {
            throw new Error(`Picture shader motion AOV "${aovName}".neighborMax must be a non-empty string.`);
          }
          checkAovKey(rawMotion.neighborMax, `Picture shader motion AOV "${aovName}".neighborMax`);
        }
        if (rawMotion.velocityScaleUniforms !== undefined) {
          if (effectiveDir !== "centered") {
            throw new Error(`Picture shader motion AOV "${aovName}".velocityScaleUniforms requires direction "centered".`);
          }
          if (!Array.isArray(rawMotion.velocityScaleUniforms) || rawMotion.velocityScaleUniforms.length === 0
            || !rawMotion.velocityScaleUniforms.every((u: unknown) => typeof u === "string" && u.length > 0)) {
            throw new Error(`Picture shader motion AOV "${aovName}".velocityScaleUniforms must be a non-empty list of uniform names.`);
          }
        }
        if (rawMotion.velocityScaleMultiplier !== undefined) {
          if (effectiveDir !== "centered") {
            throw new Error(`Picture shader motion AOV "${aovName}".velocityScaleMultiplier requires direction "centered".`);
          }
          if (typeof rawMotion.velocityScaleMultiplier !== "number" || !Number.isFinite(rawMotion.velocityScaleMultiplier) || rawMotion.velocityScaleMultiplier < 0) {
            throw new Error(`Picture shader motion AOV "${aovName}".velocityScaleMultiplier must be a finite non-negative number.`);
          }
        }
        if (rawMotion.maxRadiusUniform !== undefined) {
          if (effectiveDir !== "centered") {
            throw new Error(`Picture shader motion AOV "${aovName}".maxRadiusUniform requires direction "centered".`);
          }
          if (typeof rawMotion.maxRadiusUniform !== "string" || rawMotion.maxRadiusUniform.length === 0) {
            throw new Error(`Picture shader motion AOV "${aovName}".maxRadiusUniform must be a non-empty string.`);
          }
        }
      } else if (aov.kind === "motion-pair") {
        if (typeof aov.from !== "string" || aov.from.length === 0 || typeof aov.to !== "string" || aov.to.length === 0) {
          throw new Error(`Picture shader motion-pair AOV "${aovName}" requires non-empty from and to input names.`);
        }
        if (aov.from === aov.to) {
          throw new Error(`Picture shader motion-pair AOV "${aovName}" from and to inputs must be distinct.`);
        }
        if (baseAvailable !== undefined && (!baseAvailable.has(aov.from) || !baseAvailable.has(aov.to))) {
          throw new Error(`Picture shader motion-pair AOV "${aovName}" references unknown input "${!baseAvailable.has(aov.from) ? aov.from : aov.to}".`);
        }
        if (aov.cut !== undefined) {
          if (typeof aov.cut !== "string") {
            throw new Error(`Picture shader motion-pair AOV "${aovName}".cut must be a non-empty string.`);
          }
          checkAovKey(aov.cut, `Picture shader motion-pair AOV "${aovName}".cut`);
        }
      } else if (aov.kind === "depth") {
        if (typeof aov.input !== "string" || aov.input.length === 0) {
          throw new Error(`Picture shader depth AOV "${aovName}" requires a non-empty input name.`);
        }
        if (baseAvailable !== undefined && !baseAvailable.has(aov.input)) {
          throw new Error(`Picture shader depth AOV "${aovName}" references unknown input "${aov.input}".`);
        }
      } else {
        throw new Error(`Picture shader AOV input "${aovName}".kind must be 'motion', 'motion-pair', or 'depth'.`);
      }
    }
  }
  if (value.optionalInputs !== undefined) {
    if (!Array.isArray(value.optionalInputs)) {
      throw new Error("Picture shader optionalInputs must be an array of non-empty input names.");
    }
    for (const optName of value.optionalInputs) {
      if (typeof optName !== "string" || optName.length === 0) {
        throw new Error("Picture shader optionalInputs entries must be non-empty strings.");
      }
      if (available !== undefined) available.add(optName);
    }
  }
  const seen = new Set<string>();
  const validatedPasses: ValidatedPictureShaderPass[] = [];
  let usesTimeUniforms = false;
  for (const pass of value.passes) {
    if (pass === null || typeof pass !== "object" || typeof pass.id !== "string" || pass.id.length === 0 || seen.has(pass.id)) {
      throw new Error("Picture shader pass requires a unique non-empty id.");
    }
    if (feedbackNames.has(pass.id) || aovNames.has(pass.id)) {
      throw new Error(`Picture shader pass "${pass.id}" collides with a feedback or AOV input name.`);
    }
    seen.add(pass.id);
    const rawPass = pass as Record<string, unknown>;
    const kind = pass.kind ?? "fragment";
    if (kind !== "fragment") {
      throw new Error(`Picture shader pass ${pass.id} kind must be 'fragment' (single-source WGSL for WebGPU and WebGL 2).`);
    }
    if (pass.inputs === null || typeof pass.inputs !== "object" || Array.isArray(pass.inputs)
      || Object.values(pass.inputs).some(v => typeof v !== "string" || v.length === 0)) {
      throw new Error(`Picture shader pass ${pass.id} inputs are invalid.`);
    }
    if (pass.samplers !== undefined) {
      if (pass.samplers === null || typeof pass.samplers !== "object" || Array.isArray(pass.samplers)) {
        throw new Error(`Picture shader pass ${pass.id} samplers must be an object.`);
      }
      for (const [bindingName, samplerSpec] of Object.entries(pass.samplers)) {
        if (!Object.prototype.hasOwnProperty.call(pass.inputs, bindingName)) {
          throw new Error(`Picture shader pass ${pass.id} sampler "${bindingName}" does not match any input binding.`);
        }
        assertPictureSamplerSpec(samplerSpec, `Picture shader pass ${pass.id}.samplers.${bindingName}`);
      }
    }
    if (pass.mipmapped !== undefined && typeof pass.mipmapped !== "boolean") {
      throw new Error(`Picture shader pass ${pass.id} mipmapped must be boolean.`);
    }
    if (pass.uniforms !== undefined) {
      if (pass.uniforms === null || typeof pass.uniforms !== "object" || Array.isArray(pass.uniforms)) {
        throw new Error(`Picture shader pass ${pass.id} uniforms must be an object.`);
      }
      for (const [key, entry] of Object.entries(pass.uniforms)) {
        assertPictureUniformValue(entry as PictureUniformValue, `${pass.id}.${key}`);
      }
    }
    const fragSrc = rawPass.fragment;
    if (typeof fragSrc !== "string" || fragSrc.trim().length === 0) {
      throw new Error(`Picture shader pass ${pass.id} requires WGSL fragment source.`);
    }
    const res = validateWgslFragmentPass(fragSrc, pass.inputs, available, `Picture shader pass ${pass.id}`, pass.samplers);
    if (res.usesTimeUniforms) usesTimeUniforms = true;
    validatedPasses.push(res);
    if (available !== undefined) available.add(pass.id);
    if (pass.scale !== undefined && (typeof pass.scale !== "number" || !Number.isFinite(pass.scale) || pass.scale <= 0 || pass.scale > 4)) {
      throw new Error(`Picture shader pass ${pass.id} scale must be in (0, 4].`);
    }
    if (pass.outset !== undefined) assertPictureOutset(pass.outset, "Picture shader outset");
    if (pass.precision !== undefined && pass.precision !== "rgba8" && pass.precision !== "rgba16f") {
      throw new Error(`Picture shader pass ${pass.id} precision must be 'rgba8' or 'rgba16f'.`);
    }
  }
  if (value.feedback !== undefined) {
    for (const [bufName, spec] of Object.entries(value.feedback.buffers)) {
      if (!seen.has(spec.source)) {
        throw new Error(`Picture shader feedback buffer "${bufName}" source references unknown pass "${spec.source}".`);
      }
    }
  }
  if (value.precision !== undefined && value.precision !== "rgba8" && value.precision !== "rgba16f") {
    throw new Error("Picture shader precision must be 'rgba8' or 'rgba16f'.");
  }
  if (value.workingColorSpace !== undefined && value.workingColorSpace !== "inherit" && value.workingColorSpace !== "linear-srgb") {
    throw new Error("Picture shader workingColorSpace must be 'inherit' or 'linear-srgb'.");
  }
  if (value.inputEncodings !== undefined) {
    if (value.inputEncodings === null || typeof value.inputEncodings !== "object" || Array.isArray(value.inputEncodings)) {
      throw new Error("Picture shader inputEncodings must be an object.");
    }
    for (const [key, encoding] of Object.entries(value.inputEncodings)) {
      if (encoding !== "color" && encoding !== "data") {
        throw new Error(`Picture shader inputEncodings.${key} must be 'color' or 'data'.`);
      }
    }
  }
  if (value.bypassWhen !== undefined) {
    if (!Array.isArray(value.bypassWhen)) {
      throw new Error("Picture shader bypassWhen must be an array.");
    }
    for (const cond of value.bypassWhen) {
      if (cond === null || typeof cond !== "object" || Array.isArray(cond)
        || typeof cond.uniform !== "string" || cond.uniform.length === 0) {
        throw new Error("Picture shader bypassWhen entry requires a non-empty uniform name.");
      }
      if (cond.threshold !== undefined && (typeof cond.threshold !== "number" || !Number.isFinite(cond.threshold))) {
        throw new Error(`Picture shader bypassWhen.${cond.uniform}.threshold must be a finite number.`);
      }
      if (cond.input !== undefined && (typeof cond.input !== "string" || cond.input.length === 0)) {
        throw new Error(`Picture shader bypassWhen.${cond.uniform}.input must be a non-empty string.`);
      }
      const targetInput = cond.input ?? "signal";
      if (baseAvailable !== undefined && !baseAvailable.has(targetInput)) {
        throw new Error(`Picture shader bypassWhen.${cond.uniform} references unknown input "${targetInput}".`);
      }
    }
  }
  if (value.uniforms !== undefined) {
    if (value.uniforms === null || typeof value.uniforms !== "object" || Array.isArray(value.uniforms)) {
      throw new Error("Picture shader uniforms must be an object.");
    }
    for (const [key, entry] of Object.entries(value.uniforms)) assertPictureUniformValue(entry, key);
  }
  assertPictureAnimatedParams(value.animatedParams, "Picture shader animatedParams");
  assertPictureUniformBindings(value.uniformBindings, value.animatedParams, "Picture shader uniformBindings");
  if (value.evaluate !== undefined && (typeof value.evaluate !== "string" || value.evaluate.trim().length === 0)) {
    throw new Error("Picture shader evaluator must be a non-empty string.");
  }
  if (value.spatial !== undefined && value.spatial !== "render") assertPictureSpatialState(value.spatial);
  return { usesTimeUniforms, passes: validatedPasses };
}

export function assertPictureShaderProgram(
  value: PictureShaderProgram,
  availableInputs?: Iterable<string>,
): void {
  validatePictureShaderProgram(value, availableInputs);
}

export function assertPictureTemporalProgram(value: PictureTemporalProgram): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Picture temporal program must be an object.");
  }
  if (!Number.isSafeInteger(value.samples) || value.samples < 2 || value.samples > 32) {
    throw new Error("Picture temporal samples must be an integer between 2 and 32.");
  }
  if (value.semantics !== undefined && value.semantics !== "shutter" && value.semantics !== "echo") {
    throw new Error("Picture temporal semantics must be 'shutter' or 'echo'.");
  }
  assertPictureTemporalSpan(value.span, "Picture temporal span");
  if (value.span.kind === "time") {
    if (value.semantics === "shutter") {
      throw new Error("Physical shutter temporal program cannot use physical-time span.");
    }
  } else {
    const framesRat = parseExactRationalWire(value.span.frames, "Picture temporal span.frames");
    if (value.semantics === "shutter" && framesRat.numerator > framesRat.denominator) {
      throw new Error("Physical shutter temporal program requires frame span in (0, 1].");
    }
  }
  if (value.anchor !== undefined && !["centered", "trailing", "leading"].includes(value.anchor)) {
    throw new Error("Picture temporal anchor must be 'centered', 'trailing', or 'leading'.");
  }
  if (value.mode !== undefined && !["average", "max"].includes(value.mode)) {
    throw new Error("Picture temporal mode must be 'average' or 'max'.");
  }
  if (value.decay !== undefined && (typeof value.decay !== "number" || !Number.isFinite(value.decay) || value.decay <= 0 || value.decay > 1)) {
    throw new Error("Picture temporal decay must be in (0, 1].");
  }
  if (value.weights !== undefined) {
    if (!Array.isArray(value.weights) || value.weights.length !== value.samples
      || !value.weights.every(w => typeof w === "number" && Number.isFinite(w) && w >= 0)
      || !value.weights.some(w => w > 0)) {
      throw new Error("Picture temporal weights must match samples length with nonnegative finite values.");
    }
  }
}

function assertRgbTuple(value: unknown, label: string): void {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(n => typeof n === "number" && Number.isFinite(n))) {
    throw new Error(`${label} must be a finite [r, g, b] color.`);
  }
}

export function assertPictureBlurProgram(value: PictureBlurProgram, label = "Picture blur"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  if (typeof value.radius !== "number" || !Number.isFinite(value.radius) || value.radius < 0) {
    throw new Error(`${label}.radius must be finite and non-negative.`);
  }
  if (value.outset !== undefined) assertPictureOutset(value.outset, `${label} outset`);
  assertPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
  if (value.radiusParam !== undefined && value.animatedParams?.[value.radiusParam] === undefined) {
    throw new Error(`${label}.radiusParam references undeclared param ${value.radiusParam}.`);
  }
}

export function assertPictureBorderProgram(value: PictureBorderProgram, label = "Picture border"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  assertRgbTuple(value.color, `${label}.color`);
  if (typeof value.width !== "number" || !Number.isFinite(value.width) || value.width < 0) {
    throw new Error(`${label}.width must be finite and non-negative.`);
  }
  assertPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
  if (value.colorParam !== undefined && value.animatedParams?.[value.colorParam] === undefined) {
    throw new Error(`${label}.colorParam references undeclared param ${value.colorParam}.`);
  }
  if (value.widthParam !== undefined && value.animatedParams?.[value.widthParam] === undefined) {
    throw new Error(`${label}.widthParam references undeclared param ${value.widthParam}.`);
  }
}

export function assertPictureShadowProgram(value: PictureShadowProgram, label = "Picture shadow"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  assertRgbTuple(value.color, `${label}.color`);
  if (typeof value.opacity !== "number" || !Number.isFinite(value.opacity) || value.opacity < 0 || value.opacity > 1) {
    throw new Error(`${label}.opacity must lie in [0, 1].`);
  }
  if (!Array.isArray(value.offset) || value.offset.length !== 2 || !value.offset.every(n => typeof n === "number" && Number.isFinite(n))) {
    throw new Error(`${label}.offset must be a finite [x, y] pair.`);
  }
  if (typeof value.blur !== "number" || !Number.isFinite(value.blur) || value.blur < 0) {
    throw new Error(`${label}.blur must be finite and non-negative.`);
  }
  if (value.outset !== undefined) assertPictureOutset(value.outset, `${label} outset`);
  assertPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
  if (value.colorParam !== undefined && value.animatedParams?.[value.colorParam] === undefined) {
    throw new Error(`${label}.colorParam references undeclared param ${value.colorParam}.`);
  }
  if (value.opacityParam !== undefined && value.animatedParams?.[value.opacityParam] === undefined) {
    throw new Error(`${label}.opacityParam references undeclared param ${value.opacityParam}.`);
  }
  if (value.opacityScale !== undefined && (typeof value.opacityScale !== "number" || !Number.isFinite(value.opacityScale))) {
    throw new Error(`${label}.opacityScale must be finite.`);
  }
  for (const key of ["offsetParam", "offsetXParam", "offsetYParam", "blurParam"] as const) {
    const param = value[key];
    if (param !== undefined && value.animatedParams?.[param] === undefined) {
      throw new Error(`${label}.${key} references undeclared param ${param}.`);
    }
  }
}

export function assertPictureMediaMatteProgram(value: PictureMediaMatteProgram, label = "Picture media-matte"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  if (value.mode !== undefined && value.mode !== "alpha" && value.mode !== "luma") {
    throw new Error(`${label}.mode must be alpha or luma.`);
  }
  if (value.invert !== undefined && typeof value.invert !== "boolean") {
    throw new Error(`${label}.invert must be boolean.`);
  }
  if (value.feather !== undefined && (typeof value.feather !== "number" || !Number.isFinite(value.feather) || value.feather < 0)) {
    throw new Error(`${label}.feather must be finite and non-negative.`);
  }
  if (value.opacity !== undefined && (typeof value.opacity !== "number" || !Number.isFinite(value.opacity) || value.opacity < 0 || value.opacity > 1)) {
    throw new Error(`${label}.opacity must lie in [0, 1].`);
  }
  if (value.opacityScale !== undefined && (typeof value.opacityScale !== "number" || !Number.isFinite(value.opacityScale))) {
    throw new Error(`${label}.opacityScale must be finite.`);
  }
  assertPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
  if (value.featherParam !== undefined && value.animatedParams?.[value.featherParam] === undefined) {
    throw new Error(`${label}.featherParam references undeclared param ${value.featherParam}.`);
  }
  if (value.opacityParam !== undefined && value.animatedParams?.[value.opacityParam] === undefined) {
    throw new Error(`${label}.opacityParam references undeclared param ${value.opacityParam}.`);
  }
}

export function assertPictureDissolveProgram(value: PictureDissolveProgram, label = "Picture dissolve"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  if (value.easing !== undefined && !["linear", "ease-in", "ease-out", "ease-in-out"].includes(value.easing)) {
    throw new Error(`${label}.easing is invalid.`);
  }
  const hasExplicitProgress = value.progress !== undefined || value.progressParam !== undefined;
  if (value.duration !== undefined) {
    assertExactTemporalValue(value.duration, `${label}.duration`);
    if (exactTemporalRational(value.duration).numerator <= 0n) {
      throw new Error(`${label}.duration must be positive.`);
    }
  } else if (!hasExplicitProgress) {
    throw new Error(`${label} requires duration, progress, or progressParam.`);
  }
  if (value.progress !== undefined && (typeof value.progress !== "number" || !Number.isFinite(value.progress) || value.progress < 0 || value.progress > 1)) {
    throw new Error(`${label}.progress must be finite in [0, 1].`);
  }
  if (value.progressParam !== undefined && (typeof value.progressParam !== "string" || value.progressParam.length === 0)) {
    throw new Error(`${label}.progressParam must be a non-empty string.`);
  }
  if (value.progressControl !== undefined && (typeof value.progressControl !== "string" || value.progressControl.length === 0)) {
    throw new Error(`${label}.progressControl must be a non-empty string.`);
  }
  assertPictureAnimatedParams(value.animatedParams, `${label}.animatedParams`);
  if (value.progressParam !== undefined && value.animatedParams?.[value.progressParam] === undefined) {
    throw new Error(`${label}.progressParam references undeclared param ${value.progressParam}.`);
  }
}

export function assertPictureSpace3dProgram(value: PictureSpace3dProgram, label = "Picture space-3d"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  if (!Array.isArray(value.surfaces)) {
    throw new Error(`${label}.surfaces must be an array.`);
  }
  const seen = new Set<string>();
  for (let i = 0; i < value.surfaces.length; i += 1) {
    const surface = value.surfaces[i];
    if (surface === null || typeof surface !== "object" || Array.isArray(surface)) {
      throw new Error(`${label}.surfaces[${i}] must be an object.`);
    }
    if (typeof surface.id !== "string" || surface.id.length === 0) {
      throw new Error(`${label}.surfaces[${i}].id must be a non-empty string.`);
    }
    if (seen.has(surface.id)) {
      throw new Error(`${label}.surfaces contains duplicate id ${surface.id}.`);
    }
    seen.add(surface.id);
    if (surface.blendMode !== undefined && !(pictureBlendModes as readonly string[]).includes(surface.blendMode)) {
      throw new Error(`${label}.surfaces[${i}].blendMode is invalid.`);
    }
    if (surface.backfaceVisible !== undefined && typeof surface.backfaceVisible !== "boolean") {
      throw new Error(`${label}.surfaces[${i}].backfaceVisible must be boolean.`);
    }
  }
  if (value.builtinEvaluator !== undefined) {
    assertPictureBuiltinEvaluatorId(value.builtinEvaluator, `${label}.builtinEvaluator`);
  }
  if (value.evaluate !== undefined && (typeof value.evaluate !== "string" || value.evaluate.trim().length === 0)) {
    throw new Error(`${label}.evaluate must be a non-empty script.`);
  }
  if (value.builtinEvaluator === undefined && value.evaluate === undefined) {
    throw new Error(`${label} requires builtinEvaluator or evaluate.`);
  }
  assertPictureAnimatedParams(value.animatedParams, `${label}.animatedParams`);
}

/**
 * Single-frame non-destructive IR node override applied via shallow prototype layering
 * (`Object.create(installed.nodes)`) without altering graph topology, surface formats,
 * or video/image decode sources.
 */
export type PictureNodeOverride =
  | {
    readonly node: string;
    readonly kind: "remap";
    readonly matrix?: readonly number[];
    readonly opacity?: number;
  }
  | {
    readonly node: string;
    readonly kind: "crop";
    readonly rect: PictureRect;
  }
  | {
    readonly node: string;
    readonly kind: "spatial";
    readonly transform?: readonly number[] | null;
    readonly opacity?: number | null;
    readonly clip?: PictureRect | "reference" | null;
    readonly clipRadius?: number;
  }
  | {
    readonly node: string;
    readonly kind: "box";
    readonly opacity?: number;
    readonly blendMode?: PictureBlendMode;
  }
  | {
    readonly node: string;
    readonly kind: "rgb-transfer";
    readonly linear?: PictureLinearRgbTransfer | null;
    readonly correction?: PictureRgbCorrection | null;
    readonly detail?: PictureDetail | null;
    readonly lutAmount?: number;
  }
  | {
    readonly node: string;
    readonly kind: "blur";
    readonly radius: number;
    readonly outset?: PictureOutset | null;
  }
  | {
    readonly node: string;
    readonly kind: "border";
    readonly color?: readonly [number, number, number];
    readonly width?: number;
  }
  | {
    readonly node: string;
    readonly kind: "shadow";
    readonly color?: readonly [number, number, number];
    readonly opacity?: number;
    readonly offset?: readonly [number, number];
    readonly blur?: number;
    readonly outset?: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  }
  | {
    readonly node: string;
    readonly kind: "shader";
    readonly uniforms?: Readonly<Record<string, PictureUniformValue>>;
    readonly outset?: PictureOutset | null;
    readonly inputMargin?: PictureOutset | null;
  };
