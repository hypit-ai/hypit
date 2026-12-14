import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  computeH264TargetBitrate,
  H264_TARGET_BITRATE_1080P30,
  H264_TARGET_BITRATE_MAX_BPS,
  H264_TARGET_BITRATE_MIN_BPS,
} from "../src/video/index.js";

describe("Single-owner H.264 target bitrate computation", () => {
  it("matches baseline 1080p@30fps tiers exactly", () => {
    assert.equal(computeH264TargetBitrate("draft", 1920, 1080, 30), H264_TARGET_BITRATE_1080P30.draft);
    assert.equal(computeH264TargetBitrate("standard", 1920, 1080, 30), H264_TARGET_BITRATE_1080P30.standard);
    assert.equal(computeH264TargetBitrate("high", 1920, 1080, 30), H264_TARGET_BITRATE_1080P30.high);
  });

  it("scales proportionally with pixel area and frame rate", () => {
    assert.equal(computeH264TargetBitrate("standard", 1920, 1080, 24), 11_200_000);
    assert.equal(computeH264TargetBitrate("standard", 1920, 1080, 60), 28_000_000);
    assert.equal(computeH264TargetBitrate("standard", 3840, 2160, 30), 56_000_000);
    assert.equal(computeH264TargetBitrate("high", 1920, 1080, 24), 20_800_000);
  });

  it("clamps low-resolution and ultra-high-resolution bitrates within [1.5 Mbps, 100 Mbps]", () => {
    assert.equal(computeH264TargetBitrate("draft", 320, 180, 12), H264_TARGET_BITRATE_MIN_BPS);
    assert.equal(computeH264TargetBitrate("high", 3840, 2160, 60), H264_TARGET_BITRATE_MAX_BPS);
    assert.equal(computeH264TargetBitrate("standard", 7680, 4320, 60), H264_TARGET_BITRATE_MAX_BPS);
  });

  it("is owned exclusively by @hypit/picture-program/video (no duplicated tables in render-local or studio)", async () => {
    const hardwareSrc = await readFile(join(import.meta.dirname, "../../render-local/src/hardware.ts"), "utf8");
    const exportSrc = await readFile(join(import.meta.dirname, "../../studio/src/browser/nle/ExportVideo.tsx"), "utf8");
    assert.equal(hardwareSrc.includes("hardwareBitrate1080p30"), false);
    assert.equal(exportSrc.includes("computeVideoBitrateBps"), false);
    assert.equal(exportSrc.includes("mbps1080p30"), false);
    assert.equal(exportSrc.includes("computeH264TargetBitrate"), true);
  });
});
