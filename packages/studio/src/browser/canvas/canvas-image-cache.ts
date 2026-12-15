/**
 * Single-owner viewport-prioritized bitmap cache for the Single-Canvas renderer.
 * - Decodes poster images off the main thread into `ImageBitmap` (+ `<=128px` mipmap tier),
 *   falling back to `HTMLImageElement` for SVG/GIF.
 * - Captures `x-hypit-media-duration` directly from the poster GET response (0 extra HEAD requests).
 * - Enforces both an entry cap and a decoded GPU byte budget via LRU eviction.
 * - Aborts in-flight fetches on `dispose()` and allows bounded recovery from transient errors.
 */

export type CachedCanvasBitmap = {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  /** False for opaque formats (e.g. image/jpeg) so renderer can skip transparency checkerboard overdraw. */
  readonly hasAlpha: boolean;
  /** Video duration parsed from `x-hypit-media-duration` header when present. */
  readonly durationSeconds?: number | undefined;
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
const MAX_CONCURRENT_LOADS = 8;
const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
const ERROR_RETRY_MS = 15_000;

type CacheEntry =
  | { readonly state: "loading"; readonly priority: number }
  | { readonly state: "ready"; readonly bitmap: CachedCanvasBitmap }
  | { readonly state: "error"; readonly failedAt: number };

export class CanvasImageCache {
  readonly #entries = new Map<string, CacheEntry>();
  readonly #queue = new Map<string, number>();
  readonly #inflightControllers = new Set<AbortController>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #onChange: () => void;
  readonly #onAspect?: ((url: string, aspect: number) => void) | undefined;
  readonly #onDuration?: ((url: string, durationSeconds: number) => void) | undefined;
  readonly #onError?: ((url: string) => void) | undefined;
  readonly #onRecovered?: ((url: string) => void) | undefined;
  #decodedBytes = 0;
  #inflight = 0;
  #disposed = false;

  constructor(options: {
    readonly maxEntries?: number;
    readonly maxBytes?: number;
    readonly onChange: () => void;
    readonly onAspect?: (url: string, aspect: number) => void;
    readonly onDuration?: (url: string, durationSeconds: number) => void;
    readonly onError?: (url: string) => void;
    readonly onRecovered?: (url: string) => void;
  }) {
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.#onChange = options.onChange;
    this.#onAspect = options.onAspect;
    this.#onDuration = options.onDuration;
    this.#onError = options.onError;
    this.#onRecovered = options.onRecovered;
  }

  /**
   * Look up a decoded bitmap for `url`. If absent (or past transient error cooldown),
   * queues it with `priority` (0 = visible on screen, 1 = nearby overscan).
   */
  request(url: string, priority: number): CachedCanvasBitmap | "loading" | "error" {
    if (!url || this.#disposed) return "error";
    const existing = this.#entries.get(url);
    if (existing !== undefined) {
      if (existing.state === "ready") {
        this.#entries.delete(url);
        this.#entries.set(url, existing);
        return existing.bitmap;
      }
      if (existing.state === "error") {
        if (priority === 0 && performance.now() - existing.failedAt >= ERROR_RETRY_MS) {
          this.#entries.set(url, { state: "loading", priority });
          this.#queue.set(url, priority);
          this.#pump();
          return "loading";
        }
        return "error";
      }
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

  /** Clear cached error entries so cards recover immediately after media/catalog refresh. */
  clearErrors(): void {
    let cleared = false;
    for (const [url, entry] of this.#entries) {
      if (entry.state === "error") {
        this.#entries.delete(url);
        cleared = true;
      }
    }
    if (cleared) this.#onChange();
  }

  hasError(url: string): boolean {
    return this.#entries.get(url)?.state === "error";
  }

  dispose(): void {
    this.#disposed = true;
    this.#queue.clear();
    for (const controller of this.#inflightControllers) {
      controller.abort();
    }
    this.#inflightControllers.clear();
    for (const entry of this.#entries.values()) {
      if (entry.state === "ready") entry.bitmap.close?.();
    }
    this.#entries.clear();
    this.#decodedBytes = 0;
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
    const controller = new AbortController();
    this.#inflightControllers.add(controller);
    try {
      const bitmap = await this.#fetchAndDecode(url, controller.signal);
      if (this.#disposed) {
        bitmap.close?.();
        return;
      }
      const prev = this.#entries.get(url);
      if (prev?.state === "ready") {
        this.#decodedBytes = Math.max(0, this.#decodedBytes - prev.bitmap.bytes);
        prev.bitmap.close?.();
      }
      this.#entries.delete(url);
      this.#entries.set(url, { state: "ready", bitmap });
      this.#decodedBytes += bitmap.bytes;
      this.#evictIfNeeded();
      if (bitmap.width > 0 && bitmap.height > 0) {
        this.#onAspect?.(url, bitmap.width / bitmap.height);
      }
      if (bitmap.durationSeconds !== undefined) {
        this.#onDuration?.(url, bitmap.durationSeconds);
      }
      this.#onRecovered?.(url);
      this.#onChange();
    } catch {
      if (this.#disposed || controller.signal.aborted) return;
      this.#entries.set(url, { state: "error", failedAt: performance.now() });
      this.#onError?.(url);
      this.#onChange();
    } finally {
      this.#inflightControllers.delete(controller);
      this.#inflight -= 1;
      this.#pump();
    }
  }

  async #fetchAndDecode(url: string, signal: AbortSignal): Promise<CachedCanvasBitmap> {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const hasAlpha = !contentType.startsWith("image/jpeg") && !contentType.startsWith("image/jpg");
    const durationHeader = Number(response.headers.get("x-hypit-media-duration"));
    const durationSeconds = Number.isFinite(durationHeader) && durationHeader > 0 ? durationHeader : undefined;
    const blob = await response.blob();
    if (this.#disposed || signal.aborted) throw new Error("aborted");

    const useImageElement =
      contentType.includes("svg")
      || contentType.includes("gif")
      || typeof createImageBitmap !== "function";
    if (!useImageElement) {
      try {
        const imageBitmap = await createImageBitmap(blob);
        if (this.#disposed || signal.aborted) {
          imageBitmap.close();
          throw new Error("aborted");
        }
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
            if (this.#disposed || signal.aborted) {
              midMipBitmap?.close();
              imageBitmap.close();
              throw new Error("aborted");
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
            if (this.#disposed || signal.aborted) {
              mipBitmap?.close();
              midMipBitmap?.close();
              imageBitmap.close();
              throw new Error("aborted");
            }
          }
          const bytes = imageBitmap.width * imageBitmap.height * 4
            + (midMipBitmap ? midMipBitmap.width * midMipBitmap.height * 4 : 0)
            + (mipBitmap ? mipBitmap.width * mipBitmap.height * 4 : 0);
          return {
            source: imageBitmap,
            width: imageBitmap.width,
            height: imageBitmap.height,
            bytes,
            hasAlpha,
            ...(durationSeconds !== undefined ? { durationSeconds } : {}),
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
      } catch (error) {
        if (this.#disposed || signal.aborted) throw error;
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
        bytes: Math.max(1, img.naturalWidth * img.naturalHeight * 4),
        hasAlpha,
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  #evictIfNeeded(): void {
    if (this.#entries.size <= this.#maxEntries && this.#decodedBytes <= this.#maxBytes) return;
    for (const [key, entry] of this.#entries) {
      if (this.#entries.size <= this.#maxEntries && this.#decodedBytes <= this.#maxBytes) break;
      if (entry.state === "loading") continue;
      if (entry.state === "ready") {
        this.#decodedBytes = Math.max(0, this.#decodedBytes - entry.bitmap.bytes);
        entry.bitmap.close?.();
      }
      this.#entries.delete(key);
    }
  }
}
