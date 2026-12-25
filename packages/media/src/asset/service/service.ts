import type { MediaInterpretation, ResolvedMedia } from "../../index.js";
import type { MediaAdoptionContext, MediaAssetReference, ProjectAssetReference } from "../index.js";
import {
  ProjectMediaAssetRevisionConflict,
  readProjectAssetEdit,
  type ProjectAssetEdit,
} from "./asset-edit.js";
import type {
  AdoptLibraryProjectAssetRequest,
  AdoptLibraryProjectAssetResult,
  AdoptProjectStreamRequest,
  AdoptProjectStreamResult,
  ProjectAssetCatalog,
  ProjectAssetCatalogEntry,
  ProjectAssetCollectionAdapter,
  ProjectAssetEditResult,
  ProjectAssetKind,
  ProjectAssetMutationHooks,
  ProjectAssetServiceListener,
  ProjectMediaFiles,
  ResolvedProjectAsset,
} from "./types.js";
import type { ProjectMediaProxies } from "./proxies.js";
import type { ProjectMediaRenditions } from "./renditions.js";
import type { ProjectMediaViews } from "./views.js";

/** One open lifetime for the unified bare-file Project Asset collection in a ProjectHost. */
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
  #writes: Promise<void> = Promise.resolve();
  #catalog: ProjectAssetCatalog = { generation: 0, entries: [], root: { folders: [], assets: [] } };
  #lastSnapshotKey: string | undefined;
  #observed = false;
  #refreshing: Promise<ProjectAssetCatalog> | undefined;
  #closed = false;

  constructor(adapter: ProjectAssetCollectionAdapter) {
    if (adapter === null || typeof adapter !== "object"
      || typeof adapter.scan !== "function"
      || typeof adapter.interpret !== "function"
      || typeof adapter.resolveMedia !== "function"
      || typeof adapter.resolveAsset !== "function"
      || typeof adapter.reinterpretAsset !== "function"
      || typeof adapter.renameAsset !== "function"
      || typeof adapter.moveAsset !== "function"
      || typeof adapter.removeAsset !== "function"
      || typeof adapter.createFolder !== "function"
      || typeof adapter.renameFolder !== "function"
      || typeof adapter.moveFolder !== "function"
      || typeof adapter.removeFolder !== "function") {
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

  async refresh(options?: { readonly onlyIfChanged?: boolean }): Promise<ProjectAssetCatalog> {
    this.#assertOpen();
    if (this.#refreshing !== undefined) return await this.#refreshing;
    const onlyIfChanged = options?.onlyIfChanged === true;
    const task = this.#adapter.scan().then(({ entries, root }) => {
      this.#assertOpen();
      const snapshotKey = JSON.stringify([entries, root]);
      if (onlyIfChanged && this.#observed && snapshotKey === this.#lastSnapshotKey) {
        return structuredClone(this.#catalog);
      }
      this.#lastSnapshotKey = snapshotKey;
      this.#catalog = {
        generation: this.#catalog.generation + 1,
        entries: structuredClone(entries),
        root: structuredClone(root),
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

  async interpret(reference: MediaAssetReference, files?: ProjectMediaFiles): Promise<MediaInterpretation> {
    this.#assertOpen();
    return await this.#adapter.interpret(structuredClone(reference), files);
  }

  editAsset(
    value: ProjectAssetEdit,
    hooks: ProjectAssetMutationHooks,
  ): Promise<ProjectAssetEditResult> {
    const request = readProjectAssetEdit(value);
    return this.serializeWrite(async () => {
      const catalog = await this.observe();
      if (request.expectedGeneration !== catalog.generation) {
        throw new ProjectMediaAssetRevisionConflict(request.expectedGeneration, catalog.generation);
      }
      let rewrites: ReadonlyMap<string, string> | undefined;
      let changed = false;
      switch (request.kind) {
        case "asset.rename": {
          rewrites = await this.#adapter.renameAsset(request.asset, request.name, hooks);
          changed = rewrites !== undefined && rewrites.size > 0;
          break;
        }
        case "asset.move": {
          rewrites = await this.#adapter.moveAsset(request.asset, request.folder, hooks);
          changed = rewrites !== undefined && rewrites.size > 0;
          break;
        }
        case "asset.reinterpret": {
          changed = await this.#adapter.reinterpretAsset(request.asset, request.patch);
          break;
        }
        case "asset.remove": {
          changed = await this.#adapter.removeAsset(request.asset, hooks);
          break;
        }
        case "folder.create": {
          await this.#adapter.createFolder(request.parent, request.name);
          changed = true;
          break;
        }
        case "folder.rename": {
          rewrites = await this.#adapter.renameFolder(request.folder, request.name, hooks);
          changed = true;
          break;
        }
        case "folder.move": {
          rewrites = await this.#adapter.moveFolder(request.folder, request.parent, hooks);
          changed = true;
          break;
        }
        case "folder.remove": {
          changed = await this.#adapter.removeFolder(request.folder, hooks);
          break;
        }
      }
      const nextCatalog = changed ? await this.#refreshEditedCatalog() : catalog;
      const rewriteRecord = rewrites !== undefined && rewrites.size > 0
        ? Object.fromEntries(rewrites.entries())
        : undefined;
      return {
        catalog: nextCatalog,
        ...(rewriteRecord === undefined ? {} : { rewrites: rewriteRecord }),
      };
    });
  }

  async #refreshEditedCatalog(): Promise<ProjectAssetCatalog> {
    await this.#refreshing;
    return await this.refresh();
  }

  protected serializeWrite<T>(write: () => Promise<T>): Promise<T> {
    const result = this.#writes.then(() => {
      this.#assertOpen();
      return write();
    });
    this.#writes = result.then(() => undefined, () => undefined);
    return result;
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
    await this.views?.close();
    await this.renditions?.close();
    await this.proxies?.close();
  }
}

export function openProjectAssetService(adapter: ProjectAssetCollectionAdapter): ProjectAssetService {
  return new ProjectAssetService(adapter);
}
