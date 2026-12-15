import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import {
  localRenderClientProfile,
  resolveDefaultChromiumPath,
  type GpuRendererInfo,
} from "../hardware.js";
import type { PictureWorkerBackend } from "../types.js";
import { ChromiumPicturePage, SharedChromiumBrowser } from "./page.js";

export { SharedChromiumBrowser };

export async function inspectChromiumExecutable(chromePath?: string): Promise<string> {
  const resolved = await resolveDefaultChromiumPath(chromePath);
  if (!(await stat(resolved)).isFile()) throw new Error(`Chromium executable is not a file: ${resolved}.`);
  await access(resolved, process.platform === "win32" ? constants.F_OK : constants.X_OK);
  return resolved;
}

function wrapChromiumPage(page: ChromiumPicturePage, signal?: AbortSignal) {
  let closing: Promise<void> | undefined;
  const close = () => closing ??= page.close();
  const abort = () => { void close().catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  return {
    update: (update: import("@hypit/picture-program").PictureProgramUpdate) => page.update(update),
    capture: (frame: number, transparent: boolean, callSignal?: AbortSignal) => page.capture(frame, transparent, callSignal),
    exportVisualRange: (exportReq: import("../types.js").WorkerVisualExportRequest, callSignal?: AbortSignal) =>
      page.exportVisualRange(exportReq, callSignal),
    exportStills: (stillReq: import("../types.js").WorkerStillExportRequest, callSignal?: AbortSignal) =>
      page.exportStills(stillReq, callSignal),
    openSibling: async (siblingInput: {
      readonly url: string;
      readonly width: number;
      readonly height: number;
      readonly selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[];
      readonly signal?: AbortSignal;
    }) => {
      const sibling = await page.openSibling(siblingInput);
      return wrapChromiumPage(sibling, siblingInput.signal);
    },
    ...(page.gpuInfo === undefined ? {} : { gpuInfo: page.gpuInfo }),
    close: () => {
      signal?.removeEventListener("abort", abort);
      return close();
    },
  };
}

export type LocalChromiumPictureBackendOptions = {
  readonly chromePath?: string;
  readonly sharedBrowser?: SharedChromiumBrowser;
  readonly idleTimeoutMs?: number;
};

/**
 * Loopback headless Chromium `PictureWorkerBackend` over native `--remote-debugging-pipe`.
 * Lazily owns one persistent `SharedChromiumBrowser` when not externally supplied so
 * `LocalRenderRuntime` carries zero hardcoded browser process ownership.
 */
export function localChromiumPictureBackend(
  options: LocalChromiumPictureBackendOptions = {},
): PictureWorkerBackend {
  let ownedBrowser: SharedChromiumBrowser | undefined;
  let observedGpu: GpuRendererInfo | undefined;
  const resolveBrowser = (): SharedChromiumBrowser => {
    if (options.sharedBrowser !== undefined) return options.sharedBrowser;
    ownedBrowser ??= new SharedChromiumBrowser(
      options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs },
    );
    return ownedBrowser;
  };
  const backend: PictureWorkerBackend = {
    id: "hypit.picture.chromium-local",
    locality: "loopback",
    resolveRawRgbaBackend() {
      return backend;
    },
    async observeAvailability() {
      try {
        await inspectChromiumExecutable(options.chromePath);
        return { available: true };
      } catch (error) {
        return {
          available: false,
          diagnostic: error instanceof Error ? error.message : String(error),
        };
      }
    },
    clientProfile() {
      const gpu = options.sharedBrowser?.gpuInfo ?? ownedBrowser?.gpuInfo ?? observedGpu;
      return localRenderClientProfile(gpu, "local");
    },
    async createWorker(request, staged, renderOptions) {
      renderOptions.signal?.throwIfAborted();
      const executable = await resolveDefaultChromiumPath(options.chromePath);
      const openInput = {
        executable,
        url: staged.url,
        width: request.program.canvas.width,
        height: request.program.canvas.height,
        ...(renderOptions.signal === undefined ? {} : { signal: renderOptions.signal }),
        selection: "frames" in request
          ? request.frames.map((frame) => ({ startFrame: frame, endFrameExclusive: frame + 1 }))
          : [request.range ?? { startFrame: 0, endFrameExclusive: request.program.frameCount }],
      };
      const page = await resolveBrowser().openPage(openInput);
      if (page.gpuInfo !== undefined) observedGpu = page.gpuInfo;
      if (renderOptions.signal?.aborted === true) {
        await page.close();
        renderOptions.signal.throwIfAborted();
      }
      return wrapChromiumPage(page, renderOptions.signal);
    },
    async close() {
      const current = ownedBrowser;
      ownedBrowser = undefined;
      await current?.close();
    },
  };
  return backend;
}
