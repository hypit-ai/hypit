import assert from "node:assert/strict";
import test from "node:test";

import { blobTypes } from "@hypit/hypit/blob";
import { parseStructuredElement } from "@hypit/markup";
import type { StructuredSurfaceHandler, SurfaceResolvedReference } from "@hypit/hypit/markup";
import { textTypes } from "@hypit/hypit/text";

import {
  decodeHappyWanFrameVideoSurface,
  decodeHappyWanReferenceVideoSurface,
  decodeHappyWanTextVideoSurface,
} from "../src/index.js";

const refs = new Map<string, SurfaceResolvedReference>([
  ["brief", {
    path: "brief",
    ref: { kind: "component-output", component: "brief-step", output: "text" },
    type: textTypes.text,
  }],
  ...["first.image", "last.image", "subject.image", "clip.video", "bgm.audio"].map((path) => [path, {
    path,
    ref: { kind: "component-output" as const, component: path.split(".")[0]!, output: path.split(".")[1]! },
    type: blobTypes.blob,
  }] as const),
]);

async function decode(source: string, handler: StructuredSurfaceHandler) {
  const element = parseStructuredElement({ name: "happywan.svml", text: source }, 0).element;
  return await handler({
    sourceName: "happywan.svml",
    element,
    resolveReference: (path) => refs.get(path),
    resolveAsset: () => { throw new Error("no asset"); },
  });
}

test("HappyWan TextVideo decodes standard and prime with all parameters", async () => {
  const res = await decode(
    '<hw:TextVideo id="intro" model="happywan-prime" prompt={brief} duration="10" resolution="1080p" aspect-ratio="21:9" generate-audio="false" return-last-frame="true" output-format="mov" watermark="true"/>',
    decodeHappyWanTextVideoSurface,
  );
  assert.deepEqual(res.components[0]?.outputs, { video: "intro.video" });
  const draft = (res.records[0]?.value as { kind: "inline"; value: { ports: Record<string, unknown> } }).value.ports;
  assert.deepEqual(draft.duration, [10]);
  assert.deepEqual(draft.resolution, ["1080p"]);
  assert.deepEqual(draft.aspectRatio, ["21:9"]);
  assert.deepEqual(draft.generateAudio, [false]);
  assert.deepEqual(draft.returnLastFrame, [true]);
  assert.deepEqual(draft.outputFormat, ["mov"]);
  assert.deepEqual(draft.watermark, [true]);
});

test("HappyWan FrameVideo supports last-frame-only without prompt and first+last frame", async () => {
  const lastOnly = await decode(
    '<hw:FrameVideo id="end-anchor" model="standard" last-frame={last.image} aspect-ratio="adaptive" duration="-1"/>',
    decodeHappyWanFrameVideoSurface,
  );
  assert.deepEqual(lastOnly.components[0]?.outputs, { video: "end-anchor.video" });
  assert.equal(lastOnly.components[0]?.inputs["prompt:text"], undefined);

  const both = await decode(
    '<hw:FrameVideo id="bridge" model="prime" prompt={brief} first-frame={first.image} last-frame={last.image} duration="5"/>',
    decodeHappyWanFrameVideoSurface,
  );
  assert.equal(both.records.length, 3); // draft + 2 frame bindings

  await assert.rejects(
    decode('<hw:FrameVideo id="none" prompt={brief}/>', decodeHappyWanFrameVideoSurface),
    /requires first-frame, last-frame, or both/,
  );
});

test("HappyWan ReferenceVideo supports omni-modal reference, edit, and extend", async () => {
  const omni = await decode(
    '<hw:ReferenceVideo id="omni" model="happywan" prompt={brief} reference-task-type="reference" duration="8"><hw:Reference image={subject.image}/><hw:Reference video={clip.video}/><hw:Reference audio={bgm.audio}/></hw:ReferenceVideo>',
    decodeHappyWanReferenceVideoSurface,
  );
  assert.equal(omni.records.length, 4); // draft + 3 ref bindings

  const edit = await decode(
    '<hw:ReferenceVideo id="edit" prompt={brief} reference-task-type="edit" aspect-ratio="adaptive" duration="-1"><hw:Reference video={clip.video}/></hw:ReferenceVideo>',
    decodeHappyWanReferenceVideoSurface,
  );
  assert.deepEqual(edit.components[0]?.outputs, { video: "edit.video" });

  await assert.rejects(
    decode(
      '<hw:ReferenceVideo id="bad-edit" prompt={brief} reference-task-type="edit"><hw:Reference image={subject.image}/></hw:ReferenceVideo>',
      decodeHappyWanReferenceVideoSurface,
    ),
    /requires at least one video Reference/,
  );
});
