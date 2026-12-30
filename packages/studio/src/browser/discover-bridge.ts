import { isValidRemotePackId } from "@hypit/project";
import type { ResolvedStudioTheme } from "./shared/theme.js";

export const DEFAULT_DISCOVER_URL = "https://cdn.hypit.ai/community/";
export const DISCOVER_READY_TIMEOUT_MS = 30_000;

const TABS_CACHE_KEY = "hypit:discover-tabs:v2";
const MAX_CACHED_TABS = 16;
const DISCOVER_ROUTE_QUERY_KEYS = [
  "view",
  "tab",
  "id",
  "handle",
  "q",
  "cat",
  "tag",
  "access",
  "sort",
  "section",
] as const;

const COMMUNITY_API_PREFIX = "/v1/community/";
const MAX_COMMUNITY_PATH_LENGTH = 2_048;
const MAX_REQUEST_ID_LENGTH = 64;

export type DiscoverTab = {
  readonly id: string;
  readonly label: string;
};

export type DiscoverTarget = {
  readonly url: string;
  readonly origin: string;
};

export type DiscoverPromptMode = "copy" | "use";

export function resolveDiscoverPromptMode(embedded: boolean): DiscoverPromptMode {
  return embedded ? "use" : "copy";
}

export type DiscoverThemeTransition = {
  readonly animate: boolean;
  readonly durationMs: number;
  readonly easing: string;
};

export type DiscoverPackState = {
  readonly id: string;
  readonly state: "available" | "ready";
  readonly version?: number;
};

/** A request the page asks Studio to send with the user's login. The page never sees the token. */
export type DiscoverCommunityRequest = {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  /** Path below `/v1/community/`, with its query. */
  readonly path: string;
  readonly body?: unknown;
  /** Set when a click started the request, so a missing login may open the sign-in page. */
  readonly signIn: boolean;
};

export type ShellToDiscoverMessage =
  | {
    readonly type: "hypit:context";
    readonly theme: ResolvedStudioTheme;
    readonly locale: string;
    readonly bg: string;
    readonly promptMode: DiscoverPromptMode;
    readonly transition?: DiscoverThemeTransition;
  }
  | {
    readonly type: "hypit:select-tab";
    readonly tab: string | null;
  }
  | {
    readonly type: "hypit:navigate";
    readonly route: string;
  }
  | {
    readonly type: "hypit:packs-state";
    readonly packs: readonly DiscoverPackState[];
    readonly installingPackIds: readonly string[];
  }
  | {
    readonly type: "hypit:response";
    readonly id: string;
    /** HTTP status, or 0 when the request got no answer. */
    readonly status: number;
    readonly body: unknown;
  }
  /** The login, profile, submissions or permissions changed, so what the page loaded for this user is out of date. */
  | { readonly type: "hypit:community-changed" };

export type DiscoverAction =
  | { readonly action: "copyPrompt"; readonly text: string; readonly copied?: boolean; readonly send?: boolean }
  | { readonly action: "openExternal"; readonly url: string }
  | { readonly action: "installPack"; readonly packId: string; readonly version?: number }
  | { readonly action: "newProjectFromPack"; readonly packId: string; readonly name?: string }
  | { readonly action: "openSubmit"; readonly packId?: string }
  | { readonly action: "editProfile" };

export type DiscoverToShellMessage =
  | { readonly type: "hypit:ready" }
  | { readonly type: "hypit:error" }
  /** `replace` is set when only a filter or a tab of the same view changed, which is no step in the history. */
  | { readonly type: "hypit:route"; readonly route: string; readonly replace: boolean }
  | { readonly type: "hypit:home-tabs"; readonly tabs: readonly DiscoverTab[]; readonly active: string | null }
  /** `request` is absent when the page asked for something Studio does not forward. */
  | { readonly type: "hypit:request"; readonly id: string; readonly request?: DiscoverCommunityRequest }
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

export function readDiscoverRouteFromSearch(search: string): string {
  try {
    const incoming = new URLSearchParams(search);
    const out = new URLSearchParams();
    for (const key of DISCOVER_ROUTE_QUERY_KEYS) {
      const value = incoming.get(key)?.trim();
      if (value && value.length > 0) out.set(key, value);
    }
    return out.toString();
  } catch {
    return "";
  }
}

export function buildDiscoverIframeUrl(
  baseUrl: string,
  context: {
    readonly theme: ResolvedStudioTheme;
    readonly locale: string;
    readonly bg: string;
    readonly tab?: string | null;
    readonly route?: string;
    readonly promptMode?: DiscoverPromptMode;
  },
): string {
  const url = new URL(baseUrl);
  url.searchParams.set("theme", context.theme);
  url.searchParams.set("locale", context.locale);
  url.searchParams.set("bg", context.bg);
  if (context.route) {
    const routeParams = new URLSearchParams(context.route);
    for (const key of DISCOVER_ROUTE_QUERY_KEYS) {
      const val = routeParams.get(key)?.trim();
      if (val && val.length > 0) url.searchParams.set(key, val);
    }
  } else if (context.tab) {
    url.searchParams.set("tab", context.tab);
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
    const params = new URLSearchParams(search);
    const view = params.get("view")?.trim();
    if (view === "community") return "community";
    if (view === "explore") return "explore";
    if (view === "pack" || view === "user" || view === "me") return null;
    const value = params.get("tab")?.trim() ?? "";
    if (value === "community") return "community";
    return value.length > 0 ? value : "explore";
  } catch {
    return "explore";
  }
}

export function syncDiscoverTabToUrl(tab: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const next = new URL(window.location.href);
    for (const key of DISCOVER_ROUTE_QUERY_KEYS) {
      next.searchParams.delete(key);
    }
    if (tab === "explore" || tab === "community") {
      if (tab === "community") next.searchParams.set("view", tab);
    } else if (tab && tab.length > 0) {
      next.searchParams.set("tab", tab);
    }
    const target = `${next.pathname}${next.search}${next.hash}`;
    if (target !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(null, "", target);
    }
  } catch {
    // Ignore history restrictions in sandboxed/opaque origins.
  }
}

export function syncDiscoverRouteToUrl(routeQuery: string, options: { readonly push?: boolean } = {}): void {
  if (typeof window === "undefined") return;
  try {
    const next = new URL(window.location.href);
    for (const key of DISCOVER_ROUTE_QUERY_KEYS) {
      next.searchParams.delete(key);
    }
    const parsed = new URLSearchParams(routeQuery);
    for (const key of DISCOVER_ROUTE_QUERY_KEYS) {
      const value = parsed.get(key)?.trim();
      if (!value) continue;
      if (key === "view" && value === "explore" && !parsed.get("section")) continue;
      next.searchParams.set(key, value);
    }
    const target = `${next.pathname}${next.search}${next.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (target === current) return;
    if (options.push) window.history.pushState(null, "", target);
    else window.history.replaceState(null, "", target);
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

function parseCommunityRequest(record: Readonly<Record<string, unknown>>): DiscoverCommunityRequest | undefined {
  const { method, path, body } = record;
  if (method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE") return undefined;
  if (typeof path !== "string" || path.length > MAX_COMMUNITY_PATH_LENGTH || !path.startsWith(COMMUNITY_API_PREFIX)) return undefined;
  let url: URL;
  try {
    url = new URL(path, "https://community.invalid");
  } catch {
    return undefined;
  }
  // Parsing resolves dot segments. An encoded slash would survive it and be resolved by the server instead.
  if (!url.pathname.startsWith(COMMUNITY_API_PREFIX) || /%(?:2f|5c)/iu.test(url.pathname)) return undefined;
  return {
    method,
    path: `${url.pathname.slice(COMMUNITY_API_PREFIX.length)}${url.search}`,
    ...(body === undefined ? {} : { body }),
    signIn: record.signIn === true,
  };
}

function parsePackId(raw: unknown): string | undefined {
  const packId = typeof raw === "string" ? raw.trim() : "";
  return isValidRemotePackId(packId) ? packId : undefined;
}

export function parseDiscoverMessage(raw: unknown): DiscoverToShellMessage | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  switch (record.type) {
    case "hypit:ready":
    case "hypit:error":
      return { type: record.type };
    case "hypit:route": {
      if (typeof record.route !== "string") return undefined;
      return { type: "hypit:route", route: readDiscoverRouteFromSearch(record.route), replace: record.replace === true };
    }
    case "hypit:home-tabs": {
      const tabs = normalizeTabs(record.tabs);
      if (tabs === undefined) return undefined;
      const active = typeof record.active === "string" && record.active.trim().length > 0
        ? record.active.trim()
        : null;
      return { type: "hypit:home-tabs", tabs, active };
    }
    case "hypit:request": {
      if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > MAX_REQUEST_ID_LENGTH) return undefined;
      const request = parseCommunityRequest(record);
      return { type: "hypit:request", id: record.id, ...(request === undefined ? {} : { request }) };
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
            ...(record.send === true ? { send: true } : {}),
          };
        }
        case "openExternal": {
          const parsed = parseHttpUrl(typeof record.url === "string" ? record.url : undefined);
          if (parsed === undefined) return undefined;
          return { type: "hypit:action", action: "openExternal", url: parsed.toString() };
        }
        case "installPack": {
          const packId = parsePackId(record.packId);
          if (packId === undefined) return undefined;
          const { version } = record;
          return {
            type: "hypit:action",
            action: "installPack",
            packId,
            ...(typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? { version } : {}),
          };
        }
        case "openSubmit": {
          const packId = parsePackId(record.packId);
          return { type: "hypit:action", action: "openSubmit", ...(packId === undefined ? {} : { packId }) };
        }
        case "editProfile":
          return { type: "hypit:action", action: "editProfile" };
        case "newProjectFromPack": {
          const packId = parsePackId(record.packId);
          if (packId === undefined) return undefined;
          const name = typeof record.name === "string" ? record.name.trim() : "";
          return { type: "hypit:action", action: "newProjectFromPack", packId, ...(name === "" ? {} : { name }) };
        }
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}
