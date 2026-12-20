/**
 * Pure deterministic Canvas scene representation, decoupled into:
 * 1. `buildCanvasBaseGeometry`: computes card geometry, media/run status, and all Bézier curves.
 * 2. `composeCanvasScene`: overlays ephemeral selection/trace/pick/zIndex state in O(N) with zero Bézier math.
 * 3. `applyCanvasOverridesToScene`: patches moved/resized cards and ONLY their incident edges during live gestures.
 */
import type { CanvasFailurePhase, CanvasNode, MediaReference } from "../document.js";
import type { CanvasObservation } from "../session/protocol.js";
import { computeBezierGeometry, type WorldRect } from "./geometry.js";
import { wireId, type Wire } from "./wiring.js";

export type CanvasHistoryObservation = Extract<CanvasObservation, { readonly kind: "history" }>;
export type CanvasSceneHistoryRun =
  | CanvasHistoryObservation["runs"][number]
  | { readonly phase: CanvasFailurePhase; readonly issue?: string; readonly observation?: undefined };
export type CanvasSceneHistoryFile = CanvasHistoryObservation["files"][number];

export type CanvasAudioWaveformRef = {
  readonly projectId: string;
  readonly media: string;
  readonly generation: number;
  readonly version?: string | undefined;
  readonly durationSeconds: number;
};

export type CanvasResolvedMedia = {
  readonly posterUrl: string;
  readonly originalUrl: string;
  readonly mediaType: string;
  readonly durationSeconds?: number | undefined;
  readonly waveformSource?: CanvasAudioWaveformRef | undefined;
};

export type ConnectorSide = "source" | "target";
export type CardIconKind = "image" | "video" | "audio" | "mic" | "music" | "box";
export type CardTraceRole = "none" | "terminal" | "member" | "ghost";
export type CardPickRole = "none" | "eligible" | "ineligible";
export type CardVisualState = "media" | "missing" | "empty";

export type CanvasBaseCardInput = {
  readonly node: CanvasNode;
  readonly title: string;
  readonly iconKind: CardIconKind;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly idealAspect: number;
  readonly isAudio: boolean;
  readonly accepts: boolean;
  readonly supplies: boolean;
  readonly files: readonly CanvasSceneHistoryFile[];
  readonly currentMedia?: MediaReference | undefined;
  readonly activeFileIndex: number;
  readonly runsCount: number;
  readonly run?: CanvasSceneHistoryRun | undefined;
  readonly awaiting: boolean;
  readonly backgroundRunning: boolean;
  readonly specHint?: string | undefined;
  readonly mediaSpec?: string | undefined;
  readonly audioCaption?: string | undefined;
  readonly mediaMissing?: { readonly name: string; readonly reason?: string } | undefined;
  readonly preview?: CanvasResolvedMedia | undefined;
  readonly previewLoadFailed: boolean;
  readonly canReplaceMedia: boolean;
  readonly canRetry: boolean;
  readonly canCancelRun: boolean;
};

export type CanvasBaseCard = {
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
  readonly accepts: boolean;
  readonly supplies: boolean;
  readonly canReplaceMedia: boolean;
  readonly canRetry: boolean;
  readonly canCancelRun: boolean;
  readonly hasHistory: boolean;
  readonly files: readonly CanvasSceneHistoryFile[];
  readonly activeFileIndex: number;
  readonly runsCount: number;
  readonly run?: CanvasSceneHistoryRun | undefined;
  readonly awaiting: boolean;
  readonly active: boolean;
  readonly isQueued: boolean;
  readonly problem: boolean;
  readonly isNeutralProblem: boolean;
  readonly issue?: string | undefined;
  readonly progress?: string | undefined;
  readonly backgroundRunning: boolean;
  readonly mediaSpec?: string | undefined;
  readonly specHint?: string | undefined;
  readonly audioCaption?: string | undefined;
  readonly mediaMissing?: { readonly name: string; readonly reason?: string } | undefined;
  readonly preview?: CanvasResolvedMedia | undefined;
  readonly previewKey: string;
  readonly visualState: CardVisualState;
};

export type CanvasBaseEdge = {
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
};

export type CanvasBaseGeometry = {
  readonly cards: readonly CanvasBaseCard[];
  readonly cardById: ReadonlyMap<string, CanvasBaseCard>;
  readonly edges: readonly CanvasBaseEdge[];
};

export type CanvasSceneCard = CanvasBaseCard & {
  readonly zIndex: number;
  readonly selected: boolean;
  readonly singleSelected: boolean;
  readonly renaming: boolean;
  readonly historyOpen: boolean;
  readonly fresh: boolean;
  readonly headerBadge?: string | undefined;
  readonly traceRole: CardTraceRole;
  readonly pickRole: CardPickRole;
  readonly dragging: boolean;
};

export type CanvasSceneEdge = CanvasBaseEdge & {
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

export type CanvasSceneInteractionOverlay = {
  readonly pickedIds: ReadonlySet<string>;
  readonly singleSelectedId?: string | undefined;
  readonly renamingNodeId?: string | undefined;
  readonly historyNodeId?: string | undefined;
  readonly freshIds: ReadonlySet<string>;
  readonly zIndexMap: ReadonlyMap<string, number>;
  readonly selectedWireId?: string | undefined;
  readonly traceRootId?: string | undefined;
  readonly tracingNodes?: ReadonlySet<string> | undefined;
  readonly tracingEdges?: ReadonlySet<string> | undefined;
  readonly pickActive: boolean;
  readonly pickEligibleIds?: ReadonlySet<string> | undefined;
  readonly canDisconnect: boolean;
  readonly runningLabel: string;
};

export type CanvasCardGeometryOverride = {
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly dragging?: boolean | undefined;
};

const activeRunPhases = new Set(["queued", "submitting", "running", "collecting", "received"]);
const problemRunPhases = new Set(["failed", "unavailable", "unconfirmed", "empty", "cancelled", "materialize-failed"]);
const neutralProblemPhases = new Set(["cancelled", "empty", "unconfirmed"]);

/** Build structural cards and precomputed cubic Bézier edges (independent of selection/hover/trace). */
export function buildCanvasBaseGeometry(input: {
  readonly cards: readonly CanvasBaseCardInput[];
  readonly links: readonly Wire[];
}): CanvasBaseGeometry {
  const baseCards: CanvasBaseCard[] = input.cards.map(card => {
    const isRecipe = "recipe" in card.node;
    const run = card.run;
    const active = card.awaiting || (run !== undefined && activeRunPhases.has(run.phase));
    const isQueued = run?.phase === "queued";
    const problem = run !== undefined && problemRunPhases.has(run.phase);
    const isNeutralProblem = run !== undefined && neutralProblemPhases.has(run.phase);
    const previewKey = card.preview?.posterUrl ?? "";
    const expectsPreview = !isRecipe || card.currentMedia !== undefined;
    const hasUsablePreview = card.preview !== undefined && !card.previewLoadFailed && card.mediaMissing === undefined;
    const isVideo = hasUsablePreview && card.preview.mediaType.startsWith("video/");
    const isImage = hasUsablePreview && !isVideo && !card.preview.mediaType.startsWith("audio/");
    const visualState: CardVisualState = hasUsablePreview
      ? "media"
      : (!active && !problem && (card.mediaMissing !== undefined || (expectsPreview && card.previewLoadFailed)))
        ? "missing"
        : "empty";
    const hasHistory = isRecipe && (card.files.length > 0 || card.runsCount > 0 || run !== undefined);

    return {
      id: card.node.id,
      node: card.node,
      isRecipe,
      isAudio: card.isAudio,
      isVideo,
      isImage,
      iconKind: card.iconKind,
      title: card.title,
      x: card.x,
      y: card.y,
      width: card.width,
      height: card.height,
      idealAspect: card.idealAspect,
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
      mediaSpec: card.mediaSpec,
      specHint: card.specHint,
      audioCaption: card.audioCaption,
      mediaMissing: card.mediaMissing,
      preview: hasUsablePreview ? card.preview : undefined,
      previewKey,
      visualState,
    };
  });

  const cardById = new Map<string, CanvasBaseCard>(baseCards.map(card => [card.id, card]));
  const lanes = new Map<string, number>();
  for (const link of input.links) {
    const pair = `${link.source.node}→${link.target}`;
    lanes.set(pair, (lanes.get(pair) ?? 0) + 1);
  }
  const laneOf = new Map<string, number>();
  const baseEdges: CanvasBaseEdge[] = [];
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
    baseEdges.push({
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
    });
  }

  return { cards: baseCards, cardById, edges: baseEdges };
}

/**
 * Compose ephemeral selection, trace, reference-picking, and z-order state onto precomputed geometry
 * without recomputing any Bézier curves.
 */
export function composeCanvasScene(
  base: CanvasBaseGeometry,
  state: CanvasSceneInteractionOverlay,
): CanvasSceneSnapshot {
  const sceneCards: CanvasSceneCard[] = base.cards.map(card => {
    const selected = state.pickedIds.has(card.id);
    const singleSelected = state.singleSelectedId === card.id;
    const renaming = state.renamingNodeId === card.id;
    const historyOpen = state.historyNodeId === card.id;
    const showToolbar = selected && singleSelected && !renaming;
    let headerBadge: string | undefined;
    if (!showToolbar && card.hasHistory && (card.files.length > 1 || card.backgroundRunning)) {
      headerBadge = card.files.length > 0
        ? (card.activeFileIndex >= 0 ? `${card.activeFileIndex + 1}/${card.files.length}` : `${card.files.length}`)
        : state.runningLabel;
    } else if (!showToolbar && !card.isRecipe && card.mediaSpec) {
      headerBadge = card.mediaSpec;
    }
    const traceRole: CardTraceRole = state.traceRootId === card.id
      ? "terminal"
      : state.tracingNodes?.has(card.id)
        ? "member"
        : state.tracingNodes !== undefined
          ? "ghost"
          : "none";
    const pickRole: CardPickRole = state.pickActive
      ? (state.pickEligibleIds?.has(card.id) ? "eligible" : "ineligible")
      : "none";

    return {
      ...card,
      zIndex: state.zIndexMap.get(card.id) ?? 1,
      selected,
      singleSelected,
      renaming,
      historyOpen,
      fresh: state.freshIds.has(card.id),
      headerBadge,
      traceRole,
      pickRole,
      dragging: false,
    };
  });

  sceneCards.sort((a, b) => a.zIndex - b.zIndex);
  const cardById = new Map<string, CanvasSceneCard>(sceneCards.map(card => [card.id, card]));

  const hasFocus = state.pickedIds.size > 0 || state.selectedWireId !== undefined;
  const sceneEdges: CanvasSceneEdge[] = base.edges.map(edge => {
    const isSelected = state.selectedWireId === edge.id;
    const endpointActive =
      state.pickedIds.has(edge.sourceId)
      || state.pickedIds.has(edge.targetId)
      || (state.tracingEdges?.has(edge.id) ?? false);
    const active = isSelected || endpointActive;
    const dimmed = hasFocus && !active;
    const traceGhost = state.tracingEdges !== undefined && !state.tracingEdges.has(edge.id);
    return {
      ...edge,
      selected: isSelected,
      endpointActive,
      active,
      dimmed,
      traceGhost,
      canDisconnect: state.canDisconnect,
    };
  });

  const edgeById = new Map<string, CanvasSceneEdge>(sceneEdges.map(edge => [edge.id, edge]));
  return { cards: sceneCards, cardById, edges: sceneEdges, edgeById };
}

/**
 * Patch card geometry overrides (live drag/resize or post-drop commit handoff) and recompute
 * Bézier curves ONLY for edges incident to the overridden cards.
 */
export function applyCanvasOverridesToScene(
  base: CanvasSceneSnapshot,
  overrides: ReadonlyMap<string, CanvasCardGeometryOverride>,
): CanvasSceneSnapshot {
  if (overrides.size === 0) return base;
  const cards: CanvasSceneCard[] = base.cards.map(card => {
    const patch = overrides.get(card.id);
    if (patch === undefined) return card;
    return {
      ...card,
      x: patch.x ?? card.x,
      y: patch.y ?? card.y,
      width: patch.width ?? card.width,
      height: patch.height ?? card.height,
      dragging: patch.dragging ?? card.dragging,
    };
  });
  const cardById = new Map<string, CanvasSceneCard>(cards.map(c => [c.id, c]));
  const edges: CanvasSceneEdge[] = base.edges.map(edge => {
    if (!overrides.has(edge.sourceId) && !overrides.has(edge.targetId)) return edge;
    const src = cardById.get(edge.sourceId);
    const dst = cardById.get(edge.targetId);
    if (!src || !dst) return edge;
    const sourceX = src.x + src.width;
    const sourceY = src.y + src.height / 2;
    const targetX = dst.x;
    const targetY = dst.y + dst.height / 2;
    const geom = computeBezierGeometry(sourceX, sourceY, targetX, targetY, edge.lane, edge.lanes);
    return { ...edge, sourceX, sourceY, targetX, targetY, ...geom };
  });
  return {
    cards,
    cardById,
    edges,
    edgeById: new Map(edges.map(e => [e.id, e])),
  };
}
