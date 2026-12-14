import type { JsonValue } from "@hypit/execution";
import { evaluateModelFields, type EffectiveModelField, type FieldRestriction, type ModelField } from "@hypit/execution/model";
import { CanvasError, type CanvasBinding, type CanvasDocument, type CanvasNode, type CanvasRecipeNode, type CanvasSource, type CanvasValue } from "./document.js";
import type { CanvasCommand } from "./transaction.js";

export type CanvasConnection = {
  readonly source: string;
  readonly target: string;
  readonly sourceHandle?: string | null;
  readonly targetHandle?: string | null;
};

export type CanvasConnectionLink = Pick<CanvasConnection, "source" | "target">
  & Partial<Pick<CanvasConnection, "sourceHandle" | "targetHandle">>;

export type CanvasWire = {
  readonly source: CanvasSource;
  readonly target: string;
  readonly input: string;
  readonly index: number;
};

export type CanvasWiringModel<F extends ModelField = ModelField> = {
  readonly id: string;
  readonly authoring: readonly F[];
  readonly restrictions: readonly FieldRestriction[];
};

export type CanvasWiringMediaEntry =
  | { readonly state: "available"; readonly reference: { readonly path: string }; readonly mediaType: string }
  | { readonly state: string; readonly reference: { readonly path: string }; readonly mediaType?: string };

export type CanvasWiringEnvironment = {
  readonly id: string;
  readonly capabilities: readonly {
    readonly capability: string;
    readonly endpoints: readonly {
      readonly id: string;
      readonly support:
        | { readonly status: "available"; readonly restrictions: readonly FieldRestriction[] }
        | { readonly status: string };
    }[];
  }[];
};

export type CanvasWiringCatalog<M extends CanvasWiringModel = CanvasWiringModel> = {
  readonly models: readonly M[];
  readonly media: { readonly entries: readonly CanvasWiringMediaEntry[] };
  readonly environments: readonly CanvasWiringEnvironment[];
};

export function canvasBindingValues(binding: CanvasBinding | undefined): readonly CanvasValue[] {
  return binding === undefined ? [] : "items" in binding ? binding.items : [binding];
}

export function canvasWires(document: CanvasDocument): CanvasWire[] {
  return document.nodes.flatMap(node => "recipe" in node ? Object.entries(node.recipe.inputs).flatMap(([input, binding]) =>
    canvasBindingValues(binding).flatMap((value, index) => "from" in value ? [{ source: value.from, target: node.id, input, index }] : [])) : []);
}

export function isCanvasResourceField(field: { readonly kind: ModelField["kind"] }): boolean {
  return field.kind === "resource" || field.kind === "resources";
}

export function canvasNodeOutputs(node: CanvasNode): string[] {
  return ["recipe" in node ? node.media : "media"];
}

export function canvasNodeSuppliesField(
  node: CanvasNode,
  output: string,
  field: { readonly kind: ModelField["kind"]; readonly media?: string },
  catalog: Pick<CanvasWiringCatalog, "media">,
): boolean {
  if (!isCanvasResourceField(field)) return false;
  if ("recipe" in node) return output === node.media && (field.media === undefined || field.media === node.media);
  const match = catalog.media.entries.find(entry => entry.reference.path === node.media.path);
  return output === "media" && match?.state === "available"
    && (field.media === undefined || (match.mediaType?.startsWith(field.media + "/") ?? false));
}

export function canvasInputCommand(node: string, input: string, binding?: CanvasBinding): CanvasCommand {
  return binding === undefined ? { kind: "input.clear", node, input } : { kind: "input.set", node, input, binding };
}

export function canvasLiteralInputs(node: Pick<CanvasRecipeNode, "recipe">): Readonly<Record<string, JsonValue | undefined>> {
  const out: Record<string, JsonValue | undefined> = {};
  for (const [name, binding] of Object.entries(node.recipe.inputs)) {
    if ("value" in binding) out[name] = binding.value;
  }
  return out;
}

/** The model as one Execution target accepts it: that Endpoint's restrictions replace the catalog default. */
export function canvasModelThrough<M extends CanvasWiringModel>(
  model: M,
  catalog: Pick<CanvasWiringCatalog, "environments">,
  target?: { readonly environment: string; readonly endpoint: string },
): M {
  const endpoint = target === undefined ? undefined : catalog.environments.find(item => item.id === target.environment)?.capabilities
    .find(item => item.capability === model.id)?.endpoints.find(item => item.id === target.endpoint);
  if (endpoint === undefined) return model;
  return { ...model, restrictions: endpoint.support.status === "available" && "restrictions" in endpoint.support ? endpoint.support.restrictions : [] };
}

export function canvasActiveFields<M extends CanvasWiringModel>(
  node: Pick<CanvasRecipeNode, "recipe">,
  model: M,
): readonly EffectiveModelField<M["authoring"][number]>[] {
  const raw = canvasLiteralInputs(node);
  if (model.restrictions.length === 0) return evaluateModelFields(model.authoring, raw, model.restrictions);
  const controls = new Set<string>();
  for (const field of model.authoring) {
    if (field.when !== undefined) controls.add(field.when.field);
    for (const override of field.overrides ?? []) controls.add(override.when.field);
  }
  if (controls.size === 0) return evaluateModelFields(model.authoring, raw, model.restrictions);
  const baseline = evaluateModelFields(model.authoring, {}, model.restrictions);
  const normalized: Record<string, JsonValue | undefined> = { ...raw };
  for (const name of controls) {
    if (!Object.hasOwn(normalized, name) || normalized[name] === undefined) continue;
    const restricted = baseline.find(field => field.name === name);
    if (restricted?.kind === "choice" && restricted.choices !== undefined && !restricted.choices.includes(String(normalized[name]))) {
      normalized[name] = restricted.default ?? restricted.choices[0];
    }
  }
  return evaluateModelFields(model.authoring, normalized, model.restrictions);
}

/** True when `node` transitively depends on `target` (a directed path from `target` to `node` exists in `links`). */
export function canvasDependsOn(links: readonly CanvasWire[], node: string, target: string): boolean {
  const seen = new Set([node]);
  const queue = [node];
  for (const next of queue) {
    if (next === target) return true;
    for (const link of links) {
      if (link.target === next && !seen.has(link.source.node)) {
        seen.add(link.source.node);
        queue.push(link.source.node);
      }
    }
  }
  return false;
}

/** Read-only check for whether a project media entry can supply `field`. */
export function canvasMediaSuppliesField(
  mediaPath: string,
  field: { readonly kind: ModelField["kind"]; readonly media?: string },
  catalog: Pick<CanvasWiringCatalog, "media">,
): boolean {
  if (!isCanvasResourceField(field)) return false;
  const match = catalog.media.entries.find(entry => entry.reference.path === mediaPath);
  return match?.state === "available"
    && (field.media === undefined || (match.mediaType?.startsWith(field.media + "/") ?? false));
}

/** Read-only check for whether `target`'s `field` can accept another incoming wire. */
export function canvasFieldAcceptsMore(
  target: CanvasRecipeNode,
  field: { readonly name: string; readonly kind: ModelField["kind"]; readonly maxItems?: number },
): boolean {
  if (!isCanvasResourceField(field)) return false;
  if (field.kind !== "resources") return true;
  const previous = canvasBindingValues(target.recipe.inputs[field.name]);
  return field.maxItems === undefined || previous.length < field.maxItems;
}

/** Read-only check for whether connecting `link` is valid and non-cyclic on `document`. */
export function canvasCanConnect(
  document: CanvasDocument,
  catalog: CanvasWiringCatalog,
  link: CanvasConnectionLink,
): boolean {
  if (connectCanvasNodes(document, catalog, link) === undefined) return false;
  return !canvasDependsOn(canvasWires(document), link.source, link.target);
}

/** Resolve and validate connecting a source output handle to a target recipe node input slot. */
export function connectCanvasNodes(
  document: CanvasDocument,
  catalog: CanvasWiringCatalog,
  link: CanvasConnectionLink,
): CanvasCommand | undefined {
  if (link.source === link.target || link.sourceHandle == null || link.targetHandle == null) return;
  const source = document.nodes.find(node => node.id === link.source);
  const target = document.nodes.find(node => node.id === link.target);
  if (source === undefined || target === undefined || !("recipe" in target)) return;
  const model = catalog.models.find(candidate => candidate.id === target.recipe.model);
  const field = model === undefined ? undefined : canvasActiveFields(target, model).find(candidate => candidate.name === link.targetHandle);
  if (field === undefined || !canvasNodeSuppliesField(source, link.sourceHandle, field, catalog)) return;
  const previous = canvasBindingValues(target.recipe.inputs[field.name]);
  const output = link.sourceHandle;
  if (previous.some(value => "from" in value && value.from.node === source.id && value.from.output === output)) return;
  const value = { from: { node: source.id, output } };
  if (field.kind !== "resources") return canvasInputCommand(target.id, field.name, value);
  if (field.maxItems !== undefined && previous.length >= field.maxItems) return;
  return canvasInputCommand(target.id, field.name, { items: [...previous, value] });
}

/** Resolve disconnecting a specific wire from a target recipe node input slot. */
export function disconnectCanvasWire(document: CanvasDocument, wire: CanvasWire): CanvasCommand | undefined {
  const target = document.nodes.find(node => node.id === wire.target);
  if (target === undefined || !("recipe" in target)) return;
  const binding = target.recipe.inputs[wire.input];
  const previous = canvasBindingValues(binding);
  const value = previous[wire.index];
  if (binding === undefined || value === undefined || !("from" in value)
      || value.from.node !== wire.source.node || value.from.output !== wire.source.output) return;
  const items = previous.filter((_, index) => index !== wire.index);
  return canvasInputCommand(target.id, wire.input, "items" in binding && items.length > 0 ? { items } : undefined);
}

/**
 * Plan downstream input replacement commands before removing (or keeping) `removingIds`.
 * Validates port compatibility and rejects cyclic replacement graphs.
 */
export function planCanvasReferenceReplacement(
  document: CanvasDocument,
  catalog: CanvasWiringCatalog,
  removingIds: readonly string[],
  replacements: readonly { readonly from: CanvasSource; readonly to: CanvasSource }[],
): readonly CanvasCommand[] {
  const removing = new Set(removingIds);
  const nodes = new Map(document.nodes.map(node => [node.id, node]));
  const portKey = (source: CanvasSource) => JSON.stringify([source.node, source.output]);
  const choices = new Map<string, CanvasSource>();

  for (const replacement of replacements) {
    const targetNode = nodes.get(replacement.to.node);
    if (targetNode === undefined) {
      throw new CanvasError("missing-node", "Replacement source " + replacement.to.node + " does not exist.", { node: replacement.to.node });
    }
    if (removing.has(targetNode.id)) {
      throw new CanvasError("invalid-binding", "Replacement source cannot be one of the removed nodes.", { node: targetNode.id });
    }
    if (!canvasNodeOutputs(targetNode).includes(replacement.to.output)) {
      throw new CanvasError("invalid-binding", "Replacement source does not expose output " + replacement.to.output + ".", { node: targetNode.id });
    }
    choices.set(portKey(replacement.from), replacement.to);
  }

  const allLinks = canvasWires(document);
  const liveLinks = allLinks.filter(link => !removing.has(link.target));
  const affected = liveLinks.filter(link => removing.has(link.source.node));
  const kept = liveLinks.filter(link => !removing.has(link.source.node));

  const rewritten: CanvasWire[] = [];
  for (const link of affected) {
    const replacement = choices.get(portKey(link.source));
    if (replacement === undefined) continue;
    const sourceNode = nodes.get(replacement.node)!;
    const targetNode = nodes.get(link.target);
    if (targetNode === undefined || !("recipe" in targetNode)) continue;
    const model = catalog.models.find(candidate => candidate.id === targetNode.recipe.model);
    const field = model === undefined ? undefined : canvasActiveFields(targetNode, model).find(candidate => candidate.name === link.input);
    if (field === undefined || !canvasNodeSuppliesField(sourceNode, replacement.output, field, catalog)) {
      throw new CanvasError("invalid-binding", `Replacement ${replacement.node}/${replacement.output} is not compatible with ${targetNode.id}/${link.input}.`, {
        node: targetNode.id,
        input: link.input,
      });
    }
    rewritten.push({ ...link, source: replacement });
  }

  const combined = [...kept, ...rewritten];
  if (rewritten.some(link => canvasDependsOn(combined, link.source.node, link.target))) {
    throw new CanvasError("link-cycle", "Replacement links would create a cycle.");
  }

  const updated = new Map<string, { node: string; input: string; binding: CanvasBinding }>();
  for (const link of affected) {
    const replacement = choices.get(portKey(link.source));
    if (replacement === undefined) continue;
    const node = nodes.get(link.target);
    if (node === undefined || !("recipe" in node)) continue;
    const key = JSON.stringify([node.id, link.input]);
    const previous = updated.get(key)?.binding ?? node.recipe.inputs[link.input];
    if (previous === undefined) continue;
    const next = canvasBindingValues(previous).map((value, index) => index === link.index ? { from: replacement } : value);
    updated.set(key, { node: node.id, input: link.input, binding: "items" in previous ? { items: next } : next[0]! });
  }

  return [...updated.values()].map(({ node, input, binding }) => canvasInputCommand(node, input, binding));
}
