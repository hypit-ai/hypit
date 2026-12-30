import { spawn, type ChildProcess } from "node:child_process";
import { setPriority } from "node:os";
import type { BackgroundPause } from "../hardware-gate.js";
import { terminateLocalChildGracefully } from "../process-tree.js";
import { mediaProcessEnv } from "./process-env.js";

type ProcessInput = Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
type ProcessOutput = { readonly stdout: Buffer; readonly stderr: string };

const BACKGROUND_PRIORITY = 10;

/**
 * Lower one background child's priority and stop it while the host is busy. Windows has no signal that
 * stops a process, so there the lower priority alone keeps it out of the way.
 */
function followBackgroundPause(child: ChildProcess, pause: BackgroundPause, onChange: (paused: boolean) => void): () => void {
  if (child.pid !== undefined) {
    try { setPriority(child.pid, BACKGROUND_PRIORITY); } catch { /* The child already exited. */ }
  }
  if (process.platform === "win32") return () => {};
  const apply = (paused: boolean): void => {
    child.kill(paused ? "SIGSTOP" : "SIGCONT");
    onChange(paused);
  };
  const unsubscribe = pause.subscribe(apply);
  if (pause.paused) apply(true);
  return () => {
    unsubscribe();
    // A stopped child cannot act on SIGTERM.
    if (pause.paused) child.kill("SIGCONT");
  };
}

function run(
  executable: string,
  args: readonly string[],
  input: ProcessInput | undefined,
  timeoutMs: number,
  onStderrLine?: (line: string) => void,
  maxStdoutBytes = Number.POSITIVE_INFINITY,
  environment?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  pause?: BackgroundPause,
): Promise<ProcessOutput> {
  signal?.throwIfAborted();
  return new Promise((resolveRun, reject) => {
    const child = spawn(executable, [...args], {
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(environment === undefined ? {} : { env: environment }),
    });
    const out: Buffer[] = [];
    let stdoutBytes = 0;
    let err = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unfollowPause: (() => void) | undefined;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unfollowPause?.();
      signal?.removeEventListener("abort", abort);
      if (error === undefined) resolveRun({ stdout: Buffer.concat(out), stderr: err });
      else reject(error);
    };
    const terminateAndFinish = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unfollowPause?.();
      signal?.removeEventListener("abort", abort);
      child.stdin?.destroy();
      void terminateLocalChildGracefully(child).catch(() => undefined).then(() => reject(error));
    };
    const abort = (): void => {
      terminateAndFinish(signal?.reason instanceof Error ? signal.reason : new Error("Media process was aborted."));
    };
    // Time spent paused does not count towards the timeout.
    let remainingMs = timeoutMs;
    let runningSince = Date.now();
    const armTimeout = (): void => {
      runningSince = Date.now();
      timer = setTimeout(() => {
        terminateAndFinish(new Error(`${executable} timed out after ${timeoutMs} ms`));
      }, remainingMs);
    };
    armTimeout();
    if (pause !== undefined) {
      unfollowPause = followBackgroundPause(child, pause, (paused) => {
        clearTimeout(timer);
        if (paused) remainingMs = Math.max(1, remainingMs - (Date.now() - runningSince));
        else armTimeout();
      });
    }
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxStdoutBytes) {
        terminateAndFinish(new Error(`${executable} output exceeded the configured limit`));
        return;
      }
      out.push(chunk);
    });
    let pendingLine = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      err = `${err}${text}`.slice(-100_000);
      if (onStderrLine !== undefined) {
        const lines = `${pendingLine}${text}`.split(/\r?\n/u);
        pendingLine = lines.pop()!;
        for (const line of lines) onStderrLine(line);
      }
    });
    child.on("error", (error) => finish(new Error(`${executable} could not start: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(`${executable} exited with ${code}: ${err.trim()}`));
    });
    if (input !== undefined && child.stdin !== null) {
      const stdin = child.stdin;
      stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") terminateAndFinish(new Error(`${executable} input failed: ${error.message}`));
      });
      void (async () => {
        const chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array> = input instanceof Uint8Array ? [input] : input;
        for await (const chunk of chunks) {
          if (settled || stdin.destroyed) break;
          if (!stdin.write(chunk)) {
            await new Promise<void>((resolveDrain, rejectDrain) => {
              const cleanup = () => {
                stdin.off("drain", onDrain);
                stdin.off("close", onDrain);
                stdin.off("error", onErr);
              };
              const onDrain = () => { cleanup(); resolveDrain(); };
              const onErr = (err: Error) => { cleanup(); rejectDrain(err); };
              stdin.once("drain", onDrain);
              stdin.once("close", onDrain);
              stdin.once("error", onErr);
            });
          }
        }
        if (!settled && !stdin.destroyed) stdin.end();
      })().catch((error: unknown) => {
        if (!settled && !(error instanceof Error && "code" in error && error.code === "EPIPE")) {
          terminateAndFinish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }
  });
}

/** Shared bounded process boundary for execution and direct-file ports of local media. */
export async function runBoundedMediaProcess(options: {
  readonly executable: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly maxStdoutBytes: number;
  readonly sharedLibraryPath?: string;
  readonly signal?: AbortSignal;
  readonly onStderrLine?: (line: string) => void;
  /** Runs the process at background priority and stops it while the host is busy. */
  readonly pause?: BackgroundPause;
}): Promise<Uint8Array> {
  return (await run(options.executable, options.argv, undefined, options.timeoutMs, options.onStderrLine,
    options.maxStdoutBytes,
    mediaProcessEnv(options.sharedLibraryPath === undefined ? undefined : {
      LD_LIBRARY_PATH: options.sharedLibraryPath,
    }), options.signal, options.pause)).stdout;
}

/**
 * Stream a line-oriented tool response through a bounded parser. Total output may scale with media
 * duration, while retained memory is limited to one line and the caller's aggregate state.
 */
export function runMediaProcessLines(options: {
  readonly executable: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly maxLineBytes: number;
  readonly onLine: (line: string) => void;
  readonly sharedLibraryPath?: string;
  readonly signal?: AbortSignal;
}): Promise<void> {
  options.signal?.throwIfAborted();
  return new Promise((resolveRun, reject) => {
    const child = spawn(options.executable, [...options.argv], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: mediaProcessEnv(options.sharedLibraryPath === undefined ? undefined : {
        LD_LIBRARY_PATH: options.sharedLibraryPath,
      }),
    });
    let pending = Buffer.alloc(0);
    let err = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (error === undefined) resolveRun();
      else reject(error);
    };
    const terminateAndFinish = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      void terminateLocalChildGracefully(child).catch(() => undefined).then(() => reject(error));
    };
    const abort = (): void => {
      terminateAndFinish(options.signal?.reason instanceof Error
        ? options.signal.reason : new Error("Media process was aborted."));
    };
    const emit = (line: Buffer): boolean => {
      if (line.byteLength > options.maxLineBytes) {
        terminateAndFinish(new Error(`${options.executable} output line exceeded the configured limit`));
        return false;
      }
      try {
        options.onLine(line.toString("utf8").replace(/\r$/u, ""));
        return true;
      } catch (error) {
        terminateAndFinish(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
    };
    timer = setTimeout(() => {
      terminateAndFinish(new Error(`${options.executable} timed out after ${options.timeoutMs} ms`));
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      let bytes = pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]);
      let newline = bytes.indexOf(0x0a);
      while (newline >= 0) {
        if (!emit(bytes.subarray(0, newline))) return;
        bytes = bytes.subarray(newline + 1);
        newline = bytes.indexOf(0x0a);
      }
      pending = Buffer.from(bytes);
      if (pending.byteLength > options.maxLineBytes) {
        terminateAndFinish(new Error(`${options.executable} output line exceeded the configured limit`));
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err = `${err}${chunk.toString("utf8")}`.slice(-100_000);
    });
    child.on("error", (error) => finish(new Error(`${options.executable} could not start: ${error.message}`)));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error(`${options.executable} exited with ${code}: ${err.trim()}`));
        return;
      }
      if (pending.byteLength > 0 && !emit(pending)) return;
      finish();
    });
  });
}
