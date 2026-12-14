import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  subtractExactTemporalValues,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  applyNleTransaction,
  sealNleProject,
  type NleAudioItem,
  type NleMediaPictureItem,
  type NleProject,
  type NleSourceTimeBounds,
} from "../src/index.js";
import {
  indexCutRelations,
  prepareRoll,
  projectRollRange,
  projectTrimRange,
  trimTrackNeighborLimits,
} from "../src/session/trim-planning.js";
import { studioPointerTimeBase } from "../src/session/timeline-time.js";

const frame = (n: number): ExactTemporalValue => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 24 } });
const onePointerTick: ExactTemporalValue = { ticks: "1", timeBase: { numerator: 1, denominator: studioPointerTimeBase } };

const linearTime = (durationFrames: number, sourceStartFrames = 0, rateNum = 1, rateDen = 1) => ({
  pieces: [{
    target: { start: frame(0), end: frame(durationFrames) },
    sourceAtStart: frame(sourceStartFrames),
    rate: { numerator: rateNum, denominator: rateDen },
  }],
});

const layout = { x: 0, y: 0, width: 1280, height: 720, fit: "contain" as const };

function makePictureClip(
  id: string,
  startFrames: number,
  durationFrames: number,
  options: {
    readonly sourceStart?: number;
    readonly rateNum?: number;
    readonly rateDen?: number;
    readonly processes?: NleMediaPictureItem["picture"]["processes"];
  } = {},
): NleMediaPictureItem {
  return {
    id,
    kind: "present",
    source: "media",
    asset: { path: `assets/${id}.media.json` },
    start: frame(startFrames),
    duration: frame(durationFrames),
    enabled: true,
    sourceTime: linearTime(durationFrames, options.sourceStart ?? 0, options.rateNum ?? 1, options.rateDen ?? 1),
    picture: {
      layout,
      ...(options.processes === undefined ? {} : { processes: options.processes }),
    },
  };
}

function makeAudioClip(
  id: string,
  startFrames: number,
  durationFrames: number,
  sourceStart = 0,
): NleAudioItem {
  return {
    id,
    kind: "present",
    source: "media",
    asset: { path: `assets/${id}.media.json` },
    start: frame(startFrames),
    duration: frame(durationFrames),
    enabled: true,
    sourceTime: linearTime(durationFrames, sourceStart),
    gain: 1,
  };
}

function canApplyRoll(
  project: NleProject,
  left: NleMediaPictureItem | NleAudioItem,
  right: NleMediaPictureItem | NleAudioItem,
  at: ExactTemporalValue,
  sourceForItem: (item: { readonly id: string }) => NleSourceTimeBounds | undefined,
): boolean {
  try {
    applyNleTransaction(project, { commands: prepareRoll(left, right, at, sourceForItem) });
    return true;
  } catch {
    return false;
  }
}

describe("projectRollRange local validation", () => {
  it("matches applyNleTransaction to the exact pointer tick across chained transitions, odd durations, source bounds, retimed clips, and process activeRanges", () => {
    const clipA = makePictureClip("a", 0, 96, { sourceStart: 24 });
    const clipB = makePictureClip("b", 96, 96, {
      sourceStart: 48,
      rateNum: 3,
      rateDen: 2,
      processes: [{
        id: "proc-b",
        operator: { package: "local/color", symbol: "grade" },
        enabled: true,
        parameters: { gain: 1.1 },
        activeRange: { start: frame(12), end: frame(84) },
        controlTime: linearTime(72, 0),
      }],
    });
    const clipC = makePictureClip("c", 192, 96, { sourceStart: 12 });
    const clipD = makePictureClip("d", 288, 72, { sourceStart: 0 });
    const audio1 = makeAudioClip("au1", 0, 120, 0);
    const audio2 = makeAudioClip("au2", 120, 120, 48);

    const project = sealNleProject({
      format: "hypit.nle-project",
      id: "proj-roll-eq",
      name: "Roll Equivalence",
      rootComposition: "root",
      editRate: { numerator: 24, denominator: 1 },
      compositions: [{
        id: "root",
        name: "Root",
        picture: {
          canvas: { width: 1280, height: 720 },
          tracks: [{
            id: "v1",
            name: "V1",
            role: "picture",
            enabled: true,
            items: [clipA, clipB, clipC, clipD],
          }],
          transitions: [
            { id: "tr1", outgoing: "a", incoming: "b", operator: { package: "local/t", symbol: "dissolve" }, duration: frame(24), enabled: true, parameters: {} },
            { id: "tr2", outgoing: "b", incoming: "c", operator: { package: "local/t", symbol: "dissolve" }, duration: frame(25), enabled: true, parameters: {} },
            { id: "tr3", outgoing: "c", incoming: "d", operator: { package: "local/t", symbol: "dissolve" }, duration: frame(24), enabled: true, parameters: {} },
          ],
        },
        audio: {
          buses: [],
          tracks: [{
            id: "a1",
            name: "A1",
            enabled: true,
            gain: 1,
            items: [audio1, audio2],
          }],
          crossfades: [
            { id: "xf1", outgoing: "au1", incoming: "au2", duration: frame(18), curve: "equal-power", enabled: true },
          ],
        },
        groups: [],
      }],
    });

    const sources = new Map<string, NleSourceTimeBounds>([
      ["a", { kind: "timed", duration: frame(144) }],
      ["b", { kind: "timed", duration: frame(240) }],
      ["c", { kind: "constant" }],
      ["d", { kind: "timed", duration: frame(72) }],
      ["au1", { kind: "timed", duration: frame(160) }],
      ["au2", { kind: "timed", duration: frame(240) }],
    ]);
    const sourceForItem = (item: { readonly id: string }) => sources.get(item.id);
    const composition = project.compositions[0]!;
    const relations = indexCutRelations(composition);

    const pairs: Array<readonly [NleMediaPictureItem | NleAudioItem, NleMediaPictureItem | NleAudioItem, string]> = [
      [clipA, clipB, "tr1"],
      [clipB, clipC, "tr2 (odd 25f duration + chained before/after + activeRange process + constant right)"],
      [clipC, clipD, "tr3 (zero right source headroom)"],
      [audio1, audio2, "xf1 (audio crossfade)"],
    ];

    for (const [left, right, label] of pairs) {
      const range = projectRollRange(project, left, right, sourceForItem, { composition, relations });
      assert.ok(range !== undefined, `Expected roll range for ${label}`);
      assert.equal(
        canApplyRoll(project, left, right, range.minimum, sourceForItem),
        true,
        `${label}: minimum must be accepted by applyNleTransaction`,
      );
      assert.equal(
        canApplyRoll(project, left, right, range.maximum, sourceForItem),
        true,
        `${label}: maximum must be accepted by applyNleTransaction`,
      );
      // Stepping 1 pointer tick past either boundary must be rejected by applyNleTransaction
      // (unless already at current cut where 0 movement is allowed).
      const beforeMin = subtractExactTemporalValues(range.minimum, onePointerTick);
      if (compareExactTemporalValues(beforeMin, left.start) >= 0) {
        assert.equal(
          canApplyRoll(project, left, right, beforeMin, sourceForItem),
          false,
          `${label}: 1 tick before minimum must be rejected by applyNleTransaction`,
        );
      }
      const afterMax = addExactTemporalValues(range.maximum, onePointerTick);
      assert.equal(
        canApplyRoll(project, left, right, afterMax, sourceForItem),
        false,
        `${label}: 1 tick past maximum must be rejected by applyNleTransaction`,
      );
    }
  });
});
