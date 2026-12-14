import {
  readHorizontalMaxScrollLeft,
  readHorizontalScrollLeft,
  readVerticalMaxScrollTop,
  readVerticalScrollTop,
  writeHorizontalScrollLeft,
  writeVerticalScrollTop,
} from "./timeline-camera.js";

export type EdgeAutoScrollAxisConfig = {
  /** Leading inset inside the scroll container (e.g. track header width or ruler height). */
  readonly insetStart?: number;
  /** Trailing inset inside the scroll container (defaults to 0). */
  readonly insetEnd?: number;
  /** Edge trigger band thickness in CSS px (clamped to <= 22% of usable span so bands never overlap). */
  readonly zonePx?: number;
  /** Gentle entry velocity in px/s when just entering the edge band. */
  readonly minSpeedPxPerSec?: number;
  /** Cruise velocity in px/s at the viewport boundary (scales smoothly up to 1.6x slightly past edge). */
  readonly maxSpeedPxPerSec?: number;
};

export type EdgeAutoScrollOptions = {
  readonly viewport: () => HTMLElement | null | undefined;
  readonly pointer: () => { readonly x: number; readonly y: number };
  readonly active?: () => boolean;
  readonly horizontal?: EdgeAutoScrollAxisConfig | false;
  readonly vertical?: EdgeAutoScrollAxisConfig | false;
  /** Require pointer to be inside the scroll container's bounds before scrolling (prevents off-panel drag noise). */
  readonly requireInsideBounds?: boolean;
  /** Invoked only when scrollLeft or scrollTop actually changed on this frame. */
  readonly onScroll?: () => void;
};

export type EdgeAutoScrollState = {
  velocityX: number;
  velocityY: number;
  remX: number;
  remY: number;
  lastTimeMs: number | undefined;
};

const DEFAULT_ZONE_PX = 48;
const MAX_ZONE_FRACTION = 0.22;
const DEFAULT_MIN_SPEED_X = 110;
const DEFAULT_MAX_SPEED_X = 960;
const DEFAULT_MIN_SPEED_Y = 90;
const DEFAULT_MAX_SPEED_Y = 720;
const MAX_OVERSHOOT_MULTIPLIER = 1.6;
const ACCEL_TAU_SEC = 0.085;
const BRAKE_TAU_SEC = 0.045;
const STOP_SPEED_EPSILON = 8;
const MAX_DT_SEC = 0.05;

export function createEdgeAutoScrollState(): EdgeAutoScrollState {
  return { velocityX: 0, velocityY: 0, remX: 0, remY: 0, lastTimeMs: undefined };
}

/**
 * Pure quadratic edge-scroll velocity curve in CSS px/s (frame-rate independent).
 * - Returns 0 when inside the safe center region.
 * - Ramps smoothly from `minSpeedPxPerSec` at the outer edge of the trigger band
 *   to `maxSpeedPxPerSec` at the viewport edge (and up to `1.6x` when pulled past the edge).
 */
export function computeEdgeScrollTargetVelocity(
  pointerPos: number,
  edgeStart: number,
  edgeEnd: number,
  axis: EdgeAutoScrollAxisConfig,
  defaults: { readonly minSpeed: number; readonly maxSpeed: number },
): number {
  const start = edgeStart + (axis.insetStart ?? 0);
  const end = edgeEnd - (axis.insetEnd ?? 0);
  const usable = end - start;
  if (!(usable > 0)) return 0;
  const zone = Math.min(axis.zonePx ?? DEFAULT_ZONE_PX, usable * MAX_ZONE_FRACTION);
  if (!(zone > 0)) return 0;
  const lead = start + zone - pointerPos;
  const trail = pointerPos - (end - zone);
  if (lead <= 0 && trail <= 0) return 0;
  const dir = lead > 0 ? -1 : 1;
  const depth = lead > 0 ? lead : trail;
  const u = Math.max(0, depth / zone);
  const minSpeed = axis.minSpeedPxPerSec ?? defaults.minSpeed;
  const maxSpeed = axis.maxSpeedPxPerSec ?? defaults.maxSpeed;
  const curved = minSpeed + (maxSpeed - minSpeed) * Math.min(MAX_OVERSHOOT_MULTIPLIER, u * u);
  return dir * curved;
}

/**
 * Pure single-axis exponential damping + sub-pixel delta computation.
 * Preserves fractional pixel remainders across frames so slow scrolling never stalls on 1x DPR displays.
 */
export function advanceEdgeScrollAxis(
  currentVelocity: number,
  currentRem: number,
  targetVelocity: number,
  dtSec: number,
  canScrollInDir: boolean,
): { readonly velocity: number; readonly exactDelta: number; readonly rem: number } {
  const effectiveTarget = canScrollInDir ? targetVelocity : 0;
  const tau = effectiveTarget === 0 ? BRAKE_TAU_SEC : ACCEL_TAU_SEC;
  const alpha = 1 - Math.exp(-dtSec / tau);
  let velocity = currentVelocity + (effectiveTarget - currentVelocity) * alpha;
  if (effectiveTarget === 0 && Math.abs(velocity) < STOP_SPEED_EPSILON) {
    return { velocity: 0, exactDelta: 0, rem: 0 };
  }
  if (!canScrollInDir && Math.sign(velocity) === Math.sign(targetVelocity)) {
    return { velocity: 0, exactDelta: 0, rem: 0 };
  }
  const exactDelta = velocity * dtSec + currentRem;
  return { velocity, exactDelta, rem: currentRem };
}

/**
 * Single-owner smooth edge auto-scroller shared across all NLE pointer gestures
 * (clip drag, asset/component drag, track reorder, marquee selection, playhead scrub).
 */
export function startEdgeAutoScroll(options: EdgeAutoScrollOptions): () => void {
  const state = createEdgeAutoScrollState();
  let rafId = 0;
  let stopped = false;

  const resetMotion = () => {
    state.velocityX = 0;
    state.velocityY = 0;
    state.remX = 0;
    state.remY = 0;
  };

  const step = (now: number) => {
    if (stopped) return;
    const dtSec = state.lastTimeMs === undefined
      ? 1 / 60
      : Math.min(MAX_DT_SEC, Math.max(0, (now - state.lastTimeMs) / 1000));
    state.lastTimeMs = now;

    const viewport = options.viewport();
    const isActive = options.active ? options.active() : true;
    if (!viewport || !isActive) {
      resetMotion();
      rafId = requestAnimationFrame(step);
      return;
    }

    const bounds = viewport.getBoundingClientRect();
    const viewLeft = bounds.left + viewport.clientLeft;
    const viewTop = bounds.top + viewport.clientTop;
    const viewRight = viewLeft + viewport.clientWidth;
    const viewBottom = viewTop + viewport.clientHeight;
    const pointer = options.pointer();
    const insideAllowed = !options.requireInsideBounds || (
      pointer.x >= viewLeft
      && pointer.x <= viewRight
      && pointer.y >= viewTop
      && pointer.y <= viewBottom + 64
    );

    const maxScrollLeft = readHorizontalMaxScrollLeft(viewport);
    const maxScrollTop = readVerticalMaxScrollTop(viewport);
    const beforeLeft = readHorizontalScrollLeft(viewport);
    const beforeTop = readVerticalScrollTop(viewport);

    let targetVx = 0;
    if (insideAllowed && options.horizontal !== false) {
      targetVx = computeEdgeScrollTargetVelocity(
        pointer.x,
        viewLeft,
        viewRight,
        options.horizontal ?? {},
        { minSpeed: DEFAULT_MIN_SPEED_X, maxSpeed: DEFAULT_MAX_SPEED_X },
      );
    }
    let targetVy = 0;
    if (insideAllowed && options.vertical !== false) {
      targetVy = computeEdgeScrollTargetVelocity(
        pointer.y,
        viewTop,
        viewBottom,
        options.vertical ?? {},
        { minSpeed: DEFAULT_MIN_SPEED_Y, maxSpeed: DEFAULT_MAX_SPEED_Y },
      );
    }

    const canScrollX = targetVx < 0 ? beforeLeft > 0 : targetVx > 0 ? beforeLeft < maxScrollLeft : false;
    const canScrollY = targetVy < 0 ? beforeTop > 0 : targetVy > 0 ? beforeTop < maxScrollTop : false;

    const nextX = advanceEdgeScrollAxis(state.velocityX, state.remX, targetVx, dtSec, canScrollX);
    const nextY = advanceEdgeScrollAxis(state.velocityY, state.remY, targetVy, dtSec, canScrollY);
    state.velocityX = nextX.velocity;
    state.velocityY = nextY.velocity;

    let changed = false;
    if (nextX.exactDelta !== 0) {
      const clampedLeft = Math.max(0, Math.min(maxScrollLeft, beforeLeft + nextX.exactDelta));
      const actualDx = writeHorizontalScrollLeft(viewport, clampedLeft, true);
      const afterLeft = readHorizontalScrollLeft(viewport);
      if (actualDx !== 0) changed = true;
      const hitWallX = (nextX.exactDelta < 0 && afterLeft <= 0)
        || (nextX.exactDelta > 0 && afterLeft >= maxScrollLeft);
      if (hitWallX) {
        state.velocityX = 0;
        state.remX = 0;
      } else {
        state.remX = nextX.exactDelta - actualDx;
      }
    } else {
      state.remX = 0;
    }

    if (nextY.exactDelta !== 0) {
      const clampedTop = Math.max(0, Math.min(maxScrollTop, beforeTop + nextY.exactDelta));
      const actualDy = writeVerticalScrollTop(viewport, clampedTop, true);
      const afterTop = readVerticalScrollTop(viewport);
      if (actualDy !== 0) changed = true;
      const hitWallY = (nextY.exactDelta < 0 && afterTop <= 0)
        || (nextY.exactDelta > 0 && afterTop >= maxScrollTop);
      if (hitWallY) {
        state.velocityY = 0;
        state.remY = 0;
      } else {
        state.remY = nextY.exactDelta - actualDy;
      }
    } else {
      state.remY = 0;
    }

    if (changed) options.onScroll?.();
    rafId = requestAnimationFrame(step);
  };

  rafId = requestAnimationFrame(step);
  return () => {
    stopped = true;
    cancelAnimationFrame(rafId);
  };
}
