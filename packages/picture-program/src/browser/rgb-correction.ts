import { createOklabMath, oklabHueSamples, oklabLightnessSamples } from "../oklab.js";
import { pictureRgbCurveNames, pictureRgbCurveSamples, type PictureRgbCorrection } from "../rgb-transfer.js";
import type { CreateGpuTextureDesc, GpuTextureHandle } from "./compositor/gpu-driver.js";
import type { GpuTextureFormat, GpuTextureLedger } from "./compositor/gpu-ledger.js";

const FULL_TURN = Math.PI * 2;
const { decodeSigned, toOklab, getSaturationBoundary } = createOklabMath(oklabHueSamples, oklabLightnessSamples);

export type PreparedCorrection = PictureRgbCorrection & {
  readonly packedRanges: Float32Array;
  readonly rangeCount: number;
  readonly useChannelCurves: boolean;
  readonly useSelective: boolean;
  readonly useSaturationAxis: boolean;
};

export type ResolvedCorrectionTextures = {
  readonly useCorrection: 0 | 1;
  readonly useChannelCurves: 0 | 1;
  readonly useSelective: 0 | 1;
  readonly useSaturationAxis: 0 | 1;
  readonly colorRangeCount: number;
  readonly vibrance: number;
  readonly rowsTex: GpuTextureHandle;
  readonly boundaryTex: GpuTextureHandle;
  readonly rangesTex: GpuTextureHandle;
};

export type CorrectionTextureResolver = {
  (correction: PreparedCorrection | undefined): ResolvedCorrectionTextures;
  clear(): void;
  dispose(): void;
};

const preparedCorrections = new WeakMap<PictureRgbCorrection, PreparedCorrection>();

export function prepareCorrection(correction: PictureRgbCorrection | undefined): PreparedCorrection | undefined {
  if (!correction) return undefined;
  const cached = preparedCorrections.get(correction);
  if (cached) return cached;
  const { curves, ranges = [] } = correction;
  const packedRanges = new Float32Array(ranges.length * 8);
  for (let index = 0; index < ranges.length; index++) {
    const item = ranges[index]!;
    const r = decodeSigned(Number.parseInt(item.color.slice(1, 3), 16) / 255);
    const g = decodeSigned(Number.parseInt(item.color.slice(3, 5), 16) / 255);
    const b = decodeSigned(Number.parseInt(item.color.slice(5, 7), 16) / 255);
    const [l, a, okb] = toOklab(r, g, b);
    const hue = (Math.atan2(okb, a) / FULL_TURN + 1) % 1;
    // Two RGBA texels per range: OKLab centre and signed radius, then the deltas and centre hue.
    packedRanges.set(
      [l, a, okb, item.range.kind === "hue" ? item.range.radius / 360 : -item.range.radius, ...item.adjustment, hue],
      index * 8,
    );
  }
  const prepared: PreparedCorrection = {
    ...correction,
    packedRanges,
    rangeCount: ranges.length,
    useChannelCurves: Boolean(curves.red || curves.green || curves.blue),
    useSelective: Boolean(
      ranges.length || curves.hue || curves.hueCurveChroma || curves.hueLightness
      || curves.lightnessChroma || curves.saturationChroma || curves.saturationLightness,
    ),
    useSaturationAxis: Boolean(curves.saturationChroma || curves.saturationLightness),
  };
  preparedCorrections.set(correction, prepared);
  return prepared;
}

export function createCorrectionTextures(deps: {
  readonly createTexture: (desc: CreateGpuTextureDesc) => GpuTextureHandle;
  readonly uploadTextureData: (
    tex: GpuTextureHandle,
    data: ArrayBufferView,
    layout: { readonly bytesPerRow: number; readonly rowsPerImage: number },
  ) => void;
  readonly ledger: GpuTextureLedger;
}): CorrectionTextureResolver {
  const { createTexture, uploadTextureData, ledger } = deps;
  const makeTex = (
    width: number,
    height: number,
    format: GpuTextureFormat,
    data: Float32Array | null,
    bytesPerRow: number,
    evict?: () => void,
  ): GpuTextureHandle => {
    const tex = createTexture({
      width,
      height,
      format,
      copyDst: true,
      filterable: false,
      ...(evict ? { evict } : { pinned: true }),
    });
    if (data) {
      uploadTextureData(tex, data, { bytesPerRow, rowsPerImage: height });
    }
    if (evict) ledger.pinForFrame(tex.ledger);
    return tex;
  };

  const emptyRows = makeTex(1, 1, "r32float", new Float32Array(1), 4);
  const emptyBoundary = makeTex(1, 1, "r32float", new Float32Array(1), 4);
  const emptyRanges = makeTex(2, 1, "rgba32float", new Float32Array(8), 32);
  let boundaryEntry: GpuTextureHandle | null = null;
  const rowsCache = new Map<PreparedCorrection, GpuTextureHandle>();
  const rangeCache = new Map<PreparedCorrection, GpuTextureHandle>();

  const touchEntry = (entry: GpuTextureHandle): void => {
    entry.ledger.touch();
    ledger.pinForFrame(entry.ledger);
  };

  const resolve = ((correction: PreparedCorrection | undefined): ResolvedCorrectionTextures => {
    if (!correction) {
      return {
        useCorrection: 0,
        useChannelCurves: 0,
        useSelective: 0,
        useSaturationAxis: 0,
        colorRangeCount: 0,
        vibrance: 0,
        rowsTex: emptyRows,
        boundaryTex: emptyBoundary,
        rangesTex: emptyRanges,
      };
    }
    let rowsEntry = rowsCache.get(correction);
    if (!rowsEntry) {
      const rows = new Float32Array(pictureRgbCurveNames.length * pictureRgbCurveSamples);
      for (let index = 0; index < pictureRgbCurveNames.length; index++) {
        const name = pictureRgbCurveNames[index]!;
        const row = correction.curves[name];
        if (row) rows.set(row, index * pictureRgbCurveSamples);
      }
      rowsEntry = makeTex(
        pictureRgbCurveSamples,
        pictureRgbCurveNames.length,
        "r32float",
        rows,
        pictureRgbCurveSamples * 4,
        () => {
          const cur = rowsCache.get(correction);
          if (cur) {
            rowsCache.delete(correction);
            cur.destroy();
          }
        },
      );
      rowsCache.set(correction, rowsEntry);
    } else {
      touchEntry(rowsEntry);
    }
    if ((correction.useSaturationAxis || correction.vibrance) && !boundaryEntry) {
      boundaryEntry = makeTex(
        oklabHueSamples,
        oklabLightnessSamples,
        "r32float",
        getSaturationBoundary(),
        oklabHueSamples * 4,
        () => {
          if (boundaryEntry) {
            const cur = boundaryEntry;
            boundaryEntry = null;
            cur.destroy();
          }
        },
      );
    } else if (boundaryEntry) {
      touchEntry(boundaryEntry);
    }
    let rangeEntry = rangeCache.get(correction);
    if (correction.rangeCount > 0 && !rangeEntry) {
      rangeEntry = makeTex(
        2,
        correction.rangeCount,
        "rgba32float",
        correction.packedRanges,
        32,
        () => {
          const cur = rangeCache.get(correction);
          if (cur) {
            rangeCache.delete(correction);
            cur.destroy();
          }
        },
      );
      rangeCache.set(correction, rangeEntry);
    } else if (rangeEntry) {
      touchEntry(rangeEntry);
    }
    return {
      useCorrection: 1,
      useChannelCurves: correction.useChannelCurves ? 1 : 0,
      useSelective: correction.useSelective ? 1 : 0,
      useSaturationAxis: correction.useSaturationAxis ? 1 : 0,
      colorRangeCount: correction.rangeCount,
      vibrance: correction.vibrance ?? 0,
      rowsTex: rowsEntry,
      boundaryTex: boundaryEntry ? boundaryEntry : emptyBoundary,
      rangesTex: rangeEntry ? rangeEntry : emptyRanges,
    };
  }) as CorrectionTextureResolver;

  resolve.clear = (): void => {
    for (const entry of rowsCache.values()) entry.destroy();
    rowsCache.clear();
    for (const entry of rangeCache.values()) entry.destroy();
    rangeCache.clear();
  };

  resolve.dispose = (): void => {
    resolve.clear();
    emptyRows.destroy(true);
    emptyBoundary.destroy(true);
    emptyRanges.destroy(true);
    if (boundaryEntry) {
      boundaryEntry.destroy(true);
      boundaryEntry = null;
    }
  };

  return resolve;
}
