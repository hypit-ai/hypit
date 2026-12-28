import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  parseManagedCredentialFile,
  type ManagedCredentialFileV1,
} from "@hypit/application/bridge";
import { HypitError } from "@hypit/project";
import {
  hypiHubBaseUrl,
  type HypiHubCredentialSource,
} from "@hypit/hypihub";

export type ManagedHypiHubCredentialSource = HypiHubCredentialSource & {
  readonly filePath: string;
  readSnapshot(force?: boolean): Promise<ManagedCredentialFileV1 | undefined>;
  observeSnapshot(): ManagedCredentialFileV1 | undefined;
  subscribe(listener: () => void): () => void;
  close(): void;
};

type CachedSnapshot = {
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
  readonly snapshot: ManagedCredentialFileV1;
};

/**
 * Single file-backed `HypiHubCredentialSource` for host-managed rotating credentials (`HYPIT_CREDENTIAL_FILE`).
 * Shared by both ApplicationHost's AccountController (`mode: "managed"`) and embedded HypiHub Execution,
 * automatically re-reading on atomic file replacement or `401 invalid_token` challenges.
 */
export function openManagedHypiHubCredentialSource(
  rawFilePath: string,
  options: { readonly fallbackOrigin?: string } = {},
): ManagedHypiHubCredentialSource {
  const filePath = resolve(rawFilePath);
  const parentDir = dirname(filePath);
  const targetName = basename(filePath);
  const id = `managed-credential:${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`;
  let currentOrigin = hypiHubBaseUrl(options.fallbackOrigin ?? "https://hypit.ai").origin;
  let cached: CachedSnapshot | undefined;
  const listeners = new Set<() => void>();
  let watcher: FSWatcher | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function stopWatcher(): void {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (watcher !== undefined) {
      try { watcher.close(); } catch { /* ignore watcher close errors */ }
      watcher = undefined;
    }
  }

  function ensureWatcher(): void {
    if (closed || watcher !== undefined || listeners.size === 0) return;
    try {
      watcher = watch(parentDir, (_eventType, filename) => {
        if (closed) return;
        if (typeof filename === "string" && filename.length > 0 && filename !== targetName) return;
        if (debounceTimer !== undefined) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = undefined;
          if (closed) return;
          for (const listener of [...listeners]) {
            try { listener(); } catch { /* Listeners cannot veto credential notifications. */ }
          }
        }, 100);
        debounceTimer.unref?.();
      });
      watcher.on("error", () => {
        stopWatcher();
      });
      watcher.unref?.();
    } catch {
      // Parent directory may not exist yet or watch may be unavailable on this platform.
    }
  }

  async function readOnce(): Promise<CachedSnapshot | undefined> {
    let info;
    try {
      info = await stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        cached = undefined;
        return undefined;
      }
      throw error;
    }
    if (!info.isFile()) {
      cached = undefined;
      return undefined;
    }
    const rawText = await readFile(filePath, "utf8");
    const parsedJson = JSON.parse(rawText) as unknown;
    const snapshot = parseManagedCredentialFile(parsedJson);
    if (snapshot === undefined) {
      return undefined;
    }
    const origin = hypiHubBaseUrl(snapshot.baseUrl).origin;
    currentOrigin = origin;
    const next: CachedSnapshot = {
      mtimeMs: info.mtimeMs,
      size: info.size,
      ino: info.ino,
      snapshot,
    };
    cached = next;
    return next;
  }

  async function readSnapshot(force = false): Promise<ManagedCredentialFileV1 | undefined> {
    if (!force && cached !== undefined) {
      try {
        const info = await stat(filePath);
        if (
          info.isFile()
          && info.mtimeMs === cached.mtimeMs
          && info.size === cached.size
          && info.ino === cached.ino
        ) {
          return cached.snapshot;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          cached = undefined;
          return undefined;
        }
      }
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const loaded = await readOnce();
        if (loaded !== undefined) return loaded.snapshot;
        if (attempt === 0) {
          await delay(25);
          continue;
        }
        return undefined;
      } catch {
        if (attempt === 0) {
          await delay(25);
          continue;
        }
        cached = undefined;
        return undefined;
      }
    }
    return undefined;
  }

  return {
    id,
    filePath,
    get origin() {
      return currentOrigin;
    },
    observeSnapshot: () => cached?.snapshot,
    readSnapshot,
    subscribe(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      ensureWatcher();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stopWatcher();
      };
    },
    close() {
      closed = true;
      listeners.clear();
      stopWatcher();
    },
    async accessToken(rejectedToken?: string): Promise<string> {
      const snapshot = await readSnapshot(rejectedToken !== undefined);
      if (snapshot === undefined) {
        throw new HypitError(
          "unauthorized",
          "managed-credential-unavailable",
          "Managed HypiHub credential file is missing or invalid.",
        );
      }
      if (rejectedToken !== undefined && snapshot.apiKey === rejectedToken) {
        throw new HypitError(
          "unauthorized",
          "managed-credential-rejected",
          "Managed HypiHub credential was rejected by the upstream service.",
        );
      }
      return snapshot.apiKey;
    },
    async inspectAccess() {
      const snapshot = await readSnapshot(false);
      if (snapshot === undefined) return { status: "disconnected" as const };
      return { status: "connected" as const, token: snapshot.apiKey };
    },
  };
}
