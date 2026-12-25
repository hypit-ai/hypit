import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertAudioProgram,
  audioTrackCriticalSamplesInRange,
  evaluateAudioAutomationTrack,
  stereoPanMatrix,
  type AudioAutomationTrack,
  type AudioProgram,
  type RenderedAudio,
} from "@hypit/picture-program/audio";
import type { RenderedVisual } from "@hypit/picture-program";
import { videoDeliveryFormatSpec, type PictureAudioFormat, type PictureVideoFormat } from "@hypit/picture-program/video";
import { isWaveformPreviewResolution, type MediaAudioPeaks } from "@hypit/media";
import {
  addExactTemporalValues, compareExactTemporalValues, composeTemporalMaps, exactTemporalRational, exactTemporalZero,
  extrapolateTemporalAffineMapPiece, isAffineTemporalMapPiece, rational, rationalToNumber, subtractExactTemporalValues,
  type ExactTemporalValue, type TemporalMap, type TemporalRange,
} from "@hypit/temporal/algebra";
import { terminateLocalChildGracefully } from "../process-tree.js";
import { prepareAudioCurveRead, renderCurveAudio } from "./audio-curve.js";
import { audioTempo, audioTimeSegments } from "./audio-time.js";
import { pcmClockIndex, pcmSampleIndex } from "./pcm-clock.js";
import { runBoundedMediaProcess } from "./process.js";
import { resolveLocalMediaToolchain, type LocalMediaToolchainOptions } from "./toolchain.js";
import { peakWaveformFilter, readWaveformPeaks } from "./waveform.js";

const MAX_EXPR_SAFE_BIGINT = 1125899906842624n; // 2^50 (exact integer inside IEEE-754 double)

function exactExprTerm(value: ExactTemporalValue): string {
  const r = exactTemporalRational(value);
  const { numerator: n, denominator: d } = r;
  if (n === 0n) return "0";
  if (d === 1n && n >= -MAX_EXPR_SAFE_BIGINT && n <= MAX_EXPR_SAFE_BIGINT) return n.toString();
  if (n >= -MAX_EXPR_SAFE_BIGINT && n <= MAX_EXPR_SAFE_BIGINT && d <= MAX_EXPR_SAFE_BIGINT) {
    return `((${n.toString()})/(${d.toString()}))`;
  }
  return rationalToNumber(r).toPrecision(17);
}

function controlExpression(map: TemporalMap, subject: string, mode: "volume" | "sendcmd" = "volume"): string {
  const domain = map.stages[0]?.target;
  if (domain === undefined) throw new Error(`${subject} has no target clock.`);
  const pieces = audioTimeSegments(map, { start: exactTemporalZero(), end: domain.duration }, subject);
  const last = pieces.at(-1);
  if (last === undefined) throw new Error(`${subject} has no mapped control time.`);
  const timeVar = mode === "sendcmd" ? "T" : "t";
  const comma = mode === "sendcmd" ? "\\\\," : "\\,";
  const branch = (time: ExactTemporalValue, before: string, after: string) =>
    `if(lt(${timeVar}${comma}${exactExprTerm(time)})${comma}${before}${comma}${after})`;
  let expression = exactExprTerm(extrapolateTemporalAffineMapPiece(last, last.target.end));
  for (let index = pieces.length - 1; index >= 0; index -= 1) {
    const piece = pieces[index]!;
    const start = exactExprTerm(piece.target.start);
    const source = exactExprTerm(piece.sourceAtStart);
    const rateExpr = piece.rate.denominator === 1
      ? String(piece.rate.numerator)
      : `((${piece.rate.numerator})/(${piece.rate.denominator}))`;
    expression = branch(piece.target.end, `((${rateExpr})*(${timeVar}-(${start}))+(${source}))`, expression);
    const previous = pieces[index - 1];
    if (previous === undefined || compareExactTemporalValues(previous.target.end, piece.target.start) < 0) {
      const held = previous === undefined ? source : exactExprTerm(extrapolateTemporalAffineMapPiece(previous, previous.target.end));
      expression = branch(piece.target.start, held, expression);
    }
  }
  return expression;
}

function hasCurve(map: TemporalMap): boolean {
  return map.stages.some(stage => stage.pieces.some(piece => !isAffineTemporalMapPiece(piece)));
}

type AudioMediaNode = Extract<AudioProgram["nodes"][string], { kind: "media" }>;

function planAudioMediaRead(mapping: TemporalMap, memberMap: TemporalMap, targetStart: ExactTemporalValue,
  targetRange: TemporalRange, rate: number, subject: string) {
  const selected = mapping.stages.at(-1)?.source;
  const [member, ...rest] = memberMap.stages;
  if (selected === undefined || member === undefined) throw new Error(`${subject} has no readable source clock.`);
  // Each occurrence names its own copy of the accepted Media clock.
  const map = composeTemporalMaps(mapping, { stages: [{ ...member, target: { ...member.target, id: selected.id } }, ...rest] });
  if (hasCurve(map)) {
    try {
      prepareAudioCurveRead(map, targetStart, targetRange, rate);
    } catch (error) {
      throw new Error(`${subject}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return { kind: "curve" as const, map };
  }
  const segments = audioTimeSegments(map, targetRange, subject);
  if (segments.some(segment => segment.rate.numerator <= 0)) throw new Error(`${subject} requires positive source rates.`);
  return { kind: "affine" as const, segments };
}

export function assertLocalAudioMediaReadExecutable(input: {
  readonly mapping: TemporalMap;
  readonly memberMap: TemporalMap;
  readonly targetStart: ExactTemporalValue;
  readonly targetRange: TemporalRange;
  readonly sampleRate: number;
  readonly subject: string;
}): void {
  planAudioMediaRead(input.mapping, input.memberMap, input.targetStart, input.targetRange, input.sampleRate, input.subject);
}

type AudioAutomationEnvelopeTask = {
  readonly rate: number;
  readonly channels: 1 | 2;
  readonly startSample: number;
  readonly sampleCount: number;
  readonly gain: number | AudioAutomationTrack;
  readonly pan: number | AudioAutomationTrack;
  readonly directPath: string;
  readonly crossPath?: string;
};

async function writeAutomationEnvelopeFiles(task: AudioAutomationEnvelopeTask, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const { rate, channels, startSample, sampleCount, gain, pan, directPath, crossPath } = task;
  const rateBig = BigInt(rate);
  const evalGainAtSample = (sampleIdx: number) =>
    Math.max(0, typeof gain === "number" ? gain : evaluateAudioAutomationTrack(gain, rational(BigInt(sampleIdx), rateBig)));
  const evalPanAtSample = (sampleIdx: number) =>
    Math.max(-1, Math.min(1, typeof pan === "number" ? pan : evaluateAudioAutomationTrack(pan, rational(BigInt(sampleIdx), rateBig))));

  // Collect exact sample indices of all keyframe & loop discontinuities so steps never smear across blocks.
  let denseCritical = false;
  const criticalSamples: number[] = [];
  const collectTrackCritical = (track: AudioAutomationTrack) => {
    if (denseCritical) return;
    const res = audioTrackCriticalSamplesInRange(track, startSample, startSample + sampleCount, rate);
    if (res.dense) {
      denseCritical = true;
      return;
    }
    for (let i = 0; i < res.samples.length; i += 1) {
      criticalSamples.push(res.samples[i]!);
    }
  };
  if (typeof gain !== "number") collectTrackCritical(gain);
  if (typeof pan !== "number") collectTrackCritical(pan);
  if (!denseCritical) criticalSamples.sort((a, b) => a - b);

  let critCursor = 0;
  const blockHasCritical = (s0: number, s1: number): boolean => {
    if (denseCritical) return true;
    const lo = s0 - 1;
    const hi = s1 + 1;
    while (critCursor < criticalSamples.length && criticalSamples[critCursor]! < lo) {
      critCursor += 1;
    }
    return critCursor < criticalSamples.length && criticalSamples[critCursor]! <= hi;
  };

  const BLOCK = 64;
  if (crossPath === undefined) {
    const buf = new Float32Array(sampleCount * channels);
    for (let s = 0; s < sampleCount; s += BLOCK) {
      const end = Math.min(sampleCount, s + BLOCK);
      const gs0 = startSample + s;
      const gs1 = startSample + end - 1;
      if (end - s <= 2 || blockHasCritical(gs0, gs1)) {
        for (let i = s; i < end; i += 1) {
          const g = evalGainAtSample(startSample + i);
          if (channels === 1) buf[i] = g;
          else { buf[i * 2] = g; buf[i * 2 + 1] = g; }
        }
      } else {
        const g0 = evalGainAtSample(gs0);
        const g1 = evalGainAtSample(gs1);
        const inv = 1 / (end - 1 - s);
        for (let i = s; i < end; i += 1) {
          const g = g0 + (g1 - g0) * ((i - s) * inv);
          if (channels === 1) buf[i] = g;
          else { buf[i * 2] = g; buf[i * 2 + 1] = g; }
        }
      }
    }
    await writeFile(directPath, Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
    return;
  }

  const dirBuf = new Float32Array(sampleCount * 2);
  const crsBuf = new Float32Array(sampleCount * 2);
  const sampleMatrixAt = (sampleIdx: number): readonly [number, number, number, number] => {
    const g = evalGainAtSample(sampleIdx);
    const [m00, m01, m10, m11] = stereoPanMatrix(evalPanAtSample(sampleIdx));
    return [g * m00, g * m01, g * m10, g * m11];
  };
  for (let s = 0; s < sampleCount; s += BLOCK) {
    const end = Math.min(sampleCount, s + BLOCK);
    const gs0 = startSample + s;
    const gs1 = startSample + end - 1;
    if (end - s <= 2 || blockHasCritical(gs0, gs1)) {
      for (let i = s; i < end; i += 1) {
        const [a, b, c, d] = sampleMatrixAt(startSample + i);
        dirBuf[i * 2] = a;
        dirBuf[i * 2 + 1] = d;
        crsBuf[i * 2] = b;
        crsBuf[i * 2 + 1] = c;
      }
    } else {
      const m0 = sampleMatrixAt(gs0);
      const m1 = sampleMatrixAt(gs1);
      const inv = 1 / (end - 1 - s);
      for (let i = s; i < end; i += 1) {
        const u = (i - s) * inv;
        dirBuf[i * 2] = m0[0] + (m1[0] - m0[0]) * u;
        dirBuf[i * 2 + 1] = m0[3] + (m1[3] - m0[3]) * u;
        crsBuf[i * 2] = m0[1] + (m1[1] - m0[1]) * u;
        crsBuf[i * 2 + 1] = m0[2] + (m1[2] - m0[2]) * u;
      }
    }
  }
  await Promise.all([
    writeFile(directPath, Buffer.from(dirBuf.buffer, dirBuf.byteOffset, dirBuf.byteLength)),
    writeFile(crossPath, Buffer.from(crsBuf.buffer, crsBuf.byteOffset, crsBuf.byteLength)),
  ]);
}

function audioGraph(program: AudioProgram, start: number, end: number, directory?: string,
  compositionFile: (child: AudioProgram) => string = () => ".") {
  const inputArguments: string[] = [];
  const curves: Omit<Parameters<typeof renderCurveAudio>[0], "ffmpeg" | "signal">[] = [];
  const envelopes: AudioAutomationEnvelopeTask[] = [];
  const filters: string[] = [];
  const compiled = new Map<string, string[]>();
  const uses = new Map<string, number>();
  const fullInputs = new Set<string>();
  let serial = 0;
  let nextInput = 0;
  const label = (prefix: string): string => `${prefix}${serial++}`;
  const rate = program.sampleRate;
  const layout = program.channels === 1 ? "mono" : "stereo";
  const format = `aformat=sample_fmts=flt:sample_rates=${rate}:channel_layouts=${layout}`;
  const duration = pcmSampleIndex(program.domain.duration, rate);

  function retainProcessInputs(id: string) {
    if (fullInputs.has(id)) return;
    fullInputs.add(id);
    const node = program.nodes[id]!;
    if (node.kind === "restrict" || node.kind === "automation") retainProcessInputs(node.input);
    if (node.kind === "mix") node.inputs.forEach(retainProcessInputs);
    if (node.kind === "process") Object.values(node.inputs).forEach(retainProcessInputs);
  }

  function countUses(id: string): void {
    const count = uses.get(id) ?? 0;
    uses.set(id, count + 1);
    if (count > 0) return;
    const node = program.nodes[id];
    if (node === undefined) throw new Error(`Audio Program references missing node ${id}.`);
    if (node.kind === "restrict" || node.kind === "automation") countUses(node.input);
    if (node.kind === "mix") node.inputs.forEach(countUses);
    if (node.kind === "process") {
      Object.values(node.inputs).forEach(retainProcessInputs);
      Object.values(node.inputs).forEach(countUses);
    }
  }

  const silence = () => {
    const output = label("silence");
    filters.push(`anullsrc=r=${rate}:cl=${layout},atrim=end_sample=${duration},${format}[${output}]`);
    return output;
  };
  const mix = (inputs: readonly string[]): string => {
    if (inputs.length === 0) return silence();
    if (inputs.length === 1) return inputs[0]!;
    const output = label("mix");
    filters.push(`${inputs.map(input => `[${input}]`).join("")}amix=inputs=${inputs.length}:duration=longest:normalize=0[${output}]`);
    return output;
  };

  const split = (input: string, count: number): string[] => {
    if (count === 1) return [input];
    const outputs = Array.from({ length: count }, () => label("branch"));
    filters.push(`[${input}]asplit=${count}${outputs.map(output => `[${output}]`).join("")}`);
    return outputs;
  };

  const delayed = (sample: number): string[] => sample === 0 ? [] : [`adelay=${sample}S:all=1`];

  function curvedMedia(id: string, node: AudioMediaNode, stream: number, map: TemporalMap) {
    const sourceFirst = pcmSampleIndex(addExactTemporalValues(node.targetStart, node.targetRange.start), rate);
    const sourceLast = pcmSampleIndex(addExactTemporalValues(node.targetStart, node.targetRange.end), rate);
    // Audio Operators can read before or after the requested output interval.
    const full = fullInputs.has(id);
    const first = full ? sourceFirst : Math.max(start, sourceFirst);
    const last = full ? sourceLast : Math.min(end, sourceLast);
    if (last <= first) return silence();
    return curvedInput({ address: node.media.resource.address, stream }, map, node.targetStart, node.targetRange, first, last);
  }

  function curvedInput(source: Parameters<typeof renderCurveAudio>[0]["source"], map: TemporalMap,
    targetStart: ExactTemporalValue, targetRange: TemporalRange, first: number, last: number,
    boundaries?: readonly ExactTemporalValue[]): string {
    const index = nextInput++;
    const destination = join(directory!, `input-${index}.f32`);
    curves.push({ source, rate, channels: program.channels, map, targetStart, targetRange,
      requested: { first, end: last }, destination, ...(boundaries === undefined ? {} : { boundaries }) });
    inputArguments.push("-f", "f32le", "-ar", String(rate), "-ac", String(program.channels), "-i", destination);
    const result = label("curve");
    filters.push(`[${index}:a]${[format, ...delayed(first)].join(",")}[${result}]`);
    return result;
  }

  function compositionInput(id: string, node: Extract<AudioProgram["nodes"][string], { kind: "composition" }>): string {
    const [window, basis] = node.mapping.stages;
    const visibleFirst = pcmSampleIndex(node.targetStart, rate);
    const visibleLast = pcmSampleIndex(addExactTemporalValues(node.targetStart, window!.target.duration), rate);
    const first = fullInputs.has(id) ? visibleFirst : Math.max(start, visibleFirst);
    const last = fullInputs.has(id) ? visibleLast : Math.min(end, visibleLast);
    if (first >= last || pcmSampleIndex(node.program.domain.duration, rate) === 0) return silence();
    const anchor = subtractExactTemporalValues(node.targetStart, window!.pieces[0]!.sourceAtStart);
    const map = { stages: [basis!] };
    const targetRange = { start: exactTemporalZero(), end: basis!.target.duration };
    // Unit reads share the same sample phase and have no stretch kernel.
    if (basis!.pieces.every(piece => isAffineTemporalMapPiece(piece) && piece.wrap === undefined
        && piece.rate.numerator === piece.rate.denominator)) {
      const segments = basis!.pieces.flatMap(piece => {
        const startSample = pcmClockIndex(addExactTemporalValues(anchor, piece.target.start), rate);
        const from = Math.max(startSample, first);
        const to = Math.min(pcmClockIndex(addExactTemporalValues(anchor, piece.target.end), rate), last);
        if (to <= from) return [];
        const sourceFirst = pcmSampleIndex(piece.sourceAtStart, rate) + from - startSample;
        return [{ first: from, sourceFirst, length: to - from }];
      });
      if (segments.length === 0) return silence();
      const index = nextInput++;
      inputArguments.push("-f", "f32le", "-ar", String(rate), "-ac", String(program.channels), "-i", compositionFile(node.program));
      const inputs = split(`${index}:a`, segments.length);
      return mix(segments.map(({ first: from, sourceFirst, length }, i) => {
        const output = label("composition");
        const chain = [format, `atrim=start_sample=${sourceFirst}:end_sample=${sourceFirst + length}`, "asetpts=N/SR/TB", ...delayed(from)];
        filters.push(`[${inputs[i]}]${chain.join(",")}[${output}]`);
        return output;
      }));
    }
    prepareAudioCurveRead(map, anchor, targetRange, rate, node.boundaries);
    return curvedInput({ pcm: compositionFile(node.program) }, map, anchor, targetRange, first, last, node.boundaries);
  }

  function mediaInput(id: string, node: AudioMediaNode): string {
    const subject = `Audio media node ${id}`;
    const audio = node.media.interpretation.audio;
    if (audio === undefined) throw new Error(`${subject} has no selected Audio stream.`);
    const read = planAudioMediaRead(node.mapping, audio.map, node.targetStart, node.targetRange, rate, subject);
    if (read.kind === "curve") return curvedMedia(id, node, audio.streamIndex, read.map);
    const segments = read.segments.flatMap(segment => {
      const first = pcmSampleIndex(addExactTemporalValues(node.targetStart, segment.target.start), rate);
      const last = pcmSampleIndex(addExactTemporalValues(node.targetStart, segment.target.end), rate);
      if (last <= first) return [];
      const length = last - first;
      const sourceStart = pcmSampleIndex(segment.sourceAtStart, rate);
      // Unit-speed reads share exact 1:1 PCM length with the target window to prevent 1-sample phase drift.
      const sourceEnd = segment.rate.numerator === segment.rate.denominator
        ? sourceStart + length
        : pcmSampleIndex(extrapolateTemporalAffineMapPiece(segment, segment.target.end), rate);
      return [{ first, length, sourceStart, sourceEnd, tempo: segment.rate }];
    });
    if (segments.length === 0) return silence();
    const index = nextInput++;
    inputArguments.push("-i", node.media.resource.address);
    const normalized = label("source");
    filters.push(`[${index}:${audio.streamIndex}]asetpts=PTS-STARTPTS,aresample=${rate}:first_pts=0,${format}[${normalized}]`);
    const inputs = split(normalized, segments.length);
    return mix(segments.map(({ first, length, sourceStart, sourceEnd, tempo }, index) => {
      const result = label("media");
      const chain = [
        `atrim=start_sample=${sourceStart}:end_sample=${Math.max(sourceStart + 1, sourceEnd)}`, "asetpts=PTS-STARTPTS",
        ...audioTempo(tempo.numerator, tempo.denominator), `apad=whole_len=${length}`, `atrim=end_sample=${length}`,
        "asetpts=N/SR/TB", ...delayed(first),
      ];
      filters.push(`[${inputs[index]}]${chain.join(",")}[${result}]`);
      return result;
    }));
  }

  function compile(id: string): string {
    const available = compiled.get(id);
    if (available !== undefined) {
      const output = available.shift();
      if (output === undefined) throw new Error(`Audio Program repeats an unallocated use of ${id}.`);
      return output;
    }
    const node = program.nodes[id]!;
    let output: string;
    if (node.kind === "silence") {
      output = silence();
    } else if (node.kind === "media") {
      output = mediaInput(id, node);
    } else if (node.kind === "composition") {
      output = compositionInput(id, node);
    } else if (node.kind === "restrict") {
      const input = compile(node.input);
      const first = pcmSampleIndex(node.range.start, rate);
      const last = pcmSampleIndex(node.range.end, rate);
      output = label("restrict");
      const chain = [
        `apad=whole_len=${last}`, `atrim=start_sample=${first}:end_sample=${last}`, "asetpts=N/SR/TB", ...delayed(first),
      ];
      filters.push(`[${input}]${chain.join(",")}[${output}]`);
    } else if (node.kind === "mix") {
      output = mix(node.inputs.map(compile));
    } else if (node.kind === "automation") {
      const input = compile(node.input);
      const gain = node.gain ?? 1;
      const pan = node.pan ?? 0;
      const gainAnimated = typeof gain !== "number";
      const panAnimated = typeof pan !== "number";
      const hasStereoPan = program.channels === 2 && (panAnimated || pan !== 0);
      if (!gainAnimated && !hasStereoPan) {
        if (gain === 1) {
          output = input;
        } else {
          output = label("auto_gain");
          filters.push(`[${input}]volume=${gain},${format}[${output}]`);
        }
      } else if (!gainAnimated && !panAnimated && hasStereoPan) {
        const [m00, m01, m10, m11] = stereoPanMatrix(pan);
        output = label("auto_pan");
        filters.push(
          `[${input}]pan=stereo|c0=${(gain * m00).toFixed(6)}*c0+${(gain * m01).toFixed(6)}*c1|c1=${(gain * m10).toFixed(6)}*c0+${(gain * m11).toFixed(6)}*c1,${format}[${output}]`,
        );
      } else {
        const envStart = fullInputs.has(id) ? 0 : start;
        const envEnd = fullInputs.has(id) ? Math.max(duration, end) : end;
        const sampleCount = Math.max(1, envEnd - envStart);
        const envChain = [...delayed(envStart), format].join(",");
        if (!hasStereoPan) {
          const envIndex = nextInput++;
          const directPath = join(directory ?? ".", `auto-env-${envIndex}.f32`);
          if (directory !== undefined) {
            envelopes.push({ rate, channels: program.channels, startSample: envStart, sampleCount, gain, pan: 0, directPath });
          }
          inputArguments.push("-f", "f32le", "-ar", String(rate), "-ac", String(program.channels), "-i", directPath);
          const envLabel = label("env");
          output = label("auto");
          filters.push(`[${envIndex}:a]${envChain}[${envLabel}]`);
          filters.push(`[${input}][${envLabel}]amultiply,${format}[${output}]`);
        } else {
          const dirIndex = nextInput++;
          const crsIndex = nextInput++;
          const directPath = join(directory ?? ".", `auto-dir-${dirIndex}.f32`);
          const crossPath = join(directory ?? ".", `auto-crs-${crsIndex}.f32`);
          if (directory !== undefined) {
            envelopes.push({ rate, channels: 2, startSample: envStart, sampleCount, gain, pan, directPath, crossPath });
          }
          inputArguments.push(
            "-f", "f32le", "-ar", String(rate), "-ac", "2", "-i", directPath,
            "-f", "f32le", "-ar", String(rate), "-ac", "2", "-i", crossPath,
          );
          const inA = label("auto_inA");
          const inB = label("auto_inB");
          const envDir = label("auto_envDir");
          const envCrs = label("auto_envCrs");
          const dirOut = label("auto_dir");
          const swp = label("auto_swp");
          const crsOut = label("auto_crs");
          output = label("auto");
          filters.push(`[${input}]asplit=2[${inA}][${inB}]`);
          filters.push(`[${dirIndex}:a]${envChain}[${envDir}]`);
          filters.push(`[${crsIndex}:a]${envChain}[${envCrs}]`);
          filters.push(`[${inA}][${envDir}]amultiply[${dirOut}]`);
          filters.push(`[${inB}]pan=stereo|c0=c1|c1=c0,${format}[${swp}]`);
          filters.push(`[${swp}][${envCrs}]amultiply[${crsOut}]`);
          filters.push(`[${dirOut}][${crsOut}]amix=inputs=2:duration=shortest:normalize=0,${format}[${output}]`);
        }
      }
    } else {
      const processed = label("process_raw");
      const instance = label("inst");
      output = label("process");
      const locals = new Map<string, string>();
      let filter = node.program.filter
        .replaceAll("{{output}}", `[${processed}]`)
        .replaceAll("{{sampleRate}}", String(rate))
        .replaceAll("{{instance}}", instance)
        .replace(/\{\{local:([A-Za-z0-9_]+)\}\}/gu, (_match, name: string) => {
          let scoped = locals.get(name);
          if (scoped === undefined) { scoped = label(`local_${name}`); locals.set(name, scoped); }
          return `[${scoped}]`;
        });
      for (const [name, input] of Object.entries(node.inputs)) filter = filter.replaceAll(`{{input:${name}}}`, `[${compile(input)}]`);
      for (const [name, map] of Object.entries(node.program.controls)) {
        filter = filter
          .replaceAll(`{{control:${name}}}`, controlExpression(map, `Audio process ${id} control ${name}`, "volume"))
          .replaceAll(`{{sendcmd:${name}}}`, controlExpression(map, `Audio process ${id} control ${name}`, "sendcmd"));
      }
      if (/\{\{(?:input|control|sendcmd|output|local|sampleRate|instance):?/u.test(filter)) {
        throw new Error(`Audio process ${id} left unresolved placeholders.`);
      }
      filters.push(filter);
      // Restore canonical sample rate/format after arbitrary DSP filters (e.g. loudnorm internally upsamples to 192 kHz).
      filters.push(`[${processed}]aresample=${rate},${format}[${output}]`);
    }
    const outputs = split(output, uses.get(id)!);
    const first = outputs.shift()!;
    compiled.set(id, outputs);
    return first;
  }

  countUses(program.root);
  const root = compile(program.root);
  filters.push(`[${root}]aresample=${rate}:first_pts=0,apad,atrim=start_sample=${start}:end_sample=${end},asetpts=PTS-STARTPTS[audioOut]`);
  return { inputArguments, filter: filters.join(";"), output: "audioOut", curves, envelopes };
}

type PreparedChildAudio = { readonly path: string; readonly ready: () => Promise<void> };
type PrepareChildAudio = (program: AudioProgram) => PreparedChildAudio;

const filterComplexFileFlagCache = new Map<string, Promise<"-/filter_complex" | "-filter_complex_script">>();

function resolveFilterComplexFileFlag(ffmpegPath: string): Promise<"-/filter_complex" | "-filter_complex_script"> {
  let cached = filterComplexFileFlagCache.get(ffmpegPath);
  if (cached === undefined) {
    cached = runBoundedMediaProcess({
      executable: ffmpegPath,
      argv: ["-hide_banner", "-version"],
      timeoutMs: 10_000,
      maxStdoutBytes: 64 * 1024,
    }).then((bytes) => {
      const firstLine = Buffer.from(bytes).toString("utf8").split(/\r?\n/u, 1)[0] ?? "";
      const match = /ffmpeg version n?(\d+)\./iu.exec(firstLine);
      const major = match === null ? 7 : Number(match[1]);
      // FFmpeg 7.0+ supports `-/filter_complex <file>`; FFmpeg 8.0+ removed `-filter_complex_script`.
      return major >= 7 ? "-/filter_complex" : "-filter_complex_script";
    }, () => "-/filter_complex");
    filterComplexFileFlagCache.set(ffmpegPath, cached);
  }
  return cached;
}

export type PreparedAudioGraph = ReturnType<typeof audioGraph> & {
  /**
   * Build the FFmpeg filtergraph arguments backed by a scratch file owned by this graph scope,
   * avoiding OS command-line length limits (e.g. Windows 32 KiB `CreateProcessW`) on large mixes.
   */
  filterArguments(filter?: string): Promise<readonly [string, string]>;
};

function attachFilterArguments(
  graph: ReturnType<typeof audioGraph>,
  ensureDirectory: () => Promise<string>,
  ffmpegPath: string,
  signal: AbortSignal | undefined,
): PreparedAudioGraph {
  let scriptSerial = 0;
  return {
    ...graph,
    async filterArguments(filter = graph.filter): Promise<readonly [string, string]> {
      signal?.throwIfAborted();
      const [dir, flag] = await Promise.all([
        ensureDirectory(),
        resolveFilterComplexFileFlag(ffmpegPath),
      ]);
      signal?.throwIfAborted();
      const scriptPath = join(dir, `filtergraph-${++scriptSerial}.txt`);
      await writeFile(scriptPath, filter, "utf8");
      return [flag, scriptPath] as const;
    },
  };
}

export const previewChildAudioBytes = 256 * 1024 * 1024;

/** One closed Audio Programme snapshot owns this directory and its child mixes. */
export function childAudioPreparation(directory: string, ffmpeg: string, signal: AbortSignal | undefined, limit?: number) {
  const children = new Map<AudioProgram, PreparedChildAudio>();
  const pending = new Set<Promise<void>>();
  let serial = 0;
  let retained = 0;
  const select = (program: AudioProgram, fallback?: PrepareChildAudio): PreparedChildAudio => {
    const cached = children.get(program);
    if (cached !== undefined) return cached;
    const frames = pcmSampleIndex(program.domain.duration, program.sampleRate);
    const bytes = frames * program.channels * 4;
    if (limit !== undefined && retained + bytes > limit) return fallback!(program);
    const path = join(directory, `composition-${++serial}.f32`);
    let preparation: Promise<void> | undefined;
    const result = { path, ready: () => preparation ??= begin() };
    const begin = (): Promise<void> => {
      const task = (async () => {
        try {
          signal?.throwIfAborted();
          const scratch = await mkdtemp(join(directory, "child-"));
          const dependencies = childAudioPreparation(scratch, ffmpeg, signal);
          try {
            const graph = attachFilterArguments(
              await prepareAudioGraph(program, 0, frames, scratch, ffmpeg, signal,
                child => select(child, dependencies.select)),
              async () => scratch,
              ffmpeg,
              signal,
            );
            await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...graph.inputArguments,
              ...(await graph.filterArguments()), "-map", `[${graph.output}]`, "-c:a", "pcm_f32le",
              "-ar", String(program.sampleRate), "-ac", String(program.channels), "-f", "f32le", path], signal);
          } finally {
            await dependencies.drain();
            await rm(scratch, { recursive: true, force: true });
          }
        } catch (error) {
          try { await rm(path, { force: true }); } finally {
            children.delete(program);
            retained -= bytes;
          }
          throw error;
        }
      })();
      pending.add(task);
      void task.then(() => pending.delete(task), () => pending.delete(task));
      return task;
    };
    children.set(program, result);
    retained += bytes;
    return result;
  };
  return { select, drain: () => Promise.allSettled(pending) };
}

async function prepareAudioGraph(program: AudioProgram, first: number, last: number, directory: string, ffmpeg: string,
  signal: AbortSignal | undefined, child: PrepareChildAudio): Promise<ReturnType<typeof audioGraph>> {
  signal?.throwIfAborted();
  const required = new Set<PreparedChildAudio>();
  const graph = audioGraph(program, first, last, directory, source => {
    const entry = child(source);
    required.add(entry);
    return entry.path;
  });
  for (const entry of required) await awaitAudioPreparation(entry.ready(), signal);
  for (const input of graph.curves) await renderCurveAudio({ ...input, ffmpeg, ...(signal === undefined ? {} : { signal }) });
  for (const envelope of graph.envelopes) await writeAutomationEnvelopeFiles(envelope, signal);
  return graph;
}

function awaitAudioPreparation(task: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return task;
  return new Promise((resolve, reject) => {
    const release = () => signal.removeEventListener("abort", abort);
    const abort = () => { release(); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void task.then(() => { release(); resolve(); }, error => { release(); reject(error); });
  });
}

export async function withAudioGraph<T>(program: AudioProgram, first: number, last: number, ffmpeg: string, signal: AbortSignal | undefined,
  execute: (graph: PreparedAudioGraph) => Promise<T>,
  preview?: ReturnType<typeof childAudioPreparation>): Promise<T> {
  const requiresScratch = Object.values(program.nodes).some(node => node.kind === "composition"
    || (node.kind === "automation"
      && ((node.gain !== undefined && typeof node.gain !== "number")
        || (node.pan !== undefined && typeof node.pan !== "number")))
    || node.kind === "media" && (hasCurve(node.mapping)
      || (node.media.interpretation.audio !== undefined && hasCurve(node.media.interpretation.audio.map))));
  let directory: string | undefined;
  const ensureDirectory = async (): Promise<string> => {
    if (directory === undefined) directory = await mkdtemp(join(tmpdir(), "hypit-audio-"));
    return directory;
  };
  let invocation: ReturnType<typeof childAudioPreparation> | undefined;
  try {
    let rawGraph: ReturnType<typeof audioGraph>;
    if (!requiresScratch) {
      rawGraph = audioGraph(program, first, last);
    } else {
      const dir = await ensureDirectory();
      invocation = childAudioPreparation(dir, ffmpeg, signal);
      const select: PrepareChildAudio = child => preview?.select(child, invocation!.select) ?? invocation!.select(child);
      rawGraph = await prepareAudioGraph(program, first, last, dir, ffmpeg, signal, select);
    }
    return await execute(attachFilterArguments(rawGraph, ensureDirectory, ffmpeg, signal));
  } finally {
    await invocation?.drain();
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  }
}

async function run(executable: string, args: readonly string[], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const child = spawn(executable, [...args], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let diagnostic = "";
  child.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString("utf8"); });
  const abort = () => { void terminateLocalChildGracefully(child); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const [code] = await once(child, "exit") as [number | null];
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`FFmpeg failed (${code ?? "signal"}): ${diagnostic.trim()}`);
  } finally {
    signal?.removeEventListener("abort", abort);
    await terminateLocalChildGracefully(child);
  }
}

export function audioInterval(program: AudioProgram, range?: TemporalRange) {
  assertAudioProgram(program);
  const zero = exactTemporalZero();
  const duration = program.domain.duration;
  const { start, end } = range ?? { start: zero, end: duration };
  if (compareExactTemporalValues(start, zero) < 0 || compareExactTemporalValues(end, duration) > 0
    || compareExactTemporalValues(start, end) >= 0) throw new Error("Audio render range is outside the Programme.");
  const first = pcmSampleIndex(start, program.sampleRate);
  const last = pcmSampleIndex(end, program.sampleRate);
  if (first >= last) throw new Error("Audio render interval has no samples.");
  return { first, last };
}

/** Plan the requested Local Audio execution before opening processes or output files. */
export function assertLocalAudioProgramExecutable(program: AudioProgram, range?: TemporalRange): void {
  const { first, last } = audioInterval(program, range);
  const validated = new Set<AudioProgram>();
  const validate = (current: AudioProgram, from: number, to: number) => {
    if (validated.has(current)) return;
    validated.add(current);
    audioGraph(current, from, to, ".", child => {
      const end = pcmSampleIndex(child.domain.duration, child.sampleRate);
      if (end > 0) validate(child, 0, end);
      return ".";
    });
  };
  validate(program, first, last);
}

export type LocalAudioFormatSpec = {
  readonly codec: string;
  readonly mediaType: string;
  readonly extension: string;
  readonly outputArgs: readonly string[];
};

export function resolveLocalAudioFormatSpec(
  format: PictureAudioFormat = "wav-16",
  destination = "",
  bitrateKbps?: number,
): LocalAudioFormatSpec {
  const kbps = bitrateKbps === undefined ? undefined : Math.max(32, Math.min(512, Math.round(bitrateKbps)));
  switch (format) {
    case "wav-16":
      return { codec: "pcm_s16le", mediaType: "audio/wav", extension: ".wav", outputArgs: ["-c:a", "pcm_s16le", "-f", "wav"] };
    case "wav-24":
      return { codec: "pcm_s24le", mediaType: "audio/wav", extension: ".wav", outputArgs: ["-c:a", "pcm_s24le", "-f", "wav"] };
    case "flac":
      return { codec: "flac", mediaType: "audio/flac", extension: ".flac", outputArgs: ["-c:a", "flac", "-f", "flac"] };
    case "mp3":
      return { codec: "mp3", mediaType: "audio/mpeg", extension: ".mp3", outputArgs: ["-c:a", "libmp3lame", "-b:a", `${kbps ?? 320}k`, "-f", "mp3"] };
    case "aac": {
      const adts = destination.toLowerCase().endsWith(".aac");
      return adts
        ? { codec: "aac", mediaType: "audio/aac", extension: ".aac", outputArgs: ["-c:a", "aac", "-b:a", `${kbps ?? 256}k`, "-f", "adts"] }
        : { codec: "aac", mediaType: "audio/mp4", extension: ".m4a", outputArgs: ["-c:a", "aac", "-b:a", `${kbps ?? 256}k`, "-movflags", "+faststart", "-f", "mp4"] };
    }
  }
}

export async function renderAudioProgramLocally(input: {
  readonly program: AudioProgram;
  readonly destination: string;
  readonly format?: PictureAudioFormat;
  readonly bitrateKbps?: number;
  readonly ffmpegPath?: string;
  readonly signal?: AbortSignal;
  readonly range?: TemporalRange;
}): Promise<RenderedAudio> {
  const { first, last } = audioInterval(input.program, input.range);
  const ffmpeg = input.ffmpegPath ?? "ffmpeg";
  const spec = resolveLocalAudioFormatSpec(input.format, input.destination, input.bitrateKbps);
  await withAudioGraph(input.program, first, last, ffmpeg, input.signal, async graph => run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y",
    ...graph.inputArguments, ...(await graph.filterArguments()), "-map", `[${graph.output}]`,
    ...spec.outputArgs, "-ar", String(input.program.sampleRate), "-ac", String(input.program.channels), input.destination], input.signal));
  const information = await stat(input.destination);
  return { resource: { address: input.destination, mediaType: spec.mediaType, size: information.size },
    sampleRate: input.program.sampleRate, channels: input.program.channels,
    sampleFrames: last - first };
}

/** Prepare a bounded Wave buffer on the same sample grid as delivery (stateless fallback when no AudioMixdownStore is attached). */
export async function renderAudioProgramBufferLocally(input: {
  readonly program: AudioProgram;
  readonly range: TemporalRange;
  readonly tools: LocalMediaToolchainOptions;
  readonly signal: AbortSignal;
}): Promise<Uint8Array> {
  return await renderAudioBuffer(input.program, input.range, resolveLocalMediaToolchain(input.tools).ffmpegPath, input.signal);
}

export function buildPcmWavHeader(
  dataBytes: number,
  sampleRate: number,
  channels: number,
  bitsPerSample: 16 | 24,
): Uint8Array {
  const bytesPerSample = bitsPerSample / 8;
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  header.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, Math.min(0xffffffff, 36 + dataBytes), true);
  header.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  header.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, bitsPerSample, true);
  header.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, Math.min(0xffffffff, dataBytes), true);
  return header;
}

export function quantizeF32ToS16(f32Bytes: Uint8Array): Uint8Array {
  const count = Math.floor(f32Bytes.byteLength / 4);
  const src = new DataView(f32Bytes.buffer, f32Bytes.byteOffset, count * 4);
  const out = new Uint8Array(count * 2);
  const dst = new DataView(out.buffer);
  for (let i = 0; i < count; i += 1) {
    const raw = src.getFloat32(i * 4, true);
    const clamped = Number.isFinite(raw) ? (raw < -1 ? -1 : raw > 1 ? 1 : raw) : 0;
    const scaled = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    const q = scaled < -32768 ? -32768 : scaled > 32767 ? 32767 : scaled;
    dst.setInt16(i * 2, q, true);
  }
  return out;
}

export function quantizeF32ToS24(f32Bytes: Uint8Array): Uint8Array {
  const count = Math.floor(f32Bytes.byteLength / 4);
  const src = new DataView(f32Bytes.buffer, f32Bytes.byteOffset, count * 4);
  const out = new Uint8Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const raw = src.getFloat32(i * 4, true);
    const clamped = Number.isFinite(raw) ? (raw < -1 ? -1 : raw > 1 ? 1 : raw) : 0;
    const scaled = clamped < 0 ? Math.round(clamped * 8388608) : Math.round(clamped * 8388607);
    const q = scaled < -8388608 ? -8388608 : scaled > 8388607 ? 8388607 : scaled;
    const o = i * 3;
    out[o] = q & 0xff;
    out[o + 1] = (q >> 8) & 0xff;
    out[o + 2] = (q >> 16) & 0xff;
  }
  return out;
}

export function buildPcm16Wav(pcmSlice: Uint8Array, sampleRate: number, channels: number): Uint8Array {
  const dataBytes = pcmSlice.byteLength;
  const out = new Uint8Array(44 + dataBytes);
  out.set(buildPcmWavHeader(dataBytes, sampleRate, channels, 16), 0);
  out.set(pcmSlice, 44);
  return out;
}

async function renderAudioBuffer(program: AudioProgram, range: TemporalRange, ffmpegPath: string, signal: AbortSignal): Promise<Uint8Array> {
  const { first, last } = audioInterval(program, range);
  if (last - first > 10 * program.sampleRate) throw new Error("Audio buffer range exceeds ten seconds.");
  return await withAudioGraph(program, first, last, ffmpegPath, signal, async graph => runBoundedMediaProcess({
    executable: ffmpegPath,
    argv: ["-hide_banner", "-loglevel", "error", "-nostdin", ...graph.inputArguments,
      ...(await graph.filterArguments()), "-map", `[${graph.output}]`,
      "-c:a", "pcm_s16le", "-ar", String(program.sampleRate), "-ac", String(program.channels), "-f", "wav", "pipe:1"],
    timeoutMs: 15_000, maxStdoutBytes: (last - first) * program.channels * 2 + 4096, signal,
  }));
}

/** Measure the same mix and sample clock used by playback and delivery. */
export async function readAudioProgramWaveformPeaksLocally(input: {
  readonly program: AudioProgram;
  readonly range: TemporalRange;
  readonly samplesPerPeak: number;
  readonly tools: LocalMediaToolchainOptions;
  readonly signal: AbortSignal;
}): Promise<MediaAudioPeaks> {
  const { program, range, samplesPerPeak, tools, signal } = input;
  if (!isWaveformPreviewResolution(samplesPerPeak)) throw new Error("Programme waveform requires a supported PCM resolution.");
  const { first, last } = audioInterval(program, range);
  const { ffmpegPath } = resolveLocalMediaToolchain(tools);
  return await withAudioGraph(program, first, last, ffmpegPath, signal, graph => readWaveformPeaks({
    executable: ffmpegPath, signal,
    sampleRate: program.sampleRate, sampleCount: last - first, samplesPerPeak,
    argumentsForFilter: async envelope => ["-hide_banner", "-loglevel", "error", "-nostdin", ...graph.inputArguments,
      ...(await graph.filterArguments(`${graph.filter};[${graph.output}]${envelope}[peaks]`)), "-map", "[peaks]", "-f", "null", "-"],
  }));
}

/** Sample the same bounded mix and Programme clock as audio delivery, then derive peak pixels. */
export async function renderAudioProgramWaveformLocally(input: {
  readonly program: AudioProgram;
  readonly range: TemporalRange;
  readonly width: number;
  readonly height: number;
  readonly tools?: LocalMediaToolchainOptions;
  readonly signal?: AbortSignal;
}): Promise<Uint8Array> {
  const { first, last } = audioInterval(input.program, input.range);
  if (last - first > 120 * input.program.sampleRate) throw new Error("Programme waveform range exceeds 120 seconds.");
  const waveform = peakWaveformFilter(input.width, input.height);
  const { ffmpegPath } = resolveLocalMediaToolchain(input.tools);
  const bytes = await withAudioGraph(input.program, first, last, ffmpegPath, input.signal, async graph => runBoundedMediaProcess({
    executable: ffmpegPath,
    argv: ["-hide_banner", "-loglevel", "error", "-nostdin", ...graph.inputArguments,
      ...(await graph.filterArguments(`${graph.filter};[${graph.output}]${waveform}[peaks]`)), "-map", "[peaks]",
      "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
    timeoutMs: 90_000, maxStdoutBytes: 8 * 1024 * 1024,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  }));
  if (bytes.byteLength === 0) throw new Error("Programme waveform produced no image.");
  return bytes;
}

export async function muxLocalVideo(input: {
  readonly visual: RenderedVisual;
  readonly audio?: RenderedAudio;
  readonly format?: PictureVideoFormat;
  readonly destination: string;
  readonly ffmpegPath?: string;
  readonly signal?: AbortSignal;
}): Promise<import("@hypit/media").MediaResource> {
  const spec = videoDeliveryFormatSpec(input.format ?? "mp4");
  const audioArgs = input.audio === undefined || !spec.supportsAudio
    ? ["-an"]
    : spec.audioCodec === "pcm_s24le"
      ? ["-map", "1:a:0", "-c:a", "pcm_s24le"]
      : spec.audioCodec === "libopus"
        ? ["-map", "1:a:0", "-c:a", "libopus", "-b:a", "192k"]
        : ["-map", "1:a:0", "-c:a", "aac"];
  const containerArgs = spec.faststart ? ["-movflags", "+faststart"] : [];
  await run(input.ffmpegPath ?? "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", input.visual.resource.address,
    ...(input.audio === undefined || !spec.supportsAudio ? [] : ["-i", input.audio.resource.address]), "-map", "0:v:0",
    ...audioArgs,
    "-c:v", "copy", ...containerArgs, input.destination], input.signal);
  const information = await stat(input.destination);
  return { address: input.destination, mediaType: spec.mediaType, size: information.size };
}
