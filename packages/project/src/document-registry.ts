import { HypitError } from "./errors.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new HypitError("invalid-request", "invalid-project-path", message);
}

function ownerKind(value: string): void {
  assert(/^[a-z][a-z0-9.-]{0,191}$/u.test(value), "Project owner kind is invalid.");
}

export function assertProjectRelativePath(value: string, label = "Project document path"): void {
  assert(value.length > 0 && !value.includes("\\") && !value.startsWith("/") && !/^[A-Za-z]:/u.test(value),
    `${label} must be a portable project-relative path.`);
  assert(value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."),
    `${label} contains an invalid path segment.`);
}

/** An asset file as every document and component names it: relative to the project, inside `assets/`. */
export function assertProjectAssetPath(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && value === value.trim(), `${label} must be a project-relative path (got ${JSON.stringify(value)}).`);
  assertProjectRelativePath(value, label);
  assert(value.startsWith("assets/"), `${label} must name a file in the project's assets/ directory, such as assets/fonts/title.ttf (got ${JSON.stringify(value)}).`);
}

export type ProjectDocumentStateObservation = {
  readonly exists: boolean;
  readonly revision?: string;
  readonly savedAt?: string;
};

export type ProjectDocumentProbe<Context> = {
  readonly owner: string;
  readonly path: string;
  observeState(context: Context, path: string): ProjectDocumentStateObservation | Promise<ProjectDocumentStateObservation>;
};

export type ProjectOwnerProvider<Service, Context> = {
  readonly owner: string;
  /** The owner keeps nothing unsaved in an open Service, so the Service closes a while after its last lease ends. */
  readonly closeWhenUnused?: boolean;
  open(context: Context, path: string): Service | Promise<Service>;
  /** Optional read-only state probe reporting file presence, revision, and last save timestamp. */
  observeState?(service: Service, context: Context, path: string): ProjectDocumentStateObservation | Promise<ProjectDocumentStateObservation>;
  close(service: Service): void | Promise<void>;
};

export type ProjectDocumentLease<Service> = {
  readonly owner: string;
  readonly path: string;
  readonly service: Service;
  close(): void;
};

export type OpenProjectDocumentObservation = {
  readonly owner: string;
  readonly path: string;
  readonly leases: number;
  readonly state?: ProjectDocumentStateObservation;
};

type Entry<Context> = {
  readonly provider: ProjectOwnerProvider<unknown, Context>;
  readonly service: unknown;
  leases: number;
  idle?: ReturnType<typeof setTimeout>;
};

/** How long an unused Service stays open, so a sequence of short calls shares its open-session state. */
const unusedGrace = 60_000;

export class ProjectDocumentRegistry<Context> {
  readonly #context: Context;
  readonly #probes = new Map<string, ProjectDocumentProbe<Context>>();
  readonly #entries = new Map<string, Entry<Context>>();
  readonly #opening = new Map<string, Promise<Entry<Context>>>();
  readonly #listeners = new Set<() => void>();
  #closed = false;

  constructor(context: Context, probes: readonly ProjectDocumentProbe<Context>[] = []) {
    this.#context = context;
    for (const probe of probes) {
      ownerKind(probe.owner);
      assertProjectRelativePath(probe.path);
      this.#probes.set(`${probe.owner}\u0000${probe.path}`, probe);
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new HypitError("unavailable", "project-closed", "Project document registry is closed.");
  }

  async open<Service>(
    provider: ProjectOwnerProvider<Service, Context>,
    path: string,
  ): Promise<ProjectDocumentLease<Service>> {
    this.#assertOpen();
    ownerKind(provider.owner);
    assertProjectRelativePath(path);
    const key = `${provider.owner}\u0000${path}`;
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      let opening = this.#opening.get(key);
      if (opening === undefined) {
        const providerForEntry = provider as ProjectOwnerProvider<unknown, Context>;
        opening = Promise.resolve(provider.open(this.#context, path)).then(async (service) => {
          if (this.#closed) {
            await provider.close(service);
            throw new HypitError("unavailable", "project-closed", "Project document registry closed while opening a document.");
          }
          const created: Entry<Context> = { provider: providerForEntry, service, leases: 0 };
          this.#entries.set(key, created);
          return created;
        }).finally(() => this.#opening.delete(key));
        this.#opening.set(key, opening);
      }
      entry = await opening;
    }
    assert(entry.provider === provider,
      `Project document ${provider.owner}:${path} is already open with another provider instance.`);
    entry.leases += 1;
    clearTimeout(entry.idle);
    this.#emit();
    let released = false;
    return {
      owner: provider.owner,
      path,
      service: entry.service as Service,
      close: () => {
        if (released) return;
        released = true;
        entry!.leases -= 1;
        if (entry!.leases === 0 && entry!.provider.closeWhenUnused) {
          const unused = entry!;
          const idle = setTimeout(() => {
            if (unused.leases > 0 || this.#entries.get(key) !== unused) return;
            this.#entries.delete(key);
            this.#emit();
            void Promise.resolve(unused.provider.close(unused.service)).catch(() => undefined);
          }, unusedGrace);
          // A pending close never keeps an idle process alive.
          (idle as unknown as { unref?: () => void }).unref?.();
          unused.idle = idle;
        }
        this.#emit();
      },
    };
  }

  observe(): readonly OpenProjectDocumentObservation[] {
    return [...this.#entries.entries()].map(([key, entry]) => {
      const separator = key.indexOf("\u0000");
      return { owner: key.slice(0, separator), path: key.slice(separator + 1), leases: entry.leases };
    });
  }

  async observeStates(): Promise<readonly OpenProjectDocumentObservation[]> {
    const entries = [...this.#entries.entries()];
    const openKeys = new Set(entries.map(([key]) => key));
    const openObservations = await Promise.all(entries.map(async ([key, entry]): Promise<OpenProjectDocumentObservation> => {
      const separator = key.indexOf("\u0000");
      const owner = key.slice(0, separator);
      const path = key.slice(separator + 1);
      let state: ProjectDocumentStateObservation | undefined;
      const fallbackProbe = this.#probes.get(key);
      if (entry.provider.observeState !== undefined) {
        try {
          state = await entry.provider.observeState(entry.service, this.#context, path);
        } catch {
          // A failing read-only state hook must not prevent observing other documents.
        }
      } else if (fallbackProbe !== undefined) {
        try {
          state = await fallbackProbe.observeState(this.#context, path);
        } catch {
          // Ignore probe errors for individual documents.
        }
      }
      return {
        owner,
        path,
        leases: entry.leases,
        ...(state === undefined ? {} : { state }),
      };
    }));
    const unopenedProbes = [...this.#probes.entries()].filter(([key]) => !openKeys.has(key));
    const probeObservations = await Promise.all(unopenedProbes.map(async ([, probe]): Promise<OpenProjectDocumentObservation> => {
      let state: ProjectDocumentStateObservation | undefined;
      try {
        state = await probe.observeState(this.#context, probe.path);
      } catch {
        // Ignore probe errors for individual documents.
      }
      return {
        owner: probe.owner,
        path: probe.path,
        leases: 0,
        ...(state === undefined ? {} : { state }),
      };
    }));
    return [...openObservations, ...probeObservations];
  }

  current<Service>(provider: ProjectOwnerProvider<Service, Context>, path: string): Service | undefined {
    this.#assertOpen();
    const entry = this.#entries.get(`${provider.owner}\u0000${path}`);
    return entry?.provider === provider ? entry.service as Service : undefined;
  }

  subscribe(listener: () => void): () => void {
    this.#assertOpen();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* Observers cannot veto a lease change. */ }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    await Promise.allSettled(this.#opening.values());
    const entries = [...this.#entries.values()].reverse();
    for (const entry of entries) clearTimeout(entry.idle);
    this.#entries.clear();
    const results = await Promise.allSettled(entries.map(async (entry) => await entry.provider.close(entry.service)));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure !== undefined) throw failure.reason;
  }
}
