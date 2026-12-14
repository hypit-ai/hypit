import { useSyncExternalStore } from "react";
import type { CanvasChange, CanvasCommand, CanvasCurrent, CanvasNode, CanvasSelection, MediaReference } from "@hypit/canvas";
import type { InvocationAddress } from "@hypit/execution";
import type {
  CanvasAdoptionReceipt, CanvasAdoptionRequest, CanvasCancelReceipt, CanvasCommandReceipt, CanvasHistoryReceipt, CanvasInvokeReceipt, CanvasInvokeRequest,
  CanvasMediaLibraryProjection, CanvasMediaVariant,
  CanvasObservationRequest, CanvasQuoteReceipt, CanvasQuoteRequest,
  CanvasStudioCatalog, CanvasStudioEvent, CanvasStudioObservation, ProjectMediaAssetEdit, ProjectMediaLibraryEdit,
} from "@hypit/canvas/session/protocol";
import { getActiveLocale } from "../shared/i18n.js";
import { canvasT } from "./i18n.js";

type Board = Extract<CanvasStudioObservation, { kind: "board" }>;
export type History = Extract<CanvasStudioObservation, { kind: "history" }>;
/** Where a node's request runs: the author's choice for this session, or the Host default its last quote reported. */
export type ExecutionTarget = { readonly environment: string; readonly endpoint: string; readonly chosen: boolean };
/** Per-card counters of changes the Host announced: what a card's quote and run history were last read against. */
export type Epochs = { readonly all: number; readonly request: Readonly<Record<string, number>>; readonly runs: Readonly<Record<string, number>> };
export type LocalSnapshot = {
  board?: Board;
  epochs: Epochs;
  catalog?: CanvasStudioCatalog;
  targets: Readonly<Record<string, ExecutionTarget>>;
  busy: boolean;
  notice: { message: string; problem: boolean };
};

const listeners = new Set<() => void>();
let state: LocalSnapshot = { epochs: { all: 0, request: {}, runs: {} }, targets: {}, busy: false, notice: { message: "", problem: false } };
let queue: Promise<unknown> = Promise.resolve();
let pending = 0, boardRead = 0, catalogRead = 0;
let sessionBase = "/";
let manageDocumentTitle = true;

function normalizeBase(base: string): string {
  return base.endsWith("/") ? base : `${base}/`;
}

export function configureCanvasSession(options: {
  readonly apiBase?: string;
  readonly manageDocumentTitle?: boolean;
}): void {
  if (options.apiBase !== undefined) sessionBase = normalizeBase(options.apiBase);
  if (options.manageDocumentTitle !== undefined) manageDocumentTitle = options.manageDocumentTitle;
}

export function resolveSessionUrl(route: string): string {
  if (/^[a-z][a-z0-9+.-]*:/iu.test(route) || route.startsWith("/")) return route;
  return `${sessionBase}${route.replace(/^\/+/u, "")}`;
}

function apiUrl(route: string): string {
  return `${sessionBase}api/${route.replace(/^\/+/u, "")}`;
}

function resetState(): void {
  boardRead += 1;
  catalogRead += 1;
  pending = 0;
  blockingPending = 0;
  queue = Promise.resolve();
  if (retryTimer !== undefined) {
    window.clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  state = { epochs: { all: 0, request: {}, runs: {} }, targets: {}, busy: false, notice: { message: "", problem: false } };
  for (const receive of listeners) receive();
}

function update(next: Partial<LocalSnapshot>) {
  state = { ...state, ...next };
  for (const receive of listeners) receive();
}

function subscribe(receive: () => void) { listeners.add(receive); return () => { listeners.delete(receive); }; }
export function useCanvasSession() { return useSyncExternalStore(subscribe, () => state); }

export class RequestError extends Error {
  constructor(message: string, readonly code?: string, readonly category?: string) { super(message); }
}

async function request<Result>(route: string, body: unknown, signal?: AbortSignal): Promise<Result> {
  const response = await fetch(apiUrl(route), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  const value = await response.json() as Result & { error?: string; code?: string; category?: string };
  if (!response.ok) throw new RequestError(value.error ?? canvasT("session.requestFailed"), value.code, value.category);
  return value;
}

export function observe(input: CanvasObservationRequest) {
  return request<CanvasStudioObservation>("observe?" + new URLSearchParams({ locale: getActiveLocale() }), input);
}

export function setTarget(node: string, target: ExecutionTarget | undefined) {
  const current = state.targets[node];
  if (current?.environment === target?.environment && current?.endpoint === target?.endpoint && current?.chosen === target?.chosen) return;
  const { [node]: _previous, ...targets } = state.targets;
  update({ targets: target === undefined ? targets : { ...targets, [node]: target } });
}

/** The target a request for this node names: the author's choice, or none so the Host applies its default rule. */
export function requestedTarget(node: string): { readonly environment?: string; readonly endpoint?: string } {
  const target = state.targets[node];
  return target?.chosen ? { environment: target.environment, endpoint: target.endpoint } : {};
}

export function notify(message: string, problem = false) { update({ notice: { message, problem } }); }
export function report(error: unknown) { notify(error instanceof Error ? error.message : String(error), true); }

/** A Host that cannot serve a request now is retried quietly; reads are safe to repeat. */
let retryTimer: number | undefined;
function retryReads() {
  if (retryTimer !== undefined) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = undefined;
    void refreshBoard().catch(report);
    void refreshCatalog().catch(report);
  }, 3000);
}

export const requestEpoch = (epochs: Epochs, node: string) => `${epochs.all}:${epochs.request[node] ?? 0}`;
export const runsEpoch = (epochs: Epochs, node: string) => `${epochs.all}:${epochs.runs[node] ?? 0}`;

function announce(change: CanvasChange) {
  const { epochs } = state;
  if (change.nodes === "all") { update({ epochs: { ...epochs, all: epochs.all + 1 } }); return; }
  const request = { ...epochs.request }, runs = { ...epochs.runs };
  for (const [node, facets] of Object.entries(change.nodes)) {
    if (facets.includes("request")) request[node] = (request[node] ?? 0) + 1;
    if (facets.includes("runs")) runs[node] = (runs[node] ?? 0) + 1;
  }
  update({ epochs: { all: epochs.all, request, runs } });
}

async function refreshBoard() {
  const sequence = ++boardRead;
  const value = await observe({ kind: "board" });
  if (value.kind !== "board" || sequence !== boardRead) return;
  if (state.board?.revision === value.revision) return value;
  update({ board: value });
  if (manageDocumentTitle) document.title = value.document.name + " / Hypit Canvas";
  return value;
}

export async function refreshCatalog(readFreshMedia = false) {
  const sequence = ++catalogRead;
  const value = await observe({ kind: "catalog", ...(readFreshMedia ? { refresh: true } : {}) });
  if (value.kind === "catalog" && sequence === catalogRead) update({ catalog: value });
}

export async function refresh() {
  await queue;
  try { await Promise.all([refreshBoard(), refreshCatalog()]); notify(""); }
  catch (error) { report(error); }
}

export function startSession(): () => void {
  resetState();
  const events = new EventSource(apiUrl("events"));
  let attached = false;
  events.addEventListener("change", (event: MessageEvent<string>) => {
    const change = JSON.parse(event.data) as CanvasStudioEvent;
    if (change.kind === "media" || change.kind === "media-library") { void refreshCatalog().catch(report); return; }
    announce(change);
    const authored = change.nodes === "all" || Object.values(change.nodes).some(facets => facets.includes("document"));
    if (authored && pending === 0 && change.revision !== state.board?.revision) void refreshBoard().catch(report);
  });
  events.addEventListener("ready", () => {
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
    if (!attached && state.board === undefined) {
      notify(canvasT("session.hostUnavailable"), true);
    }
  });
  const close = () => {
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
}

let blockingPending = 0;

function serialized<Result>(run: () => Promise<Result>, quiet = false): Promise<Result> {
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
}

function boardNow() {
  if (!state.board) throw new Error(canvasT("session.stillOpening"));
  return state.board;
}

function transact(commands: CanvasCommand[], expectedRevision: string) {
  return request<CanvasCommandReceipt>("command", { expectedRevision, commands });
}

export function commit(commands: CanvasCommand[], revision?: string, options?: { readonly quiet?: boolean }) {
  if (!commands.length) return Promise.resolve();
  const quiet = options?.quiet === true;
  return serialized(async () => {
    await transact(commands, quiet ? boardNow().revision : (revision ?? boardNow().revision));
    await refreshBoard();
    if (!quiet) notify("");
  }, quiet);
}

/** Undo and redo belong to this window's Canvas session on the Host; another caller's later edit blocks the step. */
export function editHistory(direction: "undo" | "redo") {
  return serialized(async () => {
    const result = await request<CanvasHistoryReceipt>("history/" + direction, {});
    if (result.nodes.length > 0) await refreshBoard();
  });
}

export async function importMedia(file: File, folder?: string | null): Promise<MediaReference> {
  const params = new URLSearchParams({ name: file.name });
  if (folder) params.set("folder", folder);
  const response = await fetch(apiUrl("media/import?" + params), {
    method: "POST",
    body: file,
  });
  const value = await response.json() as { reference: MediaReference; error?: string; code?: string; category?: string };
  if (!response.ok) throw new RequestError(value.error ?? canvasT("session.mediaImportFailed"), value.code, value.category);
  return value.reference;
}

export async function editMediaLibrary(edit: ProjectMediaLibraryEdit): Promise<CanvasMediaLibraryProjection> {
  const result = await request<CanvasMediaLibraryProjection>("media/library", edit);
  await refreshCatalog();
  return result;
}

export async function editMediaAsset(edit: ProjectMediaAssetEdit): Promise<void> {
  await request<unknown>("media/asset", edit);
  await refreshCatalog();
}

function resolveCanvasMediaBase(): string {
  if (typeof window !== "undefined") {
    const fromRoute = /^\/projects\/([^/]+)/u.exec(window.location.pathname);
    if (fromRoute?.[1] !== undefined) {
      return `/api/projects/${encodeURIComponent(decodeURIComponent(fromRoute[1]))}/canvas-media`;
    }
  }
  return apiUrl("canvas-media");
}

/**
 * Deterministic, session-independent URL for Canvas media & AI outputs.
 * Uses the project-scoped immutable cache route (`/api/projects/:id/canvas-media`) when running
 * inside Unified Studio so browser HTTP Disk Cache hits across reloads and restarts.
 */
export function canvasMediaUrl(
  input:
    | { readonly kind: "media"; readonly path: string; readonly version?: string | undefined; readonly variant?: CanvasMediaVariant }
    | { readonly kind: "output"; readonly node: string; readonly selection: CanvasSelection; readonly version?: string | undefined; readonly variant?: CanvasMediaVariant },
): string {
  const params = new URLSearchParams();
  params.set("kind", input.kind);
  params.set("variant", input.variant ?? "original");
  if (input.kind === "media") {
    params.set("path", input.path);
  } else {
    params.set("node", input.node);
    params.set("env", input.selection.address.environment);
    params.set("inv", input.selection.address.invocation);
    params.set("out", input.selection.output);
    params.set("res", input.selection.resource);
  }
  if (input.version !== undefined && input.version.length > 0) {
    params.set("v", input.version);
  }
  return `${resolveCanvasMediaBase()}?${params.toString()}`;
}

export async function quote(input: CanvasQuoteRequest, signal?: AbortSignal) {
  await queue;
  return request<CanvasQuoteReceipt>("quote", input, signal);
}

export function invoke(input: Omit<CanvasInvokeRequest, "expectedRevision"> & { readonly expectedRevision?: string }) {
  return serialized(async () => {
    const result = await request<CanvasInvokeReceipt>("invocations", {
      ...input, expectedRevision: input.expectedRevision ?? boardNow().revision, invocation: input.invocation ?? crypto.randomUUID(),
    });
    await refreshBoard();
    return result;
  });
}

export async function cancel(node: string, address: InvocationAddress) {
  const receipt = await request<CanvasCancelReceipt>("invocations/cancel", { node, address });
  // The run keeps going when its Endpoint cannot stop it; say so instead of leaving the click unanswered.
  if (receipt.cancellation === "unsupported") notify(canvasT("session.cancelUnsupported"), true);
  else if (receipt.cancellation === "too-late") notify(canvasT("session.cancelTooLate"), true);
  else if (receipt.cancellation === "failed") notify(canvasT("session.cancelFailed"), true);
  return receipt;
}

export async function adopt(requestBody: CanvasAdoptionRequest) {
  const receipt = await request<CanvasAdoptionReceipt>("adoptions", requestBody);
  await refreshCatalog();
  notify(canvasT("session.addedToProjectMedia", { path: receipt.reference.path }));
  return receipt.reference;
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
