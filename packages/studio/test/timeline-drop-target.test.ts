import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { NleTimelineSceneItem, NleTimelineSceneTrack } from "@hypit/nle/surface";
import {
  matchesTimelineTrackRole,
  resolveNearestZoneGap,
  resolveTimelineDropTarget,
  toStudioDropDestination,
  trackHasRoom,
  type TimelineTrackLayoutRow,
} from "../src/browser/nle/mediaDrag.js";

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

function makeRows(tracks: readonly NleTimelineSceneTrack[], rowHeight = 40, startY = 30): TimelineTrackLayoutRow[] {
  return tracks.map((track, index) => ({
    track,
    top: startY + index * rowHeight,
    bottom: startY + (index + 1) * rowHeight,
  }));
}

describe("timeline drop target resolution (single-owner)", () => {
  it("resolveNearestZoneGap maps top/bottom halves of tracks and clamps to allowed zones", () => {
    const story = makeTrack("story", "picture", "component");
    const memories = makeTrack("memories", "picture", "effect");
    const music = makeTrack("music", "audio", "audio");
    const rows = makeRows([story, memories, music]); // [30..70], [70..110], [110..150]

    // Top half of story (mid = 50) -> before story
    assert.deepEqual(resolveNearestZoneGap(rows, 40, ["picture"]), { kind: "gap", before: "story" });
    // Bottom half of story -> before memories
    assert.deepEqual(resolveNearestZoneGap(rows, 60, ["picture"]), { kind: "gap", before: "memories" });
    // Top half of memories (mid = 90) -> before memories
    assert.deepEqual(resolveNearestZoneGap(rows, 80, ["picture"]), { kind: "gap", before: "memories" });
    // Bottom half of memories -> before music (bottom of picture zone)
    assert.deepEqual(resolveNearestZoneGap(rows, 100, ["picture"]), { kind: "gap", before: "music" });
    // Pointer over bottom half of audio track (music, mid = 130) clamped to picture zone -> before music
    assert.deepEqual(resolveNearestZoneGap(rows, 145, ["picture"]), { kind: "gap", before: "music" });

    // Audio over picture tracks clamped to top of audio zone -> before music
    assert.deepEqual(resolveNearestZoneGap(rows, 40, ["audio"]), { kind: "gap", before: "music" });
    assert.deepEqual(resolveNearestZoneGap(rows, 100, ["audio"]), { kind: "gap", before: "music" });
    // Audio over bottom half of music -> end of audio zone (before: undefined)
    assert.deepEqual(resolveNearestZoneGap(rows, 140, ["audio"]), { kind: "gap" });

    // Audiovisual spans both picture and audio zones
    assert.deepEqual(resolveNearestZoneGap(rows, 40, ["picture", "audio"]), { kind: "gap", before: "story" });
    assert.deepEqual(resolveNearestZoneGap(rows, 140, ["picture", "audio"]), { kind: "gap" });
  });

  it("resolveNearestZoneGap handles picture-only, audio-only, and empty timelines", () => {
    const story = makeTrack("story", "picture", "component");
    const music = makeTrack("music", "audio", "audio");

    // Audio on picture-only timeline -> bottom of timeline (before: undefined)
    assert.deepEqual(resolveNearestZoneGap(makeRows([story]), 35, ["audio"]), { kind: "gap" });
    // Picture on audio-only timeline -> top of timeline (before: music)
    assert.deepEqual(resolveNearestZoneGap(makeRows([music]), 65, ["picture"]), { kind: "gap", before: "music" });
    // Empty timeline -> before: undefined
    assert.deepEqual(resolveNearestZoneGap([], 50, ["picture"]), { kind: "gap" });
    assert.deepEqual(resolveNearestZoneGap([], 50, ["audio"]), { kind: "gap" });
  });

  it("inserts a new track at drop position when timeline has zero compatible tracks (Bin drag)", () => {
    const story = makeTrack("story", "picture", "component");
    const memories = makeTrack("memories", "picture", "effect");
    const music = makeTrack("music", "audio", "audio");
    const rows = makeRows([story, memories, music]); // [30..70], [70..110], [110..150]
    const isPictureMedia = (track: NleTimelineSceneTrack) =>
      matchesTimelineTrackRole(track, "picture", "picture", true);

    // Dragging an image onto top half of `story` (component) -> gap before `story`
    const overStoryTop = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 42,
      allowedKinds: ["picture"],
      directTrack: story,
      directGap: undefined,
      isCompatible: isPictureMedia,
      hasRoom: candidate => trackHasRoom(candidate, 100, 120),
    });
    assert.deepEqual(overStoryTop, {
      target: { kind: "gap", before: "story" },
      source: "fallback-gap",
    });
    assert.deepEqual(toStudioDropDestination(overStoryTop!.target), { gap: true, before: "story" });

    // Dragging an image onto bottom half of `story` -> gap before `memories`
    const overStoryBottom = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 62,
      allowedKinds: ["picture"],
      directTrack: story,
      directGap: undefined,
      isCompatible: isPictureMedia,
      hasRoom: candidate => trackHasRoom(candidate, 100, 120),
    });
    assert.deepEqual(overStoryBottom, {
      target: { kind: "gap", before: "memories" },
      source: "fallback-gap",
    });

    // Dragging an image onto `music` (audio) -> clamped to bottom of picture zone (before `music`)
    const overMusic = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 140,
      allowedKinds: ["picture"],
      directTrack: music,
      directGap: undefined,
      isCompatible: isPictureMedia,
      hasRoom: candidate => trackHasRoom(candidate, 100, 120),
    });
    assert.deepEqual(overMusic, {
      target: { kind: "gap", before: "music" },
      source: "fallback-gap",
    });
  });

  it("prefers nearest unlocked compatible track when one has room, and falls back to gap when all are occupied", () => {
    const comp = makeTrack("story", "picture", "component", {
      items: [makeClip("c1", "story", 0, 100), makeClip("c2", "story", 100, 100)],
    });
    const fx = makeTrack("memories", "picture", "effect");
    const music = makeTrack("music", "audio", "audio");
    const rows = makeRows([comp, fx, music]); // [30..70], [70..110], [110..150]
    const movingIds = new Set(["c1"]);
    const isComponent = (track: NleTimelineSceneTrack) => track.kind === "picture" && track.role === "component";

    // Existing clip `c1` dragged onto `memories` at frame 20 (story is free when ignoring c1) -> fallback-track `story`
    const hasRoomAt20 = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 95,
      allowedKinds: ["picture"],
      directTrack: fx,
      directGap: undefined,
      isCompatible: isComponent,
      hasRoom: candidate => trackHasRoom(candidate, 20, 80, movingIds),
    });
    assert.equal(hasRoomAt20?.source, "fallback-track");
    assert.deepEqual(hasRoomAt20?.target, { kind: "track", track: "story" });
    assert.equal(hasRoomAt20?.track?.id, "story");

    // Existing clip `c1` dragged onto bottom half of `memories` at frame 120 (story occupied by c2) -> fallback-gap before `music`
    const occupiedAt120 = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 100,
      allowedKinds: ["picture"],
      directTrack: fx,
      directGap: undefined,
      isCompatible: isComponent,
      hasRoom: candidate => trackHasRoom(candidate, 120, 80, movingIds),
    });
    assert.deepEqual(occupiedAt120, {
      target: { kind: "gap", before: "music" },
      source: "fallback-gap",
    });
  });

  it("respects direct track, direct locked track, direct gap clamping, and allowFallback=false", () => {
    const picUnlocked = makeTrack("pic1", "picture", "picture");
    const picLocked = makeTrack("pic2", "picture", "picture", { locked: true });
    const music = makeTrack("music", "audio", "audio");
    const rows = makeRows([picUnlocked, picLocked, music]);
    const isPicture = (track: NleTimelineSceneTrack) => track.kind === "picture" && track.role === "picture";

    // Direct unlocked compatible track
    const direct = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 45,
      allowedKinds: ["picture"],
      directTrack: picUnlocked,
      directGap: undefined,
      isCompatible: isPicture,
      hasRoom: () => true,
    });
    assert.equal(direct?.source, "direct-track");
    assert.deepEqual(direct?.target, { kind: "track", track: "pic1" });

    // Direct locked compatible track must stay blocked (no fallback)
    const locked = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 85,
      allowedKinds: ["picture"],
      directTrack: picLocked,
      directGap: undefined,
      isCompatible: isPicture,
      hasRoom: () => true,
    });
    assert.equal(locked, undefined);

    // Direct gap below audio track clamps to picture zone boundary (before `music`)
    const clampedDirectGap = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 150,
      allowedKinds: ["picture"],
      directTrack: undefined,
      directGap: { before: undefined },
      isCompatible: isPicture,
      hasRoom: () => true,
    });
    assert.deepEqual(clampedDirectGap, {
      target: { kind: "gap", before: "music" },
      source: "direct-gap",
    });

    // allowFallback=false (e.g. LUT or incompatible item effect) stays blocked over incompatible track
    const noFallback = resolveTimelineDropTarget({
      layoutTracks: rows,
      pointerContentY: 130,
      allowedKinds: ["picture"],
      directTrack: music,
      directGap: undefined,
      isCompatible: isPicture,
      hasRoom: () => false,
      allowFallback: false,
    });
    assert.equal(noFallback, undefined);
  });

  it("single-owner invariant: both useAssetDrag and useItemGesture delegate exclusively to resolveTimelineDropTarget", async () => {
    const nleDir = join(process.cwd(), "packages/studio/src/browser/nle");
    const [assetDragSrc, itemGestureSrc] = await Promise.all([
      readFile(join(nleDir, "useAssetDrag.ts"), "utf8"),
      readFile(join(nleDir, "useItemGesture.ts"), "utf8"),
    ]);

    assert.match(assetDragSrc, /\bresolveTimelineDropTarget\s*\(/,
      "useAssetDrag.ts must resolve drop targets through resolveTimelineDropTarget");
    assert.match(itemGestureSrc, /\bresolveTimelineDropTarget\s*\(/,
      "useItemGesture.ts must resolve drop targets through resolveTimelineDropTarget");
    assert.doesNotMatch(assetDragSrc, /\bfindNearestAvailableTrack\b/,
      "useAssetDrag.ts must not bypass resolveTimelineDropTarget by calling findNearestAvailableTrack directly");
    assert.doesNotMatch(itemGestureSrc, /\bfindNearestAvailableTrack\b/,
      "useItemGesture.ts must not bypass resolveTimelineDropTarget by calling findNearestAvailableTrack directly");
  });
});
