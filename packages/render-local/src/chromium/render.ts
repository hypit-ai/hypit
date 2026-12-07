import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { resolveDefaultChromiumPath } from "../hardware.js";
import { htmlPictureMeasurementScript, type HtmlCaptureBackend } from "../index.js";
import { ChromiumHtmlPage } from "./page.js";

export async function inspectChromiumExecutable(chromePath?: string): Promise<string> {
  const resolved = await resolveDefaultChromiumPath(chromePath);
  if (!(await stat(resolved)).isFile()) throw new Error(`Chromium executable is not a file: ${resolved}.`);
  await access(resolved, process.platform === "win32" ? constants.F_OK : constants.X_OK);
  return resolved;
}

/** Chromium contributes only a frame-capture worker; shared execution owns staging, ordering and encoding. */
export function chromiumHtmlBackend(chromePath?: string): HtmlCaptureBackend {
  return {
    id: "hypit.html.chromium",
    mode: "frame-buffer",
    async createWorker(request, staged, options) {
      options.signal?.throwIfAborted();
      const executable = await resolveDefaultChromiumPath(chromePath);
      const page = await ChromiumHtmlPage.open({
        executable,
        url: staged.url,
        width: request.program.canvas.width,
        height: request.program.canvas.height,
        ...(staged.sourceFormat === undefined ? {} : { sourceFormat: staged.sourceFormat }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        selection: "frames" in request
          ? request.frames.map((frame) => ({ startFrame: frame, endFrameExclusive: frame + 1 }))
          : [request.range ?? { startFrame: 0, endFrameExclusive: request.program.frameCount }],
      });
      let closing: Promise<void> | undefined;
      const close = () => closing ??= page.close();
      const abort = () => { void close().catch(() => undefined); };
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted === true) {
        options.signal.removeEventListener("abort", abort);
        await close();
        options.signal.throwIfAborted();
      }
      return {
        update: update => page.update(update),
        capture: (frame, transparent, signal) => page.capture(frame, transparent, signal),
        captureRaw: (frame, transparent, uploadUrl, signal) => page.captureRaw(frame, transparent, uploadUrl, signal),
        ...(page.gpuInfo === undefined ? {} : { gpuInfo: page.gpuInfo }),
        measure: elements => page.measure(htmlPictureMeasurementScript(elements)),
        close: () => {
          options.signal?.removeEventListener("abort", abort);
          return close();
        },
      };
    },
  };
}
