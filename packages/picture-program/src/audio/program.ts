import {
  addExactTemporalValues,
  addRational,
  assertExactTemporalValue,
  assertTemporalMap,
  compareExactTemporalValues,
  compareRational,
  divideRational,
  exactTemporalZero,
  floorDivideRational,
  floorRational,
  isAffineTemporalMapPiece,
  multiplyRational,
  parseExactRationalWire,
  rational,
  rationalToNumber,
  subtractRational,
  type Rational,
} from "@hypit/temporal/algebra";
import type { AudioAutomationEasing, AudioAutomationTrack, AudioProgram, AudioProgramNode } from "./types.js";

const audioEasingPresets: Readonly<Record<"ease" | "ease-in" | "ease-out" | "ease-in-out", readonly [number, number, number, number]>> = {
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
};

function sampleBezier(p1: number, p2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}

function sampleBezierDeriv(p1: number, p2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
}

function solveBezier(x1: number, y1: number, x2: number, y2: number, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (x1 === y1 && x2 === y2) return t;
  let u = t;
  for (let i = 0; i < 6; i += 1) {
    const err = sampleBezier(x1, x2, u) - t;
    if (Math.abs(err) < 1e-6) return sampleBezier(y1, y2, u);
    const d = sampleBezierDeriv(x1, x2, u);
    if (Math.abs(d) < 1e-6) break;
    u = Math.max(0, Math.min(1, u - err / d));
  }
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 18; i += 1) {
    const mid = (lo + hi) * 0.5;
    const x = sampleBezier(x1, x2, mid);
    if (Math.abs(x - t) < 1e-6) return sampleBezier(y1, y2, mid);
    if (x < t) lo = mid;
    else hi = mid;
  }
  return sampleBezier(y1, y2, (lo + hi) * 0.5);
}

function evalAudioEasing(easing: AudioAutomationEasing | undefined, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (easing === undefined || easing === "linear") return t;
  if (easing === "hold") return 0;
  if (easing === "equal-power-in") return Math.sin(t * Math.PI * 0.5);
  if (easing === "equal-power-out") return 1 - Math.cos(t * Math.PI * 0.5);
  const [x1, y1, x2, y2] = typeof easing === "string" ? audioEasingPresets[easing] : easing;
  return solveBezier(x1, y1, x2, y2, t);
}

function audioEasingEndSlope(easing: AudioAutomationEasing | undefined): number {
  if (easing === undefined || easing === "linear") return 1;
  if (easing === "hold") return 0;
  if (easing === "equal-power-in") return 0;
  if (easing === "equal-power-out") return Math.PI * 0.5;
  const [x1, y1, x2, y2] = typeof easing === "string" ? audioEasingPresets[easing] : easing;
  if (1 - x2 > 1e-4) return (1 - y2) / (1 - x2);
  return (1 - solveBezier(x1, y1, x2, y2, 1 - 1e-4)) / 1e-4;
}

const audioKfRatCache = new WeakMap<AudioAutomationTrack, readonly Rational[]>();

function getAudioKfRats(track: AudioAutomationTrack): readonly Rational[] {
  let rats = audioKfRatCache.get(track);
  if (rats) return rats;
  rats = track.keyframes.map(kf => parseExactRationalWire(kf.time, "Audio automation keyframe time"));
  audioKfRatCache.set(track, rats);
  return rats;
}

function evalAudioKeyframesRat(
  kfs: AudioAutomationTrack["keyframes"],
  rats: readonly Rational[],
  tRat: Rational,
): number {
  const first = kfs[0]!;
  if (compareRational(tRat, rats[0]!) <= 0) return first.value;
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  if (compareRational(tRat, rats[lastIdx]!) >= 0) return last.value;
  for (let i = 0; i < lastIdx; i += 1) {
    const left = kfs[i]!;
    const right = kfs[i + 1]!;
    const leftR = rats[i]!;
    const rightR = rats[i + 1]!;
    if (compareRational(tRat, rightR) < 0) {
      const spanR = subtractRational(rightR, leftR);
      if (spanR.numerator <= 0n) return right.value;
      if (left.easing === "hold") return left.value;
      const u = Math.max(0, Math.min(1, rationalToNumber(divideRational(subtractRational(tRat, leftR), spanR))));
      return left.value + (right.value - left.value) * evalAudioEasing(left.easing, u);
    }
  }
  return last.value;
}

export function evaluateAudioAutomationTrack(
  track: AudioAutomationTrack,
  tRat: Rational,
): number {
  const kfs = track.keyframes;
  const first = kfs[0]!;
  if (kfs.length === 1) return first.value;
  const rats = getAudioKfRats(track);
  const firstR = rats[0]!;
  if (compareRational(tRat, firstR) <= 0) return first.value;
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  const lastR = rats[lastIdx]!;
  if (compareRational(tRat, lastR) < 0 || track.loop === undefined) return evalAudioKeyframesRat(kfs, rats, tRat);
  const spanR = subtractRational(lastR, firstR);
  if (spanR.numerator <= 0n) return last.value;
  const elapsedR = subtractRational(tRat, firstR);
  if (track.loop === "cycle") {
    const cycle = floorDivideRational(elapsedR, spanR);
    const remR = subtractRational(elapsedR, multiplyRational(spanR, rational(cycle)));
    return evalAudioKeyframesRat(kfs, rats, addRational(firstR, remR));
  }
  if (track.loop === "pingpong") {
    const cycle = floorDivideRational(elapsedR, spanR);
    const remR = subtractRational(elapsedR, multiplyRational(spanR, rational(cycle)));
    const localR = (cycle & 1n) === 1n ? subtractRational(lastR, remR) : addRational(firstR, remR);
    return evalAudioKeyframesRat(kfs, rats, localR);
  }
  if (track.loop === "offset") {
    const cycle = floorDivideRational(elapsedR, spanR);
    const remR = subtractRational(elapsedR, multiplyRational(spanR, rational(cycle)));
    return evalAudioKeyframesRat(kfs, rats, addRational(firstR, remR)) + (last.value - first.value) * Number(cycle);
  }
  for (let i = kfs.length - 2; i >= 0; i -= 1) {
    const left = kfs[i]!;
    const segSpanR = subtractRational(lastR, rats[i]!);
    if (segSpanR.numerator > 0n) {
      const slope = audioEasingEndSlope(left.easing);
      if (slope === 0) return last.value;
      const factor = rationalToNumber(divideRational(subtractRational(tRat, lastR), segSpanR));
      return last.value + (last.value - left.value) * slope * factor;
    }
  }
  return last.value;
}

export type AudioTrackCriticalSamples =
  | { readonly dense: true }
  | { readonly dense: false; readonly samples: readonly number[] };

/**
 * Compute exact sample indices of all keyframe & loop discontinuities overlapping
 * `[startSample, endSampleExclusive)` at `sampleRate`, using exact Rational arithmetic.
 * Returns `{ dense: true }` when a high-frequency loop repeats densely across the range.
 */
export function audioTrackCriticalSamplesInRange(
  track: AudioAutomationTrack,
  startSample: number,
  endSampleExclusive: number,
  sampleRate: number,
): AudioTrackCriticalSamples {
  const kfs = track.keyframes;
  if (kfs.length === 0 || endSampleExclusive <= startSample) {
    return { dense: false, samples: [] };
  }
  const rateBig = BigInt(sampleRate);
  const rateRat = rational(rateBig);
  const minSample = BigInt(startSample - 1);
  const maxSample = BigInt(endSampleExclusive);
  const rats = getAudioKfRats(track);
  const collected: number[] = [];

  const recordTime = (time: Rational): void => {
    const s = floorRational(multiplyRational(time, rateRat));
    if (s >= minSample && s <= maxSample) {
      collected.push(Number(s));
    }
  };

  for (let i = 0; i < rats.length; i += 1) {
    recordTime(rats[i]!);
  }

  if (
    (track.loop === "cycle" || track.loop === "pingpong" || track.loop === "offset")
    && rats.length >= 2
  ) {
    const firstR = rats[0]!;
    const lastR = rats[rats.length - 1]!;
    const spanR = subtractRational(lastR, firstR);
    if (spanR.numerator > 0n) {
      const winStartR = rational(minSample, rateBig);
      const winEndR = rational(maxSample, rateBig);
      if (compareRational(winEndR, lastR) >= 0) {
        const rawMinCycle = floorDivideRational(subtractRational(winStartR, firstR), spanR);
        const cMin = rawMinCycle < 1n ? 1n : rawMinCycle;
        const cMax = floorDivideRational(subtractRational(winEndR, firstR), spanR);
        if (cMax >= cMin) {
          const spanSamplesTimes2 = spanR.numerator * rateBig;
          const totalProjected = (cMax - cMin + 1n) * BigInt(rats.length);
          if (spanSamplesTimes2 <= 128n * spanR.denominator || totalProjected > 65536n) {
            return { dense: true };
          }
          for (let c = cMin; c <= cMax; c += 1n) {
            const cycleStartR = addRational(firstR, multiplyRational(spanR, rational(c)));
            const reverse = track.loop === "pingpong" && (c & 1n) === 1n;
            for (let i = 0; i < rats.length; i += 1) {
              const offsetR = reverse
                ? subtractRational(lastR, rats[i]!)
                : subtractRational(rats[i]!, firstR);
              recordTime(addRational(cycleStartR, offsetR));
            }
          }
        }
      }
    }
  }

  collected.sort((a, b) => a - b);
  const unique: number[] = [];
  for (let i = 0; i < collected.length; i += 1) {
    const s = collected[i]!;
    if (unique.length === 0 || unique[unique.length - 1] !== s) {
      unique.push(s);
    }
  }
  return { dense: false, samples: unique };
}

/** Equal-power stereo pan matrix `[m00, m01, m10, m11]` matching WebAudio StereoPannerNode (pan in [-1, 1]). */
export function stereoPanMatrix(pan: number): readonly [number, number, number, number] {
  const p = Math.max(-1, Math.min(1, pan));
  if (p === 0) return [1, 0, 0, 1];
  if (p < 0) {
    const x = p + 1;
    return [1, Math.cos(x * Math.PI * 0.5), 0, Math.sin(x * Math.PI * 0.5)];
  }
  return [Math.cos(p * Math.PI * 0.5), 0, Math.sin(p * Math.PI * 0.5), 1];
}

function assertAutomationTrack(track: AudioAutomationTrack, label: string, min?: number, max?: number): void {
  if (track === null || typeof track !== "object" || Array.isArray(track)) {
    throw new Error(`${label} must be an object.`);
  }
  if (track.loop !== undefined && !["cycle", "pingpong", "offset", "continue"].includes(track.loop)) {
    throw new Error(`${label}.loop is invalid.`);
  }
  if (!Array.isArray(track.keyframes) || track.keyframes.length === 0) {
    throw new Error(`${label}.keyframes must be non-empty.`);
  }
  let previousRat: Rational | undefined;
  for (const kf of track.keyframes) {
    if (kf === null || typeof kf !== "object"
      || typeof kf.value !== "number" || !Number.isFinite(kf.value)) {
      throw new Error(`${label} keyframe is invalid.`);
    }
    const kfRat = parseExactRationalWire(kf.time, `${label} keyframe time`);
    if (previousRat !== undefined && compareRational(kfRat, previousRat) < 0) {
      throw new Error(`${label} keyframes must be ordered in time.`);
    }
    previousRat = kfRat;
    if (min !== undefined && kf.value < min) throw new Error(`${label} keyframe value must be >= ${min}.`);
    if (max !== undefined && kf.value > max) throw new Error(`${label} keyframe value must be <= ${max}.`);
    if (kf.easing !== undefined) {
      if (typeof kf.easing === "string") {
        if (!["linear", "hold", "ease", "ease-in", "ease-out", "ease-in-out", "equal-power-in", "equal-power-out"].includes(kf.easing)) {
          throw new Error(`${label} keyframe easing is invalid.`);
        }
      } else if (!Array.isArray(kf.easing) || kf.easing.length !== 4
        || !kf.easing.every((v: unknown) => typeof v === "number" && Number.isFinite(v))) {
        throw new Error(`${label} keyframe cubic-bezier easing is invalid.`);
      }
    }
  }
}

function nodeInputs(node: AudioProgramNode): readonly string[] {
  switch (node.kind) {
    case "silence": case "media": case "composition": return [];
    case "restrict": case "automation": return [node.input];
    case "mix": return node.inputs;
    case "process": return Object.values(node.inputs);
  }
}

export function assertAudioProgram(value: AudioProgram): void {
  const visiting = new Set<AudioProgram>(), visited = new Set<AudioProgram>();
  const assertProgram = (program: AudioProgram) => {
    if (visited.has(program)) return;
    if (visiting.has(program)) throw new Error("Audio Program contains a Composition cycle.");
    if (program === null || typeof program !== "object" || Array.isArray(program)) throw new Error("Audio Program must be an object.");
    if (!Number.isSafeInteger(program.sampleRate) || program.sampleRate <= 0 || ![1, 2].includes(program.channels)) {
      throw new Error("Audio Program output sampling is invalid.");
    }
    if (program.nodes[program.root] === undefined) throw new Error(`Audio Program has no root ${program.root}.`);
    visiting.add(program);
    const activeNodes = new Set<string>(), checkedNodes = new Set<string>();
    const visitNode = (id: string) => {
      if (checkedNodes.has(id)) return;
      if (activeNodes.has(id)) throw new Error(`Audio Program contains a cycle at node ${id}.`);
      const node = program.nodes[id];
      if (node === undefined) throw new Error(`Audio Program references missing node ${id}.`);
      activeNodes.add(id);
      for (const inputId of nodeInputs(node)) visitNode(inputId);
      activeNodes.delete(id);
      checkedNodes.add(id);
    };
    visitNode(program.root);
    for (const [id, node] of Object.entries(program.nodes)) {
      if (node.kind === "silence") continue;
      if (node.kind === "media") {
        assertTemporalMap(node.mapping);
        assertExactTemporalValue(node.targetStart, `Audio Program Media ${id} targetStart`);
        assertExactTemporalValue(node.targetRange.start, `Audio Program Media ${id} targetRange.start`);
        assertExactTemporalValue(node.targetRange.end, `Audio Program Media ${id} targetRange.end`);
        if (compareExactTemporalValues(node.targetRange.start, node.targetRange.end) >= 0) {
          throw new Error(`Audio Program Media ${id} targetRange must be non-empty.`);
        }
        continue;
      }
      if (node.kind === "restrict") {
        assertExactTemporalValue(node.range.start, `Audio Program Restrict ${id} start`);
        assertExactTemporalValue(node.range.end, `Audio Program Restrict ${id} end`);
        if (compareExactTemporalValues(node.range.start, node.range.end) >= 0) {
          throw new Error(`Audio Program Restrict ${id} range must be non-empty.`);
        }
        continue;
      }
      if (node.kind === "mix") {
        if (node.inputs.length === 0) throw new Error(`Audio Program Mix ${id} requires at least one input.`);
        continue;
      }
      if (node.kind === "automation") {
        if (node.gain !== undefined) {
          if (typeof node.gain === "number") {
            if (!Number.isFinite(node.gain) || node.gain < 0) throw new Error(`Audio Program Automation ${id}.gain must be finite and >= 0.`);
          } else {
            assertAutomationTrack(node.gain, `Audio Program Automation ${id}.gain`, 0);
          }
        }
        if (node.pan !== undefined) {
          if (typeof node.pan === "number") {
            if (!Number.isFinite(node.pan) || node.pan < -1 || node.pan > 1) throw new Error(`Audio Program Automation ${id}.pan must be in [-1, 1].`);
          } else {
            assertAutomationTrack(node.pan, `Audio Program Automation ${id}.pan`, -1, 1);
          }
        }
        continue;
      }
      if (node.kind === "process") {
        if (Object.keys(node.inputs).length === 0) throw new Error(`Audio Program Process ${id} requires at least one input.`);
        if (typeof node.program.filter !== "string" || node.program.filter.trim().length === 0) {
          throw new Error(`Audio Program Process ${id} requires a non-empty filter.`);
        }
        for (const map of Object.values(node.program.controls)) assertTemporalMap(map);
        continue;
      }
      assertProgram(node.program);
      const [window, basis] = node.mapping.stages;
      const piece = window?.pieces[0];
      assertTemporalMap(node.mapping);
      if (node.mapping.stages.length !== 2 || basis === undefined || window === undefined || window.pieces.length !== 1
        || piece === undefined || !isAffineTemporalMapPiece(piece) || piece.wrap !== undefined
        || piece.rate.numerator !== piece.rate.denominator || compareExactTemporalValues(piece.target.start, exactTemporalZero()) !== 0
        || compareExactTemporalValues(piece.target.end, window.target.duration) !== 0
        || compareExactTemporalValues(node.targetStart, exactTemporalZero()) < 0
        || compareExactTemporalValues(addExactTemporalValues(node.targetStart, window.target.duration), program.domain.duration) > 0
        || compareExactTemporalValues(basis.source.duration, node.program.domain.duration) < 0
        || node.program.sampleRate !== program.sampleRate || node.program.channels !== program.channels) {
        throw new Error(`Audio Program Composition ${node.id} has an invalid read window or output sampling.`);
      }
      let previous = exactTemporalZero();
      for (const at of node.boundaries ?? []) {
        assertExactTemporalValue(at, `Audio Program Composition ${node.id} read boundary`);
        if (compareExactTemporalValues(previous, at) >= 0 || compareExactTemporalValues(at, basis.target.duration) >= 0
          || !basis.pieces.some(candidate => compareExactTemporalValues(candidate.target.start, at) === 0)
          || !basis.pieces.some(candidate => compareExactTemporalValues(candidate.target.end, at) === 0)) {
          throw new Error(`Audio Program Composition ${node.id} requires ordered read boundaries at piece joins.`);
        }
        previous = at;
      }
    }
    visiting.delete(program);
    visited.add(program);
  };
  assertProgram(value);
}

export function sealAudioProgram(value: AudioProgram): AudioProgram {
  assertAudioProgram(value);
  return structuredClone(value);
}
