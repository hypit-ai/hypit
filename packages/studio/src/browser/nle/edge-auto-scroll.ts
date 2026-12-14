import {
  readHorizontalMaxScrollLeft,
  readHorizontalScrollLeft,
  readVerticalMaxScrollTop,
  readVerticalScrollTop,
  writeHorizontalScrollLeft,
  writeVerticalScrollTop,
} from "./timeline-camera.js";

type Axis = {
  /** Fixed header or ruler inside the scroll container, in CSS pixels. */
  readonly insetStart?: number;
  readonly zonePx?: number;
  readonly maxSpeedPxPerSec?: number;
};

type EdgeAutoScrollOptions = {
  readonly viewport: () => HTMLElement | null | undefined;
  readonly pointer: () => { readonly x: number; readonly y: number };
  readonly active?: () => boolean;
  readonly horizontal: Axis | false;
  readonly vertical: Axis | false;
  readonly requireInsideBounds?: boolean;
  readonly onScroll?: () => void;
};

type Motion = { velocity: number; remainder: number };

function reset(motion: Motion): void {
  motion.velocity = motion.remainder = 0;
}

/** Ease into the leading or trailing edge. Limit the trigger bands on narrow viewports. */
function velocity(axis: Axis, position: number, size: number, min: number, max: number): number {
  const start = axis.insetStart ?? 0;
  const zone = Math.min(axis.zonePx ?? 48, (size - start) * 0.22);
  if (zone <= 0) return 0;
  const leading = start + zone - position;
  const trailing = position - (size - zone);
  const depth = Math.max(leading, trailing) / zone;
  if (depth <= 0) return 0;
  const speed = min + ((axis.maxSpeedPxPerSec ?? max) - min) * Math.min(1.6, depth * depth);
  return leading > 0 ? -speed : speed;
}

function advance(view: HTMLElement, key: "scrollLeft" | "scrollTop", motion: Motion,
  target: number, limit: number, seconds: number): boolean {
  const horizontal = key === "scrollLeft";
  const before = horizontal ? readHorizontalScrollLeft(view) : readVerticalScrollTop(view);
  const tau = target === 0 ? 0.045 : 0.085;
  motion.velocity += (target - motion.velocity) * (1 - Math.exp(-seconds / tau));
  if (target === 0 && Math.abs(motion.velocity) < 8) {
    reset(motion);
    return false;
  }
  const delta = motion.velocity * seconds + motion.remainder;
  const clamped = Math.max(0, Math.min(limit, before + delta));
  const actualDelta = horizontal ? writeHorizontalScrollLeft(view, clamped, true) : writeVerticalScrollTop(view, clamped, true);
  const after = before + actualDelta;
  // Carry rounding error across frames, except when pushing against a scroll limit.
  if ((after <= 0 && delta < 0) || (after >= limit && delta > 0)) reset(motion);
  else motion.remainder = delta - actualDelta;
  return Math.abs(actualDelta) >= 1e-4;
}

/** One animation loop per pointer gesture. The gesture owns cancellation and hit testing. */
export function startEdgeAutoScroll(options: EdgeAutoScrollOptions): () => void {
  const x = { velocity: 0, remainder: 0 }, y = { velocity: 0, remainder: 0 };
  let lastTime: number | undefined;
  const step = (now: number) => {
    animation = requestAnimationFrame(step);
    const seconds = lastTime === undefined ? 1 / 60 : Math.min(0.05, (now - lastTime) / 1000);
    lastTime = now;
    const view = options.viewport();
    if (!view || options.active?.() === false) {
      reset(x);
      reset(y);
      return;
    }
    const rect = view.getBoundingClientRect();
    const pointer = options.pointer();
    const left = pointer.x - rect.left - view.clientLeft;
    const top = pointer.y - rect.top - view.clientTop;
    const width = view.clientWidth, height = view.clientHeight;
    if (options.requireInsideBounds && (left < 0 || left >= width || top < 0 || top >= height)) {
      reset(x);
      reset(y);
      return;
    }
    const dx = options.horizontal !== false && advance(view, "scrollLeft", x,
      velocity(options.horizontal, left, width, 110, 960), readHorizontalMaxScrollLeft(view), seconds);
    const dy = options.vertical !== false && advance(view, "scrollTop", y,
      velocity(options.vertical, top, height, 90, 720), readVerticalMaxScrollTop(view), seconds);
    if (dx || dy) options.onScroll?.();
  };
  let animation = requestAnimationFrame(step);
  return () => cancelAnimationFrame(animation);
}
