import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  applyNleTransaction,
  sealNleProject,
  type NleMediaPictureItem,
  type NleProject,
} from "../src/index.js";
import { orderNleTimelineTracks } from "../src/surface/index.js";
import { planTimelineDrop } from "../src/session/timeline-planning.js";

const frame = (n: number): ExactTemporalValue => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 24 } });

const linearTime = (durationFrames: number) => ({
  pieces: [{
    target: { start: frame(0), end: frame(durationFrames) },
    sourceAtStart: frame(0),
    rate: { numerator: 1, denominator: 1 },
  }],
});

const layout = { x: 0, y: 0, width: 1280, height: 720, fit: "contain" as const };

function makePictureClip(id: string, startFrames: number, durationFrames: number): NleMediaPictureItem {
  return {
    id,
    kind: "present",
    source: "media",
    asset: { path: `assets/${id}.media.json` },
    start: frame(startFrames),
    duration: frame(durationFrames),
    enabled: true,
    sourceTime: linearTime(durationFrames),
    picture: { layout },
  };
}

function makeProject(): NleProject {
  return sealNleProject({
    format: "hypit.nle-project",
    id: "drop-test",
    name: "Drop Test",
    rootComposition: "main",
    editRate: { numerator: 24, denominator: 1 },
    compositions: [{
      id: "main",
      name: "Main",
      picture: {
        canvas: { width: 1280, height: 720 },
        tracks: [
          // Authored bottom-to-top; orderNleTimelineTracks displays top-to-bottom:
          // [pic-far, fx, pic-source, music]
          { id: "pic-source", role: "picture", enabled: true, items: [makePictureClip("c1", 0, 48), makePictureClip("c2", 48, 48)] },
          { id: "fx", role: "effect", enabled: true, items: [] },
          { id: "pic-far", role: "picture", enabled: true, items: [] },
        ],
        transitions: [],
      },
      audio: {
        buses: [],
        tracks: [{ id: "music", enabled: true, gain: 1, items: [] }],
        crossfades: [],
      },
      groups: [],
    }],
  });
}

describe("planTimelineDrop single-owner direct-or-insert policy", () => {
  it("inserts a new track when targeting an incompatible track instead of snapping back to source track", () => {
    const project = makeProject();
    const composition = project.compositions[0]!;
    const result = planTimelineDrop(
      { project, composition, lockedTracks: new Set() },
      {
        kind: "timeline.drop",
        composition: "main",
        expectedProjectRevision: 1,
        anchor: "c1",
        items: ["c1"],
        delta: frame(0),
        target: { kind: "track", track: "fx" },
      },
    );
    assert.ok(result.commands.some(cmd => cmd.kind === "picture-track.add"),
      "expected a new picture track to be added instead of falling back to pic-source");
    assert.ok("gap" in result.destination, `expected gap destination, got ${JSON.stringify(result.destination)}`);
    const next = applyNleTransaction(project, { commands: result.commands });
    const rows = orderNleTimelineTracks(next.compositions[0]!).map(row => row.track.id);
    assert.equal(rows.indexOf(result.anchorTrack), rows.indexOf("fx") - 1);
  });

  it("inserts a new track when targeting an occupied compatible track instead of jumping to a distant empty track", () => {
    const project = makeProject();
    const composition = project.compositions[0]!;
    // Move c1 by +48 frames onto pic-source (occupied by c2). pic-far is empty and compatible,
    // but anchor MUST insert a new track right at pic-source rather than jumping to pic-far.
    const result = planTimelineDrop(
      { project, composition, lockedTracks: new Set() },
      {
        kind: "timeline.drop",
        composition: "main",
        expectedProjectRevision: 1,
        anchor: "c1",
        items: ["c1"],
        delta: frame(48),
        target: { kind: "track", track: "pic-source" },
      },
    );
    assert.notEqual(result.anchorTrack, "pic-far", "anchor must not jump to distant compatible track pic-far");
    assert.ok(result.commands.some(cmd => cmd.kind === "picture-track.add"), "expected a new picture track at pic-source");
    assert.ok("gap" in result.destination);
  });

  it("inserts a new unlocked track when targeting a locked compatible track instead of snapping back", () => {
    const project = makeProject();
    const composition = project.compositions[0]!;
    const result = planTimelineDrop(
      { project, composition, lockedTracks: new Set(["pic-far"]) },
      {
        kind: "timeline.drop",
        composition: "main",
        expectedProjectRevision: 1,
        anchor: "c1",
        items: ["c1"],
        delta: frame(0),
        target: { kind: "track", track: "pic-far" },
      },
    );
    assert.notEqual(result.anchorTrack, "pic-source", "must not snap back to source track");
    assert.notEqual(result.anchorTrack, "pic-far", "must not modify locked track");
    assert.ok(result.commands.some(cmd => cmd.kind === "picture-track.add"));
  });

  it("keeps zero-delta drop onto the same track as a clean no-op", () => {
    const project = makeProject();
    const composition = project.compositions[0]!;
    const result = planTimelineDrop(
      { project, composition, lockedTracks: new Set() },
      {
        kind: "timeline.drop",
        composition: "main",
        expectedProjectRevision: 1,
        anchor: "c1",
        items: ["c1"],
        delta: frame(0),
        target: { kind: "track", track: "pic-source" },
      },
    );
    assert.equal(result.commands.length, 0);
    assert.deepEqual(result.destination, { track: "pic-source" });
  });
});
