import type { CanvasDocument, CanvasNode, CanvasPlacement, CanvasSelection, CanvasWire as Wire } from "@hypit/canvas";
import type { XYPosition } from "./canvas-camera.js";
import type { History } from "./session.js";
import type { Catalog } from "./wiring.js";

export type CanvasResolvedMedia = {
  readonly posterUrl: string;
  readonly originalUrl: string;
  readonly mediaType: string;
  readonly durationSeconds?: number;
};

export type ConnectorSide = "source" | "target";
export type CardIconKind = "image" | "video" | "audio" | "box";
export type CardTraceRole = "none" | "terminal" | "member" | "ghost";
export type CardPickRole = "none" | "eligible" | "ineligible";
export type CardVisualState = "media" | "loading" | "missing" | "empty";

export type WorldRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type CanvasSceneCard = {
  readonly id: string;
  readonly node: CanvasNode;
  readonly isRecipe: boolean;
  readonly isAudio: boolean;
  readonly isVideo: boolean;
  readonly isImage: boolean;
  readonly iconKind: CardIconKind;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly idealAspect: number;
  readonly zIndex: number;
  readonly selected: boolean;
  readonly singleSelected: boolean;
  readonly renaming: boolean;
  readonly historyOpen: boolean;
  readonly fresh: boolean;
  readonly accepts: boolean;
  readonly supplies: boolean;
  readonly canReplaceMedia: boolean;
  readonly canRetry: boolean;
  readonly canCancelRun: boolean;
  readonly hasHistory: boolean;
  readonly files: readonly History["files"][number][];
  readonly activeFileIndex: number;
  readonly runsCount: number;
  readonly run?: History["runs"][number] | undefined;
  readonly awaiting: boolean;
  readonly active: boolean;
  readonly isQueued: boolean;
  readonly problem: boolean;
  readonly isNeutralProblem: boolean;
  readonly issue?: string | undefined;
  readonly progress?: string | undefined;
  readonly backgroundRunning: boolean;
  readonly headerBadge?: string | undefined;
  readonly mediaSpec?: string | undefined;
  readonly specHint?: string | undefined;
  readonly audioCaption?: string | undefined;
  readonly mediaMissing?: { readonly name: string; readonly reason?: string } | undefined;
  readonly preview?: CanvasResolvedMedia | undefined;
  readonly previewKey: string;
  readonly visualState: CardVisualState;
  readonly traceRole: CardTraceRole;
  readonly pickRole: CardPickRole;
  readonly dragging: boolean;
};

export type CanvasSceneEdge = {
  readonly id: string;
  readonly wire: Wire;
  readonly sourceId: string;
  readonly targetId: string;
  readonly sourceX: number;
  readonly sourceY: number;
  readonly targetX: number;
  readonly targetY: number;
  readonly cp1x: number;
  readonly cp1y: number;
  readonly cp2x: number;
  readonly cp2y: number;
  readonly labelX: number;
  readonly labelY: number;
  readonly bounds: WorldRect;
  readonly lane: number;
  readonly lanes: number;
  readonly selected: boolean;
  readonly endpointActive: boolean;
  readonly active: boolean;
  readonly dimmed: boolean;
  readonly traceGhost: boolean;
  readonly canDisconnect: boolean;
};

export type CanvasSceneSnapshot = {
  readonly cards: readonly CanvasSceneCard[];
  readonly cardById: ReadonlyMap<string, CanvasSceneCard>;
  readonly edges: readonly CanvasSceneEdge[];
  readonly edgeById: ReadonlyMap<string, CanvasSceneEdge>;
};

export function wireId(wire: Wire): string {
  return JSON.stringify([wire.source.node, wire.source.output, wire.target, wire.input, wire.index]);
}

/**
 * Exact horizontal cubic Bézier control points matching `@xyflow/system`'s `getBezierPath`
 * for `Position.Right -> Position.Left` connections, plus multi-lane curvature fan-out.
 */
export function computeBezierGeometry(
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
  lane = 0,
  lanes = 1,
): {
  readonly cp1x: number;
  readonly cp1y: number;
  readonly cp2x: number;
  readonly cp2y: number;
  readonly labelX: number;
  readonly labelY: number;
  readonly bounds: WorldRect;
} {
  const curvature = 0.25 + (lanes > 1 ? (lane - (lanes - 1) / 2) * 0.3 : 0);
  const dx = targetX - sourceX;
  const offset = dx >= 0 ? dx * curvature : curvature * 25 * Math.sqrt(-dx);
  const cp1x = sourceX + offset;
  const cp1y = sourceY;
  const cp2x = targetX - offset;
  const cp2y = targetY;

  // Exact cubic Bézier midpoint at t = 0.5
  const labelX = 0.125 * sourceX + 0.375 * cp1x + 0.375 * cp2x + 0.125 * targetX;
  const labelY = 0.125 * sourceY + 0.375 * cp1y + 0.375 * cp2y + 0.125 * targetY;

  // Conservative convex-hull AABB (tight enough for fast viewport culling & hit broadphase)
  const minX = Math.min(sourceX, cp1x, cp2x, targetX);
  const maxX = Math.max(sourceX, cp1x, cp2x, targetX);
  const minY = Math.min(sourceY, cp1y, cp2y, targetY);
  const maxY = Math.max(sourceY, cp1y, cp2y, targetY);

  return {
    cp1x,
    cp1y,
    cp2x,
    cp2y,
    labelX,
    labelY,
    bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
  };
}

export function evalCubicBezier(
  sourceX: number,
  sourceY: number,
  cp1x: number,
  cp1y: number,
  cp2x: number,
  cp2y: number,
  targetX: number,
  targetY: number,
  t: number,
): XYPosition {
  const u = 1 - t;
  const u2 = u * u;
  const u3 = u2 * u;
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x: u3 * sourceX + 3 * u2 * t * cp1x + 3 * u * t2 * cp2x + t3 * targetX,
    y: u3 * sourceY + 3 * u2 * t * cp1y + 3 * u * t2 * cp2y + t3 * targetY,
  };
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    const ox = px - ax;
    const oy = py - ay;
    return ox * ox + oy * oy;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ox = px - projX;
  const oy = py - projY;
  return ox * ox + oy * oy;
}

/** Minimum Euclidean distance in world units from `(wx, wy)` to the cubic Bézier edge curve. */
export function distancePointToEdge(edge: CanvasSceneEdge, wx: number, wy: number, samples = 24): number {
  let prevX = edge.sourceX;
  let prevY = edge.sourceY;
  let minDistSq = Infinity;
  for (let i = 1; i <= samples; i += 1) {
    const pt = evalCubicBezier(
      edge.sourceX, edge.sourceY,
      edge.cp1x, edge.cp1y,
      edge.cp2x, edge.cp2y,
      edge.targetX, edge.targetY,
      i / samples,
    );
    const dSq = pointToSegmentDistSq(wx, wy, prevX, prevY, pt.x, pt.y);
    if (dSq < minDistSq) minDistSq = dSq;
    prevX = pt.x;
    prevY = pt.y;
  }
  return Math.sqrt(minDistSq);
}

export function rectsOverlap(a: WorldRect, b: WorldRect): boolean {
  return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;
}

export type BuildCanvasSceneCardInput = {
  readonly node: CanvasNode;
  readonly title: string;
  readonly iconKind: CardIconKind;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly idealAspect: number;
  readonly zIndex: number;
  readonly isAudio: boolean;
  readonly accepts: boolean;
  readonly supplies: boolean;
  readonly files: readonly History["files"][number][];
  readonly selection?: CanvasSelection | undefined;
  readonly activeFileIndex: number;
  readonly runsCount: number;
  readonly run?: History["runs"][number] | undefined;
  readonly awaiting: boolean;
  readonly backgroundRunning: boolean;
  readonly runningLabel: string;
  readonly specHint?: string | undefined;
  readonly mediaSpec?: string | undefined;
  readonly audioCaption?: string | undefined;
  readonly mediaMissing?: { readonly name: string; readonly reason?: string } | undefined;
  readonly preview?: CanvasResolvedMedia | undefined;
  readonly previewLoadFailed: boolean;
  readonly selected: boolean;
  readonly singleSelected: boolean;
  readonly renaming: boolean;
  readonly historyOpen: boolean;
  readonly fresh: boolean;
  readonly canReplaceMedia: boolean;
  readonly canRetry: boolean;
  readonly canCancelRun: boolean;
  readonly traceRole: CardTraceRole;
  readonly pickRole: CardPickRole;
  readonly dragging: boolean;
};

const activeRunPhases = new Set(["queued", "submitting", "running", "collecting", "received"]);
const problemRunPhases = new Set(["failed", "unavailable", "unconfirmed", "empty", "cancelled"]);
const neutralProblemPhases = new Set(["cancelled", "empty", "unconfirmed"]);

export function buildCanvasScene(input: {
  readonly cards: readonly BuildCanvasSceneCardInput[];
  readonly links: readonly Wire[];
  readonly pickedIds: ReadonlySet<string>;
  readonly selectedWireId?: string | undefined;
  readonly tracingEdges?: ReadonlySet<string> | undefined;
  readonly canDisconnect: boolean;
  readonly liveOverrides?: ReadonlyMap<string, Partial<CanvasPlacement> & { readonly dragging?: boolean }> | undefined;
}): CanvasSceneSnapshot {
  const sceneCards: CanvasSceneCard[] = input.cards.map(card => {
    const override = input.liveOverrides?.get(card.node.id);
    const x = override?.x ?? card.x;
    const y = override?.y ?? card.y;
    const width = override?.width ?? card.width;
    const height = override?.height ?? card.height;
    const dragging = override?.dragging ?? card.dragging;
    const isRecipe = "recipe" in card.node;
    const run = card.run;
    const active = card.awaiting || (run !== undefined && activeRunPhases.has(run.phase));
    const isQueued = run?.phase === "queued";
    const problem = run !== undefined && problemRunPhases.has(run.phase);
    const isNeutralProblem = run !== undefined && neutralProblemPhases.has(run.phase);
    const previewKey = card.preview?.posterUrl ?? "";
    const expectsPreview = !isRecipe || card.selection !== undefined;
    const hasUsablePreview = card.preview !== undefined && !card.previewLoadFailed && card.mediaMissing === undefined;
    const isVideo = hasUsablePreview && card.preview.mediaType.startsWith("video/");
    const isImage = hasUsablePreview && !isVideo && !card.preview.mediaType.startsWith("audio/");
    const visualState: CardVisualState = hasUsablePreview
      ? "media"
      : (!active && !problem && (card.mediaMissing !== undefined || (expectsPreview && card.previewLoadFailed)))
        ? "missing"
        : "empty";
    const hasHistory = isRecipe && (card.files.length > 0 || card.runsCount > 0 || run !== undefined);
    const showToolbar = card.selected && card.singleSelected && !card.renaming;
    let headerBadge: string | undefined;
    if (!showToolbar && hasHistory && (card.files.length > 1 || card.backgroundRunning)) {
      headerBadge = card.files.length > 0
        ? (card.activeFileIndex >= 0 ? `${card.activeFileIndex + 1}/${card.files.length}` : `${card.files.length}`)
        : card.runningLabel;
    } else if (!showToolbar && !isRecipe && card.mediaSpec) {
      headerBadge = card.mediaSpec;
    }
    return {
      id: card.node.id,
      node: card.node,
      isRecipe,
      isAudio: card.isAudio,
      isVideo,
      isImage,
      iconKind: card.iconKind,
      title: card.title,
      x,
      y,
      width,
      height,
      idealAspect: card.idealAspect,
      zIndex: card.zIndex,
      selected: card.selected,
      singleSelected: card.singleSelected,
      renaming: card.renaming,
      historyOpen: card.historyOpen,
      fresh: card.fresh,
      accepts: card.accepts,
      supplies: card.supplies,
      canReplaceMedia: card.canReplaceMedia,
      canRetry: card.canRetry,
      canCancelRun: card.canCancelRun,
      hasHistory,
      files: card.files,
      activeFileIndex: card.activeFileIndex,
      runsCount: card.runsCount,
      run,
      awaiting: card.awaiting,
      active,
      isQueued,
      problem,
      isNeutralProblem,
      issue: run?.issue,
      progress: run?.observation?.progress,
      backgroundRunning: card.backgroundRunning,
      headerBadge,
      mediaSpec: card.mediaSpec,
      specHint: card.specHint,
      audioCaption: card.audioCaption,
      mediaMissing: card.mediaMissing,
      preview: hasUsablePreview ? card.preview : undefined,
      previewKey,
      visualState,
      traceRole: card.traceRole,
      pickRole: card.pickRole,
      dragging,
    };
  });

  // Sort ascending by zIndex so painter draws back-to-front and hit-test walks front-to-back.
  sceneCards.sort((a, b) => a.zIndex - b.zIndex);
  const cardById = new Map<string, CanvasSceneCard>(sceneCards.map(card => [card.id, card]));

  const hasFocus = input.pickedIds.size > 0 || input.selectedWireId !== undefined;
  const lanes = new Map<string, number>();
  for (const link of input.links) {
    const pair = `${link.source.node}→${link.target}`;
    lanes.set(pair, (lanes.get(pair) ?? 0) + 1);
  }
  const laneOf = new Map<string, number>();
  const sceneEdges: CanvasSceneEdge[] = [];
  for (const link of input.links) {
    const src = cardById.get(link.source.node);
    const dst = cardById.get(link.target);
    if (src === undefined || dst === undefined) continue;
    const id = wireId(link);
    const pair = `${link.source.node}→${link.target}`;
    const lane = laneOf.get(pair) ?? 0;
    laneOf.set(pair, lane + 1);
    const lanesIn = lanes.get(pair) ?? 1;
    const sourceX = src.x + src.width;
    const sourceY = src.y + src.height / 2;
    const targetX = dst.x;
    const targetY = dst.y + dst.height / 2;
    const geom = computeBezierGeometry(sourceX, sourceY, targetX, targetY, lane, lanesIn);
    const isSelected = input.selectedWireId === id;
    const endpointActive =
      input.pickedIds.has(link.source.node)
      || input.pickedIds.has(link.target)
      || (input.tracingEdges?.has(id) ?? false);
    const active = isSelected || endpointActive;
    const dimmed = hasFocus && !active;
    const traceGhost = input.tracingEdges !== undefined && !input.tracingEdges.has(id);
    sceneEdges.push({
      id,
      wire: link,
      sourceId: link.source.node,
      targetId: link.target,
      sourceX,
      sourceY,
      targetX,
      targetY,
      ...geom,
      lane,
      lanes: lanesIn,
      selected: isSelected,
      endpointActive,
      active,
      dimmed,
      traceGhost,
      canDisconnect: input.canDisconnect,
    });
  }

  const edgeById = new Map<string, CanvasSceneEdge>(sceneEdges.map(edge => [edge.id, edge]));
  return { cards: sceneCards, cardById, edges: sceneEdges, edgeById };
}

/** Re-export helper type so callers don't reach into board.tsx for Document/Catalog. */
export type { CanvasDocument, Catalog };
