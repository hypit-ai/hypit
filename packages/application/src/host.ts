import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type { ProjectHost } from "@hypit/project";
import {
  ApplicationExecutionDirectory,
  openApplicationExecutionDirectory,
} from "./execution.js";
import type {
  ApplicationEvent,
  ApplicationEventListener,
  ApplicationProductProvider,
  ApplicationProductSession,
  ApplicationProductSessionHandle,
  ApplicationProductSessionLease,
  ApplicationProjectId,
  ApplicationProjectLease,
  ApplicationProjectLeaseHandle,
  ApplicationProjectProvider,
  ApplicationProjection,
  ApplicationSettings,
  ApplicationStateStore,
  CreateApplicationProjectInput,
  IdentifiedApplicationProject,
  ListedApplicationProject,
  PersistedApplicationProject,
  RegisteredApplicationProject,
} from "./types.js";

type ProjectEntry = {
  readonly id: ApplicationProjectId;
  readonly key: string;
  readonly host: ProjectHost;
  readonly leases: Set<ApplicationProjectLeaseHandle>;
  readonly sessions: Set<ApplicationProductSessionHandle>;
};

type SessionEntry = {
  readonly handle: ApplicationProductSessionHandle;
  readonly project: ProjectEntry;
  readonly product: string;
  readonly session: ApplicationProductSession;
  readonly document?: string;
  readonly route?: string;
  readonly semanticKey?: string;
  readonly browser?: { connections: number; timer?: ReturnType<typeof setTimeout> };
  closing?: Promise<void>;
};

const browserReconnectMs = 60_000;

export const defaultApplicationPort = 41730;

export type OpenApplicationHostOptions = {
  readonly projects: ApplicationProjectProvider;
  readonly products?: readonly ApplicationProductProvider[];
  readonly execution?: ApplicationExecutionDirectory;
  readonly closeExecution?: boolean;
  readonly state?: ApplicationStateStore;
};

function productIdentity(value: string): void {
  if (!/^[a-z][a-z0-9.-]{0,191}$/u.test(value)) {
    throw new Error("Application Product identity must be a stable lowercase identity.");
  }
}

export function productRouteSegment(provider: Pick<ApplicationProductProvider, "product" | "routeSegment">): string {
  if (provider.routeSegment !== undefined && /^[a-z][a-z0-9-]{0,63}$/u.test(provider.routeSegment)) {
    return provider.routeSegment;
  }
  if (provider.product === "hypit.nle-studio") return "nle";
  if (provider.product === "hypit.canvas-studio") return "canvas";
  const tail = provider.product.split(".").at(-1) ?? provider.product;
  return tail.replace(/-studio$/u, "");
}

function launchParameters(provider: ApplicationProductProvider): void {
  const names = new Set<string>();
  for (const parameter of provider.launchParameters ?? []) {
    if (!/^[a-z][A-Za-z0-9]{0,63}$/u.test(parameter.name)) {
      throw new Error(`Application Product ${provider.product} has an invalid launch parameter name.`);
    }
    if (names.has(parameter.name)) {
      throw new Error(`Application Product ${provider.product} repeats launch parameter ${parameter.name}.`);
    }
    if (parameter.title.trim().length === 0) {
      throw new Error(`Application Product ${provider.product} launch parameter ${parameter.name} requires a title.`);
    }
    names.add(parameter.name);
  }
}

function slugifyId(name: string, root: string): string {
  const candidate = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  if (candidate.length > 0) return candidate;
  const folder = basename(root)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  return folder.length > 0 ? folder : "project";
}

function createMemoryStateStore(): ApplicationStateStore {
  let currentSettings: ApplicationSettings = {
    defaultProjectsDir: "",
    preferredPort: defaultApplicationPort,
  };
  const projects = new Map<string, PersistedApplicationProject>();
  const names = new Map<string, string>();
  const byRoot = new Map<string, string>();
  const listed = (entry: PersistedApplicationProject): ListedApplicationProject =>
    ({ ...entry, name: names.get(entry.id) ?? basename(entry.root), exists: true });

  function allocateId(name: string, root: string): string {
    const base = slugifyId(name, root);
    if (!projects.has(base)) return base;
    for (let index = 2; index < 10_000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!projects.has(candidate)) return candidate;
    }
    return `${base}-${randomUUID().slice(0, 8)}`;
  }

  return {
    settings: () => ({ ...currentSettings }),
    async updateSettings(patch) {
      currentSettings = { ...currentSettings, ...patch };
      return { ...currentSettings };
    },
    listProjects: () => [...projects.values()].map(listed),
    projectById: (id) => {
      const entry = projects.get(id);
      return entry === undefined ? undefined : listed(entry);
    },
    projectByRoot: (root) => {
      const id = byRoot.get(root);
      const entry = id === undefined ? undefined : projects.get(id);
      return entry === undefined ? undefined : listed(entry);
    },
    async upsertProject({ root, name, lastOpenedAt }) {
      const existingId = byRoot.get(root);
      const id = existingId ?? allocateId(name, root);
      const entry: PersistedApplicationProject = {
        id,
        root,
        pinned: existingId === undefined ? false : projects.get(existingId)!.pinned,
        ...(lastOpenedAt === undefined ? {} : { lastOpenedAt }),
      };
      projects.set(id, entry);
      names.set(id, name);
      byRoot.set(root, id);
      return listed(entry);
    },
    async updateProject(id, patch) {
      const existing = projects.get(id);
      if (existing === undefined) throw new Error(`Project ${id} is not registered.`);
      const updated: PersistedApplicationProject = {
        ...existing,
        ...(patch.pinned === undefined ? {} : { pinned: patch.pinned }),
        ...(patch.lastOpenedAt === undefined ? {} : { lastOpenedAt: patch.lastOpenedAt }),
      };
      projects.set(id, updated);
      return listed(updated);
    },
    async removeProject(id) {
      const existing = projects.get(id);
      if (existing === undefined) return;
      projects.delete(id);
      names.delete(id);
      byRoot.delete(existing.root);
    },
  };
}

function extractDocumentInput(input: unknown): string | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const doc = (input as { readonly document?: unknown }).document;
  return typeof doc === "string" && doc.trim().length > 0 ? doc.trim() : undefined;
}

export function semanticDocumentRoute(projectId: ApplicationProjectId, segment: string, document: string): string {
  const encodedPath = document.split("/").map((part) => encodeURIComponent(part)).join("/");
  return `/projects/${encodeURIComponent(projectId)}/${encodeURIComponent(segment)}/${encodedPath}/`;
}

export class ApplicationHost {
  readonly execution: ApplicationExecutionDirectory;
  readonly #closeExecution: boolean;
  readonly #projectProvider: ApplicationProjectProvider;
  readonly #state: ApplicationStateStore;
  readonly #products = new Map<string, ApplicationProductProvider>();
  readonly #productsBySegment = new Map<string, ApplicationProductProvider>();
  readonly #projects = new Map<string, ProjectEntry>();
  readonly #projectsById = new Map<ApplicationProjectId, ProjectEntry>();
  readonly #projectLeases = new Map<ApplicationProjectLeaseHandle, ProjectEntry>();
  readonly #openingProjects = new Map<string, Promise<ProjectEntry>>();
  readonly #closingProjects = new Map<string, Promise<void>>();
  readonly #sessions = new Map<ApplicationProductSessionHandle, SessionEntry>();
  readonly #semanticSessions = new Map<string, ApplicationProductSessionHandle>();
  readonly #attachingSessions = new Map<string, Promise<ApplicationProductSessionLease>>();
  readonly #closingSessions = new Map<ApplicationProductSessionHandle, Promise<void>>();
  readonly #listeners = new Set<ApplicationEventListener>();
  readonly #unsubscribeExecution: () => void;
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: OpenApplicationHostOptions) {
    this.#projectProvider = options.projects;
    this.#state = options.state ?? createMemoryStateStore();
    this.execution = options.execution ?? openApplicationExecutionDirectory();
    this.#closeExecution = options.execution === undefined || options.closeExecution === true;
    this.#unsubscribeExecution = this.execution.subscribe(() =>
      this.#emit({ kind: "execution.changed", invalidated: ["application"] }));
    for (const provider of options.products ?? []) {
      productIdentity(provider.product);
      if (this.#products.has(provider.product)) {
        throw new Error(`ApplicationHost repeats Product Provider ${provider.product}.`);
      }
      if (provider.title.trim().length === 0) {
        throw new Error(`Application Product Provider ${provider.product} requires a title.`);
      }
      launchParameters(provider);
      const segment = productRouteSegment(provider);
      if (this.#productsBySegment.has(segment)) {
        throw new Error(`ApplicationHost repeats Product route segment ${segment}.`);
      }
      this.#products.set(provider.product, provider);
      this.#productsBySegment.set(segment, provider);
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("ApplicationHost is closed.");
  }

  subscribe(listener: ApplicationEventListener): () => void {
    this.#assertOpen();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event: ApplicationEvent): void {
    for (const listener of this.#listeners) {
      try { listener(structuredClone(event)); } catch { /* Observers cannot veto a registry change. */ }
    }
  }

  settings(): ApplicationSettings {
    return this.#state.settings();
  }

  async updateSettings(patch: Partial<ApplicationSettings>): Promise<ApplicationSettings> {
    this.#assertOpen();
    const updated = await this.#state.updateSettings(patch);
    this.#emit({ kind: "settings.changed", invalidated: ["application"] });
    return updated;
  }

  productByRouteSegment(segment: string): ApplicationProductProvider | undefined {
    return this.#productsBySegment.get(segment);
  }

  resolveProjectRoot(id: ApplicationProjectId): string | undefined {
    return this.#state.projectById(id)?.root;
  }

  #toRegisteredSummary(entry: ListedApplicationProject): RegisteredApplicationProject {
    const live = this.#projectsById.get(entry.id) ?? this.#projects.get(entry.root);
    return {
      ...entry,
      name: live?.host.boundary.manifest.name ?? entry.name,
      open: live !== undefined,
      leases: live?.leases.size ?? 0,
      sessions: live === undefined ? [] : [...live.sessions],
    };
  }

  async refreshDiscoveredProjects(): Promise<void> {
    this.#assertOpen();
    const changed = await this.#state.refreshDiscoveredProjects?.();
    if (changed) this.#emit({ kind: "projects.changed", invalidated: ["application"] });
  }

  async registerProject(root: string): Promise<RegisteredApplicationProject> {
    this.#assertOpen();
    const identified = await this.#projectProvider.identify({ root });
    const record = await this.#state.upsertProject({
      root: identified.boundary.root,
      name: identified.boundary.manifest.name,
      lastOpenedAt: new Date().toISOString(),
    });
    this.#emit({ kind: "projects.changed", project: record.id, invalidated: ["application"] });
    return this.#toRegisteredSummary(record);
  }

  async createProject(input: CreateApplicationProjectInput): Promise<RegisteredApplicationProject> {
    this.#assertOpen();
    if (this.#projectProvider.createBlank === undefined) {
      throw new Error("Project creation is unavailable on this ApplicationHost.");
    }
    const name = input.name.trim();
    if (name.length === 0) throw new Error("Project name must be non-empty.");
    let targetRoot = input.root?.trim();
    if (!targetRoot) {
      const parent = input.parentDir?.trim() || this.#state.settings().defaultProjectsDir;
      if (!parent) throw new Error("Choose a destination directory for the new project.");
      const folder = slugifyId(name, name);
      targetRoot = join(parent, folder);
    }
    const identified = await this.#projectProvider.createBlank({ root: targetRoot, name });
    const record = await this.#state.upsertProject({
      root: identified.boundary.root,
      name: identified.boundary.manifest.name,
      lastOpenedAt: new Date().toISOString(),
    });
    this.#emit({ kind: "projects.changed", project: record.id, invalidated: ["application"] });
    return this.#toRegisteredSummary(record);
  }

  async initializeDirectory(root: string, name?: string): Promise<RegisteredApplicationProject> {
    this.#assertOpen();
    if (this.#projectProvider.initializeDirectory === undefined) {
      throw new Error("Directory initialization is unavailable on this ApplicationHost.");
    }
    const identified = await this.#projectProvider.initializeDirectory({
      root,
      ...(name === undefined ? {} : { name }),
    });
    const record = await this.#state.upsertProject({
      root: identified.boundary.root,
      name: identified.boundary.manifest.name,
      lastOpenedAt: new Date().toISOString(),
    });
    this.#emit({ kind: "projects.changed", project: record.id, invalidated: ["application"] });
    return this.#toRegisteredSummary(record);
  }

  async updateProjectMeta(
    id: ApplicationProjectId,
    patch: { readonly pinned?: boolean },
  ): Promise<RegisteredApplicationProject> {
    this.#assertOpen();
    const updated = await this.#state.updateProject(id, patch);
    this.#emit({ kind: "projects.changed", project: id, invalidated: ["application"] });
    return this.#toRegisteredSummary(updated);
  }

  async unregisterProject(id: ApplicationProjectId): Promise<void> {
    this.#assertOpen();
    if (this.#projectsById.has(id)) {
      throw new Error("Close active sessions for this project before removing it from the project list.");
    }
    await this.#state.removeProject(id);
    this.#emit({ kind: "projects.changed", project: id, invalidated: ["application"] });
  }

  async #openProject(identified: IdentifiedApplicationProject): Promise<ProjectEntry> {
    await this.#closingProjects.get(identified.key);
    this.#assertOpen();
    const found = this.#projects.get(identified.key);
    if (found !== undefined) {
      await this.#state.upsertProject({
        root: identified.boundary.root,
        name: identified.boundary.manifest.name,
        lastOpenedAt: new Date().toISOString(),
      }).catch(() => undefined);
      return found;
    }
    let opening = this.#openingProjects.get(identified.key);
    if (opening === undefined) {
      opening = (async () => {
        const persisted = await this.#state.upsertProject({
          root: identified.boundary.root,
          name: identified.boundary.manifest.name,
          lastOpenedAt: new Date().toISOString(),
        });
        const clients = await this.execution.openProjectClients(identified.boundary);
        let host: ProjectHost;
        try {
          host = await this.#projectProvider.open(identified.input, clients, this.execution.discoveryFor(identified.boundary));
        } catch (error) {
          await Promise.allSettled([...clients].reverse().map(async (client) => await client.close()));
          throw error;
        }
        if (host.boundary.root !== identified.boundary.root) {
          await host.close();
          throw new Error(`Project Provider opened ${host.boundary.root} for identity ${identified.boundary.root}.`);
        }
        if (this.#closed) {
          await host.close();
          throw new Error("ApplicationHost closed while opening a Project Boundary.");
        }
        const entry: ProjectEntry = {
          id: persisted.id,
          key: identified.key,
          host,
          leases: new Set(),
          sessions: new Set(),
        };
        this.#projects.set(identified.key, entry);
        this.#projectsById.set(entry.id, entry);
        return entry;
      })().finally(() => this.#openingProjects.delete(identified.key));
      this.#openingProjects.set(identified.key, opening);
    }
    return await opening;
  }

  #resolveOpenInput(input: unknown): unknown {
    if (input !== null && typeof input === "object" && !Array.isArray(input) && "id" in input) {
      const id = (input as { readonly id?: unknown }).id;
      if (typeof id !== "string" || id.trim().length === 0) {
        throw new Error("Application Project id must be a non-empty string.");
      }
      const root = this.#state.projectById(id)?.root;
      if (root === undefined) throw new Error(`Project ${id} is not registered.`);
      return { root };
    }
    return input;
  }

  async openProject(input: unknown): Promise<ApplicationProjectLease> {
    this.#assertOpen();
    const resolvedInput = this.#resolveOpenInput(input);
    const identified = await this.#projectProvider.identify(resolvedInput);
    if (identified.key.trim().length === 0) throw new Error("Application Project identity is empty.");
    const entry = await this.#openProject(identified);
    return this.#leaseProject(entry);
  }

  retainProject(handle: ApplicationProjectLeaseHandle): ApplicationProjectLease {
    this.#assertOpen();
    const entry = this.#projectLeases.get(handle);
    if (entry === undefined) throw new Error(`Application Project lease ${handle} is not open.`);
    return this.#leaseProject(entry);
  }

  #leaseProject(entry: ProjectEntry): ApplicationProjectLease {
    const handle = `project-lease_${randomUUID()}`;
    entry.leases.add(handle);
    this.#projectLeases.set(handle, entry);
    this.#emit({ kind: "project.lease-opened", project: entry.id, lease: handle, invalidated: ["application"] });
    let released = false;
    return {
      handle,
      project: entry.id,
      host: entry.host,
      close: async () => {
        if (released) return;
        released = true;
        await this.closeProject(handle);
      },
    };
  }

  async closeProject(handle: ApplicationProjectLeaseHandle): Promise<void> {
    const entry = this.#projectLeases.get(handle);
    if (entry === undefined) return;
    this.#projectLeases.delete(handle);
    entry.leases.delete(handle);
    const closing = this.#closeUnusedProject(entry);
    this.#emit({ kind: "project.lease-closed", project: entry.id, lease: handle, invalidated: ["application"] });
    await closing;
  }

  async #closeUnusedProject(entry: ProjectEntry): Promise<void> {
    if (entry.leases.size > 0 || entry.sessions.size > 0 || !this.#projects.has(entry.key)) return;
    this.#projects.delete(entry.key);
    this.#projectsById.delete(entry.id);
    const closing = entry.host.close().finally(() => {
      if (this.#closingProjects.get(entry.key) === closing) this.#closingProjects.delete(entry.key);
    });
    this.#closingProjects.set(entry.key, closing);
    await closing;
  }

  project(handle: ApplicationProjectLeaseHandle): ProjectHost {
    const project = this.#projectLeases.get(handle);
    if (project === undefined) throw new Error(`Application Project lease ${handle} is not open.`);
    return project.host;
  }

  async launchProduct<Session extends ApplicationProductSession = ApplicationProductSession>(input: {
    readonly project: ApplicationProjectLeaseHandle;
    readonly product: string;
    readonly input: unknown;
    readonly browser?: boolean;
  }): Promise<ApplicationProductSessionLease<Session>> {
    this.#assertOpen();
    const project = this.#projectLeases.get(input.project);
    if (project === undefined) throw new Error(`Application Project lease ${input.project} is not open.`);
    const provider = this.#products.get(input.product);
    if (provider === undefined) throw new Error(`Application Product Provider ${input.product} is not registered.`);
    const session = await provider.open(project.host, input.input);
    if (session === null || typeof session !== "object" || typeof session.close !== "function") {
      throw new Error(`Application Product Provider ${input.product} returned an invalid session.`);
    }
    if (this.#closed) {
      await session.close();
      throw new Error("ApplicationHost closed while opening a Product Session.");
    }
    if (!this.#projectsById.has(project.id)) {
      await session.close();
      throw new Error("Application Project closed while opening a Product Session.");
    }
    const handle = `session_${randomUUID()}`;
    const document = extractDocumentInput(input.input);
    const segment = productRouteSegment(provider);
    const route = document === undefined ? undefined : semanticDocumentRoute(project.id, segment, document);
    const semanticKey = input.browser && document !== undefined ? `${project.id}\u0000${input.product}\u0000${document}` : undefined;
    const entry: SessionEntry = {
      handle,
      project,
      product: input.product,
      session,
      ...(document === undefined ? {} : { document }),
      ...(route === undefined ? {} : { route }),
      ...(semanticKey === undefined ? {} : { semanticKey }),
      ...(input.browser ? { browser: { connections: 0 } } : {}),
    };
    this.#sessions.set(handle, entry);
    project.sessions.add(handle);
    if (semanticKey !== undefined && !this.#semanticSessions.has(semanticKey)) {
      this.#semanticSessions.set(semanticKey, handle);
    }
    this.#scheduleBrowserRelease(entry);
    this.#emit({ kind: "product.opened", project: project.id, session: handle, invalidated: ["application"] });
    let released = false;
    return {
      handle,
      project: project.id,
      product: input.product,
      session: session as Session,
      ...(document === undefined ? {} : { document }),
      ...(route === undefined ? {} : { route }),
      close: async () => {
        if (released) return;
        released = true;
        await this.closeProduct(handle);
      },
    };
  }

  /**
   * Find the live browser Product Session behind a semantic document route without opening anything.
   * Capability routes use this: their address authorizes reading one session's bytes, never launching one.
   */
  semanticProductSession(input: {
    readonly projectId: ApplicationProjectId;
    readonly product: string;
    readonly document: string;
  }): ApplicationProductSessionLease | undefined {
    this.#assertOpen();
    const handle = this.#semanticSessions.get(`${input.projectId}\u0000${input.product}\u0000${input.document}`);
    return handle !== undefined && this.#sessions.has(handle) ? this.session(handle) : undefined;
  }

  /**
   * Resolve a stable semantic document route to a live browser Product Session,
   * reusing an existing browser session for the same (project, product, document)
   * or opening the project and launching a new session on demand.
   */
  async attachSemanticProductSession(input: {
    readonly projectId: ApplicationProjectId;
    readonly product: string;
    readonly document: string;
  }): Promise<ApplicationProductSessionLease> {
    this.#assertOpen();
    const key = `${input.projectId}\u0000${input.product}\u0000${input.document}`;
    const existingHandle = this.#semanticSessions.get(key);
    if (existingHandle !== undefined && this.#sessions.has(existingHandle)) {
      return this.session(existingHandle);
    }
    let attaching = this.#attachingSessions.get(key);
    if (attaching === undefined) {
      attaching = (async () => {
        const lease = await this.openProject({ id: input.projectId });
        try {
          return await this.launchProduct({
            project: lease.handle,
            product: input.product,
            input: { document: input.document },
            browser: true,
          });
        } finally {
          await lease.close().catch(() => undefined);
        }
      })().finally(() => this.#attachingSessions.delete(key));
      this.#attachingSessions.set(key, attaching);
    }
    return await attaching;
  }

  #scheduleBrowserRelease(entry: SessionEntry): void {
    const browser = entry.browser;
    if (browser === undefined || browser.connections !== 0 || browser.timer !== undefined || !this.#sessions.has(entry.handle)) return;
    browser.timer = setTimeout(() => {
      delete browser.timer;
      if (entry.session.retainWhenDisconnected?.()) this.#scheduleBrowserRelease(entry);
      else void this.closeProduct(entry.handle).catch(() => undefined);
    }, browserReconnectMs).unref();
  }

  /** Keep browser sessions available while a transport connection or request is open. */
  connectProduct(handle: ApplicationProductSessionHandle): () => void {
    const entry = this.#sessions.get(handle);
    if (entry === undefined) throw new Error(`Application Product Session ${handle} is not open.`);
    const browser = entry.browser;
    if (browser === undefined) return () => {};
    browser.connections += 1;
    if (browser.timer !== undefined) clearTimeout(browser.timer);
    delete browser.timer;
    let connected = true;
    return () => {
      if (!connected) return;
      connected = false;
      browser.connections -= 1;
      this.#scheduleBrowserRelease(entry);
    };
  }

  session<Session extends ApplicationProductSession = ApplicationProductSession>(
    handle: ApplicationProductSessionHandle,
  ): ApplicationProductSessionLease<Session> {
    const entry = this.#sessions.get(handle);
    if (entry === undefined) throw new Error(`Application Product Session ${handle} is not open.`);
    return {
      handle,
      project: entry.project.id,
      product: entry.product,
      session: entry.session as Session,
      ...(entry.document === undefined ? {} : { document: entry.document }),
      ...(entry.route === undefined ? {} : { route: entry.route }),
      close: async () => await this.closeProduct(handle),
    };
  }

  closeProduct(handle: ApplicationProductSessionHandle): Promise<void> {
    const entry = this.#sessions.get(handle);
    if (entry === undefined) return this.#closingSessions.get(handle) ?? Promise.resolve();
    entry.closing ??= (async () => {
      if (entry.browser?.timer !== undefined) clearTimeout(entry.browser.timer);
      this.#sessions.delete(handle);
      entry.project.sessions.delete(handle);
      if (entry.semanticKey !== undefined && this.#semanticSessions.get(entry.semanticKey) === handle) {
        this.#semanticSessions.delete(entry.semanticKey);
      }
      const event = {
        kind: "product.closed", project: entry.project.id, session: handle, invalidated: ["application"],
      } as const;
      try {
        await entry.session.close();
      } finally {
        const closing = this.#closeUnusedProject(entry.project);
        this.#emit(event);
        await closing;
      }
    })().finally(() => this.#closingSessions.delete(handle));
    this.#closingSessions.set(handle, entry.closing);
    return entry.closing;
  }

  closeProductFromCaller(handle: ApplicationProductSessionHandle): Promise<void> {
    const entry = this.#sessions.get(handle);
    if (entry?.browser && entry.session.retainWhenDisconnected?.()) {
      throw new Error("Resolve any unsaved changes and let delivery finish or cancel it before closing this Session.");
    }
    return this.closeProduct(handle);
  }

  observe(): ApplicationProjection {
    const persisted = this.#state.listProjects();
    const seen = new Set<string>();
    const projects: RegisteredApplicationProject[] = [];
    for (const item of persisted) {
      seen.add(item.id);
      projects.push(this.#toRegisteredSummary(item));
    }
    for (const live of this.#projects.values()) {
      if (seen.has(live.id)) continue;
      projects.push({
        id: live.id,
        root: live.host.boundary.root,
        name: live.host.boundary.manifest.name,
        pinned: false,
        exists: true,
        open: true,
        leases: live.leases.size,
        sessions: [...live.sessions],
      });
    }
    projects.sort((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      if (left.open !== right.open) return left.open ? -1 : 1;
      const time = (right.lastOpenedAt ?? "").localeCompare(left.lastOpenedAt ?? "");
      return time !== 0 ? time : left.name.localeCompare(right.name);
    });
    return {
      settings: this.#state.settings(),
      products: [...this.#products.values()].map((provider) => ({
        product: provider.product,
        routeSegment: productRouteSegment(provider),
        title: provider.title,
        launchParameters: structuredClone(provider.launchParameters ?? []),
      })),
      projects,
      sessions: [...this.#sessions.values()].map((entry) => ({
        handle: entry.handle,
        project: entry.project.id,
        product: entry.product,
        ...(entry.document === undefined ? {} : { document: entry.document }),
        ...(entry.route === undefined ? {} : { route: entry.route }),
      })),
      execution: this.execution.observe(),
    };
  }

  async refreshExecution(signal?: AbortSignal) {
    this.#assertOpen();
    return await this.execution.refresh(signal);
  }

  async doctorExecution(environment: string, signal?: AbortSignal) {
    this.#assertOpen();
    return await this.execution.doctor(environment, signal);
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      if (this.#closed) return;
      this.#closed = true;
      this.#unsubscribeExecution();
      this.#listeners.clear();
      await Promise.allSettled(this.#openingProjects.values());
      const failures: unknown[] = [];
      const sessionResults = await Promise.allSettled([...this.#sessions.keys()].reverse()
        .map(async (handle) => await this.closeProduct(handle)));
      for (const result of sessionResults) if (result.status === "rejected") failures.push(result.reason);
      await Promise.allSettled(this.#closingSessions.values());
      this.#projectLeases.clear();
      for (const entry of this.#projects.values()) entry.leases.clear();
      const projectResults = await Promise.allSettled([...this.#projects.values()].reverse()
        .map(async (entry) => await this.#closeUnusedProject(entry)));
      for (const result of projectResults) if (result.status === "rejected") failures.push(result.reason);
      await Promise.allSettled(this.#closingProjects.values());
      if (this.#closeExecution) await this.execution.close().catch((error) => failures.push(error));
      if (failures.length > 0) throw failures[0];
    })();
    return this.#closePromise;
  }
}

export function openApplicationHost(options: OpenApplicationHostOptions): ApplicationHost {
  return new ApplicationHost(options);
}
