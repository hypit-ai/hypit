import type { CliResult } from "./io.js";

export type CanvasCommandSchemaEntry = {
  readonly kind: string;
  readonly group: "node" | "input" | "result";
  readonly summary: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly example: Readonly<Record<string, unknown>>;
};

export const canvasCommandSchemas: readonly CanvasCommandSchemaEntry[] = [
  {
    kind: "node.add",
    group: "node",
    summary: "Add a generation recipe node or project media node with canvas placement.",
    fields: {
      node: "CanvasNode: recipe node `{ id, name?, media: 'image'|'video'|'audio', recipe: { model, inputs } }` OR media node `{ id, name?, media: { path: 'assets/.../*.media.json' } }`",
      placement: "CanvasPlacement: `{ x, y, width?, height? }` (width and height must be given together or omitted)",
    },
    example: {
      kind: "node.add",
      node: {
        id: "hero-still",
        name: "Hero Still",
        media: "image",
        recipe: {
          model: "google/nano-banana-2",
          inputs: {
            mode: { value: "text" },
            prompt: { value: "Cinematic studio portrait of an orange tabby cat in rim light" },
          },
        },
      },
      placement: { x: 120, y: 120 },
    },
  },
  {
    kind: "node.remove",
    group: "node",
    summary: "Remove a node, its layout/results, and any downstream links referencing it.",
    fields: { node: "Node id" },
    example: { kind: "node.remove", node: "hero-still" },
  },
  {
    kind: "node.rename",
    group: "node",
    summary: "Rename a node (omit `name` to clear its display name).",
    fields: { node: "Node id", name: "optional nonempty string" },
    example: { kind: "node.rename", node: "hero-still", name: "Hero Still v2" },
  },
  {
    kind: "node.move",
    group: "node",
    summary: "Move a node to new 2D canvas coordinates.",
    fields: { node: "Node id", x: "finite number", y: "finite number" },
    example: { kind: "node.move", node: "hero-still", x: 360, y: 180 },
  },
  {
    kind: "node.resize",
    group: "node",
    summary: "Set a node's explicit width/height, or omit both to reset to automatic sizing.",
    fields: { node: "Node id", width: "optional positive number (paired with height)", height: "optional positive number (paired with width)" },
    example: { kind: "node.resize", node: "hero-still", width: 320, height: 240 },
  },
  {
    kind: "node.set-recipe",
    group: "node",
    summary: "Replace the entire `{ model, inputs }` recipe on a recipe node.",
    fields: { node: "Recipe node id", recipe: "CanvasRecipe: `{ model: '<vendor>/<model>', inputs: Record<string, CanvasBinding> }`" },
    example: {
      kind: "node.set-recipe",
      node: "hero-video",
      recipe: {
        model: "bytedance/seedance-2.5",
        inputs: {
          mode: { value: "frames" },
          prompt: { value: "Slow camera push-in, gentle breathing motion" },
          firstFrame: { from: { node: "hero-still", output: "image" } },
        },
      },
    },
  },
  {
    kind: "node.set-model",
    group: "node",
    summary: "Switch a recipe node's Capability Catalog model id while keeping its existing inputs map.",
    fields: { node: "Recipe node id", model: "Capability id (`<vendor>/<model>`)" },
    example: { kind: "node.set-model", node: "hero-still", model: "openai/gpt-image-2" },
  },
  {
    kind: "node.set-media",
    group: "node",
    summary: "Update the project `.media.json` reference on a media node.",
    fields: { node: "Media node id", media: "`{ path: 'assets/.../*.media.json' }`" },
    example: { kind: "node.set-media", node: "ref-photo", media: { path: "assets/ref/ref.media.json" } },
  },
  {
    kind: "input.set",
    group: "input",
    summary: "Bind one input field on a recipe node to a literal value, project media asset, upstream node output, or item list.",
    fields: {
      node: "Recipe node id",
      input: "Input field name declared by the model descriptor",
      binding: "CanvasBinding: `{ value }` | `{ media: { path } }` | `{ from: { node, output } }` | `{ items: CanvasValue[] }`",
    },
    example: {
      kind: "input.set",
      node: "hero-video",
      input: "firstFrame",
      binding: { from: { node: "hero-still", output: "image" } },
    },
  },
  {
    kind: "input.clear",
    group: "input",
    summary: "Remove one input binding from a recipe node.",
    fields: { node: "Recipe node id", input: "Input field name" },
    example: { kind: "input.clear", node: "hero-video", input: "lastFrame" },
  },
  {
    kind: "result.attach",
    group: "result",
    summary: "Attach an existing durable Invocation address to a recipe node's history.",
    fields: { node: "Recipe node id", address: "InvocationAddress: `{ environment, invocation }`" },
    example: { kind: "result.attach", node: "hero-still", address: { environment: "local", invocation: "00000000-0000-0000-0000-000000000000" } },
  },
  {
    kind: "result.detach",
    group: "result",
    summary: "Detach an Invocation address from a recipe node's history (clears `current` if it pointed there).",
    fields: { node: "Recipe node id", address: "InvocationAddress: `{ environment, invocation }`" },
    example: { kind: "result.detach", node: "hero-still", address: { environment: "local", invocation: "00000000-0000-0000-0000-000000000000" } },
  },
  {
    kind: "result.follow",
    group: "result",
    summary: "Point a recipe node's `current` selection to track an in-flight Invocation for automatic write-back.",
    fields: { node: "Recipe node id", address: "InvocationAddress: `{ environment, invocation }`" },
    example: { kind: "result.follow", node: "hero-still", address: { environment: "local", invocation: "00000000-0000-0000-0000-000000000000" } },
  },
  {
    kind: "result.select",
    group: "result",
    summary: "Select a completed Publication output resource as the node's active output (also attaches its Invocation if absent).",
    fields: {
      node: "Recipe node id",
      selection: "CanvasSelection: `{ address: { environment, invocation }, output, resource }`",
    },
    example: {
      kind: "result.select",
      node: "hero-still",
      selection: {
        address: { environment: "local", invocation: "00000000-0000-0000-0000-000000000000" },
        output: "image",
        resource: "image-1",
      },
    },
  },
  {
    kind: "result.clear",
    group: "result",
    summary: "Clear a recipe node's `current` selection while keeping its attached invocation history.",
    fields: { node: "Recipe node id" },
    example: { kind: "result.clear", node: "hero-still" },
  },
];

const transactionEnvelope = {
  expectedRevision: "Revision string from `hypit canvas inspect` (optimistic concurrency lock)",
  commands: "Non-empty array of CanvasCommand objects applied atomically",
};

const sharedTypes = {
  CanvasNode: [
    "Recipe node: `{ id, name?, media: 'image' | 'video' | 'audio', recipe: { model: '<vendor>/<model>', inputs: Record<string, CanvasBinding> } }`",
    "Media node: `{ id, name?, media: { path: 'assets/.../*.media.json' } }`",
  ],
  CanvasBinding: [
    "Literal JSON value: `{ value: JsonValue }`",
    "Project Media Asset: `{ media: { path: 'assets/.../*.media.json' } }`",
    "Upstream node output link: `{ from: { node: '<node-id>', output: '<output-name>' } }`",
    "Ordered multi-value list (for resources[] fields): `{ items: [CanvasValue, ...] }`",
  ],
  CanvasPlacement: "`{ x: number, y: number, width?: number, height?: number }` (width & height paired or omitted)",
  InvocationAddress: "`{ environment: string, invocation: string }`",
  CanvasSelection: "`{ address: InvocationAddress, output: string, resource: string }`",
};

export function formatCanvasApplySchema(filter?: string): CliResult {
  const normalized = filter?.trim().toLowerCase();
  const byKindOrGroup = normalized
    ? canvasCommandSchemas.filter(entry =>
        entry.kind.toLowerCase().includes(normalized)
        || entry.group.toLowerCase() === normalized)
    : canvasCommandSchemas;
  const matched = normalized && byKindOrGroup.length === 0
    ? canvasCommandSchemas.filter(entry => entry.summary.toLowerCase().includes(normalized))
    : byKindOrGroup;

  const lines: string[] = [];
  if (!normalized) {
    lines.push("Canvas apply transaction envelope (`hypit canvas apply --input <tx.json|->`):");
    lines.push("  { \"expectedRevision\": \"<rev from canvas inspect>\", \"commands\": [ ... ] }");
    lines.push("");
    lines.push("Shared structures:");
    for (const [name, desc] of Object.entries(sharedTypes)) {
      if (Array.isArray(desc)) {
        lines.push(`  ${name}:`);
        for (const item of desc) lines.push(`    - ${item}`);
      } else {
        lines.push(`  ${name}: ${desc}`);
      }
    }
    lines.push("");
    lines.push(`Commands (${matched.length} total — pass \`canvas apply --schema <filter>\` to narrow):`);
  } else {
    lines.push(`Canvas apply commands matching "${filter}" (${matched.length}):`);
  }

  for (const entry of matched) {
    lines.push("");
    lines.push(`  ${entry.kind}  [${entry.group}] — ${entry.summary}`);
    for (const [field, desc] of Object.entries(entry.fields)) {
      lines.push(`    ${field}: ${desc}`);
    }
    lines.push(`    example: ${JSON.stringify(entry.example)}`);
  }

  return {
    value: {
      envelope: transactionEnvelope,
      types: sharedTypes,
      commands: matched,
    },
    text: lines.join("\n"),
  };
}
