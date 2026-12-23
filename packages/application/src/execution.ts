import type { ExecutionEnvironment, InvocationAddress, InvocationObservation } from "@hypit/execution";
import type { ProjectBoundary, ProjectExecutionClient, ProjectExecutionClientLease, ProjectExecutionDiscovery } from "@hypit/project";
import type { AgentModelCatalog } from "./types.js";

export type ApplicationExecutionAuthStatus = "connected" | "disconnected" | "needs-refresh" | "reconnect" | "unavailable";

export type ApplicationExecutionEnvironmentProjection = ExecutionEnvironment["projection"] & {
  readonly online?: boolean;
  readonly authStatus?: ApplicationExecutionAuthStatus;
};

export type ApplicationExecutionFinding = {
  readonly severity: "info" | "warning" | "error";
  readonly code: string;
  readonly message: string;
};

export type ApplicationExecutionObserver = {
  observe(signal?: AbortSignal): Promise<readonly ApplicationExecutionEnvironmentProjection[]>;
  doctor?(environment: string, signal?: AbortSignal): Promise<readonly ApplicationExecutionFinding[]>;
  catalog?(signal?: AbortSignal): Promise<AgentModelCatalog | undefined>;
  checkUpdates?(): void;
};

/** Selected AIGC Provider/model deployment available to project-scoped Capability Invocation clients. */
export type ApplicationExecutionEnvironment = {
  readonly projection: ExecutionEnvironment["projection"];
  openProjectClient(boundary: ProjectBoundary): ProjectExecutionClientLease | undefined
    | Promise<ProjectExecutionClientLease | undefined>;
  activeInvocations?(): readonly InvocationObservation[];
  subscribeInvocations?(listener: (observation: InvocationObservation) => void): () => void;
  cancelInvocation?(address: InvocationAddress): Promise<void>;
  /** Update the local Environment's account-level generation concurrency limit live. */
  setAccountConcurrency?(limit: number): void;
  close(): void | Promise<void>;
};

/** Borrow an Environment and lease its clients to the Projects selected by this application deployment. */
export function bindApplicationExecutionEnvironment(
  environment: ExecutionEnvironment,
  allowsProject: (boundary: ProjectBoundary) => boolean = () => true,
  controls?: {
    readonly setAccountConcurrency?: (limit: number) => void;
  },
): ApplicationExecutionEnvironment {
  return {
    projection: environment.projection,
    openProjectClient: boundary => allowsProject(boundary) ? environment.connect() : undefined,
    ...(environment.activeInvocations === undefined ? {} : { activeInvocations: () => environment.activeInvocations!() }),
    ...(environment.subscribeInvocations === undefined ? {} : {
      subscribeInvocations: listener => environment.subscribeInvocations!(listener),
    }),
    cancelInvocation: async address => {
      const lease = environment.connect();
      try {
        await lease.client.cancel(address);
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

function identity(value: string, label: string): void {
  if (!/^[a-z][a-z0-9.-]{0,191}$/u.test(value)) {
    throw new Error(`${label} must be a stable lowercase identity.`);
  }
}

export class ApplicationExecutionDirectory {
  readonly #environments: ReadonlyMap<string, ApplicationExecutionEnvironment>;
  readonly #discover: ((boundary: ProjectBoundary) => ProjectExecutionDiscovery) | undefined;
  readonly #observer: ApplicationExecutionObserver | undefined;
  readonly #listeners = new Set<() => void>();
  #observed: readonly ApplicationExecutionEnvironmentProjection[] = [];
  #observedSignature = "[]";
  #refreshing: Promise<readonly ApplicationExecutionEnvironmentProjection[]> | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(
    environments: readonly ApplicationExecutionEnvironment[] = [],
    discover?: (boundary: ProjectBoundary) => ProjectExecutionDiscovery,
    observer?: ApplicationExecutionObserver,
  ) {
    this.#discover = discover;
    this.#observer = observer;
    const selected = new Map<string, ApplicationExecutionEnvironment>();
    for (const environment of environments) {
      identity(environment.projection.id, "Execution Environment id");
      identity(environment.projection.kind, "Execution Environment kind");
      if (environment.projection.title.trim().length === 0) {
        throw new Error(`Execution Environment ${environment.projection.id} requires a title.`);
      }
      if (selected.has(environment.projection.id)) {
        throw new Error(`Execution Directory repeats Environment ${environment.projection.id}.`);
      }
      selected.set(environment.projection.id, environment);
    }
    this.#environments = selected;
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

  discoveryFor(boundary: ProjectBoundary): ProjectExecutionDiscovery | undefined {
    return this.#discover?.(boundary);
  }

  observe(): readonly ApplicationExecutionEnvironmentProjection[] {
    const merged = new Map<string, ApplicationExecutionEnvironmentProjection>();
    for (const { projection } of this.#environments.values()) {
      merged.set(projection.id, { ...structuredClone(projection), online: true });
    }
    for (const entry of this.#observed) {
      if (!merged.has(entry.id)) {
        merged.set(entry.id, structuredClone(entry));
      } else {
        const existing = merged.get(entry.id)!;
        merged.set(entry.id, {
          ...existing,
          ...(entry.online === undefined ? {} : { online: entry.online }),
          ...(entry.authStatus === undefined ? {} : { authStatus: entry.authStatus }),
        });
      }
    }
    return [...merged.values()];
  }

  notifyChanged(): void {
    if (this.#closePromise !== undefined) return;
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

  async refresh(signal?: AbortSignal): Promise<readonly ApplicationExecutionEnvironmentProjection[]> {
    if (this.#closePromise !== undefined || this.#observer === undefined) return this.observe();
    this.#observer.checkUpdates?.();
    const running = this.#refreshing ??= (async () => {
      const next = await this.#observer!.observe(signal).catch(() => [] as readonly ApplicationExecutionEnvironmentProjection[]);
      const signature = JSON.stringify(next);
      if (signature !== this.#observedSignature) {
        this.#observed = structuredClone(next);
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

  async doctor(environment: string, signal?: AbortSignal): Promise<readonly ApplicationExecutionFinding[]> {
    if (this.#closePromise !== undefined) throw new Error("Execution Directory is closed.");
    if (this.#observer?.doctor === undefined) {
      throw new Error(`Diagnostics for Execution Environment ${environment} are unavailable.`);
    }
    return await this.#observer.doctor(environment, signal);
  }

  environment(id: string): ApplicationExecutionEnvironment | undefined {
    return this.#environments.get(id);
  }

  activeInvocations(): readonly InvocationObservation[] {
    if (this.#closePromise !== undefined) return [];
    const active: InvocationObservation[] = [];
    for (const environment of this.#environments.values()) {
      if (environment.activeInvocations !== undefined) {
        active.push(...environment.activeInvocations());
      }
    }
    return active;
  }

  subscribeInvocations(listener: (observation: InvocationObservation) => void): () => void {
    if (this.#closePromise !== undefined) return () => {};
    const unsubscribes: (() => void)[] = [];
    for (const environment of this.#environments.values()) {
      if (environment.subscribeInvocations !== undefined) {
        unsubscribes.push(environment.subscribeInvocations(listener));
      }
    }
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }

  async cancelInvocation(address: InvocationAddress): Promise<void> {
    if (this.#closePromise !== undefined) return;
    const environment = this.#environments.get(address.environment);
    if (environment?.cancelInvocation === undefined) {
      throw new Error(`Execution Environment ${address.environment} cannot cancel Invocations on this host.`);
    }
    await environment.cancelInvocation(address);
  }

  setAccountConcurrency(limit: number): void {
    if (this.#closePromise !== undefined) return;
    for (const environment of this.#environments.values()) {
      environment.setAccountConcurrency?.(limit);
    }
  }

  async openProjectClients(boundary: ProjectBoundary): Promise<readonly ProjectExecutionClient[]> {
    if (this.#closePromise !== undefined) throw new Error("Execution Directory is closed.");
    const clients: ProjectExecutionClient[] = [];
    try {
      for (const [id, environment] of this.#environments) {
        const lease = await environment.openProjectClient(structuredClone(boundary));
        if (lease !== undefined) {
          if (lease.client.environment !== id) {
            await lease.close();
            throw new Error(`Execution client identity differs from its Environment ${id}.`);
          }
          clients.push({ environment: id, client: lease.client, close: () => lease.close() });
        }
      }
      return clients;
    } catch (error) {
      await Promise.allSettled(clients.reverse().map(async (client) => await client.close()));
      throw error;
    }
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#listeners.clear();
      const results = await Promise.allSettled([...this.#environments.values()].reverse()
        .map(async (environment) => await environment.close()));
      const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failure !== undefined) throw failure.reason;
    })();
    return this.#closePromise;
  }
}

export function openApplicationExecutionDirectory(
  environments: readonly ApplicationExecutionEnvironment[] = [],
  discover?: (boundary: ProjectBoundary) => ProjectExecutionDiscovery,
  observer?: ApplicationExecutionObserver,
): ApplicationExecutionDirectory {
  return new ApplicationExecutionDirectory(environments, discover, observer);
}
