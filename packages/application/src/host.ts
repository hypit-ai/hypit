import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { isCapabilityProtocolId, type CapabilityProtocolId } from "@hypit/execution/model";
import { applySettingsPatch, DEFAULT_EXECUTION_CONCURRENCY, InvalidDefaultModel } from "./settings.js";
import {
  createProjectManifest,
  HypitError,
  parseLocalePreference,
  type ProjectHost,
  type ProjectManifest,
} from "@hypit/project";
import {
  ApplicationExecutionService,
  openApplicationExecutionService,
} from "./execution.js";
import type { InvocationObservation } from "@hypit/execution";
import { ApplicationJobTracker, createApplicationJobTracker, type ApplicationJobHandle, type BeginApplicationJobInput } from "./jobs.js";
import type { ApplicationCommunityService } from "./community.js";
import type { ApplicationPackAuthoringService } from "./pack-authoring.js";
import type { ApplicationPacksService } from "./packs.js";
import type { ApplicationHardwareProfile, ApplicationMediaRuntime } from "./runtime.js";
import {
  defaultWorkspaceMode,
  isSemanticRoute,
  parseSurfaceFocusTarget,
  type AgentModelCatalog,
  type AgentModelOption,
  type AgentModelPreferences,
  type ApplicationAccountAvatar,
  type ApplicationAccountController,
  type ApplicationAccountPendingLogin,
  type ApplicationAccountProjection,
  type ApplicationCapabilities,
  type ApplicationCapabilitiesInput,
  type ApplicationEvent,
  type ApplicationEventListener,
  type ApplicationExecutionDefaults,
  type ApplicationProductProvider,
  type ApplicationProductSession,
  type ApplicationProductSessionHandle,
  type ApplicationProductSessionLease,
  type ApplicationProjectId,
  type ApplicationProjectLease,
  type ApplicationProjectLeaseHandle,
  type ApplicationProjectProvider,
  type ApplicationProjection,
  type ApplicationSettings,
  type ApplicationSettingsPatch,
  type ApplicationStateStore,
  type ApplicationWorkspaceMode,
  type CreateApplicationProjectInput,
  type EffectiveDefaultModel,
  type IdentifiedApplicationProject,
  type ListedApplicationProject,
  type OpenNavigationInput,
  type OpenNavigationResult,
  type PersistedApplicationProject,
  type RegisteredApplicationProject,
  type SurfaceContextObservation,
  type SurfaceDescriptor,
  type SurfaceFocusTarget,
  type SurfaceStateReport,
} from "./types.js";

type ProjectEntry = {
  readonly id: ApplicationProjectId;
  readonly key: string;
  readonly host: ProjectHost;
  readonly unsubscribe: () => void;
  readonly disposeCovers?: () => void;
  readonly leases: Set<ApplicationProjectLeaseHandle>;
  readonly sessions: Set<ApplicationProductSessionHandle>;
};

type SessionEntry = {
  readonly handle: ApplicationProductSessionHandle;
  readonly surfaceId: string;
  readonly project: ProjectEntry;
  readonly product: string;
  readonly session: ApplicationProductSession;
  readonly document?: string;
  readonly route?: string;
  readonly surface?: SurfaceDescriptor;
  readonly semanticKey?: string;
  readonly browser?: { connections: number; timer?: ReturnType<typeof setTimeout> };
  updatedAt: string;
  closing?: Promise<void>;
};

type SurfaceEntry = {
  readonly surfaceId: string;
  connectionId: string;
  route: string;
  projectId?: ApplicationProjectId;
  mode?: ApplicationWorkspaceMode;
  focused: boolean;
  focus?: SurfaceFocusTarget;
  updatedAt: string;
};

const browserReconnectMs = 60_000;

export const defaultApplicationPort = 41730;

export type ApplicationProjectCoverHooks = {
  /** Attach an internal cover producer to a newly opened ProjectHost; optional cleanup runs when ProjectHost closes. */
  readonly onProjectOpened?: (projectId: ApplicationProjectId, host: ProjectHost) => void | (() => void);
  /** Immediately cancel and drain pending/in-flight cover generation before unregistering or trashing a project. */
  readonly cancelProject?: (projectId: ApplicationProjectId, root: string) => Promise<void> | void;
  /** Number of currently in-flight cover renders (reported in Host health activeWork). */
  readonly activeCount?: () => number;
  /** Abort and drain all cover generation work when ApplicationHost closes. */
  readonly close?: () => Promise<void> | void;
};

export type OpenApplicationHostOptions = {
  readonly projects: ApplicationProjectProvider;
  readonly products?: readonly ApplicationProductProvider[];
  readonly execution?: ApplicationExecutionService;
  readonly closeExecution?: boolean;
  readonly packs?: ApplicationPacksService;
  readonly closePacks?: boolean;
  readonly packAuthoring?: ApplicationPackAuthoringService;
  readonly community?: ApplicationCommunityService;
  readonly runtime?: ApplicationMediaRuntime;
  readonly closeRuntime?: boolean;
  readonly jobs?: ApplicationJobTracker;
  readonly state?: ApplicationStateStore;
  readonly account?: ApplicationAccountController;
  readonly capabilities?: ApplicationCapabilitiesInput;
  /** Optional lazy initializer invoked before launching a Product Session over a canonical document. */
  readonly ensureDocument?: (project: ProjectHost, product: string, document: string) => Promise<void>;
  /** Optional internal project cover producer hooks wired by the host composition root. */
  readonly covers?: ApplicationProjectCoverHooks;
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
  const clean = (value: string) => value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  const candidate = clean(name);
  if (/^[a-z]/u.test(candidate)) return candidate;
  const folder = clean(basename(root));
  if (/^[a-z]/u.test(folder)) return folder;
  if (candidate.length > 0) return `project-${candidate}`.slice(0, 40);
  if (folder.length > 0) return `project-${folder}`.slice(0, 40);
  return "project";
}

function createMemoryStateStore(): ApplicationStateStore {
  let currentSettings: ApplicationSettings = {
    defaultProjectsDir: "",
    preferredPort: defaultApplicationPort,
    theme: "system",
    locale: "system",
    prerender: true,
    previewQuality: "auto",
    previewTransport: "realtime",
    executionConcurrency: DEFAULT_EXECUTION_CONCURRENCY,
  };
  const projects = new Map<string, PersistedApplicationProject>();
  const names = new Map<string, string>();
  const byRoot = new Map<string, string>();
  const listed = (entry: PersistedApplicationProject): ListedApplicationProject => ({
    ...entry,
    name: names.get(entry.id) ?? basename(entry.root),
    exists: true,
  });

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
    settings: () => structuredClone(currentSettings),
    async updateSettings(patch) {
      const nextLocale = patch.locale === undefined ? currentSettings.locale : (parseLocalePreference(patch.locale) ?? currentSettings.locale);
      currentSettings = applySettingsPatch(currentSettings, { ...patch, locale: nextLocale });
      return structuredClone(currentSettings);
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
      if (existing === undefined) throw new HypitError("not-found", "project-not-found", `Project ${id} is not registered.`);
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

export function workspaceRoute(projectId: ApplicationProjectId, mode?: ApplicationWorkspaceMode): string {
  const base = `/projects/${encodeURIComponent(projectId)}`;
  return mode === undefined ? base : `${base}/${encodeURIComponent(mode)}`;
}

export function workspaceSurfaceDescriptor(
  projectId: ApplicationProjectId,
  mode: ApplicationWorkspaceMode = defaultWorkspaceMode,
  product?: string,
  document?: string,
): SurfaceDescriptor {
  return {
    kind: "workspace",
    route: workspaceRoute(projectId, mode),
    parent: "/new-tab",
    projectId,
    mode,
    ...(product === undefined ? {} : { product }),
    ...(document === undefined ? {} : { document }),
    presentation: "new-surface",
  };
}

function normalizeSurfaceId(surfaceId?: string): string | undefined {
  if (surfaceId === undefined) return undefined;
  const trimmed = surfaceId.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || !/^[A-Za-z0-9._-]+$/u.test(trimmed)) {
    throw new HypitError("invalid-request", "invalid-surface-id", "Surface id must be 1–128 URL-safe characters.");
  }
  return trimmed;
}

function semanticSessionKey(
  projectId: ApplicationProjectId,
  product: string,
  document: string,
  surfaceId?: string,
): string {
  return surfaceId === undefined
    ? `${projectId}\u0000${product}\u0000${document}`
    : `surface:${surfaceId}\u0000${projectId}\u0000${product}\u0000${document}`;
}

function createSignedOutAccountController(): ApplicationAccountController {
  const projection: ApplicationAccountProjection = {
    status: "signed-out",
    origin: "https://hypit.ai",
  };
  return {
    observe: () => projection,
    subscribe: () => () => {},
    refresh: async () => projection,
    beginLogin: async () => {
      throw new Error("Hypit account sign-in is unavailable on this ApplicationHost.");
    },
    completeLogin: async () => {
      throw new Error("Hypit account sign-in is unavailable on this ApplicationHost.");
    },
    cancelLogin: () => {},
    logout: async () => projection,
  };
}

export class ApplicationHost {
  readonly execution: ApplicationExecutionService;
  readonly #closeExecution: boolean;
  readonly packs: ApplicationPacksService | undefined;
  readonly #closePacks: boolean;
  readonly packAuthoring: ApplicationPackAuthoringService | undefined;
  readonly community: ApplicationCommunityService | undefined;
  readonly runtime: ApplicationMediaRuntime | undefined;
  readonly #closeRuntime: boolean;
  readonly jobs: ApplicationJobTracker;
  readonly #projectProvider: ApplicationProjectProvider;
  readonly #state: ApplicationStateStore;
  readonly #account: ApplicationAccountController;
  readonly #capabilities: ApplicationCapabilities;
  readonly #ensureDocument: ((project: ProjectHost, product: string, document: string) => Promise<void>) | undefined;
  readonly #covers: ApplicationProjectCoverHooks | undefined;
  readonly #products = new Map<string, ApplicationProductProvider>();
  readonly #productsBySegment = new Map<string, ApplicationProductProvider>();
  readonly #projects = new Map<string, ProjectEntry>();
  readonly #projectsById = new Map<ApplicationProjectId, ProjectEntry>();
  readonly #ephemeralProjects = new Map<ApplicationProjectId, string>();
  readonly #ephemeralByRoot = new Map<string, ApplicationProjectId>();
  readonly #projectLeases = new Map<ApplicationProjectLeaseHandle, ProjectEntry>();
  readonly #openingProjects = new Map<string, Promise<ProjectEntry>>();
  readonly #closingProjects = new Map<string, Promise<void>>();
  readonly #sessions = new Map<ApplicationProductSessionHandle, SessionEntry>();
  readonly #surfaces = new Map<string, SurfaceEntry>();
  readonly #semanticSessions = new Map<string, ApplicationProductSessionHandle>();
  readonly #attachingSessions = new Map<string, Promise<ApplicationProductSessionLease>>();
  readonly #closingSessions = new Map<ApplicationProductSessionHandle, Promise<void>>();
  readonly #backgroundTaskIds = new Set<string>();
  readonly #backgroundTasks = new Set<Promise<void>>();
  readonly #backgroundAbort = new AbortController();
  readonly #invocationJobs = new Map<string, ApplicationJobHandle>();
  readonly #listeners = new Set<ApplicationEventListener>();
  readonly #unsubscribeExecution: () => void;
  readonly #unsubscribeInvocations: () => void;
  readonly #unsubscribeAccount: () => void;
  readonly #unsubscribePacks: () => void;
  readonly #unsubscribeJobs: () => void;
  #generation = 0;
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: OpenApplicationHostOptions) {
    this.#projectProvider = options.projects;
    this.#state = options.state ?? createMemoryStateStore();
    this.#account = options.account ?? createSignedOutAccountController();
    const rawCapabilities = options.capabilities ?? { deployment: "local", localFilesystem: true };
    this.#capabilities = {
      deployment: rawCapabilities.deployment,
      localFilesystem: rawCapabilities.localFilesystem,
      managedHost: rawCapabilities.managedHost ?? rawCapabilities.deployment === "remote",
    };
    this.#ensureDocument = options.ensureDocument;
    this.#covers = options.covers;
    this.execution = options.execution ?? openApplicationExecutionService();
    this.#closeExecution = options.execution === undefined || options.closeExecution === true;
    this.packs = options.packs;
    this.#closePacks = options.closePacks === true;
    this.packAuthoring = options.packAuthoring;
    this.community = options.community;
    this.runtime = options.runtime;
    this.#closeRuntime = options.closeRuntime === true;
    this.jobs = options.jobs ?? createApplicationJobTracker();
    this.#unsubscribeExecution = this.execution.subscribe(() =>
      this.#emit({ kind: "execution.changed", invalidated: ["application"] }));
    this.#unsubscribeAccount = this.#account.subscribe(() => {
      this.#emit({ kind: "account.changed", invalidated: ["application"] });
      if (!this.#closed) {
        void this.execution.refresh().catch(() => undefined);
      }
    });
    this.#unsubscribePacks = this.packs?.subscribe(event =>
      this.#emit({
        kind: "packs.changed",
        ...(event.packId === undefined ? {} : { packId: event.packId }),
        invalidated: ["application"],
      })) ?? (() => {});
    this.#unsubscribeJobs = this.jobs.subscribe(() =>
      this.#emit({ kind: "jobs.changed", invalidated: ["application"] }));
    const syncInvocationJob = (observation: InvocationObservation): void => {
      if (this.#closed) return;
      const key = observation.invocation;
      const isTerminal = observation.phase === "complete" || observation.phase === "failed" || observation.phase === "cancelled";
      if (isTerminal) {
        const handle = this.#invocationJobs.get(key);
        if (handle !== undefined) {
          this.#invocationJobs.delete(key);
          handle.finish();
        }
        return;
      }
      const detail = observation.progress ? `${observation.phase}: ${observation.progress}` : observation.phase;
      const title = `${observation.capability} (${detail})`;
      const existing = this.#invocationJobs.get(key);
      if (existing !== undefined) {
        existing.update({ title });
        return;
      }
      const handle = this.jobs.begin({
        id: `invocation:${observation.invocation}`,
        kind: "invocation",
        title,
        cancel: async () => {
          await this.execution.cancelInvocation(observation.invocation);
        },
      });
      this.#invocationJobs.set(key, handle);
    };
    for (const active of this.execution.activeInvocations()) {
      syncInvocationJob(active);
    }
    this.#unsubscribeInvocations = this.execution.subscribeInvocations(syncInvocationJob);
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
    if (this.#closed) throw new HypitError("unavailable", "host-closed", "ApplicationHost is closed.");
  }

  generation(): number {
    return this.#generation;
  }

  subscribe(listener: ApplicationEventListener): () => void {
    this.#assertOpen();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event: ApplicationEvent): void {
    this.#generation += 1;
    for (const listener of this.#listeners) {
      try { listener(structuredClone(event)); } catch { /* Observers cannot veto a registry change. */ }
    }
  }

  capabilities(): ApplicationCapabilities {
    return this.#capabilities;
  }

  settings(): ApplicationSettings {
    return this.#state.settings();
  }

  /** Active runtime work summary used by health probes, graceful handover, and idle-exit checks. */
  activeWorkSummary(): {
    readonly projects: number;
    readonly projectLeases: number;
    readonly sessions: number;
    readonly surfaces: number;
    readonly jobs: number;
    readonly activeCovers: number;
  } {
    return {
      projects: this.#projects.size,
      projectLeases: this.#projectLeases.size,
      sessions: this.#sessions.size,
      surfaces: this.#surfaces.size,
      jobs: this.jobs.count(),
      activeCovers: this.#covers?.activeCount?.() ?? 0,
    };
  }

  async #activeModelCatalog(signal?: AbortSignal): Promise<AgentModelCatalog> {
    return (await this.execution.catalog(signal)) ?? { models: [], officialDefaults: {} };
  }

  async agentModelOptions(signal?: AbortSignal): Promise<readonly AgentModelOption[]> {
    this.#assertOpen();
    return (await this.#activeModelCatalog(signal)).models;
  }

  async executionDefaults(options?: {
    readonly protocol?: CapabilityProtocolId;
    readonly includeModels?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ApplicationExecutionDefaults> {
    this.#assertOpen();
    const protocolFilter = options?.protocol;
    const savedAll = this.#state.settings().defaultModels ?? {};
    const { models, officialDefaults: officialAll } = await this.#activeModelCatalog(options?.signal);

    const protocols = new Set<CapabilityProtocolId>();
    if (protocolFilter !== undefined) {
      protocols.add(protocolFilter);
    } else {
      for (const key of Object.keys(savedAll)) if (isCapabilityProtocolId(key)) protocols.add(key);
      for (const key of Object.keys(officialAll)) if (isCapabilityProtocolId(key)) protocols.add(key);
      for (const model of models) if (isCapabilityProtocolId(model.protocol)) protocols.add(model.protocol);
    }

    const defaultModels: Partial<Record<CapabilityProtocolId, string>> = {};
    const officialDefaults: Partial<Record<CapabilityProtocolId, string>> = {};
    const effectiveDefaults: Partial<Record<CapabilityProtocolId, EffectiveDefaultModel>> = {};

    for (const protocol of protocols) {
      const saved = savedAll[protocol];
      const official = officialAll[protocol];
      if (saved !== undefined) defaultModels[protocol] = saved;
      if (official !== undefined) officialDefaults[protocol] = official;

      const activeForProtocol = models.filter(model => model.protocol === protocol);
      const savedValid = saved !== undefined && (models.length === 0 || activeForProtocol.some(model => model.id === saved));
      const officialValid = official !== undefined && (models.length === 0 || activeForProtocol.some(model => model.id === official));

      if (savedValid) {
        effectiveDefaults[protocol] = {
          model: saved,
          source: "preference",
          saved,
          ...(officialValid ? { official } : {}),
        };
      } else if (officialValid) {
        effectiveDefaults[protocol] = {
          model: official,
          source: "official",
          official,
          ...(saved !== undefined ? { saved, invalidPreference: true } : {}),
        };
      } else {
        effectiveDefaults[protocol] = {
          source: "none",
          ...(saved !== undefined ? { saved, invalidPreference: true } : {}),
        };
      }
    }

    return {
      defaultModels,
      officialDefaults,
      effectiveDefaults,
      ...(options?.includeModels ? {
        models: protocolFilter === undefined ? models : models.filter(model => model.protocol === protocolFilter),
      } : {}),
    };
  }

  async updateSettings(patch: ApplicationSettingsPatch): Promise<ApplicationSettings> {
    this.#assertOpen();
    const updates = Object.entries(patch.defaultModels ?? {}).filter(([, id]) => id !== null);
    if (updates.length) {
      const catalog = await this.execution.catalog();
      if (catalog !== undefined) {
        for (const [protocol, id] of updates) {
          if (typeof id !== "string" || !catalog.models.some(model => model.protocol === protocol && model.id === id.trim())) {
            throw new InvalidDefaultModel(`Choose an active model for ${protocol}. Received "${id}".`);
          }
        }
      }
    }
    const previousConcurrency = this.#state.settings().executionConcurrency;
    const updated = await this.#state.updateSettings(patch);
    if (updated.executionConcurrency !== previousConcurrency) {
      this.execution.setAccountConcurrency(updated.executionConcurrency);
    }
    // Only shared settings affect the application projection and open workspaces.
    if (Object.keys(patch).some(key => key !== "defaultModels")) {
      this.#emit({ kind: "settings.changed", invalidated: ["application"] });
    }
    return updated;
  }

  productByRouteSegment(segment: string): ApplicationProductProvider | undefined {
    return this.#productsBySegment.get(segment);
  }

  resolveProjectRoot(id: ApplicationProjectId): string | undefined {
    return this.#state.projectById(id)?.root ?? this.#ephemeralProjects.get(id);
  }

  #resolveOrAllocateProjectId(root: string): ApplicationProjectId {
    const bookmarked = this.#state.projectByRoot(root);
    if (bookmarked !== undefined) return bookmarked.id;
    const existing = this.#ephemeralByRoot.get(root);
    if (existing !== undefined) return existing;
    const digest = createHash("sha256").update(root).digest("hex").slice(0, 12);
    const id = `dir-${digest}`;
    this.#ephemeralProjects.set(id, root);
    this.#ephemeralByRoot.set(root, id);
    return id;
  }

  #promoteEphemeralAlias(root: string, bookmarkedId: ApplicationProjectId): void {
    const ephemeralId = this.#ephemeralByRoot.get(root);
    if (ephemeralId !== undefined && ephemeralId !== bookmarkedId) {
      this.#ephemeralByRoot.delete(root);
      this.#ephemeralProjects.delete(ephemeralId);
    }
    const live = this.#projects.get(root);
    if (live !== undefined) {
      this.#projectsById.set(bookmarkedId, live);
    }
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
    this.#promoteEphemeralAlias(identified.boundary.root, record.id);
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
    const explicitRoot = input.root?.trim();
    let identified: IdentifiedApplicationProject | undefined;
    if (explicitRoot) {
      identified = await this.#projectProvider.createBlank({ root: explicitRoot, name });
    } else {
      const parent = input.parentDir?.trim() || this.#state.settings().defaultProjectsDir;
      if (!parent) throw new Error("Choose a destination directory for the new project.");
      const baseFolder = slugifyId(name, name);
      for (let suffix = 1; suffix <= 1_000; suffix += 1) {
        const candidateName = suffix === 1 ? name : `${name} ${suffix}`;
        const candidateFolder = suffix === 1 ? baseFolder : `${baseFolder}-${suffix}`;
        const candidateRoot = join(parent, candidateFolder);
        try {
          identified = await this.#projectProvider.createBlank({ root: candidateRoot, name: candidateName });
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!message.includes("already exists")) throw error;
        }
      }
      if (identified === undefined) {
        throw new Error(`Could not allocate a unique directory for project "${name}" under ${parent}.`);
      }
    }
    const record = await this.#state.upsertProject({
      root: identified.boundary.root,
      name: identified.boundary.manifest.name,
      lastOpenedAt: new Date().toISOString(),
    });
    this.#promoteEphemeralAlias(identified.boundary.root, record.id);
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
    this.#promoteEphemeralAlias(identified.boundary.root, record.id);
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

  /** Rename a project through its single-writer ProjectHost manifest authority and sync the app registry. */
  async renameProject(id: ApplicationProjectId, name: string): Promise<ProjectManifest> {
    this.#assertOpen();
    const trimmed = name.trim();
    if (trimmed.length === 0) throw new HypitError("invalid-request", "invalid-project-name", "Project name must be non-empty text.");
    const lease = await this.openProject({ id });
    try {
      const updated = await lease.host.updateManifest(() => createProjectManifest({
        name: trimmed,
      }));
      const bookmarked = this.#state.projectById(id) ?? this.#state.projectByRoot(lease.host.boundary.root);
      if (bookmarked !== undefined) {
        await this.#state.upsertProject({
          root: lease.host.boundary.root,
          name: updated.name,
        });
        this.#emit({ kind: "projects.changed", project: bookmarked.id, invalidated: ["application"] });
      }
      return updated;
    } finally {
      await lease.close().catch(() => undefined);
    }
  }

  async #releaseIdleProjectForRemoval(id: ApplicationProjectId): Promise<void> {
    if (this.jobs.observe().some((job) => job.projectId === id)) {
      throw new HypitError("conflict", "project-busy", "Wait for active background jobs on this project to finish before removing it.");
    }
    const entry = this.#projectsById.get(id);
    if (entry === undefined) return;
    if (entry.leases.size > 0) {
      throw new HypitError("conflict", "project-busy", "Close active sessions for this project before removing it.");
    }
    const idleHandles: ApplicationProductSessionHandle[] = [];
    for (const handle of entry.sessions) {
      const session = this.#sessions.get(handle);
      if (session === undefined) continue;
      if (session.browser === undefined || session.browser.connections > 0) {
        throw new HypitError("conflict", "project-busy", "Close open tabs or sessions for this project before removing it.");
      }
      idleHandles.push(handle);
    }
    if (idleHandles.length > 0) {
      await Promise.all(idleHandles.map(async (handle) => await this.closeProduct(handle)));
    }
    await this.#closingProjects.get(entry.key);
    if (this.#projectsById.has(id)) {
      throw new HypitError("conflict", "project-busy", "Close active sessions for this project before removing it.");
    }
  }

  async unregisterProject(id: ApplicationProjectId): Promise<void> {
    this.#assertOpen();
    const existing = this.#state.projectById(id);
    const root = existing?.root ?? this.#ephemeralProjects.get(id);
    if (root !== undefined) {
      await Promise.resolve(this.#covers?.cancelProject?.(id, root)).catch(() => undefined);
    }
    await this.#releaseIdleProjectForRemoval(id);
    if (root !== undefined) {
      this.#ephemeralProjects.delete(id);
      if (this.#ephemeralByRoot.get(root) === id) this.#ephemeralByRoot.delete(root);
    }
    await Promise.all([
      this.#state.removeProject(id),
      this.runtime?.clearProjectCache(id).catch(() => undefined) ?? Promise.resolve(),
    ]);
    this.#emit({ kind: "projects.changed", project: id, invalidated: ["application"] });
  }

  async trashProject(id: ApplicationProjectId): Promise<void> {
    this.#assertOpen();
    const existing = this.#state.projectById(id);
    const root = existing?.root ?? this.#ephemeralProjects.get(id);
    if (root === undefined) {
      throw new HypitError("not-found", "project-not-found", `Project ${id} was not found.`);
    }
    if (!this.#capabilities.localFilesystem || this.#projectProvider.trash === undefined) {
      throw new HypitError("unavailable", "trash-unavailable", "Moving projects to Trash is unavailable on this ApplicationHost.");
    }
    await Promise.resolve(this.#covers?.cancelProject?.(id, root)).catch(() => undefined);
    await this.#releaseIdleProjectForRemoval(id);
    if (existing === undefined || existing.exists) {
      await this.#projectProvider.trash({ root });
    }
    this.#ephemeralProjects.delete(id);
    if (this.#ephemeralByRoot.get(root) === id) this.#ephemeralByRoot.delete(root);
    await Promise.all([
      this.#state.removeProject(id),
      this.runtime?.clearProjectCache(id).catch(() => undefined) ?? Promise.resolve(),
    ]);
    this.#emit({ kind: "projects.changed", project: id, invalidated: ["application"] });
  }

  async #openProject(identified: IdentifiedApplicationProject): Promise<ProjectEntry> {
    await this.#closingProjects.get(identified.key);
    this.#assertOpen();
    const found = this.#projects.get(identified.key);
    if (found !== undefined) {
      return found;
    }
    let opening = this.#openingProjects.get(identified.key);
    if (opening === undefined) {
      opening = (async () => {
        const projectId = this.#resolveOrAllocateProjectId(identified.boundary.root);
        const execution = await this.execution.openProjectClient(identified.boundary);
        let host: ProjectHost;
        try {
          host = await this.#projectProvider.open(identified.input, execution);
        } catch (error) {
          await Promise.resolve(execution?.close()).catch(() => undefined);
          throw error;
        }
        if (host.boundary.root !== identified.boundary.root) {
          await host.close();
          throw new Error(`Project Provider opened ${host.boundary.root} for identity ${identified.boundary.root}.`);
        }
        if (this.#closed) {
          await host.close();
          throw new HypitError("unavailable", "host-closed", "ApplicationHost closed while opening a Project Boundary.");
        }
        const unsubscribe = host.subscribe((event) => {
          const currentId = this.#state.projectByRoot(identified.boundary.root)?.id ?? projectId;
          if (event.kind === "document.saved") {
            this.#emit({
              kind: "project.document.changed",
              project: currentId,
              owner: event.owner,
              path: event.path,
              ...(event.revision === undefined ? {} : { revision: event.revision }),
              savedAt: event.savedAt,
              invalidated: ["application"],
            });
          } else if (event.kind === "cover.changed") {
            this.#emit({
              kind: "project.cover.changed",
              project: currentId,
              invalidated: ["application"],
            });
          }
        });
        const disposeCovers = this.#covers?.onProjectOpened?.(projectId, host);
        const entry: ProjectEntry = {
          id: projectId,
          key: identified.key,
          host,
          unsubscribe,
          ...(typeof disposeCovers === "function" ? { disposeCovers } : {}),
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
        throw new HypitError("invalid-request", "invalid-project-id", "Application Project id must be a non-empty string.");
      }
      const root = this.resolveProjectRoot(id);
      if (root === undefined) throw new HypitError("not-found", "project-not-found", `Project ${id} was not found.`);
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
    if (entry === undefined) throw new HypitError("not-found", "project-lease-not-found", `Application Project lease ${handle} is not open.`);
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
    for (const [id, mapped] of [...this.#projectsById.entries()]) {
      if (mapped === entry) {
        this.#projectsById.delete(id);
        if (this.#ephemeralProjects.get(id) === entry.host.boundary.root) {
          this.#ephemeralProjects.delete(id);
          if (this.#ephemeralByRoot.get(entry.host.boundary.root) === id) {
            this.#ephemeralByRoot.delete(entry.host.boundary.root);
          }
        }
      }
    }
    entry.unsubscribe();
    try { entry.disposeCovers?.(); } catch { /* Ignore cover disposer errors. */ }
    const closing = entry.host.close().finally(() => {
      if (this.#closingProjects.get(entry.key) === closing) this.#closingProjects.delete(entry.key);
    });
    this.#closingProjects.set(entry.key, closing);
    await closing;
  }

  project(handle: ApplicationProjectLeaseHandle): ProjectHost {
    const project = this.#projectLeases.get(handle);
    if (project === undefined) throw new HypitError("not-found", "project-lease-not-found", `Application Project lease ${handle} is not open.`);
    return project.host;
  }

  async launchProduct<Session extends ApplicationProductSession = ApplicationProductSession>(input: {
    readonly project: ApplicationProjectLeaseHandle;
    readonly product: string;
    readonly input: unknown;
    readonly browser?: boolean;
    readonly surfaceId?: string;
  }): Promise<ApplicationProductSessionLease<Session>> {
    this.#assertOpen();
    const project = this.#projectLeases.get(input.project);
    if (project === undefined) throw new HypitError("not-found", "project-lease-not-found", `Application Project lease ${input.project} is not open.`);
    const provider = this.#products.get(input.product);
    if (provider === undefined) throw new HypitError("not-found", "product-not-found", `Application Product Provider ${input.product} is not registered.`);
    const normalizedSurfaceId = normalizeSurfaceId(input.surfaceId);
    const document = extractDocumentInput(input.input);
    if (document !== undefined && this.#ensureDocument !== undefined) {
      await this.#ensureDocument(project.host, input.product, document);
    }
    const session = await provider.open(project.host, input.input);
    if (session === null || typeof session !== "object" || typeof session.close !== "function") {
      throw new Error(`Application Product Provider ${input.product} returned an invalid session.`);
    }
    if (this.#closed) {
      await session.close();
      throw new HypitError("unavailable", "host-closed", "ApplicationHost closed while opening a Product Session.");
    }
    if (!this.#projectsById.has(project.id)) {
      await session.close();
      throw new HypitError("unavailable", "project-closed", "Application Project closed while opening a Product Session.");
    }
    const handle = `session_${randomUUID()}`;
    const surfaceId = normalizedSurfaceId ?? `surface_${randomUUID()}`;
    const segment = productRouteSegment(provider);
    const mode: ApplicationWorkspaceMode = provider.defaultMode ?? segment;
    const route = workspaceRoute(project.id, mode);
    const surface = workspaceSurfaceDescriptor(project.id, mode, segment, document);
    const semanticKey = input.browser && document !== undefined
      ? semanticSessionKey(project.id, input.product, document, normalizedSurfaceId)
      : undefined;
    const now = new Date().toISOString();
    const entry: SessionEntry = {
      handle,
      surfaceId,
      project,
      product: input.product,
      session,
      ...(document === undefined ? {} : { document }),
      ...(route === undefined ? {} : { route }),
      ...(surface === undefined ? {} : { surface }),
      ...(semanticKey === undefined ? {} : { semanticKey }),
      ...(input.browser ? { browser: { connections: 0 } } : {}),
      updatedAt: now,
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
      surfaceId,
      project: project.id,
      product: input.product,
      session: session as Session,
      ...(document === undefined ? {} : { document }),
      ...(route === undefined ? {} : { route }),
      ...(surface === undefined ? {} : { surface }),
      close: async () => {
        if (released) return;
        released = true;
        await this.closeProduct(handle);
      },
    };
  }

  /**
   * Resolve a stable semantic document route to a live browser Product Session.
   * Supplying a `surfaceId` binds an independent per-Surface Product Session over the shared ProjectHost
   * and Owner Service; omitting `surfaceId` reuses the default document-scoped browser session.
   */
  async attachSemanticProductSession(input: {
    readonly projectId: ApplicationProjectId;
    readonly product: string;
    readonly document: string;
    readonly surfaceId?: string;
  }): Promise<ApplicationProductSessionLease> {
    this.#assertOpen();
    const normalizedSurfaceId = normalizeSurfaceId(input.surfaceId);
    const key = semanticSessionKey(input.projectId, input.product, input.document, normalizedSurfaceId);
    const existingHandle = this.#semanticSessions.get(key);
    if (existingHandle !== undefined && this.#sessions.has(existingHandle)) {
      const existing = this.#sessions.get(existingHandle)!;
      existing.updatedAt = new Date().toISOString();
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
            ...(normalizedSurfaceId === undefined ? {} : { surfaceId: normalizedSurfaceId }),
          });
        } finally {
          await lease.close().catch(() => undefined);
        }
      })().finally(() => this.#attachingSessions.delete(key));
      this.#attachingSessions.set(key, attaching);
    }
    return await attaching;
  }

  #toSurfaceObservation(entry: SurfaceEntry): SurfaceContextObservation {
    return {
      surfaceId: entry.surfaceId,
      route: entry.route,
      ...(entry.projectId === undefined ? {} : { projectId: entry.projectId }),
      ...(entry.mode === undefined ? {} : { mode: entry.mode }),
      focused: entry.focused,
      updatedAt: entry.updatedAt,
      ...(entry.focus === undefined ? {} : { focus: structuredClone(entry.focus) }),
    };
  }

  /**
   * Register or update transient UI viewport state for a live Studio tab in `SurfaceRegistry`.
   * Owned exclusively by the live `WS /api/application/ws` connection that reported it.
   */
  reportSurface(connectionId: string, report: SurfaceStateReport): SurfaceContextObservation {
    this.#assertOpen();
    const surfaceId = normalizeSurfaceId(report.surfaceId);
    if (surfaceId === undefined) {
      throw new HypitError("invalid-request", "invalid-surface-id", "Surface id is required.");
    }
    if (!isSemanticRoute(report.route)) {
      throw new HypitError("invalid-request", "invalid-route", "Surface route must start with '/'.");
    }
    const projectId = typeof report.projectId === "string" && report.projectId.trim().length > 0
      ? report.projectId.trim()
      : undefined;
    const mode = typeof report.mode === "string" && /^[a-z][a-z0-9-]{0,63}$/u.test(report.mode.trim())
      ? report.mode.trim()
      : undefined;
    const focus = report.focus === undefined ? undefined : parseSurfaceFocusTarget(report.focus);
    if (report.focus !== undefined && focus === undefined) {
      throw new HypitError("invalid-request", "invalid-focus", "Surface focus target is invalid.");
    }

    const existing = this.#surfaces.get(surfaceId);
    const focused = report.focused ?? existing?.focused ?? false;
    let clearedOtherFocus = false;
    if (focused) {
      for (const other of this.#surfaces.values()) {
        if (other.surfaceId !== surfaceId && other.focused) {
          other.focused = false;
          clearedOtherFocus = true;
        }
      }
    }

    const structuralFocusKey = (target: SurfaceFocusTarget | undefined): string => {
      if (target === undefined) return "";
      return JSON.stringify({
        ...(target.scope === undefined ? {} : { scope: target.scope }),
        ...(target.ids === undefined ? {} : { ids: target.ids }),
        ...(target.details === undefined ? {} : { details: target.details }),
      });
    };

    const now = new Date().toISOString();
    const structuralChanged = existing === undefined
      || clearedOtherFocus
      || existing.route !== report.route
      || existing.projectId !== projectId
      || existing.mode !== mode
      || existing.focused !== focused
      || structuralFocusKey(existing.focus) !== structuralFocusKey(focus);
    const anyChanged = structuralChanged || existing?.focus?.at !== focus?.at;

    const next: SurfaceEntry = {
      surfaceId,
      connectionId,
      route: report.route,
      ...(projectId === undefined ? {} : { projectId }),
      ...(mode === undefined ? {} : { mode }),
      focused,
      ...(focus === undefined ? {} : { focus }),
      updatedAt: anyChanged ? now : existing.updatedAt,
    };
    this.#surfaces.set(surfaceId, next);
    if (structuralChanged) {
      this.#emit({
        kind: "context.changed",
        surfaceId,
        ...(projectId === undefined ? {} : { project: projectId }),
        invalidated: ["application"],
      });
    }
    return this.#toSurfaceObservation(next);
  }

  /** Automatically prune any `SurfaceRegistry` entries owned by a closed WebSocket connection. */
  removeSurfacesForConnection(connectionId: string): void {
    const removed: SurfaceEntry[] = [];
    for (const [surfaceId, entry] of this.#surfaces.entries()) {
      if (entry.connectionId === connectionId) {
        this.#surfaces.delete(surfaceId);
        removed.push(entry);
      }
    }
    if (this.#closed) return;
    for (const entry of removed) {
      this.#emit({
        kind: "context.changed",
        surfaceId: entry.surfaceId,
        ...(entry.projectId === undefined ? {} : { project: entry.projectId }),
        invalidated: ["application"],
      });
    }
  }

  /** Pull passive live interaction context from `SurfaceRegistry` (ordered focused-first, then most recent). */
  observeContext(filter: {
    readonly projectId?: ApplicationProjectId;
    readonly surfaceId?: string;
  } = {}): readonly SurfaceContextObservation[] {
    this.#assertOpen();
    const entries = [...this.#surfaces.values()].filter((entry) => {
      if (filter.projectId !== undefined && entry.projectId !== filter.projectId) return false;
      if (filter.surfaceId !== undefined && entry.surfaceId !== filter.surfaceId) return false;
      return true;
    });
    entries.sort((left, right) => {
      if (left.focused !== right.focused) return left.focused ? -1 : 1;
      return right.updatedAt.localeCompare(left.updatedAt);
    });
    return entries.map((entry) => this.#toSurfaceObservation(entry));
  }

  /**
   * Ensure the target project boundary is ready and broadcast a one-way `surface.navigate`
   * intent over ApplicationHost events for connected external shells (Desktop / Web).
   */
  async openNavigation(input: OpenNavigationInput = {}): Promise<OpenNavigationResult> {
    this.#assertOpen();
    const requestedMode = typeof input.mode === "string" && input.mode.trim().length > 0
      ? input.mode.trim()
      : undefined;
    if (requestedMode !== undefined && !/^[a-z][a-z0-9-]{0,63}$/u.test(requestedMode)) {
      throw new HypitError("invalid-request", "invalid-mode", `Invalid workspace mode "${requestedMode}".`);
    }

    let projectId: ApplicationProjectId | undefined;
    let mode: ApplicationWorkspaceMode | undefined = requestedMode;
    let route: string;

    if (typeof input.root === "string" && input.root.trim().length > 0) {
      const registered = await this.registerProject(input.root.trim());
      projectId = registered.id;
      mode ??= defaultWorkspaceMode;
      route = workspaceRoute(projectId, mode);
    } else if (typeof input.projectId === "string" && input.projectId.trim().length > 0) {
      const candidate = input.projectId.trim();
      if (this.resolveProjectRoot(candidate) === undefined) {
        throw new HypitError("not-found", "project-not-found", `Project ${candidate} was not found.`);
      }
      projectId = candidate;
      mode ??= defaultWorkspaceMode;
      route = workspaceRoute(projectId, mode);
    } else if (input.route !== undefined) {
      if (!isSemanticRoute(input.route)) {
        throw new HypitError("invalid-request", "invalid-route", "Navigation route must start with '/'.");
      }
      route = input.route;
      const match = /^\/projects\/([^/]+)(?:\/([a-z][a-z0-9-]*))?\/?$/u.exec(route);
      if (match !== null) {
        projectId = decodeURIComponent(match[1]!);
        mode = match[2] ?? defaultWorkspaceMode;
      }
    } else {
      route = "/new-tab";
    }

    this.#emit({
      kind: "surface.navigate",
      route,
      ...(projectId === undefined ? {} : { projectId }),
      ...(mode === undefined ? {} : { mode }),
      invalidated: ["application"],
    });
    return {
      route,
      ...(projectId === undefined ? {} : { projectId }),
      ...(mode === undefined ? {} : { mode }),
    };
  }

  #scheduleBrowserRelease(entry: SessionEntry): void {
    const browser = entry.browser;
    if (browser === undefined || browser.connections !== 0 || browser.timer !== undefined || !this.#sessions.has(entry.handle)) return;
    browser.timer = setTimeout(() => {
      delete browser.timer;
      const hasProjectJob = this.jobs.observe().some(job => job.projectId === entry.project.id);
      if (hasProjectJob) this.#scheduleBrowserRelease(entry);
      else void this.closeProduct(entry.handle).catch(() => undefined);
    }, browserReconnectMs).unref();
  }

  /** Keep browser sessions available while a transport connection or request is open. */
  connectProduct(handle: ApplicationProductSessionHandle): () => void {
    const entry = this.#sessions.get(handle);
    if (entry === undefined) throw new HypitError("not-found", "session-not-found", `Application Product Session ${handle} is not open.`);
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
    if (entry === undefined) throw new HypitError("not-found", "session-not-found", `Application Product Session ${handle} is not open.`);
    return {
      handle,
      surfaceId: entry.surfaceId,
      project: entry.project.id,
      product: entry.product,
      session: entry.session as Session,
      ...(entry.document === undefined ? {} : { document: entry.document }),
      ...(entry.route === undefined ? {} : { route: entry.route }),
      ...(entry.surface === undefined ? {} : { surface: entry.surface }),
      close: async () => await this.closeProduct(handle),
    };
  }

  /** Find an already-open Product Session for a Project (preferring the currently focused Surface). */
  activeProductSession<Session extends ApplicationProductSession = ApplicationProductSession>(
    projectId: ApplicationProjectId,
    product: string,
  ): { readonly handle: ApplicationProductSessionHandle; readonly session: Session } | undefined {
    let focusedSurfaceId: string | undefined;
    for (const surface of this.#surfaces.values()) {
      if (surface.focused) {
        focusedSurfaceId = surface.surfaceId;
        break;
      }
    }
    let fallback: SessionEntry | undefined;
    for (const entry of this.#sessions.values()) {
      if (entry.project.id !== projectId || entry.product !== product) continue;
      if (focusedSurfaceId !== undefined && entry.surfaceId === focusedSurfaceId) {
        return { handle: entry.handle, session: entry.session as Session };
      }
      if (fallback === undefined || entry.updatedAt.localeCompare(fallback.updatedAt) > 0) {
        fallback = entry;
      }
    }
    return fallback === undefined ? undefined : { handle: fallback.handle, session: fallback.session as Session };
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
    return this.closeProduct(handle);
  }

  notifyProjectsChanged(projectId?: ApplicationProjectId): void {
    if (this.#closed) return;
    this.#emit({
      kind: "projects.changed",
      ...(projectId === undefined ? {} : { project: projectId }),
      invalidated: ["application"],
    });
  }

  notifyProjectCoverChanged(projectId: ApplicationProjectId): void {
    if (this.#closed) return;
    this.#emit({
      kind: "project.cover.changed",
      project: projectId,
      invalidated: ["application"],
    });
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
    const { defaultModels: _preferences, ...settings } = this.#state.settings();
    return {
      capabilities: this.#capabilities,
      settings,
      account: this.#account.observe(),
      products: [...this.#products.values()].map((provider) => ({
        product: provider.product,
        routeSegment: productRouteSegment(provider),
        title: provider.title,
        launchParameters: structuredClone(provider.launchParameters ?? []),
      })),
      projects,
      sessions: [...this.#sessions.values()].map((entry) => ({
        handle: entry.handle,
        surfaceId: entry.surfaceId,
        project: entry.project.id,
        product: entry.product,
        ...(entry.document === undefined ? {} : { document: entry.document }),
        ...(entry.route === undefined ? {} : { route: entry.route }),
        ...(entry.surface === undefined ? {} : { surface: entry.surface }),
      })),
      execution: this.execution.observe(),
    };
  }

  account(): ApplicationAccountProjection {
    return this.#account.observe();
  }

  async refreshAccount(signal?: AbortSignal, options?: { readonly force?: boolean }): Promise<ApplicationAccountProjection> {
    this.#assertOpen();
    return await this.#account.refresh(signal, options);
  }

  async fetchAccountAvatar(signal?: AbortSignal): Promise<ApplicationAccountAvatar | undefined> {
    this.#assertOpen();
    return await this.#account.fetchAvatar?.(signal);
  }

  async beginAccountLogin(options?: { readonly manual?: boolean }): Promise<ApplicationAccountPendingLogin> {
    this.#assertOpen();
    return await this.#account.beginLogin(options);
  }

  async completeAccountLogin(id: string, codeWithState: string): Promise<ApplicationAccountProjection> {
    this.#assertOpen();
    return await this.#account.completeLogin(id, codeWithState);
  }

  cancelAccountLogin(id?: string): ApplicationAccountProjection {
    this.#assertOpen();
    this.#account.cancelLogin(id);
    return this.#account.observe();
  }

  async logoutAccount(): Promise<ApplicationAccountProjection> {
    this.#assertOpen();
    return await this.#account.logout();
  }

  async refreshExecution(signal?: AbortSignal) {
    this.#assertOpen();
    return await this.execution.refresh(signal);
  }

  async hardwareProfile(): Promise<ApplicationHardwareProfile | undefined> {
    this.#assertOpen();
    return this.runtime === undefined ? undefined : await this.runtime.hardwareProfile();
  }

  async renderRuntimeConfig(input: { readonly isLoopback: boolean }): Promise<Record<string, unknown> | undefined> {
    this.#assertOpen();
    return this.runtime?.renderRuntimeConfig === undefined
      ? undefined
      : await this.runtime.renderRuntimeConfig(input);
  }

  /**
   * Launch a detached host-managed background task pinned to a Project lease and tracked in `this.jobs`.
   * Resolves as soon as the project lease and job entry are acquired so short-lived callers (such as CLI)
   * can disconnect immediately without terminating in-flight work.
   */
  async runProjectBackgroundTask(
    projectRoot: string,
    job: Omit<BeginApplicationJobInput, "projectId">,
    task: (project: ProjectHost, signal: AbortSignal, job: ApplicationJobHandle) => Promise<void>,
  ): Promise<void> {
    if (this.#closed) return;
    const dedupeId = job.id?.trim();
    if (dedupeId !== undefined && dedupeId.length > 0) {
      if (this.#backgroundTaskIds.has(dedupeId)) return;
      this.#backgroundTaskIds.add(dedupeId);
    }
    let lease: ApplicationProjectLease | undefined;
    try {
      lease = await this.openProject({ root: projectRoot });
    } catch {
      if (dedupeId !== undefined && dedupeId.length > 0) this.#backgroundTaskIds.delete(dedupeId);
      return;
    }
    if (this.#closed) {
      if (dedupeId !== undefined && dedupeId.length > 0) this.#backgroundTaskIds.delete(dedupeId);
      await lease.close().catch(() => undefined);
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([this.#backgroundAbort.signal, controller.signal]);
    const handle = this.jobs.begin({
      ...job,
      projectId: lease.project,
      cancel: async () => {
        try {
          await job.cancel?.();
        } finally {
          controller.abort(new Error("Background project task cancelled."));
        }
      },
    });
    const activeLease = lease;
    const work = Promise.resolve()
      .then(() => task(activeLease.host, signal, handle))
      .catch(() => undefined)
      .finally(async () => {
        handle.finish();
        if (dedupeId !== undefined && dedupeId.length > 0) this.#backgroundTaskIds.delete(dedupeId);
        await activeLease.close().catch(() => undefined);
      });
    this.#backgroundTasks.add(work);
    void work.finally(() => { this.#backgroundTasks.delete(work); });
  }

  /**
   * Wait up to `timeoutMs` for active tracked jobs, background tasks, and cover renders
   * to complete naturally before aborting stragglers during graceful shutdown.
   */
  async drainActiveWork(timeoutMs = 10_000): Promise<void> {
    const isIdle = () =>
      this.jobs.count() === 0
      && this.#backgroundTasks.size === 0
      && (this.#covers?.activeCount?.() ?? 0) === 0;
    if (isIdle() || timeoutMs <= 0) return;
    const deadline = Date.now() + timeoutMs;
    await new Promise<void>((resolveDrain) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribeJobs: (() => void) | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        unsubscribeJobs?.();
        if (pollTimer !== undefined) clearInterval(pollTimer);
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        resolveDrain();
      };
      const check = () => {
        if (isIdle()) finish();
      };
      unsubscribeJobs = this.jobs.subscribe(check);
      for (const task of this.#backgroundTasks) {
        void task.finally(check);
      }
      pollTimer = setInterval(check, 50);
      pollTimer.unref?.();
      deadlineTimer = setTimeout(finish, Math.max(0, deadline - Date.now()));
      deadlineTimer.unref?.();
      check();
    });
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      if (this.#closed) return;
      this.#closed = true;
      this.#backgroundAbort.abort(new Error("ApplicationHost is closing."));
      await Promise.resolve(this.#covers?.close?.()).catch(() => undefined);
      await Promise.allSettled([...this.#backgroundTasks]);
      this.#unsubscribeExecution();
      this.#unsubscribeInvocations();
      this.#unsubscribeAccount();
      this.#unsubscribePacks();
      this.#unsubscribeJobs();
      this.#invocationJobs.clear();
      this.jobs.clear();
      this.#surfaces.clear();
      this.#listeners.clear();
      await this.#account.close?.();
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
      for (const product of this.#products.values()) {
        await Promise.resolve(product.close?.()).catch((error) => failures.push(error));
      }
      if (this.#closeExecution) await this.execution.close().catch((error) => failures.push(error));
      if (this.#closePacks) await Promise.resolve(this.packs?.close?.()).catch((error) => failures.push(error));
      if (this.#closeRuntime) await this.runtime?.close().catch((error) => failures.push(error));
      if (failures.length > 0) throw failures[0];
    })();
    return this.#closePromise;
  }
}

export function openApplicationHost(options: OpenApplicationHostOptions): ApplicationHost {
  return new ApplicationHost(options);
}
