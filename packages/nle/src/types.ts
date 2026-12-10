import type {
  NleAnimationMap,
  NleNumberAnimatedTrack,
  NleVec2AnimatedTrack,
} from "./animated.js";
import type { PackageSymbol } from "./implementation.js";
import type { MediaInterpretation } from "@hypit/media";
import type { ExactTemporalValue, TemporalMapPiece, TemporalRange, TemporalRate } from "@hypit/temporal/algebra";

export const nleProjectFormat = "hypit.nle-project";
export const defaultNleEditRate: TemporalRate = Object.freeze({ numerator: 30, denominator: 1 });
export const defaultNleAudioBusId = "master";

/** Unit-neutral finite Picture domain. Output pixels and background policy are not Project facts. */
export type NleCanvas = {
  readonly width: number;
  readonly height: number;
};

/** Portable project-root-relative path to any asset managed by ProjectAssetService. */
export type NleAssetReference = {
  readonly path: string;
};

export type NleMediaReference = {
  /** Portable Media Asset document path relative to the NLE Project document. */
  readonly path: string;
};

/** Package selection for a non-default interpretation of one exact mapped signal read. */
export type NlePictureReconstruction = {
  readonly using: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
};

export type NlePictureLayout = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fit: "fill" | "contain" | "cover";
  /** Horizontal transform scale about the anchor. Defaults to 1. */
  readonly scaleX?: number;
  /** Vertical transform scale about the anchor. Defaults to 1. */
  readonly scaleY?: number;
  /** Clockwise rotation of the Item frame about its anchor in the parent Composition. */
  readonly rotationDegrees?: number;
  /** Reverse the frame's local X axis before rotating it into the Composition. */
  readonly mirrored?: boolean;
  /** Normalized alignment inside the Item frame. Both default to the centre. */
  readonly contentX?: number;
  readonly contentY?: number;
  /** Normalized transform anchor inside the Item frame. Both default to 0.5 (centre). */
  readonly anchorX?: number;
  readonly anchorY?: number;
};

/** Insets in the interpreted source Picture, normalized independently on each axis. */
export type NlePictureCrop = {
  readonly left?: number;
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
};

export type NlePictureBlendMode =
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

export const nlePictureBlendModes: readonly NlePictureBlendMode[] = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten", "add", "difference", "soft-light", "hard-light",
];

export const nlePictureScalarAnimatedProperties = [
  "x", "y", "scaleX", "scaleY", "rotationDegrees", "opacity",
] as const;
export type NlePictureScalarAnimatedProperty = typeof nlePictureScalarAnimatedProperties[number];

export const nlePictureAnimatedProperties = [
  "position", "x", "y", "scale", "scaleX", "scaleY", "rotationDegrees", "opacity",
] as const;
export type NlePictureAnimatedProperty = typeof nlePictureAnimatedProperties[number];

export type NlePicturePositionTrack = NleVec2AnimatedTrack & {
  /** Automatically add path tangent heading (in degrees, clockwise from +X) to layer rotation. */
  readonly autoOrient?: boolean;
};

export type NlePictureAnimations = Readonly<
  Partial<Record<NlePictureScalarAnimatedProperty, NleNumberAnimatedTrack>> & {
    readonly position?: NlePicturePositionTrack;
    readonly scale?: NleVec2AnimatedTrack;
  }
>;

export const nleAudioAnimatedProperties = ["gain", "pan"] as const;
export type NleAudioAnimatedProperty = typeof nleAudioAnimatedProperties[number];
export type NleAudioAnimations = Readonly<Partial<Record<NleAudioAnimatedProperty, NleNumberAnimatedTrack>>>;

export const nleAudioSendAnimatedProperties = ["gain"] as const;
export type NleAudioSendAnimatedProperty = typeof nleAudioSendAnimatedProperties[number];
export type NleAudioSendAnimations = Readonly<Partial<Record<NleAudioSendAnimatedProperty, NleNumberAnimatedTrack>>>;

export type NlePictureAppearance = {
  /** Occurrence-local selection of the source Picture before fitting. */
  readonly crop?: NlePictureCrop;
  /** Base occurrence frame and placement. */
  readonly layout: NlePictureLayout;
  /** First-class layer opacity in [0, 1]. Defaults to 1. */
  readonly opacity?: number;
  /** First-class layer compositing blend mode. Defaults to "normal". */
  readonly blendMode?: NlePictureBlendMode;
  /** Optional keyframed animation tracks overriding base layout/opacity properties in item-local time. */
  readonly animations?: NlePictureAnimations;
  /** Occurrence-local Picture processing, ordered inner-to-outer. */
  readonly processes?: readonly NleProcess[];
};

export type NleMediaPictureAppearance = NlePictureAppearance & {
  readonly reconstruction?: NlePictureReconstruction;
};

export type NleAudioAppearance = {
  /** First-class linear Item gain (>= 0). Defaults to 1. */
  readonly gain?: number;
  /** First-class stereo pan in [-1, 1] (-1 left, 0 center, +1 right). Defaults to 0. */
  readonly pan?: number;
  /** Optional keyframed animation tracks overriding base gain/pan in Item-local time. */
  readonly animations?: NleAudioAnimations;
  /** Occurrence-local Audio processing, ordered inner-to-outer. */
  readonly processes?: readonly NleProcess[];
};

/** Parallel send from an Audio Track or Audio Bus into another Audio Bus within the same Composition. */
export type NleAudioSend = {
  readonly to: string;
  /** First-class linear send gain (>= 0). Defaults to 1. */
  readonly gain?: number;
  /** Optional keyframed send gain automation on the Composition clock. */
  readonly animations?: NleAudioSendAnimations;
};

/** Item-local target-to-Source coordinates. A concrete Source domain attaches during lowering. */
export type NleTimeMapping = {
  readonly pieces: readonly TemporalMapPiece[];
};

export type NleProcessControlTime =
  | (NleTimeMapping & { readonly controlDuration?: ExactTemporalValue })
  | {
      readonly edge: "start" | "end";
      readonly duration: ExactTemporalValue;
      readonly controlDuration: ExactTemporalValue;
    };

export type NleProcessScope = "item" | "track" | "bus";

export type NleProcess = {
  readonly id: string;
  readonly operator: PackageSymbol;
  readonly enabled: boolean;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parameterRefs?: readonly string[];
  /** Package-defined input names mapped to portable project Asset references. */
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  /** Optional keyframed parameter animation tracks evaluated on this Process's enclosing clock. */
  readonly animations?: NleAnimationMap;
  /** Optional item-local active window. Outside this range the Process is bypassed. */
  readonly activeRange?: TemporalRange;
  /** Optional item-local target coordinates selecting the package Operator's Control clock. Omit for static Processes. */
  readonly controlTime?: NleProcessControlTime;
};

type NleTimelineItemBase = {
  readonly id: string;
  readonly name?: string;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly enabled: boolean;
};

type NlePresentBase = NleTimelineItemBase & {
  readonly kind: "present";
  readonly sourceTime: NleTimeMapping;
};

export type NleMediaPictureItem = NlePresentBase & {
  readonly source: "media";
  readonly asset: NleMediaReference;
  readonly picture: NleMediaPictureAppearance;
  readonly audio?: never;
};

export type NleMediaAudioItem = NlePresentBase & {
  readonly source: "media";
  readonly asset: NleMediaReference;
  readonly picture?: never;
  readonly audio: NleAudioAppearance;
};

export type NleMediaItem = NleMediaPictureItem | NleMediaAudioItem;

/** A fixed read of one sampled video frame, held throughout the occurrence. */
export type NleMediaFrameItem = NlePresentBase & {
  readonly source: "media-frame";
  readonly asset: NleMediaReference;
  readonly picture: NleMediaPictureAppearance;
  readonly audio?: never;
};

export type NleComponentItem = NlePresentBase & {
  readonly source: "component";
  readonly picture: NlePictureAppearance;
  readonly audio?: never;
  readonly component: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parameterRefs?: readonly string[];
  /** Package-defined input names mapped to portable project Asset references. */
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  /** Optional keyframed Component parameter tracks in Item-local time. */
  readonly animations?: NleAnimationMap;
  /** Optional source-side logical extent declared before crop and layout fitting. */
  readonly sourceSize?: NleCanvas;
  /** Optional source-side clock duration declared before sourceTime remapping. */
  readonly sourceDuration?: ExactTemporalValue;
};

export type NleParameterGroup = {
  readonly id: string;
  readonly keys: readonly string[];
};

export type NleParameterRecord = {
  readonly id: string;
  readonly name: string;
  /** Whether this record targets a Component (default) or an Operator (Process/Adjust). */
  readonly target?: "component" | "operator";
  readonly component: PackageSymbol;
  readonly group: string;
  readonly parameters: Readonly<Record<string, unknown>>;
};

/** One occurrence of another Composition definition owned by the same NLE Project. */
type NleCompositionItemBase = NlePresentBase & {
  readonly source: "composition";
  readonly composition: string;
  /** Visible origin and full extent of the clock on which sourceTime was authored. */
  readonly sourceWindow?: {
    readonly start: ExactTemporalValue;
    readonly duration: ExactTemporalValue;
    /** Boundaries between the original source clock and independent outward extensions. */
    readonly boundaries?: readonly ExactTemporalValue[];
  };
};

export type NleCompositionPictureItem = NleCompositionItemBase & {
  readonly picture: NlePictureAppearance;
  readonly audio?: never;
};

export type NleCompositionAudioItem = NleCompositionItemBase & {
  readonly picture?: never;
  readonly audio: NleAudioAppearance;
};

export type NleCompositionItem = NleCompositionPictureItem | NleCompositionAudioItem;

export type NlePresentItem = NleMediaItem | NleMediaFrameItem | NleComponentItem | NleCompositionItem;

/** Programme-scoped Picture processing over the Picture accumulated below this Track position. */
export type NleOperatorAdjustItem = NleTimelineItemBase & Omit<NleProcess, "activeRange"> & {
  readonly kind: "adjust";
};

export type NleAdjustItem = NleOperatorAdjustItem;

export type NleItem = NlePresentItem | NleAdjustItem;

export type NleAdjustTrackRole = "filter" | "effect";
const componentTrackRoles = ["component", "text", "subtitle", "sticker", "shape"] as const;
export type NleComponentTrackRole = typeof componentTrackRoles[number];
export type NlePictureTrackRole = "picture" | NleComponentTrackRole | NleAdjustTrackRole;
export type NleTrackRole = NlePictureTrackRole | "audio";

export function isNleComponentTrackRole(value: unknown): value is NleComponentTrackRole {
  return componentTrackRoles.some(role => role === value);
}

/** Picture Tracks carry Media, Media frames and nested Compositions. */
export function acceptsNleMediaTrackRole(role: NleTrackRole): boolean {
  return role === "picture";
}

/** Non-text visual Component Tracks: `component` uses 62px filmstrip cards, `sticker` and `shape` use 36px stamp bars. */
export function isNleVisualComponentTrackRole(role: NleTrackRole): boolean {
  return role === "component" || role === "sticker" || role === "shape";
}

type NleTrackBase = {
  readonly id: string;
  /** User-authored label; an unnamed Track is presented by its role in the reader's locale. */
  readonly name?: string;
  readonly enabled: boolean;
  /** Picture Tracks and their Items are ordered back-to-front; Audio Tracks are ordered top-to-bottom. */
  readonly items: readonly NleItem[];
};

export type NlePictureTrack = NleTrackBase & {
  readonly kind: "picture";
  readonly role: NlePictureTrackRole;
};

export type NleAudioTrack = NleTrackBase & {
  readonly kind: "audio";
  readonly role: "audio";
  /** Primary Audio Bus receiving this Track's summed signal. Defaults to "master". */
  readonly audioBus?: string;
  /** First-class linear Track fader gain (>= 0). Defaults to 1. */
  readonly gain?: number;
  /** First-class stereo pan in [-1, 1] (-1 left, 0 center, +1 right). Defaults to 0. */
  readonly pan?: number;
  /** Optional keyframed Track gain/pan automation on the Composition clock. */
  readonly animations?: NleAudioAnimations;
  /** Optional parallel sends into other declared Audio Buses in this Composition. */
  readonly sends?: readonly NleAudioSend[];
  /** Ordered Audio Processes evaluated over this Track's summed signal before fader and routing. */
  readonly processes?: readonly NleProcess[];
};

export type NleTrack = NlePictureTrack | NleAudioTrack;

/** Audio Operator applied to a named Audio Bus, optionally modulated by auxiliary Bus inputs (e.g. sidechain). */
export type NleAudioBusProcess = NleProcess & {
  /** Auxiliary Bus IDs mapped by operator input port name (e.g. `{ sidechain: "dialogue" }`). */
  readonly busInputs?: Readonly<Record<string, string>>;
};

/**
 * Composition-local Audio mixing bus. Non-master buses route to `output` (defaulting to "master");
 * every Composition outputs one closed mixed Audio signal from "master".
 */
export type NleAudioBus = {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  /** Bus that absorbs this processed signal in this Composition. Defaults to "master" for non-master buses; forbidden on "master". */
  readonly output?: string;
  /** First-class linear bus fader gain (>= 0). Defaults to 1. */
  readonly gain?: number;
  /** First-class stereo pan in [-1, 1] (-1 left, 0 center, +1 right). Defaults to 0. */
  readonly pan?: number;
  /** Optional keyframed Bus gain/pan automation on the Composition clock. */
  readonly animations?: NleAudioAnimations;
  /** Optional parallel sends into other declared Audio Buses in this Composition. */
  readonly sends?: readonly NleAudioSend[];
  /** Ordered Audio Processes evaluated over this Bus's summed signal. */
  readonly processes?: readonly NleAudioBusProcess[];
};

/** Picture or Audio handoff centered on the common boundary of two adjacent Items on the same Track. */
export type NleTransition = {
  readonly id: string;
  readonly name?: string;
  /** Whether this Transition is active during evaluation. Defaults to true. */
  readonly enabled?: boolean;
  readonly outgoing: string;
  readonly incoming: string;
  readonly duration: ExactTemporalValue;
  readonly operator: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parameterRefs?: readonly string[];
  /** Package-defined input names mapped to portable project Asset references. */
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  /** Optional keyframed Transition parameter tracks in Transition-local time. */
  readonly animations?: NleAnimationMap;
};

export type NleMatteMode = "alpha" | "luma";

/** Picture Present or Adjust target, weighted by a Picture Present sampled only as a source. */
export type NleMatte = {
  readonly id: string;
  readonly content: string;
  readonly matte: string;
  readonly mode?: NleMatteMode;
  readonly invert?: boolean;
  readonly enabled?: boolean;
};

/** Composition-local membership for linked Item movement. */
export type NleEditGroup = {
  readonly id: string;
  readonly items: readonly string[];
};

export type NleComposition = {
  readonly id: string;
  readonly name: string;
  readonly canvas: NleCanvas;
  readonly tracks: readonly NleTrack[];
  /** Optional Audio mixing buses forming an acyclic DAG rooted at "master". */
  readonly audioBuses?: readonly NleAudioBus[];
  readonly transitions: readonly NleTransition[];
  readonly mattes: readonly NleMatte[];
  readonly groups: readonly NleEditGroup[];
};

export type NleProject = {
  readonly format: typeof nleProjectFormat;
  readonly id: string;
  readonly name: string;
  /** Default preview, lowering and delivery entry. */
  readonly rootComposition: string;
  /** Frame grid for addressing edits and sampling the editor preview. Item times remain exact. */
  readonly editRate: TemporalRate;
  /** Document-wide named parameter groups. */
  readonly parameterRecords?: readonly NleParameterRecord[];
  readonly compositions: readonly NleComposition[];
};

/** File-persistent Media facts accepted by the pure materialization planner. */
export type NleMediaInterpretation = MediaInterpretation;
