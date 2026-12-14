/**
 * Single-owner viewport-prioritized bitmap cache for the Single-Canvas renderer.
 * Decodes poster images into `ImageBitmap` (with `HTMLImageElement` fallback for SVG/GIF),
 * bounds GPU memory via LRU eviction, and notifies callers of natural aspect ratios & load errors.
 */

export type CachedCanvasBitmap = {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  /** False for opaque formats (e.g. image/jpeg) so renderer can skip transparency checkerboard overdraw. */
  readonly hasAlpha: boolean;
  /** Pre-filtered <=320px mid-zoom mipmap for crisp, bandwidth-friendly rendering at mid zoom. */
  readonly midMip?: {
    readonly source: CanvasImageSource;
    readonly width: number;
    readonly height: number;
  } | undefined;
  /** Pre-filtered <=128px mipmap for crisp, cache-friendly rendering at overview zoom. */
  readonly mip?: {
    readonly source: CanvasImageSource;
    readonly width: number;
    readonly height: number;
  } | undefined;
  readonly close?: () => void;
};

const MID_MIP_MAX_DIM = 320;
const MIP_MAX_DIM = 128;

type CacheEntry =
  | { readonly state: "loading"; readonly priority: number }
  | { readonly state: "ready"; readonly bitmap: CachedCanvasBitmap }
  | { readonly state: "error" };

const MAX_CONCURRENT_LOADS = 8;
const DEFAULT_MAX_ENTRIES = 512;

export class CanvasImageCache {
  readonly #entries = new Map<string, CacheEntry>();
  readonly #queue = new Map<string, number>();
  readonly #maxEntries: number;
  readonly #onChange: () => void;
  readonly #onAspect?: ((url: string, aspect: number) => void) | undefined;
  readonly #onError?: ((url: string) => void) | undefined;
  #inflight = 0;
  #disposed = false;

  constructor(options: {
    readonly maxEntries?: number;
    readonly onChange: () => void;
    readonly onAspect?: (url: string, aspect: number) => void;
    readonly onError?: (url: string) => void;
  }) {
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#onChange = options.onChange;
    this.#onAspect = options.onAspect;
    this.#onError = options.onError;
  }

  /**
   * Look up a decoded bitmap for `url`. If not yet cached, queues it with `priority`
   * (lower number = higher priority: e.g. 0 = visible on screen, 1 = overscan).
   */
  request(url: string, priority: number): CachedCanvasBitmap | "loading" | "error" {
    if (!url) return "error";
    const existing = this.#entries.get(url);
    if (existing !== undefined) {
      // Touch LRU order for ready entries
      if (existing.state === "ready") {
        this.#entries.delete(url);
        this.#entries.set(url, existing);
        return existing.bitmap;
      }
      if (existing.state === "error") return "error";
      // Upgrade queued priority if newly visible on screen
      const queued = this.#queue.get(url);
      if (queued !== undefined && priority < queued) {
        this.#queue.set(url, priority);
      }
      return "loading";
    }
    this.#entries.set(url, { state: "loading", priority });
    this.#queue.set(url, priority);
    this.#pump();
    return "loading";
  }

  hasError(url: string): boolean {
    return this.#entries.get(url)?.state === "error";
  }

  dispose(): void {
    this.#disposed = true;
    this.#queue.clear();
    for (const entry of this.#entries.values()) {
      if (entry.state === "ready") entry.bitmap.close?.();
    }
    this.#entries.clear();
  }

  #pump(): void {
    if (this.#disposed) return;
    while (this.#inflight < MAX_CONCURRENT_LOADS && this.#queue.size > 0) {
      let bestUrl: string | undefined;
      let bestPriority = Infinity;
      for (const [url, priority] of this.#queue) {
        if (priority < bestPriority) {
          bestPriority = priority;
          bestUrl = url;
          if (priority <= 0) break;
        }
      }
      if (bestUrl === undefined) break;
      this.#queue.delete(bestUrl);
      this.#inflight += 1;
      void this.#load(bestUrl);
    }
  }

  async #load(url: string): Promise<void> {
    try {
      const bitmap = await this.#fetchAndDecode(url);
      if (this.#disposed) {
        bitmap.close?.();
        return;
      }
      this.#entries.delete(url);
      this.#entries.set(url, { state: "ready", bitmap });
      this.#evictIfNeeded();
      if (bitmap.width > 0 && bitmap.height > 0) {
        this.#onAspect?.(url, bitmap.width / bitmap.height);
      }
      this.#onChange();
    } catch {
      if (this.#disposed) return;
      this.#entries.set(url, { state: "error" });
      this.#onError?.(url);
      this.#onChange();
    } finally {
      this.#inflight -= 1;
      this.#pump();
    }
  }

  async #fetchAndDecode(url: string): Promise<CachedCanvasBitmap> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const hasAlpha = !contentType.startsWith("image/jpeg") && !contentType.startsWith("image/jpg");
    const blob = await response.blob();
    if (this.#disposed) throw new Error("disposed");

    const useImageElement = contentType.includes("svg") || contentType.includes("gif") || typeof createImageBitmap !== "function";
    if (!useImageElement) {
      try {
        const imageBitmap = await createImageBitmap(blob);
        if (imageBitmap.width > 0 && imageBitmap.height > 0) {
          let midMipBitmap: ImageBitmap | undefined;
          let mipBitmap: ImageBitmap | undefined;
          const maxSide = Math.max(imageBitmap.width, imageBitmap.height);
          if (maxSide > MID_MIP_MAX_DIM * 1.35) {
            const scale = MID_MIP_MAX_DIM / maxSide;
            try {
              midMipBitmap = await createImageBitmap(imageBitmap, {
                resizeWidth: Math.max(1, Math.round(imageBitmap.width * scale)),
                resizeHeight: Math.max(1, Math.round(imageBitmap.height * scale)),
                resizeQuality: "high",
              });
            } catch {
              midMipBitmap = undefined;
            }
          }
          if (maxSide > MIP_MAX_DIM * 1.5) {
            const scale = MIP_MAX_DIM / maxSide;
            const mipSource = midMipBitmap ?? imageBitmap;
            try {
              mipBitmap = await createImageBitmap(mipSource, {
                resizeWidth: Math.max(1, Math.round(imageBitmap.width * scale)),
                resizeHeight: Math.max(1, Math.round(imageBitmap.height * scale)),
                resizeQuality: "high",
              });
            } catch {
              mipBitmap = undefined;
            }
          }
          return {
            source: imageBitmap,
            width: imageBitmap.width,
            height: imageBitmap.height,
            hasAlpha,
            ...(midMipBitmap ? { midMip: { source: midMipBitmap, width: midMipBitmap.width, height: midMipBitmap.height } } : {}),
            ...(mipBitmap ? { mip: { source: mipBitmap, width: mipBitmap.width, height: mipBitmap.height } } : {}),
            close: () => {
              mipBitmap?.close();
              midMipBitmap?.close();
              imageBitmap.close();
            },
          };
        }
        imageBitmap.close();
      } catch {
        // Fallback to HTMLImageElement decoding below
      }
    }

    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.decoding = "async";
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Image decode failed"));
        el.src = objectUrl;
      });
      return {
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        hasAlpha,
      };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  #evictIfNeeded(): void {
    if (this.#entries.size <= this.#maxEntries) return;
    for (const [key, entry] of this.#entries) {
      if (this.#entries.size <= this.#maxEntries) break;
      if (entry.state === "loading") continue;
      if (entry.state === "ready") entry.bitmap.close?.();
      this.#entries.delete(key);
    }
  }
}
