import type { BackendTexture, BackendTextureFormat, BackendTextureView } from "./backend-contract.js";
import type { GpuTextureLedger } from "./gpu-ledger.js";
import type { PlanarYuvFrame } from "./types.js";

/**
 * Three-slot ring of integer plane textures that planar YUV frames upload into, shared by both drivers.
 * Owns plane formats, slot rotation, texture reuse and eviction; the driver creates textures and copies bytes.
 */

const RING_SIZE = 3;

type PlaneName = "y" | "u" | "v";

type PlaneSlot<T> = {
  readonly tex: T;
  readonly width: number;
  readonly height: number;
  readonly format: BackendTextureFormat;
};

export type YuvPlaneCopy = {
  readonly buffer: Uint8Array;
  readonly offset: number;
  readonly stride: number;
  readonly width: number;
  readonly height: number;
  readonly bytesPerSample: 1 | 2;
  readonly channels: 1 | 2;
};

export type YuvPlaneViews = {
  readonly yView: BackendTextureView;
  readonly uView: BackendTextureView;
  readonly vView: BackendTextureView;
};

export type YuvScratchRing = {
  upload(yuv: PlanarYuvFrame): YuvPlaneViews;
  /** Reuse from the first slot; call once earlier uploads have been submitted or dropped. */
  restart(): void;
  dispose(): void;
};

export function createYuvScratchRing<T extends BackendTexture>(driver: {
  readonly textureLedger: GpuTextureLedger;
  readonly emptyView: BackendTextureView;
  createTexture(input: {
    readonly width: number;
    readonly height: number;
    readonly format: BackendTextureFormat;
    readonly evict: () => void;
  }): T;
  copyPlane(tex: T, plane: YuvPlaneCopy): void;
  /** Runs before a slot is reused while earlier draws may still reference it. */
  onRingFull?(): void;
}): YuvScratchRing {
  const { textureLedger, emptyView } = driver;
  const ring = Array.from({ length: RING_SIZE }, (): Record<PlaneName, PlaneSlot<T> | null> => ({ y: null, u: null, v: null }));
  let nextSlot = 0;

  function ensurePlane(
    slot: Record<PlaneName, PlaneSlot<T> | null>,
    name: PlaneName,
    width: number,
    height: number,
    format: BackendTextureFormat,
  ): T {
    const current = slot[name];
    if (current && current.width === width && current.height === height && current.format === format) {
      current.tex.ledger.touch();
      textureLedger.pinForFrame(current.tex.ledger);
      return current.tex;
    }
    if (current) {
      current.tex.destroy();
      slot[name] = null;
    }
    const tex = driver.createTexture({
      width,
      height,
      format,
      evict: () => {
        if (slot[name]?.tex === tex) {
          slot[name] = null;
          tex.destroy();
        }
      },
    });
    textureLedger.pinForFrame(tex.ledger);
    slot[name] = { tex, width, height, format };
    return tex;
  }

  return {
    upload(yuv): YuvPlaneViews {
      const planeY = yuv.planes[0];
      const planeU = yuv.planes[1];
      if (!planeY || !planeU) return { yView: emptyView, uView: emptyView, vView: emptyView };
      const single: BackendTextureFormat = yuv.bytesPerSample === 2 ? "r16uint" : "r8uint";
      const paired: BackendTextureFormat = yuv.bytesPerSample === 2 ? "rg16uint" : "rg8uint";
      if (nextSlot >= RING_SIZE) {
        driver.onRingFull?.();
        nextSlot = 0;
      }
      const slot = ring[nextSlot]!;
      nextSlot += 1;
      const { buffer, bytesPerSample, chromaWidth, chromaHeight } = yuv;
      const texY = ensurePlane(slot, "y", yuv.width, yuv.height, single);
      const texU = ensurePlane(slot, "u", chromaWidth, chromaHeight, yuv.biplanar ? paired : single);
      driver.copyPlane(texY, { buffer, ...planeY, width: yuv.width, height: yuv.height, bytesPerSample, channels: 1 });
      driver.copyPlane(texU, {
        buffer, ...planeU, width: chromaWidth, height: chromaHeight, bytesPerSample, channels: yuv.biplanar ? 2 : 1,
      });
      let vView = emptyView;
      const planeV = yuv.biplanar ? undefined : yuv.planes[2];
      if (planeV) {
        const texV = ensurePlane(slot, "v", chromaWidth, chromaHeight, single);
        driver.copyPlane(texV, { buffer, ...planeV, width: chromaWidth, height: chromaHeight, bytesPerSample, channels: 1 });
        vView = texV.view;
      }
      return { yView: texY.view, uView: texU.view, vView };
    },
    restart(): void {
      nextSlot = 0;
    },
    dispose(): void {
      for (const slot of ring) {
        for (const name of ["y", "u", "v"] as const) {
          slot[name]?.tex.destroy(true);
          slot[name] = null;
        }
      }
      nextSlot = 0;
    },
  };
}
