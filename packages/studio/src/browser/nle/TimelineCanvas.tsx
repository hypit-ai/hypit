import { memo, useImperativeHandle, useLayoutEffect, useRef, type Ref, type RefObject } from "react";
import { useGpuContextRecoveryRevision } from "../shared/gpu-context-recovery.js";
import { usePreviewThemeRevision } from "../shared/preview-theme.js";
import { useNleClient } from "./api.js";
import type { PlayheadClock } from "./playhead-clock.js";
import type { TimelineCamera } from "./timeline-camera.js";
import {
  TimelineSurfaceController,
  type TimelineContextMenuRequest,
  type TimelineControllerCallbacks,
  type TimelineControllerModel,
} from "./timeline-controller.js";
import type { TimelineInteraction } from "./timeline-interaction.js";

export type TimelineCanvasHandle = {
  readonly resolveContextMenu: (event: Event) => TimelineContextMenuRequest | undefined;
};

type Props = {
  readonly ref?: Ref<TimelineCanvasHandle>;
  readonly camera: TimelineCamera;
  readonly clock: PlayheadClock;
  readonly interaction: TimelineInteraction;
  readonly model: TimelineControllerModel;
  readonly callbacks: TimelineControllerCallbacks;
  readonly headersViewportRef?: RefObject<HTMLDivElement | null>;
  readonly headersListRef?: RefObject<HTMLDivElement | null>;
  readonly emptyHint?: string;
  readonly emptyVisible?: boolean;
};

/**
 * Thin React mount bridge for the pure imperative single Canvas 2D timeline surface.
 * Zero DOM mirrors, zero layout polling, zero per-frame React state updates.
 */
export const TimelineCanvas = memo(function TimelineCanvas({
  ref,
  camera,
  clock,
  interaction,
  model,
  callbacks,
  headersViewportRef,
  headersListRef,
  emptyHint,
  emptyVisible,
}: Props) {
  const client = useNleClient();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<TimelineSurfaceController>(undefined);
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const latestModelRef = useRef(model);
  latestModelRef.current = model;
  const revision = usePreviewThemeRevision();
  const gpuRecoveryRev = useGpuContextRecoveryRevision();

  useImperativeHandle(ref, () => ({
    resolveContextMenu: (event: Event) => controllerRef.current?.resolveContextMenu(event),
  }), []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.closest<HTMLDivElement>(".nle-timeline-scroll");
    if (!canvas || !host) return;
    const stableCallbacks: TimelineControllerCallbacks = {
      onSeek: (...args) => callbacksRef.current.onSeek(...args),
      onSeekActiveChange: (...args) => callbacksRef.current.onSeekActiveChange(...args),
      onStopPlayback: () => callbacksRef.current.onStopPlayback(),
      onSelect: (...args) => callbacksRef.current.onSelect(...args),
      onSelectTransition: (...args) => callbacksRef.current.onSelectTransition(...args),
      onSelectCrossfade: (...args) => callbacksRef.current.onSelectCrossfade(...args),
      onMove: (...args) => callbacksRef.current.onMove(...args),
      onTrimGesture: (...args) => callbacksRef.current.onTrimGesture(...args),
      onRoll: (...args) => callbacksRef.current.onRoll(...args),
      onTransitionResize: (...args) => callbacksRef.current.onTransitionResize(...args),
      onCrossfadeResize: (...args) => callbacksRef.current.onCrossfadeResize(...args),
      onSplit: (...args) => callbacksRef.current.onSplit(...args),
      onTrackReorder: (...args) => callbacksRef.current.onTrackReorder(...args),
      onTrackReorderDom: (...args) => callbacksRef.current.onTrackReorderDom(...args),
      onEnterComposition: (...args) => callbacksRef.current.onEnterComposition(...args),
      onOpenContextMenu: (...args) => callbacksRef.current.onOpenContextMenu(...args),
      onFocusChange: (...args) => callbacksRef.current.onFocusChange(...args),
    };
    const controller = new TimelineSurfaceController(
      client,
      canvas,
      host,
      camera,
      clock,
      interaction,
      latestModelRef.current,
      stableCallbacks,
      headersViewportRef?.current ?? undefined,
      headersListRef?.current ?? undefined,
    );
    controllerRef.current = controller;
    return () => {
      controllerRef.current = undefined;
      controller.dispose();
    };
  }, [client, camera, clock, interaction, gpuRecoveryRev]);

  useLayoutEffect(() => {
    controllerRef.current?.sync(model);
  }, [model]);

  useLayoutEffect(() => {
    if (revision > 0) controllerRef.current?.updateTheme();
  }, [revision]);

  return (
    <div className="nle-timeline-layer">
      <div className="nle-timeline-viewport">
        <canvas key={gpuRecoveryRev} ref={canvasRef} aria-hidden="true" />
        {emptyHint !== undefined && (
          <div className={`nle-timeline-empty${emptyVisible ? " visible" : ""}`}>{emptyHint}</div>
        )}
      </div>
    </div>
  );
});
