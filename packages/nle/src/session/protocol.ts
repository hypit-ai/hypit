import type {
  NleEditingSurfaceCommand,
  NleEditingSurfaceStatus,
} from "../surface/index.js";
import type {
  NleAudioMixInspectorScene,
  NleCanvasScene,
  NleComponentDefinition,
  NleComponentMediaInput,
  NleInspectorScene,
  NleTimelineScene,
  NleTrackInspectorScene,
  NleTransitionInspectorScene,
} from "../surface/index.js";
import type { HtmlDeliveryProfile, HtmlVideoCapabilities, HtmlVideoExecutionProgress, HtmlVideoExecutionReport, HtmlVideoRenderer } from "@hypit/picture-program/video";
import type { PicturePreviewRate, VideoPictureInterpretation, VideoRenditionTransport } from "@hypit/media";
import type {
  NleAdjustTrackRole,
  NleAudioCrossfadeCurve,
  NleAudioSend,
  NleCanvas,
  NleCommand,
  NleEffectMask,
  NlePictureBlendMode,
  NlePictureCrop,
  NlePictureLayout,
  NlePictureTrackRole,
  NleProcessControlTime,
  NleProcessScope,
  PackageSymbol,
} from "../index.js";
import type { ProjectMediaLibrarySnapshot } from "@hypit/media/asset/service";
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
  readonly pictureVersion?: string;
  readonly audioVersion?: string;
  readonly duration?: ExactTemporalValue;
  readonly durationFrames?: number;
  readonly resource?: string;
  readonly diagnostic?: string;
};

export type NleStudioComponentInputsProjection = {
  readonly item: string;
  readonly editable: boolean;
  readonly inputs: readonly (NleComponentMediaInput & { readonly media?: string })[];
};

export type NleStudioMediaProjection = {
  readonly generation: number;
  readonly derivedViews: boolean;
  readonly removeAssets: boolean;
  readonly entries: readonly NleStudioMediaEntry[];
};

export type NleStudioMediaLibraryProjection =
  | ({ readonly state: "available" } & ProjectMediaLibrarySnapshot)
  | { readonly state: "invalid"; readonly diagnostic: string };

export type NleStudioOfferingReference = {
  readonly package: string;
  readonly offering: string;
};

type NleStudioCatalogCard = NleStudioOfferingReference & {
  readonly title: string;
  readonly preview?: { readonly poster: string; readonly motion?: string };
};

export type NleStudioComponentCatalogEntry = NleStudioCatalogCard & {
  readonly kind: "component";
  readonly role: NleComponentDefinition["role"];
  readonly durationFrames: number;
};

export type NleStudioProcessCatalogEntry = NleStudioCatalogCard & {
  readonly kind: "process";
  readonly medium: "picture" | "audio";
  readonly scopes: readonly NleProcessScope[];
  readonly temporal: boolean;
};

export type NleStudioAdjustCatalogEntry = NleStudioCatalogCard & {
  readonly kind: "adjust";
  readonly role: NleAdjustTrackRole;
  readonly onItem?: "picture" | "audio";
  readonly durationFrames: number;
};

export type NleStudioTransitionCatalogEntry = NleStudioCatalogCard & {
  readonly kind: "transition";
};

export type NleStudioCatalogEntry = NleStudioComponentCatalogEntry | NleStudioProcessCatalogEntry
  | NleStudioAdjustCatalogEntry | NleStudioTransitionCatalogEntry;

export type NleStudioCatalogProjection = {
  readonly entries: readonly NleStudioCatalogEntry[];
  readonly diagnostics: readonly (NleStudioOfferingReference & {
    readonly kind: "preview"; readonly asset: "poster" | "motion"; readonly path: string; readonly message: string;
  })[];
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
  readonly url?: string;
};

export type NleStudioRenderSegmentsProjection = {
  readonly composition: string;
  readonly totalFrames: number;
  readonly revision: number;
  readonly segments: readonly NleStudioRenderSegmentEntry[];
};

export type NleStudioProgrammeProjection = {
  readonly contentRevision: number;
  readonly draft?: import("@hypit/nle/surface").NleDraftProjection;
  readonly generation: string;
  readonly composition: string;
  readonly projectRevision: number;
  readonly document: string;
  readonly tier: NleStudioPreviewTier;
  readonly proxyGeneration?: number;
};

export type NleStudioProgrammeSample = readonly [
  item: string,
  extent: { readonly width: number; readonly height: number },
];

export type NleStudioProgrammeSourceRendition = {
  readonly url: string;
  readonly transport: VideoRenditionTransport;
  readonly interpretation: VideoPictureInterpretation;
};

export type NleStudioProgrammePresentation = {
  readonly width: number;
  readonly height: number;
  readonly background?: string;
  readonly fps: number;
  readonly density: number;
  readonly draft: boolean;
  readonly sourceRenditions: Readonly<Record<string, NleStudioProgrammeSourceRendition>>;
  readonly lookAhead: number;
  readonly samples: readonly NleStudioProgrammeSample[];
  readonly itemNodes?: Readonly<Record<string, string>>;
  readonly window: string;
  readonly start: number;
  readonly end: number;
  readonly frameCount: number;
};

export type NleStudioProgrammeDeviceState = "ready" | "recovering" | "failed";

/** Strongly-typed control messages sent from the Studio parent frame to the sandboxed programme iframe. */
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
      readonly kind: "programme-recover";
      readonly generation: string;
    }
  | {
      readonly kind: "programme-live-transform";
      readonly generation: string;
      readonly transforms: readonly (readonly [string, readonly number[]])[];
    }
  | {
      readonly kind: "programme-seek" | "programme-play";
      readonly generation: string;
      readonly frame: number;
      readonly sequence: number;
      readonly transport?: number;
      readonly policyMode?: "realtime" | "paused" | "render-locked";
      readonly internal?: boolean;
    };

/** Strongly-typed status/telemetry messages sent from the sandboxed programme iframe to the Studio parent frame. */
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
      readonly recovered?: boolean;
      readonly silent?: boolean;
      readonly gpuBusy?: boolean;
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
    }
  | {
      readonly kind: "programme-error";
      readonly generation: string;
      readonly sequence: number;
      readonly transport?: number;
      readonly message: string;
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

export type NleStudioDeliveryProjection =
  | ({ readonly state: "available"; readonly width: number; readonly height: number; readonly hasProgramme: boolean } & HtmlVideoCapabilities)
  | { readonly state: "unavailable" };

export type NleStudioClipboardProjection = {
  readonly items: number;
  readonly groups: number;
};

export type NleStudioDropDestination =
  | { readonly track: string }
  | { readonly gap: true; readonly before?: string };

export type NleStudioTimeRange = { readonly minimum: ExactTemporalValue; readonly maximum: ExactTemporalValue };

/** A speed in source seconds per Item second, anchored to a source position. */
export type NleStudioSpeedPoint = { readonly source: ExactTemporalValue; readonly rate: TemporalRate };

export type NleStudioSpeedCurve = {
  readonly start: ExactTemporalValue;
  readonly points: readonly (NleStudioSpeedPoint & { readonly itemTime: ExactTemporalValue })[];
};

export type NleStudioTimelineProjection = {
  readonly scene: NleTimelineScene;
  readonly canReturn: boolean;
  readonly compositions: readonly {
    readonly id: string;
    readonly name: string;
    readonly canvas: NleCanvas;
    readonly referenced: boolean;
    readonly canInsert: boolean;
  }[];
  readonly retimeRates: Readonly<Record<string, TemporalRate>>;
  readonly speedCurves: Readonly<Record<string, NleStudioSpeedCurve>>;
  /** Active-Composition Media Items resolved to Project Media Catalog identities by the Product backend. */
  readonly itemMedia: readonly { readonly item: string; readonly media: string }[];
  readonly previewSources: Readonly<Record<string, NleStudioTimelinePreview>>;
  readonly transitionTitles: Readonly<Record<string, string>>;
  readonly trimRanges: Readonly<Record<string, Partial<Record<"start" | "end", NleStudioTimeRange>>>>;
  readonly rollRanges: Readonly<Record<string, NleStudioTimeRange>>;
  readonly transitionDurationRanges: Readonly<Record<string, NleStudioTimeRange>>;
  readonly crossfadeDurationRanges: Readonly<Record<string, NleStudioTimeRange>>;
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
  | { readonly media: string; readonly version?: string }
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
  /** Last write time of the accepted SVML document. */
  readonly savedAt: string;
  readonly persistence: import("@hypit/nle").NleSaveStatus | { readonly state: "manual" };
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
  readonly mediaLibrary: NleStudioMediaLibraryProjection;
  readonly catalog: NleStudioCatalogProjection;
  readonly preview: NleStudioPreviewProjection;
  readonly delivery: NleStudioDeliveryProjection;
  readonly clipboard: NleStudioClipboardProjection;
};

export type NleStudioSingleObservationRequest =
  | { readonly kind: "open" }
  | { readonly kind: "project" }
  | { readonly kind: "status" }
  | { readonly kind: "timeline" }
  | { readonly kind: "timeline-drop"; readonly drop: NleStudioTimelineDrop }
  | { readonly kind: "media-drop"; readonly drop: NleStudioMediaDrop }
  | { readonly kind: "timeline-cuts"; readonly cut: NleStudioTimelineCut }
  | { readonly kind: "timeline-speed"; readonly edit: NleStudioSpeedEdit }
  | { readonly kind: "composition-actions"; readonly selection: NleStudioCompositionSelection }
  | { readonly kind: "canvas" }
  | { readonly kind: "inspector"; readonly item: string }
  | { readonly kind: "transition-inspector"; readonly transition: string }
  | { readonly kind: "track-inspector"; readonly track: string }
  | { readonly kind: "audio-mix-inspector" }
  | { readonly kind: "component-inputs"; readonly item: string }
  | { readonly kind: "media" }
  | { readonly kind: "media-library" }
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
  | { readonly kind: "timeline-speed"; readonly value: NleStudioSpeedAvailability }
  | { readonly kind: "composition-actions"; readonly value: NleStudioCompositionActionsProjection }
  | { readonly kind: "canvas"; readonly value: NleCanvasScene }
  | { readonly kind: "inspector"; readonly value: NleInspectorScene }
  | { readonly kind: "transition-inspector"; readonly value: NleTransitionInspectorScene }
  | { readonly kind: "track-inspector"; readonly value: NleTrackInspectorScene }
  | { readonly kind: "audio-mix-inspector"; readonly value: NleAudioMixInspectorScene }
  | { readonly kind: "component-inputs"; readonly value: NleStudioComponentInputsProjection }
  | { readonly kind: "media"; readonly value: NleStudioMediaProjection }
  | { readonly kind: "media-library"; readonly value: NleStudioMediaLibraryProjection }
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
  | "media-library"
  | "catalog"
  | "preview"
  | "delivery"
  | "clipboard";

export type NleStudioOperationReceipt = {
  readonly operation: string;
  readonly status: NleStudioStatus;
  readonly projectChanged: boolean;
  readonly invalidated: readonly NleStudioInvalidation[];
  readonly result?: Readonly<Record<string, string | number | boolean>>;
};

export type NleStudioProjectionEvent = {
  readonly scope: "product" | "project";
  readonly kind: string;
  readonly status: NleStudioStatus;
  readonly invalidated: readonly NleStudioInvalidation[];
  readonly generation?: number;
  readonly draftId?: string;
};

export type NleStudioDraftResponse = {
  readonly draft?: import("@hypit/nle/surface").NleDraftProjection;
  readonly preview: NleStudioPreviewProjection;
  readonly receipt?: NleStudioOperationReceipt;
};

export type NleStudioCommandRequest = {
  readonly command: NleEditingSurfaceCommand;
};

export type NleStudioTimelineDrop = {
  readonly kind: "timeline.drop";
  readonly expectedProjectRevision: number;
  readonly composition: string;
  readonly anchor: string;
  readonly items: readonly string[];
  readonly delta: ExactTemporalValue;
  readonly alignment?: { readonly item: string; readonly edge: "start" | "end"; readonly neighbor: string };
  readonly target:
    | { readonly kind: "track"; readonly track: string }
    | { readonly kind: "gap"; readonly before?: string };
};

type NleStudioCompositionOperation = {
  readonly expectedProjectRevision: number;
  readonly composition: string;
};

export type NleStudioCompositionSelection = NleStudioCompositionOperation & {
  readonly items: readonly string[];
};

export type NleStudioMediaDrop = NleStudioCompositionOperation & {
  readonly kind: "media.drop";
  readonly media: string;
  readonly at: ExactTemporalValue;
  readonly target: NleStudioDropDestination;
};

export type NleStudioMediaDropPreview = {
  readonly target: NleStudioDropDestination;
  readonly role: "picture" | "audio";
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
  readonly freeze?: { readonly item: string } & (
    { readonly available: true } | { readonly available: false; readonly diagnostic: string }
  );
};

type NleStudioTimedPlacement = NleStudioCompositionOperation & {
  readonly track?: string;
  readonly at: ExactTemporalValue;
  readonly durationFrames?: number;
};

type NleStudioOfferingPlacement = Omit<NleStudioTimedPlacement, "track"> & {
  readonly target?: NleStudioDropDestination;
};

type NleStudioOfferingOverride = {
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly name?: string;
  readonly assets?: Readonly<Record<string, string>>;
};

type NleStudioPresentPlacement = NleStudioTimedPlacement & (
  | { readonly insertTracks?: never }
  | { readonly track: string; readonly insertTracks: readonly string[] }
);

export type NleStudioTimelineEdit = NleStudioCompositionOperation & (
  | { readonly kind: "timeline.trim"; readonly items: readonly string[]; readonly edge: "start" | "end"; readonly at: ExactTemporalValue }
  | { readonly kind: "timeline.slip"; readonly item: string; readonly delta: ExactTemporalValue }
  | { readonly kind: "timeline.retime"; readonly item: string; readonly rate: TemporalRate }
  | { readonly kind: "timeline.speed-curve"; readonly item: string; readonly points: readonly NleStudioSpeedPoint[] }
  | { readonly kind: "timeline.roll"; readonly left: string; readonly right: string; readonly at: ExactTemporalValue }
  | { readonly kind: "timeline.ripple-trim"; readonly item: string; readonly tracks: readonly string[]; readonly at: ExactTemporalValue }
  | { readonly kind: "timeline.split"; readonly items: readonly string[]; readonly at: ExactTemporalValue }
  | { readonly kind: "timeline.remove"; readonly items: readonly string[] }
  | { readonly kind: "timeline.ripple-remove"; readonly items: readonly string[]; readonly tracks: readonly string[] }
  | { readonly kind: "timeline.close-gap"; readonly tracks: readonly string[]; readonly at: ExactTemporalValue }
);

export type NleStudioSpeedEdit = Extract<NleStudioTimelineEdit, { kind: "timeline.retime" | "timeline.speed-curve" }>;
export type NleStudioSpeedAvailability =
  | { readonly available: true; readonly duration: ExactTemporalValue }
  | { readonly available: false; readonly diagnostic: string };

export type NleStudioAttributeField =
  | "layout"
  | "crop"
  | "opacity"
  | "blendMode"
  | "pictureProcesses"
  | "audioProcesses"
  | "retime";

export type NleStudioOperation =
  | NleStudioTimelineDrop
  | NleStudioMediaDrop
  | NleStudioTimelineEdit
  | (NleStudioCompositionOperation & {
      readonly kind: "timeline.rate-stretch";
      readonly item: string;
      readonly edge: "start" | "end";
      readonly at: ExactTemporalValue;
      readonly includeGroup?: boolean;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "timeline.slide";
      readonly item: string;
      readonly delta: ExactTemporalValue;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "media.replace";
      readonly item: string;
      readonly media: string;
      readonly fit?: "trim" | "stretch" | "error";
      readonly sourceStart?: "zero" | "preserve";
      readonly includeGroup?: boolean;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "attributes.paste";
      readonly source: string;
      readonly targets: readonly string[];
      readonly fields: readonly NleStudioAttributeField[];
      readonly processMode?: "replace" | "append";
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "item.patch";
      readonly item: string;
      readonly name?: string | null;
      readonly enabled?: boolean;
      readonly layout?: NlePictureLayout;
      readonly crop?: NlePictureCrop | null;
      readonly opacity?: number | null;
      readonly blendMode?: NlePictureBlendMode | null;
      readonly gain?: number | null;
      readonly pan?: number | null;
      readonly parameters?: Readonly<Record<string, unknown>>;
      readonly assets?: Readonly<Record<string, string | null>>;
      readonly mask?: NleEffectMask | null;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "item.setEnabled";
      readonly item: string;
      readonly enabled: boolean;
    })
  /** CLI-only: Studio UI creates Tracks implicitly on drop-insert rather than via track.create. */
  | (NleStudioCompositionOperation & ({
      readonly kind: "track.create";
      readonly id?: string;
      readonly trackKind: "picture";
      readonly role: NlePictureTrackRole;
      readonly name?: string;
      readonly before?: string;
    } | {
      readonly kind: "track.create";
      readonly id?: string;
      readonly trackKind: "audio";
      readonly name?: string;
      readonly before?: string;
      readonly audioBus?: string;
      readonly gain?: number;
      readonly pan?: number;
    }))
  | (NleStudioCompositionOperation & {
      readonly kind: "track.update";
      readonly track: string;
      readonly name?: string | null;
      readonly enabled?: boolean;
      readonly gain?: number | null;
      readonly pan?: number | null;
      readonly animations?: import("../types.js").NleAudioAnimations | null;
      readonly audioBus?: string | null;
      readonly sends?: readonly NleAudioSend[] | null;
    })
  /** CLI-only: Studio UI removes disposable empty Tracks automatically in editing transactions. */
  | (NleStudioCompositionOperation & {
      readonly kind: "track.remove";
      readonly track: string;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "composition.create";
      readonly id?: string;
      readonly name: string;
      readonly width?: number;
      readonly height?: number;
      readonly before?: string;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "composition.update";
      readonly target?: string;
      readonly name?: string;
      readonly canvas?: { readonly width: number; readonly height: number };
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "composition.move";
      readonly target: string;
      readonly before?: string;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "composition.remove";
      readonly target: string;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "project.update";
      readonly name?: string;
      readonly rootComposition?: string;
      readonly editRate?: import("@hypit/temporal/algebra").TemporalRate;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "group.link";
      readonly id?: string;
      readonly items: readonly string[];
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "group.unlink";
      readonly group: string;
      readonly items?: readonly string[];
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "parameter-record.create";
      readonly id?: string;
      readonly name: string;
      readonly target?: "component" | "operator";
      readonly component: PackageSymbol;
      readonly group: string;
      readonly parameters: Readonly<Record<string, unknown>>;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "parameter-record.update";
      readonly record: string;
      readonly parameters: Readonly<Record<string, unknown>>;
      readonly merge?: boolean;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "parameter-record.rename";
      readonly record: string;
      readonly name: string;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "parameter-record.remove";
      readonly record: string;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "media.place-on-new-tracks";
      readonly media: readonly string[];
      readonly at: ExactTemporalValue;
    })
  | (NleStudioCompositionOperation & { readonly kind: "track-lock.set"; readonly track: string; readonly locked: boolean })
  | (NleStudioCompositionOperation & { readonly kind: "track-layout-link.set"; readonly track: string; readonly linked: boolean })
  | (NleStudioCompositionOperation & { readonly kind: "timeline.track-reorder"; readonly track: string; readonly before?: string })
  | (NleStudioCompositionOperation & { readonly kind: "clipboard.copy" | "clipboard.cut"; readonly items: readonly string[] })
  | (NleStudioCompositionOperation & { readonly kind: "clipboard.paste"; readonly at: ExactTemporalValue })
  | (NleStudioPresentPlacement & {
      readonly kind: "media.materialize";
      readonly id?: string;
      readonly media: string;
      readonly layout?: NlePictureLayout;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "media.freeze";
      readonly item: string;
      readonly at: ExactTemporalValue;
      readonly durationFrames?: number;
    })
  | (NleStudioOfferingPlacement & NleStudioOfferingReference & NleStudioOfferingOverride & {
      readonly kind: "component.materialize";
      readonly id?: string;
      readonly duration?: ExactTemporalValue;
      readonly layout?: NlePictureLayout;
      readonly parameterRefs?: readonly string[];
      readonly replaceParameters?: boolean;
    } & (
      | { readonly insertTracks?: never }
      | { readonly target: { readonly track: string }; readonly insertTracks: readonly string[] }
    ))
  | (NleStudioOfferingPlacement & NleStudioOfferingReference & NleStudioOfferingOverride & {
      readonly kind: "adjust.materialize";
      readonly id?: string;
      readonly duration?: ExactTemporalValue;
      readonly mask?: NleEffectMask;
      readonly controlTime?: NleProcessControlTime;
    })
  | (NleStudioCompositionOperation & NleStudioOfferingReference & NleStudioOfferingOverride & {
      readonly kind: "process.materialize";
      readonly id?: string;
      readonly items: readonly string[];
      readonly before?: string;
      readonly mask?: NleEffectMask;
      readonly controlTime?: NleProcessControlTime;
      readonly activeRange?: TemporalRange;
    })
  | (NleStudioCompositionOperation & NleStudioProcessEdit)
  | (NleStudioCompositionOperation & NleStudioOfferingReference & NleStudioOfferingOverride & {
      readonly kind: "track-process.materialize";
      readonly id?: string;
      readonly track: string;
      readonly before?: string;
    })
  | (NleStudioCompositionOperation & NleStudioTrackProcessEdit)
  | (NleStudioCompositionOperation & NleStudioOfferingReference & NleStudioOfferingOverride & {
      readonly kind: "bus-process.materialize";
      readonly id?: string;
      readonly bus: string;
      readonly before?: string;
    })
  | (NleStudioCompositionOperation & NleStudioBusProcessEdit)
  | (NleStudioCompositionOperation & {
      readonly kind: "audio-bus.create";
      readonly id?: string;
      readonly name: string;
      readonly output?: string;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "audio-bus.update";
      readonly bus: string;
      readonly name?: string;
      readonly enabled?: boolean;
      readonly gain?: number | null;
      readonly pan?: number | null;
      readonly animations?: import("../types.js").NleAudioAnimations | null;
      readonly output?: string | null;
      readonly sends?: readonly NleAudioSend[] | null;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "audio-bus.remove";
      readonly bus: string;
    })
  | (NleStudioCompositionOperation & NleStudioOfferingReference & NleStudioOfferingOverride & {
      readonly kind: "transition.materialize";
      readonly durationFrames?: number;
      readonly duration?: ExactTemporalValue;
      readonly audioCrossfade?: boolean | {
        readonly durationFrames?: number;
        readonly duration?: ExactTemporalValue;
        readonly curve?: NleAudioCrossfadeCurve;
      };
    } & (
      | { readonly items: readonly [string, string] }
      | { readonly track: string; readonly at: ExactTemporalValue }
    ))
  | (NleStudioCompositionOperation & NleStudioOfferingReference & NleStudioOfferingOverride & {
      readonly kind: "transition.replace";
      readonly transition: string;
      readonly durationFrames?: number;
      readonly duration?: ExactTemporalValue;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "transition.enable";
      readonly transition: string;
      readonly enabled: boolean;
    })
  | (NleStudioCompositionOperation & {
      readonly kind: "transition.resize"; readonly transition: string; readonly duration: ExactTemporalValue;
    })
  | (NleStudioCompositionOperation & { readonly kind: "transition.remove"; readonly transition: string })
  | (NleStudioCompositionOperation & {
      readonly kind: "crossfade.add";
      readonly id?: string;
      readonly durationFrames?: number;
      readonly duration?: ExactTemporalValue;
      readonly curve?: NleAudioCrossfadeCurve;
    } & (
      | { readonly items: readonly [string, string] }
      | { readonly track: string; readonly at: ExactTemporalValue }
    ))
  | (NleStudioCompositionOperation & {
      readonly kind: "crossfade.update";
      readonly crossfade: string;
      readonly durationFrames?: number;
      readonly duration?: ExactTemporalValue;
      readonly curve?: NleAudioCrossfadeCurve;
      readonly enabled?: boolean;
    })
  | (NleStudioCompositionOperation & { readonly kind: "crossfade.remove"; readonly crossfade: string })
  | (NleStudioPresentPlacement & {
      readonly kind: "composition.materialize";
      readonly source: string;
      readonly durationFrames?: never;
    })
  | (NleStudioCompositionOperation & { readonly kind: "composition.compound"; readonly items: readonly string[]; readonly name: string })
  | (NleStudioCompositionOperation & { readonly kind: "composition.duplicate"; readonly source: string })
  | (NleStudioCompositionOperation & { readonly kind: "composition.make-unique" | "composition.explode"; readonly item: string })
  | (NleStudioCompositionOperation & { readonly kind: "composition.enter"; readonly item: string; readonly at: ExactTemporalValue })
  | (NleStudioCompositionOperation & { readonly kind: "composition.select"; readonly target: string })
  | (NleStudioCompositionOperation & { readonly kind: "composition.return" })
  | (NleStudioCompositionOperation & { readonly kind: "component-media.bind"; readonly item: string; readonly slot: string; readonly media: string })
  | (NleStudioCompositionOperation & { readonly kind: "component-media.unbind"; readonly item: string; readonly slot: string });

export type NleStudioProcessAddress = {
  readonly item: string;
  readonly medium: "picture" | "audio";
  readonly process: string;
};

export type NleStudioProcessEdit = NleStudioProcessAddress & (
  | { readonly kind: "process.enable"; readonly enabled: boolean }
  | { readonly kind: "process.move"; readonly before?: string }
  | { readonly kind: "process.remove" }
  | {
      readonly kind: "process.update";
      readonly enabled?: boolean;
      readonly parameters?: Readonly<Record<string, unknown>>;
      readonly assets?: Readonly<Record<string, string | null>>;
      readonly mask?: NleEffectMask | null;
    }
  | { readonly kind: "process.timing"; readonly edge: "start" | "end"; readonly durationFrames?: number }
  | { readonly kind: "process.timing"; readonly edge: "mapping" }
);

export type NleStudioTrackProcessEdit = {
  readonly track: string;
  readonly process: string;
} & (
  | { readonly kind: "track-process.enable"; readonly enabled: boolean }
  | { readonly kind: "track-process.move"; readonly before?: string }
  | { readonly kind: "track-process.remove" }
  | {
      readonly kind: "track-process.update";
      readonly enabled?: boolean;
      readonly parameters?: Readonly<Record<string, unknown>>;
      readonly assets?: Readonly<Record<string, string | null>>;
    }
);

export type NleStudioBusProcessEdit = {
  readonly bus: string;
  readonly process: string;
} & (
  | { readonly kind: "bus-process.enable"; readonly enabled: boolean }
  | { readonly kind: "bus-process.move"; readonly before?: string }
  | { readonly kind: "bus-process.remove" }
  | { readonly kind: "bus-process.input"; readonly port: string; readonly source: string | null }
  | {
      readonly kind: "bus-process.update";
      readonly enabled?: boolean;
      readonly parameters?: Readonly<Record<string, unknown>>;
      readonly assets?: Readonly<Record<string, string | null>>;
      readonly busInputs?: Readonly<Record<string, string | null>>;
    }
);

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type NleStudioBatchStep =
  | (DistributiveOmit<NleStudioOperation, "expectedProjectRevision" | "composition"> & { readonly composition?: string })
  | { readonly kind: "project.transact"; readonly commands: readonly NleCommand[] };

export type NleStudioApplyRequest = {
  readonly composition?: string;
  readonly expectedProjectRevision?: number;
  readonly dryRun?: boolean;
  readonly save?: boolean;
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
  readonly baseRevision: number;
  readonly revision: number;
  readonly saved: boolean;
  readonly commandCount: number;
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
  readonly steps?: number;
  readonly save?: boolean;
};

export type NleStudioUndoResponse = {
  readonly action: "undo" | "redo";
  readonly document: string;
  readonly stepsApplied: number;
  readonly baseRevision: number;
  readonly revision: number;
  readonly saved: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
};

export type NleStudioInspectRequest =
  | { readonly mode: "overview"; readonly composition?: string }
  | { readonly mode: "item"; readonly composition?: string; readonly item: string }
  | { readonly mode: "track"; readonly composition?: string; readonly track: string }
  | { readonly mode: "mix"; readonly composition?: string }
  | { readonly mode: "at"; readonly composition?: string; readonly at: ExactTemporalValue }
  | { readonly mode: "catalog"; readonly composition?: string };

export type NleStudioSourcePreviewRequest =
  | {
      readonly kind: "media.filmstrip";
      readonly media: string;
      readonly version?: string;
      readonly samplesPerSecond: PicturePreviewRate;
      readonly block: number;
    }
  | {
      readonly kind: "media.waveform";
      readonly media: string;
      readonly version?: string;
      readonly samplesPerPeak: number;
      readonly block: number;
    }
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
  readonly expectedProjectRevision: number;
  readonly destination: string;
  readonly profile: HtmlDeliveryProfile;
  readonly composition?: string;
  readonly range?: TemporalRange;
  readonly renderer?: HtmlVideoRenderer;
};

export type NleStudioActionKind = NleStudioActionRequest["kind"];
type NleStudioDeliveryProgress = { readonly phase: "prepare" } | HtmlVideoExecutionProgress;
export type NleStudioDeliveryActionObservation = { readonly handle: string; readonly kind: "delivery" } & (
  | { readonly state: "queued" }
  | { readonly state: "running"; readonly progress: NleStudioDeliveryProgress }
  | { readonly state: "complete"; readonly result: {
    readonly resource: string;
    readonly mediaType: string;
    readonly execution: HtmlVideoExecutionReport;
    readonly stems?: readonly {
      readonly bus: string;
      readonly name: string;
      readonly path: string;
      readonly mediaType: string;
      readonly size: number;
    }[];
  } }
  | { readonly state: "failed"; readonly diagnostic: string }
  | { readonly state: "cancelled" }
);
export type NleStudioActionObservation = NleStudioDeliveryActionObservation;

export type NleStudioActionEvent = {
  readonly scope: "action";
  readonly kind: NleStudioActionKind;
  readonly action: Pick<NleStudioActionObservation, "handle" | "state"> & { readonly progress?: NleStudioDeliveryProgress };
};

export type NleStudioSegmentCacheEvent = {
  readonly scope: "segment-cache";
  readonly composition: string;
  readonly segments: NleStudioRenderSegmentsProjection;
};

export type NleStudioFeedbackEvent = {
  readonly scope: "feedback";
  readonly kind: "feedback.changed";
};

export type NleStudioEvent =
  | NleStudioProjectionEvent
  | NleStudioActionEvent
  | NleStudioSegmentCacheEvent
  | NleStudioFeedbackEvent;
export type NleStudioEventListener = (event: NleStudioEvent) => void;

export type NleStudioErrorResponse = {
  readonly error: string;
  readonly code?: "document-conflict";
};
