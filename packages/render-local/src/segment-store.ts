import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  isolateSubtreeProgram,
  type CachedSubtreeReplacement,
  type HtmlFrameRequest,
  type HtmlVideoSource,
  type PictureOutputColorimetry,
} from "@hypit/picture-program";
import type {
  HtmlRenderSegmentArtifact,
  HtmlRenderSegmentEvent,
  HtmlRenderSegmentJob,
  HtmlRenderSegmentPriority,
  HtmlRenderSegmentSlice,
  HtmlRenderSegmentStore,
  HtmlVideoEncoder,
} from "@hypit/picture-program/video";
import { HardwareGate } from "./hardware-gate.js";
import { buildLocalH264EncoderArgs, probeLocalVideoEncoder, type GpuRendererInfo } from "./hardware.js";
import { renderHtmlVisualLocally } from "./render.js";
import { encodeWebCodecsH264Chunk } from "./webcodecs-chunk.js";
import { createHtmlSourceFrameIndexReader } from "./source-frames.js";
import type { HtmlCaptureBackend, HtmlFrameCaptureWorker, LocalHtmlRenderOptions } from "./types.js";
import { LocalWarmRenderWorker, type WarmLiveStage } from "./warm-worker.js";

const PRIORITY_WEIGHT: Readonly<Record<HtmlRenderSegmentPriority, number>> = {
  playhead: 0,
  forward: 1,
  backward: 2,
};

const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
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
  readonly codec?: string;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly hardwareEncoder?: boolean;
};

type SubtreeMetadataRecord = {
  readonly subtreeSignature: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly updatedAt: number;
  readonly streamIndex: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly startFrame: number;
  readonly interpretation: HtmlVideoSource["interpretation"];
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

export const DEFAULT_PARALLEL_EXPAND_DELAY_MS = 6_000;

export type LocalRenderSegmentStoreOptions = LocalHtmlRenderOptions & {
  readonly directory: string;
  readonly chromePath?: string;
  readonly maxBytes?: number;
  readonly workerIdleTimeoutMs?: number;
  readonly parallelExpandDelayMs?: number;
  readonly backend?: HtmlCaptureBackend;
  readonly gate?: HardwareGate;
  readonly warmWorker?: LocalWarmRenderWorker;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

/**
 * Host-owned content-addressed closed-GOP MP4 segment store & preemptible ResourceGovernor.
 * Priority hierarchy: EXPORTING (renderImmediate / active export) > FOREGROUND_BUSY > IDLE_CACHING.
 * Shares the host-owned multi-slot persistent WebGPU capture pool with full exports via LocalWarmRenderWorker.
 */
export class LocalRenderSegmentStore implements HtmlRenderSegmentStore {
  readonly #root: string;
  readonly #maxBytes: number;
  readonly #options: LocalHtmlRenderOptions;
  readonly #warmWorker: LocalWarmRenderWorker;
  readonly #ownsWarmWorker: boolean;

  readonly #queued = new Map<string, QueuedEntry>();
  readonly #activeBySlot = new Map<number, QueuedEntry>();
  readonly #pumpBySlot = new Map<number, Promise<void>>();
  #closed = false;
  #prerenderEnabled = true;
  readonly #listeners = new Set<(event: HtmlRenderSegmentEvent) => void>();

  // Unified host hardware gate & two-stage idle ramp (warm slot 0 at cooldown, full parallel after sustained idle)
  readonly #gate: HardwareGate;
  readonly #ownsGate: boolean;
  readonly #parallelExpandDelayMs: number;
  readonly #unsubscribePreempt: () => void;
  readonly #unsubscribeIdle: () => void;
  #parallelExpanded = false;
  #parallelExpandTimer: ReturnType<typeof setTimeout> | undefined;
  #evicting: Promise<void> | undefined;

  constructor(options: LocalRenderSegmentStoreOptions) {
    this.#root = options.directory;
    this.#maxBytes = Math.max(64 * 1024 * 1024, options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES);
    this.#parallelExpandDelayMs = Math.max(0, options.parallelExpandDelayMs ?? DEFAULT_PARALLEL_EXPAND_DELAY_MS);
    const indexVideoFrames = options.indexVideoFrames ?? createHtmlSourceFrameIndexReader();
    this.#options = { ...options, indexVideoFrames };
    this.#ownsWarmWorker = options.warmWorker === undefined;
    this.#warmWorker = options.warmWorker ?? new LocalWarmRenderWorker({
      ...this.#options,
      ...(options.chromePath === undefined ? {} : { chromePath: options.chromePath }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.workerIdleTimeoutMs === undefined ? {} : { workerIdleTimeoutMs: options.workerIdleTimeoutMs }),
      ...(options.onGpuObserved === undefined ? {} : { onGpuObserved: options.onGpuObserved }),
    });
    this.#ownsGate = options.gate === undefined;
    this.#gate = options.gate ?? new HardwareGate();
    this.#unsubscribePreempt = this.#gate.onPreempt(reason => this.#preemptBackground(reason));
    this.#unsubscribeIdle = this.#gate.onIdle(() => {
      if (this.#canRunBackground()) {
        this.#scheduleParallelExpand();
        if (this.#queued.size > 0) this.#pump();
      }
    });
  }

  #scopeDir(scope: string): string {
    return join(this.#root, sanitizeSegment(scope));
  }

  #metaPath(scope: string, signature: string): string {
    return join(this.#scopeDir(scope), `${sanitizeSegment(signature)}.json`);
  }

  #subtreeDir(scope: string): string {
    return join(this.#scopeDir(scope), "subtrees");
  }

  #subtreeMetaPath(scope: string, subtreeSignature: string): string {
    return join(this.#subtreeDir(scope), `${sanitizeSegment(subtreeSignature)}.json`);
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

  setForegroundBusy(
    leaseId: string,
    busy: boolean,
    cooldownMs?: number,
    options?: { readonly releaseAuxiliary?: boolean },
  ): void {
    if (this.#closed) return;
    this.#gate.setForegroundBusy(leaseId, busy, cooldownMs);
    if (busy && options?.releaseAuxiliary === true && !this.#gate.isExporting()) {
      this.#warmWorker.releaseAuxiliarySlots();
    }
  }

  releaseForegroundLease(leaseId: string): void {
    this.#gate.releaseForegroundLease(leaseId);
  }

  isPrerenderEnabled(): boolean {
    return this.#prerenderEnabled;
  }

  setPrerenderEnabled(enabled: boolean): void {
    if (this.#closed || this.#prerenderEnabled === enabled) return;
    this.#prerenderEnabled = enabled;
    if (!enabled) {
      this.#preemptBackground("Idle prerendering disabled.");
      if (!this.#gate.isExporting()) {
        this.#warmWorker.releaseAuxiliarySlots();
      }
      return;
    }
    if (this.#canRunBackground()) {
      this.#scheduleParallelExpand();
      if (this.#queued.size > 0) this.#pump();
    }
  }

  #canRunBackground(): boolean {
    return !this.#closed && this.#prerenderEnabled && this.#gate.canRunBackground();
  }

  #findActiveByKey(key: string): QueuedEntry | undefined {
    for (const active of this.#activeBySlot.values()) {
      if (active.key === key) return active;
    }
    return undefined;
  }

  #emitJobStatus(
    job: Pick<HtmlRenderSegmentJob, "scope" | "signature" | "slices">,
    status: Exclude<HtmlRenderSegmentEvent["status"], "clean">,
    diagnostic?: string,
  ): void {
    const slices = job.slices;
    if (slices !== undefined && slices.length > 0) {
      for (const slice of slices) {
        this.#emit({
          scope: job.scope,
          signature: slice.signature,
          status,
          ...(diagnostic === undefined ? {} : { diagnostic }),
        });
      }
      return;
    }
    this.#emit({
      scope: job.scope,
      signature: job.signature,
      status,
      ...(diagnostic === undefined ? {} : { diagnostic }),
    });
  }

  #clearParallelExpandTimer(): void {
    if (this.#parallelExpandTimer !== undefined) {
      clearTimeout(this.#parallelExpandTimer);
      this.#parallelExpandTimer = undefined;
    }
  }

  #scheduleParallelExpand(): void {
    if (this.#closed || this.#parallelExpanded || this.#parallelExpandTimer !== undefined || !this.#canRunBackground()) {
      return;
    }
    if (this.#parallelExpandDelayMs === 0) {
      this.#parallelExpanded = true;
      return;
    }
    this.#parallelExpandTimer = setTimeout(() => {
      this.#parallelExpandTimer = undefined;
      if (this.#closed || !this.#canRunBackground()) return;
      this.#parallelExpanded = true;
      if (this.#queued.size > 0) this.#pump();
    }, this.#parallelExpandDelayMs).unref();
  }

  #preemptBackground(reason: string): void {
    this.#clearParallelExpandTimer();
    this.#parallelExpanded = false;
    for (const active of this.#activeBySlot.values()) {
      if (!active.settled) {
        active.preempted = true;
        active.controller.abort(new DOMException(reason, "AbortError"));
      }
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
        ...(meta.codec === undefined ? {} : { codec: meta.codec }),
        ...(meta.colorimetry === undefined ? {} : { colorimetry: meta.colorimetry }),
        ...(meta.hardwareEncoder === undefined ? {} : { hardwareEncoder: meta.hardwareEncoder }),
      };
    } catch {
      return undefined;
    }
  }

  async lookupSubtree(scope: string, subtreeSignature: string): Promise<CachedSubtreeReplacement | undefined> {
    if (this.#closed) return undefined;
    const metaPath = this.#subtreeMetaPath(scope, subtreeSignature);
    try {
      const raw = await readFile(metaPath, "utf8");
      const meta = JSON.parse(raw) as SubtreeMetadataRecord;
      if (meta.subtreeSignature !== subtreeSignature || typeof meta.fileName !== "string") return undefined;
      const address = join(this.#subtreeDir(scope), meta.fileName);
      const info = await stat(address);
      if (!info.isFile() || info.size <= 0) return undefined;
      return {
        subtreeSignature: meta.subtreeSignature,
        resource: { address, mediaType: meta.mediaType, size: info.size },
        streamIndex: meta.streamIndex,
        frameCount: meta.frameCount,
        frameRate: meta.frameRate,
        interpretation: meta.interpretation,
        startFrame: meta.startFrame,
      };
    } catch {
      return undefined;
    }
  }

  async cacheSubtree(
    scope: string,
    program: HtmlFrameRequest["program"],
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<CachedSubtreeReplacement> {
    if (this.#closed) {
      throw new DOMException("Render segment store is closed.", "AbortError");
    }
    signal?.throwIfAborted();
    const subtreeSignature = program.document.compositor.subtreeSignatures?.[nodeId];
    if (subtreeSignature === undefined) {
      throw new Error(`Compositor node ${nodeId} does not have a compiled subtreeSignature.`);
    }
    const existing = await this.lookupSubtree(scope, subtreeSignature);
    if (existing !== undefined) return existing;

    const { program: isolated, startFrame, frameCount } = isolateSubtreeProgram(program, nodeId);
    const dir = this.#subtreeDir(scope);
    await mkdir(dir, { recursive: true });
    const fileName = `${sanitizeSegment(subtreeSignature)}.mov`;
    const finalPath = join(dir, fileName);
    const metaPath = this.#subtreeMetaPath(scope, subtreeSignature);
    const nonce = randomUUID();
    const tmpMedia = join(dir, `.${sanitizeSegment(subtreeSignature)}.${nonce}.tmp.mov`);
    const tmpMeta = join(dir, `.${sanitizeSegment(subtreeSignature)}.${nonce}.tmp.json`);

    try {
      await renderHtmlVisualLocally({
        backend: this.#warmWorker.backend,
        request: {
          program: isolated,
          picture: { alpha: "straight" },
          quality: "high",
          range: { startFrame, endFrameExclusive: startFrame + frameCount },
        },
        destination: tmpMedia,
        options: {
          ...(this.#options.ffmpegPath === undefined ? {} : { ffmpegPath: this.#options.ffmpegPath }),
          ...(this.#options.ffprobePath === undefined ? {} : { ffprobePath: this.#options.ffprobePath }),
          ...(this.#options.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: this.#options.remuxCacheRoot }),
          ...(this.#options.indexVideoFrames === undefined ? {} : { indexVideoFrames: this.#options.indexVideoFrames }),
          format: "mov-prores4444",
          ...(signal === undefined ? {} : { signal }),
        },
      });
      signal?.throwIfAborted();
      const info = await stat(tmpMedia);
      if (!info.isFile() || info.size <= 0) {
        throw new Error(`Cached subtree ${subtreeSignature} rendered an empty file.`);
      }
      const interpretation: HtmlVideoSource["interpretation"] = {
        codedWidth: isolated.canvas.width,
        codedHeight: isolated.canvas.height,
        sampleAspectRatio: { numerator: 1, denominator: 1 },
        rotationDegrees: 0,
        picture: {
          colorPrimaries: "bt709",
          colorTransfer: "bt709",
          colorMatrix: "bt709",
          colorRange: "limited",
          bitDepth: 8,
          alphaMode: "straight",
        },
      };
      const record: SubtreeMetadataRecord = {
        subtreeSignature,
        fileName,
        mediaType: "video/quicktime",
        bytes: info.size,
        updatedAt: Date.now(),
        streamIndex: 0,
        frameCount,
        frameRate: isolated.frameRate,
        startFrame,
        interpretation,
      };
      await writeFile(tmpMeta, JSON.stringify(record), "utf8");
      await rename(tmpMedia, finalPath);
      await rename(tmpMeta, metaPath);
      void this.#enforceQuota();
      return {
        subtreeSignature,
        resource: { address: finalPath, mediaType: "video/quicktime", size: info.size },
        streamIndex: 0,
        frameCount,
        frameRate: isolated.frameRate,
        interpretation,
        startFrame,
      };
    } catch (error) {
      await unlink(tmpMedia).catch(() => undefined);
      await unlink(tmpMeta).catch(() => undefined);
      throw error;
    }
  }

  #publishRenderedArtifacts(scope: string, artifacts: readonly HtmlRenderSegmentArtifact[]): void {
    for (const artifact of artifacts) {
      const key = this.#entryKey(scope, artifact.signature);
      const queued = this.#queued.get(key);
      if (queued !== undefined) {
        this.#queued.delete(key);
        this.#settleSuccess(queued, artifact);
      }
      this.#emit({ scope, signature: artifact.signature, status: "clean", artifact });
    }
  }

  async #lookupAllSlices(job: Pick<HtmlRenderSegmentJob, "scope" | "signature" | "slices">): Promise<HtmlRenderSegmentArtifact | undefined> {
    if (job.slices === undefined || job.slices.length === 0) {
      return await this.lookup(job.scope, job.signature);
    }
    let primary: HtmlRenderSegmentArtifact | undefined;
    for (const slice of job.slices) {
      const hit = await this.lookup(job.scope, slice.signature);
      if (hit === undefined) return undefined;
      if (slice.signature === job.signature || primary === undefined) primary = hit;
    }
    return primary;
  }

  async renderImmediate(
    job: Omit<HtmlRenderSegmentJob, "priority" | "order">,
    signal?: AbortSignal,
  ): Promise<HtmlRenderSegmentArtifact> {
    if (this.#closed) {
      throw new DOMException("Render segment store is closed.", "AbortError");
    }
    signal?.throwIfAborted();
    const existing = await this.#lookupAllSlices(job);
    if (existing !== undefined) return existing;

    // Preempt any background idle render so export takes the warm worker immediately.
    this.#preemptBackground("Preempted by immediate delivery segment render.");

    const fullJob: HtmlRenderSegmentJob = { ...job, priority: "playhead", order: 0 };
    const controller = new AbortController();
    const runSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);

    return await this.#warmWorker.serialize(async () => {
      runSignal.throwIfAborted();
      const cached = await this.#lookupAllSlices(job);
      if (cached !== undefined) return cached;
      const { primary, artifacts } = await this.#executeSegment(fullJob, runSignal);
      this.#publishRenderedArtifacts(job.scope, artifacts);
      return primary;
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
    const { primary } = await this.#warmWorker.serialize(() =>
      this.#executeSegment(fullJob, runSignal, {
        ephemeralDestination: destination,
        ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      }),
    );
    return primary;
  }

  enqueue(job: HtmlRenderSegmentJob): Promise<HtmlRenderSegmentArtifact> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Render segment store is closed.", "AbortError"));
    }
    const key = this.#entryKey(job.scope, job.signature);
    const weight = PRIORITY_WEIGHT[job.priority];
    const active = this.#findActiveByKey(key);
    if (active !== undefined && !active.settled) {
      active.priorityWeight = weight;
      active.order = job.order;
      return active.promise;
    }
    const existing = this.#queued.get(key);
    if (existing !== undefined && !existing.settled) {
      existing.priorityWeight = weight;
      existing.order = job.order;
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
      this.#emitJobStatus(queued.job, "dirty");
    }
    const active = this.#findActiveByKey(key);
    if (active !== undefined) {
      active.preempted = false;
      active.controller.abort(new DOMException("Render segment job superseded.", "AbortError"));
    }
  }

  cancelScope(scope: string): void {
    const prefix = `${scope}\u0000`;
    for (const [key, entry] of [...this.#queued]) {
      if (!key.startsWith(prefix)) continue;
      this.#queued.delete(key);
      this.#settleError(entry, new DOMException("Render segment scope cancelled.", "AbortError"));
      this.#emitJobStatus(entry.job, "dirty");
    }
    for (const active of this.#activeBySlot.values()) {
      if (!active.key.startsWith(prefix)) continue;
      active.preempted = false;
      active.controller.abort(new DOMException("Render segment scope cancelled.", "AbortError"));
    }
  }

  async clearScope(scope: string): Promise<void> {
    this.cancelScope(scope);
    await rm(this.#scopeDir(scope), { recursive: true, force: true }).catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearParallelExpandTimer();
    this.#unsubscribePreempt();
    this.#unsubscribeIdle();
    if (this.#ownsGate) this.#gate.close();
    for (const entry of [...this.#queued.values()]) {
      this.#settleError(entry, new DOMException("Render segment store closed.", "AbortError"));
    }
    this.#queued.clear();
    for (const active of this.#activeBySlot.values()) {
      active.preempted = false;
      active.controller.abort(new DOMException("Render segment store closed.", "AbortError"));
    }
    await Promise.allSettled([...this.#pumpBySlot.values()]);
    if (this.#ownsWarmWorker) {
      await this.#warmWorker.close().catch(() => undefined);
    }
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
    if (!this.#canRunBackground() || this.#queued.size === 0) return;
    if (!this.#parallelExpanded) this.#scheduleParallelExpand();
    // Two-stage idle ramp: run the already-warm slot 0 alone during short pauses (zero cold-start
    // ramp), and fan out auxiliary slots only after sustained idle AND observed hardware GPU info.
    const maxSlots = !this.#parallelExpanded || this.#warmWorker.gpuInfo === undefined
      ? 1
      : this.#warmWorker.parallelBudget();
    const desired = Math.min(maxSlots, this.#queued.size + this.#activeBySlot.size);
    for (let slot = 0; slot < desired; slot += 1) {
      if (!this.#pumpBySlot.has(slot)) {
        this.#startSlotPump(slot);
      }
    }
  }

  #startSlotPump(slotIndex: number): void {
    const loop = (async () => {
      while (this.#canRunBackground()) {
        if (slotIndex > 0 && slotIndex >= this.#warmWorker.parallelBudget()) break;
        const entry = this.#pickNext();
        if (entry === undefined) break;
        entry.preempted = false;
        entry.controller = new AbortController();
        this.#activeBySlot.set(slotIndex, entry);
        try {
          const result = await this.#warmWorker.serializeSlot(slotIndex, async () => {
            entry.controller.signal.throwIfAborted();
            if (!this.#canRunBackground()) {
              entry.preempted = true;
              throw new DOMException("Preempted before segment start.", "AbortError");
            }
            const existing = await this.#lookupAllSlices(entry.job);
            if (existing !== undefined) return { primary: existing, artifacts: [existing] };
            this.#emitJobStatus(entry.job, "rendering");
            return await this.#executeSegment(entry.job, entry.controller.signal, { slotIndex });
          });
          this.#settleSuccess(entry, result.primary);
          this.#publishRenderedArtifacts(entry.job.scope, result.artifacts);
        } catch (error) {
          if (entry.preempted && !this.#closed && !entry.settled) {
            // Re-queue cleanly when preempted by foreground playback/scrubbing/export.
            entry.preempted = false;
            entry.controller = new AbortController();
            this.#queued.set(entry.key, entry);
            this.#emitJobStatus(entry.job, "queued");
          } else if (
            slotIndex > 0
            && !isAbortError(error)
            && !entry.controller.signal.aborted
            && !this.#closed
            && !entry.settled
          ) {
            // Auxiliary slot hit a hardware encoder or runtime ceiling: retire this lane and re-queue.
            this.#warmWorker.recordParallelCeiling(slotIndex);
            entry.controller = new AbortController();
            this.#queued.set(entry.key, entry);
            this.#emitJobStatus(entry.job, "queued");
            if (this.#activeBySlot.get(slotIndex) === entry) this.#activeBySlot.delete(slotIndex);
            this.#pump();
            break;
          } else {
            this.#settleError(entry, error);
            if (isAbortError(error) || entry.controller.signal.aborted) {
              this.#emitJobStatus(entry.job, "dirty");
            } else {
              this.#emitJobStatus(
                entry.job,
                "failed",
                error instanceof Error ? error.message : String(error),
              );
            }
          }
        } finally {
          if (this.#activeBySlot.get(slotIndex) === entry) this.#activeBySlot.delete(slotIndex);
        }
      }
    })().finally(() => {
      if (this.#pumpBySlot.get(slotIndex) === loop) this.#pumpBySlot.delete(slotIndex);
      if (this.#canRunBackground() && this.#queued.size > 0) this.#pump();
    });
    this.#pumpBySlot.set(slotIndex, loop);
  }

  async #executeSegment(
    job: HtmlRenderSegmentJob,
    signal: AbortSignal,
    options?: {
      readonly slotIndex?: number;
      readonly ephemeralDestination?: string;
      readonly onProgress?: (completedFrames: number) => void;
    },
  ): Promise<{ readonly primary: HtmlRenderSegmentArtifact; readonly artifacts: readonly HtmlRenderSegmentArtifact[] }> {
    signal.throwIfAborted();

    const slotIndex = options?.slotIndex ?? 0;
    const isEphemeral = options?.ephemeralDestination !== undefined;
    const timeoutController = isEphemeral ? undefined : new AbortController();
    const sliceCount = Math.max(1, job.slices?.length ?? 1);
    const timer = timeoutController === undefined ? undefined : setTimeout(() => {
      timeoutController.abort(new Error(`Render segment ${job.signature} timed out.`));
    }, DEFAULT_SEGMENT_TIMEOUT_MS * sliceCount).unref();
    const runSignal = timeoutController === undefined
      ? signal
      : AbortSignal.any([signal, timeoutController.signal]);

    try {
      const program = await job.compileProgram(runSignal);
      runSignal.throwIfAborted();
      const { worker, stage } = await this.#warmWorker.prepareInsideSlot(slotIndex, program, runSignal);
      runSignal.throwIfAborted();
      // Once slot 0 observes host GPU info, immediately fan out auxiliary slots if more segments are queued.
      if (slotIndex === 0 && !isEphemeral && this.#queued.size > 0 && this.#canRunBackground()) {
        this.#pump();
      }

      const targetDir = isEphemeral ? dirname(options!.ephemeralDestination!) : this.#scopeDir(job.scope);
      await mkdir(targetDir, { recursive: true });
      return await this.#renderClosedGopMp4(job, targetDir, program, worker, stage, runSignal, options);
    } catch (error) {
      if (!isAbortError(error)) {
        await this.#warmWorker.resetInsideSlot(slotIndex).catch(() => undefined);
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
    stage: WarmLiveStage,
    signal: AbortSignal,
    options?: {
      readonly slotIndex?: number;
      readonly ephemeralDestination?: string;
      readonly onProgress?: (completedFrames: number) => void;
    },
  ): Promise<{ readonly primary: HtmlRenderSegmentArtifact; readonly artifacts: readonly HtmlRenderSegmentArtifact[] }> {
    const ffmpegPath = this.#options.ffmpegPath ?? "ffmpeg";
    const isEphemeral = options?.ephemeralDestination !== undefined;
    const { width, height } = program.canvas;
    const fps = program.frameRate.numerator / program.frameRate.denominator;
    const slices: readonly HtmlRenderSegmentSlice[] = !isEphemeral && job.slices !== undefined && job.slices.length > 0
      ? [...job.slices].sort((a, b) => a.startFrame - b.startFrame)
      : [{ signature: job.signature, startFrame: 0, frameCount: job.frameCount }];

    const artifacts: HtmlRenderSegmentArtifact[] = [];
    let completedFramesPrefix = 0;

    for (const slice of slices) {
      signal.throwIfAborted();
      const fileName = `${sanitizeSegment(slice.signature)}.mp4`;
      const finalPath = isEphemeral ? options!.ephemeralDestination! : join(targetDir, fileName);
      const metaPath = isEphemeral ? undefined : this.#metaPath(job.scope, slice.signature);
      const nonce = randomUUID();
      const tmpMedia = join(targetDir, `.${sanitizeSegment(slice.signature)}.${nonce}.tmp.mp4`);
      const tmpH264 = join(targetDir, `.${sanitizeSegment(slice.signature)}.${nonce}.tmp.h264`);
      const tmpMeta = isEphemeral ? undefined : join(targetDir, `.${sanitizeSegment(slice.signature)}.${nonce}.tmp.json`);
      const gopFrames = Math.min(15, Math.max(1, slice.frameCount));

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
          "-frames:v", String(slice.frameCount), "-an",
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
          for (let offset = 0; offset < slice.frameCount; offset += 1) {
            signal.throwIfAborted();
            const frame = slice.startFrame + offset;
            const bytes = job.kind === "still" && cachedStillBytes !== undefined
              ? cachedStillBytes
              : await worker.capture(frame, false, signal);
            if (job.kind === "still" && cachedStillBytes === undefined) cachedStillBytes = bytes;
            signal.throwIfAborted();
            if (!ffmpeg.stdin.write(bytes)) {
              await once(ffmpeg.stdin, "drain");
            }
            options?.onProgress?.(completedFramesPrefix + offset + 1);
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
      let usedCodec: string | undefined;
      let usedColorimetry: PictureOutputColorimetry | undefined;
      let usedHardwareEncoder = true;
      try {
        try {
          const { summary } = await encodeWebCodecsH264Chunk({
            worker,
            staged: stage,
            startFrame: slice.startFrame,
            endFrameExclusive: slice.startFrame + slice.frameCount,
            width,
            height,
            frameRate: program.frameRate,
            quality: job.quality,
            gopFrames,
            destination: tmpMedia,
            h264Path: tmpH264,
            ffmpegPath,
            onProgress: (progress) => {
              options?.onProgress?.(completedFramesPrefix + progress.completedFrames);
            },
            validateSummary: (result) => {
              if ((options?.slotIndex ?? 0) > 0 && this.#warmWorker.gpuInfo?.hardwareAccelerated === true && !result.hardwareEncoder) {
                throw new Error("Auxiliary WebCodecs encoder fell back to software.");
              }
            },
            signal,
          });
          usedEncoder = "webcodecs";
          usedCodec = summary.codec;
          usedColorimetry = summary.colorimetry;
          usedHardwareEncoder = summary.hardwareEncoder;
        } catch (error) {
          await unlink(tmpMedia).catch(() => undefined);
          if (signal.aborted || isAbortError(error) || (options?.slotIndex ?? 0) > 0) throw error;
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
        }

        const info = await stat(tmpMedia);
        if (!info.isFile() || info.size <= 0) {
          throw new Error("Encoded render segment file is empty.");
        }

        if (isEphemeral) {
          await rename(tmpMedia, finalPath);
        } else {
          const record: SegmentMetadataRecord = {
            signature: slice.signature,
            width: program.canvas.width,
            height: program.canvas.height,
            frameCount: slice.frameCount,
            frameRate: program.frameRate,
            quality: job.quality,
            mediaType: "video/mp4",
            fileName,
            bytes: info.size,
            updatedAt: Date.now(),
            encoder: usedEncoder,
            ...(usedCodec === undefined ? {} : { codec: usedCodec }),
            ...(usedColorimetry === undefined ? {} : { colorimetry: usedColorimetry }),
            hardwareEncoder: usedHardwareEncoder,
          };
          await writeFile(tmpMeta!, JSON.stringify(record), "utf8");
          await rename(tmpMedia, finalPath);
          await rename(tmpMeta!, metaPath!);
        }
        artifacts.push({
          signature: slice.signature,
          resource: { address: finalPath, mediaType: "video/mp4", size: info.size },
          width: program.canvas.width,
          height: program.canvas.height,
          frameCount: slice.frameCount,
          frameRate: program.frameRate,
          quality: job.quality,
          encoder: usedEncoder,
          ...(usedCodec === undefined ? {} : { codec: usedCodec }),
          ...(usedColorimetry === undefined ? {} : { colorimetry: usedColorimetry }),
          hardwareEncoder: usedHardwareEncoder,
        });
        completedFramesPrefix += slice.frameCount;
      } catch (error) {
        await unlink(tmpMedia).catch(() => undefined);
        if (tmpMeta !== undefined) await unlink(tmpMeta).catch(() => undefined);
        throw error;
      }
    }

    if (!isEphemeral) void this.#enforceQuota();
    const primary = artifacts.find(entry => entry.signature === job.signature) ?? artifacts[0]!;
    return { primary, artifacts };
  }

  #enforceQuota(): Promise<void> {
    if (this.#evicting !== undefined) return this.#evicting;
    this.#evicting = (async () => {
      try {
        const scopes = await readdir(this.#root, { withFileTypes: true }).catch(() => []);
        const entries: { readonly metaPath: string; readonly mediaPath: string; readonly bytes: number; readonly updatedAt: number }[] = [];
        let total = 0;
        const scanDirectory = async (dirPath: string): Promise<void> => {
          const files = await readdir(dirPath).catch(() => []);
          for (const file of files) {
            if (!file.endsWith(".json") || file.startsWith(".")) continue;
            const metaPath = join(dirPath, file);
            try {
              const meta = JSON.parse(await readFile(metaPath, "utf8")) as { fileName?: string; bytes?: number; updatedAt?: number };
              if (typeof meta.fileName !== "string") {
                await unlink(metaPath).catch(() => undefined);
                continue;
              }
              const mediaPath = join(dirPath, meta.fileName);
              const bytes = Number.isFinite(meta.bytes) ? meta.bytes! : 0;
              total += bytes;
              entries.push({ metaPath, mediaPath, bytes, updatedAt: meta.updatedAt ?? 0 });
            } catch {
              await unlink(metaPath).catch(() => undefined);
            }
          }
        };
        for (const dir of scopes) {
          if (!dir.isDirectory()) continue;
          const scopeDir = join(this.#root, dir.name);
          await scanDirectory(scopeDir);
          await scanDirectory(join(scopeDir, "subtrees"));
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
