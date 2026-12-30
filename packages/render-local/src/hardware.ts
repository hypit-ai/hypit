import { constants, existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import {
  computeCanonicalVideoTiming,
  isSoftwareGpuText,
  type CompositorBackendKind,
  type CompositorBackendPreference,
  type GpuCapabilityStage,
  type HostGpuAdapterInfo,
  type HostGpuDriverInfo,
  type PictureFrameRate,
  type PictureRasterRequest,
  type PictureRuntimeConfig,
} from "@hypit/picture-program";
import { computeH264TargetBitrate, videoDeliveryFormatSpec, type PictureVideoEncoder, type PictureVideoFormat, type VideoDeliveryFormatSpec } from "@hypit/picture-program/video";
import { buildFfmpegColorimetrySpec, type FfmpegColorimetryInput } from "./media/picture-decode.js";
import { runBoundedMediaProcess } from "./media/process.js";

export { computeH264TargetBitrate };

export type GpuRendererInfo = {
  readonly backend?: CompositorBackendKind;
  readonly backendReason?: string;
  readonly vendor: string;
  readonly renderer: string;
  readonly hardwareAccelerated: boolean;
};

/** Resolve compositor backend preference from explicit option or `HYPIT_RENDER_BACKEND` env var. */
export function resolvePreferredRenderBackend(
  explicit?: CompositorBackendPreference,
): CompositorBackendPreference {
  if (explicit === "webgpu" || explicit === "webgl2" || explicit === "auto") return explicit;
  const raw = process.env.HYPIT_RENDER_BACKEND?.trim().toLowerCase();
  if (raw === "webgpu" || raw === "webgl2" || raw === "auto") return raw;
  return "auto";
}

const HOST_GPU_PROBE_RETRY_COOLDOWN_MS = 30_000;
let cachedHostGpuDriverInfo: HostGpuDriverInfo | undefined;
let inFlightHostGpuDriverProbe: Promise<HostGpuDriverInfo | null> | undefined;
let lastFailedHostGpuProbeAt = 0;

/**
 * Probe OS-level GPU driver metadata across all Windows display adapters so Tier 2 backend
 * policy can distinguish single-Intel machines from dual-GPU (Intel iGPU + NVIDIA/AMD dGPU)
 * laptops before Dawn initializes D3D12. Returns `null` immediately on macOS and Linux.
 */
export function probeHostGpuDriverInfo(): Promise<HostGpuDriverInfo | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  if (cachedHostGpuDriverInfo !== undefined) return Promise.resolve(cachedHostGpuDriverInfo);
  if (inFlightHostGpuDriverProbe !== undefined) return inFlightHostGpuDriverProbe;
  if (lastFailedHostGpuProbeAt > 0 && Date.now() - lastFailedHostGpuProbeAt < HOST_GPU_PROBE_RETRY_COOLDOWN_MS) {
    return Promise.resolve(null);
  }
  const probe = (async (): Promise<HostGpuDriverInfo | null> => {
    try {
      const stdout = await runBoundedMediaProcess({
        executable: "powershell.exe",
        argv: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterCompatibility,DriverVersion | ConvertTo-Json -Compress",
        ],
        timeoutMs: 5_000,
        maxStdoutBytes: 64 * 1024,
      });
      const text = Buffer.from(stdout).toString("utf8").trim();
      if (!text) {
        lastFailedHostGpuProbeAt = Date.now();
        return null;
      }
      const parsed = JSON.parse(text) as
        | { readonly Name?: string; readonly AdapterCompatibility?: string; readonly DriverVersion?: string }
        | readonly { readonly Name?: string; readonly AdapterCompatibility?: string; readonly DriverVersion?: string }[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const adapters: HostGpuAdapterInfo[] = [];
      for (const item of list) {
        if (item === null || typeof item !== "object") continue;
        const vendor = typeof item.AdapterCompatibility === "string" ? item.AdapterCompatibility.trim() : "";
        const renderer = typeof item.Name === "string" ? item.Name.trim() : "";
        const driverVersion = typeof item.DriverVersion === "string" ? item.DriverVersion.trim() : "";
        if (!vendor && !renderer && !driverVersion) continue;
        adapters.push({
          ...(vendor ? { vendor } : {}),
          ...(renderer ? { renderer } : {}),
          ...(driverVersion ? { driverVersion } : {}),
        });
      }
      if (adapters.length === 0) {
        lastFailedHostGpuProbeAt = Date.now();
        return null;
      }
      const result: HostGpuDriverInfo = { adapters };
      cachedHostGpuDriverInfo = result;
      lastFailedHostGpuProbeAt = 0;
      return result;
    } catch {
      lastFailedHostGpuProbeAt = Date.now();
      return null;
    }
  })();
  inFlightHostGpuDriverProbe = probe;
  void probe.finally(() => {
    if (inFlightHostGpuDriverProbe === probe) {
      inFlightHostGpuDriverProbe = undefined;
    }
  });
  return probe;
}

/** True when an HTTP request originates directly from loopback without forwarding headers. */
export function isLoopbackHttpRequest(request: Pick<IncomingMessage, "headers" | "socket">): boolean {
  const forwardedFor = request.headers["x-forwarded-for"];
  if (typeof forwardedFor === "string" && forwardedFor.trim().length > 0) return false;
  const forwarded = request.headers.forwarded;
  if (typeof forwarded === "string" && forwarded.trim().length > 0) return false;
  const addr = request.socket?.remoteAddress ?? "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/**
 * Single-owner builder for `runtime-config.json` shared across RenderStage, NLE preview runtime,
 * and Application diagnostics. Strictly omits host-local GPU driver metadata for non-loopback clients.
 */
export async function buildPictureRuntimeConfig(options: {
  readonly preferredBackend?: CompositorBackendPreference;
  readonly hostGpuDriverInfo?: HostGpuDriverInfo | null;
  readonly isLoopback: boolean;
}): Promise<PictureRuntimeConfig> {
  const preferredBackend = resolvePreferredRenderBackend(options.preferredBackend);
  if (!options.isLoopback) {
    return { preferredBackend };
  }
  const hostGpuDriverInfo = options.hostGpuDriverInfo !== undefined
    ? options.hostGpuDriverInfo
    : await probeHostGpuDriverInfo();
  return {
    preferredBackend,
    ...(hostGpuDriverInfo === null ? {} : { hostGpuDriverInfo }),
  };
}

export type ProbedVideoEncoder = {
  readonly encoder: PictureVideoEncoder;
  readonly hardware: boolean;
};

/** Host-machine CPU, memory, and FFmpeg codec capability profile (strictly Host side). */
export type HostMediaProfile = {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly availableCores: number;
  readonly totalMemoryBytes: number;
  readonly videoEncoder: PictureVideoEncoder;
  readonly hardwareEncoder: boolean;
  readonly hevcEncoder?: PictureVideoEncoder;
  readonly hardwareHevcEncoder?: boolean;
};

/** Render-client GPU, concurrency, and codec profile (strictly Browser/Worker execution side). */
export type RenderClientProfile = {
  readonly clientId: string;
  /** The browser this tab belongs to. Tabs of one browser share its storage. */
  readonly browserId: string;
  readonly visible?: boolean;
  readonly focused?: boolean;
  readonly locality: "loopback" | "remote";
  readonly capabilityStage?: GpuCapabilityStage;
  readonly platform?: string;
  readonly arch?: string;
  readonly gpuBackend?: CompositorBackendKind;
  readonly gpuBackendReason?: string;
  readonly gpuVendor?: string;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly hardwareConcurrency?: number;
  readonly deviceMemoryGiB?: number;
  readonly supportedVideoEncoders?: readonly string[];
  readonly opfsAvailable?: boolean;
};

const h264Crf: Record<PictureRasterRequest["quality"], number> = { draft: 28, standard: 23, high: 18 };
const hardwareCq: Record<PictureRasterRequest["quality"], number> = { draft: 26, standard: 21, high: 17 };

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateChromiumPaths(): readonly string[] {
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
  }
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA ?? "";
    return [
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      ...(localAppData ? [join(localAppData, "Google", "Chrome", "Application", "chrome.exe")] : []),
      join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/snap/bin/chromium",
  ];
}

let cachedDefaultChromium: Promise<string> | undefined;

/** Discover a usable Chromium-family browser across macOS, Windows (Chrome/Edge), and Linux. */
export async function resolveDefaultChromiumPath(explicitPath?: string): Promise<string> {
  if (explicitPath !== undefined && explicitPath.trim().length > 0) return explicitPath.trim();
  cachedDefaultChromium ??= (async () => {
    const candidates = candidateChromiumPaths();
    for (const candidate of candidates) {
      if (await isExecutableFile(candidate)) return candidate;
    }
    return candidates[0]!;
  })();
  return await cachedDefaultChromium;
}

/**
 * Returns true when Windows host GPU probing enumerated at least one display adapter and every
 * enumerated adapter is a virtual/software display adapter (e.g. Hyper-V / Microsoft Basic Display).
 */
export function isSoftwareOnlyHostGpu(hostGpuDriverInfo: HostGpuDriverInfo | null | undefined): boolean {
  const adapters = hostGpuDriverInfo?.adapters;
  if (!adapters || adapters.length === 0) return false;
  return adapters.every((adapter) => {
    const label = [adapter.vendor, adapter.renderer]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .join(" ");
    return label.length > 0 && isSoftwareGpuText(label);
  });
}

/** Platform-tuned WebGPU and WebCodecs hardware acceleration flags for headless Chromium rendering. */
export function chromiumGpuLaunchArgs(hostGpuDriverInfo?: HostGpuDriverInfo | null): readonly string[] {
  const headlessPacing = [
    "--disable-gpu-vsync",
    "--disable-frame-rate-limit",
  ];
  if (process.platform === "darwin") {
    return [
      "--use-gl=angle",
      "--use-angle=metal",
      "--enable-accelerated-video-decode",
      "--enable-accelerated-video-encode",
      ...headlessPacing,
    ];
  }
  if (process.platform === "win32") {
    // On real Windows GPUs (Intel/NVIDIA/AMD), strictly respect Chromium's native gpu_driver_bug_list
    // and never pass `--ignore-gpu-blocklist`, `--disable-domain-blocking-for-3d-apis`, or experimental
    // encode overrides that force unsupported/discontinued WDDM drivers onto WebGPU D3D12.
    // On GPU-less Windows VMs whose only Win32_VideoController adapters are virtual/software adapters
    // (e.g. Microsoft Hyper-V Video / Basic Display Adapter), Chromium's blocklist disables both
    // Microsoft WARP WebGPU and WebGL 2 unless `--ignore-gpu-blocklist` is passed.
    const softwareOnlyHost = isSoftwareOnlyHostGpu(hostGpuDriverInfo)
      || (Boolean(process.env.CI) && (!hostGpuDriverInfo || hostGpuDriverInfo.adapters.length === 0));
    return [
      "--use-gl=angle",
      "--use-angle=d3d11",
      ...(softwareOnlyHost ? ["--ignore-gpu-blocklist", "--enable-unsafe-swiftshader"] : []),
      ...headlessPacing,
    ];
  }
  const linuxBase = [
    "--ignore-gpu-blocklist",
    "--disable-domain-blocking-for-3d-apis",
    "--enable-accelerated-video-decode",
    "--enable-accelerated-video-encode",
    ...headlessPacing,
  ];
  const hasLinuxGpu = existsSync("/dev/dri/renderD128") || existsSync("/dev/nvidia0");
  if (!hasLinuxGpu) {
    return [
      "--enable-unsafe-webgpu",
      "--enable-unsafe-swiftshader",
      "--enable-features=Vulkan",
      "--use-vulkan=swiftshader",
      "--use-webgpu-adapter=swiftshader",
      "--disable-vulkan-surface",
      "--disable-dev-shm-usage",
      ...linuxBase,
    ];
  }
  return [
    "--enable-unsafe-webgpu",
    "--enable-features=Vulkan,VaapiVideoDecoder,VaapiVideoEncoder",
    "--disable-dev-shm-usage",
    ...linuxBase,
  ];
}

function candidateEncodersForPlatform(): readonly PictureVideoEncoder[] {
  if (process.platform === "darwin") {
    return ["h264_videotoolbox", "libx264"];
  }
  if (process.platform === "win32") {
    return ["h264_nvenc", "h264_amf", "h264_qsv", "h264_mf", "libx264"];
  }
  return ["h264_nvenc", "h264_vaapi", "libx264"];
}

function candidateHevcEncodersForPlatform(): readonly PictureVideoEncoder[] {
  if (process.platform === "darwin") {
    return ["hevc_videotoolbox", "libx265"];
  }
  if (process.platform === "win32") {
    return ["hevc_nvenc", "hevc_amf", "hevc_qsv", "hevc_mf", "libx265"];
  }
  return ["hevc_nvenc", "hevc_vaapi", "libx265"];
}

async function testEncoder(ffmpegPath: string, encoder: PictureVideoEncoder): Promise<boolean> {
  if ((encoder === "h264_vaapi" || encoder === "hevc_vaapi") && !existsSync("/dev/dri/renderD128")) return false;
  const isVaapi = encoder === "h264_vaapi" || encoder === "hevc_vaapi";
  const isHevc = encoder.startsWith("hevc_") || encoder === "libx265";
  const isVideoToolbox = encoder === "h264_videotoolbox" || encoder === "hevc_videotoolbox";
  const args = isVaapi
    ? [
        "-hide_banner", "-loglevel", "error",
        "-vaapi_device", "/dev/dri/renderD128",
        "-f", "lavfi", "-i", "color=black:s=64x64:d=0.04:r=25",
        "-vf", isHevc ? "format=p010,hwupload" : "format=nv12,hwupload",
        "-frames:v", "1", "-c:v", encoder, "-f", "null", "-",
      ]
    : [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=black:s=64x64:d=0.04:r=25",
        "-frames:v", "1",
        "-pix_fmt", isHevc ? (encoder === "libx265" ? "yuv420p10le" : "p010le") : "yuv420p",
        "-c:v", encoder,
        ...(isHevc && encoder !== "hevc_mf" ? ["-profile:v", "main10"] : []),
        ...(isVideoToolbox ? ["-allow_sw", "0"] : []),
        ...(encoder === "libx265" ? ["-x265-params", "log-level=error"] : []),
        "-f", "null", "-",
      ];
  try {
    await runBoundedMediaProcess({
      executable: ffmpegPath,
      argv: args,
      timeoutMs: 5_000,
      maxStdoutBytes: 256 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

const probedEncoders = new Map<string, Promise<ProbedVideoEncoder>>();
const probedHevcEncoders = new Map<string, Promise<ProbedVideoEncoder | undefined>>();
const probedAvailableEncoderSet = new Map<string, Promise<ReadonlySet<string>>>();

/** Run a fast cached 64x64 1-frame live probe to find the best real H.264 encoder on this host. */
export function probeLocalVideoEncoder(ffmpegPath: string): Promise<ProbedVideoEncoder> {
  const existing = probedEncoders.get(ffmpegPath);
  if (existing !== undefined) return existing;
  const probe = (async (): Promise<ProbedVideoEncoder> => {
    for (const candidate of candidateEncodersForPlatform()) {
      if (candidate === "libx264") return { encoder: "libx264", hardware: false };
      if (await testEncoder(ffmpegPath, candidate)) {
        return { encoder: candidate, hardware: true };
      }
    }
    return { encoder: "libx264", hardware: false };
  })();
  probedEncoders.set(ffmpegPath, probe);
  return probe;
}

/** Run a fast cached 64x64 1-frame live probe to find the best real HEVC (H.265) encoder on this host. */
export function probeLocalHevcEncoder(ffmpegPath: string): Promise<ProbedVideoEncoder | undefined> {
  const existing = probedHevcEncoders.get(ffmpegPath);
  if (existing !== undefined) return existing;
  const probe = (async (): Promise<ProbedVideoEncoder | undefined> => {
    for (const candidate of candidateHevcEncodersForPlatform()) {
      if (await testEncoder(ffmpegPath, candidate)) {
        return { encoder: candidate, hardware: candidate !== "libx265" };
      }
    }
    return undefined;
  })();
  probedHevcEncoders.set(ffmpegPath, probe);
  return probe;
}

/** Check (with caching) whether a named FFmpeg encoder is compiled into this host's FFmpeg binary. */
export async function probeLocalFfmpegEncoderAvailable(ffmpegPath: string, encoderName: string): Promise<boolean> {
  let promise = probedAvailableEncoderSet.get(ffmpegPath);
  if (promise === undefined) {
    promise = runBoundedMediaProcess({
      executable: ffmpegPath,
      argv: ["-hide_banner", "-encoders"],
      timeoutMs: 10_000,
      maxStdoutBytes: 2 * 1024 * 1024,
    })
      .then((bytes) => {
        const stdout = Buffer.from(bytes).toString("utf8");
        const names = new Set<string>();
        for (const line of stdout.split(/\r?\n/u)) {
          const match = /^\s*[VASF.BDX]{6}\s+([A-Za-z0-9_-]+)/u.exec(line);
          if (match !== null) names.add(match[1]!);
        }
        return names;
      })
      .catch(() => new Set<string>());
    probedAvailableEncoderSet.set(ffmpegPath, promise);
  }
  const available = await promise;
  return available.has(encoderName);
}

export type BuiltH264EncoderArgs = {
  readonly inputArgs: readonly string[];
  readonly outputArgs: readonly string[];
};

/** Probe host-machine CPU, RAM, and FFmpeg encoder capabilities without starting any browser. */
export async function probeHostMediaProfile(ffmpegPath: string): Promise<HostMediaProfile> {
  const [h264, hevc] = await Promise.all([
    probeLocalVideoEncoder(ffmpegPath),
    probeLocalHevcEncoder(ffmpegPath),
  ]);
  return {
    platform: process.platform,
    arch: process.arch,
    availableCores: availableParallelism(),
    totalMemoryBytes: totalmem(),
    videoEncoder: h264.encoder,
    hardwareEncoder: h264.hardware,
    ...(hevc === undefined ? {} : { hevcEncoder: hevc.encoder, hardwareHevcEncoder: hevc.hardware }),
  };
}

/** Merge observed worker GPU identity onto a `RenderClientProfile`. */
export function enrichRenderClientProfile(
  client: RenderClientProfile | undefined,
  observedGpu?: GpuRendererInfo,
): RenderClientProfile | undefined {
  if (client === undefined) return undefined;
  return observedGpu === undefined
    ? client
    : {
        ...client,
        capabilityStage: "verified",
        ...(observedGpu.backend === undefined ? {} : { gpuBackend: observedGpu.backend }),
        ...(observedGpu.backendReason === undefined ? {} : { gpuBackendReason: observedGpu.backendReason }),
        gpuVendor: observedGpu.vendor,
        gpuRenderer: observedGpu.renderer,
        hardwareGpu: observedGpu.hardwareAccelerated,
      };
}

/** Build a RenderClientProfile for a co-located loopback Chromium render client on this machine. */
export function localRenderClientProfile(gpuInfo?: GpuRendererInfo, clientId = "local"): RenderClientProfile {
  return {
    clientId,
    browserId: clientId,
    locality: "loopback",
    capabilityStage: gpuInfo !== undefined ? "verified" : "probed",
    platform: process.platform,
    arch: process.arch,
    hardwareConcurrency: availableParallelism(),
    deviceMemoryGiB: totalmem() / (1024 * 1024 * 1024),
    ...(gpuInfo === undefined ? {} : {
      ...(gpuInfo.backend === undefined ? {} : { gpuBackend: gpuInfo.backend }),
      ...(gpuInfo.backendReason === undefined ? {} : { gpuBackendReason: gpuInfo.backendReason }),
      gpuVendor: gpuInfo.vendor,
      gpuRenderer: gpuInfo.renderer,
      hardwareGpu: gpuInfo.hardwareAccelerated,
    }),
  };
}

/** Build color-accurate FFmpeg encoding arguments for any probed H.264 encoder, parameterized by output colorimetry. */
export function buildLocalH264EncoderArgs(input: {
  readonly encoder: PictureVideoEncoder;
  readonly quality: PictureRasterRequest["quality"];
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frameRate?: PictureFrameRate;
  readonly videoTrackTimescale?: number;
  readonly gopFrames?: number;
  readonly vfPrefix?: string;
  readonly colorimetry?: FfmpegColorimetryInput;
  readonly faststart?: boolean;
  readonly threads?: number;
  /** `vfPrefix` already yields GPU frames the encoder accepts directly (VideoToolbox). */
  readonly gpuFrames?: boolean;
}): BuiltH264EncoderArgs {
  const bitrate = computeH264TargetBitrate(input.quality, input.width, input.height, input.fps);
  const canonicalTimescale = input.videoTrackTimescale
    ?? (input.frameRate === undefined ? undefined : computeCanonicalVideoTiming(input.frameRate).timescale);
  const gopArgs = input.gopFrames === undefined
    ? []
    : ["-g", String(Math.max(1, Math.round(input.gopFrames))), "-bf", "0"];
  const timescaleArgs = canonicalTimescale === undefined
    ? []
    : ["-video_track_timescale", String(canonicalTimescale)];
  const threadArgs = input.threads !== undefined && input.threads > 0 ? ["-threads", String(Math.floor(input.threads))] : [];
  const color = buildFfmpegColorimetrySpec(input.colorimetry);
  const colorTags = [
    ...gopArgs,
    ...timescaleArgs,
    ...threadArgs,
    ...color.ffmpegColorArgs,
    ...(input.faststart === false ? [] : ["-movflags", "+faststart"]),
  ];
  const colorFilter = input.vfPrefix === undefined
    ? color.rgbToYuvFilter
    : input.vfPrefix;

  switch (input.encoder) {
    case "h264_videotoolbox":
      return {
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, ...(input.gpuFrames === true ? [] : ["-pix_fmt", "yuv420p"]),
          "-c:v", "h264_videotoolbox", "-profile:v", "high",
          "-b:v", String(bitrate),
          "-maxrate", String(Math.round(bitrate * 1.5)),
          "-bufsize", String(bitrate * 2),
          "-allow_sw", "0", "-realtime", "0",
          ...colorTags,
        ],
      };
    case "h264_nvenc":
      return {
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq",
          "-rc", "vbr", "-cq", String(hardwareCq[input.quality]), "-b:v", "0",
          "-profile:v", "high",
          ...colorTags,
        ],
      };
    case "h264_amf":
      return {
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "h264_amf", "-quality", "balanced",
          "-rc", "cqp", "-qp_i", String(hardwareCq[input.quality]), "-qp_p", String(hardwareCq[input.quality]),
          ...colorTags,
        ],
      };
    case "h264_qsv":
      return {
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "h264_qsv", "-preset", "medium",
          "-global_quality", String(hardwareCq[input.quality]),
          ...colorTags,
        ],
      };
    case "h264_mf":
      return {
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "h264_mf", "-b:v", String(bitrate),
          "-bsf:v", color.h264MetadataBsf,
          ...colorTags,
        ],
      };
    case "h264_vaapi":
      return {
        inputArgs: ["-vaapi_device", "/dev/dri/renderD128"],
        outputArgs: [
          "-vf", `${colorFilter},format=nv12,hwupload`,
          "-c:v", "h264_vaapi", "-qp", String(hardwareCq[input.quality]),
          ...colorTags,
        ],
      };
    default:
      return {
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "libx264", "-preset", "fast", "-crf", String(h264Crf[input.quality]),
          "-x264-params", color.x264ColorParams,
          ...colorTags,
        ],
      };
  }
}

export type BuiltVideoFormatEncoderArgs = BuiltH264EncoderArgs & {
  readonly encoder: PictureVideoEncoder;
  readonly codec: string;
  readonly mediaType: VideoDeliveryFormatSpec["mediaType"];
};

const hevcCrf: Record<PictureRasterRequest["quality"], number> = { draft: 30, standard: 24, high: 19 };

function buildLocalHevcEncoderArgs(input: {
  readonly encoder: PictureVideoEncoder;
  readonly quality: PictureRasterRequest["quality"];
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly colorimetry?: FfmpegColorimetryInput;
  readonly faststart?: boolean;
  readonly threads?: number;
  readonly videoTrackTimescale?: number;
}): BuiltVideoFormatEncoderArgs {
  // HEVC delivers equivalent perceptual quality at ~70% of H.264 bitrate.
  const bitrate = Math.max(1_000_000, Math.round(computeH264TargetBitrate(input.quality, input.width, input.height, input.fps) * 0.7));
  const color = buildFfmpegColorimetrySpec(input.colorimetry);
  const colorFilter = color.rgbToYuvFilter;
  const threadArgs = input.threads !== undefined && input.threads > 0 ? ["-threads", String(Math.floor(input.threads))] : [];
  const colorTags = [
    ...threadArgs,
    "-tag:v", "hvc1",
    ...(input.videoTrackTimescale === undefined ? [] : ["-video_track_timescale", String(input.videoTrackTimescale)]),
    ...color.ffmpegColorArgs,
    ...(input.faststart === false ? [] : ["-movflags", "+faststart"]),
  ];

  switch (input.encoder) {
    case "hevc_videotoolbox":
      return {
        encoder: "hevc_videotoolbox",
        codec: "hvc1",
        mediaType: "video/mp4",
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "p010le",
          "-c:v", "hevc_videotoolbox", "-profile:v", "main10",
          "-b:v", String(bitrate),
          "-maxrate", String(Math.round(bitrate * 1.5)),
          "-bufsize", String(bitrate * 2),
          "-allow_sw", "0", "-realtime", "0",
          ...colorTags,
        ],
      };
    case "hevc_nvenc":
      return {
        encoder: "hevc_nvenc",
        codec: "hvc1",
        mediaType: "video/mp4",
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "p010le",
          "-c:v", "hevc_nvenc", "-profile:v", "main10", "-preset", "p4", "-tune", "hq",
          "-rc", "vbr", "-cq", String(hardwareCq[input.quality] + 2), "-b:v", "0",
          ...colorTags,
        ],
      };
    case "hevc_amf":
      return {
        encoder: "hevc_amf",
        codec: "hvc1",
        mediaType: "video/mp4",
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "p010le",
          "-c:v", "hevc_amf", "-profile:v", "main10", "-quality", "balanced",
          "-rc", "cqp", "-qp_i", String(hardwareCq[input.quality] + 2), "-qp_p", String(hardwareCq[input.quality] + 2),
          ...colorTags,
        ],
      };
    case "hevc_qsv":
      return {
        encoder: "hevc_qsv",
        codec: "hvc1",
        mediaType: "video/mp4",
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "p010le",
          "-c:v", "hevc_qsv", "-profile:v", "main10", "-preset", "medium",
          "-global_quality", String(hardwareCq[input.quality] + 2),
          ...colorTags,
        ],
      };
    case "hevc_mf":
      return {
        encoder: "hevc_mf",
        codec: "hvc1",
        mediaType: "video/mp4",
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "p010le",
          "-c:v", "hevc_mf", "-b:v", String(bitrate),
          ...colorTags,
        ],
      };
    case "hevc_vaapi":
      return {
        encoder: "hevc_vaapi",
        codec: "hvc1",
        mediaType: "video/mp4",
        inputArgs: ["-vaapi_device", "/dev/dri/renderD128"],
        outputArgs: [
          "-vf", `${colorFilter},format=p010,hwupload`,
          "-c:v", "hevc_vaapi", "-profile:v", "main10", "-qp", String(hardwareCq[input.quality] + 2),
          ...colorTags,
        ],
      };
    default:
      return {
        encoder: "libx265",
        codec: "hvc1",
        mediaType: "video/mp4",
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "yuv420p10le",
          "-c:v", "libx265", "-profile:v", "main10", "-preset", input.quality === "high" ? "medium" : "fast",
          "-crf", String(hevcCrf[input.quality]),
          "-x265-params", `log-level=error:${color.x265ColorParams}`,
          ...colorTags,
        ],
      };
  }
}

/**
 * Build deterministic FFmpeg encoding arguments for every non-H.264 format in the
 * finite `VIDEO_DELIVERY_FORMAT_SPECS` table over the unified `raw-rgba` Sink B.
 */
export function buildLocalVideoFormatEncoderArgs(input: {
  readonly format: Exclude<PictureVideoFormat, "png" | "jpg">;
  readonly alpha: "opaque" | "straight";
  readonly quality: PictureRasterRequest["quality"];
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly frameRate?: PictureFrameRate;
  readonly gopFrames?: number;
  readonly encoder?: PictureVideoEncoder;
  readonly colorimetry?: FfmpegColorimetryInput;
  readonly loop?: number;
  readonly faststart?: boolean;
  readonly threads?: number;
  readonly videoTrackTimescale?: number;
}): BuiltVideoFormatEncoderArgs {
  const spec = videoDeliveryFormatSpec(input.format);
  const color = buildFfmpegColorimetrySpec(input.colorimetry);
  const colorFilter = color.rgbToYuvFilter;
  const threadArgs = input.threads !== undefined && input.threads > 0 ? ["-threads", String(Math.floor(input.threads))] : [];
  const colorTags = [
    ...threadArgs,
    ...color.ffmpegColorArgs,
  ];
  const faststart = input.faststart ?? spec.faststart ?? false;

  switch (input.format) {
    case "mp4": {
      const encoder = input.encoder ?? spec.softwareFallbackEncoder ?? "libx264";
      const built = buildLocalH264EncoderArgs({
        encoder,
        quality: input.quality,
        width: input.width ?? 1920,
        height: input.height ?? 1080,
        fps: input.fps ?? 30,
        ...(input.frameRate === undefined ? {} : { frameRate: input.frameRate }),
        ...(input.gopFrames === undefined ? {} : { gopFrames: input.gopFrames }),
        ...(input.colorimetry === undefined ? {} : { colorimetry: input.colorimetry }),
        faststart,
        ...(input.threads === undefined ? {} : { threads: input.threads }),
        ...(input.videoTrackTimescale === undefined ? {} : { videoTrackTimescale: input.videoTrackTimescale }),
      });
      return {
        encoder,
        codec: spec.defaultCodec,
        mediaType: spec.mediaType,
        inputArgs: built.inputArgs,
        outputArgs: built.outputArgs,
      };
    }

    case "mp4-hevc":
      return buildLocalHevcEncoderArgs({
        encoder: input.encoder ?? spec.softwareFallbackEncoder ?? "libx265",
        quality: input.quality,
        width: input.width ?? 1920,
        height: input.height ?? 1080,
        fps: input.fps ?? 30,
        ...(input.colorimetry === undefined ? {} : { colorimetry: input.colorimetry }),
        faststart,
        ...(input.threads === undefined ? {} : { threads: input.threads }),
        ...(input.videoTrackTimescale === undefined ? {} : { videoTrackTimescale: input.videoTrackTimescale }),
      });

    case "mov-prores422hq": {
      const qscale = input.quality === "high" ? 4 : input.quality === "draft" ? 13 : 9;
      return {
        encoder: spec.defaultEncoder,
        codec: spec.defaultCodec,
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter,
          "-pix_fmt", "yuv422p10le",
          "-c:v", spec.defaultEncoder,
          "-profile:v", "3",
          "-vendor", "apl0",
          "-qscale:v", String(qscale),
          ...(input.videoTrackTimescale === undefined ? [] : ["-video_track_timescale", String(input.videoTrackTimescale)]),
          ...colorTags,
          ...(faststart ? ["-movflags", "+faststart"] : []),
        ],
      };
    }

    case "mov-prores4444": {
      const qscale = input.quality === "high" ? 4 : input.quality === "draft" ? 13 : 9;
      const pixFmt = input.alpha === "straight" ? "yuva444p10le" : "yuv444p10le";
      return {
        encoder: spec.defaultEncoder,
        codec: spec.defaultCodec,
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter,
          "-pix_fmt", pixFmt,
          "-c:v", spec.defaultEncoder,
          "-profile:v", "4444",
          "-vendor", "apl0",
          ...(input.alpha === "straight" ? ["-alpha_bits", "16"] : []),
          "-qscale:v", String(qscale),
          ...(input.videoTrackTimescale === undefined ? [] : ["-video_track_timescale", String(input.videoTrackTimescale)]),
          ...colorTags,
          ...(faststart ? ["-movflags", "+faststart"] : []),
        ],
      };
    }

    case "webm-vp9": {
      const crf = input.quality === "high" ? 18 : input.quality === "draft" ? 36 : 28;
      const cpuUsed = input.quality === "high" ? 1 : input.quality === "draft" ? 5 : 3;
      const pixFmt = input.alpha === "straight" ? "yuva420p" : "yuv420p";
      return {
        encoder: spec.defaultEncoder,
        codec: spec.defaultCodec,
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter,
          "-pix_fmt", pixFmt,
          "-c:v", spec.defaultEncoder,
          "-b:v", "0",
          "-crf", String(crf),
          "-row-mt", "1",
          "-deadline", "good",
          "-cpu-used", String(cpuUsed),
          ...(input.alpha === "straight" ? ["-auto-alt-ref", "0"] : []),
          ...colorTags,
        ],
      };
    }

    case "gif": {
      const maxColors = input.quality === "draft" ? 128 : 256;
      const transparent = input.alpha === "straight";
      const dither = input.quality === "draft" ? "bayer:bayer_scale=3" : "sierra2_4a";
      const paletteGen = `palettegen=stats_mode=diff:max_colors=${maxColors}:reserve_transparent=${transparent ? 1 : 0}`;
      const paletteUse = `paletteuse=dither=${dither}${transparent ? ":alpha_threshold=128" : ""}`;
      const loopCount = input.loop ?? 0;
      return {
        encoder: spec.defaultEncoder,
        codec: spec.defaultCodec,
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", `split[s0][s1];[s0]${paletteGen}[p];[s1][p]${paletteUse}`,
          ...threadArgs,
          "-loop", String(loopCount),
          "-f", "gif",
        ],
      };
    }

    case "webp": {
      const q = input.quality === "high" ? 90 : input.quality === "draft" ? 65 : 80;
      const compression = input.quality === "high" ? 5 : 4;
      const pixFmt = input.alpha === "straight" ? "yuva420p" : "yuv420p";
      const loopCount = input.loop ?? 0;
      return {
        encoder: spec.defaultEncoder,
        codec: spec.defaultCodec,
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter,
          "-c:v", spec.defaultEncoder,
          "-pix_fmt", pixFmt,
          "-quality", String(q),
          "-compression_level", String(compression),
          ...colorTags,
          "-loop", String(loopCount),
          "-f", "webp",
        ],
      };
    }
  }
}
