import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, resolve, sep, win32 } from "node:path";
import { pipeline } from "node:stream/promises";
import { readProjectAssetEdit, type ProjectAssetMutationHooks } from "@hypit/media/asset/service";
import { assertProjectRelativePath, HypitError, type ProjectHost } from "@hypit/project";
import { openNodeFeedback } from "@hypit/project/comments/node";
import { findProjectCoverFile, type NodeProjectHost } from "@hypit/project/node";
import type { ApplicationHost, ApplicationProductSession, ApplicationProjectLease } from "../../index.js";
import { adoptExecutionToProject } from "../adopt-execution.js";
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
  readProjectComponentMedia,
  reinterpretProjectAsset,
  removeProjectAsset,
  removeProjectComponentPath,
  renameProjectAsset,
  writeProjectComponentFile,
  type ProjectComponentInspector,
  type ProjectUsageInspector,
} from "../project-inspect.js";
import {
  fail,
  jsonBody,
  pathPart,
  record,
  sendJson,
  sendRangeMediaResponse,
  type ApplicationHttpSecurity,
} from "./security.js";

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

export type ProjectRouteAdapter = {
  readonly product: string;
  handleProject?(request: NodeApplicationProjectHttpRequest): Promise<boolean>;
};

export type ProjectRoutesContext = {
  readonly application: ApplicationHost;
  readonly security: ApplicationHttpSecurity;
  readonly shutdownSignal: AbortSignal;
  readonly products: ReadonlyMap<string, ProjectRouteAdapter>;
  readonly componentInspector?: ProjectComponentInspector;
  readonly usageInspector?: ProjectUsageInspector;
  readonly assertMediaUnused?: (project: ProjectHost, assets: readonly { readonly path: string }[]) => Promise<void>;
  readonly rewriteAssetPaths?: (project: ProjectHost, rewrites: ReadonlyMap<string, string>) => Promise<void>;
};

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

async function handleProjectFeedbackRoute(
  ctx: ProjectRoutesContext,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  projectId: string,
): Promise<boolean> {
  const lease = await ctx.application.openProject({ id: projectId });
  const includeRoot = ctx.application.capabilities().localFilesystem;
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
        const document = typeof body.document === "string" ? body.document.trim() : "";
        const composition = typeof body.composition === "string" ? body.composition.trim() : "";
        if (document.length === 0 || composition.length === 0) {
          throw new HypitError(
            "invalid-request",
            "invalid-feedback-subject",
            "Project comments edit requires explicit document and composition.",
          );
        }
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

export async function handleUnifiedProjectRoutes(
  ctx: ProjectRoutesContext,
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
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const root = ctx.application.resolveProjectRoot(projectId);
    if (root === undefined) {
      fail(response, "not-found", "project-not-found", `Project ${projectId} was not found.`);
      return true;
    }
    const cover = await findProjectCoverFile(root);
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
        etag: etagHeader,
        "cache-control": cacheControl,
      });
      response.end();
      return true;
    }
    response.writeHead(200, {
      "content-type": cover.contentType,
      "content-length": cover.size,
      etag: etagHeader,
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

  if (namespace === "usage" && rest === "" && request.method === "GET") {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    if (ctx.usageInspector === undefined) {
      fail(response, "unavailable", "project-usage-unavailable", "Project usage is unavailable on this Host.");
      return true;
    }
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      sendJson(response, 200, await ctx.usageInspector(lease.host));
    } finally {
      await lease.close().catch(() => undefined);
    }
    return true;
  }

  if (namespace === "reveal" && rest === "" && request.method === "POST") {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    if (!ctx.application.capabilities().localFilesystem) {
      fail(response, "unavailable", "local-filesystem-unavailable", "Revealing project paths requires local filesystem access.");
      return true;
    }
    const root = ctx.application.resolveProjectRoot(projectId);
    if (root === undefined) {
      fail(response, "not-found", "project-not-found", `Project ${projectId} was not found.`);
      return true;
    }
    const rawBody = await jsonBody(request).catch(() => ({}));
    const body = rawBody === undefined || rawBody === null ? {} : record(rawBody, "Project reveal request");
    const rootAbs = resolve(root);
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
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const body = record(await jsonBody(request), "Project manifest patch");
    if (typeof body.name !== "string" || body.name.trim().length === 0) {
      throw new Error("Project name must be non-empty text.");
    }
    const root = ctx.application.resolveProjectRoot(projectId);
    if (root === undefined) {
      fail(response, "not-found", "project-not-found", `Project ${projectId} was not found.`);
      return true;
    }
    const updated = await ctx.application.renameProject(projectId, body.name.trim());
    sendJson(response, 200, { id: projectId, name: updated.name, manifest: updated });
    return true;
  }

  if (namespace === "assets" && rest === "" && request.method === "GET") {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const lease = await ctx.application.openProject({ id: projectId });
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
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    const signal = AbortSignal.any([ctx.shutdownSignal, disconnected.signal]);
    const lease = await ctx.application.openProject({ id: projectId });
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
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    const signal = AbortSignal.any([ctx.shutdownSignal, disconnected.signal]);
    const lease = await ctx.application.openProject({ id: projectId });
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
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const assetPath = url.searchParams.get("path")?.trim();
    if (!assetPath) {
      fail(response, "invalid-request", "invalid-asset-path", "Asset inspect requires a path query parameter.");
      return true;
    }
    const lease = await ctx.application.openProject({ id: projectId });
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
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const body = record(await jsonBody(request), "Asset reinterpret request");
    if (typeof body.path !== "string" || body.path.trim().length === 0) {
      throw new Error("Asset reinterpret requires path.");
    }
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      const updated = await reinterpretProjectAsset(lease.host, body.path.trim(), body.patch);
      sendJson(response, 200, { id: projectId, root: lease.host.boundary.root, ...updated });
    } finally {
      await lease.close().catch(() => undefined);
    }
    return true;
  }

  if (namespace === "assets" && rest === "/import" && request.method === "POST") {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (contentType === "application/json") {
      const body = record(await jsonBody(request), "Asset import request");
      if (typeof body.sourcePath !== "string" || body.sourcePath.trim().length === 0) {
        throw new Error("Asset import requires sourcePath.");
      }
      const lease = await ctx.application.openProject({ id: projectId });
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
    const lease = await ctx.application.openProject({ id: projectId });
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
    if (!ctx.security.authorized(request, trustedSocket)) {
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
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      const adopted = await adoptExecutionToProject(lease.host, {
        invocation: body.invocation.trim(),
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
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const edit = readProjectAssetEdit(await jsonBody(request));
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      const hooks: ProjectAssetMutationHooks = {
        assertUnused: async assets => {
          if (ctx.assertMediaUnused === undefined) {
            throw new Error("Removing Media requires a Project reference check.");
          }
          await ctx.assertMediaUnused(lease.host, assets);
        },
        ...(ctx.rewriteAssetPaths === undefined ? {} : {
          rewritePaths: async rewrites => {
            await ctx.rewriteAssetPaths!(lease.host, rewrites);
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
    if (!ctx.security.authorized(request, trustedSocket)) {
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
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      const updated = await renameProjectAsset(lease.host, body.path.trim(), body.name.trim(), ctx.rewriteAssetPaths);
      sendJson(response, 200, { id: projectId, root: lease.host.boundary.root, ...updated });
    } finally {
      await lease.close().catch(() => undefined);
    }
    return true;
  }

  if (namespace === "assets" && rest === "/remove" && request.method === "POST") {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    if (ctx.assertMediaUnused === undefined) {
      fail(response, "unavailable", "reference-check-unavailable", "Cross-document asset reference check is unavailable on this Host.");
      return true;
    }
    const body = record(await jsonBody(request), "Asset remove request");
    if (typeof body.path !== "string" || body.path.trim().length === 0) {
      throw new Error("Asset remove requires path.");
    }
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      const removed = await removeProjectAsset(lease.host, body.path.trim(), ctx.assertMediaUnused);
      sendJson(response, 200, { id: projectId, root: lease.host.boundary.root, ...removed });
    } finally {
      await lease.close().catch(() => undefined);
    }
    return true;
  }

  if (namespace === "components" && rest === "" && request.method === "GET") {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      const nodeHost = lease.host as unknown as NodeProjectHost;
      const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      const role = url.searchParams.get("role")?.trim() || undefined;
      const query = url.searchParams.get("component")?.trim() || url.searchParams.get("query")?.trim() || undefined;
      const locale = url.searchParams.get("locale")?.trim() || undefined;
      const inspected = await inspectProjectComponents(nodeHost, {
        ...(ctx.componentInspector === undefined ? {} : { componentInspector: ctx.componentInspector }),
        refresh,
        ...(role === undefined ? {} : { role }),
        ...(query === undefined ? {} : { query }),
        ...(locale === undefined ? {} : { locale }),
      });
      sendJson(response, 200, { id: projectId, ...inspected });
    } finally {
      await lease.close().catch(() => undefined);
    }
    return true;
  }

  if (namespace === "components" && rest === "/media" && (request.method === "GET" || request.method === "HEAD")) {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    const signal = AbortSignal.any([ctx.shutdownSignal, disconnected.signal]);
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      const result = await readProjectComponentMedia(lease.host, url.searchParams, signal);
      if (signal.aborted || response.destroyed) return true;
      const cacheControl = result.immutable ? "public, max-age=31536000, immutable" : "no-store";
      const etagHeader = `"${result.etag}"`;
      await sendRangeMediaResponse(request, response, {
        payload: result.kind === "buffered"
          ? { kind: "buffered", bytes: result.bytes }
          : { kind: "file", path: result.address, ...(result.size === undefined ? {} : { size: result.size }) },
        mediaType: result.mediaType,
        etagHeader,
        cacheControl,
      });
    } catch (error) {
      if (signal.aborted || response.destroyed) return true;
      if (error instanceof ProjectAssetNotFoundError) {
        fail(response, "not-found", "missing-component-media", error.message);
      } else {
        fail(response, "invalid-request", "invalid-component-media", error instanceof Error ? error.message : String(error));
      }
    } finally {
      await lease.close().catch(() => undefined);
    }
    return true;
  }

  if (namespace === "components" && rest === "/files" && request.method === "GET") {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      const nodeHost = lease.host as unknown as NodeProjectHost;
      const component = url.searchParams.get("component")?.trim() || undefined;
      const listed = await listProjectComponentFiles(nodeHost, component === undefined ? {} : { component });
      sendJson(response, 200, { id: projectId, ...listed });
    } finally {
      await lease.close().catch(() => undefined);
    }
    return true;
  }

  if (namespace === "components" && rest === "/file" && request.method === "GET") {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const rawPath = url.searchParams.get("path")?.trim() ?? "";
    const lease = await ctx.application.openProject({ id: projectId });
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
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const body = record(await jsonBody(request), "Component write request");
    if (typeof body.path !== "string" || typeof body.content !== "string") {
      throw new HypitError("invalid-request", "invalid-component-write", "Component write requires path and content strings.");
    }
    const lease = await ctx.application.openProject({ id: projectId });
    try {
      const nodeHost = lease.host as unknown as NodeProjectHost;
      const written = await writeProjectComponentFile(nodeHost, body.path, body.content, ctx.componentInspector);
      sendJson(response, 200, { id: projectId, ...written });
    } finally {
      await lease.close().catch(() => undefined);
    }
    return true;
  }

  if (namespace === "components" && rest === "/file" && request.method === "DELETE") {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const rawPath = url.searchParams.get("path")?.trim() ?? "";
    const lease = await ctx.application.openProject({ id: projectId });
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
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    return await handleProjectFeedbackRoute(ctx, request, response, url, projectId);
  }

  const projectHandlers = [...ctx.products.values()].filter(adapter => adapter.handleProject !== undefined);
  if (projectHandlers.length > 0) {
    if (!ctx.security.authorized(request, trustedSocket)) {
      fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
      return true;
    }
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    const signal = AbortSignal.any([ctx.shutdownSignal, disconnected.signal]);
    for (const adapter of projectHandlers) {
      const active = ctx.application.activeProductSession(projectId, adapter.product);
      const release = active === undefined ? undefined : ctx.application.connectProduct(active.handle);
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
          openProject: () => ctx.application.openProject({ id: projectId }),
        });
        if (handled) return true;
      } finally {
        release?.();
      }
    }
  }

  return false;
}
