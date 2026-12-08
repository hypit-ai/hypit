import assert from "node:assert/strict";
import test from "node:test";
import type { BlobRef } from "@hypit/protocol";

import {
  happywanEndpointsByModel,
  happywanModels,
  happywanPorts,
  sealHappyWanRequest,
} from "../src/index.js";
import { hypiHubMappings } from "../../provider-hypihub/src/mapping.js";
import { assertMappingCoversPorts } from "@hypit/generation";

const img: BlobRef = { kind: "blob", resource: "res_hw_img_1", size: 1024, mediaType: "image/png" };
const vid: BlobRef = { kind: "blob", resource: "res_hw_vid_1", size: 2048, mediaType: "video/mp4" };
const aud: BlobRef = { kind: "blob", resource: "res_hw_aud_1", size: 512, mediaType: "audio/mpeg" };

test("HappyWan and HappyWan Prime accept full API parameter matrix", () => {
  for (const model of happywanModels) {
    // T2V with all optional parameters
    const t2v = sealHappyWanRequest(model, {
      prompt: ["A golden retriever running on a sunny beach"],
      referenceTaskType: ["auto"],
      resolution: ["1080p"],
      aspectRatio: ["21:9"],
      duration: [45],
      generateAudio: [true],
      returnLastFrame: [true],
      outputFormat: ["mov"],
      watermark: [false],
    });
    assert.deepEqual(t2v.ports.duration, [45]);
    assert.deepEqual(t2v.ports.outputFormat, ["mov"]);
    assert.deepEqual(t2v.ports.returnLastFrame, [true]);

    // Smart duration (-1)
    const autoDur = sealHappyWanRequest(model, {
      prompt: ["Smart duration test"],
      duration: [-1],
      resolution: ["480p"],
      aspectRatio: ["adaptive"],
    });
    assert.deepEqual(autoDur.ports.duration, [-1]);

    // Last-frame-only without prompt
    const lastOnly = sealHappyWanRequest(model, {
      lastFrame: [{ role: "image", artifact: img }],
      aspectRatio: ["adaptive"],
    });
    assert.equal(lastOnly.ports.lastFrame?.length, 1);

    // First + last frame
    const firstLast = sealHappyWanRequest(model, {
      prompt: ["Bridge start to end"],
      firstFrame: [{ role: "image", artifact: img }],
      lastFrame: [{ role: "image", artifact: img }],
      resolution: ["720p"],
      duration: [2],
    });
    assert.equal(firstLast.ports.firstFrame?.length, 1);
    assert.equal(firstLast.ports.lastFrame?.length, 1);

    // Omni-modal reference up to 70 inputs (50 images + 10 videos + 10 audios)
    const omni = sealHappyWanRequest(model, {
      prompt: ["图1在视频1的场景中伴随音频1起舞"],
      referenceTaskType: ["reference"],
      referenceImage: Array.from({ length: 50 }, () => ({ role: "image" as const, artifact: img })),
      referenceVideo: Array.from({ length: 10 }, () => ({ role: "video" as const, artifact: vid })),
      referenceAudio: Array.from({ length: 10 }, () => ({ role: "audio" as const, artifact: aud })),
      duration: [10],
    });
    assert.equal(omni.ports.referenceImage?.length, 50);
    assert.equal(omni.ports.referenceVideo?.length, 10);
    assert.equal(omni.ports.referenceAudio?.length, 10);

    // Reference audio only
    const audioOnly = sealHappyWanRequest(model, {
      prompt: ["跟随音频1节奏"],
      referenceTaskType: ["reference"],
      referenceAudio: [{ role: "audio", artifact: aud }],
    });
    assert.equal(audioOnly.ports.referenceAudio?.length, 1);

    // Video edit (ratio=adaptive, duration=-1)
    const edit = sealHappyWanRequest(model, {
      prompt: ["将画面转换为黏土风格"],
      referenceTaskType: ["edit"],
      referenceVideo: [{ role: "video", artifact: vid }],
      aspectRatio: ["adaptive"],
      duration: [-1],
    });
    assert.deepEqual(edit.ports.referenceTaskType, ["edit"]);

    // Video extend (ratio=adaptive, explicit duration allowed)
    const extend = sealHappyWanRequest(model, {
      prompt: ["将视频1向后延长5秒"],
      referenceTaskType: ["extend"],
      referenceVideo: [{ role: "video", artifact: vid }],
      referenceImage: [{ role: "image", artifact: img }],
      aspectRatio: ["adaptive"],
      duration: [5],
    });
    assert.deepEqual(extend.ports.referenceTaskType, ["extend"]);
  }
});

test("HappyWan rejects invalid parameter combinations and media limits", () => {
  const endpoint = happywanEndpointsByModel["happywan"];
  // Neither prompt nor media
  assert.throws(() => endpoint.sealRequest({}), /requires a prompt or at least one media/);
  // Whitespace prompt
  assert.throws(() => endpoint.sealRequest({ prompt: ["   "] }), /non-whitespace/);
  // Frames + reference mutually exclusive
  assert.throws(() => endpoint.sealRequest({
    prompt: ["bad"],
    firstFrame: [{ role: "image", artifact: img }],
    referenceImage: [{ role: "image", artifact: img }],
  }));
  assert.throws(() => endpoint.sealRequest({
    prompt: ["bad"],
    lastFrame: [{ role: "image", artifact: img }],
    referenceVideo: [{ role: "video", artifact: vid }],
  }));
  // Over limits
  assert.throws(() => endpoint.sealRequest({
    prompt: ["too many images"],
    referenceImage: Array.from({ length: 51 }, () => ({ role: "image" as const, artifact: img })),
  }));
  assert.throws(() => endpoint.sealRequest({
    prompt: ["too many videos"],
    referenceVideo: Array.from({ length: 11 }, () => ({ role: "video" as const, artifact: vid })),
  }));
  assert.throws(() => endpoint.sealRequest({
    prompt: ["too many audios"],
    referenceAudio: Array.from({ length: 11 }, () => ({ role: "audio" as const, artifact: aud })),
  }));
  // Duration out of range
  assert.throws(() => endpoint.sealRequest({ prompt: ["short"], duration: [1] }));
  assert.throws(() => endpoint.sealRequest({ prompt: ["long"], duration: [46] }));
  // Edit constraints
  assert.throws(() => endpoint.sealRequest({
    prompt: ["edit"],
    referenceTaskType: ["edit"],
    referenceVideo: [{ role: "video", artifact: vid }],
    aspectRatio: ["16:9"],
  }), /adaptive/);
  assert.throws(() => endpoint.sealRequest({
    prompt: ["edit"],
    referenceTaskType: ["edit"],
    referenceVideo: [{ role: "video", artifact: vid }],
    duration: [5],
  }), /duration=-1/);
  assert.throws(() => endpoint.sealRequest({
    prompt: ["edit"],
    referenceTaskType: ["edit"],
    referenceImage: [{ role: "image", artifact: img }],
  }), /referenceVideo/);
  // Extend constraints
  assert.throws(() => endpoint.sealRequest({
    prompt: ["extend"],
    referenceTaskType: ["extend"],
    referenceVideo: [{ role: "video", artifact: vid }],
    aspectRatio: ["9:16"],
  }), /adaptive/);
  // Non-auto referenceTaskType on T2V / I2V
  assert.throws(() => endpoint.sealRequest({
    prompt: ["t2v"],
    referenceTaskType: ["reference"],
  }), /T2V and I2V must use auto/);
  // File size limits
  assert.throws(() => endpoint.sealRequest({
    prompt: ["big img"],
    firstFrame: [{ role: "image", artifact: { ...img, size: 31 * 1024 * 1024 } }],
  }), /30 MB/);
  assert.throws(() => endpoint.sealRequest({
    prompt: ["big vid"],
    referenceVideo: [{ role: "video", artifact: { ...vid, size: 201 * 1024 * 1024 } }],
  }), /200 MB/);
  assert.throws(() => endpoint.sealRequest({
    prompt: ["big aud"],
    referenceAudio: [{ role: "audio", artifact: { ...aud, size: 16 * 1024 * 1024 } }],
  }), /15 MB/);
});

test("HypiHub provider mappings cover every HappyWan and HappyWan Prime port", () => {
  for (const model of happywanModels) {
    const mapping = hypiHubMappings.find((item) => item.capability.module.name === "@hypit/happywan" && item.capability.name === model);
    assert.ok(mapping, `missing HypiHub mapping for ${model}`);
    assertMappingCoversPorts(happywanPorts[model], mapping);
  }
});
