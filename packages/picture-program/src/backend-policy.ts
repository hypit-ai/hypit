/**
 * Single authoritative owner of compositor backend policy, GPU/driver classification,
 * VRAM cache budgets, platform detection, runtime-config wire validation, and
 * platform-specific media transfer quirks.
 *
 * Pure browser- and Node-agnostic logic (Layer 1): zero DOM, WebGPU, or WebGL imports.
 */

export type CompositorBackendKind = "webgpu" | "webgl2";

export type CompositorBackendPreference = "auto" | CompositorBackendKind;

export type HostGpuAdapterInfo = {
  readonly vendor?: string;
  readonly renderer?: string;
  readonly driverVersion?: string;
};

/**
 * Multi-adapter host GPU inventory probed by the local Node host (Windows WMI/CIM).
 * Only attached to loopback `PictureRuntimeConfig` responses — never forwarded across remote hosts.
 */
export type HostGpuDriverInfo = {
  readonly adapters: readonly HostGpuAdapterInfo[];
};

/**
 * Shared runtime-config wire contract served by host loopback/session routes
 * (`/__hypit_runtime/runtime-config.json`, `/api/programme-runtime/runtime-config.json`,
 * `/api/application/render-config`) and consumed by Studio and Dedicated Web Workers.
 */
export type PictureRuntimeConfig = {
  readonly preferredBackend?: CompositorBackendPreference;
  readonly hostGpuDriverInfo?: HostGpuDriverInfo;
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

export type GpuProfileInput = {
  readonly platform: BackendPolicyPlatform;
  readonly vendor?: string | null;
  readonly architecture?: string | null;
  readonly renderer?: string | null;
  readonly description?: string | null;
  readonly explicitFallback?: boolean;
  readonly deviceMemoryGiB?: number | undefined;
};

export type ClassifiedGpuProfile = {
  readonly isFallbackAdapter: boolean;
  readonly hardwareAccelerated: boolean;
  readonly constrainedGpu: boolean;
  readonly requiresCpuReadbackPresentation: boolean;
  /** Images and `VideoFrame`s must reach GPU textures as CPU pixels (Linux software adapters cannot import them). */
  readonly requiresCpuImageUpload: boolean;
};

/**
 * Minimum Windows Intel graphics driver version with confirmed Dawn/D3D12 stability.
 * Older Windows Intel drivers route to WebGL 2 before touching `navigator.gpu` so
 * `igd12*.dll` is never loaded into Chromium's GPU process.
 */
export const MIN_FIXED_INTEL_WIN_DRIVER = "32.0.101.9261";

export const GPU_CACHE_BUDGET_1080P_BYTES = 256 * 1024 * 1024;
export const GPU_CACHE_BUDGET_4K_BYTES = 384 * 1024 * 1024;
export const GPU_CACHE_BUDGET_4K_LINEAR_BYTES = 512 * 1024 * 1024;
export const GPU_CACHE_BUDGET_CONSTRAINED_1080P_BYTES = 192 * 1024 * 1024;
export const GPU_CACHE_BUDGET_CONSTRAINED_4K_BYTES = 256 * 1024 * 1024;
export const GPU_CACHE_BUDGET_CONSTRAINED_4K_LINEAR_BYTES = 320 * 1024 * 1024;
export const GPU_CACHE_4K_PIXEL_THRESHOLD = 2560 * 1440;

const INTEL_RE = /\bintel\b/i;
const INTEL_ARC_RE = /\barc\b/i;
const CONSTRAINED_IGPU_RE = /\b(?:uhd|hd graphics|iris)\b/i;
const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|basic render|basic display|warp|microsoft basic|hyper-v|remote display|software|cpu/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Validate and normalize a raw JSON payload against the current `PictureRuntimeConfig` schema. */
export function parsePictureRuntimeConfig(raw: unknown): PictureRuntimeConfig {
  if (!isRecord(raw)) return {};
  const prefRaw = typeof raw.preferredBackend === "string" ? raw.preferredBackend.trim().toLowerCase() : "";
  const preferredBackend: CompositorBackendPreference | undefined =
    prefRaw === "auto" || prefRaw === "webgpu" || prefRaw === "webgl2" ? prefRaw : undefined;

  let hostGpuDriverInfo: HostGpuDriverInfo | undefined;
  const rawDriver = raw.hostGpuDriverInfo;
  if (isRecord(rawDriver) && Array.isArray(rawDriver.adapters)) {
    const adapters: HostGpuAdapterInfo[] = [];
    for (const item of rawDriver.adapters) {
      if (!isRecord(item)) continue;
      const vendor = nonEmptyTrimmedString(item.vendor);
      const renderer = nonEmptyTrimmedString(item.renderer);
      const driverVersion = nonEmptyTrimmedString(item.driverVersion);
      if (vendor !== undefined || renderer !== undefined || driverVersion !== undefined) {
        adapters.push({
          ...(vendor === undefined ? {} : { vendor }),
          ...(renderer === undefined ? {} : { renderer }),
          ...(driverVersion === undefined ? {} : { driverVersion }),
        });
      }
    }
    if (adapters.length > 0) hostGpuDriverInfo = { adapters };
  }

  return {
    ...(preferredBackend === undefined ? {} : { preferredBackend }),
    ...(hostGpuDriverInfo === undefined ? {} : { hostGpuDriverInfo }),
  };
}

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

/** Classify a UA-CH platform, `navigator.platform` or user-agent string. `darwin` is tested before `win`. */
export function classifyPlatformText(text: string | null | undefined): BackendPolicyPlatform {
  const lower = (text ?? "").toLowerCase();
  if (lower.includes("mac") || lower.includes("darwin") || lower.includes("iphone") || lower.includes("ipad")) return "darwin";
  if (lower.includes("win")) return "win32";
  if (lower.includes("linux")) return "linux";
  return "unknown";
}

export function detectWorkerPlatform(): BackendPolicyPlatform {
  if (typeof navigator === "undefined") return "unknown";
  const nav = navigator as {
    readonly userAgentData?: { readonly platform?: string };
    readonly platform?: string;
    readonly userAgent?: string;
  };
  return classifyPlatformText(nav.userAgentData?.platform || nav.platform || nav.userAgent);
}

export function detectDeviceMemoryGiB(): number | undefined {
  if (typeof navigator === "undefined") return undefined;
  const mem = (navigator as { readonly deviceMemory?: number }).deviceMemory;
  return typeof mem === "number" && mem > 0 ? mem : undefined;
}

export function classifyGpuProfile(input: GpuProfileInput): ClassifiedGpuProfile {
  const desc = [input.vendor, input.architecture, input.renderer, input.description]
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .join(" ");
  const isFallbackAdapter = Boolean(input.explicitFallback || isSoftwareGpuText(desc));
  const isIntelIntegrated = isIntelGpuText(desc) && !INTEL_ARC_RE.test(desc);
  const constrainedGpu = input.platform !== "darwin" && (
    isFallbackAdapter
    || isIntelIntegrated
    || CONSTRAINED_IGPU_RE.test(desc)
    || (typeof input.deviceMemoryGiB === "number" && input.deviceMemoryGiB > 0 && input.deviceMemoryGiB <= 8)
  );
  const isLinuxSoftware = isFallbackAdapter && input.platform === "linux";
  return {
    isFallbackAdapter,
    hardwareAccelerated: !isFallbackAdapter,
    constrainedGpu,
    requiresCpuReadbackPresentation: isLinuxSoftware,
    requiresCpuImageUpload: isLinuxSoftware,
  };
}

/**
 * Single authoritative per-worker VRAM cache budget selector:
 * - Standard: 1080p sRGB = 256 MiB, 1080p linear or 4K sRGB = 384 MiB, 4K linear = 512 MiB
 * - Constrained (non-macOS iGPU / <= 8 GiB RAM / software): 192 / 256 / 320 MiB
 */
export function computeGpuCacheBudgetBytes(input: {
  readonly width: number;
  readonly height: number;
  readonly linear: boolean;
  readonly constrainedGpu: boolean;
}): number {
  const is4k = input.width * input.height > GPU_CACHE_4K_PIXEL_THRESHOLD;
  if (input.constrainedGpu) {
    if (is4k) return input.linear ? GPU_CACHE_BUDGET_CONSTRAINED_4K_LINEAR_BYTES : GPU_CACHE_BUDGET_CONSTRAINED_4K_BYTES;
    return input.linear ? GPU_CACHE_BUDGET_CONSTRAINED_4K_BYTES : GPU_CACHE_BUDGET_CONSTRAINED_1080P_BYTES;
  }
  if (is4k) return input.linear ? GPU_CACHE_BUDGET_4K_LINEAR_BYTES : GPU_CACHE_BUDGET_4K_BYTES;
  return input.linear ? GPU_CACHE_BUDGET_4K_BYTES : GPU_CACHE_BUDGET_1080P_BYTES;
}

/**
 * Apple VideoToolbox NV12 BT.709 transfer workaround (single owner).
 * Applies strictly to WebGPU `importExternalTexture` on macOS (WebGL 2 `texSubImage2D`
 * does not apply CoreVideo's gamma 1.961 transfer curve).
 */
export function needsUndoBt709Apple(
  source: unknown,
  backendKind: CompositorBackendKind,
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

function adapterLabel(a: HostGpuAdapterInfo): string {
  return [a.vendor, a.renderer].filter((s): s is string => typeof s === "string" && s.length > 0).join(" ");
}

function evaluateWindowsHostIntelDriver(
  hostInfo: HostGpuDriverInfo | null | undefined,
  browserGpuDesc: string,
): BackendPolicyDecision | null {
  const adapters = hostInfo?.adapters ?? [];
  if (adapters.length === 0) return null;

  const hardwareAdapters = adapters.filter(a => !isSoftwareGpuText(adapterLabel(a)));
  const intelAdapters = hardwareAdapters.filter(a => isIntelGpuText(adapterLabel(a)));
  if (intelAdapters.length === 0) return null;

  const nonIntelHwAdapters = hardwareAdapters.filter(a => !isIntelGpuText(adapterLabel(a)));
  const browserKnown = browserGpuDesc.trim().length > 0;
  const browserIsIntel = browserKnown && isIntelGpuText(browserGpuDesc);
  const browserIsNonIntelHw = browserKnown && !browserIsIntel && !isSoftwareGpuText(browserGpuDesc);

  // Dual-GPU Windows laptop with a discrete NVIDIA/AMD GPU: only apply Intel driver policy when
  // the browser itself is bound to Intel (or Intel is the only hardware adapter on the host).
  if (nonIntelHwAdapters.length > 0 && (browserIsNonIntelHw || !browserIsIntel)) {
    return null;
  }

  for (const intel of intelAdapters) {
    const cmp = compareDriverVersions(intel.driverVersion, MIN_FIXED_INTEL_WIN_DRIVER);
    if (cmp === null) {
      return { backend: "webgl2", reason: "win32-intel-unknown-driver" };
    }
    if (cmp < 0) {
      return { backend: "webgl2", reason: `win32-intel-legacy-driver:${intel.driverVersion}` };
    }
  }
  return null;
}

/**
 * Deterministic pre-WebGPU selection that can choose `"webgl2"` BEFORE touching `navigator.gpu`,
 * guaranteeing zero Dawn / D3D12 (`igd12*.dll`) initialization on affected Windows Intel systems.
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
    const browserDesc = [input.webglVendor, input.webglRenderer].filter(Boolean).join(" ");
    const hostDecision = evaluateWindowsHostIntelDriver(input.hostGpuDriverInfo, browserDesc);
    if (hostDecision !== null) return hostDecision;

    const hasHostAdapters = (input.hostGpuDriverInfo?.adapters.length ?? 0) > 0;
    if (!hasHostAdapters && isIntelGpuText(browserDesc)) {
      return { backend: "webgl2", reason: "win32-intel-browser" };
    }
  }

  if (!input.hasNavigatorGpu) {
    return { backend: "webgl2", reason: "no-navigator-gpu" };
  }
  return null;
}

/**
 * Backend a Worker is expected to select, for main-thread diagnostics that must not request an adapter.
 * `backend` is absent when the policy picks WebGL 2 on a browser without it.
 */
export function predictBackendBeforeAdapterProbe(
  input: Parameters<typeof preselectBackendBeforeWebGpu>[0] & { readonly hasWebGl2: boolean },
): { readonly backend?: CompositorBackendKind; readonly reason: string } {
  const early = preselectBackendBeforeWebGpu(input);
  if (early === null) return { backend: "webgpu", reason: "webgpu-candidate" };
  if (early.backend === "webgl2" && !input.hasWebGl2) return { reason: early.reason };
  return early;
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
    const hostDecision = evaluateWindowsHostIntelDriver(input.hostGpuDriverInfo, probeDesc);
    if (hostDecision !== null) return hostDecision;
    const hasIntelHostInfo = (input.hostGpuDriverInfo?.adapters ?? []).some(a => isIntelGpuText(adapterLabel(a)));
    if (!hasIntelHostInfo) {
      return { backend: "webgl2", reason: "win32-intel-adapter" };
    }
  }

  const webGpuIsSoftware = Boolean(probe.isFallbackAdapter || isSoftwareGpuText(probeDesc));
  if (webGpuIsSoftware && input.webglRenderer && !isSoftwareGpuText(input.webglRenderer)) {
    return { backend: "webgl2", reason: "webgpu-software-fallback-webgl2-hw" };
  }

  return { backend: "webgpu", reason: "webgpu-default" };
}
