import type {
  AgentModelOption,
  ApplicationExecutionDefaults,
  ApplicationPreviewQuality,
  ApplicationPreviewTransport,
  ApplicationSettings,
  ApplicationSettingsPatch,
} from "@hypit/application";
import type { MediaAssetReference } from "@hypit/media/asset";
import type {
  ProjectMediaAssetEdit,
  ProjectMediaLibraryEdit,
  ProjectMediaLibrarySnapshot,
} from "@hypit/media/asset/service";
import type { LocalePreference } from "@hypit/project";

export type { ApplicationPreviewQuality, ApplicationPreviewTransport };
export type ApplicationTheme = "light" | "dark" | "system";
export type ApplicationLocale = LocalePreference;
export type WorkspaceMode = "canvas" | "timeline" | "comments";

export type ApplicationCapabilities = {
  readonly deployment: "local" | "remote";
  readonly localFilesystem: boolean;
};

export type RegisteredProject = {
  readonly id: string;
  readonly root: string;
  readonly name: string;
  readonly pinned: boolean;
  readonly lastOpenedAt?: string;
  readonly exists: boolean;
  readonly managed: boolean;
  readonly coverVersion?: string;
  readonly open: boolean;
  readonly leases: number;
  readonly sessions: readonly string[];
};

export type ExecutionEnvironmentSummary = {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly online?: boolean;
  readonly authStatus?: "connected" | "disconnected" | "needs-refresh" | "reconnect" | "unavailable";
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
  readonly execution: readonly ExecutionEnvironmentSummary[];
};

export class ApplicationApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly category?: string,
  ) {
    super(message);
    this.name = "ApplicationApiError";
  }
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

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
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
  const data = text.length > 0 ? JSON.parse(text) as T & { error?: string; message?: string; code?: string; category?: string } : undefined;
  if (!response.ok) {
    throw new ApplicationApiError(
      data?.error ?? data?.message ?? `Request failed (${response.status})`,
      response.status,
      typeof data?.code === "string" ? data.code : undefined,
      typeof data?.category === "string" ? data.category : undefined,
    );
  }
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

export function editProjectMediaLibrary(
  projectId: string,
  edit: ProjectMediaLibraryEdit,
): Promise<{ readonly state: "available" } & ProjectMediaLibrarySnapshot> {
  return fetchJson(`/api/projects/${encodeURIComponent(projectId)}/assets/library`, {
    method: "POST",
    body: JSON.stringify(edit),
  });
}

export function editProjectMediaAsset(
  projectId: string,
  edit: ProjectMediaAssetEdit,
): Promise<unknown> {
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

export function focusProductSession(handle: string): Promise<unknown> {
  return fetchJson<unknown>(`/api/application/sessions/${encodeURIComponent(handle)}/focus`, {
    method: "POST",
    body: JSON.stringify({}),
  });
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

/**
 * Starts OAuth sign-in while opening the browser tab synchronously within the user gesture so
 * Safari and strict popup blockers never silently swallow the authorization window.
 */
export async function launchAccountLoginInNewTab(options?: { readonly manual?: boolean }): Promise<{
  readonly attempt: ApplicationAccountPendingLogin;
  readonly account: ApplicationAccountProjection;
}> {
  const popup = typeof window !== "undefined" ? window.open("", "_blank") : null;
  try {
    const result = await beginAccountLogin(options);
    if (popup && !popup.closed) {
      try { popup.opener = null; } catch { /* ignore cross-context restrictions */ }
      popup.location.href = result.attempt.authorizationUrl;
    } else if (typeof window !== "undefined") {
      window.open(result.attempt.authorizationUrl, "_blank", "noopener,noreferrer");
    }
    return result;
  } catch (error) {
    if (popup && !popup.closed) popup.close();
    throw error;
  }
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

export function subscribeApplicationEvents(
  onChange: () => void,
  options?: {
    readonly kinds?: ReadonlySet<string>;
    readonly projectId?: string;
  },
): () => void {
  const acceptedKinds = options?.kinds ?? refreshKinds;
  const targetProjectId = options?.projectId;
  let closed = false;
  let socket: WebSocket | undefined;
  let generation = 0;
  let reconnectTimer: number | undefined;
  let debounceTimer: number | undefined;

  const scheduleRefresh = () => {
    if (closed || debounceTimer !== undefined) return;
    debounceTimer = window.setTimeout(() => {
      debounceTimer = undefined;
      if (!closed) onChange();
    }, 150);
  };

  let useTicket = false;
  const connect = async () => {
    if (closed) return;
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams();
    if (generation > 0) params.set("since", String(generation));
    if (useTicket) {
      try {
        const res = await fetch("/api/auth/ws-ticket", { method: "POST", credentials: "same-origin" });
        if (res.ok) {
          const data = await res.json() as { readonly ticket?: string };
          if (typeof data.ticket === "string" && data.ticket.length > 0) params.set("ticket", data.ticket);
        }
      } catch { /* retry without ticket */ }
    }
    if (closed) return;
    const qs = params.toString();
    let opened = false;
    const ws = new WebSocket(`${protocol}//${location.host}/api/application/ws${qs ? `?${qs}` : ""}`);
    socket = ws;
    ws.addEventListener("open", () => {
      opened = true;
    });
    ws.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data)) as {
          readonly type?: string;
          readonly generation?: number;
          readonly resync?: boolean;
          readonly event?: { readonly kind?: string; readonly project?: string };
        };
        if (typeof message.generation === "number") generation = message.generation;
        if (message.type === "resync" || (message.type === "ready" && message.resync === true)) {
          scheduleRefresh();
          return;
        }
        if (message.type === "change" && message.event?.kind && acceptedKinds.has(message.event.kind)) {
          if (targetProjectId !== undefined && message.event.project !== undefined && message.event.project !== targetProjectId) {
            return;
          }
          scheduleRefresh();
        }
      } catch { /* ignore malformed frames */ }
    });
    ws.addEventListener("close", () => {
      if (closed) return;
      if (!opened) useTicket = true;
      reconnectTimer = window.setTimeout(() => void connect(), 2000);
    });
    ws.addEventListener("error", () => {
      ws.close();
    });
  };

  void connect();
  return () => {
    closed = true;
    if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
    if (debounceTimer !== undefined) window.clearTimeout(debounceTimer);
    socket?.close();
  };
}
