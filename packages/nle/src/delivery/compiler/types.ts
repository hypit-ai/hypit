import type { AudioAutomationTrack, AudioFilterProgram } from "@hypit/picture-program/audio";
import type {
  PictureCanvasVisual,
  PictureContentVisual,
  PictureAnimatedTrack,
  PictureBlendMode,
  PictureBlurProgram,
  PictureBorderProgram,
  PictureDissolveProgram,
  PicturePathMaskProgram,
  PictureReconstruction,
  PictureShaderProgram,
  PictureShadowProgram,
  PictureSpace3dProgram,
  PictureSpatialProgram,
  PictureTemporalProgram,
  PictureRgbTransfer,
  PictureVisualDependency,
  PictureBuiltinEvaluatorId,
} from "@hypit/picture-program";
import type { ResolvedMedia } from "@hypit/media";
import type { NlePictureColorSpace, NlePictureRect } from "../../index.js";
import type {
  ExactTemporalValue,
  LocalTemporalDomain,
  TemporalMap,
  TemporalRange,
} from "@hypit/temporal/algebra";
import type { LocalSpatialDomain, SpatialMap, SpatialRegion } from "./spatial.js";

export type MediaSourceContent = { readonly kind: "media"; readonly media: ResolvedMedia; readonly assetPath?: string };
export type SourceContent =
  | MediaSourceContent
  | { readonly kind: "visual"; readonly visual: PictureContentVisual };

export type ResolvedSource = {
  readonly content: SourceContent;
  readonly picture?: {
    readonly spatialDomain: LocalSpatialDomain;
    readonly time?: LocalTemporalDomain;
  };
  readonly audio?: LocalTemporalDomain;
};

export type PictureRead = {
  readonly spatialDomain: LocalSpatialDomain;
} & (
  | { readonly kind: "constant" }
  | { readonly kind: "signal"; readonly mapping: TemporalMap; readonly reconstruction?: PictureReconstruction }
);

export type OccurrencePlacement = {
  readonly parent: LocalTemporalDomain;
  readonly start: ExactTemporalValue;
  readonly active: TemporalRange;
};

export type PictureOccurrence = {
  readonly id: string;
  readonly content: SourceContent;
  readonly domain: LocalTemporalDomain;
  readonly placement: OccurrencePlacement;
  readonly picture: PictureRead;
};

export type AudioOccurrence = {
  readonly id: string;
  readonly content: MediaSourceContent;
  readonly domain: LocalTemporalDomain;
  readonly placement: OccurrencePlacement;
  readonly audio: TemporalMap;
};

export type CompositionRead = {
  readonly child: CompilationGraph;
  readonly start: ExactTemporalValue;
  readonly mapping: TemporalMap;
};
/** Stage-1 temporal descriptor: either an explicit operator temporal program or a sample-free physical shutter. */
export type LoweredPictureTemporalProgram =
  | PictureTemporalProgram
  | {
      readonly semantics: "shutter";
      /** Keep the authored angle until the exact output grid is known. */
      readonly shutterAngle: number;
      readonly anchor?: "centered" | "trailing" | "leading";
    };
export type PictureNodeId = string;

export type PictureNode =
  | { readonly kind: "transparent"; readonly spatialDomain: LocalSpatialDomain }
  | {
      readonly kind: "use";
      readonly occurrence: string;
      readonly controlMappings?: Readonly<Record<string, TemporalMap>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | ({ readonly kind: "composition" } & CompositionRead)
  | { readonly kind: "restrict"; readonly input: PictureNodeId; readonly range: TemporalRange }
  | { readonly kind: "crop"; readonly input: PictureNodeId; readonly region: SpatialRegion; readonly unclamped?: boolean }
  | { readonly kind: "remap"; readonly input: PictureNodeId; readonly mapping: SpatialMap }
  | { readonly kind: "over"; readonly inputs: readonly PictureNodeId[]; readonly isolate?: boolean }
  | { readonly kind: "composite"; readonly input: PictureNodeId; readonly opacity?: number; readonly blendMode?: PictureBlendMode }
  | {
      readonly kind: "alpha-mix";
      /** Optional background/unmasked picture; when omitted, mixes against transparent. */
      readonly input?: PictureNodeId;
      readonly effect: PictureNodeId;
      readonly matte: PictureNodeId;
      /** Optional active temporal ranges for the mix; when omitted, active over the enclosing visibility. */
      readonly ranges?: readonly TemporalRange[];
      readonly mode?: "alpha" | "luma";
      readonly invert?: boolean;
      readonly feather?: number;
      readonly featherParam?: string;
      readonly opacity?: number;
      readonly opacityParam?: string;
      readonly opacityScale?: number;
      readonly controlMappings?: Readonly<Record<string, TemporalMap>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "blur";
      readonly input: PictureNodeId;
      readonly blur: PictureBlurProgram;
      readonly controlMappings?: Readonly<Record<string, TemporalMap>>;
    }
  | {
      readonly kind: "border";
      readonly input: PictureNodeId;
      readonly border: PictureBorderProgram;
      readonly controlMappings?: Readonly<Record<string, TemporalMap>>;
    }
  | {
      readonly kind: "shadow";
      readonly input: PictureNodeId;
      readonly shadow: PictureShadowProgram;
      readonly controlMappings?: Readonly<Record<string, TemporalMap>>;
    }
  | {
      readonly kind: "dissolve";
      readonly outgoing: PictureNodeId;
      readonly incoming: PictureNodeId;
      readonly dissolve: PictureDissolveProgram;
      readonly controlMappings: Readonly<Record<string, TemporalMap>>;
    }
  | {
      readonly kind: "path-mask";
      readonly pathMask: PicturePathMaskProgram;
      readonly controlMappings: Readonly<Record<string, TemporalMap>>;
      readonly spatialDomain: LocalSpatialDomain;
    }
  | {
      readonly kind: "rgb-transfer";
      readonly input: PictureNodeId;
      readonly transfer: PictureRgbTransfer;
      readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
      readonly animatedStages?: import("@hypit/picture-program").PictureRgbTransferAnimatedStages;
      readonly evaluate?: string;
      readonly data?: unknown;
      readonly controlMappings?: Readonly<Record<string, TemporalMap>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
    }
  | {
      readonly kind: "spatial";
      readonly input: PictureNodeId;
      readonly spatial: PictureSpatialProgram;
      readonly controlMappings: Readonly<Record<string, TemporalMap>>;
    }
  | {
      readonly kind: "color-space-convert";
      readonly input: PictureNodeId;
      readonly direction: "srgb-to-linear" | "linear-to-srgb";
    }
  | {
      readonly kind: "temporal";
      readonly input: PictureNodeId;
      readonly temporal: LoweredPictureTemporalProgram;
    }
  | {
      readonly kind: "shader";
      readonly inputs: Readonly<Record<string, PictureNodeId>>;
      readonly shader: PictureShaderProgram;
      readonly controlMappings: Readonly<Record<string, TemporalMap>>;
      readonly spatialDomain?: LocalSpatialDomain;
      readonly sourceOccurrence?: string;
      readonly dependencies?: readonly PictureVisualDependency[];
    }
  | {
      readonly kind: "space-3d";
      readonly inputs: Readonly<Record<string, PictureNodeId>>;
      readonly space3d: PictureSpace3dProgram;
      readonly controlMappings: Readonly<Record<string, TemporalMap>>;
      readonly spatialDomain: LocalSpatialDomain;
    }
  | {
      readonly kind: "canvas";
      readonly visual: PictureCanvasVisual;
      readonly inputs: Readonly<Record<string, PictureNodeId>>;
      readonly controlMappings: Readonly<Record<string, TemporalMap>>;
      readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
      readonly spatialDomain?: LocalSpatialDomain;
      readonly sourceOccurrence?: string;
    };

export type NlePicturePlacementPart = {
  readonly item: string;
} & (
  | { readonly kind: "position" | "crop" | "composite" | "opacity" }
  | { readonly kind: "fit"; readonly sample: NlePictureRect }
  | { readonly kind: "process"; readonly process: string }
);

export type PictureGraph = {
  readonly nodes: Readonly<Record<PictureNodeId, PictureNode>>;
  readonly root: PictureNodeId;
  readonly occurrences: Readonly<Record<string, PictureOccurrence>>;
  readonly placements?: Readonly<Record<PictureNodeId, NlePicturePlacementPart>>;
  readonly colorSpace?: NlePictureColorSpace;
  readonly displayTransform?: import("../../types.js").NlePictureDisplayTransform;
};

export type AudioNodeId = string;
export type AudioNode =
  | ({
      readonly kind: "composition";
      readonly boundaries?: readonly ExactTemporalValue[];
    } & CompositionRead)
  | { readonly kind: "silence" }
  | { readonly kind: "use"; readonly occurrence: string }
  | { readonly kind: "restrict"; readonly input: AudioNodeId; readonly range: TemporalRange }
  | { readonly kind: "mix"; readonly inputs: readonly AudioNodeId[] }
  | {
      readonly kind: "automation";
      readonly input: AudioNodeId;
      readonly gain?: number | AudioAutomationTrack;
      readonly pan?: number | AudioAutomationTrack;
    }
  | {
      readonly kind: "apply";
      readonly filter: AudioFilterProgram["filter"];
      readonly inputs: Readonly<Record<string, AudioNodeId>>;
      readonly controlMappings: Readonly<Record<string, TemporalMap>>;
      readonly staticGain?: number;
    };

export type AudioGraph = {
  readonly nodes: Readonly<Record<AudioNodeId, AudioNode>>;
  /** The closed delivered mix of this Composition ("master" Bus output). */
  readonly root: AudioNodeId;
  readonly occurrences: Readonly<Record<string, AudioOccurrence>>;
  /** Per-Bus output nodes for this Composition (includes "master" and every declared Bus). */
  readonly buses?: Readonly<Record<string, AudioNodeId>>;
};

/** Source motion past one edge, with the cut offsets served by its current affine read. */
export type NleTransitionPictureEdgeRoom = {
  readonly duration: ExactTemporalValue;
  readonly roll?: TemporalRange;
};

export type NleTransitionPictureRoom = Readonly<Record<string, {
  readonly outgoing?: NleTransitionPictureEdgeRoom;
  readonly incoming?: NleTransitionPictureEdgeRoom;
}>>;

/** Closed invocation-local audiovisual Programme. */
export type CompilationGraph = {
  readonly id: string;
  readonly domain: LocalTemporalDomain;
  readonly pictureDomain?: LocalSpatialDomain;
  readonly picture?: PictureGraph;
  readonly audio?: AudioGraph;
  readonly transitionPictureRoom?: NleTransitionPictureRoom;
};
