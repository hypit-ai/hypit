import type { ExecutionRuntime, InvocationObservation } from "@hypit/execution";
import type { ProjectBoundary, ProjectExecutionClientLease } from "@hypit/project";
import type { AgentModelCatalog, ApplicationExecutionProjection } from "./types.js";

export type { ApplicationExecutionProjection };

export type ApplicationExecutionObserver = {
  observe(signal?: AbortSignal): Promise<ApplicationExecutionProjection>;
  catalog?(signal?: AbortSignal): Promise<AgentModelCatalog | undefined>;
  checkUpdates?(): void;
};

/** Embedded Hypit cloud Execution backend available to project-scoped Capability Invocation clients. */
export type ApplicationExecutionBackend = {
  openProjectClient(boundary: ProjectBoundary): ProjectExecutionClientLease | undefined
    | Promise<ProjectExecutionClientLease | undefined>;
  activeInvocations?(): readonly InvocationObservation[];
  subscribeInvocations?(listener: (observation: InvocationObservation) => void): () => void;
  cancelInvocation?(invocation: string): Promise<void>;
  /** Update the local runtime's account-level generation concurrency limit live. */
  setAccountConcurrency?(limit: number): void;
  close(): void | Promise<void>;
};

/** Bind the embedded Hypit Execution runtime and lease its client to Projects opened by this ApplicationHost. */
export function bindApplicationExecutionRuntime(
  runtime: ExecutionRuntime,
  allowsProject: (boundary: ProjectBoundary) => boolean = () => true,
  controls?: {
    readonly setAccountConcurrency?: (limit: number) => void;
  },
): ApplicationExecutionBackend {
  return {
    openProjectClient: boundary => allowsProject(boundary) ? runtime.connect() : undefined,
    ...(runtime.activeInvocations === undefined ? {} : { activeInvocations: () => runtime.activeInvocations!() }),
    ...(runtime.subscribeInvocations === undefined ? {} : {
      subscribeInvocations: listener => runtime.subscribeInvocations!(listener),
    }),
    cancelInvocation: async invocation => {
      const lease = runtime.connect();
      try {
        await lease.client.cancel(invocation);
      } finally {
        await lease.close();
      }
    },
    ...(controls?.setAccountConcurrency === undefined ? {} : {
      setAccountConcurrency: limit => controls.setAccountConcurrency!(limit),
    }),
    close() {},
  };
}

export class ApplicationExecutionService {
  readonly #backend: ApplicationExecutionBackend | undefined;
  readonly #observer: ApplicationExecutionObserver | undefined;
  readonly #listeners = new Set<() => void>();
  #observed: ApplicationExecutionProjection;
  #observedSignature: string;
  #refreshing: Promise<ApplicationExecutionProjection> | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(
    backend?: ApplicationExecutionBackend,
    observer?: ApplicationExecutionObserver,
    initial?: Partial<Omit<ApplicationExecutionProjection, "available">>,
  ) {
    this.#backend = backend;
    this.#observer = observer;
    this.#observed = {
      available: backend !== undefined,
      ...(initial?.catalogRevision === undefined ? {} : { catalogRevision: initial.catalogRevision }),
    };
    this.#observedSignature = JSON.stringify(this.#observed);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* Observers cannot veto an execution refresh. */ }
    }
  }

  observe(): ApplicationExecutionProjection {
    return { ...this.#observed };
  }

  notifyChanged(patch?: Partial<Omit<ApplicationExecutionProjection, "available">>): void {
    if (this.#closePromise !== undefined) return;
    if (patch !== undefined) {
      const nextCatalogRevision = patch.catalogRevision ?? this.#observed.catalogRevision;
      this.#observed = {
        available: this.#observed.available,
        ...(nextCatalogRevision === undefined ? {} : { catalogRevision: nextCatalogRevision }),
      };
      this.#observedSignature = JSON.stringify(this.#observed);
    }
    this.#emit();
  }

  async catalog(signal?: AbortSignal): Promise<AgentModelCatalog | undefined> {
    if (this.#closePromise !== undefined || this.#observer?.catalog === undefined) return undefined;
    try {
      return await this.#observer.catalog(signal);
    } catch {
      return undefined;
    }
  }

  async refresh(signal?: AbortSignal): Promise<ApplicationExecutionProjection> {
    if (this.#closePromise !== undefined || this.#observer === undefined) return this.observe();
    this.#observer.checkUpdates?.();
    const running = this.#refreshing ??= (async () => {
      const next = await this.#observer!.observe(signal).catch((): ApplicationExecutionProjection => ({
        ...this.#observed,
        available: this.#backend !== undefined,
      }));
      const signature = JSON.stringify(next);
      if (signature !== this.#observedSignature) {
        this.#observed = { ...next };
        this.#observedSignature = signature;
        this.#emit();
      }
      return this.observe();
    })();
    try {
      return await running;
    } finally {
      if (this.#refreshing === running) this.#refreshing = undefined;
    }
  }

  activeInvocations(): readonly InvocationObservation[] {
    if (this.#closePromise !== undefined) return [];
    return this.#backend?.activeInvocations?.() ?? [];
  }

  subscribeInvocations(listener: (observation: InvocationObservation) => void): () => void {
    if (this.#closePromise !== undefined) return () => {};
    return this.#backend?.subscribeInvocations?.(listener) ?? (() => {});
  }

  async cancelInvocation(invocation: string): Promise<void> {
    if (this.#closePromise !== undefined) return;
    if (this.#backend?.cancelInvocation === undefined) {
      throw new Error("Execution cancellation is unavailable on this host.");
    }
    await this.#backend.cancelInvocation(invocation);
  }

  setAccountConcurrency(limit: number): void {
    if (this.#closePromise !== undefined) return;
    this.#backend?.setAccountConcurrency?.(limit);
  }

  async openProjectClient(boundary: ProjectBoundary): Promise<ProjectExecutionClientLease | undefined> {
    if (this.#closePromise !== undefined) throw new Error("Execution service is closed.");
    if (this.#backend === undefined) return undefined;
    return await this.#backend.openProjectClient(structuredClone(boundary));
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#listeners.clear();
      if (this.#backend !== undefined) {
        await this.#backend.close();
      }
    })();
    return this.#closePromise;
  }
}

export function openApplicationExecutionService(
  backend?: ApplicationExecutionBackend,
  observer?: ApplicationExecutionObserver,
  initial?: Partial<Omit<ApplicationExecutionProjection, "available">>,
): ApplicationExecutionService {
  return new ApplicationExecutionService(backend, observer, initial);
}
