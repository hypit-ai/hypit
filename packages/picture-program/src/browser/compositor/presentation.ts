import { wgslRgbaPackSource } from "../../builtin-shaders.js";
import type { PictureRect } from "../../picture-space.js";
import { mat4Identity } from "../../space-math.js";
import {
  isOpaqueVideoSource,
  surfTarget,
  type BackendFragmentProgram,
  type BackendTexture,
  type BackendTextureFormat,
  type BackendTextureView,
  type CompositorBackend,
  type DirectCanvasTarget,
  type PresentSurfaceOptions,
} from "./backend-contract.js";
import { computeRootOutputDimensions } from "./frame-overrides.js";
import type { TextureLedgerHandle } from "./gpu-ledger.js";
import {
  extractMediaSourceDimensions,
  packInternalPackUniforms,
  unpremultiplyRgbaBytesInPlace,
} from "./quad-geometry.js";
import type { CompositorSessionMetrics } from "./session-metrics.js";
import {
  OFFSCREEN_FORMAT,
  type CompositorHostDeps,
  type CompositorSurface,
  type RenderTarget,
  type VideoSourceLike,
} from "./types.js";

/**
 * Single backend-agnostic Layer 2 owner of:
 * 1. Root surface presentation (`presentSurface`) via shared `wgslRgbaPackSource` + `drawQuad`
 * 2. Direct external media/video presentation (`presentExternalSource`)
 * 3. `canvas-leaf` `context.input(name)` GPU->OffscreenCanvas materialization and `ownerNodeId` cache
 *
 * Calls ONLY minimal hardware primitives on `CompositorBackend`, eliminating duplicated
 * presentation/materialization logic and `CompositorHostDeps` coupling from Layer 4 drivers.
 */

type CachedCanvasInput =
  | {
      readonly mode: "direct";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly target: DirectCanvasTarget;
      width: number;
      height: number;
      readonly ledger: TextureLedgerHandle;
    }
  | {
      readonly mode: "2d";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly ctx: OffscreenCanvasRenderingContext2D;
      imageData: ImageData | null;
      width: number;
      height: number;
      readonly ledger: TextureLedgerHandle;
    };

export type CompositorPresentation = {
  presentSurface(surf: CompositorSurface, opts: PresentSurfaceOptions): Promise<void>;
  presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity?: number): boolean;
  materializeSurfaceToCanvas(
    key: string,
    ownerNodeId: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    signal: AbortSignal | undefined,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
  ): Promise<OffscreenCanvas>;
  getOutputCanvas(): OffscreenCanvas;
  isCpuReadbackOutput(): boolean;
  invalidateCanvasInputs(ownerNodeId?: string): void;
  dispose(): void;
};

export function createCompositorPresentation(
  canvas: OffscreenCanvas,
  gpu: CompositorBackend,
  host: CompositorHostDeps,
  metrics: CompositorSessionMetrics,
): CompositorPresentation {
  const packPrograms = new Map<string, BackendFragmentProgram>();
  const packUniforms = new Float32Array(8);
  let externalUploadTex: BackendTexture | null = null;
  const canvasInputCanvases = new Map<string, CachedCanvasInput>();
  // Headless / software 2D OffscreenCanvas readback presentation (owned in Layer 2 and accounted in `GpuTextureLedger`).
  let readbackCanvas: OffscreenCanvas | null = null;
  let readbackCtx: OffscreenCanvasRenderingContext2D | null = null;
  let readbackImageData: ImageData | null = null;
  let readbackCanvasLedger: TextureLedgerHandle | null = null;
  // Latches false on the first `createDirectCanvasTarget() === null` (e.g. WebGL 2) so we never
  // allocate a throwaway OffscreenCanvas on every frame probing for direct presentation.
  let directCanvasSupported = !gpu.requiresCpuReadbackPresentation;

  function ensureReadbackCanvas(w: number, h: number): {
    readonly canvas: OffscreenCanvas;
    readonly ctx: OffscreenCanvasRenderingContext2D;
    readonly imageData: ImageData;
  } {
    const bytes = Math.max(1, w) * Math.max(1, h) * 4;
    if (!readbackCanvas) {
      readbackCanvas = new OffscreenCanvas(w, h);
      readbackCtx = readbackCanvas.getContext("2d", { willReadFrequently: true });
      readbackCanvasLedger = gpu.textureLedger.register({
        bytes,
        pinned: true,
        evict: () => {},
      });
    }
    if (readbackCanvas.width !== w || readbackCanvas.height !== h) {
      readbackCanvas.width = w;
      readbackCanvas.height = h;
      readbackImageData = null;
      readbackCanvasLedger?.resize(bytes);
    } else {
      readbackCanvasLedger?.touch();
    }
    gpu.textureLedger.pinForFrame(readbackCanvasLedger);
    if (!readbackImageData) {
      readbackImageData = readbackCtx!.createImageData(w, h);
    }
    return { canvas: readbackCanvas, ctx: readbackCtx!, imageData: readbackImageData };
  }

  function disposeReadbackCanvas(): void {
    readbackCanvasLedger?.remove();
    readbackCanvasLedger = null;
    if (readbackCanvas) {
      readbackCanvas.width = 0;
      readbackCanvas.height = 0;
      readbackCanvas = null;
    }
    readbackCtx = null;
    readbackImageData = null;
  }

  function getOutputCanvas(): OffscreenCanvas {
    return gpu.requiresCpuReadbackPresentation && readbackCanvas ? readbackCanvas : canvas;
  }

  function isCpuReadbackOutput(): boolean {
    return Boolean(gpu.requiresCpuReadbackPresentation && readbackCanvas);
  }

  function getPackProgram(format: BackendTextureFormat): BackendFragmentProgram {
    const key = gpu.formatSpecificPrograms ? format : "any";
    let prog = packPrograms.get(key);
    if (!prog) {
      prog = gpu.compileFragmentProgram({
        label: `rgbaPack:${key}`,
        wgsl: wgslRgbaPackSource,
        vsEntry: "vs_full",
        fsEntry: "fs_pack",
        format,
        hasUniform0: true,
        textures: [{ binding: 1, sampleType: "unfilterable-float" }],
        blend: "none",
      });
      packPrograms.set(key, prog);
    }
    return prog;
  }

  function runOutputPack(
    target: RenderTarget,
    width: number,
    height: number,
    srcView: BackendTextureView,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
    displayTransform: number,
    ditherStep: number,
  ): void {
    packInternalPackUniforms(packUniforms, bgRgba, alphaMode, encodeSrgb, displayTransform, ditherStep);
    gpu.runFragmentPass({
      program: getPackProgram(target.format),
      target,
      width,
      height,
      uniforms0: packUniforms,
      textures: [{ binding: 1, view: srcView }],
      clear: [0, 0, 0, 0],
    });
  }

  async function presentSurface(surf: CompositorSurface, opts: PresentSurfaceOptions): Promise<void> {
    const {
      width,
      height,
      region,
      bgRgba,
      workingBgRgba,
      rootIsLinear,
      straightAlpha,
      displayTransform,
      ditherStep8,
      signal,
    } = opts;
    const finishToTarget = (destTarget: RenderTarget): void => {
      if (rootIsLinear) {
        runOutputPack(
          destTarget,
          width,
          height,
          surf.view!,
          workingBgRgba,
          straightAlpha ? 2 : 0,
          true,
          displayTransform,
          ditherStep8,
        );
      } else {
        gpu.clearTarget(destTarget, bgRgba);
        gpu.drawQuad(destTarget, region, width, height, surf.view!, region, mat4Identity(), 1, null, 0);
      }
    };
    if (gpu.requiresCpuReadbackPresentation) {
      const presentSurf = gpu.acquireSurface(width, height, region, OFFSCREEN_FORMAT);
      try {
        finishToTarget(surfTarget(presentSurf));
        const { ctx, imageData } = ensureReadbackCanvas(width, height);
        await gpu.readSurfaceRgba8(presentSurf, imageData.data, signal);
        if (straightAlpha) unpremultiplyRgbaBytesInPlace(imageData.data);
        ctx.putImageData(imageData, 0, 0);
      } finally {
        gpu.releaseSurface(presentSurf);
      }
      return;
    }
    const screenTarget = gpu.acquireScreenTarget(width, height)!;
    finishToTarget(screenTarget);
    gpu.commitScreenPresentation();
  }

  function deleteExternalUploadTex(immediate = false): void {
    if (!externalUploadTex) return;
    const old = externalUploadTex;
    externalUploadTex = null;
    old.destroy(immediate);
  }

  function presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity = 1): boolean {
    gpu.assertAlive("presentExternalSource-enter");
    if (!source) return false;
    const { width: srcW, height: srcH } = extractMediaSourceDimensions(source);
    if (srcW <= 0 || srcH <= 0) return false;
    const state = host.getState();
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
    const { pixelW, pixelH } = computeRootOutputDimensions(canvasW, canvasH, outputDensity);
    if (gpu.requiresCpuReadbackPresentation) {
      const { ctx } = ensureReadbackCanvas(pixelW, pixelH);
      ctx.globalCompositeOperation = "copy";
      ctx.drawImage(source as CanvasImageSource, 0, 0, pixelW, pixelH);
      return true;
    }
    const screenTarget = gpu.acquireScreenTarget(pixelW, pixelH)!;
    const canvasRegion: PictureRect = { x: 0, y: 0, width: canvasW, height: canvasH };
    gpu.clearTarget(screenTarget, [0, 0, 0, 0]);
    const canImportExt = typeof VideoFrame === "function"
      && source instanceof VideoFrame
      && isOpaqueVideoSource(source);
    if (canImportExt) {
      gpu.drawQuad(screenTarget, canvasRegion, pixelW, pixelH, null, canvasRegion, mat4Identity(), 1, null, 0, "none", null, 0, source);
      gpu.flush();
      gpu.commitScreenPresentation();
    } else {
      if (!externalUploadTex || externalUploadTex.width !== srcW || externalUploadTex.height !== srcH) {
        deleteExternalUploadTex();
        externalUploadTex = gpu.createPersistentTexture({
          width: srcW,
          height: srcH,
          format: OFFSCREEN_FORMAT,
          evict: () => deleteExternalUploadTex(),
        });
      } else {
        externalUploadTex.ledger.touch();
      }
      externalUploadTex.ledger.setPinned(true);
      try {
        gpu.uploadImage(externalUploadTex, source as VideoSourceLike, { opaque: isOpaqueVideoSource(source) });
        gpu.drawQuad(screenTarget, canvasRegion, pixelW, pixelH, externalUploadTex.view, canvasRegion, mat4Identity(), 1, null, 0, "none");
        gpu.flush();
        gpu.commitScreenPresentation();
      } finally {
        externalUploadTex.ledger.setPinned(false);
      }
    }
    gpu.assertAlive("presentExternalSource-commit");
    return true;
  }

  function disposeCanvasInputEntry(entry: CachedCanvasInput): void {
    entry.ledger.remove();
    if (entry.mode === "direct") {
      entry.target.dispose();
    } else {
      entry.imageData = null;
    }
    entry.canvas.width = 0;
    entry.canvas.height = 0;
  }

  function invalidateCanvasInputs(ownerNodeId?: string): void {
    if (ownerNodeId === undefined) {
      for (const entry of canvasInputCanvases.values()) disposeCanvasInputEntry(entry);
      canvasInputCanvases.clear();
      return;
    }
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (entry.ownerNodeId !== ownerNodeId) continue;
      canvasInputCanvases.delete(k);
      disposeCanvasInputEntry(entry);
    }
  }

  async function materializeSurfaceToCanvas(
    key: string,
    ownerNodeId: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    signal: AbortSignal | undefined,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
  ): Promise<OffscreenCanvas> {
    gpu.assertAlive("materializeSurfaceToCanvas-enter");
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);

    let probeCanvasFor2dFallback: OffscreenCanvas | null = null;
    if (directCanvasSupported) {
      let entry = canvasInputCanvases.get(key);
      if (!entry || entry.mode !== "direct") {
        const c = new OffscreenCanvas(width, height);
        const directTarget = gpu.createDirectCanvasTarget(c, width, height);
        if (directTarget) {
          if (entry) disposeCanvasInputEntry(entry);
          const ledger = gpu.textureLedger.register({
            bytes: width * height * 4,
            evict: () => {
              const cur = canvasInputCanvases.get(key);
              if (cur && cur === entry) {
                canvasInputCanvases.delete(key);
                disposeCanvasInputEntry(cur);
              }
            },
          });
          entry = { mode: "direct", ownerNodeId, canvas: c, target: directTarget, width, height, ledger };
          canvasInputCanvases.set(key, entry);
          gpu.textureLedger.enforceBudget(ledger);
        } else {
          directCanvasSupported = false;
          probeCanvasFor2dFallback = c;
        }
      }
      if (entry && entry.mode === "direct") {
        entry.ownerNodeId = ownerNodeId;
        if (entry.width !== width || entry.height !== height) {
          entry.width = width;
          entry.height = height;
          entry.ledger.resize(width * height * 4);
        } else {
          entry.ledger.touch();
        }
        gpu.textureLedger.pinForFrame(entry.ledger);
        const dstTarget = entry.target.acquireTarget(width, height);
        const r = surface.region || { x: 0, y: 0, width, height };
        if (encodeSrgb && !surface.externalSource) {
          runOutputPack(dstTarget, width, height, surface.view!, [0, 0, 0, 0], 2, true, 0, 0);
        } else {
          gpu.clearTarget(dstTarget, [0, 0, 0, 0]);
          if (surface.externalSource) {
            gpu.drawQuad(dstTarget, r, width, height, null, r, mat4Identity(), 1, null, 0, "none", null, surface.uvRot || 0, surface.externalSource);
          } else {
            gpu.drawQuad(dstTarget, r, width, height, surface.view!, r, mat4Identity(), 1, null, 0, "none");
          }
        }
        gpu.flush();
        return entry.canvas;
      }
    }

    // CPU / PBO readback path (WebGL 2 & headless software presentation)
    metrics.stats.canvasInputCpuReadbacks += 1;
    let owned: CompositorSurface | null = null;
    const srcSurf = surface.externalSource ? (owned = materializeExternal(surface)) : surface;
    const unpacked = gpu.acquireSurface(width, height, srcSurf.region, OFFSCREEN_FORMAT);
    let existing = canvasInputCanvases.get(key);
    let entry: Extract<CachedCanvasInput, { readonly mode: "2d" }>;
    if (!existing || existing.mode !== "2d") {
      if (existing) disposeCanvasInputEntry(existing);
      const c = probeCanvasFor2dFallback ?? new OffscreenCanvas(width, height);
      probeCanvasFor2dFallback = null;
      const ledger = gpu.textureLedger.register({
        bytes: width * height * 4,
        evict: () => {
          const cur = canvasInputCanvases.get(key);
          if (cur && cur === entry) {
            canvasInputCanvases.delete(key);
            disposeCanvasInputEntry(cur);
          }
        },
      });
      entry = {
        mode: "2d",
        ownerNodeId,
        canvas: c,
        ctx: c.getContext("2d", { willReadFrequently: true })!,
        imageData: null,
        width: 0,
        height: 0,
        ledger,
      };
      canvasInputCanvases.set(key, entry);
      gpu.textureLedger.enforceBudget(ledger);
    } else {
      if (probeCanvasFor2dFallback) {
        probeCanvasFor2dFallback.width = 0;
        probeCanvasFor2dFallback.height = 0;
        probeCanvasFor2dFallback = null;
      }
      entry = existing;
      entry.ledger.touch();
    }
    entry.ownerNodeId = ownerNodeId;
    gpu.textureLedger.pinForFrame(entry.ledger);
    try {
      runOutputPack(surfTarget(unpacked), width, height, srcSurf.view!, [0, 0, 0, 0], 1, encodeSrgb, 0, 0);
      if (entry.width !== width || entry.height !== height || !entry.imageData) {
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.width = width;
        entry.height = height;
        entry.imageData = entry.ctx.createImageData(width, height);
        entry.ledger.resize(width * height * 4);
      }
      await gpu.readSurfaceRgba8(unpacked, entry.imageData.data, signal);
      entry.ctx.putImageData(entry.imageData, 0, 0);
      return entry.canvas;
    } finally {
      gpu.releaseSurface(unpacked);
      if (owned) gpu.releaseSurface(owned);
    }
  }

  function dispose(): void {
    invalidateCanvasInputs();
    disposeReadbackCanvas();
    deleteExternalUploadTex(true);
    for (const prog of packPrograms.values()) prog.destroy?.();
    packPrograms.clear();
  }

  return {
    presentSurface,
    presentExternalSource,
    materializeSurfaceToCanvas,
    getOutputCanvas,
    isCpuReadbackOutput,
    invalidateCanvasInputs,
    dispose,
  };
}
