/**
 * Host Bridge v1 — shared, zero-dependency, browser-safe contract across two boundaries:
 *   - Seam 1 (Backend: Sandbox / OS Host <-> `hypit host` process):
 *       managed env vars, health/activeWork probe, rotating credential file,
 *       `/api/application/open`, and `/api/application/ws` shell control frames.
 *   - Seam 2 (Frontend: Chat Shell <-> Embedded Studio Surface, `hypit.surface.v1`):
 *       idempotent handshake (`surface.ready` <-> `shell.hello`),
 *       Shell -> Studio (`shell.navigate`, `shell.context`, `shell.ack`),
 *       Studio -> Shell (`surface.route`, `surface.prompt`).
 *
 * Runtime-neutral and zero-dependency: contains no Node built-ins and no `@hypit/*` imports.
 */

export const HOST_BRIDGE_VERSION = 1 as const;
export const SURFACE_BRIDGE_PROTOCOL = "hypit.surface.v1" as const;
export const MANAGED_CREDENTIAL_VERSION = 1 as const;
export const SURFACE_HOST_GLOBAL = "hypitSurfaceHost" as const;
export const HOST_ORIGINS_META_NAME = "hypit-host-origins" as const;

export const HOST_BRIDGE_ENV = {
  deployment: "HYPIT_DEPLOYMENT",
  hostManaged: "HYPIT_HOST_MANAGED",
  credentialFile: "HYPIT_CREDENTIAL_FILE",
  frameAncestors: "HYPIT_FRAME_ANCESTORS",
  trustedProxy: "HYPIT_TRUSTED_PROXY",
  noOpenBrowser: "HYPIT_NO_OPEN_BROWSER",
  dataRoot: "HYPIT_DATA_ROOT",
  cacheRoot: "HYPIT_CACHE_ROOT",
  projectsDir: "HYPIT_PROJECTS_DIR",
} as const;

export type HostBridgeEnvKey = (typeof HOST_BRIDGE_ENV)[keyof typeof HOST_BRIDGE_ENV];

export type HostDeploymentMode = "local" | "remote";
export type HostAccountMode = "oauth" | "managed";
export type SurfaceTheme = "light" | "dark";

// ── Seam 1: Backend host & control plane contracts ──────────────────────────

export interface HostHealthCapabilities {
  readonly deployment: HostDeploymentMode;
  readonly localFilesystem: boolean;
  readonly managedHost: boolean;
}

export interface HostHealthActiveWork {
  readonly inFlightRequests: number;
  readonly jobs: number;
  readonly activeCovers: number;
  readonly activeSurfaces: number;
  readonly activeRenderClients: number;
}

export interface HostHealthResponse {
  readonly service: "hypit.application";
  readonly instance: string;
  readonly release: string;
  readonly protocolVersion: number;
  readonly capabilities: HostHealthCapabilities;
  readonly activeWork: HostHealthActiveWork;
}

export interface ManagedCredentialAccount {
  readonly id: string;
  readonly email?: string;
  readonly name?: string;
}

export interface ManagedCredentialFileV1 {
  readonly version: typeof MANAGED_CREDENTIAL_VERSION;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly account?: ManagedCredentialAccount;
}

export interface HostOpenRequest {
  readonly root?: string;
  readonly projectId?: string;
  readonly mode?: string;
  readonly route?: string;
}

export interface HostOpenResponse {
  readonly route: string;
  readonly projectId?: string;
  readonly mode?: string;
  readonly url: string;
}

export interface HostSurfaceNavigateEvent {
  readonly kind: "surface.navigate";
  readonly route: string;
  readonly projectId?: string;
  readonly mode?: string;
  readonly invalidated: readonly ["application"];
}

export interface HostProjectDocumentChangedEvent {
  readonly kind: "project.document.changed";
  readonly project: string;
  readonly owner: string;
  readonly path: string;
  readonly revision?: string;
  readonly savedAt: string;
  readonly invalidated: readonly ["application"];
}

export interface HostGenericEvent {
  readonly kind: string;
  readonly invalidated?: readonly string[];
  readonly [key: string]: unknown;
}

export type HostWsEvent =
  | HostSurfaceNavigateEvent
  | HostProjectDocumentChangedEvent
  | HostGenericEvent;

export interface HostWsReadyMessage {
  readonly type: "ready";
  readonly instance: string;
  readonly release: string;
  readonly protocolVersion: number;
  readonly generation: number;
  readonly resync: boolean;
}

export interface HostWsPongMessage {
  readonly type: "pong";
  readonly generation: number;
}

export interface HostWsChangeMessage {
  readonly type: "change";
  readonly generation: number;
  readonly event: HostWsEvent;
}

export type HostWsServerMessage =
  | HostWsReadyMessage
  | HostWsPongMessage
  | HostWsChangeMessage;

// ── Seam 2: Frontend surface bridge (`hypit.surface.v1`) ────────────────────

// Handshake frames (idempotent)
export interface SurfaceReadyMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "surface.ready";
  readonly surfaceId: string;
  readonly route: string;
}

export interface ShellHelloMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "shell.hello";
  readonly theme: SurfaceTheme;
  readonly locale: string;
}

export type SurfaceHandshakeMessage = SurfaceReadyMessage | ShellHelloMessage;

// Shell -> Studio (3 messages)
export interface ShellNavigateMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "shell.navigate";
  readonly route: string;
}

export interface ShellContextMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "shell.context";
  readonly theme: SurfaceTheme;
  readonly locale: string;
  readonly durationMs?: number;
}

export type SurfaceAckStatus =
  | "accepted"
  | "duplicate"
  | "stale"
  | "readonly"
  | "invalid"
  | "unsupported";

export interface ShellAckMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "shell.ack";
  readonly eventId: string;
  readonly status: SurfaceAckStatus;
}

export type ShellToSurfaceMessage =
  | ShellNavigateMessage
  | ShellContextMessage
  | ShellAckMessage;

// Studio -> Shell (2 messages)
export interface SurfaceRouteMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "surface.route";
  readonly surfaceId: string;
  readonly route: string;
  readonly title: string;
}

export type SurfacePromptSource = "prompt" | "comment";

export interface SurfaceExactTime {
  readonly ticks: string;
  readonly timeBase: {
    readonly numerator: number;
    readonly denominator: number;
  };
}

export type SurfacePointTuple = readonly [number, number];

export interface SurfacePathMark {
  readonly kind: "path";
  readonly points: readonly SurfacePointTuple[];
  readonly color?: string;
}

export interface SurfaceBoxMark {
  readonly kind: "box";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly color?: string;
}

export interface SurfaceArrowMark {
  readonly kind: "arrow";
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly color?: string;
}

export interface SurfaceTextMark {
  readonly kind: "text";
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly size?: number;
  readonly color?: string;
}

export type SurfaceCommentMark =
  | SurfacePathMark
  | SurfaceBoxMark
  | SurfaceArrowMark
  | SurfaceTextMark;

export interface SurfaceComment {
  readonly id: string;
  readonly document: string;
  readonly composition: string;
  readonly at: SurfaceExactTime;
  readonly text: string;
  readonly marks?: readonly SurfaceCommentMark[];
  readonly resolved: boolean;
}

export interface SurfaceCommentContext {
  readonly projectId: string;
  readonly revision?: string;
  readonly comments: readonly SurfaceComment[];
}

export interface SurfaceTextPromptMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "surface.prompt";
  readonly eventId: string;
  readonly surfaceId: string;
  readonly source: "prompt";
  readonly text: string;
}

export interface SurfaceCommentPromptMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "surface.prompt";
  readonly eventId: string;
  readonly surfaceId: string;
  readonly source: "comment";
  readonly text: string;
  readonly commentContext: SurfaceCommentContext;
}

export type SurfacePromptMessage =
  | SurfaceTextPromptMessage
  | SurfaceCommentPromptMessage;

export type SurfaceToShellMessage =
  | SurfaceRouteMessage
  | SurfacePromptMessage;

export type SurfaceBridgeMessage =
  | SurfaceHandshakeMessage
  | ShellToSurfaceMessage
  | SurfaceToShellMessage;

/** Narrow Electron preload bridge exposed on `window.hypitSurfaceHost`. */
export interface SurfaceHostTransport {
  postMessage(message: SurfaceToShellMessage | SurfaceReadyMessage): void;
  onMessage(listener: (message: unknown) => void): () => void;
}

// ── Runtime parsers and origin validation ───────────────────────────────────

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSurfaceTheme(value: unknown): value is SurfaceTheme {
  return value === "light" || value === "dark";
}

function isSurfaceAckStatus(value: unknown): value is SurfaceAckStatus {
  return value === "accepted"
    || value === "duplicate"
    || value === "stale"
    || value === "readonly"
    || value === "invalid"
    || value === "unsupported";
}

function hasOnlyKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return false;
  }
  return true;
}

function isUnitCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function parseOptionalHexColor(value: unknown): { readonly ok: true; readonly color?: string } | { readonly ok: false } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/iu.test(value)) return { ok: false };
  return { ok: true, color: value.toLowerCase() };
}

function parseSurfaceExactTime(value: unknown): SurfaceExactTime | undefined {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ["ticks", "timeBase"])) return undefined;
  if (typeof value.ticks !== "string" || !/^(?:0|[1-9][0-9]*)$/u.test(value.ticks)) return undefined;
  if (!isPlainRecord(value.timeBase) || !hasOnlyKeys(value.timeBase, ["numerator", "denominator"])) return undefined;
  if (!isPositiveSafeInt(value.timeBase.numerator) || !isPositiveSafeInt(value.timeBase.denominator)) return undefined;
  return {
    ticks: value.ticks,
    timeBase: {
      numerator: value.timeBase.numerator,
      denominator: value.timeBase.denominator,
    },
  };
}

function parseSurfaceCommentMark(value: unknown): SurfaceCommentMark | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (value.kind === "path") {
    if (!hasOnlyKeys(value, ["kind", "points", "color"])) return undefined;
    if (!Array.isArray(value.points) || value.points.length < 2 || value.points.length > 512) return undefined;
    const points: SurfacePointTuple[] = [];
    for (const entry of value.points) {
      if (!Array.isArray(entry) || entry.length !== 2 || !isUnitCoordinate(entry[0]) || !isUnitCoordinate(entry[1])) {
        return undefined;
      }
      points.push([entry[0], entry[1]]);
    }
    const [firstX, firstY] = points[0]!;
    if (!points.some(([px, py]) => px !== firstX || py !== firstY)) return undefined;
    const parsedColor = parseOptionalHexColor(value.color);
    if (!parsedColor.ok) return undefined;
    return {
      kind: "path",
      points,
      ...(parsedColor.color === undefined ? {} : { color: parsedColor.color }),
    };
  }
  if (value.kind === "box") {
    if (!hasOnlyKeys(value, ["kind", "x", "y", "width", "height", "color"])) return undefined;
    if (
      !isUnitCoordinate(value.x)
      || !isUnitCoordinate(value.y)
      || !isUnitCoordinate(value.width)
      || !isUnitCoordinate(value.height)
    ) {
      return undefined;
    }
    if (value.width <= 0 || value.height <= 0 || value.x + value.width > 1 + 1e-6 || value.y + value.height > 1 + 1e-6) {
      return undefined;
    }
    const parsedColor = parseOptionalHexColor(value.color);
    if (!parsedColor.ok) return undefined;
    return {
      kind: "box",
      x: value.x,
      y: value.y,
      width: Math.min(value.width, 1 - value.x),
      height: Math.min(value.height, 1 - value.y),
      ...(parsedColor.color === undefined ? {} : { color: parsedColor.color }),
    };
  }
  if (value.kind === "arrow") {
    if (!hasOnlyKeys(value, ["kind", "x1", "y1", "x2", "y2", "color"])) return undefined;
    if (
      !isUnitCoordinate(value.x1)
      || !isUnitCoordinate(value.y1)
      || !isUnitCoordinate(value.x2)
      || !isUnitCoordinate(value.y2)
    ) {
      return undefined;
    }
    if (value.x1 === value.x2 && value.y1 === value.y2) return undefined;
    const parsedColor = parseOptionalHexColor(value.color);
    if (!parsedColor.ok) return undefined;
    return {
      kind: "arrow",
      x1: value.x1,
      y1: value.y1,
      x2: value.x2,
      y2: value.y2,
      ...(parsedColor.color === undefined ? {} : { color: parsedColor.color }),
    };
  }
  if (value.kind === "text") {
    if (!hasOnlyKeys(value, ["kind", "x", "y", "text", "size", "color"])) return undefined;
    if (!isUnitCoordinate(value.x) || !isUnitCoordinate(value.y)) return undefined;
    const text = nonEmptyString(value.text);
    if (text === undefined) return undefined;
    let size: number | undefined;
    if (value.size !== undefined) {
      if (!isFiniteNumber(value.size) || value.size < 0.01 || value.size > 0.25) return undefined;
      size = value.size;
    }
    const parsedColor = parseOptionalHexColor(value.color);
    if (!parsedColor.ok) return undefined;
    return {
      kind: "text",
      x: value.x,
      y: value.y,
      text,
      ...(size === undefined ? {} : { size }),
      ...(parsedColor.color === undefined ? {} : { color: parsedColor.color }),
    };
  }
  return undefined;
}

export function parseSurfaceComment(value: unknown): SurfaceComment | undefined {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ["id", "document", "composition", "at", "text", "marks", "resolved"])) {
    return undefined;
  }
  const id = nonEmptyString(value.id);
  const document = nonEmptyString(value.document);
  const composition = nonEmptyString(value.composition);
  const at = parseSurfaceExactTime(value.at);
  if (
    id === undefined
    || document === undefined
    || composition === undefined
    || at === undefined
    || typeof value.text !== "string"
    || typeof value.resolved !== "boolean"
  ) {
    return undefined;
  }
  const text = value.text.trim();
  let marks: SurfaceCommentMark[] | undefined;
  if (value.marks !== undefined) {
    if (!Array.isArray(value.marks) || value.marks.length === 0) return undefined;
    marks = [];
    for (const rawMark of value.marks) {
      const parsed = parseSurfaceCommentMark(rawMark);
      if (parsed === undefined) return undefined;
      marks.push(parsed);
    }
  }
  if (text.length === 0 && (marks === undefined || marks.length === 0)) return undefined;
  return {
    id,
    document,
    composition,
    at,
    text,
    ...(marks === undefined ? {} : { marks }),
    resolved: value.resolved,
  };
}

function parseSurfaceCommentContext(value: unknown): SurfaceCommentContext | undefined {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, ["projectId", "revision", "comments"])) return undefined;
  const projectId = nonEmptyString(value.projectId);
  if (projectId === undefined) return undefined;
  const revision = value.revision === undefined ? undefined : nonEmptyString(value.revision);
  if (value.revision !== undefined && revision === undefined) return undefined;
  if (!Array.isArray(value.comments) || value.comments.length === 0) return undefined;
  const comments: SurfaceComment[] = [];
  const seenIds = new Set<string>();
  for (const rawComment of value.comments) {
    const parsed = parseSurfaceComment(rawComment);
    if (parsed === undefined || seenIds.has(parsed.id)) return undefined;
    seenIds.add(parsed.id);
    comments.push(parsed);
  }
  return {
    projectId,
    ...(revision === undefined ? {} : { revision }),
    comments,
  };
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

export function isSemanticRoute(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//");
}

function normalizeHttpOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "*" || trimmed.includes("*")) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return undefined;
    if (parsed.search.length > 0 || parsed.hash.length > 0) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function normalizeCredentialBaseUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "*" || trimmed.includes("*")) return undefined;
  try {
    const parsed = new URL(trimmed);
    const allowedScheme = parsed.protocol === "https:"
      || (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname));
    if (!allowedScheme) return undefined;
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return undefined;
    if (parsed.search.length > 0 || parsed.hash.length > 0) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * Parse a space-separated list of trusted HTTP(S) origins (e.g. `HYPIT_FRAME_ANCESTORS`
 * or `<meta name="hypit-host-origins">`). Rejects wildcards, credentials, paths, and duplicates.
 */
export function parseAllowedOrigins(raw: string | undefined | null): readonly string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const origins: string[] = [];
  const seen = new Set<string>();
  for (const token of raw.trim().split(/\s+/u)) {
    const normalized = normalizeHttpOrigin(token);
    if (normalized === undefined || seen.has(normalized)) continue;
    seen.add(normalized);
    origins.push(normalized);
  }
  return origins;
}

export function isAllowedOrigin(
  origin: string | undefined | null,
  allowedOrigins: readonly string[],
): boolean {
  if (typeof origin !== "string" || allowedOrigins.length === 0) return false;
  const normalized = normalizeHttpOrigin(origin);
  if (normalized === undefined) return false;
  return allowedOrigins.includes(normalized);
}

export function parseSurfaceHandshakeMessage(value: unknown): SurfaceHandshakeMessage | undefined {
  if (!isPlainRecord(value) || value.protocol !== SURFACE_BRIDGE_PROTOCOL) return undefined;
  if (value.type === "surface.ready") {
    if (!hasOnlyKeys(value, ["protocol", "type", "surfaceId", "route"])) return undefined;
    const surfaceId = nonEmptyString(value.surfaceId);
    if (surfaceId === undefined || !isSemanticRoute(value.route)) return undefined;
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "surface.ready",
      surfaceId,
      route: value.route,
    };
  }
  if (value.type === "shell.hello") {
    if (!hasOnlyKeys(value, ["protocol", "type", "theme", "locale"])) return undefined;
    const locale = nonEmptyString(value.locale);
    if (!isSurfaceTheme(value.theme) || locale === undefined) return undefined;
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "shell.hello",
      theme: value.theme,
      locale,
    };
  }
  return undefined;
}

export function parseShellToSurfaceMessage(value: unknown): ShellToSurfaceMessage | undefined {
  if (!isPlainRecord(value) || value.protocol !== SURFACE_BRIDGE_PROTOCOL) return undefined;
  if (value.type === "shell.navigate") {
    if (!hasOnlyKeys(value, ["protocol", "type", "route"])) return undefined;
    if (!isSemanticRoute(value.route)) return undefined;
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "shell.navigate",
      route: value.route,
    };
  }
  if (value.type === "shell.context") {
    if (!hasOnlyKeys(value, ["protocol", "type", "theme", "locale", "durationMs"])) return undefined;
    const locale = nonEmptyString(value.locale);
    if (!isSurfaceTheme(value.theme) || locale === undefined) return undefined;
    if (value.durationMs !== undefined && (!isFiniteNumber(value.durationMs) || value.durationMs < 0)) {
      return undefined;
    }
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "shell.context",
      theme: value.theme,
      locale,
      ...(value.durationMs === undefined ? {} : { durationMs: value.durationMs }),
    };
  }
  if (value.type === "shell.ack") {
    if (!hasOnlyKeys(value, ["protocol", "type", "eventId", "status"])) return undefined;
    const eventId = nonEmptyString(value.eventId);
    if (eventId === undefined || !isSurfaceAckStatus(value.status)) return undefined;
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "shell.ack",
      eventId,
      status: value.status,
    };
  }
  return undefined;
}

export function parseSurfaceToShellMessage(value: unknown): SurfaceToShellMessage | undefined {
  if (!isPlainRecord(value) || value.protocol !== SURFACE_BRIDGE_PROTOCOL) return undefined;
  if (value.type === "surface.route") {
    if (!hasOnlyKeys(value, ["protocol", "type", "surfaceId", "route", "title"])) return undefined;
    const surfaceId = nonEmptyString(value.surfaceId);
    if (surfaceId === undefined || !isSemanticRoute(value.route) || typeof value.title !== "string") {
      return undefined;
    }
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "surface.route",
      surfaceId,
      route: value.route,
      title: value.title,
    };
  }
  if (value.type === "surface.prompt") {
    const eventId = nonEmptyString(value.eventId);
    const surfaceId = nonEmptyString(value.surfaceId);
    if (eventId === undefined || surfaceId === undefined) return undefined;
    if (typeof value.text !== "string" || value.text.trim().length === 0) return undefined;
    if (value.source === "prompt") {
      if (!hasOnlyKeys(value, ["protocol", "type", "eventId", "surfaceId", "source", "text"])) return undefined;
      return {
        protocol: SURFACE_BRIDGE_PROTOCOL,
        type: "surface.prompt",
        eventId,
        surfaceId,
        source: "prompt",
        text: value.text,
      };
    }
    if (value.source === "comment") {
      if (!hasOnlyKeys(value, ["protocol", "type", "eventId", "surfaceId", "source", "text", "commentContext"])) {
        return undefined;
      }
      const commentContext = parseSurfaceCommentContext(value.commentContext);
      if (commentContext === undefined) return undefined;
      return {
        protocol: SURFACE_BRIDGE_PROTOCOL,
        type: "surface.prompt",
        eventId,
        surfaceId,
        source: "comment",
        text: value.text,
        commentContext,
      };
    }
    return undefined;
  }
  return undefined;
}

export function parseSurfaceBridgeMessage(value: unknown): SurfaceBridgeMessage | undefined {
  return parseSurfaceHandshakeMessage(value)
    ?? parseShellToSurfaceMessage(value)
    ?? parseSurfaceToShellMessage(value);
}

export function parseHostHealthResponse(value: unknown): HostHealthResponse | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (value.service !== "hypit.application") return undefined;
  const instance = nonEmptyString(value.instance);
  const release = nonEmptyString(value.release);
  if (instance === undefined || release === undefined || !isPositiveSafeInt(value.protocolVersion)) {
    return undefined;
  }
  if (!isPlainRecord(value.capabilities) || !isPlainRecord(value.activeWork)) return undefined;
  const { deployment, localFilesystem, managedHost } = value.capabilities;
  if ((deployment !== "local" && deployment !== "remote")
    || typeof localFilesystem !== "boolean"
    || typeof managedHost !== "boolean") {
    return undefined;
  }
  const { inFlightRequests, jobs, activeCovers, activeSurfaces, activeRenderClients } = value.activeWork;
  if (!isNonNegativeSafeInt(inFlightRequests)
    || !isNonNegativeSafeInt(jobs)
    || !isNonNegativeSafeInt(activeCovers)
    || !isNonNegativeSafeInt(activeSurfaces)
    || !isNonNegativeSafeInt(activeRenderClients)) {
    return undefined;
  }
  return {
    service: "hypit.application",
    instance,
    release,
    protocolVersion: value.protocolVersion,
    capabilities: { deployment, localFilesystem, managedHost },
    activeWork: { inFlightRequests, jobs, activeCovers, activeSurfaces, activeRenderClients },
  };
}

export function parseManagedCredentialFile(value: unknown): ManagedCredentialFileV1 | undefined {
  if (!isPlainRecord(value) || value.version !== MANAGED_CREDENTIAL_VERSION) return undefined;
  const apiKey = nonEmptyString(value.apiKey);
  const rawBaseUrl = nonEmptyString(value.baseUrl);
  if (apiKey === undefined || rawBaseUrl === undefined) return undefined;
  const baseUrl = normalizeCredentialBaseUrl(rawBaseUrl);
  if (baseUrl === undefined) return undefined;
  let account: ManagedCredentialAccount | undefined;
  if (value.account !== undefined) {
    if (!isPlainRecord(value.account)) return undefined;
    const id = nonEmptyString(value.account.id);
    if (id === undefined) return undefined;
    const email = value.account.email === undefined ? undefined : nonEmptyString(value.account.email);
    if (value.account.email !== undefined && email === undefined) return undefined;
    const name = value.account.name === undefined ? undefined : nonEmptyString(value.account.name);
    if (value.account.name !== undefined && name === undefined) return undefined;
    account = {
      id,
      ...(email === undefined ? {} : { email }),
      ...(name === undefined ? {} : { name }),
    };
  }
  return {
    version: MANAGED_CREDENTIAL_VERSION,
    apiKey,
    baseUrl,
    ...(account === undefined ? {} : { account }),
  };
}

export function isManagedCredentialFile(value: unknown): value is ManagedCredentialFileV1 {
  return parseManagedCredentialFile(value) !== undefined;
}

export function parseHostOpenResponse(value: unknown): HostOpenResponse | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (!isSemanticRoute(value.route)) return undefined;
  const url = nonEmptyString(value.url);
  if (url === undefined) return undefined;
  const projectId = value.projectId === undefined ? undefined : nonEmptyString(value.projectId);
  if (value.projectId !== undefined && projectId === undefined) return undefined;
  const mode = value.mode === undefined ? undefined : nonEmptyString(value.mode);
  if (value.mode !== undefined && mode === undefined) return undefined;
  return {
    route: value.route,
    ...(projectId === undefined ? {} : { projectId }),
    ...(mode === undefined ? {} : { mode }),
    url,
  };
}

export function parseHostSurfaceNavigateEvent(value: unknown): HostSurfaceNavigateEvent | undefined {
  if (!isPlainRecord(value) || value.kind !== "surface.navigate") return undefined;
  if (!isSemanticRoute(value.route)) return undefined;
  const projectId = value.projectId === undefined ? undefined : nonEmptyString(value.projectId);
  if (value.projectId !== undefined && projectId === undefined) return undefined;
  const mode = value.mode === undefined ? undefined : nonEmptyString(value.mode);
  if (value.mode !== undefined && mode === undefined) return undefined;
  return {
    kind: "surface.navigate",
    route: value.route,
    ...(projectId === undefined ? {} : { projectId }),
    ...(mode === undefined ? {} : { mode }),
    invalidated: ["application"],
  };
}

export function parseHostProjectDocumentChangedEvent(value: unknown): HostProjectDocumentChangedEvent | undefined {
  if (!isPlainRecord(value) || value.kind !== "project.document.changed") return undefined;
  const project = nonEmptyString(value.project);
  const owner = nonEmptyString(value.owner);
  const path = nonEmptyString(value.path);
  const savedAt = nonEmptyString(value.savedAt);
  if (project === undefined || owner === undefined || path === undefined || savedAt === undefined) {
    return undefined;
  }
  const revision = value.revision === undefined ? undefined : nonEmptyString(value.revision);
  if (value.revision !== undefined && revision === undefined) return undefined;
  return {
    kind: "project.document.changed",
    project,
    owner,
    path,
    ...(revision === undefined ? {} : { revision }),
    savedAt,
    invalidated: ["application"],
  };
}

export function parseHostWsServerMessage(value: unknown): HostWsServerMessage | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (value.type === "ready") {
    const instance = nonEmptyString(value.instance);
    const release = nonEmptyString(value.release);
    if (
      instance === undefined
      || release === undefined
      || !isPositiveSafeInt(value.protocolVersion)
      || !isNonNegativeSafeInt(value.generation)
      || typeof value.resync !== "boolean"
    ) {
      return undefined;
    }
    return {
      type: "ready",
      instance,
      release,
      protocolVersion: value.protocolVersion,
      generation: value.generation,
      resync: value.resync,
    };
  }
  if (value.type === "pong") {
    if (!isNonNegativeSafeInt(value.generation)) return undefined;
    return { type: "pong", generation: value.generation };
  }
  if (value.type === "change") {
    if (!isNonNegativeSafeInt(value.generation) || !isPlainRecord(value.event)) return undefined;
    const kind = nonEmptyString(value.event.kind);
    if (kind === undefined) return undefined;
    if (kind === "surface.navigate") {
      const parsed = parseHostSurfaceNavigateEvent(value.event);
      if (parsed === undefined) return undefined;
      return { type: "change", generation: value.generation, event: parsed };
    }
    if (kind === "project.document.changed") {
      const parsed = parseHostProjectDocumentChangedEvent(value.event);
      if (parsed === undefined) return undefined;
      return { type: "change", generation: value.generation, event: parsed };
    }
    return {
      type: "change",
      generation: value.generation,
      event: { ...value.event, kind },
    };
  }
  return undefined;
}

/** Standard JSON Schema (Draft 2020-12) covering all Host Bridge v1 Seam 1 and Seam 2 contracts. */
export const hostBridgeJsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://hypit.ai/schemas/host-bridge.v1.schema.json",
  title: "Hypit Host Bridge v1",
  description: "Shared contract between external shells (Desktop / Web / Cloud Control Plane) and the Hypit engine.",
  $defs: {
    HostDeploymentMode: {
      type: "string",
      enum: ["local", "remote"],
    },
    HostAccountMode: {
      type: "string",
      enum: ["oauth", "managed"],
    },
    HostBridgeEnv: {
      type: "object",
      additionalProperties: false,
      properties: {
        HYPIT_DEPLOYMENT: { $ref: "#/$defs/HostDeploymentMode" },
        HYPIT_HOST_MANAGED: { type: "string", enum: ["1"] },
        HYPIT_CREDENTIAL_FILE: { type: "string", minLength: 1 },
        HYPIT_FRAME_ANCESTORS: { type: "string" },
        HYPIT_TRUSTED_PROXY: { type: "string", enum: ["1"] },
        HYPIT_NO_OPEN_BROWSER: { type: "string", enum: ["1"] },
        HYPIT_DATA_ROOT: { type: "string", minLength: 1 },
        HYPIT_CACHE_ROOT: { type: "string", minLength: 1 },
        HYPIT_PROJECTS_DIR: { type: "string", minLength: 1 },
      },
    },
    HostHealthCapabilities: {
      type: "object",
      additionalProperties: false,
      required: ["deployment", "localFilesystem", "managedHost"],
      properties: {
        deployment: { $ref: "#/$defs/HostDeploymentMode" },
        localFilesystem: { type: "boolean" },
        managedHost: { type: "boolean" },
      },
    },
    HostHealthActiveWork: {
      type: "object",
      additionalProperties: false,
      required: ["inFlightRequests", "jobs", "activeCovers", "activeSurfaces", "activeRenderClients"],
      properties: {
        inFlightRequests: { type: "integer", minimum: 0 },
        jobs: { type: "integer", minimum: 0 },
        activeCovers: { type: "integer", minimum: 0 },
        activeSurfaces: { type: "integer", minimum: 0 },
        activeRenderClients: { type: "integer", minimum: 0 },
      },
    },
    HostHealthResponse: {
      type: "object",
      additionalProperties: false,
      required: ["service", "instance", "release", "protocolVersion", "capabilities", "activeWork"],
      properties: {
        service: { const: "hypit.application" },
        instance: { type: "string", minLength: 1 },
        release: { type: "string", minLength: 1 },
        protocolVersion: { type: "integer", minimum: 1 },
        capabilities: { $ref: "#/$defs/HostHealthCapabilities" },
        activeWork: { $ref: "#/$defs/HostHealthActiveWork" },
      },
    },
    ManagedCredentialAccount: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1 },
        email: { type: "string", minLength: 1 },
        name: { type: "string", minLength: 1 },
      },
    },
    ManagedCredentialFileV1: {
      type: "object",
      additionalProperties: false,
      required: ["version", "apiKey", "baseUrl"],
      properties: {
        version: { const: MANAGED_CREDENTIAL_VERSION },
        apiKey: { type: "string", minLength: 1 },
        baseUrl: {
          type: "string",
          pattern: "^(?:https://[^/@\\s]+|http://(?:127\\.0\\.0\\.1|localhost|\\[::1\\])(?::\\d+)?)$",
        },
        account: { $ref: "#/$defs/ManagedCredentialAccount" },
      },
    },
    HostOpenRequest: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: { type: "string", minLength: 1 },
        projectId: { type: "string", minLength: 1 },
        mode: { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" },
        route: { type: "string", pattern: "^/([^/].*)?$" },
      },
    },
    HostOpenResponse: {
      type: "object",
      additionalProperties: false,
      required: ["route", "url"],
      properties: {
        route: { type: "string", pattern: "^/([^/].*)?$" },
        projectId: { type: "string", minLength: 1 },
        mode: { type: "string", minLength: 1 },
        url: { type: "string", minLength: 1 },
      },
    },
    HostSurfaceNavigateEvent: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "route", "invalidated"],
      properties: {
        kind: { const: "surface.navigate" },
        route: { type: "string", pattern: "^/([^/].*)?$" },
        projectId: { type: "string", minLength: 1 },
        mode: { type: "string", minLength: 1 },
        invalidated: {
          type: "array",
          prefixItems: [{ const: "application" }],
          minItems: 1,
          maxItems: 1,
        },
      },
    },
    HostProjectDocumentChangedEvent: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "project", "owner", "path", "savedAt", "invalidated"],
      properties: {
        kind: { const: "project.document.changed" },
        project: { type: "string", minLength: 1 },
        owner: { type: "string", minLength: 1 },
        path: { type: "string", minLength: 1 },
        revision: { type: "string", minLength: 1 },
        savedAt: { type: "string", minLength: 1 },
        invalidated: {
          type: "array",
          prefixItems: [{ const: "application" }],
          minItems: 1,
          maxItems: 1,
        },
      },
    },
    HostWsReadyMessage: {
      type: "object",
      additionalProperties: false,
      required: ["type", "instance", "release", "protocolVersion", "generation", "resync"],
      properties: {
        type: { const: "ready" },
        instance: { type: "string", minLength: 1 },
        release: { type: "string", minLength: 1 },
        protocolVersion: { type: "integer", minimum: 1 },
        generation: { type: "integer", minimum: 0 },
        resync: { type: "boolean" },
      },
    },
    HostWsPongMessage: {
      type: "object",
      additionalProperties: false,
      required: ["type", "generation"],
      properties: {
        type: { const: "pong" },
        generation: { type: "integer", minimum: 0 },
      },
    },
    HostWsChangeMessage: {
      type: "object",
      additionalProperties: false,
      required: ["type", "generation", "event"],
      properties: {
        type: { const: "change" },
        generation: { type: "integer", minimum: 0 },
        event: {
          type: "object",
          required: ["kind"],
          properties: {
            kind: { type: "string", minLength: 1 },
          },
          additionalProperties: true,
        },
      },
    },
    HostWsServerMessage: {
      oneOf: [
        { $ref: "#/$defs/HostWsReadyMessage" },
        { $ref: "#/$defs/HostWsPongMessage" },
        { $ref: "#/$defs/HostWsChangeMessage" },
      ],
    },
    SurfaceTheme: {
      type: "string",
      enum: ["light", "dark"],
    },
    SurfaceReadyMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "surfaceId", "route"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "surface.ready" },
        surfaceId: { type: "string", minLength: 1 },
        route: { type: "string", pattern: "^/([^/].*)?$" },
      },
    },
    ShellHelloMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "theme", "locale"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "shell.hello" },
        theme: { $ref: "#/$defs/SurfaceTheme" },
        locale: { type: "string", minLength: 1 },
      },
    },
    ShellNavigateMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "route"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "shell.navigate" },
        route: { type: "string", pattern: "^/([^/].*)?$" },
      },
    },
    ShellContextMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "theme", "locale"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "shell.context" },
        theme: { $ref: "#/$defs/SurfaceTheme" },
        locale: { type: "string", minLength: 1 },
        durationMs: { type: "number", minimum: 0 },
      },
    },
    SurfaceAckStatus: {
      type: "string",
      enum: ["accepted", "duplicate", "stale", "readonly", "invalid", "unsupported"],
    },
    ShellAckMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "eventId", "status"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "shell.ack" },
        eventId: { type: "string", minLength: 1 },
        status: { $ref: "#/$defs/SurfaceAckStatus" },
      },
    },
    SurfaceRouteMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "surfaceId", "route", "title"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "surface.route" },
        surfaceId: { type: "string", minLength: 1 },
        route: { type: "string", pattern: "^/([^/].*)?$" },
        title: { type: "string" },
      },
    },
    SurfaceExactTime: {
      type: "object",
      additionalProperties: false,
      required: ["ticks", "timeBase"],
      properties: {
        ticks: { type: "string", pattern: "^(0|[1-9][0-9]*)$" },
        timeBase: {
          type: "object",
          additionalProperties: false,
          required: ["numerator", "denominator"],
          properties: {
            numerator: { type: "integer", minimum: 1 },
            denominator: { type: "integer", minimum: 1 },
          },
        },
      },
    },
    SurfacePointTuple: {
      type: "array",
      prefixItems: [
        { type: "number", minimum: 0, maximum: 1 },
        { type: "number", minimum: 0, maximum: 1 },
      ],
      minItems: 2,
      maxItems: 2,
    },
    SurfacePathMark: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "points"],
      properties: {
        kind: { const: "path" },
        points: {
          type: "array",
          items: { $ref: "#/$defs/SurfacePointTuple" },
          minItems: 2,
          maxItems: 512,
        },
        color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
      },
    },
    SurfaceBoxMark: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "x", "y", "width", "height"],
      properties: {
        kind: { const: "box" },
        x: { type: "number", minimum: 0, maximum: 1 },
        y: { type: "number", minimum: 0, maximum: 1 },
        width: { type: "number", exclusiveMinimum: 0, maximum: 1 },
        height: { type: "number", exclusiveMinimum: 0, maximum: 1 },
        color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
      },
    },
    SurfaceArrowMark: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "x1", "y1", "x2", "y2"],
      properties: {
        kind: { const: "arrow" },
        x1: { type: "number", minimum: 0, maximum: 1 },
        y1: { type: "number", minimum: 0, maximum: 1 },
        x2: { type: "number", minimum: 0, maximum: 1 },
        y2: { type: "number", minimum: 0, maximum: 1 },
        color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
      },
    },
    SurfaceTextMark: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "x", "y", "text"],
      properties: {
        kind: { const: "text" },
        x: { type: "number", minimum: 0, maximum: 1 },
        y: { type: "number", minimum: 0, maximum: 1 },
        text: { type: "string", minLength: 1 },
        size: { type: "number", minimum: 0.01, maximum: 0.25 },
        color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
      },
    },
    SurfaceCommentMark: {
      oneOf: [
        { $ref: "#/$defs/SurfacePathMark" },
        { $ref: "#/$defs/SurfaceBoxMark" },
        { $ref: "#/$defs/SurfaceArrowMark" },
        { $ref: "#/$defs/SurfaceTextMark" },
      ],
    },
    SurfaceComment: {
      type: "object",
      additionalProperties: false,
      required: ["id", "document", "composition", "at", "text", "resolved"],
      properties: {
        id: { type: "string", minLength: 1 },
        document: { type: "string", minLength: 1 },
        composition: { type: "string", minLength: 1 },
        at: { $ref: "#/$defs/SurfaceExactTime" },
        text: { type: "string" },
        marks: {
          type: "array",
          items: { $ref: "#/$defs/SurfaceCommentMark" },
          minItems: 1,
        },
        resolved: { type: "boolean" },
      },
    },
    SurfaceCommentContext: {
      type: "object",
      additionalProperties: false,
      required: ["projectId", "comments"],
      properties: {
        projectId: { type: "string", minLength: 1 },
        revision: { type: "string", minLength: 1 },
        comments: {
          type: "array",
          items: { $ref: "#/$defs/SurfaceComment" },
          minItems: 1,
        },
      },
    },
    SurfaceTextPromptMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "eventId", "surfaceId", "source", "text"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "surface.prompt" },
        eventId: { type: "string", minLength: 1 },
        surfaceId: { type: "string", minLength: 1 },
        source: { const: "prompt" },
        text: { type: "string", minLength: 1 },
      },
    },
    SurfaceCommentPromptMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "eventId", "surfaceId", "source", "text", "commentContext"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "surface.prompt" },
        eventId: { type: "string", minLength: 1 },
        surfaceId: { type: "string", minLength: 1 },
        source: { const: "comment" },
        text: { type: "string", minLength: 1 },
        commentContext: { $ref: "#/$defs/SurfaceCommentContext" },
      },
    },
    SurfacePromptMessage: {
      oneOf: [
        { $ref: "#/$defs/SurfaceTextPromptMessage" },
        { $ref: "#/$defs/SurfaceCommentPromptMessage" },
      ],
    },
    SurfaceHandshakeMessage: {
      oneOf: [
        { $ref: "#/$defs/SurfaceReadyMessage" },
        { $ref: "#/$defs/ShellHelloMessage" },
      ],
    },
    ShellToSurfaceMessage: {
      oneOf: [
        { $ref: "#/$defs/ShellNavigateMessage" },
        { $ref: "#/$defs/ShellContextMessage" },
        { $ref: "#/$defs/ShellAckMessage" },
      ],
    },
    SurfaceToShellMessage: {
      oneOf: [
        { $ref: "#/$defs/SurfaceRouteMessage" },
        { $ref: "#/$defs/SurfacePromptMessage" },
      ],
    },
    SurfaceBridgeMessage: {
      oneOf: [
        { $ref: "#/$defs/SurfaceReadyMessage" },
        { $ref: "#/$defs/ShellHelloMessage" },
        { $ref: "#/$defs/ShellNavigateMessage" },
        { $ref: "#/$defs/ShellContextMessage" },
        { $ref: "#/$defs/ShellAckMessage" },
        { $ref: "#/$defs/SurfaceRouteMessage" },
        { $ref: "#/$defs/SurfacePromptMessage" },
      ],
    },
  },
} as const;
