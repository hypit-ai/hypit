import type { AudioFilterProgram } from "@hypit/picture-program/audio";
import type {
  PictureCanvasVisual,
  PictureContentVisual,
  PictureAnimatedTrack,
  PictureBlendMode,
  PictureBlurProgram,
  PictureBorderProgram,
  PictureDissolveProgram,
  PictureMediaMatteProgram,
  PicturePathMaskProgram,
  PictureReconstruction,
  PictureShaderProgram,
  PictureShadowProgram,
  PictureSpatialProgram,
  PictureTemporalProgram,
  PictureShaderVisual,
  PictureBuiltinEvaluatorId,
  PictureRgbTransferAnimatedStages,
} from "@hypit/picture-program";
import type { ResolvedMedia } from "@hypit/media";
import type { ResolvedProjectAsset } from "@hypit/media/asset/service";
import type {
  CompiledNleAnimatedTrack, NleAnimationMap, NleAssetReference, NleCanvas, NleMediaReference, NlePictureFit, NlePictureFrame, NlePictureMotionBlur, NlePictureRect, NlePictureReconstruction,
} from "../index.js";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { ResolveNleTextFont } from "./text.js";

/** Closed package input. Timeline objects stay inside the NLE compiler. */
export type NleRenderValue = {
  readonly id: string;
  readonly parameters: Readonly<Record<string, unknown>>;
};

/** Declarative typed Picture signal input port on a Component, Picture Process/Adjust, or Transition. */
export type NlePictureInputPortSpec = {
  readonly name: string;
  readonly required?: boolean;
  readonly defaultFit?: NlePictureFit;
  readonly space?: "frame" | "source";
};

/** Cache-pure metadata passed to `render()` / `prepare()` describing one bound `<picture-input>` port. */
export type NleResolvedPictureInputInfo = {
  readonly bound: boolean;
  readonly sourceSize?: NleCanvas;
};

/** Immutable preparation inputs plus tracked resource resolution ports. Placement and timeline duration belong to NLE. */
export type NleComponentPreparation = {
  readonly id: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  /** Optional pre-compiled SVML `<animate>` tracks resolved by NLE without exposing external timeline duration to the Component. */
  readonly compiledAnimations?: Readonly<Record<string, CompiledNleAnimatedTrack>>;
  /** Optional normalized NLE picture frame allocated for this Component item (deterministic target bounds & fit). */
  readonly frame?: NlePictureFrame;
  /** Optional source-side logical extent declared on the occurrence before Stage-1 framing. */
  readonly sourceSize?: NleCanvas;
  /** Optional source-side clock duration declared on the occurrence before sourceTime remapping. */
  readonly sourceDuration?: ExactTemporalValue;
  /** Lightweight metadata for bound `<picture-input>` ports (never carries raw media/composition/time handles). */
  readonly pictureInputs?: Readonly<Record<string, NleResolvedPictureInputInfo>>;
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
  /** Optional pre-compiled SVML `<animate>` tracks (with `<val>` refs and 3D projections resolved by NLE). */
  readonly compiledAnimations?: Readonly<Record<string, CompiledNleAnimatedTrack>>;
  /** Owning scope duration (Item, Adjust, or Composition) for resolving end-anchored keyframes in `animations`. */
  readonly scopeDuration?: ExactTemporalValue;
  /** Lightweight metadata for bound `<picture-input>` ports on this Picture Process or Adjust. */
  readonly pictureInputs?: Readonly<Record<string, NleResolvedPictureInputInfo>>;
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
  /** Optional pre-compiled SVML `<animate>` tracks (with `<val>` refs and 3D projections resolved by NLE). */
  readonly compiledAnimations?: Readonly<Record<string, CompiledNleAnimatedTrack>>;
  /** Lightweight metadata for bound `<picture-input>` ports on this Transition. */
  readonly pictureInputs?: Readonly<Record<string, NleResolvedPictureInputInfo>>;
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
  readonly spatial: PictureSpatialProgram;
  readonly controls?: readonly string[];
};

export type NlePictureShaderEffect = {
  readonly shader: PictureShaderProgram;
  readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
  readonly controls?: readonly string[];
};

export type NlePictureCanvasEffect = {
  readonly canvas: PictureCanvasVisual;
  readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
  readonly controls?: readonly string[];
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
};

export type NlePictureTemporalEffect = {
  readonly temporal: PictureTemporalProgram;
};

export type NlePicturePathMaskEffect = {
  readonly pathMask: PicturePathMaskProgram;
  readonly controls?: readonly string[];
};

export type NlePictureMediaMatteEffect = {
  readonly mediaMatte: PictureMediaMatteProgram;
  /** Optional package-internal media inputs; omitted when sampling a declared `<picture-input>` port. */
  readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
  /** Picture input port name to sample as matte (defaults to `"matte"`). */
  readonly pictureInput?: string;
  readonly controls?: readonly string[];
};

export type NlePictureBlurEffect = {
  readonly blur: PictureBlurProgram;
  readonly controls?: readonly string[];
};

export type NlePictureBorderEffect = {
  readonly border: PictureBorderProgram;
  readonly controls?: readonly string[];
};

export type NlePictureShadowEffect = {
  readonly shadow: PictureShadowProgram;
  readonly controls?: readonly string[];
};

export type NlePictureDissolveEffect = {
  readonly dissolve: PictureDissolveProgram;
  readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
  readonly controls?: readonly string[];
};

export type NlePicturePassthroughEffect = {
  readonly passthrough: true;
};

export type NlePictureProcessEffect =
  | NlePicturePassthroughEffect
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
      readonly rgbTransfer: Omit<import("@hypit/picture-program").PictureRgbTransfer, "lut"> & {
        readonly lut?: {
          readonly source?: "project" | "package";
          readonly path: string;
          readonly amount: number;
        };
      };
      readonly controls?: readonly string[];
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
      /** Built-in native TypeScript evaluator ID (zero `new Function` overhead). */
      readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
      /** Declarative stages overridden dynamically by the evaluator (used for live scrubbing without inspecting opaque `data`). */
      readonly animatedStages?: PictureRgbTransferAnimatedStages;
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
  readonly blendMode?: PictureBlendMode;
  readonly clip?: boolean;
  /** When true, render offscreen only (not composited into its parent) so downstream layers can consume it via `layerInputs`. */
  readonly offscreen?: boolean;
  readonly content:
    | {
        readonly kind: "canvas";
        readonly visual: PictureCanvasVisual;
        readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
        /** Named references to earlier scene layer IDs in the same scene, exposed via `ctx.input(name)`. */
        readonly layerInputs?: Readonly<Record<string, string>>;
        /** Named references to this Component's `<picture-input>` ports (`localInputName -> portName`), exposed via `ctx.input(name)`. */
        readonly pictureInputs?: Readonly<Record<string, string>>;
      }
    | {
        readonly kind: "shader";
        readonly visual: PictureShaderVisual;
        readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
        /** Named references to earlier scene layer IDs in the same scene, exposed as shader samplers. */
        readonly layerInputs?: Readonly<Record<string, string>>;
        /** Named references to this Component's `<picture-input>` ports (`samplerName -> portName`), exposed as shader samplers. */
        readonly pictureInputs?: Readonly<Record<string, string>>;
      }
    | { readonly kind: "media"; readonly input: NlePictureMediaInput }
    | { readonly kind: "picture-input"; readonly input: string; readonly fit?: NlePictureFit }
    | {
        readonly kind: "group";
        readonly layers: readonly NleComponentSceneLayer[];
        /** Whether blend modes inside this group stay isolated from parent layers (default `true`). */
        readonly isolate?: boolean;
      };
  readonly processes?: readonly NlePictureProcessEffect[];
  readonly spatial?: PictureSpatialProgram;
  /** Optional physical rotary shutter motion blur integrating this layer's motion after `spatial` and before `blendMode`. */
  readonly motionBlur?: NlePictureMotionBlur;
  readonly controls?: readonly string[];
};

/** Declarative multi-layer GPU scene output for components combining canvas visuals, shaders, media slots, and GPU motion. */
export type NleComponentScene = {
  readonly kind: "scene";
  readonly layers: readonly NleComponentSceneLayer[];
};

export type NleComponentVisual = PictureContentVisual | NleComponentScene;
export type { PictureCanvasVisual, PictureShaderVisual };

export function isNleComponentScene(value: NleComponentVisual): value is NleComponentScene {
  return "kind" in value && value.kind === "scene";
}

export type NleComponentPicture = {
  /** Deterministic logical region of this Component visual before NLE framing and placement. */
  readonly region: NlePictureRect;
  readonly visual: NleComponentVisual;
  /** Optional named image/video inputs lowered into GPU `image`/`video` nodes for `canvas` or `shader` visuals. */
  readonly mediaInputs?: Readonly<Record<string, NlePictureMediaInput>>;
  /** Optional compiled parameter animation tracks exposed via `context.param(name)` in `canvas`/`shader` visuals. */
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
  /** Optional physical rotary shutter motion blur integrating this Component's internal motion before NLE placement. */
  readonly motionBlur?: NlePictureMotionBlur;
};

export type NleAudioEffect = {
  readonly filter: AudioFilterProgram["filter"];
  readonly controls?: readonly string[];
  /** Optional declarative linear gain factor (>= 0) when this effect is a pure static scalar gain. */
  readonly staticGain?: number;
};

type RenderImplementation<Value, Context, Output> = {
  readonly symbol: string;
  render(value: Value, context: Context): Output;
};

/** Parameter/animation inspection context passed to declarative operator color-capability predicates. */
export type NlePictureColorCapabilityContext = {
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly animations?: Readonly<Record<string, unknown>>;
  readonly assets?: Readonly<Record<string, unknown>>;
  /** Resolve all numeric values for a parameter path across static values, keyframes, and composition `<val>` refs. */
  readonly numericValues: (key: string) => readonly number[] | undefined;
};

/** Declarative HDR / super-white color capabilities exposed by a Picture Process operator. */
export type NlePictureColorCapabilities = {
  readonly amplifiesSuperWhite?: (ctx: NlePictureColorCapabilityContext) => boolean;
  readonly appliesDisplayRolloff?: (ctx: NlePictureColorCapabilityContext) => boolean;
};

/** Declarative semantic capabilities exposed by a Picture Process operator for diagnostics & tooling. */
export type NlePictureProcessCapabilities = {
  readonly color?: NlePictureColorCapabilities;
  /** True when this process provides in-frame pixel/optical motion blur for 1x footage. */
  readonly inFrameMotionBlur?: boolean;
};

export type NleOperatorCapabilitiesRegistry = {
  readonly process: (operator: { readonly package: string; readonly symbol: string }) => NlePictureProcessCapabilities | undefined;
  readonly reconstructionKind: (operator: { readonly package: string; readonly symbol: string }) => PictureReconstruction["kind"] | undefined;
  readonly recommended: {
    readonly displayRolloff?: string;
    readonly opticalFlow?: string;
    readonly frameBlend?: string;
    readonly inFrameMotionBlur?: string;
  };
};

export const nleRenderContributionKind = "hypit.nle-render";

export type NleRenderContribution = {
  readonly components?: readonly {
    readonly symbol: string;
    readonly pictureInputs?: readonly NlePictureInputPortSpec[];
    prepare(input: NleComponentPreparation): NleComponentPicture;
  }[];
  readonly pictureProcesses?: readonly (RenderImplementation<NleRenderValue, NleProcessRenderContext, NlePictureProcessEffect> & {
    readonly pictureInputs?: readonly NlePictureInputPortSpec[];
    readonly capabilities?: NlePictureProcessCapabilities;
  })[];
  readonly audioProcesses?: readonly RenderImplementation<NleRenderValue, NleProcessRenderContext, NleAudioEffect>[];
  readonly transitions?: readonly (RenderImplementation<NleRenderValue, NleTransitionRenderContext, NlePictureTransitionEffect> & {
    readonly pictureInputs?: readonly NlePictureInputPortSpec[];
  })[];
  readonly pictureReconstructions?: readonly (RenderImplementation<
    NlePictureReconstruction, NlePictureReconstructionContext, PictureReconstruction
  > & {
    readonly reconstructionKind?: PictureReconstruction["kind"];
  })[];
};

export type SelectedNleRenderContribution = { readonly package: string; readonly value: NleRenderContribution };

/** Index declarative operator capabilities and reconstruction kinds from installed render contributions. */
export function collectNleOperatorCapabilities(
  contributions: readonly SelectedNleRenderContribution[],
): NleOperatorCapabilitiesRegistry {
  const processes = new Map<string, NlePictureProcessCapabilities>();
  const reconstructions = new Map<string, PictureReconstruction["kind"]>();
  let displayRolloff: string | undefined;
  let opticalFlow: string | undefined;
  let frameBlend: string | undefined;
  let inFrameMotionBlur: string | undefined;
  for (const entry of contributions) {
    const val = entry.value;
    for (const proc of val.pictureProcesses ?? []) {
      if (proc.capabilities === undefined) continue;
      const key = `${entry.package}#${proc.symbol}`;
      processes.set(key, proc.capabilities);
      if (displayRolloff === undefined && proc.capabilities.color?.appliesDisplayRolloff !== undefined) {
        displayRolloff = key;
      }
      if (inFrameMotionBlur === undefined && proc.capabilities.inFrameMotionBlur === true) {
        inFrameMotionBlur = key;
      }
    }
    for (const recon of val.pictureReconstructions ?? []) {
      const kind = recon.reconstructionKind;
      if (kind === undefined) continue;
      const key = `${entry.package}#${recon.symbol}`;
      reconstructions.set(key, kind);
      if (opticalFlow === undefined && kind === "optical-flow") opticalFlow = key;
      if (frameBlend === undefined && kind === "frame-blend") frameBlend = key;
    }
  }
  return {
    process: operator => processes.get(`${operator.package}#${operator.symbol}`),
    reconstructionKind: operator => reconstructions.get(`${operator.package}#${operator.symbol}`),
    recommended: {
      ...(displayRolloff === undefined ? {} : { displayRolloff }),
      ...(opticalFlow === undefined ? {} : { opticalFlow }),
      ...(frameBlend === undefined ? {} : { frameBlend }),
      ...(inFrameMotionBlur === undefined ? {} : { inFrameMotionBlur }),
    },
  };
}

export type ResolveNleMedia = (reference: NleMediaReference) => ResolvedMedia;
export type ResolveNleAsset = (reference: NleAssetReference) => ResolvedProjectAsset;
