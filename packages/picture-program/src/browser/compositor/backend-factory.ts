import {
  decideCompositorBackend,
  detectWorkerPlatform,
  preselectBackendBeforeWebGpu,
  type CompositorBackendPreference,
  type HostGpuDriverInfo,
} from "../../backend-policy.js";
import { getNavigatorGpu, type GpuAdapter } from "../webgpu-types.js";
import { createWebGpuDriver } from "./backends/webgpu/index.js";
import type { GpuDriver } from "./gpu-driver.js";
import { createGpuLedger, selectGpuLedgerBudgetBytes, type GpuLedgerController } from "./gpu-ledger.js";
import type { CompositorHostDeps } from "./types.js";

/**
 * Single-canvas-safe GPU backend selection & driver instantiation.
 *
 * Guarantees that the transferred presentation `OffscreenCanvas` receives `getContext(...)`
 * at most once — only after 3-tier backend policy selection completes.
 */

export type CompositorBackendOptions = {
  readonly preferredBackend?: CompositorBackendPreference;
  readonly hostGpuDriverInfo?: HostGpuDriverInfo | null;
};

type WebGl2ProbeIdentity = {
  readonly vendor: string | null;
  readonly renderer: string | null;
};

function probeWebGl2Identity(): WebGl2ProbeIdentity {
  if (typeof OffscreenCanvas !== "function") {
    return { vendor: null, renderer: null };
  }
  const probeCanvas = new OffscreenCanvas(1, 1);
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = probeCanvas.getContext("webgl2", {
      powerPreference: "high-performance",
      failIfMajorPerformanceCaveat: false,
      antialias: false,
      depth: false,
      stencil: false,
    }) as WebGL2RenderingContext | null;
    if (!gl) return { vendor: null, renderer: null };
    const debugExt = gl.getExtension("WEBGL_debug_renderer_info") as {
      readonly UNMASKED_VENDOR_WEBGL: number;
      readonly UNMASKED_RENDERER_WEBGL: number;
    } | null;
    const vendor = String(
      (debugExt ? gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)) || "",
    ).trim() || null;
    const renderer = String(
      (debugExt ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || "",
    ).trim() || null;
    return { vendor, renderer };
  } catch {
    return { vendor: null, renderer: null };
  } finally {
    try {
      const loseCtx = gl?.getExtension("WEBGL_lose_context") as { loseContext?: () => void } | null;
      loseCtx?.loseContext?.();
    } catch {}
  }
}

export async function createGpuDriverWithLedger(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  host: CompositorHostDeps,
  options?: CompositorBackendOptions,
): Promise<{ readonly driver: GpuDriver; readonly ledger: GpuLedgerController }> {
  const platform = detectWorkerPlatform();
  const preferredBackend: CompositorBackendPreference = options?.preferredBackend ?? "auto";
  const hostGpuDriverInfo = options?.hostGpuDriverInfo ?? null;
  const gpu = getNavigatorGpu();

  const needsWebGlProbe = preferredBackend === "auto";
  const webglProbe = needsWebGlProbe ? probeWebGl2Identity() : { vendor: null, renderer: null };

  let decision = preselectBackendBeforeWebGpu({
    preferredBackend,
    platform,
    hostGpuDriverInfo,
    webglVendor: webglProbe.vendor,
    webglRenderer: webglProbe.renderer,
    hasNavigatorGpu: Boolean(gpu),
  });

  let preacquiredAdapter: GpuAdapter | null = null;
  let usedFallbackRequest = false;

  if (decision === null) {
    if (gpu) {
      preacquiredAdapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!preacquiredAdapter) {
        preacquiredAdapter = await gpu.requestAdapter({ forceFallbackAdapter: true });
        usedFallbackRequest = Boolean(preacquiredAdapter);
      }
    }
    const adapterInfo = preacquiredAdapter?.info;
    decision = decideCompositorBackend({
      preferredBackend,
      platform,
      hostGpuDriverInfo,
      webglVendor: webglProbe.vendor,
      webglRenderer: webglProbe.renderer,
      hasNavigatorGpu: Boolean(gpu),
      webGpuProbe: preacquiredAdapter
        ? {
            ...(adapterInfo?.vendor !== undefined ? { vendor: adapterInfo.vendor } : {}),
            ...(adapterInfo?.architecture !== undefined ? { architecture: adapterInfo.architecture } : {}),
            ...(adapterInfo?.device !== undefined ? { device: adapterInfo.device } : {}),
            ...(adapterInfo?.description !== undefined ? { description: adapterInfo.description } : {}),
            isFallbackAdapter: Boolean(usedFallbackRequest || preacquiredAdapter.isFallbackAdapter),
          }
        : null,
    });
  }

  let constrainedGpu = false;
  const ledger = createGpuLedger(() => {
    const st = host.getState();
    return selectGpuLedgerBudgetBytes({
      width: st.canvas.width,
      height: st.canvas.height,
      isLinear: st.document.compositor.workingSpace?.colorSpace === "linear-srgb",
      constrained: constrainedGpu,
    });
  });

  const makeWebGl2 = async (reason: string): Promise<GpuDriver> => {
    const mod = await import("./backends/webgl2/index.js");
    const driver = await mod.createWebGl2Driver({
      canvas,
      onDeviceLost,
      host,
      ledger,
      backendReason: reason,
    });
    constrainedGpu = Boolean(driver.info.constrainedGpu);
    return driver;
  };

  if (decision.backend === "webgl2") {
    const driver = await makeWebGl2(decision.reason);
    return { driver, ledger };
  }

  try {
    const driver = await createWebGpuDriver({
      canvas,
      onDeviceLost,
      host,
      ledger,
      backendReason: decision.reason,
      preacquiredAdapter,
      usedFallbackRequest,
    });
    constrainedGpu = Boolean(driver.info.constrainedGpu);
    return { driver, ledger };
  } catch (err) {
    if (preferredBackend === "webgpu") {
      throw err;
    }
    // Automatic fallback to WebGL 2 when WebGPU initialization fails and the canvas was not yet bound.
    const msg = err instanceof Error ? err.message : String(err);
    const driver = await makeWebGl2(`webgpu-init-fallback:${msg.slice(0, 80)}`);
    return { driver, ledger };
  }
}
