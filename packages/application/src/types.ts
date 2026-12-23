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
  readonly registryUrl?: string;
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
  | { readonly kind: "library.changed"; readonly scope: "catalog" | "components" | "assets" }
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

export const globalLibraryCatalogFormat = "hypit.global-library" as const;

export const globalLibraryCardCategories = [
  "asset",
  "audio",
  "component",
  "text",
  "sticker",
  "filter",
  "effect",
  "animation",
  "transition",
] as const;

export type GlobalLibraryCardCategory = typeof globalLibraryCardCategories[number];

export const globalLibraryAssetKinds = [
  "video",
  "image",
  "audio",
  "lut",
  "font",
  "lottie",
  "model-3d",
  "data",
] as const;

export type GlobalLibraryAssetKind = typeof globalLibraryAssetKinds[number];

export type GlobalLibraryLocalizedText = string | Readonly<Record<string, string>>;

export type GlobalLibraryExactTime = {
  readonly ticks: string;
  readonly timeBase: {
    readonly numerator: number;
    readonly denominator: number;
  };
};

export type GlobalLibraryTimeRange = {
  readonly start: GlobalLibraryExactTime;
  readonly end: GlobalLibraryExactTime;
};

export type GlobalLibraryPictureFrame = {
  readonly width: number;
  readonly height: number;
  readonly fit: "fill" | "contain" | "cover";
  readonly contentX?: number;
  readonly contentY?: number;
  readonly cropLeft?: number;
  readonly cropTop?: number;
  readonly cropRight?: number;
  readonly cropBottom?: number;
};

export type GlobalLibraryPictureTransform = {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly rotationX?: number;
  readonly rotationY?: number;
  readonly rotationZ?: number;
  readonly perspective?: number;
  readonly backfaceVisible?: boolean;
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly mirrored?: boolean;
  readonly parent?: string;
};

export type GlobalLibraryProcessControlTime =
  | {
      readonly edge: "start" | "end";
      readonly duration: GlobalLibraryExactTime;
      readonly controlDuration: GlobalLibraryExactTime;
    }
  | {
      readonly pieces: readonly Record<string, unknown>[];
      readonly controlDuration?: GlobalLibraryExactTime;
    };

export type GlobalLibraryCardPreview = {
  readonly poster?: string;
  readonly motion?: string;
  readonly audio?: string;
};

export type GlobalLibraryBlobEntry = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
};

export type GlobalLibraryPackageEntry = {
  readonly version: string;
  readonly bundled?: boolean;
  readonly tarballUrl?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly blobs?: Readonly<Record<string, GlobalLibraryBlobEntry>>;
  readonly minEngineVersion?: string;
};

/** Pure machine-fact asset distribution entry (zero localization, zero shelf metadata). */
export type GlobalLibraryAssetObject = {
  readonly kind: GlobalLibraryAssetKind;
  readonly name: string;
  readonly url: string;
  readonly mediaType?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly alpha?: boolean;
  readonly bpm?: number;
  readonly loopable?: boolean;
  readonly license?: string;
};

export type GlobalLibrarySubcategoryEntry = {
  readonly id: string;
  readonly label: GlobalLibraryLocalizedText;
};

/** Materialization overrides applied on top of the referenced package Offering prototype. */
export type GlobalLibraryCardOverrides = {
  readonly name?: GlobalLibraryLocalizedText;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly duration?: GlobalLibraryExactTime;
  readonly frame?: GlobalLibraryPictureFrame;
  readonly transform?: GlobalLibraryPictureTransform;
  readonly controlTime?: GlobalLibraryProcessControlTime;
  readonly activeRange?: GlobalLibraryTimeRange;
  readonly assets?: Readonly<Record<string, string>>;
};

type GlobalLibraryCardBase = {
  readonly id: string;
  readonly category: GlobalLibraryCardCategory;
  readonly subcategories?: readonly string[];
  readonly title: GlobalLibraryLocalizedText;
  readonly description?: GlobalLibraryLocalizedText;
  readonly tags?: readonly string[];
  readonly preview?: GlobalLibraryCardPreview;
};

export type GlobalLibraryPackageCardEntry = GlobalLibraryCardBase & {
  readonly kind: "component" | "process" | "transition";
  readonly package: string;
  readonly offering: string;
  readonly medium?: "picture" | "audio";
  /** Optional timeline visual archetype hint for `component` cards before package adoption. */
  readonly timeline?: "card" | "text" | "stamp";
  /** Optional scope hint for `process` cards so resident cards highlight valid drop targets before adoption. */
  readonly scopes?: readonly ("item" | "adjust" | "track" | "bus")[];
  readonly overrides?: GlobalLibraryCardOverrides;
};

export type GlobalLibraryAssetCardEntry = GlobalLibraryCardBase & {
  readonly kind: "asset";
  readonly asset: string;
};

export type GlobalLibraryCardEntry = GlobalLibraryPackageCardEntry | GlobalLibraryAssetCardEntry;

export type GlobalLibraryCatalogIndex = {
  readonly format: typeof globalLibraryCatalogFormat;
  readonly updatedAt?: string;
  readonly packages: Readonly<Record<string, GlobalLibraryPackageEntry>>;
  readonly assets: Readonly<Record<string, GlobalLibraryAssetObject>>;
  readonly subcategories: Readonly<Partial<Record<GlobalLibraryCardCategory, readonly GlobalLibrarySubcategoryEntry[]>>>;
  readonly cards: readonly GlobalLibraryCardEntry[];
};

export type GlobalLibraryProjectedPackage = GlobalLibraryPackageEntry & {
  readonly resident: boolean;
  /** True when `minEngineVersion` exceeds the running Hypit host release. */
  readonly incompatible?: boolean;
};

export type GlobalLibraryProjectedAsset = GlobalLibraryAssetObject & {
  readonly resident: boolean;
  readonly localPath?: string;
};

export type GlobalLibraryProjectedPackageCard = GlobalLibraryPackageCardEntry & {
  readonly version: string;
  readonly bundled?: boolean;
  readonly resident: boolean;
  /** True when the backing package requires a newer Hypit host release. */
  readonly incompatible?: boolean;
};

export type GlobalLibraryProjectedAssetCard = GlobalLibraryAssetCardEntry & {
  readonly assetKind: GlobalLibraryAssetKind;
  readonly resident: boolean;
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
};

export type GlobalLibraryProjectedCard = GlobalLibraryProjectedPackageCard | GlobalLibraryProjectedAssetCard;

export type GlobalLibraryProjection = {
  readonly source: "snapshot" | "cache" | "remote";
  readonly updatedAt?: string;
  readonly packages: Readonly<Record<string, GlobalLibraryProjectedPackage>>;
  readonly assets: Readonly<Record<string, GlobalLibraryProjectedAsset>>;
  readonly subcategories: Readonly<Partial<Record<GlobalLibraryCardCategory, readonly GlobalLibrarySubcategoryEntry[]>>>;
  readonly cards: readonly GlobalLibraryProjectedCard[];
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
