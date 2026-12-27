import {
  GPU_CACHE_BUDGET_1080P_BYTES,
  GPU_CACHE_BUDGET_4K_BYTES,
  GPU_CACHE_BUDGET_4K_LINEAR_BYTES,
  type GpuTextureLedger,
  type TextureLedgerHandle,
} from "./backend-contract.js";
import type { CompositorHostDeps } from "./types.js";

const GPU_CACHE_4K_PIXEL_THRESHOLD = 2560 * 1440;

type LedgerEntry = {
  bytes: number;
  pinned: boolean;
  lastAccessSeq: number;
  lastUsedFrame: number;
  removed: boolean;
  readonly evict: () => void;
};

/**
 * Single authoritative per-worker GPU texture cache ceiling shared across all texture pools
 * (`surfacePool`, `imageTextures`, normalized `videoFrameCache`, `canvasTextures`,
 * `spriteAtlasCache`, and `pathMaskTextures`/`pathMaskFinalTextures`) for both WebGPU and WebGL 2.
 */
export function createTextureLedger(
  host: CompositorHostDeps,
  getFrameState: () => { readonly frameSerial: number; readonly inFrame: boolean },
): {
  readonly ledger: GpuTextureLedger;
  clear(): void;
} {
  const ledgerEntries = new Set<LedgerEntry>();
  const ledgerHandleToEntry = new WeakMap<TextureLedgerHandle, LedgerEntry>();
  let ledgerTotalBytes = 0;
  let ledgerAccessSeq = 0;
  let ledgerEvicting = false;

  function activeFrameSerial(): number {
    const { frameSerial, inFrame } = getFrameState();
    return inFrame ? frameSerial : frameSerial + 1;
  }

  function currentLedgerBudgetBytes(): number {
    const st = host.getState();
    const is4k = st.canvas.width * st.canvas.height > GPU_CACHE_4K_PIXEL_THRESHOLD;
    const isLinear = st.document.compositor.workingSpace?.colorSpace === "linear-srgb";
    if (is4k) return isLinear ? GPU_CACHE_BUDGET_4K_LINEAR_BYTES : GPU_CACHE_BUDGET_4K_BYTES;
    return isLinear ? GPU_CACHE_BUDGET_4K_BYTES : GPU_CACHE_BUDGET_1080P_BYTES;
  }

  function removeLedgerEntry(entry: LedgerEntry): void {
    if (entry.removed) return;
    entry.removed = true;
    ledgerEntries.delete(entry);
    ledgerTotalBytes = Math.max(0, ledgerTotalBytes - entry.bytes);
  }

  const ledger: GpuTextureLedger = {
    get totalBytes(): number {
      return ledgerTotalBytes;
    },
    get budgetBytes(): number {
      return currentLedgerBudgetBytes();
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
    enforceBudget(keepHandle?: TextureLedgerHandle, endOfFrame = false): void {
      if (ledgerEvicting) return;
      const budget = currentLedgerBudgetBytes();
      if (ledgerTotalBytes <= budget) return;
      const keepEntry = keepHandle ? ledgerHandleToEntry.get(keepHandle) : undefined;
      const { frameSerial } = getFrameState();
      const protectedFloor = endOfFrame ? frameSerial : Math.max(0, activeFrameSerial() - 1);
      ledgerEvicting = true;
      try {
        while (ledgerTotalBytes > budget) {
          let victim: LedgerEntry | undefined;
          let victimSeq = Infinity;
          for (const e of ledgerEntries) {
            if (e === keepEntry || e.pinned || e.lastUsedFrame >= protectedFloor) continue;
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
            if (e === keepEntry || e.pinned) continue;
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
    ledger,
    clear(): void {
      ledgerEntries.clear();
      ledgerTotalBytes = 0;
    },
  };
}
