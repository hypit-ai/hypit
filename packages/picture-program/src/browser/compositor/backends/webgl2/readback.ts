import { createFatalGpuRenderError } from "../../../../wgsl-params.js";
import type {
  BackendRuntimeDeps,
  BackendTextureView,
  PackedReadbackParams,
} from "../../backend-contract.js";
import { unpremultiplyRgbaBytesInPlace } from "../../quad-geometry.js";
import { OFFSCREEN_FORMAT, type CompositorSurface } from "../../types.js";
import type { WebGl2Pipelines } from "./pipelines.js";
import {
  unwrapTex,
  unwrapView,
  type TrackedGlPbo,
  type WebGl2BackendTexture,
  type WebGl2Resources,
} from "./resources.js";

/**
 * WebGL 2 readback hardware primitive controller:
 * - Sink B double-buffered 8-bit/16-bit PBO + `WebGLSync` fence readback (`startPackedReadback`, `readPackedSlot`).
 * - Software / headless 2D OffscreenCanvas readback presentation primitives.
 * - Pooled PBO RGBA8 readback primitive (`readSurfaceRgba8`) for `canvas-leaf` CPU handoff.
 */

type ReadbackSlot = {
  pbo: TrackedGlPbo | null;
  sync: WebGLSync | null;
  width: number;
  height: number;
  bitDepth: 8 | 16;
  pending: boolean;
};

export type WebGl2ReadbackController = {
  waitGpuIdle(signal?: AbortSignal): Promise<void>;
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

export function createWebGl2ReadbackController(deps: {
  readonly gl: WebGL2RenderingContext;
  readonly canvas: OffscreenCanvas;
  readonly requiresCpuReadbackPresentation: boolean;
  readonly runtime: BackendRuntimeDeps;
  readonly resources: WebGl2Resources;
  readonly pipelines: WebGl2Pipelines;
  readonly assertAlive: (stage?: string) => void;
}): WebGl2ReadbackController {
  const { gl, canvas, requiresCpuReadbackPresentation, runtime, resources, pipelines, assertAlive } = deps;
  const { textureLedger } = resources;

  let packSurf8: WebGl2BackendTexture | null = null;
  let packSurf16: WebGl2BackendTexture | null = null;
  let readbackU32Scratch: Uint32Array | null = null;
  const readbackSlots: [ReadbackSlot, ReadbackSlot] = [
    { pbo: null, sync: null, width: 0, height: 0, bitDepth: 8, pending: false },
    { pbo: null, sync: null, width: 0, height: 0, bitDepth: 8, pending: false },
  ];

  function ensurePackSurf(width: number, height: number, bitDepth: 8 | 16): WebGl2BackendTexture {
    const cur = bitDepth === 16 ? packSurf16 : packSurf8;
    if (cur && !cur.destroyed && cur.width === width && cur.height === height) {
      cur.ledger.touch();
      textureLedger.pinForFrame(cur.ledger);
      return cur;
    }
    if (cur) cur.destroy();
    const created = resources.makeTrackedTexture({
      width,
      height,
      format: bitDepth === 16 ? "rgba16uint" : OFFSCREEN_FORMAT,
      renderable: true,
      evict: () => {
        if (bitDepth === 16 && packSurf16 === created) {
          packSurf16 = null;
          created.destroy();
        } else if (bitDepth === 8 && packSurf8 === created) {
          packSurf8 = null;
          created.destroy();
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    if (bitDepth === 16) packSurf16 = created;
    else packSurf8 = created;
    return created;
  }

  let fenceChannel: MessageChannel | null = null;
  const fenceResolvers: (() => void)[] = [];
  function yieldFenceMacrotask(fast: boolean): Promise<void> {
    if (fast && typeof MessageChannel === "function") {
      if (!fenceChannel) {
        fenceChannel = new MessageChannel();
        fenceChannel.port1.onmessage = () => {
          const cb = fenceResolvers.shift();
          cb?.();
        };
      }
      return new Promise<void>(resolve => {
        fenceResolvers.push(resolve);
        fenceChannel!.port2.postMessage(0);
      });
    }
    return new Promise<void>(resolve => setTimeout(resolve, fast ? 0 : 1));
  }

  async function waitSyncObject(sync: WebGLSync, signal?: AbortSignal): Promise<void> {
    let spins = 0;
    while (true) {
      signal?.throwIfAborted();
      assertAlive("readPackedSlot-wait");
      const status = gl.clientWaitSync(sync, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) return;
      if (status === gl.WAIT_FAILED) {
        assertAlive("readPackedSlot-wait-failed");
        throw createFatalGpuRenderError("WebGL 2 fence sync wait failed (WAIT_FAILED).");
      }
      spins += 1;
      await yieldFenceMacrotask(spins <= 8);
    }
  }

  async function waitGpuIdle(signal?: AbortSignal): Promise<void> {
    assertAlive("waitSubmittedWorkDone");
    resources.flush();
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    if (!sync) {
      gl.finish();
      return;
    }
    try {
      await runtime.waitForAbortable(waitSyncObject(sync, signal), signal);
    } finally {
      try { gl.deleteSync(sync); } catch {}
    }
  }

  function discardPackedSlot(slotIndex: 0 | 1): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) return;
    if (slot.sync) {
      try { gl.deleteSync(slot.sync); } catch {}
      slot.sync = null;
    }
    slot.pending = false;
    slot.pbo?.ledger.setPinned(false);
  }

  function startPackedReadback(slotIndex: 0 | 1, srcView: BackendTextureView, params: PackedReadbackParams): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error("Invalid readback slot " + slotIndex);
    discardPackedSlot(slotIndex);
    const { width, height, bgRgba, alphaMode, encodeSrgb, displayTransform, bitDepth, ditherStep } = params;
    const packDst = ensurePackSurf(width, height, bitDepth);
    pipelines.runInternalPack(
      packDst,
      width,
      height,
      unwrapView(srcView).tex,
      bgRgba,
      alphaMode,
      encodeSrgb,
      displayTransform,
      ditherStep,
      bitDepth,
    );
    // OpenGL ES 3.0 / WebGL 2 guarantees `(RGBA_INTEGER, UNSIGNED_INT)` (16 B/px) for integer FBO readPixels.
    const pboBytes = bitDepth === 16 ? width * height * 16 : width * height * 4;
    if (!slot.pbo || slot.pbo.byteLength < pboBytes) {
      if (slot.pbo) {
        slot.pbo.destroy();
        slot.pbo = null;
      }
      const createdPbo = resources.createTrackedPbo(pboBytes, () => {
        if (!slot.pending && slot.pbo === createdPbo) {
          slot.pbo = null;
          createdPbo.destroy();
        }
      });
      slot.pbo = createdPbo;
    } else {
      slot.pbo.ledger.setPinned(true);
      slot.pbo.ledger.touch();
    }
    textureLedger.pinForFrame(slot.pbo.ledger);
    slot.width = width;
    slot.height = height;
    slot.bitDepth = bitDepth;
    resources.flushAllPendingClears();
    const fb = resources.getFramebuffer(packDst);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo.buffer);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    if (bitDepth === 16) {
      gl.readPixels(0, 0, width, height, gl.RGBA_INTEGER, gl.UNSIGNED_INT, 0);
    } else {
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    slot.pending = true;
    assertAlive("startPackedReadback");
  }

  async function readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number> {
    const slot = readbackSlots[slotIndex];
    if (!slot || !slot.pbo || !slot.pending) throw new Error("Readback slot " + slotIndex + " has no pending readback.");
    const packedBytes = slot.width * slot.height * (slot.bitDepth === 16 ? 8 : 4);
    if (dst.byteLength < packedBytes) throw new Error("Readback destination buffer too small.");
    const sync = slot.sync;
    try {
      if (sync) {
        await runtime.waitForAbortable(waitSyncObject(sync, signal), signal);
      }
      assertAlive("readPackedSlot");
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo.buffer);
      if (slot.bitDepth === 16) {
        // Stream 16-bit readback in bounded row chunks (~15 MiB peak scratch at 4K instead of ~132 MiB full-frame copy).
        const rowsPerChunk = Math.max(1, Math.min(slot.height, 256));
        const maxChunkElems = slot.width * rowsPerChunk * 4;
        if (!readbackU32Scratch || readbackU32Scratch.length < maxChunkElems) {
          readbackU32Scratch = new Uint32Array(maxChunkElems);
        }
        const alignedU16 = (dst.byteOffset & 1) === 0;
        const dstU16 = alignedU16 ? new Uint16Array(dst.buffer, dst.byteOffset, slot.width * slot.height * 4) : null;
        const dstView = alignedU16 ? null : new DataView(dst.buffer, dst.byteOffset, packedBytes);
        let row = 0;
        let dstElemCursor = 0;
        while (row < slot.height) {
          const chunkRows = Math.min(rowsPerChunk, slot.height - row);
          const chunkElems = slot.width * chunkRows * 4;
          const srcByteOffset = row * slot.width * 16;
          const u32 = readbackU32Scratch.subarray(0, chunkElems);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, srcByteOffset, u32, 0, chunkElems);
          if (dstU16 !== null) {
            for (let i = 0; i < chunkElems; i += 1) {
              dstU16[dstElemCursor + i] = u32[i]!;
            }
          } else {
            for (let i = 0; i < chunkElems; i += 1) {
              dstView!.setUint16((dstElemCursor + i) * 2, u32[i]! & 0xffff, true);
            }
          }
          dstElemCursor += chunkElems;
          row += chunkRows;
        }
      } else {
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst, 0, packedBytes);
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return packedBytes;
    } finally {
      discardPackedSlot(slotIndex);
    }
  }

  // Headless / software 2D OffscreenCanvas readback presentation
  let readbackCanvas: OffscreenCanvas | null = null;
  let readbackCtx: OffscreenCanvasRenderingContext2D | null = null;
  let readbackImageData: ImageData | null = null;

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

  async function presentSurfaceViaCpuReadback(
    surf: CompositorSurface,
    width: number,
    height: number,
    unpremultiply: boolean,
    _signal?: AbortSignal,
  ): Promise<void> {
    assertAlive("presentSurfaceViaCpuReadback");
    resources.flushAllPendingClears();
    ensureReadbackCanvas(width, height);
    const out = readbackImageData!.data;
    const fb = resources.getFramebuffer(unwrapTex(surf.tex!));
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    if (unpremultiply) unpremultiplyRgbaBytesInPlace(out);
    readbackCtx!.putImageData(readbackImageData!, 0, 0);
  }

  function presentExternalViaCpuReadback(source: CanvasImageSource | VideoFrame, pixelW: number, pixelH: number): void {
    ensureReadbackCanvas(pixelW, pixelH);
    readbackCtx!.globalCompositeOperation = "copy";
    readbackCtx!.drawImage(source as CanvasImageSource, 0, 0, pixelW, pixelH);
  }

  // Pooled PBO for `readSurfaceRgba8` (`canvas-leaf` CPU handoff)
  let inputPbo: TrackedGlPbo | null = null;
  let inputPboPending = false;

  async function readSurfaceRgba8(
    surface: CompositorSurface,
    dst: Uint8ClampedArray,
    signal?: AbortSignal,
  ): Promise<void> {
    assertAlive("readSurfaceRgba8-enter");
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);
    const byteLength = width * height * 4;
    if (!inputPbo || inputPbo.byteLength < byteLength) {
      if (inputPbo) {
        inputPbo.destroy();
        inputPbo = null;
      }
      const createdPbo = resources.createTrackedPbo(byteLength, () => {
        if (!inputPboPending && inputPbo === createdPbo) {
          inputPbo = null;
          createdPbo.destroy();
        }
      });
      inputPbo = createdPbo;
    } else {
      inputPbo.ledger.setPinned(true);
      inputPbo.ledger.touch();
    }
    const activePbo = inputPbo;
    textureLedger.pinForFrame(activePbo.ledger);
    inputPboPending = true;
    let sync: WebGLSync | null = null;
    try {
      resources.flushAllPendingClears();
      const fb = resources.getFramebuffer(unwrapTex(surface.tex!));
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, activePbo.buffer);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      if (sync) {
        await runtime.waitForAbortable(waitSyncObject(sync, signal), signal);
      }
      assertAlive("readSurfaceRgba8-readback");
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, activePbo.buffer);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst, 0, byteLength);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    } finally {
      if (sync) { try { gl.deleteSync(sync); } catch {} }
      inputPboPending = false;
      activePbo.ledger.setPinned(false);
    }
  }

  function getOutputCanvas(): OffscreenCanvas {
    return requiresCpuReadbackPresentation && readbackCanvas ? readbackCanvas : canvas;
  }

  function isCpuReadbackOutput(): boolean {
    return Boolean(requiresCpuReadbackPresentation && readbackCanvas);
  }

  function dispose(): void {
    for (const slot of readbackSlots) {
      if (slot.sync) { try { gl.deleteSync(slot.sync); } catch {} slot.sync = null; }
      slot.pending = false;
      if (slot.pbo) {
        slot.pbo.destroy();
        slot.pbo = null;
      }
    }
    if (packSurf8) { packSurf8.destroy(); packSurf8 = null; }
    if (packSurf16) { packSurf16.destroy(); packSurf16 = null; }
    if (inputPbo) {
      inputPboPending = false;
      inputPbo.destroy();
      inputPbo = null;
    }
    if (fenceChannel) {
      // Wake any awaiting fence waiters before closing ports so promises settle via `assertAlive()` instead of hanging.
      const pending = fenceResolvers.splice(0);
      try { fenceChannel.port1.close(); } catch {}
      try { fenceChannel.port2.close(); } catch {}
      fenceChannel = null;
      for (const resolve of pending) {
        try { resolve(); } catch {}
      }
    }
    readbackCanvas = null;
    readbackCtx = null;
    readbackImageData = null;
    readbackU32Scratch = null;
  }

  return {
    waitGpuIdle,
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
