import { ContextMenu } from "@base-ui/react/context-menu";
import type {
  NleStudioCompositionActionsProjection,
  NleStudioOpenProjection,
  NleStudioRenderSegmentsProjection,
  NleStudioTimelineCutsProjection,
} from "@hypit/nle/session/protocol";
import { isTimelineBracketRowKind, type NleTimelineSceneItem, type NleTimelineSceneTrack } from "@hypit/nle/surface";
import {
  canReorderTimelineTrack,
  canSplitAt,
  cutKey,
  layoutTracks,
  selectionAtFrame,
  TIMELINE_END_PADDING,
  TIMELINE_LABEL_WIDTH,
  TIMELINE_ORIGIN,
  TIMELINE_RULER_HEIGHT,
  TIMELINE_START_PADDING,
  timelineEdits,
  timelineRowHeight,
  type ItemDropContinuation,
  type ItemDropIntent,
  type TimelineFocus,
  type TimelineIndex,
  type TimelinePendingSlot,
  type TransitionRoom,
  type TrimEdge,
} from "@hypit/nle/timeline";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  ArrowLeft,
  Blend,
  CircleMinus,
  CirclePlus,
  Copy,
  Eye,
  EyeOff,
  Group,
  Layers,
  Lock,
  LogIn,
  Magnet,
  PanelLeftClose,
  PanelRightClose,
  Redo2,
  Scan,
  Scissors,
  Snowflake,
  Trash2,
  Undo2,
  Unlock,
  Ungroup,
  Volume2,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { useNleClient } from "./api.js";
import { ClipMenu, type ClipMenuAction } from "./ClipMenu.js";
import { IconButton } from "./common.js";
import { CompositionTabs } from "./CompositionTabs.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import { placementDraftToPendingSlot, type MediaDrop, type TimelinePlacementDraft } from "./mediaDrag.js";
import { fadeMotion } from "./motion.js";
import { usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import { resolveGroupSelection } from "./selection.js";
import { isLibraryGridTarget, isNleShortcutBlocked } from "./shortcuts.js";
import {
  studioIcons,
  timelineToolbarIcons,
  trackAudioSettingsIcon as AudioSettingsIcon,
  trackSettingsIcon as TrackSettingsIcon,
} from "./studio-icons.js";
import type { SeekPhase, TimelineContextMenuRequest, TimelineControllerCallbacks, TimelineControllerModel } from "./timeline-controller.js";
import type { TimelineInteraction } from "./timeline-interaction.js";
import { TimelineCanvas, type TimelineCanvasHandle } from "./TimelineCanvas.js";
import { ToolSelector, type TimelineTool } from "./ToolSelector.js";
import { TrackMenu } from "./TrackMenu.js";
import { useGestureOrder } from "./useGestureOrder.js";
import { useTimelineViewport } from "./useTimelineViewport.js";

function trackHeaderMeta(track: NleTimelineSceneTrack): { readonly Icon: typeof studioIcons.picture; readonly titleKey: NleMessageKey } {
  switch (track.kind) {
    case "audio":
      return { Icon: studioIcons.audio, titleKey: "track.audio" };
    case "stack-open":
      return { Icon: studioIcons.stackOpen, titleKey: "track.stack" };
    case "stack-close":
      return { Icon: studioIcons.stackClose, titleKey: "track.stack" };
    case "space-open":
      return { Icon: studioIcons.spaceOpen, titleKey: "track.space" };
    case "space-close":
      return { Icon: studioIcons.spaceClose, titleKey: "track.space" };
    case "camera":
      return { Icon: studioIcons.camera, titleKey: "track.camera" };
    case "signal":
      return { Icon: studioIcons.signal, titleKey: "track.signal" };
    case "rig":
      return { Icon: studioIcons.rig, titleKey: "track.rig" };
    case "picture":
      if (track.items.length > 0 && track.items.every(item => item.kind === "adjust")) {
        return { Icon: studioIcons.effect, titleKey: "track.adjust" };
      }
      return { Icon: studioIcons.picture, titleKey: "track.picture" };
  }
}

const EMPTY_SET: ReadonlySet<string> = new Set();

function PlaybackCutButtons({ playheadClock, selection, index, onSplit, onTrim }: {
  readonly playheadClock: PlayheadClock;
  readonly selection: readonly string[];
  readonly index: TimelineIndex;
  readonly onSplit: (items: readonly string[], frame: number) => void;
  readonly onTrim: (items: readonly string[], edge: TrimEdge, frame: number) => void;
}) {
  const t = useNleT();
  const frame = usePlayheadFrame(playheadClock);
  const edits = useMemo(() => timelineEdits(index, [], undefined, EMPTY_SET, 0), [index]);
  const targets = selectionAtFrame(index, selection, frame);
  const items = targets.map(item => item.id);
  const split = targets.length > 0 && targets.every(item => canSplitAt(item, frame, edits.adjacent(item.id)));
  const trimStart = targets.length > 0 && targets.every(item => item.affordances.trimStart);
  const trimEnd = targets.length > 0 && targets.every(item => item.affordances.trimEnd);
  return <>
    <IconButton label={t("timeline.split")} disabled={!split} onClick={() => onSplit(items, frame)}><Scissors size={18} strokeWidth={1.6}/></IconButton>
    <IconButton label={t("timeline.trimStart")} disabled={!trimStart} onClick={() => onTrim(items, "start", frame)}><PanelLeftClose size={18} strokeWidth={1.6}/></IconButton>
    <IconButton label={t("timeline.trimEnd")} disabled={!trimEnd} onClick={() => onTrim(items, "end", frame)}><PanelRightClose size={18} strokeWidth={1.6}/></IconButton>
  </>;
}

export function Timeline({
  index,
  interaction,
  active,
  playheadClock,
  playheadTime,
  frameGrid,
  onFrameGridChange,
  session,
  editVersion,
  frame,
  playing,
  reveal,
  selection,
  onSeek,
  onSelect,
  onMove,
  onTrim,
  onTrimGesture,
  onRoll,
  onSplit,
  onRemove,
  onItemEnabled,
  onTrackEnabled,
  onTrackLocked,
  onTrackMove,
  onCloseGap,
  onRippleRemove,
  onComposition,
  onCompositionMove,
  onCompositionCreate,
  onCompositionInsert,
  onCompositionCopy,
  onCompositionRoot,
  onCompositionRemove,
  onEnterComposition,
  onReturnComposition,
  onCompound,
  onCompoundUnique,
  onCompoundExplode,
  onEditGroup,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  drop,
  placement,
  pendingSlots: externalPendingSlots,
  renderSegments,
  fileDrop,
  onFreeze,
  selectedTrack,
  onSelectTrack,
  selectedTransition,
  onSelectTransition,
  onTransitionResize,
  selectedCrossfade,
  onSelectCrossfade,
  onAddCrossfade,
  onCrossfadeResize,
  exportControl,
  ref,
}: {
  readonly ref?: Ref<HTMLElement>;
  readonly active: boolean;
  readonly exportControl?: React.ReactNode;
  readonly selectedTrack?: string | undefined;
  readonly onSelectTrack?: ((track: string) => void) | undefined;
  readonly selectedTransition: string | undefined;
  readonly onSelectTransition: (id: string) => void;
  readonly onTransitionResize: (id: string, duration: ExactTemporalValue) => Promise<void>;
  readonly selectedCrossfade: string | undefined;
  readonly onSelectCrossfade: (id: string) => void;
  readonly onAddCrossfade: (outgoing: string, incoming: string) => void;
  readonly onCrossfadeResize: (id: string, duration: ExactTemporalValue) => Promise<void>;
  readonly index: TimelineIndex;
  readonly interaction: TimelineInteraction;
  readonly session: NleStudioOpenProjection;
  readonly editVersion: number;
  readonly drop: MediaDrop | undefined;
  readonly placement: TimelinePlacementDraft | undefined;
  readonly pendingSlots?: readonly TimelinePendingSlot[] | undefined;
  readonly renderSegments?: NleStudioRenderSegmentsProjection | undefined;
  readonly fileDrop: { readonly frame: number; readonly pending: boolean } | undefined;
  readonly onFreeze: (item: string, position: number) => void;
  readonly onCompositionCreate: (name: string, canvas: { width: number; height: number }) => void;
  readonly onCompositionInsert: (id: string) => void;
  readonly onCompositionCopy: (id: string) => void;
  readonly onCompositionRoot: (id: string) => void;
  readonly onCompositionRemove: (id: string) => void;
  readonly onRippleRemove: (items: readonly NleTimelineSceneItem[]) => void;
  readonly onCloseGap: (track: string, positions: readonly ExactTemporalValue[]) => void;
  readonly onCompoundUnique: (item: string) => void;
  readonly onCompoundExplode: (item: string) => void;
  readonly playheadClock: PlayheadClock;
  readonly playheadTime: ExactTemporalValue;
  readonly frameGrid: boolean;
  readonly onFrameGridChange: (value: boolean) => void;
  readonly frame: number;
  readonly playing: boolean;
  readonly reveal: { readonly frame: number } | undefined;
  readonly selection: readonly string[];
  readonly onSeek: (frame: number, phase: SeekPhase) => void;
  readonly onSelect: (ids: readonly string[]) => void;
  readonly onMove: (intent: ItemDropIntent, continuation?: ItemDropContinuation) => Promise<void>;
  readonly onTrim: (items: readonly string[], edge: "start" | "end", position: number) => void;
  readonly onTrimGesture: (item: string, edge: TrimEdge, at: ExactTemporalValue) => Promise<void>;
  readonly onRoll: (left: string, right: string, at: ExactTemporalValue) => Promise<void>;
  readonly onSplit: (items: readonly string[], position: number) => void;
  readonly onRemove: () => void;
  readonly onItemEnabled: (item: string, enabled: boolean) => void;
  readonly onTrackEnabled: (track: string, enabled: boolean) => void;
  readonly onTrackLocked: (track: string, locked: boolean) => void;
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
  const client = useNleClient();
  const scene = session.timeline.scene;
  const fps = scene.editRate.numerator / scene.editRate.denominator;
  const { items: sceneItems, audioBusById, time } = index;
  const reduced = useReducedMotion();

  const scroller = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<TimelineCanvasHandle>(null);
  const menuAnchorRef = useRef<HTMLSpanElement>(null);
  const trackNodesRef = useRef(new Map<string, HTMLDivElement>());
  const reorderedTracksRef = useRef<readonly string[]>([]);

  const {
    viewportHeight,
    zoom,
    minZoom,
    maxZoom,
    zoomPosition,
    interacting,
    fit,
    changeZoomPosition,
    stepZoom,
    contentWidth: width,
    naturalContentWidth: naturalWidth,
  } = useTimelineViewport(
    scroller,
    TIMELINE_LABEL_WIDTH,
    JSON.stringify([session.project.name, session.project.document, scene.composition]),
    scene.editEndFrame,
    fps,
    { playheadClock, playing, reveal },
  );

  const pixels = zoom / fps;
  const endFrame = Math.floor((width - TIMELINE_END_PADDING) / pixels);
  const seekEnd = Math.max(scene.programmeEndFrame, scene.editEndFrame);

  const [snap, setSnap] = useState(true);
  const [tool, setTool] = useState<TimelineTool>("select");
  const [seekActive, setSeekActive] = useState(false);
  const [menu, setMenu] = useState<TimelineContextMenuRequest>();
  const [focusLabel, setFocusLabel] = useState<string>();
  const [hoveredContainer, setHoveredContainer] = useState<string>();

  useLayoutEffect(() => interaction.cancel, [
    interaction, pixels, frameGrid, tool, active, scene.composition, scene.editRate.numerator, scene.editRate.denominator,
  ]);
  useLayoutEffect(() => {
    setMenu(undefined);
    setHoveredContainer(undefined);
  }, [scene.composition, active, editVersion]);

  const knownTracks = useRef({ composition: scene.composition, ids: new Set(scene.tracks.map(track => track.id)) });
  const [emptyDestinations, setEmptyDestinations] = useState<ReadonlySet<string>>(() => new Set());
  const [pictureRoom, setPictureRoom] = useState<ReadonlyMap<string, TransitionRoom>>();

  useLayoutEffect(() => {
    const previousTracks = knownTracks.current;
    knownTracks.current = { composition: scene.composition, ids: new Set(scene.tracks.map(track => track.id)) };
    if (previousTracks.composition !== scene.composition) {
      setEmptyDestinations(new Set());
      setPictureRoom(undefined);
      return;
    }
    const empty = new Set(scene.tracks.filter(track => track.items.length === 0).map(track => track.id));
    const added = [...empty].filter(id => !previousTracks.ids.has(id));
    setEmptyDestinations(previous => {
      const next = new Set([...previous].filter(id => empty.has(id)).concat(added));
      return next.size === previous.size && [...next].every(id => previous.has(id)) ? previous : next;
    });
  }, [scene.composition, scene.tracks]);

  const displayedTracks = useMemo(
    () => scene.tracks.filter(track =>
      track.items.length > 0
      || isTimelineBracketRowKind(track.kind)
      || track.kind === "camera"
      || track.kind === "signal"
      || track.kind === "rig"
      || emptyDestinations.has(track.id)
      || track.id === selectedTrack
    ),
    [scene.tracks, emptyDestinations, selectedTrack],
  );
  const bracketSliceEnd = useCallback((list: readonly NleTimelineSceneTrack[], index: number) => {
    const track = list[index];
    if (track === undefined || (track.kind !== "stack-open" && track.kind !== "space-open")) return index;
    const closeKind = track.kind === "stack-open" ? "stack-close" : "space-close";
    for (let i = index + 1; i < list.length; i += 1) {
      if (list[i]!.kind === closeKind && list[i]!.containerId === track.containerId) return i;
    }
    return index;
  }, []);
  const bracketGroupEnd = useCallback((list: readonly NleTimelineSceneTrack[], index: number) => {
    const track = list[index];
    if (track === undefined) return list.length;
    if (track.kind === "audio" || track.kind === "signal" || track.kind === "rig") {
      let last = index;
      for (let i = index + 1; i < list.length; i += 1) {
        if (list[i]!.kind === track.kind) last = i;
      }
      return last + 1;
    }
    if (track.parentContainer !== undefined) {
      for (let i = index + 1; i < list.length; i += 1) {
        const candidate = list[i]!;
        if ((candidate.kind === "stack-close" || candidate.kind === "space-close")
          && candidate.containerId === track.parentContainer) {
          return i;
        }
      }
    }
    let lastPicture = index;
    for (let i = index + 1; i < list.length; i += 1) {
      if (list[i]!.zone === "picture") lastPicture = i;
    }
    return lastPicture + 1;
  }, []);
  const { ordered: visibleTracks, order: trackOrder, submit: submitTrackReorder } = useGestureOrder(
    displayedTracks,
    onTrackMove,
    scene.composition,
    bracketSliceEnd,
    bracketGroupEnd,
  );
  useLayoutEffect(() => () => {
    if (interaction.mode === "reorderingTrack") interaction.cancel();
  }, [interaction, trackOrder]);

  const lockScope = useMemo(
    () => JSON.stringify(visibleTracks.filter(track => track.locked).map(track => track.id)),
    [visibleTracks],
  );
  useLayoutEffect(() => interaction.cancel, [interaction, lockScope]);

  const trackMetrics = useMemo(() => layoutTracks(visibleTracks, viewportHeight), [visibleTracks, viewportHeight]);
  const { padding: trackPadding } = trackMetrics;

  const selectedContainerId = useMemo(() => {
    if (selectedTrack === undefined) return undefined;
    const row = visibleTracks.find(track => track.id === selectedTrack);
    return row?.kind === "stack-open" || row?.kind === "space-open" ? row.containerId : undefined;
  }, [visibleTracks, selectedTrack]);
  const activeContainerId = hoveredContainer ?? selectedContainerId;
  const highlightedRows = useMemo<ReadonlySet<string>>(() => {
    if (activeContainerId === undefined) return EMPTY_SET;
    const openIndex = visibleTracks.findIndex(
      row => (row.kind === "stack-open" || row.kind === "space-open") && row.containerId === activeContainerId,
    );
    if (openIndex < 0) return EMPTY_SET;
    const closeIndex = bracketSliceEnd(visibleTracks, openIndex);
    const set = new Set<string>();
    for (let i = openIndex; i <= closeIndex; i += 1) set.add(visibleTracks[i]!.id);
    return set;
  }, [activeContainerId, bracketSliceEnd, visibleTracks]);

  const zoneStarts = useMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    for (let i = 1; i < visibleTracks.length; i += 1) {
      const prev = visibleTracks[i - 1]!;
      const curr = visibleTracks[i]!;
      if (curr.zone !== prev.zone) set.add(curr.id);
    }
    return set;
  }, [visibleTracks]);

  const bracketCaptions = useMemo<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>();
    for (const track of visibleTracks) {
      if (track.kind === "stack-open") {
        const parts = [track.name ?? t("track.stack")];
        if (track.isolate === true) parts.push(t("track.stack.isolated"));
        if (track.stackProcessCount !== undefined && track.stackProcessCount > 0) {
          parts.push(t("track.stack.processCount", { count: track.stackProcessCount }));
        }
        if (track.hasMask === true) parts.push(t("track.maskBadge"));
        map.set(track.id, parts.join(" · "));
      } else if (track.kind === "space-open") {
        const parts = [track.name ?? t("track.space")];
        if (track.hasMask === true) parts.push(t("track.maskBadge"));
        map.set(track.id, parts.join(" · "));
      }
    }
    return map;
  }, [visibleTracks, t]);

  // Imperatively move dragged track or container-block DOM headers in lockstep with Canvas without React re-renders.
  const applyTrackReorderDom = useCallback((trackIds: readonly string[], offset: number) => {
    const nextSet = new Set(trackIds);
    for (const prevId of reorderedTracksRef.current) {
      if (!nextSet.has(prevId)) {
        const prevNode = trackNodesRef.current.get(prevId);
        if (prevNode) {
          prevNode.style.transform = "";
          prevNode.removeAttribute("data-reordering");
        }
      }
    }
    reorderedTracksRef.current = trackIds;
    for (const trackId of trackIds) {
      const node = trackNodesRef.current.get(trackId);
      if (node) {
        node.style.transform = `translateY(${offset}px)`;
        node.setAttribute("data-reordering", "");
      }
    }
  }, []);

  const programme = session.preview.state === "available" ? session.preview.programme : undefined;
  const pictureProgramme = index.hasPictureTransitions
    && programme?.composition === scene.composition
    && programme.projectRevision === session.status.projectRevision ? programme.document : undefined;
  const readTransitionEndpoints = useEffectEvent(() => ({ transitions: scene.transitions, items: sceneItems }));
  useEffect(() => {
    if (pictureProgramme === undefined) return;
    const endpoints = readTransitionEndpoints();
    const controller = new AbortController();
    void client.readTransitionPictureRoom(pictureProgramme, controller.signal).then(values => {
      if (values === undefined || controller.signal.aborted) return;
      const rooms = new Map<string, TransitionRoom>();
      for (const { id, incoming, outgoing, cutFrame } of endpoints.transitions) {
        const room = values[id];
        const left = endpoints.items.get(outgoing);
        const right = endpoints.items.get(incoming);
        if (room !== undefined && left !== undefined && right !== undefined) {
          rooms.set(id, {
            incoming,
            outgoing,
            room,
            cut: cutFrame,
            outgoingStart: left.startFrame,
            incomingEnd: right.startFrame + right.durationFrames,
          });
        }
      }
      setPictureRoom(rooms);
    }).catch(() => { /* Keep the last resolved stripes while Programme metadata is unavailable. */ });
    return () => controller.abort();
  }, [client, pictureProgramme]);

  const selectionSet = useMemo(() => new Set(selection), [selection]);
  const editTime = (position: number) => time.at(position, frame, playheadTime);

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
    let mounted = true;
    const timer = window.setTimeout(() => {
      void client.readTimelineCuts(JSON.parse(cutIntent)).then(value => {
        if (mounted) setResolvedCuts({ key: cutIntent, target: cutTarget, scene, value });
      }).catch(() => {
        if (mounted) setResolvedCuts(undefined);
      });
    }, 40);
    return () => { mounted = false; window.clearTimeout(timer); };
  }, [client, cutIntent, cutTarget, scene]);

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
    let mounted = true;
    void client.readCompositionActions(JSON.parse(compositionIntent)).then(value => {
      if (mounted) setResolvedCompositionActions({ key: compositionIntent, scene, value });
    }).catch(() => {
      if (mounted) setResolvedCompositionActions(undefined);
    });
    return () => { mounted = false; };
  }, [client, compositionIntent, scene]);

  const compositionActions = resolvedCompositionActions?.key === compositionIntent && resolvedCompositionActions?.scene === scene
    ? resolvedCompositionActions.value : undefined;

  const freezableSet = useMemo(() => new Set(session.timeline.freezableItems), [session.timeline.freezableItems]);

  const getClipMenuMeta = (itemId: string) => {
    const ids = selectionSet.has(itemId) ? selection : [itemId];
    const menuIds = index.editable(ids);
    const rippleItems = menuIds.flatMap(id => {
      const entry = sceneItems.get(id);
      return entry === undefined ? [] : [entry];
    }).sort((left, right) => left.startFrame - right.startFrame);
    const sameSelection = menuIds.length === selection.length && menuIds.every(id => selectionSet.has(id));
    return { menuIds, rippleItems, canRippleRemove: sameSelection && cuts?.rippleRemove === true };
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
    if (single !== undefined && freezableSet.has(single.id)) {
      const freeze = cuts?.freeze?.item === single.id ? cuts.freeze : undefined;
      const hint = playing
        ? t("timeline.clip.freezeChecking")
        : freeze === undefined
          ? t("timeline.clip.freezeChecking")
          : freeze.available ? undefined : freeze.diagnostic;
      actions.push({
        label: t("timeline.clip.freeze"),
        Icon: Snowflake,
        disabled: freeze?.available !== true,
        hint,
        run: () => onFreeze(single.id, frame),
      });
    }
    if (track.kind === "audio" && !track.locked) {
      const onTrack = ids.filter(id => sceneItems.get(id)?.track === track.id);
      if (onTrack.length === 2) {
        const groupedMates = new Set([
          ...onTrack,
          ...onTrack.flatMap(id => index.groups.get(id)?.items ?? []),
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
    const group = resolveGroupSelection(index, ids);
    if (group !== undefined) actions.push({ ...group, Icon: Group, run: () => onEditGroup(ids) });
    const placementAction = ids.length === selection.length && ids.every(id => selection.includes(id)) ? compositionActions : undefined;
    const action = (
      label: string,
      Icon: ClipMenuAction["Icon"],
      run: () => void,
      availability: NleStudioCompositionActionsProjection["compound"] | undefined,
    ): ClipMenuAction => ({
      label,
      Icon,
      run,
      disabled: availability?.available !== true,
      hint: availability === undefined ? t("timeline.clip.checkingRelations") : availability.available ? undefined : availability.diagnostic,
    });
    if (ids.some(id => sceneItems.get(id)?.kind === "present")) {
      actions.push(action(t("timeline.clip.createCompound"), Layers, () => onCompound(ids), placementAction?.compound));
    }
    if (single?.nestedComposition !== undefined) {
      const nested = placementAction?.nested?.item === single.id ? placementAction.nested : undefined;
      actions.push(
        { label: t("timeline.clip.enterCompound"), Icon: LogIn, run: () => onEnterComposition(single.id) },
        action(t("timeline.clip.makeUnique"), Copy, () => onCompoundUnique(single.id), nested?.makeUnique),
        action(t("timeline.clip.explodeCompound"), Ungroup, () => onCompoundExplode(single.id), nested?.explode),
      );
    }
    return actions;
  };

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!active || event.metaKey || event.ctrlKey || event.altKey || isNleShortcutBlocked(event)
        || isLibraryGridTarget(event.target)) return;
      const next: TimelineTool | undefined = event.code === "KeyA" || event.key === "Escape"
        ? "select"
        : event.code === "KeyB"
          ? "cut"
          : event.code === "BracketLeft"
            ? "left"
            : event.code === "BracketRight"
              ? "right"
              : undefined;
      if (next) {
        if (event.key !== "Escape") event.preventDefault();
        setTool(next);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [active]);

  const openMenuAt = useCallback((request: TimelineContextMenuRequest) => {
    const anchor = menuAnchorRef.current;
    if (anchor) {
      anchor.style.left = `${request.clientX}px`;
      anchor.style.top = `${request.clientY}px`;
    }
    setMenu(request);
    if (request.item !== undefined) {
      onSelect(index.editable(selectionSet.has(request.item) ? selection : [request.item]));
    }
  }, [index, onSelect, selection, selectionSet]);

  const menuChange: ContextMenu.Root.Props["onOpenChange"] = (open, details) => {
    if (!open) {
      setMenu(undefined);
      return;
    }
    const resolved = canvasRef.current?.resolveContextMenu(details.event);
    if (!resolved) {
      details.cancel();
      return;
    }
    openMenuAt(resolved);
  };

  const handleFocusChange = useCallback((focus: TimelineFocus | undefined) => {
    if (focus === undefined) {
      setFocusLabel(undefined);
      return;
    }
    if (focus.kind === "playhead") {
      setFocusLabel(t("timeline.playhead"));
      return;
    }
    if (focus.kind === "clip") {
      const item = sceneItems.get(focus.id);
      setFocusLabel(item?.display.title);
      return;
    }
    setFocusLabel(focus.kind === "crossfade" ? t("timeline.crossfade.default") : (session.timeline.transitionTitles[focus.id] ?? t("timeline.transition.default")));
  }, [sceneItems, session.timeline.transitionTitles, t]);

  const unifiedPendingSlots = useMemo<readonly TimelinePendingSlot[]>(() => {
    const list: TimelinePendingSlot[] = [];
    if (placement !== undefined) list.push(placementDraftToPendingSlot("__placement__", placement, "preview"));
    if (externalPendingSlots !== undefined && externalPendingSlots.length > 0) list.push(...externalPendingSlots);
    return list;
  }, [placement, externalPendingSlots]);

  const transitionLabel = t("timeline.transition.default");
  const crossfadeLabel = t("timeline.crossfade.default");

  const controllerModel = useMemo<TimelineControllerModel>(() => ({
    active,
    reduced: !!reduced,
    playing,
    interacting,
    index,
    projection: session.timeline,
    projectRevision: session.status.projectRevision,
    editVersion,
    tracks: visibleTracks,
    selection: selectionSet,
    selectionList: selection,
    selectedTransition,
    selectedCrossfade,
    tool,
    snap,
    frameGrid,
    pixels,
    fps,
    endFrame,
    seekEnd,
    frame,
    playheadTime,
    generation: session.media.generation,
    pictureRoom,
    drop,
    pendingSlots: unifiedPendingSlots,
    renderSegments,
    transitionLabel,
    crossfadeLabel,
    highlightedRows,
    zoneStarts,
    bracketCaptions,
  }), [
    active, reduced, playing, interacting, index, session.timeline, session.status.projectRevision, editVersion,
    visibleTracks, selectionSet, selection, selectedTransition, selectedCrossfade, tool, snap, frameGrid,
    pixels, fps, endFrame, seekEnd, frame, playheadTime, session.media.generation, pictureRoom, drop,
    unifiedPendingSlots, renderSegments, transitionLabel, crossfadeLabel, highlightedRows, zoneStarts, bracketCaptions,
  ]);

  const controllerCallbacks: TimelineControllerCallbacks = {
    onSeek,
    onSeekActiveChange: setSeekActive,
    onSelect,
    onSelectTransition,
    onSelectCrossfade,
    onMove,
    onTrimGesture,
    onRoll,
    onTransitionResize,
    onCrossfadeResize,
    onSplit,
    onTrackReorder: submitTrackReorder,
    onTrackReorderDom: applyTrackReorderDom,
    onEnterComposition,
    onOpenContextMenu: openMenuAt,
    onFocusChange: handleFocusChange,
  };

  const menuTrack = menu && index.tracks.get(menu.track);
  const menuClip = menu?.item && sceneItems.has(menu.item) ? getClipMenuMeta(menu.item) : undefined;
  const selectedCut = selectedTransition !== undefined
    ? index.cuts.get(cutKey("transition", selectedTransition))
    : selectedCrossfade !== undefined
      ? index.cuts.get(cutKey("crossfade", selectedCrossfade))
      : undefined;
  const selectedCutTrackLocked = selectedCut && index.trackOf(selectedCut.source.outgoing)?.locked;
  const hasSelection = index.editable(selection).some(id => sceneItems.get(id)?.affordances.remove === true);

  return <motion.section ref={ref} className="nle-timeline" {...fadeMotion(reduced)} inert={!active}>
    <CompositionTabs
      tabs={session.timeline.compositions}
      active={scene.composition}
      root={session.project.rootComposition}
      editVersion={editVersion}
      canvas={session.canvas.canvas}
      busy={!active}
      onSelect={onComposition}
      onMove={onCompositionMove}
      onCreate={onCompositionCreate}
      onInsert={onCompositionInsert}
      onCopy={onCompositionCopy}
      onRoot={onCompositionRoot}
      onRemove={onCompositionRemove}
    />
    <div className="nle-timeline-toolbar">
      <ToolSelector value={tool} onChange={setTool}/>
      <span className="nle-toolbar-separator" aria-hidden="true"/>
      <IconButton label={t("timeline.undo")} disabled={!canUndo} onClick={onUndo}><Undo2 size={18} strokeWidth={1.6}/></IconButton>
      <IconButton label={t("timeline.redo")} disabled={!canRedo} onClick={onRedo}><Redo2 size={18} strokeWidth={1.6}/></IconButton>
      <span className="nle-toolbar-separator" aria-hidden="true"/>
      {(playing || seekActive) && selection.length > 0
        ? <PlaybackCutButtons playheadClock={playheadClock} selection={selection} index={index} onSplit={onSplit} onTrim={onTrim}/>
        : <>
          <IconButton label={t("timeline.split")} disabled={!cuts?.split} onClick={splitAtPlayhead}><Scissors size={18} strokeWidth={1.6}/></IconButton>
          <IconButton label={t("timeline.trimStart")} disabled={!cuts?.trimStart} onClick={() => trimAtPlayhead("start")}><PanelLeftClose size={18} strokeWidth={1.6}/></IconButton>
          <IconButton label={t("timeline.trimEnd")} disabled={!cuts?.trimEnd} onClick={() => trimAtPlayhead("end")}><PanelRightClose size={18} strokeWidth={1.6}/></IconButton>
        </>}
      <IconButton label={t("common.delete")} disabled={selectedCutTrackLocked || (!hasSelection && selectedTransition === undefined && selectedCrossfade === undefined)} onClick={onRemove}><Trash2 size={18} strokeWidth={1.6}/></IconButton>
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
    <ContextMenu.Root open={menu !== undefined} onOpenChange={menuChange}>
      <ContextMenu.Trigger style={{ display: "contents" }}>
        <div
          className={`nle-timeline-scroll${tool === "cut" ? " cut-mode" : tool === "left" || tool === "right" ? " direction-mode" : ""}`}
          ref={scroller}
          tabIndex={0}
          role="region"
          aria-label={focusLabel ? `${t("timeline.editorAria")}: ${focusLabel}` : t("timeline.editorAria")}
        >
          <div
            className="nle-tracks"
            data-empty={visibleTracks.length === 0 ? "" : undefined}
            style={{
              width: TIMELINE_ORIGIN + naturalWidth,
              minWidth: "100%",
              minHeight: "100%",
              "--nle-track-padding": `${trackPadding}px`,
              "--nle-ruler-height": `${TIMELINE_RULER_HEIGHT}px`,
              "--nle-timeline-label-width": `${TIMELINE_LABEL_WIDTH}px`,
              "--nle-timeline-start-padding": `${TIMELINE_START_PADDING}px`,
            } as React.CSSProperties}
          >
            <div className="nle-ruler"><div className="nle-ruler-label"/><div className="nle-track-space"/></div>
            <div className="nle-track-top"><div className="nle-track-label empty"/><div className="nle-track-space"/></div>
            {visibleTracks.map(track => {
              const { Icon: TrackIcon, titleKey } = trackHeaderMeta(track);
              const isAudio = track.kind === "audio";
              const isBracket = isTimelineBracketRowKind(track.kind);
              const isCloseBracket = track.kind === "stack-close" || track.kind === "space-close";
              const adjustTrack = track.kind === "picture" && track.items.length > 0 && track.items.every(item => item.kind === "adjust");
              const busName = isAudio && track.audioBus !== undefined
                ? (audioBusById.get(track.audioBus) ?? track.audioBus)
                : undefined;
              const trackKindLabel = t(titleKey);
              const isNonStandardTrack = track.kind === "stack-open" || track.kind === "space-open"
                || track.kind === "camera" || track.kind === "signal" || track.kind === "rig";
              const settingsLabel = isCloseBracket
                ? t("timeline.track.bracketEnd")
                : isAudio
                  ? (busName !== undefined ? t("timeline.track.audioSettingsBus", { bus: busName }) : t("timeline.track.audioSettings"))
                  : isNonStandardTrack
                    ? t("timeline.track.settingsFor", { track: trackKindLabel })
                    : t("timeline.track.settings");
              const enableLabel = isCloseBracket
                ? t("timeline.track.bracketEnd")
                : isAudio
                  ? (track.enabled ? t("timeline.track.mute") : t("timeline.track.unmute"))
                  : isNonStandardTrack
                    ? (track.enabled ? t("timeline.track.disable", { track: trackKindLabel }) : t("timeline.track.enable", { track: trackKindLabel }))
                    : adjustTrack
                      ? (track.enabled ? t("timeline.track.disableEffects") : t("timeline.track.enableEffects"))
                      : (track.enabled ? t("timeline.track.hidePicture") : t("timeline.track.showPicture"));
              const refCount = track.referenceCount !== undefined && track.referenceCount > 0 ? track.referenceCount : undefined;
              const trackTitle = refCount === undefined
                ? (track.name ?? trackKindLabel)
                : `${track.name ?? trackKindLabel} · ${t("timeline.track.references", { count: refCount })}`;
              const lockLabel = isCloseBracket
                ? t("timeline.track.bracketEnd")
                : track.lockedByAncestor === true
                  ? t("timeline.track.lockedByAncestor")
                  : track.locked
                    ? t("timeline.track.unlock")
                    : t("timeline.track.lock");
              const isDropTarget = !isCloseBracket && (
                (isAudio && drop?.trackProcess === track.id)
                || (track.kind === "stack-open" && track.isolate === true && drop?.stackProcess === track.id)
              );
              const containerForHover = isBracket ? track.containerId : undefined;
              const height = timelineRowHeight(track);
              return (
                <div
                  key={track.id}
                  ref={node => {
                    if (node) trackNodesRef.current.set(track.id, node);
                    else trackNodesRef.current.delete(track.id);
                  }}
                  className={`nle-track${height === 36 ? " compact" : ""}${track.locked ? " locked" : ""}`}
                  data-track-id={track.id}
                  data-track-kind={track.kind}
                  data-bracket-row={isBracket ? "" : undefined}
                  data-bracket-close={isCloseBracket ? "" : undefined}
                  data-locked-by-ancestor={track.lockedByAncestor === true ? "" : undefined}
                  data-zone-start={zoneStarts.has(track.id) ? track.zone : undefined}
                  data-container-highlight={highlightedRows.has(track.id) ? "" : undefined}
                  style={{ height }}
                >
                  <div
                    className="nle-track-label"
                    data-reorderable={canReorderTimelineTrack(trackMetrics, track)}
                    data-drop-target={isDropTarget ? "" : undefined}
                    title={trackTitle}
                    onPointerEnter={containerForHover === undefined ? undefined : () => setHoveredContainer(containerForHover)}
                    onPointerLeave={containerForHover === undefined ? undefined : () => setHoveredContainer(prev => (prev === containerForHover ? undefined : prev))}
                  >
                    <span className="nle-track-icons">
                      <span className="nle-track-kind">
                        <TrackIcon size={14} strokeWidth={1.75} aria-hidden="true"/>
                        {refCount !== undefined && (
                          <span className="nle-track-ref-count" aria-label={t("timeline.track.references", { count: refCount })}>
                            {refCount}
                          </span>
                        )}
                      </span>
                      <IconButton
                        className="nle-track-signal"
                        label={enableLabel}
                        disabled={isCloseBracket || track.locked}
                        data-slashed={!isCloseBracket && (!track.enabled || track.disabledByAncestor === true) ? "" : undefined}
                        aria-pressed={!isCloseBracket ? !track.enabled : undefined}
                        onClick={() => { if (!isCloseBracket) onTrackEnabled(track.id, !track.enabled); }}
                      >
                        {isAudio ? <Volume2 size={14} strokeWidth={1.75}/> : <Eye size={14} strokeWidth={1.75}/>}
                      </IconButton>
                      <IconButton
                        className="nle-track-settings"
                        label={settingsLabel}
                        disabled={isCloseBracket}
                        aria-pressed={!isCloseBracket && selectedTrack === track.id}
                        onClick={() => { if (!isCloseBracket) onSelectTrack?.(track.id); }}
                      >
                        {isAudio ? <AudioSettingsIcon size={14} strokeWidth={1.75}/> : <TrackSettingsIcon size={14} strokeWidth={1.75}/>}
                      </IconButton>
                      <IconButton
                        label={lockLabel}
                        className="nle-track-lock"
                        disabled={isCloseBracket || track.lockedByAncestor === true}
                        aria-pressed={!isCloseBracket && track.locked}
                        onClick={() => { if (!isCloseBracket && track.lockedByAncestor !== true) onTrackLocked(track.id, !track.locked); }}
                      >
                        {track.locked ? <Lock size={14} strokeWidth={1.75}/> : <Unlock size={14} strokeWidth={1.75}/>}
                      </IconButton>
                    </span>
                  </div>
                  <div className="nle-track-content"/>
                </div>
              );
            })}
            <div className="nle-track-space-row"><div className="nle-track-label empty"/><div className="nle-track-space"/></div>
            {active && <TimelineCanvas
              ref={canvasRef}
              key={scene.composition}
              clock={playheadClock}
              interaction={interaction}
              model={controllerModel}
              callbacks={controllerCallbacks}
              emptyHint={t("timeline.emptyHint")}
              emptyVisible={visibleTracks.length === 0 && fileDrop === undefined}
            />}
            {fileDrop !== undefined && <span className="nle-file-drop-hint" role="status" style={{
              left: TIMELINE_ORIGIN + fileDrop.frame * pixels + 10,
              top: TIMELINE_RULER_HEIGHT + 8,
            }}>{fileDrop.pending ? t("timeline.dropImporting") : t("timeline.dropImport")}</span>}
          </div>
        </div>
      </ContextMenu.Trigger>
      <span ref={menuAnchorRef} className="nle-menu-anchor" aria-hidden="true"/>
      {menu && menuTrack && <ContextMenu.Portal>
        <ContextMenu.Positioner anchor={menuAnchorRef} className="dropdown-positioner" sideOffset={4} collisionPadding={12}>
          <ContextMenu.Popup
            finalFocus={() => scroller.current}
            className="dropdown-content dropdown-menu"
            data-dropdown-content=""
            onPointerDown={event => event.stopPropagation()}
          >
            {menuClip ? <ClipMenu
              readActions={() => clipActions(menuClip.menuIds, menuTrack)}
              canRippleRemove={menuClip.canRippleRemove}
              canSplit={cuts?.split === true}
              canTrimStart={cuts?.trimStart === true}
              canTrimEnd={cuts?.trimEnd === true}
              onSplit={splitAtPlayhead}
              onTrimStart={() => trimAtPlayhead("start")}
              onTrimEnd={() => trimAtPlayhead("end")}
              onRemove={onRemove}
              onRippleRemove={() => onRippleRemove(menuClip.rippleItems)}
            />
            : <TrackMenu at={menu.at} gaps={session.timeline.closableGaps[menu.track] ?? []} onCloseGap={positions => onCloseGap(menu.track, positions)}/>}
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>}
    </ContextMenu.Root>
  </motion.section>;
}
