import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  parseManagedCredentialFile,
  type ManagedCredentialFileV1,
} from "@hypit/application/bridge";
import { HypitError } from "@hypit/project";
import {
  hypiHubBaseUrl,
  type HypiHubCredentialSource,
} from "@hypit/provider-hypihub";

export type ManagedHypiHubCredentialSource = HypiHubCredentialSource & {
  readonly filePath: string;
  readSnapshot(force?: boolean): Promise<ManagedCredentialFileV1 | undefined>;
  observeSnapshot(): ManagedCredentialFileV1 | undefined;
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
  const id = `managed-credential:${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`;
  let currentOrigin = hypiHubBaseUrl(options.fallbackOrigin ?? "https://hypit.ai").origin;
  let cached: CachedSnapshot | undefined;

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
