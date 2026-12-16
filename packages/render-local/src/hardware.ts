import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PictureRasterRequest } from "@hypit/picture-program";
import { computeH264TargetBitrate, videoDeliveryFormatSpec, type PictureVideoEncoder, type PictureVideoFormat, type VideoDeliveryFormatSpec } from "@hypit/picture-program/video";

export { computeH264TargetBitrate };

const execFileAsync = promisify(execFile);

export type GpuRendererInfo = {
  readonly vendor: string;
  readonly renderer: string;
  readonly hardwareAccelerated: boolean;
};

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
  readonly locality: "loopback" | "remote";
  readonly platform?: string;
  readonly arch?: string;
  readonly gpuVendor?: string;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly hardwareConcurrency?: number;
  readonly deviceMemoryGiB?: number;
  readonly gpuMemoryBudgetMiB?: number;
  readonly supportedVideoEncoders?: readonly string[];
  readonly opfsAvailable?: boolean;
};

export type LocalGpuAdapterBudget = {
  readonly name: string;
  readonly vendor?: string;
  readonly vendorId?: number;
  readonly budgetMiB: number;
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

const GPU_MEMORY_PROBE_TIMEOUT_MS = 3_000;
const MACOS_UNIFIED_MEMORY_BUDGET_RATIO = 0.7;
const LINUX_DEVICE_LOCAL_BUDGET_RATIO = 0.85;
const DXGI_ADAPTER_FLAG_SOFTWARE = 2;
const VK_PHYSICAL_DEVICE_TYPE_CPU = 4;

const PCI_VENDOR_NAMES: Readonly<Record<number, string>> = {
  0x8086: "intel",
  0x10de: "nvidia",
  0x1002: "amd",
  0x1022: "amd",
  0x106b: "apple",
  0x5143: "qualcomm",
  0x4d4f: "qualcomm",
  0x13b5: "arm",
  0x1414: "microsoft",
};

const WINDOWS_DXGI_PROBE_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class HypitDxgiProbe {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct DXGI_ADAPTER_DESC1 {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
    public string Description;
    public uint VendorId;
    public uint DeviceId;
    public uint SubSysId;
    public uint Revision;
    public UIntPtr DedicatedVideoMemory;
    public UIntPtr DedicatedSystemMemory;
    public UIntPtr SharedSystemMemory;
    public uint AdapterLuidLow;
    public int AdapterLuidHigh;
    public uint Flags;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct DXGI_QUERY_VIDEO_MEMORY_INFO {
    public ulong Budget;
    public ulong CurrentUsage;
    public ulong AvailableForReservation;
    public ulong CurrentReservation;
  }

  [DllImport("dxgi.dll")]
  private static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr ppFactory);

  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate int EnumAdapters1Del(IntPtr self, uint adapter, out IntPtr ppAdapter);

  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate int GetDesc1Del(IntPtr self, out DXGI_ADAPTER_DESC1 pDesc);

  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate int QueryVideoMemoryInfoDel(IntPtr self, uint nodeIndex, uint memorySegmentGroup, out DXGI_QUERY_VIDEO_MEMORY_INFO info);

  private static T GetVtableDelegate<T>(IntPtr comObj, int slot) where T : class {
    IntPtr vtable = Marshal.ReadIntPtr(comObj);
    IntPtr fnPtr = Marshal.ReadIntPtr(vtable, slot * IntPtr.Size);
    return Marshal.GetDelegateForFunctionPointer(fnPtr, typeof(T)) as T;
  }

  public class AdapterBudget {
    public string name;
    public uint vendorId;
    public long budgetMiB;
  }

  public static AdapterBudget[] Query() {
    var results = new List<AdapterBudget>();
    Guid iidFactory1 = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    Guid iidAdapter3 = new Guid("645967a4-1392-4310-a798-8053ce3e93fd");
    IntPtr factory = IntPtr.Zero;
    if (CreateDXGIFactory1(ref iidFactory1, out factory) < 0 || factory == IntPtr.Zero) return results.ToArray();
    try {
      var enumAdapters1 = GetVtableDelegate<EnumAdapters1Del>(factory, 12);
      for (uint i = 0; ; i++) {
        IntPtr adapter1 = IntPtr.Zero;
        int hr = enumAdapters1(factory, i, out adapter1);
        if (hr < 0 || adapter1 == IntPtr.Zero) break;
        IntPtr adapter3 = IntPtr.Zero;
        try {
          var getDesc1 = GetVtableDelegate<GetDesc1Del>(adapter1, 10);
          DXGI_ADAPTER_DESC1 desc;
          if (getDesc1(adapter1, out desc) < 0) continue;
          if ((desc.Flags & 2u) != 0) continue;
          if (Marshal.QueryInterface(adapter1, ref iidAdapter3, out adapter3) < 0 || adapter3 == IntPtr.Zero) continue;
          var queryInfo = GetVtableDelegate<QueryVideoMemoryInfoDel>(adapter3, 14);
          DXGI_QUERY_VIDEO_MEMORY_INFO info;
          if (queryInfo(adapter3, 0, 0, out info) < 0) continue;
          long budgetMiB = (long)(info.Budget / (1024UL * 1024UL));
          if (budgetMiB > 0) {
            results.Add(new AdapterBudget {
              name = desc.Description ?? "",
              vendorId = desc.VendorId,
              budgetMiB = budgetMiB
            });
          }
        } finally {
          if (adapter3 != IntPtr.Zero) Marshal.Release(adapter3);
          Marshal.Release(adapter1);
        }
      }
    } finally {
      Marshal.Release(factory);
    }
    return results.ToArray();
  }
}
"@
ConvertTo-Json -InputObject @([HypitDxgiProbe]::Query()) -Compress
`.trim();

const LINUX_VULKAN_PROBE_SCRIPT = `
import ctypes, json, sys

class VkInstanceCreateInfo(ctypes.Structure):
    _fields_ = [
        ("sType", ctypes.c_uint32),
        ("pNext", ctypes.c_void_p),
        ("flags", ctypes.c_uint32),
        ("pApplicationInfo", ctypes.c_void_p),
        ("enabledLayerCount", ctypes.c_uint32),
        ("ppEnabledLayerNames", ctypes.c_void_p),
        ("enabledExtensionCount", ctypes.c_uint32),
        ("ppEnabledExtensionNames", ctypes.c_void_p),
    ]

class VkPhysicalDeviceProperties(ctypes.Structure):
    _fields_ = [
        ("apiVersion", ctypes.c_uint32),
        ("driverVersion", ctypes.c_uint32),
        ("vendorID", ctypes.c_uint32),
        ("deviceID", ctypes.c_uint32),
        ("deviceType", ctypes.c_uint32),
        ("deviceName", ctypes.c_char * 256),
        ("_tail", ctypes.c_uint8 * 1024),
    ]

class VkMemoryType(ctypes.Structure):
    _fields_ = [
        ("propertyFlags", ctypes.c_uint32),
        ("heapIndex", ctypes.c_uint32),
    ]

class VkMemoryHeap(ctypes.Structure):
    _fields_ = [
        ("size", ctypes.c_uint64),
        ("flags", ctypes.c_uint32),
    ]

class VkPhysicalDeviceMemoryProperties(ctypes.Structure):
    _fields_ = [
        ("memoryTypeCount", ctypes.c_uint32),
        ("memoryTypes", VkMemoryType * 32),
        ("memoryHeapCount", ctypes.c_uint32),
        ("memoryHeaps", VkMemoryHeap * 16),
    ]

try:
    vk = ctypes.CDLL("libvulkan.so.1")
except OSError:
    sys.exit(2)

vk.vkCreateInstance.argtypes = [ctypes.POINTER(VkInstanceCreateInfo), ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
vk.vkCreateInstance.restype = ctypes.c_int32
vk.vkDestroyInstance.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
vk.vkDestroyInstance.restype = None
vk.vkEnumeratePhysicalDevices.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
vk.vkEnumeratePhysicalDevices.restype = ctypes.c_int32
vk.vkGetPhysicalDeviceProperties.argtypes = [ctypes.c_void_p, ctypes.POINTER(VkPhysicalDeviceProperties)]
vk.vkGetPhysicalDeviceProperties.restype = None
vk.vkGetPhysicalDeviceMemoryProperties.argtypes = [ctypes.c_void_p, ctypes.POINTER(VkPhysicalDeviceMemoryProperties)]
vk.vkGetPhysicalDeviceMemoryProperties.restype = None

ci = VkInstanceCreateInfo()
ci.sType = 1
instance = ctypes.c_void_p()
if vk.vkCreateInstance(ctypes.byref(ci), None, ctypes.byref(instance)) != 0 or not instance.value:
    sys.exit(3)

out = []
try:
    count = ctypes.c_uint32(0)
    res = vk.vkEnumeratePhysicalDevices(instance, ctypes.byref(count), None)
    if res in (0, 5) and count.value > 0:
        devices = (ctypes.c_void_p * count.value)()
        res = vk.vkEnumeratePhysicalDevices(instance, ctypes.byref(count), devices)
        if res in (0, 5):
            for i in range(count.value):
                dev = devices[i]
                if not dev:
                    continue
                props = VkPhysicalDeviceProperties()
                vk.vkGetPhysicalDeviceProperties(dev, ctypes.byref(props))
                if props.deviceType == 4:
                    continue
                mem = VkPhysicalDeviceMemoryProperties()
                vk.vkGetPhysicalDeviceMemoryProperties(dev, ctypes.byref(mem))
                heap_count = min(mem.memoryHeapCount, 16)
                device_local_bytes = 0
                for h in range(heap_count):
                    if mem.memoryHeaps[h].flags & 1:
                        device_local_bytes += int(mem.memoryHeaps[h].size)
                budget_mib = int((device_local_bytes / (1024 * 1024)) * 0.85)
                if budget_mib > 0:
                    name = props.deviceName.decode("utf-8", errors="replace").strip("\\x00").strip()
                    out.append({
                        "name": name,
                        "vendorId": int(props.vendorID),
                        "deviceType": int(props.deviceType),
                        "budgetMiB": budget_mib,
                    })
finally:
    vk.vkDestroyInstance(instance, None)

print(json.dumps(out))
`.trim();

function canonicalGpuVendor(text: string | undefined, vendorId?: number): string | undefined {
  if (vendorId !== undefined && Number.isFinite(vendorId)) {
    const mapped = PCI_VENDOR_NAMES[vendorId];
    if (mapped !== undefined) return mapped;
  }
  if (text === undefined || text.trim().length === 0) return undefined;
  const lower = text.toLowerCase();
  if (/\b(?:nvidia|geforce|quadro|rtx|gtx|tesla)\b/u.test(lower)) return "nvidia";
  if (/\b(?:intel|iris|uhd|arc)\b/u.test(lower)) return "intel";
  if (/\b(?:amd|ati|radeon|ryzen|vega|rdna)\b/u.test(lower)) return "amd";
  if (/\b(?:apple)\b/u.test(lower)) return "apple";
  if (/\b(?:qualcomm|adreno)\b/u.test(lower)) return "qualcomm";
  if (/\b(?:arm|mali)\b/u.test(lower)) return "arm";
  return undefined;
}

function normalizeGpuLabel(text: string): string {
  return text
    .toLowerCase()
    .replace(/\((?:r|tm|c)\)/gu, " ")
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

function isNvidiaClient(client?: Pick<RenderClientProfile, "gpuVendor" | "gpuRenderer">): boolean {
  if (client === undefined) return false;
  return canonicalGpuVendor(client.gpuVendor) === "nvidia" || canonicalGpuVendor(client.gpuRenderer) === "nvidia";
}

function parseJsonArrayOrObject(stdout: string): readonly Record<string, unknown>[] {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object");
    }
    if (parsed !== null && typeof parsed === "object") {
      return [parsed as Record<string, unknown>];
    }
    return [];
  } catch {
    return [];
  }
}

/** Parse JSON emitted by the Windows DXGI IDXGIAdapter3 probe, filtering out software adapters. */
export function parseWindowsDxgiAdaptersJson(stdout: string): readonly LocalGpuAdapterBudget[] {
  const results: LocalGpuAdapterBudget[] = [];
  for (const item of parseJsonArrayOrObject(stdout)) {
    const flags = typeof item.flags === "number" ? item.flags : 0;
    if ((flags & DXGI_ADAPTER_FLAG_SOFTWARE) !== 0) continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (isSoftwareGpuRenderer(name)) continue;
    const budgetMiB = typeof item.budgetMiB === "number" ? Math.floor(item.budgetMiB) : 0;
    if (!Number.isFinite(budgetMiB) || budgetMiB <= 0) continue;
    const vendorId = typeof item.vendorId === "number" && Number.isFinite(item.vendorId) && item.vendorId > 0
      ? Math.floor(item.vendorId)
      : undefined;
    const vendor = canonicalGpuVendor(name, vendorId);
    results.push({
      name,
      ...(vendor === undefined ? {} : { vendor }),
      ...(vendorId === undefined ? {} : { vendorId }),
      budgetMiB,
    });
  }
  return results;
}

/** Parse JSON emitted by the Linux Vulkan ctypes probe, filtering out CPU software rasterizers (`deviceType === 4`). */
export function parseLinuxVulkanAdaptersJson(stdout: string): readonly LocalGpuAdapterBudget[] {
  const results: LocalGpuAdapterBudget[] = [];
  for (const item of parseJsonArrayOrObject(stdout)) {
    const deviceType = typeof item.deviceType === "number" ? item.deviceType : undefined;
    if (deviceType === VK_PHYSICAL_DEVICE_TYPE_CPU) continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (isSoftwareGpuRenderer(name)) continue;
    let budgetMiB = typeof item.budgetMiB === "number" ? Math.floor(item.budgetMiB) : 0;
    if (budgetMiB <= 0 && typeof item.deviceLocalBytes === "number" && Number.isFinite(item.deviceLocalBytes) && item.deviceLocalBytes > 0) {
      budgetMiB = Math.floor((item.deviceLocalBytes / (1024 * 1024)) * LINUX_DEVICE_LOCAL_BUDGET_RATIO);
    }
    if (!Number.isFinite(budgetMiB) || budgetMiB <= 0) continue;
    const vendorId = typeof item.vendorId === "number" && Number.isFinite(item.vendorId) && item.vendorId > 0
      ? Math.floor(item.vendorId)
      : undefined;
    const vendor = canonicalGpuVendor(name, vendorId);
    results.push({
      name,
      ...(vendor === undefined ? {} : { vendor }),
      ...(vendorId === undefined ? {} : { vendorId }),
      budgetMiB,
    });
  }
  return results;
}

/** Parse CSV output from `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`. */
export function parseNvidiaSmiCsv(stdout: string): readonly LocalGpuAdapterBudget[] {
  const results: LocalGpuAdapterBudget[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const lastComma = line.lastIndexOf(",");
    if (lastComma <= 0) continue;
    const name = line.slice(0, lastComma).trim();
    const totalMiB = Number(line.slice(lastComma + 1).trim());
    if (!Number.isFinite(totalMiB) || totalMiB <= 0) continue;
    const budgetMiB = Math.floor(totalMiB * LINUX_DEVICE_LOCAL_BUDGET_RATIO);
    if (budgetMiB <= 0) continue;
    results.push({
      name,
      vendor: "nvidia",
      vendorId: 0x10de,
      budgetMiB,
    });
  }
  return results;
}

/**
 * Match a loopback render client's `gpuVendor` / `gpuRenderer` against Host-probed hardware adapters.
 * - Remote clients (`locality === "remote"`) strictly return `undefined` (never consult Host hardware).
 * - Software renderers return `undefined`.
 * - Single non-software hardware adapter is used directly.
 * - Multiple hardware adapters require a unique match by normalized adapter name or vendor; ambiguous
 *   multi-GPU setups return `undefined` to safely fall back to the existing RAM/CPU formula.
 */
export function matchLocalGpuAdapterBudget(
  adapters: readonly LocalGpuAdapterBudget[],
  client?: Pick<RenderClientProfile, "locality" | "gpuVendor" | "gpuRenderer">,
): number | undefined {
  if (client?.locality === "remote") return undefined;
  if (isSoftwareGpuRenderer(client?.gpuRenderer)) return undefined;
  const hardware = adapters.filter(
    adapter => Number.isFinite(adapter.budgetMiB) && adapter.budgetMiB > 0 && !isSoftwareGpuRenderer(adapter.name),
  );
  if (hardware.length === 0) return undefined;
  if (hardware.length === 1) return hardware[0]!.budgetMiB;

  const clientRenderer = client?.gpuRenderer !== undefined ? normalizeGpuLabel(client.gpuRenderer) : "";
  if (clientRenderer.length > 0) {
    const nameMatches = hardware.filter((adapter) => {
      const adapterName = normalizeGpuLabel(adapter.name);
      return adapterName.length > 0 && (clientRenderer.includes(adapterName) || adapterName.includes(clientRenderer));
    });
    if (nameMatches.length === 1) return nameMatches[0]!.budgetMiB;
    if (nameMatches.length > 1) {
      const sorted = [...nameMatches].sort((a, b) => normalizeGpuLabel(b.name).length - normalizeGpuLabel(a.name).length);
      if (normalizeGpuLabel(sorted[0]!.name).length > normalizeGpuLabel(sorted[1]!.name).length) {
        return sorted[0]!.budgetMiB;
      }
      return undefined;
    }
  }

  const clientVendor = canonicalGpuVendor(client?.gpuVendor) ?? canonicalGpuVendor(client?.gpuRenderer);
  if (clientVendor !== undefined) {
    const vendorMatches = hardware.filter(
      adapter => (adapter.vendor ?? canonicalGpuVendor(adapter.name, adapter.vendorId)) === clientVendor,
    );
    if (vendorMatches.length === 1) return vendorMatches[0]!.budgetMiB;
  }

  return undefined;
}

export type LocalGpuMemoryBudgetProberDeps = {
  readonly platform?: NodeJS.Platform;
  readonly totalmem?: () => number;
  readonly timeoutMs?: number;
  readonly execFile?: (
    file: string,
    args: readonly string[],
    options: { readonly timeout: number; readonly windowsHide: boolean },
  ) => Promise<{ readonly stdout: string }>;
};

export type LocalGpuMemoryBudgetProber = {
  probe(clientHint?: Pick<RenderClientProfile, "locality" | "gpuVendor" | "gpuRenderer">): Promise<readonly LocalGpuAdapterBudget[]>;
  resolve(client?: Pick<RenderClientProfile, "locality" | "gpuVendor" | "gpuRenderer">): number | undefined;
};

/**
 * Create a process-lifetime single-shot GPU `DEVICE_LOCAL` memory budget prober with zero external
 * dependencies (Windows DXGI P/Invoke, macOS `os.totalmem() * 0.7`, Linux `libvulkan.so.1` via Python
 * ctypes with NVIDIA-only `nvidia-smi` fallback).
 */
export function createLocalGpuMemoryBudgetProber(
  deps: LocalGpuMemoryBudgetProberDeps = {},
): LocalGpuMemoryBudgetProber {
  const platform = deps.platform ?? process.platform;
  const readTotalMem = deps.totalmem ?? totalmem;
  const timeoutMs = deps.timeoutMs ?? GPU_MEMORY_PROBE_TIMEOUT_MS;
  const runExecFile = deps.execFile ?? (async (file, args, options) => {
    const result = await execFileAsync(file, [...args], options);
    return { stdout: result.stdout };
  });

  let primaryPromise: Promise<readonly LocalGpuAdapterBudget[]> | undefined;
  let primaryResult: readonly LocalGpuAdapterBudget[] | undefined;
  let linuxVulkanUnavailable = false;
  let nvidiaFallbackPromise: Promise<readonly LocalGpuAdapterBudget[]> | undefined;
  let nvidiaFallbackResult: readonly LocalGpuAdapterBudget[] | undefined;

  const ensureDarwinCached = (): readonly LocalGpuAdapterBudget[] => {
    if (primaryResult === undefined) {
      const budgetMiB = Math.floor((readTotalMem() / (1024 * 1024)) * MACOS_UNIFIED_MEMORY_BUDGET_RATIO);
      primaryResult = budgetMiB > 0
        ? [{ name: "macOS Unified Memory", budgetMiB }]
        : [];
    }
    return primaryResult;
  };

  const runPrimary = (): Promise<readonly LocalGpuAdapterBudget[]> => {
    if (primaryPromise !== undefined) return primaryPromise;
    if (platform === "darwin") {
      const adapters = ensureDarwinCached();
      primaryPromise = Promise.resolve(adapters);
      return primaryPromise;
    }
    primaryPromise = (async (): Promise<readonly LocalGpuAdapterBudget[]> => {
      try {
        if (platform === "win32") {
          const { stdout } = await runExecFile(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_DXGI_PROBE_SCRIPT],
            { timeout: timeoutMs, windowsHide: true },
          );
          primaryResult = parseWindowsDxgiAdaptersJson(stdout);
          return primaryResult;
        }
        if (platform === "linux") {
          const { stdout } = await runExecFile(
            "python3",
            ["-c", LINUX_VULKAN_PROBE_SCRIPT],
            { timeout: timeoutMs, windowsHide: true },
          );
          primaryResult = parseLinuxVulkanAdaptersJson(stdout);
          return primaryResult;
        }
        primaryResult = [];
        return primaryResult;
      } catch {
        if (platform === "linux") linuxVulkanUnavailable = true;
        primaryResult = [];
        return primaryResult;
      }
    })();
    return primaryPromise;
  };

  const runLinuxNvidiaFallback = (): Promise<readonly LocalGpuAdapterBudget[]> => {
    if (nvidiaFallbackPromise !== undefined) return nvidiaFallbackPromise;
    nvidiaFallbackPromise = (async (): Promise<readonly LocalGpuAdapterBudget[]> => {
      try {
        const { stdout } = await runExecFile(
          "nvidia-smi",
          ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
          { timeout: timeoutMs, windowsHide: true },
        );
        nvidiaFallbackResult = parseNvidiaSmiCsv(stdout);
        return nvidiaFallbackResult;
      } catch {
        nvidiaFallbackResult = [];
        return nvidiaFallbackResult;
      }
    })();
    return nvidiaFallbackPromise;
  };

  return {
    async probe(clientHint) {
      if (clientHint?.locality === "remote") return [];
      const primary = await runPrimary();
      if (platform === "linux" && linuxVulkanUnavailable && isNvidiaClient(clientHint)) {
        return await runLinuxNvidiaFallback();
      }
      return primary;
    },
    resolve(client) {
      if (client?.locality === "remote") return undefined;
      if (platform === "darwin" && primaryResult === undefined) {
        ensureDarwinCached();
      }
      const active = nvidiaFallbackResult !== undefined && nvidiaFallbackResult.length > 0
        ? nvidiaFallbackResult
        : primaryResult;
      if (active === undefined) return undefined;
      return matchLocalGpuAdapterBudget(active, client);
    },
  };
}

const defaultLocalGpuMemoryBudgetProber = createLocalGpuMemoryBudgetProber();

/**
 * Probe local Host hardware GPU `DEVICE_LOCAL` memory budgets once per process and cache in memory.
 * Never throws; returns `[]` on unsupported environments or timeout.
 */
export function probeLocalGpuMemoryBudgets(
  clientHint?: Pick<RenderClientProfile, "locality" | "gpuVendor" | "gpuRenderer">,
): Promise<readonly LocalGpuAdapterBudget[]> {
  return defaultLocalGpuMemoryBudgetProber.probe(clientHint);
}

/**
 * Synchronously resolve the cached local Host GPU memory budget (MiB) for a loopback client.
 * Strictly returns `undefined` for `client.locality === "remote"` or when unresolved/ambiguous.
 */
export function resolveLocalGpuMemoryBudgetMiB(
  client?: Pick<RenderClientProfile, "locality" | "gpuVendor" | "gpuRenderer">,
): number | undefined {
  return defaultLocalGpuMemoryBudgetProber.resolve(client);
}

/**
 * Single owner for merging observed worker GPU identity and loopback Host GPU memory budget
 * onto a `RenderClientProfile` while strictly preserving `locality === "remote"` isolation.
 */
export function enrichRenderClientProfile(
  client: RenderClientProfile | undefined,
  observedGpu?: GpuRendererInfo,
): RenderClientProfile | undefined {
  if (client === undefined) return undefined;
  const merged: RenderClientProfile = observedGpu === undefined
    ? client
    : {
        ...client,
        gpuVendor: observedGpu.vendor,
        gpuRenderer: observedGpu.renderer,
        hardwareGpu: observedGpu.hardwareAccelerated,
      };
  if (merged.locality !== "loopback" || merged.gpuMemoryBudgetMiB !== undefined) return merged;
  const gpuMemoryBudgetMiB = resolveLocalGpuMemoryBudgetMiB(merged);
  return gpuMemoryBudgetMiB === undefined ? merged : { ...merged, gpuMemoryBudgetMiB };
}

/** Build a RenderClientProfile for a co-located loopback Chromium render client on this machine. */
export function localRenderClientProfile(gpuInfo?: GpuRendererInfo, clientId = "local"): RenderClientProfile {
  const gpuMemoryBudgetMiB = resolveLocalGpuMemoryBudgetMiB({
    locality: "loopback",
    ...(gpuInfo === undefined ? {} : { gpuVendor: gpuInfo.vendor, gpuRenderer: gpuInfo.renderer }),
  });
  return {
    clientId,
    locality: "loopback",
    platform: process.platform,
    arch: process.arch,
    hardwareConcurrency: availableParallelism(),
    deviceMemoryGiB: totalmem() / (1024 * 1024 * 1024),
    ...(gpuMemoryBudgetMiB === undefined ? {} : { gpuMemoryBudgetMiB }),
    ...(gpuInfo === undefined ? {} : {
      gpuVendor: gpuInfo.vendor,
      gpuRenderer: gpuInfo.renderer,
      hardwareGpu: gpuInfo.hardwareAccelerated,
    }),
  };
}

const OS_AND_HOST_MEMORY_RESERVE_MIB = 2048;
const GPU_FOREGROUND_RESERVE_MIB = 1536;
const PER_RENDERER_CONTEXT_MIB_1080P = 1024;
const PER_RENDERER_CONTEXT_MIB_4K = 1536;
const PIXELS_4K = 3840 * 2160;
const MAX_AUTO_PARALLEL_WORKERS = 4;
const MAX_EXPLICIT_PARALLEL_WORKERS = 8;
const DEFAULT_REMOTE_CORES = 4;
const DEFAULT_REMOTE_MEMORY_GIB = 8;

function isSoftwareGpuRenderer(renderer: string | undefined): boolean {
  return renderer !== undefined && /(swiftshader|llvmpipe|softpipe|software|basic render)/iu.test(renderer);
}

/**
 * Determine the safe concurrent visual export / prerender worker budget strictly from the
 * executing render client's measurable resources and runtime-learned ceiling:
 *   P = min(P_cpu, P_mem, P_vram, MAX_AUTO_PARALLEL_WORKERS, learnedCeiling)
 * where:
 *   - software GPUs always return 1;
 *   - P_cpu = max(1, floor(clientCores / 2));
 *   - P_mem = max(1, floor((clientMemMiB - 2048) / perContextMiB)) (1024 MiB <= 1080p, 1536 MiB >= 4K);
 *   - P_vram = max(1, floor((gpuMemoryBudgetMiB - 1536) / perContextMiB)) when GPU memory budget is known;
 *   - learnedCeiling is recorded dynamically when an auxiliary lane hits a driver/encoder session limit.
 *
 * When `client.locality === "remote"`, host OS CPU/RAM/GPU/platform are never consulted.
 */
export function parallelExportBudget(options: {
  readonly requested?: number | "auto";
  readonly client?: RenderClientProfile;
  readonly learnedCeiling?: number;
  readonly canvasPixels?: number;
} = {}): number {
  if (typeof options.requested === "number" && Number.isFinite(options.requested)) {
    return Math.max(1, Math.min(MAX_EXPLICIT_PARALLEL_WORKERS, Math.floor(options.requested)));
  }
  const client = options.client ?? localRenderClientProfile();
  if (client.hardwareGpu === false || isSoftwareGpuRenderer(client.gpuRenderer)) return 1;

  const isRemote = client.locality === "remote";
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

  const vramBudget = client.gpuMemoryBudgetMiB !== undefined
    && Number.isFinite(client.gpuMemoryBudgetMiB)
    && client.gpuMemoryBudgetMiB > 0
    ? Math.max(1, Math.floor(Math.max(0, client.gpuMemoryBudgetMiB - GPU_FOREGROUND_RESERVE_MIB) / perContextMiB))
    : MAX_AUTO_PARALLEL_WORKERS;

  let budget = Math.min(cpuBudget, memBudget, vramBudget, MAX_AUTO_PARALLEL_WORKERS);
  if (options.learnedCeiling !== undefined && Number.isFinite(options.learnedCeiling)) {
    budget = Math.min(budget, Math.max(1, Math.floor(options.learnedCeiling)));
  }
  return Math.max(1, budget);
}

/** Build color-accurate BT.709 limited-range FFmpeg encoding arguments for any probed H.264 encoder. */
export function buildLocalH264EncoderArgs(input: {
  readonly encoder: PictureVideoEncoder;
  readonly quality: PictureRasterRequest["quality"];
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
  readonly format: Exclude<PictureVideoFormat, "mp4">;
  readonly alpha: "opaque" | "straight";
  readonly quality: PictureRasterRequest["quality"];
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly encoder?: PictureVideoEncoder;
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
