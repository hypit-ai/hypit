import { compositorChildIds } from "../../compositor-graph.js";
import type { PictureCompositorDocument, PictureCompositorNode } from "../../gpu-compositor.js";
import type { CompositorNodeOverride, RuntimeCompositorNode } from "./types.js";

/**
 * Shared Tier-0 live node override application, per-subtree override hashing,
 * and canonical even-pixel root output density quantization.
 */

export type RootOutputDimensions = {
  readonly pixelW: number;
  readonly pixelH: number;
  readonly rootDensity: number;
  readonly densityKey: number;
};

/**
 * Single authority mapping `(canvasW, canvasH, outputDensity)` to exact even pixel dimensions
 * and quantized root density key. Shared by `render-frame.ts`, `compositor/index.ts`, and `gpu-context.ts`.
 */
export function computeRootOutputDimensions(
  canvasW: number,
  canvasH: number,
  outputDensity = 1,
): RootOutputDimensions {
  const requestedDensity = (typeof outputDensity === "number" && Number.isFinite(outputDensity) && outputDensity > 0)
    ? Math.max(0.05, Math.min(4, outputDensity))
    : 1;
  const pixelW = Math.abs(requestedDensity - 1) < 1e-6
    ? canvasW
    : Math.max(2, Math.floor((canvasW * requestedDensity) / 2) * 2);
  const pixelH = Math.abs(requestedDensity - 1) < 1e-6
    ? canvasH
    : Math.max(2, Math.floor((canvasH * requestedDensity) / 2) * 2);
  const rootDensity = canvasW > 0 ? pixelW / canvasW : requestedDensity;
  return {
    pixelW,
    pixelH,
    rootDensity,
    densityKey: Math.round(rootDensity * 1000),
  };
}

export function indexOverridesByNode(
  overrides: readonly CompositorNodeOverride[] | undefined,
): ReadonlyMap<string, readonly CompositorNodeOverride[]> | null {
  if (!overrides || overrides.length === 0) return null;
  const byNode = new Map<string, CompositorNodeOverride[]>();
  for (let i = 0; i < overrides.length; i += 1) {
    const ov = overrides[i]!;
    let list = byNode.get(ov.node);
    if (!list) {
      list = [];
      byNode.set(ov.node, list);
    }
    list.push(ov);
  }
  return byNode;
}

/**
 * Compute a deterministic override signature restricted strictly to nodes reachable from `rootId`.
 * Ensures Tier-0 60Hz dragging on an unrelated layer never invalidates feedback history or optical flow
 * caches belonging to untouched subtrees.
 */
export function computeSubtreeOverrideSig(
  rootId: string,
  compNodes: Readonly<Record<string, PictureCompositorNode>>,
  overridesByNode: ReadonlyMap<string, readonly CompositorNodeOverride[]> | null,
): string {
  if (overridesByNode === null || overridesByNode.size === 0) return "";
  const seen = new Set<string>();
  const matchedNodeIds: string[] = [];
  const stack: string[] = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (overridesByNode.has(id)) {
      matchedNodeIds.push(id);
    }
    const node = compNodes[id];
    if (!node) continue;
    for (const cid of compositorChildIds(node)) {
      if (!seen.has(cid)) stack.push(cid);
    }
  }
  if (matchedNodeIds.length === 0) return "";
  matchedNodeIds.sort();
  const relevant: CompositorNodeOverride[] = [];
  for (let i = 0; i < matchedNodeIds.length; i += 1) {
    const list = overridesByNode.get(matchedNodeIds[i]!)!;
    for (let j = 0; j < list.length; j += 1) {
      relevant.push(list[j]!);
    }
  }
  return JSON.stringify(relevant);
}

export function applyNodeOverrides(
  installed: PictureCompositorDocument,
  overrides: readonly CompositorNodeOverride[] | undefined,
): {
  readonly comp: PictureCompositorDocument;
  readonly compNodes: Record<string, RuntimeCompositorNode>;
  readonly overridesByNode: ReadonlyMap<string, readonly CompositorNodeOverride[]> | null;
} {
  const overridesByNode = indexOverridesByNode(overrides);
  if (!overrides || overrides.length === 0) {
    return {
      comp: installed,
      compNodes: installed.nodes as Record<string, RuntimeCompositorNode>,
      overridesByNode: null,
    };
  }
  let overrideUsesBackdropBlend = false;
  const nodes = Object.create(installed.nodes) as Record<string, RuntimeCompositorNode>;
  for (const change of overrides) {
    const node = nodes[change.node] ?? (installed.nodes[change.node] as RuntimeCompositorNode | undefined);
    if (!node || node.kind !== change.kind) {
      throw new Error("Unavailable Picture node override for " + change.node);
    }
    switch (change.kind) {
      case "remap":
        nodes[change.node] = {
          ...node,
          ...(change.matrix !== undefined ? { matrix: change.matrix } : {}),
          ...(change.opacity !== undefined ? { opacity: change.opacity } : {}),
        } as RuntimeCompositorNode;
        break;
      case "crop":
        nodes[change.node] = { ...node, rect: change.rect, reference: change.rect } as RuntimeCompositorNode;
        break;
      case "spatial": {
        const spatialNode = node as Extract<RuntimeCompositorNode, { readonly kind: "spatial" }>;
        nodes[change.node] = {
          ...spatialNode,
          stateOverride: {
            ...(spatialNode.stateOverride ?? {}),
            ...(change.transform !== undefined ? { transform: change.transform } : {}),
            ...(change.opacity !== undefined ? { opacity: change.opacity } : {}),
            ...(change.clip !== undefined ? { clip: change.clip } : {}),
            ...(change.clipRadius !== undefined ? { clipRadius: change.clipRadius } : {}),
          },
        } as RuntimeCompositorNode;
        break;
      }
      case "box":
        if (change.blendMode !== undefined && change.blendMode !== "normal") {
          overrideUsesBackdropBlend = true;
        }
        nodes[change.node] = {
          ...node,
          ...(change.opacity !== undefined ? { opacity: change.opacity } : {}),
          ...(change.blendMode !== undefined ? { blendMode: change.blendMode } : {}),
        } as RuntimeCompositorNode;
        break;
      case "rgb-transfer": {
        const rgbNode = node as Extract<RuntimeCompositorNode, { readonly kind: "rgb-transfer" }>;
        nodes[change.node] = {
          ...rgbNode,
          transferOverride: {
            ...(rgbNode.transferOverride ?? {}),
            ...(Object.prototype.hasOwnProperty.call(change, "linear") ? { linear: change.linear } : {}),
            ...(Object.prototype.hasOwnProperty.call(change, "correction") ? { correction: change.correction } : {}),
            ...(Object.prototype.hasOwnProperty.call(change, "detail") ? { detail: change.detail } : {}),
            ...(change.lutAmount !== undefined ? { lutAmount: change.lutAmount } : {}),
          },
        } as RuntimeCompositorNode;
        break;
      }
      case "blur": {
        const { radiusParam: _rp, ...rest } = node as Extract<RuntimeCompositorNode, { readonly kind: "blur" }>;
        nodes[change.node] = { ...rest, radius: change.radius } as RuntimeCompositorNode;
        break;
      }
      case "border": {
        const bNode = node as Extract<RuntimeCompositorNode, { readonly kind: "border" }>;
        const next: Record<string, unknown> = { ...bNode };
        if (change.color !== undefined) { next.color = change.color; delete next.colorParam; }
        if (change.width !== undefined) { next.width = change.width; delete next.widthParam; }
        nodes[change.node] = next as unknown as RuntimeCompositorNode;
        break;
      }
      case "shadow": {
        const sNode = node as Extract<RuntimeCompositorNode, { readonly kind: "shadow" }>;
        const next: Record<string, unknown> = { ...sNode };
        if (change.color !== undefined) { next.color = change.color; delete next.colorParam; }
        if (change.opacity !== undefined) { next.opacity = change.opacity; delete next.opacityParam; }
        if (change.offset !== undefined) {
          next.offset = change.offset;
          delete next.offsetParam;
          delete next.offsetXParam;
          delete next.offsetYParam;
        }
        if (change.blur !== undefined) { next.blur = change.blur; delete next.blurParam; }
        if (change.outset !== undefined) { next.outset = change.outset; }
        nodes[change.node] = next as unknown as RuntimeCompositorNode;
        break;
      }
      case "shader": {
        const shNode = node as Extract<RuntimeCompositorNode, { readonly kind: "shader" }>;
        const hasOutset = Object.prototype.hasOwnProperty.call(change, "outset");
        const hasMargin = Object.prototype.hasOwnProperty.call(change, "inputMargin");
        let nextSpatial = shNode.spatial;
        if (hasOutset && shNode.spatial !== "render") {
          const baseSp = (shNode.spatial && typeof shNode.spatial === "object") ? { ...shNode.spatial } : {};
          if (change.outset === null || change.outset === undefined) {
            delete (baseSp as { outset?: unknown }).outset;
            nextSpatial = Object.keys(baseSp).length > 0 ? baseSp : undefined;
          } else {
            nextSpatial = { ...baseSp, outset: change.outset };
          }
        }
        const next: Record<string, unknown> = {
          ...shNode,
          ...(change.uniforms !== undefined ? { uniformsOverride: { ...(shNode.uniformsOverride ?? {}), ...change.uniforms } } : {}),
        };
        if (hasOutset) {
          if (nextSpatial === undefined) delete next.spatial;
          else next.spatial = nextSpatial;
        }
        if (hasMargin) {
          if (change.inputMargin === null || change.inputMargin === undefined) delete next.inputMargin;
          else next.inputMargin = change.inputMargin;
        }
        nodes[change.node] = next as unknown as RuntimeCompositorNode;
        break;
      }
      default:
        throw new Error("Unsupported Picture node override for " + (change as { readonly node: string }).node);
    }
  }
  const comp: PictureCompositorDocument = {
    ...installed,
    nodes,
    ...(overrideUsesBackdropBlend ? { usesBackdropBlend: true, canRenderDirectToScreen: false } : {}),
  };
  return { comp, compNodes: nodes, overridesByNode };
}
