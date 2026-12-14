import { acceptsNleMediaTrackRole } from "@hypit/nle";
import type { NleTimelineScene, NleTimelineSceneTrack } from "@hypit/nle/surface";
import { exactTemporalZero, identityTemporalMap } from "@hypit/temporal/algebra";
import type { NleStudioDropDestination, NleStudioMediaEntry, NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import { rulerHeight } from "./timelineGeometry.js";

export type TransitionCut = {
  readonly frame: number;
  readonly track: string;
  readonly outgoing: string;
  readonly incoming: string;
  readonly transition?: string;
  readonly endFrame?: number;
};

export type MediaDrop = {
  readonly at?: import("@hypit/temporal/algebra").ExactTemporalValue;
  readonly id: string;
  readonly frame: number;
  readonly snapFrame?: number;
  readonly target?: NleStudioDropDestination;
  readonly position?: TimelinePlacementPosition;
  readonly item?: string;
  readonly trackProcess?: string;
  readonly busProcess?: string;
  readonly transitionCut?: TransitionCut;
};

export type TimelinePlacementPosition = {
  readonly left: number;
  readonly top: number;
  readonly pixels: number;
  readonly frame: number;
  readonly durationFrames: number;
};

export type TimelinePlacementDraft = {
  readonly id?: string;
  readonly position: TimelinePlacementPosition;
  readonly role: NleTimelineSceneTrack["role"];
  readonly label: string;
  readonly target?: NleStudioDropDestination;
  readonly preview?: NleStudioTimelinePreview;
  readonly shifted?: readonly string[];
  readonly snapFrame?: number;
  readonly blocked?: boolean;
  readonly pending?: boolean;
};

export function mediaDragSource(entry: NleStudioMediaEntry): NleStudioTimelinePreview {
  const duration = entry.duration;
  const clock = duration === undefined ? undefined : { duration, sourceTime: identityTemporalMap({ id: "source", duration }) };
  const picture = entry.pictureKind === undefined ? undefined : {
    media: entry.id, displayAspectRatio: entry.displayAspectRatio ?? 1,
    ...(entry.pictureVersion === undefined ? {} : { version: entry.pictureVersion }),
    ...(entry.pictureKind === "signal" ? clock : undefined),
  };
  const audio = (entry.kind === "audio" || entry.kind === "audiovisual") && clock !== undefined ? {
    media: entry.id, ...clock, ...(entry.audioVersion === undefined ? {} : { version: entry.audioVersion }),
  } : undefined;
  return { start: exactTemporalZero(), ...(picture === undefined ? {} : { picture }), ...(audio === undefined ? {} : { audio }) };
}

export function matchesTimelineTrackRole(
  track: NleTimelineSceneTrack,
  kind: NleTimelineSceneTrack["kind"],
  role: NleTimelineSceneTrack["role"],
  media = false,
): boolean {
  return track.kind === kind && (track.role === role || media && acceptsNleMediaTrackRole(track.role));
}

export function acceptsTimelinePlacement(track: NleTimelineSceneTrack, kind: NleTimelineSceneTrack["kind"],
  role: NleTimelineSceneTrack["role"], media = false): boolean {
  return !track.locked && matchesTimelineTrackRole(track, kind, role, media);
}

export function trackHasRoom(
  track: NleTimelineSceneTrack,
  start: number,
  duration: number,
  ignoreIds?: ReadonlySet<string>,
): boolean {
  return track.items.every(clip =>
    ignoreIds?.has(clip.id) === true
    || start + duration <= clip.startFrame
    || start >= clip.startFrame + clip.durationFrames);
}

export type TimelineTrackLayoutRow = {
  readonly track: NleTimelineSceneTrack;
  readonly top: number;
  readonly bottom: number;
};

export type TimelineDropTarget =
  | { readonly kind: "track"; readonly track: string }
  | { readonly kind: "gap"; readonly before?: string };

export type ResolvedTimelineDropTarget = {
  readonly target: TimelineDropTarget;
  readonly track?: NleTimelineSceneTrack | undefined;
  readonly source: "direct-gap" | "direct-track" | "fallback-track" | "fallback-gap";
};

export function toStudioDropDestination(target: TimelineDropTarget): NleStudioDropDestination {
  return target.kind === "track"
    ? { track: target.track }
    : { gap: true, ...(target.before === undefined ? {} : { before: target.before }) };
}

function zoneGapRange(
  layoutTracks: readonly TimelineTrackLayoutRow[],
  allowedKinds: readonly NleTimelineSceneTrack["kind"][],
): readonly [number, number] {
  const allowsPicture = allowedKinds.includes("picture");
  const allowsAudio = allowedKinds.includes("audio");
  const split = layoutTracks.filter(row => row.track.kind === "picture").length;
  if (allowsPicture && allowsAudio) return [0, layoutTracks.length];
  if (allowsPicture) return [0, split];
  if (allowsAudio) return [split, layoutTracks.length];
  return [0, layoutTracks.length];
}

function gapTargetAtIndex(
  layoutTracks: readonly TimelineTrackLayoutRow[],
  rawIndex: number,
  allowedKinds: readonly NleTimelineSceneTrack["kind"][],
): Extract<TimelineDropTarget, { readonly kind: "gap" }> {
  const [min, max] = zoneGapRange(layoutTracks, allowedKinds);
  const clamped = Math.max(min, Math.min(max, rawIndex));
  const before = layoutTracks[clamped]?.track.id;
  return before === undefined ? { kind: "gap" } : { kind: "gap", before };
}

function clampGapToZone(
  layoutTracks: readonly TimelineTrackLayoutRow[],
  gap: { readonly before?: string | undefined },
  allowedKinds: readonly NleTimelineSceneTrack["kind"][],
): Extract<TimelineDropTarget, { readonly kind: "gap" }> {
  const rawIndex = gap.before === undefined
    ? layoutTracks.length
    : layoutTracks.findIndex(row => row.track.id === gap.before);
  return gapTargetAtIndex(layoutTracks, rawIndex < 0 ? layoutTracks.length : rawIndex, allowedKinds);
}

/**
 * Single-owner zone-clamped track-insertion boundary resolver.
 * Maps pointer content Y to the nearest track boundary inside the allowed picture/audio zone(s).
 */
export function resolveNearestZoneGap(
  layoutTracks: readonly TimelineTrackLayoutRow[],
  pointerContentY: number,
  allowedKinds: readonly NleTimelineSceneTrack["kind"][],
): Extract<TimelineDropTarget, { readonly kind: "gap" }> {
  let rawIndex = layoutTracks.length;
  for (let index = 0; index < layoutTracks.length; index += 1) {
    const row = layoutTracks[index]!;
    if (pointerContentY < (row.top + row.bottom) / 2) {
      rawIndex = index;
      break;
    }
  }
  return gapTargetAtIndex(layoutTracks, rawIndex, allowedKinds);
}

export function findNearestAvailableTrack(
  layoutTracks: readonly TimelineTrackLayoutRow[],
  pointerContentY: number,
  isCompatible: (track: NleTimelineSceneTrack) => boolean,
  hasRoom: (track: NleTimelineSceneTrack) => boolean,
): NleTimelineSceneTrack | undefined {
  let best: NleTimelineSceneTrack | undefined;
  let bestEdgeDist = Infinity;
  let bestCenterDist = Infinity;
  for (const row of layoutTracks) {
    if (row.track.locked || !isCompatible(row.track) || !hasRoom(row.track)) continue;
    const edgeDist = pointerContentY < row.top
      ? row.top - pointerContentY
      : pointerContentY > row.bottom
        ? pointerContentY - row.bottom
        : 0;
    const centerDist = Math.abs(pointerContentY - (row.top + row.bottom) / 2);
    if (edgeDist < bestEdgeDist || (edgeDist === bestEdgeDist && centerDist < bestCenterDist)) {
      best = row.track;
      bestEdgeDist = edgeDist;
      bestCenterDist = centerDist;
    }
  }
  return best;
}

/**
 * Single-owner timeline drop target resolver shared by Bin/Catalog drags and existing timeline clip drags.
 *
 * Precedence:
 * 1. Direct gap -> clamped to allowed picture/audio zone(s).
 * 2. Direct compatible track -> accepted if unlocked; blocked (`undefined`) if locked.
 * 3. Incompatible track or empty row (when `allowFallback` is true):
 *    a. Nearest unlocked compatible track with room (`fallback-track`).
 *    b. Otherwise (0 compatible tracks exist, or none have room) -> nearest zone-clamped gap (`fallback-gap`)
 *       so a new track is inserted at the drop position.
 */
export function resolveTimelineDropTarget(input: {
  readonly layoutTracks: readonly TimelineTrackLayoutRow[];
  readonly pointerContentY: number;
  readonly allowedKinds: readonly NleTimelineSceneTrack["kind"][];
  readonly directTrack: NleTimelineSceneTrack | undefined;
  readonly directGap: { readonly before?: string | undefined } | undefined;
  readonly isCompatible: (track: NleTimelineSceneTrack) => boolean;
  readonly hasRoom: (track: NleTimelineSceneTrack) => boolean;
  readonly allowDirectGap?: boolean;
  readonly allowFallback?: boolean;
}): ResolvedTimelineDropTarget | undefined {
  const {
    layoutTracks,
    pointerContentY,
    allowedKinds,
    directTrack,
    directGap,
    isCompatible,
    hasRoom,
    allowDirectGap = true,
    allowFallback = true,
  } = input;

  if (directGap !== undefined) {
    if (!allowDirectGap) return undefined;
    return {
      target: clampGapToZone(layoutTracks, directGap, allowedKinds),
      source: "direct-gap",
    };
  }

  if (directTrack !== undefined && isCompatible(directTrack)) {
    if (directTrack.locked) return undefined;
    return {
      target: { kind: "track", track: directTrack.id },
      track: directTrack,
      source: "direct-track",
    };
  }

  if (!allowFallback) return undefined;

  const fallbackTrack = findNearestAvailableTrack(layoutTracks, pointerContentY, isCompatible, hasRoom);
  if (fallbackTrack !== undefined) {
    return {
      target: { kind: "track", track: fallbackTrack.id },
      track: fallbackTrack,
      source: "fallback-track",
    };
  }

  return {
    target: resolveNearestZoneGap(layoutTracks, pointerContentY, allowedKinds),
    source: "fallback-gap",
  };
}

export function revealTrackScrollTop(
  row: { readonly top: number; readonly bottom: number },
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  margin = 12,
): number | undefined {
  const visibleTop = scrollTop + rulerHeight;
  const visibleBottom = scrollTop + clientHeight;
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  if (row.top < visibleTop) {
    return Math.max(0, Math.min(maxScrollTop, row.top - rulerHeight - margin));
  }
  if (row.bottom > visibleBottom) {
    return Math.max(0, Math.min(maxScrollTop, row.bottom - clientHeight + margin));
  }
  return undefined;
}

export function scrollTrackIntoView(
  scroller: HTMLElement,
  trackId: string,
  layout: { readonly trackById: ReadonlyMap<string, { readonly top: number; readonly bottom: number }> } | undefined,
): void {
  const row = layout?.trackById.get(trackId);
  if (row === undefined) return;
  const nextTop = revealTrackScrollTop(row, scroller.scrollTop, scroller.clientHeight, scroller.scrollHeight);
  if (nextTop === undefined || Math.abs(nextTop - scroller.scrollTop) < 1) return;
  const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  scroller.scrollTo({ top: nextTop, behavior: reduced ? "auto" : "smooth" });
}

export function transitionCuts(scene: NleTimelineScene): TransitionCut[] {
  const editable = new Map(scene.tracks.filter(track => !track.locked)
    .flatMap(track => track.items.map(item => [item.id, item] as const)));
  const existing = scene.transitions.flatMap(transition => {
    const outgoing = editable.get(transition.outgoing);
    const incoming = editable.get(transition.incoming);
    return !outgoing || !incoming ? [] : [{ frame: transition.startFrame, track: incoming.track,
      endFrame: transition.endFrame,
      outgoing: outgoing.id, incoming: incoming.id, transition: transition.id }];
  });
  return [...scene.transitionCuts, ...existing];
}

export function transitionCutAt(cuts: readonly TransitionCut[], at: number, track: string, radius: number) {
  const onTrack = cuts.filter(cut => cut.track === track);
  return onTrack.find(cut => cut.endFrame !== undefined && at >= cut.frame && at < cut.endFrame)
    ?? onTrack.filter(cut => cut.transition === undefined && Math.abs(cut.frame - at) <= radius)
    .sort((left, right) => Math.abs(left.frame - at) - Math.abs(right.frame - at))[0];
}
