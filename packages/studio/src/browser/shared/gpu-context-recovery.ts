import { useSyncExternalStore } from "react";

let recoveryRevision = 0;
let probeScheduled = false;
let probeAttempts = 0;
const MAX_PROBE_FRAMES = 180;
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
 * React hook returning a monotonic revision counter incremented whenever Chromium's GPU process
 * restarts and a fresh 2D context is confirmed ready. Components pass this revision as `<canvas key>`
 * so Chromium binds a fresh non-lost backing store instead of staying stuck on a lost 2D context.
 */
export function useGpuContextRecoveryRevision(): number {
  return useSyncExternalStore(subscribeGpuContextRestored, snapshotRecoveryRevision, snapshotRecoveryRevision);
}

// Use a 256×256 probe canvas (above Blink's minimum hardware-accelerated 2D canvas threshold)
// so readiness genuinely verifies the respawned GPU process accepts an accelerated 2D backing store.
const PROBE_CANVAS_SIZE = 256;

function probeCanvas2dReady(): boolean {
  if (typeof document === "undefined") return true;
  try {
    const probe = document.createElement("canvas");
    probe.width = PROBE_CANVAS_SIZE;
    probe.height = PROBE_CANVAS_SIZE;
    const ctx = probe.getContext("2d");
    if (ctx === null || ctx.isContextLost()) {
      probe.width = 0;
      probe.height = 0;
      return false;
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 1, 1);
    const ready = !ctx.isContextLost() && ctx.getImageData(0, 0, 1, 1).data[3] === 255;
    probe.width = 0;
    probe.height = 0;
    return ready;
  } catch {
    return false;
  }
}

function flushGpuContextRecovery(): void {
  probeScheduled = false;
  probeAttempts = 0;
  // Phase 1: Evict dead Skia/GPU-backed ImageBitmaps & offscreen canvas pattern caches first
  // so Phase 2 freshly remounted canvases never draw stale/dead GPU mailboxes.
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

function stepRecoveryProbe(): void {
  probeAttempts += 1;
  if (probeCanvas2dReady() || probeAttempts >= MAX_PROBE_FRAMES) {
    flushGpuContextRecovery();
    return;
  }
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(stepRecoveryProbe);
  } else {
    queueMicrotask(stepRecoveryProbe);
  }
}

/**
 * Single global entry point for GPU process restart / Canvas 2D context loss recovery across Studio.
 * Triggered by ANY 2D `<canvas>` receiving `contextlost` / `contextrestored` or by WebGPU worker
 * `recovered: true`. Waits until a fresh 2D canvas probe confirms the restarted GPU process is ready,
 * then executes one coalesced cache-invalidation + `<canvas>` remount pass.
 */
export function notifyGpuContextRestored(): void {
  if (probeScheduled) return;
  probeScheduled = true;
  probeAttempts = 0;
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(stepRecoveryProbe);
  } else {
    queueMicrotask(stepRecoveryProbe);
  }
}

/**
 * Attach HTML Canvas 2D `contextlost` / `contextrestored` recovery listeners to a `<canvas>`.
 * In Chromium on Windows (D3D11/D3D12), a 2D `<canvas>` that loses its GPU backing store often
 * stays permanently stuck in `isContextLost() === true` (rendering the sad-face placeholder)
 * without ever firing `contextrestored`. Routing `contextlost` straight into the single-owner
 * `notifyGpuContextRestored()` probe-and-remount coordinator recovers every 2D surface cleanly.
 */
export function attachCanvas2dContextRecovery(canvas: HTMLCanvasElement): () => void {
  const onLost = () => {
    notifyGpuContextRestored();
  };
  const onRestored = () => {
    notifyGpuContextRestored();
  };
  canvas.addEventListener("contextlost", onLost);
  canvas.addEventListener("contextrestored", onRestored);
  return () => {
    canvas.removeEventListener("contextlost", onLost);
    canvas.removeEventListener("contextrestored", onRestored);
  };
}
