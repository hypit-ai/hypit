import type {
  CompositorBackendKind,
  CompositorBackendPreference,
  HostGpuDriverInfo,
} from "./backend-contract.js";

/**
 * Single owner of compositor backend selection (`webgpu` vs `webgl2`).
 *
 * Pure decision logic with zero GPU API side effects so it is 100% unit-testable
 * across all OS / GPU vendor / driver version combinations.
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

const INTEL_RE = /\bintel\b/i;
const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|basic render|warp|microsoft basic|cpu/i;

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
