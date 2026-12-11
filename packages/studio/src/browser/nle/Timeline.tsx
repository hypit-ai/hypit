import { createTimelineTimeIndex } from "./timeline-time.js";
import { studioGridPosition, studioFramePosition, studioPointerTimeBase } from "@hypit/nle/session/shared";
import { useNleT, type NleMessageKey } from "./i18n.js";

const trackRoleKeys = {
  picture: "track.picture", audio: "track.audio", component: "track.component",
  text: "track.text", subtitle: "track.subtitle", sticker: "track.sticker", shape: "track.shape",
  filter: "track.filter", effect: "track.effect",
} as const satisfies Record<NleTimelineSceneTrack["role"], NleMessageKey>;
import { acceptsNleAdjustTrackRole, type NleAudioCrossfadeCurve } from "@hypit/nle";
import type { NleTimelineScene, NleTimelineSceneItem, NleTimelineSceneTrack } from "@hypit/nle/surface";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import {
  ArrowLeft, Blend, CircleMinus, CirclePlus, Copy, Eye, EyeOff, Group, Layers, Lock, LogIn, Magnet,
  PanelLeftClose, PanelRightClose, Redo2, Scan, Scissors, Snowflake, Trash2, Undo2, Unlock,
  Ungroup, Volume2,
} from "lucide-react";
import { Fragment, memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import type { NleStudioCompositionActionsProjection, NleStudioOpenProjection,
  NleStudioTimelineCutsProjection, NleStudioTransitionPictureEdgeRoom, NleStudioTransitionPictureRoom } from "@hypit/nle/session/protocol";
import { IconButton } from "./common.js";
import { timecode } from "./timecode.js";
import { studioIcons, timelineBadgeIcons, timelineToolbarIcons, trackAudioSettingsIcon as AudioSettingsIcon, trackLayoutLinkIcons } from "./studio-icons.js";
import { labelWidth, rowHeight, rowSize, rulerHeight, snapTimelineEdges, timelineItemLabel, timelineEndPadding,
  timelineOrigin, timelineSnapBoundaries, timelineStartPadding, timelineTrackPresentation, type TimelineSnap } from "./timelineGeometry.js";
import { ToolSelector, type TimelineTool } from "./ToolSelector.js";
import { useTimelineSeek } from "./useTimelineSeek.js";
import { useTrackReorder } from "./useTrackReorder.js";
import { useItemGesture, type ItemDropContinuation, type ItemDropIntent } from "./useItemGesture.js";
import { TimelineSourcePreview, useTimelineBackgroundPrefetch, useTimelineMedia, type TimelinePreviewTrim } from "./TimelineMedia.js";
import { TimelineRuler } from "./TimelineRuler.js";
import { resolveStudioUrl } from "./api.js";

import { readCompositionActions, readDropDestination, readTimelineCuts } from "./api.js";
import { useTimelineViewport } from "./useTimelineViewport.js";
import { linkedAudioCrossfadeCuts, type MediaDrop, type TimelinePlacementDraft } from "./mediaDrag.js";
import type { NleStudioDropDestination } from "@hypit/nle/session/protocol";
import { CompositionTabs } from "./CompositionTabs.js";
import { TrackMenu } from "./TrackMenu.js";
import { ClipMenu, type ClipMenuAction } from "./ClipMenu.js";
import { directionalSelection, editableSelection, resolveGroupSelection, selectionAtFrame } from "./selection.js";
import { fadeMotion, softEase } from "./motion.js";
import { trackPointerGesture } from "./pointer-gesture.js";
import {
  buildTrackItemIndices,
  computeTimelineTrackBands,
  computeTimelineVirtualWindow,
  findClipsInTimelineRect,
  selectVirtualizedTrackItems,
  selectVirtualizedTransitions,
  type TimelineRect,
} from "./timeline-virtualization.js";
import { useMarqueeSelection } from "./useMarqueeSelection.js";

type TimelinePositionRange = { readonly minimum: number; readonly maximum: number };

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

function CrossfadeCurveVisual({ curve, width }: {
  readonly curve: NleAudioCrossfadeCurve;
  readonly width: number;
}) {
  if (width < 12) return null;
  return <svg className="nle-crossfade-curve" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    {curve === "linear"
      ? <><path d="M 0 2 L 100 98"/><path d="M 0 98 L 100 2"/></>
      : <><path d="M 0 2 Q 50 2 100 98"/><path d="M 0 98 Q 50 2 100 2"/></>}
  </svg>;
}
type PendingTrim = TimelinePreviewTrim & { readonly item: string };
type BoundaryChange =
  | { readonly kind: "item-edges"; readonly edits: readonly PendingTrim[] }
  | { readonly kind: "cut-duration"; readonly cutKind: "transition" | "crossfade"; readonly id: string; readonly duration: number };
type BoundaryDraft = { readonly change: BoundaryChange; readonly snapFrame: number | undefined };
type CutRelationWindow = {
  readonly id: string;
  readonly kind: "transition" | "crossfade";
  readonly enabled: boolean;
  readonly curve?: NleAudioCrossfadeCurve;
  readonly start: number;
  readonly end: number;
  readonly middle: number;
  readonly cut: number;
  readonly outgoing: string;
  readonly incoming: string;
};
type ClipTransitions = { readonly incoming?: CutRelationWindow; readonly outgoing?: CutRelationWindow };
type TransitionRoom = Pick<CutRelationWindow, "incoming" | "outgoing"> & {
  readonly room: NleStudioTransitionPictureRoom[string];
  readonly cut: number;
  readonly outgoingStart: number;
  readonly incomingEnd: number;
};

function heldPictureFrames(half: number, edge: NleStudioTransitionPictureEdgeRoom | undefined, delta: number, direction: 1 | -1) {
  if (edge === undefined) return 0;
  const projected = edge.roll === undefined ? 0
    : Math.max(edge.roll.minimumDeltaFrames, Math.min(edge.roll.maximumDeltaFrames, delta));
  return Math.max(0, Math.min(half, half - edge.movingFrames - direction * projected));
}

function itemWindow(item: NleTimelineSceneItem, pending: readonly PendingTrim[]) {
  let start = item.startFrame, end = start + item.durationFrames;
  for (const trim of pending) if (trim.item === item.id) {
    if (trim.edge === "start" && trim.position < end) start = trim.position;
    if (trim.edge === "end" && trim.position > start) end = trim.position;
  }
  return { start, duration: end - start };
}

function canSplitAt(item: NleTimelineSceneItem, at: number, transitions: ClipTransitions | undefined) {
  const epsilon = 1e-8;
  return item.affordances.split && at > item.startFrame + epsilon && at < item.startFrame + item.durationFrames - epsilon
    && (transitions?.incoming === undefined || at >= transitions.incoming.end - epsilon)
    && (transitions?.outgoing === undefined || at <= transitions.outgoing.start + epsilon);
}

function FloatingFilmstrip({ picture }: { readonly picture: HTMLCanvasElement }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    host.current?.append(picture);
    return () => picture.remove();
  }, [picture]);
  return <span ref={host} aria-hidden="true"/>;
}

function TimelineGuides({ playheadClock, viewport, pixels, guide, seekSnapped, seekActive, fileDrop, onSeekStart }: {
  readonly playheadClock: PlayheadClock;
  readonly viewport: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  readonly pixels: number;
  readonly guide: number | undefined;
  readonly seekSnapped: boolean;
  readonly seekActive: boolean;
  readonly fileDrop: { readonly frame: number; readonly pending: boolean } | undefined;
  readonly onSeekStart: (event: React.PointerEvent<HTMLButtonElement>, frame: number) => void;
}) {
  const t = useNleT();
  const frame = usePlayheadFrame(playheadClock);
  const playheadPosition = timelineStartPadding + frame * pixels;
  const playheadVisible = playheadPosition >= viewport.left && playheadPosition < viewport.left + viewport.width;
  const playheadSnap = guide === frame || seekSnapped ? " adsorbed" : "";
  return <div className="nle-timeline-guides" style={{
    "--nle-playhead-x": `${labelWidth + playheadPosition}px`,
    "--nle-timeline-content-left": `${labelWidth + viewport.left}px`,
  } as React.CSSProperties}>
    {fileDrop !== undefined && <span className="nle-file-drop-hint" role="status" style={{
      left: Math.max(labelWidth + viewport.left + 8, Math.min(
        timelineOrigin + fileDrop.frame * pixels + 10, labelWidth + viewport.left + viewport.width - 172,
      )),
      top: viewport.top + rulerHeight + 8,
    }}>{fileDrop.pending ? t("timeline.dropImporting") : t("timeline.dropImport")}</span>}
    {guide !== undefined && guide !== frame && <div className="nle-snap-line" style={{ left: Math.round(timelineOrigin + guide * pixels - viewport.left) + viewport.left }}/>}
    <div className={`nle-playhead${playheadSnap}`}/>
    <div className={`nle-playhead-control${playheadSnap}`} style={{ visibility: playheadVisible ? undefined : "hidden" }}>
      <button className={seekActive ? "active" : ""} aria-label={t("timeline.playhead")} onPointerDown={event => onSeekStart(event, frame)}/>
    </div>
  </div>;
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

export function Timeline({ playheadClock, playheadTime, frameGrid, onFrameGridChange, session, editVersion, frame, playing, reveal, selection, canvasDragging, onSeek, onSelect, onMove, onTrim, onTrimGesture, onRoll, onSplit, onRemove,
  onItemEnabled, onTrackEnabled, onTrackLocked, onTrackLayoutLinked, onTrackMove, onCloseGap, onRippleRemove, onComposition, onCompositionMove,
  onCompositionCreate, onCompositionInsert, onCompositionCopy, onCompositionRoot, onCompositionRemove, onEnterComposition, onReturnComposition,
  onCompound, onCompoundUnique, onCompoundExplode, onEditGroup,
  canUndo, canRedo, onUndo, onRedo, drop, placement, fileDrop, isSampledMedia, onFreeze,
  selectedTrack, onSelectTrack,
  selectedTransition, onSelectTransition, onTransitionResize,
  selectedCrossfade, onSelectCrossfade, onAddCrossfade, onCrossfadeResize, exportControl, ref }: {
  readonly ref?: Ref<HTMLElement>;
  readonly exportControl?: React.ReactNode;
  readonly selectedTrack?: string | undefined;
  readonly onSelectTrack?: ((track: string) => void) | undefined;
  readonly selectedTransition: string | undefined;
  readonly onSelectTransition: (id: string) => void;
  readonly onTransitionResize: (id: string, durationFrames: number) => Promise<void>;
  readonly selectedCrossfade: string | undefined;
  readonly onSelectCrossfade: (id: string) => void;
  readonly onAddCrossfade: (outgoing: string, incoming: string) => void;
  readonly onCrossfadeResize: (id: string, durationFrames: number) => Promise<void>;
  readonly session: NleStudioOpenProjection;
  readonly editVersion: number;
  readonly drop: MediaDrop | undefined;
  readonly placement: TimelinePlacementDraft | undefined;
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
  readonly selection: readonly string[];
  readonly canvasDragging: boolean;
  readonly onSeek: (frame: number) => void;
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
  const present = useIsPresent();
  const scroller = useRef<HTMLDivElement>(null);
  const { viewport, zoom, minZoom, maxZoom, zoomPosition, interacting, fit, changeZoomPosition, stepZoom, contentWidth: width } = useTimelineViewport(
    scroller, labelWidth, JSON.stringify([session.project.name, session.project.document, scene.composition]),
    scene.editEndFrame,
    fps, { playheadClock, playing, reveal });
  const pixels = zoom / fps;
  const timeViewport = useMemo(() => ({ ...viewport, left: viewport.left - timelineStartPadding }), [viewport]);
  const endFrame = Math.floor((width - timelineEndPadding) / pixels);
  const [snap, setSnap] = useState(true), [tool, setTool] = useState<TimelineTool>("select");
  const [draft, setDraft] = useState<BoundaryDraft>();
  const [pending, setPending] = useState<readonly BoundaryChange[]>([]);
  const pendingTrims = useMemo(() => pending.flatMap(change => change.kind === "item-edges" ? change.edits : []), [pending]);
  const [cutCursor, setCutCursor] = useState<{ readonly track: string; readonly frame: number }>();
  const cancelTrim = useRef<() => void>(() => undefined);
  const snapBoundaries = useMemo(() => timelineSnapBoundaries(scene), [scene]);
  const seekEnd = Math.max(scene.programmeEndFrame, scene.editEndFrame);
  const seek = useTimelineSeek(scroller, pixels, seekEnd, snap ? snapBoundaries : undefined, onSeek, present, scene.editRate, frameGrid);
  const marqueeResolverRef = useRef<(rect: TimelineRect) => readonly string[]>(() => []);
  const { box: marqueeBox, start: startMarquee, cancel: cancelMarquee } = useMarqueeSelection({
    selection, onSelect, disabled: !present,
    targetAttribute: "data-clip-id", exclude: ".nle-clip,.nle-track-label,.nle-ruler,button",
    insetLeft: labelWidth, insetTop: rulerHeight,
    filterSelection: ids => editableSelection(scene, ids),
    resolveTargetsInRect: rect => marqueeResolverRef.current(rect),
    onBlankClick: origin => {
      const raw = Math.max(0, (origin.x - timelineOrigin) / pixels);
      const at = (snap ? snapTimelineEdges([raw], undefined, snapBoundaries, pixels) : undefined)?.frame ?? quantize(raw);
      onSeek(Math.max(0, Math.min(seekEnd, at)));
    },
  });
  useLayoutEffect(() => cancelMarquee, [cancelMarquee, editVersion, pixels, tool, present]);
  const knownTracks = useRef(new Set(scene.tracks.map(track => track.id)));
  const [emptyDestinations, setEmptyDestinations] = useState<ReadonlySet<string>>(() => new Set());
  useLayoutEffect(() => {
    const empty = new Set(scene.tracks.filter(track => track.items.length === 0).map(track => track.id));
    const added = [...empty].filter(id => !knownTracks.current.has(id));
    knownTracks.current = new Set(scene.tracks.map(track => track.id));
    setEmptyDestinations(previous => {
      const next = new Set([...previous].filter(id => empty.has(id)).concat(added));
      return next.size === previous.size && [...next].every(id => previous.has(id)) ? previous : next;
    });
  }, [scene.tracks]);
  const displayedTracks = useMemo(() => scene.tracks.filter(track => track.items.length > 0 || emptyDestinations.has(track.id)),
    [scene.tracks, emptyDestinations]);
  const reorder = useTrackReorder(scroller, displayedTracks, !present, editVersion, onTrackMove);
  const visibleTracks = reorder.ordered;
  const placementTarget = placement?.target;
  const placementGap = placementTarget !== undefined && "gap" in placementTarget ? placementTarget : undefined;
  const shiftedByMedia = useMemo(() => new Set(placement?.shifted), [placement?.shifted]);
  const shift = placement?.position.durationFrames ?? 0;
  const trackLayout = useMemo(() => JSON.stringify(visibleTracks.map(track => [track.id, rowSize(track)])), [visibleTracks]);
  const itemGesture = useItemGesture({ scene, scroller, pixels, frame, playheadTime, snap, frameGrid, busy: !present, editVersion, selection, onSelect, onMove });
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
  const rows = resolvedGap === undefined ? [] : Array.from(scroller.current?.querySelectorAll<HTMLElement>(".nle-track[data-track-id]") ?? [])
    .filter(row => visibleTracks.some(track => track.id === row.dataset.trackId));
  const after = rows.at(-1);
  const trackPadding = Math.max(rowHeight, (viewport.height - rulerHeight - visibleTracks.reduce((height, track) => height + rowSize(track), 0)) / 2);
  const insertion = reorder.position?.top ?? (resolvedGap === undefined ? undefined
    : resolvedGap.before === undefined ? (after === undefined ? rulerHeight + trackPadding : after.offsetTop + after.offsetHeight)
      : rows.find(row => row.dataset.trackId === resolvedGap.before)?.offsetTop);
  const guide = itemDrag?.snapFrame ?? draft?.snapFrame ?? placement?.snapFrame ?? newCut?.frame;
  const previewViewport = useTimelineMedia(session.timeline, visibleTracks, pixels, timeViewport, trackPadding, interacting);
  useTimelineBackgroundPrefetch(session.timeline, visibleTracks, pixels, timeViewport, trackPadding,
    session.media.generation, scene.editRate, !interacting && !playing && present);
  const { previewTrims, durationEdits } = useMemo(() => {
    const edits = new Map<string, PendingTrim[]>();
    for (const trim of [...pendingTrims, ...(draft?.change.kind === "item-edges" ? draft.change.edits : [])]) {
      const list = edits.get(trim.item) ?? [];
      list.push(trim);
      edits.set(trim.item, list);
    }
    const durationEdits = new Map<string, number>();
    for (const change of [...pending, ...(draft === undefined ? [] : [draft.change])]) {
      if (change.kind === "cut-duration") durationEdits.set(`${change.cutKind}:${change.id}`, change.duration);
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
  const { trackTransitions, clipTransitions, trackCrossfadeCuts } = useMemo(() => {
    const trackTransitions = new Map<string, CutRelationWindow[]>();
    const clipTransitions = new Map<string, ClipTransitions>();
    const wider = (current: CutRelationWindow | undefined, candidate: CutRelationWindow) =>
      current === undefined || (candidate.end - candidate.start) > (current.end - current.start) ? candidate : current;
    const registerCut = (
      kind: "transition" | "crossfade",
      id: string,
      enabled: boolean,
      outgoing: string,
      incoming: string,
      durationFrames: number,
      cutFrame: number,
      curve?: NleAudioCrossfadeCurve,
    ) => {
      const left = sceneItems.get(outgoing);
      if (left === undefined) return;
      const leftEdge = previewTrims.get(outgoing)?.findLast(edit => edit.edge === "end");
      const rightEdge = previewTrims.get(incoming)?.findLast(edit => edit.edge === "start");
      const mediaOffset = shiftedByMedia.has(incoming) ? shift : 0;
      const cut = leftEdge?.position === rightEdge?.position ? leftEdge?.position ?? cutFrame : cutFrame;
      const middle = cut + mediaOffset;
      const half = (durationEdits.get(`${kind}:${id}`) ?? durationFrames) / 2;
      const relation: CutRelationWindow = {
        id, kind, enabled, ...(curve === undefined ? {} : { curve }),
        outgoing, incoming, cut, start: middle - half, end: middle + half, middle,
      };
      const windows = trackTransitions.get(left.track) ?? [];
      windows.push(relation);
      trackTransitions.set(left.track, windows);
      clipTransitions.set(outgoing, { ...clipTransitions.get(outgoing), outgoing: wider(clipTransitions.get(outgoing)?.outgoing, relation) });
      clipTransitions.set(incoming, { ...clipTransitions.get(incoming), incoming: wider(clipTransitions.get(incoming)?.incoming, relation) });
    };
    for (const { id, enabled, outgoing, incoming, durationFrames, cutFrame } of scene.transitions) {
      registerCut("transition", id, enabled, outgoing, incoming, durationFrames, cutFrame);
    }
    for (const { id, enabled, outgoing, incoming, durationFrames, cutFrame, curve } of scene.crossfades) {
      registerCut("crossfade", id, enabled, outgoing, incoming, durationFrames, cutFrame, curve);
    }
    const trackCrossfadeCuts = new Map<string, NleTimelineScene["crossfadeCuts"][number][]>();
    for (const cut of scene.crossfadeCuts) {
      const list = trackCrossfadeCuts.get(cut.track) ?? [];
      list.push(cut);
      trackCrossfadeCuts.set(cut.track, list);
    }
    return { trackTransitions, clipTransitions, trackCrossfadeCuts };
  }, [sceneItems, scene.transitions, scene.crossfades, scene.crossfadeCuts, shift, shiftedByMedia, previewTrims, durationEdits]);
  const linkedPairPreviewByTrack = useMemo(() => {
    const byTrack = new Map<string, { readonly track: string; readonly frame: number; readonly outgoing: string; readonly incoming: string }[]>();
    if (newCut === undefined) return byTrack;
    for (const cut of linkedAudioCrossfadeCuts(scene, newCut)) {
      const list = byTrack.get(cut.track) ?? [];
      list.push(cut);
      byTrack.set(cut.track, list);
    }
    return byTrack;
  }, [scene, newCut]);
  const selectionSet = useMemo(() => new Set(selection), [selection]);
  const selected = useMemo(() => {
    for (const track of scene.tracks) for (const item of track.items) {
      if (selectionSet.has(item.id)) return item;
    }
    return undefined;
  }, [scene.tracks, selectionSet]);
  const { zoneCounts, audioBusById, trackGaps } = useMemo(() => {
    let picture = 0;
    let audio = 0;
    const trackGaps = new Map<string, readonly { readonly start: number; readonly end: number }[]>();
    for (const track of visibleTracks) {
      if (track.kind === "picture") picture += 1;
      else audio += 1;
      const intervals = [...track.items].sort((left, right) => left.startFrame - right.startFrame);
      let end = 0;
      const gaps: { readonly start: number; readonly end: number }[] = [];
      for (const item of intervals) {
        if (end < item.startFrame) gaps.push({ start: end, end: item.startFrame });
        end = Math.max(end, item.startFrame + item.durationFrames);
      }
      trackGaps.set(track.id, gaps);
    }
    const audioBusById = new Map(scene.audioBuses.map(bus => [bus.id, bus.name] as const));
    return { zoneCounts: { picture, audio }, audioBusById, trackGaps };
  }, [visibleTracks, scene.audioBuses]);
  const indexedTracks = useMemo(() => buildTrackItemIndices(visibleTracks), [visibleTracks]);
  const trackBands = useMemo(() => computeTimelineTrackBands(visibleTracks, trackPadding), [visibleTracks, trackPadding]);
  const virtualWindow = useMemo(() => computeTimelineVirtualWindow(timeViewport, interacting), [timeViewport, interacting]);
  marqueeResolverRef.current = (rect: TimelineRect) => findClipsInTimelineRect(
    visibleTracks,
    indexedTracks,
    trackBands.list,
    rect,
    {
      pixels,
      resolveWindow: item => {
        const edits = previewTrims.get(item.id);
        const unshifted = itemWindow(item, edits ?? []);
        return shiftedByMedia.has(item.id) ? { ...unshifted, start: unshifted.start + shift } : unshifted;
      },
    },
  );
  const { pinnedClipIds, pinnedTransitionIds } = useMemo(() => {
    const clips = new Set<string>(selectionSet);
    for (const id of itemGesture.moving) clips.add(id);
    for (const id of itemGesture.pendingItems.keys()) clips.add(id);
    for (const id of previewTrims.keys()) clips.add(id);
    if (drop?.item !== undefined) clips.add(drop.item);

    const transitions = new Set<string>();
    if (selectedTransition !== undefined) transitions.add(selectedTransition);
    if (selectedCrossfade !== undefined) transitions.add(selectedCrossfade);
    if (transitionDrop?.transition !== undefined) transitions.add(transitionDrop.transition);
    for (const key of durationEdits.keys()) {
      const sep = key.indexOf(":");
      transitions.add(sep >= 0 ? key.slice(sep + 1) : key);
    }
    for (const relation of [...scene.transitions, ...scene.crossfades]) {
      if (transitions.has(relation.id)) {
        clips.add(relation.outgoing);
        clips.add(relation.incoming);
      } else if (
        selectionSet.has(relation.outgoing)
        || selectionSet.has(relation.incoming)
        || previewTrims.has(relation.outgoing)
        || previewTrims.has(relation.incoming)
      ) {
        transitions.add(relation.id);
      }
    }
    return { pinnedClipIds: clips, pinnedTransitionIds: transitions };
  }, [selectionSet, itemGesture.moving, itemGesture.pendingItems, previewTrims, drop?.item,
    selectedTransition, selectedCrossfade, transitionDrop?.transition, durationEdits, scene.transitions, scene.crossfades]);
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
    if (track.kind === "audio" && !track.locked) {
      const onTrack = ids.filter(id => sceneItems.get(id)?.track === track.id);
      if (onTrack.length === 2) {
        const groupedMates = new Set([
          ...onTrack,
          ...scene.groups.filter(group => group.items.some(id => onTrack.includes(id))).flatMap(group => group.items),
        ]);
        if (ids.every(id => groupedMates.has(id))) {
          const cut = scene.crossfadeCuts.find(candidate =>
            (candidate.outgoing === onTrack[0] && candidate.incoming === onTrack[1])
            || (candidate.outgoing === onTrack[1] && candidate.incoming === onTrack[0]));
          if (cut !== undefined) {
            actions.push({
              label: t("timeline.clip.addCrossfade"),
              Icon: Blend,
              run: () => onAddCrossfade(cut.outgoing, cut.incoming),
            });
          }
        }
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
  useLayoutEffect(() => () => cancelTrim.current(), [pixels, scene.composition, editVersion, tool, present]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!present || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey
        || (event.target as Element | null)?.closest("input,textarea,select,[contenteditable=true],[role=menu],[role=dialog]")) return;
      const next: TimelineTool | undefined = event.code === "KeyA" || event.key === "Escape" ? "select" : event.code === "KeyB" ? "cut" : event.code === "BracketLeft" ? "left" : event.code === "BracketRight" ? "right" : undefined;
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
    const scrollLeft = viewport.scrollLeft;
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
    const clamp = (value: number) => Math.max(minimum, Math.min(maximum, project(value)));
    let heldSnap: TimelineSnap | undefined;
    const proposal = (next: PointerEvent) => {
      const delta = (next.clientX - clientX + viewport.scrollLeft - scrollLeft) / pixels;
      const raw = origin + delta;
      const at = clamp(raw);
      const advances = (candidate: number) => (candidate - origin) * delta > 0;

      heldSnap = snap && !next.altKey ? snapTimelineEdges([raw], frame, boundaries, pixels, {
        held: heldSnap,
        allows: value => value.frame >= minimum && value.frame <= maximum && advances(value.frame),
      }) : undefined;
      const resolved = heldSnap?.frame ?? at;
      if (!advances(resolved)) return;
      return { position: resolved, snapFrame: heldSnap?.frame };
    };
    const move = (next: PointerEvent) => {
      const nextEdge = proposal(next);
      setDraft(nextEdge === undefined ? undefined : { change: changeAt(nextEdge.position), snapFrame: nextEdge.snapFrame });
    };
    const cleanup = () => {
      cancelTrim.current = () => undefined;
      setDraft(undefined);
    };
    const finish = (next: PointerEvent) => {
      const final = proposal(next);
      cleanup();
      if (final === undefined) return;
      submitBoundary(changeAt(final.position), () => commit(final.position));
    };
    cancelTrim.current = trackPointerGesture(element, event.pointerId, { move, release: finish, cancel: cleanup });
  };
  const frameInClip = (event: React.PointerEvent<HTMLElement>, item: NleTimelineSceneItem) => {
    const raw = item.startFrame + (event.clientX - event.currentTarget.getBoundingClientRect().left) / pixels;
    return (snap && !event.altKey ? snapTimelineEdges([raw], frame, snapBoundaries, pixels) : undefined)?.frame ?? quantize(raw);
  };
  const begin = (event: React.PointerEvent<HTMLElement>, item: NleTimelineSceneItem, mode: "move" | TrimEdge, track: NleTimelineSceneTrack) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const localFrame = frameInClip(event, item);
    if (tool === "cut") {
      if (!track.locked && canSplitAt(item, localFrame, clipTransitions.get(item.id))) onSplit([item.id], localFrame);
      return;
    }
    if (tool === "left" || tool === "right") { onSelect(directionalSelection(scene, localFrame, tool)); return; }
    if (mode === "move") { itemGesture.start(event, item, track); return; }
    const range = trimRanges[item.id]?.[mode];
    if (track.locked || range === undefined) return;
    onSelect(event.metaKey || event.ctrlKey ? [...new Set([...selection, item.id])] : [item.id]);
    const { start, duration } = itemWindow(item, pendingTrims);
    const end = start + duration;
    const minimum = mode === "end" ? Math.max(range.minimum, start + fps / studioPointerTimeBase) : range.minimum;
    const maximum = mode === "start" ? Math.min(range.maximum, end - fps / studioPointerTimeBase) : range.maximum;
    dragBoundary(event, mode === "start" ? start : end, minimum, maximum, [item.id],
      position => ({ kind: "item-edges", edits: [{ item: item.id, edge: mode, position, at: editTime(position) }] }),
      position => onTrimGesture(item.id, mode, position));
  };

  const resizeCutRelation = (event: React.PointerEvent<HTMLButtonElement>, edge: TrimEdge, window: CutRelationWindow,
    range: TimelinePositionRange) => {
    const direction = edge === "start" ? -1 : 1;
    const boundary = (frames: number) => window.middle + direction * frames / 2;
    const duration = (at: number) => direction * (at - window.middle) * 2;
    const limits = [boundary(range.minimum), boundary(range.maximum)];
    dragBoundary(event, window[edge], Math.min(...limits), Math.max(...limits), [window.incoming, window.outgoing],
      at => ({ kind: "cut-duration", cutKind: window.kind, id: window.id, duration: duration(at) }),
      at => window.kind === "transition"
        ? onTransitionResize(window.id, duration(at))
        : onCrossfadeResize(window.id, duration(at)),
      at => boundary(quantize(duration(at))));
  };
  const selectedCutTrackLocked = (() => {
    const outgoing = selectedTransition !== undefined
      ? scene.transitions.find(value => value.id === selectedTransition)?.outgoing
      : selectedCrossfade !== undefined
        ? scene.crossfades.find(value => value.id === selectedCrossfade)?.outgoing
        : undefined;
    const left = outgoing === undefined ? undefined : sceneItems.get(outgoing);
    return left === undefined ? false : scene.tracks.find(track => track.id === left.track)?.locked === true;
  })();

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
      {playing && selection.length > 0
        ? <PlaybackCutButtons playheadClock={playheadClock} scene={scene} selection={selection}
            clipTransitions={clipTransitions} onSplit={onSplit} onTrim={onTrim}/>
        : <>
          <IconButton label={t("timeline.split")} disabled={!cuts?.split} onClick={splitAtPlayhead}><Scissors size={18} strokeWidth={1.6}/></IconButton>
          <IconButton label={t("timeline.trimStart")} disabled={!cuts?.trimStart} onClick={() => trimAtPlayhead("start")}><PanelLeftClose size={18} strokeWidth={1.6}/></IconButton>
          <IconButton label={t("timeline.trimEnd")} disabled={!cuts?.trimEnd} onClick={() => trimAtPlayhead("end")}><PanelRightClose size={18} strokeWidth={1.6}/></IconButton>
        </>}
      <IconButton label={t("common.delete")} disabled={selectedCutTrackLocked || (selected === undefined && selectedTransition === undefined && selectedCrossfade === undefined)} onClick={onRemove}><Trash2 size={18} strokeWidth={1.6}/></IconButton>
      <AnimatePresence initial={false}>{session.timeline.canReturn && <motion.span {...fadeMotion(reduced)} key="parent"><IconButton label={t("timeline.backToParent")}
        onClick={onReturnComposition}><ArrowLeft size={18} strokeWidth={1.6}/></IconButton></motion.span>}</AnimatePresence>
      <span className="nle-toolbar-space"/>
      <IconButton label={t("timeline.snapping")} className="nle-snap-toggle" aria-pressed={snap} onClick={() => setSnap(value => !value)}><Magnet size={18} strokeWidth={1.6}/></IconButton>
      <IconButton label={frameGrid ? t("timeline.frameSnapOn") : t("timeline.frameSnapOff")} className="nle-snap-toggle" aria-pressed={frameGrid} onClick={() => onFrameGridChange(!frameGrid)}><timelineToolbarIcons.frameSnap size={18} strokeWidth={1.6}/></IconButton>
      <IconButton label={t("timeline.fit")} onClick={fit}><Scan size={18} strokeWidth={1.6}/></IconButton>
      <div className="nle-zoom">
        <IconButton label={t("timeline.zoomOut")} disabled={zoom <= minZoom} onClick={() => stepZoom(-1, playheadClock.read())}><CircleMinus size={18} strokeWidth={1.6}/></IconButton>
        <div className="nle-zoom-slider">
          <span className="nle-zoom-rail" aria-hidden="true" style={{ "--fill": `${zoomPosition * 100}%` } as React.CSSProperties}/>
          <input type="range" aria-label={t("timeline.zoom")} min="0" max="100" step="any" value={zoomPosition * 100}
            onChange={event => changeZoomPosition(Number(event.target.value) / 100, playheadClock.read())}/>
        </div>
        <IconButton label={t("timeline.zoomIn")} disabled={zoom >= maxZoom} onClick={() => stepZoom(1, playheadClock.read())}><CirclePlus size={18} strokeWidth={1.6}/></IconButton>
      </div>
      {exportControl}
    </div>
    <motion.div layoutScroll data-frame-pixels={pixels} data-snap={snap} data-frame-grid={frameGrid} className={`nle-timeline-scroll${tool === "cut" ? " cut-mode" : tool === "left" || tool === "right" ? " direction-mode" : ""}`} ref={scroller}
      tabIndex={-1} role="region" aria-label={t("timeline.editorAria")}
      onPointerDownCapture={event => {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.closest(".library-grid")) focused.blur();
      if (event.button === 0 && event.target instanceof Element
        && !event.target.closest("button,input,textarea,select,a[href],[contenteditable=true]")) {
        event.currentTarget.focus({ preventScroll: true });
      }
    }} onPointerDown={event => {
      if (tool === "select") startMarquee(event);
      else if ((tool === "left" || tool === "right") && !(event.target as Element).closest(".nle-clip,.nle-track-label,.nle-ruler,button")) {
        const bounds = event.currentTarget.getBoundingClientRect(); onSelect(directionalSelection(scene, Math.max(0, quantize((event.clientX - bounds.left - timelineOrigin + event.currentTarget.scrollLeft) / pixels)), tool));
      }
    }} onPointerLeave={() => setCutCursor(undefined)}>
      <div className="nle-tracks" style={{ width: timelineOrigin + width, minHeight: "100%", "--nle-track-padding": `${trackPadding}px`,
        "--nle-timeline-label-width": `${labelWidth}px`, "--nle-timeline-start-padding": `${timelineStartPadding}px` } as React.CSSProperties}>
        <TimelineRuler width={width} viewportLeft={timeViewport.left} viewportWidth={timeViewport.width} endFrame={endFrame}
          pixels={pixels} fps={fps} playheadClock={playheadClock} onSeek={seek.start}/>
        <div className="nle-track-top"><div className="nle-track-label empty"/><div className="nle-track-space" style={{ width }}/></div>
        <AnimatePresence initial={false} mode="popLayout">{visibleTracks.map((track, trackIndex) => {
          const TrackIcon = studioIcons[track.role];
          const clipStripHeight = Math.max(1, rowSize(track) - (trackIndex === 0 ? 10 : 9));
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
          const gaps = trackGaps.get(track.id) ?? [];
          const band = trackBands.byId.get(track.id);
          const trackVerticallyVisible = band === undefined || (band.bottom > virtualWindow.top && band.top < virtualWindow.bottom);
          const indexedTrack = indexedTracks.get(track.id);
          const mountedItems = indexedTrack === undefined ? [] : selectVirtualizedTrackItems(indexedTrack, {
            trackVerticallyVisible,
            viewLeftPx: virtualWindow.left,
            viewRightPx: virtualWindow.right,
            pixels,
            pinnedClipIds,
            shiftFrames: shift,
            shiftedByMedia,
          });
          const mountedTransitions = selectVirtualizedTransitions(trackTransitions.get(track.id) ?? [], {
            trackVerticallyVisible,
            viewLeftPx: virtualWindow.left,
            viewRightPx: virtualWindow.right,
            pixels,
            pinnedTransitionIds,
          });
          const fade = fadeMotion(reduced);
          return <motion.div {...fade} layout={reduced || reordering || reorder.pending ? false : "position"} layoutDependency={trackLayout}
            transition={{ ...fade.transition, layout: { duration: reduced ? 0 : .22, ease: softEase } }}
            className={`nle-track${rowSize(track) === 36 ? " compact" : ""}${track.locked ? " locked" : ""}`}
            data-track-id={track.id} data-track-kind={track.kind}
            data-reordering={reordering ? "" : undefined} key={track.id} style={{ height: rowSize(track) }}>
          <TrackMenu disabled={track.locked} pixels={pixels} gaps={gaps}
            onCloseGap={frames => onCloseGap(track.id, frames)}>
          <div className="nle-track-label" data-reorderable={!track.locked && zoneCount > 1}
            data-track-process-drop={!picture ? track.id : undefined}
            data-drop-target={!picture && drop?.trackProcess === track.id ? "" : undefined}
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
          <div className="nle-track-content" data-drop-target={highlightedTrack === track.id ? "" : undefined} style={{ width }}>
            {mountedItems.map(item => {
              const edits = previewTrims.get(item.id);
              const unshifted = itemWindow(item, edits ?? []);
              const current = shiftedByMedia.has(item.id) ? { ...unshifted, start: unshifted.start + shift } : unshifted;
              const clipLeft = current.start * pixels;
              const span = current.duration * pixels;
              const clipWidth = Math.max(8, span);
              const selected = selectionSet.has(item.id), moving = itemGesture.moving.has(item.id);
              const trim = trimRanges[item.id];
              const transitions = clipTransitions.get(item.id);
              const clipStyle = { left: clipLeft, width: clipWidth,
                ...(transitions?.incoming === undefined ? {} : {
                  "--nle-transition-leading": `${Math.max(0, transitions.incoming.middle * pixels - clipLeft)}px`,
                  "--nle-transition-title-start": `${Math.max(0, transitions.incoming.end * pixels - clipLeft)}px`,
                }),
                ...(transitions?.outgoing === undefined ? {} : {
                  "--nle-transition-trailing": `${Math.max(0, clipLeft + clipWidth - transitions.outgoing.middle * pixels)}px`,
                  "--nle-transition-title-end": `${Math.max(0, clipLeft + clipWidth - transitions.outgoing.start * pixels)}px`,
                }) };
              const label = timelineItemLabel(item, track.role);
              const duration = timecode(current.duration, fps);
              const badges = clipBadges(item);
              const previewSource = session.timeline.previewSources[item.id];
              const previewActive = edits !== undefined || previewViewport.active.has(item.id);
              const meta = getClipMenuMeta(item.id);
              const menuIds = meta.menuIds;
              const rippleItems = meta.rippleItems;
              const menuCuts = selected ? cuts : undefined;
              return <Fragment key={item.id}><ClipMenu disabled={track.locked}
                readActions={() => clipActions(menuIds, track)}
                canRippleRemove={meta.canRippleRemove === true}
                canSplit={menuCuts?.split === true} canTrimStart={menuCuts?.trimStart === true} canTrimEnd={menuCuts?.trimEnd === true}
                onSelect={() => onSelect(menuIds)} onSplit={splitAtPlayhead}
                onTrimStart={() => trimAtPlayhead("start")} onTrimEnd={() => trimAtPlayhead("end")}
                onRemove={onRemove} onRippleRemove={() => onRippleRemove(rippleItems)}
                >
                <div data-timeline-object={item.id}
                  data-clip-id={item.id} data-source={item.source} data-clip-presentation={timelineTrackPresentation(track.role)}
                  data-item-enabled={item.enabled}
                  data-drop-target={drop?.item === item.id ? "" : undefined}
                  data-transition-endpoint={transitions === undefined ? undefined : ""}
                  data-pending-move={itemGesture.pendingItems.has(item.id) ? "" : undefined}
                  role="button" tabIndex={0}
                  aria-label={label} aria-pressed={selected}
                  aria-description={[
                    ...(item.enabled ? [] : [t("timeline.clip.disabled")]), ...badges.map(badge => t(timelineBadgeIcons[badge].labelKey)), t("timeline.clip.duration", { duration }),
                  ].join(", ")}
                  title={track.role === "audio" ? label : undefined}
                  className={`nle-clip ${track.role}${selected ? " selected" : ""}${moving ? " drag-origin" : ""}`}
                  style={clipStyle}
                  onPointerDown={event => begin(event, item, "move", track)}
                  onDoubleClick={() => { if (item.nestedComposition !== undefined) onEnterComposition(item.id); }}
                  onKeyDown={event => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    onSelect(editableSelection(scene, [item.id]));
                  }}
                  onPointerMove={event => {
                    if (tool !== "cut" || track.locked) return;
                    const at = frameInClip(event, item);
                    setCutCursor(canSplitAt(item, at, transitions) ? { track: track.id, frame: at } : undefined);
                  }} onPointerLeave={() => setCutCursor(undefined)}>
                <div className="nle-clip-content">
                  {previewSource !== undefined && (previewActive || previewViewport.retained.has(item.id)) && <TimelineSourcePreview source={previewSource}
                    stamp={timelineTrackPresentation(track.role) === "stamp-bar"}
                    stripHeight={clipStripHeight}
                    generation={session.media.generation} authored={item} window={current} trims={edits}
                    frameWidth={pixels} editRate={scene.editRate} viewport={previewViewport} active={previewActive}
                    visible={edits !== undefined || previewViewport.visible.has(item.id)} interacting={interacting}/>}
                </div>
                <ClipLabel title={label} duration={duration} badges={badges}/>
                <div className={`nle-cut-line${tool === "cut" && cutCursor?.track === track.id && cutCursor.frame >= item.startFrame && cutCursor.frame <= item.startFrame + item.durationFrames ? " visible" : ""}`} style={{ left: ((cutCursor?.frame ?? item.startFrame) - item.startFrame) * pixels }}/>
            </div></ClipMenu>
              {selected && !moving && (trim?.start || trim?.end) &&
                <div className="nle-clip-trims" data-narrow={span < 8 ? "" : undefined} style={{ left: clipLeft, width: span }}>
                  {trim.start && <div className="nle-trim start" aria-label={t("timeline.trimStart")} onPointerDown={event => begin(event, item, "start", track)}/>}
                  {trim.end && <div className="nle-trim end" aria-label={t("timeline.trimEnd")} onPointerDown={event => begin(event, item, "end", track)}/>}
                </div>}
              </Fragment>; })}
            {mountedTransitions.map(window => {
              const { id, kind, enabled, curve, start, end, middle, cut, outgoing, incoming } = window;
              const isCrossfade = kind === "crossfade";
              const transitionWidth = (end - start) * pixels;
              const title = isCrossfade
                ? t("timeline.crossfade.default")
                : (session.timeline.transitionTitles[id] ?? t("timeline.transition.default"));
              const duration = timecode(end - start, fps);
              const label = `${title} / ${duration}`;
              const selected = isCrossfade ? selectedCrossfade === id : selectedTransition === id;
              const exactRollRange = session.timeline.rollRanges[id];
              const rollRange = exactRollRange === undefined ? undefined : timeRange(exactRollRange);
              const exactDurationRange = isCrossfade
                ? session.timeline.crossfadeDurationRanges[id]
                : session.timeline.transitionDurationRanges[id];
              const durationRange = exactDurationRange === undefined ? undefined : timeRange(exactDurationRange);
              const rollEdge = selection.includes(outgoing) ? "end" : selection.includes(incoming) ? "start" : undefined;
              const handlesVisible = tool === "select" && placement === undefined && itemDrag === undefined;
              const endpointsBusy = pendingTrims.some(edit => edit.item === outgoing || edit.item === incoming);
              const rollBlocked = endpointsBusy || pending.some(edit => edit.kind === "cut-duration" && edit.cutKind === kind && edit.id === id);
              const rollAt = (position: number): BoundaryChange => ({ kind: "item-edges", edits: [
                { item: outgoing, edge: "end", position, at: editTime(position) }, { item: incoming, edge: "start", position, at: editTime(position) },
              ] });
              const roll = (position: number) => onRoll(outgoing, incoming, position);
              let leftHold = 0;
              let rightHold = 0;
              if (!isCrossfade) {
                const cached = pictureRoom?.get(id);
                const resolved = cached?.incoming === incoming && cached.outgoing === outgoing ? cached : undefined;
                const left = sceneItems.get(outgoing), right = sceneItems.get(incoming);
                // Roll preserves the outer edges while translating the cut. A move of the clips preserves their source reads.
                const delta = resolved !== undefined && left !== undefined && right !== undefined
                  && Math.abs(resolved.outgoingStart - left.startFrame) < 1e-8
                  && Math.abs(resolved.incomingEnd - right.startFrame - right.durationFrames) < 1e-8
                  ? cut - resolved.cut : 0;
                const half = (end - start) / 2;
                leftHold = heldPictureFrames(half, resolved?.room.incoming, delta, 1);
                rightHold = heldPictureFrames(half, resolved?.room.outgoing, delta, -1);
              }
              const handleSpan = Math.max(12, transitionWidth);
              return <Fragment key={`${kind}:${id}`}><button data-timeline-object={id} type="button"
                data-transition-id={isCrossfade ? undefined : id}
                data-crossfade-id={isCrossfade ? id : undefined}
                data-curve={isCrossfade ? (curve ?? "equal-power") : undefined}
                data-enabled={enabled ? undefined : "false"}
                data-drop-target={!isCrossfade && transitionDrop?.transition === id ? "" : undefined}
                aria-label={label} aria-pressed={selected}
                className={`nle-transition-block${isCrossfade ? " nle-crossfade-block" : ""}${selected ? " selected" : ""}`}
                style={{ left: start * pixels, width: transitionWidth }} title={label}
                onPointerDown={event => event.stopPropagation()}
                onClick={() => isCrossfade ? onSelectCrossfade(id) : onSelectTransition(id)}>
                {isCrossfade
                  ? <CrossfadeCurveVisual curve={curve ?? "equal-power"} width={transitionWidth}/>
                  : <>
                    {leftHold > 0 && <span className="nle-transition-hold start" style={{ width: leftHold * pixels }} aria-hidden="true"/>}
                    {rightHold > 0 && <span className="nle-transition-hold end" style={{ width: rightHold * pixels }} aria-hidden="true"/>}
                  </>}
                <span className="nle-transition-divider" aria-hidden="true"/>
                <ClipLabel title={title} duration={duration}/>
              </button>
                {handlesVisible && !selected && rollEdge !== undefined && rollRange !== undefined &&
                  <button type="button" className={`nle-trim ${rollEdge} nle-roll-handle`}
                    style={{ left: middle * pixels - (rollEdge === "end" ? 8 : 0) }}
                    aria-label={t("timeline.transition.rollEdit")} title={t("timeline.transition.rollEdit")} aria-disabled={rollBlocked}
                    onPointerDown={event => {
                      if (event.button !== 0) return;
                      event.stopPropagation();
                      if (!rollBlocked) dragBoundary(event, middle, rollRange.minimum, rollRange.maximum,
                        [outgoing, incoming], rollAt, roll);
                    }}
                    onClick={event => event.stopPropagation()}
                    onKeyDown={event => {
                      const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
                      if (step === 0) return;
                      event.preventDefault();
                      event.stopPropagation();
                      const next = step < 0 ? Math.ceil(middle) - 1 : Math.floor(middle) + 1;
                      if (!rollBlocked && next >= rollRange.minimum && next <= rollRange.maximum) submitBoundary(rollAt(next), () => roll(next));
                    }}/>}
                {handlesVisible && selected && durationRange !== undefined &&
                  (durationRange.maximum > durationRange.minimum || Math.abs(end - start - durationRange.minimum) > 1e-8) &&
                  <div className="nle-transition-trims" style={{ left: middle * pixels - handleSpan / 2, width: handleSpan }}>
                    {(["start", "end"] as const).map(edge => <button key={edge} type="button" className={`nle-trim ${edge}`}
                      aria-label={isCrossfade
                        ? (edge === "start" ? t("timeline.crossfade.dragLeft") : t("timeline.crossfade.dragRight"))
                        : (edge === "start" ? t("timeline.transition.dragLeft") : t("timeline.transition.dragRight"))}
                      title={isCrossfade ? t("timeline.crossfade.resizeSymmetrically") : t("timeline.transition.resizeSymmetrically")}
                      aria-disabled={endpointsBusy}
                      onPointerDown={event => {
                        if (event.button !== 0) return;
                        event.stopPropagation();
                        if (!endpointsBusy) resizeCutRelation(event, edge, window, durationRange);
                      }}
                      onClick={event => event.stopPropagation()}
                      onKeyDown={event => {
                        const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
                        if (step === 0) return;
                        event.preventDefault();
                        event.stopPropagation();
                        const direction = edge === "start" ? -step : step;
                        const current = end - start;
                        const next = direction < 0 ? Math.ceil(current - 1e-8) - 1 : Math.floor(current + 1e-8) + 1;
                        if (!endpointsBusy && next >= durationRange.minimum && next <= durationRange.maximum) {
                          submitBoundary({ kind: "cut-duration", cutKind: kind, id, duration: next },
                            () => isCrossfade ? onCrossfadeResize(id, next) : onTransitionResize(id, next));
                        }
                      }}/>)}
                  </div>}
              </Fragment>;
            })}
            {!picture && !track.locked && tool === "select" && placement === undefined && itemDrag === undefined
              && (trackCrossfadeCuts.get(track.id) ?? []).map(cut => {
                if (selectionSet.has(cut.outgoing) || selectionSet.has(cut.incoming)) return null;
                return <button key={`cf-cut:${cut.outgoing}:${cut.incoming}`} type="button"
                  className="nle-crossfade-cut-hit"
                  style={{ left: cut.frame * pixels }}
                  aria-label={t("timeline.crossfade.add")}
                  title={t("timeline.crossfade.add")}
                  onPointerDown={event => event.stopPropagation()}
                  onClick={event => { event.stopPropagation(); onAddCrossfade(cut.outgoing, cut.incoming); }}>
                  <span className="nle-crossfade-cut-pill" aria-hidden="true">
                    <svg width={12} height={12} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round">
                      <path d="M 1.5 2.5 Q 6 2.5 10.5 9.5"/>
                      <path d="M 1.5 9.5 Q 6 2.5 10.5 2.5"/>
                    </svg>
                  </span>
                </button>;
              })}
            {!picture && (linkedPairPreviewByTrack.get(track.id) ?? []).map(cut =>
              <span key={`cf-pair:${cut.outgoing}:${cut.incoming}`} className="nle-crossfade-pair-preview"
                style={{ left: cut.frame * pixels }} aria-hidden="true"/>)}
          </div>
        </TrackMenu></motion.div>; })}</AnimatePresence>
        <div className="nle-track-space-row"><div className="nle-track-label empty"/><div className="nle-track-space" style={{ width }}/></div>
        <div className={`nle-timeline-empty${visibleTracks.length || fileDrop !== undefined ? "" : " visible"}`} style={{ left: timelineOrigin, width, height: trackPadding }}>{t("timeline.emptyHint")}</div>
        {marqueeBox && <div className="nle-marquee" style={marqueeBox} aria-hidden="true"/>}
        <AnimatePresence initial={false}>{insertion !== undefined && <motion.div {...fadeMotion(reduced)}
          className="nle-track-insertion" style={{ top: insertion }} />}</AnimatePresence>
        <TimelineGuides playheadClock={playheadClock} viewport={viewport} pixels={pixels} guide={guide}
          seekSnapped={seek.snapped} seekActive={seek.active} fileDrop={fileDrop} onSeekStart={seek.start}/>
      </div>
    </motion.div>
    {placement !== undefined && <TimelinePlacementPreview draft={placement} editRate={scene.editRate} generation={session.media.generation}/>}
    {itemGesture.floating.map(item => {
      const authored = sceneItems.get(item.id);
      const entry = item.pending ? authored : undefined;
      const track = entry === undefined ? undefined : scene.tracks.find(row => row.id === entry.track);
      const canDrag = tool === "select" && entry !== undefined && track !== undefined;
      const bounds = item.pending ? scroller.current?.getBoundingClientRect() : undefined;
      const clipPath = bounds === undefined ? undefined : `inset(${Math.max(0, bounds.top + rulerHeight - item.top)}px ${
        Math.max(0, item.left + item.width - bounds.right)}px ${Math.max(0, item.top + item.height - bounds.bottom)}px ${
        Math.max(0, bounds.left + labelWidth - item.left)}px)`;
      return <div key={item.id} className="nle-floating-preview" aria-hidden="true"
        data-pending-clip-id={item.pending ? item.id : undefined} data-drop-invalid={!item.pending && intent === undefined ? "" : undefined}
        onPointerDown={canDrag ? event => itemGesture.start(event, entry, track) : undefined}
        style={{ position: "fixed", left: item.left, top: item.top, width: item.width, height: item.height,
          clipPath, pointerEvents: canDrag ? "auto" : "none", cursor: canDrag ? "grab" : undefined }}>
        <div className={`nle-clip nle-clip-ghost ${item.role}`} data-clip-presentation={timelineTrackPresentation(item.role)} style={{ inset: 0, height: item.height }}>
          {item.picture !== undefined && <FloatingFilmstrip picture={item.picture}/>}
          <ClipLabel title={item.title} duration={timecode(item.durationFrames, fps)}
            {...(authored === undefined ? {} : { badges: clipBadges(authored) })}/>
        </div>
      </div>;
    })}
  </motion.section>;
}

function TimelinePlacementPreview({ draft, editRate, generation }: {
  readonly draft: TimelinePlacementDraft;
  readonly editRate: NleTimelineScene["editRate"];
  readonly generation: number;
}) {
  const { left, top, pixels, frame, durationFrames } = draft.position;
  const origin = frame * pixels - left;
  return <div className="nle-floating-preview nle-clip-placement" data-blocked={draft.blocked || undefined}
    aria-hidden="true" style={{ left, top, height: rowSize(draft) - 6, width: Math.max(8, durationFrames * pixels) }}>
    <div className={`nle-clip ${draft.role}`} data-clip-presentation={timelineTrackPresentation(draft.role)} style={{ inset: 0 }}>
      <div className="nle-clip-content">
        {draft.preview !== undefined && <TimelineSourcePreview source={draft.preview}
          stamp={timelineTrackPresentation(draft.role) === "stamp-bar"}
          generation={generation} authored={{ startFrame: frame, durationFrames }} window={{ start: frame, duration: durationFrames }}
          frameWidth={pixels} editRate={editRate} viewport={{ left: origin, right: origin + window.innerWidth }} active/>}
      </div>
      <ClipLabel title={draft.label} duration={timecode(durationFrames, editRate.numerator / editRate.denominator)}/>
    </div>
  </div>;
}
