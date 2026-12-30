import type { CapabilityDescriptor, CapabilityProtocolId } from "@hypit/execution/model";
import type {
  LocalePreference,
  ProjectBoundary,
  ProjectExecutionClientLease,
  ProjectHost,
} from "@hypit/project";

export const applicationProtocolVersion = 1;
export const defaultWorkspaceMode = "comments";
export type ApplicationWorkspaceMode = string;
export type HostDeploymentMode = "local" | "remote";

export interface HostHealthCapabilities {
  readonly deployment: HostDeploymentMode;
  readonly localFilesystem: boolean;
  readonly managedHost: boolean;
}

export interface HostHealthActiveWork {
  readonly inFlightRequests: number;
  readonly jobs: number;
  readonly activeCovers: number;
  readonly activeSurfaces: number;
  readonly activeRenderClients: number;
}

export interface HostHealthResponse {
  readonly service: "hypit.application";
  readonly instance: string;
  readonly release: string;
  readonly protocolVersion: number;
  readonly capabilities: HostHealthCapabilities;
  readonly activeWork: HostHealthActiveWork;
}

export function isSemanticRoute(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//");
}

export {
  assertPackId,
  assertRemotePackId,
  isValidPackId,
  isValidRemotePackId,
  maxPackIdLength,
  packAccessLevels,
  packCategories,
  packManifestFormat,
  parsePackId,
  reservedPackNamespaces,
  type PackAccess,
  type PackCategory,
  type PackManifest,
} from "./packs.js";
export {
  isPackTextFilled,
  maxPackTags,
  packAssetKinds,
  packOfferingKinds,
  packTagPattern,
  type PackAssetKind,
  type PackListing,
  type PackListingCover,
  type PackListingVideo,
  type PackOffering,
  type PackOfferingKind,
  type PackOfferingMedium,
  type PackProblem,
} from "./pack-documents.js";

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
  /** Text the account shows on its community page. */
  readonly bio?: string;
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

export type ApplicationCapabilities = HostHealthCapabilities;
export type ApplicationCapabilitiesInput = {
  readonly deployment: HostHealthCapabilities["deployment"];
  readonly localFilesystem: boolean;
  readonly managedHost?: boolean;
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
  /** Maximum concurrent in-flight AIGC generations on the embedded Hypit Execution runtime. */
  readonly executionConcurrency: number;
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

/** A registry bookmark with the name read from its manifest, whether the boundary exists, and an optional cached cover version token. */
export type ListedApplicationProject = PersistedApplicationProject & {
  readonly name: string;
  readonly exists: boolean;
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
  readonly mode?: ApplicationWorkspaceMode;
  readonly product?: string;
  readonly document?: string;
  readonly presentation: SurfacePresentation;
};

export type SurfaceFocusTarget = {
  readonly scope?: string;
  readonly at?: number;
  readonly ids?: readonly string[];
  readonly details?: Readonly<Record<string, unknown>>;
};

export function parseSurfaceFocusTarget(value: unknown): SurfaceFocusTarget | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const result: {
    scope?: string;
    at?: number;
    ids?: readonly string[];
    details?: Readonly<Record<string, unknown>>;
  } = {};
  if (record.scope !== undefined) {
    if (typeof record.scope !== "string" || record.scope.trim().length === 0 || record.scope.length > 256) return undefined;
    result.scope = record.scope.trim();
  }
  if (record.at !== undefined) {
    if (typeof record.at !== "number" || !Number.isFinite(record.at) || record.at < 0) return undefined;
    result.at = record.at;
  }
  if (record.ids !== undefined) {
    if (!Array.isArray(record.ids) || record.ids.length > 512) return undefined;
    const ids: string[] = [];
    for (const item of record.ids) {
      if (typeof item !== "string" || item.trim().length === 0 || item.length > 256) return undefined;
      ids.push(item.trim());
    }
    result.ids = ids;
  }
  if (record.details !== undefined) {
    if (record.details === null || typeof record.details !== "object" || Array.isArray(record.details)) return undefined;
    result.details = record.details as Readonly<Record<string, unknown>>;
  }
  return result;
}

export type SurfaceStateReport = {
  readonly surfaceId: string;
  readonly route: string;
  readonly projectId?: ApplicationProjectId;
  readonly mode?: ApplicationWorkspaceMode;
  readonly focused?: boolean;
  readonly focus?: SurfaceFocusTarget;
};

export type SurfaceContextObservation = {
  readonly surfaceId: string;
  readonly route: string;
  readonly projectId?: ApplicationProjectId;
  readonly mode?: ApplicationWorkspaceMode;
  readonly focused: boolean;
  readonly updatedAt: string;
  readonly focus?: SurfaceFocusTarget;
};

export type OpenNavigationInput = {
  readonly root?: string;
  readonly projectId?: ApplicationProjectId;
  readonly mode?: ApplicationWorkspaceMode;
  readonly route?: string;
};

export type OpenNavigationResult = {
  readonly route: string;
  readonly projectId?: ApplicationProjectId;
  readonly mode?: ApplicationWorkspaceMode;
};

export type ApplicationEvent = (
  | { readonly kind: "project.lease-opened" | "project.lease-closed"; readonly project: ApplicationProjectId; readonly lease: ApplicationProjectLeaseHandle }
  | { readonly kind: "product.opened" | "product.closed"; readonly project: ApplicationProjectId; readonly session: ApplicationProductSessionHandle }
  | { readonly kind: "projects.changed"; readonly project?: ApplicationProjectId }
  | { readonly kind: "project.cover.changed"; readonly project: ApplicationProjectId }
  | {
      readonly kind: "project.document.changed";
      readonly project: ApplicationProjectId;
      readonly owner: string;
      readonly path: string;
      readonly revision?: string;
      readonly savedAt: string;
    }
  | { readonly kind: "settings.changed" }
  | { readonly kind: "account.changed" }
  | { readonly kind: "execution.changed" }
  | { readonly kind: "jobs.changed" }
  | { readonly kind: "context.changed"; readonly surfaceId: string; readonly project?: ApplicationProjectId }
  | {
      readonly kind: "surface.navigate";
      readonly route: string;
      readonly projectId?: ApplicationProjectId;
      readonly mode?: ApplicationWorkspaceMode;
    }
) & { readonly invalidated: readonly ["application"] };
export type ApplicationEventListener = (event: ApplicationEvent) => void;

export type IdentifiedApplicationProject = {
  readonly key: string;
  readonly input: unknown;
  readonly boundary: ProjectBoundary;
};

export type ApplicationProjectProvider = {
  identify(input: unknown): Promise<IdentifiedApplicationProject>;
  open(input: unknown, execution?: ProjectExecutionClientLease): Promise<ProjectHost>;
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
  readonly defaultMode?: ApplicationWorkspaceMode;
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

export type ApplicationExecutionProjection = {
  readonly available: boolean;
  readonly catalogRevision?: string;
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
  readonly execution: ApplicationExecutionProjection;
};
