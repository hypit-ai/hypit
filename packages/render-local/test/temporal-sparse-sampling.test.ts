import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileHtmlPictureProgram, type HtmlPictureElement } from "@hypit/picture-program";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { openLocalRenderRuntime } from "../src/runtime.js";

function exactSec(num: number, den = 24): ExactTemporalValue {
  return { ticks: String(num), timeBase: { numerator: 1, denominator: den } };
}

function buildMotionBlurProgram(outputFrames?: readonly number[]) {
  const totalFrames = 21;
  const frames = outputFrames ?? Array.from({ length: totalFrames }, (_, i) => i);
  const frameCount = frames.length;
  const controlPositions = {
    time: frames.map(f => exactSec(f, 24)),
  };

  // Spatial transform driven by controlPosition("time", frame) + fast motion inside a temporal node.
  const movingBox: HtmlPictureElement = {
    kind: "canvas",
    id: "moving-bar:canvas",
    spans: [{ startFrame: 0, endFrameExclusive: frameCount }],
    style: [
      { name: "position", value: "absolute" },
      { name: "left", value: "0px" },
      { name: "top", value: "0px" },
      { name: "width", value: "200px" },
      { name: "height", value: "80px" },
    ],
    controlPositions,
    program: {
      kind: "canvas",
      setup: `
        const ctx = canvas.getContext("2d");
        return (_time, _density, renderCtx) => {
          const ctrl = context.controlPosition("time", renderCtx.frame);
          const t = ctrl ? (Number(ctrl.ticks) * ctrl.timeBase.numerator / ctrl.timeBase.denominator) : 0;
          const x = Math.round(10 + t * 240);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = "#ff4422";
          ctx.fillRect(x, 15, 24, 50);
        };
      `,
    },
  };

  const spatialMoving: HtmlPictureElement = {
    kind: "spatial",
    id: "lens-pan:spatial",
    spans: [{ startFrame: 0, endFrameExclusive: frameCount }],
    style: [
      { name: "position", value: "absolute" },
      { name: "left", value: "0px" },
      { name: "top", value: "0px" },
      { name: "width", value: "200px" },
      { name: "height", value: "80px" },
    ],
    controlPositions,
    spatial: {
      evaluate: `
        return (frame) => {
          const ctrl = context.controlPosition("time", frame);
          const t = ctrl ? (Number(ctrl.ticks) * ctrl.timeBase.numerator / ctrl.timeBase.denominator) : 0;
          const tx = t * 60;
          return {
            transform: [1, 0, 0, 0,  0, 1, 0, 0,  0, 0, 1, 0,  tx, 0, 0, 1],
          };
        };
      `,
    },
    content: movingBox,
  };

  return compileHtmlPictureProgram({
    id: `temporal-sparse-${outputFrames ? outputFrames.join("-") : "dense"}`,
    frameRate: { numerator: 24, denominator: 1 },
    frameCount,
    ...(outputFrames === undefined ? {} : { outputFrames, outputFrameCount: totalFrames }),
    canvas: { width: 200, height: 80, background: "#000000" },
    root: {
      kind: "temporal",
      id: "motion-blur:temporal",
      spans: [{ startFrame: 0, endFrameExclusive: frameCount }],
      style: [
        { name: "position", value: "absolute" },
        { name: "left", value: "0px" },
        { name: "top", value: "0px" },
        { name: "width", value: "200px" },
        { name: "height", value: "80px" },
      ],
      temporal: {
        samples: 7,
        shutter: 174 / 360,
        anchor: "centered",
      },
      content: spatialMoving,
    },
  });
}

describe("temporal motion blur on sparse frame extraction", () => {
  it("renders frame 10 identically across dense, contiguous-neighborhood, and sparse-expanded compilations", async () => {
    const runtime = openLocalRenderRuntime();
    try {
      const captureOne = async (outputFrames: readonly number[] | undefined, targetFrame: number) => {
        const program = buildMotionBlurProgram(outputFrames);
        const ordinal = outputFrames === undefined ? targetFrame : outputFrames.indexOf(targetFrame);
        assert.ok(ordinal >= 0);
        const cap = await runtime.video.openCapture!({ program, picture: { alpha: "opaque" } }, AbortSignal.timeout(60_000));
        try {
          const [png] = await cap.captureFrames([ordinal], AbortSignal.timeout(30_000));
          assert.ok(png && png.byteLength > 0);
          return Buffer.from(png);
        } finally {
          await cap.close();
        }
      };

      const dense10 = await captureOne(undefined, 10);
      const contiguous10 = await captureOne([9, 10, 11], 10);
      const expandedSparse10 = await captureOne([3, 4, 5, 9, 10, 11, 15, 16, 17], 10);

      assert.equal(contiguous10.equals(dense10), true, "contiguous [9,10,11] must match full dense frame 10 byte-for-byte");
      assert.equal(expandedSparse10.equals(dense10), true, "expanded sparse [3,4,5,9,10,11,15,16,17] must match full dense frame 10 byte-for-byte");

      // Even without neighbor expansion, a raw sparse request [4, 10, 16] must NOT blow up shutter offsets by 6x
      // or fall back to frame 0 (which previously produced ghosting at x=10).
      const rawSparse10 = await captureOne([4, 10, 16], 10);
      const rawSingle10 = await captureOne([10], 10);
      assert.equal(rawSparse10.equals(rawSingle10), true, "raw sparse [4,10,16] must not depend on spacing of sibling frames vs [10]");
    } finally {
      await runtime.close();
    }
  });
});
