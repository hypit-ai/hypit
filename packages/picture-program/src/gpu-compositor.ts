import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  assertHtmlPictureSpatialState,
  type HtmlPictureRect,
  type HtmlPictureSpatialEffect,
  type HtmlPictureSpatialState,
} from "./picture-space.js";
import type { PictureTemporalSemantics } from "./types.js";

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
  | "hard-light";

export const htmlPictureBlendModes: readonly HtmlPictureBlendMode[] = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten", "add", "difference", "soft-light", "hard-light",
];

export type HtmlPictureUniformValue =
  | number
  | readonly [number, number]
  | readonly [number, number, number]
  | readonly [number, number, number, number]
  | readonly number[];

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

export type HtmlPictureSpatialProgram = {
  readonly state?: HtmlPictureSpatialEvaluation;
  /** Synchronous JS function body `(data, context) => (frame) => HtmlPictureSpatialEvaluation`. */
  readonly evaluate?: string;
  readonly data?: unknown;
};

export type HtmlPictureShaderPass = {
  readonly id: string;
  /** GLSL ES 3.00 fragment shader source (without `#version 300 es` header). */
  readonly fragment: string;
  /** Maps GLSL sampler2D uniform names to upstream input names ("signal", "outgoing", "incoming", or prior pass id). */
  readonly inputs: Readonly<Record<string, string>>;
  /** Optional resolution scale factor relative to upstream density (e.g. 0.5 for downsampled blur). */
  readonly scale?: number;
  /** Optional support expansion in local signal coordinates. */
  readonly outset?: HtmlPictureOutset;
};

export type HtmlPictureShaderProgram = {
  readonly passes: readonly HtmlPictureShaderPass[];
  readonly uniforms?: Readonly<Record<string, HtmlPictureUniformValue>>;
  /** Synchronous JS function body `(data, context) => (frame) => { uniforms?, spatial? }`. */
  readonly evaluate?: string;
  readonly data?: unknown;
  readonly spatial?: HtmlPictureSpatialEffect;
};

export type HtmlPictureTemporalProgram = {
  /** Number of temporal samples to accumulate per output frame (2..32). */
  readonly samples: number;
  /** Shutter span in output frames (e.g. 0.5 = 180-degree shutter, >1 for multi-frame echo/trails). */
  readonly shutter: number;
  /** How the temporal window is anchored around the current frame: "centered" (default), "trailing", or "leading". */
  readonly anchor?: "centered" | "trailing" | "leading";
  /** Optional explicit positive weights (length === samples); normalized automatically. */
  readonly weights?: readonly number[];
  /** Optional exponential decay factor in (0, 1] for trailing echo/ghosting (1 = uniform). */
  readonly decay?: number;
  /** Combination mode: "average" (default, motion blur / temporal denoise) or "max" (light trails). */
  readonly mode?: "average" | "max";
};

export type PictureCompositorNode =
  | {
      readonly kind: "box";
      readonly children: readonly string[];
      readonly reference: HtmlPictureRect;
      readonly clip?: boolean;
      readonly offset?: readonly [number, number];
      readonly scale?: number;
      readonly matrix?: readonly number[];
      readonly blendMode?: HtmlPictureBlendMode;
      readonly opacity?: number;
    }
  | { readonly kind: "crop"; readonly input: string; readonly rect: HtmlPictureRect; readonly reference: HtmlPictureRect }
  | { readonly kind: "remap"; readonly input: string; readonly matrix: readonly number[]; readonly reference: HtmlPictureRect }
  | { readonly kind: "image"; readonly url: string; readonly reference: HtmlPictureRect }
  | { readonly kind: "video"; readonly sourceId: string; readonly reference: HtmlPictureRect }
  | {
      readonly kind: "html-leaf";
      readonly reference: HtmlPictureRect;
      readonly hasSetup: boolean;
      readonly outset?: HtmlPictureOutset;
      readonly temporal?: PictureTemporalSemantics;
    }
  | {
      readonly kind: "canvas-leaf";
      readonly inputs?: Readonly<Record<string, string>>;
      readonly controls?: Readonly<Record<string, number>>;
      readonly reference: HtmlPictureRect;
      readonly temporal?: PictureTemporalSemantics;
    }
  | {
      readonly kind: "rgb-transfer";
      readonly input: string;
      readonly transfer: number;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly reference: HtmlPictureRect;
    }
  | {
      readonly kind: "alpha-mask";
      readonly content: string;
      readonly matte: string;
      readonly mode?: "alpha" | "luma";
      readonly invert?: boolean;
      readonly reference: HtmlPictureRect;
    }
  | {
      readonly kind: "alpha-mix";
      readonly content: string;
      readonly effect: string;
      readonly matte: string;
      readonly mode?: "alpha" | "luma";
      readonly invert?: boolean;
      readonly reference: HtmlPictureRect;
    }
  | { readonly kind: "raster-reference"; readonly snapshot: string; readonly reference: HtmlPictureRect }
  | {
      readonly kind: "spatial";
      readonly input: string;
      readonly state?: HtmlPictureSpatialEvaluation;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly reference: HtmlPictureRect;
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
      }[];
      readonly uniforms?: Readonly<Record<string, HtmlPictureUniformValue>>;
      readonly evaluate?: number;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, number>>;
      readonly sourceTimes?: Readonly<Record<number, ExactTemporalValue>>;
      readonly resources?: Readonly<Record<string, string>>;
      readonly spatial?: HtmlPictureSpatialEffect;
      readonly reference: HtmlPictureRect;
    }
  | {
      readonly kind: "temporal";
      readonly input: string;
      readonly samples: number;
      readonly shutter: number;
      readonly anchor?: "centered" | "trailing" | "leading";
      readonly weights?: readonly number[];
      readonly decay?: number;
      readonly mode?: "average" | "max";
      readonly reference: HtmlPictureRect;
    };

export type PictureCompositorDocument = {
  readonly root: string;
  readonly nodes: Readonly<Record<string, PictureCompositorNode>>;
  readonly shaders: readonly string[];
  readonly evaluators: readonly string[];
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

export function assertHtmlPictureSpatialProgram(value: HtmlPictureSpatialProgram): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Picture spatial program must be an object.");
  }
  if (value.state !== undefined) assertHtmlPictureSpatialEvaluation(value.state);
  if (value.evaluate !== undefined && (typeof value.evaluate !== "string" || value.evaluate.trim().length === 0)) {
    throw new Error("Picture spatial evaluator must be a non-empty string.");
  }
  if (value.state === undefined && value.evaluate === undefined) {
    throw new Error("Picture spatial program requires state or evaluate.");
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
      throw new Error(`Picture shader pass ${pass.id} requires GLSL fragment source.`);
    }
    if (pass.inputs === null || typeof pass.inputs !== "object" || Array.isArray(pass.inputs)
      || Object.values(pass.inputs).some(v => typeof v !== "string" || v.length === 0)) {
      throw new Error(`Picture shader pass ${pass.id} inputs are invalid.`);
    }
    if (pass.scale !== undefined && (typeof pass.scale !== "number" || !Number.isFinite(pass.scale) || pass.scale <= 0 || pass.scale > 4)) {
      throw new Error(`Picture shader pass ${pass.id} scale must be in (0, 4].`);
    }
    if (pass.outset !== undefined) assertHtmlPictureOutset(pass.outset, "Picture shader outset");
  }
  if (value.uniforms !== undefined) {
    if (value.uniforms === null || typeof value.uniforms !== "object" || Array.isArray(value.uniforms)) {
      throw new Error("Picture shader uniforms must be an object.");
    }
    for (const [key, entry] of Object.entries(value.uniforms)) assertHtmlPictureUniformValue(entry, key);
  }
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
