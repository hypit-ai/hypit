import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyCanvasCommands,
  canvasCanConnect,
  canvasDependsOn,
  canvasWires,
  CanvasError,
  CanvasService,
  type CanvasDocument,
  type CanvasRecipeNode,
  type CanvasStore,
} from "../src/index.js";
import {
  planCanvasStudioBatch,
  planCanvasStudioOperation,
  readCanvasStudioApplyRequest,
  readCanvasStudioOperation,
  type CanvasOperateCatalog,
} from "../src/session/operate.js";

function makeFixture(): { document: CanvasDocument; catalog: CanvasOperateCatalog } {
  const document: CanvasDocument = {
    format: "hypit.canvas",
    id: "canvas-operate-test",
    name: "Canvas Operate Test",
    nodes: [
      { id: "img-a", media: { path: "assets/a.media.json" } },
      { id: "img-b", media: { path: "assets/b.media.json" } },
      {
        id: "gen-img",
        media: "image",
        recipe: {
          model: "vendor/image",
          inputs: {
            prompt: { value: "sunset" },
            n: { value: 4 },
          },
        },
      },
      {
        id: "gen-vid",
        media: "video",
        recipe: {
          model: "vendor/video",
          inputs: {
            mode: { value: "frames" },
            firstFrame: { from: { node: "gen-img", output: "image" } },
          },
        },
      },
    ],
    layout: {
      "img-a": { x: 0, y: 0 },
      "img-b": { x: 0, y: 200 },
      "gen-img": { x: 400, y: 0 },
      "gen-vid": { x: 800, y: 0 },
    },
    results: {},
  };

  const catalog: CanvasOperateCatalog = {
    models: [
      {
        id: "vendor/image",
        authoring: [
          { name: "prompt", kind: "text" },
          { name: "images", kind: "resources", media: "image", maxItems: 3 },
          { name: "n", kind: "number", default: 1, range: [1, 4] },
        ],
        restrictions: [],
        constraints: {
          maxSum: [{ fields: ["images", "n"], limit: 5 }],
        },
      },
      {
        id: "vendor/video",
        authoring: [
          { name: "mode", kind: "choice", choices: ["frames", "text"], default: "frames" },
          { name: "firstFrame", kind: "resource", media: "image", when: { field: "mode", equals: "frames" } },
          { name: "prompt", kind: "text" },
        ],
        restrictions: [],
      },
    ],
    media: {
      entries: [
        { state: "available", reference: { path: "assets/a.media.json" }, mediaType: "image/png" },
        { state: "available", reference: { path: "assets/b.media.json" }, mediaType: "image/png" },
      ],
    },
    environments: [],
  };

  return { document, catalog };
}

function memoryStore(initial: CanvasDocument): CanvasStore {
  let revision = 1;
  let current = structuredClone(initial);
  return {
    async revision() { return `rev-${revision}`; },
    async read() { return { revision: `rev-${revision}`, document: structuredClone(current) }; },
    async write(expectedRevision, document) {
      if (expectedRevision !== `rev-${revision}`) {
        throw new CanvasError("revision-conflict", "Revision mismatch.");
      }
      revision += 1;
      current = structuredClone(document);
      return { revision: `rev-${revision}`, document: structuredClone(current) };
    },
  };
}

describe("@hypit/canvas semantic operate & batch apply planner", () => {
  it("plans node.create with optional auto-connect in both directions and rejects invalid connections", () => {
    const { document, catalog } = makeFixture();
    let seq = 0;
    const alloc = () => `card-new-${++seq}`;

    // Recipe created from existing source port
    const op1 = readCanvasStudioOperation({
      kind: "node.create",
      node: { kind: "recipe", media: "video", model: "vendor/video", mode: "frames", name: "Shot 2" },
      placement: { x: 900, y: 200 },
      connect: { source: "img-a", sourceHandle: "media", targetHandle: "firstFrame" },
    });
    const plan1 = planCanvasStudioOperation(document, op1, catalog, alloc);
    assert.deepEqual(plan1.ids, ["card-new-1"]);
    const doc1 = applyCanvasCommands(document, plan1.commands);
    const created1 = doc1.nodes.find(n => n.id === "card-new-1") as CanvasRecipeNode;
    assert.equal(created1.name, "Shot 2");
    assert.deepEqual(created1.recipe.inputs.firstFrame, { from: { node: "img-a", output: "media" } });

    // Media created feeding into existing recipe node
    const op2 = readCanvasStudioOperation({
      kind: "node.create",
      node: { kind: "media", media: { path: "assets/b.media.json" } },
      placement: { x: 100, y: 400 },
      connect: { target: "gen-img", targetHandle: "images", sourceHandle: "media" },
    });
    const plan2 = planCanvasStudioOperation(doc1, op2, catalog, alloc);
    assert.deepEqual(plan2.ids, ["card-new-2"]);
    const doc2 = applyCanvasCommands(doc1, plan2.commands);
    const genImg = doc2.nodes.find(n => n.id === "gen-img") as CanvasRecipeNode;
    assert.deepEqual(genImg.recipe.inputs.images, { items: [{ from: { node: "card-new-2", output: "media" } }] });

    // Incompatible connection rejected
    assert.throws(
      () => planCanvasStudioOperation(doc2, readCanvasStudioOperation({
        kind: "node.create",
        node: { kind: "recipe", media: "video", model: "vendor/video", mode: "text" },
        placement: { x: 0, y: 0 },
        connect: { source: "img-a", sourceHandle: "media", targetHandle: "firstFrame" },
      }), catalog, alloc),
      (err: unknown) => err instanceof CanvasError && err.code === "invalid-binding",
    );
  });

  it("plans node.duplicate remapping internal links while preserving external links", () => {
    const { document } = makeFixture();
    let seq = 0;
    const op = readCanvasStudioOperation({
      kind: "node.duplicate",
      nodes: ["gen-img", "gen-vid"],
      offset: { x: 48.126, y: 32.5 },
    });
    const planned = planCanvasStudioOperation(document, op, undefined, () => `dup-${++seq}`);
    assert.deepEqual(planned.ids, ["dup-1", "dup-2"]);
    const next = applyCanvasCommands(document, planned.commands);
    const dupVid = next.nodes.find(n => n.id === "dup-2") as CanvasRecipeNode;
    assert.deepEqual(dupVid.recipe.inputs.firstFrame, { from: { node: "dup-1", output: "image" } });
    assert.deepEqual(next.layout["dup-1"], { x: 448.13, y: 32.5 });
  });

  it("plans node.remove with replacement, onlyReplace, and rejects cyclic replacements", () => {
    const { document, catalog } = makeFixture();

    // onlyReplace rewrites gen-vid.firstFrame from gen-img -> img-a without removing gen-img
    const onlyRep = planCanvasStudioOperation(document, readCanvasStudioOperation({
      kind: "node.remove",
      nodes: ["gen-img"],
      replacements: [{ from: { node: "gen-img", output: "image" }, to: { node: "img-a", output: "media" } }],
      onlyReplace: true,
    }), catalog);
    const afterOnly = applyCanvasCommands(document, onlyRep.commands);
    assert.ok(afterOnly.nodes.some(n => n.id === "gen-img"));
    assert.deepEqual(
      (afterOnly.nodes.find(n => n.id === "gen-vid") as CanvasRecipeNode).recipe.inputs.firstFrame,
      { from: { node: "img-a", output: "media" } },
    );

    // Replace and delete removes gen-img and rewires gen-vid atomically
    const repAndDel = planCanvasStudioOperation(document, readCanvasStudioOperation({
      kind: "node.remove",
      nodes: ["gen-img"],
      replacements: [{ from: { node: "gen-img", output: "image" }, to: { node: "img-b", output: "media" } }],
    }), catalog);
    const afterDel = applyCanvasCommands(document, repAndDel.commands);
    assert.equal(afterDel.nodes.some(n => n.id === "gen-img"), false);
    assert.deepEqual(
      (afterDel.nodes.find(n => n.id === "gen-vid") as CanvasRecipeNode).recipe.inputs.firstFrame,
      { from: { node: "img-b", output: "media" } },
    );

    // Cyclic replacement rejected: img-mid -> gen-img -> gen-vid; replacing gen-img with another image node downstream of gen-vid
    const cyclicDoc: CanvasDocument = {
      ...document,
      nodes: [
        ...document.nodes,
        {
          id: "gen-img-2",
          media: "image",
          recipe: {
            model: "vendor/image",
            inputs: { images: { items: [{ from: { node: "gen-vid", output: "video" } }] } },
          },
        },
      ],
      layout: { ...document.layout, "gen-img-2": { x: 1200, y: 0 } },
    };
    assert.equal(canvasDependsOn(canvasWires(cyclicDoc), "gen-img-2", "gen-vid"), true);
    assert.throws(
      () => planCanvasStudioOperation(cyclicDoc, readCanvasStudioOperation({
        kind: "node.remove",
        nodes: ["gen-img"],
        replacements: [{ from: { node: "gen-img", output: "image" }, to: { node: "gen-img-2", output: "image" } }],
      }), catalog),
      (err: unknown) => err instanceof CanvasError && err.code === "link-cycle",
    );
  });

  it("handles wire.connect, wire.disconnect, cycle rejection, and maxSum partner clamping", () => {
    const { document, catalog } = makeFixture();
    // Connect img-a -> gen-img.images
    const c1 = planCanvasStudioOperation(document, readCanvasStudioOperation({
      kind: "wire.connect",
      source: "img-a",
      sourceHandle: "media",
      target: "gen-img",
      targetHandle: "images",
    }), catalog);
    const d1 = applyCanvasCommands(document, c1.commands);
    // Append 2 more resources via input.set-resource -> images.length=3, maxSum limit=5 => n clamped from 4 to 2!
    const c2 = planCanvasStudioOperation(d1, readCanvasStudioOperation({
      kind: "input.set-resource",
      node: "gen-img",
      input: "images",
      mutation: {
        action: "append",
        items: [
          { media: { path: "assets/a.media.json" } },
          { media: { path: "assets/b.media.json" } },
        ],
      },
    }), catalog);
    const d2 = applyCanvasCommands(d1, c2.commands);
    const genImg = d2.nodes.find(n => n.id === "gen-img") as CanvasRecipeNode;
    assert.deepEqual(genImg.recipe.inputs.n, { value: 2 });
    assert.equal("items" in genImg.recipe.inputs.images! ? genImg.recipe.inputs.images.items.length : 0, 3);

    // Reorder and remove resource
    const c3 = planCanvasStudioOperation(d2, readCanvasStudioOperation({
      kind: "input.set-resource",
      node: "gen-img",
      input: "images",
      mutation: { action: "reorder", from: 0, to: 2 },
    }), catalog);
    const d3 = applyCanvasCommands(d2, c3.commands);
    const reordered = (d3.nodes.find(n => n.id === "gen-img") as CanvasRecipeNode).recipe.inputs.images;
    assert.ok(reordered && "items" in reordered);
    assert.deepEqual(reordered.items[2], { from: { node: "img-a", output: "media" } });

    // Disconnect wire
    const wire = canvasWires(d3).find(w => w.target === "gen-img" && w.source.node === "img-a")!;
    const c4 = planCanvasStudioOperation(d3, readCanvasStudioOperation({
      kind: "wire.disconnect",
      wire,
    }));
    const d4 = applyCanvasCommands(d3, c4.commands);
    assert.equal(canvasWires(d4).some(w => w.target === "gen-img" && w.source.node === "img-a"), false);

    // Cycle check via canvasCanConnect
    const cyclicDoc: CanvasDocument = {
      ...document,
      nodes: [
        ...document.nodes,
        {
          id: "gen-img-downstream",
          media: "image",
          recipe: {
            model: "vendor/image",
            inputs: { images: { items: [{ from: { node: "gen-vid", output: "video" } }] } },
          },
        },
      ],
      layout: { ...document.layout, "gen-img-downstream": { x: 1200, y: 0 } },
    };
    assert.equal(canvasCanConnect(cyclicDoc, catalog, {
      source: "gen-img-downstream",
      sourceHandle: "image",
      target: "gen-img",
      targetHandle: "images",
    }), false);
  });

  it("plans multi-step batch apply atomically and supports CanvasService undo/redo with history retention", async () => {
    const { document, catalog } = makeFixture();
    const parsed = readCanvasStudioApplyRequest({
      expectedRevision: "rev-1",
      operations: [
        { kind: "node.rename", node: "gen-img", name: "Key Visual" },
        { kind: "node.move-batch", moves: [{ node: "gen-img", x: 520, y: 140 }] },
        { kind: "node.resize", node: "gen-img", width: 420, height: 300 },
        { kind: "input.set-value", node: "gen-img", input: "prompt", value: "neon rain" },
      ],
    });
    assert.equal(parsed.expectedRevision, "rev-1");
    assert.equal(parsed.operations.length, 4);

    const store = memoryStore(document);
    const service = new CanvasService(store, await store.read(), async (_b, after) => after);
    const batch = planCanvasStudioBatch(service.snapshot().document, parsed.operations, catalog);
    assert.equal(batch.steps.length, 4);
    assert.equal(batch.commands.length, 4);

    const committed = await service.transact({ expectedRevision: "rev-1", commands: batch.commands }, "cli");
    assert.equal(committed.revision, "rev-2");

    // Simulate CLI session closing and reopening with retained history
    const exported = service.exportSessionHistory("cli");
    assert.ok(exported);
    const service2 = new CanvasService(store, await store.read(), async (_b, after) => after);
    service2.restoreSessionHistory("cli", exported);

    // Undo restores all 4 edits in one atomic step
    const undone = await service2.step("cli", "undo");
    assert.equal(undone.revision, "rev-3");
    const restored = service2.snapshot().document;
    const genImg = restored.nodes.find(n => n.id === "gen-img") as CanvasRecipeNode;
    assert.equal(genImg.name, undefined);
    assert.deepEqual(restored.layout["gen-img"], { x: 400, y: 0 });
    assert.deepEqual(genImg.recipe.inputs.prompt, { value: "sunset" });

    // Redo reapplies all 4 edits atomically
    const redone = await service2.step("cli", "redo");
    assert.equal(redone.revision, "rev-4");
    const reapplied = service2.snapshot().document;
    const genImg2 = reapplied.nodes.find(n => n.id === "gen-img") as CanvasRecipeNode;
    assert.equal(genImg2.name, "Key Visual");
    assert.deepEqual(reapplied.layout["gen-img"], { x: 520, y: 140, width: 420, height: 300 });
    assert.deepEqual(genImg2.recipe.inputs.prompt, { value: "neon rain" });
  });
});
