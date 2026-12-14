import { createHash } from "node:crypto";
import type { ApplicationProductProvider } from "@hypit/application";
import { CanvasError, identity, record, text } from "../index.js";
import { createNodeCanvas, ensureNodeCanvas, openNodeCanvas, type NodeCanvas } from "../node.js";
import type { ExecutionResourceSource } from "@hypit/execution";
import type { MediaAssetReference } from "@hypit/media/asset";
import {
  readProjectMediaAssetEdit,
  readProjectMediaLibraryEdit,
} from "@hypit/media/asset/service";
import { projectCanvasFile, type ProjectHost } from "@hypit/project";
import { importProjectMedia, openProjectMedia } from "./media.js";
import {
  needsCatalogForCanvasOperation,
  planCanvasStudioBatch,
  planCanvasStudioOperation,
  readCanvasStudioApplyRequest,
  readCanvasStudioOperation,
  type CanvasOperateCatalog,
} from "./operate.js";
import {
  canvasStudioProduct,
  type CanvasMediaLibraryProjection,
  type CanvasMediaQuery,
  type CanvasStudioApplyResponse,
  type CanvasStudioEvent,
  type CanvasStudioObservation,
  type CanvasStudioOperationReceipt,
} from "./protocol.js";

export type CanvasStudioOptions = {
  readonly assertMediaUnused?: (project: ProjectHost, asset: MediaAssetReference) => Promise<void>;
};

export { canvasStudioProduct } from "./protocol.js";

export type CanvasMediaResponse =
  | {
      readonly kind: "buffered";
      readonly bytes: Uint8Array;
      readonly mediaType: string;
      readonly etag: string;
      readonly immutable: boolean;
      readonly width?: number;
      readonly height?: number;
      readonly durationSeconds?: number;
    }
  | {
      readonly kind: "stream";
      readonly source: ExecutionResourceSource;
      readonly etag: string;
      readonly immutable: boolean;
    };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Single-owner Canvas media & AI output preview reader shared by both project-scoped
 * (`/api/projects/:id/canvas-media`) and session-scoped (`/api/canvas-media`) HTTP routes.
 * Reuses `ProjectHost.assets` for content version hashing and `ProjectHost.assets.views`
 * (`LocalMediaSourcePreviews`) for content-addressed poster caching.
 */
export async function readProjectCanvasMedia(
  project: ProjectHost,
  canvas: NodeCanvas | undefined,
  query: CanvasMediaQuery,
  signal: AbortSignal,
): Promise<CanvasMediaResponse> {
  signal.throwIfAborted();
  if (query.kind === "media") {
    const catalog = await project.assets.observe();
    signal.throwIfAborted();
    const entry = catalog.entries.find(candidate => candidate.reference.path === query.path);
    if (entry === undefined || entry.state !== "available") {
      throw new CanvasError("missing-media", `Project Media ${query.path} is unavailable.`, undefined, "not-found");
    }
    const isMediaEntry = entry.family !== undefined;
    const currentVersion = isMediaEntry
      ? (entry.picture?.version ?? entry.audioVersion)
      : entry.version;
    if (query.version !== undefined && query.version !== currentVersion) {
      throw new CanvasError("version-mismatch", "Project Media version does not match current asset state.", undefined, "conflict");
    }
    const immutable = query.version !== undefined && currentVersion !== undefined && query.version === currentVersion;
    if (query.variant === "poster" && isMediaEntry && entry.picture !== undefined && project.assets.views?.readPoster !== undefined) {
      const poster = await project.assets.views.readPoster(query.path, signal);
      return {
        kind: "buffered",
        bytes: poster.bytes,
        mediaType: poster.mediaType,
        etag: poster.etag,
        immutable,
        ...(poster.width === undefined ? {} : { width: poster.width }),
        ...(poster.height === undefined ? {} : { height: poster.height }),
        ...(poster.durationSeconds === undefined ? {} : { durationSeconds: poster.durationSeconds }),
      };
    }
    const source = await openProjectMedia(project, { path: query.path });
    const etag = sha256Hex(JSON.stringify(["media-original-1", currentVersion ?? query.path, source.mediaType, source.size ?? null]));
    return { kind: "stream", source, etag, immutable };
  }

  let ownedCanvas: NodeCanvas | undefined;
  const activeCanvas = canvas ?? (ownedCanvas = await openNodeCanvas(project, await ensureNodeCanvas(project, projectCanvasFile, project.boundary.manifest.name)));
  try {
    const { publication, resource, execution } = await activeCanvas.inspectOutput(query.node, query.selection);
    signal.throwIfAborted();
    const cacheIdentity = JSON.stringify([
      query.selection.address.environment,
      query.selection.address.invocation,
      query.selection.output,
      query.selection.resource,
      publication.publishedAt,
      resource.path,
      resource.mediaType,
      resource.size,
    ]);
    const versionHash = sha256Hex(cacheIdentity);
    if (query.version !== undefined && query.version !== versionHash) {
      throw new CanvasError("version-mismatch", "Publication resource version does not match current output.", { node: query.node }, "conflict");
    }
    if (
      query.variant === "poster"
      && (resource.mediaType.startsWith("image/") || resource.mediaType.startsWith("video/"))
      && project.assets.views?.readResourcePoster !== undefined
    ) {
      const poster = await project.assets.views.readResourcePoster({
        cacheIdentity,
        mediaType: resource.mediaType,
        open: () => execution.openResource(query.selection.address, query.selection.output, query.selection.resource),
      }, signal);
      return {
        kind: "buffered",
        bytes: poster.bytes,
        mediaType: poster.mediaType,
        etag: poster.etag,
        immutable: true,
        ...(poster.width === undefined ? {} : { width: poster.width }),
        ...(poster.height === undefined ? {} : { height: poster.height }),
        ...(poster.durationSeconds === undefined ? {} : { durationSeconds: poster.durationSeconds }),
      };
    }
    const source = await execution.openResource(query.selection.address, query.selection.output, query.selection.resource);
    const etag = sha256Hex(JSON.stringify(["output-original-1", versionHash]));
    return { kind: "stream", source, etag, immutable: true };
  } finally {
    ownedCanvas?.close();
  }
}

export class CanvasStudioProductSession {
  readonly #lifetime = new AbortController();
  readonly #project: ProjectHost;
  #tracking = 0;
  readonly canvas: NodeCanvas;

  constructor(project: ProjectHost, canvas: NodeCanvas, private readonly mediaOptions: CanvasStudioOptions = {}) {
    this.#project = project;
    this.canvas = canvas;
  }

  get project(): ProjectHost { return this.#project; }

  get closed(): AbortSignal { return this.#lifetime.signal; }

  async close(): Promise<void> {
    this.#lifetime.abort();
    this.canvas.close();
  }

  retainWhenDisconnected() { return this.#tracking > 0; }

  async observe(value: unknown, locale?: string): Promise<CanvasStudioObservation> {
    const result = await this.canvas.observe(value, locale);
    if (result.kind !== "catalog") return result;
    return {
      ...result,
      mediaLibrary: await this.observeMediaLibrary(),
      derivedViews: this.#project.assets.views !== undefined,
      removeAssets: this.mediaOptions.assertMediaUnused !== undefined,
    };
  }

  async operate(value: unknown): Promise<CanvasStudioOperationReceipt> {
    const operation = readCanvasStudioOperation(value);
    const board = await this.canvas.observe({ kind: "board" });
    if (board.kind !== "board") {
      throw new CanvasError("invalid-observation", "Expected Canvas board observation.");
    }
    if (operation.expectedRevision !== undefined && operation.expectedRevision !== board.revision) {
      throw new CanvasError("revision-conflict", "Canvas has changed since this revision.");
    }
    let catalog: CanvasOperateCatalog | undefined;
    if (needsCatalogForCanvasOperation(operation)) {
      const observed = await this.canvas.observe({ kind: "catalog" });
      if (observed.kind !== "catalog") {
        throw new CanvasError("invalid-observation", "Expected Canvas catalog observation.");
      }
      catalog = observed;
    }
    const planned = planCanvasStudioOperation(board.document, operation, catalog);
    const expectedRevision = operation.expectedRevision ?? board.revision;
    const receipt = await this.canvas.transact({ expectedRevision, commands: planned.commands });
    return planned.ids === undefined ? receipt : { ...receipt, ids: planned.ids };
  }

  async apply(value: unknown): Promise<CanvasStudioApplyResponse> {
    const { expectedRevision, operations } = readCanvasStudioApplyRequest(value);
    const board = await this.canvas.observe({ kind: "board" });
    if (board.kind !== "board") {
      throw new CanvasError("invalid-observation", "Expected Canvas board observation.");
    }
    const checkedRevision = expectedRevision ?? operations.find(op => op.expectedRevision !== undefined)?.expectedRevision;
    if (checkedRevision !== undefined && checkedRevision !== board.revision) {
      throw new CanvasError("revision-conflict", "Canvas has changed since this revision.");
    }
    for (const op of operations) {
      if (op.expectedRevision !== undefined && op.expectedRevision !== board.revision) {
        throw new CanvasError("revision-conflict", "Canvas has changed since this revision.");
      }
    }
    let catalog: CanvasOperateCatalog | undefined;
    if (operations.some(needsCatalogForCanvasOperation)) {
      const observed = await this.canvas.observe({ kind: "catalog" });
      if (observed.kind !== "catalog") {
        throw new CanvasError("invalid-observation", "Expected Canvas catalog observation.");
      }
      catalog = observed;
    }
    const planned = planCanvasStudioBatch(board.document, operations, catalog);
    const receipt = await this.canvas.transact({
      expectedRevision: checkedRevision ?? board.revision,
      commands: planned.commands,
    });
    return {
      baseRevision: board.revision,
      revision: receipt.revision,
      nodes: receipt.nodes,
      commandCount: planned.commands.length,
      steps: planned.steps,
      ids: planned.ids,
    };
  }

  async observeMediaLibrary(): Promise<CanvasMediaLibraryProjection> {
    try {
      return { state: "available", ...await this.#project.assets.observeLibrary() };
    } catch (error) {
      return { state: "invalid", diagnostic: error instanceof Error ? error.message : String(error) };
    }
  }

  async editMediaLibrary(value: unknown): Promise<CanvasMediaLibraryProjection> {
    const edit = readProjectMediaLibraryEdit(value);
    const snapshot = await this.#project.assets.editLibrary(edit);
    return { state: "available", ...snapshot };
  }

  async editMediaAsset(value: unknown) {
    const edit = readProjectMediaAssetEdit(value);
    return await this.#project.assets.editAsset(edit, async asset => {
      if (this.mediaOptions.assertMediaUnused === undefined) {
        throw new CanvasError("unsupported", "Removing Media requires a Project reference check.");
      }
      await this.mediaOptions.assertMediaUnused(this.#project, asset);
    });
  }

  async invoke(value: unknown, signal: AbortSignal) {
    const node = identity(record(value, "Canvas invocation").node, "Node ID");
    this.#tracking++;
    try {
      const receipt = await this.canvas.invoke(value, signal);
      if (receipt.admission === "accepted") {
        void this.canvas.settled(node, receipt.address).catch(() => undefined).finally(() => { this.#tracking--; });
      } else this.#tracking--;
      return receipt;
    } catch (error) {
      this.#tracking--;
      throw error;
    }
  }

  subscribe(listener: (event: CanvasStudioEvent) => void): () => void {
    const stopCanvas = this.canvas.subscribe(change => listener({ kind: "canvas", ...change }));
    const stopProject = this.#project.subscribe(event => {
      if (event.kind === "media.catalog") listener({ kind: "media" });
      if (event.kind === "media.library") listener({ kind: "media-library" });
    });
    return () => { stopCanvas(); stopProject(); };
  }

  readMedia(query: CanvasMediaQuery, signal: AbortSignal): Promise<CanvasMediaResponse> {
    return readProjectCanvasMedia(this.#project, this.canvas, query, AbortSignal.any([signal, this.closed]));
  }

  async importMedia(request: { readonly sourcePath: string; readonly sourceName: string; readonly folder?: string }, signal: AbortSignal) {
    return await importProjectMedia(this.#project, request, AbortSignal.any([signal, this.closed]));
  }
}

export function createCanvasStudioProductProvider(options: CanvasStudioOptions = {}): ApplicationProductProvider {
  return {
    product: canvasStudioProduct,
    title: "Canvas",
    launchParameters: [
      { name: "document", title: "Canvas document", required: false, initial: projectCanvasFile },
      { name: "createName", title: "Create Canvas document name", required: false },
      { name: "historyKey", title: "Retained history scope", required: false },
    ],
    async open(project, value) {
      const input = value === undefined ? {} : record(value, "Canvas launch", ["document", "createName", "historyKey"]);
      const requested = input.document === undefined ? projectCanvasFile : text(input.document, "Canvas document path");
      const createName = input.createName === undefined ? undefined : text(input.createName, "Canvas name");
      const historyKey = input.historyKey === undefined ? undefined : text(input.historyKey, "Canvas history key");
      if (createName !== undefined) {
        await createNodeCanvas(project, requested, createName);
      }
      const document = requested === projectCanvasFile && createName === undefined
        ? await ensureNodeCanvas(project, projectCanvasFile, project.boundary.manifest.name)
        : requested;
      return new CanvasStudioProductSession(
        project,
        await openNodeCanvas(project, document, historyKey === undefined ? {} : { historyKey }),
        options,
      );
    },
  };
}
