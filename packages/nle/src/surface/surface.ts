import {
  changedNleAddresses,
  nleAddressesOverlap,
  NleRevisionConflict,
  type NleAddress,
} from "../index.js";
import { findNleComposition } from "../project.js";
import { snapshotNleProject } from "../project-changes.js";
import type { NleProjectService } from "../service.js";
import { planNleSpatialEdit } from "../spatial-authoring.js";
import type { NleCommand, NleTransaction } from "../transaction.js";
import { flattenNlePictureTracks, type NlePictureTransition, type NleProject } from "../types.js";
import type { NleAuthoringHost } from "./authoring.js";
import { checkItemAnimations } from "./animation-authoring.js";
import { resolveNleTimelineItemCapabilities } from "./capabilities.js";
import { assertNleSpatialEditAllowed, projectNleCanvas, resolveNleSpatialItemCapabilities } from "./canvas.js";
import type { NleComponentDefinitions } from "./component-definition.js";
import type { NleDraftEdit, NleDraftProjection } from "./draft-types.js";
import { assertNleProjectEditAllowed } from "./guard.js";
import { createNleInspectorPresentationHost, type NleInspectorComponentMessage, type NleInspectorPresentationContribution } from "./inspector.js";
import { mergeNleTimelineItemObservations, projectNleTimeline } from "./projection.js";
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

const allNleTimelineAffordances: NleTimelineAffordancePolicy = {
  move: true, trimStart: true, trimEnd: true, split: true,
};
const allNleCanvasAffordances: NleCanvasAffordancePolicy = {
  translatePose: true, resizePose: true, rotatePose: true,
};

export class NleEditingSurfaceRevisionConflict extends NleRevisionConflict {
  constructor(readonly expected: string, readonly actual: string) {
    super(
      `NLE Editing Surface changed: expected revision ${expected}, found ${actual}.`,
      { expected, actual },
    );
  }
}

export type NleEditingSurfaceOptions = {
  readonly session?: string;
  readonly context?: NleEditingContext;
  readonly authoring?: NleAuthoringHost;
  readonly componentDefinitions?: NleComponentDefinitions;
  readonly inspectorPresentations?: readonly NleInspectorPresentationContribution[];
  readonly componentMessage?: NleInspectorComponentMessage;
  readonly timelinePolicy?: NleTimelineAffordancePolicy;
  readonly canvasPolicy?: NleCanvasAffordancePolicy;
};

type ActiveDraft = {
  id: string;
  baseRevision: string;
  base: NleProject;
  context: string;
  sequence: number;
  payload: string;
  edits?: readonly NleDraftEdit[];
  project?: NleProject;
  commands?: readonly NleCommand[];
  addresses?: ReadonlySet<NleAddress>;
};

let fallbackSurfaceSessionSeq = 0;

/**
 * Editing port over an open write-through NLE Project Service and caller-supplied editing context.
 * Holds only session-scoped interaction state (including address-aware live `#draft` rebase).
 */
export class NleEditingSurface {
  readonly #projectService: NleProjectService;
  readonly #session: string;
  #options: NleEditingSurfaceOptions;
  #inspector: ReturnType<typeof createNleInspectorPresentationHost>;
  readonly #listeners = new Set<NleEditingSurfaceListener>();
  readonly #unsubscribeProject: () => void;
  #closed = false;
  #draft: ActiveDraft | undefined;
  readonly #closedDrafts = new Set<string>();
  readonly #draftCommits = new Map<string, { payload: string; receipt: NleEditingSurfaceReceipt }>();

  constructor(
    projectService: NleProjectService,
    options: NleEditingSurfaceOptions = {},
  ) {
    this.#projectService = projectService;
    this.#session = options.session ?? `surface-${++fallbackSurfaceSessionSeq}`;
    this.#options = options;
    this.#inspector = createNleInspectorPresentationHost(
      options.inspectorPresentations ?? [], options.authoring, options.componentDefinitions, options.componentMessage,
    );
    this.#unsubscribeProject = projectService.subscribe((change) => {
      this.#reconcileDraftOnProjectChange(change.revision, change.snapshot.project, change.changed, change.session);
      this.#emit({
        kind: change.kind,
        status: this.status(),
        ...(change.session === undefined ? {} : { session: change.session }),
      });
    });
  }

  get session(): string {
    return this.#session;
  }

  #reconcileDraftOnProjectChange(
    nextRevision: string,
    nextProject: NleProject,
    changed: ReadonlySet<NleAddress> | "all",
    sourceSession?: string,
  ): void {
    const draft = this.#draft;
    if (draft === undefined || draft.baseRevision === nextRevision) return;
    const collides = sourceSession === this.#session
      || changed === "all"
      || (draft.addresses !== undefined && nleAddressesOverlap(changed, draft.addresses));
    if (collides) {
      this.#closeDraftId(draft.id);
      this.#draft = undefined;
      return;
    }
    // Unrelated external edit: seamlessly rebase live draft onto the latest accepted snapshot.
    const nextContext = this.#draftContext(nextProject);
    if (nextContext !== draft.context) {
      this.#closeDraftId(draft.id);
      this.#draft = undefined;
      return;
    }
    if (draft.edits === undefined || draft.edits.length === 0) {
      draft.base = nextProject;
      draft.baseRevision = nextRevision;
      return;
    }
    try {
      const replanned = this.#applyDraftEdits(nextProject, draft.edits);
      draft.base = nextProject;
      draft.baseRevision = nextRevision;
      draft.project = replanned.project;
      draft.commands = replanned.commands;
      draft.addresses = replanned.addresses;
    } catch {
      this.#closeDraftId(draft.id);
      this.#draft = undefined;
    }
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

  status(): NleEditingSurfaceStatus {
    this.#assertOpen();
    const project = this.#projectService.snapshot();
    return {
      revision: project.revision,
      history: this.#projectService.history(this.#session),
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

  /** Hot-swap component-derived authoring, component definitions, and inspector presentations without resetting document state. */
  updateComponents(
    components: Pick<NleEditingSurfaceOptions, "authoring" | "componentDefinitions" | "inspectorPresentations" | "componentMessage">,
  ): void {
    this.#assertOpen();
    this.#options = { ...this.#options, ...components };
    this.#inspector = createNleInspectorPresentationHost(
      this.#options.inspectorPresentations ?? [],
      this.#options.authoring,
      this.#options.componentDefinitions,
      this.#options.componentMessage,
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
        transaction = this.#inspector.planRowAction(project, editing, command.target, command);
        break;
      case "inspector.list":
        transaction = this.#inspector.planListEdit(project, editing, command.target, command);
        break;
      case "inspector.curve":
        transaction = this.#inspector.planCurveEdit(project, editing, command.target, command);
        break;
      case "inspector.wheel":
        transaction = this.#inspector.planWheelEdit(project, editing, command.target, command.section, command.edit);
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
        transaction = planNleSpatialEdit(project, command.item, command.edit);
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
      return { project, commands: [] as readonly NleCommand[] };
    }
    const completed = assertNleProjectEditAllowed(editing, project, transaction, command.kind === "project.transact"
      ? resolveNleTimelineItemCapabilities(project, editing) : undefined);
    this.#options.componentDefinitions?.assertProject(completed);
    this.#options.authoring?.assertOperatorParameterRecords(completed);
    return { project: completed, commands: transaction.commands };
  }

  async command(command: NleEditingSurfaceCommand): Promise<NleEditingSurfaceReceipt> {
    this.#assertOpen();
    const invalidated = ["timeline", "canvas", "inspector", "programme"] as const;

    if (command.kind === "project.undo" || command.kind === "project.redo") {
      const direction = command.kind === "project.undo" ? "undo" : "redo";
      const result = await this.#projectService.step(this.#session, direction, command.expectedRevision);
      const changed = result.addresses.size > 0;
      return {
        status: this.status(),
        projectChanged: changed,
        invalidated: changed ? invalidated : [],
      };
    }

    const currentSnapshot = await this.#projectService.refresh();
    const project = currentSnapshot.project;
    const editing = this.#context(project);
    const transaction = this.#plan(project, editing, command);

    const isInspectorEdit = command.kind.startsWith("inspector.")
      || command.kind === "transition-inspector.edit"
      || command.kind === "track-inspector.edit"
      || command.kind === "audio-mix-inspector.edit";
    if (isInspectorEdit && transaction.commands.length === 0) {
      return { status: this.status(), projectChanged: false, invalidated: [] };
    }
    if (this.#options.authoring) checkItemAnimations(this.#options.authoring, project, transaction.project);
    const committed = await this.#projectService.transact(
      { expectedRevision: command.expectedRevision, commands: transaction.commands },
      this.#session,
    );
    return {
      status: this.status(),
      projectChanged: committed.addresses.size > 0,
      invalidated: committed.addresses.size > 0 ? invalidated : [],
    };
  }

  #draftContext(project: NleProject): string {
    const context = this.#context(project);
    return JSON.stringify([context.activeComposition, [...context.lockedTracks].sort()]);
  }

  #applyDraftEdits(base: NleProject, edits: readonly NleDraftEdit[]): {
    readonly project: NleProject;
    readonly commands: readonly NleCommand[];
    readonly addresses: ReadonlySet<NleAddress>;
  } {
    let project = base;
    const commands: NleCommand[] = [];
    for (const edit of edits) {
      const planned = this.#plan(project, this.#context(project), edit);
      project = planned.project;
      commands.push(...planned.commands);
    }
    if (commands.length === 0) {
      return { project: base, commands: [], addresses: new Set() };
    }
    const completed = edits.length > 1
      ? assertNleProjectEditAllowed(this.#context(base), base, { commands })
      : project;
    if (edits.length > 1) {
      this.#options.componentDefinitions?.assertProject(completed);
      this.#options.authoring?.assertOperatorParameterRecords(completed);
    }
    return {
      project: completed,
      commands,
      addresses: changedNleAddresses(base, completed),
    };
  }

  beginDraft(id: string, expectedRevision: string): NleDraftProjection {
    this.#assertOpen();
    if (typeof id !== "string" || id.length === 0 || id.length > 128 || this.#closedDrafts.has(id)) {
      throw new Error("NLE draft identity is unavailable.");
    }
    const current = this.#projectService.snapshot();
    if (this.#draft !== undefined) {
      if (this.#draft.id === id && this.#draft.baseRevision === expectedRevision) return this.#draftProjection();
      throw new Error("Finish the current NLE draft before opening another.");
    }
    if (expectedRevision !== current.revision) {
      const changed = this.#projectService.changedSince(expectedRevision, this.#session);
      if (changed === "all") throw new NleEditingSurfaceRevisionConflict(expectedRevision, current.revision);
    }
    this.#draft = {
      id,
      baseRevision: current.revision,
      base: current.project,
      context: this.#draftContext(current.project),
      sequence: 0,
      payload: "[]",
    };
    return this.#draftProjection();
  }

  #draftProjection(): NleDraftProjection {
    const { id, baseRevision, sequence } = this.#draft!;
    return { id, baseRevision, sequence };
  }

  #requireDraft(id: string): ActiveDraft {
    this.#assertOpen();
    const draft = this.#draft;
    if (draft === undefined || draft.id !== id) throw new Error("NLE draft is no longer available.");
    if (draft.context !== this.#draftContext(draft.base)) throw new Error("NLE editing context changed during the draft.");
    return draft;
  }

  replaceDraft(id: string, sequence: number, edits: readonly NleDraftEdit[]): NleDraftProjection {
    const draft = this.#requireDraft(id);
    if (!Number.isSafeInteger(sequence) || sequence <= 0 || sequence < draft.sequence) {
      throw new Error("NLE draft sequence is stale or invalid.");
    }
    if (!Array.isArray(edits) || edits.length === 0 || edits.length > 256) {
      throw new Error("NLE draft requires a bounded set of edits.");
    }
    const payload = JSON.stringify(edits);
    if (sequence === draft.sequence && payload !== draft.payload) {
      throw new Error("NLE draft sequence identifies different edits.");
    }
    draft.sequence = sequence;
    draft.payload = payload;
    draft.edits = edits;
    const planned = this.#applyDraftEdits(draft.base, edits);
    draft.project = planned.project;
    draft.commands = planned.commands;
    draft.addresses = planned.addresses;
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

  async commitDraft(id: string, sequence: number, edits: readonly NleDraftEdit[], operationId: string): Promise<NleEditingSurfaceReceipt> {
    this.#assertOpen();
    if (typeof operationId !== "string" || operationId.length === 0 || operationId.length > 128) {
      throw new Error("NLE draft commit identity is invalid.");
    }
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
      let projectChanged = false;
      if (draft.commands !== undefined && draft.commands.length > 0) {
        const committed = await this.#projectService.transact(
          { expectedRevision: draft.baseRevision, commands: draft.commands },
          this.#session,
        );
        projectChanged = committed.addresses.size > 0;
      }
      receipt = {
        status: this.status(),
        projectChanged,
        invalidated: projectChanged ? ["timeline", "canvas", "inspector", "programme"] : [],
      };
    } catch (error) {
      this.#draft = draft;
      throw error;
    }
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
    if (this.#draft?.id === id) {
      this.#draft = undefined;
      this.#closeDraftId(id);
    } else if (!this.#closedDrafts.has(id)) {
      throw new Error("NLE draft is no longer available.");
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#draft = undefined;
    this.#closedDrafts.clear();
    this.#draftCommits.clear();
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
