import { HypitError } from "@hypit/project";
import {
  changedNleAddresses,
  nleReadsOf,
  type NleAddress,
} from "./addresses.js";
import { snapshotNleProject } from "./project-changes.js";
import { assertNleProject, sealNleProject } from "./project.js";
import { rewriteNleAssetPaths } from "./references.js";
import { restoreNleAddresses } from "./restore.js";
import { applyNleTransaction, type NleCommand } from "./transaction.js";
import type { NleProject } from "./types.js";

export class NleRevisionConflict extends HypitError {
  constructor(
    message = "Another caller changed this part of the NLE timeline. Read the current revision and retry.",
    subject?: Readonly<Record<string, string>>,
    options?: { readonly cause?: unknown },
  ) {
    super("conflict", "revision-conflict", message, {
      ...(subject === undefined ? {} : { subject }),
      ...(options?.cause === undefined ? {} : { cause: options.cause }),
    });
  }
}

export type NleSnapshot = {
  readonly revision: string;
  readonly project: NleProject;
};

export type NleStore = {
  revision(): Promise<string>;
  read(): Promise<NleSnapshot>;
  write(expectedRevision: string, project: NleProject): Promise<NleSnapshot>;
};

export type NleHistoryState = {
  readonly undo: number;
  readonly redo: number;
};

export type NleServiceTransaction = {
  readonly expectedRevision: string;
  readonly commands: readonly NleCommand[];
};

export type NleServiceChange = {
  readonly kind: "transaction" | "undo" | "redo" | "external";
  readonly revision: string;
  /** Affected semantic addresses, or `"all"` after an external disk change. */
  readonly changed: ReadonlySet<NleAddress> | "all";
  readonly session?: string;
  readonly snapshot: NleSnapshot;
};

export type NleServiceListener = (change: NleServiceChange) => void;

type ChangeLogEntry = {
  readonly revision: string;
  readonly changed: ReadonlySet<NleAddress> | "all";
  readonly session?: string;
};

type HistoryStep = {
  readonly revision: string;
  readonly addresses: ReadonlySet<NleAddress>;
  readonly before: NleProject;
  readonly after: NleProject;
};

type SessionHistory = {
  undo: HistoryStep[];
  redo: HistoryStep[];
};

export type RetainedNleHistory = {
  readonly revision: string;
  readonly history: {
    readonly undo: readonly HistoryStep[];
    readonly redo: readonly HistoryStep[];
  };
  readonly log: readonly ChangeLogEntry[];
};

const loggedChanges = 512;
const keptSteps = 200;
const defaultRetainedSteps = 50;

export type NleBindingsValidator = (project: NleProject) => void | Promise<void>;

/**
 * In-memory `NleStore` for pure/programmatic callers and tests.
 */
export function createMemoryNleStore(initial: NleProject): NleStore {
  let seq = 0;
  let current: NleSnapshot = { revision: `mem-${seq}`, project: sealNleProject(initial) };
  return {
    async revision() {
      return current.revision;
    },
    async read() {
      return { revision: current.revision, project: snapshotNleProject(current.project) };
    },
    async write(expectedRevision, project) {
      if (expectedRevision !== current.revision) {
        throw new NleRevisionConflict(
          `NLE document changed: expected revision ${expectedRevision}, found ${current.revision}.`,
          { expected: expectedRevision, actual: current.revision },
        );
      }
      seq += 1;
      current = { revision: `mem-${seq}`, project: sealNleProject(project) };
      return { revision: current.revision, project: snapshotNleProject(current.project) };
    },
  };
}

/**
 * Single-writer write-through NLE document authority with per-session Undo/Redo histories
 * and semantic address-level conflict checks.
 */
export class NleProjectService {
  readonly #store: NleStore;
  readonly #validateBindings: NleBindingsValidator | undefined;
  readonly #listeners = new Set<NleServiceListener>();
  readonly #log: ChangeLogEntry[] = [];
  readonly #histories = new Map<string, SessionHistory>();
  #current: NleSnapshot;
  #pending: Promise<unknown> = Promise.resolve();

  constructor(store: NleStore, current: NleSnapshot, validateBindings?: NleBindingsValidator) {
    this.#store = store;
    this.#validateBindings = validateBindings;
    this.#current = { revision: current.revision, project: sealNleProject(current.project) };
    this.#log.push({ revision: this.#current.revision, changed: new Set() });
  }

  snapshot(): NleSnapshot {
    return {
      revision: this.#current.revision,
      project: snapshotNleProject(this.#current.project),
    };
  }

  subscribe(listener: NleServiceListener): () => void {
    if (typeof listener !== "function") throw new Error("NLE Service listener must be a function.");
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #serialize<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = this.#pending.then(operation);
    this.#pending = next.catch(() => undefined);
    return next;
  }

  #set(
    snapshot: NleSnapshot,
    changed: ReadonlySet<NleAddress> | "all",
    kind: NleServiceChange["kind"],
    session?: string,
  ): void {
    if (snapshot.revision === this.#current.revision) return;
    const sealed: NleSnapshot = {
      revision: snapshot.revision,
      project: snapshotNleProject(snapshot.project),
    };
    this.#current = sealed;
    this.#log.push({ revision: sealed.revision, changed, ...(session === undefined ? {} : { session }) });
    if (this.#log.length > loggedChanges) this.#log.splice(0, this.#log.length - loggedChanges);
    const event: NleServiceChange = {
      kind,
      revision: sealed.revision,
      changed,
      ...(session === undefined ? {} : { session }),
      snapshot: { revision: sealed.revision, project: snapshotNleProject(sealed.project) },
    };
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Observers cannot veto or roll back an already committed owner mutation.
      }
    }
  }

  /** Addresses changed after `revision`, leaving out `exceptSession`'s own edits. An unknown revision counts as `"all"`. */
  changedSince(revision: string, exceptSession?: string): ReadonlySet<NleAddress> | "all" {
    if (revision === this.#current.revision) return new Set();
    const index = this.#log.findIndex(entry => entry.revision === revision);
    if (index < 0) return "all";
    const changed = new Set<NleAddress>();
    for (const entry of this.#log.slice(index + 1)) {
      if (exceptSession !== undefined && entry.session === exceptSession) continue;
      if (entry.changed === "all") return "all";
      for (const address of entry.changed) changed.add(address);
    }
    return changed;
  }

  #require(
    revision: string,
    addresses: ReadonlySet<NleAddress>,
    message: string,
    exceptSession?: string,
  ): void {
    const changed = this.changedSince(revision, exceptSession);
    const conflicts = changed === "all"
      ? [...addresses]
      : [...addresses].filter(address => changed.has(address));
    if (conflicts.length > 0) {
      throw new NleRevisionConflict(message, { address: conflicts[0]! });
    }
  }

  async #load(): Promise<void> {
    if (await this.#store.revision() === this.#current.revision) return;
    const fresh = await this.#store.read();
    const sealed = sealNleProject(fresh.project);
    await this.#validateBindings?.(sealed);
    this.#set({ revision: fresh.revision, project: sealed }, "all", "external");
  }

  async refresh(): Promise<NleSnapshot> {
    return await this.#serialize(async () => {
      await this.#load();
      return this.snapshot();
    });
  }

  /** System path rewrite synchronized with an asset/folder move or rename in ProjectAssetService. */
  async rewriteAssetPaths(
    rewrites: ReadonlyMap<string, string>,
  ): Promise<{ readonly revision: string; readonly changed: boolean }> {
    if (rewrites.size === 0) return { revision: this.#current.revision, changed: false };
    return await this.#serialize(async () => {
      await this.#load();
      const current = this.#current;
      const rewritten = rewriteNleAssetPaths(current.project, rewrites);
      if (!rewritten.changed) return { revision: current.revision, changed: false };
      const sealed = sealNleProject(rewritten.project);
      let saved: NleSnapshot;
      try {
        saved = await this.#store.write(current.revision, sealed);
      } catch (error) {
        if (error instanceof NleRevisionConflict) await this.#load().catch(() => undefined);
        throw error;
      }
      this.#set({ revision: saved.revision, project: sealed }, "all", "external");
      return { revision: saved.revision, changed: true };
    });
  }

  /** Fail unless all `addresses` remain unchanged since `revision` (optionally excluding `exceptSession`). */
  async requireUnchanged(
    revision: string,
    addresses: ReadonlySet<NleAddress>,
    message: string,
    exceptSession?: string,
  ): Promise<void> {
    await this.#serialize(async () => {
      await this.#load();
      this.#require(revision, addresses, message, exceptSession);
    });
  }

  async transact(
    value: NleServiceTransaction,
    session?: string,
  ): Promise<{ readonly revision: string; readonly project: NleProject; readonly addresses: ReadonlySet<NleAddress> }> {
    return await this.#serialize(async () => {
      await this.#load();
      const current = this.#current;
      if (value.commands.length === 0) {
        return { revision: current.revision, project: snapshotNleProject(current.project), addresses: new Set<NleAddress>() };
      }
      const proposed = applyNleTransaction(current.project, { commands: value.commands });
      await this.#validateBindings?.(proposed);
      const writes = changedNleAddresses(current.project, proposed);
      if (writes.size === 0) {
        return { revision: current.revision, project: snapshotNleProject(current.project), addresses: writes };
      }
      const reads = nleReadsOf(proposed, writes);
      this.#require(
        value.expectedRevision,
        new Set([...writes, ...reads]),
        "Another caller changed this part of the NLE timeline. Read the current revision and retry.",
        session,
      );
      let saved: NleSnapshot;
      try {
        saved = await this.#store.write(current.revision, proposed);
      } catch (error) {
        if (error instanceof NleRevisionConflict) await this.#load().catch(() => undefined);
        throw error;
      }
      const sealed: NleSnapshot = { revision: saved.revision, project: snapshotNleProject(saved.project) };
      this.#set(sealed, writes, "transaction", session);
      if (session !== undefined) {
        const history = this.#history(session);
        history.undo.push({
          revision: sealed.revision,
          addresses: writes,
          before: current.project,
          after: sealed.project,
        });
        if (history.undo.length > keptSteps) history.undo.shift();
        history.redo = [];
      }
      return { revision: sealed.revision, project: snapshotNleProject(sealed.project), addresses: writes };
    });
  }

  #history(session: string): SessionHistory {
    let history = this.#histories.get(session);
    if (history === undefined) {
      history = { undo: [], redo: [] };
      this.#histories.set(session, history);
    }
    return history;
  }

  history(session: string): NleHistoryState {
    const history = this.#histories.get(session);
    return {
      undo: history?.undo.length ?? 0,
      redo: history?.redo.length ?? 0,
    };
  }

  /** Step backward or forward within `session`'s own history unless another caller changed overlapping addresses. */
  async step(
    session: string,
    direction: "undo" | "redo",
    expectedRevision?: string,
  ): Promise<{ readonly revision: string; readonly project: NleProject; readonly addresses: ReadonlySet<NleAddress> } & NleHistoryState> {
    return await this.#serialize(async () => {
      await this.#load();
      const history = this.#history(session);
      const from = direction === "undo" ? history.undo : history.redo;
      const to = direction === "undo" ? history.redo : history.undo;
      const step = from.at(-1);
      if (step === undefined) {
        return {
          revision: this.#current.revision,
          project: snapshotNleProject(this.#current.project),
          addresses: new Set<NleAddress>(),
          ...this.history(session),
        };
      }
      const conflictMessage = direction === "undo"
        ? "Another caller changed this part of the NLE timeline since. It cannot be undone."
        : "Another caller changed this part of the NLE timeline since. It cannot be redone.";
      this.#require(step.revision, step.addresses, conflictMessage, session);
      if (expectedRevision !== undefined) {
        this.#require(expectedRevision, step.addresses, conflictMessage, session);
      }

      const current = this.#current;
      const target = direction === "undo" ? step.before : step.after;
      let restored: NleProject;
      try {
        const candidate = restoreNleAddresses(current.project, target, step.addresses);
        assertNleProject(candidate);
        restored = sealNleProject(candidate);
        await this.#validateBindings?.(restored);
      } catch (error) {
        if (error instanceof NleRevisionConflict) throw error;
        throw new NleRevisionConflict(
          direction === "undo"
            ? "Another caller added a dependency on this part of the NLE timeline. It cannot be undone."
            : "Another caller added a dependency on this part of the NLE timeline. It cannot be redone.",
          { address: [...step.addresses][0] ?? "project" },
          { cause: error },
        );
      }

      const writes = changedNleAddresses(current.project, restored);
      let nextRevision = current.revision;
      if (writes.size > 0) {
        let saved: NleSnapshot;
        try {
          saved = await this.#store.write(current.revision, restored);
        } catch (error) {
          if (error instanceof NleRevisionConflict) await this.#load().catch(() => undefined);
          throw error;
        }
        nextRevision = saved.revision;
        this.#set({ revision: saved.revision, project: restored }, writes, direction, session);
      }
      from.pop();
      to.push({ ...step, revision: nextRevision });
      return {
        revision: nextRevision,
        project: snapshotNleProject(this.#current.project),
        addresses: writes,
        ...this.history(session),
      };
    });
  }

  endSession(session: string): void {
    this.#histories.delete(session);
  }

  exportSessionHistory(session: string, maxSteps = defaultRetainedSteps): RetainedNleHistory | undefined {
    const history = this.#histories.get(session);
    if (history === undefined || (history.undo.length === 0 && history.redo.length === 0)) return undefined;
    return {
      revision: this.#current.revision,
      history: {
        undo: history.undo.slice(-maxSteps),
        redo: history.redo.slice(-maxSteps),
      },
      log: [...this.#log],
    };
  }

  restoreSessionHistory(session: string, retained: RetainedNleHistory): void {
    if (retained.revision !== this.#current.revision) return;
    if (this.#histories.has(session)) return;
    this.#histories.set(session, {
      undo: [...retained.history.undo],
      redo: [...retained.history.redo],
    });
    if (this.#log.length <= 1 && retained.log.length > 1) {
      this.#log.splice(0, this.#log.length, ...retained.log);
    }
  }
}

function isNleStore(value: NleStore | NleProject): value is NleStore {
  return "write" in value && typeof value.write === "function";
}

/** Open an NLE Project Service backed by an explicit `NleStore` (or an in-memory store when passed an `NleProject`). */
export function openNleProjectService(
  storeOrProject: NleStore | NleProject,
  currentOrValidate?: NleSnapshot | NleBindingsValidator,
  validateBindings?: NleBindingsValidator,
): NleProjectService {
  if (isNleStore(storeOrProject)) {
    if (currentOrValidate === undefined || typeof currentOrValidate === "function") {
      throw new Error("openNleProjectService with an NleStore requires an initial NleSnapshot.");
    }
    return new NleProjectService(storeOrProject, currentOrValidate, validateBindings);
  }
  const project = sealNleProject(storeOrProject);
  const store = createMemoryNleStore(project);
  const validator = typeof currentOrValidate === "function" ? currentOrValidate : validateBindings;
  return new NleProjectService(store, { revision: "mem-0", project }, validator);
}
