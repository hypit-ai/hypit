import { resolveFramePolicy } from "./frame-policy.js";
import type { VideoPackedAlpha } from "@hypit/media";
import {
  addRational,
  compareRational,
  multiplyRational,
  rational,
  rationalToNumber,
  subtractRational,
  type Rational,
} from "@hypit/temporal/algebra";
import type {
  PictureProgramState,
  PictureProgramVideoSourceOverride,
  PictureProgramVideoSourceState,
} from "../program.js";
import type {
  FrameTemporalFootprint,
  ShutterHost,
  VideoTemporalQuery,
} from "../temporal-footprint.js";
import { isFrameInUsage, nextFrameInUsage } from "../time-map.js";
import type { PictureWorkerPresentOptions } from "../worker-protocol.js";
import { computeMipLevelCount, estimateTextureBytes } from "./compositor/gpu-ledger.js";
import type { PictureCompositor, RuntimeVideoEntry, VideoSourceLike } from "./compositor/index.js";
import { videoSlotKey, type PlanarYuvFrame, type VideoFrameSlot } from "./compositor/types.js";
import { maybeExtractPlanarYuvFrame } from "./png16-decoder.js";
import type { TimeMapEvaluator } from "./time-map-eval.js";
import type { WebCodecsDecodeMode, WebCodecsVideoPool } from "./webcodecs-video-pool.js";

export type WorkerVideoEntry = RuntimeVideoEntry;

export type AcquiredVideoSample = {
  readonly entry: WorkerVideoEntry;
  readonly slot: VideoFrameSlot;
  readonly renditionUrl: string;
  readonly primaryDecodeIndex?: number;
  readonly secondaryDecodeIndex?: number;
  readonly subframeVarying: boolean;
  readonly needsL2: boolean;
  readonly release: () => void;
};

export type EffectiveVideoRendition = {
  readonly url: string;
  readonly interpretation: PictureProgramVideoSourceState["interpretation"];
  readonly packedAlpha: VideoPackedAlpha | undefined;
  readonly maxEdge?: number | undefined;
};

type DecodedPart = {
  readonly source: VideoSourceLike | null;
  readonly planarYuv?: PlanarYuvFrame | null;
  readonly gpuCacheKey: string | null;
  readonly decodeIndex: number;
  readonly release: () => void;
};

type PlannedVideoQuery = {
  readonly progFrameKey: string;
  readonly progFrame: number;
  readonly shutterHostKey: string | null;
  readonly outputLinear: boolean;
  readonly insideShutter: boolean;
  readonly primaryDecodeIndex: number;
  readonly primaryPtsUs: number;
  readonly secondaryDecodeIndex?: number;
  readonly secondaryPtsUs?: number;
  readonly blendAlpha: number;
};

export function videoL2CacheKey(
  url: string,
  decodeIndex: number,
  rendition: {
    readonly interpretation: PictureProgramVideoSourceState["interpretation"];
    readonly packedAlpha: VideoPackedAlpha | undefined;
    readonly maxEdge?: number | undefined;
  },
  outputLinear: boolean,
): string {
  const interp = rendition.interpretation;
  const pic = interp?.picture;
  const sar = interp?.sampleAspectRatio;
  return `${url}\u0000${decodeIndex}\u0000${outputLinear ? "1" : "0"}\u0000${rendition.packedAlpha ?? ""}\u0000${rendition.maxEdge ?? ""}\u0000${interp?.rotationDegrees ?? 0}\u0000${sar ? `${sar.numerator}/${sar.denominator}` : "1/1"}\u0000${pic ? `${pic.colorPrimaries}:${pic.colorTransfer}:${pic.colorMatrix}:${pic.colorRange}:${pic.bitDepth}:${pic.alphaMode}` : ""}`;
}

export function isHighPrecisionOrHdrRendition(rendition: {
  readonly interpretation: PictureProgramVideoSourceState["interpretation"];
}): boolean {
  const pic = rendition.interpretation?.picture;
  if (!pic) return false;
  return pic.bitDepth > 8 || pic.colorTransfer === "smpte2084" || pic.colorTransfer === "arib-std-b67";
}

export function releaseVideoBatch(batch: { readonly values: readonly AcquiredVideoSample[] } | undefined): void {
  if (!batch) return;
  for (const value of batch.values) {
    if (value) {
      const subKey = videoSlotKey(value.slot.progFrameKey, value.slot.outputLinear, value.slot.shutterHostKey);
      if (value.entry.resolvedSlots && value.entry.resolvedSlots.get(subKey) === value.slot) {
        value.entry.resolvedSlots.delete(subKey);
      }
      try { value.release(); } catch {}
    }
  }
}

export type WorkerVideoPlannerDeps = {
  readonly getState: () => PictureProgramState;
  readonly getVideos: () => readonly WorkerVideoEntry[];
  readonly getVideosById: () => ReadonlyMap<string, WorkerVideoEntry>;
  readonly getCompositor: () => PictureCompositor | undefined;
  readonly getVideoPool: () => WebCodecsVideoPool;
  readonly timeEval: TimeMapEvaluator;
  readonly resolveRuntimeUrl: (rawUrl: string) => string;
  readonly collectFrameFootprint: (frame: number, options?: PictureWorkerPresentOptions) => FrameTemporalFootprint;
};

export type WorkerVideoPlanner = {
  effectiveVideoRendition(entry: WorkerVideoEntry, options?: PictureWorkerPresentOptions): EffectiveVideoRendition;
  evalVideoAtDiscreteFrame(
    entry: WorkerVideoEntry,
    frame: number,
  ): { readonly pos: Rational; readonly sec: number; readonly side: "before" | "after" } | null;
  isTrajectoryDiscontinuity(entry: WorkerVideoEntry, fromFrame: number, toFrame: number): boolean;
  isReverseVideoFrame(entry: WorkerVideoEntry, frame: number): boolean;
  countActiveVideoUrls(
    queriesBySource: ReadonlyMap<string, readonly VideoTemporalQuery[]>,
    options?: PictureWorkerPresentOptions,
  ): Map<string, number>;
  prepareVideoSourceForQueries(
    entry: WorkerVideoEntry,
    queries: readonly VideoTemporalQuery[],
    frame: number,
    mode: WebCodecsDecodeMode,
    options: PictureWorkerPresentOptions | undefined,
    signal: AbortSignal,
    l2Options: {
      readonly allowL2Read: boolean;
      readonly allowL2Bake: boolean;
      readonly isInteractiveOverride: boolean;
      readonly sharedUrlCount: number;
    },
  ): Promise<AcquiredVideoSample[]>;
  promoteBatchToL2(values: AcquiredVideoSample[]): void;
  applyVideoBatch(values: readonly AcquiredVideoSample[]): void;
  warmVideoDecoders(
    frame: number,
    horizon: number,
    options?: PictureWorkerPresentOptions,
    includeCurrent?: boolean,
  ): void;
};

export function createWorkerVideoPlanner(deps: WorkerVideoPlannerDeps): WorkerVideoPlanner {
  function effectiveVideoRendition(entry: WorkerVideoEntry, options?: PictureWorkerPresentOptions): EffectiveVideoRendition {
    const override: PictureProgramVideoSourceOverride | undefined = options?.sourceRenditions?.[entry.id];
    const rawUrl = override?.url || entry.url;
    const baseResolved = rawUrl ? deps.resolveRuntimeUrl(rawUrl) : "";
    const streamIndex = override?.streamIndex ?? (override !== undefined ? 0 : entry.streamIndex);
    return {
      url: baseResolved && streamIndex > 0 ? `${baseResolved}#hypit-stream=${streamIndex}` : baseResolved,
      interpretation: override?.interpretation || entry.interpretation,
      packedAlpha: override !== undefined ? override.packedAlpha : entry.packedAlpha,
      maxEdge: resolveFramePolicy(options)?.maxVideoEdge,
    };
  }

  function evalVideoAtDiscreteFrame(
    entry: WorkerVideoEntry,
    frame: number,
  ): { readonly pos: Rational; readonly sec: number; readonly side: "before" | "after" } | null {
    const state = deps.getState();
    if (frame < 0 || frame >= state.frameCount || !isFrameInUsage(entry.usage, frame)) return null;
    const res = deps.timeEval.evalTimeMapAtProgrammeFrameRat(entry.sourceTime, rational(BigInt(frame)));
    if (res === null) return null;
    return { pos: res.pos, sec: rationalToNumber(res.pos), side: res.side };
  }

  function findAdjacentDistinctFrame(
    entry: WorkerVideoEntry,
    startFrame: number,
    step: -1 | 1,
    originPos: Rational,
  ): { readonly frame: number; readonly pos: Rational } | null {
    const maxScan = 128;
    for (let i = 1; i <= maxScan; i++) {
      const f = startFrame + step * i;
      const sample = evalVideoAtDiscreteFrame(entry, f);
      if (sample === null) break;
      if (compareRational(sample.pos, originPos) !== 0) {
        return { frame: f, pos: sample.pos };
      }
    }
    return null;
  }

  /**
   * Symmetric local sign-continuity detector for loop wraps and seek discontinuities
   * (zero hardcoded time-jump thresholds):
   * - A step with direction `d ∈ {-1, +1}` whose next distinct motion flips back to `-d`
   *   (forward loop wrap `+ , - , +`, or reverse loop wrap `- , + , -`), or at span end
   *   whose prior distinct motion was `-d`, is a discontinuity (`true`).
   * - Continuous forward (`+ , +`), continuous reverse (`- , -`), and ping-pong turnarounds
   *   (`+ , - , -` / `- , + , +`) return `false`.
   */
  function isTrajectoryDiscontinuity(
    entry: WorkerVideoEntry,
    fromFrame: number,
    toFrame: number,
  ): boolean {
    const fromSample = evalVideoAtDiscreteFrame(entry, fromFrame);
    const toSample = evalVideoAtDiscreteFrame(entry, toFrame);
    if (fromSample === null || toSample === null) return false;
    const stepDir = compareRational(toSample.pos, fromSample.pos);
    if (stepDir === 0) return false;
    const after = findAdjacentDistinctFrame(entry, toFrame, 1, toSample.pos);
    if (after !== null) {
      const afterDir = compareRational(after.pos, toSample.pos);
      if (afterDir !== 0) return afterDir === -stepDir;
    }
    const before = findAdjacentDistinctFrame(entry, fromFrame, -1, fromSample.pos);
    if (before !== null) {
      const beforeDir = compareRational(fromSample.pos, before.pos);
      if (beforeDir !== 0) return beforeDir === -stepDir;
    }
    return false;
  }

  function isReverseVideoFrame(entry: WorkerVideoEntry, frame: number): boolean {
    const cur = evalVideoAtDiscreteFrame(entry, frame);
    if (cur === null) return false;
    const next = findAdjacentDistinctFrame(entry, frame, 1, cur.pos);
    if (next !== null) {
      if (compareRational(next.pos, cur.pos) > 0) return false;
      return !isTrajectoryDiscontinuity(entry, frame, next.frame);
    }
    const prev = findAdjacentDistinctFrame(entry, frame, -1, cur.pos);
    if (prev !== null && compareRational(prev.pos, cur.pos) > 0) {
      return !isTrajectoryDiscontinuity(entry, prev.frame, frame);
    }
    return false;
  }

  /**
   * NF-1 single-track flat VideoFrameDepot: resolves every active `(instant, outputLinear)`
   * query for `entry` from `collectFrameTemporalFootprint`, applies exact Voronoi shutter centering
   * isolated by `shutterHostKey`, deduplicates `(decodeIndex, outputLinear)`, performs ascending-PTS /
   * reverse block-window L2 decoding, and returns ref-counted `AcquiredVideoSample` slots with
   * deterministic `contentToken`s.
   */
  async function prepareVideoSourceForQueries(
    entry: WorkerVideoEntry,
    queries: readonly VideoTemporalQuery[],
    frame: number,
    mode: WebCodecsDecodeMode,
    options: PictureWorkerPresentOptions | undefined,
    signal: AbortSignal,
    l2Options: {
      readonly allowL2Read: boolean;
      readonly allowL2Bake: boolean;
      readonly isInteractiveOverride: boolean;
      readonly sharedUrlCount: number;
    },
  ): Promise<AcquiredVideoSample[]> {
    signal.throwIfAborted();
    if (queries.length === 0) return [];
    const state = deps.getState();
    const videoPool = deps.getVideoPool();
    const rendition = effectiveVideoRendition(entry, options);
    if (!videoPool.supported || !rendition.url) {
      throw new Error("WebCodecs VideoDecoder is unavailable for video source " + entry.id + ".");
    }
    if (videoPool.getTrackFrameDurationRat(rendition.url) === null) {
      const ok = await videoPool.probe(rendition.url, signal);
      signal.throwIfAborted();
      if (!ok) {
        throw new Error("WebCodecs decoder cannot decode video source " + entry.id + " (" + rendition.url + ").");
      }
    }

    const reconstruction = entry.reconstruction ?? "sided";
    const isPairedRecon = reconstruction === "frame-blend" || reconstruction === "optical-flow";
    const ZERO_RAT = rational(0n, 1n);
    const HALF_RAT = rational(1n, 2n);
    const clampNonNegRat = (r: Rational): Rational => (compareRational(r, ZERO_RAT) < 0 ? ZERO_RAT : r);
    const defaultFrameDurRat = videoPool.getTrackFrameDurationRat(rendition.url)
      ?? (entry.sourceFrameRate
        ? rational(BigInt(entry.sourceFrameRate.denominator), BigInt(Math.max(1, entry.sourceFrameRate.numerator)))
        : rational(BigInt(state.frameRate.denominator), BigInt(Math.max(1, state.frameRate.numerator))));

    type HostResolution = {
      readonly baseRat: Rational;
      readonly resolved: NonNullable<ReturnType<WebCodecsVideoPool["resolveSampleAtTime"]>>;
      readonly centerRat: Rational;
    };
    const hostCache = new Map<string, HostResolution | null>();

    const resolveHost = (shutterHost: ShutterHost): HostResolution | null => {
      const key = shutterHost.key;
      if (hostCache.has(key)) return hostCache.get(key)!;
      const hostRes = deps.timeEval.evalTimeMapAtProgrammeFrameRat(entry.sourceTime, shutterHost.progFrameRat);
      if (hostRes === null) {
        hostCache.set(key, null);
        return null;
      }
      const baseRat = hostRes.pos;
      const resolved = videoPool.resolveSampleAtTime(rendition.url, clampNonNegRat(baseRat), hostRes.side, reconstruction);
      if (resolved === null) {
        hostCache.set(key, null);
        return null;
      }
      const frameDurRat = resolved.frameDurationRat ?? defaultFrameDurRat;
      const centerRat = reconstruction === "nearest"
        ? resolved.primaryPtsRat
        : addRational(resolved.primaryPtsRat, multiplyRational(HALF_RAT, frameDurRat));
      const val: HostResolution = { baseRat, resolved, centerRat };
      hostCache.set(key, val);
      return val;
    };

    const resolveQuery = (q: VideoTemporalQuery): {
      readonly planned: PlannedVideoQuery;
      readonly variesFromHost: boolean;
    } | null => {
      let targetRat: Rational;
      let side: "before" | "after";
      let hostInfo: HostResolution | null = null;
      const shutterHost = q.instant.shutterHost;
      if (shutterHost !== undefined) {
        hostInfo = resolveHost(shutterHost);
        if (hostInfo === null) return null;
        const subRes = deps.timeEval.evalTimeMapAtProgrammeFrameRat(
          entry.sourceTime,
          q.instant.progFrameRat,
          shutterHost.progFrameRat,
        );
        if (subRes === null) return null;
        side = subRes.side;
        // Continuous reconstructions evaluate exact trajectory; discrete reconstructions center the
        // shutter on the host coded frame's exact rational Voronoi midpoint so 1x playback (including
        // 24->30fps, reverse, and freeze frames) never ghosts across adjacent frames.
        targetRat = isPairedRecon
          ? clampNonNegRat(subRes.pos)
          : clampNonNegRat(addRational(hostInfo.centerRat, subtractRational(subRes.pos, hostInfo.baseRat)));
      } else {
        const subRes = deps.timeEval.evalTimeMapAtProgrammeFrameRat(entry.sourceTime, q.instant.progFrameRat);
        if (subRes === null) return null;
        targetRat = clampNonNegRat(subRes.pos);
        side = subRes.side;
      }
      const resolved = videoPool.resolveSampleAtTime(rendition.url, targetRat, side, reconstruction);
      if (resolved === null) return null;
      const blendAlpha = resolved.blendAlpha ?? 0;
      let variesFromHost = false;
      if (shutterHost !== undefined && hostInfo !== null) {
        const hostAlpha = hostInfo.resolved.blendAlpha ?? 0;
        if (
          resolved.primaryDecodeIndex !== hostInfo.resolved.primaryDecodeIndex
          || resolved.secondaryDecodeIndex !== hostInfo.resolved.secondaryDecodeIndex
          || Math.abs(blendAlpha - hostAlpha) > 1e-3
        ) {
          variesFromHost = true;
        }
      }
      return {
        planned: {
          progFrameKey: q.instant.key,
          progFrame: q.instant.progFrame,
          shutterHostKey: shutterHost?.key ?? null,
          outputLinear: q.outputLinear,
          insideShutter: shutterHost !== undefined,
          primaryDecodeIndex: resolved.primaryDecodeIndex,
          primaryPtsUs: resolved.primaryPtsUs,
          ...(resolved.secondaryDecodeIndex === undefined ? {} : {
            secondaryDecodeIndex: resolved.secondaryDecodeIndex,
            secondaryPtsUs: resolved.secondaryPtsUs,
          }),
          blendAlpha,
        },
        variesFromHost,
      };
    };

    const plannedBySlot = new Map<string, PlannedVideoQuery>();
    let anyShutterVariation = false;
    let hasNonShutterTemporal = false;
    let hasShutterQueries = false;
    const rootFrameKey = `${frame}/1`;
    for (const q of queries) {
      if (q.instant.shutterHost !== undefined) hasShutterQueries = true;
      else if (q.instant.key !== rootFrameKey) hasNonShutterTemporal = true;
      const out = resolveQuery(q);
      if (out === null) continue;
      if (out.variesFromHost) anyShutterVariation = true;
      const slotK = videoSlotKey(out.planned.progFrameKey, out.planned.outputLinear, out.planned.shutterHostKey);
      plannedBySlot.set(slotK, out.planned);
    }
    const planned = [...plannedBySlot.values()];
    if (planned.length === 0) return [];

    // Collect every unique `(decodeIndex, outputLinear)` requirement and unique `decodeIndex`.
    type DecodeRequirement = {
      readonly decodeIndex: number;
      readonly ptsUs: number;
      readonly colorSpaces: Set<boolean>;
    };
    const reqByDecodeIndex = new Map<number, DecodeRequirement>();
    const colorSpacesUsed = new Set<boolean>();
    const addReq = (idx: number, ptsUs: number, outputLinear: boolean): void => {
      colorSpacesUsed.add(outputLinear);
      let req = reqByDecodeIndex.get(idx);
      if (!req) {
        req = { decodeIndex: idx, ptsUs, colorSpaces: new Set<boolean>() };
        reqByDecodeIndex.set(idx, req);
      }
      req.colorSpaces.add(outputLinear);
    };
    for (const p of planned) {
      addReq(p.primaryDecodeIndex, p.primaryPtsUs, p.outputLinear);
      if (p.secondaryDecodeIndex !== undefined && p.secondaryPtsUs !== undefined && p.blendAlpha > 1e-4) {
        addReq(p.secondaryDecodeIndex, p.secondaryPtsUs, p.outputLinear);
      }
    }

    const isReverse = isReverseVideoFrame(entry, frame);
    let uniqueColorPairs = 0;
    for (const req of reqByDecodeIndex.values()) uniqueColorPairs += req.colorSpaces.size;
    const needsL2 = (
      mode === "scrub"
      || l2Options.isInteractiveOverride
      || isReverse
      || uniqueColorPairs > 1
      || hasNonShutterTemporal
      || isPairedRecon
      || rendition.packedAlpha === "vertical-stack"
      || l2Options.sharedUrlCount > 1
      || isHighPrecisionOrHdrRendition(rendition)
    );
    const comp = needsL2 && (l2Options.allowL2Read || l2Options.allowL2Bake) ? deps.getCompositor() : null;
    const canReadL2 = Boolean(needsL2 && l2Options.allowL2Read && comp && comp.isAlive());
    const canBakeL2 = Boolean(needsL2 && l2Options.allowL2Bake && comp && comp.isAlive());

    const partKey = (decodeIndex: number, outputLinear: boolean): string => `${decodeIndex}|${outputLinear ? 1 : 0}`;
    const resolvedParts = new Map<string, { readonly part: DecodedPart; refs: number }>();

    const cleanupParts = (): void => {
      for (const rec of resolvedParts.values()) {
        try { rec.part.release(); } catch {}
      }
      resolvedParts.clear();
    };

    try {
      // Phase 1: Check L2 cache for every required `(decodeIndex, outputLinear)`.
      const uncachedByDecodeIndex = new Map<number, { readonly ptsUs: number; readonly colorSpaces: Set<boolean> }>();
      for (const req of reqByDecodeIndex.values()) {
        for (const outputLinear of req.colorSpaces) {
          if (canReadL2) {
            const key = videoL2CacheKey(rendition.url, req.decodeIndex, rendition, outputLinear);
            const hit = comp!.acquireCachedVideoFrame(key);
            if (hit !== null) {
              resolvedParts.set(partKey(req.decodeIndex, outputLinear), {
                part: { source: null, gpuCacheKey: hit.key, decodeIndex: req.decodeIndex, release: hit.release },
                refs: 0,
              });
              continue;
            }
          }
          let miss = uncachedByDecodeIndex.get(req.decodeIndex);
          if (!miss) {
            miss = { ptsUs: req.ptsUs, colorSpaces: new Set<boolean>() };
            uncachedByDecodeIndex.set(req.decodeIndex, miss);
          }
          miss.colorSpaces.add(outputLinear);
        }
      }

      // Phase 2: Decode remaining uncached frames (reverse block-window L2 prefill or contiguous ascending-PTS decode).
      if (uncachedByDecodeIndex.size > 0) {
        const budget = state.document.compositor?.videoTemporalBudgets?.[entry.id];
        let didReversePrefill = false;

        if (isReverse && canBakeL2) {
          const dims = videoPool.getTrackDimensions(rendition.url);
          const srcW = dims ? dims.width : state.canvas.width;
          const srcH = dims ? dims.height : state.canvas.height;
          const srcPixels = srcW * srcH;
          const anyLinear = colorSpacesUsed.has(true);
          const baseMaxBlock = srcPixels > 2560 * 1440 ? (anyLinear ? 3 : 6) : (anyLinear ? 8 : 16);
          const comp = deps.getCompositor();
          const isConstrained = comp?.getGpuInfo().constrainedGpu === true;
          const ceilingBlock = isConstrained ? Math.max(2, Math.floor(baseMaxBlock / 2)) : baseMaxBlock;
          const ledgerStats = comp?.getLedgerStats?.();
          let maxBlock = ceilingBlock;
          if (ledgerStats !== undefined) {
            const perFrameBytes = estimateTextureBytes(
              srcW,
              srcH,
              anyLinear ? "rgba16float" : "rgba8unorm",
              computeMipLevelCount(srcW, srcH),
            );
            const prefillBudgetBytes = ledgerStats.availableBytes * 0.5;
            const dynamicMax = Math.floor(prefillBudgetBytes / Math.max(1, perFrameBytes));
            maxBlock = Math.max(2, Math.min(ceilingBlock, dynamicMax));
          }
          const blockByDecodeIndex = new Map<number, { ptsUs: number; maxDelta: number; colorSpaces: Set<boolean> }>();
          for (const [idx, miss] of uncachedByDecodeIndex) {
            blockByDecodeIndex.set(idx, { ptsUs: miss.ptsUs, maxDelta: 0, colorSpaces: new Set(miss.colorSpaces) });
          }
          let prevF = frame;
          const curDiscrete = evalVideoAtDiscreteFrame(entry, frame);
          let prevPos = curDiscrete ? curDiscrete.pos : rational(0n);
          const expandFutureTemporal = hasShutterQueries || hasNonShutterTemporal;
          for (let f = frame + 1; f < state.frameCount && blockByDecodeIndex.size < maxBlock; f++) {
            const s = evalVideoAtDiscreteFrame(entry, f);
            if (s === null) break;
            if (compareRational(s.pos, prevPos) > 0 || isTrajectoryDiscontinuity(entry, prevF, f)) break;
            prevF = f;
            prevPos = s.pos;
            const delta = f - frame;
            const addFutureIndex = (idx: number, ptsUs: number, linear: boolean): boolean => {
              const existing = blockByDecodeIndex.get(idx);
              if (existing !== undefined) {
                if (delta > existing.maxDelta) existing.maxDelta = delta;
                existing.colorSpaces.add(linear);
                return true;
              }
              if (blockByDecodeIndex.size >= maxBlock) return false;
              blockByDecodeIndex.set(idx, { ptsUs, maxDelta: delta, colorSpaces: new Set([linear]) });
              return true;
            };
            if (expandFutureTemporal) {
              const futureQueries = deps.collectFrameFootprint(f, options).videosBySource.get(entry.id);
              if (futureQueries && futureQueries.length > 0) {
                let full = false;
                for (const fq of futureQueries) {
                  const res = resolveQuery(fq);
                  if (res === null) continue;
                  if (!addFutureIndex(res.planned.primaryDecodeIndex, res.planned.primaryPtsUs, fq.outputLinear)) {
                    full = true;
                    break;
                  }
                  if (res.planned.secondaryDecodeIndex !== undefined && res.planned.secondaryPtsUs !== undefined && res.planned.blendAlpha > 1e-4) {
                    if (!addFutureIndex(res.planned.secondaryDecodeIndex, res.planned.secondaryPtsUs, fq.outputLinear)) {
                      full = true;
                      break;
                    }
                  }
                }
                if (full) break;
                continue;
              }
            }
            const res = videoPool.resolveSampleAtTime(rendition.url, clampNonNegRat(s.pos), s.side, reconstruction);
            if (res === null) break;
            let full = false;
            for (const linear of colorSpacesUsed) {
              if (!addFutureIndex(res.primaryDecodeIndex, res.primaryPtsUs, linear)) {
                full = true;
                break;
              }
              if (res.secondaryDecodeIndex !== undefined && res.secondaryPtsUs !== undefined) {
                addFutureIndex(res.secondaryDecodeIndex, res.secondaryPtsUs, linear);
              }
            }
            if (full) break;
          }

          if (blockByDecodeIndex.size > uncachedByDecodeIndex.size || blockByDecodeIndex.size > 1) {
            const sortedBlock = [...blockByDecodeIndex.entries()].sort((a, b) => a[1].ptsUs - b[1].ptsUs);
            try {
              for (const [idx, info] of sortedBlock) {
                signal.throwIfAborted();
                const neededNow = uncachedByDecodeIndex.get(idx);
                const toBake: boolean[] = [];
                for (const linear of info.colorSpaces) {
                  const k = videoL2CacheKey(rendition.url, idx, rendition, linear);
                  const existing = comp!.acquireCachedVideoFrame(k);
                  if (existing !== null) {
                    if (neededNow?.colorSpaces.has(linear)) {
                      resolvedParts.set(partKey(idx, linear), {
                        part: { source: null, gpuCacheKey: existing.key, decodeIndex: idx, release: existing.release },
                        refs: 0,
                      });
                    } else {
                      existing.release();
                    }
                  } else {
                    toBake.push(linear);
                  }
                }
                if (toBake.length === 0) continue;
                const acq = await videoPool.decodeAtDecodeIndex(rendition.url, idx, signal, entry.id, "sequential", 0);
                if (acq === null) continue;
                let planarYuv: PlanarYuvFrame | null = null;
                let rawRefCount = 0;
                const retainRaw = (): (() => void) => {
                  rawRefCount += 1;
                  let released = false;
                  return () => {
                    if (released) return;
                    released = true;
                    rawRefCount -= 1;
                    if (rawRefCount <= 0) acq.release();
                  };
                };
                let planarRefs = 0;
                const retainPlanar = (): (() => void) => {
                  planarRefs += 1;
                  let released = false;
                  return () => {
                    if (released) return;
                    released = true;
                    planarRefs -= 1;
                    if (planarRefs <= 0) planarYuv?.release?.();
                  };
                };
                let bakedAnyInBatch = false;
                try {
                  planarYuv = await maybeExtractPlanarYuvFrame(acq.frame, rendition.interpretation);
                  for (const linear of toBake) {
                    const k = videoL2CacheKey(rendition.url, idx, rendition, linear);
                    const isCurrentNeed = Boolean(neededNow?.colorSpaces.has(linear));
                    const baked = comp!.isAlive()
                      ? comp!.bakeVideoFrameToCache({
                          key: k,
                          url: rendition.url,
                          source: planarYuv ? null : acq.frame,
                          ...(planarYuv ? { planarYuv } : {}),
                          interpretation: rendition.interpretation,
                          packedAlpha: rendition.packedAlpha,
                          maxEdge: rendition.maxEdge,
                          outputLinear: linear,
                          ...(info.maxDelta > 0 ? { retainFrames: info.maxDelta + 1 } : {}),
                          deferFlush: true,
                        })
                      : null;
                    if (baked !== null) {
                      bakedAnyInBatch = true;
                      if (isCurrentNeed) {
                        resolvedParts.set(partKey(idx, linear), {
                          part: { source: null, gpuCacheKey: baked.key, decodeIndex: idx, release: baked.release },
                          refs: 0,
                        });
                      } else {
                        baked.release();
                      }
                    } else if (isCurrentNeed) {
                      resolvedParts.set(partKey(idx, linear), {
                        part: planarYuv
                          ? { source: null, planarYuv, gpuCacheKey: null, decodeIndex: idx, release: retainPlanar() }
                          : { source: acq.frame, gpuCacheKey: null, decodeIndex: idx, release: retainRaw() },
                        refs: 0,
                      });
                    }
                  }
                } finally {
                  if (bakedAnyInBatch && comp!.isAlive()) {
                    try { comp!.flushPendingWork(); } catch {}
                  }
                  if (planarRefs === 0) planarYuv?.release?.();
                  if (rawRefCount === 0) acq.release();
                }
              }
              didReversePrefill = true;
            } catch (err) {
              if (err && typeof err === "object" && (err as { code?: string }).code === "GPU_DEVICE_LOST") throw err;
              if (signal.aborted) throw err;
              didReversePrefill = false;
            }
          }
        }

        if (!didReversePrefill) {
          // Partition timeline-ordered samples at any loop-wrap discontinuity so each contiguous
          // segment decodes in ascending PTS order (pre-wrap tail first while hot in L1/L2, then
          // post-wrap head with one clean reset), and size `retainBehindUs` per contiguous segment.
          const timelinePlanned = [...planned].sort((a, b) => a.progFrame - b.progFrame);
          const orderedDecodeIndices: number[] = [];
          const addedOrder = new Set<number>();
          let maxSegmentSpanUs = 0;
          let segStart = 0;
          for (let i = 1; i <= timelinePlanned.length; i++) {
            let isWrap = false;
            if (i < timelinePlanned.length) {
              const prevP = timelinePlanned[i - 1]!;
              const currP = timelinePlanned[i]!;
              const stepDir = currP.primaryPtsUs > prevP.primaryPtsUs + 1 ? 1 : currP.primaryPtsUs < prevP.primaryPtsUs - 1 ? -1 : 0;
              if (stepDir !== 0) {
                const nextP = timelinePlanned[i + 1];
                const beforeP = timelinePlanned[i - 2];
                if (nextP) {
                  const afterDir = nextP.primaryPtsUs > currP.primaryPtsUs + 1 ? 1 : nextP.primaryPtsUs < currP.primaryPtsUs - 1 ? -1 : 0;
                  if (afterDir !== 0 && afterDir === -stepDir) isWrap = true;
                } else if (beforeP) {
                  const beforeDir = prevP.primaryPtsUs > beforeP.primaryPtsUs + 1 ? 1 : prevP.primaryPtsUs < beforeP.primaryPtsUs - 1 ? -1 : 0;
                  if (beforeDir !== 0 && beforeDir === -stepDir) isWrap = true;
                }
              }
            }
            if (i === timelinePlanned.length || isWrap) {
              const segIndices = new Map<number, number>();
              let segMinPts = Number.POSITIVE_INFINITY;
              let segMaxPts = Number.NEGATIVE_INFINITY;
              for (let j = segStart; j < i; j++) {
                const p = timelinePlanned[j]!;
                segIndices.set(p.primaryDecodeIndex, p.primaryPtsUs);
                if (p.primaryPtsUs < segMinPts) segMinPts = p.primaryPtsUs;
                if (p.primaryPtsUs > segMaxPts) segMaxPts = p.primaryPtsUs;
                if (p.secondaryDecodeIndex !== undefined && p.secondaryPtsUs !== undefined && p.blendAlpha > 1e-4) {
                  segIndices.set(p.secondaryDecodeIndex, p.secondaryPtsUs);
                  if (p.secondaryPtsUs < segMinPts) segMinPts = p.secondaryPtsUs;
                  if (p.secondaryPtsUs > segMaxPts) segMaxPts = p.secondaryPtsUs;
                }
              }
              if (Number.isFinite(segMaxPts - segMinPts) && segMaxPts - segMinPts > maxSegmentSpanUs) {
                maxSegmentSpanUs = segMaxPts - segMinPts;
              }
              const sortedSeg = [...segIndices.entries()].sort((a, b) => a[1] - b[1]);
              for (const [idx] of sortedSeg) {
                if (uncachedByDecodeIndex.has(idx) && !addedOrder.has(idx)) {
                  addedOrder.add(idx);
                  orderedDecodeIndices.push(idx);
                }
              }
              segStart = i;
            }
          }
          for (const idx of uncachedByDecodeIndex.keys()) {
            if (!addedOrder.has(idx)) orderedDecodeIndices.push(idx);
          }

          const dynamicRetainUs = orderedDecodeIndices.length > 1 || hasNonShutterTemporal
            ? Math.min(8_000_000, Math.max(0, Math.ceil(maxSegmentSpanUs) + 300_000))
            : Math.ceil(maxSegmentSpanUs);
          const spanRetainUs = Math.max(dynamicRetainUs, budget?.maxRetainBehindUs ?? 0);
          // When baking into ledger-governed L2 textures, or during concurrent capture prefetch
          // (`allowL2Bake === false`), never hoard historical raw VideoFrames in L1.
          const l1RetainBehindUs = canBakeL2
            ? 0
            : (!l2Options.allowL2Bake
                ? (orderedDecodeIndices.length > 1 ? Math.min(250_000, Math.ceil(maxSegmentSpanUs)) : 0)
                : spanRetainUs);

          for (const decodeIndex of orderedDecodeIndices) {
            signal.throwIfAborted();
            const miss = uncachedByDecodeIndex.get(decodeIndex)!;
            const remainingLinear: boolean[] = [];
            for (const linear of miss.colorSpaces) {
              if (!resolvedParts.has(partKey(decodeIndex, linear))) remainingLinear.push(linear);
            }
            if (remainingLinear.length === 0) continue;

            const acquired = await videoPool.decodeAtDecodeIndex(
              rendition.url,
              decodeIndex,
              signal,
              entry.id,
              mode,
              l1RetainBehindUs,
            );
            if (acquired === null) {
              throw new Error("WebCodecs decoder cannot decode video source " + entry.id + " (" + rendition.url + ").");
            }
            let planarYuv: PlanarYuvFrame | null = null;
            const unbakedLinear: boolean[] = [];
            let bakedAnyInBatch = false;
            try {
              planarYuv = await maybeExtractPlanarYuvFrame(acquired.frame, rendition.interpretation);
              for (const linear of remainingLinear) {
                if (canBakeL2 && comp!.isAlive()) {
                  const key = videoL2CacheKey(rendition.url, decodeIndex, rendition, linear);
                  try {
                    const baked = comp!.bakeVideoFrameToCache({
                      key,
                      url: rendition.url,
                      source: planarYuv ? null : acquired.frame,
                      ...(planarYuv ? { planarYuv } : {}),
                      interpretation: rendition.interpretation,
                      packedAlpha: rendition.packedAlpha,
                      maxEdge: rendition.maxEdge,
                      outputLinear: linear,
                      deferFlush: true,
                    });
                    if (baked !== null) {
                      bakedAnyInBatch = true;
                      resolvedParts.set(partKey(decodeIndex, linear), {
                        part: { source: null, gpuCacheKey: baked.key, decodeIndex, release: baked.release },
                        refs: 0,
                      });
                      continue;
                    }
                  } catch (bakeErr) {
                    if (bakeErr && typeof bakeErr === "object" && (bakeErr as { code?: string }).code === "GPU_DEVICE_LOST") {
                      throw bakeErr;
                    }
                  }
                }
                unbakedLinear.push(linear);
              }
              if (bakedAnyInBatch && comp!.isAlive()) {
                comp!.flushPendingWork();
              }
            } catch (err) {
              if (bakedAnyInBatch && comp?.isAlive()) {
                try { comp.flushPendingWork(); } catch {}
              }
              planarYuv?.release?.();
              acquired.release();
              throw err;
            }
            if (unbakedLinear.length === 0 || planarYuv !== null) {
              // All needed color spaces were baked into L2 textures (or raw YUV planes were copied into CPU buffer)
              // — release hardware/software DPB VideoFrame immediately.
              acquired.release();
              if (planarYuv !== null) {
                if (unbakedLinear.length === 0) {
                  planarYuv.release?.();
                } else {
                  let planarRefs = unbakedLinear.length;
                  for (const linear of unbakedLinear) {
                    let slotReleased = false;
                    const releasePlanarSlot = (): void => {
                      if (slotReleased) return;
                      slotReleased = true;
                      planarRefs -= 1;
                      if (planarRefs <= 0) planarYuv.release?.();
                    };
                    resolvedParts.set(partKey(decodeIndex, linear), {
                      part: { source: null, planarYuv, gpuCacheKey: null, decodeIndex, release: releasePlanarSlot },
                      refs: 0,
                    });
                  }
                }
              }
            } else {
              // Share one raw VideoFrame across any unbaked color-space slots via per-slot idempotent ref-counted release.
              let rawRefs = unbakedLinear.length;
              for (const linear of unbakedLinear) {
                let slotReleased = false;
                const releaseSlot = (): void => {
                  if (slotReleased) return;
                  slotReleased = true;
                  rawRefs -= 1;
                  if (rawRefs <= 0) acquired.release();
                };
                resolvedParts.set(partKey(decodeIndex, linear), {
                  part: { source: acquired.frame, gpuCacheKey: null, decodeIndex, release: releaseSlot },
                  refs: 0,
                });
              }
            }
          }
        }
      }

      // Phase 3: Assemble ref-counted AcquiredVideoSample slots with deterministic contentTokens.
      const out: AcquiredVideoSample[] = [];
      for (const p of planned) {
        const refA = resolvedParts.get(partKey(p.primaryDecodeIndex, p.outputLinear));
        if (!refA) {
          throw new Error("WebCodecs decoder missing frame " + p.primaryDecodeIndex + " for video source " + entry.id + ".");
        }
        refA.refs += 1;
        const hasSecondary = p.secondaryDecodeIndex !== undefined && p.blendAlpha > 1e-4;
        const refB = hasSecondary ? (resolvedParts.get(partKey(p.secondaryDecodeIndex!, p.outputLinear)) ?? null) : null;
        if (refB !== null) refB.refs += 1;

        const primaryToken = videoL2CacheKey(rendition.url, p.primaryDecodeIndex, rendition, p.outputLinear);
        const secondaryToken = refB !== null && p.secondaryDecodeIndex !== undefined
          ? videoL2CacheKey(rendition.url, p.secondaryDecodeIndex, rendition, p.outputLinear)
          : undefined;
        const contentToken = secondaryToken !== undefined
          ? `${reconstruction}:${primaryToken}\u0000${secondaryToken}@${Math.round(p.blendAlpha * 1_000_000)}`
          : primaryToken;

        const slot: VideoFrameSlot = {
          progFrameKey: p.progFrameKey,
          shutterHostKey: p.shutterHostKey,
          outputLinear: p.outputLinear,
          source: refA.part.source,
          secondarySource: refB ? refB.part.source : null,
          ...(refA.part.planarYuv ? { planarYuv: refA.part.planarYuv } : {}),
          ...(refB?.part.planarYuv ? { secondaryPlanarYuv: refB.part.planarYuv } : {}),
          gpuCacheKey: refA.part.gpuCacheKey,
          secondaryGpuCacheKey: refB ? refB.part.gpuCacheKey : null,
          blendAlpha: refB ? p.blendAlpha : 0,
          interpretation: rendition.interpretation,
          ...(rendition.packedAlpha === undefined ? {} : { packedAlpha: rendition.packedAlpha }),
          maxEdge: rendition.maxEdge,
          contentToken,
          primaryToken,
          ...(secondaryToken === undefined ? {} : { secondaryToken }),
        };

        let released = false;
        out.push({
          entry,
          slot,
          renditionUrl: rendition.url,
          primaryDecodeIndex: p.primaryDecodeIndex,
          ...(refB !== null && p.secondaryDecodeIndex !== undefined ? { secondaryDecodeIndex: p.secondaryDecodeIndex } : {}),
          subframeVarying: anyShutterVariation,
          needsL2,
          release() {
            if (released) return;
            released = true;
            refA.refs -= 1;
            if (refA.refs <= 0) refA.part.release();
            if (refB !== null) {
              refB.refs -= 1;
              if (refB.refs <= 0) refB.part.release();
            }
          },
        });
      }
      // Release any unused prefetched parts (should be zero, defensive).
      for (const rec of resolvedParts.values()) {
        if (rec.refs === 0) {
          try { rec.part.release(); } catch {}
        }
      }
      return out;
    } catch (err) {
      cleanupParts();
      throw err;
    }
  }

  function countActiveVideoUrls(
    queriesBySource: ReadonlyMap<string, readonly VideoTemporalQuery[]>,
    options?: PictureWorkerPresentOptions,
  ): Map<string, number> {
    const videosById = deps.getVideosById();
    const counts = new Map<string, number>();
    for (const [sourceId, qList] of queriesBySource) {
      if (qList.length === 0) continue;
      const entry = videosById.get(sourceId);
      if (!entry) continue;
      const rendition = effectiveVideoRendition(entry, options);
      if (!rendition.url) continue;
      counts.set(rendition.url, (counts.get(rendition.url) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * Promotes any eligible raw-VideoFrame items from a background-prefetched capture batch into L2 textures
   * once the GPU command encoder is idle, immediately closing raw VideoFrames to free hardware DPB surfaces.
   */
  function promoteBatchToL2(values: AcquiredVideoSample[]): void {
    const comp = deps.getCompositor();
    if (!comp || !comp.isAlive()) return;
    const pendingRawReleases: (() => void)[] = [];
    let bakedAnyTotal = false;
    for (let i = 0; i < values.length; i++) {
      const val = values[i]!;
      const slot = val.slot;
      const hasPrimaryRaw = slot.source !== null || (slot.planarYuv ?? null) !== null;
      const hasSecondaryRaw = (slot.secondarySource ?? null) !== null || (slot.secondaryPlanarYuv ?? null) !== null;
      if (!val.needsL2 || !val.renditionUrl || (!hasPrimaryRaw && !hasSecondaryRaw)) continue;
      const outputLinear = slot.outputLinear;
      let nextSource = slot.source;
      let nextSecondarySource = slot.secondarySource ?? null;
      let nextPlanarYuv = slot.planarYuv ?? null;
      let nextSecondaryPlanarYuv = slot.secondaryPlanarYuv ?? null;
      let nextKey = slot.gpuCacheKey ?? null;
      let nextSecondaryKey = slot.secondaryGpuCacheKey ?? null;
      const cleanups: (() => void)[] = [];
      let bakedAny = false;

      if (hasPrimaryRaw && val.primaryDecodeIndex !== undefined) {
        const key = videoL2CacheKey(val.renditionUrl, val.primaryDecodeIndex, {
          interpretation: slot.interpretation,
          packedAlpha: slot.packedAlpha,
        }, outputLinear);
        try {
          const baked = comp.bakeVideoFrameToCache({
            key,
            url: val.renditionUrl,
            source: nextPlanarYuv ? null : slot.source,
            ...(nextPlanarYuv ? { planarYuv: nextPlanarYuv } : {}),
            interpretation: slot.interpretation,
            packedAlpha: slot.packedAlpha,
            outputLinear,
            deferFlush: true,
          });
          if (baked !== null) {
            nextSource = null;
            nextPlanarYuv = null;
            nextKey = baked.key;
            cleanups.push(baked.release);
            bakedAny = true;
            bakedAnyTotal = true;
          }
        } catch { /* leave original source intact */ }
      }
      if (hasSecondaryRaw && val.secondaryDecodeIndex !== undefined) {
        const key = videoL2CacheKey(val.renditionUrl, val.secondaryDecodeIndex, {
          interpretation: slot.interpretation,
          packedAlpha: slot.packedAlpha,
        }, outputLinear);
        try {
          const baked = comp.bakeVideoFrameToCache({
            key,
            url: val.renditionUrl,
            source: nextSecondaryPlanarYuv ? null : nextSecondarySource,
            ...(nextSecondaryPlanarYuv ? { planarYuv: nextSecondaryPlanarYuv } : {}),
            interpretation: slot.interpretation,
            packedAlpha: slot.packedAlpha,
            outputLinear,
            deferFlush: true,
          });
          if (baked !== null) {
            nextSecondarySource = null;
            nextSecondaryPlanarYuv = null;
            nextSecondaryKey = baked.key;
            cleanups.push(baked.release);
            bakedAny = true;
            bakedAnyTotal = true;
          }
        } catch { /* leave original secondarySource intact */ }
      }
      if (!bakedAny) continue;
      const nextSlot: VideoFrameSlot = {
        ...slot,
        source: nextSource,
        secondarySource: nextSecondarySource,
        planarYuv: nextPlanarYuv,
        secondaryPlanarYuv: nextSecondaryPlanarYuv,
        gpuCacheKey: nextKey,
        secondaryGpuCacheKey: nextSecondaryKey,
      };
      // The original also pins any part that already was a texture, so it can only go early when it held raw frames alone.
      const heldTexture = Boolean(slot.gpuCacheKey) || Boolean(slot.secondaryGpuCacheKey);
      if (!heldTexture && nextSource === null && nextSecondarySource === null && nextPlanarYuv === null && nextSecondaryPlanarYuv === null) {
        pendingRawReleases.push(val.release);
        let released = false;
        values[i] = {
          ...val,
          slot: nextSlot,
          release() {
            if (released) return;
            released = true;
            for (const fn of cleanups) fn();
          },
        };
      } else {
        const origRelease = val.release;
        let released = false;
        values[i] = {
          ...val,
          slot: nextSlot,
          release() {
            if (released) return;
            released = true;
            for (const fn of cleanups) fn();
            origRelease();
          },
        };
      }
    }
    // Single batched submit for all synchronously baked external VideoFrames before releasing them.
    if (bakedAnyTotal && comp.isAlive()) {
      try { comp.flushPendingWork(); } catch {}
    }
    for (const releaseRaw of pendingRawReleases) {
      try { releaseRaw(); } catch {}
    }
  }

  function applyVideoBatch(values: readonly AcquiredVideoSample[]): void {
    for (const entry of deps.getVideos()) {
      entry.currentFrameSubframeVarying = false;
      entry.resolvedSlots = null;
    }
    const byEntry = new Map<WorkerVideoEntry, AcquiredVideoSample[]>();
    for (const val of values) {
      let arr = byEntry.get(val.entry);
      if (!arr) { arr = []; byEntry.set(val.entry, arr); }
      arr.push(val);
    }
    for (const [entry, arr] of byEntry) {
      entry.currentFrameSubframeVarying = arr.some(v => v.subframeVarying);
      const map = new Map<string, VideoFrameSlot>();
      for (const val of arr) {
        map.set(videoSlotKey(val.slot.progFrameKey, val.slot.outputLinear, val.slot.shutterHostKey), val.slot);
      }
      entry.resolvedSlots = map;
    }
  }

  function warmVideoDecoders(
    frame: number,
    horizon: number,
    options?: PictureWorkerPresentOptions,
    includeCurrent = false,
  ): void {
    const state = deps.getState();
    const videoPool = deps.getVideoPool();
    const limit = Math.min(state.frameCount, frame + horizon + 1);
    // Clips on screen now and about to appear keep their decoders. A finished clip's decoder can be reused.
    const wanted: string[] = [];
    const want = (entry: WorkerVideoEntry): void => {
      const { url } = effectiveVideoRendition(entry, options);
      if (url) wanted.push(videoPool.streamKeyFor(url, entry.id));
    };
    const upcoming: { readonly entry: WorkerVideoEntry; readonly nextFrame: number }[] = [];
    for (const entry of deps.getVideos()) {
      if (isFrameInUsage(entry.usage, frame)) {
        want(entry);
        if (includeCurrent) upcoming.push({ entry, nextFrame: frame });
        continue;
      }
      const next = nextFrameInUsage(entry.usage, frame, limit);
      if (next !== null) upcoming.push({ entry, nextFrame: next });
    }
    upcoming.sort((a, b) => a.nextFrame - b.nextFrame);
    const zeroRat = rational(0n, 1n);
    const next = upcoming.slice(0, 3);
    for (const { entry } of next) want(entry);
    videoPool.keepClipStreams(wanted);
    for (const item of next) {
      const rendition = effectiveVideoRendition(item.entry, options);
      if (!videoPool.supported || !rendition.url) continue;
      const sample = evalVideoAtDiscreteFrame(item.entry, item.nextFrame);
      if (sample === null) continue;
      const targetTime = compareRational(sample.pos, zeroRat) < 0 ? zeroRat : sample.pos;
      const reverse = isReverseVideoFrame(item.entry, item.nextFrame);
      videoPool.prefetch(rendition.url, {
        targetTime,
        side: sample.side,
        reconstruction: item.entry.reconstruction ?? "sided",
        streamKey: item.entry.id,
        mode: reverse ? "scrub" : "sequential",
      });
    }
  }

  return {
    effectiveVideoRendition,
    evalVideoAtDiscreteFrame,
    isTrajectoryDiscontinuity,
    isReverseVideoFrame,
    countActiveVideoUrls,
    prepareVideoSourceForQueries,
    promoteBatchToL2,
    applyVideoBatch,
    warmVideoDecoders,
  };
}
