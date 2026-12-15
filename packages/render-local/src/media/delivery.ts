import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertAudioProgram,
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
  addExactTemporalValues, compareExactTemporalValues, composeTemporalMaps, exactTemporalZero,
  extrapolateTemporalAffineMapPiece, isAffineTemporalMapPiece, subtractExactTemporalValues, type ExactTemporalValue, type TemporalMap, type TemporalRange,
} from "@hypit/temporal/algebra";
import { prepareAudioCurveRead, renderCurveAudio } from "./audio-curve.js";
import { audioTempo, audioTimeSegments } from "./audio-time.js";
import { pcmClockIndex, pcmSampleIndex } from "./pcm-clock.js";
import { runBoundedMediaProcess } from "./process.js";
import { resolveLocalMediaToolchain, type LocalMediaToolchainOptions } from "./toolchain.js";
import { peakWaveformFilter, readWaveformPeaks } from "./waveform.js";

const seconds = (value: ExactTemporalValue): number => Number(BigInt(value.ticks))
  * value.timeBase.numerator / value.timeBase.denominator;
function controlExpression(map: TemporalMap, subject: string, mode: "volume" | "sendcmd" = "volume"): string {
  const domain = map.stages[0]?.target;
  if (domain === undefined) throw new Error(`${subject} has no target clock.`);
  const pieces = audioTimeSegments(map, { start: exactTemporalZero(), end: domain.duration }, subject);
  const last = pieces.at(-1);
  if (last === undefined) throw new Error(`${subject} has no mapped control time.`);
  const timeVar = mode === "sendcmd" ? "T" : "t";
  const comma = mode === "sendcmd" ? "\\\\," : "\\,";
  const branch = (time: ExactTemporalValue, before: string, after: string) =>
    `if(lt(${timeVar}${comma}${seconds(time)})${comma}${before}${comma}${after})`;
  let expression = String(seconds(extrapolateTemporalAffineMapPiece(last, last.target.end)));
  for (let index = pieces.length - 1; index >= 0; index -= 1) {
    const piece = pieces[index]!;
    const start = seconds(piece.target.start);
    const source = seconds(piece.sourceAtStart);
    const rate = piece.rate.numerator / piece.rate.denominator;
    expression = branch(piece.target.end, `((${rate})*(${timeVar}-(${start}))+(${source}))`, expression);
    const previous = pieces[index - 1];
    if (previous === undefined || compareExactTemporalValues(previous.target.end, piece.target.start) < 0) {
      const held = previous === undefined ? source : seconds(extrapolateTemporalAffineMapPiece(previous, previous.target.end));
      expression = branch(piece.target.start, String(held), expression);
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
  readonly sampleCount: number;
  readonly gain: number | AudioAutomationTrack;
  readonly pan: number | AudioAutomationTrack;
  readonly directPath: string;
  readonly crossPath?: string;
};

async function writeAutomationEnvelopeFiles(task: AudioAutomationEnvelopeTask, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const { rate, channels, sampleCount, gain, pan, directPath, crossPath } = task;
  const evalGain = (t: number) => Math.max(0, typeof gain === "number" ? gain : evaluateAudioAutomationTrack(gain, t));
  const evalPan = (t: number) => Math.max(-1, Math.min(1, typeof pan === "number" ? pan : evaluateAudioAutomationTrack(pan, t)));

  // Collect explicit step/keyframe boundaries and loop periods so discontinuities never smear across blocks.
  const criticalTimes: number[] = [];
  const loopTracks: AudioAutomationTrack[] = [];
  if (typeof gain !== "number") {
    for (const kf of gain.keyframes) criticalTimes.push(kf.time);
    if (gain.loop !== undefined && gain.keyframes.length >= 2) loopTracks.push(gain);
  }
  if (typeof pan !== "number") {
    for (const kf of pan.keyframes) criticalTimes.push(kf.time);
    if (pan.loop !== undefined && pan.keyframes.length >= 2) loopTracks.push(pan);
  }
  criticalTimes.sort((a, b) => a - b);
  const blockHasCritical = (t0: number, t1: number): boolean => {
    for (const ct of criticalTimes) {
      if (ct >= t0 && ct <= t1) return true;
      if (ct > t1) break;
    }
    for (const track of loopTracks) {
      const firstT = track.keyframes[0]!.time;
      const lastT = track.keyframes[track.keyframes.length - 1]!.time;
      const span = lastT - firstT;
      if (span > 0 && t1 >= lastT) {
        if (Math.floor((Math.max(t0, firstT) - firstT) / span) !== Math.floor((t1 - firstT) / span)) return true;
      }
    }
    return false;
  };

  const BLOCK = 64;
  if (crossPath === undefined) {
    const buf = new Float32Array(sampleCount * channels);
    for (let s = 0; s < sampleCount; s += BLOCK) {
      const end = Math.min(sampleCount, s + BLOCK);
      const t0 = s / rate;
      const t1 = (end - 1) / rate;
      if (end - s <= 2 || blockHasCritical(t0, t1)) {
        for (let i = s; i < end; i += 1) {
          const g = evalGain(i / rate);
          if (channels === 1) buf[i] = g;
          else { buf[i * 2] = g; buf[i * 2 + 1] = g; }
        }
      } else {
        const g0 = evalGain(t0);
        const g1 = evalGain(t1);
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
  const sampleMatrix = (t: number): readonly [number, number, number, number] => {
    const g = evalGain(t);
    const [m00, m01, m10, m11] = stereoPanMatrix(evalPan(t));
    return [g * m00, g * m01, g * m10, g * m11];
  };
  for (let s = 0; s < sampleCount; s += BLOCK) {
    const end = Math.min(sampleCount, s + BLOCK);
    const t0 = s / rate;
    const t1 = (end - 1) / rate;
    if (end - s <= 2 || blockHasCritical(t0, t1)) {
      for (let i = s; i < end; i += 1) {
        const [a, b, c, d] = sampleMatrix(i / rate);
        dirBuf[i * 2] = a;
        dirBuf[i * 2 + 1] = d;
        crsBuf[i * 2] = b;
        crsBuf[i * 2 + 1] = c;
      }
    } else {
      const m0 = sampleMatrix(t0);
      const m1 = sampleMatrix(t1);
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
      const sourceStart = pcmSampleIndex(segment.sourceAtStart, rate);
      const sourceEnd = pcmSampleIndex(extrapolateTemporalAffineMapPiece(segment, segment.target.end), rate);
      return [{ first, length: last - first, sourceStart, sourceEnd, tempo: segment.rate }];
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
        const sampleCount = Math.max(1, Math.max(duration, end));
        if (!hasStereoPan) {
          const envIndex = nextInput++;
          const directPath = join(directory ?? ".", `auto-env-${envIndex}.f32`);
          if (directory !== undefined) {
            envelopes.push({ rate, channels: program.channels, sampleCount, gain, pan: 0, directPath });
          }
          inputArguments.push("-f", "f32le", "-ar", String(rate), "-ac", String(program.channels), "-i", directPath);
          const envLabel = label("env");
          output = label("auto");
          filters.push(`[${envIndex}:a]${format}[${envLabel}]`);
          filters.push(`[${input}][${envLabel}]amultiply,${format}[${output}]`);
        } else {
          const dirIndex = nextInput++;
          const crsIndex = nextInput++;
          const directPath = join(directory ?? ".", `auto-dir-${dirIndex}.f32`);
          const crossPath = join(directory ?? ".", `auto-crs-${crsIndex}.f32`);
          if (directory !== undefined) {
            envelopes.push({ rate, channels: 2, sampleCount, gain, pan, directPath, crossPath });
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
          filters.push(`[${dirIndex}:a]${format}[${envDir}]`);
          filters.push(`[${crsIndex}:a]${format}[${envCrs}]`);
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

const previewChildAudioBytes = 256 * 1024 * 1024;

/** One closed Audio Programme snapshot owns this directory and its child mixes. */
function childAudioPreparation(directory: string, ffmpeg: string, signal: AbortSignal | undefined, limit?: number) {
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
            const graph = await prepareAudioGraph(program, 0, frames, scratch, ffmpeg, signal,
              child => select(child, dependencies.select));
            await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...graph.inputArguments,
              "-filter_complex", graph.filter, "-map", `[${graph.output}]`, "-c:a", "pcm_f32le",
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

async function withAudioGraph<T>(program: AudioProgram, first: number, last: number, ffmpeg: string, signal: AbortSignal | undefined,
  execute: (graph: ReturnType<typeof audioGraph>) => Promise<T>,
  preview?: ReturnType<typeof childAudioPreparation>): Promise<T> {
  const requiresScratch = Object.values(program.nodes).some(node => node.kind === "composition"
    || (node.kind === "automation"
      && ((node.gain !== undefined && typeof node.gain !== "number")
        || (node.pan !== undefined && typeof node.pan !== "number")))
    || node.kind === "media" && (hasCurve(node.mapping)
      || (node.media.interpretation.audio !== undefined && hasCurve(node.media.interpretation.audio.map))));
  if (!requiresScratch) return await execute(audioGraph(program, first, last));
  const directory = await mkdtemp(join(tmpdir(), "hypit-audio-"));
  const invocation = childAudioPreparation(directory, ffmpeg, signal);
  try {
    const select: PrepareChildAudio = child => preview?.select(child, invocation.select) ?? invocation.select(child);
    return await execute(await prepareAudioGraph(program, first, last, directory, ffmpeg, signal, select));
  } finally {
    await invocation.drain();
    await rm(directory, { recursive: true, force: true });
  }
}

async function run(executable: string, args: readonly string[], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const process = spawn(executable, [...args], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let diagnostic = "";
  process.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString("utf8"); });
  const abort = () => process.kill("SIGTERM");
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const [code] = await once(process, "exit") as [number | null];
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`FFmpeg failed (${code ?? "signal"}): ${diagnostic.trim()}`);
  } finally { signal?.removeEventListener("abort", abort); }
}

function audioInterval(program: AudioProgram, range?: TemporalRange) {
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
  await withAudioGraph(input.program, first, last, ffmpeg, input.signal, graph => run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y",
    ...graph.inputArguments, "-filter_complex", graph.filter, "-map", `[${graph.output}]`,
    ...spec.outputArgs, "-ar", String(input.program.sampleRate), "-ac", String(input.program.channels), input.destination], input.signal));
  const information = await stat(input.destination);
  return { resource: { address: input.destination, mediaType: spec.mediaType, size: information.size },
    sampleRate: input.program.sampleRate, channels: input.program.channels,
    sampleFrames: last - first };
}

/** Prepare a bounded Wave buffer on the same sample grid as delivery. */
export async function renderAudioProgramBufferLocally(input: {
  readonly program: AudioProgram;
  readonly range: TemporalRange;
  readonly tools: LocalMediaToolchainOptions;
  readonly signal: AbortSignal;
}): Promise<Uint8Array> {
  return await renderAudioBuffer(input.program, input.range, resolveLocalMediaToolchain(input.tools).ffmpegPath, input.signal);
}

export type LocalAudioProgramBuffer = {
  read(range: TemporalRange, signal: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
};

/** Cap progressive in-memory master preview PCM buffer (~11 minutes at 48 kHz stereo s16le). */
const MAX_STREAMED_MASTER_PCM_BYTES = 128 * 1024 * 1024;

function buildPcm16Wav(pcmSlice: Uint8Array, sampleRate: number, channels: number): Uint8Array {
  const dataBytes = pcmSlice.byteLength;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + dataBytes, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  out.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  out.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, dataBytes, true);
  out.set(pcmSlice, 44);
  return out;
}

/**
 * Share rendered master audio between bounded preview reads of the same compiled programme.
 * For timelines fitting within `MAX_STREAMED_MASTER_PCM_BYTES`, runs ONE single progressive
 * streaming FFmpeg pass (`0 -> duration`) into a shared PCM buffer so every subsequent chunk
 * and seek resolves from RAM in <1ms instead of re-evaluating the full DSP graph per 4s chunk.
 */
export function openLocalAudioProgramBuffer(program: AudioProgram, tools: LocalMediaToolchainOptions): LocalAudioProgramBuffer {
  assertAudioProgram(program);
  const ffmpeg = resolveLocalMediaToolchain(tools).ffmpegPath;
  const lifetime = new AbortController();
  const readers = new Set<Promise<Uint8Array>>();
  const nested = Object.values(program.nodes).some(node => node.kind === "composition");
  const bytesPerFrame = program.channels * 2;
  const totalSamples = pcmSampleIndex(program.domain.duration, program.sampleRate);
  const totalBytes = totalSamples * bytesPerFrame;
  const useMasterStream = totalSamples > 0 && totalBytes <= MAX_STREAMED_MASTER_PCM_BYTES;
  let preview: Promise<{ directory: string; pool: ReturnType<typeof childAudioPreparation> }> | undefined;
  let closing: Promise<void> | undefined;

  type StreamWaiter = {
    readonly needBytes: number;
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
  };
  let masterPcm: Uint8Array | undefined;
  let masterWrittenBytes = 0;
  let masterDone = false;
  let masterError: unknown = null;
  let masterTask: Promise<void> | undefined;
  const streamWaiters = new Set<StreamWaiter>();

  const flushWaiters = () => {
    for (const waiter of [...streamWaiters]) {
      if (masterError !== null) {
        streamWaiters.delete(waiter);
        waiter.reject(masterError);
      } else if (masterDone || masterWrittenBytes >= waiter.needBytes) {
        streamWaiters.delete(waiter);
        waiter.resolve();
      }
    }
  };

  const ensureMasterStream = (): void => {
    if (!useMasterStream || masterTask !== undefined || lifetime.signal.aborted) return;
    masterPcm = new Uint8Array(totalBytes);
    masterWrittenBytes = 0;
    masterDone = false;
    masterError = null;
    const pcm = masterPcm;
    const runTask = (async () => {
      try {
        if (nested) {
          preview ??= mkdtemp(join(tmpdir(), "hypit-audio-preview-"))
            .then(directory => ({ directory, pool: childAudioPreparation(directory, ffmpeg, lifetime.signal, previewChildAudioBytes) }))
            .catch(error => { preview = undefined; throw error; });
        }
        const prepared = await preview;
        lifetime.signal.throwIfAborted();
        await withAudioGraph(program, 0, totalSamples, ffmpeg, lifetime.signal, async (graph) => {
          lifetime.signal.throwIfAborted();
          await new Promise<void>((resolve, reject) => {
            const child = spawn(ffmpeg, [
              "-hide_banner", "-loglevel", "error", "-nostdin",
              ...graph.inputArguments,
              "-filter_complex", graph.filter,
              "-map", `[${graph.output}]`,
              "-c:a", "pcm_s16le",
              "-ar", String(program.sampleRate),
              "-ac", String(program.channels),
              "-f", "s16le",
              "pipe:1",
            ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
            let diagnostic = "";
            let settled = false;
            const cleanup = () => { lifetime.signal.removeEventListener("abort", onAbort); };
            const onAbort = () => {
              try { child.kill("SIGTERM"); } catch { /* ignore */ }
              if (!settled) {
                settled = true;
                cleanup();
                reject(lifetime.signal.reason ?? new DOMException("Audio stream aborted.", "AbortError"));
              }
            };
            lifetime.signal.addEventListener("abort", onAbort, { once: true });
            if (lifetime.signal.aborted) { onAbort(); return; }
            child.stdout.on("data", (chunk: Buffer) => {
              if (settled || masterWrittenBytes >= pcm.byteLength) return;
              const take = Math.min(chunk.byteLength, pcm.byteLength - masterWrittenBytes);
              if (take > 0) {
                pcm.set(chunk.subarray(0, take), masterWrittenBytes);
                masterWrittenBytes += take;
                flushWaiters();
              }
            });
            child.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString("utf8"); });
            child.once("error", (err) => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(err);
            });
            child.once("close", (code) => {
              if (settled) return;
              settled = true;
              cleanup();
              if (lifetime.signal.aborted) {
                reject(lifetime.signal.reason ?? new DOMException("Audio stream aborted.", "AbortError"));
                return;
              }
              if (code !== 0) {
                reject(new Error(`FFmpeg audio preview failed (${code ?? "signal"}): ${diagnostic.trim()}`));
                return;
              }
              resolve();
            });
          });
        }, prepared?.pool);
        masterDone = true;
        flushWaiters();
      } catch (error) {
        masterError = error;
        masterDone = true;
        flushWaiters();
        if (!lifetime.signal.aborted) {
          // Allow future read retries if a transient error occurred while lifetime is still open.
          masterTask = undefined;
        }
      }
    })();
    masterTask = runTask;
  };

  if (useMasterStream) {
    ensureMasterStream();
  }

  return {
    read(range, request) {
      const signal = AbortSignal.any([lifetime.signal, request]);
      const task = (async () => {
        signal.throwIfAborted();
        if (useMasterStream) {
          const { first, last } = audioInterval(program, range);
          if (last - first > 10 * program.sampleRate) throw new Error("Audio buffer range exceeds ten seconds.");
          const startByte = first * bytesPerFrame;
          const endByte = last * bytesPerFrame;
          ensureMasterStream();
          if (masterError !== null && !masterDone) throw masterError;
          if (!masterDone && masterWrittenBytes < endByte) {
            await new Promise<void>((resolve, reject) => {
              if (masterError !== null) { reject(masterError); return; }
              if (masterDone || masterWrittenBytes >= endByte) { resolve(); return; }
              const waiter: StreamWaiter = {
                needBytes: endByte,
                resolve: () => { signal.removeEventListener("abort", onAbort); resolve(); },
                reject: (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
              };
              const onAbort = () => {
                streamWaiters.delete(waiter);
                reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
              };
              signal.addEventListener("abort", onAbort, { once: true });
              if (signal.aborted) { onAbort(); return; }
              streamWaiters.add(waiter);
            });
          }
          signal.throwIfAborted();
          if (masterError !== null) throw masterError;
          return buildPcm16Wav(masterPcm!.subarray(startByte, endByte), program.sampleRate, program.channels);
        }
        if (nested) preview ??= mkdtemp(join(tmpdir(), "hypit-audio-preview-"))
          .then(directory => ({ directory, pool: childAudioPreparation(directory, ffmpeg, lifetime.signal, previewChildAudioBytes) }))
          .catch(error => { preview = undefined; throw error; });
        const prepared = await preview;
        signal.throwIfAborted();
        return await renderAudioBuffer(program, range, ffmpeg, signal, prepared?.pool);
      })();
      readers.add(task);
      void task.then(() => readers.delete(task), () => readers.delete(task));
      return task;
    },
    close() {
      return closing ??= (async () => {
        lifetime.abort();
        flushWaiters();
        await Promise.allSettled([...readers, ...(masterTask === undefined ? [] : [masterTask])]);
        masterPcm = undefined;
        const prepared = await preview?.catch(() => undefined);
        if (prepared === undefined) return;
        await prepared.pool.drain();
        await rm(prepared.directory, { recursive: true, force: true });
      })();
    },
  };
}

async function renderAudioBuffer(program: AudioProgram, range: TemporalRange, ffmpegPath: string, signal: AbortSignal,
  preview?: ReturnType<typeof childAudioPreparation>): Promise<Uint8Array> {
  const { first, last } = audioInterval(program, range);
  if (last - first > 10 * program.sampleRate) throw new Error("Audio buffer range exceeds ten seconds.");
  return await withAudioGraph(program, first, last, ffmpegPath, signal, graph => runBoundedMediaProcess({
    executable: ffmpegPath,
    argv: ["-hide_banner", "-loglevel", "error", "-nostdin", ...graph.inputArguments,
      "-filter_complex", graph.filter, "-map", `[${graph.output}]`,
      "-c:a", "pcm_s16le", "-ar", String(program.sampleRate), "-ac", String(program.channels), "-f", "wav", "pipe:1"],
    timeoutMs: 15_000, maxStdoutBytes: (last - first) * program.channels * 2 + 4096, signal,
  }), preview);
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
    argumentsForFilter: envelope => ["-hide_banner", "-loglevel", "error", "-nostdin", ...graph.inputArguments,
      "-filter_complex", `${graph.filter};[${graph.output}]${envelope}[peaks]`, "-map", "[peaks]", "-f", "null", "-"],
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
  const bytes = await withAudioGraph(input.program, first, last, ffmpegPath, input.signal, graph => runBoundedMediaProcess({
    executable: ffmpegPath,
    argv: ["-hide_banner", "-loglevel", "error", "-nostdin", ...graph.inputArguments,
      "-filter_complex", `${graph.filter};[${graph.output}]${waveform}[peaks]`, "-map", "[peaks]",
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
