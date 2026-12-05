import type { ProjectBoundary, ProjectExecutionClient, ProjectExecutionDiscovery, ProjectHost } from "@hypit/project";

export type ApplicationProjectId = string;
export type ApplicationProjectLeaseHandle = string;
export type ApplicationProductSessionHandle = string;

export type ApplicationSettings = {
  readonly defaultProjectsDir: string;
  readonly preferredPort: number;
  readonly registryUrl?: string;
  readonly storageOrigin?: string;
};

/** One registry entry as stored; the display name stays in the boundary's manifest. */
export type PersistedApplicationProject = {
  readonly id: ApplicationProjectId;
  readonly root: string;
  readonly pinned: boolean;
  readonly lastOpenedAt?: string;
};

/** A registry entry with the name read from its manifest, and whether the boundary is still present. */
export type ListedApplicationProject = PersistedApplicationProject & {
  readonly name: string;
  readonly exists: boolean;
};

export type RegisteredApplicationProject = ListedApplicationProject & {
  readonly open: boolean;
  readonly leases: number;
  readonly sessions: readonly ApplicationProductSessionHandle[];
};

export type CreateApplicationProjectInput = {
  readonly name: string;
  readonly parentDir?: string;
  readonly root?: string;
};

export type ApplicationEvent = (
  | { readonly kind: "project.lease-opened" | "project.lease-closed"; readonly project: ApplicationProjectId; readonly lease: ApplicationProjectLeaseHandle }
  | { readonly kind: "product.opened" | "product.closed"; readonly project: ApplicationProjectId; readonly session: ApplicationProductSessionHandle }
  | { readonly kind: "projects.changed"; readonly project?: ApplicationProjectId }
  | { readonly kind: "settings.changed" }
  | { readonly kind: "execution.changed" }
) & { readonly invalidated: readonly ["application"] };
export type ApplicationEventListener = (event: ApplicationEvent) => void;

export type IdentifiedApplicationProject = {
  readonly key: string;
  readonly input: unknown;
  readonly boundary: ProjectBoundary;
};

export type ApplicationProjectProvider = {
  identify(input: unknown): Promise<IdentifiedApplicationProject>;
  open(input: unknown, executionClients: readonly ProjectExecutionClient[], discoverExecutionClients?: ProjectExecutionDiscovery): Promise<ProjectHost>;
  createBlank?(input: { readonly root: string; readonly name: string }): Promise<IdentifiedApplicationProject>;
  initializeDirectory?(input: { readonly root: string; readonly name?: string }): Promise<IdentifiedApplicationProject>;
};

export type ApplicationStateStore = {
  settings(): ApplicationSettings;
  updateSettings(patch: Partial<ApplicationSettings>): Promise<ApplicationSettings>;
  listProjects(): readonly ListedApplicationProject[];
  projectById(id: ApplicationProjectId): ListedApplicationProject | undefined;
  projectByRoot(root: string): ListedApplicationProject | undefined;
  /** Registers a boundary; `name` only seeds a new id. */
  upsertProject(input: {
    readonly root: string;
    readonly name: string;
    readonly lastOpenedAt?: string;
  }): Promise<ListedApplicationProject>;
  updateProject(id: ApplicationProjectId, patch: { readonly pinned?: boolean; readonly lastOpenedAt?: string }): Promise<ListedApplicationProject>;
  removeProject(id: ApplicationProjectId): Promise<void>;
  refreshDiscoveredProjects?(): Promise<boolean>;
};

export type ApplicationProductSession = {
  /** Work or drafts that retain this Session when its browser connection is idle. */
  retainWhenDisconnected?(): boolean;
  close(): void | Promise<void>;
};

export type ApplicationProductLaunchParameter = {
  readonly name: string;
  readonly title: string;
  readonly required: boolean;
  readonly initial?: string;
  readonly placeholder?: string;
};

export type ApplicationProductProvider = {
  readonly product: string;
  readonly routeSegment?: string;
  readonly title: string;
  readonly launchParameters?: readonly ApplicationProductLaunchParameter[];
  open(project: ProjectHost, input: unknown): ApplicationProductSession | Promise<ApplicationProductSession>;
};

export type ApplicationProjectLease = {
  readonly handle: ApplicationProjectLeaseHandle;
  readonly project: ApplicationProjectId;
  readonly host: ProjectHost;
  close(): Promise<void>;
};

export type ApplicationProductSessionLease<Session extends ApplicationProductSession = ApplicationProductSession> = {
  readonly handle: ApplicationProductSessionHandle;
  readonly project: ApplicationProjectId;
  readonly product: string;
  readonly session: Session;
  readonly document?: string;
  readonly route?: string;
  close(): Promise<void>;
};

export type ApplicationProjection = {
  readonly settings: ApplicationSettings;
  readonly products: readonly {
    readonly product: string;
    readonly routeSegment: string;
    readonly title: string;
    readonly launchParameters: readonly ApplicationProductLaunchParameter[];
  }[];
  readonly projects: readonly RegisteredApplicationProject[];
  readonly sessions: readonly {
    readonly handle: ApplicationProductSessionHandle;
    readonly project: ApplicationProjectId;
    readonly product: string;
    readonly document?: string;
    readonly route?: string;
  }[];
  readonly execution: readonly {
    readonly id: string;
    readonly kind: string;
    readonly title: string;
    readonly online?: boolean;
    readonly authStatus?: "connected" | "disconnected" | "needs-refresh" | "reconnect" | "unavailable";
  }[];
};
