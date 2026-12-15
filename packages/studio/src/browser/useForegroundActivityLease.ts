import { useEffect } from "react";
import { getTabSurfaceId } from "./api.js";
import {
  FOREGROUND_INTERACTION_COOLDOWN_MS,
  releaseStudioRenderForegroundLease,
  reportStudioRenderForegroundBusy,
} from "./render-worker-host.js";

const FOREGROUND_PULSE_THROTTLE_MS = 400;

/**
 * Single-owner Studio UI foreground activity observer mounted once at the root of `App`.
 *
 * Captures all mouse, pointer, wheel, native scroll, HTML5 drag-and-drop, keyboard, and IME
 * interactions across every workspace (Timeline, Canvas, Comments, Projects, Settings) and reports
 * them through the unified `/api/render-worker` foreground lease channel (which also performs
 * zero-RTT local cancellation of preemptible background prerender workers) with a unified
 * `FOREGROUND_INTERACTION_COOLDOWN_MS` idle cooldown.
 */
export function useForegroundActivityLease(): void {
  useEffect(() => {
    const leaseId = `studio-ui:${getTabSurfaceId()}`;
    const activePointers = new Set<number>();
    let dragging = false;
    let heldLease = false;
    let busy = false;
    let lastPulseAt = -Infinity;
    let lastPointerScreenX = Number.NaN;
    let lastPointerScreenY = Number.NaN;

    const emitBusy = (nextBusy: boolean) => {
      heldLease = true;
      busy = nextBusy;
      lastPulseAt = performance.now();
      reportStudioRenderForegroundBusy(leaseId, nextBusy, {
        pressure: "interactive",
        ...(nextBusy ? {} : { cooldownMs: FOREGROUND_INTERACTION_COOLDOWN_MS }),
      });
    };

    const releaseIfHeld = () => {
      activePointers.clear();
      dragging = false;
      if (!heldLease) return;
      heldLease = false;
      busy = false;
      lastPulseAt = -Infinity;
      releaseStudioRenderForegroundLease(leaseId);
    };

    const emitDiscretePulse = () => {
      if (busy) return;
      if (performance.now() - lastPulseAt < FOREGROUND_PULSE_THROTTLE_MS) return;
      emitBusy(false);
    };

    const onPointerDown = (event: PointerEvent) => {
      lastPointerScreenX = event.screenX;
      lastPointerScreenY = event.screenY;
      activePointers.add(event.pointerId);
      if (!busy) emitBusy(true);
    };

    const onPointerEnd = (event: PointerEvent) => {
      activePointers.delete(event.pointerId);
      if (activePointers.size === 0 && !dragging && busy) emitBusy(false);
    };

    const onPointerMove = (event: PointerEvent) => {
      // Self-heal if a pointer button was released outside the window without delivering pointerup.
      if (event.buttons === 0 && activePointers.size > 0) {
        activePointers.clear();
        if (!dragging && busy) emitBusy(false);
      }
      // Ignore synthetic boundary pointermove events fired over a stationary cursor.
      if (
        event.buttons === 0
        && event.screenX === lastPointerScreenX
        && event.screenY === lastPointerScreenY
      ) {
        return;
      }
      lastPointerScreenX = event.screenX;
      lastPointerScreenY = event.screenY;
      emitDiscretePulse();
    };

    const onContextMenu = () => {
      // Native context menus often suppress pointerup; drop active pointer hold into normal cooldown.
      activePointers.clear();
      if (!dragging && busy) emitBusy(false);
      else emitDiscretePulse();
    };

    const onDragStart = () => {
      // HTML5 drag-and-drop fires pointercancel before dragging begins; hold busy until dragend/drop.
      dragging = true;
      if (!busy) emitBusy(true);
    };

    const onDragEnd = () => {
      dragging = false;
      activePointers.clear();
      if (busy) emitBusy(false);
      else emitDiscretePulse();
    };

    const onBlur = () => {
      releaseIfHeld();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") releaseIfHeld();
    };
    const onPageHide = () => {
      releaseIfHeld();
    };

    const capturePassive: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener("pointerdown", onPointerDown, capturePassive);
    window.addEventListener("pointerup", onPointerEnd, capturePassive);
    window.addEventListener("pointercancel", onPointerEnd, capturePassive);
    window.addEventListener("pointermove", onPointerMove, capturePassive);
    window.addEventListener("contextmenu", onContextMenu, capturePassive);
    window.addEventListener("dragstart", onDragStart, capturePassive);
    window.addEventListener("dragover", emitDiscretePulse, capturePassive);
    window.addEventListener("dragend", onDragEnd, capturePassive);
    window.addEventListener("drop", onDragEnd, capturePassive);
    window.addEventListener("wheel", emitDiscretePulse, capturePassive);
    window.addEventListener("scroll", emitDiscretePulse, capturePassive);
    window.addEventListener("keydown", emitDiscretePulse, capturePassive);
    window.addEventListener("keyup", emitDiscretePulse, capturePassive);
    window.addEventListener("input", emitDiscretePulse, capturePassive);
    window.addEventListener("compositionstart", emitDiscretePulse, capturePassive);
    window.addEventListener("compositionupdate", emitDiscretePulse, capturePassive);
    window.addEventListener("compositionend", emitDiscretePulse, capturePassive);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("pointerup", onPointerEnd, { capture: true });
      window.removeEventListener("pointercancel", onPointerEnd, { capture: true });
      window.removeEventListener("pointermove", onPointerMove, { capture: true });
      window.removeEventListener("contextmenu", onContextMenu, { capture: true });
      window.removeEventListener("dragstart", onDragStart, { capture: true });
      window.removeEventListener("dragover", emitDiscretePulse, { capture: true });
      window.removeEventListener("dragend", onDragEnd, { capture: true });
      window.removeEventListener("drop", onDragEnd, { capture: true });
      window.removeEventListener("wheel", emitDiscretePulse, { capture: true });
      window.removeEventListener("scroll", emitDiscretePulse, { capture: true });
      window.removeEventListener("keydown", emitDiscretePulse, { capture: true });
      window.removeEventListener("keyup", emitDiscretePulse, { capture: true });
      window.removeEventListener("input", emitDiscretePulse, { capture: true });
      window.removeEventListener("compositionstart", emitDiscretePulse, { capture: true });
      window.removeEventListener("compositionupdate", emitDiscretePulse, { capture: true });
      window.removeEventListener("compositionend", emitDiscretePulse, { capture: true });
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      releaseIfHeld();
    };
  }, []);
}
