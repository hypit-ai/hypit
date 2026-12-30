import { join } from "node:path";
import type { PictureFrameSpan } from "@hypit/picture-program";
import {
  computeH264TargetBitrate,
  groupPictureSegments,
  pictureSegmentJob,
  type PictureRenderSegmentArtifact,
  type PictureRenderSegmentStore,
  type PictureSegmentSpan,
  type PictureVideoDeliveryPlan,
  type PictureVideoExecutionDetail,
} from "@hypit/picture-program/video";
import {
  colorimetryKey,
  type DeliveryPassthroughSegment,
  type DeliveryRenderedSegment,
} from "./execution-plan.js";
import { mergeExecutionTimings } from "./execution-timings.js";
import type { ContainerMuxer } from "./ports.js";
import type { PictureVisualExecutionTelemetry } from "./types.js";

/** Rounds of rendering before giving up on one encoding for the whole movie. */
const MAX_ENCODING_ROUNDS = 3;
const MAX_JOB_FRAMES = 600;
/** How often one export may lose its browser and continue. */
const MAX_RECOVERIES = 5;

export type RenderedDeliverySegments = {
  /** In timeline order, all encoded the same way, and pinned until `release`. */
  readonly artifacts: readonly PictureRenderSegmentArtifact[];
  readonly detail: PictureVisualExecutionTelemetry;
  readonly replacedSegments: number;
  release(): void;
};

/** Segments can only be joined without re-encoding when their streams share one configuration. */
function encodingKey(artifact: PictureRenderSegmentArtifact): string {
  return [artifact.encoder, artifact.codec, artifact.hardwareEncoder, colorimetryKey(artifact.colorimetry)].join("|");
}

/** Neighbouring stretches render back to back in one job, up to a length that is cheap to repeat after a failure. */
function joinNeighbours(groups: readonly (readonly PictureSegmentSpan[])[]): readonly (readonly PictureSegmentSpan[])[] {
  const joined: PictureSegmentSpan[][] = [];
  for (const group of groups) {
    const previous = joined.at(-1);
    if (previous !== undefined && previous.at(-1)!.endFrameExclusive === group[0]!.startFrame
      && group.at(-1)!.endFrameExclusive - previous[0]!.startFrame <= MAX_JOB_FRAMES) {
      previous.push(...group);
    } else {
      joined.push([...group]);
    }
  }
  return joined;
}

function mostFramesKey(artifacts: Iterable<PictureRenderSegmentArtifact>): string | undefined {
  const frames = new Map<string, number>();
  for (const artifact of artifacts) {
    const key = encodingKey(artifact);
    frames.set(key, (frames.get(key) ?? 0) + artifact.frameCount);
  }
  return [...frames].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/**
 * Bring every segment of a delivery into the segment store, rendering only what is missing. The store
 * renders and keeps them exactly like prerendered segments, so a cancelled export continues where it stopped.
 */
export async function renderDeliverySegments(input: {
  readonly segments: readonly DeliveryRenderedSegment[];
  readonly plan: PictureVideoDeliveryPlan;
  readonly scope: string;
  readonly store: PictureRenderSegmentStore;
  /** Reserve the GPU for this export. Called only when something has to be rendered. */
  readonly reserveGpu: () => Promise<{ readonly clientId?: string }>;
  /** Look a segment up again, after the browser came back. */
  readonly findStored: (span: PictureSegmentSpan) => Promise<PictureRenderSegmentArtifact | undefined>;
  /** Wait until a browser can continue after the one that rendered went away. Rejects with `error` when that was not the cause. */
  readonly recover: (error: unknown) => Promise<void>;
  readonly signal: AbortSignal;
  readonly onProgress: (progress: { readonly completedFrames: number; readonly totalFrames: number }) => void;
}): Promise<RenderedDeliverySegments> {
  const { plan, store, signal } = input;
  const { program, quality } = plan.visual;
  const { canvas, frameRate } = program;
  const output = {
    scope: input.scope,
    width: canvas.width,
    height: canvas.height,
    frameRate,
    quality,
    bitrate: computeH264TargetBitrate(quality, canvas.width, canvas.height, frameRate.numerator / frameRate.denominator),
  };
  const spans = input.segments.map(({ span }) => span);
  const framesOf = (span: PictureFrameSpan) => span.endFrameExclusive - span.startFrame;
  const totalFrames = spans.reduce((total, span) => total + framesOf(span), 0);
  const ready = new Map(input.segments.flatMap(({ span, artifact }) => artifact === undefined ? [] : [[span.signature, artifact] as const]));
  const cachedFrames = spans.reduce((total, span) => total + (ready.has(span.signature) ? framesOf(span) : 0), 0);
  const pins = [...ready.values()].map(artifact => store.pinArtifact(artifact));
  const release = () => { for (const unpin of pins.splice(0)) unpin(); };
  const details: PictureVideoExecutionDetail[] = [];
  let replacedSegments = 0;

  const render = async (missing: ReadonlySet<string>, replace: boolean, newestKey: { value?: string }) => {
    const groups = joinNeighbours(groupPictureSegments(spans).filter(group => group.some(({ signature }) => missing.has(signature))));
    let completed = totalFrames - groups.flat().reduce((total, span) => total + framesOf(span), 0);
    const { clientId } = await input.reserveGpu();
    for (const group of groups) {
      signal.throwIfAborted();
      const job = pictureSegmentJob(group, output, async () => program);
      const base = completed;
      const artifacts = await store.renderImmediate(job, {
        signal,
        replace,
        ...(clientId === undefined ? {} : { clientId }),
        onProgress: frames => input.onProgress({ completedFrames: Math.min(totalFrames, base + frames), totalFrames }),
        onRendered: detail => { details.push(detail); },
      });
      completed = base + job.frameCount;
      input.onProgress({ completedFrames: completed, totalFrames });
      for (const artifact of artifacts) {
        ready.set(artifact.signature, artifact);
        pins.push(store.pinArtifact(artifact));
        newestKey.value = encodingKey(artifact);
      }
    }
  };

  let recoveries = 0;
  /** Render, and after a page reload go on with what is still missing. */
  const renderAll = async (missing: ReadonlySet<string>, replace: boolean, newestKey: { value?: string }) => {
    const before = new Map(ready);
    let left = missing;
    while (left.size > 0) {
      try {
        await render(left, replace, newestKey);
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (recoveries >= MAX_RECOVERIES) throw error;
        recoveries += 1;
        await input.recover(error);
        signal.throwIfAborted();
        const next = new Set<string>();
        for (const span of spans) {
          const { signature } = span;
          if (!left.has(signature) || (ready.has(signature) && ready.get(signature) !== before.get(signature))) continue;
          const stored = replace ? undefined : await input.findStored(span);
          if (stored === undefined) {
            next.add(signature);
          } else {
            ready.set(signature, stored);
            pins.push(store.pinArtifact(stored));
            newestKey.value = encodingKey(stored);
          }
        }
        left = next;
      }
    }
  };

  try {
    input.onProgress({ completedFrames: cachedFrames, totalFrames });
    const newestKey: { value?: string } = {};
    let missing = new Set(spans.filter(({ signature }) => !ready.has(signature)).map(({ signature }) => signature));
    for (let round = 0; ; round += 1) {
      await renderAll(missing, round > 0, newestKey);
      // What this machine encodes now is the only configuration further segments can match.
      const wanted = newestKey.value ?? mostFramesKey(ready.values());
      missing = new Set([...ready.values()].filter(artifact => encodingKey(artifact) !== wanted).map(({ signature }) => signature));
      if (missing.size === 0) break;
      if (round + 1 >= MAX_ENCODING_ROUNDS) throw new Error("The browser encoded parts of this movie differently, so they cannot be joined.");
      replacedSegments += missing.size;
    }
    const artifacts = spans.map(({ signature }) => ready.get(signature)!);
    const { frames: _frames, ...last } = details.at(-1) ?? {
      frames: 0,
      capture: "webcodecs" as const,
      encoder: "webcodecs" as const,
      hardwareEncoder: artifacts[0]?.hardwareEncoder ?? false,
      ...(artifacts[0]?.codec === undefined ? {} : { codec: artifacts[0].codec }),
    };
    return {
      artifacts,
      detail: {
        ...last,
        timings: mergeExecutionTimings(
          details.map(({ frames, timings }) => ({ frames, ...(timings === undefined ? {} : { timings }) })),
          { cachedSegmentFrames: cachedFrames },
        ),
      },
      replacedSegments,
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

/** Copy untouched project Media into separate MP4 files, in timeline order. */
export async function extractPassthroughSegments(input: {
  readonly segments: readonly DeliveryPassthroughSegment[];
  readonly frameRate: PictureVideoDeliveryPlan["visual"]["program"]["frameRate"];
  readonly directory: string;
  readonly muxer: ContainerMuxer;
  readonly signal: AbortSignal;
}): Promise<readonly string[]> {
  const { segments } = input;
  const timeBase = segments[0]?.timeBaseKey;
  // Whole files that already share one clock need no copy of their own before joining.
  if (segments.length > 1 && timeBase !== undefined && segments.every(segment => segment.coversFullSource
    && segment.startAtOrigin && segment.streamIndex === 0 && segment.singleVideoStreamOnly === true && segment.timeBaseKey === timeBase)) {
    return segments.map(({ sourceAddress }) => sourceAddress);
  }
  return await Promise.all(segments.map(async (segment, index) => {
    const destination = join(input.directory, `copy-${index}.mp4`);
    await input.muxer.extractPassthroughSegment({
      segment, frameRate: input.frameRate, destination, faststart: segments.length === 1, signal: input.signal,
    });
    return destination;
  }));
}
