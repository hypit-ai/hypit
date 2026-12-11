import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HtmlRasterRequest } from "@hypit/picture-program";
import type { HtmlVideoEncoder, HtmlVideoFormat } from "@hypit/picture-program/video";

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

/** Platform-tuned GPU and WebCodecs hardware acceleration flags for headless Chromium rendering. */
export function chromiumGpuLaunchArgs(): readonly string[] {
  const base = [
    "--ignore-gpu-blocklist",
    "--disable-domain-blocking-for-3d-apis",
    "--enable-unsafe-webgpu",
    "--enable-accelerated-video-decode",
    "--enable-accelerated-video-encode",
    "--enable-blink-features=CanvasDrawElement",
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
    "--enable-features=VaapiVideoDecoder,VaapiVideoEncoder,Vulkan",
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

async function testEncoder(ffmpegPath: string, encoder: HtmlVideoEncoder): Promise<boolean> {
  if (encoder === "h264_vaapi" && !existsSync("/dev/dri/renderD128")) return false;
  const args = encoder === "h264_vaapi"
    ? [
        "-hide_banner", "-loglevel", "error",
        "-vaapi_device", "/dev/dri/renderD128",
        "-f", "lavfi", "-i", "color=black:s=64x64:d=0.04:r=25",
        "-vf", "format=nv12,hwupload",
        "-frames:v", "1", "-c:v", "h264_vaapi", "-f", "null", "-",
      ]
    : [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=black:s=64x64:d=0.04:r=25",
        "-frames:v", "1", "-pix_fmt", "yuv420p",
        "-c:v", encoder,
        ...(encoder === "h264_videotoolbox" ? ["-allow_sw", "0"] : []),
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

const OS_AND_HOST_MEMORY_RESERVE_MIB = 2048;
const PER_RENDERER_CONTEXT_MIB_1080P = 512;
const PER_RENDERER_CONTEXT_MIB_4K = 768;
const PIXELS_4K = 3840 * 2160;
const MAX_EXPLICIT_PARALLEL_WORKERS = 8;

function hardwareEncoderSessionCeiling(options: {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly gpuRenderer?: string;
  readonly hardwareEncoder?: HtmlVideoEncoder;
}): number {
  const renderer = options.gpuRenderer;
  if (renderer !== undefined && /(swiftshader|llvmpipe|softpipe|software|basic render)/iu.test(renderer)) {
    return 1;
  }
  if (options.platform === "darwin") {
    return options.arch === "arm64" ? 6 : 3;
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
  }
  switch (options.hardwareEncoder) {
    case "h264_videotoolbox":
      return options.arch === "arm64" ? 6 : 3;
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
 * Determine the safe concurrent WebCodecs multi-renderer worker budget using a standard
 * multi-process resource budget (Chromium / Remotion dual CPU+RAM constraint + vendor HW
 * encoder session ceiling):
 *   P = min(P_cpu, P_mem, P_hw)
 * where:
 *   - P_cpu = max(1, floor(availableParallelism() / 2))
 *   - P_mem = max(1, floor((totalMemMiB - 2048) / perContextMiB))  (512 MiB <= 1080p, 768 MiB >= 4K)
 *   - P_hw  = platform / GPU / hardware-encoder concurrent session ceiling.
 */
export function parallelWebCodecsBudget(options: {
  readonly requested?: number | "auto";
  readonly gpuRenderer?: string;
  readonly hardwareEncoder?: HtmlVideoEncoder;
  readonly canvasPixels?: number;
  readonly availableCores?: number;
  readonly totalMemoryBytes?: number;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
} = {}): number {
  if (typeof options.requested === "number" && Number.isFinite(options.requested)) {
    return Math.max(1, Math.min(MAX_EXPLICIT_PARALLEL_WORKERS, Math.floor(options.requested)));
  }
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const hwCeiling = hardwareEncoderSessionCeiling({
    platform,
    arch,
    ...(options.gpuRenderer === undefined ? {} : { gpuRenderer: options.gpuRenderer }),
    ...(options.hardwareEncoder === undefined ? {} : { hardwareEncoder: options.hardwareEncoder }),
  });
  if (hwCeiling <= 1) return 1;

  const logicalCores = Math.max(1, Math.floor(options.availableCores ?? availableParallelism()));
  const cpuBudget = Math.max(1, Math.floor(logicalCores / 2));

  const totalMemMiB = Math.max(0, (options.totalMemoryBytes ?? totalmem()) / (1024 * 1024));
  const perContextMiB = (options.canvasPixels ?? 1920 * 1080) >= PIXELS_4K
    ? PER_RENDERER_CONTEXT_MIB_4K
    : PER_RENDERER_CONTEXT_MIB_1080P;
  const memBudget = Math.max(1, Math.floor(Math.max(0, totalMemMiB - OS_AND_HOST_MEMORY_RESERVE_MIB) / perContextMiB));

  return Math.max(1, Math.min(cpuBudget, memBudget, hwCeiling));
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
}): BuiltH264EncoderArgs {
  const bitrate = computeH264TargetBitrate(input.quality, input.width, input.height, input.fps);
  const gopArgs = input.gopFrames === undefined
    ? []
    : ["-g", String(Math.max(1, Math.round(input.gopFrames))), "-bf", "0", "-video_track_timescale", "90000"];
  const colorTags = [
    ...gopArgs,
    "-colorspace", "bt709",
    "-color_primaries", "bt709",
    "-color_trc", "bt709",
    "-color_range", "tv",
    "-movflags", "+faststart",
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
  readonly encoder: Extract<HtmlVideoEncoder, "prores_ks" | "libvpx-vp9">;
  readonly codec: string;
  readonly mediaType: "video/quicktime" | "video/webm";
};

/** Build color-accurate BT.709 encoding arguments for alpha-capable intermediate and web formats. */
export function buildLocalVideoFormatEncoderArgs(input: {
  readonly format: Exclude<HtmlVideoFormat, "mp4">;
  readonly alpha: "opaque" | "straight";
  readonly quality: HtmlRasterRequest["quality"];
}): BuiltVideoFormatEncoderArgs {
  const colorFilter = "scale=in_range=pc:out_range=tv:out_color_matrix=bt709";
  const colorTags = [
    "-colorspace", "bt709",
    "-color_primaries", "bt709",
    "-color_trc", "bt709",
    "-color_range", "tv",
  ];
  if (input.format === "mov-prores4444") {
    const qscale = input.quality === "high" ? 4 : input.quality === "draft" ? 13 : 9;
    const pixFmt = input.alpha === "straight" ? "yuva444p10le" : "yuv444p10le";
    return {
      encoder: "prores_ks",
      codec: "prores_4444",
      mediaType: "video/quicktime",
      inputArgs: [],
      outputArgs: [
        "-vf", colorFilter,
        "-pix_fmt", pixFmt,
        "-c:v", "prores_ks",
        "-profile:v", "4444",
        "-vendor", "apl0",
        ...(input.alpha === "straight" ? ["-alpha_bits", "16"] : []),
        "-qscale:v", String(qscale),
        ...colorTags,
        "-movflags", "+faststart",
      ],
    };
  }
  const crf = input.quality === "high" ? 18 : input.quality === "draft" ? 36 : 28;
  const cpuUsed = input.quality === "high" ? 1 : input.quality === "draft" ? 5 : 3;
  const pixFmt = input.alpha === "straight" ? "yuva420p" : "yuv420p";
  return {
    encoder: "libvpx-vp9",
    codec: "vp9",
    mediaType: "video/webm",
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
