import type { CapabilityDescriptor, CapabilityProtocolId } from "@hypit/execution/model";
import type {
  LocalePreference,
  ProjectBoundary,
  ProjectExecutionClient,
  ProjectExecutionDiscovery,
  ProjectHost,
  ProjectWorkspaceMode,
} from "@hypit/project";

export const applicationProtocolVersion = 1;

export type ApplicationProjectId = string;
export type ApplicationProjectLeaseHandle = string;
export type ApplicationProductSessionHandle = string;

export type ApplicationTheme = "light" | "dark" | "system";
export type ApplicationLocale = LocalePreference;
export type ApplicationPreviewQuality = "auto" | "full" | "half" | "quarter";
export type ApplicationPreviewTransport = "realtime" | "render-locked";

export type ApplicationAccountStatus = "signed-out" | "signed-in" | "needs-refresh" | "reconnect";

export type ApplicationAccountProfile = {
  readonly id?: string;
  readonly name: string;
  readonly email?: string;
  readonly avatarUrl?: string;
};

export type ApplicationAccountBalance = {
  readonly credits?: number;
  readonly usd?: number;
  readonly updatedAt: string;
};

export type ApplicationAccountPendingLogin = {
  readonly id: string;
  readonly authorizationUrl: string;
  readonly expiresAt: number;
};

export type ApplicationAccountProjection = {
  readonly status: ApplicationAccountStatus;
  readonly origin: string;
  readonly profile?: ApplicationAccountProfile;
  readonly balance?: ApplicationAccountBalance;
  readonly expiresAt?: number;
  readonly pendingLogin?: ApplicationAccountPendingLogin;
  /** Human-readable error from the most recent failed sign-in callback, cleared on next attempt or sign-in. */
  readonly lastError?: string;
};

export type ApplicationAccountAvatar = {
  readonly bytes: Uint8Array;
  readonly contentType: string;
};

export type ApplicationAccountController = {
  observe(): ApplicationAccountProjection;
  subscribe(listener: () => void): () => void;
  refresh(signal?: AbortSignal, options?: { readonly force?: boolean }): Promise<ApplicationAccountProjection>;
  fetchAvatar?(signal?: AbortSignal): Promise<ApplicationAccountAvatar | undefined>;
  beginLogin(options?: { readonly manual?: boolean }): Promise<ApplicationAccountPendingLogin>;
  completeLogin(id: string, codeWithState: string): Promise<ApplicationAccountProjection>;
  cancelLogin(id?: string): void;
  logout(): Promise<ApplicationAccountProjection>;
  close?(): void | Promise<void>;
};

export type ApplicationCapabilities = {
  readonly deployment: "local" | "remote";
  readonly localFilesystem: boolean;
};

export type AgentModelPreferences = Readonly<Partial<Record<CapabilityProtocolId, string>>>;
export type AgentModelOption = Pick<CapabilityDescriptor, "id" | "title" | "protocol">;

export type AgentModelCatalog = {
  readonly models: readonly AgentModelOption[];
  readonly officialDefaults: AgentModelPreferences;
};

export type EffectiveDefaultModel = {
  readonly model?: string;
  readonly source: "preference" | "official" | "none";
  readonly saved?: string;
  readonly official?: string;
  readonly invalidPreference?: boolean;
};

export type ApplicationExecutionDefaults = {
  readonly defaultModels: AgentModelPreferences;
  readonly officialDefaults: AgentModelPreferences;
  readonly effectiveDefaults: Readonly<Partial<Record<CapabilityProtocolId, EffectiveDefaultModel>>>;
  readonly models?: readonly AgentModelOption[];
};

export type ApplicationSettings = {
  readonly defaultProjectsDir: string;
  readonly preferredPort: number;
  readonly theme: ApplicationTheme;
  readonly locale: ApplicationLocale;
  readonly prerender: boolean;
  readonly previewQuality: ApplicationPreviewQuality;
  readonly previewTransport: ApplicationPreviewTransport;
  /** Maximum concurrent in-flight AIGC generations on the local Execution Environment. */
  readonly executionConcurrency: number;
  /** Pinned Pack IDs shown at the top of the local Pack shelf. */
  readonly pinnedPacks?: readonly string[];
  /** Explicit choices for Agent requests. An absent key means no saved preference. */
  readonly defaultModels?: AgentModelPreferences;
};

/** Patch payload for updating ApplicationSettings; setting a protocol in `defaultModels` to `null` clears the override. */
export type ApplicationSettingsPatch = Omit<Partial<ApplicationSettings>, "defaultModels"> & {
  readonly defaultModels?: Readonly<Partial<Record<CapabilityProtocolId, string | null>>>;
};

/** One registry entry as stored; the display name stays in the boundary's manifest. */
export type PersistedApplicationProject = {
  readonly id: ApplicationProjectId;
  readonly root: string;
  readonly pinned: boolean;
  readonly lastOpenedAt?: string;
};

/** A registry entry with the name read from its manifest, whether the boundary exists, whether it lives under defaultProjectsDir, and an optional cached cover version token. */
export type ListedApplicationProject = PersistedApplicationProject & {
  readonly name: string;
  readonly exists: boolean;
  readonly managed: boolean;
  readonly coverVersion?: string;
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

export type SurfaceKind = "application" | "workspace";
export type SurfacePresentation = "same-surface" | "new-surface";

export type SurfaceDescriptor = {
  readonly kind: SurfaceKind;
  readonly route: string;
  readonly parent?: string;
  readonly projectId?: ApplicationProjectId;
  readonly mode?: ProjectWorkspaceMode;
  readonly product?: string;
  readonly document?: string;
  readonly presentation: SurfacePresentation;
};

export type SurfaceContextAnchors = {
  readonly compositionId?: string;
  readonly playhead?: unknown;
  readonly itemIds?: readonly string[];
  readonly nodeIds?: readonly string[];
  readonly timeRange?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
};

export type SurfaceContextObservation = {
  readonly surfaceId: string;
  readonly session: ApplicationProductSessionHandle;
  readonly projectId: ApplicationProjectId;
  readonly product: string;
  readonly document?: string;
  readonly route?: string;
  readonly focused: boolean;
  readonly updatedAt: string;
  readonly anchors?: SurfaceContextAnchors;
};

export type AgentHandoffKind = "selection" | "feedback" | "template" | "diagnostic" | "custom";
export type AgentHandoffStatus = "pending" | "claimed" | "dismissed";

export type AgentHandoffAnchors = {
  readonly document?: string;
  readonly compositionId?: string;
  readonly playhead?: unknown;
  readonly itemIds?: readonly string[];
  readonly nodeIds?: readonly string[];
  readonly feedbackIds?: readonly string[];
  readonly templateId?: string;
  readonly diagnosticCode?: string;
};

export type AgentHandoffInput = {
  readonly projectId?: ApplicationProjectId;
  readonly surfaceId?: string;
  readonly route: string;
  readonly kind: AgentHandoffKind;
  readonly prompt?: string;
  readonly anchors?: AgentHandoffAnchors;
};

export type AgentHandoffEntry = {
  readonly id: string;
  readonly createdAt: string;
  readonly status: AgentHandoffStatus;
  readonly claimedBy?: string;
  readonly claimedAt?: string;
  readonly projectId?: ApplicationProjectId;
  readonly surfaceId?: string;
  readonly route: string;
  readonly kind: AgentHandoffKind;
  readonly prompt?: string;
  readonly anchors: AgentHandoffAnchors;
};

export type ApplicationEvent = (
  | { readonly kind: "project.lease-opened" | "project.lease-closed"; readonly project: ApplicationProjectId; readonly lease: ApplicationProjectLeaseHandle }
  | { readonly kind: "product.opened" | "product.closed"; readonly project: ApplicationProjectId; readonly session: ApplicationProductSessionHandle }
  | { readonly kind: "projects.changed"; readonly project?: ApplicationProjectId }
  | { readonly kind: "project.cover.changed"; readonly project: ApplicationProjectId }
  | { readonly kind: "project.feedback.changed"; readonly project: ApplicationProjectId }
  | { readonly kind: "settings.changed" }
  | { readonly kind: "account.changed" }
  | { readonly kind: "execution.changed" }
  | { readonly kind: "packs.changed"; readonly packId?: string }
  | { readonly kind: "jobs.changed" }
  | { readonly kind: "context.changed"; readonly surfaceId: string; readonly project: ApplicationProjectId }
  | { readonly kind: "handoff.created" | "handoff.updated"; readonly handoff: string; readonly project?: ApplicationProjectId }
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
  trash?(input: { readonly root: string }): Promise<void>;
};

export type ApplicationStateStore = {
  settings(): ApplicationSettings;
  updateSettings(patch: ApplicationSettingsPatch): Promise<ApplicationSettings>;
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
  /** Optional live interaction anchors projected for passive Surface-to-Agent context pull. */
  context?(): SurfaceContextAnchors | undefined | Promise<SurfaceContextAnchors | undefined>;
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
  close?(): void | Promise<void>;
};

export type ApplicationProjectLease = {
  readonly handle: ApplicationProjectLeaseHandle;
  readonly project: ApplicationProjectId;
  readonly host: ProjectHost;
  close(): Promise<void>;
};

export type ApplicationProductSessionLease<Session extends ApplicationProductSession = ApplicationProductSession> = {
  readonly handle: ApplicationProductSessionHandle;
  readonly surfaceId: string;
  readonly project: ApplicationProjectId;
  readonly product: string;
  readonly session: Session;
  readonly document?: string;
  readonly route?: string;
  readonly surface?: SurfaceDescriptor;
  close(): Promise<void>;
};

export type ApplicationProjection = {
  readonly capabilities: ApplicationCapabilities;
  readonly settings: Omit<ApplicationSettings, "defaultModels">;
  readonly account: ApplicationAccountProjection;
  readonly products: readonly {
    readonly product: string;
    readonly routeSegment: string;
    readonly title: string;
    readonly launchParameters: readonly ApplicationProductLaunchParameter[];
  }[];
  readonly projects: readonly RegisteredApplicationProject[];
  readonly sessions: readonly {
    readonly handle: ApplicationProductSessionHandle;
    readonly surfaceId: string;
    readonly project: ApplicationProjectId;
    readonly product: string;
    readonly document?: string;
    readonly route?: string;
    readonly surface?: SurfaceDescriptor;
  }[];
  readonly execution: readonly {
    readonly id: string;
    readonly kind: string;
    readonly title: string;
    readonly online?: boolean;
    readonly authStatus?: "connected" | "disconnected" | "needs-refresh" | "reconnect" | "unavailable";
  }[];
};
