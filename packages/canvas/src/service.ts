import type { InvocationAddress } from "@hypit/execution";
import {
  CanvasError, rewriteCanvasAssetPaths, sameAddress, sameMedia, type CanvasDocument, type CanvasFailureRecord, type CanvasOutputRecord, type CanvasResults,
} from "./document.js";
import { applyCanvasCommands, readCanvasTransaction, type CanvasCommand, type CanvasTransaction } from "./transaction.js";
import { sourcesOf } from "./dependencies.js";

export type CanvasSnapshot = { readonly revision: string; readonly document: CanvasDocument };
export type CanvasStore = {
  revision(): Promise<string>;
  read(): Promise<CanvasSnapshot>;
  write(expectedRevision: string, document: CanvasDocument): Promise<CanvasSnapshot>;
};
type Validate = (before: CanvasDocument, after: CanvasDocument, commands: readonly CanvasCommand[]) => Promise<CanvasDocument>;

/** One part of a card: its authored request, its appearance, or its runs and current result. */
export type CanvasAddress = `${"card" | "look" | "results"}:${string}`;
/** What a subscriber reads again for a card: its authored facts, its quote and readiness, or its run observations. */
export type CanvasFacet = "document" | "request" | "runs";
export type CanvasChange = {
  readonly revision: string;
  /** Affected cards, or "all" after an external file change. */
  readonly nodes: Readonly<Record<string, readonly CanvasFacet[]>> | "all";
};
export type CanvasHistoryState = { readonly undo: number; readonly redo: number };

type Change = { readonly revision: string; readonly changed: ReadonlySet<CanvasAddress> | "all"; readonly session?: string };
type Step = { readonly revision: string; readonly addresses: ReadonlySet<CanvasAddress>; readonly before: CanvasDocument; readonly after: CanvasDocument };
type History = { undo: Step[]; redo: Step[] };
export type RetainedCanvasHistory = {
  readonly revision: string;
  readonly history: { readonly undo: readonly Step[]; readonly redo: readonly Step[] };
  readonly log: readonly Change[];
};

const loggedChanges = 512;
const keptSteps = 200;

function addressValues(document: CanvasDocument): Map<CanvasAddress, string> {
  const values = new Map<CanvasAddress, string>();
  for (const node of document.nodes) {
    const { name, ...card } = node;
    values.set(`card:${node.id}`, JSON.stringify(card));
    values.set(`look:${node.id}`, JSON.stringify([name ?? null, document.layout[node.id]]));
    const results = Object.hasOwn(document.results, node.id) ? document.results[node.id] : undefined;
    if (results !== undefined) values.set(`results:${node.id}`, JSON.stringify(results));
  }
  return values;
}

function changedAddresses(before: CanvasDocument, after: CanvasDocument): Set<CanvasAddress> {
  const first = addressValues(before), second = addressValues(after);
  const changed = new Set<CanvasAddress>();
  for (const [address, value] of first) if (second.get(address) !== value) changed.add(address);
  for (const address of second.keys()) if (!first.has(address)) changed.add(address);
  return changed;
}

const nodeOf = (address: CanvasAddress) => address.slice(address.indexOf(":") + 1);

/** The upstream cards a written card reads: their existence and the media they supply. */
function readsOf(document: CanvasDocument, writes: ReadonlySet<CanvasAddress>): Set<CanvasAddress> {
  const reads = new Set<CanvasAddress>();
  for (const address of writes) {
    if (!address.startsWith("card:")) continue;
    const node = document.nodes.find(item => item.id === nodeOf(address));
    for (const source of sourcesOf(node)) reads.add(`card:${source}`);
  }
  return reads;
}

/** The addresses a generation request for this card depends on. */
export function requestDependencies(document: CanvasDocument, id: string): ReadonlySet<CanvasAddress> {
  const addresses = new Set<CanvasAddress>([`card:${id}`]);
  for (const source of sourcesOf(document.nodes.find(item => item.id === id))) {
    const upstream = document.nodes.find(item => item.id === source);
    addresses.add(upstream && "recipe" in upstream ? `results:${source}` : `card:${source}`);
  }
  return addresses;
}

function facets(documents: readonly CanvasDocument[], changed: ReadonlySet<CanvasAddress>) {
  const nodes = new Map<string, Set<CanvasFacet>>();
  const add = (node: string, ...values: CanvasFacet[]) => {
    const set = nodes.get(node) ?? new Set();
    for (const value of values) set.add(value);
    nodes.set(node, set);
  };
  for (const address of changed) {
    const node = nodeOf(address);
    if (address.startsWith("look:")) { add(node, "document"); continue; }
    if (address.startsWith("results:")) {
      add(node, "document", "runs");
    } else {
      add(node, "document", "request");
    }
    for (const document of documents) {
      for (const reader of document.nodes) if (sourcesOf(reader).includes(node)) add(reader.id, "request");
    }
  }
  return Object.fromEntries([...nodes].map(([node, set]) => [node, [...set]]));
}

const same = (first: unknown, second: unknown) => JSON.stringify(first) === JSON.stringify(second);

function restoreResults(node: string, now: CanvasResults | undefined, then: CanvasResults | undefined): CanvasCommand[] {
  const commands: CanvasCommand[] = [];
  const keptPending = then?.pending ?? [];
  const nowPending = now?.pending ?? [];
  for (const address of nowPending) {
    if (!keptPending.some(item => sameAddress(item, address))) commands.push({ kind: "result.detach", node, address });
  }
  for (const address of keptPending) {
    if (!nowPending.some(item => sameAddress(item, address))) commands.push({ kind: "result.attach", node, address });
  }
  const keptOutputs = then?.outputs ?? [];
  const nowOutputs = now?.outputs ?? [];
  for (const output of nowOutputs) {
    if (!keptOutputs.some(item => sameMedia(item.media, output.media))) commands.push({ kind: "result.remove", node, media: output.media });
  }
  for (const output of keptOutputs) {
    const existing = nowOutputs.find(item => sameMedia(item.media, output.media));
    if (existing === undefined || !same(existing, output)) commands.push({ kind: "result.record", node, output });
  }
  const current = then?.current;
  if (!same(now?.current, current) || commands.length > 0) {
    if (current?.kind === "invocation") commands.push({ kind: "result.follow", node, address: current.address });
    else if (current?.kind === "media") commands.push({ kind: "result.select", node, media: current.media });
    else commands.push({ kind: "result.clear", node });
  }
  if (!same(now?.lastFailure, then?.lastFailure) && then?.lastFailure !== undefined) {
    commands.push({ kind: "result.fail", node, failure: then.lastFailure });
  }
  return commands;
}

/** Commands that return these addresses of the current document to their values in the target document. */
function restoreCommands(current: CanvasDocument, target: CanvasDocument, addresses: ReadonlySet<CanvasAddress>): CanvasCommand[] {
  const added: CanvasCommand[] = [], updated: CanvasCommand[] = [], removed: CanvasCommand[] = [];
  const ids = new Set([...addresses].map(nodeOf));
  for (const id of ids) {
    const now = current.nodes.find(item => item.id === id), then = target.nodes.find(item => item.id === id);
    if (now && !then) { removed.push({ kind: "node.remove", node: id }); continue; }
    if (!then) continue;
    const place = target.layout[id]!;
    if (!now) {
      added.push({ kind: "node.add", node: then, placement: place });
      if ("recipe" in then) updated.push(...restoreResults(id, undefined, target.results[id]));
      continue;
    }
    if (addresses.has(`card:${id}`) && !same({ ...now, name: undefined }, { ...then, name: undefined })) {
      updated.push("recipe" in then ? { kind: "node.set-recipe", node: id, recipe: then.recipe } : { kind: "node.set-media", node: id, media: then.media });
    }
    if (addresses.has(`look:${id}`)) {
      const was = current.layout[id]!;
      if (now.name !== then.name) updated.push({ kind: "node.rename", node: id, ...(then.name === undefined ? {} : { name: then.name }) });
      if (was.x !== place.x || was.y !== place.y) updated.push({ kind: "node.move", node: id, x: place.x, y: place.y });
      if (was.width !== place.width || was.height !== place.height) {
        updated.push({ kind: "node.resize", node: id, ...(place.width === undefined ? {} : { width: place.width, height: place.height! }) });
      }
    }
    if (addresses.has(`results:${id}`) && "recipe" in then && !same(current.results[id], target.results[id])) {
      updated.push(...restoreResults(id, current.results[id], target.results[id]));
    }
  }
  return [...added, ...updated, ...removed];
}

export class CanvasService {
  readonly #store: CanvasStore;
  readonly #validate: Validate;
  readonly #listeners = new Set<(change: CanvasChange) => void>();
  readonly #log: Change[] = [];
  readonly #histories = new Map<string, History>();
  #current: CanvasSnapshot;
  #pending: Promise<unknown> = Promise.resolve();

  constructor(store: CanvasStore, current: CanvasSnapshot, validate: Validate) {
    this.#store = store;
    this.#current = structuredClone(current);
    this.#validate = validate;
    this.#log.push({ revision: current.revision, changed: new Set() });
  }

  snapshot(): CanvasSnapshot { return structuredClone(this.#current); }

  subscribe(listener: (change: CanvasChange) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #serialize<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = this.#pending.then(operation);
    this.#pending = next.catch(() => undefined);
    return next;
  }

  #set(snapshot: CanvasSnapshot, changed: ReadonlySet<CanvasAddress> | "all", session?: string): void {
    if (snapshot.revision === this.#current.revision) return;
    const before = this.#current.document;
    this.#current = snapshot;
    this.#log.push({ revision: snapshot.revision, changed, ...(session === undefined ? {} : { session }) });
    if (this.#log.length > loggedChanges) this.#log.splice(0, this.#log.length - loggedChanges);
    const change: CanvasChange = { revision: snapshot.revision, nodes: changed === "all" ? "all" : facets([before, snapshot.document], changed) };
    for (const listener of this.#listeners) {
      try { listener(change); } catch { /* Observers cannot veto a committed edit. */ }
    }
  }

  /** Addresses changed after a revision, leaving out one session's own changes. An unknown revision counts as every address. */
  #changedSince(revision: string, except?: string): ReadonlySet<CanvasAddress> | "all" {
    if (revision === this.#current.revision) return new Set();
    const index = this.#log.findIndex(entry => entry.revision === revision);
    if (index < 0) return "all";
    const changed = new Set<CanvasAddress>();
    for (const entry of this.#log.slice(index + 1)) {
      if (except !== undefined && entry.session === except) continue;
      if (entry.changed === "all") return "all";
      for (const address of entry.changed) changed.add(address);
    }
    return changed;
  }

  #require(revision: string, addresses: ReadonlySet<CanvasAddress>, message: string, except?: string): void {
    const changed = this.#changedSince(revision, except);
    const conflicts = changed === "all" ? [...addresses] : [...addresses].filter(address => changed.has(address));
    if (conflicts.length > 0) {
      throw new CanvasError("revision-conflict", message, { node: nodeOf(conflicts[0]!) });
    }
  }

  async #load(): Promise<void> {
    if (await this.#store.revision() === this.#current.revision) return;
    this.#set(await this.#store.read(), "all");
  }

  async refresh(): Promise<CanvasSnapshot> {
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
      const rewritten = rewriteCanvasAssetPaths(current.document, rewrites);
      if (!rewritten.changed) return { revision: current.revision, changed: false };
      let saved: CanvasSnapshot;
      try {
        saved = await this.#store.write(current.revision, rewritten.document);
      } catch (error) {
        if (error instanceof CanvasError && error.code === "revision-conflict") await this.#load().catch(() => undefined);
        throw error;
      }
      this.#set(saved, "all");
      return { revision: saved.revision, changed: true };
    });
  }

  /** Fail unless these addresses are unchanged since the revision a caller observed. */
  async requireUnchanged(revision: string, addresses: ReadonlySet<CanvasAddress>, message: string): Promise<void> {
    await this.#serialize(async () => {
      await this.#load();
      this.#require(revision, addresses, message);
    });
  }

  async transact(transaction: CanvasTransaction, session?: string): Promise<{ revision: string; nodes: readonly string[] }> {
    const { expectedRevision, commands } = readCanvasTransaction(transaction);
    return await this.#serialize(async () => {
      await this.#load();
      const before = this.#current.document;
      const { revision, addresses } = await this.#commit(expectedRevision, commands, { validate: this.#validate, ...(session === undefined ? {} : { session }) });
      if (session !== undefined && addresses.size > 0) {
        const history = this.#history(session);
        history.undo.push({ revision, addresses, before, after: this.#current.document });
        if (history.undo.length > keptSteps) history.undo.shift();
        history.redo = [];
      }
      return { revision, nodes: [...new Set([...addresses].map(nodeOf))] };
    });
  }

  #history(session: string): History {
    let history = this.#histories.get(session);
    if (history === undefined) this.#histories.set(session, history = { undo: [], redo: [] });
    return history;
  }

  history(session: string): CanvasHistoryState {
    const history = this.#histories.get(session);
    return { undo: history?.undo.length ?? 0, redo: history?.redo.length ?? 0 };
  }

  /** Return this session's last step, unless another caller changed what it touched since. */
  async step(session: string, direction: "undo" | "redo"): Promise<{ revision: string; nodes: readonly string[] } & CanvasHistoryState> {
    return await this.#serialize(async () => {
      await this.#load();
      const history = this.#history(session);
      const from = direction === "undo" ? history.undo : history.redo, to = direction === "undo" ? history.redo : history.undo;
      const step = from.at(-1);
      if (step === undefined) return { revision: this.#current.revision, nodes: [], ...this.history(session) };
      this.#require(step.revision, step.addresses, direction === "undo"
        ? "Another caller changed this part of the Canvas since. It cannot be undone."
        : "Another caller changed this part of the Canvas since. It cannot be redone.", session);
      const target = direction === "undo" ? step.before : step.after;
      const commands = restoreCommands(this.#current.document, target, step.addresses);
      const { revision } = commands.length === 0 ? { revision: this.#current.revision }
        : await this.#commit(this.#current.revision, commands, { validate: this.#validate, session });
      from.pop();
      to.push({ ...step, revision });
      return { revision, nodes: [...new Set([...step.addresses].map(nodeOf))], ...this.history(session) };
    });
  }

  endSession(session: string): void { this.#histories.delete(session); }

  exportSessionHistory(session: string, maxSteps = 50): RetainedCanvasHistory | undefined {
    const history = this.#histories.get(session);
    if (history === undefined || (history.undo.length === 0 && history.redo.length === 0)) return undefined;
    return {
      revision: this.#current.revision,
      history: {
        undo: maxSteps > 0 ? history.undo.slice(-maxSteps) : [...history.undo],
        redo: maxSteps > 0 ? history.redo.slice(-maxSteps) : [...history.redo],
      },
      log: [...this.#log],
    };
  }

  restoreSessionHistory(session: string, retained: RetainedCanvasHistory): void {
    if (retained.revision !== this.#current.revision) return;
    this.#histories.set(session, { undo: [...retained.history.undo], redo: [...retained.history.redo] });
    this.#log.splice(0, this.#log.length, ...retained.log);
  }

  /** Preserve the lookup address before the Environment can admit the explicit request. */
  async reserve(node: string, address: InvocationAddress, prepared: string, reads: ReadonlySet<CanvasAddress>): Promise<{ revision: string; reserved: boolean }> {
    return await this.#serialize(async () => {
      await this.#load();
      const results = this.#current.document.results;
      const owner = Object.entries(results).find(([, result]) => result.pending?.some(value => sameAddress(value, address)) === true);
      if (owner !== undefined) {
        if (owner[0] !== node) throw new CanvasError("invocation-conflict", "Invocation address is already pending on another node.", { node });
        return { revision: this.#current.revision, reserved: false };
      }
      const { revision } = await this.#commit(prepared, [{ kind: "result.attach", node, address }, { kind: "result.follow", node, address }], { reads });
      return { revision, reserved: true };
    });
  }

  async reconcile(
    node: string,
    address: InvocationAddress,
    change: readonly CanvasOutputRecord[] | "rejected" | { readonly failure: CanvasFailureRecord },
  ): Promise<string> {
    return await this.#serialize(async () => {
      await this.#load();
      const { document, revision } = this.#current;
      const result = Object.hasOwn(document.results, node) ? document.results[node] : undefined;
      const isPending = result?.pending?.some(item => sameAddress(item, address)) === true;
      if (!isPending) return revision;
      if (change === "rejected") {
        return (await this.#commit(revision, [{ kind: "result.detach", node, address }])).revision;
      }
      if (!Array.isArray(change)) {
        const failure = (change as { readonly failure: CanvasFailureRecord }).failure;
        return (await this.#commit(revision, [
          { kind: "result.detach", node, address },
          { kind: "result.fail", node, failure },
        ])).revision;
      }
      const following = result?.current?.kind === "invocation" && sameAddress(result.current.address, address);
      const commands: CanvasCommand[] = [
        ...change.map(output => ({ kind: "result.record" as const, node, output })),
        { kind: "result.detach", node, address },
        ...(following && change.length > 0 ? [{ kind: "result.select" as const, node, media: change[0]!.media }] : []),
      ];
      return (await this.#commit(revision, commands)).revision;
    });
  }

  /** Apply commands to the latest document when nothing they write or read changed since the expected revision. */
  async #commit(expected: string, commands: readonly CanvasCommand[], options: {
    readonly validate?: Validate; readonly reads?: ReadonlySet<CanvasAddress>; readonly session?: string;
  } = {}): Promise<{ revision: string; addresses: ReadonlySet<CanvasAddress> }> {
    const current = this.#current;
    const proposed = applyCanvasCommands(current.document, commands);
    const next = options.validate ? await options.validate(current.document, proposed, commands) : proposed;
    const writes = changedAddresses(current.document, next);
    if (writes.size === 0) return { revision: current.revision, addresses: writes };
    this.#require(expected, new Set([...writes, ...readsOf(next, writes), ...options.reads ?? []]),
      "Another caller changed this part of the Canvas. Read the current revision and retry.", options.session);
    let saved: CanvasSnapshot;
    try { saved = await this.#store.write(current.revision, next); }
    catch (error) {
      if (error instanceof CanvasError && error.code === "revision-conflict") await this.#load().catch(() => undefined);
      throw error;
    }
    this.#set(saved, writes, options.session);
    return { revision: saved.revision, addresses: writes };
  }
}
