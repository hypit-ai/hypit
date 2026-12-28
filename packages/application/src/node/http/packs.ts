import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import {
  assertPackComponentSlug,
  assertPackId,
  PackNotInstalledError,
  type ApplicationHost,
  type PackAdoptItem,
} from "../../index.js";
import {
  fail,
  jsonBody,
  record,
  sendJson,
  sendRangeMediaResponse,
  type ApplicationHttpSecurity,
} from "./security.js";

export type PacksRoutesContext = {
  readonly application: ApplicationHost;
  readonly security: ApplicationHttpSecurity;
};

function respondGrantError(response: ServerResponse, error: unknown): boolean {
  if (error !== null && typeof error === "object" && "status" in error && "code" in error) {
    const candidate = error as {
      readonly status?: unknown;
      readonly code?: unknown;
      readonly message?: unknown;
      readonly unlockUrl?: unknown;
      readonly retryAfterSeconds?: unknown;
      readonly requestId?: unknown;
    };
    if (typeof candidate.status === "number" && typeof candidate.code === "string"
      && [400, 401, 403, 404, 409, 410, 429, 502, 503].includes(candidate.status)) {
      const message = typeof candidate.message === "string" ? candidate.message : "Pack request failed.";
      sendJson(response, candidate.status, {
        error: message,
        code: candidate.code,
        owner: "packs",
        message,
        ...(typeof candidate.unlockUrl === "string" ? { unlockUrl: candidate.unlockUrl } : {}),
        ...(typeof candidate.retryAfterSeconds === "number" ? { retryAfterSeconds: candidate.retryAfterSeconds } : {}),
        ...(typeof candidate.requestId === "string" ? { requestId: candidate.requestId } : {}),
      });
      return true;
    }
  }
  return false;
}

export async function handlePacksRoutes(
  ctx: PacksRoutesContext,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  trustedSocket: boolean,
): Promise<boolean> {
  if (url.pathname !== "/api/packs" && !url.pathname.startsWith("/api/packs/")) {
    return false;
  }
  if (!ctx.security.authorized(request, trustedSocket)) {
    fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
    return true;
  }
  const packs = ctx.application.packs;
  if (packs === undefined) {
    fail(response, "unavailable", "packs-unavailable", "Packs service is unavailable on this Host.");
    return true;
  }

  const disconnected = new AbortController();
  response.once("close", () => disconnected.abort());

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
      if (typeof body.projectId !== "string" || body.projectId.trim().length === 0) {
        throw new Error("Pack adopt requires a non-empty projectId.");
      }
      if (!Array.isArray(body.items) || body.items.length === 0) {
        throw new Error("Pack adopt requires a non-empty items array.");
      }
      const items: PackAdoptItem[] = body.items.map((rawItem, index) => {
        const item = record(rawItem, `Pack adopt item ${index}`);
        if (typeof item.packId !== "string" || item.packId.trim().length === 0) {
          throw new Error(`Pack adopt item ${index} requires a non-empty packId.`);
        }
        const packId = item.packId.trim();
        assertPackId(packId, `Pack adopt item ${index} packId`);
        if (item.kind === "component") {
          if (typeof item.slug !== "string" || item.slug.trim().length === 0) {
            throw new Error(`Pack adopt item ${index} requires a non-empty slug.`);
          }
          const slug = item.slug.trim();
          assertPackComponentSlug(slug, `Pack adopt item ${index} slug`);
          return { kind: "component", packId, slug };
        }
        if (item.kind === "asset") {
          if (typeof item.path !== "string" || item.path.trim().length === 0) {
            throw new Error(`Pack adopt item ${index} requires a non-empty path.`);
          }
          return { kind: "asset", packId, path: item.path.trim() };
        }
        throw new Error(`Pack adopt item ${index} kind must be "component" or "asset".`);
      });
      const projectId = body.projectId.trim();
      const overwrite = body.overwrite === true;
      const lease = await ctx.application.openProject({ id: projectId });
      try {
        const adopted = await packs.adopt({
          project: lease.host,
          items,
          ...(overwrite ? { overwrite: true } : {}),
        });
        sendJson(response, 200, adopted);
        return true;
      } finally {
        await lease.close().catch(() => undefined);
      }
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
      let destinationDir: string;
      if (typeof body.root === "string" && body.root.trim().length > 0) {
        destinationDir = resolve(body.root.trim());
      } else {
        const parent = typeof body.parentDir === "string" && body.parentDir.trim().length > 0
          ? resolve(body.parentDir.trim())
          : ctx.application.settings().defaultProjectsDir;
        const folderSlug = (name ?? packId).replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "") || "project";
        destinationDir = join(parent, `${folderSlug}-${randomUUID().slice(0, 6)}`);
      }
      const created = await packs.newProjectFromPack({
        packId,
        destinationDir,
        ...(name === undefined ? {} : { name }),
        ...(overwrite ? { overwrite: true } : {}),
      });
      const project = await ctx.application.registerProject(created.projectRoot);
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
    if (error instanceof PackNotInstalledError) {
      sendJson(response, 409, {
        error: error.message,
        category: error.category,
        code: error.code,
        owner: "packs",
        message: error.message,
        missingPackIds: error.missingPackIds,
        subject: { missingPackIds: error.missingPackIds },
      });
      return true;
    }
    if (respondGrantError(response, error)) return true;
    throw error;
  }
}
