import { checkItemAnimations } from "./animation-authoring.js";
import { snapshotNleProject } from "../project-changes.js";
import type { NleCommand, NleTransaction } from "../transaction.js";
import type { NleDraftEdit, NleDraftProjection } from "./draft-types.js";
import { planNleSpatialEdit } from "../spatial-authoring.js";
import { findNleComposition } from "../project.js";
import { indexNleProject } from "../indexing.js";
import { type NleProjectService } from "../service.js";
import { flattenNlePictureTracks, type NlePictureTransition, type NleProject } from "../types.js";
import { allNleCanvasAffordances, assertNleSpatialEditAllowed, projectNleCanvas, resolveNleSpatialItemCapabilities } from "./canvas.js";
import { allNleTimelineAffordances, resolveNleTimelineItemCapabilities } from "./capabilities.js";
import { assertNleProjectEditAllowed } from "./guard.js";
import { createNleInspectorPresentationHost, type NleInspectorPackageMessage, type NleInspectorPresentationContribution } from "./inspector.js";
import { mergeNleTimelineItemObservations, projectNleTimeline } from "./projection.js";
import type { NleAuthoringHost } from "./authoring.js";
import type { NleComponentDefinitions } from "./component-definition.js";
import type { NleCanvasAffordancePolicy, NleTimelineAffordancePolicy, NleTimelineItemObservation } from "./projection-types.js";
import type {
  NleEditingContext,
  NleEditingSurfaceChange,
  NleEditingSurfaceCommand,
  NleEditingSurfaceListener,
  NleEditingSurfaceObservation,
  NleEditingSurfaceObservationRequest,
  NleEditingSurfaceOpen,
  NleEditingSurfaceReceipt,
  NleEditingSurfaceStatus,
} from "./types.js";

export class NleEditingSurfaceRevisionConflict extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`NLE Project changed: expected revision ${expected}, found ${actual}.`);
    this.name = "NleEditingSurfaceRevisionConflict";
  }
}

export type NleEditingSurfaceOptions = {
  readonly context?: NleEditingContext;
  readonly authoring?: NleAuthoringHost;
  readonly componentDefinitions?: NleComponentDefinitions;
  readonly inspectorPresentations?: readonly NleInspectorPresentationContribution[];
  readonly packageMessage?: NleInspectorPackageMessage;
  readonly timelinePolicy?: NleTimelineAffordancePolicy;
  readonly canvasPolicy?: NleCanvasAffordancePolicy;
};

/**
 * Editing port over an open Project Service and caller-supplied editing context.
 * It owns no author facts, persistence, transport or audiovisual Action lifecycle.
 */
export class NleEditingSurface {
  readonly #projectService: NleProjectService;
  #options: NleEditingSurfaceOptions;
  #inspector: ReturnType<typeof createNleInspectorPresentationHost>;
  readonly #listeners = new Set<NleEditingSurfaceListener>();
  readonly #unsubscribeProject: () => void;
  #closed = false;
  #draft: { id: string; baseRevision: number; base: NleProject; context: string;
    sequence: number; payload: string; project?: NleProject; commands?: readonly NleCommand[] } | undefined;
  readonly #closedDrafts = new Set<string>();
  readonly #draftCommits = new Map<string, { payload: string; receipt: NleEditingSurfaceReceipt }>();

  constructor(
    projectService: NleProjectService,
    options: NleEditingSurfaceOptions = {},
  ) {
    this.#projectService = projectService;
    this.#options = options;
    this.#inspector = createNleInspectorPresentationHost(
      options.inspectorPresentations ?? [], options.authoring, options.componentDefinitions, options.packageMessage,
    );
    this.#unsubscribeProject = projectService.subscribe((change) => {
      if (this.#draft !== undefined && this.#draft.baseRevision !== this.#projectService.snapshot().revision) {
        this.#closeDraftId(this.#draft.id);
        this.#draft = undefined;
      }
      this.#emit({ kind: change.kind, status: this.status() });
    });
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("NLE Editing Surface is closed.");
  }

  #emit(change: NleEditingSurfaceChange): void {
    for (const listener of this.#listeners) {
      try {
        listener(structuredClone(change));
      } catch {
        // Observation cannot veto an accepted owner mutation.
      }
    }
  }

  #requireProjectRevision(expected: number): void {
    const actual = this.#projectService.snapshot().revision;
    if (expected !== actual) throw new NleEditingSurfaceRevisionConflict(expected, actual);
  }

  status(): NleEditingSurfaceStatus {
    this.#assertOpen();
    const project = this.#projectService.snapshot();
    return {
      projectRevision: project.revision,
      projectDirty: project.dirty,
      projectHistory: { canUndo: project.canUndo, canRedo: project.canRedo },
    };
  }

  subscribe(listener: NleEditingSurfaceListener): () => void {
    this.#assertOpen();
    if (typeof listener !== "function") throw new Error("NLE Editing Surface listener must be a function.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  transitionTitle(transition: NlePictureTransition, locale?: string): string {
    this.#assertOpen();
    return this.#inspector.transitionTitle(transition, locale);
  }

  /** Hot-swap package-derived authoring, component definitions, and inspector presentations without resetting document state. */
  updatePackages(
    packages: Pick<NleEditingSurfaceOptions, "authoring" | "componentDefinitions" | "inspectorPresentations" | "packageMessage">,
  ): void {
    this.#assertOpen();
    this.#options = { ...this.#options, ...packages };
    this.#inspector = createNleInspectorPresentationHost(
      this.#options.inspectorPresentations ?? [],
      this.#options.authoring,
      this.#options.componentDefinitions,
      this.#options.packageMessage,
    );
  }

  #observations(
    project: NleProject, editing: NleEditingContext, extra: readonly NleTimelineItemObservation[], locale?: string,
  ): readonly NleTimelineItemObservation[] {
    const composition = findNleComposition(project, editing.activeComposition);
    const text = this.#options.componentDefinitions?.text(project, composition) ?? [];
    const titles = [
      ...flattenNlePictureTracks(composition.picture.tracks),
      ...(composition.picture.signals ?? []),
      ...composition.audio.tracks,
    ].flatMap(track => track.items.flatMap(item => {
      const title = this.#inspector.itemTitle(item, locale);
      return title === undefined ? [] : [{ item: item.id, title }];
    }));
    return mergeNleTimelineItemObservations([...text, ...titles, ...extra]);
  }

  #context(project: NleProject): NleEditingContext {
    return this.#options.context ?? { activeComposition: project.rootComposition, lockedTracks: new Set() };
  }

  #open(observations: readonly NleTimelineItemObservation[], locale?: string): NleEditingSurfaceOpen {
    const project = this.#projectService.snapshot();
    const editing = this.#context(project.project);
    const merged = this.#observations(project.project, editing, observations, locale);
    const timelineCapabilities = resolveNleTimelineItemCapabilities(project.project, editing);
    const spatialCapabilities = resolveNleSpatialItemCapabilities(project.project, editing);
    return {
      status: this.status(),
      project,
      timelineCapabilities,
      spatialCapabilities,
      timeline: projectNleTimeline(
        project.project,
        editing,
        merged,
        timelineCapabilities,
        this.#options.timelinePolicy ?? allNleTimelineAffordances,
        this.#options.componentDefinitions,
      ),
      canvas: projectNleCanvas(
        project.project,
        editing,
        merged,
        spatialCapabilities,
        this.#options.canvasPolicy ?? allNleCanvasAffordances,
      ),
    };
  }

  observe(request: NleEditingSurfaceObservationRequest, locale?: string): NleEditingSurfaceObservation {
    this.#assertOpen();
    if (request.kind === "status") return { kind: "status", value: this.status() };
    const extra = "observations" in request ? request.observations ?? [] : [];
    if (request.kind === "open") return { kind: "open", value: this.#open(extra, locale) };
    const project = this.#projectService.snapshot().project;
    const editing = this.#context(project);
    if (request.kind === "transition-inspector") {
      return { kind: request.kind, value: this.#inspector.transitionScene(project, editing, request.transition, locale) };
    }
    if (request.kind === "track-inspector") {
      return { kind: request.kind, value: this.#inspector.trackScene(project, editing, request.track, locale) };
    }
    if (request.kind === "audio-mix-inspector") {
      return { kind: request.kind, value: this.#inspector.audioMixScene(project, editing, locale) };
    }
    const observations = this.#observations(project, editing, extra, locale);
    if (request.kind === "timeline") {
      const capabilities = resolveNleTimelineItemCapabilities(project, editing);
      return { kind: "timeline", value: projectNleTimeline(
        project, editing, observations, capabilities,
        this.#options.timelinePolicy ?? allNleTimelineAffordances,
        this.#options.componentDefinitions,
      ) };
    }
    if (request.kind === "canvas") {
      const capabilities = resolveNleSpatialItemCapabilities(project, editing);
      return { kind: "canvas", value: projectNleCanvas(
        project, editing, observations, capabilities,
        this.#options.canvasPolicy ?? allNleCanvasAffordances,
      ) };
    }
    return {
      kind: "inspector",
      value: this.#inspector.scene(project, editing, request.item, observations, locale),
    };
  }

  #plan(project: NleProject, editing: NleEditingContext, command: NleDraftEdit) {
    let transaction: NleTransaction;
    switch (command.kind) {
      case "project.transact":
        transaction = { commands: command.commands };
        break;
      case "inspector.edit":
        transaction = this.#inspector.planEdit(project, editing, command.item, command.section, command.field, command.value);
        break;
      case "inspector.invoke":
        transaction = this.#inspector.planRowAction(project, editing, command.item, command);
        break;
      case "inspector.list":
        transaction = this.#inspector.planListEdit(project, editing, command.item, command);
        break;
      case "inspector.curve":
        transaction = this.#inspector.planCurveEdit(project, editing, command.item, command);
        break;
      case "inspector.wheel":
        transaction = this.#inspector.planWheelEdit(project, editing, command.item, command.section, command.edit);
        break;
      case "transition-inspector.edit":
        transaction = this.#inspector.planTransitionEdit(project, editing, command.transition, command.section, command.field, command.value);
        break;
      case "track-inspector.edit":
        transaction = this.#inspector.planTrackProcessEdit(project, editing, command.track, command.process, command.section, command.field, command.value);
        break;
      case "audio-mix-inspector.edit":
        transaction = this.#inspector.planBusProcessEdit(project, editing, command.bus, command.process, command.section, command.field, command.value);
        break;
      case "spatial.edit": {
        const capabilities = resolveNleSpatialItemCapabilities(project, editing);
        assertNleSpatialEditAllowed(capabilities, command.item, command.edit);
        const track = indexNleProject(project).item(command.item)!.track.id;
        const scope = editing.layoutLinkedTracks?.has(track) ? "track" : "item";
        transaction = planNleSpatialEdit(project, command.item, command.edit, scope);
        break;
      }
      default: {
        const unknown: never = command;
        throw new Error(`Unknown NLE Editing Surface command: ${String((unknown as { kind?: unknown }).kind)}.`);
      }
    }

    const isInspectorEdit = command.kind.startsWith("inspector.")
      || command.kind === "transition-inspector.edit"
      || command.kind === "track-inspector.edit"
      || command.kind === "audio-mix-inspector.edit";
    if (isInspectorEdit && transaction.commands.length === 0) {
      return { project, commands: [] };
    }
    const completed = assertNleProjectEditAllowed(editing, project, transaction, command.kind === "project.transact"
      ? resolveNleTimelineItemCapabilities(project, editing) : undefined);
    this.#options.componentDefinitions?.assertProject(completed);
    this.#options.authoring?.assertOperatorParameterRecords(completed);
    return { project: completed, commands: transaction.commands };
  }

  command(command: NleEditingSurfaceCommand): NleEditingSurfaceReceipt {
    this.#assertOpen();
    this.#requireProjectRevision(command.expectedProjectRevision);
    const project = this.#projectService.snapshot().project;
    const editing = this.#context(project);
    const invalidated = ["timeline", "canvas", "inspector", "programme"] as const;

    if (command.kind === "project.undo" || command.kind === "project.redo") {
      if (command.kind === "project.undo") this.#projectService.undo(command.expectedProjectRevision);
      else this.#projectService.redo(command.expectedProjectRevision);
      return { status: this.status(), projectChanged: true, invalidated };
    }

    const transaction = this.#plan(project, editing, command);

    const isInspectorEdit = command.kind.startsWith("inspector.")
      || command.kind === "transition-inspector.edit"
      || command.kind === "track-inspector.edit"
      || command.kind === "audio-mix-inspector.edit";
    if (isInspectorEdit && transaction.commands.length === 0) {
      return { status: this.status(), projectChanged: false, invalidated: [] };
    }
    if (this.#options.authoring) checkItemAnimations(this.#options.authoring, project, transaction.project);
    this.#projectService.transact({ expectedRevision: command.expectedProjectRevision, commands: transaction.commands });
    return { status: this.status(), projectChanged: true, invalidated };
  }

  #draftContext(project: NleProject): string {
    const context = this.#context(project);
    return JSON.stringify([context.activeComposition, [...context.lockedTracks].sort(), [...(context.layoutLinkedTracks ?? [])].sort()]);
  }

  beginDraft(id: string, expectedRevision: number): NleDraftProjection {
    this.#assertOpen(); this.#requireProjectRevision(expectedRevision);
    if (typeof id !== "string" || id.length === 0 || id.length > 128 || this.#closedDrafts.has(id)) throw new Error("NLE draft identity is unavailable.");
    if (this.#draft !== undefined) {
      if (this.#draft.id === id && this.#draft.baseRevision === expectedRevision) return this.#draftProjection();
      throw new Error("Finish the current NLE draft before opening another.");
    }
    const base = this.#projectService.snapshot().project;
    this.#draft = { id, baseRevision: expectedRevision, base, context: this.#draftContext(base), sequence: 0, payload: "[]" };
    return this.#draftProjection();
  }

  #draftProjection(): NleDraftProjection {
    const { id, baseRevision, sequence } = this.#draft!;
    return { id, baseRevision, sequence };
  }

  #requireDraft(id: string) {
    this.#assertOpen();
    const draft = this.#draft;
    if (draft === undefined || draft.id !== id) throw new Error("NLE draft is no longer available.");
    this.#requireProjectRevision(draft.baseRevision);
    if (draft.context !== this.#draftContext(draft.base)) throw new Error("NLE editing context changed during the draft.");
    return draft;
  }

  replaceDraft(id: string, sequence: number, edits: readonly NleDraftEdit[]): NleDraftProjection {
    const draft = this.#requireDraft(id);
    if (!Number.isSafeInteger(sequence) || sequence <= 0 || sequence < draft.sequence) throw new Error("NLE draft sequence is stale or invalid.");
    if (!Array.isArray(edits) || edits.length === 0 || edits.length > 256) throw new Error("NLE draft requires a bounded set of edits.");
    const payload = JSON.stringify(edits);
    if (sequence === draft.sequence && payload !== draft.payload) throw new Error("NLE draft sequence identifies different edits.");
    draft.sequence = sequence; draft.payload = payload;
    delete draft.project; delete draft.commands;
    let project = draft.base;
    const commands: NleCommand[] = [];
    for (const edit of edits) {
      const planned = this.#plan(project, this.#context(project), edit);
      project = planned.project; commands.push(...planned.commands);
    }
    if (commands.length === 0) {
      draft.project = draft.base;
      draft.commands = [];
    } else if (edits.length > 1) {
      const completed = assertNleProjectEditAllowed(this.#context(draft.base), draft.base, { commands });
      this.#options.componentDefinitions?.assertProject(completed);
      this.#options.authoring?.assertOperatorParameterRecords(completed);
      draft.project = completed;
      draft.commands = commands;
    } else {
      draft.project = project;
      draft.commands = commands;
    }
    return this.#draftProjection();
  }

  draftStatus(): NleDraftProjection | undefined {
    this.#assertOpen();
    return this.#draft === undefined ? undefined : this.#draftProjection();
  }

  draftSnapshot(): (NleDraftProjection & { readonly project: NleProject }) | undefined {
    const draft = this.#draft;
    if (draft?.project === undefined || draft.baseRevision !== this.#projectService.snapshot().revision
      || draft.context !== this.#draftContext(draft.base)) return undefined;
    return { ...this.#draftProjection(), project: snapshotNleProject(draft.project) };
  }

  commitDraft(id: string, sequence: number, edits: readonly NleDraftEdit[], operationId: string): NleEditingSurfaceReceipt {
    this.#assertOpen();
    if (typeof operationId !== "string" || operationId.length === 0 || operationId.length > 128) throw new Error("NLE draft commit identity is invalid.");
    const payload = JSON.stringify([id, sequence, edits]);
    const previous = this.#draftCommits.get(operationId);
    if (previous !== undefined) {
      if (previous.payload !== payload) throw new Error("NLE commit identity identifies different edits.");
      return structuredClone(previous.receipt);
    }
    this.replaceDraft(id, sequence, edits);
    const draft = this.#draft!;
    this.#draft = undefined;
    let receipt: NleEditingSurfaceReceipt;
    try {
      if (draft.project && this.#options.authoring) checkItemAnimations(this.#options.authoring, draft.base, draft.project);
      if (draft.commands!.length > 0) this.#projectService.transact({ expectedRevision: draft.baseRevision, commands: draft.commands! });
      receipt = { status: this.status(), projectChanged: draft.commands!.length > 0,
        invalidated: draft.commands!.length > 0 ? ["timeline", "canvas", "inspector", "programme"] : [] };
    } catch (error) { this.#draft = draft; throw error; }
    this.#closeDraftId(id);
    this.#draftCommits.set(operationId, { payload, receipt: structuredClone(receipt) });
    if (this.#draftCommits.size > 64) this.#draftCommits.delete(this.#draftCommits.keys().next().value!);
    return receipt;
  }

  #closeDraftId(id: string): void {
    this.#closedDrafts.add(id);
  }

  cancelDraft(id: string): void {
    this.#assertOpen();
    if (this.#draft?.id === id) { this.#draft = undefined; this.#closeDraftId(id); }
    else if (!this.#closedDrafts.has(id)) throw new Error("NLE draft is no longer available.");
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#draft = undefined;
    this.#closedDrafts.clear(); this.#draftCommits.clear();
    this.#unsubscribeProject();
    this.#listeners.clear();
  }
}

export function openNleEditingSurface(
  projectService: NleProjectService,
  options: NleEditingSurfaceOptions = {},
): NleEditingSurface {
  return new NleEditingSurface(projectService, options);
}
