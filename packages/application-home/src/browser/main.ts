import type {
  ApplicationProjection,
  RegisteredApplicationProject,
} from "@hypit/application/projection";
import { cardArtwork, curationArtwork, hypitBrand, icon } from "./icons.js";
import {
  CURATION_SOURCE_LABEL,
  CURATION_UNIT_LABEL,
  MOCK_CURATION,
  type CurationEntry,
  type CurationSection,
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
  /** Route segment of the Product that opens this owner document. */
  readonly product: string;
  readonly path: string;
  readonly title: string;
  readonly modifiedAt: string;
  readonly open: boolean;
};

type ProjectHubDetail = {
  readonly id: string;
  readonly root: string;
  readonly name: string;
  readonly packages: readonly string[];
  readonly executionEnvironments: readonly string[];
  readonly documentIndex: readonly DiscoveredDocument[];
  readonly media: {
    readonly generation: number;
    readonly entries?: readonly { readonly path: string; readonly name?: string; readonly kind?: string }[];
  };
};

type Route =
  | { readonly kind: "new-tab"; readonly highlightProject?: string }
  | { readonly kind: "project"; readonly projectId: string }
  | { readonly kind: "settings" };

type CreateProjectStartMode = "hub" | "nle" | "canvas";

const themeStorageKey = "hypit:theme";
const selectedRoot = document.querySelector<HTMLElement>("#application-home");
if (selectedRoot === null) throw new Error("Application Home root is unavailable.");
const root: HTMLElement = selectedRoot;

let currentTheme: "light" | "dark" = readInitialTheme();
let projection: ApplicationProjection | undefined;
let activeProjectDetail: ProjectHubDetail | undefined;
let projectDetailError = "";
let searchQuery = "";
let hubTab: "all" | "nle" | "canvas" | "media" = "all";
let authRequired = false;
let pending = false;
let toastText = "";
let toastTimer: ReturnType<typeof setTimeout> | undefined;

// Modals
let createProjectModalOpen = false;
let createProjectName = "";
let createProjectParent = "";
let createProjectStart: CreateProjectStartMode = "hub";

let createDocModalKind: "nle" | "canvas" | undefined;
let createDocName = "";

let settingsDirDraft = "";
let settingsPortDraft = "";
let doctorFindings = new Map<string, readonly { readonly severity: string; readonly code: string; readonly message: string }[]>();
let doctorPendingEnv: string | undefined;

function readInitialTheme(): "light" | "dark" {
  try {
    const stored = localStorage.getItem(themeStorageKey);
    if (stored === "dark" || stored === "light") return stored;
  } catch { /* Ignore storage access issues. */ }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(theme: "light" | "dark", persist = false): void {
  currentTheme = theme;
  document.documentElement.dataset.theme = theme;
  if (persist) {
    try { localStorage.setItem(themeStorageKey, theme); } catch { /* Ignore. */ }
  }
}

applyTheme(currentTheme, false);
window.addEventListener("storage", (event) => {
  if (event.key === themeStorageKey && (event.newValue === "light" || event.newValue === "dark")) {
    applyTheme(event.newValue, false);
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
    }, 3600);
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
    throw new ApiError("需要授权连接本地服务。", 401);
  }
  if (!response.ok) {
    const failure = await response.json().catch(() => ({ error: response.statusText })) as { error?: string };
    throw new ApiError(failure.error ?? `请求失败 (${response.status})`, response.status);
  }
  authRequired = false;
  if (response.status === 204) return undefined as Value;
  return await response.json() as Value;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return "刚刚创建";
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  return new Date(time).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

function shortenPath(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/u).filter(Boolean);
  if (parts.length <= 3) return fullPath;
  return `…/${parts.slice(-2).join("/")}`;
}

function projectById(id: string): RegisteredApplicationProject | undefined {
  return projection?.projects.find((entry) => entry.id === id);
}

function encodeDocumentRoute(projectId: string, product: string, docPath: string): string {
  const encodedDoc = docPath.split("/").map((part) => encodeURIComponent(part)).join("/");
  return `/projects/${encodeURIComponent(projectId)}/${encodeURIComponent(product)}/${encodedDoc}/`;
}

function productShortLabel(product: string): string {
  if (product.includes("nle")) return "时间线";
  if (product.includes("canvas")) return "画布";
  return product;
}

function authStatusLabel(status?: string): string {
  switch (status) {
    case "connected": return "已登录";
    case "disconnected": return "未登录";
    case "needs-refresh": return "待刷新";
    case "reconnect": return "需重新登录";
    default: return "就绪";
  }
}

async function refreshApplication(): Promise<void> {
  try {
    projection = await api<ApplicationProjection>("/api/application");
    if (settingsDirDraft.length === 0) settingsDirDraft = projection.settings.defaultProjectsDir;
    if (settingsPortDraft.length === 0) settingsPortDraft = String(projection.settings.preferredPort);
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
            name: mode === "nle" ? "主剪辑" : "主画布",
          }),
        },
      );
      location.assign(doc.route);
      return;
    }
    navigate(`/projects/${encodeURIComponent(created.id)}`);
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
    location.assign(created.route);
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error));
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
    showToast(`已从列表移除「${project.name}」`);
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

async function saveSettings(): Promise<void> {
  const port = Number(settingsPortDraft.trim());
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    showToast("端口必须是 0 到 65535 之间的整数");
    return;
  }
  pending = true;
  render();
  try {
    const updated = await api<ApplicationProjection["settings"]>("/api/application/settings", {
      method: "PATCH",
      body: JSON.stringify({ defaultProjectsDir: settingsDirDraft.trim(), preferredPort: port }),
    });
    settingsDirDraft = updated.defaultProjectsDir;
    settingsPortDraft = String(updated.preferredPort);
    await refreshApplication();
    showToast("设置已保存");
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
    showToast("已刷新执行环境状态");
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
    left.append(sep, el("span", "crumb-current", "设置"));
  }

  const right = el("div", "topbar-right");
  if (route.kind === "new-tab") {
    const search = el("div", "search-box");
    search.append(icon("search", 13));
    const input = el("input");
    input.id = "hypit-search-input";
    input.type = "search";
    input.placeholder = "搜索项目、模板、组件…";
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

  const themeBtn = el("button", "icon-btn");
  themeBtn.type = "button";
  themeBtn.title = currentTheme === "dark" ? "切换到浅色外观" : "切换到深色外观";
  themeBtn.append(icon(currentTheme === "dark" ? "sun" : "moon", 15));
  themeBtn.addEventListener("click", () => {
    applyTheme(currentTheme === "dark" ? "light" : "dark", true);
    render();
  });

  const needsExecAttention = (projection?.execution ?? []).some(
    (env) => env.authStatus === "disconnected" || env.authStatus === "reconnect",
  );
  const settingsBtn = el("button", `icon-btn${route.kind === "settings" ? " active" : ""}`);
  settingsBtn.type = "button";
  settingsBtn.title = "设置";
  settingsBtn.append(icon("settings", 15));
  if (needsExecAttention) settingsBtn.append(el("span", "icon-dot"));
  settingsBtn.addEventListener("click", () => navigate(route.kind === "settings" ? "/new-tab" : "/settings"));

  right.append(themeBtn, settingsBtn);
  bar.append(left, right);
  return bar;
}

function curationMatches(entry: CurationEntry, query: string): boolean {
  if (query.length === 0) return true;
  return `${entry.title} ${entry.description} ${CURATION_UNIT_LABEL[entry.unit]} ${CURATION_SOURCE_LABEL[entry.source]}`
    .toLowerCase()
    .includes(query);
}

function renderCurationCard(entry: CurationEntry): HTMLElement {
  const card = el("article", "curation-card");
  const art = el("div", "curation-art");
  art.append(curationArtwork(entry.artwork, entry.tone));

  const body = el("div", "curation-body");
  const top = el("div", "curation-top");
  top.append(
    el("span", `curation-source ${entry.source}`, CURATION_SOURCE_LABEL[entry.source]),
    el("span", "curation-unit", CURATION_UNIT_LABEL[entry.unit]),
  );

  const title = el("h4", "curation-title", entry.title);
  const description = el("p", "curation-desc", entry.description);
  const action = el("button", `curation-action${entry.unit === "template" ? " primary" : ""}`, entry.action);
  action.type = "button";
  action.addEventListener("click", () => showToast(`${entry.action}：${entry.title}（mock）`));

  body.append(top, title, description, action);
  card.append(art, body);
  return card;
}

function renderCurationSection(section: CurationSection, query: string): HTMLElement | undefined {
  const entries = section.entries.filter((entry) => curationMatches(entry, query));
  if (entries.length === 0) return undefined;

  const block = el("section", "curation-section");
  const head = el("div", "curation-section-head");
  const copy = el("div", "curation-section-copy");
  copy.append(el("h3", undefined, section.title), el("p", undefined, section.subtitle));
  const all = el("button", "text-link", "查看全部");
  all.type = "button";
  all.addEventListener("click", () => showToast(`查看全部 · ${section.title}（mock）`));
  head.append(copy, all);

  const grid = el("div", "curation-grid");
  for (const entry of entries) grid.append(renderCurationCard(entry));
  block.append(head, grid);
  return block;
}

function renderDiscover(query: string): HTMLElement {
  const discover = el("section", "discover");
  const bar = el("div", "section-bar");
  const left = el("div", "section-bar-left");
  left.append(el("h2", "section-title", "发现"), el("span", "discover-curator", "由 Hypit 策展 · 浏览不安装"));
  bar.append(left);
  discover.append(bar);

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
      el("h3", undefined, "没有匹配的发现"),
      el("p", undefined, `未找到包含「${query}」的模板、组件或媒体。`),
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
      copy.append(el("strong", undefined, `当前项目 · ${matched.name}`), el("span", undefined, shortenPath(matched.root)));
      const enter = el("button", "btn primary compact", "打开项目");
      enter.type = "button";
      enter.addEventListener("click", () => navigate(`/projects/${encodeURIComponent(matched.id)}`));
      banner.append(copy, enter);
      page.append(banner);
    }
  }

  // Start actions: three explicit ways to begin, not a single empty-project funnel.
  const actions = el("section", "quick-actions");
  const startAction = (
    iconName: "plus" | "canvas" | "folder",
    title: string,
    subtitle: string,
    accent: boolean,
    run: () => void,
  ): HTMLButtonElement => {
    const tile = el("button", "action-tile");
    tile.type = "button";
    const tileIcon = el("span", `action-tile-icon${accent ? " accent" : ""}`);
    tileIcon.append(icon(iconName, 16));
    const text = el("span", "action-tile-text");
    text.append(el("strong", undefined, title), el("span", undefined, subtitle));
    tile.append(tileIcon, text);
    tile.addEventListener("click", run);
    return tile;
  };

  actions.append(
    startAction("plus", "新建项目", "空白时间线或生成画布", true, () => {
      createProjectModalOpen = true;
      createProjectStart = "hub";
      render();
      document.querySelector<HTMLInputElement>("#create-project-name")?.focus();
    }),
    startAction("canvas", "从模板开始", "发布会、口播与课程模板", false, () => {
      document.querySelector(".discover")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }),
    startAction("folder", "打开项目路径", "从已有目录进入", false, () => {
      showToast("打开项目路径（mock）：后续接入项目目录选择");
    }),
  );
  page.append(actions);

  // Active editing sessions (compact strip, only shown when non-empty)
  const sessions = projection?.sessions ?? [];
  if (sessions.length > 0) {
    const bar = el("div", "section-bar");
    const left = el("div", "section-bar-left");
    left.append(el("h2", "section-title", "正在编辑"), el("span", "section-count", String(sessions.length)));
    bar.append(left);
    page.append(bar);

    const strip = el("div", "active-strip");
    for (const session of sessions) {
      const pill = el("div", "active-pill");
      const link = el("a");
      link.href = session.route ?? `/sessions/${encodeURIComponent(session.handle)}/`;
      const projectName = projectById(session.project)?.name ?? session.project;
      link.append(
        el("span", "live-dot"),
        el("strong", undefined, session.document?.split("/").at(-1) ?? projectName),
        el("span", "pill-meta", `${projectName} · ${productShortLabel(session.product)}`),
      );
      const closeBtn = el("button", "icon-btn");
      closeBtn.type = "button";
      closeBtn.title = "关闭";
      closeBtn.style.width = "22px";
      closeBtn.style.height = "22px";
      closeBtn.append(icon("x", 12));
      closeBtn.addEventListener("click", () => void closeSession(session.handle));
      pill.append(link, closeBtn);
      strip.append(pill);
    }
    page.append(strip);
  }

  // Recent Projects Section
  const query = searchQuery.trim().toLowerCase();
  const filtered = query.length === 0
    ? allProjects
    : allProjects.filter((p) => p.name.toLowerCase().includes(query) || p.root.toLowerCase().includes(query));

  const bar = el("div", "section-bar");
  const barLeft = el("div", "section-bar-left");
  barLeft.append(el("h2", "section-title", "最近项目"), el("span", "section-count", String(filtered.length)));
  const refreshBtn = el("button", "icon-btn");
  refreshBtn.type = "button";
  refreshBtn.title = "刷新列表";
  refreshBtn.append(icon("refresh", 14));
  refreshBtn.addEventListener("click", () => void refreshApplication());
  bar.append(barLeft, refreshBtn);
  page.append(bar);

  if (allProjects.length === 0) {
    const empty = el("div", "empty-state");
    const emptyIco = el("div", "empty-icon");
    emptyIco.append(icon("film", 20));
    empty.append(
      emptyIco,
      el("h3", undefined, "还没有本地项目"),
      el("p", undefined, "新建一个空白项目，或在 Agent 中用 hypit open 打开已有项目。"),
    );
    const emptyActions = el("div", "empty-actions");
    const cBtn = el("button", "btn primary", "新建项目");
    cBtn.type = "button";
    cBtn.addEventListener("click", () => {
      createProjectModalOpen = true;
      render();
      document.querySelector<HTMLInputElement>("#create-project-name")?.focus();
    });
    emptyActions.append(cBtn);
    empty.append(emptyActions);
    page.append(empty);
  } else if (filtered.length === 0) {
    const empty = el("div", "empty-state");
    empty.append(el("h3", undefined, "没有匹配的项目"), el("p", undefined, `未找到包含「${searchQuery}」的项目。`));
    page.append(empty);
  } else {
    const grid = el("div", "card-grid");
    for (const project of filtered) {
      const card = el("article", `studio-card${project.exists ? "" : " missing"}`);
      const preview = el("button", "card-preview");
      preview.type = "button";
      preview.disabled = !project.exists;
      preview.append(cardArtwork("project"));

      const badges = el("div", "card-corner-badges");
      if (project.open) {
        const liveChip = el("span", "chip live");
        liveChip.append(el("span", "live-dot"), el("span", undefined, "编辑中"));
        badges.append(liveChip);
      }
      if (project.pinned) badges.append(el("span", "chip accent", "置顶"));
      if (!project.exists) badges.append(el("span", "chip warn", "目录缺失"));
      preview.append(badges);
      preview.addEventListener("click", () => navigate(`/projects/${encodeURIComponent(project.id)}`));

      const body = el("div", "card-body");
      const meta = el("button", "card-meta");
      meta.type = "button";
      meta.disabled = !project.exists;
      meta.append(
        el("strong", undefined, project.name),
        el("span", undefined, `${formatRelativeTime(project.lastOpenedAt)} · ${shortenPath(project.root)}`),
      );
      meta.addEventListener("click", () => navigate(`/projects/${encodeURIComponent(project.id)}`));

      const hoverActions = el("div", `card-hover-actions${project.pinned ? " always" : ""}`);
      const pinBtn = el("button", `icon-btn${project.pinned ? " active" : ""}`);
      pinBtn.type = "button";
      pinBtn.title = project.pinned ? "取消置顶" : "置顶";
      pinBtn.append(icon("pin", 13));
      pinBtn.addEventListener("click", () => void togglePin(project));
      hoverActions.append(pinBtn);

      if (!project.open) {
        const delBtn = el("button", "icon-btn");
        delBtn.type = "button";
        delBtn.title = "从列表移除";
        delBtn.append(icon("trash", 13));
        delBtn.addEventListener("click", () => void removeProject(project));
        hoverActions.append(delBtn);
      }

      body.append(meta, hoverActions);
      card.append(preview, body);
      grid.append(card);
    }
    page.append(grid);
  }

  page.append(renderDiscover(query));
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
    copyBtn.title = "复制路径";
    copyBtn.style.width = "22px";
    copyBtn.style.height = "22px";
    copyBtn.append(icon("copy", 12));
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard?.writeText(projectPath).then(() => showToast("已复制项目路径"));
    });
    pathRow.append(copyBtn);

    const bridge = shellBridge();
    if (bridge?.revealPath) {
      const revealBtn = el("button", "icon-btn");
      revealBtn.type = "button";
      revealBtn.title = "在访达中显示";
      revealBtn.style.width = "22px";
      revealBtn.style.height = "22px";
      revealBtn.append(icon("external", 12));
      revealBtn.addEventListener("click", () => void bridge.revealPath?.(projectPath));
      pathRow.append(revealBtn);
    }
    titleBlock.append(pathRow);
  }

  const actions = el("div", "hub-actions");
  const newNle = el("button", "btn primary");
  newNle.type = "button";
  newNle.append(icon("plus", 14), el("span", undefined, "新建时间线"));
  newNle.addEventListener("click", () => {
    createDocModalKind = "nle";
    createDocName = "";
    render();
    document.querySelector<HTMLInputElement>("#create-doc-name")?.focus();
  });

  const newCanvas = el("button", "btn secondary");
  newCanvas.type = "button";
  newCanvas.append(icon("plus", 14), el("span", undefined, "新建画布"));
  newCanvas.addEventListener("click", () => {
    createDocModalKind = "canvas";
    createDocName = "";
    render();
    document.querySelector<HTMLInputElement>("#create-doc-name")?.focus();
  });

  actions.append(newCanvas, newNle);
  header.append(titleBlock, actions);
  page.append(header);

  if (projectDetailError) {
    const empty = el("div", "empty-state");
    empty.append(el("h3", undefined, "无法打开该项目"), el("p", undefined, projectDetailError));
    page.append(empty);
    return page;
  }

  const allDocs = activeProjectDetail?.documentIndex ?? [];
  const mediaEntries = activeProjectDetail?.media.entries ?? [];

  const toolbar = el("div", "hub-toolbar");
  const seg = el("div", "segmented");
  for (const [id, label] of [
    ["all", `全部 (${allDocs.length})`],
    ["nle", "时间线"],
    ["canvas", "画布"],
    ["media", `素材 (${mediaEntries.length})`],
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
  refreshBtn.title = "刷新项目";
  refreshBtn.append(icon("refresh", 14));
  refreshBtn.addEventListener("click", () => void refreshProjectDetail(projectId));
  toolbar.append(seg, refreshBtn);
  page.append(toolbar);

  if (activeProjectDetail === undefined) {
    page.append(el("p", "section-count", "正在读取项目文件…"));
    return page;
  }

  if (hubTab === "media") {
    if (mediaEntries.length === 0) {
      const empty = el("div", "empty-state");
      const ico = el("div", "empty-icon");
      ico.append(icon("image", 18));
      empty.append(
        ico,
        el("h3", undefined, "素材库为空"),
        el("p", undefined, "在时间线或画布中导入、生成的素材会统一收纳在项目 media/ 目录中并跨文档共享。"),
      );
      page.append(empty);
    } else {
      const table = el("div", "media-table");
      for (const entry of mediaEntries) {
        const row = el("div", "media-row");
        const left = el("div", "media-row-left");
        left.append(icon("image", 15), el("strong", undefined, entry.name ?? entry.path.split("/").at(-1) ?? entry.path));
        row.append(left, el("span", "media-row-path", entry.path));
        table.append(row);
      }
      page.append(table);
    }
    return page;
  }

  const docs = allDocs.filter((doc) => hubTab === "all" || doc.product === hubTab);
  if (allDocs.length === 0) {
    const starters = el("div", "starter-grid");

    const nleStarter = el("button", "starter-card");
    nleStarter.type = "button";
    const nleIco = el("span", "action-tile-icon accent");
    nleIco.append(icon("film", 17));
    nleStarter.append(
      nleIco,
      el("strong", undefined, "新建时间线"),
      el("span", undefined, "在 edits/ 创建一份空白 SVML 时间线，开始多轨剪辑、字幕与导出。"),
    );
    nleStarter.addEventListener("click", () => {
      createDocModalKind = "nle";
      createDocName = "主剪辑";
      render();
      document.querySelector<HTMLInputElement>("#create-doc-name")?.select();
    });

    const canvasStarter = el("button", "starter-card");
    canvasStarter.type = "button";
    const canvasIco = el("span", "action-tile-icon");
    canvasIco.append(icon("canvas", 17));
    canvasStarter.append(
      canvasIco,
      el("strong", undefined, "新建生成画布"),
      el("span", undefined, "在 generation/ 创建一张节点画布，编排图片、视频与音频生成配方。"),
    );
    canvasStarter.addEventListener("click", () => {
      createDocModalKind = "canvas";
      createDocName = "主画布";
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
      el("h3", undefined, hubTab === "nle" ? "还没有时间线" : "还没有画布"),
      el("p", undefined, "点击右上角即可新建。"),
    );
    page.append(empty);
    return page;
  }

  const grid = el("div", "card-grid");
  for (const doc of docs) {
    const routeUrl = encodeDocumentRoute(projectId, doc.product, doc.path);
    const card = el("article", "studio-card");
    const preview = el("a", "card-preview");
    preview.href = routeUrl;
    preview.append(cardArtwork(doc.product === "nle" ? "nle" : "canvas"));

    const badges = el("div", "card-corner-badges");
    badges.append(el("span", "chip", doc.product === "nle" ? "时间线" : "画布"));
    if (doc.open) {
      const live = el("span", "chip live");
      live.append(el("span", "live-dot"), el("span", undefined, "编辑中"));
      badges.append(live);
    }
    preview.append(badges);

    const body = el("div", "card-body");
    const meta = el("a", "card-meta");
    meta.href = routeUrl;
    meta.append(
      el("strong", undefined, doc.title),
      el("span", undefined, `${formatRelativeTime(doc.modifiedAt)} · ${doc.path}`),
    );
    body.append(meta);
    card.append(preview, body);
    grid.append(card);
  }
  page.append(grid);
  return page;
}

function renderSettings(): HTMLElement {
  const page = el("div", "page narrow");

  // Appearance & Workspace
  const generalGroup = el("section", "settings-group");
  generalGroup.append(el("h2", undefined, "外观与工作区"));
  const generalCard = el("div", "settings-card");

  const themeRow = el("div", "settings-row");
  const themeLabel = el("div", "settings-label");
  themeLabel.append(el("strong", undefined, "外观"), el("span", undefined, "与时间线及画布保持一致的界面主题"));
  const themeSeg = el("div", "segmented");
  for (const [value, label] of [["light", "浅色"], ["dark", "深色"]] as const) {
    const btn = el("button", currentTheme === value ? "active" : undefined, label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      applyTheme(value, true);
      render();
    });
    themeSeg.append(btn);
  }
  themeRow.append(themeLabel, themeSeg);

  const dirRow = el("div", "settings-row stack");
  const dirLabel = el("div", "settings-label");
  dirLabel.append(el("strong", undefined, "默认项目目录"), el("span", undefined, "新建空白项目的默认存放位置，同时自动扫描其中的 Hypit 项目"));
  const dirInputs = el("div", "input-row");
  const dirInput = el("input", "text-input mono");
  dirInput.value = settingsDirDraft;
  dirInput.addEventListener("input", () => { settingsDirDraft = dirInput.value; });
  dirInputs.append(dirInput);
  dirRow.append(dirLabel, dirInputs);

  const portRow = el("div", "settings-row");
  const portLabel = el("div", "settings-label");
  portLabel.append(el("strong", undefined, "首选本地端口"), el("span", undefined, `当前运行于 ${location.origin}（修改后下次重启生效）`));
  const portRight = el("div", "input-row");
  const portInput = el("input", "text-input mono");
  portInput.style.width = "88px";
  portInput.style.flex = "0 0 auto";
  portInput.value = settingsPortDraft;
  portInput.addEventListener("input", () => { settingsPortDraft = portInput.value; });
  const saveBtn = el("button", "btn primary compact", pending ? "保存中…" : "保存");
  saveBtn.type = "button";
  saveBtn.disabled = pending;
  saveBtn.addEventListener("click", () => void saveSettings());
  portRight.append(portInput, saveBtn);
  portRow.append(portLabel, portRight);

  generalCard.append(themeRow, dirRow, portRow);
  generalGroup.append(generalCard);
  page.append(generalGroup);

  // Execution Environments (read-only status + doctor)
  const execGroup = el("section", "settings-group");
  const execHead = el("div", "section-bar");
  execHead.append(el("h2", "section-title", "AIGC 执行环境"));
  const refreshExec = el("button", "btn ghost compact");
  refreshExec.type = "button";
  refreshExec.append(icon("refresh", 13), el("span", undefined, "刷新"));
  refreshExec.addEventListener("click", () => void refreshExecutionStatus());
  execHead.append(refreshExec);
  execGroup.append(execHead);

  const execCard = el("div", "settings-card");
  const envs = projection?.execution ?? [];
  if (envs.length === 0) {
    const row = el("div", "settings-row");
    const label = el("div", "settings-label");
    label.append(
      el("strong", undefined, "未检测到本地执行服务"),
      el("span", undefined, "时间线剪辑可离线使用；如需生成素材，请通过 Hypit Desktop 登录或在终端执行 hypit auth login。"),
    );
    row.append(label);
    execCard.append(row);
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
          ? `${env.id} · 已就绪`
          : `${env.id} · 请通过 Hypit Desktop 或 hypit auth login 完成授权`),
      );
      const docBtn = el("button", "btn secondary compact", doctorPendingEnv === env.id ? "诊断中…" : "诊断");
      docBtn.type = "button";
      docBtn.disabled = doctorPendingEnv === env.id;
      docBtn.addEventListener("click", () => void runDoctor(env.id));
      top.append(label, docBtn);
      row.append(top);

      const findings = doctorFindings.get(env.id);
      if (findings !== undefined) {
        const list = el("div", "finding-list");
        for (const item of findings) {
          const line = el("div", "finding-item");
          line.append(
            el("span", `chip ${item.severity === "error" || item.severity === "warning" ? "warn" : "live"}`, item.code),
            el("span", undefined, item.message),
          );
          list.append(line);
        }
        if (findings.length === 0) list.append(el("span", "section-count", "全部检查通过"));
        row.append(list);
      }
      execCard.append(row);
    }
  }
  execGroup.append(execCard);
  page.append(execGroup);

  return page;
}

function renderCreateProjectModal(): HTMLElement {
  const backdrop = el("div", "modal-backdrop");
  const modal = el("form", "modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");

  const header = el("div", "modal-header");
  header.append(el("h3", undefined, "新建项目"));
  const closeBtn = el("button", "icon-btn");
  closeBtn.type = "button";
  closeBtn.append(icon("x", 15));
  closeBtn.addEventListener("click", () => { createProjectModalOpen = false; render(); });
  header.append(closeBtn);

  const body = el("div", "modal-body");
  const nameField = el("div", "field");
  nameField.append(el("label", undefined, "项目名称"));
  const nameInput = el("input", "text-input");
  nameInput.id = "create-project-name";
  nameInput.required = true;
  nameInput.placeholder = "例如：产品发布片";
  nameInput.value = createProjectName;
  nameInput.addEventListener("input", () => { createProjectName = nameInput.value; });
  nameField.append(nameInput);

  const startField = el("div", "field");
  startField.append(el("label", undefined, "创建后进入"));
  const modes = el("div", "mode-pills");
  for (const [mode, title, desc] of [
    ["hub", "项目首页", "先管理文档与素材"],
    ["nle", "直接剪辑", "附带一条空白时间线"],
    ["canvas", "直接生成", "附带一张空白画布"],
  ] as const) {
    const pill = el("button", `mode-pill${createProjectStart === mode ? " active" : ""}`);
    pill.type = "button";
    pill.append(el("strong", undefined, title), el("span", undefined, desc));
    pill.addEventListener("click", () => { createProjectStart = mode; render(); });
    modes.append(pill);
  }
  startField.append(modes);

  const dirField = el("div", "field");
  dirField.append(el("label", undefined, "存放位置"));
  const dirRow = el("div", "input-row");
  const dirInput = el("input", "text-input mono");
  dirInput.value = createProjectParent || projection?.settings.defaultProjectsDir || "";
  dirInput.addEventListener("input", () => { createProjectParent = dirInput.value; });
  dirRow.append(dirInput);
  dirField.append(dirRow);

  body.append(nameField, startField, dirField);

  const footer = el("div", "modal-footer end");
  const cancelBtn = el("button", "btn secondary compact", "取消");
  cancelBtn.type = "button";
  cancelBtn.addEventListener("click", () => { createProjectModalOpen = false; render(); });
  const submitBtn = el("button", "btn primary compact", pending ? "创建中…" : "创建项目");
  submitBtn.type = "submit";
  submitBtn.disabled = pending;
  footer.append(cancelBtn, submitBtn);

  modal.append(header, body, footer);
  modal.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitCreateProject();
  });
  backdrop.append(modal);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) { createProjectModalOpen = false; render(); }
  });
  return backdrop;
}

function renderCreateDocModal(projectId: string, kind: "nle" | "canvas"): HTMLElement {
  const backdrop = el("div", "modal-backdrop");
  const modal = el("form", "modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");

  const header = el("div", "modal-header");
  header.append(el("h3", undefined, kind === "nle" ? "新建时间线" : "新建生成画布"));
  const closeBtn = el("button", "icon-btn");
  closeBtn.type = "button";
  closeBtn.append(icon("x", 15));
  closeBtn.addEventListener("click", () => { createDocModalKind = undefined; render(); });
  header.append(closeBtn);

  const body = el("div", "modal-body");
  const field = el("div", "field");
  field.append(el("label", undefined, kind === "nle" ? "时间线名称（保存至 edits/）" : "画布名称（保存至 generation/）"));
  const input = el("input", "text-input");
  input.id = "create-doc-name";
  input.required = true;
  input.placeholder = kind === "nle" ? "例如：主剪辑" : "例如：分镜与概念图";
  input.value = createDocName;
  input.addEventListener("input", () => { createDocName = input.value; });
  field.append(input);
  body.append(field);

  const footer = el("div", "modal-footer end");
  const cancelBtn = el("button", "btn secondary compact", "取消");
  cancelBtn.type = "button";
  cancelBtn.addEventListener("click", () => { createDocModalKind = undefined; render(); });
  const submitBtn = el("button", "btn primary compact", pending ? "创建中…" : "创建并打开");
  submitBtn.type = "submit";
  submitBtn.disabled = pending;
  footer.append(cancelBtn, submitBtn);

  modal.append(header, body, footer);
  modal.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitCreateDocument(projectId, kind, createDocName);
  });
  backdrop.append(modal);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) { createDocModalKind = undefined; render(); }
  });
  return backdrop;
}

function render(): void {
  root.replaceChildren();
  if (authRequired) {
    const wall = el("section", "auth-wall");
    wall.append(
      el("h1", undefined, "需要连接本地 Hypit 服务"),
      el("p", undefined, "请从 Hypit Desktop 打开，或在终端执行以下命令完成一次性浏览器授权："),
      el("pre", undefined, "hypit open"),
    );
    const retry = el("button", "btn primary", "重试连接");
    retry.type = "button";
    retry.addEventListener("click", () => void syncRouteData());
    wall.append(retry);
    root.append(wall);
    return;
  }

  const route = parseRoute();
  root.append(renderTopbar(route));
  if (route.kind === "new-tab") root.append(renderNewTab(route.highlightProject));
  else if (route.kind === "project") root.append(renderProjectHub(route.projectId));
  else root.append(renderSettings());

  if (createProjectModalOpen) root.append(renderCreateProjectModal());
  if (createDocModalKind !== undefined && route.kind === "project") {
    root.append(renderCreateDocModal(route.projectId, createDocModalKind));
  }
  if (toastText.length > 0) root.append(el("div", "toast", toastText));
}

function connectEvents(): void {
  const source = new EventSource("/api/application/events");
  source.addEventListener("change", () => {
    void refreshApplication();
  });
}

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (createDocModalKind !== undefined) { createDocModalKind = undefined; render(); }
    else if (createProjectModalOpen) { createProjectModalOpen = false; render(); }
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    const search = document.querySelector<HTMLInputElement>("#hypit-search-input");
    if (search) {
      event.preventDefault();
      search.focus();
      search.select();
    }
  }
});

window.addEventListener("popstate", () => {
  void syncRouteData();
});

void syncRouteData().then(() => {
  if (!authRequired) connectEvents();
});
