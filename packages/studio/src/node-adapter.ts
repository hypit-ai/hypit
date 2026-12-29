import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { NodeApplicationHomeAdapter } from "@hypit/application/node";
import { parseLocalePreference } from "@hypit/project";

export const defaultStudioDiscoverUrl = "https://cdn.hypit.ai/discover/";
export const defaultStudioPackOrigin = "https://cdn.hypit.ai";

const assetPattern = /^\/assets\/[\w.-]+\.(?:js|css|svg|woff2|woff|png|jpg|jpeg|webp)$/u;

export type StudioAppNodeAdapterOptions = {
  /** Override the Discover page URL embedded in `/new-tab` (defaults to `HYPIT_DISCOVER_URL` or `https://cdn.hypit.ai/discover/`). */
  readonly discoverUrl?: string;
  /** Optional resolver returning additional Pack catalog HTTP(S) origins allowed in `img-src` / `media-src` CSP. */
  readonly packOrigins?: () => readonly (string | undefined)[];
  /** Optional resolver returning the persisted application theme so `index.html` paints the right theme on byte 0. */
  readonly theme?: () => "light" | "dark" | "system" | undefined;
  /** Optional whitespace-separated allowed host origins for CSP `frame-ancestors` (defaults to `HYPIT_FRAME_ANCESTORS`). */
  readonly frameAncestors?: string;
};

function normalizeHttpOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "*" || trimmed.includes("*")) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return undefined;
    if (parsed.search.length > 0 || parsed.hash.length > 0) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/** Parse a space-separated list of trusted HTTP(S) origins. Skips wildcards, credentials, paths, and duplicates. */
function parseAllowedOrigins(raw: string | undefined): readonly string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const origins: string[] = [];
  const seen = new Set<string>();
  for (const token of raw.trim().split(/\s+/u)) {
    const normalized = normalizeHttpOrigin(token);
    if (normalized === undefined || seen.has(normalized)) continue;
    seen.add(normalized);
    origins.push(normalized);
  }
  return origins;
}

function parseHttpUrl(raw: string | undefined): URL | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function resolveDiscoverUrl(requestUrl: URL, configured?: string): URL {
  const base = parseHttpUrl(configured)
    ?? parseHttpUrl(process.env.HYPIT_DISCOVER_URL)
    ?? new URL(defaultStudioDiscoverUrl);
  const queryOverride = parseHttpUrl(requestUrl.searchParams.get("discoverUrl") ?? undefined);
  if (queryOverride !== undefined && (queryOverride.origin === base.origin || isLoopbackHost(queryOverride.hostname))) {
    return queryOverride;
  }
  return base;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

function resolvePackOrigins(configured?: () => readonly (string | undefined)[]): readonly string[] {
  const origins = new Set<string>([defaultStudioPackOrigin]);
  const add = (raw: string | undefined) => {
    const parsed = parseHttpUrl(raw);
    if (parsed !== undefined) origins.add(parsed.origin);
  };
  add(process.env.HYPIT_PACKS_CATALOG_URL);
  add(process.env.HYPIT_SHELF_CATALOG_URL);
  for (const candidate of configured?.() ?? []) add(candidate);
  return [...origins];
}

function buildStudioCsp(
  discoverOrigin?: string,
  packOrigins: readonly string[] = [defaultStudioPackOrigin],
  frameAncestors: readonly string[] = [],
): string {
  const frameSrc = discoverOrigin === undefined ? "'self'" : `'self' ${discoverOrigin}`;
  const mediaRemote = packOrigins.length > 0 ? ` ${packOrigins.join(" ")}` : "";
  const ancestors = frameAncestors.length > 0 ? `'self' ${frameAncestors.join(" ")}` : "'self'";
  return [
    "default-src 'self'",
    `img-src 'self' blob: data:${mediaRemote}`,
    `media-src 'self' blob: data:${mediaRemote}`,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "worker-src 'self'",
    `frame-src ${frameSrc}`,
    "object-src 'none'",
    "base-uri 'none'",
    `frame-ancestors ${ancestors}`,
  ].join("; ");
}

async function statWithRetry(url: URL, attempts: number) {
  for (let i = 0; i < attempts; i += 1) {
    const info = await stat(url).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info !== undefined) return info;
    if (i + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 120));
  }
  return undefined;
}

function mediaTypeFor(file: string): string {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".woff2")) return "font/woff2";
  if (file.endsWith(".woff")) return "font/woff";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".jpg") || file.endsWith(".jpeg")) return "image/jpeg";
  if (file.endsWith(".webp")) return "image/webp";
  return "text/javascript; charset=utf-8";
}

export function createStudioAppNodeAdapter(options: StudioAppNodeAdapterOptions = {}): NodeApplicationHomeAdapter {
  return {
    async handle({ request, response, pathname, url }) {
      const file = pathname === "/"
        ? "index.html"
        : assetPattern.test(pathname)
          ? pathname.slice(1)
          : undefined;
      if (file === undefined) return false;
      const assetUrl = new URL("./browser/" + file, import.meta.url);
      const info = await statWithRetry(assetUrl, file === "index.html" ? 3 : 1);
      if (info === undefined || !info.isFile()) return false;

      if (file === "index.html") {
        const discoverUrl = resolveDiscoverUrl(url, options.discoverUrl);
        const packOrigins = resolvePackOrigins(options.packOrigins);
        const frameAncestors = parseAllowedOrigins(options.frameAncestors ?? process.env.HYPIT_FRAME_ANCESTORS);
        const rawHtml = await readFile(assetUrl, "utf8");
        const queryTheme = url.searchParams.get("theme")?.trim();
        const resolvedTheme = queryTheme === "dark" || queryTheme === "light"
          ? queryTheme
          : options.theme?.();
        const queryLocaleRaw = url.searchParams.get("locale")?.trim();
        const transientLocale = queryLocaleRaw !== undefined && queryLocaleRaw.length > 0
          ? parseLocalePreference(queryLocaleRaw)
          : undefined;
        const themedHtml = (resolvedTheme === "dark" || resolvedTheme === "light")
          ? rawHtml.replace("<html>", `<html data-theme="${resolvedTheme}">`)
          : rawHtml;
        const metaTags = [
          `    <link rel="dns-prefetch" href="${escapeHtmlAttr(discoverUrl.origin)}" />\n`,
          `    <link rel="preconnect" href="${escapeHtmlAttr(discoverUrl.origin)}" crossorigin />\n`,
          `    <meta name="hypit-discover-url" content="${escapeHtmlAttr(discoverUrl.toString())}" />\n`,
          ...(transientLocale !== undefined
            ? [`    <meta name="hypit-initial-locale" content="${escapeHtmlAttr(transientLocale)}" />\n`]
            : []),
        ].join("");
        const html = themedHtml.includes("</head>")
          ? themedHtml.replace("</head>", `${metaTags}  </head>`)
          : `${metaTags}${themedHtml}`;
        const body = Buffer.from(html, "utf8");
        response.writeHead(200, {
          "content-type": mediaTypeFor(file),
          "content-length": body.byteLength,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "content-security-policy": buildStudioCsp(discoverUrl.origin, packOrigins, frameAncestors),
        });
        if (request.method === "HEAD") {
          response.end();
        } else {
          response.end(body);
        }
        return true;
      }

      response.writeHead(200, {
        "content-type": mediaTypeFor(file),
        "content-length": info.size,
        "cache-control": "public, max-age=31536000, immutable",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy": buildStudioCsp(),
      });
      if (request.method === "HEAD") {
        response.end();
      } else {
        await pipeline(createReadStream(assetUrl), response);
      }
      return true;
    },
  };
}

export const studioAppNodeAdapter: NodeApplicationHomeAdapter = createStudioAppNodeAdapter();
