import type { PictureRect } from "../../picture-space.js";
import type { BackendTexture } from "./backend-contract.js";
import { computeMipLevelCount, type GpuTextureLedger, type TextureLedgerHandle } from "./gpu-ledger.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
} from "./types.js";

/**
 * Single authoritative owner of offscreen `CompositorSurface` bucketed LRU pooling,
 * frame-generation stale eviction, `float16Surfaces` stat accounting, and `GpuTextureLedger`
 * pin/unpin/budget enforcement.
 *
 * Backend-agnostic: shared identically by both WebGPU and WebGL 2 backends.
 */

export type SurfacePoolLedgerControl = {
  beginFrame(): void;
  clearFramePins(): void;
  finishFrame(): void;
  frameSerial(): number;
};

export type SurfacePoolDeps = {
  readonly maxTexSize: number;
  readonly hasFloat16Render: boolean;
  readonly textureLedger: GpuTextureLedger;
  readonly ledgerCtrl: SurfacePoolLedgerControl;
  readonly onFloat16Surface?: () => void;
  readonly isAlive: () => boolean;
  readonly assertAlive: (stage?: string) => void;
  readonly createSurfaceTexture: (input: {
    readonly width: number;
    readonly height: number;
    readonly format: OffscreenSurfaceFormat;
    readonly mipLevelCount: number;
    readonly evict: () => void;
  }) => BackendTexture;
  readonly onBeforeRelease?: (surface: CompositorSurface) => void;
  readonly onBeforeClear?: () => void;
};

export type SurfacePool = {
  acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format?: OffscreenSurfaceFormat,
    mipmapped?: boolean,
  ): CompositorSurface;
  releaseSurface(surface: CompositorSurface): void;
  clearSurfacePool(): void;
  beginFrame(): void;
  endFrame(): void;
  dispose(): void;
};

function surfaceBucketKey(
  fmt: OffscreenSurfaceFormat,
  width: number,
  height: number,
  mipLevelCount: number,
): string {
  return `${fmt}:${width}x${height}${mipLevelCount > 1 ? ":mip" : ""}`;
}

export function createSurfacePool(deps: SurfacePoolDeps): SurfacePool {
  const {
    maxTexSize,
    hasFloat16Render,
    textureLedger,
    ledgerCtrl,
    onFloat16Surface,
    isAlive,
    assertAlive,
    createSurfaceTexture,
    onBeforeRelease,
    onBeforeClear,
  } = deps;

  const surfaceBuckets = new Map<string, CompositorSurface[]>();
  const surfaceLru: CompositorSurface[] = [];
  const pooledSurfaceSet = new WeakSet<CompositorSurface>();
  const surfaceLastUsed = new WeakMap<CompositorSurface, number>();
  const surfaceLedgerHandles = new WeakMap<CompositorSurface, TextureLedgerHandle>();

  function removePooledSurfaceAt(lruIdx: number, immediateDestroy = false): void {
    const old = surfaceLru.splice(lruIdx, 1)[0]!;
    pooledSurfaceSet.delete(old);
    const oldKey = surfaceBucketKey(old.format || OFFSCREEN_FORMAT, old.width, old.height, old.mipLevelCount ?? 1);
    const bucket = surfaceBuckets.get(oldKey);
    if (bucket) {
      const idx = bucket.indexOf(old);
      if (idx >= 0) bucket.splice(idx, 1);
    }
    surfaceLedgerHandles.get(old)?.remove();
    surfaceLedgerHandles.delete(old);
    old.tex?.destroy(immediateDestroy);
  }

  function removePooledSurface(target: CompositorSurface): void {
    const idx = surfaceLru.indexOf(target);
    if (idx >= 0) {
      removePooledSurfaceAt(idx);
    } else {
      pooledSurfaceSet.delete(target);
      surfaceLedgerHandles.get(target)?.remove();
      surfaceLedgerHandles.delete(target);
    }
  }

  function evictStaleSurfaces(olderThanFrame: number): void {
    let i = 0;
    while (i < surfaceLru.length) {
      const s = surfaceLru[i]!;
      const used = surfaceLastUsed.get(s) ?? 0;
      if (used < olderThanFrame) {
        removePooledSurfaceAt(i);
      } else {
        i += 1;
      }
    }
  }

  function beginFrame(): void {
    ledgerCtrl.beginFrame();
  }

  function endFrame(): void {
    ledgerCtrl.clearFramePins();
    const expiryCutoff = ledgerCtrl.frameSerial() - 1;
    if (expiryCutoff > 0) evictStaleSurfaces(expiryCutoff);
    ledgerCtrl.finishFrame();
  }

  function acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    mipmapped = false,
  ): CompositorSurface {
    assertAlive("acquireSurface");
    const w = Math.max(1, Math.min(maxTexSize, width | 0));
    const h = Math.max(1, Math.min(maxTexSize, height | 0));
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT && hasFloat16Render ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const mipLevelCount = mipmapped ? computeMipLevelCount(w, h) : 1;
    if (fmt === FLOAT16_FORMAT) onFloat16Surface?.();
    const key = surfaceBucketKey(fmt, w, h, mipLevelCount);
    const bucket = surfaceBuckets.get(key);
    if (bucket && bucket.length > 0) {
      const s = bucket.pop()!;
      pooledSurfaceSet.delete(s);
      const idx = surfaceLru.indexOf(s);
      if (idx >= 0) surfaceLru.splice(idx, 1);
      const existingHandle = surfaceLedgerHandles.get(s);
      if (existingHandle) {
        existingHandle.setPinned(true);
        existingHandle.touch();
      } else {
        const createdHandle = textureLedger.register({
          bytes: s.bytes ?? 0,
          pinned: true,
          evict: () => { removePooledSurface(s); },
        });
        surfaceLedgerHandles.set(s, createdHandle);
      }
      s.region = region;
      s.contentToken = "";
      surfaceLastUsed.set(s, ledgerCtrl.frameSerial());
      return s;
    }
    let created: CompositorSurface;
    const tracked = createSurfaceTexture({
      width: w,
      height: h,
      format: fmt,
      mipLevelCount,
      evict: () => { if (created) removePooledSurface(created); },
    });
    const actualFmt: OffscreenSurfaceFormat = tracked.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    created = {
      tex: tracked,
      view: tracked.view,
      ...(tracked.renderView ? { renderView: tracked.renderView } : {}),
      width: tracked.width,
      height: tracked.height,
      mipLevelCount: tracked.mipLevelCount,
      format: actualFmt,
      bytes: tracked.bytes,
      region,
      pooled: true,
      contentToken: "",
    };
    surfaceLastUsed.set(created, ledgerCtrl.frameSerial());
    surfaceLedgerHandles.set(created, tracked.ledger);
    return created;
  }

  function releaseSurface(surface: CompositorSurface): void {
    if (!surface) return;
    if (typeof surface.__consumeDag === "function") {
      surface.__consumeDag();
      return;
    }
    if (!surface.pooled) return;
    if (pooledSurfaceSet.has(surface)) return;
    onBeforeRelease?.(surface);
    if (!isAlive()) {
      surfaceLedgerHandles.get(surface)?.remove();
      surfaceLedgerHandles.delete(surface);
      surface.tex?.destroy();
      return;
    }
    const fmt = surface.format || OFFSCREEN_FORMAT;
    const key = surfaceBucketKey(fmt, surface.width, surface.height, surface.mipLevelCount ?? 1);
    let bucket = surfaceBuckets.get(key);
    if (!bucket) {
      bucket = [];
      surfaceBuckets.set(key, bucket);
    }
    surfaceLastUsed.set(surface, ledgerCtrl.frameSerial());
    pooledSurfaceSet.add(surface);
    bucket.push(surface);
    surfaceLru.push(surface);
    let handle = surfaceLedgerHandles.get(surface);
    if (handle) {
      handle.setPinned(false);
      handle.touch();
    } else {
      handle = textureLedger.register({
        bytes: surface.bytes ?? 0,
        evict: () => { removePooledSurface(surface); },
      });
      surfaceLedgerHandles.set(surface, handle);
    }
    textureLedger.enforceBudget(handle);
  }

  function clearAll(immediateDestroy: boolean): void {
    onBeforeClear?.();
    for (const s of surfaceLru) {
      pooledSurfaceSet.delete(s);
      surfaceLedgerHandles.get(s)?.remove();
      surfaceLedgerHandles.delete(s);
      s.tex?.destroy(immediateDestroy);
    }
    surfaceLru.length = 0;
    surfaceBuckets.clear();
  }

  return {
    acquireSurface,
    releaseSurface,
    clearSurfacePool: () => clearAll(false),
    beginFrame,
    endFrame,
    dispose: () => clearAll(true),
  };
}
