import {
  analyzeCompositorColorSpaces,
  analyzeCompositorFanOut,
  analyzeCompositorStaticBounds,
  analyzeCompositorSurfaceFormats,
  analyzeCompositorVideoTemporalBudgets,
  canonicalCompositorNodePayload,
  compositorChildIds,
  compositorContentChildIds,
  compositorPostOrder,
  hash128,
  hashLutTable,
  isDestructiveStencilBlend,
} from "./compositor-graph.js";
import {
  temporalOperatorFrameRadius,
  type PictureCompositorDocument,
  type PictureCompositorNode,
} from "./gpu-compositor.js";
import { isNodeShutterSubframeInvariant, mapCompositorNodeChildren } from "./node-descriptors.js";
import type { PictureDocument } from "./picture-program.js";
import { pictureArtifactUrl } from "./program.js";
import { isIdentityMat4, mat4Multiply, rectContains } from "./space-math.js";
import { pictureTimeMapSpeedBounds } from "./time-map.js";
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

export type OptimizePictureGraphInput = {
  /** Compositor nodes that must stay independently addressable for interactive `policy.nodeOverrides`. */
  readonly retainedNodes?: ReadonlySet<string> | undefined;
  /** Output canvas dimensions enabling compile-time bidirectional DOD/ROI culling. */
  readonly canvas?: { readonly width: number; readonly height: number } | undefined;
  /** Output programme frame rate enabling Stage 2 per-source temporal ring sizing. */
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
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

export type OptimizePictureGraphResult = {
  readonly compositor: PictureCompositorDocument;
  readonly spans: Readonly<Record<string, readonly PictureFrameSpan[]>>;
};

/**
 * Pure Stage 2 IR -> IR graph optimizer shared identically across preview, segment cache, and export:
 * 1. Algebraic simplification: folds identity `remap`, composes consecutive 4x4 `remap` matrices,
 *    strips unnecessary `isolate` & pass-through `box` wrappers, folds subframe-invariant `shutter` nodes,
 *    and prunes zero-opacity / empty-span dead branches.
 * 1.4 Container-level NF-3 `workingColorSpace: "linear-srgb"` lowering for `shader` nodes enclosed in `"srgb"`,
 *    followed by adjacent-inverse `color-space-convert` cancellation and `color-space-convert <-> rgb-transfer` fusion.
 * 2. Bottom-up DAG CSE (Common Subexpression Elimination): deduplicates structurally identical pure subgraphs
 *    sharing the same working color space and frame spans into one canonical node.
 * 3. Bidirectional DOD / ROI static culling: prunes provably off-screen or completely clipped static subgraphs.
 * 4. Static execution metadata: precomputes `nodeColorSpaces`, `nodeSurfaceFormats`, `sharedNodes`,
 *    `usesBackdropBlend`, and `canRenderDirectToScreen`.
 */
export function optimizePictureGraph(input: OptimizePictureGraphInput): OptimizePictureGraphResult {
  const { compositor, spans, retainedNodes } = input;
  const working: Record<string, PictureCompositorNode> = { ...compositor.nodes };
  let workingSpans: Record<string, readonly PictureFrameSpan[]> = { ...spans };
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
    let found = (node.kind === "box" && (retainedNodes?.has(id) === true || (node.blendMode !== undefined && node.blendMode !== "normal")))
      || (node.kind === "space-3d" && node.surfaces.some(s => s.blendMode !== undefined && s.blendMode !== "normal"));
    if (!found) {
      for (const cid of compositorChildIds(node)) {
        if (hasBackdropBlendInSubtree(cid)) { found = true; break; }
      }
    }
    blendVisiting.delete(id);
    subtreeUsesBlend.set(id, found);
    return found;
  };

  const videoBySourceId = new Map((input.videoSources ?? []).map(src => [src.id, src] as const));
  const outputFps = input.frameRate.numerator / input.frameRate.denominator;
  const videoSourceCanVaryAcrossShutter = (
    src: PictureVideoSource | undefined,
    shutterReachFactor = 1,
  ): boolean => {
    if (src === undefined) return false;
    const speed = pictureTimeMapSpeedBounds(src.sourceTime);
    if (speed.max <= 1e-6 && !speed.hasCubic && !speed.hasPieceBoundaryJump) return false;
    if (src.reconstruction?.kind === "frame-blend" || src.reconstruction?.kind === "optical-flow") return true;
    if (speed.hasCubic || speed.hasWrap || speed.hasPosterize || speed.hasPieceBoundaryJump) return true;
    // Detect >1 unique coded source frame across the shutter window: covers >1x speed,
    // high-fps footage (e.g. 120/240fps @ 1x in 30fps), and >180deg leading/trailing shutters.
    const effSpeed = speed.max * Math.max(1, shutterReachFactor);
    if (src.sourceFrameRate !== undefined && src.sourceFrameRate.denominator > 0) {
      const sourceFps = src.sourceFrameRate.numerator / src.sourceFrameRate.denominator;
      if (effSpeed * sourceFps > outputFps * 1.001) return true;
      return false;
    }
    return effSpeed > 1.001;
  };

  // Memoized check: is a subgraph provably invariant across fractional subframes of a physical shutter?
  const subframeInvCache = new Map<string, boolean>();
  const subframeInvVisiting = new Set<string>();
  const isShutterSubframeInvariant = (id: string, shutterReachFactor = 1): boolean => {
    const cacheKey = shutterReachFactor <= 1 ? id : `${id}@${shutterReachFactor.toFixed(4)}`;
    const cached = subframeInvCache.get(cacheKey);
    if (cached !== undefined) return cached;
    if (subframeInvVisiting.has(cacheKey)) return false;
    const node = working[id];
    if (node === undefined) return true;
    subframeInvVisiting.add(cacheKey);
    const invariant = isNodeShutterSubframeInvariant(node, {
      isChildInvariant: cid => isShutterSubframeInvariant(cid, shutterReachFactor),
      isVideoSourceDynamic: sourceId => videoSourceCanVaryAcrossShutter(videoBySourceId.get(sourceId), shutterReachFactor),
    });
    subframeInvVisiting.delete(cacheKey);
    subframeInvCache.set(cacheKey, invariant);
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
        const radius = temporalOperatorFrameRadius(raw, input.frameRate);
        const maxOffsetFrames = Math.max(radius.back, radius.fwd);
        const shutterReachFactor = Math.max(1, maxOffsetFrames * 2);
        if (
          !retained
          && raw.semantics === "shutter"
          && (raw.anchor === undefined || raw.anchor === "centered")
          && spansCover(spans[id], spans[nextInput])
          && isShutterSubframeInvariant(nextInput, shutterReachFactor)
        ) {
          visiting.delete(id);
          resolved.set(id, nextInput);
          return nextInput;
        }
        if (nextInput !== raw.input) {
          next = { ...raw, input: nextInput };
          working[id] = next;
        }
        subframeInvCache.clear();
        break;
      }
      default: {
        const mapped = mapCompositorNodeChildren(raw, simplify);
        if (mapped !== raw) {
          next = mapped;
          working[id] = next;
        }
        break;
      }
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

  // Pass 1.35: Isolate nodes consumed simultaneously as `"linear-srgb"` color content and as raw `"data"`
  // (e.g. a shared image/video used in both the linear scene and a shader `inputEncodings: "data"` or matte branch).
  // Clones a dedicated `"__data"` copy of the data-consumed subgraph so `"data"` channels stay strictly un-gamma-warped.
  {
    const rootSpace = compositor.workingSpace?.colorSpace === "linear-srgb" ? "linear-srgb" : "srgb";
    const linearContentIds = new Set<string>();
    const dataEdgeTargets = new Set<string>();
    const seenContent = new Set<string>();
    const seenData = new Set<string>();
    const scanSpaces = (id: string, space: "srgb" | "linear-srgb", isContent: boolean): void => {
      const node = liveNodes[id];
      if (!node) return;
      const effSpace: "srgb" | "linear-srgb" = node.kind === "color-space-convert"
        ? (node.direction === "srgb-to-linear" ? "linear-srgb" : "srgb")
        : node.kind === "rgb-transfer" && node.outputSpace !== undefined
          ? node.outputSpace
          : (isContent ? space : "srgb");
      if (isContent) {
        const key = `${id}:${effSpace}`;
        if (seenContent.has(key)) return;
        seenContent.add(key);
        if (effSpace === "linear-srgb") linearContentIds.add(id);
      } else {
        if (seenData.has(id)) return;
        seenData.add(id);
        dataEdgeTargets.add(id);
      }
      if (node.kind === "color-space-convert") {
        scanSpaces(node.input, node.direction === "srgb-to-linear" ? "srgb" : "linear-srgb", true);
        return;
      }
      if (node.kind === "rgb-transfer" && node.inputSpace !== undefined) {
        scanSpaces(node.input, node.inputSpace, true);
        return;
      }
      const contentSet = new Set(compositorContentChildIds(node));
      for (const cid of compositorChildIds(node)) {
        const childIsContent = isContent && contentSet.has(cid);
        scanSpaces(cid, childIsContent ? effSpace : "srgb", childIsContent);
      }
    };
    scanSpaces(nextRoot, rootSpace, true);
    let hasDataConflict = false;
    for (const id of dataEdgeTargets) {
      if (linearContentIds.has(id)) {
        hasDataConflict = true;
        break;
      }
    }
    if (hasDataConflict) {
      const isolatedNodes: Record<string, PictureCompositorNode> = { ...liveNodes };
      const clonedDataIds = new Map<string, string>();
      const cloneForData = (cid: string): string => {
        if (!linearContentIds.has(cid)) return cid;
        const existing = clonedDataIds.get(cid);
        if (existing !== undefined) return existing;
        const orig = isolatedNodes[cid];
        if (!orig) return cid;
        let cloneId = `${cid}__data`;
        while (isolatedNodes[cloneId] !== undefined) cloneId += "_d";
        clonedDataIds.set(cid, cloneId);
        const clonedChildren = mapCompositorNodeChildren(orig, sub => cloneForData(sub));
        isolatedNodes[cloneId] = clonedChildren;
        if (workingSpans[cid] !== undefined) workingSpans[cloneId] = workingSpans[cid]!;
        return cloneId;
      };
      for (const [id, node] of Object.entries(liveNodes)) {
        const contentSet = new Set(compositorContentChildIds(node));
        let changed = false;
        const rewritten = mapCompositorNodeChildren(node, cid => {
          if (contentSet.has(cid)) return cid;
          const nextCid = cloneForData(cid);
          if (nextCid !== cid) changed = true;
          return nextCid;
        });
        if (changed) isolatedNodes[id] = rewritten;
      }
      liveNodes = pruneReachable(nextRoot, isolatedNodes);
    }
  }

  // Pass 1.4: Container-level NF-3 `shader.workingColorSpace === "linear-srgb"` lowering
  // Wraps any linear-only shader enclosed in an `"srgb"` subtree with minimal boundary CSC nodes
  // while preserving the shader's own node ID (keeping `retainedNodes` and Tier-0 overrides intact).
  {
    const preLinearSpaces = analyzeCompositorColorSpaces({
      root: nextRoot,
      nodes: liveNodes,
      ...(compositor.workingSpace === undefined ? {} : { workingSpace: compositor.workingSpace }),
    });
    const linearShaderIds: string[] = [];
    for (const [id, node] of Object.entries(liveNodes)) {
      if (node.kind === "shader" && node.workingColorSpace === "linear-srgb" && preLinearSpaces[id] === "srgb") {
        linearShaderIds.push(id);
      }
    }
    if (linearShaderIds.length > 0) {
      const wrappedNodes: Record<string, PictureCompositorNode> = { ...liveNodes };
      const outRedirect = new Map<string, string>();
      const outCscIds = new Set<string>();
      for (const id of linearShaderIds) {
        const node = wrappedNodes[id];
        if (node === undefined || node.kind !== "shader") continue;
        const wrappedInputs: Record<string, string> = {};
        for (const [inputKey, childId] of Object.entries(node.inputs)) {
          if (node.inputEncodings?.[inputKey] === "data" || preLinearSpaces[childId] === "linear-srgb") {
            wrappedInputs[inputKey] = childId;
            continue;
          }
          const inCscId = `${id}__cs_in_${inputKey}`;
          const childNode = liveNodes[childId];
          wrappedNodes[inCscId] = {
            kind: "color-space-convert",
            input: childId,
            direction: "srgb-to-linear",
            reference: childNode?.reference ?? node.reference,
            contract: { temporal: "static" },
          };
          workingSpans[inCscId] = workingSpans[childId] ?? workingSpans[id] ?? [];
          wrappedInputs[inputKey] = inCscId;
        }
        wrappedNodes[id] = { ...node, inputs: wrappedInputs };
        const outCscId = `${id}__cs_out`;
        wrappedNodes[outCscId] = {
          kind: "color-space-convert",
          input: id,
          direction: "linear-to-srgb",
          reference: node.reference,
          contract: { temporal: "static" },
        };
        workingSpans[outCscId] = workingSpans[id] ?? [];
        outRedirect.set(id, outCscId);
        outCscIds.add(outCscId);
      }
      const rewritten: Record<string, PictureCompositorNode> = Object.create(null);
      for (const [id, node] of Object.entries(wrappedNodes)) {
        rewritten[id] = outCscIds.has(id)
          ? node
          : mapCompositorNodeChildren(node, cid => outRedirect.get(cid) ?? cid);
      }
      nextRoot = outRedirect.get(nextRoot) ?? nextRoot;
      liveNodes = pruneReachable(nextRoot, rewritten);
    }
  }

  // Pass 1.45: Adjacent-inverse `color-space-convert` cancellation
  // Eliminates `srgb-to-linear(linear-to-srgb(x))` and `linear-to-srgb(srgb-to-linear(x))` pairs
  // (e.g. consecutive `bloom -> halation -> chromatic` linear shaders in an `srgb` composition) so
  // float16 scene-linear energy flows directly between shaders with zero redundant conversion passes.
  {
    const cancelOrder = compositorPostOrder(nextRoot, liveNodes);
    const cancelSurvivor = new Map<string, string>();
    const cancelledNodes: Record<string, PictureCompositorNode> = Object.create(null);
    let anyCancelled = false;
    for (let i = 0; i < cancelOrder.length; i++) {
      const id = cancelOrder[i]!;
      const rewritten = mapCompositorNodeChildren(liveNodes[id]!, cid => cancelSurvivor.get(cid) ?? cid);
      if (rewritten.kind === "color-space-convert" && !retainedNodes?.has(id)) {
        const innerId = rewritten.input;
        const inner = cancelledNodes[innerId] ?? liveNodes[innerId];
        if (
          inner?.kind === "color-space-convert"
          && !retainedNodes?.has(innerId)
          && inner.direction !== rewritten.direction
          && spansCover(workingSpans[id], workingSpans[inner.input])
          && spansCover(workingSpans[innerId], workingSpans[inner.input])
        ) {
          cancelSurvivor.set(id, inner.input);
          anyCancelled = true;
          continue;
        }
      }
      cancelSurvivor.set(id, id);
      cancelledNodes[id] = rewritten;
    }
    if (anyCancelled) {
      nextRoot = cancelSurvivor.get(nextRoot) ?? nextRoot;
      liveNodes = pruneReachable(nextRoot, cancelledNodes);
    }
  }

  // Pass 1.5: Stage 2 `color-space-convert <-> rgb-transfer` fusion
  // Eliminates runtime child-peeking by lowering adjacent unshared CSC + rgb-transfer pairs into
  // explicit `inputSpace`/`outputSpace` attributes on the fused `rgb-transfer` IR node.
  const preFuseFanOut = analyzeCompositorFanOut({ root: nextRoot, nodes: liveNodes }).fanOut;
  const preFuseSpaces = analyzeCompositorColorSpaces({
    root: nextRoot,
    nodes: liveNodes,
    ...(compositor.workingSpace === undefined ? {} : { workingSpace: compositor.workingSpace }),
  });
  const fuseOrder = compositorPostOrder(nextRoot, liveNodes);
  const fusedNodes: Record<string, PictureCompositorNode> = Object.create(null);
  let anyCscFused = false;
  for (let i = 0; i < fuseOrder.length; i++) {
    const id = fuseOrder[i]!;
    const node = liveNodes[id]!;
    // Fusion A: `rgb-transfer(color-space-convert(x))` -> fuse CSC into `rgb-transfer.inputSpace`.
    if (node.kind === "rgb-transfer" && node.inputSpace === undefined) {
      const innerId = node.input;
      const inner = fusedNodes[innerId] ?? liveNodes[innerId];
      if (
        inner?.kind === "color-space-convert"
        && !retainedNodes?.has(innerId)
        && (preFuseFanOut.get(innerId) ?? 0) === 1
        && spansCover(workingSpans[innerId], workingSpans[id])
      ) {
        const innerInputSpace = inner.direction === "srgb-to-linear" ? "srgb" : "linear-srgb";
        const ownOutSpace = node.outputSpace ?? preFuseSpaces[id] ?? "srgb";
        fusedNodes[id] = {
          ...node,
          input: inner.input,
          inputSpace: innerInputSpace,
          outputSpace: ownOutSpace,
        };
        anyCscFused = true;
        continue;
      }
    }
    // Fusion B: `color-space-convert(rgb-transfer(x))` -> fuse CSC into `rgb-transfer.outputSpace`
    // when the inner static transfer has no spatial detail blur/vignette/grain or 3D LUT.
    if (node.kind === "color-space-convert" && !retainedNodes?.has(id) && input.transfers !== undefined) {
      const innerId = node.input;
      const inner = fusedNodes[innerId] ?? liveNodes[innerId];
      if (
        inner?.kind === "rgb-transfer"
        && !retainedNodes?.has(innerId)
        && (preFuseFanOut.get(innerId) ?? 0) === 1
        && inner.evaluate === undefined
        && inner.builtinEvaluator === undefined
        && spansCover(workingSpans[innerId], workingSpans[id])
      ) {
        const expectedInnerOut = node.direction === "srgb-to-linear" ? "srgb" : "linear-srgb";
        const actualInnerOut = inner.outputSpace ?? preFuseSpaces[innerId] ?? "srgb";
        const transfer = input.transfers[inner.transfer];
        const detail = transfer?.detail;
        const lutAmount = transfer?.lut?.amount ?? 0;
        if (
          actualInnerOut === expectedInnerOut
          && (detail?.sharpen ?? 0) === 0
          && (detail?.clarity ?? 0) === 0
          && (detail?.vignette ?? 0) === 0
          && (detail?.grain ?? 0) === 0
          && lutAmount === 0
        ) {
          const outSpace = node.direction === "srgb-to-linear" ? "linear-srgb" : "srgb";
          const inSpace = inner.inputSpace ?? expectedInnerOut;
          fusedNodes[id] = {
            ...inner,
            inputSpace: inSpace,
            outputSpace: outSpace,
          };
          anyCscFused = true;
          continue;
        }
      }
    }
    fusedNodes[id] = node;
  }
  if (anyCscFused) {
    liveNodes = pruneReachable(nextRoot, fusedNodes);
  }

  // Shared lookup tables for Stage 2 DAG CSE structural fingerprinting.
  const artifactByUrl = new Map((input.artifacts ?? []).map(artifact => [
    pictureArtifactUrl(artifact.id),
    { address: artifact.resource.address, mediaType: artifact.resource.mediaType, size: artifact.resource.size },
  ] as const));
  const exactVideoSourceHash = new Map((input.videoSources ?? []).map(source => [
    source.id,
    hash128(JSON.stringify([
      source.assetPath ?? source.resource.address,
      source.streamIndex,
      source.presentationStart,
      source.interpretation,
      source.packedAlpha,
      source.sourceFrameRate,
      source.reconstruction,
      source.usage,
      source.sourceTime,
    ])),
  ] as const));
  const entryById = new Map((input.entries ?? []).map(entry => [entry.id, entry] as const));
  const lutHashes = (input.lutTables ?? []).map(hashLutTable);
  const timeMapSignatures = input.timeMaps?.map(map => hash128(JSON.stringify(map)));

  const nodeTimingKeys = (id: string, node: PictureCompositorNode): [string, string][] => {
    const entry = entryById.get(id);
    const controls = "controls" in node ? node.controls : undefined;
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
  ): unknown => {
    const entry = entryById.get(id);
    return canonicalCompositorNodePayload(id, node, {
      includeNodeId: false,
      ...(workingSpans[id] === undefined ? {} : { spans: workingSpans[id] }),
      artifactByUrl,
      evaluators: compositor.evaluators,
      shaders: compositor.shaders,
      ...(input.transfers === undefined ? {} : { transfers: input.transfers }),
      lutHashes,
      ...(input.setups === undefined ? {} : { setups: input.setups }),
      ...(entry === undefined ? {} : { entry }),
      videoPayload: vNode => ["exact", exactVideoSourceHash.get(vNode.sourceId) ?? vNode.sourceId],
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
    const rewritten = mapCompositorNodeChildren(rawNode, cid => cseSurvivor.get(cid) ?? cid);
    const cseEligible = !retainedNodes?.has(id)
      && rewritten.contract.temporal !== "sequential"
      && !(rewritten.kind === "canvas-leaf" && rewritten.temporal?.mode === "sequential");

    if (cseEligible) {
      const payload = buildNodeStructuralPayload(id, rewritten, cid => cid);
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
      const rewritten = mapCompositorNodeChildren(rawNode, cid => foldSurvivor.get(cid) ?? cid);
      const retained = retainedNodes?.has(id) === true;
      if (!retained && rewritten.kind === "crop") {
        const inDod = dod.get(rawNode.kind === "crop" ? rawNode.input : rewritten.input);
        if (
          inDod !== undefined
          && (inDod.kind === "empty" || (inDod.kind === "rect" && rectContains(rewritten.rect, inDod.rect)))
          && spansCover(workingSpans[id], workingSpans[rewritten.input])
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
          if (isPassThroughBox(nextBox) && spansCover(workingSpans[id], workingSpans[nextBox.children[0]!])) {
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
    if (
      (node.kind === "box" && node.blendMode !== undefined && node.blendMode !== "normal")
      || (node.kind === "space-3d" && node.surfaces.some(s => s.blendMode !== undefined && s.blendMode !== "normal"))
    ) usesBackdropBlend = true;
    if (node.kind === "canvas-leaf") hasCanvasLeaf = true;
    if (
      node.kind === "color-space-convert"
      || (node.kind === "rgb-transfer" && (node.inputSpace !== undefined || node.outputSpace !== undefined))
    ) {
      hasColorSpaceConvert = true;
    }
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

  const rootIsLinear = compositor.workingSpace?.colorSpace === "linear-srgb";

  return {
    compositor: {
      ...compositor,
      root: nextRoot,
      nodes: liveNodes,
      usesBackdropBlend,
      canRenderDirectToScreen: !usesBackdropBlend && !hasCanvasLeaf && !rootIsLinear && !hasColorSpaceConvert,
      nodeColorSpaces,
      nodeSurfaceFormats,
      sharedNodes,
      ...(videoTemporalBudgets === undefined ? {} : { videoTemporalBudgets }),
    },
    spans: workingSpans,
  };
}
