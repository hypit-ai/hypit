import type { TimelineEdits, TimelineHitInput, TrackLayout } from "@hypit/nle/timeline";
import { useEffect, useLayoutEffect, useState } from "react";
import { getTabSurfaceId } from "../api.js";
import {
  FOREGROUND_INTERACTION_COOLDOWN_MS,
  releaseStudioRenderForegroundLease,
  reportStudioRenderForegroundBusy,
} from "../render-worker-host.js";
import { trackScrollingGesture } from "./pointer-gesture.js";

/** Live imperative bridge exposing scrolled layout & hit-test inputs to external drags (e.g. Bin/Catalog) with zero React re-renders. */
export type TimelineInteractiveSurface = {
  readonly viewport: HTMLDivElement;
  readonly getHitInput: () => TimelineHitInput;
  readonly getTracks: () => TrackLayout;
  readonly getEdits: () => TimelineEdits;
  readonly pixels: number;
  readonly frameGrid: boolean;
  readonly snap: boolean;
};

type Gesture = "seeking" | "selecting" | "moving" | "trimming" | "rolling" | "resizingCut" | "reorderingTrack" | "placingMedia";

/** One open editor owns pointer capture, including drags that enter the timeline from the library. */
function createTimelineInteraction() {
  const leaseId = `nle-timeline-gesture:${getTabSurfaceId()}`;
  let current: { kind: Gesture; stop: () => void } | undefined;
  let holdingLease = false;
  const endLease = () => {
    if (!holdingLease) return;
    holdingLease = false;
    reportStudioRenderForegroundBusy(leaseId, false, { cooldownMs: FOREGROUND_INTERACTION_COOLDOWN_MS });
  };
  return {
    surface: undefined as TimelineInteractiveSurface | undefined,
    get mode(): Gesture | "idle" { return current?.kind ?? "idle"; },
    cancel() {
      current?.stop();
      endLease();
    },
    dispose() {
      current?.stop();
      holdingLease = false;
      releaseStudioRenderForegroundLease(leaseId);
    },
    start(kind: Gesture, ...[target, pointerId, handlers, scroll]: Parameters<typeof trackScrollingGesture>) {
      current?.stop();
      holdingLease = true;
      // Immediately preempt background prerendering synchronously on pointerdown (zero React/WS delay).
      reportStudioRenderForegroundBusy(leaseId, true, { pressure: "interactive" });
      const stop = trackScrollingGesture(target, pointerId, {
        move: handlers.move,
        release(event) {
          current = undefined;
          endLease();
          handlers.release(event);
        },
        cancel(reason) {
          current = undefined;
          endLease();
          handlers.cancel(reason);
        },
      }, scroll);
      current = { kind, stop };
      return stop;
    },
  };
}

export type TimelineInteraction = ReturnType<typeof createTimelineInteraction>;

export function useTimelineInteraction(composition: string | undefined, editVersion: number, busy: boolean) {
  const [interaction] = useState(createTimelineInteraction);
  useLayoutEffect(() => interaction.cancel, [interaction, composition, editVersion, busy]);
  useEffect(() => () => interaction.dispose(), [interaction]);
  return interaction;
}
