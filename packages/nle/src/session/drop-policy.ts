import { acceptsNleMediaTrackRole, type NleTrackRole } from "../index.js";
import type { ExactTemporalValue, TemporalRate } from "@hypit/temporal/algebra";
import type { NleStudioDropDestination } from "./protocol.js";
import { studioFrameTime } from "./timeline-time.js";

/** Single-owner default duration (seconds) when placing untimed media (e.g. still images) on a timeline. */
export const DEFAULT_MEDIA_PLACEMENT_SECONDS = 5;

export function defaultMediaPlacementFrames(editRate: TemporalRate): number {
  return Math.max(1, Math.round(DEFAULT_MEDIA_PLACEMENT_SECONDS * editRate.numerator / editRate.denominator));
}

export function defaultMediaPlacementTime(editRate: TemporalRate): ExactTemporalValue {
  return studioFrameTime(defaultMediaPlacementFrames(editRate), editRate);
}

export type TimelineDropMedium = "picture" | "audio";

export type TimelineDropTrackRef = {
  readonly id: string;
  readonly kind: TimelineDropMedium;
};

export type TimelineDropTrackRoleRef = TimelineDropTrackRef & {
  readonly role: NleTrackRole;
};

export type TimelineDropTrackSpan = {
  readonly id: string;
  readonly startFrame: number;
  readonly durationFrames: number;
};

export type TimelineDropTrackLayoutRow<T extends TimelineDropTrackRef = TimelineDropTrackRef> = {
  readonly track: T;
  readonly top: number;
  readonly bottom: number;
};

export type TimelineDropTarget =
  | { readonly kind: "track"; readonly track: string }
  | { readonly kind: "gap"; readonly before?: string };

export type ResolvedTimelineDropTarget<T extends TimelineDropTrackRef = TimelineDropTrackRef> = {
  readonly target: TimelineDropTarget;
  readonly track?: T | undefined;
  readonly source: "direct-gap" | "direct-track" | "insert-gap";
};

export function matchesTimelineTrackRole(
  track: TimelineDropTrackRoleRef,
  kind: TimelineDropMedium,
  role: NleTrackRole,
  media = false,
): boolean {
  return track.kind === kind && (track.role === role || (media && acceptsNleMediaTrackRole(track.role)));
}

export function trackHasRoom(
  track: { readonly items: readonly TimelineDropTrackSpan[] },
  start: number,
  duration: number,
  ignoreIds?: ReadonlySet<string>,
): boolean {
  return track.items.every(clip =>
    ignoreIds?.has(clip.id) === true
    || start + duration <= clip.startFrame
    || start >= clip.startFrame + clip.durationFrames);
}

export function toStudioDropDestination(target: TimelineDropTarget): NleStudioDropDestination {
  return target.kind === "track"
    ? { track: target.track }
    : { gap: true, ...(target.before === undefined ? {} : { before: target.before }) };
}

export function zoneGapRange(
  tracks: readonly TimelineDropTrackRef[],
  allowedKinds: readonly TimelineDropMedium[],
): readonly [number, number] {
  const allowsPicture = allowedKinds.includes("picture");
  const allowsAudio = allowedKinds.includes("audio");
  const split = tracks.filter(track => track.kind === "picture").length;
  if (allowsPicture && allowsAudio) return [0, tracks.length];
  if (allowsPicture) return [0, split];
  if (allowsAudio) return [split, tracks.length];
  return [0, tracks.length];
}

function gapTargetAtIndex(
  tracks: readonly TimelineDropTrackRef[],
  rawIndex: number,
  allowedKinds: readonly TimelineDropMedium[],
): Extract<TimelineDropTarget, { readonly kind: "gap" }> {
  const [min, max] = zoneGapRange(tracks, allowedKinds);
  const clamped = Math.max(min, Math.min(max, rawIndex));
  const before = tracks[clamped]?.id;
  return before === undefined ? { kind: "gap" } : { kind: "gap", before };
}

export function clampGapToZone(
  tracks: readonly TimelineDropTrackRef[],
  gap: { readonly before?: string | undefined },
  allowedKinds: readonly TimelineDropMedium[],
): Extract<TimelineDropTarget, { readonly kind: "gap" }> {
  const rawIndex = gap.before === undefined
    ? tracks.length
    : tracks.findIndex(track => track.id === gap.before);
  return gapTargetAtIndex(tracks, rawIndex < 0 ? tracks.length : rawIndex, allowedKinds);
}

/**
 * Single-owner zone-clamped track-insertion boundary resolver.
 * Maps pointer content Y to the nearest track boundary inside the allowed picture/audio zone(s).
 */
export function resolveNearestZoneGap(
  layoutTracks: readonly TimelineDropTrackLayoutRow[],
  pointerContentY: number,
  allowedKinds: readonly TimelineDropMedium[],
): Extract<TimelineDropTarget, { readonly kind: "gap" }> {
  let rawIndex = layoutTracks.length;
  for (let index = 0; index < layoutTracks.length; index += 1) {
    const row = layoutTracks[index]!;
    if (pointerContentY < (row.top + row.bottom) / 2) {
      rawIndex = index;
      break;
    }
  }
  return gapTargetAtIndex(layoutTracks.map(row => row.track), rawIndex, allowedKinds);
}

/**
 * Determine whether a Studio drop destination belongs to the audio zone given ordered timeline tracks
 * (picture tracks first, followed by audio tracks).
 */
export function isAudioDropDestination(
  orderedTracks: readonly TimelineDropTrackRef[],
  destination: NleStudioDropDestination,
): boolean {
  if ("track" in destination) {
    return orderedTracks.some(track => track.id === destination.track && track.kind === "audio");
  }
  const hasPicture = orderedTracks.some(track => track.kind === "picture");
  const audioTracks = orderedTracks.filter(track => track.kind === "audio");
  if (destination.before === undefined) {
    return audioTracks.length > 0;
  }
  const audioIndex = audioTracks.findIndex(track => track.id === destination.before);
  return audioIndex > (hasPicture ? 0 : -1);
}

/** Resolve which primary medium ("picture" or "audio") a media drop destination targets. */
export function resolveMediaDropMedium(
  orderedTracks: readonly TimelineDropTrackRef[],
  destination: NleStudioDropDestination,
  available: { readonly picture: boolean; readonly audio: boolean },
): TimelineDropMedium {
  if (isAudioDropDestination(orderedTracks, destination) && available.audio) return "audio";
  return available.picture ? "picture" : "audio";
}

/**
 * Single-owner timeline drop target resolver shared by Bin/Catalog drags and existing timeline clip drags.
 *
 * Precedence (no cross-track jumping, no snap-back to source track):
 * 1. Direct gap -> clamped to allowed picture/audio zone(s) (`direct-gap`).
 * 2. Direct track that is unlocked, compatible, and placeable (`canPlaceOnTrack`) -> `direct-track`.
 * 3. Any other location inside the timeline (incompatible track, occupied track, locked track, or blank area)
 *    when `allowFallback` is true -> nearest zone-clamped gap (`insert-gap`) so releasing always inserts a new track
 *    right at the drop position.
 */
export function resolveTimelineDropTarget<T extends TimelineDropTrackRef & { readonly locked: boolean }>(input: {
  readonly layoutTracks: readonly TimelineDropTrackLayoutRow<T>[];
  readonly pointerContentY: number;
  readonly allowedKinds: readonly TimelineDropMedium[];
  readonly directTrack: T | undefined;
  readonly directGap: { readonly before?: string | undefined } | undefined;
  readonly isCompatible: (track: T) => boolean;
  readonly canPlaceOnTrack: (track: T) => boolean;
  readonly allowDirectGap?: boolean;
  readonly allowFallback?: boolean;
}): ResolvedTimelineDropTarget<T> | undefined {
  const {
    layoutTracks,
    pointerContentY,
    allowedKinds,
    directTrack,
    directGap,
    isCompatible,
    canPlaceOnTrack,
    allowDirectGap = true,
    allowFallback = true,
  } = input;

  if (directGap !== undefined) {
    if (!allowDirectGap) return undefined;
    return {
      target: clampGapToZone(layoutTracks.map(row => row.track), directGap, allowedKinds),
      source: "direct-gap",
    };
  }

  if (directTrack !== undefined && !directTrack.locked && isCompatible(directTrack) && canPlaceOnTrack(directTrack)) {
    return {
      target: { kind: "track", track: directTrack.id },
      track: directTrack,
      source: "direct-track",
    };
  }

  if (!allowFallback) return undefined;

  return {
    target: resolveNearestZoneGap(layoutTracks, pointerContentY, allowedKinds),
    source: "insert-gap",
  };
}

/**
 * Revalidate an earlier drop destination against a refreshed track list (e.g., after async library adoption).
 * Falls back to a zone-clamped insertion gap whenever the target track disappeared, became locked, or lost room.
 */
export function revalidateDropDestination<T extends TimelineDropTrackRef & { readonly locked: boolean }>(
  tracks: readonly T[],
  destination: NleStudioDropDestination,
  allowedKinds: readonly TimelineDropMedium[],
  canPlaceOnTrack?: (track: T) => boolean,
): NleStudioDropDestination {
  if ("track" in destination) {
    const track = tracks.find(candidate => candidate.id === destination.track);
    if (track === undefined) {
      return toStudioDropDestination(clampGapToZone(tracks, {}, allowedKinds));
    }
    if (track.locked || (canPlaceOnTrack !== undefined && !canPlaceOnTrack(track))) {
      return toStudioDropDestination(clampGapToZone(tracks, { before: track.id }, allowedKinds));
    }
    return destination;
  }
  return toStudioDropDestination(clampGapToZone(tracks, destination, allowedKinds));
}
