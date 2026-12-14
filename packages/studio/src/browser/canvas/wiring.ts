import { canvasActiveFields, type CanvasDocument, type CanvasNode, type CanvasRecipeNode, type MediaReference } from "@hypit/canvas";
import type { EffectiveModelField } from "@hypit/execution/model";
import type { CanvasModel, CanvasStudioCatalog } from "@hypit/canvas/session/protocol";
import { resolveModelLayout } from "./modelLayout.js";
import { cardSize } from "./placement.js";

export type Catalog = CanvasStudioCatalog;
export type Field = EffectiveModelField<CanvasModel["authoring"][number]>;
export type CanvasNodeShape = Omit<CanvasRecipeNode, "id"> | { readonly name?: string; readonly media: MediaReference };

export const audioCardSize = { width: 320, height: 84 };

export function filename(path: string) { return (path.split("/").at(-1) ?? path).replace(/\.media\.json$/u, ""); }

function parseAspect(value: string): number | undefined {
  const ratio = /^(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)$/iu.exec(value.trim());
  if (!ratio) return undefined;
  const w = Number(ratio[1]), h = Number(ratio[2]);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w / h : undefined;
}

function sizeForAspect(aspect: number): { width: number; height: number } {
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

function recipeAspect(node: Omit<CanvasRecipeNode, "id">, catalog: Catalog, board?: CanvasDocument): number | undefined {
  const model = catalog.models.find(item => item.id === node.recipe.model);
  const fields = model ? canvasActiveFields(node, model) : [];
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

export function nodeSize(node: CanvasNodeShape, catalog?: Catalog, naturalAspect?: number, board?: CanvasDocument) {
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
  const fields = canvasActiveFields(node, model);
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
  const fields = model ? canvasActiveFields(node, model) : [];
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
