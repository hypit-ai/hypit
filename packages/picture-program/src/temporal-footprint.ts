import {
  addRational,
  compareRational,
  exactTemporalRational,
  multiplyRational,
  parseExactRationalWire,
  rational,
  rationalToNumber,
  subtractRational,
  type Rational,
} from "@hypit/temporal/algebra";
import { compositorChildIds, type WorkingColorSpace } from "./compositor-graph.js";
import {
  DEFAULT_MOTION_AOV_DIRECTION,
  ZERO_TEMPORAL_SUPPORT,
  canvasSequentialPrerollFrames,
  composeTemporalSupport,
  joinTemporalSupport,
  resolveShaderBypassInputId,
  shaderFeedbackPrerollFrames,
  shaderNodeTemporalSupport,
  shutterMidpoint,
  temporalOperatorFrameRadius,
  totalTemporalBackFrames,
  type PictureCompositorDocument,
  type PictureCompositorNode,
  type PictureShaderTemporalInput,
  type TemporalSupportSpec,
} from "./gpu-compositor.js";
import type { PictureFrameRate, PictureFrameSpan } from "./types.js";

/**
 * NF-0 / NF-1 single-source-of-truth `SampleInstant` and temporal footprint solver.
 * Shared across `entry.ts` (VideoFrameDepot & asset pre-preparation) and `render-frame.ts`
 * (WebGPU evaluation) so every stage operates strictly in exact ProgrammeFrame (T2) and
 * physical Rational seconds (T1).
 */

export function rationalKey(r: Rational): string {
  return `${r.numerator.toString()}/${r.denominator.toString()}`;
}

export type SampleClock = {
  readonly frameRate: PictureFrameRate;
};

export type ShutterHost = {
  /** T2: exact rational host ProgrammeFrame at shutter center/anchor. */
  readonly progFrameRat: Rational;
  /** Cached single-rounding float64 of `progFrameRat`. */
  readonly progFrame: number;
  /** Integer ProgrammeFrame used for discrete span/usage activity checks inside shutter. */
  readonly discreteFrame: number;
  /** T1: exact rational physical seconds at host instant. */
  readonly timeRat: Rational;
  /** Exact canonical key `${num}/${den}` of `progFrameRat`. */
  readonly key: string;
};

export type SampleInstant = {
  /** T2: exact rational ProgrammeFrame `(k + Δ)`. */
  readonly progFrameRat: Rational;
  /** Cached single-rounding float64 of `progFrameRat` (shader uniforms / UI only, never a map key). */
  readonly progFrame: number;
  /** T1: exact rational physical seconds `progFrameRat * D / N`. */
  readonly timeRat: Rational;
  /** Exact canonical key `${num}/${den}` of `progFrameRat`. */
  readonly key: string;
  /** Present when evaluating inside a rotary `<motion-blur>` shutter; preserves host frame for Voronoi centering. */
  readonly shutterHost?: ShutterHost;
};

const ZERO_RATIONAL = rational(0n);
const ONE_RATIONAL = rational(1n);

export function programmeFrameRatToTimeRat(pfRat: Rational, clock: SampleClock): Rational {
  const dtRat = rational(BigInt(clock.frameRate.denominator), BigInt(clock.frameRate.numerator));
  return multiplyRational(pfRat, dtRat);
}

export function makeShutterHost(
  progFrameRat: Rational,
  maxProgFrame: number,
  clock: SampleClock,
): ShutterHost {
  const progFrame = rationalToNumber(progFrameRat);
  const discreteFrame = Math.max(0, Math.min(maxProgFrame, Math.round(progFrame)));
  return {
    progFrameRat,
    progFrame,
    discreteFrame,
    timeRat: programmeFrameRatToTimeRat(progFrameRat, clock),
    key: rationalKey(progFrameRat),
  };
}

export function makeSampleInstant(
  progFrameRat: Rational,
  clock: SampleClock,
  shutterHost?: ShutterHost,
): SampleInstant {
  const progFrame = rationalToNumber(progFrameRat);
  return {
    progFrameRat,
    progFrame,
    timeRat: programmeFrameRatToTimeRat(progFrameRat, clock),
    key: rationalKey(progFrameRat),
    ...(shutterHost === undefined ? {} : { shutterHost }),
  };
}

export function activeDiscreteFrameForInstant(instant: SampleInstant, maxProgFrame: number): number {
  if (instant.shutterHost !== undefined) return instant.shutterHost.discreteFrame;
  return Math.max(0, Math.min(maxProgFrame, Math.round(instant.progFrame)));
}

/**
 * Single authoritative origin-frame lookup for sequential nodes (`shader.feedback` and
 * sequential `canvas-leaf`) using the node's compiled `document.spans[nodeId]`.
 */
export function resolveSpanOriginProgFrame(
  spans: readonly PictureFrameSpan[] | undefined,
  targetPf: number,
): number {
  if (!spans || spans.length === 0) return 0;
  for (let i = 0; i < spans.length; i += 1) {
    const sp = spans[i]!;
    if (targetPf >= sp.startFrame && targetPf < sp.endFrameExclusive) {
      return sp.startFrame;
    }
  }
  let latest = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const sp = spans[i]!;
    if (sp.startFrame <= targetPf && sp.startFrame > latest) {
      latest = sp.startFrame;
    }
  }
  return latest;
}

export type TemporalNode = Extract<PictureCompositorNode, { readonly kind: "temporal" }>;

/**
 * Resolve ±1 frame neighbors for `motion` AOVs clamped strictly in ProgrammeFrame space
 * `[0, maxProgFrame]` (`frameCount - 1`). Returned neighbors always step outside shutter context.
 */
export function computeMotionNeighborInstants(input: {
  readonly center: SampleInstant;
  readonly maxProgFrame: number;
  readonly clock: SampleClock;
}): {
  readonly prev: SampleInstant | null;
  readonly next: SampleInstant | null;
} {
  const { center, maxProgFrame, clock } = input;
  const maxProgRat = rational(BigInt(Math.max(0, maxProgFrame)));

  let prev: SampleInstant | null = null;
  if (compareRational(center.progFrameRat, ZERO_RATIONAL) > 0) {
    let prevPfRat = subtractRational(center.progFrameRat, ONE_RATIONAL);
    if (compareRational(prevPfRat, ZERO_RATIONAL) < 0) prevPfRat = ZERO_RATIONAL;
    if (compareRational(prevPfRat, center.progFrameRat) !== 0) {
      prev = makeSampleInstant(prevPfRat, clock);
    }
  }

  let next: SampleInstant | null = null;
  if (compareRational(center.progFrameRat, maxProgRat) < 0) {
    let nextPfRat = addRational(center.progFrameRat, ONE_RATIONAL);
    if (compareRational(nextPfRat, maxProgRat) > 0) nextPfRat = maxProgRat;
    if (compareRational(nextPfRat, center.progFrameRat) !== 0) {
      next = makeSampleInstant(nextPfRat, clock);
    }
  }

  return { prev, next };
}

/**
 * Resolve a declarative shader temporal tap (`{ kind: "frame" | "time" }`) relative to `center`
 * strictly in exact ProgrammeFrame (T2) and physical Rational seconds (T1). Returns `null` when
 * `boundary === "transparent"` and the offset falls outside `[0, maxProgFrame]`.
 */
export function computeShaderTemporalTapInstant(input: {
  readonly tap: PictureShaderTemporalInput;
  readonly center: SampleInstant;
  readonly maxProgFrame: number;
  readonly clock: SampleClock;
}): SampleInstant | null {
  const { tap, center, maxProgFrame, clock } = input;
  let offRat: Rational;
  if (tap.offset.kind === "time") {
    const durationRat = exactTemporalRational(tap.offset.offset);
    const fpsRat = rational(BigInt(clock.frameRate.numerator), BigInt(clock.frameRate.denominator));
    offRat = multiplyRational(durationRat, fpsRat);
  } else {
    offRat = parseExactRationalWire(tap.offset.offset);
  }
  if (offRat.numerator === 0n) {
    return center;
  }
  const maxProgRat = rational(BigInt(Math.max(0, maxProgFrame)));
  let pfRat = addRational(center.progFrameRat, offRat);
  if (compareRational(pfRat, ZERO_RATIONAL) < 0) {
    if (tap.boundary === "transparent") return null;
    pfRat = ZERO_RATIONAL;
  } else if (compareRational(pfRat, maxProgRat) > 0) {
    if (tap.boundary === "transparent") return null;
    pfRat = maxProgRat;
  }
  return makeSampleInstant(pfRat, clock);
}

export type TemporalSamplePoint = {
  readonly instant: SampleInstant;
  readonly weight: number;
};

function resolveTemporalSpanFramesRat(node: TemporalNode, clock: SampleClock): Rational {
  if (node.span.kind === "time") {
    const durationRat = exactTemporalRational(node.span.duration);
    const fpsRat = rational(BigInt(clock.frameRate.numerator), BigInt(clock.frameRate.denominator));
    return multiplyRational(durationRat, fpsRat);
  }
  return parseExactRationalWire(node.span.frames);
}

export function computeTemporalSampleSchedule(input: {
  readonly node: TemporalNode;
  readonly center: SampleInstant;
  readonly maxProgFrame: number;
  readonly clock: SampleClock;
  readonly motionBlurSamplesCap?: number;
}): readonly TemporalSamplePoint[] {
  const { node, center, maxProgFrame, clock, motionBlurSamplesCap } = input;
  const isShutter = node.semantics === "shutter";
  let count = node.samples;
  if (
    isShutter
    && typeof motionBlurSamplesCap === "number"
    && Number.isFinite(motionBlurSamplesCap)
    && motionBlurSamplesCap >= 1
  ) {
    count = Math.min(count, Math.max(1, Math.floor(motionBlurSamplesCap)));
  }
  if (count <= 1) {
    return [{ instant: center, weight: 1 }];
  }
  const shutterRat = resolveTemporalSpanFramesRat(node, clock);
  const shutterNum = rationalToNumber(shutterRat);
  const anchor = node.anchor ?? "centered";
  const offsets: number[] = [];
  const offsetRats: Rational[] = [];
  for (let i = 0; i < count; i++) {
    let offRat: Rational;
    if (isShutter) {
      offRat = multiplyRational(rational(BigInt(shutterMidpoint(i, count, anchor)), BigInt(2 * count)), shutterRat);
    } else if (anchor === "trailing") {
      offRat = multiplyRational(rational(-BigInt(count - 1 - i), BigInt(count - 1)), shutterRat);
    } else if (anchor === "leading") {
      offRat = multiplyRational(rational(BigInt(i), BigInt(count - 1)), shutterRat);
    } else {
      offRat = multiplyRational(rational(BigInt(2 * i - (count - 1)), BigInt(2 * (count - 1))), shutterRat);
    }
    offsetRats.push(offRat);
    offsets.push(rationalToNumber(offRat));
  }
  let weights: number[];
  if (Array.isArray(node.weights) && node.weights.length === count) {
    const sum = node.weights.reduce((a, b) => a + b, 0) || 1;
    weights = node.weights.map(w => w / sum);
  } else if (!isShutter && node.decay !== undefined && node.decay < 1) {
    const decay = node.decay;
    // Normalize decay per echo copy across both `"frame"` and `"time"` spans so `"frame"` and `"time"`
    // produce identical falloff at matching physical durations and stay frame-rate invariant.
    const raw = shutterNum > 0
      ? offsets.map(off => Math.pow(decay, (Math.abs(off) / shutterNum) * (count - 1)))
      : offsets.map(() => 1);
    const sum = raw.reduce((a, b) => a + b, 0) || 1;
    weights = raw.map(w => w / sum);
  } else {
    weights = new Array<number>(count).fill(1 / count);
  }
  const maxProgRat = rational(BigInt(Math.max(0, maxProgFrame)));
  const shutterHost = isShutter ? makeShutterHost(center.progFrameRat, maxProgFrame, clock) : undefined;
  return offsetRats.map((offRat, i) => {
    let pfRat = addRational(center.progFrameRat, offRat);
    if (!isShutter) {
      if (compareRational(pfRat, ZERO_RATIONAL) < 0) {
        pfRat = ZERO_RATIONAL;
      } else if (compareRational(pfRat, maxProgRat) > 0) {
        pfRat = maxProgRat;
      }
    }
    return {
      instant: makeSampleInstant(pfRat, clock, shutterHost),
      weight: weights[i]!,
    };
  });
}

export type VideoTemporalQuery = {
  readonly sourceId: string;
  readonly instant: SampleInstant;
  readonly outputLinear: boolean;
};

export type FrameTemporalFootprint = {
  readonly videosBySource: Map<string, VideoTemporalQuery[]>;
  readonly activeImageIds: Set<string>;
  readonly activeCanvasIds: Set<string>;
  /** Exact incoming edge count keyed by `${nodeId}|${instant.key}|${instant.shutterHost?.key ?? ""}`. */
  readonly dagUseCounts: Map<string, number>;
};

/**
 * Walk the active compositor DAG at ProgrammeFrame `frame` using exact `SampleInstant`s and
 * collect the complete NF-1 temporal footprint:
 * - all video queries (plain, shutter, echo, PMB, and arbitrary nesting),
 * - all reachable `image` and `canvas-leaf` nodes across temporal neighborhoods,
 * - exact per-instant DAG use counts for shared-node lifetime management.
 */
export function collectFrameTemporalFootprint(input: {
  readonly compositor: PictureCompositorDocument;
  readonly spans: Readonly<Record<string, readonly PictureFrameSpan[]>>;
  readonly workingSpace?: WorkingColorSpace;
  readonly frame: number;
  readonly frameCount: number;
  readonly clock: SampleClock;
  readonly motionBlurSamplesCap?: number;
  /** Optional resolver returning the first ProgrammeFrame that a feedback shader will preroll from (avoids redundant queries on sequential steps). */
  readonly getFeedbackPrerollStart?: (nodeId: string, targetFrame: number, prerollFrames: number, clipOriginFrame: number) => number;
  /** Optional resolver returning the first ProgrammeFrame that a sequential canvas-leaf will preroll from. */
  readonly getCanvasLeafPrerollStart?: (nodeId: string, targetFrame: number, prerollFrames: number, clipOriginFrame: number) => number;
  /** Optional resolver returning the forwarded input node ID when a shader node is bypassed via `bypassWhen` at `instant`. */
  readonly resolveShaderBypass?: (
    nodeId: string,
    node: Extract<PictureCompositorNode, { readonly kind: "shader" }>,
    instant: SampleInstant,
  ) => string | null;
}): FrameTemporalFootprint {
  const {
    compositor,
    spans,
    frame,
    frameCount,
    clock,
    motionBlurSamplesCap,
  } = input;
  const nodes = compositor.nodes;
  const rootSpace: WorkingColorSpace = input.workingSpace
    ?? (compositor.workingSpace?.colorSpace === "linear-srgb" ? "linear-srgb" : "srgb");
  const nodeColorSpaces = compositor.nodeColorSpaces;
  const maxProgFrame = Math.max(0, frameCount - 1);

  const isNodeActive = (nodeId: string, df: number): boolean => {
    const s = spans[nodeId];
    if (!s || s.length === 0) return false;
    for (let i = 0; i < s.length; i++) {
      const span = s[i]!;
      if (df >= span.startFrame && df < span.endFrameExclusive) return true;
    }
    return false;
  };

  const videosBySource = new Map<string, VideoTemporalQuery[]>();
  const activeImageIds = new Set<string>();
  const activeCanvasIds = new Set<string>();
  const dagUseCounts = new Map<string, number>();
  const queryDedup = new Set<string>();

  const recordQuery = (q: VideoTemporalQuery): void => {
    const hostKey = q.instant.shutterHost?.key ?? "";
    const key = `${q.sourceId}|${q.instant.key}|${q.outputLinear ? 1 : 0}|${hostKey}`;
    if (queryDedup.has(key)) return;
    queryDedup.add(key);
    let list = videosBySource.get(q.sourceId);
    if (!list) {
      list = [];
      videosBySource.set(q.sourceId, list);
    }
    list.push(q);
  };

  const visitedCounted = new Set<string>();
  const visitedUncounted = new Set<string>();

  const walk = (nodeId: string, instant: SampleInstant, countUse = true): void => {
    const df = activeDiscreteFrameForInstant(instant, maxProgFrame);
    const node = nodes[nodeId];
    if (!node || !isNodeActive(nodeId, df)) return;
    const visitKey = `${nodeId}|${instant.key}|${instant.shutterHost?.key ?? ""}`;
    if (countUse) {
      dagUseCounts.set(visitKey, (dagUseCounts.get(visitKey) ?? 0) + 1);
      if (visitedCounted.has(visitKey)) return;
      visitedCounted.add(visitKey);
      visitedUncounted.add(visitKey);
    } else {
      if (visitedUncounted.has(visitKey)) return;
      visitedUncounted.add(visitKey);
    }

    if (node.kind === "image") {
      activeImageIds.add(nodeId);
      return;
    }

    if (node.kind === "video") {
      const outputLinear = (nodeColorSpaces?.[nodeId] ?? rootSpace) === "linear-srgb";
      recordQuery({ sourceId: node.sourceId, instant, outputLinear });
      return;
    }

    if (node.kind === "canvas-leaf") {
      activeCanvasIds.add(nodeId);
      const childIds = compositorChildIds(node);
      const isSeq = node.temporal?.mode === "sequential";
      const effInstant = isSeq && instant.shutterHost !== undefined
        ? makeSampleInstant(instant.shutterHost.progFrameRat, clock)
        : instant;
      if (isSeq && childIds.length > 0 && node.temporal?.mode === "sequential") {
        const targetPf = activeDiscreteFrameForInstant(effInstant, maxProgFrame);
        const prerollFrames = canvasSequentialPrerollFrames(node.temporal, clock.frameRate);
        const clipOriginPf = resolveSpanOriginProgFrame(spans[nodeId], targetPf);
        const rawStart = input.getCanvasLeafPrerollStart
          ? input.getCanvasLeafPrerollStart(nodeId, targetPf, prerollFrames, clipOriginPf)
          : Math.max(clipOriginPf, targetPf - prerollFrames);
        const startPf = Math.max(clipOriginPf, Math.min(targetPf, rawStart));
        for (let pf = startPf; pf <= targetPf; pf += 1) {
          const stepInst = pf === targetPf ? effInstant : makeSampleInstant(rational(BigInt(pf)), clock);
          for (const cid of childIds) walk(cid, stepInst, countUse);
        }
      } else {
        for (const cid of childIds) {
          walk(cid, effInstant, countUse);
        }
      }
      return;
    }

    if (node.kind === "temporal") {
      const isShutter = node.semantics === "shutter";
      if (isShutter && instant.shutterHost !== undefined) {
        walk(node.input, instant, countUse);
        return;
      }
      const schedule = computeTemporalSampleSchedule({
        node,
        center: instant,
        maxProgFrame,
        clock,
        ...(motionBlurSamplesCap === undefined ? {} : { motionBlurSamplesCap }),
      });
      if (schedule.length <= 1) {
        walk(node.input, schedule[0]!.instant, countUse);
        return;
      }
      if (isShutter) {
        // Cover the unshuttered host instant so shutter bypass / fast-path reuse always has prepared
        // video/leaf inputs, without inflating `dagUseCounts` for unshuttered consumers.
        const hostInstant = instant.shutterHost === undefined
          ? instant
          : makeSampleInstant(instant.progFrameRat, clock);
        walk(node.input, hostInstant, false);
        for (const pt of schedule) {
          walk(node.input, pt.instant, countUse);
        }
      } else {
        for (const pt of schedule) {
          walk(node.input, pt.instant, countUse);
        }
      }
      return;
    }

    if (node.kind === "shader") {
      const bypassId = input.resolveShaderBypass
        ? input.resolveShaderBypass(nodeId, node, instant)
        : (node.evaluate === undefined && node.uniformBindings === undefined && node.spatial !== "render"
          ? resolveShaderBypassInputId(node, node.uniforms)
          : null);
      if (bypassId !== null) {
        walk(bypassId, instant, countUse);
        return;
      }
    }

    if (node.kind === "shader" && (node.feedback !== undefined || node.temporalInputs !== undefined || node.aovInputs !== undefined)) {
      const walkShaderAtInstant = (stepInstant: SampleInstant): void => {
        for (const cid of Object.values(node.inputs)) {
          walk(cid, stepInstant, countUse);
        }
        if (node.temporalInputs !== undefined) {
          for (const tap of Object.values(node.temporalInputs)) {
            const cid = node.inputs[tap.input];
            if (cid === undefined) continue;
            const tapInst = computeShaderTemporalTapInstant({ tap, center: stepInstant, maxProgFrame, clock });
            if (tapInst !== null) walk(cid, tapInst, countUse);
          }
        }
        if (node.aovInputs !== undefined) {
          let neighbors: ReturnType<typeof computeMotionNeighborInstants> | null = null;
          for (const aov of Object.values(node.aovInputs)) {
            if (aov.kind !== "motion") continue;
            const cid = node.inputs[aov.input];
            if (cid === undefined) continue;
            if (neighbors === null) {
              neighbors = computeMotionNeighborInstants({ center: stepInstant, maxProgFrame, clock });
            }
            const dir = aov.direction ?? DEFAULT_MOTION_AOV_DIRECTION;
            if ((dir === "backward" || dir === "centered") && neighbors.prev !== null) {
              walk(cid, neighbors.prev, countUse);
            }
            if ((dir === "forward" || dir === "centered") && neighbors.next !== null) {
              walk(cid, neighbors.next, countUse);
            }
          }
        }
      };
      if (node.feedback !== undefined) {
        const effInstant = instant.shutterHost !== undefined
          ? makeSampleInstant(instant.shutterHost.progFrameRat, clock)
          : instant;
        const targetPf = Math.max(0, Math.min(maxProgFrame, Math.round(effInstant.progFrame)));
        const prerollFrames = shaderFeedbackPrerollFrames(node.feedback, clock.frameRate);
        const clipOriginPf = resolveSpanOriginProgFrame(spans[nodeId], targetPf);
        const rawStart = input.getFeedbackPrerollStart
          ? input.getFeedbackPrerollStart(nodeId, targetPf, prerollFrames, clipOriginPf)
          : Math.max(clipOriginPf, targetPf - prerollFrames);
        const startPf = Math.max(clipOriginPf, Math.min(targetPf, rawStart));
        for (let pf = startPf; pf <= targetPf; pf += 1) {
          walkShaderAtInstant(pf === targetPf ? effInstant : makeSampleInstant(rational(BigInt(pf)), clock));
        }
      } else {
        walkShaderAtInstant(instant);
      }
      return;
    }

    for (const cid of compositorChildIds(node)) {
      walk(cid, instant, countUse);
    }
  };

  walk(compositor.root, makeSampleInstant(rational(BigInt(frame)), clock));
  return { videosBySource, activeImageIds, activeCanvasIds, dagUseCounts };
}

/**
 * Compute maximum backward/forward integer frame support radii required across a compiled compositor DAG.
 * Used by host staging (`render.ts`) so sparse frame captures stage neighbor-active artifacts and videos.
 */
export function compositorTemporalFrameRadius(
  compositor: PictureCompositorDocument,
  frameRate: PictureFrameRate,
): { readonly back: number; readonly fwd: number } {
  const nodes = compositor.nodes;
  const memo = new Map<string, TemporalSupportSpec>();
  const visit = (nodeId: string): TemporalSupportSpec => {
    const cached = memo.get(nodeId);
    if (cached !== undefined) return cached;
    memo.set(nodeId, ZERO_TEMPORAL_SUPPORT);
    const node = nodes[nodeId];
    if (!node) return ZERO_TEMPORAL_SUPPORT;
    let out: TemporalSupportSpec = ZERO_TEMPORAL_SUPPORT;
    if (node.kind === "temporal") {
      out = composeTemporalSupport(temporalOperatorFrameRadius(node, frameRate), visit(node.input));
    } else if (node.kind === "canvas-leaf") {
      const seqBack = canvasSequentialPrerollFrames(node.temporal, frameRate);
      const selfSpec: TemporalSupportSpec = seqBack > 0 ? { back: 0, fwd: 0, prerollBack: seqBack } : ZERO_TEMPORAL_SUPPORT;
      out = selfSpec;
      if (node.inputs !== undefined) {
        for (const cid of Object.values(node.inputs)) {
          out = joinTemporalSupport(out, composeTemporalSupport(selfSpec, visit(cid)));
        }
      }
    } else if (node.kind === "shader") {
      const shSupport = shaderNodeTemporalSupport(node, frameRate);
      out = shSupport.self;
      for (const [inputName, cid] of Object.entries(node.inputs)) {
        out = joinTemporalSupport(out, composeTemporalSupport(shSupport.forInput(inputName), visit(cid)));
      }
    } else {
      for (const cid of compositorChildIds(node)) {
        out = joinTemporalSupport(out, visit(cid));
      }
    }
    memo.set(nodeId, out);
    return out;
  };
  const r = visit(compositor.root);
  return { back: Math.ceil(totalTemporalBackFrames(r)), fwd: Math.ceil(r.fwd) };
}
