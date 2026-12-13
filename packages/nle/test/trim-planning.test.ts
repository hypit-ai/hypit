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

  it("projects trim and roll ranges across a large 120-clip / 100-cut project in milliseconds instead of seconds", () => {
    const pictureClips: NleMediaPictureItem[] = [];
    const transitions = [];
    for (let i = 0; i < 80; i += 1) {
      pictureClips.push(makePictureClip(`v-${i}`, i * 60, 60, {
        sourceStart: 24,
        processes: [{
          id: `p-${i}`,
          operator: { package: "local/fx", symbol: "grain" },
          enabled: true,
          parameters: { amount: 0.25, seed: i, payload: "x".repeat(512) },
          controlTime: linearTime(60, 0),
        }],
      }));
      if (i > 0) {
        transitions.push({
          id: `tr-${i}`,
          outgoing: `v-${i - 1}`,
          incoming: `v-${i}`,
          operator: { package: "local/t", symbol: "dissolve" },
          duration: frame(i % 2 === 0 ? 12 : 13),
          enabled: true,
          parameters: {},
        });
      }
    }

    const audioClips: NleAudioItem[] = [];
    const crossfades = [];
    for (let i = 0; i < 40; i += 1) {
      audioClips.push(makeAudioClip(`a-${i}`, i * 120, 120, 24));
      if (i > 0) {
        crossfades.push({
          id: `xf-${i}`,
          outgoing: `a-${i - 1}`,
          incoming: `a-${i}`,
          duration: frame(15),
          curve: "equal-power" as const,
          enabled: true,
        });
      }
    }

    const project = sealNleProject({
      format: "hypit.nle-project",
      id: "proj-roll-stress",
      name: "Roll Stress",
      rootComposition: "root",
      editRate: { numerator: 24, denominator: 1 },
      compositions: [{
        id: "root",
        name: "Root",
        picture: {
          canvas: { width: 1920, height: 1080 },
          tracks: [{ id: "v1", name: "V1", role: "picture", enabled: true, items: pictureClips }],
          transitions,
        },
        audio: {
          buses: [],
          tracks: [{ id: "a1", name: "A1", enabled: true, gain: 1, items: audioClips }],
          crossfades,
        },
        groups: [],
      }],
    });

    const composition = project.compositions[0]!;
    const sourceBounds: NleSourceTimeBounds = { kind: "timed", duration: frame(240) };
    const sourceForItem = () => sourceBounds;

    const start = performance.now();
    const relations = indexCutRelations(composition);
    const picNeighbors = trimTrackNeighborLimits(composition.picture.tracks[0]!);
    const audNeighbors = trimTrackNeighborLimits(composition.audio.tracks[0]!);
    const meta = { isNested: false as const, relations };
    let computedRolls = 0;
    for (const item of pictureClips) {
      const limit = picNeighbors.get(item.id);
      projectTrimRange(project, composition, item, "start", project.editRate, sourceBounds, limit?.start, meta);
      projectTrimRange(project, composition, item, "end", project.editRate, sourceBounds, limit?.end, meta);
    }
    for (const item of audioClips) {
      const limit = audNeighbors.get(item.id);
      projectTrimRange(project, composition, item, "start", project.editRate, sourceBounds, limit?.start, meta);
      projectTrimRange(project, composition, item, "end", project.editRate, sourceBounds, limit?.end, meta);
    }
    for (let i = 1; i < pictureClips.length; i += 1) {
      const roll = projectRollRange(project, pictureClips[i - 1]!, pictureClips[i]!, sourceForItem, { composition, relations });
      if (roll !== undefined) computedRolls += 1;
    }
    for (let i = 1; i < audioClips.length; i += 1) {
      const roll = projectRollRange(project, audioClips[i - 1]!, audioClips[i]!, sourceForItem, { composition, relations });
      if (roll !== undefined) computedRolls += 1;
    }
    const elapsedMs = performance.now() - start;

    assert.equal(computedRolls, 79 + 39);
    assert.ok(elapsedMs < 150, `Expected <150ms for 120 clips & 118 cuts, got ${elapsedMs.toFixed(2)}ms`);
  });
});
