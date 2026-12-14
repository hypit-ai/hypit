import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  applyCanvasCommands,
  canvasActiveFields,
  canvasModelThrough,
  canvasNodeOutputs,
  canvasNodeSuppliesField,
  canvasWires,
  connectCanvasNodes,
  disconnectCanvasWire,
  type CanvasDocument,
  type CanvasRecipeNode,
  type CanvasWiringCatalog,
} from "../src/index.js";

function makeFixture(): { document: CanvasDocument; catalog: CanvasWiringCatalog } {
  const document: CanvasDocument = {
    format: "hypit.canvas",
    id: "canvas-wiring-test",
    name: "Canvas Wiring Test",
    nodes: [
      { id: "img-src", media: { path: "assets/photo.media.json" } },
      { id: "aud-src", media: { path: "assets/bgm.media.json" } },
      {
        id: "gen-image",
        media: "image",
        recipe: { model: "model/image", inputs: { prompt: { value: "sunset" } } },
      },
      {
        id: "gen-video",
        media: "video",
        recipe: { model: "model/video", inputs: { mode: { value: "frames" } } },
      },
    ],
    layout: {
      "img-src": { x: 0, y: 0 },
      "aud-src": { x: 0, y: 200 },
      "gen-image": { x: 400, y: 0 },
      "gen-video": { x: 800, y: 0 },
    },
    results: {},
  };

  const catalog: CanvasWiringCatalog = {
    models: [
      {
        id: "model/image",
        authoring: [
          { name: "prompt", kind: "text" },
          { name: "references", kind: "resources", media: "image", maxItems: 2 },
        ],
        restrictions: [],
      },
      {
        id: "model/video",
        authoring: [
          { name: "mode", kind: "choice", choices: ["frames", "text"], default: "frames" },
          { name: "firstFrame", kind: "resource", media: "image", when: { field: "mode", equals: "frames" } },
          { name: "audio", kind: "resource", media: "audio" },
        ],
        restrictions: [],
      },
    ],
    media: {
      entries: [
        { state: "available", reference: { path: "assets/photo.media.json" }, mediaType: "image/png" },
        { state: "available", reference: { path: "assets/bgm.media.json" }, mediaType: "audio/mpeg" },
      ],
    },
    environments: [
      {
        id: "env-a",
        capabilities: [{
          capability: "model/video",
          endpoints: [{
            id: "ep-text-only",
            support: {
              status: "available",
              restrictions: [{ field: "mode", choices: ["text"] }],
            },
          }],
        }],
      },
    ],
  };

  return { document, catalog };
}

describe("@hypit/canvas wiring domain rules", () => {
  it("validates output ports, field compatibility, connect, and disconnect commands", () => {
    const { document, catalog } = makeFixture();
    const imgSrc = document.nodes[0]!;
    const audSrc = document.nodes[1]!;
    const genImg = document.nodes[2]!;
    const genVid = document.nodes[3]! as CanvasRecipeNode;

    assert.deepEqual(canvasNodeOutputs(imgSrc), ["media"]);
    assert.deepEqual(canvasNodeOutputs(genImg), ["image"]);
    assert.equal(canvasNodeSuppliesField(imgSrc, "media", { kind: "resource", media: "image" }, catalog), true);
    assert.equal(canvasNodeSuppliesField(audSrc, "media", { kind: "resource", media: "image" }, catalog), false);
    assert.equal(canvasNodeSuppliesField(genImg, "image", { kind: "resource", media: "image" }, catalog), true);

    // Reject self-link & incompatible media
    assert.equal(connectCanvasNodes(document, catalog, { source: "gen-image", target: "gen-image", sourceHandle: "image", targetHandle: "references" }), undefined);
    assert.equal(connectCanvasNodes(document, catalog, { source: "aud-src", target: "gen-video", sourceHandle: "media", targetHandle: "firstFrame" }), undefined);

    // Connect single-slot resource & apply transaction
    const c1 = connectCanvasNodes(document, catalog, { source: "img-src", target: "gen-video", sourceHandle: "media", targetHandle: "firstFrame" });
    assert.deepEqual(c1, {
      kind: "input.set",
      node: "gen-video",
      input: "firstFrame",
      binding: { from: { node: "img-src", output: "media" } },
    });
    const doc1 = applyCanvasCommands(document, [c1!]);
    assert.equal(canvasWires(doc1).length, 1);

    // Duplicate link rejected
    assert.equal(connectCanvasNodes(doc1, catalog, { source: "img-src", target: "gen-video", sourceHandle: "media", targetHandle: "firstFrame" }), undefined);

    // Multi-slot resources respects type compatibility and maxItems=2
    const c2 = connectCanvasNodes(doc1, catalog, { source: "img-src", target: "gen-image", sourceHandle: "media", targetHandle: "references" });
    const doc2 = applyCanvasCommands(doc1, [c2!]);
    const c3 = connectCanvasNodes(doc2, catalog, { source: "gen-video", target: "gen-image", sourceHandle: "video", targetHandle: "references" });
    assert.equal(c3, undefined);

    // Disconnect single-slot wire produces input.clear
    const wire = canvasWires(doc1)[0]!;
    const d1 = disconnectCanvasWire(doc1, wire);
    assert.deepEqual(d1, { kind: "input.clear", node: "gen-video", input: "firstFrame" });
    const docCleared = applyCanvasCommands(doc1, [d1!]);
    assert.equal(canvasWires(docCleared).length, 0);

    // Endpoint restriction narrows active fields via canvasModelThrough + canvasActiveFields
    const restrictedModel = canvasModelThrough(catalog.models[1]!, catalog, { environment: "env-a", endpoint: "ep-text-only" });
    const fields = canvasActiveFields(genVid, restrictedModel);
    assert.equal(fields.some(f => f.name === "firstFrame"), false);
  });

  it("studio canvas wiring.ts delegates graph wiring domain rules to @hypit/canvas", async () => {
    const studioWiring = await readFile(join(process.cwd(), "packages/studio/src/browser/canvas/wiring.ts"), "utf8");
    assert.doesNotMatch(studioWiring, /\bfunction\s+(?:connect|disconnect|supplies|activeFields|wires|inputCommand|outputsFor|resourceField)\b/,
      "studio wiring.ts must not duplicate @hypit/canvas wiring domain functions");
  });
});
