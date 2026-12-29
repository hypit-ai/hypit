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
import { splitTrackUrl } from "../byte-range-loader.js";
import {
  isOpaqueVideoSource,
  surfTarget,
  texTarget,
  type BackendTexture,
  type BackendTextureView,
  type CompositorBackend,
  type PictureCstPlan,
  type VideoColorRemap,
} from "./backend-contract.js";
import { needsUndoBt709Apple } from "../../backend-policy.js";
import { computeMipLevelCount } from "./gpu-ledger.js";
import type { OpticalFlowEngine } from "./optical-flow.js";
import type { ShaderAndGradePasses } from "./passes.js";
import type { CompositorPresentation } from "./presentation.js";
import type { CompositorSessionMetrics } from "./session-metrics.js";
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

type ImageNode = Extract<PictureCompositorNode, { readonly kind: "image" }>;
type VideoNode = Extract<PictureCompositorNode, { readonly kind: "video" }>;

export type MediaSurfaces = {
  videoNormalizationPlan(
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

function getVideoSourceDims(src: VideoSourceLike): { readonly w: number; readonly h: number } {
  const s = src as {
    readonly visibleRect?: { readonly width: number; readonly height: number };
    readonly codedWidth?: number;
    readonly codedHeight?: number;
    readonly displayWidth?: number;
    readonly displayHeight?: number;
    readonly width?: number;
    readonly height?: number;
  };
  const w = s.visibleRect?.width || s.codedWidth || s.displayWidth || s.width || 0;
  const h = s.visibleRect?.height || s.codedHeight || s.displayHeight || s.height || 0;
  return { w, h };
}

type CachedImageTextureEntry = {
  readonly key: string;
  readonly tracked: BackendTexture;
  readonly format: OffscreenSurfaceFormat;
};

type CachedVideoFrameEntry = {
  readonly key: string;
  readonly url: string;
  readonly tracked: BackendTexture;
  readonly format: OffscreenSurfaceFormat;
  pinCount: number;
};

export function createMediaSurfaces(
  gpu: CompositorBackend,
  host: CompositorHostDeps,
  opticalFlow: OpticalFlowEngine,
  passes: ShaderAndGradePasses,
  presentation: CompositorPresentation,
  metrics: CompositorSessionMetrics,
): MediaSurfaces {
  // Key static image GPU textures by content (`url|cst|format|wxh`) rather than `nodeId` so
  // multiple clips/nodes sharing one high-res image share a single GPU texture; byte caps are
  // enforced uniformly across all pools via `gpu.textureLedger`.
  const imageTextures = new Map<string, CachedImageTextureEntry>();
  const nodeImageKeys = new Map<string, string>();
  const videoTextures = new Map<string, BackendTexture>();
  const videoSecondaryTextures = new Map<string, BackendTexture>();
  const videoFrameCache = new Map<string, CachedVideoFrameEntry>();
  let bakeUploadScratch: BackendTexture | null = null;
  const cstGamutFloatCache = new Map<string, Float32Array>();
  const videoColorRemapCache = new Map<string, VideoColorRemap>();

  function deleteVideoUploadEntry(slotMap: Map<string, BackendTexture>, sourceId: string): void {
    const entry = slotMap.get(sourceId);
    if (!entry) return;
    slotMap.delete(sourceId);
    entry.destroy();
  }

  function deleteBakeUploadScratch(): void {
    if (!bakeUploadScratch) return;
    const old = bakeUploadScratch;
    bakeUploadScratch = null;
    old.destroy();
  }

  function deleteImageTextureKey(key: string): void {
    const entry = imageTextures.get(key);
    if (!entry) return;
    imageTextures.delete(key);
    entry.tracked.destroy();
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
      metrics.currentFrameProvisional = true;
      return null;
    }
    const maxDim = gpu.maxTexSize;
    const needsClamp = imgW > maxDim || imgH > maxDim;
    const clampScale = needsClamp ? Math.min(maxDim / imgW, maxDim / imgH) : 1;
    const texW = needsClamp ? Math.max(1, Math.floor(imgW * clampScale)) : imgW;
    const texH = needsClamp ? Math.max(1, Math.floor(imgH * clampScale)) : imgH;
    const pic = node.picture ?? null;
    const cst = pictureCstPlan(pic);
    const premultiplied = pic?.alphaMode === "premultiplied";
    const opaque = pic?.alphaMode === "opaque";
    const key = loaded.url
      + "|" + loaded.kind
      + "|" + (pic ? (pic.colorPrimaries + ":" + pic.colorTransfer + ":" + pic.alphaMode) : "")
      + (outputLinear ? "|lin" : "|srgb")
      + "|" + texW + "x" + texH;
    let entry = imageTextures.get(key);
    if (entry) {
      entry.tracked.ledger.touch();
      gpu.textureLedger.pinForFrame(entry.tracked.ledger);
      nodeImageKeys.set(nodeId, key);
    } else {
      const mipLevels = computeMipLevelCount(texW, texH);
      // Preserve full float16 precision for 16-bit PNGs even when `outputLinear === false` (e.g. raw 16-bit depth/data maps).
      const dstFmt: OffscreenSurfaceFormat = outputLinear || loaded.kind === "rgba16" ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
      let built: BackendTexture;
      if (loaded.kind === "rgba16") {
        let upload16 = loaded.image16;
        if (needsClamp) {
          const src = loaded.image16.data;
          const dst = new Uint16Array(texW * texH * 4);
          for (let y = 0; y < texH; y += 1) {
            const sy = Math.min(imgH - 1, Math.floor((y + 0.5) * imgH / texH));
            for (let x = 0; x < texW; x += 1) {
              const sx = Math.min(imgW - 1, Math.floor((x + 0.5) * imgW / texW));
              const si = (sy * imgW + sx) * 4;
              const di = (y * texW + x) * 4;
              dst[di] = src[si]!;
              dst[di + 1] = src[si + 1]!;
              dst[di + 2] = src[si + 2]!;
              dst[di + 3] = src[si + 3]!;
            }
          }
          upload16 = { width: texW, height: texH, data: dst };
        }
        built = gpu.createPersistentTexture({
          width: texW,
          height: texH,
          format: dstFmt,
          mipLevelCount: mipLevels,
          renderable: true,
          pinned: true,
          evict: () => deleteImageTextureKey(key),
        });
        const builtActualFmt: OffscreenSurfaceFormat = built.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        if (builtActualFmt === FLOAT16_FORMAT) metrics.stats.float16Surfaces += 1;
        try {
          passes.runImageNorm16(
            { target: texTarget(built), width: texW, height: texH, format: builtActualFmt },
            upload16,
            cst,
            opaque,
            outputLinear,
            premultiplied,
          );
          if (mipLevels > 1) {
            gpu.generateMipmaps(built);
            gpu.flush();
          }
        } catch (err) {
          built.destroy();
          throw err;
        }
      } else {
        let uploadSource: CanvasImageSource = loaded.bitmap;
        if (needsClamp) {
          const resized = new OffscreenCanvas(texW, texH);
          const ctx2d = resized.getContext("2d");
          if (ctx2d) {
            ctx2d.imageSmoothingEnabled = true;
            ctx2d.imageSmoothingQuality = "high";
            ctx2d.drawImage(loaded.bitmap, 0, 0, texW, texH);
            uploadSource = resized;
          }
        }
        if (cst !== null || outputLinear || opaque) {
          const raw = gpu.createPersistentTexture({
            width: texW,
            height: texH,
            format: OFFSCREEN_FORMAT,
            pinned: true,
          });
          built = gpu.createPersistentTexture({
            width: texW,
            height: texH,
            format: dstFmt,
            mipLevelCount: mipLevels,
            renderable: true,
            pinned: true,
            evict: () => deleteImageTextureKey(key),
          });
          const builtActualFmt: OffscreenSurfaceFormat = built.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          if (builtActualFmt === FLOAT16_FORMAT) metrics.stats.float16Surfaces += 1;
          try {
            gpu.uploadImage(raw, uploadSource, { opaque, premultiplied });
            passes.runVideoNorm(
              { target: texTarget(built), width: texW, height: texH, format: builtActualFmt },
              { view: raw.view },
              0,
              null,
              cst,
              opaque,
              false,
              outputLinear,
            );
            if (mipLevels > 1) {
              gpu.generateMipmaps(built);
            }
            gpu.flush();
          } catch (err) {
            built.destroy();
            throw err;
          } finally {
            raw.destroy();
          }
        } else {
          built = gpu.createPersistentTexture({
            width: texW,
            height: texH,
            format: OFFSCREEN_FORMAT,
            mipLevelCount: mipLevels,
            renderable: mipLevels > 1,
            pinned: true,
            evict: () => deleteImageTextureKey(key),
          });
          try {
            gpu.uploadImage(built, uploadSource, { opaque, premultiplied });
            if (mipLevels > 1) {
              gpu.generateMipmaps(built);
              gpu.flush();
            }
          } catch (err) {
            built.destroy();
            throw err;
          }
        }
      }
      built.ledger.setPinned(false);
      const actualFmt: OffscreenSurfaceFormat = built.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
      entry = { key, tracked: built, format: actualFmt };
      imageTextures.set(key, entry);
      nodeImageKeys.set(nodeId, key);
      gpu.textureLedger.pinForFrame(entry.tracked.ledger);
      gpu.textureLedger.enforceBudget(entry.tracked.ledger);
    }
    return {
      tex: entry.tracked,
      view: entry.tracked.view,
      width: entry.tracked.width,
      height: entry.tracked.height,
      mipLevelCount: entry.tracked.mipLevelCount ?? 1,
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
    interp: RuntimeVideoEntry["interpretation"] | undefined,
    src: VideoSourceLike | null,
  ): VideoNormalizationPlan | null {
    if (!interp) return null;
    const rot = interp.rotationDegrees || 0;
    const sar = interp.sampleAspectRatio;
    const nonSquareSar = Boolean(sar && sar.numerator > 0 && sar.denominator > 0 && sar.numerator !== sar.denominator);
    const srcColorSpace = src ? (src as { readonly colorSpace?: { readonly matrix?: string | null } }).colorSpace : undefined;
    const colorRemap = src ? computeVideoColorRemap(srcColorSpace, interp.picture) : null;
    const cst = pictureCstPlan(interp.picture);
    const forceOpaque = interp.picture?.alphaMode === "opaque";
    const needsForceOpaquePass = forceOpaque && src !== null && !isOpaqueVideoSource(src);
    if (rot === 0 && !nonSquareSar && colorRemap === null && cst === null && !needsForceOpaquePass) return null;
    return { rot, sar, nonSquareSar, colorRemap, cst, forceOpaque };
  }

  function videoNormalizationPlan(
    interp: RuntimeVideoEntry["interpretation"] | undefined,
    src: VideoSourceLike,
  ): VideoNormalizationPlan | null {
    return videoNormalizationPlanFor(interp, src);
  }

  function deleteVideoFrameCacheKey(key: string): void {
    const victim = videoFrameCache.get(key);
    if (!victim) return;
    videoFrameCache.delete(key);
    victim.tracked.destroy();
  }

  function pinVideoCacheEntry(entry: CachedVideoFrameEntry): CachedVideoFrameHandle {
    entry.pinCount += 1;
    entry.tracked.ledger.setPinned(true);
    entry.tracked.ledger.touch();
    let released = false;
    return {
      key: entry.key,
      release() {
        if (released) return;
        released = true;
        entry.pinCount = Math.max(0, entry.pinCount - 1);
        if (entry.pinCount === 0) {
          entry.tracked.ledger.setPinned(false);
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

  type VideoSampleNormSpec = {
    readonly source: VideoSourceLike | null;
    readonly planarYuv: PlanarYuvFrame | null;
    readonly interpretation: RuntimeVideoEntry["interpretation"] | undefined;
    readonly w: number;
    readonly h: number;
    readonly isStackedAlpha: boolean;
    readonly packedAlphaMode: 0 | 1 | 2;
    readonly halfPixelV: number;
    readonly opaque: boolean;
    readonly premultiplied: boolean;
    readonly norm: VideoNormalizationPlan | null;
    readonly externalVideoFrame: VideoFrame | null;
    readonly outFmt: OffscreenSurfaceFormat;
    readonly rot: number;
    readonly outW: number;
    readonly outH: number;
    readonly outputLinear: boolean;
  };

  function inspectVideoSampleNormalization(input: {
    readonly source: VideoSourceLike | null;
    readonly planarYuv: PlanarYuvFrame | null;
    readonly interpretation: RuntimeVideoEntry["interpretation"] | undefined;
    readonly packedAlpha: RuntimeVideoEntry["packedAlpha"];
    readonly outputLinear: boolean;
  }): VideoSampleNormSpec | null {
    const src = input.source;
    const planarYuv = input.planarYuv;
    if (!src && !planarYuv) return null;
    const { w, h } = planarYuv !== null
      ? { w: planarYuv.width, h: planarYuv.height }
      : getVideoSourceDims(src!);
    if (w <= 0 || h <= 0) return null;

    const isStackedAlpha = input.packedAlpha === "vertical-stack" && h >= 2;
    const packedAlphaMode: 0 | 1 | 2 = !isStackedAlpha
      ? 0
      : (input.interpretation?.picture?.alphaMode === "premultiplied" ? 2 : 1);
    const logicalH = isStackedAlpha ? Math.floor(h / 2) : h;
    // 4:2:0 vertical-stack streams pair 2 luma rows per chroma sample, so inset by 1.0 luma row
    // (half a 4:2:0 chroma texel) to prevent bilinear chroma bleed across the RGB/Alpha midpoint seam.
    const is444Planar = planarYuv?.format === "I444" || planarYuv?.format === "I444P10" || planarYuv?.format === "I444P12";
    const halfPixelV = isStackedAlpha ? ((is444Planar ? 0.5 : 1.0) / h) : 0;

    const opaque = !isStackedAlpha && (input.interpretation?.picture?.alphaMode === "opaque" || (src !== null && isOpaqueVideoSource(src)));
    const premultiplied = !isStackedAlpha && input.interpretation?.picture?.alphaMode === "premultiplied";
    const norm = videoNormalizationPlanFor(input.interpretation, src);
    const externalVideoFrame = planarYuv === null
      && src !== null
      && gpu.supportsZeroCopyExternalVideo
      && typeof VideoFrame === "function"
      && src instanceof VideoFrame
      && (opaque || isStackedAlpha)
      ? src
      : null;
    const outFmt: OffscreenSurfaceFormat = input.outputLinear ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;

    const rot = norm ? norm.rot : 0;
    const sarRatio = norm && norm.nonSquareSar && norm.sar ? (norm.sar.numerator / norm.sar.denominator) : 1;
    const rawW = w * sarRatio;
    const rawH = logicalH;
    const rotated = rot === 90 || rot === 270;
    const outW = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawH : rawW)));
    const outH = Math.max(1, Math.min(gpu.maxTexSize, Math.round(rotated ? rawW : rawH)));

    return {
      source: src,
      planarYuv,
      interpretation: input.interpretation,
      w,
      h,
      isStackedAlpha,
      packedAlphaMode,
      halfPixelV,
      opaque,
      premultiplied,
      norm,
      externalVideoFrame,
      outFmt,
      rot,
      outW,
      outH,
      outputLinear: input.outputLinear,
    };
  }

  function normalizeVideoSampleToTarget(
    spec: VideoSampleNormSpec,
    target: CompositorSurface | BackendTexture,
    uploadView?: BackendTextureView,
    deferFlush = false,
  ): void {
    const isSurf = "pooled" in target;
    const passTarget = {
      target: isSurf ? surfTarget(target) : texTarget(target),
      width: target.width,
      height: target.height,
      format: (target.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT) as OffscreenSurfaceFormat,
    };
    if (spec.planarYuv !== null) {
      passes.runVideoNormYuv(
        passTarget,
        spec.planarYuv,
        spec.rot,
        yuvColorMatrixFor(spec.interpretation?.picture),
        spec.interpretation?.picture?.colorRange === "full",
        spec.norm ? spec.norm.cst : pictureCstPlan(spec.interpretation?.picture),
        spec.isStackedAlpha ? false : (spec.norm ? spec.norm.forceOpaque : true),
        spec.outputLinear,
        spec.packedAlphaMode,
        spec.halfPixelV,
        deferFlush,
      );
    } else if (spec.externalVideoFrame !== null) {
      passes.runVideoNorm(
        passTarget,
        { externalVideo: spec.externalVideoFrame },
        spec.rot,
        spec.norm ? spec.norm.colorRemap : null,
        spec.norm ? spec.norm.cst : null,
        spec.isStackedAlpha ? false : (spec.norm ? spec.norm.forceOpaque : true),
        needsUndoBt709Apple(spec.externalVideoFrame, gpu.kind),
        spec.outputLinear,
        spec.packedAlphaMode,
        spec.halfPixelV,
        true,
      );
    } else {
      passes.runVideoNorm(
        passTarget,
        { view: uploadView! },
        spec.rot,
        spec.norm ? spec.norm.colorRemap : null,
        spec.norm ? spec.norm.cst : null,
        spec.isStackedAlpha ? false : (spec.norm ? spec.norm.forceOpaque : spec.opaque),
        false,
        spec.outputLinear,
        spec.packedAlphaMode,
        spec.halfPixelV,
      );
    }
    if ((target.mipLevelCount ?? 1) > 1) {
      gpu.generateMipmaps(target);
    }
    if (spec.externalVideoFrame !== null && !deferFlush) {
      gpu.flush();
    }
  }

  function bakeVideoFrameToCache(input: BakeVideoFrameInput): CachedVideoFrameHandle | null {
    if (!gpu.isAlive()) return null;
    const existing = videoFrameCache.get(input.key);
    if (existing) {
      const handle = pinVideoCacheEntry(existing);
      if (input.retainFrames !== undefined && input.retainFrames > 0) {
        existing.tracked.ledger.touch(input.retainFrames);
      }
      return handle;
    }

    const spec = inspectVideoSampleNormalization({
      source: input.source,
      planarYuv: input.planarYuv ?? null,
      interpretation: input.interpretation,
      packedAlpha: input.packedAlpha,
      outputLinear: input.outputLinear,
    });
    if (!spec) return null;

    const mipLevels = computeMipLevelCount(spec.outW, spec.outH);

    const tracked = gpu.createPersistentTexture({
      width: spec.outW,
      height: spec.outH,
      format: spec.outFmt,
      mipLevelCount: mipLevels,
      renderable: true,
      pinned: true,
      evict: () => deleteVideoFrameCacheKey(input.key),
    });
    const actualFmt: OffscreenSurfaceFormat = tracked.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    if (actualFmt === FLOAT16_FORMAT) metrics.stats.float16Surfaces += 1;

    try {
      let uploadView: BackendTextureView | undefined;
      if (spec.planarYuv === null && spec.externalVideoFrame === null) {
        if (!bakeUploadScratch || bakeUploadScratch.width !== spec.w || bakeUploadScratch.height !== spec.h) {
          deleteBakeUploadScratch();
          bakeUploadScratch = gpu.createPersistentTexture({
            width: spec.w,
            height: spec.h,
            format: OFFSCREEN_FORMAT,
            evict: () => deleteBakeUploadScratch(),
          });
        } else {
          bakeUploadScratch.ledger.touch();
        }
        gpu.textureLedger.pinForFrame(bakeUploadScratch.ledger);
        gpu.uploadImage(bakeUploadScratch, spec.source!, { opaque: spec.opaque || spec.isStackedAlpha, premultiplied: spec.premultiplied });
        uploadView = bakeUploadScratch.view;
      }
      normalizeVideoSampleToTarget(spec, tracked, uploadView, true);
      // Submit immediately unless caller holds the VideoFrame open across a synchronous batch and
      // calls `flushPendingWork()` right before releasing it.
      if (input.deferFlush !== true) {
        gpu.flush();
      }
    } catch (err) {
      tracked.destroy();
      throw err;
    }

    const created: CachedVideoFrameEntry = {
      key: input.key,
      url: input.url,
      tracked,
      format: actualFmt,
      pinCount: 0,
    };
    videoFrameCache.set(input.key, created);
    const handle = pinVideoCacheEntry(created);
    if (input.retainFrames !== undefined && input.retainFrames > 0) {
      tracked.ledger.touch(input.retainFrames);
    }
    return handle;
  }

  function releaseCachedVideoFramesForUrl(url: string): void {
    const parsed = splitTrackUrl(url);
    const matches = (candidateUrl: string): boolean => parsed.streamIndex !== undefined
      ? candidateUrl === url
      : (candidateUrl === url || splitTrackUrl(candidateUrl).fetchUrl === parsed.fetchUrl);
    for (const [k, entry] of [...videoFrameCache]) {
      if (!matches(entry.url) || entry.pinCount > 0) continue;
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
    const expectedFmt: OffscreenSurfaceFormat = outputLinear && gpu.hasFloat16Render ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    if (entry.format !== expectedFmt) return null;
    entry.tracked.ledger.touch();
    gpu.textureLedger.pinForFrame(entry.tracked.ledger);
    return {
      tex: entry.tracked,
      view: entry.tracked.view,
      width: entry.tracked.width,
      height: entry.tracked.height,
      mipLevelCount: entry.tracked.mipLevelCount,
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
    const rotDeg = surf.uvRot === 1 ? 90 : surf.uvRot === 2 ? 180 : surf.uvRot === 3 ? 270 : 0;
    passes.runVideoNorm(
      { target: surfTarget(out), width: out.width, height: out.height, format: out.format ?? OFFSCREEN_FORMAT },
      { externalVideo: surf.externalSource },
      rotDeg,
      null,
      null,
      true,
      needsUndoBt709Apple(surf.externalSource, gpu.kind),
      false,
      0,
      0,
      true,
    );
    if ((out.mipLevelCount ?? 1) > 1) {
      gpu.generateMipmaps(out);
    }
    gpu.flush();
    out.contentToken = surf.contentToken;
    return out;
  }

  function materializeVideoSample(
    _videoEntry: RuntimeVideoEntry,
    node: VideoNode,
    src: VideoSourceLike | null,
    planarYuv: PlanarYuvFrame | null | undefined,
    activeInterp: RuntimeVideoEntry["interpretation"] | undefined,
    packedAlpha: RuntimeVideoEntry["packedAlpha"],
    forceTexture = false,
    useSecondarySlot = false,
    outputLinear = false,
    mipmapped = false,
  ): CompositorSurface | null {
    const spec = inspectVideoSampleNormalization({
      source: src,
      planarYuv: planarYuv ?? null,
      interpretation: activeInterp,
      packedAlpha,
      outputLinear,
    });
    if (!spec) return null;

    // Fast path 1: zero-copy external VideoFrame when no color/SAR/stacked-alpha normalization or linear conversion is required.
    if (spec.externalVideoFrame !== null && !forceTexture && !spec.outputLinear && !spec.isStackedAlpha) {
      if (spec.norm === null) {
        return { tex: null, view: null, externalSource: spec.externalVideoFrame, uvRot: 0, width: spec.w, height: spec.h, region: node.reference, pooled: false, contentToken: "" };
      }
      if (
        !spec.norm.nonSquareSar
        && spec.norm.colorRemap === null
        && spec.norm.cst === null
        && !(spec.norm.forceOpaque && !isOpaqueVideoSource(spec.externalVideoFrame))
      ) {
        const uvRot = spec.norm.rot === 90 ? 1 : spec.norm.rot === 180 ? 2 : spec.norm.rot === 270 ? 3 : 0;
        const dw = (uvRot === 1 || uvRot === 3) ? spec.h : spec.w;
        const dh = (uvRot === 1 || uvRot === 3) ? spec.w : spec.h;
        return { tex: null, view: null, externalSource: spec.externalVideoFrame, uvRot, width: dw, height: dh, region: node.reference, pooled: false, contentToken: "" };
      }
    }

    let uploadView: BackendTextureView | undefined;
    if (spec.planarYuv === null && spec.externalVideoFrame === null) {
      const slotMap = useSecondarySlot ? videoSecondaryTextures : videoTextures;
      let entry = slotMap.get(node.sourceId);
      if (!entry || entry.width !== spec.w || entry.height !== spec.h) {
        if (entry) deleteVideoUploadEntry(slotMap, node.sourceId);
        entry = gpu.createPersistentTexture({
          width: spec.w,
          height: spec.h,
          format: OFFSCREEN_FORMAT,
          evict: () => deleteVideoUploadEntry(slotMap, node.sourceId),
        });
        slotMap.set(node.sourceId, entry);
      } else {
        entry.ledger.touch();
      }
      gpu.textureLedger.pinForFrame(entry.ledger);
      gpu.uploadImage(entry, spec.source!, { opaque: spec.opaque || spec.isStackedAlpha, premultiplied: spec.premultiplied });
      // Fast path 2: direct uploaded texture when no normalization, linear conversion, stacked-alpha unpack, or mipmap generation is required.
      if (spec.norm === null && !spec.outputLinear && !spec.isStackedAlpha && !mipmapped) {
        return { tex: entry, view: entry.view, width: spec.w, height: spec.h, region: node.reference, pooled: false, contentToken: "" };
      }
      uploadView = entry.view;
    }

    const out = gpu.acquireSurface(spec.outW, spec.outH, node.reference, spec.outFmt, mipmapped);
    normalizeVideoSampleToTarget(spec, out, uploadView);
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
      if (expectedVideoFrame) metrics.currentFrameProvisional = true;
      return null;
    }
    const src = hit.source;
    const secondarySrc = hit.secondarySource ?? null;
    const planarYuv = hit.planarYuv ?? null;
    const secondaryPlanarYuv = hit.secondaryPlanarYuv ?? null;
    const gpuCacheKey = hit.gpuCacheKey ?? null;
    const secondaryGpuCacheKey = hit.secondaryGpuCacheKey ?? null;
    const blendAlpha = hit.blendAlpha ?? 0;
    const activeInterp = hit.interpretation ?? videoEntry.interpretation;
    const packedAlpha = hit.packedAlpha ?? videoEntry.packedAlpha;
    if (!src && !planarYuv && !gpuCacheKey) {
      if (expectedVideoFrame) metrics.currentFrameProvisional = true;
      return null;
    }
    const hasSecondary = Boolean(secondarySrc || secondaryPlanarYuv || secondaryGpuCacheKey);
    if (!hasSecondary || !(blendAlpha > 1e-4 && blendAlpha < 1 - 1e-4)) {
      const surf = lookupCachedVideoSurface(gpuCacheKey, node, outputLinear)
        ?? materializeVideoSample(videoEntry, node, src, planarYuv, activeInterp, packedAlpha, false, false, outputLinear, mipmapped);
      if (!surf) {
        if (expectedVideoFrame) metrics.currentFrameProvisional = true;
        return null;
      }
      surf.contentToken = hit.contentToken;
      return surf;
    }
    const surfA = lookupCachedVideoSurface(gpuCacheKey, node, outputLinear)
      ?? materializeVideoSample(videoEntry, node, src, planarYuv, activeInterp, packedAlpha, true, false, outputLinear, false);
    const surfB = lookupCachedVideoSurface(secondaryGpuCacheKey, node, outputLinear)
      ?? materializeVideoSample(videoEntry, node, secondarySrc, secondaryPlanarYuv, activeInterp, packedAlpha, true, true, outputLinear, false);
    if (!surfA && !surfB) {
      if (expectedVideoFrame) metrics.currentFrameProvisional = true;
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
      passes.runDissolve(out, surfA.view!, surfB.view!, blendAlpha);
      if ((out.mipLevelCount ?? 1) > 1) {
        gpu.generateMipmaps(out);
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

  async function surfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    signal: AbortSignal | undefined,
    encodeSrgb = false,
  ): Promise<OffscreenCanvas> {
    return presentation.materializeSurfaceToCanvas(
      key,
      ownerNodeId,
      surface,
      encodeSrgb,
      signal,
      surf => materializeExternalSurface(surf, false),
    );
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
      presentation.invalidateCanvasInputs(nodeId);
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
      presentation.invalidateCanvasInputs();
    },
    clearCachedTextures(): void {
      for (const key of [...imageTextures.keys()]) deleteImageTextureKey(key);
      for (const id of [...videoTextures.keys()]) deleteVideoUploadEntry(videoTextures, id);
      for (const id of [...videoSecondaryTextures.keys()]) deleteVideoUploadEntry(videoSecondaryTextures, id);
      deleteBakeUploadScratch();
      nodeImageKeys.clear();
      clearVideoFrameCache();
      presentation.invalidateCanvasInputs();
    },
    pruneLive(liveNodeIds: ReadonlySet<string>, liveSourceIds: ReadonlySet<string>): void {
      const liveKeys = new Set<string>();
      for (const [nid, key] of [...nodeImageKeys]) {
        if (!liveNodeIds.has(nid)) {
          nodeImageKeys.delete(nid);
          presentation.invalidateCanvasInputs(nid);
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
      for (const entry of imageTextures.values()) entry.tracked.destroy(true);
      for (const entry of videoTextures.values()) entry.destroy(true);
      for (const entry of videoSecondaryTextures.values()) entry.destroy(true);
      for (const entry of videoFrameCache.values()) entry.tracked.destroy(true);
      if (bakeUploadScratch) { bakeUploadScratch.destroy(true); bakeUploadScratch = null; }
      imageTextures.clear();
      nodeImageKeys.clear();
      videoTextures.clear();
      videoSecondaryTextures.clear();
      videoFrameCache.clear();
      presentation.invalidateCanvasInputs();
    },
  };
}
