import assert from "node:assert/strict";
import test from "node:test";
import { assertMappingCoversPorts } from "@hypit/generation";
import type { BlobRef, CanonicalValue } from "@hypit/protocol";
import { minimaxH3Ports, sealMinimaxH3Request } from "@hypit/minimax-h3";
import { seedancePorts, sealSeedanceRequest } from "@hypit/seedance";

import { seedVideoMappings } from "../src/mapping.js";
import { seedVideoRouteForCapability } from "../src/routes.js";

const image: BlobRef = { kind: "blob", resource: "res_sv_img_1", size: 3, mediaType: "image/png" };
const video: BlobRef = { kind: "blob", resource: "res_sv_vid_1", size: 4, mediaType: "video/mp4" };
const resolve = async (blob: BlobRef) => `https://cdn.example/${blob.resource}`;
const MINIMAX = { name: "@hypit/minimax-h3", version: "1" };
const SEEDANCE = { name: "@hypit/seedance", version: "1" };
const route = (module: { name: string; version: string }, name: string) => seedVideoRouteForCapability({ module, name })!;

test("every SeedVideo mapping covers its Hypit model ports", () => {
  const tables = { "minimax-h3": minimaxH3Ports, "seedance-2.5": seedancePorts["seedance-2.5"] };
  for (const mapping of seedVideoMappings) {
    assertMappingCoversPorts(tables[mapping.capability.name as keyof typeof tables], mapping);
  }
});

test("MiniMax H3 maps to hailuo-h3 with images and reference videos", async () => {
  const request = sealMinimaxH3Request({
    prompt: ["Follow the wink timing from the reference video"],
    duration: [10],
    aspectRatio: ["9:16"],
    referenceImage: [{ role: "image", artifact: image }],
    referenceVideo: [{ role: "video", artifact: video }],
  });
  const body = await route(MINIMAX, "minimax-h3").prepare(request as unknown as CanonicalValue).compile(resolve);
  assert.deepEqual(body, {
    model: "hailuo-h3",
    prompt: "Follow the wink timing from the reference video",
    resolution: "720p",
    duration: 10,
    aspect_ratio: "9:16",
    images: ["https://cdn.example/res_sv_img_1"],
    videos: ["https://cdn.example/res_sv_vid_1"],
  });
});

test("Seedance 2.5 maps to seedance-2.5-pro-flat and rejects durations above 30s", async () => {
  const valid = sealSeedanceRequest("seedance-2.5", {
    prompt: ["remake"],
    firstFrame: [{ role: "image", artifact: image, fields: { personReference: true } }],
    resolution: ["720p"],
    aspectRatio: ["adaptive"],
    duration: [15],
    generateAudio: [true],
    webSearch: [false],
  });
  const body = await route(SEEDANCE, "seedance-2.5").prepare(valid as unknown as CanonicalValue).compile(resolve);
  assert.equal(body.model, "seedance-2.5-pro-flat");
  assert.equal(body.aspect_ratio, "9:16");
  assert.equal(body.duration, 15);

  const tooLong = sealSeedanceRequest("seedance-2.5", {
    prompt: ["too long"],
    duration: [45],
  });
  const support = route(SEEDANCE, "seedance-2.5").supports({
    capability: { module: SEEDANCE, name: "seedance-2.5" },
    returns: route(SEEDANCE, "seedance-2.5").returns,
    constraints: tooLong as unknown as CanonicalValue,
  });
  assert.equal(support.status, "unsupported");
});
