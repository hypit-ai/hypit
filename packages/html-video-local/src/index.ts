import { constants } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addAbortSignal } from "node:stream";
import { buffer } from "node:stream/consumers";
import { chromiumHtmlBackend, inspectChromiumExecutable } from "@hypit/html-chromium-local";
import { ElectronAccelerationError, electronHtmlBackend, electronHtmlFrameBackend, inspectElectronExecutable } from "@hypit/html-electron-local";
import { captureHtmlFramesLocally, createHtmlSourceFrameIndexReader, createPreparedSourceFrames, openHtmlPictureMeasurementsLocally, openHtmlFrameCaptureLocally, openHtmlPreviewLocally,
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
  HtmlPreviewSession,
  HtmlSourceFrames,
  MeasureHtmlPictures,
  HtmlPictureMeasurements,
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
  readonly #pictureMeasurements = new Map<string, { readonly width: number; readonly height: number }>();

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

  measurePictures: MeasureHtmlPictures = async (pictures, signal) => {
    const session = await this.openMeasurements();
    try { return await session.measure(pictures, signal); } finally { await session.close(); }
  };

  async openMeasurements(): Promise<HtmlPictureMeasurements> {
    const backend = this.#frameBackend(), session = openHtmlPictureMeasurementsLocally(backend);
    let closed = false;
    return {
      measure: (pictures, signal) => {
        if (closed) return Promise.reject(new Error("HTML picture measurement session is closed."));
        return this.#measure(backend, pictures, signal, session);
      },
      async close() { closed = true; await session.close(); },
    };
  }

  async #measure(backend: HtmlCaptureBackend, pictures: Parameters<MeasureHtmlPictures>[0],
    signal: AbortSignal | undefined, session: ReturnType<typeof openHtmlPictureMeasurementsLocally>): ReturnType<MeasureHtmlPictures> {
    signal?.throwIfAborted();
    const versions = new Map(await Promise.all([...new Set(pictures.flatMap(picture =>
      (picture.dependencies ?? []).map(dependency => dependency.resource.address)))].map(async address => {
      const file = await stat(address, { bigint: true });
      return [address, [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":")] as const;
    })));
    const keys = pictures.map(({ setup: _setup, ...picture }) => createHash("sha256")
      .update(JSON.stringify([backend.id, picture, (picture.dependencies ?? []).map(dependency =>
        versions.get(dependency.resource.address))])).digest("hex"));
    const missing = new Map<string, Parameters<MeasureHtmlPictures>[0][number]>();
    const completed = new Map<string, { readonly width: number; readonly height: number }>();
    keys.forEach((key, index) => {
      const cached = this.#pictureMeasurements.get(key);
      if (cached === undefined) missing.set(key, pictures[index]!);
      else {
        completed.set(key, cached);
        this.#pictureMeasurements.delete(key); this.#pictureMeasurements.set(key, cached);
      }
    });
    signal?.throwIfAborted();
    if (missing.size > 0) {
      const extents = await session.measure([...missing.values()], signal);
      [...missing.keys()].forEach((key, index) => {
        const extent = extents[index]!;
        completed.set(key, extent);
        this.#pictureMeasurements.set(key, extent);
        if (this.#pictureMeasurements.size > 2048) this.#pictureMeasurements.delete(this.#pictureMeasurements.keys().next().value!);
      });
    }
    return keys.map(key => ({ ...completed.get(key)! }));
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
      measurePictures: async (pictures, measureSignal) => {
        const session = openHtmlPictureMeasurementsLocally(backend);
        try { return await this.#measure(backend, pictures, measureSignal, session); }
        finally { await session.close(); }
      },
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

  async openPreview(signal?: AbortSignal): Promise<HtmlPreviewSession> {
    signal?.throwIfAborted();
    return openHtmlPreviewLocally(this.#frameBackend(), {
      ffmpegPath: this.#media.ffmpegPath, ffprobePath: this.#media.ffprobePath, indexVideoFrames: this.#indexVideoFrames,
      maxDecodedSourceBytes: 64 * 1024 * 1024, ...(signal === undefined ? {} : { signal }),
    });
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
