import { execFile, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const runFile = promisify(execFile);
const cleanupMilliseconds = 5_000;
const defaultGracefulStopMilliseconds = 2_000;
const postKillDrainMilliseconds = 1_000;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ESRCH";
}

/** Terminate one disposable local worker and every process it started. */
export async function terminateLocalProcessTree(pid: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Local process id is invalid.");
  if (process.platform === "win32") {
    try {
      await runFile("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: cleanupMilliseconds,
      });
    } catch (error) {
      try { process.kill(pid, 0); }
      catch (probeError) { if (missing(probeError)) return; }
      throw error;
    }
    return;
  }

  const descendants = [pid];
  for (let index = 0; index < descendants.length; index += 1) {
    const children = await runFile("pgrep", ["-P", String(descendants[index])], {
      timeout: cleanupMilliseconds,
    }).then(({ stdout }) => stdout.trim().split(/\s+/u).filter(Boolean).map(Number), (error) => {
      if ((error as { readonly code?: unknown }).code === 1) return [];
      throw error;
    });
    for (const child of children) if (!descendants.includes(child)) descendants.push(child);
  }

  for (const child of descendants.toReversed()) {
    for (const target of [-child, child]) {
      try { process.kill(target, "SIGKILL"); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH" && !(target < 0 && code === "EPERM")) throw error;
      }
    }
  }

  const deadline = Date.now() + cleanupMilliseconds;
  let remaining = descendants;
  while (remaining.length > 0) {
    remaining = remaining.filter((child) => {
      try { process.kill(child, 0); return true; }
      catch (error) { if (missing(error)) return false; throw error; }
    });
    if (remaining.length === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(`Local process ${remaining[0]} did not stop after SIGKILL.`);
    }
    await delay(20);
  }
}

const inFlightTerminations = new WeakMap<ChildProcess, Promise<void>>();

/**
 * Single cross-platform graceful-then-forced shutdown path for spawned local children (e.g. FFmpeg).
 * Sends `SIGTERM` first (immediate termination on Windows), waits up to `graceMs` for `exit`,
 * and escalates to `terminateLocalProcessTree()` (`taskkill /T /F` on Windows, tree `SIGKILL` on POSIX)
 * if the child does not exit in time. Safe to invoke multiple times concurrently for the same child.
 */
export async function terminateLocalChildGracefully(
  child: ChildProcess,
  graceMs = defaultGracefulStopMilliseconds,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const existing = inFlightTerminations.get(child);
  if (existing !== undefined) {
    await existing;
    return;
  }
  const task = (async () => {
    let exited = child.exitCode !== null || child.signalCode !== null;
    const exitWaiters = new Set<() => void>();
    const onExit = () => {
      exited = true;
      for (const wake of exitWaiters) wake();
      exitWaiters.clear();
    };
    child.once("exit", onExit);
    child.once("error", onExit);
    const waitUntilExited = (timeoutMs: number): Promise<boolean> => {
      if (exited || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        let done = false;
        const finishWait = (result: boolean) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          exitWaiters.delete(onWake);
          resolve(result);
        };
        const onWake = () => finishWait(true);
        const timer = setTimeout(() => finishWait(false), Math.max(0, timeoutMs));
        timer.unref();
        exitWaiters.add(onWake);
      });
    };
    try {
      try {
        child.kill("SIGTERM");
      } catch {
        /* Child may already have exited between the status check and kill(). */
      }
      if (exited || child.exitCode !== null || child.signalCode !== null) return;
      const exitedCleanly = await waitUntilExited(graceMs);
      if (!exitedCleanly && !exited && child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        await terminateLocalProcessTree(child.pid).catch(() => undefined);
        await waitUntilExited(postKillDrainMilliseconds);
      }
    } finally {
      child.off("exit", onExit);
      child.off("error", onExit);
      exitWaiters.clear();
    }
  })().finally(() => {
    inFlightTerminations.delete(child);
  });
  inFlightTerminations.set(child, task);
  await task;
}
