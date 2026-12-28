import { wgslPackBufferComputeSource } from "../../../../webgpu-shaders.js";
import {
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  getWebGpuContext,
  type GpuBuffer,
  type GpuBufferBinding,
  type GpuCanvasContext,
  type GpuCommandEncoder,
  type GpuDevice,
  type GpuTextureFormat,
  type GpuTextureView,
} from "../../../webgpu-types.js";
import type { GpuTextureHandle, PackedReadbackFinishSpec } from "../../gpu-driver.js";
import type { GpuTextureLedger, TextureLedgerHandle } from "../../gpu-ledger.js";
import { OFFSCREEN_FORMAT, type CompositorHostDeps, type CompositorSurface } from "../../types.js";
import { asWebGpuTex, type WebGpuTextureHandle } from "./types.js";

/**
 * WebGPU readback, headless 2D presentation, and GPU-to-Canvas input surface controller.
 */

export type WebGpuTrackedBuffer = {
  readonly buf: GpuBuffer;
  readonly bytes: number;
  readonly ledger: TextureLedgerHandle;
  destroy(immediate?: boolean): void;
};

type ReadbackSlot = {
  buf: GpuBuffer | null;
  byteLength: number;
  packedBytes: number;
  mapPromise: Promise<void> | null;
  ledger: TextureLedgerHandle | null;
};

type CanvasInputEntry =
  | {
      readonly mode: "webgpu";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly ctx: GpuCanvasContext;
      width: number;
      height: number;
      readonly ledger: TextureLedgerHandle;
    }
  | {
      readonly mode: "2d";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly ctx: OffscreenCanvasRenderingContext2D;
      staging: WebGpuTrackedBuffer | null;
      imageData: ImageData | null;
      width: number;
      height: number;
    };

export type WebGpuReadbackController = {
  startPackedReadback(slotIndex: 0 | 1, srcTex: GpuTextureHandle, spec: PackedReadbackFinishSpec): void;
  readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  discardPackedSlot(slotIndex: 0 | 1): void;
  presentTextureViaReadback(
    tex: GpuTextureHandle,
    w: number,
    h: number,
    unpremultiply: boolean,
    signal?: AbortSignal,
  ): Promise<void>;
  presentExternalToReadbackCanvas(source: CanvasImageSource | VideoFrame, w: number, h: number): void;
  renderSurfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    undoBt709Apple: boolean,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
    onCpuReadback: () => void,
    signal?: AbortSignal,
  ): Promise<OffscreenCanvas>;
  pruneInputCanvases(ownerNodeId: string): void;
  pruneInputCanvasesNotIn(liveNodeIds: ReadonlySet<string>): void;
  clearInputCanvases(): void;
  getOutputCanvas(): OffscreenCanvas;
  isCpuReadbackOutput(): boolean;
  dispose(): void;
};

export function createWebGpuReadbackController(deps: {
  readonly device: GpuDevice;
  readonly canvas: OffscreenCanvas;
  readonly presentationFormat: GpuTextureFormat;
  readonly brokenCanvasSwapchain: boolean;
  readonly host: CompositorHostDeps;
  readonly textureLedger: GpuTextureLedger;
  readonly allocTrackedBuffer: (input: {
    readonly size: number;
    readonly usage: number;
    readonly pinned?: boolean;
    readonly evict?: () => void;
  }) => WebGpuTrackedBuffer;
  readonly allocScratchRgba8: (w: number, h: number) => WebGpuTextureHandle;
  readonly writeUniformBytes: (bytes: Uint8Array) => GpuBufferBinding;
  readonly ensureEncoder: () => GpuCommandEncoder;
  readonly flush: () => void;
  readonly runPackToView: (
    dstView: GpuTextureView,
    dstFormat: GpuTextureFormat,
    dstW: number,
    dstH: number,
    srcView: GpuTextureView,
    alphaMode: number,
    encodeSrgb: boolean,
  ) => void;
  readonly blitSurfaceToView: (
    dstView: GpuTextureView,
    dstFormat: GpuTextureFormat,
    dstW: number,
    dstH: number,
    srcTex: WebGpuTextureHandle | null,
    uvRot: number,
    externalVideoFrame: VideoFrame | null,
    undoBt709Apple: boolean,
  ) => void;
  readonly assertAlive: (stage: string) => void;
}): WebGpuReadbackController {
  const {
    device,
    canvas,
    presentationFormat,
    brokenCanvasSwapchain,
    host,
    textureLedger,
    allocTrackedBuffer,
    allocScratchRgba8,
    writeUniformBytes,
    ensureEncoder,
    flush,
    runPackToView,
    blitSurfaceToView,
    assertAlive,
  } = deps;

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
    const tracked = allocTrackedBuffer({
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

  function startPackedReadback(slotIndex: 0 | 1, srcTex: GpuTextureHandle, spec: PackedReadbackFinishSpec): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error("Invalid readback slot " + slotIndex);
    if (slot.mapPromise !== null || (slot.buf !== null && slot.buf.mapState !== undefined && slot.buf.mapState !== "unmapped")) {
      detachAndDestroySlotBuffer(slot);
    }
    const { width, height, bgRgba, alphaMode, encodeSrgb, displayTransform, bitDepth, ditherStep } = spec;
    const bytesPerPixel = bitDepth === 16 ? 8 : 4;
    const packedBytes = width * height * bytesPerPixel;
    const storageBuf = ensurePackStorageBuffer(packedBytes);
    if (!slot.buf || slot.byteLength < packedBytes) {
      if (slot.buf) detachAndDestroySlotBuffer(slot);
      const tracked = allocTrackedBuffer({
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

    packBufferF32[0] = bgRgba[0];
    packBufferF32[1] = bgRgba[1];
    packBufferF32[2] = bgRgba[2];
    packBufferF32[3] = bgRgba[3];
    packBufferF32[4] = alphaMode;
    packBufferF32[5] = encodeSrgb ? 1 : 0;
    packBufferF32[6] = displayTransform;
    packBufferF32[7] = ditherStep;
    packBufferU32[8] = width >>> 0;
    packBufferU32[9] = height >>> 0;
    packBufferU32[10] = bitDepth >>> 0;
    packBufferU32[11] = 0;

    const uBinding = writeUniformBytes(new Uint8Array(packBufferUniformBuf));
    const bg = device.createBindGroup({
      layout: bglPackBuffer,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: asWebGpuTex(srcTex).view },
        { binding: 2, resource: { buffer: storageBuf, offset: 0, size: packedBytes } },
      ],
    });
    const enc = ensureEncoder();
    const cpass = enc.beginComputePass({ label: "cs_pack_buffer" });
    cpass.setPipeline(packBufferPipe);
    cpass.setBindGroup(0, bg);
    cpass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(height / 16), 1);
    cpass.end();
    enc.copyBufferToBuffer(storageBuf, 0, slot.buf, 0, packedBytes);
    flush();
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
      await host.waitForFrame(p, signal);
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

  // Linux SwiftShader 2D readback OffscreenCanvas presentation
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

  async function presentTextureViaReadback(
    tex: GpuTextureHandle,
    w: number,
    h: number,
    unpremultiply: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const rawTex = asWebGpuTex(tex).raw;
    const bytesPerRow = (w * 4 + 255) & ~255;
    const needed = bytesPerRow * h;
    if (!readbackBuffer || readbackBufferSize < needed || readbackBuffer.mapState !== "unmapped") {
      if (readbackBuffer) {
        readbackBufferLedger?.remove();
        readbackBufferLedger = null;
        try { readbackBuffer.destroy(); } catch {}
      }
      const tracked = allocTrackedBuffer({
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
    const enc = ensureEncoder();
    enc.copyTextureToBuffer({ texture: rawTex }, { buffer: buf, bytesPerRow, rowsPerImage: h }, [w, h, 1]);
    flush();
    const mapP = buf.mapAsync(GPU_MAP_MODE.READ, 0, needed);
    mapP.catch(() => {});
    let isMapped = false;
    try {
      await host.waitForFrame(mapP, signal);
      isMapped = true;
      assertAlive("presentTextureViaReadback");
      const mapped = new Uint8Array(buf.getMappedRange(0, needed));
      ensureReadbackCanvas(w, h);
      const out = readbackImageData!.data;
      const rowBytes = w * 4;
      if (!unpremultiply) {
        for (let y = 0; y < h; y++) {
          out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + rowBytes), y * rowBytes);
        }
      } else {
        for (let y = 0; y < h; y++) {
          let sOff = y * bytesPerRow;
          let dOff = y * rowBytes;
          for (let x = 0; x < w; x++, sOff += 4, dOff += 4) {
            const a = mapped[sOff + 3]!;
            if (a === 255) {
              out[dOff] = mapped[sOff]!;
              out[dOff + 1] = mapped[sOff + 1]!;
              out[dOff + 2] = mapped[sOff + 2]!;
              out[dOff + 3] = 255;
            } else if (a === 0) {
              out[dOff] = 0;
              out[dOff + 1] = 0;
              out[dOff + 2] = 0;
              out[dOff + 3] = 0;
            } else {
              const inv = 255 / a;
              out[dOff] = Math.min(255, Math.round(mapped[sOff]! * inv));
              out[dOff + 1] = Math.min(255, Math.round(mapped[sOff + 1]! * inv));
              out[dOff + 2] = Math.min(255, Math.round(mapped[sOff + 2]! * inv));
              out[dOff + 3] = a;
            }
          }
        }
      }
      readbackCtx!.putImageData(readbackImageData!, 0, 0);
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

  function presentExternalToReadbackCanvas(source: CanvasImageSource | VideoFrame, w: number, h: number): void {
    ensureReadbackCanvas(w, h);
    readbackCtx!.globalCompositeOperation = "copy";
    readbackCtx!.drawImage(source as CanvasImageSource, 0, 0, w, h);
  }

  // Canvas-leaf input handoff pool
  const canvasInputCanvases = new Map<string, CanvasInputEntry>();

  function disposeCanvasInputEntry(entry: CanvasInputEntry | undefined): void {
    if (!entry) return;
    if (entry.mode === "webgpu") {
      entry.ledger.remove();
      try { entry.ctx.unconfigure(); } catch {}
    } else if (entry.staging) {
      entry.staging.destroy(true);
      entry.staging = null;
    }
  }

  function pruneInputCanvases(ownerNodeId: string): void {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (entry.ownerNodeId === ownerNodeId) {
        disposeCanvasInputEntry(entry);
        canvasInputCanvases.delete(k);
      }
    }
  }

  function pruneInputCanvasesNotIn(liveNodeIds: ReadonlySet<string>): void {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (!liveNodeIds.has(entry.ownerNodeId)) {
        disposeCanvasInputEntry(entry);
        canvasInputCanvases.delete(k);
      }
    }
  }

  function clearInputCanvases(): void {
    for (const entry of canvasInputCanvases.values()) disposeCanvasInputEntry(entry);
    canvasInputCanvases.clear();
  }

  async function renderSurfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    undoBt709Apple: boolean,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
    onCpuReadback: () => void,
    signal?: AbortSignal,
  ): Promise<OffscreenCanvas> {
    assertAlive("surfaceToInputCanvas-enter");
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);
    if (!brokenCanvasSwapchain) {
      let entry = canvasInputCanvases.get(key);
      if (!entry || entry.mode !== "webgpu") {
        if (entry) disposeCanvasInputEntry(entry);
        const c = new OffscreenCanvas(width, height);
        const wgpuCtx = getWebGpuContext(c);
        if (wgpuCtx) {
          wgpuCtx.configure({
            device,
            format: presentationFormat,
            alphaMode: "premultiplied",
            usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
          });
          const ledger = textureLedger.register({
            bytes: width * height * 4,
            evict: () => {
              const cur = canvasInputCanvases.get(key);
              if (cur === entry) {
                canvasInputCanvases.delete(key);
                disposeCanvasInputEntry(cur);
              }
            },
          });
          entry = { mode: "webgpu", ownerNodeId, canvas: c, ctx: wgpuCtx, width, height, ledger };
          canvasInputCanvases.set(key, entry);
          textureLedger.enforceBudget(ledger);
        }
      }
      if (entry && entry.mode === "webgpu") {
        entry.ownerNodeId = ownerNodeId;
        if (entry.width !== width || entry.height !== height) {
          entry.canvas.width = width;
          entry.canvas.height = height;
          entry.width = width;
          entry.height = height;
          entry.ledger.resize(width * height * 4);
        } else {
          entry.ledger.touch();
        }
        textureLedger.pinForFrame(entry.ledger);
        const dstTex = entry.ctx.getCurrentTexture();
        const dstView = dstTex.createView();
        if (encodeSrgb && !surface.externalSource) {
          runPackToView(dstView, presentationFormat, width, height, asWebGpuTex(surface.tex!).view, 2, true);
        } else {
          blitSurfaceToView(
            dstView,
            presentationFormat,
            width,
            height,
            surface.externalSource ? null : asWebGpuTex(surface.tex!),
            surface.uvRot || 0,
            surface.externalSource || null,
            undoBt709Apple,
          );
        }
        flush();
        return entry.canvas;
      }
    }

    onCpuReadback();
    let owned: CompositorSurface | null = null;
    const srcSurf = surface.externalSource ? (owned = materializeExternal(surface)) : surface;
    const unpacked = allocScratchRgba8(width, height);
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const byteLength = bytesPerRow * height;
    let existing = canvasInputCanvases.get(key);
    let entry: Extract<CanvasInputEntry, { readonly mode: "2d" }>;
    if (!existing || existing.mode !== "2d") {
      if (existing) disposeCanvasInputEntry(existing);
      const c = new OffscreenCanvas(width, height);
      entry = { mode: "2d", ownerNodeId, canvas: c, ctx: c.getContext("2d", { willReadFrequently: true })!, staging: null, imageData: null, width: 0, height: 0 };
      canvasInputCanvases.set(key, entry);
    } else {
      entry = existing;
    }
    entry.ownerNodeId = ownerNodeId;
    if (!entry.staging || entry.staging.bytes < byteLength || entry.staging.buf.mapState !== "unmapped") {
      if (entry.staging) entry.staging.destroy(true);
      entry.staging = allocTrackedBuffer({
        size: byteLength,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
        pinned: true,
        evict: () => {
          const cur = canvasInputCanvases.get(key);
          if (cur === entry && (cur.mode !== "2d" || !cur.staging || cur.staging.buf.mapState === "unmapped")) {
            canvasInputCanvases.delete(key);
            disposeCanvasInputEntry(cur);
          }
        },
      });
    } else {
      entry.staging.ledger.setPinned(true);
      entry.staging.ledger.touch();
    }
    const stagingTracked = entry.staging;
    textureLedger.pinForFrame(stagingTracked.ledger);
    const staging = stagingTracked.buf;
    let isMapped = false;
    let mapP: Promise<void> | null = null;
    try {
      runPackToView(unpacked.renderView, OFFSCREEN_FORMAT, width, height, asWebGpuTex(srcSurf.tex!).view, 1, encodeSrgb);
      const enc = ensureEncoder();
      enc.copyTextureToBuffer(
        { texture: unpacked.raw },
        { buffer: staging, bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
      flush();
      mapP = staging.mapAsync(GPU_MAP_MODE.READ, 0, byteLength);
      mapP.catch(() => {});
      await host.waitForFrame(mapP, signal);
      isMapped = true;
      assertAlive("surfaceToInputCanvas-readback");
      const mapped = new Uint8Array(staging.getMappedRange(0, byteLength));
      if (entry.width !== width || entry.height !== height || !entry.imageData) {
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.width = width;
        entry.height = height;
        entry.imageData = entry.ctx.createImageData(width, height);
      }
      const pixels = entry.imageData.data;
      const tightRow = width * 4;
      if (bytesPerRow === tightRow) {
        pixels.set(mapped.subarray(0, tightRow * height));
      } else {
        for (let y = 0; y < height; y++) {
          pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + tightRow), y * tightRow);
        }
      }
      entry.ctx.putImageData(entry.imageData, 0, 0);
      return entry.canvas;
    } finally {
      if (isMapped) {
        try { staging.unmap(); } catch {}
        stagingTracked.ledger.setPinned(false);
      } else if (mapP) {
        void mapP.then(() => {
          try { staging.unmap(); } catch {}
          stagingTracked.ledger.setPinned(false);
        }, () => {
          stagingTracked.ledger.setPinned(false);
        });
      } else {
        stagingTracked.ledger.setPinned(false);
      }
      unpacked.destroy();
      if (owned) owned.tex?.destroy();
    }
  }

  function getOutputCanvas(): OffscreenCanvas {
    return brokenCanvasSwapchain && readbackCanvas ? readbackCanvas : canvas;
  }

  function isCpuReadbackOutput(): boolean {
    return Boolean(brokenCanvasSwapchain && readbackCanvas);
  }

  function dispose(): void {
    clearInputCanvases();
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
    presentTextureViaReadback,
    presentExternalToReadbackCanvas,
    renderSurfaceToInputCanvas,
    pruneInputCanvases,
    pruneInputCanvasesNotIn,
    clearInputCanvases,
    getOutputCanvas,
    isCpuReadbackOutput,
    dispose,
  };
}
