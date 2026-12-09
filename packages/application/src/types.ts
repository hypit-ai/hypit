import type {
  LocalePreference,
  ProjectBoundary,
  ProjectExecutionClient,
  ProjectExecutionDiscovery,
  ProjectHost,
  ProjectWorkspaceMode,
} from "@hypit/project";

export type ApplicationProjectId = string;
export type ApplicationProjectLeaseHandle = string;
export type ApplicationProductSessionHandle = string;

export type ApplicationTheme = "light" | "dark" | "system";
export type ApplicationLocale = LocalePreference;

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
};

export type ApplicationAccountAvatar = {
  readonly bytes: Uint8Array;
  readonly contentType: string;
};

export type ApplicationAccountController = {
  observe(): ApplicationAccountProjection;
  subscribe(listener: () => void): () => void;
  refresh(signal?: AbortSignal): Promise<ApplicationAccountProjection>;
  fetchAvatar?(signal?: AbortSignal): Promise<ApplicationAccountAvatar | undefined>;
  beginLogin(options?: { readonly manual?: boolean }): Promise<ApplicationAccountPendingLogin>;
  completeLogin(id: string, codeWithState: string): Promise<ApplicationAccountProjection>;
  cancelLogin(id?: string): void;
  logout(): Promise<ApplicationAccountProjection>;
  close?(): void | Promise<void>;
};

export type ApplicationByokProvider = "hypihub" | "openai-compatible" | "fal" | "replicate" | "custom";

export type ApplicationByokOverride = {
  readonly id: string;
  readonly label: string;
  readonly provider: ApplicationByokProvider;
  readonly baseUrl: string;
  readonly enabled: boolean;
  readonly models: readonly string[];
  readonly hasApiKey: boolean;
  readonly keyHint?: string;
  readonly updatedAt: string;
};

export type ApplicationByokUpsertInput = {
  readonly id?: string;
  readonly label: string;
  readonly provider: ApplicationByokProvider;
  readonly baseUrl: string;
  readonly enabled?: boolean;
  readonly models?: readonly string[];
  readonly apiKey?: string;
  readonly clearApiKey?: boolean;
};

export type ApplicationByokStore = {
  list(): readonly ApplicationByokOverride[];
  upsert(input: ApplicationByokUpsertInput): Promise<ApplicationByokOverride>;
  remove(id: string): Promise<void>;
  readApiKey?(id: string): string | undefined;
};

export type ApplicationCapabilities = {
  readonly deployment: "local" | "remote";
  readonly localFilesystem: boolean;
};

export type ApplicationSettings = {
  readonly defaultProjectsDir: string;
  readonly preferredPort: number;
  readonly theme: ApplicationTheme;
  readonly locale: ApplicationLocale;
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
  | { readonly kind: "settings.changed" }
  | { readonly kind: "account.changed" }
  | { readonly kind: "byok.changed" }
  | { readonly kind: "execution.changed" }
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
  readonly settings: ApplicationSettings;
  readonly account: ApplicationAccountProjection;
  readonly byok: readonly ApplicationByokOverride[];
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

export type GlobalLibraryLocalizedText = string | Readonly<Record<string, string>>;

export type GlobalLibraryPackageEntry = {
  readonly version: string;
  readonly tarballUrl?: string;
  readonly sha256?: string;
  readonly minEngineVersion?: string;
  readonly bundled?: boolean;
};

export type GlobalLibrarySubcategoryEntry = {
  readonly id: string;
  readonly label: GlobalLibraryLocalizedText;
};

export type GlobalLibraryCardEntry = {
  readonly id: string;
  readonly package: string;
  readonly offering: string;
  readonly kind: "component" | "process" | "adjust" | "transition";
  readonly category: string;
  readonly subcategories?: readonly string[];
  readonly role?: string;
  readonly medium?: "picture" | "audio";
  readonly title?: GlobalLibraryLocalizedText;
  readonly description?: GlobalLibraryLocalizedText;
  readonly posterUrl?: string;
  readonly motionUrl?: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly timing?: Readonly<Record<string, unknown>>;
};

export type GlobalLibraryAssetEntry = {
  readonly id: string;
  readonly title: GlobalLibraryLocalizedText;
  readonly kind: "video" | "image" | "audio" | "lut" | "font" | "lottie" | "model-3d" | "data";
  readonly category: "audio" | "media" | "lut" | "font" | "lottie" | "model-3d" | "data";
  readonly filename: string;
  readonly mediaType?: string;
  readonly subcategories?: readonly string[];
  readonly posterUrl?: string;
  readonly downloadUrl: string;
  readonly sha256?: string;
  readonly durationSeconds?: number;
};

export type GlobalLibraryTemplateEntry = {
  readonly id: string;
  readonly title: GlobalLibraryLocalizedText;
  readonly description?: GlobalLibraryLocalizedText;
  readonly category?: string;
  readonly posterUrl?: string;
  readonly archiveUrl: string;
  readonly sha256?: string;
};

export type GlobalLibraryCatalogIndex = {
  readonly format: "hypit.global-library.v1";
  readonly updatedAt?: string;
  readonly packages: Readonly<Record<string, GlobalLibraryPackageEntry>>;
  readonly subcategories: Readonly<Record<string, readonly GlobalLibrarySubcategoryEntry[]>>;
  readonly cards: readonly GlobalLibraryCardEntry[];
  readonly assets: readonly GlobalLibraryAssetEntry[];
  readonly templates: readonly GlobalLibraryTemplateEntry[];
};

export type GlobalLibraryProjectedPackage = GlobalLibraryPackageEntry & {
  readonly resident: boolean;
};

export type GlobalLibraryProjectedCard = GlobalLibraryCardEntry & {
  readonly version: string;
  readonly bundled?: boolean;
  readonly resident: boolean;
};

export type GlobalLibraryProjectedAsset = GlobalLibraryAssetEntry & {
  readonly resident: boolean;
  readonly localPath?: string;
};

export type GlobalLibraryProjection = {
  readonly source: "snapshot" | "cache" | "remote";
  readonly updatedAt?: string;
  readonly packages: Readonly<Record<string, GlobalLibraryProjectedPackage>>;
  readonly subcategories: Readonly<Record<string, readonly GlobalLibrarySubcategoryEntry[]>>;
  readonly cards: readonly GlobalLibraryProjectedCard[];
  readonly assets: readonly GlobalLibraryProjectedAsset[];
  readonly templates: readonly GlobalLibraryTemplateEntry[];
};

export function resolveGlobalLibraryText(
  value: GlobalLibraryLocalizedText | undefined,
  locale?: string,
): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  const requested = locale?.trim();
  if (requested) {
    const exact = value[requested];
    if (typeof exact === "string" && exact.length > 0) return exact;
    const base = requested.split(/[-_]/u)[0]?.toLowerCase();
    if (base) {
      for (const [key, text] of Object.entries(value)) {
        if (key.toLowerCase() === base || key.toLowerCase().startsWith(`${base}-`)) {
          if (typeof text === "string" && text.length > 0) return text;
        }
      }
    }
  }
  if (typeof value.en === "string" && value.en.length > 0) return value.en;
  const first = Object.values(value).find(entry => typeof entry === "string" && entry.length > 0);
  return first ?? "";
}
