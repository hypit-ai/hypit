import type {
  AdoptPackItemsResult,
  AgentModelOption,
  ApplicationExecutionDefaults,
  ApplicationJobEntry,
  ApplicationPreviewQuality,
  ApplicationPreviewTransport,
  ApplicationSettings,
  ApplicationSettingsPatch,
  InstallPackResult,
  NewProjectFromPackResult,
  PackAdoptItem,
  PackCardsProjection,
  ProjectedPack,
  SurfaceFocusTarget,
} from "@hypit/application";
import type { MediaAssetReference } from "@hypit/media/asset";
import type { ProjectAssetEdit, ProjectAssetEditResult } from "@hypit/media/asset/service";
import type { LocalePreference } from "@hypit/project";

export type { ApplicationPreviewQuality, ApplicationPreviewTransport };
export type ApplicationTheme = "light" | "dark" | "system";
export type ApplicationLocale = LocalePreference;
export type WorkspaceMode = "canvas" | "timeline" | "comments";

export type ApplicationCapabilities = {
  readonly deployment: "local" | "remote";
  readonly localFilesystem: boolean;
  readonly managedHost?: boolean;
};

export type RegisteredProject = {
  readonly id: string;
  readonly root: string;
  readonly name: string;
  readonly pinned: boolean;
  readonly lastOpenedAt?: string;
  readonly exists: boolean;
  readonly coverVersion?: string;
  readonly open: boolean;
  readonly leases: number;
  readonly sessions: readonly string[];
};

export type ExecutionSummary = {
  readonly available: boolean;
  readonly catalogRevision?: string;
};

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
  readonly lastError?: string;
};

export type ApplicationProjection = {
  readonly capabilities: ApplicationCapabilities;
  readonly settings: Omit<ApplicationSettings, "defaultModels">;
  readonly account: ApplicationAccountProjection;
  readonly projects: readonly RegisteredProject[];
  readonly execution: ExecutionSummary;
};

export class ApplicationApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly category?: string,
    readonly unlockUrl?: string,
    /** Fields that only some errors carry, such as the components an adoption conflicts with. */
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "ApplicationApiError";
  }
}

/** Reads a Host error. The community routes pass HypiHub's answer through, which nests its code and message. */
function toApiError(status: number, body: unknown): ApplicationApiError {
  const record = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const nested = record.error !== null && typeof record.error === "object" ? record.error as Record<string, unknown> : undefined;
  const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined);
  return new ApplicationApiError(
    text(nested === undefined ? record.error : nested.message) ?? text(record.message) ?? `Request failed (${status})`,
    status,
    text(nested?.code ?? record.code),
    text(record.category),
    text(nested?.unlockUrl ?? record.unlockUrl),
    nested ?? record,
  );
}

export function isPackAuthError(error: unknown): boolean {
  if (!(error instanceof ApplicationApiError)) return false;
  return error.status === 401
    || error.code === "auth_required"
    || error.code === "missing_token"
    || error.code === "invalid_token";
}

export function packUnlockUrl(error: unknown): string | undefined {
  if (!(error instanceof ApplicationApiError)) return undefined;
  if (error.code !== "entitlement_required") return undefined;
  if (typeof error.unlockUrl !== "string") return undefined;
  return error.unlockUrl.startsWith("https://") || error.unlockUrl.startsWith("http://")
    ? error.unlockUrl
    : undefined;
}

export function shouldInterceptLinkClick(event: {
  readonly defaultPrevented: boolean;
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}): boolean {
  return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export type AttachedSession = {
  readonly handle: string;
  readonly surfaceId: string;
  readonly project: string;
  readonly product: string;
  readonly document?: string;
  readonly route?: string;
  readonly url: string;
};

const surfaceStorageKey = "hypit:studio:surface-id";

const browserStorageKey = "hypit.browser-id";

/** Identifies this browser across tabs and visits. Its tabs share one store of rendered segments. */
export function getBrowserId(): string {
  try {
    const existing = localStorage.getItem(browserStorageKey);
    if (existing && /^[A-Za-z0-9._-]+$/u.test(existing)) return existing;
    const created = `browser_${crypto.randomUUID().replace(/-/gu, "").slice(0, 16)}`;
    localStorage.setItem(browserStorageKey, created);
    return created;
  } catch {
    // Without storage the tab is all that can be identified.
    return getTabSurfaceId();
  }
}

export function getTabSurfaceId(): string {
  try {
    const existing = sessionStorage.getItem(surfaceStorageKey);
    if (existing && /^[A-Za-z0-9._-]+$/u.test(existing)) return existing;
    const created = `surface_${crypto.randomUUID().replace(/-/gu, "").slice(0, 16)}`;
    sessionStorage.setItem(surfaceStorageKey, created);
    return created;
  } catch {
    return `surface_${Math.random().toString(36).slice(2, 12)}`;
  }
}

/** This tab, as the Host's render bridge knows it. Kept across page reloads. */
export function getRenderClientId(): string {
  return `studio_${getTabSurfaceId()}`;
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
      "x-hypit-surface": getTabSurfaceId(),
      ...(init?.headers ?? {}),
    },
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  const data = text.length > 0 ? JSON.parse(text) as T : undefined;
  if (!response.ok) throw toApiError(response.status, data);
  return data as T;
}

export async function importProjectMediaFile(
  projectId: string,
  file: File,
  folder?: string | null,
): Promise<{ readonly reference: MediaAssetReference }> {
  const query = new URLSearchParams({ name: file.name });
  if (folder !== undefined && folder !== null && folder.length > 0) query.set("folder", folder);
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/assets/import?${query}`, {
    method: "POST",
    headers: {
      "content-type": file.type || "application/octet-stream",
      "x-hypit-surface": getTabSurfaceId(),
    },
    body: file,
  });
  const text = await response.text();
  const data = text.length > 0
    ? JSON.parse(text) as { readonly reference?: MediaAssetReference; readonly error?: string; readonly message?: string; readonly code?: string; readonly category?: string }
    : undefined;
  if (!response.ok || data?.reference === undefined) {
    throw new ApplicationApiError(
      data?.error ?? data?.message ?? `Media import failed (${response.status})`,
      response.status,
      typeof data?.code === "string" ? data.code : undefined,
      typeof data?.category === "string" ? data.category : undefined,
    );
  }
  return { reference: data.reference };
}

export function editProjectMediaAsset(
  projectId: string,
  edit: ProjectAssetEdit,
): Promise<ProjectAssetEditResult> {
  return fetchJson(`/api/projects/${encodeURIComponent(projectId)}/assets/asset`, {
    method: "POST",
    body: JSON.stringify(edit),
  });
}

export function fetchApplication(): Promise<ApplicationProjection> {
  return fetchJson<ApplicationProjection>("/api/application");
}

export function updateSettings(patch: ApplicationSettingsPatch): Promise<ApplicationSettings> {
  return fetchJson<ApplicationSettings>("/api/application/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export type AgentModelSettings = ApplicationExecutionDefaults & {
  readonly models: readonly AgentModelOption[];
};

export function fetchAgentModelSettings(): Promise<AgentModelSettings> {
  return fetchJson("/api/application/execution/defaults?models=1");
}

export function createProject(input: { readonly name: string; readonly parentDir?: string; readonly root?: string }): Promise<RegisteredProject> {
  return fetchJson<RegisteredProject>("/api/application/projects/create", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export type StudioPackStateEntry = Pick<ProjectedPack,
  "id" | "title" | "state" | "bundled" | "incompatible" | "version" | "latestVersion" | "removed" | "versionRemoved">;

const PACK_INSTALL_JOB_PREFIX = "pack.install:";

export function extractPackIdFromJob(job: ApplicationJobEntry): string | undefined {
  if (job.kind !== "pack" || !job.id.startsWith(PACK_INSTALL_JOB_PREFIX)) return undefined;
  const packId = job.id.slice(PACK_INSTALL_JOB_PREFIX.length).trim();
  return packId.length > 0 ? packId : undefined;
}

export async function fetchApplicationJobs(): Promise<readonly ApplicationJobEntry[]> {
  const data = await fetchJson<{ readonly jobs?: readonly ApplicationJobEntry[] }>("/api/application/jobs");
  return Array.isArray(data.jobs) ? data.jobs : [];
}

/** Address of a file in an installed Pack, such as `media/title.webp`. Updating the Pack changes it. */
export function packFileUrl(pack: { readonly id: string; readonly revision: string }, path: string): string {
  const encoded = path.split("/").map(segment => encodeURIComponent(segment)).join("/");
  return `/api/packs/${encodeURIComponent(pack.id)}/${encoded}?v=${encodeURIComponent(pack.revision)}`;
}

/** Cards of every installed Pack. */
export function fetchPackCards(): Promise<PackCardsProjection> {
  return fetchJson<PackCardsProjection>("/api/packs/cards");
}

export async function fetchPacks(): Promise<readonly StudioPackStateEntry[]> {
  const data = await fetchJson<{ readonly packs?: readonly StudioPackStateEntry[] }>("/api/packs");
  return Array.isArray(data.packs) ? data.packs : [];
}

/** Downloads and installs a Pack. `force` replaces an installed one. Without `version` it is the current version. */
export function installHostPack(input: {
  readonly packId: string;
  readonly version?: number;
  readonly force?: boolean;
}, signal?: AbortSignal): Promise<InstallPackResult> {
  return fetchJson<InstallPackResult>("/api/packs/install", {
    method: "POST",
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  });
}

export function removeHostPack(packId: string): Promise<void> {
  return fetchJson<void>(`/api/packs/${encodeURIComponent(packId)}`, { method: "DELETE" });
}

/**
 * Copies Pack components and assets into a project. When the project already has a different copy of a component,
 * the Host answers 409 `pack-component-exists` until `existing` says whether to keep or replace it.
 */
export function adoptPackItems(input: {
  readonly projectId: string;
  readonly items: readonly PackAdoptItem[];
  readonly existing?: "keep" | "replace";
}): Promise<AdoptPackItemsResult> {
  return fetchJson<AdoptPackItemsResult>("/api/packs/adopt", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function createProjectFromPack(
  packId: string,
  input: { readonly name?: string } = {},
): Promise<NewProjectFromPackResult & { readonly project: RegisteredProject }> {
  return fetchJson(`/api/packs/${encodeURIComponent(packId)}/new-project`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function registerProject(root: string): Promise<RegisteredProject> {
  return fetchJson<RegisteredProject>("/api/application/projects/register", {
    method: "POST",
    body: JSON.stringify({ root }),
  });
}

export async function revealProjectPath(projectId: string, path?: string): Promise<void> {
  await fetchJson(`/api/projects/${encodeURIComponent(projectId)}/reveal`, {
    method: "POST",
    body: JSON.stringify(path === undefined ? {} : { path }),
  });
}

export function initializeProject(root: string, name?: string): Promise<RegisteredProject> {
  return fetchJson<RegisteredProject>("/api/application/projects/initialize", {
    method: "POST",
    body: JSON.stringify({ root, ...(name ? { name } : {}) }),
  });
}

export function patchProjectMeta(projectId: string, patch: { readonly pinned?: boolean }): Promise<RegisteredProject> {
  return fetchJson<RegisteredProject>(`/api/application/projects/${encodeURIComponent(projectId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function removeProjectFromRegistry(projectId: string): Promise<void> {
  return fetchJson<void>(`/api/application/projects/${encodeURIComponent(projectId)}`, {
    method: "DELETE",
  });
}

export function trashProject(projectId: string): Promise<void> {
  return fetchJson<void>(`/api/application/projects/${encodeURIComponent(projectId)}/trash`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function renameProjectManifest(projectId: string, name: string): Promise<{ readonly id: string; readonly name: string }> {
  return fetchJson<{ readonly id: string; readonly name: string }>(
    `/api/projects/${encodeURIComponent(projectId)}/manifest`,
    { method: "PATCH", body: JSON.stringify({ name }) },
  );
}

export function attachProductSession(input: {
  readonly projectId: string;
  readonly product: "nle" | "canvas";
  readonly document: string;
}): Promise<AttachedSession> {
  return fetchJson<AttachedSession>("/api/application/sessions/attach", {
    method: "POST",
    body: JSON.stringify({ ...input, surfaceId: getTabSurfaceId() }),
  });
}

/**
 * Open an external HTTP(S) URL via a standard `<a target="_blank" rel="noopener noreferrer">`.
 * Web browsers follow default tab-opening rules and Desktop Electron intercepts via `setWindowOpenHandler`.
 */
export function openExternalUrl(url: string): void {
  if (typeof document === "undefined") return;
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function refreshAccount(): Promise<{ readonly account: ApplicationAccountProjection }> {
  return fetchJson<{ readonly account: ApplicationAccountProjection }>("/api/application/account/refresh", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function beginAccountLogin(options?: { readonly manual?: boolean }): Promise<{
  readonly attempt: ApplicationAccountPendingLogin;
  readonly account: ApplicationAccountProjection;
}> {
  return fetchJson("/api/application/account/login", {
    method: "POST",
    body: JSON.stringify(options ?? {}),
  });
}

/** Starts local OAuth sign-in and opens the authorization URL via a standard external anchor. */
export async function launchAccountLoginInNewTab(options?: { readonly manual?: boolean }): Promise<{
  readonly attempt: ApplicationAccountPendingLogin;
  readonly account: ApplicationAccountProjection;
}> {
  const result = await beginAccountLogin(options);
  openExternalUrl(result.attempt.authorizationUrl);
  return result;
}

export function completeAccountLogin(id: string, code: string): Promise<{ readonly account: ApplicationAccountProjection }> {
  return fetchJson("/api/application/account/login/complete", {
    method: "POST",
    body: JSON.stringify({ id, code }),
  });
}

export function cancelAccountLogin(id?: string): Promise<{ readonly account: ApplicationAccountProjection }> {
  return fetchJson("/api/application/account/login/cancel", {
    method: "POST",
    body: JSON.stringify(id === undefined ? {} : { id }),
  });
}

export function logoutAccount(): Promise<{ readonly account: ApplicationAccountProjection }> {
  return fetchJson("/api/application/account/logout", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

const refreshKinds = new Set([
  "projects.changed",
  "project.cover.changed",
  "settings.changed",
  "account.changed",
  "execution.changed",
  "product.opened",
  "product.closed",
]);

export type StudioSurfaceStatePayload = {
  readonly route: string;
  readonly projectId?: string;
  readonly mode?: WorkspaceMode;
  readonly focused: boolean;
  readonly focus?: SurfaceFocusTarget;
};

type ApplicationEventSubscriber = {
  readonly acceptedKinds: ReadonlySet<string>;
  readonly projectId?: string;
  readonly owner?: string;
  readonly scheduleRefresh: () => void;
  readonly dispose: () => void;
};

type ApplicationWsClient = {
  socket: WebSocket | undefined;
  connecting: boolean;
  generation: number;
  useTicket: boolean;
  reconnectTimer: number | undefined;
  readonly subscribers: Set<ApplicationEventSubscriber>;
  surfaceActive: boolean;
  latestSurfaceJson: string | undefined;
  lastSentSurfaceJson: string | undefined;
};

const sharedWs: ApplicationWsClient = {
  socket: undefined,
  connecting: false,
  generation: 0,
  useTicket: false,
  reconnectTimer: undefined,
  subscribers: new Set(),
  surfaceActive: false,
  latestSurfaceJson: undefined,
  lastSentSurfaceJson: undefined,
};

function flushSurfaceStateToSocket(ws: WebSocket): void {
  if (ws.readyState !== WebSocket.OPEN || sharedWs.latestSurfaceJson === undefined) return;
  if (sharedWs.lastSentSurfaceJson === sharedWs.latestSurfaceJson) return;
  try {
    ws.send(sharedWs.latestSurfaceJson);
    sharedWs.lastSentSurfaceJson = sharedWs.latestSurfaceJson;
  } catch {
    // Reconnect will resend latest surface state.
  }
}

function shouldKeepSharedWsOpen(): boolean {
  return sharedWs.subscribers.size > 0 || sharedWs.surfaceActive;
}

function disconnectSharedWsIfUnused(): void {
  if (shouldKeepSharedWsOpen()) return;
  if (sharedWs.reconnectTimer !== undefined) {
    window.clearTimeout(sharedWs.reconnectTimer);
    sharedWs.reconnectTimer = undefined;
  }
  sharedWs.lastSentSurfaceJson = undefined;
  const active = sharedWs.socket;
  sharedWs.socket = undefined;
  sharedWs.connecting = false;
  active?.close();
}

function ensureSharedWsConnected(): void {
  if (typeof window === "undefined" || !shouldKeepSharedWsOpen()) return;
  if (sharedWs.socket !== undefined || sharedWs.connecting) return;
  if (sharedWs.reconnectTimer !== undefined) {
    window.clearTimeout(sharedWs.reconnectTimer);
    sharedWs.reconnectTimer = undefined;
  }
  sharedWs.connecting = true;
  void (async () => {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams();
    if (sharedWs.generation > 0) params.set("since", String(sharedWs.generation));
    if (sharedWs.useTicket) {
      try {
        const res = await fetch("/api/auth/ws-ticket", { method: "POST", credentials: "same-origin" });
        if (res.ok) {
          const data = await res.json() as { readonly ticket?: string };
          if (typeof data.ticket === "string" && data.ticket.length > 0) params.set("ticket", data.ticket);
        }
      } catch { /* retry without ticket */ }
    }
    sharedWs.connecting = false;
    if (!shouldKeepSharedWsOpen() || sharedWs.socket !== undefined) return;
    const qs = params.toString();
    let opened = false;
    const ws = new WebSocket(`${protocol}//${location.host}/api/application/ws${qs ? `?${qs}` : ""}`);
    sharedWs.socket = ws;
    ws.addEventListener("open", () => {
      opened = true;
      sharedWs.lastSentSurfaceJson = undefined;
      flushSurfaceStateToSocket(ws);
    });
    ws.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data)) as {
          readonly type?: string;
          readonly generation?: number;
          readonly resync?: boolean;
          readonly event?: { readonly kind?: string; readonly project?: string; readonly owner?: string };
        };
        if (typeof message.generation === "number") sharedWs.generation = message.generation;
        if (message.type === "resync" || (message.type === "ready" && message.resync === true)) {
          for (const subscriber of sharedWs.subscribers) subscriber.scheduleRefresh();
          return;
        }
        if (message.type === "change" && message.event?.kind) {
          const kind = message.event.kind;
          for (const subscriber of sharedWs.subscribers) {
            if (!subscriber.acceptedKinds.has(kind)) continue;
            if (subscriber.projectId !== undefined && message.event.project !== undefined && message.event.project !== subscriber.projectId) {
              continue;
            }
            if (subscriber.owner !== undefined && message.event.owner !== undefined && message.event.owner !== subscriber.owner) {
              continue;
            }
            subscriber.scheduleRefresh();
          }
        }
      } catch { /* ignore malformed frames */ }
    });
    ws.addEventListener("close", () => {
      if (sharedWs.socket === ws) sharedWs.socket = undefined;
      sharedWs.lastSentSurfaceJson = undefined;
      if (!shouldKeepSharedWsOpen()) return;
      if (!opened) sharedWs.useTicket = true;
      if (sharedWs.reconnectTimer === undefined) {
        sharedWs.reconnectTimer = window.setTimeout(() => {
          sharedWs.reconnectTimer = undefined;
          ensureSharedWsConnected();
        }, 2000);
      }
    });
    ws.addEventListener("error", () => {
      ws.close();
    });
  })();
}

/**
 * Publish this tab's live UI viewport state to `ApplicationHost`'s `SurfaceRegistry`
 * over the shared `/api/application/ws` connection. Automatically re-sent on reconnect
 * and cleaned up by the server when the tab closes.
 */
export function publishSurfaceState(state: StudioSurfaceStatePayload): void {
  if (typeof window === "undefined") return;
  const serialized = JSON.stringify({
    type: "surface.state",
    surfaceId: getTabSurfaceId(),
    route: state.route,
    ...(state.projectId === undefined ? {} : { projectId: state.projectId }),
    ...(state.mode === undefined ? {} : { mode: state.mode }),
    focused: state.focused,
    ...(state.focus === undefined ? {} : { focus: state.focus }),
  });
  sharedWs.surfaceActive = true;
  sharedWs.latestSurfaceJson = serialized;
  if (sharedWs.socket !== undefined && sharedWs.socket.readyState === WebSocket.OPEN) {
    flushSurfaceStateToSocket(sharedWs.socket);
  } else {
    ensureSharedWsConnected();
  }
}

export function subscribeApplicationEvents(
  onChange: () => void,
  options?: {
    readonly kinds?: ReadonlySet<string>;
    readonly projectId?: string;
    readonly owner?: string;
  },
): () => void {
  let closed = false;
  let debounceTimer: number | undefined;

  const subscriber: ApplicationEventSubscriber = {
    acceptedKinds: options?.kinds ?? refreshKinds,
    ...(options?.projectId === undefined ? {} : { projectId: options.projectId }),
    ...(options?.owner === undefined ? {} : { owner: options.owner }),
    scheduleRefresh: () => {
      if (closed || debounceTimer !== undefined) return;
      debounceTimer = window.setTimeout(() => {
        debounceTimer = undefined;
        if (!closed) onChange();
      }, 150);
    },
    dispose: () => {
      closed = true;
      if (debounceTimer !== undefined) {
        window.clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
    },
  };

  sharedWs.subscribers.add(subscriber);
  ensureSharedWsConnected();

  return () => {
    subscriber.dispose();
    sharedWs.subscribers.delete(subscriber);
    disconnectSharedWsIfUnused();
  };
}
