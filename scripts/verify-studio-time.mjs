// Run with node --test scripts/verify-studio-time.mjs after pnpm build.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createNleProject, readNleProject, serializeNleProject } from "@hypit/nle";
import { projectNleTimeline } from "@hypit/nle/surface";
import { clampStudioTime, studioFrameTime } from "@hypit/nle/session/shared";
import { createTimelineTimeIndex } from "@hypit/nle/timeline";
import { compareExactTemporalValues } from "../packages/temporal/dist/algebra.js";
import { mediaItem, sec } from "./verify-render/harness.mjs";

function projectScene(editRate, hiddenEnd) {
  const project = createNleProject({ id: "time", name: "Time", editRate, canvas: { width: 1280, height: 720 } });
  const root = project.compositions[0];
  const tracks = [{ id: "video", kind: "picture", enabled: true, items: [mediaItem("visible", "assets/video.mp4", 0, 60)] }];
  if (hiddenEnd) {
    tracks.push({ id: "hidden", kind: "picture", enabled: false, items: [mediaItem("reference", "assets/ref.mp4", 0, hiddenEnd)] });
  }
  const saved = serializeNleProject({ ...project, compositions: [{ ...root, picture: { ...root.picture, tracks } }] });
  return projectNleTimeline(readNleProject(saved), { activeComposition: root.id, lockedTracks: new Set() });
}

for (const [numerator, denominator] of [[24000, 1001], [30000, 1001], [60000, 1001], [24, 1], [25, 1], [30, 1], [60, 1]]) {
  test(`Studio playback and authored end at ${numerator}/${denominator}`, () => {
    const rate = { numerator, denominator };
    const programme = projectScene(rate);
    const count = Math.ceil(60 * numerator / denominator);
    assert.equal(programme.programmeEndFrame, count);
    assert.deepEqual(clampStudioTime(sec(90), programme), studioFrameTime(count, rate));
    for (const end of [sec(306, 5), sec(2700001, 44100)]) {
      const scene = projectScene(rate, end);
      assert.equal(scene.programmeEndFrame, count);
      assert.equal(compareExactTemporalValues(clampStudioTime(sec(90), scene), end), 0);
      assert.equal(compareExactTemporalValues(clampStudioTime(sec(-1), scene), sec(0)), 0);
      const inside = sec(60001, 1000);
      assert.deepEqual(clampStudioTime(inside, scene), inside);
      const time = createTimelineTimeIndex({ scene, trimRanges: {}, rollRanges: {} });
      assert.equal(compareExactTemporalValues(time.at(scene.editEndFrame, 0, sec(0)), end), 0);
    }
    assert.throws(() => studioFrameTime(1.5, rate), /safe integer/);
  });
}
