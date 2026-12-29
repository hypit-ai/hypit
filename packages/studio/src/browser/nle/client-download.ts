import {
  Mp4Muxer,
  parseAdtsStream,
  readOpfsFileBytes,
  type PictureRuntimeConfig,
  type PictureWorkerExportResult,
} from "@hypit/picture-program";
import type { PictureClientDownloadPlan, PictureClientDownloadSegment } from "@hypit/picture-program/video";
import { createPictureWorkerRpcClient } from "../picture-worker-rpc.js";
import { fetchPictureRuntimeConfig } from "../shared/render-diagnostics.js";

export type LocalSaveWritableLike = {
  write(data: Uint8Array | { readonly type: "write"; readonly position: number; readonly data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
};

export type LocalSaveFileHandleLike = {
  readonly name?: string;
  createWritable(): Promise<LocalSaveWritableLike>;
};

type WindowWithSavePicker = Window & {
  showSaveFilePicker?(options: {
    readonly suggestedName?: string;
    readonly types?: readonly { readonly description?: string; readonly accept: Readonly<Record<string, readonly string[]>> }[];
  }): Promise<LocalSaveFileHandleLike>;
};

export type ClientDownloadProgress = {
  readonly phase: "prepare" | "visual" | "mux";
  readonly completedFrames: number;
  readonly totalFrames: number;
};

export type ClientDownloadResult = {
  readonly bytesWritten: number;
  readonly totalFrames: number;
  readonly savedViaPicker: boolean;
  readonly cachedOpfsFrames: number;
  readonly passthroughFrames: number;
  readonly gpuFrames: number;
};

/**
 * Prompt the user for a local MP4 save target synchronously inside a click gesture.
 * Returns `null` when File System Access API is unsupported (caller falls back to Blob download),
 * and rethrows `AbortError` when the user explicitly cancels the save dialog.
 */
export async function pickLocalMp4FileHandle(suggestedName: string): Promise<LocalSaveFileHandleLike | null> {
  const win = typeof window !== "undefined" ? (window as WindowWithSavePicker) : undefined;
  if (typeof win?.showSaveFilePicker !== "function") return null;
  return await win.showSaveFilePicker({
    suggestedName,
    types: [{ description: "MP4 Video", accept: { "video/mp4": [".mp4"] } }],
  });
}

type LocalWorkerSlot = {
  call<T>(kind: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
  dispose(): void;
};

function spawnLocalPictureWorker(
  workerUrl: string,
  state: unknown,
  baseUrl: string,
  selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[],
  runtimeConfig: Partial<PictureRuntimeConfig>,
  signal?: AbortSignal,
): Promise<LocalWorkerSlot> {
  const rpc = createPictureWorkerRpcClient({
    workerUrl,
    label: "Local download worker",
    onError() {
      rpc.dispose("Local download worker crashed.", true);
    },
  });
  const call = <T>(kind: string, payload: Record<string, unknown>, callSignal?: AbortSignal): Promise<T> =>
    rpc.call<T>(kind, payload, { signal: callSignal });
  const dispose = () => rpc.dispose("Local download worker disposed.");

  return (async (): Promise<LocalWorkerSlot> => {
    try {
      await call("init", {
        state,
        baseUrl,
        mode: "headless",
        ...(runtimeConfig.preferredBackend !== undefined ? { preferredBackend: runtimeConfig.preferredBackend } : {}),
        ...(runtimeConfig.hostGpuDriverInfo !== undefined ? { hostGpuDriverInfo: runtimeConfig.hostGpuDriverInfo } : {}),
      }, signal);
      await call("ensureGpuReady", {}, signal);
      if (selection.length > 0) {
        await call("prepare", { selection }, signal);
      }
      return { call, dispose };
    } catch (error) {
      dispose();
      throw error;
    }
  })();
}

function triggerBlobDownload(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
    type: "video/mp4",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Execute a Host-planned browser local MP4 download with ZERO video bytes uploaded to Host:
 * - Reads `client-opfs` green-bar segments directly from local OPFS (0ms, 0 network);
 * - Fetches `host-mp4` (passthrough / host-cached) segments and lightweight Host AAC audio (~1 MB/min);
 * - Renders uncached `gpu-render` gaps sequentially on one local `Dedicated Web Worker` into inline BT.709 MP4s;
 * - Splices all video segments + AAC audio into one compliant BT.709 MP4 streamed straight to
 *   `FileSystemWritableFileStream` (or Blob fallback).
 */
export async function executeClientLocalDownload(input: {
  readonly plan: PictureClientDownloadPlan;
  readonly fileHandle?: LocalSaveFileHandleLike | null;
  readonly filename: string;
  readonly onProgress?: (progress: ClientDownloadProgress) => void;
  readonly signal?: AbortSignal;
}): Promise<ClientDownloadResult> {
  const { plan, fileHandle, filename, onProgress, signal } = input;
  signal?.throwIfAborted();

  let completedFrames = 0;
  const reportVisual = (deltaFrames: number) => {
    completedFrames = Math.min(plan.totalFrames, completedFrames + deltaFrames);
    onProgress?.({ phase: "visual", completedFrames, totalFrames: plan.totalFrames });
  };

  onProgress?.({ phase: "prepare", completedFrames: 0, totalFrames: plan.totalFrames });

  // Fetch Host-rendered ADTS AAC stream in parallel with video rendering (~1 MB/min).
  const audioPromise: Promise<Uint8Array | undefined> = plan.audioUrl === undefined
    ? Promise.resolve(undefined)
    : (async () => {
        const res = await fetch(new URL(plan.audioUrl!, window.location.origin).href, {
          cache: "no-store",
          ...(signal === undefined ? {} : { signal }),
        });
        if (!res.ok) throw new Error(`Failed to fetch audio stream (${res.status}).`);
        return new Uint8Array(await res.arrayBuffer());
      })();

  // Lazily spawn a single local Dedicated Web Worker only when GPU rendering is required.
  let loadedStatePromise: Promise<{
    readonly baseUrl: string;
    readonly workerUrl: string;
    readonly state: unknown;
    readonly runtimeConfig: Partial<PictureRuntimeConfig>;
  }> | undefined;
  const ensureStageLoaded = () => {
    if (plan.stagePath === undefined) {
      throw new Error("Client download plan requires GPU rendering but has no mounted RenderStage.");
    }
    loadedStatePromise ??= (async () => {
      const baseUrl = new URL(plan.stagePath!, window.location.origin).href;
      const workerUrl = new URL("__hypit_runtime/picture-worker.js", baseUrl).href;
      const stateUrl = new URL("__hypit_runtime/state.json", baseUrl).href;
      const configUrl = new URL("__hypit_runtime/runtime-config.json", baseUrl).href;
      const [res, runtimeConfig] = await Promise.all([
        fetch(stateUrl, {
          cache: "no-store",
          ...(signal === undefined ? {} : { signal }),
        }),
        fetchPictureRuntimeConfig(configUrl, signal),
      ]);
      if (!res.ok) throw new Error(`Failed to fetch staged programme state (${res.status}).`);
      return { baseUrl, workerUrl, state: await res.json(), runtimeConfig };
    })();
    return loadedStatePromise;
  };

  let workerSlot: LocalWorkerSlot | undefined;
  const allWorkerSelections = plan.segments
    .filter(seg => seg.kind === "gpu-render")
    .map(seg => ({ startFrame: seg.startFrame, endFrameExclusive: seg.endFrameExclusive }));

  const ensureWorker = async (): Promise<LocalWorkerSlot> => {
    if (workerSlot !== undefined) return workerSlot;
    const { baseUrl, workerUrl, state, runtimeConfig } = await ensureStageLoaded();
    workerSlot = await spawnLocalPictureWorker(
      workerUrl,
      state,
      baseUrl,
      allWorkerSelections,
      runtimeConfig,
      signal,
    );
    return workerSlot;
  };

  type ResolvedMp4Chunk = {
    readonly bytes: Uint8Array;
    readonly colorimetry?: import("@hypit/picture-program").PictureOutputColorimetry;
  };

  const renderSpanOnWorker = async (
    slot: LocalWorkerSlot,
    startFrame: number,
    endFrameExclusive: number,
  ): Promise<ResolvedMp4Chunk> => {
    const res = await slot.call<PictureWorkerExportResult>(
      "exportVisualRange",
      {
        request: {
          sink: "encoded-h264",
          startFrame,
          endFrameExclusive,
          width: plan.width,
          height: plan.height,
          frameRate: plan.frameRate,
          bitrate: plan.bitrate,
          gopFrames: plan.gopFrames,
          destination: { kind: "inline" },
        },
      },
      signal,
    );
    if (res.inlineMp4 === undefined || res.inlineMp4.byteLength === 0) {
      throw new Error("Local download worker returned an empty MP4 segment.");
    }
    reportVisual(endFrameExclusive - startFrame);
    return {
      bytes: new Uint8Array(res.inlineMp4),
      ...(res.colorimetry === undefined ? {} : { colorimetry: res.colorimetry }),
    };
  };

  const resolveSegmentMp4Chunks = async (seg: PictureClientDownloadSegment): Promise<readonly ResolvedMp4Chunk[]> => {
    signal?.throwIfAborted();
    if (seg.kind === "client-opfs") {
      const bytes = await readOpfsFileBytes(seg.opfsKey);
      if (bytes !== null && bytes.byteLength > 0) {
        reportVisual(seg.endFrameExclusive - seg.startFrame);
        return [{ bytes }];
      }
      // OPFS entry evicted locally -> transparently fall back to local GPU render if stage is mounted.
      if (plan.stagePath !== undefined) {
        const slot = await ensureWorker();
        await slot.call("prepare", { selection: [{ startFrame: seg.startFrame, endFrameExclusive: seg.endFrameExclusive }] }, signal);
        return [await renderSpanOnWorker(slot, seg.startFrame, seg.endFrameExclusive)];
      }
      throw new Error(`Local OPFS cache segment ${seg.opfsKey} is no longer available.`);
    }

    if (seg.kind === "host-mp4") {
      const res = await fetch(new URL(seg.url, window.location.origin).href, {
        cache: "no-store",
        ...(signal === undefined ? {} : { signal }),
      });
      if (!res.ok) throw new Error(`Failed to fetch prepared MP4 segment (${res.status}).`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      reportVisual(seg.endFrameExclusive - seg.startFrame);
      return [{ bytes }];
    }

    // `gpu-render`: sequential single-worker render on the shared local Dedicated Web Worker.
    const slot = await ensureWorker();
    return [await renderSpanOnWorker(slot, seg.startFrame, seg.endFrameExclusive)];
  };

  let writable: LocalSaveWritableLike | undefined;
  let bytesWritten = 0;
  try {
    // Overlap the first video segment's decode/GPU work with Host AAC audio fetch instead of
    // blocking GPU video rendering behind `audioPromise`.
    const firstSegPromise: Promise<readonly ResolvedMp4Chunk[]> | undefined = plan.segments.length > 0
      ? resolveSegmentMp4Chunks(plan.segments[0]!)
      : undefined;
    // Attach no-op rejection handler while awaiting `audioPromise` so an early audio failure does
    // not emit an unhandled rejection if `firstSegPromise` also rejects concurrently.
    firstSegPromise?.catch(() => undefined);

    const adtsBytes = await audioPromise;
    signal?.throwIfAborted();
    const parsedAudio = adtsBytes !== undefined && adtsBytes.byteLength > 0
      ? parseAdtsStream(adtsBytes)
      : undefined;

    if (fileHandle !== undefined && fileHandle !== null) {
      writable = await fileHandle.createWritable();
    }

    const muxer = new Mp4Muxer({
      video: {
        width: plan.width,
        height: plan.height,
        frameRate: plan.frameRate,
        ...(plan.colorimetry === undefined ? {} : { colorimetry: plan.colorimetry }),
      },
      ...(parsedAudio === undefined || parsedAudio.frames.length === 0
        ? {}
        : {
            audio: {
              sampleRate: parsedAudio.sampleRate,
              channels: parsedAudio.channels,
              audioSpecificConfig: parsedAudio.audioSpecificConfig,
            },
          }),
      layout: writable !== undefined ? "streaming" : "faststart",
      ...(writable === undefined
        ? {}
        : {
            sink: {
              async write(chunk) {
                await writable!.write(chunk);
                bytesWritten += chunk.byteLength;
              },
              async patch(position, chunk) {
                await writable!.write({ type: "write", position, data: chunk });
              },
              async close() {
                await writable!.close();
              },
            },
          }),
    });

    for (let segIdx = 0; segIdx < plan.segments.length; segIdx += 1) {
      const seg = plan.segments[segIdx]!;
      const mp4Buffers = segIdx === 0 && firstSegPromise !== undefined
        ? await firstSegPromise
        : await resolveSegmentMp4Chunks(seg);
      for (const mp4 of mp4Buffers) {
        await muxer.spliceMp4VideoTrack(mp4.bytes, undefined, mp4.colorimetry ?? plan.colorimetry);
      }
    }

    onProgress?.({ phase: "mux", completedFrames: plan.totalFrames, totalFrames: plan.totalFrames });

    if (parsedAudio !== undefined) {
      for (const frame of parsedAudio.frames) {
        await muxer.addAacAudioFrame(frame);
      }
    }

    const finalBuffer = await muxer.finalize();
    if (finalBuffer !== undefined) {
      bytesWritten = finalBuffer.byteLength;
      triggerBlobDownload(finalBuffer, filename);
    }

    return {
      bytesWritten,
      totalFrames: plan.totalFrames,
      savedViaPicker: writable !== undefined,
      cachedOpfsFrames: plan.cachedOpfsFrames,
      passthroughFrames: plan.passthroughFrames,
      gpuFrames: plan.gpuFrames,
    };
  } catch (error) {
    if (writable !== undefined) {
      await writable.abort?.().catch(() => undefined);
    }
    throw error;
  } finally {
    workerSlot?.dispose();
  }
}
