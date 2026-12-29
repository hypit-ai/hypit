import { hashLutTable } from "../../compositor-graph.js";
import type { PictureCompositorDocument } from "../../gpu-compositor.js";
import { compositorChildIds } from "../../node-descriptors.js";
import type { PictureSegment } from "../../picture-program.js";
import type { PictureRect } from "../../picture-space.js";
import { rectExpand, rectIntersect } from "../../space-math.js";
import { computeSpatialClip, quantizeRegion as quantizeRegionBounded } from "./frame-geometry.js";
import { computeRootOutputDimensions } from "./frame-overrides.js";
import type { ShaderFeedbackManager } from "./shader-feedback.js";
import type { CompositorHostDeps } from "./types.js";

/**
 * Feedback-subtree fingerprinting, segment binary search, static signature lookup,
 * and discrete-frame span activation helpers shared by `render-frame.ts`.
 */

export function findSegmentAtFrame(
  segments: readonly PictureSegment[] | undefined,
  frame: number,
): PictureSegment | null {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid]!;
    if (frame < seg.startFrame) hi = mid - 1;
    else if (frame >= seg.endFrameExclusive) lo = mid + 1;
    else return seg;
  }
  return null;
}

export function formatFeedbackHistoryKey(
  subtreeFp: string,
  width: number,
  height: number,
  region: PictureRect,
  densityKey: number,
  overrideSig: string,
): string {
  return `${subtreeFp}|${width}x${height}|${region.x.toFixed(2)},${region.y.toFixed(2)},${region.width.toFixed(2)},${region.height.toFixed(2)}|${densityKey}|${overrideSig}`;
}

export function isNodeActiveAtFrame(
  spans: Readonly<Record<string, readonly { readonly startFrame: number; readonly endFrameExclusive: number }[]>>,
  nodeId: string,
  frame: number,
): boolean {
  const s = spans[nodeId];
  if (!s || s.length === 0) return false;
  for (let i = 0; i < s.length; i += 1) {
    const span = s[i]!;
    if (frame >= span.startFrame && frame < span.endFrameExclusive) return true;
  }
  return false;
}

export type FrameFingerprintTracker = {
  readonly compInstanceSeq: () => number;
  clear(resetFeedback?: boolean): void;
  syncInstalledProgram(): void;
  getFeedbackHistoryKey(nodeId: string, overrideSig: string, outputDensity?: number): string | undefined;
  feedbackSubtreeFingerprintForState(state: ReturnType<CompositorHostDeps["getState"]>, rootId: string): string;
};

export function createFrameFingerprintTracker(deps: {
  readonly host: CompositorHostDeps;
  readonly maxTexSize: number;
  readonly shaderFeedback: ShaderFeedbackManager;
  readonly onCompChanged: () => void;
}): FrameFingerprintTracker {
  const { host, maxTexSize, shaderFeedback, onCompChanged } = deps;
  let lastInstalledComp: PictureCompositorDocument | null = null;
  let compSeq = 0;
  const lastFeedbackFingerprints = new Map<string, string>();
  const feedbackFpCacheByDoc = new WeakMap<object, Map<string, string>>();

  function feedbackSubtreeFingerprintForState(
    state: ReturnType<CompositorHostDeps["getState"]>,
    rootId: string,
  ): string {
    const doc = state.document;
    let byNode = feedbackFpCacheByDoc.get(doc);
    if (!byNode) {
      byNode = new Map();
      feedbackFpCacheByDoc.set(doc, byNode);
    }
    const cached = byNode.get(rootId);
    if (cached !== undefined) return cached;
    const comp = doc.compositor;
    const entriesById = new Map(doc.entries.map(e => [e.id, e] as const));
    const sourcesById = new Map(state.sources.map(s => [s.id, s] as const));
    const visited = new Set<string>();
    const parts: unknown[] = [];
    const visit = (id: string): void => {
      if (visited.has(id)) return;
      visited.add(id);
      const n = comp.nodes[id];
      if (!n) {
        parts.push([id, null]);
        return;
      }
      const extras: Record<string, unknown> = {
        spans: doc.spans[id] ?? null,
      };
      if ("evaluate" in n && n.evaluate !== undefined) {
        extras.evaluator = comp.evaluators[n.evaluate] ?? null;
      }
      if ("controls" in n && n.controls !== undefined) {
        const ctrlMaps: Record<string, unknown> = {};
        for (const [k, idx] of Object.entries(n.controls)) ctrlMaps[k] = doc.timeMaps[idx] ?? null;
        extras.controlMaps = ctrlMaps;
      }
      if (n.kind === "shader") {
        extras.passShaders = n.passes.map(p => comp.shaders[p.shader] ?? null);
        if (n.sourceTime !== undefined) extras.sourceTimeMap = doc.timeMaps[n.sourceTime] ?? null;
      } else if (n.kind === "rgb-transfer") {
        const tr = doc.transfers[n.transfer];
        extras.transferDef = tr ?? null;
        if (tr?.lut !== undefined) {
          const tbl = doc.lutTables[tr.lut.table];
          extras.lutHash = tbl ? hashLutTable(tbl) : null;
        }
      } else if (n.kind === "canvas-leaf") {
        const entry = entriesById.get(id);
        if (entry) {
          extras.entry = {
            setup: doc.setups[entry.setup] ?? null,
            prepare: entry.prepare === undefined ? null : (doc.setups[entry.prepare] ?? null),
            data: entry.data ?? null,
            sourceTimeMap: entry.sourceTime === undefined ? null : (doc.timeMaps[entry.sourceTime] ?? null),
          };
        }
      } else if (n.kind === "video") {
        const src = sourcesById.get(n.sourceId);
        if (src) {
          extras.video = [
            src.url,
            src.streamIndex,
            src.sourceTime ?? null,
            src.reconstruction,
            src.packedAlpha,
            src.interpretation,
          ];
        }
      }
      parts.push([id, n, extras]);
      for (const cid of compositorChildIds(n)) visit(cid);
    };
    visit(rootId);
    const fp = JSON.stringify(parts);
    byNode.set(rootId, fp);
    return fp;
  }

  function syncInstalledProgram(): void {
    const state = host.getState();
    const installed = state.document.compositor;
    if (!installed || lastInstalledComp === installed) return;
    compSeq += 1;
    if (lastInstalledComp !== null) {
      onCompChanged();
    }
    const liveFeedbackIds = new Set<string>();
    for (const [id, node] of Object.entries(installed.nodes)) {
      if (node.kind !== "shader" || node.feedback === undefined) continue;
      liveFeedbackIds.add(id);
      const nextFp = feedbackSubtreeFingerprintForState(state, id);
      const prevFp = lastFeedbackFingerprints.get(id);
      if (prevFp !== undefined && prevFp !== nextFp) {
        shaderFeedback.invalidateNode(id);
      }
      lastFeedbackFingerprints.set(id, nextFp);
    }
    for (const id of [...lastFeedbackFingerprints.keys()]) {
      if (!liveFeedbackIds.has(id)) lastFeedbackFingerprints.delete(id);
    }
    lastInstalledComp = installed;
  }

  function getFeedbackHistoryKey(
    nodeId: string,
    overrideSig: string,
    outputDensity = 1,
  ): string | undefined {
    syncInstalledProgram();
    const state = host.getState();
    const installed = state.document.compositor;
    const node = installed?.nodes[nodeId];
    if (!node || node.kind !== "shader" || node.feedback === undefined) return undefined;
    if (node.evaluate !== undefined || node.spatial === "render") return undefined;
    const { rootDensity, densityKey } = computeRootOutputDimensions(state.canvas.width, state.canvas.height, outputDensity);
    let region = node.reference;
    for (const pass of node.passes) if (pass.outset) region = rectExpand(region, pass.outset);
    if (node.spatial?.outset) region = rectExpand(region, node.spatial.outset);
    const clipRect = computeSpatialClip(node.reference, node.spatial?.clip, undefined);
    if (clipRect) region = rectIntersect(region, clipRect);
    if (region.width <= 0 || region.height <= 0) return undefined;
    const qWork = quantizeRegionBounded(region, rootDensity, maxTexSize);
    const subtreeFp = feedbackSubtreeFingerprintForState(state, nodeId);
    return formatFeedbackHistoryKey(subtreeFp, qWork.width, qWork.height, qWork.region, densityKey, overrideSig);
  }

  return {
    compInstanceSeq: () => compSeq,
    clear(resetFeedback = false): void {
      compSeq += 1;
      if (resetFeedback) {
        lastFeedbackFingerprints.clear();
        shaderFeedback.clearAll();
      }
    },
    syncInstalledProgram,
    getFeedbackHistoryKey,
    feedbackSubtreeFingerprintForState,
  };
}
