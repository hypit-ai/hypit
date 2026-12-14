import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NleTimelineSceneItem, NleTimelineSceneTrack } from "@hypit/nle/surface";
import {
  DEFAULT_MEDIA_PLACEMENT_SECONDS,
  defaultMediaPlacementFrames,
  defaultMediaPlacementTime,
  isAudioDropDestination,
  matchesTimelineTrackRole,
  resolveMediaDropMedium,
  resolveNearestZoneGap,
  resolveTimelineDropTarget,
  revalidateDropDestination,
  toStudioDropDestination,
  trackHasRoom,
  type TimelineDropTrackLayoutRow,
} from "@hypit/nle/session/shared";

function makeClip(id: string, track: string, startFrame: number, durationFrames: number): NleTimelineSceneItem {
  return {
    id,
    track,
    kind: "present",
    startFrame,
    durationFrames,
  } as unknown as NleTimelineSceneItem;
}

function makeTrack(
  id: string,
  kind: NleTimelineSceneTrack["kind"],
  role: NleTimelineSceneTrack["role"],
  options: { readonly locked?: boolean; readonly items?: readonly NleTimelineSceneItem[] } = {},
): NleTimelineSceneTrack {
  return {
    id,
    kind,
    role,
    locked: options.locked ?? false,
    items: options.items ?? [],
  } as unknown as NleTimelineSceneTrack;
}

function makeRows(tracks: readonly NleTimelineSceneTrack[], rowHeight = 40, startY = 30): TimelineDropTrackLayoutRow<NleTimelineSceneTrack>[] {
  return tracks.map((track, index) => ({
    track,
    top: startY + index * rowHeight,
    bottom: startY + (index + 1) * rowHeight,
  }));
}

describe("timeline drop target resolution (single-owner direct-or-insert)", () => {
  it("resolveNearestZoneGap maps top/bottom halves of tracks and clamps to allowed zones", () => {
    const story = makeTrack("story", "picture", "component");
    const memories = makeTrack("memories", "picture", "effect");
    const music = makeTrack("music", "audio", "audio");
    const rows = makeRows([story, memories, music]); // [30..70], [70..110], [110..150]

    assert.deepEqual(resolveNearestZoneGap(rows, 40, ["picture"]), { kind: "gap", before: "story" });
    assert.deepEqual(resolveNearestZoneGap(rows, 60, ["picture"]), { kind: "gap", before: "memories" });
    assert.deepEqual(resolveNearestZoneGap(rows, 80, ["picture"]), { kind: "gap", before: "memories" });
    assert.deepEqual(resolveNearestZoneGap(rows, 100, ["picture"]), { kind: "gap", before: "music" });
    assert.deepEqual(resolveNearestZoneGap(rows, 145, ["picture"]), { kind: "gap", before: "music" });

    assert.deepEqual(resolveNearestZoneGap(rows, 40, ["audio"]), { kind: "gap", before: "music" });
    assert.deepEqual(resolveNearestZoneGap(rows, 100, ["audio"]), { kind: "gap", before: "music" });
    assert.deepEqual(resolveNearestZoneGap(rows, 140, ["audio"]), { kind: "gap" });

    assert.deepEqual(resolveNearestZoneGap(rows, 40, ["picture", "audio"]), { kind: "gap", before: "story" });
    assert.deepEqual(resolveNearestZoneGap(rows, 140, ["picture", "audio"]), { kind: "gap" });
  });

  it("resolveNearestZoneGap handles picture-only, audio-only, and empty timelines", () => {
    const story = makeTrack("story", "picture", "component");
    const music = makeTrack("music", "audio", "audio");

    assert.deepEqual(resolveNearestZoneGap(makeRows([story]), 35, ["audio"]), { kind: "gap" });
    assert.deepEqual(resolveNearestZoneGap(makeRows([music]), 65, ["picture"]), { kind: "gap", before: "music" });
    assert.deepEqual(resolveNearestZoneGap([], 50, ["picture"]), { kind: "gap" });
    assert.deepEqual(resolveNearestZoneGap([], 50, ["audio"]), { kind: "gap" });
  });

  it("always inserts a new track at drop position over incompatible tracks — never jumps to source or distant tracks", () => {
    const picExisting = makeTrack("pic-existing", "picture", "picture");
    const story = makeTrack("story", "picture", "component", {
      items: [makeClip("c1", "story", 0, 100)],
    });
    const memories = makeTrack("memories", "picture", "effect");
    const music = makeTrack("music", "audio", "audio");
    const rows = makeRows([picExisting, story, memories, music]); // [30..70], [70..110], [110..150], [150..190]

    // Even when `pic-existing` is empty and compatible, dragging a Bin image over `story` inserts right at `story`
    const isPictureMedia = (track: NleTimelineSceneTrack) =>
      matchesTimelineTrackRole(track, "picture", "picture", true);
    const binOverStoryBottom = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 100,
      allowedKinds: ["picture"],
      directTrack: story,
      directGap: undefined,
      isCompatible: isPictureMedia,
      canPlaceOnTrack: candidate => trackHasRoom(candidate, 0, 120),
    });
    assert.deepEqual(binOverStoryBottom, {
      target: { kind: "gap", before: "memories" },
      source: "insert-gap",
    });
    assert.deepEqual(toStudioDropDestination(binOverStoryBottom!.target), { gap: true, before: "memories" });

    // Even when `story` (source track) has room for `c1`, dragging `c1` onto `memories` inserts right at `memories` (never snaps back to `story`)
    const movingIds = new Set(["c1"]);
    const isComponent = (track: NleTimelineSceneTrack) => track.kind === "picture" && track.role === "component";
    const clipOverMemoriesBottom = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 140,
      allowedKinds: ["picture"],
      directTrack: memories,
      directGap: undefined,
      isCompatible: isComponent,
      canPlaceOnTrack: candidate => trackHasRoom(candidate, 0, 100, movingIds),
    });
    assert.deepEqual(clipOverMemoriesBottom, {
      target: { kind: "gap", before: "music" },
      source: "insert-gap",
    });

    // Dragging picture over `music` clamps to bottom of picture zone (before `music`)
    const overMusic = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 180,
      allowedKinds: ["picture"],
      directTrack: music,
      directGap: undefined,
      isCompatible: isPictureMedia,
      canPlaceOnTrack: () => true,
    });
    assert.deepEqual(overMusic, {
      target: { kind: "gap", before: "music" },
      source: "insert-gap",
    });
  });

  it("places directly on unlocked compatible track with room, and inserts a new track when occupied or locked", () => {
    const picFree = makeTrack("pic-free", "picture", "picture", {
      items: [makeClip("p1", "pic-free", 200, 100)],
    });
    const picLocked = makeTrack("pic-locked", "picture", "picture", { locked: true });
    const music = makeTrack("music", "audio", "audio");
    const rows = makeRows([picFree, picLocked, music]); // [30..70], [70..110], [110..150]
    const isPicture = (track: NleTimelineSceneTrack) => track.kind === "picture" && track.role === "picture";

    // Free space on unlocked compatible track -> direct-track
    const directFree = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 45,
      allowedKinds: ["picture"],
      directTrack: picFree,
      directGap: undefined,
      isCompatible: isPicture,
      canPlaceOnTrack: candidate => trackHasRoom(candidate, 0, 100),
    });
    assert.equal(directFree?.source, "direct-track");
    assert.deepEqual(directFree?.target, { kind: "track", track: "pic-free" });

    // Occupied space on compatible track -> insert-gap right above/below that track (never blocked)
    const directOccupied = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 60,
      allowedKinds: ["picture"],
      directTrack: picFree,
      directGap: undefined,
      isCompatible: isPicture,
      canPlaceOnTrack: candidate => trackHasRoom(candidate, 220, 100),
    });
    assert.deepEqual(directOccupied, {
      target: { kind: "gap", before: "pic-locked" },
      source: "insert-gap",
    });

    // Locked compatible track -> does not modify locked track; inserts new unlocked track adjacent to it
    const directLocked = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 80,
      allowedKinds: ["picture"],
      directTrack: picLocked,
      directGap: undefined,
      isCompatible: isPicture,
      canPlaceOnTrack: () => true,
    });
    assert.deepEqual(directLocked, {
      target: { kind: "gap", before: "pic-locked" },
      source: "insert-gap",
    });

    // Direct gap below audio clamps to picture zone boundary (before `music`)
    const clampedDirectGap = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 150,
      allowedKinds: ["picture"],
      directTrack: undefined,
      directGap: { before: undefined },
      isCompatible: isPicture,
      canPlaceOnTrack: () => true,
    });
    assert.deepEqual(clampedDirectGap, {
      target: { kind: "gap", before: "music" },
      source: "direct-gap",
    });

    // allowFallback=false (e.g. LUT or incompatible item effect) stays blocked
    const noFallback = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 130,
      allowedKinds: ["picture"],
      directTrack: music,
      directGap: undefined,
      isCompatible: isPicture,
      canPlaceOnTrack: () => false,
      allowFallback: false,
    });
    assert.equal(noFallback, undefined);
  });

  it("computes default media duration, audio/picture zone medium, and deferred drop revalidation consistently", () => {
    assert.equal(DEFAULT_MEDIA_PLACEMENT_SECONDS, 5);
    assert.equal(defaultMediaPlacementFrames({ numerator: 30, denominator: 1 }), 150);
    assert.equal(defaultMediaPlacementFrames({ numerator: 24000, denominator: 1001 }), 120);
    assert.deepEqual(defaultMediaPlacementTime({ numerator: 30, denominator: 1 }), {
      ticks: "150",
      timeBase: { numerator: 1, denominator: 30 },
    });
    const ordered = [
      { id: "p1", kind: "picture" as const },
      { id: "a1", kind: "audio" as const },
      { id: "a2", kind: "audio" as const },
    ];
    assert.equal(isAudioDropDestination(ordered, { track: "p1" }), false);
    assert.equal(isAudioDropDestination(ordered, { track: "a1" }), true);
    assert.equal(isAudioDropDestination(ordered, { gap: true, before: "a1" }), false); // picture-zone bottom boundary
    assert.equal(isAudioDropDestination(ordered, { gap: true, before: "a2" }), true);
    assert.equal(isAudioDropDestination(ordered, { gap: true }), true);
    assert.equal(resolveMediaDropMedium(ordered, { gap: true, before: "a2" }, { picture: true, audio: true }), "audio");
    assert.equal(resolveMediaDropMedium(ordered, { gap: true, before: "a1" }, { picture: true, audio: true }), "picture");
    assert.equal(resolveMediaDropMedium(ordered, { gap: true, before: "a2" }, { picture: true, audio: false }), "picture");

    // revalidateDropDestination clamps vanished picture track to picture zone (before a1), never leaking into audio zone
    const tracks = [
      makeTrack("p1", "picture", "picture"),
      makeTrack("a1", "audio", "audio"),
    ];
    assert.deepEqual(
      revalidateDropDestination(tracks, { track: "deleted-pic" }, ["picture"]),
      { gap: true, before: "a1" },
    );
    assert.deepEqual(
      revalidateDropDestination(tracks, { gap: true, before: "deleted-pic" }, ["picture"]),
      { gap: true, before: "a1" },
    );
    assert.deepEqual(
      revalidateDropDestination(tracks, { track: "p1" }, ["picture"], () => false),
      { gap: true, before: "p1" },
    );
  });
});
