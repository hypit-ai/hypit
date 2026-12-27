import { getNavigatorGpu } from "../webgpu-types.js";
import type {
  CompositorBackend,
  CompositorBackendPreference,
  HostGpuDriverInfo,
} from "./backend-contract.js";
import {
  decideCompositorBackend,
  detectWorkerPlatform,
  preselectBackendBeforeWebGpu,
  type BackendPolicyWebGpuProbe,
} from "./backend-policy.js";
import { createWebGpuBackend } from "./backends/webgpu/index.js";
import type { CompositorHostDeps } from "./types.js";

/**
 * Single owner of compositor backend instantiation (`webgpu` vs lazy-loaded `webgl2`).
 *
 * Isolation guarantees:
 * - When `webgl2` is selected (explicitly or via pre-WebGPU policy on Windows Intel / no WebGPU),
 *   `navigator.gpu` is NEVER touched (zero Dawn / D3D12 initialization).
 * - When `webgpu` is selected, `./picture-webgl2-backend.js` and `naga_bg.wasm` are NEVER fetched
 *   or parsed (zero bundle / runtime overhead on the native WebGPU path).
 */

export type CreateCompositorBackendOptions = {
  readonly preferredBackend?: CompositorBackendPreference;
  readonly hostGpuDriverInfo?: HostGpuDriverInfo | null;
};

type WebGl2BackendModule = {
  readonly createWebGl2Backend: (
    canvas: OffscreenCanvas,
    onDeviceLost: ((reason: string) => void) | null,
    host: CompositorHostDeps,
    options?: { readonly wasmUrl?: string | URL; readonly backendReason?: string },
  ) => Promise<CompositorBackend>;
};

let webgl2ModulePromise: Promise<WebGl2BackendModule> | null = null;

function loadWebGl2BackendModule(): Promise<WebGl2BackendModule> {
  if (!webgl2ModulePromise) {
    // Externalized lazy chunk built alongside `picture-worker.js` — never bundled into WebGPU runtime.
    const moduleUrl = "./picture-webgl2-backend.js";
    webgl2ModulePromise = import(/* @vite-ignore */ moduleUrl) as Promise<WebGl2BackendModule>;
  }
  return webgl2ModulePromise;
}

function resolveNagaWasmUrl(): URL {
  return new URL("./naga_bg.wasm", import.meta.url);
}

/**
 * Lightweight 1x1 OffscreenCanvas WebGL 2 vendor/renderer probe used on Windows in `auto` mode
 * so Intel iGPUs route straight to WebGL 2 without ever initializing WebGPU / Dawn D3D12.
 */
function probeWebGl2Identity(): { readonly vendor: string | null; readonly renderer: string | null } {
  if (typeof OffscreenCanvas !== "function") return { vendor: null, renderer: null };
  try {
    const probeCanvas = new OffscreenCanvas(1, 1);
    const gl = probeCanvas.getContext("webgl2", { failIfMajorPerformanceCaveat: false });
    if (!gl) return { vendor: null, renderer: null };
    const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
    const vendor = debugExt ? String(gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) || "") : null;
    const renderer = debugExt ? String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) || "") : null;
    try { gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch {}
    probeCanvas.width = 0;
    probeCanvas.height = 0;
    return { vendor: vendor || null, renderer: renderer || null };
  } catch {
    return { vendor: null, renderer: null };
  }
}

async function instantiateWebGl2(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  host: CompositorHostDeps,
  reason: string,
): Promise<CompositorBackend> {
  const mod = await loadWebGl2BackendModule();
  return mod.createWebGl2Backend(canvas, onDeviceLost, host, {
    wasmUrl: resolveNagaWasmUrl(),
    backendReason: reason,
  });
}

export async function createCompositorBackend(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  host: CompositorHostDeps,
  options?: CreateCompositorBackendOptions,
): Promise<CompositorBackend> {
  const preferredBackend = options?.preferredBackend ?? "auto";
  const hostGpuDriverInfo = options?.hostGpuDriverInfo ?? null;
  const platform = detectWorkerPlatform();

  // Fast path: explicit webgl2 NEVER touches navigator.gpu
  if (preferredBackend === "webgl2") {
    return instantiateWebGl2(canvas, onDeviceLost, host, "explicit-webgl2");
  }

  // Fast path: explicit webgpu NEVER touches WebGL2 or naga-wasm
  if (preferredBackend === "webgpu") {
    return createWebGpuBackend(canvas, onDeviceLost, host, { backendReason: "explicit-webgpu" });
  }

  // Auto mode: on Windows without host driver info, probe WebGL 2 renderer BEFORE touching navigator.gpu
  const webglIdentity = platform === "win32" && !hostGpuDriverInfo
    ? probeWebGl2Identity()
    : { vendor: null, renderer: null };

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
    return instantiateWebGl2(canvas, onDeviceLost, host, early.reason);
  }
  if (early?.backend === "webgpu") {
    return createWebGpuBackend(canvas, onDeviceLost, host, { backendReason: early.reason });
  }

  // Only now read navigator.gpu (guaranteed zero WebGPU access on any preselected WebGL 2 route)
  const gpu = getNavigatorGpu();
  if (!gpu) {
    return instantiateWebGl2(canvas, onDeviceLost, host, "no-navigator-gpu");
  }

  // Probe WebGPU adapter once and pass it straight into createWebGpuBackend if chosen
  let adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  let usedFallbackRequest = false;
  if (!adapter) {
    adapter = await gpu.requestAdapter({ forceFallbackAdapter: true });
    usedFallbackRequest = true;
  }

  const webGpuProbe: BackendPolicyWebGpuProbe | null = adapter
    ? {
        ...(adapter.info?.vendor ? { vendor: adapter.info.vendor } : {}),
        ...(adapter.info?.architecture ? { architecture: adapter.info.architecture } : {}),
        ...(adapter.info?.device ? { device: adapter.info.device } : {}),
        ...(adapter.info?.description ? { description: adapter.info.description } : {}),
        isFallbackAdapter: Boolean(usedFallbackRequest || adapter.isFallbackAdapter),
      }
    : null;

  // If WebGPU returned software fallback and we haven't checked WebGL2 HW yet, check now
  let finalWebglVendor = webglIdentity.vendor;
  let finalWebglRenderer = webglIdentity.renderer;
  if (webGpuProbe?.isFallbackAdapter && finalWebglRenderer === null && platform !== "linux") {
    const probed = probeWebGl2Identity();
    finalWebglVendor = probed.vendor;
    finalWebglRenderer = probed.renderer;
  }

  const decision = decideCompositorBackend({
    preferredBackend,
    platform,
    hostGpuDriverInfo,
    webglVendor: finalWebglVendor,
    webglRenderer: finalWebglRenderer,
    hasNavigatorGpu: Boolean(gpu),
    webGpuProbe,
  });

  if (decision.backend === "webgl2") {
    return instantiateWebGl2(canvas, onDeviceLost, host, decision.reason);
  }
  return createWebGpuBackend(canvas, onDeviceLost, host, {
    preacquiredAdapter: adapter,
    usedFallbackRequest,
    backendReason: decision.reason,
  });
}
