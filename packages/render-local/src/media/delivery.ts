import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertAudioProgram, type AudioProgram, type RenderedAudio } from "@hypit/picture-program/audio";
import type { RenderedVisual } from "@hypit/picture-program";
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
function controlExpression(map: TemporalMap, subject: string): string {
  const domain = map.stages[0]?.target;
  if (domain === undefined) throw new Error(`${subject} has no target clock.`);
  const pieces = audioTimeSegments(map, { start: exactTemporalZero(), end: domain.duration }, subject);
  const last = pieces.at(-1);
  if (last === undefined) throw new Error(`${subject} has no mapped control time.`);
  const branch = (time: ExactTemporalValue, before: string, after: string) =>
    `if(lt(t\\,${seconds(time)})\\,${before}\\,${after})`;
  let expression = String(seconds(extrapolateTemporalAffineMapPiece(last, last.target.end)));
  for (let index = pieces.length - 1; index >= 0; index -= 1) {
    const piece = pieces[index]!;
    const start = seconds(piece.target.start);
    const source = seconds(piece.sourceAtStart);
    const rate = piece.rate.numerator / piece.rate.denominator;
    expression = branch(piece.target.end, `((${rate})*(t-(${start}))+(${source}))`, expression);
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

function audioGraph(program: AudioProgram, start: number, end: number, directory?: string,
  compositionFile: (child: AudioProgram) => string = () => ".") {
  const inputArguments: string[] = [];
  const curves: Omit<Parameters<typeof renderCurveAudio>[0], "ffmpeg" | "signal">[] = [];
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
    if (node.kind === "restrict") retainProcessInputs(node.input);
    if (node.kind === "mix") node.inputs.forEach(retainProcessInputs);
    if (node.kind === "process") Object.values(node.inputs).forEach(retainProcessInputs);
  }

  function countUses(id: string): void {
    const count = uses.get(id) ?? 0;
    uses.set(id, count + 1);
    if (count > 0) return;
    const node = program.nodes[id];
    if (node === undefined) throw new Error(`Audio Program references missing node ${id}.`);
    if (node.kind === "restrict") countUses(node.input);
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
    } else {
      output = label("process");
      const locals = new Map<string, string>();
      let filter = node.program.filter.replaceAll("{{output}}", `[${output}]`)
        .replace(/\{\{local:([A-Za-z0-9_]+)\}\}/gu, (_match, name: string) => {
          let scoped = locals.get(name);
          if (scoped === undefined) { scoped = label(`local_${name}`); locals.set(name, scoped); }
          return `[${scoped}]`;
        });
      for (const [name, input] of Object.entries(node.inputs)) filter = filter.replaceAll(`{{input:${name}}}`, `[${compile(input)}]`);
      for (const [name, map] of Object.entries(node.program.controls)) {
        filter = filter.replaceAll(`{{control:${name}}}`, controlExpression(map, `Audio process ${id} control ${name}`));
      }
      if (/\{\{(?:input|control|output|local):?/u.test(filter)) throw new Error(`Audio process ${id} left unresolved placeholders.`);
      filters.push(filter);
    }
    const outputs = split(output, uses.get(id)!);
    const first = outputs.shift()!;
    compiled.set(id, outputs);
    return first;
  }

  countUses(program.root);
  const root = compile(program.root);
  filters.push(`[${root}]aresample=${rate}:first_pts=0,apad,atrim=start_sample=${start}:end_sample=${end},asetpts=PTS-STARTPTS[audioOut]`);
  return { inputArguments, filter: filters.join(";"), output: "audioOut", curves };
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

export async function renderAudioProgramLocally(input: {
  readonly program: AudioProgram;
  readonly destination: string;
  readonly ffmpegPath?: string;
  readonly signal?: AbortSignal;
  readonly range?: TemporalRange;
}): Promise<RenderedAudio> {
  const { first, last } = audioInterval(input.program, input.range);
  const ffmpeg = input.ffmpegPath ?? "ffmpeg";
  await withAudioGraph(input.program, first, last, ffmpeg, input.signal, graph => run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y",
    ...graph.inputArguments, "-filter_complex", graph.filter, "-map", `[${graph.output}]`,
    "-c:a", "pcm_s16le", "-ar", String(input.program.sampleRate), "-ac", String(input.program.channels), input.destination], input.signal));
  const information = await stat(input.destination);
  return { resource: { address: input.destination, mediaType: "audio/wav", size: information.size },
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

/** Share child mixes between bounded reads of the same compiled programme. */
export function openLocalAudioProgramBuffer(program: AudioProgram, tools: LocalMediaToolchainOptions): LocalAudioProgramBuffer {
  assertAudioProgram(program);
  const ffmpeg = resolveLocalMediaToolchain(tools).ffmpegPath;
  const lifetime = new AbortController();
  const readers = new Set<Promise<Uint8Array>>();
  const nested = Object.values(program.nodes).some(node => node.kind === "composition");
  let preview: Promise<{ directory: string; pool: ReturnType<typeof childAudioPreparation> }> | undefined;
  let closing: Promise<void> | undefined;
  return {
    read(range, request) {
      const signal = AbortSignal.any([lifetime.signal, request]);
      const task = (async () => {
        signal.throwIfAborted();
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
        await Promise.allSettled(readers);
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
  readonly destination: string;
  readonly ffmpegPath?: string;
  readonly signal?: AbortSignal;
}): Promise<import("@hypit/media").MediaResource> {
  await run(input.ffmpegPath ?? "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", input.visual.resource.address,
    ...(input.audio === undefined ? [] : ["-i", input.audio.resource.address]), "-map", "0:v:0",
    ...(input.audio === undefined ? ["-an"] : ["-map", "1:a:0", "-c:a", "aac"]),
    "-c:v", "copy", "-movflags", "+faststart", input.destination], input.signal);
  const information = await stat(input.destination);
  return { address: input.destination, mediaType: "video/mp4", size: information.size };
}

/** Stream-copy concatenate compatible full-resolution closed-GOP video segments without re-encoding. */
export async function concatLocalVideoSegments(input: {
  readonly segments: readonly string[];
  readonly destination: string;
  readonly ffmpegPath?: string;
  readonly signal?: AbortSignal;
}): Promise<import("@hypit/media").MediaResource> {
  if (input.segments.length === 0) throw new Error("Cannot concatenate zero video segments.");
  const workDir = await mkdtemp(join(tmpdir(), "hypit-concat-"));
  const listPath = join(workDir, "segments.txt");
  try {
    const manifest = input.segments.map(file => `file '${file.replaceAll("'", "'\\''")}'`).join("\n") + "\n";
    await writeFile(listPath, manifest, "utf8");
    await run(input.ffmpegPath ?? "ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "concat", "-safe", "0", "-i", listPath,
      "-c", "copy", "-movflags", "+faststart",
      input.destination,
    ], input.signal);
    const information = await stat(input.destination);
    return { address: input.destination, mediaType: "video/mp4", size: information.size };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
