import type { ExecutionClient } from "@hypit/execution";
import type { ProjectAssetCatalog, ProjectAssetService } from "@hypit/media/asset/service";
import type { ProjectComponentEnvironment } from "./component-environment.js";
import type { ProjectComponentService } from "./components.js";
import {
  ProjectDocumentRegistry,
  type OpenProjectDocumentObservation,
  type ProjectDocumentProbe,
} from "./document-registry.js";
import type { ProjectFiles } from "./files.js";
import { sealProjectManifest } from "./manifest.js";
import type { ProjectResourceGateway } from "./resources.js";
import type { ProjectBoundary, ProjectExecutionClientLease, ProjectManifest } from "./types.js";

export type ProjectHostContext = {
  readonly boundary: ProjectBoundary;
  /** Host-assigned cache scope identifier (e.g. ApplicationProjectId) shared across proxies, render segments, previews, and cache eviction. */
  readonly cacheScope?: string;
  readonly componentEnvironment: ProjectComponentEnvironment;
  readonly components?: ProjectComponentService;
  readonly assets: ProjectAssetService;
  readonly files: ProjectFiles;
  readonly resources: ProjectResourceGateway;
  readonly execution?: ExecutionClient | undefined;
  readonly notifyDocumentSaved?: (owner: string, path: string, metadata?: { readonly revision?: string; readonly savedAt?: string }) => void;
  readonly notifyCoverChanged?: () => void;
};

export type OpenProjectHostOptions = Omit<ProjectHostContext, "execution"> & {
  readonly execution?: ProjectExecutionClientLease;
  /** Optional persistence writer invoked by `updateManifest()` before committing in-memory manifest changes. */
  readonly persistManifest?: (manifest: ProjectManifest) => Promise<void>;
  /** Optional stateless read-only probes for canonical project documents that are not currently open. */
  readonly documentProbes?: readonly ProjectDocumentProbe<ProjectHostContext>[];
};

export type ProjectHostEvent =
  | {
      readonly kind: "media.catalog"; readonly generation: number; readonly invalidated: readonly ["media"];
      /** Project-relative paths of entries added, changed or removed since the previous Catalog; absent before a baseline exists. */
      readonly entries?: readonly string[];
    }
  | { readonly kind: "components.changed"; readonly generation: number; readonly invalidated: readonly ["components"] }
  | { readonly kind: "manifest.changed"; readonly manifest: ProjectManifest; readonly invalidated: readonly ["manifest"] }
  | { readonly kind: "documents.changed"; readonly invalidated: readonly ["documents"] }
  | {
      readonly kind: "document.saved";
      readonly owner: string;
      readonly path: string;
      readonly revision?: string;
      readonly savedAt: string;
      readonly invalidated: readonly ["documents"];
    }
  | { readonly kind: "cover.changed"; readonly invalidated: readonly ["cover"] };

export type ProjectHostEventListener = (event: ProjectHostEvent) => void;

export type ProjectHostProjection = {
  readonly name: string;
  readonly components: readonly string[];
  readonly executionAvailable: boolean;
  readonly offerings: readonly { readonly component: string; readonly id: string; readonly title: string | Readonly<Record<string, string>> }[];
  readonly documents: readonly OpenProjectDocumentObservation[];
  readonly media: ProjectAssetCatalog;
};

export class ProjectHost {
  #boundary: ProjectBoundary;
  readonly cacheScope?: string;
  readonly #staticComponents: ProjectComponentEnvironment;
  readonly components?: ProjectComponentService;
  readonly assets: ProjectAssetService;
  readonly files: ProjectFiles;
  readonly resources: ProjectResourceGateway;
  readonly #execution: ProjectExecutionClientLease | undefined;
  readonly #persistManifest: ((manifest: ProjectManifest) => Promise<void>) | undefined;
  #manifestWriteChain: Promise<unknown> = Promise.resolve();
  readonly documents: ProjectDocumentRegistry<ProjectHostContext>;
  readonly #listeners = new Set<ProjectHostEventListener>();
  readonly #unsubscribeMedia: () => void;
  readonly #unsubscribeComponents: () => void;
  readonly #unsubscribeDocuments: () => void;
  #closePromise: Promise<void> | undefined;

  constructor(options: OpenProjectHostOptions) {
    if (options.execution !== undefined && (options.execution.client === undefined || typeof options.execution.close !== "function")) {
      throw new Error("ProjectHost AIGC execution client lease is invalid.");
    }
    this.#boundary = {
      root: options.boundary.root,
      manifest: structuredClone(options.boundary.manifest),
    };
    if (options.cacheScope !== undefined) this.cacheScope = options.cacheScope;
    this.#staticComponents = options.componentEnvironment;
    if (options.components !== undefined) this.components = options.components;
    this.assets = options.assets;
    this.files = options.files;
    this.resources = options.resources;
    this.#execution = options.execution;
    this.#persistManifest = options.persistManifest;
    this.documents = new ProjectDocumentRegistry<ProjectHostContext>(this, options.documentProbes);
    let catalogEntries: ReadonlyMap<string, string> | undefined;
    const unsubscribeCatalog = this.assets.subscribe(({ generation, entries }) => {
      const current = new Map(entries.map(entry => [entry.reference.path, JSON.stringify(entry)]));
      const changed = catalogEntries === undefined ? undefined
        : [...new Set([...catalogEntries.keys(), ...current.keys()])]
            .filter(path => catalogEntries!.get(path) !== current.get(path));
      catalogEntries = current;
      this.#emit({ kind: "media.catalog", generation, invalidated: ["media"], ...(changed === undefined ? {} : { entries: changed }) });
    });
    this.#unsubscribeMedia = unsubscribeCatalog;
    this.#unsubscribeComponents = this.components?.subscribe(({ generation }) =>
      this.#emit({ kind: "components.changed", generation, invalidated: ["components"] })) ?? (() => undefined);
    this.#unsubscribeDocuments = this.documents.subscribe(() =>
      this.#emit({ kind: "documents.changed", invalidated: ["documents"] }));
  }

  get boundary(): ProjectBoundary {
    return this.#boundary;
  }

  get componentEnvironment(): ProjectComponentEnvironment {
    return this.components?.environment ?? this.#staticComponents;
  }

  get execution(): ExecutionClient | undefined {
    return this.#execution?.client;
  }

  /** Single-writer update for `hypit.project.json`, keeping disk, live boundary, and components in sync. */
  updateManifest(
    updater: ProjectManifest | ((current: ProjectManifest) => ProjectManifest),
  ): Promise<ProjectManifest> {
    if (this.#closePromise !== undefined) return Promise.reject(new Error("ProjectHost is closed."));
    const nextRun = this.#manifestWriteChain.then(async () => {
      if (this.#closePromise !== undefined) throw new Error("ProjectHost is closed.");
      const next = sealProjectManifest(
        typeof updater === "function" ? updater(structuredClone(this.#boundary.manifest)) : updater,
      );
      if (this.#persistManifest !== undefined) {
        await this.#persistManifest(next);
      }
      this.#boundary = { root: this.#boundary.root, manifest: next };
      if (this.components?.updateManifest !== undefined) {
        await this.components.updateManifest(next);
      }
      this.#emit({ kind: "manifest.changed", manifest: structuredClone(next), invalidated: ["manifest"] });
      return structuredClone(next);
    });
    this.#manifestWriteChain = nextRun.catch(() => undefined);
    return nextRun;
  }

  subscribe(listener: ProjectHostEventListener): () => void {
    if (this.#closePromise !== undefined) throw new Error("ProjectHost is closed.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async observe(): Promise<ProjectHostProjection> {
    const [media, documents] = await Promise.all([
      this.assets.observe(),
      this.documents.observeStates(),
    ]);
    return {
      name: this.boundary.manifest.name,
      components: this.componentEnvironment.components(),
      executionAvailable: this.#execution !== undefined,
      offerings: this.componentEnvironment.offerings().map(({ component, id, title }) => ({ component, id, title })),
      documents,
      media,
    };
  }

  notifyDocumentSaved(owner: string, path: string, metadata?: { readonly revision?: string; readonly savedAt?: string }): void {
    if (this.#closePromise !== undefined) return;
    this.#emit({
      kind: "document.saved",
      owner,
      path,
      ...(metadata?.revision === undefined ? {} : { revision: metadata.revision }),
      savedAt: metadata?.savedAt ?? new Date().toISOString(),
      invalidated: ["documents"],
    });
  }

  notifyCoverChanged(): void {
    if (this.#closePromise !== undefined) return;
    this.#emit({ kind: "cover.changed", invalidated: ["cover"] });
  }

  #emit(event: ProjectHostEvent): void {
    for (const listener of this.#listeners) {
      try { listener(structuredClone(event)); } catch { /* Observers cannot veto a Project change. */ }
    }
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#unsubscribeMedia();
      this.#unsubscribeComponents();
      this.#unsubscribeDocuments();
      this.#listeners.clear();
      const failures: unknown[] = [];
      await this.documents.close().catch((error) => failures.push(error));
      this.components?.close();
      this.resources.close();
      await this.assets.views?.close().catch((error) => failures.push(error));
      await this.assets.renditions?.close().catch((error) => failures.push(error));
      await this.assets.proxies?.close().catch((error) => failures.push(error));
      this.assets.close();
      if (this.#execution !== undefined) {
        try { await this.#execution.close(); } catch (error) { failures.push(error); }
      }
      if (failures.length > 0) throw failures[0];
    })();
    return this.#closePromise;
  }
}

export function openProjectHost(options: OpenProjectHostOptions): ProjectHost {
  return new ProjectHost(options);
}
