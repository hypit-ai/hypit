/**
 * Pure deterministic pointer, wheel, double-click, and context-menu interaction state machine
 * for the Canvas board engine.
 */
import { normalizeWorldRect, screenToWorld, zoomAround, type CanvasViewport, type WorldRect, type XYPosition } from "./geometry.js";
import { connectorAnchorWorld, hitTestCanvas, hitTestCardAtWorld, nodesIntersectingMarquee, type CanvasHitTarget } from "./hit-test.js";
import { applyCanvasOverridesToScene, type CanvasCardGeometryOverride, type CanvasSceneSnapshot, type ConnectorSide } from "./scene.js";
import { resolveSnap, type SnapBox, type SnapGuide, type SnapState } from "./snapping.js";

export const DRAG_THRESHOLD_PX = 4;
export const MIN_CARD_WIDTH = 160;
export const MIN_CARD_HEIGHT = 96;

export type CanvasGesture =
  | { readonly kind: "idle" }
  | {
      readonly kind: "pan";
      readonly startScreen: XYPosition;
      readonly startViewport: CanvasViewport;
      readonly moved: boolean;
    }
  | {
      readonly kind: "marquee";
      readonly startScreen: XYPosition;
      readonly currentScreen: XYPosition;
      readonly startWorld: XYPosition;
      readonly currentWorld: XYPosition;
      readonly additive: boolean;
      readonly basePicked: readonly string[];
      readonly moved: boolean;
    }
  | {
      readonly kind: "node-drag";
      readonly anchorId: string;
      readonly nodeIds: readonly string[];
      readonly startScreen: XYPosition;
      readonly startWorld: XYPosition;
      readonly startPositions: ReadonlyMap<string, XYPosition>;
      readonly currentPositions: ReadonlyMap<string, XYPosition>;
      readonly snapTargets: readonly SnapBox[];
      readonly snapState: SnapState;
      readonly guides: readonly SnapGuide[];
      readonly started: boolean;
    }
  | {
      readonly kind: "node-resize";
      readonly nodeId: string;
      readonly startScreen: XYPosition;
      readonly startWorld: XYPosition;
      readonly startRect: WorldRect;
      readonly idealAspect: number;
      readonly currentWidth: number;
      readonly currentHeight: number;
      readonly started: boolean;
    }
  | {
      readonly kind: "connect";
      readonly anchor: { readonly id: string; readonly side: ConnectorSide };
      readonly startScreen: XYPosition;
      readonly startWorld: XYPosition;
      readonly currentWorld: XYPosition;
      readonly pulledWorld: XYPosition;
      readonly targetId?: string | undefined;
      readonly targetValid: boolean;
      readonly dragged: boolean;
    };

export type CanvasEffect =
  | { readonly kind: "viewport.set"; readonly viewport: CanvasViewport; readonly commit: boolean }
  | { readonly kind: "selection.set"; readonly ids: readonly string[]; readonly inspectId?: string | undefined; readonly clearWire: boolean; readonly clearTrace: boolean }
  | { readonly kind: "selection.clear" }
  | { readonly kind: "edge.select"; readonly edgeId: string }
  | { readonly kind: "node.bringToFront"; readonly ids: readonly string[] }
  | { readonly kind: "node.pickReference"; readonly nodeId: string }
  | { readonly kind: "node.dragStart"; readonly ids: readonly string[] }
  | { readonly kind: "node.dragCommit"; readonly moves: ReadonlyArray<{ readonly id: string; readonly x: number; readonly y: number }> }
  | { readonly kind: "node.dragCancel" }
  | { readonly kind: "node.resizeStart"; readonly nodeId: string }
  | { readonly kind: "node.resizeCommit"; readonly nodeId: string; readonly width: number; readonly height: number }
  | { readonly kind: "node.resizeCancel" }
  | { readonly kind: "connect.start"; readonly anchor: { readonly id: string; readonly side: ConnectorSide } }
  | { readonly kind: "connect.clickMenu"; readonly anchor: { readonly id: string; readonly side: ConnectorSide }; readonly clientX: number; readonly clientY: number }
  | { readonly kind: "connect.dropOnPane"; readonly anchor: { readonly id: string; readonly side: ConnectorSide }; readonly startWorld: XYPosition; readonly atWorld: XYPosition; readonly clientX: number; readonly clientY: number }
  | { readonly kind: "connect.dropOnCard"; readonly anchor: { readonly id: string; readonly side: ConnectorSide }; readonly targetId: string; readonly clientX: number; readonly clientY: number }
  | { readonly kind: "connect.cancel" }
  | { readonly kind: "title.startRename"; readonly nodeId: string }
  | { readonly kind: "node.openLightbox"; readonly nodeId: string }
  | { readonly kind: "pane.openMenu"; readonly atWorld: XYPosition; readonly clientX: number; readonly clientY: number }
  | { readonly kind: "node.openContextMenu"; readonly nodeId: string; readonly clientX: number; readonly clientY: number }
  | { readonly kind: "edge.openContextMenu"; readonly edgeId: string; readonly clientX: number; readonly clientY: number };

export type CanvasInteractionContext = {
  readonly scene: CanvasSceneSnapshot;
  readonly viewport: CanvasViewport;
  readonly surfaceWidth: number;
  readonly surfaceHeight: number;
  readonly picked: readonly string[];
  readonly busy: boolean;
  readonly hand: boolean;
  readonly pick: boolean;
  readonly snap: boolean;
  readonly canConnectNodes?: ((anchor: { readonly id: string; readonly side: ConnectorSide }, targetId: string) => boolean) | undefined;
};

export type CanvasPointerInput = {
  readonly localX: number;
  readonly localY: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly button: number;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
};

export type CanvasWheelInput = {
  readonly localX: number;
  readonly localY: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
};

const round2 = (value: number) => Math.round(value * 100) / 100;

export function applyGestureToScene(base: CanvasSceneSnapshot, gesture: CanvasGesture): CanvasSceneSnapshot {
  if (gesture.kind === "node-drag" && gesture.started) {
    const overrides = new Map<string, CanvasCardGeometryOverride>();
    for (const [id, pos] of gesture.currentPositions) {
      overrides.set(id, { x: pos.x, y: pos.y, dragging: true });
    }
    return applyCanvasOverridesToScene(base, overrides);
  }
  if (gesture.kind === "node-resize" && gesture.started) {
    const overrides = new Map<string, CanvasCardGeometryOverride>([
      [gesture.nodeId, { width: gesture.currentWidth, height: gesture.currentHeight, dragging: true }],
    ]);
    return applyCanvasOverridesToScene(base, overrides);
  }
  return base;
}

export function resolveCanvasPointerDown(
  ctx: CanvasInteractionContext,
  input: CanvasPointerInput,
): { readonly gesture: CanvasGesture; readonly effects: readonly CanvasEffect[]; readonly hit: CanvasHitTarget } {
  const { scene, viewport, hand, pick, busy, picked } = ctx;
  const multi = input.metaKey || input.ctrlKey || input.shiftKey;

  if (input.button === 1) {
    return {
      gesture: {
        kind: "pan",
        startScreen: { x: input.localX, y: input.localY },
        startViewport: viewport,
        moved: false,
      },
      effects: [],
      hit: { kind: "pane" },
    };
  }

  if (input.button !== 0) {
    return { gesture: { kind: "idle" }, effects: [], hit: { kind: "pane" } };
  }

  if (hand) {
    return {
      gesture: {
        kind: "pan",
        startScreen: { x: input.localX, y: input.localY },
        startViewport: viewport,
        moved: false,
      },
      effects: [],
      hit: { kind: "pane" },
    };
  }

  const hit = hitTestCanvas(scene, viewport, input.localX, input.localY, {
    hand,
    pick,
    connecting: false,
    adjusting: false,
  });

  if (hit.kind === "resize-grip") {
    const card = scene.cardById.get(hit.nodeId);
    if (!card || busy || card.isAudio) return { gesture: { kind: "idle" }, effects: [], hit };
    return {
      gesture: {
        kind: "node-resize",
        nodeId: card.id,
        startScreen: { x: input.localX, y: input.localY },
        startWorld: screenToWorld(viewport, input.localX, input.localY),
        startRect: { x: card.x, y: card.y, width: card.width, height: card.height },
        idealAspect: card.idealAspect,
        currentWidth: card.width,
        currentHeight: card.height,
        started: false,
      },
      effects: [{ kind: "node.bringToFront", ids: [card.id] }],
      hit,
    };
  }

  if (hit.kind === "connector") {
    const card = scene.cardById.get(hit.nodeId);
    if (!card || busy || pick) return { gesture: { kind: "idle" }, effects: [], hit };
    const startWorld = connectorAnchorWorld(card, hit.side);
    const currentWorld = screenToWorld(viewport, input.localX, input.localY);
    const anchor = { id: card.id, side: hit.side };
    return {
      gesture: {
        kind: "connect",
        anchor,
        startScreen: { x: input.localX, y: input.localY },
        startWorld,
        currentWorld,
        pulledWorld: currentWorld,
        targetId: undefined,
        targetValid: false,
        dragged: false,
      },
      effects: [{ kind: "connect.start", anchor }],
      hit,
    };
  }

  if (hit.kind === "card-body" || hit.kind === "card-title") {
    const card = scene.cardById.get(hit.nodeId);
    if (!card) return { gesture: { kind: "idle" }, effects: [], hit };
    if (pick) {
      return {
        gesture: { kind: "idle" },
        effects: [{ kind: "node.pickReference", nodeId: card.id }],
        hit,
      };
    }

    const effects: CanvasEffect[] = [];
    let dragIds: string[];
    if (multi) {
      const exists = picked.includes(card.id);
      const nextIds = exists ? picked.filter(id => id !== card.id) : [...picked, card.id];
      effects.push({
        kind: "selection.set",
        ids: nextIds,
        inspectId: undefined,
        clearWire: true,
        clearTrace: true,
      });
      if (!exists) effects.push({ kind: "node.bringToFront", ids: nextIds.length > 1 ? nextIds : [card.id] });
      dragIds = nextIds.includes(card.id) ? nextIds : [];
    } else if (picked.length > 1 && picked.includes(card.id)) {
      effects.push({ kind: "node.bringToFront", ids: picked });
      dragIds = [...picked];
    } else {
      effects.push({
        kind: "selection.set",
        ids: [card.id],
        inspectId: card.isRecipe ? card.id : undefined,
        clearWire: true,
        clearTrace: true,
      });
      effects.push({ kind: "node.bringToFront", ids: [card.id] });
      dragIds = [card.id];
    }

    if (dragIds.length === 0 || hit.kind === "card-title") {
      return { gesture: { kind: "idle" }, effects, hit };
    }

    const dragSet = new Set(dragIds);
    const startPositions = new Map<string, XYPosition>();
    const snapTargets: SnapBox[] = [];
    for (const c of scene.cards) {
      if (dragSet.has(c.id)) {
        startPositions.set(c.id, { x: c.x, y: c.y });
      } else {
        snapTargets.push({ id: c.id, x: c.x, y: c.y, width: c.width, height: c.height });
      }
    }

    return {
      gesture: {
        kind: "node-drag",
        anchorId: card.id,
        nodeIds: dragIds,
        startScreen: { x: input.localX, y: input.localY },
        startWorld: screenToWorld(viewport, input.localX, input.localY),
        startPositions,
        currentPositions: new Map(startPositions),
        snapTargets,
        snapState: {},
        guides: [],
        started: false,
      },
      effects,
      hit,
    };
  }

  if (hit.kind === "edge") {
    return {
      gesture: { kind: "idle" },
      effects: [{ kind: "edge.select", edgeId: hit.edgeId }],
      hit,
    };
  }

  if (pick) return { gesture: { kind: "idle" }, effects: [], hit };
  const startWorld = screenToWorld(viewport, input.localX, input.localY);
  return {
    gesture: {
      kind: "marquee",
      startScreen: { x: input.localX, y: input.localY },
      currentScreen: { x: input.localX, y: input.localY },
      startWorld,
      currentWorld: startWorld,
      additive: multi,
      basePicked: multi ? [...picked] : [],
      moved: false,
    },
    effects: [],
    hit,
  };
}

export function stepCanvasPointerMove(
  ctx: CanvasInteractionContext,
  gesture: CanvasGesture,
  input: CanvasPointerInput,
): { readonly gesture: CanvasGesture; readonly effects: readonly CanvasEffect[] } {
  if (gesture.kind === "idle") return { gesture, effects: [] };

  if (gesture.kind === "pan") {
    const dx = input.localX - gesture.startScreen.x;
    const dy = input.localY - gesture.startScreen.y;
    const moved = gesture.moved || Math.hypot(dx, dy) > 1;
    const nextViewport: CanvasViewport = {
      x: gesture.startViewport.x + dx,
      y: gesture.startViewport.y + dy,
      zoom: gesture.startViewport.zoom,
    };
    return {
      gesture: { ...gesture, moved },
      effects: [{ kind: "viewport.set", viewport: nextViewport, commit: false }],
    };
  }

  if (gesture.kind === "marquee") {
    const dx = input.localX - gesture.startScreen.x;
    const dy = input.localY - gesture.startScreen.y;
    const moved = gesture.moved || Math.hypot(dx, dy) > DRAG_THRESHOLD_PX;
    const currentWorld = screenToWorld(ctx.viewport, input.localX, input.localY);
    const nextGesture: CanvasGesture = {
      ...gesture,
      currentScreen: { x: input.localX, y: input.localY },
      currentWorld,
      moved,
    };
    if (!moved) return { gesture: nextGesture, effects: [] };
    const worldRect = normalizeWorldRect(gesture.startWorld, currentWorld);
    const hitIds = nodesIntersectingMarquee(ctx.scene, worldRect);
    const ids = gesture.additive
      ? [...new Set([...gesture.basePicked, ...hitIds])]
      : hitIds;
    return {
      gesture: nextGesture,
      effects: [{
        kind: "selection.set",
        ids,
        inspectId: undefined,
        clearWire: true,
        clearTrace: false,
      }],
    };
  }

  if (gesture.kind === "node-drag") {
    const screenDist = Math.hypot(input.localX - gesture.startScreen.x, input.localY - gesture.startScreen.y);
    if (!gesture.started && screenDist < DRAG_THRESHOLD_PX) {
      return { gesture, effects: [] };
    }
    const effects: CanvasEffect[] = gesture.started ? [] : [{ kind: "node.dragStart", ids: gesture.nodeIds }];
    const worldNow = screenToWorld(ctx.viewport, input.localX, input.localY);
    const rawDx = worldNow.x - gesture.startWorld.x;
    const rawDy = worldNow.y - gesture.startWorld.y;

    const subjects: SnapBox[] = [];
    for (const id of gesture.nodeIds) {
      const start = gesture.startPositions.get(id);
      const card = ctx.scene.cardById.get(id);
      if (start && card) {
        subjects.push({ id, x: start.x + rawDx, y: start.y + rawDy, width: card.width, height: card.height });
      }
    }

    const snapResult = ctx.snap && !input.altKey
      ? resolveSnap(subjects, gesture.snapTargets, ctx.viewport.zoom, gesture.snapState)
      : undefined;
    const offsetX = snapResult?.offset.x ?? 0;
    const offsetY = snapResult?.offset.y ?? 0;

    const currentPositions = new Map<string, XYPosition>();
    for (const id of gesture.nodeIds) {
      const start = gesture.startPositions.get(id);
      if (start) currentPositions.set(id, { x: start.x + rawDx + offsetX, y: start.y + rawDy + offsetY });
    }

    return {
      gesture: {
        ...gesture,
        started: true,
        currentPositions,
        snapState: snapResult?.state ?? {},
        guides: snapResult?.guides ?? [],
      },
      effects,
    };
  }

  if (gesture.kind === "node-resize") {
    const screenDist = Math.hypot(input.localX - gesture.startScreen.x, input.localY - gesture.startScreen.y);
    if (!gesture.started && screenDist < DRAG_THRESHOLD_PX) {
      return { gesture, effects: [] };
    }
    const effects: CanvasEffect[] = gesture.started ? [] : [{ kind: "node.resizeStart", nodeId: gesture.nodeId }];
    const worldNow = screenToWorld(ctx.viewport, input.localX, input.localY);
    const rawDx = worldNow.x - gesture.startWorld.x;
    const rawDy = worldNow.y - gesture.startWorld.y;
    const aspect = gesture.idealAspect > 0 ? gesture.idealAspect : 1;
    const widthFromX = gesture.startRect.width + rawDx;
    const widthFromY = (gesture.startRect.height + rawDy) * aspect;
    const projectedWidth = Math.abs(rawDx) >= Math.abs(rawDy * aspect) ? widthFromX : widthFromY;
    const minWidthForHeight = MIN_CARD_HEIGHT * aspect;
    const width = Math.max(MIN_CARD_WIDTH, minWidthForHeight, Math.round(projectedWidth));
    const height = Math.max(MIN_CARD_HEIGHT, Math.round(width / aspect));
    return {
      gesture: {
        ...gesture,
        started: true,
        currentWidth: width,
        currentHeight: height,
      },
      effects,
    };
  }

  const screenDist = Math.hypot(input.localX - gesture.startScreen.x, input.localY - gesture.startScreen.y);
  const dragged = gesture.dragged || screenDist > DRAG_THRESHOLD_PX;
  const currentWorld = screenToWorld(ctx.viewport, input.localX, input.localY);
  const hoveredCard = hitTestCardAtWorld(ctx.scene, currentWorld.x, currentWorld.y, gesture.anchor.id);
  const targetId = hoveredCard?.id;
  const targetValid = targetId !== undefined && (ctx.canConnectNodes?.(gesture.anchor, targetId) ?? false);

  let pulledWorld = currentWorld;
  if (hoveredCard && targetValid) {
    const portX = gesture.anchor.side === "source" ? hoveredCard.x : hoveredCard.x + hoveredCard.width;
    const portY = hoveredCard.y + hoveredCard.height / 2;
    pulledWorld = {
      x: currentWorld.x * 0.62 + portX * 0.38,
      y: currentWorld.y * 0.62 + portY * 0.38,
    };
  }

  return {
    gesture: {
      ...gesture,
      dragged,
      currentWorld,
      pulledWorld,
      targetId,
      targetValid,
    },
    effects: [],
  };
}

export function finishCanvasPointerUp(
  ctx: CanvasInteractionContext,
  gesture: CanvasGesture,
  input: CanvasPointerInput,
): { readonly gesture: CanvasGesture; readonly effects: readonly CanvasEffect[] } {
  const idle: CanvasGesture = { kind: "idle" };

  if (gesture.kind === "idle") return { gesture: idle, effects: [] };

  if (gesture.kind === "pan") {
    return {
      gesture: idle,
      effects: gesture.moved
        ? [{ kind: "viewport.set", viewport: ctx.viewport, commit: true }]
        : [],
    };
  }

  if (gesture.kind === "marquee") {
    if (!gesture.moved && !gesture.additive) {
      return { gesture: idle, effects: [{ kind: "selection.clear" }] };
    }
    return { gesture: idle, effects: [] };
  }

  if (gesture.kind === "node-drag") {
    if (!gesture.started) return { gesture: idle, effects: [] };
    const moves: Array<{ readonly id: string; readonly x: number; readonly y: number }> = [];
    for (const id of gesture.nodeIds) {
      const start = gesture.startPositions.get(id);
      const curr = gesture.currentPositions.get(id);
      if (!start || !curr) continue;
      const rx = round2(curr.x);
      const ry = round2(curr.y);
      if (rx !== round2(start.x) || ry !== round2(start.y)) {
        moves.push({ id, x: rx, y: ry });
      }
    }
    return {
      gesture: idle,
      effects: moves.length > 0
        ? [{ kind: "node.dragCommit", moves }]
        : [{ kind: "node.dragCancel" }],
    };
  }

  if (gesture.kind === "node-resize") {
    if (!gesture.started) return { gesture: idle, effects: [] };
    const changed = gesture.currentWidth !== gesture.startRect.width || gesture.currentHeight !== gesture.startRect.height;
    return {
      gesture: idle,
      effects: changed
        ? [{ kind: "node.resizeCommit", nodeId: gesture.nodeId, width: gesture.currentWidth, height: gesture.currentHeight }]
        : [{ kind: "node.resizeCancel" }],
    };
  }

  const screenDist = Math.hypot(input.localX - gesture.startScreen.x, input.localY - gesture.startScreen.y);
  if (!gesture.dragged && screenDist <= DRAG_THRESHOLD_PX) {
    return {
      gesture: idle,
      effects: [{ kind: "connect.clickMenu", anchor: gesture.anchor, clientX: input.clientX, clientY: input.clientY }],
    };
  }
  const dropWorld = screenToWorld(ctx.viewport, input.localX, input.localY);
  const target = hitTestCardAtWorld(ctx.scene, dropWorld.x, dropWorld.y, gesture.anchor.id);
  if (!target) {
    return {
      gesture: idle,
      effects: [{
        kind: "connect.dropOnPane",
        anchor: gesture.anchor,
        startWorld: gesture.startWorld,
        atWorld: dropWorld,
        clientX: input.clientX,
        clientY: input.clientY,
      }],
    };
  }
  return {
    gesture: idle,
    effects: [{
      kind: "connect.dropOnCard",
      anchor: gesture.anchor,
      targetId: target.id,
      clientX: input.clientX,
      clientY: input.clientY,
    }],
  };
}

export function resolveCanvasDoubleClick(
  ctx: CanvasInteractionContext,
  input: Pick<CanvasPointerInput, "localX" | "localY" | "clientX" | "clientY">,
): readonly CanvasEffect[] {
  if (ctx.busy || ctx.pick || ctx.hand) return [];
  const hit = hitTestCanvas(ctx.scene, ctx.viewport, input.localX, input.localY, {
    hand: false,
    pick: false,
    connecting: false,
    adjusting: false,
  });
  if (hit.kind === "card-title") {
    return [{ kind: "title.startRename", nodeId: hit.nodeId }];
  }
  if (hit.kind === "card-body") {
    const card = ctx.scene.cardById.get(hit.nodeId);
    if (!card) return [];
    const hasPreview = !card.isRecipe || card.files.length > 0 || card.preview !== undefined;
    return hasPreview ? [{ kind: "node.openLightbox", nodeId: card.id }] : [];
  }
  if (hit.kind === "pane") {
    return [{
      kind: "pane.openMenu",
      atWorld: screenToWorld(ctx.viewport, input.localX, input.localY),
      clientX: input.clientX,
      clientY: input.clientY,
    }];
  }
  return [];
}

export function resolveCanvasContextMenu(
  ctx: CanvasInteractionContext,
  input: Pick<CanvasPointerInput, "localX" | "localY" | "clientX" | "clientY">,
): readonly CanvasEffect[] {
  if (ctx.busy || ctx.pick || ctx.hand) return [];
  const hit = hitTestCanvas(ctx.scene, ctx.viewport, input.localX, input.localY, {
    hand: false,
    pick: false,
    connecting: false,
    adjusting: false,
  });
  if (hit.kind === "card-body" || hit.kind === "card-title") {
    return [{ kind: "node.openContextMenu", nodeId: hit.nodeId, clientX: input.clientX, clientY: input.clientY }];
  }
  if (hit.kind === "edge") {
    return [{ kind: "edge.openContextMenu", edgeId: hit.edgeId, clientX: input.clientX, clientY: input.clientY }];
  }
  if (hit.kind === "pane") {
    return [{
      kind: "pane.openMenu",
      atWorld: screenToWorld(ctx.viewport, input.localX, input.localY),
      clientX: input.clientX,
      clientY: input.clientY,
    }];
  }
  return [];
}

export function resolveCanvasWheel(
  viewport: CanvasViewport,
  surfaceWidth: number,
  surfaceHeight: number,
  input: CanvasWheelInput,
): CanvasViewport {
  const dx = input.deltaX * (input.deltaMode === 1 ? 20 : input.deltaMode === 2 ? surfaceWidth : 1);
  const dy = input.deltaY * (input.deltaMode === 1 ? 20 : input.deltaMode === 2 ? surfaceHeight : 1);
  if (input.metaKey || input.ctrlKey) {
    const pinchFactor = Math.exp(-Math.max(-45, Math.min(45, dy)) * 0.0065);
    return zoomAround(viewport, { x: input.localX, y: input.localY }, viewport.zoom * pinchFactor);
  }
  if (input.shiftKey && dx === 0) {
    return { ...viewport, x: viewport.x - dy };
  }
  return { ...viewport, x: viewport.x - dx, y: viewport.y - dy };
}
