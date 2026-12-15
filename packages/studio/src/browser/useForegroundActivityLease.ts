import { useEffect } from "react";
import { getTabSurfaceId } from "./api.js";
import {
  releaseStudioRenderForegroundLease,
  reportStudioRenderForegroundBusy,
} from "./render-worker-host.js";

const FOREGROUND_PULSE_THROTTLE_MS = 400;

/**
 * Mount once at the root of the Studio App to report transient foreground UI interactions across
 * all workspaces (Canvas, Timeline, Comments, Settings) over the existing `/api/render-worker`
 * WebSocket channel.
 *
 * Preempts background GPU prerendering only on this browser's own `RenderClientGpuGate` under
 * `pressure: "interactive"` (keeping warm auxiliary slots alive and never stalling remote Host CPU
 * FFmpeg proxies or issuing stateless HTTP chatter). Disconnects automatically clear held leases.
 */
export function useForegroundActivityLease(): void {
  useEffect(() => {
    const leaseId = `studio-ui:${getTabSurfaceId()}`;
    const activePointers = new Set<number>();
    let heldLease = false;
    let busy = false;
    let lastPulseAt = -Infinity;

    const emitBusy = (nextBusy: boolean) => {
      heldLease = true;
      busy = nextBusy;
      lastPulseAt = performance.now();
      reportStudioRenderForegroundBusy(leaseId, nextBusy, { pressure: "interactive" });
    };

    const releaseIfHeld = () => {
      activePointers.clear();
      if (!heldLease) return;
      heldLease = false;
      busy = false;
      lastPulseAt = -Infinity;
      releaseStudioRenderForegroundLease(leaseId);
    };

    const onPointerDown = (event: PointerEvent) => {
      const wasEmpty = activePointers.size === 0;
      activePointers.add(event.pointerId);
      if (wasEmpty || !busy) emitBusy(true);
    };
    const onPointerEnd = (event: PointerEvent) => {
      activePointers.delete(event.pointerId);
      if (activePointers.size === 0 && busy) emitBusy(false);
    };
    const onDiscrete = () => {
      if (busy) return;
      if (performance.now() - lastPulseAt < FOREGROUND_PULSE_THROTTLE_MS) return;
      emitBusy(false);
    };
    const onBlur = () => { releaseIfHeld(); };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") releaseIfHeld();
    };
    const onPageHide = () => { releaseIfHeld(); };

    window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("pointerup", onPointerEnd, { capture: true, passive: true });
    window.addEventListener("pointercancel", onPointerEnd, { capture: true, passive: true });
    window.addEventListener("wheel", onDiscrete, { capture: true, passive: true });
    window.addEventListener("keydown", onDiscrete, { capture: true, passive: true });
    window.addEventListener("input", onDiscrete, { capture: true, passive: true });
    window.addEventListener("compositionupdate", onDiscrete, { capture: true, passive: true });
    window.addEventListener("blur", onBlur);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("pointerup", onPointerEnd, { capture: true });
      window.removeEventListener("pointercancel", onPointerEnd, { capture: true });
      window.removeEventListener("wheel", onDiscrete, { capture: true });
      window.removeEventListener("keydown", onDiscrete, { capture: true });
      window.removeEventListener("input", onDiscrete, { capture: true });
      window.removeEventListener("compositionupdate", onDiscrete, { capture: true });
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      releaseIfHeld();
    };
  }, []);
}
