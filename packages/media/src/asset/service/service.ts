import type { ResolvedMedia } from "../../index.js";
import type { MediaAdoptionContext, MediaAssetDocument, MediaAssetReference, ProjectAssetReference } from "../index.js";
import { ProjectMediaAssetRevisionConflict, readProjectMediaAssetEdit, type ProjectMediaAssetEdit } from "./asset-edit.js";
import {
  editProjectMediaFolders, moveProjectMediaAsset, parseProjectMediaLibrary, projectMediaLibrary, projectMediaLibraryFile,
  ProjectMediaLibraryRevisionConflict, readProjectMediaLibraryEdit,
  type ProjectMediaLibraryEdit, type ProjectMediaLibrarySnapshot,
} from "./library.js";
import type {
  AdoptLibraryProjectAssetRequest,
  AdoptLibraryProjectAssetResult,
  AdoptProjectStreamRequest,
  AdoptProjectStreamResult,
  ProjectAssetCatalog,
  ProjectAssetCatalogEntry,
  ProjectAssetCollectionAdapter,
  ProjectAssetKind,
  ProjectAssetServiceListener,
  ProjectMediaFiles,
  ResolvedProjectAsset,
} from "./types.js";
import type { ProjectMediaProxies } from "./proxies.js";
import type { ProjectMediaRenditions } from "./renditions.js";
import type { ProjectMediaViews } from "./views.js";

/** One open lifetime for the unified Project Asset collection in a ProjectHost. */
export class ProjectAssetService {
  readonly views: ProjectMediaViews | undefined = undefined;
  readonly proxies: ProjectMediaProxies | undefined = undefined;
  readonly renditions: ProjectMediaRenditions | undefined = undefined;
  adoptLibraryAsset?(
    request: AdoptLibraryProjectAssetRequest,
    context?: MediaAdoptionContext,
  ): Promise<AdoptLibraryProjectAssetResult>;
  adoptStream?(
    request: AdoptProjectStreamRequest,
    context?: MediaAdoptionContext,
  ): Promise<AdoptProjectStreamResult>;
  readonly #adapter: ProjectAssetCollectionAdapter;
  readonly #listeners = new Set<ProjectAssetServiceListener>();
  readonly #libraryListeners = new Set<(revision: string) => void>();
  #writes: Promise<void> = Promise.resolve();
  #catalog: ProjectAssetCatalog = { generation: 0, entries: [] };
  #observed = false;
  #refreshing: Promise<ProjectAssetCatalog> | undefined;
  #closed = false;

  constructor(adapter: ProjectAssetCollectionAdapter) {
    if (adapter === null || typeof adapter !== "object"
      || typeof adapter.scan !== "function"
      || typeof adapter.readLibrary !== "function"
      || typeof adapter.writeLibrary !== "function"
      || typeof adapter.open !== "function"
      || typeof adapter.renameAsset !== "function"
      || typeof adapter.stageAssetRemoval !== "function"
      || typeof adapter.resolveMedia !== "function"
      || typeof adapter.resolveAsset !== "function") {
      throw new Error("Project Asset Service requires a complete collection adapter.");
    }
    this.#adapter = adapter;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Project Asset Service is closed.");
  }

  async observe(): Promise<ProjectAssetCatalog> {
    this.#assertOpen();
    if (!this.#observed) return await this.refresh();
    return structuredClone(this.#catalog);
  }

  async listAssets(filter?: { readonly kinds?: readonly ProjectAssetKind[] }): Promise<readonly ProjectAssetCatalogEntry[]> {
    const catalog = await this.observe();
    const kinds = filter?.kinds;
    if (kinds === undefined || kinds.length === 0) return catalog.entries;
    const allowed = new Set(kinds);
    return catalog.entries.filter(entry => entry.state !== "invalid" && allowed.has(entry.kind));
  }

  async refresh(): Promise<ProjectAssetCatalog> {
    this.#assertOpen();
    if (this.#refreshing !== undefined) return await this.#refreshing;
    const task = this.#adapter.scan().then((entries) => {
      this.#assertOpen();
      this.#catalog = {
        generation: this.#catalog.generation + 1,
        entries: structuredClone(entries),
      };
      this.#observed = true;
      const snapshot = structuredClone(this.#catalog);
      for (const listener of this.#listeners) {
        try {
          listener(structuredClone(snapshot));
        } catch {
          // Observation cannot veto a completed Catalog refresh.
        }
      }
      return snapshot;
    });
    this.#refreshing = task;
    try {
      return await task;
    } finally {
      if (this.#refreshing === task) this.#refreshing = undefined;
    }
  }

  async open(reference: MediaAssetReference): Promise<MediaAssetDocument> {
    this.#assertOpen();
    return await this.#adapter.open(structuredClone(reference));
  }

  editAsset(value: ProjectMediaAssetEdit, assertUnused: (asset: ProjectAssetReference) => Promise<void>): Promise<ProjectAssetCatalog> {
    const request = readProjectMediaAssetEdit(value);
    return this.serializeWrite(async () => {
      const catalog = await this.observe();
      if (request.expectedGeneration !== catalog.generation) {
        throw new ProjectMediaAssetRevisionConflict(request.expectedGeneration, catalog.generation);
      }
      if (request.kind === "asset.rename") {
        const changed = await this.#adapter.renameAsset(request.asset, request.displayName);
        return changed ? await this.#refreshEditedCatalog() : catalog;
      }
      if (request.kind === "asset.reinterpret") {
        if (typeof this.#adapter.reinterpretAsset !== "function") {
          throw new Error("Project Asset Service collection adapter does not support asset.reinterpret.");
        }
        const changed = await this.#adapter.reinterpretAsset(request.asset, request.patch);
        return changed ? await this.#refreshEditedCatalog() : catalog;
      }

      const library = await this.readLibrary();
      const placed = moveProjectMediaAsset(library.document.root, request.asset, null);
      await assertUnused(request.asset);
      const staged = await this.#adapter.stageAssetRemoval(request.asset);
      if (staged === undefined && !placed) throw new Error(`Project Asset ${request.asset.path} is absent.`);
      let revision: string | undefined;
      try {
        if (placed) revision = await this.writeLibrary(library);
      } catch (error) {
        await staged?.restore();
        throw error;
      }
      try {
        await staged?.discard();
      } finally {
        if (revision !== undefined) this.publishLibrary(revision);
        await this.#refreshEditedCatalog();
      }
      return await this.observe();
    });
  }

  async #refreshEditedCatalog(): Promise<ProjectAssetCatalog> {
    await this.#refreshing;
    return await this.refresh();
  }

  protected async readLibrary(): Promise<{ revision: string; document: ReturnType<typeof parseProjectMediaLibrary> }> {
    this.#assertOpen();
    const { revision, source } = await this.#adapter.readLibrary();
    try {
      return { revision, document: parseProjectMediaLibrary(source) };
    } catch (error) {
      throw new Error(`Asset ${projectMediaLibraryFile}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  protected async writeLibrary(library: Awaited<ReturnType<ProjectAssetService["readLibrary"]>>): Promise<string> {
    this.#assertOpen();
    return await this.#adapter.writeLibrary(JSON.stringify(library.document, null, 2) + "\n", library.revision);
  }

  protected serializeWrite<T>(write: () => Promise<T>): Promise<T> {
    const result = this.#writes.then(() => {
      this.#assertOpen();
      return write();
    });
    this.#writes = result.then(() => undefined, () => undefined);
    return result;
  }

  protected publishLibrary(revision: string): void {
    for (const listener of this.#libraryListeners) {
      try { listener(revision); } catch { /* Observation cannot veto a committed edit. */ }
    }
  }

  async observeLibrary(): Promise<ProjectMediaLibrarySnapshot> {
    const [{ revision, document }, catalog] = await Promise.all([this.readLibrary(), this.observe()]);
    return projectMediaLibrary(revision, document.root, catalog.entries.map(entry => entry.reference));
  }

  editLibrary(value: ProjectMediaLibraryEdit): Promise<ProjectMediaLibrarySnapshot> {
    const request = readProjectMediaLibraryEdit(value);
    return this.serializeWrite(async () => {
      const library = await this.readLibrary();
      if (request.expectedRevision !== library.revision) throw new ProjectMediaLibraryRevisionConflict();
      const { root } = library.document;
      const catalog = (await this.observe()).entries.map(entry => entry.reference);
      let changed: boolean;
      if (request.kind === "asset.move") {
        if (request.folder !== null && !catalog.some(reference => reference.path === request.asset.path)) {
          throw new Error(`Project Asset ${request.asset.path} is absent from the Catalog.`);
        }
        changed = moveProjectMediaAsset(root, request.asset, request.folder);
      } else {
        changed = editProjectMediaFolders(root, request);
      }
      if (!changed) return projectMediaLibrary(library.revision, root, catalog);
      const revision = await this.writeLibrary(library);
      this.publishLibrary(revision);
      return projectMediaLibrary(revision, root, catalog);
    });
  }

  subscribeLibrary(listener: (revision: string) => void): () => void {
    this.#assertOpen();
    this.#libraryListeners.add(listener);
    return () => this.#libraryListeners.delete(listener);
  }

  async resolveMedia(
    reference: MediaAssetReference,
    files?: ProjectMediaFiles,
  ): Promise<ResolvedMedia> {
    this.#assertOpen();
    return await this.#adapter.resolveMedia(structuredClone(reference), files);
  }

  async resolveAsset(
    reference: ProjectAssetReference,
    files?: ProjectMediaFiles,
  ): Promise<ResolvedProjectAsset> {
    this.#assertOpen();
    return await this.#adapter.resolveAsset(structuredClone(reference), files);
  }

  subscribe(listener: ProjectAssetServiceListener): () => void {
    this.#assertOpen();
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#listeners.clear();
    this.#libraryListeners.clear();
    await this.views?.close();
    await this.renditions?.close();
    await this.proxies?.close();
  }
}

export function openProjectAssetService(adapter: ProjectAssetCollectionAdapter): ProjectAssetService {
  return new ProjectAssetService(adapter);
}
