import {
  PICTURE_COLOR_PRIMARIES,
  PICTURE_CST_TRANSFER_ID,
  picturePrimariesToBt709ColumnMajor,
  type PictureInterpretation,
} from "@hypit/media";
import type { PictureCompositorNode } from "../../gpu-compositor.js";
import { mat4Identity } from "../../space-math.js";
import { activeDiscreteFrameForInstant, type SampleInstant } from "../../temporal-footprint.js";
import { isFrameInUsage } from "../../time-map.js";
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
import type { OpticalFlowEngine } from "./optical-flow.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  lookupVideoFrameSlot,
  type BakeVideoFrameInput,
  type CachedVideoFrameHandle,
  type CompositorHostDeps,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
  type PlanarYuvFrame,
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
  videoNormalizationPlan(
    origin: "coded" | "normalized",
    interp: RuntimeVideoEntry["interpretation"] | undefined,
    src: VideoSourceLike,
  ): VideoNormalizationPlan | null;
  getImageSurface(nodeId: string, node: ImageNode, outputLinear?: boolean): CompositorSurface | null;
  materializeExternalSurface(surf: CompositorSurface, mipmapped?: boolean): CompositorSurface;
  acquireCachedVideoFrame(key: string): CachedVideoFrameHandle | null;
  bakeVideoFrameToCache(input: BakeVideoFrameInput): CachedVideoFrameHandle | null;
  releaseCachedVideoFramesForUrl(url: string): void;
  clearVideoFrameCache(): void;
  getVideoSurface(
    nodeId: string,
    node: VideoNode,
    instant: SampleInstant,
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

type TrackedUploadEntry = UploadTextureEntry & {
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

export function createMediaSurfaces(gpu: GpuContext, host: CompositorHostDeps, opticalFlow: OpticalFlowEngine): MediaSurfaces {
  // Key static image GPU textures by content (`url|cst|format|wxh`) rather than `nodeId` so
  // multiple clips/nodes sharing one high-res image share a single GPU texture; byte caps are
  // enforced uniformly across all pools via `gpu.textureLedger`.
  const imageTextures = new Map<string, CachedImageTextureEntry>();
  const nodeImageKeys = new Map<string, string>();
  const videoTextures = new Map<string, TrackedUploadEntry>();
  const videoSecondaryTextures = new Map<string, TrackedUploadEntry>();
  const videoFrameCache = new Map<string, CachedVideoFrameEntry>();
  let bakeUploadScratch: TrackedUploadEntry | null = null;
  const cstGamutFloatCache = new Map<string, Float32Array>();
  const videoColorRemapCache = new Map<string, VideoColorRemap>();
  const canvasInputCanvases = new Map<string, CanvasInputEntry>();

  function deleteVideoUploadEntry(slotMap: Map<string, TrackedUploadEntry>, sourceId: string): void {
    const entry = slotMap.get(sourceId);
    if (!entry) return;
    slotMap.delete(sourceId);
    entry.ledger.remove();
    gpu.destroyResource(entry.tex);
  }

  function deleteBakeUploadScratch(): void {
    if (!bakeUploadScratch) return;
    const old = bakeUploadScratch;
    bakeUploadScratch = null;
    old.ledger.remove();
    gpu.destroyResource(old.tex);
  }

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
    const imgW = loaded === null ? 0 : loaded.kind === "rgba16" ? loaded.image16.width : loaded.bitmap.width;
    const imgH = loaded === null ? 0 : loaded.kind === "rgba16" ? loaded.image16.height : loaded.bitmap.height;
    if (!loaded || imgW === 0 || imgH === 0) {
      gpu.currentFrameProvisional = true;
      return null;
    }
    const pic = node.picture ?? null;
    const cst = pictureCstPlan(pic);
    const premultiplied = pic?.alphaMode === "premultiplied";
    const opaque = pic?.alphaMode === "opaque";
    const key = loaded.url
      + "|" + loaded.kind
      + "|" + (pic ? (pic.colorPrimaries + ":" + pic.colorTransfer + ":" + pic.alphaMode) : "")
      + (outputLinear ? "|lin" : "|srgb")
      + "|" + imgW + "x" + imgH;
    let entry = imageTextures.get(key);
    if (entry) {
      entry.ledger.touch();
      gpu.textureLedger.pinForFrame(entry.ledger);
      nodeImageKeys.set(nodeId, key);
    } else {
      const mipLevels = computeMipLevelCount(imgW, imgH);
      const dstFmt: OffscreenSurfaceFormat = outputLinear ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
      const bpp = dstFmt === FLOAT16_FORMAT ? 8 : 4;
      const texBytes = mipLevels > 1 ? Math.ceil((imgW * imgH * bpp * 4) / 3) : imgW * imgH * bpp;
      let built: UploadTextureEntry & { readonly format: OffscreenSurfaceFormat };
      if (loaded.kind === "rgba16") {
        if (dstFmt === FLOAT16_FORMAT) gpu.stats.float16Surfaces += 1;
        const dstTex = gpu.device.createTexture({
          size: [imgW, imgH, 1],
          format: dstFmt,
          ...(mipLevels > 1 ? { mipLevelCount: mipLevels } : {}),
          usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_SRC,
        });
        const dstView = dstTex.createView();
        const dstRenderView = mipLevels > 1 ? dstTex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : dstView;
        gpu.runImageNorm16Pass(
          { view: dstRenderView, width: imgW, height: imgH, format: dstFmt },
          loaded.image16,
          cst,
          opaque,
          outputLinear,
        );
        if (mipLevels > 1) {
          gpu.generateMipmaps(dstTex, imgW, imgH, dstFmt, mipLevels, dstRenderView);
          gpu.flushEncoder();
        }
        built = {
          tex: dstTex,
          view: dstView,
          key,
          width: imgW,
          height: imgH,
          mipLevelCount: mipLevels,
          format: dstFmt,
        };
      } else if (cst !== null || outputLinear) {
        const bitmap = loaded.bitmap;
        const raw = gpu.createUploadTexture(imgW, imgH);
        gpu.uploadTexture(raw, bitmap, { opaque, premultiplied });
        const dstTex = gpu.device.createTexture({
          size: [imgW, imgH, 1],
          format: dstFmt,
          ...(mipLevels > 1 ? { mipLevelCount: mipLevels } : {}),
          usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_SRC,
        });
        const dstView = dstTex.createView();
        const dstRenderView = mipLevels > 1 ? dstTex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : dstView;
        gpu.runVideoNormPass(
          { view: dstRenderView, width: imgW, height: imgH, format: dstFmt },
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
          gpu.generateMipmaps(dstTex, imgW, imgH, dstFmt, mipLevels, dstRenderView);
        }
        gpu.flushEncoder();
        gpu.destroyResource(raw.tex);
        built = {
          tex: dstTex,
          view: dstView,
          key,
          width: imgW,
          height: imgH,
          mipLevelCount: mipLevels,
          format: dstFmt,
        };
      } else {
        const bitmap = loaded.bitmap;
        const created = gpu.createUploadTexture(imgW, imgH, mipLevels);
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
      gpu.textureLedger.pinForFrame(ledger);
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
      immutable: true,
      contentToken: "img:" + key,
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

  function yuvColorMatrixFor(picture: PictureInterpretation | undefined): "bt601" | "bt709" | "bt2020nc" {
    if (picture?.colorMatrix === "bt601") return "bt601";
    if (picture?.colorMatrix === "bt2020nc") return "bt2020nc";
    return "bt709";
  }

  function videoNormalizationPlanFor(
    origin: "coded" | "normalized",
    interp: RuntimeVideoEntry["interpretation"] | undefined,
    src: VideoSourceLike | null,
  ): VideoNormalizationPlan | null {
    if (origin !== "coded" || !interp) return null;
    const rot = interp.rotationDegrees || 0;
    const sar = interp.sampleAspectRatio;
    const nonSquareSar = Boolean(sar && sar.numerator > 0 && sar.denominator > 0 && sar.numerator !== sar.denominator);
    const srcColorSpace = src ? (src as { readonly colorSpace?: { readonly matrix?: string | null } }).colorSpace : undefined;
    const colorRemap = src ? computeVideoColorRemap(srcColorSpace, interp.picture) : null;
    const cst = pictureCstPlan(interp.picture);
    const forceOpaque = interp.picture?.alphaMode === "opaque";
    if (rot === 0 && !nonSquareSar && colorRemap === null && cst === null) return null;
    return { rot, sar, nonSquareSar, colorRemap, cst, forceOpaque };
  }

  function videoNormalizationPlan(
    origin: "coded" | "normalized",
    interp: RuntimeVideoEntry["interpretation"] | undefined,
    src: VideoSourceLike,
  ): VideoNormalizationPlan | null {
    return videoNormalizationPlanFor(origin, interp, src);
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
    const planarYuv = input.planarYuv ?? null;
    const isCoded = input.origin === "coded";
    const { w, h } = planarYuv !== null
      ? { w: planarYuv.width, h: planarYuv.height }
      : (src !== null ? getVideoSourceDims(src, isCoded) : { w: 0, h: 0 });
    if (w <= 0 || h <= 0) return null;

    const isStackedAlpha = input.packedAlpha === "vertical-stack" && h >= 2;
    const packedAlphaMode: 0 | 1 | 2 = !isStackedAlpha
      ? 0
      : (input.interpretation?.picture?.alphaMode === "premultiplied" ? 2 : 1);
    const logicalH = isStackedAlpha ? Math.floor(h / 2) : h;
    const halfPixelV = isStackedAlpha ? 0.5 / h : 0;

    const opaque = !isStackedAlpha && (input.interpretation?.picture?.alphaMode === "opaque" || (src !== null && isOpaqueVideoSource(src)));
    const premultiplied = !isStackedAlpha && input.interpretation?.picture?.alphaMode === "premultiplied" && isCoded;
    const norm = videoNormalizationPlanFor(input.origin, input.interpretation, src);
    const isExternalVf = planarYuv === null
      && src !== null
      && !gpu.brokenCopyExternalImage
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
      if (planarYuv !== null) {
        const yuvMatrix = yuvColorMatrixFor(input.interpretation?.picture);
        const yuvFullRange = input.interpretation?.picture?.colorRange === "full";
        gpu.runVideoNormYuvPass(
          { view: mip0View, width: outW, height: outH, format: outFmt },
          planarYuv,
          rot,
          yuvMatrix,
          yuvFullRange,
          norm ? norm.cst : pictureCstPlan(input.interpretation?.picture),
          isStackedAlpha ? false : (norm ? norm.forceOpaque : true),
          input.outputLinear,
          packedAlphaMode,
          halfPixelV,
        );
      } else if (isExternalVf) {
        const ext = gpu.device.importExternalTexture({ source: src! });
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
      } else if (src !== null) {
        if (!bakeUploadScratch || bakeUploadScratch.width !== w || bakeUploadScratch.height !== h) {
          deleteBakeUploadScratch();
          const uploaded = gpu.createUploadTexture(w, h);
          const scratchLedger = gpu.textureLedger.register({
            bytes: w * h * 4,
            evict: () => deleteBakeUploadScratch(),
          });
          bakeUploadScratch = { ...uploaded, ledger: scratchLedger };
          gpu.textureLedger.enforceBudget(scratchLedger);
        } else {
          bakeUploadScratch.ledger.touch();
        }
        gpu.textureLedger.pinForFrame(bakeUploadScratch.ledger);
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
      } else {
        gpu.destroyResource(dstTex);
        return null;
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
    gpu.textureLedger.pinForFrame(entry.ledger);
    return {
      tex: entry.tex,
      view: entry.view,
      width: entry.width,
      height: entry.height,
      mipLevelCount: entry.mipLevelCount,
      region: node.reference,
      format: entry.format,
      pooled: false,
      immutable: true,
      contentToken: "vc:" + entry.key,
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
    out.contentToken = surf.contentToken;
    return out;
  }

  function materializeVideoSample(
    videoEntry: RuntimeVideoEntry,
    node: VideoNode,
    src: VideoSourceLike | null,
    planarYuv: PlanarYuvFrame | null | undefined,
    origin: "coded" | "normalized",
    activeInterp: RuntimeVideoEntry["interpretation"] | undefined,
    packedAlpha: RuntimeVideoEntry["packedAlpha"],
    forceTexture = false,
    useSecondarySlot = false,
    outputLinear = false,
    mipmapped = false,
  ): CompositorSurface | null {
    const yuv = planarYuv ?? null;
    if (!src && !yuv) return null;
    const isCoded = origin === "coded";
    const { w, h } = yuv !== null
      ? { w: yuv.width, h: yuv.height }
      : getVideoSourceDims(src!, isCoded);
    if (w <= 0 || h <= 0) return null;

    const isStackedAlpha = packedAlpha === "vertical-stack" && h >= 2;
    const packedAlphaMode: 0 | 1 | 2 = !isStackedAlpha
      ? 0
      : (activeInterp?.picture?.alphaMode === "premultiplied" ? 2 : 1);
    const logicalH = isStackedAlpha ? Math.floor(h / 2) : h;
    const halfPixelV = isStackedAlpha ? 0.5 / h : 0;

    const opaque = !isStackedAlpha && (activeInterp?.picture?.alphaMode === "opaque" || (src !== null && isOpaqueVideoSource(src)));
    const premultiplied = !isStackedAlpha && activeInterp?.picture?.alphaMode === "premultiplied" && isCoded;
    const norm = videoNormalizationPlanFor(origin, activeInterp, src);
    const outFmt: OffscreenSurfaceFormat = outputLinear ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;

    if (yuv !== null) {
      const rot = norm ? norm.rot : 0;
      const sarRatio = norm && norm.nonSquareSar && norm.sar ? (norm.sar.numerator / norm.sar.denominator) : 1;
      const rawW = w * sarRatio;
      const rawH = logicalH;
      const rotated = rot === 90 || rot === 270;
      const outW = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawH : rawW)));
      const outH = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawW : rawH)));
      const out = gpu.acquireSurface(outW, outH, node.reference, outFmt, mipmapped);
      gpu.runVideoNormYuvPass(
        { view: (out.renderView ?? out.view)!, width: out.width, height: out.height, format: outFmt },
        yuv,
        rot,
        yuvColorMatrixFor(activeInterp?.picture),
        activeInterp?.picture?.colorRange === "full",
        norm ? norm.cst : pictureCstPlan(activeInterp?.picture),
        isStackedAlpha ? false : (norm ? norm.forceOpaque : true),
        outputLinear,
        packedAlphaMode,
        halfPixelV,
      );
      if ((out.mipLevelCount ?? 1) > 1 && out.tex) {
        gpu.generateMipmaps(out.tex, out.width, out.height, outFmt, out.mipLevelCount!, out.renderView ?? undefined);
      }
      return out;
    }

    const isExternalVf = !gpu.brokenCopyExternalImage
      && typeof VideoFrame === "function"
      && src instanceof VideoFrame
      && (opaque || isStackedAlpha);

    if (isExternalVf) {
      if (!forceTexture && !outputLinear && !isStackedAlpha) {
        if (norm === null) {
          return { tex: null, view: null, externalSource: src, uvRot: 0, width: w, height: h, region: node.reference, pooled: false, contentToken: "" };
        }
        if (!norm.nonSquareSar && norm.colorRemap === null && norm.cst === null) {
          const uvRot = norm.rot === 90 ? 1 : norm.rot === 180 ? 2 : norm.rot === 270 ? 3 : 0;
          const dw = (uvRot === 1 || uvRot === 3) ? h : w;
          const dh = (uvRot === 1 || uvRot === 3) ? w : h;
          return { tex: null, view: null, externalSource: src, uvRot, width: dw, height: dh, region: node.reference, pooled: false, contentToken: "" };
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
      if (entry) deleteVideoUploadEntry(slotMap, node.sourceId);
      const uploaded = gpu.createUploadTexture(w, h);
      const ledger = gpu.textureLedger.register({
        bytes: w * h * 4,
        evict: () => deleteVideoUploadEntry(slotMap, node.sourceId),
      });
      entry = { ...uploaded, ledger };
      slotMap.set(node.sourceId, entry);
      gpu.textureLedger.enforceBudget(ledger);
    } else {
      entry.ledger.touch();
    }
    gpu.textureLedger.pinForFrame(entry.ledger);
    gpu.uploadTexture(entry, src!, { opaque: opaque || isStackedAlpha, premultiplied });
    if (norm === null && !outputLinear && !isStackedAlpha) {
      return { tex: entry.tex, view: entry.view, width: w, height: h, region: node.reference, pooled: false, contentToken: "" };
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
    instant: SampleInstant,
    targetFormat: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    outputLinear = false,
    mipmapped = false,
  ): CompositorSurface | null {
    const videoEntry = host.getVideosById().get(node.sourceId);
    if (!videoEntry) return null;
    const maxProgFrame = Math.max(0, host.getState().frameCount - 1);
    const expectedVideoFrame = isFrameInUsage(videoEntry.usage, activeDiscreteFrameForInstant(instant, maxProgFrame));
    const hit = lookupVideoFrameSlot(videoEntry, instant, outputLinear);
    if (!hit) {
      if (expectedVideoFrame) gpu.currentFrameProvisional = true;
      return null;
    }
    const src = hit.source;
    const secondarySrc = hit.secondarySource ?? null;
    const planarYuv = hit.planarYuv ?? null;
    const secondaryPlanarYuv = hit.secondaryPlanarYuv ?? null;
    const gpuCacheKey = hit.gpuCacheKey ?? null;
    const secondaryGpuCacheKey = hit.secondaryGpuCacheKey ?? null;
    const blendAlpha = hit.blendAlpha ?? 0;
    const origin = hit.origin;
    const activeInterp = hit.interpretation ?? videoEntry.interpretation;
    const packedAlpha = hit.packedAlpha ?? videoEntry.packedAlpha;
    if (!src && !planarYuv && !gpuCacheKey) {
      if (expectedVideoFrame) gpu.currentFrameProvisional = true;
      return null;
    }
    const hasSecondary = Boolean(secondarySrc || secondaryPlanarYuv || secondaryGpuCacheKey);
    if (!hasSecondary || !(blendAlpha > 1e-4 && blendAlpha < 1 - 1e-4)) {
      const surf = lookupCachedVideoSurface(gpuCacheKey, node, outputLinear)
        ?? materializeVideoSample(videoEntry, node, src, planarYuv, origin, activeInterp, packedAlpha, false, false, outputLinear, mipmapped);
      if (!surf) {
        if (expectedVideoFrame) gpu.currentFrameProvisional = true;
        return null;
      }
      surf.contentToken = hit.contentToken;
      return surf;
    }
    const surfA = lookupCachedVideoSurface(gpuCacheKey, node, outputLinear)
      ?? materializeVideoSample(videoEntry, node, src, planarYuv, origin, activeInterp, packedAlpha, true, false, outputLinear, false);
    const surfB = lookupCachedVideoSurface(secondaryGpuCacheKey, node, outputLinear)
      ?? materializeVideoSample(videoEntry, node, secondarySrc, secondaryPlanarYuv, origin, activeInterp, packedAlpha, true, true, outputLinear, false);
    if (!surfA && !surfB) {
      if (expectedVideoFrame) gpu.currentFrameProvisional = true;
      return null;
    }
    if (!surfA) {
      surfB!.contentToken = hit.secondaryToken ?? hit.contentToken;
      return surfB;
    }
    if (!surfB) {
      surfA.contentToken = hit.primaryToken ?? hit.contentToken;
      return surfA;
    }
    surfA.contentToken = hit.primaryToken ?? hit.contentToken;
    surfB.contentToken = hit.secondaryToken ?? hit.contentToken;
    if (videoEntry.reconstruction === "optical-flow") {
      const pairKeyA = surfA.contentToken || gpuCacheKey;
      const pairKeyB = surfB.contentToken || secondaryGpuCacheKey;
      const flowKey = pairKeyA && pairKeyB ? `pair:${pairKeyA}\0${pairKeyB}` : null;
      try {
        const out = opticalFlow.interpolateFrame({
          cacheKey: flowKey,
          surfA,
          surfB,
          alpha: blendAlpha,
          reference: node.reference,
          outputFormat: targetFormat,
          outputLinear,
          mipmapped,
        });
        out.contentToken = hit.contentToken;
        return out;
      } finally {
        gpu.releaseSurface(surfA);
        gpu.releaseSurface(surfB);
      }
    }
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
      out.contentToken = hit.contentToken;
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
      for (const id of [...videoTextures.keys()]) deleteVideoUploadEntry(videoTextures, id);
      for (const id of [...videoSecondaryTextures.keys()]) deleteVideoUploadEntry(videoSecondaryTextures, id);
      deleteBakeUploadScratch();
      nodeImageKeys.clear();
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
      for (const id of [...videoTextures.keys()]) {
        if (!liveSourceIds.has(id)) {
          deleteVideoUploadEntry(videoTextures, id);
        }
      }
      for (const id of [...videoSecondaryTextures.keys()]) {
        if (!liveSourceIds.has(id)) {
          deleteVideoUploadEntry(videoSecondaryTextures, id);
        }
      }
    },
    dispose(): void {
      for (const entry of imageTextures.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      for (const entry of videoTextures.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      for (const entry of videoSecondaryTextures.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      for (const entry of videoFrameCache.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      if (bakeUploadScratch) { bakeUploadScratch.ledger.remove(); try { bakeUploadScratch.tex.destroy(); } catch {} bakeUploadScratch = null; }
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
