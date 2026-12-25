import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  defaultMediaSelection,
  interpretMedia,
  selectMediaStreams,
  verifyMediaInterpretation,
  type MediaInspection,
  type MediaInterpretation,
} from "../../../index.js";

export type ProjectMediaInspector = (
  path: string,
  mediaType: string,
  signal?: AbortSignal,
) => Promise<MediaInspection>;

const probeCacheFormat = "hypit.media-probe-cache.v1" as const;
const probeCacheSchemaVersion = 1 as const;
const maxConcurrentProbes = 4;

type CachedProbeEntry = {
  readonly fileVersion: string;
  readonly mediaType: string;
  readonly interpretation: MediaInterpretation;
};

type ProbeCacheDiskDocument = {
  readonly format: typeof probeCacheFormat;
  readonly schemaVersion: typeof probeCacheSchemaVersion;
  readonly entries: Record<string, CachedProbeEntry>;
};

export class ProjectMediaProbeCache {
  readonly #cacheFile: string;
  readonly #inspect: ProjectMediaInspector | undefined;
  readonly #entries = new Map<string, CachedProbeEntry>();
  readonly #inFlight = new Map<string, Promise<MediaInterpretation>>();
  readonly #waiters: Array<() => void> = [];
  #activeProbes = 0;
  #loaded = false;
  #loading: Promise<void> | undefined;
  #dirty = false;
  #flushing: Promise<void> = Promise.resolve();

  constructor(projectRoot: string, inspect: ProjectMediaInspector | undefined) {
    this.#cacheFile = join(projectRoot, ".hypit", "cache", "assets", "probe.json");
    this.#inspect = inspect;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    if (this.#loading !== undefined) {
      await this.#loading;
      return;
    }
    this.#loading = (async () => {
      try {
        const raw = JSON.parse(await readFile(this.#cacheFile, "utf8")) as Partial<ProbeCacheDiskDocument>;
        if (
          raw !== null
          && typeof raw === "object"
          && raw.format === probeCacheFormat
          && raw.schemaVersion === probeCacheSchemaVersion
          && raw.entries !== null
          && typeof raw.entries === "object"
          && !Array.isArray(raw.entries)
        ) {
          for (const [relPath, entry] of Object.entries(raw.entries)) {
            if (
              entry !== null
              && typeof entry === "object"
              && typeof entry.fileVersion === "string"
              && typeof entry.mediaType === "string"
              && entry.interpretation !== undefined
            ) {
              try {
                verifyMediaInterpretation(entry.interpretation);
                this.#entries.set(relPath, {
                  fileVersion: entry.fileVersion,
                  mediaType: entry.mediaType,
                  interpretation: structuredClone(entry.interpretation),
                });
              } catch {
                // Skip invalid or stale cached probe entry; it will rebuild on demand.
              }
            }
          }
        }
      } catch {
        // Missing or unreadable probe cache is rebuilt lazily.
      } finally {
        this.#loaded = true;
      }
    })();
    try {
      await this.#loading;
    } finally {
      this.#loading = undefined;
    }
  }

  async #acquireSlot(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#activeProbes < maxConcurrentProbes) {
      this.#activeProbes += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        this.#activeProbes += 1;
        resolve();
      };
      const onAbort = () => {
        const idx = this.#waiters.indexOf(wake);
        if (idx >= 0) this.#waiters.splice(idx, 1);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      this.#waiters.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #releaseSlot(): void {
    this.#activeProbes = Math.max(0, this.#activeProbes - 1);
    const next = this.#waiters.shift();
    if (next !== undefined) next();
  }

  async probe(
    relPath: string,
    address: string,
    mediaType: string,
    fileVersion: string,
    signal?: AbortSignal,
  ): Promise<MediaInterpretation> {
    await this.#ensureLoaded();
    const cached = this.#entries.get(relPath);
    if (cached !== undefined && cached.fileVersion === fileVersion && cached.mediaType === mediaType) {
      return structuredClone(cached.interpretation);
    }

    const key = `${relPath}\u0000${fileVersion}\u0000${mediaType}`;
    const existing = this.#inFlight.get(key);
    if (existing !== undefined) {
      return structuredClone(await existing);
    }

    const inspect = this.#inspect;
    if (inspect === undefined) {
      throw new Error(`Media Executor is unavailable to probe ${relPath}.`);
    }

    const task = (async (): Promise<MediaInterpretation> => {
      await this.#acquireSlot(signal);
      try {
        const inspection = await inspect(address, mediaType, signal);
        const selection = selectMediaStreams(inspection, defaultMediaSelection(inspection, mediaType));
        const interpretation = interpretMedia({ mediaType, inspection, selection });
        this.#entries.set(relPath, {
          fileVersion,
          mediaType,
          interpretation: structuredClone(interpretation),
        });
        this.#dirty = true;
        return interpretation;
      } finally {
        this.#releaseSlot();
      }
    })().finally(() => {
      if (this.#inFlight.get(key) === task) this.#inFlight.delete(key);
    });

    this.#inFlight.set(key, task);
    return structuredClone(await task);
  }

  async record(
    relPath: string,
    fileVersion: string,
    mediaType: string,
    interpretation: MediaInterpretation,
  ): Promise<void> {
    await this.#ensureLoaded();
    verifyMediaInterpretation(interpretation);
    this.#entries.set(relPath, {
      fileVersion,
      mediaType,
      interpretation: structuredClone(interpretation),
    });
    this.#dirty = true;
  }

  async rewritePaths(rewrites: ReadonlyMap<string, string>): Promise<void> {
    await this.#ensureLoaded();
    if (rewrites.size === 0) return;
    const snapshot = new Map<string, CachedProbeEntry>();
    for (const [oldPath] of rewrites) {
      const entry = this.#entries.get(oldPath);
      if (entry !== undefined) {
        snapshot.set(oldPath, entry);
        this.#entries.delete(oldPath);
        this.#dirty = true;
      }
    }
    for (const [oldPath, entry] of snapshot) {
      const nextPath = rewrites.get(oldPath);
      if (nextPath !== undefined) {
        this.#entries.set(nextPath, entry);
      }
    }
  }

  async deletePaths(paths: Iterable<string>): Promise<void> {
    await this.#ensureLoaded();
    for (const relPath of paths) {
      if (this.#entries.delete(relPath)) this.#dirty = true;
    }
  }

  async prune(activePaths: ReadonlySet<string>): Promise<void> {
    await this.#ensureLoaded();
    for (const key of [...this.#entries.keys()]) {
      if (!activePaths.has(key)) {
        this.#entries.delete(key);
        this.#dirty = true;
      }
    }
  }

  async flush(): Promise<void> {
    if (!this.#dirty) return;
    this.#dirty = false;
    const entries: Record<string, CachedProbeEntry> = {};
    for (const key of [...this.#entries.keys()].sort((a, b) => a.localeCompare(b))) {
      entries[key] = this.#entries.get(key)!;
    }
    const payload = JSON.stringify({
      format: probeCacheFormat,
      schemaVersion: probeCacheSchemaVersion,
      entries,
    } satisfies ProbeCacheDiskDocument);
    const write = this.#flushing.then(async () => {
      const dir = dirname(this.#cacheFile);
      await mkdir(dir, { recursive: true });
      const temp = join(dir, `.probe.${randomUUID()}.tmp`);
      try {
        await writeFile(temp, payload, "utf8");
        await rename(temp, this.#cacheFile);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    });
    this.#flushing = write.catch(() => undefined);
    await write.catch(() => undefined);
  }
}
