import { constants } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addAbortSignal } from "node:stream";
import { buffer } from "node:stream/consumers";
import { chromiumHtmlBackend, inspectChromiumExecutable } from "@hypit/html-chromium-local";
import { ElectronAccelerationError, electronHtmlBackend, electronHtmlFrameBackend, inspectElectronExecutable } from "@hypit/html-electron-local";
import { captureHtmlFramesLocally, createHtmlSourceFrameIndexReader, createPreparedSourceFrames, measureHtmlPicturesLocally, openHtmlFrameCaptureLocally,
  renderHtmlVisualLocally, type HtmlCaptureBackend } from "@hypit/html-render-local";
import type {
  HtmlVideoCapabilities,
  HtmlVideoExecution,
  HtmlVideoExecutionOptions,
  HtmlVideoExecutionReport,
  HtmlVideoExecutionResult,
  HtmlVideoExecutor,
  HtmlVideoDeliveryPlan,
  HtmlVideoRenderer,
  HtmlVideoRendererAvailability,
  HtmlFrameExecutor,
  HtmlFrameCapture,
  HtmlSourceFrames,
  MeasureHtmlPictures,
} from "@hypit/html-video";
import {
  assertLocalAudioProgramExecutable,
  inspectLocalMediaToolchain,
  muxLocalVideo,
  renderAudioProgramLocally,
  resolveLocalMediaToolchain,
  type LocalMediaToolchain,
  type LocalMediaToolchainOptions,
} from "@hypit/media-local";
export type LocalHtmlVideoTools = LocalMediaToolchainOptions & {
  readonly chromePath?: string;
  readonly electronPath?: string;
};

class LocalHtmlVideoExecutor implements HtmlVideoExecutor, HtmlFrameExecutor {
  readonly #media: LocalMediaToolchain;
  readonly #tools: LocalHtmlVideoTools;
  #mediaReady: Promise<void> | undefined;
  #capabilities: Promise<HtmlVideoCapabilities> | undefined;
  readonly #chromium: HtmlCaptureBackend | undefined;
  readonly #electron: HtmlCaptureBackend | undefined;
  readonly #electronFrame: HtmlCaptureBackend | undefined;
  readonly #indexVideoFrames = createHtmlSourceFrameIndexReader();
  readonly #pictureMeasurements = new Map<string, Awaited<ReturnType<MeasureHtmlPictures>>>();

  constructor(tools: LocalHtmlVideoTools) {
    this.#tools = { ...tools };
    this.#media = resolveLocalMediaToolchain(tools);
    this.#chromium = tools.chromePath === undefined ? undefined : chromiumHtmlBackend(tools.chromePath);
    this.#electron = tools.electronPath === undefined ? undefined : electronHtmlBackend(tools.electronPath);
    this.#electronFrame = tools.electronPath === undefined ? undefined : electronHtmlFrameBackend(tools.electronPath);
  }

  #frameBackend(): HtmlCaptureBackend {
    return this.#chromium ?? this.#electronFrame ?? chromiumHtmlBackend();
  }

  measurePictures: MeasureHtmlPictures = (program, elements, signal) =>
    this.#measure(this.#frameBackend(), program, elements, signal);

  async #measure(backend: HtmlCaptureBackend, program: Parameters<MeasureHtmlPictures>[0],
    elements: readonly string[], signal?: AbortSignal): ReturnType<MeasureHtmlPictures> {
    signal?.throwIfAborted();
    const versions = await Promise.all(program.artifacts.map(async ({ resource }) => {
      const file = await stat(resource.address, { bigint: true });
      return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
    }));
    signal?.throwIfAborted();
    const key = createHash("sha256").update(JSON.stringify([backend.id, program.html, elements, versions])).digest("hex");
    const cached = this.#pictureMeasurements.get(key);
    if (cached !== undefined) return cached;
    const extents = await measureHtmlPicturesLocally(backend, program, elements, signal);
    this.#pictureMeasurements.set(key, extents);
    if (this.#pictureMeasurements.size > 64) this.#pictureMeasurements.delete(this.#pictureMeasurements.keys().next().value!);
    return extents;
  }

  observeCapabilities(): Promise<HtmlVideoCapabilities> {
    return this.#capabilities ??= this.#probeCapabilities();
  }

  async #probeCapabilities(): Promise<HtmlVideoCapabilities> {
    const check = async (renderer: HtmlVideoRenderer, probe: () => Promise<unknown>): Promise<HtmlVideoRendererAvailability> => {
      try {
        await Promise.all([this.#checkMedia(), probe()]);
        return { renderer, state: "available" };
      } catch (error) {
        return { renderer, state: "unavailable", diagnostic: error instanceof Error ? error.message : String(error) };
      }
    };
    const renderers = await Promise.all([
      check("chromium", () => inspectChromiumExecutable(this.#tools.chromePath)),
      check("electron", async () => {
        if (this.#tools.electronPath === undefined) throw new Error("Electron executable is not configured on this Host.");
        await inspectElectronExecutable(this.#tools.electronPath);
      }),
    ]);
    const defaultRenderer = renderers.find(option => option.state === "available")?.renderer;
    return { renderers, ...(defaultRenderer === undefined ? {} : { defaultRenderer }) };
  }

  async prepare(renderer?: HtmlVideoRenderer, signal?: AbortSignal): Promise<HtmlVideoExecution> {
    signal?.throwIfAborted();
    const capabilities = await this.observeCapabilities();
    signal?.throwIfAborted();
    const selected = renderer ?? capabilities.defaultRenderer;
    if (selected === undefined) {
      throw new Error(capabilities.renderers.map(option =>
        option.state === "unavailable" ? `${option.renderer}: ${option.diagnostic}` : option.renderer).join("\n"));
    }
    const option = capabilities.renderers.find(entry => entry.renderer === selected);
    if (option?.state !== "available") {
      throw new Error(`Video renderer ${selected} is unavailable${option === undefined ? "." : `: ${option.diagnostic}`}`);
    }
    const backend = selected === "electron" ? this.#electronFrame! : this.#chromium ?? chromiumHtmlBackend();
    return {
      renderer: selected,
      measurePictures: (program, elements, measureSignal) => this.#measure(backend, program, elements, measureSignal),
      execute: (plan, options) => this.#execute(selected, backend, plan, options),
    };
  }

  async #checkMedia(): Promise<void> {
    this.#mediaReady ??= inspectLocalMediaToolchain(this.#media).then((inspection) => {
      if (inspection.state !== "ready") {
        throw new Error(`Local Media toolchain is ${inspection.state}: ${inspection.diagnostic} Install compatible FFmpeg and FFprobe executables or configure their explicit paths.`);
      }
    });
    await this.#mediaReady;
  }

  async capture(request: Parameters<HtmlFrameExecutor["capture"]>[0], signal?: AbortSignal): Promise<Uint8Array> {
    if (request.frames.length !== 1) throw new Error("HTML capture requires one frame.");
    const [frame] = await this.captureFrames(request, signal);
    return frame!;
  }

  async captureFrames(request: Parameters<HtmlFrameExecutor["capture"]>[0], signal?: AbortSignal): Promise<readonly Uint8Array[]> {
    if (request.program.videoSources.length > 0) await this.#checkMedia();
    return await captureHtmlFramesLocally({
      backend: this.#frameBackend(), request, options: {
        ffmpegPath: this.#media.ffmpegPath, ffprobePath: this.#media.ffprobePath,
        indexVideoFrames: this.#indexVideoFrames,
        ...(signal === undefined ? {} : { signal }),
      },
    });
  }

  async openCapture(request: Parameters<NonNullable<HtmlFrameExecutor["openCapture"]>>[0], signal?: AbortSignal): Promise<HtmlFrameCapture> {
    if (request.program.videoSources.length > 0) await this.#checkMedia();
    return await openHtmlFrameCaptureLocally({ backend: this.#frameBackend(), request, options: {
      ffmpegPath: this.#media.ffmpegPath, ffprobePath: this.#media.ffprobePath, indexVideoFrames: this.#indexVideoFrames,
      maxDecodedSourceBytes: 64 * 1024 * 1024, ...(signal === undefined ? {} : { signal }),
    } });
  }

  async openSourceFrames(program: Parameters<NonNullable<HtmlFrameExecutor["openSourceFrames"]>>[0],
    signal: AbortSignal): Promise<HtmlSourceFrames> {
    signal.throwIfAborted();
    await this.#checkMedia();
    const directory = await mkdtemp(join(tmpdir(), "hypit-preview-sources-"));
    try {
      const frames = await createPreparedSourceFrames({
        program, directory, signal, lazy: true,
        selection: [{ startFrame: 0, endFrameExclusive: program.frameCount }],
        artifactPaths: new Map(program.videoSources.map(({ resource }) => [resource.address, resource.address])),
        ffmpegPath: this.#media.ffmpegPath, ffprobePath: this.#media.ffprobePath, maxBytes: 128 * 1024 * 1024,
        indexVideoFrames: this.#indexVideoFrames,
      });
      return {
        read: async (source, frame, requestSignal) => {
          const value = await frames.read(source, frame, requestSignal);
          const readSignal = requestSignal === undefined ? signal : AbortSignal.any([signal, requestSignal]);
          try { return await buffer(addAbortSignal(readSignal, value.stream)); }
          finally { await value.release(); }
        },
        close: async () => {
          try { await frames.close(); }
          finally { await rm(directory, { recursive: true, force: true }); }
        },
      };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  validateAudio = assertLocalAudioProgramExecutable;

  async #execute(renderer: HtmlVideoRenderer, backend: HtmlCaptureBackend, plan: HtmlVideoDeliveryPlan,
    options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult> {
    options.signal?.throwIfAborted();
    if (plan.audio !== undefined) this.validateAudio(plan.audio, plan.range);
    await this.#checkMedia();
    options.signal?.throwIfAborted();
    if (await stat(options.destination).then(() => true, () => false)) {
      throw new Error(`Video delivery destination already exists: ${options.destination}.`);
    }
    await mkdir(dirname(options.destination), { recursive: true });
    const directory = await mkdtemp(join(dirname(options.destination), ".hypit-html-video-"));
    const visualPath = join(directory, "visual.mp4");
    const audioPath = join(directory, "audio.wav");
    const outputPath = join(directory, "delivery.mp4");
    const renderVisual = async () => {
      const range = plan.visual.range;
      const totalFrames = range === undefined ? plan.visual.program.frameCount : range.endFrameExclusive - range.startFrame;
      const renderOptions = {
        ffmpegPath: this.#media.ffmpegPath,
        ffprobePath: this.#media.ffprobePath,
        indexVideoFrames: this.#indexVideoFrames,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      };
      const capture = (captureBackend: HtmlCaptureBackend, attempt: "initial" | "retry") => {
        const onProgress = (frames: { completedFrames: number; totalFrames: number }) =>
          options.onProgress?.({ phase: "visual", attempt, ...frames });
        onProgress({ completedFrames: 0, totalFrames });
        return renderHtmlVisualLocally({ backend: captureBackend, request: plan.visual, destination: visualPath,
          options: { ...renderOptions, onProgress } });
      };
      let execution: HtmlVideoExecutionReport;
      if (renderer === "electron") {
        try {
          const visual = await capture(this.#electron!, "initial");
          return { visual, execution: { renderer, capture: "shared-texture", encoder: "webcodecs" } as const };
        } catch (error) {
          if (options.signal?.aborted || !(error instanceof ElectronAccelerationError)) throw error;
          await rm(visualPath, { force: true });
          execution = { renderer, capture: "frame-buffer", encoder: "libx264", fallbackReason: error.message };
        }
      } else {
        execution = { renderer, capture: "frame-buffer", encoder: "libx264" };
      }
      try {
        const visual = await capture(backend, execution.renderer === "electron" ? "retry" : "initial");
        return { visual, execution };
      } catch (error) {
        if (execution.renderer !== "electron" || options.signal?.aborted) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`${execution.fallbackReason}\nElectron frame-buffer retry failed: ${reason}`, { cause: error });
      }
    };
    try {
      let audioPending = plan.audio !== undefined;
      const [{ visual, execution }, audio] = await Promise.all([
        renderVisual().then(value => {
          if (audioPending) options.onProgress?.({ phase: "audio" });
          return value;
        }),
        plan.audio === undefined ? Promise.resolve(undefined) : renderAudioProgramLocally({
          program: plan.audio,
          destination: audioPath,
          ffmpegPath: this.#media.ffmpegPath,
          ...(plan.range === undefined ? {} : { range: plan.range }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }).then(value => {
          audioPending = false;
          return value;
        }),
      ]);
      options.signal?.throwIfAborted();
      options.onProgress?.({ phase: "mux" });
      const result = await muxLocalVideo({
        visual,
        ...(audio === undefined ? {} : { audio }),
        destination: outputPath,
        ffmpegPath: this.#media.ffmpegPath,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      options.signal?.throwIfAborted();
      try {
        await link(outputPath, options.destination);
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error)
          || (error.code !== "ENOTSUP" && error.code !== "EOPNOTSUPP" && error.code !== "EPERM")) throw error;
        // Some portable drives do not support hard links. Still publish without replacing another file.
        await copyFile(outputPath, options.destination, constants.COPYFILE_EXCL);
      }
      return { resource: { ...result, address: options.destination }, execution };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export function createLocalHtmlVideoExecutor(tools: LocalHtmlVideoTools = {}): HtmlVideoExecutor & HtmlFrameExecutor {
  return new LocalHtmlVideoExecutor(tools);
}
