import { createVideoImporter } from "./video-import.js";
import {
  computeGpuCacheBudgetBytes,
  decideCompositorBackend,
  detectWorkerPlatform,
  preselectBackendBeforeWebGpu,
  type BackendPolicyWebGpuProbe,
  type CompositorBackendPreference,
  type HostGpuDriverInfo,
} from "../../backend-policy.js";
import { probeBrowserWebGl2Identity } from "../webgl2-probe.js";
import { getNavigatorGpu, type GpuAdapter } from "../webgpu-types.js";
import type {
  BackendRuntimeDeps,
  BackendTexture,
  CompositorBackend,
  CompositorBackendDriver,
  CompositorBackendRuntimeHooks,
  CreatePersistentTextureInput,
} from "./backend-contract.js";
import { createWebGpuBackend, type CreateWebGpuBackendOptions } from "./backends/webgpu/index.js";
import { createTextureLedgerController } from "./gpu-ledger.js";
import { createSurfacePool } from "./surface-pool.js";
import { renderableFormat } from "./types.js";

/**
 * Single owner of compositor backend instantiation (`webgpu` vs lazy-loaded `webgl2`)
 * and Layer 2 ownership of `GpuTextureLedger` + `SurfacePool`.
 *
 * Isolation guarantees:
 * - When `webgl2` is selected (explicitly or via pre-WebGPU policy on Windows Intel / no WebGPU),
 *   `navigator.gpu` is NEVER touched (zero Dawn / D3D12 initialization).
 * - When `webgpu` is selected, `./picture-webgl2-backend.js` and `naga_bg.wasm` are NEVER fetched
 *   or parsed (zero bundle / runtime overhead on the native WebGPU path).
 * - WebGPU defers `canvas.getContext("webgpu")` until after startup pipeline compilation so any
 *   initialization failure in `auto` mode leaves `canvas` unbound for clean WebGL 2 fallback.
 */

export type CreateCompositorBackendOptions = {
  readonly preferredBackend?: CompositorBackendPreference;
  readonly hostGpuDriverInfo?: HostGpuDriverInfo | null;
};

type WebGl2BackendModule = typeof import("./backends/webgl2/index.js");

let webgl2ModulePromise: Promise<WebGl2BackendModule> | null = null;

function loadWebGl2BackendModule(): Promise<WebGl2BackendModule> {
  if (!webgl2ModulePromise) {
    // Externalized lazy chunk rewritten by `build-browser-runtime.mjs` (`externalizeWebGl2BackendPlugin`)
    // to `./picture-webgl2-backend.js` — stays strictly typechecked in TS while never bundling into WebGPU runtime.
    // Clearing the cached promise on rejection prevents permanent poisoning after a transient fetch error.
    webgl2ModulePromise = import("./backends/webgl2/index.js").catch((err: unknown) => {
      webgl2ModulePromise = null;
      throw err;
    });
  }
  return webgl2ModulePromise;
}

async function mountDriverWithLayer2Pool(
  hooks: CompositorBackendRuntimeHooks,
  createDriver: (runtime: BackendRuntimeDeps) => Promise<CompositorBackendDriver>,
): Promise<CompositorBackend> {
  let constrainedGpu = false;
  const ledgerCtrl = createTextureLedgerController({
    getBudgetBytes: () => {
      const spec = hooks.getBudgetCanvasSpec();
      return computeGpuCacheBudgetBytes({
        width: spec.width,
        height: spec.height,
        linear: spec.linear,
        constrainedGpu,
      });
    },
  });
  let driver: CompositorBackendDriver;
  try {
    driver = await createDriver({
      ...hooks,
      textureLedger: ledgerCtrl.textureLedger,
    });
  } catch (err) {
    ledgerCtrl.clearAllLedgerState();
    throw err;
  }
  constrainedGpu = Boolean(driver.getGpuInfo().constrainedGpu);
  const surfacePool = createSurfacePool({
    maxTexSize: driver.maxTexSize,
    hasFloat16Render: driver.hasFloat16Render,
    textureLedger: ledgerCtrl.textureLedger,
    ledgerCtrl,
    ...(hooks.onFloat16Surface ? { onFloat16Surface: hooks.onFloat16Surface } : {}),
    isAlive: driver.isAlive,
    assertAlive: driver.assertAlive,
    createSurfaceTexture: driver.createSurfaceTexture,
    ...(driver.onBeforeSurfaceRelease ? { onBeforeRelease: driver.onBeforeSurfaceRelease } : {}),
    ...(driver.onBeforeSurfacePoolClear ? { onBeforeClear: driver.onBeforeSurfacePoolClear } : {}),
  });

  let warnedFloat16Fallback = false;
  function createPersistentTexture(input: CreatePersistentTextureInput): BackendTexture {
    const format = input.renderable === true ? renderableFormat(input.format, driver.hasFloat16Render) : input.format;
    if (format === input.format) return driver.createPersistentTexture(input);
    if (!warnedFloat16Fallback) {
      warnedFloat16Fallback = true;
      console.warn(`[hypit:${driver.kind}] float16 render targets are unavailable; renderable rgba16float textures use ${format}.`);
    }
    return driver.createPersistentTexture({ ...input, format });
  }

  const videoImporter = createVideoImporter(driver, ledgerCtrl.textureLedger, createPersistentTexture);

  return {
    kind: driver.kind,
    presentationFormat: driver.presentationFormat,
    maxTexSize: driver.maxTexSize,
    maxCubeSize: driver.maxCubeSize,
    hasFloat16Render: driver.hasFloat16Render,
    requiresCpuReadbackPresentation: driver.requiresCpuReadbackPresentation,
    textureLedger: ledgerCtrl.textureLedger,
    empty2dView: driver.empty2dView,
    emptyLutView: driver.emptyLutView,
    emptyU16View: driver.emptyU16View,

    isAlive: driver.isAlive,
    assertAlive: driver.assertAlive,
    needsExternalVideoBt709AppleUndo: driver.needsExternalVideoBt709AppleUndo,
    reportGpuError: driver.reportGpuError,
    consumeGpuError: driver.consumeGpuError,
    runValidatedGpuWork: driver.runValidatedGpuWork,
    beginFrame: () => surfacePool.beginFrame(),
    endFrame: () => {
      driver.onDriverEndFrame?.();
      surfacePool.endFrame();
    },
    flush: driver.flush,
    discardPendingWork: driver.discardPendingWork,
    waitSubmittedWorkDone: driver.waitSubmittedWorkDone,
    getGpuInfo: driver.getGpuInfo,
    dispose: () => {
      videoImporter.releaseImportedVideo();
      surfacePool.dispose();
      driver.dispose();
      ledgerCtrl.clearAllLedgerState();
    },

    acquireSurface: surfacePool.acquireSurface,
    releaseSurface: surfacePool.releaseSurface,
    clearSurfacePool: surfacePool.clearSurfacePool,
    createPersistentTexture,
    uploadImage: driver.uploadImage,
    ...videoImporter,
    uploadFloatData: driver.uploadFloatData,
    uploadRgba16Data: driver.uploadRgba16Data,
    uploadLut3dData: driver.uploadLut3dData,
    uploadPlanarYuv: driver.uploadPlanarYuv,
    generateMipmaps: driver.generateMipmaps,
    copySurface: driver.copySurface,
    clearTarget: driver.clearTarget,
    flushPendingClear: driver.flushPendingClear,

    compileFragmentProgram: driver.compileFragmentProgram,
    compileFragmentProgramAsync: driver.compileFragmentProgramAsync,
    compileFragmentProgramsAsync: driver.compileFragmentProgramsAsync,
    compilePoly3dProgram: driver.compilePoly3dProgram,
    compilePoly3dProgramAsync: driver.compilePoly3dProgramAsync,
    runFragmentPass: driver.runFragmentPass,
    drawPoly3d: driver.drawPoly3d,
    drawQuad: driver.drawQuad,

    acquireScreenTarget: driver.acquireScreenTarget,
    commitScreenPresentation: driver.commitScreenPresentation,
    createDirectCanvasTarget: driver.createDirectCanvasTarget,
    readSurfaceRgba8: driver.readSurfaceRgba8,
    startPackedReadback: driver.startPackedReadback,
    readPackedSlot: driver.readPackedSlot,
    discardPackedSlot: driver.discardPackedSlot,
  };
}

async function instantiateWebGl2(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  hooks: CompositorBackendRuntimeHooks,
  reason: string,
): Promise<CompositorBackend> {
  const mod = await loadWebGl2BackendModule();
  return mountDriverWithLayer2Pool(hooks, runtime =>
    mod.createWebGl2Backend(canvas, onDeviceLost, runtime, { backendReason: reason }),
  );
}

async function instantiateWebGpu(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  hooks: CompositorBackendRuntimeHooks,
  options: CreateWebGpuBackendOptions,
): Promise<CompositorBackend> {
  return mountDriverWithLayer2Pool(hooks, runtime =>
    createWebGpuBackend(canvas, onDeviceLost, runtime, options),
  );
}

/** Sole WebGPU adapter request sequence: high-performance hardware first, then the software fallback adapter. */
async function requestWebGpuAdapter(
  request: (options: { readonly powerPreference?: string; readonly forceFallbackAdapter?: boolean }) => Promise<GpuAdapter | null>,
): Promise<{ readonly adapter: GpuAdapter | null; readonly usedFallbackRequest: boolean }> {
  const preferred = await request({ powerPreference: "high-performance" });
  if (preferred) return { adapter: preferred, usedFallbackRequest: false };
  return { adapter: await request({ forceFallbackAdapter: true }), usedFallbackRequest: true };
}

export async function createCompositorBackend(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  runtime: CompositorBackendRuntimeHooks,
  options?: CreateCompositorBackendOptions,
): Promise<CompositorBackend> {
  const preferredBackend = options?.preferredBackend ?? "auto";
  const hostGpuDriverInfo = options?.hostGpuDriverInfo ?? null;
  const platform = detectWorkerPlatform();

  // On Windows in auto mode, probe the WebGL 2 renderer BEFORE touching navigator.gpu so single-GPU
  // Intel iGPUs and Intel-bound dual-GPU laptops route straight to WebGL 2 without loading igd12*.dll.
  let webglIdentity: { readonly vendor: string | null; readonly renderer: string | null } = {
    vendor: null,
    renderer: null,
  };
  let webglProbed = false;
  const ensureWebGl2Identity = (): { readonly vendor: string | null; readonly renderer: string | null } => {
    if (!webglProbed) {
      webglProbed = true;
      const probed = probeBrowserWebGl2Identity();
      webglIdentity = { vendor: probed.vendor, renderer: probed.renderer };
    }
    return webglIdentity;
  };
  if (preferredBackend === "auto" && platform === "win32") {
    ensureWebGl2Identity();
  }

  const hasNavigatorGpuProp = typeof navigator !== "undefined" && "gpu" in navigator;
  const early = preselectBackendBeforeWebGpu({
    preferredBackend,
    platform,
    hostGpuDriverInfo,
    webglVendor: webglIdentity.vendor,
    webglRenderer: webglIdentity.renderer,
    hasNavigatorGpu: hasNavigatorGpuProp,
  });
  if (early?.backend === "webgl2") {
    return instantiateWebGl2(canvas, onDeviceLost, runtime, early.reason);
  }
  if (early?.backend === "webgpu") {
    const gpu = getNavigatorGpu();
    if (!gpu) {
      throw new Error("WebGPU (navigator.gpu) is unavailable in this browser context (requires a Secure Context and WebGPU-capable browser).");
    }
    const { adapter, usedFallbackRequest } = await requestWebGpuAdapter(options => gpu.requestAdapter(options));
    if (!adapter) throw new Error("Failed to acquire a WebGPU adapter.");
    return instantiateWebGpu(canvas, onDeviceLost, runtime, { gpu, adapter, usedFallbackRequest, backendReason: early.reason });
  }

  // Only now touch navigator.gpu (guaranteed zero WebGPU access on any preselected WebGL 2 route)
  const gpu = getNavigatorGpu();
  if (!gpu) {
    return instantiateWebGl2(canvas, onDeviceLost, runtime, "no-navigator-gpu");
  }

  const { adapter, usedFallbackRequest } = await requestWebGpuAdapter(
    options => gpu.requestAdapter(options).catch(() => null),
  );

  const webGpuProbe: BackendPolicyWebGpuProbe | null = adapter
    ? {
        ...(adapter.info?.vendor ? { vendor: adapter.info.vendor } : {}),
        ...(adapter.info?.architecture ? { architecture: adapter.info.architecture } : {}),
        ...(adapter.info?.device ? { device: adapter.info.device } : {}),
        ...(adapter.info?.description ? { description: adapter.info.description } : {}),
        isFallbackAdapter: Boolean(usedFallbackRequest || adapter.isFallbackAdapter),
      }
    : null;

  if (webGpuProbe?.isFallbackAdapter && !webglProbed) {
    ensureWebGl2Identity();
  }

  const decision = decideCompositorBackend({
    preferredBackend,
    platform,
    hostGpuDriverInfo,
    webglVendor: webglIdentity.vendor,
    webglRenderer: webglIdentity.renderer,
    hasNavigatorGpu: true,
    webGpuProbe,
  });

  if (decision.backend === "webgl2" || !adapter) {
    return instantiateWebGl2(canvas, onDeviceLost, runtime, decision.reason);
  }

  try {
    return await instantiateWebGpu(canvas, onDeviceLost, runtime, {
      gpu,
      adapter,
      usedFallbackRequest,
      backendReason: decision.reason,
    });
  } catch {
    return instantiateWebGl2(canvas, onDeviceLost, runtime, "webgpu-init-failed-fallback");
  }
}
