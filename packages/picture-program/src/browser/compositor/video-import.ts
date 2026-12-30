import {
  isOpaqueVideoSource,
  type BackendTexture,
  type CompositorBackendDriver,
  type CreatePersistentTextureInput,
} from "./backend-contract.js";
import type { GpuTextureLedger } from "./gpu-ledger.js";
import { extractMediaSourceDimensions } from "./quad-geometry.js";
import { OFFSCREEN_FORMAT, type VideoSourceLike } from "./types.js";

/** A decoded frame ready to be sampled: bound where it is, or copied into a texture. */
export type ImportedVideo =
  | { readonly frame: VideoFrame; readonly texture: null }
  | { readonly frame: null; readonly texture: BackendTexture };

export type VideoImporter = {
  /** `slot` names the texture a copy goes to. Frames drawn together need different slots. */
  importVideo(slot: string, source: VideoSourceLike, options?: { readonly opaque?: boolean; readonly premultiplied?: boolean }): ImportedVideo;
  /** Free the textures of every slot that `keep` does not select. */
  releaseImportedVideo(keep?: (slot: string) => boolean): void;
};

export function createVideoImporter(
  driver: Pick<CompositorBackendDriver, "bindsVideoFrames" | "uploadImage">,
  textureLedger: GpuTextureLedger,
  createPersistentTexture: (input: CreatePersistentTextureInput) => BackendTexture,
): VideoImporter {
  const textures = new Map<string, BackendTexture>();
  const release = (slot: string): void => {
    const texture = textures.get(slot);
    if (texture === undefined) return;
    textures.delete(slot);
    texture.destroy();
  };
  return {
    importVideo(slot, source, options) {
      const opaque = options?.opaque ?? isOpaqueVideoSource(source);
      if (driver.bindsVideoFrames && opaque && typeof VideoFrame === "function" && source instanceof VideoFrame) {
        return { frame: source, texture: null };
      }
      const { width, height } = extractMediaSourceDimensions(source);
      let texture = textures.get(slot);
      if (texture === undefined || texture.width !== width || texture.height !== height) {
        release(slot);
        texture = createPersistentTexture({ width, height, format: OFFSCREEN_FORMAT, evict: () => release(slot) });
        textures.set(slot, texture);
      } else {
        texture.ledger.touch();
      }
      textureLedger.pinForFrame(texture.ledger);
      driver.uploadImage(texture, source, { opaque, premultiplied: options?.premultiplied === true });
      return { frame: null, texture };
    },
    releaseImportedVideo(keep) {
      for (const slot of [...textures.keys()]) if (keep?.(slot) !== true) release(slot);
    },
  };
}
