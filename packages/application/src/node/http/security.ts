import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { httpStatus, HypitError, type ErrorCategory } from "@hypit/project";

export const WS_BEARER_PROTOCOL_PREFIX = "hypit-bearer.";
const WS_TICKET_TTL_MS = 30_000;
const WS_TICKET_LIMIT = 256;

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

/** A failure of the Host itself, reported with the same envelope as an owner failure. */
export function fail(response: ServerResponse, category: ErrorCategory, code: string, message: string): void {
  sendJson(response, httpStatus(category), { error: message, category, code, owner: "host", message });
}

export function sendRedirect(response: ServerResponse, location: string, headers: Record<string, string> = {}): void {
  response.writeHead(302, {
    location,
    "cache-control": "no-store",
    ...headers,
  });
  response.end();
}

export function parseByteRange(raw: string, totalSize: number): { readonly start: number; readonly end: number } | undefined {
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

export type RangeMediaPayload =
  | { readonly kind: "buffered"; readonly bytes: Uint8Array }
  | { readonly kind: "file"; readonly path: string; readonly size?: number };

export async function sendRangeMediaResponse(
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

export async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) {
      throw new HypitError("invalid-request", "payload-too-large", `Application request exceeds ${limit / (1024 * 1024)} MB.`);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const body = await readBody(request, 1024 * 1024);
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch (cause) {
    throw new HypitError("invalid-request", "invalid-json", "Application request body must be JSON.", { cause });
  }
}

export function record(value: unknown, subject: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HypitError("invalid-request", "invalid-request", `${subject} must be an object.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

export function pathPart(value: string, subject: string): string {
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

export function secretsEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return false;
  const lower = hostHeader.trim().toLowerCase();
  return /^127\.0\.0\.1(?::\d+)?$/u.test(lower)
    || /^localhost(?::\d+)?$/u.test(lower)
    || /^\[::1\](?::\d+)?$/u.test(lower);
}

export function isValidHostHeader(hostHeader: string | undefined): boolean {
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

export class ApplicationHttpSecurity {
  readonly #token: string;
  readonly #isLoopbackBind: boolean;
  readonly #requireAuth: boolean;
  readonly #trustedProxy: boolean;
  readonly #getOrigin: () => string | undefined;
  readonly #wsTickets = new Map<string, number>();

  constructor(options: {
    readonly token: string;
    readonly isLoopbackBind: boolean;
    readonly requireAuth: boolean;
    readonly trustedProxy: boolean;
    readonly getOrigin: () => string | undefined;
  }) {
    this.#token = options.token;
    this.#isLoopbackBind = options.isLoopbackBind;
    this.#requireAuth = options.requireAuth;
    this.#trustedProxy = options.trustedProxy;
    this.#getOrigin = options.getOrigin;
  }

  get trustedProxy(): boolean {
    return this.#trustedProxy;
  }

  get isLoopbackBind(): boolean {
    return this.#isLoopbackBind;
  }

  isAllowedHost(hostHeader: string | undefined): boolean {
    if (this.#trustedProxy || !this.#isLoopbackBind) {
      return isValidHostHeader(hostHeader);
    }
    return isLoopbackHost(hostHeader);
  }

  hasBearerAuth(request: IncomingMessage, trustedSocket = false): boolean {
    if (trustedSocket) return true;
    const auth = request.headers.authorization;
    if (auth === undefined || !auth.startsWith("Bearer ")) return false;
    return secretsEqual(auth.slice("Bearer ".length), this.#token);
  }

  extractWsBearerProtocol(request: IncomingMessage): string | undefined {
    const header = request.headers["sec-websocket-protocol"];
    if (typeof header !== "string") return undefined;
    for (const raw of header.split(",")) {
      const token = raw.trim();
      if (!token.startsWith(WS_BEARER_PROTOCOL_PREFIX)) continue;
      const secret = token.slice(WS_BEARER_PROTOCOL_PREFIX.length);
      if (secret.length > 0 && secretsEqual(secret, this.#token)) {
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
    if (cookieToken === undefined || !secretsEqual(cookieToken, this.#token)) return false;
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

  issueWsTicket(): { readonly ticket: string; readonly expiresAt: number } {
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
    const boundOrigin = this.#getOrigin();
    const origin = request.headers.origin;
    if (typeof origin === "string" && boundOrigin !== undefined && origin !== boundOrigin) {
      return false;
    }
    if (isWebSocket) {
      return typeof origin === "string" && boundOrigin !== undefined && origin === boundOrigin;
    }
    const method = request.method ?? "GET";
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const sameOriginMeta = secFetchSite === "same-origin";
      const sameOriginHeader = typeof origin === "string" && boundOrigin !== undefined && origin === boundOrigin;
      return sameOriginMeta || sameOriginHeader;
    }
    return true;
  }

  authorized(
    request: IncomingMessage,
    trustedSocket = false,
    isWebSocket = false,
    url?: URL,
    selectedProtocol?: string,
  ): boolean {
    if (this.hasBearerAuth(request, trustedSocket)) return true;
    if (this.#hasCookieAuth(request, isWebSocket)) return true;
    if (isWebSocket && selectedProtocol !== undefined) return true;
    if (isWebSocket && url !== undefined && this.#consumeWsTicket(url)) return true;
    return this.#isTrustedLoopbackBrowser(request, isWebSocket);
  }
}
