import { createHash } from "node:crypto";
import type { ApplicationProductProvider } from "@hypit/application";
import type { ExecutionResourceSource } from "@hypit/execution";
import { CanvasError, identity, readAddress, record, text } from "../index.js";
import { createNodeCanvas, ensureNodeCanvas, openNodeCanvas, type NodeCanvas } from "../node.js";
import { projectCanvasFile, type ProjectHost } from "@hypit/project";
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
  type CanvasOutputQuery,
  type CanvasStudioApplyResponse,
  type CanvasStudioEvent,
  type CanvasStudioObservation,
  type CanvasStudioOperationReceipt,
  type CanvasWaitReceipt,
} from "./protocol.js";

export type CanvasStudioOptions = {
  readonly removeAssets?: boolean;
};

export { canvasStudioProduct } from "./protocol.js";

export type CanvasOutputResponse =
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
 * Single-owner Canvas AIGC Publication output reader served at `/api/projects/:id/canvas/output`.
 * Reuses `ProjectHost.assets.views` (`LocalMediaSourcePreviews`) for content-addressed poster caching.
 */
export async function readProjectCanvasOutput(
  project: ProjectHost,
  canvas: NodeCanvas | undefined,
  query: CanvasOutputQuery,
  signal: AbortSignal,
): Promise<CanvasOutputResponse> {
  signal.throwIfAborted();
  let ownedCanvas: NodeCanvas | undefined;
  const activeCanvas = canvas ?? (ownedCanvas = await openNodeCanvas(
    project,
    await ensureNodeCanvas(project, projectCanvasFile, project.boundary.manifest.name),
  ));
  try {
    const { publication, resource, execution } = await activeCanvas.inspectOutput(query.node, query.selection);
    signal.throwIfAborted();
    const cacheIdentity = JSON.stringify([
      "publication-output-1",
      query.selection.address.environment,
      query.selection.address.invocation,
      query.selection.output,
      query.selection.resource,
      publication.publishedAt,
      resource.mediaType,
      resource.size ?? null,
    ]);
    const immutable = true;
    const isVisual = resource.mediaType.startsWith("image/") || resource.mediaType.startsWith("video/");
    if (query.variant === "poster" && isVisual && project.assets.views?.readResourcePoster !== undefined) {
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
        immutable,
        ...(poster.width === undefined ? {} : { width: poster.width }),
        ...(poster.height === undefined ? {} : { height: poster.height }),
        ...(poster.durationSeconds === undefined ? {} : { durationSeconds: poster.durationSeconds }),
      };
    }
    const source = await execution.openResource(query.selection.address, query.selection.output, query.selection.resource);
    const etag = sha256Hex(cacheIdentity);
    return { kind: "stream", source, etag, immutable };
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
      removeAssets: this.mediaOptions.removeAssets === true,
    };
  }

  async observeMediaLibrary(): Promise<CanvasMediaLibraryProjection> {
    try {
      return { state: "available", ...await this.#project.assets.observeLibrary() };
    } catch (error) {
      return { state: "invalid", diagnostic: error instanceof Error ? error.message : String(error) };
    }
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

  async wait(value: unknown, signal: AbortSignal): Promise<CanvasWaitReceipt> {
    const fields = record(value, "Canvas wait", ["node", "address"]);
    const node = identity(fields.node, "Node ID");
    const explicitAddress = fields.address === undefined ? undefined : readAddress(fields.address);
    let targetAddress = explicitAddress;
    if (targetAddress === undefined) {
      const board = await this.canvas.observe({ kind: "board" });
      if (board.kind !== "board") {
        throw new CanvasError("invalid-observation", "Expected Canvas board observation.");
      }
      const current = board.document.results[node]?.current;
      if (current?.kind === "invocation") targetAddress = current.address;
    }
    if (targetAddress !== undefined) {
      await this.canvas.settled(node, targetAddress, AbortSignal.any([signal, this.closed]));
    }
    const [board, history] = await Promise.all([
      this.canvas.observe({ kind: "board" }),
      this.canvas.observe({ kind: "history", node }),
    ]);
    if (board.kind !== "board" || history.kind !== "history") {
      throw new CanvasError("invalid-observation", "Expected Canvas board and history observations.");
    }
    const results = board.document.results[node];
    return {
      revision: board.revision,
      node,
      ...(targetAddress === undefined ? {} : { waited: targetAddress }),
      ...(results?.current === undefined ? {} : { current: results.current }),
      runs: history.runs,
      files: history.files,
    };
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

  async readOutput(query: CanvasOutputQuery, signal: AbortSignal): Promise<CanvasOutputResponse> {
    return await readProjectCanvasOutput(this.#project, this.canvas, query, AbortSignal.any([signal, this.closed]));
  }
}

export function createCanvasStudioProductProvider(options: CanvasStudioOptions = {}): ApplicationProductProvider {
  return {
    product: canvasStudioProduct,
    title: "Canvas",
    launchParameters: [{ name: "document", title: "Canvas document", required: false, initial: projectCanvasFile }],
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
