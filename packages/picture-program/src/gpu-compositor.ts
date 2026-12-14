import {
  assertHtmlPictureSpatialState,
  type HtmlPictureRect,
  type HtmlPictureSpatialEffect,
  type HtmlPictureSpatialState,
} from "./picture-space.js";
import type { PictureTemporalSemantics, PictureWorkingSpace } from "./types.js";
import type { HtmlLinearRgbTransfer, HtmlPictureDetail, HtmlRgbCorrection } from "./rgb-transfer.js";
import { parseWgslParamsLayout, wgslShaderUsesTimeUniforms, type WgslParamsLayout } from "./wgsl-params.js";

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

/** True when any WGSL pass references a time-varying built-in uniform (`b.u_time`, `b.u_frame`, or `b.u_source_time`). */
export function shaderUsesTimeUniforms(passes: readonly { readonly fragment: string }[]): boolean {
  return wgslShaderUsesTimeUniforms(passes);
}

export type HtmlPictureBlendMode =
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

export const htmlPictureBlendModes: readonly HtmlPictureBlendMode[] = [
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

export type HtmlPictureUniformValue =
  | number
  | readonly [number, number]
  | readonly [number, number, number]
  | readonly [number, number, number, number]
  | readonly number[];

export type HtmlPictureAnimatedEasing =
  | "linear"
  | "hold"
  | "ease"
  | "ease-in"
  | "ease-out"
  | "ease-in-out"
  | { readonly cubicBezier: readonly [number, number, number, number] };

export type HtmlPicturePathPoint = {
  /** Vertex position [x, y] (normalized [0..1] relative to reference box for masks & shapes). */
  readonly p: readonly [number, number];
  /** Optional incoming cubic Bezier handle offset relative to `p` (default [0, 0]). */
  readonly in?: readonly [number, number];
  /** Optional outgoing cubic Bezier handle offset relative to `p` (default [0, 0]). */
  readonly out?: readonly [number, number];
};

export type HtmlPicturePath = {
  readonly closed: boolean;
  readonly points: readonly HtmlPicturePathPoint[];
};

export type HtmlPicturePathMaskMode = "add" | "subtract" | "intersect";

export type HtmlPicturePathMaskShape = {
  readonly path: HtmlPicturePath;
  readonly mode?: HtmlPicturePathMaskMode;
  /** Optional key in `animatedParams` supplying an animated `HtmlPicturePath` overriding `path`. */
  readonly pathParam?: string;
  readonly opacity?: number;
  readonly opacityParam?: string;
  readonly opacityScale?: number;
  readonly invert?: boolean;
};

export type HtmlPicturePathMaskProgram = {
  readonly shapes: readonly HtmlPicturePathMaskShape[];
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
  readonly outset?: HtmlPictureOutset;
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type HtmlPictureAnimatedValue =
  | number
  | readonly [number, number]
  | readonly [number, number, number]
  | string
  | boolean
  | HtmlPicturePath;

export type HtmlPictureAnimatedKeyframe = {
  readonly t: number;
  readonly v: HtmlPictureAnimatedValue;
  readonly e?: HtmlPictureAnimatedEasing;
  /** Optional incoming spatial cubic Bezier handle offset relative to `v` (for vec2/vec3). */
  readonly it?: readonly [number, number] | readonly [number, number, number];
  /** Optional outgoing spatial cubic Bezier handle offset relative to `v` (for vec2/vec3). */
  readonly ot?: readonly [number, number] | readonly [number, number, number];
  /** True when this interior vec2/vec3 keyframe roves in time by arc length between surrounding anchors. */
  readonly rv?: true;
};

export type HtmlPicturePointProjection3d = {
  readonly canvasW: number;
  readonly canvasH: number;
  readonly canvasCx: number;
  readonly canvasCy: number;
  readonly compDuration: number;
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
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type HtmlPictureAnimatedTrack = {
  readonly type: "number" | "vec2" | "vec3" | "color" | "boolean" | "string" | "path";
  readonly loop?: "cycle" | "pingpong" | "offset" | "continue";
  /** Control clock name in `controls` used to sample `t` (defaults to "time"). */
  readonly control?: string;
  readonly keyframes: readonly HtmlPictureAnimatedKeyframe[];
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
  readonly project3d?: HtmlPicturePointProjection3d;
};

export type HtmlPictureUniformBinding =
  | string
  | {
      readonly param: string;
      readonly scale?: number;
      readonly offset?: number;
      readonly colorFormat?: "rgb" | "rgba";
    };

export type HtmlPictureOutset = {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
};

export type HtmlPictureSpatialEvaluation = HtmlPictureSpatialState & {
  readonly opacity?: number;
  readonly clipInset?: readonly [number, number, number, number];
};

export const PICTURE_BUILTIN_EVALUATORS = [
  "nle-opacity",
  "nle-framing",
  "nle-spatial",
  "nle-stack-transform",
  "nle-world-transform",
  "nle-space-3d",
  "color-grade",
] as const;

export type PictureBuiltinEvaluatorId = (typeof PICTURE_BUILTIN_EVALUATORS)[number];

export function assertPictureBuiltinEvaluatorId(value: unknown, label: string): asserts value is PictureBuiltinEvaluatorId {
  if (typeof value !== "string" || !(PICTURE_BUILTIN_EVALUATORS as readonly string[]).includes(value)) {
    throw new Error(`${label} must be one of ${PICTURE_BUILTIN_EVALUATORS.join(", ")}.`);
  }
}

export type HtmlPictureSpatialProgram = {
  readonly state?: HtmlPictureSpatialEvaluation;
  /** Built-in native TypeScript evaluator ID (zero `new Function` overhead). */
  readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
  /** Synchronous JS function body `(data, context) => (frame) => HtmlPictureSpatialEvaluation`. */
  readonly evaluate?: string;
  readonly data?: unknown;
  /** Built-in compiled parameter tracks accessible via `context.param(name, frame)`. */
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type HtmlPictureSurfacePrecision = "rgba8" | "rgba16f";

export type HtmlPictureShaderPass = {
  readonly id: string;
  /** WGSL fragment shader source defining `@fragment fn main(in: FullOut) -> @location(0) vec4<f32>` (and optional `struct Params`). */
  readonly fragment: string;
  /** Maps WGSL `texture_2d<f32>` binding names to upstream input names ("signal", "outgoing", "incoming", or prior pass id). */
  readonly inputs: Readonly<Record<string, string>>;
  /** Optional resolution scale factor relative to upstream density (e.g. 0.5 for downsampled blur). */
  readonly scale?: number;
  /** Optional support expansion in local signal coordinates. */
  readonly outset?: HtmlPictureOutset;
  /** Optional offscreen surface precision for this pass (`"rgba16f"` preserves unclamped float16 intermediate precision). */
  readonly precision?: HtmlPictureSurfacePrecision;
};

export type HtmlPictureShaderProgram = {
  readonly passes: readonly HtmlPictureShaderPass[];
  readonly uniforms?: Readonly<Record<string, HtmlPictureUniformValue>>;
  /** Declarative uniform bindings driven directly by `animatedParams` without custom JS evaluator strings. */
  readonly uniformBindings?: Readonly<Record<string, HtmlPictureUniformBinding>>;
  /** Built-in compiled parameter tracks accessible via `uniformBindings` and `context.param(name, frame)`. */
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
  /** Synchronous JS function body `(data, context) => (frame) => { uniforms?, spatial? }`. */
  readonly evaluate?: string;
  readonly data?: unknown;
  readonly spatial?: HtmlPictureSpatialEffect;
  /** Optional default surface precision for this shader's passes and output (`"rgba8"` or `"rgba16f"`). */
  readonly precision?: HtmlPictureSurfacePrecision;
};

export type HtmlPictureBlurProgram = {
  readonly radius: number;
  readonly radiusParam?: string;
  readonly outset?: HtmlPictureOutset;
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type HtmlPictureBorderProgram = {
  readonly color: readonly [number, number, number];
  readonly colorParam?: string;
  readonly width: number;
  readonly widthParam?: string;
  readonly fitToInput?: boolean;
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type HtmlPictureShadowProgram = {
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
  readonly outset?: HtmlPictureOutset;
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type HtmlPictureMediaMatteProgram = {
  readonly mode?: "alpha" | "luma";
  readonly invert?: boolean;
  readonly feather?: number;
  readonly featherParam?: string;
  readonly opacity?: number;
  readonly opacityParam?: string;
  readonly opacityScale?: number;
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type HtmlPictureDissolveEasing = "linear" | "ease-in" | "ease-out" | "ease-in-out";

export type HtmlPictureDissolveProgram = {
  readonly easing?: HtmlPictureDissolveEasing;
  readonly durationSeconds?: number;
  readonly progressControl?: string;
  /** Optional constant mix weight in [0, 1] (used instead of time-based progress when provided). */
  readonly progress?: number;
  /** Optional animated parameter name overriding `progress` from `animatedParams`. */
  readonly progressParam?: string;
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type HtmlPictureSpace3dSurface = {
  readonly id: string;
  readonly blendMode?: HtmlPictureBlendMode;
  readonly backfaceVisible?: boolean;
};

export type HtmlPictureSpace3dProgram = {
  readonly surfaces: readonly HtmlPictureSpace3dSurface[];
  readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
  readonly evaluate?: string;
  readonly data?: unknown;
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type HtmlPictureTemporalSemantics = "shutter" | "echo";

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

export type HtmlPictureTemporalProgram = {
  /** Number of temporal samples to accumulate per output frame (2..32). */
  readonly samples: number;
  /** Shutter span in output frames (e.g. 0.5 = 180-degree shutter, >1 for multi-frame echo/trails). */
  readonly shutter: number;
  /** Optional exact rational shutter span in output frames (preserves non-binary fractions like 120° = 1/3). */
  readonly shutterRatio?: { readonly numerator: number; readonly denominator: number };
  /** Semantic execution mode: "shutter" (physical rotary shutter in (0, 1] frames) or "echo" (creative multi-frame trails). */
  readonly semantics?: HtmlPictureTemporalSemantics;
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
  readonly reference: HtmlPictureRect;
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
      readonly blendMode?: HtmlPictureBlendMode;
      readonly opacity?: number;
      /** True when this box defines an isolated compositing group (e.g. nested composition or component scene). */
      readonly isolate?: boolean;
    }
  | { readonly kind: "crop"; readonly input: string; readonly rect: HtmlPictureRect }
  | { readonly kind: "remap"; readonly input: string; readonly matrix: readonly number[] }
  | { readonly kind: "image"; readonly url: string; readonly picture?: import("@hypit/media").PictureInterpretation }
  | { readonly kind: "video"; readonly sourceId: string }
  | {
      readonly kind: "canvas-leaf";
      readonly inputs?: Readonly<Record<string, string>>;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
      readonly outset?: HtmlPictureOutset;
      readonly temporal?: PictureTemporalSemantics;
    }
  | {
      readonly kind: "rgb-transfer";
      readonly input: string;
      readonly transfer: number;
      readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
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
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    }
  | {
      readonly kind: "blur";
      readonly input: string;
      readonly radius: number;
      readonly radiusParam?: string;
      readonly outset?: HtmlPictureOutset;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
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
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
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
      readonly outset?: HtmlPictureOutset;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    }
  | {
      readonly kind: "dissolve";
      readonly outgoing: string;
      readonly incoming: string;
      readonly easing?: HtmlPictureDissolveEasing;
      readonly durationSeconds?: number;
      readonly progressControl?: string;
      readonly progress?: number;
      readonly progressParam?: string;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    }
  | {
      readonly kind: "path-mask";
      readonly shapes: readonly HtmlPicturePathMaskShape[];
      readonly expansion?: number;
      readonly expansionParam?: string;
      readonly feather?: number;
      readonly featherParam?: string;
      readonly opacity?: number;
      readonly opacityParam?: string;
      readonly opacityScale?: number;
      readonly outset?: HtmlPictureOutset;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    }
  | {
      readonly kind: "spatial";
      readonly input: string;
      readonly state?: HtmlPictureSpatialEvaluation;
      readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    }
  | {
      readonly kind: "shader";
      readonly inputs: Readonly<Record<string, string>>;
      readonly passes: readonly {
        readonly id: string;
        readonly shader: number;
        readonly inputs: Readonly<Record<string, string>>;
        readonly scale?: number;
        readonly outset?: HtmlPictureOutset;
        readonly precision?: HtmlPictureSurfacePrecision;
      }[];
      readonly uniforms?: Readonly<Record<string, HtmlPictureUniformValue>>;
      readonly uniformBindings?: Readonly<Record<string, HtmlPictureUniformBinding>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly sourceTime?: number;
      readonly resources?: Readonly<Record<string, string>>;
      readonly spatial?: HtmlPictureSpatialEffect;
      readonly precision?: HtmlPictureSurfacePrecision;
    }
  | {
      readonly kind: "space-3d";
      readonly inputs: Readonly<Record<string, string>>;
      readonly surfaces: readonly HtmlPictureSpace3dSurface[];
      readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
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
      readonly shutter: number;
      readonly shutterRatio?: { readonly numerator: number; readonly denominator: number };
      readonly semantics?: HtmlPictureTemporalSemantics;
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
  /** Recommended decoded VideoFrame ring capacity for this source (bounded to safe VRAM limits). */
  readonly requiredRingFrames: number;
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
  /** Optional explicit working color space & surface precision (defaults to sRGB uint8). */
  readonly workingSpace?: PictureWorkingSpace;
  /** True when any reachable node requires reading the destination backdrop (non-normal blendMode). */
  readonly usesBackdropBlend?: boolean;
  /** True when the compositor DAG can render directly to the swapchain canvas without an offscreen root surface blit. */
  readonly canRenderDirectToScreen?: boolean;
  /** Pre-computed working color space per reachable node (eliminates runtime graph walks). */
  readonly nodeColorSpaces?: Readonly<Record<string, "srgb" | "linear-srgb">>;
  /** Pre-computed offscreen surface precision per reachable node (`"rgba8"` or `"rgba16f"`). */
  readonly nodeSurfaceFormats?: Readonly<Record<string, HtmlPictureSurfacePrecision>>;
  /** Sorted list of reachable node IDs with static fan-out > 1 (shared across multiple DAG consumers). */
  readonly sharedNodes?: readonly string[];
  /** Sparse per-video-source temporal support budgets driving Stage 3/4 WebCodecs ring sizing (omitted when empty). */
  readonly videoTemporalBudgets?: Readonly<Record<string, PictureVideoTemporalBudget>>;
  /** Deterministic content-addressed structural signatures per reachable node (for subtree caching & checkpoints). */
  readonly subtreeSignatures?: Readonly<Record<string, string>>;
};

export function assertHtmlPictureOutset(outset: HtmlPictureOutset, label = "Picture outset"): void {
  if (outset === null || typeof outset !== "object" || Array.isArray(outset)
    || ![outset.top, outset.right, outset.bottom, outset.left].every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) {
    throw new Error(`${label} requires four finite nonnegative lengths.`);
  }
}

export function assertHtmlPictureUniformValue(value: HtmlPictureUniformValue, name: string): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Picture uniform ${name} must be finite.`);
    return;
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > 16
    || !value.every(item => typeof item === "number" && Number.isFinite(item))) {
    throw new Error(`Picture uniform ${name} must be a finite number or numeric vector (length 1..16).`);
  }
}

export function assertHtmlPictureSpatialEvaluation(value: HtmlPictureSpatialEvaluation): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Picture spatial evaluation must be an object.");
  }
  const { opacity, clipInset, ...spatial } = value;
  assertHtmlPictureSpatialState(spatial);
  if (opacity !== undefined && (typeof opacity !== "number" || !Number.isFinite(opacity) || opacity < 0 || opacity > 1)) {
    throw new Error("Picture spatial opacity must be between 0 and 1.");
  }
  if (clipInset !== undefined && (!Array.isArray(clipInset) || clipInset.length !== 4
    || !clipInset.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1))) {
    throw new Error("Picture spatial clipInset requires four fractions in [0, 1].");
  }
}

export function assertHtmlPicturePath(value: unknown, label = "Picture path"): asserts value is HtmlPicturePath {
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

export function assertHtmlPicturePathMaskProgram(value: HtmlPicturePathMaskProgram, label = "Picture path-mask"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  if (!Array.isArray(value.shapes)) {
    throw new Error(`${label}.shapes must be an array.`);
  }
  assertHtmlPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
  const validModes = new Set(["add", "subtract", "intersect"]);
  for (let i = 0; i < value.shapes.length; i += 1) {
    const shape = value.shapes[i];
    if (shape === null || typeof shape !== "object" || Array.isArray(shape)) {
      throw new Error(`${label}.shapes[${i}] must be an object.`);
    }
    assertHtmlPicturePath(shape.path, `${label}.shapes[${i}].path`);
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
  if (value.outset !== undefined) assertHtmlPictureOutset(value.outset, `${label} outset`);
}

export function assertHtmlPictureAnimatedParams(
  params: Readonly<Record<string, HtmlPictureAnimatedTrack>> | undefined,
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
      if (track.type !== "vec2" && track.type !== "number") {
        throw new Error(`${label}.${name}.project3d requires type vec2 or number.`);
      }
      assertHtmlPictureAnimatedParams(p.animatedParams, `${label}.${name}.project3d.animatedParams`);
      continue;
    }
    const kfType = track.sourceType ?? track.type;
    if (!Array.isArray(track.keyframes) || track.keyframes.length === 0) {
      throw new Error(`${label}.${name}.keyframes must be non-empty.`);
    }
    for (const kf of track.keyframes) {
      if (kf === null || typeof kf !== "object" || typeof kf.t !== "number" || !Number.isFinite(kf.t)) {
        throw new Error(`${label}.${name} keyframe time must be finite.`);
      }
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
        assertHtmlPicturePath(kf.v, `${label}.${name} keyframe value`);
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

export function assertHtmlPictureUniformBindings(
  bindings: Readonly<Record<string, HtmlPictureUniformBinding>> | undefined,
  animatedParams: Readonly<Record<string, HtmlPictureAnimatedTrack>> | undefined,
  label = "Picture shader uniformBindings",
): void {
  if (bindings === undefined) return;
  if (bindings === null || typeof bindings !== "object" || Array.isArray(bindings)) {
    throw new Error(`${label} must be an object.`);
  }
  for (const [uniformName, entry] of Object.entries(bindings)) {
    if (uniformName.length === 0) throw new Error(`${label} uniform name cannot be empty.`);
    const paramName = typeof entry === "string" ? entry : entry?.param;
    if (typeof paramName !== "string" || paramName.length === 0) {
      throw new Error(`${label}.${uniformName} requires a param name.`);
    }
    if (animatedParams?.[paramName] === undefined) {
      throw new Error(`${label}.${uniformName} references undeclared animated param ${paramName}.`);
    }
    if (typeof entry === "object") {
      if (entry.scale !== undefined && (typeof entry.scale !== "number" || !Number.isFinite(entry.scale))) {
        throw new Error(`${label}.${uniformName}.scale must be finite.`);
      }
      if (entry.offset !== undefined && (typeof entry.offset !== "number" || !Number.isFinite(entry.offset))) {
        throw new Error(`${label}.${uniformName}.offset must be finite.`);
      }
      if (entry.colorFormat !== undefined && entry.colorFormat !== "rgb" && entry.colorFormat !== "rgba") {
        throw new Error(`${label}.${uniformName}.colorFormat must be rgb or rgba.`);
      }
    }
  }
}

export function assertHtmlPictureSpatialProgram(value: HtmlPictureSpatialProgram): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Picture spatial program must be an object.");
  }
  if (value.state !== undefined) assertHtmlPictureSpatialEvaluation(value.state);
  if (value.builtinEvaluator !== undefined) assertPictureBuiltinEvaluatorId(value.builtinEvaluator, "Picture spatial builtinEvaluator");
  if (value.evaluate !== undefined && (typeof value.evaluate !== "string" || value.evaluate.trim().length === 0)) {
    throw new Error("Picture spatial evaluator must be a non-empty string.");
  }
  assertHtmlPictureAnimatedParams(value.animatedParams, "Picture spatial animatedParams");
  if (value.state === undefined && value.evaluate === undefined && value.builtinEvaluator === undefined) {
    throw new Error("Picture spatial program requires state, builtinEvaluator, or evaluate.");
  }
}

export function assertHtmlPictureShaderProgram(value: HtmlPictureShaderProgram): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || !Array.isArray(value.passes) || value.passes.length === 0) {
    throw new Error("Picture shader program requires at least one pass.");
  }
  const seen = new Set<string>();
  for (const pass of value.passes) {
    if (pass === null || typeof pass !== "object" || typeof pass.id !== "string" || pass.id.length === 0 || seen.has(pass.id)) {
      throw new Error("Picture shader pass requires a unique non-empty id.");
    }
    seen.add(pass.id);
    if (typeof pass.fragment !== "string" || pass.fragment.trim().length === 0) {
      throw new Error(`Picture shader pass ${pass.id} requires WGSL fragment source.`);
    }
    parseWgslParamsLayout(pass.fragment, `Picture shader pass ${pass.id}`);
    if (pass.inputs === null || typeof pass.inputs !== "object" || Array.isArray(pass.inputs)
      || Object.values(pass.inputs).some(v => typeof v !== "string" || v.length === 0)) {
      throw new Error(`Picture shader pass ${pass.id} inputs are invalid.`);
    }
    if (pass.scale !== undefined && (typeof pass.scale !== "number" || !Number.isFinite(pass.scale) || pass.scale <= 0 || pass.scale > 4)) {
      throw new Error(`Picture shader pass ${pass.id} scale must be in (0, 4].`);
    }
    if (pass.outset !== undefined) assertHtmlPictureOutset(pass.outset, "Picture shader outset");
    if (pass.precision !== undefined && pass.precision !== "rgba8" && pass.precision !== "rgba16f") {
      throw new Error(`Picture shader pass ${pass.id} precision must be 'rgba8' or 'rgba16f'.`);
    }
  }
  if (value.precision !== undefined && value.precision !== "rgba8" && value.precision !== "rgba16f") {
    throw new Error("Picture shader precision must be 'rgba8' or 'rgba16f'.");
  }
  if (value.uniforms !== undefined) {
    if (value.uniforms === null || typeof value.uniforms !== "object" || Array.isArray(value.uniforms)) {
      throw new Error("Picture shader uniforms must be an object.");
    }
    for (const [key, entry] of Object.entries(value.uniforms)) assertHtmlPictureUniformValue(entry, key);
  }
  assertHtmlPictureAnimatedParams(value.animatedParams, "Picture shader animatedParams");
  assertHtmlPictureUniformBindings(value.uniformBindings, value.animatedParams, "Picture shader uniformBindings");
  if (value.evaluate !== undefined && (typeof value.evaluate !== "string" || value.evaluate.trim().length === 0)) {
    throw new Error("Picture shader evaluator must be a non-empty string.");
  }
  if (value.spatial !== undefined && value.spatial !== "render") assertHtmlPictureSpatialState(value.spatial);
}

export function assertHtmlPictureTemporalProgram(value: HtmlPictureTemporalProgram): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Picture temporal program must be an object.");
  }
  if (!Number.isSafeInteger(value.samples) || value.samples < 2 || value.samples > 32) {
    throw new Error("Picture temporal samples must be an integer between 2 and 32.");
  }
  if (typeof value.shutter !== "number" || !Number.isFinite(value.shutter) || value.shutter <= 0 || value.shutter > 60) {
    throw new Error("Picture temporal shutter must be a finite number in (0, 60].");
  }
  if (value.shutterRatio !== undefined) {
    if (!Number.isSafeInteger(value.shutterRatio.numerator) || value.shutterRatio.numerator <= 0
      || !Number.isSafeInteger(value.shutterRatio.denominator) || value.shutterRatio.denominator <= 0) {
      throw new Error("Picture temporal shutterRatio must be a positive rational.");
    }
  }
  if (value.semantics !== undefined && value.semantics !== "shutter" && value.semantics !== "echo") {
    throw new Error("Picture temporal semantics must be 'shutter' or 'echo'.");
  }
  if (value.semantics === "shutter" && value.shutter > 1) {
    throw new Error("Physical shutter temporal program requires shutter in (0, 1].");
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

export function assertHtmlPictureBlurProgram(value: HtmlPictureBlurProgram, label = "Picture blur"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  if (typeof value.radius !== "number" || !Number.isFinite(value.radius) || value.radius < 0) {
    throw new Error(`${label}.radius must be finite and non-negative.`);
  }
  assertHtmlPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
  if (value.radiusParam !== undefined && value.animatedParams?.[value.radiusParam] === undefined) {
    throw new Error(`${label}.radiusParam references undeclared param ${value.radiusParam}.`);
  }
}

export function assertHtmlPictureBorderProgram(value: HtmlPictureBorderProgram, label = "Picture border"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  assertRgbTuple(value.color, `${label}.color`);
  if (typeof value.width !== "number" || !Number.isFinite(value.width) || value.width < 0) {
    throw new Error(`${label}.width must be finite and non-negative.`);
  }
  assertHtmlPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
  if (value.colorParam !== undefined && value.animatedParams?.[value.colorParam] === undefined) {
    throw new Error(`${label}.colorParam references undeclared param ${value.colorParam}.`);
  }
  if (value.widthParam !== undefined && value.animatedParams?.[value.widthParam] === undefined) {
    throw new Error(`${label}.widthParam references undeclared param ${value.widthParam}.`);
  }
}

export function assertHtmlPictureShadowProgram(value: HtmlPictureShadowProgram, label = "Picture shadow"): void {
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
  if (value.outset !== undefined) assertHtmlPictureOutset(value.outset, `${label} outset`);
  assertHtmlPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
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

export function assertHtmlPictureMediaMatteProgram(value: HtmlPictureMediaMatteProgram, label = "Picture media-matte"): void {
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
  assertHtmlPictureAnimatedParams(value.animatedParams, `${label} animatedParams`);
  if (value.featherParam !== undefined && value.animatedParams?.[value.featherParam] === undefined) {
    throw new Error(`${label}.featherParam references undeclared param ${value.featherParam}.`);
  }
  if (value.opacityParam !== undefined && value.animatedParams?.[value.opacityParam] === undefined) {
    throw new Error(`${label}.opacityParam references undeclared param ${value.opacityParam}.`);
  }
}

export function assertHtmlPictureDissolveProgram(value: HtmlPictureDissolveProgram, label = "Picture dissolve"): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  if (value.easing !== undefined && !["linear", "ease-in", "ease-out", "ease-in-out"].includes(value.easing)) {
    throw new Error(`${label}.easing is invalid.`);
  }
  const hasExplicitProgress = value.progress !== undefined || value.progressParam !== undefined;
  if (value.durationSeconds !== undefined) {
    if (typeof value.durationSeconds !== "number" || !Number.isFinite(value.durationSeconds) || value.durationSeconds <= 0) {
      throw new Error(`${label}.durationSeconds must be finite and positive.`);
    }
  } else if (!hasExplicitProgress) {
    throw new Error(`${label} requires durationSeconds, progress, or progressParam.`);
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
  assertHtmlPictureAnimatedParams(value.animatedParams, `${label}.animatedParams`);
}

export function assertHtmlPictureSpace3dProgram(value: HtmlPictureSpace3dProgram, label = "Picture space-3d"): void {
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
    if (surface.blendMode !== undefined && !(htmlPictureBlendModes as readonly string[]).includes(surface.blendMode)) {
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
  assertHtmlPictureAnimatedParams(value.animatedParams, `${label}.animatedParams`);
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
    readonly rect: HtmlPictureRect;
  }
  | {
    readonly node: string;
    readonly kind: "spatial";
    readonly transform?: readonly number[];
    readonly opacity?: number;
    readonly clip?: "reference";
    readonly clipRadius?: number;
  }
  | {
    readonly node: string;
    readonly kind: "box";
    readonly opacity?: number;
    readonly blendMode?: HtmlPictureBlendMode;
  }
  | {
    readonly node: string;
    readonly kind: "rgb-transfer";
    readonly linear?: HtmlLinearRgbTransfer | null;
    readonly correction?: HtmlRgbCorrection | null;
    readonly detail?: HtmlPictureDetail | null;
    readonly lutAmount?: number;
  }
  | {
    readonly node: string;
    readonly kind: "blur";
    readonly radius: number;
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
    readonly uniforms?: Readonly<Record<string, HtmlPictureUniformValue>>;
  };
