import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { InvocationAddress } from "@hypit/execution";
import {
  projectCanvasFile,
  type ProjectDocumentStateObservation,
  type ProjectHost,
  type ProjectHostContext,
  type ProjectOwnerProvider,
} from "@hypit/project";
import { CanvasError, encodeCanvas, readAddress, record, identity, text } from "./document.js";
import { mediaReaders } from "./dependencies.js";
import { canvasFileStore, canvasPath, prepareProjectDestination, writeNewDocument } from "./node-files.js";
import { CanvasOperations } from "./operations.js";
import { CanvasService, type CanvasChange, type RetainedCanvasHistory } from "./service.js";
import type { CanvasTransaction } from "./transaction.js";

export type {
  CanvasInvokeRequest, CanvasModel, CanvasQuoteIssue, CanvasQuoteReceipt, CanvasQuoteRequest,
} from "./operations.js";
export type { CanvasField } from "./fields.js";

/** Reconnect backoff when an Execution Environment is temporarily unreachable or an invocation is still being admitted. */
const reconnectInitialMs = 200;
const reconnectMaxMs = 10_000;
/** How long a write-back waits while the Environment cannot report the run, before the run shows as unavailable. */
const unavailableWait = 10 * 60_000;
type OpenCanvas = {
  readonly service: CanvasService;
  readonly operations: CanvasOperations;
  reconcile(): Promise<void>;
  settled(node: string, address: InvocationAddress, signal?: AbortSignal): Promise<void>;
  wakeWatcher(node: string, address: InvocationAddress): void;
  subscribeRuns(listener: (change: CanvasChange) => void): () => void;
  close(): Promise<void>;
};

const maxRetainedDocs = 16;
const maxRetainedKeysPerDoc = 8;
const maxRetainedSteps = 50;

const retainedSessionHistories = new Map<string, Map<string, RetainedCanvasHistory>>();

type CanvasMeta = {
  readonly retainDocKey: string;
  readonly retainedKeys: Set<string>;
};
const canvasMeta = new WeakMap<CanvasService, CanvasMeta>();

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function hydrateRetainedHistory(service: CanvasService, historyKey: string): void {
  const meta = canvasMeta.get(service);
  if (meta === undefined) return;
  meta.retainedKeys.add(historyKey);
  const byKey = retainedSessionHistories.get(meta.retainDocKey);
  const retained = byKey?.get(historyKey);
  if (retained === undefined) return;
  service.restoreSessionHistory(historyKey, retained);
  byKey!.delete(historyKey);
  if (byKey!.size === 0) retainedSessionHistories.delete(meta.retainDocKey);
}

function watchKey(node: string, address: InvocationAddress): string {
  return `${node}\0${address.environment}\0${address.invocation}`;
}

export const canvasOwnerProvider: ProjectOwnerProvider<OpenCanvas, ProjectHostContext> = {
  owner: "canvas.document",
  closeWhenUnused: true,
  async open(context, path) {
    let serviceRef: CanvasService | undefined;
    const store = canvasFileStore(context.boundary.root, path, {
      onSaved: () => {
        const rev = serviceRef?.snapshot().revision;
        context.notifyDocumentSaved?.("canvas.document", path, {
          ...(rev === undefined ? {} : { revision: rev }),
          savedAt: new Date().toISOString(),
        });
      },
    });
    const operations = new CanvasOperations(context);
    const initial = await store.read();
    const service = new CanvasService(store, initial, (before, after, commands) => operations.validate(before, after, commands));
    serviceRef = service;
    const retainKey = `${context.boundary.root}\0${path}`;
    const meta: CanvasMeta = { retainDocKey: retainKey, retainedKeys: new Set() };
    canvasMeta.set(service, meta);
    const existing = retainedSessionHistories.get(retainKey);
    if (existing !== undefined) {
      for (const [key, retained] of [...existing]) {
        if (retained.revision === initial.revision) {
          service.restoreSessionHistory(key, retained);
          meta.retainedKeys.add(key);
        }
        existing.delete(key);
      }
      if (existing.size === 0) retainedSessionHistories.delete(retainKey);
    }
    const lifetime = new AbortController();
    const runListeners = new Set<(change: CanvasChange) => void>();
    const watchers = new Map<string, {
      readonly controller: AbortController;
      readonly wakeRetry: () => void;
      readonly done: Promise<void>;
    }>();
    const settlementWaiters = new Map<string, Set<() => void>>();
    const timedOutUnavailable = new Set<string>();

    const notifySettlement = (key: string) => {
      const listeners = settlementWaiters.get(key);
      if (listeners === undefined) return;
      for (const wake of [...listeners]) wake();
    };

    const emitRuns = (nodeId: string) => {
      if (runListeners.size === 0) return;
      const change: CanvasChange = { revision: service.snapshot().revision, nodes: { [nodeId]: ["runs"] as const } };
      for (const listener of [...runListeners]) listener(change);
    };

    const watchFollowed = (
      key: string,
      nodeId: string,
      address: InvocationAddress,
      controller: AbortController,
      signal: AbortSignal,
    ) => {
      let retryController: AbortController | undefined;
      const wakeRetry = () => { retryController?.abort(); };
      const done = (async () => {
        let lastReported = Date.now();
        let retryMs = reconnectInitialMs;
        let lastTerminalRetryPhase: string | undefined;
        try {
          while (!signal.aborted) {
            try {
              const execution = await operations.executionClient(address.environment);
              let lastSignature: string | undefined;
              for await (const obs of execution.observe(address, { signal })) {
                const isRepeatedTerminalRetry = lastTerminalRetryPhase === obs.phase;
                if (!isRepeatedTerminalRetry) {
                  lastReported = Date.now();
                  retryMs = reconnectInitialMs;
                }
                const signature = `${obs.phase}:${obs.progress ?? ""}:${obs.failure?.code ?? ""}`;
                if (lastSignature !== undefined && signature !== lastSignature) {
                  emitRuns(nodeId);
                }
                lastSignature = signature;
                if (obs.phase === "complete" || obs.phase === "failed" || obs.phase === "cancelled") {
                  const outcome = await operations.reconcileNode(service, nodeId, address, signal);
                  emitRuns(nodeId);
                  if (outcome === "settled") return;
                  lastTerminalRetryPhase = obs.phase;
                  break;
                }
                lastTerminalRetryPhase = undefined;
              }
            } catch {
              if (signal.aborted) return;
              // Reconcile immediately on observe error (e.g. 404/released/expired on a reachable Environment).
              const outcome = await operations.reconcileNode(service, nodeId, address, signal).catch(() => "retry" as const);
              if (outcome === "settled") {
                emitRuns(nodeId);
                return;
              }
            }
            if (Date.now() - lastReported > unavailableWait) {
              timedOutUnavailable.add(key);
              return;
            }
            retryController = new AbortController();
            const retrySignal = AbortSignal.any([signal, retryController.signal]);
            await delay(retryMs, undefined, { signal: retrySignal, ref: false }).catch(() => undefined);
            const woken = retryController.signal.aborted && !signal.aborted;
            retryController = undefined;
            retryMs = woken ? reconnectInitialMs : Math.min(retryMs * 2, reconnectMaxMs);
          }
        } finally {
          if (watchers.get(key)?.controller === controller) {
            watchers.delete(key);
          }
          notifySettlement(key);
        }
      })();
      return { wakeRetry, done };
    };

    const syncWatchers = () => {
      if (lifetime.signal.aborted) return;
      const { document } = service.snapshot();
      const active = new Map<string, { readonly node: string; readonly address: InvocationAddress }>();
      for (const node of document.nodes) {
        if (!("recipe" in node)) continue;
        const pending = document.results[node.id]?.pending ?? [];
        for (const address of pending) {
          if (operations.isEnded(address)) continue;
          const key = watchKey(node.id, address);
          if (timedOutUnavailable.has(key)) continue;
          active.set(key, { node: node.id, address });
        }
      }
      for (const [key, entry] of watchers) {
        if (!active.has(key)) {
          entry.controller.abort();
          watchers.delete(key);
          notifySettlement(key);
        }
      }
      for (const [key, target] of active) {
        if (watchers.has(key)) continue;
        const controller = new AbortController();
        const combined = AbortSignal.any([lifetime.signal, controller.signal]);
        const { wakeRetry, done } = watchFollowed(key, target.node, target.address, controller, combined);
        watchers.set(key, { controller, wakeRetry, done });
      }
    };

    const wakeWatcher = (node: string, address: InvocationAddress) => {
      syncWatchers();
      watchers.get(watchKey(node, address))?.wakeRetry();
    };

    const stopServiceWatch = service.subscribe(() => syncWatchers());
    let observing: Promise<void> | undefined;
    const reconcile = () => observing ??= operations.reconcile(service, lifetime.signal)
      .finally(() => { observing = undefined; syncWatchers(); });
    syncWatchers();

    return {
      service, operations, reconcile, wakeWatcher,
      subscribeRuns(listener) {
        runListeners.add(listener);
        return () => { runListeners.delete(listener); };
      },
      async settled(node, address, signal) {
        const key = watchKey(node, address);
        const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal]);
        while (!combined.aborted) {
          wakeWatcher(node, address);
          if (timedOutUnavailable.has(key)) return;
          const state = await operations.settlement(service.snapshot().document, node, address);
          if (state === "settled") {
            await operations.waitReconciling(node, address);
            return;
          }
          if (!watchers.has(key)) {
            await service.refresh().catch(() => undefined);
            syncWatchers();
            if (!watchers.has(key)) return;
          }
          await new Promise<void>((resolveWait, rejectWait) => {
            const listeners = settlementWaiters.get(key) ?? new Set();
            const clear = () => {
              combined.removeEventListener("abort", onAbort);
              listeners.delete(wake);
              if (listeners.size === 0) settlementWaiters.delete(key);
            };
            const wake = () => { clear(); resolveWait(); };
            const onAbort = () => { clear(); rejectWait(combined.reason); };
            listeners.add(wake);
            settlementWaiters.set(key, listeners);
            combined.addEventListener("abort", onAbort, { once: true });
          });
        }
        signal?.throwIfAborted();
      },
      async close() {
        stopServiceWatch();
        lifetime.abort();
        for (const entry of watchers.values()) entry.controller.abort();
        await Promise.allSettled([...watchers.values()].map(entry => entry.done));
        watchers.clear();
        for (const key of [...settlementWaiters.keys()]) notifySettlement(key);
        await observing?.catch(() => undefined);
        if (meta.retainedKeys.size > 0) {
          const byKey = retainedSessionHistories.get(retainKey) ?? new Map<string, RetainedCanvasHistory>();
          for (const key of meta.retainedKeys) {
            const snapshot = service.exportSessionHistory(key, maxRetainedSteps);
            if (snapshot !== undefined) touchLru(byKey, key, snapshot, maxRetainedKeysPerDoc);
            else byKey.delete(key);
          }
          if (byKey.size > 0) touchLru(retainedSessionHistories, retainKey, byKey, maxRetainedDocs);
          else retainedSessionHistories.delete(retainKey);
        }
      },
    };
  },
  async observeState(canvas, context, path): Promise<ProjectDocumentStateObservation> {
    const info = await stat(join(context.boundary.root, path)).catch(() => undefined);
    const revision = canvas.service.snapshot().revision;
    if (info === undefined || !info.isFile()) return { exists: false, revision };
    return {
      exists: true,
      revision,
      savedAt: info.mtime.toISOString(),
    };
  },
  close(canvas) { return canvas.close(); },
};

export async function createNodeCanvas(project: ProjectHost, path: string, name: string): Promise<void> {
  if (!path.endsWith(".json")) throw new CanvasError("invalid-path", "Canvas path must end in .json.");
  const contents = encodeCanvas({ format: "hypit.canvas", id: "canvas-" + randomUUID(), name: text(name, "Canvas name"),
    nodes: [], layout: {}, results: {} });
  await writeNewDocument(await prepareProjectDestination(project.boundary.root, path), contents);
}

/** Ensures the project's canonical canvas file exists, lazily creating an empty board when absent. */
export async function ensureNodeCanvas(
  project: ProjectHost,
  path: string = projectCanvasFile,
  name: string = project.boundary.manifest.name,
): Promise<string> {
  try {
    return await canvasPath(project.boundary.root, path);
  } catch {
    try {
      await createNodeCanvas(project, path, name);
    } catch (error) {
      if (!(error instanceof CanvasError) || error.code !== "destination-exists") throw error;
    }
    return await canvasPath(project.boundary.root, path);
  }
}

export async function openNodeCanvas(
  project: ProjectHost,
  path: string = projectCanvasFile,
  options: { readonly historyKey?: string } = {},
) {
  const document = await canvasPath(project.boundary.root, path);
  const lease = await project.documents.open(canvasOwnerProvider, document);
  const { service, operations, reconcile, settled, wakeWatcher, subscribeRuns } = lease.service;
  try { await reconcile(); }
  catch (error) { lease.close(); throw error; }
  const retainedKey = options.historyKey;
  const session = retainedKey ?? randomUUID();
  if (retainedKey !== undefined) hydrateRetainedHistory(service, retainedKey);
  return {
    document,
    hasPending(): boolean {
      const results = service.snapshot().document.results;
      return Object.values(results).some(entry => (entry.pending?.length ?? 0) > 0);
    },
    close() {
      if (retainedKey === undefined) service.endSession(session);
      lease.close();
    },
    /** Wait for a run's write-back; the wait holds the document open after this caller closes. */
    async settled(node: string, address: InvocationAddress, signal?: AbortSignal) {
      const hold = await project.documents.open(canvasOwnerProvider, document);
      try { await settled(node, address, signal); } finally { hold.close(); }
    },
    /** Document changes from the Service, live run progress, and quote invalidation for cards that read Project Media when its Catalog changes. */
    subscribe(listener: (change: CanvasChange) => void) {
      const stopService = service.subscribe(listener);
      const stopRuns = subscribeRuns(listener);
      const stopMedia = project.subscribe(event => {
        if (event.kind !== "media.catalog") return;
        const { revision, document } = service.snapshot();
        const readers = mediaReaders(document, event.entries === undefined ? undefined : new Set(event.entries));
        if (readers.length > 0) listener({ revision, nodes: Object.fromEntries(readers.map(node => [node, ["request"] as const])) });
      });
      return () => { stopService(); stopRuns(); stopMedia(); };
    },
    history: () => service.history(session),
    undo: () => service.step(session, "undo"),
    redo: () => service.step(session, "redo"),
    async observe(value: unknown, locale?: string) {
      const input = record(value, "Canvas observation", ["kind", "node", "nodes", "model", "side", "environment", "endpoint", "refresh"]);
      switch (input.kind) {
        case "catalog": return { kind: "catalog" as const, ...await operations.catalog(locale),
          media: input.refresh === true ? await project.assets.refresh() : await project.assets.observe() };
        case "media": return { kind: "media" as const,
          media: input.refresh === true ? await project.assets.refresh() : await project.assets.observe() };
        case "board": return { kind: "board" as const, ...await service.refresh() };
        case "node": {
          const snapshot = await service.refresh();
          return { kind: "node" as const, revision: snapshot.revision, ...await operations.observeNode(snapshot.document, identity(input.node, "Node ID"), {
            ...(locale === undefined ? {} : { locale }),
            ...(input.environment === undefined ? {} : { environment: text(input.environment, "Environment") }),
            ...(input.endpoint === undefined ? {} : { endpoint: text(input.endpoint, "Endpoint") }),
          }) };
        }
        case "connection-models": {
          const snapshot = await service.refresh();
          return { kind: "connection-models" as const, revision: snapshot.revision,
            models: await operations.connectionModels(snapshot.document, identity(input.node, "Node ID"), input.side) };
        }
        case "model-change": {
          const snapshot = await service.refresh();
          return { kind: "model-change" as const, revision: snapshot.revision,
            dropped: await operations.previewModel(snapshot.document, identity(input.node, "Node ID"), input.model) };
        }
        case "history": {
          const snapshot = await service.refresh();
          return { kind: "history" as const, revision: snapshot.revision, ...await operations.history(snapshot.document, identity(input.node, "Node ID")) };
        }
        case "histories": {
          if (!Array.isArray(input.nodes)) throw new CanvasError("invalid-value", "Canvas histories observation requires a nodes array.");
          const nodeIds = [...new Set(input.nodes.map(id => identity(id, "Node ID")))];
          const snapshot = await service.refresh();
          const entries = Object.fromEntries(await Promise.all(nodeIds.map(async id => {
            const history = await operations.history(snapshot.document, id);
            return [id, history] as const;
          })));
          return { kind: "histories" as const, revision: snapshot.revision, entries };
        }
        default: throw new CanvasError("invalid-observation", "Unknown Canvas observation.");
      }
    },
    transact: (value: CanvasTransaction) => service.transact(value, session),
    async quote(value: unknown, signal?: AbortSignal) { return await operations.quote(await service.refresh(), value, signal); },
    async invoke(value: unknown, signal?: AbortSignal) {
      const receipt = await operations.invoke(service, value, signal);
      if (receipt.admission === "accepted" && typeof value === "object" && value !== null && "node" in value && typeof value.node === "string") {
        wakeWatcher(value.node, receipt.address);
      }
      return receipt;
    },
    async cancel(value: unknown) {
      const input = record(value, "Canvas cancellation", ["node", "address"]);
      return await operations.cancel((await service.refresh()).document, identity(input.node, "Node ID"), readAddress(input.address));
    },
  };
}

export type NodeCanvas = Awaited<ReturnType<typeof openNodeCanvas>>;
export type CanvasObservation = Awaited<ReturnType<NodeCanvas["observe"]>>;
