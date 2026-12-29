import {
  classifyGpuProfile,
  detectDeviceMemoryGiB,
  detectWorkerPlatform,
} from "../../../../backend-policy.js";
import { createFatalGpuRenderError } from "../../../../wgsl-params.js";
import {
  GPU_TEXTURE_USAGE,
  getNavigatorGpu,
  getWebGpuContext,
  type GpuAdapter,
  type GpuCanvasContext,
  type GpuDevice,
  type GpuError,
  type GpuTextureFormat,
} from "../../../webgpu-types.js";
import type {
  BackendRuntimeDeps,
  CompositorBackendDriver,
  DirectCanvasTarget,
} from "../../backend-contract.js";
import {
  createDeviceLostError,
  type GpuInfo,
  type RenderTarget,
} from "../../types.js";
import { createWebGpuPipelines } from "./pipelines.js";
import { createWebGpuReadbackController } from "./readback.js";
import { createWebGpuResources, wrapView } from "./resources.js";

/**
 * Thin native WebGPU implementation facade for `CompositorBackend`.
 *
 * Composes:
 * - `./resources.ts`: sole tracked allocator (`device.createTexture`/`createBuffer`), encoder, rings & surface pool.
 * - `./pipelines.ts`: validated WGSL compilation, mipmaps, and draw primitives.
 * - `./readback.ts`: Sink B `cs_pack_buffer` double-buffered slots, CPU readback presentation & RGBA8 readback.
 */

export type CreateWebGpuBackendOptions = {
  readonly adapter?: GpuAdapter;
  readonly usedFallbackRequest?: boolean;
  readonly backendReason?: string;
};

export async function createWebGpuBackend(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  runtime: BackendRuntimeDeps,
  options?: CreateWebGpuBackendOptions,
): Promise<CompositorBackendDriver> {
  const gpu = getNavigatorGpu();
  if (!gpu) {
    throw new Error("WebGPU (navigator.gpu) is unavailable in this browser context (requires a Secure Context and WebGPU-capable browser).");
  }

  let adapter = options?.adapter ?? null;
  let usedFallbackRequest = options?.usedFallbackRequest === true;
  if (!adapter) {
    adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) {
      adapter = await gpu.requestAdapter({ forceFallbackAdapter: true });
      usedFallbackRequest = true;
    }
  }
  if (!adapter) {
    throw new Error("Failed to acquire a WebGPU adapter.");
  }

  const adapterInfo = adapter.info ?? {};
  const vendor = adapterInfo.vendor || "";
  const architecture = adapterInfo.architecture || "";
  const renderer = adapterInfo.description || adapterInfo.device || adapterInfo.architecture || adapterInfo.vendor || "WebGPU";
  const platform = detectWorkerPlatform();
  const profile = classifyGpuProfile({
    platform,
    vendor,
    architecture,
    renderer,
    ...(adapterInfo.description ? { description: adapterInfo.description } : {}),
    explicitFallback: Boolean(usedFallbackRequest || adapter.isFallbackAdapter),
    deviceMemoryGiB: detectDeviceMemoryGiB(),
  });
  const { isFallbackAdapter, hardwareAccelerated, constrainedGpu, requiresCpuReadbackPresentation } = profile;

  const desiredLimits: Record<string, number> = {};
  if (adapter.limits) {
    if (adapter.limits.maxTextureDimension2D) {
      desiredLimits.maxTextureDimension2D = Math.min(8192, adapter.limits.maxTextureDimension2D);
    }
    if (adapter.limits.maxBufferSize) {
      desiredLimits.maxBufferSize = Math.min(256 * 1024 * 1024, adapter.limits.maxBufferSize);
    }
  }
  let device: GpuDevice;
  try {
    device = await adapter.requestDevice({ requiredLimits: desiredLimits });
  } catch {
    device = await adapter.requestDevice();
  }

  const presentationFormat: GpuTextureFormat = typeof gpu.getPreferredCanvasFormat === "function"
    ? gpu.getPreferredCanvasFormat()
    : "bgra8unorm";
  // Defer binding `canvas.getContext("webgpu")` until startup pipelines compile so any WebGPU
  // initialization failure leaves `canvas` unbound for clean WebGL 2 fallback in `auto` mode.
  let ctx: GpuCanvasContext | null = null;
  let cleanupOnFail: (() => void) | null = null;
  try {
    let disposed = false;
    let deviceLost = false;
    let pendingGpuError: string | null = null;
    if (typeof device.addEventListener === "function") {
      device.addEventListener("uncapturederror", event => {
        try {
          const err = event?.error as { readonly message?: string } | undefined;
          const message = err?.message || String(err || event);
          if (pendingGpuError === null) pendingGpuError = message;
          console.error("[hypit:webgpu] uncaptured error:", message);
        } catch {}
      });
    }
    void device.lost.then(info => {
      deviceLost = true;
      if (!disposed && typeof onDeviceLost === "function") {
        onDeviceLost(info?.message || info?.reason || "device-lost");
      }
    });

    const isAlive = (): boolean => !disposed && !deviceLost;
    const assertAlive = (stage?: string): void => {
      if (!isAlive()) throw createDeviceLostError(stage);
    };
    const reportGpuError = (message: string): void => {
      if (pendingGpuError === null) pendingGpuError = message;
    };
    const consumeGpuError = (stage = "webgpu"): void => {
      if (pendingGpuError !== null) {
        const message = pendingGpuError;
        pendingGpuError = null;
        throw createFatalGpuRenderError(`WebGPU uncaptured error (${stage}): ${message}`);
      }
    };
    async function runValidatedGpuWork<T>(label: string, fn: () => T): Promise<T> {
      assertAlive(label);
      const hasScopes = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
      if (!hasScopes) {
        const result = fn();
        consumeGpuError(label);
        return result;
      }
      device.pushErrorScope!("validation");
      let result!: T;
      let scopePromise: Promise<GpuError | null>;
      try {
        result = fn();
      } finally {
        scopePromise = device.popErrorScope!();
      }
      const err = await scopePromise;
      if (err !== null) {
        throw createFatalGpuRenderError(`WebGPU validation error (${label}): ${err.message}`);
      }
      consumeGpuError(label);
      return result;
    }

    const resources = createWebGpuResources({
      device,
      requiresCpuReadbackPresentation,
      runtime,
      assertAlive,
    });
    const pipelines = createWebGpuPipelines({
      device,
      presentationFormat,
      platform,
      resources,
      isAlive,
    });
    cleanupOnFail = () => {
      if (disposed) return;
      disposed = true;
      pipelines.dispose();
      resources.dispose();
      try { ctx?.unconfigure(); } catch {}
      try { device.destroy(); } catch {}
    };
    await pipelines.warmStartupPipelines();

    const readback = createWebGpuReadbackController({
      device,
      canvas,
      requiresCpuReadbackPresentation,
      runtime,
      resources,
      assertAlive,
    });
    cleanupOnFail = () => {
      dispose();
    };

    function acquireScreenTarget(pixelW: number, pixelH: number): RenderTarget | null {
      if (requiresCpuReadbackPresentation || !ctx) return null;
      if (canvas.width !== pixelW) canvas.width = pixelW;
      if (canvas.height !== pixelH) canvas.height = pixelH;
      const screenTex = ctx.getCurrentTexture();
      return {
        tex: null,
        view: wrapView(screenTex.createView()),
        format: presentationFormat,
        isScreen: true,
      };
    }

    function createDirectCanvasTarget(targetCanvas: OffscreenCanvas, width: number, height: number): DirectCanvasTarget | null {
      if (requiresCpuReadbackPresentation) return null;
      const wgpuCtx = getWebGpuContext(targetCanvas);
      if (!wgpuCtx) return null;
      if (targetCanvas.width !== width) targetCanvas.width = width;
      if (targetCanvas.height !== height) targetCanvas.height = height;
      wgpuCtx.configure({
        device,
        format: presentationFormat,
        alphaMode: "premultiplied",
        usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
      });
      return {
        acquireTarget(w: number, h: number): RenderTarget {
          if (targetCanvas.width !== w) targetCanvas.width = w;
          if (targetCanvas.height !== h) targetCanvas.height = h;
          const dstTex = wgpuCtx.getCurrentTexture();
          return {
            tex: null,
            view: wrapView(dstTex.createView()),
            format: presentationFormat,
            isScreen: false,
          };
        },
        dispose(): void {
          try { wgpuCtx.unconfigure(); } catch {}
        },
      };
    }

    async function waitSubmittedWorkDone(): Promise<void> {
      resources.flush();
      if (typeof device?.queue?.onSubmittedWorkDone === "function") {
        await device.queue.onSubmittedWorkDone();
      }
      consumeGpuError("waitSubmittedWorkDone");
    }

    function getGpuInfo(): GpuInfo {
      return {
        backend: "webgpu",
        ...(options?.backendReason ? { backendReason: options.backendReason } : {}),
        vendor,
        architecture,
        renderer,
        hardwareAccelerated,
        isFallbackAdapter,
        constrainedGpu,
        requiresCpuReadbackPresentation,
        reservedWebGlContextSlots: 0,
      };
    }

    function dispose(): void {
      if (disposed) return;
      disposed = true;
      readback.dispose();
      pipelines.dispose();
      resources.dispose();
      try { ctx?.unconfigure(); } catch {}
      try { device.destroy(); } catch {}
    }

    const driver: CompositorBackendDriver = {
      kind: "webgpu",
      presentationFormat,
      maxTexSize: resources.maxTexSize,
      maxCubeSize: resources.maxCubeSize,
      hasFloat16Render: true,
      formatSpecificPrograms: true,
      canRenderDirectToScreen: !requiresCpuReadbackPresentation,
      supportsZeroCopyExternalVideo: true,
      requiresCpuReadbackPresentation,
      empty2dView: resources.empty2dView,
      emptyLutView: resources.emptyLutView,
      emptyU16View: resources.emptyU16View,

      isAlive,
      assertAlive,
      reportGpuError,
      consumeGpuError,
      runValidatedGpuWork,
      flush: resources.flush,
      discardPendingWork: resources.discardPendingWork,
      waitSubmittedWorkDone,
      getGpuInfo,
      dispose,

      createSurfaceTexture: resources.createSurfaceTexture,
      onBeforeSurfaceRelease: resources.onBeforeSurfaceRelease,
      onBeforeSurfacePoolClear: resources.onBeforeSurfacePoolClear,
      createPersistentTexture: resources.createPersistentTexture,
      uploadImage: resources.uploadImage,
      uploadFloatData: resources.uploadFloatData,
      uploadRgba16Data: resources.uploadRgba16Data,
      uploadLut3dData: resources.uploadLut3dData,
      uploadPlanarYuv: resources.uploadPlanarYuv,
      generateMipmaps: pipelines.generateMipmaps,
      copySurface: resources.copySurface,
      clearTarget: resources.clearTarget,
      flushPendingClear: resources.flushPendingClear,

      compileFragmentProgram: pipelines.compileFragmentProgram,
      compileFragmentProgramAsync: pipelines.compileFragmentProgramAsync,
      compileFragmentProgramsAsync: pipelines.compileFragmentProgramsAsync,
      compilePoly3dProgram: pipelines.compilePoly3dProgram,
      compilePoly3dProgramAsync: pipelines.compilePoly3dProgramAsync,
      runFragmentPass: pipelines.runFragmentPass,
      drawPoly3d: pipelines.drawPoly3d,
      drawQuad: pipelines.drawQuad,

      acquireScreenTarget,
      commitScreenPresentation: () => {},
      presentSurfaceViaCpuReadback: readback.presentSurfaceViaCpuReadback,
      presentExternalViaCpuReadback: readback.presentExternalViaCpuReadback,
      createDirectCanvasTarget,
      readSurfaceRgba8: readback.readSurfaceRgba8,
      getOutputCanvas: readback.getOutputCanvas,
      isCpuReadbackOutput: readback.isCpuReadbackOutput,
      startPackedReadback: readback.startPackedReadback,
      readPackedSlot: readback.readPackedSlot,
      discardPackedSlot: readback.discardPackedSlot,
    };

    if (!requiresCpuReadbackPresentation) {
      ctx = getWebGpuContext(canvas);
      if (!ctx) {
        throw new Error("Failed to acquire WebGPU canvas context.");
      }
      ctx.configure({
        device,
        format: presentationFormat,
        alphaMode: "premultiplied",
        usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
      });
    }

    return driver;
  } catch (err) {
    if (cleanupOnFail) {
      try { cleanupOnFail(); } catch {}
    } else {
      try { ctx?.unconfigure(); } catch {}
      try { device.destroy(); } catch {}
    }
    throw err;
  }
}
