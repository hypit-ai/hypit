import { createContext, useContext } from "react";

export type XYPosition = { readonly x: number; readonly y: number };
export type CanvasViewport = { readonly x: number; readonly y: number; readonly zoom: number };

export type CanvasCardBox = {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly dragging?: boolean;
};

export type CanvasViewportMoveOptions = {
  readonly duration?: number;
  readonly ease?: (t: number) => number;
  readonly interpolate?: "smooth" | "linear";
};

export function screenToWorld(viewport: CanvasViewport, localX: number, localY: number): XYPosition {
  return {
    x: (localX - viewport.x) / viewport.zoom,
    y: (localY - viewport.y) / viewport.zoom,
  };
}

export function worldToScreen(viewport: CanvasViewport, worldX: number, worldY: number): XYPosition {
  return {
    x: worldX * viewport.zoom + viewport.x,
    y: worldY * viewport.zoom + viewport.y,
  };
}

export function worldRectToScreen(
  viewport: CanvasViewport,
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  return {
    x: rect.x * viewport.zoom + viewport.x,
    y: rect.y * viewport.zoom + viewport.y,
    width: rect.width * viewport.zoom,
    height: rect.height * viewport.zoom,
  };
}

const defaultEase = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - (1 - t) ** 3);

/**
 * Single owner of Canvas camera viewport, eased camera transitions, surface dimensions,
 * and live card geometry boxes. Replaces ReactFlow's internal Zustand store so CanvasStage,
 * NodePanel, NodeSidePanel, Composer, ZoomControl, and viewportCommands share one authority.
 */
export class CanvasCameraStore {
  #viewport: CanvasViewport;
  #surfaceWidth = 0;
  #surfaceHeight = 0;
  #surfaceHost: HTMLElement | null = null;
  #cardBoxes = new Map<string, CanvasCardBox>();
  #listeners = new Set<() => void>();
  #zoomPercentListeners = new Set<() => void>();
  #lastZoomPercent: number;
  #onViewportCommit?: ((viewport: CanvasViewport) => void) | undefined;
  #animFrame = 0;
  #animResolve?: ((completed: boolean) => void) | undefined;

  constructor(initial: CanvasViewport = { x: 0, y: 0, zoom: 1 }, onViewportCommit?: (viewport: CanvasViewport) => void) {
    this.#viewport = initial;
    this.#lastZoomPercent = Math.round(initial.zoom * 100);
    this.#onViewportCommit = onViewportCommit;
  }

  setOnViewportCommit(handler: ((viewport: CanvasViewport) => void) | undefined): void {
    this.#onViewportCommit = handler;
  }

  getViewport(): CanvasViewport {
    return this.#viewport;
  }

  getZoomPercent(): number {
    return this.#lastZoomPercent;
  }

  getSurfaceSize(): { readonly width: number; readonly height: number } {
    return { width: this.#surfaceWidth, height: this.#surfaceHeight };
  }

  getSurfaceHost(): HTMLElement | null {
    return this.#surfaceHost;
  }

  setSurfaceHost(host: HTMLElement | null): void {
    if (this.#surfaceHost === host) return;
    this.#surfaceHost = host;
    if (host) {
      this.#surfaceWidth = host.clientWidth;
      this.#surfaceHeight = host.clientHeight;
    }
    this.#notify();
  }

  setSurfaceSize(width: number, height: number): void {
    if (this.#surfaceWidth === width && this.#surfaceHeight === height) return;
    this.#surfaceWidth = width;
    this.#surfaceHeight = height;
    this.#notify();
  }

  getCardBox(id: string): CanvasCardBox | undefined {
    return this.#cardBoxes.get(id);
  }

  getAllCardBoxes(): readonly CanvasCardBox[] {
    return [...this.#cardBoxes.values()];
  }

  setCardBoxes(boxes: readonly CanvasCardBox[]): void {
    let changed = boxes.length !== this.#cardBoxes.size;
    if (!changed) {
      for (const box of boxes) {
        const prev = this.#cardBoxes.get(box.id);
        if (
          prev === undefined
          || prev.x !== box.x
          || prev.y !== box.y
          || prev.width !== box.width
          || prev.height !== box.height
          || prev.dragging !== box.dragging
        ) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    this.#cardBoxes = new Map(boxes.map(box => [box.id, box]));
    this.#notify();
  }

  /** Convert browser client coordinates to canvas world coordinates. */
  screenToFlowPosition(client: XYPosition): XYPosition {
    const rect = this.#surfaceHost?.getBoundingClientRect();
    const localX = client.x - (rect?.left ?? 0);
    const localY = client.y - (rect?.top ?? 0);
    return screenToWorld(this.#viewport, localX, localY);
  }

  /** Convert canvas world coordinates to browser client coordinates. */
  flowToScreenPosition(world: XYPosition): XYPosition {
    const rect = this.#surfaceHost?.getBoundingClientRect();
    const local = worldToScreen(this.#viewport, world.x, world.y);
    return { x: local.x + (rect?.left ?? 0), y: local.y + (rect?.top ?? 0) };
  }

  cancelAnimation(): void {
    if (this.#animFrame !== 0) {
      cancelAnimationFrame(this.#animFrame);
      this.#animFrame = 0;
    }
    const resolve = this.#animResolve;
    this.#animResolve = undefined;
    resolve?.(false);
  }

  setViewportImmediate(next: CanvasViewport, commit = false): void {
    this.cancelAnimation();
    this.#applyViewport(next);
    if (commit) this.#onViewportCommit?.(this.#viewport);
  }

  setViewport(next: CanvasViewport, options?: CanvasViewportMoveOptions): Promise<boolean> {
    this.cancelAnimation();
    const duration = options?.duration ?? 0;
    if (duration <= 0 || typeof requestAnimationFrame !== "function") {
      this.#applyViewport(next);
      this.#onViewportCommit?.(this.#viewport);
      return Promise.resolve(true);
    }
    const from = this.#viewport;
    if (
      Math.abs(from.x - next.x) <= 0.01
      && Math.abs(from.y - next.y) <= 0.01
      && Math.abs(from.zoom - next.zoom) <= 1e-6
    ) {
      this.#applyViewport(next);
      this.#onViewportCommit?.(this.#viewport);
      return Promise.resolve(true);
    }
    const ease = options?.ease ?? defaultEase;
    const startAt = performance.now();
    return new Promise<boolean>(resolve => {
      this.#animResolve = resolve;
      const step = (now: number) => {
        this.#animFrame = 0;
        const raw = Math.max(0, Math.min(1, (now - startAt) / duration));
        const t = ease(raw);
        this.#applyViewport({
          x: from.x + (next.x - from.x) * t,
          y: from.y + (next.y - from.y) * t,
          zoom: from.zoom + (next.zoom - from.zoom) * t,
        });
        if (raw >= 1) {
          const done = this.#animResolve;
          this.#animResolve = undefined;
          this.#onViewportCommit?.(this.#viewport);
          done?.(true);
          return;
        }
        this.#animFrame = requestAnimationFrame(step);
      };
      this.#animFrame = requestAnimationFrame(step);
    });
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  subscribeZoomPercent(listener: () => void): () => void {
    this.#zoomPercentListeners.add(listener);
    return () => { this.#zoomPercentListeners.delete(listener); };
  }

  dispose(): void {
    this.cancelAnimation();
    this.#listeners.clear();
    this.#zoomPercentListeners.clear();
  }

  #applyViewport(next: CanvasViewport): void {
    if (
      this.#viewport.x === next.x
      && this.#viewport.y === next.y
      && this.#viewport.zoom === next.zoom
    ) {
      return;
    }
    this.#viewport = next;
    const percent = Math.round(next.zoom * 100);
    const zoomPercentChanged = percent !== this.#lastZoomPercent;
    if (zoomPercentChanged) this.#lastZoomPercent = percent;
    this.#notify();
    if (zoomPercentChanged) {
      for (const listener of this.#zoomPercentListeners) listener();
    }
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}

export const CanvasCameraContext = createContext<CanvasCameraStore | null>(null);

export function useCanvasCamera(): CanvasCameraStore {
  const store = useContext(CanvasCameraContext);
  if (store === null) {
    throw new Error("useCanvasCamera must be used within a CanvasCameraContext.Provider.");
  }
  return store;
}
