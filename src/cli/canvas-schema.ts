export type CanvasApplyOpSchema = {
  readonly kind: string;
  readonly family: "nodes" | "layout" | "wiring" | "inputs" | "results";
  readonly summary: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly example: Readonly<Record<string, unknown>>;
};

export const canvasApplySyntax = {
  inputShapes: [
    "Single operation object: { kind: ..., expectedRevision?: string, ... }",
    "Array of operations: [ { kind: ..., ... }, ... ]",
    "Envelope object: { expectedRevision?: string, operations: [ ... ] }",
  ],
  placement: "{ x: number, y: number, width?: number, height?: number }",
  value: '{ media: { path: string } } | { from: { node: string, output: string } }',
} as const;

export const canvasApplyOperationSchemas: readonly CanvasApplyOpSchema[] = [
  // 1. Node lifecycle
  {
    kind: "node.create",
    family: "nodes",
    summary: "Create a media or recipe node (backend allocates its ID and optionally connects it to an existing node in the same atomic transaction).",
    fields: {
      node: '{ kind: "media", media: { path: string }, name?: string } | { kind: "recipe", media: "image"|"video"|"audio", model: string, mode?: string, name?: string }',
      placement: "CanvasPlacement",
      connect: '{ source: string, sourceHandle: string, targetHandle: string } | { target: string, targetHandle: string, sourceHandle: string }?',
      expectedRevision: "string?",
    },
    example: {
      kind: "node.create",
      node: { kind: "recipe", media: "image", model: "google/nano-banana-pro" },
      placement: { x: 420, y: 120 },
      connect: { source: "card-existing", sourceHandle: "media", targetHandle: "images" },
    },
  },
  {
    kind: "node.create-batch",
    family: "nodes",
    summary: "Create multiple media or recipe nodes atomically (backend allocates all IDs and returns them in order).",
    fields: {
      items: "{ node: CanvasNodeCreateSpec, placement: CanvasPlacement }[]",
      expectedRevision: "string?",
    },
    example: {
      kind: "node.create-batch",
      items: [
        { node: { kind: "media", media: { path: "assets/a.media.json" } }, placement: { x: 0, y: 0 } },
        { node: { kind: "media", media: { path: "assets/b.media.json" } }, placement: { x: 400, y: 0 } },
      ],
    },
  },
  {
    kind: "node.duplicate",
    family: "nodes",
    summary: "Deep-clone existing nodes with an offset, remapping internal links between duplicated nodes to their newly allocated IDs.",
    fields: {
      nodes: "string[]",
      offset: "{ x: number, y: number }",
      expectedRevision: "string?",
    },
    example: {
      kind: "node.duplicate",
      nodes: ["card-1", "card-2"],
      offset: { x: 48, y: 48 },
    },
  },
  {
    kind: "node.remove",
    family: "nodes",
    summary: "Remove nodes, optionally replacing downstream references first (validating compatibility and rejecting cycles), or set onlyReplace=true to rewrite references without deleting.",
    fields: {
      nodes: "string[]",
      replacements: "{ from: { node: string, output: string }, to: { node: string, output: string } }[]?",
      onlyReplace: "boolean? (default false)",
      expectedRevision: "string?",
    },
    example: {
      kind: "node.remove",
      nodes: ["card-old"],
      replacements: [{ from: { node: "card-old", output: "image" }, to: { node: "card-new", output: "image" } }],
    },
  },
  {
    kind: "node.rename",
    family: "nodes",
    summary: "Set or clear a node's display name.",
    fields: { node: "string", name: "string? (omit to clear custom name)", expectedRevision: "string?" },
    example: { kind: "node.rename", node: "card-1", name: "Hero Shot" },
  },
  {
    kind: "node.set-model",
    family: "nodes",
    summary: "Switch a recipe node's capability model (backend prunes incompatible inputs).",
    fields: { node: "string", model: "string (vendor/model)", expectedRevision: "string?" },
    example: { kind: "node.set-model", node: "card-1", model: "google/nano-banana-pro" },
  },
  {
    kind: "node.set-media",
    family: "nodes",
    summary: "Replace the backing Project Media reference of a media node.",
    fields: { node: "string", media: "{ path: string }", expectedRevision: "string?" },
    example: { kind: "node.set-media", node: "card-media-1", media: { path: "assets/shot-v2.media.json" } },
  },

  // 2. Layout
  {
    kind: "node.move-batch",
    family: "layout",
    summary: "Move one or more nodes to new canvas coordinates atomically.",
    fields: { moves: "{ node: string, x: number, y: number }[]", expectedRevision: "string?" },
    example: { kind: "node.move-batch", moves: [{ node: "card-1", x: 240, y: 180 }] },
  },
  {
    kind: "node.resize",
    family: "layout",
    summary: "Set explicit width/height on a node, or omit both to reset to automatic sizing.",
    fields: { node: "string", width: "number?", height: "number?", expectedRevision: "string?" },
    example: { kind: "node.resize", node: "card-1", width: 420, height: 280 },
  },

  // 3. Wiring
  {
    kind: "wire.connect",
    family: "wiring",
    summary: "Connect a source node output handle to a compatible target recipe input handle (rejecting cycles and incompatible ports).",
    fields: { source: "string", sourceHandle: "string", target: "string", targetHandle: "string", expectedRevision: "string?" },
    example: { kind: "wire.connect", source: "card-img", sourceHandle: "media", target: "card-vid", targetHandle: "firstFrame" },
  },
  {
    kind: "wire.disconnect",
    family: "wiring",
    summary: "Disconnect a specific wire from a target recipe input slot.",
    fields: { wire: "{ source: { node: string, output: string }, target: string, input: string, index: number }", expectedRevision: "string?" },
    example: { kind: "wire.disconnect", wire: { source: { node: "card-img", output: "media" }, target: "card-vid", input: "firstFrame", index: 0 } },
  },

  // 4. Inputs
  {
    kind: "input.set-value",
    family: "inputs",
    summary: "Set a literal JSON value on a recipe input, or omit value to clear the input binding.",
    fields: { node: "string", input: "string", value: "JsonValue? (omit to clear)", expectedRevision: "string?" },
    example: { kind: "input.set-value", node: "card-1", input: "prompt", value: "cinematic neon rain at midnight" },
  },
  {
    kind: "input.set-resource",
    family: "inputs",
    summary: "Mutate a single-resource or multi-resource recipe input (auto-clamping model maxSum partner fields).",
    fields: {
      node: "string",
      input: "string",
      mutation: '{ action: "set", value, index? } | { action: "append", items } | { action: "replace-all", items } | { action: "remove", index } | { action: "reorder", from, to } | { action: "clear" }',
      expectedRevision: "string?",
    },
    example: {
      kind: "input.set-resource",
      node: "card-1",
      input: "images",
      mutation: { action: "append", items: [{ media: { path: "assets/ref.media.json" } }] },
    },
  },

  // 5. Results
  {
    kind: "result.select",
    family: "results",
    summary: "Select a Project Media asset as a recipe node's current output (recording it in outputs if not already present).",
    fields: { node: "string", media: "{ path: string }", expectedRevision: "string?" },
    example: {
      kind: "result.select",
      node: "card-1",
      media: { path: "assets/canvas/00000000-0000-4000-8000-000000000000/output/output.media.json" },
    },
  },
  {
    kind: "result.remove",
    family: "results",
    summary: "Remove a media output record from a recipe node's history in canvas.json without deleting files in assets/.",
    fields: { node: "string", media: "{ path: string }", expectedRevision: "string?" },
    example: {
      kind: "result.remove",
      node: "card-1",
      media: { path: "assets/canvas/00000000-0000-4000-8000-000000000000/output/output.media.json" },
    },
  },
  {
    kind: "result.follow",
    family: "results",
    summary: "Follow an in-flight pending invocation as a recipe node's current result.",
    fields: { node: "string", address: "{ environment: string, invocation: string }", expectedRevision: "string?" },
    example: { kind: "result.follow", node: "card-1", address: { environment: "local", invocation: "00000000-0000-4000-8000-000000000000" } },
  },
  {
    kind: "result.detach",
    family: "results",
    summary: "Detach a pending invocation address from a recipe node.",
    fields: { node: "string", address: "{ environment: string, invocation: string }", expectedRevision: "string?" },
    example: { kind: "result.detach", node: "card-1", address: { environment: "local", invocation: "00000000-0000-4000-8000-000000000000" } },
  },
  {
    kind: "result.clear",
    family: "results",
    summary: "Clear a recipe node's current output selection.",
    fields: { node: "string", expectedRevision: "string?" },
    example: { kind: "result.clear", node: "card-1" },
  },
];

export function formatCanvasApplySchema(filter?: string): { readonly value: unknown; readonly text: string } {
  const needle = filter?.trim().toLowerCase();
  const entries = needle === undefined || needle.length === 0
    ? canvasApplyOperationSchemas
    : canvasApplyOperationSchemas.filter(entry =>
        entry.kind.toLowerCase().includes(needle)
        || entry.family.toLowerCase().includes(needle)
        || entry.summary.toLowerCase().includes(needle));
  const lines: string[] = [
    `Canvas Apply Operations (${entries.length}${needle ? ` matching "${filter}"` : ""})`,
    `Input shapes: ${canvasApplySyntax.inputShapes.join(" | ")}`,
    `Placement: ${canvasApplySyntax.placement}`,
    `Resource value: ${canvasApplySyntax.value}`,
    "",
  ];
  for (const entry of entries) {
    lines.push(`[${entry.family}] ${entry.kind}`);
    lines.push(`  ${entry.summary}`);
    lines.push(`  fields:  ${JSON.stringify(entry.fields)}`);
    lines.push(`  example: ${JSON.stringify(entry.example)}`);
  }
  return {
    value: { syntax: canvasApplySyntax, operations: entries },
    text: lines.join("\n"),
  };
}
