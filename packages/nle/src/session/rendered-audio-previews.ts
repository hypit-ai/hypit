import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { isWaveformPreviewResolution, mediaPreviewSampleRate, waveformPeaksPerBlock } from "@hypit/media";
import { pcmSampleIndex, readAudioProgramWaveformPeaksLocally, type LocalMediaToolchainOptions } from "@hypit/render-local/media";
import type { NleProject } from "../index.js";
import { prepareNleCompositionAudio } from "../delivery/index.js";
import type { ProjectHost } from "@hypit/project";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { PreviewWireBlock } from "./preview-wire.js";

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

async function fingerprint(program: Program): Promise<string> {
  const addresses = [...new Set(Object.values(program.nodes).flatMap(node =>
    node.kind === "media" ? [node.media.resource.address] : []))];
  const sources = await Promise.all(addresses.map(async address => {
    const file = await stat(address, { bigint: true });
    return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
  }));
  return createHash("sha256").update(JSON.stringify([program, sources])).digest("hex");
}

/** Single-owner bounded cache of rendered nested-Composition waveform blocks (zero temp files). */
export class RenderedAudioPreviews {
  readonly #compiled = new Map<string, Program | undefined>();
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
    const prev = this.#blocks.get(id);
    if (prev !== undefined) {
      this.#bytes -= prev.bytes?.byteLength ?? 0;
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

  async read(
    request: RenderedAudioReadRequest,
    project: NleProject,
    validate: () => Promise<void>,
    callerSignal: AbortSignal,
  ): Promise<readonly PreviewWireBlock[]> {
    if (!isWaveformPreviewResolution(request.samplesPerPeak)
      || !Number.isSafeInteger(request.block) || request.block < 0) {
      throw new Error("Audio source preview requires a PCM resolution and non-negative block index.");
    }
    const signal = AbortSignal.any([this.#lifetime.signal, callerSignal, AbortSignal.timeout(120_000)]);
    signal.throwIfAborted();
    await validate();
    const { version, target: { composition }, samplesPerPeak, block: blockIndex } = request;
    const program = this.#compiled.has(version) ? this.#compiled.get(version)
      : await prepareNleCompositionAudio({
        host: this.host, document: this.document, snapshot: project, composition, profile, signal,
      });
    this.#compiled.delete(version);
    this.#compiled.set(version, program);
    if (this.#compiled.size > 8) this.#compiled.delete(this.#compiled.keys().next().value!);
    if (program === undefined) return [];

    const total = pcmSampleIndex(program.domain.duration, sampleRate);
    const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
    if (blockIndex >= total / blockSamples) return [];

    const programVersion = await fingerprint(program);
    const id = `${programVersion}:${samplesPerPeak}:${blockIndex}`;
    const cached = this.#blocks.get(id);
    if (cached !== undefined) {
      this.#blocks.delete(id);
      this.#blocks.set(id, cached);
      return [cached];
    }

    let pending = this.#pending.get(id);
    if (pending === undefined) {
      const range = {
        start: sampleTime(blockIndex * blockSamples),
        end: (blockIndex + 1) >= total / blockSamples ? program.domain.duration : sampleTime((blockIndex + 1) * blockSamples),
      };
      pending = (async () => {
        const envelope = await readAudioProgramWaveformPeaksLocally({
          program, samplesPerPeak, tools: this.tools, signal: this.#lifetime.signal, range,
        });
        if (await fingerprint(program) !== programVersion) {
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
    await Promise.allSettled(this.#pending.values());
    this.#compiled.clear();
    this.#blocks.clear();
    this.#pending.clear();
    this.#bytes = 0;
  }
}
