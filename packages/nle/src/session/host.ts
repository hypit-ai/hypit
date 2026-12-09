import type { NleDraftRequest } from "../surface/index.js";
import type { NleStudioDraftResponse } from "./protocol.js";
import { mediaFileLabel } from "./media-label.js";
import { openNodeFeedback } from "@hypit/project/comments/node";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { ApplicationProductProvider } from "@hypit/application";
import type { HtmlFrameExecutor, HtmlRenderSegmentStore, HtmlVideoExecutor } from "@hypit/picture-program/video";
import { classifyProductionAssetFile, type NodeProjectAssetService } from "@hypit/media/asset/service/node";
import type { MediaAssetReference } from "@hypit/media/asset";
import type { ProjectMediaAssetEdit, ProjectMediaLibraryEdit } from "@hypit/media/asset/service";
import type { ProjectMediaCatalog, ProjectMediaCatalogEntry, ProjectMediaViewLease, ProjectMediaViewObservation } from "@hypit/media/asset/service";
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
  findNleComposition,
  isNlePicturePresent,
  indexNleComposition,
  indexNleProject,
  nleCompositionDuration,
  nleItemEnd,
  nleLinearTimeMapping,
  nleProcessControlDuration,
  nleTransitionMaximumDuration,
  acceptsNleMediaTrackRole,
  projectNleTime,
  resolveNleProcessTime,
  type NleCommand,
  type NleComposition,
  type NleItem,
  type NleProject,
  type NleProjectService,
  type NleSourceTimeBounds,
  type NleTrack,
} from "../index.js";
import {
  assertExactTemporalValue, assertTemporalMapPieces, compareExactTemporalValues, createRationalTemporalMapEvaluator, exactTemporalRational, exactTemporalZero, sealLocalTemporalDomain,
  subtractExactTemporalValues, type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  acceptsNleComponentMedia,
  createNleComponentAuthoringContext,
  planNleComponentMediaEdit,
  openNleEditingSurface,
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
import { catalogSubcategories } from "./catalog-categories.js";
import {
  allocateTimelinePlacement, defaultMediaPlacementDuration, nleRetimeWindow, planAudioDetachment, planMediaOnNewTracks, planTimelineDrop, planTimelineEdit,
  planFreezeInsertion, planMediaDropPlacement, planTimelineInsertion, planTimelineTrackReorder, planTimelineTransitionMaterialization,
  resolveTransitionCut, timelineCutItems,
} from "./timeline-planning.js";
import { isNleStudioPreviewTier, programmeAudioSampleRate, type NleStudioPreviewTier } from "./programme-transport.js";
import { studioFramePosition, studioFrameTime, studioPointerTimeBase } from "./timeline-time.js";
import { projectSpeedCurve } from "./speed-curve.js";
import { renderedPreviewVersion, timelinePreviewSources } from "./timeline-media.js";
import { RenderedPicturePreviews } from "./rendered-picture-previews.js";
import { RenderedAudioPreviews } from "./rendered-audio-previews.js";
import { planMatteBinding, projectRelationSources } from "./relation-sources.js";
import { planTrimEdge, prepareOrdinaryTrims, prepareRoll, projectRollRange, projectTrimRange, trimTrackNeighborLimits } from "./trim-planning.js";
import { NleStudioProgramme } from "./programme.js";
import type {
  NleStudioActionObservation,
  NleStudioActionRequest,
  NleStudioDeliveryActionObservation,
  NleStudioCatalogEntry,
  NleStudioDropDestination,
  NleStudioCatalogProjection,
  NleStudioClipboardProjection,
  NleStudioComponentInputsProjection,
  NleStudioCompositionActionsProjection,
  NleStudioEvent,
  NleStudioEventListener,
  NleStudioInvalidation,
  NleStudioMediaDrop,
  NleStudioMediaDropPreview,
  NleStudioMediaProjection,
  NleStudioObservation,
  NleStudioObservationRequest,
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
  NleStudioPreviewProjection,
  NleStudioRenderSegmentsProjection,
  NleStudioSpeedEdit,
  NleStudioStatus,
  NleStudioTimelineCutsProjection,
  NleStudioTimelineEdit,
  NleStudioTimelineProjection,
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
): NleDeliveryService {
  const existing = sharedDeliveryServices.get(project);
  if (existing !== undefined) return existing;
  const service = openNleDeliveryService({ host: project, executor });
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

function mediaActionObservation(action: ProjectMediaViewObservation): NleStudioActionObservation {
  if (action.state !== "complete") return action;
  const url = (token: string) => `api/resources/${encodeURIComponent(token)}`;
  if (action.result.blocks === undefined) {
    return { ...action, result: { ...action.result, resource: url(action.result.resource) } };
  }
  return { ...action, result: { blocks: action.result.blocks.map(block => block.resource === undefined
    ? block : { ...block, resource: url(block.resource) }) } };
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
  readonly #mediaViews: ProjectMediaViewLease | undefined;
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
  }) {
    this.#project = value.project;
    this.#context = value.context;
    this.#projectDocument = value.projectDocument;
    this.#projectLease = value.projectLease;
    this.#editing = value.editing;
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
        value.frameExecutor.openCapture.bind(value.frameExecutor), action => this.#publishAction(action),
        this.programme?.measurePictures ?? value.frameExecutor.measurePictures?.bind(value.frameExecutor),
        this.programme?.compilationCache);
    }
    if (value.mediaTools !== undefined) {
      this.#renderedAudio = new RenderedAudioPreviews(value.project, value.projectDocument,
        value.mediaTools, action => this.#publishAction(action));
    }
    this.#mediaViews = this.#project.assets.views?.lease(action => this.#publishAction(action));
    this.#mediaImport = value.mediaImport;
    this.#assertMediaUnused = value.assertMediaUnused;
    this.#delivery = value.delivery;
    this.#ownsDelivery = value.ownsDelivery;
    this.#unsubscribeSurface = this.#surface.subscribe((change) => {
      if (change.kind !== "savepoint") {
        this.#updateEditingContext(this.#projectLease.service.snapshot().project);
        this.programme?.segments.setForegroundBusy(this.#foregroundLeaseId, false, undefined, 1_200);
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
      if (event.kind === "media.library") {
        this.#emit({ scope: "project", kind: event.kind, status: this.#status(), invalidated: event.invalidated });
        return;
      }
      if (event.kind === "components.changed") {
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
          invalidated: ["catalog", "timeline", "canvas", "inspector", "preview"],
          generation: event.generation,
        });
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
      this.#project.components?.refresh(),
      this.#project.assets.refresh(),
    ]);
    const snapshot = this.#projectLease.service.snapshot();
    const compositionId = options.composition ?? this.#editing.activeComposition;
    const composition = findNleComposition(snapshot.project, compositionId);
    const rate = snapshot.project.editRate;
    const duration = nleCompositionDuration(snapshot.project, composition);
    const durationRational = exactTemporalRational(duration);
    const durationSeconds = Number(durationRational.numerator) / Number(durationRational.denominator);
    const totalFrames = Number((durationRational.numerator * BigInt(rate.numerator) + durationRational.denominator * BigInt(rate.denominator) - 1n)
      / (durationRational.denominator * BigInt(rate.denominator)));
    const diagnostics: Array<{ readonly owner: string; readonly message: string; readonly path?: string }> = [];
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
          canvas: { width: composition.canvas.width, height: composition.canvas.height, background: "#000000" },
        });
      }
    } catch (error) {
      diagnostics.push({
        owner: "nle",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const itemCount = composition.tracks.reduce((sum, track) => sum + track.items.length, 0);
    return {
      ok: diagnostics.length === 0,
      document: this.#projectDocument,
      revision: snapshot.revision,
      dirty: snapshot.dirty,
      composition: composition.id,
      canvas: composition.canvas,
      editRate: rate,
      tracks: composition.tracks.length,
      items: itemCount,
      transitions: composition.transitions.length,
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
    await Promise.all([
      this.#project.components?.refresh(),
      this.#project.assets.refresh(),
    ]);
    const snapshot = this.#projectLease.service.snapshot();
    const compositionId = options.composition ?? this.#editing.activeComposition;
    const composition = findNleComposition(snapshot.project, compositionId);
    const rate = snapshot.project.editRate;
    const width = options.width ?? composition.canvas.width;
    const height = options.height ?? composition.canvas.height;
    const background = options.background ?? "#000000";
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
    const program = compilation.compilePicture({
      frameRate: rate,
      frames: uniqueFrames,
      canvas: { width, height, background, alpha },
    });
    const capture = await this.#frameExecutor.openCapture({ program, picture: { alpha } }, signal);
    try {
      const ordinals = uniqueFrames.map((_, index) => index);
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
      derivedViews: this.#mediaViews !== undefined,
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
    const renderedPreview = this.#renderedPreviews?.resource(token);
    if (renderedPreview !== undefined) return renderedPreview;
    const renderedAudio = this.#renderedAudio?.resource(token);
    if (renderedAudio !== undefined) return renderedAudio;
    const mediaView = this.#mediaViews?.resource(token);
    if (mediaView !== undefined) return mediaView;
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
        category: entry.role,
        package: entry.package,
        offering: entry.id,
        title: entry.title,
        role: entry.role,
        durationFrames: durationFrames(entry.value.duration),
      })),
      ...this.#packages.adjusts.map<NleStudioCatalogEntry>(entry => ({
        kind: "adjust",
        category: entry.value.role,
        package: entry.package,
        offering: entry.id,
        title: entry.title,
        role: entry.value.role,
        ...(entry.value.onItem === undefined ? {} : { onItem: entry.value.onItem.medium }),
        durationFrames: durationFrames(entry.value.duration),
      })),
      ...this.#packages.processes.map<NleStudioCatalogEntry>(entry => ({
        kind: "process", category: entry.value.category,
        package: entry.package, offering: entry.id, title: entry.title, medium: entry.value.medium,
      })),
      ...this.#packages.transitions.map<NleStudioCatalogEntry>(entry => ({
        kind: "transition", category: "transition",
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
      const subcategory = declared?.subcategory;
      const recognized = subcategory !== undefined && catalogSubcategories[entry.category]?.some(category => category.id === subcategory);
      const identity = { package: entry.package, offering: entry.offering };
      if (subcategory !== undefined && !recognized) {
        diagnostics.push({ ...identity, kind: "subcategory", category: entry.category, subcategory });
      }
      const card = { ...entry, title, ...(recognized ? { subcategory } : {}) };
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
    return active.tracks.flatMap(track => track.items.flatMap(item => {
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
    const { project, revision } = this.#projectLease.service.snapshot();
    const composition = project.compositions.find((value) => value.id === this.#editing.activeComposition)!;
    const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
    const itemMedia = composition.tracks.flatMap(track => track.items.flatMap(item =>
      "asset" in item
        ? [{ item: item.id, media: item.asset.path }]
        : []));
    const observations = this.#mediaTitles(catalog, composition);
    const observation = this.#surface.observe({ kind: "timeline", observations }, locale);
    if (observation.kind !== "timeline") throw new Error("NLE Studio received an invalid Timeline projection.");
    const tracksById = new Map(composition.tracks.map(track => [track.id, track]));
    const sourceForItem = (item: NleItem) => this.#trimSource(project, item, entries);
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
        const start = scene.affordances.trimStart ? projectTrimRange(project, composition, item, "start", rate, source, limit?.start) : undefined;
        const end = scene.affordances.trimEnd ? projectTrimRange(project, composition, item, "end", rate, source, limit?.end) : undefined;
        ranges.push([item.id, { ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }) }]);
      }
    }
    const rollRanges: [string, NleStudioTimelineProjection["rollRanges"][string]][] = [];
    const transitionDurationRanges: [string, NleStudioTimelineProjection["transitionDurationRanges"][string]][] = [];
    const timelineItems = indexNleComposition(composition);
    for (const transition of composition.transitions) {
      const { item: left, track } = timelineItems.item(transition.outgoing)!;
      if (this.#editing.lockedTracks.has(track.id)) continue;
      const right = timelineItems.item(transition.incoming)!.item;
      const maximum = nleTransitionMaximumDuration(composition, left, right);
      const minimum = { ticks: "1", timeBase: { numerator: 1, denominator: studioPointerTimeBase } };
      if (compareExactTemporalValues(maximum, minimum) >= 0) transitionDurationRanges.push([transition.id, { minimum, maximum }]);
      const sources = new Map([[left.id, sourceForItem(left)], [right.id, sourceForItem(right)]]);
      const roll = projectRollRange(project, left, right, item => sources.get(item.id));
      if (roll !== undefined) rollRanges.push([transition.id, roll]);
    }
    return {
      scene: observation.value,
      previewSources: timelinePreviewSources(project, composition, catalog,
        { media: this.#mediaViews !== undefined, renderedPicture: this.#renderedPreviews !== undefined,
          renderedAudio: this.#renderedAudio !== undefined, revision, fileGeneration: this.#fileGeneration }),
      transitionTitles: Object.fromEntries(composition.transitions.map(transition =>
        [transition.id, this.#surface.transitionTitle(transition, locale)])),
      trimRanges: Object.fromEntries(ranges),
      rollRanges: Object.fromEntries(rollRanges),
      transitionDurationRanges: Object.fromEntries(transitionDurationRanges),
      canReturn: visit?.child === composition.id && project.compositions.some(entry => entry.id === visit.parent),
      compositions: projectCompositionTabs(project, composition.id),
      retimeRates: Object.fromEntries(composition.tracks.flatMap(track => this.#editing.lockedTracks.has(track.id) ? []
        : track.items.flatMap(item => {
          const rate = nleRetimeWindow(item)?.rate;
          return rate === undefined || sourceForItem(item)?.kind !== "timed" ? [] : [[item.id, rate]];
        }))),
      speedCurves: Object.fromEntries(composition.tracks.flatMap(track => this.#editing.lockedTracks.has(track.id) ? []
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
    entries: ReadonlyMap<string, ProjectMediaCatalogEntry>): NleSourceTimeBounds | undefined {
    if (item.kind !== "present" || item.source === "media-frame") return undefined;
    if (item.source === "component") {
      return this.#packages.componentDefinitions.sourceTime(project, item);
    }
    if (item.source === "composition") {
      return { kind: "timed", duration: nleCompositionDuration(project, project.compositions.find(value => value.id === item.composition)!) };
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
      if (this.#localAudio && located.track.audioEnabled && item.enabled && item.audio !== undefined && interpretation.audio !== undefined) {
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
    const role = interpretation.picture === undefined ? "audio" : "picture";
    const placement = planMediaDropPlacement({ project, composition, lockedTracks: this.#editing.lockedTracks },
      drop.target, role, at, duration, this.#lastLocale);
    const item = `media-${randomUUID()}`;
    const { commands } = createMediaAssetMaterialization(placement.project, {
      itemId: item, asset, interpretation, track: placement.track, at, duration,
    });
    const placed = commands.find(command => command.kind === "item.add")!;
    const track = placement.project.compositions.find(entry => entry.id === composition.id)!
      .tracks.find(entry => entry.id === placement.track)!;
    const preview = timelinePreviewSources(placement.project, { ...composition, tracks: [{ ...track, items: [placed.item] }] },
      catalog,
      { media: this.#mediaViews !== undefined, renderedPicture: false, renderedAudio: false, fileGeneration: this.#fileGeneration, revision: drop.expectedProjectRevision })[item];
    const { numerator: ticks, denominator: unit } = exactTemporalRational(duration);
    const projection: NleStudioMediaDropPreview = {
      target: drop.target, role, startFrame: studioFramePosition(drop.at, project.editRate), durationFrames: Number(ticks * BigInt(numerator)) / Number(unit * BigInt(denominator)),
      ...(preview === undefined ? {} : { preview }), shifted: placement.shifted,
    };
    return { commands: [...placement.commands, ...commands], result: { item, track: placement.track }, projection };
  }

  async #planMediaFreeze(
    project: NleProject, composition: NleComposition,
    location: Pick<Extract<NleStudioOperation, { kind: "media.freeze" }>, "item" | "at" | "durationFrames">,
  ) {
    const source = indexNleComposition(composition).item(location.item);
    const item = source?.item;
    if (source === undefined || !acceptsNleMediaTrackRole(source.track.role) || item?.kind !== "present" || !item.enabled
        || item.source !== "media" || item.picture === undefined) {
      throw new Error("NLE Studio Freeze requires an enabled Media Picture on a picture Track.");
    }
    const group = composition.groups.find(group => group.items.includes(item.id));
    if (group !== undefined) {
      throw new Error(`NLE Item ${item.name ?? item.id} belongs to Group ${group.id}. Remove it from the Group before inserting a Freeze.`);
    }
    const matte = composition.mattes.find(relation => relation.matte === item.id);
    if (matte !== undefined) {
      throw new Error(`NLE Item ${item.name ?? item.id} supplies Matte ${matte.id} and cannot be frozen in place.`);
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
      picture: {
        layout: item.picture.layout,
        ...(item.picture.crop === undefined ? {} : { crop: item.picture.crop }),
        ...(item.picture.reconstruction === undefined ? {} : { reconstruction: item.picture.reconstruction }),
      },
      sourceTime: nleLinearTimeMapping(duration, projectNleTime(sample.position), { numerator: 0, denominator: 1 }),
    });
    return { commands, result: { item: id, track: source.track.id } };
  }

  #componentInputs(id: string): NleStudioComponentInputsProjection {
    const { project } = this.#projectLease.service.snapshot();
    const located = indexNleProject(project).item(id);
    if (located === undefined || located.composition.id !== this.#editing.activeComposition
      || located.item.kind !== "present" || located.item.source !== "component") {
      return { item: id, editable: false, inputs: [] };
    }
    const { item, track, composition } = located;
    return {
      item: id,
      editable: !this.#editing.lockedTracks.has(track.id),
      inputs: this.#packages.authoring.componentMediaInputs({ project, item, track, composition }).map(input => {
        const reference = item.media?.[input.slot];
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
    } else if (this.#navigation.some(visit => !compositions.has(visit.parent) || !compositions.has(visit.child))) {
      this.#navigation = [];
    }
    if (this.#editing.lockedTracks.size === 0 && this.#editing.layoutLinkedTracks.size === 0) return;
    const tracks = new Set(project.compositions.flatMap(composition => composition.tracks.map(track => track.id)));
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
    return { ...capabilities, state: "available", width: root.canvas.width, height: root.canvas.height,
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
    const paths = indexNleProject(project).mediaAssetPaths();
    return { name: project.name, rootComposition: project.rootComposition, document: this.#projectDocument,
      usedMedia: [...new Set(paths)] };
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
    const key = JSON.stringify([revision, draft?.id, draft?.sequence, activeComposition, editRate.numerator, editRate.denominator, this.#programmeMediaGeneration]);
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
    const effectiveLocale = locale ?? this.#lastLocale;
    switch (request.kind) {
      case "open": return { kind: "open", value: await this.#openProjection(locale) };
      case "project": return { kind: "project", value: this.#projectProjection() };
      case "status": return { kind: "status", value: this.#status() };
      case "timeline": return { kind: "timeline", value: this.#timeline(await this.#project.assets.observe(), locale) };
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
        if (selected === undefined || !acceptsNleMediaTrackRole(selected.track.role) || selected.item.kind !== "present"
            || selected.item.source !== "media" || selected.item.picture === undefined) {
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
      case "canvas": return { kind: "canvas", value: this.#canvas(await this.#project.assets.observe(), locale) };
      case "inspector": {
        const catalog = await this.#project.assets.observe();
        const observation = this.#surface.observe({ kind: "inspector", item: request.item, observations: this.#mediaTitles(catalog) }, locale);
        if (observation.kind !== "inspector") throw new Error("NLE Studio received an invalid Inspector projection.");
        return { kind: "inspector", value: observation.value };
      }
      case "transition-inspector": {
        const observation = this.#surface.observe(request, locale);
        if (observation.kind !== request.kind) throw new Error("NLE Studio received an invalid Transition Inspector projection.");
        return observation;
      }
      case "relation-sources": {
        const { project, revision } = this.#projectLease.service.snapshot();
        if (revision !== request.expectedProjectRevision) {
          throw new NleEditingSurfaceRevisionConflict(request.expectedProjectRevision, revision);
        }
        if (request.composition !== this.#editing.activeComposition) {
          throw new Error(`NLE Studio source selection targets inactive Composition ${request.composition}.`);
        }
        const composition = project.compositions.find(value => value.id === this.#editing.activeComposition)!;
        return { kind: request.kind, value: projectRelationSources({ project, composition, lockedTracks: this.#editing.lockedTracks },
          request) };
      }
      case "component-inputs": return { kind: "component-inputs", value: this.#componentInputs(request.item) };
      case "clipboard": return { kind: "clipboard", value: this.#clipboardProjection() };
      case "media": return { kind: "media", value: await this.#projectMedia() };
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
    this.programme?.segments.setForegroundBusy(this.#foregroundLeaseId, request.kind === "begin" || request.kind === "replace", undefined, 1_200);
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
    const commit = (commands: readonly NleCommand[], result: NleStudioOperationReceipt["result"]) => {
      this.#assertOpen();
      if (this.#editing.activeComposition !== composition.id) throw new Error(`NLE Studio Operation targets inactive Composition ${composition.id}.`);
      if (commands.length === 0) return this.#observationReceipt(operation.kind, [], result);
      return this.#receipt(operation.kind, this.#surface.command({
        kind: "project.transact",
        expectedProjectRevision: projectSnapshot.revision,
        commands,
      }), result);
    };
    const frameTime = (value: number) => studioFrameTime(value, project.editRate);
    const durationOverride = "durationFrames" in operation ? operation.durationFrames : undefined;
    if (durationOverride !== undefined && (!Number.isSafeInteger(durationOverride) || durationOverride <= 0)) {
      throw new Error("NLE Studio occurrence duration must be a positive safe integer.");
    }
    if ("at" in operation) {
      assertExactTemporalValue(operation.at, "NLE Studio edit position");
      if (compareExactTemporalValues(operation.at, exactTemporalZero()) < 0) throw new Error("NLE Studio edit position must be nonnegative.");
    }
    const duration = durationOverride === undefined ? undefined : frameTime(durationOverride);
    const lockedTracks = this.#editing.lockedTracks;
    const context = { project, composition, lockedTracks };
    const currentItems = () => composition.tracks.flatMap(track => track.items);
    const identity = (role: string) => `${role}-${randomUUID()}`;
    const placePresent = (
      input: { readonly track?: string; readonly target?: NleStudioDropDestination; readonly insertTracks?: readonly string[] },
      medium: NleTrack["kind"],
      start: ExactTemporalValue,
      length: ExactTemporalValue,
      role?: NleTrack["role"],
    ) => {
      const target = input.target ?? (input.track === undefined ? undefined : { track: input.track });
      // Without a Component role this places Media or a Composition on a picture Track.
      const placement = allocateTimelinePlacement(context, { medium, role: role ?? medium, target, start, duration: length,
        media: role === undefined && medium === "picture" });
      if (input.insertTracks === undefined) return placement;
      if (target === undefined || !("track" in target)) throw new Error("NLE Studio insertion requires a destination Track.");
      const commands = planTimelineInsertion(context, target.track, input.insertTracks, start, length);
      return { ...placement, commands };
    };
    const navigate = (target: string, frame: number, next: readonly NestedVisit[]) => {
      if (!project.compositions.some(entry => entry.id === target)) throw new Error(`Unknown NLE Composition ${target}.`);
      this.#editing.activeComposition = target;
      this.#navigation = next;
      return this.#sessionChange(operation.kind, ["timeline", "canvas", "inspector", "media", "preview"],
        { composition: target, frame });
    };

    switch (operation.kind) {
      case "track-lock.set": {
        if (!composition.tracks.some(track => track.id === operation.track)) {
          throw new Error(`Unknown NLE Track ${operation.track} in Composition ${composition.id}.`);
        }
        if (lockedTracks.has(operation.track) === operation.locked) return this.#observationReceipt(operation.kind, []);
        if (operation.locked) lockedTracks.add(operation.track);
        else lockedTracks.delete(operation.track);
        return this.#sessionChange(operation.kind, ["timeline", "canvas", "inspector"]);
      }
      case "track-layout-link.set": {
        const track = composition.tracks.find(track => track.id === operation.track);
        if (track === undefined) throw new Error(`Unknown NLE Track ${operation.track} in Composition ${composition.id}.`);
        if (lockedTracks.has(track.id)) throw new Error(`NLE Track ${track.id} is locked.`);
        const linked = this.#editing.layoutLinkedTracks;
        if (linked.has(track.id) === operation.linked) return this.#observationReceipt(operation.kind, []);
        if (operation.linked) {
          if (!track.items.some(isNlePicturePresent)) throw new Error(`NLE Track ${track.id} has no editable Picture layout.`);
          linked.add(track.id);
        } else linked.delete(track.id);
        return this.#sessionChange(operation.kind, ["timeline"]);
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
        const clipboard = captureStudioClipboard(project, composition, operation.items);
        const commands = operation.kind === "clipboard.cut"
          ? planTimelineEdit(context, { ...operation, kind: "timeline.remove" }).commands
          : [];
        const receipt = commit(commands, { count: clipboard.count });
        this.#clipboard = clipboard;
        return this.#clipboardChanged(receipt);
      }
      case "clipboard.paste": {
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
        const medium = interpretation.picture === undefined ? "audio" : "picture";
        const placement = placePresent(operation, medium, at, length);
        const item = identity("media");
        const materialization = createMediaAssetMaterialization(placement.project, {
          itemId: item, asset, interpretation, track: placement.track, at, duration: length,
          ...(operation.layout === undefined ? {} : { picture: { layout: operation.layout } }),
        });
        return commit([...placement.commands, ...materialization.commands], { item, track: placement.track });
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
        const item = identity("component");
        const initialLayout = offering.value.layout;
        const layout = typeof initialLayout === "function" ? initialLayout(structuredClone(composition.canvas)) : initialLayout;
        if (layout !== undefined || typeof initialLayout === "function") {
          assertNlePictureLayout(layout, `Component offering ${offering.package}#${offering.id} layout`);
        }
        const creation = {
          id: item, track: placement.track,
          ...(operation.name === undefined ? {} : { name: operation.name }),
          component: offering.value.component,
          parameters: mergeOfferingParameters(offering.value.parameters, operation.parameters),
          at, duration: length, ...(layout === undefined ? {} : { layout }),
        };
        let materialization = createComponentMaterialization(placement.project, creation);
        const seeds = Object.entries(operation.media ?? {});
        if (seeds.length > 0) {
          const draft = applyNleTransaction(placement.project, materialization);
          const inputs = this.#packages.authoring.componentMediaInputs(createNleComponentAuthoringContext(draft, item));
          const bindings = await Promise.all(seeds.map(async ([slot, media]) => {
            const input = inputs.find(candidate => candidate.slot === slot);
            if (input === undefined) throw new Error(`NLE Component ${item} does not declare Media input ${slot}.`);
            const binding = await this.#resolveMediaBinding(media);
            if (!acceptsNleComponentMedia(input, binding.interpretation)) {
              throw new Error(`Project Media ${media} does not satisfy Component ${item} input ${slot}.`);
            }
            return [slot, binding.asset] as const;
          }));
          materialization = createComponentMaterialization(placement.project, { ...creation, media: Object.fromEntries(bindings) });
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
        const item = identity("adjust");
        const materialization = createAdjustMaterialization(placement.project, {
          id: item, track: placement.track, at: start, duration: length,
          ...(operation.name === undefined ? {} : { name: operation.name }),
          operator: offering.value.operator,
          parameters: mergeOfferingParameters(offering.value.parameters, operation.parameters),
        });
        return commit([...placement.commands, ...materialization.commands], { item, track: placement.track });
      }
      case "process.materialize": {
        const offering = this.#packages.process(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Process offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const { medium, operator, parameters: baseParameters, timing } = offering;
        const parameters = mergeOfferingParameters(baseParameters, operation.parameters);
        const { items, before } = operation;
        if (items.length === 0 || new Set(items).size !== items.length || (before !== undefined && items.length !== 1)) {
          throw new Error("NLE Studio Process requires distinct target Items and one target for an insertion anchor.");
        }
        const index = indexNleComposition(composition);
        const commands = items.map((id): Extract<NleCommand, { kind: "process.add" }> => {
          const located = index.item(id);
          if (located === undefined || located.item.kind !== "present" || located.item[medium] === undefined) {
            throw new Error(`NLE Studio Process ${operation.offering} requires Item ${id} to be a Present with ${medium} in ${composition.id}.`);
          }
          const { item, track } = located;
          if (lockedTracks.has(track.id)) throw new Error(`NLE Studio Item ${id} is on locked Track ${track.name ?? track.id}.`);
          return { kind: "process.add", item: id, medium, process: {
            id: identity("process"), operator, parameters, enabled: true,
            controlTime: timing ?? nleLinearTimeMapping(item.duration),
          }, ...(before === undefined ? {} : { before }) };
        });
        const first = commands[0]!;
        return commit(commands, { count: commands.length,
          ...(commands.length === 1 ? { item: first.item, process: first.process.id } : {}) });
      }
      case "process.enable":
      case "process.move":
      case "process.timing":
      case "process.remove": {
        const item = currentItems().find(entry => entry.id === operation.item);
        const process = item?.kind === "present" ? item[operation.medium]?.processes?.find(entry => entry.id === operation.process)
          : undefined;
        if (item === undefined || process === undefined) {
          throw new Error(`NLE Item ${operation.item} has no ${operation.medium} Process ${operation.process}.`);
        }
        const address = { item: operation.item, medium: operation.medium };
        const result = { item: operation.item, process: operation.process };
        if (operation.kind === "process.enable") {
          return commit(process.enabled === operation.enabled ? [] : [{
            kind: "process.replace", ...address, process: { ...process, enabled: operation.enabled },
          }], result);
        }
        if (operation.kind === "process.timing") {
          const timing = process.controlTime;
          if (operation.edge === "mapping") {
            if (timing === undefined || "pieces" in timing) return commit([], result);
            return commit([{ kind: "process.retime", ...address, id: process.id,
              controlTime: { ...resolveNleProcessTime(timing, item.duration), controlDuration: timing.controlDuration },
            }], result);
          }
          const controlDuration = nleProcessControlDuration(timing, item.duration);
          return commit([{ kind: "process.retime", ...address, id: process.id, controlTime: {
            edge: operation.edge, controlDuration,
            duration: duration ?? (timing !== undefined && "edge" in timing ? timing.duration : controlDuration),
          } }], result);
        }
        if (operation.kind === "process.remove") return commit([{ kind: "process.remove", ...address, id: process.id }], result);
        return commit(operation.before === process.id ? [] : [{
          kind: "process.move", ...address, id: process.id, ...(operation.before === undefined ? {} : { before: operation.before }),
        }], result);
      }
      case "transition.materialize": {
        const offering = this.#packages.transition(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Transition offering ${operation.package}#${operation.offering} is not selected.`);
        }
        const items = "items" in operation ? currentItems().filter(item => operation.items.includes(item.id))
          .sort((left, right) => compareExactTemporalValues(left.start, right.start)).map(item => item.id)
          : resolveTransitionCut(composition, operation.track, operation.at);
        const [outgoing, incoming] = items;
        if (!outgoing || !incoming || items.length !== 2) throw new Error("NLE Studio Transition requires two Items in the active Composition.");
        const transition = identity("transition");
        const commands = planTimelineTransitionMaterialization(context, {
          id: transition, outgoing, incoming,
          operator: offering.value.operator,
          parameters: mergeOfferingParameters(offering.value.parameters, operation.parameters),
          duration: duration ?? offering.value.duration,
        }, duration === undefined);
        return commit(commands, { transition });
      }
      case "transition.replace":
      case "transition.resize":
      case "transition.remove": {
        const transition = composition.transitions.find(value => value.id === operation.transition);
        if (transition === undefined) throw new Error(`Unknown NLE Transition ${operation.transition} in ${composition.id}.`);
        const result = { transition: transition.id };
        if (operation.kind === "transition.remove") return commit([{ kind: "transition.remove", id: transition.id }], result);
        if (operation.kind === "transition.resize") return commit([{
          kind: "transition.replace", transition: { ...transition, duration: operation.duration },
        }], result);
        const offering = this.#packages.transition(operation.package, operation.offering);
        if (offering === undefined) {
          throw new Error(`NLE Studio Transition offering ${operation.package}#${operation.offering} is not selected.`);
        }
        return commit([{
          kind: "transition.replace", transition: {
            ...transition, duration: duration ?? transition.duration,
            operator: offering.value.operator,
            parameters: mergeOfferingParameters(offering.value.parameters, operation.parameters),
          },
        }], result);
      }
      case "matte.bind": return commit([planMatteBinding(composition, operation.content, operation.source)], undefined);
      case "matte.remove": {
        if (!composition.mattes.some(value => value.id === operation.matte)) {
          throw new Error(`Unknown NLE Matte ${operation.matte} in ${composition.id}.`);
        }
        return commit([{ kind: "matte.remove", id: operation.matte }], undefined);
      }
      case "composition.materialize": {
        const source = project.compositions.find(entry => entry.id === operation.source);
        if (source === undefined) throw new Error(`Unknown NLE Composition ${operation.source}.`);
        const at = operation.at;
        const placement = placePresent(operation, "picture", at, nleCompositionDuration(project, source));
        const item = identity("composition");
        const materialization = createCompositionMaterialization(placement.project, {
          id: item, track: placement.track, composition: source.id, at,
        });
        return commit([...placement.commands, ...materialization.commands], { item, track: placement.track });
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
      case "audio.detach": {
        const plan = planAudioDetachment(context, operation.item, operation.track);
        return commit(plan.commands, { item: plan.item, track: plan.track });
      }
      case "component-media.bind":
      case "component-media.unbind": {
        const located = indexNleProject(project).item(operation.item);
        if (located === undefined || located.composition.id !== composition.id
          || located.item.kind !== "present" || located.item.source !== "component") {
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
    return { kind: "delivery", ...observation, result: {
      resource: `api/resources/${encodeURIComponent(observation.handle)}`, mediaType: observation.result.resource.mediaType,
      execution: observation.result.execution,
    } };
  }

  async startAction(request: NleStudioActionRequest): Promise<NleStudioActionObservation> {
    this.#assertOpen();
    if ("expectedMediaGeneration" in request) {
      if (this.#mediaViews === undefined) throw new Error("NLE Studio Media views are unavailable.");
      return mediaActionObservation(await this.#mediaViews.start(request));
    }
    if (request.kind === "audio.source-preview") {
      const previews = this.#renderedAudio;
      if (previews === undefined) throw new Error("NLE Studio rendered Audio previews are unavailable.");
      const readSource = async () => {
        const catalog = await this.#project.assets.observe();
        this.#assertOpen();
        const { project, revision } = this.#projectLease.service.snapshot();
        if (!project.compositions.some(value => value.id === request.target.composition)) {
          throw new Error(`NLE Studio has no Composition ${request.target.composition}.`);
        }
        if (renderedPreviewVersion(revision, catalog.generation, this.#fileGeneration, request.target) !== request.version) {
          throw new Error("The Audio source changed before preview sampling.");
        }
        return project;
      };
      const project = await readSource();
      return previews.start(request, project, async () => { await readSource(); });
    }
    if (request.kind === "picture.source-preview") {
      const previews = this.#renderedPreviews;
      if (previews === undefined) throw new Error("NLE Studio rendered Picture previews are unavailable.");
      const { target } = request;
      const readSource = async () => {
        const catalog = await this.#project.assets.observe();
        this.#assertOpen();
        const { project, revision } = this.#projectLease.service.snapshot();
        const composition = project.compositions.find(value => value.id === target.composition);
        if (composition === undefined) throw new Error(`NLE Studio has no Composition ${target.composition}.`);
        if (renderedPreviewVersion(revision, catalog.generation, this.#fileGeneration, target) !== request.version) {
          throw new Error("The Picture source changed before preview sampling.");
        }
        if (target.kind === "composition") return { project, subject: { composition } };
        const item = composition.tracks.flatMap(track => track.items).find(value => value.id === target.item);
        if (item?.kind !== "present" || item.source !== "component" || item.picture === undefined) {
          throw new Error(`NLE Composition ${composition.id} has no Picture Component ${target.item}.`);
        }
        return { project, subject: { composition, item } };
      };
      const { project, subject } = await readSource();
      return previews.start(request, project, subject, async () => { await readSource(); });
    }
    const snapshot = this.#projectLease.service.snapshot();
    if (snapshot.revision !== request.expectedProjectRevision) {
      throw new NleEditingSurfaceRevisionConflict(request.expectedProjectRevision, snapshot.revision);
    }
    if (this.#delivery === undefined) throw new Error("NLE Studio video delivery is unavailable.");
    const handle = await this.#delivery.start({
      document: this.#projectDocument, destination: request.destination, profile: request.profile, snapshot: snapshot.project,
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
    const renderedPreview = this.#renderedPreviews?.observe(handle);
    if (renderedPreview !== undefined) return renderedPreview;
    const renderedAudio = this.#renderedAudio?.observe(handle);
    if (renderedAudio !== undefined) return renderedAudio;
    const media = this.#mediaViews?.observe(handle);
    if (media !== undefined) return mediaActionObservation(media);
    throw new Error(`NLE Studio Action ${handle} is unavailable in this Session.`);
  }

  cancelAction(handle: string): NleStudioActionObservation {
    this.#assertOpen();
    if (this.#deliveryHandles.has(handle)) return this.#deliveryObservation(this.#delivery!.cancel(handle));
    const renderedPreview = this.#renderedPreviews?.cancel(handle);
    if (renderedPreview !== undefined) return renderedPreview;
    const renderedAudio = this.#renderedAudio?.cancel(handle);
    if (renderedAudio !== undefined) return renderedAudio;
    const media = this.#mediaViews?.cancel(handle);
    if (media !== undefined) return mediaActionObservation(media);
    throw new Error(`NLE Studio Action ${handle} is unavailable in this Session.`);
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

  reload(): Promise<NleStudioOperationReceipt> {
    return this.#withProjectFile(async () => {
      await nleProjectOwnerProvider.reload(this.#context, this.#projectDocument, this.#projectLease.service);
      return {
        operation: "document.reload",
        status: this.#status(),
        projectChanged: true,
        invalidated: ["project", "timeline", "canvas", "inspector", "media", "preview"],
      };
    });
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

  async updatePreviewLease(input: {
    readonly busy?: boolean;
    readonly playheadFrame?: number;
    readonly cooldownMs?: number;
    readonly slowFrame?: number;
    readonly durationMs?: number;
    readonly action?: "prerender" | "clear";
  }): Promise<void> {
    this.#assertOpen();
    const coordinator = this.programme?.segments;
    if (coordinator === undefined) return;
    const composition = this.#editing.activeComposition;
    if (input.action === "clear") {
      await coordinator.clearCache();
      return;
    }
    if (input.action === "prerender") {
      coordinator.prerenderHeavySegments(this.#projectDocument, composition);
      return;
    }
    if (input.busy !== undefined || input.playheadFrame !== undefined || input.cooldownMs !== undefined) {
      coordinator.setForegroundBusy(
        this.#foregroundLeaseId,
        input.busy === true,
        input.playheadFrame,
        input.cooldownMs,
      );
    }
    if (typeof input.slowFrame === "number" && Number.isFinite(input.slowFrame)
      && typeof input.durationMs === "number" && Number.isFinite(input.durationMs)) {
      coordinator.reportSlowFrame(this.#projectDocument, composition, Math.floor(input.slowFrame), input.durationMs);
    }
  }

  async close(): Promise<void> {
    if (this.closed.aborted) return;
    await this.#autoSave?.flush();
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
        this.programme?.close(), this.#mediaViews?.close()]);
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
  readonly mediaTools?: LocalMediaToolchainOptions;
  readonly assertMediaUnused?: AssertMediaUnused;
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
      const delivery = options.deliveryExecutor === undefined ? undefined
        : projectDeliveryService(project, options.deliveryExecutor);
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
