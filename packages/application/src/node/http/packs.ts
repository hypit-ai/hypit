import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { HypitError } from "@hypit/project";
import {
  assertPackComponentSlug,
  assertRemotePackId,
  communityErrorCategory,
  packAccessLevels,
  PackComponentExistsError,
  PackComponentIncompatibleError,
  PackItemMissingError,
  PackNotInstalledError,
  type ApplicationHost,
  type ApplicationPackAuthoringService,
  type CommunityPackQuery,
  type PackAccess,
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

function positiveInteger(value: unknown, subject: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw invalid(`${subject} must be a positive integer.`);
  return value;
}

function directoryOf(value: unknown): string {
  const directory = requiredText(value, "directory");
  if (!isAbsolute(directory)) throw invalid("directory must be an absolute path.");
  return resolve(directory);
}

function accessOf(value: unknown): PackAccess | undefined {
  if (value === undefined || value === null) return undefined;
  if (!(packAccessLevels as readonly unknown[]).includes(value)) throw invalid(`access must be one of ${packAccessLevels.join(", ")}.`);
  return value as PackAccess;
}

function names(value: unknown, subject: string): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some(entry => text(entry) === undefined)) throw invalid(`${subject} must be a list of names.`);
  return value as readonly string[];
}

function document(value: unknown, subject: string): Readonly<Record<string, unknown>> | undefined {
  return value === undefined ? undefined : record(value, subject);
}

const communityQueryNames = ["q", "author", "category", "tag", "access", "sort", "cursor"] as const;

function communityQuery(parameters: URLSearchParams): CommunityPackQuery | undefined {
  if (!["1", "true"].includes(parameters.get("community") ?? "")) return undefined;
  const limit = Number(parameters.get("limit") ?? Number.NaN);
  return {
    ...Object.fromEntries(communityQueryNames.flatMap(name => {
      const value = parameters.get(name)?.trim();
      return value ? [[name, value]] : [];
    })),
    ...(Number.isSafeInteger(limit) && limit > 0 ? { limit } : {}),
  };
}

/** Requests that make and submit Packs. `path` is the part after `/api/packs/`. */
async function handleAuthoringRoutes(input: {
  readonly application: ApplicationHost;
  readonly authoring: ApplicationPackAuthoringService;
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly url: URL;
  readonly path: string;
  readonly signal: AbortSignal;
}): Promise<boolean> {
  const { application, authoring, request, response, url, path, signal } = input;
  switch (`${request.method} ${path}`) {
    case "POST build": {
      const body = record(await jsonBody(request), "Pack build request");
      const only = names(body.only, "only");
      const include = names(body.include, "include");
      const lease = await application.openProject({ id: requiredText(body.projectId, "projectId") });
      try {
        sendJson(response, 200, await authoring.build({
          project: lease.host,
          id: requiredText(body.id, "id"),
          ...(body.directory === undefined ? {} : { directory: directoryOf(body.directory) }),
          ...(only === undefined ? {} : { only }),
          ...(include === undefined ? {} : { include }),
          signal,
        }));
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    }
    case "POST checkout": {
      const body = record(await jsonBody(request), "Pack checkout request");
      sendJson(response, 200, await authoring.checkout({
        packId: packIdOf(body.packId),
        ...(body.directory === undefined ? {} : { directory: directoryOf(body.directory) }),
        signal,
      }));
      return true;
    }
    case "POST validate":
    case "POST submit": {
      const body = record(await jsonBody(request), "Pack request");
      const access = accessOf(body.access);
      const selected = { directory: directoryOf(body.directory), ...(access === undefined ? {} : { access }), signal };
      sendJson(response, 200, await (path === "submit" ? authoring.submit(selected) : authoring.validate(selected)));
      return true;
    }
    case "GET draft":
      sendJson(response, 200, await authoring.readDraft(directoryOf(url.searchParams.get("directory"))));
      return true;
    case "PUT draft": {
      const body = record(await jsonBody(request), "Pack draft");
      const manifest = document(body.manifest, "manifest");
      const display = document(body.display, "display");
      const community = document(body.community, "community");
      sendJson(response, 200, await authoring.writeDraft({
        directory: directoryOf(body.directory),
        ...(manifest === undefined ? {} : { manifest }),
        ...(display === undefined ? {} : { display }),
        ...(community === undefined ? {} : { community }),
      }));
      return true;
    }
    case "POST draft/media":
      sendJson(response, 200, await authoring.writeDraftMedia({
        directory: directoryOf(url.searchParams.get("directory")),
        name: requiredText(url.searchParams.get("name"), "name"),
        content: request,
      }));
      return true;
    case "DELETE draft/media":
      await authoring.deleteDraftMedia(directoryOf(url.searchParams.get("directory")), requiredText(url.searchParams.get("path"), "path"));
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
      return true;
    case "GET draft/file":
    case "HEAD draft/file": {
      const relPath = requiredText(url.searchParams.get("path"), "path");
      const found = await authoring.resolveDraftFile(directoryOf(url.searchParams.get("directory")), relPath);
      if (found === undefined) fail(response, "not-found", "pack-file-not-found", `The directory has no media file ${relPath}.`);
      else await sendPackFile(request, response, found, "no-cache");
      return true;
    }
    default:
      return false;
  }
}

async function sendPackFile(
  request: IncomingMessage,
  response: ServerResponse,
  file: { readonly absPath: string; readonly mediaType: string },
  cacheControl: string,
): Promise<void> {
  const info = await stat(file.absPath);
  await sendRangeMediaResponse(request, response, {
    payload: { kind: "file", path: file.absPath, size: info.size },
    mediaType: file.mediaType,
    etagHeader: `"pack-${info.size}-${Math.trunc(info.mtimeMs)}"`,
    cacheControl,
  });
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
  if (packs === undefined) {
    fail(response, "unavailable", "packs-unavailable", "Packs service is unavailable on this Host.");
    return true;
  }

  const disconnected = new AbortController();
  response.once("close", () => disconnected.abort());

  try {
    // GET /api/packs
    if (request.method === "GET" && url.pathname === "/api/packs") {
      const community = communityQuery(url.searchParams);
      sendJson(response, 200, await packs.observe(community === undefined ? {} : { community }));
      return true;
    }

    // GET /api/packs/cards
    if (request.method === "GET" && url.pathname === "/api/packs/cards") {
      sendJson(response, 200, await packs.cards());
      return true;
    }

    // POST /api/packs/install
    if (request.method === "POST" && url.pathname === "/api/packs/install") {
      const body = record(await jsonBody(request), "Pack install request");
      const version = positiveInteger(body.version, "Pack version");
      sendJson(response, 200, await packs.install(packIdOf(body.packId), {
        ...(version === undefined ? {} : { version }),
        ...(body.force === true ? { force: true } : {}),
        signal: disconnected.signal,
      }));
      return true;
    }

    // POST /api/packs/adopt
    if (request.method === "POST" && url.pathname === "/api/packs/adopt") {
      const body = record(await jsonBody(request), "Pack adopt request");
      const projectId = requiredText(body.projectId, "projectId");
      if (!Array.isArray(body.items) || body.items.length === 0) {
        throw invalid("Pack adopt requires a non-empty items array.");
      }
      if (body.existing !== undefined && body.existing !== "keep" && body.existing !== "replace") {
        throw invalid('existing must be "keep" or "replace".');
      }
      const items: PackAdoptItem[] = body.items.map((rawItem, index) => {
        const item = record(rawItem, `Pack adopt item ${index}`);
        const packId = packIdOf(item.packId, `Pack adopt item ${index} packId`);
        if (item.kind === "component") {
          const slug = requiredText(item.slug, `Pack adopt item ${index} slug`);
          assertPackComponentSlug(slug, `Pack adopt item ${index} slug`);
          const offering = text(item.offering);
          return { kind: "component", packId, slug, ...(offering === undefined ? {} : { offering }) };
        }
        if (item.kind === "asset") {
          return { kind: "asset", packId, path: requiredText(item.path, `Pack adopt item ${index} path`) };
        }
        throw invalid(`Pack adopt item ${index} kind must be "component" or "asset".`);
      });
      const lease = await ctx.application.openProject({ id: projectId });
      try {
        sendJson(response, 200, await packs.adopt({
          project: lease.host,
          items,
          ...(body.existing === undefined ? {} : { existing: body.existing }),
        }));
        return true;
      } finally {
        await lease.close().catch(() => undefined);
      }
    }

    if (packAuthoring !== undefined && await handleAuthoringRoutes({
      application: ctx.application,
      authoring: packAuthoring,
      request,
      response,
      url,
      path: url.pathname.slice("/api/packs/".length),
      signal: disconnected.signal,
    })) return true;

    // GET/HEAD /api/packs/:packId/{assets,media}/*
    const packFileMatch = /^\/api\/packs\/([^/]+)\/(assets|media)\/(.+)$/u.exec(url.pathname);
    if (packFileMatch !== null && (request.method === "GET" || request.method === "HEAD")) {
      const packId = packIdOf(decodeURIComponent(packFileMatch[1]!));
      const folder = packFileMatch[2] as "assets" | "media";
      const relPath = packFileMatch[3]!.split("/").map(seg => decodeURIComponent(seg)).join("/");
      const resolved = await (folder === "assets" ? packs.resolveLocalAsset(packId, relPath) : packs.resolveLocalMedia(packId, relPath));
      if (resolved === undefined) {
        fail(response, "not-found", folder === "assets" ? "pack-asset-not-found" : "pack-media-not-found",
          `Pack file "${packId}/${folder}/${relPath}" is not cached on this Host.`);
        return true;
      }
      await sendPackFile(request, response, resolved, "private, max-age=300");
      return true;
    }

    // POST /api/packs/:packId/new-project
    const newProjectMatch = /^\/api\/packs\/([^/]+)\/new-project$/u.exec(url.pathname);
    if (newProjectMatch !== null && request.method === "POST") {
      const packId = packIdOf(decodeURIComponent(newProjectMatch[1]!));
      const body = record(await jsonBody(request), "Pack new-project request");
      const name = text(body.name);
      const overwrite = body.overwrite === true;
      const root = text(body.root);
      let destinationDir: string;
      if (root !== undefined) {
        destinationDir = resolve(root);
      } else {
        const parentDir = text(body.parentDir);
        const parent = parentDir === undefined ? ctx.application.settings().defaultProjectsDir : resolve(parentDir);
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

    // GET / DELETE /api/packs/:packId
    const singlePackMatch = /^\/api\/packs\/([^/]+)$/u.exec(url.pathname);
    if (singlePackMatch !== null && (request.method === "GET" || request.method === "DELETE")) {
      const packId = packIdOf(decodeURIComponent(singlePackMatch[1]!));
      sendJson(response, 200, await (request.method === "GET" ? packs.inspect(packId) : packs.remove(packId)));
      return true;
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
    if (error instanceof PackItemMissingError) {
      sendJson(response, 409, {
        error: error.message,
        category: error.category,
        code: error.code,
        owner: "packs",
        message: error.message,
        packId: error.packId,
        itemKind: error.itemKind,
        target: error.target,
        subject: { packId: error.packId, itemKind: error.itemKind, target: error.target },
      });
      return true;
    }
    if (error instanceof PackComponentExistsError || error instanceof PackComponentIncompatibleError) {
      sendJson(response, 409, {
        error: error.message,
        category: error.category,
        code: error.code,
        owner: "packs",
        message: error.message,
        ...(error instanceof PackComponentExistsError ? { conflicts: error.conflicts } : { missing: error.missing }),
        subject: error.subject,
      });
      return true;
    }
    if (respondStatusError(response, error)) return true;
    throw error;
  }
}
