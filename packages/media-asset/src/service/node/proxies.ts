import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  mediaProxyNeeded, mediaProxySupported, resolveMedia, verifyMediaInterpretation, verifyMediaProxyProfile,
  type MediaInterpretation, type MediaProxyProfile, type ResolvedMedia,
} from "@hypit/media";
import type { MediaAssetReference } from "../../index.js";
import { compareExactTemporalValues, exactTemporalZero } from "@hypit/temporal/algebra";
import type {
  ProjectMediaProxyExecutor, ProjectMediaProxyObservation, ProjectMediaProxyOptions, ProjectMediaProxies,
  ProjectMediaProxyResolution,
} from "../proxies.js";
import type { ProjectMediaService } from "../service.js";
import type { ProjectMediaFiles } from "../types.js";

type SourceIdentity = {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtime: string;
  readonly ctime: string;
};

type ProxyRecord = {
  readonly profile: MediaProxyProfile;
  readonly source: SourceIdentity;
  readonly interpretation: MediaInterpretation;
};

type ProxyAction = {
  readonly key: string;
  readonly controller: AbortController;
  state: ProjectMediaProxyObservation;
  task?: Promise<void>;
};

const defaultBudgetBytes = 2 * 1024 * 1024 * 1024;

async function sourceIdentity(address: string): Promise<SourceIdentity> {
  const information = await stat(address, { bigint: true });
  if (!information.isFile()) throw new Error(`Proxy source ${address} is not a regular file.`);
  return {
    dev: String(information.dev),
    ino: String(information.ino),
    size: String(information.size),
    mtime: String(information.mtimeNs),
    ctime: String(information.ctimeNs),
  };
}

/** A proxy keeps the accepted media domain; otherwise frames would be sampled at the wrong times. */
function sameDomain(source: MediaInterpretation, proxy: MediaInterpretation): boolean {
  const accepted = source.domain?.duration;
  const derived = proxy.domain?.duration;
  if (accepted === undefined || derived === undefined) return accepted === derived;
  return compareExactTemporalValues(accepted, derived) === 0;
}

function sameProfile(left: MediaProxyProfile, right: MediaProxyProfile): boolean {
  return left.id === right.id && left.maxWidth === right.maxWidth && left.maxHeight === right.maxHeight;
}

/** Rebuildable preview proxies owned by one open Project Media Service. */
export class NodeProjectMediaProxies implements ProjectMediaProxies {
  readonly #actions = new Map<string, ProxyAction>();
  readonly #listeners = new Set<(change: {
    readonly reference: MediaAssetReference;
    readonly profile: MediaProxyProfile;
  }) => void>();
  readonly #directory: string;
  readonly #executor: ProjectMediaProxyExecutor;
  readonly #budget: number;
  readonly #work = new Set<Promise<void>>();
  #closed = false;
  #lastWritten: string | undefined;

  constructor(private readonly service: ProjectMediaService, options: ProjectMediaProxyOptions) {
    this.#directory = options.directory;
    this.#executor = options.executor;
    this.#budget = options.budgetBytes ?? defaultBudgetBytes;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Project Media proxies are closed.");
  }

  #key(reference: MediaAssetReference, profile: MediaProxyProfile): string {
    return `${reference.path}\u0000${profile.id}`;
  }

  #assetDirectory(reference: MediaAssetReference, profile: MediaProxyProfile): string {
    const segments = reference.path.split("/").map(segment => encodeURIComponent(segment));
    return join(this.#directory, ...segments.slice(0, -1), `${segments.at(-1)!}.${profile.id}`);
  }

  async #readRecord(reference: MediaAssetReference, profile: MediaProxyProfile, source: ResolvedMedia): Promise<
    { readonly address: string; readonly interpretation: MediaInterpretation } | undefined> {
    const directory = this.#assetDirectory(reference, profile);
    const address = join(directory, "proxy.mp4");
    try {
      const information = await stat(address);
      if (!information.isFile() || information.size === 0) return undefined;
      const record = JSON.parse(await readFile(join(directory, "proxy.json"), "utf8")) as Partial<ProxyRecord>;
      if (record.profile === undefined || !sameProfile(record.profile, profile)) return undefined;
      if (JSON.stringify(record.source) !== JSON.stringify(await sourceIdentity(source.resource.address))) return undefined;
      const interpretation = record.interpretation;
      verifyMediaInterpretation(interpretation);
      if (!sameDomain(source.interpretation, interpretation)) return undefined;
      return { address, interpretation };
    } catch {
      return undefined;
    }
  }

  #unsupported(source: ResolvedMedia): string | undefined {
    const picture = source.interpretation.picture;
    if (picture === undefined || picture.kind !== "signal") return undefined;
    if (!mediaProxySupported(source.interpretation)) return "Accepted Media carries alpha; an opaque proxy would change the picture.";
    if (compareExactTemporalValues(picture.presentationStart, exactTemporalZero()) !== 0) {
      return "Accepted Media does not start at its own clock origin; a re-encoded proxy would shift its frames.";
    }
    return undefined;
  }


  #start(reference: MediaAssetReference, profile: MediaProxyProfile, files: ProjectMediaFiles | undefined): void {
    const key = this.#key(reference, profile);
    if (this.#actions.has(key)) return;
    const action: ProxyAction = { key, controller: new AbortController(), state: { state: "queued", progress: 0 } };
    this.#actions.set(key, action);
    const task = this.#generate(action, reference, profile, files).catch(error => {
      action.state = { state: "failed", diagnostic: error instanceof Error ? error.message : String(error) };
    }).finally(() => {
      this.#work.delete(task);
    });
    action.task = task;
    this.#work.add(task);
  }

  async #generate(action: ProxyAction, reference: MediaAssetReference, profile: MediaProxyProfile,
    files: ProjectMediaFiles | undefined): Promise<void> {
    const source = await this.service.resolveMedia(reference, files);
    action.state = { state: "running", progress: 0 };
    const directory = this.#assetDirectory(reference, profile);
    await mkdir(directory, { recursive: true });
    const address = join(directory, "proxy.mp4");
    const temporary = join(directory, `.${randomUUID()}.mp4`);
    try {
      const interpretation = await this.#executor.generate({
        media: source, profile, address: temporary, signal: action.controller.signal,
      });
      const picture = interpretation.picture;
      if (picture === undefined || picture.kind !== "signal" || !mediaProxySupported(interpretation)) {
        throw new Error(`Proxy for ${reference.path} at ${profile.id} has no opaque moving picture.`);
      }
      if (!sameDomain(source.interpretation, interpretation)) {
        throw new Error(`Proxy for ${reference.path} at ${profile.id} changed the accepted media domain.`);
      }
      action.controller.signal.throwIfAborted();
      await rename(temporary, address);
      this.#lastWritten = address;
      const record: ProxyRecord = { profile: { ...profile }, source: await sourceIdentity(source.resource.address), interpretation };
      const recordAddress = join(directory, "proxy.json");
      const recordTemporary = `${recordAddress}.${randomUUID()}.tmp`;
      await writeFile(recordTemporary, JSON.stringify(record));
      await rename(recordTemporary, recordAddress);
      action.state = { state: "ready", media: resolveMedia({ address, mediaType: "video/mp4" }, interpretation) };
      for (const listener of this.#listeners) listener({ reference, profile });
      void this.#evict().catch(() => undefined);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  async #evict(): Promise<void> {
    const entries: { path: string; size: number; at: number }[] = [];
    const walk = async (directory: string): Promise<void> => {
      const children = await readdir(directory, { withFileTypes: true });
      for (const child of children) {
        const path = join(directory, child.name);
        if (child.isDirectory()) await walk(path);
        else if (child.isFile() && (child.name === "proxy.mp4" || child.name === "proxy.json")) {
          const information = await stat(path);
          entries.push({ path, size: information.size, at: information.mtimeMs });
        }
      }
    };
    await walk(this.#directory).catch(() => undefined);
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    entries.sort((left, right) => left.at - right.at);
    for (const entry of entries) {
      if (total <= this.#budget) break;
      if (entry.path === this.#lastWritten) continue;
      await rm(entry.path, { force: true }).catch(() => undefined);
      if (entry.path.endsWith("proxy.mp4")) {
        await rm(join(dirname(entry.path), "proxy.json"), { force: true }).catch(() => undefined);
      }
      total -= entry.size;
    }
  }

  async resolve(reference: MediaAssetReference, profile: MediaProxyProfile, files?: ProjectMediaFiles): Promise<ProjectMediaProxyResolution> {
    this.#assertOpen();
    verifyMediaProxyProfile(profile);
    const source = await this.service.resolveMedia(reference, files);
    const record = await this.#readRecord(reference, profile, source);
    if (record !== undefined) {
      const media = resolveMedia({ address: record.address, mediaType: "video/mp4" }, record.interpretation);
      const action = this.#actions.get(this.#key(reference, profile));
      if (action !== undefined) action.state = { state: "ready", media };
      return { state: "proxy", media };
    }
    const picture = source.interpretation.picture;
    if (picture === undefined || picture.kind !== "signal") {
      this.#actions.set(this.#key(reference, profile), {
        key: this.#key(reference, profile), controller: new AbortController(), state: { state: "not-applicable" },
      });
      return { state: "source", media: source, reason: "not-needed" };
    }
    const unsupported = this.#unsupported(source);
    if (unsupported !== undefined) {
      this.#actions.set(this.#key(reference, profile), {
        key: this.#key(reference, profile), controller: new AbortController(),
        state: { state: "not-applicable", diagnostic: unsupported },
      });
      return { state: "source", media: source, reason: "unsupported", diagnostic: unsupported };
    }
    if (!mediaProxyNeeded(source.interpretation, profile)) {
      this.#actions.set(this.#key(reference, profile), {
        key: this.#key(reference, profile), controller: new AbortController(), state: { state: "not-applicable" },
      });
      return { state: "source", media: source, reason: "not-needed" };
    }
    const action = this.#actions.get(this.#key(reference, profile));
    if (action !== undefined) {
      if (action.state.state === "queued" || action.state.state === "running") {
        return { state: "source", media: source, reason: "generating" };
      }
      if (action.state.state === "failed") {
        return { state: "source", media: source, reason: "failed", diagnostic: action.state.diagnostic };
      }
      // A ready or not-applicable observation cannot outlive its cache file or source identity.
      this.#actions.delete(action.key);
    }
    this.#start(reference, profile, files);
    return { state: "source", media: source, reason: "generating" };
  }

  observe(reference: MediaAssetReference, profile: MediaProxyProfile): ProjectMediaProxyObservation {
    this.#assertOpen();
    verifyMediaProxyProfile(profile);
    return structuredClone(this.#actions.get(this.#key(reference, profile))?.state ?? { state: "absent" });
  }

  subscribe(listener: (change: {
    readonly reference: MediaAssetReference;
    readonly profile: MediaProxyProfile;
  }) => void): () => void {
    this.#assertOpen();
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    for (const action of this.#actions.values()) action.controller.abort();
    await Promise.allSettled([...this.#work]);
    await this.#executor.close();
  }
}
