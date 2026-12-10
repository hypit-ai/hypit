import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import type { HtmlRenderProgress } from "./types.js";

const mediaTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".m4v": "video/mp4", ".webm": "video/webm",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};

function stagedPath(root: string, pathname: string): string | undefined {
  const path = resolve(root, pathname);
  const boundary = root.endsWith(sep) ? root : `${root}${sep}`;
  return path === root || path.startsWith(boundary) ? path : undefined;
}

export type ExportStreamHandle = {
  readonly uploadChunkUrl: string;
  readonly progressUrl: string;
  close(): Promise<void>;
  abort(): void;
};

type ActiveExportStream = {
  readonly destinationFile: string;
  file: WriteStream;
  readonly onProgress?: (progress: HtmlRenderProgress) => void;
  closed: boolean;
  error: unknown;
};

/** Serve one request-local Programme, Tier C RGBA source frames, and receive streaming WebCodecs H.264 export chunks. */
export async function serveHtmlProgram(root: string, sourceFrames?: {
  readonly read: (source: string, outputFrame: number, signal?: AbortSignal) => Promise<{
    readonly stream: Readable;
    readonly size: number;
    readonly contentType?: string;
    readonly width?: number;
    readonly height?: number;
    readonly release: () => Promise<void>;
  }>;
  readonly close: () => Promise<void>;
}, referencedArtifacts?: ReadonlyMap<string, string>): Promise<{
  readonly url: string;
  readonly registerExportStream: (
    token: string,
    destinationFile: string,
    onProgress?: (progress: HtmlRenderProgress) => void,
  ) => ExportStreamHandle;
  close(): Promise<void>;
}> {
  const exportStreams = new Map<string, ActiveExportStream>();

  const server = createServer(async (request, response) => {
    try {
      const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(parsedUrl.pathname);
      if (request.method === "POST") {
        const chunkMatch = /^\/__hypit_export\/chunk\/([^/]+)$/u.exec(pathname);
        if (chunkMatch !== null) {
          const entry = exportStreams.get(chunkMatch[1]!);
          if (entry === undefined || entry.closed) { response.writeHead(404).end(); return; }
          if (entry.error !== undefined) { response.writeHead(500).end(); return; }
          if (parsedUrl.searchParams.get("reset") === "1") {
            const previous = entry.file;
            previous.destroy();
            const nextFile = createWriteStream(entry.destinationFile);
            nextFile.on("error", (err) => { entry.error = err; });
            entry.file = nextFile;
            for await (const _chunk of request) { /* drain empty reset body */ }
            response.writeHead(204).end();
            return;
          }
          for await (const chunk of request) {
            if (entry.closed || entry.error !== undefined) { response.writeHead(499).end(); return; }
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (!entry.file.write(buf)) {
              await once(entry.file, "drain");
            }
          }
          response.writeHead(204).end();
          return;
        }
        const progressMatch = /^\/__hypit_export\/progress\/([^/]+)$/u.exec(pathname);
        if (progressMatch !== null) {
          const entry = exportStreams.get(progressMatch[1]!);
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          if (entry !== undefined && entry.onProgress !== undefined) {
            try {
              const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                completedFrames?: unknown;
                totalFrames?: unknown;
              };
              if (typeof payload.completedFrames === "number" && typeof payload.totalFrames === "number") {
                entry.onProgress({ completedFrames: payload.completedFrames, totalFrames: payload.totalFrames });
              }
            } catch {
              // Ignore malformed progress payload.
            }
          }
          response.writeHead(204).end();
          return;
        }
        response.writeHead(404).end();
        return;
      }

      const preparedSource = /^\/__hypit_source\/([^/]+)\/([0-9]+)\.rgba$/u.exec(pathname);
      if (preparedSource !== null) {
        if (sourceFrames === undefined) { response.writeHead(404).end(); return; }
        const controller = new AbortController();
        const abort = () => controller.abort(new Error("Source frame request closed."));
        response.once("close", abort);
        let frame;
        try {
          frame = await sourceFrames.read(preparedSource[1]!, Number(preparedSource[2]), controller.signal);
        } catch (error) {
          response.off("close", abort);
          if (controller.signal.aborted) return;
          throw error;
        }
        if (controller.signal.aborted || response.destroyed) {
          frame.stream.destroy();
          await frame.release();
          return;
        }
        const headers: Record<string, string | number> = {
          "Content-Type": frame.contentType ?? "application/octet-stream",
          "Content-Length": frame.size,
          "Cache-Control": "no-store",
        };
        if (frame.width !== undefined) headers["X-Hypit-Width"] = frame.width;
        if (frame.height !== undefined) headers["X-Hypit-Height"] = frame.height;
        response.writeHead(200, headers);
        let complete = false;
        response.once("finish", () => { complete = true; void frame.release(); });
        response.once("close", () => {
          if (!complete) frame.stream.destroy();
          void frame.release();
        });
        frame.stream.on("error", () => response.destroy()).pipe(response);
        return;
      }

      const path = referencedArtifacts?.get(pathname) ?? stagedPath(root, pathname === "/" ? "index.html" : `.${pathname}`);
      if (path === undefined) { response.writeHead(403).end(); return; }
      const information = await stat(path);
      if (!information.isFile()) { response.writeHead(404).end(); return; }
      const type = mediaTypes[extname(path).toLowerCase()] ?? "application/octet-stream";
      const range = /^bytes=(\d+)-(\d*)$/u.exec(request.headers.range ?? "");
      const isHtml = extname(path).toLowerCase() === ".html";
      if (range === null) {
        response.writeHead(200, {
          "Content-Type": type,
          "Content-Length": information.size,
          "Accept-Ranges": "bytes",
          ...(isHtml ? { "Cache-Control": "no-store" } : {}),
        });
        if (information.size === 0) { response.end(); return; }
        const stream = createReadStream(path);
        response.once("close", () => stream.destroy());
        stream.on("error", () => response.destroy()).pipe(response);
        return;
      }
      const start = Number(range[1]);
      const end = range[2] === "" ? information.size - 1 : Math.min(Number(range[2]), information.size - 1);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= information.size || end < start) {
        response.writeHead(416, { "Content-Range": `bytes */${information.size}` }).end(); return;
      }
      response.writeHead(206, {
        "Content-Type": type, "Content-Length": end - start + 1, "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${information.size}`,
      });
      const stream = createReadStream(path, { start, end });
      response.once("close", () => stream.destroy());
      stream.on("error", () => response.destroy()).pipe(response);
    } catch (error) {
      if (response.destroyed) return;
      response.writeHead((error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500).end();
    }
  });
  await new Promise<void>((resolveReady, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolveReady(); });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("HTML Programme server did not bind a TCP port.");
  const baseUrl = `http://127.0.0.1:${address.port}/`;

  const registerExportStream = (
    token: string,
    destinationFile: string,
    onProgress?: (progress: HtmlRenderProgress) => void,
  ): ExportStreamHandle => {
    const file = createWriteStream(destinationFile);
    const entry: ActiveExportStream = {
      destinationFile,
      file,
      ...(onProgress === undefined ? {} : { onProgress }),
      closed: false,
      error: undefined,
    };
    file.on("error", (err) => { entry.error = err; });
    exportStreams.set(token, entry);
    return {
      uploadChunkUrl: new URL(`/__hypit_export/chunk/${encodeURIComponent(token)}`, baseUrl).href,
      progressUrl: new URL(`/__hypit_export/progress/${encodeURIComponent(token)}`, baseUrl).href,
      async close() {
        if (entry.closed) return;
        entry.closed = true;
        exportStreams.delete(token);
        await new Promise<void>((resolveClose, rejectClose) => {
          if (entry.error !== undefined) {
            file.destroy();
            rejectClose(entry.error);
            return;
          }
          file.once("error", rejectClose);
          file.end(() => resolveClose());
        });
      },
      abort() {
        if (entry.closed) return;
        entry.closed = true;
        exportStreams.delete(token);
        file.destroy();
      },
    };
  };

  return {
    url: baseUrl,
    registerExportStream,
    close: async () => {
      for (const entry of exportStreams.values()) {
        entry.closed = true;
        entry.file.destroy();
      }
      exportStreams.clear();
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => error ? reject(error) : resolveClose());
        server.closeAllConnections();
      });
      await sourceFrames?.close();
    },
  };
}
