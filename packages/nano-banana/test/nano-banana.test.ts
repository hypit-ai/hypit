import assert from "node:assert/strict";
import test from "node:test";
import type { BlobRef } from "@hypit/protocol";

import { nanoBananaEndpoints, nanoBananaMarkupSurfaces, sealNanoBananaRequest } from "../src/index.js";

const img: BlobRef = { kind: "blob", resource: "res_nb3_img_1", size: 1024, mediaType: "image/png" };

test("Nano Banana 3 takes Nano Banana 2's request under its own endpoint", () => {
  const request = sealNanoBananaRequest("nano-banana-3", {
    prompt: ["A bakery poster that reads OPEN AT SEVEN"],
    images: Array.from({ length: 14 }, () => ({ role: "image", artifact: img })),
    aspectRatio: ["1:8"],
    resolution: ["4K"],
    outputFormat: ["png"],
  });
  assert.equal(request.ports.images!.length, 14);
  assert.equal(nanoBananaEndpoints.v3!.capability.name, "nano-banana-3");
  assert.equal(nanoBananaEndpoints.v3!.requestType.name, "NanoBanana3Request");
  assert.ok(nanoBananaMarkupSurfaces.some((surface) => surface.tag === "Image3"));
});

test("Nano Banana 3 refuses a 15th reference and sizes it does not render", () => {
  const base = { prompt: ["x"], aspectRatio: ["1:1"], resolution: ["1K"], outputFormat: ["png"] };
  assert.throws(() => sealNanoBananaRequest("nano-banana-3", { ...base, images: Array.from({ length: 15 }, () => ({ role: "image", artifact: img })) }));
  assert.throws(() => sealNanoBananaRequest("nano-banana-3", { ...base, resolution: ["8K"] }));
});
