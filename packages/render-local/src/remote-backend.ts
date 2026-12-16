import { randomUUID } from "node:crypto";
import {
  RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
  type OpfsSegmentMetaWire,
  type PictureFrameRequest,
  type PictureFrameSpan,
  type PictureProgramUpdate,
  type PictureRasterRequest,
  type RemoteRenderClientProfileWire,
  type RemoteWorkerGpuInfoWire,
  type RenderWorkerBytesWire,
  type RenderWorkerClientMessage,
  type RenderWorkerHostMessage,
} from "@hypit/picture-program";
import type { PictureRenderSegmentCaptureReceipt } from "@hypit/picture-program/video";
import type { GpuRendererInfo, RenderClientProfile } from "./hardware.js";
import type { RenderClientGpuGate } from "./hardware-gate.js";
import type { RenderStageRegistry } from "./server.js";
import {
  NO_RENDER_CLIENT_CONNECTED_CODE,
  NoRenderClientError,
  RemoteRawRgbaDisallowedError,
  resolveRawRgbaPictureBackend,
  type PictureFrameCaptureWorker,
  type LocalPictureRenderOptions,
  type PictureWorkerBackend,
  type PictureWorkerBackendAvailability,
  type StagedPictureProgram,
  type WorkerStillExportRequest,
  type WorkerStillExportResult,
  type WorkerVisualExportRequest,
  type WorkerVisualExportResult,
} from "./types.js";

/** Structural WebSocket connection contract matching `@hypit/application/node` `JsonWebSocketConnection`. */
export type RenderWorkerSocket = {
  readonly isOpen: boolean;
  send(value: unknown): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: () => void): () => void;
  close(code?: number): void;
};

type PendingRpc = {
  readonly workerId: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly cleanup?: () => void;
};

type ConnectedRemoteClient = {
  readonly connectionId: string;
  readonly socket: RenderWorkerSocket;
  readonly connectedAt: number;
  profile: RenderClientProfile;
  gpuInfo: GpuRendererInfo | undefined;
  lastActivityAt: number;
  readonly activeWorkers: Set<string>;
  readonly pending: Map<string, PendingRpc>;
  readonly foregroundLeases: Set<string>;
  readonly pingTimer: ReturnType<typeof setInterval>;
};

const HANDSHAKE_TIMEOUT_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_STALE_MS = 45_000;
const WORKER_OPEN_TIMEOUT_MS = 30_000;
const CANCEL_SETTLE_TIMEOUT_MS = 5_000;

function extractStagePath(stageUrl: string): string {
  const parsed = new URL(stageUrl);
  if (!parsed.pathname.startsWith("/__render-stage/")) {
    throw new Error(
      `RemoteBrowserBackend requires RenderStageRegistry to be mounted on ApplicationHost (got ${stageUrl}).`,
    );
  }
  return parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
}

function toStageRelativeUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (!parsed.pathname.startsWith("/__render-stage/")) {
    throw new Error(`RemoteBrowserBackend upload target must be a same-origin /__render-stage/ path (got ${rawUrl}).`);
  }
  return `${parsed.pathname}${parsed.search}`;
}

function parseRemoteProfile(
  raw: RemoteRenderClientProfileWire,
  locality: "loopback" | "remote" = "remote",
): RenderClientProfile {
  const clientId = typeof raw.clientId === "string" && raw.clientId.trim().length > 0
    ? raw.clientId.trim()
    : `remote_${randomUUID().slice(0, 12)}`;
  return {
    clientId,
    locality,
    ...(typeof raw.platform === "string" ? { platform: raw.platform } : {}),
    ...(typeof raw.arch === "string" ? { arch: raw.arch } : {}),
    ...(typeof raw.gpuVendor === "string" ? { gpuVendor: raw.gpuVendor } : {}),
    ...(typeof raw.gpuRenderer === "string" ? { gpuRenderer: raw.gpuRenderer } : {}),
    ...(typeof raw.hardwareGpu === "boolean" ? { hardwareGpu: raw.hardwareGpu } : {}),
    ...(typeof raw.hardwareConcurrency === "number" && Number.isFinite(raw.hardwareConcurrency) && raw.hardwareConcurrency > 0
      ? { hardwareConcurrency: Math.floor(raw.hardwareConcurrency) } : {}),
    ...(typeof raw.deviceMemoryGiB === "number" && Number.isFinite(raw.deviceMemoryGiB) && raw.deviceMemoryGiB > 0
      ? { deviceMemoryGiB: raw.deviceMemoryGiB } : {}),
    ...(Array.isArray(raw.supportedVideoEncoders)
      ? { supportedVideoEncoders: raw.supportedVideoEncoders.filter((v): v is string => typeof v === "string") } : {}),
    ...(typeof raw.opfsAvailable === "boolean" ? { opfsAvailable: raw.opfsAvailable } : {}),
  };
}

function isBytesWire(value: unknown): value is RenderWorkerBytesWire {
  return value !== null
    && typeof value === "object"
    && (value as { __hypitKind?: unknown }).__hypitKind === "bytes-base64"
    && typeof (value as { base64?: unknown }).base64 === "string";
}

function hydrateRemoteError(msg: {
  readonly message: string;
  readonly name?: string;
  readonly code?: string;
}): Error {
  const err = msg.name === "AbortError"
    ? new DOMException(msg.message || "Remote render worker request aborted.", "AbortError")
    : new Error(msg.message || "Remote render worker request failed.");
  if (msg.name !== undefined && msg.name.length > 0 && err.name !== msg.name) {
    try { (err as { name: string }).name = msg.name; } catch { /* ignore readonly name */ }
  }
  if (msg.code !== undefined && msg.code.length > 0) {
    (err as { code?: string }).code = msg.code;
  }
  return err;
}

export type RemoteBrowserBridgeOptions = {
  readonly gpuGate?: RenderClientGpuGate;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
  /**
   * When true (local Host / Desktop mode), direct loopback WebSocket connections without
   * `X-Forwarded-For` are classified as `locality: "loopback"` so startup Host GPU memory
   * budget probing (`gpuMemoryBudgetMiB`) applies to the local Studio browser/Electron tab.
   * Keep false on cloud / `disableLocalBrowser` hosts so clients stay strictly `"remote"`.
   */
  readonly allowLoopbackClients?: boolean;
};

/**
 * Host-side browser Render Worker bridge (`/api/render-worker`).
 * Implements both `PictureWorkerBackend` and `NodeApplicationRenderWorkerAdapter`.
 *
 * Control plane travels over JSON WebSocket RPC (`worker.open`/`call`/`cancel`/`close`), while
 * media reads and compressed H.264/PNG/JPG uploads travel strictly over same-origin
 * `/__render-stage/:stageId/*` HTTP endpoints (zero random ports, zero uncompressed `raw-rgba`).
 */
export class RemoteBrowserBridge implements PictureWorkerBackend {
  readonly id = "hypit.picture.browser-remote";
  get locality(): "loopback" | "remote" {
    return this.#selectClient()?.profile.locality ?? "remote";
  }

  resolveRawRgbaBackend(): PictureWorkerBackend | undefined {
    return undefined;
  }

  readonly #gpuGate: RenderClientGpuGate | undefined;
  readonly #onGpuObserved: ((info: GpuRendererInfo) => void) | undefined;
  readonly #allowLoopbackClients: boolean;
  #onSegmentCaptureDone: ((clientId: string, receipt: PictureRenderSegmentCaptureReceipt) => void) | undefined;
  #onOpfsInventory: ((clientId: string, segments: readonly OpfsSegmentMetaWire[]) => void) | undefined;
  readonly #clients = new Map<string, ConnectedRemoteClient>();
  readonly #topologyListeners = new Set<() => void>();
  #closed = false;

  constructor(options: RemoteBrowserBridgeOptions = {}) {
    this.#gpuGate = options.gpuGate;
    this.#onGpuObserved = options.onGpuObserved;
    this.#allowLoopbackClients = options.allowLoopbackClients === true;
  }

  setSegmentCaptureHandler(
    handler: ((clientId: string, receipt: PictureRenderSegmentCaptureReceipt) => void) | undefined,
  ): void {
    this.#onSegmentCaptureDone = handler;
  }

  setOpfsInventoryHandler(
    handler: ((clientId: string, segments: readonly OpfsSegmentMetaWire[]) => void) | undefined,
  ): void {
    this.#onOpfsInventory = handler;
  }

  hasConnectedClient(): boolean {
    return this.#selectClient() !== undefined;
  }

  connectedClients(): readonly RenderClientProfile[] {
    return [...this.#clients.values()]
      .filter(client => client.socket.isOpen)
      .map(client => client.profile);
  }

  isClientConnected(clientId: string): boolean {
    for (const client of this.#clients.values()) {
      if (client.socket.isOpen && client.profile.clientId === clientId) return true;
    }
    return false;
  }

  #findClientById(clientId: string): ConnectedRemoteClient | undefined {
    for (const client of this.#clients.values()) {
      if (client.socket.isOpen && client.profile.clientId === clientId) return client;
    }
    return undefined;
  }

  deleteOpfs(input: {
    readonly clientId?: string;
    readonly opfsKey?: string;
    readonly scopePrefix?: string;
  }): void {
    const msg: RenderWorkerHostMessage = {
      type: "opfs.delete",
      ...(input.opfsKey === undefined ? {} : { opfsKey: input.opfsKey }),
      ...(input.scopePrefix === undefined ? {} : { scopePrefix: input.scopePrefix }),
    };
    for (const client of this.#clients.values()) {
      if (!client.socket.isOpen) continue;
      if (input.clientId !== undefined && client.profile.clientId !== input.clientId) continue;
      client.socket.send(msg);
    }
  }

  writeOpfsMeta(input: {
    readonly clientId: string;
    readonly opfsKey: string;
    readonly meta: OpfsSegmentMetaWire;
  }): void {
    const client = this.#findClientById(input.clientId);
    if (client === undefined) return;
    const msg: RenderWorkerHostMessage = {
      type: "opfs.meta",
      opfsKey: input.opfsKey,
      meta: input.meta,
    };
    client.socket.send(msg);
  }

  async uploadOpfsToFile(input: {
    readonly clientId: string;
    readonly opfsKey: string;
    readonly destinationPath: string;
    readonly stageRegistry: RenderStageRegistry;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly bytesWritten: number }> {
    input.signal?.throwIfAborted();
    const client = this.#findClientById(input.clientId);
    if (client === undefined) {
      throw new Error(`Remote render client ${input.clientId} is not connected.`);
    }
    const sink = input.stageRegistry.mountUploadSink({ kind: "file", path: input.destinationPath });
    const uploadUrl = toStageRelativeUrl(sink.uploadUrl);
    const requestId = randomUUID();
    try {
      const result = await new Promise<{ readonly bytesWritten: number }>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          client.pending.delete(requestId);
          cleanup();
          reject(new Error(`Timed out uploading OPFS cache entry ${input.opfsKey} from client ${input.clientId}.`));
        }, 60_000);
        timer.unref();
        const onAbort = () => {
          if (settled) return;
          settled = true;
          client.pending.delete(requestId);
          cleanup();
          reject(input.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        const cleanup = () => {
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", onAbort);
        };
        input.signal?.addEventListener("abort", onAbort, { once: true });
        client.pending.set(requestId, {
          workerId: "__opfs__",
          resolve: (value) => {
            if (settled) return;
            settled = true;
            const bytes = value !== null && typeof value === "object"
              && typeof (value as { bytesWritten?: unknown }).bytesWritten === "number"
              ? (value as { bytesWritten: number }).bytesWritten
              : 0;
            resolve({ bytesWritten: bytes });
          },
          reject: (error) => {
            if (settled) return;
            settled = true;
            reject(error);
          },
          cleanup,
        });
        const uploadMsg: RenderWorkerHostMessage = {
          type: "opfs.upload",
          requestId,
          opfsKey: input.opfsKey,
          uploadUrl,
        };
        client.socket.send(uploadMsg);
      });
      await sink.close();
      return result;
    } catch (error) {
      sink.abort();
      throw error;
    }
  }

  onTopologyChanged(listener: () => void): () => void {
    this.#topologyListeners.add(listener);
    return () => { this.#topologyListeners.delete(listener); };
  }

  #notifyTopologyChanged(): void {
    for (const listener of [...this.#topologyListeners]) {
      try { listener(); } catch { /* ignore listener errors */ }
    }
  }

  /** Handle an incoming upgraded WebSocket connection on `/api/render-worker`. */
  handleConnection(
    socket: RenderWorkerSocket,
    _url: URL,
    context?: { readonly isLoopback?: boolean },
  ): void {
    if (this.#closed || !socket.isOpen) {
      socket.close(1001);
      return;
    }
    const connectionLocality: "loopback" | "remote" =
      this.#allowLoopbackClients && context?.isLoopback === true ? "loopback" : "remote";
    let client: ConnectedRemoteClient | undefined;
    const handshakeTimer = setTimeout(() => {
      if (client === undefined && socket.isOpen) {
        socket.close(1008);
      }
    }, HANDSHAKE_TIMEOUT_MS);
    handshakeTimer.unref();

    const detachClient = (reason: string) => {
      clearTimeout(handshakeTimer);
      if (client === undefined) return;
      const target = client;
      client = undefined;
      clearInterval(target.pingTimer);
      if (this.#clients.get(target.connectionId) === target) {
        this.#clients.delete(target.connectionId);
      }
      for (const leaseId of target.foregroundLeases) {
        this.#gpuGate?.releaseForegroundLease(leaseId);
      }
      target.foregroundLeases.clear();
      const disconnectError = new Error(reason);
      for (const entry of target.pending.values()) {
        entry.cleanup?.();
        entry.reject(disconnectError);
      }
      target.pending.clear();
      target.activeWorkers.clear();
      this.#notifyTopologyChanged();
    };

    socket.onClose(() => {
      detachClient("Remote render client disconnected.");
    });

    socket.onMessage((raw) => {
      if (this.#closed || raw === null || typeof raw !== "object") return;
      const msg = raw as Partial<RenderWorkerClientMessage>;
      if (client === undefined) {
        if (
          msg.type !== "hello"
          || msg.protocolVersion !== RENDER_WORKER_BRIDGE_PROTOCOL_VERSION
          || msg.profile === undefined
          || typeof msg.profile !== "object"
        ) {
          socket.close(1008);
          return;
        }
        clearTimeout(handshakeTimer);
        const profile = parseRemoteProfile(msg.profile, connectionLocality);
        // Replace any stale connection sharing the same clientId.
        for (const existing of [...this.#clients.values()]) {
          if (existing.profile.clientId === profile.clientId) {
            existing.socket.close(1000);
          }
        }
        const connectionId = randomUUID();
        const now = Date.now();
        const gpuInfo: GpuRendererInfo | undefined = profile.gpuRenderer !== undefined
          ? {
              vendor: profile.gpuVendor ?? "",
              renderer: profile.gpuRenderer,
              hardwareAccelerated: profile.hardwareGpu ?? true,
            }
          : undefined;
        const pingTimer = setInterval(() => {
          if (client === undefined || !socket.isOpen) return;
          if (Date.now() - client.lastActivityAt > HEARTBEAT_STALE_MS) {
            socket.close(1001);
            return;
          }
          const ping: RenderWorkerHostMessage = { type: "ping", timestamp: Date.now() };
          socket.send(ping);
        }, HEARTBEAT_INTERVAL_MS);
        pingTimer.unref();

        client = {
          connectionId,
          socket,
          connectedAt: now,
          profile,
          gpuInfo,
          lastActivityAt: now,
          activeWorkers: new Set(),
          pending: new Map(),
          foregroundLeases: new Set(),
          pingTimer,
        };
        this.#clients.set(connectionId, client);
        if (gpuInfo !== undefined) this.#onGpuObserved?.(gpuInfo);
        const welcome: RenderWorkerHostMessage = {
          type: "welcome",
          protocolVersion: RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
          clientId: profile.clientId,
        };
        socket.send(welcome);
        this.#notifyTopologyChanged();
        return;
      }

      client.lastActivityAt = Date.now();
      switch (msg.type) {
        case "pong":
          return;
        case "segment.capture-done": {
          if (
            typeof msg.ticketId === "string"
            && msg.ticketId.length > 0
            && typeof msg.bytesWritten === "number"
            && Number.isFinite(msg.bytesWritten)
            && msg.bytesWritten > 0
            && typeof msg.codec === "string"
            && msg.codec.length > 0
          ) {
            this.#onSegmentCaptureDone?.(client.profile.clientId, {
              ticketId: msg.ticketId,
              bytesWritten: msg.bytesWritten,
              codec: msg.codec,
              hardwareEncoder: Boolean(msg.hardwareEncoder),
              ...(msg.colorimetry === undefined ? {} : { colorimetry: msg.colorimetry }),
            });
          }
          return;
        }
        case "foreground": {
          if (typeof msg.leaseId === "string" && msg.leaseId.length > 0) {
            const scopedLease = `remote:${client.profile.clientId}:${msg.leaseId}`;
            if ("release" in msg && msg.release === true) {
              client.foregroundLeases.delete(scopedLease);
              this.#gpuGate?.releaseForegroundLease(scopedLease);
            } else if ("busy" in msg && typeof msg.busy === "boolean") {
              const cooldownMs = typeof msg.cooldownMs === "number" && Number.isFinite(msg.cooldownMs)
                ? Math.max(0, Math.min(30_000, Math.floor(msg.cooldownMs)))
                : undefined;
              const pressure = msg.pressure === "sustained" ? "sustained" : "interactive";
              if (!msg.busy && cooldownMs === 0) {
                client.foregroundLeases.delete(scopedLease);
                this.#gpuGate?.releaseForegroundLease(scopedLease);
              } else {
                client.foregroundLeases.add(scopedLease);
                this.#gpuGate?.setForegroundBusy(
                  scopedLease,
                  msg.busy,
                  cooldownMs,
                  pressure,
                  client.profile.clientId,
                );
              }
            }
          }
          return;
        }
        case "worker.opened": {
          if (typeof msg.requestId !== "string" || typeof msg.workerId !== "string") return;
          const pending = client.pending.get(msg.requestId);
          if (pending === undefined) return;
          client.pending.delete(msg.requestId);
          pending.cleanup?.();
          if (msg.gpuInfo !== undefined && typeof msg.gpuInfo.renderer === "string") {
            const info: GpuRendererInfo = {
              vendor: msg.gpuInfo.vendor ?? "",
              renderer: msg.gpuInfo.renderer,
              hardwareAccelerated: Boolean(msg.gpuInfo.hardwareAccelerated),
            };
            client.gpuInfo = info;
            client.profile = {
              ...client.profile,
              gpuVendor: info.vendor,
              gpuRenderer: info.renderer,
              hardwareGpu: info.hardwareAccelerated,
            };
            this.#onGpuObserved?.(info);
          }
          pending.resolve(msg.gpuInfo);
          return;
        }
        case "worker.result": {
          if (typeof msg.requestId !== "string") return;
          const pending = client.pending.get(msg.requestId);
          if (pending === undefined) return;
          client.pending.delete(msg.requestId);
          pending.cleanup?.();
          pending.resolve(msg.value);
          return;
        }
        case "worker.error": {
          if (typeof msg.requestId !== "string") return;
          const pending = client.pending.get(msg.requestId);
          if (pending === undefined) return;
          client.pending.delete(msg.requestId);
          pending.cleanup?.();
          pending.reject(hydrateRemoteError({
            message: typeof msg.message === "string" ? msg.message : "Remote worker error.",
            ...(typeof msg.name === "string" ? { name: msg.name } : {}),
            ...(typeof msg.code === "string" ? { code: msg.code } : {}),
          }));
          return;
        }
        case "worker.closed": {
          if (typeof msg.workerId !== "string") return;
          client.activeWorkers.delete(msg.workerId);
          const closedMessage = typeof msg.reason === "string" && msg.reason.length > 0
            ? msg.reason
            : "Remote render worker closed unexpectedly.";
          const closedErr = typeof msg.code === "string" && msg.code.length > 0
            ? hydrateRemoteError({ message: closedMessage, code: msg.code })
            : new Error(closedMessage);
          for (const [reqId, entry] of [...client.pending.entries()]) {
            if (entry.workerId === msg.workerId) {
              client.pending.delete(reqId);
              entry.cleanup?.();
              entry.reject(closedErr);
            }
          }
          return;
        }
        case "opfs.result": {
          if (typeof msg.requestId !== "string") return;
          const pending = client.pending.get(msg.requestId);
          if (pending === undefined) return;
          client.pending.delete(msg.requestId);
          pending.cleanup?.();
          pending.resolve(msg.value);
          return;
        }
        case "opfs.error": {
          if (typeof msg.requestId !== "string") return;
          const pending = client.pending.get(msg.requestId);
          if (pending === undefined) return;
          client.pending.delete(msg.requestId);
          pending.cleanup?.();
          pending.reject(hydrateRemoteError({
            message: typeof msg.message === "string" ? msg.message : "Remote OPFS request failed.",
            ...(typeof msg.code === "string" ? { code: msg.code } : {}),
          }));
          return;
        }
        case "opfs.inventory": {
          if (!Array.isArray(msg.segments)) return;
          const valid: OpfsSegmentMetaWire[] = [];
          for (const item of msg.segments) {
            if (item === null || typeof item !== "object") continue;
            const seg = item as Partial<OpfsSegmentMetaWire>;
            if (
              typeof seg.scope === "string" && seg.scope.length > 0
              && typeof seg.signature === "string" && seg.signature.length > 0
              && typeof seg.opfsKey === "string" && seg.opfsKey.length > 0
              && typeof seg.width === "number" && Number.isFinite(seg.width) && seg.width > 0
              && typeof seg.height === "number" && Number.isFinite(seg.height) && seg.height > 0
              && typeof seg.frameCount === "number" && Number.isFinite(seg.frameCount) && seg.frameCount > 0
              && typeof seg.bitrate === "number" && Number.isFinite(seg.bitrate) && seg.bitrate > 0
              && typeof seg.bytesWritten === "number" && Number.isFinite(seg.bytesWritten) && seg.bytesWritten > 0
              && (seg.quality === "draft" || seg.quality === "standard" || seg.quality === "high")
              && (seg.colorSpace === "srgb" || seg.colorSpace === "linear-srgb")
              && seg.frameRate !== undefined && typeof seg.frameRate === "object"
              && typeof seg.frameRate.numerator === "number" && Number.isFinite(seg.frameRate.numerator) && seg.frameRate.numerator > 0
              && typeof seg.frameRate.denominator === "number" && Number.isFinite(seg.frameRate.denominator) && seg.frameRate.denominator > 0
            ) {
              valid.push({
                scope: seg.scope,
                signature: seg.signature,
                opfsKey: seg.opfsKey,
                width: Math.floor(seg.width),
                height: Math.floor(seg.height),
                frameCount: Math.floor(seg.frameCount),
                frameRate: {
                  numerator: seg.frameRate.numerator,
                  denominator: seg.frameRate.denominator,
                },
                quality: seg.quality,
                bitrate: Math.floor(seg.bitrate),
                colorSpace: seg.colorSpace,
                bytesWritten: Math.floor(seg.bytesWritten),
                ...(typeof seg.codec === "string" && seg.codec.length > 0 ? { codec: seg.codec } : {}),
                ...(seg.colorimetry === undefined ? {} : { colorimetry: seg.colorimetry }),
                hardwareEncoder: Boolean(seg.hardwareEncoder),
              });
            }
          }
          if (valid.length > 0) {
            this.#onOpfsInventory?.(client.profile.clientId, valid);
          }
          return;
        }
        default:
          return;
      }
    });
  }

  #selectClient(): ConnectedRemoteClient | undefined {
    let best: ConnectedRemoteClient | undefined;
    for (const candidate of this.#clients.values()) {
      if (!candidate.socket.isOpen) continue;
      if (best === undefined) {
        best = candidate;
        continue;
      }
      const candIdle = this.#gpuGate?.canRunBackground(candidate.profile.clientId) !== false ? 1 : 0;
      const bestIdle = this.#gpuGate?.canRunBackground(best.profile.clientId) !== false ? 1 : 0;
      if (candIdle !== bestIdle) {
        if (candIdle > bestIdle) best = candidate;
        continue;
      }
      const candHw = candidate.profile.hardwareGpu !== false ? 1 : 0;
      const bestHw = best.profile.hardwareGpu !== false ? 1 : 0;
      if (candHw !== bestHw) {
        if (candHw > bestHw) best = candidate;
        continue;
      }
      if (candidate.activeWorkers.size !== best.activeWorkers.size) {
        if (candidate.activeWorkers.size < best.activeWorkers.size) best = candidate;
        continue;
      }
      if (candidate.connectedAt > best.connectedAt) {
        best = candidate;
      }
    }
    return best;
  }

  async observeAvailability(): Promise<PictureWorkerBackendAvailability> {
    if (this.#closed || this.#selectClient() === undefined) {
      return {
        available: false,
        code: NO_RENDER_CLIENT_CONNECTED_CODE,
        diagnostic: new NoRenderClientError().message,
      };
    }
    return { available: true };
  }

  clientProfile(): RenderClientProfile | undefined {
    return this.#selectClient()?.profile;
  }

  async createWorker(
    request: PictureRasterRequest | PictureFrameRequest,
    staged: StagedPictureProgram,
    options: LocalPictureRenderOptions,
  ): Promise<PictureFrameCaptureWorker> {
    options.signal?.throwIfAborted();
    const client = this.#selectClient();
    if (client === undefined) {
      throw new NoRenderClientError();
    }
    const selection: readonly PictureFrameSpan[] = "frames" in request
      ? request.frames.map((frame) => ({ startFrame: frame, endFrameExclusive: frame + 1 }))
      : [request.range ?? { startFrame: 0, endFrameExclusive: request.program.frameCount }];
    return await this.#openWorkerOnClient(client, {
      url: staged.url,
      width: request.program.canvas.width,
      height: request.program.canvas.height,
      selection,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  async #openWorkerOnClient(
    client: ConnectedRemoteClient,
    input: {
      readonly url: string;
      readonly width: number;
      readonly height: number;
      readonly selection: readonly PictureFrameSpan[];
      readonly signal?: AbortSignal;
    },
  ): Promise<PictureFrameCaptureWorker> {
    input.signal?.throwIfAborted();
    if (!client.socket.isOpen) {
      throw new Error("Remote render client disconnected.");
    }
    const stagePath = extractStagePath(input.url);
    const workerId = randomUUID();
    const openRequestId = randomUUID();
    client.activeWorkers.add(workerId);

    const openedGpuInfo = await new Promise<RemoteWorkerGpuInfoWire | undefined>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        client.pending.delete(openRequestId);
        client.activeWorkers.delete(workerId);
        if (client.socket.isOpen) {
          const closeMsg: RenderWorkerHostMessage = { type: "worker.close", workerId };
          client.socket.send(closeMsg);
        }
        reject(new Error("Timed out waiting for remote browser Dedicated Web Worker to initialize."));
      }, WORKER_OPEN_TIMEOUT_MS);
      timer.unref();

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.pending.delete(openRequestId);
        client.activeWorkers.delete(workerId);
        if (client.socket.isOpen) {
          const closeMsg: RenderWorkerHostMessage = { type: "worker.close", workerId };
          client.socket.send(closeMsg);
        }
        reject(input.signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };

      const cleanup = () => {
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
      };

      input.signal?.addEventListener("abort", onAbort, { once: true });
      client.pending.set(openRequestId, {
        workerId,
        resolve: (value) => {
          if (settled) return;
          settled = true;
          resolve(value as RemoteWorkerGpuInfoWire | undefined);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          client.activeWorkers.delete(workerId);
          reject(err);
        },
        cleanup,
      });

      const openMsg: RenderWorkerHostMessage = {
        type: "worker.open",
        requestId: openRequestId,
        workerId,
        stagePath,
        width: input.width,
        height: input.height,
        selection: input.selection,
      };
      client.socket.send(openMsg);
    });

    const resolvedGpuInfo: GpuRendererInfo | undefined = openedGpuInfo !== undefined
      ? {
          vendor: openedGpuInfo.vendor,
          renderer: openedGpuInfo.renderer,
          hardwareAccelerated: openedGpuInfo.hardwareAccelerated,
        }
      : client.gpuInfo;

    let workerClosed = false;
    const closeWorker = async (): Promise<void> => {
      if (workerClosed) return;
      workerClosed = true;
      client.activeWorkers.delete(workerId);
      if (client.socket.isOpen) {
        const msg: RenderWorkerHostMessage = { type: "worker.close", workerId };
        client.socket.send(msg);
      }
      const closeErr = new DOMException("Remote render worker closed.", "AbortError");
      for (const [reqId, entry] of [...client.pending.entries()]) {
        if (entry.workerId === workerId) {
          client.pending.delete(reqId);
          entry.cleanup?.();
          entry.reject(closeErr);
        }
      }
    };

    const callWorker = <T>(
      kind: "update" | "captureFrame" | "exportVisualRange" | "exportStills",
      payload: Record<string, unknown>,
      callSignal?: AbortSignal,
    ): Promise<T> => {
      if (workerClosed || !client.socket.isOpen) {
        return Promise.reject(new Error("Remote render worker is closed."));
      }
      callSignal?.throwIfAborted();
      const requestId = randomUUID();
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        let cancelTimer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = () => {
          if (cancelTimer !== undefined) {
            clearTimeout(cancelTimer);
            cancelTimer = undefined;
          }
          callSignal?.removeEventListener("abort", onAbort);
        };

        const onAbort = () => {
          if (settled) return;
          if (client.socket.isOpen) {
            const cancelMsg: RenderWorkerHostMessage = { type: "worker.cancel", workerId, requestId };
            client.socket.send(cancelMsg);
          }
          cancelTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            client.pending.delete(requestId);
            cleanup();
            reject(callSignal?.reason ?? new DOMException("Aborted", "AbortError"));
          }, CANCEL_SETTLE_TIMEOUT_MS);
          cancelTimer.unref();
        };

        callSignal?.addEventListener("abort", onAbort, { once: true });
        client.pending.set(requestId, {
          workerId,
          resolve: (value) => {
            if (settled) return;
            settled = true;
            resolve(value as T);
          },
          reject: (error) => {
            if (settled) return;
            settled = true;
            reject(error);
          },
          cleanup,
        });

        const callMsg: RenderWorkerHostMessage = {
          type: "worker.call",
          requestId,
          workerId,
          kind,
          payload,
        };
        client.socket.send(callMsg);
      });
    };

    const onOpenSignalAbort = () => { void closeWorker(); };
    input.signal?.addEventListener("abort", onOpenSignalAbort, { once: true });

    return {
      update: async (update: PictureProgramUpdate): Promise<void> => {
        await callWorker("update", { update });
      },
      capture: async (frame: number, transparent: boolean, callSignal?: AbortSignal): Promise<Uint8Array> => {
        const result = await callWorker<unknown>(
          "captureFrame",
          { frame, transparent, format: "png", quality: 0.92 },
          callSignal,
        );
        if (isBytesWire(result)) {
          return Buffer.from(result.base64, "base64");
        }
        if (typeof result === "string" && result.length > 0) {
          return Buffer.from(result, "base64");
        }
        throw new Error("Remote render worker returned invalid capture frame payload.");
      },
      exportVisualRange: async (
        exportReq: WorkerVisualExportRequest,
        callSignal?: AbortSignal,
      ): Promise<WorkerVisualExportResult> => {
        if (exportReq.sink === "raw-rgba") {
          throw new RemoteRawRgbaDisallowedError(
            "REMOTE_RAW_RGBA_DISALLOWED: Raw RGBA streaming over remote browser bridge is disabled.",
          );
        }
        const rewritten: WorkerVisualExportRequest = {
          ...exportReq,
          ...(exportReq.uploadChunkUrl === undefined ? {} : { uploadChunkUrl: toStageRelativeUrl(exportReq.uploadChunkUrl) }),
          ...(exportReq.progressUrl === undefined ? {} : { progressUrl: toStageRelativeUrl(exportReq.progressUrl) }),
        };
        return await callWorker<WorkerVisualExportResult>(
          "exportVisualRange",
          { request: rewritten },
          callSignal,
        );
      },
      exportStills: async (
        stillReq: WorkerStillExportRequest,
        callSignal?: AbortSignal,
      ): Promise<WorkerStillExportResult> => {
        const rewritten: WorkerStillExportRequest = {
          ...stillReq,
          uploadStillUrl: toStageRelativeUrl(stillReq.uploadStillUrl),
          ...(stillReq.progressUrl === undefined ? {} : { progressUrl: toStageRelativeUrl(stillReq.progressUrl) }),
        };
        return await callWorker<WorkerStillExportResult>(
          "exportStills",
          { request: rewritten },
          callSignal,
        );
      },
      openSibling: async (siblingInput) => {
        return await this.#openWorkerOnClient(client, siblingInput);
      },
      ...(resolvedGpuInfo === undefined ? {} : { gpuInfo: resolvedGpuInfo }),
      close: async () => {
        input.signal?.removeEventListener("abort", onOpenSignalAbort);
        await closeWorker();
      },
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const client of [...this.#clients.values()]) {
      clearInterval(client.pingTimer);
      client.socket.close(1001);
    }
    this.#clients.clear();
    this.#topologyListeners.clear();
  }
}

export function createRemoteBrowserBridge(options: RemoteBrowserBridgeOptions = {}): RemoteBrowserBridge {
  return new RemoteBrowserBridge(options);
}

/**
 * Dynamic routing `PictureWorkerBackend` selecting between online remote browsers
 * (`RemoteBrowserBridge`) and an optional local loopback headless Chromium fallback.
 *
 * - Local CLI / Desktop default: prefers an online remote browser when available,
 *   seamlessly falling back to local `--remote-debugging-pipe` Chromium when offline.
 * - Cloud / headless host (`local === undefined`): routes exclusively to remote clients,
 *   reporting structured `NO_RENDER_CLIENT_CONNECTED` when no browser is attached.
 */
export function createRoutingPictureBackend(options: {
  readonly remote: RemoteBrowserBridge;
  readonly local?: PictureWorkerBackend;
  readonly preferRemote?: boolean;
}): PictureWorkerBackend {
  const preferRemote = options.preferRemote !== false;

  const active = (): PictureWorkerBackend | undefined => {
    if (preferRemote && options.remote.hasConnectedClient()) return options.remote;
    if (options.local !== undefined) return options.local;
    if (options.remote.hasConnectedClient()) return options.remote;
    return undefined;
  };

  return {
    get id(): string {
      return active()?.id ?? "hypit.picture.none";
    },
    get locality(): "loopback" | "remote" {
      return active()?.locality ?? (options.local === undefined ? "remote" : options.local.locality);
    },
    resolveRawRgbaBackend(): PictureWorkerBackend | undefined {
      return resolveRawRgbaPictureBackend(options.local);
    },
    async observeAvailability(): Promise<PictureWorkerBackendAvailability> {
      const target = active();
      if (target === undefined) {
        return {
          available: false,
          code: NO_RENDER_CLIENT_CONNECTED_CODE,
          diagnostic: new NoRenderClientError().message,
        };
      }
      return await target.observeAvailability();
    },
    clientProfile(): RenderClientProfile | undefined {
      return active()?.clientProfile();
    },
    async createWorker(request, staged, renderOptions): Promise<PictureFrameCaptureWorker> {
      const target = active();
      if (target === undefined) {
        throw new NoRenderClientError();
      }
      return await target.createWorker(request, staged, renderOptions);
    },
    isClientConnected(clientId: string): boolean {
      if (options.remote.isClientConnected(clientId)) return true;
      return options.local?.isClientConnected?.(clientId) ?? false;
    },
    async uploadOpfsToFile(input) {
      return await options.remote.uploadOpfsToFile(input);
    },
    deleteOpfs(input) {
      options.remote.deleteOpfs(input);
    },
    writeOpfsMeta(input) {
      options.remote.writeOpfsMeta(input);
    },
    onTopologyChanged(listener: () => void): () => void {
      const unsubRemote = options.remote.onTopologyChanged(listener);
      const unsubLocal = options.local?.onTopologyChanged?.(listener);
      return () => {
        unsubRemote();
        unsubLocal?.();
      };
    },
    async close(): Promise<void> {
      await Promise.allSettled([
        options.remote.close(),
        options.local?.close?.(),
      ]);
    },
  };
}
