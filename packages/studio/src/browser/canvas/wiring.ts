import type { CanvasBinding, CanvasCommand, CanvasDocument, CanvasNode, CanvasSource, CanvasValue } from "@hypit/canvas";
import type { JsonValue } from "@hypit/execution";
import { evaluateModelFields, type EffectiveModelField } from "@hypit/execution/model";
export type CanvasConnection = {
  readonly source: string;
  readonly target: string;
  readonly sourceHandle?: string | null;
  readonly targetHandle?: string | null;
};
import type { CanvasModel, CanvasStudioCatalog } from "@hypit/canvas/session/protocol";
import { resolveModelLayout } from "./modelLayout.js";
import { cardSize } from "./placement.js";

export type Catalog = CanvasStudioCatalog;
type Recipe = Extract<CanvasNode, { recipe: unknown }>;
export type Field = EffectiveModelField<CanvasModel["authoring"][number]>;
export type Wire = { source: CanvasSource; target: string; input: string; index: number };

export const audioCardSize = { width: 320, height: 84 };

export function filename(path: string) { return (path.split("/").at(-1) ?? path).replace(/\.media\.json$/u, ""); }

export function parseAspect(value: string): number | undefined {
  const ratio = /^(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)$/iu.exec(value.trim());
  if (!ratio) return undefined;
  const w = Number(ratio[1]), h = Number(ratio[2]);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w / h : undefined;
}

export function sizeForAspect(aspect: number): { width: number; height: number } {
  if (!Number.isFinite(aspect) || aspect <= 0) return cardSize;
  if (Math.abs(aspect - 1) <= 0.04) return { width: 320, height: 320 };
  if (aspect > 1) {
    const width = 368;
    return { width, height: Math.round(Math.max(120, Math.min(460, width / aspect))) };
  }
  const height = 380;
  return { width: Math.round(Math.max(180, Math.min(368, height * aspect))), height };
}

function mediaAssetAspect(path: string, catalog: Catalog): number | undefined {
  const asset = catalog.media.entries.find(entry => entry.reference.path === path);
  if (!asset || asset.state !== "available" || asset.family === undefined) return undefined;
  const picture = asset.picture;
  if (!picture || !picture.codedWidth || !picture.codedHeight) return undefined;
  const rotated = picture.rotationDegrees === 90 || picture.rotationDegrees === 270;
  return rotated ? picture.codedHeight / picture.codedWidth : picture.codedWidth / picture.codedHeight;
}

function recipeAspect(node: Recipe, catalog: Catalog, board?: CanvasDocument): number | undefined {
  const model = catalog.models.find(item => item.id === node.recipe.model);
  const fields = model ? activeFields(node, model) : [];
  for (const name of ["aspectRatio", "size"]) {
    const binding = node.recipe.inputs[name];
    const field = fields.find(item => item.name === name);
    const raw = binding && "value" in binding ? String(binding.value ?? "") : String(field?.default ?? "");
    const parsed = parseAspect(raw);
    if (parsed !== undefined) return parsed;
  }
  // In frames/adaptive mode before generation, inherit firstFrame's aspect ratio when known.
  const firstFrame = node.recipe.inputs.firstFrame;
  if (firstFrame) {
    if ("media" in firstFrame) return mediaAssetAspect(firstFrame.media.path, catalog);
    if ("from" in firstFrame && board) {
      const origin = board.nodes.find(candidate => candidate.id === firstFrame.from.node);
      if (origin) {
        if (!("recipe" in origin)) return mediaAssetAspect(origin.media.path, catalog);
        return recipeAspect(origin, catalog);
      }
    }
  }
  return undefined;
}

export function nodeSize(node: CanvasNode, catalog?: Catalog, naturalAspect?: number, board?: CanvasDocument) {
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

export function nodeMediaSpec(node: CanvasNode, catalog: Catalog): string | undefined {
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

export function nodeTitle(node: CanvasNode, models: readonly CanvasModel[]) {
  return node.name ?? (!("recipe" in node) ? filename(node.media.path) : models.find(model => model.id === node.recipe.model)?.title ?? node.recipe.model);
}

export function nodeSpecHint(node: CanvasNode, catalog: Catalog): string | undefined {
  if (!("recipe" in node)) return undefined;
  const model = catalog.models.find(item => item.id === node.recipe.model);
  if (!model) return undefined;
  const fields = activeFields(node, model);
  const layout = resolveModelLayout(model, fields);
  const parts: string[] = [model.title];
  let specs = 0;
  for (const { field } of layout.bar) {
    if (specs >= 2) break;
    if (field.kind === "boolean" || field.name === "mode") continue;
    const binding = node.recipe.inputs[field.name];
    const raw = binding && "value" in binding ? binding.value : field.default;
    if (raw === undefined || raw === null || raw === "") continue;
    const str = String(raw);
    const label = field.choiceLabels?.[str] ?? (field.unit ? `${str} ${field.unit}` : str);
    parts.push(label);
    specs++;
  }
  return parts.join(" / ");
}

export function nodeAudioCaption(node: CanvasNode, catalog: Catalog): string | undefined {
  if (!("recipe" in node) || node.media !== "audio") return undefined;
  const model = catalog.models.find(item => item.id === node.recipe.model);
  const fields = model ? activeFields(node, model) : [];
  const layout = resolveModelLayout(model, fields);
  const contentFields = layout.content.map(block => block.field);
  const preferred = [
    ...contentFields.filter(field => field.name === "text" || field.name === "prompt"),
    ...contentFields.filter(field => field.name !== "text" && field.name !== "prompt"),
  ];
  for (const field of preferred) {
    if (field.disabled) continue;
    const binding = node.recipe.inputs[field.name];
    if (binding && "value" in binding && typeof binding.value === "string") {
      const cleaned = binding.value.replace(/\s+/gu, " ").trim();
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}

export function nodeMediaMissing(node: CanvasNode, catalog: Catalog): { name: string; reason?: string } | undefined {
  if ("recipe" in node) return undefined;
  const entry = catalog.media.entries.find(item => item.reference.path === node.media.path);
  if (entry?.state === "available") return undefined;
  return { name: filename(node.media.path), ...(entry?.diagnostic ? { reason: entry.diagnostic } : {}) };
}

export function values(binding: CanvasBinding | undefined): readonly CanvasValue[] {
  return binding === undefined ? [] : "items" in binding ? binding.items : [binding];
}

export function wires(document: CanvasDocument): Wire[] {
  return document.nodes.flatMap(node => "recipe" in node ? Object.entries(node.recipe.inputs).flatMap(([input, binding]) =>
    values(binding).flatMap((value, index) => "from" in value ? [{ source: value.from, target: node.id, input, index }] : [])) : []);
}

export function resourceField(field: Field) { return field.kind === "resource" || field.kind === "resources"; }

export function outputsFor(node: CanvasNode) {
  return ["recipe" in node ? node.media : "media"];
}

export function supplies(node: CanvasNode, output: string, field: Field, catalog: Catalog) {
  if (!resourceField(field)) return false;
  if ("recipe" in node) return output === node.media && (field.media === undefined || field.media === node.media);
  const match = catalog.media.entries.find(entry => entry.reference.path === node.media.path);
  return output === "media" && match?.state === "available" && (field.media === undefined || match.mediaType.startsWith(field.media + "/"));
}

export function inputCommand(node: string, input: string, binding?: CanvasBinding): CanvasCommand {
  return binding === undefined ? { kind: "input.clear", node, input } : { kind: "input.set", node, input, binding };
}

type Link = Pick<CanvasConnection, "source" | "target"> & Partial<Pick<CanvasConnection, "sourceHandle" | "targetHandle">>;

export function literalInputs(node: Recipe): Readonly<Record<string, JsonValue | undefined>> {
  const out: Record<string, JsonValue | undefined> = {};
  for (const [name, binding] of Object.entries(node.recipe.inputs)) {
    if ("value" in binding) out[name] = binding.value;
  }
  return out;
}

/** The model as one Execution target accepts it: that Endpoint's restrictions replace the catalog default. */
export function modelThrough(model: CanvasModel, catalog: Catalog, target?: { readonly environment: string; readonly endpoint: string }): CanvasModel {
  const endpoint = target === undefined ? undefined : catalog.environments.find(item => item.id === target.environment)?.capabilities
    .find(item => item.capability === model.id)?.endpoints.find(item => item.id === target.endpoint);
  if (endpoint === undefined) return model;
  return { ...model, restrictions: endpoint.support.status === "available" ? endpoint.support.restrictions : [] };
}

export function activeFields(node: Recipe, model: CanvasModel): readonly Field[] {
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

export function connect(document: CanvasDocument, catalog: Catalog, link: Link): CanvasCommand | undefined {
  if (link.source === link.target || link.sourceHandle == null || link.targetHandle == null) return;
  const source = document.nodes.find(node => node.id === link.source);
  const target = document.nodes.find(node => node.id === link.target);
  if (source === undefined || target === undefined || !("recipe" in target)) return;
  const model = catalog.models.find(model => model.id === target.recipe.model);
  const field = model === undefined ? undefined : activeFields(target, model).find(field => field.name === link.targetHandle);
  if (field === undefined || !supplies(source, link.sourceHandle, field, catalog)) return;
  const previous = values(target.recipe.inputs[field.name]);
  const output = link.sourceHandle;
  if (previous.some(value => "from" in value && value.from.node === source.id && value.from.output === output)) return;
  const value = { from: { node: source.id, output } };
  if (field.kind !== "resources") return inputCommand(target.id, field.name, value);
  if (field.maxItems !== undefined && previous.length >= field.maxItems) return;
  return inputCommand(target.id, field.name, { items: [...previous, value] });
}

export function disconnect(document: CanvasDocument, wire: Wire): CanvasCommand | undefined {
  const target = document.nodes.find(node => node.id === wire.target);
  if (target === undefined || !("recipe" in target)) return;
  const binding = target.recipe.inputs[wire.input];
  const previous = values(binding);
  const value = previous[wire.index];
  if (binding === undefined || value === undefined || !("from" in value)
      || value.from.node !== wire.source.node || value.from.output !== wire.source.output) return;
  const items = previous.filter((_, index) => index !== wire.index);
  return inputCommand(target.id, wire.input, "items" in binding && items.length > 0 ? { items } : undefined);
}
