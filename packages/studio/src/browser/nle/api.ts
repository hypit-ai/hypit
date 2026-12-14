import { createContext, useContext } from "react";
import type { HtmlClientDownloadPlan, HtmlVideoDeliveryProfile } from "@hypit/picture-program/video";
import type { NleEditingSurfaceCommand } from "@hypit/nle/surface";
import type { ProjectMediaAssetEdit, ProjectMediaLibraryEdit } from "@hypit/media/asset/service";
import { getTabSurfaceId } from "../api.js";
import { reportStudioRenderForegroundBusy } from "../render-worker-host.js";
import { getActiveLocale } from "../shared/i18n.js";
import { nleT } from "./i18n.js";
import type {
  NleStudioActionObservation,
  NleStudioActionRequest,
  NleStudioBatchObservationResult,
  NleStudioCompositionActionsProjection,
  NleStudioCompositionSelection,
  NleStudioErrorResponse,
  NleStudioEvent,
  NleStudioMediaDrop,
  NleStudioObservation,
  NleStudioObservationRequest,
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
  NleStudioPlayableMediaProjection,
  NleStudioPreviewProjection,
  NleStudioRenderSegmentsProjection,
  NleStudioSingleObservationRequest,
  NleStudioSpeedEdit,
  NleStudioTimelineCut,
  NleStudioTimelineDrop,
  NleStudioTransitionPictureRoom,
} from "@hypit/nle/session/protocol";
import type { NleStudioPreviewTier } from "@hypit/nle/session/shared";

function normalizeStudioBase(base: string): string {
  if (base.length === 0) return "";
  return base.endsWith("/") ? base : `${base}/`;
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
  readonly frame?: import("@hypit/nle").NlePictureFrame;
  readonly transform?: import("@hypit/nle").NlePictureTransform;
  readonly controlTime?: import("@hypit/nle").NleProcessControlTime;
  readonly activeRange?: import("@hypit/temporal/algebra").TemporalRange;
  readonly assets?: Readonly<Record<string, string>>;
};

export type StudioGlobalLibraryPackageCard = {
  readonly id: string;
  readonly kind: "component" | "process" | "transition";
  readonly package: string;
  readonly offering: string;
  readonly version: string;
  readonly timeline?: import("@hypit/nle").NleComponentTimelineAppearance;
  readonly medium?: "picture" | "audio";
  readonly scopes?: readonly import("@hypit/nle").NleProcessScope[];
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
    readonly kind: "component" | "process" | "transition";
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

export type StudioApplicationHardwareProfile = {
  readonly platform?: string;
  readonly hardwareGpu?: boolean;
  readonly hardwareEncoder?: boolean;
  readonly gpuRenderer?: string;
};

export async function readApplicationHardware(signal?: AbortSignal): Promise<StudioApplicationHardwareProfile | undefined> {
  try {
    const response = await fetch("/api/application/hardware", {
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) return undefined;
    return await response.json() as StudioApplicationHardwareProfile;
  } catch {
    return undefined;
  }
}

export class NleStudioSaveConflict extends Error {}

export type NleInspectorScene = Extract<NleStudioObservation, { readonly kind: "inspector" }>["value"];
export type NleTransitionInspectorScene = Extract<NleStudioObservation, { readonly kind: "transition-inspector" }>["value"];
export type NleTrackInspectorScene = Extract<NleStudioObservation, { readonly kind: "track-inspector" }>["value"];
export type NleAudioMixInspectorScene = Extract<NleStudioObservation, { readonly kind: "audio-mix-inspector" }>["value"];
export type NleDropDestination = Extract<NleStudioObservation, { readonly kind: "timeline-drop" }>["value"];
export type NleMediaDropDestination = Extract<NleStudioObservation, { readonly kind: "media-drop" }>["value"];
export type NleTimelineCutsResult = Extract<NleStudioObservation, { readonly kind: "timeline-cuts" }>["value"];
export type NleTimelineSpeedResult = Extract<NleStudioObservation, { readonly kind: "timeline-speed" }>["value"];

const SSE_DISCONNECT_GRACE_MS = 3_500;

export type NleSessionClientOptions = {
  readonly projectId: string;
  readonly apiBase: string;
  readonly surfaceId?: string;
};

export type NleSessionClient = {
  readonly projectId: string;
  readonly apiBase: string;
  readonly surfaceId: string | undefined;
  readonly resolveUrl: (path: string) => string;
  readonly connectEvents: (input: {
    readonly ready: () => void;
    readonly change: (event: NleStudioEvent) => void;
    readonly invalid: (error: Error) => void;
    readonly sessionExpired?: () => void;
  }) => () => void;
  readonly request: <T>(path: string, body?: unknown) => Promise<T>;
  readonly readDropDestination: (drop: NleStudioTimelineDrop) => Promise<NleDropDestination>;
  readonly readMediaDrop: (drop: NleStudioMediaDrop) => Promise<NleMediaDropDestination>;
  readonly readTimelineCuts: (cut: NleStudioTimelineCut) => Promise<NleTimelineCutsResult>;
  readonly readTimelineSpeed: (edit: NleStudioSpeedEdit) => Promise<NleTimelineSpeedResult>;
  readonly readCompositionActions: (selection: NleStudioCompositionSelection) => Promise<NleStudioCompositionActionsProjection>;
  readonly observeBatch: (requests: readonly NleStudioSingleObservationRequest[]) => Promise<readonly NleStudioBatchObservationResult[]>;
  readonly setPreviewTier: (tier: NleStudioPreviewTier) => Promise<NleStudioPreviewProjection>;
  readonly readPreviewSegments: (signal?: AbortSignal) => Promise<NleStudioRenderSegmentsProjection | undefined>;
  readonly updatePreviewLease: (payload: {
    readonly busy?: boolean;
    readonly pressure?: "interactive" | "sustained";
    readonly playheadFrame?: number;
    readonly cooldownMs?: number;
    readonly slowFrame?: number;
    readonly durationMs?: number;
    readonly action?: "clear";
  }) => void;
  readonly readTransitionPictureRoom: (programmeDocument: string, signal?: AbortSignal) => Promise<NleStudioTransitionPictureRoom | undefined>;
  readonly activateProgrammeDocument: (programmeDocument: string) => void;
  readonly readOpen: () => Promise<NleStudioOpenProjection>;
  readonly readInspector: (item: string) => Promise<NleInspectorScene>;
  readonly readTransitionInspector: (transition: string) => Promise<NleTransitionInspectorScene>;
  readonly readTrackInspector: (track: string) => Promise<NleTrackInspectorScene>;
  readonly readAudioMixInspector: () => Promise<NleAudioMixInspectorScene>;
  readonly refreshOpenBatch: (
    current: NleStudioOpenProjection,
    change: Pick<NleStudioOperationReceipt, "invalidated"> & Partial<Pick<NleStudioOperationReceipt, "status">>,
    extra?: readonly NleStudioSingleObservationRequest[],
    options?: { readonly preview?: NleStudioPreviewProjection },
  ) => Promise<{
    readonly session: NleStudioOpenProjection;
    readonly extra: readonly NleStudioBatchObservationResult[];
  }>;
  readonly refreshOpen: (
    current: NleStudioOpenProjection,
    change: Pick<NleStudioOperationReceipt, "invalidated"> & Partial<Pick<NleStudioOperationReceipt, "status">>,
    options?: { readonly preview?: NleStudioPreviewProjection },
  ) => Promise<NleStudioOpenProjection>;
  readonly sendCommand: (command: NleEditingSurfaceCommand) => Promise<NleStudioOperationReceipt>;
  readonly operate: (value: NleStudioOperation) => Promise<NleStudioOperationReceipt>;
  readonly editMediaLibrary: (value: ProjectMediaLibraryEdit) => Promise<NleStudioOperationReceipt>;
  readonly editMediaAsset: (value: ProjectMediaAssetEdit) => Promise<NleStudioOperationReceipt>;
  readonly importMedia: (file: File, folder: string | null) => Promise<NleStudioOperationReceipt>;
  readonly startAction: (value: NleStudioActionRequest) => Promise<NleStudioActionObservation>;
  readonly readAction: (handle: string) => Promise<NleStudioActionObservation>;
  readonly readPlayableMedia: (media: string) => Promise<NleStudioPlayableMediaProjection>;
  readonly cancelAction: (handle: string) => Promise<NleStudioActionObservation>;
  readonly prepareClientDownload: (value: {
    readonly expectedProjectRevision: number;
    readonly profile: HtmlVideoDeliveryProfile;
    readonly composition?: string;
    readonly clientId?: string;
  }) => Promise<HtmlClientDownloadPlan>;
  readonly releaseClientDownload: (sessionId: string) => Promise<void>;
  readonly saveSession: () => Promise<NleStudioOperationReceipt>;
  readonly reloadSession: () => Promise<NleStudioOperationReceipt>;
  readonly observeFonts: (sources: readonly string[]) => Promise<readonly import("@hypit/project").ProjectFontEntry[]>;
  readonly importFont: (file: File) => Promise<import("@hypit/project").ProjectFontEntry>;
};

export function createNleSessionClient(options: NleSessionClientOptions): NleSessionClient {
  const projectId = options.projectId;
  const apiBase = normalizeStudioBase(options.apiBase);
  const surfaceId = options.surfaceId;

  const resolveUrl = (path: string): string => {
    if (apiBase.length === 0 || /^(?:[a-z][a-z0-9+.-]*:|\/)/iu.test(path)) return path;
    return `${apiBase}${path.replace(/^\/+/u, "")}`;
  };

  const studioHeaders = (extra?: Record<string, string>): Record<string, string> => ({
    ...(extra ?? {}),
    ...(surfaceId === undefined ? {} : { "x-hypit-surface": surfaceId }),
  });

  const connectEvents: NleSessionClient["connectEvents"] = (input) => {
    const baseUrl = resolveUrl("api/events");
    const eventsUrl = surfaceId === undefined
      ? baseUrl
      : `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}surface=${encodeURIComponent(surfaceId)}`;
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
      input.ready();
    });
    source.addEventListener("error", () => {
      if (closed) return;
      if (source.readyState === EventSource.CLOSED) {
        notifySessionExpired();
      } else {
        scheduleDisconnectNotice();
      }
    });
    source.addEventListener("change", (message) => {
      try {
        const event = JSON.parse(message.data) as NleStudioEvent;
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
  };

  const request = async <T>(path: string, body?: unknown): Promise<T> => {
    const headers = studioHeaders(body === undefined ? undefined : { "content-type": "application/json" });
    const response = await fetch(resolveUrl(path), body === undefined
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
  };

  const observe = (value: NleStudioObservationRequest): Promise<NleStudioObservation> =>
    request(`api/observe?locale=${encodeURIComponent(getActiveLocale())}`, value);

  const observeBatch = async (
    requests: readonly NleStudioSingleObservationRequest[],
  ): Promise<readonly NleStudioBatchObservationResult[]> => {
    if (requests.length === 0) return [];
    const result = await observe({ kind: "batch", requests });
    if (result.kind !== "batch" || result.results.length !== requests.length) {
      throw new Error("NLE Studio returned an invalid batch observation.");
    }
    return result.results;
  };

  const readDropDestination = async (drop: NleStudioTimelineDrop) => {
    const result = await observe({ kind: "timeline-drop", drop });
    if (result.kind !== "timeline-drop") throw new Error("NLE Studio returned an invalid drop observation.");
    return result.value;
  };

  const readMediaDrop = async (drop: NleStudioMediaDrop) => {
    const result = await observe({ kind: "media-drop", drop });
    if (result.kind !== "media-drop") throw new Error("NLE Studio returned an invalid Media drop observation.");
    return result.value;
  };

  const readTimelineCuts = async (cut: NleStudioTimelineCut) => {
    const result = await observe({ kind: "timeline-cuts", cut });
    if (result.kind !== "timeline-cuts") throw new Error("NLE Studio returned an invalid Timeline cuts observation.");
    return result.value;
  };

  const readTimelineSpeed = async (edit: NleStudioSpeedEdit) => {
    const result = await observe({ kind: "timeline-speed", edit });
    if (result.kind !== "timeline-speed") throw new Error("NLE Studio returned an invalid speed observation.");
    return result.value;
  };

  const readCompositionActions = async (selection: NleStudioCompositionSelection) => {
    const result = await observe({ kind: "composition-actions", selection });
    if (result.kind !== "composition-actions") throw new Error("NLE Studio returned an invalid Composition actions observation.");
    return result.value;
  };

  const setPreviewTier = async (tier: NleStudioPreviewTier): Promise<NleStudioPreviewProjection> => {
    const result = await observe({ kind: "preview", tier });
    if (result.kind !== "preview") throw new Error("NLE Studio returned an invalid preview observation.");
    return result.value;
  };

  const readPreviewSegments = async (signal?: AbortSignal): Promise<NleStudioRenderSegmentsProjection | undefined> => {
    const headers = studioHeaders();
    const response = await fetch(resolveUrl("api/preview/segments"), {
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) return undefined;
    return await response.json() as NleStudioRenderSegmentsProjection;
  };

  const updatePreviewLease: NleSessionClient["updatePreviewLease"] = (payload) => {
    if (typeof payload.busy === "boolean") {
      reportStudioRenderForegroundBusy(getTabSurfaceId(), payload.busy, {
        ...(typeof payload.cooldownMs === "number" ? { cooldownMs: payload.cooldownMs } : {}),
        ...(payload.pressure === undefined ? {} : { pressure: payload.pressure }),
      });
    }
    void fetch(resolveUrl("api/preview/lease"), {
      method: "POST",
      headers: studioHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(payload),
    }).catch(() => undefined);
  };

  const readTransitionPictureRoom = async (
    programmeDocument: string,
    signal?: AbortSignal,
  ): Promise<NleStudioTransitionPictureRoom | undefined> => {
    const address = new URL("transition-pictures.json", new URL(resolveUrl(programmeDocument), window.location.href));
    const headers = studioHeaders();
    const response = await fetch(address, {
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) return undefined;
    return await response.json() as NleStudioTransitionPictureRoom;
  };

  const activateProgrammeDocument = (programmeDocument: string): void => {
    const address = new URL("activate", new URL(resolveUrl(programmeDocument), window.location.href));
    const headers = studioHeaders();
    void fetch(address, {
      method: "POST",
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
    }).catch(() => undefined);
  };

  const readOpen = async (): Promise<NleStudioOpenProjection> => {
    const result = await observe({ kind: "open" });
    if (result.kind !== "open") throw new Error("NLE Studio returned another observation kind for open.");
    const library = result.value.mediaLibrary;
    if (library?.state !== "available" && library?.state !== "invalid") {
      throw new Error(nleT("error.hostMismatch"));
    }
    return result.value;
  };

  const readInspector = async (item: string) => {
    const result = await observe({ kind: "inspector", item });
    if (result.kind !== "inspector") {
      throw new Error("NLE Studio returned an unexpected Inspector observation.");
    }
    return result.value;
  };

  const readTransitionInspector = async (transition: string) => {
    const result = await observe({ kind: "transition-inspector", transition });
    if (result.kind !== "transition-inspector") throw new Error("NLE Studio returned an unexpected Transition Inspector observation.");
    return result.value;
  };

  const readTrackInspector = async (track: string) => {
    const result = await observe({ kind: "track-inspector", track });
    if (result.kind !== "track-inspector") throw new Error("NLE Studio returned an unexpected Track Inspector observation.");
    return result.value;
  };

  const readAudioMixInspector = async () => {
    const result = await observe({ kind: "audio-mix-inspector" });
    if (result.kind !== "audio-mix-inspector") throw new Error("NLE Studio returned an unexpected Audio Mix Inspector observation.");
    return result.value;
  };

  const refreshOpenBatch: NleSessionClient["refreshOpenBatch"] = async (
    current,
    change,
    extra = [],
    batchOptions = {},
  ) => {
    const requested = new Set(change.invalidated);
    const openRequests: NleStudioSingleObservationRequest[] = [
      ...(requested.has("project") ? [{ kind: "project" } as const] : []),
      ...(requested.has("timeline") ? [{ kind: "timeline" } as const] : []),
      ...(requested.has("canvas") ? [{ kind: "canvas" } as const] : []),
      ...(requested.has("media") ? [{ kind: "media" } as const] : []),
      ...(requested.has("media-library") ? [{ kind: "media-library" } as const] : []),
      ...(requested.has("catalog") ? [{ kind: "catalog" } as const] : []),
      ...(requested.has("preview") && batchOptions.preview === undefined ? [{ kind: "preview" } as const] : []),
      ...(requested.has("delivery") ? [{ kind: "delivery" } as const] : []),
      ...(requested.has("clipboard") ? [{ kind: "clipboard" } as const] : []),
      ...(change.status === undefined ? [{ kind: "status" } as const] : []),
    ];
    const batch = await observeBatch([...openRequests, ...extra]);
    let next: NleStudioOpenProjection = {
      ...current,
      status: change.status ?? current.status,
      ...(batchOptions.preview === undefined ? {} : { preview: batchOptions.preview }),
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
        case "timeline-drop":
        case "media-drop":
        case "media.playable":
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
  };

  const refreshOpen: NleSessionClient["refreshOpen"] = async (current, change, refreshOptions = {}) =>
    (await refreshOpenBatch(current, change, [], refreshOptions)).session;

  const sendCommand = (command: NleEditingSurfaceCommand): Promise<NleStudioOperationReceipt> =>
    request("api/command", { command });

  const operate = (value: NleStudioOperation): Promise<NleStudioOperationReceipt> =>
    request("api/operate", value);

  const editMediaLibrary = (value: ProjectMediaLibraryEdit): Promise<NleStudioOperationReceipt> =>
    request("api/media/library", value);

  const editMediaAsset = (value: ProjectMediaAssetEdit): Promise<NleStudioOperationReceipt> =>
    request("api/media/asset", value);

  const importMedia = async (file: File, folder: string | null): Promise<NleStudioOperationReceipt> => {
    const query = new URLSearchParams({ name: file.name });
    if (folder !== null) query.set("folder", folder);
    const response = await fetch(resolveUrl(`api/media/import?${query}`), {
      method: "POST",
      headers: studioHeaders({ "content-type": file.type || "application/octet-stream" }),
      body: file,
    });
    const value = await response.json() as NleStudioOperationReceipt & { error?: string };
    if (!response.ok) throw new Error(value.error ?? `NLE Studio Media import failed with ${response.status}.`);
    return value;
  };

  const startAction = (value: NleStudioActionRequest): Promise<NleStudioActionObservation> =>
    request("api/actions", value);

  const readAction = (handle: string): Promise<NleStudioActionObservation> =>
    request(`api/actions/${encodeURIComponent(handle)}`);

  const readPlayableMedia = async (media: string): Promise<NleStudioPlayableMediaProjection> => {
    const observation = await observe({ kind: "media.playable", media });
    if (observation.kind !== "media.playable") throw new Error("NLE Studio returned an invalid playable media projection.");
    return observation.value;
  };

  const cancelAction = async (handle: string): Promise<NleStudioActionObservation> => {
    const response = await fetch(resolveUrl(`api/actions/${encodeURIComponent(handle)}`), {
      method: "DELETE",
      headers: studioHeaders(),
    });
    const value = await response.json() as NleStudioActionObservation & { error?: string };
    if (!response.ok) throw new Error(value.error ?? `NLE Studio Action cancellation failed with ${response.status}.`);
    return value;
  };

  const prepareClientDownload: NleSessionClient["prepareClientDownload"] = (value) =>
    request<HtmlClientDownloadPlan>("api/delivery/client-download", value);

  const releaseClientDownload: NleSessionClient["releaseClientDownload"] = async (sessionId) => {
    await fetch(resolveUrl(`api/delivery/client-download/${encodeURIComponent(sessionId)}`), {
      method: "DELETE",
      headers: studioHeaders(),
    }).catch(() => undefined);
  };

  const saveSession = (): Promise<NleStudioOperationReceipt> => request("api/save", {});
  const reloadSession = (): Promise<NleStudioOperationReceipt> => request("api/reload", { force: true });

  const observeFonts = (sources: readonly string[]) =>
    request<readonly import("@hypit/project").ProjectFontEntry[]>("api/fonts/catalog", { sources });

  const importFont = async (file: File): Promise<import("@hypit/project").ProjectFontEntry> => {
    const response = await fetch(resolveUrl(`api/fonts/import?${new URLSearchParams({ name: file.name })}`), {
      method: "POST", headers: studioHeaders({ "content-type": "application/octet-stream" }), body: file,
    });
    const value = await response.json() as import("@hypit/project").ProjectFontEntry & Partial<NleStudioErrorResponse>;
    if (!response.ok) throw new Error(value.error ?? nleT("error.fontImportFailed", { status: response.status }));
    return value;
  };

  return {
    projectId,
    apiBase,
    surfaceId,
    resolveUrl,
    connectEvents,
    request,
    readDropDestination,
    readMediaDrop,
    readTimelineCuts,
    readTimelineSpeed,
    readCompositionActions,
    observeBatch,
    setPreviewTier,
    readPreviewSegments,
    updatePreviewLease,
    readTransitionPictureRoom,
    activateProgrammeDocument,
    readOpen,
    readInspector,
    readTransitionInspector,
    readTrackInspector,
    readAudioMixInspector,
    refreshOpenBatch,
    refreshOpen,
    sendCommand,
    operate,
    editMediaLibrary,
    editMediaAsset,
    importMedia,
    startAction,
    readAction,
    readPlayableMedia,
    cancelAction,
    prepareClientDownload,
    releaseClientDownload,
    saveSession,
    reloadSession,
    observeFonts,
    importFont,
  };
}

export const NleClientContext = createContext<NleSessionClient | null>(null);

export function useNleClient(): NleSessionClient {
  const client = useContext(NleClientContext);
  if (client === null) {
    throw new Error("NleClientContext is not mounted.");
  }
  return client;
}
