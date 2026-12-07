import type { AudioFilterProgram } from "@hypit/picture-program/audio";
import type {
  HtmlCanvasVisual,
  HtmlContentVisual,
  HtmlPictureReconstruction,
  HtmlPictureShaderProgram,
  HtmlPictureSpatialProgram,
  HtmlPictureTemporalProgram,
  HtmlShaderVisual,
  HtmlVisual,
} from "@hypit/picture-program";
import type { ResolvedMedia } from "@hypit/media";
import type {
  NleCanvas, NleMediaReference, NlePictureRect, NlePictureReconstruction,
} from "../index.js";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { ResolveNleTextFont } from "./text.js";

/** Closed package input. Timeline objects stay inside the NLE compiler. */
export type NleRenderValue = {
  readonly id: string;
  readonly parameters: Readonly<Record<string, unknown>>;
};

/** Immutable preparation inputs plus tracked resource resolution ports. Placement belongs to NLE. */
export type NleComponentPreparation = {
  readonly id: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  /** Optional source-side logical extent declared on the occurrence before crop and layout fitting. */
  readonly sourceSize?: NleCanvas;
  /** Optional source-side clock duration declared on the occurrence before sourceTime remapping. */
  readonly sourceDuration?: ExactTemporalValue;
  readonly resources: {
    readonly media: Readonly<Record<string, ResolvedMedia>>;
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
  readonly resources?: {
    readonly media: Readonly<Record<string, ResolvedMedia>>;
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
};

export type NleComponentVisual = HtmlContentVisual;
export type { HtmlCanvasVisual, HtmlShaderVisual };

export type NleComponentPicture = {
  /** Intrinsic pictures size their unstretched, in-flow HTML before any frame effects.
   *  Canvas and Shader content visuals require an explicit logical region. */
  readonly region: NlePictureRect | "intrinsic";
  readonly visual: NleComponentVisual;
};

export type NlePictureEffect = {
  readonly visual: HtmlVisual;
  readonly controls?: readonly string[];
};

export type NlePictureSpatialEffect = {
  readonly spatial: HtmlPictureSpatialProgram;
  readonly controls?: readonly string[];
};

export type NlePictureShaderEffect = {
  readonly shader: HtmlPictureShaderProgram;
  readonly controls?: readonly string[];
};

export type NlePictureTemporalEffect = {
  readonly temporal: HtmlPictureTemporalProgram;
};

export type NlePictureProcessEffect =
  | NlePictureEffect
  | NlePictureSpatialEffect
  | NlePictureShaderEffect
  | NlePictureTemporalEffect
  | {
      readonly rgbTransfer: Omit<import("@hypit/picture-program").HtmlRgbTransfer, "lut"> & {
        readonly lut?: {
          readonly source?: "project" | "package";
          readonly path: string;
          readonly amount: number;
        };
      };
      readonly controls?: readonly string[];
      /** Optional synchronous JS evaluator `(data, context) => (frame) => { linear?, lutAmount?, detail? }`. */
      readonly evaluate?: string;
      readonly data?: unknown;
    };

export type NlePictureTransitionEffect = NlePictureEffect | NlePictureShaderEffect;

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
  readonly audioTransitions?: readonly RenderImplementation<NleRenderValue, NleTransitionRenderContext, NleAudioEffect>[];
  readonly pictureReconstructions?: readonly RenderImplementation<
    NlePictureReconstruction, NlePictureReconstructionContext, HtmlPictureReconstruction
  >[];
};

export type SelectedNleRenderContribution = { readonly package: string; readonly value: NleRenderContribution };

export type ResolveNleMedia = (reference: NleMediaReference) => ResolvedMedia;
