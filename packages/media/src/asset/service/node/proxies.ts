import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  mediaProxyNeeded, mediaProxySupported, resolveMedia, verifyMediaInterpretation, verifyMediaProxyProfile,
  type MediaInterpretation, type MediaProxyProfile, type ResolvedMedia,
} from "../../../index.js";
import type { MediaAssetReference } from "../../index.js";
import { compareExactTemporalValues, exactTemporalZero } from "@hypit/temporal/algebra";
import type {
  ProjectMediaProxyExecutor, ProjectMediaProxyObservation, ProjectMediaProxyOptions, ProjectMediaProxies,
  ProjectMediaProxyResolution,
} from "../proxies.js";
import type { ProjectAssetService } from "../service.js";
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
  /** Fingerprint of the accepted source picture interpretation so `asset.reinterpret` invalidates stale proxies. */
  readonly sourceInterpretation?: string;
  readonly interpretation: MediaInterpretation;
};

function sourcePictureInterpretationKey(source: ResolvedMedia): string {
  const picture = source.interpretation.picture;
  return JSON.stringify(picture === undefined ? null : {
    streamIndex: picture.streamIndex,
    interpretation: picture.interpretation,
  });
}

type ProxyAction = {
  readonly key: string;
  readonly directory: string;
  readonly controller: AbortController;
  state: ProjectMediaProxyObservation;
  sourceIdentityKey?: string;
  task?: Promise<void>;
};

const defaultBudgetBytes = 2 * 1024 * 1024 * 1024;
const maxConcurrentProxyGenerations = 2;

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
  readonly #waiters: Array<() => void> = [];
  #activeGenerations = 0;
  #evictionChain: Promise<void> = Promise.resolve();
  #closed = false;
  #lastWrittenDirectory: string | undefined;

  constructor(private readonly service: ProjectAssetService, options: ProjectMediaProxyOptions) {
    this.#directory = options.directory;
    this.#executor = options.executor;
    this.#budget = options.budgetBytes ?? defaultBudgetBytes;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Project Media proxies are closed.");
  }

  #key(reference: MediaAssetReference, profile: MediaProxyProfile): string {
    return `${reference.path}\u0000${profile.id}\u0000${profile.maxWidth}x${profile.maxHeight}`;
  }

  #assetDirectory(reference: MediaAssetReference, profile: MediaProxyProfile): string {
    const segments = reference.path.split("/").map(segment => encodeURIComponent(segment));
    return join(this.#directory, ...segments.slice(0, -1), `${segments.at(-1)!}.${profile.id}`);
  }

  async #acquireGenerationSlot(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.#activeGenerations < maxConcurrentProxyGenerations) {
      this.#activeGenerations += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        this.#activeGenerations += 1;
        resolve();
      };
      const onAbort = () => {
        const index = this.#waiters.indexOf(wake);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      this.#waiters.push(wake);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  #releaseGenerationSlot(): void {
    this.#activeGenerations = Math.max(0, this.#activeGenerations - 1);
    const next = this.#waiters.shift();
    if (next !== undefined) next();
  }

  async #readRecord(reference: MediaAssetReference, profile: MediaProxyProfile, source: ResolvedMedia,
    currentIdentityKey?: string): Promise<
    { readonly address: string; readonly interpretation: MediaInterpretation } | undefined> {
    const directory = this.#assetDirectory(reference, profile);
    const address = join(directory, "proxy.mp4");
    try {
      const information = await stat(address);
      if (!information.isFile() || information.size === 0) return undefined;
      const record = JSON.parse(await readFile(join(directory, "proxy.json"), "utf8")) as Partial<ProxyRecord>;
      if (record.profile === undefined || !sameProfile(record.profile, profile)) return undefined;
      const expected = currentIdentityKey ?? JSON.stringify(await sourceIdentity(source.resource.address));
      if (JSON.stringify(record.source) !== expected) return undefined;
      if (record.sourceInterpretation !== sourcePictureInterpretationKey(source)) return undefined;
      const interpretation = record.interpretation;
      verifyMediaInterpretation(interpretation);
      if (!sameDomain(source.interpretation, interpretation)) return undefined;
      const now = new Date();
      void utimes(address, now, now).catch(() => undefined);
      return { address, interpretation };
    } catch {
      return undefined;
    }
  }

  #unsupported(source: ResolvedMedia): string | undefined {
    const picture = source.interpretation.picture;
    if (picture === undefined || picture.kind !== "signal") return undefined;
    if (!mediaProxySupported(source.interpretation)) {
      if (picture.interpretation.picture.alphaMode !== "opaque") {
        return "Accepted Media carries alpha; an opaque proxy would change the picture.";
      }
      return "Accepted Media color or bit depth is outside 8-bit BT.709 SDR; a proxy would alter its picture.";
    }
    if (compareExactTemporalValues(picture.presentationStart, exactTemporalZero()) !== 0) {
      return "Accepted Media does not start at its own clock origin; a re-encoded proxy would shift its frames.";
    }
    return undefined;
  }

  #start(reference: MediaAssetReference, profile: MediaProxyProfile, initialSourceIdentityKey?: string): void {
    const key = this.#key(reference, profile);
    if (this.#actions.has(key)) return;
    const directory = this.#assetDirectory(reference, profile);
    const action: ProxyAction = {
      key,
      directory,
      controller: new AbortController(),
      state: { state: "queued", progress: 0 },
      ...(initialSourceIdentityKey === undefined ? {} : { sourceIdentityKey: initialSourceIdentityKey }),
    };
    this.#actions.set(key, action);
    const task = this.#generate(action, reference, profile).catch(error => {
      action.state = { state: "failed", diagnostic: error instanceof Error ? error.message : String(error) };
    }).finally(() => {
      this.#work.delete(task);
    });
    action.task = task;
    this.#work.add(task);
  }

  async #generate(action: ProxyAction, reference: MediaAssetReference, profile: MediaProxyProfile): Promise<void> {
    await this.#acquireGenerationSlot(action.controller.signal);
    const directory = action.directory;
    const address = join(directory, "proxy.mp4");
    const temporary = join(directory, `.${randomUUID()}.mp4`);
    try {
      // Do not inherit a caller's ProjectFileReads tracker into background proxy generation.
      const source = await this.service.resolveMedia(reference);
      const beforeIdentity = await sourceIdentity(source.resource.address);
      const beforeIdentityKey = JSON.stringify(beforeIdentity);
      const beforeInterpKey = sourcePictureInterpretationKey(source);
      action.sourceIdentityKey = `${beforeIdentityKey}|${beforeInterpKey}`;
      action.state = { state: "running", progress: 0 };
      await mkdir(directory, { recursive: true });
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
      const afterIdentity = await sourceIdentity(source.resource.address);
      if (JSON.stringify(afterIdentity) !== beforeIdentityKey) {
        throw new Error(`Proxy source ${reference.path} changed during proxy generation.`);
      }
      await rename(temporary, address);
      this.#lastWrittenDirectory = directory;
      const record: ProxyRecord = {
        profile: { ...profile },
        source: beforeIdentity,
        sourceInterpretation: beforeInterpKey,
        interpretation,
      };
      const recordAddress = join(directory, "proxy.json");
      const recordTemporary = `${recordAddress}.${randomUUID()}.tmp`;
      await writeFile(recordTemporary, JSON.stringify(record));
      await rename(recordTemporary, recordAddress);
      action.state = { state: "ready", media: resolveMedia({ address, mediaType: "video/mp4" }, interpretation) };
      for (const listener of [...this.#listeners]) {
        try {
          listener({ reference, profile });
        } catch {
          // Listener failure must never roll back a ready proxy or skip eviction.
        }
      }
      this.#scheduleEvict();
    } finally {
      this.#releaseGenerationSlot();
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  #scheduleEvict(): void {
    this.#evictionChain = this.#evictionChain.then(() => this.#evict()).catch(() => undefined);
  }

  async #evict(): Promise<void> {
    const bundles = new Map<string, { directory: string; size: number; at: number }>();
    const walk = async (directory: string): Promise<void> => {
      const children = await readdir(directory, { withFileTypes: true });
      for (const child of children) {
        const path = join(directory, child.name);
        if (child.isDirectory()) await walk(path);
        else if (child.isFile() && (child.name === "proxy.mp4" || child.name === "proxy.json")) {
          const information = await stat(path);
          const existing = bundles.get(directory);
          if (existing === undefined) {
            bundles.set(directory, { directory, size: information.size, at: information.mtimeMs });
          } else {
            existing.size += information.size;
            if (child.name === "proxy.mp4" || information.mtimeMs > existing.at) existing.at = information.mtimeMs;
          }
        }
      }
    };
    await walk(this.#directory).catch(() => undefined);
    const entries = [...bundles.values()].sort((left, right) => left.at - right.at);
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries) {
      if (total <= this.#budget) break;
      if (entry.directory === this.#lastWrittenDirectory) continue;
      await rm(join(entry.directory, "proxy.mp4"), { force: true }).catch(() => undefined);
      await rm(join(entry.directory, "proxy.json"), { force: true }).catch(() => undefined);
      for (const [key, action] of this.#actions) {
        if (action.directory === entry.directory && action.state.state === "ready") {
          this.#actions.delete(key);
        }
      }
      total -= entry.size;
    }
  }

  async resolve(reference: MediaAssetReference, profile: MediaProxyProfile, files?: ProjectMediaFiles): Promise<ProjectMediaProxyResolution> {
    this.#assertOpen();
    verifyMediaProxyProfile(profile);
    const source = await this.service.resolveMedia(reference, files);
    const currentIdentityKey = await sourceIdentity(source.resource.address).then(value => JSON.stringify(value)).catch(() => undefined);
    const currentFullKey = currentIdentityKey === undefined ? undefined : `${currentIdentityKey}|${sourcePictureInterpretationKey(source)}`;
    const record = await this.#readRecord(reference, profile, source, currentIdentityKey);
    const key = this.#key(reference, profile);
    const directory = this.#assetDirectory(reference, profile);
    if (record !== undefined) {
      const media = resolveMedia({ address: record.address, mediaType: "video/mp4" }, record.interpretation);
      const action = this.#actions.get(key);
      if (action !== undefined) action.state = { state: "ready", media };
      return { state: "proxy", media };
    }
    const picture = source.interpretation.picture;
    if (picture === undefined || picture.kind !== "signal") {
      this.#actions.set(key, {
        key, directory, controller: new AbortController(), state: { state: "not-applicable" },
      });
      return { state: "source", media: source, reason: "not-needed" };
    }
    const unsupported = this.#unsupported(source);
    if (unsupported !== undefined) {
      this.#actions.set(key, {
        key, directory, controller: new AbortController(),
        state: { state: "not-applicable", diagnostic: unsupported },
      });
      return { state: "source", media: source, reason: "unsupported", diagnostic: unsupported };
    }
    if (!mediaProxyNeeded(source.interpretation, profile)) {
      this.#actions.set(key, {
        key, directory, controller: new AbortController(), state: { state: "not-applicable" },
      });
      return { state: "source", media: source, reason: "not-needed" };
    }
    const action = this.#actions.get(key);
    if (action !== undefined) {
      if (action.state.state === "queued" || action.state.state === "running") {
        return { state: "source", media: source, reason: "generating" };
      }
      if (action.state.state === "failed") {
        // Retry automatically when the accepted source file or interpretation changed since the failure.
        if (currentFullKey !== undefined && action.sourceIdentityKey !== undefined
          && currentFullKey !== action.sourceIdentityKey) {
          this.#actions.delete(action.key);
        } else {
          return { state: "source", media: source, reason: "failed", diagnostic: action.state.diagnostic };
        }
      } else {
        // A ready or not-applicable observation cannot outlive its cache file or source identity.
        this.#actions.delete(action.key);
      }
    }
    this.#start(reference, profile, currentFullKey);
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
    await Promise.allSettled([...this.#work, this.#evictionChain]);
    await this.#executor.close();
  }
}
