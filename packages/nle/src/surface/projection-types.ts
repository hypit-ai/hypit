import type { ExactTemporalValue, TemporalRate } from "@hypit/temporal/algebra";
import type { NlePictureExtent, NlePictureRect } from "../picture.js";
import type { NleSpatialEdit } from "../spatial-authoring.js";
import type { NleParameterSourceEdit } from "../managed-parameters.js";
import type { NleAudioBus, NleAudioCrossfadeCurve, NleCanvas, NleEditGroup, NleEffectMaskChannel, NleParameterGroup, NlePathEffectMaskMode, NlePictureFit, NlePictureFrame, NlePictureTransform, NlePresentItem, NleTimelineAppearance } from "../types.js";

/** Host-observed container audio stream metadata for multi-stream Media Audio Items. */
export type NleObservedAudioStream = {
  readonly streamIndex: number;
  readonly channels?: number;
  readonly language?: string;
  readonly title?: string;
  readonly selected?: boolean;
};

/** Invocation-local package or Host description for one exact Item. */
export type NleTimelineItemObservation = {
  readonly item: string;
  readonly title?: string;
  readonly text?: string;
  /** Host-observed Source geometry used only by the Canvas projection. */
  readonly picture?: { readonly sourceExtent: NlePictureExtent };
  /** Host-observed container audio streams for multi-stream Media Audio Items. */
  readonly audioStreams?: readonly NleObservedAudioStream[];
};

/** Semantic edit support after package declarations and current session locks are applied. */
export type NleTimelineItemCapabilities = {
  readonly item: string;
  readonly move: boolean;
  readonly trimStart: boolean;
  readonly trimEnd: boolean;
  readonly split: boolean;
};

/** Product-visible subset of the semantic capability set. */
export type NleTimelineAffordancePolicy = Omit<NleTimelineItemCapabilities, "item">;

export type NleTimelineItemAffordances = NleTimelineAffordancePolicy & {
  readonly select: true;
  readonly setEnabled: boolean;
  readonly copy: boolean;
  readonly remove: boolean;
};

export type NleTimelineRowKind =
  | "picture"
  | "stack-open"
  | "stack-close"
  | "space-open"
  | "space-close"
  | "camera"
  | "signal"
  | "rig"
  | "audio";

export type NleTimelineZone = "picture" | "offscreen" | "audio";

export function timelineBracketCloseId(containerId: string): string {
  return `${containerId}::close`;
}

export function isTimelineBracketRowKind(kind: NleTimelineRowKind): kind is "stack-open" | "stack-close" | "space-open" | "space-close" {
  return kind === "stack-open" || kind === "stack-close" || kind === "space-open" || kind === "space-close";
}

export type NleTimelineSceneItem = {
  readonly id: string;
  readonly track: string;
  readonly kind: "present" | "adjust" | "camera" | "rig";
  readonly source: NlePresentItem["source"] | "adjust" | "camera" | "rig";
  readonly appearance: NleTimelineAppearance;
  readonly signals: { readonly picture: boolean; readonly audio: boolean };
  readonly nestedComposition?: string;
  readonly enabled: boolean;
  readonly start: ExactTemporalValue;
  readonly end: ExactTemporalValue;
  readonly startFrame: number;
  readonly durationFrames: number;
  readonly group?: string;
  readonly display: {
    readonly title: string;
    readonly text?: string;
  };
  readonly affordances: NleTimelineItemAffordances;
};

export type NleTimelineSceneTrack = {
  readonly id: string;
  readonly name?: string;
  readonly kind: NleTimelineRowKind;
  readonly zone: NleTimelineZone;
  readonly depth: number;
  /** Enclosing `<stack>` or `<space>` ID when nested. */
  readonly parentContainer?: string;
  /** Enclosing container ID for `stack-open` / `stack-close` / `space-open` / `space-close`. */
  readonly containerId?: string;
  readonly enabled: boolean;
  readonly disabledByAncestor?: boolean;
  readonly inSpace?: boolean;
  /** For `stack-open`: whether `<stack isolate="true">`. */
  readonly isolate?: boolean;
  /** For `stack-open`: number of stack-level Picture Processes. */
  readonly stackProcessCount?: number;
  /** For `stack-open` / `space-open`: whether a container mask is authored. */
  readonly hasMask?: boolean;
  /** For `signal` / `rig`: total references targeting this offscreen track. */
  readonly referenceCount?: number;
  readonly audioBus?: string;
  readonly audioGain?: number;
  readonly audioSendCount?: number;
  readonly audioProcessCount?: number;
  readonly locked: boolean;
  /** True when locked exclusively by an ancestor `<stack>` / `<space>` lock. */
  readonly lockedByAncestor?: boolean;
  readonly items: readonly NleTimelineSceneItem[];
};

export type NleTimelineSceneCrossfade = {
  readonly id: string;
  readonly enabled: boolean;
  readonly outgoing: string;
  readonly incoming: string;
  readonly curve: NleAudioCrossfadeCurve;
  readonly duration: ExactTemporalValue;
  readonly cutFrame: number;
  readonly durationFrames: number;
  readonly startFrame: number;
  readonly endFrame: number;
};

/** Rebuildable finite read model for the active Composition Timeline. */
export type NleTimelineScene = {
  readonly composition: string;
  readonly editRate: TemporalRate;
  readonly groups: readonly NleEditGroup[];
  readonly audioBuses: readonly NleAudioBus[];
  readonly transitions: readonly {
    readonly id: string;
    readonly enabled: boolean;
    readonly outgoing: string;
    readonly incoming: string;
    readonly operator: import("../implementation.js").PackageSymbol;
    readonly duration: ExactTemporalValue;
    readonly cutFrame: number;
    readonly durationFrames: number;
    readonly startFrame: number;
    readonly endFrame: number;
  }[];
  readonly transitionCuts: readonly {
    readonly frame: number;
    readonly track: string;
    readonly outgoing: string;
    readonly incoming: string;
  }[];
  readonly crossfades: readonly NleTimelineSceneCrossfade[];
  readonly crossfadeCuts: readonly {
    readonly frame: number;
    readonly track: string;
    readonly outgoing: string;
    readonly incoming: string;
  }[];
  readonly tracks: readonly NleTimelineSceneTrack[];
  /** Exclusive playback end on the edit grid. The last readable frame is one frame before it. */
  readonly programmeEndFrame: number;
  /** Latest authored Item boundary, including fractional positions. */
  readonly editEndFrame: number;
};

export type NleSpatialItemCapabilities = {
  readonly item: string;
  readonly editFrame: boolean;
  readonly editTransform: boolean;
  readonly translatePose: boolean;
  readonly resizePose: boolean;
  readonly rotatePose: boolean;
  readonly setFit: boolean;
  readonly setFocus: boolean;
};

export type NleCanvasAffordancePolicy = {
  readonly translatePose: boolean;
  readonly resizePose: boolean;
  readonly rotatePose: boolean;
};

export type NleCanvasNonLocalReason = "space" | "parent-rig" | "stack-transform" | "project-space";

export type NleCanvasSceneLayer = {
  readonly id: string;
  readonly track: string;
  readonly title: string;
  readonly kind: "present" | "adjust";
  readonly source: NleTimelineSceneItem["source"];
  readonly enabled: boolean;
  readonly trackEnabled: boolean;
  readonly frame?: NlePictureFrame;
  readonly transform?: NlePictureTransform;
  readonly content?: NlePictureRect;
  /** Set when this layer is not in plain local 2D canvas space (e.g. inside `<space>`, parented to a `<rig>`, inheriting `<stack>` transform, or using 3D `project-space`). */
  readonly overlayMode?: "non-local";
  readonly nonLocalReason?: NleCanvasNonLocalReason;
  /** Present only when `spatialAnimations` is attached for live playhead-tracking canvas overlays. */
  readonly startSeconds?: number;
  readonly durationSeconds?: number;
  readonly spatialAnimations?: import("../types.js").NlePictureAnimations;
  readonly affordances: {
    readonly select: true;
    readonly translate: boolean;
    readonly rotate: boolean;
    readonly resize: false | {
      readonly handles: readonly ["n", "e", "s", "w", "nw", "ne", "se", "sw"];
      readonly minimumWidth: number;
      readonly minimumHeight: number;
      readonly aspectRatio: number;
    };
  };
};

export type NleCanvasScene = {
  readonly composition: string;
  readonly canvas: NleCanvas;
  readonly layers: readonly NleCanvasSceneLayer[];
  /** Composition-level `<val>` channels, present only when declared so browser overlays evaluate `<val ref>` locally. */
  readonly values?: readonly import("../types.js").NleValueChannel[];
};

/** Type-only assertion that the guard vocabulary stays aligned with Project spatial plans. */
export type NleSpatialEditKind = NleSpatialEdit["kind"];

export type NleInspectorDomain = "where" | "when" | "how";
export type NleInspectorAssetKind = "image" | "video" | "audio" | "lut" | "font" | "lottie" | "model-3d" | "data";
export type NleInspectorControl = "readout" | "text" | "multiline" | "number" | "boolean" | "select" | "color" | "font-stack" | "managed-parameter" | "asset-input" | "picture-input" | "exact-time" | "exact-time-range";
export type NleInspectorTimeRange = { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
export type NleInspectorValue = string | number | boolean | readonly string[] | ExactTemporalValue | NleInspectorTimeRange | null;
export type NleInspectorEditValue =
  | NleInspectorValue
  | NleInspectorTextEdit
  | NleParameterSourceEdit
  | NleInspectorPictureInputEdit
  | NleInspectorEffectMaskEdit;
export type { NleParameterSourceEdit };

export type NleInspectorPictureInputOption = {
  readonly id: string;
  readonly label: string;
};

export type NleInspectorPictureInputValue = {
  readonly source: "signal" | "media" | "composition";
  /** Signal Track ID, Project Asset relative path, or nested Composition ID. */
  readonly target: string;
  readonly fit?: NlePictureFit;
  readonly cropLeft?: number;
  readonly cropTop?: number;
  readonly cropRight?: number;
  readonly cropBottom?: number;
};

export type NleInspectorPictureInput = {
  readonly port: string;
  readonly required?: boolean;
  readonly defaultFit: NlePictureFit;
  readonly current: NleInspectorPictureInputValue | null;
  readonly signals: readonly NleInspectorPictureInputOption[];
  readonly compositions: readonly NleInspectorPictureInputOption[];
};

export type NleInspectorPictureInputEdit =
  | { readonly pictureAction: "clear" }
  | { readonly pictureAction: "set"; readonly source: "signal"; readonly signal: string }
  | { readonly pictureAction: "set"; readonly source: "media"; readonly path: string; readonly mediaDuration?: ExactTemporalValue }
  | { readonly pictureAction: "set"; readonly source: "composition"; readonly composition: string }
  | {
      readonly pictureAction: "update";
      readonly fit?: NlePictureFit | null;
      readonly cropLeft?: number;
      readonly cropTop?: number;
      readonly cropRight?: number;
      readonly cropBottom?: number;
    };

export type NleInspectorAnimateTarget =
  | { readonly kind: "item"; readonly item: string }
  | { readonly kind: "component"; readonly item: string }
  | { readonly kind: "process"; readonly item: string; readonly medium: "picture" | "audio"; readonly process: string }
  | { readonly kind: "mask"; readonly item: string; readonly process?: string }
  | { readonly kind: "stack"; readonly stack: string }
  | { readonly kind: "stack-process"; readonly stack: string; readonly process: string }
  | { readonly kind: "stack-mask"; readonly stack: string; readonly process?: string }
  | { readonly kind: "space"; readonly space: string }
  | { readonly kind: "space-mask"; readonly space: string }
  | { readonly kind: "transition"; readonly transition: string }
  | { readonly kind: "track"; readonly track: string }
  | { readonly kind: "track-process"; readonly track: string; readonly process: string }
  | { readonly kind: "track-send"; readonly track: string; readonly to: string }
  | { readonly kind: "bus"; readonly bus: string }
  | { readonly kind: "bus-process"; readonly bus: string; readonly process: string }
  | { readonly kind: "bus-send"; readonly bus: string; readonly to: string };

export type NleInspectorFieldDisplayTransform = "identity" | "percent" | "audio-db" | "audio-pan";

export type NleInspectorFieldDriver = {
  readonly kind: "keyframes" | "val" | "project-space";
  /** Target passed to `animate.remove`. Omitted when no direct `animate.remove` target exists for the enclosing host. */
  readonly target?: NleInspectorAnimateTarget;
  /** Authored animation property key on the target (e.g. `"position"`, `"opacity"`, `"exposure"`, `"lut.amount"`). */
  readonly property: string;
  /** Present when this scalar UI field is driven by one component of a compound vector track. */
  readonly compound?: { readonly index: 0 | 1 | 2 };
  /** Maps raw SVML evaluated scalar values to Inspector display units (`"percent"`: ×100, `"audio-db"`: linear→dB, `"audio-pan"`: ×100). */
  readonly display?: NleInspectorFieldDisplayTransform;
  /** Clock domain for local evaluation and keyframe timestamp display. */
  readonly clock: "item" | "comp";
  readonly startSeconds?: number;
  readonly durationSeconds?: number;
  /** Raw authored track for 0-HTTP browser evaluation and popover inspection. */
  readonly track: import("../animated.js").NleAnimatedTrack;
  /** Resolved `<val>` channel label when `kind === "val"`. */
  readonly valName?: string;
  /** Resolved `<space>` label when `kind === "project-space"`. */
  readonly spaceName?: string;
  /** Resolved target Item or Rig label when `kind === "project-space"`. */
  readonly targetLabel?: string;
  /** Target host kind when `kind === "project-space"`. */
  readonly targetKind?: "item" | "rig";
};

export type NleInspectorEffectMaskPath = {
  readonly id: string;
  readonly mode: NlePathEffectMaskMode;
  /** Per-path opacity percentage in [0, 100]. */
  readonly opacity: number;
  readonly invert: boolean;
  readonly pointCount: number;
  readonly closed: boolean;
  readonly summary: string;
};

export type NleInspectorEffectMask =
  | {
      readonly kind: "none";
      readonly editable: boolean;
      readonly signals: readonly NleInspectorPictureInputOption[];
      readonly compositions: readonly NleInspectorPictureInputOption[];
    }
  | {
      readonly kind: "path";
      readonly editable: boolean;
      readonly feather: number;
      readonly expansion: number;
      /** Overall mask opacity percentage in [0, 100]. */
      readonly opacity: number;
      readonly invert: boolean;
      readonly paths: readonly NleInspectorEffectMaskPath[];
      readonly drivers?: Readonly<Record<string, NleInspectorFieldDriver>>;
      readonly signals: readonly NleInspectorPictureInputOption[];
      readonly compositions: readonly NleInspectorPictureInputOption[];
    }
  | {
      readonly kind: "picture";
      readonly editable: boolean;
      readonly input: NleInspectorPictureInput;
      readonly channel: NleEffectMaskChannel;
      readonly feather: number;
      /** Overall mask opacity percentage in [0, 100]. */
      readonly opacity: number;
      readonly invert: boolean;
      readonly drivers?: Readonly<Record<string, NleInspectorFieldDriver>>;
      readonly signals: readonly NleInspectorPictureInputOption[];
      readonly compositions: readonly NleInspectorPictureInputOption[];
    };

export type NleInspectorEffectMaskEdit =
  | { readonly maskAction: "clear" }
  | { readonly maskAction: "set-path" }
  | {
      readonly maskAction: "set-picture";
      readonly input: Extract<NleInspectorPictureInputEdit, { readonly pictureAction: "set" }>;
      readonly channel?: NleEffectMaskChannel;
    }
  | { readonly maskAction: "picture-input"; readonly edit: NleInspectorPictureInputEdit }
  | {
      readonly maskAction: "update";
      readonly channel?: NleEffectMaskChannel;
      readonly feather?: number;
      readonly expansion?: number;
      /** Overall mask opacity percentage in [0, 100]. */
      readonly opacity?: number;
      readonly invert?: boolean;
    }
  | {
      readonly maskAction: "path-update";
      readonly id: string;
      readonly mode?: NlePathEffectMaskMode;
      /** Per-path opacity percentage in [0, 100]. */
      readonly opacity?: number;
      readonly invert?: boolean;
    }
  | { readonly maskAction: "path-remove"; readonly id: string };

export type NleInspectorParameterSource = {
  readonly record: string | null;
  readonly options: readonly { readonly id: string; readonly name: string; readonly uses: number }[];
  /** True when at least one parameter in this group is driven by animation, preventing shared group binding. */
  readonly animatedBlocked?: true;
};

export type NleInspectorTextReplacement = {
  /** UTF-16 offsets in the value after the preceding replacements. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

export type NleInspectorTextEdit = {
  readonly before: string;
  readonly replacements: readonly NleInspectorTextReplacement[];
};

export type NleInspectorSlider = {
  /** The value from which the rail fills. Defaults to the minimum. */
  readonly origin?: number;
  readonly rail?:
    | "temperature"
    | "tint"
    | "saturation"
    | "vibrance"
    | { readonly gradient: readonly string[] }
    | {
        readonly color: string;
        readonly channel: "hue" | "chroma" | "lightness";
      };
};

export const nlePictureInspectorSections = {
  frame: "nle-picture-frame",
  transform: "nle-picture-transform",
  adjust: "nle-picture-adjust",
  timing: "nle-picture-timing",
  camera: "nle-camera-shot",
  rig: "nle-rig-item",
} as const;

export const nlePictureProcessMaskSectionPrefix = "nle-process-mask:";

export function nlePictureProcessMaskSection(processId: string): string {
  return `${nlePictureProcessMaskSectionPrefix}${processId}`;
}

export const nleAudioInspectorSections = {
  sound: "nle-audio-sound",
} as const;

export const nleInspectorButtonIcons = [
  "align-left", "align-center", "align-right", "align-top", "align-middle", "align-bottom", "align-justify",
  "bold", "italic", "underline", "strikethrough",
  "square", "circle", "triangle", "star", "minus",
  "arrow-left", "arrow-right", "arrow-up", "arrow-down",
] as const;

export type NleInspectorBuiltinIcon = typeof nleInspectorButtonIcons[number];

/** Safe monochrome inline SVG vector icon declared by any component without changing NLE core. */
export type NleInspectorCustomIcon = {
  /** Safe SVG path `d` command string rendered in `currentColor`. */
  readonly path: string;
  /** Optional SVG viewBox (defaults to `"0 0 24 24"`). */
  readonly viewBox?: string;
  /** Render solid fill instead of default monochrome stroke. */
  readonly fill?: boolean;
};

export type NleInspectorButtonIcon = NleInspectorBuiltinIcon | NleInspectorCustomIcon;

const safeSvgPathPattern = /^[0-9eE.+\-,\sMmLlHhVvCcSsQqTtAaZz]{1,2048}$/u;
const safeViewBoxPattern = /^-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/u;

export function isNleInspectorButtonIcon(value: unknown): value is NleInspectorButtonIcon {
  if (typeof value === "string") {
    return (nleInspectorButtonIcons as readonly string[]).includes(value);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Readonly<Record<string, unknown>>;
  if (!Object.keys(candidate).every(key => key === "path" || key === "viewBox" || key === "fill")) return false;
  if (typeof candidate.path !== "string" || !safeSvgPathPattern.test(candidate.path.trim())) return false;
  if (candidate.viewBox !== undefined && (typeof candidate.viewBox !== "string" || !safeViewBoxPattern.test(candidate.viewBox.trim()))) return false;
  if (candidate.fill !== undefined && typeof candidate.fill !== "boolean") return false;
  return true;
}

export type NleInspectorField = {
  readonly id: string;
  readonly label: string;
  readonly control: NleInspectorControl;
  readonly value: NleInspectorValue;
  readonly textSize?: "short" | "long";
  readonly unit?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  /** Increment for the numeric control. The operation validates the values that the field accepts. */
  readonly step?: number;
  readonly slider?: NleInspectorSlider;
  /** Single exact-time fields default to seconds. Frame display uses the Project's edit rate. */
  readonly timeUnit?: "frames";
  readonly positiveTime?: true;
  readonly timeEditRate?: TemporalRate;
  readonly options?: readonly { readonly value: string; readonly label: string;
    readonly icon?: NleInspectorButtonIcon }[];
  readonly display?: "segments";
  readonly parameterSource?: NleInspectorParameterSource;
  /** A declared `<asset-input>` slot on the Component, Process, Adjust, or Transition; edited directly on `assets[slot]`. */
  readonly assetSlot?: string;
  /** Asset kinds accepted by an `asset-input` control (resolved from ProjectAssetService). */
  readonly assetKinds?: readonly NleInspectorAssetKind[];
  /** A declared `p.picture()` port on the Component, Picture Process, Adjust Process, or Transition; edited directly on `pictureInputs[port]`. */
  readonly picturePort?: string;
  /** Resolved Picture input state and acyclic candidate bindings for a `picture-input` control. */
  readonly pictureInput?: NleInspectorPictureInput;
  /** Present when this field is driven by keyframe animation, a shared `<val>` channel, or 3D `project-space`. */
  readonly driver?: NleInspectorFieldDriver;
  readonly editable?: true;
};

export type NleInspectorFieldDraft = Omit<NleInspectorField, "editable" | "parameterSource" | "pictureInput" | "timeEditRate" | "driver"> & {
  readonly parameterGroup?: NleParameterGroup;
  /** Process-local semantic operation projector. It is stripped from the Scene. */
  readonly operation?: (value: string | number | boolean) => unknown;
  readonly fontOperation?: (sources: readonly string[]) => unknown;
  readonly textOperation?: (edit: NleInspectorTextEdit) => unknown;
  readonly timeOperation?: (value: ExactTemporalValue) => unknown;
  readonly timeRangeOperation?: (value: NleInspectorTimeRange | null) => unknown;
};

export type NleInspectorCollectionRow = {
  /** Stable package-owned row identity, not an array index or document path. */
  readonly id: string;
  readonly label?: string;
  readonly swatch?: string;
  readonly modified?: true;
  readonly fields: readonly NleInspectorField[];
  readonly actions?: readonly NleInspectorRowAction[];
  /** Field IDs used by the timed-text editor. */
  readonly timedText?: {
    readonly text: string;
    readonly range: string;
    readonly separator?: string;
    /** The target row ID, or an empty string to move to the end. */
    readonly moveBefore: string;
    readonly append?: string;
    readonly trailingSeparator?: string;
  };
};

export type NleInspectorRowAction = {
  readonly id: string;
  readonly label: string;
  readonly icon?: "trash" | "arrow-up" | "arrow-down" | "plus";
  readonly enabled: boolean;
};

export type NleInspectorListEdit =
  | { readonly kind: "append" }
  | { readonly kind: "remove"; readonly row: string }
  | { readonly kind: "move"; readonly row: string; readonly before: string | null };

export type NleInspectorCollection = {
  readonly id: string;
  readonly label: string;
  readonly display?: "swatches" | "timed-text" | "disclosures";
  readonly sample?: NleInspectorField;
  readonly actions?: readonly NleInspectorRowAction[];
  /** Repeat the collection's title for each foldout, preserving at least one row. */
  readonly listEdits?: { readonly editable: boolean };
  readonly rows: readonly NleInspectorCollectionRow[];
};

type NleInspectorActionDraft = Omit<NleInspectorRowAction, "enabled"> & { readonly operation: () => unknown };

export type NleInspectorCollectionRowDraft = Omit<NleInspectorCollectionRow, "fields" | "actions"> & {
  readonly fields: readonly NleInspectorFieldDraft[];
  readonly actions?: readonly NleInspectorActionDraft[];
};

export type NleInspectorCollectionDraft = Omit<NleInspectorCollection, "rows" | "sample" | "actions" | "listEdits"> & {
  readonly rows: readonly NleInspectorCollectionRowDraft[];
  readonly sample?: NleInspectorFieldDraft;
  readonly actions?: readonly NleInspectorActionDraft[];
  readonly listEdits?: { readonly operation: (edit: NleInspectorListEdit) => unknown };
};

export type NleInspectorCurvePoint = { readonly id: string; readonly x: number; readonly y: number };

export type NleInspectorCurve = {
  readonly id: string;
  readonly label: string;
  /** Encoding of the input coordinate when locating a sampled sRGB color. */
  readonly input: "lightness" | "red" | "green" | "blue" | "hue" | "saturation";
  /** A signed output in [-maximum, maximum], with zero at the middle of the graph. */
  readonly offset?: { readonly maximum: number; readonly unit?: string };
  readonly points: readonly NleInspectorCurvePoint[];
  readonly initialPoints: readonly NleInspectorCurvePoint[];
};

export type NleInspectorCurvePlot = {
  readonly display?: "stacked";
  readonly curves: readonly NleInspectorCurve[];
  readonly minimumSpacing: number;
  readonly maximumPoints: number;
  readonly editable?: true;
};

export type NleInspectorCurveEdit =
  | { readonly kind: "insert"; readonly point: string; readonly x: number; readonly y: number }
  | { readonly kind: "move"; readonly point: string; readonly x: number; readonly y: number }
  | { readonly kind: "remove"; readonly point: string }
  | { readonly kind: "reset" };

export type NleInspectorColorWheel = {
  readonly id: string;
  readonly label: string;
  /** Signed OKLab offsets. */
  readonly a: number;
  readonly b: number;
  readonly lightness: number;
};

export type NleInspectorColorWheels = {
  readonly amount: number;
  readonly offsetMaximum: number;
  readonly offsetStep: number;
  readonly lightnessMaximum: number;
  readonly lightnessStep: number;
  readonly wheels: readonly NleInspectorColorWheel[];
  readonly editable?: true;
};

export type NleInspectorColorWheelEdit =
  | { readonly kind: "offset"; readonly wheel: string; readonly a: number; readonly b: number }
  | { readonly kind: "lightness"; readonly wheel: string; readonly value: number }
  | { readonly kind: "amount"; readonly value: number }
  | { readonly kind: "reset"; readonly wheel: string };

export type NleInspectorSection = {
  readonly id: string;
  /** Optional visible heading; the id addresses fields with or without a heading. */
  readonly label?: string;
  /** When true, nested sub-section starts collapsed in the Inspector. */
  readonly collapsed?: true;
  readonly domain: NleInspectorDomain;
  readonly owner:
    | { readonly kind: "nle" }
    | { readonly kind: "package"; readonly symbol: import("../implementation.js").PackageSymbol }
    | { readonly kind: "host" };
  readonly fields: readonly NleInspectorField[];
  readonly pairs?: readonly { readonly label: string; readonly fields: readonly [string, string];
    readonly prefixes: readonly [string, string] }[];
  /** Consecutive boolean fields presented on one row, with independent values and operations. */
  readonly toggleRows?: readonly { readonly label: string; readonly buttons: readonly {
    readonly field: string; readonly icon: NleInspectorButtonIcon;
  }[] }[];
  /** Collapsible runs of consecutive fields within this section. */
  readonly groups?: readonly { readonly id: string; readonly label: string; readonly fields: readonly string[];
    readonly collapsed?: true }[];
  readonly collections?: readonly NleInspectorCollection[];
  readonly curvePlot?: NleInspectorCurvePlot;
  readonly colorWheels?: NleInspectorColorWheels;
};

export type NleInspectorFormDraft = Pick<NleInspectorSection, "pairs" | "toggleRows" | "groups"> & {
  readonly fields: readonly NleInspectorFieldDraft[];
  readonly collections?: readonly NleInspectorCollectionDraft[];
  readonly curvePlot?: Omit<NleInspectorCurvePlot, "editable"> & {
    readonly operation?: (curve: string, edit: NleInspectorCurveEdit) => unknown;
  };
  readonly colorWheels?: Omit<NleInspectorColorWheels, "editable"> & {
    readonly operation?: (edit: NleInspectorColorWheelEdit) => unknown;
  };
};

export type NleInspectorSubSectionDraft = NleInspectorFormDraft & {
  readonly id: string;
  readonly label?: string;
  readonly collapsed?: true;
};

export type NleInspectorOperatorDraft = NleInspectorFormDraft | readonly NleInspectorSubSectionDraft[];

export type NleInspectorScene = {
  readonly item: string;
  readonly title: string;
  readonly sections: readonly NleInspectorSection[];
  readonly processes: readonly NleInspectorProcess[];
  /** Unified selection mask (`<mask kind="path|picture">`) when the inspected Item is an `<adjust>` layer. */
  readonly adjustMask?: NleInspectorEffectMask;
  /** Composition-level `<val>` channels, present only when declared so Inspector evaluates `<val ref>` locally. */
  readonly values?: readonly import("../types.js").NleValueChannel[];
};

export type NleTransitionInspectorScene = {
  readonly id: string;
  readonly enabled: boolean;
  readonly title: string;
  readonly track: string;
  readonly outgoing: string;
  readonly incoming: string;
  readonly durationFrames: number;
  readonly maximumDurationFrames: number;
  readonly operator: import("../implementation.js").PackageSymbol;
  readonly editable: boolean;
  readonly sections: readonly NleInspectorSection[];
  readonly values?: readonly import("../types.js").NleValueChannel[];
};

export type NleProcessAddressProjection = {
  readonly medium: "picture" | "audio";
  readonly id: string;
  readonly label: string;
};

export type NleEdgeProcessTiming = {
  readonly edge: "start" | "end";
  readonly durationFrames: number;
};

export type NleInspectorAudioBusInput = {
  readonly name: string;
  readonly label: string;
  readonly bus?: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
};

export type NleInspectorProcess = NleProcessAddressProjection & {
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly removable?: boolean;
  readonly timing?: NleEdgeProcessTiming | { readonly edge: "mapping"; readonly canAlign: boolean };
  /** Present only when an explicit Process active window (`active-start`/`active-end`) is authored. */
  readonly activeRange?: NleInspectorTimeRange;
  readonly busInputs?: readonly NleInspectorAudioBusInput[];
  /** Unified selection mask (`<mask kind="path|picture">`) for Picture Processes. */
  readonly mask?: NleInspectorEffectMask;
  readonly sections: readonly NleInspectorSection[];
};

export type NleAudioTrackInspectorScene = {
  readonly id: string;
  readonly name?: string;
  readonly kind: "audio";
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly gain: number;
  readonly pan: number;
  readonly audioBus?: string;
  readonly sends: readonly { readonly to: string; readonly gain: number; readonly animations?: import("../types.js").NleAudioSendAnimations }[];
  readonly drivers?: Readonly<Record<string, NleInspectorFieldDriver>>;
  readonly processes: readonly NleInspectorProcess[];
  readonly values?: readonly import("../types.js").NleValueChannel[];
};

export type NlePictureTrackInspectorScene = {
  readonly id: string;
  readonly name?: string;
  readonly kind: "picture";
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly inSpace?: boolean;
};

export type NleStackTrackInspectorScene = {
  readonly id: string;
  readonly name?: string;
  readonly kind: "stack";
  readonly enabled: boolean;
  readonly editable: boolean;
  /** True when the stack contains no child tracks or containers and may be safely removed. */
  readonly canRemove: boolean;
  readonly isolate: boolean;
  readonly transform?: import("../types.js").NlePictureStackTransform;
  readonly rigs: readonly { readonly id: string; readonly label: string }[];
  readonly clip?: import("../types.js").NlePictureClipRect;
  readonly opacity: number;
  readonly blendMode: import("../types.js").NlePictureBlendMode;
  readonly motionBlur?: import("../types.js").NlePictureMotionBlur;
  readonly mask?: NleInspectorEffectMask;
  readonly drivers?: Readonly<Record<string, NleInspectorFieldDriver>>;
  readonly processes: readonly NleInspectorProcess[];
  readonly values?: readonly import("../types.js").NleValueChannel[];
};

export type NleSpaceTrackInspectorScene = {
  readonly id: string;
  readonly name?: string;
  readonly kind: "space";
  readonly enabled: boolean;
  readonly editable: boolean;
  /** True when the 3D space has no child tracks, camera shots, or 3D point-projection references. */
  readonly canRemove: boolean;
  readonly opacity: number;
  readonly blendMode: import("../types.js").NlePictureBlendMode;
  readonly motionBlur?: import("../types.js").NlePictureMotionBlur;
  readonly mask?: NleInspectorEffectMask;
  readonly drivers?: Readonly<Record<string, NleInspectorFieldDriver>>;
  readonly values?: readonly import("../types.js").NleValueChannel[];
};

export type NleCameraTrackInspectorScene = {
  readonly id: string;
  readonly spaceId: string;
  readonly name?: string;
  readonly kind: "camera";
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly shotCount: number;
};

export type NleSignalTrackInspectorScene = {
  readonly id: string;
  readonly name?: string;
  readonly kind: "signal";
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly referencedBy: readonly { readonly label: string }[];
};

export type NleRigTrackInspectorScene = {
  readonly id: string;
  readonly name?: string;
  readonly kind: "rig";
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly referencedBy: readonly { readonly label: string }[];
};

export type NleTrackInspectorScene =
  | NleAudioTrackInspectorScene
  | NlePictureTrackInspectorScene
  | NleStackTrackInspectorScene
  | NleSpaceTrackInspectorScene
  | NleCameraTrackInspectorScene
  | NleSignalTrackInspectorScene
  | NleRigTrackInspectorScene;

export type NleInspectorAudioBus = {
  readonly id: string;
  readonly name: string;
  readonly declared: boolean;
  readonly master: boolean;
  readonly enabled: boolean;
  readonly output?: string;
  readonly gain: number;
  readonly pan: number;
  readonly sends: readonly { readonly to: string; readonly gain: number; readonly animations?: import("../types.js").NleAudioSendAnimations }[];
  readonly drivers?: Readonly<Record<string, NleInspectorFieldDriver>>;
  readonly validOutputs: readonly string[];
  readonly validSendTargets: readonly string[];
  readonly processes: readonly NleInspectorProcess[];
};

export type NleAudioMixInspectorScene = {
  readonly composition: string;
  readonly buses: readonly NleInspectorAudioBus[];
  readonly values?: readonly import("../types.js").NleValueChannel[];
};
