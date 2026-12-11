import type {
  NleAnimatedPath,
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
  /** Pitch rotation (degrees) around the local horizontal +X axis about the anchor. Defaults to 0. */
  readonly rotationX?: number;
  /** Yaw rotation (degrees) around the local vertical +Y axis about the anchor. Defaults to 0. */
  readonly rotationY?: number;
  /** Clockwise roll rotation (degrees) around the +Z axis about the anchor in the parent Composition. Defaults to 0. */
  readonly rotationZ?: number;
  /** Perspective camera distance in logical pixels centered at the layer anchor. Defaults to 1200. */
  readonly perspective?: number;
  /** Whether the layer remains visible when rotated past 90° away from the viewer. Defaults to true. */
  readonly backfaceVisible?: boolean;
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
  | "hard-light"
  | "hue"
  | "saturation"
  | "color"
  | "luminosity"
  | "source-atop"
  | "stencil-alpha"
  | "silhouette-alpha"
  | "stencil-luma"
  | "silhouette-luma";

export const nlePictureBlendModes: readonly NlePictureBlendMode[] = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten", "add", "difference", "soft-light", "hard-light",
  "hue", "saturation", "color", "luminosity",
  "source-atop", "stencil-alpha", "silhouette-alpha", "stencil-luma", "silhouette-luma",
];

export const nlePictureScalarAnimatedProperties = [
  "x", "y", "scaleX", "scaleY", "rotationX", "rotationY", "rotationZ", "perspective", "opacity",
] as const;
export type NlePictureScalarAnimatedProperty = typeof nlePictureScalarAnimatedProperties[number];

export const nlePictureAnimatedProperties = [
  "position", "x", "y", "scale", "scaleX", "scaleY", "rotationX", "rotationY", "rotationZ", "perspective", "opacity",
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
  readonly processes?: readonly NlePictureProcess[];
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

export type NlePathEffectMaskMode = "add" | "subtract" | "intersect";
export const nlePathEffectMaskModes: readonly NlePathEffectMaskMode[] = ["add", "subtract", "intersect"];

export type NlePathEffectMaskEntry = {
  readonly id: string;
  readonly mode?: NlePathEffectMaskMode;
  readonly path: NleAnimatedPath;
  /** Per-path opacity in [0, 1]. Defaults to 1. */
  readonly opacity?: number;
  readonly invert?: boolean;
};

export type NlePathEffectMask = {
  readonly kind: "path";
  readonly paths: readonly NlePathEffectMaskEntry[];
  /** Gaussian feather radius in logical pixels (>= 0). Defaults to 0. */
  readonly feather?: number;
  /** Signed mask expansion in logical pixels. Defaults to 0. */
  readonly expansion?: number;
  /** Overall mask opacity in [0, 1]. Defaults to 1. */
  readonly opacity?: number;
  readonly invert?: boolean;
  /** Keyframed mask tracks (`paths.<id>.path`, `paths.<id>.opacity`, `feather`, `expansion`, `opacity`). */
  readonly animations?: NleAnimationMap;
};

export type NleEffectMaskChannel = "alpha" | "luma";
export const nleEffectMaskChannels: readonly NleEffectMaskChannel[] = ["alpha", "luma"];

export type NleEffectMaskFit = "fill" | "contain" | "cover";
export type NleEffectMaskTimingMode = "sync" | "loop" | "hold";
export const nleEffectMaskTimingModes: readonly NleEffectMaskTimingMode[] = ["sync", "loop", "hold"];

export type NleMediaEffectMaskTiming = {
  readonly mode?: NleEffectMaskTimingMode;
  readonly speed?: number;
};

export type NleMediaEffectMask = {
  readonly kind: "media";
  readonly asset: NleMediaReference;
  readonly channel?: NleEffectMaskChannel;
  /** Gaussian feather radius in logical pixels (>= 0). Defaults to 0. */
  readonly feather?: number;
  /** Overall mask opacity in [0, 1]. Defaults to 1. */
  readonly opacity?: number;
  readonly invert?: boolean;
  readonly fit?: NleEffectMaskFit;
  readonly timing?: NleMediaEffectMaskTiming;
  /** Keyframed mask tracks (`feather`, `opacity`). */
  readonly animations?: NleAnimationMap;
};

/** Self-contained Picture selection mask (Power Window) attached to a Picture Process or Adjust Item. */
export type NleEffectMask = NlePathEffectMask | NleMediaEffectMask;

export type NleOperatorCallBase = {
  readonly id: string;
  readonly operator: PackageSymbol;
  readonly enabled: boolean;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parameterRefs?: readonly string[];
  /** Package-defined input names mapped to portable project Asset references. */
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  /** Optional keyframed parameter animation tracks evaluated on this Operator's enclosing clock. */
  readonly animations?: NleAnimationMap;
  /** Optional target coordinates selecting the package Operator's Control clock. Omit for static Operators. */
  readonly controlTime?: NleProcessControlTime;
};

/** Picture Operator Process attached to a Picture Present (item-local clock + optional Power Window mask). */
export type NlePictureProcess = NleOperatorCallBase & {
  /** Optional self-contained Picture selection mask (Power Window). */
  readonly mask?: NleEffectMask;
  /** Optional item-local active window. Outside this range the Process is bypassed. */
  readonly activeRange?: TemporalRange;
};

/** Audio Operator Process attached to an Audio Present (item-local clock). */
export type NleAudioItemProcess = NleOperatorCallBase & {
  /** Optional item-local active window. Outside this range the Process is bypassed. */
  readonly activeRange?: TemporalRange;
};

/** Audio Operator Process attached to an Audio Track (Composition clock). */
export type NleAudioTrackProcess = NleOperatorCallBase & {
  /** Optional Composition-clock active window. Outside this range the Process is bypassed. */
  readonly activeRange?: TemporalRange;
};

/** Audio Operator Process attached to an Audio Bus, optionally modulated by auxiliary Bus inputs (e.g. sidechain). */
export type NleAudioBusProcess = NleAudioTrackProcess & {
  /** Auxiliary Bus IDs mapped by operator input port name (e.g. `{ sidechain: "dialogue" }`). */
  readonly busInputs?: Readonly<Record<string, string>>;
};

export type NleAudioProcess = NleAudioItemProcess | NleAudioTrackProcess | NleAudioBusProcess;
export type NleProcess = NlePictureProcess | NleAudioProcess;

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

/** Visible origin and full extent of the clock on which a nested Composition's sourceTime was authored. */
export type NleCompositionSourceWindow = {
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  /** Boundaries between the original source clock and independent outward extensions. */
  readonly boundaries?: readonly ExactTemporalValue[];
};

export type NleMediaPictureItem = NlePresentBase & {
  readonly source: "media";
  readonly asset: NleMediaReference;
  readonly reconstruction?: NlePictureReconstruction;
  readonly picture: NlePictureAppearance;
};

/** A fixed read of one sampled video frame, held throughout the occurrence. */
export type NleMediaFrameItem = NlePresentBase & {
  readonly source: "media-frame";
  readonly asset: NleMediaReference;
  readonly reconstruction?: NlePictureReconstruction;
  readonly picture: NlePictureAppearance;
};

export type NleComponentItem = NlePresentBase & {
  readonly source: "component";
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
  readonly picture: NlePictureAppearance;
};

export type NleCompositionPictureItem = NlePresentBase & {
  readonly source: "composition";
  readonly composition: string;
  readonly sourceWindow?: NleCompositionSourceWindow;
  readonly picture: NlePictureAppearance;
};

export type NlePicturePresentItem =
  | NleMediaPictureItem
  | NleMediaFrameItem
  | NleComponentItem
  | NleCompositionPictureItem;

/** Programme-scoped Picture processing over the Picture accumulated below this Track position. */
export type NleOperatorAdjustItem = NleTimelineItemBase & NleOperatorCallBase & {
  readonly kind: "adjust";
  readonly mask?: NleEffectMask;
};

export type NleAdjustItem = NleOperatorAdjustItem;
export type NlePictureItem = NlePicturePresentItem | NleAdjustItem;

/** Common mixing fields owned directly by an Audio Present (item-local clock). */
export type NleAudioItemAppearance = {
  /** First-class linear Item gain (>= 0). Defaults to 1. */
  readonly gain?: number;
  /** First-class stereo pan in [-1, 1] (-1 left, 0 center, +1 right). Defaults to 0. */
  readonly pan?: number;
  /** Optional keyframed animation tracks overriding base gain/pan in Item-local time. */
  readonly animations?: NleAudioAnimations;
  /** Occurrence-local Audio processing, ordered inner-to-outer. */
  readonly processes?: readonly NleAudioItemProcess[];
};

export type NleMediaAudioItem = NlePresentBase & NleAudioItemAppearance & {
  readonly source: "media";
  readonly asset: NleMediaReference;
  /** Optional explicit container audio stream index from the Media Asset's `audioStreams`. Defaults to the asset's selected `audio` stream. */
  readonly audioStream?: number;
};

export type NleCompositionAudioItem = NlePresentBase & NleAudioItemAppearance & {
  readonly source: "composition";
  readonly composition: string;
  readonly sourceWindow?: NleCompositionSourceWindow;
};

export type NleAudioItem = NleMediaAudioItem | NleCompositionAudioItem;

export type NleMediaItem = NleMediaPictureItem | NleMediaAudioItem;
export type NleCompositionItem = NleCompositionPictureItem | NleCompositionAudioItem;
export type NlePresentItem = NlePicturePresentItem | NleAudioItem;
export type NleItem = NlePictureItem | NleAudioItem;

export type NleParameterGroup = {
  readonly id: string;
  readonly keys: readonly string[];
};

export type NleParameterRecord = {
  readonly id: string;
  readonly name: string;
  /** Whether this record targets a Component (default) or an Operator (Process/Adjust/Transition). */
  readonly target?: "component" | "operator";
  readonly component: PackageSymbol;
  readonly group: string;
  readonly parameters: Readonly<Record<string, unknown>>;
};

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

export type NlePictureTrack = {
  readonly id: string;
  /** User-authored label; an unnamed Track is presented by its role in the reader's locale. */
  readonly name?: string;
  readonly role: NlePictureTrackRole;
  readonly enabled: boolean;
  /** Picture Items on this Track. Track order within `composition.picture.tracks` defines back-to-front Z-order. */
  readonly items: readonly NlePictureItem[];
};

export type NleAudioTrack = {
  readonly id: string;
  /** User-authored label; an unnamed Track is presented as an Audio Track in the reader's locale. */
  readonly name?: string;
  readonly enabled: boolean;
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
  readonly processes?: readonly NleAudioTrackProcess[];
  readonly items: readonly NleAudioItem[];
};

export type NleTrack = NlePictureTrack | NleAudioTrack;

export function isNlePictureTrack(track: NleTrack): track is NlePictureTrack {
  return "role" in track;
}

export function isNleAudioTrack(track: NleTrack): track is NleAudioTrack {
  return !("role" in track);
}

export function isNlePictureItem(item: NleItem): item is NlePictureItem {
  return item.kind === "adjust" || "picture" in item;
}

export function isNleAudioItem(item: NleItem): item is NleAudioItem {
  return item.kind === "present" && !("picture" in item);
}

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

/** Open-operator Picture Transition centered on the common cut of two adjacent Picture Presents on one Picture Track. */
export type NlePictureTransition = {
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

export const nleAudioCrossfadeCurves = ["equal-power", "linear"] as const;
export type NleAudioCrossfadeCurve = typeof nleAudioCrossfadeCurves[number];

/** First-class acoustic Crossfade centered on the common cut of two adjacent Audio Presents on one Audio Track. */
export type NleAudioCrossfade = {
  readonly id: string;
  /** Whether this Crossfade is active during evaluation. Defaults to true. */
  readonly enabled?: boolean;
  readonly outgoing: string;
  readonly incoming: string;
  readonly duration: ExactTemporalValue;
  /** Acoustic fade curve. Defaults to "equal-power". */
  readonly curve?: NleAudioCrossfadeCurve;
};

/** Composition-local membership for linked Item movement (including cross-medium AV pairing). */
export type NleEditGroup = {
  readonly id: string;
  readonly items: readonly string[];
};

export type NlePictureComposition = {
  readonly canvas: NleCanvas;
  /** Picture Tracks ordered back-to-front (Z-order). */
  readonly tracks: readonly NlePictureTrack[];
  readonly transitions: readonly NlePictureTransition[];
};

export type NleAudioComposition = {
  /** Audio Tracks mixed linearly into declared Audio Buses (array order is presentation order only). */
  readonly tracks: readonly NleAudioTrack[];
  /** Composition-local Audio mixing buses forming an acyclic DAG rooted at "master". */
  readonly buses: readonly NleAudioBus[];
  readonly crossfades: readonly NleAudioCrossfade[];
};

export type NleComposition = {
  readonly id: string;
  readonly name: string;
  readonly picture: NlePictureComposition;
  readonly audio: NleAudioComposition;
  readonly groups: readonly NleEditGroup[];
};

export type NleProject = {
  readonly format: typeof nleProjectFormat;
  readonly id: string;
  readonly name: string;
  readonly rootComposition: string;
  readonly editRate: TemporalRate;
  readonly parameterRecords?: readonly NleParameterRecord[];
  readonly compositions: readonly NleComposition[];
};

export type NleMediaInterpretation = MediaInterpretation;
