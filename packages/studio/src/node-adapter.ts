import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { NodeApplicationHomeAdapter } from "@hypit/application/node";

export const defaultStudioDiscoverUrl = "https://hypit.ai/app/discover";
export const defaultStudioLibraryOrigin = "https://library.hypit.ai";

const assetPattern = /^\/assets\/[\w.-]+\.(?:js|css|svg|woff2|woff|png|jpg|jpeg|webp|mp4)$/u;

export type StudioAppNodeAdapterOptions = {
  /** Override the Discover page URL embedded in `/new-tab` (defaults to `HYPIT_DISCOVER_URL` or `https://hypit.ai/app/discover`). */
  readonly discoverUrl?: string;
  /** Optional resolver returning additional Global Library HTTP(S) origins allowed in `img-src` / `media-src` CSP. */
  readonly libraryOrigins?: () => readonly (string | undefined)[];
  /** Optional resolver returning the persisted application theme so `index.html` paints the right theme on byte 0. */
  readonly theme?: () => "light" | "dark" | "system" | undefined;
};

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

function resolveLibraryOrigins(configured?: () => readonly (string | undefined)[]): readonly string[] {
  const origins = new Set<string>([defaultStudioLibraryOrigin]);
  const add = (raw: string | undefined) => {
    const parsed = parseHttpUrl(raw);
    if (parsed !== undefined) origins.add(parsed.origin);
  };
  add(process.env.HYPIT_LIBRARY_CATALOG_URL);
  for (const candidate of configured?.() ?? []) add(candidate);
  return [...origins];
}

function buildStudioCsp(discoverOrigin?: string, libraryOrigins: readonly string[] = [defaultStudioLibraryOrigin]): string {
  const frameSrc = discoverOrigin === undefined ? "'self'" : `'self' ${discoverOrigin}`;
  const mediaRemote = libraryOrigins.length > 0 ? ` ${libraryOrigins.join(" ")}` : "";
  return [
    "default-src 'self'",
    `img-src 'self' blob: data:${mediaRemote}`,
    `media-src 'self' blob: data:${mediaRemote}`,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss:",
    `frame-src ${frameSrc}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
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
  if (file.endsWith(".mp4")) return "video/mp4";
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
        const libraryOrigins = resolveLibraryOrigins(options.libraryOrigins);
        const rawHtml = await readFile(assetUrl, "utf8");
        const configuredTheme = options.theme?.();
        const themedHtml = (configuredTheme === "dark" || configuredTheme === "light")
          ? rawHtml.replace("<html>", `<html data-theme="${configuredTheme}">`)
          : rawHtml;
        const metaTag = `    <meta name="hypit-discover-url" content="${escapeHtmlAttr(discoverUrl.toString())}" />\n`;
        const html = themedHtml.includes("</head>")
          ? themedHtml.replace("</head>", `${metaTag}  </head>`)
          : `${metaTag}${themedHtml}`;
        const body = Buffer.from(html, "utf8");
        response.writeHead(200, {
          "content-type": mediaTypeFor(file),
          "content-length": body.byteLength,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "content-security-policy": buildStudioCsp(discoverUrl.origin, libraryOrigins),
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
