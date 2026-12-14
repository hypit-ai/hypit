import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HtmlRasterRequest } from "@hypit/picture-program";
import { videoDeliveryFormatSpec, type HtmlVideoEncoder, type HtmlVideoFormat, type VideoDeliveryFormatSpec } from "@hypit/picture-program/video";

const execFileAsync = promisify(execFile);

export type GpuRendererInfo = {
  readonly vendor: string;
  readonly renderer: string;
  readonly hardwareAccelerated: boolean;
};

export type ProbedVideoEncoder = {
  readonly encoder: HtmlVideoEncoder;
  readonly hardware: boolean;
};

/** Host-machine CPU, memory, and FFmpeg codec capability profile (strictly Host side). */
export type HostMediaProfile = {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly availableCores: number;
  readonly totalMemoryBytes: number;
  readonly videoEncoder: HtmlVideoEncoder;
  readonly hardwareEncoder: boolean;
  readonly hevcEncoder?: HtmlVideoEncoder;
  readonly hardwareHevcEncoder?: boolean;
};

/** Render-client GPU, concurrency, and codec profile (strictly Browser/Worker execution side). */
export type RenderClientProfile = {
  readonly clientId: string;
  readonly locality: "loopback" | "remote";
  readonly platform?: string;
  readonly arch?: string;
  readonly gpuVendor?: string;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly hardwareConcurrency?: number;
  readonly deviceMemoryGiB?: number;
  readonly supportedVideoEncoders?: readonly string[];
  readonly opfsAvailable?: boolean;
};

const h264Crf: Record<HtmlRasterRequest["quality"], number> = { draft: 28, standard: 23, high: 18 };
const hardwareCq: Record<HtmlRasterRequest["quality"], number> = { draft: 26, standard: 21, high: 17 };
const hardwareBitrate1080p30: Record<HtmlRasterRequest["quality"], number> = {
  draft: 6_000_000,
  standard: 14_000_000,
  high: 26_000_000,
};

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

/** Platform-tuned WebGPU and WebCodecs hardware acceleration flags for headless Chromium rendering. */
export function chromiumGpuLaunchArgs(): readonly string[] {
  const base = [
    "--ignore-gpu-blocklist",
    "--disable-domain-blocking-for-3d-apis",
    "--enable-unsafe-webgpu",
    "--enable-accelerated-video-decode",
    "--enable-accelerated-video-encode",
    "--disable-gpu-vsync",
    "--disable-frame-rate-limit",
  ];
  if (process.platform === "darwin") {
    return ["--use-gl=angle", "--use-angle=metal", ...base];
  }
  if (process.platform === "win32") {
    return [
      "--use-gl=angle",
      "--use-angle=d3d11",
      "--enable-features=D3D12VideoEncodeAccelerator",
      ...base,
    ];
  }
  return [
    "--enable-features=Vulkan,VaapiVideoDecoder,VaapiVideoEncoder",
    "--disable-dev-shm-usage",
    ...base,
  ];
}

function candidateEncodersForPlatform(): readonly HtmlVideoEncoder[] {
  if (process.platform === "darwin") {
    return ["h264_videotoolbox", "libx264"];
  }
  if (process.platform === "win32") {
    return ["h264_nvenc", "h264_amf", "h264_qsv", "h264_mf", "libx264"];
  }
  return ["h264_nvenc", "h264_vaapi", "libx264"];
}

function candidateHevcEncodersForPlatform(): readonly HtmlVideoEncoder[] {
  if (process.platform === "darwin") {
    return ["hevc_videotoolbox", "libx265"];
  }
  if (process.platform === "win32") {
    return ["hevc_nvenc", "hevc_amf", "hevc_qsv", "hevc_mf", "libx265"];
  }
  return ["hevc_nvenc", "hevc_vaapi", "libx265"];
}

async function testEncoder(ffmpegPath: string, encoder: HtmlVideoEncoder): Promise<boolean> {
  if ((encoder === "h264_vaapi" || encoder === "hevc_vaapi") && !existsSync("/dev/dri/renderD128")) return false;
  const isVaapi = encoder === "h264_vaapi" || encoder === "hevc_vaapi";
  const isVideoToolbox = encoder === "h264_videotoolbox" || encoder === "hevc_videotoolbox";
  const args = isVaapi
    ? [
        "-hide_banner", "-loglevel", "error",
        "-vaapi_device", "/dev/dri/renderD128",
        "-f", "lavfi", "-i", "color=black:s=64x64:d=0.04:r=25",
        "-vf", "format=nv12,hwupload",
        "-frames:v", "1", "-c:v", encoder, "-f", "null", "-",
      ]
    : [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=black:s=64x64:d=0.04:r=25",
        "-frames:v", "1", "-pix_fmt", "yuv420p",
        "-c:v", encoder,
        ...(isVideoToolbox ? ["-allow_sw", "0"] : []),
        ...(encoder === "libx265" ? ["-x265-params", "log-level=error"] : []),
        "-f", "null", "-",
      ];
  try {
    await execFileAsync(ffmpegPath, args, { timeout: 5_000, windowsHide: true });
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
    promise = execFileAsync(ffmpegPath, ["-hide_banner", "-encoders"], { timeout: 10_000, windowsHide: true })
      .then(({ stdout }) => {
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

/** Compute resolution- and frame-rate-scaled H.264 target bitrate in bits/sec. */
export function computeH264TargetBitrate(
  quality: HtmlRasterRequest["quality"],
  width: number,
  height: number,
  fps: number,
): number {
  const scaleFactor = Math.max(0.25, (width * height) / (1920 * 1080) * (Math.max(1, fps) / 30));
  return Math.max(1_500_000, Math.min(100_000_000, Math.round(hardwareBitrate1080p30[quality] * scaleFactor)));
}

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

/** Build a RenderClientProfile for a co-located loopback Chromium render client on this machine. */
export function localRenderClientProfile(gpuInfo?: GpuRendererInfo, clientId = "local"): RenderClientProfile {
  return {
    clientId,
    locality: "loopback",
    platform: process.platform,
    arch: process.arch,
    hardwareConcurrency: availableParallelism(),
    deviceMemoryGiB: totalmem() / (1024 * 1024 * 1024),
    ...(gpuInfo === undefined ? {} : {
      gpuVendor: gpuInfo.vendor,
      gpuRenderer: gpuInfo.renderer,
      hardwareGpu: gpuInfo.hardwareAccelerated,
    }),
  };
}

const OS_AND_HOST_MEMORY_RESERVE_MIB = 2048;
const PER_RENDERER_CONTEXT_MIB_1080P = 512;
const PER_RENDERER_CONTEXT_MIB_4K = 768;
const PIXELS_4K = 3840 * 2160;
const MAX_EXPLICIT_PARALLEL_WORKERS = 8;
const DEFAULT_REMOTE_CORES = 4;
const DEFAULT_REMOTE_MEMORY_GIB = 8;

function normalizePlatformFamily(platform: string | undefined): "darwin" | "win32" | "linux" | "unknown" {
  if (platform === undefined) return "unknown";
  const lower = platform.toLowerCase();
  if (lower === "darwin" || lower.includes("mac")) return "darwin";
  if (lower === "win32" || lower.includes("win")) return "win32";
  if (lower === "linux") return "linux";
  return "unknown";
}

function hardwareEncoderSessionCeiling(options: {
  readonly platform?: string;
  readonly arch?: string;
  readonly gpuRenderer?: string;
  readonly hardwareEncoder?: HtmlVideoEncoder;
}): number {
  const renderer = options.gpuRenderer;
  if (renderer !== undefined && /(swiftshader|llvmpipe|softpipe|software|basic render)/iu.test(renderer)) {
    return 1;
  }
  const family = normalizePlatformFamily(options.platform);
  const arch = options.arch?.toLowerCase();
  if (family === "darwin") {
    return arch === "arm64" || (renderer !== undefined && /apple|metal/iu.test(renderer)) ? 6 : 3;
  }
  if (renderer !== undefined) {
    if (/(quadro|tesla|a100|h100|l40|rtx\s*a\d|rtx\s*\d{4}\s*ada)/iu.test(renderer)) {
      return 6;
    }
    if (/(nvidia|geforce|rtx|gtx)/iu.test(renderer)) {
      return 3;
    }
    if (/(radeon|amd|intel|iris|arc|uhd)/iu.test(renderer)) {
      return 4;
    }
    if (/(apple|metal)/iu.test(renderer)) {
      return 6;
    }
  }
  switch (options.hardwareEncoder) {
    case "h264_videotoolbox":
      return arch === "arm64" ? 6 : 3;
    case "h264_nvenc":
      return 3;
    case "h264_amf":
    case "h264_qsv":
    case "h264_mf":
    case "h264_vaapi":
      return 4;
    default:
      return 1;
  }
}

/**
 * Determine the safe concurrent visual export multi-worker budget strictly from the
 * executing render client's profile (`RenderClientProfile`) using the dual CPU+RAM+HW ceiling:
 *   P = min(P_cpu, P_mem, P_hw)
 * where:
 *   - P_cpu = max(1, floor(clientCores / 2))
 *   - P_mem = max(1, floor((clientMemMiB - 2048) / perContextMiB))  (512 MiB <= 1080p, 768 MiB >= 4K)
 *   - P_hw  = client platform / GPU / hardware-encoder concurrent session ceiling.
 *
 * When `client.locality === "remote"`, host OS CPU/RAM/platform are never consulted.
 */
export function parallelExportBudget(options: {
  readonly requested?: number | "auto";
  readonly client?: RenderClientProfile;
  readonly hardwareEncoder?: HtmlVideoEncoder;
  readonly learnedCeiling?: number;
  readonly canvasPixels?: number;
} = {}): number {
  if (typeof options.requested === "number" && Number.isFinite(options.requested)) {
    return Math.max(1, Math.min(MAX_EXPLICIT_PARALLEL_WORKERS, Math.floor(options.requested)));
  }
  const client = options.client ?? localRenderClientProfile();
  if (client.hardwareGpu === false) return 1;

  const isRemote = client.locality === "remote";
  const platform = client.platform ?? (isRemote ? undefined : process.platform);
  const arch = client.arch ?? (isRemote ? undefined : process.arch);
  const hwCeiling = hardwareEncoderSessionCeiling({
    ...(platform === undefined ? {} : { platform }),
    ...(arch === undefined ? {} : { arch }),
    ...(client.gpuRenderer === undefined ? {} : { gpuRenderer: client.gpuRenderer }),
    ...(!isRemote && options.hardwareEncoder !== undefined ? { hardwareEncoder: options.hardwareEncoder } : {}),
  });
  if (hwCeiling <= 1) return 1;

  const logicalCores = Math.max(1, Math.floor(
    client.hardwareConcurrency ?? (isRemote ? DEFAULT_REMOTE_CORES : availableParallelism()),
  ));
  const cpuBudget = Math.max(1, Math.floor(logicalCores / 2));

  const memGiB = client.deviceMemoryGiB ?? (isRemote ? DEFAULT_REMOTE_MEMORY_GIB : totalmem() / (1024 * 1024 * 1024));
  const totalMemMiB = Math.max(0, memGiB * 1024);
  const perContextMiB = (options.canvasPixels ?? 1920 * 1080) >= PIXELS_4K
    ? PER_RENDERER_CONTEXT_MIB_4K
    : PER_RENDERER_CONTEXT_MIB_1080P;
  const memBudget = Math.max(1, Math.floor(Math.max(0, totalMemMiB - OS_AND_HOST_MEMORY_RESERVE_MIB) / perContextMiB));

  let budget = Math.min(cpuBudget, memBudget, hwCeiling);
  if (options.learnedCeiling !== undefined && Number.isFinite(options.learnedCeiling)) {
    budget = Math.min(budget, Math.max(1, Math.floor(options.learnedCeiling)));
  }
  return Math.max(1, budget);
}

/** Build color-accurate BT.709 limited-range FFmpeg encoding arguments for any probed H.264 encoder. */
export function buildLocalH264EncoderArgs(input: {
  readonly encoder: HtmlVideoEncoder;
  readonly quality: HtmlRasterRequest["quality"];
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly gopFrames?: number;
  readonly vfPrefix?: string;
  readonly faststart?: boolean;
  readonly threads?: number;
}): BuiltH264EncoderArgs {
  const bitrate = computeH264TargetBitrate(input.quality, input.width, input.height, input.fps);
  const gopArgs = input.gopFrames === undefined
    ? []
    : ["-g", String(Math.max(1, Math.round(input.gopFrames))), "-bf", "0", "-video_track_timescale", "90000"];
  const threadArgs = input.threads !== undefined && input.threads > 0 ? ["-threads", String(Math.floor(input.threads))] : [];
  const colorTags = [
    ...gopArgs,
    ...threadArgs,
    "-colorspace", "bt709",
    "-color_primaries", "bt709",
    "-color_trc", "bt709",
    "-color_range", "tv",
    ...(input.faststart === false ? [] : ["-movflags", "+faststart"]),
  ];
  const colorFilter = input.vfPrefix === undefined
    ? "scale=in_range=pc:out_range=tv:out_color_matrix=bt709"
    : input.vfPrefix;

  switch (input.encoder) {
    case "h264_videotoolbox":
      return {
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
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
          "-bsf:v", "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0",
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
          "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
          ...colorTags,
        ],
      };
  }
}

export type BuiltVideoFormatEncoderArgs = BuiltH264EncoderArgs & {
  readonly encoder: HtmlVideoEncoder;
  readonly codec: string;
  readonly mediaType: VideoDeliveryFormatSpec["mediaType"];
};

const hevcCrf: Record<HtmlRasterRequest["quality"], number> = { draft: 30, standard: 24, high: 19 };

function buildLocalHevcEncoderArgs(input: {
  readonly encoder: HtmlVideoEncoder;
  readonly quality: HtmlRasterRequest["quality"];
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly faststart?: boolean;
  readonly threads?: number;
}): BuiltVideoFormatEncoderArgs {
  // HEVC delivers equivalent perceptual quality at ~70% of H.264 bitrate.
  const bitrate = Math.max(1_000_000, Math.round(computeH264TargetBitrate(input.quality, input.width, input.height, input.fps) * 0.7));
  const colorFilter = "scale=in_range=pc:out_range=tv:out_color_matrix=bt709,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";
  const threadArgs = input.threads !== undefined && input.threads > 0 ? ["-threads", String(Math.floor(input.threads))] : [];
  const colorTags = [
    ...threadArgs,
    "-tag:v", "hvc1",
    "-colorspace", "bt709",
    "-color_primaries", "bt709",
    "-color_trc", "bt709",
    "-color_range", "tv",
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
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "hevc_videotoolbox",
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
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "hevc_nvenc", "-preset", "p4", "-tune", "hq",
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
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "hevc_amf", "-quality", "balanced",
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
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "hevc_qsv", "-preset", "medium",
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
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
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
          "-vf", `${colorFilter},format=nv12,hwupload`,
          "-c:v", "hevc_vaapi", "-qp", String(hardwareCq[input.quality] + 2),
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
          "-vf", colorFilter, "-pix_fmt", "yuv420p",
          "-c:v", "libx265", "-preset", input.quality === "high" ? "medium" : "fast",
          "-crf", String(hevcCrf[input.quality]),
          "-x265-params", "log-level=error:colorprim=bt709:transfer=bt709:colormatrix=bt709",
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
  readonly format: Exclude<HtmlVideoFormat, "mp4">;
  readonly alpha: "opaque" | "straight";
  readonly quality: HtmlRasterRequest["quality"];
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly encoder?: HtmlVideoEncoder;
  readonly loop?: number;
  readonly faststart?: boolean;
  readonly threads?: number;
  readonly videoTrackTimescale?: number;
}): BuiltVideoFormatEncoderArgs {
  const spec = videoDeliveryFormatSpec(input.format);
  const colorFilter = "scale=in_range=pc:out_range=tv:out_color_matrix=bt709,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";
  const threadArgs = input.threads !== undefined && input.threads > 0 ? ["-threads", String(Math.floor(input.threads))] : [];
  const colorTags = [
    ...threadArgs,
    "-colorspace", "bt709",
    "-color_primaries", "bt709",
    "-color_trc", "bt709",
    "-color_range", "tv",
  ];

  switch (input.format) {
    case "mp4-hevc":
      return buildLocalHevcEncoderArgs({
        encoder: input.encoder ?? "libx265",
        quality: input.quality,
        width: input.width ?? 1920,
        height: input.height ?? 1080,
        fps: input.fps ?? 30,
        ...(input.faststart === undefined ? {} : { faststart: input.faststart }),
        ...(input.threads === undefined ? {} : { threads: input.threads }),
      });

    case "mov-prores422hq": {
      const qscale = input.quality === "high" ? 4 : input.quality === "draft" ? 13 : 9;
      return {
        encoder: "prores_ks",
        codec: "prores_422_hq",
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter,
          "-pix_fmt", "yuv422p10le",
          "-c:v", "prores_ks",
          "-profile:v", "3",
          "-vendor", "apl0",
          "-qscale:v", String(qscale),
          ...(input.videoTrackTimescale === undefined ? [] : ["-video_track_timescale", String(input.videoTrackTimescale)]),
          ...colorTags,
          ...(input.faststart === false ? [] : ["-movflags", "+faststart"]),
        ],
      };
    }

    case "mov-prores4444": {
      const qscale = input.quality === "high" ? 4 : input.quality === "draft" ? 13 : 9;
      const pixFmt = input.alpha === "straight" ? "yuva444p10le" : "yuv444p10le";
      return {
        encoder: "prores_ks",
        codec: "prores_4444",
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter,
          "-pix_fmt", pixFmt,
          "-c:v", "prores_ks",
          "-profile:v", "4444",
          "-vendor", "apl0",
          ...(input.alpha === "straight" ? ["-alpha_bits", "16"] : []),
          "-qscale:v", String(qscale),
          ...(input.videoTrackTimescale === undefined ? [] : ["-video_track_timescale", String(input.videoTrackTimescale)]),
          ...colorTags,
          ...(input.faststart === false ? [] : ["-movflags", "+faststart"]),
        ],
      };
    }

    case "webm-vp9": {
      const crf = input.quality === "high" ? 18 : input.quality === "draft" ? 36 : 28;
      const cpuUsed = input.quality === "high" ? 1 : input.quality === "draft" ? 5 : 3;
      const pixFmt = input.alpha === "straight" ? "yuva420p" : "yuv420p";
      return {
        encoder: "libvpx-vp9",
        codec: "vp9",
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", colorFilter,
          "-pix_fmt", pixFmt,
          "-c:v", "libvpx-vp9",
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
        encoder: "gif",
        codec: "gif",
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", `split[s0][s1];[s0]${paletteGen}[p];[s1][p]${paletteUse}`,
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
        encoder: "libwebp_anim",
        codec: "webp",
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-c:v", "libwebp_anim",
          "-pix_fmt", pixFmt,
          "-quality", String(q),
          "-compression_level", String(compression),
          "-loop", String(loopCount),
          "-f", "webp",
        ],
      };
    }

    case "png": {
      const compression = input.quality === "draft" ? 1 : input.quality === "high" ? 6 : 3;
      return {
        encoder: "png",
        codec: "png",
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-c:v", "png",
          "-pix_fmt", input.alpha === "straight" ? "rgba" : "rgb24",
          "-compression_level", String(compression),
          "-f", "image2",
        ],
      };
    }

    case "jpg": {
      const q = input.quality === "high" ? 2 : input.quality === "draft" ? 7 : 4;
      return {
        encoder: "mjpeg",
        codec: "mjpeg",
        mediaType: spec.mediaType,
        inputArgs: [],
        outputArgs: [
          "-vf", "scale=in_range=pc:out_range=pc:out_color_matrix=bt709",
          "-c:v", "mjpeg",
          "-pix_fmt", "yuvj420p",
          "-q:v", String(q),
          "-f", "image2",
        ],
      };
    }
  }
}
