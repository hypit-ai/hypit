import type { NleDraftRequest } from "../surface/index.js";
import { isNleSessionOnlyKind, type NleShelfCatalog, type NleShelfProjection, type NleStudioDraftResponse } from "./protocol.js";
import { mediaFileLabel } from "./media-label.js";
import { collectNleRenderFidelityWarnings } from "./fidelity-diagnostics.js";
import { evaluateNleCompositionLayoutAt } from "./stage1-layout.js";
import { NleAnimationInputError, checkItemAnimations, describeItemAnimations, describeItemParameters } from "../surface/animation-authoring.js";
import { inputField, NleOperationError } from "./input-error.js";
import type { DefinedKind, DefinedOperation, DefinedResult } from "./operations.js";
import { createHash, randomUUID } from "node:crypto";
import { posix, relative, sep } from "node:path";
import type { ApplicationProductProvider } from "@hypit/application";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND, type CompositorBackendPreference } from "@hypit/picture-program";
import type {
  PictureClientDownloadPlan,
  PictureClientDownloadSession,
  PictureFrameExecutor,
  PictureRenderSegmentStore,
  PictureVideoDeliveryProfile,
  PictureVideoExecutor,
} from "@hypit/picture-program/video";
import { resolveMediaAudioStream, type PreviewWireBlock } from "@hypit/media";
import type { ProjectAssetCatalog, ProjectAssetCatalogEntry } from "@hypit/media/asset/service";
import {
  assertLocalAudioMediaReadExecutable,
  type LocalMediaToolchainOptions,
} from "@hypit/render-local/media";
import {
  collectNleOperatorCapabilities,
  nleRenderContributionKind,
  openNleDeliveryService,
  prepareNleCompilation,
  type NleDeliveryActionHandle,
  type NleDeliveryActionObservation,
  type NleDeliveryService,
  type NleDeliveryStartHook,
  type NleRenderContribution,
} from "../delivery/index.js";
import {
  createAdjustMaterialization,
  assertNlePictureCameraTransform,
  assertNlePictureClipRect,
  assertNlePictureFrame,
  assertNlePicturePlacement,
  assertNlePictureStackTransform,
  assertNlePictureTransform,
  assertNleRigTransform,
  normalizeNleCameraTransform,
  normalizeNlePictureCropInsets,
  normalizeNleRigTransform,
  normalizeNleStackTransform,
  applyNleTransaction,
  changedNleAddresses,
  enumerateNleCompositionDependencies,
  nleReadsOf,
  serializeNleProject,
  createComponentMaterialization,
  createCompositionMaterialization,
  createMediaAssetMaterialization,
  defaultNleAudioBusId,
  findNleComposition,
  findNlePictureBearingTrack,
  findNlePictureSpace,
  findNlePictureStack,
  findNlePictureTrack,
  flattenNleAllTracks,
  flattenNlePictureBearingTracks,
  flattenNlePictureSpaces,
  flattenNlePictureStacks,
  flattenNlePictureTrackEntries,
  flattenNlePictureTracks,
  evaluateNleAnimatedTrack,
  isNlePicturePresent,
  isNlePictureSpace,
  isNlePictureStack,
  indexNleComposition,
  indexNleProject,
  nleCompositionDuration,
  nleItemEnd,
  nleLinearTimeMapping,
  nleProcessControlDuration,
  nleTransitionMaximumDuration,
  nleTransitionWindow,
  projectNleTime,
  resolveNleCompositionSignals,
  resolveNleProcessTime,
  type NleAssetReference,
  type NleAudioBus,
  type NleAudioBusProcess,
  type NleAudioCrossfade,
  type NleAudioItemProcess,
  type NleAudioTrack,
  type NleAudioTrackProcess,
  type NleCommand,
  type NleComposition,
  type NleEffectMask,
  type NleItem,
  type NleKeyframeAnimatedTrack,
  type NlePictureCameraItem,
  type NlePictureCameraTransform,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureLayer,
  type NlePictureProcess,
  type NlePictureRigItem,
  type NlePictureRigTrack,
  type NlePictureSignalTrack,
  type NlePictureSpace,
  type NlePictureStack,
  type NlePictureStackTransform,
  type NlePictureTrack,
  type NlePictureTransition,
  type NleProcess,
  type NleProcessControlTime,
  type NleProject,
  type NleSourceTimeBounds,
  type NleTimelineAppearance,
  type NleTrack,
  type NleValueChannel,
  type PackageSymbol,
} from "../index.js";
import {
  assertExactTemporalValue, assertTemporalMapPieces, compareExactTemporalValues, createRationalTemporalMapEvaluator, exactTemporalFrameCount, exactTemporalRational, exactTemporalZero, extrapolateTemporalAffineMapPiece, isAffineTemporalMapPiece, rationalToNumber, sealLocalTemporalDomain,
  subtractExactTemporalValues, type ExactTemporalValue, type TemporalRange,
} from "@hypit/temporal/algebra";
import { assertNleProjectEditAllowed } from "../surface/guard.js";
import {
  collectNleLockableTrackIds,
  openNleEditingSurface,
  resolveEffectiveLockedTracks,
  type NleEditingContext,
  NleEditingSurfaceRevisionConflict,
  type NleEditingSurface,
  type NleEditingSurfaceCommand,
  type NleEditingSurfaceReceipt,
} from "../surface/index.js";
import {
  HypitError,
  parsePackPackageName,
  type ProjectHost,
  type ProjectHostContext,
  type ProjectHostResource,
  type ProjectHostResourceResolution,
} from "@hypit/project";
import { observeSystemFontFamilies } from "@hypit/project/node";
import { captureStudioClipboard, planStudioPaste, type StudioClipboard } from "./clipboard.js";
import {
  assertNleFieldNotDriven,
  mergeParameterPatch,
  planAnimateRemove,
  planAnimateSet,
  planAttributesPaste,
  planItemPatch,
  planMediaReplace,
  planTimelineRateStretch,
  planTimelineSlide,
  resolveParameterRefUpdate,
} from "./cli-edits.js";
import { compositionEntry, planCompound, planCopyComposition, planExplodeComposition, planUniqueComposition, projectCompositionTabs } from "./composition-planning.js";
import { nleSessionMessage } from "./messages.js";
import {
  openNodeNleProject,
  type NodeNleProjectLease,
} from "../node/index.js";
import {
  createNleStudioPackageBridge,
  type NleStudioPackageBridge,
} from "./packages.js";
import {
  allocateTimelinePlacement, defaultMediaPlacementDuration, nleRetimeWindow, planMediaOnNewTracks, planTimelineCrossfadeMaterialization, planTimelineDrop, planTimelineEdit,
  planFreezeInsertion, planMediaDropPlacement, planTimelineInsertion, planTimelineTrackReorder, planTimelineTransitionMaterialization,
  projectClosableGaps, resolveAudioCrossfadeCut, resolvePictureTransitionCut, timelineCutItems,
} from "./timeline-planning.js";
import { isNleStudioPreviewTier, programmeAudioSampleRate, type NleStudioPreviewTier } from "./programme-transport.js";
import { studioFramePosition, studioFrameTime, studioPointerTimeBase } from "./timeline-time.js";
import { projectSpeedCurve } from "./speed-curve.js";
import { renderedPreviewVersion, timelinePreviewSources } from "./timeline-media.js";
import { RenderedPicturePreviews } from "./rendered-picture-previews.js";
import { RenderedAudioPreviews } from "./rendered-audio-previews.js";
import { createNestedSourceEndGuard, indexCutRelations, planTrimEdge, prepareOrdinaryTrims, prepareRoll, projectControlItemTrimRange, projectCrossfadeAudioRoom, projectRollRange, projectTrimRange, trimTrackNeighborLimits } from "./trim-planning.js";
import { NleStudioProgramme, previewMediaProfile } from "./programme.js";
import type {
  NleStudioActionObservation,
  NleStudioActionRequest,
  NleDocumentObservation,
  NleStudioApplyRequest,
  NleStudioApplyResponse,
  NleStudioApplyStepSummary,
  NleStudioBatchObservationResult,
  NleStudioDeliveryActionObservation,
  NleStudioCatalogEntry,
  NleStudioClosableGap,
  NleStudioDropDestination,
  NleStudioCatalogProjection,
  NleStudioClipboardProjection,
  NleStudioCompositionActionsProjection,
  NleStudioEvent,
  NleStudioEventListener,
  NleStudioInspectRequest,
  NleStudioInvalidation,
  NleStudioItemTimingCapability,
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
  NleStudioRenderedPreviewRequest,
  NleStudioRenderSegmentsProjection,
  NleStudioSpeedEdit,
  NleStudioStatus,
  NleStudioTimelineCutsProjection,
  NleStudioTimelineEdit,
  NleStudioTimelineProjection,
  NleStudioUndoRequest,
  NleStudioUndoResponse,
} from "./protocol.js";

const sharedDeliveryServices = new WeakMap<ProjectHost, NleDeliveryService>();

/** Singleton project-scoped delivery queue so closing one browser tab never cancels an active export. */
function projectDeliveryService(
  project: ProjectHost,
  executor: PictureVideoExecutor,
  trackDelivery?: NleDeliveryStartHook,
): NleDeliveryService {
  const existing = sharedDeliveryServices.get(project);
  if (existing !== undefined) return existing;
  const service = openNleDeliveryService({
    host: project,
    executor,
    ...(trackDelivery === undefined ? {} : { onStart: trackDelivery }),
  });
  sharedDeliveryServices.set(project, service);
  return service;
}

export type OpenNleStudioProductSessionOptions = {
  readonly project: ProjectHost;
  readonly document: string;
  readonly historyKey?: string;
  readonly headless?: boolean;
  readonly frameExecutor?: PictureFrameExecutor;
  readonly mediaTools?: LocalMediaToolchainOptions;
  readonly removeAssets?: boolean;
  readonly delivery?: NleDeliveryService;
  /** True only when the session exclusively owns the delivery service lifetime (default false for shared project delivery). */
  readonly ownsDelivery?: boolean;
  readonly segmentStore?: PictureRenderSegmentStore;
  readonly audioMixdownStore?: import("@hypit/picture-program/audio").AudioMixdownStore;
  readonly prerender?: import("./prerender-coordinator.js").ProjectPrerenderPreference;
  readonly picturePreviewCacheDir?: string;
  readonly onPicturePreviewWrite?: () => void;
  readonly initialPreviewTier?: NleStudioPreviewTier;
  readonly preferredBackend?: CompositorBackendPreference;
  readonly shelf?: NleShelfCatalog;
  readonly allowedDependencyPackIds?: ReadonlySet<string>;
};

export type NleStudioProductInput = {
  readonly document: string;
  readonly historyKey?: string;
  readonly headless?: boolean;
};

export const nleStudioProduct = "hypit.nle-studio";

function availableAssetKinds(entries: ReadonlyMap<string, ProjectAssetCatalogEntry>) {
  return (path: string) => {
    const entry = entries.get(path);
    return entry?.state === "available" ? entry.kind : undefined;
  };
}

function animationInputError(cause: NleAnimationInputError, steps: NleStudioApplyRequest["operations"]) {
  const { target, property, reason } = cause;
  const process = target.kind === "process" || target.kind === "stack-process"
    || target.kind === "track-process" || target.kind === "bus-process"
    ? target.process
    : undefined;
  const subjectMeta = target.kind === "component" || target.kind === "process"
    ? { item: target.item }
    : target.kind === "stack-process"
      ? { stack: target.stack }
      : target.kind === "track-process"
        ? { track: target.track }
        : target.kind === "bus-process"
          ? { bus: target.bus }
          : { transition: target.transition };
  const error = (pointer: string) => new NleOperationError(reason ? "precondition" : "invalid-request",
    reason?.code ?? "invalid-animation", cause.message,
    { ...subjectMeta, ...(process === undefined ? {} : { process }), property, pointer,
      ...(reason ? { slot: reason.slot, assetKind: reason.kind } : {}) });
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index]!;
    if (step.kind === "animate.set" && step.property === property && step.target.kind === target.kind) {
      const sameTarget = (target.kind === "component" && step.target.kind === "component" && step.target.item === target.item)
        || (target.kind === "process" && step.target.kind === "process" && step.target.item === target.item && step.target.process === target.process)
        || (target.kind === "stack-process" && step.target.kind === "stack-process" && step.target.stack === target.stack && step.target.process === target.process)
        || (target.kind === "track-process" && step.target.kind === "track-process" && step.target.track === target.track && step.target.process === target.process)
        || (target.kind === "bus-process" && step.target.kind === "bus-process" && step.target.bus === target.bus && step.target.process === target.process)
        || (target.kind === "transition" && step.target.kind === "transition" && step.target.transition === target.transition);
      if (sameTarget) return error("/property").atStep(index, step.kind);
    }
    if (reason && (target.kind === "component" || target.kind === "process")
      && (step.kind === "process.update" && step.target.kind === "item" && step.target.item === target.item && step.process === process
        || step.kind === "item.patch" && process === undefined && step.item === target.item)
      && step.assets && Object.hasOwn(step.assets, reason.slot)) {
      return error("/assets" + inputField(reason.slot)).atStep(index, step.kind);
    }
  }
  return error("");
}

const compositionContentDigests = new WeakMap<NleProject, Map<string, string>>();

function compositionContentDigest(project: NleProject, compositionId: string): string {
  let byComp = compositionContentDigests.get(project);
  if (byComp === undefined) {
    byComp = new Map();
    compositionContentDigests.set(project, byComp);
  }
  const cached = byComp.get(compositionId);
  if (cached !== undefined) return cached;
  const compsById = new Map(project.compositions.map(comp => [comp.id, comp] as const));
  const visited: NleComposition[] = [];
  const seen = new Set<string>();
  const visit = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const comp = compsById.get(id);
    if (comp === undefined) return;
    visited.push(comp);
    for (const dep of enumerateNleCompositionDependencies(comp)) visit(dep.target);
  };
  visit(compositionId);
  const digest = createHash("sha256")
    .update(JSON.stringify({
      editRate: project.editRate,
      parameterRecords: project.parameterRecords ?? null,
      compositions: visited,
    }))
    .digest("hex");
  byComp.set(compositionId, digest);
  return digest;
}

type NestedVisit = { readonly parent: string; readonly child: string; readonly at: ExactTemporalValue };

export class NleStudioPreviewVersionMismatchError extends HypitError {
  constructor(message: string) {
    super("conflict", "preview-version-mismatch", message);
  }
}

export type NleStudioRenderedPreviewResult = {
  readonly blocks: readonly PreviewWireBlock[];
  readonly immutable: boolean;
};

function mediaName(path: string): string {
  return posix.basename(path);
}

type StudioEditingContext = NleEditingContext & {
  activeComposition: string;
  readonly lockedTracks: Set<string>;
};

export class NleStudioProductSession {
  readonly #project: ProjectHost;
  readonly #context: ProjectHostContext;
  readonly #projectDocument: string;
  readonly #projectLease: NodeNleProjectLease;
  readonly #editing: StudioEditingContext;
  readonly #surface: NleEditingSurface;
  readonly #allowedDependencyPackIds: ReadonlySet<string> | undefined;
  #packages: NleStudioPackageBridge;
  readonly #renderedPreviews: RenderedPicturePreviews | undefined;
  readonly #renderedAudio: RenderedAudioPreviews | undefined;
  readonly programme: NleStudioProgramme | undefined;
  readonly preferredBackend: CompositorBackendPreference | undefined;
  readonly #localAudio: boolean;
  readonly #removeAssets: boolean;
  readonly #shelf: NleShelfCatalog | undefined;
  readonly #delivery: NleDeliveryService | undefined;
  readonly #ownsDelivery: boolean;
  readonly #mediaResources = new Map<string, Promise<ProjectHostResource>>();
  readonly #playableVideos = new Map<string, { readonly address: string; readonly token: string; readonly origin: "proxy" | "remux" | "transcode" }>();
  readonly #pendingPlayableProxies = new Set<string>();
  readonly #mediaTokens = new Set<string>();
  readonly #listeners = new Set<NleStudioEventListener>();
  readonly #deliverySubscriptions = new Map<string, () => void>();
  readonly #deliveryHandles = new Set<NleDeliveryActionHandle>();
  readonly #deliveryStemHandles = new Map<string, { readonly handle: NleDeliveryActionHandle; readonly bus: string }>();
  readonly #deliveryOutputHandles = new Map<string, { readonly handle: NleDeliveryActionHandle; readonly index: number }>();
  readonly #clientDownloadSessions = new Map<string, {
    readonly session: PictureClientDownloadSession;
    timer: ReturnType<typeof setTimeout>;
    unsubscribeActivity?: () => void;
  }>();
  readonly #unsubscribeSurface: () => void;
  readonly #unsubscribeMedia: () => void;
  readonly #unsubscribeProxies: (() => void) | undefined;
  readonly #unsubscribeSegments: (() => void) | undefined;
  readonly #unsubscribeDeliveryCapabilities: (() => void) | undefined;
  readonly #unsubscribeShelf: (() => void) | undefined;
  #mediaGeneration = -1;
  #programmeMediaGeneration = 0;
  #previewEffective: NleStudioPreviewTier = "full";
  #fileGeneration = 0;
  #eventSeq = 0;
  #sessionChangeSeq = 0;
  #liveOverrideDraftId: string | undefined;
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
    projectLease: NodeNleProjectLease;
    editing: StudioEditingContext;
    surface: NleEditingSurface;
    allowedDependencyPackIds: ReadonlySet<string> | undefined;
    packages: NleStudioPackageBridge;
    headless: boolean;
    frameExecutor: PictureFrameExecutor | undefined;
    mediaTools: LocalMediaToolchainOptions | undefined;
    removeAssets: boolean;
    delivery: NleDeliveryService | undefined;
    ownsDelivery: boolean;
    segmentStore: PictureRenderSegmentStore | undefined;
    audioMixdownStore: import("@hypit/picture-program/audio").AudioMixdownStore | undefined;
    prerender: import("./prerender-coordinator.js").ProjectPrerenderPreference | undefined;
    picturePreviewCacheDir: string | undefined;
    onPicturePreviewWrite: (() => void) | undefined;
    initialPreviewTier: NleStudioPreviewTier | undefined;
    preferredBackend: CompositorBackendPreference | undefined;
    shelf: NleShelfCatalog | undefined;
  }) {
    this.preferredBackend = value.preferredBackend;
    if (value.initialPreviewTier !== undefined) this.#previewEffective = value.initialPreviewTier;
    this.#project = value.project;
    this.#context = value.context;
    this.#projectDocument = value.projectDocument;
    this.#projectLease = value.projectLease;
    this.#editing = value.editing;
    this.#localAudio = value.mediaTools !== undefined;
    this.#surface = value.surface;
    this.#allowedDependencyPackIds = value.allowedDependencyPackIds;
    this.#packages = value.packages;
    this.programme = value.headless || value.frameExecutor === undefined ? undefined
      : new NleStudioProgramme(value.project, value.projectDocument, value.frameExecutor, value.mediaTools, () => {
        this.#fileGeneration += 1;
        this.#emit({ scope: "product", kind: "preview.inputs-changed", status: this.#status(), invalidated: ["preview", "timeline", "inspector"] });
      }, () => {
        this.#emit({ scope: "product", kind: "preview.proxy-ready", status: this.#status(), invalidated: ["preview"] });
      }, {
        ...(value.segmentStore === undefined ? {} : { store: value.segmentStore }),
        ...(value.audioMixdownStore === undefined ? {} : { audioStore: value.audioMixdownStore }),
        ...(value.prerender === undefined ? {} : { prerender: value.prerender }),
        onRefreshDocument: () => {
          if (this.closed.aborted) return;
          void this.#projectLease.service.refresh().catch(() => undefined);
        },
      });
    this.#unsubscribeSegments = this.programme?.segments.subscribe((composition, segments) => {
      if (composition !== this.#editing.activeComposition) return;
      this.#emit({ scope: "segment-cache", composition, segments });
    });
    if (!value.headless && value.frameExecutor?.openCapture !== undefined) {
      this.#renderedPreviews = new RenderedPicturePreviews(value.project, value.projectDocument,
        value.frameExecutor.openCapture.bind(value.frameExecutor),
        this.programme?.compilationCache,
        value.picturePreviewCacheDir,
        value.onPicturePreviewWrite);
    }
    if (!value.headless && value.mediaTools !== undefined) {
      this.#renderedAudio = new RenderedAudioPreviews(value.project, value.projectDocument, value.mediaTools);
    }
    this.#removeAssets = value.removeAssets;
    this.#shelf = value.shelf;
    this.#delivery = value.delivery;
    this.#ownsDelivery = value.ownsDelivery;
    this.#unsubscribeShelf = value.headless ? undefined : this.#shelf?.subscribe(() => {
      if (this.closed.aborted) return;
      this.#emit({
        scope: "product",
        kind: "shelf.changed",
        status: this.#status(),
        invalidated: ["shelf"],
      });
    });
    this.#unsubscribeDeliveryCapabilities = this.#delivery?.subscribeCapabilities?.(() => {
      if (this.closed.aborted) return;
      this.#emit({
        scope: "product",
        kind: "delivery.capabilities",
        status: this.#status(),
        invalidated: ["delivery"],
      });
    });
    this.#unsubscribeSurface = this.#surface.subscribe((change) => {
      this.#updateEditingContext(this.#projectLease.service.snapshot().project);
      this.#emit({
        scope: "product",
        kind: `project.${change.kind}`,
        status: this.#status(change.status),
        invalidated: ["project", "timeline", "canvas", "inspector", "preview", "delivery"],
        ownSession: change.session === this.#projectLease.session,
      });
    });
    this.#unsubscribeMedia = this.#project.subscribe((event) => {
      if (event.kind === "components.changed") {
        this.#commitComponentChange(event.generation);
        return;
      }
      if (event.kind !== "media.catalog") return;
      this.#programmeMediaGeneration = event.generation;
      this.programme?.invalidateAudio();
      this.#emit({
        scope: "project",
        kind: "media.catalog",
        status: this.#status(),
        invalidated: ["media", "timeline", "canvas", "inspector", "preview"],
        generation: event.generation,
      });
    });
    this.#unsubscribeProxies = value.headless ? undefined : this.#project.assets.proxies?.subscribe(change => {
      if (this.closed.aborted) return;
      if (!this.#pendingPlayableProxies.delete(change.reference.path)) return;
      this.#emit({
        scope: "product",
        kind: "media.proxy-ready",
        status: this.#status(),
        invalidated: ["media"],
      });
    });
  }

  static async open(options: OpenNleStudioProductSessionOptions): Promise<NleStudioProductSession> {
    const projectContext = options.project;
    const projectLease = await openNodeNleProject(
      options.project,
      options.document,
      options.historyKey === undefined ? {} : { historyKey: options.historyKey },
    );
    try {
      const editing: StudioEditingContext = {
        activeComposition: projectLease.service.snapshot().project.rootComposition,
        lockedTracks: new Set(),
      };
      const packages = createNleStudioPackageBridge(
        projectContext.packages,
        options.allowedDependencyPackIds === undefined ? undefined : { allowedDependencyPackIds: options.allowedDependencyPackIds },
      );
      const surface = openNleEditingSurface(projectLease.service, {
        session: projectLease.session,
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
        allowedDependencyPackIds: options.allowedDependencyPackIds,
        packages,
        headless: options.headless === true,
        frameExecutor: options.frameExecutor,
        mediaTools: options.mediaTools,
        removeAssets: options.removeAssets === true,
        delivery: options.delivery,
        ownsDelivery: options.ownsDelivery === true,
        segmentStore: options.segmentStore,
        audioMixdownStore: options.audioMixdownStore,
        prerender: options.prerender,
        picturePreviewCacheDir: options.picturePreviewCacheDir,
        onPicturePreviewWrite: options.onPicturePreviewWrite,
        initialPreviewTier: options.initialPreviewTier,
        preferredBackend: options.preferredBackend,
        shelf: options.shelf,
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
    await Promise.all([
      this.#projectLease.service.refresh(),
      this.#project.components?.refresh(),
      this.#project.assets.refresh(),
    ]);
    const snapshot = this.#projectLease.service.snapshot();
    const compositionId = options.composition ?? this.#editing.activeComposition;
    const composition = findNleComposition(snapshot.project, compositionId);
    const rate = snapshot.project.editRate;
    const duration = nleCompositionDuration(snapshot.project, composition);
    const durationRational = exactTemporalRational(duration);
    const durationSeconds = rationalToNumber(durationRational);
    const totalFrames = exactTemporalFrameCount(duration, rate);
    const diagnostics: Array<{ readonly owner: string; readonly message: string; readonly path?: string }> = [];
    const warnings: Array<{
      readonly owner: string;
      readonly code: string;
      readonly message: string;
      readonly compositionId?: string;
      readonly itemId?: string;
    }> = [];
    for (const diag of this.#project.components?.diagnostics() ?? []) {
      diagnostics.push({ owner: "components", message: diag.message, path: diag.path });
    }
    let assetsByPath: ReadonlyMap<string, ProjectAssetCatalogEntry> | undefined;
    try {
      this.#packages.componentDefinitions.assertProject(snapshot.project);
      this.#packages.authoring.assertOperatorParameterRecords(snapshot.project);
      const catalog = await this.#project.assets.observe();
      assetsByPath = new Map(catalog.entries.map(entry => [entry.reference.path, entry]));
      const kinds = availableAssetKinds(assetsByPath);
      const emptyBaseline: NleProject = {
        format: snapshot.project.format,
        id: snapshot.project.id,
        name: snapshot.project.name,
        rootComposition: snapshot.project.rootComposition,
        editRate: snapshot.project.editRate,
        compositions: [],
      };
      checkItemAnimations(this.#packages.authoring, emptyBaseline, snapshot.project, kinds);
    } catch (error) {
      diagnostics.push({
        owner: "nle",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (assetsByPath !== undefined) {
      const renderContributions = this.#project.packages.contributions(nleRenderContributionKind).map(entry => ({
        package: entry.package,
        value: entry.value as NleRenderContribution,
      }));
      const capabilities = collectNleOperatorCapabilities(renderContributions);
      for (const warning of collectNleRenderFidelityWarnings({
        project: snapshot.project,
        composition,
        assetsByPath,
        capabilities,
        frameRate: rate,
      })) {
        warnings.push(warning);
      }
    }
    const signal = options.signal ?? AbortSignal.timeout(30_000);
    try {
      const compilation = await prepareNleCompilation({
        host: this.#project,
        document: this.#projectDocument,
        snapshot: snapshot.project,
        composition: composition.id,
        includeWarnings: false,
        signal,
      });
      if (totalFrames > 0) {
        compilation.compilePicture({
          frameRate: rate,
          frames: [0],
          canvas: { width: composition.picture.canvas.width, height: composition.picture.canvas.height, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
        });
        compilation.compileAudio();
      }
    } catch (error) {
      diagnostics.push({
        owner: "nle",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const allTracks = flattenNleAllTracks(composition);
    const itemCount = allTracks.reduce((sum, track) => sum + track.items.length, 0);
    return {
      ok: diagnostics.length === 0,
      document: this.#projectDocument,
      revision: snapshot.revision,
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
      warnings,
    };
  }

  #emit(event: NleStudioEvent): void {
    const enriched: NleStudioEvent = event.scope === "product" || event.scope === "project"
      ? { ...event, eventSeq: ++this.#eventSeq }
      : event;
    for (const listener of this.#listeners) {
      try {
        listener(structuredClone(enriched));
      } catch {
        // Observation cannot veto an accepted owner change or Action update.
      }
    }
  }

  #publishAction(observation: NleStudioActionObservation): void {
    const { handle, kind, state } = observation;
    this.#emit({ scope: "action", kind, action: { handle, state,
      ...("progress" in observation ? { progress: observation.progress } : {}),
      ...("cancelling" in observation && observation.cancelling === true ? { cancelling: true } : {}),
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
    this.#playableVideos.clear();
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

  async #playableMedia(mediaPath: string): Promise<import("./protocol.js").NleStudioPlayableMediaProjection> {
    const catalog = await this.#project.assets.observe();
    this.#assertOpen();
    if (catalog.generation !== this.#mediaGeneration) {
      this.#clearMediaResources();
      this.#mediaGeneration = catalog.generation;
    }
    const entry = catalog.entries.find(candidate => candidate.reference.path === mediaPath);
    if (entry === undefined || entry.state !== "available" || entry.family === undefined) {
      throw new Error(`NLE Studio Media ${mediaPath} is unavailable.`);
    }
    const baseResource = await this.#openMediaResource(mediaPath);
    const sourceUrl = `api/resources/${encodeURIComponent(baseResource.token)}`;
    const renditions = this.#project.assets.renditions;
    if (entry.picture?.kind !== "signal" || renditions === undefined) {
      return { resource: sourceUrl, origin: "source" };
    }
    const project = this.#projectLease.service.snapshot().project;
    const composition = findNleComposition(project, this.#editing.activeComposition);
    const { width, height } = composition.picture.canvas;
    const profile = previewMediaProfile({ width, height });
    const resolved = await renditions.resolveVideo({
      reference: { path: mediaPath },
      intent: "interactive",
      profile,
      signal: this.#lifetime.signal,
    });
    this.#assertOpen();
    if (resolved.origin === "proxy" || resolved.origin === "remux" || (resolved.origin === "transcode" && resolved.packedAlpha === undefined)) {
      this.#pendingPlayableProxies.delete(mediaPath);
      const cached = this.#playableVideos.get(mediaPath);
      let token: string;
      if (cached !== undefined && cached.address === resolved.resource.address && cached.origin === resolved.origin) {
        token = cached.token;
      } else {
        if (cached !== undefined) {
          this.#project.resources.revoke(cached.token);
          this.#mediaTokens.delete(cached.token);
        }
        const opened = this.#project.resources.openResolvedResource(resolved.resource);
        token = opened.token;
        this.#mediaTokens.add(token);
        this.#playableVideos.set(mediaPath, { address: resolved.resource.address, token, origin: resolved.origin });
      }
      return {
        resource: `api/resources/${encodeURIComponent(token)}`,
        origin: resolved.origin,
        ...(entry.audio ? { audioResource: sourceUrl } : {}),
      };
    }
    const proxyObs = this.#project.assets.proxies?.observe({ path: mediaPath }, profile);
    const pendingProxy = proxyObs?.state === "queued" || proxyObs?.state === "running";
    if (pendingProxy) this.#pendingPlayableProxies.add(mediaPath);
    return {
      resource: sourceUrl,
      origin: "source",
      ...(pendingProxy ? { pendingProxy: true } : {}),
    };
  }

  async #projectMedia(observed?: ProjectAssetCatalog): Promise<NleStudioMediaProjection> {
    const catalog = observed ?? await this.#project.assets.observe();
    this.#assertOpen();
    const { editRate } = this.#projectLease.service.snapshot().project;
    if (catalog.generation !== this.#mediaGeneration) {
      this.#clearMediaResources();
      this.#mediaGeneration = catalog.generation;
    }
    return {
      generation: catalog.generation,
      derivedViews: this.#project.assets.views !== undefined,
      removeAssets: this.#removeAssets,
      root: structuredClone(catalog.root),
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
          ...(entry.picture === undefined ? {} : {
            pictureKind: entry.picture.kind,
            displayAspectRatio: entry.picture.displayAspectRatio,
            ...(entry.picture.averageFrameRate === undefined ? {} : { averageFrameRate: structuredClone(entry.picture.averageFrameRate) }),
          }),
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
    if (this.#mediaTokens.has(token)) return this.#project.resources.resolve(token);
    if (this.#deliveryHandles.has(token)) {
      const delivery = this.#delivery!.observe(token);
      if (delivery.state === "complete") return delivery.result.resource;
    }
    const stemRef = this.#deliveryStemHandles.get(token);
    if (stemRef !== undefined) {
      const delivery = this.#delivery!.observe(stemRef.handle);
      const stem = delivery.state === "complete"
        ? delivery.result.stems?.find(entry => entry.bus === stemRef.bus)
        : undefined;
      if (stem !== undefined) return stem.resource;
    }
    const outputRef = this.#deliveryOutputHandles.get(token);
    if (outputRef !== undefined) {
      const delivery = this.#delivery!.observe(outputRef.handle);
      const output = delivery.state === "complete"
        ? delivery.result.outputs?.[outputRef.index]
        : undefined;
      if (output !== undefined) return output.resource;
    }
    throw new Error(`NLE Studio resource ${token} is unavailable in this Session.`);
  }

  #catalog(locale?: string): NleStudioCatalogProjection {
    const { numerator, denominator } = this.#projectLease.service.snapshot().project.editRate;
    const durationFrames = (duration: ExactTemporalValue) => {
      const time = exactTemporalRational(duration);
      return Number(time.numerator * BigInt(numerator)) / Number(time.denominator * BigInt(denominator));
    };
    const symbolKey = (sym: PackageSymbol) => `${sym.package}#${sym.symbol}`;
    const componentPorts = new Map<string, readonly string[]>();
    const operatorPorts = new Map<string, readonly string[]>();
    const operatorBusInputs = new Map<string, readonly string[]>();
    const transitionPorts = new Map<string, readonly string[]>();
    for (const presentation of this.#packages.inspectorPresentations) {
      for (const item of presentation.components ?? []) {
        const names = (item.pictureInputs ?? []).map(port => port.name);
        if (names.length > 0) componentPorts.set(symbolKey(item.component), names);
      }
      for (const item of presentation.operators ?? []) {
        const picNames = (item.pictureInputs ?? []).map(port => port.name);
        if (picNames.length > 0) operatorPorts.set(symbolKey(item.operator), picNames);
        const busNames = (item.busInputs ?? []).map(port => port.name);
        if (busNames.length > 0) operatorBusInputs.set(symbolKey(item.operator), busNames);
      }
      for (const item of presentation.transitions ?? []) {
        const names = (item.pictureInputs ?? []).map(port => port.name);
        if (names.length > 0) transitionPorts.set(symbolKey(item.operator), names);
      }
    }
    const entries = [
      ...this.#packages.components.map<NleStudioCatalogEntry>(entry => {
        const picturePorts = componentPorts.get(symbolKey(entry.value.component));
        return {
          kind: "component",
          package: entry.package,
          offering: entry.id,
          title: entry.title,
          timeline: entry.timeline,
          durationFrames: durationFrames(entry.value.duration),
          ...(picturePorts === undefined ? {} : { picturePorts }),
        };
      }),
      ...this.#packages.processes.map<NleStudioCatalogEntry>(entry => {
        const picturePorts = operatorPorts.get(symbolKey(entry.value.operator));
        const busInputs = operatorBusInputs.get(symbolKey(entry.value.operator));
        return {
          kind: "process",
          package: entry.package,
          offering: entry.id,
          title: entry.title,
          medium: entry.value.medium,
          scopes: entry.value.scopes,
          temporal: entry.value.temporal,
          ...(entry.value.timing === undefined ? {} : { edgeTimed: true, timing: structuredClone(entry.value.timing) }),
          ...(picturePorts === undefined ? {} : { picturePorts }),
          ...(busInputs === undefined ? {} : { busInputs }),
          ...(entry.value.duration === undefined ? {} : { durationFrames: durationFrames(entry.value.duration) }),
        };
      }),
      ...this.#packages.transitions.map<NleStudioCatalogEntry>(entry => {
        const picturePorts = transitionPorts.get(symbolKey(entry.value.operator));
        return {
          kind: "transition",
          package: entry.package,
          offering: entry.id,
          title: entry.title,
          ...(picturePorts === undefined ? {} : { picturePorts }),
        };
      }),
    ];
    const componentDiagnostics = this.#project.components?.diagnostics() ?? [];
    return {
      ...(componentDiagnostics.length === 0 ? {} : { componentDiagnostics }),
      entries: entries.map(entry => {
        const declared = this.#context.packages.offering(entry.package, entry.offering);
        const title = declared?.titleMessage === undefined ? entry.title
          : this.#context.packages.message(entry.package, locale, declared.titleMessage, entry.title);
        return { ...entry, title };
      }),
    };
  }

  #mediaTitles(catalog: ProjectAssetCatalog, composition?: NleComposition) {
    const active = composition ?? this.#projectLease.service.snapshot().project.compositions
      .find(entry => entry.id === this.#editing.activeComposition)!;
    const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
    return [
      ...flattenNlePictureTracks(active.picture.tracks),
      ...(active.picture.signals ?? []),
      ...active.audio.tracks,
    ].flatMap(track => track.items.flatMap(item => {
      if (!("asset" in item)) return [];
      const entry = entries.get(item.asset.path);
      if (entry === undefined || entry.state === "invalid") return [];
      const name = entry.displayName;
      const title = mediaFileLabel({ name, ...(entry.fileExtension === undefined ? {} : { fileExtension: entry.fileExtension }) });
      const audioStreams = entry.family !== undefined && entry.audioStreams !== undefined && entry.audioStreams.length > 1
        ? entry.audioStreams.map(stream => ({
          streamIndex: stream.streamIndex,
          ...(stream.channels === undefined ? {} : { channels: stream.channels }),
          ...(stream.language === undefined ? {} : { language: stream.language }),
          ...(stream.title === undefined ? {} : { title: stream.title }),
          ...(stream.selected === undefined ? {} : { selected: stream.selected }),
        }))
        : undefined;
      return [{ item: item.id, title, ...(audioStreams === undefined ? {} : { audioStreams }) }];
    }));
  }

  #timeline(catalog: ProjectAssetCatalog, locale?: string): NleStudioTimelineProjection {
    this.#assertOpen();
    const { project } = this.#projectLease.service.snapshot();
    const composition = project.compositions.find((value) => value.id === this.#editing.activeComposition)!;
    const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
    const allTracks: readonly (NleTrack | NlePictureSignalTrack)[] = [
      ...flattenNlePictureTracks(composition.picture.tracks),
      ...(composition.picture.signals ?? []),
      ...composition.audio.tracks,
    ];
    const itemMedia = allTracks.flatMap(track => track.items.flatMap(item =>
      "asset" in item
        ? [{ item: item.id, media: item.asset.path }]
        : []));
    const observations = this.#mediaTitles(catalog, composition);
    const observation = this.#surface.observe({ kind: "timeline", observations }, locale);
    if (observation.kind !== "timeline") throw new Error("NLE Studio received an invalid Timeline projection.");
    const effectiveLocked = resolveEffectiveLockedTracks(composition, this.#editing.lockedTracks).effective;
    const tracksById = new Map(allTracks.map(track => [track.id, track]));
    const cameraTracksById = new Map(
      flattenNlePictureSpaces(composition.picture.tracks)
        .flatMap(space => space.camera === undefined ? [] : [[space.camera.id, space.camera] as const]),
    );
    const rigTracksById = new Map((composition.picture.rigs ?? []).map(rig => [rig.id, rig] as const));
    const compositionSourceEnd = new Map<string, ExactTemporalValue>();
    const sourceForItem = (item: NleItem) => this.#trimSource(project, item, entries, compositionSourceEnd);
    const cutRelationIndex = indexCutRelations(composition);
    const nestedSourceEnd = createNestedSourceEndGuard(project, composition);
    const compositionMeta = { nestedSourceEnd, relations: cutRelationIndex };
    const visit = this.#navigation.at(-1);
    const ranges: [string, NleStudioTimelineProjection["trimRanges"][string]][] = [];
    for (const track of observation.value.tracks) {
      if (track.locked || track.items.length === 0) continue;
      if (track.kind === "camera" || track.kind === "rig") {
        const controlTrack = track.kind === "camera" ? cameraTracksById.get(track.id) : rigTracksById.get(track.id);
        if (controlTrack === undefined) continue;
        const items = new Map(controlTrack.items.map(item => [item.id, item]));
        const neighbors = trimTrackNeighborLimits(controlTrack);
        const rate = observation.value.editRate;
        for (const scene of track.items) {
          if (!scene.affordances.trimStart && !scene.affordances.trimEnd) continue;
          const item = items.get(scene.id);
          if (item === undefined) continue;
          const limit = neighbors.get(item.id);
          const start = scene.affordances.trimStart ? projectControlItemTrimRange(item, "start", rate, limit?.start) : undefined;
          const end = scene.affordances.trimEnd ? projectControlItemTrimRange(item, "end", rate, limit?.end) : undefined;
          ranges.push([item.id, { ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }) }]);
        }
        continue;
      }
      const subjectTrack = tracksById.get(track.id);
      if (subjectTrack === undefined) continue;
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
    const crossfadeAudioRoom: [string, NleStudioTimelineProjection["crossfadeAudioRoom"][string]][] = [];
    const timelineItems = indexNleComposition(composition);
    const minimumCutDuration = { ticks: "1", timeBase: { numerator: 1, denominator: studioPointerTimeBase } };
    for (const transition of composition.picture.transitions) {
      const { item: left, track } = timelineItems.item(transition.outgoing)!;
      if (effectiveLocked.has(track.id)) continue;
      const right = timelineItems.item(transition.incoming)!.item;
      const maximum = nleTransitionMaximumDuration(composition, left, right);
      if (compareExactTemporalValues(maximum, minimumCutDuration) >= 0) transitionDurationRanges.push([transition.id, { minimum: minimumCutDuration, maximum }]);
      const sources = new Map([[left.id, sourceForItem(left)], [right.id, sourceForItem(right)]]);
      const roll = projectRollRange(project, left, right, item => sources.get(item.id), { composition, relations: cutRelationIndex });
      if (roll !== undefined) rollRanges.push([transition.id, roll]);
    }
    for (const crossfade of composition.audio.crossfades) {
      const { item: left, track } = timelineItems.item(crossfade.outgoing)!;
      const right = timelineItems.item(crossfade.incoming)!.item;
      const leftSource = sourceForItem(left);
      const rightSource = sourceForItem(right);
      crossfadeAudioRoom.push([
        crossfade.id,
        projectCrossfadeAudioRoom(left, right, leftSource, rightSource, observation.value.editRate),
      ]);
      if (effectiveLocked.has(track.id)) continue;
      const maximum = nleTransitionMaximumDuration(composition, left, right);
      if (compareExactTemporalValues(maximum, minimumCutDuration) >= 0) crossfadeDurationRanges.push([crossfade.id, { minimum: minimumCutDuration, maximum }]);
      const sources = new Map([[left.id, leftSource], [right.id, rightSource]]);
      const roll = projectRollRange(project, left, right, item => sources.get(item.id), { composition, relations: cutRelationIndex });
      if (roll !== undefined) rollRanges.push([crossfade.id, roll]);
    }
    const timingCapabilities: Record<string, NleStudioItemTimingCapability> = {};
    const freezableItems: string[] = [];
    for (const track of flattenNlePictureBearingTracks(composition)) {
      const trackLocked = effectiveLocked.has(track.id);
      for (const item of track.items) {
        if (item.kind !== "present") continue;
        const timed = sourceForItem(item)?.kind === "timed";
        const sampledMedia = item.source === "media" && (() => {
          const entry = entries.get(item.asset.path);
          return entry?.state === "available" && entry.family !== undefined && entry.picture?.kind === "signal";
        })();
        if (timed || sampledMedia) {
          timingCapabilities[item.id] = {
            posterize: timed,
            reconstruction: timed && sampledMedia,
          };
        }
        if (!trackLocked && item.enabled && sampledMedia) {
          freezableItems.push(item.id);
        }
      }
    }
    const closableGaps = projectClosableGaps(
      { project, composition, lockedTracks: effectiveLocked },
      observation.value.editRate,
      nestedSourceEnd,
    );
    return {
      scene: observation.value,
      previewSources: timelinePreviewSources(project, composition, catalog,
        { media: this.#project.assets.views !== undefined, renderedPicture: this.#renderedPreviews !== undefined,
          renderedAudio: this.#renderedAudio !== undefined, fileGeneration: this.#fileGeneration,
          componentDefinitions: this.#packages.componentDefinitions }),
      transitionTitles: Object.fromEntries(composition.picture.transitions.map(transition =>
        [transition.id, this.#surface.transitionTitle(transition, locale)])),
      trimRanges: Object.fromEntries(ranges),
      rollRanges: Object.fromEntries(rollRanges),
      transitionDurationRanges: Object.fromEntries(transitionDurationRanges),
      crossfadeDurationRanges: Object.fromEntries(crossfadeDurationRanges),
      crossfadeAudioRoom: Object.fromEntries(crossfadeAudioRoom),
      canReturn: visit?.child === composition.id && project.compositions.some(entry => entry.id === visit.parent),
      compositions: projectCompositionTabs(project, composition.id),
      retimeRates: Object.fromEntries(allTracks.flatMap(track => track.items.flatMap(item => {
        const rate = nleRetimeWindow(item)?.rate;
        return rate === undefined || sourceForItem(item)?.kind !== "timed" ? [] : [[item.id, rate]];
      }))),
      speedCurves: Object.fromEntries(allTracks.flatMap(track => track.items.flatMap(item => {
        if (item.kind !== "present" || sourceForItem(item)?.kind !== "timed") return [];
        if (item.source === "media") {
          const entry = entries.get(item.asset.path);
          if (entry?.state !== "available" || entry.family === undefined || (entry.picture?.kind !== "signal" && !entry.audio)) return [];
        }
        const curve = projectSpeedCurve(item);
        return curve === undefined ? [] : [[item.id, curve]];
      }))),
      timingCapabilities,
      freezableItems,
      closableGaps,
      itemMedia,
      ...(composition.values !== undefined && composition.values.length > 0 ? (() => {
        const compIndex = indexNleComposition(composition);
        return {
          values: composition.values.map(val => ({
            id: val.id,
            ...(val.name === undefined ? {} : { name: val.name }),
            type: val.track.type ?? "number",
            ...(val.track.loop === undefined ? {} : { loop: val.track.loop }),
            keyframeCount: val.track.keyframes.length,
            track: structuredClone(val.track),
            referencedBy: compIndex.valUsers(val.id).map(user => ({ label: user.label })),
          })),
        };
      })() : {}),
    };
  }

  #trimSource(project: NleProject, item: NleItem,
    entries: ReadonlyMap<string, ProjectAssetCatalogEntry>,
    compositionSourceEnd?: Map<string, ExactTemporalValue>): NleSourceTimeBounds | undefined {
    if (item.kind !== "present") return undefined;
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

  async #resolveMediaBinding(media: string, observed?: ProjectAssetCatalog) {
    const catalog = observed ?? await this.#project.assets.observe();
    const entry = catalog.entries.find(candidate => candidate.reference.path === media);
    if (entry?.state !== "available" || entry.family === undefined) throw new Error(`Project Media ${media} is unavailable.`);
    const interpretation = await this.#project.assets.interpret(entry.reference);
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
    const plannedIndex = indexNleProject(planned);
    const affectedIds = [...new Set(plan.commands.flatMap(command =>
      command.kind === "item.retime" || command.kind === "item.slip" ? [command.id] : []))];
    if (affectedIds.length === 0) affectedIds.push(edit.item);
    for (const affectedId of affectedIds) {
      const plannedEntry = plannedIndex.item(affectedId)!;
      const item = plannedEntry.item;
      if (item.kind === "present" && item.source === "media") {
        const { interpretation } = await this.#resolveMediaBinding(item.asset.path);
        if (interpretation.domain === undefined || (edit.kind === "timeline.speed-curve"
            && interpretation.picture?.kind !== "signal" && interpretation.audio === undefined)) {
          throw new Error(`NLE Item ${item.id} requires timed Media for ${edit.kind}.`);
        }
        const target = sealLocalTemporalDomain({ id: `${item.id}:time`, duration: item.duration });
        assertTemporalMapPieces(item.sourceTime.pieces, target, interpretation.domain);
        const audioMember = plannedEntry.medium === "audio" && plannedEntry.item.source === "media"
          ? resolveMediaAudioStream(interpretation, plannedEntry.item.audioStream)
          : interpretation.audio;
        if (this.#localAudio && plannedEntry.medium === "audio" && plannedEntry.track.enabled && item.enabled && audioMember !== undefined) {
          assertLocalAudioMediaReadExecutable({
            mapping: { stages: [{ target, source: interpretation.domain, pieces: item.sourceTime.pieces }] },
            memberMap: audioMember.map,
            targetStart: item.start,
            targetRange: { start: exactTemporalZero(), end: item.duration },
            sampleRate: programmeAudioSampleRate,
            subject: `NLE Item ${item.id} Audio`,
          });
        }
      }
    }
    return { ...plan, duration: plannedIndex.item(edit.item)!.item.duration };
  }

  async #planMediaDrop(project: NleProject, composition: NleComposition, drop: NleStudioMediaDrop) {
    const { asset, interpretation, catalog } = await this.#resolveMediaBinding(drop.media);
    const at = drop.at;
    const { numerator, denominator } = project.editRate;
    const duration = defaultMediaPlacementDuration(project, interpretation);
    const target = drop.target;
    let isAudioTarget: boolean;
    if ("track" in target) {
      isAudioTarget = composition.audio.tracks.some(entry => entry.id === target.track);
    } else if (target.medium !== undefined) {
      isAudioTarget = target.medium === "audio";
    } else if (target.before === undefined) {
      isAudioTarget = composition.audio.tracks.length > 0
        && composition.picture.tracks.length === 0
        && (composition.picture.signals?.length ?? 0) === 0;
    } else {
      const gapBefore = target.before;
      isAudioTarget = composition.audio.tracks.findIndex(entry => entry.id === gapBefore)
        > (composition.picture.tracks.length > 0 || (composition.picture.signals?.length ?? 0) > 0 ? 0 : -1);
    }
    const medium: "picture" | "audio" = isAudioTarget && interpretation.audio !== undefined
      ? "audio"
      : interpretation.picture === undefined ? "audio" : "picture";
    const effectiveLocked = resolveEffectiveLockedTracks(composition, this.#editing.lockedTracks).effective;
    const placement = planMediaDropPlacement({ project, composition, lockedTracks: effectiveLocked, componentDefinitions: this.#packages.componentDefinitions },
      target, medium, at, duration, this.#lastLocale);
    const item = `media-${randomUUID()}`;
    const primary = createMediaAssetMaterialization(placement.project, {
      itemId: item, asset, interpretation, track: placement.track, at, duration,
    });
    const commands: NleCommand[] = [...placement.commands, ...primary.commands];
    const isSignalTarget = composition.picture.signals?.some(entry => entry.id === placement.track) === true;
    if (medium === "picture" && !isSignalTarget && interpretation.audio !== undefined) {
      const afterPicture = applyNleTransaction(project, { commands });
      const nextComposition = afterPicture.compositions.find(entry => entry.id === composition.id)!;
      const nextLocked = resolveEffectiveLockedTracks(nextComposition, this.#editing.lockedTracks).effective;
      const audioPlacement = allocateTimelinePlacement(
        { project: afterPicture, composition: nextComposition, lockedTracks: nextLocked, componentDefinitions: this.#packages.componentDefinitions },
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
    } else if (medium === "audio" && interpretation.picture !== undefined) {
      const afterAudio = applyNleTransaction(project, { commands });
      const nextComposition = afterAudio.compositions.find(entry => entry.id === composition.id)!;
      const nextLocked = resolveEffectiveLockedTracks(nextComposition, this.#editing.lockedTracks).effective;
      const picturePlacement = allocateTimelinePlacement(
        { project: afterAudio, composition: nextComposition, lockedTracks: nextLocked, componentDefinitions: this.#packages.componentDefinitions },
        { medium: "picture", appearance: "card", target: undefined, start: at, duration },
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
    const placedPictureTrack = placedCmd.kind === "picture-item.add"
      ? findNlePictureBearingTrack(placedComp, placement.track)
      : undefined;
    const previewComp: NleComposition = placedCmd.kind === "picture-item.add"
      ? {
          ...composition,
          picture: {
            ...composition.picture,
            tracks: placedPictureTrack === undefined
              ? []
              : [{
                  kind: "picture" as const,
                  id: placedPictureTrack.track.id,
                  ...(placedPictureTrack.track.name === undefined ? {} : { name: placedPictureTrack.track.name }),
                  enabled: placedPictureTrack.track.enabled,
                  items: [placedCmd.item],
                }],
            signals: [],
          },
          audio: { ...composition.audio, tracks: [] },
        }
      : {
          ...composition,
          picture: { ...composition.picture, tracks: [], signals: [] },
          audio: {
            ...composition.audio,
            tracks: [{ ...placedComp.audio.tracks.find(entry => entry.id === placement.track)!, items: [placedCmd.item] }],
          },
        };
    const preview = timelinePreviewSources(placement.project, previewComp,
      catalog,
      { media: this.#project.assets.views !== undefined, renderedPicture: false, renderedAudio: false, fileGeneration: this.#fileGeneration })[item];
    const { numerator: ticks, denominator: unit } = exactTemporalRational(duration);
    const projection: NleStudioMediaDropPreview = {
      target: drop.target, medium, startFrame: studioFramePosition(drop.at, project.editRate), durationFrames: Number(ticks * BigInt(numerator)) / Number(unit * BigInt(denominator)),
      ...(preview === undefined ? {} : { preview }), shifted: placement.shifted,
    };
    return { commands, result: { item, track: placement.track }, projection };
  }

  async #planMediaFreeze(
    project: NleProject, composition: NleComposition,
    location: Pick<Extract<NleStudioOperation, { kind: "media.freeze" }>, "id" | "item" | "at" | "durationFrames" | "duration">,
  ) {
    const source = indexNleComposition(composition).item(location.item);
    if (source === undefined || (source.medium !== "picture" && source.medium !== "signal")
        || source.item.kind !== "present" || !source.item.enabled || source.item.source !== "media") {
      throw new Error("NLE Studio Freeze requires an enabled Media Picture on a picture or signal Track.");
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
    const duration = location.duration ?? studioFrameTime(frames, project.editRate);
    const id = location.id ?? `freeze-${randomUUID()}`;
    const effectiveLocked = resolveEffectiveLockedTracks(composition, this.#editing.lockedTracks).effective;
    const commands = planFreezeInsertion({ project, composition, lockedTracks: effectiveLocked }, source, {
      id, kind: "present", source: "media", asset: item.asset, start: at, duration, enabled: true,
      ...(item.reconstruction === undefined ? {} : { reconstruction: structuredClone(item.reconstruction) }),
      picture: {
        frame: structuredClone(item.picture.frame),
        ...(item.picture.transform === undefined ? {} : { transform: structuredClone(item.picture.transform) }),
        ...(item.picture.opacity === undefined ? {} : { opacity: item.picture.opacity }),
        ...(item.picture.blendMode === undefined ? {} : { blendMode: item.picture.blendMode }),
        ...(item.picture.motionBlur === undefined ? {} : { motionBlur: structuredClone(item.picture.motionBlur) }),
      },
      sourceTime: nleLinearTimeMapping(duration, projectNleTime(sample.position), { numerator: 0, denominator: 1 }),
    });
    return { commands, result: { item: id, track: source.track.id } };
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
    if (this.#editing.lockedTracks.size === 0) return;
    const lockable = new Set(project.compositions.flatMap(collectNleLockableTrackIds));
    for (const locked of this.#editing.lockedTracks) if (!lockable.has(locked)) this.#editing.lockedTracks.delete(locked);
  }

  #sessionChange(operation: string, invalidated: readonly NleStudioInvalidation[],
    result?: NleStudioOperationReceipt["result"],
  ): NleStudioOperationReceipt {
    const sessionChangeId = ++this.#sessionChangeSeq;
    const receipt = {
      ...this.#observationReceipt(operation, invalidated, result),
      sessionChangeId,
    };
    this.#emit({ scope: "product", kind: operation, status: receipt.status, invalidated, sessionChangeId });
    return receipt;
  }

  #canvas(catalog: ProjectAssetCatalog, locale?: string) {
    const observation = this.#surface.observe({ kind: "canvas", observations: this.#mediaTitles(catalog) }, locale);
    if (observation.kind !== "canvas") throw new Error("NLE Studio received an invalid Canvas projection.");
    return observation.value;
  }

  #status(surface = this.#surface.status()): NleStudioStatus {
    const draft = this.#surface.draftStatus();
    return { ...surface, ...(draft === undefined ? {} : { draft }) };
  }

  async #openProjection(locale?: string): Promise<NleStudioOpenProjection> {
    await this.#projectLease.service.refresh();
    const catalog = await this.#project.assets.observe();
    const [media, delivery] = await Promise.all([this.#projectMedia(catalog), this.#deliveryProjection()]);
    return {
      project: this.#projectProjection(),
      status: this.#status(),
      timeline: this.#timeline(catalog, locale),
      canvas: this.#canvas(catalog, locale),
      media,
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
    const compositions = project.compositions.map(composition => {
      const signals = resolveNleCompositionSignals(project, composition);
      const durationSeconds = rationalToNumber(exactTemporalRational(signals.programmeEnd));
      const masterBus = composition.audio.buses.find(bus => bus.id === defaultNleAudioBusId);
      const audioBuses = [
        { id: defaultNleAudioBusId, name: masterBus?.name ?? "Master" },
        ...composition.audio.buses
          .filter(bus => bus.id !== defaultNleAudioBusId)
          .map(bus => ({ id: bus.id, name: bus.name })),
      ];
      return {
        id: composition.id,
        name: composition.name,
        width: composition.picture.canvas.width,
        height: composition.picture.canvas.height,
        durationSeconds,
        hasProgramme: signals.programmeEnd.ticks !== "0",
        hasAudio: signals.hasAudio,
        audioBuses,
      };
    });
    const root = compositions.find(composition => composition.id === project.rootComposition)!;
    return {
      ...capabilities,
      state: "available",
      width: root.width,
      height: root.height,
      hasProgramme: root.hasProgramme,
      compositions,
    };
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
    const rawDraft = this.#surface.draftSnapshot();
    if (rawDraft !== undefined && rawDraft.id === this.#liveOverrideDraftId) {
      const liveOverride = this.programme.liveOverrideProjection();
      if (liveOverride !== undefined && liveOverride.composition === this.#editing.activeComposition) {
        return { state: "available", programme: liveOverride };
      }
    }
    const draft = rawDraft !== undefined && rawDraft.id === this.#liveOverrideDraftId ? undefined : rawDraft;
    const project = draft?.project ?? accepted.project;
    const revision = accepted.revision;
    const { activeComposition } = this.#editing;
    const { editRate } = project;
    const composition = project.compositions.find(entry => entry.id === activeComposition);
    const contentDigest = compositionContentDigest(accepted.project, activeComposition);
    const key = JSON.stringify([contentDigest, draft?.id, draft?.sequence, activeComposition, editRate.numerator, editRate.denominator, this.#programmeMediaGeneration, this.#fileGeneration]);
    const programme = composition === undefined || nleCompositionDuration(project, composition).ticks === "0" ? undefined
      : this.programme.select(key, composition.id, project, editRate, revision,
        draft === undefined ? undefined : { id: draft.id, baseRevision: draft.baseRevision, sequence: draft.sequence },
        this.#previewEffective);
    if (programme === undefined) this.programme.clear();
    return { state: "available", ...(programme === undefined ? {} : { programme }) };
  }

  observeFonts(sources: readonly string[]) {
    this.#assertOpen();
    return observeSystemFontFamilies(sources);
  }

  async observeShelf(options?: { readonly refresh?: boolean }): Promise<NleShelfProjection> {
    this.#assertOpen();
    if (this.#shelf === undefined) {
      throw new HypitError("unavailable", "shelf-unavailable", "NLE Shelf catalog is unavailable in this session.");
    }
    return await this.#shelf.observe(options);
  }

  async observe(request: NleStudioObservationRequest, locale?: string): Promise<NleStudioObservation> {
    this.#assertOpen();
    if (locale !== undefined) this.#lastLocale = locale;
    if (request.kind === "batch") {
      let catalogPromise: Promise<ProjectAssetCatalog> | undefined;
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
    getCatalog: () => Promise<ProjectAssetCatalog>,
  ): Promise<NleStudioSingleObservation> {
    const effectiveLocale = locale ?? this.#lastLocale;
    switch (request.kind) {
      case "open": return { kind: "open", value: await this.#openProjection(locale) };
      case "project": return { kind: "project", value: this.#projectProjection() };
      case "status": return { kind: "status", value: this.#status() };
      case "timeline": return { kind: "timeline", value: this.#timeline(await getCatalog(), locale) };
      case "timeline-drop": {
        const project = this.#projectLease.service.snapshot();
        if (project.revision !== request.drop.expectedRevision) {
          throw new NleEditingSurfaceRevisionConflict(request.drop.expectedRevision, project.revision);
        }
        const composition = project.project.compositions.find(value => value.id === request.drop.composition);
        if (composition === undefined || this.#editing.activeComposition !== composition.id) {
          throw new Error(`NLE Studio drop targets inactive Composition ${request.drop.composition}.`);
        }
        const effectiveLocked = resolveEffectiveLockedTracks(composition, this.#editing.lockedTracks).effective;
        const plan = planTimelineDrop({ project: project.project, composition, lockedTracks: effectiveLocked, componentDefinitions: this.#packages.componentDefinitions }, request.drop);
        if (plan.commands.length > 0) applyNleTransaction(project.project, { commands: plan.commands });
        return { kind: "timeline-drop", value: plan.destination };
      }
      case "media-drop": {
        const { drop } = request;
        const { project, revision } = this.#projectLease.service.snapshot();
        if (revision !== drop.expectedRevision) throw new NleEditingSurfaceRevisionConflict(drop.expectedRevision, revision);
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
        if (revision !== cut.expectedRevision) {
          throw new NleEditingSurfaceRevisionConflict(cut.expectedRevision, revision);
        }
        const composition = project.compositions.find(value => value.id === cut.composition);
        if (composition === undefined || this.#editing.activeComposition !== composition.id) {
          throw new Error(`NLE Studio Timeline cuts target inactive Composition ${cut.composition}.`);
        }
        const lockedTracks = resolveEffectiveLockedTracks(composition, this.#editing.lockedTracks).effective;
        const items = timelineCutItems(composition, cut.items, cut.at);
        const canApply = (edit: NleStudioTimelineEdit, requireCutItems = true) => {
          if (requireCutItems && items.length === 0) return false;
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
        const rippleTracks = (() => {
          const trackIds = new Set<string>();
          const wanted = new Set(cut.items);
          for (const track of flattenNleAllTracks(composition)) {
            if (track.items.some(item => wanted.has(item.id))) trackIds.add(track.id);
          }
          return [...trackIds];
        })();
        const rippleRemove = cut.items.length > 0 && rippleTracks.length > 0
          && canApply({ ...cut, kind: "timeline.ripple-remove", items: cut.items, tracks: rippleTracks }, false);
        const value: NleStudioTimelineCutsProjection = {
          items,
          split: canApply({ ...target, kind: "timeline.split" }),
          trimStart: canApply({ ...target, kind: "timeline.trim", edge: "start" }),
          trimEnd: canApply({ ...target, kind: "timeline.trim", edge: "end" }),
          rippleRemove,
        };
        const selected = cut.items.length === 1 ? indexNleComposition(composition).item(cut.items[0]!) : undefined;
        if (selected === undefined || (selected.medium !== "picture" && selected.medium !== "signal")
            || selected.item.kind !== "present" || selected.item.source !== "media") {
          return { kind: request.kind, value };
        }
        const selectedMediaItem = selected.item;
        const catalog = await getCatalog();
        const mediaEntry = catalog.entries.find(entry => entry.reference.path === selectedMediaItem.asset.path);
        if (mediaEntry?.state !== "available" || mediaEntry.family === undefined || mediaEntry.picture?.kind !== "signal") {
          return { kind: request.kind, value };
        }
        let freeze: NonNullable<NleStudioTimelineCutsProjection["freeze"]>;
        try {
          await this.#planMediaFreeze(project, composition, { item: selectedMediaItem.id, at: cut.at });
          freeze = { item: selectedMediaItem.id, available: true };
        } catch (error) {
          freeze = { item: selectedMediaItem.id, available: false, diagnostic: error instanceof Error ? error.message : String(error) };
        }
        return { kind: request.kind, value: { ...value, freeze } };
      }
      case "composition-actions": {
        const { selection } = request;
        const { project, revision } = this.#projectLease.service.snapshot();
        if (revision !== selection.expectedRevision) {
          throw new NleEditingSurfaceRevisionConflict(selection.expectedRevision, revision);
        }
        const composition = project.compositions.find(value => value.id === selection.composition);
        if (composition === undefined || this.#editing.activeComposition !== composition.id) {
          throw new Error(`NLE Studio Composition actions target inactive Composition ${selection.composition}.`);
        }
        const locks = resolveEffectiveLockedTracks(composition, this.#editing.lockedTracks).effective;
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
      case "clipboard": return { kind: "clipboard", value: this.#clipboardProjection() };
      case "media": return { kind: "media", value: await this.#projectMedia(await getCatalog()) };
      case "media.playable": return { kind: "media.playable", value: await this.#playableMedia(request.media) };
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

  async draft(request: NleDraftRequest): Promise<NleStudioDraftResponse> {
    this.#assertOpen();
    let draft: NleStudioDraftResponse["draft"];
    let receipt: NleStudioOperationReceipt | undefined;
    let liveOverrides: NleStudioDraftResponse["liveOverrides"];
    let notify = false;
    try {
      switch (request.kind) {
        case "begin":
          draft = this.#surface.beginDraft(request.id, request.expectedRevision);
          break;
        case "replace": {
          draft = this.#surface.replaceDraft(request.id, request.sequence, request.edits);
          const candidate = this.#surface.draftSnapshot();
          const fast = candidate === undefined
            ? undefined
            : this.programme?.tryLiveOverrides(candidate.project, this.#editing.activeComposition, request.edits);
          if (fast !== undefined) {
            this.#liveOverrideDraftId = request.id;
            liveOverrides = fast;
          } else {
            this.#liveOverrideDraftId = undefined;
            notify = true;
          }
          break;
        }
        case "commit":
          this.#liveOverrideDraftId = undefined;
          receipt = this.#receipt("draft.commit",
            await this.#surface.commitDraft(request.id, request.sequence, request.edits, request.operationId));
          break;
        case "cancel": {
          const wasLiveOverride = this.#liveOverrideDraftId === request.id;
          this.#liveOverrideDraftId = undefined;
          this.#surface.cancelDraft(request.id);
          const liveOverride = this.programme?.liveOverrideProjection();
          if (wasLiveOverride && liveOverride !== undefined && liveOverride.draft === undefined
            && liveOverride.composition === this.#editing.activeComposition) {
            liveOverrides = { generation: liveOverride.generation, overrides: [] };
          } else {
            notify = true;
          }
          break;
        }
      }
      return {
        ...(draft === undefined ? {} : { draft }),
        ...(receipt === undefined ? {} : { receipt }),
        ...(liveOverrides === undefined ? {} : { liveOverrides }),
        preview: this.#previewProjection(),
      };
    } catch (error) {
      if (request.kind === "replace") {
        this.#liveOverrideDraftId = undefined;
        notify = true;
      }
      throw error;
    } finally {
      if (notify) {
        this.#emit({ scope: "product", kind: "draft.changed", status: this.#status(), invalidated: ["preview"], draftId: request.id });
      }
    }
  }

  async command(command: NleEditingSurfaceCommand): Promise<NleStudioOperationReceipt> {
    this.#assertOpen();
    return this.#receipt(command.kind, await this.#surface.command(command));
  }

  async operate(operation: NleStudioOperation): Promise<NleStudioOperationReceipt> {
    this.#assertOpen();
    await this.#projectLease.service.refresh();
    const projectSnapshot = this.#projectLease.service.snapshot();
    if (projectSnapshot.revision !== operation.expectedRevision) {
      const since = this.#projectLease.service.changedSince(operation.expectedRevision, this.#projectLease.session);
      if (since === undefined) {
        throw new NleEditingSurfaceRevisionConflict(operation.expectedRevision, projectSnapshot.revision);
      }
    }
    const { project } = projectSnapshot;
    const composition = project.compositions.find(entry => entry.id === operation.composition);
    if (composition === undefined || this.#editing.activeComposition !== composition.id) {
      throw new Error(`NLE Studio Operation targets inactive Composition ${operation.composition}.`);
    }
    const commit = async (kind: string, commands: readonly NleCommand[], result: NleStudioOperationReceipt["result"]) => {
      this.#assertOpen();
      if (this.#editing.activeComposition !== composition.id) throw new Error(`NLE Studio Operation targets inactive Composition ${composition.id}.`);
      if (commands.length === 0) return this.#observationReceipt(kind, [], result);
      return this.#receipt(kind, await this.#surface.command({
        kind: "project.transact",
        expectedRevision: operation.expectedRevision,
        commands,
      }), result);
    };
    return await this.#executeOperation(project, composition, operation, commit);
  }

  async applyBatch(request: NleStudioApplyRequest): Promise<NleStudioApplyResponse> {
    this.#assertOpen();
    await this.#projectLease.service.refresh();
    const snapshot = this.#projectLease.service.snapshot();
    const baseRevision = request.expectedRevision ?? snapshot.revision;
    if (request.expectedRevision !== undefined && snapshot.revision !== request.expectedRevision) {
      const since = this.#projectLease.service.changedSince(request.expectedRevision, this.#projectLease.session);
      if (since === undefined) {
        throw new NleEditingSurfaceRevisionConflict(request.expectedRevision, snapshot.revision);
      }
    }
    const packages = this.#packages;
    let workingProject = snapshot.project;
    let activeCompositionId = request.composition ?? this.#editing.activeComposition;
    if (!workingProject.compositions.some(entry => entry.id === activeCompositionId)) {
      throw new Error(`Unknown NLE Composition ${activeCompositionId}.`);
    }
    const allCommands: NleCommand[] = [];
    const steps: NleStudioApplyStepSummary[] = [];

    for (let index = 0; index < request.operations.length; index += 1) {
      const rawStep = request.operations[index]!;
      try {
        if (isNleSessionOnlyKind(rawStep.kind)) {
          throw new NleOperationError("invalid-request", "session-only", "This operation requires an interactive session.", { pointer: "/kind" });
        }
        if (rawStep.kind === "project.transact") {
          const commands = rawStep.commands;
          if (commands.length > 0) {
            workingProject = assertNleProjectEditAllowed(this.#editing, workingProject, { commands });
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
          steps.push({ index, kind: rawStep.kind, commands: 0, result: { composition: rawStep.target } satisfies DefinedResult<"composition.select"> });
          continue;
        }
        const fullOp = {
          ...rawStep,
          composition: stepCompId,
          expectedRevision: snapshot.revision,
        } as NleStudioOperation;
        let stepCommands: readonly NleCommand[] = [];
        let stepResult: NleStudioOperationReceipt["result"] | undefined;
        await this.#executeOperation(
          workingProject,
          stepComp,
          fullOp,
          (kind, commands, result) => {
            stepCommands = commands;
            stepResult = result;
            return this.#observationReceipt(kind, [], result);
          },
        );
        if (stepCommands.length > 0) {
          workingProject = assertNleProjectEditAllowed(this.#editing, workingProject, { commands: stepCommands });
          allCommands.push(...stepCommands);
          if (!workingProject.compositions.some(entry => entry.id === activeCompositionId)) {
            activeCompositionId = workingProject.rootComposition;
          }
        }
        steps.push({
          index,
          kind: fullOp.kind,
          commands: stepCommands.length,
          ...(stepResult === undefined ? {} : { result: stepResult }),
        });
      } catch (cause) {
        if (cause instanceof NleOperationError) throw cause.atStep(index, rawStep.kind);
        if (!(cause instanceof Error) || cause.constructor !== Error) throw cause;
        throw new NleOperationError("invalid-request", "invalid-step", cause.message).atStep(index, rawStep.kind);
      }
    }

    packages.componentDefinitions.assertProject(workingProject);
    packages.authoring.assertOperatorParameterRecords(workingProject);
    const catalog = await this.#project.assets.observe();
    if (packages !== this.#packages) throw new NleOperationError("conflict", "components-changed", "Project components changed during planning.");
    let itemAnimationTracks: ReturnType<typeof checkItemAnimations>;
    try {
      const kinds = availableAssetKinds(new Map(catalog.entries.map(entry => [entry.reference.path, entry])));
      itemAnimationTracks = checkItemAnimations(packages.authoring, snapshot.project, workingProject, kinds);
    } catch (cause) {
      if (cause instanceof NleAnimationInputError) throw animationInputError(cause, request.operations);
      throw cause;
    }
    const checks = { itemAnimationTracks, delivery: "not-checked" } as const;
    const finalComp = workingProject.compositions.find(entry => entry.id === activeCompositionId)
      ?? workingProject.compositions.find(entry => entry.id === workingProject.rootComposition)!;
    const duration = nleCompositionDuration(workingProject, finalComp);
    const durationSeconds = rationalToNumber(exactTemporalRational(duration));
    const totalFrames = exactTemporalFrameCount(duration, workingProject.editRate);
    const finalAllTracks = flattenNleAllTracks(finalComp);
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
      const writes = changedNleAddresses(snapshot.project, workingProject);
      if (writes.size > 0 && request.expectedRevision !== undefined) {
        const reads = nleReadsOf(workingProject, writes);
        await this.#projectLease.service.requireUnchanged(
          baseRevision,
          new Set([...writes, ...reads]),
          "Another caller changed this part of the NLE timeline. Read the current revision and retry.",
          this.#projectLease.session,
        );
      }
      const current = this.#projectLease.service.snapshot();
      return {
        dryRun: true,
        document: this.#projectDocument,
        composition: finalComp.id,
        baseRevision,
        revision: current.revision,
        commandCount: allCommands.length,
        checks,
        steps,
        summary,
      };
    }

    if (allCommands.length > 0) {
      await this.#projectLease.service.transact({
        expectedRevision: baseRevision,
        commands: allCommands,
      }, this.#projectLease.session);
    }
    const after = this.#projectLease.service.snapshot();
    return {
      dryRun: false,
      document: this.#projectDocument,
      composition: finalComp.id,
      baseRevision,
      revision: after.revision,
      commandCount: allCommands.length,
      checks,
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
    await this.#projectLease.service.refresh();
    const before = this.#projectLease.service.snapshot();
    if (request.expectedRevision !== undefined && request.expectedRevision !== before.revision) {
      const since = this.#projectLease.service.changedSince(request.expectedRevision, this.#projectLease.session);
      if (since === undefined) {
        throw new NleEditingSurfaceRevisionConflict(request.expectedRevision, before.revision);
      }
    }
    const baseRevision = before.revision;
    let applied = 0;
    for (let i = 0; i < requested; i += 1) {
      const history = this.#projectLease.service.history(this.#projectLease.session);
      if (action === "undo" ? history.undo === 0 : history.redo === 0) break;
      await this.#surface.command({
        kind: action === "undo" ? "project.undo" : "project.redo",
        ...(i === 0 && request.expectedRevision !== undefined ? { expectedRevision: request.expectedRevision } : {}),
      });
      applied += 1;
    }
    const after = this.#projectLease.service.snapshot();
    const history = this.#projectLease.service.history(this.#projectLease.session);
    return {
      action,
      document: this.#projectDocument,
      stepsApplied: applied,
      baseRevision,
      revision: after.revision,
      undo: history.undo,
      redo: history.redo,
    };
  }

  async inspectDetailed(request: NleStudioInspectRequest, locale?: string): Promise<Readonly<Record<string, unknown>>> {
    this.#assertOpen();
    await this.#projectLease.service.refresh();
    const snapshot = this.#projectLease.service.snapshot();
    const { project, revision } = snapshot;
    const composition = findNleComposition(project, request.composition ?? this.#editing.activeComposition);
    const editRate = project.editRate;
    if (request.mode === "document") {
      const duration = exactTemporalRational(nleCompositionDuration(project, composition));
      const frames = duration.numerator * BigInt(editRate.numerator);
      const base = duration.denominator * BigInt(editRate.denominator);
      return {
        revision, composition: composition.id, editRate,
        canvas: composition.picture.canvas, totalFrames: Number((frames + base - 1n) / base),
      } satisfies NleDocumentObservation;
    }
    const toSeconds = (value: ExactTemporalValue): number => {
      return Number(rationalToNumber(exactTemporalRational(value)).toFixed(4));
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
      ...(item.kind === "adjust"
        ? {
            pictureProcesses: item.processes.map(p => ({ id: p.id, operator: p.operator, enabled: p.enabled })),
            ...(item.opacity === undefined ? {} : { opacity: item.opacity }),
            ...(item.blendMode === undefined ? {} : { blendMode: item.blendMode }),
          }
        : {}),
      ...(item.kind === "present" && "picture" in item && item.picture.processes !== undefined
        ? { pictureProcesses: item.picture.processes.map(p => ({ id: p.id, operator: p.operator, enabled: p.enabled })) } : {}),
      ...(item.kind === "present" && !("picture" in item) && item.processes !== undefined
        ? { audioProcesses: item.processes.map(p => ({ id: p.id, operator: p.operator, enabled: p.enabled })) } : {}),
      ...(groupByItem.has(item.id) ? { group: groupByItem.get(item.id) } : {}),
    });

    const summarizeControlItem = (item: NlePictureCameraItem | NlePictureRigItem) => ({
      id: item.id,
      kind: item.kind,
      ...(item.name === undefined ? {} : { name: item.name }),
      enabled: item.enabled,
      start: item.start,
      duration: item.duration,
      startSeconds: toSeconds(item.start),
      durationSeconds: toSeconds(item.duration),
      startFrame: toFrame(item.start),
      durationFrames: toFrame(item.duration),
      ...(groupByItem.has(item.id) ? { group: groupByItem.get(item.id) } : {}),
    });

    const previousComp = this.#editing.activeComposition;
    const switched = previousComp !== composition.id;
    if (switched) this.#editing.activeComposition = composition.id;
    try {
      const compDuration = nleCompositionDuration(project, composition);
      const base = {
        document: this.#projectDocument,
        project: { id: project.id, name: project.name, rootComposition: project.rootComposition },
        revision,
        composition: {
          id: composition.id,
          name: composition.name,
          canvas: composition.picture.canvas,
          colorSpace: composition.picture.colorSpace ?? "srgb",
          displayTransform: composition.picture.displayTransform ?? "standard",
          editRate,
          duration: compDuration,
          durationSeconds: toSeconds(compDuration),
          totalFrames: toFrame(compDuration),
        },
      };

      if (request.mode === "svml") {
        return {
          ...base,
          mode: "svml",
          svml: serializeNleProject(project),
        };
      }

      if (request.mode === "overview") {
        const pictureEntries = flattenNlePictureTrackEntries(composition.picture.tracks);
        return {
          ...base,
          mode: "overview",
          compositions: project.compositions.map(comp => {
            const dur = nleCompositionDuration(project, comp);
            const allTracks = flattenNleAllTracks(comp);
            return {
              id: comp.id,
              name: comp.name,
              canvas: comp.picture.canvas,
              colorSpace: comp.picture.colorSpace ?? "srgb",
              displayTransform: comp.picture.displayTransform ?? "standard",
              tracks: allTracks.length,
              items: allTracks.reduce((sum, track) => sum + track.items.length, 0),
              durationSeconds: toSeconds(dur),
              totalFrames: toFrame(dur),
            };
          }),
          tracks: [
            ...pictureEntries.map(entry => ({
              id: entry.track.id,
              kind: "picture" as const,
              ...(entry.track.name === undefined ? {} : { name: entry.track.name }),
              enabled: entry.track.enabled,
              ...(entry.ancestorEnabled ? {} : { disabledByAncestor: true }),
              ...(entry.inSpace ? { inSpace: true } : {}),
              ...(entry.spaceId === undefined ? {} : { space: entry.spaceId }),
              ...(entry.parentStackIds.length === 0 ? {} : { parentStacks: entry.parentStackIds }),
              items: entry.track.items.map(summarizeItem),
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
          stacks: flattenNlePictureStacks(composition.picture.tracks).map(stack => ({
            id: stack.id,
            ...(stack.name === undefined ? {} : { name: stack.name }),
            enabled: stack.enabled,
            isolate: stack.isolate,
            ...(stack.transform === undefined ? {} : { transform: stack.transform }),
            ...(stack.isolate && stack.opacity !== undefined ? { opacity: stack.opacity } : {}),
            ...(stack.isolate && stack.blendMode !== undefined ? { blendMode: stack.blendMode } : {}),
            ...(stack.isolate && stack.processes !== undefined
              ? { processes: stack.processes.map(p => ({ id: p.id, operator: p.operator, enabled: p.enabled })) } : {}),
            trackIds: flattenNlePictureTracks(stack.tracks).map(t => t.id),
          })),
          spaces: flattenNlePictureSpaces(composition.picture.tracks).map(space => ({
            id: space.id,
            ...(space.name === undefined ? {} : { name: space.name }),
            enabled: space.enabled,
            ...(space.opacity === undefined ? {} : { opacity: space.opacity }),
            ...(space.blendMode === undefined ? {} : { blendMode: space.blendMode }),
            ...(space.camera === undefined ? {} : {
              camera: {
                id: space.camera.id,
                ...(space.camera.name === undefined ? {} : { name: space.camera.name }),
                enabled: space.camera.enabled,
                items: space.camera.items.map(summarizeControlItem),
              },
            }),
            trackIds: flattenNlePictureTracks(space.tracks).map(t => t.id),
          })),
          signals: (composition.picture.signals ?? []).map(signal => ({
            id: signal.id,
            kind: "signal" as const,
            ...(signal.name === undefined ? {} : { name: signal.name }),
            enabled: signal.enabled,
            items: signal.items.map(summarizeItem),
          })),
          rigs: (composition.picture.rigs ?? []).map(rig => ({
            id: rig.id,
            kind: "rig" as const,
            ...(rig.name === undefined ? {} : { name: rig.name }),
            enabled: rig.enabled,
            items: rig.items.map(summarizeControlItem),
          })),
          values: (composition.values ?? []).map(val => ({
            id: val.id,
            ...(val.name === undefined ? {} : { name: val.name }),
            type: val.track.type ?? "number",
            ...(val.track.loop === undefined ? {} : { loop: val.track.loop }),
            keyframeCount: val.track.keyframes.length,
          })),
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
        const observeTrackInspector = (trackId: string) => {
          try {
            const obs = this.#surface.observe({ kind: "track-inspector", track: trackId }, locale);
            return obs.kind === "track-inspector" ? obs.value : undefined;
          } catch {
            return undefined;
          }
        };
        const pictureEntry = flattenNlePictureTrackEntries(composition.picture.tracks).find(entry => entry.track.id === request.track);
        if (pictureEntry !== undefined) {
          const inspector = observeTrackInspector(pictureEntry.track.id);
          return {
            ...base,
            mode: "track",
            track: {
              ...pictureEntry.track,
              kind: "picture" as const,
              ...(pictureEntry.ancestorEnabled ? {} : { disabledByAncestor: true }),
              ...(pictureEntry.inSpace ? { inSpace: true } : {}),
              ...(pictureEntry.spaceId === undefined ? {} : { space: pictureEntry.spaceId }),
              ...(pictureEntry.parentStackIds.length === 0 ? {} : { parentStacks: pictureEntry.parentStackIds }),
              items: pictureEntry.track.items.map(summarizeItem),
            },
            ...(inspector === undefined ? {} : { inspector }),
          };
        }
        const signalTrack = composition.picture.signals?.find(entry => entry.id === request.track);
        if (signalTrack !== undefined) {
          const inspector = observeTrackInspector(signalTrack.id);
          return {
            ...base,
            mode: "track",
            track: {
              ...signalTrack,
              kind: "signal" as const,
              items: signalTrack.items.map(summarizeItem),
            },
            ...(inspector === undefined ? {} : { inspector }),
          };
        }
        const rigTrack = composition.picture.rigs?.find(entry => entry.id === request.track);
        if (rigTrack !== undefined) {
          const inspector = observeTrackInspector(rigTrack.id);
          return {
            ...base,
            mode: "track",
            track: {
              ...rigTrack,
              kind: "rig" as const,
              items: rigTrack.items.map(summarizeControlItem),
            },
            ...(inspector === undefined ? {} : { inspector }),
          };
        }
        const cameraSpace = flattenNlePictureSpaces(composition.picture.tracks).find(space => space.camera?.id === request.track);
        if (cameraSpace?.camera !== undefined) {
          return {
            ...base,
            mode: "track",
            track: {
              ...cameraSpace.camera,
              kind: "camera" as const,
              space: cameraSpace.id,
              items: cameraSpace.camera.items.map(summarizeControlItem),
            },
          };
        }
        const stack = findNlePictureStack(composition.picture.tracks, request.track);
        if (stack !== undefined) {
          const inspector = observeTrackInspector(stack.id);
          return {
            ...base,
            mode: "track",
            track: {
              ...stack,
              kind: "stack" as const,
              trackIds: flattenNlePictureTracks(stack.tracks).map(t => t.id),
            },
            ...(inspector === undefined ? {} : { inspector }),
          };
        }
        const space = findNlePictureSpace(composition.picture.tracks, request.track);
        if (space !== undefined) {
          const inspector = observeTrackInspector(space.id);
          return {
            ...base,
            mode: "track",
            track: {
              ...space,
              kind: "space" as const,
              trackIds: flattenNlePictureTracks(space.tracks).map(t => t.id),
            },
            ...(inspector === undefined ? {} : { inspector }),
          };
        }
        const audioTrack = composition.audio.tracks.find(entry => entry.id === request.track);
        if (audioTrack !== undefined) {
          const inspector = observeTrackInspector(audioTrack.id);
          return {
            ...base,
            mode: "track",
            track: {
              ...audioTrack,
              kind: "audio" as const,
              items: audioTrack.items.map(summarizeItem),
            },
            ...(inspector === undefined ? {} : { inspector }),
          };
        }
        throw new Error(`Unknown NLE Track or Container ${request.track} in Composition ${composition.id}.`);
      }

      if (request.mode === "item") {
        const compIdx = indexNleComposition(composition);
        const located = compIdx.item(request.item);
        if (located === undefined) {
          const cameraLocated = compIdx.cameraItem(request.item);
          const rigLocated = cameraLocated === undefined ? compIdx.rigItem(request.item) : undefined;
          const controlLocated = cameraLocated ?? rigLocated;
          if (controlLocated === undefined) {
            throw new Error(`Unknown NLE Item ${request.item} in Composition ${composition.id}.`);
          }
          const track = controlLocated.medium === "camera" ? controlLocated.camera : controlLocated.rig;
          if (request.compact) {
            return {
              ...base,
              mode: "item",
              item: summarizeControlItem(controlLocated.item),
              track: { id: track.id, kind: controlLocated.medium },
            };
          }
          const obs = this.#surface.observe({ kind: "inspector", item: controlLocated.item.id, observations: [] }, locale);
          const limit = trimTrackNeighborLimits(track).get(controlLocated.item.id);
          const trimStart = projectControlItemTrimRange(controlLocated.item, "start", editRate, limit?.start);
          const trimEnd = projectControlItemTrimRange(controlLocated.item, "end", editRate, limit?.end);
          const group = composition.groups.find(g => g.items.includes(controlLocated.item.id));
          return {
            ...base,
            mode: "item",
            track: {
              id: track.id,
              kind: controlLocated.medium,
              ...(track.name === undefined ? {} : { name: track.name }),
              ...(controlLocated.medium === "camera" ? { space: controlLocated.space.id } : {}),
            },
            item: controlLocated.item,
            startSeconds: toSeconds(controlLocated.item.start),
            durationSeconds: toSeconds(controlLocated.item.duration),
            trimRanges: { start: trimStart, end: trimEnd },
            ...(group === undefined ? {} : { group }),
            ...(obs.kind === "inspector" ? { inspector: obs.value } : {}),
          };
        }
        const catalog = await this.#project.assets.observe();
        const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
        const assetKind = availableAssetKinds(entries);
        const animationTargets = describeItemAnimations(this.#packages.authoring, project, located.item, assetKind);
        if (request.compact) return {
          ...base, mode: "item", item: summarizeItem(located.item), track: { id: located.track.id, kind: located.medium }, animationTargets,
        };
        const obs = this.#surface.observe({ kind: "inspector", item: located.item.id, observations: this.#mediaTitles(catalog, composition) }, locale);
        const source = this.#trimSource(project, located.item, entries);
        const limit = trimTrackNeighborLimits(located.track).get(located.item.id);
        const trimStart = projectTrimRange(project, composition, located.item, "start", editRate, source, limit?.start);
        const trimEnd = projectTrimRange(project, composition, located.item, "end", editRate, source, limit?.end);
        const piece = nleRetimeWindow(located.item);
        const transitions = (located.medium === "picture" || located.medium === "signal")
          ? composition.picture.transitions.filter(t => t.outgoing === located.item.id || t.incoming === located.item.id)
          : [];
        const crossfades = located.medium === "audio"
          ? composition.audio.crossfades.filter(c => c.outgoing === located.item.id || c.incoming === located.item.id)
          : [];
        const group = composition.groups.find(g => g.items.includes(located.item.id));
        return {
          ...base,
          mode: "item",
          track: {
            id: located.track.id,
            kind: located.medium,
            ...(located.track.name === undefined ? {} : { name: located.track.name }),
          },
          item: located.item,
          animationTargets,
          parameterTargets: describeItemParameters(this.#packages.authoring, project, located.item, assetKind),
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
      const stage1Layout = evaluateNleCompositionLayoutAt(composition, at, compDuration);
      const picture: Record<string, unknown>[] = [];
      const adjust: Record<string, unknown>[] = [];
      const signals: Record<string, unknown>[] = [];
      const cameras: Record<string, unknown>[] = [];
      const rigs: Record<string, unknown>[] = [];
      const audio: Record<string, unknown>[] = [];
      flattenNlePictureTrackEntries(composition.picture.tracks).forEach((entry, trackIndex) => {
        if (!entry.ancestorEnabled || !entry.track.enabled) return;
        const { track } = entry;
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
            ...(entry.spaceId === undefined ? {} : { spaceId: entry.spaceId }),
            itemId: item.id,
            kind: item.kind,
            ...(item.kind === "present" ? { source: item.source } : {}),
            ...(item.name === undefined ? {} : { name: item.name }),
            localSeconds: toSeconds(local),
            ...(sourceSeconds === undefined ? {} : { sourceSeconds }),
          };
          if (item.kind === "adjust") {
            adjust.push({
              ...common,
              processes: item.processes.map(p => ({ id: p.id, operator: p.operator, enabled: p.enabled })),
              opacity: item.opacity ?? 1,
              blendMode: item.blendMode ?? "normal",
            });
          } else {
            const layout = stage1Layout.byItemId.get(item.id);
            picture.push({
              ...common,
              ...(item.source === "media" ? { asset: item.asset.path } : {}),
              ...(item.source === "component" ? { component: item.component } : {}),
              ...(item.source === "composition" ? { composition: item.composition } : {}),
              frame: item.picture.frame,
              ...(item.picture.transform === undefined ? {} : { transform: item.picture.transform }),
              opacity: item.picture.opacity ?? 1,
              blendMode: item.picture.blendMode ?? "normal",
              ...(layout === undefined ? {} : {
                effectiveOpacity: layout.effectiveOpacity,
                visible: layout.visible,
                ...(layout.backfaceCulled ? { backfaceCulled: true } : {}),
                screenBounds: layout.screenBounds,
                coverage: layout.coverage,
                ...(layout.clippedRatio > 0 ? { clippedRatio: layout.clippedRatio } : {}),
                ...(layout.outOfBounds ? { outOfBounds: true } : {}),
              }),
            });
          }
        }
      });
      for (const signalTrack of composition.picture.signals ?? []) {
        if (!signalTrack.enabled) continue;
        for (const item of signalTrack.items) {
          if (!item.enabled || compareExactTemporalValues(at, item.start) < 0
            || compareExactTemporalValues(at, nleItemEnd(item)) >= 0) continue;
          const local = subtractExactTemporalValues(at, item.start);
          signals.push({
            signalId: signalTrack.id,
            itemId: item.id,
            kind: item.kind,
            source: item.source,
            ...(item.name === undefined ? {} : { name: item.name }),
            localSeconds: toSeconds(local),
            ...(item.source === "media" ? { asset: item.asset.path } : {}),
            ...(item.source === "component" ? { component: item.component } : {}),
            ...(item.source === "composition" ? { composition: item.composition } : {}),
          });
        }
      }
      const walkCameras = (layers: readonly NlePictureLayer[], ancestorEnabled: boolean): void => {
        for (const layer of layers) {
          const layerEnabled = ancestorEnabled && layer.enabled;
          if (isNlePictureStack(layer)) {
            walkCameras(layer.tracks, layerEnabled);
          } else if (isNlePictureSpace(layer)) {
            if (layerEnabled && layer.camera !== undefined && layer.camera.enabled) {
              for (const shot of layer.camera.items) {
                if (!shot.enabled || compareExactTemporalValues(at, shot.start) < 0
                  || compareExactTemporalValues(at, nleItemEnd(shot)) >= 0) continue;
                cameras.push({
                  spaceId: layer.id,
                  cameraId: layer.camera.id,
                  itemId: shot.id,
                  ...(shot.name === undefined ? {} : { name: shot.name }),
                  localSeconds: toSeconds(subtractExactTemporalValues(at, shot.start)),
                  camera: shot.camera,
                });
              }
            }
            walkCameras(layer.tracks, layerEnabled);
          }
        }
      };
      walkCameras(composition.picture.tracks, true);
      for (const rigTrack of composition.picture.rigs ?? []) {
        if (!rigTrack.enabled) continue;
        for (const item of rigTrack.items) {
          if (!item.enabled || compareExactTemporalValues(at, item.start) < 0
            || compareExactTemporalValues(at, nleItemEnd(item)) >= 0) continue;
          rigs.push({
            rigId: rigTrack.id,
            itemId: item.id,
            ...(item.name === undefined ? {} : { name: item.name }),
            localSeconds: toSeconds(subtractExactTemporalValues(at, item.start)),
            transform: item.transform,
          });
        }
      }
      const values = (composition.values ?? []).map(val => ({
        id: val.id,
        ...(val.name === undefined ? {} : { name: val.name }),
        type: val.track.type ?? "number",
        value: evaluateNleAnimatedTrack(val.track, at, compDuration),
      }));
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
        layout: stage1Layout.summary,
        adjust,
        signals,
        cameras,
        rigs,
        values,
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
    commit: <K extends NleStudioOperation["kind"]>(
      kind: K, commands: readonly NleCommand[],
      result: K extends DefinedKind ? DefinedResult<NoInfer<K>> : NleStudioOperationReceipt["result"],
    ) => NleStudioOperationReceipt | Promise<NleStudioOperationReceipt>,
  ): Promise<NleStudioOperationReceipt> {
    const frameTime = (value: number) => studioFrameTime(value, project.editRate);
    const durationOverride = "durationFrames" in operation ? operation.durationFrames : undefined;
    const exactDurationOverride = "duration" in operation ? operation.duration : undefined;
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
    const resolveMaterializedAssets = async (
      kind: "component" | "operator" | "transition",
      symbol: PackageSymbol,
      offeringPackage: string,
      offeringAssets: Readonly<Record<string, string>> | undefined,
      explicit: Readonly<Record<string, string>> | undefined,
      parameterRefs: readonly string[] | undefined,
    ): Promise<Readonly<Record<string, NleAssetReference>> | undefined> => {
      const merged: Record<string, NleAssetReference> = { ...(await resolveAssetSeeds(explicit) ?? {}) };
      const ownedGroups = new Set<string>();
      if (parameterRefs !== undefined && parameterRefs.length > 0) {
        const byId = new Map((project.parameterRecords ?? []).map(rec => [rec.id, rec]));
        for (const refId of parameterRefs) {
          const rec = byId.get(refId);
          if (rec !== undefined) ownedGroups.add(rec.group);
        }
      }
      if (offeringAssets !== undefined) {
        const offeringPackRef = parsePackPackageName(offeringPackage);
        for (const [slot, relPath] of Object.entries(offeringAssets)) {
          if (Object.hasOwn(merged, slot)) continue;
          const dot = slot.indexOf(".");
          if (dot > 0 && ownedGroups.has(slot.slice(0, dot))) continue;
          const candidates = offeringPackRef !== undefined
            ? [`assets/packs/${offeringPackRef.packId}/${relPath}`, `assets/${relPath}`]
            : [`assets/${relPath}`];
          let resolved: NleAssetReference | undefined;
          for (const candidate of candidates) {
            try {
              const asset = await this.#project.assets.resolveAsset({ path: candidate });
              resolved = { path: asset.reference.path };
              break;
            } catch {
              // Try next candidate path
            }
          }
          if (resolved !== undefined) {
            merged[slot] = resolved;
          } else {
            throw new Error(
              `${offeringPackage} requires offering asset "${relPath}" for slot "${slot}" (checked ${candidates.join(", ")}).`,
            );
          }
        }
      }
      const declared = this.#packages.authoring.declaredAssetSlots(kind, symbol);
      const packRef = parsePackPackageName(symbol.package);
      for (const decl of declared) {
        if (decl.defaultAsset === undefined) continue;
        if (Object.hasOwn(merged, decl.slot)) continue;
        const dot = decl.slot.indexOf(".");
        if (dot > 0 && ownedGroups.has(decl.slot.slice(0, dot))) continue;
        const candidates = packRef !== undefined
          ? [`assets/packs/${packRef.packId}/${decl.defaultAsset}`, `assets/${decl.defaultAsset}`]
          : [`assets/${decl.defaultAsset}`];
        let resolved: NleAssetReference | undefined;
        for (const candidate of candidates) {
          try {
            const asset = await this.#project.assets.resolveAsset({ path: candidate });
            resolved = { path: asset.reference.path };
            break;
          } catch {
            // Try next candidate path
          }
        }
        if (resolved !== undefined) {
          merged[decl.slot] = resolved;
        } else if (decl.required === true) {
          throw new Error(
            `${symbol.package}#${symbol.symbol} requires default asset "${decl.defaultAsset}" for slot "${decl.slot}" (checked ${candidates.join(", ")}).`,
          );
        }
      }
      return Object.keys(merged).length === 0 ? undefined : merged;
    };
    const rawLockedTracks = this.#editing.lockedTracks;
    const lockedTracks = resolveEffectiveLockedTracks(composition, rawLockedTracks).effective;
    const context = {
      project,
      composition,
      lockedTracks,
      componentDefinitions: this.#packages.componentDefinitions,
      ...(this.#lastLocale === undefined ? {} : { locale: this.#lastLocale }),
    };
    const identity = (prefix: string) => `${prefix}-${randomUUID()}`;
    const placePresent = (
      input: { readonly track?: string; readonly target?: NleStudioDropDestination; readonly insertTracks?: readonly string[] },
      medium: "picture" | "audio",
      start: ExactTemporalValue,
      length: ExactTemporalValue,
      appearance?: NleTimelineAppearance,
    ) => {
      if (medium === "picture" && input.track !== undefined
        && composition.picture.signals?.some(signal => signal.id === input.track) === true) {
        if (lockedTracks.has(input.track)) {
          throw new Error(`NLE Studio placement Track ${input.track} is locked.`);
        }
        if (input.insertTracks !== undefined && input.insertTracks.length > 0) {
          throw new Error(`NLE Signal Track ${input.track} does not support ripple insertTracks.`);
        }
        return { project, commands: [] as NleCommand[], track: input.track };
      }
      const target = input.target ?? (input.track === undefined ? undefined : { track: input.track });
      const placement = medium === "audio"
        ? allocateTimelinePlacement(context, { medium: "audio", target, start, duration: length })
        : allocateTimelinePlacement(context, { medium: "picture", appearance: appearance ?? "card", target, start, duration: length });
      if (input.insertTracks === undefined) return placement;
      if (target === undefined || !("track" in target)) throw new Error("NLE Studio insertion requires a destination Track.");
      const commands = planTimelineInsertion(context, target.track, input.insertTracks, start, length);
      return { ...placement, commands };
    };
    const navigate = (target: string, frame: number, next: readonly NestedVisit[]) => {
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
    type OperationPictureInput = Parameters<typeof resolvePictureInputValue>[0];
    const resolvePictureInputValue = async (
      raw: DefinedOperation<"item.patch">["mask"] extends infer M
        ? M extends { readonly kind: "picture"; readonly input: infer I } ? I : never : never,
      scopeDuration: ExactTemporalValue,
    ): Promise<NlePictureInput> => {
      if (raw.source === "signal") {
        return {
          source: "signal",
          signal: raw.signal,
          ...normalizeNlePictureCropInsets(raw),
          ...(raw.fit === undefined ? {} : { fit: raw.fit }),
        };
      }
      if (raw.source === "composition") {
        return {
          source: "composition",
          composition: raw.composition,
          sourceTime: raw.sourceTime === undefined ? nleLinearTimeMapping(scopeDuration) : structuredClone(raw.sourceTime),
          ...(raw.sourceWindow === undefined ? {} : { sourceWindow: structuredClone(raw.sourceWindow) }),
          ...normalizeNlePictureCropInsets(raw),
          ...(raw.fit === undefined ? {} : { fit: raw.fit }),
        };
      }
      const { asset, interpretation } = await this.#resolveMediaBinding(raw.asset.path);
      const base = {
        asset: { path: asset.path },
        ...(raw.reconstruction === undefined ? {} : {
          reconstruction: {
            using: structuredClone(raw.reconstruction.using),
            parameters: structuredClone(raw.reconstruction.parameters ?? {}),
          },
        }),
        ...normalizeNlePictureCropInsets(raw),
        ...(raw.fit === undefined ? {} : { fit: raw.fit }),
      };
      const defaultSourceTime = interpretation.domain === undefined
        ? nleLinearTimeMapping(scopeDuration, exactTemporalZero(), { numerator: 0, denominator: 1 })
        : compareExactTemporalValues(scopeDuration, interpretation.domain.duration) > 0
          ? nleLinearTimeMapping(
              scopeDuration,
              exactTemporalZero(),
              { numerator: 1, denominator: 1 },
              { start: exactTemporalZero(), end: interpretation.domain.duration },
            )
          : nleLinearTimeMapping(scopeDuration);
      return {
        source: "media",
        ...base,
        sourceTime: raw.sourceTime !== undefined
          ? structuredClone(raw.sourceTime)
          : defaultSourceTime,
      };
    };
    const resolvePictureInputsSeeds = async (
      raw: Readonly<Record<string, OperationPictureInput>> | undefined,
      scopeDuration: ExactTemporalValue,
    ): Promise<NlePictureInputs | undefined> => {
      if (raw === undefined) return undefined;
      const entries = Object.entries(raw);
      if (entries.length === 0) return undefined;
      const resolved = await Promise.all(entries.map(async ([port, value]) =>
        [port, await resolvePictureInputValue(value, scopeDuration)] as const));
      return Object.fromEntries(resolved);
    };
    const resolvePictureInputsPatch = async (
      raw: Readonly<Record<string, OperationPictureInput | null>> | undefined,
      scopeDuration: ExactTemporalValue,
    ): Promise<Readonly<Record<string, NlePictureInput | null>> | undefined> => {
      if (raw === undefined) return undefined;
      const entries = Object.entries(raw);
      if (entries.length === 0) return undefined;
      const resolved = await Promise.all(entries.map(async ([port, value]) =>
        [port, value === null ? null : await resolvePictureInputValue(value, scopeDuration)] as const));
      return Object.fromEntries(resolved);
    };
    const resolveEffectMaskInput = async (
      raw: DefinedOperation<"item.patch">["mask"] | undefined,
      scopeDuration: ExactTemporalValue,
    ): Promise<NleEffectMask | null | undefined> => {
      if (raw === undefined || raw === null) return raw;
      if (raw.kind === "path") return structuredClone(raw) as NleEffectMask;
      return {
        ...structuredClone(raw),
        input: await resolvePictureInputValue(raw.input, scopeDuration),
      } as NleEffectMask;
    };
    const resolveMaterializedParameters = (
      target: "component" | "operator" | "transition",
      symbol: PackageSymbol,
      label: string,
      baseParameters: Readonly<Record<string, unknown>>,
      overrideParameters: Readonly<Record<string, unknown>> | undefined,
      parameterRefs: readonly string[] | undefined,
      replaceParameters: boolean | undefined,
    ) => resolveParameterRefUpdate({
      project,
      groups: this.#packages.authoring.parameterGroups(target, symbol),
      target: target === "transition" ? "operator" : target,
      symbol,
      label,
      currentParameters: baseParameters,
      ...(overrideParameters === undefined ? {} : { parametersPatch: overrideParameters }),
      ...(replaceParameters === undefined ? {} : { replaceParameters }),
      ...(parameterRefs === undefined ? {} : { nextRefs: parameterRefs }),
    });
    const applyProcessUpdate = async <P extends NleProcess>(
      current: P,
      patch: {
        readonly enabled?: boolean;
        readonly parameters?: Readonly<Record<string, unknown>>;
        readonly parameterRefs?: readonly string[] | null;
        readonly assets?: Readonly<Record<string, string | null>>;
        readonly pictureInputs?: Readonly<Record<string, OperationPictureInput | null>>;
        readonly mask?: DefinedOperation<"item.patch">["mask"];
        readonly activeRange?: TemporalRange | null;
        readonly controlTime?: NleProcessControlTime | null;
      },
      ownerDuration?: ExactTemporalValue,
    ): Promise<P> => {
      const resolvedAssets = await resolveAssetPatch(patch.assets);
      const effectiveActiveRange = patch.activeRange !== undefined
        ? (patch.activeRange === null ? undefined : patch.activeRange)
        : ("activeRange" in current ? current.activeRange : undefined);
      const scopeDuration = effectiveActiveRange !== undefined
        ? subtractExactTemporalValues(effectiveActiveRange.end, effectiveActiveRange.start)
        : ownerDuration;
      const resolvedPictureInputs = scopeDuration === undefined
        ? undefined
        : await resolvePictureInputsPatch(patch.pictureInputs, scopeDuration);
      const resolvedMask = scopeDuration === undefined
        ? (patch.mask === null ? null : undefined)
        : await resolveEffectMaskInput(patch.mask, scopeDuration);
      const next: Record<string, unknown> = {
        ...(structuredClone(current) as Record<string, unknown>),
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      };
      if (patch.parameters !== undefined || patch.parameterRefs !== undefined || resolvedAssets !== undefined) {
        const resolved = resolveParameterRefUpdate({
          project,
          target: "operator",
          groups: this.#packages.authoring.parameterGroups("operator", current.operator),
          symbol: current.operator,
          label: `NLE Process ${current.id}`,
          currentParameters: current.parameters,
          currentAssets: current.assets,
          currentRefs: current.parameterRefs,
          ...(patch.parameters === undefined ? {} : { parametersPatch: patch.parameters }),
          ...(resolvedAssets === undefined ? {} : { assetsPatch: resolvedAssets }),
          ...(patch.parameterRefs === undefined ? {} : { nextRefs: patch.parameterRefs }),
        });
        next.parameters = resolved.parameters;
        if (resolved.assets !== undefined) next.assets = resolved.assets;
        else delete next.assets;
        if (resolved.parameterRefs !== undefined) next.parameterRefs = resolved.parameterRefs;
        else delete next.parameterRefs;
      }
      if (resolvedPictureInputs !== undefined) {
        const existingInputs = "pictureInputs" in current ? current.pictureInputs : undefined;
        const merged: Record<string, NlePictureInput> = { ...(existingInputs ?? {}) };
        for (const [port, value] of Object.entries(resolvedPictureInputs)) {
          if (value === null) delete merged[port];
          else merged[port] = value;
        }
        if (Object.keys(merged).length > 0) next.pictureInputs = merged;
        else delete next.pictureInputs;
      }
      if (resolvedMask !== undefined) {
        if (resolvedMask === null) delete next.mask;
        else next.mask = structuredClone(resolvedMask);
      }
      if (patch.activeRange !== undefined) {
        if (patch.activeRange === null) delete next.activeRange;
        else next.activeRange = structuredClone(patch.activeRange);
      }
      if (patch.controlTime !== undefined) {
        if (patch.controlTime === null) delete next.controlTime;
        else next.controlTime = structuredClone(patch.controlTime);
      }
      return next as P;
    };

    switch (operation.kind) {
      case "track-lock.set": {
        if (!collectNleLockableTrackIds(composition).includes(operation.track)) {
          throw new Error(`Unknown NLE Track ${operation.track} in Composition ${composition.id}.`);
        }
        if (rawLockedTracks.has(operation.track) === operation.locked) return this.#observationReceipt(operation.kind, []);
        if (operation.locked) rawLockedTracks.add(operation.track);
        else rawLockedTracks.delete(operation.track);
        return this.#sessionChange(operation.kind, ["timeline", "canvas", "inspector"]);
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
              const audioMember = resolveMediaAudioStream(interpretation, loc.item.audioStream);
              if (interpretation.domain !== undefined && audioMember !== undefined) {
                const target = sealLocalTemporalDomain({ id: `${loc.item.id}:time`, duration: loc.item.duration });
                assertLocalAudioMediaReadExecutable({
                  mapping: { stages: [{ target, source: interpretation.domain, pieces: loc.item.sourceTime.pieces }] },
                  memberMap: audioMember.map,
                  targetStart: loc.item.start,
                  targetRange: { start: exactTemporalZero(), end: loc.item.duration },
                  sampleRate: programmeAudioSampleRate,
                  subject: `NLE Item ${loc.item.id} Audio`,
                });
              }
            }
          }
        }
        return commit(operation.kind, plan.commands, {
          count: plan.count,
          rateNumerator: plan.rate.numerator,
          rateDenominator: plan.rate.denominator,
        });
      }
      case "timeline.slide": {
        const catalog = await this.#project.assets.observe();
        const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
        const plan = planTimelineSlide(context, operation, item => this.#trimSource(project, item, entries));
        return commit(operation.kind, plan.commands, { count: plan.count });
      }
      case "media.replace": {
        const { media, ...edit } = operation;
        const { asset, interpretation } = await this.#resolveMediaBinding(media);
        const plan = planMediaReplace(context, { ...edit, asset, interpretation });
        return commit(operation.kind, plan.commands, { count: plan.replaced.length, item: plan.replaced[0]! });
      }
      case "attributes.paste": {
        const plan = planAttributesPaste(context, operation);
        return commit(operation.kind, plan.commands, { count: plan.count });
      }
      case "project.update": {
        const name = operation.name === undefined ? undefined : operation.name.trim();
        if (name !== undefined && name.length === 0) throw new Error("NLE Project name cannot be empty.");
        return commit(operation.kind, [{
          kind: "project.update",
          ...(name === undefined ? {} : { name }),
          ...(operation.rootComposition === undefined ? {} : { rootComposition: operation.rootComposition }),
          ...(operation.editRate === undefined ? {} : { editRate: operation.editRate }),
        }], { project: project.id });
      }
      case "item.patch": {
        const { assets, pictureInputs, mask: rawMask, ...edit } = operation;
        const located = indexNleComposition(composition).item(operation.item);
        const itemDuration = located?.item.duration;
        const resolvedAssets = await resolveAssetPatch(assets);
        const resolvedPictureInputs = itemDuration === undefined
          ? undefined
          : await resolvePictureInputsPatch(pictureInputs, itemDuration);
        const resolvedMask = itemDuration === undefined
          ? (rawMask === null ? null : undefined)
          : await resolveEffectMaskInput(rawMask, itemDuration);
        let mediaIsStill: boolean | undefined;
        if (operation.reconstruction !== undefined && operation.reconstruction !== null
          && located !== undefined && located.medium !== "audio"
          && located.item.kind === "present" && located.item.source === "media") {
          const { interpretation } = await this.#resolveMediaBinding(located.item.asset.path);
          mediaIsStill = interpretation.domain === undefined;
        }
        const plan = planItemPatch(context, this.#packages.authoring, {
          ...edit,
          ...(resolvedAssets === undefined ? {} : { resolvedAssets }),
          ...(resolvedPictureInputs === undefined ? {} : { resolvedPictureInputs }),
          ...(resolvedMask === undefined ? {} : { resolvedMask }),
          ...(mediaIsStill === undefined ? {} : { mediaIsStill }),
        });
        return commit(operation.kind, plan.commands, { item: operation.item });
      }
      case "val.create": {
        const id = operation.id ?? identity("val");
        const name = operation.name?.trim();
        if (operation.name !== undefined && (name === undefined || name.length === 0)) {
          throw new Error("NLE <val> name cannot be empty.");
        }
        const track = {
          ...(operation.type === undefined || operation.type === "number" ? {} : { type: operation.type }),
          ...(operation.loop === undefined ? {} : { loop: operation.loop }),
          keyframes: structuredClone(operation.keyframes),
        } as NleKeyframeAnimatedTrack;
        const val: NleValueChannel = {
          id,
          ...(name === undefined ? {} : { name }),
          track,
        };
        return commit(operation.kind, [{
          kind: "val.add",
          composition: composition.id,
          val,
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { val: id });
      }
      case "val.update": {
        const existing = composition.values?.find(candidate => candidate.id === operation.val);
        if (existing === undefined) {
          throw new Error(`Unknown NLE <val> channel ${operation.val} in Composition ${composition.id}.`);
        }
        for (const owner of indexNleComposition(composition).valUsers(existing.id)) {
          const ownerTrackId = owner.kind === "picture-item"
            ? (owner.container.kind === "track" ? owner.container.track.id : owner.container.signal.id)
            : owner.kind === "stack" ? owner.stack.id
              : owner.kind === "space" ? owner.space.id
                : owner.kind === "camera" ? owner.cameraTrack.id
                  : owner.kind === "rig" ? owner.rigTrack.id
                    : owner.kind === "transition" ? indexNleComposition(composition).item(owner.transition.outgoing)?.track.id
                      : owner.kind === "audio-item" || owner.kind === "audio-track" ? owner.audioTrack.id
                        : undefined;
          if (ownerTrackId !== undefined && lockedTracks.has(ownerTrackId)) {
            throw new Error(`Cannot update NLE <val> channel ${existing.id}: Track ${ownerTrackId} is locked.`);
          }
        }
        const nextName = operation.name === null
          ? undefined
          : operation.name !== undefined
            ? (() => {
                const trimmed = operation.name.trim();
                if (trimmed.length === 0) throw new Error("NLE <val> name cannot be empty.");
                return trimmed;
              })()
            : existing.name;
        const nextType = operation.type ?? existing.track.type;
        const nextLoop = operation.loop === null ? undefined : (operation.loop ?? existing.track.loop);
        const nextKeyframes = operation.keyframes !== undefined
          ? structuredClone(operation.keyframes)
          : structuredClone(existing.track.keyframes);
        const track = {
          ...(nextType === undefined || nextType === "number" ? {} : { type: nextType }),
          ...(nextLoop === undefined ? {} : { loop: nextLoop }),
          keyframes: nextKeyframes,
        } as NleKeyframeAnimatedTrack;
        const val: NleValueChannel = {
          id: existing.id,
          ...(nextName === undefined ? {} : { name: nextName }),
          track,
        };
        return commit(operation.kind, [{
          kind: "val.replace",
          composition: composition.id,
          val,
        }], { val: existing.id });
      }
      case "val.remove": {
        const existing = composition.values?.find(candidate => candidate.id === operation.val);
        if (existing === undefined) {
          throw new Error(`Unknown NLE <val> channel ${operation.val} in Composition ${composition.id}.`);
        }
        const users = indexNleComposition(composition).valUsers(existing.id);
        if (users.length > 0) {
          const describe = users.slice(0, 3).map(user => user.label).join(", ");
          throw new Error(`Cannot remove NLE <val> channel ${existing.id}: referenced by ${describe}.`);
        }
        return commit(operation.kind, [{
          kind: "val.remove",
          composition: composition.id,
          id: existing.id,
        }], { val: existing.id });
      }
      case "animate.set": {
        const plan = planAnimateSet(context, this.#packages.authoring, operation);
        return commit(operation.kind, plan.commands, plan.result);
      }
      case "animate.remove": {
        const plan = planAnimateRemove(context, this.#packages.authoring, operation);
        return commit(operation.kind, plan.commands, plan.result);
      }
      case "track.create": {
        if (operation.trackKind === "signal") {
          const id = operation.id ?? identity("signal");
          const name = operation.name?.trim();
          if (operation.name !== undefined && (name === undefined || name.length === 0)) {
            throw new Error("NLE Picture Signal Track name cannot be empty.");
          }
          const signal: NlePictureSignalTrack = {
            id,
            ...(name === undefined ? {} : { name }),
            enabled: operation.enabled ?? true,
            items: [],
          };
          return commit(operation.kind, [{
            kind: "picture-signal.add",
            composition: composition.id,
            signal,
            ...(operation.before === undefined ? {} : { before: operation.before }),
          }], { track: id });
        }
        if (operation.trackKind === "rig") {
          const id = operation.id ?? identity("rig");
          const name = operation.name?.trim();
          if (operation.name !== undefined && (name === undefined || name.length === 0)) {
            throw new Error("NLE Picture Rig Track name cannot be empty.");
          }
          const rig: NlePictureRigTrack = {
            id,
            ...(name === undefined ? {} : { name }),
            enabled: operation.enabled ?? true,
            items: [],
          };
          return commit(operation.kind, [{
            kind: "picture-rig.add",
            composition: composition.id,
            rig,
            ...(operation.before === undefined ? {} : { before: operation.before }),
          }], { track: id });
        }
        const id = operation.id ?? identity(operation.trackKind === "audio" ? "audio" : "track");
        if (operation.trackKind === "audio") {
          const audioTrack: NleAudioTrack = {
            kind: "audio",
            id, enabled: true, items: [],
            ...(operation.name === undefined ? {} : { name: operation.name }),
            ...(operation.audioBus === undefined ? {} : { audioBus: operation.audioBus }),
            ...(operation.gain === undefined ? {} : { gain: operation.gain }),
            ...(operation.pan === undefined ? {} : { pan: operation.pan }),
          };
          return commit(operation.kind, [{
            kind: "audio-track.add",
            composition: composition.id,
            track: audioTrack,
            ...(operation.before === undefined ? {} : { before: operation.before }),
          }], { track: id });
        }
        const pictureTrack: NlePictureTrack = {
          kind: "picture",
          id, enabled: true, items: [],
          ...(operation.name === undefined ? {} : { name: operation.name }),
        };
        return commit(operation.kind, [{
          kind: "picture-track.add",
          composition: composition.id,
          track: pictureTrack,
          ...(operation.parentStack === undefined ? {} : { parentStack: operation.parentStack }),
          ...(operation.parentSpace === undefined ? {} : { parentSpace: operation.parentSpace }),
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { track: id });
      }
      case "picture-container.create": {
        const name = operation.name?.trim();
        const compDuration = nleCompositionDuration(project, composition);
        const scopeDuration = compareExactTemporalValues(compDuration, exactTemporalZero()) > 0
          ? compDuration
          : frameTime(1);
        const resolvedMask = operation.mask === undefined
          ? undefined
          : await resolveEffectMaskInput(operation.mask, scopeDuration);
        if (operation.containerKind === "stack") {
          const id = operation.id ?? identity("stack");
          if (operation.name !== undefined && (name === undefined || name.length === 0)) {
            throw new Error("NLE Picture Stack name cannot be empty.");
          }
          if (!operation.isolate) {
            if (operation.clip !== undefined || operation.motionBlur !== undefined || operation.opacity !== undefined
              || operation.blendMode !== undefined || resolvedMask !== undefined) {
              throw new Error(`Non-isolated NLE Picture Stack ${id} cannot define clip, motionBlur, opacity, blendMode, or mask.`);
            }
          }
          if (operation.transform !== undefined) assertNlePictureStackTransform(operation.transform, `NLE Picture Stack ${id}.transform`);
          if (operation.clip !== undefined) assertNlePictureClipRect(operation.clip, `NLE Picture Stack ${id}.clip`);
          const normalizedTransform = normalizeNleStackTransform(operation.transform);
          const stack: NlePictureStack = operation.isolate
            ? {
                kind: "stack",
                id,
                ...(name === undefined ? {} : { name }),
                enabled: operation.enabled ?? true,
                isolate: true,
                ...(normalizedTransform === undefined ? {} : { transform: normalizedTransform }),
                ...(operation.clip === undefined ? {} : { clip: structuredClone(operation.clip) }),
                ...(operation.motionBlur === undefined ? {} : { motionBlur: structuredClone(operation.motionBlur) }),
                ...(operation.opacity === undefined || operation.opacity === 1 ? {} : { opacity: operation.opacity }),
                ...(operation.blendMode === undefined || operation.blendMode === "normal" ? {} : { blendMode: operation.blendMode }),
                ...(resolvedMask === undefined || resolvedMask === null ? {} : { mask: structuredClone(resolvedMask) }),
                tracks: [],
              }
            : {
                kind: "stack",
                id,
                ...(name === undefined ? {} : { name }),
                enabled: operation.enabled ?? true,
                isolate: false,
                ...(normalizedTransform === undefined ? {} : { transform: normalizedTransform }),
                tracks: [],
              };
          return commit(operation.kind, [{
            kind: "picture-stack.add",
            composition: composition.id,
            stack,
            ...(operation.parentStack === undefined ? {} : { parentStack: operation.parentStack }),
            ...(operation.before === undefined ? {} : { before: operation.before }),
          }], { container: id });
        }
        const id = operation.id ?? identity("space");
        if (operation.name !== undefined && (name === undefined || name.length === 0)) {
          throw new Error("NLE Picture Space name cannot be empty.");
        }
        const space: NlePictureSpace = {
          kind: "space",
          id,
          ...(name === undefined ? {} : { name }),
          enabled: operation.enabled ?? true,
          ...(operation.opacity === undefined || operation.opacity === 1 ? {} : { opacity: operation.opacity }),
          ...(operation.blendMode === undefined || operation.blendMode === "normal" ? {} : { blendMode: operation.blendMode }),
          ...(operation.motionBlur === undefined ? {} : { motionBlur: structuredClone(operation.motionBlur) }),
          ...(resolvedMask === undefined || resolvedMask === null ? {} : { mask: structuredClone(resolvedMask) }),
          tracks: [],
        };
        return commit(operation.kind, [{
          kind: "picture-space.add",
          composition: composition.id,
          space,
          ...(operation.parentStack === undefined ? {} : { parentStack: operation.parentStack }),
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { container: id });
      }
      case "picture-container.update": {
        const existingStack = findNlePictureStack(composition.picture.tracks, operation.container);
        if (existingStack !== undefined) {
          if (lockedTracks.has(existingStack.id)) throw new Error(`NLE Picture Stack ${existingStack.name ?? existingStack.id} is locked.`);
          const clone = structuredClone(existingStack) as Record<string, unknown>;
          if (operation.name !== undefined) {
            if (operation.name === null || operation.name.trim().length === 0) delete clone.name;
            else clone.name = operation.name.trim();
          }
          if (operation.enabled !== undefined) clone.enabled = operation.enabled;
          if (operation.transform !== undefined) {
            if (operation.transform === null) {
              for (const key of ["x", "y", "z", "scaleX", "scaleY", "scaleZ", "rotationX", "rotationY", "rotationZ", "perspective"] as const) {
                assertNleFieldNotDriven(existingStack.animations, key, `NLE Picture Stack ${existingStack.id}.transform`);
              }
              delete clone.transform;
            } else {
              const baseTransform: Record<string, unknown> = existingStack.transform === undefined
                ? {}
                : { ...structuredClone(existingStack.transform) };
              for (const key of ["x", "y", "z", "scaleX", "scaleY", "scaleZ", "rotationX", "rotationY", "rotationZ", "anchorX", "anchorY", "perspective", "parent"] as const) {
                const value = operation.transform[key];
                if (value === undefined) continue;
                assertNleFieldNotDriven(existingStack.animations, key, `NLE Picture Stack ${existingStack.id}.transform`);
                if (value === null) delete baseTransform[key];
                else baseTransform[key] = value;
              }
              assertNlePictureStackTransform(baseTransform, `NLE Picture Stack ${existingStack.id}.transform`);
              const normalized = normalizeNleStackTransform(baseTransform as NlePictureStackTransform);
              if (normalized === undefined) delete clone.transform;
              else clone.transform = normalized;
            }
          }
          if (!existingStack.isolate) {
            if (operation.clip !== undefined || operation.motionBlur !== undefined || operation.opacity !== undefined
              || operation.blendMode !== undefined || operation.mask !== undefined) {
              throw new Error(`Non-isolated NLE Picture Stack ${existingStack.id} cannot define clip, motionBlur, opacity, blendMode, or mask.`);
            }
          } else {
            if (operation.clip !== undefined) {
              if (operation.clip === null) delete clone.clip;
              else {
                assertNlePictureClipRect(operation.clip, `NLE Picture Stack ${existingStack.id}.clip`);
                clone.clip = structuredClone(operation.clip);
              }
            }
            if (operation.motionBlur !== undefined) {
              if (operation.motionBlur === null) delete clone.motionBlur;
              else clone.motionBlur = structuredClone(operation.motionBlur);
            }
            if (operation.opacity !== undefined) {
              assertNleFieldNotDriven(existingStack.animations, "opacity", `NLE Picture Stack ${existingStack.id}`);
              if (operation.opacity === null || operation.opacity === 1) delete clone.opacity;
              else clone.opacity = operation.opacity;
            }
            if (operation.blendMode !== undefined) {
              if (operation.blendMode === null || operation.blendMode === "normal") delete clone.blendMode;
              else clone.blendMode = operation.blendMode;
            }
            if (operation.mask !== undefined) {
              if (operation.mask === null) delete clone.mask;
              else {
                const compDuration = nleCompositionDuration(project, composition);
                const stackScopeDuration = compareExactTemporalValues(compDuration, exactTemporalZero()) > 0
                  ? compDuration
                  : frameTime(1);
                const resolvedMask = await resolveEffectMaskInput(operation.mask, stackScopeDuration);
                if (resolvedMask === null || resolvedMask === undefined) delete clone.mask;
                else clone.mask = structuredClone(resolvedMask);
              }
            }
          }
          return commit(operation.kind, [{
            kind: "picture-stack.replace",
            stack: clone as unknown as NlePictureStack,
          }], { container: existingStack.id });
        }
        const existingSpace = findNlePictureSpace(composition.picture.tracks, operation.container);
        if (existingSpace === undefined) {
          throw new Error(`Unknown NLE Picture Container ${operation.container} in Composition ${composition.id}.`);
        }
        if (lockedTracks.has(existingSpace.id)) throw new Error(`NLE Picture Space ${existingSpace.name ?? existingSpace.id} is locked.`);
        if (operation.transform !== undefined || operation.clip !== undefined) {
          throw new Error(`NLE Picture Space ${existingSpace.id} does not support transform or clip.`);
        }
        const clone = structuredClone(existingSpace) as Record<string, unknown>;
        if (operation.name !== undefined) {
          if (operation.name === null || operation.name.trim().length === 0) delete clone.name;
          else clone.name = operation.name.trim();
        }
        if (operation.enabled !== undefined) clone.enabled = operation.enabled;
        if (operation.opacity !== undefined) {
          assertNleFieldNotDriven(existingSpace.animations, "opacity", `NLE Picture Space ${existingSpace.id}`);
          if (operation.opacity === null || operation.opacity === 1) delete clone.opacity;
          else clone.opacity = operation.opacity;
        }
        if (operation.blendMode !== undefined) {
          if (operation.blendMode === null || operation.blendMode === "normal") delete clone.blendMode;
          else clone.blendMode = operation.blendMode;
        }
        if (operation.motionBlur !== undefined) {
          if (operation.motionBlur === null) delete clone.motionBlur;
          else clone.motionBlur = structuredClone(operation.motionBlur);
        }
        if (operation.mask !== undefined) {
          if (operation.mask === null) delete clone.mask;
          else {
            const compDuration = nleCompositionDuration(project, composition);
            const scopeDuration = compareExactTemporalValues(compDuration, exactTemporalZero()) > 0
              ? compDuration
              : frameTime(1);
            const resolvedMask = await resolveEffectMaskInput(operation.mask, scopeDuration);
            if (resolvedMask === null || resolvedMask === undefined) delete clone.mask;
            else clone.mask = structuredClone(resolvedMask);
          }
        }
        return commit(operation.kind, [{
          kind: "picture-space.replace",
          space: clone as unknown as NlePictureSpace,
        }], { container: existingSpace.id });
      }
      case "picture-container.remove": {
        const existingStack = findNlePictureStack(composition.picture.tracks, operation.container);
        if (existingStack !== undefined) {
          if (lockedTracks.has(existingStack.id)) throw new Error(`NLE Picture Stack ${existingStack.name ?? existingStack.id} is locked.`);
          return commit(operation.kind, [{ kind: "picture-stack.remove", id: existingStack.id }], { container: existingStack.id });
        }
        const existingSpace = findNlePictureSpace(composition.picture.tracks, operation.container);
        if (existingSpace === undefined) {
          throw new Error(`Unknown NLE Picture Container ${operation.container} in Composition ${composition.id}.`);
        }
        if (lockedTracks.has(existingSpace.id)) throw new Error(`NLE Picture Space ${existingSpace.name ?? existingSpace.id} is locked.`);
        return commit(operation.kind, [{ kind: "picture-space.remove", id: existingSpace.id }], { container: existingSpace.id });
      }
      case "camera-shot.create": {
        const space = findNlePictureSpace(composition.picture.tracks, operation.space);
        if (space === undefined) {
          throw new Error(`Unknown NLE Picture Space ${operation.space} in Composition ${composition.id}.`);
        }
        if (lockedTracks.has(space.id) || (space.camera !== undefined && lockedTracks.has(space.camera.id))) {
          throw new Error(`NLE Camera Track in Space ${space.name ?? space.id} is locked.`);
        }
        const id = operation.id ?? identity("shot");
        const name = operation.name?.trim();
        if (operation.name !== undefined && (name === undefined || name.length === 0)) {
          throw new Error("NLE Camera Shot name cannot be empty.");
        }
        const rawCamera: NlePictureCameraTransform = {
          x: operation.x,
          y: operation.y,
          z: operation.z,
          ...(operation.targetX === undefined ? {} : { targetX: operation.targetX }),
          ...(operation.targetY === undefined ? {} : { targetY: operation.targetY }),
          ...(operation.targetZ === undefined ? {} : { targetZ: operation.targetZ }),
          ...(operation.fov === undefined ? {} : { fov: operation.fov }),
          ...(operation.near === undefined ? {} : { near: operation.near }),
          ...(operation.far === undefined ? {} : { far: operation.far }),
          ...(operation.roll === undefined ? {} : { roll: operation.roll }),
          ...(operation.rotationX === undefined ? {} : { rotationX: operation.rotationX }),
          ...(operation.rotationY === undefined ? {} : { rotationY: operation.rotationY }),
          ...(operation.rotationZ === undefined ? {} : { rotationZ: operation.rotationZ }),
          ...(operation.parent === undefined ? {} : { parent: operation.parent }),
        };
        assertNlePictureCameraTransform(rawCamera, `NLE Camera Shot ${id}.camera`);
        const item: NlePictureCameraItem = {
          id,
          ...(name === undefined ? {} : { name }),
          kind: "camera",
          start: structuredClone(operation.start),
          duration: structuredClone(operation.duration),
          enabled: operation.enabled ?? true,
          camera: normalizeNleCameraTransform(rawCamera),
        };
        return commit(operation.kind, [{
          kind: "camera-shot.add",
          space: space.id,
          ...(operation.cameraTrackId === undefined ? {} : { cameraTrackId: operation.cameraTrackId }),
          item,
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { item: id, space: space.id });
      }
      case "camera-shot.update": {
        const located = indexNleComposition(composition).cameraItem(operation.item);
        if (located === undefined) {
          throw new Error(`Unknown NLE Camera Shot ${operation.item} in Composition ${composition.id}.`);
        }
        if (lockedTracks.has(located.camera.id)) {
          throw new Error(`NLE Camera Track ${located.camera.name ?? located.camera.id} is locked.`);
        }
        const clone = structuredClone(located.item);
        if (operation.name !== undefined) {
          if (operation.name === null || operation.name.trim().length === 0) delete (clone as { name?: string }).name;
          else (clone as { name?: string }).name = operation.name.trim();
        }
        if (operation.enabled !== undefined) (clone as { enabled: boolean }).enabled = operation.enabled;
        const nextCamera: Record<string, unknown> = { ...structuredClone(clone.camera) };
        for (const key of ["x", "y", "z", "targetX", "targetY", "targetZ", "fov", "near", "far", "roll", "rotationX", "rotationY", "rotationZ", "parent"] as const) {
          const val = operation[key];
          if (val === undefined) continue;
          assertNleFieldNotDriven(clone.animations, key, `NLE Camera Shot ${clone.id}.camera`);
          if (val === null) delete nextCamera[key];
          else nextCamera[key] = val;
        }
        assertNlePictureCameraTransform(nextCamera, `NLE Camera Shot ${clone.id}.camera`);
        (clone as { camera: NlePictureCameraTransform }).camera = normalizeNleCameraTransform(nextCamera);
        return commit(operation.kind, [{ kind: "camera-shot.replace", item: clone }], { item: clone.id });
      }
      case "track.update": {
        const pictureTrack = findNlePictureTrack(composition.picture.tracks, operation.track);
        if (pictureTrack !== undefined) {
          if (lockedTracks.has(pictureTrack.id)) throw new Error(`NLE Track ${pictureTrack.name ?? pictureTrack.id} is locked.`);
          if (operation.gain !== undefined || operation.pan !== undefined || operation.animations !== undefined
            || operation.audioBus !== undefined || operation.sends !== undefined) {
            throw new Error(`NLE Picture Track ${pictureTrack.id} does not support Audio routing or gain.`);
          }
          return commit(operation.kind, [{
            kind: "picture-track.update",
            id: pictureTrack.id,
            ...(operation.name === undefined ? {} : { name: operation.name }),
            ...(operation.enabled === undefined ? {} : { enabled: operation.enabled }),
          }], { track: pictureTrack.id });
        }
        const signalTrack = composition.picture.signals?.find(candidate => candidate.id === operation.track);
        if (signalTrack !== undefined) {
          if (lockedTracks.has(signalTrack.id)) throw new Error(`NLE Track ${signalTrack.name ?? signalTrack.id} is locked.`);
          if (operation.gain !== undefined || operation.pan !== undefined || operation.animations !== undefined
            || operation.audioBus !== undefined || operation.sends !== undefined) {
            throw new Error(`NLE Picture Signal Track ${signalTrack.id} does not support Audio routing or gain.`);
          }
          return commit(operation.kind, [{
            kind: "picture-signal.update",
            id: signalTrack.id,
            ...(operation.name === undefined ? {} : { name: operation.name }),
            ...(operation.enabled === undefined ? {} : { enabled: operation.enabled }),
          }], { track: signalTrack.id });
        }
        const rigTrack = composition.picture.rigs?.find(candidate => candidate.id === operation.track);
        if (rigTrack !== undefined) {
          if (lockedTracks.has(rigTrack.id)) throw new Error(`NLE Track ${rigTrack.name ?? rigTrack.id} is locked.`);
          if (operation.gain !== undefined || operation.pan !== undefined || operation.animations !== undefined
            || operation.audioBus !== undefined || operation.sends !== undefined) {
            throw new Error(`NLE Picture Rig Track ${rigTrack.id} does not support Audio routing or gain.`);
          }
          return commit(operation.kind, [{
            kind: "picture-rig.update",
            id: rigTrack.id,
            ...(operation.name === undefined ? {} : { name: operation.name }),
            ...(operation.enabled === undefined ? {} : { enabled: operation.enabled }),
          }], { track: rigTrack.id });
        }
        const cameraSpace = flattenNlePictureSpaces(composition.picture.tracks).find(space => space.camera?.id === operation.track);
        if (cameraSpace?.camera !== undefined) {
          if (lockedTracks.has(cameraSpace.camera.id)) {
            throw new Error(`NLE Camera Track ${cameraSpace.camera.name ?? cameraSpace.camera.id} is locked.`);
          }
          if (operation.gain !== undefined || operation.pan !== undefined || operation.animations !== undefined
            || operation.audioBus !== undefined || operation.sends !== undefined) {
            throw new Error(`NLE Camera Track ${cameraSpace.camera.id} does not support Audio routing or gain.`);
          }
          const nextCamera = structuredClone(cameraSpace.camera);
          if (operation.name !== undefined) {
            if (operation.name === null || operation.name.trim().length === 0) delete (nextCamera as { name?: string }).name;
            else (nextCamera as { name?: string }).name = operation.name.trim();
          }
          if (operation.enabled !== undefined) (nextCamera as { enabled: boolean }).enabled = operation.enabled;
          return commit(operation.kind, [{
            kind: "picture-space.replace",
            space: { ...structuredClone(cameraSpace), camera: nextCamera },
          }], { track: cameraSpace.camera.id });
        }
        const audioTrack = composition.audio.tracks.find(entry => entry.id === operation.track);
        if (audioTrack === undefined) throw new Error(`Unknown NLE Track ${operation.track} in Composition ${composition.id}.`);
        if (lockedTracks.has(audioTrack.id)) throw new Error(`NLE Track ${audioTrack.name ?? audioTrack.id} is locked.`);
        const effectiveTrackAnims = operation.animations === undefined
          ? audioTrack.animations
          : (operation.animations === null ? undefined : operation.animations);
        if (operation.gain !== undefined) {
          assertNleFieldNotDriven(effectiveTrackAnims, "gain", `NLE Audio Track ${audioTrack.id}`);
        }
        if (operation.pan !== undefined) {
          assertNleFieldNotDriven(effectiveTrackAnims, "pan", `NLE Audio Track ${audioTrack.id}`);
        }
        if (operation.sends !== undefined && operation.sends !== null) {
          for (const send of operation.sends) {
            const existingSend = audioTrack.sends?.find(entry => entry.to === send.to);
            const effectiveSendAnims = send.animations ?? existingSend?.animations;
            if (existingSend !== undefined && send.gain !== existingSend.gain) {
              assertNleFieldNotDriven(effectiveSendAnims, "gain", `NLE Audio Track ${audioTrack.id} send to ${send.to}`);
            }
          }
        }
        return commit(operation.kind, [{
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
      case "track.remove": {
        const pictureTrack = findNlePictureTrack(composition.picture.tracks, operation.track);
        if (pictureTrack !== undefined) {
          if (lockedTracks.has(pictureTrack.id)) throw new Error(`NLE Track ${pictureTrack.name ?? pictureTrack.id} is locked.`);
          return commit(operation.kind, [{ kind: "picture-track.remove", id: pictureTrack.id }], { track: pictureTrack.id });
        }
        const signalTrack = composition.picture.signals?.find(candidate => candidate.id === operation.track);
        if (signalTrack !== undefined) {
          if (lockedTracks.has(signalTrack.id)) throw new Error(`NLE Track ${signalTrack.name ?? signalTrack.id} is locked.`);
          const users = indexNleComposition(composition).signalUsers(signalTrack.id);
          if (users.length > 0) {
            const describe = users.slice(0, 3).map(user =>
              user.kind === "transition"
                ? `transition:${user.transition.id}`
                : user.kind === "picture-stack"
                  ? `stack:${user.stack.id}`
                  : user.kind === "picture-space"
                    ? `space:${user.space.id}`
                    : `item:${user.item.id}`).join(", ");
            throw new Error(`Cannot remove NLE Picture Signal Track ${signalTrack.id}: referenced by ${describe}.`);
          }
          return commit(operation.kind, [{ kind: "picture-signal.remove", id: signalTrack.id }], { track: signalTrack.id });
        }
        const rigTrack = composition.picture.rigs?.find(candidate => candidate.id === operation.track);
        if (rigTrack !== undefined) {
          if (lockedTracks.has(rigTrack.id)) throw new Error(`NLE Track ${rigTrack.name ?? rigTrack.id} is locked.`);
          const users = indexNleComposition(composition).rigUsers(rigTrack.id);
          if (users.length > 0) {
            const describe = users.slice(0, 3).map(user =>
              user.kind === "rig-item"
                ? `rig-item:${user.item.id}`
                : user.kind === "camera-item"
                  ? `camera-shot:${user.item.id}`
                  : user.kind === "picture-stack"
                    ? `stack:${user.stack.id}`
                    : user.kind === "projection"
                      ? user.owner.label
                      : `item:${user.item.id}`).join(", ");
            throw new Error(`Cannot remove NLE Picture Rig Track ${rigTrack.id}: referenced by ${describe}.`);
          }
          return commit(operation.kind, [{ kind: "picture-rig.remove", id: rigTrack.id }], { track: rigTrack.id });
        }
        const audioTrack = composition.audio.tracks.find(entry => entry.id === operation.track);
        if (audioTrack === undefined) throw new Error(`Unknown NLE Track ${operation.track} in Composition ${composition.id}.`);
        if (lockedTracks.has(audioTrack.id)) throw new Error(`NLE Track ${audioTrack.name ?? audioTrack.id} is locked.`);
        return commit(operation.kind, [{ kind: "audio-track.remove", id: audioTrack.id }], { track: audioTrack.id });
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
            ...(operation.colorSpace === undefined || operation.colorSpace === "srgb" ? {} : { colorSpace: operation.colorSpace }),
            ...(operation.displayTransform === undefined || operation.displayTransform === "standard" ? {} : { displayTransform: operation.displayTransform }),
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
        return commit(operation.kind, [{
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
        const canvas = operation.width !== undefined || operation.height !== undefined
          ? {
              width: operation.width ?? targetComp.picture.canvas.width,
              height: operation.height ?? targetComp.picture.canvas.height,
            }
          : undefined;
        return commit(operation.kind, [{
          kind: "composition.update",
          id: targetComp.id,
          ...(name === undefined ? {} : { name }),
          ...(canvas === undefined ? {} : { canvas }),
          ...(operation.colorSpace === undefined ? {} : { colorSpace: operation.colorSpace }),
          ...(operation.displayTransform === undefined ? {} : { displayTransform: operation.displayTransform }),
        }], { composition: targetComp.id });
      }
      case "composition.move": {
        const targetComp = project.compositions.find(entry => entry.id === operation.target);
        if (targetComp === undefined) throw new Error(`Unknown NLE Composition ${operation.target}.`);
        return commit(operation.kind, [{
          kind: "composition.move",
          id: targetComp.id,
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { composition: targetComp.id });
      }
      case "rig-item.create": {
        const rig = composition.picture.rigs?.find(candidate => candidate.id === operation.rig);
        if (rig === undefined) {
          throw new Error(`Unknown NLE Picture Rig Track ${operation.rig} in Composition ${composition.id}.`);
        }
        if (lockedTracks.has(rig.id)) {
          throw new Error(`NLE Picture Rig Track ${rig.name ?? rig.id} is locked.`);
        }
        const id = operation.id ?? identity("xform");
        const name = operation.name?.trim();
        if (operation.name !== undefined && (name === undefined || name.length === 0)) {
          throw new Error("NLE Rig Item name cannot be empty.");
        }
        const rawTransform = {
          x: operation.x ?? 0,
          y: operation.y ?? 0,
          ...(operation.z === undefined ? {} : { z: operation.z }),
          ...(operation.scaleX === undefined ? {} : { scaleX: operation.scaleX }),
          ...(operation.scaleY === undefined ? {} : { scaleY: operation.scaleY }),
          ...(operation.scaleZ === undefined ? {} : { scaleZ: operation.scaleZ }),
          ...(operation.rotationX === undefined ? {} : { rotationX: operation.rotationX }),
          ...(operation.rotationY === undefined ? {} : { rotationY: operation.rotationY }),
          ...(operation.rotationZ === undefined ? {} : { rotationZ: operation.rotationZ }),
          ...(operation.anchorX === undefined ? {} : { anchorX: operation.anchorX }),
          ...(operation.anchorY === undefined ? {} : { anchorY: operation.anchorY }),
          ...(operation.parent === undefined ? {} : { parent: operation.parent }),
        };
        assertNleRigTransform(rawTransform, `NLE Rig Item ${id}.transform`);
        const item: NlePictureRigItem = {
          id,
          ...(name === undefined ? {} : { name }),
          kind: "rig",
          start: structuredClone(operation.start),
          duration: structuredClone(operation.duration),
          enabled: operation.enabled ?? true,
          transform: normalizeNleRigTransform(rawTransform),
        };
        return commit(operation.kind, [{
          kind: "rig-item.add",
          rig: rig.id,
          item,
          ...(operation.before === undefined ? {} : { before: operation.before }),
        }], { item: id, rig: rig.id });
      }
      case "rig-item.update": {
        const located = indexNleComposition(composition).rigItem(operation.item);
        if (located === undefined) {
          throw new Error(`Unknown NLE Rig Item ${operation.item} in Composition ${composition.id}.`);
        }
        if (lockedTracks.has(located.rig.id)) {
          throw new Error(`NLE Picture Rig Track ${located.rig.name ?? located.rig.id} is locked.`);
        }
        const clone = structuredClone(located.item);
        if (operation.name !== undefined) {
          if (operation.name === null || operation.name.trim().length === 0) delete (clone as { name?: string }).name;
          else (clone as { name?: string }).name = operation.name.trim();
        }
        if (operation.enabled !== undefined) (clone as { enabled: boolean }).enabled = operation.enabled;
        const nextTransform: Record<string, unknown> = { ...structuredClone(clone.transform) };
        for (const key of ["x", "y", "z", "scaleX", "scaleY", "scaleZ", "rotationX", "rotationY", "rotationZ", "anchorX", "anchorY", "parent"] as const) {
          const val = operation[key];
          if (val === undefined) continue;
          assertNleFieldNotDriven(clone.animations, key, `NLE Rig Item ${clone.id}.transform`);
          if (val === null) delete nextTransform[key];
          else nextTransform[key] = val;
        }
        assertNleRigTransform(nextTransform, `NLE Rig Item ${clone.id}.transform`);
        (clone as { transform: NlePictureRigItem["transform"] }).transform = normalizeNleRigTransform(nextTransform);
        return commit(operation.kind, [{ kind: "rig-item.replace", item: clone }], { item: clone.id });
      }
      case "composition.remove": {
        const targetComp = project.compositions.find(entry => entry.id === operation.target);
        if (targetComp === undefined) throw new Error(`Unknown NLE Composition ${operation.target}.`);
        const users = indexNleProject(project).compositionUsers(targetComp.id);
        if (users.length > 0) {
          const describe = users.slice(0, 3).map(user =>
            user.kind === "transition"
              ? `${user.composition.id}:transition:${user.transition.id}`
              : user.kind === "picture-stack"
                ? `${user.composition.id}:stack:${user.stack.id}`
                : user.kind === "picture-space"
                  ? `${user.composition.id}:space:${user.space.id}`
                  : `${user.composition.id}:item:${user.item.id}`).join(", ");
          throw new Error(`Cannot remove NLE Composition ${targetComp.id}: referenced by ${describe}.`);
        }
        return commit(operation.kind, [{ kind: "composition.remove", id: targetComp.id }], { composition: targetComp.id });
      }
      case "group.link": {
        const id = operation.id ?? identity("group");
        return commit(operation.kind, [{ kind: "group.link", composition: composition.id, group: { id, items: operation.items } }], { group: id });
      }
      case "group.unlink": {
        if (operation.items === undefined || operation.items.length === 0) {
          return commit(operation.kind, [{ kind: "group.remove", composition: composition.id, id: operation.group }], { group: operation.group });
        }
        return commit(operation.kind, [{ kind: "group.unlink", composition: composition.id, id: operation.group, items: operation.items }], { group: operation.group });
      }
      case "parameter-record.create": {
        const id = operation.id ?? identity("parameter");
        const assets = await resolveAssetSeeds(operation.assets);
        const record = {
          id,
          name: operation.name.trim(),
          ...(operation.target === undefined ? {} : { target: operation.target }),
          component: structuredClone(operation.component),
          group: operation.group,
          parameters: structuredClone(operation.parameters ?? {}),
          ...(assets === undefined ? {} : { assets }),
        };
        return commit(operation.kind, [{ kind: "parameter-record.add", record }], { record: id });
      }
      case "parameter-record.update": {
        const existing = (project.parameterRecords ?? []).find(rec => rec.id === operation.record);
        if (existing === undefined) throw new Error(`Unknown NLE parameter record ${operation.record}.`);
        const commands: NleCommand[] = [];
        if (operation.name !== undefined) {
          const trimmed = operation.name.trim();
          if (trimmed.length === 0) throw new Error("NLE parameter record name cannot be empty.");
          commands.push({ kind: "parameter-record.rename", id: existing.id, name: trimmed });
        }
        const resolvedAssetPatch = await resolveAssetPatch(operation.assets);
        if (operation.parameters !== undefined || resolvedAssetPatch !== undefined) {
          let nextAssets: Record<string, NleAssetReference> | null | undefined;
          if (resolvedAssetPatch !== undefined) {
            const base: Record<string, NleAssetReference> = operation.merge === false ? {} : { ...(existing.assets ?? {}) };
            for (const [slot, ref] of Object.entries(resolvedAssetPatch)) {
              if (ref === null) delete base[slot];
              else base[slot] = ref;
            }
            nextAssets = Object.keys(base).length > 0 ? base : null;
          }
          const nextParameters = operation.parameters === undefined
            ? undefined
            : operation.merge === false
              ? structuredClone(operation.parameters)
              : mergeParameterPatch(existing.parameters, operation.parameters);
          commands.push({
            kind: "parameter-record.update",
            id: existing.id,
            ...(nextParameters === undefined ? {} : { parameters: nextParameters }),
            ...(nextAssets === undefined ? {} : { assets: nextAssets }),
          });
        }
        return commit(operation.kind, commands, { record: existing.id });
      }
      case "parameter-record.remove": {
        const existing = (project.parameterRecords ?? []).find(rec => rec.id === operation.record);
        if (existing === undefined) throw new Error(`Unknown NLE parameter record ${operation.record}.`);
        return commit(operation.kind, [{ kind: "parameter-record.remove", id: existing.id }], { record: existing.id });
      }
      case "timeline.drop": {
        const plan = planTimelineDrop(context, operation);
        return commit(operation.kind, plan.commands, { track: plan.anchorTrack });
      }
      case "timeline.track-reorder":
        return commit(operation.kind, planTimelineTrackReorder(composition, lockedTracks, operation.track, operation.before), { track: operation.track });
      case "timeline.slip":
      case "timeline.retime":
      case "timeline.speed-curve": {
        const plan = await this.#planSourceEdit(context, operation);
        return commit(operation.kind, plan.commands, { count: plan.count });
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
          return commit(operation.kind, [...preparation, ...plan.commands], { count: plan.count });
        }
        const roll = plan.commands.find(command => command.kind === "item.roll");
        if (roll !== undefined) {
          const index = indexNleComposition(composition);
          const leftLoc = index.item(roll.left);
          const rightLoc = index.item(roll.right);
          if (leftLoc === undefined || rightLoc === undefined) {
            return commit(operation.kind, plan.commands, { count: plan.count });
          }
          const catalog = await this.#project.assets.observe();
          const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
          const commands = prepareRoll(leftLoc.item, rightLoc.item,
            roll.at, item => this.#trimSource(project, item, entries));
          return commit(operation.kind, commands, { count: plan.count });
        }
        const trims = plan.commands.filter(command => command.kind === "item.ripple-trim");
        if (trims.length > 0) {
          const catalog = await this.#project.assets.observe();
          const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
          const index = indexNleProject(project);
          const preparation = trims.flatMap(({ id, edge, at }) => {
            const located = index.item(id);
            if (located === undefined) return [];
            const prepare = planTrimEdge(located.item, edge, at, this.#trimSource(project, located.item, entries));
            return prepare === undefined ? [] : [prepare];
          });
          return commit(operation.kind, [...preparation, ...plan.commands], { count: plan.count });
        }
        return commit(operation.kind, plan.commands, { count: plan.count });
      }
      case "clipboard.copy":
      case "clipboard.cut": {
        const clipboard = captureStudioClipboard(project, composition, operation.items);
        const commands = operation.kind === "clipboard.cut"
          ? planTimelineEdit(context, { ...operation, kind: "timeline.remove" }).commands
          : [];
        const receipt = await commit(operation.kind, commands, { count: clipboard.count });
        this.#clipboard = clipboard;
        return this.#clipboardChanged(receipt);
      }
      case "clipboard.paste": {
        if (this.#clipboard === undefined) throw new Error("NLE Studio clipboard is empty.");
        const plan = planStudioPaste(this.#clipboard, project, composition, lockedTracks, operation.at);
        return commit(operation.kind, plan.commands, { item: plan.items[0]!, count: plan.items.length });
      }
      case "media.drop": {
        const plan = await this.#planMediaDrop(project, composition, operation);
        return commit(operation.kind, plan.commands, plan.result);
      }
      case "media.place-on-new-tracks": {
        const catalog = await this.#project.assets.observe();
        const sources = await Promise.all(operation.media.map(media => this.#resolveMediaBinding(media, catalog)));
        const { commands, item, count } = planMediaOnNewTracks(project, composition, sources, operation.at);
        return commit(operation.kind, commands, { item, count });
      }
      case "media.materialize": {
        const { asset, interpretation } = await this.#resolveMediaBinding(operation.media);
        const at = operation.at;
        const sourceStart = operation.sourceStart ?? exactTemporalZero();
        if (operation.sourceStart !== undefined) {
          assertExactTemporalValue(sourceStart, "NLE Media sourceStart");
          if (compareExactTemporalValues(sourceStart, exactTemporalZero()) < 0) {
            throw new Error(`NLE Media ${operation.media} sourceStart cannot be negative.`);
          }
          if (interpretation.domain === undefined) {
            throw new Error(`Constant NLE Media ${operation.media} does not support sourceStart.`);
          }
          if (compareExactTemporalValues(sourceStart, interpretation.domain.duration) >= 0) {
            throw new Error(`NLE Media ${operation.media} sourceStart reaches or exceeds source duration.`);
          }
        }
        const remaining = interpretation.domain === undefined
          ? undefined
          : subtractExactTemporalValues(interpretation.domain.duration, sourceStart);
        const length = duration ?? remaining ?? defaultMediaPlacementDuration(project, interpretation);
        if (remaining !== undefined && compareExactTemporalValues(length, remaining) > 0) {
          throw new Error(`NLE Studio placement duration exceeds remaining duration of Project Media ${operation.media}.`);
        }
        const explicitTrackId = operation.track ?? ("target" in operation && operation.target && typeof operation.target === "object" && "track" in operation.target && typeof operation.target.track === "string" ? operation.target.track : undefined);
        const explicitMedium: "picture" | "audio" | undefined = explicitTrackId === undefined
          ? undefined
          : (findNlePictureTrack(composition.picture.tracks, explicitTrackId) !== undefined
            || composition.picture.signals?.some(entry => entry.id === explicitTrackId) === true)
            ? "picture"
            : composition.audio.tracks.some(entry => entry.id === explicitTrackId)
              ? "audio"
              : undefined;
        const requestedMedium = operation.medium ?? "both";
        if (explicitMedium !== undefined && requestedMedium !== "both" && requestedMedium !== explicitMedium) {
          throw new Error(`NLE Media ${operation.media} medium "${requestedMedium}" conflicts with Track ${explicitTrackId} (${explicitMedium}).`);
        }
        const medium: "picture" | "audio" = explicitMedium
          ?? (requestedMedium === "audio"
            ? "audio"
            : requestedMedium === "picture"
              ? "picture"
              : interpretation.picture === undefined ? "audio" : "picture");
        if (medium === "audio" && (operation.posterize !== undefined || operation.reconstruction !== undefined)) {
          throw new Error(`NLE Audio Media ${operation.media} does not support posterize or reconstruction.`);
        }
        if (operation.reconstruction !== undefined && interpretation.domain === undefined) {
          throw new Error(`Constant NLE Media ${operation.media} does not support frame reconstruction.`);
        }
        const placement = placePresent(operation, medium, at, length);
        const item = operation.id ?? identity("media");
        const hasPicturePlacement = medium === "picture" && (operation.frame !== undefined || operation.transform !== undefined);
        const materialization = createMediaAssetMaterialization(placement.project, {
          itemId: item, asset, interpretation, track: placement.track, at, duration: length,
          ...(operation.sourceStart === undefined ? {} : { sourceStart }),
          ...(medium === "picture" && operation.posterize !== undefined ? { posterize: operation.posterize } : {}),
          ...(medium === "picture" && operation.reconstruction !== undefined ? {
            reconstruction: {
              using: structuredClone(operation.reconstruction.using),
              parameters: structuredClone(operation.reconstruction.parameters ?? {}),
            },
          } : {}),
          ...(medium === "audio" && operation.audioStream !== undefined ? { audioStream: operation.audioStream } : {}),
          ...(hasPicturePlacement ? {
            picture: {
              ...(operation.frame === undefined ? {} : { frame: operation.frame }),
              ...(operation.transform === undefined ? {} : { transform: operation.transform }),
            },
          } : {}),
        });
        const commands: NleCommand[] = [...placement.commands, ...materialization.commands];
        let audioItem: string | undefined;
        let audioTrack: string | undefined;
        let groupId: string | undefined;
        if (medium === "picture" && interpretation.audio !== undefined && explicitTrackId === undefined && requestedMedium === "both") {
          const afterPicture = applyNleTransaction(project, { commands });
          const nextComposition = afterPicture.compositions.find(entry => entry.id === composition.id)!;
          const audioPlacement = allocateTimelinePlacement(
            { project: afterPicture, composition: nextComposition, lockedTracks },
            { medium: "audio", target: undefined, start: at, duration: length },
          );
          audioItem = operation.audioId ?? identity("media");
          audioTrack = audioPlacement.track;
          groupId = operation.groupId ?? identity("group");
          const audioMaterialization = createMediaAssetMaterialization(audioPlacement.project, {
            itemId: audioItem, asset, interpretation, track: audioPlacement.track, at, duration: length,
            ...(operation.sourceStart === undefined ? {} : { sourceStart }),
            ...(operation.audioStream === undefined ? {} : { audioStream: operation.audioStream }),
          });
          commands.push(
            ...audioPlacement.commands,
            ...audioMaterialization.commands,
            { kind: "group.add", composition: composition.id, group: { id: groupId, items: [item, audioItem] } },
          );
        }
        return commit(operation.kind, commands, {
          item,
          track: placement.track,
          ...(audioItem === undefined ? {} : { audioItem, audioTrack: audioTrack! }),
          ...(groupId === undefined ? {} : { group: groupId }),
        });
      }
      case "media.freeze": {
        const plan = await this.#planMediaFreeze(project, composition, operation);
        return commit(operation.kind, plan.commands, plan.result);
      }
      case "component.materialize": {
        const offering = this.#packages.component(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Component offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const at = operation.at;
        const length = duration ?? offering.value.duration;
        const placement = placePresent(operation, "picture", at, length, offering.timeline);
        const item = operation.id ?? identity("component");
        const offeringPlacement = typeof offering.value.placement === "function"
          ? offering.value.placement(structuredClone(composition.picture.canvas))
          : offering.value.placement;
        if (offeringPlacement !== undefined || typeof offering.value.placement === "function") {
          assertNlePicturePlacement(offeringPlacement, `Component offering ${offering.package}#${offering.id} placement`);
        }
        const frame = operation.frame ?? offeringPlacement?.frame;
        const transform = operation.transform !== undefined
          ? operation.transform
          : operation.frame === undefined
            ? offeringPlacement?.transform
            : undefined;
        if (frame !== undefined) assertNlePictureFrame(frame, `Component ${item} frame`);
        if (transform !== undefined) assertNlePictureTransform(transform, `Component ${item} transform`);
        const resolvedParams = resolveMaterializedParameters(
          "component",
          offering.value.component,
          `NLE Component ${item}`,
          offering.value.parameters,
          operation.parameters,
          operation.parameterRefs,
          operation.replaceParameters,
        );
        const assets = await resolveMaterializedAssets(
          "component",
          offering.value.component,
          offering.package,
          offering.value.assets,
          operation.assets,
          resolvedParams.parameterRefs,
        );
        const pictureInputs = await resolvePictureInputsSeeds(operation.pictureInputs, length);
        const creation = {
          id: item, track: placement.track,
          ...(operation.name === undefined ? {} : { name: operation.name }),
          component: offering.value.component,
          parameters: resolvedParams.parameters,
          ...(resolvedParams.parameterRefs === undefined ? {} : { parameterRefs: resolvedParams.parameterRefs }),
          ...(assets === undefined ? {} : { assets }),
          ...(pictureInputs === undefined ? {} : { pictureInputs }),
          at, duration: length,
          ...(operation.sourceTime === undefined ? {} : { sourceTime: operation.sourceTime }),
          ...(operation.sourceSize === undefined ? {} : { sourceSize: operation.sourceSize }),
          ...(operation.sourceDuration === undefined ? {} : { sourceDuration: operation.sourceDuration }),
          ...(frame === undefined ? {} : { frame }),
          ...(transform === undefined ? {} : { transform }),
        };
        const materialization = createComponentMaterialization(placement.project, creation);
        return commit(operation.kind, [...placement.commands, ...materialization.commands], { item, track: placement.track });
      }
      case "adjust.materialize": {
        const offering = this.#packages.process(operation.package, operation.offering);
        if (offering === undefined || offering.medium !== "picture" || !offering.scopes.includes("adjust")) {
          throw new Error(`NLE Studio Process offering ${operation.package}#${operation.offering} is not selected or does not support Adjust placement.`);
        }
        const start = operation.at;
        const length = duration ?? offering.duration ?? { ticks: "5", timeBase: { numerator: 1, denominator: 1 } };
        const target = operation.target ?? (operation.track === undefined ? undefined : { track: operation.track });
        const placement = allocateTimelinePlacement(context, {
          medium: "picture", target,
          start, duration: length, adjust: true,
        });
        const item = operation.id ?? identity("adjust");
        const resolvedParams = resolveMaterializedParameters(
          "operator",
          offering.operator,
          `NLE Adjust ${item}`,
          offering.parameters,
          operation.parameters,
          operation.parameterRefs,
          operation.replaceParameters,
        );
        const assets = await resolveMaterializedAssets(
          "operator",
          offering.operator,
          operation.package,
          offering.assets,
          operation.assets,
          resolvedParams.parameterRefs,
        );
        const pictureInputs = await resolvePictureInputsSeeds(operation.pictureInputs, length);
        const resolvedMask = await resolveEffectMaskInput(operation.mask, length);
        const materialization = createAdjustMaterialization(placement.project, {
          id: item, track: placement.track, at: start, duration: length,
          ...(operation.name === undefined ? {} : { name: operation.name }),
          ...(operation.processId === undefined ? {} : { processId: operation.processId }),
          operator: offering.operator,
          parameters: resolvedParams.parameters,
          ...(resolvedParams.parameterRefs === undefined ? {} : { parameterRefs: resolvedParams.parameterRefs }),
          ...(assets === undefined ? {} : { assets }),
          ...(pictureInputs === undefined ? {} : { pictureInputs }),
          ...(operation.opacity === undefined ? {} : { opacity: operation.opacity }),
          ...(operation.blendMode === undefined ? {} : { blendMode: operation.blendMode }),
          ...(resolvedMask === undefined || resolvedMask === null ? {} : { mask: resolvedMask }),
          ...(operation.controlTime === undefined ? {} : { controlTime: operation.controlTime }),
        });
        return commit(operation.kind, [...placement.commands, ...materialization.commands], { item, track: placement.track });
      }
      case "process.materialize": {
        const offering = this.#packages.process(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Process offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const { medium, operator, parameters: baseParameters, timing } = offering;
        const resolvedParams = resolveMaterializedParameters(
          "operator",
          operator,
          `NLE Process ${operation.offering}`,
          baseParameters,
          operation.parameters,
          operation.parameterRefs,
          operation.replaceParameters,
        );
        const assets = await resolveMaterializedAssets(
          "operator",
          operator,
          operation.package,
          offering.assets,
          operation.assets,
          resolvedParams.parameterRefs,
        );
        const target = operation.target;
        if (target.kind === "items") {
          if (operation.busInputs !== undefined) {
            throw new Error(`NLE Item Process ${operation.offering} does not support busInputs.`);
          }
          const { items } = target;
          const { before } = operation;
          if (items.length === 0 || new Set(items).size !== items.length || (before !== undefined && items.length !== 1)) {
            throw new Error("NLE Studio Process requires distinct target Items and one target for an insertion anchor.");
          }
          const index = indexNleComposition(composition);
          const commands = await Promise.all(items.map(async (id, idx): Promise<NleCommand> => {
            const located = index.item(id);
            const matchesMedium = located !== undefined
              && (medium === "picture" ? (located.medium === "picture" || located.medium === "signal") : located.medium === "audio");
            if (!matchesMedium || (medium === "audio" && located.item.kind !== "present")) {
              throw new Error(`NLE Studio Process ${operation.offering} requires Item ${id} to be a ${medium === "picture" ? "Picture Item" : "Present with audio"} in ${composition.id}.`);
            }
            if (located.item.kind === "present" && !offering.scopes.includes("item")) {
              throw new Error(`NLE Studio Process ${operation.package}#${operation.offering} cannot be applied to Present Item ${id}.`);
            }
            if (located.item.kind === "adjust" && !offering.scopes.includes("adjust")) {
              throw new Error(`NLE Studio Process ${operation.package}#${operation.offering} cannot be applied to Adjust Item ${id}.`);
            }
            const { item, track } = located;
            if (lockedTracks.has(track.id)) throw new Error(`NLE Studio Item ${id} is on locked Track ${track.name ?? track.id}.`);
            const procId = operation.id === undefined ? identity("process") : (items.length === 1 ? operation.id : `${operation.id}-${idx + 1}`);
            const scopeDuration = operation.activeRange === undefined
              ? item.duration
              : subtractExactTemporalValues(operation.activeRange.end, operation.activeRange.start);
            const controlTime = operation.controlTime ?? timing ?? nleLinearTimeMapping(scopeDuration);
            if (medium === "picture") {
              const pictureInputs = await resolvePictureInputsSeeds(operation.pictureInputs, scopeDuration);
              const resolvedMask = await resolveEffectMaskInput(operation.mask, scopeDuration);
              const process: NlePictureProcess = {
                id: procId, operator, parameters: resolvedParams.parameters, enabled: true,
                ...(resolvedParams.parameterRefs === undefined ? {} : { parameterRefs: resolvedParams.parameterRefs }),
                ...(assets === undefined ? {} : { assets }),
                ...(pictureInputs === undefined ? {} : { pictureInputs }),
                ...(resolvedMask === undefined || resolvedMask === null ? {} : { mask: resolvedMask }),
                ...(operation.activeRange === undefined ? {} : { activeRange: operation.activeRange }),
                controlTime,
              };
              return { kind: "picture-process.add", item: id, process, ...(before === undefined ? {} : { before }) };
            }
            if (operation.mask !== undefined) {
              throw new Error(`NLE Audio Process ${operation.offering} does not support a Picture mask.`);
            }
            if (operation.pictureInputs !== undefined) {
              throw new Error(`NLE Audio Process ${operation.offering} does not support Picture inputs.`);
            }
            const process: NleAudioItemProcess = {
              id: procId, operator, parameters: resolvedParams.parameters, enabled: true,
              ...(resolvedParams.parameterRefs === undefined ? {} : { parameterRefs: resolvedParams.parameterRefs }),
              ...(assets === undefined ? {} : { assets }),
              ...(operation.activeRange === undefined ? {} : { activeRange: operation.activeRange }),
              controlTime,
            };
            return { kind: "audio-item-process.add", item: id, process, ...(before === undefined ? {} : { before }) };
          }));
          const first = commands[0]!;
          const firstProcessId = first.kind === "picture-process.add" || first.kind === "audio-item-process.add" ? first.process.id : "";
          return commit(operation.kind, commands, { count: commands.length,
            ...(commands.length === 1 ? { item: items[0]!, process: firstProcessId } : {}) });
        }
        if (target.kind === "stack") {
          if (medium !== "picture" || !offering.scopes.includes("item")) {
            throw new Error(`NLE Studio Process ${operation.package}#${operation.offering} cannot be applied to a Picture Stack.`);
          }
          if (operation.busInputs !== undefined) {
            throw new Error(`NLE Picture Stack Process ${operation.offering} does not support busInputs.`);
          }
          const existing = findNlePictureStack(composition.picture.tracks, target.stack);
          if (existing === undefined) {
            throw new Error(`Unknown NLE Picture Stack ${target.stack} in Composition ${composition.id}.`);
          }
          if (lockedTracks.has(existing.id)) {
            throw new Error(`NLE Picture Stack ${existing.name ?? existing.id} is locked.`);
          }
          if (!existing.isolate) {
            throw new Error(`Non-isolated NLE Picture Stack ${existing.id} cannot carry processes.`);
          }
          const effectiveControlTime = operation.controlTime ?? timing;
          if (effectiveControlTime !== undefined && "edge" in effectiveControlTime && operation.activeRange === undefined) {
            throw new Error(`NLE Picture Stack Process ${operation.offering} cannot use edge-anchored controlTime without an activeRange.`);
          }
          const processId = operation.id ?? identity("process");
          const compDuration = nleCompositionDuration(project, composition);
          const scopeDuration = operation.activeRange !== undefined
            ? subtractExactTemporalValues(operation.activeRange.end, operation.activeRange.start)
            : (compareExactTemporalValues(compDuration, exactTemporalZero()) > 0 ? compDuration : frameTime(1));
          const pictureInputs = await resolvePictureInputsSeeds(operation.pictureInputs, scopeDuration);
          const resolvedMask = await resolveEffectMaskInput(operation.mask, scopeDuration);
          const newProcess: NlePictureProcess = {
            id: processId,
            operator,
            parameters: resolvedParams.parameters,
            enabled: true,
            ...(resolvedParams.parameterRefs === undefined ? {} : { parameterRefs: resolvedParams.parameterRefs }),
            ...(assets === undefined ? {} : { assets }),
            ...(pictureInputs === undefined ? {} : { pictureInputs }),
            ...(resolvedMask === undefined || resolvedMask === null ? {} : { mask: resolvedMask }),
            ...(operation.activeRange === undefined ? {} : { activeRange: operation.activeRange }),
            ...(operation.controlTime === undefined ? {} : { controlTime: operation.controlTime }),
          };
          const current = [...(existing.processes ?? [])];
          if (operation.before === undefined) {
            current.push(newProcess);
          } else {
            const index = current.findIndex(entry => entry.id === operation.before);
            if (index < 0) throw new Error(`Unknown NLE Stack Process anchor ${operation.before}.`);
            current.splice(index, 0, newProcess);
          }
          return commit(operation.kind, [{
            kind: "picture-stack.replace",
            stack: { ...existing, processes: current },
          }], { stack: existing.id, process: processId });
        }
        if (target.kind === "audio-track") {
          if (medium !== "audio" || !offering.scopes.includes("track")) {
            throw new Error(`NLE Studio Process ${operation.package}#${operation.offering} cannot be applied to an Audio Track.`);
          }
          if (operation.mask !== undefined || operation.pictureInputs !== undefined || operation.busInputs !== undefined) {
            throw new Error(`NLE Audio Track Process ${operation.offering} does not support mask, pictureInputs, or busInputs.`);
          }
          const track = composition.audio.tracks.find(entry => entry.id === target.track);
          if (track === undefined) {
            throw new Error(`NLE Studio Track ${target.track} is not an Audio Track in ${composition.id}.`);
          }
          if (lockedTracks.has(track.id)) {
            throw new Error(`NLE Studio Track ${track.name ?? track.id} is locked.`);
          }
          const processId = operation.id ?? identity("process");
          const newProcess: NleAudioTrackProcess = {
            id: processId,
            operator,
            parameters: resolvedParams.parameters,
            enabled: true,
            ...(resolvedParams.parameterRefs === undefined ? {} : { parameterRefs: resolvedParams.parameterRefs }),
            ...(assets === undefined ? {} : { assets }),
            ...(operation.activeRange === undefined ? {} : { activeRange: operation.activeRange }),
            ...(operation.controlTime === undefined ? {} : { controlTime: operation.controlTime }),
          };
          return commit(operation.kind, [{
            kind: "audio-track-process.add",
            track: track.id,
            process: newProcess,
            ...(operation.before === undefined ? {} : { before: operation.before }),
          }], { track: track.id, process: processId });
        }
        if (medium !== "audio" || !offering.scopes.includes("bus")) {
          throw new Error(`NLE Studio Process ${operation.package}#${operation.offering} cannot be applied to an Audio Bus.`);
        }
        if (operation.mask !== undefined || operation.pictureInputs !== undefined) {
          throw new Error(`NLE Audio Bus Process ${operation.offering} does not support mask or pictureInputs.`);
        }
        const existingBus = composition.audio.buses.find(candidate => candidate.id === target.bus);
        if (existingBus === undefined && target.bus !== defaultNleAudioBusId) {
          throw new Error(`Unknown NLE Audio Bus ${target.bus} in Composition ${composition.id}.`);
        }
        const processId = operation.id ?? identity("process");
        const newProcess: NleAudioBusProcess = {
          id: processId,
          operator,
          parameters: resolvedParams.parameters,
          enabled: true,
          ...(resolvedParams.parameterRefs === undefined ? {} : { parameterRefs: resolvedParams.parameterRefs }),
          ...(assets === undefined ? {} : { assets }),
          ...(operation.busInputs === undefined || Object.keys(operation.busInputs).length === 0 ? {} : { busInputs: structuredClone(operation.busInputs) }),
          ...(operation.activeRange === undefined ? {} : { activeRange: operation.activeRange }),
          ...(operation.controlTime === undefined ? {} : { controlTime: operation.controlTime }),
        };
        const base: NleAudioBus = existingBus ?? { id: defaultNleAudioBusId, name: "Master", enabled: true };
        const current = [...(base.processes ?? [])];
        if (operation.before === undefined) {
          current.push(newProcess);
        } else {
          const index = current.findIndex(entry => entry.id === operation.before);
          if (index < 0) throw new Error(`Unknown NLE Bus Process anchor ${operation.before}.`);
          current.splice(index, 0, newProcess);
        }
        const nextBus: NleAudioBus = { ...base, processes: current };
        if (existingBus === undefined) {
          const first = composition.audio.buses[0]?.id;
          return commit(operation.kind, [{
            kind: "audio-bus.add", composition: composition.id, bus: nextBus,
            ...(first === undefined ? {} : { before: first }),
          }], { bus: nextBus.id, process: processId });
        }
        return commit(operation.kind, [{ kind: "audio-bus.replace", composition: composition.id, bus: nextBus }], { bus: nextBus.id, process: processId });
      }
      case "process.timing": {
        const located = indexNleComposition(composition).item(operation.item);
        if (located !== undefined && lockedTracks.has(located.track.id)) {
          throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
        }
        const result = { item: operation.item, process: operation.process };
        if (operation.medium === "picture") {
          const item = (located?.medium === "picture" || located?.medium === "signal") ? located.item : undefined;
          const processes = item === undefined ? undefined : (item.kind === "adjust" ? item.processes : item.picture.processes);
          const process = processes?.find(entry => entry.id === operation.process);
          if (item === undefined || process === undefined) {
            throw new Error(`NLE Item ${operation.item} has no picture Process ${operation.process}.`);
          }
          const scopeDuration = process.activeRange === undefined
            ? item.duration
            : subtractExactTemporalValues(process.activeRange.end, process.activeRange.start);
          const timing = process.controlTime;
          if (operation.edge === "mapping") {
            if (timing === undefined || "pieces" in timing) return commit(operation.kind, [], result);
            return commit(operation.kind, [{ kind: "picture-process.retime", item: operation.item, id: process.id,
              controlTime: { ...resolveNleProcessTime(timing, scopeDuration), controlDuration: timing.controlDuration },
            }], result);
          }
          const controlDuration = nleProcessControlDuration(timing, scopeDuration);
          return commit(operation.kind, [{ kind: "picture-process.retime", item: operation.item, id: process.id, controlTime: {
            edge: operation.edge, controlDuration,
            duration: duration ?? (timing !== undefined && "edge" in timing ? timing.duration : controlDuration),
          } }], result);
        }
        const item = located?.medium === "audio" ? located.item : undefined;
        const process = item?.processes?.find(entry => entry.id === operation.process);
        if (item === undefined || process === undefined) {
          throw new Error(`NLE Item ${operation.item} has no audio Process ${operation.process}.`);
        }
        const scopeDuration = process.activeRange === undefined
          ? item.duration
          : subtractExactTemporalValues(process.activeRange.end, process.activeRange.start);
        const timing = process.controlTime;
        if (operation.edge === "mapping") {
          if (timing === undefined || "pieces" in timing) return commit(operation.kind, [], result);
          return commit(operation.kind, [{ kind: "audio-item-process.retime", item: operation.item, id: process.id,
            controlTime: { ...resolveNleProcessTime(timing, scopeDuration), controlDuration: timing.controlDuration },
          }], result);
        }
        const controlDuration = nleProcessControlDuration(timing, scopeDuration);
        return commit(operation.kind, [{ kind: "audio-item-process.retime", item: operation.item, id: process.id, controlTime: {
          edge: operation.edge, controlDuration,
          duration: duration ?? (timing !== undefined && "edge" in timing ? timing.duration : controlDuration),
        } }], result);
      }
      case "process.move":
      case "process.update":
      case "process.remove": {
        const target = operation.target;
        if (target.kind === "item") {
          const located = indexNleComposition(composition).item(target.item);
          if (located !== undefined && lockedTracks.has(located.track.id)) {
            throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
          }
          const result = { item: target.item, process: operation.process };
          if (target.medium === "picture") {
            const item = (located?.medium === "picture" || located?.medium === "signal") ? located.item : undefined;
            const processes = item === undefined ? undefined : (item.kind === "adjust" ? item.processes : item.picture.processes);
            const process = processes?.find(entry => entry.id === operation.process);
            if (item === undefined || process === undefined) {
              throw new Error(`NLE Item ${target.item} has no picture Process ${operation.process}.`);
            }
            if (operation.kind === "process.update") {
              if (operation.busInputs !== undefined) throw new Error(`NLE Picture Process ${process.id} does not support busInputs.`);
              const updated = await applyProcessUpdate(process, operation, item.duration);
              return commit(operation.kind, [{ kind: "picture-process.replace", item: target.item, process: updated }], result);
            }
            if (operation.kind === "process.remove") return commit(operation.kind, [{ kind: "picture-process.remove", item: target.item, id: process.id }], result);
            return commit(operation.kind, operation.before === process.id ? [] : [{
              kind: "picture-process.move", item: target.item, id: process.id, ...(operation.before === undefined ? {} : { before: operation.before }),
            }], result);
          }
          const item = located?.medium === "audio" ? located.item : undefined;
          const process = item?.processes?.find(entry => entry.id === operation.process);
          if (item === undefined || process === undefined) {
            throw new Error(`NLE Item ${target.item} has no audio Process ${operation.process}.`);
          }
          if (operation.kind === "process.update") {
            if (operation.mask !== undefined) throw new Error(`NLE Audio Process ${process.id} does not support a Picture mask.`);
            if (operation.pictureInputs !== undefined) throw new Error(`NLE Audio Process ${process.id} does not support Picture inputs.`);
            if (operation.busInputs !== undefined) throw new Error(`NLE Audio Item Process ${process.id} does not support busInputs.`);
            const updated = await applyProcessUpdate(process, operation);
            return commit(operation.kind, [{ kind: "audio-item-process.replace", item: target.item, process: updated }], result);
          }
          if (operation.kind === "process.remove") return commit(operation.kind, [{ kind: "audio-item-process.remove", item: target.item, id: process.id }], result);
          return commit(operation.kind, operation.before === process.id ? [] : [{
            kind: "audio-item-process.move", item: target.item, id: process.id, ...(operation.before === undefined ? {} : { before: operation.before }),
          }], result);
        }
        if (target.kind === "stack") {
          const stack = findNlePictureStack(composition.picture.tracks, target.stack);
          if (stack === undefined || !stack.isolate) {
            throw new Error(`Unknown isolated NLE Picture Stack ${target.stack} in Composition ${composition.id}.`);
          }
          if (lockedTracks.has(stack.id)) {
            throw new Error(`NLE Picture Stack ${stack.name ?? stack.id} is locked.`);
          }
          const processes = stack.processes ?? [];
          const index = processes.findIndex(entry => entry.id === operation.process);
          if (index < 0) {
            throw new Error(`NLE Picture Stack ${stack.id} has no Process ${operation.process}.`);
          }
          const current = processes[index]!;
          const result = { stack: stack.id, process: current.id };
          let nextProcesses: NlePictureProcess[];
          if (operation.kind === "process.remove") {
            nextProcesses = processes.filter(entry => entry.id !== current.id);
          } else if (operation.kind === "process.move") {
            if (operation.before === current.id) return commit(operation.kind, [], result);
            const remaining = processes.filter(entry => entry.id !== current.id);
            if (operation.before === undefined) {
              remaining.push(current);
            } else {
              const targetIndex = remaining.findIndex(entry => entry.id === operation.before);
              if (targetIndex < 0) throw new Error(`Unknown NLE Stack Process anchor ${operation.before}.`);
              remaining.splice(targetIndex, 0, current);
            }
            nextProcesses = remaining;
          } else {
            if (operation.busInputs !== undefined) throw new Error(`NLE Picture Stack Process ${current.id} does not support busInputs.`);
            const compDuration = nleCompositionDuration(project, composition);
            const stackScopeDuration = compareExactTemporalValues(compDuration, exactTemporalZero()) > 0
              ? compDuration
              : frameTime(1);
            const updated = await applyProcessUpdate(current, operation, stackScopeDuration);
            nextProcesses = processes.map(entry => entry.id === current.id ? updated : entry);
          }
          const { processes: _oldProcs, ...restStack } = stack;
          const nextStack: NlePictureStack = nextProcesses.length === 0 ? restStack : { ...restStack, processes: nextProcesses };
          return commit(operation.kind, [{ kind: "picture-stack.replace", stack: nextStack }], result);
        }
        if (target.kind === "audio-track") {
          const track = composition.audio.tracks.find(entry => entry.id === target.track);
          const process = track?.processes?.find(entry => entry.id === operation.process);
          if (track === undefined || process === undefined) {
            throw new Error(`NLE Audio Track ${target.track} has no Process ${operation.process}.`);
          }
          if (lockedTracks.has(track.id)) {
            throw new Error(`NLE Studio Track ${track.name ?? track.id} is locked.`);
          }
          const result = { track: track.id, process: process.id };
          if (operation.kind === "process.update") {
            if (operation.mask !== undefined || operation.pictureInputs !== undefined || operation.busInputs !== undefined) {
              throw new Error(`NLE Audio Track Process ${process.id} does not support mask, pictureInputs, or busInputs.`);
            }
            const updated = await applyProcessUpdate(process, operation);
            return commit(operation.kind, [{ kind: "audio-track-process.replace", track: track.id, process: updated }], result);
          }
          if (operation.kind === "process.remove") {
            return commit(operation.kind, [{ kind: "audio-track-process.remove", track: track.id, id: process.id }], result);
          }
          return commit(operation.kind, operation.before === process.id ? [] : [{
            kind: "audio-track-process.move", track: track.id, id: process.id,
            ...(operation.before === undefined ? {} : { before: operation.before }),
          }], result);
        }
        const bus = composition.audio.buses.find(candidate => candidate.id === target.bus);
        const processes = bus?.processes ?? [];
        const index = processes.findIndex(entry => entry.id === operation.process);
        if (bus === undefined || index < 0) {
          throw new Error(`NLE Audio Bus ${target.bus} has no Process ${operation.process}.`);
        }
        const current = processes[index]!;
        const result = { bus: bus.id, process: current.id };
        let nextProcesses: NleAudioBusProcess[];
        if (operation.kind === "process.remove") {
          nextProcesses = processes.filter(entry => entry.id !== current.id);
        } else if (operation.kind === "process.move") {
          if (operation.before === current.id) return commit(operation.kind, [], result);
          const remaining = processes.filter(entry => entry.id !== current.id);
          if (operation.before === undefined) {
            remaining.push(current);
          } else {
            const targetIndex = remaining.findIndex(entry => entry.id === operation.before);
            if (targetIndex < 0) throw new Error(`Unknown NLE Bus Process anchor ${operation.before}.`);
            remaining.splice(targetIndex, 0, current);
          }
          nextProcesses = remaining;
        } else {
          if (operation.mask !== undefined || operation.pictureInputs !== undefined) {
            throw new Error(`NLE Audio Bus Process ${current.id} does not support mask or pictureInputs.`);
          }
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
        }
        const { processes: _oldProcs, ...restBus } = bus;
        const nextBus: NleAudioBus = nextProcesses.length === 0 ? restBus : { ...restBus, processes: nextProcesses };
        return commit(operation.kind, [{ kind: "audio-bus.replace", composition: composition.id, bus: nextBus }], result);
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
        return commit(operation.kind, [{ kind: "audio-bus.add", composition: composition.id, bus }], { bus: id });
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
        if (operation.gain !== undefined) {
          assertNleFieldNotDriven(nextAnimations, "gain", `NLE Audio Bus ${base.id}`);
        }
        if (operation.pan !== undefined) {
          assertNleFieldNotDriven(nextAnimations, "pan", `NLE Audio Bus ${base.id}`);
        }
        if (operation.sends !== undefined && operation.sends !== null) {
          for (const send of operation.sends) {
            const existingSend = base.sends?.find(entry => entry.to === send.to);
            const effectiveSendAnims = send.animations ?? existingSend?.animations;
            if (existingSend !== undefined && send.gain !== existingSend.gain) {
              assertNleFieldNotDriven(effectiveSendAnims, "gain", `NLE Audio Bus ${base.id} send to ${send.to}`);
            }
          }
        }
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
          return commit(operation.kind, [{
            kind: "audio-bus.add", composition: composition.id, bus,
            ...(first === undefined ? {} : { before: first }),
          }], { bus: bus.id });
        }
        return commit(operation.kind, [{ kind: "audio-bus.replace", composition: composition.id, bus }], { bus: bus.id });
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
        return commit(operation.kind, commands, { bus: operation.bus });
      }
      case "transition.materialize": {
        const offering = this.#packages.transition(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Transition offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const pictureItems = [
          ...flattenNlePictureTracks(composition.picture.tracks).flatMap(track => track.items),
          ...(composition.picture.signals ?? []).flatMap(signal => signal.items),
        ];
        const items = "items" in operation
          ? pictureItems.filter(item => operation.items.includes(item.id))
              .sort((left, right) => compareExactTemporalValues(left.start, right.start)).map(item => item.id)
          : resolvePictureTransitionCut(composition, operation.track, operation.at);
        const [outgoing, incoming] = items;
        if (!outgoing || !incoming || items.length !== 2) throw new Error("NLE Studio Transition requires two Picture Items in the active Composition.");
        const transition = operation.id ?? identity("transition");
        const resolvedParams = resolveMaterializedParameters(
          "transition",
          offering.value.operator,
          `NLE Transition ${transition}`,
          offering.value.parameters,
          operation.parameters,
          operation.parameterRefs,
          operation.replaceParameters,
        );
        const assets = await resolveMaterializedAssets(
          "transition",
          offering.value.operator,
          offering.package,
          offering.value.assets,
          operation.assets,
          resolvedParams.parameterRefs,
        );
        const transitionDuration = duration ?? offering.value.duration;
        const pictureInputs = await resolvePictureInputsSeeds(operation.pictureInputs, transitionDuration);
        const commands = planTimelineTransitionMaterialization(context, {
          id: transition, outgoing, incoming,
          ...(operation.name === undefined ? {} : { name: operation.name }),
          operator: offering.value.operator,
          parameters: resolvedParams.parameters,
          ...(resolvedParams.parameterRefs === undefined ? {} : { parameterRefs: resolvedParams.parameterRefs }),
          ...(assets === undefined ? {} : { assets }),
          ...(pictureInputs === undefined ? {} : { pictureInputs }),
          duration: transitionDuration,
        }, duration === undefined);
        return commit(operation.kind, commands, { transition });
      }
      case "transition.replace":
      case "transition.update":
      case "transition.remove": {
        const transition = composition.picture.transitions.find(value => value.id === operation.transition);
        if (transition === undefined) throw new Error(`Unknown NLE Transition ${operation.transition} in ${composition.id}.`);
        const transitionTrack = indexNleComposition(composition).item(transition.outgoing)?.track;
        if (transitionTrack !== undefined && lockedTracks.has(transitionTrack.id)) {
          throw new Error(`NLE Track ${transitionTrack.name ?? transitionTrack.id} is locked.`);
        }
        const result = { transition: transition.id };
        if (operation.kind === "transition.remove") return commit(operation.kind, [{ kind: "picture-transition.remove", id: transition.id }], result);
        if (operation.kind === "transition.update") {
          const next: Record<string, unknown> = { ...(structuredClone(transition) as Record<string, unknown>) };
          if (operation.name !== undefined) {
            if (operation.name === null || operation.name.trim().length === 0) delete next.name;
            else next.name = operation.name.trim();
          }
          if (operation.enabled !== undefined) {
            if (operation.enabled) delete next.enabled;
            else next.enabled = false;
          }
          if (duration !== undefined) next.duration = duration;
          const resolvedAssets = await resolveAssetPatch(operation.assets);
          if (operation.parameters !== undefined || operation.parameterRefs !== undefined || resolvedAssets !== undefined) {
            const resolvedParams = resolveParameterRefUpdate({
              project,
              target: "operator",
              groups: this.#packages.authoring.parameterGroups("transition", transition.operator),
              symbol: transition.operator,
              label: `NLE Transition ${transition.id}`,
              currentParameters: transition.parameters,
              currentAssets: transition.assets,
              currentRefs: transition.parameterRefs,
              ...(operation.parameters === undefined ? {} : { parametersPatch: operation.parameters }),
              ...(resolvedAssets === undefined ? {} : { assetsPatch: resolvedAssets }),
              ...(operation.parameterRefs === undefined ? {} : { nextRefs: operation.parameterRefs }),
            });
            next.parameters = resolvedParams.parameters;
            if (resolvedParams.assets !== undefined) next.assets = resolvedParams.assets;
            else delete next.assets;
            if (resolvedParams.parameterRefs !== undefined) next.parameterRefs = resolvedParams.parameterRefs;
            else delete next.parameterRefs;
          }
          const nextDuration = duration ?? transition.duration;
          const resolvedPictureInputs = await resolvePictureInputsPatch(operation.pictureInputs, nextDuration);
          if (resolvedPictureInputs !== undefined) {
            const merged: Record<string, NlePictureInput> = { ...(transition.pictureInputs ?? {}) };
            for (const [port, value] of Object.entries(resolvedPictureInputs)) {
              if (value === null) delete merged[port];
              else merged[port] = value;
            }
            if (Object.keys(merged).length > 0) next.pictureInputs = merged;
            else delete next.pictureInputs;
          }
          return commit(operation.kind, [{ kind: "picture-transition.replace", transition: next as NlePictureTransition }], result);
        }
        const offering = this.#packages.transition(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Transition offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const resolvedParams = resolveMaterializedParameters(
          "transition",
          offering.value.operator,
          `NLE Transition ${transition.id}`,
          offering.value.parameters,
          operation.parameters,
          operation.parameterRefs,
          operation.replaceParameters,
        );
        const assets = await resolveMaterializedAssets(
          "transition",
          offering.value.operator,
          offering.package,
          offering.value.assets,
          operation.assets,
          resolvedParams.parameterRefs,
        );
        const nextDuration = duration ?? transition.duration;
        const pictureInputs = await resolvePictureInputsSeeds(operation.pictureInputs, nextDuration);
        const { assets: _prevAssets, parameterRefs: _prevRefs, pictureInputs: _prevPictureInputs, ...base } = transition;
        return commit(operation.kind, [{
          kind: "picture-transition.replace", transition: {
            ...base,
            ...(operation.name === undefined ? {} : { name: operation.name }),
            duration: nextDuration,
            operator: offering.value.operator,
            parameters: resolvedParams.parameters,
            ...(resolvedParams.parameterRefs === undefined ? {} : { parameterRefs: resolvedParams.parameterRefs }),
            ...(assets === undefined ? {} : { assets }),
            ...(pictureInputs === undefined ? {} : { pictureInputs }),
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
        return commit(operation.kind, commands, { crossfade });
      }
      case "crossfade.update":
      case "crossfade.remove": {
        const existing = composition.audio.crossfades.find(value => value.id === operation.crossfade);
        if (existing === undefined) throw new Error(`Unknown NLE Audio Crossfade ${operation.crossfade} in ${composition.id}.`);
        const crossfadeTrack = composition.audio.tracks.find(track => track.items.some(item => item.id === existing.outgoing));
        if (crossfadeTrack !== undefined && lockedTracks.has(crossfadeTrack.id)) {
          throw new Error(`NLE Studio Track ${crossfadeTrack.name ?? crossfadeTrack.id} is locked.`);
        }
        const result = { crossfade: existing.id };
        if (operation.kind === "crossfade.remove") return commit(operation.kind, [{ kind: "audio-crossfade.remove", id: existing.id }], result);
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
        return commit(operation.kind, [{ kind: "audio-crossfade.replace", crossfade: next }], result);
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
          : (findNlePictureTrack(composition.picture.tracks, explicitTrackId) !== undefined
            || composition.picture.signals?.some(entry => entry.id === explicitTrackId) === true)
            ? "picture"
            : composition.audio.tracks.some(entry => entry.id === explicitTrackId)
              ? "audio"
              : undefined;
        const medium: "picture" | "audio" = explicitMedium
          ?? (!signals.hasPicture && signals.hasAudio ? "audio" : "picture");
        const placement = placePresent(operation, medium, at, length);
        const item = operation.id ?? identity("composition");
        const materialization = createCompositionMaterialization(placement.project, {
          id: item, track: placement.track, composition: source.id, at,
        });
        const commands: NleCommand[] = [...placement.commands, ...materialization.commands];
        let audioItem: string | undefined;
        let audioTrack: string | undefined;
        let groupId: string | undefined;
        if (medium === "picture" && signals.hasAudio && explicitTrackId === undefined) {
          const afterPicture = applyNleTransaction(project, { commands });
          const nextComposition = afterPicture.compositions.find(entry => entry.id === composition.id)!;
          const audioPlacement = allocateTimelinePlacement(
            { project: afterPicture, composition: nextComposition, lockedTracks },
            { medium: "audio", target: undefined, start: at, duration: length },
          );
          audioItem = operation.audioId ?? identity("composition");
          audioTrack = audioPlacement.track;
          groupId = operation.groupId ?? identity("group");
          const audioMaterialization = createCompositionMaterialization(audioPlacement.project, {
            id: audioItem, track: audioPlacement.track, composition: source.id, at,
          });
          commands.push(
            ...audioPlacement.commands,
            ...audioMaterialization.commands,
            { kind: "group.add", composition: composition.id, group: { id: groupId, items: [item, audioItem] } },
          );
        }
        return commit(operation.kind, commands, {
          item,
          track: placement.track,
          ...(audioItem === undefined ? {} : { audioItem, audioTrack: audioTrack! }),
          ...(groupId === undefined ? {} : { group: groupId }),
        });
      }
      case "composition.compound": {
        const plan = planCompound(project, composition, operation.items, operation.name, lockedTracks, this.#lastLocale, {
          ...(operation.id === undefined ? {} : { id: operation.id }),
          ...(operation.itemId === undefined ? {} : { itemId: operation.itemId }),
          ...(operation.audioItemId === undefined ? {} : { audioItemId: operation.audioItemId }),
          ...(operation.groupId === undefined ? {} : { groupId: operation.groupId }),
        });
        return commit(operation.kind, plan.commands, {
          item: plan.item,
          composition: plan.composition,
          ...(plan.audioItem === undefined ? {} : { audioItem: plan.audioItem }),
        });
      }
      case "composition.duplicate": {
        const plan = planCopyComposition(project, operation.source, operation.id);
        return commit(operation.kind, plan.commands, { composition: plan.composition });
      }
      case "composition.make-unique": {
        const plan = planUniqueComposition(project, composition, operation.item, lockedTracks, this.#lastLocale);
        return commit(operation.kind, plan.commands, { item: plan.item, composition: plan.composition });
      }
      case "composition.explode": {
        const plan = planExplodeComposition(project, composition, operation.item, lockedTracks, this.#lastLocale);
        return commit(operation.kind, plan.commands, { item: plan.item, count: plan.count });
      }
      case "composition.select":
        return operation.target === composition.id
          ? commit(operation.kind, [], { composition: composition.id })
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
        const frame = studioFramePosition(visit.at, project.editRate);
        return navigate(visit.parent, frame, this.#navigation.slice(0, -1));
      }
      default: {
        const unknown: never = operation;
        throw new Error(`Unknown NLE Studio Operation: ${String((unknown as { kind?: unknown }).kind)}.`);
      }
    }
  }

  #deliveryObservation(observation: NleDeliveryActionObservation): NleStudioDeliveryActionObservation {
    if (observation.state !== "complete") return { kind: "delivery", ...observation };
    const stems = observation.result.stems?.map(stem => {
      const token = `${observation.handle}:stem:${stem.bus}`;
      this.#deliveryStemHandles.set(token, { handle: observation.handle, bus: stem.bus });
      return {
        bus: stem.bus,
        name: stem.name,
        path: relative(this.#project.boundary.root, stem.resource.address).split(sep).join("/"),
        resource: `api/resources/${encodeURIComponent(token)}`,
        mediaType: stem.resource.mediaType,
        size: stem.resource.size ?? 0,
      };
    });
    const outputs = observation.result.outputs?.map((entry, index) => {
      const token = `${observation.handle}:output:${index}`;
      this.#deliveryOutputHandles.set(token, { handle: observation.handle, index });
      return {
        path: relative(this.#project.boundary.root, entry.resource.address).split(sep).join("/"),
        resource: `api/resources/${encodeURIComponent(token)}`,
        mediaType: entry.resource.mediaType,
        size: entry.resource.size ?? 0,
        width: entry.width,
        height: entry.height,
        ...(entry.frame === undefined ? {} : { frame: entry.frame }),
        ...(entry.seconds === undefined ? {} : { seconds: entry.seconds }),
        ...(entry.page === undefined ? {} : { page: entry.page }),
        ...(entry.pages === undefined ? {} : { pages: entry.pages }),
        ...(entry.frames === undefined ? {} : { frames: entry.frames }),
      };
    });
    return { kind: "delivery", ...observation, result: {
      resource: `api/resources/${encodeURIComponent(observation.handle)}`, mediaType: observation.result.resource.mediaType,
      execution: observation.result.execution,
      ...(stems === undefined ? {} : { stems }),
      ...(outputs === undefined ? {} : { outputs }),
      ...(observation.warnings === undefined ? {} : { warnings: observation.warnings }),
    } };
  }

  async readRenderedPreview(
    request: NleStudioRenderedPreviewRequest,
    signal: AbortSignal,
  ): Promise<NleStudioRenderedPreviewResult> {
    this.#assertOpen();
    const mergedSignal = AbortSignal.any([this.#lifetime.signal, signal]);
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
      const blocks = await previews.read(request, project, async () => { await readSource(); }, mergedSignal);
      return { blocks, immutable: true };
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
      const item = flattenNlePictureBearingTracks(composition).flatMap(track => track.items).find(value => value.id === target.item);
      if (item?.kind !== "present" || item.source !== "component") {
        throw new Error(`NLE Composition ${composition.id} has no Picture Component ${target.item}.`);
      }
      return { project, subject: { composition, item } };
    };
    const { project, subject } = await readSource();
    const blocks = await previews.read(request, project, subject, async () => { await readSource(); }, mergedSignal);
    return { blocks, immutable: true };
  }

  async startAction(request: NleStudioActionRequest): Promise<NleStudioActionObservation> {
    this.#assertOpen();
    await this.#projectLease.service.refresh();
    const snapshot = this.#projectLease.service.snapshot();
    if (snapshot.revision !== request.expectedRevision) {
      throw new NleEditingSurfaceRevisionConflict(request.expectedRevision, snapshot.revision);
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
      ...(request.overwrite === true ? { overwrite: true } : {}),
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
    if (this.#deliveryHandles.has(handle) || this.#delivery?.has(handle) === true) {
      return this.#deliveryObservation(this.#delivery!.observe(handle));
    }
    throw new Error(`NLE Studio Action ${handle} is unavailable in this Session.`);
  }

  cancelAction(handle: string): NleStudioActionObservation {
    this.#assertOpen();
    if (this.#deliveryHandles.has(handle) || this.#delivery?.has(handle) === true) {
      return this.#deliveryObservation(this.#delivery!.cancel(handle));
    }
    throw new Error(`NLE Studio Action ${handle} is unavailable in this Session.`);
  }

  async prepareClientDownload(input: {
    readonly expectedRevision: string;
    readonly profile: PictureVideoDeliveryProfile;
    readonly composition?: string;
    readonly range?: TemporalRange;
    readonly clientId?: string;
  }, signal?: AbortSignal): Promise<PictureClientDownloadPlan> {
    this.#assertOpen();
    await this.#projectLease.service.refresh();
    const snapshot = this.#projectLease.service.snapshot();
    if (snapshot.revision !== input.expectedRevision) {
      throw new NleEditingSurfaceRevisionConflict(input.expectedRevision, snapshot.revision);
    }
    if (this.#delivery?.prepareClientDownload === undefined) {
      throw new Error("NLE Studio browser local download is unavailable.");
    }
    const runSignal = signal === undefined
      ? this.#lifetime.signal
      : AbortSignal.any([this.#lifetime.signal, signal]);
    const session = await this.#delivery.prepareClientDownload({
      document: this.#projectDocument,
      profile: input.profile,
      snapshot: snapshot.project,
      ...(input.composition === undefined ? {} : { composition: input.composition }),
      ...(input.range === undefined ? {} : { range: input.range }),
      ...(input.clientId === undefined ? {} : { clientId: input.clientId }),
      signal: runSignal,
    });
    if (this.closed.aborted) {
      await session.close().catch(() => undefined);
      throw new Error("NLE Studio Session is closed.");
    }
    const sessionId = session.plan.sessionId;
    const IDLE_LEASE_MS = 5 * 60_000;
    const entry: {
      readonly session: PictureClientDownloadSession;
      timer: ReturnType<typeof setTimeout>;
      unsubscribeActivity?: () => void;
    } = {
      session,
      timer: setTimeout(() => {
        void this.releaseClientDownload(sessionId);
      }, IDLE_LEASE_MS),
    };
    entry.timer.unref();
    const renewLease = () => {
      if (!this.#clientDownloadSessions.has(sessionId)) return;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        void this.releaseClientDownload(sessionId);
      }, IDLE_LEASE_MS);
      entry.timer.unref();
    };
    if (session.onActivity !== undefined) {
      entry.unsubscribeActivity = session.onActivity(renewLease);
    }
    this.#clientDownloadSessions.set(sessionId, entry);
    return session.plan;
  }

  async releaseClientDownload(sessionId: string): Promise<void> {
    const entry = this.#clientDownloadSessions.get(sessionId);
    if (entry === undefined) return;
    this.#clientDownloadSessions.delete(sessionId);
    entry.unsubscribeActivity?.();
    clearTimeout(entry.timer);
    await entry.session.close().catch(() => undefined);
  }

  async refresh(): Promise<NleStudioStatus> {
    this.#assertOpen();
    await this.#projectLease.service.refresh();
    return this.#status();
  }

  #commitComponentChange(generation: number): void {
    this.#packages = createNleStudioPackageBridge(
      this.#project.packages,
      this.#allowedDependencyPackIds === undefined ? undefined : { allowedDependencyPackIds: this.#allowedDependencyPackIds },
    );
    this.#surface.updatePackages({
      authoring: this.#packages.authoring,
      componentDefinitions: this.#packages.componentDefinitions,
      inspectorPresentations: this.#packages.inspectorPresentations,
      packageMessage: this.#project.packages.message.bind(this.#project.packages),
    });
    this.#fileGeneration += 1;
    this.programme?.invalidateAudio();
    this.#emit({
      scope: "project",
      kind: "components.changed",
      status: this.#status(),
      invalidated: ["catalog", "timeline", "canvas", "inspector", "preview"],
      generation,
    });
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
    if (coordinator === undefined || this.programme === undefined) return;
    const composition = this.#editing.activeComposition;
    if (typeof input.playheadFrame === "number" && Number.isFinite(input.playheadFrame)) {
      coordinator.setPlayheadFrame(input.playheadFrame, this.programme.viewportId);
    }
    if (typeof input.slowFrame === "number" && Number.isFinite(input.slowFrame)
      && typeof input.durationMs === "number" && Number.isFinite(input.durationMs)) {
      coordinator.reportSlowFrame(this.#projectDocument, composition, Math.floor(input.slowFrame), input.durationMs);
    }
  }

  async clearPreviewCache(): Promise<void> {
    this.#assertOpen();
    this.programme?.invalidateAudio();
    const coordinator = this.programme?.segments;
    if (coordinator === undefined) return;
    await coordinator.clearCache();
  }

  async close(): Promise<void> {
    if (this.closed.aborted) return;
    this.#lifetime.abort();
    this.#clipboard = undefined;
    this.#navigation = [];
    this.#unsubscribeSurface();
    this.#unsubscribeMedia();
    this.#unsubscribeProxies?.();
    this.#unsubscribeSegments?.();
    this.#unsubscribeDeliveryCapabilities?.();
    this.#unsubscribeShelf?.();
    for (const unsubscribe of this.#deliverySubscriptions.values()) unsubscribe();
    this.#deliverySubscriptions.clear();
    this.#deliveryHandles.clear();
    const clientDownloads = [...this.#clientDownloadSessions.values()];
    this.#clientDownloadSessions.clear();
    for (const entry of clientDownloads) {
      entry.unsubscribeActivity?.();
      clearTimeout(entry.timer);
    }
    this.#listeners.clear();
    this.#surface.close();
    if (this.#ownsDelivery) this.#delivery?.close();
    try {
      await Promise.all([
        this.#renderedPreviews?.close(),
        this.#renderedAudio?.close(),
        this.programme?.close(),
        ...clientDownloads.map(entry => entry.session.close().catch(() => undefined)),
      ]);
    }
    finally {
      this.#clearMediaResources();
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
  if (Object.keys(selected).some(key => key !== "document" && key !== "historyKey" && key !== "headless")) {
    throw new Error("NLE Studio Product input fields are invalid.");
  }
  if (typeof selected.document !== "string" || selected.document.length === 0) {
    throw new Error("NLE Studio Product input requires a document path.");
  }
  if (selected.historyKey !== undefined && (typeof selected.historyKey !== "string" || selected.historyKey.length === 0)) {
    throw new Error("NLE Studio Product historyKey must be a non-empty string.");
  }
  if (selected.headless !== undefined && typeof selected.headless !== "boolean") {
    throw new Error("NLE Studio Product headless must be a boolean.");
  }
  return {
    document: selected.document,
    ...(selected.historyKey === undefined ? {} : { historyKey: selected.historyKey }),
    ...(selected.headless === undefined ? {} : { headless: selected.headless }),
  };
}

export type NleStudioProductProviderOptions = {
  readonly frameExecutor?: PictureFrameExecutor;
  readonly deliveryExecutor?: PictureVideoExecutor;
  readonly trackDelivery?: NleDeliveryStartHook;
  readonly segmentStore?: PictureRenderSegmentStore;
  readonly audioMixdownStore?: import("@hypit/picture-program/audio").AudioMixdownStore;
  readonly prerender?: import("./prerender-coordinator.js").ProjectPrerenderPreference;
  readonly picturePreviewCacheDir?: (project: ProjectHost) => string | undefined;
  readonly onPicturePreviewWrite?: () => void;
  readonly initialPreviewTier?: () => NleStudioPreviewTier;
  readonly preferredBackend?: CompositorBackendPreference;
  readonly mediaTools?: LocalMediaToolchainOptions;
  readonly removeAssets?: boolean;
  readonly shelf?: NleShelfCatalog;
  readonly closeShelf?: boolean;
  readonly allowedDependencyPackIds?: ReadonlySet<string>;
};

/** Compose the Product Provider with its optional preview, delivery and local-media dependencies. */
export function createNleStudioProductProvider(
  options: NleStudioProductProviderOptions = {},
): ApplicationProductProvider {
  return {
    product: nleStudioProduct,
    routeSegment: "nle",
    defaultMode: "comments",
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
      const headless = selected.headless === true;
      const picturePreviewCacheDir = headless ? undefined : options.picturePreviewCacheDir?.(project);
      const initialPreviewTier = headless ? undefined : options.initialPreviewTier?.();
      const delivery = options.deliveryExecutor === undefined ? undefined
        : projectDeliveryService(project, options.deliveryExecutor, options.trackDelivery);
      return await openNleStudioProductSession({
        project,
        document: selected.document,
        ...(selected.historyKey === undefined ? {} : { historyKey: selected.historyKey }),
        ...(headless ? { headless: true } : {}),
        ...(!headless && options.frameExecutor !== undefined ? { frameExecutor: options.frameExecutor } : {}),
        mediaTools: options.mediaTools ?? {},
        ...(options.removeAssets === true ? { removeAssets: true } : {}),
        ...(delivery === undefined ? {} : { delivery, ownsDelivery: false }),
        ...(!headless && options.segmentStore !== undefined ? { segmentStore: options.segmentStore } : {}),
        ...(!headless && options.audioMixdownStore !== undefined ? { audioMixdownStore: options.audioMixdownStore } : {}),
        ...(!headless && options.prerender !== undefined ? { prerender: options.prerender } : {}),
        ...(picturePreviewCacheDir === undefined ? {} : { picturePreviewCacheDir }),
        ...(!headless && options.onPicturePreviewWrite !== undefined ? { onPicturePreviewWrite: options.onPicturePreviewWrite } : {}),
        ...(initialPreviewTier === undefined ? {} : { initialPreviewTier }),
        ...(options.preferredBackend === undefined ? {} : { preferredBackend: options.preferredBackend }),
        ...(options.shelf === undefined ? {} : { shelf: options.shelf }),
        ...(options.allowedDependencyPackIds === undefined ? {} : { allowedDependencyPackIds: options.allowedDependencyPackIds }),
      });
    },
    ...(options.closeShelf === true ? { close: () => options.shelf?.close?.() } : {}),
  };
}

export const nleStudioProductProvider = createNleStudioProductProvider();

export {
  createNleStudioPackageBridge,
  nleStudioComponentOfferingKind,
  nleStudioProcessOfferingKind,
  nleStudioTransitionOfferingKind,
  type NleStudioComponentOffering,
  type NleStudioComponentOfferingValue,
  type NleStudioPackageBridge,
  type NleStudioProcessOffering,
  type NleStudioProcessOfferingValue,
  type NleStudioTransitionOffering,
  type NleStudioTransitionOfferingValue,
} from "./packages.js";
