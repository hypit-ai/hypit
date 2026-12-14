import { useEffect } from "react";
import {
  getTabSurfaceId,
  updateApplicationForegroundLease,
  type ApplicationForegroundLeasePayload,
} from "./api.js";

export const FOREGROUND_PULSE_THROTTLE_MS = 400;

export type ForegroundActivityController = {
  onPointerDown(pointerId: number): void;
  onPointerEnd(pointerId: number): void;
  onDiscreteActivity(): void;
  onInterrupt(): void;
  dispose(): void;
};

/**
 * Single-owner foreground UI interaction state machine for the entire Studio shell.
 *
 * Preempts host background idle work (prerender & proxy transcoding) only while the user is
 * actively interacting (dragging, zooming, scrolling, typing, clicking) on any page (Canvas,
 * Timeline, Comments, etc.). When the user stops interacting, the cooldown expires naturally
 * and background idle prerender resumes regardless of which page is open.
 */
export function createForegroundActivityController(input: {
  readonly leaseId: string;
  readonly send: (payload: ApplicationForegroundLeasePayload) => void;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly throttleMs?: number;
}): ForegroundActivityController {
  const now = input.now ?? (() => performance.now());
  const cooldownMs = input.cooldownMs;
  const throttleMs = input.throttleMs ?? FOREGROUND_PULSE_THROTTLE_MS;
  const activePointers = new Set<number>();
  let heldLease = false;
  let busy = false;
  let lastPulseAt = -Infinity;

  const emitBusy = (nextBusy: boolean, nextCooldownMs?: number) => {
    heldLease = true;
    busy = nextBusy;
    lastPulseAt = now();
    input.send(
      nextCooldownMs === undefined
        ? { leaseId: input.leaseId, busy: nextBusy }
        : { leaseId: input.leaseId, busy: nextBusy, cooldownMs: nextCooldownMs },
    );
  };

  const releaseIfHeld = () => {
    activePointers.clear();
    if (!heldLease) return;
    heldLease = false;
    busy = false;
    lastPulseAt = -Infinity;
    input.send({ leaseId: input.leaseId, release: true });
  };

  return {
    onPointerDown(pointerId: number) {
      const wasEmpty = activePointers.size === 0;
      activePointers.add(pointerId);
      if (wasEmpty || !busy) {
        emitBusy(true);
      }
    },
    onPointerEnd(pointerId: number) {
      activePointers.delete(pointerId);
      if (activePointers.size === 0 && busy) {
        emitBusy(false, cooldownMs);
      }
    },
    onDiscreteActivity() {
      if (busy) return;
      if (now() - lastPulseAt < throttleMs) return;
      emitBusy(false, cooldownMs);
    },
    onInterrupt() {
      releaseIfHeld();
    },
    dispose() {
      releaseIfHeld();
    },
  };
}

/**
 * Mount once at the root of the Studio App to report user interactions across all workspaces
 * (Canvas, Timeline, Comments, dialogs) to the single host-owned HardwareGate.
 */
export function useForegroundActivityLease(): void {
  useEffect(() => {
    const controller = createForegroundActivityController({
      leaseId: `studio-ui:${getTabSurfaceId()}`,
      send: updateApplicationForegroundLease,
    });
    const onPointerDown = (event: PointerEvent) => {
      controller.onPointerDown(event.pointerId);
    };
    const onPointerEnd = (event: PointerEvent) => {
      controller.onPointerEnd(event.pointerId);
    };
    const onDiscrete = () => {
      controller.onDiscreteActivity();
    };
    const onBlur = () => {
      controller.onInterrupt();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") controller.onInterrupt();
    };
    const onPageHide = () => {
      controller.onInterrupt();
    };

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
      controller.dispose();
    };
  }, []);
}
