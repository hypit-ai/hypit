import { addExactTemporalValues, assertExactTemporalValue, assertTemporalMap, compareExactTemporalValues, exactTemporalZero,
  isAffineTemporalMapPiece } from "@hypit/temporal/algebra";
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

function evalAudioKeyframes(kfs: AudioAutomationTrack["keyframes"], t: number): number {
  const first = kfs[0]!;
  if (t <= first.time) return first.value;
  const last = kfs[kfs.length - 1]!;
  if (t >= last.time) return last.value;
  for (let i = 0; i < kfs.length - 1; i += 1) {
    const left = kfs[i]!;
    const right = kfs[i + 1]!;
    if (t < right.time) {
      const span = right.time - left.time;
      if (span <= 0) return right.value;
      if (left.easing === "hold") return left.value;
      return left.value + (right.value - left.value) * evalAudioEasing(left.easing, (t - left.time) / span);
    }
  }
  return last.value;
}

export function evaluateAudioAutomationTrack(track: AudioAutomationTrack, timeSeconds: number): number {
  const kfs = track.keyframes;
  const first = kfs[0]!;
  if (kfs.length === 1 || timeSeconds <= first.time) return first.value;
  const last = kfs[kfs.length - 1]!;
  if (timeSeconds < last.time || track.loop === undefined) return evalAudioKeyframes(kfs, timeSeconds);
  const span = last.time - first.time;
  if (span <= 0) return last.value;
  const elapsed = timeSeconds - first.time;
  if (track.loop === "cycle") {
    const local = ((elapsed % span) + span) % span;
    return evalAudioKeyframes(kfs, first.time + local);
  }
  if (track.loop === "pingpong") {
    const cycle = Math.floor(elapsed / span);
    const rem = elapsed - cycle * span;
    return evalAudioKeyframes(kfs, cycle % 2 === 1 ? last.time - rem : first.time + rem);
  }
  if (track.loop === "offset") {
    const cycle = Math.floor(elapsed / span);
    const rem = elapsed - cycle * span;
    return evalAudioKeyframes(kfs, first.time + rem) + (last.value - first.value) * cycle;
  }
  for (let i = kfs.length - 2; i >= 0; i -= 1) {
    const left = kfs[i]!;
    const segSpan = last.time - left.time;
    if (segSpan > 0) {
      const slope = audioEasingEndSlope(left.easing);
      if (slope === 0) return last.value;
      return last.value + (last.value - left.value) * slope * ((timeSeconds - last.time) / segSpan);
    }
  }
  return last.value;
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
  let previous = Number.NEGATIVE_INFINITY;
  for (const kf of track.keyframes) {
    if (kf === null || typeof kf !== "object" || typeof kf.time !== "number" || !Number.isFinite(kf.time)
      || typeof kf.value !== "number" || !Number.isFinite(kf.value)) {
      throw new Error(`${label} keyframe is invalid.`);
    }
    if (kf.time < previous) throw new Error(`${label} keyframes must be ordered in time.`);
    previous = kf.time;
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
