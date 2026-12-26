import { createContext, useContext } from "react";
import type { PictureClientDownloadPlan, PictureVideoDeliveryProfile } from "@hypit/picture-program/video";
import type { NleEditingSurfaceCommand } from "@hypit/nle/surface";
import type { MediaAssetReference } from "@hypit/media/asset";
import type { ProjectAssetEdit, ProjectAssetEditResult } from "@hypit/media/asset/service";
import { editProjectMediaAsset, importProjectMediaFile } from "../api.js";
import { getTabSurfaceId } from "../api.js";
import { getActiveLocale } from "../shared/i18n.js";
import { nleT } from "./i18n.js";
import type {
  NleStudioActionObservation,
  NleStudioActionRequest,
  NleStudioApplyRequest,
  NleStudioApplyResponse,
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
  NleStudioSingleObservationRequest,
  NleStudioStatus,
  NleStudioTimelineCut,
  NleStudioTimelineDrop,
  NleStudioTransitionPictureRoom,
} from "@hypit/nle/session/protocol";
import type { NleStudioPreviewTier } from "@hypit/nle/session/shared";

function normalizeStudioBase(base: string): string {
  if (base.length === 0) return "";
  return base.endsWith("/") ? base : `${base}/`;
}

export type StudioPackLocalizedText = string | Readonly<Record<string, string>>;

export function resolvePackText(
  value: StudioPackLocalizedText | undefined,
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

export type StudioPackCardCategory = "asset" | "text" | "component" | "effect" | "transition";

export type StudioPackAssetKind =
  | "video"
  | "image"
  | "audio"
  | "lut"
  | "font"
  | "lottie"
  | "model-3d"
  | "data";

export type StudioPackSubcategory = {
  readonly id: string;
  readonly label: StudioPackLocalizedText;
};

export type StudioPackCardOverrides = {
  readonly name?: StudioPackLocalizedText;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly duration?: import("@hypit/temporal/algebra").ExactTemporalValue;
  readonly frame?: import("@hypit/nle").NlePictureFrame;
  readonly transform?: import("@hypit/nle").NlePictureTransform;
  readonly controlTime?: import("@hypit/nle").NleProcessControlTime;
  readonly activeRange?: import("@hypit/temporal/algebra").TemporalRange;
  readonly assets?: Readonly<Record<string, string>>;
};

export type StudioPackComponentCard = {
  readonly packId: string;
  readonly id: string;
  readonly kind: "component" | "process" | "transition";
  readonly package: string;
  readonly offering: string;
  readonly timeline?: import("@hypit/nle").NleComponentTimelineAppearance;
  readonly medium?: "picture" | "audio";
  readonly scopes?: readonly import("@hypit/nle").NleProcessScope[];
  readonly edgeTimed?: boolean;
  readonly category: StudioPackCardCategory;
  readonly subcategories?: readonly string[];
  readonly title: StudioPackLocalizedText;
  readonly description?: StudioPackLocalizedText;
  readonly tags?: readonly string[];
  readonly preview?: { readonly poster?: string; readonly motion?: string; readonly audio?: string };
  readonly overrides?: StudioPackCardOverrides;
  readonly ready: boolean;
  readonly incompatible?: boolean;
};

export type StudioPackAssetCard = {
  readonly packId: string;
  readonly id: string;
  readonly kind: "asset";
  readonly asset: string;
  readonly assetKind: StudioPackAssetKind;
  readonly category: "asset";
  readonly subcategories?: readonly string[];
  readonly title: StudioPackLocalizedText;
  readonly description?: StudioPackLocalizedText;
  readonly tags?: readonly string[];
  readonly preview?: { readonly poster?: string; readonly motion?: string; readonly audio?: string };
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
  readonly ready: boolean;
};

export type StudioPackCard = StudioPackComponentCard | StudioPackAssetCard;

export type StudioPackLocalComponent = {
  readonly slug: string;
  readonly package: string;
  readonly path: string;
  readonly kind: "file" | "directory";
};

export type StudioPackLocalAsset = {
  readonly relPath: string;
  readonly name: string;
  readonly kind: StudioPackAssetKind;
  readonly mediaType: string;
  readonly bytes: number;
};

export type StudioProjectedPack = {
  readonly id: string;
  readonly version: string;
  readonly title: StudioPackLocalizedText;
  readonly description?: StudioPackLocalizedText;
  readonly minEngineVersion?: string;
  readonly incompatible?: boolean;
  readonly entitlement?: "free" | "login" | "claim" | "pro";
  readonly bytes?: number;
  readonly pinned: boolean;
  readonly state: "available" | "ready";
  readonly linked?: boolean;
  readonly updateAvailable?: boolean;
  readonly remoteVersion?: string;
  readonly directory?: string;
  readonly subcategories?: Readonly<Partial<Record<StudioPackCardCategory, readonly StudioPackSubcategory[]>>>;
  readonly cards: readonly StudioPackCard[];
  readonly components?: readonly StudioPackLocalComponent[];
  readonly assets?: readonly StudioPackLocalAsset[];
};

export type StudioPacksProjection = {
  readonly source: "local" | "cache" | "remote";
  readonly revision?: string;
  readonly updatedAt?: string;
  readonly packs: readonly StudioProjectedPack[];
};

export function packCardKey(packId: string, cardId: string): string {
  return `${packId}:${cardId}`;
}

export function packAssetMediaUrl(packId: string, relPath: string): string {
  const encodedRel = relPath
    .replace(/^\/+/u, "")
    .split("/")
    .map(segment => encodeURIComponent(segment))
    .join("/");
  return `/api/packs/${encodeURIComponent(packId)}/assets/${encodedRel}`;
}

export async function readPacks(refresh = false): Promise<StudioPacksProjection | undefined> {
  try {
    const response = await fetch(refresh ? "/api/packs?refresh=1" : "/api/packs");
    if (!response.ok) return undefined;
    return await response.json() as StudioPacksProjection;
  } catch {
    return undefined;
  }
}

export async function installPack(input: {
  readonly packId: string;
  readonly update?: boolean;
  readonly force?: boolean;
  readonly claimCode?: string;
}): Promise<{
  readonly packId: string;
  readonly version: string;
  readonly directory: string;
  readonly downloaded: boolean;
  readonly updated: boolean;
  readonly bytes?: number;
}> {
  const response = await fetch("/api/packs/install", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await response.json() as {
    readonly packId: string;
    readonly version: string;
    readonly directory: string;
    readonly downloaded: boolean;
    readonly updated: boolean;
    readonly bytes?: number;
    readonly error?: string;
  };
  if (!response.ok) throw new Error(data.error ?? `Pack install failed (${response.status}).`);
  return data;
}

export type StudioPreparedPackCard =
  | {
    readonly kind: "asset";
    readonly packId: string;
    readonly cardId: string;
    readonly relPath: string;
    readonly mediaType: string;
    readonly installedPack: boolean;
    readonly adoptedPath?: string;
    readonly reused?: boolean;
  }
  | {
    readonly kind: "component" | "process" | "transition";
    readonly packId: string;
    readonly cardId: string;
    readonly package: string;
    readonly offering: string;
    readonly installedPack: boolean;
    readonly adoptedPath?: string;
    readonly reused?: boolean;
    readonly resolvedAssets: Readonly<Record<string, string>>;
    readonly adoptedAssets: readonly {
      readonly packId: string;
      readonly relPath: string;
      readonly adoptedPath: string;
      readonly mediaType: string;
      readonly reused: boolean;
      readonly installedPack: boolean;
    }[];
  };

export async function preparePackCard(input: {
  readonly packId: string;
  readonly cardId: string;
  readonly projectId?: string;
  readonly overwrite?: boolean;
  readonly claimCode?: string;
}): Promise<StudioPreparedPackCard> {
  const response = await fetch("/api/packs/prepare-card", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await response.json() as StudioPreparedPackCard & { readonly error?: string };
  if (!response.ok) throw new Error(data.error ?? `Pack prepare-card failed (${response.status}).`);
  return data;
}

export async function adoptPackComponent(input: {
  readonly projectId: string;
  readonly packId: string;
  readonly component: string;
  readonly overwrite?: boolean;
  readonly claimCode?: string;
}): Promise<{
  readonly packId: string;
  readonly slug: string;
  readonly package: string;
  readonly adoptedPath: string;
  readonly reused: boolean;
  readonly installedPack: boolean;
}> {
  const response = await fetch("/api/packs/adopt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await response.json() as {
    readonly packId: string;
    readonly slug: string;
    readonly package: string;
    readonly adoptedPath: string;
    readonly reused: boolean;
    readonly installedPack: boolean;
    readonly error?: string;
  };
  if (!response.ok) throw new Error(data.error ?? `Pack component adopt failed (${response.status}).`);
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

export type NleInspectorScene = Extract<NleStudioObservation, { readonly kind: "inspector" }>["value"];
export type NleTransitionInspectorScene = Extract<NleStudioObservation, { readonly kind: "transition-inspector" }>["value"];
export type NleTrackInspectorScene = Extract<NleStudioObservation, { readonly kind: "track-inspector" }>["value"];
export type NleAudioMixInspectorScene = Extract<NleStudioObservation, { readonly kind: "audio-mix-inspector" }>["value"];
export type NleDropDestination = Extract<NleStudioObservation, { readonly kind: "timeline-drop" }>["value"];
export type NleMediaDropDestination = Extract<NleStudioObservation, { readonly kind: "media-drop" }>["value"];
export type NleTimelineCutsResult = Extract<NleStudioObservation, { readonly kind: "timeline-cuts" }>["value"];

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
  readonly readCompositionActions: (selection: NleStudioCompositionSelection) => Promise<NleStudioCompositionActionsProjection>;
  readonly observeBatch: (requests: readonly NleStudioSingleObservationRequest[]) => Promise<readonly NleStudioBatchObservationResult[]>;
  readonly setPreviewTier: (tier: NleStudioPreviewTier) => Promise<NleStudioPreviewProjection>;
  readonly reportPreviewPlayhead: (payload: {
    readonly playheadFrame?: number;
    readonly slowFrame?: number;
    readonly durationMs?: number;
  }) => void;
  readonly clearPreviewCache: () => void;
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
  readonly applyBatch: (value: NleStudioApplyRequest) => Promise<NleStudioApplyResponse>;
  readonly editMediaAsset: (value: ProjectAssetEdit) => Promise<ProjectAssetEditResult>;
  readonly importMedia: (file: File, folder: string | null) => Promise<{ readonly reference: MediaAssetReference }>;
  readonly startAction: (value: NleStudioActionRequest) => Promise<NleStudioActionObservation>;
  readonly readAction: (handle: string) => Promise<NleStudioActionObservation>;
  readonly readPlayableMedia: (media: string) => Promise<NleStudioPlayableMediaProjection>;
  readonly cancelAction: (handle: string) => Promise<NleStudioActionObservation>;
  readonly prepareClientDownload: (value: {
    readonly expectedRevision: string;
    readonly profile: PictureVideoDeliveryProfile;
    readonly composition?: string;
    readonly clientId?: string;
  }) => Promise<PictureClientDownloadPlan>;
  readonly releaseClientDownload: (sessionId: string) => Promise<void>;
  readonly refreshSession: () => Promise<NleStudioStatus>;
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

  const reportPreviewPlayhead: NleSessionClient["reportPreviewPlayhead"] = (payload) => {
    void fetch(resolveUrl("api/preview/playhead"), {
      method: "POST",
      headers: studioHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(payload),
    }).catch(() => undefined);
  };

  const clearPreviewCache: NleSessionClient["clearPreviewCache"] = () => {
    void fetch(resolveUrl("api/preview/cache/clear"), {
      method: "POST",
      headers: studioHeaders(),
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
    if (result.value.media?.root === undefined) {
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

  const applyBatch = (value: NleStudioApplyRequest): Promise<NleStudioApplyResponse> =>
    request("api/apply", value);

  const editMediaAsset = (value: ProjectAssetEdit): Promise<ProjectAssetEditResult> =>
    editProjectMediaAsset(projectId, value);

  const importMedia = (file: File, folder: string | null): Promise<{ readonly reference: MediaAssetReference }> =>
    importProjectMediaFile(projectId, file, folder);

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
    request<PictureClientDownloadPlan>("api/delivery/client-download", value);

  const releaseClientDownload: NleSessionClient["releaseClientDownload"] = async (sessionId) => {
    await fetch(resolveUrl(`api/delivery/client-download/${encodeURIComponent(sessionId)}`), {
      method: "DELETE",
      headers: studioHeaders(),
    }).catch(() => undefined);
  };

  const refreshSession = (): Promise<NleStudioStatus> => request("api/refresh", {});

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
    readCompositionActions,
    observeBatch,
    setPreviewTier,
    reportPreviewPlayhead,
    clearPreviewCache,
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
    applyBatch,
    editMediaAsset,
    importMedia,
    startAction,
    readAction,
    readPlayableMedia,
    cancelAction,
    prepareClientDownload,
    releaseClientDownload,
    refreshSession,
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
