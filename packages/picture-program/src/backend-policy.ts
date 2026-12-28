/**
 * Single-owner compositor backend selection & GPU budget tier policy.
 *
 * Pure decision logic with zero GPU API side effects so Worker runtimes and Studio
 * capability probes share one deterministic authority across WebGPU and WebGL 2.
 */

export type CompositorBackendKind = "webgpu" | "webgl2";
export type CompositorBackendPreference = "auto" | CompositorBackendKind;

export type HostGpuDriverInfo = {
  readonly vendor?: string;
  readonly renderer?: string;
  readonly driverVersion?: string;
};

export type BackendCapabilities = {
  readonly compute: boolean;
  readonly floatRenderTarget: boolean;
  readonly floatBlend: boolean;
  readonly integerTexture: boolean;
  readonly readback16Bit: boolean;
  readonly zeroCopyExternalVideo: boolean;
};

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

export const MIN_FIXED_INTEL_WIN_DRIVER = "32.0.101.9261";

const INTEL_RE = /\bintel\b/iu;
const INTEL_ARC_RE = /\barc\b/iu;
const INTEGRATED_RE = /\b(?:uhd|hd graphics|iris)\b/iu;
const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|basic render|warp|microsoft basic|cpu/iu;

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
  for (let i = 0; i < len; i += 1) {
    const va = ta[i] ?? 0;
    const vb = tb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

export function isIntelGpuText(text: string | null | undefined): boolean {
  return typeof text === "string" && INTEL_RE.test(text);
}

export function isIntelIntegratedGpuText(text: string | null | undefined): boolean {
  return typeof text === "string" && INTEL_RE.test(text) && !INTEL_ARC_RE.test(text);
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

/**
 * Shared cross-backend constrained GPU budget classifier (integrated non-macOS GPUs, software
 * fallbacks, or low-RAM systems `<= 8 GiB`). Applies identically to WebGPU and WebGL 2.
 */
export function isConstrainedGpuDevice(input: {
  readonly platform: BackendPolicyPlatform;
  readonly rendererText: string;
  readonly isFallback: boolean;
  readonly deviceMemoryGiB?: number;
}): boolean {
  if (input.platform === "darwin") return false;
  return (
    input.isFallback
    || isIntelIntegratedGpuText(input.rendererText)
    || INTEGRATED_RE.test(input.rendererText)
    || (typeof input.deviceMemoryGiB === "number" && input.deviceMemoryGiB > 0 && input.deviceMemoryGiB <= 8)
  );
}

/**
 * Tier 1 (explicit override) & Tier 2 (Pre-WebGPU) selection executed BEFORE touching
 * `navigator.gpu` so routed WebGL 2 clients never trigger Dawn/D3D12 initialization.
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
 * Complete deterministic 3-tier backend selection given pre-probe + optional WebGPU probe results.
 */
export function decideCompositorBackend(input: BackendPolicyInput): BackendPolicyDecision {
  const early = preselectBackendBeforeWebGpu(input);
  if (early !== null) return early;

  const probe = input.webGpuProbe;
  if (!probe) {
    return { backend: "webgl2", reason: "webgpu-adapter-unavailable" };
  }

  const probeText = [probe.description, probe.device, probe.architecture, probe.vendor].filter(Boolean).join(" ");
  const webGpuIsSoftware = Boolean(probe.isFallbackAdapter || isSoftwareGpuText(probeText));
  if (webGpuIsSoftware) {
    const webglText = [input.webglVendor, input.webglRenderer].filter(Boolean).join(" ");
    const hasHardwareWebGl2 = webglText.length > 0 && !isSoftwareGpuText(webglText);
    if (hasHardwareWebGl2) {
      return { backend: "webgl2", reason: "webgpu-software-fallback-to-hw-webgl2" };
    }
    return { backend: "webgpu", reason: "webgpu-software" };
  }

  return { backend: "webgpu", reason: "webgpu-hardware" };
}
