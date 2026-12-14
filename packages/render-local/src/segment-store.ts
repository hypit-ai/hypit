import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { VideoPackedAlpha } from "@hypit/media";
import {
  isolateSubtreeProgram,
  type CachedSubtreeReplacement,
  type PictureFrameRequest,
  type PictureRect,
  type PictureVideoSource,
  type PictureOutputColorimetry,
} from "@hypit/picture-program";
import type {
  PictureRenderForegroundPressure,
  PictureRenderSegmentArtifact,
  PictureRenderSegmentEvent,
  PictureRenderSegmentJob,
  PictureRenderSegmentPriority,
  PictureRenderSegmentSlice,
  PictureRenderSegmentStore,
  PictureRenderSubtreeJob,
  PictureVideoEncoder,
} from "@hypit/picture-program/video";
import { RenderClientGpuGate } from "./hardware-gate.js";
import { computeH264TargetBitrate, probeLocalVideoEncoder, type GpuRendererInfo } from "./hardware.js";
import { remuxAnnexBToMp4, runRawRgbaExportChunk } from "./render.js";
import { createPictureSourceFrameIndexReader } from "./source-frames.js";
import {
  type PictureFrameCaptureWorker,
  type LocalPictureRenderOptions,
  type PictureWorkerBackend,
} from "./types.js";
import { LocalWarmRenderWorker, type WarmLiveStage } from "./warm-worker.js";

const PRIORITY_WEIGHT: Readonly<Record<PictureRenderSegmentPriority, number>> = {
  playhead: 0,
  forward: 1,
  backward: 2,
};

const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const DEFAULT_SEGMENT_TIMEOUT_MS = 90_000;
/** Sustained idle delay after cooldown before fanning out auxiliary prerender slots (2s + 6s = 8s). */
export const DEFAULT_PARALLEL_EXPAND_DELAY_MS = 6_000;

type SegmentMetadataRecord = {
  readonly signature: string;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: PictureRenderSegmentArtifact["quality"];
  readonly mediaType: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly updatedAt: number;
  readonly encoder?: PictureVideoEncoder;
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
  readonly reference?: PictureRect;
  readonly interpretation: PictureVideoSource["interpretation"];
  readonly packedAlpha: VideoPackedAlpha;
};

type QueuedSegmentEntry = {
  readonly kind: "segment";
  readonly key: string;
  job: PictureRenderSegmentJob;
  priorityWeight: number;
  order: number;
  enqueuedAt: number;
  readonly promise: Promise<PictureRenderSegmentArtifact>;
  readonly resolve: (value: PictureRenderSegmentArtifact) => void;
  readonly reject: (reason: unknown) => void;
  controller: AbortController;
  settled: boolean;
  preempted: boolean;
};

type QueuedSubtreeEntry = {
  readonly kind: "subtree";
  readonly key: string;
  job: PictureRenderSubtreeJob;
  priorityWeight: number;
  order: number;
  enqueuedAt: number;
  readonly promise: Promise<CachedSubtreeReplacement>;
  readonly resolve: (value: CachedSubtreeReplacement) => void;
  readonly reject: (reason: unknown) => void;
  controller: AbortController;
  settled: boolean;
  preempted: boolean;
};

type QueuedEntry = QueuedSegmentEntry | QueuedSubtreeEntry;

function sanitizeSegment(value: string): string {
  const clean = value.replace(/[^a-zA-Z0-9._-]+/gu, "_").slice(0, 96);
  return clean.length > 0 ? clean : "default";
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

export type LocalRenderSegmentStoreOptions = LocalPictureRenderOptions & {
  readonly directory: string;
  readonly chromePath?: string;
  readonly maxBytes?: number;
  readonly workerIdleTimeoutMs?: number;
  /** Sustained idle delay after foreground cooldown before expanding auxiliary background slots. */
  readonly parallelExpandDelayMs?: number;
  readonly backend?: PictureWorkerBackend;
  readonly gpuGate?: RenderClientGpuGate;
  readonly warmWorker?: LocalWarmRenderWorker;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

/**
 * Host-owned content-addressed closed-GOP MP4 segment store & preemptible ResourceGovernor.
 * Priority hierarchy: EXPORTING (renderImmediate / active export) > FOREGROUND_BUSY > IDLE_CACHING.
 * Shares the host-owned multi-slot persistent WebGPU capture pool with full exports via LocalWarmRenderWorker.
 */
export class LocalRenderSegmentStore implements PictureRenderSegmentStore {
  readonly #root: string;
  readonly #maxBytes: number;
  readonly #options: LocalPictureRenderOptions;
  readonly #warmWorker: LocalWarmRenderWorker;
  readonly #ownsWarmWorker: boolean;

  readonly #queued = new Map<string, QueuedEntry>();
  readonly #activeBySlot = new Map<number, QueuedEntry>();
  readonly #pumpBySlot = new Map<number, Promise<void>>();
  /** Single-authority in-memory index of remote browser `client-opfs(clientId)` segments & subtrees. */
  readonly #opfsSegments = new Map<string, PictureRenderSegmentArtifact>();
  readonly #opfsSubtrees = new Map<string, Map<string, CachedSubtreeReplacement>>();
  readonly #materializing = new Map<string, Promise<PictureRenderSegmentArtifact | undefined>>();
  #closed = false;
  readonly #listeners = new Set<(event: PictureRenderSegmentEvent) => void>();

  // Render-client GPU & encoder gate + two-stage idle ramp (warm slot 0 at cooldown, full parallel after sustained idle)
  readonly #gpuGate: RenderClientGpuGate;
  readonly #ownsGpuGate: boolean;
  readonly #parallelExpandDelayMs: number;
  readonly #unsubscribePreempt: () => void;
  readonly #unsubscribeIdle: () => void;
  readonly #unsubscribeTopology: (() => void) | undefined;
  #parallelExpanded = false;
  #parallelExpandTimer: ReturnType<typeof setTimeout> | undefined;
  #evicting: Promise<void> | undefined;
  #softwareGpu = false;

  constructor(options: LocalRenderSegmentStoreOptions) {
    this.#root = options.directory;
    this.#maxBytes = Math.max(64 * 1024 * 1024, options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES);
    this.#parallelExpandDelayMs = Math.max(0, options.parallelExpandDelayMs ?? DEFAULT_PARALLEL_EXPAND_DELAY_MS);
    const indexVideoFrames = options.indexVideoFrames ?? createPictureSourceFrameIndexReader();
    this.#options = { ...options, indexVideoFrames };
    this.#ownsWarmWorker = options.warmWorker === undefined;
    this.#warmWorker = options.warmWorker ?? new LocalWarmRenderWorker({
      ...this.#options,
      ...(options.chromePath === undefined ? {} : { chromePath: options.chromePath }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.workerIdleTimeoutMs === undefined ? {} : { workerIdleTimeoutMs: options.workerIdleTimeoutMs }),
      ...(options.onGpuObserved === undefined ? {} : { onGpuObserved: options.onGpuObserved }),
    });
    this.#ownsGpuGate = options.gpuGate === undefined;
    this.#gpuGate = options.gpuGate ?? new RenderClientGpuGate("local");
    this.#unsubscribePreempt = this.#gpuGate.onPreempt((reason, detail) => {
      if (this.#ownsWarmWorker && detail?.sustained === true && !this.#gpuGate.isExporting()) {
        this.#warmWorker.releaseAuxiliarySlots();
      }
      this.#preemptBackground(reason);
    });
    this.#unsubscribeIdle = this.#gpuGate.onIdle(() => {
      if (this.#canRunBackground()) {
        this.#scheduleParallelExpand();
        if (this.#queued.size > 0) this.#pump();
      }
    });
    this.#unsubscribeTopology = this.#warmWorker.backend.onTopologyChanged?.(() => {
      this.#pruneDisconnectedOpfsEntries();
    });
  }

  #segmentOpfsKey(scope: string, signature: string): string {
    return `${sanitizeSegment(scope)}__seg_${sanitizeSegment(signature)}`;
  }

  #subtreeOpfsKey(scope: string, subtreeSignature: string): string {
    return `${sanitizeSegment(scope)}__sub_${sanitizeSegment(subtreeSignature)}`;
  }

  #isClientOpfsAlive(clientId: string): boolean {
    if (this.#warmWorker.backend.isClientConnected !== undefined) {
      return this.#warmWorker.backend.isClientConnected(clientId);
    }
    return this.#warmWorker.backend.clientProfile()?.clientId === clientId;
  }

  #pruneDisconnectedOpfsEntries(): void {
    for (const [key, artifact] of [...this.#opfsSegments.entries()]) {
      const loc = artifact.location;
      if (loc?.kind === "client-opfs" && !this.#isClientOpfsAlive(loc.clientId)) {
        this.#opfsSegments.delete(key);
        const sep = key.indexOf("\u0000");
        if (sep > 0) {
          const scope = key.slice(0, sep);
          this.#emit({ scope, signature: artifact.signature, status: "dirty" });
        }
      }
    }
    for (const [key, byClient] of [...this.#opfsSubtrees.entries()]) {
      for (const [clientId, sub] of [...byClient.entries()]) {
        const loc = sub.location;
        if (loc?.kind === "client-opfs" && !this.#isClientOpfsAlive(loc.clientId)) {
          byClient.delete(clientId);
        }
      }
      if (byClient.size === 0) this.#opfsSubtrees.delete(key);
    }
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

  #subtreeEntryKey(scope: string, subtreeSignature: string): string {
    return `${scope}\u0000subtree:${subtreeSignature}`;
  }

  #entryKey(scope: string, signature: string): string {
    return `${scope}\u0000${signature}`;
  }

  #emit(event: PictureRenderSegmentEvent): void {
    for (const listener of this.#listeners) {
      try { listener(event); } catch { /* Ignore subscriber failures. */ }
    }
  }

  subscribe(listener: (event: PictureRenderSegmentEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  beginExport(): () => void {
    return this.#gpuGate.beginExport();
  }

  setForegroundBusy(
    leaseId: string,
    busy: boolean,
    cooldownMs?: number,
    pressure?: PictureRenderForegroundPressure,
  ): void {
    if (this.#closed) return;
    this.#gpuGate.setForegroundBusy(leaseId, busy, cooldownMs, pressure);
  }

  releaseForegroundLease(leaseId: string): void {
    this.#gpuGate.releaseForegroundLease(leaseId);
  }

  setSoftwareGpu(software: boolean): void {
    this.#softwareGpu = software;
  }

  isSoftwareGpu(): boolean {
    return this.#softwareGpu;
  }

  #canRunBackground(): boolean {
    return !this.#closed && this.#gpuGate.canRunBackground();
  }

  #findActiveByKey(key: string): QueuedEntry | undefined {
    for (const active of this.#activeBySlot.values()) {
      if (active.key === key) return active;
    }
    return undefined;
  }

  #emitJobStatus(
    job: Pick<PictureRenderSegmentJob, "scope" | "signature" | "slices">,
    status: Exclude<PictureRenderSegmentEvent["status"], "clean">,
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

  async #lookupHostDisk(scope: string, signature: string): Promise<PictureRenderSegmentArtifact | undefined> {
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
        location: { kind: "host-disk", path: address },
      };
    } catch {
      return undefined;
    }
  }

  async lookup(scope: string, signature: string): Promise<PictureRenderSegmentArtifact | undefined> {
    if (this.#closed) return undefined;
    const disk = await this.#lookupHostDisk(scope, signature);
    if (disk !== undefined) return disk;
    const key = this.#entryKey(scope, signature);
    const opfs = this.#opfsSegments.get(key);
    if (opfs === undefined) return undefined;
    if (opfs.location?.kind === "client-opfs" && !this.#isClientOpfsAlive(opfs.location.clientId)) {
      this.#opfsSegments.delete(key);
      return undefined;
    }
    return opfs;
  }

  async materializeToHostDisk(
    scope: string,
    signature: string,
    signal?: AbortSignal,
  ): Promise<PictureRenderSegmentArtifact | undefined> {
    if (this.#closed) return undefined;
    signal?.throwIfAborted();
    const disk = await this.#lookupHostDisk(scope, signature);
    if (disk !== undefined) return disk;

    const key = this.#entryKey(scope, signature);
    const pending = this.#materializing.get(key);
    if (pending !== undefined) return await pending;

    const opfs = this.#opfsSegments.get(key);
    if (opfs === undefined || opfs.location?.kind !== "client-opfs") return undefined;
    const { clientId, opfsKey } = opfs.location;
    if (!this.#isClientOpfsAlive(clientId)) {
      this.#opfsSegments.delete(key);
      return undefined;
    }
    const uploadOpfsToFile = this.#warmWorker.backend.uploadOpfsToFile;
    const stageRegistry = this.#options.stageRegistry;
    if (uploadOpfsToFile === undefined || stageRegistry === undefined || stageRegistry.mountedOrigin() === undefined) {
      return undefined;
    }

    const task = (async (): Promise<PictureRenderSegmentArtifact | undefined> => {
      const dir = this.#scopeDir(scope);
      await mkdir(dir, { recursive: true });
      const fileName = `${sanitizeSegment(signature)}.mp4`;
      const finalPath = join(dir, fileName);
      const metaPath = this.#metaPath(scope, signature);
      const nonce = randomUUID();
      const tmpMedia = join(dir, `.${sanitizeSegment(signature)}.${nonce}.opfs.tmp.mp4`);
      const tmpMeta = join(dir, `.${sanitizeSegment(signature)}.${nonce}.opfs.tmp.json`);
      try {
        await uploadOpfsToFile({
          clientId,
          opfsKey,
          destinationPath: tmpMedia,
          stageRegistry,
          ...(signal === undefined ? {} : { signal }),
        });
        signal?.throwIfAborted();
        const info = await stat(tmpMedia);
        if (!info.isFile() || info.size <= 0) {
          throw new Error(`Uploaded OPFS segment ${signature} is empty.`);
        }
        const record: SegmentMetadataRecord = {
          signature: opfs.signature,
          width: opfs.width,
          height: opfs.height,
          frameCount: opfs.frameCount,
          frameRate: opfs.frameRate,
          quality: opfs.quality,
          mediaType: "video/mp4",
          fileName,
          bytes: info.size,
          updatedAt: Date.now(),
          ...(opfs.encoder === undefined ? {} : { encoder: opfs.encoder }),
          ...(opfs.codec === undefined ? {} : { codec: opfs.codec }),
          ...(opfs.colorimetry === undefined ? {} : { colorimetry: opfs.colorimetry }),
          ...(opfs.hardwareEncoder === undefined ? {} : { hardwareEncoder: opfs.hardwareEncoder }),
        };
        await writeFile(tmpMeta, JSON.stringify(record), "utf8");
        await rename(tmpMedia, finalPath);
        await rename(tmpMeta, metaPath);
        void this.#enforceQuota();
        return {
          ...opfs,
          resource: { address: finalPath, mediaType: "video/mp4", size: info.size },
          location: { kind: "host-disk", path: finalPath },
        };
      } catch (error) {
        await unlink(tmpMedia).catch(() => undefined);
        await unlink(tmpMeta).catch(() => undefined);
        if (signal?.aborted || isAbortError(error)) throw error;
        // Client lost OPFS entry or disconnected: evict stale entry so delivery falls back to GPU render.
        this.#opfsSegments.delete(key);
        return undefined;
      }
    })().finally(() => {
      if (this.#materializing.get(key) === task) this.#materializing.delete(key);
    });
    this.#materializing.set(key, task);
    return await task;
  }

  async lookupSubtree(
    scope: string,
    subtreeSignature: string,
    options?: { readonly targetClientId?: string; readonly requireHostDisk?: boolean },
  ): Promise<CachedSubtreeReplacement | undefined> {
    if (this.#closed) return undefined;
    const metaPath = this.#subtreeMetaPath(scope, subtreeSignature);
    try {
      const raw = await readFile(metaPath, "utf8");
      const meta = JSON.parse(raw) as SubtreeMetadataRecord;
      if (
        meta.subtreeSignature === subtreeSignature
        && typeof meta.fileName === "string"
        && meta.packedAlpha === "vertical-stack"
      ) {
        const address = join(this.#subtreeDir(scope), meta.fileName);
        const info = await stat(address);
        if (info.isFile() && info.size > 0) {
          return {
            subtreeSignature: meta.subtreeSignature,
            resource: { address, mediaType: meta.mediaType, size: info.size },
            streamIndex: meta.streamIndex,
            frameCount: meta.frameCount,
            frameRate: meta.frameRate,
            interpretation: meta.interpretation,
            startFrame: meta.startFrame,
            ...(meta.reference === undefined ? {} : { reference: meta.reference }),
            packedAlpha: meta.packedAlpha,
            location: { kind: "host-disk", path: address },
          };
        }
      }
    } catch {
      // Fall through to client-opfs lookup.
    }
    if (options?.requireHostDisk === true || options?.targetClientId === undefined) return undefined;
    const key = this.#subtreeEntryKey(scope, subtreeSignature);
    const byClient = this.#opfsSubtrees.get(key);
    const opfs = byClient?.get(options.targetClientId);
    if (opfs === undefined) return undefined;
    if (opfs.location?.kind === "client-opfs") {
      if (!this.#isClientOpfsAlive(opfs.location.clientId)) {
        byClient!.delete(options.targetClientId);
        if (byClient!.size === 0) this.#opfsSubtrees.delete(key);
        return undefined;
      }
    }
    return opfs;
  }

  async cacheSubtree(
    scope: string,
    program: PictureFrameRequest["program"],
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<CachedSubtreeReplacement> {
    if (this.#closed) {
      throw new DOMException("Render segment store is closed.", "AbortError");
    }
    signal?.throwIfAborted();
    this.#preemptBackground("Preempted by subtree cache render.");
    return await this.#renderAndCommitSubtree(scope, program, nodeId, signal);
  }

  async #renderAndCommitSubtree(
    scope: string,
    program: PictureFrameRequest["program"],
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<CachedSubtreeReplacement> {
    const subtreeSignature = program.document.compositor.subtreeSignatures?.[nodeId];
    if (subtreeSignature === undefined) {
      throw new Error(`Compositor node ${nodeId} does not have a compiled subtreeSignature.`);
    }
    const activeClient = this.#warmWorker.backend.clientProfile();
    const existing = await this.lookupSubtree(
      scope,
      subtreeSignature,
      activeClient?.clientId === undefined ? { requireHostDisk: true } : { targetClientId: activeClient.clientId },
    );
    if (existing !== undefined) return existing;

    const { program: isolated, startFrame, frameCount, reference } = isolateSubtreeProgram(program, nodeId);
    const { width, height } = isolated.canvas;
    if (width > 4096 || height * 2 > 4096) {
      throw new Error(
        `Subtree ${subtreeSignature} packed alpha extent ${width}x${height * 2} exceeds H.264 vertical-stack limit (4096px).`,
      );
    }
    const fps = isolated.frameRate.numerator / isolated.frameRate.denominator;
    const bitrate = computeH264TargetBitrate("high", width, height * 2, fps);
    const gopFrames = Math.min(15, Math.max(1, frameCount));
    const buildInterpretation = (
      colorimetry: import("@hypit/picture-program").PictureOutputColorimetry | undefined,
    ): PictureVideoSource["interpretation"] => ({
      codedWidth: width,
      codedHeight: height,
      sampleAspectRatio: { numerator: 1, denominator: 1 },
      rotationDegrees: 0,
      picture: {
        colorPrimaries: colorimetry?.primaries ?? "bt709",
        colorTransfer: colorimetry?.transfer ?? "bt709",
        colorMatrix: colorimetry?.matrix ?? "bt709",
        colorRange: colorimetry?.range ?? "limited",
        bitDepth: colorimetry?.bitDepth ?? 8,
        alphaMode: "straight",
      },
    });
    const runSignal = signal ?? new AbortController().signal;

    // On remote browsers with OPFS, bake vertical-stack H.264 MP4 directly into browser OPFS (0 video upload).
    const useClientOpfs = this.#warmWorker.backend.locality === "remote"
      && activeClient?.opfsAvailable === true;

    if (useClientOpfs && activeClient !== undefined) {
      const opfsKey = this.#subtreeOpfsKey(scope, subtreeSignature);
      const summary = await this.#warmWorker.run(isolated, runSignal, async ({ worker }) => {
        return await worker.exportVisualRange({
          sink: "encoded-h264",
          startFrame,
          endFrameExclusive: startFrame + frameCount,
          width,
          height,
          fps,
          frameRate: isolated.frameRate,
          bitrate,
          gopFrames,
          packedAlpha: "vertical-stack",
          opfsKey,
        }, runSignal);
      });
      runSignal.throwIfAborted();
      const interpretation = buildInterpretation(summary.colorimetry);
      const opfsUrl = `hypit-opfs://${opfsKey}`;
      const replacement: CachedSubtreeReplacement = {
        subtreeSignature,
        resource: { address: opfsUrl, mediaType: "video/mp4", size: summary.bytesWritten },
        streamIndex: 0,
        frameCount,
        frameRate: isolated.frameRate,
        interpretation,
        startFrame,
        reference,
        packedAlpha: "vertical-stack",
        location: { kind: "client-opfs", clientId: activeClient.clientId, opfsKey },
      };
      const subKey = this.#subtreeEntryKey(scope, subtreeSignature);
      let byClient = this.#opfsSubtrees.get(subKey);
      if (byClient === undefined) {
        byClient = new Map();
        this.#opfsSubtrees.set(subKey, byClient);
      }
      byClient.set(activeClient.clientId, replacement);
      return replacement;
    }

    // Host-disk path: bake vertical-stack H.264 Annex-B via WebCodecs Sink A and remux losslessly to MP4.
    const ffmpegPath = this.#options.ffmpegPath ?? "ffmpeg";
    const dir = this.#subtreeDir(scope);
    await mkdir(dir, { recursive: true });
    const fileName = `${sanitizeSegment(subtreeSignature)}.mp4`;
    const finalPath = join(dir, fileName);
    const metaPath = this.#subtreeMetaPath(scope, subtreeSignature);
    const nonce = randomUUID();
    const tmpH264 = join(dir, `.${sanitizeSegment(subtreeSignature)}.${nonce}.tmp.h264`);
    const tmpMedia = join(dir, `.${sanitizeSegment(subtreeSignature)}.${nonce}.tmp.mp4`);
    const tmpMeta = join(dir, `.${sanitizeSegment(subtreeSignature)}.${nonce}.tmp.json`);

    try {
      const summary = await this.#warmWorker.run(isolated, runSignal, async ({ worker, stage }) => {
        const token = randomUUID();
        const exportStream = stage.registerExportStream(token, { kind: "file", path: tmpH264 });
        try {
          const result = await worker.exportVisualRange({
            sink: "encoded-h264",
            startFrame,
            endFrameExclusive: startFrame + frameCount,
            width,
            height,
            fps,
            frameRate: isolated.frameRate,
            bitrate,
            gopFrames,
            packedAlpha: "vertical-stack",
            uploadChunkUrl: exportStream.uploadChunkUrl,
            progressUrl: exportStream.progressUrl,
          }, runSignal);
          await exportStream.close();
          return result;
        } catch (error) {
          exportStream.abort();
          throw error;
        }
      });
      runSignal.throwIfAborted();
      const interpretation = buildInterpretation(summary.colorimetry);
      await remuxAnnexBToMp4({
        h264Path: tmpH264,
        destination: tmpMedia,
        frameRate: isolated.frameRate,
        ...(summary.colorimetry === undefined ? {} : { colorimetry: summary.colorimetry }),
        ffmpegPath,
        signal: runSignal,
      });
      const info = await stat(tmpMedia);
      if (!info.isFile() || info.size <= 0) {
        throw new Error(`Cached subtree ${subtreeSignature} rendered an empty file.`);
      }
      const record: SubtreeMetadataRecord = {
        subtreeSignature,
        fileName,
        mediaType: "video/mp4",
        bytes: info.size,
        updatedAt: Date.now(),
        streamIndex: 0,
        frameCount,
        frameRate: isolated.frameRate,
        startFrame,
        reference,
        interpretation,
        packedAlpha: "vertical-stack",
      };
      await writeFile(tmpMeta, JSON.stringify(record), "utf8");
      await rename(tmpMedia, finalPath);
      await rename(tmpMeta, metaPath);
      void this.#enforceQuota();
      return {
        subtreeSignature,
        resource: { address: finalPath, mediaType: "video/mp4", size: info.size },
        streamIndex: 0,
        frameCount,
        frameRate: isolated.frameRate,
        interpretation,
        startFrame,
        reference,
        packedAlpha: "vertical-stack",
        location: { kind: "host-disk", path: finalPath },
      };
    } catch (error) {
      await unlink(tmpMedia).catch(() => undefined);
      await unlink(tmpMeta).catch(() => undefined);
      throw error;
    } finally {
      await unlink(tmpH264).catch(() => undefined);
    }
  }

  #publishRenderedArtifacts(scope: string, artifacts: readonly PictureRenderSegmentArtifact[]): void {
    for (const artifact of artifacts) {
      const key = this.#entryKey(scope, artifact.signature);
      const queued = this.#queued.get(key);
      if (queued !== undefined && queued.kind === "segment") {
        this.#queued.delete(key);
        this.#settleSegmentSuccess(queued, artifact);
      }
      this.#emit({ scope, signature: artifact.signature, status: "clean", artifact });
    }
  }

  async #lookupAllSlices(
    job: Pick<PictureRenderSegmentJob, "scope" | "signature" | "slices">,
    options?: { readonly requireHostDisk?: boolean },
  ): Promise<PictureRenderSegmentArtifact | undefined> {
    const readSlice = (signature: string) => options?.requireHostDisk === true
      ? this.#lookupHostDisk(job.scope, signature)
      : this.lookup(job.scope, signature);
    if (job.slices === undefined || job.slices.length === 0) {
      return await readSlice(job.signature);
    }
    let primary: PictureRenderSegmentArtifact | undefined;
    for (const slice of job.slices) {
      const hit = await readSlice(slice.signature);
      if (hit === undefined) return undefined;
      if (slice.signature === job.signature || primary === undefined) primary = hit;
    }
    return primary;
  }

  async renderImmediate(
    job: Omit<PictureRenderSegmentJob, "priority" | "order">,
    signal?: AbortSignal,
  ): Promise<PictureRenderSegmentArtifact> {
    if (this.#closed) {
      throw new DOMException("Render segment store is closed.", "AbortError");
    }
    signal?.throwIfAborted();
    const existing = await this.#lookupAllSlices(job, { requireHostDisk: true });
    if (existing !== undefined) return existing;

    // Preempt any background idle render so export takes the warm worker immediately.
    this.#preemptBackground("Preempted by immediate delivery segment render.");

    const fullJob: PictureRenderSegmentJob = { ...job, priority: "playhead", order: 0 };
    const controller = new AbortController();
    const runSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);

    return await this.#warmWorker.serialize(async () => {
      runSignal.throwIfAborted();
      const cached = await this.#lookupAllSlices(job, { requireHostDisk: true });
      if (cached !== undefined) return cached;
      const { primary, artifacts } = await this.#executeSegment(fullJob, runSignal, { forceHostDisk: true });
      this.#publishRenderedArtifacts(job.scope, artifacts);
      return primary;
    });
  }

  async renderToFile(
    job: Omit<PictureRenderSegmentJob, "priority" | "order">,
    destination: string,
    options: { readonly signal?: AbortSignal; readonly onProgress?: (completedFrames: number) => void } = {},
  ): Promise<PictureRenderSegmentArtifact> {
    if (this.#closed) {
      throw new DOMException("Render segment store is closed.", "AbortError");
    }
    options.signal?.throwIfAborted();
    this.#preemptBackground("Preempted by direct delivery span render.");
    const fullJob: PictureRenderSegmentJob = { ...job, priority: "playhead", order: 0 };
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

  enqueue(job: PictureRenderSegmentJob): Promise<PictureRenderSegmentArtifact> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Render segment store is closed.", "AbortError"));
    }
    const key = this.#entryKey(job.scope, job.signature);
    const weight = PRIORITY_WEIGHT[job.priority];
    const active = this.#findActiveByKey(key);
    if (active !== undefined && active.kind === "segment" && !active.settled) {
      active.priorityWeight = weight;
      active.order = job.order;
      return active.promise;
    }
    const existing = this.#queued.get(key);
    if (existing !== undefined && existing.kind === "segment" && !existing.settled) {
      existing.priorityWeight = weight;
      existing.order = job.order;
      existing.job = job;
      return existing.promise;
    }
    let resolve!: (value: PictureRenderSegmentArtifact) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<PictureRenderSegmentArtifact>((res, rej) => { resolve = res; reject = rej; });
    const entry: QueuedSegmentEntry = {
      kind: "segment",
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

  enqueueSubtree(job: PictureRenderSubtreeJob): Promise<CachedSubtreeReplacement> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Render segment store is closed.", "AbortError"));
    }
    const key = this.#subtreeEntryKey(job.scope, job.subtreeSignature);
    // Schedule subtree pre-bakes behind full segments of the same tier so playhead playback warms first.
    const weight = PRIORITY_WEIGHT[job.priority] + 3;
    const active = this.#findActiveByKey(key);
    if (active !== undefined && active.kind === "subtree" && !active.settled) {
      active.priorityWeight = weight;
      active.order = job.order;
      return active.promise;
    }
    const existing = this.#queued.get(key);
    if (existing !== undefined && existing.kind === "subtree" && !existing.settled) {
      existing.priorityWeight = weight;
      existing.order = job.order;
      existing.job = job;
      return existing.promise;
    }
    let resolve!: (value: CachedSubtreeReplacement) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<CachedSubtreeReplacement>((res, rej) => { resolve = res; reject = rej; });
    const entry: QueuedSubtreeEntry = {
      kind: "subtree",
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
    if (this.#canRunBackground()) this.#pump();
    return promise;
  }

  cancelSubtree(scope: string, subtreeSignature: string): void {
    const key = this.#subtreeEntryKey(scope, subtreeSignature);
    const queued = this.#queued.get(key);
    if (queued !== undefined) {
      this.#queued.delete(key);
      this.#settleError(queued, new DOMException("Render subtree job cancelled.", "AbortError"));
    }
    const active = this.#findActiveByKey(key);
    if (active !== undefined) {
      active.preempted = false;
      active.controller.abort(new DOMException("Render subtree job superseded.", "AbortError"));
    }
  }

  cancel(scope: string, signature: string): void {
    const key = this.#entryKey(scope, signature);
    const queued = this.#queued.get(key);
    if (queued !== undefined) {
      this.#queued.delete(key);
      this.#settleError(queued, new DOMException("Render segment job cancelled.", "AbortError"));
      if (queued.kind === "segment") this.#emitJobStatus(queued.job, "dirty");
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
      if (entry.kind === "segment") this.#emitJobStatus(entry.job, "dirty");
    }
    for (const active of this.#activeBySlot.values()) {
      if (!active.key.startsWith(prefix)) continue;
      active.preempted = false;
      active.controller.abort(new DOMException("Render segment scope cancelled.", "AbortError"));
    }
  }

  async clearScope(scope: string): Promise<void> {
    this.cancelScope(scope);
    const prefix = `${scope}\u0000`;
    for (const key of [...this.#opfsSegments.keys()]) {
      if (key.startsWith(prefix)) this.#opfsSegments.delete(key);
    }
    for (const key of [...this.#opfsSubtrees.keys()]) {
      if (key.startsWith(prefix)) this.#opfsSubtrees.delete(key);
    }
    this.#warmWorker.backend.deleteOpfs?.({ scopePrefix: sanitizeSegment(scope) });
    await rm(this.#scopeDir(scope), { recursive: true, force: true }).catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearParallelExpandTimer();
    this.#unsubscribePreempt();
    this.#unsubscribeIdle();
    this.#unsubscribeTopology?.();
    this.#opfsSegments.clear();
    this.#opfsSubtrees.clear();
    if (this.#ownsGpuGate) this.#gpuGate.close();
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

  #settleSegmentSuccess(entry: QueuedSegmentEntry, artifact: PictureRenderSegmentArtifact): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.resolve(artifact);
  }

  #settleSubtreeSuccess(entry: QueuedSubtreeEntry, replacement: CachedSubtreeReplacement): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.resolve(replacement);
  }

  #settleError(entry: QueuedEntry, error: unknown): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.reject(error);
  }

  #pickNext(slotIndex: number): QueuedEntry | undefined {
    let best: QueuedEntry | undefined;
    for (const entry of this.#queued.values()) {
      // Subtree bakes run through the primary warm-worker slot (slot 0) to avoid slot contention.
      if (slotIndex > 0 && entry.kind === "subtree") continue;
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
    // churn), and fan out auxiliary slots only after sustained idle AND observed hardware GPU info.
    const maxSlots = !this.#parallelExpanded || this.#softwareGpu || this.#warmWorker.gpuInfo === undefined
      ? 1
      : this.#warmWorker.parallelBudget();
    if (!this.#pumpBySlot.has(0)) {
      this.#startSlotPump(0);
    }
    if (maxSlots <= 1) return;
    // Auxiliary slots (`slot > 0`) only execute full segment jobs; subtree bakes are pinned to slot 0.
    // Never spawn an auxiliary slot unless an eligible segment job is queued, or its empty loop would
    // resolve synchronously and spin `#pump()` on the microtask queue.
    let queuedSegments = 0;
    for (const entry of this.#queued.values()) {
      if (entry.kind === "segment") queuedSegments += 1;
    }
    if (queuedSegments === 0) return;
    let spawned = 0;
    for (let slot = 1; slot < maxSlots && spawned < queuedSegments; slot += 1) {
      if (!this.#pumpBySlot.has(slot)) {
        this.#startSlotPump(slot);
        spawned += 1;
      }
    }
  }

  #startSlotPump(slotIndex: number): void {
    let didWork = false;
    const loop = (async () => {
      while (this.#canRunBackground()) {
        if (slotIndex > 0 && (this.#softwareGpu || slotIndex >= this.#warmWorker.parallelBudget())) break;
        const entry = this.#pickNext(slotIndex);
        if (entry === undefined) break;
        didWork = true;
        entry.preempted = false;
        entry.controller = new AbortController();
        this.#activeBySlot.set(slotIndex, entry);
        try {
          if (entry.kind === "subtree") {
            const replacement = await (async () => {
              entry.controller.signal.throwIfAborted();
              if (!this.#canRunBackground()) {
                entry.preempted = true;
                throw new DOMException("Preempted before subtree start.", "AbortError");
              }
              const activeClient = this.#warmWorker.backend.clientProfile();
              const existing = await this.lookupSubtree(
                entry.job.scope,
                entry.job.subtreeSignature,
                activeClient?.clientId === undefined ? { requireHostDisk: true } : { targetClientId: activeClient.clientId },
              );
              if (existing !== undefined) return existing;
              const { program, nodeId } = await entry.job.compileSubtree(entry.controller.signal);
              entry.controller.signal.throwIfAborted();
              if (!this.#canRunBackground()) {
                entry.preempted = true;
                throw new DOMException("Preempted before subtree render.", "AbortError");
              }
              return await this.#renderAndCommitSubtree(entry.job.scope, program, nodeId, entry.controller.signal);
            })();
            this.#settleSubtreeSuccess(entry, replacement);
            continue;
          }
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
          this.#settleSegmentSuccess(entry, result.primary);
          this.#publishRenderedArtifacts(entry.job.scope, result.artifacts);
        } catch (error) {
          if (entry.preempted && !this.#closed && !entry.settled) {
            // Re-queue cleanly when preempted by foreground playback/scrubbing/export.
            entry.preempted = false;
            entry.controller = new AbortController();
            this.#queued.set(entry.key, entry);
            if (entry.kind === "segment") this.#emitJobStatus(entry.job, "queued");
          } else if (
            slotIndex > 0
            && entry.kind === "segment"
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
            if (entry.kind === "segment") {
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
          }
        } finally {
          if (this.#activeBySlot.get(slotIndex) === entry) this.#activeBySlot.delete(slotIndex);
        }
      }
    })().finally(() => {
      if (this.#pumpBySlot.get(slotIndex) === loop) this.#pumpBySlot.delete(slotIndex);
      if (didWork && this.#canRunBackground() && this.#queued.size > 0) this.#pump();
    });
    this.#pumpBySlot.set(slotIndex, loop);
  }

  async #executeSegment(
    job: PictureRenderSegmentJob,
    signal: AbortSignal,
    options?: {
      readonly slotIndex?: number;
      readonly ephemeralDestination?: string;
      readonly forceHostDisk?: boolean;
      readonly onProgress?: (completedFrames: number) => void;
    },
  ): Promise<{ readonly primary: PictureRenderSegmentArtifact; readonly artifacts: readonly PictureRenderSegmentArtifact[] }> {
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
    job: PictureRenderSegmentJob,
    targetDir: string,
    program: Awaited<ReturnType<PictureRenderSegmentJob["compileProgram"]>>,
    worker: PictureFrameCaptureWorker,
    stage: WarmLiveStage,
    signal: AbortSignal,
    options?: {
      readonly slotIndex?: number;
      readonly ephemeralDestination?: string;
      readonly forceHostDisk?: boolean;
      readonly onProgress?: (completedFrames: number) => void;
    },
  ): Promise<{ readonly primary: PictureRenderSegmentArtifact; readonly artifacts: readonly PictureRenderSegmentArtifact[] }> {
    const ffmpegPath = this.#options.ffmpegPath ?? "ffmpeg";
    const isEphemeral = options?.ephemeralDestination !== undefined;
    const activeClient = this.#warmWorker.backend.clientProfile();
    const useClientOpfs = !isEphemeral
      && options?.forceHostDisk !== true
      && this.#warmWorker.backend.locality === "remote"
      && activeClient?.opfsAvailable === true;
    const { width, height } = program.canvas;
    const fps = program.frameRate.numerator / program.frameRate.denominator;
    const slices: readonly PictureRenderSegmentSlice[] = !isEphemeral && job.slices !== undefined && job.slices.length > 0
      ? [...job.slices].sort((a, b) => a.startFrame - b.startFrame)
      : [{ signature: job.signature, startFrame: 0, frameCount: job.frameCount }];

    const artifacts: PictureRenderSegmentArtifact[] = [];
    let completedFramesPrefix = 0;

    for (const slice of slices) {
      signal.throwIfAborted();
      const gopFrames = Math.min(15, Math.max(1, slice.frameCount));

      // W5a remote browser OPFS path: render, encode, and mux faststart BT.709 MP4 locally in browser OPFS (0 video upload).
      if (useClientOpfs && activeClient !== undefined) {
        const opfsKey = this.#segmentOpfsKey(job.scope, slice.signature);
        const summary = await worker.exportVisualRange({
          sink: "encoded-h264",
          startFrame: slice.startFrame,
          endFrameExclusive: slice.startFrame + slice.frameCount,
          width,
          height,
          fps,
          frameRate: program.frameRate,
          bitrate: computeH264TargetBitrate(job.quality, width, height, fps),
          gopFrames,
          opfsKey,
        }, signal);
        signal.throwIfAborted();
        if ((options?.slotIndex ?? 0) > 0 && this.#warmWorker.gpuInfo?.hardwareAccelerated === true && !summary.hardwareEncoder) {
          throw new Error("Auxiliary WebCodecs encoder fell back to software.");
        }
        const opfsUrl = `hypit-opfs://${opfsKey}`;
        const artifact: PictureRenderSegmentArtifact = {
          signature: slice.signature,
          resource: { address: opfsUrl, mediaType: "video/mp4", size: summary.bytesWritten },
          width: program.canvas.width,
          height: program.canvas.height,
          frameCount: slice.frameCount,
          frameRate: program.frameRate,
          quality: job.quality,
          encoder: "webcodecs",
          ...(summary.codec === undefined ? {} : { codec: summary.codec }),
          ...(summary.colorimetry === undefined ? {} : { colorimetry: summary.colorimetry }),
          hardwareEncoder: summary.hardwareEncoder,
          location: { kind: "client-opfs", clientId: activeClient.clientId, opfsKey },
        };
        this.#opfsSegments.set(this.#entryKey(job.scope, slice.signature), artifact);
        artifacts.push(artifact);
        completedFramesPrefix += slice.frameCount;
        continue;
      }

      const fileName = `${sanitizeSegment(slice.signature)}.mp4`;
      const finalPath = isEphemeral ? options!.ephemeralDestination! : join(targetDir, fileName);
      const metaPath = isEphemeral ? undefined : this.#metaPath(job.scope, slice.signature);
      const nonce = randomUUID();
      const tmpMedia = join(targetDir, `.${sanitizeSegment(slice.signature)}.${nonce}.tmp.mp4`);
      const tmpH264 = join(targetDir, `.${sanitizeSegment(slice.signature)}.${nonce}.tmp.h264`);
      const tmpMeta = isEphemeral ? undefined : join(targetDir, `.${sanitizeSegment(slice.signature)}.${nonce}.tmp.json`);

      const encodeWithRawRgbaFallback = async (encoder: PictureVideoEncoder, hardwareEncoder: boolean): Promise<void> => {
        await runRawRgbaExportChunk({
          worker,
          request: {
            program,
            picture: { alpha: "opaque", matte: program.canvas.background },
            quality: job.quality,
            range: { startFrame: slice.startFrame, endFrameExclusive: slice.startFrame + slice.frameCount },
          },
          staged: stage,
          destination: tmpMedia,
          format: "mp4",
          encoder,
          hardwareEncoder,
          gopFrames,
          faststart: true,
          options: {
            ffmpegPath,
            onProgress: (progress) => {
              options?.onProgress?.(completedFramesPrefix + progress.completedFrames);
            },
          },
          signal,
        });
      };

      let usedEncoder: PictureVideoEncoder = "webcodecs";
      let usedCodec: string | undefined;
      let usedColorimetry: PictureOutputColorimetry | undefined;
      let usedHardwareEncoder = true;
      try {
        const token = randomUUID();
        const exportStream = stage.registerExportStream(token, { kind: "file", path: tmpH264 }, (progress) => {
          options?.onProgress?.(completedFramesPrefix + progress.completedFrames);
        });
        try {
          const summary = await worker.exportVisualRange({
            sink: "encoded-h264",
            startFrame: slice.startFrame,
            endFrameExclusive: slice.startFrame + slice.frameCount,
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
          if ((options?.slotIndex ?? 0) > 0 && this.#warmWorker.gpuInfo?.hardwareAccelerated === true && !summary.hardwareEncoder) {
            throw new Error("Auxiliary WebCodecs encoder fell back to software.");
          }
          await remuxAnnexBToMp4({
            h264Path: tmpH264,
            destination: tmpMedia,
            frameRate: program.frameRate,
            ...(summary.colorimetry === undefined ? {} : { colorimetry: summary.colorimetry }),
            ffmpegPath,
            signal,
          });
          usedEncoder = "webcodecs";
          usedCodec = summary.codec;
          usedColorimetry = summary.colorimetry;
          usedHardwareEncoder = summary.hardwareEncoder;
        } catch (error) {
          exportStream.abort();
          await unlink(tmpH264).catch(() => undefined);
          await unlink(tmpMedia).catch(() => undefined);
          if (
            signal.aborted
            || isAbortError(error)
            || (options?.slotIndex ?? 0) > 0
            || this.#warmWorker.backend.locality === "remote"
          ) {
            throw error;
          }
          const probed = await probeLocalVideoEncoder(ffmpegPath);
          usedEncoder = probed.encoder;
          usedHardwareEncoder = probed.hardware;
          try {
            await encodeWithRawRgbaFallback(probed.encoder, probed.hardware);
          } catch (fallbackError) {
            if (signal.aborted || isAbortError(fallbackError) || probed.encoder === "libx264") throw fallbackError;
            await unlink(tmpMedia).catch(() => undefined);
            usedEncoder = "libx264";
            usedHardwareEncoder = false;
            await encodeWithRawRgbaFallback("libx264", false);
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
          location: { kind: "host-disk", path: finalPath },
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
