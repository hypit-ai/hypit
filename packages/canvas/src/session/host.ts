import type { ApplicationProductProvider } from "@hypit/application";
import { CanvasError, identity, readInvocationId, record, text } from "../index.js";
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
  type CanvasStudioApplyResponse,
  type CanvasStudioEvent,
  type CanvasStudioObservation,
  type CanvasStudioOperationReceipt,
  type CanvasWaitReceipt,
} from "./protocol.js";

export type CanvasBackgroundSettlementTarget = {
  readonly projectRoot: string;
  readonly document: string;
  readonly node: string;
  readonly invocation: string;
};

export type CanvasStudioOptions = {
  /**
   * Optional host callback to pin background materialization + Execution release to a Project lease
   * so short-lived CLI calls or closed browser tabs never interrupt settlement.
   */
  readonly trackSettlement?: (target: CanvasBackgroundSettlementTarget) => Promise<void> | void;
  /**
   * Subscribe to Execution catalog updates so this Canvas session invalidates its cached model
   * registry and emits `{ kind: "catalog" }` to connected SSE clients.
   */
  readonly subscribeCatalogChanged?: (listener: () => void) => () => void;
};

export { canvasStudioProduct } from "./protocol.js";

export class CanvasStudioProductSession {
  readonly #lifetime = new AbortController();
  readonly #project: ProjectHost;
  readonly #options: CanvasStudioOptions;
  readonly #catalogListeners = new Set<() => void>();
  readonly #stopCatalogChanged: (() => void) | undefined;
  #tracking = 0;
  readonly canvas: NodeCanvas;

  constructor(project: ProjectHost, canvas: NodeCanvas, options: CanvasStudioOptions = {}) {
    this.#project = project;
    this.canvas = canvas;
    this.#options = options;
    this.#stopCatalogChanged = options.subscribeCatalogChanged?.(() => {
      this.canvas.invalidateCatalog();
      for (const notify of [...this.#catalogListeners]) {
        try { notify(); } catch { /* Observers cannot veto catalog invalidation. */ }
      }
    });
  }

  get closed(): AbortSignal { return this.#lifetime.signal; }

  async close(): Promise<void> {
    this.#lifetime.abort();
    this.#stopCatalogChanged?.();
    this.#catalogListeners.clear();
    this.canvas.close();
  }

  async observe(value: unknown, locale?: string): Promise<CanvasStudioObservation> {
    const result = await this.canvas.observe(value, locale);
    if (result.kind !== "catalog") return result;
    return {
      ...result,
      derivedViews: this.#project.assets.views !== undefined,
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

  async wait(value: unknown, signal: AbortSignal): Promise<CanvasWaitReceipt> {
    const fields = record(value, "Canvas wait", ["node", "invocation"]);
    const node = identity(fields.node, "Node ID");
    const explicitInvocation = fields.invocation === undefined ? undefined : readInvocationId(fields.invocation);
    let targetInvocation = explicitInvocation;
    if (targetInvocation === undefined) {
      const board = await this.canvas.observe({ kind: "board" });
      if (board.kind !== "board") {
        throw new CanvasError("invalid-observation", "Expected Canvas board observation.");
      }
      const results = board.document.results[node];
      const current = results?.current;
      if (current?.kind === "invocation") targetInvocation = current.invocation;
      else if (results?.pending?.length) targetInvocation = results.pending.at(-1);
    }
    if (targetInvocation !== undefined) {
      await this.canvas.settled(node, targetInvocation, AbortSignal.any([signal, this.closed]));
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
      ...(targetInvocation === undefined ? {} : { waited: targetInvocation }),
      ...(results?.current === undefined ? {} : { current: results.current }),
      ...(results?.lastFailure === undefined ? {} : { lastFailure: results.lastFailure }),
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
        if (this.#options.trackSettlement !== undefined) {
          await this.#options.trackSettlement({
            projectRoot: this.#project.boundary.root,
            document: this.canvas.document,
            node,
            invocation: receipt.invocation,
          });
        }
        void this.canvas.settled(node, receipt.invocation).catch(() => undefined).finally(() => { this.#tracking--; });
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
    });
    const onCatalog = () => listener({ kind: "catalog" });
    this.#catalogListeners.add(onCatalog);
    return () => {
      stopCanvas();
      stopProject();
      this.#catalogListeners.delete(onCatalog);
    };
  }
}

export function createCanvasStudioProductProvider(options: CanvasStudioOptions = {}): ApplicationProductProvider {
  return {
    product: canvasStudioProduct,
    routeSegment: "canvas",
    defaultMode: "canvas",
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
