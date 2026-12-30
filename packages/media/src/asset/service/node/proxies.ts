import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  mediaProxyNeeded, mediaProxySupported, resolveMedia, verifyMediaInterpretation,
  type MediaInterpretation, type ResolvedMedia,
} from "../../../index.js";
import type { MediaAssetReference } from "../../index.js";
import { compareExactTemporalValues, exactTemporalZero } from "@hypit/temporal/algebra";
import type {
  ProjectMediaProxyExecutor, ProjectMediaProxyObservation, ProjectMediaProxyOptions, ProjectMediaProxies,
  ProjectMediaProxyResolution,
} from "../proxies.js";
import type { ProjectAssetService } from "../service.js";
import type { ProjectMediaFiles } from "../types.js";
import { readFileVersion } from "./file-version.js";

/** The outcome of one generation, stored beside the proxy file. */
type ProxyRecord = {
  /** Source file version, accepted picture interpretation and encoding recipe this outcome belongs to. */
  readonly identity: string;
} & ({ readonly interpretation: MediaInterpretation } | { readonly failure: string });

type ProxyLookup = { readonly media: ResolvedMedia } | { readonly failure: string } | undefined;

function sourcePictureInterpretationKey(source: ResolvedMedia): string {
  const picture = source.interpretation.picture;
  return JSON.stringify(picture === undefined ? null : {
    streamIndex: picture.streamIndex,
    interpretation: picture.interpretation,
    ...(picture.kind === "signal" && picture.maxGopFrames !== undefined ? { maxGopFrames: picture.maxGopFrames } : {}),
  });
}

function unsupportedReason(source: ResolvedMedia): string | undefined {
  const picture = source.interpretation.picture;
  if (picture === undefined || picture.kind !== "signal") return undefined;
  if (!mediaProxySupported(source.interpretation)) {
    return "Accepted Media carries alpha; an opaque proxy would change the picture.";
  }
  if (compareExactTemporalValues(picture.presentationStart, exactTemporalZero()) !== 0) {
    return "Accepted Media does not start at its own clock origin; a re-encoded proxy would shift its frames.";
  }
  return undefined;
}

/** Owner of one open project's preview proxies: decides what to build, builds it, and records the outcome. */
export class NodeProjectMediaProxies implements ProjectMediaProxies {
  readonly #states = new Map<string, ProjectMediaProxyObservation>();
  readonly #listeners = new Set<(reference: MediaAssetReference) => void>();
  readonly #directory: string;
  readonly #executor: ProjectMediaProxyExecutor;
  /** Source identities already encoded by this service, so a full cache or disk cannot cause endless rebuilding. */
  readonly #attempted = new Map<string, string>();
  readonly #lifetime = new AbortController();
  #unsubscribeAssets: (() => void) | undefined;
  #priority: readonly string[] = [];
  #rescan = false;
  #worker: Promise<void> | undefined;

  constructor(private readonly service: ProjectAssetService, options: ProjectMediaProxyOptions) {
    this.#directory = options.directory;
    this.#executor = options.executor;
  }

  #assertOpen(): void {
    if (this.#lifetime.signal.aborted) throw new Error("Project Media proxies are closed.");
  }

  #assetDirectory(path: string): string {
    const segments = path.split("/").map(segment => encodeURIComponent(segment));
    return join(this.#directory, ...segments.slice(0, -1), `${segments.at(-1)!}.preview`);
  }

  async #identity(source: ResolvedMedia): Promise<string> {
    return `${this.#executor.recipe}|${await readFileVersion(source.resource.address)}|${sourcePictureInterpretationKey(source)}`;
  }

  async #lookup(path: string, identity: string): Promise<ProxyLookup> {
    const directory = this.#assetDirectory(path);
    try {
      const record = JSON.parse(await readFile(join(directory, "proxy.json"), "utf8")) as ProxyRecord;
      if (record.identity !== identity) return undefined;
      if ("failure" in record) return { failure: record.failure };
      const address = join(directory, "proxy.mp4");
      const information = await stat(address);
      if (!information.isFile() || information.size === 0) return undefined;
      verifyMediaInterpretation(record.interpretation);
      const now = new Date();
      void utimes(address, now, now).catch(() => undefined);
      return { media: resolveMedia({ address, mediaType: "video/mp4" }, record.interpretation) };
    } catch {
      return undefined;
    }
  }

  async #writeRecord(path: string, record: ProxyRecord): Promise<void> {
    const directory = this.#assetDirectory(path);
    await mkdir(directory, { recursive: true });
    const address = join(directory, "proxy.json");
    const temporary = `${address}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(record));
    await rename(temporary, address);
  }

  #settle(path: string, state: ProjectMediaProxyObservation): void {
    this.#states.set(path, state);
    if (state.state !== "ready" && state.state !== "failed") return;
    for (const listener of [...this.#listeners]) {
      try { listener({ path }); } catch { /* A listener cannot undo a finished proxy. */ }
    }
  }

  /** Classify one Media from its record. Returns its source when a proxy still has to be generated. */
  async #pendingSource(path: string): Promise<{ readonly source: ResolvedMedia; readonly identity: string } | undefined> {
    const source = await this.service.resolveMedia({ path });
    const unsupported = unsupportedReason(source);
    if (unsupported !== undefined || !mediaProxyNeeded(source.interpretation)) {
      this.#states.set(path, { state: "not-applicable", ...(unsupported === undefined ? {} : { diagnostic: unsupported }) });
      return undefined;
    }
    const identity = await this.#identity(source);
    const found = await this.#lookup(path, identity);
    if (found === undefined) {
      if (this.#attempted.get(path) !== identity) return { source, identity };
      if (this.#states.get(path)?.state === "ready") this.#states.set(path, { state: "absent" });
      return undefined;
    }
    const next: ProjectMediaProxyObservation = "media" in found
      ? { state: "ready", media: found.media }
      : { state: "failed", diagnostic: found.failure };
    if (this.#states.get(path)?.state !== next.state) this.#settle(path, next);
    return undefined;
  }

  async #movingPictures(): Promise<readonly string[]> {
    const catalog = await this.service.observe();
    return catalog.entries
      .filter(entry => entry.state === "available" && "picture" in entry && entry.picture?.kind === "signal")
      .map(entry => entry.reference.path);
  }

  /** The most urgent Media without an outcome, re-evaluated before every generation. */
  async #next(): Promise<{ readonly path: string; readonly source: ResolvedMedia; readonly identity: string } | undefined> {
    const available = await this.#movingPictures();
    const known = new Set(available);
    const urgent = this.#priority.filter(path => known.has(path));
    const used = new Set(urgent);
    const visit = async (paths: readonly string[]) => {
      for (const path of paths) {
        this.#lifetime.signal.throwIfAborted();
        // An unreadable Media has nothing to transcode; the catalog already reports it.
        const pending = await this.#pendingSource(path).catch(() => undefined);
        if (pending !== undefined) return { path, ...pending };
      }
      return undefined;
    };
    return await visit(urgent)
      ?? (await this.#executor.hasRoom() ? await visit(available.filter(path => !used.has(path))) : undefined);
  }

  #wake(): void {
    this.#rescan = true;
    if (this.#worker !== undefined || this.#lifetime.signal.aborted) return;
    this.#worker = (async () => {
      while (this.#rescan && !this.#lifetime.signal.aborted) {
        this.#rescan = false;
        for (let next = await this.#next(); next !== undefined; next = await this.#next()) {
          await this.#generate(next.path, next.source, next.identity);
        }
      }
    })().catch(() => undefined).finally(() => {
      this.#worker = undefined;
      if (this.#rescan) this.#wake();
    });
  }

  async #generate(path: string, source: ResolvedMedia, identity: string): Promise<void> {
    const directory = this.#assetDirectory(path);
    const temporary = join(directory, `.${randomUUID()}.mp4`);
    const signal = this.#lifetime.signal;
    this.#attempted.set(path, identity);
    this.#states.set(path, { state: "running" });
    try {
      await mkdir(directory, { recursive: true });
      const interpretation = await this.#executor.generate({ label: path, media: source, address: temporary, signal });
      signal.throwIfAborted();
      if (await this.#identity(await this.service.resolveMedia({ path })) !== identity) {
        // The source changed while encoding. The next scan starts over from the new file.
        this.#attempted.delete(path);
        this.#states.set(path, { state: "absent" });
        return;
      }
      const address = join(directory, "proxy.mp4");
      await rename(temporary, address);
      await this.#writeRecord(path, { identity, interpretation });
      this.#settle(path, { state: "ready", media: resolveMedia({ address, mediaType: "video/mp4" }, interpretation) });
    } catch (error) {
      if (signal.aborted) throw error;
      const failure = error instanceof Error ? error.message : String(error);
      await this.#writeRecord(path, { identity, failure }).catch(() => undefined);
      this.#settle(path, { state: "failed", diagnostic: failure });
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  prioritize(paths: readonly string[]): void {
    if (this.#lifetime.signal.aborted) return;
    this.#priority = [...new Set(paths)];
    this.#unsubscribeAssets ??= this.service.subscribe(() => this.#wake());
    this.#wake();
  }

  async retry(reference: MediaAssetReference): Promise<void> {
    this.#assertOpen();
    await rm(join(this.#assetDirectory(reference.path), "proxy.json"), { force: true });
    this.#states.delete(reference.path);
    this.#attempted.delete(reference.path);
    this.#wake();
  }

  async resolve(reference: MediaAssetReference, files?: ProjectMediaFiles): Promise<ProjectMediaProxyResolution> {
    this.#assertOpen();
    const source = await this.service.resolveMedia(reference, files);
    if (unsupportedReason(source) !== undefined || !mediaProxyNeeded(source.interpretation)) {
      return { state: "source", media: source };
    }
    const found = await this.#lookup(reference.path, await this.#identity(source));
    if (found !== undefined && "media" in found) return { state: "proxy", media: found.media };
    // A missing file may have been evicted since the last scan.
    if (found === undefined && this.#unsubscribeAssets !== undefined) this.#wake();
    return { state: "source", media: source };
  }

  observe(reference: MediaAssetReference): ProjectMediaProxyObservation {
    this.#assertOpen();
    const state = this.#states.get(reference.path);
    if (state !== undefined) return structuredClone(state);
    return { state: this.#worker === undefined ? "absent" : "queued" };
  }

  subscribe(listener: (reference: MediaAssetReference) => void): () => void {
    this.#assertOpen();
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async close(): Promise<void> {
    if (this.#lifetime.signal.aborted) return;
    this.#lifetime.abort();
    this.#unsubscribeAssets?.();
    this.#listeners.clear();
    await this.#worker?.catch(() => undefined);
    await this.#executor.close();
  }
}
