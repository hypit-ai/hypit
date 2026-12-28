import type { BuiltinFullPipelineName } from "../../../../builtin-pipeline-specs.js";
import type {
  CreateGpuTextureDesc,
  GpuRenderTarget,
  GpuTextureHandle,
  PackedReadbackFinishSpec,
} from "../../gpu-driver.js";
import type { GpuTextureLedger, TextureLedgerHandle } from "../../gpu-ledger.js";
import { OFFSCREEN_FORMAT, type CompositorHostDeps, type CompositorSurface } from "../../types.js";
import { asWebGl2Tex, type WebGl2TextureHandle } from "./types.js";

/**
 * WebGL 2 double-buffered PBO readback, headless 2D presentation, and GPU-to-Canvas input handoff.
 *
 * Uses `PIXEL_PACK_BUFFER` + `gl.fenceSync` + non-blocking `clientWaitSync` polling so 8-bit
 * (`rgbaPack`) and 16-bit (`rgbaPack16`, `(2*w) x h` `RGBA8` little-endian `rgba64le`) frames
 * transfer asynchronously without blocking the GPU pipeline. All scratch FBOs and PBOs are tracked
 * in the shared Layer 2 `GpuTextureLedger`.
 */

type PboReadbackSlot = {
  pbo: WebGLBuffer | null;
  byteLength: number;
  packedBytes: number;
  sync: WebGLSync | null;
  ledger: TextureLedgerHandle | null;
};

type CanvasInputEntry = {
  ownerNodeId: string;
  readonly canvas: OffscreenCanvas;
  readonly ctx: OffscreenCanvasRenderingContext2D;
  imageData: ImageData | null;
  width: number;
  height: number;
};

export type WebGl2ReadbackController = {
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
  waitFence(sync: WebGLSync, signal?: AbortSignal): Promise<void>;
  dispose(): void;
};

export function createWebGl2ReadbackController(deps: {
  readonly gl: WebGL2RenderingContext;
  readonly canvas: OffscreenCanvas;
  readonly brokenCanvasSwapchain: boolean;
  readonly host: CompositorHostDeps;
  readonly textureLedger: GpuTextureLedger;
  readonly createTexture: (desc: CreateGpuTextureDesc) => WebGl2TextureHandle;
  readonly getTextureFbo: (tex: WebGl2TextureHandle) => WebGLFramebuffer;
  readonly runBuiltinFullscreenPass: (
    name: BuiltinFullPipelineName,
    target: GpuRenderTarget,
    uniformBytes: Uint8Array | Float32Array | null,
    textures: readonly GpuTextureHandle[],
  ) => void;
  readonly isAlive: () => boolean;
  readonly assertAlive: (stage: string) => void;
}): WebGl2ReadbackController {
  const {
    gl,
    canvas,
    brokenCanvasSwapchain,
    host,
    textureLedger,
    createTexture,
    getTextureFbo,
    runBuiltinFullscreenPass,
    isAlive,
    assertAlive,
  } = deps;

  const packU = new Float32Array(8);
  let packScratchTex: WebGl2TextureHandle | null = null;
  let inputPackScratchTex: WebGl2TextureHandle | null = null;

  const readbackSlots: [PboReadbackSlot, PboReadbackSlot] = [
    { pbo: null, byteLength: 0, packedBytes: 0, sync: null, ledger: null },
    { pbo: null, byteLength: 0, packedBytes: 0, sync: null, ledger: null },
  ];

  function deleteSync(slot: PboReadbackSlot): void {
    if (slot.sync !== null) {
      try { gl.deleteSync(slot.sync); } catch {}
      slot.sync = null;
    }
  }

  function destroySlotBuffer(slot: PboReadbackSlot): void {
    deleteSync(slot);
    slot.ledger?.remove();
    slot.ledger = null;
    if (slot.pbo !== null) {
      try { gl.deleteBuffer(slot.pbo); } catch {}
      slot.pbo = null;
    }
    slot.byteLength = 0;
    slot.packedBytes = 0;
  }

  function ensurePackScratchTex(width: number, height: number): WebGl2TextureHandle {
    if (packScratchTex && !packScratchTex.destroyed && packScratchTex.width === width && packScratchTex.height === height) {
      packScratchTex.ledger.touch();
      textureLedger.pinForFrame(packScratchTex.ledger);
      return packScratchTex;
    }
    if (packScratchTex) {
      const old = packScratchTex;
      packScratchTex = null;
      old.destroy(true);
    }
    const created = createTexture({
      width,
      height,
      format: OFFSCREEN_FORMAT,
      renderTarget: true,
      copySrc: true,
      evict: () => {
        if (packScratchTex === created) {
          packScratchTex = null;
          created.destroy(true);
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    packScratchTex = created;
    return created;
  }

  function ensureInputPackScratchTex(width: number, height: number): WebGl2TextureHandle {
    if (inputPackScratchTex && !inputPackScratchTex.destroyed && inputPackScratchTex.width === width && inputPackScratchTex.height === height) {
      inputPackScratchTex.ledger.touch();
      textureLedger.pinForFrame(inputPackScratchTex.ledger);
      return inputPackScratchTex;
    }
    if (inputPackScratchTex) {
      const old = inputPackScratchTex;
      inputPackScratchTex = null;
      old.destroy(true);
    }
    const created = createTexture({
      width,
      height,
      format: OFFSCREEN_FORMAT,
      renderTarget: true,
      copySrc: true,
      evict: () => {
        if (inputPackScratchTex === created) {
          inputPackScratchTex = null;
          created.destroy(true);
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    inputPackScratchTex = created;
    return created;
  }

  async function waitFence(sync: WebGLSync, signal?: AbortSignal): Promise<void> {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException("GPU readback aborted.", "AbortError");
      }
      assertAlive("waitFence");
      const status = gl.clientWaitSync(sync, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
        return;
      }
      if (status === gl.WAIT_FAILED) {
        assertAlive("waitFence-failed");
        throw new Error("WebGL 2 fence wait failed.");
      }
      await host.waitForFrame(new Promise<void>(resolve => setTimeout(resolve, 1)), signal);
    }
  }

  function discardPackedSlot(slotIndex: 0 | 1): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) return;
    deleteSync(slot);
    slot.packedBytes = 0;
    slot.ledger?.setPinned(false);
  }

  function startPackedReadback(slotIndex: 0 | 1, srcTex: GpuTextureHandle, spec: PackedReadbackFinishSpec): void {
    assertAlive("startPackedReadback");
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error("Invalid readback slot " + slotIndex);
    deleteSync(slot);

    const { width, height, bgRgba, alphaMode, encodeSrgb, displayTransform, bitDepth, ditherStep } = spec;
    const is16 = bitDepth === 16;
    const packW = is16 ? width * 2 : width;
    const packedBytes = packW * height * 4;
    const scratchTex = ensurePackScratchTex(packW, height);

    packU[0] = bgRgba[0];
    packU[1] = bgRgba[1];
    packU[2] = bgRgba[2];
    packU[3] = bgRgba[3];
    packU[4] = alphaMode;
    packU[5] = encodeSrgb ? 1 : 0;
    packU[6] = displayTransform;
    packU[7] = ditherStep;

    const target: GpuRenderTarget = {
      kind: "texture",
      tex: scratchTex,
      format: OFFSCREEN_FORMAT,
      width: packW,
      height,
      isScreen: false,
    };
    runBuiltinFullscreenPass(is16 ? "rgbaPack16" : "rgbaPack", target, packU, [srcTex]);

    if (slot.pbo === null || slot.byteLength < packedBytes) {
      if (slot.pbo !== null) destroySlotBuffer(slot);
      const pbo = gl.createBuffer();
      if (!pbo) throw new Error("Failed to allocate WebGL 2 PIXEL_PACK_BUFFER.");
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, packedBytes, gl.STREAM_READ);
      const ledger = textureLedger.register({
        bytes: packedBytes,
        pinned: true,
        evict: () => {
          if (slot.pbo === pbo && slot.sync === null) {
            slot.pbo = null;
            slot.byteLength = 0;
            slot.ledger = null;
            try { gl.deleteBuffer(pbo); } catch {}
          }
        },
      });
      slot.pbo = pbo;
      slot.byteLength = packedBytes;
      slot.ledger = ledger;
    } else {
      slot.ledger?.setPinned(true);
      slot.ledger?.touch();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    }
    textureLedger.pinForFrame(slot.ledger);
    slot.packedBytes = packedBytes;

    const readFbo = getTextureFbo(scratchTex);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    gl.readPixels(0, 0, packW, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);

    slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    assertAlive("startPackedReadback-end");
  }

  async function readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number> {
    const slot = readbackSlots[slotIndex];
    if (!slot || slot.pbo === null || slot.sync === null) {
      throw new Error("Readback slot " + slotIndex + " has no pending readback.");
    }
    const sync = slot.sync;
    const packedBytes = slot.packedBytes;
    if (dst.byteLength < packedBytes) throw new Error("Readback destination buffer too small.");
    try {
      await waitFence(sync, signal);
    } catch (err) {
      deleteSync(slot);
      slot.ledger?.setPinned(false);
      throw err;
    }
    deleteSync(slot);
    assertAlive("readPackedSlot");
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    try {
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst, 0, packedBytes);
      return packedBytes;
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      slot.ledger?.setPinned(false);
    }
  }

  // Headless 2D readback presentation (only when `brokenCanvasSwapchain` is forced)
  let readbackCanvas: OffscreenCanvas | null = null;
  let readbackCtx: OffscreenCanvasRenderingContext2D | null = null;
  let readbackImageData: ImageData | null = null;
  let readbackScratchBytes: Uint8Array | null = null;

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
    _signal?: AbortSignal,
  ): Promise<void> {
    assertAlive("presentTextureViaReadback");
    const wt = asWebGl2Tex(tex);
    const needed = w * h * 4;
    if (!readbackScratchBytes || readbackScratchBytes.byteLength < needed) {
      readbackScratchBytes = new Uint8Array(needed);
    }
    const buf = readbackScratchBytes.subarray(0, needed);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, getTextureFbo(wt));
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);

    ensureReadbackCanvas(w, h);
    const out = readbackImageData!.data;
    if (!unpremultiply) {
      out.set(buf);
    } else {
      for (let i = 0; i < needed; i += 4) {
        const a = buf[i + 3]!;
        if (a === 255) {
          out[i] = buf[i]!;
          out[i + 1] = buf[i + 1]!;
          out[i + 2] = buf[i + 2]!;
          out[i + 3] = 255;
        } else if (a === 0) {
          out[i] = 0;
          out[i + 1] = 0;
          out[i + 2] = 0;
          out[i + 3] = 0;
        } else {
          const inv = 255 / a;
          out[i] = Math.min(255, Math.round(buf[i]! * inv));
          out[i + 1] = Math.min(255, Math.round(buf[i + 1]! * inv));
          out[i + 2] = Math.min(255, Math.round(buf[i + 2]! * inv));
          out[i + 3] = a;
        }
      }
    }
    readbackCtx!.putImageData(readbackImageData!, 0, 0);
  }

  function presentExternalToReadbackCanvas(source: CanvasImageSource | VideoFrame, w: number, h: number): void {
    ensureReadbackCanvas(w, h);
    readbackCtx!.globalCompositeOperation = "copy";
    readbackCtx!.drawImage(source as CanvasImageSource, 0, 0, w, h);
  }

  // Canvas-leaf input handoff pool (pooled 2D OffscreenCanvas backed by RGBA8 pack readback)
  const canvasInputCanvases = new Map<string, CanvasInputEntry>();

  function pruneInputCanvases(ownerNodeId: string): void {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (entry.ownerNodeId === ownerNodeId) {
        canvasInputCanvases.delete(k);
      }
    }
  }

  function pruneInputCanvasesNotIn(liveNodeIds: ReadonlySet<string>): void {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (!liveNodeIds.has(entry.ownerNodeId)) {
        canvasInputCanvases.delete(k);
      }
    }
  }

  function clearInputCanvases(): void {
    canvasInputCanvases.clear();
  }

  async function renderSurfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    _undoBt709Apple: boolean,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
    onCpuReadback: () => void,
    _signal?: AbortSignal,
  ): Promise<OffscreenCanvas> {
    assertAlive("surfaceToInputCanvas-enter");
    onCpuReadback();
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);
    let owned: CompositorSurface | null = null;
    const srcSurf = surface.externalSource ? (owned = materializeExternal(surface)) : surface;
    try {
      const unpacked = ensureInputPackScratchTex(width, height);
      packU[0] = 0; packU[1] = 0; packU[2] = 0; packU[3] = 0;
      packU[4] = 1; // straight RGBA for 2D ImageData
      packU[5] = encodeSrgb ? 1 : 0;
      packU[6] = 0;
      packU[7] = 0;
      const target: GpuRenderTarget = {
        kind: "texture",
        tex: unpacked,
        format: OFFSCREEN_FORMAT,
        width,
        height,
        isScreen: false,
      };
      runBuiltinFullscreenPass("rgbaPack", target, packU, [srcSurf.tex!]);

      let entry = canvasInputCanvases.get(key);
      if (!entry) {
        const c = new OffscreenCanvas(width, height);
        entry = {
          ownerNodeId,
          canvas: c,
          ctx: c.getContext("2d", { willReadFrequently: true })!,
          imageData: null,
          width: 0,
          height: 0,
        };
        canvasInputCanvases.set(key, entry);
      }
      entry.ownerNodeId = ownerNodeId;
      if (entry.width !== width || entry.height !== height || !entry.imageData) {
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.width = width;
        entry.height = height;
        entry.imageData = entry.ctx.createImageData(width, height);
      }
      // WebGL 2 `readPixels` requires `Uint8Array` (not `Uint8ClampedArray`).
      const dstU8 = new Uint8Array(
        entry.imageData.data.buffer,
        entry.imageData.data.byteOffset,
        entry.imageData.data.byteLength,
      );
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, getTextureFbo(unpacked));
      gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, dstU8);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      entry.ctx.putImageData(entry.imageData, 0, 0);
      return entry.canvas;
    } finally {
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
    if (isAlive()) {
      for (const slot of readbackSlots) destroySlotBuffer(slot);
    } else {
      for (const slot of readbackSlots) {
        slot.ledger?.remove();
        slot.ledger = null;
        slot.pbo = null;
        slot.sync = null;
        slot.byteLength = 0;
        slot.packedBytes = 0;
      }
    }
    if (packScratchTex) {
      packScratchTex.destroy(true);
      packScratchTex = null;
    }
    if (inputPackScratchTex) {
      inputPackScratchTex.destroy(true);
      inputPackScratchTex = null;
    }
    readbackCanvas = null;
    readbackCtx = null;
    readbackImageData = null;
    readbackScratchBytes = null;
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
    waitFence,
    dispose,
  };
}
