import {
  addExactTemporalValues,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import type { NleStudioTimelineDrop, NleStudioTimelineProjection } from "../session/protocol.js";
import {
  studioFramePosition,
  studioFrameTime,
  studioGridPosition,
  studioPointerTimeBase,
  studioPositionTime,
} from "../session/timeline-time.js";
import { isTimelineBracketRowKind, type NleTimelineSceneItem, type NleTimelineSceneTrack } from "../surface/projection-types.js";
import {
  snapNeighbor,
  snapTimelineEdges,
  TIMELINE_ORIGIN,
  TIMELINE_RULER_HEIGHT,
  TIMELINE_START_PADDING,
  timelineItemLabel,
  type NeighborSnap,
  type TimelineBoundary,
  type TimelineSnap,
} from "./geometry.js";
import {
  locateTimelineDropInViewport,
  resolveNearestValidZoneGap,
  resolveTimelineDropTarget,
  trackHasRoom,
  type ResolvedTimelineDropTarget,
  type TimelineDropEdge,
  type TimelineHit,
} from "./hit-test.js";
import { cutDurationAtEdge, stepCutDuration, type TimelineIndex } from "./index.js";
import {
  clipBadges,
  type BoundaryChange,
  type CutRelationWindow,
  type TimelineEdits,
  type TimelineFloatingClip,
  type TrackLayout,
} from "./layout.js";

export type BoundaryDraft = { readonly change: BoundaryChange; readonly snapFrame: number | undefined };
export type BoundaryHandleHit = Extract<TimelineHit, { readonly kind: "trim" | "roll" | "resize" }>;

export type ItemDropIntent = Pick<NleStudioTimelineDrop, "anchor" | "items" | "delta" | "alignment" | "target">;
export type ItemDropContinuation = { readonly start: ExactTemporalValue; readonly followAnchorTrack: boolean };

export type BoundaryDragSession = {
  readonly mode: "trimming" | "rolling" | "resizingCut";
  readonly propose: (
    deltaFrames: number,
    snapEnabled: boolean,
    altKey: boolean,
    pixels: number,
  ) => BoundaryDraft | undefined;
};

/** Create a pure headless solver session for a trim, roll, or cut-duration resize drag. */
export function createBoundaryDragSession(input: {
  readonly hit: BoundaryHandleHit;
  readonly edits: TimelineEdits;
  readonly frame: number;
  readonly editTime: (position: number) => ExactTemporalValue;
  readonly quantize: (value: number) => number;
}): BoundaryDragSession | undefined {
  const { hit, edits, frame, editTime, quantize } = input;
  const { index } = edits;
  const { scene } = index;

  const makeSession = (
    mode: BoundaryDragSession["mode"],
    origin: number,
    minimum: number,
    maximum: number,
    items: readonly string[],
    changeAt: (at: number, snapped: boolean) => BoundaryChange,
    project: (at: number) => number = quantize,
  ): BoundaryDragSession | undefined => {
    if (maximum < minimum) return undefined;
    const pendingItems = new Set(edits.trims.keys());
    const excluding = new Set([...items, ...pendingItems]);
    const pendingBoundaries: number[] = [];
    for (const id of pendingItems) {
      const other = index.items.get(id);
      if (other === undefined || items.includes(id)) continue;
      const { start, duration } = edits.clipWindow(other);
      if (start > 0) pendingBoundaries.push(start);
      pendingBoundaries.push(start + duration);
    }
    const clamp = (value: number) => Math.max(minimum, Math.min(maximum, project(value)));
    let heldSnap: TimelineSnap | undefined;

    return {
      mode,
      propose(deltaFrames, snapEnabled, altKey, pixels) {
        const raw = origin + deltaFrames;
        const at = clamp(raw);
        const advances = (candidate: number) => (candidate - origin) * deltaFrames > 0;
        heldSnap = snapEnabled && !altKey
          ? snapTimelineEdges([raw], frame, index.boundaries, pixels, {
              held: heldSnap,
              excluding,
              pending: pendingBoundaries,
              allows: value => value.frame >= minimum && value.frame <= maximum && advances(value.frame),
            })
          : undefined;
        const resolved = heldSnap?.frame ?? at;
        if (!advances(resolved)) return undefined;
        return { change: changeAt(resolved, heldSnap !== undefined), snapFrame: heldSnap?.frame };
      },
    };
  };

  if (hit.kind === "trim") {
    const { clip, edge } = hit;
    const range = clip.trim?.[edge];
    if (!range) return undefined;
    const { start, duration } = clip.current;
    const end = start + duration;
    const tick = scene.editRate.numerator / scene.editRate.denominator / studioPointerTimeBase;
    const minimum = edge === "end" ? Math.max(range.minimum, start + tick) : range.minimum;
    const maximum = edge === "start" ? Math.min(range.maximum, end - tick) : range.maximum;
    return makeSession(
      "trimming",
      edge === "start" ? start : end,
      minimum,
      maximum,
      [clip.item.id],
      position => ({ kind: "trim", item: clip.item.id, edge, position, at: editTime(position) }),
    );
  }

  const { resize, roll, window } = hit.cut;
  if (hit.kind === "resize" && resize && !resize.blocked) {
    const bounds = resize.bounds;
    const range = index.time.range(bounds);
    const direction = hit.edge === "start" ? -1 : 1;
    const boundary = (frames: number) => window.middle + direction * frames / 2;
    const duration = (at: number) => direction * (at - window.middle) * 2;
    const limits = [boundary(range.minimum), boundary(range.maximum)] as const;
    const exact = (at: number, snapped: boolean) => {
      if (at === limits[0]) return bounds.minimum;
      if (at === limits[1]) return bounds.maximum;
      if (snapped) return cutDurationAtEdge(hit.edge, editTime(at), window.cutTime);
      return studioPositionTime(quantize(duration(at)), scene.editRate);
    };
    return makeSession(
      "resizingCut",
      window[hit.edge],
      Math.min(limits[0], limits[1]),
      Math.max(limits[0], limits[1]),
      [window.incoming, window.outgoing],
      (at, snapped) => ({ kind: "cut-duration", cutKind: window.kind, id: window.id, duration: exact(at, snapped) }),
      at => boundary(quantize(duration(at))),
    );
  }

  if (hit.kind === "roll" && roll && !roll.blocked) {
    return makeSession(
      "rolling",
      window.middle,
      roll.range.minimum,
      roll.range.maximum,
      [window.outgoing, window.incoming],
      position => ({
        kind: "roll",
        outgoing: window.outgoing,
        incoming: window.incoming,
        position,
        at: editTime(position),
      }),
    );
  }

  return undefined;
}

/** Pure keyboard step for roll or cut-duration resize handles. */
export function solveBoundaryStep(
  hit: Exclude<BoundaryHandleHit, { readonly kind: "trim" }>,
  step: number,
  rate: TemporalRate,
  editTime: (position: number) => ExactTemporalValue,
): BoundaryChange | undefined {
  const { window, roll, resize } = hit.cut;
  if (hit.kind === "roll" && roll && !roll.blocked) {
    const next = step < 0 ? Math.ceil(window.middle) - 1 : Math.floor(window.middle) + 1;
    if (next >= roll.range.minimum && next <= roll.range.maximum) {
      return { kind: "roll", outgoing: window.outgoing, incoming: window.incoming, position: next, at: editTime(next) };
    }
  }
  if (hit.kind === "resize" && resize && !resize.blocked) {
    const next = stepCutDuration(window.duration, hit.edge === "start" ? -step : step, rate);
    if (next >= resize.limits.minimum && next <= resize.limits.maximum) {
      return { kind: "cut-duration", cutKind: window.kind, id: window.id, duration: studioFrameTime(next, rate) };
    }
  }
  return undefined;
}

export type ItemMoveProposal = {
  readonly floating: readonly TimelineFloatingClip[];
  readonly intent: ItemDropIntent | undefined;
  readonly snapFrame: number | undefined;
  readonly displacement: number;
  readonly followAnchorTrack: boolean;
  readonly continuation: ItemDropContinuation | undefined;
};

export type ItemMoveSession = {
  readonly ids: readonly string[];
  readonly propose: (input: {
    readonly localX: number;
    readonly localY: number;
    readonly deltaClientY: number;
    readonly pointerDeltaFrames: number;
    readonly altKey: boolean;
    readonly clientWidth: number;
    readonly clientHeight: number;
    readonly scrollTop: number;
    readonly tracks: TrackLayout;
    readonly pixels: number;
    readonly snap: boolean;
    readonly frameGrid: boolean;
  }) => ItemMoveProposal;
};

/** Create a pure headless move solver for dragging one or more linked/selected clips. */
export function createItemMoveSession(input: {
  readonly index: TimelineIndex;
  readonly projection: NleStudioTimelineProjection;
  readonly anchorItem: NleTimelineSceneItem;
  readonly anchorTrack: NleTimelineSceneTrack;
  readonly seeds: readonly string[];
  readonly ids: ReadonlySet<string>;
  readonly members: readonly { readonly item: NleTimelineSceneItem; readonly track: NleTimelineSceneTrack }[];
  readonly pendingItems: ReadonlyMap<string, TimelineFloatingClip>;
  readonly initialTracks: TrackLayout;
  readonly frame: number;
  readonly playheadTime: ExactTemporalValue;
}): ItemMoveSession {
  const { index, projection, anchorItem, anchorTrack, seeds, ids, members, pendingItems, initialTracks, frame, playheadTime } = input;
  const { scene } = index;
  const fromPending = pendingItems.has(anchorItem.id);

  const pendingTimes = new Map<number, ExactTemporalValue>();
  for (const { item: member } of members) {
    const pending = pendingItems.get(member.id);
    if (pending) {
      pendingTimes.set(pending.startFrame, pending.start);
      pendingTimes.set(
        pending.startFrame + member.durationFrames,
        addExactTemporalValues(pending.start, subtractExactTemporalValues(member.end, member.start)),
      );
    }
  }
  const editTime = (position: number) => pendingTimes.get(position) ?? index.time.at(position, frame, playheadTime);
  const startOf = (candidate: NleTimelineSceneItem) => pendingItems.get(candidate.id)?.startFrame ?? candidate.startFrame;
  const movingEdges = members.flatMap(({ item }) => [startOf(item), startOf(item) + item.durationFrames]);
  const anchorLaneItems = members.filter(member => member.track.id === anchorTrack.id).map(member => member.item);
  const minimum = -Math.min(...members.map(({ item }) => startOf(item)));

  let heldNeighbor: NeighborSnap | undefined;
  let heldSnap: TimelineSnap | undefined;
  let snapDestination: string | undefined;
  let edge: TimelineDropEdge | undefined;

  return {
    ids: [...ids],
    propose({ localX, localY, deltaClientY, pointerDeltaFrames, altKey, clientWidth, clientHeight, scrollTop, tracks, pixels, snap, frameGrid }) {
      const movedVertically = Math.abs(deltaClientY) > 8;
      const followAnchorTrack = fromPending && !movedVertically;
      const location = locateTimelineDropInViewport(tracks, localX, localY, clientWidth, clientHeight, scrollTop, edge);
      edge = location.edge;
      const directTrack = !movedVertically
        ? anchorTrack
        : location.track === undefined ? undefined : index.tracks.get(location.track);
      const directGap = movedVertically ? location.gap : undefined;
      const anchorLaneKinds = new Set(anchorLaneItems.map(item => item.kind));
      const anchorHasTransitions = anchorLaneItems.some(item =>
        index.cutsByItem.get(item.id)?.some(cut => cut.kind === "transition") === true);
      const allowsGap = anchorTrack.kind === "picture" || anchorTrack.kind === "audio" || anchorTrack.kind === "signal";
      const anchorMedium: "picture" | "audio" = anchorTrack.kind === "audio" ? "audio" : "picture";
      const gapOptions = {
        adjust: anchorItem.kind === "adjust",
        hasTransitionEndpoints: anchorHasTransitions,
      };
      const compatibleTargetTrack = (candidate: NleTimelineSceneTrack): boolean => {
        if (isTimelineBracketRowKind(candidate.kind)) return false;
        if (candidate.id === anchorTrack.id) return true;
        if (anchorTrack.kind === "camera") return false;
        if (anchorTrack.kind === "rig") return candidate.kind === "rig";
        if (anchorTrack.kind === "audio") return candidate.kind === "audio";
        if (candidate.kind !== "picture" && candidate.kind !== "signal") return false;
        if (anchorLaneKinds.size !== 1) return false;
        const [itemKind] = anchorLaneKinds;
        if (itemKind === "adjust" && (candidate.inSpace === true || candidate.kind === "signal")) return false;
        if (candidate.inSpace === true && anchorHasTransitions) return false;
        return candidate.items.every(other => ids.has(other.id) || other.kind === itemKind);
      };

      const raw = Math.max(minimum, studioGridPosition(pointerDeltaFrames, scene.editRate, frameGrid && !altKey));
      const pointerContentY = Math.max(TIMELINE_RULER_HEIGHT, localY) + scrollTop;
      const laneHasRoomAt = (candidate: NleTimelineSceneTrack, disp: number) =>
        anchorLaneItems.every(moving => trackHasRoom(candidate, startOf(moving) + disp, moving.durationFrames, ids));
      const snapDelta = (value: TimelineSnap) => value.frame - movingEdges[value.movingEdge]!;
      const tentativeSnap = snap && !altKey
        ? snapTimelineEdges(movingEdges.map(value => value + pointerDeltaFrames), frame, index.boundaries, pixels, {
            excluding: ids,
            held: heldSnap,
            allows: value => snapDelta(value) >= minimum,
          })
        : undefined;
      const tentativeNeighbor = !fromPending && snap && !altKey
        && directTrack !== undefined && !directTrack.locked && compatibleTargetTrack(directTrack)
        ? snapNeighbor(anchorLaneItems, index.rows.get(directTrack.id)!.clips, ids, pointerDeltaFrames, minimum, pixels, heldNeighbor)
        : undefined;
      const tentativeDisp = tentativeNeighbor?.delta ?? (tentativeSnap === undefined ? raw : snapDelta(tentativeSnap));

      let resolved: ResolvedTimelineDropTarget | undefined = location.inside
        ? resolveTimelineDropTarget({
            tracks,
            index,
            pointerContentY,
            medium: anchorMedium,
            directTrack,
            directGap,
            isCompatible: compatibleTargetTrack,
            canPlaceOnTrack: candidate => laneHasRoomAt(candidate, tentativeDisp),
            allowFallback: anchorTrack.kind !== "camera",
            allowFallbackGap: allowsGap,
            gapOptions,
          })
        : undefined;

      const computeDestinationSnap = (current: ResolvedTimelineDropTarget | undefined) => {
        const currentTarget = current?.target;
        const currentLane = current?.track;
        const destination = snap && !altKey && currentTarget !== undefined && (raw !== 0 || currentTarget.kind !== "gap")
          ? (currentTarget.kind === "track" ? `track:${currentTarget.track}` : `gap:${currentTarget.before ?? ""}`)
          : undefined;
        if (destination !== snapDestination) {
          heldNeighbor = undefined;
          heldSnap = undefined;
          snapDestination = destination;
        }
        if (destination !== undefined) {
          const generalSnap = () => snapTimelineEdges(movingEdges.map(value => value + pointerDeltaFrames), frame, index.boundaries, pixels, {
            excluding: ids,
            held: heldSnap,
            allows: value => snapDelta(value) >= minimum,
          });
          const general = heldSnap === undefined ? undefined : generalSnap();
          const retained = general !== undefined && general.frame === heldSnap?.frame && general.movingEdge === heldSnap.movingEdge;
          heldNeighbor = !fromPending && !retained && currentTarget?.kind === "track" && currentLane
            ? snapNeighbor(anchorLaneItems, index.rows.get(currentLane.id)!.clips, ids, pointerDeltaFrames, minimum, pixels, heldNeighbor)
            : undefined;
          heldSnap = heldNeighbor === undefined ? (general ?? generalSnap()) : undefined;
        }
        const nextDisp = heldNeighbor?.delta ?? (heldSnap === undefined ? raw : snapDelta(heldSnap));
        const nextDelta = heldNeighbor !== undefined
          ? subtractExactTemporalValues(editTime(heldNeighbor.frame), (() => {
              const moving = anchorLaneItems.find(value => value.id === heldNeighbor!.alignment.item)!;
              return heldNeighbor.alignment.edge === "start" ? moving.start : moving.end;
            })())
          : heldSnap !== undefined
            ? subtractExactTemporalValues(editTime(heldSnap.frame), editTime(movingEdges[heldSnap.movingEdge]!))
            : nextDisp === minimum
              ? subtractExactTemporalValues(editTime(0), editTime(-minimum))
              : studioPositionTime(nextDisp, scene.editRate);
        return {
          delta: nextDelta,
          displacement: studioFramePosition(nextDelta, scene.editRate),
          snapFrame: heldNeighbor?.frame ?? heldSnap?.frame,
        };
      };

      let snapped = computeDestinationSnap(resolved);
      if (resolved?.source === "direct-track" && resolved.track !== undefined && !laneHasRoomAt(resolved.track, snapped.displacement)) {
        resolved = allowsGap
          ? {
              target: resolveNearestValidZoneGap(tracks, index, pointerContentY, anchorMedium, gapOptions),
              source: "insert-gap",
            }
          : undefined;
        snapped = computeDestinationSnap(resolved);
      }

      const { delta, displacement, snapFrame } = snapped;
      const intentTarget: ItemDropIntent["target"] | undefined = resolved === undefined
        ? undefined
        : resolved.target.kind === "track"
          ? { kind: "track", track: resolved.target.track }
          : { kind: "gap", ...(resolved.target.before === undefined ? {} : { before: resolved.target.before }) };
      const intent: ItemDropIntent | undefined = intentTarget !== undefined
        ? {
            anchor: anchorItem.id,
            items: seeds,
            delta,
            target: intentTarget,
            ...(heldNeighbor === undefined ? {} : { alignment: heldNeighbor.alignment }),
          }
        : undefined;

      const floating = members.flatMap((member): TimelineFloatingClip[] => {
        const { id } = member.item;
        const row = initialTracks.byId.get(member.track.id);
        if (!row) return [];
        const baseY = pendingItems.get(id)?.contentY ?? row.contentTop;
        const preview = projection.previewSources[id];
        return [{
          id,
          title: timelineItemLabel(member.item),
          appearance: member.item.appearance,
          start: addExactTemporalValues(editTime(startOf(member.item)), delta),
          startFrame: startOf(member.item) + displacement,
          durationFrames: member.item.durationFrames,
          contentY: baseY + (movedVertically ? deltaClientY : 0),
          height: row.contentBottom - row.contentTop,
          ...(intent === undefined ? { invalid: true } : {}),
          badges: clipBadges(member.item),
          ...(preview === undefined ? {} : { preview }),
        }];
      });

      const continuation = fromPending && intent !== undefined
        ? { start: addExactTemporalValues(editTime(startOf(anchorItem)), intent.delta), followAnchorTrack }
        : undefined;

      return { floating, intent, snapFrame, displacement, followAnchorTrack, continuation };
    },
  };
}

export type TrackReorderState = {
  readonly trackId: string;
  readonly top: number | undefined;
  readonly offset: number;
  readonly destinationIndex: number;
  readonly beforeTrackId: string | undefined;
};

export type TimelineSiblingBlock = {
  readonly id: string;
  readonly firstRow: number;
  readonly lastRow: number;
  readonly top: number;
  readonly bottom: number;
};

/** Resolve all direct sibling reorder blocks sharing the same parent container/zone as `track`. */
export function resolveTimelineSiblingBlocks(
  tracks: TrackLayout,
  track: NleTimelineSceneTrack,
): readonly TimelineSiblingBlock[] {
  if (track.kind === "stack-close" || track.kind === "space-close" || track.kind === "camera") return [];
  const { rows } = tracks;
  if (track.kind === "audio" || track.kind === "signal" || track.kind === "rig") {
    const blocks: TimelineSiblingBlock[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.track.kind !== track.kind) continue;
      blocks.push({ id: row.track.id, firstRow: i, lastRow: i, top: row.top, bottom: row.bottom });
    }
    return blocks;
  }
  // Picture layer (`picture`, `stack-open`, `space-open`): collect direct sibling blocks under the same `parentContainer`.
  const parent = track.parentContainer;
  const blocks: TimelineSiblingBlock[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.track.zone !== "picture" || row.track.parentContainer !== parent) continue;
    if (row.track.kind === "picture") {
      blocks.push({ id: row.track.id, firstRow: i, lastRow: i, top: row.top, bottom: row.bottom });
    } else if (row.track.kind === "stack-open" || row.track.kind === "space-open") {
      const closeKind = row.track.kind === "stack-open" ? "stack-close" : "space-close";
      let end = i;
      for (let j = i + 1; j < rows.length; j += 1) {
        if (rows[j]!.track.kind === closeKind && rows[j]!.track.containerId === row.track.containerId) {
          end = j;
          break;
        }
      }
      blocks.push({ id: row.track.id, firstRow: i, lastRow: end, top: row.top, bottom: rows[end]!.bottom });
      i = end;
    }
  }
  return blocks;
}

export function canReorderTimelineTrack(tracks: TrackLayout, track: NleTimelineSceneTrack): boolean {
  if (track.locked) return false;
  return resolveTimelineSiblingBlocks(tracks, track).length > 1;
}

/** Pure solver for dragging a track or container header vertically within its direct sibling group. */
export function createTrackReorderSession(tracks: TrackLayout, track: NleTimelineSceneTrack, grabOffsetY: number) {
  const source = tracks.byId.get(track.id);
  if (source === undefined || track.locked) return undefined;
  const siblings = resolveTimelineSiblingBlocks(tracks, track);
  if (siblings.length < 2) return undefined;
  const original = siblings.findIndex(block => block.id === track.id);
  if (original < 0) return undefined;
  const remaining = siblings.filter((_, index) => index !== original);
  let destination = original;

  const center = (idx: number) => {
    const block = remaining[idx]!;
    return (block.top + block.bottom) / 2;
  };

  return {
    original,
    propose(contentY: number, inside: boolean): TrackReorderState {
      const top = contentY - grabOffsetY;
      const middle = top + (source.bottom - source.top) / 2;
      while (destination > 0 && middle < center(destination - 1) - 4) destination--;
      while (destination < remaining.length && middle > center(destination) + 4) destination++;
      const insertion = destination === original || !inside
        ? undefined
        : destination < remaining.length ? remaining[destination]!.top : remaining[remaining.length - 1]!.bottom;
      return {
        trackId: track.id,
        top: insertion,
        offset: top - source.top,
        destinationIndex: destination,
        beforeTrackId: remaining[destination]?.id,
      };
    },
  };
}

export type SeekProposal = {
  readonly frame: number;
  readonly snapped: boolean;
  readonly heldSnap: TimelineSnap | undefined;
};

/** Pure playhead scrub solver with clamping, snap retention, and frame-grid quantization. */
export function solveSeekPosition(input: {
  readonly localX: number;
  readonly scrollLeft: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly pixels: number;
  readonly grabOffsetPx: number;
  readonly endFrame: number;
  readonly rate: TemporalRate;
  readonly frameGrid: boolean;
  readonly altKey: boolean;
  readonly snapBoundaries: readonly TimelineBoundary[] | undefined;
  readonly heldSnap: TimelineSnap | undefined;
}): SeekProposal {
  const {
    localX, scrollLeft, scrollWidth, clientWidth, pixels, grabOffsetPx,
    endFrame, rate, frameGrid, altKey, snapBoundaries,
  } = input;
  const maxScrollLeft = Math.max(0, scrollWidth - clientWidth);
  const visibleMin = scrollLeft > 0 ? Math.max(0, (scrollLeft - TIMELINE_START_PADDING) / pixels) : 0;
  const visibleMax = (scrollLeft + clientWidth - TIMELINE_ORIGIN - 1) / pixels;
  const unclamped = (localX - TIMELINE_ORIGIN + scrollLeft + grabOffsetPx) / pixels;
  const clampedRight = scrollLeft < maxScrollLeft - 1 ? Math.min(visibleMax, unclamped) : unclamped;
  const raw = Math.max(visibleMin, clampedRight);
  const heldSnap = raw > 0 && raw < endFrame && !altKey && snapBoundaries
    ? snapTimelineEdges([raw], undefined, snapBoundaries, pixels, {
        held: input.heldSnap,
        allows: value => value.frame >= visibleMin && value.frame <= endFrame,
      })
    : undefined;
  let at = raw <= 0
    ? 0
    : raw >= endFrame
      ? endFrame
      : Math.min(endFrame, heldSnap?.frame ?? studioGridPosition(raw, rate, frameGrid));
  if (scrollLeft > 0 && at < visibleMin) {
    at = Math.min(endFrame, frameGrid ? Math.ceil(visibleMin) : visibleMin);
  }
  return { frame: at, snapped: heldSnap !== undefined, heldSnap };
}
