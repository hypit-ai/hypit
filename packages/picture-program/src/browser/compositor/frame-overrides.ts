import { compositorChildIds } from "../../compositor-graph.js";
import type { PictureCompositorDocument, PictureCompositorNode, PictureNodeOverride } from "../../gpu-compositor.js";
import type { RuntimeCompositorNode } from "./types.js";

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
 * and quantized root density key. Shared by `render-frame.ts`, `compositor/index.ts`, and `compositor-core.ts`.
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
  overrides: readonly PictureNodeOverride[] | undefined,
): ReadonlyMap<string, readonly PictureNodeOverride[]> | null {
  if (!overrides || overrides.length === 0) return null;
  const byNode = new Map<string, PictureNodeOverride[]>();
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
  overridesByNode: ReadonlyMap<string, readonly PictureNodeOverride[]> | null,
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
  const relevant: PictureNodeOverride[] = [];
  for (let i = 0; i < matchedNodeIds.length; i += 1) {
    const list = overridesByNode.get(matchedNodeIds[i]!)!;
    for (let j = 0; j < list.length; j += 1) {
      relevant.push(list[j]!);
    }
  }
  return JSON.stringify(relevant);
}

type OverrideKind = PictureNodeOverride["kind"];
type OverrideApplier<K extends OverrideKind> = (
  node: Extract<RuntimeCompositorNode, { readonly kind: K }>,
  change: Extract<PictureNodeOverride, { readonly kind: K }>,
  flags: { usesBackdropBlend: boolean },
) => RuntimeCompositorNode;

const OVERRIDE_APPLIERS: { readonly [K in OverrideKind]: OverrideApplier<K> } = {
  remap: (node, change) => ({
    ...node,
    ...(change.matrix !== undefined ? { matrix: change.matrix } : {}),
    ...(change.opacity !== undefined ? { opacity: change.opacity } : {}),
  }) as RuntimeCompositorNode,
  crop: (node, change) => ({ ...node, rect: change.rect, reference: change.rect }) as RuntimeCompositorNode,
  spatial: (node, change) => ({
    ...node,
    stateOverride: {
      ...(node.stateOverride ?? {}),
      ...(Object.prototype.hasOwnProperty.call(change, "transform") ? { transform: change.transform } : {}),
      ...(Object.prototype.hasOwnProperty.call(change, "opacity") ? { opacity: change.opacity } : {}),
      ...(Object.prototype.hasOwnProperty.call(change, "clip") ? { clip: change.clip } : {}),
      ...(change.clipRadius !== undefined ? { clipRadius: change.clipRadius } : {}),
    },
  }) as RuntimeCompositorNode,
  box: (node, change, flags) => {
    if (change.blendMode !== undefined && change.blendMode !== "normal") {
      flags.usesBackdropBlend = true;
    }
    return {
      ...node,
      ...(change.opacity !== undefined ? { opacity: change.opacity } : {}),
      ...(change.blendMode !== undefined ? { blendMode: change.blendMode } : {}),
    } as RuntimeCompositorNode;
  },
  "rgb-transfer": (node, change) => ({
    ...node,
    transferOverride: {
      ...(node.transferOverride ?? {}),
      ...(Object.prototype.hasOwnProperty.call(change, "linear") ? { linear: change.linear } : {}),
      ...(Object.prototype.hasOwnProperty.call(change, "correction") ? { correction: change.correction } : {}),
      ...(Object.prototype.hasOwnProperty.call(change, "detail") ? { detail: change.detail } : {}),
      ...(change.lutAmount !== undefined ? { lutAmount: change.lutAmount } : {}),
    },
  }) as RuntimeCompositorNode,
  blur: (node, change) => {
    const { radiusParam: _rp, ...rest } = node;
    const next: Record<string, unknown> = { ...rest, radius: change.radius };
    if (Object.prototype.hasOwnProperty.call(change, "outset")) {
      if (change.outset === null || change.outset === undefined) delete next.outset;
      else next.outset = change.outset;
    }
    return next as unknown as RuntimeCompositorNode;
  },
  border: (node, change) => {
    const next: Record<string, unknown> = { ...node };
    if (change.color !== undefined) { next.color = change.color; delete next.colorParam; }
    if (change.width !== undefined) { next.width = change.width; delete next.widthParam; }
    return next as unknown as RuntimeCompositorNode;
  },
  shadow: (node, change) => {
    const next: Record<string, unknown> = { ...node };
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
    return next as unknown as RuntimeCompositorNode;
  },
  shader: (node, change) => {
    const hasOutset = Object.prototype.hasOwnProperty.call(change, "outset");
    const hasMargin = Object.prototype.hasOwnProperty.call(change, "inputMargin");
    let nextSpatial = node.spatial;
    if (hasOutset && node.spatial !== "render") {
      const baseSp = (node.spatial && typeof node.spatial === "object") ? { ...node.spatial } : {};
      if (change.outset === null || change.outset === undefined) {
        delete (baseSp as { outset?: unknown }).outset;
        nextSpatial = Object.keys(baseSp).length > 0 ? baseSp : undefined;
      } else {
        nextSpatial = { ...baseSp, outset: change.outset };
      }
    }
    const next: Record<string, unknown> = {
      ...node,
      ...(change.uniforms !== undefined ? { uniformsOverride: { ...(node.uniformsOverride ?? {}), ...change.uniforms } } : {}),
    };
    if (hasOutset) {
      if (nextSpatial === undefined) delete next.spatial;
      else next.spatial = nextSpatial;
    }
    if (hasMargin) {
      if (change.inputMargin === null || change.inputMargin === undefined) delete next.inputMargin;
      else next.inputMargin = change.inputMargin;
    }
    return next as unknown as RuntimeCompositorNode;
  },
};

export function applyNodeOverrides(
  installed: PictureCompositorDocument,
  overrides: readonly PictureNodeOverride[] | undefined,
): {
  readonly comp: PictureCompositorDocument;
  readonly compNodes: Record<string, RuntimeCompositorNode>;
  readonly overridesByNode: ReadonlyMap<string, readonly PictureNodeOverride[]> | null;
} {
  if (!overrides || overrides.length === 0) {
    return {
      comp: installed,
      compNodes: installed.nodes as Record<string, RuntimeCompositorNode>,
      overridesByNode: null,
    };
  }
  const flags = { usesBackdropBlend: false };
  const nodes = Object.create(installed.nodes) as Record<string, RuntimeCompositorNode>;
  const applied: PictureNodeOverride[] = [];
  for (const change of overrides) {
    const node = nodes[change.node] ?? (installed.nodes[change.node] as RuntimeCompositorNode | undefined);
    // Ignore stale interactive overrides whose target node disappeared or changed kind across a
    // concurrent `updateProgram`, rendering the newly installed authoritative graph cleanly.
    if (!node || node.kind !== change.kind) {
      continue;
    }
    const apply = OVERRIDE_APPLIERS[change.kind] as OverrideApplier<OverrideKind> | undefined;
    if (apply === undefined) {
      continue;
    }
    nodes[change.node] = apply(node as never, change as never, flags);
    applied.push(change);
  }
  if (applied.length === 0) {
    return {
      comp: installed,
      compNodes: installed.nodes as Record<string, RuntimeCompositorNode>,
      overridesByNode: null,
    };
  }
  const comp: PictureCompositorDocument = {
    ...installed,
    nodes,
    ...(flags.usesBackdropBlend ? { usesBackdropBlend: true, canRenderDirectToScreen: false } : {}),
  };
  return { comp, compNodes: nodes, overridesByNode: indexOverridesByNode(applied) };
}
