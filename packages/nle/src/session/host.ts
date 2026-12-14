import type { NleDraftRequest } from "../surface/index.js";
import type { NleStudioDraftResponse } from "./protocol.js";
import { mediaFileLabel } from "./media-label.js";
import { openNodeFeedback } from "@hypit/project/comments/node";
import { randomUUID } from "node:crypto";
import { posix, relative, sep } from "node:path";
import type { ApplicationProductProvider } from "@hypit/application";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND } from "@hypit/picture-program";
import type { HtmlFrameExecutor, HtmlRenderSegmentStore, HtmlVideoExecutor } from "@hypit/picture-program/video";
import { filmstripSamplesPerBlock, isPicturePreviewRate, isWaveformPreviewResolution } from "@hypit/media";
import { classifyProductionAssetFile, type NodeProjectAssetService } from "@hypit/media/asset/service/node";
import type { MediaAssetReference } from "@hypit/media/asset";
import type { ProjectMediaAssetEdit, ProjectMediaLibraryEdit } from "@hypit/media/asset/service";
import type { ProjectMediaCatalog, ProjectMediaCatalogEntry } from "@hypit/media/asset/service";
import {
  assertLocalAudioMediaReadExecutable,
  mediaTypeFromFile,
  type LocalMediaToolchainOptions,
} from "@hypit/render-local/media";
import {
  openNleDeliveryService,
  prepareNleCompilation,
  type NleDeliveryActionHandle,
  type NleDeliveryActionObservation,
  type NleDeliveryService,
} from "../delivery/index.js";
import {
  createAdjustMaterialization,
  assertNlePictureLayout,
  applyNleTransaction,
  createComponentMaterialization,
  createCompositionMaterialization,
  createMediaAssetMaterialization,
  defaultNleAudioBusId,
  findNleComposition,
  isNlePicturePresent,
  indexNleComposition,
  indexNleProject,
  nleCompositionDuration,
  nleItemEnd,
  nleLinearTimeMapping,
  nleProcessControlDuration,
  nleTransitionMaximumDuration,
  nleTransitionWindow,
  acceptsNleMediaTrackRole,
  projectNleTime,
  resolveNleCompositionSignals,
  resolveNleProcessTime,
  type NleAssetReference,
  type NleAudioBus,
  type NleAudioBusProcess,
  type NleAudioCrossfade,
  type NleAudioItemProcess,
  type NleAudioTrack,
  type NleCommand,
  type NleComposition,
  type NleEffectMask,
  type NleItem,
  type NlePictureProcess,
  type NlePictureTrack,
  type NlePictureTrackRole,
  type NleProcess,
  type NleProject,
  type NleProjectService,
  type NleSourceTimeBounds,
  type NleTrack,
} from "../index.js";
import {
  assertExactTemporalValue, assertTemporalMapPieces, compareExactTemporalValues, createRationalTemporalMapEvaluator, exactTemporalRational, exactTemporalZero, extrapolateTemporalAffineMapPiece, isAffineTemporalMapPiece, sealLocalTemporalDomain,
  subtractExactTemporalValues, type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  acceptsNleComponentMedia,
  createNleComponentAuthoringContext,
  planNleComponentMediaEdit,
  openNleEditingSurface,
  orderNleTimelineTracks,
  type NleEditingContext,
  NleEditingSurfaceRevisionConflict,
  type NleEditingSurface,
  type NleEditingSurfaceCommand,
  type NleEditingSurfaceReceipt,
} from "../surface/index.js";
import type {
  ProjectDocumentLease,
  ProjectHost,
  ProjectHostContext,
  ProjectHostResource,
  ProjectHostResourceResolution,
} from "@hypit/project";
import { importNodeProjectFont, observeNodeProjectFonts } from "@hypit/project/node";
import { captureStudioClipboard, planStudioPaste, type StudioClipboard } from "./clipboard.js";
import {
  mergeParameterPatch,
  planAttributesPaste,
  planItemPatch,
  planMediaReplace,
  planTimelineRateStretch,
  planTimelineSlide,
} from "./cli-edits.js";
import { compositionEntry, planCompound, planCopyComposition, planExplodeComposition, planUniqueComposition, projectCompositionTabs } from "./composition-planning.js";
import { nleSessionMessage } from "./messages.js";
import {
  nleProjectOwnerProvider,
  nodeNleProjectSavedAt,
  acquireNleAutoSave, type NleAutoSaveLease,
  openNodeNleProject,
} from "../node/index.js";
import {
  createNleStudioPackageBridge,
  type NleStudioPackageBridge,
} from "./packages.js";
import {
  allocateTimelinePlacement, defaultMediaPlacementDuration, findLinkedAudioCrossfadeCut, nleRetimeWindow, planMediaOnNewTracks, planTimelineCrossfadeMaterialization, planTimelineDrop, planTimelineEdit,
  planFreezeInsertion, planMediaDropPlacement, planTimelineInsertion, planTimelineTrackReorder, planTimelineTransitionMaterialization,
  resolveAudioCrossfadeCut, resolvePictureTransitionCut, timelineCutItems,
} from "./timeline-planning.js";
import { resolveMediaDropMedium } from "./drop-policy.js";
import { isNleStudioPreviewTier, programmeAudioSampleRate, type NleStudioPreviewTier } from "./programme-transport.js";
import { studioFramePosition, studioFrameTime, studioPointerTimeBase } from "./timeline-time.js";
import { projectSpeedCurve } from "./speed-curve.js";
import { renderedPreviewVersion, timelinePreviewSources } from "./timeline-media.js";
import { RenderedPicturePreviews } from "./rendered-picture-previews.js";
import { RenderedAudioPreviews } from "./rendered-audio-previews.js";
import type { PreviewWireBlock } from "./preview-wire.js";
import { indexCutRelations, planTrimEdge, prepareOrdinaryTrims, prepareRoll, projectRollRange, projectTrimRange, trimTrackNeighborLimits } from "./trim-planning.js";
import { NleStudioProgramme } from "./programme.js";
import type {
  NleStudioActionObservation,
  NleStudioActionRequest,
  NleStudioApplyRequest,
  NleStudioApplyResponse,
  NleStudioApplyStepSummary,
  NleStudioBatchObservationResult,
  NleStudioDeliveryActionObservation,
  NleStudioCatalogEntry,
  NleStudioDropDestination,
  NleStudioCatalogProjection,
  NleStudioClipboardProjection,
  NleStudioComponentInputsProjection,
  NleStudioCompositionActionsProjection,
  NleStudioEvent,
  NleStudioEventListener,
  NleStudioInspectRequest,
  NleStudioInvalidation,
  NleStudioMediaDrop,
  NleStudioMediaDropPreview,
  NleStudioMediaProjection,
  NleStudioObservation,
  NleStudioObservationRequest,
  NleStudioSingleObservation,
  NleStudioSingleObservationRequest,
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
  NleStudioPreviewProjection,
  NleStudioRenderSegmentsProjection,
  NleStudioSourcePreviewRequest,
  NleStudioSpeedEdit,
  NleStudioStatus,
  NleStudioTimelineCutsProjection,
  NleStudioTimelineEdit,
  NleStudioTimelineProjection,
  NleStudioUndoRequest,
  NleStudioUndoResponse,
} from "./protocol.js";

const catalogPreviewTypes: Readonly<Record<"poster" | "motion", Readonly<Record<string, string>>>> = {
  poster: { ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" },
  motion: { ".webm": "video/webm", ".mp4": "video/mp4" },
};

const sharedDeliveryServices = new WeakMap<ProjectHost, NleDeliveryService>();

function mergeOfferingParameters(
  base: Readonly<Record<string, unknown>>,
  override: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  if (override === undefined) return base;
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  const merge = (left: Record<string, unknown>, right: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...left };
    for (const [key, value] of Object.entries(right)) {
      const prev = out[key];
      out[key] = isObj(prev) && isObj(value) ? merge(prev, value) : structuredClone(value);
    }
    return out;
  };
  return merge(structuredClone(base) as Record<string, unknown>, override as Record<string, unknown>);
}

/** Singleton project-scoped delivery queue so closing one browser tab never cancels an active export. */
function projectDeliveryService(
  project: ProjectHost,
  executor: HtmlVideoExecutor,
  segmentScope?: string,
): NleDeliveryService {
  const existing = sharedDeliveryServices.get(project);
  if (existing !== undefined) return existing;
  const service = openNleDeliveryService({
    host: project,
    executor,
    ...(segmentScope === undefined ? {} : { segmentScope }),
  });
  sharedDeliveryServices.set(project, service);
  return service;
}

export type OpenNleStudioProductSessionOptions = {
  readonly project: ProjectHost;
  readonly document: string;
  readonly autoSave?: false | { readonly delayMs: number };
  readonly frameExecutor?: HtmlFrameExecutor;
  readonly mediaTools?: LocalMediaToolchainOptions;
  readonly mediaImport?: NleStudioMediaImportPort;
  readonly assertMediaUnused?: AssertMediaUnused;
  readonly delivery?: NleDeliveryService;
  /** True only when the session exclusively owns the delivery service lifetime (default false for shared project delivery). */
  readonly ownsDelivery?: boolean;
  readonly segmentStore?: HtmlRenderSegmentStore;
  readonly segmentScope?: string;
  readonly picturePreviewCacheDir?: string;
  readonly onPicturePreviewWrite?: () => void;
  readonly initialPreviewTier?: NleStudioPreviewTier;
};

export type NleStudioProductInput = {
  readonly document: string;
};

export type NleStudioMediaImportRequest = {
  readonly sourcePath: string;
  readonly sourceName: string;
  readonly folder?: string;
};

export type NleStudioMediaImportPort = {
  adopt(request: NleStudioMediaImportRequest): Promise<{ readonly reference: { readonly path: string } }>;
};

type AssertMediaUnused = (project: ProjectHost, asset: MediaAssetReference) => Promise<void>;

export const nleStudioProduct = "hypit.nle-studio";
const projectFileOperations = new WeakMap<NleProjectService, Promise<void>>();

type NestedVisit = { readonly parent: string; readonly child: string; readonly at: ExactTemporalValue };

export class NleStudioPreviewVersionMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NleStudioPreviewVersionMismatchError";
  }
}

export type NleStudioSourcePreviewResult = {
  readonly blocks: readonly PreviewWireBlock[];
  readonly immutable: boolean;
};

/** Single-owner media preview reader shared by session and project-scoped preview HTTP routes. */
export async function readProjectMediaSourcePreview(
  project: ProjectHost,
  request: Extract<NleStudioSourcePreviewRequest, { kind: "media.filmstrip" | "media.waveform" }>,
  signal: AbortSignal,
): Promise<NleStudioSourcePreviewResult> {
  const views = project.assets.views;
  if (views?.readSourcePreview === undefined) {
    throw new Error("Project Media source previews are unavailable on this Host.");
  }
  const catalog = await project.assets.observe();
  signal.throwIfAborted();
  const entry = catalog.entries.find(candidate => candidate.reference.path === request.media);
  if (entry === undefined || entry.state !== "available" || entry.family === undefined) {
    throw new Error(`Project Media ${request.media} is unavailable.`);
  }
  if (request.kind === "media.filmstrip") {
    if (entry.picture === undefined) throw new Error(`Project Media ${request.media} has no Picture stream.`);
    if (!isPicturePreviewRate(request.samplesPerSecond) || !Number.isSafeInteger(request.block) || request.block < 0) {
      throw new Error("Media filmstrip preview requires a valid sampling rate and non-negative block index.");
    }
    const currentVersion = entry.picture.version;
    if (request.version !== undefined && request.version !== currentVersion) {
      throw new NleStudioPreviewVersionMismatchError("Media picture version does not match current asset state.");
    }
    const position = {
      ticks: String(BigInt(request.block) * BigInt(filmstripSamplesPerBlock)),
      timeBase: { numerator: 1, denominator: request.samplesPerSecond },
    };
    const raw = await views.readSourcePreview({
      kind: "media.source-preview",
      media: request.media,
      preset: "filmstrip",
      positions: [position],
      samplesPerSecond: request.samplesPerSecond,
    }, signal);
    const blocks: PreviewWireBlock[] = raw.map(block => block.bytes === undefined
      ? block
      : { ...block, mediaType: "image/png" });
    return {
      blocks,
      immutable: request.version !== undefined && request.version === currentVersion && blocks.length > 0,
    };
  }
  if (!entry.audio) throw new Error(`Project Media ${request.media} has no Audio stream.`);
  if (!isWaveformPreviewResolution(request.samplesPerPeak) || !Number.isSafeInteger(request.block) || request.block < 0) {
    throw new Error("Media waveform preview requires a valid PCM resolution and non-negative block index.");
  }
  const currentVersion = entry.audioVersion;
  if (request.version !== undefined && request.version !== currentVersion) {
    throw new NleStudioPreviewVersionMismatchError("Media audio version does not match current asset state.");
  }
  const raw = await views.readSourcePreview({
    kind: "media.source-preview",
    media: request.media,
    preset: "waveform",
    samplesPerPeak: request.samplesPerPeak,
    blocks: [request.block],
  }, signal);
  const blocks: PreviewWireBlock[] = raw.map(block => block.bytes === undefined
    ? block
    : { ...block, mediaType: "application/json" });
  return {
    blocks,
    immutable: request.version !== undefined && request.version === currentVersion && blocks.length > 0,
  };
}

function mediaName(path: string): string {
  const name = posix.basename(path);
  return name.endsWith(".media.json") ? name.slice(0, -".media.json".length) : name;
}

type StudioEditingContext = NleEditingContext & {
  activeComposition: string;
  readonly lockedTracks: Set<string>;
  readonly layoutLinkedTracks: Set<string>;
};

export class NleStudioProductSession {
  readonly #project: ProjectHost;
  readonly #context: ProjectHostContext;
  readonly #projectDocument: string;
  readonly #projectLease: ProjectDocumentLease<NleProjectService>;
  readonly #editing: StudioEditingContext;
  readonly #surface: NleEditingSurface;
  readonly #autoSave: NleAutoSaveLease | undefined;
  readonly #frameExecutor: HtmlFrameExecutor | undefined;
  #packages: NleStudioPackageBridge;
  readonly #renderedPreviews: RenderedPicturePreviews | undefined;
  readonly #renderedAudio: RenderedAudioPreviews | undefined;
  readonly programme: NleStudioProgramme | undefined;
  readonly #localAudio: boolean;
  readonly #mediaImport: NleStudioMediaImportPort | undefined;
  readonly #assertMediaUnused: AssertMediaUnused | undefined;
  readonly #delivery: NleDeliveryService | undefined;
  readonly #ownsDelivery: boolean;
  readonly #mediaResources = new Map<string, Promise<ProjectHostResource>>();
  readonly #mediaTokens = new Set<string>();
  readonly #catalogResources = new Map<string, string>();
  readonly #catalogTokens = new Set<string>();
  readonly #listeners = new Set<NleStudioEventListener>();
  readonly #deliverySubscriptions = new Map<string, () => void>();
  readonly #deliveryHandles = new Set<NleDeliveryActionHandle>();
  readonly #unsubscribeSurface: () => void;
  readonly #unsubscribeMedia: () => void;
  readonly #unsubscribeSegments: (() => void) | undefined;
  readonly #foregroundLeaseId = randomUUID();
  #mediaGeneration = -1;
  #programmeMediaGeneration = 0;
  #previewEffective: NleStudioPreviewTier = "full";
  #fileGeneration = 0;
  #synchronizingComponents = false;
  #pendingComponentGeneration: number | undefined;
  #clipboard: StudioClipboard | undefined;
  #navigation: readonly NestedVisit[] = [];
  #lastLocale: string | undefined;
  readonly #lifetime = new AbortController();

  get closed(): AbortSignal {
    return this.#lifetime.signal;
  }

  private constructor(value: {
    project: ProjectHost;
    context: ProjectHostContext;
    projectDocument: string;
    projectLease: ProjectDocumentLease<NleProjectService>;
    editing: StudioEditingContext;
    surface: NleEditingSurface;
    packages: NleStudioPackageBridge;
    autoSave: OpenNleStudioProductSessionOptions["autoSave"];
    frameExecutor: HtmlFrameExecutor | undefined;
    mediaTools: LocalMediaToolchainOptions | undefined;
    mediaImport: NleStudioMediaImportPort | undefined;
    assertMediaUnused: AssertMediaUnused | undefined;
    delivery: NleDeliveryService | undefined;
    ownsDelivery: boolean;
    segmentStore: HtmlRenderSegmentStore | undefined;
    segmentScope: string | undefined;
    picturePreviewCacheDir: string | undefined;
    onPicturePreviewWrite: (() => void) | undefined;
    initialPreviewTier: NleStudioPreviewTier | undefined;
  }) {
    this.#project = value.project;
    this.#context = value.context;
    this.#projectDocument = value.projectDocument;
    this.#projectLease = value.projectLease;
    this.#editing = value.editing;
    this.#previewEffective = value.initialPreviewTier ?? "full";
    this.#localAudio = value.mediaTools !== undefined;
    this.#surface = value.surface;
    this.#frameExecutor = value.frameExecutor;
    this.#packages = value.packages;
    this.programme = value.frameExecutor === undefined ? undefined
      : new NleStudioProgramme(value.project, value.projectDocument, value.frameExecutor, value.mediaTools, () => {
        this.#fileGeneration += 1;
        this.#emit({ scope: "product", kind: "preview.inputs-changed", status: this.#status(), invalidated: ["preview", "timeline", "inspector"] });
      }, () => {
        this.#emit({ scope: "product", kind: "preview.proxy-ready", status: this.#status(), invalidated: ["preview"] });
      }, {
        ...(value.segmentStore === undefined ? {} : { store: value.segmentStore }),
        ...(value.segmentScope === undefined ? {} : { scope: value.segmentScope }),
      });
    this.#unsubscribeSegments = this.programme?.segments.subscribe((composition, segments) => {
      if (composition !== this.#editing.activeComposition) return;
      this.#emit({ scope: "segment-cache", composition, segments });
    });
    if (value.frameExecutor?.openCapture !== undefined) {
      this.#renderedPreviews = new RenderedPicturePreviews(value.project, value.projectDocument,
        value.frameExecutor.openCapture.bind(value.frameExecutor),
        this.programme?.measurePictures ?? value.frameExecutor.measurePictures?.bind(value.frameExecutor),
        this.programme?.compilationCache,
        value.picturePreviewCacheDir,
        value.onPicturePreviewWrite);
    }
    if (value.mediaTools !== undefined) {
      this.#renderedAudio = new RenderedAudioPreviews(value.project, value.projectDocument, value.mediaTools);
    }
    this.#mediaImport = value.mediaImport;
    this.#assertMediaUnused = value.assertMediaUnused;
    this.#delivery = value.delivery;
    this.#ownsDelivery = value.ownsDelivery;
    this.#unsubscribeSurface = this.#surface.subscribe((change) => {
      if (change.kind !== "savepoint") {
        this.#updateEditingContext(this.#projectLease.service.snapshot().project);
        this.programme?.segments.setForegroundBusy(this.#foregroundLeaseId, false);
      }
      const invalidated: NleStudioInvalidation[] = change.kind === "savepoint" ? []
        : ["project", "timeline", "canvas", "inspector", "preview", "delivery"];
      this.#emit({
        scope: "product",
        kind: `project.${change.kind}`,
        status: this.#status(change.status),
        invalidated,
      });
    });
    this.#autoSave = value.autoSave === false ? undefined
      : acquireNleAutoSave(this.#context, this.#projectDocument, this.#projectLease.service, value.autoSave?.delayMs ?? 200,
        () => this.#emit({ scope: "product", kind: "document.persistence", status: this.#status(), invalidated: [] }));
    this.#unsubscribeMedia = this.#project.subscribe((event) => {
      if (event.kind === "feedback.changed") {
        this.#emit({ scope: "feedback", kind: "feedback.changed" });
        return;
      }
      if (event.kind === "media.library") {
        this.#emit({ scope: "project", kind: event.kind, status: this.#status(), invalidated: event.invalidated });
        return;
      }
      if (event.kind === "components.changed") {
        if (this.#synchronizingComponents) {
          this.#pendingComponentGeneration = event.generation;
          return;
        }
        void this.#withProjectFile(async () => {
          let reloaded = false;
          try {
            reloaded = await nleProjectOwnerProvider.reloadIfChangedOnDisk(
              this.#context,
              this.#projectDocument,
              this.#projectLease.service,
            );
          } catch {
            // Disk SVML may be mid-edit; keep current document until the next reload or edit completes.
          }
          this.#commitComponentChange(event.generation, reloaded);
        }).catch(() => undefined);
        return;
      }
      if (event.kind !== "media.catalog") return;
      this.#programmeMediaGeneration = event.generation;
      this.programme?.invalidateAudio();
      this.#emit({
        scope: "project",
        kind: "media.catalog",
        status: this.#status(),
        invalidated: ["media", "media-library", "timeline", "canvas", "inspector", "preview"],
        generation: event.generation,
      });
    });
  }

  static async open(options: OpenNleStudioProductSessionOptions): Promise<NleStudioProductSession> {
    const projectContext = options.project;
    const projectLease = await openNodeNleProject(options.project, options.document);
    try {
      const editing: StudioEditingContext = {
        activeComposition: projectLease.service.snapshot().project.rootComposition,
        lockedTracks: new Set(),
        layoutLinkedTracks: new Set(),
      };
      const packages = createNleStudioPackageBridge(projectContext.packages);
      const surface = openNleEditingSurface(projectLease.service, {
        context: editing,
        authoring: packages.authoring,
        componentDefinitions: packages.componentDefinitions,
        inspectorPresentations: packages.inspectorPresentations,
        packageMessage: projectContext.packages.message.bind(projectContext.packages),
      });
      surface.observe({ kind: "open" });
      return new NleStudioProductSession({
        project: options.project,
        context: projectContext,
        projectDocument: projectLease.path,
        projectLease,
        editing,
        surface,
        packages,
        autoSave: options.autoSave,
        frameExecutor: options.frameExecutor,
        mediaTools: options.mediaTools,
        mediaImport: options.mediaImport,
        assertMediaUnused: options.assertMediaUnused,
        delivery: options.delivery,
        ownsDelivery: options.ownsDelivery === true,
        segmentStore: options.segmentStore,
        segmentScope: options.segmentScope,
        picturePreviewCacheDir: options.picturePreviewCacheDir,
        onPicturePreviewWrite: options.onPicturePreviewWrite,
        initialPreviewTier: options.initialPreviewTier,
      });
    } catch (error) {
      projectLease.close();
      throw error;
    }
  }

  #assertOpen(): void {
    if (this.closed.aborted) throw new Error("NLE Studio Product Session is closed.");
  }

  async validate(options: { readonly composition?: string; readonly signal?: AbortSignal } = {}) {
    this.#assertOpen();
    const diagnostics: Array<{ readonly owner: string; readonly message: string; readonly path?: string }> = [];
    try {
      await this.#syncExternalInputs({ refreshAssets: true });
    } catch (error) {
      diagnostics.push({
        owner: "nle",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const snapshot = this.#projectLease.service.snapshot();
    const compositionId = options.composition ?? this.#editing.activeComposition;
    const composition = findNleComposition(snapshot.project, compositionId);
    const rate = snapshot.project.editRate;
    const duration = nleCompositionDuration(snapshot.project, composition);
    const durationRational = exactTemporalRational(duration);
    const durationSeconds = Number(durationRational.numerator) / Number(durationRational.denominator);
    const totalFrames = Number((durationRational.numerator * BigInt(rate.numerator) + durationRational.denominator * BigInt(rate.denominator) - 1n)
      / (durationRational.denominator * BigInt(rate.denominator)));
    for (const diag of this.#project.components?.diagnostics() ?? []) {
      diagnostics.push({ owner: "components", message: diag.message, path: diag.path });
    }
    const signal = options.signal ?? AbortSignal.timeout(30_000);
    try {
      const compilation = await prepareNleCompilation({
        host: this.#project,
        document: this.#projectDocument,
        snapshot: snapshot.project,
        composition: composition.id,
        signal,
        measurePictures: this.programme?.measurePictures ?? this.#frameExecutor?.measurePictures?.bind(this.#frameExecutor),
      });
      if (totalFrames > 0) {
        compilation.compilePicture({
          frameRate: rate,
          frames: [0],
          canvas: { width: composition.picture.canvas.width, height: composition.picture.canvas.height, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        });
      }
    } catch (error) {
      diagnostics.push({
        owner: "nle",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const allTracks = [...composition.picture.tracks, ...composition.audio.tracks];
    const itemCount = allTracks.reduce((sum, track) => sum + track.items.length, 0);
    return {
      ok: diagnostics.length === 0,
      document: this.#projectDocument,
      revision: snapshot.revision,
      dirty: snapshot.dirty,
      composition: composition.id,
      canvas: composition.picture.canvas,
      editRate: rate,
      tracks: allTracks.length,
      items: itemCount,
      transitions: composition.picture.transitions.length,
      crossfades: composition.audio.crossfades.length,
      durationSeconds,
      totalFrames,
      diagnostics,
    };
  }

  async renderFrames(options: {
    readonly frames: readonly number[];
    readonly composition?: string;
    readonly width?: number;
    readonly height?: number;
    readonly background?: string;
    readonly alpha?: "opaque" | "straight";
    readonly signal?: AbortSignal;
  }) {
    this.#assertOpen();
    if (this.#frameExecutor?.openCapture === undefined) {
      throw new Error("Picture frame capture is unavailable on this Host.");
    }
    const uniqueFrames = [...new Set(options.frames)].sort((a, b) => a - b);
    if (uniqueFrames.length === 0 || uniqueFrames.length > 64) {
      throw new Error("Frame capture requires between 1 and 64 frames per request.");
    }
    for (const frame of uniqueFrames) {
      if (!Number.isSafeInteger(frame) || frame < 0) {
        throw new Error(`Invalid frame index ${frame}.`);
      }
    }
    await this.#syncExternalInputs({ refreshAssets: true });
    const snapshot = this.#projectLease.service.snapshot();
    const compositionId = options.composition ?? this.#editing.activeComposition;
    const composition = findNleComposition(snapshot.project, compositionId);
    const rate = snapshot.project.editRate;
    const width = options.width ?? composition.picture.canvas.width;
    const height = options.height ?? composition.picture.canvas.height;
    const background = options.background ?? DEFAULT_PICTURE_OUTPUT_BACKGROUND;
    const alpha = options.alpha ?? "opaque";
    const signal = options.signal ?? AbortSignal.timeout(120_000);
    const compilation = await prepareNleCompilation({
      host: this.#project,
      document: this.#projectDocument,
      snapshot: snapshot.project,
      composition: composition.id,
      pictureOnly: true,
      signal,
      measurePictures: this.programme?.measurePictures ?? this.#frameExecutor.measurePictures?.bind(this.#frameExecutor),
    });
    const compiledFrames = compilation.expandTemporalFrames(rate, uniqueFrames);
    const program = compilation.compilePicture({
      frameRate: rate,
      frames: compiledFrames,
      canvas: { width, height, background, alpha },
    });
    const capture = await this.#frameExecutor.openCapture({ program, picture: { alpha } }, signal);
    try {
      const ordinals = uniqueFrames.map(frame => {
        const ordinal = compiledFrames.indexOf(frame);
        if (ordinal < 0) throw new Error(`Compiled frame plan is missing requested frame ${frame}.`);
        return ordinal;
      });
      const images = await capture.captureFrames(ordinals, signal);
      if (images.length !== uniqueFrames.length) {
        throw new Error("Frame capture returned an incomplete batch.");
      }
      return {
        document: this.#projectDocument,
        revision: snapshot.revision,
        composition: composition.id,
        width,
        height,
        editRate: rate,
        frames: uniqueFrames.map((frame, index) => {
          const bytes = images[index]!;
          return {
            frame,
            seconds: (frame * rate.denominator) / rate.numerator,
            bytes: bytes.byteLength,
            pngBase64: Buffer.from(bytes).toString("base64"),
          };
        }),
      };
    } finally {
      await capture.close().catch(() => undefined);
    }
  }

  async reviewComments(composition: string, edit?: unknown) {
    this.#assertOpen();
    if (composition !== this.#editing.activeComposition) {
      throw new Error(nleSessionMessage(this.#lastLocale, "reviewTargetChanged"));
    }
    const lease = await openNodeFeedback(this.#project);
    try {
      this.#assertOpen();
      if (composition !== this.#editing.activeComposition) throw new Error(nleSessionMessage(this.#lastLocale, "reviewTargetChanged"));
      const subject = { document: this.#projectDocument, composition };
      return edit === undefined ? lease.service.observe(subject) : await lease.service.edit(subject, edit);
    } finally {
      lease.close();
    }
  }

  #emit(event: NleStudioEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(structuredClone(event));
      } catch {
        // Observation cannot veto an accepted owner change or Action update.
      }
    }
  }

  #publishAction(observation: NleStudioActionObservation): void {
    const { handle, kind, state } = observation;
    this.#emit({ scope: "action", kind, action: { handle, state,
      ...("progress" in observation ? { progress: observation.progress } : {}),
    } });
  }

  subscribe(listener: NleStudioEventListener): () => void {
    this.#assertOpen();
    if (typeof listener !== "function") throw new Error("NLE Studio event listener must be callable.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #clearMediaResources(): void {
    for (const token of this.#mediaTokens) this.#project.resources.revoke(token);
    this.#mediaTokens.clear();
    this.#mediaResources.clear();
  }

  #openMediaResource(path: string): Promise<ProjectHostResource> {
    const existing = this.#mediaResources.get(path);
    if (existing !== undefined) return existing;
    const pending = this.#project.resources.openMedia({ path }).then((resource) => {
      if (this.#mediaResources.get(path) !== pending) {
        this.#project.resources.revoke(resource.token);
        throw new Error(`NLE Studio Media projection changed while opening ${path}.`);
      }
      this.#mediaTokens.add(resource.token);
      return resource;
    }).catch((error: unknown) => {
      if (this.#mediaResources.get(path) === pending) this.#mediaResources.delete(path);
      throw error;
    });
    this.#mediaResources.set(path, pending);
    return pending;
  }

  async #openAssetResource(path: string): Promise<ProjectHostResource> {
    const existing = this.#mediaResources.get(path);
    if (existing !== undefined) return existing;
    const pending = this.#project.resources.openAsset({ path }).then(resource => {
      if (this.closed.aborted || this.#mediaResources.get(path) !== pending) {
        this.#project.resources.revoke(resource.token);
        throw new Error("NLE Studio Session refreshed or closed while opening Asset.");
      }
      this.#mediaTokens.add(resource.token);
      return resource;
    }, error => {
      if (this.#mediaResources.get(path) === pending) this.#mediaResources.delete(path);
      throw error;
    });
    this.#mediaResources.set(path, pending);
    return pending;
  }

  async #projectMedia(observed?: ProjectMediaCatalog): Promise<NleStudioMediaProjection> {
    const catalog = observed ?? await this.#project.assets.observe();
    this.#assertOpen();
    const { editRate } = this.#projectLease.service.snapshot().project;
    if (catalog.generation !== this.#mediaGeneration) {
      this.#clearMediaResources();
      this.#mediaGeneration = catalog.generation;
    }
    return {
      generation: catalog.generation,
      derivedViews: this.#project.assets.views?.readSourcePreview !== undefined,
      removeAssets: this.#assertMediaUnused !== undefined,
      entries: await Promise.all(catalog.entries.map(async (entry) => {
        const name = entry.state === "invalid" ? mediaName(entry.reference.path) : entry.displayName;
        if (entry.state === "invalid") {
          return { id: entry.reference.path, name, kind: "unknown" as const, state: "invalid" as const,
            diagnostic: entry.diagnostic };
        }
        if (entry.family === undefined) {
          const asset = {
            id: entry.reference.path, name, kind: entry.kind, mediaType: entry.mediaType, adoptedAt: entry.adoptedAt,
            ...(entry.fileExtension === undefined ? {} : { fileExtension: entry.fileExtension }),
          };
          if (entry.state === "missing") {
            return { ...asset, state: "missing" as const,
              ...(entry.diagnostic === undefined ? {} : { diagnostic: entry.diagnostic }) };
          }
          try {
            const resource = await this.#openAssetResource(entry.reference.path);
            return { ...asset, state: "available" as const,
              resource: `api/resources/${encodeURIComponent(resource.token)}` };
          } catch (error) {
            return { ...asset, state: "missing" as const,
              diagnostic: error instanceof Error ? error.message : String(error) };
          }
        }
        const kind = entry.picture === undefined ? "audio" as const
          : entry.audio ? "audiovisual" as const : "picture" as const;
        const projectedFrames = entry.duration === undefined ? undefined : Math.round(
          Number(entry.duration.ticks) * entry.duration.timeBase.numerator / entry.duration.timeBase.denominator
            * editRate.numerator / editRate.denominator,
        );
        const durationFrames = projectedFrames !== undefined && Number.isSafeInteger(projectedFrames)
          && projectedFrames > 0 ? projectedFrames : undefined;
        const media = {
          id: entry.reference.path, name, kind, mediaType: entry.mediaType, adoptedAt: entry.adoptedAt,
          ...(entry.fileExtension === undefined ? {} : { fileExtension: entry.fileExtension }),
          ...(entry.picture === undefined ? {} : { pictureKind: entry.picture.kind, displayAspectRatio: entry.picture.displayAspectRatio }),
          ...(entry.picture?.version === undefined ? {} : { pictureVersion: entry.picture.version }),
          ...(entry.audioVersion === undefined ? {} : { audioVersion: entry.audioVersion }),
          ...(entry.duration === undefined ? {} : { duration: entry.duration }),
          ...(durationFrames === undefined ? {} : { durationFrames }),
        };
        if (entry.state === "missing") {
          return { ...media, state: "missing" as const,
            ...(entry.diagnostic === undefined ? {} : { diagnostic: entry.diagnostic }) };
        }
        try {
          const resource = await this.#openMediaResource(entry.reference.path);
          return { ...media, state: "available" as const,
            resource: `api/resources/${encodeURIComponent(resource.token)}` };
        } catch (error) {
          return { ...media, state: "missing" as const,
            diagnostic: error instanceof Error ? error.message : String(error) };
        }
      })),
    };
  }

  resource(token: string): ProjectHostResourceResolution {
    this.#assertOpen();
    if (this.#mediaTokens.has(token) || this.#catalogTokens.has(token)) return this.#project.resources.resolve(token);
    if (this.#deliveryHandles.has(token)) {
      const delivery = this.#delivery!.observe(token);
      if (delivery.state === "complete") return delivery.result.resource;
    }
    throw new Error(`NLE Studio resource ${token} is unavailable in this Session.`);
  }

  #openCatalogResource(packageName: string, asset: "poster" | "motion", path: string): string {
    const mediaType = catalogPreviewTypes[asset][posix.extname(path).toLowerCase()];
    if (mediaType === undefined) throw new Error(`Unsupported catalog ${asset} format.`);
    const key = JSON.stringify([packageName, path, mediaType]);
    const existing = this.#catalogResources.get(key);
    if (existing !== undefined) return existing;
    const { token } = this.#project.resources.openPackageFile(packageName, path, mediaType);
    const url = `api/resources/${encodeURIComponent(token)}`;
    this.#catalogTokens.add(token);
    this.#catalogResources.set(key, url);
    return url;
  }

  #catalog(locale?: string): NleStudioCatalogProjection {
    const { numerator, denominator } = this.#projectLease.service.snapshot().project.editRate;
    const durationFrames = (duration: ExactTemporalValue) => {
      const time = exactTemporalRational(duration);
      return Number(time.numerator * BigInt(numerator)) / Number(time.denominator * BigInt(denominator));
    };
    const entries = [
      ...this.#packages.components.map<NleStudioCatalogEntry>(entry => ({
        kind: "component",
        package: entry.package,
        offering: entry.id,
        title: entry.title,
        role: entry.role,
        durationFrames: durationFrames(entry.value.duration),
      })),
      ...this.#packages.adjusts.map<NleStudioCatalogEntry>(entry => ({
        kind: "adjust",
        package: entry.package,
        offering: entry.id,
        title: entry.title,
        role: entry.value.role,
        ...(entry.value.onItem === undefined ? {} : { onItem: entry.value.onItem.medium }),
        durationFrames: durationFrames(entry.value.duration),
      })),
      ...this.#packages.processes.map<NleStudioCatalogEntry>(entry => ({
        kind: "process",
        package: entry.package,
        offering: entry.id,
        title: entry.title,
        medium: entry.value.medium,
        scopes: entry.value.scopes,
        temporal: entry.value.temporal,
      })),
      ...this.#packages.transitions.map<NleStudioCatalogEntry>(entry => ({
        kind: "transition",
        package: entry.package,
        offering: entry.id,
        title: entry.title,
      })),
    ];
    const diagnostics: NleStudioCatalogProjection["diagnostics"][number][] = [];
    const componentDiagnostics = this.#project.components?.diagnostics() ?? [];
    return {
      diagnostics,
      ...(componentDiagnostics.length === 0 ? {} : { componentDiagnostics }),
      entries: entries.map(entry => {
      const declared = this.#context.packages.offering(entry.package, entry.offering);
      const title = declared?.titleMessage === undefined ? entry.title
        : this.#context.packages.message(entry.package, locale, declared.titleMessage, entry.title);
      const identity = { package: entry.package, offering: entry.offering };
      const card = { ...entry, title };
      if (declared?.preview === undefined) return card;
      const open = (asset: "poster" | "motion", path: string | undefined) => {
        if (path === undefined) return undefined;
        try { return this.#openCatalogResource(entry.package, asset, path); }
        catch (error) {
          diagnostics.push({ ...identity, kind: "preview", asset, path,
            message: error instanceof Error ? error.message : String(error) });
          return undefined;
        }
      };
      const poster = open("poster", declared.preview.poster);
      if (poster === undefined) return card;
      const motion = open("motion", declared.preview.motion);
      return { ...card, preview: { poster, ...(motion === undefined ? {} : { motion }) } };
    }) };
  }

  #mediaTitles(catalog: ProjectMediaCatalog, composition?: NleComposition) {
    const active = composition ?? this.#projectLease.service.snapshot().project.compositions
      .find(entry => entry.id === this.#editing.activeComposition)!;
    const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
    return [...active.picture.tracks, ...active.audio.tracks].flatMap(track => track.items.flatMap(item => {
      if (!("asset" in item)) return [];
      const entry = entries.get(item.asset.path);
      if (entry === undefined || entry.state === "invalid") return [];
      const name = entry.displayName;
      const title = mediaFileLabel({ name, ...(entry.fileExtension === undefined ? {} : { fileExtension: entry.fileExtension }) });
      return [{ item: item.id, title }];
    }));
  }

  #timeline(catalog: ProjectMediaCatalog, locale?: string): NleStudioTimelineProjection {
    this.#assertOpen();
    const { project } = this.#projectLease.service.snapshot();
    const composition = project.compositions.find((value) => value.id === this.#editing.activeComposition)!;
    const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
    const allTracks: readonly NleTrack[] = [...composition.picture.tracks, ...composition.audio.tracks];
    const itemMedia = allTracks.flatMap(track => track.items.flatMap(item =>
      "asset" in item
        ? [{ item: item.id, media: item.asset.path }]
        : []));
    const observations = this.#mediaTitles(catalog, composition);
    const observation = this.#surface.observe({ kind: "timeline", observations }, locale);
    if (observation.kind !== "timeline") throw new Error("NLE Studio received an invalid Timeline projection.");
    const tracksById = new Map(allTracks.map(track => [track.id, track]));
    const compositionSourceEnd = new Map<string, ExactTemporalValue>();
    const sourceForItem = (item: NleItem) => this.#trimSource(project, item, entries, compositionSourceEnd);
    const isNestedComposition = project.compositions.some(value => [...value.picture.tracks, ...value.audio.tracks].some(track =>
      track.items.some(candidate => candidate.kind === "present" && candidate.source === "composition" && candidate.composition === composition.id)));
    const cutRelationIndex = indexCutRelations(composition);
    const compositionMeta = isNestedComposition
      ? { isNested: true as const, duration: nleCompositionDuration(project, composition), relations: cutRelationIndex }
      : { isNested: false as const, relations: cutRelationIndex };
    const visit = this.#navigation.at(-1);
    const ranges: [string, NleStudioTimelineProjection["trimRanges"][string]][] = [];
    for (const track of observation.value.tracks) {
      if (track.locked) continue;
      const subjectTrack = tracksById.get(track.id)!;
      const items = new Map(subjectTrack.items.map(item => [item.id, item]));
      const neighbors = trimTrackNeighborLimits(subjectTrack);
      for (const scene of track.items) {
        if (!scene.affordances.trimStart && !scene.affordances.trimEnd) continue;
        const item = items.get(scene.id)!;
        const source = sourceForItem(item);
        const rate = observation.value.editRate;
        const limit = neighbors.get(item.id);
        const start = scene.affordances.trimStart ? projectTrimRange(project, composition, item, "start", rate, source, limit?.start, compositionMeta) : undefined;
        const end = scene.affordances.trimEnd ? projectTrimRange(project, composition, item, "end", rate, source, limit?.end, compositionMeta) : undefined;
        ranges.push([item.id, { ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }) }]);
      }
    }
    const rollRanges: [string, NleStudioTimelineProjection["rollRanges"][string]][] = [];
    const transitionDurationRanges: [string, NleStudioTimelineProjection["transitionDurationRanges"][string]][] = [];
    const crossfadeDurationRanges: [string, NleStudioTimelineProjection["crossfadeDurationRanges"][string]][] = [];
    const timelineItems = indexNleComposition(composition);
    const minimumCutDuration = { ticks: "1", timeBase: { numerator: 1, denominator: studioPointerTimeBase } };
    for (const transition of composition.picture.transitions) {
      const { item: left, track } = timelineItems.item(transition.outgoing)!;
      if (this.#editing.lockedTracks.has(track.id)) continue;
      const right = timelineItems.item(transition.incoming)!.item;
      const maximum = nleTransitionMaximumDuration(composition, left, right);
      if (compareExactTemporalValues(maximum, minimumCutDuration) >= 0) transitionDurationRanges.push([transition.id, { minimum: minimumCutDuration, maximum }]);
      const sources = new Map([[left.id, sourceForItem(left)], [right.id, sourceForItem(right)]]);
      const roll = projectRollRange(project, left, right, item => sources.get(item.id), { composition, relations: cutRelationIndex });
      if (roll !== undefined) rollRanges.push([transition.id, roll]);
    }
    for (const crossfade of composition.audio.crossfades) {
      const { item: left, track } = timelineItems.item(crossfade.outgoing)!;
      if (this.#editing.lockedTracks.has(track.id)) continue;
      const right = timelineItems.item(crossfade.incoming)!.item;
      const maximum = nleTransitionMaximumDuration(composition, left, right);
      if (compareExactTemporalValues(maximum, minimumCutDuration) >= 0) crossfadeDurationRanges.push([crossfade.id, { minimum: minimumCutDuration, maximum }]);
      const sources = new Map([[left.id, sourceForItem(left)], [right.id, sourceForItem(right)]]);
      const roll = projectRollRange(project, left, right, item => sources.get(item.id), { composition, relations: cutRelationIndex });
      if (roll !== undefined) rollRanges.push([crossfade.id, roll]);
    }
    return {
      scene: observation.value,
      previewSources: timelinePreviewSources(project, composition, catalog,
        { media: this.#project.assets.views?.readSourcePreview !== undefined, renderedPicture: this.#renderedPreviews !== undefined,
          renderedAudio: this.#renderedAudio !== undefined, fileGeneration: this.#fileGeneration }),
      transitionTitles: Object.fromEntries(composition.picture.transitions.map(transition =>
        [transition.id, this.#surface.transitionTitle(transition, locale)])),
      trimRanges: Object.fromEntries(ranges),
      rollRanges: Object.fromEntries(rollRanges),
      transitionDurationRanges: Object.fromEntries(transitionDurationRanges),
      crossfadeDurationRanges: Object.fromEntries(crossfadeDurationRanges),
      canReturn: visit?.child === composition.id && project.compositions.some(entry => entry.id === visit.parent),
      compositions: projectCompositionTabs(project, composition.id),
      retimeRates: Object.fromEntries(allTracks.flatMap(track => this.#editing.lockedTracks.has(track.id) ? []
        : track.items.flatMap(item => {
          const rate = nleRetimeWindow(item)?.rate;
          return rate === undefined || sourceForItem(item)?.kind !== "timed" ? [] : [[item.id, rate]];
        }))),
      speedCurves: Object.fromEntries(allTracks.flatMap(track => this.#editing.lockedTracks.has(track.id) ? []
        : track.items.flatMap(item => {
          if (item.kind !== "present" || sourceForItem(item)?.kind !== "timed") return [];
          if (item.source === "media") {
            const entry = entries.get(item.asset.path);
            if (entry?.state !== "available" || entry.family === undefined || (entry.picture?.kind !== "signal" && !entry.audio)) return [];
          }
          const curve = projectSpeedCurve(item);
          return curve === undefined ? [] : [[item.id, curve]];
        }))),
      itemMedia,
    };
  }

  #trimSource(project: NleProject, item: NleItem,
    entries: ReadonlyMap<string, ProjectMediaCatalogEntry>,
    compositionSourceEnd?: Map<string, ExactTemporalValue>): NleSourceTimeBounds | undefined {
    if (item.kind !== "present" || item.source === "media-frame") return undefined;
    if (item.source === "component") {
      return this.#packages.componentDefinitions.sourceTime(project, item);
    }
    if (item.source === "composition") {
      let duration = compositionSourceEnd?.get(item.composition);
      if (duration === undefined) {
        duration = resolveNleCompositionSignals(project, project.compositions.find(value => value.id === item.composition)!).sourceEnd;
        compositionSourceEnd?.set(item.composition, duration);
      }
      return { kind: "timed", duration };
    }
    const entry = entries.get(item.asset.path);
    if (entry?.state !== "available" || entry.family === undefined) return undefined;
    return entry.duration === undefined ? { kind: "constant" } : { kind: "timed", duration: entry.duration };
  }

  async #resolveMediaBinding(media: string, observed?: ProjectMediaCatalog) {
    const catalog = observed ?? await this.#project.assets.observe();
    const entry = catalog.entries.find(candidate => candidate.reference.path === media);
    if (entry?.state !== "available" || entry.family === undefined) throw new Error(`Project Media ${media} is unavailable.`);
    const { media: { interpretation } } = await this.#project.assets.open(entry.reference);
    return { asset: entry.reference, interpretation, catalog };
  }

  async #planSourceEdit(context: Parameters<typeof planTimelineEdit>[0],
    edit: NleStudioSpeedEdit | Extract<NleStudioTimelineEdit, { kind: "timeline.slip" }>) {
    const { project, composition, lockedTracks } = context;
    const located = indexNleComposition(composition).item(edit.item);
    if (located === undefined) throw new Error(`Unknown Item ${edit.item} in Composition ${composition.id}.`);
    if (lockedTracks.has(located.track.id)) throw new Error(`NLE Studio Track ${located.track.name ?? located.track.id} is locked.`);
    const plan = planTimelineEdit(context, edit);
    if (plan.commands.length === 0) return { ...plan, duration: located.item.duration };
    const planned = applyNleTransaction(project, { commands: plan.commands });
    const item = indexNleProject(planned).item(edit.item)!.item;
    if (item.kind === "present" && item.source === "media") {
      const { interpretation } = await this.#resolveMediaBinding(item.asset.path);
      if (interpretation.domain === undefined || (edit.kind === "timeline.speed-curve"
          && interpretation.picture?.kind !== "signal" && interpretation.audio === undefined)) {
        throw new Error(`NLE Item ${item.id} requires timed Media for ${edit.kind}.`);
      }
      const target = sealLocalTemporalDomain({ id: `${item.id}:time`, duration: item.duration });
      assertTemporalMapPieces(item.sourceTime.pieces, target, interpretation.domain);
      if (this.#localAudio && located.medium === "audio" && located.track.enabled && item.enabled && interpretation.audio !== undefined) {
        assertLocalAudioMediaReadExecutable({
          mapping: { stages: [{ target, source: interpretation.domain, pieces: item.sourceTime.pieces }] },
          memberMap: interpretation.audio.map,
          targetStart: item.start,
          targetRange: { start: exactTemporalZero(), end: item.duration },
          sampleRate: programmeAudioSampleRate,
          subject: `NLE Item ${item.id} Audio`,
        });
      }
    }
    return { ...plan, duration: item.duration };
  }

  async #planMediaDrop(project: NleProject, composition: NleComposition, drop: NleStudioMediaDrop) {
    const { asset, interpretation, catalog } = await this.#resolveMediaBinding(drop.media);
    const at = drop.at;
    const { numerator, denominator } = project.editRate;
    const duration = defaultMediaPlacementDuration(project, interpretation);
    const orderedTracks = orderNleTimelineTracks(composition).map(entry => ({ id: entry.track.id, kind: entry.medium }));
    const role = resolveMediaDropMedium(orderedTracks, drop.target, {
      picture: interpretation.picture !== undefined,
      audio: interpretation.audio !== undefined,
    });
    const placement = planMediaDropPlacement({ project, composition, lockedTracks: this.#editing.lockedTracks },
      drop.target, role, at, duration, this.#lastLocale);
    const item = `media-${randomUUID()}`;
    const primary = createMediaAssetMaterialization(placement.project, {
      itemId: item, asset, interpretation, track: placement.track, at, duration,
    });
    const commands: NleCommand[] = [...placement.commands, ...primary.commands];
    if (role === "picture" && interpretation.audio !== undefined) {
      const afterPicture = applyNleTransaction(project, { commands });
      const nextComposition = afterPicture.compositions.find(entry => entry.id === composition.id)!;
      const audioPlacement = allocateTimelinePlacement(
        { project: afterPicture, composition: nextComposition, lockedTracks: this.#editing.lockedTracks },
        { medium: "audio", target: undefined, start: at, duration },
      );
      const audioItem = `media-${randomUUID()}`;
      const audioMaterialization = createMediaAssetMaterialization(audioPlacement.project, {
        itemId: audioItem, asset, interpretation, track: audioPlacement.track, at, duration,
      });
      commands.push(
        ...audioPlacement.commands,
        ...audioMaterialization.commands,
        { kind: "group.add", composition: composition.id, group: { id: `group-${randomUUID()}`, items: [item, audioItem] } },
      );
    } else if (role === "audio" && interpretation.picture !== undefined) {
      const afterAudio = applyNleTransaction(project, { commands });
      const nextComposition = afterAudio.compositions.find(entry => entry.id === composition.id)!;
      const picturePlacement = allocateTimelinePlacement(
        { project: afterAudio, composition: nextComposition, lockedTracks: this.#editing.lockedTracks },
        { medium: "picture", role: "picture", media: true, target: undefined, start: at, duration },
      );
      const pictureItem = `media-${randomUUID()}`;
      const pictureMaterialization = createMediaAssetMaterialization(picturePlacement.project, {
        itemId: pictureItem, asset, interpretation, track: picturePlacement.track, at, duration,
      });
      commands.push(
        ...picturePlacement.commands,
        ...pictureMaterialization.commands,
        { kind: "group.add", composition: composition.id, group: { id: `group-${randomUUID()}`, items: [pictureItem, item] } },
      );
    }
    const placedComp = placement.project.compositions.find(entry => entry.id === composition.id)!;
    const placedCmd = primary.commands.find(command => command.kind === "picture-item.add" || command.kind === "audio-item.add")!;
    const previewComp: NleComposition = placedCmd.kind === "picture-item.add"
      ? {
          ...composition,
          picture: {
            ...composition.picture,
            tracks: [{ ...placedComp.picture.tracks.find(entry => entry.id === placement.track)!, items: [placedCmd.item] }],
          },
          audio: { ...composition.audio, tracks: [] },
        }
      : {
          ...composition,
          picture: { ...composition.picture, tracks: [] },
          audio: {
            ...composition.audio,
            tracks: [{ ...placedComp.audio.tracks.find(entry => entry.id === placement.track)!, items: [placedCmd.item] }],
          },
        };
    const preview = timelinePreviewSources(placement.project, previewComp,
      catalog,
      { media: this.#project.assets.views?.readSourcePreview !== undefined, renderedPicture: false, renderedAudio: false, fileGeneration: this.#fileGeneration })[item];
    const { numerator: ticks, denominator: unit } = exactTemporalRational(duration);
    const projection: NleStudioMediaDropPreview = {
      target: drop.target, role, startFrame: studioFramePosition(drop.at, project.editRate), durationFrames: Number(ticks * BigInt(numerator)) / Number(unit * BigInt(denominator)),
      ...(preview === undefined ? {} : { preview }), shifted: placement.shifted,
    };
    return { commands, result: { item, track: placement.track }, projection };
  }

  async #planMediaFreeze(
    project: NleProject, composition: NleComposition,
    location: Pick<Extract<NleStudioOperation, { kind: "media.freeze" }>, "item" | "at" | "durationFrames">,
  ) {
    const source = indexNleComposition(composition).item(location.item);
    if (source === undefined || source.medium !== "picture" || !acceptsNleMediaTrackRole(source.track.role)
        || source.item.kind !== "present" || !source.item.enabled || source.item.source !== "media") {
      throw new Error("NLE Studio Freeze requires an enabled Media Picture on a picture Track.");
    }
    const item = source.item;
    const group = composition.groups.find(group => group.items.includes(item.id));
    if (group !== undefined) {
      throw new Error(`NLE Item ${item.name ?? item.id} belongs to Group ${group.id}. Remove it from the Group before inserting a Freeze.`);
    }
    if (item.picture.processes?.some(process => process.enabled)) {
      throw new Error(`NLE Item ${item.name ?? item.id} has an active Picture Process.`);
    }
    const at = location.at;
    if (compareExactTemporalValues(at, item.start) < 0 || compareExactTemporalValues(at, nleItemEnd(item)) >= 0) {
      throw new Error(`NLE Studio sample frame is outside Item ${item.name ?? item.id}.`);
    }
    const { interpretation } = await this.#resolveMediaBinding(item.asset.path);
    if (interpretation.domain === undefined || interpretation.picture?.kind !== "signal") {
      throw new Error(`NLE Item ${item.name ?? item.id} requires a sampled Media Picture for freeze.`);
    }
    const evaluate = createRationalTemporalMapEvaluator({ stages: [{
      target: sealLocalTemporalDomain({ id: `${item.id}:time`, duration: item.duration }),
      source: interpretation.domain,
      pieces: item.sourceTime.pieces,
    }] });
    const sample = evaluate(exactTemporalRational(subtractExactTemporalValues(at, item.start)), "after");
    if (sample?.sourceSide !== "after"
        || createRationalTemporalMapEvaluator(interpretation.picture.map)(sample.position, "after") === undefined) {
      throw new Error(`NLE Item ${item.name ?? item.id} sample frame must select a forward Picture sample.`);
    }
    const { numerator, denominator } = project.editRate;
    const frames = location.durationFrames ?? Math.max(1, Math.round(3 * numerator / denominator));
    const duration = studioFrameTime(frames, project.editRate);
    const id = `freeze-${randomUUID()}`;
    const commands = planFreezeInsertion({ project, composition, lockedTracks: this.#editing.lockedTracks }, source, {
      id, kind: "present", source: "media-frame", asset: item.asset, start: at, duration, enabled: true,
      ...(item.reconstruction === undefined ? {} : { reconstruction: item.reconstruction }),
      picture: {
        layout: item.picture.layout,
        ...(item.picture.crop === undefined ? {} : { crop: item.picture.crop }),
      },
      sourceTime: nleLinearTimeMapping(duration, projectNleTime(sample.position), { numerator: 0, denominator: 1 }),
    });
    return { commands, result: { item: id, track: source.track.id } };
  }

  #componentInputs(id: string): NleStudioComponentInputsProjection {
    const { project } = this.#projectLease.service.snapshot();
    const located = indexNleProject(project).item(id);
    if (located === undefined || located.composition.id !== this.#editing.activeComposition
      || located.medium !== "picture" || located.item.kind !== "present" || located.item.source !== "component") {
      return { item: id, editable: false, inputs: [] };
    }
    const { item, track, composition } = located;
    return {
      item: id,
      editable: !this.#editing.lockedTracks.has(track.id),
      inputs: this.#packages.authoring.componentMediaInputs({ project, item, track, composition }).map(input => {
        const reference = item.assets?.[input.slot];
        return { ...input, ...(reference === undefined ? {} : { media: reference.path }) };
      }),
    };
  }

  #clipboardProjection(): NleStudioClipboardProjection {
    return {
      items: this.#clipboard?.count ?? 0,
      groups: this.#clipboard?.groups.length ?? 0,
    };
  }

  #clipboardChanged(receipt: NleStudioOperationReceipt): NleStudioOperationReceipt {
    this.#emit({ scope: "product", kind: "clipboard.changed", status: receipt.status, invalidated: ["clipboard"] });
    return { ...receipt, invalidated: [...new Set<NleStudioInvalidation>([...receipt.invalidated, "clipboard"])] };
  }

  #updateEditingContext(project: NleProject): void {
    const compositions = new Set(project.compositions.map(composition => composition.id));
    if (!compositions.has(this.#editing.activeComposition)) {
      this.#editing.activeComposition = project.rootComposition;
      this.#navigation = [];
      const segments = this.observeSegments();
      this.#emit({ scope: "segment-cache", composition: segments.composition, segments });
    } else if (this.#navigation.some(visit => !compositions.has(visit.parent) || !compositions.has(visit.child))) {
      this.#navigation = [];
    }
    if (this.#editing.lockedTracks.size === 0 && this.#editing.layoutLinkedTracks.size === 0) return;
    const tracks = new Set(project.compositions.flatMap(composition => [
      ...composition.picture.tracks.map(track => track.id),
      ...composition.audio.tracks.map(track => track.id),
    ]));
    for (const locked of this.#editing.lockedTracks) if (!tracks.has(locked)) this.#editing.lockedTracks.delete(locked);
    for (const linked of this.#editing.layoutLinkedTracks) if (!tracks.has(linked)) this.#editing.layoutLinkedTracks.delete(linked);
  }

  #sessionChange(operation: string, invalidated: readonly NleStudioInvalidation[],
    result?: NleStudioOperationReceipt["result"],
  ): NleStudioOperationReceipt {
    const receipt = this.#observationReceipt(operation, invalidated, result);
    this.#emit({ scope: "product", kind: operation, status: receipt.status, invalidated });
    return receipt;
  }

  #canvas(catalog: ProjectMediaCatalog, locale?: string) {
    const observation = this.#surface.observe({ kind: "canvas", observations: this.#mediaTitles(catalog) }, locale);
    if (observation.kind !== "canvas") throw new Error("NLE Studio received an invalid Canvas projection.");
    return observation.value;
  }

  #status(surface = this.#surface.status()): NleStudioStatus {
    const draft = this.#surface.draftStatus();
    return { ...surface, ...(draft === undefined ? {} : { draft }), persistence: this.#autoSave?.status() ?? { state: "manual" }, savedAt: new Date(nodeNleProjectSavedAt(this.#projectLease.service)).toISOString() };
  }

  async #openProjection(locale?: string): Promise<NleStudioOpenProjection> {
    const catalog = await this.#project.assets.observe();
    const [media, mediaLibrary, delivery] = await Promise.all([this.#projectMedia(catalog), this.#mediaLibrary(), this.#deliveryProjection()]);
    return {
      project: this.#projectProjection(),
      status: this.#status(),
      timeline: this.#timeline(catalog, locale),
      canvas: this.#canvas(catalog, locale),
      media,
      mediaLibrary,
      catalog: this.#catalog(locale),
      preview: this.#previewProjection(),
      delivery,
      clipboard: this.#clipboardProjection(),
    };
  }

  async #deliveryProjection(): Promise<NleStudioOpenProjection["delivery"]> {
    if (this.#delivery === undefined) return { state: "unavailable" };
    const capabilities = await this.#delivery.observeCapabilities();
    const project = this.#projectLease.service.snapshot().project;
    const root = project.compositions.find(composition => composition.id === project.rootComposition)!;
    return { ...capabilities, state: "available", width: root.picture.canvas.width, height: root.picture.canvas.height,
      hasProgramme: nleCompositionDuration(project, root).ticks !== "0" };
  }

  async #mediaLibrary(): Promise<NleStudioOpenProjection["mediaLibrary"]> {
    try {
      return { state: "available", ...await this.#project.assets.observeLibrary() };
    } catch (error) {
      return { state: "invalid", diagnostic: error instanceof Error ? error.message : String(error) };
    }
  }

  #projectProjection(): NleStudioOpenProjection["project"] {
    const { project } = this.#projectLease.service.snapshot();
    const paths = indexNleProject(project).assetPaths();
    return {
      name: project.name,
      rootComposition: project.rootComposition,
      document: this.#projectDocument,
      usedMedia: [...new Set(paths)],
    };
  }

  #previewProjection(): NleStudioPreviewProjection {
    if (this.programme === undefined) return { state: "unavailable" };
    const accepted = this.#projectLease.service.snapshot();
    const draft = this.#surface.draftSnapshot();
    const project = draft?.project ?? accepted.project;
    const revision = accepted.revision;
    const { activeComposition } = this.#editing;
    const { editRate } = project;
    const composition = project.compositions.find(entry => entry.id === activeComposition);
    const key = JSON.stringify([accepted.stateId, draft?.id, draft?.sequence, activeComposition, editRate.numerator, editRate.denominator, this.#programmeMediaGeneration]);
    const programme = composition === undefined || nleCompositionDuration(project, composition).ticks === "0" ? undefined
      : this.programme.select(key, composition.id, project, editRate, revision,
        draft === undefined ? undefined : { id: draft.id, baseRevision: draft.baseRevision, sequence: draft.sequence },
        this.#previewEffective);
    if (programme === undefined) this.programme.clear();
    return { state: "available", ...(programme === undefined ? {} : { programme }) };
  }

  observeFonts(sources: readonly string[]) {
    this.#assertOpen();
    return observeNodeProjectFonts(this.#project, sources);
  }

  importFontFile(name: string, bytes: Uint8Array) {
    this.#assertOpen();
    return importNodeProjectFont(this.#project, name, bytes);
  }

  async observe(request: NleStudioObservationRequest, locale?: string): Promise<NleStudioObservation> {
    this.#assertOpen();
    if (locale !== undefined) this.#lastLocale = locale;
    if (request.kind === "batch") {
      let catalogPromise: Promise<ProjectMediaCatalog> | undefined;
      const getCatalog = () => (catalogPromise ??= this.#project.assets.observe());
      const results: NleStudioBatchObservationResult[] = await Promise.all(request.requests.map(async entry => {
        try {
          return { ok: true as const, observation: await this.#observeSingle(entry, locale, getCatalog) };
        } catch (error) {
          return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      return { kind: "batch", results };
    }
    return await this.#observeSingle(request, locale, () => this.#project.assets.observe());
  }

  async #observeSingle(
    request: NleStudioSingleObservationRequest,
    locale: string | undefined,
    getCatalog: () => Promise<ProjectMediaCatalog>,
  ): Promise<NleStudioSingleObservation> {
    const effectiveLocale = locale ?? this.#lastLocale;
    switch (request.kind) {
      case "open": return { kind: "open", value: await this.#openProjection(locale) };
      case "project": return { kind: "project", value: this.#projectProjection() };
      case "status": return { kind: "status", value: this.#status() };
      case "timeline": return { kind: "timeline", value: this.#timeline(await getCatalog(), locale) };
      case "timeline-drop": {
        const project = this.#projectLease.service.snapshot();
        if (project.revision !== request.drop.expectedProjectRevision) {
          throw new NleEditingSurfaceRevisionConflict(request.drop.expectedProjectRevision, project.revision);
        }
        const composition = project.project.compositions.find(value => value.id === request.drop.composition);
        if (composition === undefined || this.#editing.activeComposition !== composition.id) {
          throw new Error(`NLE Studio drop targets inactive Composition ${request.drop.composition}.`);
        }
        const plan = planTimelineDrop({ project: project.project, composition, lockedTracks: this.#editing.lockedTracks }, request.drop);
        if (plan.commands.length > 0) applyNleTransaction(project.project, { commands: plan.commands });
        return { kind: "timeline-drop", value: plan.destination };
      }
      case "media-drop": {
        const { drop } = request;
        const { project, revision } = this.#projectLease.service.snapshot();
        if (revision !== drop.expectedProjectRevision) throw new NleEditingSurfaceRevisionConflict(drop.expectedProjectRevision, revision);
        const composition = project.compositions.find(value => value.id === drop.composition);
        if (composition === undefined || this.#editing.activeComposition !== composition.id) {
          throw new Error(`NLE Studio Media drop targets inactive Composition ${drop.composition}.`);
        }
        const plan = await this.#planMediaDrop(project, composition, drop);
        applyNleTransaction(project, { commands: plan.commands });
        return { kind: request.kind, value: plan.projection };
      }
      case "timeline-cuts": {
        const { cut } = request;
        const { project, revision } = this.#projectLease.service.snapshot();
        if (revision !== cut.expectedProjectRevision) {
          throw new NleEditingSurfaceRevisionConflict(cut.expectedProjectRevision, revision);
        }
        const composition = project.compositions.find(value => value.id === cut.composition);
        if (composition === undefined || this.#editing.activeComposition !== composition.id) {
          throw new Error(`NLE Studio Timeline cuts target inactive Composition ${cut.composition}.`);
        }
        const lockedTracks = this.#editing.lockedTracks;
        const items = timelineCutItems(composition, cut.items, cut.at);
        const canApply = (edit: NleStudioTimelineEdit) => {
          if (items.length === 0) return false;
          try {
            const { commands } = planTimelineEdit({ project, composition, lockedTracks }, edit);
            const trims = commands.filter(command => command.kind === "item.trim");
            const preparation = prepareOrdinaryTrims(composition, lockedTracks, trims);
            applyNleTransaction(project, { commands: [...preparation, ...commands] });
            return true;
          } catch {
            return false;
          }
        };
        const target = { ...cut, items };
        const value: NleStudioTimelineCutsProjection = {
          items,
          split: canApply({ ...target, kind: "timeline.split" }),
          trimStart: canApply({ ...target, kind: "timeline.trim", edge: "start" }),
          trimEnd: canApply({ ...target, kind: "timeline.trim", edge: "end" }),
        };
        const selected = cut.items.length === 1 ? indexNleComposition(composition).item(cut.items[0]!) : undefined;
        if (selected === undefined || selected.medium !== "picture" || !acceptsNleMediaTrackRole(selected.track.role)
            || selected.item.kind !== "present" || selected.item.source !== "media") {
          return { kind: request.kind, value };
        }
        let freeze: NonNullable<NleStudioTimelineCutsProjection["freeze"]>;
        try {
          await this.#planMediaFreeze(project, composition, { item: selected.item.id, at: cut.at });
          freeze = { item: selected.item.id, available: true };
        } catch (error) {
          freeze = { item: selected.item.id, available: false, diagnostic: error instanceof Error ? error.message : String(error) };
        }
        return { kind: request.kind, value: { ...value, freeze } };
      }
      case "timeline-speed": {
        const { edit } = request;
        const { project, revision } = this.#projectLease.service.snapshot();
        if (revision !== edit.expectedProjectRevision) {
          throw new NleEditingSurfaceRevisionConflict(edit.expectedProjectRevision, revision);
        }
        const composition = project.compositions.find(value => value.id === edit.composition);
        if (composition === undefined || this.#editing.activeComposition !== composition.id) {
          throw new Error(`NLE Studio Timeline speed targets inactive Composition ${edit.composition}.`);
        }
        try {
          const { duration } = await this.#planSourceEdit({ project, composition, lockedTracks: this.#editing.lockedTracks }, edit);
          return { kind: request.kind, value: { available: true, duration } };
        } catch (error) {
          return { kind: request.kind, value: { available: false, diagnostic: error instanceof Error ? error.message : String(error) } };
        }
      }
      case "composition-actions": {
        const { selection } = request;
        const { project, revision } = this.#projectLease.service.snapshot();
        if (revision !== selection.expectedProjectRevision) {
          throw new NleEditingSurfaceRevisionConflict(selection.expectedProjectRevision, revision);
        }
        const composition = project.compositions.find(value => value.id === selection.composition);
        if (composition === undefined || this.#editing.activeComposition !== composition.id) {
          throw new Error(`NLE Studio Composition actions target inactive Composition ${selection.composition}.`);
        }
        const locks = this.#editing.lockedTracks;
        const available = (plan: () => { readonly commands: readonly NleCommand[] }): NleStudioCompositionActionsProjection["compound"] => {
          try {
            applyNleTransaction(project, { commands: plan().commands });
            return { available: true };
          } catch (error) {
            return { available: false, diagnostic: error instanceof Error ? error.message : String(error) };
          }
        };
        const compound = available(() => planCompound(project, composition, selection.items, nleSessionMessage(effectiveLocale, "compoundDefaultName"), locks, effectiveLocale));
        const item = selection.items.length === 1 ? indexNleComposition(composition).item(selection.items[0]!)?.item : undefined;
        return { kind: request.kind, value: {
          compound, ...(item?.kind !== "present" || item.source !== "composition" ? {} : {
            nested: { item: item.id,
              makeUnique: available(() => planUniqueComposition(project, composition, item.id, locks, effectiveLocale)),
              explode: available(() => planExplodeComposition(project, composition, item.id, locks, effectiveLocale)) },
          }),
        } };
      }
      case "canvas": return { kind: "canvas", value: this.#canvas(await getCatalog(), locale) };
      case "inspector": {
        const catalog = await getCatalog();
        const observation = this.#surface.observe({ kind: "inspector", item: request.item, observations: this.#mediaTitles(catalog) }, locale);
        if (observation.kind !== "inspector") throw new Error("NLE Studio received an invalid Inspector projection.");
        return { kind: "inspector", value: observation.value };
      }
      case "transition-inspector": {
        const observation = this.#surface.observe(request, locale);
        if (observation.kind !== request.kind) throw new Error("NLE Studio received an invalid Transition Inspector projection.");
        return observation;
      }
      case "track-inspector": {
        const observation = this.#surface.observe(request, locale);
        if (observation.kind !== request.kind) throw new Error("NLE Studio received an invalid Track Inspector projection.");
        return observation;
      }
      case "audio-mix-inspector": {
        const observation = this.#surface.observe(request, locale);
        if (observation.kind !== request.kind) throw new Error("NLE Studio received an invalid Audio Mix Inspector projection.");
        return observation;
      }
      case "component-inputs": return { kind: "component-inputs", value: this.#componentInputs(request.item) };
      case "clipboard": return { kind: "clipboard", value: this.#clipboardProjection() };
      case "media": return { kind: "media", value: await this.#projectMedia(await getCatalog()) };
      case "media-library": return { kind: "media-library", value: await this.#mediaLibrary() };
      case "catalog": return { kind: "catalog", value: this.#catalog(locale) };
      case "preview": {
        if (request.tier !== undefined) {
          if (!isNleStudioPreviewTier(request.tier)) throw new Error(`NLE Studio preview tier ${String(request.tier)} is invalid.`);
          const changed = this.#previewEffective !== request.tier;
          this.#previewEffective = request.tier;
          if (changed) {
            this.#emit({ scope: "product", kind: "preview.tier-changed", status: this.#status(), invalidated: ["preview"] });
          }
        }
        return { kind: "preview", value: this.#previewProjection() };
      }
      case "action": return { kind: "action", value: this.observeAction(request.handle) };
      case "delivery": return {
        kind: "delivery",
        value: await this.#deliveryProjection(),
      };
    }
  }

  #receipt(
    operation: string,
    receipt: NleEditingSurfaceReceipt,
    result?: NleStudioOperationReceipt["result"],
    extraInvalidations: readonly NleStudioInvalidation[] = [],
  ): NleStudioOperationReceipt {
    const invalidated = new Set<NleStudioInvalidation>(extraInvalidations);
    if (receipt.projectChanged) { invalidated.add("project"); invalidated.add("delivery"); }
    for (const value of receipt.invalidated) {
      if (value === "programme") invalidated.add("preview");
      else invalidated.add(value);
    }
    return {
      operation,
      status: this.#status(receipt.status),
      projectChanged: receipt.projectChanged,
      invalidated: [...invalidated],
      ...(result === undefined ? {} : { result }),
    };
  }

  #observationReceipt(
    operation: string,
    invalidated: readonly NleStudioInvalidation[],
    result?: NleStudioOperationReceipt["result"],
  ): NleStudioOperationReceipt {
    return {
      operation,
      status: this.#status(),
      projectChanged: false,
      invalidated: [...invalidated],
      ...(result === undefined ? {} : { result }),
    };
  }

  async importMediaFile(request: NleStudioMediaImportRequest): Promise<NleStudioOperationReceipt> {
    this.#assertOpen();
    if (this.#mediaImport === undefined) {
      throw new Error("NLE Studio has no Project Media import port.");
    }
    const adopted = await this.#mediaImport.adopt(request);
    return this.#observationReceipt("media.import", ["media", "media-library"], { media: adopted.reference.path });
  }

  async editMediaLibrary(request: ProjectMediaLibraryEdit): Promise<NleStudioOperationReceipt> {
    this.#assertOpen();
    await this.#project.assets.editLibrary(request);
    return this.#observationReceipt(request.kind, ["media-library"]);
  }

  async editMediaAsset(request: ProjectMediaAssetEdit): Promise<NleStudioOperationReceipt> {
    this.#assertOpen();
    await this.#project.assets.editAsset(request, async asset => {
      if (this.#assertMediaUnused === undefined) throw new Error(nleSessionMessage(this.#lastLocale, "mediaDeleteNeedsCheck"));
      await this.#assertMediaUnused(this.#project, asset);
    });
    return this.#observationReceipt(request.kind, request.kind === "asset.remove" ? ["media", "media-library"] : ["media", "timeline", "canvas", "inspector"]);
  }

  draft(request: NleDraftRequest): NleStudioDraftResponse {
    this.#assertOpen();
    this.programme?.segments.setForegroundBusy(this.#foregroundLeaseId, request.kind === "begin" || request.kind === "replace");
    let draft: NleStudioDraftResponse["draft"];
    let receipt: NleStudioOperationReceipt | undefined;
    let notify = false;
    try {
      switch (request.kind) {
        case "begin": draft = this.#surface.beginDraft(request.id, request.expectedProjectRevision); break;
        case "replace": draft = this.#surface.replaceDraft(request.id, request.sequence, request.edits); notify = true; break;
        case "commit": receipt = this.#receipt("draft.commit",
          this.#surface.commitDraft(request.id, request.sequence, request.edits, request.operationId)); break;
        case "cancel": this.#surface.cancelDraft(request.id); notify = true; break;
      }
      return { ...(draft === undefined ? {} : { draft }), ...(receipt === undefined ? {} : { receipt }), preview: this.#previewProjection() };
    } catch (error) {
      if (request.kind === "replace") notify = true;
      throw error;
    } finally {
      if (notify) {
        this.#emit({ scope: "product", kind: "draft.changed", status: this.#status(), invalidated: ["preview"], draftId: request.id });
      }
    }
  }

  async command(command: NleEditingSurfaceCommand): Promise<NleStudioOperationReceipt> {
    this.#assertOpen();
    return this.#receipt(command.kind, this.#surface.command(command));
  }

  async operate(operation: NleStudioOperation): Promise<NleStudioOperationReceipt> {
    this.#assertOpen();
    const projectSnapshot = this.#projectLease.service.snapshot();
    if (projectSnapshot.revision !== operation.expectedProjectRevision) {
      throw new NleEditingSurfaceRevisionConflict(operation.expectedProjectRevision, projectSnapshot.revision);
    }
    const { project } = projectSnapshot;
    const composition = project.compositions.find(entry => entry.id === operation.composition);
    if (composition === undefined || this.#editing.activeComposition !== composition.id) {
      throw new Error(`NLE Studio Operation targets inactive Composition ${operation.composition}.`);
    }
    const commit = (commands: readonly NleCommand[], result?: NleStudioOperationReceipt["result"]) => {
      this.#assertOpen();
      if (this.#editing.activeComposition !== composition.id) throw new Error(`NLE Studio Operation targets inactive Composition ${composition.id}.`);
      if (commands.length === 0) return this.#observationReceipt(operation.kind, [], result);
      return this.#receipt(operation.kind, this.#surface.command({
        kind: "project.transact",
        expectedProjectRevision: projectSnapshot.revision,
        commands,
      }), result);
    };
    return await this.#executeOperation(project, composition, operation, commit, true);
  }

  async applyBatch(request: NleStudioApplyRequest): Promise<NleStudioApplyResponse> {
    this.#assertOpen();
    const snapshot = this.#projectLease.service.snapshot();
    if (request.expectedProjectRevision !== undefined && snapshot.revision !== request.expectedProjectRevision) {
      throw new NleEditingSurfaceRevisionConflict(request.expectedProjectRevision, snapshot.revision);
    }
    let workingProject = snapshot.project;
    let activeCompositionId = request.composition ?? this.#editing.activeComposition;
    if (!workingProject.compositions.some(entry => entry.id === activeCompositionId)) {
      throw new Error(`Unknown NLE Composition ${activeCompositionId}.`);
    }
    const allCommands: NleCommand[] = [];
    const steps: NleStudioApplyStepSummary[] = [];

    for (let index = 0; index < request.operations.length; index += 1) {
      const rawStep = request.operations[index]!;
      if (rawStep.kind === "project.transact") {
        const commands = rawStep.commands;
        if (commands.length > 0) {
          workingProject = applyNleTransaction(workingProject, { commands });
          allCommands.push(...commands);
        }
        steps.push({ index, kind: rawStep.kind, commands: commands.length });
        continue;
      }
      const stepCompId = rawStep.composition ?? activeCompositionId;
      const stepComp = workingProject.compositions.find(entry => entry.id === stepCompId);
      if (stepComp === undefined) {
        throw new Error(`Step ${index} (${rawStep.kind}): unknown Composition ${stepCompId}.`);
      }
      if (rawStep.kind === "composition.select") {
        if (!workingProject.compositions.some(entry => entry.id === rawStep.target)) {
          throw new Error(`Step ${index} (composition.select): unknown target Composition ${rawStep.target}.`);
        }
        activeCompositionId = rawStep.target;
        steps.push({ index, kind: rawStep.kind, commands: 0, result: { composition: rawStep.target } });
        continue;
      }
      const fullOp = {
        ...rawStep,
        composition: stepCompId,
        expectedProjectRevision: snapshot.revision,
      } as NleStudioOperation;
      let stepCommands: readonly NleCommand[] = [];
      let stepResult: NleStudioOperationReceipt["result"] | undefined;
      await this.#executeOperation(
        workingProject,
        stepComp,
        fullOp,
        (commands, result) => {
          stepCommands = commands;
          stepResult = result;
          return this.#observationReceipt(fullOp.kind, [], result);
        },
        false,
      );
      if (stepCommands.length > 0) {
        workingProject = applyNleTransaction(workingProject, { commands: stepCommands });
        allCommands.push(...stepCommands);
      }
      steps.push({
        index,
        kind: fullOp.kind,
        commands: stepCommands.length,
        ...(stepResult === undefined ? {} : { result: stepResult }),
      });
    }

    this.#packages.componentDefinitions.assertProject(workingProject);
    const finalComp = workingProject.compositions.find(entry => entry.id === activeCompositionId)
      ?? workingProject.compositions.find(entry => entry.id === workingProject.rootComposition)!;
    const duration = nleCompositionDuration(workingProject, finalComp);
    const rat = exactTemporalRational(duration);
    const durationSeconds = Number(rat.numerator) / Number(rat.denominator);
    const totalFrames = Math.round(durationSeconds * workingProject.editRate.numerator / workingProject.editRate.denominator);
    const finalAllTracks = [...finalComp.picture.tracks, ...finalComp.audio.tracks];
    const summary = {
      tracks: finalAllTracks.length,
      items: finalAllTracks.reduce((sum, track) => sum + track.items.length, 0),
      transitions: finalComp.picture.transitions.length,
      crossfades: finalComp.audio.crossfades.length,
      audioBuses: finalComp.audio.buses.length,
      durationSeconds: Number(durationSeconds.toFixed(4)),
      totalFrames,
    };

    if (request.dryRun === true) {
      return {
        dryRun: true,
        document: this.#projectDocument,
        composition: finalComp.id,
        baseRevision: snapshot.revision,
        revision: snapshot.revision,
        saved: false,
        commandCount: allCommands.length,
        steps,
        summary,
      };
    }

    if (allCommands.length > 0) {
      this.#projectLease.service.transact({
        expectedRevision: snapshot.revision,
        commands: allCommands,
      });
    }
    const shouldSave = request.save !== false && allCommands.length > 0;
    if (shouldSave) await this.save();
    const after = this.#projectLease.service.snapshot();
    return {
      dryRun: false,
      document: this.#projectDocument,
      composition: finalComp.id,
      baseRevision: snapshot.revision,
      revision: after.revision,
      saved: !after.dirty,
      commandCount: allCommands.length,
      steps,
      summary,
    };
  }

  async undoRedo(action: "undo" | "redo", request: NleStudioUndoRequest = {}): Promise<NleStudioUndoResponse> {
    this.#assertOpen();
    const requested = request.steps ?? 1;
    if (!Number.isSafeInteger(requested) || requested < 1) {
      throw new Error(`NLE ${action} steps must be a positive integer.`);
    }
    const baseRevision = this.#projectLease.service.snapshot().revision;
    let applied = 0;
    for (let i = 0; i < requested; i += 1) {
      const status = this.#surface.status();
      if (action === "undo" ? !status.projectHistory.canUndo : !status.projectHistory.canRedo) break;
      const currentRev = this.#projectLease.service.snapshot().revision;
      this.#receipt(`project.${action}`, this.#surface.command({
        kind: action === "undo" ? "project.undo" : "project.redo",
        expectedProjectRevision: currentRev,
      }));
      applied += 1;
    }
    if (applied > 0 && request.save !== false) await this.save();
    const after = this.#projectLease.service.snapshot();
    const status = this.#surface.status();
    return {
      action,
      document: this.#projectDocument,
      stepsApplied: applied,
      baseRevision,
      revision: after.revision,
      saved: !after.dirty,
      canUndo: status.projectHistory.canUndo,
      canRedo: status.projectHistory.canRedo,
    };
  }

  async inspectDetailed(request: NleStudioInspectRequest, locale?: string): Promise<Readonly<Record<string, unknown>>> {
    this.#assertOpen();
    const snapshot = this.#projectLease.service.snapshot();
    const { project, revision, dirty } = snapshot;
    const composition = findNleComposition(project, request.composition ?? this.#editing.activeComposition);
    const editRate = project.editRate;
    const toSeconds = (value: ExactTemporalValue): number => {
      const r = exactTemporalRational(value);
      return Number((Number(r.numerator) / Number(r.denominator)).toFixed(4));
    };
    const toFrame = (value: ExactTemporalValue): number => studioFramePosition(value, editRate);
    const groupByItem = new Map<string, string>();
    for (const group of composition.groups) {
      for (const itemId of group.items) groupByItem.set(itemId, group.id);
    }
    const summarizeItem = (item: NleItem) => ({
      id: item.id,
      kind: item.kind,
      ...(item.kind === "present" ? { source: item.source } : {}),
      ...(item.name === undefined ? {} : { name: item.name }),
      enabled: item.enabled,
      start: item.start,
      duration: item.duration,
      startSeconds: toSeconds(item.start),
      durationSeconds: toSeconds(item.duration),
      startFrame: toFrame(item.start),
      durationFrames: toFrame(item.duration),
      ...(item.kind === "present" && "asset" in item ? { asset: item.asset.path } : {}),
      ...(item.kind === "present" && item.source === "composition" ? { composition: item.composition } : {}),
      ...(item.kind === "present" && item.source === "component" ? {
        component: item.component,
        ...(item.parameterRefs === undefined ? {} : { parameterRefs: item.parameterRefs }),
      } : {}),
      ...(item.kind === "adjust" ? { operator: item.operator } : {}),
      ...(item.kind === "present" && "picture" in item && item.picture.processes !== undefined
        ? { pictureProcesses: item.picture.processes.map(p => ({ id: p.id, operator: p.operator, enabled: p.enabled })) } : {}),
      ...(item.kind === "present" && !("picture" in item) && item.processes !== undefined
        ? { audioProcesses: item.processes.map(p => ({ id: p.id, operator: p.operator, enabled: p.enabled })) } : {}),
      ...(groupByItem.has(item.id) ? { group: groupByItem.get(item.id) } : {}),
    });

    const previousComp = this.#editing.activeComposition;
    const switched = previousComp !== composition.id;
    if (switched) this.#editing.activeComposition = composition.id;
    try {
      const base = {
        document: this.#projectDocument,
        project: { id: project.id, name: project.name, rootComposition: project.rootComposition },
        revision,
        dirty,
        composition: {
          id: composition.id,
          name: composition.name,
          canvas: composition.picture.canvas,
          editRate,
          duration: nleCompositionDuration(project, composition),
          durationSeconds: toSeconds(nleCompositionDuration(project, composition)),
          totalFrames: toFrame(nleCompositionDuration(project, composition)),
        },
      };

      if (request.mode === "overview") {
        return {
          ...base,
          mode: "overview",
          compositions: project.compositions.map(comp => {
            const dur = nleCompositionDuration(project, comp);
            const allTracks = [...comp.picture.tracks, ...comp.audio.tracks];
            return {
              id: comp.id,
              name: comp.name,
              canvas: comp.picture.canvas,
              tracks: allTracks.length,
              items: allTracks.reduce((sum, track) => sum + track.items.length, 0),
              durationSeconds: toSeconds(dur),
              totalFrames: toFrame(dur),
            };
          }),
          tracks: [
            ...composition.picture.tracks.map(track => ({
              id: track.id,
              kind: "picture" as const,
              role: track.role,
              ...(track.name === undefined ? {} : { name: track.name }),
              enabled: track.enabled,
              items: track.items.map(summarizeItem),
            })),
            ...composition.audio.tracks.map(track => ({
              id: track.id,
              kind: "audio" as const,
              ...(track.name === undefined ? {} : { name: track.name }),
              enabled: track.enabled,
              audioBus: track.audioBus ?? defaultNleAudioBusId,
              gain: track.gain ?? 1,
              ...(track.pan === undefined ? {} : { pan: track.pan }),
              ...(track.sends === undefined ? {} : { sends: track.sends }),
              ...(track.processes === undefined ? {} : {
                processes: track.processes.map(p => ({ id: p.id, operator: p.operator, enabled: p.enabled })),
              }),
              items: track.items.map(summarizeItem),
            })),
          ],
          transitions: composition.picture.transitions.map(tr => ({
            id: tr.id,
            outgoing: tr.outgoing,
            incoming: tr.incoming,
            operator: tr.operator,
            enabled: tr.enabled !== false,
            duration: tr.duration,
            durationSeconds: toSeconds(tr.duration),
          })),
          crossfades: composition.audio.crossfades.map(cf => ({
            id: cf.id,
            outgoing: cf.outgoing,
            incoming: cf.incoming,
            curve: cf.curve ?? "equal-power",
            enabled: cf.enabled !== false,
            duration: cf.duration,
            durationSeconds: toSeconds(cf.duration),
          })),
          groups: composition.groups,
          audioBuses: composition.audio.buses,
          parameterRecords: (project.parameterRecords ?? []).map(rec => ({
            id: rec.id,
            name: rec.name,
            target: rec.target ?? "component",
            component: rec.component,
            group: rec.group,
            keys: Object.keys(rec.parameters),
          })),
        };
      }

      if (request.mode === "catalog") {
        const offerings = [
          ...this.#packages.components.map(entry => ({
            kind: "component" as const,
            package: entry.package,
            offering: entry.id,
            symbol: entry.value.component.symbol,
            role: entry.role,
            title: this.#context.packages.offering(entry.package, entry.id)?.titleMessage !== undefined
              ? this.#context.packages.message(entry.package, locale, this.#context.packages.offering(entry.package, entry.id)!.titleMessage!, entry.title)
              : entry.title,
            duration: entry.value.duration,
            defaultParameters: entry.value.parameters,
          })),
          ...this.#packages.adjusts.map(entry => ({
            kind: "adjust" as const,
            package: entry.package,
            offering: entry.id,
            symbol: entry.value.operator.symbol,
            role: entry.value.role,
            title: this.#context.packages.offering(entry.package, entry.id)?.titleMessage !== undefined
              ? this.#context.packages.message(entry.package, locale, this.#context.packages.offering(entry.package, entry.id)!.titleMessage!, entry.title)
              : entry.title,
            duration: entry.value.duration,
            defaultParameters: entry.value.parameters,
          })),
          ...this.#packages.processes.map(entry => ({
            kind: "process" as const,
            package: entry.package,
            offering: entry.id,
            symbol: entry.value.operator.symbol,
            medium: entry.value.medium,
            scopes: entry.value.scopes,
            temporal: entry.value.temporal,
            title: this.#context.packages.offering(entry.package, entry.id)?.titleMessage !== undefined
              ? this.#context.packages.message(entry.package, locale, this.#context.packages.offering(entry.package, entry.id)!.titleMessage!, entry.title)
              : entry.title,
            defaultParameters: entry.value.parameters,
          })),
          ...this.#packages.transitions.map(entry => ({
            kind: "transition" as const,
            package: entry.package,
            offering: entry.id,
            symbol: entry.value.operator.symbol,
            title: this.#context.packages.offering(entry.package, entry.id)?.titleMessage !== undefined
              ? this.#context.packages.message(entry.package, locale, this.#context.packages.offering(entry.package, entry.id)!.titleMessage!, entry.title)
              : entry.title,
            duration: entry.value.duration,
            defaultParameters: entry.value.parameters,
          })),
        ];
        return { ...base, mode: "catalog", offerings };
      }

      if (request.mode === "mix") {
        const mixObs = this.#surface.observe({ kind: "audio-mix-inspector" }, locale);
        return {
          ...base,
          mode: "mix",
          audioBuses: composition.audio.buses,
          audioTracks: composition.audio.tracks.map(track => ({
            id: track.id,
            name: track.name,
            enabled: track.enabled,
            gain: track.gain ?? 1,
            pan: track.pan ?? 0,
            audioBus: track.audioBus ?? defaultNleAudioBusId,
            sends: track.sends ?? [],
            processes: track.processes ?? [],
          })),
          crossfades: composition.audio.crossfades,
          inspector: mixObs.kind === "audio-mix-inspector" ? mixObs.value : undefined,
        };
      }

      if (request.mode === "track") {
        const pictureTrack = composition.picture.tracks.find(entry => entry.id === request.track);
        const audioTrack = pictureTrack === undefined ? composition.audio.tracks.find(entry => entry.id === request.track) : undefined;
        if (pictureTrack === undefined && audioTrack === undefined) {
          throw new Error(`Unknown NLE Track ${request.track} in Composition ${composition.id}.`);
        }
        if (audioTrack !== undefined) {
          const trackObs = this.#surface.observe({ kind: "track-inspector", track: audioTrack.id }, locale);
          return {
            ...base,
            mode: "track",
            track: {
              ...audioTrack,
              kind: "audio" as const,
              items: audioTrack.items.map(summarizeItem),
            },
            ...(trackObs.kind === "track-inspector" ? { inspector: trackObs.value } : {}),
          };
        }
        return {
          ...base,
          mode: "track",
          track: {
            ...pictureTrack!,
            kind: "picture" as const,
            items: pictureTrack!.items.map(summarizeItem),
          },
        };
      }

      if (request.mode === "item") {
        const located = indexNleComposition(composition).item(request.item);
        if (located === undefined) throw new Error(`Unknown NLE Item ${request.item} in Composition ${composition.id}.`);
        const catalog = await this.#project.assets.observe();
        const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
        const obs = this.#surface.observe({ kind: "inspector", item: located.item.id, observations: this.#mediaTitles(catalog, composition) }, locale);
        const source = this.#trimSource(project, located.item, entries);
        const limit = trimTrackNeighborLimits(located.track).get(located.item.id);
        const trimStart = projectTrimRange(project, composition, located.item, "start", editRate, source, limit?.start);
        const trimEnd = projectTrimRange(project, composition, located.item, "end", editRate, source, limit?.end);
        const piece = nleRetimeWindow(located.item);
        const transitions = located.medium === "picture"
          ? composition.picture.transitions.filter(t => t.outgoing === located.item.id || t.incoming === located.item.id)
          : [];
        const crossfades = located.medium === "audio"
          ? composition.audio.crossfades.filter(c => c.outgoing === located.item.id || c.incoming === located.item.id)
          : [];
        const group = composition.groups.find(g => g.items.includes(located.item.id));
        return {
          ...base,
          mode: "item",
          track: located.medium === "picture"
            ? { id: located.track.id, kind: "picture" as const, role: located.track.role, name: located.track.name }
            : { id: located.track.id, kind: "audio" as const, name: located.track.name },
          item: located.item,
          startSeconds: toSeconds(located.item.start),
          durationSeconds: toSeconds(located.item.duration),
          ...(piece === undefined ? {} : { retimeRate: piece.rate }),
          trimRanges: {
            ...(trimStart === undefined ? {} : { start: trimStart }),
            ...(trimEnd === undefined ? {} : { end: trimEnd }),
          },
          transitions,
          crossfades,
          ...(group === undefined ? {} : { group }),
          ...(obs.kind === "inspector" ? { inspector: obs.value } : {}),
        };
      }

      // mode === "at"
      const at = request.at;
      const picture: Record<string, unknown>[] = [];
      const adjust: Record<string, unknown>[] = [];
      const audio: Record<string, unknown>[] = [];
      composition.picture.tracks.forEach((track, trackIndex) => {
        if (!track.enabled) return;
        for (const item of track.items) {
          if (!item.enabled || compareExactTemporalValues(at, item.start) < 0
            || compareExactTemporalValues(at, nleItemEnd(item)) >= 0) continue;
          const local = subtractExactTemporalValues(at, item.start);
          let sourceSeconds: number | undefined;
          if (item.kind === "present" && (item.source === "media" || item.source === "composition")) {
            const piece = item.sourceTime.pieces.find(candidate =>
              compareExactTemporalValues(local, candidate.target.start) >= 0
              && compareExactTemporalValues(local, candidate.target.end) < 0);
            if (piece !== undefined && isAffineTemporalMapPiece(piece)) {
              sourceSeconds = toSeconds(extrapolateTemporalAffineMapPiece(piece, local));
            }
          }
          const common = {
            trackIndex,
            trackId: track.id,
            trackRole: track.role,
            itemId: item.id,
            kind: item.kind,
            ...(item.kind === "present" ? { source: item.source } : {}),
            ...(item.name === undefined ? {} : { name: item.name }),
            localSeconds: toSeconds(local),
            ...(sourceSeconds === undefined ? {} : { sourceSeconds }),
          };
          if (item.kind === "adjust") {
            adjust.push({ ...common, operator: item.operator });
          } else {
            picture.push({
              ...common,
              ...(item.source === "media" || item.source === "media-frame" ? { asset: item.asset.path } : {}),
              ...(item.source === "component" ? { component: item.component } : {}),
              ...(item.source === "composition" ? { composition: item.composition } : {}),
              layout: item.picture.layout,
              opacity: item.picture.opacity ?? 1,
              blendMode: item.picture.blendMode ?? "normal",
            });
          }
        }
      });
      composition.audio.tracks.forEach((track, trackIndex) => {
        if (!track.enabled) return;
        for (const item of track.items) {
          if (!item.enabled || compareExactTemporalValues(at, item.start) < 0
            || compareExactTemporalValues(at, nleItemEnd(item)) >= 0) continue;
          const local = subtractExactTemporalValues(at, item.start);
          let sourceSeconds: number | undefined;
          const piece = item.sourceTime.pieces.find(candidate =>
            compareExactTemporalValues(local, candidate.target.start) >= 0
            && compareExactTemporalValues(local, candidate.target.end) < 0);
          if (piece !== undefined && isAffineTemporalMapPiece(piece)) {
            sourceSeconds = toSeconds(extrapolateTemporalAffineMapPiece(piece, local));
          }
          audio.push({
            trackIndex,
            trackId: track.id,
            itemId: item.id,
            kind: item.kind,
            source: item.source,
            ...(item.name === undefined ? {} : { name: item.name }),
            localSeconds: toSeconds(local),
            ...(sourceSeconds === undefined ? {} : { sourceSeconds }),
            audioBus: track.audioBus ?? defaultNleAudioBusId,
            trackGain: track.gain ?? 1,
            ...(item.gain === undefined ? {} : { gain: item.gain }),
            ...(item.pan === undefined ? {} : { pan: item.pan }),
            ...(item.source === "media" ? { asset: item.asset.path } : {}),
            ...(item.source === "composition" ? { composition: item.composition } : {}),
          });
        }
      });
      const compIndex = indexNleComposition(composition);
      const activeTransitions = composition.picture.transitions
        .filter(tr => tr.enabled !== false)
        .flatMap(tr => {
          const outgoing = compIndex.item(tr.outgoing)?.item;
          if (outgoing === undefined) return [];
          const window = nleTransitionWindow(nleItemEnd(outgoing), tr.duration);
          if (compareExactTemporalValues(at, window.start) < 0 || compareExactTemporalValues(at, window.end) >= 0) return [];
          return [{
            id: tr.id,
            outgoing: tr.outgoing,
            incoming: tr.incoming,
            operator: tr.operator,
            startSeconds: toSeconds(window.start),
            endSeconds: toSeconds(window.end),
          }];
        });
      const activeCrossfades = composition.audio.crossfades
        .filter(cf => cf.enabled !== false)
        .flatMap(cf => {
          const outgoing = compIndex.item(cf.outgoing)?.item;
          if (outgoing === undefined) return [];
          const window = nleTransitionWindow(nleItemEnd(outgoing), cf.duration);
          if (compareExactTemporalValues(at, window.start) < 0 || compareExactTemporalValues(at, window.end) >= 0) return [];
          return [{
            id: cf.id,
            outgoing: cf.outgoing,
            incoming: cf.incoming,
            curve: cf.curve ?? "equal-power",
            startSeconds: toSeconds(window.start),
            endSeconds: toSeconds(window.end),
          }];
        });
      return {
        ...base,
        mode: "at",
        at,
        atSeconds: toSeconds(at),
        atFrame: toFrame(at),
        picture,
        adjust,
        audio,
        transitions: activeTransitions,
        crossfades: activeCrossfades,
      };
    } finally {
      if (switched) this.#editing.activeComposition = previousComp;
    }
  }

  async #executeOperation(
    project: NleProject,
    composition: NleComposition,
    operation: NleStudioOperation,
    commit: (commands: readonly NleCommand[], result?: NleStudioOperationReceipt["result"]) => NleStudioOperationReceipt,
    allowSessionOnly: boolean,
  ): Promise<NleStudioOperationReceipt> {
    const frameTime = (value: number) => studioFrameTime(value, project.editRate);
    const durationOverride = "durationFrames" in operation ? operation.durationFrames : undefined;
    const exactDurationOverride = operation.kind !== "transition.resize" && "duration" in operation ? operation.duration : undefined;
    if (durationOverride !== undefined && exactDurationOverride !== undefined) {
      throw new Error("NLE Studio occurrence cannot specify both duration and durationFrames.");
    }
    if (durationOverride !== undefined && (!Number.isSafeInteger(durationOverride) || durationOverride <= 0)) {
      throw new Error("NLE Studio occurrence duration must be a positive safe integer.");
    }
    if (exactDurationOverride !== undefined) {
      assertExactTemporalValue(exactDurationOverride, "NLE Studio occurrence duration");
      if (compareExactTemporalValues(exactDurationOverride, exactTemporalZero()) <= 0) {
        throw new Error("NLE Studio occurrence duration must be positive.");
      }
    }
    if ("at" in operation) {
      assertExactTemporalValue(operation.at, "NLE Studio edit position");
      if (compareExactTemporalValues(operation.at, exactTemporalZero()) < 0) throw new Error("NLE Studio edit position must be nonnegative.");
    }
    const duration = exactDurationOverride ?? (durationOverride === undefined ? undefined : frameTime(durationOverride));
    const resolveAssetSeeds = async (
      raw: Readonly<Record<string, string>> | undefined,
    ): Promise<Readonly<Record<string, NleAssetReference>> | undefined> => {
      if (raw === undefined) return undefined;
      const entries = Object.entries(raw);
      if (entries.length === 0) return undefined;
      const resolved = await Promise.all(entries.map(async ([slot, path]) => {
        const asset = await this.#project.assets.resolveAsset({ path });
        return [slot, { path: asset.reference.path }] as const;
      }));
      return Object.fromEntries(resolved);
    };
    const lockedTracks = this.#editing.lockedTracks;
    const context = { project, composition, lockedTracks };
    const allTracks = (): readonly NleTrack[] => [...composition.picture.tracks, ...composition.audio.tracks];
    const identity = (role: string) => `${role}-${randomUUID()}`;
    const placePresent = (
      input: { readonly track?: string; readonly target?: NleStudioDropDestination; readonly insertTracks?: readonly string[] },
      medium: "picture" | "audio",
      start: ExactTemporalValue,
      length: ExactTemporalValue,
      role?: NlePictureTrackRole,
    ) => {
      const target = input.target ?? (input.track === undefined ? undefined : { track: input.track });
      // Without a Component role this places Media or a Composition on a picture Track.
      const placement = medium === "audio"
        ? allocateTimelinePlacement(context, { medium: "audio", target, start, duration: length })
        : allocateTimelinePlacement(context, { medium: "picture", role: role ?? "picture", target, start, duration: length,
            media: role === undefined });
      if (input.insertTracks === undefined) return placement;
      if (target === undefined || !("track" in target)) throw new Error("NLE Studio insertion requires a destination Track.");
      const commands = planTimelineInsertion(context, target.track, input.insertTracks, start, length);
      return { ...placement, commands };
    };
    const navigate = (target: string, frame: number, next: readonly NestedVisit[]) => {
      if (!allowSessionOnly) {
        throw new Error(`NLE Operation ${operation.kind} is a viewport navigation command and cannot run inside apply.`);
      }
      if (!project.compositions.some(entry => entry.id === target)) throw new Error(`Unknown NLE Composition ${target}.`);
      this.#editing.activeComposition = target;
      this.#navigation = next;
      const segments = this.observeSegments();
      this.#emit({ scope: "segment-cache", composition: segments.composition, segments });
      return this.#sessionChange(operation.kind, ["timeline", "canvas", "inspector", "preview"],
        { composition: target, frame });
    };
    const resolveAssetPatch = async (
      raw: Readonly<Record<string, string | null>> | undefined,
    ): Promise<Readonly<Record<string, NleAssetReference | null>> | undefined> => {
      if (raw === undefined) return undefined;
      const entries = Object.entries(raw);
      if (entries.length === 0) return undefined;
      const resolved = await Promise.all(entries.map(async ([slot, path]) => {
        if (path === null) return [slot, null] as const;
        const asset = await this.#project.assets.resolveAsset({ path });
        return [slot, { path: asset.reference.path }] as const;
      }));
      return Object.fromEntries(resolved);
    };
    const applyProcessUpdate = async <P extends NleProcess>(
      current: P,
      patch: {
        readonly enabled?: boolean;
        readonly parameters?: Readonly<Record<string, unknown>>;
        readonly assets?: Readonly<Record<string, string | null>>;
        readonly mask?: NleEffectMask | null;
      },
    ): Promise<P> => {
      const resolvedAssets = await resolveAssetPatch(patch.assets);
      const next: Record<string, unknown> = {
        ...(structuredClone(current) as Record<string, unknown>),
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        ...(patch.parameters === undefined ? {} : { parameters: mergeParameterPatch(current.parameters, patch.parameters) }),
      };
      if (resolvedAssets !== undefined) {
        const merged: Record<string, NleAssetReference> = { ...(current.assets ?? {}) };
        for (const [slot, ref] of Object.entries(resolvedAssets)) {
          if (ref === null) delete merged[slot];
          else merged[slot] = ref;
        }
        if (Object.keys(merged).length > 0) next.assets = merged;
        else delete next.assets;
      }
      if (patch.mask !== undefined) {
        if (patch.mask === null) delete next.mask;
        else next.mask = structuredClone(patch.mask);
      }
      return next as P;
    };

    switch (operation.kind) {
      case "track-lock.set": {
        if (!allowSessionOnly) throw new Error("track-lock.set is session-only and cannot run inside apply.");
        if (!allTracks().some(track => track.id === operation.track)) {
          throw new Error(`Unknown NLE Track ${operation.track} in Composition ${composition.id}.`);
        }
        if (lockedTracks.has(operation.track) === operation.locked) return this.#observationReceipt(operation.kind, []);
        if (operation.locked) lockedTracks.add(operation.track);
        else lockedTracks.delete(operation.track);
        return this.#sessionChange(operation.kind, ["timeline", "canvas", "inspector"]);
      }
      case "track-layout-link.set": {
        if (!allowSessionOnly) throw new Error("track-layout-link.set is session-only and cannot run inside apply.");
        const track = composition.picture.tracks.find(entry => entry.id === operation.track);
        if (track === undefined) {
          if (composition.audio.tracks.some(entry => entry.id === operation.track)) {
            throw new Error(`NLE Track ${operation.track} has no editable Picture layout.`);
          }
          throw new Error(`Unknown NLE Track ${operation.track} in Composition ${composition.id}.`);
        }
        if (lockedTracks.has(track.id)) throw new Error(`NLE Track ${track.id} is locked.`);
        const linked = this.#editing.layoutLinkedTracks;
        if (linked.has(track.id) === operation.linked) return this.#observationReceipt(operation.kind, []);
        if (operation.linked) {
          if (!track.items.some(isNlePicturePresent)) throw new Error(`NLE Track ${track.id} has no editable Picture layout.`);
          linked.add(track.id);
        } else linked.delete(track.id);
        return this.#sessionChange(operation.kind, ["timeline"]);
      }
      case "timeline.rate-stretch": {
        const plan = planTimelineRateStretch(context, operation);
        if (plan.commands.length > 0 && this.#localAudio) {
          const planned = applyNleTransaction(project, { commands: plan.commands });
          for (const cmd of plan.commands) {
            const targetId = cmd.kind === "item.retime" ? cmd.id : (cmd.kind === "audio-item.replace" || cmd.kind === "picture-item.replace") ? cmd.item.id : undefined;
            if (targetId === undefined) continue;
            const loc = indexNleProject(planned).item(targetId);
            if (loc?.medium === "audio" && loc.item.source === "media" && loc.track.enabled && loc.item.enabled) {
              const { interpretation } = await this.#resolveMediaBinding(loc.item.asset.path);
              if (interpretation.domain !== undefined && interpretation.audio !== undefined) {
                const target = sealLocalTemporalDomain({ id: `${loc.item.id}:time`, duration: loc.item.duration });
                assertLocalAudioMediaReadExecutable({
                  mapping: { stages: [{ target, source: interpretation.domain, pieces: loc.item.sourceTime.pieces }] },
                  memberMap: interpretation.audio.map,
                  targetStart: loc.item.start,
                  targetRange: { start: exactTemporalZero(), end: loc.item.duration },
                  sampleRate: programmeAudioSampleRate,
                  subject: `NLE Item ${loc.item.id} Audio`,
                });
              }
            }
          }
        }
        return commit(plan.commands, {
          count: plan.count,
          rateNumerator: plan.rate.numerator,
          rateDenominator: plan.rate.denominator,
        });
      }
      case "timeline.slide": {
        const catalog = await this.#project.assets.observe();
        const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
        const plan = planTimelineSlide(context, operation, item => this.#trimSource(project, item, entries));
        return commit(plan.commands, { count: plan.count });
      }
      case "media.replace": {
        const { asset, interpretation } = await this.#resolveMediaBinding(operation.media);
        const plan = planMediaReplace(context, {
          item: operation.item,
          asset,
          interpretation,
          ...(operation.fit === undefined ? {} : { fit: operation.fit }),
          ...(operation.sourceStart === undefined ? {} : { sourceStart: operation.sourceStart }),
          ...(operation.includeGroup === undefined ? {} : { includeGroup: operation.includeGroup }),
        });
        return commit(plan.commands, { count: plan.replaced.length, item: plan.replaced[0]! });
      }
      case "attributes.paste": {
        const plan = planAttributesPaste(context, operation);
        return commit(plan.commands, { count: plan.count });
      }
      case "item.patch": {
        const resolvedAssets = await resolveAssetPatch(operation.assets);
        const plan = planItemPatch(context, {
          item: operation.item,
          ...(operation.name === undefined ? {} : { name: operation.name }),
          ...(operation.enabled === undefined ? {} : { enabled: operation.enabled }),
          ...(operation.layout === undefined ? {} : { layout: operation.layout }),
          ...(operation.crop === undefined ? {} : { crop: operation.crop }),
          ...(operation.opacity === undefined ? {} : { opacity: operation.opacity }),
          ...(operation.blendMode === undefined ? {} : { blendMode: operation.blendMode }),
          ...(operation.gain === undefined ? {} : { gain: operation.gain }),
          ...(operation.pan === undefined ? {} : { pan: operation.pan }),
          ...(operation.parameters === undefined ? {} : { parameters: operation.parameters }),
          ...(resolvedAssets === undefined ? {} : { resolvedAssets }),
          ...(operation.mask === undefined ? {} : { mask: operation.mask }),
        });
        return commit(plan.commands, { item: operation.item });
      }
      case "item.setEnabled": {
        const located = indexNleComposition(composition).item(operation.item);
        if (located === undefined) throw new Error(`Unknown NLE Item ${operation.item} in Composition ${composition.id}.`);
        if (lockedTracks.has(located.track.id)) {
          throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
        }
        return commit([{ kind: "item.update", id: located.item.id, enabled: operation.enabled }], { count: 1 });
      }
      // CLI-only: Studio UI creates Tracks implicitly on drop-insert and never exposes manual track.create.
      case "track.create": {
        const id = operation.id ?? identity(operation.trackKind === "audio" ? "audio" : "track");
        if (operation.trackKind === "audio") {
          const audioTrack: NleAudioTrack = {
            id, enabled: true, items: [],
            ...(operation.name === undefined ? {} : { name: operation.name }),
            ...(operation.audioBus === undefined ? {} : { audioBus: operation.audioBus }),
            ...(operation.gain === undefined ? {} : { gain: operation.gain }),
            ...(operation.pan === undefined ? {} : { pan: operation.pan }),
          };
          return commit([{
            kind: "audio-track.add",
            composition: composition.id,
            track: audioTrack,
            ...(operation.before === undefined ? {} : { before: operation.before }),
          }], { track: id });
        }
        const pictureTrack: NlePictureTrack = {
          id, role: operation.role, enabled: true, items: [],
          ...(operation.name === undefined ? {} : { name: operation.name }),
        };
        return commit([{
          kind: "picture-track.add",
          composition: composition.id,
          track: pictureTrack,
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { track: id });
      }
      case "track.update": {
        const pictureTrack = composition.picture.tracks.find(entry => entry.id === operation.track);
        if (pictureTrack !== undefined) {
          if (lockedTracks.has(pictureTrack.id)) throw new Error(`NLE Track ${pictureTrack.name ?? pictureTrack.id} is locked.`);
          if (operation.gain !== undefined || operation.pan !== undefined || operation.animations !== undefined
            || operation.audioBus !== undefined || operation.sends !== undefined) {
            throw new Error(`NLE Picture Track ${pictureTrack.id} does not support Audio routing or gain.`);
          }
          return commit([{
            kind: "picture-track.update",
            id: pictureTrack.id,
            ...(operation.name === undefined ? {} : { name: operation.name }),
            ...(operation.enabled === undefined ? {} : { enabled: operation.enabled }),
          }], { track: pictureTrack.id });
        }
        const audioTrack = composition.audio.tracks.find(entry => entry.id === operation.track);
        if (audioTrack === undefined) throw new Error(`Unknown NLE Track ${operation.track} in Composition ${composition.id}.`);
        if (lockedTracks.has(audioTrack.id)) throw new Error(`NLE Track ${audioTrack.name ?? audioTrack.id} is locked.`);
        return commit([{
          kind: "audio-track.update",
          id: audioTrack.id,
          ...(operation.name === undefined ? {} : { name: operation.name }),
          ...(operation.enabled === undefined ? {} : { enabled: operation.enabled }),
          ...(operation.gain === undefined ? {} : { gain: operation.gain }),
          ...(operation.pan === undefined ? {} : { pan: operation.pan }),
          ...(operation.animations === undefined ? {} : { animations: operation.animations }),
          ...(operation.audioBus === undefined ? {} : { audioBus: operation.audioBus }),
          ...(operation.sends === undefined ? {} : { sends: operation.sends }),
        }], { track: audioTrack.id });
      }
      // CLI-only: Studio UI removes disposable empty Tracks automatically via appendEmptyTrackCleanupCommands.
      case "track.remove": {
        const pictureTrack = composition.picture.tracks.find(entry => entry.id === operation.track);
        if (pictureTrack !== undefined) {
          if (lockedTracks.has(pictureTrack.id)) throw new Error(`NLE Track ${pictureTrack.name ?? pictureTrack.id} is locked.`);
          return commit([{ kind: "picture-track.remove", id: pictureTrack.id }], { track: pictureTrack.id });
        }
        const audioTrack = composition.audio.tracks.find(entry => entry.id === operation.track);
        if (audioTrack === undefined) throw new Error(`Unknown NLE Track ${operation.track} in Composition ${composition.id}.`);
        if (lockedTracks.has(audioTrack.id)) throw new Error(`NLE Track ${audioTrack.name ?? audioTrack.id} is locked.`);
        return commit([{ kind: "audio-track.remove", id: audioTrack.id }], { track: audioTrack.id });
      }
      case "composition.create": {
        const name = operation.name.trim();
        if (name.length === 0) throw new Error("NLE Composition name cannot be empty.");
        const id = operation.id ?? identity("composition");
        const nextComp: NleComposition = {
          id,
          name,
          picture: {
            canvas: {
              width: operation.width ?? composition.picture.canvas.width,
              height: operation.height ?? composition.picture.canvas.height,
            },
            tracks: [],
            transitions: [],
          },
          audio: {
            tracks: [],
            buses: [],
            crossfades: [],
          },
          groups: [],
        };
        return commit([{
          kind: "composition.add",
          composition: nextComp,
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { composition: id });
      }
      case "composition.update": {
        const targetId = operation.target ?? composition.id;
        const targetComp = project.compositions.find(entry => entry.id === targetId);
        if (targetComp === undefined) throw new Error(`Unknown NLE Composition ${targetId}.`);
        const name = operation.name === undefined ? undefined : operation.name.trim();
        if (name !== undefined && name.length === 0) throw new Error("NLE Composition name cannot be empty.");
        return commit([{
          kind: "composition.update",
          id: targetComp.id,
          ...(name === undefined ? {} : { name }),
          ...(operation.canvas === undefined ? {} : { canvas: operation.canvas }),
        }], { composition: targetComp.id });
      }
      case "composition.move": {
        const targetComp = project.compositions.find(entry => entry.id === operation.target);
        if (targetComp === undefined) throw new Error(`Unknown NLE Composition ${operation.target}.`);
        return commit([{
          kind: "composition.move",
          id: targetComp.id,
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { composition: targetComp.id });
      }
      case "composition.remove": {
        const targetComp = project.compositions.find(entry => entry.id === operation.target);
        if (targetComp === undefined) throw new Error(`Unknown NLE Composition ${operation.target}.`);
        return commit([{ kind: "composition.remove", id: targetComp.id }], { composition: targetComp.id });
      }
      case "project.update": {
        const name = operation.name === undefined ? undefined : operation.name.trim();
        if (name !== undefined && name.length === 0) throw new Error("NLE Project name cannot be empty.");
        return commit([{
          kind: "project.update",
          ...(name === undefined ? {} : { name }),
          ...(operation.rootComposition === undefined ? {} : { rootComposition: operation.rootComposition }),
          ...(operation.editRate === undefined ? {} : { editRate: operation.editRate }),
        }]);
      }
      case "group.link": {
        const id = operation.id ?? identity("group");
        return commit([{ kind: "group.link", composition: composition.id, group: { id, items: operation.items } }], { group: id });
      }
      case "group.unlink": {
        if (operation.items === undefined || operation.items.length === 0) {
          return commit([{ kind: "group.remove", composition: composition.id, id: operation.group }], { group: operation.group });
        }
        return commit([{ kind: "group.unlink", composition: composition.id, id: operation.group, items: operation.items }], { group: operation.group });
      }
      case "parameter-record.create": {
        const id = operation.id ?? identity("parameter");
        const record = {
          id,
          name: operation.name.trim(),
          ...(operation.target === undefined ? {} : { target: operation.target }),
          component: structuredClone(operation.component),
          group: operation.group,
          parameters: structuredClone(operation.parameters),
        };
        return commit([{ kind: "parameter-record.add", record }], { record: id });
      }
      case "parameter-record.update": {
        const existing = (project.parameterRecords ?? []).find(rec => rec.id === operation.record);
        if (existing === undefined) throw new Error(`Unknown NLE parameter record ${operation.record}.`);
        const nextParameters = operation.merge === false
          ? structuredClone(operation.parameters)
          : mergeParameterPatch(existing.parameters, operation.parameters);
        return commit([{ kind: "parameter-record.update", id: existing.id, parameters: nextParameters }], { record: existing.id });
      }
      case "parameter-record.rename": {
        const existing = (project.parameterRecords ?? []).find(rec => rec.id === operation.record);
        if (existing === undefined) throw new Error(`Unknown NLE parameter record ${operation.record}.`);
        return commit([{ kind: "parameter-record.rename", id: existing.id, name: operation.name.trim() }], { record: existing.id });
      }
      case "parameter-record.remove": {
        const existing = (project.parameterRecords ?? []).find(rec => rec.id === operation.record);
        if (existing === undefined) throw new Error(`Unknown NLE parameter record ${operation.record}.`);
        return commit([{ kind: "parameter-record.remove", id: existing.id }], { record: existing.id });
      }
      case "timeline.drop": {
        const plan = planTimelineDrop(context, operation);
        return commit(plan.commands, { track: plan.anchorTrack });
      }
      case "timeline.track-reorder":
        return commit(planTimelineTrackReorder(composition, lockedTracks, operation.track, operation.before), { track: operation.track });
      case "timeline.slip":
      case "timeline.retime":
      case "timeline.speed-curve": {
        const plan = await this.#planSourceEdit(context, operation);
        return commit(plan.commands, { count: plan.count });
      }
      case "timeline.trim":
      case "timeline.roll":
      case "timeline.ripple-trim":
      case "timeline.split":
      case "timeline.remove":
      case "timeline.ripple-remove":
      case "timeline.close-gap": {
        const plan = planTimelineEdit(context, operation);
        if (operation.kind === "timeline.trim" && plan.commands.length > 0) {
          const catalog = await this.#project.assets.observe();
          const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
          const trims = plan.commands.filter(command => command.kind === "item.trim");
          const preparation = prepareOrdinaryTrims(composition, lockedTracks, trims, item => this.#trimSource(project, item, entries));
          return commit([...preparation, ...plan.commands], { count: plan.count });
        }
        const roll = plan.commands.find(command => command.kind === "item.roll");
        if (roll !== undefined) {
          const catalog = await this.#project.assets.observe();
          const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
          const index = indexNleComposition(composition);
          const commands = prepareRoll(index.item(roll.left)!.item, index.item(roll.right)!.item,
            roll.at, item => this.#trimSource(project, item, entries));
          return commit(commands, { count: plan.count });
        }
        const trims = plan.commands.filter(command => command.kind === "item.ripple-trim");
        if (trims.length > 0) {
          const catalog = await this.#project.assets.observe();
          const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
          const index = indexNleProject(project);
          const preparation = trims.flatMap(({ id, edge, at }) => {
            const { item } = index.item(id)!;
            const prepare = planTrimEdge(item, edge, at, this.#trimSource(project, item, entries));
            return prepare === undefined ? [] : [prepare];
          });
          return commit([...preparation, ...plan.commands], { count: plan.count });
        }
        return commit(plan.commands, { count: plan.count });
      }
      case "clipboard.copy":
      case "clipboard.cut": {
        if (!allowSessionOnly) throw new Error(`${operation.kind} is session-only and cannot run inside apply.`);
        const clipboard = captureStudioClipboard(project, composition, operation.items);
        const commands = operation.kind === "clipboard.cut"
          ? planTimelineEdit(context, { ...operation, kind: "timeline.remove" }).commands
          : [];
        const receipt = commit(commands, { count: clipboard.count });
        this.#clipboard = clipboard;
        return this.#clipboardChanged(receipt);
      }
      case "clipboard.paste": {
        if (!allowSessionOnly) throw new Error("clipboard.paste is session-only and cannot run inside apply.");
        if (this.#clipboard === undefined) throw new Error("NLE Studio clipboard is empty.");
        const plan = planStudioPaste(this.#clipboard, project, composition, lockedTracks, operation.at);
        return commit(plan.commands, { item: plan.items[0]!, count: plan.items.length });
      }
      case "media.drop": {
        const plan = await this.#planMediaDrop(project, composition, operation);
        return commit(plan.commands, plan.result);
      }
      case "media.place-on-new-tracks": {
        const catalog = await this.#project.assets.observe();
        const sources = await Promise.all(operation.media.map(media => this.#resolveMediaBinding(media, catalog)));
        const { commands, item, count } = planMediaOnNewTracks(project, composition, sources, operation.at);
        return commit(commands, { item, count });
      }
      case "media.materialize": {
        const { asset, interpretation } = await this.#resolveMediaBinding(operation.media);
        const at = operation.at;
        const length = duration ?? defaultMediaPlacementDuration(project, interpretation);
        if (interpretation.domain !== undefined && compareExactTemporalValues(length, interpretation.domain.duration) > 0) {
          throw new Error(`NLE Studio placement duration exceeds Project Media ${operation.media}.`);
        }
        const explicitTrackId = operation.track ?? ("target" in operation && operation.target && typeof operation.target === "object" && "track" in operation.target && typeof operation.target.track === "string" ? operation.target.track : undefined);
        const explicitMedium: "picture" | "audio" | undefined = explicitTrackId === undefined
          ? undefined
          : composition.picture.tracks.some(entry => entry.id === explicitTrackId)
            ? "picture"
            : composition.audio.tracks.some(entry => entry.id === explicitTrackId)
              ? "audio"
              : undefined;
        const medium: "picture" | "audio" = explicitMedium
          ?? (interpretation.picture === undefined ? "audio" : "picture");
        const placement = placePresent(operation, medium, at, length);
        const item = operation.id ?? identity("media");
        const materialization = createMediaAssetMaterialization(placement.project, {
          itemId: item, asset, interpretation, track: placement.track, at, duration: length,
          ...(operation.layout === undefined ? {} : { picture: { layout: operation.layout } }),
        });
        const commands: NleCommand[] = [...placement.commands, ...materialization.commands];
        if (medium === "picture" && interpretation.audio !== undefined && explicitTrackId === undefined) {
          const afterPicture = applyNleTransaction(project, { commands });
          const nextComposition = afterPicture.compositions.find(entry => entry.id === composition.id)!;
          const audioPlacement = allocateTimelinePlacement(
            { project: afterPicture, composition: nextComposition, lockedTracks },
            { medium: "audio", target: undefined, start: at, duration: length },
          );
          const audioItem = identity("media");
          const audioMaterialization = createMediaAssetMaterialization(audioPlacement.project, {
            itemId: audioItem, asset, interpretation, track: audioPlacement.track, at, duration: length,
          });
          commands.push(
            ...audioPlacement.commands,
            ...audioMaterialization.commands,
            { kind: "group.add", composition: composition.id, group: { id: identity("group"), items: [item, audioItem] } },
          );
        }
        return commit(commands, { item, track: placement.track });
      }
      case "media.freeze": {
        const plan = await this.#planMediaFreeze(project, composition, operation);
        return commit(plan.commands, plan.result);
      }
      case "component.materialize": {
        const offering = this.#packages.component(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Component offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const at = operation.at;
        const length = duration ?? offering.value.duration;
        const placement = placePresent(operation, "picture", at, length, offering.role);
        const item = operation.id ?? identity("component");
        const initialLayout = operation.layout ?? offering.value.layout;
        const layout = typeof initialLayout === "function" ? initialLayout(structuredClone(composition.picture.canvas)) : initialLayout;
        if (layout !== undefined || typeof initialLayout === "function") {
          assertNlePictureLayout(layout, `Component offering ${offering.package}#${offering.id} layout`);
        }
        const mergedParameters = operation.replaceParameters === true
          ? structuredClone(operation.parameters ?? {})
          : mergeOfferingParameters(offering.value.parameters, operation.parameters);
        const localParameters: Record<string, unknown> = { ...mergedParameters };
        const parameterRefs = operation.parameterRefs !== undefined && operation.parameterRefs.length > 0
          ? [...operation.parameterRefs] : undefined;
        if (parameterRefs !== undefined) {
          const byId = new Map((placement.project.parameterRecords ?? []).map(rec => [rec.id, rec]));
          for (const refId of parameterRefs) {
            const rec = byId.get(refId);
            if (rec === undefined) throw new Error(`Unknown NLE parameter record ${refId}.`);
            for (const key of Object.keys(rec.parameters)) delete localParameters[key];
          }
        }
        const creation = {
          id: item, track: placement.track,
          ...(operation.name === undefined ? {} : { name: operation.name }),
          component: offering.value.component,
          parameters: localParameters,
          ...(parameterRefs === undefined ? {} : { parameterRefs }),
          at, duration: length, ...(layout === undefined ? {} : { layout }),
        };
        let materialization = createComponentMaterialization(placement.project, creation);
        const seeds = Object.entries(operation.assets ?? {});
        if (seeds.length > 0) {
          const draft = applyNleTransaction(placement.project, materialization);
          const inputs = this.#packages.authoring.componentMediaInputs(createNleComponentAuthoringContext(draft, item));
          const bindings = await Promise.all(seeds.map(async ([slot, path]) => {
            const input = inputs.find(candidate => candidate.slot === slot);
            if (input !== undefined) {
              const binding = await this.#resolveMediaBinding(path);
              if (!acceptsNleComponentMedia(input, binding.interpretation)) {
                throw new Error(`Project Media ${path} does not satisfy Component ${item} input ${slot}.`);
              }
              return [slot, binding.asset] as const;
            }
            const resolved = await this.#project.assets.resolveAsset({ path });
            return [slot, { path: resolved.reference.path }] as const;
          }));
          materialization = createComponentMaterialization(placement.project, { ...creation, assets: Object.fromEntries(bindings) });
        }
        return commit([...placement.commands, ...materialization.commands], { item, track: placement.track });
      }
      case "adjust.materialize": {
        const offering = this.#packages.adjust(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Adjust offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const start = operation.at;
        const length = duration ?? offering.value.duration;
        const placement = allocateTimelinePlacement(context, {
          medium: "picture", role: offering.value.role, target: operation.target,
          start, duration: length, adjust: true,
        });
        const item = operation.id ?? identity("adjust");
        const assets = await resolveAssetSeeds(operation.assets);
        const materialization = createAdjustMaterialization(placement.project, {
          id: item, track: placement.track, at: start, duration: length,
          ...(operation.name === undefined ? {} : { name: operation.name }),
          operator: offering.value.operator,
          parameters: mergeOfferingParameters(offering.value.parameters, operation.parameters),
          ...(assets === undefined ? {} : { assets }),
          ...(operation.mask === undefined ? {} : { mask: operation.mask }),
          ...(operation.controlTime === undefined ? {} : { controlTime: operation.controlTime }),
        });
        return commit([...placement.commands, ...materialization.commands], { item, track: placement.track });
      }
      case "process.materialize": {
        const offering = this.#packages.process(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Process offering ${operation.package}#${operation.offering} is not selected.`);
        }
        if (!offering.scopes.includes("item")) {
          throw new Error(`NLE Studio Process ${operation.package}#${operation.offering} cannot be applied to a Timeline Item.`);
        }
        const { medium, operator, parameters: baseParameters, timing } = offering;
        const parameters = mergeOfferingParameters(baseParameters, operation.parameters);
        const assets = await resolveAssetSeeds(operation.assets);
        const { items, before } = operation;
        if (items.length === 0 || new Set(items).size !== items.length || (before !== undefined && items.length !== 1)) {
          throw new Error("NLE Studio Process requires distinct target Items and one target for an insertion anchor.");
        }
        const index = indexNleComposition(composition);
        const commands = items.map((id, idx): NleCommand => {
          const located = index.item(id);
          if (located === undefined || located.medium !== medium || located.item.kind !== "present") {
            throw new Error(`NLE Studio Process ${operation.offering} requires Item ${id} to be a Present with ${medium} in ${composition.id}.`);
          }
          const { item, track } = located;
          if (lockedTracks.has(track.id)) throw new Error(`NLE Studio Item ${id} is on locked Track ${track.name ?? track.id}.`);
          const procId = operation.id === undefined ? identity("process") : (items.length === 1 ? operation.id : `${operation.id}-${idx + 1}`);
          const controlTime = operation.controlTime ?? timing ?? nleLinearTimeMapping(item.duration);
          if (medium === "picture") {
            const process: NlePictureProcess = {
              id: procId, operator, parameters, enabled: true,
              ...(assets === undefined ? {} : { assets }),
              ...(operation.mask === undefined ? {} : { mask: operation.mask }),
              ...(operation.activeRange === undefined ? {} : { activeRange: operation.activeRange }),
              controlTime,
            };
            return { kind: "picture-process.add", item: id, process, ...(before === undefined ? {} : { before }) };
          }
          if (operation.mask !== undefined) {
            throw new Error(`NLE Audio Process ${operation.offering} does not support a Picture mask.`);
          }
          const process: NleAudioItemProcess = {
            id: procId, operator, parameters, enabled: true,
            ...(assets === undefined ? {} : { assets }),
            ...(operation.activeRange === undefined ? {} : { activeRange: operation.activeRange }),
            controlTime,
          };
          return { kind: "audio-item-process.add", item: id, process, ...(before === undefined ? {} : { before }) };
        });
        const first = commands[0]!;
        const firstProcessId = first.kind === "picture-process.add" || first.kind === "audio-item-process.add" ? first.process.id : "";
        return commit(commands, { count: commands.length,
          ...(commands.length === 1 ? { item: items[0]!, process: firstProcessId } : {}) });
      }
      case "process.enable":
      case "process.move":
      case "process.timing":
      case "process.update":
      case "process.remove": {
        const located = indexNleComposition(composition).item(operation.item);
        const result = { item: operation.item, process: operation.process };
        if (operation.medium === "picture") {
          const item = located?.medium === "picture" && located.item.kind === "present" ? located.item : undefined;
          const process = item?.picture.processes?.find(entry => entry.id === operation.process);
          if (item === undefined || process === undefined) {
            throw new Error(`NLE Item ${operation.item} has no picture Process ${operation.process}.`);
          }
          if (operation.kind === "process.update") {
            const updated = await applyProcessUpdate(process, operation);
            return commit([{ kind: "picture-process.replace", item: operation.item, process: updated }], result);
          }
          if (operation.kind === "process.enable") {
            return commit(process.enabled === operation.enabled ? [] : [{
              kind: "picture-process.replace", item: operation.item, process: { ...process, enabled: operation.enabled },
            }], result);
          }
          if (operation.kind === "process.timing") {
            const timing = process.controlTime;
            if (operation.edge === "mapping") {
              if (timing === undefined || "pieces" in timing) return commit([], result);
              return commit([{ kind: "picture-process.retime", item: operation.item, id: process.id,
                controlTime: { ...resolveNleProcessTime(timing, item.duration), controlDuration: timing.controlDuration },
              }], result);
            }
            const controlDuration = nleProcessControlDuration(timing, item.duration);
            return commit([{ kind: "picture-process.retime", item: operation.item, id: process.id, controlTime: {
              edge: operation.edge, controlDuration,
              duration: duration ?? (timing !== undefined && "edge" in timing ? timing.duration : controlDuration),
            } }], result);
          }
          if (operation.kind === "process.remove") return commit([{ kind: "picture-process.remove", item: operation.item, id: process.id }], result);
          return commit(operation.before === process.id ? [] : [{
            kind: "picture-process.move", item: operation.item, id: process.id, ...(operation.before === undefined ? {} : { before: operation.before }),
          }], result);
        }
        const item = located?.medium === "audio" ? located.item : undefined;
        const process = item?.processes?.find(entry => entry.id === operation.process);
        if (item === undefined || process === undefined) {
          throw new Error(`NLE Item ${operation.item} has no audio Process ${operation.process}.`);
        }
        if (operation.kind === "process.update") {
          if (operation.mask !== undefined) throw new Error(`NLE Audio Process ${process.id} does not support a Picture mask.`);
          const updated = await applyProcessUpdate(process, operation);
          return commit([{ kind: "audio-item-process.replace", item: operation.item, process: updated }], result);
        }
        if (operation.kind === "process.enable") {
          return commit(process.enabled === operation.enabled ? [] : [{
            kind: "audio-item-process.replace", item: operation.item, process: { ...process, enabled: operation.enabled },
          }], result);
        }
        if (operation.kind === "process.timing") {
          const timing = process.controlTime;
          if (operation.edge === "mapping") {
            if (timing === undefined || "pieces" in timing) return commit([], result);
            return commit([{ kind: "audio-item-process.retime", item: operation.item, id: process.id,
              controlTime: { ...resolveNleProcessTime(timing, item.duration), controlDuration: timing.controlDuration },
            }], result);
          }
          const controlDuration = nleProcessControlDuration(timing, item.duration);
          return commit([{ kind: "audio-item-process.retime", item: operation.item, id: process.id, controlTime: {
            edge: operation.edge, controlDuration,
            duration: duration ?? (timing !== undefined && "edge" in timing ? timing.duration : controlDuration),
          } }], result);
        }
        if (operation.kind === "process.remove") return commit([{ kind: "audio-item-process.remove", item: operation.item, id: process.id }], result);
        return commit(operation.before === process.id ? [] : [{
          kind: "audio-item-process.move", item: operation.item, id: process.id, ...(operation.before === undefined ? {} : { before: operation.before }),
        }], result);
      }
      case "track-process.materialize": {
        const offering = this.#packages.process(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Process offering ${operation.package}#${operation.offering} is not selected.`);
        }
        if (offering.medium !== "audio" || !offering.scopes.includes("track")) {
          throw new Error(`NLE Studio Process ${operation.package}#${operation.offering} cannot be applied to an Audio Track.`);
        }
        const track = composition.audio.tracks.find(entry => entry.id === operation.track);
        if (track === undefined) {
          throw new Error(`NLE Studio Track ${operation.track} is not an Audio Track in ${composition.id}.`);
        }
        if (lockedTracks.has(track.id)) {
          throw new Error(`NLE Studio Track ${track.name ?? track.id} is locked.`);
        }
        const parameters = mergeOfferingParameters(offering.parameters, operation.parameters);
        const assets = await resolveAssetSeeds(operation.assets);
        const processId = operation.id ?? identity("process");
        return commit([{
          kind: "audio-track-process.add",
          track: track.id,
          process: {
            id: processId,
            operator: offering.operator,
            parameters,
            enabled: true,
            ...(assets === undefined ? {} : { assets }),
          },
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { track: track.id, process: processId });
      }
      case "track-process.enable":
      case "track-process.move":
      case "track-process.update":
      case "track-process.remove": {
        const track = composition.audio.tracks.find(entry => entry.id === operation.track);
        const process = track?.processes?.find(entry => entry.id === operation.process);
        if (track === undefined || process === undefined) {
          throw new Error(`NLE Audio Track ${operation.track} has no Process ${operation.process}.`);
        }
        if (lockedTracks.has(track.id)) {
          throw new Error(`NLE Studio Track ${track.name ?? track.id} is locked.`);
        }
        const result = { track: track.id, process: process.id };
        if (operation.kind === "track-process.update") {
          const updated = await applyProcessUpdate(process, operation);
          return commit([{ kind: "audio-track-process.replace", track: track.id, process: updated }], result);
        }
        if (operation.kind === "track-process.enable") {
          return commit(process.enabled === operation.enabled ? [] : [{
            kind: "audio-track-process.replace", track: track.id, process: { ...process, enabled: operation.enabled },
          }], result);
        }
        if (operation.kind === "track-process.remove") {
          return commit([{ kind: "audio-track-process.remove", track: track.id, id: process.id }], result);
        }
        return commit(operation.before === process.id ? [] : [{
          kind: "audio-track-process.move", track: track.id, id: process.id,
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], result);
      }
      case "audio-bus.create": {
        const name = operation.name.trim();
        if (name.length === 0) throw new Error("NLE Audio Bus name cannot be empty.");
        const id = operation.id ?? identity("bus");
        const output = operation.output === undefined || operation.output === defaultNleAudioBusId ? undefined : operation.output;
        const bus: NleAudioBus = {
          id, name, enabled: true,
          ...(output === undefined ? {} : { output }),
        };
        return commit([{ kind: "audio-bus.add", composition: composition.id, bus }], { bus: id });
      }
      case "audio-bus.update": {
        const existing = composition.audio.buses.find(candidate => candidate.id === operation.bus);
        if (existing === undefined && operation.bus !== defaultNleAudioBusId) {
          throw new Error(`Unknown NLE Audio Bus ${operation.bus} in Composition ${composition.id}.`);
        }
        const base: NleAudioBus = existing ?? { id: defaultNleAudioBusId, name: "Master", enabled: true };
        const nextName = operation.name === undefined ? base.name : operation.name.trim();
        if (nextName.length === 0) throw new Error("NLE Audio Bus name cannot be empty.");
        const nextEnabled = operation.enabled ?? base.enabled;
        const nextGain = operation.gain === undefined ? base.gain : (operation.gain === null || operation.gain === 1 ? undefined : operation.gain);
        const nextPan = operation.pan === undefined ? base.pan : (operation.pan === null || operation.pan === 0 ? undefined : operation.pan);
        const nextAnimations = operation.animations === undefined
          ? base.animations
          : (operation.animations === null || Object.keys(operation.animations).length === 0 ? undefined : operation.animations);
        const nextOutput = base.id === defaultNleAudioBusId
          ? undefined
          : operation.output === undefined
            ? base.output
            : (operation.output === null || operation.output === defaultNleAudioBusId ? undefined : operation.output);
        const nextSends = operation.sends === undefined
          ? base.sends
          : (operation.sends === null || operation.sends.length === 0 ? undefined : operation.sends);
        const bus: NleAudioBus = {
          id: base.id,
          name: nextName,
          enabled: nextEnabled,
          ...(nextOutput === undefined ? {} : { output: nextOutput }),
          ...(nextGain === undefined ? {} : { gain: nextGain }),
          ...(nextPan === undefined ? {} : { pan: nextPan }),
          ...(nextAnimations === undefined ? {} : { animations: nextAnimations }),
          ...(nextSends === undefined ? {} : { sends: nextSends }),
          ...(base.processes === undefined ? {} : { processes: base.processes }),
        };
        if (existing === undefined) {
          const first = composition.audio.buses[0]?.id;
          return commit([{
            kind: "audio-bus.add", composition: composition.id, bus,
            ...(first === undefined ? {} : { before: first }),
          }], { bus: bus.id });
        }
        return commit([{ kind: "audio-bus.replace", composition: composition.id, bus }], { bus: bus.id });
      }
      case "audio-bus.remove": {
        if (operation.bus === defaultNleAudioBusId) {
          throw new Error("Master Audio Bus cannot be removed.");
        }
        const existing = composition.audio.buses.find(candidate => candidate.id === operation.bus);
        if (existing === undefined) {
          throw new Error(`Unknown NLE Audio Bus ${operation.bus} in Composition ${composition.id}.`);
        }
        const commands: NleCommand[] = [];
        for (const track of composition.audio.tracks) {
          const resetBus = track.audioBus === operation.bus;
          const hadSend = track.sends?.some(send => send.to === operation.bus) === true;
          if (!resetBus && !hadSend) continue;
          if (lockedTracks.has(track.id)) {
            throw new Error(`NLE Audio Bus ${existing.name} is referenced by locked Track ${track.name ?? track.id}.`);
          }
          const filteredSends = track.sends?.filter(send => send.to !== operation.bus);
          commands.push({
            kind: "audio-track.update",
            id: track.id,
            ...(resetBus ? { audioBus: null } : {}),
            ...(hadSend ? { sends: filteredSends && filteredSends.length > 0 ? filteredSends : null } : {}),
          });
        }
        for (const other of composition.audio.buses) {
          if (other.id === operation.bus) continue;
          const resetOutput = other.output === operation.bus;
          const hadSend = other.sends?.some(send => send.to === operation.bus) === true;
          const hadBusInput = other.processes?.some(proc => Object.values(proc.busInputs ?? {}).includes(operation.bus)) === true;
          if (!resetOutput && !hadSend && !hadBusInput) continue;
          const filteredSends = other.sends?.filter(send => send.to !== operation.bus);
          const nextProcesses = other.processes?.map((proc): NleAudioBusProcess => {
            if (proc.busInputs === undefined) return proc;
            const remaining = Object.entries(proc.busInputs).filter(([, source]) => source !== operation.bus);
            const { busInputs: _old, ...rest } = proc;
            return remaining.length === 0 ? rest : { ...rest, busInputs: Object.fromEntries(remaining) };
          });
          const { output: _oldOut, sends: _oldSends, processes: _oldProcs, ...restBus } = other;
          commands.push({
            kind: "audio-bus.replace",
            composition: composition.id,
            bus: {
              ...restBus,
              ...(!resetOutput && other.output !== undefined ? { output: other.output } : {}),
              ...(filteredSends !== undefined && filteredSends.length > 0 ? { sends: filteredSends } : {}),
              ...(nextProcesses !== undefined && nextProcesses.length > 0 ? { processes: nextProcesses } : {}),
            },
          });
        }
        commands.push({ kind: "audio-bus.remove", composition: composition.id, id: operation.bus });
        return commit(commands, { bus: operation.bus });
      }
      case "bus-process.materialize": {
        const offering = this.#packages.process(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Process offering ${operation.package}#${operation.offering} is not selected.`);
        }
        if (offering.medium !== "audio" || !offering.scopes.includes("bus")) {
          throw new Error(`NLE Studio Process ${operation.package}#${operation.offering} cannot be applied to an Audio Bus.`);
        }
        const existing = composition.audio.buses.find(candidate => candidate.id === operation.bus);
        if (existing === undefined && operation.bus !== defaultNleAudioBusId) {
          throw new Error(`Unknown NLE Audio Bus ${operation.bus} in Composition ${composition.id}.`);
        }
        const parameters = mergeOfferingParameters(offering.parameters, operation.parameters);
        const assets = await resolveAssetSeeds(operation.assets);
        const processId = operation.id ?? identity("process");
        const newProcess: NleAudioBusProcess = {
          id: processId,
          operator: offering.operator,
          parameters,
          enabled: true,
          ...(assets === undefined ? {} : { assets }),
        };
        const base: NleAudioBus = existing ?? { id: defaultNleAudioBusId, name: "Master", enabled: true };
        const current = [...(base.processes ?? [])];
        if (operation.before === undefined) {
          current.push(newProcess);
        } else {
          const index = current.findIndex(entry => entry.id === operation.before);
          if (index < 0) throw new Error(`Unknown NLE Bus Process anchor ${operation.before}.`);
          current.splice(index, 0, newProcess);
        }
        const nextBus: NleAudioBus = { ...base, processes: current };
        if (existing === undefined) {
          const first = composition.audio.buses[0]?.id;
          return commit([{
            kind: "audio-bus.add", composition: composition.id, bus: nextBus,
            ...(first === undefined ? {} : { before: first }),
          }], { bus: nextBus.id, process: processId });
        }
        return commit([{ kind: "audio-bus.replace", composition: composition.id, bus: nextBus }], { bus: nextBus.id, process: processId });
      }
      case "bus-process.enable":
      case "bus-process.move":
      case "bus-process.remove":
      case "bus-process.update":
      case "bus-process.input": {
        const bus = composition.audio.buses.find(candidate => candidate.id === operation.bus);
        const processes = bus?.processes ?? [];
        const index = processes.findIndex(entry => entry.id === operation.process);
        if (bus === undefined || index < 0) {
          throw new Error(`NLE Audio Bus ${operation.bus} has no Process ${operation.process}.`);
        }
        const current = processes[index]!;
        const result = { bus: bus.id, process: current.id };
        let nextProcesses: NleAudioBusProcess[];
        if (operation.kind === "bus-process.enable") {
          if (current.enabled === operation.enabled) return commit([], result);
          nextProcesses = processes.map(entry => entry.id === current.id ? { ...entry, enabled: operation.enabled } : entry);
        } else if (operation.kind === "bus-process.remove") {
          nextProcesses = processes.filter(entry => entry.id !== current.id);
        } else if (operation.kind === "bus-process.move") {
          if (operation.before === current.id) return commit([], result);
          const remaining = processes.filter(entry => entry.id !== current.id);
          if (operation.before === undefined) {
            remaining.push(current);
          } else {
            const targetIndex = remaining.findIndex(entry => entry.id === operation.before);
            if (targetIndex < 0) throw new Error(`Unknown NLE Bus Process anchor ${operation.before}.`);
            remaining.splice(targetIndex, 0, current);
          }
          nextProcesses = remaining;
        } else if (operation.kind === "bus-process.update") {
          const patched = await applyProcessUpdate(current, operation);
          let updated: NleAudioBusProcess = patched;
          if (operation.busInputs !== undefined) {
            const nextInputs = { ...(current.busInputs ?? {}) };
            for (const [port, source] of Object.entries(operation.busInputs)) {
              if (source === null) delete nextInputs[port];
              else nextInputs[port] = source;
            }
            const { busInputs: _old, ...restProcess } = patched;
            updated = Object.keys(nextInputs).length === 0 ? restProcess : { ...restProcess, busInputs: nextInputs };
          }
          nextProcesses = processes.map(entry => entry.id === current.id ? updated : entry);
        } else {
          const nextInputs = { ...(current.busInputs ?? {}) };
          if (operation.source === null) delete nextInputs[operation.port];
          else nextInputs[operation.port] = operation.source;
          const { busInputs: _old, ...restProcess } = current;
          const updated: NleAudioBusProcess = Object.keys(nextInputs).length === 0
            ? restProcess
            : { ...restProcess, busInputs: nextInputs };
          nextProcesses = processes.map(entry => entry.id === current.id ? updated : entry);
        }
        const { processes: _oldProcs, ...restBus } = bus;
        const nextBus: NleAudioBus = nextProcesses.length === 0 ? restBus : { ...restBus, processes: nextProcesses };
        return commit([{ kind: "audio-bus.replace", composition: composition.id, bus: nextBus }], result);
      }
      case "transition.materialize": {
        const offering = this.#packages.transition(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Transition offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const pictureItems = composition.picture.tracks.flatMap(track => track.items);
        const items = "items" in operation
          ? pictureItems.filter(item => operation.items.includes(item.id))
              .sort((left, right) => compareExactTemporalValues(left.start, right.start)).map(item => item.id)
          : resolvePictureTransitionCut(composition, operation.track, operation.at);
        const [outgoing, incoming] = items;
        if (!outgoing || !incoming || items.length !== 2) throw new Error("NLE Studio Transition requires two Picture Items in the active Composition.");
        const assets = await resolveAssetSeeds(operation.assets);
        const transition = identity("transition");
        const commands: NleCommand[] = [...planTimelineTransitionMaterialization(context, {
          id: transition, outgoing, incoming,
          operator: offering.value.operator,
          parameters: mergeOfferingParameters(offering.value.parameters, operation.parameters),
          ...(assets === undefined ? {} : { assets }),
          duration: duration ?? offering.value.duration,
        }, duration === undefined)];
        let crossfade: string | undefined;
        if (operation.audioCrossfade !== undefined && operation.audioCrossfade !== false) {
          const linkedCut = findLinkedAudioCrossfadeCut(composition, outgoing, incoming, lockedTracks);
          if (linkedCut !== undefined) {
            const cfg = operation.audioCrossfade === true ? {} : operation.audioCrossfade;
            const cfDuration = cfg.duration
              ?? (cfg.durationFrames === undefined ? undefined : frameTime(cfg.durationFrames))
              ?? duration
              ?? offering.value.duration;
            crossfade = identity("crossfade");
            commands.push(...planTimelineCrossfadeMaterialization(context, {
              id: crossfade,
              outgoing: linkedCut.outgoing,
              incoming: linkedCut.incoming,
              duration: cfDuration,
              ...(cfg.curve === undefined ? {} : { curve: cfg.curve }),
            }, cfg.duration === undefined && cfg.durationFrames === undefined));
          }
        }
        return commit(commands, { transition, ...(crossfade === undefined ? {} : { crossfade }) });
      }
      case "transition.replace":
      case "transition.enable":
      case "transition.resize":
      case "transition.remove": {
        const transition = composition.picture.transitions.find(value => value.id === operation.transition);
        if (transition === undefined) throw new Error(`Unknown NLE Transition ${operation.transition} in ${composition.id}.`);
        const result = { transition: transition.id };
        if (operation.kind === "transition.remove") return commit([{ kind: "picture-transition.remove", id: transition.id }], result);
        if (operation.kind === "transition.enable") {
          const currentEnabled = transition.enabled !== false;
          if (currentEnabled === operation.enabled) return commit([], result);
          const { enabled: _prev, ...rest } = transition;
          return commit([{
            kind: "picture-transition.replace",
            transition: operation.enabled ? rest : { ...rest, enabled: false },
          }], result);
        }
        if (operation.kind === "transition.resize") return commit([{
          kind: "picture-transition.replace", transition: { ...transition, duration: operation.duration },
        }], result);
        const offering = this.#packages.transition(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Transition offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const assets = await resolveAssetSeeds(operation.assets);
        const { assets: _prevAssets, parameterRefs: _prevRefs, ...base } = transition;
        return commit([{
          kind: "picture-transition.replace", transition: {
            ...base, duration: duration ?? transition.duration,
            operator: offering.value.operator,
            parameters: mergeOfferingParameters(offering.value.parameters, operation.parameters),
            ...(assets === undefined ? {} : { assets }),
          },
        }], result);
      }
      case "crossfade.add": {
        const audioItems = composition.audio.tracks.flatMap(track => track.items);
        const items = "items" in operation
          ? audioItems.filter(item => operation.items.includes(item.id))
              .sort((left, right) => compareExactTemporalValues(left.start, right.start)).map(item => item.id)
          : resolveAudioCrossfadeCut(composition, operation.track, operation.at);
        const [outgoing, incoming] = items;
        if (!outgoing || !incoming || items.length !== 2) {
          throw new Error("NLE Studio Audio Crossfade requires two Audio Items in the active Composition.");
        }
        const crossfade = operation.id ?? identity("crossfade");
        const defaultCrossfadeDuration: ExactTemporalValue = { ticks: "1", timeBase: { numerator: 1, denominator: 3 } };
        const commands = planTimelineCrossfadeMaterialization(context, {
          id: crossfade,
          outgoing,
          incoming,
          duration: duration ?? defaultCrossfadeDuration,
          ...(operation.curve === undefined ? {} : { curve: operation.curve }),
        }, duration === undefined);
        return commit(commands, { crossfade });
      }
      case "crossfade.update":
      case "crossfade.remove": {
        const existing = composition.audio.crossfades.find(value => value.id === operation.crossfade);
        if (existing === undefined) throw new Error(`Unknown NLE Audio Crossfade ${operation.crossfade} in ${composition.id}.`);
        const result = { crossfade: existing.id };
        if (operation.kind === "crossfade.remove") return commit([{ kind: "audio-crossfade.remove", id: existing.id }], result);
        const nextEnabled = operation.enabled ?? (existing.enabled !== false);
        const nextCurve = operation.curve ?? existing.curve;
        const nextDuration = duration ?? existing.duration;
        const next: NleAudioCrossfade = {
          id: existing.id,
          outgoing: existing.outgoing,
          incoming: existing.incoming,
          duration: nextDuration,
          ...(nextCurve === undefined || nextCurve === "equal-power" ? {} : { curve: nextCurve }),
          ...(nextEnabled ? {} : { enabled: false }),
        };
        return commit([{ kind: "audio-crossfade.replace", crossfade: next }], result);
      }
      case "composition.materialize": {
        const source = project.compositions.find(entry => entry.id === operation.source);
        if (source === undefined) throw new Error(`Unknown NLE Composition ${operation.source}.`);
        const at = operation.at;
        const length = nleCompositionDuration(project, source);
        const signals = resolveNleCompositionSignals(project, source);
        const explicitTrackId = operation.track ?? ("target" in operation && operation.target && typeof operation.target === "object" && "track" in operation.target && typeof operation.target.track === "string" ? operation.target.track : undefined);
        const explicitMedium: "picture" | "audio" | undefined = explicitTrackId === undefined
          ? undefined
          : composition.picture.tracks.some(entry => entry.id === explicitTrackId)
            ? "picture"
            : composition.audio.tracks.some(entry => entry.id === explicitTrackId)
              ? "audio"
              : undefined;
        const medium: "picture" | "audio" = explicitMedium
          ?? (!signals.hasPicture && signals.hasAudio ? "audio" : "picture");
        const placement = placePresent(operation, medium, at, length);
        const item = identity("composition");
        const materialization = createCompositionMaterialization(placement.project, {
          id: item, track: placement.track, composition: source.id, at,
        });
        const commands: NleCommand[] = [...placement.commands, ...materialization.commands];
        if (medium === "picture" && signals.hasAudio && explicitTrackId === undefined) {
          const afterPicture = applyNleTransaction(project, { commands });
          const nextComposition = afterPicture.compositions.find(entry => entry.id === composition.id)!;
          const audioPlacement = allocateTimelinePlacement(
            { project: afterPicture, composition: nextComposition, lockedTracks },
            { medium: "audio", target: undefined, start: at, duration: length },
          );
          const audioItem = identity("composition");
          const audioMaterialization = createCompositionMaterialization(audioPlacement.project, {
            id: audioItem, track: audioPlacement.track, composition: source.id, at,
          });
          commands.push(
            ...audioPlacement.commands,
            ...audioMaterialization.commands,
            { kind: "group.add", composition: composition.id, group: { id: identity("group"), items: [item, audioItem] } },
          );
        }
        return commit(commands, { item, track: placement.track });
      }
      case "composition.compound": {
        const plan = planCompound(project, composition, operation.items, operation.name, lockedTracks, this.#lastLocale);
        return commit(plan.commands, { item: plan.item, composition: plan.composition });
      }
      case "composition.duplicate": {
        const plan = planCopyComposition(project, operation.source);
        return commit(plan.commands, { composition: plan.composition });
      }
      case "composition.make-unique": {
        const plan = planUniqueComposition(project, composition, operation.item, lockedTracks, this.#lastLocale);
        return commit(plan.commands, { item: plan.item, composition: plan.composition });
      }
      case "composition.explode": {
        const plan = planExplodeComposition(project, composition, operation.item, lockedTracks, this.#lastLocale);
        return commit(plan.commands, { item: plan.item, count: plan.count });
      }
      case "composition.select":
        return operation.target === composition.id
          ? commit([], { composition: composition.id })
          : navigate(operation.target, 0, []);
      case "composition.enter": {
        const at = operation.at;
        const entry = compositionEntry(project, composition, operation.item, at);
        const previous = this.#navigation.at(-1)?.child === composition.id ? this.#navigation : [];
        return navigate(entry.composition, entry.frame, [
          ...previous, { parent: composition.id, child: entry.composition, at },
        ]);
      }
      case "composition.return": {
        const visit = this.#navigation.at(-1);
        if (visit?.child !== composition.id) throw new Error(`NLE Studio has no parent visit for ${composition.id}.`);
        const { numerator, denominator } = exactTemporalRational(visit.at);
        const frame = Math.round(Number(numerator) / Number(denominator)
          * project.editRate.numerator / project.editRate.denominator);
        return navigate(visit.parent, frame, this.#navigation.slice(0, -1));
      }
      case "component-media.bind":
      case "component-media.unbind": {
        const located = indexNleProject(project).item(operation.item);
        if (located === undefined || located.composition.id !== composition.id
          || located.medium !== "picture" || located.item.kind !== "present" || located.item.source !== "component") {
          throw new Error(`NLE Item ${operation.item} is not a Component Present in ${composition.id}.`);
        }
        const binding = operation.kind === "component-media.bind" ? await this.#resolveMediaBinding(operation.media) : undefined;
        const planned = planNleComponentMediaEdit(
          this.#packages.authoring, { project, composition, track: located.track, item: located.item }, operation.slot, binding,
        );
        return commit(planned.commands, { item: operation.item, slot: operation.slot });
      }
    }
  }

  #deliveryObservation(observation: NleDeliveryActionObservation): NleStudioDeliveryActionObservation {
    if (observation.state !== "complete") return { kind: "delivery", ...observation };
    const stems = observation.result.stems?.map(stem => ({
      bus: stem.bus,
      name: stem.name,
      path: relative(this.#project.boundary.root, stem.resource.address).split(sep).join("/"),
      mediaType: stem.resource.mediaType,
      size: stem.resource.size ?? 0,
    }));
    return { kind: "delivery", ...observation, result: {
      resource: `api/resources/${encodeURIComponent(observation.handle)}`, mediaType: observation.result.resource.mediaType,
      execution: observation.result.execution,
      ...(stems === undefined ? {} : { stems }),
    } };
  }

  async readSourcePreview(
    request: NleStudioSourcePreviewRequest,
    signal: AbortSignal,
  ): Promise<NleStudioSourcePreviewResult> {
    this.#assertOpen();
    const combinedSignal = AbortSignal.any([this.#lifetime.signal, signal]);
    if (request.kind === "media.filmstrip" || request.kind === "media.waveform") {
      return await readProjectMediaSourcePreview(this.#project, request, combinedSignal);
    }
    if (request.kind === "audio.block") {
      const previews = this.#renderedAudio;
      if (previews === undefined) throw new Error("NLE Studio rendered Audio previews are unavailable.");
      const readSource = async () => {
        const catalog = await this.#project.assets.observe();
        this.#assertOpen();
        const { project } = this.#projectLease.service.snapshot();
        if (!project.compositions.some(value => value.id === request.target.composition)) {
          throw new Error(`NLE Studio has no Composition ${request.target.composition}.`);
        }
        if (renderedPreviewVersion(project, catalog, this.#fileGeneration, request.target, "audio") !== request.version) {
          throw new NleStudioPreviewVersionMismatchError("The Audio source changed before preview sampling.");
        }
        return project;
      };
      const project = await readSource();
      const blocks = await previews.read(request, project, async () => { await readSource(); }, combinedSignal);
      return { blocks, immutable: blocks.length > 0 };
    }
    const previews = this.#renderedPreviews;
    if (previews === undefined) throw new Error("NLE Studio rendered Picture previews are unavailable.");
    const { target } = request;
    const readSource = async () => {
      const catalog = await this.#project.assets.observe();
      this.#assertOpen();
      const { project } = this.#projectLease.service.snapshot();
      const composition = project.compositions.find(value => value.id === target.composition);
      if (composition === undefined) throw new Error(`NLE Studio has no Composition ${target.composition}.`);
      if (renderedPreviewVersion(project, catalog, this.#fileGeneration, target, "picture") !== request.version) {
        throw new NleStudioPreviewVersionMismatchError("The Picture source changed before preview sampling.");
      }
      if (target.kind === "composition") return { project, subject: { composition } };
      const item = composition.picture.tracks.flatMap(track => track.items).find(value => value.id === target.item);
      if (item?.kind !== "present" || item.source !== "component") {
        throw new Error(`NLE Composition ${composition.id} has no Picture Component ${target.item}.`);
      }
      return { project, subject: { composition, item } };
    };
    const { project, subject } = await readSource();
    const blocks = await previews.read(request, project, subject, async () => { await readSource(); }, combinedSignal);
    return { blocks, immutable: blocks.length > 0 };
  }

  async startAction(request: NleStudioActionRequest): Promise<NleStudioActionObservation> {
    this.#assertOpen();
    const snapshot = this.#projectLease.service.snapshot();
    if (snapshot.revision !== request.expectedProjectRevision) {
      throw new NleEditingSurfaceRevisionConflict(request.expectedProjectRevision, snapshot.revision);
    }
    if (this.#delivery === undefined) throw new Error("NLE Studio video delivery is unavailable.");
    const handle = await this.#delivery.start({
      document: this.#projectDocument,
      destination: request.destination,
      profile: request.profile,
      snapshot: snapshot.project,
      ...(request.composition === undefined ? {} : { composition: request.composition }),
      ...(request.range === undefined ? {} : { range: request.range }),
      ...(request.renderer === undefined ? {} : { renderer: request.renderer }),
    });
    this.#assertOpen();
    this.#deliveryHandles.add(handle);
    const unsubscribe = this.#delivery.subscribe(handle, (action) => {
      if (action.state !== "queued" && action.state !== "running") {
        this.#deliverySubscriptions.get(handle)?.();
        this.#deliverySubscriptions.delete(handle);
      }
      this.#publishAction(this.#deliveryObservation(action));
    });
    const current = this.#delivery.observe(handle);
    if (current.state === "queued" || current.state === "running") this.#deliverySubscriptions.set(handle, unsubscribe);
    else unsubscribe();
    return this.#deliveryObservation(current);
  }

  observeAction(handle: string): NleStudioActionObservation {
    this.#assertOpen();
    if (this.#deliveryHandles.has(handle)) return this.#deliveryObservation(this.#delivery!.observe(handle));
    throw new Error(`NLE Studio Action ${handle} is unavailable in this Session.`);
  }

  cancelAction(handle: string): NleStudioActionObservation {
    this.#assertOpen();
    if (this.#deliveryHandles.has(handle)) return this.#deliveryObservation(this.#delivery!.cancel(handle));
    throw new Error(`NLE Studio Action ${handle} is unavailable in this Session.`);
  }

  deliveryOutputPath(handle: string): string {
    this.#assertOpen();
    if (!this.#deliveryHandles.has(handle)) {
      throw new Error(`NLE Studio Action ${handle} is unavailable in this Session.`);
    }
    const delivery = this.#delivery!.observe(handle);
    if (delivery.state !== "complete") {
      throw new Error(`NLE Studio Action ${handle} has not completed.`);
    }
    return delivery.result.resource.address;
  }

  #withProjectFile<Result>(operation: () => Promise<Result>): Promise<Result> {
    const service = this.#projectLease.service;
    const prior = projectFileOperations.get(service) ?? Promise.resolve();
    const next = prior.then(() => { this.#assertOpen(); return operation(); });
    projectFileOperations.set(service, next.then(() => undefined, () => undefined));
    return next;
  }

  save(): Promise<NleStudioOperationReceipt> {
    return this.#withProjectFile(async () => {
      if (this.#autoSave !== undefined) await this.#autoSave.flush();
      else if (this.#projectLease.service.snapshot().dirty) {
        await nleProjectOwnerProvider.save(this.#context, this.#projectDocument, this.#projectLease.service);
      }
      return this.#observationReceipt("document.save", []);
    });
  }

  #commitComponentChange(generation: number, reloadedProject: boolean): void {
    this.#packages = createNleStudioPackageBridge(this.#project.packages);
    this.#surface.updatePackages({
      authoring: this.#packages.authoring,
      componentDefinitions: this.#packages.componentDefinitions,
      inspectorPresentations: this.#packages.inspectorPresentations,
      packageMessage: this.#project.packages.message.bind(this.#project.packages),
    });
    for (const token of this.#catalogTokens) this.#project.resources.revoke(token);
    this.#catalogTokens.clear();
    this.#catalogResources.clear();
    this.#fileGeneration += 1;
    this.programme?.invalidateAudio();
    this.#emit({
      scope: "project",
      kind: "components.changed",
      status: this.#status(),
      invalidated: reloadedProject
        ? ["project", "catalog", "timeline", "canvas", "inspector", "preview"]
        : ["catalog", "timeline", "canvas", "inspector", "preview"],
      generation,
    });
  }

  #syncExternalInputs(options: { readonly reload?: boolean; readonly force?: boolean; readonly refreshAssets?: boolean } = {}): Promise<boolean> {
    return this.#withProjectFile(async () => {
      this.#synchronizingComponents = true;
      this.#pendingComponentGeneration = undefined;
      let reloaded = false;
      try {
        if (options.reload) {
          await nleProjectOwnerProvider.reload(
            this.#context,
            this.#projectDocument,
            this.#projectLease.service,
            options.force === undefined ? undefined : { force: options.force },
          );
          if (options.refreshAssets) await this.#project.assets.refresh();
          reloaded = true;
        } else {
          await Promise.all([
            this.#project.components?.refresh(),
            options.refreshAssets ? this.#project.assets.refresh() : Promise.resolve(),
          ]);
          reloaded = await nleProjectOwnerProvider.reloadIfChangedOnDisk(
            this.#context,
            this.#projectDocument,
            this.#projectLease.service,
          );
        }
        return reloaded;
      } finally {
        this.#synchronizingComponents = false;
        const pendingGeneration = this.#pendingComponentGeneration;
        this.#pendingComponentGeneration = undefined;
        if (pendingGeneration !== undefined) {
          this.#commitComponentChange(pendingGeneration, reloaded);
        }
      }
    });
  }

  reload(options?: { readonly force?: boolean }): Promise<NleStudioOperationReceipt> {
    return this.#syncExternalInputs({
      reload: true,
      ...(options?.force === undefined ? {} : { force: options.force }),
      refreshAssets: true,
    }).then(() => ({
      operation: "document.reload",
      status: this.#status(),
      projectChanged: true,
      invalidated: ["project", "catalog", "timeline", "canvas", "inspector", "media", "preview"],
    }));
  }

  retainWhenDisconnected(): boolean {
    return this.#deliverySubscriptions.size > 0 || this.#projectLease.service.snapshot().dirty;
  }

  observeSegments(): NleStudioRenderSegmentsProjection {
    this.#assertOpen();
    const composition = this.#editing.activeComposition;
    return this.programme?.segments.projection(this.#projectDocument, composition)
      ?? { composition, totalFrames: 0, revision: 0, segments: [] };
  }

  reportPreviewPlayhead(input: {
    readonly playheadFrame?: number;
    readonly slowFrame?: number;
    readonly durationMs?: number;
  }): void {
    this.#assertOpen();
    const coordinator = this.programme?.segments;
    if (coordinator === undefined) return;
    const composition = this.#editing.activeComposition;
    if (typeof input.playheadFrame === "number" && Number.isFinite(input.playheadFrame)) {
      coordinator.setPlayheadFrame(input.playheadFrame);
    }
    if (typeof input.slowFrame === "number" && Number.isFinite(input.slowFrame)
      && typeof input.durationMs === "number" && Number.isFinite(input.durationMs)) {
      coordinator.reportSlowFrame(this.#projectDocument, composition, Math.floor(input.slowFrame), input.durationMs);
    }
  }

  async clearPreviewCache(): Promise<void> {
    this.#assertOpen();
    const coordinator = this.programme?.segments;
    if (coordinator === undefined) return;
    await coordinator.clearCache(this.#foregroundLeaseId);
  }

  async close(): Promise<void> {
    if (this.closed.aborted) return;
    try {
      await this.#autoSave?.flush();
    } catch {
      // Persistence conflict/error is already tracked by autosave state and must not leak session teardown.
    }
    this.#autoSave?.release();
    this.#lifetime.abort();
    this.#clipboard = undefined;
    this.#navigation = [];
    this.#unsubscribeSurface();
    this.#unsubscribeMedia();
    this.#unsubscribeSegments?.();
    this.programme?.segments.releaseForegroundLease(this.#foregroundLeaseId);
    for (const unsubscribe of this.#deliverySubscriptions.values()) unsubscribe();
    this.#deliverySubscriptions.clear();
    this.#deliveryHandles.clear();
    this.#listeners.clear();
    this.#surface.close();
    if (this.#ownsDelivery) this.#delivery?.close();
    try {
      await Promise.all([this.#renderedPreviews?.close(), this.#renderedAudio?.close(),
        this.programme?.close()]);
    }
    finally {
      this.#clearMediaResources();
      for (const token of this.#catalogTokens) this.#project.resources.revoke(token);
      this.#catalogTokens.clear();
      this.#catalogResources.clear();
      this.#projectLease.close();
    }
  }
}

export async function openNleStudioProductSession(
  options: OpenNleStudioProductSessionOptions,
): Promise<NleStudioProductSession> {
  return await NleStudioProductSession.open(options);
}

function productInput(value: unknown): NleStudioProductInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("NLE Studio Product input must be an object.");
  }
  const selected = value as Partial<NleStudioProductInput>;
  if (Object.keys(selected).some(key => key !== "document")) {
    throw new Error("NLE Studio Product input fields are invalid.");
  }
  if (typeof selected.document !== "string" || selected.document.length === 0) {
    throw new Error("NLE Studio Product input requires a document path.");
  }
  return { document: selected.document };
}

export type NleStudioProductProviderOptions = {
  readonly frameExecutor?: HtmlFrameExecutor;
  readonly deliveryExecutor?: HtmlVideoExecutor;
  readonly segmentStore?: HtmlRenderSegmentStore;
  readonly segmentScope?: (project: ProjectHost) => string;
  readonly picturePreviewCacheDir?: (project: ProjectHost) => string | undefined;
  readonly onPicturePreviewWrite?: () => void;
  readonly mediaTools?: LocalMediaToolchainOptions;
  readonly assertMediaUnused?: AssertMediaUnused;
  readonly initialPreviewTier?: () => NleStudioPreviewTier;
};

/** Compose the Product Provider with its optional preview, delivery and local-media dependencies. */
export function createNleStudioProductProvider(
  options: NleStudioProductProviderOptions = {},
): ApplicationProductProvider {
  return {
    product: nleStudioProduct,
    title: "NLE Studio",
    launchParameters: [
      {
        name: "document",
        title: "NLE document",
        required: true,
        initial: "project.svml",
        placeholder: "edits/main.svml",
      },
    ],
    async open(project, value) {
      const selected = productInput(value);
      const media = project.assets as Partial<NodeProjectAssetService>;
      const mediaImport: NleStudioMediaImportPort | undefined = typeof media.adopt !== "function" ? undefined : {
        async adopt(request) {
          if (classifyProductionAssetFile(request.sourceName) !== undefined && typeof media.adoptAsset === "function") {
            const result = await media.adoptAsset({
              sourcePath: request.sourcePath,
              sourceName: request.sourceName,
              ...(request.folder === undefined ? {} : { folder: request.folder }),
            });
            return { reference: result.reference };
          }
          const result = await media.adopt!({ ...request, mediaType: mediaTypeFromFile(request.sourceName) });
          return { reference: result.reference };
        },
      };
      const segmentScope = options.segmentScope?.(project);
      const picturePreviewCacheDir = options.picturePreviewCacheDir?.(project);
      const initialPreviewTier = options.initialPreviewTier?.();
      const delivery = options.deliveryExecutor === undefined ? undefined
        : projectDeliveryService(project, options.deliveryExecutor, segmentScope);
      return await openNleStudioProductSession({
        project,
        document: selected.document,
        ...(options.frameExecutor === undefined ? {} : { frameExecutor: options.frameExecutor }),
        mediaTools: options.mediaTools ?? {},
        ...(mediaImport === undefined ? {} : { mediaImport }),
        ...(options.assertMediaUnused === undefined ? {} : { assertMediaUnused: options.assertMediaUnused }),
        ...(delivery === undefined ? {} : { delivery, ownsDelivery: false }),
        ...(options.segmentStore === undefined ? {} : { segmentStore: options.segmentStore }),
        ...(segmentScope === undefined ? {} : { segmentScope }),
        ...(picturePreviewCacheDir === undefined ? {} : { picturePreviewCacheDir }),
        ...(options.onPicturePreviewWrite === undefined ? {} : { onPicturePreviewWrite: options.onPicturePreviewWrite }),
        ...(initialPreviewTier === undefined ? {} : { initialPreviewTier }),
      });
    },
  };
}

export const nleStudioProductProvider = createNleStudioProductProvider();

export {
  createNleStudioPackageBridge,
  nleStudioAdjustOfferingKind,
  nleStudioComponentOfferingKind,
  nleStudioProcessOfferingKind,
  nleStudioTransitionOfferingKind,
  type NleStudioAdjustOffering,
  type NleStudioAdjustOfferingValue,
  type NleStudioComponentOffering,
  type NleStudioComponentOfferingValue,
  type NleStudioPackageBridge,
  type NleStudioProcessOffering,
  type NleStudioProcessOfferingValue,
  type NleStudioTransitionOffering,
  type NleStudioTransitionOfferingValue,
} from "./packages.js";
