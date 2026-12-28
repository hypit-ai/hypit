import type { PictureRect } from "../../picture-space.js";
import type { GpuDriver, GpuRenderTarget, GpuTextureHandle } from "./gpu-driver.js";
import { computeMipLevelCount, type GpuLedgerController } from "./gpu-ledger.js";
import { FLOAT16_FORMAT, OFFSCREEN_FORMAT, type CompositorSurface, type OffscreenSurfaceFormat } from "./types.js";

/**
 * Shared backend-agnostic offscreen surface pool and lazy clear state machine.
 *
 * Manages frame-generation retention, single-ledger byte accounting, and fused
 * `pendingClears` identically across both WebGPU and WebGL 2 drivers.
 */

export type SurfacePool = {
  beginFrame(): void;
  endFrame(): void;
  acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format?: OffscreenSurfaceFormat,
    mipmapped?: boolean,
    storage?: boolean,
  ): CompositorSurface;
  releaseSurface(surface: CompositorSurface | null | undefined): void;
  clearSurfacePool(): void;
  clearTarget(target: GpuRenderTarget, rgba: readonly [number, number, number, number]): void;
  consumePendingClear(target: GpuRenderTarget): readonly [number, number, number, number] | null;
  discardPendingClearForTarget(target: GpuRenderTarget): void;
  flushPendingClear(tex: GpuTextureHandle | null | undefined): void;
  flushPendingClearForTarget(target: GpuRenderTarget): void;
  flushAllPendingClears(): void;
  discardPendingClears(): void;
  dispose(): void;
};

export function createSurfacePool(deps: {
  readonly driver: GpuDriver;
  readonly ledger: GpuLedgerController;
  readonly onFloat16Allocated: () => void;
  readonly onFusedClear: () => void;
}): SurfacePool {
  const { driver, ledger, onFloat16Allocated, onFusedClear } = deps;
  const { textureLedger } = ledger;

  const surfaceBuckets = new Map<string, CompositorSurface[]>();
  const surfaceLru: CompositorSurface[] = [];
  const pooledSurfaceSet = new WeakSet<CompositorSurface>();
  const surfaceLastUsed = new WeakMap<CompositorSurface, number>();

  const pendingTexClears = new Map<GpuTextureHandle, readonly [number, number, number, number]>();
  let pendingScreenClear: { readonly target: GpuRenderTarget; readonly rgba: readonly [number, number, number, number] } | null = null;

  function surfaceBucketKey(
    fmt: OffscreenSurfaceFormat,
    width: number,
    height: number,
    mipLevelCount: number,
    storage: boolean,
  ): string {
    return fmt + ":" + width + "x" + height + (mipLevelCount > 1 ? ":mip" : "") + (storage ? ":st" : "");
  }

  function removePooledSurfaceAt(lruIdx: number): void {
    const old = surfaceLru.splice(lruIdx, 1)[0]!;
    pooledSurfaceSet.delete(old);
    const oldKey = surfaceBucketKey(
      old.format || OFFSCREEN_FORMAT,
      old.width,
      old.height,
      old.mipLevelCount ?? 1,
      old.storage === true,
    );
    const ob = surfaceBuckets.get(oldKey);
    if (ob) {
      const idx = ob.indexOf(old);
      if (idx >= 0) ob.splice(idx, 1);
    }
    if (old.tex) {
      pendingTexClears.delete(old.tex);
      old.tex.destroy();
    }
  }

  function removePooledSurface(target: CompositorSurface): void {
    const idx = surfaceLru.indexOf(target);
    if (idx >= 0) {
      removePooledSurfaceAt(idx);
    } else {
      pooledSurfaceSet.delete(target);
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
    ledger.beginFrame();
  }

  function endFrame(): void {
    ledger.clearFramePins();
    const expiryCutoff = ledger.frameSerial() - 1;
    if (expiryCutoff > 0) {
      evictStaleSurfaces(expiryCutoff);
    }
    ledger.finishFrame();
  }

  function acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    mipmapped = false,
    storage = false,
  ): CompositorSurface {
    driver.assertAlive("acquireSurface");
    const w = Math.max(1, Math.min(driver.maxTexSize, width | 0));
    const h = Math.max(1, Math.min(driver.maxTexSize, height | 0));
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const mipLevelCount = mipmapped ? computeMipLevelCount(w, h) : 1;
    if (fmt === FLOAT16_FORMAT) onFloat16Allocated();
    const key = surfaceBucketKey(fmt, w, h, mipLevelCount, storage);
    const bucket = surfaceBuckets.get(key);
    if (bucket && bucket.length > 0) {
      const s = bucket.pop()!;
      pooledSurfaceSet.delete(s);
      const idx = surfaceLru.indexOf(s);
      if (idx >= 0) surfaceLru.splice(idx, 1);
      if (s.tex) {
        s.tex.ledger.setPinned(true);
        s.tex.ledger.touch();
      }
      s.region = region;
      s.contentToken = "";
      surfaceLastUsed.set(s, ledger.frameSerial());
      return s;
    }
    let created: CompositorSurface;
    const tex = driver.createTexture({
      width: w,
      height: h,
      format: fmt,
      mipLevelCount,
      renderTarget: true,
      storage,
      copySrc: true,
      copyDst: true,
      pinned: true,
      evict: () => { if (created) removePooledSurface(created); },
    });
    created = {
      tex,
      width: tex.width,
      height: tex.height,
      mipLevelCount: tex.mipLevelCount,
      format: fmt,
      ...(storage ? { storage: true } : {}),
      bytes: tex.bytes,
      region,
      pooled: true,
      contentToken: "",
    };
    surfaceLastUsed.set(created, ledger.frameSerial());
    return created;
  }

  function releaseSurface(surface: CompositorSurface | null | undefined): void {
    if (!surface) return;
    if (surface.tex) driver.notifyTextureReleasing?.(surface.tex);
    if (typeof surface.__consumeDag === "function") {
      surface.__consumeDag();
      return;
    }
    if (!surface.pooled) return;
    if (pooledSurfaceSet.has(surface)) return;
    if (surface.tex) pendingTexClears.delete(surface.tex);
    if (!driver.isAlive()) {
      surface.tex?.destroy();
      return;
    }
    const fmt = surface.format || OFFSCREEN_FORMAT;
    const key = surfaceBucketKey(fmt, surface.width, surface.height, surface.mipLevelCount ?? 1, surface.storage === true);
    let bucket = surfaceBuckets.get(key);
    if (!bucket) {
      bucket = [];
      surfaceBuckets.set(key, bucket);
    }
    surfaceLastUsed.set(surface, ledger.frameSerial());
    pooledSurfaceSet.add(surface);
    bucket.push(surface);
    surfaceLru.push(surface);
    if (surface.tex) {
      surface.tex.ledger.setPinned(false);
      surface.tex.ledger.touch();
      textureLedger.enforceBudget(surface.tex.ledger);
    }
  }

  function clearSurfacePool(): void {
    pendingTexClears.clear();
    pendingScreenClear = null;
    for (const s of surfaceLru) {
      pooledSurfaceSet.delete(s);
      s.tex?.destroy();
    }
    surfaceLru.length = 0;
    surfaceBuckets.clear();
  }

  function clearTarget(target: GpuRenderTarget, rgba: readonly [number, number, number, number]): void {
    const color: readonly [number, number, number, number] = [rgba[0], rgba[1], rgba[2], rgba[3]];
    if (target.kind === "texture") {
      driver.notifyTextureReleasing?.(target.tex);
      pendingTexClears.set(target.tex, color);
    } else if (target.tex !== null) {
      driver.notifyTextureReleasing?.(target.tex);
      pendingTexClears.set(target.tex, color);
    } else {
      pendingScreenClear = { target, rgba: color };
    }
  }

  function consumePendingClear(target: GpuRenderTarget): readonly [number, number, number, number] | null {
    if (target.kind === "texture") {
      const rgba = pendingTexClears.get(target.tex);
      if (!rgba) return null;
      pendingTexClears.delete(target.tex);
      onFusedClear();
      return rgba;
    }
    if (target.tex !== null) {
      const rgba = pendingTexClears.get(target.tex);
      if (!rgba) return null;
      pendingTexClears.delete(target.tex);
      onFusedClear();
      return rgba;
    }
    if (pendingScreenClear !== null) {
      const rgba = pendingScreenClear.rgba;
      pendingScreenClear = null;
      onFusedClear();
      return rgba;
    }
    return null;
  }

  function discardPendingClearForTarget(target: GpuRenderTarget): void {
    if (target.kind === "texture") {
      pendingTexClears.delete(target.tex);
      return;
    }
    if (target.tex !== null) {
      pendingTexClears.delete(target.tex);
      return;
    }
    pendingScreenClear = null;
  }

  function flushPendingClear(tex: GpuTextureHandle | null | undefined): void {
    if (!tex || pendingTexClears.size === 0) return;
    const rgba = pendingTexClears.get(tex);
    if (!rgba) return;
    pendingTexClears.delete(tex);
    driver.clearTexture(tex, rgba);
  }

  function flushPendingClearForTarget(target: GpuRenderTarget): void {
    if (target.kind === "texture") {
      flushPendingClear(target.tex);
      return;
    }
    if (target.tex !== null) {
      flushPendingClear(target.tex);
      return;
    }
    if (pendingScreenClear !== null) {
      const item = pendingScreenClear;
      pendingScreenClear = null;
      driver.clearScreenTarget(item.target, item.rgba);
    }
  }

  function flushAllPendingClears(): void {
    if (pendingTexClears.size > 0) {
      for (const [tex, rgba] of [...pendingTexClears]) {
        pendingTexClears.delete(tex);
        driver.clearTexture(tex, rgba);
      }
    }
    if (pendingScreenClear !== null) {
      const item = pendingScreenClear;
      pendingScreenClear = null;
      driver.clearScreenTarget(item.target, item.rgba);
    }
  }

  function discardPendingClears(): void {
    pendingTexClears.clear();
    pendingScreenClear = null;
  }

  function dispose(): void {
    pendingTexClears.clear();
    pendingScreenClear = null;
    for (const s of surfaceLru) {
      pooledSurfaceSet.delete(s);
      s.tex?.destroy(true);
    }
    surfaceLru.length = 0;
    surfaceBuckets.clear();
  }

  return {
    beginFrame,
    endFrame,
    acquireSurface,
    releaseSurface,
    clearSurfacePool,
    clearTarget,
    consumePendingClear,
    discardPendingClearForTarget,
    flushPendingClear,
    flushPendingClearForTarget,
    flushAllPendingClears,
    discardPendingClears,
    dispose,
  };
}
