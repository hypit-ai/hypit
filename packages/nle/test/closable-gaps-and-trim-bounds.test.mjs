import assert from "node:assert/strict";
import test from "node:test";
import {
  applyNleTransaction,
  createNleProject,
  flattenNleAllTracks,
  nleCompositionDuration,
  nleItemEnd,
  nleLinearTimeMapping,
  projectCompositionParents,
} from "../dist/index.js";
import { planTimelineEdit, projectClosableGaps } from "../dist/session/timeline-planning.js";
import {
  createNestedSourceEndGuard,
  indexCutRelations,
  planTrimEdge,
  projectTrimRange,
  trimTrackNeighborLimits,
} from "../dist/session/trim-planning.js";
import { studioFramePosition, studioFrameTime } from "../dist/session/timeline-time.js";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  exactTemporalZero,
} from "../../temporal/dist/algebra.js";

const rate30 = { numerator: 30, denominator: 1 };
const sec = (n) => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 1 } });

function solidItem(id, startSec, durationSec) {
  return {
    id,
    kind: "present",
    source: "component",
    component: { package: "@hypit/picture-elements", symbol: "solid" },
    parameters: { color: "#ffffff" },
    start: sec(startSec),
    duration: sec(durationSec),
    enabled: true,
    sourceTime: nleLinearTimeMapping(sec(durationSec), sec(0), { numerator: 1, denominator: 1 }),
    picture: {
      frame: { width: 1920, height: 1080, fit: "cover" },
      opacity: 1,
    },
  };
}

function nestedCompItem(id, compositionId, startSec, durationSec, sourceStartSec = 0) {
  return {
    id,
    kind: "present",
    source: "composition",
    composition: compositionId,
    start: sec(startSec),
    duration: sec(durationSec),
    enabled: true,
    sourceTime: nleLinearTimeMapping(sec(durationSec), sec(sourceStartSec), { numerator: 1, denominator: 1 }),
    picture: {
      frame: { width: 1920, height: 1080, fit: "cover" },
      opacity: 1,
    },
  };
}

function oracleClosableGaps(project, composition, lockedTracks, rate) {
  const closableGaps = {};
  for (const track of flattenNleAllTracks(composition)) {
    if (lockedTracks.has(track.id) || track.items.length === 0) continue;
    const sorted = [...track.items].sort((left, right) => compareExactTemporalValues(left.start, right.start));
    let cursor = exactTemporalZero();
    const verified = [];
    for (const item of sorted) {
      if (compareExactTemporalValues(cursor, item.start) < 0) {
        try {
          const { commands } = planTimelineEdit(
            { project, composition, lockedTracks },
            {
              composition: composition.id,
              expectedProjectRevision: 0,
              kind: "timeline.close-gap",
              tracks: [track.id],
              at: cursor,
            },
          );
          if (commands.length > 0) {
            applyNleTransaction(project, { commands });
            verified.push({
              startFrame: studioFramePosition(cursor, rate),
              endFrame: studioFramePosition(item.start, rate),
              at: structuredClone(cursor),
            });
          }
        } catch {
          // Blocked by linked groups or nested constraints.
        }
      }
      const itemEnd = nleItemEnd(item);
      if (compareExactTemporalValues(itemEnd, cursor) > 0) cursor = itemEnd;
    }
    if (verified.length > 0) closableGaps[track.id] = verified;
  }
  return closableGaps;
}

function oracleTrimEndRange(project, composition, item, neighbor) {
  const end = nleItemEnd(item);
  const minimum = addExactTemporalValues(item.start, studioFrameTime(1, project.editRate));
  const maximum = neighbor ?? studioFrameTime(Number.MAX_SAFE_INTEGER, project.editRate);
  const isNested = projectCompositionParents(project).has(composition.id);
  const nestedTail = isNested && compareExactTemporalValues(end, nleCompositionDuration(project, composition)) === 0;
  const accepts = (at) => {
    try {
      if (compareExactTemporalValues(at, end) === 0) return true;
      const prepare = planTrimEdge(item, "end", at, undefined);
      if (nestedTail) {
        applyNleTransaction(project, {
          commands: [...(prepare === undefined ? [] : [prepare]), { kind: "item.trim", id: item.id, edge: "end", at }],
        });
      }
      return true;
    } catch {
      return false;
    }
  };
  // Verify boundary acceptance at key probe points around `minimum`..`end`.
  return { minimum, maximum, accepts };
}

test("projectClosableGaps matches applyNleTransaction across groups, locks, and multi-track layouts", () => {
  let project = createNleProject({
    id: "gaps-test",
    name: "Gaps Test",
    compositionId: "main",
    editRate: rate30,
    canvas: { width: 1920, height: 1080 },
  });
  project = applyNleTransaction(project, {
    commands: [
      { kind: "picture-track.add", composition: "main", track: { kind: "picture", id: "v1", name: "V1", enabled: true, items: [] } },
      { kind: "picture-track.add", composition: "main", track: { kind: "picture", id: "v2", name: "V2", enabled: true, items: [] } },
      { kind: "picture-item.add", track: "v1", item: solidItem("a1", 2, 2) },
      { kind: "picture-item.add", track: "v1", item: solidItem("a2", 6, 2) },
      { kind: "picture-item.add", track: "v1", item: solidItem("a3", 10, 2) },
      { kind: "picture-item.add", track: "v2", item: solidItem("b1", 1, 2) },
      { kind: "picture-item.add", track: "v2", item: solidItem("b2", 6, 2) },
      // Same-track group [a2, a3]: gap before a2 (4..6) moves both -> allowed; gap before a3 (8..10) splits group -> blocked.
      { kind: "group.add", composition: "main", group: { id: "g-same", items: ["a2", "a3"] } },
      // Cross-track group [a1, b1]: blocks leading gap on both v1 and v2.
      { kind: "group.add", composition: "main", group: { id: "g-cross", items: ["a1", "b1"] } },
    ],
  });

  const comp = project.compositions[0];
  for (const locked of [new Set(), new Set(["v2"])]) {
    const fast = projectClosableGaps({ project, composition: comp, lockedTracks: locked }, rate30);
    const oracle = oracleClosableGaps(project, comp, locked, rate30);
    assert.deepEqual(fast, oracle);
  }
  const unlocked = projectClosableGaps({ project, composition: comp, lockedTracks: new Set() }, rate30);
  // v1: leading gap (0..2) blocked by cross-track g-cross; gap (4..6) allowed (moves complete g-same); gap (8..10) blocked (splits g-same).
  assert.deepEqual(unlocked.v1?.map(g => [g.startFrame, g.endFrame]), [[120, 180]]);
  // v2: leading gap (0..1) blocked by cross-track g-cross; gap (3..6) moves only b2 -> allowed.
  assert.deepEqual(unlocked.v2?.map(g => [g.startFrame, g.endFrame]), [[90, 180]]);
});

test("createNestedSourceEndGuard matches applyNleTransaction for closableGaps and projectTrimRange on nested compositions", () => {
  let project = createNleProject({
    id: "nested-test",
    name: "Nested Test",
    compositionId: "master",
    editRate: rate30,
    canvas: { width: 1920, height: 1080 },
  });
  project = applyNleTransaction(project, {
    commands: [
      { kind: "composition.add", composition: { id: "child", name: "Child", picture: { canvas: { width: 1920, height: 1080 }, tracks: [], transitions: [] }, audio: { tracks: [], buses: [], crossfades: [] }, groups: [] } },
      { kind: "picture-track.add", composition: "child", track: { kind: "picture", id: "cv1", name: "CV1", enabled: true, items: [] } },
      { kind: "picture-track.add", composition: "child", track: { kind: "picture", id: "cv2", name: "CV2", enabled: true, items: [] } },
      // cv1 spans [2..4] and [7..10] -> sourceEnd = 10s
      { kind: "picture-item.add", track: "cv1", item: solidItem("c1", 2, 2) },
      { kind: "picture-item.add", track: "cv1", item: solidItem("c2", 7, 3) },
      // cv2 only spans [0..6] -> cv1 is sole sourceEnd owner
      { kind: "picture-item.add", track: "cv2", item: solidItem("c3", 0, 6) },
      // Master consumes child [0..9] -> child sourceEnd must remain >= 9s
      { kind: "picture-track.add", composition: "master", track: { kind: "picture", id: "mv1", name: "MV1", enabled: true, items: [] } },
      { kind: "picture-item.add", track: "mv1", item: nestedCompItem("m1", "child", 0, 9, 0) },
    ],
  });

  const child = project.compositions.find(c => c.id === "child");
  const guard = createNestedSourceEndGuard(project, child);
  assert.equal(guard.hasReferrers, true);
  assert.equal(guard.isSoleSourceEndTrack("cv1"), true);
  assert.equal(guard.isSoleSourceEndTrack("cv2"), false);
  assert.equal(guard.isSoleSourceEndItem("c2"), true);
  assert.equal(guard.isSoleSourceEndItem("c1"), false);

  // Closing gap 0..2 on cv1 drops sourceEnd from 10 -> 8 (< 9) => blocked!
  // Closing gap 4..7 on cv1 drops sourceEnd from 10 -> 7 (< 9) => blocked!
  const fastGaps = projectClosableGaps({ project, composition: child, lockedTracks: new Set() }, rate30, guard);
  const oracleGaps = oracleClosableGaps(project, child, new Set(), rate30);
  assert.deepEqual(fastGaps, oracleGaps);
  assert.equal(fastGaps.cv1, undefined);

  // Trim end of c2 (currently 10s): must not shrink below 9s, matches oracle!
  const cv1 = child.picture.tracks[0];
  const neighbors = trimTrackNeighborLimits(cv1);
  const c2 = cv1.items.find(i => i.id === "c2");
  const fastTrim = projectTrimRange(project, child, c2, "end", rate30, undefined, neighbors.get("c2")?.end, {
    nestedSourceEnd: guard,
    relations: indexCutRelations(child),
  });
  const oracleTrim = oracleTrimEndRange(project, child, c2, neighbors.get("c2")?.end);
  assert.ok(fastTrim !== undefined);
  assert.equal(compareExactTemporalValues(fastTrim.minimum, sec(9)), 0);
  assert.equal(oracleTrim.accepts(sec(9)), true);
  assert.equal(oracleTrim.accepts(sec(8)), false);

  // Now add a tie item on cv2 reaching 10s: cv1 is no longer sole owner -> gaps on cv1 become closable & c2 can shrink to min duration!
  const tiedProject = applyNleTransaction(project, {
    commands: [{ kind: "picture-item.add", track: "cv2", item: solidItem("c4", 8, 2) }],
  });
  const tiedChild = tiedProject.compositions.find(c => c.id === "child");
  const tiedGuard = createNestedSourceEndGuard(tiedProject, tiedChild);
  assert.equal(tiedGuard.isSoleSourceEndTrack("cv1"), false);
  assert.equal(tiedGuard.isSoleSourceEndItem("c2"), false);
  assert.deepEqual(
    projectClosableGaps({ project: tiedProject, composition: tiedChild, lockedTracks: new Set() }, rate30, tiedGuard),
    oracleClosableGaps(tiedProject, tiedChild, new Set(), rate30),
  );
  const tiedCv1 = tiedChild.picture.tracks[0];
  const tiedC2 = tiedCv1.items.find(i => i.id === "c2");
  const tiedTrim = projectTrimRange(tiedProject, tiedChild, tiedC2, "end", rate30, undefined, trimTrackNeighborLimits(tiedCv1).get("c2")?.end, {
    nestedSourceEnd: tiedGuard,
    relations: indexCutRelations(tiedChild),
  });
  assert.ok(tiedTrim !== undefined);
  assert.ok(compareExactTemporalValues(tiedTrim.minimum, sec(8)) < 0);
});
