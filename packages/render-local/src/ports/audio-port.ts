import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AudioMixdownStore } from "@hypit/picture-program/audio";
import type {
  PictureAudioDeliveryPlan,
  PictureAudioStemResult,
  PictureAudioStemsDeliveryPlan,
  PictureVideoExecutionOptions,
  PictureVideoExecutionResult,
} from "@hypit/picture-program/video";
import type { HostCpuGate } from "../hardware-gate.js";
import {
  assertLocalAudioProgramExecutable,
  renderAudioProgramLocally,
  resolveLocalAudioFormatSpec,
} from "../media/index.js";
import type { MediaToolchain } from "./media-port.js";
import { publishDeliveryFile } from "./muxer-port.js";

/** Port 2: Host CPU / FFmpeg audio delivery & bus stem execution (zero browser/GPU). */

export type AudioExecutor = {
  readonly validateAudio: typeof assertLocalAudioProgramExecutable;
  renderAudio(
    input: Omit<Parameters<typeof renderAudioProgramLocally>[0], "ffmpegPath"> & {
      readonly cacheScope?: string;
    },
  ): ReturnType<typeof renderAudioProgramLocally>;
  executeAudio(
    plan: PictureAudioDeliveryPlan,
    options: PictureVideoExecutionOptions,
  ): Promise<PictureVideoExecutionResult>;
  executeAudioStems(
    plan: PictureAudioStemsDeliveryPlan,
    options: PictureVideoExecutionOptions,
  ): Promise<PictureVideoExecutionResult>;
};

export function createLocalAudioExecutor(input: {
  readonly media: MediaToolchain;
  readonly cpuGate: HostCpuGate;
  readonly mixdownStore?: AudioMixdownStore;
}): AudioExecutor {
  const { media, cpuGate, mixdownStore } = input;

  const renderAudio: AudioExecutor["renderAudio"] = (req) => {
    const { cacheScope, ...renderReq } = req;
    if (mixdownStore !== undefined && cacheScope !== undefined) {
      return mixdownStore.materializeAudioFile({
        scope: cacheScope,
        program: renderReq.program,
        destination: renderReq.destination,
        ...(renderReq.format === undefined ? {} : { format: renderReq.format }),
        ...(renderReq.bitrateKbps === undefined ? {} : { bitrateKbps: renderReq.bitrateKbps }),
        ...(renderReq.range === undefined ? {} : { range: renderReq.range }),
        ...(renderReq.signal === undefined ? {} : { signal: renderReq.signal }),
      });
    }
    return renderAudioProgramLocally({ ...renderReq, ffmpegPath: media.paths.ffmpegPath });
  };

  return {
    validateAudio: assertLocalAudioProgramExecutable,
    renderAudio,
    async executeAudio(plan, options) {
      options.signal?.throwIfAborted();
      assertLocalAudioProgramExecutable(plan.audio, plan.range);
      await media.checkReady();
      options.signal?.throwIfAborted();
      const existing = await stat(options.destination).catch(() => undefined);
      if (existing !== undefined) {
        if (existing.isDirectory()) {
          throw new Error(`Audio delivery destination is a directory: ${options.destination}.`);
        }
        if (options.overwrite !== true) {
          throw new Error(`Audio delivery destination already exists: ${options.destination}.`);
        }
      }
      await mkdir(dirname(options.destination), { recursive: true });
      const spec = resolveLocalAudioFormatSpec(plan.format, options.destination, plan.bitrateKbps);
      const directory = await mkdtemp(join(dirname(options.destination), ".hypit-audio-"));
      const tempOutput = join(directory, `delivery${spec.extension}`);
      const startedAt = performance.now();
      let releaseCpu: (() => void) | undefined;
      try {
        options.onProgress?.({ phase: "audio" });
        // Start renderAudio synchronously before beginPriorityWork so materializeAudioFile claims
        // any matching in-flight prewarm stream before synchronous CPU priority preemption runs.
        const renderPromise = renderAudio({
          program: plan.audio,
          destination: tempOutput,
          format: plan.format,
          ...(plan.cache?.scope === undefined ? {} : { cacheScope: plan.cache.scope }),
          ...(plan.bitrateKbps === undefined ? {} : { bitrateKbps: plan.bitrateKbps }),
          ...(plan.range === undefined ? {} : { range: plan.range }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        releaseCpu = cpuGate.beginPriorityWork("Preempted by host audio export.");
        const rendered = await renderPromise;
        options.signal?.throwIfAborted();
        await publishDeliveryFile(tempOutput, options.destination, options.overwrite === true);
        const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        process.stderr.write(
          `[hypit:export] audio (${spec.codec}) ${rendered.sampleFrames} samples @ ${rendered.sampleRate}Hz in ${elapsedSec.toFixed(2)}s\n`,
        );
        return {
          resource: { ...rendered.resource, address: options.destination },
          execution: {
            renderer: "chromium",
            capture: "audio-only",
            encoder: "audio-only",
            codec: spec.codec,
            hardwareEncoder: false,
          },
        };
      } finally {
        releaseCpu?.();
        await rm(directory, { recursive: true, force: true });
      }
    },
    async executeAudioStems(plan, options) {
      options.signal?.throwIfAborted();
      if (plan.stems.length === 0) throw new Error("Audio Bus Stems delivery requires at least one Bus.");
      for (const stem of plan.stems) assertLocalAudioProgramExecutable(stem.program, plan.range);
      await media.checkReady();
      options.signal?.throwIfAborted();
      const existing = await stat(options.destination).catch(() => undefined);
      if (existing !== undefined && !existing.isDirectory()) {
        throw new Error(
          `Audio Bus Stems destination must be a directory, but a file already exists at: ${options.destination}.`,
        );
      }
      const spec = resolveLocalAudioFormatSpec(plan.format, "", plan.bitrateKbps);
      const targets = plan.stems.map(stem => {
        if (stem.bus.length === 0 || /[/\\]/u.test(stem.bus) || stem.bus === "." || stem.bus === "..") {
          throw new Error(`Audio Bus identity "${stem.bus}" cannot be used as a stem filename.`);
        }
        return { stem, filePath: join(options.destination, `${stem.bus}${spec.extension}`) };
      });
      for (const { filePath } of targets) {
        const existingFile = await stat(filePath).catch(() => undefined);
        if (existingFile !== undefined) {
          if (existingFile.isDirectory()) {
            throw new Error(`Audio stem destination is a directory: ${filePath}.`);
          }
          if (options.overwrite !== true) {
            throw new Error(`Audio stem destination already exists: ${filePath}.`);
          }
        }
      }
      await mkdir(options.destination, { recursive: true });
      const directory = await mkdtemp(join(options.destination, ".hypit-stems-"));
      const startedAt = performance.now();
      const releaseCpu = cpuGate.beginPriorityWork("Preempted by host audio stems export.");
      const publishedPaths: string[] = [];
      try {
        const totalStems = targets.length;
        options.onProgress?.({ phase: "audio", completedStems: 0, totalStems });
        const staged: {
          readonly bus: string;
          readonly name: string;
          readonly tempPath: string;
          readonly filePath: string;
          readonly mediaType: string;
          readonly size: number;
        }[] = [];
        let completedStems = 0;
        for (const { stem, filePath } of targets) {
          options.signal?.throwIfAborted();
          const tempPath = join(directory, `${stem.bus}${spec.extension}`);
          const rendered = await renderAudio({
            program: stem.program,
            destination: tempPath,
            format: plan.format,
            ...(plan.cache?.scope === undefined ? {} : { cacheScope: plan.cache.scope }),
            ...(plan.bitrateKbps === undefined ? {} : { bitrateKbps: plan.bitrateKbps }),
            ...(plan.range === undefined ? {} : { range: plan.range }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
          staged.push({
            bus: stem.bus,
            name: stem.name,
            tempPath,
            filePath,
            mediaType: rendered.resource.mediaType,
            size: rendered.resource.size ?? 0,
          });
          completedStems += 1;
          options.onProgress?.({ phase: "audio", completedStems, totalStems });
        }
        options.signal?.throwIfAborted();
        const stems: PictureAudioStemResult[] = [];
        for (const entry of staged) {
          await publishDeliveryFile(entry.tempPath, entry.filePath, options.overwrite === true);
          if (options.overwrite !== true) publishedPaths.push(entry.filePath);
          stems.push({
            bus: entry.bus,
            name: entry.name,
            resource: { address: entry.filePath, mediaType: entry.mediaType, size: entry.size },
          });
        }
        const primary = stems.find(entry => entry.bus === "master") ?? stems[0]!;
        const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        process.stderr.write(
          `[hypit:export] audio-stems (${spec.codec}) ${stems.length} bus(es) in ${elapsedSec.toFixed(2)}s\n`,
        );
        return {
          resource: primary.resource,
          stems,
          execution: {
            renderer: "chromium",
            capture: "audio-only",
            encoder: "audio-only",
            codec: spec.codec,
            hardwareEncoder: false,
          },
        };
      } catch (error) {
        await Promise.allSettled(publishedPaths.map(path => rm(path, { force: true })));
        throw error;
      } finally {
        releaseCpu();
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
