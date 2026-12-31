import type { Rational } from "@hypit/temporal/algebra";
import type { ByteRangeChunk } from "./byte-range-loader.js";
import type { WebCodecsParsedTrack, WebCodecsVideoSample } from "./isobmff-demuxer.js";

export type { WebCodecsParsedTrack, WebCodecsVideoSample };

export type WebCodecsDecodeMode = "sequential" | "scrub";

export type WebCodecsVideoPoolStats = {
  readonly decoderResets: number;
  readonly decoderMode: "hw" | "sw" | "mixed" | "none";
  readonly peakInFlightSurfaces: number;
  readonly activeDecoders: number;
  readonly l1Frames: number;
  readonly peakL1Frames: number;
};

export type WebCodecsPoolDiagnosticEvent = {
  readonly kind: "decoder-stall" | "decoder-reset" | "decoder-fallback-sw";
  readonly detail?: string;
  readonly data?: Readonly<Record<string, string | number | boolean>>;
};

export type DecoderLifecycle = "idle" | "configured" | "flushing" | "closed";

export type DecodedL1Entry = {
  readonly decodeIndex: number;
  readonly ptsUs: number;
  readonly frame: VideoFrame;
  readonly insertedSeq: number;
  lastAccessSeq: number;
};

export type FrameWaiter = {
  readonly targetDecodeIndex: number;
  readonly targetPtsUs: number;
  readonly toleranceUs: number;
  readonly resolve: (ownedFrame: VideoFrame) => void;
  readonly reject: (reason: unknown) => void;
};

export type InFlightSubscriber = {
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly resolve: (ownedFrame: VideoFrame) => void;
  readonly reject: (reason: unknown) => void;
};

export type InFlightDecode = {
  readonly key: string;
  readonly stream: DecoderStream;
  readonly controller: AbortController;
  readonly subscribers: Set<InFlightSubscriber>;
};

export type TrackCache = {
  readonly url: string;
  trackPromise: Promise<WebCodecsParsedTrack | null>;
  track: WebCodecsParsedTrack | null;
  unsupported: boolean;
  readonly rangeCache: ByteRangeChunk[];
  rangeCacheBytes: number;
  prefetchingRange: boolean;
  /** Consecutive hardware decoder stalls observed on this track (drives per-track `prefer-software` escalation). */
  hwStallCount: number;
  /** Single-flight deduplication for concurrent decodes of identical `(url, decodeIndex)`. */
  readonly inFlightDecodes: Map<string, InFlightDecode>;
};

export type DecoderStream = {
  key: string;
  readonly url: string;
  readonly trackCache: TrackCache;
  /** Stream-owned L1 decoded VideoFrame staging cache keyed by exact `decodeIndex`. */
  readonly l1Frames: Map<number, DecodedL1Entry>;
  /** Exact FIFO map from fed chunk `ptsUs` to queued `decodeIndex` values for unambiguous L1 keying on output. */
  readonly pendingDecodeByPts: Map<number, number[]>;
  decoder: VideoDecoder | null;
  decoderGen: number;
  /** Updates the bound closure generation when an idle, fully-drained decoder is safely reset in place. */
  onSafeReset: ((nextGen: number) => void) | null;
  /** Tombstone set by `releaseStream` / `releaseUrl` / `clear` so in-flight ops can never resurrect a detached stream. */
  released: boolean;
  configuredStsdIndex: number;
  lifecycle: DecoderLifecycle;
  streamStartIndex: number;
  lastFedDecodeIndex: number;
  needsKey: boolean;
  flushPromise: Promise<void> | null;
  decoderError: unknown;
  serial: Promise<void>;
  /** Active decode operations pinning this stream against LRU eviction. */
  activeOps: number;
  /** Monotonic sequence stamp of the most recent read or decode on this stream. */
  lastUsedSeq: number;
  /** Closed-loop AIMD in-flight surface window (L1 frames + decodeQueueSize). */
  windowSize: number;
  /** Frames strictly older than this PTS may be discarded in sequential mode. */
  minKeepPtsUs: number;
  /** Earliest PTS that may still be emitted or present without a decoder reset. */
  minRetainedPtsUs: number;
  /** Highest presentation timestamp already emitted by the current decoder instance. */
  maxEmittedPtsUs: number;
  /** EWMA of inter-output decode duration (ms) for adaptive stall detection. */
  ewmaDecodeMs: number;
  lastOutputAt: number;
  readonly waiters: Set<FrameWaiter>;
  readonly progressListeners: Set<() => void>;
};

export type WebCodecsVideoPoolDeps = {
  readonly waitForFrame: <T>(promise: Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly presentExternalFrame?: (source: CanvasImageSource, density: number) => boolean;
  /** Maximum concurrent hardware/software VideoDecoder instances inside this Worker. */
  readonly maxActiveDecoders?: number;
  /** When true (e.g. software WebGPU adapter such as WARP/SwiftShader), prefer software decoding first. */
  readonly preferSoftware?: () => boolean;
  /** Optional privacy-safe diagnostic callback for decoder stalls, sequential resets, and SW fallbacks. */
  readonly onDiagnostic?: (event: WebCodecsPoolDiagnosticEvent) => void;
};

export type WebCodecsResolvedSample = {
  readonly primaryDecodeIndex: number;
  readonly primaryPtsUs: number;
  /** Exact 0-based stream-local presentation time in seconds (`ptsTicks / timescale`). */
  readonly primaryPtsRat: Rational;
  /** Exact rational presentation duration to the next sample in seconds when available. */
  readonly frameDurationRat?: Rational;
  readonly secondaryDecodeIndex?: number;
  readonly secondaryPtsUs?: number;
  readonly blendAlpha?: number;
};

export type WebCodecsAcquiredFrame = {
  readonly frame: VideoFrame;
  readonly release: () => void;
};

export type WebCodecsReconstructionMode = "sided" | "nearest" | "frame-blend" | "optical-flow";

export type WebCodecsPrefetchTarget = {
  readonly targetTime: Rational;
  readonly side?: "before" | "after";
  readonly reconstruction?: WebCodecsReconstructionMode;
  readonly streamKey?: string;
  readonly mode?: WebCodecsDecodeMode;
  readonly signal?: AbortSignal;
};

export type WebCodecsVideoPool = {
  readonly supported: boolean;
  readonly maxActiveDecoders: number;
  setMaxActiveDecoders(limit: number): void;
  probe(url: string, signal?: AbortSignal): Promise<boolean>;
  /** Synchronous coded track dimensions when the container has already been parsed. */
  getTrackDimensions(url: string): { readonly width: number; readonly height: number } | null;
  /** Synchronous exact rational typical coded frame duration in seconds when parsed. */
  getTrackFrameDurationRat(url: string): Rational | null;
  prefetch(url: string, target?: WebCodecsPrefetchTarget): void;
  /** Identity of the decoder stream that a clip, or a cached segment without `streamKey`, uses. */
  streamKeyFor(url: string, streamKey?: string): string;
  /** Clips on screen or coming up. Preparing ahead never takes their decoders. */
  keepClipStreams(keys: Iterable<string>): void;
  cancelPrefetches(): void;
  /** Synchronous exact-rational sample index lookup when the track container has already been parsed. */
  resolveSampleAtTime(
    url: string,
    targetTime: Rational,
    side: "before" | "after",
    reconstruction: WebCodecsReconstructionMode,
  ): WebCodecsResolvedSample | null;
  decodeAtDecodeIndex(
    url: string,
    decodeIndex: number,
    signal?: AbortSignal,
    streamKey?: string,
    mode?: WebCodecsDecodeMode,
    retainBehindUs?: number,
  ): Promise<WebCodecsAcquiredFrame | null>;
  decodeAtIndex(
    url: string,
    presentIndex: number,
    signal?: AbortSignal,
    streamKey?: string,
    mode?: WebCodecsDecodeMode,
    retainBehindUs?: number,
  ): Promise<WebCodecsAcquiredFrame | null>;
  presentAtIndex(
    url: string,
    presentIndex: number,
    density: number,
    signal?: AbortSignal,
  ): Promise<boolean>;
  getStats(): WebCodecsVideoPoolStats;
  resetStats(): void;
  /** Close all active VideoDecoders and clear L1 frames (e.g. on GPU device loss) while preserving parsed tracks. */
  resetDecoders(): void;
  releaseStream(streamKey: string): void;
  releaseUrl(url: string): void;
  clear(): void;
};
