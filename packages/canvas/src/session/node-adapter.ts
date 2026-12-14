import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import {
  serveApplicationEventStream,
  type NodeApplicationProductAdapter,
  type NodeApplicationProjectHttpRequest,
} from "@hypit/application/node";
import { httpStatus, hypitError } from "@hypit/project";
import { CanvasError, identity, readSelection, type CanvasTransaction } from "../index.js";
import {
  CanvasStudioProductSession,
  canvasStudioProduct,
  readProjectCanvasOutput,
  type CanvasOutputResponse,
} from "./host.js";
import type { CanvasMediaVariant, CanvasOutputQuery } from "./protocol.js";

async function json(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new CanvasError("invalid-content-type", "Canvas requests require application/json.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) throw new CanvasError("request-too-large", "Canvas request exceeds one megabyte.");
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw new CanvasError("invalid-json", "Canvas request must be JSON."); }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body) + "\n");
}

type Range = { readonly start: number; readonly end: number };

function range(value: string, size: number): Range | undefined {
  const parsed = /^bytes=(\d*)-(\d*)$/u.exec(value);
  if (parsed === null || size <= 0) return undefined;
  const first = parsed[1]!;
  const last = parsed[2]!;
  if (first === "") {
    const suffix = Number(last);
    return Number.isSafeInteger(suffix) && suffix > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : undefined;
  }
  const start = Number(first);
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end ? { start, end } : undefined;
}

async function* slice(bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, selected: Range) {
  let offset = 0;
  for await (const chunk of bytes) {
    const start = Math.max(0, selected.start - offset);
    offset += chunk.length;
    if (start >= chunk.length) continue;
    const end = chunk.length - Math.max(0, offset - selected.end - 1);
    if (end > start) yield chunk.subarray(start, end);
    if (offset > selected.end) return;
  }
}

export function parseCanvasOutputQuery(url: URL): CanvasOutputQuery {
  const params = url.searchParams;
  const variantParam = params.get("variant") ?? "original";
  if (variantParam !== "poster" && variantParam !== "original") {
    throw new CanvasError("invalid-value", "Canvas output variant must be poster or original.");
  }
  const variant: CanvasMediaVariant = variantParam;
  const vParam = params.get("v");
  const version = vParam !== null && vParam.length > 0 && vParam.length <= 512 ? vParam : undefined;
  const node = identity(params.get("node"), "Node ID");
  const selection = readSelection({
    address: {
      environment: params.get("env"),
      invocation: params.get("inv"),
    },
    output: params.get("out"),
    resource: params.get("res"),
  });
  return { node, selection, ...(version === undefined ? {} : { version }), variant };
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const quoted = `"${etag}"`;
  return header.split(",").some(token => {
    const trimmed = token.trim();
    return trimmed === "*" || trimmed === quoted || trimmed === `W/${quoted}`;
  });
}

async function sendCanvasOutput(
  request: IncomingMessage,
  response: ServerResponse,
  result: CanvasOutputResponse,
): Promise<void> {
  const mediaType = result.kind === "buffered" ? result.mediaType : result.source.mediaType;
  if (!/^(image|audio|video)\/[a-z0-9.+-]+$/iu.test(mediaType)) {
    throw new CanvasError("invalid-preview", "Resource is not playable media.");
  }
  const cacheControl = result.immutable ? "public, max-age=31536000, immutable" : "no-store";
  const etagHeader = `"${result.etag}"`;
  const metadataHeaders: Record<string, string> = result.kind === "buffered"
    ? {
        ...(result.width === undefined ? {} : { "x-hypit-media-width": String(result.width) }),
        ...(result.height === undefined ? {} : { "x-hypit-media-height": String(result.height) }),
        ...(result.durationSeconds === undefined ? {} : { "x-hypit-media-duration": String(result.durationSeconds) }),
      }
    : {};

  if (request.headers.range === undefined && etagMatches(request.headers["if-none-match"], result.etag)) {
    response.writeHead(304, {
      "cache-control": cacheControl,
      etag: etagHeader,
      ...metadataHeaders,
    });
    response.end();
    return;
  }

  if (result.kind === "buffered") {
    const size = result.bytes.byteLength;
    const requested = request.headers.range;
    const selected = requested === undefined ? undefined : range(requested, size);
    if (requested !== undefined && selected === undefined) {
      response.writeHead(416, { "content-range": `bytes */${size}`, "cache-control": "no-store" });
      response.end();
      return;
    }
    const payload = selected === undefined ? result.bytes : result.bytes.subarray(selected.start, selected.end + 1);
    response.writeHead(selected === undefined ? 200 : 206, {
      "content-type": mediaType,
      "cache-control": cacheControl,
      etag: etagHeader,
      "accept-ranges": "bytes",
      "content-length": payload.byteLength,
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      ...metadataHeaders,
      ...(selected === undefined ? {} : { "content-range": `bytes ${selected.start}-${selected.end}/${size}` }),
    });
    if (request.method === "HEAD") response.end();
    else response.end(payload);
    return;
  }

  const size = result.source.size;
  const requested = request.headers.range;
  const selected = size === undefined || requested === undefined ? undefined : range(requested, size);
  if (size !== undefined && requested !== undefined && selected === undefined) {
    response.writeHead(416, { "content-range": `bytes */${size}`, "cache-control": "no-store" });
    response.end();
    return;
  }
  response.writeHead(selected === undefined ? 200 : 206, {
    "content-type": mediaType,
    "cache-control": cacheControl,
    etag: etagHeader,
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
    ...(size === undefined ? {} : { "accept-ranges": "bytes", "content-length": size }),
    ...(selected === undefined ? {} : {
      "content-range": `bytes ${selected.start}-${selected.end}/${size}`,
      "content-length": selected.end - selected.start + 1,
    }),
  });
  if (request.method === "HEAD") response.end();
  else await pipeline(selected === undefined ? result.source.bytes : slice(result.source.bytes, selected), response);
}

async function receiveMedia(session: CanvasStudioProductSession, request: IncomingMessage, name: string, folder: string | undefined, signal: AbortSignal) {
  if (!name.trim()) throw new CanvasError("missing-filename", "Media import requires a filename.");
  const directory = await mkdtemp(join(tmpdir(), "hypit-canvas-media-"));
  const sourcePath = join(directory, "upload");
  try {
    await pipeline(request, createWriteStream(sourcePath, { flags: "wx" }), { signal });
    if (!(await stat(sourcePath)).size) throw new CanvasError("empty-media", "The uploaded Media file is empty.");
    return await session.importMedia({ sourcePath, sourceName: name, ...(folder === undefined ? {} : { folder }) }, signal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export const canvasStudioNodeProductAdapter: NodeApplicationProductAdapter = {
  product: canvasStudioProduct,
  async handleProject({ request, response, namespace, rest, url, signal, session, openProject }: NodeApplicationProjectHttpRequest) {
    if (namespace !== "canvas" || rest !== "/output" || (request.method !== "GET" && request.method !== "HEAD")) return false;
    try {
      const query = parseCanvasOutputQuery(url);
      if (session instanceof CanvasStudioProductSession) {
        const result = await session.readOutput(query, signal);
        if (!signal.aborted && !response.destroyed) await sendCanvasOutput(request, response, result);
        return true;
      }
      const lease = await openProject();
      try {
        const result = await readProjectCanvasOutput(lease.host, undefined, query, signal);
        if (!signal.aborted && !response.destroyed) await sendCanvasOutput(request, response, result);
      } finally {
        await lease.close().catch(() => undefined);
      }
      return true;
    } catch (error) {
      if (response.headersSent || response.destroyed) response.destroy();
      else {
        const envelope = hypitError(error, "canvas");
        send(response, httpStatus(envelope.category), { error: envelope.message, ...envelope });
      }
      return true;
    }
  },
  async handle({ request, response, session, pathname, url, signal }) {
    if (!(session instanceof CanvasStudioProductSession)) throw new Error("Canvas adapter requires a Canvas Product Session.");
    try {
      if (request.method === "GET" && pathname === "/api/events") {
        serveApplicationEventStream(response, AbortSignal.any([signal, session.closed]), listener => session.subscribe(listener));
        return true;
      }
      if (request.method !== "POST") return false;
      const canvas = session.canvas;
      switch (pathname) {
        case "/api/observe": {
          const requestedLocale = url.searchParams.get("locale");
          const locale = requestedLocale === null ? undefined : new Intl.Locale(requestedLocale).baseName;
          send(response, 200, await session.observe(await json(request), locale));
          break;
        }
        case "/api/command": send(response, 200, await canvas.transact(await json(request) as CanvasTransaction)); break;
        case "/api/history/undo": send(response, 200, await canvas.undo()); break;
        case "/api/history/redo": send(response, 200, await canvas.redo()); break;
        case "/api/quote": send(response, 200, await canvas.quote(await json(request), signal)); break;
        case "/api/invocations": send(response, 202, await session.invoke(await json(request), signal)); break;
        case "/api/invocations/cancel": send(response, 200, await canvas.cancel(await json(request))); break;
        case "/api/adoptions": send(response, 201, await canvas.adopt(await json(request), signal)); break;
        case "/api/media/import": send(response, 201, await receiveMedia(session, request, url.searchParams.get("name") ?? "", url.searchParams.get("folder") || undefined, signal)); break;
        case "/api/media/library": send(response, 200, await session.editMediaLibrary(await json(request))); break;
        case "/api/media/asset": send(response, 200, await session.editMediaAsset(await json(request))); break;
        default: return false;
      }
      return true;
    } catch (error) {
      if (response.headersSent) response.destroy();
      else {
        const envelope = hypitError(error, "canvas");
        send(response, httpStatus(envelope.category), { error: envelope.message, ...envelope });
      }
      return true;
    }
  },
};
