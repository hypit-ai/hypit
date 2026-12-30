import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Name of a file or folder that exists only while something is being put in place. */
export function stagedPath(target: string, kind: string): string {
  return join(dirname(target), `.${basename(target)}.${kind}.${randomUUID()}.tmp`);
}

/** Windows denies the rename of something new for a moment while a virus scanner or another program reads it. */
async function renameWhenFree(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (process.platform !== "win32" || attempt === 5 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      await delay(20 * (attempt + 1));
    }
  }
}

/** Puts `next` at `target`. What was there is deleted afterwards, and comes back when this fails. */
export async function replacePath(next: string, target: string): Promise<void> {
  const previous = stagedPath(target, "prev");
  const replaced = existsSync(target);
  if (replaced) await renameWhenFree(target, previous);
  try {
    await renameWhenFree(next, target);
  } catch (error) {
    if (replaced) await renameWhenFree(previous, target).catch(() => undefined);
    throw error;
  }
  if (replaced) await rm(previous, { recursive: true, force: true }).catch(() => undefined);
}

const abandonedAfterMs = 24 * 60 * 60_000;

/**
 * Cleans up after a process that ended while it was putting something in place. What `replacePath` had moved aside
 * goes back when nothing took its place, and is deleted otherwise. Other files are deleted when nobody has touched
 * them for a day, because another process may still be writing them.
 */
export async function recoverStaged(directory: string): Promise<void> {
  for (const name of await readdir(directory).catch(() => [])) {
    const [, target, kind] = /^\.(.+)\.([a-z]+)\.[0-9a-f-]{36}\.tmp$/u.exec(name) ?? [];
    if (target === undefined) continue;
    const path = join(directory, name);
    if (kind === "prev") {
      await (existsSync(join(directory, target)) ? rm(path, { recursive: true, force: true }) : rename(path, join(directory, target))).catch(() => undefined);
      continue;
    }
    const info = await stat(path).catch(() => undefined);
    if (info !== undefined && Date.now() - info.mtimeMs > abandonedAfterMs) await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}
