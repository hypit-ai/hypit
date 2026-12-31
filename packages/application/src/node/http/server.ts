import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { httpStatus, hypitError, type ProjectHost } from "@hypit/project";
import {
  applicationProtocolVersion,
  type ApplicationHost,
  type ApplicationProductSession,
  type ApplicationProductSessionHandle,
  type HostHealthActiveWork,
  type HostHealthResponse,
} from "../../index.js";
import type { ProjectComponentInspector, ProjectUsageInspector } from "../project-inspect.js";
import { upgradeApplicationWebSocket, upgradeJsonWebSocket, type JsonWebSocketConnection } from "../ws.js";
import { handleCommunityRoutes } from "./community.js";
import { handleControlRoutes, handleDeepLinkOpen, type ControlRouteContext } from "./control.js";
import { handlePacksRoutes } from "./packs.js";
import {
  handleUnifiedProjectRoutes,
  type NodeApplicationProjectHttpRequest,
} from "./projects.js";
import { ApplicationHttpSecurity, fail, pathPart, sendJson, sendRedirect } from "./security.js";

export { applicationProtocolVersion, type NodeApplicationProjectHttpRequest };

export type NodeApplicationProductRequest = {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly session: ApplicationProductSession;
  readonly sessionHandle: ApplicationProductSessionHandle;
  readonly pathname: string;
  readonly url: URL;
  readonly signal: AbortSignal;
  readonly isLoopback?: boolean;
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
  handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    context?: { readonly isLoopback?: boolean },
  ): Promise<boolean>;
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
  activeClientCount?(): number;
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
  /** Declare a trusted reverse proxy in front of this server (`HYPIT_TRUSTED_PROXY=1`). */
  readonly trustedProxy?: boolean;
  /** Hypit distribution release reported by health and the published address. */
  readonly release: string;
  /** Optional idle grace timeout in milliseconds before triggering graceful shutdown. */
  readonly idleTimeoutMs?: number;
  /** Product-supplied component/offering inspector for `GET /api/projects/:id/components`. */
  readonly componentInspector?: ProjectComponentInspector;
  /** Project owner snapshots and asset references for GET /api/projects/:id/usage. */
  readonly usageInspector?: ProjectUsageInspector;
  /** Cross-document media reference check invoked before removing assets or folders. */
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

const IN_FLIGHT_DRAIN_TIMEOUT_MS = 5_000;
const ACTIVE_WORK_DRAIN_TIMEOUT_MS = 10_000;

function isEventStreamPath(method: string | undefined, pathname: string): boolean {
  if (method !== "GET") return false;
  return /^\/api\/application\/project-leases\/[^/]+\/events$/u.test(pathname)
    || /^\/(?:api\/)?sessions\/[^/]+\/api\/events$/u.test(pathname)
    || /^\/api\/execution\/invocations\/[^/]+\/events$/u.test(pathname);
}

export class NodeApplicationServer {
  readonly application: ApplicationHost;
  readonly instance: string;
  readonly token: string;
  readonly #hostname: string;
  readonly #security: ApplicationHttpSecurity;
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
  readonly #componentInspector: ProjectComponentInspector | undefined;
  readonly #usageInspector: ProjectUsageInspector | undefined;
  readonly #assertMediaUnused: ((project: ProjectHost, assets: readonly { readonly path: string }[]) => Promise<void>) | undefined;
  readonly #rewriteAssetPaths: ((project: ProjectHost, rewrites: ReadonlyMap<string, string>) => Promise<void>) | undefined;
  readonly #server: Server;
  readonly #socketServer: Server | undefined;
  readonly #shutdown = new AbortController();
  readonly #sseShutdown = new AbortController();
  readonly #closeApplication: boolean;
  readonly #projectLeases = new Set<string>();
  readonly #headlessSessions = new Set<ApplicationProductSessionHandle>();
  readonly #unsubscribeIdle: (() => void) | undefined;
  #inFlightRequests = 0;
  #sseConnections = 0;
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
    const trustedProxy = options.trustedProxy === true;
    const requireAuth = options.requireAuth === true || !isLoopbackBind || trustedProxy;
    this.#release = options.release;
    this.#port = options.port ?? 0;
    this.#allowPortFallback = options.allowPortFallback === true;
    this.#socketPath = options.socketPath;
    const managedHost = this.application.capabilities().managedHost;
    this.#idleTimeoutMs = !managedHost && options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0
      ? options.idleTimeoutMs
      : undefined;
    this.#onShutdownRequested = options.onShutdownRequested;
    this.token = options.token ?? randomBytes(32).toString("base64url");
    this.#home = options.home;
    this.#executionAdapter = options.executionAdapter;
    this.#renderStageAdapter = options.renderStageAdapter;
    this.#renderWorkerAdapter = options.renderWorkerAdapter;
    this.#componentInspector = options.componentInspector;
    this.#usageInspector = options.usageInspector;
    this.#assertMediaUnused = options.assertMediaUnused;
    this.#rewriteAssetPaths = options.rewriteAssetPaths;
    if (this.token.length < 32) throw new Error("Application server token is too short.");
    this.#security = new ApplicationHttpSecurity({
      token: this.token,
      isLoopbackBind,
      requireAuth,
      trustedProxy,
      getOrigin: () => this.#address?.origin,
    });
    for (const product of options.products) {
      if (this.#products.has(product.product)) {
        throw new Error(`Application server repeats Product adapter ${product.product}.`);
      }
      this.#products.set(product.product, product);
    }

    const dispatch = (trustedSocket: boolean) => async (request: IncomingMessage, response: ServerResponse) => {
      const rawUrl = request.url ?? "/";
      const queryIndex = rawUrl.indexOf("?");
      const rawPathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
      const isEventStream = isEventStreamPath(request.method, rawPathname);
      if (isEventStream) this.#sseConnections += 1;
      else this.#inFlightRequests += 1;
      this.#clearIdleTimer();
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (isEventStream) this.#sseConnections = Math.max(0, this.#sseConnections - 1);
        else this.#inFlightRequests = Math.max(0, this.#inFlightRequests - 1);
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

    const handleUpgrade = (trustedSocket: boolean) => (
      request: IncomingMessage,
      socket: import("node:stream").Duplex,
      head: Buffer,
    ) => {
      const reject = (status: number, text: string) => {
        if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      };
      if (!trustedSocket && !this.#security.isAllowedHost(request.headers.host)) {
        reject(400, "Bad Request");
        return;
      }
      const hostHeader = trustedSocket ? "127.0.0.1" : (request.headers.host ?? this.#hostname);
      const url = new URL(request.url ?? "/", `${this.#requestProtocol(request, trustedSocket)}://${hostHeader}`);
      const isAppWs = url.pathname === "/api/application/ws";
      const isRenderWorkerWs = url.pathname === "/api/render-worker";
      if (!isAppWs && !isRenderWorkerWs) {
        reject(404, "Not Found");
        return;
      }
      if (this.#draining) {
        reject(503, "Service Unavailable");
        return;
      }
      const selectedProtocol = this.#security.extractWsBearerProtocol(request);
      if (!this.#security.authorized(request, trustedSocket, true, url, selectedProtocol)) {
        reject(401, "Unauthorized");
        return;
      }
      if (isRenderWorkerWs) {
        if (this.#renderWorkerAdapter === undefined) {
          reject(503, "Service Unavailable");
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
        const isLoopback = this.#isLoopbackRequest(request, trustedSocket);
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

  #activeWork(excludeCurrentRequest = false): HostHealthActiveWork {
    const appActive = this.application.activeWorkSummary();
    const activeRenderClients = this.#renderWorkerAdapter?.activeClientCount?.() ?? 0;
    return {
      inFlightRequests: Math.max(0, this.#inFlightRequests - (excludeCurrentRequest ? 1 : 0)),
      jobs: appActive.jobs,
      activeCovers: appActive.activeCovers,
      activeSurfaces: appActive.surfaces,
      activeRenderClients,
    };
  }

  #healthPayload(excludeCurrentRequest = false): HostHealthResponse {
    return {
      service: "hypit.application",
      instance: this.instance,
      release: this.#release,
      protocolVersion: applicationProtocolVersion,
      capabilities: this.application.capabilities(),
      activeWork: this.#activeWork(excludeCurrentRequest),
    };
  }

  #isIdle(): boolean {
    if (this.#inFlightRequests > 0 || this.#sseConnections > 0 || this.#wsConnections > 0) return false;
    const active = this.application.activeWorkSummary();
    return active.projectLeases === 0 && active.sessions === 0 && active.jobs === 0 && active.activeCovers === 0;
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

  #controlContext(): ControlRouteContext {
    return {
      application: this.application,
      security: this.#security,
      instance: this.instance,
      release: this.#release,
      shutdownSignal: this.#shutdown.signal,
      sseShutdownSignal: this.#sseShutdown.signal,
      projectLeases: this.#projectLeases,
      headlessSessions: this.#headlessSessions,
      getOrigin: () => this.#address?.origin,
      sessionUrl: (handle) => this.sessionUrl(handle),
      initiateShutdown: (reason) => {
        this.#draining = true;
        this.#clearIdleTimer();
        if (this.#onShutdownRequested !== undefined) this.#onShutdownRequested(reason);
        else void this.close();
      },
    };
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
      || /^\/projects\/[^/]+(?:\/[a-z][a-z0-9-]*)?\/?$/u.test(pathname);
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

  #requestProtocol(request: IncomingMessage, trustedSocket: boolean): "http" | "https" {
    if (!trustedSocket && this.#security.trustedProxy) {
      const raw = request.headers["x-forwarded-proto"];
      const first = (Array.isArray(raw) ? raw[0] : raw)?.split(",")[0]?.trim().toLowerCase();
      if (first === "https") return "https";
      if (first === "http") return "http";
    }
    return "http";
  }

  #isLoopbackRequest(request: IncomingMessage, trustedSocket: boolean): boolean {
    if (this.#security.trustedProxy) return false;
    const forwardedFor = request.headers["x-forwarded-for"];
    if (typeof forwardedFor === "string" && forwardedFor.trim().length > 0) return false;
    const forwarded = request.headers.forwarded;
    if (typeof forwarded === "string" && forwarded.trim().length > 0) return false;
    const remoteAddress = request.socket.remoteAddress ?? "";
    return trustedSocket
      || remoteAddress === "127.0.0.1"
      || remoteAddress === "::1"
      || remoteAddress === "::ffff:127.0.0.1";
  }

  async #handleProduct(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    trustedSocket: boolean,
    isLoopback: boolean,
  ): Promise<boolean> {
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
    if (adapter.capabilityRoute?.(subpath) !== true && !this.#security.authorized(request, trustedSocket)) {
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
      signal: request.method === "GET" && subpath === "/api/events" ? this.#sseShutdown.signal : this.#shutdown.signal,
      isLoopback,
    });
    if (!handled) fail(response, "not-found", "operation-unavailable", "Product operation is unavailable.");
    return true;
  }

  async #handleExecution(request: IncomingMessage, response: ServerResponse, url: URL, trustedSocket: boolean): Promise<boolean> {
    if (url.pathname !== "/api/execution" && !url.pathname.startsWith("/api/execution/")) return false;
    if (!this.#security.hasBearerAuth(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Execution authorization requires a Bearer token.");
      return true;
    }
    if (this.#executionAdapter === undefined) {
      fail(response, "unavailable", "execution-unavailable", "Local Execution is not embedded on this Host.");
      return true;
    }
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    const baseSignal = isEventStreamPath(request.method, url.pathname) ? this.#sseShutdown.signal : this.#shutdown.signal;
    const handled = await this.#executionAdapter.handle(request, response, AbortSignal.any([baseSignal, disconnected.signal]));
    if (!handled && !response.destroyed) {
      fail(response, "not-found", "route-unavailable", "Unknown Execution route.");
    }
    return true;
  }

  async #handle(request: IncomingMessage, response: ServerResponse, trustedSocket: boolean): Promise<void> {
    if (!trustedSocket && !this.#security.isAllowedHost(request.headers.host)) {
      fail(response, "invalid-request", "host-not-allowed", this.#security.isLoopbackBind && !this.#security.trustedProxy
        ? "Non-loopback Host header is rejected."
        : "Invalid Host header is rejected.");
      return;
    }
    const hostHeader = trustedSocket ? "127.0.0.1" : (request.headers.host ?? this.#hostname);
    const url = new URL(request.url ?? "/", `${this.#requestProtocol(request, trustedSocket)}://${hostHeader}`);
    const isLoopback = this.#isLoopbackRequest(request, trustedSocket);
    if (request.method === "GET" && url.pathname === "/api/health") {
      sendJson(response, 200, this.#healthPayload(true));
      return;
    }
    if (url.pathname.startsWith("/__render-stage/") && this.#renderStageAdapter !== undefined
      && await this.#renderStageAdapter.handle(request, response, url, { isLoopback })) return;
    if (this.#draining) {
      fail(response, "unavailable", "host-draining", "Hypit Host is shutting down.");
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/ws-ticket") {
      if (!this.#security.authorized(request, trustedSocket)) {
        fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
        return;
      }
      sendJson(response, 200, this.#security.issueWsTicket());
      return;
    }
    if (!trustedSocket && !this.#security.trustedProxy && request.method === "GET" && url.hostname === "localhost"
      && !url.pathname.startsWith("/api/") && this.#address !== undefined && this.#hostname === "127.0.0.1") {
      sendRedirect(response, `${this.#address.origin}${url.pathname}${url.search}`);
      return;
    }
    const controlCtx = this.#controlContext();
    if (await handleDeepLinkOpen(controlCtx, request, response, url, trustedSocket)) return;
    if (await this.#handleExecution(request, response, url, trustedSocket)) return;
    if (await handlePacksRoutes({ application: this.application, security: this.#security }, request, response, url, trustedSocket)) return;
    if (await handleCommunityRoutes({ application: this.application, security: this.#security }, request, response, url, trustedSocket)) return;
    if (await handleControlRoutes(controlCtx, request, response, url, trustedSocket, isLoopback)) return;
    if (await handleUnifiedProjectRoutes({
      application: this.application,
      security: this.#security,
      shutdownSignal: this.#shutdown.signal,
      products: this.#products,
      ...(this.#usageInspector === undefined ? {} : { usageInspector: this.#usageInspector }),
      ...(this.#componentInspector === undefined ? {} : { componentInspector: this.#componentInspector }),
      ...(this.#assertMediaUnused === undefined ? {} : { assertMediaUnused: this.#assertMediaUnused }),
      ...(this.#rewriteAssetPaths === undefined ? {} : { rewriteAssetPaths: this.#rewriteAssetPaths }),
    }, request, response, url, trustedSocket)) return;
    if (await this.#handleHome(request, response, url)) return;
    if (await this.#handleProduct(request, response, url, trustedSocket, isLoopback)) return;
    if (request.method === "GET" && url.pathname === "/") {
      const accept = request.headers.accept ?? "";
      if (this.#home !== undefined && accept.includes("text/html")) {
        sendRedirect(response, `/new-tab${url.search}`);
        return;
      }
      sendJson(response, 200, this.#healthPayload(true));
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

  async #drainInFlightRequests(): Promise<void> {
    const deadline = Date.now() + IN_FLIGHT_DRAIN_TIMEOUT_MS;
    while (this.#inFlightRequests > 0 && Date.now() < deadline) {
      await delay(50);
    }
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#draining = true;
      this.#clearIdleTimer();
      this.#unsubscribeIdle?.();
      this.#sseShutdown.abort();
      await this.#drainInFlightRequests();
      await this.application.drainActiveWork(ACTIVE_WORK_DRAIN_TIMEOUT_MS);
      this.#renderStageAdapter?.unbindOrigin();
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
