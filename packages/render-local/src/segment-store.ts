import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { diffHtmlProgramState, type HtmlProgramState } from "@hypit/picture-program";
import type {
  HtmlRenderSegmentArtifact,
  HtmlRenderSegmentEvent,
  HtmlRenderSegmentJob,
  HtmlRenderSegmentPriority,
  HtmlRenderSegmentStore,
  HtmlVideoEncoder,
} from "@hypit/picture-program/video";
import { chromiumHtmlBackend } from "./chromium/index.js";
import { HardwareGate } from "./hardware-gate.js";
import { buildLocalH264EncoderArgs, computeH264TargetBitrate, probeLocalVideoEncoder, type GpuRendererInfo } from "./hardware.js";
import { openLiveStage } from "./live-stage.js";
import { PreviewSourceCache } from "./preview-sources.js";
import { remuxAnnexBToMp4 } from "./render.js";
import { createHtmlSourceFrameIndexReader } from "./source-frames.js";
import type { HtmlCaptureBackend, HtmlFrameCaptureWorker, LocalHtmlRenderOptions } from "./types.js";

const PRIORITY_WEIGHT: Readonly<Record<HtmlRenderSegmentPriority, number>> = {
  playhead: 0,
  forward: 1,
  backward: 2,
};

const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const DEFAULT_WORKER_IDLE_MS = 150_000;
const DEFAULT_SEGMENT_TIMEOUT_MS = 90_000;

type SegmentMetadataRecord = {
  readonly signature: string;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: HtmlRenderSegmentArtifact["quality"];
  readonly mediaType: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly updatedAt: number;
  readonly encoder?: HtmlVideoEncoder;
  readonly hardwareEncoder?: boolean;
};

type QueuedEntry = {
  readonly key: string;
  job: HtmlRenderSegmentJob;
  priorityWeight: number;
  order: number;
  enqueuedAt: number;
  readonly promise: Promise<HtmlRenderSegmentArtifact>;
  readonly resolve: (value: HtmlRenderSegmentArtifact) => void;
  readonly reject: (reason: unknown) => void;
  controller: AbortController;
  settled: boolean;
  preempted: boolean;
};

function sanitizeSegment(value: string): string {
  const clean = value.replace(/[^a-zA-Z0-9._-]+/gu, "_").slice(0, 96);
  return clean.length > 0 ? clean : "default";
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

type LiveStage = Awaited<ReturnType<typeof openLiveStage>>;

export type LocalRenderSegmentStoreOptions = LocalHtmlRenderOptions & {
  readonly directory: string;
  readonly chromePath?: string;
  readonly maxBytes?: number;
  readonly workerIdleTimeoutMs?: number;
  readonly backend?: HtmlCaptureBackend;
  readonly gate?: HardwareGate;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

/**
 * Host-owned content-addressed closed-GOP MP4 segment store & preemptible ResourceGovernor.
 * Priority hierarchy: EXPORTING (renderImmediate / active export) > FOREGROUND_BUSY > IDLE_CACHING.
 * Uses a single warm persistent WebGL2 capture worker + persistent ffprobe index + hardware H.264 encoder.
 */
export class LocalRenderSegmentStore implements HtmlRenderSegmentStore {
  readonly #root: string;
  readonly #maxBytes: number;
  readonly #idleTimeoutMs: number;
  readonly #options: LocalHtmlRenderOptions;
  readonly #backend: HtmlCaptureBackend;
  readonly #onGpuObserved: ((info: GpuRendererInfo) => void) | undefined;
  readonly #videoIndexReader = createHtmlSourceFrameIndexReader();

  readonly #queued = new Map<string, QueuedEntry>();
  #activeBackground: QueuedEntry | undefined;
  #pumping: Promise<void> | undefined;
  #workerLock: Promise<void> = Promise.resolve();
  #closed = false;
  readonly #listeners = new Set<(event: HtmlRenderSegmentEvent) => void>();

  // Unified host hardware gate
  readonly #gate: HardwareGate;
  readonly #ownsGate: boolean;
  readonly #unsubscribePreempt: () => void;
  readonly #unsubscribeIdle: () => void;

  readonly #sourceCache = new PreviewSourceCache(64 * 1024 * 1024);
  #stage: LiveStage | undefined;
  #worker: HtmlFrameCaptureWorker | undefined;
  #workerController: AbortController | undefined;
  #installedState: HtmlProgramState | undefined;
  #installedRevision = 0;
  #workerDirty = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #evicting: Promise<void> | undefined;

  constructor(options: LocalRenderSegmentStoreOptions) {
    this.#root = options.directory;
    this.#maxBytes = Math.max(64 * 1024 * 1024, options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES);
    this.#idleTimeoutMs = Math.max(10_000, options.workerIdleTimeoutMs ?? DEFAULT_WORKER_IDLE_MS);
    this.#options = { ...options, indexVideoFrames: this.#videoIndexReader };
    this.#backend = options.backend ?? chromiumHtmlBackend(options.chromePath);
    this.#onGpuObserved = options.onGpuObserved;
    this.#ownsGate = options.gate === undefined;
    this.#gate = options.gate ?? new HardwareGate();
    this.#unsubscribePreempt = this.#gate.onPreempt(reason => this.#preemptBackground(reason));
    this.#unsubscribeIdle = this.#gate.onIdle(() => {
      if (this.#canRunBackground() && this.#queued.size > 0) this.#pump();
    });
  }

  #scopeDir(scope: string): string {
    return join(this.#root, sanitizeSegment(scope));
  }

  #metaPath(scope: string, signature: string): string {
    return join(this.#scopeDir(scope), `${sanitizeSegment(signature)}.json`);
  }

  #entryKey(scope: string, signature: string): string {
    return `${scope}\u0000${signature}`;
  }

  #emit(event: HtmlRenderSegmentEvent): void {
    for (const listener of this.#listeners) {
      try { listener(event); } catch { /* Ignore subscriber failures. */ }
    }
  }

  subscribe(listener: (event: HtmlRenderSegmentEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  beginExport(): () => void {
    return this.#gate.beginExport();
  }

  setForegroundBusy(leaseId: string, busy: boolean, cooldownMs?: number): void {
    if (this.#closed) return;
    this.#gate.setForegroundBusy(leaseId, busy, cooldownMs);
  }

  releaseForegroundLease(leaseId: string): void {
    this.#gate.releaseForegroundLease(leaseId);
  }

  #canRunBackground(): boolean {
    return !this.#closed && this.#gate.canRunBackground();
  }

  #preemptBackground(reason: string): void {
    const active = this.#activeBackground;
    if (active !== undefined && !active.settled) {
      active.preempted = true;
      active.controller.abort(new DOMException(reason, "AbortError"));
    }
  }

  async lookup(scope: string, signature: string): Promise<HtmlRenderSegmentArtifact | undefined> {
    if (this.#closed) return undefined;
    const metaPath = this.#metaPath(scope, signature);
    try {
      const raw = await readFile(metaPath, "utf8");
      const meta = JSON.parse(raw) as SegmentMetadataRecord;
      if (meta.signature !== signature || typeof meta.fileName !== "string") return undefined;
      const address = join(this.#scopeDir(scope), meta.fileName);
      const info = await stat(address);
      if (!info.isFile() || info.size <= 0) return undefined;
      return {
        signature: meta.signature,
        resource: { address, mediaType: meta.mediaType, size: info.size },
        width: meta.width,
        height: meta.height,
        frameCount: meta.frameCount,
        frameRate: meta.frameRate,
        quality: meta.quality,
        ...(meta.encoder === undefined ? {} : { encoder: meta.encoder }),
        ...(meta.hardwareEncoder === undefined ? {} : { hardwareEncoder: meta.hardwareEncoder }),
      };
    } catch {
      return undefined;
    }
  }

  async renderImmediate(
    job: Omit<HtmlRenderSegmentJob, "priority" | "order">,
    signal?: AbortSignal,
  ): Promise<HtmlRenderSegmentArtifact> {
    if (this.#closed) {
      throw new DOMException("Render segment store is closed.", "AbortError");
    }
    signal?.throwIfAborted();
    const existing = await this.lookup(job.scope, job.signature);
    if (existing !== undefined) return existing;

    // Preempt any background idle render so export takes the warm worker immediately.
    this.#preemptBackground("Preempted by immediate delivery segment render.");

    const fullJob: HtmlRenderSegmentJob = { ...job, priority: "playhead", order: 0 };
    const controller = new AbortController();
    const runSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);

    return await this.#withWorkerLock(async () => {
      runSignal.throwIfAborted();
      const cached = await this.lookup(job.scope, job.signature);
      if (cached !== undefined) return cached;
      const artifact = await this.#executeSegment(fullJob, runSignal);
      // Resolve any queued background entry waiting for the exact same signature.
      const key = this.#entryKey(job.scope, job.signature);
      const queued = this.#queued.get(key);
      if (queued !== undefined) {
        this.#queued.delete(key);
        this.#settleSuccess(queued, artifact);
      }
      this.#emit({ scope: job.scope, signature: job.signature, status: "clean", artifact });
      return artifact;
    });
  }

  async renderToFile(
    job: Omit<HtmlRenderSegmentJob, "priority" | "order">,
    destination: string,
    options: { readonly signal?: AbortSignal; readonly onProgress?: (completedFrames: number) => void } = {},
  ): Promise<HtmlRenderSegmentArtifact> {
    if (this.#closed) {
      throw new DOMException("Render segment store is closed.", "AbortError");
    }
    options.signal?.throwIfAborted();
    this.#preemptBackground("Preempted by direct delivery span render.");
    const fullJob: HtmlRenderSegmentJob = { ...job, priority: "playhead", order: 0 };
    const controller = new AbortController();
    const runSignal = options.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, options.signal]);
    return await this.#withWorkerLock(() =>
      this.#executeSegment(fullJob, runSignal, {
        ephemeralDestination: destination,
        ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      }),
    );
  }

  enqueue(job: HtmlRenderSegmentJob): Promise<HtmlRenderSegmentArtifact> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Render segment store is closed.", "AbortError"));
    }
    const key = this.#entryKey(job.scope, job.signature);
    const weight = PRIORITY_WEIGHT[job.priority];
    if (this.#activeBackground?.key === key && !this.#activeBackground.settled) {
      this.#activeBackground.priorityWeight = Math.min(this.#activeBackground.priorityWeight, weight);
      this.#activeBackground.order = Math.min(this.#activeBackground.order, job.order);
      return this.#activeBackground.promise;
    }
    const existing = this.#queued.get(key);
    if (existing !== undefined && !existing.settled) {
      existing.priorityWeight = Math.min(existing.priorityWeight, weight);
      existing.order = Math.min(existing.order, job.order);
      existing.job = job;
      return existing.promise;
    }
    let resolve!: (value: HtmlRenderSegmentArtifact) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<HtmlRenderSegmentArtifact>((res, rej) => { resolve = res; reject = rej; });
    const entry: QueuedEntry = {
      key,
      job,
      priorityWeight: weight,
      order: job.order,
      enqueuedAt: Date.now(),
      promise,
      resolve,
      reject,
      controller: new AbortController(),
      settled: false,
      preempted: false,
    };
    this.#queued.set(key, entry);
    this.#emit({ scope: job.scope, signature: job.signature, status: "queued" });
    if (this.#canRunBackground()) this.#pump();
    return promise;
  }

  cancel(scope: string, signature: string): void {
    const key = this.#entryKey(scope, signature);
    const queued = this.#queued.get(key);
    if (queued !== undefined) {
      this.#queued.delete(key);
      this.#settleError(queued, new DOMException("Render segment job cancelled.", "AbortError"));
      this.#emit({ scope, signature, status: "dirty" });
    }
    if (this.#activeBackground?.key === key) {
      this.#activeBackground.preempted = false;
      this.#activeBackground.controller.abort(new DOMException("Render segment job superseded.", "AbortError"));
    }
  }

  cancelScope(scope: string): void {
    const prefix = `${scope}\u0000`;
    for (const [key, entry] of [...this.#queued]) {
      if (!key.startsWith(prefix)) continue;
      this.#queued.delete(key);
      this.#settleError(entry, new DOMException("Render segment scope cancelled.", "AbortError"));
    }
    if (this.#activeBackground?.key.startsWith(prefix)) {
      this.#activeBackground.preempted = false;
      this.#activeBackground.controller.abort(new DOMException("Render segment scope cancelled.", "AbortError"));
    }
  }

  async clearScope(scope: string): Promise<void> {
    this.cancelScope(scope);
    await rm(this.#scopeDir(scope), { recursive: true, force: true }).catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearIdleTimer();
    this.#unsubscribePreempt();
    this.#unsubscribeIdle();
    if (this.#ownsGate) this.#gate.close();
    for (const entry of [...this.#queued.values()]) {
      this.#settleError(entry, new DOMException("Render segment store closed.", "AbortError"));
    }
    this.#queued.clear();
    if (this.#activeBackground !== undefined) {
      this.#activeBackground.preempted = false;
      this.#activeBackground.controller.abort(new DOMException("Render segment store closed.", "AbortError"));
    }
    await this.#pumping?.catch(() => undefined);
    await this.#workerLock.catch(() => undefined);
    await this.#resetWorker().catch(() => undefined);
    this.#sourceCache.close();
  }

  #withWorkerLock<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#workerLock.then(operation, operation);
    this.#workerLock = next.then(() => undefined, () => undefined);
    return next;
  }

  #settleSuccess(entry: QueuedEntry, artifact: HtmlRenderSegmentArtifact): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.resolve(artifact);
  }

  #settleError(entry: QueuedEntry, error: unknown): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.reject(error);
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #scheduleIdleRelease(): void {
    this.#clearIdleTimer();
    if (this.#closed || this.#worker === undefined || this.#activeBackground !== undefined || this.#queued.size > 0) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#closed || this.#activeBackground !== undefined || this.#queued.size > 0) return;
      void this.#withWorkerLock(() => this.#resetWorker()).catch(() => undefined);
    }, this.#idleTimeoutMs).unref();
  }

  async #resetWorker(): Promise<void> {
    const oldWorker = this.#worker;
    const oldStage = this.#stage;
    this.#workerController?.abort();
    this.#workerController = undefined;
    this.#worker = undefined;
    this.#stage = undefined;
    this.#installedState = undefined;
    this.#installedRevision = 0;
    this.#workerDirty = false;
    try { await oldWorker?.close(); }
    finally { await oldStage?.close(); }
  }

  #pickNext(): QueuedEntry | undefined {
    let best: QueuedEntry | undefined;
    for (const entry of this.#queued.values()) {
      if (
        best === undefined
        || entry.priorityWeight < best.priorityWeight
        || (entry.priorityWeight === best.priorityWeight && entry.order < best.order)
        || (entry.priorityWeight === best.priorityWeight && entry.order === best.order && entry.enqueuedAt < best.enqueuedAt)
      ) {
        best = entry;
      }
    }
    if (best !== undefined) this.#queued.delete(best.key);
    return best;
  }

  #pump(): void {
    this.#clearIdleTimer();
    if (this.#pumping !== undefined || !this.#canRunBackground()) return;
    this.#pumping = (async () => {
      while (this.#canRunBackground()) {
        const entry = this.#pickNext();
        if (entry === undefined) break;
        entry.preempted = false;
        entry.controller = new AbortController();
        this.#activeBackground = entry;
        try {
          const artifact = await this.#withWorkerLock(async () => {
            entry.controller.signal.throwIfAborted();
            if (!this.#canRunBackground()) {
              entry.preempted = true;
              throw new DOMException("Preempted before segment start.", "AbortError");
            }
            const existing = await this.lookup(entry.job.scope, entry.job.signature);
            if (existing !== undefined) return existing;
            this.#emit({ scope: entry.job.scope, signature: entry.job.signature, status: "rendering" });
            return await this.#executeSegment(entry.job, entry.controller.signal);
          });
          this.#settleSuccess(entry, artifact);
          this.#emit({ scope: entry.job.scope, signature: entry.job.signature, status: "clean", artifact });
        } catch (error) {
          if (entry.preempted && !this.#closed && !entry.settled) {
            // Re-queue cleanly when preempted by foreground playback/scrubbing/export.
            entry.preempted = false;
            entry.controller = new AbortController();
            this.#queued.set(entry.key, entry);
            this.#emit({ scope: entry.job.scope, signature: entry.job.signature, status: "queued" });
          } else {
            this.#settleError(entry, error);
            if (isAbortError(error) || entry.controller.signal.aborted) {
              this.#emit({ scope: entry.job.scope, signature: entry.job.signature, status: "dirty" });
            } else {
              this.#emit({
                scope: entry.job.scope,
                signature: entry.job.signature,
                status: "failed",
                diagnostic: error instanceof Error ? error.message : String(error),
              });
            }
          }
        } finally {
          if (this.#activeBackground === entry) this.#activeBackground = undefined;
        }
      }
    })().finally(() => {
      this.#pumping = undefined;
      if (this.#canRunBackground() && this.#queued.size > 0) this.#pump();
      else this.#scheduleIdleRelease();
    });
  }

  async #ensureWarmWorker(
    program: Awaited<ReturnType<HtmlRenderSegmentJob["compileProgram"]>>,
    signal: AbortSignal,
  ): Promise<{ readonly worker: HtmlFrameCaptureWorker; readonly stage: LiveStage }> {
    signal.throwIfAborted();
    if (this.#backend.mode !== "frame-buffer") {
      throw new Error("Render segment store requires a frame-buffer capture backend.");
    }
    const picture = { alpha: "opaque" as const };
    const request = { program, picture, frames: [] };
    if (this.#workerDirty || this.#worker === undefined || this.#stage === undefined || this.#installedState === undefined) {
      await this.#resetWorker();
      this.#stage = await openLiveStage(program, { ...this.#options, signal }, this.#sourceCache);
      signal.throwIfAborted();
      this.#workerController = new AbortController();
      this.#worker = await this.#backend.createWorker(request, this.#stage, {
        ...this.#options,
        signal: this.#workerController.signal,
      });
      if (this.#worker.gpuInfo !== undefined) this.#onGpuObserved?.(this.#worker.gpuInfo);
      this.#installedState = this.#stage.state;
      this.#installedRevision = 0;
      this.#workerDirty = false;
      return { worker: this.#worker, stage: this.#stage };
    }
    this.#workerDirty = true;
    const next = await this.#stage.update(program);
    signal.throwIfAborted();
    const update = diffHtmlProgramState(this.#installedState, next.state, this.#installedRevision, this.#installedRevision + 1);
    try {
      await this.#worker.update(update);
    } catch {
      await this.#resetWorker();
      return await this.#ensureWarmWorker(program, signal);
    }
    this.#installedState = next.state;
    this.#installedRevision = update.revision;
    this.#workerDirty = false;
    return { worker: this.#worker, stage: this.#stage };
  }

  async #executeSegment(
    job: HtmlRenderSegmentJob,
    signal: AbortSignal,
    options?: { readonly ephemeralDestination?: string; readonly onProgress?: (completedFrames: number) => void },
  ): Promise<HtmlRenderSegmentArtifact> {
    signal.throwIfAborted();

    const isEphemeral = options?.ephemeralDestination !== undefined;
    const timeoutController = isEphemeral ? undefined : new AbortController();
    const timer = timeoutController === undefined ? undefined : setTimeout(() => {
      timeoutController.abort(new Error(`Render segment ${job.signature} timed out.`));
    }, DEFAULT_SEGMENT_TIMEOUT_MS).unref();
    const runSignal = timeoutController === undefined
      ? signal
      : AbortSignal.any([signal, timeoutController.signal]);

    try {
      const program = await job.compileProgram(runSignal);
      runSignal.throwIfAborted();
      const { worker, stage } = await this.#ensureWarmWorker(program, runSignal);
      runSignal.throwIfAborted();

      const targetDir = isEphemeral ? dirname(options!.ephemeralDestination!) : this.#scopeDir(job.scope);
      await mkdir(targetDir, { recursive: true });
      return await this.#renderClosedGopMp4(job, targetDir, program, worker, stage, runSignal, options);
    } catch (error) {
      if (!isAbortError(error)) {
        await this.#resetWorker().catch(() => undefined);
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #renderClosedGopMp4(
    job: HtmlRenderSegmentJob,
    targetDir: string,
    program: Awaited<ReturnType<HtmlRenderSegmentJob["compileProgram"]>>,
    worker: HtmlFrameCaptureWorker,
    stage: LiveStage,
    signal: AbortSignal,
    options?: { readonly ephemeralDestination?: string; readonly onProgress?: (completedFrames: number) => void },
  ): Promise<HtmlRenderSegmentArtifact> {
    const ffmpegPath = this.#options.ffmpegPath ?? "ffmpeg";
    const isEphemeral = options?.ephemeralDestination !== undefined;
    const fileName = `${sanitizeSegment(job.signature)}.mp4`;
    const finalPath = isEphemeral ? options!.ephemeralDestination! : join(targetDir, fileName);
    const metaPath = isEphemeral ? undefined : this.#metaPath(job.scope, job.signature);
    const nonce = randomUUID();
    const tmpMedia = join(targetDir, `.${sanitizeSegment(job.signature)}.${nonce}.tmp.mp4`);
    const tmpH264 = join(targetDir, `.${sanitizeSegment(job.signature)}.${nonce}.tmp.h264`);
    const tmpMeta = isEphemeral ? undefined : join(targetDir, `.${sanitizeSegment(job.signature)}.${nonce}.tmp.json`);

    const { width, height } = program.canvas;
    const fps = program.frameRate.numerator / program.frameRate.denominator;
    const gopFrames = Math.min(15, Math.max(1, job.frameCount));

    const encodeWithFfmpegFallback = async (encoder: HtmlVideoEncoder): Promise<void> => {
      const encoderArgs = buildLocalH264EncoderArgs({
        encoder,
        quality: job.quality,
        width,
        height,
        fps,
        gopFrames,
      });
      const ffmpeg = spawn(ffmpegPath, [
        "-hide_banner", "-loglevel", "error", "-y",
        ...encoderArgs.inputArgs,
        "-f", "image2pipe",
        "-framerate", `${program.frameRate.numerator}/${program.frameRate.denominator}`,
        "-i", "pipe:0",
        "-frames:v", String(job.frameCount), "-an",
        ...encoderArgs.outputArgs,
        tmpMedia,
      ], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });

      let stderr = "";
      ffmpeg.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      const exited = once(ffmpeg, "exit") as Promise<[number | null]>;
      const abort = () => { ffmpeg.kill("SIGTERM"); };
      signal.addEventListener("abort", abort, { once: true });

      try {
        let cachedStillBytes: Uint8Array | undefined;
        for (let frame = 0; frame < job.frameCount; frame += 1) {
          signal.throwIfAborted();
          const bytes = job.kind === "still" && cachedStillBytes !== undefined
            ? cachedStillBytes
            : await worker.capture(frame, false, signal);
          if (job.kind === "still" && cachedStillBytes === undefined) cachedStillBytes = bytes;
          signal.throwIfAborted();
          if (!ffmpeg.stdin.write(bytes)) {
            await once(ffmpeg.stdin, "drain");
          }
          options?.onProgress?.(frame + 1);
        }
        ffmpeg.stdin.end();
        const [code] = await exited;
        signal.throwIfAborted();
        if (code !== 0) {
          throw new Error(`Segment encoder (${encoder}) exited with code ${code}: ${stderr.trim() || "unknown error"}`);
        }
      } catch (error) {
        ffmpeg.stdin.destroy();
        ffmpeg.kill("SIGTERM");
        await exited.catch(() => undefined);
        throw error;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    };

    let usedEncoder: HtmlVideoEncoder = "webcodecs";
    let usedHardwareEncoder = true;
    try {
      const token = randomUUID();
      const exportStream = stage.registerExportStream(token, tmpH264, (progress) => {
        options?.onProgress?.(progress.completedFrames);
      });
      try {
        const summary = await worker.exportWebCodecs({
          startFrame: 0,
          endFrameExclusive: job.frameCount,
          width,
          height,
          fps,
          bitrate: computeH264TargetBitrate(job.quality, width, height, fps),
          gopFrames,
          uploadChunkUrl: exportStream.uploadChunkUrl,
          progressUrl: exportStream.progressUrl,
        }, signal);
        await exportStream.close();
        signal.throwIfAborted();
        await remuxAnnexBToMp4({
          h264Path: tmpH264,
          destination: tmpMedia,
          frameRate: program.frameRate,
          ffmpegPath,
          signal,
        });
        usedEncoder = "webcodecs";
        usedHardwareEncoder = summary.hardwareEncoder;
      } catch (error) {
        exportStream.abort();
        await unlink(tmpH264).catch(() => undefined);
        await unlink(tmpMedia).catch(() => undefined);
        if (signal.aborted || isAbortError(error)) throw error;
        const probed = await probeLocalVideoEncoder(ffmpegPath);
        usedEncoder = probed.encoder;
        usedHardwareEncoder = probed.hardware;
        try {
          await encodeWithFfmpegFallback(probed.encoder);
        } catch (fallbackError) {
          if (signal.aborted || isAbortError(fallbackError) || probed.encoder === "libx264") throw fallbackError;
          await unlink(tmpMedia).catch(() => undefined);
          usedEncoder = "libx264";
          usedHardwareEncoder = false;
          await encodeWithFfmpegFallback("libx264");
        }
      } finally {
        await unlink(tmpH264).catch(() => undefined);
      }

      const info = await stat(tmpMedia);
      if (!info.isFile() || info.size <= 0) {
        throw new Error("Encoded render segment file is empty.");
      }

      if (isEphemeral) {
        await rename(tmpMedia, finalPath);
      } else {
        const record: SegmentMetadataRecord = {
          signature: job.signature,
          width: program.canvas.width,
          height: program.canvas.height,
          frameCount: job.frameCount,
          frameRate: program.frameRate,
          quality: job.quality,
          mediaType: "video/mp4",
          fileName,
          bytes: info.size,
          updatedAt: Date.now(),
          encoder: usedEncoder,
          hardwareEncoder: usedHardwareEncoder,
        };
        await writeFile(tmpMeta!, JSON.stringify(record), "utf8");
        await rename(tmpMedia, finalPath);
        await rename(tmpMeta!, metaPath!);
        void this.#enforceQuota();
      }
      return {
        signature: job.signature,
        resource: { address: finalPath, mediaType: "video/mp4", size: info.size },
        width: program.canvas.width,
        height: program.canvas.height,
        frameCount: job.frameCount,
        frameRate: program.frameRate,
        quality: job.quality,
        encoder: usedEncoder,
        hardwareEncoder: usedHardwareEncoder,
      };
    } catch (error) {
      await unlink(tmpMedia).catch(() => undefined);
      if (tmpMeta !== undefined) await unlink(tmpMeta).catch(() => undefined);
      throw error;
    }
  }

  #enforceQuota(): Promise<void> {
    if (this.#evicting !== undefined) return this.#evicting;
    this.#evicting = (async () => {
      try {
        const scopes = await readdir(this.#root, { withFileTypes: true }).catch(() => []);
        const entries: { readonly metaPath: string; readonly mediaPath: string; readonly bytes: number; readonly updatedAt: number }[] = [];
        let total = 0;
        for (const dir of scopes) {
          if (!dir.isDirectory()) continue;
          const scopeDir = join(this.#root, dir.name);
          const files = await readdir(scopeDir).catch(() => []);
          for (const file of files) {
            if (!file.endsWith(".json") || file.startsWith(".")) continue;
            const metaPath = join(scopeDir, file);
            try {
              const meta = JSON.parse(await readFile(metaPath, "utf8")) as SegmentMetadataRecord;
              const mediaPath = join(scopeDir, meta.fileName);
              const bytes = Number.isFinite(meta.bytes) ? meta.bytes : 0;
              total += bytes;
              entries.push({ metaPath, mediaPath, bytes, updatedAt: meta.updatedAt ?? 0 });
            } catch {
              await unlink(metaPath).catch(() => undefined);
            }
          }
        }
        if (total <= this.#maxBytes) return;
        const target = Math.floor(this.#maxBytes * 0.85);
        entries.sort((a, b) => a.updatedAt - b.updatedAt);
        for (const entry of entries) {
          if (total <= target) break;
          await unlink(entry.metaPath).catch(() => undefined);
          await unlink(entry.mediaPath).catch(() => undefined);
          total -= entry.bytes;
        }
      } finally {
        this.#evicting = undefined;
      }
    })();
    return this.#evicting;
  }
}
