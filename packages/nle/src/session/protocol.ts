import type { DefinedKind, DefinedOperation, SessionOperation } from "./operations.js";
export type { NlePictureFramePatch, NlePictureStackTransformPatch, NlePictureTransformPatch } from "./operations.js";
export {
  shelfAssetKinds,
  shelfCardCategories,
  shelfFormat,
  type NleShelfCatalog,
  type NleShelfChangeListener,
  type NleShelfProjection,
  type ProjectedShelfAssetCard,
  type ProjectedShelfAudioAssetCard,
  type ProjectedShelfCard,
  type ProjectedShelfOfferingCard,
  type ProjectedShelfVisualAssetCard,
  type ShelfAssetCard,
  type ShelfAssetKind,
  type ShelfAudioAssetCard,
  type ShelfAudioPreview,
  type ShelfCard,
  type ShelfCardCategory,
  type ShelfCardPreview,
  type ShelfOfferingCard,
  type ShelfSnapshot,
  type ShelfSubcategoryEntry,
  type ShelfVisualAssetCard,
  type ShelfVisualPreview,
} from "./shelf.js";
import type {
  NleEditingSurfaceCommand,
  NleEditingSurfaceStatus,
} from "../surface/index.js";
import type {
  NleAudioMixInspectorScene,
  NleCanvasScene,
  NleComponentDefinition,
  NleInspectorScene,
  NleTimelineScene,
  NleTrackInspectorScene,
  NleTransitionInspectorScene,
} from "../surface/index.js";
import type { PictureNodeOverride } from "@hypit/picture-program";
import type { PictureBrowserDelivery, PictureDeliveryProfile, PictureVideoCapabilities, PictureVideoExecutionProgress, PictureVideoExecutionReport, PictureVideoRenderer } from "@hypit/picture-program/video";
import type { MediaRational, PicturePreviewRate, VideoPackedAlpha, VideoPictureInterpretation, VideoRenditionTransport } from "@hypit/media";
import type {
  NleCanvas,
  NleComponentTimelineAppearance,
  NleProcessScope,
} from "../index.js";
import type { ProjectAssetFolderTree } from "@hypit/media/asset/service";
import type { ExactTemporalValue, TemporalMap, TemporalRange, TemporalRate } from "@hypit/temporal/algebra";
import type { NleStudioPreviewTier } from "./programme-transport.js";

export type NleStudioMediaEntry = {
  readonly id: string;
  readonly name: string;
  readonly kind: "picture" | "audio" | "audiovisual" | "lut" | "font" | "lottie" | "model-3d" | "data" | "unknown";
  readonly state: "available" | "missing" | "invalid";
  readonly mediaType?: string;
  readonly fileExtension?: string;
  /** Present when the Asset metadata was read successfully. */
  readonly adoptedAt?: string;
  readonly pictureKind?: "constant" | "signal";
  readonly displayAspectRatio?: number;
  readonly averageFrameRate?: MediaRational;
  readonly pictureVersion?: string;
  readonly audioVersion?: string;
  readonly duration?: ExactTemporalValue;
  readonly durationFrames?: number;
  readonly resource?: string;
  readonly diagnostic?: string;
};

export type NleStudioMediaProjection = {
  readonly generation: number;
  readonly derivedViews: boolean;
  readonly removeAssets: boolean;
  readonly entries: readonly NleStudioMediaEntry[];
  readonly root: ProjectAssetFolderTree;
};

export type NleStudioOfferingReference = Pick<DefinedOperation<"component.materialize">, "package" | "offering">;

type NleStudioCatalogCard = NleStudioOfferingReference & {
  readonly title: string;
};

export type NleStudioComponentCatalogEntry = NleStudioCatalogCard & {
  readonly kind: "component";
  readonly timeline: NleComponentTimelineAppearance;
  readonly durationFrames: number;
  readonly picturePorts?: readonly string[];
};

export type NleStudioProcessCatalogEntry = NleStudioCatalogCard & {
  readonly kind: "process";
  readonly medium: "picture" | "audio";
  readonly scopes: readonly NleProcessScope[];
  readonly temporal: boolean;
  readonly edgeTimed?: boolean;
  readonly timing?: {
    readonly edge: "start" | "end";
    readonly duration: ExactTemporalValue;
    readonly controlDuration: ExactTemporalValue;
  };
  readonly picturePorts?: readonly string[];
  readonly busInputs?: readonly string[];
  /** Default Adjust Item duration in frames when `medium === "picture"` and `scopes` includes `"adjust"`. */
  readonly durationFrames?: number;
};

export type NleStudioTransitionCatalogEntry = NleStudioCatalogCard & {
  readonly kind: "transition";
  readonly picturePorts?: readonly string[];
};

export type NleStudioCatalogEntry = NleStudioComponentCatalogEntry | NleStudioProcessCatalogEntry
  | NleStudioTransitionCatalogEntry;

export type NleStudioCatalogProjection = {
  readonly entries: readonly NleStudioCatalogEntry[];
  readonly componentDiagnostics?: readonly import("@hypit/project").ProjectComponentDiagnostic[];
};

export type NleStudioPreviewProjection =
  | { readonly state: "unavailable" }
  | { readonly state: "available"; readonly programme?: NleStudioProgrammeProjection };

export type NleStudioRenderSegmentStatus = "light" | "dirty" | "queued" | "rendering" | "clean" | "failed";

export type NleStudioRenderSegmentEntry = {
  readonly index: number;
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly signature: string;
  readonly kind: "still" | "light" | "heavy";
  readonly status: NleStudioRenderSegmentStatus;
  /** Where the finished segment is stored: Host disk, or the own storage of remote browsers. */
  readonly location?:
    | { readonly kind: "host-disk"; readonly url: string }
    | { readonly kind: "client-opfs"; readonly browserIds: readonly string[]; readonly opfsKey: string };
  /** Why rendering this segment failed. */
  readonly diagnostic?: string;
};

export type NleStudioRenderSegmentsProjection = {
  readonly composition: string;
  readonly projectRevision?: string;
  readonly totalFrames: number;
  readonly revision: number;
  /** Authoritative prerender tier (`full` / `half` / `quarter`) for these segment signatures. */
  readonly tier?: NleStudioPreviewTier;
  readonly width?: number;
  readonly height?: number;
  readonly bitrate?: number;
  readonly segments: readonly NleStudioRenderSegmentEntry[];
};

export type NleStudioProgrammeProjection = {
  readonly contentRevision: number;
  readonly draft?: import("@hypit/nle/surface").NleDraftProjection;
  readonly generation: string;
  readonly composition: string;
  readonly revision: string;
  readonly document: string;
  readonly tier: NleStudioPreviewTier;
  readonly proxyGeneration?: number;
};

export type NleStudioProgrammeSample = readonly [
  item: string,
  extent: { readonly width: number; readonly height: number },
];

/** Bindings are valid only for the installed window. Item geometry stays in NLE coordinates. */
export type NleStudioPlacementBinding = {
  readonly item: string;
  readonly position: string;
  readonly positionKind: "remap" | "spatial";
  readonly fit: string;
  readonly fitEditable: boolean;
  readonly baseWidth: number;
  readonly baseHeight: number;
  readonly clip?: string;
  readonly opacityNode: string;
  readonly opacityKind: "remap" | "spatial" | "box";
  readonly sample: import("../picture.js").NlePictureRect;
};

export type NleStudioPictureTransform = {
  readonly item: string;
  readonly transform?: readonly number[];
  readonly fit?: readonly number[];
  readonly width?: number;
  readonly height?: number;
  readonly culled?: boolean;
  readonly opacity?: number;
};

export type NleStudioProgrammeSourceRendition = {
  readonly url: string;
  readonly transport: VideoRenditionTransport;
  readonly streamIndex?: number;
  readonly presentationStart?: ExactTemporalValue;
  readonly interpretation: VideoPictureInterpretation;
  readonly packedAlpha?: VideoPackedAlpha;
  /** True when the interactive preview rendition uses a lossy proxy instead of canonical delivery media. */
  readonly proxy?: boolean;
};

export type NleStudioProgrammeStateResponse = {
  readonly generation: string;
  readonly state: import("@hypit/picture-program").PictureProgramState;
  readonly presentation: NleStudioProgrammePresentation;
};

export type NleStudioProgrammePresentation = {
  readonly width: number;
  readonly height: number;
  readonly background: string;
  readonly fps: number;
  readonly density: number;
  readonly draft: boolean;
  readonly sourceRenditions: Readonly<Record<string, NleStudioProgrammeSourceRendition>>;
  readonly lookAhead: number;
  readonly samples: readonly NleStudioProgrammeSample[];
  readonly placements: readonly NleStudioPlacementBinding[];
  readonly window: string;
  readonly start: number;
  readonly end: number;
  readonly frameCount: number;
};

export type NleStudioProgrammeDeviceState = "ready" | "recovering" | "failed";

/** Strongly-typed control messages sent from the Studio preview hook to the Programme Worker controller. */
export type ParentToProgrammeMessage =
  | {
      readonly kind: "programme-update";
      readonly generation: string;
      readonly frame: number;
      readonly base: string;
    }
  | {
      readonly kind: "programme-density";
      readonly generation: string;
      readonly density: number;
    }
  | {
      readonly kind: "programme-renditions";
      readonly generation: string;
    }
  | {
      readonly kind: "programme-segments";
      readonly generation: string;
      readonly segments?: NleStudioRenderSegmentsProjection;
    }
  | {
      readonly kind: "programme-override";
      readonly generation: string;
      readonly frame: number;
      readonly sequence: number;
      readonly transforms?: readonly NleStudioPictureTransform[];
      readonly nodeOverrides?: readonly PictureNodeOverride[];
    }
  | {
      readonly kind: "programme-seek" | "programme-play";
      readonly transforms?: readonly NleStudioPictureTransform[];
      readonly nodeOverrides?: readonly PictureNodeOverride[];
      readonly generation: string;
      readonly frame: number;
      readonly sequence: number;
      readonly transport?: number;
      readonly policyMode?: "realtime" | "paused" | "render-locked";
      readonly internal?: boolean;
    };

/** Strongly-typed status/telemetry messages emitted by the Programme Worker controller to Studio. */
export type ProgrammeToParentMessage =
  | {
      readonly kind: "programme-installed";
      readonly generation: string;
      readonly revision: number;
    }
  | {
      readonly kind: "programme-install-error";
      readonly generation: string;
      readonly target: string;
      readonly message: string;
    }
  | {
      readonly kind: "programme-device-state";
      readonly generation: string;
      readonly state: NleStudioProgrammeDeviceState;
      readonly silent?: boolean;
      readonly gpuBusy?: boolean;
      readonly gpuBackend?: "webgpu" | "webgl2";
      readonly gpuBackendReason?: string;
      readonly hardwareGpu?: boolean;
      readonly gpuVendor?: string;
      readonly gpuArchitecture?: string;
      readonly gpuRenderer?: string;
      readonly isFallbackAdapter?: boolean;
      readonly failureKind?: "secure-context" | "adapter-unavailable" | "device-lost" | "unknown";
      readonly reason?: string;
      readonly message?: string;
    }
  | {
      readonly kind: "programme-presented";
      readonly generation: string;
      readonly sequence: number;
      readonly frame: number;
      readonly frameCount: number;
      readonly transport?: number;
      readonly samples?: readonly NleStudioProgrammeSample[];
      readonly editable?: readonly (readonly [string, NleStudioPlacementBinding["sample"]])[];
    }
  | {
      readonly kind: "programme-override-error";
      readonly generation: string;
      readonly sequence: number;
      readonly message: string;
    }
  | {
      readonly kind: "programme-error";
      readonly generation: string;
      readonly sequence: number;
      readonly transport?: number;
      readonly message: string;
    }
  | {
      /** A stored segment could not be shown and has to be rendered again. */
      readonly kind: "programme-segment-broken";
      readonly generation: string;
      readonly signature: string;
    }
  | {
      readonly kind: "programme-slow-frame";
      readonly generation: string;
      readonly frame: number;
      readonly durationMs: number;
    };

export type NleStudioTransitionPictureEdgeRoom = {
  readonly movingFrames: number;
  readonly roll?: { readonly minimumDeltaFrames: number; readonly maximumDeltaFrames: number };
};

export type NleStudioTransitionPictureRoom = Readonly<Record<string, {
  readonly outgoing?: NleStudioTransitionPictureEdgeRoom;
  readonly incoming?: NleStudioTransitionPictureEdgeRoom;
}>>;

export type NleStudioDeliveryComposition = {
  readonly id: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly durationSeconds: number;
  readonly hasProgramme: boolean;
  readonly hasAudio: boolean;
  readonly audioBuses: readonly { readonly id: string; readonly name: string }[];
};

export type NleStudioDeliveryProjection =
  | ({
      readonly state: "available";
      readonly width: number;
      readonly height: number;
      readonly hasProgramme: boolean;
      readonly compositions: readonly NleStudioDeliveryComposition[];
    } & PictureVideoCapabilities)
  | { readonly state: "unavailable" };

export type NleStudioClipboardProjection = {
  readonly items: number;
  readonly groups: number;
};

export type NleStudioDropDestination = DefinedOperation<"media.drop">["target"];

export type NleStudioTimeRange = { readonly minimum: ExactTemporalValue; readonly maximum: ExactTemporalValue };

/** A speed in source seconds per Item second, anchored to a source position. */
export type NleStudioSpeedPoint = DefinedOperation<"timeline.speed-curve">["points"][number];

export type NleStudioSpeedCurve = {
  readonly start: ExactTemporalValue;
  readonly points: readonly (NleStudioSpeedPoint & { readonly itemTime: ExactTemporalValue })[];
};

export type NleStudioCrossfadeAudioRoom = {
  /** Available audio headroom (in edit frames) past the cut on the outgoing clip. */
  readonly outgoingTailFrames: number;
  /** Available audio headroom (in edit frames) before the cut on the incoming clip. */
  readonly incomingLeadFrames: number;
};

export type NleStudioValueChannelProjection = {
  readonly id: string;
  readonly name?: string;
  readonly type: import("../animated.js").NleAnimatedValueType;
  readonly loop?: import("../animated.js").NleAnimationLoop;
  readonly keyframeCount: number;
  readonly track: import("../animated.js").NleKeyframeAnimatedTrack;
  readonly referencedBy: readonly { readonly label: string }[];
};

export type NleStudioClosableGap = {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly at: ExactTemporalValue;
};

export type NleStudioItemTimingCapability = {
  readonly posterize: boolean;
  readonly reconstruction: boolean;
};

export type NleStudioTimelineProjection = {
  readonly scene: NleTimelineScene;
  readonly canReturn: boolean;
  readonly compositions: readonly {
    readonly id: string;
    readonly name: string;
    readonly canvas: NleCanvas;
    readonly colorSpace: import("../types.js").NlePictureColorSpace;
    readonly displayTransform: import("../types.js").NlePictureDisplayTransform;
    readonly referenced: boolean;
    readonly canInsert: boolean;
  }[];
  readonly retimeRates: Readonly<Record<string, TemporalRate>>;
  readonly speedCurves: Readonly<Record<string, NleStudioSpeedCurve>>;
  /** Backend-verified Picture/Signal Item timing capabilities (including wrapped, multi-piece, and frozen clips). */
  readonly timingCapabilities: Readonly<Record<string, NleStudioItemTimingCapability>>;
  /** Enabled sampled Media Picture Items on unlocked Tracks eligible for freeze-frame checks. */
  readonly freezableItems: readonly string[];
  /** Backend-verified closable gaps per unlocked Track, honoring linked-group and lock constraints. */
  readonly closableGaps: Readonly<Record<string, readonly NleStudioClosableGap[]>>;
  /** Active-Composition Media Items resolved to Project Media Catalog identities by the Product backend. */
  readonly itemMedia: readonly { readonly item: string; readonly media: string }[];
  readonly previewSources: Readonly<Record<string, NleStudioTimelinePreview>>;
  readonly transitionTitles: Readonly<Record<string, string>>;
  readonly trimRanges: Readonly<Record<string, Partial<Record<"start" | "end", NleStudioTimeRange>>>>;
  readonly rollRanges: Readonly<Record<string, NleStudioTimeRange>>;
  readonly transitionDurationRanges: Readonly<Record<string, NleStudioTimeRange>>;
  readonly crossfadeDurationRanges: Readonly<Record<string, NleStudioTimeRange>>;
  readonly crossfadeAudioRoom: Readonly<Record<string, NleStudioCrossfadeAudioRoom>>;
  /** Composition-level shared `<val>` channels, present only when declared. */
  readonly values?: readonly NleStudioValueChannelProjection[];
};

type TimelineSourceClock = { readonly sourceTime: TemporalMap; readonly duration: ExactTemporalValue };

type TimelineMediaPictureSource = {
  readonly media: string;
  readonly version?: string;
  readonly displayAspectRatio: number;
} & Partial<TimelineSourceClock>;

export type NleStudioRenderedAudioSource = {
  readonly target: { readonly kind: "composition"; readonly composition: string };
  readonly version: string;
};

export type NleStudioTimelineAudioPreviewSource = TimelineSourceClock & (
  | { readonly media: string; readonly version?: string; readonly audioStream?: number }
  | NleStudioRenderedAudioSource
);

export type NleStudioRenderedPictureTarget =
  | { readonly kind: "composition"; readonly composition: string }
  | { readonly kind: "component"; readonly composition: string; readonly item: string };

type TimelineRenderedPictureSource = {
  readonly version: string;
  readonly displayAspectRatio?: number;
} & (
  | (TimelineSourceClock & { readonly target: Extract<NleStudioRenderedPictureTarget, { kind: "composition" }> })
  | { readonly target: Extract<NleStudioRenderedPictureTarget, { kind: "component" }>; readonly range: TemporalRange;
      readonly duration?: never; readonly sourceTime?: never }
);

export type NleStudioTimelinePicturePreviewSource = TimelineMediaPictureSource | TimelineRenderedPictureSource;

export type NleStudioTimelinePreview = {
  readonly start: ExactTemporalValue;
  readonly picture?: NleStudioTimelinePicturePreviewSource;
  readonly audio?: NleStudioTimelineAudioPreviewSource;
};

export type NleStudioStatus = NleEditingSurfaceStatus & {
  readonly draft?: import("@hypit/nle/surface").NleDraftProjection;
};

/** Complete finite projection used to open one NLE Studio Product Session. */
export type NleStudioOpenProjection = {
  readonly project: {
    readonly name: string;
    readonly document: string;
    readonly rootComposition: string;
    /** Project Media identities referenced anywhere in this NLE document. */
    readonly usedMedia: readonly string[];
  };
  readonly status: NleStudioStatus;
  readonly timeline: NleStudioTimelineProjection;
  readonly canvas: NleCanvasScene;
  readonly media: NleStudioMediaProjection;
  readonly catalog: NleStudioCatalogProjection;
  readonly preview: NleStudioPreviewProjection;
  readonly delivery: NleStudioDeliveryProjection;
  readonly clipboard: NleStudioClipboardProjection;
};

export type NleStudioPlayableMediaProjection = {
  readonly resource: string;
  readonly origin: "source" | "proxy" | "remux" | "transcode";
  readonly audioResource?: string;
  readonly pendingProxy?: boolean;
  /** Why no smaller copy for smooth playback exists. It is tried again only on request. */
  readonly proxyFailure?: string;
};

export type NleStudioSingleObservationRequest =
  | { readonly kind: "open" }
  | { readonly kind: "project" }
  | { readonly kind: "status" }
  | { readonly kind: "timeline" }
  | { readonly kind: "timeline-drop"; readonly drop: NleStudioTimelineDrop }
  | { readonly kind: "media-drop"; readonly drop: NleStudioMediaDrop }
  | { readonly kind: "timeline-cuts"; readonly cut: NleStudioTimelineCut }
  | { readonly kind: "composition-actions"; readonly selection: NleStudioCompositionSelection }
  | { readonly kind: "canvas" }
  | { readonly kind: "inspector"; readonly item: string }
  | { readonly kind: "transition-inspector"; readonly transition: string }
  | { readonly kind: "track-inspector"; readonly track: string }
  | { readonly kind: "audio-mix-inspector" }
  | { readonly kind: "media" }
  | { readonly kind: "media.playable"; readonly media: string }
  | { readonly kind: "catalog" }
  | { readonly kind: "preview"; readonly tier?: NleStudioPreviewTier }
  | { readonly kind: "delivery" }
  | { readonly kind: "action"; readonly handle: string }
  | { readonly kind: "clipboard" };

export type NleStudioObservationRequest =
  | NleStudioSingleObservationRequest
  | { readonly kind: "batch"; readonly requests: readonly NleStudioSingleObservationRequest[] };

export type NleStudioSingleObservation =
  | { readonly kind: "open"; readonly value: NleStudioOpenProjection }
  | { readonly kind: "project"; readonly value: NleStudioOpenProjection["project"] }
  | { readonly kind: "status"; readonly value: NleStudioStatus }
  | { readonly kind: "timeline"; readonly value: NleStudioTimelineProjection }
  | { readonly kind: "timeline-drop"; readonly value: NleStudioDropDestination }
  | { readonly kind: "media-drop"; readonly value: NleStudioMediaDropPreview }
  | { readonly kind: "timeline-cuts"; readonly value: NleStudioTimelineCutsProjection }
  | { readonly kind: "composition-actions"; readonly value: NleStudioCompositionActionsProjection }
  | { readonly kind: "canvas"; readonly value: NleCanvasScene }
  | { readonly kind: "inspector"; readonly value: NleInspectorScene }
  | { readonly kind: "transition-inspector"; readonly value: NleTransitionInspectorScene }
  | { readonly kind: "track-inspector"; readonly value: NleTrackInspectorScene }
  | { readonly kind: "audio-mix-inspector"; readonly value: NleAudioMixInspectorScene }
  | { readonly kind: "media"; readonly value: NleStudioMediaProjection }
  | { readonly kind: "media.playable"; readonly value: NleStudioPlayableMediaProjection }
  | { readonly kind: "catalog"; readonly value: NleStudioCatalogProjection }
  | { readonly kind: "preview"; readonly value: NleStudioPreviewProjection }
  | { readonly kind: "delivery"; readonly value: NleStudioDeliveryProjection }
  | { readonly kind: "action"; readonly value: NleStudioActionObservation }
  | { readonly kind: "clipboard"; readonly value: NleStudioClipboardProjection };

export type NleStudioBatchObservationResult =
  | { readonly ok: true; readonly observation: NleStudioSingleObservation }
  | { readonly ok: false; readonly error: string };

export type NleStudioObservation =
  | NleStudioSingleObservation
  | { readonly kind: "batch"; readonly results: readonly NleStudioBatchObservationResult[] };

export type NleStudioInvalidation =
  | "project"
  | "timeline"
  | "canvas"
  | "inspector"
  | "media"
  | "catalog"
  | "shelf"
  | "preview"
  | "delivery"
  | "clipboard";

export type NleStudioOperationReceipt = {
  readonly operation: string;
  readonly status: NleStudioStatus;
  readonly projectChanged: boolean;
  readonly invalidated: readonly NleStudioInvalidation[];
  readonly sessionChangeId?: number;
  readonly result?: Readonly<Record<string, string | number | boolean>>;
};

export type NleStudioProjectionEvent = {
  readonly scope: "product" | "project";
  readonly kind: string;
  readonly status: NleStudioStatus;
  readonly invalidated: readonly NleStudioInvalidation[];
  readonly eventSeq?: number;
  readonly sessionChangeId?: number;
  readonly ownSession?: boolean;
  readonly generation?: number;
  readonly draftId?: string;
};

export type NleStudioDraftResponse = {
  readonly draft?: import("@hypit/nle/surface").NleDraftProjection;
  readonly preview: NleStudioPreviewProjection;
  readonly receipt?: NleStudioOperationReceipt;
  readonly liveOverrides?: {
    readonly generation: string;
    readonly overrides: readonly PictureNodeOverride[];
  };
};

export type NleStudioCommandRequest = {
  readonly command: NleEditingSurfaceCommand;
};

export type NleStudioTimelineDrop = NleStudioCompositionOperation & DefinedOperation<"timeline.drop">;

type NleStudioCompositionOperation = {
  readonly expectedRevision: string;
  readonly composition: string;
};

export type NleStudioCompositionSelection = NleStudioCompositionOperation & {
  readonly items: readonly string[];
};

export type NleStudioMediaDrop = NleStudioCompositionOperation & DefinedOperation<"media.drop">;

export type NleStudioMediaDropPreview = {
  readonly target: NleStudioDropDestination;
  readonly medium: "picture" | "audio";
  readonly startFrame: number;
  readonly durationFrames: number;
  readonly preview?: NleStudioTimelinePreview;
  readonly shifted: readonly string[];
};

type CompositionActionAvailability = { readonly available: true }
  | { readonly available: false; readonly diagnostic: string };

export type NleStudioCompositionActionsProjection = {
  readonly compound: CompositionActionAvailability;
  readonly nested?: {
    readonly item: string;
    readonly makeUnique: CompositionActionAvailability;
    readonly explode: CompositionActionAvailability;
  };
};

export type NleStudioTimelineCut = NleStudioCompositionOperation & {
  readonly items: readonly string[];
  readonly at: ExactTemporalValue;
};

export type NleStudioTimelineCutsProjection = {
  readonly items: readonly string[];
  readonly split: boolean;
  readonly trimStart: boolean;
  readonly trimEnd: boolean;
  readonly rippleRemove: boolean;
  readonly freeze?: { readonly item: string } & (
    { readonly available: true } | { readonly available: false; readonly diagnostic: string }
  );
};

export type NleStudioTimelineEdit = NleStudioCompositionOperation & DefinedOperation<
  "timeline.trim" | "timeline.slip" | "timeline.retime" | "timeline.speed-curve" | "timeline.roll" | "timeline.ripple-trim"
  | "timeline.split" | "timeline.remove" | "timeline.ripple-remove" | "timeline.close-gap"
>;

export type NleStudioSpeedEdit = Extract<NleStudioTimelineEdit, { kind: "timeline.retime" | "timeline.speed-curve" }>;

export type NleStudioAnimateTarget = DefinedOperation<"animate.set">["target"];
export type NleStudioAttributeField = DefinedOperation<"attributes.paste">["fields"][number];

export type NleStudioOperation = NleStudioCompositionOperation &
  (DefinedOperation<Exclude<DefinedKind, "project.transact">> | SessionOperation);
export type NleStudioBatchStep = DefinedOperation;
export { isNleSessionOnlyKind } from "./operations.js";

export type NleStudioProcessTarget = DefinedOperation<"process.remove">["target"];
export type NleStudioProcessMaterializeTarget = DefinedOperation<"process.materialize">["target"];
type WithoutComposition<Op> = Op extends unknown ? Omit<Op, "composition"> : never;
type ProcessEdit<K extends DefinedKind> = WithoutComposition<DefinedOperation<K>>;
export type NleStudioProcessEdit = ProcessEdit<"process.move" | "process.remove" | "process.update" | "process.timing">;

export type NleStudioApplyRequest = {
  readonly composition?: string;
  readonly expectedRevision?: string;
  readonly dryRun?: boolean;
  readonly operations: readonly NleStudioBatchStep[];
};

export type NleStudioApplyStepSummary = {
  readonly index: number;
  readonly kind: string;
  readonly commands: number;
  readonly result?: NleStudioOperationReceipt["result"];
};

export type NleStudioApplyResponse = {
  readonly dryRun: boolean;
  readonly document: string;
  readonly composition: string;
  readonly baseRevision: string;
  readonly revision: string;
  readonly commandCount: number;
  readonly checks: {
    readonly itemAnimationTracks: { readonly checked: number; readonly undeclared: number };
    readonly delivery: "not-checked";
  };
  readonly steps: readonly NleStudioApplyStepSummary[];
  readonly summary: {
    readonly tracks: number;
    readonly items: number;
    readonly transitions: number;
    readonly crossfades: number;
    readonly audioBuses: number;
    readonly durationSeconds: number;
    readonly totalFrames: number;
  };
};

export type NleStudioUndoRequest = {
  readonly expectedRevision?: string;
  readonly steps?: number;
};

export type NleStudioUndoResponse = {
  readonly action: "undo" | "redo";
  readonly document: string;
  readonly stepsApplied: number;
  readonly baseRevision: string;
  readonly revision: string;
  readonly undo: number;
  readonly redo: number;
};

export type NleDocumentObservation = {
  readonly revision: string;
  readonly composition: string;
  readonly editRate: TemporalRate;
  readonly canvas: NleCanvas;
  readonly totalFrames: number;
};

export type NleStudioInspectRequest =
  | { readonly mode: "document"; readonly composition?: string }
  | { readonly mode: "overview"; readonly composition?: string }
  | { readonly mode: "svml"; readonly composition?: string }
  | { readonly mode: "item"; readonly composition?: string; readonly item: string; readonly compact?: boolean }
  | { readonly mode: "track"; readonly composition?: string; readonly track: string }
  | { readonly mode: "mix"; readonly composition?: string }
  | { readonly mode: "at"; readonly composition?: string; readonly at: ExactTemporalValue };

export type NleStudioRenderedPreviewRequest =
  | {
      readonly kind: "picture.slot";
      readonly target: NleStudioRenderedPictureTarget;
      readonly version: string;
      readonly samplesPerSecond: PicturePreviewRate;
      readonly slot: number;
    }
  | {
      readonly kind: "audio.block";
      readonly target: { readonly kind: "composition"; readonly composition: string };
      readonly version: string;
      readonly samplesPerPeak: number;
      readonly block: number;
    };

export type NleStudioActionRequest = {
  readonly kind: "delivery";
  readonly expectedRevision: string;
  /** Project-relative output path, or a file that the requesting remote browser saves itself. */
  readonly destination: string | { readonly kind: "browser" };
  /** Render client id of the browser tab that asked for the delivery. */
  readonly clientId?: string;
  readonly profile: PictureDeliveryProfile;
  readonly composition?: string;
  readonly range?: TemporalRange;
  readonly renderer?: PictureVideoRenderer;
  readonly overwrite?: boolean;
};

export type NleStudioActionKind = NleStudioActionRequest["kind"];
type NleStudioDeliveryProgress = { readonly phase: "prepare" } | PictureVideoExecutionProgress;
export type NleStudioDeliveryOutputEntry = {
  readonly path: string;
  readonly resource: string;
  readonly mediaType: string;
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly frame?: number;
  readonly seconds?: number;
  readonly page?: number;
  readonly pages?: number;
  readonly frames?: readonly { readonly frame: number; readonly seconds: number }[];
};

export type NleStudioDeliveryActionObservation = { readonly handle: string; readonly kind: "delivery" } & (
  | { readonly state: "queued"; readonly cancelling?: true }
  | { readonly state: "running"; readonly progress: NleStudioDeliveryProgress; readonly cancelling?: true }
  | { readonly state: "complete"; readonly result: {
    readonly resource: string;
    readonly mediaType: string;
    readonly execution: PictureVideoExecutionReport;
    readonly stems?: readonly {
      readonly bus: string;
      readonly name: string;
      readonly path: string;
      readonly resource: string;
      readonly mediaType: string;
      readonly size: number;
    }[];
    readonly outputs?: readonly NleStudioDeliveryOutputEntry[];
    readonly warnings?: readonly import("./fidelity-diagnostics.js").NleRenderFidelityWarning[];
  } }
  | {
      /** Rendered in the requesting remote browser, which joins the pieces into the finished file. */
      readonly state: "ready";
      readonly browser: PictureBrowserDelivery;
      readonly warnings?: readonly import("./fidelity-diagnostics.js").NleRenderFidelityWarning[];
    }
  | { readonly state: "failed"; readonly diagnostic: string }
  | { readonly state: "cancelled" }
);
export type NleStudioActionObservation = NleStudioDeliveryActionObservation;

export type NleStudioActionEvent = {
  readonly scope: "action";
  readonly kind: NleStudioActionKind;
  readonly action: Pick<NleStudioActionObservation, "handle" | "state"> & {
    readonly progress?: NleStudioDeliveryProgress;
    readonly cancelling?: true;
  };
};

export type NleStudioSegmentCacheEvent = {
  readonly scope: "segment-cache";
  readonly composition: string;
  readonly segments: NleStudioRenderSegmentsProjection;
};

export type NleStudioEvent =
  | NleStudioProjectionEvent
  | NleStudioActionEvent
  | NleStudioSegmentCacheEvent;
export type NleStudioEventListener = (event: NleStudioEvent) => void;

export type NleStudioErrorResponse = {
  readonly error: string;
  readonly code: string;
  readonly category: import("@hypit/project").ErrorCategory;
  readonly owner: string;
  readonly subject?: Readonly<Record<string, string>>;
};
