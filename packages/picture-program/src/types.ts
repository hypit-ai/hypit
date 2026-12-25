import type { MediaResource, PictureInterpretation, VideoPackedAlpha } from "@hypit/media";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { PictureReconstruction } from "./reconstruction.js";

export type PictureFrameRate = {
  readonly numerator: number;
  readonly denominator: number;
};

export type PictureCanvas = {
  readonly width: number;
  readonly height: number;
  readonly background: string;
  readonly alpha?: "opaque" | "straight";
};

export type PictureDisplayTransform = "standard" | "filmic" | "agx";
export const pictureDisplayTransforms: readonly PictureDisplayTransform[] = ["standard", "filmic", "agx"];

export type PictureWorkingSpace = {
  readonly colorSpace: "srgb" | "linear-srgb";
  readonly precision: "uint8" | "float16";
  readonly displayTransform: PictureDisplayTransform;
};

export type PictureOutputColorimetry = {
  readonly primaries: "bt709";
  readonly transfer: "bt709" | "srgb";
  readonly matrix: "bt709" | "bt601";
  readonly range: "limited" | "full";
  readonly bitDepth: 8 | 10 | 12;
};

export type PictureOutputSpec = {
  readonly canvas: PictureCanvas;
  readonly workingSpace: PictureWorkingSpace;
  readonly outputColorimetry: PictureOutputColorimetry;
};

/** Single canonical default canvas backdrop shared by preview, segment cache, and delivery. */
export const DEFAULT_PICTURE_OUTPUT_BACKGROUND = "#000000";

export const DEFAULT_PICTURE_WORKING_SPACE: PictureWorkingSpace = {
  colorSpace: "srgb",
  precision: "uint8",
  displayTransform: "standard",
};

export const DEFAULT_PICTURE_OUTPUT_COLORIMETRY: PictureOutputColorimetry = {
  primaries: "bt709",
  transfer: "bt709",
  matrix: "bt709",
  range: "limited",
  bitDepth: 8,
};

export type PictureFrameSpan = {
  readonly startFrame: number;
  readonly endFrameExclusive: number;
};

export type PictureArtifactUsage =
  | { readonly kind: "never" }
  | { readonly kind: "always" }
  | { readonly kind: "frames"; readonly spans: readonly PictureFrameSpan[] };

type PictureArtifactBase = {
  /** Programme-local identity, independent from the resource address. */
  readonly id: string;
  readonly resource: MediaResource;
  readonly usage: PictureArtifactUsage;
};

export type PictureArtifact = PictureArtifactBase & (
  | { readonly kind: "bytes" }
  | { readonly kind: "picture"; readonly picture: PictureInterpretation }
);

/** One compiler-owned display plane and its continuous programme-to-container time relation. */
export type PictureVideoSource = {
  readonly id: string;
  readonly elementId: string;
  /** Declared PictureArtifact identity in `PictureProgram.artifacts` supplying this video resource. */
  readonly artifactId: string;
  /** Optional Project Media Asset path so preview Hosts can select low-density proxy renditions at runtime without altering the compiled closure. */
  readonly assetPath?: string;
  readonly resource: MediaResource;
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  /** Closed display interpretation selected by the Media owner. */
  readonly interpretation: {
    readonly codedWidth: number;
    readonly codedHeight: number;
    readonly sampleAspectRatio: { readonly numerator: number; readonly denominator: number };
    readonly rotationDegrees: 0 | 90 | 180 | 270;
    readonly picture: PictureInterpretation;
  };
  readonly usage: PictureArtifactUsage;
  /** Single authoritative continuous programme-to-container-presentation time relation. */
  readonly sourceTime: import("./time-map.js").PictureTimeMap;
  /** Optional coded stream average frame rate from Media interpretation (enables exact Stage 2 shutter & diagnostic analysis). */
  readonly sourceFrameRate?: PictureFrameRate;
  readonly reconstruction?: PictureReconstruction;
  /** Optional packed-alpha video layout (e.g. "vertical-stack" Color+Alpha MP4). */
  readonly packedAlpha?: VideoPackedAlpha;
};

export type PictureVisualDependency =
  | { readonly kind: "data"; readonly id: string; readonly resource: MediaResource }
  | {
      readonly kind: "font";
      readonly id: string;
      readonly resource: MediaResource;
      readonly family: string;
      readonly weight?: string;
      readonly style?: string;
      readonly unicodeRange?: string;
    }
  | {
      readonly kind: "picture";
      readonly id: string;
      readonly resource: MediaResource;
      readonly picture: PictureInterpretation;
    };

export type PictureTemporalSemantics =
  | { readonly mode: "static" }
  | { readonly mode: "pure" }
  | { readonly mode: "seekable"; readonly seekCost: "constant" | "linear" }
  | { readonly mode: "sequential"; readonly preroll: ExactTemporalValue; readonly checkpointable?: boolean };

/** Worker-first Canvas-backed component or operator leaf (2D OffscreenCanvas, WebGL, WebGPU, GPU Sprite Atlas). */
export type PictureCanvasVisual = {
  readonly kind: "canvas";
  /** Optional async function body `(data, context) => Promise<unknown>` executed once per leaf before first render.
   *  Receives closed `context.resource(id)`, `context.loadImage(id)` (`Promise<ImageBitmap>`), `context.signal`, and `context.onDispose(callback)`. */
  readonly prepare?: string;
  /** Synchronous function body `(canvas, data, context) => renderFn | { render?(sourceTime, density?, ctx?), atlas?(), draw?(sourceTime, ctx?), seek?(sourceTime), captureState?(), restoreState?(snapshot), dispose?() }`.
   *  `canvas` is an `OffscreenCanvas`. `context` exposes `resource(id)`, `loadImage(id)` (`Promise<ImageBitmap>`),
   *  `input(name)` (live `CanvasImageSource | null` for declared image/video/signal inputs), `outset`,
   *  `controlPosition(name, frame)`, `signal`, `onDispose(callback)`, `reference`, `frameRate`, and `prepared` (from `prepare`). */
  readonly setup: string;
  readonly data?: unknown;
  readonly dependencies?: readonly PictureVisualDependency[];
  /** Optional visual bleed outside the logical reference box (word boxes, strokes, shadows, overshoot animations). */
  readonly outset?: import("./gpu-compositor.js").PictureOutset;
  readonly temporal?: PictureTemporalSemantics;
};

/** GPU content leaf authored as one or more WGSL passes, optionally sampling declared media `inputs`. */
export type PictureShaderVisual = {
  readonly kind: "shader";
  readonly shader: import("./gpu-compositor.js").PictureShaderProgram;
  readonly dependencies?: readonly PictureVisualDependency[];
  readonly temporal?: PictureTemporalSemantics;
};

/** Unified Picture content visual backends: Worker Canvas leaf or procedural GPU Shader leaf. */
export type PictureContentVisual = PictureCanvasVisual | PictureShaderVisual;

/** Portable, frame-addressed Picture terminal program. */
export type PictureProgram = {
  readonly frameRate: PictureFrameRate;
  readonly frameCount: number;
  readonly canvas: PictureCanvas;
  readonly artifacts: readonly PictureArtifact[];
  readonly videoSources: readonly PictureVideoSource[];
  /** Structured execution nodes. Resource URLs remain placeholders until execution. */
  readonly document: import("./picture-program.js").PictureDocument;
};

export type PictureOutput = {
  readonly alpha: "opaque" | "straight";
  readonly matte?: string;
};

export type PictureRasterRequest = {
  readonly program: PictureProgram;
  readonly range?: PictureFrameSpan;
  /** Optional explicit slot ordinals within `program` to export (used when temporal support frames were expanded). */
  readonly frames?: readonly number[];
  readonly picture: PictureOutput;
  readonly quality: "draft" | "standard" | "high";
};

export type PictureFrameRequest = {
  readonly program: PictureProgram;
  readonly frames: readonly number[];
  readonly picture: PictureOutput;
};

export type RenderedVisual = {
  readonly resource: MediaResource;
  readonly frameRate: PictureFrameRate;
  readonly frameCount: number;
  readonly width: number;
  readonly height: number;
};
