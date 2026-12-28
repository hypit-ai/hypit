import type {
  CompositorBackendKind,
  CompositorBackendPreference,
  HostGpuDriverInfo,
} from "./backend-contract.js";
import {
  GPU_CACHE_4K_PIXEL_THRESHOLD,
  GPU_CACHE_BUDGET_1080P_BYTES,
  GPU_CACHE_BUDGET_4K_BYTES,
  GPU_CACHE_BUDGET_4K_LINEAR_BYTES,
  GPU_CACHE_BUDGET_CONSTRAINED_1080P_BYTES,
  GPU_CACHE_BUDGET_CONSTRAINED_4K_BYTES,
  GPU_CACHE_BUDGET_CONSTRAINED_4K_LINEAR_BYTES,
} from "./gpu-ledger.js";

/**
 * Single authoritative owner of:
 * 1. Platform detection (`detectWorkerPlatform`)
 * 2. GPU / driver classification (`classifyGpuProfile`, `isIntelGpuText`, `isSoftwareGpuText`)
 * 3. Constrained-GPU VRAM budget calculation (`computeGpuCacheBudgetBytes`)
 * 4. Compositor backend selection (`preselectBackendBeforeWebGpu`, `decideCompositorBackend`)
 * 5. Platform media quirks (`needsUndoBt709Apple`)
 *
 * Pure decision logic with zero WebGPU / WebGL side effects so every policy rule has
 * exactly ONE implementation and is 100% unit-testable.
 */

export const MIN_FIXED_INTEL_WIN_DRIVER = "32.0.101.9261";

export type BackendPolicyPlatform = "win32" | "darwin" | "linux" | "unknown";

export type BackendPolicyWebGpuProbe = {
  readonly vendor?: string;
  readonly architecture?: string;
  readonly device?: string;
  readonly description?: string;
  readonly isFallbackAdapter?: boolean;
};

export type BackendPolicyInput = {
  readonly preferredBackend?: CompositorBackendPreference;
  readonly platform: BackendPolicyPlatform;
  readonly hostGpuDriverInfo?: HostGpuDriverInfo | null;
  readonly webglVendor?: string | null;
  readonly webglRenderer?: string | null;
  readonly hasNavigatorGpu: boolean;
  readonly webGpuProbe?: BackendPolicyWebGpuProbe | null;
};

export type BackendPolicyDecision = {
  readonly backend: CompositorBackendKind;
  readonly reason: string;
};

export type GpuProfileInput = {
  readonly platform: BackendPolicyPlatform;
  readonly vendor?: string | null;
  readonly architecture?: string | null;
  readonly renderer?: string | null;
  readonly description?: string | null;
  readonly explicitFallback?: boolean;
  readonly deviceMemoryGiB?: number | undefined;
  readonly forceOffscreen?: boolean;
};

export type ClassifiedGpuProfile = {
  readonly isFallbackAdapter: boolean;
  readonly hardwareAccelerated: boolean;
  readonly constrainedGpu: boolean;
  readonly requiresCpuReadbackPresentation: boolean;
};

const INTEL_RE = /\bintel\b/i;
const INTEL_ARC_RE = /\barc\b/i;
const CONSTRAINED_IGPU_RE = /\b(?:uhd|hd graphics|iris)\b/i;
const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|basic render|basic display|warp|microsoft basic|hyper-v|remote display|software|cpu/i;

export function parseDriverVersionTuple(raw: string | null | undefined): readonly number[] | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+){1,3}$/u.test(trimmed)) return null;
  return trimmed.split(".").map(part => Number.parseInt(part, 10));
}

/** Returns `< 0` if `a < b`, `0` if equal, `> 0` if `a > b`, or `null` if either string is unparseable. */
export function compareDriverVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const ta = parseDriverVersionTuple(a);
  const tb = parseDriverVersionTuple(b);
  if (!ta || !tb) return null;
  const len = Math.max(ta.length, tb.length);
  for (let i = 0; i < len; i++) {
    const va = ta[i] ?? 0;
    const vb = tb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

export function isIntelGpuText(text: string | null | undefined): boolean {
  return typeof text === "string" && INTEL_RE.test(text);
}

export function isSoftwareGpuText(text: string | null | undefined): boolean {
  return typeof text === "string" && SOFTWARE_RENDERER_RE.test(text);
}

export function detectWorkerPlatform(): BackendPolicyPlatform {
  if (typeof navigator === "undefined") return "unknown";
  const nav = navigator as {
    readonly userAgentData?: { readonly platform?: string };
    readonly platform?: string;
    readonly userAgent?: string;
  };
  const raw = (nav.userAgentData?.platform || nav.platform || nav.userAgent || "").toLowerCase();
  if (raw.includes("win")) return "win32";
  if (raw.includes("mac") || raw.includes("darwin") || raw.includes("iphone") || raw.includes("ipad")) return "darwin";
  if (raw.includes("linux")) return "linux";
  return "unknown";
}

export function detectDeviceMemoryGiB(): number | undefined {
  if (typeof navigator === "undefined") return undefined;
  const mem = (navigator as { readonly deviceMemory?: number }).deviceMemory;
  return typeof mem === "number" && mem > 0 ? mem : undefined;
}

export function detectForceOffscreenReadbackFlag(): boolean {
  return Boolean(
    (globalThis as unknown as { readonly __hypitForceWebGpuOffscreenReadback?: boolean }).__hypitForceWebGpuOffscreenReadback === true,
  );
}

/**
 * Single authoritative GPU hardware profile classifier shared identically by WebGPU and WebGL 2.
 */
export function classifyGpuProfile(input: GpuProfileInput): ClassifiedGpuProfile {
  const desc = [input.description, input.renderer, input.architecture, input.vendor]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ");
  const isFallbackAdapter = Boolean(input.explicitFallback || isSoftwareGpuText(desc));
  const isIntelIntegrated = isIntelGpuText(desc) && !INTEL_ARC_RE.test(desc);
  const constrainedGpu = input.platform !== "darwin" && (
    isFallbackAdapter
    || isIntelIntegrated
    || CONSTRAINED_IGPU_RE.test(desc)
    || (typeof input.deviceMemoryGiB === "number" && input.deviceMemoryGiB > 0 && input.deviceMemoryGiB <= 8)
  );
  const requiresCpuReadbackPresentation = Boolean(
    input.forceOffscreen || (isFallbackAdapter && input.platform === "linux"),
  );
  return {
    isFallbackAdapter,
    hardwareAccelerated: !isFallbackAdapter,
    constrainedGpu,
    requiresCpuReadbackPresentation,
  };
}

/**
 * Single authoritative VRAM cache budget selector preserving R4.8 constrained budgets (192/256/320 MiB).
 */
export function computeGpuCacheBudgetBytes(input: {
  readonly width: number;
  readonly height: number;
  readonly linear: boolean;
  readonly constrainedGpu: boolean;
}): number {
  const is4k = input.width * input.height > GPU_CACHE_4K_PIXEL_THRESHOLD;
  if (input.constrainedGpu) {
    if (!is4k) return GPU_CACHE_BUDGET_CONSTRAINED_1080P_BYTES;
    return input.linear ? GPU_CACHE_BUDGET_CONSTRAINED_4K_LINEAR_BYTES : GPU_CACHE_BUDGET_CONSTRAINED_4K_BYTES;
  }
  if (!is4k) return GPU_CACHE_BUDGET_1080P_BYTES;
  return input.linear ? GPU_CACHE_BUDGET_4K_LINEAR_BYTES : GPU_CACHE_BUDGET_4K_BYTES;
}

/**
 * Apple VideoToolbox NV12 BT.709 transfer workaround (single owner using `detectWorkerPlatform`).
 * Only applies to WebGPU `importExternalTexture` on macOS (WebGL 2 `texSubImage2D` does not apply
 * CoreVideo's 1.961 transfer curve).
 */
export function needsUndoBt709Apple(
  source: unknown,
  backendKind: CompositorBackendKind = "webgpu",
  platform: BackendPolicyPlatform = detectWorkerPlatform(),
): boolean {
  if (backendKind !== "webgpu" || platform !== "darwin" || !source || typeof source !== "object") return false;
  const s = source as { readonly format?: string; readonly colorSpace?: { readonly transfer?: string; readonly matrix?: string } };
  if (s.format !== "NV12") return false;
  const tr = s.colorSpace?.transfer;
  const mat = s.colorSpace?.matrix;
  if (mat === "smpte170m" || mat === "bt470bg") return false;
  return tr === "bt709";
}

/**
 * Fast pre-check that can decide `"webgl2"` BEFORE touching `navigator.gpu` at all,
 * guaranteeing zero Dawn / D3D12 initialization on the WebGL 2 route.
 */
export function preselectBackendBeforeWebGpu(input: {
  readonly preferredBackend?: CompositorBackendPreference;
  readonly platform: BackendPolicyPlatform;
  readonly hostGpuDriverInfo?: HostGpuDriverInfo | null;
  readonly webglVendor?: string | null;
  readonly webglRenderer?: string | null;
  readonly hasNavigatorGpu: boolean;
}): BackendPolicyDecision | null {
  if (input.preferredBackend === "webgpu") {
    return { backend: "webgpu", reason: "explicit-webgpu" };
  }
  if (input.preferredBackend === "webgl2") {
    return { backend: "webgl2", reason: "explicit-webgl2" };
  }

  if (input.platform === "win32") {
    const hostInfo = input.hostGpuDriverInfo;
    if (hostInfo && (isIntelGpuText(hostInfo.vendor) || isIntelGpuText(hostInfo.renderer))) {
      const cmp = compareDriverVersions(hostInfo.driverVersion, MIN_FIXED_INTEL_WIN_DRIVER);
      if (cmp === null) {
        return { backend: "webgl2", reason: "win32-intel-unknown-driver" };
      }
      if (cmp < 0) {
        return { backend: "webgl2", reason: `win32-intel-legacy-driver:${hostInfo.driverVersion}` };
      }
      // Confirmed fixed Intel driver >= 32.0.101.9261 -> allow WebGPU probe
    } else if (!hostInfo && (isIntelGpuText(input.webglVendor) || isIntelGpuText(input.webglRenderer))) {
      return { backend: "webgl2", reason: "win32-intel-browser" };
    }
  }

  if (!input.hasNavigatorGpu) {
    return { backend: "webgl2", reason: "no-navigator-gpu" };
  }
  return null;
}

/**
 * Complete deterministic backend selection given pre-probe + optional WebGPU adapter probe.
 */
export function decideCompositorBackend(input: BackendPolicyInput): BackendPolicyDecision {
  const early = preselectBackendBeforeWebGpu(input);
  if (early) return early;

  const probe = input.webGpuProbe;
  if (!probe) {
    return { backend: "webgl2", reason: "no-webgpu-adapter" };
  }

  const probeDesc = [probe.vendor, probe.architecture, probe.device, probe.description].filter(Boolean).join(" ");
  if (input.platform === "win32" && isIntelGpuText(probeDesc)) {
    const cmp = compareDriverVersions(input.hostGpuDriverInfo?.driverVersion, MIN_FIXED_INTEL_WIN_DRIVER);
    if (cmp === null || cmp < 0) {
      return { backend: "webgl2", reason: "win32-intel-adapter" };
    }
  }

  const webGpuIsSoftware = Boolean(probe.isFallbackAdapter || isSoftwareGpuText(probeDesc));
  if (webGpuIsSoftware && input.webglRenderer && !isSoftwareGpuText(input.webglRenderer)) {
    return { backend: "webgl2", reason: "webgpu-software-fallback-webgl2-hw" };
  }

  return { backend: "webgpu", reason: "webgpu-default" };
}
