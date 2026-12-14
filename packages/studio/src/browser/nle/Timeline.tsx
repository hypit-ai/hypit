import { createTimelineTimeIndex } from "./timeline-time.js";
import { studioGridPosition, studioFramePosition } from "@hypit/nle/session/shared";
import { useNleT, type NleMessageKey } from "./i18n.js";

const trackRoleKeys = {
  picture: "track.picture", audio: "track.audio", component: "track.component",
  text: "track.text", subtitle: "track.subtitle", sticker: "track.sticker", shape: "track.shape",
  filter: "track.filter", effect: "track.effect",
} as const satisfies Record<NleTimelineSceneTrack["role"], NleMessageKey>;
import { acceptsNleAdjustTrackRole } from "@hypit/nle";
import type { NleTimelineScene, NleTimelineSceneItem, NleTimelineSceneTrack } from "@hypit/nle/surface";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowLeft, Copy, Eye, EyeOff, Group, Layers, LoaderCircle, Lock, LogIn, Magnet,
  PanelLeftClose, PanelRightClose, Redo2, Scissors, Snowflake, Trash2, Undo2, Unlock,
  Ungroup, Volume2,
} from "lucide-react";
import { memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import type { NleStudioCompositionActionsProjection, NleStudioOpenProjection, NleStudioRenderSegmentsProjection,
  NleStudioTimelineCutsProjection, NleStudioTimelinePreview, NleStudioTransitionPictureRoom } from "@hypit/nle/session/protocol";
import { IconButton } from "./common.js";
import { timecode } from "./timecode.js";
import { studioIcons, timelineBadgeIcons, timelineToolbarIcons, trackAudioSettingsIcon as AudioSettingsIcon, trackLayoutLinkIcons } from "./studio-icons.js";
import { labelWidth, registerTimelineLayoutReader, rowSize, rulerHeight,
  timelineOrigin, timelineSnapBoundaries, timelineStartPadding, timelineTrackPresentation, type TimelineSnap } from "./timelineGeometry.js";
import { ToolSelector, type TimelineTool } from "./ToolSelector.js";
import { useTimelineSeek, type SeekPhase } from "./useTimelineSeek.js";
import { useTrackReorder } from "./useTrackReorder.js";
import { useItemGesture, type ItemDropContinuation, type ItemDropIntent } from "./useItemGesture.js";
import { useTimelineBackgroundPrefetch } from "./TimelineMedia.js";
import { SourceFilmstrip } from "./SourceFilmstrip.js";
import { SourceWaveform } from "./SourceWaveform.js";
import { mediaSeconds } from "./source-preview.js";
import {
  computeWaveformSpans,
  createClipPictureSampler,
  exactTemporalZero,
  previewSourceForAudio,
  previewSourceForPicture,
} from "./timeline-preview-sampling.js";
import { TimelineCanvas } from "./TimelineCanvas.js";
import { TimelineHorizontalScrollbar, TimelineVerticalScrollbar, TimelineZoomControls } from "./TimelineHorizontalControls.js";
import type { TimelineCamera } from "./timeline-camera.js";
import { isNleShortcutBlocked } from "./shortcuts.js";
import { hitTooltipLabel } from "./timeline-canvas-renderer.js";
import { resolveStudioUrl } from "./api.js";

import { readCompositionActions, readDropDestination, readTimelineCuts } from "./api.js";
import { useTimelineViewport } from "./useTimelineViewport.js";
import type { MediaDrop, TimelinePlacementDraft } from "./mediaDrag.js";
import type { NleStudioDropDestination } from "@hypit/nle/session/protocol";
import { CompositionTabs } from "./CompositionTabs.js";
import { TrackMenu } from "./TrackMenu.js";
import { ClipMenu, type ClipMenuAction, type VirtualMenuAnchor } from "./ClipMenu.js";
import { editableSelection, resolveGroupSelection, selectionAtFrame } from "./selection.js";
import { fadeMotion, softEase } from "./motion.js";
import { trackPointerGesture } from "./pointer-gesture.js";
import {
  buildTrackItemIndices,
  computeTimelineTrackBands,
  findClipsInTimelineRect,
  type TimelineRect,
} from "./timeline-virtualization.js";
import {
  canSplitAt,
  computeRulerTicks,
  computeTimelineLayout,
  computeTrackPadding,
  insertionLineTopInLayout,
  itemWindow,
  makeRect,
  withLayoutPlayhead,
  type BoundaryChange,
  type ClipTransitions,
  type ComputeTimelineLayoutInput,
  type PendingTrim,
  type TimelineLayout,
  type TimelineLayoutPendingClip,
  type TimelinePositionRange as LayoutPositionRange,
  type TransitionRoom,
} from "./timeline-layout.js";
import { assertNever, type TimelineHitTarget } from "./timeline-hit-test.js";
import {
  resolveBlankClickSeek,
  resolveTimelineContextMenu,
  resolveTimelineDoubleClick,
  resolveTimelineKeyDown,
  resolveTimelinePointerDown,
  resolveTimelinePointerHover,
  resolveTimelineToolKey,
  stepBoundaryDrag,
  type TimelineFocusedHandle,
} from "./timeline-machine.js";
import { useMarqueeSelection } from "./useMarqueeSelection.js";

type TrimEdge = "start" | "end";

type TimelineBadge = keyof typeof timelineBadgeIcons;

const ClipLabel = memo(function ClipLabel({ title, duration, badges }: {
  readonly title: string;
  readonly duration: string;
  readonly badges?: readonly TimelineBadge[];
}) {
  const t = useNleT();
  return <span className="nle-clip-labels" aria-hidden="true">
    <span className="nle-clip-title">
      {badges?.map(badge => {
        const { Icon, labelKey } = timelineBadgeIcons[badge];
        return <span key={badge} className="nle-clip-chip nle-clip-badge" data-clip-badge={badge}
          title={t(labelKey)}><Icon size={12}/></span>;
      })}
      <span className="nle-clip-chip">{title}</span>
      <span className="nle-clip-chip">{duration}</span>
    </span>
  </span>;
});

type BoundaryDraft = { readonly change: BoundaryChange; readonly snapFrame: number | undefined };

function FloatingFilmstrip({ picture }: { readonly picture: HTMLCanvasElement }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    host.current?.append(picture);
    return () => picture.remove();
  }, [picture]);
  return <span ref={host} aria-hidden="true"/>;
}

function PlaybackCutButtons({ playheadClock, scene, selection, clipTransitions, onSplit, onTrim }: {
  readonly playheadClock: PlayheadClock;
  readonly scene: NleTimelineScene;
  readonly selection: readonly string[];
  readonly clipTransitions: ReadonlyMap<string, ClipTransitions>;
  readonly onSplit: (items: readonly string[], frame: number) => void;
  readonly onTrim: (items: readonly string[], edge: TrimEdge, frame: number) => void;
}) {
  const t = useNleT();
  const frame = usePlayheadFrame(playheadClock);
  const targets = selectionAtFrame(scene, selection, frame);
  const items = targets.map(item => item.id);
  const split = targets.length > 0 && targets.every(item => canSplitAt(item, frame, clipTransitions.get(item.id)));
  const trimStart = targets.length > 0 && targets.every(item => item.affordances.trimStart);
  const trimEnd = targets.length > 0 && targets.every(item => item.affordances.trimEnd);
  return <>
    <IconButton label={t("timeline.split")} disabled={!split} onClick={() => onSplit(items, frame)}><Scissors size={18} strokeWidth={1.6}/></IconButton>
    <IconButton label={t("timeline.trimStart")} disabled={!trimStart} onClick={() => onTrim(items, "start", frame)}><PanelLeftClose size={18} strokeWidth={1.6}/></IconButton>
    <IconButton label={t("timeline.trimEnd")} disabled={!trimEnd} onClick={() => onTrim(items, "end", frame)}><PanelRightClose size={18} strokeWidth={1.6}/></IconButton>
  </>;
}

export function Timeline({ playheadClock, playheadTime, frameGrid, onFrameGridChange, session, editVersion, frame, playing, reveal, renderSegments, selection, canvasDragging, onSeek, onSelect, onMove, onTrim, onTrimGesture, onRoll, onSplit, onRemove,
  onItemEnabled, onTrackEnabled, onTrackLocked, onTrackLayoutLinked, onTrackMove, onCloseGap, onRippleRemove, onComposition, onCompositionMove,
  onCompositionCreate, onCompositionInsert, onCompositionCopy, onCompositionRoot, onCompositionRemove, onEnterComposition, onReturnComposition,
  onCompound, onCompoundUnique, onCompoundExplode, onEditGroup,
  canUndo, canRedo, onUndo, onRedo, drop, placement, pendingPlacements, fileDrop, isSampledMedia, onFreeze,
  selectedTrack, onSelectTrack,
  selectedTransition, onSelectTransition, onTransitionResize, exportControl, ref }: {
  readonly ref?: Ref<HTMLElement>;
  readonly exportControl?: React.ReactNode;
  readonly selectedTrack?: string | undefined;
  readonly onSelectTrack?: ((track: string) => void) | undefined;
  readonly selectedTransition: string | undefined;
  readonly onSelectTransition: (id: string) => void;
  readonly onTransitionResize: (id: string, durationFrames: number) => Promise<void>;
  readonly session: NleStudioOpenProjection;
  readonly editVersion: number;
  readonly drop: MediaDrop | undefined;
  readonly placement: TimelinePlacementDraft | undefined;
  readonly pendingPlacements?: readonly TimelinePlacementDraft[] | undefined;
  readonly fileDrop: { readonly frame: number; readonly pending: boolean } | undefined;
  readonly isSampledMedia: (item: string) => boolean;
  readonly onFreeze: (item: string, position: number) => void;
  readonly onCompositionCreate: (name: string, canvas: { width: number; height: number }) => void;
  readonly onCompositionInsert: (id: string) => void;
  readonly onCompositionCopy: (id: string) => void;
  readonly onCompositionRoot: (id: string) => void;
  readonly onCompositionRemove: (id: string) => void;
  readonly onRippleRemove: (items: readonly NleTimelineSceneItem[]) => void;
  readonly onCloseGap: (track: string, positions: readonly number[]) => void;
  readonly onCompoundUnique: (item: string) => void;
  readonly onCompoundExplode: (item: string) => void;
  readonly playheadClock: PlayheadClock;
  readonly playheadTime: import("@hypit/temporal/algebra").ExactTemporalValue;
  readonly frameGrid: boolean;
  readonly onFrameGridChange: (value: boolean) => void;
  readonly frame: number;
  readonly playing: boolean;
  readonly reveal: { readonly frame: number } | undefined;
  readonly renderSegments?: NleStudioRenderSegmentsProjection | undefined;
  readonly selection: readonly string[];
  readonly canvasDragging: boolean;
  readonly onSeek: (frame: number, phase: SeekPhase) => void;
  readonly onSelect: (ids: readonly string[]) => void;
  readonly onMove: (intent: ItemDropIntent, continuation?: ItemDropContinuation) => Promise<void>;
  readonly onTrim: (items: readonly string[], edge: "start" | "end", position: number) => void;
  readonly onTrimGesture: (item: string, edge: TrimEdge, position: number) => Promise<void>;
  readonly onRoll: (left: string, right: string, position: number) => Promise<void>;
  readonly onSplit: (items: readonly string[], position: number) => void;
  readonly onRemove: () => void;
  readonly onItemEnabled: (item: string, enabled: boolean) => void;
  readonly onTrackEnabled: (track: string, enabled: boolean) => void;
  readonly onTrackLocked: (track: string, locked: boolean) => void;
  readonly onTrackLayoutLinked: (track: string, linked: boolean) => void;
  readonly onTrackMove: (track: string, before?: string) => Promise<void>;
  readonly onComposition: (composition: string) => void;
  readonly onCompositionMove: (composition: string, before?: string) => Promise<void>;
  readonly onEnterComposition: (item: string) => void;
  readonly onReturnComposition: () => void;
  readonly onCompound: (items: readonly string[]) => void;
  readonly onEditGroup: (items: readonly string[]) => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}) {
  const t = useNleT();
  const scene = session.timeline.scene, fps = scene.editRate.numerator / scene.editRate.denominator;
  const quantize = (value: number) => studioGridPosition(value, scene.editRate, frameGrid);
  const timeRange = (value: { minimum: import('@hypit/temporal/algebra').ExactTemporalValue; maximum: import('@hypit/temporal/algebra').ExactTemporalValue }) => ({
    minimum: studioFramePosition(value.minimum, scene.editRate), maximum: studioFramePosition(value.maximum, scene.editRate),
  });
  const editTime = useMemo(() => createTimelineTimeIndex(scene, [playheadTime,
    ...Object.values(session.timeline.trimRanges).flatMap(range => Object.values(range).flatMap(value => [value.minimum, value.maximum])),
    ...Object.values(session.timeline.rollRanges).flatMap(value => [value.minimum, value.maximum]),
  ]), [scene, playheadTime, session.timeline.trimRanges, session.timeline.rollRanges]);
  const reduced = useReducedMotion();
  const present = true;
  const scroller = useRef<HTMLDivElement>(null);
  const tracksBodyRef = useRef<HTMLDivElement>(null);
  const knownTracks = useRef({ composition: scene.composition, ids: new Set(scene.tracks.map(track => track.id)) });
  const [emptyDestinations, setEmptyDestinations] = useState<ReadonlySet<string>>(() => new Set());
  useLayoutEffect(() => {
    if (knownTracks.current.composition !== scene.composition) {
      knownTracks.current = { composition: scene.composition, ids: new Set(scene.tracks.map(track => track.id)) };
      setEmptyDestinations(previous => previous.size === 0 ? previous : new Set());
      return;
    }
    const empty = new Set(scene.tracks.filter(track => track.items.length === 0).map(track => track.id));
    const added = [...empty].filter(id => !knownTracks.current.ids.has(id));
    knownTracks.current = { composition: scene.composition, ids: new Set(scene.tracks.map(track => track.id)) };
    setEmptyDestinations(previous => {
      const next = new Set([...previous].filter(id => empty.has(id)).concat(added));
      return next.size === previous.size && [...next].every(id => previous.has(id)) ? previous : next;
    });
  }, [scene.composition, scene.tracks]);
  const displayedTracks = useMemo(() => scene.tracks.filter(track => track.items.length > 0 || emptyDestinations.has(track.id)),
    [scene.tracks, emptyDestinations]);
  const reorder = useTrackReorder(scroller, displayedTracks, !present, editVersion, onTrackMove);
  const visibleTracks = reorder.ordered;
  const trackRowsHeight = useMemo(() => visibleTracks.reduce((sum, track) => sum + rowSize(track), 0), [visibleTracks]);
  const contentHeightForViewport = useCallback(
    (viewHeight: number) => visibleTracks.length === 0
      ? Math.max(viewHeight, rulerHeight)
      : rulerHeight + computeTrackPadding(visibleTracks, viewHeight) + trackRowsHeight + 62,
    [visibleTracks, trackRowsHeight],
  );
  const { camera, viewportSize } = useTimelineViewport(
    scroller, labelWidth, JSON.stringify([session.project.name, session.project.document, scene.composition]),
    scene.editEndFrame,
    fps,
    contentHeightForViewport,
    { playheadClock, playing, reveal },
  );
  useLayoutEffect(() => {
    const syncTracksOffset = () => {
      const el = tracksBodyRef.current;
      if (el !== null) el.style.transform = `translate3d(0, ${-camera.getScrollTop()}px, 0)`;
    };
    syncTracksOffset();
    return camera.subscribe(syncTracksOffset);
  }, [camera]);
  const [snap, setSnap] = useState(true), [tool, setTool] = useState<TimelineTool>("select");
  const [draft, setDraft] = useState<BoundaryDraft>();
  const [pending, setPending] = useState<readonly BoundaryChange[]>([]);
  const pendingTrims = useMemo(() => pending.flatMap(change => change.kind === "item-edges" ? change.edits : []), [pending]);
  const [cutCursor, setCutCursor] = useState<{ readonly track: string; readonly frame: number }>();
  const cancelTrim = useRef<() => void>(() => undefined);
  const snapBoundaries = useMemo(() => timelineSnapBoundaries(scene), [scene]);
  const seekEnd = Math.max(scene.programmeEndFrame, scene.editEndFrame);
  const seek = useTimelineSeek(scroller, camera, seekEnd, snap ? snapBoundaries : undefined, onSeek, present, scene.editRate, frameGrid);
  const marqueeResolverRef = useRef<(rect: TimelineRect) => readonly string[]>(() => []);
  const readLiveLayoutRef = useRef<() => TimelineLayout | null>(() => null);
  const { box: marqueeBox, start: startMarquee, cancel: cancelMarquee } = useMarqueeSelection({
    selection, onSelect, disabled: !present,
    targetAttribute: "data-clip-id", exclude: ".nle-track-label",
    insetLeft: labelWidth, insetTop: rulerHeight,
    filterSelection: ids => editableSelection(scene, ids),
    resolveTargetsInRect: rect => marqueeResolverRef.current(rect),
    onBlankClick: origin => {
      const currentLayout = readLiveLayoutRef.current();
      if (currentLayout === null) return;
      const at = resolveBlankClickSeek(origin.x, seekEnd, {
        scene,
        layout: currentLayout,
        snap,
        frameGrid,
        snapBoundaries,
      });
      onSeek(at, "commit");
    },
  });
  useLayoutEffect(() => cancelMarquee, [cancelMarquee, editVersion, tool, present]);
  useEffect(() => camera.subscribeZoom(() => cancelMarquee()), [camera, cancelMarquee]);
  const placementTarget = placement?.target;
  const placementGap = placementTarget !== undefined && "gap" in placementTarget ? placementTarget : undefined;
  const shiftedByMedia = useMemo(() => new Set(placement?.shifted), [placement?.shifted]);
  const shift = placement?.position.durationFrames ?? 0;
  const trackLayout = useMemo(() => JSON.stringify(visibleTracks.map(track => [track.id, rowSize(track)])), [visibleTracks]);
  const itemGesture = useItemGesture({
    scene, scroller, getLayout: () => readLiveLayoutRef.current()!, camera, frame, playheadTime, snap, frameGrid, busy: !present, editVersion, selection, onSelect, onMove,
  });
  const [resolvedDrop, setResolvedDrop] = useState<{ key: string; value: NleStudioDropDestination }>();
  const itemDrag = itemGesture.gesture;
  const intent = itemDrag?.intent;
  const dropIntent = intent === undefined ? undefined : JSON.stringify({
    ...intent, kind: "timeline.drop", composition: scene.composition,
    expectedProjectRevision: session.status.projectRevision,
  });
  useEffect(() => {
    if (dropIntent === undefined) return;
    let active = true;
    const animation = requestAnimationFrame(() => void readDropDestination(JSON.parse(dropIntent))
      .then(value => { if (active) setResolvedDrop({ key: dropIntent, value }); }).catch(() => {
        if (active) setResolvedDrop(undefined);
      }));
    return () => { active = false; cancelAnimationFrame(animation); };
  }, [dropIntent]);
  const resolved = resolvedDrop?.key === dropIntent ? resolvedDrop?.value : undefined;
  const itemTarget = resolved ?? (intent?.target.kind === "track" ? { track: intent.target.track }
    : intent?.target.kind === "gap" ? { gap: true, before: intent.target.before } : undefined);
  const transitionDrop = drop?.transitionCut;
  const newCut = transitionDrop?.transition === undefined ? transitionDrop : undefined;
  const highlightedTrack = (placementTarget !== undefined && "track" in placementTarget ? placementTarget.track : undefined)
    ?? newCut?.track ?? (itemTarget !== undefined && "track" in itemTarget ? itemTarget.track : undefined);
  const resolvedGap = placementGap ?? (itemTarget && "gap" in itemTarget ? itemTarget : undefined);
  const trackPadding = computeTrackPadding(visibleTracks, viewportSize.height);
  const guide = itemDrag?.snapFrame ?? draft?.snapFrame ?? placement?.snapFrame ?? newCut?.frame;
  useTimelineBackgroundPrefetch(session.timeline, visibleTracks, camera, trackPadding,
    session.media.generation, scene.editRate, !playing && present);
  const { previewTrims, durationEdits } = useMemo(() => {
    const edits = new Map<string, PendingTrim[]>();
    for (const trim of [...pendingTrims, ...(draft?.change.kind === "item-edges" ? draft.change.edits : [])]) {
      const list = edits.get(trim.item) ?? [];
      list.push(trim);
      edits.set(trim.item, list);
    }
    const durationEdits = new Map<string, number>();
    for (const change of [...pending, ...(draft === undefined ? [] : [draft.change])]) {
      if (change.kind === "transition-duration") durationEdits.set(change.transition, change.duration);
    }
    return { previewTrims: edits, durationEdits };
  }, [pending, pendingTrims, draft]);
  const programme = session.preview.state === "available" ? session.preview.programme : undefined;
  const pictureProgramme = scene.transitions.some(t => t.enabled)
    && programme?.composition === scene.composition
    && programme.projectRevision === session.status.projectRevision ? programme.document : undefined;
  const [pictureRoom, setPictureRoom] = useState<ReadonlyMap<string, TransitionRoom>>();
  const sceneItems = useMemo(() => new Map(scene.tracks.flatMap(track => track.items.map(item => [item.id, item] as const))), [scene.tracks]);
  const readTransitionEndpoints = useEffectEvent(() => ({ transitions: scene.transitions, items: sceneItems }));
  useEffect(() => {
    if (pictureProgramme === undefined) return;
    const endpoints = readTransitionEndpoints();
    const controller = new AbortController();
    const address = new URL("transition-pictures.json", new URL(resolveStudioUrl(pictureProgramme), window.location.href));
    void fetch(address, { signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const values = await response.json() as NleStudioTransitionPictureRoom;
      if (controller.signal.aborted) return;
      const rooms = new Map<string, TransitionRoom>();
      for (const { id, incoming, outgoing, cutFrame } of endpoints.transitions) {
        const room = values[id];
        const left = endpoints.items.get(outgoing), right = endpoints.items.get(incoming);
        if (room !== undefined && left !== undefined && right !== undefined) {
          rooms.set(id, { incoming, outgoing, room, cut: cutFrame,
            outgoingStart: left.startFrame, incomingEnd: right.startFrame + right.durationFrames });
        }
      }
      setPictureRoom(rooms);
    }).catch(() => { /* Keep the last resolved stripes while Programme metadata is unavailable. */ });
    return () => controller.abort();
  }, [pictureProgramme]);
  const selectionSet = useMemo(() => new Set(selection), [selection]);
  const selected = useMemo(() => {
    for (const track of scene.tracks) for (const item of track.items) {
      if (selectionSet.has(item.id)) return item;
    }
    return undefined;
  }, [scene.tracks, selectionSet]);
  const { zoneCounts, audioBusById } = useMemo(() => {
    let picture = 0;
    let audio = 0;
    for (const track of visibleTracks) {
      if (track.kind === "picture") picture += 1;
      else audio += 1;
    }
    const audioBusById = new Map(scene.audioBuses.map(bus => [bus.id, bus.name] as const));
    return { zoneCounts: { picture, audio }, audioBusById };
  }, [visibleTracks, scene.audioBuses]);
  const indexedTracks = useMemo(() => buildTrackItemIndices(visibleTracks), [visibleTracks]);
  const trackBands = useMemo(() => computeTimelineTrackBands(visibleTracks, trackPadding), [visibleTracks, trackPadding]);
  marqueeResolverRef.current = (rect: TimelineRect) => findClipsInTimelineRect(
    visibleTracks,
    indexedTracks,
    trackBands.list,
    rect,
    {
      pixels: camera.getPixels(),
      resolveWindow: item => {
        const edits = previewTrims.get(item.id);
        const unshifted = itemWindow(item, edits ?? []);
        return shiftedByMedia.has(item.id) ? { ...unshifted, start: unshifted.start + shift } : unshifted;
      },
    },
  );
  const buildMenuMeta = useMemo(() => {
    const singleCache = new Map<string, {
      readonly menuIds: readonly string[];
      readonly rippleItems: readonly NleTimelineSceneItem[];
      readonly canRippleRemove: boolean;
    }>();
    const compute = (ids: readonly string[]) => {
      const menuIds = editableSelection(scene, ids);
      const rippleItems = menuIds.flatMap(id => {
        const entry = sceneItems.get(id);
        return entry === undefined ? [] : [entry];
      }).sort((left, right) => left.startFrame - right.startFrame);
      let rippleEnd = rippleItems[0]?.startFrame ?? 0;
      const contiguous = rippleItems.every(entry => {
        const next = entry.startFrame <= rippleEnd;
        rippleEnd = Math.max(rippleEnd, entry.startFrame + entry.durationFrames);
        return next;
      });
      return { menuIds, rippleItems, canRippleRemove: rippleItems.length > 0 && contiguous };
    };
    return {
      compute,
      forSingle(itemId: string) {
        let cached = singleCache.get(itemId);
        if (cached === undefined) {
          cached = compute([itemId]);
          singleCache.set(itemId, cached);
        }
        return cached;
      },
    };
  }, [scene, sceneItems]);
  const selectedMenuMeta = useMemo(() => selection.length > 0 ? buildMenuMeta.compute(selection) : undefined, [buildMenuMeta, selection]);
  const getClipMenuMeta = (itemId: string) => selectedMenuMeta !== undefined && selectionSet.has(itemId)
    ? selectedMenuMeta
    : buildMenuMeta.forSingle(itemId);
  const trimRanges = useMemo(() => Object.fromEntries(Object.entries(session.timeline.trimRanges).map(([id, range]) => [id, {
    ...(range.start ? { start: timeRange(range.start) } : {}), ...(range.end ? { end: timeRange(range.end) } : {}),
  }])), [session.timeline.trimRanges, scene.editRate]);
  const rollRanges = useMemo<Record<string, LayoutPositionRange>>(
    () => Object.fromEntries(Object.entries(session.timeline.rollRanges).map(([id, range]) => [id, timeRange(range)])),
    [session.timeline.rollRanges, scene.editRate],
  );
  const transitionDurationRanges = useMemo<Record<string, LayoutPositionRange>>(
    () => Object.fromEntries(Object.entries(session.timeline.transitionDurationRanges).map(([id, range]) => [id, timeRange(range)])),
    [session.timeline.transitionDurationRanges, scene.editRate],
  );
  const defaultTransitionTitle = t("timeline.transition.default");
  const pendingMoveIds = useMemo(() => new Set(itemGesture.pendingItems.keys()), [itemGesture.pendingItems]);
  const pendingFloatingClips = useMemo<readonly TimelineLayoutPendingClip[]>(() => {
    if (itemGesture.pendingItems.size === 0 || scroller.current === null) return [];
    const bounds = scroller.current.getBoundingClientRect();
    const list: TimelineLayoutPendingClip[] = [];
    for (const item of itemGesture.pendingItems.values()) {
      const authored = sceneItems.get(item.id);
      if (authored === undefined) continue;
      const left = Math.max(labelWidth, item.left - bounds.left);
      const top = Math.max(rulerHeight, item.top - bounds.top);
      const right = Math.min(bounds.width, item.left + item.width - bounds.left);
      const bottom = Math.min(bounds.height, item.top + item.height - bounds.top);
      if (right > left && bottom > top) {
        list.push({ itemId: item.id, trackId: authored.track, viewportRect: makeRect(left, top, right - left, bottom - top) });
      }
    }
    return list;
  }, [itemGesture.pendingItems, sceneItems]);
  const baseLayoutInputs = useMemo<Omit<ComputeTimelineLayoutInput, "viewport" | "pixels" | "contentWidth" | "endFrame" | "playheadFrame">>(() => ({
    scene,
    visibleTracks,
    tool,
    selectionSet,
    selectedTransition,
    movingIds: itemGesture.moving,
    pendingMoveIds,
    pendingFloatingClips,
    previewTrims,
    durationEdits,
    pendingTrims,
    pendingChanges: pending,
    trimRanges,
    rollRanges,
    transitionDurationRanges,
    transitionTitles: session.timeline.transitionTitles,
    defaultTransitionTitle,
    pictureRoom,
    shiftedByMedia,
    shiftFrames: shift,
    highlightedTrack,
    reorderingTrackId: reorder.position?.trackId,
    dropItemId: drop?.item,
    dropTransitionId: transitionDrop?.transition,
    cutCursor,
    guideFrame: guide,
    seekSnapped: seek.snapped,
    handlesVisible: tool === "select" && placement === undefined && itemDrag === undefined,
  }), [
    scene, visibleTracks, tool, selectionSet,
    selectedTransition, itemGesture.moving, pendingMoveIds, pendingFloatingClips, previewTrims, durationEdits, pendingTrims,
    pending, trimRanges, rollRanges, transitionDurationRanges, session.timeline.transitionTitles,
    defaultTransitionTitle, pictureRoom, shiftedByMedia, shift, highlightedTrack, reorder.position?.trackId,
    drop?.item, transitionDrop?.transition, cutCursor, guide, seek.snapped, placement, itemDrag,
  ]);

  const layoutCacheRef = useRef<{
    inputs: typeof baseLayoutInputs;
    pixels: number;
    width: number;
    height: number;
    layout: TimelineLayout;
  } | null>(null);

  const getScaleLayout = useCallback((): TimelineLayout => {
    const snap = camera.getSnapshot();
    const width = snap.viewportWidth || viewportSize.width;
    const height = snap.viewportHeight || viewportSize.height;
    const cached = layoutCacheRef.current;
    if (
      cached !== null
      && cached.inputs === baseLayoutInputs
      && cached.pixels === snap.pixels
      && cached.width === width
      && cached.height === height
    ) {
      return cached.layout;
    }
    const layout = computeTimelineLayout({
      ...baseLayoutInputs,
      viewport: { left: snap.scrollLeft, top: camera.getScrollTop(), width, height },
      pixels: snap.pixels,
      contentWidth: snap.contentWidth,
      endFrame: snap.endFrame,
      playheadFrame: playheadClock.read(),
    });
    layoutCacheRef.current = { inputs: baseLayoutInputs, pixels: snap.pixels, width, height, layout };
    return layout;
  }, [baseLayoutInputs, camera, playheadClock, viewportSize.width, viewportSize.height]);

  const timelineLayout = getScaleLayout();
  const trackSignature = timelineLayout.tracks.map(t => `${t.track.id}:${t.top}:${t.height}`).join("|");
  const insertion = reorder.position?.top ?? insertionLineTopInLayout(timelineLayout, resolvedGap);
  const readLiveLayout = useCallback((): TimelineLayout => {
    const base = getScaleLayout();
    const snap = camera.getSnapshot();
    const scrollLeft = snap.scrollLeft;
    const scrollTop = camera.getScrollTop();
    const viewW = snap.viewportWidth || base.viewport.width;
    const viewH = snap.viewportHeight || base.viewport.height;
    let synced = base;
    if (
      synced.viewport.left !== scrollLeft
      || synced.viewport.top !== scrollTop
      || synced.viewport.width !== viewW
      || synced.viewport.height !== viewH
    ) {
      const { frameStep, ticks } = computeRulerTicks(
        scrollLeft - timelineStartPadding,
        viewW,
        snap.endFrame,
        synced.pixels,
        synced.fps,
      );
      synced = {
        ...synced,
        viewport: { left: scrollLeft, top: scrollTop, width: viewW, height: viewH },
        ruler: { ...synced.ruler, frameStep, ticks },
      };
    }
    return withLayoutPlayhead(synced, playheadClock.read(), guide, seek.snapped);
  }, [getScaleLayout, camera, playheadClock, guide, seek.snapped]);
  readLiveLayoutRef.current = readLiveLayout;
  const hoveredHitRef = useRef<TimelineHitTarget | undefined>(undefined);
  const invalidateCanvasRef = useRef<() => void>(() => {});
  const [focusedHandle, setFocusedHandle] = useState<TimelineFocusedHandle>();
  const [focusedClipId, setFocusedClipId] = useState<string>();
  const [hoverCursor, setHoverCursor] = useState<string>("default");
  const [clipMenuState, setClipMenuState] = useState<{ readonly itemId: string; readonly trackId: string; readonly anchor: VirtualMenuAnchor }>();
  const [trackMenuState, setTrackMenuState] = useState<{ readonly trackId: string; readonly frame: number; readonly anchor: VirtualMenuAnchor }>();
  useLayoutEffect(() => {
    cancelTrim.current();
    cancelMarquee();
    itemGesture.cancel();
    setDraft(undefined);
    setPending([]);
    setCutCursor(undefined);
    setFocusedClipId(undefined);
    setHoverCursor("default");
    hoveredHitRef.current = undefined;
  }, [scene.composition]);
  useLayoutEffect(() => {
    setFocusedHandle(undefined);
    setClipMenuState(undefined);
    setTrackMenuState(undefined);
  }, [scene.composition, editVersion, tool, present]);
  useEffect(() => {
    const el = scroller.current;
    if (el === null) return;
    return registerTimelineLayoutReader(el, readLiveLayout);
  }, [readLiveLayout]);
  const cutTarget = playing || selection.length === 0 ? undefined : JSON.stringify({
    composition: scene.composition, items: selection, at: editTime(frame),
  });
  const cutIntent = cutTarget === undefined ? undefined : JSON.stringify({
    composition: scene.composition, expectedProjectRevision: session.status.projectRevision,
    items: selection, at: editTime(frame),
  });
  const [resolvedCuts, setResolvedCuts] = useState<{ key: string; target: string; scene: typeof scene; value: NleStudioTimelineCutsProjection }>();
  useEffect(() => {
    if (cutIntent === undefined || cutTarget === undefined) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void readTimelineCuts(JSON.parse(cutIntent)).then(value => {
        if (active) setResolvedCuts({ key: cutIntent, target: cutTarget, scene, value });
      }).catch(() => {
        if (active) setResolvedCuts(undefined);
      });
    }, 40);
    return () => { active = false; window.clearTimeout(timer); };
  }, [cutIntent, cutTarget, scene]);
  const cuts: NleStudioTimelineCutsProjection | undefined = !playing && cutTarget !== undefined && resolvedCuts?.target === cutTarget
    ? resolvedCuts.value : undefined;
  const currentCuts: NleStudioTimelineCutsProjection | undefined = !playing && resolvedCuts?.key === cutIntent && resolvedCuts?.scene === scene
    ? resolvedCuts.value : undefined;
  const splitAtPlayhead = () => { if (currentCuts?.split) onSplit(currentCuts.items, playheadClock.read()); };
  const trimAtPlayhead = (edge: TrimEdge) => {
    if (currentCuts?.[edge === "start" ? "trimStart" : "trimEnd"]) onTrim(currentCuts.items, edge, playheadClock.read());
  };
  const compositionIntent = selection.length === 0 ? undefined : JSON.stringify({
    composition: scene.composition, expectedProjectRevision: session.status.projectRevision, items: selection,
  });
  const [resolvedCompositionActions, setResolvedCompositionActions] = useState<{
    key: string; scene: typeof scene; value: NleStudioCompositionActionsProjection;
  }>();
  useEffect(() => {
    if (compositionIntent === undefined) return;
    let active = true;
    void readCompositionActions(JSON.parse(compositionIntent)).then(value => {
      if (active) setResolvedCompositionActions({ key: compositionIntent, scene, value });
    }).catch(() => {
      if (active) setResolvedCompositionActions(undefined);
    });
    return () => { active = false; };
  }, [compositionIntent, scene]);
  const compositionActions = resolvedCompositionActions?.key === compositionIntent && resolvedCompositionActions?.scene === scene
    ? resolvedCompositionActions.value : undefined;
  const clipBadges = (item: NleTimelineSceneItem): TimelineBadge[] => {
    const badges: TimelineBadge[] = [];
    if (item.nestedComposition !== undefined) badges.push("composition");
    if (item.group !== undefined) badges.push("group");
    return badges;
  };
  const clipActions = (ids: readonly string[], track: NleTimelineSceneTrack): ClipMenuAction[] => {
    const actions: ClipMenuAction[] = [];
    const single = ids.length === 1 ? sceneItems.get(ids[0]!) : undefined;
    if (single !== undefined) {
      actions.push({
        label: single.enabled ? t("timeline.clip.disable") : t("timeline.clip.enable"),
        Icon: single.enabled ? EyeOff : Eye,
        disabled: !single.affordances.setEnabled,
        hint: single.affordances.setEnabled ? undefined : t("timeline.clip.disableHint"),
        run: () => onItemEnabled(single.id, !single.enabled),
      });
    }
    if (single?.kind === "present" && single.signals.picture) {
      if (track.role === "picture" && single.source === "media" && single.enabled && isSampledMedia(single.id)) {
        const outside = frame < single.startFrame || frame >= single.startFrame + single.durationFrames;
        const freeze = cuts?.freeze?.item === single.id ? cuts.freeze : undefined;
        const hint = outside ? t("timeline.clip.freezeMovePlayhead") : freeze?.available === false ? freeze.diagnostic
          : freeze === undefined && !playing ? t("timeline.clip.freezeChecking") : undefined;
        actions.push({ label: t("timeline.clip.freeze"), Icon: Snowflake, disabled: hint !== undefined, hint,
          run: () => onFreeze(single.id, frame) });
      }
    }
    const group = resolveGroupSelection(scene, ids);
    if (group !== undefined) actions.push({ ...group, Icon: Group, run: () => onEditGroup(ids) });
    const placement = ids.length === selection.length && ids.every(id => selection.includes(id)) ? compositionActions : undefined;
    const action = (label: string, Icon: ClipMenuAction["Icon"], run: () => void,
      availability: NleStudioCompositionActionsProjection["compound"] | undefined): ClipMenuAction => ({
      label, Icon, run, disabled: availability?.available !== true,
      hint: availability === undefined ? t("timeline.clip.checkingRelations") : availability.available ? undefined : availability.diagnostic,
    });
    if (ids.some(id => sceneItems.get(id)?.kind === "present")) {
      actions.push(action(t("timeline.clip.createCompound"), Layers, () => onCompound(ids), placement?.compound));
    }
    if (single?.nestedComposition !== undefined) {
      const nested = placement?.nested?.item === single.id ? placement.nested : undefined;
      actions.push(
        { label: t("timeline.clip.enterCompound"), Icon: LogIn, run: () => onEnterComposition(single.id) },
        action(t("timeline.clip.makeUnique"), Copy, () => onCompoundUnique(single.id), nested?.makeUnique),
        action(t("timeline.clip.explodeCompound"), Ungroup, () => onCompoundExplode(single.id), nested?.explode),
      );
    }
    return actions;
  };
  useLayoutEffect(() => () => cancelTrim.current(), [scene.composition, editVersion, tool, present]);
  useEffect(() => camera.subscribeZoom(() => cancelTrim.current()), [camera]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!present || event.metaKey || event.ctrlKey || event.altKey || isNleShortcutBlocked(event)) return;
      const next = resolveTimelineToolKey({
        key: event.key, code: event.code, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey,
      });
      if (next) { if (event.key !== "Escape") event.preventDefault(); setTool(next); setCutCursor(undefined); }
    };
    window.addEventListener("keydown", key); return () => window.removeEventListener("keydown", key);
  }, [present]);

  const submitBoundary = (change: BoundaryChange, commit: () => Promise<void>) => {
    setPending(previous => [...previous, change]);
    void commit().finally(() => setPending(previous => previous.filter(value => value !== change)));
  };
  const dragBoundary = (event: React.PointerEvent<HTMLElement>, origin: number, minimum: number, maximum: number,
    items: readonly string[], changeAt: (at: number) => BoundaryChange, commit: (at: number) => Promise<void>,
    project: (at: number) => number = quantize) => {
    const viewport = scroller.current;
    if (viewport === null || maximum < minimum || event.button !== 0 || !event.isPrimary) return;
    cancelTrim.current();
    const element = event.currentTarget;
    const { clientX } = event;
    const scrollLeft = camera.getScrollLeft();
    const livePixels = camera.getPixels();
    event.preventDefault();
    const pendingItems = new Set(pendingTrims.map(trim => trim.item));
    const boundaries = timelineSnapBoundaries(scene, new Set([...items, ...pendingItems]));
    for (const id of pendingItems) {
      const other = sceneItems.get(id);
      if (other === undefined || items.includes(id)) continue;
      const { start, duration } = itemWindow(other, pendingTrims);
      if (start > 0) boundaries.push(start);
      boundaries.push(start + duration);
    }
    const params = { origin, minimum, maximum, pixels: livePixels, snap, playheadFrame: playheadClock.read(), boundaries, project };
    let heldSnap: TimelineSnap | undefined;
    const propose = (next: PointerEvent) => {
      const deltaPx = next.clientX - clientX + camera.getScrollLeft() - scrollLeft;
      const stepped = stepBoundaryDrag(params, deltaPx, next.altKey, heldSnap);
      heldSnap = stepped.heldSnap;
      return stepped.proposal;
    };
    const move = (next: PointerEvent) => {
      const nextEdge = propose(next);
      setDraft(nextEdge === undefined ? undefined : { change: changeAt(nextEdge.position), snapFrame: nextEdge.snapFrame });
    };
    const cleanup = () => {
      cancelTrim.current = () => undefined;
      setDraft(undefined);
    };
    const finish = (next: PointerEvent) => {
      const final = propose(next);
      cleanup();
      if (final === undefined) return;
      submitBoundary(changeAt(final.position), () => commit(final.position));
    };
    cancelTrim.current = trackPointerGesture(element, event.pointerId, { move, release: finish, cancel: cleanup });
  };

  const makeInteractionContext = () => ({
    scene,
    layout: readLiveLayout(),
    selection,
    selectedTransition,
    focusedHandle,
    focusedClipId,
    snap,
    frameGrid,
    snapBoundaries,
    playheadFrame: playheadClock.read(),
    trimRanges,
  });

  const isInsideInteractiveScroller = (el: HTMLDivElement, clientX: number, clientY: number) => {
    const rect = el.getBoundingClientRect();
    const vx = clientX - rect.left;
    const vy = clientY - rect.top;
    if (vx < 0 || vx >= el.clientWidth || vy < 0 || vy >= el.clientHeight) return undefined;
    return { vx, vy };
  };

  const handleContainerPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const coords = isInsideInteractiveScroller(event.currentTarget, event.clientX, event.clientY);
    if (coords === undefined) return;
    if (coords.vx < labelWidth) return;
    const result = resolveTimelinePointerDown({
      viewportX: coords.vx,
      viewportY: coords.vy,
      button: event.button,
      isPrimary: event.isPrimary,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
    }, makeInteractionContext());
    setFocusedHandle(result.nextFocusedHandle);
    setFocusedClipId(result.nextFocusedClipId);
    const { intent: action } = result;
    switch (action.kind) {
      case "noop":
        return;
      case "start-seek":
        seek.start(event, action.anchorFrame);
        return;
      case "select":
        onSelect(action.ids);
        return;
      case "select-transition":
        event.preventDefault();
        onSelectTransition(action.transitionId);
        return;
      case "start-marquee":
        startMarquee(event);
        return;
      case "start-item-drag": {
        const item = sceneItems.get(action.itemId);
        const track = scene.tracks.find(row => row.id === action.trackId);
        if (item !== undefined && track !== undefined) itemGesture.start(event, item, track, action.fromPending);
        return;
      }
      case "start-clip-trim": {
        onSelect(action.nextSelection);
        dragBoundary(event, action.origin, action.minimum, action.maximum, [action.itemId],
          position => ({ kind: "item-edges", edits: [{ item: action.itemId, edge: action.edge, position, at: editTime(position) }] }),
          position => onTrimGesture(action.itemId, action.edge, position));
        return;
      }
      case "start-roll": {
        const rollAt = (position: number): BoundaryChange => ({
          kind: "item-edges",
          edits: [
            { item: action.outgoing, edge: "end", position, at: editTime(position) },
            { item: action.incoming, edge: "start", position, at: editTime(position) },
          ],
        });
        dragBoundary(event, action.origin, action.range.minimum, action.range.maximum,
          [action.outgoing, action.incoming], rollAt, position => onRoll(action.outgoing, action.incoming, position));
        return;
      }
      case "start-transition-resize": {
        const direction = action.edge === "start" ? -1 : 1;
        const boundary = (frames: number) => action.middle + direction * frames / 2;
        const duration = (at: number) => direction * (at - action.middle) * 2;
        const limits = [boundary(action.range.minimum), boundary(action.range.maximum)];
        dragBoundary(event, action.origin, Math.min(...limits), Math.max(...limits), [action.incoming, action.outgoing],
          at => ({ kind: "transition-duration", transition: action.transitionId, duration: duration(at) }),
          at => onTransitionResize(action.transitionId, duration(at)),
          at => boundary(quantize(duration(at))));
        return;
      }
      case "split":
        onSplit(action.items, action.frame);
        return;
      case "enter-composition":
      case "open-clip-menu":
      case "open-track-menu":
      case "nudge-roll":
      case "nudge-transition-duration":
        return;
      default:
        assertNever(action);
    }
  };

  const handleContainerPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const coords = isInsideInteractiveScroller(event.currentTarget, event.clientX, event.clientY);
    if (coords === undefined || coords.vx < labelWidth) {
      if (hoveredHitRef.current !== undefined) {
        hoveredHitRef.current = undefined;
        invalidateCanvasRef.current();
      }
      if (event.currentTarget.title) event.currentTarget.title = "";
      if (cutCursor !== undefined) setCutCursor(undefined);
      if (hoverCursor !== "default") setHoverCursor("default");
      return;
    }
    const ctx = makeInteractionContext();
    const hover = resolveTimelinePointerHover(coords.vx, coords.vy, event.altKey, ctx);
    const prev = hoveredHitRef.current;
    const handleChanged = (prev?.kind === "clip-trim" || prev?.kind === "roll-handle" || prev?.kind === "transition-trim"
      || hover.hit.kind === "clip-trim" || hover.hit.kind === "roll-handle" || hover.hit.kind === "transition-trim")
      && JSON.stringify(prev) !== JSON.stringify(hover.hit);
    hoveredHitRef.current = hover.hit;
    if (handleChanged) invalidateCanvasRef.current();
    const tip = hitTooltipLabel(ctx.layout, hover.hit, {
      rollEdit: t("timeline.transition.rollEdit"),
      resizeSymmetrically: t("timeline.transition.resizeSymmetrically"),
    }) ?? "";
    if (event.currentTarget.title !== tip) event.currentTarget.title = tip;
    if (hover.cursor !== hoverCursor) setHoverCursor(hover.cursor);
    if (hover.cutCursor?.track !== cutCursor?.track || hover.cutCursor?.frame !== cutCursor?.frame) {
      setCutCursor(hover.cutCursor);
    }
  };

  const handleContainerPointerLeave = () => {
    if (hoveredHitRef.current !== undefined) {
      hoveredHitRef.current = undefined;
      invalidateCanvasRef.current();
    }
    if (scroller.current?.title) scroller.current.title = "";
    setCutCursor(undefined);
    setHoverCursor("default");
  };

  const handleContainerDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const coords = isInsideInteractiveScroller(event.currentTarget, event.clientX, event.clientY);
    if (coords === undefined || coords.vx < labelWidth) return;
    const action = resolveTimelineDoubleClick(coords.vx, coords.vy, readLiveLayout());
    if (action.kind === "enter-composition") onEnterComposition(action.itemId);
  };

  const handleContainerContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const coords = isInsideInteractiveScroller(event.currentTarget, event.clientX, event.clientY);
    if (coords === undefined || coords.vx < labelWidth) return;
    const action = resolveTimelineContextMenu({
      viewportX: coords.vx,
      viewportY: coords.vy,
      clientX: event.clientX,
      clientY: event.clientY,
    }, readLiveLayout());
    if (action.kind === "open-clip-menu") {
      event.preventDefault();
      event.stopPropagation();
      const meta = getClipMenuMeta(action.itemId);
      onSelect(meta.menuIds);
      setTrackMenuState(undefined);
      setClipMenuState({ itemId: action.itemId, trackId: action.trackId, anchor: { clientX: action.clientX, clientY: action.clientY } });
    } else if (action.kind === "open-track-menu") {
      event.preventDefault();
      event.stopPropagation();
      setClipMenuState(undefined);
      setTrackMenuState({ trackId: action.trackId, frame: action.frame, anchor: { clientX: action.clientX, clientY: action.clientY } });
    }
  };

  const handleContainerKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if ((event.target as Element | null)?.closest(".nle-track-label button,input,textarea,select,[contenteditable=true]")) return;
    const { intent: action, handled } = resolveTimelineKeyDown({
      key: event.key,
      code: event.code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
    }, makeInteractionContext());
    if (!handled) return;
    event.preventDefault();
    event.stopPropagation();
    switch (action.kind) {
      case "select":
        onSelect(action.ids);
        return;
      case "nudge-roll": {
        const change: BoundaryChange = {
          kind: "item-edges",
          edits: [
            { item: action.outgoing, edge: "end", position: action.position, at: editTime(action.position) },
            { item: action.incoming, edge: "start", position: action.position, at: editTime(action.position) },
          ],
        };
        submitBoundary(change, () => onRoll(action.outgoing, action.incoming, action.position));
        return;
      }
      case "nudge-transition-duration":
        submitBoundary({ kind: "transition-duration", transition: action.transitionId, duration: action.duration },
          () => onTransitionResize(action.transitionId, action.duration));
        return;
      case "noop":
        return;
      default:
        return;
    }
  };

  return <motion.section ref={ref} className="nle-timeline" {...fadeMotion(reduced)} inert={!present}>
    <CompositionTabs tabs={session.timeline.compositions} active={scene.composition} root={session.project.rootComposition} editVersion={editVersion}
      canvas={session.canvas.canvas} busy={!present}
      onSelect={onComposition} onMove={onCompositionMove} onCreate={onCompositionCreate}
      onInsert={onCompositionInsert} onCopy={onCompositionCopy} onRoot={onCompositionRoot} onRemove={onCompositionRemove}/>
    <div className="nle-timeline-toolbar">
      <ToolSelector value={tool} onChange={value => { setTool(value); setCutCursor(undefined); }}/>
      <span className="nle-toolbar-separator" aria-hidden="true"/>
      <IconButton label={t("timeline.undo")} disabled={!canUndo} onClick={onUndo}><Undo2 size={18} strokeWidth={1.6}/></IconButton>
      <IconButton label={t("timeline.redo")} disabled={!canRedo} onClick={onRedo}><Redo2 size={18} strokeWidth={1.6}/></IconButton>
      <span className="nle-toolbar-separator" aria-hidden="true"/>
      {(playing || seek.active) && selection.length > 0
        ? <PlaybackCutButtons playheadClock={playheadClock} scene={scene} selection={selection}
            clipTransitions={timelineLayout.clipTransitions} onSplit={onSplit} onTrim={onTrim}/>
        : <>
          <IconButton label={t("timeline.split")} disabled={!cuts?.split} onClick={splitAtPlayhead}><Scissors size={18} strokeWidth={1.6}/></IconButton>
          <IconButton label={t("timeline.trimStart")} disabled={!cuts?.trimStart} onClick={() => trimAtPlayhead("start")}><PanelLeftClose size={18} strokeWidth={1.6}/></IconButton>
          <IconButton label={t("timeline.trimEnd")} disabled={!cuts?.trimEnd} onClick={() => trimAtPlayhead("end")}><PanelRightClose size={18} strokeWidth={1.6}/></IconButton>
        </>}
      <IconButton label={t("common.delete")} disabled={selected === undefined && selectedTransition === undefined} onClick={onRemove}><Trash2 size={18} strokeWidth={1.6}/></IconButton>
      <AnimatePresence initial={false}>{session.timeline.canReturn && <motion.span {...fadeMotion(reduced)} key="parent"><IconButton label={t("timeline.backToParent")}
        onClick={onReturnComposition}><ArrowLeft size={18} strokeWidth={1.6}/></IconButton></motion.span>}</AnimatePresence>
      <span className="nle-toolbar-space"/>
      <IconButton label={t("timeline.snapping")} className="nle-snap-toggle" aria-pressed={snap} onClick={() => setSnap(value => !value)}><Magnet size={18} strokeWidth={1.6}/></IconButton>
      <IconButton label={frameGrid ? t("timeline.frameSnapOn") : t("timeline.frameSnapOff")} className="nle-snap-toggle" aria-pressed={frameGrid} onClick={() => onFrameGridChange(!frameGrid)}><timelineToolbarIcons.frameSnap size={18} strokeWidth={1.6}/></IconButton>
      <TimelineZoomControls camera={camera} playheadClock={playheadClock}/>
      {exportControl}
    </div>
    <div className="nle-timeline-body" style={{ "--nle-timeline-label-width": `${labelWidth}px` } as React.CSSProperties}>
    <motion.div layoutScroll data-snap={snap} data-frame-grid={frameGrid} className={`nle-timeline-scroll${tool === "cut" ? " cut-mode" : tool === "left" || tool === "right" ? " direction-mode" : ""}`} ref={scroller}
      tabIndex={-1} role="region" aria-label={t("timeline.editorAria")}
      style={{ cursor: hoverCursor === "default" ? undefined : hoverCursor }}
      onPointerDownCapture={event => {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.closest(".library-grid")) focused.blur();
      const rect = event.currentTarget.getBoundingClientRect();
      const inTrackArea = event.clientX - rect.left >= labelWidth;
      if (event.button === 0 && (inTrackArea || (event.target instanceof Element
        && !event.target.closest("button,input,textarea,select,a[href],[contenteditable=true]")))) {
        event.currentTarget.focus({ preventScroll: true });
      }
    }} onPointerDown={handleContainerPointerDown}
      onPointerMove={handleContainerPointerMove}
      onPointerLeave={handleContainerPointerLeave}
      onDoubleClick={handleContainerDoubleClick}
      onContextMenu={handleContainerContextMenu}
      onKeyDown={handleContainerKeyDown}>
      <div className="nle-tracks" data-empty={visibleTracks.length === 0 ? "" : undefined}
        style={{ width: "100%", minWidth: "100%", height: "100%", "--nle-track-padding": `${trackPadding}px`,
          "--nle-timeline-label-width": `${labelWidth}px`, "--nle-timeline-start-padding": `${timelineStartPadding}px` } as React.CSSProperties}>
        <div className="nle-ruler"><div className="nle-ruler-label"/><div className="nle-track-space"/></div>
        <div ref={tracksBodyRef} className="nle-tracks-body">
        <div className="nle-track-top"><div className="nle-track-label empty"/><div className="nle-track-space"/></div>
        <AnimatePresence key={scene.composition} initial={false} mode="popLayout">{visibleTracks.map(track => {
          const TrackIcon = studioIcons[track.role];
          const picture = track.kind === "picture";
          const hasLayout = picture && track.layoutCount > 0;
          const LayoutIcon = hasLayout ? trackLayoutLinkIcons.available : trackLayoutLinkIcons.unavailable;
          const adjustTrack = picture && acceptsNleAdjustTrackRole(track.role);
          const reordering = reorder.position?.trackId === track.id;
          const zoneCount = picture ? zoneCounts.picture : zoneCounts.audio;
          const busName = !picture && track.audioBus !== undefined
            ? (audioBusById.get(track.audioBus) ?? track.audioBus)
            : undefined;
          const audioSettingsLabel = busName !== undefined
            ? `${t("timeline.track.audioSettings")} · ${busName}`
            : t("timeline.track.audioSettings");
          const fade = fadeMotion(reduced);
          return <motion.div {...fade} layout={reduced || reordering || reorder.pending ? false : "position"} layoutDependency={trackLayout}
            transition={{ ...fade.transition, layout: { duration: reduced ? 0 : .22, ease: softEase } }}
            className={`nle-track${rowSize(track) === 36 ? " compact" : ""}${track.locked ? " locked" : ""}`}
            data-track-id={track.id} data-track-kind={track.kind}
            data-reordering={reordering ? "" : undefined} key={track.id} style={{ height: rowSize(track) }}>
          <div className="nle-track-label" data-reorderable={!track.locked && zoneCount > 1}
            data-track-process-drop={!picture ? track.id : undefined}
            data-drop-target={highlightedTrack === track.id || (!picture && drop?.trackProcess === track.id) ? "" : undefined}
            title={track.name ?? t(trackRoleKeys[track.role])}
            onPointerDown={event => reorder.start(event, track)}>
            <span className="nle-track-icons">
              <span className="nle-track-kind"><TrackIcon size={14} strokeWidth={1.75} aria-hidden="true"/></span>
              {picture ? <IconButton className="nle-track-signal"
                label={adjustTrack ? (track.enabled ? t("timeline.track.disableEffects") : t("timeline.track.enableEffects"))
                  : (track.enabled ? t("timeline.track.hidePicture") : t("timeline.track.showPicture"))}
                disabled={track.locked}
                data-slashed={!track.enabled || undefined}
                aria-pressed={!track.enabled} onClick={() => onTrackEnabled(track.id, !track.enabled)}>
                <Eye size={14} strokeWidth={1.75}/>
              </IconButton> : <IconButton className="nle-track-signal"
                label={track.enabled ? t("timeline.track.mute") : t("timeline.track.unmute")}
                data-slashed={!track.enabled || undefined}
                disabled={track.locked}
                aria-pressed={!track.enabled} onClick={() => onTrackEnabled(track.id, !track.enabled)}>
                <Volume2 size={14} strokeWidth={1.75}/>
              </IconButton>}
              {picture ? <IconButton className="nle-track-signal nle-track-layout-link" label={!hasLayout ? t("timeline.track.noLinkableLayout")
                : track.layoutLinked ? t("timeline.track.unlinkLayout") : t("timeline.track.linkLayout")}
                disabled={!hasLayout || track.locked || canvasDragging}
                aria-pressed={hasLayout ? track.layoutLinked : undefined} onClick={() => onTrackLayoutLinked(track.id, !track.layoutLinked)}>
                <LayoutIcon size={14} strokeWidth={1.75}/>
              </IconButton> : <IconButton className="nle-track-settings"
                label={audioSettingsLabel}
                aria-pressed={selectedTrack === track.id} onClick={() => onSelectTrack?.(track.id)}>
                <AudioSettingsIcon size={14} strokeWidth={1.75}/>
              </IconButton>}
              <IconButton label={track.locked ? t("timeline.track.unlock") : t("timeline.track.lock")} className="nle-track-lock"
                aria-pressed={track.locked} onClick={() => onTrackLocked(track.id, !track.locked)}>
                {track.locked ? <Lock size={14} strokeWidth={1.75}/> : <Unlock size={14} strokeWidth={1.75}/>}
              </IconButton>
            </span>
          </div>
          <div className="nle-track-content"/>
        </motion.div>; })}</AnimatePresence>
        <div className="nle-track-space-row"><div className="nle-track-label empty"/><div className="nle-track-space"/></div>
        </div>
        <TimelineCanvas
          scroller={scroller}
          camera={camera}
          playheadClock={playheadClock}
          getLiveLayout={readLiveLayout}
          trackSignature={trackSignature}
          previewSources={session.timeline.previewSources}
          previewTrims={previewTrims}
          generation={session.media.generation}
          editRate={scene.editRate}
          hoveredHitRef={hoveredHitRef}
          invalidateRef={invalidateCanvasRef}
          marqueeBox={marqueeBox}
          insertionTop={insertion}
          guideFrame={guide}
          emptyHint={t("timeline.emptyHint")}
          fileDropHint={fileDrop === undefined ? undefined : {
            frame: fileDrop.frame,
            text: fileDrop.pending ? t("timeline.dropImporting") : t("timeline.dropImport"),
          }}
          renderSegments={renderSegments}
          composition={scene.composition}
          reducedMotion={Boolean(reduced)}
        />
      </div>
    </motion.div>
    <TimelineHorizontalScrollbar camera={camera}/>
    <TimelineVerticalScrollbar camera={camera}/>
    </div>
    {(() => {
      const clipMenuTrack = clipMenuState === undefined ? undefined : scene.tracks.find(row => row.id === clipMenuState.trackId);
      const clipMenuMeta = clipMenuState === undefined ? undefined : getClipMenuMeta(clipMenuState.itemId);
      const clipMenuCuts = clipMenuState !== undefined && selectionSet.has(clipMenuState.itemId) ? cuts : undefined;
      return <ClipMenu
        anchor={clipMenuTrack === undefined || clipMenuMeta === undefined ? undefined : clipMenuState?.anchor}
        onClose={() => setClipMenuState(undefined)}
        readActions={() => clipMenuTrack === undefined || clipMenuMeta === undefined ? [] : clipActions(clipMenuMeta.menuIds, clipMenuTrack)}
        canRippleRemove={clipMenuMeta?.canRippleRemove === true}
        canSplit={clipMenuCuts?.split === true}
        canTrimStart={clipMenuCuts?.trimStart === true}
        canTrimEnd={clipMenuCuts?.trimEnd === true}
        onSplit={splitAtPlayhead}
        onTrimStart={() => trimAtPlayhead("start")}
        onTrimEnd={() => trimAtPlayhead("end")}
        onRemove={onRemove}
        onRippleRemove={() => { if (clipMenuMeta !== undefined) onRippleRemove(clipMenuMeta.rippleItems); }}/>;
    })()}
    <TrackMenu
      anchor={trackMenuState?.anchor}
      onClose={() => setTrackMenuState(undefined)}
      frame={trackMenuState?.frame ?? 0}
      gaps={trackMenuState === undefined ? [] : (timelineLayout.trackById.get(trackMenuState.trackId)?.gaps ?? [])}
      onCloseGap={frames => { if (trackMenuState !== undefined) onCloseGap(trackMenuState.trackId, frames); }}/>
    {placement !== undefined && <TimelinePlacementPreview draft={placement} editRate={scene.editRate} generation={session.media.generation}/>}
    {pendingPlacements !== undefined && pendingPlacements.length > 0 && (
      <PendingPlacementOverlays
        pendingPlacements={pendingPlacements}
        scroller={scroller}
        camera={camera}
        getLiveLayout={readLiveLayout}
        editRate={scene.editRate}
        generation={session.media.generation}
      />
    )}
    {itemGesture.floating.map(item => {
      const authored = sceneItems.get(item.id);
      const bounds = item.pending ? scroller.current?.getBoundingClientRect() : undefined;
      const clipPath = bounds === undefined ? undefined : `inset(${Math.max(0, bounds.top + rulerHeight - item.top)}px ${
        Math.max(0, item.left + item.width - bounds.right)}px ${Math.max(0, item.top + item.height - bounds.bottom)}px ${
        Math.max(0, bounds.left + labelWidth - item.left)}px)`;
      return <div key={item.id} className="nle-floating-preview" aria-hidden="true"
        data-pending-clip-id={item.pending ? item.id : undefined} data-drop-invalid={!item.pending && intent === undefined ? "" : undefined}
        style={{ position: "fixed", left: item.left, top: item.top, width: item.width, height: item.height,
          clipPath, pointerEvents: "none" }}>
        <div className={`nle-clip nle-clip-ghost ${item.role}`} data-clip-presentation={timelineTrackPresentation(item.role)} style={{ inset: 0, height: item.height }}>
          {item.picture !== undefined && <FloatingFilmstrip picture={item.picture}/>}
          <ClipLabel title={item.title} duration={timecode(item.durationFrames, fps)}
            {...(authored === undefined ? {} : { badges: clipBadges(authored) })}/>
        </div>
      </div>;
    })}
  </motion.section>;
}

/**
 * Isolated overlay for in-flight download/placement ghosts.
 * Mounted ONLY while `pendingPlacements.length > 0`, subscribing directly to `TimelineCamera` and vertical scroll
 * so `<Timeline>` stays 0-rerender during zoom/pan while pending ghosts still track the viewport smoothly.
 */
function PendingPlacementOverlays({
  pendingPlacements,
  scroller,
  camera,
  getLiveLayout,
  editRate,
  generation,
}: {
  readonly pendingPlacements: readonly TimelinePlacementDraft[];
  readonly scroller: React.RefObject<HTMLDivElement | null>;
  readonly camera: TimelineCamera;
  readonly getLiveLayout: () => TimelineLayout;
  readonly editRate: NleTimelineScene["editRate"];
  readonly generation: number;
}) {
  const [, setTick] = useState(0);
  useEffect(() => camera.subscribe(() => setTick(t => t + 1)), [camera]);

  const host = scroller.current;
  const bounds = host?.getBoundingClientRect();
  const liveLayout = getLiveLayout();
  const livePixels = camera.getPixels();
  const liveScrollLeft = camera.getScrollLeft();
  const liveScrollTop = camera.getScrollTop();

  return <>
    {pendingPlacements.map((entry, index) => {
      const clipHeight = rowSize(entry) - 6;
      let left = entry.position.left;
      let top = entry.position.top;
      let height = clipHeight;
      if (bounds !== undefined && host !== null) {
        left = bounds.left + timelineOrigin + entry.position.frame * livePixels - liveScrollLeft;
        const target = entry.target;
        if (target !== undefined && "track" in target) {
          const row = liveLayout.trackById.get(target.track);
          if (row !== undefined) {
            top = bounds.top + row.contentTop - liveScrollTop;
            height = row.contentHeight;
          }
        } else if (target !== undefined && "gap" in target) {
          const gapY = insertionLineTopInLayout(liveLayout, target);
          if (gapY !== undefined) {
            top = bounds.top + gapY - liveScrollTop - clipHeight / 2;
          }
        }
      }
      const width = Math.max(8, entry.position.durationFrames * livePixels);
      const clipPath = bounds === undefined ? undefined : `inset(${Math.max(0, bounds.top + rulerHeight - top)}px ${
        Math.max(0, left + width - bounds.right)}px ${Math.max(0, top + height - bounds.bottom)}px ${
        Math.max(0, bounds.left + labelWidth - left)}px)`;
      return <TimelinePlacementPreview
        key={entry.id ?? `pending-${index}`}
        draft={{ ...entry, position: { ...entry.position, left, top, pixels: livePixels } }}
        heightOverride={height}
        clipPath={clipPath}
        editRate={editRate}
        generation={generation}/>;
    })}
  </>;
}

const placementStampLayout = { width: 24, height: 24 } as const;

function PlacementMediaPreview({ source, stamp, height, durationFrames, frameWidth, editRate, generation, viewportLeft, viewportRight }: {
  readonly source: NleStudioTimelinePreview;
  readonly stamp: boolean;
  readonly height: number;
  readonly durationFrames: number;
  readonly frameWidth: number;
  readonly editRate: NleTimelineScene["editRate"];
  readonly generation: number;
  readonly viewportLeft: number;
  readonly viewportRight: number;
}) {
  const { picture, audio } = source;
  const pixelsPerSecond = frameWidth * editRate.numerator / editRate.denominator;
  const pictureSource = useMemo(
    () => picture === undefined ? undefined : previewSourceForPicture(picture, generation),
    [picture, generation],
  );
  const audioSource = useMemo(
    () => audio === undefined ? undefined : previewSourceForAudio(audio, generation),
    [audio, generation],
  );
  const range = picture !== undefined && "range" in picture ? picture.range : undefined;
  const stampAt = useCallback(() => range?.start ?? exactTemporalZero(), [range]);

  const tileRatio = Math.min(2, Math.max(1 / 2, picture?.displayAspectRatio ?? 1));
  const cellWidth = picture === undefined ? 64 : height * tileRatio;
  const from = cellWidth === 0 ? 0 : Math.max(0, Math.floor(viewportLeft / cellWidth) * cellWidth);
  const until = cellWidth === 0 ? 0 : Math.min(durationFrames * frameWidth, Math.ceil(viewportRight / cellWidth) * cellWidth);
  const stripWidth = Math.max(0, until - from);
  const sampler = useMemo(
    () => createClipPictureSampler(source, undefined, editRate, pixelsPerSecond, from),
    [source, editRate, pixelsPerSecond, from],
  );
  const pictureLayout = useMemo(() => ({ width: stripWidth, height }), [stripWidth, height]);

  if (stamp) {
    if (pictureSource === undefined) return null;
    return <span className="nle-clip-stamp" aria-hidden="true">
      <SourceFilmstrip className="nle-clip-filmstrip" active source={pictureSource}
        sourceAt={stampAt} tileRatio={1} layout={placementStampLayout} timed={false} fit="contain" backdrop="none"/>
    </span>;
  }

  if (pictureSource !== undefined) {
    if (!(from < until)) return null;
    return <span className="nle-clip-media" aria-hidden="true" style={{ left: from, width: stripWidth }}>
      <SourceFilmstrip className="nle-clip-filmstrip" active source={pictureSource}
        sourceSecondsAt={sampler.sourceSecondsAt} tileRatio={tileRatio} layout={pictureLayout}
        timed={sampler.range !== undefined || sampler.sourceTime !== undefined}/>
    </span>;
  }

  if (audio !== undefined && audioSource !== undefined && sampler.clock !== undefined && from < until) {
    const duration = mediaSeconds(audio.duration);
    const spans = computeWaveformSpans(sampler.clock, duration, pixelsPerSecond, from, until);
    return <span className="nle-clip-media" aria-hidden="true" style={{ left: from, width: stripWidth }}>
      {spans.map((span, index) => <span key={index} className="nle-clip-media waveform"
        style={{ left: span.leftPx - from, width: span.widthPx }}>
        <SourceWaveform source={audioSource} duration={duration} active
          fromSeconds={span.fromSeconds} toSeconds={span.toSeconds}
          layout={{ width: span.widthPx, height: height * 0.82 }}
          {...(span.sourceAt === undefined ? {} : { sourceAt: span.sourceAt })}/>
      </span>)}
    </span>;
  }

  return null;
}

function TimelinePlacementPreview({ draft, heightOverride, clipPath, editRate, generation }: {
  readonly draft: TimelinePlacementDraft;
  readonly heightOverride?: number | undefined;
  readonly clipPath?: string | undefined;
  readonly editRate: NleTimelineScene["editRate"];
  readonly generation: number;
}) {
  const { left, top, pixels, durationFrames } = draft.position;
  const clipHeight = heightOverride ?? (rowSize(draft) - 6);
  return <div className="nle-floating-preview nle-clip-placement" data-blocked={draft.blocked || undefined}
    data-pending-placement={draft.pending || undefined}
    aria-hidden="true" style={{ left, top, height: clipHeight, width: Math.max(8, durationFrames * pixels), clipPath }}>
    <div className={`nle-clip ${draft.role}`} data-clip-presentation={timelineTrackPresentation(draft.role)} style={{ inset: 0 }}>
      <div className="nle-clip-content">
        {draft.preview !== undefined && <PlacementMediaPreview source={draft.preview}
          stamp={timelineTrackPresentation(draft.role) === "stamp-bar"}
          height={Math.max(1, clipHeight - 2)} durationFrames={durationFrames}
          frameWidth={pixels} editRate={editRate} generation={generation}
          viewportLeft={-left} viewportRight={window.innerWidth - left}/>}
      </div>
      <ClipLabel title={draft.label} duration={timecode(durationFrames, editRate.numerator / editRate.denominator)}/>
      {draft.pending && <LoaderCircle size={12} className="nle-spin nle-clip-placement-spinner" aria-hidden="true"/>}
    </div>
  </div>;
}
