import type { AudioFilterProgram } from "@hypit/picture-program/audio";
import type {
  HtmlCanvasVisual,
  HtmlContentVisual,
  HtmlPictureAnimatedTrack,
  HtmlPictureBlendMode,
  HtmlPictureBlurProgram,
  HtmlPictureBorderProgram,
  HtmlPictureDissolveProgram,
  HtmlPictureMediaMatteProgram,
  HtmlPicturePathMaskProgram,
  HtmlPictureReconstruction,
  HtmlPictureShaderProgram,
  HtmlPictureShadowProgram,
  HtmlPictureSpatialProgram,
  HtmlPictureTemporalProgram,
  HtmlShaderVisual,
  HtmlVisual,
} from "@hypit/picture-program";
import type { ResolvedMedia } from "@hypit/media";
import type { ResolvedProjectAsset } from "@hypit/media/asset/service";
import type {
  CompiledNleAnimatedTrack, NleAnimationMap, NleAssetReference, NleCanvas, NleMediaReference, NlePictureRect, NlePictureReconstruction,
} from "../index.js";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { ResolveNleTextFont } from "./text.js";

/** Closed package input. Timeline objects stay inside the NLE compiler. */
export type NleRenderValue = {
  readonly id: string;
  readonly parameters: Readonly<Record<string, unknown>>;
};

/** Immutable preparation inputs plus tracked resource resolution ports. Placement and timeline duration belong to NLE. */
export type NleComponentPreparation = {
  readonly id: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  /** Optional pre-compiled SVML `<animate>` tracks resolved by NLE without exposing external timeline duration to the Component. */
  readonly compiledAnimations?: Readonly<Record<string, CompiledNleAnimatedTrack>>;
  /** Optional source-side logical extent declared on the occurrence before crop and layout fitting. */
  readonly sourceSize?: NleCanvas;
  /** Optional source-side clock duration declared on the occurrence before sourceTime remapping. */
  readonly sourceDuration?: ExactTemporalValue;
  readonly resources: {
    readonly media: Readonly<Record<string, ResolvedMedia>>;
    readonly assets?: Readonly<Record<string, ResolvedProjectAsset>>;
    readonly resolveTextFont: ResolveNleTextFont;
    /** Resolve a private file packaged alongside the Component (returns file path and inferred/explicit mediaType). */
    readonly resolvePackageResource?: (path: string, mediaType?: string) => {
      readonly address: string;
      readonly mediaType: string;
      readonly size?: number;
    };
  };
};

export type NlePictureReconstructionContext = Record<string, never>;

export type NleProcessRenderContext = {
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly controlDuration: ExactTemporalValue;
  /** Optional authored SVML `<animate>` tracks targeting this Operator's parameters on its enclosing clock. */
  readonly animations?: NleAnimationMap;
  /** Owning scope duration (Item, Adjust, or Composition) for resolving end-anchored keyframes in `animations`. */
  readonly scopeDuration?: ExactTemporalValue;
  readonly resources?: {
    readonly media: Readonly<Record<string, ResolvedMedia>>;
    readonly assets?: Readonly<Record<string, ResolvedProjectAsset>>;
    /** Resolve a private file packaged alongside the Operator (textures, .cube LUTs, shaders, etc.). */
    readonly resolvePackageResource?: (path: string, mediaType?: string) => {
      readonly address: string;
      readonly mediaType: string;
      readonly size?: number;
    };
  };
};

export type NleTransitionRenderContext = {
  readonly domain: import("@hypit/temporal/algebra").LocalTemporalDomain;
  /** Optional authored SVML `<animate>` tracks targeting this Transition's parameters in Transition-local time. */
  readonly animations?: NleAnimationMap;
  readonly resources?: {
    readonly media: Readonly<Record<string, ResolvedMedia>>;
    readonly assets?: Readonly<Record<string, ResolvedProjectAsset>>;
    /** Resolve a private file packaged alongside the Transition (textures, masks, .cube LUTs, etc.). */
    readonly resolvePackageResource?: (path: string, mediaType?: string) => {
      readonly address: string;
      readonly mediaType: string;
      readonly size?: number;
    };
  };
};

/** Temporal sampling mode for a declared image or video media input inside a component or GPU operator. */
export type NlePictureMediaInputTiming = {
  readonly mode?: "sync" | "loop" | "hold";
  readonly offset?: ExactTemporalValue;
  readonly speed?: number;
};

/** Unified compile-time media input binding lowered into standard `image` / `video` GPU nodes. */
export type NlePictureMediaInput = {
  readonly media: ResolvedMedia;
  readonly assetPath?: string;
  readonly timing?: NlePictureMediaInputTiming;
  readonly fit?: "fill" | "contain" | "cover";
};

export type NlePictureSpatialEffect = {
  readonly spatial: HtmlPictureSpatialProgram;
  readonly controls?: readonly string[];
};

export type NlePictureShaderEffect = {
  readonly shader: HtmlPictureShaderProgram;
  readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
  readonly controls?: readonly string[];
};

export type NlePictureCanvasEffect = {
  readonly canvas: HtmlCanvasVisual;
  readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
  readonly controls?: readonly string[];
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type NlePictureTemporalEffect = {
  readonly temporal: HtmlPictureTemporalProgram;
};

export type NlePicturePathMaskEffect = {
  readonly pathMask: HtmlPicturePathMaskProgram;
  readonly controls?: readonly string[];
};

export type NlePictureMediaMatteEffect = {
  readonly mediaMatte: HtmlPictureMediaMatteProgram;
  readonly mediaInputs: Readonly<Record<string, NlePictureMediaInput>> & { readonly matte: NlePictureMediaInput };
  readonly controls?: readonly string[];
};

export type NlePictureBlurEffect = {
  readonly blur: HtmlPictureBlurProgram;
  readonly controls?: readonly string[];
};

export type NlePictureBorderEffect = {
  readonly border: HtmlPictureBorderProgram;
  readonly controls?: readonly string[];
};

export type NlePictureShadowEffect = {
  readonly shadow: HtmlPictureShadowProgram;
  readonly controls?: readonly string[];
};

export type NlePictureDissolveEffect = {
  readonly dissolve: HtmlPictureDissolveProgram;
  readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
  readonly controls?: readonly string[];
};

export type NlePictureProcessEffect =
  | NlePictureSpatialEffect
  | NlePictureShaderEffect
  | NlePictureCanvasEffect
  | NlePictureTemporalEffect
  | NlePicturePathMaskEffect
  | NlePictureMediaMatteEffect
  | NlePictureBlurEffect
  | NlePictureBorderEffect
  | NlePictureShadowEffect
  | {
      readonly rgbTransfer: Omit<import("@hypit/picture-program").HtmlRgbTransfer, "lut"> & {
        readonly lut?: {
          readonly source?: "project" | "package";
          readonly path: string;
          readonly amount: number;
        };
      };
      readonly controls?: readonly string[];
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
      /** Optional synchronous JS evaluator `(data, context) => (frame) => { linear?, lutAmount?, detail? }`. */
      readonly evaluate?: string;
      readonly data?: unknown;
    };

export type NlePictureTransitionEffect = NlePictureShaderEffect | NlePictureCanvasEffect | NlePictureDissolveEffect;

/** One declarative GPU-composited layer inside a multi-layer `scene` component output. */
export type NleComponentSceneLayer = {
  readonly id: string;
  /** Optional target rectangle inside the parent component's or group's logical region. Defaults to the full region. */
  readonly rect?: NlePictureRect;
  readonly fit?: "fill" | "contain" | "cover";
  readonly opacity?: number;
  readonly blendMode?: HtmlPictureBlendMode;
  readonly clip?: boolean;
  /** When true, render offscreen only (not composited into its parent) so downstream layers can consume it via `layerInputs`. */
  readonly offscreen?: boolean;
  readonly content:
    | { readonly kind: "html"; readonly visual: HtmlVisual }
    | {
        readonly kind: "canvas";
        readonly visual: HtmlCanvasVisual;
        readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
        /** Named references to earlier scene layer IDs in the same scene, exposed via `ctx.input(name)`. */
        readonly layerInputs?: Readonly<Record<string, string>>;
      }
    | {
        readonly kind: "shader";
        readonly visual: HtmlShaderVisual;
        readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
        /** Named references to earlier scene layer IDs in the same scene, exposed as shader samplers. */
        readonly layerInputs?: Readonly<Record<string, string>>;
      }
    | { readonly kind: "media"; readonly input: NlePictureMediaInput }
    | {
        readonly kind: "group";
        readonly layers: readonly NleComponentSceneLayer[];
        /** Whether blend modes inside this group stay isolated from parent layers (default `true`). */
        readonly isolate?: boolean;
      };
  readonly processes?: readonly NlePictureProcessEffect[];
  readonly spatial?: HtmlPictureSpatialProgram;
  readonly controls?: readonly string[];
};

/** Declarative multi-layer GPU scene output for components combining static HTML, media slots, and GPU motion. */
export type NleComponentScene = {
  readonly kind: "scene";
  readonly layers: readonly NleComponentSceneLayer[];
};

export type NleComponentVisual = HtmlContentVisual | NleComponentScene;
export type { HtmlCanvasVisual, HtmlShaderVisual };

export function isNleComponentScene(value: NleComponentVisual): value is NleComponentScene {
  return "kind" in value && value.kind === "scene";
}

export type NleComponentPicture = {
  /** Intrinsic pictures size their unstretched, in-flow HTML before any frame effects.
   *  Canvas, Shader, and Scene content visuals require an explicit logical region. */
  readonly region: NlePictureRect | "intrinsic";
  readonly visual: NleComponentVisual;
  /** Optional named image/video inputs lowered into GPU `image`/`video` nodes for `canvas` or `shader` visuals. */
  readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
  /** Optional compiled parameter animation tracks exposed via `context.param(name)` in `html`/`canvas`/`shader` visuals. */
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
};

export type NleAudioEffect = {
  readonly filter: AudioFilterProgram["filter"];
  readonly controls?: readonly string[];
};

type RenderImplementation<Value, Context, Output> = {
  readonly symbol: string;
  render(value: Value, context: Context): Output;
};

export const nleRenderContributionKind = "hypit.nle-render";

export type NleRenderContribution = {
  readonly components?: readonly {
    readonly symbol: string;
    prepare(input: NleComponentPreparation): NleComponentPicture;
  }[];
  readonly pictureProcesses?: readonly RenderImplementation<NleRenderValue, NleProcessRenderContext, NlePictureProcessEffect>[];
  readonly audioProcesses?: readonly RenderImplementation<NleRenderValue, NleProcessRenderContext, NleAudioEffect>[];
  readonly transitions?: readonly RenderImplementation<NleRenderValue, NleTransitionRenderContext, NlePictureTransitionEffect>[];
  readonly pictureReconstructions?: readonly RenderImplementation<
    NlePictureReconstruction, NlePictureReconstructionContext, HtmlPictureReconstruction
  >[];
};

export type SelectedNleRenderContribution = { readonly package: string; readonly value: NleRenderContribution };

export type ResolveNleMedia = (reference: NleMediaReference) => ResolvedMedia;
export type ResolveNleAsset = (reference: NleAssetReference) => ResolvedProjectAsset;
