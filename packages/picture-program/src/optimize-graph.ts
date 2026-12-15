import {
  analyzeCompositorColorSpaces,
  analyzeCompositorFanOut,
  analyzeCompositorStaticBounds,
  analyzeCompositorSurfaceFormats,
  analyzeCompositorVideoTemporalBudgets,
  canonicalCompositorNodePayload,
  compositorChildIds,
  compositorPostOrder,
  hash128,
  hashLutTable,
  isDestructiveStencilBlend,
} from "./compositor-graph.js";
import type { PictureCompositorDocument, PictureCompositorNode } from "./gpu-compositor.js";
import type { PictureDocument } from "./picture-program.js";
import { pictureArtifactUrl } from "./program.js";
import { isIdentityMat4, mat4Multiply, rectContains } from "./space-math.js";
import type { PictureArtifact, PictureFrameSpan, PictureVideoSource } from "./types.js";

/** True iff every frame covered by `inner` is also covered by `outer`. */
function spansCover(outer: readonly PictureFrameSpan[] | undefined, inner: readonly PictureFrameSpan[] | undefined): boolean {
  if (inner === undefined || inner.length === 0) return true;
  if (outer === undefined || outer.length === 0) return false;
  let outerIdx = 0;
  for (const span of inner) {
    let cursor = span.startFrame;
    while (cursor < span.endFrameExclusive) {
      while (outerIdx < outer.length && outer[outerIdx]!.endFrameExclusive <= cursor) outerIdx += 1;
      const candidate = outer[outerIdx];
      if (candidate === undefined || candidate.startFrame > cursor) return false;
      cursor = Math.min(span.endFrameExclusive, candidate.endFrameExclusive);
    }
  }
  return true;
}

function isPassThroughBox(node: Extract<PictureCompositorNode, { readonly kind: "box" }>): boolean {
  if (node.children.length !== 1) return false;
  if (node.opacity !== undefined && node.opacity < 1 - 1e-9) return false;
  if (node.blendMode !== undefined && node.blendMode !== "normal") return false;
  if (node.isolate === true) return false;
  if (node.clip === true) return false;
  if (node.matrix !== undefined && !isIdentityMat4(node.matrix)) return false;
  if (node.scale !== undefined && Math.abs(node.scale - 1) >= 1e-9) return false;
  if (node.offset !== undefined && (Math.abs(node.offset[0]) >= 1e-9 || Math.abs(node.offset[1]) >= 1e-9)) return false;
  return true;
}

function rewriteNodeChildren(node: PictureCompositorNode, mapId: (id: string) => string): PictureCompositorNode {
  switch (node.kind) {
    case "box": {
      let changed = false;
      const children = node.children.map(cid => {
        const next = mapId(cid);
        if (next !== cid) changed = true;
        return next;
      });
      return changed ? { ...node, children } : node;
    }
    case "crop":
    case "remap":
    case "rgb-transfer":
    case "color-space-convert":
    case "spatial":
    case "temporal":
    case "blur":
    case "border":
    case "shadow": {
      const next = mapId(node.input);
      return next === node.input ? node : { ...node, input: next };
    }
    case "dissolve": {
      const outgoing = mapId(node.outgoing);
      const incoming = mapId(node.incoming);
      return outgoing === node.outgoing && incoming === node.incoming ? node : { ...node, outgoing, incoming };
    }
    case "alpha-mix": {
      const content = node.content === undefined ? undefined : mapId(node.content);
      const effect = mapId(node.effect);
      const matte = mapId(node.matte);
      if (content === node.content && effect === node.effect && matte === node.matte) return node;
      return { ...node, ...(content === undefined ? {} : { content }), effect, matte };
    }
    case "shader":
    case "space-3d": {
      let changed = false;
      const inputs: Record<string, string> = {};
      for (const [name, cid] of Object.entries(node.inputs)) {
        const next = mapId(cid);
        if (next !== cid) changed = true;
        inputs[name] = next;
      }
      return changed ? { ...node, inputs } : node;
    }
    case "canvas-leaf": {
      if (node.inputs === undefined) return node;
      let changed = false;
      const inputs: Record<string, string> = {};
      for (const [name, cid] of Object.entries(node.inputs)) {
        const next = mapId(cid);
        if (next !== cid) changed = true;
        inputs[name] = next;
      }
      return changed ? { ...node, inputs } : node;
    }
    default:
      return node;
  }
}

export type OptimizePictureGraphInput = {
  /** Compositor nodes that must stay independently addressable for interactive `policy.nodeOverrides`. */
  readonly retainedNodes?: ReadonlySet<string> | undefined;
  /** Output canvas dimensions enabling compile-time bidirectional DOD/ROI culling. */
  readonly canvas?: { readonly width: number; readonly height: number } | undefined;
  /** Output programme frame rate enabling Stage 2 per-source temporal ring sizing. */
  readonly frameRate?: { readonly numerator: number; readonly denominator: number } | undefined;
  readonly compositor: PictureCompositorDocument;
  readonly spans: Readonly<Record<string, readonly PictureFrameSpan[]>>;
  readonly transfers?: readonly PictureDocument["transfers"][number][];
  readonly lutTables?: readonly PictureDocument["lutTables"][number][];
  readonly entries?: readonly PictureDocument["entries"][number][];
  readonly timeMaps?: PictureDocument["timeMaps"];
  readonly setups?: readonly string[];
  readonly artifacts?: readonly PictureArtifact[];
  readonly videoSources?: readonly PictureVideoSource[];
};

/**
 * Pure Stage 2 IR -> IR graph optimizer shared identically across preview, segment cache, and export:
 * 1. Algebraic simplification: folds identity `remap`, composes consecutive 4x4 `remap` matrices,
 *    strips unnecessary `isolate` & pass-through `box` wrappers, folds subframe-invariant `shutter` nodes,
 *    and prunes zero-opacity / empty-span dead branches.
 * 2. Bottom-up DAG CSE (Common Subexpression Elimination): deduplicates structurally identical pure subgraphs
 *    sharing the same working color space and frame spans into one canonical node.
 * 3. Bidirectional DOD / ROI static culling: prunes provably off-screen or completely clipped static subgraphs.
 * 4. Static execution metadata: precomputes `nodeColorSpaces`, `nodeSurfaceFormats`, `sharedNodes`,
 *    `usesBackdropBlend`, `canRenderDirectToScreen`, and per-node `subtreeSignatures`.
 */
export function optimizePictureGraph(input: OptimizePictureGraphInput): PictureCompositorDocument {
  const { compositor, spans, retainedNodes } = input;
  const working: Record<string, PictureCompositorNode> = { ...compositor.nodes };
  const resolved = new Map<string, string>();
  const visiting = new Set<string>();

  const isDeadNode = (id: string): boolean => {
    if (retainedNodes?.has(id)) return false;
    const nodeSpans = spans[id];
    if (nodeSpans === undefined || nodeSpans.length === 0) return true;
    const node = working[id];
    if (node === undefined) return true;
    if (node.kind === "box") {
      if (isDestructiveStencilBlend(node.blendMode)) return false;
      if (node.opacity !== undefined && node.opacity <= 0) return true;
      if (node.children.length === 0) return true;
    }
    return false;
  };

  // Memoized check: does a subgraph contain any non-normal blend mode requiring group isolation?
  const subtreeUsesBlend = new Map<string, boolean>();
  const blendVisiting = new Set<string>();
  const hasBackdropBlendInSubtree = (id: string): boolean => {
    const cached = subtreeUsesBlend.get(id);
    if (cached !== undefined) return cached;
    if (blendVisiting.has(id)) return false;
    const node = working[id];
    if (node === undefined) return false;
    blendVisiting.add(id);
    let found = node.kind === "box" && (retainedNodes?.has(id) === true || (node.blendMode !== undefined && node.blendMode !== "normal"));
    if (!found) {
      for (const cid of compositorChildIds(node)) {
        if (hasBackdropBlendInSubtree(cid)) { found = true; break; }
      }
    }
    blendVisiting.delete(id);
    subtreeUsesBlend.set(id, found);
    return found;
  };

  // Memoized check: is a subgraph provably invariant across fractional subframes of a physical shutter (shutter <= 1)?
  const subframeInvCache = new Map<string, boolean>();
  const subframeInvVisiting = new Set<string>();
  const isShutterSubframeInvariant = (id: string): boolean => {
    const cached = subframeInvCache.get(id);
    if (cached !== undefined) return cached;
    if (subframeInvVisiting.has(id)) return false;
    const node = working[id];
    if (node === undefined) return true;
    subframeInvVisiting.add(id);
    let invariant = false;
    switch (node.kind) {
      case "image":
      case "video":
        invariant = true;
        break;
      case "canvas-leaf":
        invariant = (node.contract.temporal === "static" || node.temporal?.mode === "sequential")
          && (node.inputs === undefined || Object.values(node.inputs).every(isShutterSubframeInvariant));
        break;
      case "path-mask":
        invariant = node.contract.temporal === "static";
        break;
      case "box":
        invariant = node.children.every(isShutterSubframeInvariant);
        break;
      case "crop":
      case "remap":
        invariant = isShutterSubframeInvariant(node.input);
        break;
      case "temporal":
        invariant = node.semantics === "shutter" && isShutterSubframeInvariant(node.input);
        break;
      case "spatial":
      case "rgb-transfer":
      case "color-space-convert":
      case "blur":
      case "border":
      case "shadow":
        invariant = node.contract.temporal === "static" && isShutterSubframeInvariant(node.input);
        break;
      case "dissolve":
        invariant = node.contract.temporal === "static"
          && isShutterSubframeInvariant(node.outgoing)
          && isShutterSubframeInvariant(node.incoming);
        break;
      case "alpha-mix":
        invariant = node.contract.temporal === "static"
          && (node.content === undefined || isShutterSubframeInvariant(node.content))
          && isShutterSubframeInvariant(node.effect)
          && isShutterSubframeInvariant(node.matte);
        break;
      case "shader":
      case "space-3d":
        invariant = node.contract.temporal === "static"
          && Object.values(node.inputs).every(isShutterSubframeInvariant);
        break;
    }
    subframeInvVisiting.delete(id);
    subframeInvCache.set(id, invariant);
    return invariant;
  };

  // Pass 1: Algebraic simplification
  const simplify = (id: string): string => {
    const existing = resolved.get(id);
    if (existing !== undefined) return existing;
    if (visiting.has(id)) return id;
    const raw = working[id];
    if (raw === undefined) {
      resolved.set(id, id);
      return id;
    }
    visiting.add(id);

    const retained = retainedNodes?.has(id) === true;
    let next: PictureCompositorNode = raw;
    switch (raw.kind) {
      case "box": {
        const nodeSpans = spans[id];
        if (!retained && ((!isDestructiveStencilBlend(raw.blendMode) && raw.opacity !== undefined && raw.opacity <= 0)
          || nodeSpans === undefined || nodeSpans.length === 0)) {
          next = { ...raw, children: [] };
        } else {
          const nextChildren: string[] = [];
          for (const cid of raw.children) {
            const simplifiedChild = simplify(cid);
            if (!isDeadNode(simplifiedChild)) nextChildren.push(simplifiedChild);
          }
          const needsIsolate = raw.isolate === true && nextChildren.some(cid => hasBackdropBlendInSubtree(cid));
          if (raw.isolate === true && !needsIsolate && !retained) {
            const { isolate: _stripped, ...rest } = raw;
            next = { ...rest, children: nextChildren };
          } else {
            next = { ...raw, children: nextChildren };
          }
        }
        working[id] = next;
        subtreeUsesBlend.delete(id);
        if (!retained && next.kind === "box" && isPassThroughBox(next)) {
          const sole = next.children[0]!;
          if (spansCover(spans[id], spans[sole])) {
            visiting.delete(id);
            resolved.set(id, sole);
            return sole;
          }
        }
        break;
      }
      case "crop": {
        const nextInput = simplify(raw.input);
        next = nextInput === raw.input ? raw : { ...raw, input: nextInput };
        working[id] = next;
        break;
      }
      case "remap": {
        const nextInput = simplify(raw.input);
        const childNode = working[nextInput];
        if (!retained && isIdentityMat4(raw.matrix) && spansCover(spans[id], spans[nextInput])) {
          visiting.delete(id);
          resolved.set(id, nextInput);
          return nextInput;
        }
        if (
          !retained && !retainedNodes?.has(nextInput)
          && childNode !== undefined
          && childNode.kind === "remap"
          && spansCover(spans[id], spans[nextInput])
          && spansCover(spans[nextInput], spans[childNode.input])
        ) {
          const composed = mat4Multiply(raw.matrix, childNode.matrix);
          if (isIdentityMat4(composed)) {
            visiting.delete(id);
            resolved.set(id, childNode.input);
            return childNode.input;
          }
          next = { ...raw, input: childNode.input, matrix: composed };
          working[id] = next;
        } else if (nextInput !== raw.input) {
          next = { ...raw, input: nextInput };
          working[id] = next;
        }
        break;
      }
      case "temporal": {
        const nextInput = simplify(raw.input);
        if (
          !retained
          && raw.semantics === "shutter"
          && spansCover(spans[id], spans[nextInput])
          && isShutterSubframeInvariant(nextInput)
        ) {
          visiting.delete(id);
          resolved.set(id, nextInput);
          return nextInput;
        }
        if (nextInput !== raw.input) {
          next = { ...raw, input: nextInput };
          working[id] = next;
        }
        subframeInvCache.delete(id);
        break;
      }
      case "rgb-transfer":
      case "color-space-convert":
      case "spatial":
      case "blur":
      case "border":
      case "shadow": {
        const nextInput = simplify(raw.input);
        if (nextInput !== raw.input) {
          next = { ...raw, input: nextInput };
          working[id] = next;
        }
        break;
      }
      case "dissolve": {
        const nextOutgoing = simplify(raw.outgoing);
        const nextIncoming = simplify(raw.incoming);
        if (nextOutgoing !== raw.outgoing || nextIncoming !== raw.incoming) {
          next = { ...raw, outgoing: nextOutgoing, incoming: nextIncoming };
          working[id] = next;
        }
        break;
      }
      case "alpha-mix": {
        const nextContent = raw.content === undefined ? undefined : simplify(raw.content);
        const nextEffect = simplify(raw.effect);
        const nextMatte = simplify(raw.matte);
        if (nextContent !== raw.content || nextEffect !== raw.effect || nextMatte !== raw.matte) {
          next = {
            ...raw,
            ...(nextContent === undefined ? {} : { content: nextContent }),
            effect: nextEffect,
            matte: nextMatte,
          };
          working[id] = next;
        }
        break;
      }
      case "shader":
      case "space-3d": {
        let changed = false;
        const nextInputs: Record<string, string> = {};
        for (const [name, cid] of Object.entries(raw.inputs)) {
          const sc = simplify(cid);
          if (sc !== cid) changed = true;
          nextInputs[name] = sc;
        }
        if (changed) {
          next = { ...raw, inputs: nextInputs };
          working[id] = next;
        }
        break;
      }
      case "canvas-leaf": {
        if (raw.inputs !== undefined) {
          let changed = false;
          const nextInputs: Record<string, string> = {};
          for (const [name, cid] of Object.entries(raw.inputs)) {
            const sc = simplify(cid);
            if (sc !== cid) changed = true;
            nextInputs[name] = sc;
          }
          if (changed) {
            next = { ...raw, inputs: nextInputs };
            working[id] = next;
          }
        }
        break;
      }
      default:
        break;
    }

    visiting.delete(id);
    resolved.set(id, id);
    return id;
  };

  let nextRoot = simplify(compositor.root);

  const pruneReachable = (rootId: string, sourceNodes: Readonly<Record<string, PictureCompositorNode>>): Record<string, PictureCompositorNode> => {
    const out: Record<string, PictureCompositorNode> = Object.create(null);
    const walk = (id: string): void => {
      if (out[id] !== undefined) return;
      const node = sourceNodes[id];
      if (node === undefined) return;
      out[id] = node;
      for (const cid of compositorChildIds(node)) walk(cid);
    };
    walk(rootId);
    return out;
  };

  let liveNodes = pruneReachable(nextRoot, working);

  // Shared lookup tables for structural fingerprinting (used by both DAG CSE and subtreeSignatures).
  const artifactByUrl = new Map((input.artifacts ?? []).map(artifact => [
    pictureArtifactUrl(artifact.id),
    { address: artifact.resource.address, mediaType: artifact.resource.mediaType, size: artifact.resource.size },
  ] as const));
  const videoById = new Map((input.videoSources ?? []).map(source => [source.id, source] as const));
  const exactVideoSourceHash = new Map((input.videoSources ?? []).map(source => [
    source.id,
    hash128(JSON.stringify([
      source.assetPath ?? source.resource.address,
      source.streamIndex,
      source.presentationStart,
      source.interpretation,
      source.reconstruction,
      source.sourceFrames,
    ])),
  ] as const));
  const entryById = new Map((input.entries ?? []).map(entry => [entry.id, entry] as const));
  const lutHashes = (input.lutTables ?? []).map(hashLutTable);
  const timeMapSignatures = input.timeMaps?.map(map => hash128(JSON.stringify(map)));

  const nodeTimingKeys = (id: string, node: PictureCompositorNode): [string, string][] => {
    const entry = entryById.get(id);
    const controls = "controls" in node ? node.controls : entry?.controls;
    const timingKeys: [string, string][] = [];
    if (controls !== undefined) {
      for (const [name, index] of Object.entries(controls).sort(([a], [b]) => a.localeCompare(b))) {
        const key = timeMapSignatures?.[index];
        if (key !== undefined) timingKeys.push([name, key]);
      }
    }
    const sourceTimeIndex = node.kind === "shader" ? node.sourceTime : entry?.sourceTime;
    if (sourceTimeIndex !== undefined) {
      const key = timeMapSignatures?.[sourceTimeIndex];
      if (key !== undefined) timingKeys.push(["source", key]);
    }
    return timingKeys;
  };

  const buildNodeStructuralPayload = (
    id: string,
    node: PictureCompositorNode,
    childRef: (cid: string) => string,
    exactVideo: boolean,
  ): unknown => {
    const entry = entryById.get(id);
    return canonicalCompositorNodePayload(id, node, {
      includeNodeId: false,
      ...(spans[id] === undefined ? {} : { spans: spans[id] }),
      artifactByUrl,
      evaluators: compositor.evaluators,
      shaders: compositor.shaders,
      ...(input.transfers === undefined ? {} : { transfers: input.transfers }),
      lutHashes,
      ...(input.setups === undefined ? {} : { setups: input.setups }),
      ...(entry === undefined ? {} : { entry }),
      videoPayload: vNode => {
        if (exactVideo) {
          return ["exact", exactVideoSourceHash.get(vNode.sourceId) ?? vNode.sourceId];
        }
        const src = videoById.get(vNode.sourceId);
        return [
          src?.assetPath ?? src?.resource.address, src?.streamIndex, src?.presentationStart,
          src?.interpretation, src?.reconstruction,
          src === undefined ? null : [src.sourceFrames.length, src.sourceFrames[0], src.sourceFrames[src.sourceFrames.length >> 1], src.sourceFrames.at(-1)],
        ];
      },
      childRef,
      ...(node.kind === "canvas-leaf" && entry?.sourceTime !== undefined
        ? { extraTiming: timeMapSignatures?.[entry.sourceTime] ?? null }
        : {}),
    });
  };

  // Pass 2: Bottom-up DAG CSE (Common Subexpression Elimination)
  // Merges structurally identical pure nodes operating in the same working color space and frame spans.
  const preCseColorSpaces = analyzeCompositorColorSpaces({
    root: nextRoot,
    nodes: liveNodes,
    ...(compositor.workingSpace === undefined ? {} : { workingSpace: compositor.workingSpace }),
  });
  const postOrder = compositorPostOrder(nextRoot, liveNodes);
  const cseSurvivor = new Map<string, string>();
  const cseTable = new Map<string, string>();
  const cseNodes: Record<string, PictureCompositorNode> = Object.create(null);

  for (let i = 0; i < postOrder.length; i++) {
    const id = postOrder[i]!;
    const rawNode = liveNodes[id]!;
    const rewritten = rewriteNodeChildren(rawNode, cid => cseSurvivor.get(cid) ?? cid);
    const cseEligible = !retainedNodes?.has(id)
      && rewritten.contract.temporal !== "sequential"
      && !(rewritten.kind === "canvas-leaf" && rewritten.temporal?.mode === "sequential");

    if (cseEligible) {
      const payload = buildNodeStructuralPayload(id, rewritten, cid => cid, true);
      const timingKeys = nodeTimingKeys(id, rewritten);
      const key = JSON.stringify([preCseColorSpaces[id] ?? "srgb", payload, timingKeys]);
      const existing = cseTable.get(key);
      if (existing !== undefined) {
        cseSurvivor.set(id, existing);
        continue;
      }
      cseTable.set(key, id);
    }
    cseSurvivor.set(id, id);
    cseNodes[id] = rewritten;
  }
  nextRoot = cseSurvivor.get(nextRoot) ?? nextRoot;
  liveNodes = pruneReachable(nextRoot, cseNodes);

  // Pass 3: Bidirectional DOD / ROI static culling + DOD-proven redundant clip/crop folding
  if (input.canvas !== undefined && input.canvas.width > 0 && input.canvas.height > 0) {
    const { dod, culledByRoi } = analyzeCompositorStaticBounds({ root: nextRoot, nodes: liveNodes }, input.canvas, retainedNodes);
    if (culledByRoi.size > 0) {
      const roiNodes: Record<string, PictureCompositorNode> = Object.create(null);
      for (const [id, node] of Object.entries(liveNodes)) {
        if (culledByRoi.has(id)) {
          // Replace culled root or still-referenced non-box slots with an empty static box so their dead subtrees prune cleanly.
          roiNodes[id] = { kind: "box", children: [], reference: node.reference, contract: { temporal: "static" } };
        } else if (node.kind === "box") {
          const kept = node.children.filter(cid => !culledByRoi.has(cid));
          roiNodes[id] = kept.length === node.children.length ? node : { ...node, children: kept };
        } else {
          roiNodes[id] = node;
        }
      }
      liveNodes = pruneReachable(nextRoot, roiNodes);
    }

    // Fold provably redundant `crop` and `box.clip` boundaries whose input static DOD lies strictly inside the clip rect.
    const foldOrder = compositorPostOrder(nextRoot, liveNodes);
    const foldSurvivor = new Map<string, string>();
    const foldedNodes: Record<string, PictureCompositorNode> = Object.create(null);
    let anyClipFolded = false;
    for (let i = 0; i < foldOrder.length; i++) {
      const id = foldOrder[i]!;
      const rawNode = liveNodes[id]!;
      const rewritten = rewriteNodeChildren(rawNode, cid => foldSurvivor.get(cid) ?? cid);
      const retained = retainedNodes?.has(id) === true;
      if (!retained && rewritten.kind === "crop") {
        const inDod = dod.get(rawNode.kind === "crop" ? rawNode.input : rewritten.input);
        if (
          inDod !== undefined
          && (inDod.kind === "empty" || (inDod.kind === "rect" && rectContains(rewritten.rect, inDod.rect)))
          && spansCover(spans[id], spans[rewritten.input])
        ) {
          foldSurvivor.set(id, rewritten.input);
          anyClipFolded = true;
          continue;
        }
      }
      if (!retained && rewritten.kind === "box" && rewritten.clip === true && rawNode.kind === "box") {
        const allInside = rawNode.children.every(cid => {
          const b = dod.get(cid);
          return b !== undefined && (b.kind === "empty" || (b.kind === "rect" && rectContains(rewritten.reference, b.rect)));
        });
        if (allInside) {
          const { clip: _droppedClip, ...unclipped } = rewritten;
          const nextBox: Extract<PictureCompositorNode, { readonly kind: "box" }> = unclipped;
          anyClipFolded = true;
          if (isPassThroughBox(nextBox) && spansCover(spans[id], spans[nextBox.children[0]!])) {
            foldSurvivor.set(id, nextBox.children[0]!);
            continue;
          }
          foldSurvivor.set(id, id);
          foldedNodes[id] = nextBox;
          continue;
        }
      }
      foldSurvivor.set(id, id);
      foldedNodes[id] = rewritten;
    }
    if (anyClipFolded) {
      nextRoot = foldSurvivor.get(nextRoot) ?? nextRoot;
      liveNodes = pruneReachable(nextRoot, foldedNodes);
    }
  }

  // Pass 4: Static execution metadata on final pruned DAG
  let usesBackdropBlend = false;
  let hasCanvasLeaf = false;
  let hasColorSpaceConvert = false;
  for (const node of Object.values(liveNodes)) {
    if (node.kind === "box" && node.blendMode !== undefined && node.blendMode !== "normal") usesBackdropBlend = true;
    if (node.kind === "canvas-leaf") hasCanvasLeaf = true;
    if (node.kind === "color-space-convert") hasColorSpaceConvert = true;
  }

  const nodeColorSpaces = analyzeCompositorColorSpaces({
    root: nextRoot,
    nodes: liveNodes,
    ...(compositor.workingSpace === undefined ? {} : { workingSpace: compositor.workingSpace }),
  });
  const nodeSurfaceFormats = analyzeCompositorSurfaceFormats({ root: nextRoot, nodes: liveNodes }, nodeColorSpaces);
  const { sharedNodes } = analyzeCompositorFanOut({ root: nextRoot, nodes: liveNodes });
  const videoTemporalBudgets = analyzeCompositorVideoTemporalBudgets(
    { root: nextRoot, nodes: liveNodes },
    input.videoSources,
    input.frameRate,
  );

  // Content-addressed subtree signatures (bottom-up memoized across final pruned DAG).
  // Transparently canonicalize retained interactive-override wrappers (pass-through box, identity/chained remap)
  // so preview (`retainedNodes` present) and export (`retainedNodes` absent) share identical subtree cache keys.
  const subtreeSignatures: Record<string, string> = {};
  const sigVisiting = new Set<string>();
  const computeSubtreeSig = (id: string): string => {
    const cached = subtreeSignatures[id];
    if (cached !== undefined) return cached;
    if (sigVisiting.has(id)) return `cycle:${id}`;
    const node = liveNodes[id];
    if (node === undefined) return "missing";
    sigVisiting.add(id);
    let sig: string;
    if (node.kind === "box" && isPassThroughBox(node) && spansCover(spans[id], spans[node.children[0]!])) {
      sig = computeSubtreeSig(node.children[0]!);
    } else if (node.kind === "remap") {
      let matrix = node.matrix;
      let innerId = node.input;
      let outerSpanId = id;
      const seenChain = new Set<string>([id]);
      while (!seenChain.has(innerId)) {
        const inner = liveNodes[innerId];
        if (inner === undefined || inner.kind !== "remap" || !spansCover(spans[outerSpanId], spans[innerId])) break;
        seenChain.add(innerId);
        matrix = mat4Multiply(matrix, inner.matrix);
        outerSpanId = innerId;
        innerId = inner.input;
      }
      if (isIdentityMat4(matrix) && spansCover(spans[id], spans[innerId])) {
        sig = computeSubtreeSig(innerId);
      } else {
        const canonicalRemap: PictureCompositorNode = innerId === node.input && matrix === node.matrix
          ? node
          : { ...node, input: innerId, matrix };
        const cs = nodeColorSpaces[id] ?? "srgb";
        const payload = buildNodeStructuralPayload(id, canonicalRemap, computeSubtreeSig, false);
        const timingKeys = nodeTimingKeys(id, canonicalRemap);
        sig = "sub-" + hash128(JSON.stringify(timingKeys.length ? [cs, payload, timingKeys] : [cs, payload]));
      }
    } else {
      const cs = nodeColorSpaces[id] ?? "srgb";
      const payload = buildNodeStructuralPayload(id, node, computeSubtreeSig, false);
      const timingKeys = nodeTimingKeys(id, node);
      sig = "sub-" + hash128(JSON.stringify(timingKeys.length ? [cs, payload, timingKeys] : [cs, payload]));
    }
    subtreeSignatures[id] = sig;
    sigVisiting.delete(id);
    return sig;
  };
  computeSubtreeSig(nextRoot);

  const rootIsLinear = compositor.workingSpace?.colorSpace === "linear-srgb";

  return {
    ...compositor,
    root: nextRoot,
    nodes: liveNodes,
    usesBackdropBlend,
    canRenderDirectToScreen: !usesBackdropBlend && !hasCanvasLeaf && !rootIsLinear && !hasColorSpaceConvert,
    nodeColorSpaces,
    nodeSurfaceFormats,
    sharedNodes,
    ...(videoTemporalBudgets === undefined ? {} : { videoTemporalBudgets }),
    subtreeSignatures,
  };
}
