export type ApplicationTheme = "light" | "dark" | "system";
export type WorkspaceMode = "canvas" | "timeline" | "comments";

export type ApplicationCapabilities = {
  readonly deployment: "local" | "remote";
  readonly localFilesystem: boolean;
};

export type ApplicationSettings = {
  readonly defaultProjectsDir: string;
  readonly preferredPort: number;
  readonly theme: ApplicationTheme;
  readonly locale: string;
  readonly registryUrl?: string;
  readonly storageOrigin?: string;
};

export type RegisteredProject = {
  readonly id: string;
  readonly root: string;
  readonly name: string;
  readonly pinned: boolean;
  readonly lastOpenedAt?: string;
  readonly exists: boolean;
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

export type ApplicationProjection = {
  readonly capabilities: ApplicationCapabilities;
  readonly settings: ApplicationSettings;
  readonly projects: readonly RegisteredProject[];
  readonly execution: readonly ExecutionEnvironmentSummary[];
};

export type ProjectPackagesDetail = {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly standardLibrary: "default" | "none";
  readonly manifestPackages: readonly { readonly name: string; readonly catalog: readonly string[] }[];
  readonly packages: readonly string[];
  readonly catalog: readonly { readonly package: string; readonly id: string; readonly kind: string; readonly title: string }[];
  readonly canonicalFiles: { readonly timeline: boolean; readonly canvas: boolean; readonly comments: boolean };
};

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
  const data = text.length > 0 ? JSON.parse(text) as T & { error?: string; message?: string } : undefined;
  if (!response.ok) {
    throw new Error(data?.error ?? data?.message ?? `Request failed (${response.status})`);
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

export function createProject(input: { readonly name: string; readonly parentDir?: string; readonly root?: string }): Promise<RegisteredProject> {
  return fetchJson<RegisteredProject>("/api/application/projects/create", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export type HomeLibraryTemplate = {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly category?: string;
  readonly posterUrl?: string;
  readonly archiveUrl: string;
  readonly sha256?: string;
};

export async function fetchLibraryTemplates(): Promise<readonly HomeLibraryTemplate[]> {
  try {
    const data = await fetchJson<{ readonly templates?: readonly HomeLibraryTemplate[] }>("/api/library/catalog");
    return data.templates ?? [];
  } catch {
    return [];
  }
}

export function materializeTemplate(input: {
  readonly templateId?: string;
  readonly archiveUrl?: string;
  readonly name?: string;
  readonly parentDir?: string;
}): Promise<{ readonly id: string; readonly project: RegisteredProject; readonly ensuredPackages: readonly string[] }> {
  return fetchJson<{ readonly id: string; readonly project: RegisteredProject; readonly ensuredPackages: readonly string[] }>(
    "/api/application/templates/materialize",
    { method: "POST", body: JSON.stringify(input) },
  );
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

export function renameProjectManifest(projectId: string, name: string): Promise<{ readonly id: string; readonly name: string }> {
  return fetchJson<{ readonly id: string; readonly name: string }>(
    `/api/projects/${encodeURIComponent(projectId)}/manifest`,
    { method: "PATCH", body: JSON.stringify({ name }) },
  );
}

export function fetchProjectPackages(projectId: string): Promise<ProjectPackagesDetail> {
  return fetchJson<ProjectPackagesDetail>(`/api/projects/${encodeURIComponent(projectId)}/packages`);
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

const refreshKinds = new Set([
  "projects.changed",
  "settings.changed",
  "execution.changed",
  "product.opened",
  "product.closed",
]);

export function subscribeApplicationEvents(onChange: () => void): () => void {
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
        if (message.type === "change" && message.event?.kind && refreshKinds.has(message.event.kind)) {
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
