import type { IncomingMessage, ServerResponse } from "node:http";
import { isCapabilityProtocolId, type CapabilityProtocolId } from "@hypit/execution/model";
import { HypitError, parseLocalePreference } from "@hypit/project";
import { isSemanticRoute, parseSurfaceFocusTarget } from "../../bridge/index.js";
import {
  applicationProtocolVersion,
  defaultWorkspaceMode,
  isValidExecutionConcurrency,
  isValidPackId,
  MAX_EXECUTION_CONCURRENCY,
  MIN_EXECUTION_CONCURRENCY,
  workspaceRoute,
  workspaceSurfaceDescriptor,
  type ApplicationHost,
  type ApplicationProductSessionHandle,
  type ApplicationWorkspaceMode,
} from "../../index.js";
import { serveApplicationEventStream } from "../event-stream.js";
import {
  fail,
  jsonBody,
  pathPart,
  record,
  sendJson,
  sendRedirect,
  type ApplicationHttpSecurity,
} from "./security.js";

export type ControlRouteContext = {
  readonly application: ApplicationHost;
  readonly security: ApplicationHttpSecurity;
  readonly instance: string;
  readonly release: string;
  readonly shutdownSignal: AbortSignal;
  readonly projectLeases: Set<string>;
  readonly headlessSessions: Set<ApplicationProductSessionHandle>;
  readonly getOrigin: () => string | undefined;
  readonly sessionUrl: (handle: ApplicationProductSessionHandle) => string;
  readonly initiateShutdown: (reason: "handover" | "stop") => void;
};

function parseOpenMode(raw: string | null | undefined): ApplicationWorkspaceMode | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = raw.trim();
  return /^[a-z][a-z0-9-]{0,63}$/u.test(trimmed) ? trimmed : undefined;
}

function buildTransientPresentationQuery(url: URL): string {
  const params = new URLSearchParams();
  const theme = url.searchParams.get("theme")?.trim();
  if (theme === "light" || theme === "dark") params.set("theme", theme);
  const locale = url.searchParams.get("locale")?.trim();
  if (locale !== undefined && locale.length > 0 && parseLocalePreference(locale) !== undefined) {
    params.set("locale", locale);
  }
  const qs = params.toString();
  return qs.length > 0 ? `?${qs}` : "";
}

export async function handleDeepLinkOpen(
  ctx: ControlRouteContext,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  trustedSocket: boolean,
): Promise<boolean> {
  if (request.method !== "GET" || url.pathname !== "/open") return false;
  if (!ctx.security.authorized(request, trustedSocket)) {
    fail(response, "unauthorized", "authorization-required", "Application authorization is required. Launch Hypit via hypit open or your shell.");
    return true;
  }
  const root = url.searchParams.get("root")?.trim();
  const idParam = url.searchParams.get("project")?.trim();
  const mode = parseOpenMode(url.searchParams.get("mode"));
  const suffix = buildTransientPresentationQuery(url);

  let projectId = idParam;
  if (root) {
    const registered = await ctx.application.registerProject(root);
    projectId = registered.id;
  }
  if (!projectId) {
    sendRedirect(response, `/new-tab${suffix}`);
    return true;
  }
  sendRedirect(response, `${workspaceRoute(projectId, mode ?? defaultWorkspaceMode)}${suffix}`);
  return true;
}

export async function handleControlRoutes(
  ctx: ControlRouteContext,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  trustedSocket: boolean,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/application")) return false;
  if (!ctx.security.authorized(request, trustedSocket)) {
    fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/handover") {
    if (!ctx.security.hasBearerAuth(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Programmatic authorization is required for Host handover.");
      return true;
    }
    if (ctx.application.capabilities().managedHost) {
      fail(
        response,
        "conflict",
        "host-managed",
        "This Hypit Host is managed by an external host. Stop or restart it via SIGTERM.",
      );
      return true;
    }
    const raw = await jsonBody(request).catch(() => ({}));
    const body = raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? raw as { readonly reason?: unknown; readonly force?: unknown }
      : {};
    const reason = body.reason === "stop" ? "stop" : "handover";
    const force = body.force === true;
    const active = ctx.application.activeWorkSummary();
    if (!force && (active.jobs > 0 || active.activeCovers > 0)) {
      fail(
        response,
        "conflict",
        "handover-blocked",
        `${active.jobs + active.activeCovers} active background job(s) are running. Wait for completion or pass force to stop.`,
      );
      return true;
    }
    sendJson(response, 202, {
      status: "draining",
      reason,
      instance: ctx.instance,
      release: ctx.release,
      protocolVersion: applicationProtocolVersion,
    });
    setImmediate(() => ctx.initiateShutdown(reason));
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/application") {
    await Promise.all([
      ctx.application.refreshDiscoveredProjects().catch(() => undefined),
      ctx.application.refreshAccount(AbortSignal.timeout(1_200)).catch(() => undefined),
      ctx.application.refreshExecution(AbortSignal.timeout(1_200)).catch(() => undefined),
    ]);
    sendJson(response, 200, ctx.application.observe());
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/application/hardware") {
    const hardware = await ctx.application.hardwareProfile();
    if (hardware === undefined) {
      fail(response, "unavailable", "runtime-unavailable", "Local media runtime is unavailable on this Host.");
      return true;
    }
    sendJson(response, 200, hardware);
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/application/jobs") {
    sendJson(response, 200, { jobs: ctx.application.jobs.observe() });
    return true;
  }

  const cancelJobMatch = /^\/api\/application\/jobs\/([^/]+)\/cancel$/u.exec(url.pathname);
  if (request.method === "POST" && cancelJobMatch !== null) {
    const jobId = pathPart(cancelJobMatch[1]!, "Application job id");
    const cancelled = await ctx.application.jobs.cancel(jobId);
    if (!cancelled) {
      fail(response, "not-found", "job-not-cancellable", `Active cancellable job ${jobId} was not found.`);
      return true;
    }
    sendJson(response, 200, { id: jobId, cancelled: true });
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/application/account") {
    const account = await ctx.application.refreshAccount(AbortSignal.timeout(3_000)).catch(() => ctx.application.account());
    sendJson(response, 200, account);
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/application/account/avatar") {
    const avatar = await ctx.application.fetchAccountAvatar(AbortSignal.timeout(8_000)).catch(() => undefined);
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
    const account = await ctx.application.refreshAccount(AbortSignal.timeout(5_000), { force: true });
    await ctx.application.refreshExecution(AbortSignal.timeout(2_000)).catch(() => undefined);
    sendJson(response, 200, { account });
    return true;
  }

  if (
    request.method === "POST"
    && (
      url.pathname === "/api/application/account/login"
      || url.pathname === "/api/application/account/login/complete"
      || url.pathname === "/api/application/account/login/cancel"
      || url.pathname === "/api/application/account/logout"
    )
    && ctx.application.account().mode === "managed"
  ) {
    fail(response, "conflict", "managed-account", "Account credentials are managed by the external host.");
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/account/login") {
    const raw = await jsonBody(request).catch(() => ({}));
    const body = raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? raw as { readonly manual?: unknown }
      : {};
    const attempt = await ctx.application.beginAccountLogin({
      ...(body.manual === true ? { manual: true } : {}),
    });
    sendJson(response, 201, { attempt, account: ctx.application.account() });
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
    const account = await ctx.application.completeAccountLogin(body.id, body.code);
    sendJson(response, 200, { account });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/account/login/cancel") {
    const raw = await jsonBody(request).catch(() => ({}));
    const body = raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? raw as { readonly id?: unknown }
      : {};
    const account = ctx.application.cancelAccountLogin(typeof body.id === "string" ? body.id : undefined);
    sendJson(response, 200, { account });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/account/logout") {
    const account = await ctx.application.logoutAccount();
    sendJson(response, 200, { account });
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/application/execution/defaults") {
    const protocolFilter = url.searchParams.get("protocol")?.trim();
    if (protocolFilter !== undefined && !isCapabilityProtocolId(protocolFilter)) {
      fail(response, "invalid-request", "invalid-request", `Unknown execution protocol "${protocolFilter}".`);
      return true;
    }
    const defaults = await ctx.application.executionDefaults({
      ...(protocolFilter === undefined ? {} : { protocol: protocolFilter }),
      includeModels: url.searchParams.get("models") === "1",
      signal: AbortSignal.timeout(3_000),
    });
    sendJson(response, 200, defaults);
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/execution/refresh") {
    const execution = await ctx.application.refreshExecution(AbortSignal.timeout(3_000));
    sendJson(response, 200, { execution });
    return true;
  }

  const executionDoctorMatch = /^\/api\/application\/execution\/([^/]+)\/doctor$/u.exec(url.pathname);
  if (request.method === "GET" && executionDoctorMatch !== null) {
    const environment = pathPart(executionDoctorMatch[1]!, "Execution Environment id");
    const findings = await ctx.application.doctorExecution(environment, AbortSignal.timeout(8_000));
    sendJson(response, 200, { environment, findings });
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
    const updated = await ctx.application.updateSettings({
      ...(typeof body.defaultProjectsDir === "string" ? { defaultProjectsDir: body.defaultProjectsDir } : {}),
      ...(typeof body.preferredPort === "number" ? { preferredPort: body.preferredPort } : {}),
      ...(body.theme === "light" || body.theme === "dark" || body.theme === "system" ? { theme: body.theme } : {}),
      ...(parsedLocale !== undefined ? { locale: parsedLocale } : {}),
      ...(typeof body.prerender === "boolean" ? { prerender: body.prerender } : {}),
      ...(body.previewQuality !== undefined ? { previewQuality: body.previewQuality } : {}),
      ...(body.previewTransport !== undefined ? { previewTransport: body.previewTransport } : {}),
      ...(typeof body.executionConcurrency === "number" ? { executionConcurrency: body.executionConcurrency } : {}),
      ...(pinnedPacks !== undefined ? { pinnedPacks } : {}),
      ...(body.defaultModels !== undefined ? { defaultModels } : {}),
    });
    sendJson(response, 200, updated);
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/projects/create") {
    const body = record(await jsonBody(request), "Create project request");
    if (typeof body.name !== "string") throw new Error("Project creation requires a name.");
    const created = await ctx.application.createProject({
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
    const registered = await ctx.application.registerProject(body.root);
    sendJson(response, 201, registered);
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/projects/initialize") {
    const body = record(await jsonBody(request), "Initialize directory request");
    if (typeof body.root !== "string") throw new Error("Directory initialization requires a root path.");
    const initialized = await ctx.application.initializeDirectory(
      body.root,
      typeof body.name === "string" ? body.name : undefined,
    );
    sendJson(response, 201, initialized);
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/projects") {
    const project = await ctx.application.openProject(await jsonBody(request));
    if (ctx.shutdownSignal.aborted || response.destroyed) {
      await project.close();
      return true;
    }
    ctx.projectLeases.add(project.handle);
    sendJson(response, 201, { handle: project.handle, project: project.project });
    return true;
  }

  const registeredProjectPrefix = "/api/application/projects/";
  if (url.pathname.startsWith(registeredProjectPrefix)) {
    const parts = url.pathname.slice(registeredProjectPrefix.length).split("/");
    const projectId = pathPart(parts[0]!, "Project id");
    if (parts.length === 1 && request.method === "GET") {
      const lease = await ctx.application.openProject({ id: projectId });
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
      const updated = await ctx.application.updateProjectMeta(projectId, {
        ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
      });
      sendJson(response, 200, updated);
      return true;
    }
    if (parts.length === 1 && request.method === "DELETE") {
      await ctx.application.unregisterProject(projectId);
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
      return true;
    }
    if (parts.length === 2 && parts[1] === "trash" && request.method === "POST") {
      await ctx.application.trashProject(projectId);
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
      const project = ctx.application.project(lease);
      if (projection === undefined) {
        sendJson(response, 200, await project.observe());
      } else {
        const lifetime = new AbortController();
        const signal = AbortSignal.any([lifetime.signal, ctx.shutdownSignal]);
        serveApplicationEventStream(response, signal, (listener) => {
          const unsubscribeProject = project.subscribe(listener);
          const unsubscribeApplication = ctx.application.subscribe((event) => {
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
    ctx.projectLeases.delete(lease);
    await ctx.application.closeProject(lease);
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/sessions/attach") {
    const body = record(await jsonBody(request), "Attach Product Session request");
    if (typeof body.projectId !== "string" || typeof body.product !== "string" || typeof body.document !== "string") {
      throw new HypitError("invalid-request", "invalid-request", "Attach Product Session requires projectId, product and document.");
    }
    const provider = ctx.application.productByRouteSegment(body.product);
    if (provider === undefined) {
      throw new HypitError("not-found", "product-not-found", `Product route ${body.product} is unavailable.`);
    }
    const surfaceId = typeof body.surfaceId === "string" && body.surfaceId.trim().length > 0
      ? body.surfaceId.trim()
      : undefined;
    const attached = await ctx.application.attachSemanticProductSession({
      projectId: body.projectId,
      product: provider.product,
      document: body.document,
      ...(surfaceId === undefined ? {} : { surfaceId }),
    });
    const origin = ctx.getOrigin();
    sendJson(response, 200, {
      handle: attached.handle,
      surfaceId: attached.surfaceId,
      project: attached.project,
      product: attached.product,
      document: attached.document,
      route: attached.route,
      ...(attached.surface === undefined ? {} : { surface: attached.surface }),
      url: attached.route !== undefined && origin !== undefined
        ? `${origin}${attached.route}`
        : ctx.sessionUrl(attached.handle),
    });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/open") {
    const raw = await jsonBody(request).catch(() => ({}));
    const body = record(raw, "Open navigation request");
    if (body.root !== undefined && typeof body.root !== "string") {
      throw new HypitError("invalid-request", "invalid-request", "Open navigation root must be a string.");
    }
    if (body.projectId !== undefined && typeof body.projectId !== "string") {
      throw new HypitError("invalid-request", "invalid-request", "Open navigation projectId must be a string.");
    }
    if (body.mode !== undefined && (typeof body.mode !== "string" || parseOpenMode(body.mode) === undefined)) {
      throw new HypitError("invalid-request", "invalid-mode", `Unsupported workspace mode "${String(body.mode)}".`);
    }
    if (body.route !== undefined && !isSemanticRoute(body.route)) {
      throw new HypitError("invalid-request", "invalid-route", "Open navigation route must start with '/'.");
    }
    const focus = body.focus === undefined ? undefined : parseSurfaceFocusTarget(body.focus);
    if (body.focus !== undefined && focus === undefined) {
      throw new HypitError("invalid-request", "invalid-focus", "Open navigation focus target is invalid.");
    }
    const opened = await ctx.application.openNavigation({
      ...(typeof body.root === "string" ? { root: body.root } : {}),
      ...(typeof body.projectId === "string" ? { projectId: body.projectId } : {}),
      ...(typeof body.mode === "string" ? { mode: body.mode.trim() } : {}),
      ...(typeof body.route === "string" ? { route: body.route } : {}),
      ...(focus === undefined ? {} : { focus }),
    });
    const origin = ctx.getOrigin();
    sendJson(response, 200, {
      ...opened,
      url: origin !== undefined ? `${origin}${opened.route}` : opened.route,
    });
    return true;
  }

  if (request.method === "GET" && url.pathname === "/api/application/context") {
    const projectId = url.searchParams.get("projectId")?.trim() || undefined;
    const surfaceId = url.searchParams.get("surfaceId")?.trim() || undefined;
    const contexts = ctx.application.observeContext({
      ...(projectId === undefined ? {} : { projectId }),
      ...(surfaceId === undefined ? {} : { surfaceId }),
    });
    sendJson(response, 200, { contexts });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/application/sessions") {
    const body = record(await jsonBody(request), "Product Session request");
    if (typeof body.project !== "string" || typeof body.product !== "string") {
      throw new HypitError("invalid-request", "invalid-request", "Product Session request requires project and product handles.");
    }
    if (body.browser !== undefined && typeof body.browser !== "boolean") {
      throw new HypitError("invalid-request", "invalid-request", "Product Session browser mode must be boolean.");
    }
    const session = await ctx.application.launchProduct({
      project: body.project,
      product: body.product,
      input: body.input,
      browser: body.browser === true,
    });
    if (ctx.shutdownSignal.aborted || response.destroyed) {
      await session.close();
      return true;
    }
    if (body.browser !== true) ctx.headlessSessions.add(session.handle);
    const origin = ctx.getOrigin();
    sendJson(response, 201, {
      handle: session.handle,
      project: session.project,
      product: session.product,
      ...(session.document === undefined ? {} : { document: session.document }),
      ...(session.route === undefined ? {} : { route: session.route }),
      url: body.browser === true && session.route !== undefined && origin !== undefined
        ? `${origin}${session.route}`
        : ctx.sessionUrl(session.handle),
    });
    return true;
  }

  const sessionPrefix = "/api/application/sessions/";
  if (url.pathname.startsWith(sessionPrefix)) {
    const parts = url.pathname.slice(sessionPrefix.length).split("/");
    const session = pathPart(parts[0]!, "Product Session handle");
    if (parts.length === 1 && request.method === "DELETE") {
      await ctx.application.closeProductFromCaller(session);
      ctx.headlessSessions.delete(session);
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
      return true;
    }
  }

  fail(response, "not-found", "operation-unavailable", "Application operation is unavailable.");
  return true;
}
