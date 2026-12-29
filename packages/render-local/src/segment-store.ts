import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isFatalGpuRenderError, type OpfsSegmentMetaWire, type PictureOutputColorimetry } from "@hypit/picture-program";
import type {
  PictureRenderSegmentArtifact,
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
  probeLocalVideoEncoder,
  type GpuRendererInfo,
} from "./hardware.js";
import { runRawRgbaExportChunk } from "./render.js";
import { RefCountedSingleFlight } from "./single-flight.js";
import {
  activeBackendSupportsRawRgba,
  NO_RENDER_CLIENT_CONNECTED_CODE,
  type PictureFrameCaptureWorker,
  type LocalPictureRenderOptions,
  type PictureWorkerBackend,
} from "./types.js";
import { LocalWarmRenderWorker, type WarmLiveStage } from "./warm-worker.js";
import { computeClosedGopFrames, encodeWebCodecsH264Chunk } from "./webcodecs-chunk.js";

const PRIORITY_WEIGHT: Readonly<Record<PictureRenderSegmentPriority, number>> = {
  playhead: 0,
  forward: 1,
  backward: 2,
};

const DEFAULT_SEGMENT_TIMEOUT_MS = 90_000;

type SegmentMetadataRecord = {
  readonly scope?: string;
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

function isTransientDisconnectError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const code = (error as { readonly code?: unknown }).code;
  if (code === NO_RENDER_CLIENT_CONNECTED_CODE || code === "GPU_DEVICE_LOST") return true;
  const message = (error as { readonly message?: unknown }).message;
  if (typeof message !== "string") return false;
  return /remote render client disconnected|remote render worker (?:closed|is closed)|render worker bridge disconnected/iu.test(message);
}

export type LocalRenderSegmentStoreOptions = LocalPictureRenderOptions & {
  readonly directory: string;
  readonly chromePath?: string;
  readonly maxBytes?: number;
  readonly workerIdleTimeoutMs?: number;
  readonly backend?: PictureWorkerBackend;
  readonly gpuGate?: RenderClientGpuGate;
  readonly warmWorker?: LocalWarmRenderWorker;
  readonly diskCacheQuota?: LocalDiskCacheQuotaManager;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

/**
 * Host-owned content-addressed closed-GOP MP4 segment store & single-slot background prerender queue.
 * Priority hierarchy: EXPORTING (renderImmediate / active export) > IDLE_CACHING (strictly 1 slot).
 * Foreground interactive preview yields locally inside the browser tab via frame-boundary pause/resume.
 */
export class LocalRenderSegmentStore implements PictureRenderSegmentStore {
  readonly #root: string;
  readonly #options: LocalPictureRenderOptions;
  readonly #warmWorker: LocalWarmRenderWorker;
  readonly #ownsWarmWorker: boolean;
  readonly #diskCacheQuota: LocalDiskCacheQuotaManager;
  readonly #ownsDiskCacheQuota: boolean;

  readonly #queued = new Map<string, QueuedSegmentEntry>();
  #active: QueuedSegmentEntry | undefined;
  #pumpLoop: Promise<void> | undefined;
  /** Single-authority in-memory index of browser `client-opfs(clientId)` segments. */
  readonly #opfsSegments = new Map<string, PictureRenderSegmentArtifact>();
  readonly #topologyListeners = new Set<() => void>();
  readonly #materializing = new RefCountedSingleFlight<PictureRenderSegmentArtifact | undefined>();
  readonly #scopeEpochs = new Map<string, number>();
  #closed = false;
  readonly #listeners = new Set<(event: PictureRenderSegmentEvent) => void>();

  // Render-client GPU & encoder gate (EXPORTING > single-slot IDLE_BACKGROUND)
  readonly #gpuGate: RenderClientGpuGate;
  readonly #ownsGpuGate: boolean;
  readonly #unsubscribePreempt: () => void;
  readonly #unsubscribeIdle: () => void;
  readonly #unsubscribeTopology: (() => void) | undefined;
  readonly #unsubscribeQuotaEvict: () => void;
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
    this.#options = { ...options };
    this.#ownsWarmWorker = options.warmWorker === undefined;
    this.#warmWorker = options.warmWorker ?? new LocalWarmRenderWorker({
      ...this.#options,
      ...(options.chromePath === undefined ? {} : { chromePath: options.chromePath }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.workerIdleTimeoutMs === undefined ? {} : { workerIdleTimeoutMs: options.workerIdleTimeoutMs }),
      ...(options.onGpuObserved === undefined ? {} : { onGpuObserved: options.onGpuObserved }),
    });
    this.#ownsGpuGate = options.gpuGate === undefined;
    this.#gpuGate = options.gpuGate ?? new RenderClientGpuGate();
    this.#unsubscribePreempt = this.#gpuGate.onPreempt((reason, detail) => {
      this.#preemptBackground(reason, detail?.clientId);
    });
    this.#unsubscribeIdle = this.#gpuGate.onIdle(() => {
      if (this.#canRunBackground() && this.#queued.size > 0) {
        this.#pump();
      }
    });
    this.#unsubscribeTopology = this.#warmWorker.backend.onTopologyChanged?.(() => {
      this.#pruneDisconnectedOpfsEntries();
      for (const listener of this.#topologyListeners) {
        try { listener(); } catch { /* ignore */ }
      }
      if (this.#canRunBackground() && this.#queued.size > 0) {
        this.#pump();
      }
    });
    this.#unsubscribeQuotaEvict = this.#diskCacheQuota.onEvict((event) => {
      if (event.kind !== "render-segments" || event.scope === undefined || event.signature === undefined) return;
      this.#emit({ scope: event.scope, signature: event.signature, status: "dirty" });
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
  }

  subscribeTopology(listener: () => void): () => void {
    this.#topologyListeners.add(listener);
    return () => { this.#topologyListeners.delete(listener); };
  }

  /**
   * Single internal commit path for browser OPFS segments produced by background prerender workers.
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

    const active = this.#active;
    if (active !== undefined && !active.settled) {
      const scopeSigs = hydratedByScope.get(active.job.scope);
      if (scopeSigs !== undefined) {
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
    }

    for (const { scope, artifact } of hydratedArtifacts) {
      this.#emit({ scope, signature: artifact.signature, status: "clean", artifact });
    }
    return hydratedArtifacts.length;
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
    return this.#active?.key === key ? this.#active : undefined;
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

  #preemptBackground(reason: string, targetClientId?: string): void {
    const active = this.#active;
    if (active === undefined || active.settled) return;
    if (targetClientId !== undefined && active.clientId !== undefined && active.clientId !== targetClientId) {
      return;
    }
    active.preempted = true;
    active.controller.abort(new DOMException(reason, "AbortError"));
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

  #scopeEpoch(scope: string): number {
    return this.#scopeEpochs.get(scope) ?? 0;
  }

  pinArtifact(artifact: PictureRenderSegmentArtifact): () => void {
    if (artifact.location?.kind !== "host-disk") return () => {};
    const mediaPath = artifact.resource.address;
    const metaPath = mediaPath.endsWith(".mp4") ? `${mediaPath.slice(0, -4)}.json` : "";
    return this.#diskCacheQuota.pinPaths(metaPath.length > 0 ? [mediaPath, metaPath] : [mediaPath]);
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

    const startEpoch = this.#scopeEpoch(scope);
    return await this.#materializing.run(
      key,
      async (flightSignal): Promise<PictureRenderSegmentArtifact | undefined> => {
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
            signal: flightSignal,
          });
          flightSignal.throwIfAborted();
          if (this.#closed || this.#scopeEpoch(scope) !== startEpoch) {
            throw new DOMException("Render segment scope cleared during materialization.", "AbortError");
          }
          const info = await stat(tmpMedia);
          if (!info.isFile() || info.size <= 0) {
            throw new Error(`Uploaded OPFS segment ${signature} is empty.`);
          }
          const record: SegmentMetadataRecord = {
            scope,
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
          if (flightSignal.aborted || this.#closed || this.#scopeEpoch(scope) !== startEpoch) {
            throw new DOMException("Render segment scope cleared before commit.", "AbortError");
          }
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
          if (flightSignal.aborted || isAbortError(error)) throw error;
          // Client lost OPFS entry or disconnected: evict stale entry so delivery falls back to GPU render.
          this.#opfsSegments.delete(key);
          return undefined;
        }
      },
      signal,
    );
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

    const fullJob: PictureRenderSegmentJob = { ...job, priority: "playhead", order: 0 };
    const controller = new AbortController();
    const runSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
    const releaseExport = this.#gpuGate.beginExport(
      "Preempted by immediate delivery segment render.",
      this.#warmWorker.backend.clientProfile()?.clientId,
    );

    try {
      return await this.#warmWorker.serialize(async () => {
        runSignal.throwIfAborted();
        const cached = await this.#lookupAllSlices(job, { requireHostDisk: true });
        if (cached !== undefined) return cached.primary;
        const { primary, artifacts } = await this.#executeSegment(fullJob, runSignal, { forceHostDisk: true });
        this.#publishRenderedArtifacts(job.scope, artifacts);
        return primary;
      });
    } finally {
      releaseExport();
    }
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
    const active = this.#active;
    if (active !== undefined && active.key.startsWith(prefix)) {
      active.preempted = false;
      active.controller.abort(new DOMException("Render segment scope cancelled.", "AbortError"));
    }
  }

  async clearScope(scope: string): Promise<void> {
    this.#scopeEpochs.set(scope, this.#scopeEpoch(scope) + 1);
    const prefix = `${scope}\u0000`;
    this.#materializing.cancelMatching(key => key.startsWith(prefix), "Render segment scope cleared.");
    for (const key of [...this.#opfsSegments.keys()]) {
      if (key.startsWith(prefix)) this.#opfsSegments.delete(key);
    }
    this.cancelScope(scope);
    this.#warmWorker.backend.deleteOpfs?.({ scopePrefix: sanitizeSegment(scope) });
    await rm(this.#scopeDir(scope), { recursive: true, force: true }).catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribePreempt();
    this.#unsubscribeIdle();
    this.#unsubscribeTopology?.();
    this.#unsubscribeQuotaEvict();
    this.#materializing.cancelMatching(() => true, "Render segment store closed.");
    this.#opfsSegments.clear();
    this.#topologyListeners.clear();
    if (this.#ownsDiskCacheQuota) this.#diskCacheQuota.close();
    if (this.#ownsGpuGate) this.#gpuGate.close();
    for (const entry of [...this.#queued.values()]) {
      this.#settleError(entry, new DOMException("Render segment store closed.", "AbortError"));
    }
    this.#queued.clear();
    if (this.#active !== undefined) {
      this.#active.preempted = false;
      this.#active.controller.abort(new DOMException("Render segment store closed.", "AbortError"));
    }
    if (this.#pumpLoop !== undefined) {
      await this.#pumpLoop.catch(() => undefined);
    }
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
    if (!this.#canRunBackground() || this.#queued.size === 0 || this.#pumpLoop !== undefined) return;
    let didWork = false;
    const loop = (async () => {
      while (this.#canRunBackground()) {
        const entry = this.#pickNext();
        if (entry === undefined) break;
        didWork = true;
        entry.preempted = false;
        entry.controller = new AbortController();
        entry.clientId = this.#activeClientId();
        this.#active = entry;
        try {
          const result = await this.#warmWorker.serialize(async () => {
            entry.controller.signal.throwIfAborted();
            if (!this.#canRunBackground()) {
              entry.preempted = true;
              throw new DOMException("Preempted before segment start.", "AbortError");
            }
            const existing = await this.#lookupAllSlices(entry.job);
            if (existing !== undefined) return existing;
            this.#emitJobStatus(entry.job, "rendering", undefined, entry.publishedSignatures);
            return await this.#executeSegment(entry.job, entry.controller.signal, {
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
            // Re-queue cleanly when preempted by an active export.
            entry.preempted = false;
            entry.controller = new AbortController();
            this.#queued.set(entry.key, entry);
            this.#emitJobStatus(entry.job, "queued", undefined, entry.publishedSignatures);
          } else {
            this.#settleError(entry, error);
            if (isAbortError(error) || entry.controller.signal.aborted || isTransientDisconnectError(error)) {
              // Preemption, cancellation, tab disconnect, or transient GPU recovery:
              // return segment to `dirty` rather than latching a permanent `failed` error bar.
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
          if (this.#active === entry) this.#active = undefined;
        }
      }
    })().finally(() => {
      if (this.#pumpLoop === loop) this.#pumpLoop = undefined;
      if (didWork && this.#canRunBackground() && this.#queued.size > 0) this.#pump();
    });
    this.#pumpLoop = loop;
  }

  async #executeSegment(
    job: PictureRenderSegmentJob,
    signal: AbortSignal,
    options?: {
      readonly forceHostDisk?: boolean;
      readonly onProgress?: (completedFrames: number) => void;
      readonly onSliceClean?: (artifact: PictureRenderSegmentArtifact) => void;
    },
  ): Promise<{ readonly primary: PictureRenderSegmentArtifact; readonly artifacts: readonly PictureRenderSegmentArtifact[] }> {
    signal.throwIfAborted();

    const timeoutController = new AbortController();
    // Stall watchdog (resets on every compilation/prepare/frame progress event): aborts a
    // genuinely hung worker after `DEFAULT_SEGMENT_TIMEOUT_MS` of zero progress without killing
    // long heavy segments that are actively rendering frames on integrated GPUs.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resetWatchdog = () => {
      if (timeoutController.signal.aborted) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timeoutController.abort(new Error(`Render segment ${job.signature} stalled without progress.`));
      }, DEFAULT_SEGMENT_TIMEOUT_MS);
      timer.unref();
    };
    resetWatchdog();
    const runSignal = AbortSignal.any([signal, timeoutController.signal]);

    try {
      const program = await job.compileProgram(runSignal);
      runSignal.throwIfAborted();
      resetWatchdog();
      const pinnedClient = this.#warmWorker.backend.clientProfile();
      const { worker, stage } = await this.#warmWorker.prepareInsideLock(program, runSignal, pinnedClient?.clientId);
      runSignal.throwIfAborted();
      resetWatchdog();

      const targetDir = this.#scopeDir(job.scope);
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
      return await this.#renderClosedGopMp4(job, targetDir, program, worker, stage, pinnedClient, runSignal, watchdogOptions);
    } catch (error) {
      if (!signal.aborted) {
        await this.#warmWorker.resetInsideLock().catch(() => undefined);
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
    pinnedClient: ReturnType<LocalWarmRenderWorker["backend"]["clientProfile"]>,
    signal: AbortSignal,
    options?: {
      readonly forceHostDisk?: boolean;
      readonly onProgress?: (completedFrames: number) => void;
      readonly onSliceClean?: (artifact: PictureRenderSegmentArtifact) => void;
    },
  ): Promise<{ readonly primary: PictureRenderSegmentArtifact; readonly artifacts: readonly PictureRenderSegmentArtifact[] }> {
    const ffmpegPath = this.#options.ffmpegPath ?? "ffmpeg";
    const isBackgroundPrerender = options?.forceHostDisk !== true;
    const activeClient = pinnedClient ?? this.#warmWorker.backend.clientProfile();
    // Route all browser clients with OPFS (both local Studio and remote Web) identically to
    // zero-upload `client-opfs`; headless CLI Chromium has no OPFS and writes to `host-disk`.
    const useClientOpfs = options?.forceHostDisk !== true
      && activeClient?.opfsAvailable === true;
    const { width, height } = program.canvas;
    const fps = program.frameRate.numerator / program.frameRate.denominator;
    const slices: readonly PictureRenderSegmentSlice[] = job.slices !== undefined && job.slices.length > 0
      ? [...job.slices].sort((a, b) => a.startFrame - b.startFrame)
      : [{ signature: job.signature, startFrame: job.startFrame ?? 0, frameCount: job.frameCount }];

    const artifacts: PictureRenderSegmentArtifact[] = [];
    let completedFramesPrefix = 0;

    const startScopeEpoch = this.#scopeEpoch(job.scope);
    for (const slice of slices) {
      signal.throwIfAborted();
      if (this.#closed || this.#scopeEpoch(job.scope) !== startScopeEpoch) {
        throw new DOMException("Render segment scope cleared during encoding.", "AbortError");
      }
      const gopFrames = computeClosedGopFrames(program.frameRate, slice.frameCount);

      // Browser OPFS path: render, encode, and mux faststart MP4 locally in browser OPFS via the shared closed-GOP primitive (0 video upload).
      const targetBitrate = job.bitrate ?? computeH264TargetBitrate(job.quality, width, height, fps);
      const colorSpace: "srgb" | "linear-srgb" = program.document.compositor.workingSpace?.colorSpace === "linear-srgb" ? "linear-srgb" : "srgb";
      if (useClientOpfs && activeClient !== undefined) {
        const opfsKey = this.#segmentOpfsKey(job.scope, slice.signature);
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
          opfsKey,
          onProgress: (progress) => {
            options?.onProgress?.(completedFramesPrefix + progress.completedFrames);
          },
          ...(isBackgroundPrerender ? { pacing: "background" as const } : {}),
          signal,
        });
        signal.throwIfAborted();
        if (this.#closed || this.#scopeEpoch(job.scope) !== startScopeEpoch) {
          this.#warmWorker.backend.deleteOpfs?.({ clientId: activeClient.clientId, opfsKey });
          throw new DOMException("Render segment scope cleared before OPFS commit.", "AbortError");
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
      const finalPath = join(targetDir, fileName);
      const metaPath = this.#metaPath(job.scope, slice.signature);
      const nonce = randomUUID();
      const tmpMedia = join(targetDir, `.${sanitizeSegment(slice.signature)}.${nonce}.tmp.mp4`);
      const tmpH264 = join(targetDir, `.${sanitizeSegment(slice.signature)}.${nonce}.tmp.h264`);
      const tmpMeta = join(targetDir, `.${sanitizeSegment(slice.signature)}.${nonce}.tmp.json`);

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
            ...(isBackgroundPrerender ? { pacing: "background" as const } : {}),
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
            || isFatalGpuRenderError(error)
            || !activeBackendSupportsRawRgba(this.#warmWorker.backend)
          ) {
            throw error;
          }
          const probed = await probeLocalVideoEncoder(ffmpegPath);
          usedEncoder = probed.encoder;
          usedHardwareEncoder = probed.hardware;
          try {
            await encodeWithRawRgbaFallback(probed.encoder, probed.hardware);
          } catch (fallbackError) {
            if (signal.aborted || isAbortError(fallbackError) || isFatalGpuRenderError(fallbackError) || probed.encoder === "libx264") throw fallbackError;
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

        const record: SegmentMetadataRecord = {
          scope: job.scope,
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
        await writeFile(tmpMeta, JSON.stringify(record), "utf8");
        if (signal.aborted || this.#closed || this.#scopeEpoch(job.scope) !== startScopeEpoch) {
          throw new DOMException("Render segment scope cleared before disk commit.", "AbortError");
        }
        await rename(tmpMedia, finalPath);
        await rename(tmpMeta, metaPath);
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
        this.#diskCacheQuota.notifyWrite("render-segments");
        options?.onSliceClean?.(artifact);
        completedFramesPrefix += slice.frameCount;
      } catch (error) {
        await unlink(tmpMedia).catch(() => undefined);
        await unlink(tmpMeta).catch(() => undefined);
        throw error;
      }
    }

    const primary = artifacts.find(entry => entry.signature === job.signature) ?? artifacts[0]!;
    return { primary, artifacts };
  }
}
