import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import {
  assertRemotePackId,
  type ApplicationHost,
} from "../../index.js";
import {
  fail,
  jsonBody,
  record,
  sendJson,
  type ApplicationHttpSecurity,
} from "./security.js";

export type PacksRoutesContext = {
  readonly application: ApplicationHost;
  readonly security: ApplicationHttpSecurity;
};

function respondPackGrantError(response: ServerResponse, error: unknown): boolean {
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
    // GET /api/packs?refresh=1&q=...
    if (request.method === "GET" && url.pathname === "/api/packs") {
      const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      const query = url.searchParams.get("q")?.trim() || undefined;
      const projection = await packs.observe({
        refresh,
        ...(query === undefined ? {} : { query }),
      });
      sendJson(response, 200, projection);
      return true;
    }

    // POST /api/packs/:packId/download
    const downloadMatch = /^\/api\/packs\/([^/]+)\/download$/u.exec(url.pathname);
    if (downloadMatch !== null && request.method === "POST") {
      const packId = decodeURIComponent(downloadMatch[1]!).trim();
      assertRemotePackId(packId, "Pack id");
      const body = record(await jsonBody(request), "Pack download request");
      const claimCode = typeof body.claimCode === "string" && body.claimCode.trim().length > 0 ? body.claimCode.trim() : undefined;
      const downloaded = await packs.download({
        packId,
        destinationDir: typeof body.root === "string" && body.root.trim().length > 0
          ? resolve(body.root.trim())
          : join(ctx.application.settings().defaultProjectsDir, `${packId.replace(/[^A-Za-z0-9._-]+/gu, "-")}-${randomUUID().slice(0, 6)}`),
        ...(claimCode === undefined ? {} : { claimCode }),
        signal: disconnected.signal,
      });
      sendJson(response, 201, downloaded);
      return true;
    }

    // GET /api/packs/:packId
    const singlePackMatch = /^\/api\/packs\/([^/]+)$/u.exec(url.pathname);
    if (singlePackMatch !== null && request.method === "GET") {
      const packId = decodeURIComponent(singlePackMatch[1]!).trim();
      assertRemotePackId(packId, "Pack id");
      const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      const inspected = await packs.inspect(packId, { refresh });
      sendJson(response, 200, inspected);
      return true;
    }

    fail(response, "not-found", "operation-unavailable", "Pack operation is unavailable.");
    return true;
  } catch (error) {
    if (respondPackGrantError(response, error)) return true;
    throw error;
  }
}
