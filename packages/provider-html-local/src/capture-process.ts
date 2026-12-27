import type { ExecutionDiagnostic } from "@hypit/hypit/endpoint";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { killRenderTree } from "./process-tree.js";
import type { CaptureInput } from "./capture.js";
import type { HtmlRasterProgress } from "./render.js";

const cleanupMs = 5_000;

/** One disposable execution, with no persisted state or resubmission behavior. */
export async function runCaptureProcess(
  input: CaptureInput,
  signal: AbortSignal,
  onProgress: (event: HtmlRasterProgress) => void,
  entry = new URL("./capture-worker.js", import.meta.url),
  onDiagnostic?: (diagnostic: ExecutionDiagnostic) => Promise<void>,
  spawnProcess: typeof spawn = spawn,
): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawnProcess(process.execPath, [
      "--import", import.meta.resolve("tsx"),
      "--import", new URL("./capture-exit.js", import.meta.url).href,
      fileURLToPath(entry),
    ], {
      detached: process.platform !== "win32", windowsHide: true,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let failure: Error | undefined;
    let completed = false;
    let closed = false;
    let exited = false;
    let ipcOpen = child.connected;
    const ipcDrained = ipcOpen
      ? new Promise<void>((done) => {
          child.once("disconnect", () => {
            ipcOpen = false;
            done();
          });
        })
      : Promise.resolve();
    let outputBytes = 0;
    let stderr = "";
    let diagnostics = Promise.resolve();
    let grace: ReturnType<typeof setTimeout> | undefined;
    let killing: Promise<void> | undefined;
    const kill = () => {
      if (grace !== undefined) clearTimeout(grace);
      grace = undefined;
      // A PID is no longer ours after exit. Inherited pipes can outlive it, but
      // looking up that old PID cannot recover the former process tree safely.
      if (exited) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (child.connected) child.disconnect();
        return Promise.resolve();
      }
      killing ??= (child.pid === undefined ? Promise.resolve() : killRenderTree(child.pid)).catch((error) => {
        if (!completed) failure = new Error(`${failure?.message ?? "Render cleanup failed"}; ${String(error)}`);
        diagnostic({ level: "warning", message: `Rasterizer process-tree cleanup could not be confirmed: ${String(error)}` });
        child.kill("SIGKILL");
      });
      return killing;
    };
    const stop = (error: Error) => {
      failure ??= error;
      if (closed) return;
      if (child.connected) child.send({ type: "abort", error: failure.message }, () => {});
      awaitExit();
    };
    const diagnostic = (value: ExecutionDiagnostic) => {
      if (onDiagnostic === undefined) return;
      diagnostics = diagnostics.then(() => onDiagnostic(value))
        .catch((error) => stop(error instanceof Error ? error : new Error(String(error))));
    };
    const awaitExit = () => {
      if (closed && !ipcOpen) return;
      grace ??= setTimeout(() => {
        diagnostic({ level: "warning", message: exited
          ? `Rasterizer process exited but its output pipes did not close within ${cleanupMs} ms; closing this execution's pipes`
          : `Rasterizer process did not exit within ${cleanupMs} ms; terminating its remaining process tree` });
        void kill();
      }, cleanupMs);
    };
    const abort = () => stop(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
    signal.addEventListener("abort", abort, { once: true });
    const log = (chunk: Buffer, error: boolean) => {
      outputBytes += chunk.byteLength;
      if (error) stderr = `${stderr}${chunk.toString()}`.slice(-32_000);
      if (outputBytes > input.config.maxProcessOutputBytes) stop(new Error("HTML renderer process output exceeded the configured limit"));
    };
    for (const [stream, pipe] of [["stdout", child.stdout], ["stderr", child.stderr]] as const) {
      pipe?.setEncoding("utf8");
      pipe?.on("data", (text: string) => {
        log(Buffer.from(text), stream === "stderr");
        if (text.trim()) diagnostic({ stream, level: "info", message: text.trimEnd() });
      });
    }
    child.on("message", (value: { type: string; event?: HtmlRasterProgress; error?: string }) => {
      if (value.type === "progress" && value.event !== undefined) {
        try { onProgress(value.event); } catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
      } else if (value.type === "stopping") {
        stop(new Error(value.error));
      } else if (value.type === "completed" || value.type === "failed") {
        completed = value.type === "completed";
        if (completed) {
          // Successful capture has closed its resources and will disconnect after this message.
          if (!closed) awaitExit();
        } else {
          failure ??= new Error(value.error);
          // Resource cleanup may itself have failed. Keep the worker alive until
          // its remaining descendants have been discovered and terminated.
          void kill();
        }
      }
    });
    child.on("error", (error) => { failure ??= error; void kill(); });
    child.once("exit", (_code, exitSignal) => {
      exited = true;
      if (exitSignal !== null && killing === undefined) {
        diagnostic({ level: "warning", message: `Rasterizer process was terminated by ${exitSignal}; descendant cleanup could not be confirmed` });
      }
      // An abruptly orphaned descendant may still hold stdout/stderr open.
      awaitExit();
    });
    child.on("close", (code, exitSignal) => {
      closed = true;
      if (!ipcOpen && grace !== undefined) {
        clearTimeout(grace);
        grace = undefined;
      }
      signal.removeEventListener("abort", abort);
      void (killing ?? Promise.resolve()).then(async () => {
        await ipcDrained;
        if (grace !== undefined) {
          clearTimeout(grace);
          grace = undefined;
        }
        await diagnostics;
        if (failure !== undefined) reject(new Error(`${failure.message}${stderr ? `\n${stderr}` : ""}`, { cause: failure }));
        else if (!completed) {
          const exitDetail = exitSignal ?? `code ${String(code)}`;
          reject(new Error(`HTML renderer process exited before completion (${exitDetail})${stderr ? `\n${stderr}` : ""}`));
        } else resolve();
      });
    });
    child.send({ type: "start", input }, (error) => { if (error) { failure ??= error; void kill(); } });
    if (signal.aborted) abort();
  });
}
