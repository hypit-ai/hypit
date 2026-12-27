import type {
  NleAnimatedPath,
  NleAnimationMap,
  NleKeyframeAnimatedTrack,
  NleNumberAnimatedTrack,
  NleVec2AnimatedTrack,
  NleVec3AnimatedTrack,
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

export type NlePictureFit = "fill" | "contain" | "cover";

/** Normalized source insets in `[0, 1)` on each edge (`cropLeft + cropRight < 1`, `cropTop + cropBottom < 1`). */
export type NlePictureCropInsets = {
  readonly cropLeft?: number;
  readonly cropTop?: number;
  readonly cropRight?: number;
  readonly cropBottom?: number;
};

/** Stage-1 framing of a Picture Present before `processes[]`: source crop, fit, alignment focus, and local frame extent `[0, width] x [0, height]`. */
export type NlePictureFrame = NlePictureCropInsets & {
  readonly width: number;
  readonly height: number;
  readonly fit: NlePictureFit;
  /** Normalized alignment inside the Item frame in `[0, 1]`. Both default to 0.5 (centre). */
  readonly contentX?: number;
  readonly contentY?: number;
};

/** Stage-3 placement & 2.5D/3D pose of a Picture Present after `processes[]`. Omitted when identity (`x=0, y=0, ...`). */
export type NlePictureTransform = {
  /** Frame top-left X in parent Composition coordinates. Defaults to 0. */
  readonly x?: number;
  /** Frame top-left Y in parent Composition coordinates. Defaults to 0. */
  readonly y?: number;
  /** Depth coordinate in logical pixels (+Z points toward viewer). Defaults to 0. */
  readonly z?: number;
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
  /** Reverse the frame's local X axis before rotating it into the Composition. Defaults to false. */
  readonly mirrored?: boolean;
  /** Normalized transform anchor inside the Item frame. Both default to 0.5 (centre). */
  readonly anchorX?: number;
  readonly anchorY?: number;
  /** Optional Composition-local Null Rig Track ID providing a parent SE(3) transform chain. */
  readonly parent?: string;
};

/** Combined Stage-1 framing and optional Stage-3 spatial transform for placing a Picture Present. */
export type NlePicturePlacement = {
  readonly frame: NlePictureFrame;
  readonly transform?: NlePictureTransform;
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
  "x", "y", "z",
  "width", "height",
  "contentX", "contentY",
  "cropLeft", "cropTop", "cropRight", "cropBottom",
  "anchorX", "anchorY",
  "scaleX", "scaleY",
  "rotationX", "rotationY", "rotationZ", "perspective", "opacity",
] as const;
export type NlePictureScalarAnimatedProperty = typeof nlePictureScalarAnimatedProperties[number];

export const nlePictureAnimatedProperties = [
  "position", "x", "y", "z",
  "size", "width", "height",
  "content", "contentX", "contentY",
  "cropLeft", "cropTop", "cropRight", "cropBottom",
  "anchor", "anchorX", "anchorY",
  "scale", "scaleX", "scaleY",
  "rotationX", "rotationY", "rotationZ", "perspective", "opacity",
] as const;
export type NlePictureAnimatedProperty = typeof nlePictureAnimatedProperties[number];

export type NlePicturePositionTrack = (NleVec2AnimatedTrack | NleVec3AnimatedTrack) & {
  /** Automatically add path tangent heading (in degrees, clockwise from +X) to layer rotation. */
  readonly autoOrient?: boolean;
};

export const nleRigScalarAnimatedProperties = [
  "x", "y", "z", "scaleX", "scaleY", "scaleZ", "rotationX", "rotationY", "rotationZ",
] as const;
export type NleRigScalarAnimatedProperty = typeof nleRigScalarAnimatedProperties[number];

export const nleRigAnimatedProperties = [
  "position", "x", "y", "z", "scale", "scaleX", "scaleY", "scaleZ", "rotationX", "rotationY", "rotationZ",
] as const;
export type NleRigAnimatedProperty = typeof nleRigAnimatedProperties[number];

export type NleRigAnimations = Readonly<
  Partial<Record<NleRigScalarAnimatedProperty, NleNumberAnimatedTrack>> & {
    readonly position?: NlePicturePositionTrack;
    readonly scale?: NleVec2AnimatedTrack | NleVec3AnimatedTrack;
  }
>;

export const nleStackAnimatedProperties = [
  ...nleRigAnimatedProperties, "perspective", "opacity",
] as const;
export type NleStackAnimatedProperty = typeof nleStackAnimatedProperties[number];

export type NleStackAnimations = Readonly<
  NleRigAnimations & {
    readonly perspective?: NleNumberAnimatedTrack;
    readonly opacity?: NleNumberAnimatedTrack;
  }
>;

/** Coaxial SE(3) + scale + optional perspective transform authored on a `<stack>` container. Omitted when identity. */
export type NlePictureStackTransform = Omit<NlePictureRigTransform, "x" | "y"> & {
  /** Horizontal translation in logical pixels. Defaults to 0. */
  readonly x?: number;
  /** Vertical translation in logical pixels. Defaults to 0. */
  readonly y?: number;
  /** Perspective distance (logical pixels) for 2.5D projection. Defaults to 1200. */
  readonly perspective?: number;
};

/** Optional explicit rectangular viewport clip in Stack-local coordinates, completely decoupled from `isolate`. */
export type NlePictureClipRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** Pure SE(3) + scale Null transform authored on a Composition-local `<rig>` Track. */
export type NlePictureRigTransform = {
  readonly x: number;
  readonly y: number;
  /** Depth coordinate in logical pixels (+Z toward viewer). Defaults to 0. */
  readonly z?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly scaleZ?: number;
  readonly rotationX?: number;
  readonly rotationY?: number;
  readonly rotationZ?: number;
  /** Local pivot offset in logical pixels. Defaults to 0. */
  readonly anchorX?: number;
  readonly anchorY?: number;
  /** Optional parent Rig Track ID within the same Composition (acyclic DAG). */
  readonly parent?: string;
};

/** One timed SE(3) Null transform segment on a Composition-local `<rig>` Track (produces no pixels). */
export type NlePictureRigItem = NleTimelineItemBase & {
  readonly kind: "rig";
  readonly transform: NlePictureRigTransform;
  readonly animations?: NleRigAnimations;
};

/** Composition-local Null transform carrier track (`Track[Xform]`); never produces pixels or extends programmeEnd. */
export type NlePictureRigTrack = {
  readonly id: string;
  readonly name?: string;
  readonly enabled: boolean;
  readonly items: readonly NlePictureRigItem[];
};

export const nleCameraScalarAnimatedProperties = [
  "x", "y", "z",
  "targetX", "targetY", "targetZ",
  "fov", "roll",
  "rotationX", "rotationY", "rotationZ",
] as const;
export type NleCameraScalarAnimatedProperty = typeof nleCameraScalarAnimatedProperties[number];
export const nleCameraAnimatedProperties = [...nleCameraScalarAnimatedProperties, "position", "target"] as const;
export type NleCameraAnimatedProperty = typeof nleCameraAnimatedProperties[number];
export type NleCameraAnimations = Readonly<
  Partial<Record<NleCameraScalarAnimatedProperty, NleNumberAnimatedTrack>> & {
    readonly position?: NlePicturePositionTrack;
    readonly target?: NlePicturePositionTrack;
  }
>;

/** Camera pose and projection parameters for one `<shot>` segment on a `<space>` `<camera>` track. */
export type NlePictureCameraTransform = {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Optional world-space look-at target (enables 2-node Look-At targeting when any target coordinate is present). */
  readonly targetX?: number;
  readonly targetY?: number;
  readonly targetZ?: number;
  /** Vertical field of view in degrees in (0, 180). Defaults to pixel-exact `2 * atan((H / 2) / 1200)`. */
  readonly fov?: number;
  /** Near clip distance (> 0). Defaults to 1. */
  readonly near?: number;
  /** Far clip distance (> near). Defaults to 100000. */
  readonly far?: number;
  /** Roll around camera forward axis in degrees. Defaults to 0. */
  readonly roll?: number;
  /** Free-camera Euler rotations in degrees (used when Look-At target is omitted). */
  readonly rotationX?: number;
  readonly rotationY?: number;
  readonly rotationZ?: number;
  /** Optional parent Rig Track ID within the same Composition (acyclic DAG). */
  readonly parent?: string;
};

/** One timed camera shot segment (`<shot>`) on a `<space>` `<camera>` track (`Track[Cam]`). */
export type NlePictureCameraItem = NleTimelineItemBase & {
  readonly kind: "camera";
  readonly camera: NlePictureCameraTransform;
  readonly animations?: NleCameraAnimations;
};

/** Camera track (`<camera>`, `Track[Cam]`) inside a shared 3D projection `<space>`. */
export type NlePictureCameraTrack = {
  readonly id: string;
  readonly name?: string;
  readonly enabled: boolean;
  readonly items: readonly NlePictureCameraItem[];
};

export type NlePictureAnimations = Readonly<
  Partial<Record<NlePictureScalarAnimatedProperty, NleNumberAnimatedTrack>> & {
    readonly position?: NlePicturePositionTrack;
    readonly size?: NleVec2AnimatedTrack;
    readonly content?: NleVec2AnimatedTrack;
    readonly anchor?: NleVec2AnimatedTrack;
    readonly scale?: NleVec2AnimatedTrack;
  }
>;

export const nleAudioAnimatedProperties = ["gain", "pan"] as const;
export type NleAudioAnimatedProperty = typeof nleAudioAnimatedProperties[number];
export type NleAudioAnimations = Readonly<Partial<Record<NleAudioAnimatedProperty, NleNumberAnimatedTrack>>>;

export const nleAudioSendAnimatedProperties = ["gain"] as const;
export type NleAudioSendAnimatedProperty = typeof nleAudioSendAnimatedProperties[number];
export type NleAudioSendAnimations = Readonly<Partial<Record<NleAudioSendAnimatedProperty, NleNumberAnimatedTrack>>>;

export const nlePictureMotionBlurAnchors = ["centered", "trailing", "leading"] as const;
export type NlePictureMotionBlurAnchor = (typeof nlePictureMotionBlurAnchors)[number];

export const DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE = 180;

/** Physical rotary shutter exposure for a Picture Present or Component Scene layer. */
export type NlePictureMotionBlur = {
  /** Rotary shutter angle in degrees in (0, 360] (180° = half-frame exposure). Defaults to 180. */
  readonly shutterAngle?: number;
  /** Shutter window alignment relative to the sampled frame instant. Defaults to "centered". */
  readonly anchor?: NlePictureMotionBlurAnchor;
};

export type NlePictureAppearance = {
  /** Stage-1 framing: source crop, fit, alignment focus, and local frame extent before `processes[]`. */
  readonly frame: NlePictureFrame;
  /** Stage-3 placement & 2.5D/3D pose after `processes[]`. Omitted when identity. */
  readonly transform?: NlePictureTransform;
  /** Optional physical rotary shutter motion blur integrating layer/component motion over each frame's exposure window. */
  readonly motionBlur?: NlePictureMotionBlur;
  /** First-class layer opacity in [0, 1]. Defaults to 1. */
  readonly opacity?: number;
  /** First-class layer compositing blend mode. Defaults to "normal". */
  readonly blendMode?: NlePictureBlendMode;
  /** Optional keyframed animation tracks overriding base frame/transform/opacity properties in item-local time. */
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
  /** Optional positive rational step rate (Hz) quantizing target time before piecewise mapping. */
  readonly posterize?: TemporalRate;
};

export type NleProcessControlTime =
  | (NleTimeMapping & { readonly controlDuration?: ExactTemporalValue })
  | {
      readonly edge: "start" | "end";
      readonly duration: ExactTemporalValue;
      readonly controlDuration: ExactTemporalValue;
      readonly posterize?: TemporalRate;
    };

export type NlePictureProcessScope = "item" | "adjust";
export type NleAudioProcessScope = "item" | "track" | "bus";
export type NleProcessScope = NlePictureProcessScope | NleAudioProcessScope;

/** Visual archetype of a Component clip on the timeline (UI projection hint, never persisted in SVML). */
export const nleComponentTimelineAppearances = ["card", "text", "stamp"] as const;
export type NleComponentTimelineAppearance = typeof nleComponentTimelineAppearances[number];

export function isNleComponentTimelineAppearance(value: unknown): value is NleComponentTimelineAppearance {
  return nleComponentTimelineAppearances.some(entry => entry === value);
}

/** Visual archetype of one timeline clip (`"bar"` is exclusive to `<adjust>` items; never persisted in SVML). */
export const nleTimelineAppearances = ["card", "text", "stamp", "bar"] as const;
export type NleTimelineAppearance = typeof nleTimelineAppearances[number];

export function isNleTimelineAppearance(value: unknown): value is NleTimelineAppearance {
  return nleTimelineAppearances.some(entry => entry === value);
}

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

/** Reference to a Composition-local offscreen Picture Signal Track evaluated on the same Composition clock. */
export type NleSignalPictureInput = NlePictureCropInsets & {
  readonly source: "signal";
  readonly signal: string;
  readonly fit?: NlePictureFit;
};

/** Standalone Media Picture read bound to an explicit exact source-time mapping. */
export type NleMediaPictureInput = NlePictureCropInsets & {
  readonly source: "media";
  readonly asset: NleMediaReference;
  readonly sourceTime: NleTimeMapping;
  readonly reconstruction?: NlePictureReconstruction;
  readonly fit?: NlePictureFit;
};

/** Standalone nested Composition read bound to an explicit exact source-time mapping. */
export type NleCompositionPictureInput = NlePictureCropInsets & {
  readonly source: "composition";
  readonly composition: string;
  readonly sourceTime: NleTimeMapping;
  readonly sourceWindow?: NleCompositionSourceWindow;
  readonly fit?: NlePictureFit;
};

/** Standalone authored Picture read (`media` or `composition`) with exact rational time mapping. */
export type NlePictureRead =
  | NleMediaPictureInput
  | NleCompositionPictureInput;

/** Dual-mode Picture input binding: either a same-Composition offscreen `<signal>` track or a standalone `NlePictureRead`. */
export type NlePictureInput = NleSignalPictureInput | NlePictureRead;

/** Named Picture input bindings keyed by operator/component port name. */
export type NlePictureInputs = Readonly<Record<string, NlePictureInput>>;

export type NlePictureEffectMask = {
  readonly kind: "picture";
  readonly input: NlePictureInput;
  readonly channel?: NleEffectMaskChannel;
  /** Gaussian feather radius in logical pixels (>= 0). Defaults to 0. */
  readonly feather?: number;
  /** Overall mask opacity in [0, 1]. Defaults to 1. */
  readonly opacity?: number;
  readonly invert?: boolean;
  /** Keyframed mask tracks (`feather`, `opacity`). */
  readonly animations?: NleAnimationMap;
};

/** Self-contained Picture selection mask (Power Window) attached to a Picture Process or Adjust Item. */
export type NleEffectMask = NlePathEffectMask | NlePictureEffectMask;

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
  /** Package-defined Picture input ports mapped to Signal Tracks or standalone Picture reads. */
  readonly pictureInputs?: NlePictureInputs;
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

export type NleTimelineItemBase = {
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

export type NleComponentItem = NlePresentBase & {
  readonly source: "component";
  readonly component: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parameterRefs?: readonly string[];
  /** Package-defined input names mapped to portable project Asset references. */
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  /** Package-defined Picture input ports mapped to Signal Tracks or standalone Picture reads. */
  readonly pictureInputs?: NlePictureInputs;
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
  | NleComponentItem
  | NleCompositionPictureItem;

export const nleAdjustAnimatedProperties = ["opacity"] as const;
export type NleAdjustAnimatedProperty = typeof nleAdjustAnimatedProperties[number];
export type NleAdjustAnimations = Readonly<Partial<Record<NleAdjustAnimatedProperty, NleNumberAnimatedTrack>>>;

/** Programme-scoped Picture processing stack over the Picture accumulated below this Track position. */
export type NleAdjustItem = NleTimelineItemBase & {
  readonly kind: "adjust";
  /** Ordered Picture Processes applied sequentially to a branch of the accumulated Picture below. */
  readonly processes: readonly NlePictureProcess[];
  /** First-class adjust mix opacity in [0, 1]. Defaults to 1. */
  readonly opacity?: number;
  /** First-class compositing blend mode applied when mixing the processed result over the background. Defaults to "normal". */
  readonly blendMode?: NlePictureBlendMode;
  /** Optional keyframed adjust opacity track in Adjust-local time. */
  readonly animations?: NleAdjustAnimations;
  /** Optional selection mask gating the final blended adjust output back onto the background. */
  readonly mask?: NleEffectMask;
};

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

/** Second-layer named parameter subtree that can be atomically hosted by a `<parameter-record>`. */
export type NleParameterGroup = {
  readonly id: string;
};

export type NleParameterRecord = {
  readonly id: string;
  readonly name: string;
  /** Whether this record targets a Component (default) or an Operator (Process/Adjust/Transition). */
  readonly target?: "component" | "operator";
  readonly component: PackageSymbol;
  /** Named Layer-2 subtree key (e.g. `"style"`, `"grade"`). */
  readonly group: string;
  /** Subtree value payload merged into `parameters[group]`. */
  readonly parameters: Readonly<Record<string, unknown>>;
  /** Subtree asset bindings (without `${group}.` prefix), merged into `assets[`${group}.${slot}`]`. */
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
};

export type NlePictureTrack = {
  readonly kind: "picture";
  readonly id: string;
  /** User-authored label; an unnamed Track is presented by its derived content/kind in the reader's locale. */
  readonly name?: string;
  readonly enabled: boolean;
  /** Picture Items on this Track. Track order within `composition.picture.tracks` defines back-to-front Z-order. */
  readonly items: readonly NlePictureItem[];
};

/** Non-isolated coaxial track stack (`<stack isolate="false">`): organizes child layers & shares transform while preserving outer background `B`. */
export type NleNonIsolatedPictureStack = {
  readonly kind: "stack";
  readonly id: string;
  readonly name?: string;
  readonly enabled: boolean;
  readonly isolate: false;
  readonly transform?: NlePictureStackTransform;
  readonly animations?: NleRigAnimations;
  readonly tracks: readonly NlePictureLayer[];
};

/** Isolated coaxial track stack (`<stack isolate="true">`): evaluates children over transparent `∅`, then applies clip, transform, motion blur, post-processes, opacity, blend mode and mask. */
export type NleIsolatedPictureStack = {
  readonly kind: "stack";
  readonly id: string;
  readonly name?: string;
  readonly enabled: boolean;
  readonly isolate: true;
  readonly transform?: NlePictureStackTransform;
  readonly clip?: NlePictureClipRect;
  readonly motionBlur?: NlePictureMotionBlur;
  readonly opacity?: number;
  readonly blendMode?: NlePictureBlendMode;
  readonly animations?: NleStackAnimations;
  readonly processes?: readonly NlePictureProcess[];
  readonly mask?: NleEffectMask;
  readonly tracks: readonly NlePictureLayer[];
};

/** Coaxial Z-order container inside a Composition's `<picture>` tree (recursively nestable). */
export type NlePictureStack = NleNonIsolatedPictureStack | NleIsolatedPictureStack;

/** Shared 3D projection space (`<space>`): elevates child Tracks to `Track[Surf]` with a shared `<camera>` and true analytical BSP depth intersection. */
export type NlePictureSpace = {
  readonly kind: "space";
  readonly id: string;
  readonly name?: string;
  readonly enabled: boolean;
  readonly camera?: NlePictureCameraTrack;
  /** Ordered 3D surface Tracks (bottom-to-top coplanar tie-breaking order). Cannot contain `<adjust>` items. */
  readonly tracks: readonly NlePictureTrack[];
  readonly opacity?: number;
  readonly blendMode?: NlePictureBlendMode;
  readonly motionBlur?: NlePictureMotionBlur;
  readonly animations?: NleAdjustAnimations;
  readonly mask?: NleEffectMask;
};

/** One Z-order child of `<picture>` or `<stack>`: a concrete Picture Track, coaxial Stack container, or 3D projection Space. */
export type NlePictureLayer = NlePictureTrack | NlePictureStack | NlePictureSpace;

export function isNlePictureStack(layer: NlePictureLayer): layer is NlePictureStack {
  return layer.kind === "stack";
}

export function isNlePictureSpace(layer: NlePictureLayer): layer is NlePictureSpace {
  return layer.kind === "space";
}

export function assertNever(value: never, label = "NLE value"): never {
  throw new Error(`Unexpected ${label}: ${JSON.stringify(value)}.`);
}

export type NlePictureBearingTrack = NlePictureTrack | NlePictureSignalTrack;
export type NleItemBearingTrack =
  | NlePictureTrack
  | NlePictureSignalTrack
  | NlePictureCameraTrack
  | NlePictureRigTrack
  | NleAudioTrack;

export type NlePictureTrackEntry = {
  readonly track: NlePictureTrack;
  readonly ancestorEnabled: boolean;
  readonly inSpace: boolean;
  readonly spaceId?: string;
  readonly parentStackIds: readonly string[];
};

export function isNlePictureBearingMedium(medium: string): medium is "picture" | "signal" {
  return medium === "picture" || medium === "signal";
}

export function flattenNlePictureTrackEntries(
  layers: readonly NlePictureLayer[],
  ancestorEnabled = true,
  parentStackIds: readonly string[] = [],
): readonly NlePictureTrackEntry[] {
  const result: NlePictureTrackEntry[] = [];
  const walk = (
    entries: readonly NlePictureLayer[],
    ancEnabled: boolean,
    stacks: readonly string[],
  ) => {
    for (const entry of entries) {
      if (isNlePictureStack(entry)) {
        walk(entry.tracks, ancEnabled && entry.enabled, [...stacks, entry.id]);
      } else if (isNlePictureSpace(entry)) {
        const spaceAncEnabled = ancEnabled && entry.enabled;
        for (const track of entry.tracks) {
          result.push({
            track,
            ancestorEnabled: spaceAncEnabled,
            inSpace: true,
            spaceId: entry.id,
            parentStackIds: stacks,
          });
        }
      } else {
        result.push({
          track: entry,
          ancestorEnabled: ancEnabled,
          inSpace: false,
          parentStackIds: stacks,
        });
      }
    }
  };
  walk(layers, ancestorEnabled, parentStackIds);
  return result;
}

export function flattenNlePictureStacks(layers: readonly NlePictureLayer[]): readonly NlePictureStack[] {
  const result: NlePictureStack[] = [];
  const walk = (entries: readonly NlePictureLayer[]) => {
    for (const entry of entries) {
      if (isNlePictureStack(entry)) {
        result.push(entry);
        walk(entry.tracks);
      }
    }
  };
  walk(layers);
  return result;
}

export function flattenNlePictureTracks(layers: readonly NlePictureLayer[]): readonly NlePictureTrack[] {
  const result: NlePictureTrack[] = [];
  const walk = (entries: readonly NlePictureLayer[]) => {
    for (const entry of entries) {
      if (isNlePictureStack(entry)) walk(entry.tracks);
      else if (isNlePictureSpace(entry)) result.push(...entry.tracks);
      else result.push(entry);
    }
  };
  walk(layers);
  return result;
}

export function flattenNlePictureBearingTracks(composition: NleComposition): readonly NlePictureBearingTrack[] {
  return [
    ...flattenNlePictureTracks(composition.picture.tracks),
    ...(composition.picture.signals ?? []),
  ];
}

export function flattenNleAllTracks(composition: NleComposition): readonly NleItemBearingTrack[] {
  return [
    ...flattenNlePictureTracks(composition.picture.tracks),
    ...flattenNlePictureSpaces(composition.picture.tracks).flatMap(space =>
      space.camera === undefined ? [] : [space.camera]),
    ...(composition.picture.signals ?? []),
    ...(composition.picture.rigs ?? []),
    ...composition.audio.tracks,
  ];
}

export function flattenNleAllItems(composition: NleComposition): readonly NleTimelineItemBase[] {
  return flattenNleAllTracks(composition).flatMap<NleTimelineItemBase>(track => track.items);
}

export function findNlePictureBearingTrack(
  composition: NleComposition,
  id: string,
): { readonly medium: "picture"; readonly track: NlePictureTrack }
  | { readonly medium: "signal"; readonly track: NlePictureSignalTrack }
  | undefined {
  const picture = findNlePictureTrack(composition.picture.tracks, id);
  if (picture !== undefined) return { medium: "picture", track: picture };
  const signal = (composition.picture.signals ?? []).find(entry => entry.id === id);
  if (signal !== undefined) return { medium: "signal", track: signal };
  return undefined;
}

export type NleLocatedTrack =
  | { readonly medium: "picture"; readonly track: NlePictureTrack }
  | { readonly medium: "signal"; readonly track: NlePictureSignalTrack }
  | { readonly medium: "camera"; readonly space: NlePictureSpace; readonly track: NlePictureCameraTrack }
  | { readonly medium: "rig"; readonly track: NlePictureRigTrack }
  | { readonly medium: "audio"; readonly track: NleAudioTrack };

export function findNleItemBearingTrack(composition: NleComposition, id: string): NleLocatedTrack | undefined {
  const picture = findNlePictureTrack(composition.picture.tracks, id);
  if (picture !== undefined) return { medium: "picture", track: picture };
  for (const space of flattenNlePictureSpaces(composition.picture.tracks)) {
    if (space.camera?.id === id) return { medium: "camera", space, track: space.camera };
  }
  const signal = (composition.picture.signals ?? []).find(entry => entry.id === id);
  if (signal !== undefined) return { medium: "signal", track: signal };
  const rig = (composition.picture.rigs ?? []).find(entry => entry.id === id);
  if (rig !== undefined) return { medium: "rig", track: rig };
  const audio = composition.audio.tracks.find(entry => entry.id === id);
  if (audio !== undefined) return { medium: "audio", track: audio };
  return undefined;
}

export function findNlePictureTrack(layers: readonly NlePictureLayer[], id: string): NlePictureTrack | undefined {
  for (const entry of layers) {
    if (isNlePictureStack(entry)) {
      const found = findNlePictureTrack(entry.tracks, id);
      if (found !== undefined) return found;
    } else if (isNlePictureSpace(entry)) {
      const found = entry.tracks.find(track => track.id === id);
      if (found !== undefined) return found;
    } else if (entry.id === id) return entry;
  }
  return undefined;
}

export function findNlePictureStack(layers: readonly NlePictureLayer[], id: string): NlePictureStack | undefined {
  for (const entry of layers) {
    if (!isNlePictureStack(entry)) continue;
    if (entry.id === id) return entry;
    const found = findNlePictureStack(entry.tracks, id);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function findNlePictureSpace(layers: readonly NlePictureLayer[], id: string): NlePictureSpace | undefined {
  for (const entry of layers) {
    if (isNlePictureSpace(entry)) {
      if (entry.id === id) return entry;
    } else if (isNlePictureStack(entry)) {
      const found = findNlePictureSpace(entry.tracks, id);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

export function flattenNlePictureSpaces(layers: readonly NlePictureLayer[]): readonly NlePictureSpace[] {
  const result: NlePictureSpace[] = [];
  const walk = (entries: readonly NlePictureLayer[]) => {
    for (const entry of entries) {
      if (isNlePictureSpace(entry)) result.push(entry);
      else if (isNlePictureStack(entry)) walk(entry.tracks);
    }
  };
  walk(layers);
  return result;
}

/**
 * Composition-local offscreen Picture Signal Track (`Track[Pic]`).
 * Evaluated on the same Composition clock, never composited into main Z-order,
 * and never extends Composition programme duration on its own.
 */
export type NlePictureSignalTrack = {
  readonly id: string;
  readonly name?: string;
  readonly enabled: boolean;
  readonly items: readonly NlePicturePresentItem[];
};

export type NleAudioTrack = {
  readonly kind: "audio";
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

export function isNlePictureTrack(track: NleTrack | NlePictureLayer): track is NlePictureTrack {
  return track.kind === "picture";
}

export function isNleAudioTrack(track: NleTrack): track is NleAudioTrack {
  return track.kind === "audio";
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
  /** Package-defined Picture input ports mapped to Signal Tracks or standalone Picture reads. */
  readonly pictureInputs?: NlePictureInputs;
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

export type NlePictureColorSpace = "srgb" | "linear-srgb";
export const nlePictureColorSpaces: readonly NlePictureColorSpace[] = ["srgb", "linear-srgb"];

export type NlePictureDisplayTransform = "standard" | "filmic" | "agx";
export const nlePictureDisplayTransforms: readonly NlePictureDisplayTransform[] = ["standard", "filmic", "agx"];

export type NlePictureComposition = {
  readonly canvas: NleCanvas;
  /** Optional explicit working color space. Defaults to `"srgb"` (`uint8`); `"linear-srgb"` composites in linear-light `float16`. */
  readonly colorSpace?: NlePictureColorSpace;
  /** Optional root display view transform applied at output when compositing in `"linear-srgb"`. Defaults to `"standard"`. */
  readonly displayTransform?: NlePictureDisplayTransform;
  /** Picture Tracks and coaxial Stack containers ordered back-to-front (Z-order). */
  readonly tracks: readonly NlePictureLayer[];
  /** Optional Composition-local offscreen Picture Signal Tracks forming an acyclic DAG. */
  readonly signals?: readonly NlePictureSignalTrack[];
  /** Optional Composition-local Null transform carrier Tracks (`Track[Xform]`) forming an acyclic DAG. */
  readonly rigs?: readonly NlePictureRigTrack[];
  readonly transitions: readonly NlePictureTransition[];
};

export type NleAudioComposition = {
  /** Audio Tracks mixed linearly into declared Audio Buses (array order is presentation order only). */
  readonly tracks: readonly NleAudioTrack[];
  /** Composition-local Audio mixing buses forming an acyclic DAG rooted at "master". */
  readonly buses: readonly NleAudioBus[];
  readonly crossfades: readonly NleAudioCrossfade[];
};

/** Composition-level shared time-varying value channel (`<val>`) on the Composition clock, readable by Picture and Audio `<animate ref="...">` tracks. */
export type NleValueChannel = {
  readonly id: string;
  readonly name?: string;
  readonly track: NleKeyframeAnimatedTrack;
};

export type NleComposition = {
  readonly id: string;
  readonly name: string;
  readonly values?: readonly NleValueChannel[];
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
