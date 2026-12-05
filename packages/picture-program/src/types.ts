import type { MediaResource, PictureInterpretation } from "@hypit/media";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { HtmlPictureReconstruction } from "./reconstruction.js";

export type HtmlFrameRate = {
  readonly numerator: number;
  readonly denominator: number;
};

export type HtmlCanvas = {
  readonly width: number;
  readonly height: number;
  readonly background: string;
  readonly alpha?: "opaque" | "straight";
};

export type HtmlFrameSpan = {
  readonly startFrame: number;
  readonly endFrameExclusive: number;
};

export type HtmlArtifactUsage =
  | { readonly kind: "never" }
  | { readonly kind: "always" }
  | { readonly kind: "frames"; readonly spans: readonly HtmlFrameSpan[] };

type HtmlArtifactBase = {
  /** Programme-local identity, independent from the resource address. */
  readonly id: string;
  readonly resource: MediaResource;
  readonly usage: HtmlArtifactUsage;
};

export type HtmlArtifact = HtmlArtifactBase & (
  | { readonly kind: "bytes" }
  | { readonly kind: "picture"; readonly picture: PictureInterpretation }
);

/** One compiler-owned display plane and its exact output-frame sampling demand. */
export type HtmlVideoSource = {
  readonly id: string;
  readonly elementId: string;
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
  readonly usage: HtmlArtifactUsage;
  /** Exact sided Source observations on the output grid. A null sample contributes no pixels. */
  readonly sourceFrames: readonly ({
    readonly position: ExactTemporalValue;
    readonly side: "before" | "after";
  } | null)[];
  readonly reconstruction?: HtmlPictureReconstruction;
};

export type HtmlVisualDependency =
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
  | { readonly mode: "pure" }
  | { readonly mode: "seekable"; readonly seekCost: "constant" | "linear" }
  | { readonly mode: "sequential"; readonly preroll: ExactTemporalValue };

export type HtmlVisual = {
  /** Processing only. A render spatial result is applied and measured by the same executor. */
  readonly spatial?: import("./picture-space.js").HtmlPictureSpatialEffect;
  /** Fragment placed inside one compiler-owned root. Named Picture inputs use `{{input:name}}`. */
  readonly html: string;
  /** Rules scoped to the compiler-owned root. `:scope` addresses that root. */
  readonly css?: string;
  /** Function body receiving `(root, data, context)` and returning a synchronous render function.
   * Source elements return render(sourceTime: ExactTemporalValue); processing elements return render(outputFrame: number).
   * Source setup context exposes resource(id), signal and onDispose(callback). Processing context also exposes
   * a frozen reference rectangle, output frameRate and declared controlPosition(name, outputFrame).
   * A processing visual with spatial="render" returns HtmlPictureSpatialState; the executor applies its
   * matrix and derives support from that same value. Source callbacks never receive this processing context.
   * context.signal ends the instance lifetime; context.onDispose(callback) registers owned-resource cleanup.
   * Data, code or enclosing style changes may recreate the instance. Render must not depend on frame request order.
   */
  readonly setup?: string;
  readonly data?: unknown;
  /** Package-owned bytes and stills. Timed media arrives only through named Picture inputs. */
  readonly dependencies?: readonly HtmlVisualDependency[];
  readonly temporal?: PictureTemporalSemantics;
};

/** Canvas-backed component content leaf (2D canvas, WebGL, three.js, Lottie, p5) uploaded directly as a GPU texture. */
export type HtmlCanvasVisual = {
  readonly kind: "canvas";
  /** Optional HTML fragment containing a `<canvas>` element. If omitted, the runtime creates a `<canvas>` root. */
  readonly html?: string;
  /** Optional async function body `(data, context) => Promise<unknown>` executed once per leaf before first render.
   *  Receives closed `context.resource(id)`, `context.signal`, and `context.onDispose(callback)`. */
  readonly prepare?: string;
  /** Synchronous function body `(canvas, data, context) => renderFn | { render(sourceTime, density?), seek?(sourceTime), dispose?() }`.
   *  `context` exposes `resource(id)`, `signal`, `onDispose(callback)`, `reference`, `frameRate`, and `prepared` (from `prepare`). */
  readonly setup: string;
  readonly data?: unknown;
  readonly dependencies?: readonly HtmlVisualDependency[];
  readonly temporal?: PictureTemporalSemantics;
};

/** Procedural GPU content leaf authored as one or more GLSL ES 3.00 passes with zero upstream picture inputs. */
export type HtmlShaderVisual = {
  readonly kind: "shader";
  readonly shader: import("./gpu-compositor.js").HtmlPictureShaderProgram;
  readonly dependencies?: readonly HtmlVisualDependency[];
  readonly temporal?: PictureTemporalSemantics;
};

/** Unified Picture content visual backends: HTML DOM leaf, direct Canvas leaf, or procedural GPU Shader leaf. */
export type HtmlContentVisual = HtmlVisual | HtmlCanvasVisual | HtmlShaderVisual;

/** Portable, frame-addressed HTML Picture terminal program. */
export type HtmlProgram = {
  readonly frameRate: HtmlFrameRate;
  readonly frameCount: number;
  readonly canvas: HtmlCanvas;
  readonly artifacts: readonly HtmlArtifact[];
  readonly videoSources: readonly HtmlVideoSource[];
  /** Structured execution nodes. Resource URLs remain placeholders until execution. */
  readonly document: import("./picture-program.js").HtmlPictureDocument;
};

export type HtmlPictureOutput = {
  readonly alpha: "opaque" | "straight";
  readonly matte?: string;
};

export type HtmlRasterRequest = {
  readonly program: HtmlProgram;
  readonly range?: HtmlFrameSpan;
  readonly picture: HtmlPictureOutput;
  readonly quality: "draft" | "standard" | "high";
};

export type HtmlFrameRequest = {
  readonly program: HtmlProgram;
  readonly frames: readonly number[];
  readonly picture: HtmlPictureOutput;
};

export type RenderedVisual = {
  readonly resource: MediaResource;
  readonly frameRate: HtmlFrameRate;
  readonly frameCount: number;
  readonly width: number;
  readonly height: number;
};
