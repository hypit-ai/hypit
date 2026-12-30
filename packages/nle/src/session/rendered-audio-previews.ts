import { createHash } from "node:crypto";
import {
  isWaveformPreviewResolution,
  mediaPreviewSampleRate,
  waveformPeaksPerBlock,
  type PreviewWireBlock,
} from "@hypit/media";
import { pcmSampleIndex, readAudioProgramWaveformPeaksLocally, type LocalMediaToolchainOptions } from "@hypit/render-local/media";
import type { NleProject } from "../index.js";
import { prepareNleCompositionAudio } from "../delivery/index.js";
import type { ProjectHost } from "@hypit/project";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";

type Program = NonNullable<Awaited<ReturnType<typeof prepareNleCompositionAudio>>>;

export type RenderedAudioReadRequest = {
  readonly target: { readonly kind: "composition"; readonly composition: string };
  readonly version: string;
  readonly samplesPerPeak: number;
  readonly block: number;
};

const sampleRate = mediaPreviewSampleRate;
const profile = { sampleRate, channels: 2 } as const;
const cacheBudget = 24 * 1024 * 1024;

function sampleTime(sample: number): ExactTemporalValue {
  return { ticks: String(sample), timeBase: { numerator: 1, denominator: sampleRate } };
}

function collectAudioMediaAddresses(program: Program, out: Set<string>): void {
  for (const node of Object.values(program.nodes)) {
    if (node.kind === "media") out.add(node.media.resource.address);
    else if (node.kind === "composition") collectAudioMediaAddresses(node.program, out);
  }
}

function fingerprint(
  program: Program,
  resourceVersion: (address: string) => string | undefined,
): string {
  const addressSet = new Set<string>();
  collectAudioMediaAddresses(program, addressSet);
  const addresses = [...addressSet].sort();
  const sources = addresses.map(address => {
    const version = resourceVersion(address);
    if (version === undefined) throw new Error(`Audio resource is unavailable: ${address}.`);
    return version;
  });
  return createHash("sha256").update(JSON.stringify([program, sources])).digest("hex");
}

/** Reusable mixes sampled at fixed positions on the child Composition clock. */
export class RenderedAudioPreviews {
  readonly #compiled = new Map<string, Program | undefined>();
  readonly #compiling = new Map<string, Promise<Program | undefined>>();
  readonly #blocks = new Map<string, PreviewWireBlock>();
  readonly #pending = new Map<string, Promise<PreviewWireBlock>>();
  readonly #lifetime = new AbortController();
  #bytes = 0;

  constructor(
    private readonly host: ProjectHost,
    private readonly document: string,
    private readonly tools: LocalMediaToolchainOptions,
  ) {}

  #rememberBlock(id: string, block: PreviewWireBlock): void {
    const existing = this.#blocks.get(id);
    if (existing !== undefined) {
      this.#bytes -= existing.bytes?.byteLength ?? 0;
      this.#blocks.delete(id);
    }
    this.#blocks.set(id, block);
    this.#bytes += block.bytes?.byteLength ?? 0;
    for (const [key, entry] of this.#blocks) {
      if (this.#bytes <= cacheBudget) break;
      if (key === id) continue;
      this.#blocks.delete(key);
      this.#bytes -= entry.bytes?.byteLength ?? 0;
    }
  }

  async #ensureProgram(version: string, composition: string, project: NleProject, signal: AbortSignal): Promise<Program | undefined> {
    if (this.#compiled.has(version)) {
      const hit = this.#compiled.get(version);
      this.#compiled.delete(version);
      this.#compiled.set(version, hit);
      return hit;
    }
    let pending = this.#compiling.get(version);
    if (pending === undefined) {
      pending = prepareNleCompositionAudio({
        host: this.host,
        document: this.document,
        snapshot: project,
        composition,
        profile,
        signal: this.#lifetime.signal,
      }).then(program => {
        this.#compiled.delete(version);
        this.#compiled.set(version, program);
        if (this.#compiled.size > 8) this.#compiled.delete(this.#compiled.keys().next().value!);
        return program;
      }).finally(() => {
        if (this.#compiling.get(version) === pending) this.#compiling.delete(version);
      });
      this.#compiling.set(version, pending);
    }
    const program = await pending;
    signal.throwIfAborted();
    return program;
  }

  async read(
    request: RenderedAudioReadRequest,
    project: NleProject,
    validate: () => Promise<void>,
    callerSignal: AbortSignal,
  ): Promise<readonly PreviewWireBlock[]> {
    const { samplesPerPeak, block: blockIndex, version, target: { composition } } = request;
    if (!isWaveformPreviewResolution(samplesPerPeak) || !Number.isSafeInteger(blockIndex) || blockIndex < 0) {
      throw new Error("Audio source preview requires a PCM resolution and non-negative block index.");
    }
    const signal = AbortSignal.any([this.#lifetime.signal, callerSignal, AbortSignal.timeout(120_000)]);
    signal.throwIfAborted();
    await validate();

    const program = await this.#ensureProgram(version, composition, project, signal);
    if (program === undefined) return [];
    const total = pcmSampleIndex(program.domain.duration, sampleRate);
    const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
    if (blockIndex >= total / blockSamples) return [];

    const resourceVersion = (address: string) => this.host.files.resourceVersion(address);
    const programVersion = fingerprint(program, resourceVersion);
    signal.throwIfAborted();
    const id = `${programVersion}:${samplesPerPeak}:${blockIndex}`;
    const cached = this.#blocks.get(id);
    if (cached !== undefined) {
      this.#rememberBlock(id, cached);
      await validate();
      signal.throwIfAborted();
      return [cached];
    }

    let pending = this.#pending.get(id);
    if (pending === undefined) {
      const range = {
        start: sampleTime(blockIndex * blockSamples),
        end: (blockIndex + 1) >= total / blockSamples ? program.domain.duration : sampleTime((blockIndex + 1) * blockSamples),
      };
      pending = (async () => {
        const read = () => readAudioProgramWaveformPeaksLocally({
          program,
          samplesPerPeak,
          tools: this.tools,
          signal: this.#lifetime.signal,
          range,
        });
        const envelope = await (this.tools.runBackground?.(read, this.#lifetime.signal) ?? read());
        if (fingerprint(program, resourceVersion) !== programVersion) {
          throw new Error("An Audio resource changed during sampling.");
        }
        const bytes = Buffer.from(JSON.stringify({
          ...envelope,
          sampleCount: Math.min(blockSamples, envelope.sampleCount),
          peaks: envelope.peaks.slice(0, waveformPeaksPerBlock),
        }));
        const wireBlock: PreviewWireBlock = {
          range,
          samplesPerPeak,
          mediaType: "application/json",
          bytes,
        };
        this.#rememberBlock(id, wireBlock);
        return wireBlock;
      })().finally(() => {
        if (this.#pending.get(id) === pending) this.#pending.delete(id);
      });
      this.#pending.set(id, pending);
    }

    const result = await pending;
    await validate();
    signal.throwIfAborted();
    return [result];
  }

  async close(): Promise<void> {
    this.#lifetime.abort();
    await Promise.allSettled([...this.#pending.values(), ...this.#compiling.values()]);
    this.#compiled.clear();
    this.#compiling.clear();
    this.#blocks.clear();
    this.#pending.clear();
    this.#bytes = 0;
  }
}
