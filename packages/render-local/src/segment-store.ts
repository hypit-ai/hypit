import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import type { OpfsSegmentMetaWire, PictureOutputColorimetry } from "@hypit/picture-program";
import type {
  PictureRenderForegroundPressure,
  PictureRenderSegmentArtifact,
  PictureRenderSegmentCaptureIssueRequest,
  PictureRenderSegmentCaptureReceipt,
  PictureRenderSegmentCaptureTicket,
  PictureRenderSegmentEvent,
  PictureRenderSegmentJob,
  PictureRenderSegmentPriority,
  PictureRenderSegmentSlice,
  PictureRenderSegmentStore,
  PictureVideoEncoder,
} from "@hypit/picture-program/video";
import { DEFAULT_RENDER_SEGMENTS_MAX_BYTES, LocalDiskCacheQuotaManager } from "./disk-cache-quota.js";
import { RenderClientGpuGate } from "./hardware-gate.js";
import {
  computeH264TargetBitrate,
  probeLocalGpuMemoryBudgets,
  probeLocalVideoEncoder,
  type GpuRendererInfo,
} from "./hardware.js";
import { runRawRgbaExportChunk } from "./render.js";
import { createPictureSourceFrameIndexReader } from "./source-frames.js";
import {
  type PictureFrameCaptureWorker,
  type LocalPictureRenderOptions,
  type PictureWorkerBackend,
} from "./types.js";
import { LocalWarmRenderWorker, type WarmLiveStage } from "./warm-worker.js";
import { encodeWebCodecsH264Chunk } from "./webcodecs-chunk.js";

const PRIORITY_WEIGHT: Readonly<Record<PictureRenderSegmentPriority, number>> = {
  playhead: 0,
  forward: 1,
  backward: 2,
};

const DEFAULT_SEGMENT_TIMEOUT_MS = 90_000;
/** Sustained idle delay after cooldown before fanning out auxiliary prerender slots (0.5s + 1.5s = 2s). */
export const DEFAULT_PARALLEL_EXPAND_DELAY_MS = 1_500;

type SegmentMetadataRecord = {
  readonly signature: string;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: PictureRenderSegmentArtifact["quality"];
  readonly bitrate?: number;
  readonly colorSpace?: "srgb" | "linear-srgb";
  readonly mediaType: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly updatedAt: number;
  readonly encoder?: PictureVideoEncoder;
  readonly codec?: string;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly hardwareEncoder?: boolean;
};

type AuthoritativeCaptureTicket = {
  readonly ticket: PictureRenderSegmentCaptureTicket;
  readonly scope: string;
  readonly quality: PictureRenderSegmentArtifact["quality"];
  readonly colorSpace: "srgb" | "linear-srgb";
  readonly clientId: string;
};

const MAX_CAPTURE_TICKETS = 1024;
const MAX_TRANSIENT_RETRIES = 1;

type QueuedSegmentEntry = {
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
  transientRetries: number;
  clientId: string | undefined;
  readonly publishedSignatures: Set<string>;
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

function isGpuDeviceLostError(error: unknown): boolean {
  return error !== null
    && typeof error === "object"
    && (error as { readonly code?: unknown }).code === "GPU_DEVICE_LOST";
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
  readonly diskCacheQuota?: LocalDiskCacheQuotaManager;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

/**
 * Host-owned content-addressed closed-GOP MP4 segment store & preemptible ResourceGovernor.
 * Priority hierarchy: EXPORTING (renderImmediate / active export) > FOREGROUND_BUSY > IDLE_CACHING.
 * Shares the host-owned multi-slot persistent WebGPU capture pool with full exports via LocalWarmRenderWorker.
 */
export class LocalRenderSegmentStore implements PictureRenderSegmentStore {
  readonly #root: string;
  readonly #options: LocalPictureRenderOptions;
  readonly #warmWorker: LocalWarmRenderWorker;
  readonly #ownsWarmWorker: boolean;
  readonly #diskCacheQuota: LocalDiskCacheQuotaManager;
  readonly #ownsDiskCacheQuota: boolean;

  readonly #queued = new Map<string, QueuedSegmentEntry>();
  readonly #activeBySlot = new Map<number, QueuedSegmentEntry>();
  readonly #pumpBySlot = new Map<number, Promise<void>>();
  /** Single-authority in-memory index of remote browser `client-opfs(clientId)` segments. */
  readonly #opfsSegments = new Map<string, PictureRenderSegmentArtifact>();
  /** Backend-authoritative tickets issued to foreground playback capture sessions. */
  readonly #captureTickets = new Map<string, AuthoritativeCaptureTicket>();
  readonly #captureTicketByKey = new Map<string, string>();
  readonly #topologyListeners = new Set<() => void>();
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
  #parallelExpandPending = false;
  #parallelExpandTimer: ReturnType<typeof setTimeout> | undefined;
  #softwareGpu = false;

  constructor(options: LocalRenderSegmentStoreOptions) {
    this.#root = options.directory;
    this.#ownsDiskCacheQuota = options.diskCacheQuota === undefined;
    this.#diskCacheQuota = options.diskCacheQuota ?? new LocalDiskCacheQuotaManager({
      renderSegments: {
        directory: this.#root,
        maxBytes: options.maxBytes ?? DEFAULT_RENDER_SEGMENTS_MAX_BYTES,
      },
    });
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
      this.#preemptBackground(reason, detail?.clientId);
    });
    this.#unsubscribeIdle = this.#gpuGate.onIdle(() => {
      if (this.#canRunBackground()) {
        this.#scheduleParallelExpand();
        if (this.#queued.size > 0) this.#pump();
      }
    });
    this.#unsubscribeTopology = this.#warmWorker.backend.onTopologyChanged?.(() => {
      this.#pruneDisconnectedOpfsEntries();
      for (const listener of this.#topologyListeners) {
        try { listener(); } catch { /* ignore */ }
      }
    });
  }

  #segmentOpfsKey(scope: string, signature: string): string {
    return `${sanitizeSegment(scope)}__seg_${sanitizeSegment(signature)}`;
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
    for (const [ticketId, entry] of [...this.#captureTickets.entries()]) {
      if (!this.#isClientOpfsAlive(entry.clientId)) {
        this.#captureTickets.delete(ticketId);
        const key = this.#entryKey(entry.scope, entry.ticket.signature);
        if (this.#captureTicketByKey.get(key) === ticketId) {
          this.#captureTicketByKey.delete(key);
        }
      }
    }
  }

  subscribeTopology(listener: () => void): () => void {
    this.#topologyListeners.add(listener);
    return () => { this.#topologyListeners.delete(listener); };
  }

  /**
   * Single internal commit path for all browser OPFS segments (both headless background
   * `render-worker` completions and foreground `programme-worker` live capture receipts).
   */
  #commitOpfsSegment(
    input: {
      readonly scope: string;
      readonly signature: string;
      readonly opfsKey: string;
      readonly clientId: string;
      readonly width: number;
      readonly height: number;
      readonly frameCount: number;
      readonly frameRate: { readonly numerator: number; readonly denominator: number };
      readonly quality: PictureRenderSegmentArtifact["quality"];
      readonly bitrate: number;
      readonly colorSpace: "srgb" | "linear-srgb";
      readonly bytesWritten: number;
      readonly codec?: string;
      readonly colorimetry?: PictureOutputColorimetry;
      readonly hardwareEncoder: boolean;
    },
    options?: { readonly persistMeta?: boolean },
  ): PictureRenderSegmentArtifact {
    const key = this.#entryKey(input.scope, input.signature);
    const opfsUrl = `hypit-opfs://${input.opfsKey}`;
    const artifact: PictureRenderSegmentArtifact = {
      signature: input.signature,
      resource: { address: opfsUrl, mediaType: "video/mp4", size: input.bytesWritten },
      width: input.width,
      height: input.height,
      frameCount: input.frameCount,
      frameRate: input.frameRate,
      quality: input.quality,
      bitrate: input.bitrate,
      colorSpace: input.colorSpace,
      encoder: "webcodecs",
      ...(input.codec === undefined ? {} : { codec: input.codec }),
      ...(input.colorimetry === undefined ? {} : { colorimetry: input.colorimetry }),
      hardwareEncoder: input.hardwareEncoder,
      location: { kind: "client-opfs", clientId: input.clientId, opfsKey: input.opfsKey },
    };
    this.#opfsSegments.set(key, artifact);
    if (options?.persistMeta !== false) {
      this.#warmWorker.backend.writeOpfsMeta?.({
        clientId: input.clientId,
        opfsKey: input.opfsKey,
        meta: {
          scope: input.scope,
          signature: input.signature,
          opfsKey: input.opfsKey,
          width: input.width,
          height: input.height,
          frameCount: input.frameCount,
          frameRate: input.frameRate,
          quality: input.quality,
          bitrate: input.bitrate,
          colorSpace: input.colorSpace,
          bytesWritten: input.bytesWritten,
          ...(input.codec === undefined ? {} : { codec: input.codec }),
          ...(input.colorimetry === undefined ? {} : { colorimetry: input.colorimetry }),
          hardwareEncoder: input.hardwareEncoder,
        },
      });
    }
    return artifact;
  }

  #allJobSlicesCachedInOpfs(job: Pick<PictureRenderSegmentJob, "scope" | "signature" | "slices">): PictureRenderSegmentArtifact | undefined {
    const slices = job.slices;
    if (slices === undefined || slices.length === 0) {
      return this.#opfsSegments.get(this.#entryKey(job.scope, job.signature));
    }
    let primary: PictureRenderSegmentArtifact | undefined;
    for (const slice of slices) {
      const hit = this.#opfsSegments.get(this.#entryKey(job.scope, slice.signature));
      if (hit === undefined) return undefined;
      if (slice.signature === job.signature || primary === undefined) primary = hit;
    }
    return primary;
  }

  /**
   * Re-hydrate persisted browser OPFS segments reported by a (re)connected render client over
   * `/api/render-worker`, restoring `client-opfs` cache visibility without re-rendering.
   */
  hydrateClientOpfs(clientId: string, segments: readonly OpfsSegmentMetaWire[]): number {
    if (this.#closed || !this.#isClientOpfsAlive(clientId) || segments.length === 0) return 0;
    const hydratedArtifacts: { readonly scope: string; readonly artifact: PictureRenderSegmentArtifact }[] = [];
    for (const seg of segments) {
      const expectedKey = this.#segmentOpfsKey(seg.scope, seg.signature);
      if (seg.opfsKey !== expectedKey) continue;
      const key = this.#entryKey(seg.scope, seg.signature);
      const existing = this.#opfsSegments.get(key);
      if (existing?.location?.kind === "client-opfs" && existing.location.clientId === clientId) continue;

      const ticketId = this.#captureTicketByKey.get(key);
      if (ticketId !== undefined) {
        this.#captureTicketByKey.delete(key);
        this.#captureTickets.delete(ticketId);
      }

      const artifact = this.#commitOpfsSegment(
        {
          scope: seg.scope,
          signature: seg.signature,
          opfsKey: seg.opfsKey,
          clientId,
          width: seg.width,
          height: seg.height,
          frameCount: seg.frameCount,
          frameRate: seg.frameRate,
          quality: seg.quality,
          bitrate: seg.bitrate,
          colorSpace: seg.colorSpace,
          bytesWritten: seg.bytesWritten,
          ...(seg.codec === undefined ? {} : { codec: seg.codec }),
          ...(seg.colorimetry === undefined ? {} : { colorimetry: seg.colorimetry }),
          hardwareEncoder: seg.hardwareEncoder,
        },
        { persistMeta: false },
      );
      hydratedArtifacts.push({ scope: seg.scope, artifact });
    }
    if (hydratedArtifacts.length === 0) return 0;

    // Settle any queued or active jobs completely satisfied by hydrated OPFS segments.
    const hydratedByScope = new Map<string, Set<string>>();
    for (const { scope, artifact } of hydratedArtifacts) {
      let set = hydratedByScope.get(scope);
      if (set === undefined) {
        set = new Set();
        hydratedByScope.set(scope, set);
      }
      set.add(artifact.signature);
    }

    for (const [qKey, queued] of [...this.#queued.entries()]) {
      if (queued.settled) continue;
      const scopeSigs = hydratedByScope.get(queued.job.scope);
      if (scopeSigs === undefined) continue;
      const slices = queued.job.slices;
      if (slices !== undefined && slices.length > 0) {
        for (const slice of slices) {
          if (scopeSigs.has(slice.signature)) queued.publishedSignatures.add(slice.signature);
        }
      } else if (scopeSigs.has(queued.job.signature)) {
        queued.publishedSignatures.add(queued.job.signature);
      }
      const satisfiedPrimary = this.#allJobSlicesCachedInOpfs(queued.job);
      if (satisfiedPrimary !== undefined) {
        this.#queued.delete(qKey);
        this.#settleSegmentSuccess(queued, satisfiedPrimary);
      }
    }

    for (const active of this.#activeBySlot.values()) {
      if (active.settled) continue;
      const scopeSigs = hydratedByScope.get(active.job.scope);
      if (scopeSigs === undefined) continue;
      const slices = active.job.slices;
      if (slices !== undefined && slices.length > 0) {
        for (const slice of slices) {
          if (scopeSigs.has(slice.signature)) active.publishedSignatures.add(slice.signature);
        }
      } else if (scopeSigs.has(active.job.signature)) {
        active.publishedSignatures.add(active.job.signature);
      }
      const satisfiedPrimary = this.#allJobSlicesCachedInOpfs(active.job);
      if (satisfiedPrimary !== undefined) {
        active.preempted = false;
        this.#settleSegmentSuccess(active, satisfiedPrimary);
        active.controller.abort(new DOMException("Satisfied by hydrated client OPFS cache.", "AbortError"));
      }
    }

    for (const { scope, artifact } of hydratedArtifacts) {
      this.#emit({ scope, signature: artifact.signature, status: "clean", artifact });
    }
    return hydratedArtifacts.length;
  }

  issueCaptureTicket(request: PictureRenderSegmentCaptureIssueRequest): PictureRenderSegmentCaptureTicket | undefined {
    if (this.#closed || request.frameCount <= 0) return undefined;
    const activeClient = this.#warmWorker.backend.clientProfile();
    if (activeClient === undefined || activeClient.opfsAvailable !== true) return undefined;
    const key = this.#entryKey(request.scope, request.signature);
    if (this.#opfsSegments.has(key)) return undefined;

    const existingId = this.#captureTicketByKey.get(key);
    if (existingId !== undefined) {
      const existing = this.#captureTickets.get(existingId);
      if (
        existing !== undefined
        && existing.clientId === activeClient.clientId
        && existing.ticket.width === request.width
        && existing.ticket.height === request.height
        && existing.ticket.bitrate === request.bitrate
        && existing.ticket.startFrame === request.startFrame
        && existing.ticket.endFrameExclusive === request.endFrameExclusive
        && existing.ticket.requiresSpanStart === request.requiresSpanStart
      ) {
        return existing.ticket;
      }
      this.#captureTickets.delete(existingId);
      this.#captureTicketByKey.delete(key);
    }

    const fps = Math.max(1, request.frameRate.numerator / request.frameRate.denominator);
    const gopFrames = Math.max(1, Math.min(request.frameCount, Math.round(fps * 2)));
    const ticketId = randomUUID();
    const ticket: PictureRenderSegmentCaptureTicket = {
      ticketId,
      signature: request.signature,
      startFrame: request.startFrame,
      endFrameExclusive: request.endFrameExclusive,
      frameCount: request.frameCount,
      width: request.width,
      height: request.height,
      fps,
      frameRate: { numerator: request.frameRate.numerator, denominator: request.frameRate.denominator },
      bitrate: request.bitrate,
      gopFrames,
      codec: "h264",
      opfsKey: this.#segmentOpfsKey(request.scope, request.signature),
      ...(request.requiresSpanStart === true ? { requiresSpanStart: true } : {}),
      ...(request.spanKey === undefined ? {} : { spanKey: request.spanKey }),
    };

    while (this.#captureTickets.size >= MAX_CAPTURE_TICKETS) {
      const oldestId = this.#captureTickets.keys().next().value;
      if (oldestId === undefined) break;
      const oldest = this.#captureTickets.get(oldestId);
      this.#captureTickets.delete(oldestId);
      if (oldest !== undefined) {
        const oldKey = this.#entryKey(oldest.scope, oldest.ticket.signature);
        if (this.#captureTicketByKey.get(oldKey) === oldestId) this.#captureTicketByKey.delete(oldKey);
      }
    }

    this.#captureTickets.set(ticketId, {
      ticket,
      scope: request.scope,
      quality: request.quality,
      colorSpace: request.colorSpace,
      clientId: activeClient.clientId,
    });
    this.#captureTicketByKey.set(key, ticketId);
    return ticket;
  }

  commitClientCaptureTicket(clientId: string, receipt: PictureRenderSegmentCaptureReceipt): boolean {
    if (this.#closed) return false;
    const entry = this.#captureTickets.get(receipt.ticketId);
    if (entry === undefined) return false;
    if (entry.clientId !== clientId || !this.#isClientOpfsAlive(clientId)) return false;
    if (!Number.isFinite(receipt.bytesWritten) || receipt.bytesWritten <= 0) return false;
    if (typeof receipt.codec !== "string" || receipt.codec.length === 0) return false;

    this.#captureTickets.delete(receipt.ticketId);
    const key = this.#entryKey(entry.scope, entry.ticket.signature);
    if (this.#captureTicketByKey.get(key) === receipt.ticketId) {
      this.#captureTicketByKey.delete(key);
    }

    if (this.#opfsSegments.has(key)) return true;

    const artifact = this.#commitOpfsSegment({
      scope: entry.scope,
      signature: entry.ticket.signature,
      opfsKey: entry.ticket.opfsKey,
      clientId,
      width: entry.ticket.width,
      height: entry.ticket.height,
      frameCount: entry.ticket.frameCount,
      frameRate: entry.ticket.frameRate,
      quality: entry.quality,
      bitrate: entry.ticket.bitrate,
      colorSpace: entry.colorSpace,
      bytesWritten: Math.floor(receipt.bytesWritten),
      codec: receipt.codec,
      ...(receipt.colorimetry === undefined ? {} : { colorimetry: receipt.colorimetry }),
      hardwareEncoder: Boolean(receipt.hardwareEncoder),
    });

    this.cancel(entry.scope, entry.ticket.signature);
    this.#emit({
      scope: entry.scope,
      signature: entry.ticket.signature,
      status: "clean",
      artifact,
    });
    return true;
  }

  invalidateCaptureTickets(scope: string): void {
    for (const [ticketId, entry] of [...this.#captureTickets.entries()]) {
      if (entry.scope === scope) {
        this.#captureTickets.delete(ticketId);
        const key = this.#entryKey(entry.scope, entry.ticket.signature);
        if (this.#captureTicketByKey.get(key) === ticketId) this.#captureTicketByKey.delete(key);
      }
    }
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

  #activeClientId(): string | undefined {
    return this.#warmWorker.backend.clientProfile()?.clientId;
  }

  #canRunBackground(): boolean {
    return !this.#closed && this.#gpuGate.canRunBackground(this.#activeClientId());
  }

  #findActiveByKey(key: string): QueuedSegmentEntry | undefined {
    for (const active of this.#activeBySlot.values()) {
      if (active.key === key) return active;
    }
    return undefined;
  }

  #emitJobStatus(
    job: Pick<PictureRenderSegmentJob, "scope" | "signature" | "slices">,
    status: Exclude<PictureRenderSegmentEvent["status"], "clean">,
    diagnostic?: string,
    skipSignatures?: ReadonlySet<string>,
  ): void {
    const isAlreadyClean = (signature: string): boolean =>
      skipSignatures?.has(signature) === true
      || this.#opfsSegments.has(this.#entryKey(job.scope, signature));
    const slices = job.slices;
    if (slices !== undefined && slices.length > 0) {
      for (const slice of slices) {
        if (isAlreadyClean(slice.signature)) continue;
        this.#emit({
          scope: job.scope,
          signature: slice.signature,
          status,
          ...(diagnostic === undefined ? {} : { diagnostic }),
        });
      }
      return;
    }
    if (isAlreadyClean(job.signature)) return;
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

  #maxActiveCanvasPixels(): number {
    let maxPixels = 0;
    for (const entry of this.#activeBySlot.values()) {
      const px = entry.job.width * entry.job.height;
      if (px > maxPixels) maxPixels = px;
    }
    for (const entry of this.#queued.values()) {
      const px = entry.job.width * entry.job.height;
      if (px > maxPixels) maxPixels = px;
    }
    return maxPixels > 0 ? maxPixels : 1920 * 1080;
  }

  #scheduleParallelExpand(): void {
    if (
      this.#closed
      || this.#parallelExpanded
      || this.#parallelExpandPending
      || this.#parallelExpandTimer !== undefined
      || !this.#canRunBackground()
    ) {
      return;
    }
    const finishExpand = (): void => {
      if (this.#closed || this.#parallelExpanded || this.#parallelExpandPending || !this.#canRunBackground()) return;
      const client = this.#warmWorker.backend.clientProfile();
      if (client?.locality === "loopback") {
        this.#parallelExpandPending = true;
        void probeLocalGpuMemoryBudgets(client).finally(() => {
          this.#parallelExpandPending = false;
          if (this.#closed || !this.#canRunBackground()) return;
          this.#parallelExpanded = true;
          if (this.#queued.size > 0) this.#pump();
        });
        return;
      }
      this.#parallelExpanded = true;
      if (this.#queued.size > 0) this.#pump();
    };
    if (this.#parallelExpandDelayMs === 0) {
      finishExpand();
      return;
    }
    this.#parallelExpandTimer = setTimeout(() => {
      this.#parallelExpandTimer = undefined;
      finishExpand();
    }, this.#parallelExpandDelayMs).unref();
  }

  #preemptBackground(reason: string, targetClientId?: string): void {
    const activeClientId = this.#activeClientId();
    if (targetClientId === undefined || activeClientId === undefined || targetClientId === activeClientId) {
      this.#clearParallelExpandTimer();
      this.#parallelExpanded = false;
    }
    for (const active of this.#activeBySlot.values()) {
      if (active.settled) continue;
      if (targetClientId !== undefined && active.clientId !== undefined && active.clientId !== targetClientId) {
        continue;
      }
      active.preempted = true;
      active.controller.abort(new DOMException(reason, "AbortError"));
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
      const now = new Date();
      void utimes(metaPath, now, now).catch(() => undefined);
      return {
        signature: meta.signature,
        resource: { address, mediaType: meta.mediaType, size: info.size },
        width: meta.width,
        height: meta.height,
        frameCount: meta.frameCount,
        frameRate: meta.frameRate,
        quality: meta.quality,
        ...(meta.bitrate === undefined ? {} : { bitrate: meta.bitrate }),
        ...(meta.colorSpace === undefined ? {} : { colorSpace: meta.colorSpace }),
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
          ...(opfs.bitrate === undefined ? {} : { bitrate: opfs.bitrate }),
          ...(opfs.colorSpace === undefined ? {} : { colorSpace: opfs.colorSpace }),
          ...(opfs.encoder === undefined ? {} : { encoder: opfs.encoder }),
          ...(opfs.codec === undefined ? {} : { codec: opfs.codec }),
          ...(opfs.colorimetry === undefined ? {} : { colorimetry: opfs.colorimetry }),
          ...(opfs.hardwareEncoder === undefined ? {} : { hardwareEncoder: opfs.hardwareEncoder }),
        };
        await writeFile(tmpMeta, JSON.stringify(record), "utf8");
        await rename(tmpMedia, finalPath);
        await rename(tmpMeta, metaPath);
        this.#diskCacheQuota.notifyWrite("render-segments");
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

  #publishRenderedArtifacts(scope: string, artifacts: readonly PictureRenderSegmentArtifact[]): void {
    for (const artifact of artifacts) {
      const key = this.#entryKey(scope, artifact.signature);
      const queued = this.#queued.get(key);
      if (queued !== undefined) {
        this.#queued.delete(key);
        this.#settleSegmentSuccess(queued, artifact);
      }
      this.#emit({ scope, signature: artifact.signature, status: "clean", artifact });
    }
  }

  async #lookupAllSlices(
    job: Pick<PictureRenderSegmentJob, "scope" | "signature" | "slices">,
    options?: { readonly requireHostDisk?: boolean },
  ): Promise<{ readonly primary: PictureRenderSegmentArtifact; readonly artifacts: readonly PictureRenderSegmentArtifact[] } | undefined> {
    const readSlice = (signature: string) => options?.requireHostDisk === true
      ? this.#lookupHostDisk(job.scope, signature)
      : this.lookup(job.scope, signature);
    if (job.slices === undefined || job.slices.length === 0) {
      const hit = await readSlice(job.signature);
      return hit === undefined ? undefined : { primary: hit, artifacts: [hit] };
    }
    const artifacts: PictureRenderSegmentArtifact[] = [];
    let primary: PictureRenderSegmentArtifact | undefined;
    for (const slice of job.slices) {
      const hit = await readSlice(slice.signature);
      if (hit === undefined) return undefined;
      artifacts.push(hit);
      if (slice.signature === job.signature || primary === undefined) primary = hit;
    }
    return primary === undefined ? undefined : { primary, artifacts };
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
    if (existing !== undefined) return existing.primary;

    // Preempt any background idle render so export takes the warm worker immediately.
    this.#preemptBackground("Preempted by immediate delivery segment render.");

    const fullJob: PictureRenderSegmentJob = { ...job, priority: "playhead", order: 0 };
    const controller = new AbortController();
    const runSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);

    return await this.#warmWorker.serialize(async () => {
      runSignal.throwIfAborted();
      const cached = await this.#lookupAllSlices(job, { requireHostDisk: true });
      if (cached !== undefined) return cached.primary;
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
      existing.transientRetries = 0;
      return existing.promise;
    }
    let resolve!: (value: PictureRenderSegmentArtifact) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<PictureRenderSegmentArtifact>((res, rej) => { resolve = res; reject = rej; });
    const entry: QueuedSegmentEntry = {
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
      transientRetries: 0,
      clientId: undefined,
      publishedSignatures: new Set(),
    };
    this.#queued.set(key, entry);
    this.#emitJobStatus(job, "queued", undefined, entry.publishedSignatures);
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
    const prefix = `${scope}\u0000`;
    for (const key of [...this.#opfsSegments.keys()]) {
      if (key.startsWith(prefix)) this.#opfsSegments.delete(key);
    }
    this.cancelScope(scope);
    this.invalidateCaptureTickets(scope);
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
    this.#captureTickets.clear();
    this.#captureTicketByKey.clear();
    this.#topologyListeners.clear();
    if (this.#ownsDiskCacheQuota) this.#diskCacheQuota.close();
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

  #settleError(entry: QueuedSegmentEntry, error: unknown): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.reject(error);
  }

  #pickNext(): QueuedSegmentEntry | undefined {
    let best: QueuedSegmentEntry | undefined;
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
    // churn), and fan out auxiliary slots only after sustained idle AND observed hardware GPU info.
    const maxSlots = !this.#parallelExpanded || this.#softwareGpu || this.#warmWorker.gpuInfo === undefined
      ? 1
      : this.#warmWorker.parallelBudget({ canvasPixels: this.#maxActiveCanvasPixels() });
    if (!this.#pumpBySlot.has(0)) {
      this.#startSlotPump(0);
    }
    if (maxSlots <= 1) return;
    const queuedSegments = this.#queued.size;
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
        if (
          slotIndex > 0
          && (this.#softwareGpu || slotIndex >= this.#warmWorker.parallelBudget({ canvasPixels: this.#maxActiveCanvasPixels() }))
        ) break;
        const entry = this.#pickNext();
        if (entry === undefined) break;
        didWork = true;
        entry.preempted = false;
        entry.controller = new AbortController();
        entry.clientId = this.#activeClientId();
        this.#activeBySlot.set(slotIndex, entry);
        try {
          const result = await this.#warmWorker.serializeSlot(slotIndex, async () => {
            entry.controller.signal.throwIfAborted();
            if (!this.#canRunBackground()) {
              entry.preempted = true;
              throw new DOMException("Preempted before segment start.", "AbortError");
            }
            const existing = await this.#lookupAllSlices(entry.job);
            if (existing !== undefined) return existing;
            this.#emitJobStatus(entry.job, "rendering", undefined, entry.publishedSignatures);
            return await this.#executeSegment(entry.job, entry.controller.signal, {
              slotIndex,
              onSliceClean: (artifact) => {
                entry.publishedSignatures.add(artifact.signature);
                this.#publishRenderedArtifacts(entry.job.scope, [artifact]);
              },
            });
          });
          this.#settleSegmentSuccess(entry, result.primary);
          const unpublished = result.artifacts.filter(artifact => !entry.publishedSignatures.has(artifact.signature));
          if (unpublished.length > 0) {
            for (const artifact of unpublished) entry.publishedSignatures.add(artifact.signature);
            this.#publishRenderedArtifacts(entry.job.scope, unpublished);
          }
        } catch (error) {
          if (entry.settled) {
            // Already resolved cleanly (e.g. satisfied by hydrated client OPFS inventory).
          } else if (entry.preempted && !this.#closed) {
            // Re-queue cleanly when preempted by foreground playback/scrubbing/export.
            entry.preempted = false;
            entry.controller = new AbortController();
            this.#queued.set(entry.key, entry);
            this.#emitJobStatus(entry.job, "queued", undefined, entry.publishedSignatures);
          } else if (
            slotIndex > 0
            && !isAbortError(error)
            && !entry.controller.signal.aborted
            && !this.#closed
          ) {
            // Auxiliary slot hit a hardware encoder or runtime ceiling: retire this lane and re-queue.
            this.#warmWorker.recordParallelCeiling(slotIndex);
            entry.controller = new AbortController();
            this.#queued.set(entry.key, entry);
            this.#emitJobStatus(entry.job, "queued", undefined, entry.publishedSignatures);
            if (this.#activeBySlot.get(slotIndex) === entry) this.#activeBySlot.delete(slotIndex);
            this.#pump();
            break;
          } else if (
            !entry.controller.signal.aborted
            && (isAbortError(error) || isGpuDeviceLostError(error))
            && !this.#closed
            && !entry.settled
            && entry.transientRetries < MAX_TRANSIENT_RETRIES
          ) {
            // Downstream worker/transport or GPU device interruption (not cancelled by the store): re-queue once.
            entry.transientRetries += 1;
            entry.controller = new AbortController();
            this.#queued.set(entry.key, entry);
            this.#emitJobStatus(entry.job, "queued", undefined, entry.publishedSignatures);
            if (this.#activeBySlot.get(slotIndex) === entry) this.#activeBySlot.delete(slotIndex);
            if (this.#canRunBackground()) this.#pump();
            break;
          } else {
            this.#settleError(entry, error);
            if (isAbortError(error) || entry.controller.signal.aborted) {
              this.#emitJobStatus(entry.job, "dirty", undefined, entry.publishedSignatures);
            } else {
              this.#emitJobStatus(
                entry.job,
                "failed",
                error instanceof Error ? error.message : String(error),
                entry.publishedSignatures,
              );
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
      readonly onSliceClean?: (artifact: PictureRenderSegmentArtifact) => void;
    },
  ): Promise<{ readonly primary: PictureRenderSegmentArtifact; readonly artifacts: readonly PictureRenderSegmentArtifact[] }> {
    signal.throwIfAborted();

    const slotIndex = options?.slotIndex ?? 0;
    const isEphemeral = options?.ephemeralDestination !== undefined;
    const timeoutController = isEphemeral ? undefined : new AbortController();
    // Stall watchdog (resets on every compilation/prepare/frame progress event): aborts a
    // genuinely hung worker after `DEFAULT_SEGMENT_TIMEOUT_MS` of zero progress without killing
    // long heavy segments that are actively rendering frames on integrated GPUs.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resetWatchdog = () => {
      if (timeoutController === undefined || timeoutController.signal.aborted) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timeoutController.abort(new Error(`Render segment ${job.signature} stalled without progress.`));
      }, DEFAULT_SEGMENT_TIMEOUT_MS);
      timer.unref();
    };
    resetWatchdog();
    const runSignal = timeoutController === undefined
      ? signal
      : AbortSignal.any([signal, timeoutController.signal]);

    try {
      const program = await job.compileProgram(runSignal);
      runSignal.throwIfAborted();
      resetWatchdog();
      const { worker, stage } = await this.#warmWorker.prepareInsideSlot(slotIndex, program, runSignal);
      runSignal.throwIfAborted();
      resetWatchdog();
      // Once slot 0 observes host GPU info, immediately fan out auxiliary slots if more segments are queued.
      if (slotIndex === 0 && !isEphemeral && this.#queued.size > 0 && this.#canRunBackground()) {
        this.#pump();
      }

      const targetDir = isEphemeral ? dirname(options!.ephemeralDestination!) : this.#scopeDir(job.scope);
      await mkdir(targetDir, { recursive: true });
      const watchdogOptions = {
        ...options,
        onProgress: (completedFrames: number) => {
          resetWatchdog();
          options?.onProgress?.(completedFrames);
        },
        onSliceClean: (artifact: PictureRenderSegmentArtifact) => {
          resetWatchdog();
          options?.onSliceClean?.(artifact);
        },
      };
      return await this.#renderClosedGopMp4(job, targetDir, program, worker, stage, runSignal, watchdogOptions);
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
      readonly onSliceClean?: (artifact: PictureRenderSegmentArtifact) => void;
    },
  ): Promise<{ readonly primary: PictureRenderSegmentArtifact; readonly artifacts: readonly PictureRenderSegmentArtifact[] }> {
    const ffmpegPath = this.#options.ffmpegPath ?? "ffmpeg";
    const isEphemeral = options?.ephemeralDestination !== undefined;
    const isBackgroundPrerender = !isEphemeral && options?.forceHostDisk !== true;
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
      const targetBitrate = job.bitrate ?? computeH264TargetBitrate(job.quality, width, height, fps);
      const colorSpace: "srgb" | "linear-srgb" = program.document.compositor.workingSpace?.colorSpace === "linear-srgb" ? "linear-srgb" : "srgb";
      if (useClientOpfs && activeClient !== undefined) {
        const opfsKey = this.#segmentOpfsKey(job.scope, slice.signature);
        const progressStream = stage.registerExportStream(
          randomUUID(),
          { kind: "pipe", writable: new Writable({ write(_chunk, _enc, cb) { cb(); } }), frameBytes: 1 },
          (progress) => {
            options?.onProgress?.(completedFramesPrefix + progress.completedFrames);
          },
        );
        let summary: Awaited<ReturnType<PictureFrameCaptureWorker["exportVisualRange"]>>;
        try {
          summary = await worker.exportVisualRange({
            sink: "encoded-h264",
            startFrame: slice.startFrame,
            endFrameExclusive: slice.startFrame + slice.frameCount,
            width,
            height,
            fps,
            frameRate: program.frameRate,
            bitrate: targetBitrate,
            gopFrames,
            opfsKey,
            progressUrl: progressStream.progressUrl,
            ...(isBackgroundPrerender ? { preemptible: true } : {}),
          }, signal);
        } finally {
          progressStream.abort();
        }
        signal.throwIfAborted();
        if ((options?.slotIndex ?? 0) > 0 && this.#warmWorker.gpuInfo?.hardwareAccelerated === true && !summary.hardwareEncoder) {
          throw new Error("Auxiliary WebCodecs encoder fell back to software.");
        }
        const artifact = this.#commitOpfsSegment({
          scope: job.scope,
          signature: slice.signature,
          opfsKey,
          clientId: activeClient.clientId,
          width: program.canvas.width,
          height: program.canvas.height,
          frameCount: slice.frameCount,
          frameRate: program.frameRate,
          quality: job.quality,
          bitrate: targetBitrate,
          colorSpace,
          bytesWritten: summary.bytesWritten,
          ...(summary.codec === undefined ? {} : { codec: summary.codec }),
          ...(summary.colorimetry === undefined ? {} : { colorimetry: summary.colorimetry }),
          hardwareEncoder: summary.hardwareEncoder,
        });
        artifacts.push(artifact);
        options?.onSliceClean?.(artifact);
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
            bitrate: targetBitrate,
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
            ...(isBackgroundPrerender ? { preemptible: true } : {}),
            signal,
          });
          usedEncoder = "webcodecs";
          usedCodec = summary.codec;
          usedColorimetry = summary.colorimetry;
          usedHardwareEncoder = summary.hardwareEncoder;
        } catch (error) {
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
            bitrate: targetBitrate,
            colorSpace,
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
        const artifact: PictureRenderSegmentArtifact = {
          signature: slice.signature,
          resource: { address: finalPath, mediaType: "video/mp4", size: info.size },
          width: program.canvas.width,
          height: program.canvas.height,
          frameCount: slice.frameCount,
          frameRate: program.frameRate,
          quality: job.quality,
          bitrate: targetBitrate,
          colorSpace,
          encoder: usedEncoder,
          ...(usedCodec === undefined ? {} : { codec: usedCodec }),
          ...(usedColorimetry === undefined ? {} : { colorimetry: usedColorimetry }),
          hardwareEncoder: usedHardwareEncoder,
          location: { kind: "host-disk", path: finalPath },
        };
        artifacts.push(artifact);
        if (!isEphemeral) {
          this.#diskCacheQuota.notifyWrite("render-segments");
          options?.onSliceClean?.(artifact);
        }
        completedFramesPrefix += slice.frameCount;
      } catch (error) {
        await unlink(tmpMedia).catch(() => undefined);
        if (tmpMeta !== undefined) await unlink(tmpMeta).catch(() => undefined);
        throw error;
      }
    }

    const primary = artifacts.find(entry => entry.signature === job.signature) ?? artifacts[0]!;
    return { primary, artifacts };
  }
}
