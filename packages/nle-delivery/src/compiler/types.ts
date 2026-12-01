import type { AudioFilterProgram } from "@hypit/audio-program";
import type { HtmlComponentFrameSize, HtmlPictureReconstruction, HtmlRgbTransfer, HtmlVisual } from "@hypit/html-program";
import type { ResolvedMedia } from "@hypit/media";
import type { NleLayoutSource, NlePictureRect } from "@hypit/nle";
import type {
  ExactTemporalValue,
  LocalTemporalDomain,
  TemporalMap,
  TemporalRange,
} from "@hypit/temporal/algebra";
import type { LocalSpatialDomain, SpatialMap, SpatialRegion } from "./spatial.js";

export type SourceContent =
  | { readonly kind: "media"; readonly media: ResolvedMedia }
  | { readonly kind: "visual"; readonly visual: HtmlVisual };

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
  readonly component?: {
    readonly itemDuration: ExactTemporalValue;
    readonly clock?: TemporalMap;
    readonly frame: HtmlComponentFrameSize;
    readonly layout?: PictureLayoutRead;
  };
} & (
  | { readonly kind: "constant" }
  | { readonly kind: "signal"; readonly mapping: TemporalMap; readonly reconstruction?: HtmlPictureReconstruction }
);

export type OccurrencePlacement = {
  readonly parent: LocalTemporalDomain;
  readonly start: ExactTemporalValue;
  readonly active: TemporalRange;
};

export type Occurrence = {
  readonly id: string;
  readonly content: SourceContent;
  readonly domain: LocalTemporalDomain;
  readonly placement: OccurrencePlacement;
  readonly picture?: PictureRead;
  readonly audio?: TemporalMap;
};

export type PictureLayoutRead = { readonly source: NleLayoutSource; readonly mapping: TemporalMap };
export type CompositionRead = {
  readonly child: CompilationGraph;
  readonly start: ExactTemporalValue;
  readonly mapping: TemporalMap;
};
export type PictureNodeId = string;
export type PictureNode =
  | { readonly kind: "transparent"; readonly spatialDomain: LocalSpatialDomain }
  | { readonly kind: "use"; readonly occurrence: string }
  | ({ readonly kind: "composition" } & CompositionRead)
  | { readonly kind: "restrict"; readonly input: PictureNodeId; readonly range: TemporalRange }
  | { readonly kind: "crop"; readonly input: PictureNodeId; readonly region: SpatialRegion }
  | ({ readonly input: PictureNodeId; readonly target: LocalSpatialDomain; readonly read: PictureLayoutRead }
      & ({ readonly kind: "layout-fit"; readonly sample: NlePictureRect } | { readonly kind: "layout-place" }))
  | { readonly kind: "remap"; readonly input: PictureNodeId; readonly mapping: SpatialMap }
  | { readonly kind: "over"; readonly inputs: readonly PictureNodeId[] }
  | { readonly kind: "alpha-mask"; readonly content: PictureNodeId; readonly matte: PictureNodeId }
  | { readonly kind: "alpha-mix"; readonly input: PictureNodeId; readonly effect: PictureNodeId;
      readonly matte: PictureNodeId; readonly ranges: readonly TemporalRange[] }
  | { readonly kind: "rgb-transfer"; readonly input: PictureNodeId; readonly transfer: HtmlRgbTransfer }
  | {
      readonly kind: "apply";
      readonly visual: HtmlVisual;
      readonly inputs: Readonly<Record<string, PictureNodeId>>;
      readonly controlMappings: Readonly<Record<string, TemporalMap>>;
    };

export type NlePicturePlacementPart = {
  readonly item: string;
} & (
  | { readonly kind: "position" | "bounds" }
  | { readonly kind: "fit"; readonly sample: NlePictureRect }
);

export type PictureGraph = {
  readonly nodes: Readonly<Record<PictureNodeId, PictureNode>>;
  readonly root: PictureNodeId;
  readonly placements?: Readonly<Record<PictureNodeId, NlePicturePlacementPart>>;
};

export type AudioNodeId = string;
export type AudioNode =
  | ({ readonly kind: "composition"; readonly boundaries?: readonly ExactTemporalValue[] } & CompositionRead)
  | { readonly kind: "silence" }
  | { readonly kind: "use"; readonly occurrence: string }
  | { readonly kind: "restrict"; readonly input: AudioNodeId; readonly range: TemporalRange }
  | { readonly kind: "mix"; readonly inputs: readonly AudioNodeId[] }
  | {
      readonly kind: "apply";
      readonly filter: AudioFilterProgram["filter"];
      readonly input: AudioNodeId;
      readonly controlMappings: Readonly<Record<string, TemporalMap>>;
    };

export type AudioGraph = {
  readonly nodes: Readonly<Record<AudioNodeId, AudioNode>>;
  readonly root: AudioNodeId;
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
  readonly occurrences: Readonly<Record<string, Occurrence>>;
  readonly picture?: PictureGraph;
  readonly audio?: AudioGraph;
  readonly transitionPictureRoom?: NleTransitionPictureRoom;
};
