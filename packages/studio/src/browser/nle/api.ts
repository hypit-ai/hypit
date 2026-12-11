import type { NleEditingSurfaceCommand } from "@hypit/nle/surface";
import type { ProjectMediaAssetEdit, ProjectMediaLibraryEdit } from "@hypit/media/asset/service";
import { getActiveLocale } from "../shared/i18n.js";
import { nleT } from "./i18n.js";
import type {
  NleStudioActionObservation,
  NleStudioActionRequest,
  NleStudioBatchObservationResult,
  NleStudioErrorResponse,
  NleStudioEvent,
  NleStudioObservation,
  NleStudioObservationRequest,
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
  NleStudioPreviewProjection,
  NleStudioRenderSegmentsProjection,
  NleStudioSingleObservationRequest,
} from "@hypit/nle/session/protocol";
import type { NleStudioPreviewTier } from "@hypit/nle/session/shared";

const recentActionCompletions = new Set<string>();
const actionWaiters = new Map<string, () => void>();
let actionEventConnection = 0;
let studioApiBase = "";
let studioSurfaceId: string | undefined;

function normalizeStudioBase(base: string): string {
  if (base.length === 0) return "";
  return base.endsWith("/") ? base : `${base}/`;
}

export function configureStudioApi(options: { readonly apiBase?: string; readonly surfaceId?: string }): void {
  if (options.apiBase !== undefined) studioApiBase = normalizeStudioBase(options.apiBase);
  studioSurfaceId = options.surfaceId;
}

export function resolveStudioUrl(path: string): string {
  if (studioApiBase.length === 0 || /^(?:[a-z][a-z0-9+.-]*:|\/)/iu.test(path)) return path;
  return `${studioApiBase}${path.replace(/^\/+/u, "")}`;
}

export function studioProjectId(): string | undefined {
  const fromApi = /^\/api\/projects\/([^/]+)\//u.exec(studioApiBase);
  if (fromApi?.[1] !== undefined) return decodeURIComponent(fromApi[1]);
  if (typeof window !== "undefined") {
    const fromRoute = /^\/projects\/([^/]+)/u.exec(window.location.pathname);
    if (fromRoute?.[1] !== undefined) return decodeURIComponent(fromRoute[1]);
  }
  return undefined;
}

export type StudioGlobalLibraryLocalizedText = string | Readonly<Record<string, string>>;

export function resolveLibraryText(
  value: StudioGlobalLibraryLocalizedText | undefined,
  locale?: string,
): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  const requested = locale?.trim();
  if (requested) {
    const exact = value[requested];
    if (typeof exact === "string" && exact.length > 0) return exact;
    const base = requested.split(/[-_]/u)[0]?.toLowerCase();
    if (base) {
      for (const [key, text] of Object.entries(value)) {
        if (key.toLowerCase() === base || key.toLowerCase().startsWith(`${base}-`)) {
          if (typeof text === "string" && text.length > 0) return text;
        }
      }
    }
  }
  if (typeof value.en === "string" && value.en.length > 0) return value.en;
  const first = Object.values(value).find(entry => typeof entry === "string" && entry.length > 0);
  return first ?? "";
}

export type StudioGlobalLibraryPackage = {
  readonly version: string;
  readonly bundled?: boolean;
  readonly tarballUrl?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly minEngineVersion?: string;
  readonly resident: boolean;
  readonly incompatible?: boolean;
};

export type StudioGlobalLibrarySubcategory = {
  readonly id: string;
  readonly label: StudioGlobalLibraryLocalizedText;
};

export type StudioGlobalLibraryCardOverrides = {
  readonly name?: StudioGlobalLibraryLocalizedText;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly duration?: import("@hypit/temporal/algebra").ExactTemporalValue;
  readonly layout?: import("@hypit/nle").NlePictureLayout;
  readonly controlTime?: import("@hypit/nle").NleProcessControlTime;
  readonly activeRange?: import("@hypit/temporal/algebra").TemporalRange;
  readonly assets?: Readonly<Record<string, string>>;
};

export type StudioGlobalLibraryPackageCard = {
  readonly id: string;
  readonly kind: "component" | "process" | "adjust" | "transition";
  readonly package: string;
  readonly offering: string;
  readonly version: string;
  readonly medium?: "picture" | "audio";
  readonly scopes?: readonly ("item" | "track" | "bus")[];
  readonly onItem?: "picture" | "audio";
  readonly category: string;
  readonly subcategories?: readonly string[];
  readonly title: StudioGlobalLibraryLocalizedText;
  readonly description?: StudioGlobalLibraryLocalizedText;
  readonly tags?: readonly string[];
  readonly preview?: { readonly poster?: string; readonly motion?: string; readonly audio?: string };
  readonly overrides?: StudioGlobalLibraryCardOverrides;
  readonly bundled?: boolean;
  readonly resident: boolean;
  readonly incompatible?: boolean;
};

export type StudioGlobalLibraryAssetObject = {
  readonly kind: "video" | "image" | "audio" | "lut" | "font" | "lottie" | "model-3d" | "data";
  readonly name: string;
  readonly url: string;
  readonly mediaType?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly alpha?: boolean;
  readonly bpm?: number;
  readonly loopable?: boolean;
  readonly license?: string;
  readonly resident: boolean;
};

export type StudioGlobalLibraryAssetCard = {
  readonly id: string;
  readonly kind: "asset";
  readonly asset: string;
  readonly assetKind: StudioGlobalLibraryAssetObject["kind"];
  readonly category: "asset" | "audio";
  readonly subcategories?: readonly string[];
  readonly title: StudioGlobalLibraryLocalizedText;
  readonly description?: StudioGlobalLibraryLocalizedText;
  readonly tags?: readonly string[];
  readonly preview?: { readonly poster?: string; readonly motion?: string; readonly audio?: string };
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
  readonly resident: boolean;
};

export type StudioGlobalLibraryCard = StudioGlobalLibraryPackageCard | StudioGlobalLibraryAssetCard;

export type StudioGlobalLibraryProjection = {
  readonly source: "snapshot" | "cache" | "remote";
  readonly updatedAt?: string;
  readonly packages: Readonly<Record<string, StudioGlobalLibraryPackage>>;
  readonly assets: Readonly<Record<string, StudioGlobalLibraryAssetObject>>;
  readonly subcategories: Readonly<Record<string, readonly StudioGlobalLibrarySubcategory[]>>;
  readonly cards: readonly StudioGlobalLibraryCard[];
};

export async function readGlobalLibrary(refresh = false): Promise<StudioGlobalLibraryProjection | undefined> {
  try {
    const response = await fetch(refresh ? "/api/library/catalog?refresh=1" : "/api/library/catalog");
    if (!response.ok) return undefined;
    return await response.json() as StudioGlobalLibraryProjection;
  } catch {
    return undefined;
  }
}

export type StudioPreparedLibraryCard =
  | {
    readonly kind: "asset";
    readonly cardId: string;
    readonly assetId: string;
    readonly filename: string;
    readonly mediaType: string;
    readonly downloaded: boolean;
    readonly adoptedPath?: string;
    readonly reused?: boolean;
  }
  | {
    readonly kind: "component" | "process" | "adjust" | "transition";
    readonly cardId: string;
    readonly package: string;
    readonly offering: string;
    readonly version: string;
    readonly bundled: boolean;
    readonly downloaded: boolean;
    readonly adoptedPath?: string;
    readonly reused?: boolean;
    readonly resolvedAssets: Readonly<Record<string, string>>;
    readonly adoptedAssets: readonly {
      readonly id: string;
      readonly filename: string;
      readonly adoptedPath: string;
      readonly downloaded: boolean;
      readonly reused: boolean;
    }[];
  };

export async function prepareGlobalLibraryCard(input: {
  readonly cardId: string;
  readonly projectId?: string;
  readonly locale?: string;
}): Promise<StudioPreparedLibraryCard> {
  const response = await fetch("/api/library/prepare-card", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await response.json() as StudioPreparedLibraryCard & { readonly error?: string };
  if (!response.ok) throw new Error(data.error ?? `Global Library prepare-card failed (${response.status}).`);
  return data;
}

export async function ensureGlobalLibraryPackage(input: {
  readonly projectId?: string;
  readonly package: string;
  readonly version?: string;
}): Promise<{
  readonly package: string;
  readonly version: string;
  readonly directory: string;
  readonly bundled: boolean;
  readonly downloaded: boolean;
  readonly adoptedPath?: string;
  readonly reused?: boolean;
}> {
  const response = await fetch("/api/library/ensure", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await response.json() as {
    readonly package: string;
    readonly version: string;
    readonly directory: string;
    readonly bundled: boolean;
    readonly downloaded: boolean;
    readonly adoptedPath?: string;
    readonly reused?: boolean;
    readonly error?: string;
  };
  if (!response.ok) throw new Error(data.error ?? `Global Library package ensure failed (${response.status}).`);
  return data;
}

export async function ensureGlobalLibraryAsset(input: {
  readonly projectId?: string;
  readonly assetId: string;
  readonly displayName?: string;
}): Promise<{ readonly id: string; readonly filename: string; readonly adoptedPath?: string; readonly downloaded: boolean; readonly reused?: boolean }> {
  const response = await fetch("/api/library/ensure", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await response.json() as { readonly id: string; readonly filename: string; readonly adoptedPath?: string; readonly downloaded: boolean; readonly reused?: boolean; readonly error?: string };
  if (!response.ok) throw new Error(data.error ?? `Global Library asset ensure failed (${response.status}).`);
  return data;
}

function studioHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    ...(extra ?? {}),
    ...(studioSurfaceId === undefined ? {} : { "x-hypit-surface": studioSurfaceId }),
  };
}

const SSE_DISCONNECT_GRACE_MS = 3_500;

export function connectStudioEvents(input: {
  readonly ready: () => void;
  readonly change: (event: NleStudioEvent) => void;
  readonly invalid: (error: Error) => void;
  readonly sessionExpired?: () => void;
}): () => void {
  const baseUrl = resolveStudioUrl("api/events");
  const eventsUrl = studioSurfaceId === undefined
    ? baseUrl
    : `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}surface=${encodeURIComponent(studioSurfaceId)}`;
  const source = new EventSource(eventsUrl);
  let closed = false;
  let sessionExpiredNotified = false;
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDisconnectTimer = () => {
    if (disconnectTimer !== undefined) {
      clearTimeout(disconnectTimer);
      disconnectTimer = undefined;
    }
  };
  const scheduleDisconnectNotice = () => {
    if (closed || disconnectTimer !== undefined) return;
    disconnectTimer = setTimeout(() => {
      disconnectTimer = undefined;
      if (!closed && source.readyState !== EventSource.OPEN) {
        input.invalid(new Error(nleT("error.sseDisconnected")));
      }
    }, SSE_DISCONNECT_GRACE_MS);
  };
  const notifySessionExpired = () => {
    if (closed || sessionExpiredNotified) return;
    sessionExpiredNotified = true;
    if (input.sessionExpired !== undefined) {
      scheduleDisconnectNotice();
      input.sessionExpired();
    } else {
      input.invalid(new Error(nleT("error.sseDisconnected")));
    }
  };
  const onVisibilityChange = () => {
    if (closed || document.visibilityState !== "visible") return;
    if (source.readyState === EventSource.CLOSED) notifySessionExpired();
  };

  source.addEventListener("ready", () => {
    clearDisconnectTimer();
    actionEventConnection += 1;
    for (const check of actionWaiters.values()) check();
    input.ready();
  });
  source.addEventListener("error", () => {
    if (closed) return;
    actionEventConnection += 1;
    if (source.readyState === EventSource.CLOSED) {
      notifySessionExpired();
    } else {
      scheduleDisconnectNotice();
    }
  });
  source.addEventListener("change", (message) => {
    try {
      const event = JSON.parse(message.data) as NleStudioEvent;
      if (event.scope === "action" && event.action.state !== "queued" && event.action.state !== "running") {
        const { handle } = event.action;
        recentActionCompletions.add(handle);
        if (recentActionCompletions.size > 64) recentActionCompletions.delete(recentActionCompletions.values().next().value!);
        actionWaiters.get(handle)?.();
      }
      input.change(event);
    } catch (error) {
      input.invalid(error instanceof Error ? error : new Error(String(error)));
    }
  });
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    closed = true;
    clearDisconnectTimer();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    source.close();
  };
}

export class NleStudioSaveConflict extends Error {}

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const headers = studioHeaders(body === undefined ? undefined : { "content-type": "application/json" });
  const response = await fetch(resolveStudioUrl(path), body === undefined
    ? (Object.keys(headers).length === 0 ? undefined : { headers })
    : {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  const value = await response.json() as T & Partial<NleStudioErrorResponse>;
  if (!response.ok) {
    const message = value.error ?? `NLE Studio request failed with ${response.status}.`;
    if (path === "api/save" && value.code === "document-conflict") throw new NleStudioSaveConflict(message);
    throw new Error(message);
  }
  return value;
}

export async function readDropDestination(drop: import("@hypit/nle/session/protocol").NleStudioTimelineDrop) {
  const result = await observe({ kind: "timeline-drop", drop });
  if (result.kind !== "timeline-drop") throw new Error("NLE Studio returned an invalid drop observation.");
  return result.value;
}

export async function readMediaDrop(drop: import("@hypit/nle/session/protocol").NleStudioMediaDrop) {
  const result = await observe({ kind: "media-drop", drop });
  if (result.kind !== "media-drop") throw new Error("NLE Studio returned an invalid Media drop observation.");
  return result.value;
}

export async function readTimelineCuts(cut: import("@hypit/nle/session/protocol").NleStudioTimelineCut) {
  const result = await observe({ kind: "timeline-cuts", cut });
  if (result.kind !== "timeline-cuts") throw new Error("NLE Studio returned an invalid Timeline cuts observation.");
  return result.value;
}

export async function readTimelineSpeed(edit: import("@hypit/nle/session/protocol").NleStudioSpeedEdit) {
  const result = await observe({ kind: "timeline-speed", edit });
  if (result.kind !== "timeline-speed") throw new Error("NLE Studio returned an invalid speed observation.");
  return result.value;
}

export async function readCompositionActions(selection: import("@hypit/nle/session/protocol").NleStudioCompositionSelection) {
  const result = await observe({ kind: "composition-actions", selection });
  if (result.kind !== "composition-actions") throw new Error("NLE Studio returned an invalid Composition actions observation.");
  return result.value;
}

async function observe(value: NleStudioObservationRequest): Promise<NleStudioObservation> {
  return await request(`api/observe?locale=${encodeURIComponent(getActiveLocale())}`, value);
}

export async function observeBatch(
  requests: readonly NleStudioSingleObservationRequest[],
): Promise<readonly NleStudioBatchObservationResult[]> {
  if (requests.length === 0) return [];
  const result = await observe({ kind: "batch", requests });
  if (result.kind !== "batch" || result.results.length !== requests.length) {
    throw new Error("NLE Studio returned an invalid batch observation.");
  }
  return result.results;
}

/** Select the monitor output tier. The Host keeps the tier for later preview observations. */
export async function setPreviewTier(tier: NleStudioPreviewTier): Promise<NleStudioPreviewProjection> {
  const result = await observe({ kind: "preview", tier });
  if (result.kind !== "preview") throw new Error("NLE Studio returned an invalid preview observation.");
  return result.value;
}

export async function readPreviewSegments(signal?: AbortSignal): Promise<NleStudioRenderSegmentsProjection | undefined> {
  const headers = studioHeaders();
  const response = await fetch(resolveStudioUrl("api/preview/segments"), {
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) return undefined;
  return await response.json() as NleStudioRenderSegmentsProjection;
}

export function updatePreviewLease(payload: {
  readonly busy?: boolean;
  readonly playheadFrame?: number;
  readonly cooldownMs?: number;
  readonly slowFrame?: number;
  readonly durationMs?: number;
  readonly action?: "prerender" | "clear";
}): void {
  void fetch(resolveStudioUrl("api/preview/lease"), {
    method: "POST",
    headers: studioHeaders({ "content-type": "application/json" }),
    body: JSON.stringify(payload),
  }).catch(() => undefined);
}

export async function readOpen(): Promise<NleStudioOpenProjection> {
  const result = await observe({ kind: "open" });
  if (result.kind !== "open") throw new Error("NLE Studio returned another observation kind for open.");
  const library = result.value.mediaLibrary;
  if (library?.state !== "available" && library?.state !== "invalid") {
    throw new Error(nleT("error.hostMismatch"));
  }
  return result.value;
}

export async function readInspector(item: string) {
  const [sceneResult, componentResult] = await observeBatch([
    { kind: "inspector", item },
    { kind: "component-inputs", item },
  ]);
  if (sceneResult === undefined || !sceneResult.ok) {
    throw new Error(sceneResult?.error ?? "NLE Studio returned an unexpected Inspector observation.");
  }
  if (componentResult === undefined || !componentResult.ok) {
    throw new Error(componentResult?.error ?? "NLE Studio returned an unexpected Inspector observation.");
  }
  if (sceneResult.observation.kind !== "inspector" || componentResult.observation.kind !== "component-inputs") {
    throw new Error("NLE Studio returned an unexpected Inspector observation.");
  }
  return { scene: sceneResult.observation.value, component: componentResult.observation.value };
}

export async function readTransitionInspector(transition: string) {
  const result = await observe({ kind: "transition-inspector", transition });
  if (result.kind !== "transition-inspector") throw new Error("NLE Studio returned an unexpected Transition Inspector observation.");
  return result.value;
}

export async function readTrackInspector(track: string) {
  const result = await observe({ kind: "track-inspector", track });
  if (result.kind !== "track-inspector") throw new Error("NLE Studio returned an unexpected Track Inspector observation.");
  return result.value;
}

export async function readAudioMixInspector() {
  const result = await observe({ kind: "audio-mix-inspector" });
  if (result.kind !== "audio-mix-inspector") throw new Error("NLE Studio returned an unexpected Audio Mix Inspector observation.");
  return result.value;
}

export async function refreshOpenBatch(
  current: NleStudioOpenProjection,
  change: Pick<NleStudioOperationReceipt, "invalidated"> & Partial<Pick<NleStudioOperationReceipt, "status">>,
  extra: readonly NleStudioSingleObservationRequest[] = [],
  options: { readonly preview?: NleStudioPreviewProjection } = {},
): Promise<{
  readonly session: NleStudioOpenProjection;
  readonly extra: readonly NleStudioBatchObservationResult[];
}> {
  const requested = new Set(change.invalidated);
  const openRequests: NleStudioSingleObservationRequest[] = [
    ...(requested.has("project") ? [{ kind: "project" } as const] : []),
    ...(requested.has("timeline") ? [{ kind: "timeline" } as const] : []),
    ...(requested.has("canvas") ? [{ kind: "canvas" } as const] : []),
    ...(requested.has("media") ? [{ kind: "media" } as const] : []),
    ...(requested.has("media-library") ? [{ kind: "media-library" } as const] : []),
    ...(requested.has("catalog") ? [{ kind: "catalog" } as const] : []),
    ...(requested.has("preview") && options.preview === undefined ? [{ kind: "preview" } as const] : []),
    ...(requested.has("delivery") ? [{ kind: "delivery" } as const] : []),
    ...(requested.has("clipboard") ? [{ kind: "clipboard" } as const] : []),
    ...(change.status === undefined ? [{ kind: "status" } as const] : []),
  ];
  const batch = await observeBatch([...openRequests, ...extra]);
  let next: NleStudioOpenProjection = {
    ...current,
    status: change.status ?? current.status,
    ...(options.preview === undefined ? {} : { preview: options.preview }),
  };
  for (let index = 0; index < openRequests.length; index++) {
    const entry = batch[index]!;
    if (!entry.ok) throw new Error(entry.error);
    const observation = entry.observation;
    switch (observation.kind) {
      case "project": next = { ...next, project: observation.value }; break;
      case "timeline": next = { ...next, timeline: observation.value }; break;
      case "canvas": next = { ...next, canvas: observation.value }; break;
      case "media": next = { ...next, media: observation.value }; break;
      case "media-library": next = { ...next, mediaLibrary: observation.value }; break;
      case "catalog": next = { ...next, catalog: observation.value }; break;
      case "preview": next = { ...next, preview: observation.value }; break;
      case "delivery": next = { ...next, delivery: observation.value }; break;
      case "clipboard": next = { ...next, clipboard: observation.value }; break;
      case "status": next = { ...next, status: observation.value }; break;
      case "open":
      case "component-inputs":
      case "timeline-drop":
      case "media-drop":
      case "timeline-cuts":
      case "timeline-speed":
      case "composition-actions":
      case "transition-inspector":
      case "track-inspector":
      case "audio-mix-inspector":
      case "action":
      case "inspector": throw new Error(`NLE Studio returned unexpected ${observation.kind} observation.`);
    }
  }
  const previousRate = current.timeline.scene.editRate;
  const nextRate = next.timeline.scene.editRate;
  if (!requested.has("media") && (previousRate.numerator !== nextRate.numerator || previousRate.denominator !== nextRate.denominator)) {
    const media = await observe({ kind: "media" });
    if (media.kind === "media") next = { ...next, media: media.value };
  }
  return { session: next, extra: batch.slice(openRequests.length) };
}

export async function refreshOpen(
  current: NleStudioOpenProjection,
  change: Pick<NleStudioOperationReceipt, "invalidated"> & Partial<Pick<NleStudioOperationReceipt, "status">>,
  options: { readonly preview?: NleStudioPreviewProjection } = {},
): Promise<NleStudioOpenProjection> {
  return (await refreshOpenBatch(current, change, [], options)).session;
}

export function sendCommand(command: NleEditingSurfaceCommand): Promise<NleStudioOperationReceipt> {
  return request("api/command", { command });
}

export function operate(value: NleStudioOperation): Promise<NleStudioOperationReceipt> {
  return request("api/operate", value);
}

export function editMediaLibrary(value: ProjectMediaLibraryEdit): Promise<NleStudioOperationReceipt> {
  return request("api/media/library", value);
}

export function editMediaAsset(value: ProjectMediaAssetEdit): Promise<NleStudioOperationReceipt> {
  return request("api/media/asset", value);
}

export async function importMedia(file: File, folder: string | null): Promise<NleStudioOperationReceipt> {
  const query = new URLSearchParams({ name: file.name });
  if (folder !== null) query.set("folder", folder);
  const response = await fetch(resolveStudioUrl(`api/media/import?${query}`), {
    method: "POST",
    headers: studioHeaders({ "content-type": file.type || "application/octet-stream" }),
    body: file,
  });
  const value = await response.json() as NleStudioOperationReceipt & { error?: string };
  if (!response.ok) throw new Error(value.error ?? `NLE Studio Media import failed with ${response.status}.`);
  return value;
}

export function startAction(value: NleStudioActionRequest): Promise<NleStudioActionObservation> {
  return request("api/actions", value);
}

export async function readAction(handle: string): Promise<NleStudioActionObservation> {
  return request(`api/actions/${encodeURIComponent(handle)}`);
}

export async function runAction(request: NleStudioActionRequest, signal?: AbortSignal): Promise<NleStudioActionObservation> {
  signal?.throwIfAborted();
  const connection = actionEventConnection;
  // Receive the handle even if the caller leaves while POST is in flight, so the Action can be cancelled.
  const initial = await startAction(request);
  if (signal?.aborted) {
    if (initial.state === "queued" || initial.state === "running") await cancelAction(initial.handle).catch(() => undefined);
    signal.throwIfAborted();
  }
  if (initial.state !== "queued" && initial.state !== "running") return initial;
  const { handle } = initial;
  return new Promise((resolve, reject) => {
    let settled = false;
    const clean = () => {
      settled = true;
      clearTimeout(deadline);
      actionWaiters.delete(handle);
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      if (settled) return;
      clean();
      void cancelAction(handle).catch(() => undefined).finally(() => reject(signal?.reason));
    };
    const check = (expired = false) => {
      void readAction(handle).then(action => {
        if (settled) return;
        if (action.state !== "queued" && action.state !== "running") {
          clean();
          resolve(action);
        } else if (expired) {
          clean();
          void cancelAction(handle).catch(() => undefined);
          reject(new Error("Studio Action did not complete in time."));
        }
      }, error => {
        if (settled || (!expired && error instanceof TypeError)) return;
        clean();
        reject(error);
      });
    };
    const deadline = setTimeout(() => check(true), 75_000);
    actionWaiters.set(handle, check);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    // A warm Action can finish before its POST response reaches the browser.
    if (recentActionCompletions.has(handle) || connection !== actionEventConnection) check();
  });
}

export async function cancelAction(handle: string): Promise<NleStudioActionObservation> {
  const response = await fetch(resolveStudioUrl(`api/actions/${encodeURIComponent(handle)}`), {
    method: "DELETE",
    headers: studioHeaders(),
  });
  const value = await response.json() as NleStudioActionObservation & { error?: string };
  if (!response.ok) throw new Error(value.error ?? `NLE Studio Action cancellation failed with ${response.status}.`);
  return value;
}

export async function openActionFolder(handle: string): Promise<void> {
  await request<{ readonly ok: true }>(`api/actions/${encodeURIComponent(handle)}/open-folder`, {});
}

export function saveSession(): Promise<NleStudioOperationReceipt> {
  return request("api/save", {});
}

export function reloadSession(): Promise<NleStudioOperationReceipt> {
  return request("api/reload", {});
}

export function observeFonts(sources: readonly string[]) {
  return request<readonly import("@hypit/project").ProjectFontEntry[]>("api/fonts/catalog", { sources });
}

export async function importFont(file: File): Promise<import("@hypit/project").ProjectFontEntry> {
  const response = await fetch(resolveStudioUrl(`api/fonts/import?${new URLSearchParams({ name: file.name })}`), {
    method: "POST", headers: studioHeaders({ "content-type": "application/octet-stream" }), body: file,
  });
  const value = await response.json() as import("@hypit/project").ProjectFontEntry & Partial<NleStudioErrorResponse>;
  if (!response.ok) throw new Error(value.error ?? nleT("error.fontImportFailed", { status: response.status }));
  return value;
}
