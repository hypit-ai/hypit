import type { TimelineEdits, TimelineHitInput, TrackLayout } from "@hypit/nle/timeline";
import { useLayoutEffect, useState } from "react";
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
  let current: { kind: Gesture; stop: () => void } | undefined;
  return {
    surface: undefined as TimelineInteractiveSurface | undefined,
    get mode(): Gesture | "idle" { return current?.kind ?? "idle"; },
    cancel() { current?.stop(); },
    start(kind: Gesture, ...[target, pointerId, handlers, scroll]: Parameters<typeof trackScrollingGesture>) {
      current?.stop();
      const stop = trackScrollingGesture(target, pointerId, {
        move: handlers.move,
        release(event) { current = undefined; handlers.release(event); },
        cancel(reason) { current = undefined; handlers.cancel(reason); },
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
  return interaction;
}
