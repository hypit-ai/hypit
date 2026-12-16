import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildHardwareProfile,
  createLocalGpuMemoryBudgetProber,
  createRemoteBrowserBridge,
  LocalRenderSegmentStore,
  LocalWarmRenderWorker,
  matchLocalGpuAdapterBudget,
  openLocalRenderRuntime,
  parallelExportBudget,
  parseLinuxVulkanAdaptersJson,
  parseNvidiaSmiCsv,
  parseWindowsDxgiAdaptersJson,
  probeLocalGpuMemoryBudgets,
  RenderClientGpuGate,
  renderPictureVisualLocally,
  resolveLocalGpuMemoryBudgetMiB,
} from "../dist/index.js";
import { RENDER_WORKER_BRIDGE_PROTOCOL_VERSION } from "@hypit/picture-program";

const HOST_PROFILE_STUB = {
  platform: process.platform,
  arch: process.arch,
  availableCores: 16,
  totalMemoryBytes: 32 * 1024 * 1024 * 1024,
  videoEncoder: "libx264",
  hardwareEncoder: false,
};

function makeSyntheticProgram(width, height, frameCount = 240) {
  return {
    frameRate: { numerator: 30, denominator: 1 },
    frameCount,
    canvas: { width, height, background: "#112233", alpha: "opaque" },
    artifacts: [],
    videoSources: [],
    document: {
      outputFrameCount: frameCount,
      outputFrames: null,
      spans: {},
      fonts: [],
      compositor: {
        root: "root",
        nodes: {
          root: { kind: "empty" },
        },
        workingSpace: null,
      },
      workingSpace: null,
      entries: [],
      transfers: [],
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("parallelExportBudget GPU memory budget tiers", () => {
  const FHD = 1920 * 1080;
  const UHD = 3840 * 2160;

  it("caps 16 GB RAM + 4 GB discrete GPU (~3300 MiB) to 1 worker at both 1080p and 4K", () => {
    const client = {
      clientId: "win-4gb",
      locality: "loopback",
      platform: "win32",
      arch: "x64",
      gpuVendor: "nvidia",
      gpuRenderer: "NVIDIA GeForce RTX 3050 Laptop GPU",
      hardwareGpu: true,
      hardwareConcurrency: 16,
      deviceMemoryGiB: 16,
      gpuMemoryBudgetMiB: 3300,
    };
    assert.equal(parallelExportBudget({ client, canvasPixels: FHD }), 1);
    assert.equal(parallelExportBudget({ client, canvasPixels: UHD }), 1);
  });

  it("computes expected concurrency across 6 GB / 8 GB / 16 GB / 32 GB GPU memory tiers", () => {
    const base = {
      clientId: "gpu-tier",
      locality: "loopback",
      hardwareGpu: true,
      hardwareConcurrency: 16,
      deviceMemoryGiB: 32,
    };
    // 6 GB dGPU (~5200 MiB): 1080p = 3, 4K = 2
    assert.equal(parallelExportBudget({ client: { ...base, deviceMemoryGiB: 16, gpuMemoryBudgetMiB: 5200 }, canvasPixels: FHD }), 3);
    assert.equal(parallelExportBudget({ client: { ...base, deviceMemoryGiB: 16, gpuMemoryBudgetMiB: 5200 }, canvasPixels: UHD }), 2);

    // 8 GB dGPU (~7200 MiB): 1080p = 4, 4K = 3
    assert.equal(parallelExportBudget({ client: { ...base, gpuMemoryBudgetMiB: 7200 }, canvasPixels: FHD }), 4);
    assert.equal(parallelExportBudget({ client: { ...base, gpuMemoryBudgetMiB: 7200 }, canvasPixels: UHD }), 3);

    // 16 GB iGPU / Apple Silicon UMA (7800..11400 MiB): 1080p = 4, 4K = 4
    assert.equal(parallelExportBudget({ client: { ...base, deviceMemoryGiB: 16, gpuMemoryBudgetMiB: 7800 }, canvasPixels: FHD }), 4);
    assert.equal(parallelExportBudget({ client: { ...base, deviceMemoryGiB: 16, gpuMemoryBudgetMiB: 7800 }, canvasPixels: UHD }), 4);
    assert.equal(parallelExportBudget({ client: { ...base, deviceMemoryGiB: 16, gpuMemoryBudgetMiB: 11400 }, canvasPixels: UHD }), 4);

    // 32 GB iGPU (Intel Arc 130T ~15700 MiB): 1080p = 4, 4K = 4
    assert.equal(parallelExportBudget({ client: { ...base, gpuMemoryBudgetMiB: 15700 }, canvasPixels: FHD }), 4);
    assert.equal(parallelExportBudget({ client: { ...base, gpuMemoryBudgetMiB: 15700 }, canvasPixels: UHD }), 4);
  });

  it("still honors learnedCeiling and falls back to RAM/CPU formula when gpuMemoryBudgetMiB is undefined", () => {
    const remote = {
      clientId: "remote-browser",
      locality: "remote",
      hardwareGpu: true,
      hardwareConcurrency: 16,
      deviceMemoryGiB: 16,
    };
    assert.equal(parallelExportBudget({ client: remote, canvasPixels: FHD }), 4);
    assert.equal(parallelExportBudget({ client: remote, canvasPixels: UHD }), 4);
    assert.equal(parallelExportBudget({ client: { ...remote, gpuMemoryBudgetMiB: 7200 }, canvasPixels: UHD, learnedCeiling: 2 }), 2);
  });
});

describe("dual-GPU matching and remote locality isolation", () => {
  const hybridLaptopAdapters = [
    { name: "Intel(R) UHD Graphics", vendor: "intel", vendorId: 0x8086, budgetMiB: 7800 },
    { name: "NVIDIA GeForce RTX 3050 Laptop GPU", vendor: "nvidia", vendorId: 0x10de, budgetMiB: 3328 },
  ];

  it("matches hybrid Intel + NVIDIA laptop by ANGLE gpuRenderer or gpuVendor", () => {
    assert.equal(
      matchLocalGpuAdapterBudget(hybridLaptopAdapters, {
        locality: "loopback",
        gpuVendor: "nvidia",
        gpuRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 Laptop GPU (0x000025A2) Direct3D11 vs_5_0 ps_5_0, D3D11)",
      }),
      3328,
    );
    assert.equal(
      matchLocalGpuAdapterBudget(hybridLaptopAdapters, {
        locality: "loopback",
        gpuVendor: "intel",
        gpuRenderer: "ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
      }),
      7800,
    );
    // Vendor-only match when renderer string is architecture-only
    assert.equal(
      matchLocalGpuAdapterBudget(hybridLaptopAdapters, {
        locality: "loopback",
        gpuVendor: "nvidia",
        gpuRenderer: "ampere",
      }),
      3328,
    );
  });

  it("matches same-vendor dual AMD GPUs by model name and returns undefined when ambiguous", () => {
    const dualAmd = [
      { name: "AMD Radeon(TM) 780M Graphics", vendor: "amd", vendorId: 0x1002, budgetMiB: 7800 },
      { name: "AMD Radeon RX 7700S", vendor: "amd", vendorId: 0x1002, budgetMiB: 7200 },
    ];
    assert.equal(
      matchLocalGpuAdapterBudget(dualAmd, {
        locality: "loopback",
        gpuVendor: "amd",
        gpuRenderer: "ANGLE (AMD, AMD Radeon RX 7700S Direct3D11 vs_5_0 ps_5_0, D3D11)",
      }),
      7200,
    );
    assert.equal(
      matchLocalGpuAdapterBudget(dualAmd, {
        locality: "loopback",
        gpuVendor: "amd",
      }),
      undefined,
    );
    assert.equal(matchLocalGpuAdapterBudget(hybridLaptopAdapters, { locality: "loopback" }), undefined);
  });

  it("adopts single non-software adapter directly and rejects remote clients", () => {
    const single = [{ name: "Intel(R) Arc(TM) 130T GPU (16GB)", vendor: "intel", vendorId: 0x8086, budgetMiB: 15700 }];
    assert.equal(matchLocalGpuAdapterBudget(single, { locality: "loopback" }), 15700);
    assert.equal(matchLocalGpuAdapterBudget(single, { locality: "remote", gpuVendor: "intel", gpuRenderer: "Intel(R) Arc(TM) 130T GPU (16GB)" }), undefined);
    assert.equal(resolveLocalGpuMemoryBudgetMiB({ locality: "remote", gpuVendor: "apple", gpuRenderer: "Apple M3" }), undefined);
  });

  it("never injects Host gpuMemoryBudgetMiB into remote clients in buildHardwareProfile or LocalWarmRenderWorker", async () => {
    await probeLocalGpuMemoryBudgets();
    const remoteClient = {
      clientId: "lan-client",
      locality: "remote",
      platform: "win32",
      arch: "x64",
      gpuVendor: "nvidia",
      gpuRenderer: "NVIDIA GeForce RTX 4070",
      hardwareGpu: true,
      hardwareConcurrency: 16,
      deviceMemoryGiB: 32,
    };
    const hw = buildHardwareProfile(HOST_PROFILE_STUB, remoteClient);
    assert.equal(hw.gpuMemoryBudgetMiB, undefined);
    assert.equal(hw.client?.gpuMemoryBudgetMiB, undefined);

    const warmWorker = new LocalWarmRenderWorker({
      backend: {
        id: "mock-remote",
        locality: "remote",
        observeAvailability: async () => ({ available: true }),
        clientProfile: () => remoteClient,
        createWorker: async () => { throw new Error("unused"); },
      },
    });
    try {
      assert.equal(warmWorker.parallelBudget({ canvasPixels: 3840 * 2160 }), 4);
    } finally {
      await warmWorker.close();
    }
  });
});

describe("platform probe output parsers", () => {
  it("parses Windows DXGI JSON and filters DXGI_ADAPTER_FLAG_SOFTWARE adapters", () => {
    const parsed = parseWindowsDxgiAdaptersJson(JSON.stringify([
      { name: "Intel(R) Arc(TM) 130T GPU (16GB)", vendorId: 0x8086, budgetMiB: 15700, flags: 0 },
      { name: "NVIDIA GeForce RTX 3050 Laptop GPU", vendorId: 0x10de, budgetMiB: 3328, flags: 0 },
      { name: "Microsoft Basic Render Driver", vendorId: 0x1414, budgetMiB: 16000, flags: 2 },
    ]));
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], { name: "Intel(R) Arc(TM) 130T GPU (16GB)", vendor: "intel", vendorId: 0x8086, budgetMiB: 15700 });
    assert.deepEqual(parsed[1], { name: "NVIDIA GeForce RTX 3050 Laptop GPU", vendor: "nvidia", vendorId: 0x10de, budgetMiB: 3328 });

    // Single JSON object edge case
    const single = parseWindowsDxgiAdaptersJson(JSON.stringify({
      name: "NVIDIA GeForce RTX 4060",
      vendorId: 0x10de,
      budgetMiB: 7200,
    }));
    assert.equal(single.length, 1);
    assert.equal(single[0]?.budgetMiB, 7200);
  });

  it("parses Linux Vulkan JSON for dGPU/APU and filters CPU software rasterizers (deviceType === 4)", () => {
    const parsed = parseLinuxVulkanAdaptersJson(JSON.stringify([
      { name: "AMD Radeon 780M (RADV PHOENIX)", vendorId: 0x1002, deviceType: 1, budgetMiB: 11200 },
      { name: "NVIDIA GeForce RTX 3050", vendorId: 0x10de, deviceType: 2, budgetMiB: 3481 },
      { name: "llvmpipe (LLVM 18.1.3, 256 bits)", vendorId: 0x10005, deviceType: 4, budgetMiB: 13000 },
    ]));
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.vendor, "amd");
    assert.equal(parsed[0]?.budgetMiB, 11200);
    assert.equal(parsed[1]?.vendor, "nvidia");
    assert.equal(parsed[1]?.budgetMiB, 3481);
  });

  it("parses nvidia-smi CSV fallback and scales total MiB by 0.85", () => {
    const parsed = parseNvidiaSmiCsv("NVIDIA GeForce RTX 3050 Laptop GPU, 4096\nNVIDIA GeForce RTX 4090, 24564\n");
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
      name: "NVIDIA GeForce RTX 3050 Laptop GPU",
      vendor: "nvidia",
      vendorId: 0x10de,
      budgetMiB: Math.floor(4096 * 0.85),
    });
    assert.equal(parsed[1]?.budgetMiB, Math.floor(24564 * 0.85));
  });
});

describe("prober caching, timeout/error handling, and platform dispatch", () => {
  it("uses zero subprocesses on macOS and returns floor(totalmemMiB * 0.7)", async () => {
    let calls = 0;
    const totalBytes = 32 * 1024 * 1024 * 1024;
    const prober = createLocalGpuMemoryBudgetProber({
      platform: "darwin",
      totalmem: () => totalBytes,
      execFile: async () => {
        calls += 1;
        return { stdout: "" };
      },
    });
    const expected = Math.floor((totalBytes / (1024 * 1024)) * 0.7);
    assert.equal(prober.resolve({ locality: "loopback" }), expected);
    const adapters = await prober.probe();
    assert.equal(adapters.length, 1);
    assert.equal(adapters[0]?.budgetMiB, expected);
    assert.equal(calls, 0);
  });

  it("caches Windows DXGI probe failure/timeout and never repeats subprocesses", async () => {
    let calls = 0;
    const prober = createLocalGpuMemoryBudgetProber({
      platform: "win32",
      execFile: async () => {
        calls += 1;
        throw new Error("ETIMEDOUT");
      },
    });
    const first = await prober.probe();
    const second = await prober.probe();
    assert.deepEqual(first, []);
    assert.deepEqual(second, []);
    assert.equal(prober.resolve({ locality: "loopback" }), undefined);
    assert.equal(calls, 1);
  });

  it("uses nvidia-smi fallback on Linux only when Vulkan probe fails AND client reports NVIDIA", async () => {
    const invoked = [];
    const prober = createLocalGpuMemoryBudgetProber({
      platform: "linux",
      execFile: async (file) => {
        invoked.push(file);
        if (file === "python3") throw new Error("libvulkan.so.1 missing");
        if (file === "nvidia-smi") return { stdout: "NVIDIA GeForce RTX 3050, 4096\n" };
        throw new Error(`unexpected command: ${file}`);
      },
    });

    assert.deepEqual(await prober.probe(), []);
    assert.deepEqual(invoked, ["python3"]);

    assert.deepEqual(await prober.probe({ locality: "loopback", gpuVendor: "intel", gpuRenderer: "Mesa Intel" }), []);
    assert.deepEqual(invoked, ["python3"]);

    const nv = await prober.probe({ locality: "loopback", gpuVendor: "nvidia", gpuRenderer: "NVIDIA GeForce RTX 3050" });
    assert.equal(nv.length, 1);
    assert.equal(prober.resolve({ locality: "loopback", gpuVendor: "nvidia", gpuRenderer: "NVIDIA GeForce RTX 3050" }), Math.floor(4096 * 0.85));
    await prober.probe({ locality: "loopback", gpuVendor: "nvidia" });
    assert.deepEqual(invoked, ["python3", "nvidia-smi"]);
  });

  it("does not invoke nvidia-smi on Linux when Vulkan succeeded (even with only software rasterizers filtered)", async () => {
    const invoked = [];
    const prober = createLocalGpuMemoryBudgetProber({
      platform: "linux",
      execFile: async (file) => {
        invoked.push(file);
        return { stdout: JSON.stringify([{ name: "llvmpipe", deviceType: 4, budgetMiB: 8000 }]) };
      },
    });
    assert.deepEqual(await prober.probe(), []);
    assert.deepEqual(await prober.probe({ locality: "loopback", gpuVendor: "nvidia" }), []);
    assert.deepEqual(invoked, ["python3"]);
  });

  it("runs live host probe cleanly without throwing", async () => {
    const adapters = await probeLocalGpuMemoryBudgets();
    assert.ok(Array.isArray(adapters));
    if (process.platform === "darwin") {
      const expected = Math.floor((totalmem() / (1024 * 1024)) * 0.7);
      assert.equal(resolveLocalGpuMemoryBudgetMiB({ locality: "loopback" }), expected);
    }
  });
});

describe("runtime worker concurrency enforcement", () => {
  async function measurePrerenderConcurrency({ width, height, gpuMemoryBudgetMiB, deviceMemoryGiB = 16, segmentCount = 8 }) {
    const dir = await mkdtemp(join(tmpdir(), "hypit-vram-prerender-"));
    let activeExports = 0;
    let peakActiveExports = 0;
    let totalWorkersCreated = 0;
    const gpuInfo = { vendor: "nvidia", renderer: "Mock Hardware GPU", hardwareAccelerated: true };
    const client = {
      clientId: `prerender-${gpuMemoryBudgetMiB}-${width}x${height}`,
      locality: "remote",
      platform: "win32",
      arch: "x64",
      gpuVendor: gpuInfo.vendor,
      gpuRenderer: gpuInfo.renderer,
      hardwareGpu: true,
      hardwareConcurrency: 16,
      deviceMemoryGiB,
      gpuMemoryBudgetMiB,
      opfsAvailable: true,
    };
    const backend = {
      id: `mock-prerender-${gpuMemoryBudgetMiB}`,
      locality: "remote",
      observeAvailability: async () => ({ available: true }),
      clientProfile: () => client,
      createWorker: async () => {
        totalWorkersCreated += 1;
        return {
          gpuInfo,
          update: async () => {},
          captureFrame: async () => new Uint8Array(4),
          exportVisualRange: async (req) => {
            activeExports += 1;
            if (activeExports > peakActiveExports) peakActiveExports = activeExports;
            try {
              await sleep(45);
              return {
                totalFrames: req.endFrameExclusive - req.startFrame,
                bytesWritten: 1024,
                hardwareEncoder: true,
                codec: "avc1.4d4028",
              };
            } finally {
              activeExports -= 1;
            }
          },
          close: async () => {},
        };
      },
    };
    const gpuGate = new RenderClientGpuGate({ cooldownMs: 0 });
    const store = new LocalRenderSegmentStore({
      directory: dir,
      backend,
      gpuGate,
      parallelExpandDelayMs: 0,
    });
    try {
      const promises = [];
      for (let i = 0; i < segmentCount; i += 1) {
        promises.push(store.enqueue({
          scope: "budget-enforce",
          signature: `seg-${width}x${height}-${i}`,
          kind: "video",
          priority: "forward",
          order: i,
          width,
          height,
          frameCount: 30,
          frameRate: { numerator: 30, denominator: 1 },
          quality: "standard",
          compileProgram: async () => makeSyntheticProgram(width, height, 30),
        }));
      }
      await Promise.all(promises);
      return { peakActiveExports, totalWorkersCreated };
    } finally {
      await store.close();
      gpuGate.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("enforces exact background prerender concurrency caps for 4GB (1080p=1), 6GB (4K=2), 8GB (4K=3), and 32GB (1080p=4)", async () => {
    const r4 = await measurePrerenderConcurrency({ width: 1920, height: 1080, gpuMemoryBudgetMiB: 3300, deviceMemoryGiB: 16 });
    assert.equal(r4.peakActiveExports, 1);
    assert.equal(r4.totalWorkersCreated, 1);

    const r6_4k = await measurePrerenderConcurrency({ width: 3840, height: 2160, gpuMemoryBudgetMiB: 5200, deviceMemoryGiB: 16 });
    assert.equal(r6_4k.peakActiveExports, 2);
    assert.equal(r6_4k.totalWorkersCreated, 2);

    const r8_4k = await measurePrerenderConcurrency({ width: 3840, height: 2160, gpuMemoryBudgetMiB: 7200, deviceMemoryGiB: 32 });
    assert.equal(r8_4k.peakActiveExports, 3);
    assert.equal(r8_4k.totalWorkersCreated, 3);

    const r32 = await measurePrerenderConcurrency({ width: 1920, height: 1080, gpuMemoryBudgetMiB: 17579, deviceMemoryGiB: 32 });
    assert.equal(r32.peakActiveExports, 4);
    assert.equal(r32.totalWorkersCreated, 4);
  });

  it("clamps cold-start dual-GPU parallel export down to 1 worker once primaryWorker reveals 4GB dGPU", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypit-vram-export-clamp-"));
    let gpuObserved = false;
    let activeExports = 0;
    let peakActiveExports = 0;
    let totalWorkersCreated = 0;
    let siblingOpens = 0;
    const gpuInfo = { vendor: "nvidia", renderer: "NVIDIA GeForce RTX 3050 Laptop GPU", hardwareAccelerated: true };
    const backend = {
      id: "mock-dual-gpu-export",
      locality: "remote",
      observeAvailability: async () => ({ available: true }),
      clientProfile: () => ({
        clientId: "dual-gpu-cold-start",
        locality: "remote",
        platform: "win32",
        arch: "x64",
        hardwareGpu: true,
        hardwareConcurrency: 16,
        deviceMemoryGiB: 16,
        // Before primaryWorker launches, dual-GPU adapter is ambiguous (undefined budget -> pre-launch estimate 4).
        // Once primaryWorker observes RTX 3050, client resolves to 3300 MiB (budget 1).
        ...(gpuObserved ? {
          gpuVendor: gpuInfo.vendor,
          gpuRenderer: gpuInfo.renderer,
          gpuMemoryBudgetMiB: 3300,
        } : {}),
      }),
      createWorker: async () => {
        totalWorkersCreated += 1;
        gpuObserved = true;
        return {
          gpuInfo,
          update: async () => {},
          captureFrame: async () => new Uint8Array(4),
          openSibling: async () => {
            siblingOpens += 1;
            throw new Error("Auxiliary sibling worker must NOT be opened on 4GB dGPU");
          },
          exportVisualRange: async (req) => {
            activeExports += 1;
            if (activeExports > peakActiveExports) peakActiveExports = activeExports;
            try {
              await sleep(25);
              await fetch(req.uploadChunkUrl, { method: "POST", body: new Uint8Array([0, 0, 0, 1, 0x67]) });
              return {
                totalFrames: req.endFrameExclusive - req.startFrame,
                bytesWritten: 5,
                hardwareEncoder: true,
                codec: "avc1.4d4028",
              };
            } finally {
              activeExports -= 1;
            }
          },
          close: async () => {},
        };
      },
    };
    const warmWorker = new LocalWarmRenderWorker({ backend });
    try {
      // Export will run lane 0 cleanly and stop before final FFmpeg remux (mock H.264 bytes),
      // so verify concurrency counters regardless of remux outcome.
      await renderPictureVisualLocally({
        backend,
        request: {
          program: makeSyntheticProgram(1920, 1080, 240),
          picture: { alpha: "opaque", matte: "#000000" },
          quality: "standard",
        },
        destination: join(dir, "out.mp4"),
        options: { warmWorker },
      }).catch(() => undefined);
      assert.equal(totalWorkersCreated, 1, "Cold-start 4GB dGPU must create strictly 1 worker");
      assert.equal(siblingOpens, 0, "Cold-start 4GB dGPU must open 0 sibling workers");
      assert.equal(peakActiveExports, 1, "Cold-start 4GB dGPU peak concurrent exports must stay 1");
    } finally {
      await warmWorker.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function createMockRenderWorkerSocket() {
  const messageListeners = new Set();
  const closeListeners = new Set();
  const sent = [];
  let open = true;
  return {
    sent,
    get isOpen() { return open; },
    send(value) { sent.push(value); },
    onMessage(fn) { messageListeners.add(fn); return () => messageListeners.delete(fn); },
    onClose(fn) { closeListeners.add(fn); return () => closeListeners.delete(fn); },
    emitMessage(value) { for (const fn of messageListeners) fn(value); },
    close() {
      if (!open) return;
      open = false;
      for (const fn of closeListeners) fn();
    },
  };
}

describe("RemoteBrowserBridge loopback classification and custom localBackend injection", () => {
  it("classifies loopback Studio WebSocket clients as loopback when enabled, while keeping remote and cloud clients strictly remote", async () => {
    const localBridge = createRemoteBrowserBridge({ allowLoopbackClients: true });
    const cloudBridge = createRemoteBrowserBridge({ allowLoopbackClients: false });
    try {
      // 1. Direct loopback client on local Host / Desktop -> locality: "loopback"
      const loopbackSocket = createMockRenderWorkerSocket();
      localBridge.handleConnection(loopbackSocket, new URL("http://127.0.0.1:41730/api/render-worker"), { isLoopback: true });
      loopbackSocket.emitMessage({
        type: "hello",
        protocolVersion: RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
        profile: { clientId: "electron-studio-1", hardwareConcurrency: 12, deviceMemoryGiB: 16, hardwareGpu: true },
      });
      assert.equal(localBridge.locality, "loopback");
      assert.equal(localBridge.clientProfile()?.locality, "loopback");
      loopbackSocket.close();

      // 2. Non-loopback client on local Host -> locality: "remote"
      const lanSocket = createMockRenderWorkerSocket();
      localBridge.handleConnection(lanSocket, new URL("http://192.168.1.10:41730/api/render-worker"), { isLoopback: false });
      lanSocket.emitMessage({
        type: "hello",
        protocolVersion: RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
        profile: { clientId: "lan-browser-1", hardwareConcurrency: 8, deviceMemoryGiB: 16, hardwareGpu: true },
      });
      assert.equal(localBridge.locality, "remote");
      assert.equal(localBridge.clientProfile()?.locality, "remote");
      assert.equal(buildHardwareProfile(HOST_PROFILE_STUB, localBridge.clientProfile()).gpuMemoryBudgetMiB, undefined);
      lanSocket.close();

      // 3. Cloud Host (allowLoopbackClients: false) keeps even loopback socket strictly "remote"
      const cloudSocket = createMockRenderWorkerSocket();
      cloudBridge.handleConnection(cloudSocket, new URL("http://127.0.0.1:41730/api/render-worker"), { isLoopback: true });
      cloudSocket.emitMessage({
        type: "hello",
        protocolVersion: RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
        profile: { clientId: "proxied-client-1", hardwareConcurrency: 8, deviceMemoryGiB: 16, hardwareGpu: true },
      });
      assert.equal(cloudBridge.locality, "remote");
      assert.equal(cloudBridge.clientProfile()?.locality, "remote");
      assert.equal(buildHardwareProfile(HOST_PROFILE_STUB, cloudBridge.clientProfile()).gpuMemoryBudgetMiB, undefined);
      cloudSocket.close();
    } finally {
      await Promise.all([localBridge.close(), cloudBridge.close()]);
    }
  });

  it("routes offline and raw-rgba checks through injected localBackend without invoking system Chromium", async () => {
    let availabilityCalls = 0;
    let closed = false;
    const fakeElectronBackend = {
      id: "hypit.picture.electron-local",
      locality: "loopback",
      resolveRawRgbaBackend() {
        return fakeElectronBackend;
      },
      async observeAvailability() {
        availabilityCalls += 1;
        return { available: true };
      },
      clientProfile() {
        return {
          clientId: "electron-local",
          locality: "loopback",
          platform: process.platform,
          arch: process.arch,
          hardwareConcurrency: 8,
          deviceMemoryGiB: 16,
          hardwareGpu: true,
        };
      },
      async createWorker() {
        throw new Error("not called in availability test");
      },
      async close() {
        closed = true;
      },
    };
    const runtime = openLocalRenderRuntime({ localBackend: fakeElectronBackend });
    try {
      const caps = await runtime.video.observeCapabilities();
      assert.equal(caps.defaultRenderer, "chromium");
      assert.equal(caps.supportsRawRgba, true);
      assert.ok(availabilityCalls >= 1);
      assert.equal(runtime.picture.clientProfile()?.clientId, "electron-local");
      assert.equal(runtime.picture.clientProfile()?.locality, "loopback");
    } finally {
      await runtime.close();
    }
    assert.equal(closed, true);
  });
});
