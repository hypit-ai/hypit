/**
 * Pure domain graph wiring, field evaluation, aspect/size derivation, and upstream tracing
 * for Canvas documents. Zero DOM, React, or localization dependencies.
 * Core wiring rules live in `../wiring.ts` (single source of truth).
 */
import type { EffectiveModelField } from "@hypit/execution/model";
import type { CanvasDocument, CanvasNode, CanvasRecipeNode } from "../document.js";
import type { CanvasModel, CanvasStudioCatalog } from "../session/protocol.js";
import {
  canvasActiveFields,
  canvasBindingValues,
  canvasCanConnect,
  canvasDependsOn,
  canvasFieldAcceptsMore,
  canvasInputCommand,
  canvasLiteralInputs,
  canvasMediaSuppliesField,
  canvasModelThrough,
  canvasNodeOutputs,
  canvasNodeSuppliesField,
  canvasWires,
  connectCanvasNodes,
  disconnectCanvasWire,
  isCanvasResourceField,
  type CanvasConnection,
  type CanvasWire,
} from "../wiring.js";
import { audioCardSize, cardSize } from "./placement.js";

export type CanvasBoardCatalog = CanvasStudioCatalog;
export type CanvasRecipe = CanvasRecipeNode;
export type CanvasModelField = EffectiveModelField<CanvasModel["authoring"][number]>;
export type Wire = CanvasWire;
export type { CanvasConnection };

export {
  canvasActiveFields as activeFields,
  canvasBindingValues as values,
  canvasCanConnect as canConnect,
  canvasDependsOn as dependsOn,
  canvasFieldAcceptsMore as fieldAcceptsMore,
  canvasInputCommand as inputCommand,
  canvasLiteralInputs as literalInputs,
  canvasMediaSuppliesField as mediaSuppliesField,
  canvasModelThrough as modelThrough,
  canvasNodeOutputs as outputsFor,
  canvasNodeSuppliesField as supplies,
  canvasWires as wires,
  connectCanvasNodes as connect,
  disconnectCanvasWire as disconnect,
  isCanvasResourceField as resourceField,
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
  const fields = model ? canvasActiveFields(node, model) : [];
  for (const name of ["aspectRatio", "size"]) {
    const binding = node.recipe.inputs[name];
    const field = fields.find(item => item.name === name);
    const raw = binding && "value" in binding ? String(binding.value ?? "") : String(field?.default ?? "");
    const parsed = parseAspect(raw);
    if (parsed !== undefined) return parsed;
  }
  for (const name of ["firstFrame", "lastFrame", "referenceVideos", "images"]) {
    const candidate = canvasBindingValues(node.recipe.inputs[name])[0];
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
    const current = board?.results[node.id]?.current;
    if (current?.kind === "media") {
      const outputAspect = mediaAssetAspect(current.media.path, catalog);
      if (outputAspect !== undefined) return sizeForAspect(outputAspect);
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

export function nodeMediaSpec(node: CanvasNode, catalog: CanvasBoardCatalog, board?: CanvasDocument): string | undefined {
  const current = "recipe" in node ? board?.results[node.id]?.current : undefined;
  const path = !("recipe" in node) ? node.media.path : current?.kind === "media" ? current.media.path : undefined;
  if (path === undefined) return undefined;
  const asset = catalog.media.entries.find(entry => entry.reference.path === path);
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

export function nodeMediaMissing(
  node: CanvasNode,
  catalog: CanvasBoardCatalog,
  board?: CanvasDocument,
): { readonly name: string; readonly reason?: string } | undefined {
  let path: string | undefined;
  if (!("recipe" in node)) {
    path = node.media.path;
  } else {
    const current = board?.results[node.id]?.current;
    if (current?.kind === "media") path = current.media.path;
  }
  if (path === undefined) return undefined;
  const entry = catalog.media.entries.find(item => item.reference.path === path);
  if (entry?.state === "available") return undefined;
  return { name: filename(path), ...(entry?.diagnostic ? { reason: entry.diagnostic } : {}) };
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
