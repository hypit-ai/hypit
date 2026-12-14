import { createContext, useContext } from "react";
import {
  firstContent,
  incrementalFit,
  locateContent,
  outCubic,
  safeArea,
  screenToWorld,
  unionRect,
  visibleCanvas,
  worldToScreen,
  zoomAround,
  type CanvasCardBox,
  type CanvasViewport,
  type CanvasViewportMoveOptions,
  type WorldRect,
  type XYPosition,
} from "@hypit/canvas/board";
import { prefersReducedMotion } from "../shared/preview-theme.js";

export type { CanvasCardBox, CanvasViewport, CanvasViewportMoveOptions, WorldRect, XYPosition };

export function viewportMoveOptions(instant = false): CanvasViewportMoveOptions {
  return {
    duration: instant || prefersReducedMotion() ? 0 : 240,
    ease: outCubic,
    interpolate: "linear",
  };
}

/**
 * Browser camera store for one mounted Canvas surface: owns viewport transform, rAF camera
 * transitions, surface host/dimensions, and live card boxes.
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
  screenToWorldClient(client: XYPosition): XYPosition {
    const rect = this.#surfaceHost?.getBoundingClientRect();
    const localX = client.x - (rect?.left ?? 0);
    const localY = client.y - (rect?.top ?? 0);
    return screenToWorld(this.#viewport, localX, localY);
  }

  /** Convert canvas world coordinates to browser client coordinates. */
  worldToScreenClient(world: XYPosition): XYPosition {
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
    const ease = options?.ease ?? outCubic;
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

/** High-level viewport commands bound to a `CanvasCameraStore`. */
export function viewportCommands(camera: CanvasCameraStore) {
  const area = (bottomReserve = 0): WorldRect | undefined => {
    const { width, height } = camera.getSurfaceSize();
    return width > 0 && height > 0 ? safeArea(width, height, bottomReserve) : undefined;
  };
  const centrePoint = (): XYPosition => {
    const { width, height } = camera.getSurfaceSize();
    return { x: width / 2, y: height / 2 };
  };
  const rect = (ids: readonly string[]): WorldRect | undefined => {
    const boxes: WorldRect[] = [];
    for (const id of ids) {
      const box = camera.getCardBox(id);
      if (box && box.width > 0 && box.height > 0) {
        boxes.push({ x: box.x, y: box.y, width: box.width, height: box.height });
      }
    }
    return boxes.length ? boxes.reduce(unionRect) : undefined;
  };
  const move = (next: CanvasViewport | undefined, instant = false): boolean => {
    if (next) void camera.setViewport(next, viewportMoveOptions(instant));
    return Boolean(next);
  };
  return {
    rect,
    origin(): WorldRect | undefined {
      const safe = area();
      return safe ? visibleCanvas(camera.getViewport(), safe) : undefined;
    },
    zoomTo(zoom: number, point = centrePoint()): boolean {
      return move(zoomAround(camera.getViewport(), point, zoom));
    },
    zoomBy(factor: number): boolean {
      const current = camera.getViewport();
      return move(zoomAround(current, centrePoint(), current.zoom * factor));
    },
    fit(ids: readonly string[], instant = false): boolean {
      const safe = area();
      const target = rect(ids);
      return safe && target ? move(locateContent(target, safe, camera.getViewport()), instant) : false;
    },
    reveal(ids: readonly string[], origin?: WorldRect, firstOnCanvas = false, bottomReserve = 0): boolean {
      const safe = area(bottomReserve);
      const target = rect(ids);
      if (!safe || !target) return false;
      const current = camera.getViewport();
      if (firstOnCanvas) return move(firstContent(target, safe, current));
      return move(incrementalFit(target, origin ?? visibleCanvas(current, safe), safe, current));
    },
    locate(ids: readonly string[], bottomReserve = 0): boolean {
      const safe = area(bottomReserve);
      const target = rect(ids);
      return safe && target ? move(locateContent(target, safe, camera.getViewport())) : false;
    },
  };
}

export type ViewportCommands = ReturnType<typeof viewportCommands>;

export const CanvasCameraContext = createContext<CanvasCameraStore | null>(null);

export function useCanvasCamera(): CanvasCameraStore {
  const store = useContext(CanvasCameraContext);
  if (store === null) {
    throw new Error("useCanvasCamera must be used within a CanvasCameraContext.Provider.");
  }
  return store;
}
