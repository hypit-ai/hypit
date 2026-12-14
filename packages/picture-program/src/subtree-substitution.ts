import type { MediaResource, VideoPackedAlpha } from "@hypit/media";
import { analyzeCompositorStaticBounds, compositorChildIds } from "./compositor-graph.js";
import { joinPictureTemporalMode, type PictureCompositorNode, type PictureNodeTemporalMode } from "./gpu-compositor.js";
import { optimizePictureGraph } from "./optimize-graph.js";
import { computePictureSegments, type PictureDocument } from "./picture-program.js";
import type { PictureRect } from "./picture-space.js";
import { assertPictureProgram } from "./program.js";
import { rectUnion } from "./space-math.js";
import type { PictureArtifact, PictureFrameSpan, PictureProgram, PictureVideoSource, PictureWorkingSpace } from "./types.js";

export type CachedSubtreeReplacement = {
  readonly subtreeSignature: string;
  readonly resource: MediaResource;
  readonly streamIndex: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly interpretation: PictureVideoSource["interpretation"];
  /** Programme frame where this cached subtree clip begins (defaults to 0). */
  readonly startFrame?: number;
  /** World-space baked region (including DOD outset when the isolated subtree extends beyond `node.reference`). */
  readonly reference?: PictureRect;
  /** Packed-alpha video layout (e.g. "vertical-stack" Color+Alpha H.264 MP4). */
  readonly packedAlpha?: VideoPackedAlpha;
  /** Optional explicit physical cache location (`host-disk` vs `client-opfs`). */
  readonly location?:
    | { readonly kind: "host-disk"; readonly path: string }
    | { readonly kind: "client-opfs"; readonly clientId: string; readonly opfsKey: string };
};

export type SubtreeCacheCandidateReason =
  | "shared-signal"
  | "space-3d"
  | "temporal"
  | "shader"
  | "sequential"
  | "heavy-stack";

export type SubtreeCacheCandidate = {
  readonly nodeId: string;
  readonly subtreeSignature: string;
  readonly reason: SubtreeCacheCandidateReason;
  readonly frameCount: number;
};

function pruneProgramReachable(
  base: PictureProgram,
  nextDoc: PictureDocument,
  extraArtifacts: readonly PictureArtifact[],
  extraVideoSources: readonly PictureVideoSource[],
): PictureProgram {
  const liveComp = new Set<string>();
  const visitComp = (id: string): void => {
    if (liveComp.has(id)) return;
    const node = nextDoc.compositor.nodes[id];
    if (node === undefined) return;
    liveComp.add(id);
    for (const cid of compositorChildIds(node)) visitComp(cid);
  };
  visitComp(nextDoc.compositor.root);

  const liveSpans: Record<string, readonly PictureFrameSpan[]> = {};
  for (const id of liveComp) {
    if (nextDoc.spans[id] !== undefined) liveSpans[id] = nextDoc.spans[id]!;
  }
  const liveEntries = nextDoc.entries.filter(entry => liveComp.has(entry.id));
  const liveResourceUrls = new Set<string>();
  for (const entry of liveEntries) {
    for (const url of Object.values(entry.resources)) liveResourceUrls.add(url);
  }
  const liveFonts = nextDoc.fonts.filter(font => liveResourceUrls.has(font.url));

  const liveCompNodes: Record<string, PictureCompositorNode> = {};
  for (const id of liveComp) liveCompNodes[id] = nextDoc.compositor.nodes[id]!;

  const liveVideoSourceIds = new Set<string>();
  for (const node of Object.values(liveCompNodes)) {
    if (node.kind === "video") liveVideoSourceIds.add(node.sourceId);
  }
  const allVideos = [...base.videoSources, ...extraVideoSources];
  const videoSources = allVideos.filter(src => liveVideoSourceIds.has(src.id));

  const docWithoutSegments: Omit<PictureDocument, "segments"> = {
    ...nextDoc,
    spans: liveSpans,
    fonts: liveFonts,
    entries: liveEntries,
    compositor: {
      ...nextDoc.compositor,
      nodes: liveCompNodes,
    },
  };

  const ARTIFACT_URI = /hypit-artifact:\/\/([A-Za-z][A-Za-z0-9._:-]*)/gu;
  const referencedArtifacts = new Set<string>([
    ...[...JSON.stringify(docWithoutSegments).matchAll(ARTIFACT_URI)].map(match => match[1]!),
    ...videoSources.map(src => src.artifactId),
  ]);
  const artifactMap = new Map<string, PictureArtifact>();
  for (const artifact of [...base.artifacts, ...extraArtifacts]) {
    if (referencedArtifacts.has(artifact.id) && !artifactMap.has(artifact.id)) {
      artifactMap.set(artifact.id, artifact);
    }
  }
  const artifacts = [...artifactMap.values()];

  const optimizedCompositor = optimizePictureGraph({
    canvas: base.canvas,
    frameRate: base.frameRate,
    compositor: docWithoutSegments.compositor,
    spans: docWithoutSegments.spans,
    transfers: docWithoutSegments.transfers,
    lutTables: docWithoutSegments.lutTables,
    entries: docWithoutSegments.entries,
    timeMaps: docWithoutSegments.timeMaps,
    setups: docWithoutSegments.setups,
    artifacts,
    videoSources,
  });
  const baseWithOpt: Omit<PictureDocument, "segments"> = {
    ...docWithoutSegments,
    compositor: optimizedCompositor,
  };
  const segments = computePictureSegments({
    frameRate: base.frameRate,
    frameCount: base.frameCount,
    canvas: base.canvas,
    document: baseWithOpt,
    artifacts,
    videoSources,
  });
  const temporal = segments.reduce<PictureNodeTemporalMode>(
    (acc, seg) => joinPictureTemporalMode(acc, seg.temporal),
    "static",
  );
  const program: PictureProgram = {
    ...base,
    artifacts,
    videoSources,
    document: {
      ...baseWithOpt,
      compositor: { ...optimizedCompositor, temporal },
      segments,
    },
  };
  assertPictureProgram(program);
  return program;
}

const MAX_BAKED_SUBTREE_EXTENT = 8192;

/**
 * Isolate a single compositor subtree `nodeId` into a standalone straight-alpha `PictureProgram`:
 * - Expands the baked canvas to cover the node's static DOD (preserving blur/shadow/canvas-leaf outset);
 * - Preserves the node's exact precomputed working color space (`srgb` vs `linear-srgb`), preventing
 *   double-gamma when isolating an sRGB child inside a `linear-srgb` parent or vice versa.
 */
export function isolateSubtreeProgram(
  program: PictureProgram,
  nodeId: string,
): { readonly program: PictureProgram; readonly startFrame: number; readonly frameCount: number; readonly reference: PictureRect } {
  const comp = program.document.compositor;
  const node = comp.nodes[nodeId];
  if (node === undefined) throw new Error(`Cannot isolate missing compositor node ${nodeId}.`);
  const nodeSpans = program.document.spans[nodeId] ?? [];
  if (nodeSpans.length === 0) throw new Error(`Cannot isolate inactive compositor node ${nodeId}.`);
  const startFrame = nodeSpans[0]!.startFrame;
  const endFrameExclusive = nodeSpans[nodeSpans.length - 1]!.endFrameExclusive;

  const { dod } = analyzeCompositorStaticBounds(comp, program.canvas);
  const dodBound = dod.get(nodeId);
  let targetRect = node.reference;
  if (dodBound?.kind === "rect") {
    const expanded = rectUnion([node.reference, dodBound.rect]);
    if (
      expanded.width > 0 && expanded.height > 0
      && expanded.width <= MAX_BAKED_SUBTREE_EXTENT
      && expanded.height <= MAX_BAKED_SUBTREE_EXTENT
    ) {
      targetRect = expanded;
    }
  }
  const originX = Math.floor(targetRect.x);
  const originY = Math.floor(targetRect.y);
  const width = Math.max(2, Math.ceil((targetRect.x + targetRect.width - originX) / 2) * 2);
  const height = Math.max(2, Math.ceil((targetRect.y + targetRect.height - originY) / 2) * 2);
  const bakeRegion: PictureRect = { x: originX, y: originY, width, height };

  const compNodes = { ...comp.nodes };
  const spans = { ...program.document.spans };
  let rootId = nodeId;
  if (Math.abs(bakeRegion.x) > 1e-6 || Math.abs(bakeRegion.y) > 1e-6) {
    rootId = "iso-subtree-root";
    compNodes[rootId] = {
      kind: "box",
      children: [nodeId],
      offset: [-bakeRegion.x, -bakeRegion.y],
      reference: { x: 0, y: 0, width, height },
      contract: node.contract,
    };
    spans[rootId] = nodeSpans;
  }

  const nodeSpace = comp.nodeColorSpaces?.[nodeId];
  const isolatedWorkingSpace: PictureWorkingSpace | null = nodeSpace === "linear-srgb"
    ? { colorSpace: "linear-srgb", precision: "float16" }
    : nodeSpace === "srgb"
      ? null
      : program.document.workingSpace;

  const isolatedBase: PictureProgram = {
    ...program,
    canvas: { width, height, background: "#000000", alpha: "straight" },
  };
  const nextComp = {
    ...comp,
    root: rootId,
    nodes: compNodes,
  };
  if (isolatedWorkingSpace === null) {
    delete (nextComp as { workingSpace?: PictureWorkingSpace }).workingSpace;
  } else {
    (nextComp as { workingSpace?: PictureWorkingSpace }).workingSpace = isolatedWorkingSpace;
  }
  const nextDoc: PictureDocument = {
    ...program.document,
    spans,
    workingSpace: isolatedWorkingSpace,
    compositor: nextComp,
  };
  const isolated = pruneProgramReachable(isolatedBase, nextDoc, [], []);
  return { program: isolated, startFrame, frameCount: endFrameExclusive - startFrame, reference: bakeRegion };
}

/**
 * Deterministically identify high-value closed DAG subtree boundaries eligible for Stage 3 subtree baking:
 * shared `<signal>`/CSE nodes, 3D `<space>` nodes, multi-sample `temporal` accumulators,
 * multi-pass `shader` or `sequential` canvas leaves, and isolated heavy stacks.
 */
export function selectCacheableSubtreeCandidates(program: PictureProgram): readonly SubtreeCacheCandidate[] {
  const comp = program.document.compositor;
  const sigs = comp.subtreeSignatures;
  if (sigs === undefined) return [];
  const sharedSet = new Set(comp.sharedNodes ?? []);
  const heavyMemo = new Map<string, boolean>();
  const visiting = new Set<string>();
  const hasHeavyDescendant = (id: string): boolean => {
    const cached = heavyMemo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return false;
    const node = comp.nodes[id];
    if (node === undefined) return false;
    visiting.add(id);
    let heavy = node.kind === "space-3d"
      || node.kind === "temporal"
      || node.kind === "shader"
      || node.kind === "blur"
      || node.kind === "shadow"
      || node.contract.temporal === "sequential";
    if (!heavy) {
      for (const cid of compositorChildIds(node)) {
        if (hasHeavyDescendant(cid)) { heavy = true; break; }
      }
    }
    visiting.delete(id);
    heavyMemo.set(id, heavy);
    return heavy;
  };
  const blendMemo = new Map<string, boolean>();
  const blendVisit = new Set<string>();
  const hasBackdropBlend = (id: string): boolean => {
    const cached = blendMemo.get(id);
    if (cached !== undefined) return cached;
    if (blendVisit.has(id)) return false;
    const node = comp.nodes[id];
    if (node === undefined) return false;
    blendVisit.add(id);
    let found = node.kind === "box" && node.blendMode !== undefined && node.blendMode !== "normal";
    if (!found && !(node.kind === "box" && node.isolate === true)) {
      for (const cid of compositorChildIds(node)) {
        if (hasBackdropBlend(cid)) { found = true; break; }
      }
    }
    blendVisit.delete(id);
    blendMemo.set(id, found);
    return found;
  };

  const candidates: SubtreeCacheCandidate[] = [];
  const seenSig = new Set<string>();
  const walk = (id: string): void => {
    const node = comp.nodes[id];
    if (node === undefined) return;
    const sig = sigs[id];
    if (id !== comp.root && sig !== undefined && !seenSig.has(sig) && node.kind !== "video" && node.kind !== "image") {
      const nodeSpans = program.document.spans[id] ?? [];
      const spanFrames = nodeSpans.length > 0 ? nodeSpans[nodeSpans.length - 1]!.endFrameExclusive - nodeSpans[0]!.startFrame : 0;
      if (spanFrames > 0) {
        const isNonNormalBlendBox = node.kind === "box" && node.blendMode !== undefined && node.blendMode !== "normal";
        const isClosedStack = node.kind === "box"
          && !isNonNormalBlendBox
          && (node.isolate === true || (node.children.length >= 2 && !hasBackdropBlend(id)));
        let reason: SubtreeCacheCandidateReason | undefined;
        if (!isNonNormalBlendBox && sharedSet.has(id) && hasHeavyDescendant(id)) reason = "shared-signal";
        else if (node.kind === "space-3d") reason = "space-3d";
        else if (node.kind === "temporal" && node.samples > 1) reason = "temporal";
        else if (node.kind === "canvas-leaf" && (node.contract.temporal === "sequential" || node.temporal?.mode === "sequential")) reason = "sequential";
        else if (node.kind === "shader" && node.passes.length > 1) reason = "shader";
        else if (isClosedStack && hasHeavyDescendant(id)) reason = "heavy-stack";
        if (reason !== undefined) {
          seenSig.add(sig);
          candidates.push({ nodeId: id, subtreeSignature: sig, reason, frameCount: spanFrames });
          return;
        }
      }
    }
    for (const cid of compositorChildIds(node)) walk(cid);
  };
  walk(comp.root);
  return candidates;
}

/**
 * Stage 3 pure IR -> IR graph substitution: replaces any reachable heavy subtree whose compiled
 * `subtreeSignature` hits `replacements` with a standard straight-alpha `video` leaf node,
 * keeping GPU backends completely cache-agnostic.
 */
export function substituteCachedSubtrees(
  program: PictureProgram,
  replacements: ReadonlyMap<string, CachedSubtreeReplacement>,
): { readonly program: PictureProgram; readonly substitutedNodeIds: readonly string[] } {
  if (replacements.size === 0) return { program, substitutedNodeIds: [] };
  const sigs = program.document.compositor.subtreeSignatures;
  if (sigs === undefined) return { program, substitutedNodeIds: [] };

  const compNodes = { ...program.document.compositor.nodes };
  const extraArtifacts: PictureArtifact[] = [];
  const extraVideos: PictureVideoSource[] = [];
  const substitutedNodeIds: string[] = [];
  const visited = new Set<string>();

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    visited.add(id);
    const node = compNodes[id];
    if (node === undefined) return;
    const sig = sigs[id];
    const hit = sig !== undefined ? replacements.get(sig) : undefined;
    if (sig !== undefined && hit !== undefined && node.kind !== "video" && node.kind !== "image") {
      const spanStart = hit.startFrame ?? 0;
      const nodeSpans = program.document.spans[id] ?? [{ startFrame: spanStart, endFrameExclusive: Math.min(program.frameCount, spanStart + hit.frameCount) }];
      const lastSpanEnd = nodeSpans.length > 0 ? nodeSpans[nodeSpans.length - 1]!.endFrameExclusive : spanStart;
      if (hit.frameCount <= 0 || lastSpanEnd - spanStart > hit.frameCount) {
        for (const cid of compositorChildIds(node)) visit(cid);
        return;
      }
      const safeTag = sig.replace(/[^a-zA-Z0-9_-]+/gu, "").slice(0, 32);
      const artifactId = `artifact-sub-${safeTag}-${substitutedNodeIds.length}`;
      const sourceId = `source-sub-${safeTag}-${substitutedNodeIds.length}`;
      const sourceFrames: PictureVideoSource["sourceFrames"] = Array.from({ length: program.frameCount }, (_, frame) => {
        const active = nodeSpans.some(span => frame >= span.startFrame && frame < span.endFrameExclusive);
        if (!active) return null;
        const local = Math.max(0, Math.min(hit.frameCount - 1, frame - spanStart));
        return {
          position: {
            ticks: String(BigInt(local) * BigInt(hit.frameRate.denominator)),
            timeBase: { numerator: 1, denominator: hit.frameRate.numerator },
          },
          side: "after" as const,
        };
      });
      extraArtifacts.push({
        id: artifactId,
        kind: "bytes",
        resource: structuredClone(hit.resource),
        usage: { kind: "frames", spans: nodeSpans.map(span => ({ ...span })) },
      });
      extraVideos.push({
        id: sourceId,
        elementId: id,
        artifactId,
        resource: structuredClone(hit.resource),
        streamIndex: hit.streamIndex,
        presentationStart: { ticks: "0", timeBase: { numerator: 1, denominator: hit.frameRate.numerator } },
        interpretation: structuredClone(hit.interpretation),
        usage: { kind: "frames", spans: nodeSpans.map(span => ({ ...span })) },
        sourceFrames,
        ...(hit.packedAlpha === undefined ? {} : { packedAlpha: hit.packedAlpha }),
      });
      compNodes[id] = {
        kind: "video",
        sourceId,
        reference: hit.reference ?? node.reference,
        contract: { temporal: hit.frameCount > 1 ? "pure" : "static" },
      };
      substitutedNodeIds.push(id);
      return;
    }
    for (const cid of compositorChildIds(node)) visit(cid);
  };
  visit(program.document.compositor.root);

  if (substitutedNodeIds.length === 0) return { program, substitutedNodeIds: [] };

  const nextDoc: PictureDocument = {
    ...program.document,
    compositor: {
      ...program.document.compositor,
      nodes: compNodes,
    },
  };
  return {
    program: pruneProgramReachable(program, nextDoc, extraArtifacts, extraVideos),
    substitutedNodeIds,
  };
}
