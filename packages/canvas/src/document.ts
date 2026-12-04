import type { InvocationAddress, JsonValue } from "@hypit/execution";
import { verifyMediaAssetReference } from "@hypit/media-asset";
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
/** A recipe names its model by Capability Catalog id; Execution Environments decide where it runs. */
export type CanvasRecipe = { readonly model: string; readonly inputs: Readonly<Record<string, CanvasBinding>> };
type NodeIdentity = { readonly id: string; readonly name?: string };
export type CanvasRecipeNode = NodeIdentity & { readonly media: CanvasMedia; readonly recipe: CanvasRecipe };
export type CanvasNode = CanvasRecipeNode | (NodeIdentity & { readonly media: MediaReference });
export type CanvasPlacement = { readonly x: number; readonly y: number; readonly width?: number; readonly height?: number };
export type CanvasSelection = { readonly address: InvocationAddress; readonly output: string; readonly resource: string };
export type CanvasCurrent = { readonly kind: "invocation"; readonly address: InvocationAddress }
  | ({ readonly kind: "resource" } & CanvasSelection);
export type CanvasResults = {
  readonly invocations: readonly InvocationAddress[];
  readonly current?: CanvasCurrent;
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
  "invalid-request": "invalid-request", "duplicate-node": "invalid-request", "duplicate-attachment": "invalid-request",
  "link-cycle": "invalid-request", "missing-node": "not-found", "missing-media": "not-found",
  "missing-resource": "not-found", "missing-publication": "not-found", "missing-recipe": "not-found",
  "missing-attachment": "not-found", "revision-conflict": "conflict", "destination-exists": "conflict",
  "invocation-conflict": "conflict", "missing-selection": "precondition", "missing-model": "precondition",
  "upstream-pending": "precondition", "input-unavailable": "precondition", "missing-environment": "unavailable",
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

export function readAddress(value: unknown): InvocationAddress {
  const address = record(value, "Invocation address", ["environment", "invocation"]);
  const environment = identity(address.environment, "Environment id");
  const invocation = text(address.invocation, "Invocation id");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(invocation)
    || environment !== environment.toLowerCase()) throw new CanvasError("invalid-value", "Invocation address is invalid.");
  return { environment, invocation };
}

export function sameAddress(a: InvocationAddress, b: InvocationAddress): boolean {
  return a.environment === b.environment && a.invocation === b.invocation;
}

export function readSelection(value: unknown): CanvasSelection {
  const selection = record(value, "Canvas selection", ["address", "output", "resource"]);
  return { address: readAddress(selection.address), output: identity(selection.output, "Publication output"),
    resource: identity(selection.resource, "Publication resource") };
}

function readResults(value: unknown): CanvasResults {
  const result = record(value, "Canvas results", ["invocations", "current"]);
  if (!Array.isArray(result.invocations)) throw new CanvasError("invalid-value", "Attached Invocations must be an array.");
  const invocations = result.invocations.map(readAddress);
  const identities = new Set(invocations.map(({ environment, invocation }) => environment + "/" + invocation));
  if (identities.size !== invocations.length) throw new CanvasError("duplicate-attachment", "Canvas repeats an Invocation attachment.");
  if (result.current === undefined) return { invocations };
  const valueCurrent = record(result.current, "Canvas current result");
  let current: CanvasCurrent;
  if (valueCurrent.kind === "invocation") {
    current = { kind: "invocation", address: readAddress(record(valueCurrent, "Canvas current invocation", ["kind", "address"]).address) };
  } else if (valueCurrent.kind === "resource") {
    const { kind, ...selection } = valueCurrent;
    current = { kind, ...readSelection(selection) };
  } else throw new CanvasError("invalid-value", "Canvas current result must be an Invocation or a resource.");
  if (!identities.has(current.address.environment + "/" + current.address.invocation)) {
    throw new CanvasError("missing-attachment", "Canvas current result must reference an attached Invocation.");
  }
  return { invocations, current };
}

export function bindingValues(binding: CanvasBinding): readonly CanvasValue[] {
  return "items" in binding ? binding.items : [binding];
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
