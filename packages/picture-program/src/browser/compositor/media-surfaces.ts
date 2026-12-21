import {
  PICTURE_COLOR_PRIMARIES,
  PICTURE_CST_TRANSFER_ID,
  picturePrimariesToBt709ColumnMajor,
  type PictureInterpretation,
} from "@hypit/media";
import type { PictureCompositorNode } from "../../gpu-compositor.js";
import { mat4Identity } from "../../space-math.js";
import {
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_TEXTURE_USAGE,
  getWebGpuContext,
  type GpuBuffer,
  type GpuCanvasContext,
  type GpuTexture,
} from "../webgpu-types.js";
import {
  computeMipLevelCount,
  isOpaqueVideoSource,
  needsUndoBt709Apple,
  surfView,
  type GpuContext,
  type PictureCstPlan,
  type TextureLedgerHandle,
  type VideoColorRemap,
} from "./gpu-context.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type BakeVideoFrameInput,
  type CachedVideoFrameHandle,
  type CompositorHostDeps,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
  type RenderTarget,
  type RuntimeVideoEntry,
  type UploadTextureEntry,
  type VideoSourceLike,
} from "./types.js";

/** Image, video, color-space normalization, and zero-readback GPU-to-Canvas input surfaces. */

const CST_GAMUT_MATRICES: Readonly<Record<string, readonly number[]>> = Object.fromEntries(
  PICTURE_COLOR_PRIMARIES.map(primaries => [primaries, picturePrimariesToBt709ColumnMajor(primaries)]),
);

type VideoNormalizationPlan = {
  readonly rot: number;
  readonly sar: { readonly numerator: number; readonly denominator: number } | undefined;
  readonly nonSquareSar: boolean;
  readonly colorRemap: VideoColorRemap | null;
  readonly cst: PictureCstPlan | null;
  readonly forceOpaque: boolean;
};

type CanvasInputEntry =
  | {
      readonly mode: "webgpu";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly ctx: GpuCanvasContext;
      width: number;
      height: number;
    }
  | {
      readonly mode: "2d";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly ctx: OffscreenCanvasRenderingContext2D;
      staging: GpuBuffer | null;
      stagingBytes: number;
      imageData: ImageData | null;
      width: number;
      height: number;
    };

type ImageNode = Extract<PictureCompositorNode, { readonly kind: "image" }>;
type VideoNode = Extract<PictureCompositorNode, { readonly kind: "video" }>;

export type MediaSurfaces = {
  videoNormalizationPlan(videoEntry: RuntimeVideoEntry, src: VideoSourceLike): VideoNormalizationPlan | null;
  getImageSurface(nodeId: string, node: ImageNode, outputLinear?: boolean): CompositorSurface | null;
  materializeExternalSurface(surf: CompositorSurface, mipmapped?: boolean): CompositorSurface;
  acquireCachedVideoFrame(key: string): CachedVideoFrameHandle | null;
  bakeVideoFrameToCache(input: BakeVideoFrameInput): CachedVideoFrameHandle | null;
  releaseCachedVideoFramesForUrl(url: string): void;
  clearVideoFrameCache(): void;
  getVideoSurface(
    nodeId: string,
    node: VideoNode,
    f: number,
    targetFormat?: OffscreenSurfaceFormat,
    outputLinear?: boolean,
    mipmapped?: boolean,
  ): CompositorSurface | null;
  surfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    signal: AbortSignal | undefined,
    encodeSrgb?: boolean,
  ): Promise<OffscreenCanvas>;
  invalidateNode(nodeId: string): void;
  invalidateAllCanvasInputs(): void;
  clearCachedTextures(): void;
  pruneLive(liveNodeIds: ReadonlySet<string>, liveSourceIds: ReadonlySet<string>): void;
  dispose(): void;
};

function getVideoSourceDims(src: VideoSourceLike, isCoded: boolean): { readonly w: number; readonly h: number } {
  const s = src as {
    readonly visibleRect?: { readonly width: number; readonly height: number };
    readonly codedWidth?: number;
    readonly codedHeight?: number;
    readonly displayWidth?: number;
    readonly displayHeight?: number;
    readonly naturalWidth?: number;
    readonly naturalHeight?: number;
    readonly width?: number;
    readonly height?: number;
  };
  const w = isCoded
    ? (s.visibleRect?.width || s.codedWidth || s.displayWidth || s.width || 0)
    : (s.displayWidth || s.codedWidth || s.naturalWidth || s.width || 0);
  const h = isCoded
    ? (s.visibleRect?.height || s.codedHeight || s.displayHeight || s.height || 0)
    : (s.displayHeight || s.codedHeight || s.naturalHeight || s.height || 0);
  return { w, h };
}

type CachedImageTextureEntry = UploadTextureEntry & {
  readonly bytes: number;
  readonly ledger: TextureLedgerHandle;
};

type CachedVideoFrameEntry = {
  readonly key: string;
  readonly url: string;
  readonly tex: GpuTexture;
  readonly view: import("../webgpu-types.js").GpuTextureView;
  readonly width: number;
  readonly height: number;
  readonly mipLevelCount: number;
  readonly format: OffscreenSurfaceFormat;
  readonly bytes: number;
  readonly ledger: TextureLedgerHandle;
  pinCount: number;
  lastUsedSeq: number;
};

const MAX_VIDEO_FRAME_CACHE_COUNT = 64;

export function createMediaSurfaces(gpu: GpuContext, host: CompositorHostDeps): MediaSurfaces {
  // Key static image GPU textures by content (`url|cst|format|wxh`) rather than `nodeId` so
  // multiple clips/nodes sharing one high-res image share a single GPU texture; byte caps are
  // enforced uniformly across all pools via `gpu.textureLedger`.
  const imageTextures = new Map<string, CachedImageTextureEntry>();
  const nodeImageKeys = new Map<string, string>();
  const videoTextures = new Map<string, UploadTextureEntry>();
  const videoSecondaryTextures = new Map<string, UploadTextureEntry>();
  const videoFrameCache = new Map<string, CachedVideoFrameEntry>();
  let bakeUploadScratch: UploadTextureEntry | null = null;
  const cstGamutFloatCache = new Map<string, Float32Array>();
  const videoColorRemapCache = new Map<string, VideoColorRemap>();
  const canvasInputCanvases = new Map<string, CanvasInputEntry>();

  function deleteImageTextureKey(key: string): void {
    const entry = imageTextures.get(key);
    if (!entry) return;
    imageTextures.delete(key);
    entry.ledger.remove();
    gpu.destroyResource(entry.tex);
    for (const [nid, k] of nodeImageKeys) {
      if (k === key) nodeImageKeys.delete(nid);
    }
  }

  function pictureCstPlan(picture: PictureInterpretation | null | undefined): PictureCstPlan | null {
    if (!picture) return null;
    const primaries = picture.colorPrimaries ?? "bt709";
    const transfer = picture.colorTransfer ?? "bt709";
    if (primaries === "bt709" && (transfer === "bt709" || transfer === "srgb")) return null;
    const transferId = (PICTURE_CST_TRANSFER_ID as Readonly<Record<string, number>>)[transfer];
    if (transferId === undefined) return null;
    let gamutMatrix = cstGamutFloatCache.get(primaries);
    if (!gamutMatrix) {
      const cols = CST_GAMUT_MATRICES[primaries] ?? CST_GAMUT_MATRICES.bt709!;
      gamutMatrix = new Float32Array(cols);
      cstGamutFloatCache.set(primaries, gamutMatrix);
    }
    return { transferId, gamutMatrix };
  }

  function getImageSurface(nodeId: string, node: ImageNode, outputLinear = false): CompositorSurface | null {
    const loaded = host.getImageBitmap(nodeId, node);
    if (!loaded || loaded.bitmap.width === 0 || loaded.bitmap.height === 0) {
      gpu.currentFrameProvisional = true;
      return null;
    }
    const bitmap = loaded.bitmap;
    const pic = node.picture ?? null;
    const cst = pictureCstPlan(pic);
    const premultiplied = pic?.alphaMode === "premultiplied";
    const opaque = pic?.alphaMode === "opaque";
    const key = loaded.url
      + "|" + (pic ? (pic.colorPrimaries + ":" + pic.colorTransfer + ":" + pic.alphaMode) : "")
      + (outputLinear ? "|lin" : "|srgb")
      + "|" + bitmap.width + "x" + bitmap.height;
    let entry = imageTextures.get(key);
    if (entry) {
      entry.ledger.touch();
      nodeImageKeys.set(nodeId, key);
    } else {
      const mipLevels = computeMipLevelCount(bitmap.width, bitmap.height);
      const dstFmt: OffscreenSurfaceFormat = (cst !== null || outputLinear) && outputLinear ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
      const bpp = dstFmt === FLOAT16_FORMAT ? 8 : 4;
      const texBytes = mipLevels > 1 ? Math.ceil((bitmap.width * bitmap.height * bpp * 4) / 3) : bitmap.width * bitmap.height * bpp;
      let built: UploadTextureEntry & { readonly format: OffscreenSurfaceFormat };
      if (cst !== null || outputLinear) {
        const raw = gpu.createUploadTexture(bitmap.width, bitmap.height);
        gpu.uploadTexture(raw, bitmap, { opaque, premultiplied });
        const dstTex = gpu.device.createTexture({
          size: [bitmap.width, bitmap.height, 1],
          format: dstFmt,
          ...(mipLevels > 1 ? { mipLevelCount: mipLevels } : {}),
          usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_SRC,
        });
        const dstView = dstTex.createView();
        const dstRenderView = mipLevels > 1 ? dstTex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : dstView;
        gpu.runVideoNormPass(
          { view: dstRenderView, width: bitmap.width, height: bitmap.height, format: dstFmt },
          raw.view,
          false,
          0,
          null,
          cst,
          opaque,
          false,
          outputLinear,
        );
        if (mipLevels > 1) {
          gpu.generateMipmaps(dstTex, bitmap.width, bitmap.height, dstFmt, mipLevels, dstRenderView);
        }
        gpu.flushEncoder();
        gpu.destroyResource(raw.tex);
        built = {
          tex: dstTex,
          view: dstView,
          key,
          width: bitmap.width,
          height: bitmap.height,
          mipLevelCount: mipLevels,
          format: dstFmt,
        };
      } else {
        const created = gpu.createUploadTexture(bitmap.width, bitmap.height, mipLevels);
        gpu.uploadTexture(created, bitmap, { opaque, premultiplied });
        if (mipLevels > 1) {
          gpu.generateMipmaps(created.tex, created.width, created.height, OFFSCREEN_FORMAT, mipLevels);
          gpu.flushEncoder();
        }
        built = { ...created, key, format: OFFSCREEN_FORMAT };
      }
      const ledger = gpu.textureLedger.register({
        bytes: texBytes,
        evict: () => deleteImageTextureKey(key),
      });
      entry = { ...built, bytes: texBytes, ledger };
      imageTextures.set(key, entry);
      nodeImageKeys.set(nodeId, key);
      gpu.textureLedger.enforceBudget(ledger);
    }
    return {
      tex: entry.tex,
      view: entry.view,
      width: entry.width,
      height: entry.height,
      mipLevelCount: entry.mipLevelCount ?? 1,
      region: node.reference,
      format: entry.format || OFFSCREEN_FORMAT,
      pooled: false,
    };
  }

  function yuvColorParams(matrix: "bt601" | "bt709" | "bt2020nc", fullRange: boolean) {
    const kr = matrix === "bt601" ? 0.299 : matrix === "bt2020nc" ? 0.2627 : 0.2126;
    const kb = matrix === "bt601" ? 0.114 : matrix === "bt2020nc" ? 0.0593 : 0.0722;
    const kg = 1 - kr - kb;
    const sY = fullRange ? 1 : 219 / 255;
    const oY = fullRange ? 0 : 16 / 255;
    const sC = fullRange ? 1 : 224 / 255;
    const oC = 128 / 255;
    return { kr, kg, kb, sY, oY, sC, oC };
  }

  function computeVideoColorRemap(
    srcColorSpace: { readonly matrix?: string | null } | undefined,
    expectedPicture: PictureInterpretation | undefined,
  ): VideoColorRemap | null {
    if (!expectedPicture || expectedPicture.colorMatrix === "rgb") return null;
    const expectedMatrix: "bt601" | "bt709" | "bt2020nc" = expectedPicture.colorMatrix === "bt601"
      ? "bt601"
      : expectedPicture.colorMatrix === "bt2020nc" ? "bt2020nc" : "bt709";
    const rawMat = srcColorSpace?.matrix;
    const actualMatrix: "rgb" | "bt601" | "bt709" | "bt2020nc" = (rawMat === "smpte170m" || rawMat === "bt470bg")
      ? "bt601"
      : (rawMat === "bt2020-ncl" || rawMat === "bt2020nc")
        ? "bt2020nc"
        : (rawMat === "rgb" ? "rgb" : "bt709");
    if (actualMatrix === "rgb" || actualMatrix === expectedMatrix) return null;
    const full = expectedPicture.colorRange === "full";
    const key = actualMatrix + "->" + expectedMatrix + ":" + (full ? "1" : "0");
    let cached = videoColorRemapCache.get(key);
    if (cached) return cached;
    const a = yuvColorParams(actualMatrix, full);
    const e = yuvColorParams(expectedMatrix, full);
    const aCb = 2 * (1 - a.kb), aCr = 2 * (1 - a.kr);
    const AM: readonly (readonly [number, number, number])[] = [
      [a.sY * a.kr, a.sY * a.kg, a.sY * a.kb],
      [-a.sC * a.kr / aCb, -a.sC * a.kg / aCb, a.sC * (1 - a.kb) / aCb],
      [a.sC * (1 - a.kr) / aCr, -a.sC * a.kg / aCr, -a.sC * a.kb / aCr],
    ];
    const Ab: readonly [number, number, number] = [a.oY, a.oC, a.oC];
    const invSY = 1 / e.sY, invSC = 1 / e.sC;
    const rCr = 2 * (1 - e.kr), bCb = 2 * (1 - e.kb);
    const gCb = -2 * e.kb * (1 - e.kb) / e.kg, gCr = -2 * e.kr * (1 - e.kr) / e.kg;
    const EM: readonly (readonly [number, number, number])[] = [
      [invSY, 0, rCr * invSC],
      [invSY, gCb * invSC, gCr * invSC],
      [invSY, bCb * invSC, 0],
    ];
    const Eb: readonly [number, number, number] = [
      -(EM[0]![0] * e.oY + EM[0]![1] * e.oC + EM[0]![2] * e.oC),
      -(EM[1]![0] * e.oY + EM[1]![1] * e.oC + EM[1]![2] * e.oC),
      -(EM[2]![0] * e.oY + EM[2]![1] * e.oC + EM[2]![2] * e.oC),
    ];
    const M = [0, 1, 2].map(r => [0, 1, 2].map(c => EM[r]![0] * AM[0]![c]! + EM[r]![1] * AM[1]![c]! + EM[r]![2] * AM[2]![c]!));
    const matrix = new Float32Array([
      M[0]![0]!, M[1]![0]!, M[2]![0]!,
      M[0]![1]!, M[1]![1]!, M[2]![1]!,
      M[0]![2]!, M[1]![2]!, M[2]![2]!,
    ]);
    const offset = new Float32Array([
      EM[0]![0] * Ab[0] + EM[0]![1] * Ab[1] + EM[0]![2] * Ab[2] + Eb[0],
      EM[1]![0] * Ab[0] + EM[1]![1] * Ab[1] + EM[1]![2] * Ab[2] + Eb[1],
      EM[2]![0] * Ab[0] + EM[2]![1] * Ab[1] + EM[2]![2] * Ab[2] + Eb[2],
    ]);
    cached = { matrix, offset };
    videoColorRemapCache.set(key, cached);
    return cached;
  }

  function videoNormalizationPlanFor(
    origin: "coded" | "normalized",
    interp: RuntimeVideoEntry["interpretation"] | undefined,
    src: VideoSourceLike,
  ): VideoNormalizationPlan | null {
    if (origin !== "coded" || !interp) return null;
    const rot = interp.rotationDegrees || 0;
    const sar = interp.sampleAspectRatio;
    const nonSquareSar = Boolean(sar && sar.numerator > 0 && sar.denominator > 0 && sar.numerator !== sar.denominator);
    const srcColorSpace = (src as { readonly colorSpace?: { readonly matrix?: string | null } }).colorSpace;
    const colorRemap = computeVideoColorRemap(srcColorSpace, interp.picture);
    const cst = pictureCstPlan(interp.picture);
    const forceOpaque = interp.picture?.alphaMode === "opaque";
    if (rot === 0 && !nonSquareSar && colorRemap === null && cst === null) return null;
    return { rot, sar, nonSquareSar, colorRemap, cst, forceOpaque };
  }

  function videoNormalizationPlan(videoEntry: RuntimeVideoEntry, src: VideoSourceLike): VideoNormalizationPlan | null {
    return videoNormalizationPlanFor(
      videoEntry.currentFrameOrigin,
      videoEntry.activeInterpretation ?? videoEntry.interpretation,
      src,
    );
  }

  function deleteVideoFrameCacheKey(key: string): void {
    const victim = videoFrameCache.get(key);
    if (!victim) return;
    videoFrameCache.delete(key);
    victim.ledger.remove();
    gpu.destroyResource(victim.tex);
  }

  function evictVideoFrameCacheCountOverflow(): void {
    while (videoFrameCache.size > MAX_VIDEO_FRAME_CACHE_COUNT) {
      let victimKey: string | undefined;
      let victimSeq = Infinity;
      // Pass 1: Evict unpinned entries whose ledger retention window has expired first.
      for (const [k, entry] of videoFrameCache) {
        if (entry.pinCount > 0 || entry.ledger.isRetained()) continue;
        if (entry.lastUsedSeq < victimSeq) {
          victimSeq = entry.lastUsedSeq;
          victimKey = k;
        }
      }
      // Pass 2: Fallback to globally least-recently-used unpinned entry if every entry is still retained.
      if (victimKey === undefined) {
        for (const [k, entry] of videoFrameCache) {
          if (entry.pinCount > 0) continue;
          if (entry.lastUsedSeq < victimSeq) {
            victimSeq = entry.lastUsedSeq;
            victimKey = k;
          }
        }
      }
      if (victimKey === undefined) break;
      deleteVideoFrameCacheKey(victimKey);
    }
  }

  function pinVideoCacheEntry(entry: CachedVideoFrameEntry): CachedVideoFrameHandle {
    entry.pinCount += 1;
    entry.lastUsedSeq = gpu.textureLedger.nextAccessSeq();
    entry.ledger.setPinned(true);
    entry.ledger.touch();
    let released = false;
    return {
      key: entry.key,
      release() {
        if (released) return;
        released = true;
        entry.pinCount = Math.max(0, entry.pinCount - 1);
        if (entry.pinCount === 0) {
          entry.ledger.setPinned(false);
          evictVideoFrameCacheCountOverflow();
          gpu.textureLedger.enforceBudget();
        }
      },
    };
  }

  function acquireCachedVideoFrame(key: string): CachedVideoFrameHandle | null {
    if (!gpu.isAlive()) return null;
    const entry = videoFrameCache.get(key);
    if (!entry) return null;
    return pinVideoCacheEntry(entry);
  }

  function bakeVideoFrameToCache(input: BakeVideoFrameInput): CachedVideoFrameHandle | null {
    if (!gpu.isAlive()) return null;
    const existing = videoFrameCache.get(input.key);
    if (existing) {
      const handle = pinVideoCacheEntry(existing);
      if (input.retainFrames !== undefined && input.retainFrames > 0) {
        existing.ledger.touch(input.retainFrames);
      }
      return handle;
    }

    const src = input.source;
    const isCoded = input.origin === "coded";
    const { w, h } = getVideoSourceDims(src, isCoded);
    if (w <= 0 || h <= 0) return null;

    const isStackedAlpha = input.packedAlpha === "vertical-stack" && h >= 2;
    const packedAlphaMode: 0 | 1 | 2 = !isStackedAlpha
      ? 0
      : (input.interpretation?.picture?.alphaMode === "premultiplied" ? 2 : 1);
    const logicalH = isStackedAlpha ? Math.floor(h / 2) : h;
    const halfPixelV = isStackedAlpha ? 0.5 / h : 0;

    const opaque = !isStackedAlpha && (input.interpretation?.picture?.alphaMode === "opaque" || isOpaqueVideoSource(src));
    const premultiplied = !isStackedAlpha && input.interpretation?.picture?.alphaMode === "premultiplied" && isCoded;
    const norm = videoNormalizationPlanFor(input.origin, input.interpretation, src);
    const isExternalVf = !gpu.brokenCopyExternalImage
      && typeof VideoFrame === "function"
      && src instanceof VideoFrame
      && (opaque || isStackedAlpha);
    const outFmt: OffscreenSurfaceFormat = input.outputLinear ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;

    const rot = norm ? norm.rot : 0;
    const sarRatio = norm && norm.nonSquareSar && norm.sar ? (norm.sar.numerator / norm.sar.denominator) : 1;
    const rawW = w * sarRatio;
    const rawH = logicalH;
    const rotated = rot === 90 || rot === 270;
    const outW = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawH : rawW)));
    const outH = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawW : rawH)));
    const mipLevels = computeMipLevelCount(outW, outH);
    const bpp = outFmt === FLOAT16_FORMAT ? 8 : 4;
    const bytes = mipLevels > 1 ? Math.ceil((outW * outH * bpp * 4) / 3) : outW * outH * bpp;

    if (outFmt === FLOAT16_FORMAT) gpu.stats.float16Surfaces += 1;
    const dstTex = gpu.device.createTexture({
      size: [outW, outH, 1],
      format: outFmt,
      ...(mipLevels > 1 ? { mipLevelCount: mipLevels } : {}),
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_SRC,
    });
    const dstView = dstTex.createView();
    const mip0View = mipLevels > 1 ? dstTex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : dstView;

    try {
      if (isExternalVf) {
        const ext = gpu.device.importExternalTexture({ source: src });
        gpu.runVideoNormPass(
          { view: mip0View, width: outW, height: outH, format: outFmt },
          ext,
          true,
          rot,
          norm ? norm.colorRemap : null,
          norm ? norm.cst : null,
          isStackedAlpha ? false : (norm ? norm.forceOpaque : true),
          needsUndoBt709Apple(src),
          input.outputLinear,
          packedAlphaMode,
          halfPixelV,
        );
      } else {
        if (!bakeUploadScratch || bakeUploadScratch.width !== w || bakeUploadScratch.height !== h) {
          if (bakeUploadScratch) gpu.destroyResource(bakeUploadScratch.tex);
          bakeUploadScratch = gpu.createUploadTexture(w, h);
        }
        gpu.uploadTexture(bakeUploadScratch, src, { opaque: opaque || isStackedAlpha, premultiplied });
        gpu.runVideoNormPass(
          { view: mip0View, width: outW, height: outH, format: outFmt },
          bakeUploadScratch.view,
          false,
          rot,
          norm ? norm.colorRemap : null,
          norm ? norm.cst : null,
          isStackedAlpha ? false : (norm ? norm.forceOpaque : opaque),
          false,
          input.outputLinear,
          packedAlphaMode,
          halfPixelV,
        );
      }
      if (mipLevels > 1) {
        gpu.generateMipmaps(dstTex, outW, outH, outFmt, mipLevels, mip0View);
      }
      // Submit immediately while `src` (VideoFrame) is still open so the caller can close it right away
      // and return hardware DPB surfaces to the OS decoder pool.
      gpu.flushEncoder();
    } catch (err) {
      gpu.destroyResource(dstTex);
      throw err;
    }

    const ledger = gpu.textureLedger.register({
      bytes,
      pinned: true,
      evict: () => deleteVideoFrameCacheKey(input.key),
    });
    const created: CachedVideoFrameEntry = {
      key: input.key,
      url: input.url,
      tex: dstTex,
      view: dstView,
      width: outW,
      height: outH,
      mipLevelCount: mipLevels,
      format: outFmt,
      bytes,
      ledger,
      pinCount: 0,
      lastUsedSeq: gpu.textureLedger.nextAccessSeq(),
    };
    videoFrameCache.set(input.key, created);
    const handle = pinVideoCacheEntry(created);
    if (input.retainFrames !== undefined && input.retainFrames > 0) {
      ledger.touch(input.retainFrames);
    }
    evictVideoFrameCacheCountOverflow();
    gpu.textureLedger.enforceBudget(ledger);
    return handle;
  }

  function releaseCachedVideoFramesForUrl(url: string): void {
    for (const [k, entry] of [...videoFrameCache]) {
      if (entry.url !== url || entry.pinCount > 0) continue;
      deleteVideoFrameCacheKey(k);
    }
  }

  function clearVideoFrameCache(): void {
    for (const [k, entry] of [...videoFrameCache]) {
      if (entry.pinCount > 0) continue;
      deleteVideoFrameCacheKey(k);
    }
  }

  function lookupCachedVideoSurface(
    cacheKey: string | null | undefined,
    node: VideoNode,
    outputLinear: boolean,
  ): CompositorSurface | null {
    if (!cacheKey) return null;
    const entry = videoFrameCache.get(cacheKey);
    if (!entry) return null;
    const expectedFmt: OffscreenSurfaceFormat = outputLinear ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    if (entry.format !== expectedFmt) return null;
    entry.lastUsedSeq = gpu.textureLedger.nextAccessSeq();
    entry.ledger.touch();
    return {
      tex: entry.tex,
      view: entry.view,
      width: entry.width,
      height: entry.height,
      mipLevelCount: entry.mipLevelCount,
      region: node.reference,
      format: entry.format,
      pooled: false,
    };
  }

  function materializeExternalSurface(surf: CompositorSurface, mipmapped = false): CompositorSurface {
    if (!surf || !surf.externalSource) return surf;
    const out = gpu.acquireSurface(surf.width, surf.height, surf.region, OFFSCREEN_FORMAT, mipmapped);
    const mip0View = out.renderView ?? out.view!;
    const rotDeg = surf.uvRot === 1 ? 90 : surf.uvRot === 2 ? 180 : surf.uvRot === 3 ? 270 : 0;
    const ext = gpu.device.importExternalTexture({ source: surf.externalSource });
    gpu.runVideoNormPass(
      { view: mip0View, width: out.width, height: out.height, format: out.format ?? OFFSCREEN_FORMAT },
      ext,
      true,
      rotDeg,
      null,
      null,
      true,
      needsUndoBt709Apple(surf.externalSource),
    );
    if ((out.mipLevelCount ?? 1) > 1 && out.tex) {
      gpu.generateMipmaps(out.tex as GpuTexture, out.width, out.height, out.format ?? OFFSCREEN_FORMAT, out.mipLevelCount!, mip0View);
    }
    return out;
  }

  function materializeVideoSample(
    videoEntry: RuntimeVideoEntry,
    node: VideoNode,
    src: VideoSourceLike | null,
    origin: "coded" | "normalized",
    activeInterp: RuntimeVideoEntry["interpretation"] | undefined,
    packedAlpha: RuntimeVideoEntry["packedAlpha"],
    forceTexture = false,
    useSecondarySlot = false,
    outputLinear = false,
    mipmapped = false,
  ): CompositorSurface | null {
    if (!src) return null;
    const isCoded = origin === "coded";
    const { w, h } = getVideoSourceDims(src, isCoded);
    if (w <= 0 || h <= 0) return null;

    const isStackedAlpha = packedAlpha === "vertical-stack" && h >= 2;
    const packedAlphaMode: 0 | 1 | 2 = !isStackedAlpha
      ? 0
      : (activeInterp?.picture?.alphaMode === "premultiplied" ? 2 : 1);
    const logicalH = isStackedAlpha ? Math.floor(h / 2) : h;
    const halfPixelV = isStackedAlpha ? 0.5 / h : 0;

    const opaque = !isStackedAlpha && (activeInterp?.picture?.alphaMode === "opaque" || isOpaqueVideoSource(src));
    const premultiplied = !isStackedAlpha && activeInterp?.picture?.alphaMode === "premultiplied" && isCoded;
    const norm = videoNormalizationPlan(videoEntry, src);
    const isExternalVf = !gpu.brokenCopyExternalImage
      && typeof VideoFrame === "function"
      && src instanceof VideoFrame
      && (opaque || isStackedAlpha);
    const outFmt: OffscreenSurfaceFormat = outputLinear ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;

    if (isExternalVf) {
      if (!forceTexture && !outputLinear && !isStackedAlpha) {
        if (norm === null) {
          return { tex: null, view: null, externalSource: src, uvRot: 0, width: w, height: h, region: node.reference, pooled: false };
        }
        if (!norm.nonSquareSar && norm.colorRemap === null && norm.cst === null) {
          const uvRot = norm.rot === 90 ? 1 : norm.rot === 180 ? 2 : norm.rot === 270 ? 3 : 0;
          const dw = (uvRot === 1 || uvRot === 3) ? h : w;
          const dh = (uvRot === 1 || uvRot === 3) ? w : h;
          return { tex: null, view: null, externalSource: src, uvRot, width: dw, height: dh, region: node.reference, pooled: false };
        }
      }
      const rot = norm ? norm.rot : 0;
      const sarRatio = norm && norm.nonSquareSar && norm.sar ? (norm.sar.numerator / norm.sar.denominator) : 1;
      const rawW = w * sarRatio;
      const rawH = logicalH;
      const rotated = rot === 90 || rot === 270;
      const outW = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawH : rawW)));
      const outH = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawW : rawH)));
      const out = gpu.acquireSurface(outW, outH, node.reference, outFmt, mipmapped);
      const ext = gpu.device.importExternalTexture({ source: src });
      gpu.runVideoNormPass(
        { view: (out.renderView ?? out.view)!, width: out.width, height: out.height, format: outFmt },
        ext,
        true,
        rot,
        norm ? norm.colorRemap : null,
        norm ? norm.cst : null,
        isStackedAlpha ? false : (norm ? norm.forceOpaque : true),
        needsUndoBt709Apple(src),
        outputLinear,
        packedAlphaMode,
        halfPixelV,
      );
      if ((out.mipLevelCount ?? 1) > 1 && out.tex) {
        gpu.generateMipmaps(out.tex, out.width, out.height, outFmt, out.mipLevelCount!, out.renderView ?? undefined);
      }
      return out;
    }

    const slotMap = useSecondarySlot ? videoSecondaryTextures : videoTextures;
    let entry = slotMap.get(node.sourceId);
    if (!entry || entry.width !== w || entry.height !== h) {
      if (entry) gpu.destroyResource(entry.tex);
      entry = gpu.createUploadTexture(w, h);
      slotMap.set(node.sourceId, entry);
    }
    gpu.uploadTexture(entry, src, { opaque: opaque || isStackedAlpha, premultiplied });
    if (norm === null && !outputLinear && !isStackedAlpha) {
      return { tex: entry.tex, view: entry.view, width: w, height: h, region: node.reference, pooled: false };
    }
    const rot = norm ? norm.rot : 0;
    const sarRatio = norm && norm.nonSquareSar && norm.sar ? (norm.sar.numerator / norm.sar.denominator) : 1;
    const rawW = w * sarRatio;
    const rawH = logicalH;
    const rotated = rot === 90 || rot === 270;
    const outW = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawH : rawW)));
    const outH = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawW : rawH)));
    const out = gpu.acquireSurface(outW, outH, node.reference, outFmt, mipmapped);
    gpu.runVideoNormPass(
      { view: (out.renderView ?? out.view)!, width: out.width, height: out.height, format: outFmt },
      entry.view,
      false,
      rot,
      norm ? norm.colorRemap : null,
      norm ? norm.cst : null,
      isStackedAlpha ? false : (norm ? norm.forceOpaque : opaque),
      false,
      outputLinear,
      packedAlphaMode,
      halfPixelV,
    );
    if ((out.mipLevelCount ?? 1) > 1 && out.tex) {
      gpu.generateMipmaps(out.tex, out.width, out.height, outFmt, out.mipLevelCount!, out.renderView ?? undefined);
    }
    return out;
  }

  function getVideoSurface(
    _nodeId: string,
    node: VideoNode,
    f: number,
    targetFormat: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    outputLinear = false,
    mipmapped = false,
  ): CompositorSurface | null {
    const videoEntry = host.getVideosById().get(node.sourceId);
    if (!videoEntry) return null;
    const expectedVideoFrame = videoEntry.frames?.[f] != null;
    let src: VideoSourceLike | null;
    let secondarySrc: VideoSourceLike | null = null;
    let gpuCacheKey: string | null = null;
    let secondaryGpuCacheKey: string | null = null;
    let blendAlpha = 0;
    let origin: "coded" | "normalized" = videoEntry.currentFrameOrigin;
    let activeInterp = videoEntry.activeInterpretation ?? videoEntry.interpretation;
    let packedAlpha = videoEntry.activePackedAlpha ?? videoEntry.packedAlpha;
    if (videoEntry.frameSources) {
      const hit = videoEntry.frameSources.get(f);
      if (!hit) {
        if (expectedVideoFrame) gpu.currentFrameProvisional = true;
        return null;
      }
      src = hit.source;
      secondarySrc = hit.secondarySource ?? null;
      gpuCacheKey = hit.gpuCacheKey ?? null;
      secondaryGpuCacheKey = hit.secondaryGpuCacheKey ?? null;
      blendAlpha = hit.blendAlpha ?? 0;
      origin = hit.origin;
      activeInterp = hit.interpretation ?? activeInterp;
      packedAlpha = hit.packedAlpha ?? packedAlpha;
    } else {
      src = videoEntry.currentFrameSource;
      secondarySrc = videoEntry.currentSecondarySource ?? null;
      gpuCacheKey = videoEntry.currentGpuCacheKey ?? null;
      secondaryGpuCacheKey = videoEntry.currentSecondaryGpuCacheKey ?? null;
      blendAlpha = videoEntry.currentBlendAlpha ?? 0;
    }
    if (!src && !gpuCacheKey) {
      if (expectedVideoFrame) gpu.currentFrameProvisional = true;
      return null;
    }
    const hasSecondary = Boolean(secondarySrc || secondaryGpuCacheKey);
    if (!hasSecondary || !(blendAlpha > 1e-4 && blendAlpha < 1 - 1e-4)) {
      const surf = lookupCachedVideoSurface(gpuCacheKey, node, outputLinear)
        ?? materializeVideoSample(videoEntry, node, src, origin, activeInterp, packedAlpha, false, false, outputLinear, mipmapped);
      if (!surf && expectedVideoFrame) gpu.currentFrameProvisional = true;
      return surf;
    }
    const surfA = lookupCachedVideoSurface(gpuCacheKey, node, outputLinear)
      ?? materializeVideoSample(videoEntry, node, src, origin, activeInterp, packedAlpha, true, false, outputLinear, false);
    const surfB = lookupCachedVideoSurface(secondaryGpuCacheKey, node, outputLinear)
      ?? materializeVideoSample(videoEntry, node, secondarySrc, origin, activeInterp, packedAlpha, true, true, outputLinear, false);
    if (!surfA && !surfB) {
      if (expectedVideoFrame) gpu.currentFrameProvisional = true;
      return null;
    }
    if (!surfA) return surfB;
    if (!surfB) return surfA;
    const fmt: OffscreenSurfaceFormat = outputLinear ? FLOAT16_FORMAT : targetFormat;
    const out = gpu.acquireSurface(surfA.width, surfA.height, node.reference, fmt, mipmapped);
    try {
      gpu.dissolveU[0] = blendAlpha;
      gpu.dissolveU[1] = 0;
      gpu.dissolveU[2] = 0;
      gpu.dissolveU[3] = 0;
      const uBinding = gpu.writeUniformFloats(gpu.dissolveU);
      const bg = gpu.device.createBindGroup({
        layout: gpu.bglU1Tex2Samp,
        entries: [
          { binding: 0, resource: uBinding },
          { binding: 1, resource: gpu.linearSampler },
          { binding: 2, resource: surfA.view! },
          { binding: 3, resource: surfB.view! },
        ],
      });
      const enc = gpu.ensureEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: (out.renderView ?? out.view)!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
      pass.setViewport(0, 0, out.width, out.height, 0, 1);
      pass.setPipeline(gpu.getFullPipeline("dissolve", fmt));
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      if ((out.mipLevelCount ?? 1) > 1 && out.tex) {
        gpu.generateMipmaps(out.tex, out.width, out.height, fmt, out.mipLevelCount!, out.renderView ?? undefined);
      }
      return out;
    } catch (err) {
      gpu.releaseSurface(out);
      throw err;
    } finally {
      gpu.releaseSurface(surfA);
      gpu.releaseSurface(surfB);
    }
  }

  function disposeCanvasInputEntry(entry: CanvasInputEntry | undefined): void {
    if (!entry) return;
    if (entry.mode === "webgpu") {
      try { entry.ctx.unconfigure(); } catch {}
    } else if (entry.staging) {
      try { entry.staging.destroy(); } catch {}
      entry.staging = null;
      entry.stagingBytes = 0;
    }
  }

  function pruneCanvasInputsForOwner(ownerNodeId: string): void {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (entry.ownerNodeId === ownerNodeId) {
        disposeCanvasInputEntry(entry);
        canvasInputCanvases.delete(k);
      }
    }
  }

  async function surfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    signal: AbortSignal | undefined,
    encodeSrgb = false,
  ): Promise<OffscreenCanvas> {
    gpu.assertAlive("surfaceToInputCanvas-enter");
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);
    if (!gpu.brokenCanvasSwapchain) {
      let entry = canvasInputCanvases.get(key);
      if (!entry || entry.mode !== "webgpu") {
        if (entry) disposeCanvasInputEntry(entry);
        const c = new OffscreenCanvas(width, height);
        const wgpuCtx = getWebGpuContext(c);
        if (wgpuCtx) {
          wgpuCtx.configure({
            device: gpu.device,
            format: gpu.presentationFormat,
            alphaMode: "premultiplied",
            usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
          });
          entry = { mode: "webgpu", ownerNodeId, canvas: c, ctx: wgpuCtx, width, height };
          canvasInputCanvases.set(key, entry);
        }
      }
      if (entry && entry.mode === "webgpu") {
        entry.ownerNodeId = ownerNodeId;
        if (entry.width !== width || entry.height !== height) {
          entry.canvas.width = width;
          entry.canvas.height = height;
          entry.width = width;
          entry.height = height;
        }
        const dstTex = entry.ctx.getCurrentTexture();
        const dstTarget: RenderTarget = { tex: dstTex, view: dstTex.createView(), format: gpu.presentationFormat, isScreen: false };
        const r = surface.region || { x: 0, y: 0, width, height };
        if (encodeSrgb && !surface.externalSource) {
          gpu.runPackPass(dstTarget.view, gpu.presentationFormat, width, height, surfView(surface)!, [0, 0, 0, 0], 2, true);
        } else {
          gpu.clearTarget(dstTarget, [0, 0, 0, 0]);
          if (surface.externalSource) {
            gpu.drawQuad(dstTarget, r, width, height, null, r, mat4Identity(), 1, null, 0, "none", null, surface.uvRot || 0, surface.externalSource);
          } else {
            gpu.drawQuad(dstTarget, r, width, height, surfView(surface), r, mat4Identity(), 1, null, 0, "none");
          }
        }
        gpu.flushEncoder();
        return entry.canvas;
      }
    }

    // Software / brokenCanvasSwapchain fallback
    gpu.stats.canvasInputCpuReadbacks += 1;
    let owned: CompositorSurface | null = null;
    const srcSurf = surface.externalSource ? (owned = materializeExternalSurface(surface)) : surface;
    const unpacked = gpu.acquireSurface(width, height, srcSurf.region, OFFSCREEN_FORMAT);
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const byteLength = bytesPerRow * height;
    let existing = canvasInputCanvases.get(key);
    let entry: Extract<CanvasInputEntry, { readonly mode: "2d" }>;
    if (!existing || existing.mode !== "2d") {
      if (existing) disposeCanvasInputEntry(existing);
      const c = new OffscreenCanvas(width, height);
      entry = { mode: "2d", ownerNodeId, canvas: c, ctx: c.getContext("2d", { willReadFrequently: true })!, staging: null, stagingBytes: 0, imageData: null, width: 0, height: 0 };
      canvasInputCanvases.set(key, entry);
    } else {
      entry = existing;
    }
    entry.ownerNodeId = ownerNodeId;
    if (!entry.staging || entry.stagingBytes < byteLength || entry.staging.mapState !== "unmapped") {
      if (entry.staging) { try { entry.staging.destroy(); } catch {} }
      entry.staging = gpu.device.createBuffer({
        size: byteLength,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
      });
      entry.stagingBytes = byteLength;
    }
    const staging = entry.staging;
    let isMapped = false;
    let mapP: Promise<void> | null = null;
    try {
      gpu.runPackPass(unpacked.view!, OFFSCREEN_FORMAT, width, height, surfView(srcSurf)!, [0, 0, 0, 0], 1, encodeSrgb);
      const enc = gpu.ensureEncoder();
      enc.copyTextureToBuffer(
        { texture: unpacked.tex as import("../webgpu-types.js").GpuTexture },
        { buffer: staging, bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
      gpu.flushEncoder();
      mapP = staging.mapAsync(GPU_MAP_MODE.READ, 0, byteLength);
      mapP.catch(() => {});
      await host.waitForFrame(mapP, signal);
      isMapped = true;
      gpu.assertAlive("surfaceToInputCanvas-readback");
      const mapped = new Uint8Array(staging.getMappedRange(0, byteLength));
      if (entry.width !== width || entry.height !== height || !entry.imageData) {
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.width = width;
        entry.height = height;
        entry.imageData = entry.ctx.createImageData(width, height);
      }
      const pixels = entry.imageData.data;
      const tightRow = width * 4;
      if (bytesPerRow === tightRow) {
        pixels.set(mapped.subarray(0, tightRow * height));
      } else {
        for (let y = 0; y < height; y++) {
          pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + tightRow), y * tightRow);
        }
      }
      entry.ctx.putImageData(entry.imageData, 0, 0);
      return entry.canvas;
    } finally {
      if (isMapped) {
        try { staging.unmap(); } catch {}
      } else if (mapP) {
        void mapP.then(() => { try { staging.unmap(); } catch {} }, () => {});
      }
      gpu.releaseSurface(unpacked);
      if (owned) gpu.releaseSurface(owned);
    }
  }

  return {
    videoNormalizationPlan,
    getImageSurface,
    materializeExternalSurface,
    acquireCachedVideoFrame,
    bakeVideoFrameToCache,
    releaseCachedVideoFramesForUrl,
    clearVideoFrameCache,
    getVideoSurface,
    surfaceToInputCanvas,
    invalidateNode(nodeId: string): void {
      pruneCanvasInputsForOwner(nodeId);
      const key = nodeImageKeys.get(nodeId);
      if (key !== undefined) {
        nodeImageKeys.delete(nodeId);
        let stillReferenced = false;
        for (const k of nodeImageKeys.values()) {
          if (k === key) { stillReferenced = true; break; }
        }
        if (!stillReferenced) deleteImageTextureKey(key);
      }
    },
    invalidateAllCanvasInputs(): void {
      for (const entry of canvasInputCanvases.values()) disposeCanvasInputEntry(entry);
      canvasInputCanvases.clear();
    },
    clearCachedTextures(): void {
      for (const key of [...imageTextures.keys()]) deleteImageTextureKey(key);
      for (const entry of videoTextures.values()) gpu.destroyResource(entry.tex);
      for (const entry of videoSecondaryTextures.values()) gpu.destroyResource(entry.tex);
      nodeImageKeys.clear();
      videoTextures.clear();
      videoSecondaryTextures.clear();
      clearVideoFrameCache();
      for (const entry of canvasInputCanvases.values()) disposeCanvasInputEntry(entry);
      canvasInputCanvases.clear();
    },
    pruneLive(liveNodeIds: ReadonlySet<string>, liveSourceIds: ReadonlySet<string>): void {
      for (const [k, entry] of [...canvasInputCanvases]) {
        if (!liveNodeIds.has(entry.ownerNodeId)) {
          disposeCanvasInputEntry(entry);
          canvasInputCanvases.delete(k);
        }
      }
      const liveKeys = new Set<string>();
      for (const [nid, key] of [...nodeImageKeys]) {
        if (!liveNodeIds.has(nid)) {
          nodeImageKeys.delete(nid);
        } else {
          liveKeys.add(key);
        }
      }
      for (const key of [...imageTextures.keys()]) {
        if (!liveKeys.has(key)) deleteImageTextureKey(key);
      }
      for (const [id, entry] of [...videoTextures]) {
        if (!liveSourceIds.has(id)) {
          gpu.destroyResource(entry.tex);
          videoTextures.delete(id);
        }
      }
      for (const [id, entry] of [...videoSecondaryTextures]) {
        if (!liveSourceIds.has(id)) {
          gpu.destroyResource(entry.tex);
          videoSecondaryTextures.delete(id);
        }
      }
    },
    dispose(): void {
      for (const entry of imageTextures.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      for (const entry of videoTextures.values()) { try { entry.tex.destroy(); } catch {} }
      for (const entry of videoSecondaryTextures.values()) { try { entry.tex.destroy(); } catch {} }
      for (const entry of videoFrameCache.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      if (bakeUploadScratch) { try { bakeUploadScratch.tex.destroy(); } catch {} bakeUploadScratch = null; }
      imageTextures.clear();
      nodeImageKeys.clear();
      videoTextures.clear();
      videoSecondaryTextures.clear();
      videoFrameCache.clear();
      for (const entry of canvasInputCanvases.values()) disposeCanvasInputEntry(entry);
      canvasInputCanvases.clear();
    },
  };
}
