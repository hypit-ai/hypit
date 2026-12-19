import type { TemporalRange } from "@hypit/temporal";
import type { PictureAudioFormat } from "../video/index.js";
import type { AudioProgram, RenderedAudio } from "./types.js";

export type AudioMixdownMaterializeRequest = {
  readonly scope: string;
  readonly program: AudioProgram;
  readonly destination: string;
  readonly format?: PictureAudioFormat;
  readonly bitrateKbps?: number;
  readonly range?: TemporalRange;
  readonly signal?: AbortSignal;
};

export type AudioMixdownReadMode = "demand" | "prewarm" | "cache-only";

export type AudioMixdownReadOptions = {
  readonly signal?: AbortSignal;
  /**
   * Read scheduling policy (defaults to `"demand"` for active playback):
   * - `"demand"`: claim any matching idle stream so `cancelIdle()` will not abort active playback.
   * - `"prewarm"`: speculative paused prewarm — reuse or start a cancellable idle stream without marking it demanded.
   * - `"cache-only"`: return immediately if already cached on disk or running; otherwise return `undefined`.
   */
  readonly mode?: AudioMixdownReadMode;
  /**
   * When true (default false), a far-ahead `"demand"` seek slice that misses disk cache may also
   * start a cancellable full-timeline background `prewarm()`. Keep false when `idlePrerender` is off.
   */
  readonly allowBackgroundPrewarm?: boolean;
};

/**
 * Backend single-owner contract for content-addressed audio mixdown caching,
 * symmetric with `PictureRenderSegmentStore` for video segments.
 *
 * Implementations own signature hashing (over compiled `AudioProgram` IR + disk source stat +
 * version/FFmpeg fingerprint), single-stream progressive `f32le` master rendering, random-access
 * preview WAV slicing, lossless export materialization, and scope-level eviction.
 */
export interface AudioMixdownStore {
  /** Speculatively prewarm the progressive master mixdown in the background (cancellable via `cancelIdle`). */
  prewarm(scope: string, program: AudioProgram): void;
  /** Cancel background-only prewarm streams in `scope` that have no active playback or export demand. */
  cancelIdle(scope: string, keepSignature?: string): Promise<void>;
  /**
   * Read a bounded `[start, end)` preview chunk as a 16-bit PCM WAV buffer from the shared master mixdown.
   * Returns `undefined` when `options.mode` is `"cache-only"` (or `"prewarm"` while priority CPU work is active)
   * and no cached artifact or active stream is immediately available.
   */
  readWav16Slice(
    scope: string,
    program: AudioProgram,
    range: TemporalRange,
    options?: AudioMixdownReadOptions,
  ): Promise<Uint8Array | undefined>;
  /** Materialize a full or range-bounded audio delivery file by reusing the shared `f32le` master mixdown. */
  materializeAudioFile(request: AudioMixdownMaterializeRequest): Promise<RenderedAudio>;
  /** Abort active streams and remove all persisted mixdowns belonging to `scope`. */
  clearScope(scope: string): Promise<void>;
  /** Abort all active streams and release open file handles. */
  close(): Promise<void>;
}
