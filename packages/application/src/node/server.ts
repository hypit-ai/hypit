import { isCapabilityProtocolId, type CapabilityProtocolId } from "@hypit/execution/model";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, stat, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { dirname, join, resolve, sep, win32 } from "node:path";
import { pipeline } from "node:stream/promises";
import { readProjectAssetEdit, type ProjectAssetMutationHooks } from "@hypit/media/asset/service";
import {
  applicationProtocolVersion,
  isValidExecutionConcurrency,
  MAX_EXECUTION_CONCURRENCY,
  MIN_EXECUTION_CONCURRENCY,
  workspaceRoute,
  workspaceSurfaceDescriptor,
  type AgentHandoffKind,
  type AgentHandoffStatus,
  type ApplicationHost,
  type ApplicationProductSession,
  type ApplicationProductSessionHandle,
  type ApplicationProjectLease,
} from "../index.js";
import {
  assertPackId,
  assertProjectRelativePath,
  defaultProjectWorkspaceMode,
  httpStatus,
  HypitError,
  hypitError,
  isValidPackId,
  parseLocalePreference,
  type ErrorCategory,
  type ProjectHost,
  type ProjectWorkspaceMode,
} from "@hypit/project";
import { findProjectCoverFile, type NodeProjectHost } from "@hypit/project/node";
import { openNodeFeedback } from "@hypit/project/comments/node";
import { adoptExecutionToProject } from "./adopt-execution.js";
import { serveApplicationEventStream } from "./event-stream.js";
import {
  importProjectAssetFile,
  inspectProjectAsset,
  inspectProjectComponents,
  listProjectComponentFiles,
  ProjectAssetNotFoundError,
  ProjectMediaPreviewVersionMismatchError,
  readProjectAssetMedia,
  readProjectAssetPreview,
  readProjectComponentFile,
  reinterpretProjectAsset,
  removeProjectAsset,
  removeProjectComponentPath,
  renameProjectAsset,
  writeProjectComponentFile,
} from "./project-inspect.js";
import { upgradeApplicationWebSocket, upgradeJsonWebSocket, type JsonWebSocketConnection } from "./ws.js";

export { applicationProtocolVersion };

export type NodeApplicationProductRequest = {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly session: ApplicationProductSession;
  readonly sessionHandle: ApplicationProductSessionHandle;
  readonly pathname: string;
  readonly url: URL;
  readonly signal: AbortSignal;
};

export type NodeApplicationProjectHttpRequest = {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly projectId: string;
  readonly namespace: string;
  readonly rest: string;
  readonly url: URL;
  readonly signal: AbortSignal;
  readonly session: ApplicationProductSession | undefined;
  readonly openProject: () => Promise<ApplicationProjectLease>;
};

export type NodeApplicationProductAdapter = {
  readonly product: string;
  /**
   * Whether a document subpath is a capability route: its unguessable address is the authorization.
   * Such a request skips Application authorization, reaches only an already open semantic session and
   * may serve only the bytes that address names, never project files or Host operations.
   */
  capabilityRoute?(pathname: string): boolean;
  handle(request: NodeApplicationProductRequest): Promise<boolean>;
  /** Optional project-scoped HTTP route handler under `/api/projects/:projectId/:namespace/*`. */
  handleProject?(request: NodeApplicationProjectHttpRequest): Promise<boolean>;
};

export type NodeApplicationHomeRequest = {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly pathname: string;
  readonly url: URL;
};

export type NodeApplicationHomeAdapter = {
  handle(request: NodeApplicationHomeRequest): Promise<boolean>;
};

export type NodeApplicationExecutionAdapter = {
  handle(request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<boolean>;
};

export type NodeApplicationRenderStageAdapter = {
  bindOrigin(origin: string): void;
  unbindOrigin(): void;
  handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
};

export type NodeApplicationRenderWorkerConnectionContext = {
  readonly isLoopback?: boolean;
};

export type NodeApplicationRenderWorkerAdapter = {
  handleConnection(
    connection: JsonWebSocketConnection,
    url: URL,
    context?: NodeApplicationRenderWorkerConnectionContext,
  ): void;
};

export type OpenNodeApplicationServerOptions = {
  readonly application: ApplicationHost;
  readonly closeApplication?: boolean;
  readonly products: readonly NodeApplicationProductAdapter[];
  /** Embedded local Execution HTTP router mounted under `/api/execution` and `/api/execution/*`. */
  readonly executionAdapter?: NodeApplicationExecutionAdapter;
  /** Capability-scoped same-origin RenderStage router mounted under `/__render-stage/:stageId/*`. */
  readonly renderStageAdapter?: NodeApplicationRenderStageAdapter;
  /** Remote browser Render Worker WebSocket bridge mounted under `/api/render-worker`. */
  readonly renderWorkerAdapter?: NodeApplicationRenderWorkerAdapter;
  readonly home?: NodeApplicationHomeAdapter;
  readonly hostname?: string;
  readonly port?: number;
  readonly allowPortFallback?: boolean;
  /** Optional primary local control socket (Unix Domain Socket on POSIX, Named Pipe on Windows). */
  readonly socketPath?: string;
  readonly token?: string;
  /** Require Bearer authorization even on loopback HTTP (automatically enabled for non-loopback bindings). */
  readonly requireAuth?: boolean;
  /** Hypit distribution release reported by health and the published address. */
  readonly release: string;
  /** Optional idle grace timeout in milliseconds before triggering graceful shutdown. */
  readonly idleTimeoutMs?: number;
  /** Cross-document media reference check invoked before removing assets or folders. */
  readonly offeringDetails?: import("./project-inspect.js").OfferingDetails;
  readonly assertMediaUnused?: (project: ProjectHost, assets: readonly { readonly path: string }[]) => Promise<void>;
  /** Cross-document path synchronization invoked when moving or renaming assets or folders. */
  readonly rewriteAssetPaths?: (project: ProjectHost, rewrites: ReadonlyMap<string, string>) => Promise<void>;
  /** Invoked when a graceful handover, stop request or idle timeout initiates shutdown. */
  readonly onShutdownRequested?: (reason: "handover" | "stop" | "idle") => void;
};

export type NodeApplicationServerAddress = {
  readonly instance: string;
  /** Hypit distribution release serving this address. */
  readonly release: string;
  readonly protocolVersion: number;
  readonly origin: string;
  readonly socket?: string;
  readonly token: string;
  readonly home?: string;
};

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

/** A failure of the Host itself, reported with the same envelope as an owner failure. */
function fail(response: ServerResponse, category: ErrorCategory, code: string, message: string): void {
  sendJson(response, httpStatus(category), { error: message, category, code, owner: "host", message });
}

function parseByteRange(raw: string, totalSize: number): { readonly start: number; readonly end: number } | undefined {
  const parsed = /^bytes=(\d*)-(\d*)$/u.exec(raw);
  if (parsed === null || totalSize <= 0) return undefined;
  const first = parsed[1]!;
  const last = parsed[2]!;
  if (first === "") {
    const suffix = Number(last);
    return Number.isSafeInteger(suffix) && suffix > 0 ? { start: Math.max(0, totalSize - suffix), end: totalSize - 1 } : undefined;
  }
  const start = Number(first);
  const end = last === "" ? totalSize - 1 : Math.min(Number(last), totalSize - 1);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end ? { start, end } : undefined;
}

type RangeMediaPayload =
  | { readonly kind: "buffered"; readonly bytes: Uint8Array }
  | { readonly kind: "file"; readonly path: string; readonly size?: number };

async function sendRangeMediaResponse(
  request: IncomingMessage,
  response: ServerResponse,
  options: {
    readonly payload: RangeMediaPayload;
    readonly mediaType: string;
    readonly etagHeader: string;
    readonly cacheControl: string;
    readonly metadataHeaders?: Readonly<Record<string, string>>;
  },
): Promise<void> {
  const { payload, mediaType, etagHeader, cacheControl, metadataHeaders } = options;
  const ifNoneMatch = request.headers["if-none-match"];
  const matchedEtag = ifNoneMatch !== undefined && ifNoneMatch.split(",").some(token => {
    const trimmed = token.trim();
    return trimmed === "*" || trimmed === etagHeader || trimmed === `W/${etagHeader}`;
  });
  if (request.headers.range === undefined && matchedEtag) {
    response.writeHead(304, { "cache-control": cacheControl, etag: etagHeader, ...(metadataHeaders ?? {}) });
    response.end();
    return;
  }
  const size = payload.kind === "buffered"
    ? payload.bytes.byteLength
    : (payload.size ?? (await stat(payload.path)).size);
  const requested = request.headers.range;
  const selected = requested === undefined ? undefined : parseByteRange(requested, size);
  if (requested !== undefined && selected === undefined) {
    response.writeHead(416, { "content-range": `bytes */${size}`, "cache-control": "no-store" });
    response.end();
    return;
  }
  const contentLength = selected === undefined ? size : selected.end - selected.start + 1;
  response.writeHead(selected === undefined ? 200 : 206, {
    "content-type": mediaType,
    "cache-control": cacheControl,
    etag: etagHeader,
    "accept-ranges": "bytes",
    "content-length": contentLength,
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
    ...(metadataHeaders ?? {}),
    ...(selected === undefined ? {} : { "content-range": `bytes ${selected.start}-${selected.end}/${size}` }),
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  if (payload.kind === "buffered") {
    response.end(selected === undefined ? payload.bytes : payload.bytes.subarray(selected.start, selected.end + 1));
    return;
  }
  const stream = createReadStream(payload.path, selected === undefined ? undefined : { start: selected.start, end: selected.end });
  response.once("close", () => stream.destroy());
  try {
    await pipeline(stream, response);
  } catch (error) {
    if (!response.destroyed && !request.destroyed) throw error;
  }
}

function sendRedirect(response: ServerResponse, location: string, headers: Record<string, string> = {}): void {
  response.writeHead(302, {
    location,
    "cache-control": "no-store",
    ...headers,
  });
  response.end();
}

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 1024 * 1024) throw new HypitError("invalid-request", "payload-too-large", "Application request exceeds one megabyte.");
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch (cause) {
    throw new HypitError("invalid-request", "invalid-json", "Application request body must be JSON.", { cause });
  }
}

function record(value: unknown, subject: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HypitError("invalid-request", "invalid-request", `${subject} must be an object.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function pathPart(value: string, subject: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch (cause) {
    throw new HypitError("invalid-request", "invalid-request", `${subject} is invalid.`, { cause });
  }
  if (decoded.length === 0 || decoded.includes("/")) {
    throw new HypitError("invalid-request", "invalid-request", `${subject} is invalid.`);
  }
  return decoded;
}

function secretsEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseWorkspaceMode(raw: string | null | undefined): ProjectWorkspaceMode | undefined {
  if (raw === "canvas" || raw === "timeline" || raw === "comments") return raw;
  return undefined;
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return false;
  const lower = hostHeader.trim().toLowerCase();
  return /^127\.0\.0\.1(?::\d+)?$/u.test(lower)
    || /^localhost(?::\d+)?$/u.test(lower)
    || /^\[::1\](?::\d+)?$/u.test(lower);
}

function isValidHostHeader(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return false;
  const trimmed = hostHeader.trim();
  if (trimmed.length === 0 || trimmed.length > 255) return false;
  if (/[\s/\\@#?]/u.test(trimmed)) return false;
  try {
    const parsed = new URL(`http://${trimmed}`);
    return parsed.hostname.length > 0 && parsed.host.toLowerCase() === trimmed.toLowerCase();
  } catch {
    return false;
  }
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (cookieHeader === undefined) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return undefined;
}

const WS_BEARER_PROTOCOL_PREFIX = "hypit-bearer.";
const WS_TICKET_TTL_MS = 30_000;
const WS_TICKET_LIMIT = 256;

export class NodeApplicationServer {
  readonly application: ApplicationHost;
  readonly instance: string;
  readonly token: string;
  readonly #hostname: string;
  readonly #isLoopbackBind: boolean;
  readonly #requireAuth: boolean;
  readonly #wsTickets = new Map<string, number>();
  readonly #release: string;
  readonly #port: number;
  readonly #allowPortFallback: boolean;
  readonly #socketPath: string | undefined;
  readonly #idleTimeoutMs: number | undefined;
  readonly #onShutdownRequested: ((reason: "handover" | "stop" | "idle") => void) | undefined;
  readonly #products = new Map<string, NodeApplicationProductAdapter>();
  readonly #home: NodeApplicationHomeAdapter | undefined;
  readonly #executionAdapter: NodeApplicationExecutionAdapter | undefined;
  readonly #renderStageAdapter: NodeApplicationRenderStageAdapter | undefined;
  readonly #renderWorkerAdapter: NodeApplicationRenderWorkerAdapter | undefined;
  readonly #offeringDetails: OpenNodeApplicationServerOptions["offeringDetails"];
  readonly #assertMediaUnused: ((project: ProjectHost, assets: readonly { readonly path: string }[]) => Promise<void>) | undefined;
  readonly #rewriteAssetPaths: ((project: ProjectHost, rewrites: ReadonlyMap<string, string>) => Promise<void>) | undefined;
  readonly #server: Server;
  readonly #socketServer: Server | undefined;
  readonly #shutdown = new AbortController();
  readonly #closeApplication: boolean;
  readonly #projectLeases = new Set<string>();
  readonly #headlessSessions = new Set<ApplicationProductSessionHandle>();
  readonly #unsubscribeIdle: (() => void) | undefined;
  #inFlightRequests = 0;
  #wsConnections = 0;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #draining = false;
  #address: NodeApplicationServerAddress | undefined;
  #listenPromise: Promise<NodeApplicationServerAddress> | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(options: OpenNodeApplicationServerOptions) {
    this.application = options.application;
    this.#closeApplication = options.closeApplication === true;
    this.instance = `application_${randomUUID()}`;
    this.#hostname = options.hostname ?? "127.0.0.1";
    const isLoopbackBind = this.#hostname === "127.0.0.1" || this.#hostname === "localhost" || this.#hostname === "::1";
    this.#isLoopbackBind = isLoopbackBind;
    this.#requireAuth = options.requireAuth === true || !isLoopbackBind;
    this.#release = options.release;
    this.#port = options.port ?? 0;
    this.#allowPortFallback = options.allowPortFallback === true;
    this.#socketPath = options.socketPath;
    this.#idleTimeoutMs = options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0
      ? options.idleTimeoutMs
      : undefined;
    this.#onShutdownRequested = options.onShutdownRequested;
    this.token = options.token ?? randomBytes(32).toString("base64url");
    this.#home = options.home;
    this.#executionAdapter = options.executionAdapter;
    this.#renderStageAdapter = options.renderStageAdapter;
    this.#renderWorkerAdapter = options.renderWorkerAdapter;
    this.#offeringDetails = options.offeringDetails;
    this.#assertMediaUnused = options.assertMediaUnused;
    this.#rewriteAssetPaths = options.rewriteAssetPaths;
    if (this.token.length < 32) throw new Error("Application server token is too short.");
    for (const product of options.products) {
      if (this.#products.has(product.product)) {
        throw new Error(`Application server repeats Product adapter ${product.product}.`);
      }
      this.#products.set(product.product, product);
    }
    const dispatch = (trustedSocket: boolean) => async (request: IncomingMessage, response: ServerResponse) => {
      this.#inFlightRequests += 1;
      this.#clearIdleTimer();
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.#inFlightRequests = Math.max(0, this.#inFlightRequests - 1);
        this.#scheduleIdleCheck();
      };
      response.once("close", done);
      response.once("finish", done);
      try {
        await this.#handle(request, response, trustedSocket);
      } catch (error) {
        if (response.destroyed) return;
        if (response.headersSent) { response.destroy(); return; }
        const envelope = hypitError(error, "host");
        sendJson(response, httpStatus(envelope.category), { error: envelope.message, ...envelope });
      } finally {
        if (response.writableEnded || response.destroyed) done();
      }
    };
    this.#server = createServer(dispatch(false));
    this.#socketServer = this.#socketPath === undefined ? undefined : createServer(dispatch(true));
    const handleUpgrade = (trustedSocket: boolean) => (request: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
      if (!trustedSocket && !this.#isAllowedHost(request.headers.host)) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const hostHeader = trustedSocket ? "127.0.0.1" : (request.headers.host ?? this.#hostname);
      const url = new URL(request.url ?? "/", `http://${hostHeader}`);
      if (url.pathname !== "/api/application/ws" && url.pathname !== "/api/render-worker") {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const selectedProtocol = this.#extractWsBearerProtocol(request);
      if (!this.#authorized(request, trustedSocket, true, url, selectedProtocol)) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      if (this.#draining) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      if (url.pathname === "/api/render-worker") {
        if (this.#renderWorkerAdapter === undefined) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        this.#wsConnections += 1;
        this.#clearIdleTimer();
        const connection = upgradeJsonWebSocket({
          request,
          socket,
          head,
          maxMessageBytes: 32 * 1024 * 1024,
          heartbeatIntervalMs: 15_000,
          ...(selectedProtocol === undefined ? {} : { selectedProtocol }),
          signal: this.#shutdown.signal,
          onDisconnect: () => {
            this.#wsConnections = Math.max(0, this.#wsConnections - 1);
            this.#scheduleIdleCheck();
          },
        });
        if (connection === undefined) {
          this.#wsConnections = Math.max(0, this.#wsConnections - 1);
          this.#scheduleIdleCheck();
          return;
        }
        const remoteAddress = request.socket.remoteAddress ?? "";
        const forwarded = typeof request.headers["x-forwarded-for"] === "string"
          && request.headers["x-forwarded-for"].trim().length > 0;
        const isLoopback = !forwarded && (
          trustedSocket
          || remoteAddress === "127.0.0.1"
          || remoteAddress === "::1"
          || remoteAddress === "::ffff:127.0.0.1"
        );
        this.#renderWorkerAdapter.handleConnection(connection, url, { isLoopback });
        return;
      }
      const sinceRaw = url.searchParams.get("since");
      const sinceParsed = sinceRaw !== null && /^\d+$/u.test(sinceRaw) ? Number(sinceRaw) : undefined;
      this.#wsConnections += 1;
      this.#clearIdleTimer();
      const accepted = upgradeApplicationWebSocket({
        request,
        socket,
        head,
        application: this.application,
        instance: this.instance,
        release: this.#release,
        protocolVersion: applicationProtocolVersion,
        ...(sinceParsed === undefined ? {} : { since: sinceParsed }),
        ...(selectedProtocol === undefined ? {} : { selectedProtocol }),
        signal: this.#shutdown.signal,
        onDisconnect: () => {
          this.#wsConnections = Math.max(0, this.#wsConnections - 1);
          this.#scheduleIdleCheck();
        },
      });
      if (!accepted) {
        this.#wsConnections = Math.max(0, this.#wsConnections - 1);
        this.#scheduleIdleCheck();
      }
    };
    this.#server.on("upgrade", handleUpgrade(false));
    this.#socketServer?.on("upgrade", handleUpgrade(true));
    if (this.#idleTimeoutMs !== undefined) {
      this.#unsubscribeIdle = this.application.subscribe(() => this.#scheduleIdleCheck());
    }
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #isIdle(): boolean {
    if (this.#inFlightRequests > 0 || this.#wsConnections > 0) return false;
    const active = this.application.activeWorkSummary();
    return active.projectLeases === 0 && active.sessions === 0 && active.jobs === 0;
  }

  #scheduleIdleCheck(): void {
    this.#clearIdleTimer();
    if (this.#idleTimeoutMs === undefined || this.#draining || this.#shutdown.signal.aborted) return;
    if (!this.#isIdle()) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#draining || this.#shutdown.signal.aborted || !this.#isIdle()) return;
      this.#draining = true;
      if (this.#onShutdownRequested !== undefined) this.#onShutdownRequested("idle");
      else void this.close();
    }, this.#idleTimeoutMs);
  }

  #isAllowedHost(hostHeader: string | undefined): boolean {
    return this.#isLoopbackBind ? isLoopbackHost(hostHeader) : isValidHostHeader(hostHeader);
  }

  #hasBearerAuth(request: IncomingMessage, trustedSocket = false): boolean {
    if (trustedSocket) return true;
    const auth = request.headers.authorization;
    if (auth === undefined || !auth.startsWith("Bearer ")) return false;
    return secretsEqual(auth.slice("Bearer ".length), this.token);
  }

  #extractWsBearerProtocol(request: IncomingMessage): string | undefined {
    const header = request.headers["sec-websocket-protocol"];
    if (typeof header !== "string") return undefined;
    for (const raw of header.split(",")) {
      const token = raw.trim();
      if (!token.startsWith(WS_BEARER_PROTOCOL_PREFIX)) continue;
      const secret = token.slice(WS_BEARER_PROTOCOL_PREFIX.length);
      if (secret.length > 0 && secretsEqual(secret, this.token)) {
        return token;
      }
    }
    return undefined;
  }

  #matchesRequestOrigin(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    const host = request.headers.host?.trim().toLowerCase();
    if (typeof origin !== "string" || host === undefined || host.length === 0) return false;
    try {
      const parsed = new URL(origin);
      return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }

  #hasCookieAuth(request: IncomingMessage, isWebSocket = false): boolean {
    const cookieToken = readCookieValue(request.headers.cookie, "hypit_auth");
    if (cookieToken === undefined || !secretsEqual(cookieToken, this.token)) return false;
    const method = request.method ?? "GET";
    if (isWebSocket || (method !== "GET" && method !== "HEAD" && method !== "OPTIONS")) {
      const secFetchSite = request.headers["sec-fetch-site"];
      if (typeof secFetchSite === "string" && secFetchSite !== "same-origin" && secFetchSite !== "none") {
        return false;
      }
      return this.#matchesRequestOrigin(request);
    }
    return true;
  }

  #issueWsTicket(): { readonly ticket: string; readonly expiresAt: number } {
    const now = Date.now();
    for (const [key, exp] of this.#wsTickets) {
      if (exp <= now) this.#wsTickets.delete(key);
    }
    while (this.#wsTickets.size >= WS_TICKET_LIMIT) {
      const oldest = this.#wsTickets.keys().next().value;
      if (oldest === undefined) break;
      this.#wsTickets.delete(oldest);
    }
    const ticket = randomBytes(24).toString("base64url");
    const expiresAt = now + WS_TICKET_TTL_MS;
    this.#wsTickets.set(ticket, expiresAt);
    return { ticket, expiresAt };
  }

  #consumeWsTicket(url: URL): boolean {
    const candidate = url.searchParams.get("ticket")?.trim();
    if (candidate === undefined || candidate.length === 0) return false;
    const exp = this.#wsTickets.get(candidate);
    if (exp === undefined) return false;
    this.#wsTickets.delete(candidate);
    return exp > Date.now();
  }

  /**
   * Zero-friction local loopback browser guard (OWASP Fetch Metadata + strict Host + Origin).
   * Blocks DNS Rebinding, cross-site CSRF, and cross-origin WebSockets without requiring local
   * login tokens or unlock codes on single-user loopback bindings.
   */
  #isTrustedLoopbackBrowser(request: IncomingMessage, isWebSocket = false): boolean {
    if (this.#requireAuth) return false;
    if (!isLoopbackHost(request.headers.host)) return false;
    const secFetchSite = request.headers["sec-fetch-site"];
    if (typeof secFetchSite === "string" && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      return false;
    }
    const origin = request.headers.origin;
    if (typeof origin === "string" && this.#address !== undefined && origin !== this.#address.origin) {
      return false;
    }
    if (isWebSocket) {
      return typeof origin === "string" && this.#address !== undefined && origin === this.#address.origin;
    }
    const method = request.method ?? "GET";
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const sameOriginMeta = secFetchSite === "same-origin";
      const sameOriginHeader = typeof origin === "string" && this.#address !== undefined && origin === this.#address.origin;
      return sameOriginMeta || sameOriginHeader;
    }
    return true;
  }

  #authorized(
    request: IncomingMessage,
    trustedSocket = false,
    isWebSocket = false,
    url?: URL,
    selectedProtocol?: string,
  ): boolean {
    if (this.#hasBearerAuth(request, trustedSocket)) return true;
    if (this.#hasCookieAuth(request, isWebSocket)) return true;
    if (isWebSocket && selectedProtocol !== undefined) return true;
    if (isWebSocket && url !== undefined && this.#consumeWsTicket(url)) return true;
    return this.#isTrustedLoopbackBrowser(request, isWebSocket);
  }

  async #handleDeepLinkOpen(request: IncomingMessage, response: ServerResponse, url: URL, trustedSocket: boolean): Promise<boolean> {
    if (request.method !== "GET" || url.pathname !== "/open") return false;
    if (!this.#authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required. Launch Hypit via hypit open or your shell.");
      return true;
    }
    const root = url.searchParams.get("root")?.trim();
    const idParam = url.searchParams.get("project")?.trim();
    const mode = parseWorkspaceMode(url.searchParams.get("mode")?.trim());

    let projectId = idParam;
    if (root) {
      const registered = await this.application.registerProject(root);
      projectId = registered.id;
    }
    if (!projectId) {
      sendRedirect(response, "/new-tab");
      return true;
    }
    sendRedirect(response, workspaceRoute(projectId, mode ?? defaultProjectWorkspaceMode));
    return true;
  }

  async #handleControl(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    trustedSocket: boolean,
  ): Promise<boolean> {
    if (!url.pathname.startsWith("/api/application")) return false;
    if (!this.#authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/handover") {
      if (!this.#hasBearerAuth(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Programmatic authorization is required for Host handover.");
        return true;
      }
      const raw = await jsonBody(request).catch(() => ({}));
      const body = raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? raw as { readonly reason?: unknown; readonly force?: unknown }
        : {};
      const reason = body.reason === "stop" ? "stop" : "handover";
      const force = body.force === true;
      const active = this.application.activeWorkSummary();
      if (!force && active.retainedSessions > 0) {
        fail(
          response,
          "conflict",
          "handover-blocked",
          `${active.retainedSessions} active session(s) hold unsaved edits or running work. Save changes or pass force to stop.`,
        );
        return true;
      }
      this.#draining = true;
      this.#renderStageAdapter?.unbindOrigin();
      this.#clearIdleTimer();
      sendJson(response, 202, {
        status: "draining",
        reason,
        instance: this.instance,
        release: this.#release,
        protocolVersion: applicationProtocolVersion,
      });
      setImmediate(() => {
        if (this.#onShutdownRequested !== undefined) this.#onShutdownRequested(reason);
        else void this.close();
      });
      return true;
    }
    if (request.method === "GET" && url.pathname === "/api/application") {
      await Promise.all([
        this.application.refreshDiscoveredProjects().catch(() => undefined),
        this.application.refreshAccount(AbortSignal.timeout(1_200)).catch(() => undefined),
        this.application.refreshExecution(AbortSignal.timeout(1_200)).catch(() => undefined),
      ]);
      sendJson(response, 200, this.application.observe());
      return true;
    }
    if (request.method === "GET" && url.pathname === "/api/application/hardware") {
      const hardware = await this.application.hardwareProfile();
      if (hardware === undefined) {
        fail(response, "unavailable", "runtime-unavailable", "Local media runtime is unavailable on this Host.");
        return true;
      }
      sendJson(response, 200, hardware);
      return true;
    }
    if (request.method === "GET" && url.pathname === "/api/application/jobs") {
      sendJson(response, 200, { jobs: this.application.jobs.observe() });
      return true;
    }
    const cancelJobMatch = /^\/api\/application\/jobs\/([^/]+)\/cancel$/u.exec(url.pathname);
    if (request.method === "POST" && cancelJobMatch !== null) {
      const jobId = pathPart(cancelJobMatch[1]!, "Application job id");
      const cancelled = await this.application.jobs.cancel(jobId);
      if (!cancelled) {
        fail(response, "not-found", "job-not-cancellable", `Active cancellable job ${jobId} was not found.`);
        return true;
      }
      sendJson(response, 200, { id: jobId, cancelled: true });
      return true;
    }
    if (request.method === "GET" && url.pathname === "/api/application/account") {
      const account = await this.application.refreshAccount(AbortSignal.timeout(3_000)).catch(() => this.application.account());
      sendJson(response, 200, account);
      return true;
    }
    if (request.method === "GET" && url.pathname === "/api/application/account/avatar") {
      const avatar = await this.application.fetchAccountAvatar(AbortSignal.timeout(8_000)).catch(() => undefined);
      if (avatar === undefined) {
        fail(response, "not-found", "avatar-unavailable", "Account avatar is unavailable.");
        return true;
      }
      response.writeHead(200, {
        "content-type": avatar.contentType,
        "content-length": avatar.bytes.byteLength,
        "cache-control": "private, max-age=3600, stale-while-revalidate=86400",
        "x-content-type-options": "nosniff",
      });
      response.end(avatar.bytes);
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/account/refresh") {
      const account = await this.application.refreshAccount(AbortSignal.timeout(5_000), { force: true });
      await this.application.refreshExecution(AbortSignal.timeout(2_000)).catch(() => undefined);
      sendJson(response, 200, { account });
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/account/login") {
      const raw = await jsonBody(request).catch(() => ({}));
      const body = raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? raw as { readonly manual?: unknown }
        : {};
      const attempt = await this.application.beginAccountLogin({
        ...(body.manual === true ? { manual: true } : {}),
      });
      sendJson(response, 201, { attempt, account: this.application.account() });
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/account/login/complete") {
      const raw = await jsonBody(request);
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        fail(response, "invalid-request", "invalid-request", "Expected a JSON object with id and code.");
        return true;
      }
      const body = raw as { readonly id?: unknown; readonly code?: unknown };
      if (typeof body.id !== "string" || typeof body.code !== "string" || body.code.trim().length === 0) {
        fail(response, "invalid-request", "invalid-request", "Authorization id and code#state are required.");
        return true;
      }
      const account = await this.application.completeAccountLogin(body.id, body.code);
      sendJson(response, 200, { account });
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/account/login/cancel") {
      const raw = await jsonBody(request).catch(() => ({}));
      const body = raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? raw as { readonly id?: unknown }
        : {};
      const account = this.application.cancelAccountLogin(typeof body.id === "string" ? body.id : undefined);
      sendJson(response, 200, { account });
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/account/logout") {
      const account = await this.application.logoutAccount();
      sendJson(response, 200, { account });
      return true;
    }
    if (request.method === "GET" && url.pathname === "/api/application/execution/defaults") {
      const protocolFilter = url.searchParams.get("protocol")?.trim();
      if (protocolFilter !== undefined && !isCapabilityProtocolId(protocolFilter)) {
        fail(response, "invalid-request", "invalid-request", `Unknown execution protocol "${protocolFilter}".`);
        return true;
      }
      const defaults = await this.application.executionDefaults({
        ...(protocolFilter === undefined ? {} : { protocol: protocolFilter }),
        includeModels: url.searchParams.get("models") === "1",
        signal: AbortSignal.timeout(3_000),
      });
      sendJson(response, 200, defaults);
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/execution/refresh") {
      const execution = await this.application.refreshExecution(AbortSignal.timeout(3_000));
      sendJson(response, 200, { execution });
      return true;
    }
    const executionDoctorMatch = /^\/api\/application\/execution\/([^/]+)\/doctor$/u.exec(url.pathname);
    if (request.method === "GET" && executionDoctorMatch !== null) {
      const environment = pathPart(executionDoctorMatch[1]!, "Execution Environment id");
      const findings = await this.application.doctorExecution(environment, AbortSignal.timeout(8_000));
      sendJson(response, 200, { environment, findings });
      return true;
    }
    if (request.method === "GET" && url.pathname === "/api/application/events") {
      serveApplicationEventStream(response, this.#shutdown.signal, this.application.subscribe.bind(this.application));
      return true;
    }
    if (request.method === "PATCH" && url.pathname === "/api/application/settings") {
      const body = record(await jsonBody(request), "Application settings patch");
      const parsedLocale = body.locale === undefined ? undefined : parseLocalePreference(body.locale);
      if (body.locale !== undefined && parsedLocale === undefined) {
        throw new Error(`Unsupported application locale: ${String(body.locale)}.`);
      }
      if (body.prerender !== undefined && typeof body.prerender !== "boolean") {
        throw new Error("Application prerender setting must be a boolean.");
      }
      if (body.previewQuality !== undefined
        && body.previewQuality !== "auto"
        && body.previewQuality !== "full"
        && body.previewQuality !== "half"
        && body.previewQuality !== "quarter") {
        throw new Error(`Unsupported application previewQuality setting: ${String(body.previewQuality)}.`);
      }
      if (body.previewTransport !== undefined
        && body.previewTransport !== "realtime"
        && body.previewTransport !== "render-locked") {
        throw new Error(`Unsupported application previewTransport setting: ${String(body.previewTransport)}.`);
      }
      if (body.executionConcurrency !== undefined && !isValidExecutionConcurrency(body.executionConcurrency)) {
        fail(
          response,
          "invalid-request",
          "invalid-execution-concurrency",
          `Application executionConcurrency must be an integer between ${MIN_EXECUTION_CONCURRENCY} and ${MAX_EXECUTION_CONCURRENCY}.`,
        );
        return true;
      }
      const defaultModels: Partial<Record<CapabilityProtocolId, string | null>> = {};
      if (body.defaultModels !== undefined) {
        for (const [key, value] of Object.entries(record(body.defaultModels, "defaultModels"))) {
          if (!isCapabilityProtocolId(key) || (value !== null && (typeof value !== "string" || !value.trim()))) {
            fail(response, "invalid-request", "invalid-request", `Expected a known protocol and a model ID or null for defaultModels.${key}.`);
            return true;
          }
          defaultModels[key] = value;
        }
      }
      let pinnedPacks: readonly string[] | undefined;
      if (body.pinnedPacks !== undefined) {
        if (!Array.isArray(body.pinnedPacks) || !body.pinnedPacks.every(item => typeof item === "string" && isValidPackId(item.trim()))) {
          fail(response, "invalid-request", "invalid-pinned-packs", "Application pinnedPacks must be an array of valid Pack ids.");
          return true;
        }
        pinnedPacks = body.pinnedPacks.map(item => item.trim());
      }
      const updated = await this.application.updateSettings({
        ...(typeof body.defaultProjectsDir === "string" ? { defaultProjectsDir: body.defaultProjectsDir } : {}),
        ...(typeof body.preferredPort === "number" ? { preferredPort: body.preferredPort } : {}),
        ...(body.theme === "light" || body.theme === "dark" || body.theme === "system" ? { theme: body.theme } : {}),
        ...(parsedLocale !== undefined ? { locale: parsedLocale } : {}),
        ...(typeof body.prerender === "boolean" ? { prerender: body.prerender } : {}),
        ...(body.previewQuality !== undefined ? { previewQuality: body.previewQuality } : {}),
        ...(body.previewTransport !== undefined ? { previewTransport: body.previewTransport } : {}),
        ...(typeof body.executionConcurrency === "number" ? { executionConcurrency: body.executionConcurrency } : {}),
        ...(typeof body.registryUrl === "string" ? { registryUrl: body.registryUrl } : {}),
        ...(pinnedPacks !== undefined ? { pinnedPacks } : {}),
        ...(body.defaultModels !== undefined ? { defaultModels } : {}),
      });
      sendJson(response, 200, updated);
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/projects/create") {
      const body = record(await jsonBody(request), "Create project request");
      if (typeof body.name !== "string") throw new Error("Project creation requires a name.");
      const created = await this.application.createProject({
        name: body.name,
        ...(typeof body.parentDir === "string" ? { parentDir: body.parentDir } : {}),
        ...(typeof body.root === "string" ? { root: body.root } : {}),
      });
      sendJson(response, 201, created);
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/projects/register") {
      const body = record(await jsonBody(request), "Register project request");
      if (typeof body.root !== "string") throw new Error("Project registration requires a root path.");
      const registered = await this.application.registerProject(body.root);
      sendJson(response, 201, registered);
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/projects/initialize") {
      const body = record(await jsonBody(request), "Initialize directory request");
      if (typeof body.root !== "string") throw new Error("Directory initialization requires a root path.");
      const initialized = await this.application.initializeDirectory(
        body.root,
        typeof body.name === "string" ? body.name : undefined,
      );
      sendJson(response, 201, initialized);
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/projects") {
      const project = await this.application.openProject(await jsonBody(request));
      if (this.#shutdown.signal.aborted || response.destroyed) {
        await project.close();
        return true;
      }
      this.#projectLeases.add(project.handle);
      sendJson(response, 201, { handle: project.handle, project: project.project });
      return true;
    }

    const registeredProjectPrefix = "/api/application/projects/";
    if (url.pathname.startsWith(registeredProjectPrefix)) {
      const parts = url.pathname.slice(registeredProjectPrefix.length).split("/");
      const projectId = pathPart(parts[0]!, "Project id");
      if (parts.length === 1 && request.method === "GET") {
        const lease = await this.application.openProject({ id: projectId });
        try {
          const projection = await lease.host.observe();
          sendJson(response, 200, {
            id: projectId,
            root: lease.host.boundary.root,
            surface: workspaceSurfaceDescriptor(projectId),
            ...projection,
          });
        } finally {
          await lease.close().catch(() => undefined);
        }
        return true;
      }
      if (parts.length === 1 && request.method === "PATCH") {
        const body = record(await jsonBody(request), "Project metadata patch");
        const updated = await this.application.updateProjectMeta(projectId, {
          ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
        });
        sendJson(response, 200, updated);
        return true;
      }
      if (parts.length === 1 && request.method === "DELETE") {
        await this.application.unregisterProject(projectId);
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        return true;
      }
      if (parts.length === 2 && parts[1] === "trash" && request.method === "POST") {
        await this.application.trashProject(projectId);
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        return true;
      }
    }

    const projectPrefix = "/api/application/project-leases/";
    if (request.method === "GET" && url.pathname.startsWith(projectPrefix)) {
      const [encodedLease, projection, ...extra] = url.pathname.slice(projectPrefix.length).split("/");
      if (extra.length === 0 && (projection === undefined || projection === "events")) {
        const lease = pathPart(encodedLease!, "Project lease handle");
        const project = this.application.project(lease);
        if (projection === undefined) {
          sendJson(response, 200, await project.observe());
        } else {
          const lifetime = new AbortController();
          const signal = AbortSignal.any([lifetime.signal, this.#shutdown.signal]);
          serveApplicationEventStream(response, signal, (listener) => {
            const unsubscribeProject = project.subscribe(listener);
            const unsubscribeApplication = this.application.subscribe((event) => {
              if (event.kind === "project.lease-closed" && event.lease === lease) lifetime.abort();
            });
            return () => {
              unsubscribeProject();
              unsubscribeApplication();
            };
          });
        }
        return true;
      }
    }
    if (request.method === "DELETE" && url.pathname.startsWith(projectPrefix)) {
      const lease = pathPart(url.pathname.slice(projectPrefix.length), "Project lease handle");
      this.#projectLeases.delete(lease);
      await this.application.closeProject(lease);
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/sessions/attach") {
      const body = record(await jsonBody(request), "Attach Product Session request");
      if (typeof body.projectId !== "string" || typeof body.product !== "string" || typeof body.document !== "string") {
        throw new HypitError("invalid-request", "invalid-request", "Attach Product Session requires projectId, product and document.");
      }
      const provider = this.application.productByRouteSegment(body.product);
      if (provider === undefined) {
        throw new HypitError("not-found", "product-not-found", `Product route ${body.product} is unavailable.`);
      }
      const surfaceId = typeof body.surfaceId === "string" && body.surfaceId.trim().length > 0
        ? body.surfaceId.trim()
        : undefined;
      const attached = await this.application.attachSemanticProductSession({
        projectId: body.projectId,
        product: provider.product,
        document: body.document,
        ...(surfaceId === undefined ? {} : { surfaceId }),
      });
      sendJson(response, 200, {
        handle: attached.handle,
        surfaceId: attached.surfaceId,
        project: attached.project,
        product: attached.product,
        document: attached.document,
        route: attached.route,
        ...(attached.surface === undefined ? {} : { surface: attached.surface }),
        url: attached.route !== undefined && this.#address !== undefined
          ? `${this.#address.origin}${attached.route}`
          : this.sessionUrl(attached.handle),
      });
      return true;
    }
    if (request.method === "GET" && url.pathname === "/api/application/context") {
      const projectId = url.searchParams.get("projectId")?.trim() || undefined;
      const surfaceId = url.searchParams.get("surfaceId")?.trim() || undefined;
      const contexts = await this.application.observeContext({
        ...(projectId === undefined ? {} : { projectId }),
        ...(surfaceId === undefined ? {} : { surfaceId }),
      });
      sendJson(response, 200, { contexts });
      return true;
    }
    if (request.method === "GET" && url.pathname === "/api/application/handoffs") {
      const rawStatus = url.searchParams.get("status")?.trim();
      const status: AgentHandoffStatus | "all" = rawStatus === "claimed" || rawStatus === "dismissed" || rawStatus === "all"
        ? rawStatus
        : "pending";
      const projectId = url.searchParams.get("projectId")?.trim() || undefined;
      sendJson(response, 200, {
        handoffs: this.application.listHandoffs({
          status,
          ...(projectId === undefined ? {} : { projectId }),
        }),
      });
      return true;
    }
    if (request.method === "POST" && url.pathname === "/api/application/handoffs") {
      const body = record(await jsonBody(request), "Agent Handoff request");
      const kind = body.kind;
      if (kind !== "selection" && kind !== "feedback" && kind !== "template" && kind !== "diagnostic" && kind !== "custom") {
        throw new HypitError("invalid-request", "invalid-request", "Handoff kind must be selection, feedback, template, diagnostic or custom.");
      }
      if (typeof body.route !== "string" || !body.route.trim().startsWith("/")) {
        throw new HypitError("invalid-request", "invalid-request", "Handoff requires a hostless semantic route starting with '/'.");
      }
      const created = this.application.createHandoff({
        kind: kind as AgentHandoffKind,
        route: body.route.trim(),
        ...(typeof body.projectId === "string" && body.projectId.trim().length > 0 ? { projectId: body.projectId.trim() } : {}),
        ...(typeof body.surfaceId === "string" && body.surfaceId.trim().length > 0 ? { surfaceId: body.surfaceId.trim() } : {}),
        ...(typeof body.prompt === "string" ? { prompt: body.prompt } : {}),
        ...(body.anchors !== undefined && body.anchors !== null && typeof body.anchors === "object" && !Array.isArray(body.anchors)
          ? { anchors: body.anchors as Readonly<Record<string, unknown>> }
          : {}),
      });
      sendJson(response, 201, created);
      return true;
    }
    const handoffPrefix = "/api/application/handoffs/";
    if (url.pathname.startsWith(handoffPrefix)) {
      const parts = url.pathname.slice(handoffPrefix.length).split("/");
      const handoffId = pathPart(parts[0]!, "Handoff id");
      if (parts.length === 2 && parts[1] === "claim" && request.method === "POST") {
        const raw = await jsonBody(request).catch(() => ({}));
        const claimedBy = raw !== null && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as { claimedBy?: unknown }).claimedBy === "string"
          ? (raw as { claimedBy: string }).claimedBy
          : undefined;
        sendJson(response, 200, this.application.claimHandoff(handoffId, claimedBy));
        return true;
      }
      if (parts.length === 1 && request.method === "DELETE") {
        sendJson(response, 200, this.application.dismissHandoff(handoffId));
        return true;
      }
    }
    if (request.method === "POST" && url.pathname === "/api/application/sessions") {
      const body = record(await jsonBody(request), "Product Session request");
      if (typeof body.project !== "string" || typeof body.product !== "string") {
        throw new HypitError("invalid-request", "invalid-request", "Product Session request requires project and product handles.");
      }
      if (body.browser !== undefined && typeof body.browser !== "boolean") {
        throw new HypitError("invalid-request", "invalid-request", "Product Session browser mode must be boolean.");
      }
      const session = await this.application.launchProduct({
        project: body.project,
        product: body.product,
        input: body.input,
        browser: body.browser === true,
      });
      if (this.#shutdown.signal.aborted || response.destroyed) {
        await session.close();
        return true;
      }
      if (body.browser !== true) this.#headlessSessions.add(session.handle);
      sendJson(response, 201, {
        handle: session.handle,
        project: session.project,
        product: session.product,
        ...(session.document === undefined ? {} : { document: session.document }),
        ...(session.route === undefined ? {} : { route: session.route }),
        url: body.browser === true && session.route !== undefined && this.#address !== undefined
          ? `${this.#address.origin}${session.route}`
          : this.sessionUrl(session.handle),
      });
      return true;
    }
    const sessionPrefix = "/api/application/sessions/";
    if (url.pathname.startsWith(sessionPrefix)) {
      const parts = url.pathname.slice(sessionPrefix.length).split("/");
      const session = pathPart(parts[0]!, "Product Session handle");
      if (parts.length === 2 && parts[1] === "focus" && request.method === "POST") {
        sendJson(response, 200, this.application.focusSurface(session));
        return true;
      }
      if (parts.length === 1 && request.method === "DELETE") {
        await this.application.closeProductFromCaller(session);
        this.#headlessSessions.delete(session);
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        return true;
      }
    }
    fail(response, "not-found", "operation-unavailable", "Application operation is unavailable.");
    return true;
  }

  async #handleUnifiedProjectApi(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    trustedSocket: boolean,
  ): Promise<boolean> {
    const match = /^\/api\/projects\/([^/]+)\/([^/]+)(\/.*)?$/u.exec(url.pathname);
    if (match === null) return false;
    const projectId = pathPart(match[1]!, "Project id");
    const namespace = pathPart(match[2]!, "Project namespace");
    const rest = match[3] ?? "";

    if (namespace === "cover" && rest === "" && (request.method === "GET" || request.method === "HEAD")) {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const entry = this.application.observe().projects.find((item) => item.id === projectId);
      if (entry === undefined || !entry.exists) {
        fail(response, "not-found", "project-not-found", `Project ${projectId} was not found.`);
        return true;
      }
      const cover = await findProjectCoverFile(entry.root);
      if (cover === undefined) {
        response.writeHead(404, { "cache-control": "no-store" });
        response.end();
        return true;
      }
      const etagHeader = `"${cover.etag}"`;
      const requestedVersion = url.searchParams.get("v");
      const cacheControl = requestedVersion === cover.version
        ? "private, max-age=31536000, immutable"
        : "private, no-cache";
      const ifNoneMatch = request.headers["if-none-match"];
      if (typeof ifNoneMatch === "string" && ifNoneMatch.split(",").some((tag) => tag.trim() === etagHeader || tag.trim() === `W/${etagHeader}`)) {
        response.writeHead(304, {
          "etag": etagHeader,
          "cache-control": cacheControl,
        });
        response.end();
        return true;
      }
      response.writeHead(200, {
        "content-type": cover.contentType,
        "content-length": cover.size,
        "etag": etagHeader,
        "cache-control": cacheControl,
        "x-content-type-options": "nosniff",
      });
      if (request.method === "HEAD") {
        response.end();
        return true;
      }
      await pipeline(createReadStream(cover.path), response);
      return true;
    }

    if (namespace === "packages" && rest === "" && request.method === "GET") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const lease = await this.application.openProject({ id: projectId });
      try {
        const projection = await lease.host.observe();
        sendJson(response, 200, {
          id: projectId,
          name: lease.host.boundary.manifest.name,
          root: lease.host.boundary.root,
          packages: projection.packages,
          catalog: projection.catalog,
          canonicalFiles: projection.canonicalFiles,
        });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "reveal" && rest === "" && request.method === "POST") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const projection = this.application.observe();
      if (!projection.capabilities.localFilesystem) {
        fail(response, "unavailable", "local-filesystem-unavailable", "Revealing project paths requires local filesystem access.");
        return true;
      }
      const entry = projection.projects.find((item) => item.id === projectId);
      if (entry === undefined || !entry.exists) {
        fail(response, "not-found", "project-not-found", `Project ${projectId} was not found.`);
        return true;
      }
      const rawBody = await jsonBody(request).catch(() => ({}));
      const body = rawBody === undefined || rawBody === null ? {} : record(rawBody, "Project reveal request");
      const rootAbs = resolve(entry.root);
      let relPath = "";
      let targetAbs = rootAbs;
      if (body.path !== undefined && body.path !== null && body.path !== "") {
        if (typeof body.path !== "string") {
          fail(response, "invalid-request", "invalid-project-path", "Project reveal path must be a string.");
          return true;
        }
        try {
          relPath = body.path.trim();
          assertProjectRelativePath(relPath);
        } catch (error) {
          fail(response, "invalid-request", "invalid-project-path", error instanceof Error ? error.message : String(error));
          return true;
        }
        targetAbs = resolve(rootAbs, relPath);
        if (targetAbs !== rootAbs && !targetAbs.startsWith(`${rootAbs}${sep}`)) {
          fail(response, "invalid-request", "invalid-project-path", "Project reveal path must remain inside the Project Boundary.");
          return true;
        }
      }
      const targetInfo = await stat(targetAbs).catch(() => undefined);
      let revealTarget = targetAbs;
      let revealAsFile = targetInfo?.isFile() === true;
      if (targetInfo === undefined) {
        const parentAbs = dirname(targetAbs);
        const insideRoot = parentAbs === rootAbs || parentAbs.startsWith(`${rootAbs}${sep}`);
        const parentInfo = insideRoot ? await stat(parentAbs).catch(() => undefined) : undefined;
        if (parentInfo?.isDirectory() !== true) {
          fail(response, "not-found", "project-path-not-found", `Project path ${relPath || "."} does not exist.`);
          return true;
        }
        revealTarget = parentAbs;
        revealAsFile = false;
      }
      await revealPathInFileManager(revealTarget, revealAsFile);
      sendJson(response, 200, { ok: true, id: projectId, path: relPath });
      return true;
    }

    if (namespace === "manifest" && rest === "" && request.method === "PATCH") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const body = record(await jsonBody(request), "Project manifest patch");
      if (typeof body.name !== "string" || body.name.trim().length === 0) {
        throw new Error("Project name must be non-empty text.");
      }
      const entry = this.application.observe().projects.find((item) => item.id === projectId);
      if (entry === undefined || !entry.exists) {
        fail(response, "not-found", "project-not-found", `Project ${projectId} was not found.`);
        return true;
      }
      const updated = await this.application.renameProject(projectId, body.name.trim());
      sendJson(response, 200, { id: projectId, name: updated.name, manifest: updated });
      return true;
    }

    if (namespace === "assets" && rest === "" && request.method === "GET") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const lease = await this.application.openProject({ id: projectId });
      try {
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const catalog = refresh ? await lease.host.assets.refresh() : await lease.host.assets.observe();
        const kindFilter = url.searchParams.get("kind")?.trim();
        const entries = kindFilter
          ? catalog.entries.filter(item => item.state !== "invalid" && item.kind === kindFilter)
          : catalog.entries;
        sendJson(response, 200, {
          id: projectId,
          root: lease.host.boundary.root,
          generation: catalog.generation,
          entries,
          folders: catalog.root,
        });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "assets" && rest === "/preview" && request.method === "GET") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const disconnected = new AbortController();
      response.once("close", () => disconnected.abort());
      const signal = AbortSignal.any([this.#shutdown.signal, disconnected.signal]);
      const lease = await this.application.openProject({ id: projectId });
      try {
        const result = await readProjectAssetPreview(lease.host, url.searchParams, signal);
        if (signal.aborted || response.destroyed) return true;
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": result.payload.byteLength,
          "cache-control": result.immutable ? "public, max-age=31536000, immutable" : "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(result.payload);
      } catch (error) {
        if (signal.aborted || response.destroyed) return true;
        if (error instanceof ProjectMediaPreviewVersionMismatchError) {
          fail(response, "conflict", "preview-version-mismatch", error.message);
        } else {
          fail(response, "invalid-request", "invalid-asset-preview", error instanceof Error ? error.message : String(error));
        }
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "assets" && rest === "/media" && (request.method === "GET" || request.method === "HEAD")) {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const disconnected = new AbortController();
      response.once("close", () => disconnected.abort());
      const signal = AbortSignal.any([this.#shutdown.signal, disconnected.signal]);
      const lease = await this.application.openProject({ id: projectId });
      try {
        const result = await readProjectAssetMedia(lease.host, url.searchParams, signal);
        if (signal.aborted || response.destroyed) return true;
        if (!/^(image|audio|video)\/[a-z0-9.+-]+$/iu.test(result.mediaType)) {
          fail(response, "invalid-request", "invalid-asset-media", "Asset is not playable media.");
          return true;
        }
        const cacheControl = result.immutable ? "public, max-age=31536000, immutable" : "no-store";
        const etagHeader = `"${result.etag}"`;
        const metadataHeaders: Record<string, string> | undefined = result.kind === "buffered"
          ? {
              ...(result.width === undefined ? {} : { "x-hypit-media-width": String(result.width) }),
              ...(result.height === undefined ? {} : { "x-hypit-media-height": String(result.height) }),
              ...(result.durationSeconds === undefined ? {} : { "x-hypit-media-duration": String(result.durationSeconds) }),
            }
          : undefined;
        await sendRangeMediaResponse(request, response, {
          payload: result.kind === "buffered"
            ? { kind: "buffered", bytes: result.bytes }
            : { kind: "file", path: result.address, ...(result.size === undefined ? {} : { size: result.size }) },
          mediaType: result.mediaType,
          etagHeader,
          cacheControl,
          ...(metadataHeaders === undefined ? {} : { metadataHeaders }),
        });
      } catch (error) {
        if (signal.aborted || response.destroyed) return true;
        if (error instanceof ProjectMediaPreviewVersionMismatchError) {
          fail(response, "conflict", "asset-version-mismatch", error.message);
        } else if (error instanceof ProjectAssetNotFoundError) {
          fail(response, "not-found", "missing-media", error.message);
        } else {
          fail(response, "invalid-request", "invalid-asset-media", error instanceof Error ? error.message : String(error));
        }
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "assets" && rest === "/inspect" && request.method === "GET") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const assetPath = url.searchParams.get("path")?.trim();
      if (!assetPath) {
        fail(response, "invalid-request", "invalid-asset-path", "Asset inspect requires a path query parameter.");
        return true;
      }
      const lease = await this.application.openProject({ id: projectId });
      try {
        const inspected = await inspectProjectAsset(lease.host, assetPath);
        sendJson(response, 200, {
          id: projectId,
          root: lease.host.boundary.root,
          ...inspected,
        });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "assets" && rest === "/reinterpret" && request.method === "POST") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const body = record(await jsonBody(request), "Asset reinterpret request");
      if (typeof body.path !== "string" || body.path.trim().length === 0) {
        throw new Error("Asset reinterpret requires path.");
      }
      const lease = await this.application.openProject({ id: projectId });
      try {
        const updated = await reinterpretProjectAsset(lease.host, body.path.trim(), body.patch);
        sendJson(response, 200, { id: projectId, root: lease.host.boundary.root, ...updated });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "assets" && rest === "/import" && request.method === "POST") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      if (contentType === "application/json") {
        const body = record(await jsonBody(request), "Asset import request");
        if (typeof body.sourcePath !== "string" || body.sourcePath.trim().length === 0) {
          throw new Error("Asset import requires sourcePath.");
        }
        const lease = await this.application.openProject({ id: projectId });
        try {
          const nodeHost = lease.host as unknown as NodeProjectHost;
          const imported = await importProjectAssetFile(nodeHost, {
            sourcePath: body.sourcePath.trim(),
            ...(typeof body.target === "string" && body.target.trim().length > 0 ? { target: body.target.trim() } : {}),
            ...(typeof body.folder === "string" && body.folder.trim().length > 0 ? { folder: body.folder.trim() } : {}),
          });
          sendJson(response, 201, { id: projectId, root: lease.host.boundary.root, ...imported });
        } finally {
          await lease.close().catch(() => undefined);
        }
        return true;
      }
      const sourceName = url.searchParams.get("name")?.trim() ?? "";
      if (sourceName.length === 0) {
        fail(response, "invalid-request", "missing-filename", "Asset import requires a filename.");
        return true;
      }
      const folder = url.searchParams.get("folder") || undefined;
      const controller = new AbortController();
      const abort = () => controller.abort();
      response.once("close", abort);
      const lease = await this.application.openProject({ id: projectId });
      try {
        if (typeof lease.host.assets.adoptStream !== "function") {
          throw new HypitError("unavailable", "asset-adoption-unavailable", "This Project Asset Service does not support stream upload.");
        }
        const adopted = await lease.host.assets.adoptStream({
          bytes: request,
          sourceName,
          ...(contentType !== undefined && contentType.length > 0 && contentType !== "application/octet-stream"
            ? { mediaType: contentType }
            : {}),
          ...(folder === undefined ? {} : { folder }),
        }, { signal: controller.signal });
        const entry = adopted.catalog.entries.find(item => item.reference.path === adopted.reference.path);
        sendJson(response, 201, {
          id: projectId,
          root: lease.host.boundary.root,
          reference: adopted.reference,
          kind: adopted.kind,
          ...(entry === undefined ? {} : { entry }),
        });
      } finally {
        response.off("close", abort);
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "assets" && rest === "/adopt-execution" && request.method === "POST") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const body = record(await jsonBody(request), "Execution adoption request");
      if (typeof body.invocation !== "string" || body.invocation.trim().length === 0) {
        throw new HypitError("invalid-request", "invalid-invocation", "Execution adoption requires invocation.");
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      response.once("close", abort);
      const lease = await this.application.openProject({ id: projectId });
      try {
        const adopted = await adoptExecutionToProject(lease.host, {
          invocation: body.invocation.trim(),
          ...(typeof body.environment === "string" && body.environment.trim().length > 0 ? { environment: body.environment.trim() } : {}),
          ...(body.wait === true ? { wait: true } : {}),
          ...(typeof body.output === "string" && body.output.trim().length > 0 ? { output: body.output.trim() } : {}),
          ...(typeof body.resource === "string" && body.resource.trim().length > 0 ? { resource: body.resource.trim() } : {}),
          ...(typeof body.target === "string" && body.target.trim().length > 0 ? { target: body.target.trim() } : {}),
          ...(typeof body.folder === "string" && body.folder.trim().length > 0 ? { folder: body.folder.trim() } : {}),
          ...(typeof body.release === "boolean" ? { release: body.release } : {}),
        }, { signal: controller.signal });
        sendJson(response, 201, {
          id: projectId,
          root: lease.host.boundary.root,
          ...adopted,
        });
      } finally {
        response.off("close", abort);
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "assets" && rest === "/asset" && request.method === "POST") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const edit = readProjectAssetEdit(await jsonBody(request));
      const lease = await this.application.openProject({ id: projectId });
      try {
        const hooks: ProjectAssetMutationHooks = {
          assertUnused: async assets => {
            if (this.#assertMediaUnused === undefined) {
              throw new Error("Removing Media requires a Project reference check.");
            }
            await this.#assertMediaUnused(lease.host, assets);
          },
          ...(this.#rewriteAssetPaths === undefined ? {} : {
            rewritePaths: async rewrites => {
              await this.#rewriteAssetPaths!(lease.host, rewrites);
            },
          }),
        };
        const result = await lease.host.assets.editAsset(edit, hooks);
        sendJson(response, 200, result);
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "assets" && rest === "/rename" && request.method === "POST") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const body = record(await jsonBody(request), "Asset rename request");
      if (typeof body.path !== "string" || body.path.trim().length === 0) {
        throw new Error("Asset rename requires path.");
      }
      if (typeof body.name !== "string" || body.name.trim().length === 0) {
        throw new Error("Asset rename requires name.");
      }
      const lease = await this.application.openProject({ id: projectId });
      try {
        const updated = await renameProjectAsset(lease.host, body.path.trim(), body.name.trim(), this.#rewriteAssetPaths);
        sendJson(response, 200, { id: projectId, root: lease.host.boundary.root, ...updated });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "assets" && rest === "/remove" && request.method === "POST") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      if (this.#assertMediaUnused === undefined) {
        fail(response, "unavailable", "reference-check-unavailable", "Cross-document asset reference check is unavailable on this Host.");
        return true;
      }
      const body = record(await jsonBody(request), "Asset remove request");
      if (typeof body.path !== "string" || body.path.trim().length === 0) {
        throw new Error("Asset remove requires path.");
      }
      const lease = await this.application.openProject({ id: projectId });
      try {
        const removed = await removeProjectAsset(lease.host, body.path.trim(), this.#assertMediaUnused);
        sendJson(response, 200, { id: projectId, root: lease.host.boundary.root, ...removed });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "components" && rest === "" && request.method === "GET") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const lease = await this.application.openProject({ id: projectId });
      try {
        const nodeHost = lease.host as unknown as NodeProjectHost;
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const kind = url.searchParams.get("kind")?.trim() || undefined;
        const rawScope = url.searchParams.get("scope")?.trim();
        const scope = rawScope === "local" || rawScope === "official" ? rawScope : "all";
        const query = url.searchParams.get("symbol")?.trim() || undefined;
        const locale = url.searchParams.get("locale")?.trim() || undefined;
        const inspected = await inspectProjectComponents(nodeHost, {
          ...(this.#offeringDetails === undefined ? {} : { offeringDetails: this.#offeringDetails }),
          refresh,
          scope,
          ...(kind === undefined ? {} : { kind }),
          ...(query === undefined ? {} : { query }),
          ...(locale === undefined ? {} : { locale }),
        });
        sendJson(response, 200, { id: projectId, ...inspected });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "components" && rest === "/files" && request.method === "GET") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const lease = await this.application.openProject({ id: projectId });
      try {
        const nodeHost = lease.host as unknown as NodeProjectHost;
        const slug = url.searchParams.get("slug")?.trim() || undefined;
        const listed = await listProjectComponentFiles(nodeHost, slug === undefined ? {} : { slug });
        sendJson(response, 200, { id: projectId, ...listed });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "components" && rest === "/file" && request.method === "GET") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const rawPath = url.searchParams.get("path")?.trim() ?? "";
      const lease = await this.application.openProject({ id: projectId });
      try {
        const nodeHost = lease.host as unknown as NodeProjectHost;
        const file = await readProjectComponentFile(nodeHost, rawPath);
        sendJson(response, 200, { id: projectId, ...file });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "components" && rest === "/file" && request.method === "POST") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const body = record(await jsonBody(request), "Component write request");
      if (typeof body.path !== "string" || typeof body.content !== "string") {
        throw new HypitError("invalid-request", "invalid-component-write", "Component write requires path and content strings.");
      }
      const lease = await this.application.openProject({ id: projectId });
      try {
        const nodeHost = lease.host as unknown as NodeProjectHost;
        const written = await writeProjectComponentFile(nodeHost, body.path, body.content, this.#offeringDetails);
        sendJson(response, 200, { id: projectId, ...written });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "components" && rest === "/file" && request.method === "DELETE") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const rawPath = url.searchParams.get("path")?.trim() ?? "";
      const lease = await this.application.openProject({ id: projectId });
      try {
        const nodeHost = lease.host as unknown as NodeProjectHost;
        const removed = await removeProjectComponentPath(nodeHost, rawPath);
        sendJson(response, 200, { id: projectId, ...removed });
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    if (namespace === "comments" && rest === "" && (request.method === "GET" || request.method === "POST")) {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const lease = await this.application.openProject({ id: projectId });
      const includeRoot = this.application.observe().capabilities.localFilesystem;
      try {
        const feedback = await openNodeFeedback(lease.host);
        try {
          if (request.method === "GET") {
            const doc = url.searchParams.get("document")?.trim() || undefined;
            const comp = url.searchParams.get("composition")?.trim() || undefined;
            const status = url.searchParams.get("status")?.trim() || "all";
            let comments = doc !== undefined && comp !== undefined
              ? feedback.service.observe({ document: doc, composition: comp })
              : feedback.service.observeAll();
            if (doc !== undefined) comments = comments.filter(c => c.document === doc);
            if (comp !== undefined) comments = comments.filter(c => c.composition === comp);
            if (status === "open") comments = comments.filter(c => !c.resolved);
            else if (status === "resolved") comments = comments.filter(c => c.resolved);
            sendJson(response, 200, {
              id: projectId,
              ...(includeRoot ? { root: lease.host.boundary.root } : {}),
              comments,
            });
          } else {
            const body = record(await jsonBody(request), "Project comments edit request");
            const document = typeof body.document === "string" && body.document.trim().length > 0 ? body.document.trim() : "timeline.svml";
            const composition = typeof body.composition === "string" && body.composition.trim().length > 0 ? body.composition.trim() : "main";
            const comments = await feedback.service.edit({ document, composition }, body.edit);
            sendJson(response, 200, {
              id: projectId,
              ...(includeRoot ? { root: lease.host.boundary.root } : {}),
              document,
              composition,
              comments,
            });
          }
        } finally {
          feedback.close();
        }
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }

    const projectHandlers = [...this.#products.values()].filter(adapter => adapter.handleProject !== undefined);
    if (projectHandlers.length > 0) {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return true;
      }
      const disconnected = new AbortController();
      response.once("close", () => disconnected.abort());
      const signal = AbortSignal.any([this.#shutdown.signal, disconnected.signal]);
      for (const adapter of projectHandlers) {
        const active = this.application.activeProductSession(projectId, adapter.product);
        const release = active === undefined ? undefined : this.application.connectProduct(active.handle);
        try {
          const handled = await adapter.handleProject!({
            request,
            response,
            projectId,
            namespace,
            rest,
            url,
            signal,
            session: active?.session,
            openProject: () => this.application.openProject({ id: projectId }),
          });
          if (handled) return true;
        } finally {
          release?.();
        }
      }
    }

    return false;
  }

  async #handleHome(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (this.#home === undefined) return false;
    if (request.method !== "GET" && request.method !== "HEAD") return false;
    const pathname = url.pathname;
    const isSpaRoute = pathname === "/new-tab"
      || pathname === "/new-tab/"
      || pathname === "/projects"
      || pathname === "/projects/"
      || pathname === "/settings"
      || pathname === "/settings/"
      || /^\/projects\/[^/]+(?:\/(?:canvas|timeline|comments))?\/?$/u.test(pathname);
    const isHomeAsset = pathname.startsWith("/assets/");
    if (!isSpaRoute && !isHomeAsset) return false;

    const handled = await this.#home.handle({
      request,
      response,
      pathname: isSpaRoute ? "/" : pathname,
      url,
    });
    if (!handled) fail(response, "not-found", "route-unavailable", "Application route is unavailable.");
    return true;
  }

  async #handleProduct(request: IncomingMessage, response: ServerResponse, url: URL, trustedSocket: boolean): Promise<boolean> {
    const match = /^\/(?:api\/)?sessions\/([^/]+)(\/.*)?$/u.exec(url.pathname);
    if (match === null) return false;
    const handle = pathPart(match[1]!, "Product Session handle");
    const selected = this.application.session(handle);
    const adapter = this.#products.get(selected.product);
    if (adapter === undefined) throw new Error(`Product ${selected.product} has no local HTTP adapter.`);
    const subpath = match[2] ?? "/";
    if (match[2] === undefined && (request.method === "GET" || request.method === "HEAD")) {
      sendRedirect(response, `${url.pathname}/${url.search}`);
      return true;
    }
    if (adapter.capabilityRoute?.(subpath) !== true && !this.#authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    response.once("close", this.application.connectProduct(handle));
    const handled = await adapter.handle({
      request,
      response,
      session: selected.session,
      sessionHandle: handle,
      pathname: subpath,
      url,
      signal: this.#shutdown.signal,
    });
    if (!handled) fail(response, "not-found", "operation-unavailable", "Product operation is unavailable.");
    return true;
  }

  async #handlePacks(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    trustedSocket: boolean,
  ): Promise<boolean> {
    if (url.pathname !== "/api/packs" && !url.pathname.startsWith("/api/packs/")) {
      return false;
    }
    if (!this.#authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const packs = this.application.packs;
    if (packs === undefined) {
      fail(response, "unavailable", "packs-unavailable", "Packs service is unavailable on this Host.");
      return true;
    }

    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());

    const respondGrantError = (error: unknown): boolean => {
      if (error !== null && typeof error === "object" && "status" in error && "code" in error) {
        const candidate = error as {
          readonly status?: unknown;
          readonly code?: unknown;
          readonly message?: unknown;
          readonly unlockUrl?: unknown;
          readonly retryAfterSeconds?: unknown;
        };
        if (typeof candidate.status === "number" && typeof candidate.code === "string"
          && [400, 401, 403, 404, 410, 429].includes(candidate.status)) {
          const message = typeof candidate.message === "string" ? candidate.message : "Pack request failed.";
          sendJson(response, candidate.status, {
            error: message,
            code: candidate.code,
            owner: "packs",
            message,
            ...(typeof candidate.unlockUrl === "string" ? { unlockUrl: candidate.unlockUrl } : {}),
            ...(typeof candidate.retryAfterSeconds === "number" ? { retryAfterSeconds: candidate.retryAfterSeconds } : {}),
          });
          return true;
        }
      }
      return false;
    };

    try {
      // GET /api/packs
      if (request.method === "GET" && url.pathname === "/api/packs") {
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const projection = await packs.observe({ refresh });
        sendJson(response, 200, projection);
        return true;
      }

      // POST /api/packs/install
      if (request.method === "POST" && url.pathname === "/api/packs/install") {
        const body = record(await jsonBody(request), "Pack install request");
        if (typeof body.packId !== "string" || body.packId.trim().length === 0) {
          throw new Error("Pack install requires a non-empty packId.");
        }
        const packId = body.packId.trim();
        assertPackId(packId, "Pack id");
        const result = await packs.install(packId, {
          ...(body.update === true ? { update: true } : {}),
          ...(body.force === true ? { force: true } : {}),
          ...(typeof body.claimCode === "string" && body.claimCode.trim().length > 0 ? { claimCode: body.claimCode.trim() } : {}),
          signal: disconnected.signal,
        });
        sendJson(response, 200, result);
        return true;
      }

      // POST /api/packs/link
      if (request.method === "POST" && url.pathname === "/api/packs/link") {
        const body = record(await jsonBody(request), "Pack link request");
        if (typeof body.path !== "string" || body.path.trim().length === 0) {
          throw new Error("Pack link requires a non-empty directory path.");
        }
        const linked = await packs.link(body.path.trim());
        sendJson(response, 200, linked);
        return true;
      }

      // POST /api/packs/adopt
      if (request.method === "POST" && url.pathname === "/api/packs/adopt") {
        const body = record(await jsonBody(request), "Pack adopt request");
        if (typeof body.packId !== "string" || body.packId.trim().length === 0) {
          throw new Error("Pack adopt requires a non-empty packId.");
        }
        if (typeof body.projectId !== "string" || body.projectId.trim().length === 0) {
          throw new Error("Pack adopt requires a non-empty projectId.");
        }
        const packId = body.packId.trim();
        assertPackId(packId, "Pack id");
        const projectId = body.projectId.trim();
        const overwrite = body.overwrite === true;
        const claimCode = typeof body.claimCode === "string" && body.claimCode.trim().length > 0 ? body.claimCode.trim() : undefined;
        const lease = await this.application.openProject({ id: projectId });
        try {
          if (typeof body.asset === "string" && body.asset.trim().length > 0) {
            const adopted = await packs.adoptAsset({
              packId,
              relPath: body.asset.trim(),
              project: lease.host,
              ...(overwrite ? { overwrite: true } : {}),
              ...(claimCode === undefined ? {} : { claimCode }),
              signal: disconnected.signal,
            });
            sendJson(response, 200, adopted);
            return true;
          }
          if (typeof body.component === "string" && body.component.trim().length > 0) {
            const adopted = await packs.adoptComponent({
              packId,
              slug: body.component.trim(),
              project: lease.host,
              ...(overwrite ? { overwrite: true } : {}),
              ...(claimCode === undefined ? {} : { claimCode }),
              signal: disconnected.signal,
            });
            sendJson(response, 200, adopted);
            return true;
          }
          throw new Error("Pack adopt requires either component or asset.");
        } finally {
          await lease.close().catch(() => undefined);
        }
      }

      // POST /api/packs/prepare-card
      if (request.method === "POST" && url.pathname === "/api/packs/prepare-card") {
        const body = record(await jsonBody(request), "Pack prepare-card request");
        if (typeof body.packId !== "string" || body.packId.trim().length === 0) {
          throw new Error("Pack prepare-card requires a non-empty packId.");
        }
        if (typeof body.cardId !== "string" || body.cardId.trim().length === 0) {
          throw new Error("Pack prepare-card requires a non-empty cardId.");
        }
        const packId = body.packId.trim();
        assertPackId(packId, "Pack id");
        const cardId = body.cardId.trim();
        const projectId = typeof body.projectId === "string" && body.projectId.trim().length > 0 ? body.projectId.trim() : undefined;
        const overwrite = body.overwrite === true;
        const claimCode = typeof body.claimCode === "string" && body.claimCode.trim().length > 0 ? body.claimCode.trim() : undefined;
        if (projectId !== undefined) {
          const lease = await this.application.openProject({ id: projectId });
          try {
            const prepared = await packs.prepareCard({
              packId,
              cardId,
              project: lease.host,
              ...(overwrite ? { overwrite: true } : {}),
              ...(claimCode === undefined ? {} : { claimCode }),
              signal: disconnected.signal,
            });
            sendJson(response, 200, prepared);
          } finally {
            await lease.close().catch(() => undefined);
          }
          return true;
        }
        const prepared = await packs.prepareCard({
          packId,
          cardId,
          ...(overwrite ? { overwrite: true } : {}),
          ...(claimCode === undefined ? {} : { claimCode }),
          signal: disconnected.signal,
        });
        sendJson(response, 200, prepared);
        return true;
      }

      // GET/HEAD /api/packs/:packId/assets/*
      const packAssetMatch = /^\/api\/packs\/([^/]+)\/assets\/(.+)$/u.exec(url.pathname);
      if (packAssetMatch !== null && (request.method === "GET" || request.method === "HEAD")) {
        const packId = decodeURIComponent(packAssetMatch[1]!).trim();
        assertPackId(packId, "Pack id");
        const relPath = packAssetMatch[2]!.split("/").map(seg => decodeURIComponent(seg)).join("/");
        const resolved = await packs.resolveLocalAsset(packId, relPath);
        if (resolved === undefined) {
          fail(response, "not-found", "pack-asset-not-found", `Pack asset "${packId}/${relPath}" is not installed on this Host.`);
          return true;
        }
        const fileStat = await stat(resolved.absPath);
        const etagHeader = `"pack-${fileStat.size}-${Math.trunc(fileStat.mtimeMs)}"`;
        await sendRangeMediaResponse(request, response, {
          payload: { kind: "file", path: resolved.absPath, size: fileStat.size },
          mediaType: resolved.mediaType,
          etagHeader,
          cacheControl: "private, max-age=300",
        });
        return true;
      }

      // POST /api/packs/:packId/new-project
      const newProjectMatch = /^\/api\/packs\/([^/]+)\/new-project$/u.exec(url.pathname);
      if (newProjectMatch !== null && request.method === "POST") {
        const packId = decodeURIComponent(newProjectMatch[1]!).trim();
        assertPackId(packId, "Pack id");
        const body = record(await jsonBody(request), "Pack new-project request");
        const name = typeof body.name === "string" && body.name.trim().length > 0 ? body.name.trim() : undefined;
        const overwrite = body.overwrite === true;
        const claimCode = typeof body.claimCode === "string" && body.claimCode.trim().length > 0 ? body.claimCode.trim() : undefined;
        let destinationDir: string;
        if (typeof body.root === "string" && body.root.trim().length > 0) {
          destinationDir = resolve(body.root.trim());
        } else {
          const parent = typeof body.parentDir === "string" && body.parentDir.trim().length > 0
            ? resolve(body.parentDir.trim())
            : this.application.settings().defaultProjectsDir;
          const folderSlug = (name ?? packId).replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "") || "project";
          destinationDir = join(parent, `${folderSlug}-${randomUUID().slice(0, 6)}`);
        }
        const created = await packs.newProjectFromPack({
          packId,
          destinationDir,
          ...(name === undefined ? {} : { name }),
          ...(overwrite ? { overwrite: true } : {}),
          ...(claimCode === undefined ? {} : { claimCode }),
          signal: disconnected.signal,
        });
        const project = await this.application.registerProject(created.projectRoot);
        sendJson(response, 201, { ...created, project });
        return true;
      }

      // DELETE /api/packs/:packId/link
      const unlinkMatch = /^\/api\/packs\/([^/]+)\/link$/u.exec(url.pathname);
      if (unlinkMatch !== null && request.method === "DELETE") {
        const packId = decodeURIComponent(unlinkMatch[1]!).trim();
        assertPackId(packId, "Pack id");
        const result = await packs.unlink(packId);
        sendJson(response, 200, result);
        return true;
      }

      // GET / DELETE /api/packs/:packId
      const singlePackMatch = /^\/api\/packs\/([^/]+)$/u.exec(url.pathname);
      if (singlePackMatch !== null) {
        const packId = decodeURIComponent(singlePackMatch[1]!).trim();
        assertPackId(packId, "Pack id");
        if (request.method === "GET") {
          const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
          const inspected = await packs.inspect(packId, { refresh });
          sendJson(response, 200, inspected);
          return true;
        }
        if (request.method === "DELETE") {
          const result = await packs.remove(packId);
          sendJson(response, 200, result);
          return true;
        }
      }

      fail(response, "not-found", "operation-unavailable", "Pack operation is unavailable.");
      return true;
    } catch (error) {
      if (respondGrantError(error)) return true;
      throw error;
    }
  }

  async #handleExecution(request: IncomingMessage, response: ServerResponse, url: URL, trustedSocket: boolean): Promise<boolean> {
    if (url.pathname !== "/api/execution" && !url.pathname.startsWith("/api/execution/")) return false;
    if (!this.#hasBearerAuth(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Execution authorization requires a Bearer token.");
      return true;
    }
    if (this.#executionAdapter === undefined) {
      fail(response, "unavailable", "execution-unavailable", "Local Execution is not embedded on this Host.");
      return true;
    }
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    const handled = await this.#executionAdapter.handle(request, response, AbortSignal.any([this.#shutdown.signal, disconnected.signal]));
    if (!handled && !response.destroyed) {
      fail(response, "not-found", "route-unavailable", "Unknown Execution route.");
    }
    return true;
  }

  async #handle(request: IncomingMessage, response: ServerResponse, trustedSocket: boolean): Promise<void> {
    if (!trustedSocket && !this.#isAllowedHost(request.headers.host)) {
      fail(response, "invalid-request", "host-not-allowed", this.#isLoopbackBind
        ? "Non-loopback Host header is rejected."
        : "Invalid Host header is rejected.");
      return;
    }
    const hostHeader = trustedSocket ? "127.0.0.1" : (request.headers.host ?? this.#hostname);
    const url = new URL(request.url ?? "/", `http://${hostHeader}`);
    if (request.method === "GET" && url.pathname === "/api/health") {
      sendJson(response, 200, {
        service: "hypit.application",
        instance: this.instance,
        release: this.#release,
        protocolVersion: applicationProtocolVersion,
      });
      return;
    }
    if (this.#draining) {
      fail(response, "unavailable", "host-draining", "Hypit Host is shutting down for handover.");
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/ws-ticket") {
      if (!this.#authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return;
      }
      sendJson(response, 200, this.#issueWsTicket());
      return;
    }
    if (url.pathname.startsWith("/__render-stage/") && this.#renderStageAdapter !== undefined
      && await this.#renderStageAdapter.handle(request, response, url)) return;
    if (!trustedSocket && request.method === "GET" && url.hostname === "localhost"
      && !url.pathname.startsWith("/api/") && this.#address !== undefined && this.#hostname === "127.0.0.1") {
      sendRedirect(response, `${this.#address.origin}${url.pathname}${url.search}`);
      return;
    }
    if (await this.#handleDeepLinkOpen(request, response, url, trustedSocket)) return;
    if (await this.#handleExecution(request, response, url, trustedSocket)) return;
    if (await this.#handlePacks(request, response, url, trustedSocket)) return;
    if (await this.#handleControl(request, response, url, trustedSocket)) return;
    if (await this.#handleUnifiedProjectApi(request, response, url, trustedSocket)) return;
    if (await this.#handleHome(request, response, url)) return;
    if (await this.#handleProduct(request, response, url, trustedSocket)) return;
    if (request.method === "GET" && url.pathname === "/") {
      const accept = request.headers.accept ?? "";
      if (this.#home !== undefined && accept.includes("text/html")) {
        sendRedirect(response, "/new-tab");
        return;
      }
      sendJson(response, 200, {
        service: "hypit.application",
        instance: this.instance,
        release: this.#release,
        protocolVersion: applicationProtocolVersion,
      });
      return;
    }
    fail(response, "not-found", "route-unavailable", "Application route is unavailable.");
  }

  async #listenSocket(socketPath: string): Promise<void> {
    const server = this.#socketServer;
    if (server === undefined) return;
    if (process.platform !== "win32") {
      await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
      const inUse = await new Promise<boolean>((resolveProbe) => {
        const probe = netConnect(socketPath);
        probe.once("connect", () => {
          probe.destroy();
          resolveProbe(true);
        });
        probe.once("error", () => {
          probe.destroy();
          resolveProbe(false);
        });
      });
      if (inUse) throw new Error(`Local socket ${socketPath} is already in use by another process.`);
      await unlink(socketPath).catch(() => undefined);
    }
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        rejectListen(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(socketPath);
    });
    if (process.platform !== "win32") {
      await chmod(socketPath, 0o600).catch(() => undefined);
    }
  }

  listen(): Promise<NodeApplicationServerAddress> {
    this.#shutdown.signal.throwIfAborted();
    this.#listenPromise ??= (async () => {
      if (this.#socketPath !== undefined) {
        await this.#listenSocket(this.#socketPath);
      }
      try {
        const address = await new Promise<NodeApplicationServerAddress>((resolveListen, rejectListen) => {
          const bindPort = (port: number, canFallback: boolean) => {
            const onError = (error: NodeJS.ErrnoException) => {
              this.#server.off("listening", onListening);
              if (canFallback && port !== 0 && error.code === "EADDRINUSE") {
                bindPort(0, false);
                return;
              }
              rejectListen(error);
            };
            const onListening = () => {
              this.#server.off("error", onError);
              const bound = this.#server.address() as AddressInfo;
              const origin = `http://${this.#hostname}:${bound.port}`;
              this.#address = {
                instance: this.instance,
                release: this.#release,
                protocolVersion: applicationProtocolVersion,
                origin,
                ...(this.#socketPath === undefined ? {} : { socket: this.#socketPath }),
                token: this.token,
                ...(this.#home === undefined ? {} : {
                  home: `${origin}/new-tab`,
                }),
              };
              this.#renderStageAdapter?.bindOrigin(origin);
              this.#scheduleIdleCheck();
              resolveListen(this.#address);
            };
            this.#server.once("error", onError);
            this.#server.once("listening", onListening);
            this.#server.listen(port, this.#hostname);
          };
          bindPort(this.#port, this.#allowPortFallback);
        });
        return address;
      } catch (error) {
        if (this.#socketServer?.listening) {
          await new Promise<void>((resolveClose) => this.#socketServer!.close(() => resolveClose()));
        }
        if (this.#socketPath !== undefined && process.platform !== "win32") {
          await unlink(this.#socketPath).catch(() => undefined);
        }
        throw error;
      }
    })();
    return this.#listenPromise;
  }

  sessionUrl(handle: ApplicationProductSessionHandle): string {
    if (this.#address === undefined) throw new Error("Application server is not listening.");
    return `${this.#address.origin}/sessions/${encodeURIComponent(handle)}/`;
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#draining = true;
      this.#renderStageAdapter?.unbindOrigin();
      this.#clearIdleTimer();
      this.#unsubscribeIdle?.();
      this.#shutdown.abort();
      try {
        await this.#listenPromise?.catch(() => undefined);
        const closeServer = async (srv: Server | undefined) => {
          if (srv === undefined || !srv.listening) return;
          const stopped = new Promise<void>((resolveClose, rejectClose) => {
            srv.close((error) => error === undefined ? resolveClose() : rejectClose(error));
          });
          srv.closeAllConnections();
          await stopped;
        };
        await Promise.all([closeServer(this.#server), closeServer(this.#socketServer)]);
        if (this.#socketPath !== undefined && process.platform !== "win32") {
          await unlink(this.#socketPath).catch(() => undefined);
        }
      } finally {
        if (this.#closeApplication) await this.application.close();
        else {
          const sessions = await Promise.allSettled([...this.#headlessSessions].map(session => this.application.closeProduct(session)));
          const projects = await Promise.allSettled([...this.#projectLeases].map(lease => this.application.closeProject(lease)));
          const results = [...sessions, ...projects];
          const failure = results.find(result => result.status === "rejected");
          if (failure !== undefined) throw failure.reason;
        }
        this.#projectLeases.clear();
        this.#headlessSessions.clear();
      }
    })();
    return this.#closePromise;
  }
}

export function openNodeApplicationServer(options: OpenNodeApplicationServerOptions): NodeApplicationServer {
  return new NodeApplicationServer(options);
}

async function revealPathInFileManager(targetPath: string, revealAsFile: boolean): Promise<void> {
  const folderPath = revealAsFile ? dirname(targetPath) : targetPath;
  const spec = process.platform === "darwin"
    ? {
        command: "open",
        args: revealAsFile ? ["-R", targetPath] : [folderPath],
        windowsVerbatimArguments: false,
      }
    : process.platform === "win32"
      ? (revealAsFile
          ? {
              command: "explorer.exe",
              args: [`/select,"${win32.resolve(targetPath)}"`],
              windowsVerbatimArguments: true,
            }
          : {
              command: "explorer.exe",
              args: [win32.resolve(folderPath)],
              windowsVerbatimArguments: false,
            })
      : {
          command: "xdg-open",
          args: [folderPath],
          windowsVerbatimArguments: false,
        };
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    child.once("error", error => rejectSpawn(error));
    child.once("spawn", () => {
      child.unref();
      resolveSpawn();
    });
  });
}
