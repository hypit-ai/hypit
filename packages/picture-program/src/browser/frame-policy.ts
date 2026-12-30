import { PICTURE_MOTION_BLUR_SAMPLES } from "../gpu-compositor.js";
import type { PictureWorkerPresentOptions } from "../worker-protocol.js";
import type { CompositorPolicy } from "./compositor/types.js";

/** Preview canvases never exceed this, so a larger source only costs memory during playback. */
const REALTIME_MAX_VIDEO_EDGE = 1920;

/**
 * The one decision on how much work a frame gets. Playback has a deadline and spends less on motion
 * and source size. Paused frames, captures and exports pass no options and render in full.
 */
export function resolveFramePolicy(options: PictureWorkerPresentOptions | undefined): CompositorPolicy | null {
  const realtime = options?.policyMode === "realtime";
  const nodeOverrides = options?.nodeOverrides?.length ? options.nodeOverrides : undefined;
  if (!realtime && nodeOverrides === undefined && options?.draft !== true) return null;
  return {
    motionBlurSamplesCap: PICTURE_MOTION_BLUR_SAMPLES.draft,
    ...(nodeOverrides === undefined ? {} : { nodeOverrides }),
    ...(realtime ? { maxVideoEdge: REALTIME_MAX_VIDEO_EDGE, motionPerFrame: true, holdOnProvisional: true } : {}),
  };
}
