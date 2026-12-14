import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileHtmlPictureProgram } from "@hypit/picture-program";
import { openLocalRenderRuntime } from "../src/runtime.js";

describe("component runtime error attribution & frame scoping", () => {
  it("attributes canvas render exceptions with component id and frame without poisoning inactive healthy frames", async () => {
    const program = compileHtmlPictureProgram({
      id: "test-component-errors",
      frameRate: { numerator: 24, denominator: 1 },
      frameCount: 5,
      canvas: { width: 160, height: 90, background: "#000000" },
      root: {
        kind: "box",
        id: "root",
        spans: [{ startFrame: 0, endFrameExclusive: 5 }],
        style: [
          { name: "position", value: "absolute" },
          { name: "left", value: "0px" },
          { name: "top", value: "0px" },
          { name: "width", value: "160px" },
          { name: "height", value: "90px" },
        ],
        children: [
          {
            kind: "canvas",
            id: "track-1/healthy-bg:canvas",
            spans: [{ startFrame: 0, endFrameExclusive: 5 }],
            style: [
              { name: "position", value: "absolute" },
              { name: "left", value: "0px" },
              { name: "top", value: "0px" },
              { name: "width", value: "160px" },
              { name: "height", value: "90px" },
            ],
            program: {
              kind: "canvas",
              setup: `
                const ctx = canvas.getContext("2d");
                return () => {
                  ctx.fillStyle = "#114488";
                  ctx.fillRect(0, 0, canvas.width, canvas.height);
                };
              `,
            },
          },
          {
            kind: "canvas",
            id: "track-2/broken-portrait:canvas",
            spans: [{ startFrame: 1, endFrameExclusive: 2 }],
            style: [
              { name: "position", value: "absolute" },
              { name: "left", value: "0px" },
              { name: "top", value: "0px" },
              { name: "width", value: "160px" },
              { name: "height", value: "90px" },
            ],
            program: {
              kind: "canvas",
              setup: `
                return () => {
                  const missing = undefined;
                  return missing[0];
                };
              `,
            },
          },
          {
            kind: "canvas",
            id: "track-3/broken-setup:canvas",
            spans: [{ startFrame: 2, endFrameExclusive: 3 }],
            style: [
              { name: "position", value: "absolute" },
              { name: "left", value: "0px" },
              { name: "top", value: "0px" },
              { name: "width", value: "160px" },
              { name: "height", value: "90px" },
            ],
            program: {
              kind: "canvas",
              setup: `
                throw new Error("missing portrait binding in setup");
              `,
            },
          },
          {
            kind: "canvas",
            id: "track-4/broken-prepare:canvas",
            spans: [{ startFrame: 3, endFrameExclusive: 4 }],
            style: [
              { name: "position", value: "absolute" },
              { name: "left", value: "0px" },
              { name: "top", value: "0px" },
              { name: "width", value: "160px" },
              { name: "height", value: "90px" },
            ],
            program: {
              kind: "canvas",
              prepare: `
                throw new Error("async prepare missing asset");
              `,
              setup: `
                return () => {};
              `,
            },
          },
          {
            kind: "program",
            id: "track-5/broken-html:program",
            spans: [{ startFrame: 4, endFrameExclusive: 5 }],
            style: [
              { name: "position", value: "absolute" },
              { name: "left", value: "0px" },
              { name: "top", value: "0px" },
              { name: "width", value: "160px" },
              { name: "height", value: "90px" },
            ],
            program: {
              html: "<div>hello</div>",
              setup: `
                return () => {
                  const missing = undefined;
                  return missing[0];
                };
              `,
            },
          },
        ],
      },
    });

    const runtime = openLocalRenderRuntime();
    const capture = await runtime.video.openCapture!({ program, picture: { alpha: "opaque" } }, AbortSignal.timeout(60_000));
    try {
      // Frame 1 throws during canvas render with component id + stage + frame + original JS error.
      await assert.rejects(
        () => capture.captureFrames([1], AbortSignal.timeout(30_000)),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /track-2\/broken-portrait:canvas/);
          assert.match(error.message, /render/);
          assert.match(error.message, /frame 1/);
          assert.match(error.message, /Cannot read properties of undefined/);
          return true;
        },
      );

      // Frame 2 throws during canvas setup with component id + original error.
      await assert.rejects(
        () => capture.captureFrames([2], AbortSignal.timeout(30_000)),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /track-3\/broken-setup:canvas/);
          assert.match(error.message, /setup/);
          assert.match(error.message, /missing portrait binding in setup/);
          return true;
        },
      );

      // Frame 3 throws during async canvas prepare with component id + original error.
      await assert.rejects(
        () => capture.captureFrames([3], AbortSignal.timeout(30_000)),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /track-4\/broken-prepare:canvas/);
          assert.match(error.message, /prepare/);
          assert.match(error.message, /async prepare missing asset/);
          return true;
        },
      );

      // Frame 4 throws during HTML render with component id + stage + frame + original error.
      await assert.rejects(
        () => capture.captureFrames([4], AbortSignal.timeout(30_000)),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /track-5\/broken-html:program/);
          assert.match(error.message, /render/);
          assert.match(error.message, /frame 4/);
          assert.match(error.message, /Cannot read properties of undefined/);
          return true;
        },
      );

      // Frame 0 (where none of the broken components are active) MUST still capture cleanly!
      const healthy = await capture.captureFrames([0], AbortSignal.timeout(30_000));
      assert.equal(healthy.length, 1);
      assert.ok(healthy[0]!.byteLength > 0);
    } finally {
      await capture.close();
      await runtime.close();
    }
  });
});
