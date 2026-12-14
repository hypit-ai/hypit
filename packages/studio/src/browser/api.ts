import type { LocalePreference } from "@hypit/project";
import type { FeedbackComment, FeedbackEdit } from "@hypit/project/comments";
import type {
  ProjectMediaAssetEdit,
  ProjectMediaLibraryEdit,
  ProjectMediaLibrarySnapshot,
} from "@hypit/media/asset/service";

export type ApplicationTheme = "light" | "dark" | "system";
export type ApplicationLocale = LocalePreference;
export type WorkspaceMode = "canvas" | "timeline" | "comments";

export type ApplicationCapabilities = {
  readonly deployment: "local" | "remote";
  readonly localFilesystem: boolean;
};

export type ApplicationPreviewQuality = "auto" | "full" | "half" | "quarter";
export type ApplicationPreviewTransport = "realtime" | "render-locked";

export type ApplicationSettings = {
  readonly defaultProjectsDir: string;
  readonly preferredPort: number;
  readonly theme: ApplicationTheme;
  readonly locale: ApplicationLocale;
  readonly idlePrerender: boolean;
  readonly previewQuality: ApplicationPreviewQuality;
  readonly previewTransport: ApplicationPreviewTransport;
  readonly registryUrl?: string;
};

export type RegisteredProject = {
  readonly id: string;
  readonly root: string;
  readonly name: string;
  readonly pinned: boolean;
  readonly lastOpenedAt?: string;
  readonly exists: boolean;
  readonly managed: boolean;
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

export type ApplicationProjection = {
  readonly capabilities: ApplicationCapabilities;
  readonly settings: ApplicationSettings;
  readonly account: ApplicationAccountProjection;
  readonly byok: readonly ApplicationByokOverride[];
  readonly projects: readonly RegisteredProject[];
  readonly execution: readonly ExecutionEnvironmentSummary[];
};

export class ApplicationApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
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
  const data = text.length > 0 ? JSON.parse(text) as T & { error?: string; message?: string; code?: string } : undefined;
  if (!response.ok) {
    throw new ApplicationApiError(
      data?.error ?? data?.message ?? `Request failed (${response.status})`,
      response.status,
      typeof data?.code === "string" ? data.code : undefined,
    );
  }
  return data as T;
}

export function fetchApplication(): Promise<ApplicationProjection> {
  return fetchJson<ApplicationProjection>("/api/application");
}

export function updateSettings(patch: Partial<ApplicationSettings>): Promise<ApplicationSettings> {
  return fetchJson<ApplicationSettings>("/api/application/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export type ApplicationForegroundLeasePayload =
  | { readonly leaseId: string; readonly release: true }
  | { readonly leaseId: string; readonly busy: boolean; readonly cooldownMs?: number; readonly releaseAuxiliary?: boolean };

export function updateApplicationForegroundLease(payload: ApplicationForegroundLeasePayload): void {
  void fetch("/api/application/foreground-lease", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hypit-surface": getTabSurfaceId(),
    },
    body: JSON.stringify(payload),
    keepalive: true,
  }).catch(() => undefined);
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

export function resolveCurrentProjectId(fallbackApiBase?: string): string {
  if (fallbackApiBase !== undefined) {
    const fromApi = /^\/api\/projects\/([^/]+)\//u.exec(fallbackApiBase);
    if (fromApi?.[1] !== undefined) return decodeURIComponent(fromApi[1]);
  }
  if (typeof window !== "undefined") {
    const fromRoute = /^\/projects\/([^/]+)/u.exec(window.location.pathname);
    if (fromRoute?.[1] !== undefined) return decodeURIComponent(fromRoute[1]);
  }
  throw new ApplicationApiError("No active Project route is selected.", 400, "missing-project");
}

export async function importProjectMediaFile(
  projectId: string,
  file: File,
  folder?: string | null,
): Promise<{ readonly reference: { readonly path: string } }> {
  const params = new URLSearchParams({ name: file.name });
  if (folder) params.set("folder", folder);
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/assets/import?${params.toString()}`, {
    method: "POST",
    headers: {
      "content-type": file.type || "application/octet-stream",
      "x-hypit-surface": getTabSurfaceId(),
    },
    body: file,
  });
  const text = await response.text();
  const data = text.length > 0
    ? JSON.parse(text) as { readonly reference?: { readonly path: string }; readonly error?: string; readonly message?: string; readonly code?: string }
    : undefined;
  if (!response.ok || data?.reference === undefined) {
    throw new ApplicationApiError(
      data?.error ?? data?.message ?? `Media import failed (${response.status})`,
      response.status,
      typeof data?.code === "string" ? data.code : undefined,
    );
  }
  return { reference: data.reference };
}

export function editProjectMediaLibrary(
  projectId: string,
  edit: ProjectMediaLibraryEdit,
): Promise<{ readonly state: "available" } & ProjectMediaLibrarySnapshot> {
  return fetchJson<{ readonly state: "available" } & ProjectMediaLibrarySnapshot>(
    `/api/projects/${encodeURIComponent(projectId)}/assets/library`,
    { method: "POST", body: JSON.stringify(edit) },
  );
}

export function editProjectMediaAsset(
  projectId: string,
  edit: ProjectMediaAssetEdit,
): Promise<unknown> {
  return fetchJson<unknown>(
    `/api/projects/${encodeURIComponent(projectId)}/assets/asset`,
    { method: "POST", body: JSON.stringify(edit) },
  );
}

export async function fetchProjectComments(
  projectId: string,
  input: { readonly document: string; readonly composition: string },
): Promise<readonly FeedbackComment[]> {
  const params = new URLSearchParams({
    document: input.document,
    composition: input.composition,
  });
  const data = await fetchJson<{ readonly comments: readonly FeedbackComment[] }>(
    `/api/projects/${encodeURIComponent(projectId)}/comments?${params.toString()}`,
  );
  return data.comments;
}

export async function editProjectComments(
  projectId: string,
  input: { readonly document: string; readonly composition: string; readonly edit: FeedbackEdit },
): Promise<readonly FeedbackComment[]> {
  const data = await fetchJson<{ readonly comments: readonly FeedbackComment[] }>(
    `/api/projects/${encodeURIComponent(projectId)}/comments`,
    { method: "POST", body: JSON.stringify(input) },
  );
  return data.comments;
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

export function refreshExecution(): Promise<unknown> {
  return fetchJson<unknown>("/api/application/execution/refresh", {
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

export function upsertByokOverride(input: ApplicationByokUpsertInput): Promise<ApplicationByokOverride> {
  if (input.id !== undefined) {
    return fetchJson<ApplicationByokOverride>(`/api/application/byok/${encodeURIComponent(input.id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }
  return fetchJson<ApplicationByokOverride>("/api/application/byok", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function removeByokOverride(id: string): Promise<void> {
  return fetchJson<void>(`/api/application/byok/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

const refreshKinds = new Set([
  "projects.changed",
  "settings.changed",
  "account.changed",
  "byok.changed",
  "execution.changed",
  "product.opened",
  "product.closed",
]);

export function subscribeApplicationEvents(
  onChange: () => void,
  options?: { readonly kinds?: ReadonlySet<string> },
): () => void {
  const acceptedKinds = options?.kinds ?? refreshKinds;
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

  const connect = () => {
    if (closed) return;
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const qs = generation > 0 ? `?since=${generation}` : "";
    const ws = new WebSocket(`${protocol}//${location.host}/api/application/ws${qs}`);
    socket = ws;
    ws.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data)) as {
          readonly type?: string;
          readonly generation?: number;
          readonly event?: { readonly kind?: string };
        };
        if (typeof message.generation === "number") generation = message.generation;
        if (message.type === "resync") {
          scheduleRefresh();
          return;
        }
        if (message.type === "change" && message.event?.kind && acceptedKinds.has(message.event.kind)) {
          scheduleRefresh();
        }
      } catch { /* ignore malformed frames */ }
    });
    ws.addEventListener("close", () => {
      if (closed) return;
      reconnectTimer = window.setTimeout(connect, 2000);
    });
    ws.addEventListener("error", () => {
      ws.close();
    });
  };

  connect();
  return () => {
    closed = true;
    if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
    if (debounceTimer !== undefined) window.clearTimeout(debounceTimer);
    socket?.close();
  };
}
