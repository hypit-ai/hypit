import { subscribeApplicationEvents } from "../api.js";
import { createTimelineTimeIndex } from "./timeline-time.js";
import { exactTemporalZero, subtractExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { Dialog } from "@base-ui/react/dialog";
import { Plus } from "lucide-react";
import type { ProjectMediaAssetChange, ProjectMediaLibraryChange } from "@hypit/media/asset/service";
import { acceptsNleMediaTrackRole, defaultNleAudioBusId, transformNlePictureFrame, type NleAudioSend, type NleCommand } from "@hypit/nle";
import type { NleCanvasSceneLayer, NleInspectorEditValue } from "@hypit/nle/surface";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type { NleEditingSurfaceCommand } from "@hypit/nle/surface";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPlayheadClock, usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import type {
  NleStudioBatchObservationResult,
  NleStudioBusProcessEdit,
  NleStudioMediaDrop,
  NleStudioMediaDropPreview,
  NleStudioAdjustCatalogEntry,
  NleStudioCatalogEntry,
  NleStudioComponentCatalogEntry,
  NleStudioInvalidation,
  NleStudioMediaEntry,
  NleStudioOfferingReference,
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
  NleStudioPreviewProjection,
  NleStudioProgrammeProjection,
  NleStudioProcessEdit,
  NleStudioRenderSegmentsProjection,
  NleStudioSingleObservationRequest,
  NleStudioTrackProcessEdit,
  NleStudioTransitionCatalogEntry,
} from "@hypit/nle/session/protocol";
import {
  connectStudioEvents,
  editMediaLibrary,
  ensureGlobalLibraryPackage,
  prepareGlobalLibraryCard,
  importMedia,
  editMediaAsset,
  NleStudioSaveConflict,
  operate,
  readAudioMixInspector,
  readGlobalLibrary,
  readInspector,
  readTrackInspector,
  readTransitionInspector,
  readMediaDrop,
  readOpen,
  readPreviewSegments,
  refreshOpen,
  refreshOpenBatch,
  reloadSession,
  resolveLibraryText,
  resolveStudioUrl,
  saveSession,
  setPreviewTier as reportPreviewTier,
  studioProjectId,
  updatePreviewLease,
  type StudioGlobalLibraryAssetCard,
  type StudioGlobalLibraryPackageCard,
  type StudioGlobalLibraryProjection,
  type StudioPreparedLibraryCard,
} from "./api.js";
import { previewTierFor, type NleStudioPreviewPreference, type NleStudioPreviewTier } from "@hypit/nle/session/shared";
import { CanvasControls, type CanvasDraft } from "./CanvasControls.js";
import { canvasFrameBounds, canvasFrameDeltaMatrix, type CanvasFrame } from "./canvas-geometry.js";
import { IconButton } from "./common.js";
import { AudioMixInspector, AudioTrackInspector, AudioTrackProcessInspector } from "./AudioInspector.js";
import { InspectorParameterSection, isPictureInspectorSection, ItemInspector, PictureInspector, ProcessInspector, ProjectAssetsContext, type InspectorGestures } from "./Inspector.js";
import { InspectorTabs, type InspectorPage } from "./InspectorTabs.js";
import { TimelineSettings } from "./TimelineSettings.js";
import { PanelResizeHandle, TimelineResizeHandle, defaultPanelWidths, minimumPanelWidths, maximumPanelWidths, type PanelSide } from "./PanelResizeHandle.js";
import { StudioBin } from "./StudioBin.js";
import { StudioBinTabs, type BinTab } from "./StudioBinTabs.js";
import { Timeline } from "./Timeline.js";
import { SpeedInspector } from "./SpeedCurve.js";
import { timecode } from "./timecode.js";
import { useProgrammePreview } from "./useProgrammePreview.js";
import type { ProgrammePlaybackMode } from "./programme-playback.js";
import { usePreviewQuality } from "./preview-quality.js";
import { NleDraftClient } from "./draft-client.js";
import { InspectorDraftContext } from "./draft-context.js";
type CanvasInputPlacement = { readonly items: readonly string[]; readonly layout: import("@hypit/nle").NlePictureLayout };
import type { FeedbackComment, FeedbackMark } from "@hypit/project/comments";
import { studioFramePosition, studioFrameTime, studioPositionTime, studioGridPosition } from "@hypit/nle/session/shared";
import { ReviewPanel, useReviewComments } from "./ReviewPanel.js";
import { ReviewOverlay } from "./ReviewOverlay.js";
import {
  DEFAULT_REVIEW_MARK_COLOR,
  indexReviewComments,
  initialReviewState,
  resolveMarkColor,
  withOptionalMarkColor,
  type IndexedReviewComment,
  type ReviewAnnotationTool,
  type ReviewFilter,
  type ReviewInteractionState,
} from "./review-model.js";

import { PreviewMonitor } from "./PreviewMonitor.js";
import { PictureAlignment } from "./PictureAlignment.js";
import { enterMotion } from "./motion.js";
import { editableSelection, resolveGroupSelection, selectionAtFrame } from "./selection.js";
import { useClipClipboard } from "./useClipClipboard.js";
import { Notice } from "../shared/Notice.js";
import { MediaThumbnail } from "./MediaThumbnail.js";
import { useAssetDrag } from "./useAssetDrag.js";
import { mediaFileLabel } from "@hypit/nle/session/shared";
import { cardToActivation, catalogDragId, defaultCatalogTab, libraryCardToDragActivation, stockAssetDragId, stockAssetDragPrefix, type StudioCatalogActivation } from "./catalogDrag.js";
import { mediaDragSource, trackHasRoom, transitionCuts, type MediaDrop, type TimelinePlacementDraft } from "./mediaDrag.js";
import { useEditorPosition } from "./useEditorPosition.js";
import { ExportVideo } from "./ExportVideo.js";
import { studioIcons } from "./studio-icons.js";
import { blurActiveButtonOutsideOverlay, isLibraryGridTarget, isNleShortcutBlocked, releasePointerControlFocus } from "./shortcuts.js";
import { getActiveLocale, subscribeActiveLocale } from "../shared/i18n.js";
import { nleT, useNleT, type NleMessageKey } from "./i18n.js";

function readPanelWidths(): typeof defaultPanelWidths {
  try {
    const saved = JSON.parse(localStorage.getItem("hypit:nle:panel-sizes") ?? "null") as Partial<typeof defaultPanelWidths> | null;
    return Object.fromEntries(Object.entries(defaultPanelWidths).map(([side, fallback]) => {
      const panel = side as PanelSide;
      const value = saved?.[panel];
      return [panel, Number.isFinite(value)
        ? Math.max(minimumPanelWidths[panel], Math.min(maximumPanelWidths[panel], value!)) : fallback];
    })) as typeof defaultPanelWidths;
  } catch { return defaultPanelWidths; }
}

const timelineShareKey = "hypit:nle:timeline-share";
function readTimelineShare(): number {
  try {
    const share = Number(localStorage.getItem(timelineShareKey));
    if (share > 0 && share < 1) return share;
  } catch { /* Layout remains usable without storage. */ }
  return .44;
}

const previewTransportKey = "hypit:nle:preview-transport";
function readPreviewTransport(): ProgrammePlaybackMode {
  try {
    return localStorage.getItem(previewTransportKey) === "render-locked" ? "render-locked" : "realtime";
  } catch { /* Preference can remain session-local. */ }
  return "realtime";
}

const previewTierKey = "hypit:nle:preview-tier";
function readPreviewPreference(): NleStudioPreviewPreference {
  try {
    const saved = localStorage.getItem(previewTierKey);
    if (saved === "auto") return "auto";
    if (saved === "full" || saved === "half" || saved === "quarter") return saved;
  } catch { /* Preference can remain session-local. */ }
  return "auto";
}

const previewPrerenderKey = "hypit:nle:preview-prerender";
function readPreviewPrerender(): boolean {
  try {
    return localStorage.getItem(previewPrerenderKey) !== "false";
  } catch { /* Preference can remain session-local. */ }
  return true;
}

const inspectorRoleKeys = {
  picture: "role.picture", audio: "role.audio", component: "role.component",
  text: "role.text", subtitle: "role.subtitle", sticker: "role.sticker", shape: "role.shape",
  filter: "role.filter", effect: "role.effect",
} as const satisfies Record<NleStudioOpenProjection["timeline"]["scene"]["tracks"][number]["role"], NleMessageKey>;
type EditPosition = { readonly at: ExactTemporalValue; readonly selection: readonly string[]; readonly transition: string | undefined };
type EditHistoryEntry = {
  readonly steps: number;
  readonly before: EditPosition;
  readonly after: EditPosition;
};
type CanvasSubmission = {
  readonly placements: readonly CanvasInputPlacement[];
  readonly composition: string;
  readonly editVersion: number;
  readonly revision?: number;
};
type MediaPlacementAt = Omit<Extract<NleStudioOperation, { kind: "media.place-on-new-tracks" }>, "kind" | "media">;
function mediaDropScope(drop: NleStudioMediaDrop, mediaGeneration: number): string {
  return JSON.stringify([drop.composition, drop.expectedProjectRevision, mediaGeneration, drop.media, drop.target]);
}

function canvasPlacements(layers: readonly NleCanvasSceneLayer[], draft: CanvasDraft,
  linkedTracks: ReadonlySet<string>, pending: ReadonlyMap<string, CanvasFrame>,
): readonly CanvasInputPlacement[] {
  const layer = layers.find(entry => entry.id === draft.id);
  if (layer?.layout === undefined) return [];
  const targets = linkedTracks.has(layer.track) ? layers.filter(entry => entry.track === layer.track) : [layer];
  return targets.flatMap(target => {
    if (target.layout === undefined) return [];
    const base = pending.get(target.id) ?? target.layout;
    const frame = transformNlePictureFrame(base, { from: draft.from, to: draft.frame, anchor: draft.anchor });
    return [{ items: [target.id], layout: { ...target.layout, ...frame } }];
  });
}

export type StudioProps = {
  readonly mode?: "timeline" | "comments";
  readonly onModeChange?: (mode: "timeline" | "comments") => void;
  readonly onSessionExpired?: () => void;
  readonly active?: boolean;
};

function isInActiveProgramme(at: number, playbackEnd: number, editEnd: number): boolean {
  return playbackEnd > 0 && (at < playbackEnd || (at === playbackEnd && editEnd === playbackEnd));
}

function ProgrammePreviewIframe({ entry, title, visible, playheadClock, playbackEnd, editEnd, onLoad }: {
  readonly entry: NleStudioProgrammeProjection;
  readonly title: string;
  readonly visible: boolean;
  readonly playheadClock: PlayheadClock;
  readonly playbackEnd: number;
  readonly editEnd: number;
  readonly onLoad: (entry: NleStudioProgrammeProjection, element: HTMLIFrameElement) => void;
}) {
  const active = useSyncExternalStore(
    playheadClock.subscribe,
    () => isInActiveProgramme(playheadClock.read(), playbackEnd, editEnd),
  );
  return <iframe title={title} sandbox="allow-scripts" tabIndex={-1}
    className="studio-programme-preview" src={entry.document}
    data-active={visible && active}
    onLoad={event => onLoad(entry, event.currentTarget)}/>;
}

function LiveReviewPanel({ playheadClock, ...rest }: Omit<Parameters<typeof ReviewPanel>[0], "currentFrame"> & {
  readonly playheadClock: PlayheadClock;
}) {
  const liveFrame = usePlayheadFrame(playheadClock);
  return <ReviewPanel {...rest} currentFrame={Math.round(liveFrame)}/>;
}

export function Studio({ mode = "timeline", onModeChange, onSessionExpired, active = true }: StudioProps = {}) {
  const activeRef = useRef(active);
  activeRef.current = active;
  const onSessionExpiredRef = useRef(onSessionExpired);
  onSessionExpiredRef.current = onSessionExpired;
  const t = useNleT();
  const locale = useSyncExternalStore(subscribeActiveLocale, getActiveLocale);
  const observedLocale = useRef(locale);
  const reduced = useReducedMotion();
  const history = useRef<{ undo: EditHistoryEntry[]; redo: EditHistoryEntry[] }>({ undo: [], redo: [] });
  const editSteps = useRef(0);
  const externalEdit = useRef(0);
  const editVersion = externalEdit.current;
  const [session, setSession] = useState<NleStudioOpenProjection>();
  const [failure, setFailure] = useState<string>();
  const [saveConflict, setSaveConflict] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [transition, setTransition] = useState<string>();
  const transitionRef = useRef<string | undefined>(undefined);
  const [transitionInspector, setTransitionInspector] = useState<{
    readonly scene: Awaited<ReturnType<typeof readTransitionInspector>>;
    readonly revision: number;
  }>();
  const setTransitionSelection = useCallback((id: string | undefined) => {
    if (transitionRef.current !== id) setTransitionInspector(undefined);
    transitionRef.current = id;
    setTransition(id);
  }, []);
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<string>();
  const audioTrackRef = useRef<string | undefined>(undefined);
  const [trackInspector, setTrackInspector] = useState<{
    readonly scene: Awaited<ReturnType<typeof readTrackInspector>>;
    readonly revision: number;
  }>();
  const [audioMixInspector, setAudioMixInspector] = useState<{
    readonly scene: Awaited<ReturnType<typeof readAudioMixInspector>>;
    readonly revision: number;
  }>();
  const [focusedBus, setFocusedBus] = useState<{ readonly id: string; readonly token: number }>();
  const [inspectorTabRequest, setInspectorTabRequest] = useState<{ readonly id: string; readonly target: string; readonly token: number }>();
  const [activeInspectorTab, setActiveInspectorTab] = useState<string>("timeline");
  const focusToken = useRef(0);
  const setAudioTrackSelection = useCallback((id: string | undefined) => {
    if (audioTrackRef.current !== id) setTrackInspector(undefined);
    audioTrackRef.current = id;
    setSelectedAudioTrack(id);
  }, []);
  const [inspector, setInspector] = useState<Awaited<ReturnType<typeof readInspector>> & { readonly revision: number }>();
  const [frame, updateFrame] = useState(0);
  const [frameGrid, setFrameGrid] = useState(() => { try { return localStorage.getItem("hypit.nle.frame-grid") !== "false"; } catch { return true; } });
  const changeFrameGrid = (value: boolean) => {
    setFrameGrid(value);
    try { localStorage.setItem("hypit.nle.frame-grid", String(value)); } catch { /* Preference can remain session-local. */ }
  };
  const [timelineReveal, setTimelineReveal] = useState<{ frame: number }>();
  const [scrubbing, setScrubbing] = useState(false);
  const scrubbingRef = useRef(false);
  const frameRef = useRef(0);
  const playheadClock = useMemo(() => createPlayheadClock(0), []);
  const playheadTime = useRef<ExactTemporalValue>(exactTemporalZero());
  const resolveEditTime = useRef<(position: number) => ExactTemporalValue>(() => exactTemporalZero());
  const publishPlayhead = useCallback((next: number, exact?: ExactTemporalValue) => {
    playheadTime.current = exact ?? resolveEditTime.current(next);
    frameRef.current = next;
    playheadClock.publish(next);
  }, [playheadClock]);
  const setFrame = useCallback((value: number | ((previous: number) => number), exact?: ExactTemporalValue) => {
    const next = typeof value === "function" ? value(frameRef.current) : value;
    publishPlayhead(next, exact);
    updateFrame(next);
  }, [publishPlayhead]);
  const navigationFrame = useRef<number | undefined>(undefined);
  const clipboardToken = useRef<string | undefined>(undefined);
  const [sourceId, setSourceId] = useState<string>();
  const source = sourceId === undefined ? undefined : session?.media.entries.find(entry => entry.id === sourceId && entry.state === "available");
  const showProgramme = () => setSourceId(undefined);
  const [canvasDragging, setCanvasDragging] = useState(false);
  const [canvasSubmissions, setCanvasSubmissions] = useState<ReadonlyMap<CanvasDraft, CanvasSubmission>>(() => new Map());
  const timelineRoot = useRef<HTMLDivElement>(null);
  const timelineRegionId = useId();
  const [fileDragOverTimeline, setFileDragOverTimeline] = useState(false);
  const [filePlacement, setFilePlacement] = useState<MediaPlacementAt>();
  const dropAsset = useRef<(drop: MediaDrop) => void>(() => {});
  const moveDraggedMedia = useRef<(asset: string, folder: string | null) => void>(() => {});
  const assetDrag = useAssetDrag(session?.timeline.scene, timelineRoot, frame, playheadTime.current, busy, editVersion,
    drop => dropAsset.current(drop), (asset, folder) => moveDraggedMedia.current(asset, folder));
  const mediaDrag = assetDrag.drag?.kind === "media" ? assetDrag.drag : undefined;
  const candidate = mediaDrag?.drop;
  const indexedTime = useMemo(() => session === undefined ? (_position: number): import("@hypit/temporal/algebra").ExactTemporalValue => { throw new Error("Timeline is not open."); }
    : createTimelineTimeIndex(session.timeline.scene, [
      ...Object.values(session.timeline.trimRanges).flatMap(range => Object.values(range).flatMap(value => [value.minimum, value.maximum])),
      ...Object.values(session.timeline.rollRanges).flatMap(value => [value.minimum, value.maximum]),
    ]), [session?.timeline]);
  const editTime = (position: number): ExactTemporalValue => position === frameRef.current ? playheadTime.current : indexedTime(position);
  resolveEditTime.current = editTime;
  const mediaDropRequest: NleStudioMediaDrop | undefined = session === undefined || candidate?.target === undefined
    || candidate.id.startsWith(stockAssetDragPrefix)
    ? undefined : { kind: "media.drop", composition: session.timeline.scene.composition,
      expectedProjectRevision: session.status.projectRevision, media: candidate.id, at: candidate.at ?? editTime(candidate.frame), target: candidate.target };
  const mediaKey = mediaDropRequest === undefined ? undefined : JSON.stringify(mediaDropRequest);
  const mediaScope = session === undefined || mediaDropRequest === undefined
    ? undefined : mediaDropScope(mediaDropRequest, session.media.generation);
  const [resolvedMediaDrop, setResolvedMediaDrop] = useState<{
    key: string; scope: string; preview: NleStudioMediaDropPreview | undefined;
  }>();
  const waitingMediaDrop = useRef<{ key: string; scope: string } | undefined>(undefined);
  const readingMediaDrop = useRef(false);
  useEffect(() => {
    waitingMediaDrop.current = mediaKey === undefined || mediaScope === undefined ? undefined : { key: mediaKey, scope: mediaScope };
    if (readingMediaDrop.current || waitingMediaDrop.current === undefined) return;
    readingMediaDrop.current = true;
    void (async () => {
      try {
        // Pointer movement can outpace the Host. Only the most recent waiting position matters.
        while (waitingMediaDrop.current !== undefined) {
          const request = waitingMediaDrop.current;
          waitingMediaDrop.current = undefined;
          const preview = await readMediaDrop(JSON.parse(request.key)).catch(() => undefined);
          setResolvedMediaDrop({ ...request, preview });
        }
      } finally {
        readingMediaDrop.current = false;
      }
    })();
  }, [mediaKey, mediaScope]);
  const exactPlacement = mediaKey !== undefined && resolvedMediaDrop?.key === mediaKey && resolvedMediaDrop.scope === mediaScope
    ? resolvedMediaDrop : undefined;
  const lastPlacement = mediaScope !== undefined && resolvedMediaDrop?.scope === mediaScope ? resolvedMediaDrop.preview : undefined;
  const dragEntry = mediaDrag?.position === undefined ? undefined : mediaDrag.entry;
  const mediaPreview = useMemo(() => session?.media.derivedViews && dragEntry !== undefined
    ? mediaDragSource(dragEntry) : undefined, [session?.media.derivedViews, dragEntry]);
  const [pendingMediaDrop, setPendingMediaDrop] = useState<{ composition: string; draft: TimelinePlacementDraft; item?: string }>();
  const [pendingLibraryDrops, setPendingLibraryDrops] = useState<readonly { readonly id: string; readonly composition: string; readonly draft: TimelinePlacementDraft }[]>([]);
  const pendingLibraryDropSeq = useRef(0);
  const acceptedMediaDrop = pendingMediaDrop?.item !== undefined && session?.timeline.scene.tracks.some(track =>
    track.items.some(item => item.id === pendingMediaDrop.item));
  const mediaDropBlocked = mediaDrag?.position !== undefined
    && (candidate === undefined || (exactPlacement !== undefined && exactPlacement.preview === undefined));
  const catalogDrag = assetDrag.drag?.kind === "catalog" ? assetDrag.drag : undefined;
  const floatingDrag = assetDrag.drag?.position === undefined ? assetDrag.drag : undefined;
  const FloatingIcon = floatingDrag?.kind === "catalog" ? studioIcons[defaultCatalogTab(floatingDrag.entry)] : undefined;
  const placementDraft: TimelinePlacementDraft | undefined = mediaDrag?.position !== undefined
    ? { position: mediaDrag.position, label: mediaFileLabel(mediaDrag.entry),
      role: exactPlacement?.preview?.role ?? mediaDrag.role, blocked: mediaDropBlocked,
      ...(mediaPreview === undefined ? {} : { preview: mediaPreview }),
      ...(mediaDropBlocked || candidate?.target === undefined ? {} : { target: candidate.target }),
      ...(lastPlacement === undefined ? {} : { shifted: lastPlacement.shifted }),
      ...(candidate?.snapFrame === undefined || mediaDropBlocked ? {} : { snapFrame: candidate.snapFrame }) }
    : catalogDrag?.position !== undefined
      ? { position: catalogDrag.position, label: catalogDrag.entry.title, role: catalogDrag.role,
        blocked: catalogDrag.drop === undefined,
        ...(catalogDrag.drop?.target === undefined ? {} : { target: catalogDrag.drop.target }),
        ...(catalogDrag.drop?.snapFrame === undefined ? {} : { snapFrame: catalogDrag.drop.snapFrame }) }
    : pendingMediaDrop?.composition === session?.timeline.scene.composition && !acceptedMediaDrop ? pendingMediaDrop?.draft : undefined;
  const activePendingPlacements = useMemo(
    () => pendingLibraryDrops
      .filter(entry => entry.composition === session?.timeline.scene.composition)
      .map(entry => entry.draft),
    [pendingLibraryDrops, session?.timeline.scene.composition],
  );

  const [playing, setPlaying] = useState(false);
  const [playFrom, setPlayFrom] = useState<{ generation: string; frame: number; composition: string; projectRevision: number }>();
  const [renderSegments, setRenderSegments] = useState<NleStudioRenderSegmentsProjection>();
  const [muted, setMuted] = useState(false);
  const [previewPreference, setPreviewPreferenceState] = useState<NleStudioPreviewPreference>(readPreviewPreference);
  const [previewTier, setPreviewTierState] = useState<NleStudioPreviewTier>(() => previewTierFor(readPreviewPreference()));
  const [previewTransport, setPreviewTransportState] = useState<ProgrammePlaybackMode>(readPreviewTransport);
  const [previewPrerender, setPreviewPrerenderState] = useState<boolean>(readPreviewPrerender);
  const [playbackProgress, setPlaybackProgress] = useState<{ readonly sent: number; readonly shown: number }>();
  const [binTab, setBinTab] = useState<BinTab>("assets");
  const [globalLibrary, setGlobalLibrary] = useState<StudioGlobalLibraryProjection>();
  const [ensuringKeys, setEnsuringKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inflightCardPrepares = useRef(new Map<string, Promise<StudioPreparedLibraryCard>>());
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const refreshGlobalLibrary = useCallback(async () => {
    const next = await readGlobalLibrary();
    if (next !== undefined) setGlobalLibrary(next);
  }, []);
  useEffect(() => {
    let active = true;
    void readGlobalLibrary().then(result => {
      if (active && result !== undefined) setGlobalLibrary(result);
    });
    const unsubscribe = subscribeApplicationEvents(() => {
      if (active) void refreshGlobalLibrary();
    }, { kinds: new Set(["library.changed", "settings.changed"]) });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [refreshGlobalLibrary]);
  const reviewing = mode === "comments";
  const activeReviewComposition = session?.timeline.scene.composition;
  const review = useReviewComments(reviewing ? activeReviewComposition : undefined);
  const reviewRefreshRef = useRef(review.refresh);
  reviewRefreshRef.current = review.refresh;
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>("all");
  const [reviewState, setReviewState] = useState<ReviewInteractionState>(initialReviewState);
  const [reviewColor, setReviewColor] = useState<string>(() => {
    try {
      const saved = localStorage.getItem("hypit:nle:review-color");
      if (saved !== null && /^#[0-9a-f]{6}$/i.test(saved)) return saved.toLowerCase();
    } catch { /* Preference can remain session-local. */ }
    return DEFAULT_REVIEW_MARK_COLOR;
  });
  const reviewComposerRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    setReviewFilter("all");
    setReviewState(initialReviewState);
  }, [activeReviewComposition, reviewing]);
  const [panelWidths, setPanelWidths] = useState(readPanelWidths);
  const [timelineShare, setTimelineShare] = useState(readTimelineShare);
  const sessionRef = useRef<NleStudioOpenProjection | undefined>(undefined);
  const previewTierRef = useRef<NleStudioPreviewTier>(previewTier);
  const syncedInitialTier = useRef(false);
  const reportPreview = useCallback((tier: NleStudioPreviewTier) => {
    void reportPreviewTier(tier).then(preview => {
      const current = sessionRef.current;
      if (current === undefined) return;
      if (current.preview.state === "available" && preview.state === "available"
        && (current.preview.programme?.contentRevision ?? -1) > (preview.programme?.contentRevision ?? Infinity)) return;
      const next = { ...current, preview };
      sessionRef.current = next;
      setSession(next);
    }).catch(error => setFailure(error instanceof Error ? error.message : String(error)));
  }, []);
  const adoptPreviewTier = useCallback((tier: NleStudioPreviewTier) => {
    if (previewTierRef.current === tier) return;
    previewTierRef.current = tier;
    setPreviewTierState(tier);
    reportPreview(tier);
  }, [reportPreview]);
  const changePreviewPreference = useCallback((preference: NleStudioPreviewPreference) => {
    setPreviewPreferenceState(preference);
    try { localStorage.setItem(previewTierKey, preference); } catch { /* Preference can remain session-local. */ }
    const tier = previewTierFor(preference);
    previewTierRef.current = tier;
    setPreviewTierState(tier);
    reportPreview(tier);
  }, [reportPreview]);
  const changePreviewTransport = useCallback((mode: ProgrammePlaybackMode) => {
    setPreviewTransportState(mode);
    try { localStorage.setItem(previewTransportKey, mode); } catch { /* Preference can remain session-local. */ }
  }, []);
  const changePreviewPrerender = useCallback((enabled: boolean) => {
    setPreviewPrerenderState(enabled);
    try { localStorage.setItem(previewPrerenderKey, enabled ? "true" : "false"); } catch { /* Preference can remain session-local. */ }
  }, []);
  const sessionLoaded = session !== undefined;
  useEffect(() => {
    if (!sessionLoaded) return;
    updatePreviewLease({ prerender: previewPrerender });
  }, [sessionLoaded, previewPrerender]);
  const selectionRef = useRef<readonly string[]>([]);
  const inspectorRead = useRef(0);
  const work = useRef<Promise<void>>(Promise.resolve());
  const editsInFlight = useRef(0);
  const busyRef = useRef(false);
  const selectedTransition = session?.timeline.scene.transitions.find(value => value.id === transition);
  const activeTransition = selectedTransition?.id;
  const picture = session?.preview.state === "available" ? session.preview.programme : undefined;
  const composition = session?.canvas.composition;
  const playbackEnd = session?.timeline.scene.programmeEndFrame ?? 0;
  const editEnd = Math.max(playbackEnd, session?.timeline.scene.editEndFrame ?? 0);
  const inActiveProgramme = isInActiveProgramme(frame, playbackEnd, editEnd);
  const previewFrame = Math.min(Math.floor(frame), Math.max(0, playbackEnd - 1));
  const editRate = session?.timeline.scene.editRate;
  const canPreview = source === undefined && session !== undefined;
  const canPlayProgramme = canPreview && playbackEnd > 0 && picture !== undefined;
  const requested = playing && !busy && canPreview && picture?.generation === playFrom?.generation ? playFrom : undefined;
  const previewQuality = usePreviewQuality({
    auto: previewPreference === "auto" && previewTransport === "realtime",
    playing,
    tier: previewTier,
    fps: editRate === undefined ? 0 : editRate.numerator / editRate.denominator,
    onTier: adoptPreviewTier,
  });
  const stopPlayback = useCallback(() => {
    setPlaying(false);
    setPlaybackProgress(undefined);
    updateFrame(frameRef.current);
  }, []);
  const programme = useProgrammePreview(
    picture, playheadClock, playbackEnd, canPreview, scrubbing,
    renderSegments?.composition === composition ? renderSegments : undefined,
    {
      from: requested?.frame, fps: editRate === undefined ? 0 : editRate.numerator / editRate.denominator,
      muted, mode: previewTransport, onFrame: publishPlayhead,
      onPresented: previewQuality,
      onProgress: setPlaybackProgress,
      onEnd: () => { setFrame(playbackEnd); setPlaying(false); setPlaybackProgress(undefined); },
      onError: message => { setFrame(frameRef.current); setFailure(message); setPlaying(false); setPlaybackProgress(undefined); },
    },
  );
  useEffect(() => {
    if (composition === undefined || picture === undefined) {
      setRenderSegments(undefined);
      return;
    }
    const controller = new AbortController();
    void readPreviewSegments(controller.signal)
      .then(data => { if (!controller.signal.aborted && data !== undefined) setRenderSegments(data); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [composition, picture?.generation]);
  const sessionTier = session?.preview.state === "available" ? session.preview.programme?.tier : undefined;
  useEffect(() => {
    if (sessionTier === undefined) return;
    if (!syncedInitialTier.current) {
      syncedInitialTier.current = true;
      if (previewPreference !== "auto" && previewTierRef.current !== sessionTier) {
        reportPreview(previewTierRef.current);
        return;
      }
    }
    if (sessionTier === previewTierRef.current) return;
    previewTierRef.current = sessionTier;
    setPreviewTierState(sessionTier);
  }, [previewPreference, reportPreview, sessionTier]);
  const visibleGeneration = programme.visible?.generation;
  const visibleRevision = programme.visible?.projectRevision ?? -1;
  const canvasLayers = session?.canvas.layers;
  const tracks = session?.timeline.scene.tracks;
  const linkedLayoutTracks = useMemo(() => new Set(tracks?.filter(track => track.layoutLinked).map(track => track.id)), [tracks]);
  const pendingCanvas = useMemo(() => {
    const byItem = new Map<string, CanvasFrame>();
    for (const { placements: submitted, composition: owner, editVersion: version, revision } of canvasSubmissions.values()) {
      if (owner !== composition || version !== editVersion || (revision !== undefined && revision <= visibleRevision)) continue;
      for (const place of submitted) {
        for (const item of place.items) byItem.set(item, place.layout);
      }
    }
    return { byItem };
  }, [canvasSubmissions, composition, editVersion, visibleRevision]);
  const draftClient = useRef<NleDraftClient>(undefined);
  draftClient.current ??= new NleDraftClient(
    () => sessionRef.current?.status.projectRevision ?? 0,
    preview => {
      const current = sessionRef.current;
      if (current === undefined) return;
      if (current.preview.state === "available" && preview.state === "available"
        && (current.preview.programme?.contentRevision ?? -1) > (preview.programme?.contentRevision ?? Infinity)) return;
      const next = { ...current, preview };
      sessionRef.current = next;
      setSession(next);
    }, error => setFailure(error instanceof Error ? error.message : String(error)),
  );
  const drafts = draftClient.current;
  const sendCommand = (command: NleEditingSurfaceCommand) => drafts.commit(command);
  useEffect(() => () => drafts.cancel(), [drafts]);
  const draftScope = JSON.stringify([composition, selection, transition, selectedAudioTrack, editVersion]);
  useEffect(() => { drafts.cancel(); }, [drafts, draftScope]);
  const drawCanvasDraft = (draft: CanvasDraft | undefined) => {
    if (draft === undefined) {
      programme.setLiveTransform([]);
      drafts.cancel();
      return;
    }
    const layers = sessionRef.current?.canvas.layers ?? [];
    const placements = canvasPlacements(layers, draft, linkedLayoutTracks, pendingCanvas.byItem);
    const transforms: (readonly [string, readonly number[]])[] = [];
    for (const placement of placements) {
      const id = placement.items[0];
      const base = layers.find(layer => layer.id === id)?.layout;
      if (id !== undefined && base !== undefined) {
        transforms.push([id, canvasFrameDeltaMatrix(base, placement.layout)]);
      }
    }
    programme.setLiveTransform(transforms);
  };
  useEffect(() => {
    setCanvasSubmissions(current => {
      const next = new Map(current);
      for (const [draft, entry] of next) {
        if (entry.composition !== composition || entry.editVersion !== editVersion
          || (entry.revision !== undefined && entry.revision <= visibleRevision)) next.delete(draft);
      }
      return next.size === current.size ? current : next;
    });
  }, [composition, editVersion, visibleRevision]);

  useEffect(() => {
    if (!playing) {
      setPlaybackProgress(undefined);
      return;
    }
    if (programme.failure !== undefined || programme.deviceStatus !== undefined || !canPreview || busy || picture === undefined || playFrom === undefined) {
      stopPlayback();
      return;
    }
    if (picture.generation !== playFrom.generation) {
      if (picture.composition === playFrom.composition && picture.projectRevision === playFrom.projectRevision
        && picture.draft === undefined) {
        const resumeFrame = Math.min(Math.floor(frameRef.current), Math.max(0, playbackEnd - 1));
        setPlayFrom({ generation: picture.generation, frame: resumeFrame,
          composition: picture.composition, projectRevision: picture.projectRevision });
      } else {
        stopPlayback();
      }
    }
  }, [playing, canPreview, busy, picture, playFrom, playbackEnd, programme.failure, programme.deviceStatus, stopPlayback]);
  const storeSession = useCallback((next: NleStudioOpenProjection) => {
    const visible = sessionRef.current?.preview;
    if (visible?.state === "available" && next.preview.state === "available"
      && (visible.programme?.contentRevision ?? -1) > (next.preview.programme?.contentRevision ?? Infinity))
      next = { ...next, preview: visible };
    const previous = sessionRef.current?.timeline.scene;
    const timeline = next.timeline.scene;
    if (previous?.composition === timeline.composition) {
      const previousRate = previous.editRate.numerator / previous.editRate.denominator;
      const nextRate = timeline.editRate.numerator / timeline.editRate.denominator;
      const position = previousRate === nextRate ? frameRef.current : frameRef.current * nextRate / previousRate;
      const editMaximum = Math.max(timeline.programmeEndFrame, timeline.editEndFrame);
      const clamped = Math.min(editMaximum, position);
      if (clamped !== frameRef.current) setFrame(clamped, clamped === position ? playheadTime.current : studioPositionTime(clamped, timeline.editRate));
    }
    sessionRef.current = next;
    setSession(next);
    if (next.status.persistence.state === "error") {
      if (next.status.persistence.conflict) { setSaveConflict(true); setConflictOpen(true); }
      else setFailure(next.status.persistence.message);
    }
    if (!next.status.projectDirty) {
      setSaveConflict(false);
    }
  }, [setFrame]);

  const enqueue = useCallback((operation: () => Promise<void>) => {
    const result = work.current.then(operation);
    work.current = result.catch((error: unknown) => {
      if (error instanceof NleStudioSaveConflict) { setSaveConflict(true); setConflictOpen(true); }
      else setFailure(error instanceof Error ? error.message : String(error));
    });
    return work.current;
  }, []);

  const selectItems = useCallback((ids: readonly string[]) => {
    setTransitionSelection(undefined);
    setAudioTrackSelection(undefined);
    if (ids.length === selectionRef.current.length && ids.every((id, index) => id === selectionRef.current[index])) return;
    selectionRef.current = ids;
    setSelection(ids);
    setInspector(undefined);
  }, [setAudioTrackSelection, setTransitionSelection]);

  const refreshInspector = useCallback(async (current: NleStudioOpenProjection) => {
    const read = ++inspectorRead.current;
    const requestLocale = getActiveLocale();
    const selected = selectionRef.current;
    const item = selected.length === 1 ? selected[0] : undefined;
    const transition = transitionRef.current;
    let audioTrack = audioTrackRef.current;
    const { scene } = current.timeline;
    if (transition !== undefined && !scene.transitions.some(entry => entry.id === transition)) {
      setTransitionSelection(undefined);
      return;
    }
    if (item !== undefined && !scene.tracks.some(track => track.items.some(entry => entry.id === item))) {
      selectItems([]);
      return;
    }
    if (audioTrack !== undefined && !scene.tracks.some(track => track.id === audioTrack && track.kind === "audio")) {
      setAudioTrackSelection(undefined);
      audioTrack = undefined;
    }
    if (selected.length > 1) return;
    const revision = current.status.projectRevision;
    const isCurrent = () => inspectorRead.current === read && getActiveLocale() === requestLocale
      && selectionRef.current === selected && transitionRef.current === transition
      && audioTrackRef.current === audioTrack
      && sessionRef.current?.status.projectRevision === revision
      && sessionRef.current.timeline.scene.composition === scene.composition;
    try {
      if (transition !== undefined) {
        const scene = await readTransitionInspector(transition);
        if (isCurrent()) setTransitionInspector({ scene, revision });
      } else if (item !== undefined) {
        const next = await readInspector(item);
        if (isCurrent()) setInspector({ ...next, revision });
      } else if (audioTrack !== undefined) {
        const next = await readTrackInspector(audioTrack);
        if (isCurrent()) setTrackInspector({ scene: next, revision });
      } else {
        const next = await readAudioMixInspector();
        if (isCurrent()) setAudioMixInspector({ scene: next, revision });
      }
    } catch (error) {
      if (isCurrent()) setFailure(error instanceof Error ? error.message : String(error));
    }
  }, [selectItems, setAudioTrackSelection, setTransitionSelection]);

  const resizePanel = (side: PanelSide, width: number) => {
    const next = { ...panelWidths, [side]: width };
    setPanelWidths(next);
    try { localStorage.setItem("hypit:nle:panel-sizes", JSON.stringify(next)); } catch { /* The current layout has already been applied. */ }
  };

  const resizeTimeline = (share: number) => {
    setTimelineShare(share);
    try { localStorage.setItem(timelineShareKey, String(share)); } catch { /* The current layout has already been applied. */ }
  };

  const perform = useCallback(async (operation: () => Promise<void>, {
    gesture, afterGestures = false,
  }: { readonly gesture?: "timeline" | "canvas" | "inspector"; readonly afterGestures?: boolean } = {}) => {
    if (busyRef.current || (gesture === undefined && !afterGestures && editsInFlight.current > 0)) {
      setFailure(nleT("studio.busyEditing"));
      return;
    }
    if (gesture === undefined) {
      busyRef.current = true;
      setBusy(true);
    }
    editsInFlight.current += 1;
    setFailure(undefined); stopPlayback();
    try {
      await enqueue(async () => {
        const position = (): EditPosition => ({ at: playheadTime.current, selection: selectionRef.current, transition: transitionRef.current });
        const before = position();
        editSteps.current = 0;
        try {
          await operation();
        } finally {
          const steps = editSteps.current;
          editSteps.current = 0;
          if (steps > 0) {
            history.current.undo.push({ steps, before, after: position() });
            history.current.redo = [];
          }
        }
      });
    } finally {
      editsInFlight.current -= 1;
      if (gesture === undefined) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [enqueue, storeSession]);

  type InspectorBatchPlan =
    | { readonly kind: "none" }
    | { readonly kind: "transition"; readonly transition: string }
    | { readonly kind: "item"; readonly item: string }
    | { readonly kind: "track"; readonly track: string }
    | { readonly kind: "mix" };

  const planInspectorBatch = useCallback((nextItem?: string): {
    readonly plan: InspectorBatchPlan;
    readonly requests: readonly NleStudioSingleObservationRequest[];
    readonly snapshot: { readonly selection: readonly string[]; readonly transition: string | undefined; readonly audioTrack: string | undefined };
  } => {
    const snapshot = {
      selection: selectionRef.current,
      transition: transitionRef.current,
      audioTrack: audioTrackRef.current,
    };
    if (nextItem !== undefined) {
      return {
        plan: { kind: "item", item: nextItem },
        requests: [{ kind: "inspector", item: nextItem }, { kind: "component-inputs", item: nextItem }],
        snapshot,
      };
    }
    if (snapshot.transition !== undefined) {
      return {
        plan: { kind: "transition", transition: snapshot.transition },
        requests: [{ kind: "transition-inspector", transition: snapshot.transition }],
        snapshot,
      };
    }
    if (snapshot.selection.length > 1) {
      return { plan: { kind: "none" }, requests: [], snapshot };
    }
    if (snapshot.selection.length === 1) {
      const item = snapshot.selection[0]!;
      return {
        plan: { kind: "item", item },
        requests: [{ kind: "inspector", item }, { kind: "component-inputs", item }],
        snapshot,
      };
    }
    if (snapshot.audioTrack !== undefined) {
      return {
        plan: { kind: "track", track: snapshot.audioTrack },
        requests: [{ kind: "track-inspector", track: snapshot.audioTrack }],
        snapshot,
      };
    }
    return {
      plan: { kind: "mix" },
      requests: [{ kind: "audio-mix-inspector" }],
      snapshot,
    };
  }, []);

  const applyInspectorBatch = useCallback((
    next: NleStudioOpenProjection,
    batch: ReturnType<typeof planInspectorBatch>,
    results: readonly NleStudioBatchObservationResult[],
    requestLocale: string,
    explicitItem: string | undefined,
  ): Promise<void> | undefined => {
    if (requestLocale !== getActiveLocale()) return refreshInspector(next);
    if (explicitItem === undefined && (
      selectionRef.current !== batch.snapshot.selection
      || transitionRef.current !== batch.snapshot.transition
      || audioTrackRef.current !== batch.snapshot.audioTrack
    )) {
      return refreshInspector(next);
    }
    const { scene } = next.timeline;
    const revision = next.status.projectRevision;
    inspectorRead.current += 1;
    const { plan } = batch;
    switch (plan.kind) {
      case "none":
        return undefined;
      case "transition": {
        if (!scene.transitions.some(entry => entry.id === plan.transition)) {
          setTransitionSelection(undefined);
          return refreshInspector(next);
        }
        const entry = results[0];
        if (entry?.ok && entry.observation.kind === "transition-inspector") {
          setTransitionInspector({ scene: entry.observation.value, revision });
          return undefined;
        }
        setFailure(entry !== undefined && !entry.ok ? entry.error : "NLE Studio returned an unexpected Transition Inspector observation.");
        return undefined;
      }
      case "item": {
        if (!scene.tracks.some(track => track.items.some(entry => entry.id === plan.item))) {
          selectItems([]);
          return refreshInspector(next);
        }
        const sceneResult = results[0];
        const componentResult = results[1];
        if (sceneResult?.ok && componentResult?.ok
          && sceneResult.observation.kind === "inspector"
          && componentResult.observation.kind === "component-inputs") {
          setInspector({ scene: sceneResult.observation.value, component: componentResult.observation.value, revision });
          return undefined;
        }
        const error = sceneResult !== undefined && !sceneResult.ok ? sceneResult.error
          : componentResult !== undefined && !componentResult.ok ? componentResult.error
          : "NLE Studio returned an unexpected Inspector observation.";
        setFailure(error);
        return undefined;
      }
      case "track": {
        if (!scene.tracks.some(track => track.id === plan.track && track.kind === "audio")) {
          setAudioTrackSelection(undefined);
          return refreshInspector(next);
        }
        const entry = results[0];
        if (entry?.ok && entry.observation.kind === "track-inspector") {
          setTrackInspector({ scene: entry.observation.value, revision });
          return undefined;
        }
        setFailure(entry !== undefined && !entry.ok ? entry.error : "NLE Studio returned an unexpected Track Inspector observation.");
        return undefined;
      }
      case "mix": {
        const entry = results[0];
        if (entry?.ok && entry.observation.kind === "audio-mix-inspector") {
          setAudioMixInspector({ scene: entry.observation.value, revision });
          return undefined;
        }
        setFailure(entry !== undefined && !entry.ok ? entry.error : "NLE Studio returned an unexpected Audio Mix Inspector observation.");
        return undefined;
      }
    }
  }, [refreshInspector, selectItems, setAudioTrackSelection, setTransitionSelection]);

  useEffect(() => {
    let active = true;
    let scheduled = false;
    let open = false;
    let latestStatus: NleStudioOpenProjection["status"] | undefined;
    let pendingProject: { revision: number; invalidated: Set<NleStudioInvalidation> } | undefined;
    const pendingOther = new Set<NleStudioInvalidation>();
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      void enqueue(async () => {
        scheduled = false;
        if (!active) return;
        const projectUpdate = pendingProject;
        pendingProject = undefined;
        const invalidatedSet = new Set(pendingOther);
        pendingOther.clear();
        const status = latestStatus;
        latestStatus = undefined;
        const previous = sessionRef.current;
        const reread = open || previous === undefined;
        open = false;
        if (projectUpdate !== undefined && (previous === undefined || projectUpdate.revision > previous.status.projectRevision)) {
          for (const projection of projectUpdate.invalidated) invalidatedSet.add(projection);
        }
        const invalidated = [...invalidatedSet];
        if (!reread && invalidated.length === 0) {
          if (status !== undefined && JSON.stringify(status) !== JSON.stringify(previous.status)) {
            storeSession({ ...previous, status });
          }
          return;
        }
        const requestLocale = getActiveLocale();
        const batchPlan = !reread && invalidated.includes("inspector") ? planInspectorBatch() : undefined;
        let projection: NleStudioOpenProjection;
        let extra: readonly NleStudioBatchObservationResult[] = [];
        if (reread) {
          projection = await readOpen();
        } else {
          const refreshed = await refreshOpenBatch(
            previous!,
            { ...(status === undefined ? {} : { status }), invalidated },
            batchPlan?.requests ?? [],
          );
          projection = refreshed.session;
          extra = refreshed.extra;
        }
        if (previous === undefined && projection.status.draft !== undefined) {
          await drafts.discardUnclaimed(projection.status.draft.id);
          projection = await readOpen();
        }
        if (!active) return;
        if (previous !== undefined && projection.status.projectRevision !== previous.status.projectRevision) {
          externalEdit.current += 1;
          history.current = { undo: [], redo: [] };
        }
        storeSession(projection);
        if (reread) {
          void refreshInspector(projection);
        } else if (batchPlan !== undefined) {
          void applyInspectorBatch(projection, batchPlan, extra, requestLocale, undefined);
        }
      });
    };
    const disconnect = connectStudioEvents({
      ready: () => { setFailure(undefined); open = true; schedule(); },
      change: event => {
        if (event.scope === "action") return;
        if (event.scope === "feedback") {
          void reviewRefreshRef.current();
          return;
        }
        if (event.scope === "segment-cache") {
          setRenderSegments(event.segments);
          return;
        }
        if (event.kind === "draft.changed" && drafts.owns(event.draftId)) return;
        latestStatus = event.status;
        if (event.scope === "product" && (event.kind === "project.transaction" || event.kind === "project.undo" || event.kind === "project.redo")) {
          const rev = event.status.projectRevision;
          if (pendingProject === undefined || rev > pendingProject.revision) {
            pendingProject = { revision: rev, invalidated: new Set(event.invalidated) };
          } else if (rev === pendingProject.revision) {
            for (const projection of event.invalidated) pendingProject.invalidated.add(projection);
          }
        } else {
          for (const projection of event.invalidated) pendingOther.add(projection);
        }
        schedule();
      },
      invalid: error => setFailure(error.message),
      sessionExpired: () => onSessionExpiredRef.current?.(),
    });
    return () => { active = false; disconnect(); };
  }, [applyInspectorBatch, drafts, enqueue, planInspectorBatch, refreshInspector, storeSession]);

  useEffect(() => {
    if (observedLocale.current === locale) return;
    observedLocale.current = locale;
    void enqueue(async () => {
      const session = sessionRef.current;
      if (session === undefined || locale !== getActiveLocale()) return;
      const batchPlan = planInspectorBatch();
      const { session: projection, extra } = await refreshOpenBatch(
        session,
        { status: session.status, invalidated: ["timeline", "canvas", "catalog"] },
        batchPlan.requests,
      );
      if (locale !== getActiveLocale()) return;
      storeSession(projection);
      void applyInspectorBatch(projection, batchPlan, extra, locale, undefined);
    });
  }, [applyInspectorBatch, enqueue, locale, planInspectorBatch, storeSession]);

  const select = useCallback((ids: readonly string[]) => {
    const previous = selectionRef.current;
    const hadTransition = transitionRef.current !== undefined;
    const hadAudioTrack = audioTrackRef.current !== undefined;
    selectItems(ids);
    if (previous === selectionRef.current && !hadTransition && !hadAudioTrack) return;
    if (sessionRef.current !== undefined) void refreshInspector(sessionRef.current);
  }, [refreshInspector, selectItems]);

  useEditorPosition(session, { at: playheadTime.current, selection, previewExpanded }, navigationFrame, value => {
    setFrame(studioFramePosition(value.at, sessionRef.current!.timeline.scene.editRate), value.at); select(value.selection); setPreviewExpanded(value.previewExpanded);
  });

  const acceptReceipt = useCallback(async (receipt: NleStudioOperationReceipt, item?: string, {
    recordHistory = true, waitForInspector = false, preview,
  }: {
    readonly recordHistory?: boolean;
    readonly waitForInspector?: boolean;
    readonly preview?: NleStudioPreviewProjection;
  } = {}) => {
    const current = sessionRef.current;
    if (current === undefined) return;
    const needsInspector = item !== undefined || receipt.invalidated.includes("inspector");
    const requestLocale = getActiveLocale();
    const batchPlan = needsInspector ? planInspectorBatch(item) : undefined;
    const { session: next, extra } = await refreshOpenBatch(
      current,
      receipt,
      batchPlan?.requests ?? [],
      preview === undefined ? {} : { preview },
    );
    if (recordHistory && receipt.projectChanged) editSteps.current += 1;
    storeSession(next);
    if (item !== undefined) selectItems([item]);
    if (batchPlan !== undefined) {
      const fallback = applyInspectorBatch(next, batchPlan, extra, requestLocale, item);
      if (waitForInspector && fallback !== undefined) await fallback;
    }
  }, [applyInspectorBatch, planInspectorBatch, selectItems, storeSession]);

  const command = useCallback((value: NleEditingSurfaceCommand) => perform(async () => {
    const { receipt, preview } = await sendCommand(value);
    await acceptReceipt(receipt, undefined, {
      ...(preview === undefined ? {} : { preview }),
      waitForInspector: value.kind === "inspector.edit" || value.kind === "inspector.list"
        || value.kind === "transition-inspector.edit" || value.kind === "track-inspector.edit"
        || value.kind === "audio-mix-inspector.edit",
    });
  }), [acceptReceipt, perform]);

  const transact = useCallback((commands: readonly NleCommand[]) => {
    if (session === undefined) return;
    return command({ kind: "project.transact", expectedProjectRevision: session.status.projectRevision, commands });
  }, [command, session]);

  const removeSelection = useCallback(() => {
    if (session === undefined || (selection.length === 0 && activeTransition === undefined)) return;
    const context = {
      composition: session.timeline.scene.composition,
      expectedProjectRevision: session.status.projectRevision,
    };
    void perform(async () => {
      const receipt = await operate(activeTransition === undefined
        ? { ...context, kind: "timeline.remove", items: selection }
        : { ...context, kind: "transition.remove", transition: activeTransition });
      selectItems([]);
      await acceptReceipt(receipt);
    });
  }, [acceptReceipt, activeTransition, perform, selection, selectItems, session]);

  const editClipboard = useCallback((kind: "clipboard.copy" | "clipboard.cut" | "clipboard.paste", token?: string) => {
    if (session === undefined) return;
    const target = {
      composition: session.timeline.scene.composition,
      expectedProjectRevision: session.status.projectRevision,
    };
    void perform(async () => {
      if (kind === "clipboard.paste") {
        const receipt = await operate({ ...target, kind, at: editTime(frame) });
        const item = receipt.result?.item;
        await acceptReceipt(receipt, typeof item === "string" ? item : undefined);
      } else {
        await acceptReceipt(await operate({ ...target, kind, items: selection }));
        clipboardToken.current = token;
        if (kind === "clipboard.cut") {
          selectItems([]);
        }
      }
    });
  }, [acceptReceipt, frame, perform, selection, selectItems, session]);

  useClipClipboard({
    available: session !== undefined && !busy && source === undefined,
    canCopy: selection.length > 0,
    copy: (token, cut) => editClipboard(cut ? "clipboard.cut" : "clipboard.copy", token),
    paste: token => {
      if (token === clipboardToken.current && (session?.clipboard.items ?? 0) > 0) editClipboard("clipboard.paste");
    },
  });

  const togglePlayback = useCallback(() => {
    if (playing) { stopPlayback(); return; }
    if (editsInFlight.current > 0 || !canPreview || playbackEnd <= 0 || picture === undefined) return;
    const start = frameRef.current >= playbackEnd ? 0 : Math.floor(frameRef.current);
    if (previewTransport === "realtime") programme.unlockAudio();
    setPlaybackProgress(undefined);
    setFrame(start);
    setPlayFrom({ generation: picture.generation, frame: start,
      composition: picture.composition, projectRevision: picture.projectRevision });
    setPlaying(true);
  }, [canPreview, picture, playbackEnd, playing, previewTransport, programme.unlockAudio, setFrame, stopPlayback]);

  const keyboard = useRef<(event: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    if (!active && playing) {
      stopPlayback();
    }
  }, [active, playing, stopPlayback]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!activeRef.current || busyRef.current) return;
      keyboard.current(event);
    };
    const releaseOnClick = (event: MouseEvent) => {
      if (!activeRef.current || event.detail === 0) return;
      releasePointerControlFocus(event.target);
    };
    const releaseOnPointerUp = (event: PointerEvent) => {
      if (!activeRef.current) return;
      if (event.target instanceof HTMLInputElement && event.target.type === "range") {
        releasePointerControlFocus(event.target);
      }
    };
    window.addEventListener("keydown", key);
    document.addEventListener("click", releaseOnClick);
    document.addEventListener("pointerup", releaseOnPointerUp);
    return () => {
      window.removeEventListener("keydown", key);
      document.removeEventListener("click", releaseOnClick);
      document.removeEventListener("pointerup", releaseOnPointerUp);
    };
  }, []);

  const activeItems = useMemo(() => {
    if (!inActiveProgramme) return new Set<string>();
    return new Set(session?.timeline.scene.tracks.flatMap(track => track.enabled ? track.items : [])
      .filter(item => previewFrame >= item.startFrame && previewFrame < item.startFrame + item.durationFrames && item.enabled)
      .map(item => item.id) ?? []);
  }, [inActiveProgramme, previewFrame, session]);

  if (session === undefined) return <div className="nle-editor nle-loading">{failure ?? t("studio.opening")}</div>;
  const scene = session.timeline.scene;
  const fps = scene.editRate.numerator / scene.editRate.denominator;
  const mediaByPath = new Map(session.media.entries.map(entry => [entry.id, entry] as const));
  const mediaByItem = new Map(session.timeline.itemMedia.map(entry => [entry.item, entry.media] as const));
  const mediaForItem = (itemId: string) => mediaByPath.get(mediaByItem.get(itemId) ?? "");
  const selectedTrack = selection.length === 1
    ? scene.tracks.find(track => track.items.some(item => item.id === selection[0])) : undefined;
  const selectedProjectItem = selectedTrack?.items.find(item => item.id === selection[0]);
  const expanded = previewExpanded || reviewing;
  const classes = `nle-editor${expanded ? " nle-preview-expanded" : ""}${reviewing ? " nle-review-mode" : ""}`;
  const projectName = session.project.name;
  const inspectorEdit = (section: string, field: string, value: NleInspectorEditValue) => {
    if (selection[0] === undefined) return;
    return command({ kind: "inspector.edit", expectedProjectRevision: session.status.projectRevision,
      item: selection[0], section, field, value });
  };
  const operationContext = {
    composition: scene.composition,
    expectedProjectRevision: session.status.projectRevision,
  };
  const currentGestureTimeline = () => {
    const current = sessionRef.current;
    if (current === undefined || editVersion !== externalEdit.current
      || current.timeline.scene.composition !== scene.composition
      || current.timeline.scene.editRate.numerator !== scene.editRate.numerator
      || current.timeline.scene.editRate.denominator !== scene.editRate.denominator) {
      throw new Error(nleT("studio.timelineChangedDuringDrag"));
    }
    return current;
  };
  const commitGestureEdit = (gesture: "timeline" | "inspector",
    submit: (current: NleStudioOpenProjection) => Promise<NleStudioOperationReceipt | { readonly receipt: NleStudioOperationReceipt; readonly preview?: NleStudioPreviewProjection }>) =>
    new Promise<number | undefined>(settle => {
      void perform(async () => {
        const outcome = await submit(currentGestureTimeline());
        const { receipt, preview } = "receipt" in outcome ? outcome : { receipt: outcome, preview: undefined };
        await acceptReceipt(receipt, undefined, preview === undefined ? {} : { preview });
        settle(receipt.status.projectRevision);
      }, { gesture }).then(() => settle(undefined), () => settle(undefined));
    });
  const commitTimelineEdit = (submit: (current: NleStudioOpenProjection) => Promise<NleStudioOperationReceipt | { readonly receipt: NleStudioOperationReceipt; readonly preview?: NleStudioPreviewProjection }>) =>
    commitGestureEdit("timeline", submit).then(() => undefined);
  const commitTimelineGesture = (operation: NleStudioOperation) => commitTimelineEdit(current =>
    operate({ ...operation, expectedProjectRevision: current.status.projectRevision }));
  const resizeTransition = (transition: string, durationFrames: number) => commitTimelineGesture({
    ...operationContext, kind: "transition.resize", transition, duration: studioPositionTime(durationFrames, scene.editRate),
  });
  const place = (operation: NleStudioOperation, afterGestures = false, run = perform) => run(async () => {
    const expectedProjectRevision = afterGestures
      ? currentGestureTimeline().status.projectRevision
      : (sessionRef.current?.status.projectRevision ?? operation.expectedProjectRevision);
    const receipt = await operate({ ...operation, expectedProjectRevision });
    await acceptReceipt(receipt, typeof receipt.result?.item === "string" ? receipt.result.item : undefined);
    if ((operation.kind === "transition.materialize" || operation.kind === "transition.replace")
      && typeof receipt.result?.transition === "string") selectTransition(receipt.result.transition);
  }, { afterGestures });
  const editProcess = (edit: NleStudioProcessEdit) => void perform(async () => {
    await acceptReceipt(await operate({ ...operationContext, ...edit }));
  });
  const editTrackProcess = (edit: NleStudioTrackProcessEdit) => void perform(async () => {
    await acceptReceipt(await operate({ ...operationContext, ...edit }), undefined, { waitForInspector: true });
  });
  const editBusProcess = (edit: NleStudioBusProcessEdit) => void perform(async () => {
    await acceptReceipt(await operate({ ...operationContext, ...edit }), undefined, { waitForInspector: true });
  });
  const selectAudioTrack = (trackId: string) => {
    showProgramme();
    if (audioTrackRef.current === trackId && selectionRef.current.length === 0 && transitionRef.current === undefined) {
      setAudioTrackSelection(undefined);
      if (sessionRef.current !== undefined) void refreshInspector(sessionRef.current);
      return;
    }
    selectItems([]);
    setAudioTrackSelection(trackId);
    if (sessionRef.current !== undefined) void refreshInspector(sessionRef.current);
  };
  const navigate = (operation: NleStudioOperation) => void perform(async () => {
    showProgramme();
    const receipt = await operate(operation);
    const moved = receipt.result?.composition !== scene.composition;
    navigationFrame.current = moved && operation.kind !== "composition.select" && typeof receipt.result?.frame === "number"
      ? receipt.result.frame : undefined;
    await acceptReceipt(receipt);
  });
  const openCreatedComposition = async (id: string, receipt: NleStudioOperationReceipt) => {
    await acceptReceipt(receipt);
    await acceptReceipt(await operate({ kind: "composition.select", target: id, composition: scene.composition,
      expectedProjectRevision: receipt.status.projectRevision }));
    showProgramme();
    selectItems([]);
    setFrame(0);
  };
  type DeferredCatalogContext = { readonly composition: string; readonly expectedProjectRevision: number };
  const catalogOperationContext = (override?: DeferredCatalogContext) => ({
    ...operationContext,
    ...(override === undefined ? {} : { composition: override.composition }),
    expectedProjectRevision: override?.expectedProjectRevision
      ?? sessionRef.current?.status.projectRevision
      ?? operationContext.expectedProjectRevision,
  });
  const placement = (drop?: MediaDrop, override?: DeferredCatalogContext) => ({
    ...catalogOperationContext(override),
    at: drop?.at ?? editTime(drop?.frame ?? frame),
    ...(drop?.target === undefined ? {} : { target: drop.target }),
  });
  const materialize = (entry: StudioCatalogActivation, drop: MediaDrop | undefined, run: typeof perform, override?: DeferredCatalogContext) => place({
    ...placement(drop, override),
    kind: "component.materialize",
    package: entry.package,
    offering: entry.offering,
    ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
    ...(entry.durationOverride === undefined ? {} : { duration: entry.durationOverride }),
    ...(entry.layoutOverride === undefined ? {} : { layout: entry.layoutOverride }),
    ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
    ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
  }, drop !== undefined && override === undefined, run);
  const mediaPlacementAtPlayhead = (): MediaPlacementAt => ({ ...operationContext, at: editTime(Math.max(0, frameRef.current)) });
  const placeMediaOnNewTracks = (media: readonly string[], at: MediaPlacementAt) => operate({
    kind: "media.place-on-new-tracks", ...at, media,
  });
  const acceptMediaPlacement = (receipt: NleStudioOperationReceipt) => {
    showProgramme();
    const item = receipt.result?.item;
    return acceptReceipt(receipt, typeof item === "string" ? item : undefined);
  };
  const applyLutAssetInSession = async (
    initialSession: NleStudioOpenProjection,
    lutPath: string,
    targetItem?: string,
  ) => {
    let current = initialSession;
    const targets = targetItem !== undefined ? [targetItem] : processTargets("picture", selection).map(item => item.id);
    const hasColorFine = current.catalog.entries.some(item => item.package === "@hypit/color-fine" && item.offering === "grade");
    if (!hasColorFine) {
      const projectId = studioProjectId();
      if (projectId !== undefined) {
        await ensureGlobalLibraryPackage({ projectId, package: "@hypit/color-fine" });
        await refreshGlobalLibrary();
        current = await refreshOpen(current, { status: current.status, invalidated: ["catalog"] });
        storeSession(current);
      }
    }
    const baseCtx = {
      composition: current.timeline.scene.composition,
      expectedProjectRevision: current.status.projectRevision,
    };
    if (targets.length > 0) {
      const receipt = await operate({
        ...baseCtx,
        kind: "process.materialize",
        package: "@hypit/color-fine",
        offering: "grade",
        items: targets,
        assets: { lut: lutPath },
      });
      await acceptReceipt(receipt, targets[0]);
    } else {
      const receipt = await operate({
        ...baseCtx,
        kind: "adjust.materialize",
        package: "@hypit/color-fine",
        offering: "grade",
        at: editTime(frameRef.current),
        assets: { lut: lutPath },
      });
      const targetId = typeof receipt.result?.item === "string" ? receipt.result.item : undefined;
      await acceptReceipt(receipt, targetId);
    }
  };
  const applyLutAsset = (entry: NleStudioMediaEntry, targetItem?: string) => {
    void perform(async () => {
      const current = sessionRef.current;
      if (current === undefined) return;
      await applyLutAssetInSession(current, entry.id, targetItem);
    });
  };

  // Single-owner deduplicated Global Library card preparation (shared by drag-start prefetch, drop, and click).
  const ensureLibraryCardPrepared = (cardId: string): Promise<StudioPreparedLibraryCard> => {
    const existing = inflightCardPrepares.current.get(cardId);
    if (existing !== undefined) return existing;
    const projectId = studioProjectId();
    setEnsuringKeys(prev => {
      if (prev.has(cardId)) return prev;
      const next = new Set(prev);
      next.add(cardId);
      return next;
    });
    const promise = (async () => {
      const prepared = await prepareGlobalLibraryCard({
        cardId,
        ...(projectId === undefined ? {} : { projectId }),
        locale,
      });
      void refreshGlobalLibrary();
      return prepared;
    })().finally(() => {
      if (inflightCardPrepares.current.get(cardId) === promise) {
        inflightCardPrepares.current.delete(cardId);
      }
      setEnsuringKeys(prev => {
        if (!prev.has(cardId)) return prev;
        const next = new Set(prev);
        next.delete(cardId);
        return next;
      });
    });
    inflightCardPrepares.current.set(cardId, promise);
    return promise;
  };

  const prefetchDraggedCatalog = (entry: StudioCatalogActivation) => {
    if (entry.cardId === undefined) return;
    const card = (globalLibrary?.cards ?? []).find(
      (candidate): candidate is StudioGlobalLibraryPackageCard => candidate.kind !== "asset" && candidate.id === entry.cardId,
    );
    if (card === undefined) return;
    const adopted = sessionRef.current?.catalog.entries.some(item => item.package === card.package && item.offering === card.offering) === true;
    if (adopted && card.resident && !cardNeedsAssetPreparation(card.overrides?.assets)) return;
    void ensureLibraryCardPrepared(card.id).catch(() => undefined);
  };

  const prefetchDraggedMedia = (entry: NleStudioMediaEntry) => {
    if (!entry.id.startsWith(stockAssetDragPrefix)) return;
    const card = (globalLibrary?.cards ?? []).find(
      (candidate): candidate is StudioGlobalLibraryAssetCard => candidate.kind === "asset" && stockAssetDragId(candidate.id) === entry.id,
    );
    if (card === undefined) return;
    void ensureLibraryCardPrepared(card.id).catch(() => undefined);
  };

  const resolveDeferredDrop = (
    refreshed: NleStudioOpenProjection,
    dropComposition: string,
    dropAt: ExactTemporalValue,
    drop: MediaDrop,
    checkRoom = false,
  ): MediaDrop => {
    if (drop.target !== undefined && refreshed.timeline.scene.composition === dropComposition) {
      if ("track" in drop.target) {
        const targetTrack = drop.target.track;
        const track = refreshed.timeline.scene.tracks.find(candidate => candidate.id === targetTrack);
        const durationFrames = drop.position?.durationFrames ?? 0;
        if (track === undefined || track.locked || (checkRoom && durationFrames > 0 && !trackHasRoom(track, drop.frame, durationFrames))) {
          return { ...drop, at: dropAt, target: { gap: true } };
        }
      } else if ("gap" in drop.target && drop.target.before !== undefined) {
        const beforeTrack = drop.target.before;
        if (!refreshed.timeline.scene.tracks.some(candidate => candidate.id === beforeTrack)) {
          return { ...drop, at: dropAt, target: { gap: true } };
        }
      }
    }
    return { ...drop, at: dropAt };
  };

  const prepareAndActivateGlobalCard = (card: StudioGlobalLibraryPackageCard, drop?: MediaDrop) => {
    const dropComposition = scene.composition;
    const dropAt = drop === undefined ? undefined : (drop.at ?? editTime(drop.frame));
    let pendingId: string | undefined;
    if (drop?.target !== undefined && drop.position !== undefined) {
      const descriptor = libraryCardToDragActivation(card, scene.editRate, locale);
      if (descriptor.kind === "component" || descriptor.kind === "adjust") {
        pendingId = `pending-card-${++pendingLibraryDropSeq.current}`;
        const draft: TimelinePlacementDraft = {
          id: pendingId,
          position: drop.position,
          role: descriptor.role,
          label: descriptor.title,
          target: drop.target,
          pending: true,
        };
        setPendingLibraryDrops(prev => [...prev, { id: pendingId!, composition: dropComposition, draft }]);
      }
    }
    const clearPending = () => {
      if (pendingId === undefined) return;
      const removeId = pendingId;
      setPendingLibraryDrops(prev => prev.filter(entry => entry.id !== removeId));
    };
    void (async () => {
      try {
        const prepared = await ensureLibraryCardPrepared(card.id);
        if (prepared.kind === "asset") return;
        await perform(async () => {
          const current = sessionRef.current;
          if (current === undefined) return;
          const invalidated: NleStudioInvalidation[] = prepared.adoptedAssets.length > 0
            ? ["catalog", "media", "media-library"]
            : ["catalog"];
          const refreshed = await refreshOpen(current, { status: current.status, invalidated });
          storeSession(refreshed);
          const activated = refreshed.catalog.entries.find(item => item.package === card.package && item.offering === card.offering);
          if (activated !== undefined) {
            const safeDrop = drop !== undefined && dropAt !== undefined
              ? resolveDeferredDrop(refreshed, dropComposition, dropAt, drop, true)
              : undefined;
            const deferredCtx: DeferredCatalogContext = {
              composition: drop !== undefined ? dropComposition : refreshed.timeline.scene.composition,
              expectedProjectRevision: refreshed.status.projectRevision,
            };
            await activateCatalogEntryDirect(
              cardToActivation(activated, card, locale, prepared.resolvedAssets),
              safeDrop,
              operation => operation(),
              deferredCtx,
            );
          }
        });
      } catch (error) {
        setFailure(error instanceof Error ? error.message : String(error));
      } finally {
        clearPending();
      }
    })();
  };

  const ensureAndPlaceGlobalAsset = (card: StudioGlobalLibraryAssetCard, drop?: MediaDrop) => {
    const dropComposition = scene.composition;
    const dropAt = drop === undefined ? undefined : (drop.at ?? editTime(drop.frame));
    let pendingId: string | undefined;
    if (drop?.target !== undefined && drop.position !== undefined
      && (card.assetKind === "audio" || card.assetKind === "video" || card.assetKind === "image")) {
      pendingId = `pending-asset-${++pendingLibraryDropSeq.current}`;
      const label = resolveLibraryText(card.title, locale) || globalLibrary?.assets?.[card.asset]?.name || card.asset;
      const draft: TimelinePlacementDraft = {
        id: pendingId,
        position: drop.position,
        role: card.assetKind === "audio" ? "audio" : "picture",
        label,
        target: drop.target,
        pending: true,
      };
      setPendingLibraryDrops(prev => [...prev, { id: pendingId!, composition: dropComposition, draft }]);
    }
    const clearPending = () => {
      if (pendingId === undefined) return;
      const removeId = pendingId;
      setPendingLibraryDrops(prev => prev.filter(entry => entry.id !== removeId));
    };
    void (async () => {
      try {
        const prepared = await ensureLibraryCardPrepared(card.id);
        if (prepared.kind !== "asset") return;
        await perform(async () => {
          const current = sessionRef.current;
          if (current === undefined) return;
          const refreshed = await refreshOpen(current, { status: current.status, invalidated: ["media", "media-library"] });
          storeSession(refreshed);
          if (prepared.adoptedPath === undefined) return;
          if (card.assetKind === "lut") {
            await applyLutAssetInSession(refreshed, prepared.adoptedPath, drop?.item);
            return;
          }
          if (card.assetKind === "audio" || card.assetKind === "video" || card.assetKind === "image") {
            const baseCtx = {
              composition: drop !== undefined ? dropComposition : refreshed.timeline.scene.composition,
              expectedProjectRevision: refreshed.status.projectRevision,
            };
            if (drop?.target !== undefined && dropAt !== undefined) {
              const safeDrop = resolveDeferredDrop(refreshed, dropComposition, dropAt, drop);
              const receipt = await operate({
                kind: "media.drop",
                ...baseCtx,
                media: prepared.adoptedPath,
                at: safeDrop.at ?? dropAt,
                target: safeDrop.target!,
              });
              await acceptMediaPlacement(receipt);
            } else {
              const at: MediaPlacementAt = {
                ...baseCtx,
                at: editTime(Math.max(0, frameRef.current)),
              };
              await acceptMediaPlacement(await placeMediaOnNewTracks([prepared.adoptedPath], at));
            }
          }
        });
      } catch (error) {
        setFailure(error instanceof Error ? error.message : String(error));
      } finally {
        clearPending();
      }
    })();
  };

  const addProjectMedia = (entry: NleStudioMediaEntry) => {
    if (entry.kind === "lut") {
      applyLutAsset(entry);
      return;
    }
    const at = mediaPlacementAtPlayhead();
    void perform(async () => acceptMediaPlacement(await placeMediaOnNewTracks([entry.id], at)));
  };
  const dropProjectMedia = (entry: NleStudioMediaEntry, drop: MediaDrop) => {
    if (entry.kind === "lut") {
      applyLutAsset(entry, drop.item);
      return;
    }
    if (drop.target === undefined || drop.position === undefined) return;
    if (busyRef.current) { setFailure(nleT("studio.busyEditing")); return; }
    const request: NleStudioMediaDrop = { kind: "media.drop", ...operationContext, media: entry.id,
      at: drop.at ?? editTime(drop.frame), target: drop.target };
    const key = JSON.stringify(request);
    const previewForTarget = resolvedMediaDrop?.scope === mediaDropScope(request, session.media.generation)
      ? resolvedMediaDrop : undefined;
    const confirmed = previewForTarget?.key === key ? previewForTarget : undefined;
    const position = drop.position;
    const source = mediaPreview ?? (session.media.derivedViews ? mediaDragSource(entry) : undefined);
    const draft: TimelinePlacementDraft = { position, role: entry.kind === "audio" ? "audio" : "picture", label: entry.name,
      target: drop.target, ...(source === undefined ? {} : { preview: source }),
      ...(drop.snapFrame === undefined ? {} : { snapFrame: drop.snapFrame }) };
    setPendingMediaDrop({ composition: request.composition, draft });
    void perform(async () => {
      try {
        const current = currentGestureTimeline();
        const acceptedRequest = { ...request, expectedProjectRevision: current.status.projectRevision };
        const cached = request.expectedProjectRevision === acceptedRequest.expectedProjectRevision
          && session.media.generation === current.media.generation ? confirmed?.preview : undefined;
        const preview = cached ?? await readMediaDrop(acceptedRequest);
        const pending = { composition: request.composition, draft: { ...draft, role: preview.role, shifted: preview.shifted,
          position: { ...position, durationFrames: preview.durationFrames } } };
        setPendingMediaDrop(pending);
        const receipt = await operate(acceptedRequest);
        const item = receipt.result?.item;
        if (typeof item === "string") setPendingMediaDrop({ ...pending, item });
        await acceptMediaPlacement(receipt);
      } finally {
        setPendingMediaDrop(undefined);
      }
    }, { afterGestures: true });
  };
  const importProjectMedia = (files: readonly File[], folder: string | null, placement?: MediaPlacementAt) => void perform(async () => {
    if (placement !== undefined) setFilePlacement(placement);
    const media: string[] = [];
    const failures: string[] = [];
    let latest: NleStudioOperationReceipt | undefined;
    try {
      for (const file of files) {
        try {
          latest = await importMedia(file, folder);
          const id = latest.result?.media;
          if (typeof id !== "string") throw new Error(nleT("studio.importMissingRef"));
          media.push(id);
        } catch (error) {
          failures.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (latest !== undefined) await acceptReceipt(latest);
      if (placement !== undefined && media.length > 0) {
        let receipt: NleStudioOperationReceipt;
        try {
          receipt = await placeMediaOnNewTracks(media, { ...placement,
            expectedProjectRevision: currentGestureTimeline().status.projectRevision });
        } catch (error) {
          failures.push(nleT("studio.importedNotPlaced", { count: media.length, error: error instanceof Error ? error.message : String(error) }));
          setFailure(failures.join("; "));
          return;
        }
        await acceptMediaPlacement(receipt);
      }
      if (failures.length > 0) setFailure(failures.join("; "));
    } finally {
      setFilePlacement(undefined);
    }
  }, { afterGestures: true });
  const changeMediaLibrary = (change: ProjectMediaLibraryChange) => {
    const library = sessionRef.current?.mediaLibrary;
    if (library?.state !== "available") return;
    void enqueue(async () => {
      setFailure(undefined);
      try {
        await acceptReceipt(await editMediaLibrary({ ...change, expectedRevision: library.revision }));
      } catch (error) {
        const current = sessionRef.current;
        if (current) storeSession(await refreshOpen(current, { status: current.status, invalidated: ["media-library"] }));
        throw error;
      }
    });
  };
  const changeMediaAsset = (change: ProjectMediaAssetChange) => void enqueue(async () => {
    const current = sessionRef.current;
    if (current === undefined) return;
    setFailure(undefined);
    await acceptReceipt(await editMediaAsset({ ...change, expectedGeneration: current.media.generation }));
    if (change.kind === "asset.remove") setSourceId(previous => previous === change.asset.path ? undefined : previous);
  });
  moveDraggedMedia.current = (asset, folder) => changeMediaLibrary({ kind: "asset.move", asset: { path: asset }, folder });
  const processTargets = (medium: "audio" | "picture", ids: readonly string[]) => {
    const candidates = new Set(editableSelection(scene, ids));
    return scene.tracks.flatMap(track => track.items.filter(item =>
      candidates.has(item.id) && item.kind === "present" && item.signals[medium]));
  };
  const materializeProcess = (entry: StudioCatalogActivation, target?: string, run = perform, override?: DeferredCatalogContext) => {
    const items = target === undefined ? selection : [target];
    const afterGestures = target !== undefined && override === undefined;
    if (items.length === 0) return;
    return run(async () => {
      const status = (afterGestures ? currentGestureTimeline() : sessionRef.current!).status;
      const receipt = await operate({
        ...catalogOperationContext(override),
        kind: "process.materialize",
        package: entry.package,
        offering: entry.offering,
        items,
        ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
        ...(entry.controlTimeOverride === undefined ? {} : { controlTime: entry.controlTimeOverride }),
        ...(entry.activeRangeOverride === undefined ? {} : { activeRange: entry.activeRangeOverride }),
        ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
        ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
        expectedProjectRevision: status.projectRevision,
      });
      if (target !== undefined) showProgramme();
      const focusTarget = target ?? (items.length === 1 ? items[0] : undefined);
      if (focusTarget !== undefined) {
        const token = ++focusToken.current;
        setInspectorTabRequest({ id: "process", target: focusTarget, token });
      }
      await acceptReceipt(receipt, target);
    }, { afterGestures });
  };
  const materializeTrackProcess = (entry: StudioCatalogActivation, trackId: string, afterGestures = false, run = perform, override?: DeferredCatalogContext) =>
    run(async () => {
      const useGestureCheck = afterGestures && override === undefined;
      const status = (useGestureCheck ? currentGestureTimeline() : sessionRef.current!).status;
      const receipt = await operate({
        ...catalogOperationContext(override),
        kind: "track-process.materialize",
        package: entry.package,
        offering: entry.offering,
        track: trackId,
        ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
        ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
        ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
        expectedProjectRevision: status.projectRevision,
      });
      showProgramme();
      selectItems([]);
      setAudioTrackSelection(trackId);
      const token = ++focusToken.current;
      setInspectorTabRequest({ id: "process", target: trackId, token });
      await acceptReceipt(receipt, undefined, { waitForInspector: true });
    }, { afterGestures: afterGestures && override === undefined });
  const materializeBusProcess = (entry: StudioCatalogActivation, busId: string, afterGestures = false, run = perform, override?: DeferredCatalogContext) =>
    run(async () => {
      const useGestureCheck = afterGestures && override === undefined;
      const status = (useGestureCheck ? currentGestureTimeline() : sessionRef.current!).status;
      const receipt = await operate({
        ...catalogOperationContext(override),
        kind: "bus-process.materialize",
        package: entry.package,
        offering: entry.offering,
        bus: busId,
        ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
        ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
        ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
        expectedProjectRevision: status.projectRevision,
      });
      showProgramme();
      selectItems([]);
      const token = ++focusToken.current;
      setFocusedBus({ id: busId, token });
      setInspectorTabRequest({ id: "mix", target: override?.composition ?? scene.composition, token });
      await acceptReceipt(receipt, undefined, { waitForInspector: true });
    }, { afterGestures: afterGestures && override === undefined });
  const materializeAdjust = (entry: Extract<StudioCatalogActivation, { kind: "adjust" }>, drop: MediaDrop | undefined, run: typeof perform, override?: DeferredCatalogContext) => {
    if (entry.onItem !== undefined && drop?.item !== undefined) return materializeProcess(entry, drop.item, run, override);
    return place({
      ...placement(drop, override),
      kind: "adjust.materialize",
      package: entry.package,
      offering: entry.offering,
      ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
      ...(entry.durationOverride === undefined ? {} : { duration: entry.durationOverride }),
      ...(entry.controlTimeOverride === undefined ? {} : { controlTime: entry.controlTimeOverride }),
      ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
      ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
    }, drop !== undefined && override === undefined, run);
  };
  const selectTransition = (id: string) => {
    showProgramme();
    if (transitionRef.current === id) return;
    selectItems([]);
    setTransitionSelection(id);
    if (sessionRef.current !== undefined) void refreshInspector(sessionRef.current);
  };
  const materializeSelectedTransition = (entry: Extract<StudioCatalogActivation, { kind: "transition" }>, drop: MediaDrop | undefined, run: typeof perform, override?: DeferredCatalogContext) => {
    const cuts = transitionCuts(scene);
    const atPlayhead = cuts.filter(cut => cut.transition === undefined && cut.frame === frame
      && (selection.length === 0 || selection.includes(cut.outgoing) || selection.includes(cut.incoming)));
    const cut = drop !== undefined ? drop.transitionCut : selection.length === 2
      ? cuts.find(value => selection.includes(value.outgoing) && selection.includes(value.incoming))
      : selection.length <= 1 && atPlayhead.length === 1 ? atPlayhead[0] : undefined;
    const activeValid = activeTransition !== undefined
      && scene.transitions.some(value => value.id === activeTransition);
    const transitionId = drop === undefined ? (activeValid ? activeTransition : undefined) ?? cut?.transition : cut?.transition;
    const offering = {
      ...catalogOperationContext(override),
      package: entry.package,
      offering: entry.offering,
      ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
      ...(entry.durationOverride === undefined ? {} : { duration: entry.durationOverride }),
      ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
      ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
    };
    if (transitionId !== undefined) return place({ ...offering, kind: "transition.replace", transition: transitionId }, drop !== undefined && override === undefined, run);
    if (cut !== undefined) return place({ ...offering, kind: "transition.materialize", items: [cut.outgoing, cut.incoming] }, drop !== undefined && override === undefined, run);
    setFailure(nleT("studio.transitionNeedsAdjacent"));
  };
  const activateCatalogEntryDirect = (entry: StudioCatalogActivation, drop?: MediaDrop, run = perform, override?: DeferredCatalogContext) => {
    switch (entry.kind) {
      case "component": return materialize(entry, drop, run, override);
      case "adjust": return materializeAdjust(entry, drop, run, override);
      case "transition": return materializeSelectedTransition(entry, drop, run, override);
      case "process":
        if (drop?.busProcess !== undefined && entry.medium === "audio" && entry.scopes.includes("bus")) {
          return materializeBusProcess(entry, drop.busProcess, true, run, override);
        } else if (drop?.trackProcess !== undefined && entry.medium === "audio" && entry.scopes.includes("track")) {
          return materializeTrackProcess(entry, drop.trackProcess, true, run, override);
        } else if (drop?.item !== undefined && entry.scopes.includes("item")) {
          return materializeProcess(entry, drop.item, run, override);
        } else if (drop === undefined) {
          if (selection.length > 0 && entry.scopes.includes("item") && processTargets(entry.medium, selection).length === selection.length) {
            return materializeProcess(entry, undefined, run, override);
          } else if (selectedAudioTrack !== undefined && !scene.tracks.find(item => item.id === selectedAudioTrack)?.locked
            && entry.medium === "audio" && entry.scopes.includes("track")) {
            return materializeTrackProcess(entry, selectedAudioTrack, false, run, override);
          } else if (selection.length === 0 && activeTransition === undefined && selectedAudioTrack === undefined
            && activeInspectorTab === "mix" && entry.medium === "audio" && entry.scopes.includes("bus")) {
            const targetBus = focusedBus !== undefined && audioMixInspector?.scene.buses.some(bus => bus.id === focusedBus.id)
              ? focusedBus.id : defaultNleAudioBusId;
            return materializeBusProcess(entry, targetBus, false, run, override);
          }
        }
        break;
    }
  };
  const cardNeedsAssetPreparation = (assets: Readonly<Record<string, string>> | undefined): boolean =>
    assets !== undefined && Object.values(assets).some(ref => !ref.startsWith("assets/"));
  const activateCatalogEntry = (entry: StudioCatalogActivation, drop?: MediaDrop) => {
    if (entry.cardId !== undefined && cardNeedsAssetPreparation(entry.assetsOverride)) {
      const matchedCard = (globalLibrary?.cards ?? []).find(
        (card): card is StudioGlobalLibraryPackageCard => card.kind !== "asset" && card.id === entry.cardId,
      );
      if (matchedCard !== undefined) {
        prepareAndActivateGlobalCard(matchedCard, drop);
        return;
      }
    }
    void activateCatalogEntryDirect(entry, drop);
  };
  const previewAsset = (entry: NleStudioMediaEntry) => { stopPlayback(); setSourceId(entry.id); };
  const revealProgrammeFrame = (value: number) => {
    const target = Math.max(0, Math.min(editEnd, value));
    setFrame(target); setTimelineReveal({ frame: target });
  };
  const seekProgramme = (value: number, reveal = true, phase: "scrub" | "commit" = "commit") => {
    const target = Math.max(0, Math.min(editEnd, value));
    if (playing) {
      setPlaying(false);
      setPlaybackProgress(undefined);
    }
    if (sourceId !== undefined) showProgramme();
    if (phase === "scrub") {
      if (!scrubbingRef.current) {
        scrubbingRef.current = true;
        setScrubbing(true);
      }
      publishPlayhead(target);
      return;
    }
    if (scrubbingRef.current) {
      scrubbingRef.current = false;
      setScrubbing(false);
    }
    if (reveal) revealProgrammeFrame(target);
    else setFrame(target);
  };
  const changeReviewMode = (next: boolean) => {
    if (next === reviewing) return;
    if (next) { showProgramme(); select([]); }
    onModeChange?.(next ? "comments" : "timeline");
  };
  const reviewFrame = (at: Parameters<typeof studioFramePosition>[0]) => Math.max(0,
    Math.min(Math.max(0, playbackEnd - 1), Math.round(studioFramePosition(at, scene.editRate))));
  const commentAnchor = (at: number) => studioFrameTime(Math.max(0,
    Math.min(Math.round(at), Math.max(0, playbackEnd - 1))), scene.editRate);

  const indexedReviewComments = indexReviewComments(review.comments, reviewFrame);
  const visibleReviewComments = indexedReviewComments.filter(
    ({ comment }) => reviewFilter === "all" || comment.resolved === (reviewFilter === "done"),
  );

  const activeReviewTool: ReviewAnnotationTool = reviewState.kind === "review" ? "select" : reviewState.tool;
  const activeReviewColor = reviewState.kind !== "review"
    && reviewState.selectedMark !== undefined
    && reviewState.marks[reviewState.selectedMark] !== undefined
    ? resolveMarkColor(reviewState.marks[reviewState.selectedMark]!)
    : reviewColor;
  const activeReviewSelectedId = reviewState.kind === "review"
    ? reviewState.selectedId
    : reviewState.kind === "edit"
      ? reviewState.target.id
      : undefined;
  const activeReviewHoveredId = reviewState.kind === "review" ? reviewState.hoveredId : undefined;
  const activeReviewMarksCount = reviewState.kind === "review" ? 0 : reviewState.marks.length;
  const activeReviewDraftAnchorFrame = reviewState.kind === "compose"
    ? reviewState.anchorFrame
    : reviewState.kind === "edit"
      ? reviewState.targetFrame
      : undefined;

  const roundedPlayheadFrame = Math.round(frame);
  const selectedVisibleIndex = activeReviewSelectedId === undefined
    ? -1
    : visibleReviewComments.findIndex(entry => entry.comment.id === activeReviewSelectedId);
  const effectiveReviewIndex = selectedVisibleIndex >= 0
    && visibleReviewComments[selectedVisibleIndex]!.frame === roundedPlayheadFrame
    ? selectedVisibleIndex
    : visibleReviewComments.findIndex(entry => entry.frame === roundedPlayheadFrame);

  const previousReviewEntry = (() => {
    if (visibleReviewComments.length === 0) return undefined;
    if (effectiveReviewIndex >= 0) {
      return effectiveReviewIndex > 0 ? visibleReviewComments[effectiveReviewIndex - 1] : undefined;
    }
    return visibleReviewComments.findLast(entry => entry.frame < roundedPlayheadFrame);
  })();
  const nextReviewEntry = (() => {
    if (visibleReviewComments.length === 0) return undefined;
    if (effectiveReviewIndex >= 0) {
      return effectiveReviewIndex < visibleReviewComments.length - 1
        ? visibleReviewComments[effectiveReviewIndex + 1]
        : undefined;
    }
    return visibleReviewComments.find(entry => entry.frame > roundedPlayheadFrame);
  })();

  const seekReviewPlayhead = (targetFrame: number, phase: "scrub" | "commit" = "commit") => {
    seekProgramme(targetFrame, phase === "commit", phase);
    if (phase === "scrub") return;
    const roundedTarget = Math.round(Math.max(0, Math.min(playbackEnd, targetFrame)));
    setReviewState(current => {
      if (current.kind !== "review" || current.selectedId === undefined) return current;
      const selected = indexedReviewComments.find(entry => entry.comment.id === current.selectedId);
      if (selected !== undefined && selected.frame === roundedTarget) return current;
      return { ...current, selectedId: undefined };
    });
  };

  const handleSelectReviewComment = (entry: IndexedReviewComment) => {
    seekProgramme(entry.frame);
    setReviewState(current => {
      if (current.kind === "edit") return current;
      if (current.kind === "compose" && (current.text.length > 0 || current.marks.length > 0)) {
        // Keep active draft safe while letting user inspect the clicked frame.
        return current;
      }
      return { kind: "review", selectedId: entry.comment.id, hoveredId: undefined };
    });
  };

  const handleHoverReviewComment = (id: string | undefined) => {
    setReviewState(current => (current.kind === "review" && current.hoveredId !== id
      ? { ...current, hoveredId: id }
      : current));
  };

  const handleSelectReviewColor = (nextColor: string) => {
    const normalized = nextColor.trim().toLowerCase();
    setReviewColor(normalized);
    try { localStorage.setItem("hypit:nle:review-color", normalized); } catch { /* Preference can remain session-local. */ }
    setReviewState(current => {
      if (current.kind === "review" || current.selectedMark === undefined) return current;
      const targetMark = current.marks[current.selectedMark];
      if (targetMark === undefined) return current;
      const updated = withOptionalMarkColor(targetMark, normalized);
      return {
        ...current,
        marks: current.marks.map((entry, i) => (i === current.selectedMark ? updated : entry)),
      };
    });
  };

  const handleSelectReviewTool = (next: ReviewAnnotationTool) => {
    if (next !== "select") {
      setPlaying(false);
      if (reviewState.kind === "edit") seekProgramme(reviewState.targetFrame);
    }
    setReviewState(current => {
      if (current.kind === "edit") {
        return { ...current, tool: next };
      }
      if (current.kind === "compose") {
        if (next === "select" && current.text.length === 0 && current.marks.length === 0) {
          return initialReviewState;
        }
        return { ...current, tool: next };
      }
      if (next === "select") return current;
      const anchor = commentAnchor(frameRef.current);
      return {
        kind: "compose",
        anchor,
        anchorFrame: reviewFrame(anchor),
        tool: next,
        marks: [],
        selectedMark: undefined,
        hoveredMark: undefined,
        text: "",
      };
    });
  };

  const handleChangeDraftText = (text: string) => {
    if (reviewState.kind === "review" && text.length > 0) stopPlayback();
    setReviewState(current => {
      if (current.kind === "edit") return current;
      if (current.kind === "review") {
        if (text.length === 0) return current;
        const anchor = commentAnchor(frameRef.current);
        return {
          kind: "compose",
          anchor,
          anchorFrame: reviewFrame(anchor),
          tool: "select",
          marks: [],
          selectedMark: undefined,
          hoveredMark: undefined,
          text,
        };
      }
      if (text.length === 0 && current.marks.length === 0 && current.tool === "select") {
        return initialReviewState;
      }
      return { ...current, text };
    });
  };

  const handleCreateReviewMark = (mark: FeedbackMark) => {
    setPlaying(false);
    setReviewState(current => {
      if (current.kind === "edit") {
        const marks = [...current.marks, mark];
        return { ...current, marks, selectedMark: marks.length - 1 };
      }
      if (current.kind === "compose") {
        // If no marks existed yet, follow the frame the user is actively drawing on.
        const anchor = current.marks.length === 0 ? commentAnchor(frameRef.current) : current.anchor;
        const anchorFrame = current.marks.length === 0 ? reviewFrame(anchor) : current.anchorFrame;
        const marks = [...current.marks, mark];
        return { ...current, anchor, anchorFrame, marks, selectedMark: marks.length - 1 };
      }
      const anchor = commentAnchor(frameRef.current);
      return {
        kind: "compose",
        anchor,
        anchorFrame: reviewFrame(anchor),
        tool: "select",
        marks: [mark],
        selectedMark: 0,
        hoveredMark: undefined,
        text: "",
      };
    });
  };

  const handleUpdateReviewMark = (index: number, mark: FeedbackMark) => {
    setReviewState(current => {
      if (current.kind === "review") return current;
      return { ...current, marks: current.marks.map((entry, i) => (i === index ? mark : entry)) };
    });
  };

  const handleDeleteReviewMark = (index: number) => {
    setReviewState(current => {
      if (current.kind === "review") return current;
      const marks = current.marks.filter((_, i) => i !== index);
      const selectedMark = current.selectedMark === undefined
        ? undefined
        : current.selectedMark === index
          ? undefined
          : current.selectedMark > index
            ? current.selectedMark - 1
            : current.selectedMark;
      const hoveredMark = current.hoveredMark === undefined
        ? undefined
        : current.hoveredMark === index
          ? undefined
          : current.hoveredMark > index
            ? current.hoveredMark - 1
            : current.hoveredMark;
      if (current.kind === "compose" && marks.length === 0 && current.text.length === 0 && current.tool === "select") {
        return initialReviewState;
      }
      return { ...current, marks, selectedMark, hoveredMark };
    });
  };

  const handleUndoReviewMark = () => {
    setReviewState(current => {
      if (current.kind === "review" || current.marks.length === 0) return current;
      const marks = current.marks.slice(0, -1);
      const selectedMark = current.selectedMark !== undefined && current.selectedMark >= marks.length
        ? (marks.length > 0 ? marks.length - 1 : undefined)
        : current.selectedMark;
      if (current.kind === "compose" && marks.length === 0 && current.text.length === 0 && current.tool === "select") {
        return initialReviewState;
      }
      return { ...current, marks, selectedMark, hoveredMark: undefined };
    });
  };

  const handleClearReviewMarks = () => {
    setReviewState(current => {
      if (current.kind === "review") return current;
      if (current.kind === "compose" && current.text.length === 0 && current.tool === "select") {
        return initialReviewState;
      }
      return { ...current, marks: [], selectedMark: undefined, hoveredMark: undefined };
    });
  };

  const handleSelectReviewMark = (index: number | undefined) => {
    setReviewState(current => (current.kind === "review" ? current : { ...current, selectedMark: index }));
  };

  const handleHoverReviewMark = (index: number | undefined) => {
    setReviewState(current => (current.kind === "review" || current.hoveredMark === index
      ? current
      : { ...current, hoveredMark: index }));
  };

  const handleJumpToReviewAnchor = () => {
    if (reviewState.kind === "compose") seekProgramme(reviewState.anchorFrame);
    else if (reviewState.kind === "edit") seekProgramme(reviewState.targetFrame);
  };

  const handleMoveReviewAnchorToCurrentFrame = () => {
    setReviewState(current => {
      if (current.kind !== "compose") return current;
      const anchor = commentAnchor(frameRef.current);
      const anchorFrame = reviewFrame(anchor);
      const marks = anchorFrame === current.anchorFrame ? current.marks : [];
      return { ...current, anchor, anchorFrame, marks, selectedMark: undefined, hoveredMark: undefined };
    });
  };

  const handleSubmitCompose = () => {
    if (reviewState.kind !== "compose" || !review.loaded || playbackEnd <= 0) return;
    if (reviewState.text.trim().length === 0 && reviewState.marks.length === 0) return;
    const submitted = reviewState;
    setReviewState(initialReviewState);
    void review.edit({
      kind: "add",
      at: submitted.anchor,
      text: submitted.text,
      ...(submitted.marks.length > 0 ? { marks: submitted.marks } : {}),
    }).then(ok => {
      if (!ok) {
        setReviewState(current => (current.kind === "review" ? submitted : current));
      }
    });
  };

  const handleCancelCompose = () => {
    setReviewState(initialReviewState);
  };

  const handleStartReviewEdit = (entry: IndexedReviewComment) => {
    setPlaying(false);
    seekProgramme(entry.frame);
    setReviewState({
      kind: "edit",
      target: entry.comment,
      targetFrame: entry.frame,
      tool: "select",
      marks: entry.comment.marks ?? [],
      selectedMark: undefined,
      hoveredMark: undefined,
      text: entry.comment.text,
    });
  };

  const handleSaveReviewEdit = () => {
    if (reviewState.kind !== "edit" || review.busy) return;
    if (reviewState.text.trim().length === 0 && reviewState.marks.length === 0) return;
    const { target, text, marks } = reviewState;
    void review.edit({
      kind: "update",
      before: target,
      text,
      resolved: target.resolved,
      marks,
    }).then(ok => {
      if (ok) setReviewState({ kind: "review", selectedId: target.id, hoveredId: undefined });
    });
  };

  const handleCancelReviewEdit = () => {
    setReviewState(current => (current.kind === "edit"
      ? { kind: "review", selectedId: current.target.id, hoveredId: undefined }
      : initialReviewState));
  };

  const handleToggleReviewResolved = (comment: FeedbackComment) => {
    void review.edit({
      kind: "update",
      before: comment,
      text: comment.text,
      resolved: !comment.resolved,
    });
  };

  const handleDeleteReviewComment = (comment: FeedbackComment) => {
    void review.edit({ kind: "remove", before: comment }).then(ok => {
      if (!ok) return;
      setReviewState(current => {
        if (current.kind === "review" && current.selectedId === comment.id) {
          return { ...current, selectedId: undefined };
        }
        if (current.kind === "edit" && current.target.id === comment.id) {
          return initialReviewState;
        }
        return current;
      });
    });
  };

  const handleLocateInTimeline = (entry: IndexedReviewComment) => {
    seekProgramme(entry.frame, true);
    changeReviewMode(false);
  };
  const selectTimeline = (ids: readonly string[]) => { showProgramme(); select(ids); };
  dropAsset.current = drop => {
    if (drop.id.startsWith(stockAssetDragPrefix)) {
      const matchedAssetCard = (globalLibrary?.cards ?? []).find(
        (card): card is StudioGlobalLibraryAssetCard =>
          card.kind === "asset" && stockAssetDragId(card.id) === drop.id,
      );
      if (matchedAssetCard !== undefined) {
        ensureAndPlaceGlobalAsset(matchedAssetCard, drop);
      }
      return;
    }
    const matchedCard = (globalLibrary?.cards ?? []).find(
      (card): card is StudioGlobalLibraryPackageCard =>
        card.kind !== "asset" && `catalog:${card.kind}:${card.package}:${card.offering}:${card.id}` === drop.id,
    );
    if (matchedCard !== undefined) {
      const base = session.catalog.entries.find(item => item.package === matchedCard.package && item.offering === matchedCard.offering);
      if (base === undefined || cardNeedsAssetPreparation(matchedCard.overrides?.assets)) {
        prepareAndActivateGlobalCard(matchedCard, drop);
        return;
      }
      activateCatalogEntryDirect(cardToActivation(base, matchedCard, locale), drop);
      return;
    }
    const entry = session.catalog.entries.find(item => catalogDragId(item) === drop.id);
    if (entry !== undefined) {
      activateCatalogEntry(entry, drop);
      return;
    }
    const asset = mediaByPath.get(drop.id);
    if (asset !== undefined) dropProjectMedia(asset, drop);
  };
  const selectionLayer = session.canvas.layers.find(layer => layer.id === selection[0]);
  const rate = selection.length === 1 && selectedProjectItem !== undefined ? session.timeline.retimeRates[selectedProjectItem.id] : undefined;
  const speedCurve = selection.length === 1 && selectedProjectItem !== undefined ? session.timeline.speedCurves[selectedProjectItem.id] : undefined;
  const commitCanvasDraft = (draft: CanvasDraft) => {
    const placements = canvasPlacements(session.canvas.layers, draft, linkedLayoutTracks, pendingCanvas.byItem);
    if (placements.length === 0) { programme.setLiveTransform([]); drafts.cancel(); return; }
    if (busyRef.current) {
      setFailure(nleT("studio.busyEditing"));
      programme.setLiveTransform([]);
      drafts.cancel();
      return;
    }
    const submission: CanvasSubmission = { placements, composition: scene.composition, editVersion };
    const finish = (revision?: number) => setCanvasSubmissions(current => {
      if (!current.has(draft) && revision !== undefined) return current;
      const next = new Map(current);
      if (revision === undefined) next.delete(draft);
      else next.set(draft, { ...submission, revision });
      return next;
    });
    setCanvasSubmissions(current => new Map(current).set(draft, submission));
    void perform(async () => {
      try {
        const current = sessionRef.current;
        if (current === undefined || current.canvas.composition !== submission.composition
          || externalEdit.current !== editVersion) throw new Error(nleT("studio.canvasChangedDuringDrag"));
        const { receipt, preview } = await sendCommand({ kind: "spatial.edit", expectedProjectRevision: current.status.projectRevision, item: draft.id,
          edit: { kind: "frame.transform", from: draft.from, to: draft.frame, anchor: draft.anchor } });
        await acceptReceipt(receipt, undefined, preview === undefined ? {} : { preview });
        if (!receipt.projectChanged) programme.setLiveTransform([]);
        finish(receipt.projectChanged ? receipt.status.projectRevision : undefined);
      } catch (error) {
        programme.setLiveTransform([]);
        finish();
        throw error;
      }
    }, { gesture: "canvas" });
  };
  const showSaveConflict = saveConflict && !conflictOpen;
  const useFileVersion = () => void perform(async () => {
    const receipt = await reloadSession();
    history.current = { undo: [], redo: [] };
    clipboardToken.current = undefined;
    setSaveConflict(false);
    setConflictOpen(false);
    select([]);
    await acceptReceipt(receipt, undefined, { recordHistory: false });
  });

  const canReplay = (direction: "undo" | "redo") =>
    session.status.projectHistory[direction === "undo" ? "canUndo" : "canRedo"];
  const replay = (direction: "undo" | "redo") => void perform(async () => {
    const stack = history.current[direction];
    const entry = stack.at(-1);
    try {
      for (let step = 0; step < (entry?.steps ?? 1); step++) {
        const { projectRevision } = sessionRef.current!.status;
        const { receipt } = await sendCommand({ kind: direction === "undo" ? "project.undo" : "project.redo",
          expectedProjectRevision: projectRevision });
        await acceptReceipt(receipt, undefined, { recordHistory: false });
      }
      if (entry !== undefined) {
        stack.pop();
        history.current[direction === "undo" ? "redo" : "undo"].push(entry);
        const position = direction === "undo" ? entry.before : entry.after;
        const current = sessionRef.current!.timeline.scene;
        const editMaximum = Math.max(current.programmeEndFrame, current.editEndFrame);
        const target = Math.min(studioFramePosition(position.at, current.editRate), editMaximum);
        setFrame(target, target === editMaximum ? studioFrameTime(target, current.editRate) : position.at);
        select(editableSelection(current, position.selection));
        if (position.transition && current.transitions.some(value => value.id === position.transition)) selectTransition(position.transition);
      }
    } catch (error) {
      history.current = { undo: [], redo: [] };
      throw error;
    }
  });

  const editGroup = (items: readonly string[], intent?: "link" | "unlink") => {
    const action = resolveGroupSelection(scene, items);
    if (action === undefined || action.disabled || (intent !== undefined && action.kind !== intent)) return;
    transact([action.kind === "unlink"
      ? { kind: "group.unlink", composition: scene.composition, id: action.id, items }
      : { kind: "group.link", composition: scene.composition, group: { id: `group-${crypto.randomUUID()}`, items } }]);
  };
  const split = (items: readonly string[], position: number) => place({ ...operationContext, kind: "timeline.split", items, at: editTime(position) });
  keyboard.current = event => {
    if (isNleShortcutBlocked(event)) return;
    if (event.key === "Escape") {
      if (event.repeat) return;
      if (reviewing) {
        event.preventDefault();
        if (activeReviewTool !== "select") { handleSelectReviewTool("select"); return; }
        if (reviewState.kind !== "review" && reviewState.selectedMark !== undefined) {
          handleSelectReviewMark(undefined);
          return;
        }
        if (reviewState.kind === "edit") { handleCancelReviewEdit(); return; }
        if (reviewState.kind === "compose") {
          if (reviewState.text.length === 0 && reviewState.marks.length === 0) {
            handleCancelCompose();
          }
          return;
        }
        if (reviewState.selectedId !== undefined) {
          setReviewState(initialReviewState);
          return;
        }
        changeReviewMode(false);
        return;
      }
      if (source !== undefined) { event.preventDefault(); showProgramme(); return; }
      if (previewExpanded) { event.preventDefault(); setPreviewExpanded(false); return; }
      if (selection.length > 0 || activeTransition !== undefined || selectedAudioTrack !== undefined) {
        const focused = document.activeElement;
        if (focused?.matches("[data-clip-id],[data-transition-id]")) {
          focused.closest<HTMLElement>(".nle-timeline-scroll")?.focus({ preventScroll: true });
        }
        select([]);
      }
      return;
    }
    if (source !== undefined) return;
    const inLibraryGrid = isLibraryGridTarget(event.target);
    if (event.metaKey || event.ctrlKey) {
      if (reviewing) {
        if (!event.altKey && !event.repeat && event.code === "KeyZ" && reviewState.kind !== "review" && reviewState.marks.length > 0) {
          event.preventDefault();
          handleUndoReviewMark();
        } else if (!event.altKey && !event.repeat && event.key === "Enter") {
          if (reviewState.kind === "compose") {
            event.preventDefault();
            handleSubmitCompose();
          } else if (reviewState.kind === "edit") {
            event.preventDefault();
            handleSaveReviewEdit();
          }
        }
        return;
      }
      if (event.altKey || event.repeat) return;
      if (event.code === "KeyS") event.preventDefault();
      if (event.code === "KeyZ") {
        event.preventDefault();
        const direction = event.shiftKey ? "redo" : "undo";
        if (canReplay(direction)) replay(direction);
      } else if (!inLibraryGrid && event.code === "KeyA") {
        event.preventDefault(); select(editableSelection(scene, scene.tracks.flatMap(track => track.items.map(item => item.id))));
      } else if (!inLibraryGrid && event.code === "KeyB") {
        event.preventDefault();
        const items = selectionAtFrame(scene, selection, frame);
        if (items.length > 0 && items.every(item => item.affordances.split)) split(items.map(item => item.id), frame);
      } else if (!inLibraryGrid && event.code === "KeyG") {
        event.preventDefault();
        editGroup(selection, event.shiftKey ? "unlink" : "link");
      }
      return;
    }
    if (event.altKey) return;
    if (event.code === "Space") {
      event.preventDefault();
      blurActiveButtonOutsideOverlay();
      if (!event.repeat) togglePlayback();
      return;
    }
    if (inLibraryGrid) return;
    if (reviewing && !event.repeat) {
      if (event.code === "KeyV") { event.preventDefault(); handleSelectReviewTool("select"); return; }
      if (event.code === "KeyB" && playbackEnd > 0 && !review.busy) { event.preventDefault(); handleSelectReviewTool(activeReviewTool === "path" ? "select" : "path"); return; }
      if (event.code === "KeyR" && playbackEnd > 0 && !review.busy) { event.preventDefault(); handleSelectReviewTool(activeReviewTool === "box" ? "select" : "box"); return; }
      if (event.code === "KeyA" && playbackEnd > 0 && !review.busy) { event.preventDefault(); handleSelectReviewTool(activeReviewTool === "arrow" ? "select" : "arrow"); return; }
      if (event.code === "KeyT" && playbackEnd > 0 && !review.busy) { event.preventDefault(); handleSelectReviewTool(activeReviewTool === "text" ? "select" : "text"); return; }
      if ((event.code === "KeyC" || (event.key === "Enter" && reviewState.kind === "compose")) && reviewState.kind !== "edit" && playbackEnd > 0) {
        event.preventDefault();
        reviewComposerRef.current?.focus({ preventScroll: true });
        return;
      }
    }
    if (["ArrowLeft", "ArrowRight", "Home", "End", "ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      setPlaying(false);
      const current = frameRef.current;
      const maximum = reviewing ? playbackEnd : editEnd;
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        if (reviewing) {
          const target = event.key === "ArrowUp" ? previousReviewEntry : nextReviewEntry;
          if (target !== undefined) handleSelectReviewComment(target);
          return;
        }
        const edges = scene.tracks.flatMap(track => track.items.flatMap(item => [item.startFrame, item.startFrame + item.durationFrames]))
          .sort((left, right) => left - right);
        revealProgrammeFrame(event.key === "ArrowUp" ? edges.findLast(value => value < current) ?? 0 : edges.find(value => value > current) ?? maximum);
      } else {
        const target = event.key === "Home" ? 0 : event.key === "End" ? maximum
          : Math.max(0, Math.min(maximum, (event.key === "ArrowRight" ? Math.floor(current) : Math.ceil(current)) + (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 10 : 1)));
        if (reviewing) seekReviewPlayhead(target);
        else revealProgrammeFrame(target);
      }
    }
    if (reviewing && (event.key === "Delete" || event.key === "Backspace") && reviewState.kind !== "review" && reviewState.selectedMark !== undefined) {
      event.preventDefault();
      handleDeleteReviewMark(reviewState.selectedMark);
      return;
    }
    if (!reviewing && (event.key === "Delete" || event.key === "Backspace") && (selection.length > 0 || activeTransition)) {
      event.preventDefault(); removeSelection();
    }
  };

  const isTimelineFileTarget = (target: EventTarget | null) => target instanceof Element && timelineRoot.current?.contains(target) === true
    && target.closest(".nle-timeline-scroll") !== null;

  const currentComposition = session.timeline.compositions.find(entry => entry.id === scene.composition)!;
  const activeAudioTrack = selectedAudioTrack === undefined ? undefined
    : scene.tracks.find(track => track.id === selectedAudioTrack && track.kind === "audio");
  const masterBusDecl = scene.audioBuses.find(bus => bus.id === defaultNleAudioBusId);
  const compositionBusOptions = [
    { id: defaultNleAudioBusId, name: masterBusDecl?.name ?? t("audio.masterBus") },
    ...scene.audioBuses.filter(bus => bus.id !== defaultNleAudioBusId).map(bus => ({ id: bus.id, name: bus.name })),
  ];
  let inspectorTarget = scene.composition;
  let inspectorPages: [InspectorPage, ...InspectorPage[]];
  if (selectedTransition !== undefined) {
    const { id } = selectedTransition;
    const attributes = transitionInspector?.scene.id === id ? transitionInspector : undefined;
    inspectorTarget = id;
    inspectorPages = [{ id: "transition", label: t("timeline.transition.default"), content:
      attributes === undefined ? <p className="nle-empty" role="status">{t("studio.loadingTransition")}</p>
        : <InspectorParameterSection title={attributes.scene.title} item={id} sections={attributes.scene.sections}
          disabled={!attributes.scene.editable || attributes.revision !== session.status.projectRevision}
          onEdit={(section, field, value) => {
            if (value === null || typeof value !== "object" || Array.isArray(value) || "ticks" in value || "start" in value)
              void command({ kind: "transition-inspector.edit", transition: id,
              expectedProjectRevision: attributes.revision, section, field, value });
          }}/> }];
  } else if (selection.length > 1) {
    inspectorPages = [{ id: "selection", label: t("studio.selection"), content:
      <p className="nle-empty">{t("studio.selectedCount", { count: selection.length })}</p> }];
  } else if (activeAudioTrack !== undefined) {
    const trackId = activeAudioTrack.id;
    const attributes = trackInspector?.scene.id === trackId ? trackInspector : undefined;
    inspectorTarget = trackId;
    const trackDisabled = attributes?.revision !== session.status.projectRevision;
    inspectorPages = [{ id: "audio-track", label: t("studio.audioTrack"), content:
      attributes === undefined ? <p className="nle-empty" role="status">{t("studio.loadingTrack")}</p>
        : <AudioTrackInspector scene={attributes.scene} buses={compositionBusOptions} disabled={trackDisabled}
          onUpdate={patch => transact([{ kind: "audio-track.update", id: trackId, ...patch }])}/> }];
    if (attributes !== undefined && attributes.scene.processes.length > 0) {
      inspectorPages.push({ id: "process", label: t("studio.processing"), content:
        <AudioTrackProcessInspector trackId={trackId} processes={attributes.scene.processes} disabled={trackDisabled}
          onProcessEdit={editTrackProcess}
          onParameterEdit={(process, section, field, value) => {
            void command({ kind: "track-inspector.edit", track: trackId, process, section, field, value,
              expectedProjectRevision: attributes.revision });
          }}
          onParameterPreview={(process, section, field, value) => {
            if (value === undefined) drafts.cancel();
            else drafts.preview({ kind: "track-inspector.edit", track: trackId, process, section, field, value });
          }}/> });
    }
  } else if (selectedProjectItem === undefined || selectedTrack === undefined) {
    const mixAttributes = audioMixInspector?.scene.composition === scene.composition ? audioMixInspector : undefined;
    const mixDisabled = mixAttributes?.revision !== session.status.projectRevision;
    const createNextBus = () => {
      const used = new Set(scene.audioBuses.map(bus => bus.name));
      let index = scene.audioBuses.filter(bus => bus.id !== defaultNleAudioBusId).length + 1;
      while (used.has(t("audio.bus.defaultName", { index }))) index += 1;
      const name = t("audio.bus.defaultName", { index });
      void perform(async () => {
        const receipt = await operate({ ...operationContext, kind: "audio-bus.create", name });
        const created = receipt.result?.bus;
        if (typeof created === "string") {
          const token = ++focusToken.current;
          setFocusedBus({ id: created, token });
        }
        await acceptReceipt(receipt, undefined, { waitForInspector: true });
      });
    };
    inspectorPages = [
      { id: "timeline", label: t("studio.timeline"), content:
        <TimelineSettings name={currentComposition.name} canvas={currentComposition.canvas}
          endFrame={playbackEnd}
          editRate={scene.editRate} disabled={false}
          onName={name => transact([{ kind: "composition.update", id: scene.composition, name }])}
          onCanvas={canvas => transact([{ kind: "composition.update", id: scene.composition, canvas }])}
          onEditRate={editRate => transact([{ kind: "project.update", editRate }])}/> },
      { id: "mix", label: t("studio.audioMix"),
        actions: <button type="button" className="nle-properties-action" disabled={mixDisabled} onClick={createNextBus}>
          <Plus size={13} strokeWidth={2} aria-hidden="true"/>
          <span>{t("audio.bus.create")}</span>
        </button>,
        content:
        mixAttributes === undefined ? <p className="nle-empty" role="status">{t("studio.loadingMix")}</p>
          : <AudioMixInspector scene={mixAttributes.scene} disabled={mixDisabled}
            highlightedBus={catalogDrag?.drop?.busProcess}
            focusedBus={focusedBus}
            onFocusBus={busId => setFocusedBus(current => current?.id === busId ? current : { id: busId, token: current?.token ?? 0 })}
            onUpdateBus={(bus, patch: { readonly name?: string; readonly enabled?: boolean; readonly gain?: number | null; readonly output?: string | null; readonly sends?: readonly NleAudioSend[] | null }) =>
              void perform(async () => {
                await acceptReceipt(await operate({ ...operationContext, kind: "audio-bus.update", bus, ...patch }), undefined, { waitForInspector: true });
              })}
            onRemoveBus={bus => void perform(async () => {
              await acceptReceipt(await operate({ ...operationContext, kind: "audio-bus.remove", bus }), undefined, { waitForInspector: true });
            })}
            onBusProcessEdit={editBusProcess}
            onParameterEdit={(bus, process, section, field, value) => {
              void command({ kind: "audio-mix-inspector.edit", bus, process, section, field, value,
                expectedProjectRevision: mixAttributes.revision });
            }}
            onParameterPreview={(bus, process, section, field, value) => {
              if (value === undefined) drafts.cancel();
              else drafts.preview({ kind: "audio-mix-inspector.edit", bus, process, section, field, value });
            }}/> },
    ];
  } else {
    inspectorTarget = selectedProjectItem.id;
    const namedParameters = selectedProjectItem.source === "component"
      || (selectedProjectItem.kind === "adjust" && (selectedTrack.role === "filter" || selectedTrack.role === "effect"));
    const itemInspector = inspector?.scene.item === inspectorTarget ? inspector : undefined;
    const writes = {
      disabled: itemInspector?.revision !== session.status.projectRevision,
      onEdit: inspectorEdit,
      onTextEdit: inspectorEdit,
      gestures: {
        revision: itemInspector?.revision ?? -1, projectRevision: session.status.projectRevision,
        editVersion, disabled: false,
        previewCurve: (item, section, curve, edit) => edit === undefined ? drafts.cancel() : drafts.preview({ kind: "inspector.curve", item, section, curve, edit }),
        previewWheel: (item, section, edit) => edit === undefined ? drafts.cancel() : drafts.preview({ kind: "inspector.wheel", item, section, edit }),
        submitCurve: (item, section, curve, edit) => commitGestureEdit("inspector", current => sendCommand({
          kind: "inspector.curve", item, section, curve, edit, expectedProjectRevision: current.status.projectRevision,
        })),
        submitWheel: (item, section, edit) => commitGestureEdit("inspector", current => sendCommand({
          kind: "inspector.wheel", item, section, edit, expectedProjectRevision: current.status.projectRevision,
        })),
      } satisfies InspectorGestures,
      onInvoke: (item: string, section: string, collection: string, row: string | null, action: string) => command({
        kind: "inspector.invoke", item, section, collection, row, action,
        expectedProjectRevision: session.status.projectRevision,
      }),
      onListEdit: (item: string, section: string, collection: string, edit: import("@hypit/nle/surface").NleInspectorListEdit) => command({
        kind: "inspector.list", item, section, collection, edit, expectedProjectRevision: session.status.projectRevision,
      }),
    };
    const speed = (rate !== undefined || speedCurve !== undefined) && <SpeedInspector
      key={JSON.stringify([scene.composition, selectedProjectItem.id])}
      rate={rate} curve={speedCurve} canReverse={selectedProjectItem.signals.picture && !selectedProjectItem.signals.audio}
      frame={frame} editRate={scene.editRate} scope={{ ...operationContext, item: selectedProjectItem.id }}
      duration={selectedProjectItem.durationFrames * scene.editRate.denominator / scene.editRate.numerator} editVersion={editVersion}
      disabled={playing} onEdit={place}/>;
    const canvasPlacementFrame = selectionLayer === undefined ? undefined : pendingCanvas.byItem.get(selectionLayer.id) ?? selectionLayer.layout;
    const pictureExtent = (programme.visible?.generation === picture?.generation ? programme.sourceExtent(inspectorTarget) : undefined)
      ?? selectionLayer?.content;
    const alignment = selectionLayer !== undefined && canvasPlacementFrame !== undefined && <PictureAlignment canvas={session.canvas.canvas}
      frame={canvasFrameBounds(canvasPlacementFrame)}
      disabled={canvasDragging || !selectionLayer.affordances.translate}
      onTranslate={(x, y) => commitCanvasDraft({ id: selectionLayer.id, from: canvasPlacementFrame, anchor: { x: .5, y: .5 },
        frame: { ...canvasPlacementFrame, x: canvasPlacementFrame.x + x, y: canvasPlacementFrame.y + y } })}/>;
    const component = itemInspector?.component;
    const componentMedia = component === undefined ? undefined : { component, media: session.media.entries, disabled: writes.disabled,
      onMedia: (item: string, slot: string, media: string) => void perform(async () => {
        await acceptReceipt(await operate(media === ""
          ? { ...operationContext, kind: "component-media.unbind", item, slot }
          : { ...operationContext, kind: "component-media.bind", item, slot, media }));
      }) };
    inspectorPages = [{ id: selectedTrack.role, label: t(inspectorRoleKeys[selectedTrack.role]), content:
      itemInspector === undefined ? <p className="nle-empty" role="status">{t("studio.loadingClip")}</p>
        : <ItemInspector item={inspectorTarget} role={selectedTrack.role} sections={itemInspector.scene.sections.filter(section =>
            !isPictureInspectorSection(section))}
            parameterTitle={namedParameters ? itemInspector.scene.title : undefined} componentMedia={componentMedia}
            details={<><PictureInspector key={inspectorTarget} item={inspectorTarget}
              sections={itemInspector.scene.sections} alignment={alignment} layout={selectionLayer?.layout} pictureExtent={pictureExtent}
              linkedLayoutCount={selectedTrack.layoutLinked ? selectedTrack.layoutCount : undefined}
              {...writes}/>{speed}</>} {...writes}/> }];
    if (itemInspector !== undefined && itemInspector.scene.processes.length > 0) {
      inspectorPages.push({ id: "process", label: t("studio.processing"), content:
        <ProcessInspector scene={itemInspector.scene} onProcessEdit={editProcess} {...writes}/> });
    }
  }

  const previewInspector = (section: string, field: string, value: NleInspectorEditValue | undefined) => {
    if (value === undefined) { drafts.cancel(); return; }
    if (transition !== undefined) {
      if (value === null || typeof value !== "object" || Array.isArray(value) || "ticks" in value || "start" in value)
        drafts.preview({ kind: "transition-inspector.edit", transition, section, field, value });
    }
    else if (selection[0] !== undefined) drafts.preview({ kind: "inspector.edit", item: selection[0], section, field, value });
  };
  const mixTabActive = selection.length === 0 && activeTransition === undefined && activeAudioTrack === undefined && activeInspectorTab === "mix";
  const activeBusOption = focusedBus !== undefined
    ? compositionBusOptions.find(bus => bus.id === focusedBus.id) ?? compositionBusOptions[0]
    : compositionBusOptions[0];
  const blockWhileBusy = (event: React.SyntheticEvent) => {
    if (!busyRef.current) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return <ProjectAssetsContext.Provider value={session.media.entries}><InspectorDraftContext.Provider value={previewInspector}><div className="nle-workspace nle-active" data-embedded="true" data-media-drop-blocked={mediaDropBlocked || undefined}
    onPointerDownCapture={blockWhileBusy}
    onMouseDownCapture={blockWhileBusy}
    onClickCapture={blockWhileBusy}
    onDoubleClickCapture={blockWhileBusy}
    onKeyDownCapture={blockWhileBusy}
    onBeforeInputCapture={blockWhileBusy}
    onSubmitCapture={blockWhileBusy}
    onDragOver={event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    const intoTimeline = !busyRef.current && isTimelineFileTarget(event.target);
    const intoLibrary = !busyRef.current && event.defaultPrevented;
    event.preventDefault();
    event.dataTransfer.dropEffect = intoTimeline || intoLibrary ? "copy" : "none";
    setFileDragOverTimeline(intoTimeline);
  }} onDragLeave={event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    if (!isTimelineFileTarget(event.relatedTarget ?? document.elementFromPoint(event.clientX, event.clientY))) {
      setFileDragOverTimeline(false);
    }
  }} onDrop={event => {
    setFileDragOverTimeline(false);
    if (event.defaultPrevented || event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    if (!busyRef.current && isTimelineFileTarget(event.target)) {
      importProjectMedia(Array.from(event.dataTransfer.files), null, mediaPlacementAtPlayhead());
    }
  }}><div className={classes} data-edit-busy={busy || undefined} aria-busy={busy || undefined} style={{
    "--nle-bin-minimum": `${minimumPanelWidths.bin}px`,
    "--nle-bin-preferred": `${panelWidths.bin}px`,
    "--nle-properties-preferred": `${panelWidths.properties}px`,
  } as React.CSSProperties}>
      <Dialog.Root open={saveConflict && conflictOpen} onOpenChange={setConflictOpen}>
        <Dialog.Portal><Dialog.Backdrop className="studio-dialog-backdrop"/><Dialog.Popup className="studio-dialog nle-editor-dialog">
          <Dialog.Title>{t("studio.conflictTitle")}</Dialog.Title>
          <Dialog.Description>{t("studio.conflictDescription")}</Dialog.Description>
          <footer><button type="button" className="button" onClick={() => setConflictOpen(false)}>{t("studio.conflictLater")}</button>
            <button type="button" className="button primary" onClick={useFileVersion}>{t("studio.conflictUseFile")}</button></footer>
        </Dialog.Popup></Dialog.Portal>
      </Dialog.Root>
      <Notice closeLabel={t("common.dismissError")} message={!active ? undefined : (showSaveConflict ? t("studio.autosaveConflict") : failure)}
        {...(showSaveConflict ? {} : { onClose: () => setFailure(undefined) })}>
        {session.status.persistence.state === "error" && !session.status.persistence.conflict && <button type="button" className="button"
          onClick={() => void perform(async () => { await acceptReceipt(await saveSession()); })}>{t("studio.retrySave")}</button>}
        {showSaveConflict && <button type="button" className="button" onClick={() => setConflictOpen(true)}>{t("studio.resolveConflict")}</button>}
      </Notice>
      <div className="nle-split-layout" style={{ "--nle-timeline-share": timelineShare } as React.CSSProperties}>
      <div className="nle-upper">
        <aside className="nle-bin"><StudioBinTabs selected={binTab} onSelect={setBinTab}/><AnimatePresence mode="popLayout" initial={false}><motion.div key={binTab} className="nle-bin-body" {...enterMotion(reduced)}><StudioBin tab={binTab} catalog={session.catalog} editRate={scene.editRate} media={session.media} mediaLibrary={session.mediaLibrary} globalLibrary={globalLibrary} ensuringKeys={ensuringKeys} usedMedia={session.project.usedMedia} disabled={false} folderDrop={assetDrag.drag?.folder}
          processSignals={{
            audio: selection.length > 0 && processTargets("audio", selection).length === selection.length,
            picture: selection.length > 0 && processTargets("picture", selection).length === selection.length,
            audioTrack: activeAudioTrack !== undefined && !activeAudioTrack.locked,
            audioBus: mixTabActive,
            ...(activeBusOption === undefined ? {} : { audioBusName: activeBusOption.name }),
          }}
          onImportMedia={importProjectMedia} onEditLibrary={changeMediaLibrary} onEditMedia={changeMediaAsset} onPlaceMedia={addProjectMedia}
          onApplyLutAsset={applyLutAsset}
          onActivate={activateCatalogEntry}
          onEnsureGlobalComponent={prepareAndActivateGlobalCard}
          onEnsureGlobalAsset={ensureAndPlaceGlobalAsset}
          onPreviewMedia={previewAsset} onOpenMediaFolder={showProgramme}
          onBeginMediaDrag={(event, entry, onClick) => assetDrag.start(event, { kind: "media", entry }, onClick, () => prefetchDraggedMedia(entry))}
          onBeginPresetDrag={(event, entry, onClick) => assetDrag.start(event, { kind: "catalog", entry }, onClick ?? (() => activateCatalogEntry(entry)), () => prefetchDraggedCatalog(entry))}/></motion.div></AnimatePresence></aside>
        <PanelResizeHandle side="bin" label={t("resize.binPanel")} width={panelWidths.bin} onResize={width => resizePanel("bin", width)}/>
        <PreviewMonitor projectName={projectName} source={source} mediaGeneration={session.media.derivedViews ? session.media.generation : undefined}
          canvas={currentComposition.canvas} canvasDisabled={false}
          onCanvas={canvas => { void transact([{ kind: "composition.update", id: scene.composition, canvas }]); }}
          muted={muted} onMute={() => setMuted(value => !value)} expanded={expanded} onExpand={() => setPreviewExpanded(value => !value)}
          preference={previewPreference} effective={previewTier} onPreference={changePreviewPreference}
          transport={previewTransport} onTransport={changePreviewTransport}
          prerenderEnabled={previewPrerender} onPrerenderEnabled={changePreviewPrerender}
          onClearSegmentCache={programme.clearSegmentCache}
          progress={playbackProgress}
          {...(reviewing ? { review: {
            compositions: session.timeline.compositions.map(comp => ({
              id: comp.id,
              name: comp.name,
              isRoot: comp.id === session.project.rootComposition,
            })),
            activeComposition: scene.composition,
            onSelectComposition: target => navigate({ ...operationContext, kind: "composition.select", target }),
            comments: visibleReviewComments,
            selectedCommentId: activeReviewSelectedId,
            hoveredCommentId: activeReviewHoveredId,
            onSelectComment: handleSelectReviewComment,
            onHoverComment: handleHoverReviewComment,
            activeTool: activeReviewTool,
            onSelectTool: handleSelectReviewTool,
            activeColor: activeReviewColor,
            onSelectColor: handleSelectReviewColor,
            activeMarksCount: activeReviewMarksCount,
            onUndoMark: handleUndoReviewMark,
            onClearMarks: handleClearReviewMarks,
            draftAnchorFrame: activeReviewDraftAnchorFrame,
            stepper: {
              currentIndex: effectiveReviewIndex,
              total: visibleReviewComments.length,
              canPrevious: previousReviewEntry !== undefined,
              canNext: nextReviewEntry !== undefined,
              previous: () => { if (previousReviewEntry !== undefined) handleSelectReviewComment(previousReviewEntry); },
              next: () => { if (nextReviewEntry !== undefined) handleSelectReviewComment(nextReviewEntry); },
            },
            disabled: playbackEnd <= 0 || (reviewState.kind === "edit" && review.busy),
          } } : {})}
          programme={{ playheadClock, frameGrid, end: playbackEnd, fps, playing, canPlay: canPlayProgramme,
            toggle: togglePlayback,
            seek: (value, phase = "commit") => {
              const target = studioGridPosition(value, scene.editRate, frameGrid);
              if (reviewing) seekReviewPlayhead(target, phase);
              else seekProgramme(target, phase === "commit", phase);
            },
            step: delta => {
              const target = delta > 0 ? Math.floor(frameRef.current) + delta : Math.ceil(frameRef.current) + delta;
              if (reviewing) seekReviewPlayhead(target);
              else seekProgramme(target);
            } }}>
          <div className="nle-editable-preview" style={{ "--canvas-ratio": session.canvas.canvas.width / session.canvas.canvas.height } as React.CSSProperties}><div className="studio-canvas">
            {programme.documents.map(entry => <ProgrammePreviewIframe key={`${entry.generation}:${programme.mountRevision}`}
              entry={entry} title={t("studio.programmePreview")} visible={visibleGeneration !== undefined}
              playheadClock={playheadClock} playbackEnd={playbackEnd} editEnd={editEnd}
              onLoad={programme.loaded}/>)}
            {!reviewing && inActiveProgramme && visibleGeneration === undefined
              && session.canvas.layers.filter(layer => layer.enabled && layer.trackEnabled && activeItems.has(layer.id) && layer.layout !== undefined)
                .map(layer => {
                  const layout = layer.layout!, canvas = session.canvas.canvas, media = mediaForItem(layer.id);
                  return <button type="button" key={layer.id} className={`studio-canvas-layer${selection.includes(layer.id) ? " selected" : ""}`}
                    onClick={() => select([layer.id])} style={{
                      left: `${layout.x / canvas.width * 100}%`, top: `${layout.y / canvas.height * 100}%`,
                      width: `${layout.width / canvas.width * 100}%`, height: `${layout.height / canvas.height * 100}%`,
                      transform: `rotate(${layout.rotationDegrees ?? 0}deg) scaleX(${layout.mirrored ? -1 : 1})`,
                    }}>
                    {media?.resource && media.mediaType?.startsWith("image/") ? <img src={resolveStudioUrl(media.resource)} style={{ objectFit: layout.fit }}/>
                      : media?.resource && media.mediaType?.startsWith("video/") ? <video src={resolveStudioUrl(media.resource)} muted playsInline style={{ objectFit: layout.fit }}/> : undefined}
                    <span>{layer.title}</span>
                  </button>;
                })}
          </div>
            {(programme.deviceStatus !== undefined || programme.failure !== undefined) && (
              <div
                className="studio-preview-device-overlay"
                data-state={programme.deviceStatus?.state ?? "failed"}
                role={(programme.deviceStatus?.state ?? "failed") === "failed" ? "alert" : "status"}
              >
                {programme.deviceStatus === undefined && programme.failureFrame !== undefined && (
                  <span className="studio-preview-error-frame">
                    {timecode(programme.failureFrame, fps)} · #{programme.failureFrame}
                  </span>
                )}
                <p>{programme.deviceStatus?.message ?? programme.failure}</p>
                {(programme.deviceStatus?.state ?? "failed") === "failed" && (
                  <button type="button" className="button" onClick={programme.recoverPreview}>
                    {t("studio.reloadPreview")}
                  </button>
                )}
              </div>
            )}
            {reviewing && <ReviewOverlay
              playheadClock={playheadClock}
              fps={fps}
              end={playbackEnd}
              playing={playing}
              canPlay={canPlayProgramme}
              disabled={playbackEnd <= 0 || (reviewState.kind === "edit" && review.busy)}
              state={reviewState}
              activeColor={activeReviewColor}
              comments={visibleReviewComments}
              editingNumber={reviewState.kind === "edit"
                ? indexedReviewComments.find(entry => entry.comment.id === reviewState.target.id)?.number
                : undefined}
              onSelectComment={handleSelectReviewComment}
              onHoverComment={handleHoverReviewComment}
              onSelectMark={handleSelectReviewMark}
              onHoverMark={handleHoverReviewMark}
              onCreateMark={handleCreateReviewMark}
              onUpdateMark={handleUpdateReviewMark}
              onDeleteMark={handleDeleteReviewMark}
              onTogglePlayback={togglePlayback}
              onBeginDraw={() => setPlaying(false)}
              onJumpToAnchor={handleJumpToReviewAnchor}
              onMoveAnchorToCurrentFrame={handleMoveReviewAnchorToCurrentFrame}
              onSaveEdit={handleSaveReviewEdit}
              onCancelEdit={handleCancelReviewEdit}
            />}
            {!reviewing && !playing && !scrubbing && source === undefined && <CanvasControls scene={session.canvas} active={activeItems} selection={selection}
              disabled={!inActiveProgramme || visibleGeneration === undefined} onSelect={select} pendingFrames={pendingCanvas.byItem}
              scope={`${scene.composition}:${editVersion}:${previewFrame}`} sourceExtent={programme.sourceExtent}
              onGesture={setCanvasDragging} onDraft={drawCanvasDraft} onCommit={commitCanvasDraft}/>}
          </div>
        </PreviewMonitor>
        <PanelResizeHandle side="properties" label={reviewing ? t("resize.commentsPanel") : t("resize.propertiesPanel")} width={panelWidths.properties} onResize={width => resizePanel("properties", width)}/>
        <aside className="nle-properties" aria-label={reviewing ? t("studio.commentsPanel") : t("studio.propertiesPanel")}>
          {reviewing ? <LiveReviewPanel
            key={scene.composition}
            playheadClock={playheadClock}
            review={review}
            commentsFile={session.project.commentsFile}
            composition={scene.composition}
            indexedComments={indexedReviewComments}
            visibleComments={visibleReviewComments}
            fps={fps}
            endFrame={playbackEnd}
            hasProgramme={playbackEnd > 0}
            filter={reviewFilter}
            onFilterChange={setReviewFilter}
            state={reviewState}
            composerRef={reviewComposerRef}
            onSelectComment={handleSelectReviewComment}
            onHoverComment={handleHoverReviewComment}
            onLocateInTimeline={handleLocateInTimeline}
            onToggleResolved={handleToggleReviewResolved}
            onDeleteComment={handleDeleteReviewComment}
            onStartEdit={handleStartReviewEdit}
            onChangeDraftText={handleChangeDraftText}
            onSubmitCompose={handleSubmitCompose}
            onCancelCompose={handleCancelCompose}
            onJumpToAnchor={handleJumpToReviewAnchor}
            onMoveAnchorToCurrentFrame={handleMoveReviewAnchorToCurrentFrame}
            onToggleAnnotateFromComposer={() => handleSelectReviewTool(activeReviewTool === "select" ? "path" : "select")}
            onHoverMark={handleHoverReviewMark}
            onDeleteMark={handleDeleteReviewMark}
            onClearMarks={handleClearReviewMarks}
            onChangeEditText={next => setReviewState(current => (current.kind === "edit" ? { ...current, text: next } : current))}
            onSaveEdit={handleSaveReviewEdit}
            onCancelEdit={handleCancelReviewEdit}
          />
            : <InspectorTabs key={JSON.stringify([scene.composition, inspectorPages[0].id, inspectorTarget])}
              pages={inspectorPages}
              requestedTab={inspectorTabRequest?.target === inspectorTarget ? inspectorTabRequest : undefined}
              onTabChange={setActiveInspectorTab}/>}
        </aside>
      </div>
      {!expanded && <TimelineResizeHandle controls={timelineRegionId} onResize={resizeTimeline}/>}
      <div className="nle-timeline-mount" id={timelineRegionId} ref={timelineRoot}><Timeline playheadClock={playheadClock} playheadTime={playheadTime.current} frameGrid={frameGrid} onFrameGridChange={changeFrameGrid} session={session} editVersion={editVersion} frame={frame} playing={playing} reveal={timelineReveal} renderSegments={renderSegments?.composition === composition ? renderSegments : undefined} selection={selection} canUndo={canReplay("undo")} canRedo={canReplay("redo")} onSeek={(value, phase) => seekProgramme(value, false, phase)} onSelect={selectTimeline}
        selectedTrack={activeAudioTrack?.id} onSelectTrack={selectAudioTrack}
        selectedTransition={activeTransition} onSelectTransition={selectTransition} onTransitionResize={resizeTransition}
        drop={catalogDrag?.drop} placement={placementDraft} pendingPlacements={activePendingPlacements}
        fileDrop={filePlacement?.composition === scene.composition ? { frame: studioFramePosition(filePlacement.at, scene.editRate), pending: true }
          : fileDragOverTimeline && !busy ? { frame, pending: false } : undefined}
        isSampledMedia={item => mediaForItem(item)?.pictureKind === "signal"}
        onFreeze={(item, position) => place({ ...operationContext, kind: "media.freeze", item, at: editTime(position) })}
        onMove={(intent, continuation) => commitTimelineEdit(current => {
          const operation = { ...operationContext, kind: "timeline.drop" as const, ...intent,
            expectedProjectRevision: current.status.projectRevision };
          if (continuation === undefined) return operate(operation);
          const track = current.timeline.scene.tracks.find(row => row.items.some(item => item.id === intent.anchor));
          const anchor = track?.items.find(item => item.id === intent.anchor);
          if (track === undefined || anchor === undefined) throw new Error(nleT("studio.movingClipMissing"));
          return operate({ ...operation, delta: subtractExactTemporalValues(continuation.start, anchor.start),
            target: continuation.followAnchorTrack ? { kind: "track", track: track.id } : intent.target });
        })}
        onTrimGesture={(item, edge, position) => commitTimelineGesture({
          ...operationContext, kind: "timeline.trim", items: [item], edge, at: editTime(position),
        })}
        onRoll={(left, right, position) => commitTimelineGesture({
          ...operationContext, kind: "timeline.roll", left, right, at: editTime(position),
        })}
        onTrim={(items, edge, position) => place({ ...operationContext, kind: "timeline.trim", items, edge, at: editTime(position) })}
        onSplit={split}
        onRemove={removeSelection}
        onItemEnabled={(id, enabled) => transact([{ kind: "item.update", id, enabled }])}
        onTrackEnabled={(track, enabled) => {
          const kind = scene.tracks.find(candidate => candidate.id === track)?.kind === "audio"
            ? "audio-track.update"
            : "picture-track.update";
          transact([{ kind, id: track, enabled }]);
        }}
        onTrackLocked={(track, locked) => place({ ...operationContext, kind: "track-lock.set", track, locked })}
        onTrackLayoutLinked={(track, linked) => place({ ...operationContext, kind: "track-layout-link.set", track, linked })}
        canvasDragging={canvasDragging}
        onCompositionCreate={(name, canvas) => void perform(async () => {
          const id = `composition-${crypto.randomUUID()}`;
          const { receipt } = await sendCommand({ kind: "project.transact", expectedProjectRevision: session.status.projectRevision,
            commands: [{
              kind: "composition.add",
              composition: { id, name, picture: { canvas, tracks: [], transitions: [] }, audio: { tracks: [], buses: [], crossfades: [] }, groups: [] },
            }] });
          await openCreatedComposition(id, receipt);
        })}
        onCompositionMove={(id, before) => commitTimelineEdit(current => sendCommand({
          kind: "project.transact", expectedProjectRevision: current.status.projectRevision,
          commands: [{ kind: "composition.move", id, ...(before === undefined ? {} : { before }) }],
        }))}
        onCompositionInsert={source => place({ ...operationContext, kind: "composition.materialize", source, at: editTime(frameRef.current) })}
        onCompositionCopy={source => void perform(async () => {
          const result = await operate({ ...operationContext, kind: "composition.duplicate", source });
          const copy = result.result?.composition;
          if (typeof copy !== "string") throw new Error(nleT("studio.copyMissing"));
          await openCreatedComposition(copy, result);
        })}
        onCompositionRoot={id => transact([{ kind: "project.update", rootComposition: id }])}
        onCompositionRemove={id => {
          const commands = [{ kind: "composition.remove", id }] satisfies readonly NleCommand[];
          if (id !== scene.composition) {
            transact(commands);
            return;
          }
          void perform(async () => {
            const result = await operate({ ...operationContext, kind: "composition.select", target: session.project.rootComposition });
            await acceptReceipt(result);
            const { receipt } = await sendCommand({ kind: "project.transact",
              expectedProjectRevision: result.status.projectRevision, commands });
            await acceptReceipt(receipt);
            selectItems([]); setFrame(0);
          });
        }}
        onRippleRemove={items => void perform(async () => {
          if (items.length === 0) return;
          await acceptReceipt(await operate({ ...operationContext, kind: "timeline.ripple-remove",
            items: items.map(item => item.id), tracks: [...new Set(items.map(item => item.track))] }));
          selectItems([]);
        })}
        onCloseGap={(track, positions) => void perform(async () => {
          for (const position of positions) {
            const status = sessionRef.current!.status;
            await acceptReceipt(await operate({ ...operationContext, kind: "timeline.close-gap", tracks: [track], at: editTime(position),
              expectedProjectRevision: status.projectRevision }));
          }
        })}
        onCompoundUnique={item => place({ ...operationContext, kind: "composition.make-unique", item })}
        onCompoundExplode={item => place({ ...operationContext, kind: "composition.explode", item })}
        onTrackMove={(track, before) => commitTimelineGesture({ ...operationContext, kind: "timeline.track-reorder", track, ...(before === undefined ? {} : { before }) })}
        onComposition={target => navigate({ ...operationContext, kind: "composition.select", target })}
        onEnterComposition={item => navigate({ ...operationContext, kind: "composition.enter", item, at: editTime(frame) })}
        onReturnComposition={() => navigate({ ...operationContext, kind: "composition.return" })}
        onCompound={items => place({ ...operationContext, kind: "composition.compound", items, name: t("comp.compoundName") })}
        onEditGroup={editGroup}
        exportControl={<ExportVideo session={session} disabled={!!saveConflict}/>}
        onUndo={() => replay("undo")}
        onRedo={() => replay("redo")}/></div>
      </div>
      {floatingDrag !== undefined && <div className="nle-floating-preview nle-drag-card" aria-hidden="true"
        style={{ left: Math.max(4, Math.min(floatingDrag.x + 12, window.innerWidth - 164)),
          top: Math.max(4, Math.min(floatingDrag.y + 12, window.innerHeight - 46)) }}>
        {floatingDrag.kind === "media"
          ? <MediaThumbnail entry={floatingDrag.entry} mediaGeneration={session.media.generation}/>
          : FloatingIcon && <span className="nle-drag-card-icon"><FloatingIcon size={16}/></span>}
        <span className="nle-drag-card-name">{floatingDrag.kind === "media" ? mediaFileLabel(floatingDrag.entry) : floatingDrag.entry.title}</span>
      </div>}
    </div></div></InspectorDraftContext.Provider></ProjectAssetsContext.Provider>;
}
