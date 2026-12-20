import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as pause } from "node:timers/promises";
import type { ExecutionResourceSource, InvocationAddress, Publication, PublicationResource } from "../index.js";
import { invocationId, readInvocation, readPublication, terminal, type InvocationRecord } from "./records.js";
import { errno, identity, object } from "./values.js";

async function readJson(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")) as unknown; }
  catch (error) { if (errno(error, "ENOENT")) return undefined; throw error; }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.part-${randomUUID()}`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await file.sync();
    } finally { await file.close(); }
    // A Windows reader or file scanner may transiently deny replacement.
    for (let attempt = 0; ; attempt += 1) {
      try { await rename(temporary, path); return; }
      catch (error) {
        if (process.platform !== "win32" || attempt === 5
          || !["EPERM", "EACCES", "EBUSY"].some(code => errno(error, code))) throw error;
        await pause(20 * (attempt + 1));
      }
    }
  } finally { await rm(temporary, { force: true }); }
}

export async function stageResource(
  directory: string, resourcePath: string, source: ExecutionResourceSource, signal: AbortSignal,
): Promise<PublicationResource> {
  const path = join(directory, resourcePath);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await pipeline(source.bytes, createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });
  const file = await open(path, "r+");
  try {
    const { size } = await file.stat();
    if (source.size !== undefined && source.size !== size) throw new Error("Execution resource size differs from its declaration.");
    await file.datasync();
    return { path: resourcePath, mediaType: source.mediaType, size };
  } finally { await file.close(); }
}

export function openStoredResource(
  directory: string,
  resource: PublicationResource,
  pin?: {
    readonly release: () => void;
    readonly acquire?: () => () => void;
  },
): ExecutionResourceSource {
  let initialPinActive = pin !== undefined;
  const releaseInitial = () => {
    if (!initialPinActive) return;
    initialPinActive = false;
    pin?.release();
  };
  return {
    mediaType: resource.mediaType,
    size: resource.size,
    ...(pin === undefined ? {} : { close: releaseInitial }),
    bytes: {
      async *[Symbol.asyncIterator]() {
        let done: (() => void) | undefined;
        if (pin !== undefined) {
          if (initialPinActive) {
            initialPinActive = false;
            done = pin.release;
          } else if (pin.acquire !== undefined) {
            done = pin.acquire();
          }
        }
        try {
          yield* createReadStream(join(directory, resource.path));
        } finally {
          done?.();
        }
      },
    },
  };
}

/** Called under the data root's writer lock. The marker moves with the deployment's records. */
export async function openEnvironmentIdentity(root: string): Promise<string> {
  const path = join(root, "environment.json");
  const saved = await readJson(path);
  if (saved !== undefined) {
    const marker = object(saved, "Execution Environment", ["format", "id"]);
    if (marker.format !== "hypit.execution-environment") throw new Error(`Invalid Execution Environment at ${root}.`);
    return identity(marker.id, "Execution Environment id");
  }
  const id = `env.${randomUUID()}`;
  await writeJson(path, { format: "hypit.execution-environment", id });
  return id;
}

export class InvocationStorage {
  readonly #dataRoot: string;
  readonly #spoolRoot: string;
  readonly #environment: string;

  constructor(dataRoot: string, spoolRoot: string, environment: string) {
    this.#dataRoot = dataRoot;
    this.#spoolRoot = spoolRoot;
    this.#environment = environment;
  }

  /** Control-plane checkpoint directory holding only KB-level `invocation.json`. */
  recordDirectory(id: string): string {
    return join(this.#dataRoot, "invocations", id);
  }

  /** Ephemeral Delivery Spool directory holding transient inputs, staging and unreleased publications. */
  spoolDirectory(id: string): string {
    return join(this.#spoolRoot, id);
  }

  async open(): Promise<InvocationRecord[]> {
    const recordsRoot = join(this.#dataRoot, "invocations");
    await mkdir(recordsRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.#spoolRoot, { recursive: true, mode: 0o700 });
    const records: InvocationRecord[] = [];
    const knownIds = new Set<string>();
    for (const entry of await readdir(recordsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".incoming-")) {
        await rm(join(recordsRoot, entry.name), { recursive: true, force: true });
        continue;
      }
      const id = invocationId(entry.name);
      const path = join(this.recordDirectory(id), "invocation.json");
      try {
        let record = readInvocation(await readJson(path), { environment: this.#environment, invocation: id });
        knownIds.add(id);
        if (terminal(record)) {
          if (record.phase === "failed" || record.phase === "cancelled"
            || record.handoff === "released" || record.handoff === "expired") {
            await this.removeSpool(id);
          } else {
            await this.clearWork(id);
            const published = await this.publication(record.address).catch(() => undefined);
            if (published === undefined) {
              record = readInvocation(
                { ...record, handoff: "expired", updatedAt: new Date().toISOString() },
                record.address,
              );
              await this.save(record);
              await this.removeSpool(id);
            } else if (record.handoff === undefined) {
              record = readInvocation({ ...record, handoff: "available" }, record.address);
              await this.save(record);
            }
          }
        } else if (record.phase === "running" || record.phase === "collecting" || record.phase === "received") {
          await this.clearInputs(id);
        }
        records.push(record);
      } catch (error) { throw new Error(`Cannot open Invocation record ${path}.`, { cause: error }); }
    }
    for (const entry of await readdir(this.#spoolRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".incoming-") || !knownIds.has(entry.name)) {
        await rm(join(this.#spoolRoot, entry.name), { recursive: true, force: true });
      }
    }
    return records;
  }

  async create(record: InvocationRecord, incomingSpoolDir: string): Promise<void> {
    const id = record.address.invocation;
    const hasInputs = Object.keys(record.inputs).length > 0;
    if (hasInputs) {
      await rename(incomingSpoolDir, this.spoolDirectory(id));
    } else {
      await rm(incomingSpoolDir, { recursive: true, force: true });
    }
    try {
      await mkdir(this.recordDirectory(id), { recursive: true, mode: 0o700 });
      await writeJson(join(this.recordDirectory(id), "invocation.json"), record);
    } catch (error) {
      await rm(this.spoolDirectory(id), { recursive: true, force: true }).catch(() => undefined);
      await rm(this.recordDirectory(id), { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async incoming(): Promise<string> {
    await mkdir(this.#spoolRoot, { recursive: true, mode: 0o700 });
    return await mkdtemp(join(this.#spoolRoot, ".incoming-"));
  }

  async save(record: InvocationRecord): Promise<void> {
    await writeJson(join(this.recordDirectory(record.address.invocation), "invocation.json"), record);
  }

  /** Remove staged input bytes once the Provider has accepted the submission and returned a receipt. */
  async clearInputs(id: string): Promise<void> {
    await rm(join(this.spoolDirectory(id), "inputs"), { recursive: true, force: true });
  }

  async clearWork(id: string): Promise<void> {
    const directory = this.spoolDirectory(id);
    await Promise.all([".collecting", "inputs"].map(path => rm(join(directory, path), { recursive: true, force: true })));
  }

  async publication(address: InvocationAddress): Promise<Publication | undefined> {
    const value = await readJson(join(this.spoolDirectory(address.invocation), "publication", "manifest.json"));
    return value === undefined ? undefined : readPublication(value, address);
  }

  async publish(publication: Publication): Promise<void> {
    const directory = this.spoolDirectory(publication.address.invocation);
    const root = join(directory, "publication");
    const files = join(root, "files");
    // A resumed commit may have already moved the stage into the Publication.
    if (await stat(files).then(() => false, (error: unknown) => {
      if (errno(error, "ENOENT")) return true;
      throw error;
    })) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await rename(join(directory, ".collecting", "files"), files);
    }
    await writeJson(join(root, "manifest.json"), publication);
  }

  /** Refresh LRU timestamp when a caller reads a Publication or one of its resources. */
  async touchSpool(id: string): Promise<void> {
    const now = new Date();
    const manifest = join(this.spoolDirectory(id), "publication", "manifest.json");
    try {
      await utimes(manifest, now, now);
    } catch {
      await utimes(this.spoolDirectory(id), now, now).catch(() => undefined);
    }
  }

  /** Measure total disk footprint and most recent access/modification time for one Delivery Spool directory. */
  async spoolUsage(id: string): Promise<{ readonly bytes: number; readonly lastAccessMs: number } | undefined> {
    const root = this.spoolDirectory(id);
    const rootInfo = await stat(root).catch(() => undefined);
    if (rootInfo === undefined || !rootInfo.isDirectory()) return undefined;
    let bytes = 0;
    let lastAccessMs = rootInfo.mtimeMs;
    const stack = [root];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const entryPath = join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(entryPath);
        } else if (entry.isFile()) {
          const info = await stat(entryPath).catch(() => undefined);
          if (info === undefined) continue;
          bytes += info.size;
          if (info.mtimeMs > lastAccessMs) lastAccessMs = info.mtimeMs;
        }
      }
    }
    return { bytes, lastAccessMs };
  }

  /** Remove all ephemeral Delivery Spool payloads for one Invocation. */
  async removeSpool(id: string): Promise<void> {
    await rm(this.spoolDirectory(id), { recursive: true, force: true });
  }

  /** Remove an expired control-plane tombstone directory after its idempotency window elapses. */
  async removeRecord(id: string): Promise<void> {
    await rm(this.recordDirectory(id), { recursive: true, force: true });
  }
}

/** SQLite holds a process-owned filesystem lock. Invocation and Publication facts live in their own files. */
export async function lockEnvironment(root: string): Promise<() => void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(join(root, ".writer.sqlite"));
  try { database.exec("BEGIN EXCLUSIVE"); }
  catch (error) {
    database.close();
    throw new Error(`Cannot acquire writer access to Execution Environment ${root}.`, { cause: error });
  }
  return () => database.close();
}
