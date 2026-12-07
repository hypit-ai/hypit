import type { ProjectAssetCatalog, ProjectAssetService } from "@hypit/media/asset/service";
import type { ProjectComponentService } from "./components.js";
import { ProjectDocumentRegistry, type OpenProjectDocumentObservation } from "./document-registry.js";
import type { ProjectPackageEnvironment } from "./package-environment.js";
import type { ProjectFiles } from "./files.js";
import type { ProjectResourceGateway } from "./resources.js";
import type { ProjectBoundary, ProjectCanonicalFiles, ProjectExecutionClient } from "./types.js";

export type ProjectHostContext = {
  readonly boundary: ProjectBoundary;
  readonly packages: ProjectPackageEnvironment;
  readonly components?: ProjectComponentService;
  readonly assets: ProjectAssetService;
  readonly files: ProjectFiles;
  readonly resources: ProjectResourceGateway;
  /** Optional OS-cache directory allocated for this project's rebuildable L2 picture preview cache. */
  readonly pictureCacheDirectory?: string;
  readonly executionClients: readonly ProjectExecutionClient[];
  refreshExecutionClients(): Promise<readonly ProjectExecutionClient[]>;
};

export type ProjectExecutionDiscovery = (known: ReadonlySet<string>, signal: AbortSignal) => Promise<{
  readonly available: readonly string[];
  readonly clients: readonly ProjectExecutionClient[];
}>;

export type ProjectCanonicalFileObserver = () => Promise<ProjectCanonicalFiles>;

export type OpenProjectHostOptions = Omit<ProjectHostContext, "refreshExecutionClients"> & {
  readonly discoverExecutionClients?: ProjectExecutionDiscovery;
  readonly observeCanonicalFiles?: ProjectCanonicalFileObserver;
};

export type ProjectHostEvent =
  | {
      readonly kind: "media.catalog"; readonly generation: number; readonly invalidated: readonly ["media"];
      /** Project-relative paths of entries added, changed or removed since the previous Catalog; absent before a baseline exists. */
      readonly entries?: readonly string[];
    }
  | { readonly kind: "media.library"; readonly revision: string; readonly invalidated: readonly ["media-library"] }
  | { readonly kind: "components.changed"; readonly generation: number; readonly invalidated: readonly ["components"] }
  | { readonly kind: "documents.changed"; readonly invalidated: readonly ["documents"] }
  | { readonly kind: "picture.cache"; readonly invalidated: readonly ["picture-cache"]; readonly composition?: string };

export type ProjectHostEventListener = (event: ProjectHostEvent) => void;

export type ProjectHostProjection = {
  readonly name: string;
  readonly packages: readonly string[];
  readonly executionEnvironments: readonly string[];
  readonly catalog: readonly { readonly package: string; readonly id: string; readonly kind: string; readonly title: string }[];
  readonly documents: readonly OpenProjectDocumentObservation[];
  readonly canonicalFiles: ProjectCanonicalFiles;
  readonly media: ProjectAssetCatalog;
};

export class ProjectHost {
  readonly boundary: ProjectBoundary;
  readonly #staticPackages: ProjectPackageEnvironment;
  readonly components?: ProjectComponentService;
  readonly assets: ProjectAssetService;
  readonly files: ProjectFiles;
  readonly resources: ProjectResourceGateway;
  readonly pictureCacheDirectory?: string;
  readonly #initialExecutionClients: readonly ProjectExecutionClient[];
  readonly #executionClients = new Map<string, ProjectExecutionClient>();
  readonly #discoverExecutionClients: ProjectExecutionDiscovery | undefined;
  readonly #observeCanonicalFiles: ProjectCanonicalFileObserver | undefined;
  readonly #lifetime = new AbortController();
  #refreshingExecution: Promise<readonly ProjectExecutionClient[]> | undefined;
  readonly documents: ProjectDocumentRegistry<ProjectHostContext>;
  readonly #listeners = new Set<ProjectHostEventListener>();
  readonly #unsubscribeMedia: () => void;
  readonly #unsubscribeComponents: () => void;
  readonly #unsubscribeDocuments: () => void;
  #closePromise: Promise<void> | undefined;

  constructor(options: OpenProjectHostOptions) {
    for (const entry of options.executionClients) {
      if (!/^[a-z][a-z0-9.-]{0,191}$/u.test(entry.environment)
        || entry.client?.environment !== entry.environment || typeof entry.close !== "function") {
        throw new Error("ProjectHost AIGC execution client is invalid.");
      }
      if (this.#executionClients.has(entry.environment)) {
        throw new Error(`ProjectHost repeats Execution Environment ${entry.environment}.`);
      }
      this.#executionClients.set(entry.environment, entry);
    }
    this.boundary = {
      root: options.boundary.root,
      manifest: structuredClone(options.boundary.manifest),
    };
    this.#staticPackages = options.packages;
    if (options.components !== undefined) this.components = options.components;
    this.assets = options.assets;
    this.files = options.files;
    this.resources = options.resources;
    if (options.pictureCacheDirectory !== undefined) this.pictureCacheDirectory = options.pictureCacheDirectory;
    this.#initialExecutionClients = [...options.executionClients];
    this.#discoverExecutionClients = options.discoverExecutionClients;
    this.#observeCanonicalFiles = options.observeCanonicalFiles;
    this.documents = new ProjectDocumentRegistry<ProjectHostContext>(this);
    let catalogEntries: ReadonlyMap<string, string> | undefined;
    const unsubscribeCatalog = this.assets.subscribe(({ generation, entries }) => {
      const current = new Map(entries.map(entry => [entry.reference.path, JSON.stringify(entry)]));
      const changed = catalogEntries === undefined ? undefined
        : [...new Set([...catalogEntries.keys(), ...current.keys()])]
            .filter(path => catalogEntries!.get(path) !== current.get(path));
      catalogEntries = current;
      this.#emit({ kind: "media.catalog", generation, invalidated: ["media"], ...(changed === undefined ? {} : { entries: changed }) });
    });
    const unsubscribeLibrary = this.assets.subscribeLibrary(revision =>
      this.#emit({ kind: "media.library", revision, invalidated: ["media-library"] }));
    this.#unsubscribeMedia = () => { unsubscribeCatalog(); unsubscribeLibrary(); };
    this.#unsubscribeComponents = this.components?.subscribe(({ generation }) =>
      this.#emit({ kind: "components.changed", generation, invalidated: ["components"] })) ?? (() => undefined);
    this.#unsubscribeDocuments = this.documents.subscribe(() =>
      this.#emit({ kind: "documents.changed", invalidated: ["documents"] }));
  }

  get packages(): ProjectPackageEnvironment {
    return this.components?.environment ?? this.#staticPackages;
  }

  get executionClients(): readonly ProjectExecutionClient[] { return [...this.#executionClients.values()]; }

  async refreshExecutionClients(): Promise<readonly ProjectExecutionClient[]> {
    this.#lifetime.signal.throwIfAborted();
    const discover = this.#discoverExecutionClients;
    if (discover === undefined) return this.executionClients;
    const refreshing = this.#refreshingExecution ??= (async () => {
      const { available, clients } = await discover(new Set(this.#executionClients.keys()), this.#lifetime.signal);
      for (const entry of clients) this.#executionClients.set(entry.environment, entry);
      return [...new Set([...this.#initialExecutionClients, ...available.flatMap(id => {
        const entry = this.#executionClients.get(id);
        return entry === undefined ? [] : [entry];
      })])];
    })();
    try { return await refreshing; }
    finally { if (this.#refreshingExecution === refreshing) this.#refreshingExecution = undefined; }
  }

  subscribe(listener: ProjectHostEventListener): () => void {
    if (this.#closePromise !== undefined) throw new Error("ProjectHost is closed.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async observe(): Promise<ProjectHostProjection> {
    const [media, canonicalFiles] = await Promise.all([
      this.assets.observe(),
      this.#observeCanonicalFiles?.() ?? Promise.resolve({ timeline: false, canvas: false, comments: false }),
    ]);
    const documents = this.documents.observe();
    return {
      name: this.boundary.manifest.name,
      packages: this.packages.packages(),
      executionEnvironments: this.executionClients.map(entry => entry.environment),
      catalog: this.packages.catalog().map(({ package: name, id, kind, title }) => ({ package: name, id, kind, title })),
      documents,
      canonicalFiles,
      media,
    };
  }

  /** Broadcasts a rebuildable preview-cache update for all Surfaces attached to this ProjectHost. */
  emitPictureCache(composition?: string): void {
    if (this.#closePromise !== undefined) return;
    this.#emit({
      kind: "picture.cache",
      invalidated: ["picture-cache"],
      ...(composition === undefined ? {} : { composition }),
    });
  }

  executionClient(environment: string): ProjectExecutionClient | undefined {
    if (this.#closePromise !== undefined) throw new Error("ProjectHost is closed.");
    return this.#executionClients.get(environment);
  }

  #emit(event: ProjectHostEvent): void {
    for (const listener of this.#listeners) {
      try { listener(structuredClone(event)); } catch { /* Observers cannot veto a Project change. */ }
    }
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#lifetime.abort();
      this.#unsubscribeMedia();
      this.#unsubscribeComponents();
      this.#unsubscribeDocuments();
      this.#listeners.clear();
      const failures: unknown[] = [];
      await this.documents.close().catch((error) => failures.push(error));
      this.components?.close();
      this.resources.close();
      await this.assets.views?.close().catch((error) => failures.push(error));
      await this.assets.proxies?.close().catch((error) => failures.push(error));
      this.assets.close();
      await this.#refreshingExecution?.catch(() => undefined);
      for (const entry of [...this.executionClients].reverse()) {
        try { await entry.close(); } catch (error) { failures.push(error); }
      }
      if (failures.length > 0) throw failures[0];
    })();
    return this.#closePromise;
  }
}

export function openProjectHost(options: OpenProjectHostOptions): ProjectHost {
  return new ProjectHost(options);
}
