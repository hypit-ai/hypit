import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { HypitError } from "@hypit/project";
import {
  assertRemotePackId,
  communityErrorCategory,
  packAccessLevels,
  type ApplicationHost,
  type ApplicationPackAuthoringService,
  type CommunityPackQuery,
  type PackAccess,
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

function respondStatusError(response: ServerResponse, error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("status" in error) || !("code" in error)) return false;
  const { status, code, message, details, unlockUrl, access, restricted, retryAfterSeconds, requestId } = error as Readonly<Record<string, unknown>>;
  if (typeof status !== "number" || status < 400 || status > 599 || typeof code !== "string") return false;
  const text = typeof message === "string" ? message : "Pack request failed.";
  const facts = { ...(details as Readonly<Record<string, unknown>> | undefined), unlockUrl, access, restricted, retryAfterSeconds, requestId };
  sendJson(response, status, {
    error: text,
    category: communityErrorCategory(status),
    code,
    owner: "packs",
    message: text,
    ...Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined)),
  });
  return true;
}

function invalid(message: string): HypitError {
  return new HypitError("invalid-request", "invalid-request", message);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function requiredText(value: unknown, subject: string): string {
  const found = text(value);
  if (found === undefined) throw invalid(`${subject} must be a non-empty string.`);
  return found;
}

function packIdOf(value: unknown, subject = "Pack id"): string {
  const packId = requiredText(value, subject);
  assertRemotePackId(packId, subject);
  return packId;
}

function localPathOf(value: unknown): string {
  const directory = requiredText(value, "local path");
  if (!isAbsolute(directory)) throw invalid("A local file or directory path must be absolute.");
  return resolve(directory);
}

function accessOf(value: unknown): PackAccess | undefined {
  if (value === undefined || value === null) return undefined;
  if (!(packAccessLevels as readonly unknown[]).includes(value)) throw invalid(`access must be one of ${packAccessLevels.join(", ")}.`);
  return value as PackAccess;
}

function names(value: unknown, subject: string): readonly string[] {
  if (!Array.isArray(value) || value.some(entry => text(entry) === undefined)) throw invalid(`${subject} must be a list of names.`);
  return value as readonly string[];
}

const communityQueryNames = ["q", "author", "category", "tag", "access", "sort", "cursor"] as const;

function communityQuery(parameters: URLSearchParams): CommunityPackQuery {
  const limit = Number(parameters.get("limit") ?? Number.NaN);
  return {
    ...Object.fromEntries(communityQueryNames.flatMap(name => {
      const value = parameters.get(name)?.trim();
      return value ? [[name, value]] : [];
    })),
    ...(Number.isSafeInteger(limit) && limit > 0 ? { limit } : {}),
  };
}

async function handleAuthoringRoutes(
  service: ApplicationPackAuthoringService | undefined, request: IncomingMessage, response: ServerResponse,
  path: string, signal: AbortSignal,
): Promise<boolean> {
  if (request.method !== "POST" || (path !== "validate" && path !== "submit" && path !== "update")) return false;
  if (!service) {
    fail(response, "unavailable", "pack-authoring-unavailable", "Pack authoring is unavailable on this Host.");
    return true;
  }
  const body = record(await jsonBody(request), "Pack request");
  const allowed = ["source", "requireStaticCheck", ...(path === "validate" ? [] : ["expectedSha256"]), "cover", "preview", "videos", "tags", ...(path === "update"
    ? ["packId", "remove", "baseVersion", "appendVideos"] : ["access"])];
  for (const key of Object.keys(body)) if (!allowed.includes(key)) throw invalid(`Unknown Pack field: ${key}.`);
  if (body.requireStaticCheck !== undefined && body.requireStaticCheck !== true) {
    throw invalid("Pack authoring only supports static checks on this Host.");
  }
  const files = (value: unknown) => names(value, "videos").map(localPathOf);
  const media = {
    ...(body.expectedSha256 === undefined ? {} : { expectedSha256: requiredText(body.expectedSha256, "expectedSha256") }),
    ...(body.cover === undefined ? {} : { cover: localPathOf(body.cover) }),
    ...(body.preview === undefined ? {} : { preview: localPathOf(body.preview) }),
    ...(body.videos === undefined ? {} : { videos: files(body.videos) }),
    ...(body.tags === undefined ? {} : { tags: names(body.tags, "tags") }),
    signal,
  };
  if (path === "update") {
    const baseVersion = body.baseVersion;
    if (baseVersion !== undefined && (typeof baseVersion !== "number" || !Number.isSafeInteger(baseVersion) || baseVersion < 1)) {
      throw invalid("baseVersion must be a positive integer.");
    }
    sendJson(response, 200, await service.update({
      ...media, packId: packIdOf(body.packId),
      ...(baseVersion === undefined ? {} : { baseVersion }),
      ...(body.source === undefined ? {} : { source: localPathOf(body.source) }),
      ...(body.remove === undefined ? {} : { remove: names(body.remove, "remove") }),
      ...(body.appendVideos === undefined ? {} : { appendVideos: files(body.appendVideos) }),
    }));
  } else {
    const access = accessOf(body.access);
    sendJson(response, 200, await service[path]({
      ...media, source: localPathOf(body.source), ...(access === undefined ? {} : { access }),
    }));
  }
  return true;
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
  const { packs, packAuthoring } = ctx.application;
  const disconnected = new AbortController();
  response.once("close", () => disconnected.abort());

  try {
    if (await handleAuthoringRoutes(
      packAuthoring, request, response, url.pathname.slice("/api/packs/".length), disconnected.signal,
    )) return true;

    if (packs === undefined) {
      fail(response, "unavailable", "packs-unavailable", "Packs service is unavailable on this Host.");
      return true;
    }
    // GET /api/packs?q=...
    if (request.method === "GET" && url.pathname === "/api/packs") {
      sendJson(response, 200, await packs.observe(communityQuery(url.searchParams)));
      return true;
    }

    // POST /api/packs/:packId/download
    const downloadMatch = /^\/api\/packs\/([^/]+)\/download$/u.exec(url.pathname);
    if (downloadMatch !== null && request.method === "POST") {
      const packId = packIdOf(decodeURIComponent(downloadMatch[1]!));
      const body = record(await jsonBody(request), "Pack download request");
      const downloadId = body.downloadId;
      if (downloadId !== undefined && (typeof downloadId !== "string"
        || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(downloadId))) {
        throw invalid("downloadId must be a UUID.");
      }
      sendJson(response, 201, await packs.download({
        packId,
        ...(downloadId === undefined ? {} : { downloadId }),
        destinationDir: body.root === undefined
          ? join(ctx.application.settings().defaultProjectsDir, `${packId}-${randomUUID().slice(0, 6)}`)
          : localPathOf(body.root),
        signal: disconnected.signal,
      }));
      return true;
    }

    fail(response, "not-found", "operation-unavailable", "Pack operation is unavailable.");
    return true;
  } catch (error) {
    if (respondStatusError(response, error)) return true;
    throw error;
  }
}
