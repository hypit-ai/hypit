import {
  decideCompositorBackend,
  detectWorkerPlatform,
  preselectBackendBeforeWebGpu,
  type BackendPolicyWebGpuProbe,
  type CompositorBackendPreference,
  type HostGpuDriverInfo,
} from "../../backend-policy.js";
import { probeBrowserWebGl2Identity } from "../webgl2-probe.js";
import { getNavigatorGpu } from "../webgpu-types.js";
import type { BackendRuntimeDeps, CompositorBackend } from "./backend-contract.js";
import { createWebGpuBackend } from "./backends/webgpu/index.js";

/**
 * Single owner of compositor backend instantiation (`webgpu` vs lazy-loaded `webgl2`).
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

type WebGl2BackendModule = {
  readonly createWebGl2Backend: (
    canvas: OffscreenCanvas,
    onDeviceLost: ((reason: string) => void) | null,
    runtime: BackendRuntimeDeps,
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

async function instantiateWebGl2(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  runtime: BackendRuntimeDeps,
  reason: string,
): Promise<CompositorBackend> {
  const mod = await loadWebGl2BackendModule();
  return mod.createWebGl2Backend(canvas, onDeviceLost, runtime, {
    backendReason: reason,
  });
}

export async function createCompositorBackend(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  runtime: BackendRuntimeDeps,
  options?: CreateCompositorBackendOptions,
): Promise<CompositorBackend> {
  const preferredBackend = options?.preferredBackend ?? "auto";
  const hostGpuDriverInfo = options?.hostGpuDriverInfo ?? null;
  const platform = detectWorkerPlatform();

  // Fast path: explicit webgl2 NEVER touches navigator.gpu
  if (preferredBackend === "webgl2") {
    return instantiateWebGl2(canvas, onDeviceLost, runtime, "explicit-webgl2");
  }

  // Fast path: explicit webgpu NEVER touches WebGL2 or naga-wasm
  if (preferredBackend === "webgpu") {
    return createWebGpuBackend(canvas, onDeviceLost, runtime, { backendReason: "explicit-webgpu" });
  }

  // Auto mode: on Windows, probe WebGL 2 renderer BEFORE touching navigator.gpu so single-GPU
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
  if (platform === "win32") {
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
    return createWebGpuBackend(canvas, onDeviceLost, runtime, { backendReason: early.reason });
  }

  // Only now touch navigator.gpu (guaranteed zero WebGPU access on any preselected WebGL 2 route)
  const gpu = getNavigatorGpu();
  if (!gpu) {
    return instantiateWebGl2(canvas, onDeviceLost, runtime, "no-navigator-gpu");
  }

  let adapter = await gpu.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  let usedFallbackRequest = false;
  if (!adapter) {
    adapter = await gpu.requestAdapter({ forceFallbackAdapter: true }).catch(() => null);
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

  if (webGpuProbe?.isFallbackAdapter && !webglProbed && platform !== "linux") {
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

  if (decision.backend === "webgl2") {
    return instantiateWebGl2(canvas, onDeviceLost, runtime, decision.reason);
  }

  try {
    return await createWebGpuBackend(canvas, onDeviceLost, runtime, {
      ...(adapter ? { adapter } : {}),
      usedFallbackRequest,
      backendReason: decision.reason,
    });
  } catch {
    return instantiateWebGl2(canvas, onDeviceLost, runtime, "webgpu-init-failed-fallback");
  }
}
