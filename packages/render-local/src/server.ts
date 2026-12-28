import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve, sep } from "node:path";
import type { Writable } from "node:stream";
import { httpContentTypeForPath } from "@hypit/media";
import type { CompositorBackendPreference, HostGpuDriverInfo, PictureProgramState } from "@hypit/picture-program";
import { resolvePictureRuntimeAsset } from "@hypit/picture-program/runtime-assets";
import { buildPictureRuntimeConfig, isLoopbackHttpRequest } from "./hardware.js";
import type { PictureRenderProgress } from "./types.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
} as const;

const CLOSE_CORS_HEADERS = {
  ...CORS_HEADERS,
  Connection: "close",
} as const;

// Relative URLs (`./picture-worker.js`, `./state.json`, `new URL("../", location.href)`) allow the
// identical host page to execute seamlessly both when mounted same-origin under
// `/__render-stage/:stageId/__hypit_runtime/host.html` and when served standalone on loopback.
const WORKER_HOST_HTML = `<!doctype html>
<meta charset="utf-8">
<script type="module">
const worker = new Worker("./picture-worker.js", { type: "module" });
let nextId = 1;
const pending = new Map();
let lastActiveId = null;

worker.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object" || msg.kind === "device-state") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (lastActiveId === msg.id) lastActiveId = null;
  if (msg.kind === "error") {
    const err = msg.name === "AbortError"
      ? new DOMException(msg.message || "Picture Worker request aborted.", "AbortError")
      : new Error(msg.message || "Picture Worker request failed.");
    if (msg.name && err.name !== msg.name) err.name = msg.name;
    if (msg.code) err.code = msg.code;
    entry.reject(err);
  } else {
    entry.resolve(msg.value);
  }
});

worker.addEventListener("error", (event) => {
  const err = new Error(event.message || "Picture Worker failed.");
  for (const entry of pending.values()) entry.reject(err);
  pending.clear();
});

function callWorker(kind, payload, trackActive) {
  const id = nextId++;
  if (trackActive) lastActiveId = id;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, kind, ...payload });
  });
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
  }
  return btoa(parts.join(""));
}

const ready = (async () => {
  const [res, configRes] = await Promise.all([
    fetch("./state.json", { cache: "no-store" }),
    fetch("./runtime-config.json", { cache: "no-store" }).catch(() => null),
  ]);
  if (!res.ok) throw new Error("Failed to load programme state (" + res.status + ").");
  const state = await res.json();
  const config = configRes && configRes.ok ? await configRes.json().catch(() => ({})) : {};
  const baseUrl = new URL("../", location.href).href;
  return await callWorker("init", {
    state,
    baseUrl,
    mode: "headless",
    ...(config && typeof config.preferredBackend === "string" ? { preferredBackend: config.preferredBackend } : {}),
    ...(config && config.hostGpuDriverInfo ? { hostGpuDriverInfo: config.hostGpuDriverInfo } : {}),
  }, false);
})();

function wrapWorkerEnvelope(promise) {
  return promise.then(
    (value) => ({ __hypitWorkerOk: true, value }),
    (err) => ({
      __hypitWorkerError: true,
      message: err instanceof Error ? err.message : String(err),
      name: err instanceof Error && err.name ? err.name : undefined,
      code: err && typeof err === "object" && typeof err.code === "string" ? err.code : undefined,
    }),
  );
}

window.__hypitWorkerHost = {
  ready: wrapWorkerEnvelope(ready),
  call(kind, payload) {
    return wrapWorkerEnvelope((async () => {
      await ready;
      return await callWorker(kind, payload || {}, true);
    })());
  },
  captureBase64(frame, transparent, format = "png", quality = 0.92) {
    return wrapWorkerEnvelope((async () => {
      await ready;
      const buffer = await callWorker("captureFrame", { frame, transparent, format, quality }, true);
      return arrayBufferToBase64(buffer);
    })());
  },
  async cancel() {
    const targetId = lastActiveId;
    return await callWorker("cancel", targetId === null ? {} : { targetId }, false);
  },
  async dispose() {
    try { await callWorker("dispose", {}, false); } catch {}
    worker.terminate();
  },
};
</script>`;

function stagedPath(root: string, pathname: string): string | undefined {
  const path = resolve(root, pathname);
  const boundary = root.endsWith(sep) ? root : `${root}${sep}`;
  return path === root || path.startsWith(boundary) ? path : undefined;
}

export type ExportStreamTarget =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "pipe"; readonly writable: Writable; readonly frameBytes: number }
  | { readonly kind: "progress-only" };

export type ExportStreamHandle = {
  readonly uploadChunkUrl: string;
  readonly progressUrl: string;
  close(): Promise<void>;
  abort(): void;
};

export type StillStreamTarget = {
  readonly dir: string;
  readonly ext: string;
  readonly singleFile: boolean;
};

export type StillStreamHandle = {
  readonly uploadStillUrl: string;
  readonly progressUrl: string;
  close(): Promise<void>;
  abort(): void;
};

export type RenderStageOptions = {
  readonly getState: () => PictureProgramState;
  readonly referencedArtifacts?: ReadonlyMap<string, string>;
  readonly stageRegistry?: RenderStageRegistry;
  readonly preferredBackend?: CompositorBackendPreference;
  readonly hostGpuDriverInfo?: HostGpuDriverInfo | null;
  /** Optional callback invoked on every HTTP request to this mounted stage (e.g. sliding download leases). */
  readonly onAccess?: () => void;
};

export type MountedRenderStage = {
  readonly url: string;
  readonly registerExportStream: (
    token: string,
    target: ExportStreamTarget,
    onProgress?: (progress: PictureRenderProgress) => void,
  ) => ExportStreamHandle;
  readonly registerStillStream: (
    token: string,
    target: StillStreamTarget,
    onProgress?: (progress: PictureRenderProgress) => void,
  ) => StillStreamHandle;
  close(): Promise<void>;
};

export type RenderStageRequestContext = {
  readonly isLoopback?: boolean;
};

export type RenderStageHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  subPathname: string,
  url: URL,
  context?: RenderStageRequestContext,
) => Promise<void>;

type ActiveExportStream = {
  readonly target: ExportStreamTarget;
  writable?: Writable;
  readonly lastFrame?: Buffer;
  hasLastFrame: boolean;
  readonly onProgress?: (progress: PictureRenderProgress) => void;
  closed: boolean;
  error: unknown;
};

type ActiveStillStream = {
  readonly target: StillStreamTarget;
  readonly onProgress?: (progress: PictureRenderProgress) => void;
  closed: boolean;
  error: unknown;
  inFlight: Set<Promise<void>>;
};

async function writeChunkWithBackpressure(entry: ActiveExportStream, buf: Buffer): Promise<void> {
  const stream = entry.writable;
  if (stream === undefined || entry.closed || entry.error !== undefined || stream.destroyed || stream.writableEnded) {
    throw entry.error ?? new Error("Export stream closed before write completed.");
  }
  if (stream.write(buf)) return;
  await new Promise<void>((resolveWrite, rejectWrite) => {
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const onDrain = () => { cleanup(); resolveWrite(); };
    const onError = (err: unknown) => { cleanup(); rejectWrite(err); };
    const onClose = () => {
      cleanup();
      rejectWrite(entry.error ?? new Error("Export stream closed while waiting for drain."));
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

type RenderStageController = {
  readonly handler: RenderStageHandler;
  readonly registerExportStream: (
    baseUrl: string,
    token: string,
    target: ExportStreamTarget,
    onProgress?: (progress: PictureRenderProgress) => void,
  ) => ExportStreamHandle;
  readonly registerStillStream: (
    baseUrl: string,
    token: string,
    target: StillStreamTarget,
    onProgress?: (progress: PictureRenderProgress) => void,
  ) => StillStreamHandle;
  readonly disposeStreams: () => void;
};

/**
 * Pure transport-agnostic RenderStage HTTP handler serving Programme state, Worker runtime,
 * byte-range staged artifacts, and compressed chunk/still upload sinks under any mounted prefix.
 */
export function createRenderStageHandler(
  root: string | null,
  options: Pick<RenderStageOptions, "getState" | "referencedArtifacts" | "preferredBackend" | "hostGpuDriverInfo" | "onAccess">,
): RenderStageController {
  const exportStreams = new Map<string, ActiveExportStream>();
  const stillStreams = new Map<string, ActiveStillStream>();

  const handler: RenderStageHandler = async (request, response, rawSubPathname, parsedUrl, context) => {
    try {
      options.onAccess?.();
      const pathname = decodeURIComponent(rawSubPathname);

      if (request.method === "OPTIONS") {
        response.writeHead(204, CORS_HEADERS).end();
        return;
      }

      if (request.method === "POST") {
        const chunkMatch = /^\/__hypit_export\/chunk\/([^/]+)$/u.exec(pathname);
        if (chunkMatch !== null) {
          const entry = exportStreams.get(chunkMatch[1]!);
          if (entry === undefined || entry.closed) { response.writeHead(404, CLOSE_CORS_HEADERS).end(); return; }
          if (entry.error !== undefined) { response.writeHead(500, CLOSE_CORS_HEADERS).end(); return; }
          if (entry.writable === undefined) {
            for await (const _chunk of request) { /* drain */ }
            response.writeHead(400, CORS_HEADERS).end();
            return;
          }
          if (parsedUrl.searchParams.get("reset") === "1") {
            if (entry.target.kind !== "file") {
              for await (const _chunk of request) { /* drain */ }
              response.writeHead(400, CORS_HEADERS).end();
              return;
            }
            const previous = entry.writable;
            previous.destroy();
            const nextFile = createWriteStream(entry.target.path);
            nextFile.on("error", (err) => { entry.error = err; });
            entry.writable = nextFile;
            for await (const _chunk of request) { /* drain empty reset body */ }
            response.writeHead(204, CORS_HEADERS).end();
            return;
          }
          const repeatParam = parsedUrl.searchParams.get("repeat");
          if (repeatParam !== null) {
            for await (const _chunk of request) { /* drain empty repeat body */ }
            const repeatCount = Number(repeatParam);
            if (
              entry.target.kind !== "pipe"
              || entry.lastFrame === undefined
              || !entry.hasLastFrame
              || !Number.isSafeInteger(repeatCount)
              || repeatCount <= 0
            ) {
              response.writeHead(400, CORS_HEADERS).end();
              return;
            }
            try {
              for (let i = 0; i < repeatCount; i += 1) {
                await writeChunkWithBackpressure(entry, entry.lastFrame);
              }
            } catch {
              if (!response.destroyed) response.writeHead(500, CORS_HEADERS).end();
              return;
            }
            response.writeHead(204, CORS_HEADERS).end();
            return;
          }
          let copied = 0;
          const captureFrame = entry.target.kind === "pipe" ? entry.lastFrame : undefined;
          const expectedFrameBytes = entry.target.kind === "pipe" ? entry.target.frameBytes : 0;
          try {
            for await (const chunk of request) {
              if (entry.closed || entry.error !== undefined) { response.writeHead(499, CLOSE_CORS_HEADERS).end(); return; }
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              if (captureFrame !== undefined && copied + buf.byteLength <= expectedFrameBytes) {
                buf.copy(captureFrame, copied);
              }
              copied += buf.byteLength;
              await writeChunkWithBackpressure(entry, buf);
            }
          } catch {
            if (!response.destroyed) response.writeHead(500, CLOSE_CORS_HEADERS).end();
            return;
          }
          if (captureFrame !== undefined && copied === expectedFrameBytes) {
            entry.hasLastFrame = true;
          }
          response.writeHead(204, CORS_HEADERS).end();
          return;
        }

        const stillMatch = /^\/__hypit_export\/still\/([^/]+)$/u.exec(pathname);
        if (stillMatch !== null) {
          const entry = stillStreams.get(stillMatch[1]!);
          if (entry === undefined || entry.closed) { response.writeHead(404, CLOSE_CORS_HEADERS).end(); return; }
          if (entry.error !== undefined) { response.writeHead(500, CLOSE_CORS_HEADERS).end(); return; }
          const index = Number(parsedUrl.searchParams.get("index"));
          if (!Number.isSafeInteger(index) || index < 0) {
            for await (const _chunk of request) { /* drain */ }
            response.writeHead(400, CORS_HEADERS).end();
            return;
          }
          const chunks: Buffer[] = [];
          for await (const chunk of request) {
            if (entry.closed || entry.error !== undefined) { response.writeHead(499, CLOSE_CORS_HEADERS).end(); return; }
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const targetPath = entry.target.singleFile
            ? join(entry.target.dir, `out${entry.target.ext}`)
            : join(entry.target.dir, `out-${String(index + 1).padStart(6, "0")}${entry.target.ext}`);
          const writeTask = writeFile(targetPath, Buffer.concat(chunks)).catch((err) => {
            if (entry.error === undefined) entry.error = err;
            throw err;
          });
          entry.inFlight.add(writeTask);
          try {
            await writeTask;
          } catch {
            if (!response.destroyed) response.writeHead(500, CORS_HEADERS).end();
            return;
          } finally {
            entry.inFlight.delete(writeTask);
          }
          response.writeHead(204, CORS_HEADERS).end();
          return;
        }

        const progressMatch = /^\/__hypit_export\/progress\/([^/]+)$/u.exec(pathname);
        if (progressMatch !== null) {
          const token = progressMatch[1]!;
          const onProgress = exportStreams.get(token)?.onProgress ?? stillStreams.get(token)?.onProgress;
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          if (onProgress !== undefined) {
            try {
              const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                completedFrames?: unknown;
                totalFrames?: unknown;
              };
              if (typeof payload.completedFrames === "number" && typeof payload.totalFrames === "number") {
                onProgress({ completedFrames: payload.completedFrames, totalFrames: payload.totalFrames });
              }
            } catch {
              // Ignore malformed progress payload.
            }
          }
          response.writeHead(204, CORS_HEADERS).end();
          return;
        }
        response.writeHead(404, CORS_HEADERS).end();
        return;
      }

      if (pathname === "/__hypit_runtime/host.html") {
        const body = Buffer.from(WORKER_HOST_HTML, "utf8");
        response.writeHead(200, {
          ...CORS_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": body.byteLength,
          "Cache-Control": "no-store",
        }).end(body);
        return;
      }
      if (pathname === "/__hypit_runtime/runtime-config.json") {
        const isLoopback = context?.isLoopback ?? isLoopbackHttpRequest(request);
        const config = await buildPictureRuntimeConfig({
          ...(options.preferredBackend === undefined ? {} : { preferredBackend: options.preferredBackend }),
          ...(options.hostGpuDriverInfo === undefined ? {} : { hostGpuDriverInfo: options.hostGpuDriverInfo }),
          isLoopback,
        });
        const body = Buffer.from(JSON.stringify(config), "utf8");
        response.writeHead(200, {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": body.byteLength,
          "Cache-Control": "no-store",
        }).end(body);
        return;
      }
      const runtimeAssetMatch = /^\/__hypit_runtime\/([A-Za-z0-9._-]+)$/u.exec(pathname);
      if (runtimeAssetMatch !== null) {
        const filename = runtimeAssetMatch[1]!;
        const asset = resolvePictureRuntimeAsset(filename, parsedUrl.searchParams.get("v"));
        if (asset !== null) {
          const headers: Record<string, string | number> = {
            ...CORS_HEADERS,
            "Content-Type": asset.contentType,
            "Content-Length": asset.body.byteLength,
            "Cache-Control": asset.cacheable ? "public, max-age=31536000, immutable" : "no-store",
          };
          if (filename === "picture-worker.js") {
            headers["Content-Security-Policy"] = "default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self' data: blob:";
          }
          response.writeHead(200, headers);
          if (request.method === "HEAD") response.end();
          else response.end(asset.body);
          return;
        }
      }
      if (pathname === "/__hypit_runtime/state.json") {
        const body = Buffer.from(JSON.stringify(options.getState()), "utf8");
        response.writeHead(200, {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": body.byteLength,
          "Cache-Control": "no-store",
        }).end(body);
        return;
      }

      if (pathname === "/") {
        response.writeHead(404, CORS_HEADERS).end();
        return;
      }

      const path = options.referencedArtifacts?.get(pathname)
        ?? (root === null ? undefined : stagedPath(root, `.${pathname}`));
      if (path === undefined) { response.writeHead(root === null ? 404 : 403, CORS_HEADERS).end(); return; }
      const information = await stat(path);
      if (!information.isFile()) { response.writeHead(404, CORS_HEADERS).end(); return; }
      const type = httpContentTypeForPath(path);
      const range = /^bytes=(\d+)-(\d*)$/u.exec(request.headers.range ?? "");
      if (range === null) {
        response.writeHead(200, {
          ...CORS_HEADERS,
          "Content-Type": type,
          "Content-Length": information.size,
          "Accept-Ranges": "bytes",
        });
        if (request.method === "HEAD" || information.size === 0) { response.end(); return; }
        const stream = createReadStream(path);
        response.once("close", () => stream.destroy());
        stream.on("error", () => response.destroy()).pipe(response);
        return;
      }
      const start = Number(range[1]);
      const end = range[2] === "" ? information.size - 1 : Math.min(Number(range[2]), information.size - 1);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= information.size || end < start) {
        response.writeHead(416, { ...CORS_HEADERS, "Content-Range": `bytes */${information.size}` }).end(); return;
      }
      response.writeHead(206, {
        ...CORS_HEADERS,
        "Content-Type": type, "Content-Length": end - start + 1, "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${information.size}`,
      });
      if (request.method === "HEAD") { response.end(); return; }
      const stream = createReadStream(path, { start, end });
      response.once("close", () => stream.destroy());
      stream.on("error", () => response.destroy()).pipe(response);
    } catch (error) {
      if (response.destroyed) return;
      response.writeHead((error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500, CORS_HEADERS).end();
    }
  };

  const registerExportStream = (
    baseUrl: string,
    token: string,
    target: ExportStreamTarget,
    onProgress?: (progress: PictureRenderProgress) => void,
  ): ExportStreamHandle => {
    const writable = target.kind === "file"
      ? createWriteStream(target.path)
      : target.kind === "pipe"
        ? target.writable
        : undefined;
    const entry: ActiveExportStream = {
      target,
      ...(writable === undefined ? {} : { writable }),
      ...(target.kind === "pipe" ? { lastFrame: Buffer.allocUnsafe(target.frameBytes) } : {}),
      hasLastFrame: false,
      ...(onProgress === undefined ? {} : { onProgress }),
      closed: false,
      error: undefined,
    };
    const onStreamError = (err: unknown) => {
      if (entry.error === undefined) entry.error = err;
    };
    writable?.on("error", onStreamError);
    exportStreams.set(token, entry);
    return {
      uploadChunkUrl: new URL(`__hypit_export/chunk/${encodeURIComponent(token)}`, baseUrl).href,
      progressUrl: new URL(`__hypit_export/progress/${encodeURIComponent(token)}`, baseUrl).href,
      async close() {
        if (entry.closed) return;
        entry.closed = true;
        exportStreams.delete(token);
        const current = entry.writable;
        if (current === undefined) {
          if (entry.error !== undefined) throw entry.error;
          return;
        }
        await new Promise<void>((resolveClose, rejectClose) => {
          if (entry.error !== undefined) {
            current.destroy();
            rejectClose(entry.error);
            return;
          }
          if (current.destroyed || current.writableFinished) {
            resolveClose();
            return;
          }
          current.once("error", rejectClose);
          current.end(() => resolveClose());
        });
      },
      abort() {
        if (entry.closed) return;
        entry.closed = true;
        exportStreams.delete(token);
        entry.writable?.destroy();
      },
    };
  };

  const registerStillStream = (
    baseUrl: string,
    token: string,
    target: StillStreamTarget,
    onProgress?: (progress: PictureRenderProgress) => void,
  ): StillStreamHandle => {
    const entry: ActiveStillStream = {
      target,
      ...(onProgress === undefined ? {} : { onProgress }),
      closed: false,
      error: undefined,
      inFlight: new Set(),
    };
    stillStreams.set(token, entry);
    return {
      uploadStillUrl: new URL(`__hypit_export/still/${encodeURIComponent(token)}`, baseUrl).href,
      progressUrl: new URL(`__hypit_export/progress/${encodeURIComponent(token)}`, baseUrl).href,
      async close() {
        if (entry.closed) return;
        entry.closed = true;
        stillStreams.delete(token);
        await Promise.allSettled([...entry.inFlight]);
        if (entry.error !== undefined) throw entry.error;
      },
      abort() {
        if (entry.closed) return;
        entry.closed = true;
        stillStreams.delete(token);
      },
    };
  };

  const disposeStreams = () => {
    for (const entry of exportStreams.values()) {
      entry.closed = true;
      entry.writable?.destroy();
    }
    exportStreams.clear();
    for (const entry of stillStreams.values()) {
      entry.closed = true;
    }
    stillStreams.clear();
  };

  return { handler, registerExportStream, registerStillStream, disposeStreams };
}

/**
 * Capability-scoped RenderStage registry mountable onto `ApplicationHost`'s HTTP server
 * at `/__render-stage/:stageId/*` (zero extra random loopback ports when mounted; seamless
 * ephemeral loopback fallback when running standalone without an Application server).
 */
export class RenderStageRegistry {
  readonly #stages = new Map<string, RenderStageController>();
  #origin: string | undefined;

  bindOrigin(origin: string): void {
    this.#origin = origin.replace(/\/+$/u, "");
  }

  unbindOrigin(): void {
    this.#origin = undefined;
  }

  mountedOrigin(): string | undefined {
    return this.#origin;
  }

  activeStageCount(): number {
    return this.#stages.size;
  }

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    context?: RenderStageRequestContext,
  ): Promise<boolean> {
    const match = /^\/__render-stage\/([a-f0-9]{32})(\/.*)$/u.exec(url.pathname);
    if (match === null) return false;
    const stageId = match[1]!;
    const subPathname = match[2]!;
    const stage = this.#stages.get(stageId);
    if (stage === undefined) {
      response.writeHead(404, CORS_HEADERS).end();
      return true;
    }
    await stage.handler(request, response, subPathname, url, context);
    return true;
  }

  async mount(
    root: string,
    options: Pick<RenderStageOptions, "getState" | "referencedArtifacts" | "preferredBackend" | "hostGpuDriverInfo" | "onAccess">,
  ): Promise<MountedRenderStage> {
    if (this.#origin === undefined) {
      return await serveStandaloneRenderStage(root, options);
    }
    const stageId = randomBytes(16).toString("hex");
    const controller = createRenderStageHandler(root, options);
    const baseUrl = `${this.#origin}/__render-stage/${stageId}/`;
    this.#stages.set(stageId, controller);
    let closed = false;
    return {
      url: baseUrl,
      registerExportStream: (token, target, onProgress) =>
        controller.registerExportStream(baseUrl, token, target, onProgress),
      registerStillStream: (token, target, onProgress) =>
        controller.registerStillStream(baseUrl, token, target, onProgress),
      close: async () => {
        if (closed) return;
        closed = true;
        this.#stages.delete(stageId);
        controller.disposeStreams();
      },
    };
  }

  /**
   * Mount a lightweight single-use upload sink on the same-origin RenderStage (e.g. for on-demand
   * OPFS segment uploads from a remote browser client to host disk).
   */
  mountUploadSink(target: ExportStreamTarget): {
    readonly uploadUrl: string;
    readonly close: () => Promise<void>;
    readonly abort: () => void;
  } {
    if (this.#origin === undefined) {
      throw new Error("RenderStageRegistry must be mounted on ApplicationHost to expose a same-origin upload sink.");
    }
    const stageId = randomBytes(16).toString("hex");
    const token = randomBytes(16).toString("hex");
    const controller = createRenderStageHandler(null, {
      getState: () => {
        throw new Error("Upload-only RenderStage does not serve programme state.");
      },
    });
    const baseUrl = `${this.#origin}/__render-stage/${stageId}/`;
    this.#stages.set(stageId, controller);
    const stream = controller.registerExportStream(baseUrl, token, target);
    let disposed = false;
    const release = () => {
      if (disposed) return;
      disposed = true;
      this.#stages.delete(stageId);
      controller.disposeStreams();
    };
    return {
      uploadUrl: stream.uploadChunkUrl,
      async close() {
        try {
          await stream.close();
        } finally {
          release();
        }
      },
      abort() {
        stream.abort();
        release();
      },
    };
  }

  async close(): Promise<void> {
    for (const stage of this.#stages.values()) {
      stage.disposeStreams();
    }
    this.#stages.clear();
  }
}

export function createRenderStageRegistry(): RenderStageRegistry {
  return new RenderStageRegistry();
}

async function serveStandaloneRenderStage(
  root: string,
  options: Pick<RenderStageOptions, "getState" | "referencedArtifacts" | "preferredBackend" | "hostGpuDriverInfo">,
): Promise<MountedRenderStage> {
  const controller = createRenderStageHandler(root, options);
  const server = createServer(async (request, response) => {
    const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    await controller.handler(request, response, parsedUrl.pathname, parsedUrl);
  });
  await new Promise<void>((resolveReady, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolveReady(); });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("RenderStage server did not bind a TCP port.");
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  return {
    url: baseUrl,
    registerExportStream: (token, target, onProgress) =>
      controller.registerExportStream(baseUrl, token, target, onProgress),
    registerStillStream: (token, target, onProgress) =>
      controller.registerStillStream(baseUrl, token, target, onProgress),
    close: async () => {
      controller.disposeStreams();
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => error ? reject(error) : resolveClose());
        server.closeAllConnections();
      });
    },
  };
}

/**
 * Mount one request-local RenderStage onto the shared same-origin `RenderStageRegistry`
 * when bound to `ApplicationHost`, or fall back to an ephemeral loopback server standalone.
 */
export async function servePictureProgram(
  root: string,
  options: RenderStageOptions,
): Promise<MountedRenderStage> {
  if (options.stageRegistry !== undefined) {
    return await options.stageRegistry.mount(root, options);
  }
  return await serveStandaloneRenderStage(root, options);
}
