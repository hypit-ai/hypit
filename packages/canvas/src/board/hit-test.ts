/**
 * Deterministic screen-space hit-testing, marquee intersection, and cursor resolution
 * for the Canvas board engine.
 */
import {
  distancePointToEdge,
  rectsOverlap,
  screenToWorld,
  worldToScreen,
  type CanvasViewport,
  type WorldRect,
  type XYPosition,
} from "./geometry.js";
import type { CanvasSceneCard, CanvasSceneSnapshot, ConnectorSide } from "./scene.js";

export type CanvasHitTarget =
  | { readonly kind: "resize-grip"; readonly nodeId: string }
  | { readonly kind: "connector"; readonly nodeId: string; readonly side: ConnectorSide }
  | { readonly kind: "card-title"; readonly nodeId: string }
  | { readonly kind: "card-body"; readonly nodeId: string }
  | { readonly kind: "edge"; readonly edgeId: string }
  | { readonly kind: "pane" };

export type CanvasHitTestOptions = {
  readonly hand: boolean;
  readonly pick: boolean;
  readonly connecting: boolean;
  readonly adjusting: boolean;
};

function assertNever(value: never): never {
  throw new Error(`Unhandled CanvasHitTarget: ${JSON.stringify(value)}`);
}

export const RESIZE_GRIP_HALF_PX = 14;
export const CONNECTOR_HIT_WIDTH_PX = 40;
export const CONNECTOR_HIT_HALF_HEIGHT_PX = 40;
export const EDGE_HIT_RADIUS_PX = 10;
export const HEADER_GAP_WORLD = 6;
export const HEADER_HEIGHT_WORLD = 24;

export function connectorAnchorWorld(card: CanvasSceneCard, side: ConnectorSide): XYPosition {
  return {
    x: side === "source" ? card.x + card.width : card.x,
    y: card.y + card.height / 2,
  };
}

/**
 * Deterministic screen-space hit-test:
 * 1. Hand mode -> always `{ kind: "pane" }`.
 * 2. Selected non-audio card's bottom-right resize grip.
 * 3. Connector hitboxes (`source` right edge `[0..+40px]`, `target` left edge `[-40px..0]`, vertical `±40px`).
 * 4. Card body & header title band in reverse `zIndex` order (topmost card wins).
 * 5. Edges within 10 screen px (`20px` stroke tube), prioritizing selected > active > idle.
 * 6. Blank canvas pane.
 */
export function hitTestCanvas(
  scene: CanvasSceneSnapshot,
  viewport: CanvasViewport,
  localX: number,
  localY: number,
  options: CanvasHitTestOptions,
): CanvasHitTarget {
  if (options.hand) return { kind: "pane" };

  const world = screenToWorld(viewport, localX, localY);
  const cards = scene.cards;

  if (!options.pick && !options.connecting && !options.adjusting) {
    for (let i = cards.length - 1; i >= 0; i -= 1) {
      const card = cards[i]!;
      if (!card.selected || card.isAudio || card.dragging) continue;
      const corner = worldToScreen(viewport, card.x + card.width, card.y + card.height);
      if (
        Math.abs(localX - corner.x) <= RESIZE_GRIP_HALF_PX
        && Math.abs(localY - corner.y) <= RESIZE_GRIP_HALF_PX
      ) {
        return { kind: "resize-grip", nodeId: card.id };
      }
    }
  }

  if (!options.pick && !options.adjusting && !options.connecting) {
    for (let i = cards.length - 1; i >= 0; i -= 1) {
      const card = cards[i]!;
      if (card.dragging) continue;
      const midY = worldToScreen(viewport, card.x, card.y + card.height / 2).y;
      if (Math.abs(localY - midY) > CONNECTOR_HIT_HALF_HEIGHT_PX) continue;
      if (card.supplies) {
        const rightX = worldToScreen(viewport, card.x + card.width, card.y).x;
        if (localX >= rightX && localX <= rightX + CONNECTOR_HIT_WIDTH_PX) {
          return { kind: "connector", nodeId: card.id, side: "source" };
        }
      }
      if (card.accepts) {
        const leftX = worldToScreen(viewport, card.x, card.y).x;
        if (localX >= leftX - CONNECTOR_HIT_WIDTH_PX && localX <= leftX) {
          return { kind: "connector", nodeId: card.id, side: "target" };
        }
      }
    }
  }

  const titleTopOffset = HEADER_GAP_WORLD + HEADER_HEIGHT_WORLD;
  for (let i = cards.length - 1; i >= 0; i -= 1) {
    const card = cards[i]!;
    if (
      world.x >= card.x
      && world.x <= card.x + card.width
      && world.y >= card.y
      && world.y <= card.y + card.height
    ) {
      return { kind: "card-body", nodeId: card.id };
    }
    if (
      !options.pick
      && !options.connecting
      && world.x >= card.x
      && world.x <= card.x + card.width
      && world.y >= card.y - titleTopOffset
      && world.y <= card.y - HEADER_GAP_WORLD
    ) {
      return { kind: "card-title", nodeId: card.id };
    }
  }

  if (!options.pick && !options.connecting) {
    const worldRadius = EDGE_HIT_RADIUS_PX / Math.max(1e-4, viewport.zoom);
    let bestId: string | undefined;
    let bestDist = worldRadius;
    let bestPriority = -1;

    for (let i = scene.edges.length - 1; i >= 0; i -= 1) {
      const edge = scene.edges[i]!;
      const b = edge.bounds;
      if (
        world.x < b.x - worldRadius
        || world.x > b.x + b.width + worldRadius
        || world.y < b.y - worldRadius
        || world.y > b.y + b.height + worldRadius
      ) {
        continue;
      }
      const dist = distancePointToEdge(edge, world.x, world.y);
      if (dist > worldRadius) continue;
      const priority = edge.selected ? 2 : edge.active ? 1 : 0;
      if (priority > bestPriority || (priority === bestPriority && dist < bestDist)) {
        bestPriority = priority;
        bestDist = dist;
        bestId = edge.id;
      }
    }
    if (bestId !== undefined) return { kind: "edge", edgeId: bestId };
  }

  return { kind: "pane" };
}

/** Find topmost card whose body contains world point `(wx, wy)`. */
export function hitTestCardAtWorld(
  scene: CanvasSceneSnapshot,
  wx: number,
  wy: number,
  excludeId?: string,
): CanvasSceneCard | undefined {
  for (let i = scene.cards.length - 1; i >= 0; i -= 1) {
    const card = scene.cards[i]!;
    if (card.id === excludeId) continue;
    if (wx >= card.x && wx <= card.x + card.width && wy >= card.y && wy <= card.y + card.height) {
      return card;
    }
  }
  return undefined;
}

/** Partial-intersection marquee selection: any card overlapping `worldRect` is selected. */
export function nodesIntersectingMarquee(scene: CanvasSceneSnapshot, worldRect: WorldRect): string[] {
  const result: string[] = [];
  for (const card of scene.cards) {
    if (rectsOverlap(worldRect, card)) result.push(card.id);
  }
  return result;
}

export type CanvasCursorMode = {
  readonly hand: boolean;
  readonly panning: boolean;
  readonly pick: boolean;
  readonly pickEligible?: boolean;
  readonly draggingNodes: boolean;
  readonly resizing: boolean;
  readonly connecting: boolean;
};

export function cursorForCanvasHit(hit: CanvasHitTarget, mode: CanvasCursorMode): string {
  if (mode.panning) return "grabbing";
  if (mode.resizing) return "nwse-resize";
  if (mode.connecting) return "crosshair";
  if (mode.draggingNodes) return "grabbing";
  if (mode.hand) return "grab";

  switch (hit.kind) {
    case "resize-grip":
      return "nwse-resize";
    case "connector":
      return "crosshair";
    case "card-title":
      return "text";
    case "card-body":
      if (mode.pick) return mode.pickEligible ? "crosshair" : "not-allowed";
      return "default";
    case "edge":
      return "pointer";
    case "pane":
      return "default";
    default:
      return assertNever(hit);
  }
}
