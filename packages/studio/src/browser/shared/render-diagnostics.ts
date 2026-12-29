import {
  isOpfsAvailable,
  isSoftwareGpuText,
  parsePictureRuntimeConfig,
  preselectBackendBeforeWebGpu,
  probeBrowserWebGl2Identity,
  type BackendPolicyPlatform,
  type CompositorBackendKind,
  type GpuCapabilityStage,
  type PictureRuntimeConfig,
  type PictureWorkerDiagnosticsSnapshot,
} from "@hypit/picture-program";

/**
 * Shared Studio fetcher for `runtime-config.json` / `/api/application/render-config`.
 * Validates strictly against the current `PictureRuntimeConfig` schema and degrades cleanly
 * to `{}` when unavailable (e.g. standalone offline tests).
 */
export async function fetchPictureRuntimeConfig(
  url: string,
  signal?: AbortSignal,
): Promise<Partial<PictureRuntimeConfig>> {
  try {
    const res = await fetch(url, {
      cache: "no-store",
      credentials: "same-origin",
      ...(signal === undefined ? {} : { signal }),
    });
    if (!res.ok) return {};
    return parsePictureRuntimeConfig(await res.json().catch(() => null));
  } catch {
    return {};
  }
}

export type StudioRenderDiagnosticEvent = {
  readonly at: string;
  readonly kind: string;
  readonly detail?: string;
  readonly data?: Readonly<Record<string, string | number | boolean>>;
};

export type StudioRenderBridgeDiagnostics = {
  readonly connected: boolean;
  readonly clientId: string;
  readonly activeWorkerCount: number;
  readonly backgroundPaused: boolean;
  readonly gpuLeaseActive: boolean;
  readonly workerSnapshots: readonly {
    readonly workerId: string;
    readonly snapshot: PictureWorkerDiagnosticsSnapshot | null;
  }[];
};

export type BrowserGraphicsCapabilities = {
  readonly capabilityStage: GpuCapabilityStage;
  readonly platform?: string;
  readonly arch?: string;
  readonly hasWebGpu: boolean;
  readonly hasWebGl2: boolean;
  readonly hasWebCodecs: boolean;
  readonly hasVideoDecoder: boolean;
  readonly hasVideoEncoder: boolean;
  readonly gpuBackend?: CompositorBackendKind;
  readonly gpuBackendReason?: string;
  readonly gpuVendor?: string;
  readonly gpuArchitecture?: string;
  readonly gpuRenderer?: string;
  readonly hardwareGpu: boolean;
  readonly isFallbackAdapter?: boolean;
  readonly hardwareConcurrency?: number;
  readonly deviceMemoryGiB?: number;
  readonly supportedVideoEncoders: readonly string[];
  readonly supportedVideoDecoders: readonly string[];
  readonly opfsAvailable: boolean;
};

export type StudioRenderDiagnosticsSnapshot = {
  readonly schema: "hypit.render-diagnostics.v1";
  readonly capturedAt: string;
  readonly environment: {
    readonly userAgent: string;
    readonly platform?: string;
    readonly arch?: string;
    readonly language: string;
    readonly isSecureContext: boolean;
    readonly hardwareConcurrency?: number;
    readonly deviceMemoryGiB?: number;
    readonly devicePixelRatio: number;
    readonly opfsAvailable: boolean;
    readonly hasWebGpu: boolean;
    readonly hasWebGl2: boolean;
    readonly hasWebCodecs: boolean;
    readonly hasVideoDecoder: boolean;
    readonly hasVideoEncoder: boolean;
  };
  readonly browserGpu: {
    readonly capabilityStage: GpuCapabilityStage;
    readonly available: boolean;
    readonly backend?: CompositorBackendKind;
    readonly backendReason?: string;
    readonly hardwareGpu: boolean;
    readonly isFallbackAdapter?: boolean;
    readonly vendor?: string;
    readonly architecture?: string;
    readonly renderer?: string;
    readonly supportedVideoEncoders: readonly string[];
    readonly supportedVideoDecoders: readonly string[];
  };
  readonly previewWorker: PictureWorkerDiagnosticsSnapshot | null;
  readonly renderWorkerBridge: StudioRenderBridgeDiagnostics | null;
  readonly recentStudioEvents: readonly StudioRenderDiagnosticEvent[];
};

export type VerifiedWorkerGpuInfo = {
  readonly backend?: CompositorBackendKind;
  readonly backendReason?: string;
  readonly vendor?: string;
  readonly architecture?: string;
  readonly renderer?: string;
  readonly hardwareAccelerated?: boolean;
  readonly isFallbackAdapter?: boolean;
};

const MAX_STUDIO_DIAGNOSTIC_EVENTS = 50;
const studioDiagnosticEvents: StudioRenderDiagnosticEvent[] = [];
let previewDiagnosticsProvider: (() => Promise<PictureWorkerDiagnosticsSnapshot | null>) | undefined;
let bridgeDiagnosticsProvider: (() => Promise<StudioRenderBridgeDiagnostics | null>) | undefined;
let cachedBaseCapabilitiesPromise: Promise<BrowserGraphicsCapabilities> | undefined;
let verifiedWorkerGpu: VerifiedWorkerGpuInfo | undefined;
const verifiedGpuListeners = new Set<(info: VerifiedWorkerGpuInfo) => void>();

/**
 * Upgrade the browser tab's GPU capability truth from `"probed"` to `"verified"` once a
 * Dedicated Picture Worker completes `createCompositorBackend()`.
 */
export function recordVerifiedWorkerGpuInfo(info: VerifiedWorkerGpuInfo): void {
  const hasSignal = info.backend !== undefined || (typeof info.renderer === "string" && info.renderer.length > 0);
  if (!hasSignal) return;
  const merged: VerifiedWorkerGpuInfo = {
    ...(info.backend !== undefined ? { backend: info.backend } : verifiedWorkerGpu?.backend !== undefined ? { backend: verifiedWorkerGpu.backend } : {}),
    ...(info.backendReason !== undefined ? { backendReason: info.backendReason } : verifiedWorkerGpu?.backendReason !== undefined ? { backendReason: verifiedWorkerGpu.backendReason } : {}),
    ...(info.vendor !== undefined && info.vendor.length > 0 ? { vendor: info.vendor } : verifiedWorkerGpu?.vendor !== undefined ? { vendor: verifiedWorkerGpu.vendor } : {}),
    ...(info.architecture !== undefined && info.architecture.length > 0 ? { architecture: info.architecture } : verifiedWorkerGpu?.architecture !== undefined ? { architecture: verifiedWorkerGpu.architecture } : {}),
    ...(info.renderer !== undefined && info.renderer.length > 0 ? { renderer: info.renderer } : verifiedWorkerGpu?.renderer !== undefined ? { renderer: verifiedWorkerGpu.renderer } : {}),
    ...(typeof info.hardwareAccelerated === "boolean" ? { hardwareAccelerated: info.hardwareAccelerated } : verifiedWorkerGpu?.hardwareAccelerated !== undefined ? { hardwareAccelerated: verifiedWorkerGpu.hardwareAccelerated } : {}),
    ...(typeof info.isFallbackAdapter === "boolean" ? { isFallbackAdapter: info.isFallbackAdapter } : verifiedWorkerGpu?.isFallbackAdapter !== undefined ? { isFallbackAdapter: verifiedWorkerGpu.isFallbackAdapter } : {}),
  };
  const changed = verifiedWorkerGpu === undefined
    || verifiedWorkerGpu.backend !== merged.backend
    || verifiedWorkerGpu.backendReason !== merged.backendReason
    || verifiedWorkerGpu.vendor !== merged.vendor
    || verifiedWorkerGpu.architecture !== merged.architecture
    || verifiedWorkerGpu.renderer !== merged.renderer
    || verifiedWorkerGpu.hardwareAccelerated !== merged.hardwareAccelerated
    || verifiedWorkerGpu.isFallbackAdapter !== merged.isFallbackAdapter;
  verifiedWorkerGpu = merged;
  if (!changed) return;
  for (const listener of [...verifiedGpuListeners]) {
    try { listener(merged); } catch { /* ignore listener errors */ }
  }
}

export function subscribeVerifiedWorkerGpuInfo(
  listener: (info: VerifiedWorkerGpuInfo) => void,
): () => void {
  verifiedGpuListeners.add(listener);
  return () => {
    verifiedGpuListeners.delete(listener);
  };
}

function applyVerifiedWorkerGpu(
  base: BrowserGraphicsCapabilities,
  verified: VerifiedWorkerGpuInfo | undefined,
): BrowserGraphicsCapabilities {
  if (verified === undefined) return base;
  return {
    ...base,
    capabilityStage: "verified",
    ...(verified.backend === undefined ? {} : { gpuBackend: verified.backend }),
    ...(verified.backendReason === undefined ? {} : { gpuBackendReason: verified.backendReason }),
    ...(verified.vendor === undefined ? {} : { gpuVendor: verified.vendor }),
    ...(verified.architecture === undefined ? {} : { gpuArchitecture: verified.architecture }),
    ...(verified.renderer === undefined ? {} : { gpuRenderer: verified.renderer }),
    ...(typeof verified.hardwareAccelerated === "boolean" ? { hardwareGpu: verified.hardwareAccelerated } : {}),
    ...(typeof verified.isFallbackAdapter === "boolean" ? { isFallbackAdapter: verified.isFallbackAdapter } : {}),
  };
}

function sanitizeDetail(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = raw instanceof Error ? (raw.message || raw.name) : String(raw);
  const cleaned = text
    .replace(/(?:https?|blob|data|file|hypit-opfs):\/\/\S+/giu, "<url>")
    .replace(/[A-Za-z]:\\[^\s)'"]+|\/(?:Users|home|var|tmp|opt|mnt)\/[^\s)'"]+/gu, "<path>")
    .trim()
    .slice(0, 240);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** Record a privacy-safe render diagnostic event into the 50-entry Studio ring buffer. */
export function recordStudioRenderDiagnostic(
  kind: string,
  detail?: unknown,
  data?: Readonly<Record<string, string | number | boolean>>,
): void {
  const cleanDetail = sanitizeDetail(detail);
  studioDiagnosticEvents.push({
    at: new Date().toISOString(),
    kind,
    ...(cleanDetail === undefined ? {} : { detail: cleanDetail }),
    ...(data === undefined ? {} : { data }),
  });
  if (studioDiagnosticEvents.length > MAX_STUDIO_DIAGNOSTIC_EVENTS) {
    studioDiagnosticEvents.splice(0, studioDiagnosticEvents.length - MAX_STUDIO_DIAGNOSTIC_EVENTS);
  }
}

export function registerPreviewDiagnosticsProvider(
  provider: () => Promise<PictureWorkerDiagnosticsSnapshot | null>,
): () => void {
  previewDiagnosticsProvider = provider;
  return () => {
    if (previewDiagnosticsProvider === provider) previewDiagnosticsProvider = undefined;
  };
}

export function registerBridgeDiagnosticsProvider(
  provider: () => Promise<StudioRenderBridgeDiagnostics | null>,
): () => void {
  bridgeDiagnosticsProvider = provider;
  return () => {
    if (bridgeDiagnosticsProvider === provider) bridgeDiagnosticsProvider = undefined;
  };
}

async function detectPlatformAndArch(gpuRenderer: string | undefined): Promise<{
  readonly platform?: string;
  readonly arch?: string;
}> {
  if (typeof navigator === "undefined") return {};
  const nav = navigator as Navigator & {
    readonly userAgentData?: {
      readonly platform?: string;
      getHighEntropyValues?(hints: readonly string[]): Promise<{ readonly architecture?: string; readonly platform?: string }>;
    };
  };
  let rawPlatform = nav.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent;
  let arch: string | undefined;
  try {
    const high = await nav.userAgentData?.getHighEntropyValues?.(["architecture", "platform"]);
    if (typeof high?.platform === "string" && high.platform.length > 0) rawPlatform = high.platform;
    if (typeof high?.architecture === "string" && high.architecture.length > 0) {
      const lowerArch = high.architecture.toLowerCase();
      arch = lowerArch === "arm" || lowerArch === "arm64" ? "arm64" : lowerArch === "x86" ? "x64" : lowerArch;
    }
  } catch {
    // High-entropy UA hints are optional.
  }
  const lower = rawPlatform.toLowerCase();
  const platform = lower.includes("mac") || lower.includes("darwin")
    ? "darwin"
    : lower.includes("win")
      ? "win32"
      : lower.includes("linux")
        ? "linux"
        : undefined;
  if (arch === undefined && platform === "darwin" && gpuRenderer !== undefined && /apple|metal/iu.test(gpuRenderer)) {
    arch = "arm64";
  }
  return {
    ...(platform === undefined ? {} : { platform }),
    ...(arch === undefined ? {} : { arch }),
  };
}

async function probeSupportedVideoEncoders(): Promise<readonly string[]> {
  if (typeof VideoEncoder === "undefined" || typeof VideoEncoder.isConfigSupported !== "function") return [];
  const candidates = ["avc1.4d4028", "avc1.640028", "vp09.00.31.08", "hvc1.1.6.L120.90"] as const;
  const supported: string[] = [];
  for (const codec of candidates) {
    try {
      const check = await VideoEncoder.isConfigSupported({
        codec,
        width: 1280,
        height: 720,
        framerate: 30,
        bitrate: 6_000_000,
      });
      if (check?.supported === true) supported.push(codec);
    } catch {
      // Ignore unsupported codec configs.
    }
  }
  return supported;
}

async function probeSupportedVideoDecoders(): Promise<readonly string[]> {
  if (typeof VideoDecoder === "undefined" || typeof VideoDecoder.isConfigSupported !== "function") return [];
  const candidates = [
    { codec: "avc1.640028", label: "avc1.640028" },
    { codec: "hvc1.1.6.L120.90", label: "hvc1.1.6.L120.90" },
    { codec: "vp09.00.31.08", label: "vp09.00.31.08" },
    { codec: "vp09.02.31.10.01.01.01.01.00", label: "vp09.02.10bit" },
    { codec: "av01.0.08M.08", label: "av01.0.08M.08" },
  ] as const;
  const supported: string[] = [];
  for (const { codec, label } of candidates) {
    try {
      const hw = await VideoDecoder.isConfigSupported({
        codec,
        codedWidth: 1920,
        codedHeight: 1080,
        hardwareAcceleration: "prefer-hardware",
      });
      if (hw?.supported === true) {
        supported.push(`${label}:hw`);
        continue;
      }
      const sw = await VideoDecoder.isConfigSupported({
        codec,
        codedWidth: 1920,
        codedHeight: 1080,
        hardwareAcceleration: "prefer-software",
      });
      if (sw?.supported === true) supported.push(`${label}:sw`);
    } catch {
      // Ignore unsupported codec configs.
    }
  }
  return supported;
}

/**
 * Main-thread browser graphics & WebCodecs capability snapshot for Studio diagnostics
 * and Host client-profile registration.
 *
 * Uses the single-owner `probeBrowserWebGl2Identity()` and `preselectBackendBeforeWebGpu()`
 * from `@hypit/picture-program`, and never calls `navigator.gpu.requestAdapter` on the main
 * thread — active backend selection and GPU initialization remain owned exclusively by
 * Dedicated Web Workers (`backend-factory.ts`).
 */
export function probeBrowserGraphicsCapabilities(forceRefresh = false): Promise<BrowserGraphicsCapabilities> {
  if (forceRefresh || cachedBaseCapabilitiesPromise === undefined) {
    cachedBaseCapabilitiesPromise = (async (): Promise<BrowserGraphicsCapabilities> => {
      const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator && navigator.gpu !== undefined;
      const webglProbe = probeBrowserWebGl2Identity(forceRefresh);
      const hasWebGl2 = webglProbe.available;
      const hasVideoDecoder = typeof VideoDecoder === "function";
      const hasVideoEncoder = typeof VideoEncoder === "function";
      const hasWebCodecs = hasVideoDecoder && hasVideoEncoder;

      const [{ platform, arch }, supportedVideoEncoders, supportedVideoDecoders, runtimeConfig] = await Promise.all([
        detectPlatformAndArch(webglProbe.renderer ?? undefined),
        probeSupportedVideoEncoders(),
        probeSupportedVideoDecoders(),
        fetchPictureRuntimeConfig("/api/application/render-config"),
      ]);

      const policyPlatform: BackendPolicyPlatform =
        platform === "win32" || platform === "darwin" || platform === "linux" ? platform : "unknown";

      const preselected = preselectBackendBeforeWebGpu({
        ...(runtimeConfig.preferredBackend === undefined ? {} : { preferredBackend: runtimeConfig.preferredBackend }),
        platform: policyPlatform,
        ...(runtimeConfig.hostGpuDriverInfo === undefined ? {} : { hostGpuDriverInfo: runtimeConfig.hostGpuDriverInfo }),
        webglVendor: webglProbe.vendor,
        webglRenderer: webglProbe.renderer,
        hasNavigatorGpu: hasWebGpu,
      });

      const gpuBackend: CompositorBackendKind | undefined = preselected
        ? (preselected.backend === "webgl2" && !hasWebGl2 ? undefined : preselected.backend)
        : (hasWebGpu ? "webgpu" : (hasWebGl2 ? "webgl2" : undefined));
      const gpuBackendReason: string | undefined = preselected?.reason
        ?? (hasWebGpu ? "webgpu-candidate" : (hasWebGl2 ? "no-navigator-gpu" : undefined));
      const gpuVendor = webglProbe.vendor ?? undefined;
      const gpuRenderer = webglProbe.renderer ?? (gpuBackend === "webgpu" ? "WebGPU" : (hasWebGl2 ? "WebGL 2" : undefined));
      const probedDesc = [webglProbe.vendor, webglProbe.renderer].filter(Boolean).join(" ");
      const isSoftware = probedDesc.length > 0 ? isSoftwareGpuText(probedDesc) : !hasWebGpu && !hasWebGl2;
      const isFallbackAdapter = probedDesc.length > 0 ? isSoftware : undefined;
      // Never fabricate `hardwareGpu: true` from a placeholder `"WebGPU"` label when no GPU adapter
      // identity was actually observed; require either non-software probed identity or WebGL 2 support.
      const hardwareGpu = probedDesc.length > 0
        ? !isSoftware
        : (hasWebGl2 && !isSoftware);
      const gpuArchitecture: string | undefined = undefined;

      const finalArch = arch ?? (platform === "darwin" && gpuRenderer !== undefined && /apple|metal/iu.test(gpuRenderer) ? "arm64" : undefined);

      const hardwareConcurrency = typeof navigator !== "undefined"
        && typeof navigator.hardwareConcurrency === "number"
        && navigator.hardwareConcurrency > 0
        ? Math.floor(navigator.hardwareConcurrency)
        : undefined;
      const rawMem = typeof navigator !== "undefined"
        ? (navigator as Navigator & { readonly deviceMemory?: number }).deviceMemory
        : undefined;
      const deviceMemoryGiB = typeof rawMem === "number" && Number.isFinite(rawMem) && rawMem > 0
        ? rawMem
        : undefined;

      return {
        capabilityStage: "probed",
        ...(platform === undefined ? {} : { platform }),
        ...(finalArch === undefined ? {} : { arch: finalArch }),
        hasWebGpu,
        hasWebGl2,
        hasWebCodecs,
        hasVideoDecoder,
        hasVideoEncoder,
        ...(gpuBackend === undefined ? {} : { gpuBackend }),
        ...(gpuBackendReason === undefined ? {} : { gpuBackendReason }),
        ...(gpuVendor === undefined ? {} : { gpuVendor }),
        ...(gpuArchitecture === undefined ? {} : { gpuArchitecture }),
        ...(gpuRenderer === undefined ? {} : { gpuRenderer }),
        hardwareGpu,
        ...(isFallbackAdapter === undefined ? {} : { isFallbackAdapter }),
        ...(hardwareConcurrency === undefined ? {} : { hardwareConcurrency }),
        ...(deviceMemoryGiB === undefined ? {} : { deviceMemoryGiB }),
        supportedVideoEncoders,
        supportedVideoDecoders,
        opfsAvailable: isOpfsAvailable(),
      };
    })();
  }
  return cachedBaseCapabilitiesPromise.then(base => applyVerifiedWorkerGpu(base, verifiedWorkerGpu));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Collect a privacy-safe, copyable JSON render diagnostics snapshot across browser, preview worker, and render bridge. */
export async function collectRenderDiagnosticsSnapshot(): Promise<StudioRenderDiagnosticsSnapshot> {
  const [caps, previewWorker, renderWorkerBridge] = await Promise.all([
    probeBrowserGraphicsCapabilities(true),
    previewDiagnosticsProvider !== undefined
      ? withTimeout(previewDiagnosticsProvider(), 1_200, null)
      : Promise.resolve(null),
    bridgeDiagnosticsProvider !== undefined
      ? withTimeout(bridgeDiagnosticsProvider(), 1_200, null)
      : Promise.resolve(null),
  ]);

  return {
    schema: "hypit.render-diagnostics.v1",
    capturedAt: new Date().toISOString(),
    environment: {
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
      ...(caps.platform === undefined ? {} : { platform: caps.platform }),
      ...(caps.arch === undefined ? {} : { arch: caps.arch }),
      language: typeof navigator !== "undefined" ? navigator.language : "",
      isSecureContext: typeof window !== "undefined" ? Boolean(window.isSecureContext) : false,
      ...(caps.hardwareConcurrency === undefined ? {} : { hardwareConcurrency: caps.hardwareConcurrency }),
      ...(caps.deviceMemoryGiB === undefined ? {} : { deviceMemoryGiB: caps.deviceMemoryGiB }),
      devicePixelRatio: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
      opfsAvailable: caps.opfsAvailable,
      hasWebGpu: caps.hasWebGpu,
      hasWebGl2: caps.hasWebGl2,
      hasWebCodecs: caps.hasWebCodecs,
      hasVideoDecoder: caps.hasVideoDecoder,
      hasVideoEncoder: caps.hasVideoEncoder,
    },
    browserGpu: {
      capabilityStage: caps.capabilityStage,
      available: caps.gpuRenderer !== undefined,
      ...(caps.gpuBackend === undefined ? {} : { backend: caps.gpuBackend }),
      ...(caps.gpuBackendReason === undefined ? {} : { backendReason: caps.gpuBackendReason }),
      hardwareGpu: caps.hardwareGpu,
      ...(caps.isFallbackAdapter === undefined ? {} : { isFallbackAdapter: caps.isFallbackAdapter }),
      ...(caps.gpuVendor === undefined ? {} : { vendor: caps.gpuVendor }),
      ...(caps.gpuArchitecture === undefined ? {} : { architecture: caps.gpuArchitecture }),
      ...(caps.gpuRenderer === undefined ? {} : { renderer: caps.gpuRenderer }),
      supportedVideoEncoders: caps.supportedVideoEncoders,
      supportedVideoDecoders: caps.supportedVideoDecoders,
    },
    previewWorker,
    renderWorkerBridge,
    recentStudioEvents: [...studioDiagnosticEvents],
  };
}

/** Copy the formatted render diagnostics JSON snapshot to the clipboard with a safe fallback. */
export async function copyRenderDiagnosticsSnapshot(): Promise<{ readonly ok: boolean; readonly json: string }> {
  const snapshot = await collectRenderDiagnosticsSnapshot();
  const json = JSON.stringify(snapshot, null, 2);
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(json);
      return { ok: true, json };
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  try {
    if (typeof document !== "undefined" && document.body) {
      const textarea = document.createElement("textarea");
      textarea.value = json;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      textarea.style.pointerEvents = "none";
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand("copy");
      textarea.remove();
      return { ok: copied, json };
    }
  } catch {
    // Ignore clipboard fallback failures.
  }
  return { ok: false, json };
}
