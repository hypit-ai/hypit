import { HypitError } from "@hypit/project";
import { snapshotNleProject } from "./project-changes.js";
import { assertNleProject, sealNleProject } from "./project.js";
import { applyNleTransaction, type NleCommand } from "./transaction.js";
import type { NleProject } from "./types.js";

function assertRevision(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer.`);
  }
}

export class NleRevisionConflict extends HypitError {
  constructor(readonly expected: number, readonly actual: number) {
    super("conflict", "revision-conflict", `NLE Service changed: expected revision ${expected}, found ${actual}.`);
  }
}

export type NleSaveStatus =
  | { readonly state: "idle" | "pending" | "saving" }
  | { readonly state: "error"; readonly conflict: boolean; readonly message: string };
export type NleServiceTransaction = {
  readonly expectedRevision: number;
  readonly commands: readonly NleCommand[];
};

export type NleServiceSnapshot = {
  readonly project: NleProject;
  /** Process-local generation of this open Service. It resets when the Project is reopened. */
  readonly revision: number;
  /** Immutable snapshot identity restored across undo/redo transitions within this open Service. */
  readonly stateId: number;
  readonly dirty: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
};

export type NleServiceChange = {
  readonly kind: "transaction" | "undo" | "redo" | "savepoint" | "reload";
  readonly snapshot: NleServiceSnapshot;
};

export type NleServiceListener = (change: NleServiceChange) => void;

type HistoryState = {
  readonly project: NleProject;
  readonly stateId: number;
};

/**
 * The real open lifetime of one NLE Project.
 *
 * Hosts create one instance for each open Project document and share it between Views, Agents and CLIs.
 * Persistence remains an explicit Host operation: serialize `snapshot.project`, write it, then call
 * `markSaved`. No hash loop or implicit file watcher participates in this owner state.
 */
export class NleProjectService {
  #current: HistoryState;
  #undo: HistoryState[] = [];
  #redo: HistoryState[] = [];
  #savedStateId = 0;
  #nextStateId = 1;
  #revision = 0;
  #saveSnapshots = new WeakMap<NleServiceSnapshot, number>();
  readonly #listeners = new Set<NleServiceListener>();

  constructor(project: NleProject, private readonly validateBindings?: (project: NleProject) => void) {
    this.#current = { project: sealNleProject(project), stateId: 0 };
    this.validateBindings?.(this.#current.project);
  }

  snapshot(): NleServiceSnapshot {
    return {
      project: snapshotNleProject(this.#current.project),
      revision: this.#revision,
      stateId: this.#current.stateId,
      dirty: this.#current.stateId !== this.#savedStateId,
      canUndo: this.#undo.length > 0,
      canRedo: this.#redo.length > 0,
    };
  }

  subscribe(listener: NleServiceListener): () => void {
    if (typeof listener !== "function") throw new Error("NLE Service listener must be a function.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #requireRevision(expected: number): void {
    assertRevision(expected, "NLE Service expected revision");
    if (expected !== this.#revision) throw new NleRevisionConflict(expected, this.#revision);
  }

  #emit(kind: NleServiceChange["kind"]): NleServiceSnapshot {
    const snapshot = this.snapshot();
    for (const listener of this.#listeners) {
      try {
        listener({ kind, snapshot: { ...snapshot, project: snapshotNleProject(snapshot.project) } });
      } catch {
        // Observation cannot veto or partially roll back an already committed owner mutation.
      }
    }
    return snapshot;
  }

  transact(value: NleServiceTransaction): NleServiceSnapshot {
    this.#requireRevision(value.expectedRevision);
    const next = applyNleTransaction(this.#current.project, { commands: value.commands });
    this.validateBindings?.(next);
    this.#undo.push(this.#current);
    this.#redo = [];
    this.#current = { project: next, stateId: this.#nextStateId++ };
    this.#revision += 1;
    return this.#emit("transaction");
  }

  undo(expectedRevision: number): NleServiceSnapshot {
    this.#requireRevision(expectedRevision);
    const previous = this.#undo.pop();
    if (previous === undefined) throw new Error("NLE Service has no transaction to undo.");
    this.#redo.push(this.#current);
    this.#current = previous;
    this.#revision += 1;
    return this.#emit("undo");
  }

  redo(expectedRevision: number): NleServiceSnapshot {
    this.#requireRevision(expectedRevision);
    const next = this.#redo.pop();
    if (next === undefined) throw new Error("NLE Service has no transaction to redo.");
    this.#undo.push(this.#current);
    this.#current = next;
    this.#revision += 1;
    return this.#emit("redo");
  }

  /** Export bounded snapshot history so a Host process can preserve Undo/Redo across document reopens. */
  exportHistory(maxEntries = 30): { readonly undo: readonly NleProject[]; readonly redo: readonly NleProject[] } {
    return {
      undo: this.#undo.slice(-maxEntries).map(entry => snapshotNleProject(entry.project)),
      redo: this.#redo.slice(-maxEntries).map(entry => snapshotNleProject(entry.project)),
    };
  }

  /** Hydrate Undo/Redo history on a freshly opened Service before any edits occur. */
  restoreHistory(history: { readonly undo: readonly NleProject[]; readonly redo: readonly NleProject[] }): void {
    if (this.#revision !== 0 || this.#undo.length > 0 || this.#redo.length > 0) return;
    this.#undo = history.undo.map(project => ({ project: sealNleProject(project), stateId: this.#nextStateId++ }));
    this.#redo = history.redo.map(project => ({ project: sealNleProject(project), stateId: this.#nextStateId++ }));
  }

  /** Capture the exact history state which the adapter will write. */
  captureSave(): NleServiceSnapshot {
    const snapshot = this.snapshot();
    this.#saveSnapshots.set(snapshot, this.#current.stateId);
    return snapshot;
  }

  /** Acknowledge only the captured state, even if editing continued during file I/O. */
  markSaved(snapshot: NleServiceSnapshot): NleServiceSnapshot {
    const stateId = this.#saveSnapshots.get(snapshot);
    if (stateId === undefined) throw new Error("NLE save snapshot is unavailable in this Service.");
    this.#saveSnapshots.delete(snapshot);
    this.#savedStateId = stateId;
    return this.#emit("savepoint");
  }

  /** Explicitly accept a newly read version of the same Project document and start fresh history. */
  reload(project: NleProject, expectedRevision: number): NleServiceSnapshot {
    this.#requireRevision(expectedRevision);
    assertNleProject(project);
    if (project.id !== this.#current.project.id) {
      throw new Error(`NLE Service for ${this.#current.project.id} cannot reload Project ${project.id}.`);
    }
    this.validateBindings?.(project);
    const stateId = this.#nextStateId++;
    this.#current = { project: sealNleProject(project), stateId };
    this.#undo = [];
    this.#redo = [];
    this.#savedStateId = stateId;
    this.#saveSnapshots = new WeakMap();
    this.#revision += 1;
    return this.#emit("reload");
  }
}

export function openNleProjectService(project: NleProject, validateBindings?: (project: NleProject) => void): NleProjectService {
  return new NleProjectService(project, validateBindings);
}
