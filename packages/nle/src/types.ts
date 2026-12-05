import type { NleAnimatedTrack } from "./animated.js";
import type { NleGrade } from "./grade.js";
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

export const nlePictureAnimatedProperties = [
  "x", "y", "width", "height", "rotationDegrees", "opacity",
] as const;
export type NlePictureAnimatedProperty = typeof nlePictureAnimatedProperties[number];

export type NlePictureAnimations = Readonly<Partial<Record<NlePictureAnimatedProperty, NleAnimatedTrack>>>;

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
  /** First-class grade of the fitted Picture, applied before its Processes. */
  readonly grade?: NleGrade;
  /** Occurrence-local Picture processing, ordered inner-to-outer. */
  readonly processes?: readonly NleProcess[];
};

export type NleMediaPictureAppearance = NlePictureAppearance & {
  readonly reconstruction?: NlePictureReconstruction;
};

export type NleAudioAppearance = {
  /**
   * Audio Bus receiving this occurrence, overriding the Track's audioBus. A Composition Present routes the nested
   * `master` stem here; its named stems keep their own Bus IDs.
   */
  readonly bus?: string;
  /** Occurrence-local Audio processing, ordered inner-to-outer. */
  readonly processes?: readonly NleProcess[];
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

export type NleProcess = {
  readonly id: string;
  readonly operator: PackageSymbol;
  readonly enabled: boolean;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parameterRefs?: readonly string[];
  /** Package-defined input names mapped to portable project Media Asset references. */
  readonly media?: Readonly<Record<string, NleMediaReference>>;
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
  readonly picture?: NlePictureAppearance;
  readonly audio?: NleAudioAppearance;
};

export type NleMediaItem = NlePresentBase & {
  readonly source: "media";
  readonly picture?: NleMediaPictureAppearance;
  readonly asset: NleMediaReference;
};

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
  /** Package-defined input names mapped to portable project Media Asset references. */
  readonly media?: Readonly<Record<string, NleMediaReference>>;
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
export type NleCompositionItem = NlePresentBase & {
  readonly source: "composition";
  readonly composition: string;
  /** Visible origin and full extent of the clock on which sourceTime was authored. */
  readonly sourceWindow?: {
    readonly start: ExactTemporalValue;
    readonly duration: ExactTemporalValue;
    /** Boundaries between the original source clock and independent outward extensions. */
    readonly boundaries?: readonly ExactTemporalValue[];
  };
  readonly picture: NlePictureAppearance;
  readonly audio: NleAudioAppearance;
};

export type NlePresentItem = NleMediaItem | NleMediaFrameItem | NleComponentItem | NleCompositionItem;

/** Programme-scoped Picture processing over the Picture accumulated below this Track position. */
export type NleAdjustItem = NleGradeAdjustItem | NleOperatorAdjustItem;

/** Applies a first-class grade to the Picture below. */
export type NleGradeAdjustItem = NleTimelineItemBase & {
  readonly kind: "adjust";
  readonly grade: NleGrade;
  readonly operator?: never;
  readonly parameters?: never;
  readonly parameterRefs?: never;
  readonly media?: never;
  readonly controlTime?: never;
};

/** Applies one package Operator to the Picture below. */
export type NleOperatorAdjustItem = NleTimelineItemBase & Omit<NleProcess, "activeRange"> & {
  readonly kind: "adjust";
  readonly grade?: never;
};

export type NleItem = NlePresentItem | NleAdjustItem;

export type NleAdjustTrackRole = "filter" | "adjustment" | "effect";
const componentTrackRoles = ["picture", "text", "subtitle", "sticker", "shape", "effect"] as const;
export type NleComponentTrackRole = typeof componentTrackRoles[number];
export type NleTrackRole = NleComponentTrackRole | "audio" | NleAdjustTrackRole;

export function isNleComponentTrackRole(value: unknown): value is NleComponentTrackRole {
  return componentTrackRoles.some(role => role === value);
}

/** Picture and sticker Tracks carry Media, Media frames and nested Compositions. */
export function acceptsNleMediaTrackRole(role: NleTrackRole): boolean {
  return role === "picture" || role === "sticker";
}

export type NleTrack = {
  readonly id: string;
  /** User-authored label; an unnamed Track is presented by its role in the reader's locale. */
  readonly name?: string;
  readonly kind: "picture" | "audio";
  readonly role: NleTrackRole;
  readonly pictureEnabled: boolean;
  readonly audioEnabled: boolean;
  /** Audio Bus receiving the Presents on this Track. Defaults to "master". */
  readonly audioBus?: string;
  /** Picture Tracks and their Items are ordered back-to-front. */
  readonly items: readonly NleItem[];
};

/** Audio Operator applied to a named Audio Bus, optionally modulated by auxiliary Bus inputs (e.g. sidechain). */
export type NleAudioBusProcess = NleProcess & {
  /** Auxiliary Bus IDs mapped by operator input port name (e.g. `{ sidechain: "dialogue" }`). */
  readonly busInputs?: Readonly<Record<string, string>>;
};

/**
 * This Composition's processing of one Project-wide Audio Bus. Each Composition outputs one stem per Bus; a nested
 * Composition's stems join the same Bus IDs in its parent, and delivery sums the root Composition's stems.
 */
export type NleAudioBus = {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  /** Bus that absorbs this processed stem in this Composition. Omitted, the stem leaves the Composition as its own. */
  readonly output?: string;
  /** First-class linear bus fader gain (>= 0). Defaults to 1. */
  readonly gain?: number;
  /** Ordered Audio Processes evaluated over this Bus's summed signal. */
  readonly processes?: readonly NleAudioBusProcess[];
};

/** Picture or Audio handoff centered on the common boundary of two adjacent Items. */
export type NleTransition = {
  readonly id: string;
  readonly name?: string;
  /** Medium processed by this Transition. Defaults to "picture". */
  readonly medium?: "picture" | "audio";
  readonly outgoing: string;
  readonly incoming: string;
  readonly duration: ExactTemporalValue;
  readonly operator: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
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
