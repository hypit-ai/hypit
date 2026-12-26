import type { PictureCompositorNode } from "./gpu-compositor.js";

/**
 * Single authoritative metadata & structural dispatch table for every `PictureCompositorNode` kind.
 * Adding a new compositor node kind requires implementing its descriptor here (enforced exhaustively
 * at compile time), eliminating scattered `switch (node.kind)` duplication across Stage 2 and Stage 3.
 */

export type PictureCompositorNodeKind = PictureCompositorNode["kind"];
export type PictureCompositorNodeOf<K extends PictureCompositorNodeKind> = Extract<
  PictureCompositorNode,
  { readonly kind: K }
>;

export type ShutterInvarianceContext = {
  readonly isChildInvariant: (childId: string) => boolean;
  readonly isVideoSourceDynamic: (sourceId: string) => boolean;
  /** Optional runtime override for `canvas-leaf` self-invariance (inspecting live component instance metadata). */
  readonly isCanvasLeafSelfInvariant?: (node: PictureCompositorNodeOf<"canvas-leaf">) => boolean;
};

export type MediaDrivenContext = {
  readonly isChildMediaDriven: (childId: string) => boolean;
  readonly rgbTransferHasGrain: (node: PictureCompositorNodeOf<"rgb-transfer">) => boolean;
};

export type PictureCompositorNodeDescriptor<K extends PictureCompositorNodeKind> = {
  /** Direct child compositor node IDs in deterministic traversal order. */
  readonly childIds: (node: PictureCompositorNodeOf<K>) => readonly string[];
  /** Direct color/content child IDs (excludes matte-only branches for precision/color-space propagation). */
  readonly contentChildIds: (node: PictureCompositorNodeOf<K>) => readonly string[];
  /** Structural-sharing child ID rewrite: returns `node` unchanged when no child ID changes. */
  readonly mapChildren: (
    node: PictureCompositorNodeOf<K>,
    mapId: (id: string) => string,
  ) => PictureCompositorNodeOf<K>;
  /** Preserve interned table indices (`controls`, `evaluate`, `sourceTime`, `passes[].shader`) across incremental node replacement. */
  readonly preserveInternedHandles: (
    next: PictureCompositorNodeOf<K>,
    prior: PictureCompositorNodeOf<K>,
  ) => PictureCompositorNodeOf<K>;
  /** True iff this node kind produces a standalone surface directly (eligible for zero-copy handoff in `acquireInputSurfaceOrHandoff`). */
  readonly directSurfaceProducer: boolean;
  /** True iff this node is provably invariant across fractional subframes of a physical rotary shutter. */
  readonly isShutterSubframeInvariant: (
    node: PictureCompositorNodeOf<K>,
    ctx: ShutterInvarianceContext,
  ) => boolean;
  /** True iff this node's output varies solely with its upstream media inputs (no time-dependent synthesis/grain/evaluators). */
  readonly isMediaDrivenOnly: (
    node: PictureCompositorNodeOf<K>,
    ctx: MediaDrivenContext,
  ) => boolean;
  /** Known `hypit-artifact://` URL slots owned by this node kind (omitted for kinds carrying no URLs). */
  readonly artifactUrls?: (node: PictureCompositorNodeOf<K>) => readonly string[];
  /** Structural-sharing artifact URL rewrite (omitted for kinds carrying no URLs). */
  readonly rewriteArtifactUrls?: (
    node: PictureCompositorNodeOf<K>,
    rewriteUrl: (url: string) => string,
  ) => PictureCompositorNodeOf<K>;
};

const EMPTY_IDS: readonly string[] = [];

function mapRecordValues(
  record: Readonly<Record<string, string>>,
  mapVal: (value: string) => string,
): Readonly<Record<string, string>> {
  let changed = false;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    const next = mapVal(v);
    if (next !== v) changed = true;
    out[k] = next;
  }
  return changed ? out : record;
}

function mapSingleInput<T extends { readonly input: string }>(node: T, mapId: (id: string) => string): T {
  const next = mapId(node.input);
  return next === node.input ? node : { ...node, input: next };
}

function preserveControlsOnly<T extends { readonly controls?: Readonly<Record<string, number>> }>(next: T, prior: T): T {
  return prior.controls === undefined ? next : { ...next, controls: prior.controls };
}

function preserveEvalAndControls<
  T extends { readonly evaluate?: number; readonly controls?: Readonly<Record<string, number>> },
>(next: T, prior: T): T {
  if (prior.evaluate === undefined && prior.controls === undefined) return next;
  return {
    ...next,
    ...(prior.evaluate === undefined ? {} : { evaluate: prior.evaluate }),
    ...(prior.controls === undefined ? {} : { controls: prior.controls }),
  };
}

function identityNode<T>(next: T): T {
  return next;
}

type SingleInputNodeKind = "rgb-transfer" | "spatial" | "blur" | "border" | "shadow";

function singleInputDescriptor<K extends SingleInputNodeKind>(
  preserveInternedHandles: PictureCompositorNodeDescriptor<K>["preserveInternedHandles"],
  directSurfaceProducer: boolean,
  isMediaDrivenOnly?: PictureCompositorNodeDescriptor<K>["isMediaDrivenOnly"],
): PictureCompositorNodeDescriptor<K> {
  return {
    childIds: node => [(node as PictureCompositorNodeOf<SingleInputNodeKind>).input],
    contentChildIds: node => [(node as PictureCompositorNodeOf<SingleInputNodeKind>).input],
    mapChildren: mapSingleInput as PictureCompositorNodeDescriptor<K>["mapChildren"],
    preserveInternedHandles,
    directSurfaceProducer,
    isShutterSubframeInvariant: (node, ctx) => {
      const n = node as PictureCompositorNodeOf<SingleInputNodeKind>;
      return n.contract.temporal === "static" && ctx.isChildInvariant(n.input);
    },
    isMediaDrivenOnly: isMediaDrivenOnly ?? ((node, ctx) => {
      const n = node as PictureCompositorNodeOf<SingleInputNodeKind>;
      return n.contract.temporal === "static" && ctx.isChildMediaDriven(n.input);
    }),
  };
}

export const PICTURE_COMPOSITOR_NODE_DESCRIPTORS: {
  readonly [K in PictureCompositorNodeKind]: PictureCompositorNodeDescriptor<K>;
} = {
  box: {
    childIds: node => node.children,
    contentChildIds: node => node.children,
    mapChildren: (node, mapId) => {
      let changed = false;
      const children = node.children.map(cid => {
        const next = mapId(cid);
        if (next !== cid) changed = true;
        return next;
      });
      return changed ? { ...node, children } : node;
    },
    preserveInternedHandles: identityNode,
    directSurfaceProducer: false,
    isShutterSubframeInvariant: (node, ctx) => node.children.every(ctx.isChildInvariant),
    isMediaDrivenOnly: (node, ctx) => node.children.every(ctx.isChildMediaDriven),
  },
  crop: {
    childIds: node => [node.input],
    contentChildIds: node => [node.input],
    mapChildren: mapSingleInput,
    preserveInternedHandles: identityNode,
    directSurfaceProducer: false,
    isShutterSubframeInvariant: (node, ctx) => ctx.isChildInvariant(node.input),
    isMediaDrivenOnly: (node, ctx) => ctx.isChildMediaDriven(node.input),
  },
  remap: {
    childIds: node => [node.input],
    contentChildIds: node => [node.input],
    mapChildren: mapSingleInput,
    preserveInternedHandles: identityNode,
    directSurfaceProducer: false,
    isShutterSubframeInvariant: (node, ctx) => ctx.isChildInvariant(node.input),
    isMediaDrivenOnly: (node, ctx) => ctx.isChildMediaDriven(node.input),
  },
  image: {
    childIds: () => EMPTY_IDS,
    contentChildIds: () => EMPTY_IDS,
    mapChildren: identityNode,
    preserveInternedHandles: identityNode,
    directSurfaceProducer: true,
    isShutterSubframeInvariant: () => true,
    isMediaDrivenOnly: () => true,
    artifactUrls: node => [node.url],
    rewriteArtifactUrls: (node, rewriteUrl) => {
      const nextUrl = rewriteUrl(node.url);
      return nextUrl === node.url ? node : { ...node, url: nextUrl };
    },
  },
  video: {
    childIds: () => EMPTY_IDS,
    contentChildIds: () => EMPTY_IDS,
    mapChildren: identityNode,
    preserveInternedHandles: identityNode,
    directSurfaceProducer: true,
    isShutterSubframeInvariant: (node, ctx) =>
      node.contract.temporal === "static" || !ctx.isVideoSourceDynamic(node.sourceId),
    isMediaDrivenOnly: () => true,
  },
  "canvas-leaf": {
    childIds: node => (node.inputs === undefined ? EMPTY_IDS : Object.values(node.inputs)),
    contentChildIds: node => (node.inputs === undefined ? EMPTY_IDS : Object.values(node.inputs)),
    mapChildren: (node, mapId) => {
      if (node.inputs === undefined) return node;
      const inputs = mapRecordValues(node.inputs, mapId);
      return inputs === node.inputs ? node : { ...node, inputs };
    },
    preserveInternedHandles: preserveControlsOnly,
    directSurfaceProducer: true,
    isShutterSubframeInvariant: (node, ctx) => {
      const selfInv = ctx.isCanvasLeafSelfInvariant !== undefined
        ? ctx.isCanvasLeafSelfInvariant(node)
        : (node.contract.temporal === "static" || node.temporal?.mode === "sequential");
      return selfInv && (node.inputs === undefined || Object.values(node.inputs).every(ctx.isChildInvariant));
    },
    isMediaDrivenOnly: () => false,
  },
  "rgb-transfer": singleInputDescriptor<"rgb-transfer">(
    preserveEvalAndControls,
    true,
    (node, ctx) => node.contract.temporal === "static"
      && !ctx.rgbTransferHasGrain(node)
      && ctx.isChildMediaDriven(node.input),
  ),
  "alpha-mix": {
    childIds: node => (node.content === undefined ? [node.effect, node.matte] : [node.content, node.effect, node.matte]),
    contentChildIds: node => (node.content === undefined ? [node.effect] : [node.content, node.effect]),
    mapChildren: (node, mapId) => {
      const content = node.content === undefined ? undefined : mapId(node.content);
      const effect = mapId(node.effect);
      const matte = mapId(node.matte);
      if (content === node.content && effect === node.effect && matte === node.matte) return node;
      return { ...node, ...(content === undefined ? {} : { content }), effect, matte };
    },
    preserveInternedHandles: preserveControlsOnly,
    directSurfaceProducer: true,
    isShutterSubframeInvariant: (node, ctx) =>
      node.contract.temporal === "static"
      && (node.content === undefined || ctx.isChildInvariant(node.content))
      && ctx.isChildInvariant(node.effect)
      && ctx.isChildInvariant(node.matte),
    isMediaDrivenOnly: (node, ctx) =>
      node.contract.temporal === "static"
      && (node.content === undefined || ctx.isChildMediaDriven(node.content))
      && ctx.isChildMediaDriven(node.effect)
      && ctx.isChildMediaDriven(node.matte),
  },
  blur: singleInputDescriptor<"blur">(preserveControlsOnly, true),
  border: singleInputDescriptor<"border">(preserveControlsOnly, true),
  shadow: singleInputDescriptor<"shadow">(preserveControlsOnly, true),
  dissolve: {
    childIds: node => [node.outgoing, node.incoming],
    contentChildIds: node => [node.outgoing, node.incoming],
    mapChildren: (node, mapId) => {
      const outgoing = mapId(node.outgoing);
      const incoming = mapId(node.incoming);
      return outgoing === node.outgoing && incoming === node.incoming ? node : { ...node, outgoing, incoming };
    },
    preserveInternedHandles: preserveControlsOnly,
    directSurfaceProducer: true,
    isShutterSubframeInvariant: (node, ctx) =>
      node.contract.temporal === "static"
      && ctx.isChildInvariant(node.outgoing)
      && ctx.isChildInvariant(node.incoming),
    isMediaDrivenOnly: (node, ctx) =>
      node.contract.temporal === "static"
      && ctx.isChildMediaDriven(node.outgoing)
      && ctx.isChildMediaDriven(node.incoming),
  },
  "path-mask": {
    childIds: () => EMPTY_IDS,
    contentChildIds: () => EMPTY_IDS,
    mapChildren: identityNode,
    preserveInternedHandles: preserveControlsOnly,
    directSurfaceProducer: true,
    isShutterSubframeInvariant: node => node.contract.temporal === "static",
    isMediaDrivenOnly: node => node.contract.temporal === "static",
  },
  spatial: singleInputDescriptor<"spatial">(preserveEvalAndControls, false),
  shader: {
    childIds: node => Object.values(node.inputs),
    contentChildIds: node => Object.values(node.inputs),
    mapChildren: (node, mapId) => {
      const inputs = mapRecordValues(node.inputs, mapId);
      return inputs === node.inputs ? node : { ...node, inputs };
    },
    preserveInternedHandles: (next, prior) => ({
      ...next,
      passes: prior.passes.length === next.passes.length
        ? next.passes.map((pass, idx) => ({ ...pass, shader: prior.passes[idx]!.shader }))
        : next.passes,
      ...(prior.evaluate === undefined ? {} : { evaluate: prior.evaluate }),
      ...(prior.controls === undefined ? {} : { controls: prior.controls }),
      ...(prior.sourceTime === undefined ? {} : { sourceTime: prior.sourceTime }),
    }),
    directSurfaceProducer: true,
    isShutterSubframeInvariant: (node, ctx) =>
      (node.contract.temporal === "static" || node.feedback !== undefined)
      && Object.values(node.inputs).every(ctx.isChildInvariant),
    isMediaDrivenOnly: () => false,
    artifactUrls: node => (node.resources === undefined ? EMPTY_IDS : Object.values(node.resources)),
    rewriteArtifactUrls: (node, rewriteUrl) => {
      if (node.resources === undefined) return node;
      const resources = mapRecordValues(node.resources, rewriteUrl);
      return resources === node.resources ? node : { ...node, resources };
    },
  },
  "space-3d": {
    childIds: node => Object.values(node.inputs),
    contentChildIds: node => Object.values(node.inputs),
    mapChildren: (node, mapId) => {
      const inputs = mapRecordValues(node.inputs, mapId);
      return inputs === node.inputs ? node : { ...node, inputs };
    },
    preserveInternedHandles: preserveEvalAndControls,
    directSurfaceProducer: true,
    isShutterSubframeInvariant: (node, ctx) =>
      node.contract.temporal === "static" && Object.values(node.inputs).every(ctx.isChildInvariant),
    isMediaDrivenOnly: () => false,
  },
  "color-space-convert": {
    childIds: node => [node.input],
    contentChildIds: node => [node.input],
    mapChildren: mapSingleInput,
    preserveInternedHandles: identityNode,
    directSurfaceProducer: true,
    isShutterSubframeInvariant: (node, ctx) =>
      node.contract.temporal === "static" && ctx.isChildInvariant(node.input),
    isMediaDrivenOnly: (node, ctx) => ctx.isChildMediaDriven(node.input),
  },
  temporal: {
    childIds: node => [node.input],
    contentChildIds: node => [node.input],
    mapChildren: mapSingleInput,
    preserveInternedHandles: identityNode,
    directSurfaceProducer: true,
    isShutterSubframeInvariant: (node, ctx) =>
      node.semantics === "shutter" && ctx.isChildInvariant(node.input),
    isMediaDrivenOnly: () => false,
  },
};

function descriptorOf<K extends PictureCompositorNodeKind>(
  kind: K,
): PictureCompositorNodeDescriptor<K> {
  return PICTURE_COMPOSITOR_NODE_DESCRIPTORS[kind];
}

/** All direct child compositor node IDs referenced by `node`. */
export function compositorChildIds(node: PictureCompositorNode | undefined): readonly string[] {
  if (node === undefined) return EMPTY_IDS;
  return descriptorOf(node.kind).childIds(node as never);
}

/** Direct color/content child node IDs (excludes matte-only alpha/luma branches). */
export function compositorContentChildIds(node: PictureCompositorNode | undefined): readonly string[] {
  if (node === undefined) return EMPTY_IDS;
  return descriptorOf(node.kind).contentChildIds(node as never);
}

/** Structural-sharing rewrite of all direct child references on `node`. */
export function mapCompositorNodeChildren<T extends PictureCompositorNode>(
  node: T,
  mapId: (id: string) => string,
): T {
  return descriptorOf(node.kind).mapChildren(node as never, mapId) as T;
}

/** Preserve interned table handles from `prior` onto a freshly compiled replacement `next` of the same kind. */
export function preserveCompositorInternedHandles<T extends PictureCompositorNode>(
  next: T,
  prior: PictureCompositorNode | undefined,
): T {
  if (prior === undefined || prior.kind !== next.kind) return next;
  return descriptorOf(next.kind).preserveInternedHandles(next as never, prior as never) as T;
}

/** True iff `kind` produces a standalone GPU surface directly (eligible for zero-copy handoff). */
export function isDirectSurfaceProducer(kind: PictureCompositorNodeKind): boolean {
  return PICTURE_COMPOSITOR_NODE_DESCRIPTORS[kind].directSurfaceProducer;
}

/** Table-driven shutter subframe invariance predicate. */
export function isNodeShutterSubframeInvariant(
  node: PictureCompositorNode,
  ctx: ShutterInvarianceContext,
): boolean {
  return descriptorOf(node.kind).isShutterSubframeInvariant(node as never, ctx);
}

/** Table-driven media-only subtree predicate (true when node depends solely on upstream media tokens). */
export function isNodeMediaDrivenOnly(
  node: PictureCompositorNode,
  ctx: MediaDrivenContext,
): boolean {
  return descriptorOf(node.kind).isMediaDrivenOnly(node as never, ctx);
}

/** Known artifact URL slots owned by a compositor node (empty for non-asset nodes). */
export function compositorNodeArtifactUrls(node: PictureCompositorNode): readonly string[] {
  const fn = descriptorOf(node.kind).artifactUrls;
  return fn === undefined ? EMPTY_IDS : fn(node as never);
}

/** Structural-sharing artifact URL rewrite on a compositor node. */
export function rewriteCompositorNodeArtifactUrls<T extends PictureCompositorNode>(
  node: T,
  rewriteUrl: (url: string) => string,
): T {
  const fn = descriptorOf(node.kind).rewriteArtifactUrls;
  return fn === undefined ? node : (fn(node as never, rewriteUrl) as T);
}
