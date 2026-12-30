import type { PictureFrameRequest, PictureRasterRequest } from "../types.js";
import type { PictureRenderSegmentJob } from "./index.js";

/** One contiguous, separately cacheable stretch of a Programme. */
export type PictureSegmentSpan = {
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly signature: string;
  readonly kind: "still" | "light" | "heavy";
  /** Consecutive sequential spans sharing this key continue one simulation. */
  readonly spanKey: string;
  readonly hasSequential: boolean;
};

/**
 * Group consecutive spans that have to be rendered in one pass. A simulation spanning several
 * segments would restart at every boundary if each segment were rendered on its own.
 */
export function groupPictureSegments<T extends PictureSegmentSpan>(segments: readonly T[]): readonly (readonly T[])[] {
  const groups: T[][] = [];
  for (const segment of segments) {
    const group = groups.at(-1);
    const previous = group?.at(-1);
    if (previous !== undefined && previous.hasSequential && segment.hasSequential
      && previous.spanKey === segment.spanKey && previous.endFrameExclusive === segment.startFrame) {
      group!.push(segment);
    } else {
      groups.push([segment]);
    }
  }
  return groups;
}

/** The one description of how a group of spans is rendered, shared by prerendering and delivery. */
export function pictureSegmentJob(
  group: readonly PictureSegmentSpan[],
  output: {
    readonly scope: string;
    readonly width: number;
    readonly height: number;
    readonly frameRate: PictureRenderSegmentJob["frameRate"];
    readonly quality: PictureRasterRequest["quality"];
    readonly bitrate?: number;
  },
  compileProgram: (frames: readonly number[], signal: AbortSignal) => Promise<PictureFrameRequest["program"]>,
): Omit<PictureRenderSegmentJob, "priority" | "order"> {
  const first = group[0]!;
  const startFrame = first.startFrame;
  const frameCount = group.at(-1)!.endFrameExclusive - startFrame;
  return {
    scope: output.scope,
    signature: first.signature,
    kind: group.length === 1 && first.kind === "still" ? "still" : "video",
    width: output.width,
    height: output.height,
    startFrame,
    frameCount,
    frameRate: { numerator: output.frameRate.numerator, denominator: output.frameRate.denominator },
    quality: output.quality,
    ...(output.bitrate === undefined ? {} : { bitrate: output.bitrate }),
    spanKey: first.spanKey,
    ...(group.length === 1 ? {} : {
      slices: group.map(({ signature, startFrame: start, endFrameExclusive }) => ({
        signature, startFrame: start, frameCount: endFrameExclusive - start,
      })),
    }),
    compileProgram: async signal => {
      signal.throwIfAborted();
      return await compileProgram(Array.from({ length: frameCount }, (_, index) => startFrame + index), signal);
    },
  };
}
