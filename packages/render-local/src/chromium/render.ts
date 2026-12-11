import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { resolveDefaultChromiumPath } from "../hardware.js";
import { htmlPictureMeasurementScript, type HtmlCaptureBackend } from "../index.js";
import { ChromiumHtmlPage, SharedChromiumBrowser } from "./page.js";

export { SharedChromiumBrowser };

export async function inspectChromiumExecutable(chromePath?: string): Promise<string> {
  const resolved = await resolveDefaultChromiumPath(chromePath);
  if (!(await stat(resolved)).isFile()) throw new Error(`Chromium executable is not a file: ${resolved}.`);
  await access(resolved, process.platform === "win32" ? constants.F_OK : constants.X_OK);
  return resolved;
}

function wrapChromiumPage(page: ChromiumHtmlPage, signal?: AbortSignal) {
  let closing: Promise<void> | undefined;
  const close = () => closing ??= page.close();
  const abort = () => { void close().catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  return {
    update: (update: import("@hypit/picture-program").HtmlProgramUpdate) => page.update(update),
    capture: (frame: number, transparent: boolean, callSignal?: AbortSignal) => page.capture(frame, transparent, callSignal),
    exportVisualRange: (exportReq: import("../types.js").WorkerVisualExportRequest, callSignal?: AbortSignal) =>
      page.exportVisualRange(exportReq, callSignal),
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
    measure: (elements: readonly string[]) => page.measure(htmlPictureMeasurementScript(elements)),
    close: () => {
      signal?.removeEventListener("abort", abort);
      return close();
    },
  };
}

/** Chromium contributes only a frame-capture worker; shared execution owns staging, ordering and encoding. */
export function chromiumHtmlBackend(chromePath?: string, sharedBrowser?: SharedChromiumBrowser): HtmlCaptureBackend {
  return {
    id: "hypit.html.chromium",
    mode: "frame-buffer",
    async createWorker(request, staged, options) {
      options.signal?.throwIfAborted();
      const executable = await resolveDefaultChromiumPath(chromePath);
      const openInput = {
        executable,
        url: staged.url,
        width: request.program.canvas.width,
        height: request.program.canvas.height,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        selection: "frames" in request
          ? request.frames.map((frame) => ({ startFrame: frame, endFrameExclusive: frame + 1 }))
          : [request.range ?? { startFrame: 0, endFrameExclusive: request.program.frameCount }],
      };
      const page = sharedBrowser !== undefined
        ? await sharedBrowser.openPage(openInput)
        : await ChromiumHtmlPage.open(openInput);
      if (options.signal?.aborted === true) {
        await page.close();
        options.signal.throwIfAborted();
      }
      return wrapChromiumPage(page, options.signal);
    },
  };
}
