import { addExactTemporalValues, subtractExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { studioGridPosition, studioPositionTime, studioFramePosition } from "@hypit/nle/session/shared";
import { createTimelineTimeIndex } from "./timeline-time.js";
import { trackPointerGesture } from "./pointer-gesture.js";
import { startEdgeAutoScroll } from "./edge-auto-scroll.js";
import { nleLinkedItems } from "@hypit/nle";
import type { NleTimelineScene, NleTimelineSceneItem, NleTimelineSceneTrack } from "@hypit/nle/surface";
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { TimelineCamera } from "./timeline-camera.js";
import type { NleStudioTimelineDrop } from "@hypit/nle/session/protocol";
import { labelWidth, rulerHeight, timelineOrigin, snapTimelineEdges, timelineFrameAt, timelineItemLabel, timelineSnapBoundaries, timelineSnapPixels,
  timelineSnapReleasePixels, type TimelineSnap } from "./timelineGeometry.js";
import { locateDropInLayout, type TimelineLayout } from "./timeline-layout.js";
import { resolveNearestZoneGap, resolveTimelineDropTarget, scrollTrackIntoView, trackHasRoom, type ResolvedTimelineDropTarget } from "./mediaDrag.js";

export type ItemDropIntent = Pick<NleStudioTimelineDrop, "anchor" | "items" | "delta" | "alignment" | "target">;
export type ItemDropContinuation = { readonly start: ExactTemporalValue; readonly followAnchorTrack: boolean };

type FloatingItem = {
  readonly start: ExactTemporalValue;
  readonly id: string;
  readonly title: string;
  readonly role: NleTimelineSceneTrack["role"];
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly startFrame: number;
  readonly durationFrames: number;
  readonly pending?: boolean;
  readonly picture?: HTMLCanvasElement;
};

type SubmittedMove = {
  readonly floating: readonly FloatingItem[];
  readonly pixels: number;
  readonly scrollTop: number;
};

export type ItemGestureState = {
  readonly ids: readonly string[];
  readonly floating: readonly FloatingItem[];
  readonly snapFrame?: number;
  readonly intent?: ItemDropIntent;
};

function cloneCanvasPicture(source: HTMLCanvasElement): HTMLCanvasElement | undefined {
  if (source.width === 0 || source.height === 0) return;
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  canvas.getContext("2d")?.drawImage(source, 0, 0);
  canvas.style.cssText = source.style.cssText;
  return canvas;
}

function copyFilmstripFromTimelineCanvas(viewport: HTMLElement, clip: DOMRect): HTMLCanvasElement | undefined {
  const source = viewport.querySelector<HTMLCanvasElement>("canvas.nle-timeline-canvas");
  if (source === null || source.width === 0 || source.height === 0) return;
  const sourceRect = source.getBoundingClientRect();
  if (sourceRect.width === 0 || sourceRect.height === 0) return;
  const dprX = source.width / sourceRect.width;
  const dprY = source.height / sourceRect.height;
  const sx = Math.max(0, Math.round((clip.left + 1 - sourceRect.left) * dprX));
  const sy = Math.max(0, Math.round((clip.top + 1 - sourceRect.top) * dprY));
  const sw = Math.min(source.width - sx, Math.round(Math.max(0, clip.width - 2) * dprX));
  const sh = Math.min(source.height - sy, Math.round(Math.max(0, clip.height - 2) * dprY));
  if (sw <= 0 || sh <= 0) return;
  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  canvas.getContext("2d")?.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
  Object.assign(canvas.style, {
    position: "absolute",
    left: "0px",
    top: "0px",
    width: `${sw / dprX}px`,
    height: `${sh / dprY}px`,
  });
  return canvas;
}

type NeighborSnap = { alignment: NonNullable<ItemDropIntent["alignment"]>; frame: number; delta: number };

function snapNeighbor(moving: readonly NleTimelineSceneItem[], stationary: readonly NleTimelineSceneItem[],
  raw: number, minimum: number, pixels: number, held: NeighborSnap | undefined) {
  if (held !== undefined && Math.abs(held.delta - raw) * pixels <= timelineSnapReleasePixels) return held;
  let nearest: NeighborSnap | undefined;
  for (const item of moving) for (const neighbor of stationary) for (const edge of ["start", "end"] as const) {
    const origin = edge === "start" ? item.startFrame : item.startFrame + item.durationFrames;
    const frame = edge === "start" ? neighbor.startFrame + neighbor.durationFrames : neighbor.startFrame;
    const delta = frame - origin;
    if (delta < minimum || Math.abs(delta - raw) * pixels > timelineSnapPixels) continue;
    if (!nearest || Math.abs(delta - raw) < Math.abs(nearest.delta - raw)) {
      nearest = { alignment: { item: item.id, edge, neighbor: neighbor.id }, frame, delta };
    }
  }
  return nearest;
}

const emptyPendingItems = new Map<string, FloatingItem>();
const emptyMoving = new Set<string>();
const emptyFloating: readonly FloatingItem[] = [];

/** Session-local pointer feedback. The operation resolves destinations after release. */
export function useItemGesture({ scene, scroller, getLayout, camera, frame, playheadTime, snap, frameGrid, busy, editVersion, selection, onSelect, onMove }: {
  readonly scene: NleTimelineScene;
  readonly scroller: RefObject<HTMLDivElement | null>;
  readonly getLayout: () => TimelineLayout;
  readonly camera: TimelineCamera;
  readonly frame: number;
  readonly playheadTime: ExactTemporalValue;
  readonly snap: boolean;
  readonly frameGrid: boolean;
  readonly busy: boolean;
  readonly editVersion: number;
  readonly selection: readonly string[];
  readonly onSelect: (ids: readonly string[]) => void;
  readonly onMove: (intent: ItemDropIntent, continuation?: ItemDropContinuation) => Promise<void>;
}) {
  const [gesture, setGesture] = useState<ItemGestureState>();
  const [submitted, setSubmitted] = useState<readonly SubmittedMove[]>([]);
  const [, setPendingCameraTick] = useState(0);
  const cancel = useRef<() => void>(() => undefined);
  useLayoutEffect(() => () => cancel.current(), [scene.composition, busy, editVersion]);

  // Only while an in-flight submitted move ghost is displayed, track live TimelineCamera/vertical scroll changes.
  useEffect(() => {
    if (submitted.length === 0) return;
    const bump = () => setPendingCameraTick(tick => tick + 1);
    const unsubCamera = camera.subscribe(bump);
    const host = scroller.current;
    host?.addEventListener("scroll", bump, { passive: true });
    return () => {
      unsubCamera();
      host?.removeEventListener("scroll", bump);
    };
  }, [submitted.length, camera, scroller]);

  const viewport = scroller.current;
  const pendingItems = submitted.length === 0 || viewport === null
    ? emptyPendingItems
    : (() => {
      const map = new Map<string, FloatingItem>();
      const bounds = viewport.getBoundingClientRect();
      const livePixels = camera.getPixels();
      const liveScrollLeft = camera.getScrollLeft();
      const authoredItems = new Set(scene.tracks.flatMap(track => track.items.map(item => item.id)));
      for (const move of submitted) for (const item of move.floating) {
        if (!authoredItems.has(item.id)) continue;
        map.set(item.id, { ...item, pending: true,
          left: bounds.left + timelineOrigin + item.startFrame * livePixels - liveScrollLeft,
          top: item.top + move.scrollTop - viewport.scrollTop, width: Math.max(8, item.width * livePixels / move.pixels) });
      }
      return map;
    })();

  const start = (event: PointerEvent<HTMLElement>, item: NleTimelineSceneItem, track: NleTimelineSceneTrack, fromPending = false) => {
    const viewport = scroller.current;
    if (!viewport || busy || event.button !== 0 || !event.isPrimary || track.locked) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.metaKey || event.ctrlKey) {
      onSelect(selection.includes(item.id)
        ? selection.filter(id => id !== item.id)
        : [...selection, item.id]);
      return;
    }
    const seeds = selection.includes(item.id) ? selection : [item.id];
    const ids = nleLinkedItems(scene, seeds);
    const members = scene.tracks.flatMap((row) => row.items
      .filter((candidate) => ids.has(candidate.id))
      .map((candidate) => ({ item: candidate, track: row })));
    if (members.length === 0 || members.some((member) => member.track.locked || !member.item.affordances.move)) {
      onSelect([item.id]);
      return;
    }

    cancel.current(); onSelect(seeds);
    const capture = viewport;
    const startX = event.clientX, startY = event.clientY;
    const initialBounds = viewport.getBoundingClientRect();
    const initialPixels = camera.getPixels();
    const initialScrollLeft = camera.getScrollLeft();
    const pointerStart = timelineFrameAt(viewport, initialBounds, startX, initialPixels);
    const initialLayout = getLayout();
    const origins = new Map<string, { readonly picture?: HTMLCanvasElement | undefined; readonly bounds: DOMRect }>();
    for (const id of ids) {
      const pendingItem = pendingItems.get(id);
      if (pendingItem !== undefined) {
        origins.set(id, {
          picture: pendingItem.picture,
          bounds: DOMRect.fromRect({ x: pendingItem.left, y: pendingItem.top, width: pendingItem.width, height: pendingItem.height }),
        });
        continue;
      }
      const layoutClip = initialLayout.clipById.get(id);
      if (layoutClip !== undefined) {
        origins.set(id, {
          bounds: DOMRect.fromRect({
            x: initialBounds.left + layoutClip.rect.left - initialScrollLeft,
            y: initialBounds.top + layoutClip.rect.top - viewport.scrollTop,
            width: layoutClip.rect.width,
            height: layoutClip.rect.height,
          }),
        });
      }
    }
    const authoredTime = createTimelineTimeIndex(scene, [playheadTime]);
    const pendingTimes = new Map<number, ExactTemporalValue>();
    for (const { item: member } of members) {
      const pending = pendingItems.get(member.id);
      if (pending) {
        pendingTimes.set(pending.startFrame, pending.start);
        pendingTimes.set(pending.startFrame + member.durationFrames,
          addExactTemporalValues(pending.start, subtractExactTemporalValues(member.end, member.start)));
      }
    }
    const editTime = (position: number) => pendingTimes.get(position) ?? authoredTime(position);
    const startOf = (candidate: NleTimelineSceneItem) => pendingItems.get(candidate.id)?.startFrame ?? candidate.startFrame;
    const boundaries = timelineSnapBoundaries(scene, ids);
    const movingEdges = members.flatMap(({ item }) => [startOf(item), startOf(item) + item.durationFrames]);
    const anchorLaneItems = track.items.filter(candidate => ids.has(candidate.id));
    const minimum = -Math.min(...members.map(({ item }) => startOf(item)));
    let active = false;
    let pointer = { x: startX, y: startY, alt: event.altKey };
    let proposed: ItemDropIntent | undefined;
    let followAnchorTrack = false;
    let displacement = 0;
    let heldNeighbor: NeighborSnap | undefined, heldSnap: TimelineSnap | undefined;
    let snapDestination: string | undefined;
    let preview: readonly FloatingItem[] = [];
    const pictures = new Map<string, HTMLCanvasElement | undefined>();
    let edge: "top" | "bottom" | undefined;

    const locate = () => {
      if (!active) return;
      const movedVertically = Math.abs(pointer.y - startY) > 8;
      followAnchorTrack = fromPending && !movedVertically;
      const bounds = viewport.getBoundingClientRect();
      const layoutNow = getLayout();
      const liveScrollLeft = camera.getScrollLeft();
      const dropLoc = locateDropInLayout(
        {
          viewport: {
            left: liveScrollLeft,
            top: viewport.scrollTop,
            width: Math.max(0, viewport.clientWidth - labelWidth),
            height: viewport.clientHeight,
          },
          tracks: layoutNow.tracks,
        },
        pointer.x - bounds.left,
        pointer.y - bounds.top,
        { edge },
      );
      const location = { ...dropLoc, bounds };
      edge = location.edge;
      const directLane = movedVertically ? scene.tracks.find(candidate => candidate.id === location.track) : track;
      const directGap = movedVertically ? location.gap : undefined;
      const frameWidth = camera.getPixels();
      const pointerDelta = timelineFrameAt(viewport, location.bounds, pointer.x, frameWidth) - pointerStart;
      const raw = Math.max(minimum, studioGridPosition(pointerDelta, scene.editRate, frameGrid && !pointer.alt));
      const snapDelta = (value: TimelineSnap) => value.frame - movingEdges[value.movingEdge]!;
      const pointerContentY = Math.max(rulerHeight, pointer.y - bounds.top) + viewport.scrollTop;
      const allowedKinds: readonly NleTimelineSceneTrack["kind"][] = [track.kind];
      const isCompatible = (candidate: NleTimelineSceneTrack) =>
        candidate.kind === track.kind && candidate.role === track.role;
      const tentativeSnap = snap && !pointer.alt
        ? snapTimelineEdges(movingEdges.map(value => value + pointerDelta), frame, boundaries, frameWidth, {
          held: heldSnap,
          allows: value => snapDelta(value) >= minimum,
        }) : undefined;
      const tentativeDisp = tentativeSnap === undefined ? raw : snapDelta(tentativeSnap);
      const canPlaceOnTrack = (candidate: NleTimelineSceneTrack, disp: number) =>
        anchorLaneItems.every(moving => trackHasRoom(candidate, startOf(moving) + disp, moving.durationFrames, ids));
      let resolved = location.inside
        ? resolveTimelineDropTarget({
          layoutTracks: layoutNow.tracks,
          pointerContentY,
          allowedKinds,
          directTrack: directLane,
          directGap,
          isCompatible,
          canPlaceOnTrack: candidate => canPlaceOnTrack(candidate, tentativeDisp),
          allowFallback: true,
        })
        : undefined;

      const computeDestinationSnap = (current: ResolvedTimelineDropTarget | undefined) => {
        const currentTarget = current?.target;
        const currentLane = current?.track;
        const destination = snap && !pointer.alt && currentTarget !== undefined && (raw !== 0 || currentTarget.kind !== "gap")
          ? (currentTarget.kind === "track" ? `track:${currentTarget.track}` : `gap:${currentTarget.before ?? ""}`) : undefined;
        if (destination !== snapDestination) {
          heldNeighbor = undefined;
          heldSnap = undefined;
          snapDestination = destination;
        }
        if (destination !== undefined) {
          const generalSnap = () => snapTimelineEdges(movingEdges.map(value => value + pointerDelta), frame, boundaries, frameWidth, {
            held: heldSnap,
            allows: value => snapDelta(value) >= minimum,
          });
          const general = heldSnap === undefined ? undefined : generalSnap();
          const retained = general !== undefined && general.frame === heldSnap?.frame && general.movingEdge === heldSnap.movingEdge;
          heldNeighbor = !fromPending && !retained && currentTarget?.kind === "track" && currentLane
            ? snapNeighbor(anchorLaneItems, currentLane.items.filter(candidate => !ids.has(candidate.id)), pointerDelta, minimum, frameWidth, heldNeighbor)
            : undefined;
          heldSnap = heldNeighbor === undefined ? (general ?? generalSnap()) : undefined;
        }
        const nextDisp = heldNeighbor?.delta ?? (heldSnap === undefined ? raw : snapDelta(heldSnap));
        const nextDelta = heldNeighbor !== undefined
          ? subtractExactTemporalValues(editTime(heldNeighbor.frame), (() => {
            const moving = anchorLaneItems.find(value => value.id === heldNeighbor!.alignment.item)!;
            return heldNeighbor.alignment.edge === "start" ? moving.start : moving.end;
          })())
          : heldSnap !== undefined ? subtractExactTemporalValues(editTime(heldSnap.frame), editTime(movingEdges[heldSnap.movingEdge]!))
          : nextDisp === minimum ? subtractExactTemporalValues(editTime(0), editTime(-minimum))
          : studioPositionTime(nextDisp, scene.editRate);
        return {
          delta: nextDelta,
          displacement: studioFramePosition(nextDelta, scene.editRate),
          snapFrame: heldNeighbor?.frame ?? heldSnap?.frame,
        };
      };

      let snapped = computeDestinationSnap(resolved);
      if (resolved?.source === "direct-track" && resolved.track !== undefined
        && !canPlaceOnTrack(resolved.track, snapped.displacement)) {
        resolved = {
          target: resolveNearestZoneGap(layoutNow.tracks, pointerContentY, allowedKinds),
          source: "insert-gap",
        };
        snapped = computeDestinationSnap(resolved);
      }
      displacement = snapped.displacement;
      const { delta, snapFrame } = snapped;
      const target = resolved?.target;
      const valid = target !== undefined;
      preview = members.flatMap((member): FloatingItem[] => {
        const { id } = member.item;
        const origin = origins.get(id);
        if (origin === undefined) return [];
        if (!pictures.has(id)) {
          pictures.set(id, origin.picture !== undefined
            ? cloneCanvasPicture(origin.picture)
            : copyFilmstripFromTimelineCanvas(viewport, origin.bounds));
        }
        const picture = pictures.get(id);
        return [{ id, title: timelineItemLabel(member.item, member.track.role), role: member.track.role,
          left: location.bounds.left + timelineOrigin
            + (startOf(member.item) + displacement) * frameWidth - liveScrollLeft,
          top: origin.bounds.top + (movedVertically ? pointer.y - startY : 0),
          width: Math.max(8, member.item.durationFrames * frameWidth), height: origin.bounds.height,
          start: addExactTemporalValues(editTime(startOf(member.item)), delta),
          startFrame: startOf(member.item) + displacement,
          durationFrames: member.item.durationFrames,
          ...(picture === undefined ? {} : { picture }) }];
      });
      proposed = valid && target !== undefined ? { anchor: item.id, items: seeds, delta, target,
        ...(heldNeighbor === undefined ? {} : { alignment: heldNeighbor.alignment }) } : undefined;
      setGesture({ ids: [...ids], floating: preview, ...(proposed === undefined ? {} : { intent: proposed }),
        ...(snapFrame === undefined ? {} : { snapFrame }) });
    };

    const move = (next: globalThis.PointerEvent) => {
      pointer = { x: next.clientX, y: next.clientY, alt: next.altKey };
      active ||= Math.abs(pointer.x - startX) > 3 || Math.abs(pointer.y - startY) > 3;
      locate();
    };
    let stopAutoScroll = () => {};
    const cleanup = () => {
      stopAutoScroll();
      setGesture(undefined); cancel.current = () => undefined;
    };
    const up = (next: globalThis.PointerEvent) => {
      move(next); const accepted = proposed, wasActive = active; cleanup();
      if (!wasActive) { onSelect([item.id]); return; }
      if (accepted === undefined || (displacement === 0
        && accepted.target.kind === "track" && accepted.target.track === track.id)) return;
      const pending: SubmittedMove = { floating: preview, pixels: camera.getPixels(), scrollTop: viewport.scrollTop };
      flushSync(() => setSubmitted(previous => [...previous, pending]));
      if (accepted.target.kind === "track") {
        scrollTrackIntoView(viewport, accepted.target.track, getLayout());
      }
      const done = () => setSubmitted(previous => previous.filter(move => move !== pending));
      const continuation = fromPending ? { start: addExactTemporalValues(editTime(startOf(item)), accepted.delta), followAnchorTrack } : undefined;
      void onMove(accepted, continuation).then(done, done);
    };
    cancel.current = trackPointerGesture(capture, event.pointerId, { move, release: up, cancel: cleanup });
    stopAutoScroll = startEdgeAutoScroll({
      viewport: () => viewport,
      pointer: () => pointer,
      active: () => active && pointer.y >= viewport.getBoundingClientRect().top,
      horizontal: { insetStart: labelWidth },
      vertical: { insetStart: rulerHeight },
      onScroll: locate,
    });
  };

  if (submitted.length === 0 && gesture === undefined) {
    return { gesture, floating: emptyFloating, pendingItems,
      moving: emptyMoving, start, cancel: () => cancel.current() };
  }
  const floating = new Map(pendingItems);
  for (const item of gesture?.floating ?? []) floating.set(item.id, item);
  return { gesture, floating: [...floating.values()], pendingItems,
    moving: new Set([...floating.keys(), ...gesture?.ids ?? []]), start, cancel: () => cancel.current() };
}
