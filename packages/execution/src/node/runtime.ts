import { randomUUID } from "node:crypto";
import { stat, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import type {
  CapabilitySupport, ExecutionCapabilityProjection, ExecutionClient, ExecutionClientLease, ExecutionQuote,
  ExecutionResourceSource, ExecutionRuntime, InvocationFailure, InvocationObservation, InvocationRequest, JsonValue,
  Publication, PublicationResource, QuoteInputs, ReferencePrice,
} from "../index.js";
import type { CapabilityOutput } from "../model.js";
import { constrainCapability, type CapabilityDescriptor } from "../descriptor.js";
import { InvocationIdentityConflict, InvocationRejected } from "../index.js";
import type {
  BackendCollection, BackendContext, BackendDeferred, BackendOutputs, BackendOutputWriter, BackendPending,
  BackendReceipt, BackendSubmission, CapabilityHandler, DirectCapabilityHandler, JobCapabilityHandler,
} from "../backend.js";
import { invocationId, observe, readInvocation, readPublication, readReceipt, terminal, type InvocationRecord } from "./records.js";
import { InvocationStorage, lockExecutionStore, openStoredResource, stageResource } from "./storage.js";
import { identity, integer, json, object, text } from "./values.js";

export type LocalCapabilityBinding = {
  readonly handler: CapabilityHandler;
  /** Changes when the underlying HypiHub account or credential binding changes. */
  readonly bindingRevision?: () => string;
  /** Shared occupancy budgets used by this capability, such as account, protocol and model limits. */
  readonly claims?: readonly string[];
};

export type LocalExecutionCatalogUpdate = {
  /** Official models published in the Capability Catalog. */
  readonly catalog: readonly CapabilityDescriptor[];
  /** Live HypiHub execution handlers, at most one per capability id. */
  readonly handlers: readonly LocalCapabilityBinding[];
  /** Official default model id per protocol, published alongside the catalog. */
  readonly defaults?: Readonly<Partial<Record<string, string>>>;
  /** Optional updated capacity limits applied atomically with the new catalog bindings. */
  readonly capacities?: Readonly<Record<string, number>>;
};

/**
 * Self-governed Delivery Spool & control-plane tombstone retention limits for terminal Invocations.
 * In-flight Invocations and actively-read publications are never evicted.
 */
export type LocalExecutionRetentionOptions = {
  /** Soft grace window in ms before an unreleased terminal spool is preferred for space eviction (default: 1 hour). */
  readonly graceMs?: number;
  /** Maximum age in ms after which an unreleased terminal spool expires regardless of total size (default: 24 hours). */
  readonly maxAgeMs?: number;
  /** Hard byte ceiling across terminal Delivery Spool payloads; exceeded caps evict oldest unread spools down to 80% even within `graceMs` (default: 2 GiB). */
  readonly maxBytes?: number;
  /** How long (~1 KB) terminal control-plane `invocation.json` tombstones remain for UUID idempotency before purge (default: 7 days). */
  readonly tombstoneMaxAgeMs?: number;
  /** Periodic background sweep interval in ms (default: 15 minutes; `0` disables the periodic timer). */
  readonly sweepIntervalMs?: number;
};

type ResolvedRetentionPolicy = {
  readonly graceMs: number;
  readonly maxAgeMs: number;
  readonly maxBytes: number;
  readonly tombstoneMaxAgeMs: number;
  readonly sweepIntervalMs: number;
};

const DEFAULT_SPOOL_GRACE_MS = 60 * 60 * 1000;
const DEFAULT_SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SPOOL_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_TOMBSTONE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const RETENTION_SWEEP_DEBOUNCE_MS = 1_500;
const RETENTION_RECLAIM_TARGET_RATIO = 0.8;

function resolveRetentionPolicy(raw?: LocalExecutionRetentionOptions): ResolvedRetentionPolicy {
  const graceMs = raw?.graceMs === undefined ? DEFAULT_SPOOL_GRACE_MS : integer(raw.graceMs, "Retention graceMs", 0);
  const maxAgeMs = raw?.maxAgeMs === undefined ? Math.max(DEFAULT_SPOOL_MAX_AGE_MS, graceMs) : integer(raw.maxAgeMs, "Retention maxAgeMs", graceMs);
  const maxBytes = raw?.maxBytes === undefined ? DEFAULT_SPOOL_MAX_BYTES : integer(raw.maxBytes, "Retention maxBytes", 0);
  const tombstoneMaxAgeMs = raw?.tombstoneMaxAgeMs === undefined
    ? DEFAULT_TOMBSTONE_MAX_AGE_MS : integer(raw.tombstoneMaxAgeMs, "Retention tombstoneMaxAgeMs", 0);
  const sweepIntervalMs = raw?.sweepIntervalMs === undefined
    ? DEFAULT_RETENTION_SWEEP_INTERVAL_MS : integer(raw.sweepIntervalMs, "Retention sweepIntervalMs", 0);
  return { graceMs, maxAgeMs, maxBytes, tombstoneMaxAgeMs, sweepIntervalMs };
}

export type LocalExecutionRuntimeOptions = LocalExecutionCatalogUpdate & {
  /** Dedicated control-plane directory on the local filesystem. */
  readonly dataRoot: string;
  /** Optional dedicated directory for ephemeral Delivery Spool payloads. Defaults to `<dataRoot>/spool`. */
  readonly spoolRoot?: string;
  readonly capacities?: Readonly<Record<string, number>>;
  readonly retention?: LocalExecutionRetentionOptions;
};

export type LocalExecutionRuntimeHandle = ExecutionRuntime & {
  /** Atomically swap the active catalog, handlers and official defaults without disrupting in-flight invocations. */
  updateCatalog(update: LocalExecutionCatalogUpdate): void;
  /** Update capacity limits live without cancelling in-flight invocations, immediately draining queued work. */
  updateCapacities(capacities: Readonly<Record<string, number>>): void;
  activeInvocations(): readonly InvocationObservation[];
  /** Snapshot active (non-terminal, non-received) Invocations currently missing a bound capability handler. */
  unboundActiveInvocations(): readonly InvocationObservation[];
  subscribeInvocations(listener: (observation: InvocationObservation) => void): () => void;
};

type BoundCapability = {
  readonly handler: CapabilityHandler;
  readonly claims: readonly string[];
  readonly bindingRevision: () => string;
};
type StartOptions = NonNullable<Parameters<ExecutionClient["start"]>[1]>;

function availableResource(
  resources: Readonly<Record<string, PublicationResource>>, name: string,
): PublicationResource {
  if (!Object.hasOwn(resources, name)) throw new Error(`Unknown Execution resource ${name}.`);
  return resources[name]!;
}

function pending(result: BackendPending): Pick<InvocationRecord, "wakeAt" | "progress"> {
  const delay = integer(result.retryAfterMs, "Execution retry delay", 1);
  return { wakeAt: Date.now() + Math.min(delay, 2_147_483_647),
    ...(result.progress === undefined ? {} : { progress: result.progress }) };
}

const unknownSubmission = {
  code: "submission-unknown",
  message: "The remote execution outcome is unknown. Check your Hypit account history before submitting another Invocation.",
};

function readCapacities(raw?: Readonly<Record<string, number>>): Map<string, number> {
  return new Map(Object.entries(raw ?? {}).map(([name, limit]) =>
    [identity(name, "Capacity name"), integer(limit, `Capacity ${name}`, 1)]));
}

function readDefaults(raw: Readonly<Partial<Record<string, string>>> | undefined): Readonly<Partial<Record<string, string>>> {
  if (raw === undefined) return Object.freeze({});
  const normalized: Record<string, string> = {};
  for (const [protocol, model] of Object.entries(raw)) {
    if (model === undefined) continue;
    normalized[text(protocol, "Default protocol")] = text(model, `Default model for ${protocol}`);
  }
  return Object.freeze(normalized);
}

function compileCatalogAndBindings(
  update: LocalExecutionCatalogUpdate,
  capacity: ReadonlyMap<string, number>,
): {
  readonly catalog: ReadonlyMap<string, CapabilityDescriptor>;
  readonly bindings: ReadonlyMap<string, BoundCapability>;
  readonly defaults: Readonly<Partial<Record<string, string>>>;
} {
  const catalog = new Map<string, CapabilityDescriptor>();
  for (const descriptor of update.catalog) {
    if (catalog.has(descriptor.id)) throw new Error(`Execution Catalog repeats ${descriptor.id}.`);
    catalog.set(descriptor.id, descriptor);
  }
  const bindings = new Map<string, BoundCapability>();
  for (const { handler, claims = [], bindingRevision } of update.handlers) {
    const capabilityId = handler.capability.id;
    const entry = catalog.get(capabilityId);
    if (entry === undefined || handler.capability.descriptor.id !== capabilityId || handler.capability.descriptor.protocol !== entry.protocol) {
      throw new Error(`Execution handler binds ${capabilityId}, which is not in the active Capability Catalog.`);
    }
    const outputs = Object.entries(handler.capability.outputs);
    if (outputs.length === 0) throw new Error(`Capability ${capabilityId} needs a declared output.`);
    for (const [name, output] of outputs) {
      identity(name, "Output name");
      text(output.type, "Output type");
    }
    if (bindings.has(capabilityId)) throw new Error(`Repeated execution handler for ${capabilityId}.`);
    if (new Set(claims).size !== claims.length || claims.some(claim => !capacity.has(claim))) {
      throw new Error(`Capability ${capabilityId} has invalid capacity claims.`);
    }
    const version = randomUUID();
    bindings.set(capabilityId, {
      handler,
      claims: [...claims],
      bindingRevision: () => bindingRevision ? version + ":" + bindingRevision() : version,
    });
  }
  return { catalog, bindings, defaults: readDefaults(update.defaults) };
}

class LocalExecutionRuntime implements LocalExecutionRuntimeHandle {
  #catalog: ReadonlyMap<string, CapabilityDescriptor>;
  #bindings: ReadonlyMap<string, BoundCapability>;
  #defaults: Readonly<Partial<Record<string, string>>>;
  readonly #retainedBindings = new Map<string, BoundCapability>();
  #capacity: Map<string, number>;
  readonly #storage: InvocationStorage;
  readonly #unlock: () => void;
  readonly #records: Map<string, InvocationRecord>;
  readonly #tasks = new Map<string, Promise<void>>();
  readonly #starting = new Set<string>();
  readonly #requests = new Set<Promise<unknown>>();
  readonly #mutations = new Map<string, Promise<unknown>>();
  readonly #faults = new Map<string, Error>();
  readonly #wakes = new Map<string, AbortController>();
  readonly #waiters = new Map<string, Set<() => void>>();
  readonly #invocationListeners = new Set<(observation: InvocationObservation) => void>();
  readonly #reading = new Map<string, number>();
  readonly #pendingReleases = new Set<string>();
  readonly #releasing = new Set<string>();
  readonly #retention: ResolvedRetentionPolicy;
  #drainTimer: ReturnType<typeof setTimeout> | undefined;
  #drainTimerAt: number | undefined;
  #retentionTimer: ReturnType<typeof setTimeout> | undefined;
  #retentionInterval: ReturnType<typeof setInterval> | undefined;
  #retentionSweep: Promise<void> | undefined;
  #retentionAgain = false;
  readonly #stop = new AbortController();
  #closePromise: Promise<void> | undefined;

  constructor(
    catalog: ReadonlyMap<string, CapabilityDescriptor>,
    bindings: ReadonlyMap<string, BoundCapability>,
    defaults: Readonly<Partial<Record<string, string>>>,
    capacity: Map<string, number>,
    storage: InvocationStorage,
    unlock: () => void,
    records: readonly InvocationRecord[],
    retention: ResolvedRetentionPolicy,
  ) {
    this.#catalog = catalog;
    this.#bindings = bindings;
    this.#defaults = defaults;
    this.#capacity = capacity;
    this.#storage = storage;
    this.#unlock = unlock;
    this.#records = new Map(records.map(record => [record.invocation, record]));
    this.#retention = retention;
    this.#drain();
    this.#scheduleRetentionSweep();
    if (this.#retention.sweepIntervalMs > 0) {
      this.#retentionInterval = setInterval(() => this.#scheduleRetentionSweep(), this.#retention.sweepIntervalMs);
      this.#retentionInterval.unref();
    }
  }

  activeInvocations(): readonly InvocationObservation[] {
    return [...this.#records.values()].filter(record => !terminal(record)).map(observe);
  }

  unboundActiveInvocations(): readonly InvocationObservation[] {
    return [...this.#records.values()]
      .filter(record => !terminal(record) && record.phase !== "received" && this.#findActiveBinding(record) === undefined)
      .map(observe);
  }

  subscribeInvocations(listener: (observation: InvocationObservation) => void): () => void {
    this.#invocationListeners.add(listener);
    return () => { this.#invocationListeners.delete(listener); };
  }

  #emitInvocation(record: InvocationRecord): void {
    if (this.#invocationListeners.size === 0) return;
    const snapshot = observe(record);
    for (const listener of this.#invocationListeners) {
      try { listener(snapshot); } catch { /* Observers cannot veto execution transitions. */ }
    }
  }

  updateCatalog(update: LocalExecutionCatalogUpdate): void {
    this.#stop.signal.throwIfAborted();
    const nextCapacity = update.capacities === undefined ? this.#capacity : readCapacities(update.capacities);
    const next = compileCatalogAndBindings(update, nextCapacity);
    for (const record of this.#records.values()) {
      if (terminal(record) || record.phase === "received") continue;
      if (!this.#retainedBindings.has(record.invocation)) {
        const current = this.#bindings.get(record.capability);
        if (current !== undefined) this.#retainedBindings.set(record.invocation, current);
      }
    }
    this.#capacity = nextCapacity;
    this.#catalog = next.catalog;
    this.#bindings = next.bindings;
    this.#defaults = next.defaults;
    this.#pruneRetainedBindings();
    this.#drain();
  }

  updateCapacities(capacities: Readonly<Record<string, number>>): void {
    this.#stop.signal.throwIfAborted();
    const next = readCapacities(capacities);
    for (const [capabilityId, { claims }] of this.#bindings) {
      if (claims.some(claim => !next.has(claim))) {
        throw new Error(`Capability ${capabilityId} requires capacity claims missing from updated capacities.`);
      }
    }
    this.#capacity = next;
    this.#drain();
  }

  #findActiveBinding(record: InvocationRecord): BoundCapability | undefined {
    return this.#retainedBindings.get(record.invocation) ?? this.#bindings.get(record.capability);
  }

  #pruneRetainedBindings(): void {
    if (this.#retainedBindings.size === 0) return;
    for (const id of this.#retainedBindings.keys()) {
      const record = this.#records.get(id);
      if (record === undefined || terminal(record) || record.phase === "received") {
        this.#retainedBindings.delete(id);
      }
    }
  }

  connect(): ExecutionClientLease {
    this.#stop.signal.throwIfAborted();
    const lease = new AbortController();
    const signal = AbortSignal.any([lease.signal, this.#stop.signal]);
    const check = () => signal.throwIfAborted();
    return {
      close: () => lease.abort(new Error("Execution client lease is closed.")),
      client: {
        capabilities: async options => {
          check();
          return await this.#capabilities(options?.signal === undefined ? signal : AbortSignal.any([signal, options.signal]));
        },
        defaults: async () => {
          check();
          return { ...this.#defaults };
        },
        quote: async (request, options) => {
          check();
          return await this.#track(this.#quote(request, options?.inputs ?? {}, options?.signal === undefined
            ? signal : AbortSignal.any([signal, options.signal])));
        },
        start: async (request, options) => {
          check();
          return await this.#track(this.#start(request, { ...options, signal: options?.signal === undefined
            ? signal : AbortSignal.any([signal, options.signal]) }));
        },
        get: async id => { check(); const record = this.#get(id); return record && observe(record); },
        observe: (id, options) => this.#observe(id, options?.signal === undefined
          ? signal : AbortSignal.any([signal, options.signal])),
        wait: (id, options) => this.#wait(id, options?.signal === undefined
          ? signal : AbortSignal.any([signal, options.signal])),
        cancel: async id => { check(); return await this.#track(this.#cancel(id)); },
        publication: async id => { check(); return await this.#publication(id); },
        openResource: async (invocation, output, name) => {
          check();
          const id = invocationId(invocation);
          if (this.#pendingReleases.has(id)) {
            throw new Error(`Publication for Invocation ${id} has already been released.`);
          }
          this.#beginRead(id);
          let pinReleased = false;
          const releasePin = () => {
            if (pinReleased) return;
            pinReleased = true;
            signal.removeEventListener("abort", releasePin);
            this.#endRead(id);
          };
          signal.addEventListener("abort", releasePin, { once: true });
          try {
            const publication = await this.#publication(id);
            if (publication === undefined || !Object.hasOwn(publication.outputs, output)) {
              const record = this.#get(id);
              const detail = record?.handoff === "released"
                ? "has already been released"
                : record?.handoff === "expired"
                  ? "has expired from the Delivery Spool"
                  : "is unavailable";
              throw new Error(`Publication output ${output} for Invocation ${id} ${detail}.`);
            }
            const resource = availableResource(publication.outputs[output]!.resources, name);
            const directory = join(this.#storage.spoolDirectory(id), "publication");
            const stored = await stat(join(directory, resource.path));
            if (!stored.isFile() || stored.size !== resource.size) throw new Error(`Execution resource ${name} is unavailable.`);
            await this.#storage.touchSpool(id);
            signal.throwIfAborted();
            return openStoredResource(directory, resource, {
              release: releasePin,
              acquire: () => {
                check();
                if (this.#pendingReleases.has(id)) {
                  throw new Error(`Publication for Invocation ${id} has already been released.`);
                }
                this.#beginRead(id);
                let done = false;
                const finish = () => {
                  if (done) return;
                  done = true;
                  signal.removeEventListener("abort", finish);
                  this.#endRead(id);
                };
                signal.addEventListener("abort", finish, { once: true });
                return finish;
              },
            });
          } catch (error) {
            releasePin();
            throw error;
          }
        },
        release: async id => { check(); return await this.#track(this.#release(id)); },
      },
    };
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      if (this.#drainTimer !== undefined) {
        clearTimeout(this.#drainTimer);
        this.#drainTimer = undefined;
        this.#drainTimerAt = undefined;
      }
      if (this.#retentionTimer !== undefined) {
        clearTimeout(this.#retentionTimer);
        this.#retentionTimer = undefined;
      }
      if (this.#retentionInterval !== undefined) {
        clearInterval(this.#retentionInterval);
        this.#retentionInterval = undefined;
      }
      this.#invocationListeners.clear();
      this.#stop.abort(new Error("Execution runtime is closed."));
      try { await Promise.allSettled([...this.#requests, ...this.#tasks.values(), ...(this.#retentionSweep ? [this.#retentionSweep] : [])]); }
      finally { this.#unlock(); }
    })();
    return this.#closePromise;
  }

  #beginRead(id: string): void {
    this.#reading.set(id, (this.#reading.get(id) ?? 0) + 1);
  }

  #endRead(id: string): void {
    const next = (this.#reading.get(id) ?? 0) - 1;
    if (next <= 0) {
      this.#reading.delete(id);
      if (this.#pendingReleases.has(id) && !this.#stop.signal.aborted) {
        void this.#track(this.#completePendingRelease(id)).catch(() => undefined);
      }
    } else {
      this.#reading.set(id, next);
    }
  }

  #isBusy(id: string): boolean {
    return (this.#reading.get(id) ?? 0) > 0
      || this.#pendingReleases.has(id)
      || this.#releasing.has(id)
      || this.#tasks.has(id)
      || this.#starting.has(id)
      || this.#mutations.has(id)
      || this.#waiters.has(id);
  }

  async #release(invocation: string): Promise<boolean> {
    const record = this.#get(invocation);
    if (record === undefined) return false;
    if (!terminal(record)) {
      throw new InvocationRejected(`Cannot release in-flight Invocation ${record.invocation} while in ${record.phase} phase.`);
    }
    if (record.handoff === "released" || record.handoff === "expired") return false;
    const id = record.invocation;
    if (this.#pendingReleases.has(id)) return false;
    this.#pendingReleases.add(id);
    if ((this.#reading.get(id) ?? 0) > 0) return true;
    await this.#completePendingRelease(id);
    return true;
  }

  async #completePendingRelease(id: string): Promise<void> {
    if (this.#releasing.has(id)) return;
    this.#releasing.add(id);
    try {
      if ((this.#reading.get(id) ?? 0) > 0) return;
      const current = this.#records.get(id);
      if (current === undefined || !terminal(current)) {
        this.#pendingReleases.delete(id);
        return;
      }
      await this.#storage.removeSpool(id);
      await this.#update(id, record => {
        if (!terminal(record) || record.handoff === "released" || record.handoff === "expired") return record;
        return { ...record, handoff: "released" };
      });
      this.#pendingReleases.delete(id);
    } catch (error) {
      this.#pendingReleases.delete(id);
      throw error;
    } finally {
      this.#releasing.delete(id);
    }
  }

  #scheduleRetentionSweep(): void {
    if (this.#stop.signal.aborted) return;
    if (this.#retentionSweep !== undefined) {
      this.#retentionAgain = true;
      return;
    }
    if (this.#retentionTimer !== undefined) return;
    this.#retentionTimer = setTimeout(() => {
      this.#retentionTimer = undefined;
      if (this.#stop.signal.aborted) return;
      this.#retentionSweep = this.#sweepRetention().catch(() => undefined).finally(() => {
        this.#retentionSweep = undefined;
        if (this.#retentionAgain && !this.#stop.signal.aborted) {
          this.#retentionAgain = false;
          this.#scheduleRetentionSweep();
        }
      });
    }, RETENTION_SWEEP_DEBOUNCE_MS);
    this.#retentionTimer.unref();
  }

  async #sweepRetention(): Promise<void> {
    if (this.#stop.signal.aborted) return;
    const now = Date.now();
    const spoolCandidates: { readonly id: string; readonly bytes: number; readonly lastAccessMs: number; readonly ageMs: number }[] = [];
    for (const [id, record] of [...this.#records]) {
      if (this.#stop.signal.aborted) return;
      if (!terminal(record) || this.#isBusy(id)) continue;
      const usage = await this.#storage.spoolUsage(id);
      if (usage === undefined) continue;
      const updatedMs = Date.parse(record.updatedAt);
      const lastAccessMs = Number.isFinite(updatedMs) ? Math.max(updatedMs, usage.lastAccessMs) : usage.lastAccessMs;
      spoolCandidates.push({ id, bytes: usage.bytes, lastAccessMs, ageMs: Math.max(0, now - lastAccessMs) });
    }

    if (spoolCandidates.length > 0 && !this.#stop.signal.aborted) {
      let remainingBytes = spoolCandidates.reduce((sum, entry) => sum + entry.bytes, 0);
      const expired = new Set<string>();
      const expireSpool = async (entry: { readonly id: string; readonly bytes: number }) => {
        if (this.#stop.signal.aborted) return;
        const current = this.#records.get(entry.id);
        if (current === undefined || !terminal(current) || this.#isBusy(entry.id)) return;
        this.#pendingReleases.add(entry.id);
        try {
          if ((this.#reading.get(entry.id) ?? 0) > 0) return;
          await this.#storage.removeSpool(entry.id);
          if (current.phase === "complete" && current.handoff !== "released" && current.handoff !== "expired") {
            await this.#update(entry.id, record =>
              record.phase === "complete" && record.handoff !== "released" && record.handoff !== "expired"
                ? { ...record, handoff: "expired" } : record);
          }
          expired.add(entry.id);
          remainingBytes = Math.max(0, remainingBytes - entry.bytes);
        } catch {
          // Leave memory and metadata untouched when disk removal fails; the next sweep will retry.
        } finally {
          this.#pendingReleases.delete(entry.id);
        }
      };

      for (const entry of spoolCandidates) {
        if (entry.ageMs > this.#retention.maxAgeMs) await expireSpool(entry);
      }

      if (remainingBytes > this.#retention.maxBytes) {
        const targetBytes = Math.floor(this.#retention.maxBytes * RETENTION_RECLAIM_TARGET_RATIO);
        const prioritized = spoolCandidates
          .filter(entry => !expired.has(entry.id))
          .sort((first, second) => {
            const firstPastGrace = first.ageMs >= this.#retention.graceMs ? 0 : 1;
            const secondPastGrace = second.ageMs >= this.#retention.graceMs ? 0 : 1;
            if (firstPastGrace !== secondPastGrace) return firstPastGrace - secondPastGrace;
            return first.lastAccessMs - second.lastAccessMs;
          });
        for (const entry of prioritized) {
          if (remainingBytes <= targetBytes || this.#stop.signal.aborted) break;
          await expireSpool(entry);
        }
      }
    }

    for (const [id, record] of [...this.#records]) {
      if (this.#stop.signal.aborted) return;
      if (!terminal(record) || this.#isBusy(id)) continue;
      if (record.phase === "complete" && record.handoff !== "released" && record.handoff !== "expired") continue;
      const updatedMs = Date.parse(record.updatedAt);
      if (!Number.isFinite(updatedMs)) continue;
      if (now - updatedMs <= this.#retention.tombstoneMaxAgeMs) continue;
      try {
        await this.#storage.removeSpool(id);
        await this.#storage.removeRecord(id);
        if (!this.#isBusy(id)) {
          this.#records.delete(id);
          this.#faults.delete(id);
        }
      } catch {
        // Keep the tombstone record in memory until disk removal succeeds.
      }
    }
  }

  #track<T>(task: Promise<T>): Promise<T> {
    this.#requests.add(task);
    const forget = () => this.#requests.delete(task);
    void task.then(forget, forget);
    return task;
  }

  async #support(handler: CapabilityHandler, signal: AbortSignal): Promise<CapabilitySupport> {
    if (handler.support === undefined) return { status: "available", restrictions: [] };
    try { return await handler.support(signal); }
    catch (error) {
      signal.throwIfAborted();
      return { status: "unknown", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async #capabilities(signal: AbortSignal): Promise<readonly ExecutionCapabilityProjection[]> {
    return await Promise.all([...this.#catalog.values()].map(async descriptor => {
      const bound = this.#bindings.get(descriptor.id);
      if (bound === undefined) {
        return {
          descriptor: structuredClone(descriptor),
          support: { status: "unavailable" as const, reason: `${descriptor.title} is unavailable.` },
        };
      }
      return {
        descriptor: structuredClone(descriptor),
        binding: bound.bindingRevision(),
        support: await this.#support(bound.handler, signal),
      };
    }));
  }

  #get(invocation: string): InvocationRecord | undefined {
    return this.#records.get(invocationId(invocation));
  }

  #required(invocation: string): InvocationRecord {
    const id = invocationId(invocation);
    const record = this.#records.get(id);
    if (record === undefined) throw new Error(`Unknown Invocation ${id}.`);
    return record;
  }

  async #publication(invocation: string): Promise<Publication | undefined> {
    const record = this.#get(invocation);
    if (record?.phase !== "complete") return undefined;
    const id = record.invocation;
    if (record.handoff === "released" || record.handoff === "expired" || this.#pendingReleases.has(id)) {
      return undefined;
    }
    const publication = await this.#storage.publication(id);
    if (publication === undefined) {
      await this.#update(id, current =>
        current.phase === "complete" && current.handoff !== "released" && current.handoff !== "expired"
          ? { ...current, handoff: "expired" } : current);
      return undefined;
    }
    if (publication.capability !== record.capability) {
      throw new Error(`Invocation ${id} has no matching Publication manifest.`);
    }
    await this.#storage.touchSpool(id);
    return publication;
  }

  private async prepareInvocation(request: InvocationRequest, inputs: QuoteInputs, purpose: "quote" | "start", signal: AbortSignal) {
    object(request, "Invocation request", ["capability", "input", "expectedBinding"]);
    const capability = text(request.capability, "Capability id");
    const descriptor = this.#catalog.get(capability);
    if (descriptor === undefined) throw new Error(`Capability ${capability} is not in the Hypit model catalog.`);
    if (purpose === "start" && descriptor.status === "retired") throw new Error(`${descriptor.title} is retired and no longer runs.`);
    const bound = this.#bindings.get(capability);
    if (bound === undefined) {
      throw new Error(`${descriptor.title} is not available in this Hypit runtime.`);
    }
    const { handler, claims, bindingRevision } = bound;
    const binding = bindingRevision();
    if (request.expectedBinding !== undefined && binding !== request.expectedBinding) {
      throw new Error("The execution account or binding changed. Refresh the quote.");
    }
    const support = await this.#support(handler, signal);
    if (support.status === "unavailable") {
      throw new Error(`${descriptor.title} cannot run now. ${support.reason}`);
    }
    if (purpose === "start" && support.status === "unknown" && support.action === "sign-in") {
      throw new Error(support.reason);
    }
    const runnable = support.status === "available" && support.restrictions.length > 0
      ? constrainCapability(handler.capability, support.restrictions) : handler.capability;
    const input = json(runnable.readRequest(json(request.input, "Invocation input")), "Invocation input");
    runnable.checkInputs(input, inputs);
    handler.check?.(input, inputs);
    return { handler, claims, capability, input, binding, bindingRevision, support };
  }

  async #quote(request: InvocationRequest, sourceMetadata: QuoteInputs, signal: AbortSignal): Promise<ExecutionQuote> {
    signal.throwIfAborted();
    const inputs = Object.fromEntries(Object.entries(object(sourceMetadata, "Quote inputs")).map(([name, raw]) => {
      identity(name, "Input resource name");
      const value = object(raw, "Quote input", ["mediaType", "size", "durationSeconds", "width", "height", "frameRate"]);
      const mediaType = text(value.mediaType, "Input media type");
      const size = value.size === undefined ? undefined : integer(value.size, "Input size", 0);
      const durationSeconds = value.durationSeconds;
      if (durationSeconds !== undefined && (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0)) {
        throw new Error("Input durationSeconds is invalid.");
      }
      const width = value.width === undefined ? undefined : integer(value.width, "Input width", 1);
      const height = value.height === undefined ? undefined : integer(value.height, "Input height", 1);
      const frameRate = value.frameRate;
      if (frameRate !== undefined && (typeof frameRate !== "number" || !Number.isFinite(frameRate) || frameRate <= 0)) {
        throw new Error("Input frameRate is invalid.");
      }
      return [name, {
        mediaType,
        ...(size === undefined ? {} : { size }),
        ...(durationSeconds === undefined ? {} : { durationSeconds }),
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        ...(frameRate === undefined ? {} : { frameRate }),
      }];
    }));
    const { handler, capability, input, binding, bindingRevision, support } =
      await this.prepareInvocation(request, inputs, "quote", signal);
    const result = support.status === "unknown" && support.action === "sign-in"
      ? { kind: "unavailable" as const, reason: support.reason, action: support.action }
      : await handler.quote?.(input, inputs, signal)
        ?? { kind: "unavailable" as const, reason: "Hypit did not publish a quote for this request." };
    if (binding !== bindingRevision()) throw new Error("The execution account or binding changed. Refresh the quote.");
    const target = { capability, binding };
    if ((result.kind === "rates" && !result.rates.length) || (result.kind === "estimate" && !result.cost.length)) {
      return { ...target, kind: "unavailable", reason: "Hypit did not provide a usable quote." };
    }
    if (result.kind === "unavailable" && handler.reference) {
      let reference: ReferencePrice | undefined;
      try {
        reference = await handler.reference(input, inputs, signal);
      } catch {
        signal.throwIfAborted();
      }
      if (reference) return { ...result, ...target, reference };
    }
    return { ...result, ...target };
  }

  async #start(request: InvocationRequest, options: StartOptions): Promise<string> {
    const signal = options.signal ?? this.#stop.signal;
    signal.throwIfAborted();
    const sources = Object.entries(options.inputs ?? {});
    const metadata = Object.fromEntries(sources.map(([name, source]) => {
      identity(name, "Input resource name");
      const mediaType = text(source.mediaType, "Input media type");
      const size = source.size === undefined ? undefined : integer(source.size, "Input size", 0);
      return [name, { mediaType, ...(size === undefined ? {} : { size }) }];
    }));
    let prepared: Awaited<ReturnType<LocalExecutionRuntime["prepareInvocation"]>>;
    try { prepared = await this.prepareInvocation(request, metadata, "start", signal); }
    catch (error) { throw new InvocationRejected(error instanceof Error ? error.message : String(error), { cause: error }); }
    const { handler, claims, capability, input } = prepared;
    const id = options.invocation === undefined ? randomUUID() : invocationId(options.invocation);
    if (this.#records.has(id) || this.#starting.has(id)) throw new InvocationIdentityConflict(id);
    this.#starting.add(id);
    let stage: string | undefined;
    try {
      stage = await this.#storage.incoming();
      const inputs: [string, PublicationResource][] = [];
      for (const [index, [name, source]] of sources.entries()) {
        inputs.push([name, await stageResource(stage, `inputs/${index}.bin`, source, signal)]);
      }
      const staged = Object.fromEntries(inputs);
      handler.capability.checkInputs(input, staged);
      handler.check?.(input, staged);
      signal.throwIfAborted();
      if (prepared.binding !== prepared.bindingRevision()) {
        throw new InvocationRejected("The execution account or binding changed. Refresh the quote.");
      }
      const now = new Date().toISOString();
      const record: InvocationRecord = {
        format: "hypit.invocation", invocation: id, capability, phase: "queued",
        createdAt: now, updatedAt: now, request: input, inputs: staged, claims,
      };
      await this.#storage.create(record, stage);
      this.#records.set(id, record);
      this.#emitInvocation(record);
      this.#drain();
      return id;
    } finally {
      this.#starting.delete(id);
      if (stage !== undefined) await rm(stage, { recursive: true, force: true });
    }
  }

  async *#observe(invocation: string, signal: AbortSignal): AsyncGenerator<ReturnType<typeof observe>> {
    let last: InvocationRecord | undefined;
    while (true) {
      signal.throwIfAborted();
      const record = this.#required(invocation);
      if (record !== last) {
        last = record;
        yield observe(record);
        if (terminal(record)) return;
        continue;
      }
      const fault = this.#faults.get(record.invocation);
      if (fault !== undefined) throw fault;
      await new Promise<void>((resolve, reject) => {
        const id = record.invocation;
        const listeners = this.#waiters.get(id) ?? new Set();
        const clear = () => {
          signal.removeEventListener("abort", abort);
          listeners.delete(changed);
          if (listeners.size === 0) this.#waiters.delete(id);
        };
        const changed = () => { clear(); resolve(); };
        const abort = () => { clear(); reject(signal.reason); };
        listeners.add(changed);
        this.#waiters.set(id, listeners);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  }

  async #wait(invocation: string, signal: AbortSignal): Promise<ReturnType<typeof observe>> {
    let final: ReturnType<typeof observe> | undefined;
    for await (const observation of this.#observe(invocation, signal)) final = observation;
    return final!;
  }

  #notify(id: string): void {
    for (const changed of this.#waiters.get(id) ?? []) changed();
  }

  #update(id: string, update: (current: InvocationRecord) => InvocationRecord): Promise<InvocationRecord> {
    const task = (this.#mutations.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const current = this.#records.get(id)!;
      const result = update(current);
      if (result === current) return current;
      const next = readInvocation({ ...result, updatedAt: new Date().toISOString() }, current.invocation);
      await this.#storage.save(next);
      this.#records.set(id, next);
      this.#notify(id);
      this.#emitInvocation(next);
      if (current.phase !== next.phase) this.#drain();
      return next;
    });
    this.#mutations.set(id, task);
    const forget = () => { if (this.#mutations.get(id) === task) this.#mutations.delete(id); };
    void task.then(forget, forget);
    return task;
  }

  async #cancel(invocation: string): Promise<ReturnType<typeof observe>> {
    const id = this.#required(invocation).invocation;
    const record = await this.#update(id, current => {
      if (current.cancellation !== undefined || terminal(current)) return current;
      if (current.phase === "queued") {
        const { wakeAt: _wakeAt, progress: _progress, ...next } = current;
        return { ...next, phase: "cancelled", cancellation: "confirmed" };
      }
      if (current.phase === "collecting" || current.phase === "received") return { ...current, cancellation: "too-late" };
      return { ...current, cancellation: "requested" };
    });
    this.#wakes.get(id)?.abort();
    if (record.phase === "cancelled" && !this.#tasks.has(id)) {
      this.#retainedBindings.delete(id);
      await this.#storage.removeSpool(id);
      this.#scheduleRetentionSweep();
    }
    return observe(record);
  }

  #effectiveClaims(record: InvocationRecord): readonly string[] {
    const current = this.#findActiveBinding(record);
    return current?.claims ?? record.claims;
  }

  #scheduleDrainWake(nextWakeAt: number, now: number): void {
    if (!Number.isFinite(nextWakeAt)) {
      if (this.#drainTimer !== undefined) {
        clearTimeout(this.#drainTimer);
        this.#drainTimer = undefined;
        this.#drainTimerAt = undefined;
      }
      return;
    }
    if (this.#drainTimer !== undefined && this.#drainTimerAt === nextWakeAt) return;
    if (this.#drainTimer !== undefined) clearTimeout(this.#drainTimer);
    this.#drainTimerAt = nextWakeAt;
    const delayMs = Math.max(1, Math.min(nextWakeAt - now, 2_147_483_647));
    this.#drainTimer = setTimeout(() => {
      this.#drainTimer = undefined;
      this.#drainTimerAt = undefined;
      this.#drain();
    }, delayMs);
  }

  #drain(): void {
    if (this.#stop.signal.aborted) return;
    const now = Date.now();
    const used = new Map<string, number>();
    const occupy = (claims: readonly string[]) => {
      for (const claim of claims) used.set(claim, (used.get(claim) ?? 0) + 1);
    };
    for (const [id, record] of this.#records) {
      if (record.phase === "submitting" || record.phase === "running"
        || (record.phase === "queued" && this.#tasks.has(id))) {
        occupy(this.#effectiveClaims(record));
      }
    }
    let nextWakeAt = Number.POSITIVE_INFINITY;
    for (const [id, record] of this.#records) {
      if (terminal(record) || this.#tasks.has(id) || this.#faults.has(id)) continue;
      if (record.phase !== "received" && this.#findActiveBinding(record) === undefined) continue;
      if (record.phase === "queued") {
        if (record.wakeAt !== undefined && record.wakeAt > now) {
          if (record.wakeAt < nextWakeAt) nextWakeAt = record.wakeAt;
          continue;
        }
        const claims = this.#effectiveClaims(record);
        if (claims.some(claim => {
          const limit = this.#capacity.get(claim);
          return limit !== undefined && (used.get(claim) ?? 0) >= limit;
        })) continue;
        occupy(claims);
      }
      const task = this.#run(id).catch((error: unknown) => {
        if (!this.#stop.signal.aborted) {
          this.#faults.set(id, new Error(`Invocation ${id} paused after an execution error.`, { cause: error }));
          this.#notify(id);
        }
      }).finally(() => { this.#tasks.delete(id); this.#drain(); });
      this.#tasks.set(id, task);
    }
    this.#scheduleDrainWake(nextWakeAt, now);
  }

  #context(record: InvocationRecord): BackendContext {
    const id = record.invocation;
    return {
      invocation: id, request: structuredClone(record.request), signal: this.#stop.signal,
      openInput: name => {
        const resource = availableResource(record.inputs, name);
        const directory = this.#storage.spoolDirectory(id);
        return {
          ...openStoredResource(directory, resource),
          filePath: join(directory, resource.path),
        };
      },
    };
  }

  async #fail(id: string, failure: InvocationFailure, receipt?: BackendReceipt): Promise<void> {
    await this.#update(id, current => {
      const { wakeAt, progress, received, ...record } = current;
      return { ...record, phase: "failed", failure,
        ...(receipt === undefined ? {} : { receipt }),
        ...(record.cancellation === "requested" ? { cancellation: "failed" as const } : {}) };
    });
  }

  async #defer(id: string, result: BackendDeferred): Promise<void> {
    const delay = integer(result.retryAfterMs, "Execution retry delay", 1);
    const wakeAt = Date.now() + Math.min(delay, 2_147_483_647);
    await this.#update(id, current => {
      if (terminal(current)) return current;
      if (current.cancellation === "requested") {
        const { wakeAt: _wakeAt, progress: _progress, ...next } = current;
        return { ...next, phase: "cancelled", cancellation: "confirmed" };
      }
      if (current.receipt !== undefined) {
        throw new Error(`Invocation ${id} cannot defer submission after recording a remote receipt.`);
      }
      const { wakeAt: _wakeAt, progress: _progress, ...rest } = current;
      return {
        ...rest,
        phase: "queued",
        wakeAt,
        ...(result.progress === undefined ? {} : { progress: result.progress }),
      };
    });
  }

  async #submitted(id: string, result: BackendSubmission | undefined): Promise<boolean> {
    if (result === undefined) {
      await this.#fail(id, unknownSubmission);
      return false;
    }
    if (result.status === "deferred") {
      await this.#defer(id, result);
      return true;
    }
    if (result.status === "failed") {
      await this.#fail(id, result.failure, result.receipt);
      return false;
    }
    const receipt = readReceipt(result.receipt);
    await this.#update(id, record => result.status === "pending"
      ? { ...record, phase: "running", receipt, ...pending(result) }
      : { ...record, phase: "collecting", receipt,
        ...(record.cancellation === "requested" ? { cancellation: "too-late" as const } : {}) });
    await this.#storage.clearInputs(id).catch(() => undefined);
    return false;
  }

  async #delay(record: InvocationRecord): Promise<void> {
    const duration = (record.wakeAt ?? 0) - Date.now();
    if (duration <= 0 || (record.phase === "running" && record.cancellation === "requested")) return;
    const id = record.invocation;
    const wake = new AbortController();
    this.#wakes.set(id, wake);
    const signal = AbortSignal.any([wake.signal, this.#stop.signal]);
    try { await pause(duration, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
    finally { this.#wakes.delete(id); }
  }

  async #run(id: string): Promise<void> {
    const signal = this.#stop.signal;
    await Promise.resolve();
    while (!signal.aborted) {
      const record = this.#records.get(id)!;
      if (terminal(record)) break;
      if (record.phase === "received") {
        const existing = await this.#storage.publication(record.invocation);
        if (existing === undefined) await this.#storage.publish(record.received!);
        else if (JSON.stringify(existing) !== JSON.stringify(record.received)) {
          throw new Error("Committed Publication differs from the received outputs.");
        }
        await this.#update(id, ({ received, progress, ...current }) => ({ ...current, phase: "complete", handoff: "available" }));
        continue;
      }

      const binding = this.#findActiveBinding(record);
      if (binding === undefined) break;
      const { handler } = binding;
      if (record.phase === "queued") {
        const submitting = await this.#update(id, current => {
          if (current.phase !== "queued") return current;
          const { wakeAt: _wakeAt, progress: _progress, ...rest } = current;
          return { ...rest, phase: "submitting" };
        });
        if (submitting.phase !== "submitting" || signal.aborted) continue;
        if (handler.kind === "direct") {
          if (await this.#direct(submitting, handler, false)) break;
          continue;
        }
        if (await this.#submitJob(submitting, handler)) break;
        continue;
      }
      if (record.phase === "submitting") {
        if (handler.kind === "direct") {
          await this.#delay(record);
          if (!signal.aborted && await this.#direct(record, handler, true)) break;
        } else if (await this.#submitted(id, await handler.reconcile?.(this.#context(record)))) break;
        continue;
      }

      if (handler.kind !== "job") throw new Error(`Invocation ${id} needs an asynchronous job handler.`);
      if (record.phase === "running" && record.cancellation === "requested") {
        const context = { ...this.#context(record), receipt: structuredClone(record.receipt!) };
        const outcome = await handler.cancel?.(context) ?? "unsupported";
        await this.#update(id, current => {
          if (outcome === "confirmed") {
            const { wakeAt, progress, ...next } = current;
            return { ...next, phase: "cancelled", cancellation: outcome };
          }
          return { ...current, cancellation: outcome };
        });
        continue;
      }
      await this.#delay(record);
      if (signal.aborted || this.#records.get(id)?.cancellation !== record.cancellation) continue;

      if (record.phase === "running") {
        const result = await handler.poll({ ...this.#context(record), receipt: structuredClone(record.receipt!) });
        if (result.status === "failed") await this.#fail(id, result.failure, result.receipt);
        else await this.#update(id, current => {
          if (result.status === "pending") return { ...current, ...pending(result) };
          const { wakeAt, progress, ...next } = current;
          if (result.status === "cancelled") return { ...next, phase: "cancelled", cancellation: "confirmed" };
          return { ...next, phase: "collecting",
            ...(current.cancellation === "requested" ? { cancellation: "too-late" as const } : {}) };
        });
      } else await this.#receive(record, handler, writer =>
        handler.collect({ ...this.#context(record), receipt: structuredClone(record.receipt!), ...writer }));
    }
    const finalRecord = this.#records.get(id)!;
    if (terminal(finalRecord)) {
      this.#retainedBindings.delete(id);
      if (finalRecord.phase === "failed" || finalRecord.phase === "cancelled") {
        await this.#storage.removeSpool(id);
      } else {
        await this.#storage.clearWork(id);
      }
      this.#pruneRetainedBindings();
      this.#scheduleRetentionSweep();
    }
  }

  async #direct(record: InvocationRecord, handler: DirectCapabilityHandler, recovering: boolean): Promise<boolean> {
    const id = record.invocation;
    if (recovering && (record.receipt === undefined || handler.recover === undefined)) {
      await this.#fail(id, unknownSubmission);
      return false;
    }
    return await this.#receive(record, handler, async writer => {
      const context = { ...this.#context(record), ...writer };
      if (recovering) return await handler.recover!({ ...context, receipt: structuredClone(record.receipt!) });
      try {
        return await handler.run({
          ...context,
          checkpointReceipt: async receipt => {
            await this.#update(id, current => ({ ...current, receipt: readReceipt(receipt) }));
          },
        });
      } catch (error) {
        if (context.signal.aborted) throw error;
        if (handler.recover !== undefined && this.#records.get(id)?.receipt !== undefined) {
          return { status: "pending", retryAfterMs: 1_000 };
        }
        return { status: "failed", failure: unknownSubmission };
      }
    });
  }

  async #commitOutputs(
    id: string,
    capability: string,
    definitions: Readonly<Record<string, CapabilityOutput>>,
    resources: ReadonlyMap<string, ReadonlyMap<string, Promise<PublicationResource>>>,
    values: Readonly<Record<string, JsonValue>>,
  ): Promise<void> {
    if (Object.keys(values).length !== Object.keys(definitions).length) {
      throw new Error("Execution outputs differ from the Capability declaration.");
    }
    const outputs = await Promise.all(Object.entries(definitions).map(async ([name, output]) => {
      if (!Object.hasOwn(values, name)) throw new Error(`Execution did not return output ${name}.`);
      const files = Object.fromEntries(await Promise.all([...(resources.get(name) ?? [])].map(async ([key, value]) => [key, await value])));
      return [name, { type: output.type, value: output.read(values[name], structuredClone(files)), resources: files }];
    }));
    const publication: Publication = readPublication({
      format: "hypit.publication", invocation: id, capability,
      publishedAt: new Date().toISOString(), outputs: Object.fromEntries(outputs),
    }, id);
    await this.#update(id, ({ wakeAt, progress, ...current }) => ({ ...current, phase: "received", received: publication,
      ...(current.cancellation === "requested" ? { cancellation: "too-late" as const } : {}) }));
    await this.#storage.clearInputs(id).catch(() => undefined);
  }

  async #submitJob(record: InvocationRecord, handler: JobCapabilityHandler): Promise<boolean> {
    const id = record.invocation;
    const stage = join(this.#storage.spoolDirectory(id), ".collecting");
    const definitions = handler.capability.outputs;
    const resources = new Map<string, Map<string, Promise<PublicationResource>>>();
    let stagePrepared: Promise<void> | undefined;
    let nextFile = 0;
    const ensureStage = () => stagePrepared ??= (async () => {
      await rm(stage, { recursive: true, force: true });
      await mkdir(join(stage, "files"), { recursive: true, mode: 0o700 });
    })();
    let result: BackendSubmission | BackendOutputs | undefined;
    try {
      result = await handler.submit({
        ...this.#context(record),
        writeResource: (output, name, source) => {
          if (!Object.hasOwn(definitions, output)) throw new Error(`Unknown output ${output}.`);
          identity(name, "Output resource name");
          text(source.mediaType, "Output resource media type");
          if (source.size !== undefined) integer(source.size, "Output resource size", 0);
          const files = resources.get(output) ?? new Map();
          if (files.has(name)) throw new Error(`Repeated resource ${name} for output ${output}.`);
          const work = ensureStage().then(() => stageResource(stage, `files/${nextFile++}.bin`, source, this.#stop.signal));
          void work.catch(() => undefined);
          files.set(name, work);
          resources.set(output, files);
          return work;
        },
      });
    } catch {
      await Promise.allSettled([...resources.values()].flatMap(files => [...files.values()]));
      if (stagePrepared !== undefined) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
      return this.#stop.signal.aborted;
    }
    await Promise.allSettled([...resources.values()].flatMap(files => [...files.values()]));
    if (result !== undefined && result.status === "complete") {
      await this.#commitOutputs(id, record.capability, definitions, resources, result.values);
      return false;
    }
    if (stagePrepared !== undefined) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    return await this.#submitted(id, result);
  }

  async #receive(
    record: InvocationRecord, handler: CapabilityHandler,
    receive: (writer: BackendOutputWriter) => Promise<BackendCollection | BackendDeferred>,
  ): Promise<boolean> {
    const id = record.invocation;
    const stage = join(this.#storage.spoolDirectory(id), ".collecting");
    await rm(stage, { recursive: true, force: true });
    await mkdir(join(stage, "files"), { recursive: true, mode: 0o700 });
    const definitions = handler.capability.outputs;
    const resources = new Map<string, Map<string, Promise<PublicationResource>>>();
    let nextFile = 0;
    let result;
    try {
      result = await receive({
        writeResource: (output, name, source) => {
          if (!Object.hasOwn(definitions, output)) throw new Error(`Unknown output ${output}.`);
          identity(name, "Output resource name");
          text(source.mediaType, "Output resource media type");
          if (source.size !== undefined) integer(source.size, "Output resource size", 0);
          const files = resources.get(output) ?? new Map();
          if (files.has(name)) throw new Error(`Repeated resource ${name} for output ${output}.`);
          const work = stageResource(stage, `files/${nextFile++}.bin`, source, this.#stop.signal);
          void work.catch(() => undefined);
          files.set(name, work);
          resources.set(output, files);
          return work;
        },
      });
    } finally {
      await Promise.allSettled([...resources.values()].flatMap(files => [...files.values()]));
    }
    if (result.status === "deferred") {
      await rm(stage, { recursive: true, force: true }).catch(() => undefined);
      await this.#defer(id, result);
      return true;
    }
    if (result.status === "failed") { await this.#fail(id, result.failure, result.receipt); return false; }
    if (result.status === "pending") { await this.#update(id, current => ({ ...current, ...pending(result) })); return false; }
    await this.#commitOutputs(id, record.capability, definitions, resources, result.values);
    return false;
  }
}

export async function openLocalExecutionRuntime(options: LocalExecutionRuntimeOptions): Promise<LocalExecutionRuntimeHandle> {
  const root = resolve(text(options.dataRoot, "Execution data root"));
  const capacity = readCapacities(options.capacities);
  const retention = resolveRetentionPolicy(options.retention);
  const { catalog, bindings, defaults } = compileCatalogAndBindings(options, capacity);
  const unlock = await lockExecutionStore(root);
  try {
    const spoolRoot = options.spoolRoot === undefined
      ? join(root, "spool")
      : resolve(text(options.spoolRoot, "Execution spool root"));
    const storage = new InvocationStorage(root, spoolRoot);
    const records = await storage.open();
    records.sort((first, second) => first.createdAt.localeCompare(second.createdAt));
    return new LocalExecutionRuntime(catalog, bindings, defaults, capacity, storage, unlock, records, retention);
  } catch (error) { unlock(); throw error; }
}
