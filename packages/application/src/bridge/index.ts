/**
 * Host Bridge v1 — shared, zero-dependency, browser-safe contract between:
 *   - External shells (Desktop Electron / Web app & Cloud Control Plane)
 *   - Hypit creation engine (`ApplicationHost` + Studio SPA)
 *
 * Strictly domain-agnostic and runtime-neutral: contains no Node built-ins and
 * no product-specific vocabularies.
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
export type SurfacePromptKind = "prompt" | "feedback" | "selection" | "pack";
export type SurfaceAccountAction = "signIn" | "billing" | "topUp";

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

/** Domain-neutral focus/selection anchor carried across Seam 1 and Seam 2. */
export interface SurfaceFocusTarget {
  /** Optional domain-local scope (for example an NLE composition ID or future Scene ID). */
  readonly scope?: string;
  /** Optional time anchor in seconds. */
  readonly at?: number;
  /** Optional focused or selected domain object IDs. */
  readonly ids?: readonly string[];
  /** Optional domain-specific extension details. */
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface SurfaceThemeTransition {
  readonly x: number;
  readonly y: number;
  readonly durationMs?: number;
}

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

// Shell -> Studio (2 messages)
export interface ShellNavigateMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "shell.navigate";
  readonly route: string;
  readonly focus?: SurfaceFocusTarget;
}

export interface ShellContextMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "shell.context";
  readonly theme: SurfaceTheme;
  readonly locale: string;
  readonly transition?: SurfaceThemeTransition;
}

export type ShellToSurfaceMessage = ShellNavigateMessage | ShellContextMessage;

// Studio -> Shell (3 messages)
export interface SurfacePromptMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "surface.prompt";
  readonly kind: SurfacePromptKind;
  readonly text: string;
  readonly submit?: boolean;
  readonly projectId?: string;
  readonly route?: string;
  readonly anchors?: SurfaceFocusTarget;
}

export interface SurfaceAccountMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "surface.account";
  readonly action: SurfaceAccountAction;
}

export interface SurfaceRouteMessage {
  readonly protocol: typeof SURFACE_BRIDGE_PROTOCOL;
  readonly type: "surface.route";
  readonly surfaceId: string;
  readonly route: string;
  readonly title: string;
  readonly projectId?: string;
  /** Open domain mode identifier (for example "canvas", "timeline", "comments"). */
  readonly mode?: string;
}

export type SurfaceToShellMessage =
  | SurfacePromptMessage
  | SurfaceAccountMessage
  | SurfaceRouteMessage;

export type SurfaceBridgeMessage =
  | SurfaceHandshakeMessage
  | ShellToSurfaceMessage
  | SurfaceToShellMessage;

/** Narrow Electron preload bridge exposed on `window.hypitSurfaceHost`. */
export interface SurfaceHostTransport {
  postMessage(message: SurfaceToShellMessage | SurfaceReadyMessage): void;
  onMessage(listener: (message: unknown) => void): () => void;
}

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

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSurfaceTheme(value: unknown): value is SurfaceTheme {
  return value === "light" || value === "dark";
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

export function parseSurfaceFocusTarget(value: unknown): SurfaceFocusTarget | undefined {
  if (!isPlainRecord(value)) return undefined;
  const scope = value.scope === undefined ? undefined : nonEmptyString(value.scope);
  if (value.scope !== undefined && scope === undefined) return undefined;

  let at: number | undefined;
  if (value.at !== undefined) {
    if (!isFiniteNumber(value.at) || value.at < 0) return undefined;
    at = value.at;
  }

  let ids: readonly string[] | undefined;
  if (value.ids !== undefined) {
    if (!Array.isArray(value.ids)) return undefined;
    const collected: string[] = [];
    for (const entry of value.ids) {
      const id = nonEmptyString(entry);
      if (id === undefined) return undefined;
      collected.push(id);
    }
    ids = collected;
  }

  let details: Readonly<Record<string, unknown>> | undefined;
  if (value.details !== undefined) {
    if (!isPlainRecord(value.details)) return undefined;
    details = { ...value.details };
  }

  return {
    ...(scope === undefined ? {} : { scope }),
    ...(at === undefined ? {} : { at }),
    ...(ids === undefined ? {} : { ids }),
    ...(details === undefined ? {} : { details }),
  };
}

export function isSurfaceFocusTarget(value: unknown): value is SurfaceFocusTarget {
  return parseSurfaceFocusTarget(value) !== undefined;
}

function parseThemeTransition(value: unknown): SurfaceThemeTransition | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y)) return undefined;
  if (value.durationMs !== undefined && (!isFiniteNumber(value.durationMs) || value.durationMs < 0)) {
    return undefined;
  }
  return {
    x: value.x,
    y: value.y,
    ...(value.durationMs === undefined ? {} : { durationMs: value.durationMs }),
  };
}

export function parseSurfaceHandshakeMessage(value: unknown): SurfaceHandshakeMessage | undefined {
  if (!isPlainRecord(value) || value.protocol !== SURFACE_BRIDGE_PROTOCOL) return undefined;
  if (value.type === "surface.ready") {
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
    if (!isSemanticRoute(value.route)) return undefined;
    const focus = value.focus === undefined ? undefined : parseSurfaceFocusTarget(value.focus);
    if (value.focus !== undefined && focus === undefined) return undefined;
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "shell.navigate",
      route: value.route,
      ...(focus === undefined ? {} : { focus }),
    };
  }
  if (value.type === "shell.context") {
    const locale = nonEmptyString(value.locale);
    if (!isSurfaceTheme(value.theme) || locale === undefined) return undefined;
    const transition = value.transition === undefined ? undefined : parseThemeTransition(value.transition);
    if (value.transition !== undefined && transition === undefined) return undefined;
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "shell.context",
      theme: value.theme,
      locale,
      ...(transition === undefined ? {} : { transition }),
    };
  }
  return undefined;
}

export function parseSurfaceToShellMessage(value: unknown): SurfaceToShellMessage | undefined {
  if (!isPlainRecord(value) || value.protocol !== SURFACE_BRIDGE_PROTOCOL) return undefined;
  if (value.type === "surface.prompt") {
    const kind = value.kind;
    if (kind !== "prompt" && kind !== "feedback" && kind !== "selection" && kind !== "pack") {
      return undefined;
    }
    if (typeof value.text !== "string" || value.text.length === 0) return undefined;
    if (value.submit !== undefined && typeof value.submit !== "boolean") return undefined;
    const projectId = value.projectId === undefined ? undefined : nonEmptyString(value.projectId);
    if (value.projectId !== undefined && projectId === undefined) return undefined;
    if (value.route !== undefined && !isSemanticRoute(value.route)) return undefined;
    const anchors = value.anchors === undefined ? undefined : parseSurfaceFocusTarget(value.anchors);
    if (value.anchors !== undefined && anchors === undefined) return undefined;
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "surface.prompt",
      kind,
      text: value.text,
      ...(value.submit === undefined ? {} : { submit: value.submit }),
      ...(projectId === undefined ? {} : { projectId }),
      ...(value.route === undefined ? {} : { route: value.route }),
      ...(anchors === undefined ? {} : { anchors }),
    };
  }
  if (value.type === "surface.account") {
    const action = value.action;
    if (action !== "signIn" && action !== "billing" && action !== "topUp") return undefined;
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "surface.account",
      action,
    };
  }
  if (value.type === "surface.route") {
    const surfaceId = nonEmptyString(value.surfaceId);
    if (surfaceId === undefined || !isSemanticRoute(value.route) || typeof value.title !== "string") {
      return undefined;
    }
    const projectId = value.projectId === undefined ? undefined : nonEmptyString(value.projectId);
    if (value.projectId !== undefined && projectId === undefined) return undefined;
    const mode = value.mode === undefined ? undefined : nonEmptyString(value.mode);
    if (value.mode !== undefined && mode === undefined) return undefined;
    return {
      protocol: SURFACE_BRIDGE_PROTOCOL,
      type: "surface.route",
      surfaceId,
      route: value.route,
      title: value.title,
      ...(projectId === undefined ? {} : { projectId }),
      ...(mode === undefined ? {} : { mode }),
    };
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
  if (instance === undefined || release === undefined || !isNonNegativeSafeInt(value.protocolVersion)) {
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
  const baseUrl = normalizeHttpOrigin(rawBaseUrl);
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

/** Standard JSON Schema (Draft 2020-12) covering all Host Bridge v1 contracts. */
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
        baseUrl: { type: "string", format: "uri" },
        account: { $ref: "#/$defs/ManagedCredentialAccount" },
      },
    },
    SurfaceTheme: {
      type: "string",
      enum: ["light", "dark"],
    },
    SurfaceFocusTarget: {
      type: "object",
      additionalProperties: false,
      properties: {
        scope: { type: "string", minLength: 1 },
        at: { type: "number", minimum: 0 },
        ids: { type: "array", items: { type: "string", minLength: 1 } },
        details: { type: "object", additionalProperties: true },
      },
    },
    SurfaceThemeTransition: {
      type: "object",
      additionalProperties: false,
      required: ["x", "y"],
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        durationMs: { type: "number", minimum: 0 },
      },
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
        focus: { $ref: "#/$defs/SurfaceFocusTarget" },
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
        transition: { $ref: "#/$defs/SurfaceThemeTransition" },
      },
    },
    SurfacePromptMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "kind", "text"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "surface.prompt" },
        kind: { type: "string", enum: ["prompt", "feedback", "selection", "pack"] },
        text: { type: "string", minLength: 1 },
        submit: { type: "boolean" },
        projectId: { type: "string", minLength: 1 },
        route: { type: "string", pattern: "^/([^/].*)?$" },
        anchors: { $ref: "#/$defs/SurfaceFocusTarget" },
      },
    },
    SurfaceAccountMessage: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "type", "action"],
      properties: {
        protocol: { const: SURFACE_BRIDGE_PROTOCOL },
        type: { const: "surface.account" },
        action: { type: "string", enum: ["signIn", "billing", "topUp"] },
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
        projectId: { type: "string", minLength: 1 },
        mode: { type: "string", minLength: 1 },
      },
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
      ],
    },
    SurfaceToShellMessage: {
      oneOf: [
        { $ref: "#/$defs/SurfacePromptMessage" },
        { $ref: "#/$defs/SurfaceAccountMessage" },
        { $ref: "#/$defs/SurfaceRouteMessage" },
      ],
    },
    SurfaceBridgeMessage: {
      oneOf: [
        { $ref: "#/$defs/SurfaceReadyMessage" },
        { $ref: "#/$defs/ShellHelloMessage" },
        { $ref: "#/$defs/ShellNavigateMessage" },
        { $ref: "#/$defs/ShellContextMessage" },
        { $ref: "#/$defs/SurfacePromptMessage" },
        { $ref: "#/$defs/SurfaceAccountMessage" },
        { $ref: "#/$defs/SurfaceRouteMessage" },
      ],
    },
  },
} as const;
