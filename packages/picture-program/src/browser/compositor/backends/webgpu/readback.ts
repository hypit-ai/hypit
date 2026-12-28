import { wgslPackBufferComputeSource } from "../../../../builtin-shaders.js";
import {
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_SHADER_STAGE,
  type GpuBuffer,
  type GpuDevice,
  type GpuTexture,
} from "../../../webgpu-types.js";
import type {
  BackendRuntimeDeps,
  BackendTextureView,
  PackedReadbackParams,
} from "../../backend-contract.js";
import type { TextureLedgerHandle } from "../../gpu-ledger.js";
import {
  copyStridedRgbaToImageData,
  packInternalPackUniforms,
} from "../../quad-geometry.js";
import type { CompositorSurface } from "../../types.js";
import { unwrapTexture, unwrapView, type WebGpuResources } from "./resources.js";

/**
 * WebGPU readback hardware primitive controller:
 * - Sink B double-buffered RGBA8/RGBA16 compute pack (`cs_pack_buffer`) + `MAP_READ` staging slots.
 * - Software / Linux fallback 2D OffscreenCanvas readback presentation primitives.
 * - Pooled `MAP_READ` RGBA8 readback primitive for `canvas-leaf` CPU handoff.
 */

type ReadbackSlot = {
  buf: GpuBuffer | null;
  byteLength: number;
  packedBytes: number;
  mapPromise: Promise<void> | null;
  ledger: TextureLedgerHandle | null;
};

export type WebGpuReadbackController = {
  startPackedReadback(slotIndex: 0 | 1, srcView: BackendTextureView, params: PackedReadbackParams): void;
  readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  discardPackedSlot(slotIndex: 0 | 1): void;
  presentSurfaceViaCpuReadback(
    surf: CompositorSurface,
    width: number,
    height: number,
    unpremultiply: boolean,
    signal?: AbortSignal,
  ): Promise<void>;
  presentExternalViaCpuReadback(source: CanvasImageSource | VideoFrame, pixelW: number, pixelH: number): void;
  readSurfaceRgba8(surface: CompositorSurface, dst: Uint8ClampedArray, signal?: AbortSignal): Promise<void>;
  getOutputCanvas(): OffscreenCanvas;
  isCpuReadbackOutput(): boolean;
  dispose(): void;
};

export function createWebGpuReadbackController(deps: {
  readonly device: GpuDevice;
  readonly canvas: OffscreenCanvas;
  readonly requiresCpuReadbackPresentation: boolean;
  readonly runtime: BackendRuntimeDeps;
  readonly resources: WebGpuResources;
  readonly assertAlive: (stage: string) => void;
}): WebGpuReadbackController {
  const { device, canvas, requiresCpuReadbackPresentation, runtime, resources, assertAlive } = deps;
  const { textureLedger } = resources;

  const bglPackBuffer = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.COMPUTE, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
    ],
  });
  const packBufferModule = device.createShaderModule({ label: "cs_pack_buffer", code: wgslPackBufferComputeSource });
  const packBufferPipe = device.createComputePipeline({
    label: "cs_pack_buffer",
    layout: device.createPipelineLayout({ bindGroupLayouts: [bglPackBuffer] }),
    compute: { module: packBufferModule, entryPoint: "cs_pack_buffer" },
  });
  const packBufferUniformBuf = new ArrayBuffer(48);
  const packBufferF32 = new Float32Array(packBufferUniformBuf);
  const packBufferU32 = new Uint32Array(packBufferUniformBuf);

  let packStorageBuf: GpuBuffer | null = null;
  let packStorageBytes = 0;
  let packStorageLedger: TextureLedgerHandle | null = null;
  const readbackSlots: [ReadbackSlot, ReadbackSlot] = [
    { buf: null, byteLength: 0, packedBytes: 0, mapPromise: null, ledger: null },
    { buf: null, byteLength: 0, packedBytes: 0, mapPromise: null, ledger: null },
  ];

  function ensurePackStorageBuffer(byteLength: number): GpuBuffer {
    if (packStorageBuf && packStorageBytes >= byteLength) {
      packStorageLedger?.touch();
      textureLedger.pinForFrame(packStorageLedger);
      return packStorageBuf;
    }
    if (packStorageBuf) {
      packStorageLedger?.remove();
      packStorageLedger = null;
      try { packStorageBuf.destroy(); } catch {}
    }
    const tracked = resources.allocTrackedBuffer({
      size: byteLength,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
      evict: () => {
        if (packStorageBuf === tracked.buf) {
          packStorageBuf = null;
          packStorageBytes = 0;
          packStorageLedger = null;
          try { tracked.buf.destroy(); } catch {}
        }
      },
    });
    packStorageBuf = tracked.buf;
    packStorageBytes = tracked.bytes;
    packStorageLedger = tracked.ledger;
    textureLedger.pinForFrame(tracked.ledger);
    return packStorageBuf;
  }

  function detachAndDestroySlotBuffer(slot: ReadbackSlot): void {
    const stale = slot.buf;
    slot.ledger?.remove();
    slot.ledger = null;
    slot.buf = null;
    slot.byteLength = 0;
    slot.mapPromise = null;
    if (stale) {
      try { stale.destroy(); } catch {}
    }
  }

  function discardPackedSlot(slotIndex: 0 | 1): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) return;
    if (slot.mapPromise !== null || (slot.buf !== null && slot.buf.mapState !== undefined && slot.buf.mapState !== "unmapped")) {
      detachAndDestroySlotBuffer(slot);
    }
  }

  function startPackedReadback(slotIndex: 0 | 1, srcView: BackendTextureView, params: PackedReadbackParams): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error("Invalid readback slot " + slotIndex);
    if (slot.mapPromise !== null || (slot.buf !== null && slot.buf.mapState !== undefined && slot.buf.mapState !== "unmapped")) {
      detachAndDestroySlotBuffer(slot);
    }
    const { width, height, bgRgba, alphaMode, encodeSrgb, displayTransform, bitDepth, ditherStep } = params;
    const bytesPerPixel = bitDepth === 16 ? 8 : 4;
    const packedBytes = width * height * bytesPerPixel;
    const storageBuf = ensurePackStorageBuffer(packedBytes);
    if (!slot.buf || slot.byteLength < packedBytes) {
      if (slot.buf) detachAndDestroySlotBuffer(slot);
      const tracked = resources.allocTrackedBuffer({
        size: packedBytes,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
        pinned: true,
        evict: () => {
          if (slot.buf === tracked.buf && slot.mapPromise === null) {
            slot.buf = null;
            slot.byteLength = 0;
            slot.ledger = null;
            try { tracked.buf.destroy(); } catch {}
          }
        },
      });
      slot.buf = tracked.buf;
      slot.byteLength = tracked.bytes;
      slot.ledger = tracked.ledger;
    } else {
      slot.ledger?.setPinned(true);
      slot.ledger?.touch();
    }
    textureLedger.pinForFrame(slot.ledger);
    slot.packedBytes = packedBytes;

    packInternalPackUniforms(packBufferF32, bgRgba, alphaMode, encodeSrgb, displayTransform, ditherStep);
    packBufferU32[8] = width >>> 0;
    packBufferU32[9] = height >>> 0;
    packBufferU32[10] = bitDepth >>> 0;
    packBufferU32[11] = 0;

    const uBinding = resources.writeUniformBytes(new Uint8Array(packBufferUniformBuf));
    const bg = device.createBindGroup({
      layout: bglPackBuffer,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: unwrapView(srcView) },
        { binding: 2, resource: { buffer: storageBuf, offset: 0, size: packedBytes } },
      ],
    });
    resources.flushPendingClear(srcView);
    resources.flushAllPendingClears();
    const enc = resources.ensureEncoder();
    const cpass = enc.beginComputePass({ label: "cs_pack_buffer" });
    cpass.setPipeline(packBufferPipe);
    cpass.setBindGroup(0, bg);
    cpass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(height / 16), 1);
    cpass.end();
    enc.copyBufferToBuffer(storageBuf, 0, slot.buf, 0, packedBytes);
    resources.flush();
    const p = slot.buf.mapAsync(GPU_MAP_MODE.READ, 0, packedBytes);
    p.catch(() => {});
    slot.mapPromise = p;
    assertAlive("startPackedReadback");
  }

  async function readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number> {
    const slot = readbackSlots[slotIndex];
    if (!slot || !slot.buf || !slot.mapPromise) throw new Error("Readback slot " + slotIndex + " has no pending readback.");
    const p = slot.mapPromise;
    const packedBytes = slot.packedBytes;
    if (dst.byteLength < packedBytes) throw new Error("Readback destination buffer too small.");
    try {
      await runtime.waitForAbortable(p, signal);
    } catch (err) {
      detachAndDestroySlotBuffer(slot);
      throw err;
    }
    slot.mapPromise = null;
    assertAlive("readPackedSlot");
    const mapped = new Uint8Array(slot.buf.getMappedRange(0, packedBytes));
    try {
      dst.set(mapped);
      return packedBytes;
    } finally {
      slot.buf.unmap();
      slot.ledger?.setPinned(false);
    }
  }

  let readbackCanvas: OffscreenCanvas | null = null;
  let readbackCtx: OffscreenCanvasRenderingContext2D | null = null;
  let readbackImageData: ImageData | null = null;
  let readbackBuffer: GpuBuffer | null = null;
  let readbackBufferSize = 0;
  let readbackBufferLedger: TextureLedgerHandle | null = null;

  function ensureReadbackCanvas(w: number, h: number): OffscreenCanvas {
    if (!readbackCanvas) {
      readbackCanvas = new OffscreenCanvas(w, h);
      readbackCtx = readbackCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (readbackCanvas.width !== w || readbackCanvas.height !== h) {
      readbackCanvas.width = w;
      readbackCanvas.height = h;
      readbackImageData = null;
    }
    if (!readbackImageData) {
      readbackImageData = readbackCtx!.createImageData(w, h);
    }
    return readbackCanvas;
  }

  async function copyTextureToRgba8(
    tex: GpuTexture,
    w: number,
    h: number,
    dst: Uint8ClampedArray,
    unpremultiply: boolean,
    stageLabel: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const bytesPerRow = (w * 4 + 255) & ~255;
    const needed = bytesPerRow * h;
    if (!readbackBuffer || readbackBufferSize < needed || readbackBuffer.mapState !== "unmapped") {
      if (readbackBuffer) {
        readbackBufferLedger?.remove();
        readbackBufferLedger = null;
        try { readbackBuffer.destroy(); } catch {}
      }
      const tracked = resources.allocTrackedBuffer({
        size: needed,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
        pinned: true,
        evict: () => {
          if (readbackBuffer === tracked.buf && tracked.buf.mapState === "unmapped") {
            readbackBuffer = null;
            readbackBufferSize = 0;
            readbackBufferLedger = null;
            try { tracked.buf.destroy(); } catch {}
          }
        },
      });
      readbackBuffer = tracked.buf;
      readbackBufferSize = tracked.bytes;
      readbackBufferLedger = tracked.ledger;
    } else {
      readbackBufferLedger?.setPinned(true);
      readbackBufferLedger?.touch();
    }
    const buf = readbackBuffer;
    const bufLedger = readbackBufferLedger;
    textureLedger.pinForFrame(bufLedger);
    resources.flushAllPendingClears();
    const enc = resources.ensureEncoder();
    enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow, rowsPerImage: h }, [w, h, 1]);
    resources.flush();
    const mapP = buf.mapAsync(GPU_MAP_MODE.READ, 0, needed);
    mapP.catch(() => {});
    let isMapped = false;
    try {
      await runtime.waitForAbortable(mapP, signal);
      isMapped = true;
      assertAlive(stageLabel);
      const mapped = new Uint8Array(buf.getMappedRange(0, needed));
      copyStridedRgbaToImageData(mapped, bytesPerRow, w, h, dst, unpremultiply);
    } finally {
      if (isMapped) {
        try { buf.unmap(); } catch {}
        bufLedger?.setPinned(false);
      } else {
        void mapP.then(() => {
          try { buf.unmap(); } catch {}
          bufLedger?.setPinned(false);
        }, () => {
          bufLedger?.setPinned(false);
        });
      }
    }
  }

  async function presentSurfaceViaCpuReadback(
    surf: CompositorSurface,
    width: number,
    height: number,
    unpremultiply: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    ensureReadbackCanvas(width, height);
    await copyTextureToRgba8(
      unwrapTexture(surf.tex!).raw,
      width,
      height,
      readbackImageData!.data,
      unpremultiply,
      "presentSurfaceViaCpuReadback",
      signal,
    );
    readbackCtx!.putImageData(readbackImageData!, 0, 0);
  }

  function presentExternalViaCpuReadback(source: CanvasImageSource | VideoFrame, pixelW: number, pixelH: number): void {
    ensureReadbackCanvas(pixelW, pixelH);
    readbackCtx!.globalCompositeOperation = "copy";
    readbackCtx!.drawImage(source as CanvasImageSource, 0, 0, pixelW, pixelH);
  }

  async function readSurfaceRgba8(
    surface: CompositorSurface,
    dst: Uint8ClampedArray,
    signal?: AbortSignal,
  ): Promise<void> {
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);
    await copyTextureToRgba8(
      unwrapTexture(surface.tex!).raw,
      width,
      height,
      dst,
      false,
      "readSurfaceRgba8",
      signal,
    );
  }

  function getOutputCanvas(): OffscreenCanvas {
    return requiresCpuReadbackPresentation && readbackCanvas ? readbackCanvas : canvas;
  }

  function isCpuReadbackOutput(): boolean {
    return Boolean(requiresCpuReadbackPresentation && readbackCanvas);
  }

  function dispose(): void {
    if (readbackBuffer) {
      readbackBufferLedger?.remove();
      readbackBufferLedger = null;
      try { readbackBuffer.destroy(); } catch {}
      readbackBuffer = null;
      readbackBufferSize = 0;
    }
    readbackImageData = null;
    if (packStorageBuf) {
      packStorageLedger?.remove();
      packStorageLedger = null;
      try { packStorageBuf.destroy(); } catch {}
      packStorageBuf = null;
      packStorageBytes = 0;
    }
    for (const slot of readbackSlots) {
      slot.ledger?.remove();
      slot.ledger = null;
      slot.mapPromise = null;
      if (slot.buf) {
        try { slot.buf.destroy(); } catch {}
        slot.buf = null;
      }
      slot.byteLength = 0;
    }
    readbackCanvas = null;
    readbackCtx = null;
  }

  return {
    startPackedReadback,
    readPackedSlot,
    discardPackedSlot,
    presentSurfaceViaCpuReadback,
    presentExternalViaCpuReadback,
    readSurfaceRgba8,
    getOutputCanvas,
    isCpuReadbackOutput,
    dispose,
  };
}
