/**
 * Single authoritative per-worker GPU memory ledger shared identically by WebGPU and WebGL 2.
 *
 * Backend-agnostic (zero WebGPU / WebGL imports): every texture pool, staging buffer, ring
 * chunk, LUT, correction curve, YUV scratch plane, feedback buffer, canvas-input surface, and
 * optical-flow cache registers into this single byte-budget and LRU eviction authority.
 */

export {
  GPU_CACHE_4K_PIXEL_THRESHOLD,
  GPU_CACHE_BUDGET_1080P_BYTES,
  GPU_CACHE_BUDGET_4K_BYTES,
  GPU_CACHE_BUDGET_4K_LINEAR_BYTES,
  GPU_CACHE_BUDGET_CONSTRAINED_1080P_BYTES,
  GPU_CACHE_BUDGET_CONSTRAINED_4K_BYTES,
  GPU_CACHE_BUDGET_CONSTRAINED_4K_LINEAR_BYTES,
} from "../../backend-policy.js";

export type LedgerTextureFormat =
  | "rgba8unorm"
  | "bgra8unorm"
  | "rgba16float"
  | "rgba16uint"
  | "rgba32uint"
  | "rgba32float"
  | "r32float"
  | "rg32float"
  | "r16float"
  | "r16uint"
  | "rg16uint"
  | "r8unorm"
  | "r8uint"
  | "rg8unorm"
  | "rg8uint"
  | (string & {});

export type TextureLedgerHandle = {
  touch(retainFrames?: number): void;
  isRetained(): boolean;
  resize(bytes: number): void;
  setPinned(pinned: boolean): void;
  remove(): void;
};

export type GpuTextureLedger = {
  readonly totalBytes: number;
  readonly budgetBytes: number;
  readonly peakBytes: number;
  readonly pinnedBytes: number;
  readonly availableBytes: number;
  nextAccessSeq(): number;
  register(input: {
    readonly bytes: number;
    readonly pinned?: boolean;
    readonly evict: () => void;
  }): TextureLedgerHandle;
  /** Pin an entry until `endFrame()` completes so mid-frame Burst Pass 2 cannot evict live textures. */
  pinForFrame(handle: TextureLedgerHandle | null | undefined): void;
  enforceBudget(keepHandle?: TextureLedgerHandle, endOfFrame?: boolean): void;
};

export type TextureLedgerController = {
  readonly textureLedger: GpuTextureLedger;
  beginFrame(): number;
  clearFramePins(): void;
  finishFrame(): void;
  frameSerial(): number;
  clearAllLedgerState(): void;
};

export function computeMipLevelCount(width: number, height: number): number {
  const maxDim = Math.max(width | 0, height | 0);
  if (maxDim <= 1) return 1;
  return Math.min(8, Math.floor(Math.log2(maxDim)) + 1);
}

/** Single authoritative GPU texture byte-size estimator. */
export function estimateTextureBytes(
  width: number,
  height: number,
  format: LedgerTextureFormat,
  mipLevelCount = 1,
  depthOrArrayLayers = 1,
): number {
  let bpp: number;
  switch (format) {
    case "r8unorm":
    case "r8uint":
      bpp = 1;
      break;
    case "r16uint":
    case "r16float":
    case "rg8unorm":
    case "rg8uint":
      bpp = 2;
      break;
    case "rg16uint":
      bpp = 4;
      break;
    case "rgba16float":
    case "rgba16uint":
    case "rg32float":
      bpp = 8;
      break;
    case "rgba32float":
    case "rgba32uint":
      bpp = 16;
      break;
    default:
      bpp = 4;
      break;
  }
  const base = Math.max(1, width | 0) * Math.max(1, height | 0) * Math.max(1, depthOrArrayLayers | 0) * bpp;
  return mipLevelCount > 1 ? Math.ceil((base * 4) / 3) : base;
}

export function createTextureLedgerController(deps: {
  readonly getBudgetBytes: () => number;
}): TextureLedgerController {
  const { getBudgetBytes } = deps;

  type LedgerEntry = {
    bytes: number;
    pinned: boolean;
    lastAccessSeq: number;
    lastUsedFrame: number;
    removed: boolean;
    readonly evict: () => void;
  };
  const ledgerEntries = new Set<LedgerEntry>();
  const framePinnedEntries = new Set<LedgerEntry>();
  const ledgerHandleToEntry = new WeakMap<TextureLedgerHandle, LedgerEntry>();
  let ledgerTotalBytes = 0;
  let ledgerPeakBytes = 0;
  let ledgerAccessSeq = 0;
  let ledgerEvicting = false;
  let curFrameSerial = 0;
  let inFrame = false;

  function activeFrameSerial(): number {
    // Textures registered/touched between frames (e.g. during `prepareFrameForCapture` before
    // `beginFrame()`) belong to the upcoming frame `curFrameSerial + 1` so they are never evicted
    // as "stale prior-frame" entries during the very frame they were prepared for.
    return inFrame ? curFrameSerial : curFrameSerial + 1;
  }

  function removeLedgerEntry(entry: LedgerEntry): void {
    if (entry.removed) return;
    entry.removed = true;
    ledgerEntries.delete(entry);
    framePinnedEntries.delete(entry);
    ledgerTotalBytes = Math.max(0, ledgerTotalBytes - entry.bytes);
  }

  function computePinnedBytes(): number {
    let bytes = 0;
    for (const entry of ledgerEntries) {
      if (entry.pinned || framePinnedEntries.has(entry)) {
        bytes += entry.bytes;
      }
    }
    return bytes;
  }

  const textureLedger: GpuTextureLedger = {
    get totalBytes(): number {
      return ledgerTotalBytes;
    },
    get budgetBytes(): number {
      return getBudgetBytes();
    },
    get peakBytes(): number {
      return ledgerPeakBytes;
    },
    get pinnedBytes(): number {
      return computePinnedBytes();
    },
    get availableBytes(): number {
      return Math.max(0, getBudgetBytes() - computePinnedBytes());
    },
    nextAccessSeq(): number {
      return ++ledgerAccessSeq;
    },
    register(input): TextureLedgerHandle {
      const entry: LedgerEntry = {
        bytes: Math.max(0, input.bytes | 0),
        pinned: Boolean(input.pinned),
        lastAccessSeq: ++ledgerAccessSeq,
        lastUsedFrame: activeFrameSerial(),
        removed: false,
        evict: input.evict,
      };
      ledgerEntries.add(entry);
      ledgerTotalBytes += entry.bytes;
      if (ledgerTotalBytes > ledgerPeakBytes) ledgerPeakBytes = ledgerTotalBytes;
      const handle: TextureLedgerHandle = {
        touch(retainFrames = 0): void {
          if (entry.removed) return;
          entry.lastAccessSeq = ++ledgerAccessSeq;
          entry.lastUsedFrame = Math.max(
            entry.lastUsedFrame,
            activeFrameSerial() + Math.max(0, retainFrames | 0),
          );
        },
        isRetained(): boolean {
          return !entry.removed && entry.lastUsedFrame >= activeFrameSerial();
        },
        resize(bytes: number): void {
          if (entry.removed) return;
          const next = Math.max(0, bytes | 0);
          ledgerTotalBytes = Math.max(0, ledgerTotalBytes - entry.bytes + next);
          if (ledgerTotalBytes > ledgerPeakBytes) ledgerPeakBytes = ledgerTotalBytes;
          entry.bytes = next;
          entry.lastAccessSeq = ++ledgerAccessSeq;
          entry.lastUsedFrame = activeFrameSerial();
        },
        setPinned(pinned: boolean): void {
          if (entry.removed) return;
          entry.pinned = pinned;
        },
        remove(): void {
          removeLedgerEntry(entry);
        },
      };
      ledgerHandleToEntry.set(handle, entry);
      return handle;
    },
    pinForFrame(handle: TextureLedgerHandle | null | undefined): void {
      if (!handle) return;
      const entry = ledgerHandleToEntry.get(handle);
      if (!entry || entry.removed) return;
      framePinnedEntries.add(entry);
    },
    enforceBudget(keepHandle?: TextureLedgerHandle, endOfFrame = false): void {
      if (ledgerEvicting) return;
      const budget = getBudgetBytes();
      if (ledgerTotalBytes <= budget) return;
      const keepEntry = keepHandle ? ledgerHandleToEntry.get(keepHandle) : undefined;
      const protectedFloor = endOfFrame ? curFrameSerial : Math.max(0, activeFrameSerial() - 1);
      ledgerEvicting = true;
      try {
        while (ledgerTotalBytes > budget) {
          let victim: LedgerEntry | undefined;
          let victimSeq = Infinity;
          for (const e of ledgerEntries) {
            if (e === keepEntry || e.pinned || framePinnedEntries.has(e) || e.lastUsedFrame >= protectedFloor) continue;
            if (e.lastAccessSeq < victimSeq) {
              victimSeq = e.lastAccessSeq;
              victim = e;
            }
          }
          if (!victim) break;
          removeLedgerEntry(victim);
          try { victim.evict(); } catch {}
        }
        const burstCeiling = budget * 2;
        while (ledgerTotalBytes > burstCeiling) {
          let victim: LedgerEntry | undefined;
          let victimSeq = Infinity;
          for (const e of ledgerEntries) {
            if (e === keepEntry || e.pinned || framePinnedEntries.has(e)) continue;
            if (e.lastAccessSeq < victimSeq) {
              victimSeq = e.lastAccessSeq;
              victim = e;
            }
          }
          if (!victim) break;
          removeLedgerEntry(victim);
          try { victim.evict(); } catch {}
        }
      } finally {
        ledgerEvicting = false;
      }
    },
  };

  return {
    textureLedger,
    beginFrame(): number {
      curFrameSerial += 1;
      inFrame = true;
      return curFrameSerial;
    },
    clearFramePins(): void {
      framePinnedEntries.clear();
    },
    finishFrame(): void {
      textureLedger.enforceBudget(undefined, true);
      inFrame = false;
    },
    frameSerial(): number {
      return curFrameSerial;
    },
    clearAllLedgerState(): void {
      framePinnedEntries.clear();
      ledgerEntries.clear();
      ledgerTotalBytes = 0;
      ledgerPeakBytes = 0;
    },
  };
}
