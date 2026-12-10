import type { MediaResource } from "@hypit/media";
import { joinPictureTemporalMode, type PictureCompositorNode, type PictureNodeTemporalMode } from "./gpu-compositor.js";
import { optimizePictureGraph } from "./optimize-graph.js";
import { computeHtmlPictureSegments, type HtmlPictureDocument } from "./picture-program.js";
import { assertHtmlProgram } from "./program.js";
import type { HtmlArtifact, HtmlFrameSpan, HtmlProgram, HtmlVideoSource } from "./types.js";

export type CachedSubtreeReplacement = {
  readonly subtreeSignature: string;
  readonly resource: MediaResource;
  readonly streamIndex: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly interpretation: HtmlVideoSource["interpretation"];
  /** Programme frame where this cached subtree clip begins (defaults to 0). */
  readonly startFrame?: number;
};

function compositorChildIds(node: PictureCompositorNode): readonly string[] {
  switch (node.kind) {
    case "box": return node.children;
    case "crop":
    case "remap":
    case "rgb-transfer":
    case "gaussian-blur":
    case "drop-shadow":
    case "border":
    case "spatial":
    case "temporal": return [node.input];
    case "dissolve": return [node.outgoing, node.incoming];
    case "alpha-mask": return [node.content, node.matte];
    case "alpha-mix": return [node.content, node.effect, node.matte];
    case "shader": return Object.values(node.inputs);
    case "canvas-leaf": return node.inputs === undefined ? [] : Object.values(node.inputs);
    default: return [];
  }
}

function pruneProgramReachable(
  base: HtmlProgram,
  nextDoc: HtmlPictureDocument,
  extraArtifacts: readonly HtmlArtifact[],
  extraVideoSources: readonly HtmlVideoSource[],
): HtmlProgram {
  // Prune DOM shell tree to nodes reachable from document.root
  const liveDom = new Set<string>();
  const visitDom = (id: string): void => {
    if (liveDom.has(id)) return;
    const rec = nextDoc.nodes[id];
    if (rec === undefined) return;
    liveDom.add(id);
    for (const cid of rec.children) visitDom(cid);
  };
  visitDom(nextDoc.root);

  const liveComp = new Set<string>();
  const visitComp = (id: string): void => {
    if (liveComp.has(id)) return;
    const node = nextDoc.compositor.nodes[id];
    if (node === undefined) return;
    liveComp.add(id);
    for (const cid of compositorChildIds(node)) visitComp(cid);
  };
  visitComp(nextDoc.compositor.root);

  const liveNodes: Record<string, { readonly html: string; readonly children: readonly string[] }> = {};
  for (const id of liveDom) liveNodes[id] = nextDoc.nodes[id]!;
  const liveSpans: Record<string, readonly HtmlFrameSpan[]> = {};
  for (const id of new Set([...liveDom, ...liveComp])) {
    if (nextDoc.spans[id] !== undefined) liveSpans[id] = nextDoc.spans[id]!;
  }
  const liveTransforms: Record<string, string> = {};
  for (const [id, value] of Object.entries(nextDoc.transforms)) {
    if (liveDom.has(id)) liveTransforms[id] = value;
  }
  const liveStyles: Record<string, string> = {};
  for (const [id, css] of Object.entries(nextDoc.styles)) {
    // Keep shared font styles (not keyed by a DOM node) and styles of live DOM nodes.
    if (base.document.nodes[id] === undefined || liveDom.has(id)) liveStyles[id] = css;
  }
  const liveEntries = nextDoc.entries.filter(entry => liveDom.has(entry.id) && liveComp.has(entry.id));
  const liveDrawables = nextDoc.drawableVisualAssets.filter(item => liveDom.has(item.id));

  const liveCompNodes: Record<string, PictureCompositorNode> = {};
  for (const id of liveComp) liveCompNodes[id] = nextDoc.compositor.nodes[id]!;

  const liveVideoSourceIds = new Set<string>();
  for (const node of Object.values(liveCompNodes)) {
    if (node.kind === "video") liveVideoSourceIds.add(node.sourceId);
  }
  const allVideos = [...base.videoSources, ...extraVideoSources];
  const videoSources = allVideos.filter(src => liveVideoSourceIds.has(src.id));

  const docWithoutSegments: Omit<HtmlPictureDocument, "segments"> = {
    ...nextDoc,
    nodes: liveNodes,
    spans: liveSpans,
    transforms: liveTransforms,
    styles: liveStyles,
    entries: liveEntries,
    drawableVisualAssets: liveDrawables,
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
  const artifactMap = new Map<string, HtmlArtifact>();
  for (const artifact of [...base.artifacts, ...extraArtifacts]) {
    if (referencedArtifacts.has(artifact.id) && !artifactMap.has(artifact.id)) {
      artifactMap.set(artifact.id, artifact);
    }
  }
  const artifacts = [...artifactMap.values()];

  const optimizedCompositor = optimizePictureGraph({
    compositor: docWithoutSegments.compositor,
    spans: docWithoutSegments.spans,
    transfers: docWithoutSegments.transfers,
    lutTables: docWithoutSegments.lutTables,
    entries: docWithoutSegments.entries,
    setups: docWithoutSegments.setups,
    htmlNodes: docWithoutSegments.nodes,
    styles: docWithoutSegments.styles,
    artifacts,
    videoSources,
  });
  const baseWithOpt: Omit<HtmlPictureDocument, "segments"> = {
    ...docWithoutSegments,
    compositor: optimizedCompositor,
  };
  const segments = computeHtmlPictureSegments({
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
  const program: HtmlProgram = {
    ...base,
    artifacts,
    videoSources,
    document: {
      ...baseWithOpt,
      compositor: { ...optimizedCompositor, temporal },
      segments,
    },
  };
  assertHtmlProgram(program);
  return program;
}

/**
 * Isolate a single compositor subtree `nodeId` into a standalone straight-alpha `HtmlProgram`
 * sized to the node's own reference box (so it can be cached once and composited under arbitrary upstream edits).
 */
export function isolateSubtreeProgram(
  program: HtmlProgram,
  nodeId: string,
): { readonly program: HtmlProgram; readonly startFrame: number; readonly frameCount: number } {
  const node = program.document.compositor.nodes[nodeId];
  if (node === undefined) throw new Error(`Cannot isolate missing compositor node ${nodeId}.`);
  const nodeSpans = program.document.spans[nodeId] ?? [];
  if (nodeSpans.length === 0) throw new Error(`Cannot isolate inactive compositor node ${nodeId}.`);
  const startFrame = nodeSpans[0]!.startFrame;
  const endFrameExclusive = nodeSpans[nodeSpans.length - 1]!.endFrameExclusive;
  const width = Math.max(2, Math.ceil(node.reference.width / 2) * 2);
  const height = Math.max(2, Math.ceil(node.reference.height / 2) * 2);

  // Ensure the isolated root exists in document.nodes so HTML mounting succeeds cleanly.
  const nodes = { ...program.document.nodes };
  if (nodes[nodeId] === undefined) {
    nodes[nodeId] = { html: `<div id="${nodeId}"></div>`, children: [] };
  }
  const compNodes = { ...program.document.compositor.nodes };
  const spans = { ...program.document.spans };
  let rootId = nodeId;
  if (Math.abs(node.reference.x) > 1e-6 || Math.abs(node.reference.y) > 1e-6) {
    rootId = "iso-subtree-root";
    nodes[rootId] = { html: `<div id="${rootId}"></div>`, children: [nodeId] };
    compNodes[rootId] = {
      kind: "box",
      children: [nodeId],
      offset: [-node.reference.x, -node.reference.y],
      reference: { x: 0, y: 0, width, height },
      contract: node.contract,
    };
    spans[rootId] = nodeSpans;
  }
  const isolatedBase: HtmlProgram = {
    ...program,
    canvas: { width, height, background: "#000000", alpha: "straight" },
  };
  const nextDoc: HtmlPictureDocument = {
    ...program.document,
    root: rootId,
    nodes,
    spans,
    compositor: {
      ...program.document.compositor,
      root: rootId,
      nodes: compNodes,
    },
  };
  const isolated = pruneProgramReachable(isolatedBase, nextDoc, [], []);
  return { program: isolated, startFrame, frameCount: endFrameExclusive - startFrame };
}

/**
 * Stage 3 pure IR -> IR graph substitution: replaces any reachable heavy subtree whose compiled
 * `subtreeSignature` hits `replacements` with a standard straight-alpha `video` leaf node,
 * keeping GPU backends completely cache-agnostic.
 */
export function substituteCachedSubtrees(
  program: HtmlProgram,
  replacements: ReadonlyMap<string, CachedSubtreeReplacement>,
): { readonly program: HtmlProgram; readonly substitutedNodeIds: readonly string[] } {
  if (replacements.size === 0) return { program, substitutedNodeIds: [] };
  const sigs = program.document.compositor.subtreeSignatures;
  if (sigs === undefined) return { program, substitutedNodeIds: [] };

  const compNodes = { ...program.document.compositor.nodes };
  const domNodes = { ...program.document.nodes };
  const extraArtifacts: HtmlArtifact[] = [];
  const extraVideos: HtmlVideoSource[] = [];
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
      const safeTag = sig.replace(/[^a-zA-Z0-9_-]+/gu, "").slice(0, 32);
      const artifactId = `artifact-sub-${safeTag}-${substitutedNodeIds.length}`;
      const sourceId = `source-sub-${safeTag}-${substitutedNodeIds.length}`;
      const sourceFrames: HtmlVideoSource["sourceFrames"] = Array.from({ length: program.frameCount }, (_, frame) => {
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
      });
      compNodes[id] = {
        kind: "video",
        sourceId,
        reference: node.reference,
        contract: { temporal: hit.frameCount > 1 ? "pure" : "static" },
      };
      if (domNodes[id] !== undefined) {
        domNodes[id] = { html: `<div id="${id}"></div>`, children: [] };
      }
      substitutedNodeIds.push(id);
      return;
    }
    for (const cid of compositorChildIds(node)) visit(cid);
  };
  visit(program.document.compositor.root);

  if (substitutedNodeIds.length === 0) return { program, substitutedNodeIds: [] };

  const nextDoc: HtmlPictureDocument = {
    ...program.document,
    nodes: domNodes,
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
