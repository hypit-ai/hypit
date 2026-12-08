import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { NodeApplicationHomeAdapter } from "@hypit/application/node";

const assetPattern = /^\/assets\/[\w.-]+\.(?:js|css|svg|woff2|woff|png|jpg|jpeg|webp)$/u;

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

export const studioAppNodeAdapter: NodeApplicationHomeAdapter = {
  async handle({ response, pathname }) {
    const file = pathname === "/"
      ? "index.html"
      : assetPattern.test(pathname)
        ? pathname.slice(1)
        : undefined;
    if (file === undefined) return false;
    const assetUrl = new URL("./browser/" + file, import.meta.url);
    const info = await statWithRetry(assetUrl, file === "index.html" ? 3 : 1);
    if (info === undefined || !info.isFile()) return false;
    response.writeHead(200, {
      "content-type": mediaTypeFor(file),
      "content-length": info.size,
      "cache-control": file === "index.html" ? "no-store" : "public, max-age=31536000, immutable",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
    });
    await pipeline(createReadStream(assetUrl), response);
    return true;
  },
};
