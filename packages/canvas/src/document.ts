import type { JsonValue } from "@hypit/execution";
import { verifyMediaAssetReference } from "@hypit/media/asset";
import { isCapabilityId } from "@hypit/execution/model";
import type { ErrorCategory } from "@hypit/project";

export type MediaReference = { readonly path: string };
export type CanvasSource = { readonly node: string; readonly output: string };
export type CanvasValue =
  | { readonly value: JsonValue }
  | { readonly from: CanvasSource }
  | { readonly media: MediaReference };
export type CanvasBinding = CanvasValue | { readonly items: readonly CanvasValue[] };
export type CanvasMedia = "image" | "video" | "audio";
/** A recipe names its model by Capability Catalog id; Hypit Execution runs it on HypiHub. */
export type CanvasRecipe = { readonly model: string; readonly inputs: Readonly<Record<string, CanvasBinding>> };
type NodeIdentity = { readonly id: string; readonly name?: string };
export type CanvasRecipeNode = NodeIdentity & { readonly media: CanvasMedia; readonly recipe: CanvasRecipe };
export type CanvasNode = CanvasRecipeNode | (NodeIdentity & { readonly media: MediaReference });
export type CanvasPlacement = { readonly x: number; readonly y: number; readonly width?: number; readonly height?: number };
export type CanvasOutputRecord = {
  readonly media: MediaReference;
  readonly model?: string;
  readonly createdAt?: string;
};
export type CanvasCurrent =
  | { readonly kind: "invocation"; readonly invocation: string }
  | { readonly kind: "media"; readonly media: MediaReference };
export type CanvasFailurePhase = "failed" | "cancelled" | "empty" | "unavailable" | "materialize-failed";
export type CanvasFailureRecord = {
  readonly phase: CanvasFailurePhase;
  readonly message: string;
  readonly at: string;
};
export type CanvasResults = {
  readonly pending?: readonly string[];
  readonly outputs?: readonly CanvasOutputRecord[];
  readonly current?: CanvasCurrent;
  readonly lastFailure?: CanvasFailureRecord;
};
export type CanvasDocument = {
  readonly format: "hypit.canvas";
  readonly id: string;
  readonly name: string;
  readonly nodes: readonly CanvasNode[];
  readonly layout: Readonly<Record<string, CanvasPlacement>>;
  readonly results: Readonly<Record<string, CanvasResults>>;
};

/** What kind of failure a Canvas error is, for the Host to map without reading Canvas codes. */
const categories: Readonly<Record<string, ErrorCategory>> = {
  "invalid-value": "invalid-request", "invalid-command": "invalid-request", "invalid-document": "invalid-request",
  "invalid-layout": "invalid-request", "invalid-results": "invalid-request", "invalid-path": "invalid-request",
  "invalid-node": "invalid-request", "invalid-observation": "invalid-request", "invalid-media-reference": "invalid-request",
  "invalid-model": "invalid-request", "invalid-input": "invalid-request", "invalid-binding": "invalid-request",
  "invalid-request": "invalid-request", "duplicate-node": "invalid-request", "duplicate-pending": "invalid-request",
  "duplicate-output": "invalid-request", "link-cycle": "invalid-request", "incompatible-model": "invalid-request",
  "incompatible-media": "invalid-request", "missing-node": "not-found", "missing-media": "not-found",
  "missing-output": "not-found", "missing-recipe": "not-found",
  "missing-pending": "not-found", "revision-conflict": "conflict", "destination-exists": "conflict",
  "invocation-conflict": "conflict", "missing-result": "precondition", "missing-model": "precondition",
  "upstream-pending": "precondition", "input-unavailable": "precondition", "missing-execution": "unavailable",
  "unavailable-capability": "unavailable", "unavailable-owner": "unavailable",
};

export class CanvasError extends Error {
  readonly category: ErrorCategory;
  /** `category` carries a lower owner's classification when Canvas wraps its failure; otherwise the code decides. */
  constructor(readonly code: string, message: string, readonly subject?: { readonly node?: string; readonly input?: string },
    category?: ErrorCategory) {
    super(message);
    this.category = category ?? categories[code] ?? "internal";
  }
}

export function record(value: unknown, subject: string, fields?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || (fields !== undefined && Object.keys(value).some(field => !fields.includes(field)))) {
    throw new CanvasError("invalid-value", subject + " has invalid fields.");
  }
  return value as Record<string, unknown>;
}

export function text(value: unknown, subject: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new CanvasError("invalid-value", subject + " must be nonempty text.");
  return value;
}

export function identity(value: unknown, subject: string): string {
  const result = text(value, subject);
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,191}$/u.test(result)) throw new CanvasError("invalid-value", subject + " is invalid.");
  return result;
}

function json(value: unknown): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string"
    || (typeof value === "number" && Number.isFinite(value))) return value;
  if (Array.isArray(value)) return value.map(json);
  return Object.fromEntries(Object.entries(record(value, "Canvas literal")).map(([name, item]) => [name, json(item)]));
}

function map<Value>(value: unknown, subject: string, read: (value: unknown) => Value): Record<string, Value> {
  return Object.fromEntries(Object.entries(record(value, subject)).map(([name, item]) => [identity(name, subject + " key"), read(item)]));
}

export function readMediaReference(value: unknown): MediaReference {
  try { verifyMediaAssetReference(value); }
  catch (error) {
    throw new CanvasError("invalid-media-reference", error instanceof Error ? error.message : String(error));
  }
  return { path: value.path };
}

function readValue(value: unknown): CanvasValue {
  const binding = record(value, "Canvas binding");
  if (Object.hasOwn(binding, "value")) return { value: json(record(binding, "Literal binding", ["value"]).value) };
  if (Object.hasOwn(binding, "media")) return { media: readMediaReference(record(binding, "Media binding", ["media"]).media) };
  const from = record(record(binding, "Link binding", ["from"]).from, "Link source", ["node", "output"]);
  return { from: { node: identity(from.node, "Source node"), output: identity(from.output, "Source output") } };
}

export function readBinding(value: unknown): CanvasBinding {
  const binding = record(value, "Canvas input");
  if (!Object.hasOwn(binding, "items")) return readValue(binding);
  const items = record(binding, "Canvas input list", ["items"]).items;
  if (!Array.isArray(items)) throw new CanvasError("invalid-value", "Canvas input list must be an array.");
  return { items: items.map(readValue) };
}

export function readModelId(value: unknown): string {
  if (!isCapabilityId(value)) throw new CanvasError("invalid-value", "Canvas model must be a vendor/model Capability id.");
  return value;
}

export function readRecipe(value: unknown): CanvasRecipe {
  const recipe = record(value, "Canvas recipe", ["model", "inputs"]);
  return { model: readModelId(recipe.model), inputs: map(recipe.inputs, "Canvas inputs", readBinding) };
}

export function readNode(value: unknown): CanvasNode {
  const node = record(value, "Canvas node", ["id", "name", "media", "recipe"]);
  const id = identity(node.id, "Node id");
  const name = node.name === undefined ? {} : { name: text(node.name, "Node name") };
  if (Object.hasOwn(node, "recipe")) {
    if (node.media !== "image" && node.media !== "video" && node.media !== "audio") {
      throw new CanvasError("invalid-node", "Recipe media must be image, video or audio.", { node: id });
    }
    return { id, ...name, media: node.media, recipe: readRecipe(node.recipe) };
  }
  return { id, ...name, media: readMediaReference(node.media) };
}

export function number(value: unknown, subject: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new CanvasError("invalid-value", subject + " must be finite.");
  return value;
}

export function readPlacement(value: unknown): CanvasPlacement {
  const layout = record(value, "Canvas layout", ["x", "y", "width", "height"]);
  const position = { x: number(layout.x, "Layout x"), y: number(layout.y, "Layout y") };
  if (layout.width === undefined && layout.height === undefined) return position;
  const width = number(layout.width, "Layout width"), height = number(layout.height, "Layout height");
  if (width <= 0 || height <= 0) throw new CanvasError("invalid-value", "Canvas dimensions must be positive.");
  return { ...position, width, height };
}

export function readInvocationId(value: unknown): string {
  const invocation = text(value, "Invocation id");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(invocation)) {
    throw new CanvasError("invalid-value", "Invocation id must be a UUID v4.");
  }
  return invocation;
}

export function sameMedia(a: MediaReference, b: MediaReference): boolean {
  return a.path === b.path;
}

function timestamp(value: unknown, subject: string): string {
  const iso = text(value, subject);
  if (!Number.isFinite(Date.parse(iso))) throw new CanvasError("invalid-value", subject + " must be a valid timestamp.");
  return iso;
}

export function readOutputRecord(value: unknown): CanvasOutputRecord {
  const output = record(value, "Canvas output", ["media", "model", "createdAt"]);
  const media = readMediaReference(output.media);
  const model = output.model === undefined ? undefined : readModelId(output.model);
  const createdAt = output.createdAt === undefined ? undefined : timestamp(output.createdAt, "Canvas output timestamp");
  return {
    media,
    ...(model === undefined ? {} : { model }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

const failurePhases: readonly CanvasFailurePhase[] = ["failed", "cancelled", "empty", "unavailable", "materialize-failed"];

export function readFailureRecord(value: unknown): CanvasFailureRecord {
  const failure = record(value, "Canvas failure", ["phase", "message", "at"]);
  const phase = failurePhases.find(option => option === failure.phase);
  if (phase === undefined) throw new CanvasError("invalid-value", "Canvas failure phase is invalid.");
  return {
    phase,
    message: text(failure.message, "Canvas failure message"),
    at: timestamp(failure.at, "Canvas failure timestamp"),
  };
}

function readResults(value: unknown): CanvasResults {
  const result = record(value, "Canvas results", ["pending", "outputs", "current", "lastFailure"]);
  let pending: readonly string[] = [];
  if (result.pending !== undefined) {
    if (!Array.isArray(result.pending)) throw new CanvasError("invalid-value", "Pending Invocations must be an array.");
    pending = result.pending.map(readInvocationId);
  }
  const pendingIds = new Set(pending);
  if (pendingIds.size !== pending.length) throw new CanvasError("duplicate-pending", "Canvas repeats a pending Invocation.");

  let outputs: readonly CanvasOutputRecord[] = [];
  if (result.outputs !== undefined) {
    if (!Array.isArray(result.outputs)) throw new CanvasError("invalid-value", "Canvas outputs must be an array.");
    outputs = result.outputs.map(readOutputRecord);
  }
  const outputPaths = new Set(outputs.map(item => item.media.path));
  if (outputPaths.size !== outputs.length) throw new CanvasError("duplicate-output", "Canvas repeats an output media reference.");

  let current: CanvasCurrent | undefined;
  if (result.current !== undefined) {
    const valueCurrent = record(result.current, "Canvas current result");
    if (valueCurrent.kind === "invocation") {
      current = { kind: "invocation", invocation: readInvocationId(record(valueCurrent, "Canvas current invocation", ["kind", "invocation"]).invocation) };
      if (!pendingIds.has(current.invocation)) {
        throw new CanvasError("missing-pending", "Canvas current invocation must reference a pending Invocation.");
      }
    } else if (valueCurrent.kind === "media") {
      current = { kind: "media", media: readMediaReference(record(valueCurrent, "Canvas current media", ["kind", "media"]).media) };
      if (!outputPaths.has(current.media.path)) {
        throw new CanvasError("missing-output", "Canvas current media must reference a recorded output.");
      }
    } else {
      throw new CanvasError("invalid-value", "Canvas current result must be an invocation or project media.");
    }
  }
  const lastFailure = result.lastFailure === undefined ? undefined : readFailureRecord(result.lastFailure);
  return {
    ...(pending.length === 0 ? {} : { pending }),
    ...(outputs.length === 0 ? {} : { outputs }),
    ...(current === undefined ? {} : { current }),
    ...(lastFailure === undefined ? {} : { lastFailure }),
  };
}

export function bindingValues(binding: CanvasBinding): readonly CanvasValue[] {
  return "items" in binding ? binding.items : [binding];
}

/** Direct media references authored on a card. A recipe's selected result lives in the document. */
function canvasNodeMediaInputs(node: CanvasNode): readonly MediaReference[] {
  return "recipe" in node
    ? Object.values(node.recipe.inputs).flatMap(bindingValues).flatMap(value => "media" in value ? [value.media] : [])
    : [node.media];
}

/** Direct inputs and selected outputs are live references. Unselected history may be absent. */
export function canvasNodeMedia(document: CanvasDocument, node: CanvasNode): readonly MediaReference[] {
  const inputs = canvasNodeMediaInputs(node);
  const current = "recipe" in node && Object.hasOwn(document.results, node.id) ? document.results[node.id]?.current : undefined;
  return current?.kind === "media" ? [...inputs, current.media] : inputs;
}

export function readCanvas(value: unknown): CanvasDocument {
  const document = record(value, "Canvas document", ["format", "id", "name", "nodes", "layout", "results"]);
  if (document.format !== "hypit.canvas" || !Array.isArray(document.nodes)) throw new CanvasError("invalid-document", "Canvas document is invalid.");
  const nodes = document.nodes.map(readNode);
  const ids = new Set(nodes.map(node => node.id));
  if (ids.size !== nodes.length) throw new CanvasError("duplicate-node", "Canvas repeats a node ID.");
  const layout = map(document.layout, "Canvas layout", readPlacement);
  const results = map(document.results, "Canvas results", readResults);
  if (Object.keys(layout).length !== nodes.length || nodes.some(node => !Object.hasOwn(layout, node.id))) {
    throw new CanvasError("invalid-layout", "Each Canvas node needs one placement.");
  }
  for (const id of Object.keys(results)) {
    if (!nodes.some(node => node.id === id && "recipe" in node)) throw new CanvasError("invalid-results", "Results must reference a recipe node.");
  }
  for (const node of nodes) {
    if (!("recipe" in node)) continue;
    for (const [input, binding] of Object.entries(node.recipe.inputs)) {
      for (const source of bindingValues(binding)) {
        if ("from" in source && !ids.has(source.from.node)) {
          throw new CanvasError("missing-node", "Link source " + source.from.node + " does not exist.", { node: node.id, input });
        }
      }
    }
  }
  const sources = new Map(nodes.map(node => [node.id, "recipe" in node
    ? Object.values(node.recipe.inputs).flatMap(bindingValues).flatMap(value => "from" in value ? [value.from.node] : []) : []]));
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new CanvasError("link-cycle", "Canvas links cannot form a cycle.", { node: id });
    visiting.add(id);
    for (const source of sources.get(id) ?? []) visit(source);
    visiting.delete(id);
    visited.add(id);
  };
  for (const node of nodes) visit(node.id);
  return { format: "hypit.canvas", id: identity(document.id, "Canvas id"), name: text(document.name, "Canvas name"), nodes, layout, results };
}

export function decodeCanvas(contents: string): CanvasDocument {
  let value: unknown;
  try { value = JSON.parse(contents); }
  catch { throw new CanvasError("invalid-document", "Canvas document must be JSON."); }
  return readCanvas(value);
}

export function encodeCanvas(document: CanvasDocument): string {
  return JSON.stringify(readCanvas(document), null, 2) + "\n";
}

function rewriteCanvasMediaReference(
  reference: MediaReference,
  rewrites: ReadonlyMap<string, string>,
): MediaReference {
  const mapped = rewrites.get(reference.path);
  return mapped === undefined || mapped === reference.path ? reference : { path: mapped };
}

function rewriteCanvasValue(
  value: CanvasValue,
  rewrites: ReadonlyMap<string, string>,
): CanvasValue {
  if (!("media" in value)) return value;
  const media = rewriteCanvasMediaReference(value.media, rewrites);
  return media === value.media ? value : { media };
}

function rewriteCanvasBinding(
  binding: CanvasBinding,
  rewrites: ReadonlyMap<string, string>,
): CanvasBinding {
  if (!("items" in binding)) return rewriteCanvasValue(binding, rewrites);
  let changed = false;
  const items = binding.items.map(item => {
    const next = rewriteCanvasValue(item, rewrites);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? { items } : binding;
}

/**
 * Pure immutable rewrite of every Project Media path referenced in a `CanvasDocument`
 * (media nodes, recipe input media bindings, recorded outputs, and current output selection).
 */
export function rewriteCanvasAssetPaths(
  document: CanvasDocument,
  rewrites: ReadonlyMap<string, string>,
): { readonly document: CanvasDocument; readonly changed: boolean } {
  if (rewrites.size === 0) return { document, changed: false };
  let nodesChanged = false;
  const nodes: CanvasNode[] = document.nodes.map(node => {
    if (!("recipe" in node)) {
      const media = rewriteCanvasMediaReference(node.media, rewrites);
      if (media === node.media) return node;
      nodesChanged = true;
      return { ...node, media };
    }
    let inputsChanged = false;
    const nextInputs = Object.entries(node.recipe.inputs).map(([key, binding]) => {
      const next = rewriteCanvasBinding(binding, rewrites);
      if (next !== binding) inputsChanged = true;
      return [key, next] as const;
    });
    if (!inputsChanged) return node;
    nodesChanged = true;
    return {
      ...node,
      recipe: {
        ...node.recipe,
        inputs: Object.fromEntries(nextInputs),
      },
    };
  });

  let resultsChanged = false;
  const nextResultsEntries = Object.entries(document.results).map(([nodeId, result]) => {
    let outputsChanged = false;
    const outputs = result.outputs?.map(output => {
      const media = rewriteCanvasMediaReference(output.media, rewrites);
      if (media === output.media) return output;
      outputsChanged = true;
      return { ...output, media };
    });
    let current = result.current;
    if (current?.kind === "media") {
      const media = rewriteCanvasMediaReference(current.media, rewrites);
      if (media !== current.media) {
        current = { kind: "media", media };
      }
    }
    if (!outputsChanged && current === result.current) return [nodeId, result] as const;
    resultsChanged = true;
    return [
      nodeId,
      {
        ...result,
        ...(outputs === undefined ? {} : { outputs }),
        ...(current === undefined ? {} : { current }),
      },
    ] as const;
  });

  if (!nodesChanged && !resultsChanged) return { document, changed: false };
  return {
    document: {
      ...document,
      nodes,
      results: Object.fromEntries(nextResultsEntries),
    },
    changed: true,
  };
}
