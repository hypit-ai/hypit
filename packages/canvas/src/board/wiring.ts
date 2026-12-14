/**
 * Pure domain graph wiring, field evaluation, aspect/size derivation, and upstream tracing
 * for Canvas documents. Zero DOM, React, or localization dependencies.
 */
import type { JsonValue } from "@hypit/execution";
import { evaluateModelFields, type EffectiveModelField } from "@hypit/execution/model";
import type { CanvasBinding, CanvasDocument, CanvasNode, CanvasRecipeNode, CanvasSource, CanvasValue } from "../document.js";
import type { CanvasModel, CanvasStudioCatalog } from "../session/protocol.js";
import type { CanvasCommand } from "../transaction.js";
import { audioCardSize, cardSize } from "./placement.js";

export type CanvasBoardCatalog = CanvasStudioCatalog;
export type CanvasRecipe = CanvasRecipeNode;
export type CanvasModelField = EffectiveModelField<CanvasModel["authoring"][number]>;

export type Wire = {
  readonly source: CanvasSource;
  readonly target: string;
  readonly input: string;
  readonly index: number;
};

export type CanvasConnection = {
  readonly source: string;
  readonly target: string;
  readonly sourceHandle?: string | null;
  readonly targetHandle?: string | null;
};

export function wireId(wire: Wire): string {
  return JSON.stringify([wire.source.node, wire.source.output, wire.target, wire.input, wire.index]);
}

export function filename(path: string): string {
  return (path.split("/").at(-1) ?? path).replace(/\.media\.json$/u, "");
}

export function parseAspect(value: string): number | undefined {
  const ratio = /^(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)$/iu.exec(value.trim());
  if (!ratio) return undefined;
  const w = Number(ratio[1]);
  const h = Number(ratio[2]);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w / h : undefined;
}

export function sizeForAspect(aspect: number): { readonly width: number; readonly height: number } {
  if (!Number.isFinite(aspect) || aspect <= 0) return cardSize;
  if (Math.abs(aspect - 1) <= 0.04) return { width: 320, height: 320 };
  if (aspect > 1) {
    const width = 368;
    return { width, height: Math.round(Math.max(120, Math.min(460, width / aspect))) };
  }
  const height = 380;
  return { width: Math.round(Math.max(180, Math.min(368, height * aspect))), height };
}

function mediaAssetAspect(path: string, catalog: CanvasBoardCatalog): number | undefined {
  const asset = catalog.media.entries.find(entry => entry.reference.path === path);
  if (!asset || asset.state !== "available" || asset.family === undefined) return undefined;
  const picture = asset.picture;
  if (!picture || !picture.codedWidth || !picture.codedHeight) return undefined;
  const rotated = picture.rotationDegrees === 90 || picture.rotationDegrees === 270;
  return rotated ? picture.codedHeight / picture.codedWidth : picture.codedWidth / picture.codedHeight;
}

function recipeAspect(node: CanvasRecipe, catalog: CanvasBoardCatalog, board?: CanvasDocument): number | undefined {
  const model = catalog.models.find(item => item.id === node.recipe.model);
  const fields = model ? activeFields(node, model) : [];
  for (const name of ["aspectRatio", "size"]) {
    const binding = node.recipe.inputs[name];
    const field = fields.find(item => item.name === name);
    const raw = binding && "value" in binding ? String(binding.value ?? "") : String(field?.default ?? "");
    const parsed = parseAspect(raw);
    if (parsed !== undefined) return parsed;
  }
  for (const name of ["firstFrame", "lastFrame", "referenceVideos", "images"]) {
    const candidate = values(node.recipe.inputs[name])[0];
    if (!candidate) continue;
    if ("media" in candidate) {
      const aspect = mediaAssetAspect(candidate.media.path, catalog);
      if (aspect !== undefined) return aspect;
    } else if ("from" in candidate && board) {
      const origin = board.nodes.find(entry => entry.id === candidate.from.node);
      if (origin) {
        const aspect = !("recipe" in origin) ? mediaAssetAspect(origin.media.path, catalog) : recipeAspect(origin, catalog);
        if (aspect !== undefined) return aspect;
      }
    }
  }
  return undefined;
}

export function nodeSize(
  node: CanvasNode,
  catalog?: CanvasBoardCatalog,
  naturalAspect?: number,
  board?: CanvasDocument,
): { readonly width: number; readonly height: number } {
  if (!catalog) return cardSize;
  if ("recipe" in node) {
    if (node.media === "audio") return audioCardSize;
    if (naturalAspect !== undefined && Number.isFinite(naturalAspect) && naturalAspect > 0) {
      return sizeForAspect(naturalAspect);
    }
    const aspect = recipeAspect(node, catalog, board);
    if (aspect !== undefined) return sizeForAspect(aspect);
    if (node.media === "video") return sizeForAspect(16 / 9);
    return cardSize;
  }
  const asset = catalog.media.entries.find(entry => entry.reference.path === node.media.path);
  if (!asset || asset.state !== "available" || asset.family === undefined) return cardSize;
  if (asset.mediaType.startsWith("audio/")) return audioCardSize;
  if (naturalAspect !== undefined && Number.isFinite(naturalAspect) && naturalAspect > 0) {
    return sizeForAspect(naturalAspect);
  }
  const aspect = mediaAssetAspect(node.media.path, catalog);
  return aspect !== undefined ? sizeForAspect(aspect) : cardSize;
}

export function nodeMediaSpec(node: CanvasNode, catalog: CanvasBoardCatalog): string | undefined {
  if ("recipe" in node) return undefined;
  const asset = catalog.media.entries.find(entry => entry.reference.path === node.media.path);
  if (!asset || asset.state !== "available" || asset.family === undefined) return undefined;
  const picture = asset.picture;
  if (picture && picture.codedWidth && picture.codedHeight) {
    const rotated = picture.rotationDegrees === 90 || picture.rotationDegrees === 270;
    const w = rotated ? picture.codedHeight : picture.codedWidth;
    const h = rotated ? picture.codedWidth : picture.codedHeight;
    return `${w}×${h}`;
  }
  return undefined;
}

export function nodeTitle(node: CanvasNode, models: readonly CanvasModel[]): string {
  return node.name ?? (!("recipe" in node) ? filename(node.media.path) : models.find(model => model.id === node.recipe.model)?.title ?? node.recipe.model);
}

export function nodeMediaMissing(node: CanvasNode, catalog: CanvasBoardCatalog): { readonly name: string; readonly reason?: string } | undefined {
  if ("recipe" in node) return undefined;
  const entry = catalog.media.entries.find(item => item.reference.path === node.media.path);
  if (entry?.state === "available") return undefined;
  return { name: filename(node.media.path), ...(entry?.diagnostic ? { reason: entry.diagnostic } : {}) };
}

export function values(binding: CanvasBinding | undefined): readonly CanvasValue[] {
  return binding === undefined ? [] : "items" in binding ? binding.items : [binding];
}

export function wires(document: CanvasDocument): Wire[] {
  return document.nodes.flatMap(node => "recipe" in node
    ? Object.entries(node.recipe.inputs).flatMap(([input, binding]) =>
      values(binding).flatMap((value, index) => "from" in value ? [{ source: value.from, target: node.id, input, index }] : []))
    : []);
}

export function resourceField(field: CanvasModelField): boolean {
  return field.kind === "resource" || field.kind === "resources";
}

export function outputsFor(node: CanvasNode): readonly string[] {
  return ["recipe" in node ? node.media : "media"];
}

export function supplies(node: CanvasNode, output: string, field: CanvasModelField, catalog: CanvasBoardCatalog): boolean {
  if (!resourceField(field)) return false;
  if ("recipe" in node) return output === node.media && (field.media === undefined || field.media === node.media);
  const match = catalog.media.entries.find(entry => entry.reference.path === node.media.path);
  return output === "media" && match?.state === "available" && (field.media === undefined || match.mediaType.startsWith(field.media + "/"));
}

export function inputCommand(node: string, input: string, binding?: CanvasBinding): CanvasCommand {
  return binding === undefined ? { kind: "input.clear", node, input } : { kind: "input.set", node, input, binding };
}

export function literalInputs(node: CanvasRecipe): Readonly<Record<string, JsonValue | undefined>> {
  const out: Record<string, JsonValue | undefined> = {};
  for (const [name, binding] of Object.entries(node.recipe.inputs)) {
    if ("value" in binding) out[name] = binding.value;
  }
  return out;
}

export function activeFields(node: CanvasRecipe, model: CanvasModel): readonly CanvasModelField[] {
  const raw = literalInputs(node);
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

type Link = Pick<CanvasConnection, "source" | "target"> & Partial<Pick<CanvasConnection, "sourceHandle" | "targetHandle">>;

export function connect(document: CanvasDocument, catalog: CanvasBoardCatalog, link: Link): CanvasCommand | undefined {
  if (link.source === link.target || link.sourceHandle == null || link.targetHandle == null) return undefined;
  const source = document.nodes.find(node => node.id === link.source);
  const target = document.nodes.find(node => node.id === link.target);
  if (source === undefined || target === undefined || !("recipe" in target)) return undefined;
  const model = catalog.models.find(item => item.id === target.recipe.model);
  const field = model === undefined ? undefined : activeFields(target, model).find(item => item.name === link.targetHandle);
  if (field === undefined || !supplies(source, link.sourceHandle, field, catalog)) return undefined;
  const previous = values(target.recipe.inputs[field.name]);
  const output = link.sourceHandle;
  if (previous.some(value => "from" in value && value.from.node === source.id && value.from.output === output)) return undefined;
  const value: CanvasValue = { from: { node: source.id, output } };
  if (field.kind !== "resources") return inputCommand(target.id, field.name, value);
  if (field.maxItems !== undefined && previous.length >= field.maxItems) return undefined;
  return inputCommand(target.id, field.name, { items: [...previous, value] });
}

export function disconnect(document: CanvasDocument, wire: Wire): CanvasCommand | undefined {
  const target = document.nodes.find(node => node.id === wire.target);
  if (target === undefined || !("recipe" in target)) return undefined;
  const binding = target.recipe.inputs[wire.input];
  const previous = values(binding);
  const value = previous[wire.index];
  if (
    binding === undefined
    || value === undefined
    || !("from" in value)
    || value.from.node !== wire.source.node
    || value.from.output !== wire.source.output
  ) {
    return undefined;
  }
  const items = previous.filter((_, index) => index !== wire.index);
  return inputCommand(target.id, wire.input, "items" in binding && items.length > 0 ? { items } : undefined);
}

/** Walk upstream dependencies of `root` across `links`. */
export function upstreamTrace(root: string, links: readonly Wire[]): {
  readonly nodes: ReadonlySet<string>;
  readonly edges: ReadonlySet<string>;
} {
  const nodes = new Set<string>([root]);
  const edges = new Set<string>();
  const queue: string[] = [root];
  for (let i = 0; i < queue.length; i += 1) {
    const target = queue[i]!;
    for (const wire of links) {
      if (wire.target !== target) continue;
      edges.add(wireId(wire));
      if (nodes.has(wire.source.node)) continue;
      nodes.add(wire.source.node);
      queue.push(wire.source.node);
    }
  }
  return { nodes, edges };
}
