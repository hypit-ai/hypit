import { rm, unlink } from "node:fs/promises";
import { isFatalGpuRenderError, type OpfsSegmentMetaWire, type PictureOutputColorimetry } from "@hypit/picture-program";
import type {
  PictureRenderImmediateOptions,
  PictureRenderSegmentArtifact,
  PictureRenderSegmentEvent,
  PictureRenderSegmentJob,
  PictureRenderSegmentPriority,
  PictureRenderSegmentSlice,
  PictureRenderSegmentStore,
  PictureVideoEncoder,
  PictureVideoExecutionDetail,
} from "@hypit/picture-program/video";
import { DEFAULT_RENDER_SEGMENTS_MAX_BYTES, LocalDiskCacheQuotaManager } from "./disk-cache-quota.js";
import { RenderClientGpuGate } from "./hardware-gate.js";
import {
  computeH264TargetBitrate,
  probeLocalVideoEncoder,
  type GpuRendererInfo,
  type RenderClientProfile,
} from "./hardware.js";
import { HostSegmentStorage, sanitizeSegmentKey } from "./host-segment-storage.js";
import { OpfsSegmentIndex } from "./opfs-segment-index.js";
import { isWebCodecsUnavailableError, runRawRgbaExportChunk } from "./render.js";
import { resolveRenderRoute, type RenderRoute } from "./render-route.js";
import {
  activeBackendSupportsRawRgba,
  NO_RENDER_CLIENT_CONNECTED_CODE,
  NoRenderClientError,
  type PictureFrameCaptureWorker,
  type LocalPictureRenderOptions,
  type PictureWorkerBackend,
  type WorkerVisualExportResult,
} from "./types.js";
import { LocalWarmRenderWorker, type WarmLiveStage } from "./warm-worker.js";
import { computeClosedGopFrames, encodeWebCodecsH264Chunk, remuxAnnexBToMp4 } from "./webcodecs-chunk.js";

const PRIORITY_WEIGHT: Readonly<Record<PictureRenderSegmentPriority, number>> = {
  playhead: 0,
  forward: 1,
  backward: 2,
};

const DEFAULT_SEGMENT_TIMEOUT_MS = 90_000;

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

type SegmentRenderOptions = Pick<PictureRenderImmediateOptions, "onProgress" | "onRendered"> & {
  /** Yield the GPU to the interactive preview. */
  readonly pacing?: "background";
  readonly onSliceClean?: (artifact: PictureRenderSegmentArtifact) => void;
};

function encodedDetail(summary: WorkerVisualExportResult): Omit<PictureVideoExecutionDetail, "frames"> {
  return {
    capture: "webcodecs",
    encoder: "webcodecs",
    hardwareEncoder: summary.hardwareEncoder,
    ...(summary.codec === undefined ? {} : { codec: summary.codec }),
    ...(summary.timings === undefined ? {} : { timings: summary.timings }),
    ...(summary.encoderFallback === undefined ? {} : { fallbackReason: summary.encoderFallback }),
  };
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
 * Delegates host-disk metadata/atomic persistence to `HostSegmentStorage` and browser OPFS cache
 * indexing/hydration to `OpfsSegmentIndex`.
 *
 * Priority hierarchy: EXPORTING (renderImmediate / active export) > IDLE_CACHING (strictly 1 slot).
 * Foreground interactive preview yields locally inside the browser tab via frame-boundary pause/resume.
 */
export class LocalRenderSegmentStore implements PictureRenderSegmentStore {
  readonly #options: LocalPictureRenderOptions;
  readonly #warmWorker: LocalWarmRenderWorker;
  readonly #ownsWarmWorker: boolean;
  readonly #diskCacheQuota: LocalDiskCacheQuotaManager;
  readonly #ownsDiskCacheQuota: boolean;
  readonly #diskStorage: HostSegmentStorage;
  readonly #opfsIndex: OpfsSegmentIndex;

  readonly #queued = new Map<string, QueuedSegmentEntry>();
  #active: QueuedSegmentEntry | undefined;
  #pumpLoop: Promise<void> | undefined;
  readonly #topologyListeners = new Set<() => void>();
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
    this.#ownsDiskCacheQuota = options.diskCacheQuota === undefined;
    this.#diskCacheQuota = options.diskCacheQuota ?? new LocalDiskCacheQuotaManager({
      renderSegments: {
        directory: options.directory,
        maxBytes: options.maxBytes ?? DEFAULT_RENDER_SEGMENTS_MAX_BYTES,
      },
    });
    this.#diskStorage = new HostSegmentStorage(options.directory, this.#diskCacheQuota);
    this.#options = { ...options };
    this.#ownsWarmWorker = options.warmWorker === undefined;
    this.#warmWorker = options.warmWorker ?? new LocalWarmRenderWorker({
      ...this.#options,
      ...(options.chromePath === undefined ? {} : { chromePath: options.chromePath }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.workerIdleTimeoutMs === undefined ? {} : { workerIdleTimeoutMs: options.workerIdleTimeoutMs }),
      ...(options.onGpuObserved === undefined ? {} : { onGpuObserved: options.onGpuObserved }),
    });
    this.#opfsIndex = new OpfsSegmentIndex({
      isBrowserConnected: browserId => this.#warmWorker.backend.isBrowserConnected?.(browserId) === true,
      persistOpfsMeta: (input) => {
        this.#warmWorker.backend.writeOpfsMeta?.(input);
      },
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
      this.#emitBrowserLoss(this.#opfsIndex.pruneDisconnected());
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

  subscribeTopology(listener: () => void): () => void {
    this.#topologyListeners.add(listener);
    return () => { this.#topologyListeners.delete(listener); };
  }

  /** Forget segments a remote browser removed to stay within its storage budget. */
  evictBrowserSegments(browserId: string, opfsKeys: readonly string[]): void {
    this.#emitBrowserLoss(this.#opfsIndex.evict(browserId, opfsKeys));
  }

  browsersStoring(scope: string, signature: string): readonly string[] {
    return this.#opfsIndex.browsersStoring(scope, signature);
  }

  /** One browser's copies are gone. Another browser may still hold its own. */
  #emitBrowserLoss(lost: readonly { readonly scope: string; readonly signature: string }[]): void {
    for (const { scope, signature } of lost) {
      const artifact = this.#opfsIndex.lookupAlive(scope, signature);
      this.#emit(artifact === undefined ? { scope, signature, status: "dirty" } : { scope, signature, status: "clean", artifact });
    }
  }

  /** Restore the segments a remote browser still stores after it reconnects. */
  hydrateBrowserSegments(browserId: string, segments: readonly OpfsSegmentMetaWire[]): number {
    if (this.#closed) return 0;
    const hydratedArtifacts = this.#opfsIndex.hydrateBrowserSegments(browserId, segments);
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
      const satisfiedPrimary = this.#opfsIndex.allJobSlicesCached(queued.job);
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
        const satisfiedPrimary = this.#opfsIndex.allJobSlicesCached(active.job);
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

  #entryKey(scope: string, signature: string): string {
    return this.#opfsIndex.entryKey(scope, signature);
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
    // Prerendering serves an open Studio. It never starts a browser of its own.
    return !this.#closed
      && this.#warmWorker.backend.hasConnectedBrowser?.() !== false
      && this.#gpuGate.canRunBackground(this.#activeClientId());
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
      || this.#opfsIndex.has(job.scope, signature);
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

  async lookup(
    scope: string,
    signature: string,
    reader?: { readonly browserId?: string },
  ): Promise<PictureRenderSegmentArtifact | undefined> {
    if (this.#closed) return undefined;
    const disk = await this.#diskStorage.lookup(scope, signature);
    if (disk !== undefined) return disk;
    if (reader !== undefined && reader.browserId === undefined) return undefined;
    return this.#opfsIndex.lookupAlive(scope, signature, reader?.browserId);
  }

  #scopeEpoch(scope: string): number {
    return this.#scopeEpochs.get(scope) ?? 0;
  }

  pinArtifact(artifact: PictureRenderSegmentArtifact): () => void {
    return this.#diskStorage.pinArtifact(artifact);
  }

  async copyFromBrowser(artifact: PictureRenderSegmentArtifact, destination: string, signal?: AbortSignal): Promise<boolean> {
    const { uploadOpfsToFile } = this.#warmWorker.backend;
    const { stageRegistry } = this.#options;
    if (artifact.location.kind !== "client-opfs" || uploadOpfsToFile === undefined || stageRegistry === undefined) return false;
    const { browserId, opfsKey } = artifact.location;
    try {
      await uploadOpfsToFile({
        browserId, opfsKey, destinationPath: destination, stageRegistry, ...(signal === undefined ? {} : { signal }),
      });
      return true;
    } catch (error) {
      if (signal?.aborted) throw error;
      this.evictBrowserSegments(browserId, [opfsKey]);
      return false;
    }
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

  /** Every slice of a job, if all are readable where `route` needs them. */
  async #lookupAllSlices(
    job: Pick<PictureRenderSegmentJob, "scope" | "signature" | "slices">,
    route: RenderRoute,
  ): Promise<readonly PictureRenderSegmentArtifact[] | undefined> {
    const artifacts: PictureRenderSegmentArtifact[] = [];
    for (const signature of job.slices?.map(slice => slice.signature) ?? [job.signature]) {
      const hit = await this.lookup(job.scope, signature, route.kind === "browser" ? { browserId: route.browserId } : {});
      if (hit === undefined) return undefined;
      artifacts.push(hit);
    }
    return artifacts;
  }

  #clientProfile(clientId?: string): RenderClientProfile | undefined {
    const { backend } = this.#warmWorker;
    return clientId === undefined ? backend.clientProfile() : backend.clientProfileFor?.(clientId);
  }

  async renderImmediate(
    job: Omit<PictureRenderSegmentJob, "priority" | "order">,
    options: PictureRenderImmediateOptions = {},
  ): Promise<readonly PictureRenderSegmentArtifact[]> {
    if (this.#closed) {
      throw new DOMException("Render segment store is closed.", "AbortError");
    }
    const { signal, onProgress, onRendered } = options;
    signal?.throwIfAborted();
    const fullJob: PictureRenderSegmentJob = { ...job, priority: "playhead", order: 0 };
    const controller = new AbortController();
    const runSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
    const releaseExport = this.#gpuGate.beginExport(
      "Preempted by immediate delivery segment render.",
      this.#clientProfile(options.clientId)?.clientId,
    );

    try {
      return await this.#warmWorker.serialize(async () => {
        runSignal.throwIfAborted();
        const client = this.#clientProfile(options.clientId);
        if (client === undefined) throw new NoRenderClientError();
        const cached = options.replace === true ? undefined : await this.#lookupAllSlices(job, resolveRenderRoute(client));
        if (cached !== undefined) return cached;
        const render = () => this.#executeSegment(fullJob, client, runSignal, {
          ...(onProgress === undefined ? {} : { onProgress }),
          ...(onRendered === undefined ? {} : { onRendered }),
        });
        // A stalled or crashed worker was already discarded, so one more try runs in a fresh one.
        const artifacts = await render().catch(async (error: unknown) => {
          if (runSignal.aborted || isAbortError(error) || isWebCodecsUnavailableError(error)) throw error;
          return await render();
        });
        this.#publishRenderedArtifacts(job.scope, artifacts);
        return artifacts;
      });
    } finally {
      releaseExport();
    }
  }

  async invalidate(scope: string, signature: string): Promise<void> {
    const opfs = this.#opfsIndex.lookupAlive(scope, signature);
    if (opfs?.location.kind === "client-opfs") {
      this.#warmWorker.backend.deleteOpfs?.({ browserId: opfs.location.browserId, opfsKey: opfs.location.opfsKey });
      this.#opfsIndex.delete(scope, signature, opfs.location.browserId);
    }
    await this.#diskStorage.remove(scope, signature);
    this.#emit({ scope, signature, status: "dirty" });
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
    this.#opfsIndex.clearScope(scope);
    this.cancelScope(scope);
    this.#warmWorker.backend.deleteOpfs?.({ scopePrefix: sanitizeSegmentKey(scope) });
    await this.#diskStorage.clearScope(scope);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribePreempt();
    this.#unsubscribeIdle();
    this.#unsubscribeTopology?.();
    this.#unsubscribeQuotaEvict();
    this.#opfsIndex.clear();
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
          const artifacts = await this.#warmWorker.serialize(async () => {
            entry.controller.signal.throwIfAborted();
            if (!this.#canRunBackground()) {
              entry.preempted = true;
              throw new DOMException("Preempted before segment start.", "AbortError");
            }
            const client = this.#clientProfile();
            if (client === undefined) throw new NoRenderClientError();
            const existing = await this.#lookupAllSlices(entry.job, resolveRenderRoute(client));
            if (existing !== undefined) return existing;
            this.#emitJobStatus(entry.job, "rendering", undefined, entry.publishedSignatures);
            return await this.#executeSegment(entry.job, client, entry.controller.signal, {
              pacing: "background",
              onSliceClean: (artifact) => {
                entry.publishedSignatures.add(artifact.signature);
                this.#publishRenderedArtifacts(entry.job.scope, [artifact]);
              },
            });
          });
          this.#settleSegmentSuccess(entry, artifacts.find(({ signature }) => signature === entry.job.signature) ?? artifacts[0]!);
          const unpublished = artifacts.filter(artifact => !entry.publishedSignatures.has(artifact.signature));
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
    client: RenderClientProfile,
    signal: AbortSignal,
    options: SegmentRenderOptions,
  ): Promise<readonly PictureRenderSegmentArtifact[]> {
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
      const { worker, stage } = await this.#warmWorker.prepareInsideLock(program, runSignal, client.clientId);
      runSignal.throwIfAborted();
      resetWatchdog();

      await this.#diskStorage.ensureScopeDir(job.scope);
      const watchdogOptions = {
        ...options,
        onProgress: (completedFrames: number) => {
          resetWatchdog();
          options.onProgress?.(completedFrames);
        },
        onSliceClean: (artifact: PictureRenderSegmentArtifact) => {
          resetWatchdog();
          options.onSliceClean?.(artifact);
        },
      };
      return await this.#renderClosedGopMp4(job, program, worker, stage, resolveRenderRoute(client), runSignal, watchdogOptions);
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
    program: Awaited<ReturnType<PictureRenderSegmentJob["compileProgram"]>>,
    worker: PictureFrameCaptureWorker,
    stage: WarmLiveStage,
    route: RenderRoute,
    signal: AbortSignal,
    options: SegmentRenderOptions,
  ): Promise<readonly PictureRenderSegmentArtifact[]> {
    const ffmpegPath = this.#options.ffmpegPath ?? "ffmpeg";
    const pacing = options.pacing === undefined ? {} : { pacing: options.pacing };
    const reportRendered = (frames: number, detail: Omit<PictureVideoExecutionDetail, "frames" | "gpuBackend" | "gpuBackendReason" | "gpuRenderer" | "hardwareGpu">) => {
      const gpu = worker.gpuInfo;
      options.onRendered?.({
        ...detail,
        frames,
        ...(gpu === undefined ? {} : {
          ...(gpu.backend === undefined ? {} : { gpuBackend: gpu.backend }),
          ...(gpu.backendReason === undefined ? {} : { gpuBackendReason: gpu.backendReason }),
          gpuRenderer: gpu.renderer,
          hardwareGpu: gpu.hardwareAccelerated,
        }),
      });
    };
    const { width, height } = program.canvas;
    const fps = program.frameRate.numerator / program.frameRate.denominator;
    const slices: readonly PictureRenderSegmentSlice[] = job.slices !== undefined && job.slices.length > 0
      ? [...job.slices].sort((a, b) => a.startFrame - b.startFrame)
      : [{ signature: job.signature, startFrame: job.startFrame ?? 0, frameCount: job.frameCount }];

    const artifacts: PictureRenderSegmentArtifact[] = [];
    let completedFramesPrefix = 0;
    /** The previous slice's file is written while the browser already renders the next one. */
    let finishing: Promise<void> = Promise.resolve();

    const startScopeEpoch = this.#scopeEpoch(job.scope);
    for (const [index, slice] of slices.entries()) {
      signal.throwIfAborted();
      if (this.#closed || this.#scopeEpoch(job.scope) !== startScopeEpoch) {
        throw new DOMException("Render segment scope cleared during encoding.", "AbortError");
      }
      const gopFrames = computeClosedGopFrames(program.frameRate, slice.frameCount);
      const following = slices[index + 1];
      const nextFrame = following === undefined ? {} : { nextFrame: following.startFrame };

      const targetBitrate = job.bitrate ?? computeH264TargetBitrate(job.quality, width, height, fps);
      const colorSpace: "srgb" | "linear-srgb" = program.document.compositor.workingSpace?.colorSpace === "linear-srgb" ? "linear-srgb" : "srgb";
      if (route.kind === "browser") {
        const opfsKey = this.#opfsIndex.segmentOpfsKey(job.scope, slice.signature);
        const summary = await encodeWebCodecsH264Chunk({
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
          target: { kind: "browser", opfsKey },
          onProgress: (progress) => {
            options.onProgress?.(completedFramesPrefix + progress.completedFrames);
          },
          ...pacing,
          ...nextFrame,
          signal,
        });
        signal.throwIfAborted();
        if (this.#closed || this.#scopeEpoch(job.scope) !== startScopeEpoch) {
          this.#warmWorker.backend.deleteOpfs?.({ browserId: route.browserId, opfsKey });
          throw new DOMException("Render segment scope cleared before OPFS commit.", "AbortError");
        }
        const artifact = this.#opfsIndex.commit({
          scope: job.scope,
          signature: slice.signature,
          opfsKey,
          browserId: route.browserId,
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
        reportRendered(slice.frameCount, encodedDetail(summary));
        artifacts.push(artifact);
        options.onSliceClean?.(artifact);
        completedFramesPrefix += slice.frameCount;
        continue;
      }

      const paths = this.#diskStorage.createTempPaths(job.scope, slice.signature);
      const encodeWithRawRgbaFallback = async (encoder: PictureVideoEncoder, hardwareEncoder: boolean, fallbackReason: string) => {
        const { detail } = await runRawRgbaExportChunk({
          worker,
          request: {
            program,
            picture: { alpha: "opaque", matte: program.canvas.background },
            quality: job.quality,
            range: { startFrame: slice.startFrame, endFrameExclusive: slice.startFrame + slice.frameCount },
          },
          staged: stage,
          destination: paths.tmpMedia,
          format: "mp4",
          encoder,
          hardwareEncoder,
          gopFrames,
          faststart: true,
          options: {
            ffmpegPath,
            onProgress: (progress) => {
              options.onProgress?.(completedFramesPrefix + progress.completedFrames);
            },
          },
          fallbackReason,
          signal,
        });
        reportRendered(slice.frameCount, detail);
      };

      let usedEncoder: PictureVideoEncoder = "webcodecs";
      let usedCodec: string | undefined;
      let usedColorimetry: PictureOutputColorimetry | undefined;
      let usedHardwareEncoder = true;
      let bareStream = false;
      try {
        try {
          const summary = await encodeWebCodecsH264Chunk({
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
            target: { kind: "file", h264Path: paths.tmpH264 },
            onProgress: (progress) => {
              options.onProgress?.(completedFramesPrefix + progress.completedFrames);
            },
            ...pacing,
            ...nextFrame,
            signal,
          });
          usedEncoder = "webcodecs";
          usedCodec = summary.codec;
          usedColorimetry = summary.colorimetry;
          usedHardwareEncoder = summary.hardwareEncoder;
          bareStream = true;
          reportRendered(slice.frameCount, encodedDetail(summary));
        } catch (error) {
          if (
            signal.aborted
            || isAbortError(error)
            || isFatalGpuRenderError(error)
            || !activeBackendSupportsRawRgba(this.#warmWorker.backend)
          ) {
            throw error;
          }
          const reason = error instanceof Error ? error.message : String(error);
          const probed = await probeLocalVideoEncoder(ffmpegPath);
          usedEncoder = probed.encoder;
          usedHardwareEncoder = probed.hardware;
          try {
            await encodeWithRawRgbaFallback(probed.encoder, probed.hardware, reason);
          } catch (fallbackError) {
            if (signal.aborted || isAbortError(fallbackError) || isFatalGpuRenderError(fallbackError) || probed.encoder === "libx264") throw fallbackError;
            await unlink(paths.tmpMedia).catch(() => undefined);
            usedEncoder = "libx264";
            usedHardwareEncoder = false;
            await encodeWithRawRgbaFallback("libx264", false, reason);
          }
        }

        const commit = async (): Promise<void> => {
          if (bareStream) {
            await remuxAnnexBToMp4({
              h264Path: paths.tmpH264, destination: paths.tmpMedia, frameRate: program.frameRate, ffmpegPath,
              ...(usedColorimetry === undefined ? {} : { colorimetry: usedColorimetry }),
            });
          }
          const artifact = await this.#diskStorage.commitTempSegment({
            scope: job.scope,
            signature: slice.signature,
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
            fileName: paths.fileName,
            finalPath: paths.finalPath,
            metaPath: paths.metaPath,
            tmpMedia: paths.tmpMedia,
            tmpMeta: paths.tmpMeta,
            assertScopeCurrent: () => {
              if (this.#closed || this.#scopeEpoch(job.scope) !== startScopeEpoch) {
                throw new DOMException("Render segment scope cleared before disk commit.", "AbortError");
              }
            },
          });
          artifacts.push(artifact);
          options.onSliceClean?.(artifact);
        };
        await finishing;
        finishing = commit().catch(async (error: unknown) => {
          await this.#diskStorage.cleanupTempFiles(paths.tmpMedia, paths.tmpMeta);
          throw error;
        }).finally(() => rm(paths.tmpH264, { force: true }).catch(() => undefined));
        // Reported where the next slice or the end of the job waits for it.
        finishing.catch(() => undefined);
        completedFramesPrefix += slice.frameCount;
      } catch (error) {
        await finishing.catch(() => undefined);
        await this.#diskStorage.cleanupTempFiles(paths.tmpMedia, paths.tmpMeta);
        await rm(paths.tmpH264, { force: true }).catch(() => undefined);
        throw error;
      }
    }

    await finishing;
    return artifacts;
  }
}
