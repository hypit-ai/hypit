import { createContext, useContext, useSyncExternalStore } from "react";
import type { CanvasChange, CanvasCurrent, CanvasNode, CanvasSelection, MediaReference } from "@hypit/canvas";
import type { InvocationAddress } from "@hypit/execution";
import type {
  CanvasAdoptionReceipt, CanvasAdoptionRequest, CanvasCancelReceipt, CanvasHistoryReceipt, CanvasInvokeReceipt,
  CanvasMediaLibraryProjection, CanvasMediaVariant,
  CanvasObservationRequest, CanvasQuoteReceipt, CanvasQuoteRequest,
  CanvasStudioCatalog, CanvasStudioEvent, CanvasStudioObservation, CanvasStudioOperation, CanvasStudioOperationReceipt,
  ProjectMediaAssetEdit, ProjectMediaLibraryEdit,
} from "@hypit/canvas/session/protocol";
import {
  ApplicationApiError,
  editProjectMediaAsset,
  editProjectMediaLibrary,
  importProjectMediaFile,
} from "../api.js";
import { getActiveLocale } from "../shared/i18n.js";
import { canvasT } from "./i18n.js";

type Board = Extract<CanvasStudioObservation, { kind: "board" }>;
export type History = Extract<CanvasStudioObservation, { kind: "history" }>;
/** Per-card counters of changes the Host announced: what a card's quote and run history were last read against. */
export type Epochs = { readonly all: number; readonly request: Readonly<Record<string, number>>; readonly runs: Readonly<Record<string, number>> };
export type LocalSnapshot = {
  board?: Board;
  epochs: Epochs;
  catalog?: CanvasStudioCatalog;
  busy: boolean;
  notice: { message: string; problem: boolean };
};

export class RequestError extends Error {
  constructor(message: string, readonly code?: string, readonly category?: string) { super(message); }
}

export const requestEpoch = (epochs: Epochs, node: string) => `${epochs.all}:${epochs.request[node] ?? 0}`;
export const runsEpoch = (epochs: Epochs, node: string) => `${epochs.all}:${epochs.runs[node] ?? 0}`;

export function canInvoke(receipt: CanvasQuoteReceipt | undefined) {
  return receipt !== undefined && receipt.needs.length === 0 && receipt.quoteId !== undefined
    && receipt.quote !== undefined && receipt.quote.kind !== "unavailable";
}

export function currentSelection(current?: CanvasCurrent): CanvasSelection | undefined {
  if (current?.kind !== "resource") return undefined;
  const { kind: _kind, ...selection } = current;
  return selection;
}

export const selectionIs = (first: CanvasSelection | undefined, second: CanvasSelection) =>
  first?.address.environment === second.address.environment && first.address.invocation === second.address.invocation
  && first.output === second.output && first.resource === second.resource;

export type Recipe = Extract<CanvasNode, { recipe: unknown }>;

/**
 * Deterministic, session-independent URL for Project Media assets (`assets/`).
 * Served directly by the Media owner route `/api/projects/:id/assets/media` so browser HTTP
 * disk cache hits across reloads without attaching a Canvas session.
 */
export function assetMediaUrl(projectId: string, input: {
  readonly path: string;
  readonly version?: string | undefined;
  readonly variant?: CanvasMediaVariant;
}): string {
  if (projectId.length === 0) {
    throw new Error("Canvas session requires projectId to build Project Media URLs.");
  }
  const params = new URLSearchParams();
  params.set("path", input.path);
  params.set("variant", input.variant ?? "original");
  if (input.version !== undefined && input.version.length > 0) {
    params.set("v", input.version);
  }
  return `/api/projects/${encodeURIComponent(projectId)}/assets/media?${params.toString()}`;
}

/**
 * Deterministic, session-independent URL for Canvas AIGC Publication outputs (`variant=poster|original`).
 * Served at `/api/projects/:id/canvas/output` so immutable HTTP disk cache hits across reloads.
 */
export function canvasOutputUrl(projectId: string, input: {
  readonly node: string;
  readonly selection: CanvasSelection;
  readonly version?: string | undefined;
  readonly variant?: CanvasMediaVariant;
}): string {
  if (projectId.length === 0) {
    throw new Error("Canvas session requires projectId to build Canvas output URLs.");
  }
  const params = new URLSearchParams();
  params.set("node", input.node);
  params.set("env", input.selection.address.environment);
  params.set("inv", input.selection.address.invocation);
  params.set("out", input.selection.output);
  params.set("res", input.selection.resource);
  params.set("variant", input.variant ?? "original");
  if (input.version !== undefined && input.version.length > 0) {
    params.set("v", input.version);
  }
  return `/api/projects/${encodeURIComponent(projectId)}/canvas/output?${params.toString()}`;
}

function normalizeBase(base: string): string {
  return base.endsWith("/") ? base : `${base}/`;
}

export type CanvasSessionClientOptions = {
  readonly projectId: string;
  readonly apiBase: string;
  readonly manageDocumentTitle?: boolean;
};

export type CanvasSessionClient = {
  readonly projectId: string;
  readonly apiBase: string;
  readonly subscribe: (receive: () => void) => () => void;
  readonly getSnapshot: () => LocalSnapshot;
  readonly resolveSessionUrl: (route: string) => string;
  readonly assetMediaUrl: (input: { readonly path: string; readonly version?: string | undefined; readonly variant?: CanvasMediaVariant }) => string;
  readonly canvasOutputUrl: (input: { readonly node: string; readonly selection: CanvasSelection; readonly version?: string | undefined; readonly variant?: CanvasMediaVariant }) => string;
  readonly start: () => () => void;
  readonly observe: (input: CanvasObservationRequest) => Promise<CanvasStudioObservation>;
  readonly notify: (message: string, problem?: boolean) => void;
  readonly report: (error: unknown) => void;
  readonly refreshCatalog: (readFreshMedia?: boolean) => Promise<void>;
  readonly refresh: () => Promise<void>;
  readonly operate: (
    operation: CanvasStudioOperation,
    options?: { readonly quiet?: boolean },
  ) => Promise<CanvasStudioOperationReceipt>;
  readonly editHistory: (direction: "undo" | "redo") => Promise<void>;
  readonly importMedia: (file: File, folder?: string | null) => Promise<MediaReference>;
  readonly editMediaLibrary: (edit: ProjectMediaLibraryEdit) => Promise<CanvasMediaLibraryProjection>;
  readonly editMediaAsset: (edit: ProjectMediaAssetEdit) => Promise<void>;
  readonly quote: (input: CanvasQuoteRequest, signal?: AbortSignal) => Promise<CanvasQuoteReceipt>;
  readonly invoke: (node: string, receipt: CanvasQuoteReceipt) => Promise<CanvasInvokeReceipt>;
  readonly cancel: (node: string, address: InvocationAddress) => Promise<CanvasCancelReceipt>;
  readonly adopt: (requestBody: CanvasAdoptionRequest) => Promise<MediaReference>;
};

export function createCanvasSessionClient(options: CanvasSessionClientOptions): CanvasSessionClient {
  const projectId = options.projectId;
  const sessionBase = normalizeBase(options.apiBase);
  const manageDocumentTitle = options.manageDocumentTitle ?? false;

  const listeners = new Set<() => void>();
  let state: LocalSnapshot = { epochs: { all: 0, request: {}, runs: {} }, busy: false, notice: { message: "", problem: false } };
  let queue: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let blockingPending = 0;
  let boardRead = 0;
  let catalogRead = 0;
  let retryTimer: number | undefined;
  let disposed = false;

  const resolveSessionUrl = (route: string): string => {
    if (/^[a-z][a-z0-9+.-]*:/iu.test(route) || route.startsWith("/")) return route;
    return `${sessionBase}${route.replace(/^\/+/u, "")}`;
  };

  const apiUrl = (route: string): string => `${sessionBase}api/${route.replace(/^\/+/u, "")}`;

  const update = (next: Partial<LocalSnapshot>) => {
    if (disposed) return;
    state = { ...state, ...next };
    for (const receive of listeners) receive();
  };

  const subscribe = (receive: () => void) => {
    listeners.add(receive);
    return () => { listeners.delete(receive); };
  };

  const getSnapshot = () => state;

  const request = async <Result>(route: string, body: unknown, signal?: AbortSignal): Promise<Result> => {
    const response = await fetch(apiUrl(route), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    const value = await response.json() as Result & { error?: string; code?: string; category?: string };
    if (!response.ok) throw new RequestError(value.error ?? canvasT("session.requestFailed"), value.code, value.category);
    return value;
  };

  const observe = (input: CanvasObservationRequest) =>
    request<CanvasStudioObservation>("observe?" + new URLSearchParams({ locale: getActiveLocale() }), input);

  const notify = (message: string, problem = false) => { update({ notice: { message, problem } }); };
  const report = (error: unknown) => { notify(error instanceof Error ? error.message : String(error), true); };

  const announce = (change: CanvasChange) => {
    const { epochs } = state;
    if (change.nodes === "all") { update({ epochs: { ...epochs, all: epochs.all + 1 } }); return; }
    const req = { ...epochs.request }, runs = { ...epochs.runs };
    for (const [node, facets] of Object.entries(change.nodes)) {
      if (facets.includes("request")) req[node] = (req[node] ?? 0) + 1;
      if (facets.includes("runs")) runs[node] = (runs[node] ?? 0) + 1;
    }
    update({ epochs: { all: epochs.all, request: req, runs } });
  };

  const refreshBoard = async () => {
    const sequence = ++boardRead;
    const value = await observe({ kind: "board" });
    if (disposed || value.kind !== "board" || sequence !== boardRead) return;
    if (state.board?.revision === value.revision) return value;
    update({ board: value });
    if (manageDocumentTitle) document.title = value.document.name + " / Hypit Canvas";
    return value;
  };

  const refreshCatalog = async (readFreshMedia = false) => {
    const sequence = ++catalogRead;
    const value = await observe({ kind: "catalog", ...(readFreshMedia ? { refresh: true } : {}) });
    if (!disposed && value.kind === "catalog" && sequence === catalogRead) update({ catalog: value });
  };

  const retryReads = () => {
    if (disposed || retryTimer !== undefined) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = undefined;
      if (disposed) return;
      void refreshBoard().catch(report);
      void refreshCatalog().catch(report);
    }, 3000);
  };

  const refresh = async () => {
    await queue;
    try { await Promise.all([refreshBoard(), refreshCatalog()]); notify(""); }
    catch (error) { report(error); }
  };

  const start = (): (() => void) => {
    disposed = false;
    const events = new EventSource(apiUrl("events"));
    let attached = false;
    events.addEventListener("change", (event: MessageEvent<string>) => {
      if (disposed) return;
      const change = JSON.parse(event.data) as CanvasStudioEvent;
      if (change.kind === "media" || change.kind === "media-library") { void refreshCatalog().catch(report); return; }
      announce(change);
      const authored = change.nodes === "all" || Object.values(change.nodes).some(facets => facets.includes("document"));
      if (authored && pending === 0 && change.revision !== state.board?.revision) void refreshBoard().catch(report);
    });
    events.addEventListener("ready", () => {
      if (disposed) return;
      if (state.notice?.problem) notify("");
      if (!attached) {
        attached = true;
        // Single initial attach read after SSE subscription is live: avoids duplicate board fetches
        // and guarantees no changes are missed between initial read and event subscription.
        void refreshCatalog(true).catch(report);
        void refreshBoard().catch(report);
        return;
      }
      if (!pending) {
        void refreshCatalog().catch(report);
        void refreshBoard().catch(report);
      }
    });
    events.addEventListener("error", () => {
      if (disposed) return;
      if (!attached && state.board === undefined) {
        notify(canvasT("session.hostUnavailable"), true);
      }
    });
    const close = () => {
      disposed = true;
      events.close();
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
    window.addEventListener("pagehide", close, { once: true });
    return () => {
      window.removeEventListener("pagehide", close);
      close();
    };
  };

  const serialized = <Result>(run: () => Promise<Result>, quiet = false): Promise<Result> => {
    pending++;
    if (!quiet) {
      blockingPending++;
      update({ busy: true });
    }
    const result = queue.then(async () => {
      try { return await run(); }
      catch (error) {
        if (error instanceof RequestError) {
          if (error.category === "conflict" || error.category === "precondition") await refreshBoard().catch(report);
          if (error.category === "unauthorized") {
            notify(canvasT("session.authExpired"), true);
            throw error;
          }
          if (error.category === "unavailable") {
            notify(canvasT("session.hostUnavailable"), true);
            retryReads();
            throw error;
          }
        }
        report(error);
        throw error;
      }
    }).finally(() => {
      pending--;
      if (!quiet) {
        blockingPending--;
        if (!blockingPending) update({ busy: false });
      }
    });
    queue = result.catch(() => {});
    return result;
  };

  const boardNow = () => {
    if (!state.board) throw new Error(canvasT("session.stillOpening"));
    return state.board;
  };

  const operate = (
    operation: CanvasStudioOperation,
    operateOptions?: { readonly quiet?: boolean },
  ): Promise<CanvasStudioOperationReceipt> => {
    const quiet = operateOptions?.quiet === true;
    return serialized(async () => {
      const payload: CanvasStudioOperation = {
        ...operation,
        expectedRevision: quiet ? boardNow().revision : (operation.expectedRevision ?? boardNow().revision),
      };
      const receipt = await request<CanvasStudioOperationReceipt>("operate", payload);
      await refreshBoard();
      if (!quiet) notify("");
      return receipt;
    }, quiet);
  };

  const editHistory = (direction: "undo" | "redo") =>
    serialized(async () => {
      const result = await request<CanvasHistoryReceipt>("history/" + direction, {});
      if (result.nodes.length > 0) await refreshBoard();
    });

  const importMedia = async (file: File, folder?: string | null): Promise<MediaReference> => {
    try {
      const result = await importProjectMediaFile(projectId, file, folder);
      return result.reference;
    } catch (error) {
      if (error instanceof ApplicationApiError) {
        throw new RequestError(error.message || canvasT("session.mediaImportFailed"), error.code, error.category);
      }
      throw error;
    }
  };

  const editMediaLibrary = async (edit: ProjectMediaLibraryEdit): Promise<CanvasMediaLibraryProjection> => {
    try {
      const result = await editProjectMediaLibrary(projectId, edit);
      await refreshCatalog();
      return result;
    } catch (error) {
      if (error instanceof ApplicationApiError) {
        throw new RequestError(error.message, error.code, error.category);
      }
      throw error;
    }
  };

  const editMediaAsset = async (edit: ProjectMediaAssetEdit): Promise<void> => {
    try {
      await editProjectMediaAsset(projectId, edit);
      await refreshCatalog();
    } catch (error) {
      if (error instanceof ApplicationApiError) {
        throw new RequestError(error.message, error.code, error.category);
      }
      throw error;
    }
  };

  const quote = async (input: CanvasQuoteRequest, signal?: AbortSignal) => {
    await queue;
    return request<CanvasQuoteReceipt>("quote", input, signal);
  };

  const invoke = (node: string, receipt: CanvasQuoteReceipt) => {
    const { quote: q, quoteId, revision } = receipt;
    if (!canInvoke(receipt) || !q) throw new Error(receipt.needs[0]?.message ?? canvasT("board.completeRequiredInputs"));
    return serialized(async () => {
      const result = await request<CanvasInvokeReceipt>("invocations", {
        node, environment: q.environment, endpoint: q.endpoint, expectedQuote: quoteId,
        expectedRevision: revision, invocation: crypto.randomUUID(),
      });
      await refreshBoard();
      return result;
    });
  };

  const cancel = async (node: string, address: InvocationAddress) => {
    const receipt = await request<CanvasCancelReceipt>("invocations/cancel", { node, address });
    // The run keeps going when its Endpoint cannot stop it; say so instead of leaving the click unanswered.
    if (receipt.cancellation === "unsupported") notify(canvasT("session.cancelUnsupported"), true);
    else if (receipt.cancellation === "too-late") notify(canvasT("session.cancelTooLate"), true);
    else if (receipt.cancellation === "failed") notify(canvasT("session.cancelFailed"), true);
    return receipt;
  };

  const adopt = async (requestBody: CanvasAdoptionRequest) => {
    const receipt = await request<CanvasAdoptionReceipt>("adoptions", requestBody);
    await refreshCatalog();
    notify(canvasT("session.addedToProjectMedia", { path: receipt.reference.path }));
    return receipt.reference;
  };

  return {
    projectId,
    apiBase: sessionBase,
    subscribe,
    getSnapshot,
    resolveSessionUrl,
    assetMediaUrl: input => assetMediaUrl(projectId, input),
    canvasOutputUrl: input => canvasOutputUrl(projectId, input),
    start,
    observe,
    notify,
    report,
    refreshCatalog,
    refresh,
    operate,
    editHistory,
    importMedia,
    editMediaLibrary,
    editMediaAsset,
    quote,
    invoke,
    cancel,
    adopt,
  };
}

export const CanvasSessionContext = createContext<CanvasSessionClient | null>(null);

export function useCanvasSessionClient(): CanvasSessionClient {
  const client = useContext(CanvasSessionContext);
  if (client === null) {
    throw new Error("CanvasSessionContext is not mounted.");
  }
  return client;
}

export function useCanvasSession(): LocalSnapshot {
  const client = useCanvasSessionClient();
  return useSyncExternalStore(client.subscribe, client.getSnapshot);
}
