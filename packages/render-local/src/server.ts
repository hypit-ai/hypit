import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import type { Readable } from "node:stream";

const mediaTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".mp4": "video/mp4", ".webm": "video/webm",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};

function stagedPath(root: string, pathname: string): string | undefined {
  const path = resolve(root, pathname);
  const boundary = root.endsWith(sep) ? root : `${root}${sep}`;
  return path === root || path.startsWith(boundary) ? path : undefined;
}

/** Serve one request-local Programme, prepared source frames (PNG or raw RGBA), and receive raw frame uploads. */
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
  readonly awaitRawFrame: (token: string, signal?: AbortSignal) => Promise<Buffer>;
  close(): Promise<void>;
}> {
  const pendingUploads = new Map<string, {
    readonly resolve: (bytes: Buffer) => void;
    readonly reject: (error: unknown) => void;
  }>();
  const receivedUploads = new Map<string, Buffer>();

  const awaitRawFrame = (token: string, signal?: AbortSignal): Promise<Buffer> => {
    const arrived = receivedUploads.get(token);
    if (arrived !== undefined) {
      receivedUploads.delete(token);
      return Promise.resolve(arrived);
    }
    signal?.throwIfAborted();
    return new Promise<Buffer>((resolve, reject) => {
      const abort = () => {
        pendingUploads.delete(token);
        reject(signal?.reason ?? new Error("Raw frame capture aborted."));
      };
      const entry = {
        resolve: (bytes: Buffer) => {
          signal?.removeEventListener("abort", abort);
          resolve(bytes);
        },
        reject: (error: unknown) => {
          signal?.removeEventListener("abort", abort);
          reject(error);
        },
      };
      pendingUploads.set(token, entry);
      signal?.addEventListener("abort", abort, { once: true });
    });
  };

  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
      if (request.method === "POST") {
        const uploadMatch = /^\/__hypit_capture\/([^/]+)$/u.exec(pathname);
        if (uploadMatch === null) { response.writeHead(404).end(); return; }
        const token = uploadMatch[1]!;
        const expectedLength = Number(request.headers["content-length"]);
        let bytes: Buffer;
        if (Number.isSafeInteger(expectedLength) && expectedLength > 0 && expectedLength <= 128 * 1024 * 1024) {
          const out = Buffer.allocUnsafe(expectedLength);
          let offset = 0;
          for await (const chunk of request) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (offset + buf.length > expectedLength) {
              const overflow = Buffer.concat([out.subarray(0, offset), buf]);
              offset = overflow.length;
              bytes = overflow;
              break;
            }
            buf.copy(out, offset);
            offset += buf.length;
          }
          bytes ??= offset === expectedLength ? out : out.subarray(0, offset);
        } else {
          const chunks: Buffer[] = [];
          for await (const chunk of request) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
        }
        const waiter = pendingUploads.get(token);
        if (waiter !== undefined) {
          pendingUploads.delete(token);
          waiter.resolve(bytes);
        } else {
          receivedUploads.set(token, bytes);
        }
        response.writeHead(204).end();
        return;
      }
      const preparedSource = /^\/__hypit_source\/([^/]+)\/([0-9]+)\.(png|rgba)$/u.exec(pathname);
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
          "Content-Type": frame.contentType ?? (preparedSource[3] === "rgba" ? "application/octet-stream" : "image/png"),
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
      if (range === null) {
        response.writeHead(200, { "Content-Type": type, "Content-Length": information.size, "Accept-Ranges": "bytes" });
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
  return {
    url: `http://127.0.0.1:${address.port}/`,
    awaitRawFrame,
    close: async () => {
      const closedError = new Error("HTML Programme server closed.");
      for (const waiter of pendingUploads.values()) waiter.reject(closedError);
      pendingUploads.clear();
      receivedUploads.clear();
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => error ? reject(error) : resolveClose());
        server.closeAllConnections();
      });
      await sourceFrames?.close();
    },
  };
}
