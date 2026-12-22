import { execFile } from "node:child_process";
import fs from "node:fs";

export type ProcessStopResult = "sent" | "gone" | "denied";

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

/**
 * `processAlive` only asks whether the OS still knows the PID. Linux keeps a terminated process
 * as a zombie until its parent reaps it; that process still answers `kill(pid, 0)` but cannot do
 * work. Signal paths must keep `processAlive`, since a process group can outlive a zombie leader;
 * Worker liveness uses this stricter check.
 */
export function processRunnable(pid: number): boolean {
  if (!processAlive(pid)) return false;
  if (process.platform !== "linux") return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The state follows the parenthesized command name, which may itself contain spaces or ")".
    const state = stat.charAt(stat.lastIndexOf(")") + 2);
    return state !== "Z" && state !== "X" && state !== "x";
  } catch (error) {
    // A missing entry means the process vanished between checks. Any other read failure must not
    // turn a live Worker into a stopped one, since that would start a second Worker.
    const code = errorCode(error);
    return code !== "ENOENT" && code !== "ESRCH";
  }
}

function signal(pid: number, force: boolean): ProcessStopResult {
  if (!processAlive(pid)) return "gone";
  const name = force ? "SIGKILL" : "SIGTERM";
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, name);
      return "sent";
    } catch (error) {
      if (errorCode(error) === "EPERM") {
        if (target < 0) continue;
        return "denied";
      }
      if (errorCode(error) !== "ESRCH") throw error;
    }
  }
  return "gone";
}

/**
 * Windows has no SIGTERM, and a process without a message loop — every Node child Hypit starts —
 * answers a courteous taskkill with "can only be terminated forcefully". The caller asked for the
 * tree to stop, so a refused courteous call escalates to /F rather than being reported as a failure.
 * Escalating on any refusal rather than on that sentence keeps this working on a localized Windows.
 */
function taskkill(pid: number, force: boolean): Promise<ProcessStopResult> {
  if (!processAlive(pid)) return Promise.resolve("gone");
  return new Promise((resolve, reject) => {
    execFile("taskkill", ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])], {
      shell: false,
      windowsHide: true,
      timeout: 15_000,
    }, (error) => {
      if (error === null) resolve("sent");
      else if (!processAlive(pid)) resolve("sent");
      else if (errorCode(error) === "EACCES" || errorCode(error) === "EPERM") resolve("denied");
      else if (!force) resolve(taskkill(pid, true));
      else reject(new Error(`taskkill could not stop process tree ${pid}: ${error.message}`));
    });
  });
}

/** Stop the OS-owned process tree rooted at a process Hypit started. */
export async function stopProcessTree(pid: number, force = false): Promise<ProcessStopResult> {
  return process.platform === "win32" ? await taskkill(pid, force) : signal(pid, force);
}
