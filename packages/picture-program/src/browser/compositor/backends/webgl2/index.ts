import {
  classifyGpuProfile,
  detectDeviceMemoryGiB,
  detectWorkerPlatform,
} from "../../../../backend-policy.js";
import { createFatalGpuRenderError } from "../../../../wgsl-params.js";
import type {
  BackendRuntimeDeps,
  CompositorBackendDriver,
} from "../../backend-contract.js";
import {
  OFFSCREEN_FORMAT,
  createDeviceLostError,
  type GpuInfo,
} from "../../types.js";
import { createWebGl2Pipelines } from "./pipelines.js";
import { createWebGl2ReadbackController } from "./readback.js";
import { createWebGl2Resources } from "./resources.js";
import { ensureNagaTranslatorReady } from "./wgsl-to-glsl.js";

/**
 * Thin native WebGL 2 implementation facade for `CompositorBackend`,
 * powered directly by `WebGL2RenderingContext` + `naga-wasm`.
 *
 * Composes:
 * - `./resources.ts`: sole tracked allocator (`gl.createTexture`/`createBuffer`), FBOs, UBOs, screen backbuffer & surface pool.
 * - `./pipelines.ts`: WGSL->GLSL ES 3.00 compilation, VAOs, programs, and draw primitives.
 * - `./readback.ts`: Sink B double-buffered 8-bit/16-bit PBO readback, CPU readback presentation & RGBA8 readback.
 *
 * Coordinate convention:
 * - `naga-wasm` emits `gl_Position.yz = vec2(-gl_Position.y, gl_Position.z * 2.0 - gl_Position.w)`
 *   on every translated vertex shader (`adjustCoordinateSpace: true`).
 * - Every offscreen FBO and texture lives natively in top-down WebGPU orientation.
 * - Final screen presentation performs a single hardware Y-flipped `gl.blitFramebuffer` copy
 *   from the top-down `screenBackbuffer` FBO into the default bottom-up WebGL 2 backbuffer.
 */

export type CreateWebGl2BackendOptions = {
  readonly wasmUrl?: string | URL;
  readonly backendReason?: string;
};

export async function createWebGl2Backend(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  runtime: BackendRuntimeDeps,
  options?: CreateWebGl2BackendOptions,
): Promise<CompositorBackendDriver> {
  await ensureNagaTranslatorReady(options?.wasmUrl);

  const rawGl = canvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
    failIfMajorPerformanceCaveat: false,
  });
  if (!rawGl) {
    throw new Error("Failed to acquire a WebGL 2 context on OffscreenCanvas.");
  }
  const gl: WebGL2RenderingContext = rawGl;

  // Enable float16 / float32 color buffer and anisotropic extensions up front
  const extFloatBuf = gl.getExtension("EXT_color_buffer_float");
  const extHalfFloatBuf = gl.getExtension("EXT_color_buffer_half_float");
  gl.getExtension("OES_texture_float_linear");
  const extAniso = gl.getExtension("EXT_texture_filter_anisotropic");
  const maxAniso = extAniso
    ? Math.min(8, Number(gl.getParameter(extAniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1)
    : 1;

  const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
  const rawVendor = debugExt ? String(gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) || "") : "";
  const rawRenderer = debugExt ? String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) || "") : "";
  const vendor = rawVendor || String(gl.getParameter(gl.VENDOR) || "");
  const renderer = rawRenderer || String(gl.getParameter(gl.RENDERER) || "WebGL 2");
  const platform = detectWorkerPlatform();
  const profile = classifyGpuProfile({
    platform,
    vendor,
    architecture: "webgl2",
    renderer,
    deviceMemoryGiB: detectDeviceMemoryGiB(),
  });
  const { isFallbackAdapter, hardwareAccelerated, constrainedGpu, requiresCpuReadbackPresentation } = profile;
  const hasFloat16Render = Boolean(extFloatBuf || extHalfFloatBuf);

  // Baseline static GL state
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.STENCIL_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.SCISSOR_TEST);
  gl.colorMask(true, true, true, true);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

  let disposed = false;
  let contextLost = false;
  let pendingGpuError: string | null = null;
  const onContextLost = (event: Event): void => {
    try { event.preventDefault(); } catch {}
    contextLost = true;
    if (!disposed && typeof onDeviceLost === "function") {
      onDeviceLost("webglcontextlost");
    }
  };
  canvas.addEventListener("webglcontextlost", onContextLost);

  const isAlive = (): boolean => !disposed && !contextLost && !gl.isContextLost();
  const assertAlive = (stage?: string): void => {
    if (!isAlive()) throw createDeviceLostError(stage);
  };
  const reportGpuError = (message: string): void => {
    if (pendingGpuError === null) pendingGpuError = message;
  };
  const consumeGpuError = (stage = "webgl2"): void => {
    if (pendingGpuError !== null) {
      const message = pendingGpuError;
      pendingGpuError = null;
      throw createFatalGpuRenderError(`WebGL 2 error (${stage}): ${message}`);
    }
  };
  function drainGlErrors(): number[] {
    const errors: number[] = [];
    for (let i = 0; i < 16; i += 1) {
      const code = gl.getError();
      if (code === gl.NO_ERROR) break;
      errors.push(code);
    }
    return errors;
  }
  async function runValidatedGpuWork<T>(label: string, fn: () => T): Promise<T> {
    assertAlive(label);
    drainGlErrors();
    const result = fn();
    const errs = drainGlErrors();
    if (errs.length > 0) {
      const formatted = errs.map(code => `0x${code.toString(16)}`).join(", ");
      reportGpuError(`gl.getError() returned ${formatted}`);
    }
    consumeGpuError(label);
    return result;
  }

  let resources: ReturnType<typeof createWebGl2Resources> | null = null;
  let pipelines: ReturnType<typeof createWebGl2Pipelines> | null = null;
  let readback: ReturnType<typeof createWebGl2ReadbackController> | null = null;

  try {
    resources = createWebGl2Resources({
      gl,
      canvas,
      hasFloat16Render,
      extAniso,
      maxAniso,
      requiresCpuReadbackPresentation,
      runtime,
    });
    pipelines = createWebGl2Pipelines({
      gl,
      platform,
      resources,
      isAlive,
      assertAlive,
    });
    pipelines.warmStartupPipelines();
    readback = createWebGl2ReadbackController({
      gl,
      canvas,
      requiresCpuReadbackPresentation,
      runtime,
      resources,
      pipelines,
      assertAlive,
    });
  } catch (err) {
    canvas.removeEventListener("webglcontextlost", onContextLost);
    readback?.dispose();
    pipelines?.dispose();
    resources?.dispose();
    try { gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch {}
    throw err;
  }

  const res = resources;
  const pipe = pipelines;
  const rb = readback;

  async function waitSubmittedWorkDone(): Promise<void> {
    await rb.waitGpuIdle();
    consumeGpuError("waitSubmittedWorkDone");
  }

  function getGpuInfo(): GpuInfo {
    return {
      backend: "webgl2",
      ...(options?.backendReason ? { backendReason: options.backendReason } : {}),
      vendor,
      architecture: "webgl2",
      renderer,
      hardwareAccelerated,
      isFallbackAdapter,
      constrainedGpu,
      requiresCpuReadbackPresentation,
      reservedWebGlContextSlots: 1,
      activeFramebuffers: res.getActiveFramebufferCount(),
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    canvas.removeEventListener("webglcontextlost", onContextLost);
    rb.dispose();
    pipe.dispose();
    res.dispose();
    try {
      const loseExt = gl.getExtension("WEBGL_lose_context");
      loseExt?.loseContext();
    } catch {}
  }

  const driver: CompositorBackendDriver = {
    kind: "webgl2",
    presentationFormat: OFFSCREEN_FORMAT,
    maxTexSize: res.maxTexSize,
    maxCubeSize: res.maxCubeSize,
    hasFloat16Render: res.hasFloat16Render,
    formatSpecificPrograms: false,
    canRenderDirectToScreen: !requiresCpuReadbackPresentation,
    supportsZeroCopyExternalVideo: false,
    requiresCpuReadbackPresentation,
    empty2dView: res.empty2dView,
    emptyLutView: res.emptyLutView,
    emptyU16View: res.emptyU16View,

    isAlive,
    assertAlive,
    reportGpuError,
    consumeGpuError,
    runValidatedGpuWork,
    flush: res.flush,
    discardPendingWork: res.discardPendingWork,
    waitSubmittedWorkDone,
    getGpuInfo,
    dispose,

    createSurfaceTexture: res.createSurfaceTexture,
    onBeforeSurfaceRelease: res.onBeforeSurfaceRelease,
    onBeforeSurfacePoolClear: res.onBeforeSurfacePoolClear,
    onDriverEndFrame: res.onDriverEndFrame,
    createPersistentTexture: res.createPersistentTexture,
    uploadImage: res.uploadImage,
    uploadFloatData: res.uploadFloatData,
    uploadRgba16Data: res.uploadRgba16Data,
    uploadLut3dData: res.uploadLut3dData,
    uploadPlanarYuv: res.uploadPlanarYuv,
    generateMipmaps: res.generateMipmaps,
    copySurface: res.copySurface,
    clearTarget: res.clearTarget,
    flushPendingClear: res.flushPendingClear,

    compileFragmentProgram: pipe.compileFragmentProgram,
    compileFragmentProgramAsync: pipe.compileFragmentProgramAsync,
    compileFragmentProgramsAsync: pipe.compileFragmentProgramsAsync,
    compilePoly3dProgram: pipe.compilePoly3dProgram,
    compilePoly3dProgramAsync: pipe.compilePoly3dProgramAsync,
    runFragmentPass: pipe.runFragmentPass,
    drawPoly3d: pipe.drawPoly3d,
    drawQuad: pipe.drawQuad,

    acquireScreenTarget: res.acquireScreenTarget,
    commitScreenPresentation: res.presentScreenBackbuffer,
    presentSurfaceViaCpuReadback: rb.presentSurfaceViaCpuReadback,
    presentExternalViaCpuReadback: rb.presentExternalViaCpuReadback,
    createDirectCanvasTarget: () => null,
    readSurfaceRgba8: rb.readSurfaceRgba8,
    getOutputCanvas: rb.getOutputCanvas,
    isCpuReadbackOutput: rb.isCpuReadbackOutput,
    startPackedReadback: rb.startPackedReadback,
    readPackedSlot: rb.readPackedSlot,
    discardPackedSlot: rb.discardPackedSlot,
  };

  return driver;
}
