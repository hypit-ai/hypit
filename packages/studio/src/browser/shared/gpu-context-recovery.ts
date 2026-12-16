import { useSyncExternalStore } from "react";

let recoveryRevision = 0;
let recoveryScheduled = false;
const cacheInvalidators = new Set<() => void>();
const surfaceListeners = new Set<() => void>();

/**
 * Register a global GPU-backed 2D cache invalidator (such as `ImageBitmap` preview caches or
 * offscreen `<canvas>` pattern tiles). Invalidators always execute before surface remounts.
 */
export function registerGpuCacheInvalidator(invalidator: () => void): () => void {
  cacheInvalidators.add(invalidator);
  return () => { cacheInvalidators.delete(invalidator); };
}

/**
 * Subscribe a 2D `<canvas>` surface (NLE Timeline, Infinite Canvas, filmstrips, waveforms)
 * to unified GPU context recovery notifications.
 */
export function subscribeGpuContextRestored(listener: () => void): () => void {
  surfaceListeners.add(listener);
  return () => { surfaceListeners.delete(listener); };
}

function snapshotRecoveryRevision(): number {
  return recoveryRevision;
}

/**
 * React hook returning a monotonic revision counter incremented when GPU context recovery runs.
 * Components pass this revision as `<canvas key>` so surfaces rebind a fresh backing store.
 */
export function useGpuContextRecoveryRevision(): number {
  return useSyncExternalStore(subscribeGpuContextRestored, snapshotRecoveryRevision, snapshotRecoveryRevision);
}

function flushGpuContextRecovery(): void {
  recoveryScheduled = false;
  // Phase 1: Evict GPU-backed ImageBitmaps & offscreen canvas pattern caches first
  // so Phase 2 freshly remounted canvases never draw stale GPU mailboxes.
  for (const invalidator of [...cacheInvalidators]) {
    try { invalidator(); } catch { /* ignore */ }
  }
  // Phase 2: Increment revision and notify every subscribed 2D surface (NLE Timeline,
  // Infinite Canvas, filmstrips, waveforms) to remount fresh `<canvas>` elements cleanly.
  recoveryRevision += 1;
  for (const listener of [...surfaceListeners]) {
    try { listener(); } catch { /* ignore */ }
  }
}

/**
 * Single global entry point for GPU context recovery across Studio.
 * Triggered by any 2D `<canvas>` receiving `contextrestored` or by WebGPU worker `recovered: true`,
 * coalesced into one cache-invalidation + `<canvas>` remount pass.
 */
export function notifyGpuContextRestored(): void {
  if (recoveryScheduled) return;
  recoveryScheduled = true;
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(flushGpuContextRecovery);
  } else {
    queueMicrotask(flushGpuContextRecovery);
  }
}

/**
 * Attach HTML Canvas 2D `contextrestored` recovery listener to a `<canvas>`.
 */
export function attachCanvas2dContextRecovery(canvas: HTMLCanvasElement): () => void {
  const onRestored = () => {
    notifyGpuContextRestored();
  };
  canvas.addEventListener("contextrestored", onRestored);
  return () => {
    canvas.removeEventListener("contextrestored", onRestored);
  };
}
