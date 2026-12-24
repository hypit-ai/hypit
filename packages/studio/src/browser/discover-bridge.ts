import type { WorkspaceMode } from "./api.js";
import type { ResolvedStudioTheme } from "./shared/theme.js";

export const DEFAULT_DISCOVER_URL = "https://cdn.hypit.ai/discover/";
export const DISCOVER_READY_TIMEOUT_MS = 30_000;

const TABS_CACHE_KEY = "hypit:discover-tabs:v1";
const MAX_CACHED_TABS = 16;

export type DiscoverTab = {
  readonly id: string;
  readonly label: string;
};

export type DiscoverTarget = {
  readonly url: string;
  readonly origin: string;
};

export type DiscoverPromptMode = "copy" | "use";

export type HypitDesktopBridge = {
  readonly insertPrompt: (text: string) => Promise<void> | void;
};

export function getHypitDesktopBridge(): HypitDesktopBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (window as Window & { hypitDesktop?: unknown }).hypitDesktop;
  if (candidate === null || typeof candidate !== "object") return undefined;
  const insertPrompt = (candidate as { readonly insertPrompt?: unknown }).insertPrompt;
  if (typeof insertPrompt !== "function") return undefined;
  return {
    insertPrompt: (text: string) => (insertPrompt as (value: string) => Promise<void> | void).call(candidate, text),
  };
}

export function resolveDiscoverPromptMode(): DiscoverPromptMode {
  return getHypitDesktopBridge() ? "use" : "copy";
}

export type DiscoverThemeTransition = {
  readonly animate: boolean;
  readonly durationMs: number;
  readonly easing: string;
};

export type ShellToDiscoverMessage =
  | {
    readonly type: "hypit:context";
    readonly theme: ResolvedStudioTheme;
    readonly locale: string;
    readonly bg: string;
    readonly promptMode: DiscoverPromptMode;
    readonly topInset?: number;
    readonly transition?: DiscoverThemeTransition;
  }
  | {
    readonly type: "hypit:select-tab";
    readonly tab: string | null;
  };

export type DiscoverAction =
  | { readonly action: "copyPrompt"; readonly text: string; readonly copied?: boolean }
  | { readonly action: "openExternal"; readonly url: string }
  | { readonly action: "createProject"; readonly name?: string; readonly mode?: WorkspaceMode }
  | { readonly action: "navigate"; readonly route: "/projects" | "/settings" };

export type DiscoverToShellMessage =
  | { readonly type: "hypit:ready" }
  | { readonly type: "hypit:error" }
  | { readonly type: "hypit:overlay"; readonly open: boolean }
  | { readonly type: "hypit:home-tabs"; readonly tabs: readonly DiscoverTab[]; readonly active: string | null }
  | ({ readonly type: "hypit:action" } & DiscoverAction);

function parseHttpUrl(raw: string | null | undefined): URL | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function resolveClientDiscoverTarget(): DiscoverTarget {
  const metaContent = typeof document !== "undefined"
    ? document.querySelector<HTMLMetaElement>('meta[name="hypit-discover-url"]')?.content
    : undefined;
  const parsed = parseHttpUrl(metaContent) ?? new URL(DEFAULT_DISCOVER_URL);
  return {
    url: parsed.toString(),
    origin: parsed.origin,
  };
}

/**
 * Resolves the Discover embed background color to `#rrggbb` without sampling any
 * mid-transition frame of `--studio-theme-weight`. Light is pure white so the page
 * matches the white Studio topbar and hypit.ai's light paper; dark follows `--dark-1`.
 */
export function resolveStudioBgHex(theme: ResolvedStudioTheme): string {
  if (theme === "light") return "#ffffff";
  const fallback = "#09090b";
  if (typeof document === "undefined") return fallback;
  const probe = document.createElement("span");
  probe.style.position = "fixed";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  probe.style.color = "var(--dark-1)";
  document.documentElement.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/u.exec(computed);
  if (match === null) return fallback;
  const toHex = (value: string) => Math.max(0, Math.min(255, Number(value))).toString(16).padStart(2, "0");
  return `#${toHex(match[1]!)}${toHex(match[2]!)}${toHex(match[3]!)}`;
}

export function buildDiscoverIframeUrl(
  baseUrl: string,
  context: {
    readonly theme: ResolvedStudioTheme;
    readonly locale: string;
    readonly bg: string;
    readonly tab?: string | null;
    readonly promptMode?: DiscoverPromptMode;
  },
): string {
  const url = new URL(baseUrl);
  url.searchParams.set("theme", context.theme);
  url.searchParams.set("locale", context.locale);
  url.searchParams.set("bg", context.bg);
  if (context.tab) {
    url.searchParams.set("tab", context.tab);
  } else {
    url.searchParams.delete("tab");
  }
  if (context.promptMode === "use") {
    url.searchParams.set("promptMode", "use");
  } else {
    url.searchParams.delete("promptMode");
  }
  return url.toString();
}

export function readDiscoverTabFromSearch(search: string): string | null {
  try {
    const value = new URLSearchParams(search).get("tab")?.trim() ?? "";
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function syncDiscoverTabToUrl(tab: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const next = new URL(window.location.href);
    const current = next.searchParams.get("tab");
    if (tab && tab.length > 0) {
      if (current === tab) return;
      next.searchParams.set("tab", tab);
    } else {
      if (current === null) return;
      next.searchParams.delete("tab");
    }
    window.history.replaceState(null, "", `${next.pathname}${next.search}${next.hash}`);
  } catch {
    // Ignore history restrictions in sandboxed/opaque origins.
  }
}

function normalizeTabs(raw: unknown): readonly DiscoverTab[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tabs: DiscoverTab[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (tabs.length >= MAX_CACHED_TABS) break;
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const candidate = item as { readonly id?: unknown; readonly label?: unknown };
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const label = typeof candidate.label === "string" ? candidate.label.trim() : "";
    if (id.length === 0 || label.length === 0 || seen.has(id)) continue;
    seen.add(id);
    tabs.push({ id, label });
  }
  return tabs;
}

export function readCachedDiscoverTabs(origin: string): readonly DiscoverTab[] {
  try {
    const raw = localStorage.getItem(TABS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { readonly origin?: unknown; readonly tabs?: unknown };
    if (parsed.origin !== origin) return [];
    return normalizeTabs(parsed.tabs) ?? [];
  } catch {
    return [];
  }
}

export function writeCachedDiscoverTabs(origin: string, tabs: readonly DiscoverTab[]): void {
  try {
    localStorage.setItem(TABS_CACHE_KEY, JSON.stringify({ origin, tabs }));
  } catch {
    // Ignore storage quota / private-browsing errors.
  }
}

export function parseDiscoverMessage(raw: unknown): DiscoverToShellMessage | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  switch (record.type) {
    case "hypit:ready":
    case "hypit:error":
      return { type: record.type };
    case "hypit:overlay": {
      if (typeof record.open !== "boolean") return undefined;
      return { type: "hypit:overlay", open: record.open };
    }
    case "hypit:home-tabs": {
      const tabs = normalizeTabs(record.tabs);
      if (tabs === undefined) return undefined;
      const active = typeof record.active === "string" && record.active.trim().length > 0
        ? record.active.trim()
        : null;
      return { type: "hypit:home-tabs", tabs, active };
    }
    case "hypit:action": {
      switch (record.action) {
        case "copyPrompt": {
          if (typeof record.text !== "string" || record.text.length === 0) return undefined;
          return {
            type: "hypit:action",
            action: "copyPrompt",
            text: record.text,
            ...(record.copied === true ? { copied: true } : {}),
          };
        }
        case "openExternal": {
          const parsed = parseHttpUrl(typeof record.url === "string" ? record.url : undefined);
          if (parsed === undefined) return undefined;
          return { type: "hypit:action", action: "openExternal", url: parsed.toString() };
        }
        case "createProject": {
          const name = typeof record.name === "string" && record.name.trim().length > 0
            ? record.name.trim()
            : undefined;
          const mode = record.mode === "canvas" || record.mode === "timeline" || record.mode === "comments"
            ? record.mode
            : undefined;
          return {
            type: "hypit:action",
            action: "createProject",
            ...(name === undefined ? {} : { name }),
            ...(mode === undefined ? {} : { mode }),
          };
        }
        case "navigate": {
          if (record.route !== "/projects" && record.route !== "/settings") return undefined;
          return { type: "hypit:action", action: "navigate", route: record.route };
        }
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}
