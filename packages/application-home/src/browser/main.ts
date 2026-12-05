import "@fontsource-variable/hanken-grotesk";
import type {
  ApplicationProjection,
  ApplicationTheme,
  RegisteredApplicationProject,
  SurfaceDescriptor,
} from "@hypit/application/projection";
import { curationPoster, hypitBrand, icon } from "./icons.js";
import {
  MOCK_CURATION,
  type CurationEntry,
  type CurationSection,
  type CurationUnit,
} from "./mock-curation.js";
import "./style.css";

type HypitShellBridge = {
  readonly shell: string;
  revealPath?(path: string): Promise<void>;
  openExternal?(url: string): Promise<void>;
};

declare global {
  interface Window {
    readonly __HYPIT_SHELL__?: HypitShellBridge;
  }
}

type DiscoveredDocument = {
  readonly owner: string;
  readonly product: string;
  readonly path: string;
  readonly title: string;
  readonly modifiedAt: string;
  readonly open: boolean;
  readonly surface?: SurfaceDescriptor;
};

type MediaCatalogEntry =
  | {
      readonly state: "available" | "missing";
      readonly reference: { readonly path: string };
      readonly mediaType: string;
      readonly adoptedAt: string;
      readonly displayName: string;
      readonly fileExtension?: string;
      readonly duration?: { readonly numerator: number; readonly denominator: number } | number;
      readonly picture?: { readonly codedWidth: number; readonly codedHeight: number };
      readonly audio: boolean;
      readonly diagnostic?: string;
    }
  | {
      readonly state: "invalid";
      readonly reference: { readonly path: string };
      readonly diagnostic: string;
    };

type ProjectHubDetail = {
  readonly id: string;
  readonly root: string;
  readonly name: string;
  readonly surface?: SurfaceDescriptor;
  readonly packages: readonly string[];
  readonly executionEnvironments: readonly string[];
  readonly documentIndex: readonly DiscoveredDocument[];
  readonly media: {
    readonly generation: number;
    readonly entries?: readonly MediaCatalogEntry[];
  };
};

type Route =
  | { readonly kind: "new-tab"; readonly highlightProject?: string }
  | { readonly kind: "project"; readonly projectId: string }
  | { readonly kind: "settings" };

type CreateProjectStartMode = "hub" | "nle" | "canvas";

const themeStorageKey = "hypit:theme";
const localeStorageKey = "hypit:nle:locale";
const selectedRoot = document.querySelector<HTMLElement>("#application-home");
if (selectedRoot === null) throw new Error("Application Home root is unavailable.");
const root: HTMLElement = selectedRoot;

let themePreference: ApplicationTheme = readInitialTheme();
let localePreference: string = readInitialLocale();
let projection: ApplicationProjection | undefined;
let activeProjectDetail: ProjectHubDetail | undefined;
let projectDetailError = "";
let searchQuery = "";
let discoverFilter: "all" | CurationUnit = "all";
let hubTab: "all" | "nle" | "canvas" | "media" | "packages" = "all";
let authRequired = false;
let wsConnected = false;
let lastGeneration = 0;
let pending = false;
let toastText = "";
let toastTimer: ReturnType<typeof setTimeout> | undefined;

// Modals
let createProjectModalOpen = false;
let createProjectName = "";
let createProjectParent = "";
let createProjectStart: CreateProjectStartMode = "hub";

let openPathModalOpen = false;
let openPathInput = "";
let openPathInitialize = false;

let createDocModalKind: "nle" | "canvas" | undefined;
let createDocName = "";

let settingsDirDraft = "";
let doctorFindings = new Map<string, readonly { readonly severity: string; readonly code: string; readonly message: string }[]>();
let doctorPendingEnv: string | undefined;

const colorSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");

function isEnglish(): boolean {
  return /^en(?:-|$)/i.test(localePreference);
}

function t(zh: string, en: string): string {
  return isEnglish() ? en : zh;
}

function readInitialTheme(): ApplicationTheme {
  try {
    const stored = localStorage.getItem(themeStorageKey);
    if (stored === "dark" || stored === "light") return stored;
  } catch { /* Ignore storage access issues. */ }
  return "system";
}

function readInitialLocale(): string {
  try {
    const stored = localStorage.getItem(localeStorageKey);
    if (stored === "en" || stored === "zh-CN") return stored;
  } catch { /* Ignore. */ }
  return document.documentElement.lang || "zh-CN";
}

function effectiveTheme(): "light" | "dark" {
  if (themePreference === "light" || themePreference === "dark") return themePreference;
  return colorSchemeQuery.matches ? "dark" : "light";
}

function applyAppearance(): void {
  const resolved = effectiveTheme();
  document.documentElement.dataset.theme = resolved;
  document.documentElement.lang = localePreference;
  try {
    localStorage.setItem(themeStorageKey, resolved);
    localStorage.setItem(localeStorageKey, localePreference);
  } catch { /* Ignore. */ }
}

applyAppearance();
colorSchemeQuery.addEventListener("change", () => {
  if (themePreference === "system") {
    applyAppearance();
    render();
  }
});

window.addEventListener("storage", (event) => {
  if (event.key === themeStorageKey && (event.newValue === "light" || event.newValue === "dark")) {
    themePreference = event.newValue;
    applyAppearance();
    render();
  }
  if (event.key === localeStorageKey && (event.newValue === "zh-CN" || event.newValue === "en")) {
    localePreference = event.newValue;
    applyAppearance();
    render();
  }
});

function shellBridge(): HypitShellBridge | undefined {
  return window.__HYPIT_SHELL__;
}

function parseRoute(): Route {
  const path = location.pathname.replace(/\/+$/u, "") || "/new-tab";
  if (path === "/settings") return { kind: "settings" };
  const match = /^\/projects\/([^/]+)$/u.exec(path);
  if (match !== null) return { kind: "project", projectId: decodeURIComponent(match[1]!) };
  const params = new URLSearchParams(location.search);
  const highlight = params.get("project")?.trim() || undefined;
  return { kind: "new-tab", ...(highlight === undefined ? {} : { highlightProject: highlight }) };
}

function navigate(path: string): void {
  if (location.pathname + location.search !== path) {
    history.pushState(null, "", path);
  }
  createDocModalKind = undefined;
  createProjectModalOpen = false;
  openPathModalOpen = false;
  hubTab = "all";
  void syncRouteData();
}

function showToast(text: string): void {
  toastText = text;
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  if (text.length > 0) {
    toastTimer = setTimeout(() => {
      toastText = "";
      render();
    }, 3400);
  }
  render();
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function api<Value>(path: string, init?: RequestInit): Promise<Value> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body === undefined ? {} : { "content-type": "application/json" }),
      ...init?.headers,
    },
  });
  if (response.status === 401) {
    authRequired = true;
    render();
    throw new ApiError(t("需要授权连接本地服务。", "Authorization is required to connect to the local Engine."), 401);
  }
  if (!response.ok) {
    const failure = await response.json().catch(() => ({ error: response.statusText })) as { error?: string };
    throw new ApiError(failure.error ?? `HTTP ${response.status}`, response.status);
  }
  authRequired = false;
  if (response.status === 204) return undefined as Value;
  return await response.json() as Value;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return t("刚刚", "Just now");
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (diffSec < 60) return t("刚刚", "Just now");
  if (diffSec < 3600) return t(`${Math.floor(diffSec / 60)} 分钟前`, `${Math.floor(diffSec / 60)}m ago`);
  if (diffSec < 86400) return t(`${Math.floor(diffSec / 3600)} 小时前`, `${Math.floor(diffSec / 3600)}h ago`);
  if (diffSec < 86400 * 7) return t(`${Math.floor(diffSec / 86400)} 天前`, `${Math.floor(diffSec / 86400)}d ago`);
  return new Date(time).toLocaleDateString(isEnglish() ? "en-US" : "zh-CN", { month: "2-digit", day: "2-digit" });
}

function shortenPath(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/u).filter(Boolean);
  if (parts.length <= 3) return fullPath;
  return `…/${parts.slice(-2).join("/")}`;
}

function projectMonogramText(name: string): string {
  const clean = name.trim();
  if (clean.length === 0) return "H";
  const words = clean.split(/[\s_-]+/u).filter(Boolean);
  if (words.length >= 2 && /^[A-Za-z0-9]/u.test(words[0]!) && /^[A-Za-z0-9]/u.test(words[1]!)) {
    return `${words[0]![0]!}${words[1]![0]!}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

function formatDuration(value: { readonly numerator: number; readonly denominator: number } | number | undefined): string {
  if (value === undefined) return "";
  const seconds = typeof value === "number"
    ? value
    : value.denominator > 0 ? value.numerator / value.denominator : 0;
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function projectById(id: string): RegisteredApplicationProject | undefined {
  return projection?.projects.find((entry) => entry.id === id);
}

function encodeDocumentRoute(projectId: string, product: string, docPath: string): string {
  const encodedDoc = docPath.split("/").map((part) => encodeURIComponent(part)).join("/");
  return `/projects/${encodeURIComponent(projectId)}/${encodeURIComponent(product)}/${encodedDoc}/`;
}

function productShortLabel(product: string): string {
  if (product.includes("nle")) return t("时间线", "Timeline");
  if (product.includes("canvas")) return t("画布", "Canvas");
  return product;
}

function unitLabel(unit: CurationUnit): string {
  if (unit === "template") return t("模板", "Template");
  if (unit === "component") return t("组件", "Component");
  return t("媒体", "Media");
}

function authStatusLabel(status?: string): string {
  switch (status) {
    case "connected": return t("已登录", "Connected");
    case "disconnected": return t("未登录", "Signed out");
    case "needs-refresh": return t("待刷新", "Refresh needed");
    case "reconnect": return t("需重新登录", "Reconnect required");
    default: return t("就绪", "Ready");
  }
}

async function refreshApplication(): Promise<void> {
  try {
    projection = await api<ApplicationProjection>("/api/application");
    themePreference = projection.settings.theme ?? themePreference;
    localePreference = projection.settings.locale || localePreference;
    applyAppearance();
    if (settingsDirDraft.length === 0) settingsDirDraft = projection.settings.defaultProjectsDir;
    if (createProjectParent.length === 0) createProjectParent = projection.settings.defaultProjectsDir;
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }
  render();
}

async function refreshProjectDetail(projectId: string): Promise<void> {
  projectDetailError = "";
  try {
    activeProjectDetail = await api<ProjectHubDetail>(`/api/application/projects/${encodeURIComponent(projectId)}`);
  } catch (error) {
    activeProjectDetail = undefined;
    projectDetailError = error instanceof Error ? error.message : String(error);
  }
  render();
}

async function syncRouteData(): Promise<void> {
  const route = parseRoute();
  await refreshApplication();
  if (route.kind === "project") {
    await refreshProjectDetail(route.projectId);
  } else {
    activeProjectDetail = undefined;
    projectDetailError = "";
  }
  render();
}

// ============================================================================
// WebSocket Realtime Sync (/api/application/ws) with Exponential Backoff Resync
// ============================================================================
let wsRetryMs = 500;
let wsReconnectTimer: ReturnType<typeof setTimeout> | undefined;
let wsRefreshTimer: ReturnType<typeof setTimeout> | undefined;

const refreshableEventKinds = new Set([
  "projects.changed",
  "settings.changed",
  "execution.changed",
  "product.opened",
  "product.closed",
]);

function scheduleRealtimeRefresh(): void {
  if (wsRefreshTimer !== undefined) return;
  wsRefreshTimer = setTimeout(() => {
    wsRefreshTimer = undefined;
    void refreshApplication();
  }, 150);
}

function connectRealtime(): void {
  if (location.protocol !== "http:" && location.protocol !== "https:") return;
  const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
  const query = lastGeneration > 0 ? `?since=${lastGeneration}` : "";
  const socket = new WebSocket(`${wsProto}//${location.host}/api/application/ws${query}`);

  socket.addEventListener("open", () => {
    wsConnected = true;
    wsRetryMs = 500;
    render();
  });

  socket.addEventListener("message", (event) => {
    try {
      const msg = JSON.parse(String(event.data)) as {
        readonly type?: string;
        readonly generation?: number;
        readonly resync?: boolean;
        readonly event?: { readonly kind?: string };
      };
      if (typeof msg.generation === "number") lastGeneration = Math.max(lastGeneration, msg.generation);
      if (msg.type === "ready" && msg.resync === true) {
        scheduleRealtimeRefresh();
      } else if (msg.type === "change" && typeof msg.event?.kind === "string" && refreshableEventKinds.has(msg.event.kind)) {
        scheduleRealtimeRefresh();
      }
    } catch { /* Ignore malformed frames. */ }
  });

  socket.addEventListener("close", () => {
    wsConnected = false;
    render();
    if (wsReconnectTimer !== undefined) clearTimeout(wsReconnectTimer);
    wsReconnectTimer = setTimeout(() => {
      wsRetryMs = Math.min(wsRetryMs * 1.8, 10_000);
      connectRealtime();
    }, wsRetryMs);
  });
}

// ============================================================================
// Host Actions
// ============================================================================
async function persistTheme(next: ApplicationTheme): Promise<void> {
  themePreference = next;
  applyAppearance();
  render();
  try {
    await api("/api/application/settings", {
      method: "PATCH",
      body: JSON.stringify({ theme: next }),
    });
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  }
}

async function persistLocale(next: string): Promise<void> {
  localePreference = next;
  applyAppearance();
  render();
  try {
    await api("/api/application/settings", {
      method: "PATCH",
      body: JSON.stringify({ locale: next }),
    });
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  }
}

async function submitCreateProject(): Promise<void> {
  const name = createProjectName.trim();
  if (!name) return;
  pending = true;
  render();
  try {
    const created = await api<RegisteredApplicationProject>("/api/application/projects/create", {
      method: "POST",
      body: JSON.stringify({
        name,
        ...(createProjectParent.trim() ? { parentDir: createProjectParent.trim() } : {}),
      }),
    });
    const mode = createProjectStart;
    createProjectName = "";
    createProjectModalOpen = false;
    await refreshApplication();

    if (mode === "nle" || mode === "canvas") {
      const doc = await api<{ readonly route: string }>(
        `/api/application/projects/${encodeURIComponent(created.id)}/documents`,
        {
          method: "POST",
          body: JSON.stringify({
            product: mode,
            name: mode === "nle" ? t("主剪辑", "Main Edit") : t("主画布", "Main Canvas"),
          }),
        },
      );
      window.open(doc.route, "_blank", "noopener");
    }
    navigate(`/projects/${encodeURIComponent(created.id)}`);
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    pending = false;
    render();
  }
}

async function submitOpenPath(): Promise<void> {
  const pathValue = openPathInput.trim();
  if (!pathValue) return;
  pending = true;
  render();
  try {
    const endpoint = openPathInitialize
      ? "/api/application/projects/initialize"
      : "/api/application/projects/register";
    const registered = await api<RegisteredApplicationProject>(endpoint, {
      method: "POST",
      body: JSON.stringify({ root: pathValue }),
    });
    openPathInput = "";
    openPathInitialize = false;
    openPathModalOpen = false;
    await refreshApplication();
    navigate(`/projects/${encodeURIComponent(registered.id)}`);
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    pending = false;
    render();
  }
}

async function submitCreateDocument(projectId: string, product: "nle" | "canvas", name: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) return;
  pending = true;
  render();
  try {
    const created = await api<{ readonly route: string }>(
      `/api/application/projects/${encodeURIComponent(projectId)}/documents`,
      { method: "POST", body: JSON.stringify({ product, name: trimmed }) },
    );
    createDocName = "";
    createDocModalKind = undefined;
    window.open(created.route, "_blank", "noopener");
    await refreshProjectDetail(projectId);
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    pending = false;
    render();
  }
}

async function togglePin(project: RegisteredApplicationProject): Promise<void> {
  try {
    await api(`/api/application/projects/${encodeURIComponent(project.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ pinned: !project.pinned }),
    });
    await refreshApplication();
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  }
}

async function removeProject(project: RegisteredApplicationProject): Promise<void> {
  try {
    await api(`/api/application/projects/${encodeURIComponent(project.id)}`, { method: "DELETE" });
    await refreshApplication();
    showToast(t(`已从列表移除「${project.name}」`, `Removed "${project.name}" from list`));
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  }
}

async function closeSession(handle: string): Promise<void> {
  try {
    await api(`/api/application/sessions/${encodeURIComponent(handle)}`, { method: "DELETE" });
    await syncRouteData();
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  }
}

async function saveSettingsDir(): Promise<void> {
  const dir = settingsDirDraft.trim();
  if (!dir) return;
  pending = true;
  render();
  try {
    const updated = await api<ApplicationProjection["settings"]>("/api/application/settings", {
      method: "PATCH",
      body: JSON.stringify({ defaultProjectsDir: dir }),
    });
    settingsDirDraft = updated.defaultProjectsDir;
    await refreshApplication();
    showToast(t("已保存默认项目目录", "Saved default projects directory"));
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    pending = false;
    render();
  }
}

async function refreshExecutionStatus(): Promise<void> {
  pending = true;
  render();
  try {
    await api("/api/application/execution/refresh", { method: "POST" });
    await refreshApplication();
    showToast(t("已刷新执行环境状态", "Refreshed Execution status"));
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    pending = false;
    render();
  }
}

async function runDoctor(envId: string): Promise<void> {
  doctorPendingEnv = envId;
  render();
  try {
    const result = await api<{ readonly findings: readonly { readonly severity: string; readonly code: string; readonly message: string }[] }>(
      `/api/application/execution/${encodeURIComponent(envId)}/doctor`,
    );
    doctorFindings.set(envId, result.findings);
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
  } finally {
    doctorPendingEnv = undefined;
    render();
  }
}

// ============================================================================
// Views
// ============================================================================
function renderTopbar(route: Route): HTMLElement {
  const bar = el("header", "topbar");
  const left = el("div", "topbar-left");

  const brand = el("button", "brand-btn");
  brand.type = "button";
  brand.append(hypitBrand());
  brand.addEventListener("click", () => navigate("/new-tab"));
  left.append(brand);

  if (route.kind === "project") {
    const title = activeProjectDetail?.name ?? projectById(route.projectId)?.name ?? route.projectId;
    const sep = el("span", "crumb-sep");
    sep.append(icon("chevronRight", 13));
    left.append(sep, el("span", "crumb-current", title));
  } else if (route.kind === "settings") {
    const sep = el("span", "crumb-sep");
    sep.append(icon("chevronRight", 13));
    left.append(sep, el("span", "crumb-current", t("设置", "Settings")));
  }

  const right = el("div", "topbar-right");
  if (route.kind === "new-tab") {
    const search = el("div", "search-box");
    search.append(icon("search", 13));
    const input = el("input");
    input.id = "hypit-search-input";
    input.type = "search";
    input.placeholder = t("搜索项目、模板或组件…", "Search projects, templates…");
    input.value = searchQuery;
    input.addEventListener("input", () => {
      searchQuery = input.value;
      render();
      const refocused = document.querySelector<HTMLInputElement>("#hypit-search-input");
      if (refocused) {
        refocused.focus();
        refocused.setSelectionRange(searchQuery.length, searchQuery.length);
      }
    });
    search.append(input, el("span", "search-kbd", "⌘K"));
    right.append(search);
  }

  const resolvedTheme = effectiveTheme();
  const themeBtn = el("button", "icon-btn");
  themeBtn.type = "button";
  themeBtn.title = resolvedTheme === "dark" ? t("切换到浅色外观", "Switch to light mode") : t("切换到深色外观", "Switch to dark mode");
  themeBtn.append(icon(resolvedTheme === "dark" ? "sun" : "moon", 15));
  themeBtn.addEventListener("click", () => void persistTheme(resolvedTheme === "dark" ? "light" : "dark"));

  const needsExecAttention = (projection?.execution ?? []).some(
    (env) => env.authStatus === "disconnected" || env.authStatus === "reconnect",
  );
  const settingsBtn = el("button", `icon-btn${route.kind === "settings" ? " active" : ""}`);
  settingsBtn.type = "button";
  settingsBtn.title = t("设置", "Settings");
  settingsBtn.append(icon("settings", 15));
  if (needsExecAttention) settingsBtn.append(el("span", "icon-dot"));
  settingsBtn.addEventListener("click", () => navigate(route.kind === "settings" ? "/new-tab" : "/settings"));

  right.append(themeBtn, settingsBtn);
  bar.append(left, right);
  return bar;
}

function curationMatches(entry: CurationEntry, query: string): boolean {
  if (discoverFilter !== "all" && entry.unit !== discoverFilter) return false;
  if (query.length === 0) return true;
  return `${entry.title} ${entry.titleEn} ${entry.description} ${entry.descriptionEn} ${unitLabel(entry.unit)} ${entry.spec}`
    .toLowerCase()
    .includes(query);
}

function renderCurationItem(entry: CurationEntry): HTMLElement {
  const item = el("article", "curation-item");
  const titleText = t(entry.title, entry.titleEn);
  const descText = t(entry.description, entry.descriptionEn);
  const actionText = t(entry.action, entry.actionEn);

  const frame = el("div", "curation-frame");
  frame.append(curationPoster(entry.poster), el("span", "curation-spec", entry.spec));

  const overlay = el("div", "curation-overlay");
  const cta = el("button", `curation-cta${entry.unit === "template" ? " primary" : ""}`, actionText);
  cta.type = "button";
  cta.addEventListener("click", (e) => {
    e.stopPropagation();
    if (entry.unit === "template") {
      createProjectName = titleText;
      createProjectStart = "hub";
      createProjectModalOpen = true;
      render();
      document.querySelector<HTMLInputElement>("#create-project-name")?.select();
    } else {
      showToast(t(`进入项目后即可使用「${titleText}」（策展预览）`, `Open a project to acquire "${titleText}" (curation preview)`));
    }
  });
  overlay.append(cta);
  frame.append(overlay);
  frame.addEventListener("click", () => cta.click());

  const caption = el("div", "curation-caption");
  const top = el("div", "curation-caption-top");
  top.append(
    el("h4", "curation-title", titleText),
    el("span", "chip", unitLabel(entry.unit)),
  );
  const meta = el("div", "curation-meta-line");
  meta.append(
    el("span", "curation-desc", descText),
    el("span", `source-tag ${entry.source}`, entry.source === "official" ? t("官方", "Official") : t("社区", "Community")),
  );
  caption.append(top, meta);

  item.append(frame, caption);
  return item;
}

function renderCurationSection(section: CurationSection, query: string): HTMLElement | undefined {
  const entries = section.entries.filter((entry) => curationMatches(entry, query));
  if (entries.length === 0) return undefined;

  const block = el("section", "curation-section");
  const head = el("div", "curation-section-head");
  const copy = el("div", "curation-section-copy");
  copy.append(
    el("h3", undefined, t(section.title, section.titleEn)),
    el("p", undefined, t(section.subtitle, section.subtitleEn)),
  );
  head.append(copy);

  const grid = el("div", "curation-grid");
  for (const entry of entries) grid.append(renderCurationItem(entry));
  block.append(head, grid);
  return block;
}

function renderDiscover(query: string): HTMLElement {
  const discover = el("section", "discover");
  const header = el("div", "discover-header");
  const heading = el("div", "discover-heading");
  heading.append(
    el("h2", undefined, t("发现", "Discover")),
    el("span", "discover-note", t("由 Hypit 策展 · 浏览不安装", "Curated by Hypit · Browse without installing")),
  );

  const filterSeg = el("div", "segmented");
  for (const [id, label] of [
    ["all", t("全部", "All")],
    ["template", t("模板", "Templates")],
    ["component", t("组件", "Components")],
    ["media", t("媒体", "Media")],
  ] as const) {
    const btn = el("button", discoverFilter === id ? "active" : undefined, label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      discoverFilter = id;
      render();
    });
    filterSeg.append(btn);
  }
  header.append(heading, filterSeg);
  discover.append(header);

  let count = 0;
  for (const section of MOCK_CURATION) {
    const block = renderCurationSection(section, query);
    if (block === undefined) continue;
    count += section.entries.filter((entry) => curationMatches(entry, query)).length;
    discover.append(block);
  }

  if (count === 0) {
    const empty = el("div", "empty-state");
    empty.append(
      el("h3", undefined, t("没有匹配的发现", "No matching items")),
      el("p", undefined, t(`未找到包含「${searchQuery}」的模板、组件或媒体。`, `Nothing matched "${searchQuery}".`)),
    );
    discover.append(empty);
  }
  return discover;
}

function renderNewTab(highlightProject?: string): HTMLElement {
  const page = el("div", "page");
  const allProjects = projection?.projects ?? [];

  if (highlightProject !== undefined) {
    const matched = allProjects.find((p) => p.id === highlightProject || p.root === highlightProject);
    if (matched !== undefined) {
      const banner = el("div", "context-banner");
      const copy = el("div", "context-banner-copy");
      copy.append(
        el("strong", undefined, `${t("当前工作区", "Active workspace")} · ${matched.name}`),
        el("span", undefined, matched.root),
      );
      const enter = el("button", "btn primary compact", t("打开项目", "Open project"));
      enter.type = "button";
      enter.addEventListener("click", () => navigate(`/projects/${encodeURIComponent(matched.id)}`));
      banner.append(copy, enter);
      page.append(banner);
    }
  }

  // Compact Studio Workspace Header + 3 refined start actions
  const header = el("section", "workspace-header");
  const heading = el("div", "workspace-heading");
  heading.append(
    el("h1", undefined, t("继续创作", "Workspace")),
    el("p", undefined, t("本地项目与 Hypit 策展模板", "Local projects and curated templates")),
  );
  const actions = el("div", "workspace-actions");

  const openBtn = el("button", "btn secondary");
  openBtn.type = "button";
  openBtn.append(icon("folder", 14), el("span", undefined, t("打开路径", "Open path")));
  openBtn.addEventListener("click", () => {
    openPathModalOpen = true;
    openPathInput = "";
    openPathInitialize = false;
    render();
    document.querySelector<HTMLInputElement>("#open-project-path")?.focus();
  });

  const tplBtn = el("button", "btn ghost");
  tplBtn.type = "button";
  tplBtn.append(icon("sparkles", 14), el("span", undefined, t("从模板开始", "Templates")));
  tplBtn.addEventListener("click", () => {
    discoverFilter = "template";
    render();
    document.querySelector(".discover")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  const createBtn = el("button", "btn primary");
  createBtn.type = "button";
  createBtn.append(icon("plus", 14), el("span", undefined, t("新建项目", "New project")));
  createBtn.addEventListener("click", () => {
    createProjectModalOpen = true;
    createProjectStart = "hub";
    render();
    document.querySelector<HTMLInputElement>("#create-project-name")?.focus();
  });

  actions.append(tplBtn, openBtn, createBtn);
  header.append(heading, actions);
  page.append(header);

  // Active editing sessions (slim live strip when non-empty)
  const sessions = projection?.sessions ?? [];
  if (sessions.length > 0) {
    const strip = el("div", "active-strip");
    strip.append(el("span", "active-strip-label", t("正在编辑", "Active")));
    for (const session of sessions) {
      const pill = el("div", "active-pill");
      const link = el("a");
      link.href = session.route ?? `/sessions/${encodeURIComponent(session.handle)}/`;
      link.target = "_blank";
      link.rel = "noopener";
      const projectName = projectById(session.project)?.name ?? session.project;
      link.append(
        el("span", "live-dot"),
        el("strong", undefined, session.document?.split("/").at(-1) ?? projectName),
        el("span", "pill-meta", `${projectName} · ${productShortLabel(session.product)}`),
      );
      const closeBtn = el("button", "icon-btn");
      closeBtn.type = "button";
      closeBtn.title = t("关闭会话", "Close session");
      closeBtn.style.width = "20px";
      closeBtn.style.height = "20px";
      closeBtn.append(icon("x", 11));
      closeBtn.addEventListener("click", () => void closeSession(session.handle));
      pill.append(link, closeBtn);
      strip.append(pill);
    }
    page.append(strip);
  }

  // Recent Projects
  const query = searchQuery.trim().toLowerCase();
  const filtered = query.length === 0
    ? allProjects
    : allProjects.filter((p) => p.name.toLowerCase().includes(query) || p.root.toLowerCase().includes(query));

  const projectSection = el("section", "section-block");
  const bar = el("div", "section-bar");
  const barLeft = el("div", "section-bar-left");
  barLeft.append(el("h2", "section-title", t("最近项目", "Recent Projects")), el("span", "section-count", String(filtered.length)));
  const refreshBtn = el("button", "icon-btn");
  refreshBtn.type = "button";
  refreshBtn.title = t("刷新项目列表", "Refresh projects");
  refreshBtn.append(icon("refresh", 14));
  refreshBtn.addEventListener("click", () => void refreshApplication());
  bar.append(barLeft, refreshBtn);
  projectSection.append(bar);

  if (allProjects.length === 0) {
    const empty = el("div", "empty-state");
    const emptyIco = el("div", "empty-icon");
    emptyIco.append(icon("film", 18));
    empty.append(
      emptyIco,
      el("h3", undefined, t("还没有本地项目", "No local projects yet")),
      el("p", undefined, t("新建一个空白项目，或用 hypit open 打开任意已有目录。", "Create a blank project, or open an existing directory with hypit open.")),
    );
    const emptyActions = el("div", "empty-actions");
    const cBtn = el("button", "btn primary", t("新建项目", "New project"));
    cBtn.type = "button";
    cBtn.addEventListener("click", () => {
      createProjectModalOpen = true;
      render();
      document.querySelector<HTMLInputElement>("#create-project-name")?.focus();
    });
    emptyActions.append(cBtn);
    empty.append(emptyActions);
    projectSection.append(empty);
  } else if (filtered.length === 0) {
    const empty = el("div", "empty-state");
    empty.append(
      el("h3", undefined, t("没有匹配的项目", "No matching projects")),
      el("p", undefined, t(`未找到包含「${searchQuery}」的项目。`, `No project matched "${searchQuery}".`)),
    );
    projectSection.append(empty);
  } else {
    const grid = el("div", "project-grid");
    for (const project of filtered) {
      const card = el("article", `project-card${project.exists ? "" : " missing"}`);
      const mainBtn = el("button", "project-card-main");
      mainBtn.type = "button";
      mainBtn.disabled = !project.exists;

      const monogram = el(
        "span",
        `project-monogram${project.pinned ? " tone-rose" : ""}${project.open ? " live" : ""}`,
        projectMonogramText(project.name),
      );
      const meta = el("div", "project-meta");
      const titleLine = el("div", "project-title-line");
      titleLine.append(el("strong", undefined, project.name));
      if (!project.exists) titleLine.append(el("span", "chip warn", t("目录缺失", "Missing")));
      meta.append(
        titleLine,
        el("span", "project-sub", `${formatRelativeTime(project.lastOpenedAt)} · ${shortenPath(project.root)}`),
      );
      mainBtn.append(monogram, meta);
      mainBtn.addEventListener("click", () => navigate(`/projects/${encodeURIComponent(project.id)}`));

      const hoverActions = el("div", `card-hover-actions${project.pinned ? " always" : ""}`);
      const pinBtn = el("button", `icon-btn${project.pinned ? " active" : ""}`);
      pinBtn.type = "button";
      pinBtn.title = project.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin");
      pinBtn.append(icon("pin", 13));
      pinBtn.addEventListener("click", () => void togglePin(project));
      hoverActions.append(pinBtn);

      if (!project.open) {
        const delBtn = el("button", "icon-btn hover-only");
        delBtn.type = "button";
        delBtn.title = t("从列表移除（不删本地文件）", "Remove from list (keeps files on disk)");
        delBtn.append(icon("trash", 13));
        delBtn.addEventListener("click", () => void removeProject(project));
        hoverActions.append(delBtn);
      }

      card.append(mainBtn, hoverActions);
      grid.append(card);
    }
    projectSection.append(grid);
  }

  page.append(projectSection, renderDiscover(query));
  return page;
}

function renderProjectHub(projectId: string): HTMLElement {
  const page = el("div", "page");
  const summary = projectById(projectId);
  const title = activeProjectDetail?.name ?? summary?.name ?? projectId;
  const projectPath = activeProjectDetail?.root ?? summary?.root ?? "";

  const header = el("div", "hub-header");
  const titleBlock = el("div", "hub-title-block");
  titleBlock.append(el("h1", undefined, title));
  if (projectPath) {
    const pathRow = el("div", "hub-path-row");
    pathRow.append(el("span", "hub-path-text", projectPath));
    const copyBtn = el("button", "icon-btn");
    copyBtn.type = "button";
    copyBtn.title = t("复制路径", "Copy path");
    copyBtn.style.width = "22px";
    copyBtn.style.height = "22px";
    copyBtn.append(icon("copy", 12));
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard?.writeText(projectPath).then(() => showToast(t("已复制项目路径", "Copied project path")));
    });
    pathRow.append(copyBtn);

    const bridge = shellBridge();
    if (bridge?.revealPath) {
      const revealBtn = el("button", "icon-btn");
      revealBtn.type = "button";
      revealBtn.title = t("在访达中显示", "Reveal in Finder");
      revealBtn.style.width = "22px";
      revealBtn.style.height = "22px";
      revealBtn.append(icon("external", 12));
      revealBtn.addEventListener("click", () => void bridge.revealPath?.(projectPath));
      pathRow.append(revealBtn);
    }
    titleBlock.append(pathRow);
  }

  const actions = el("div", "hub-actions");
  const newCanvas = el("button", "btn secondary");
  newCanvas.type = "button";
  newCanvas.append(icon("plus", 14), el("span", undefined, t("新建画布", "New Canvas")));
  newCanvas.addEventListener("click", () => {
    createDocModalKind = "canvas";
    createDocName = "";
    render();
    document.querySelector<HTMLInputElement>("#create-doc-name")?.focus();
  });

  const newNle = el("button", "btn primary");
  newNle.type = "button";
  newNle.append(icon("plus", 14), el("span", undefined, t("新建时间线", "New Timeline")));
  newNle.addEventListener("click", () => {
    createDocModalKind = "nle";
    createDocName = "";
    render();
    document.querySelector<HTMLInputElement>("#create-doc-name")?.focus();
  });

  actions.append(newCanvas, newNle);
  header.append(titleBlock, actions);
  page.append(header);

  if (projectDetailError) {
    const empty = el("div", "empty-state");
    empty.append(el("h3", undefined, t("无法打开该项目", "Unable to open project")), el("p", undefined, projectDetailError));
    page.append(empty);
    return page;
  }

  const allDocs = activeProjectDetail?.documentIndex ?? [];
  const mediaEntries = activeProjectDetail?.media.entries ?? [];
  const packages = activeProjectDetail?.packages ?? [];

  const toolbar = el("div", "hub-toolbar");
  const seg = el("div", "segmented");
  for (const [id, label] of [
    ["all", `${t("文档", "Documents")} (${allDocs.length})`],
    ["nle", t("时间线", "Timelines")],
    ["canvas", t("画布", "Canvases")],
    ["media", `${t("素材", "Media")} (${mediaEntries.length})`],
    ["packages", `${t("组件包", "Packages")} (${packages.length})`],
  ] as const) {
    const btn = el("button", hubTab === id ? "active" : undefined, label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      hubTab = id;
      render();
    });
    seg.append(btn);
  }
  const refreshBtn = el("button", "icon-btn");
  refreshBtn.type = "button";
  refreshBtn.title = t("刷新项目", "Refresh project");
  refreshBtn.append(icon("refresh", 14));
  refreshBtn.addEventListener("click", () => void refreshProjectDetail(projectId));
  toolbar.append(seg, refreshBtn);
  page.append(toolbar);

  if (activeProjectDetail === undefined) {
    page.append(el("p", "section-count", t("正在读取项目内容…", "Loading project…")));
    return page;
  }

  if (hubTab === "media") {
    if (mediaEntries.length === 0) {
      const empty = el("div", "empty-state");
      const ico = el("div", "empty-icon");
      ico.append(icon("image", 18));
      empty.append(
        ico,
        el("h3", undefined, t("素材库为空", "No project media yet")),
        el("p", undefined, t("在时间线或画布中导入、采用的素材会收纳于项目 media/ 目录中并跨文档共享。", "Imported and adopted media live in media/ and are shared across timelines and canvases.")),
      );
      page.append(empty);
    } else {
      const list = el("div", "data-list");
      for (const entry of mediaEntries) {
        const refPath = entry.reference?.path ?? "";
        const row = el("div", "data-row");
        const left = el("div", "data-row-left");
        const iconBox = el("span", "data-row-icon");
        const mediaType = entry.state === "invalid" ? "" : entry.mediaType;
        const iconKind = mediaType.startsWith("video/")
          ? "film"
          : mediaType.startsWith("audio/")
            ? "audio"
            : "image";
        iconBox.append(icon(iconKind, 14));

        const textCol = el("div", "data-row-text");
        const name = entry.state === "invalid"
          ? (refPath.split("/").at(-1) || refPath)
          : (entry.displayName || refPath.split("/").at(-1) || refPath);
        textCol.append(el("strong", undefined, name), el("span", undefined, refPath));
        left.append(iconBox, textCol);

        const right = el("div", "data-row-right");
        if (entry.state === "invalid") {
          right.append(el("span", "chip warn", t("无效", "Invalid")));
        } else {
          if (entry.picture !== undefined) {
            right.append(el("span", undefined, `${entry.picture.codedWidth}×${entry.picture.codedHeight}`));
          }
          const dur = formatDuration(entry.duration);
          if (dur) right.append(el("span", undefined, dur));
          if (entry.state === "missing") {
            right.append(el("span", "chip warn", t("文件缺失", "Missing")));
          } else {
            right.append(el("span", "chip", mediaType.split("/")[0] || "media"));
          }
        }
        row.append(left, right);
        list.append(row);
      }
      page.append(list);
    }
    return page;
  }

  if (hubTab === "packages") {
    const list = el("div", "data-list");
    const stdRow = el("div", "data-row");
    const stdLeft = el("div", "data-row-left");
    const stdIco = el("span", "data-row-icon");
    stdIco.append(icon("package", 14));
    const stdText = el("div", "data-row-text");
    stdText.append(
      el("strong", undefined, t("Hypit 内置标准库", "Hypit Standard Library")),
      el("span", undefined, t("随发行版内置的基础文本、字幕、画面调节与转场组件", "Bundled core text, captions, adjustments and transitions")),
    );
    stdLeft.append(stdIco, stdText);
    stdRow.append(stdLeft, el("span", "chip live", t("内置可用", "Bundled")));
    list.append(stdRow);

    for (const pkg of packages) {
      const row = el("div", "data-row");
      const left = el("div", "data-row-left");
      const ico = el("span", "data-row-icon");
      ico.append(icon("package", 14));
      const textCol = el("div", "data-row-text");
      textCol.append(el("strong", undefined, pkg), el("span", undefined, "hypit.project.json"));
      left.append(ico, textCol);
      row.append(left, el("span", "chip", t("已激活", "Activated")));
      list.append(row);
    }
    page.append(list);
    return page;
  }

  const docs = allDocs.filter((doc) => hubTab === "all" || doc.product === hubTab);
  if (allDocs.length === 0) {
    const starters = el("div", "starter-grid");

    const nleStarter = el("button", "starter-card");
    nleStarter.type = "button";
    const nleIco = el("span", "starter-icon accent");
    nleIco.append(icon("film", 17));
    nleStarter.append(
      nleIco,
      el("strong", undefined, t("新建时间线", "New Timeline")),
      el("span", undefined, t("在 edits/ 创建一份空白 SVML 时间线，开始多轨剪辑、字幕与导出。", "Create a blank SVML timeline in edits/ for editing, captions and export.")),
    );
    nleStarter.addEventListener("click", () => {
      createDocModalKind = "nle";
      createDocName = t("主剪辑", "Main Edit");
      render();
      document.querySelector<HTMLInputElement>("#create-doc-name")?.select();
    });

    const canvasStarter = el("button", "starter-card");
    canvasStarter.type = "button";
    const canvasIco = el("span", "starter-icon");
    canvasIco.append(icon("canvas", 17));
    canvasStarter.append(
      canvasIco,
      el("strong", undefined, t("新建生成画布", "New Canvas")),
      el("span", undefined, t("在 generation/ 创建一张节点画布，编排图片、视频与音频生成配方。", "Create a node canvas in generation/ to orchestrate image, video and audio generation.")),
    );
    canvasStarter.addEventListener("click", () => {
      createDocModalKind = "canvas";
      createDocName = t("主画布", "Main Canvas");
      render();
      document.querySelector<HTMLInputElement>("#create-doc-name")?.select();
    });

    starters.append(nleStarter, canvasStarter);
    page.append(starters);
    return page;
  }

  if (docs.length === 0) {
    const empty = el("div", "empty-state");
    empty.append(
      el("h3", undefined, hubTab === "nle" ? t("还没有时间线", "No timelines yet") : t("还没有画布", "No canvases yet")),
      el("p", undefined, t("点击右上角即可新建。", "Use the actions in the top right to create one.")),
    );
    page.append(empty);
    return page;
  }

  const grid = el("div", "doc-grid");
  for (const doc of docs) {
    const routeUrl = doc.surface?.route ?? encodeDocumentRoute(projectId, doc.product, doc.path);
    const card = el("a", "doc-card");
    card.href = routeUrl;
    if (doc.surface?.presentation !== "same-surface") {
      card.target = "_blank";
      card.rel = "noopener";
    }

    const head = el("div", "doc-card-head");
    const badge = el("span", `doc-badge ${doc.product}`);
    badge.append(icon(doc.product === "nle" ? "film" : "canvas", 14), el("span", undefined, doc.product === "nle" ? t("时间线", "Timeline") : t("画布", "Canvas")));
    const rightGroup = el("div", "input-row");
    if (doc.open) {
      const live = el("span", "chip live");
      live.append(el("span", "live-dot"), el("span", undefined, t("编辑中", "Live")));
      rightGroup.append(live);
    }
    const launchIcon = el("span", "doc-card-launch");
    launchIcon.append(icon("arrowUpRight", 14));
    rightGroup.append(launchIcon);
    head.append(badge, rightGroup);

    const body = el("div", "doc-card-body");
    body.append(
      el("strong", undefined, doc.title),
      el("span", undefined, `${formatRelativeTime(doc.modifiedAt)} · ${doc.path}`),
    );
    card.append(head, body);
    grid.append(card);
  }
  page.append(grid);
  return page;
}

function renderSettings(): HTMLElement {
  const page = el("div", "page narrow");
  const head = el("div", "settings-header");
  head.append(
    el("h1", undefined, t("设置", "Settings")),
    el("span", `chip ${wsConnected ? "live" : "warn"}`, wsConnected ? t("本地引擎已连接", "Engine connected") : t("重连中…", "Reconnecting…")),
  );
  page.append(head);

  // Appearance & Workspace
  const general = el("section", "settings-section");
  const generalHead = el("div", "settings-section-head");
  generalHead.append(el("h2", undefined, t("外观与工作区", "Appearance & Workspace")));
  general.append(generalHead);

  const themeRow = el("div", "settings-row");
  const themeLabel = el("div", "settings-label");
  themeLabel.append(
    el("strong", undefined, t("外观", "Theme")),
    el("span", undefined, t("由本地引擎持久保存，在桌面端与所有浏览器标签页间保持一致", "Saved on the local Engine and synced across Desktop and browser tabs")),
  );
  const themeSeg = el("div", "segmented");
  for (const [value, label] of [
    ["light", t("浅色", "Light")],
    ["dark", t("深色", "Dark")],
    ["system", t("跟随系统", "System")],
  ] as const) {
    const btn = el("button", themePreference === value ? "active" : undefined, label);
    btn.type = "button";
    btn.addEventListener("click", () => void persistTheme(value));
    themeSeg.append(btn);
  }
  themeRow.append(themeLabel, themeSeg);

  const localeRow = el("div", "settings-row");
  const localeLabel = el("div", "settings-label");
  localeLabel.append(
    el("strong", undefined, t("界面语言", "Language")),
    el("span", undefined, t("同步应用到主页与工作台界面", "Applied across Application Home and Studio surfaces")),
  );
  const localeSeg = el("div", "segmented");
  for (const [value, label] of [["zh-CN", "简体中文"], ["en", "English"]] as const) {
    const btn = el("button", (value === "en" ? isEnglish() : !isEnglish()) ? "active" : undefined, label);
    btn.type = "button";
    btn.addEventListener("click", () => void persistLocale(value));
    localeSeg.append(btn);
  }
  localeRow.append(localeLabel, localeSeg);

  const dirRow = el("div", "settings-row stack");
  const dirLabel = el("div", "settings-label");
  dirLabel.append(
    el("strong", undefined, t("默认项目目录", "Default projects folder")),
    el("span", undefined, t("新建空白项目的默认位置，并自动发现其中的 Hypit 项目", "Default location for new projects and automatic project discovery")),
  );
  const dirInputs = el("div", "input-row");
  const dirInput = el("input", "text-input mono");
  dirInput.value = settingsDirDraft;
  dirInput.addEventListener("input", () => { settingsDirDraft = dirInput.value; });
  const saveBtn = el("button", "btn primary compact", pending ? t("保存中…", "Saving…") : t("保存", "Save"));
  saveBtn.type = "button";
  saveBtn.disabled = pending;
  saveBtn.addEventListener("click", () => void saveSettingsDir());
  dirInputs.append(dirInput, saveBtn);
  dirRow.append(dirLabel, dirInputs);

  general.append(themeRow, localeRow, dirRow);
  page.append(general);

  // Execution Environments (read-only status + doctor)
  const execSec = el("section", "settings-section");
  const execHead = el("div", "settings-section-head");
  execHead.append(el("h2", undefined, t("AIGC 执行环境", "AIGC Execution")));
  const refreshExec = el("button", "btn ghost compact");
  refreshExec.type = "button";
  refreshExec.append(icon("refresh", 13), el("span", undefined, t("刷新", "Refresh")));
  refreshExec.addEventListener("click", () => void refreshExecutionStatus());
  execHead.append(refreshExec);
  execSec.append(execHead);

  const envs = projection?.execution ?? [];
  if (envs.length === 0) {
    const row = el("div", "settings-row");
    const label = el("div", "settings-label");
    label.append(
      el("strong", undefined, t("未检测到可用执行环境", "No Execution Environment available")),
      el("span", undefined, t("时间线剪辑可完全离线使用；如需生成素材，请在 Hypit Desktop 登录或在终端运行 hypit auth login。", "Timeline editing works offline. Sign in via Hypit Desktop or hypit auth login to enable generation.")),
    );
    row.append(label);
    execSec.append(row);
  } else {
    for (const env of envs) {
      const row = el("div", "settings-row stack");
      const top = el("div", "input-row");
      top.style.justifyContent = "space-between";
      const label = el("div", "settings-label");
      const titleLine = el("div", "input-row");
      titleLine.append(
        el("strong", undefined, env.title),
        el("span", `chip ${env.authStatus === "connected" ? "live" : env.authStatus === "disconnected" || env.authStatus === "reconnect" ? "warn" : ""}`, authStatusLabel(env.authStatus)),
      );
      label.append(
        titleLine,
        el("span", undefined, env.authStatus === "connected"
          ? `${env.id} · ${t("单账号凭证槽已就绪", "Single OS credential slot ready")}`
          : `${env.id} · ${t("请通过 Hypit Desktop 或 hypit auth login 完成授权", "Authorize via Hypit Desktop or hypit auth login")}`),
      );
      const docBtn = el("button", "btn secondary compact", doctorPendingEnv === env.id ? t("诊断中…", "Checking…") : t("诊断", "Doctor"));
      docBtn.type = "button";
      docBtn.disabled = doctorPendingEnv === env.id;
      docBtn.addEventListener("click", () => void runDoctor(env.id));
      top.append(label, docBtn);
      row.append(top);

      const findings = doctorFindings.get(env.id);
      if (findings !== undefined) {
        const list = el("div", "doctor-list");
        if (findings.length === 0) {
          list.append(el("div", "doctor-item", t("检查通过，未发现异常。", "All checks passed.")));
        } else {
          for (const item of findings) {
            const line = el("div", `doctor-item ${item.severity}`);
            line.append(el("strong", undefined, item.code), el("span", undefined, item.message));
            list.append(line);
          }
        }
        row.append(list);
      }
      execSec.append(row);
    }
  }
  page.append(execSec);
  return page;
}

// ============================================================================
// Modals
// ============================================================================
function renderCreateProjectModal(): HTMLElement {
  const backdrop = el("div", "modal-backdrop");
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) { createProjectModalOpen = false; render(); }
  });

  const card = el("form", "modal-card");
  card.addEventListener("submit", (e) => { e.preventDefault(); void submitCreateProject(); });

  const head = el("div", "modal-head");
  head.append(el("h2", undefined, t("新建项目", "New Project")));
  const close = el("button", "icon-btn");
  close.type = "button";
  close.append(icon("x", 15));
  close.addEventListener("click", () => { createProjectModalOpen = false; render(); });
  head.append(close);

  const body = el("div", "modal-body");
  const nameField = el("div", "field");
  nameField.append(el("label", undefined, t("项目名称", "Project name")));
  const nameInput = el("input", "text-input");
  nameInput.id = "create-project-name";
  nameInput.placeholder = t("例如：春季发布会宣传片", "e.g. Spring Launch Film");
  nameInput.value = createProjectName;
  nameInput.required = true;
  nameInput.addEventListener("input", () => { createProjectName = nameInput.value; });
  nameField.append(nameInput);

  const parentField = el("div", "field");
  parentField.append(el("label", undefined, t("存放目录", "Parent folder")));
  const parentInput = el("input", "text-input mono");
  parentInput.value = createProjectParent;
  parentInput.addEventListener("input", () => { createProjectParent = parentInput.value; });
  parentField.append(parentInput);

  const startField = el("div", "field");
  startField.append(el("label", undefined, t("创建后", "After creation")));
  const seg = el("div", "segmented");
  for (const [mode, label] of [
    ["hub", t("进入项目主页", "Open Project Hub")],
    ["nle", t("并新建时间线", "+ New Timeline")],
    ["canvas", t("并新建画布", "+ New Canvas")],
  ] as const) {
    const btn = el("button", createProjectStart === mode ? "active" : undefined, label);
    btn.type = "button";
    btn.addEventListener("click", () => { createProjectStart = mode; render(); });
    seg.append(btn);
  }
  startField.append(seg);
  body.append(nameField, parentField, startField);

  const foot = el("div", "modal-foot");
  const cancel = el("button", "btn ghost", t("取消", "Cancel"));
  cancel.type = "button";
  cancel.addEventListener("click", () => { createProjectModalOpen = false; render(); });
  const submit = el("button", "btn primary", pending ? t("创建中…", "Creating…") : t("创建", "Create"));
  submit.type = "submit";
  submit.disabled = pending;
  foot.append(cancel, submit);

  card.append(head, body, foot);
  backdrop.append(card);
  return backdrop;
}

function renderOpenPathModal(): HTMLElement {
  const backdrop = el("div", "modal-backdrop");
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) { openPathModalOpen = false; render(); }
  });

  const card = el("form", "modal-card");
  card.addEventListener("submit", (e) => { e.preventDefault(); void submitOpenPath(); });

  const head = el("div", "modal-head");
  head.append(el("h2", undefined, t("打开已有项目路径", "Open Project by Path")));
  const close = el("button", "icon-btn");
  close.type = "button";
  close.append(icon("x", 15));
  close.addEventListener("click", () => { openPathModalOpen = false; render(); });
  head.append(close);

  const body = el("div", "modal-body");
  const pathField = el("div", "field");
  pathField.append(el("label", undefined, t("本地目录绝对路径", "Absolute directory path")));
  const input = el("input", "text-input mono");
  input.id = "open-project-path";
  input.placeholder = "/Users/you/Documents/Hypit/Projects/my-film";
  input.value = openPathInput;
  input.required = true;
  input.addEventListener("input", () => { openPathInput = input.value; });
  pathField.append(input);

  const initLabel = el("label", "checkbox-row");
  const initBox = el("input");
  initBox.type = "checkbox";
  initBox.checked = openPathInitialize;
  initBox.addEventListener("change", () => { openPathInitialize = initBox.checked; });
  initLabel.append(initBox, el("span", undefined, t("若目录尚无 hypit.project.json，自动初始化为新项目", "Initialize hypit.project.json if the folder is not yet a project")));

  body.append(pathField, initLabel);

  const foot = el("div", "modal-foot");
  const cancel = el("button", "btn ghost", t("取消", "Cancel"));
  cancel.type = "button";
  cancel.addEventListener("click", () => { openPathModalOpen = false; render(); });
  const submit = el("button", "btn primary", pending ? t("打开中…", "Opening…") : t("打开", "Open"));
  submit.type = "submit";
  submit.disabled = pending;
  foot.append(cancel, submit);

  card.append(head, body, foot);
  backdrop.append(card);
  return backdrop;
}

function renderCreateDocModal(projectId: string, kind: "nle" | "canvas"): HTMLElement {
  const backdrop = el("div", "modal-backdrop");
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) { createDocModalKind = undefined; render(); }
  });

  const card = el("form", "modal-card");
  card.addEventListener("submit", (e) => { e.preventDefault(); void submitCreateDocument(projectId, kind, createDocName); });

  const head = el("div", "modal-head");
  head.append(el("h2", undefined, kind === "nle" ? t("新建时间线", "New Timeline") : t("新建生成画布", "New Canvas")));
  const close = el("button", "icon-btn");
  close.type = "button";
  close.append(icon("x", 15));
  close.addEventListener("click", () => { createDocModalKind = undefined; render(); });
  head.append(close);

  const body = el("div", "modal-body");
  const field = el("div", "field");
  field.append(el("label", undefined, kind === "nle" ? t("时间线名称", "Timeline name") : t("画布名称", "Canvas name")));
  const input = el("input", "text-input");
  input.id = "create-doc-name";
  input.placeholder = kind === "nle" ? t("例如：主剪辑", "e.g. Main Edit") : t("例如：分镜与视觉概念", "e.g. Storyboard");
  input.value = createDocName;
  input.required = true;
  input.addEventListener("input", () => { createDocName = input.value; });
  field.append(input);
  body.append(field);

  const foot = el("div", "modal-foot");
  const cancel = el("button", "btn ghost", t("取消", "Cancel"));
  cancel.type = "button";
  cancel.addEventListener("click", () => { createDocModalKind = undefined; render(); });
  const submit = el("button", "btn primary", pending ? t("创建中…", "Creating…") : t("创建并打开", "Create & Open"));
  submit.type = "submit";
  submit.disabled = pending;
  foot.append(cancel, submit);

  card.append(head, body, foot);
  backdrop.append(card);
  return backdrop;
}

function render(): void {
  const route = parseRoute();
  const fragment = document.createDocumentFragment();
  fragment.append(renderTopbar(route));

  if (authRequired) {
    const page = el("div", "page narrow");
    const empty = el("div", "empty-state");
    empty.append(
      el("h3", undefined, t("需要授权访问本地 Hypit 引擎", "Authorization required")),
      el("p", undefined, t("请通过 Hypit Desktop 或终端执行 hypit open 打开此页面。", "Open this surface via Hypit Desktop or run hypit open in your terminal.")),
    );
    page.append(empty);
    fragment.append(page);
  } else if (route.kind === "project") {
    fragment.append(renderProjectHub(route.projectId));
  } else if (route.kind === "settings") {
    fragment.append(renderSettings());
  } else {
    fragment.append(renderNewTab(route.highlightProject));
  }

  if (createProjectModalOpen) fragment.append(renderCreateProjectModal());
  if (openPathModalOpen) fragment.append(renderOpenPathModal());
  if (createDocModalKind !== undefined && route.kind === "project") {
    fragment.append(renderCreateDocModal(route.projectId, createDocModalKind));
  }
  if (toastText.length > 0) {
    fragment.append(el("div", "toast", toastText));
  }

  root.replaceChildren(fragment);
}

window.addEventListener("popstate", () => void syncRouteData());
window.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    const input = document.querySelector<HTMLInputElement>("#hypit-search-input");
    if (input) {
      event.preventDefault();
      input.focus();
      input.select();
    }
  } else if (event.key === "Escape") {
    if (createProjectModalOpen || openPathModalOpen || createDocModalKind !== undefined) {
      createProjectModalOpen = false;
      openPathModalOpen = false;
      createDocModalKind = undefined;
      render();
    }
  }
});

connectRealtime();
void syncRouteData();
