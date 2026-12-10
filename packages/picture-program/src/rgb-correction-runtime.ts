import { htmlRgbCurveNames, htmlRgbCurveSamples } from "./rgb-transfer.js";
import { createOklabMath, oklabHueSamples as hueSamples, oklabLightnessSamples as lightnessSamples } from "./oklab.js";

const shaderRows = htmlRgbCurveNames.map((name, index) => `const ROW_${name}: i32 = ${index};`).join("\n");

export const rgbCorrectionShader = `
${shaderRows}

fn decodeSigned(rgb: vec3<f32>) -> vec3<f32> {
  let v = abs(rgb);
  return sign(rgb) * select(pow((v + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), v / 12.92, v <= vec3<f32>(0.04045));
}

fn encodeSigned(rgb: vec3<f32>) -> vec3<f32> {
  let v = abs(rgb);
  return sign(rgb) * select(1.055 * pow(v, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), v * 12.92, v <= vec3<f32>(0.0031308));
}

fn toOklab(rgb: vec3<f32>) -> vec3<f32> {
  var v = vec3<f32>(
    dot(rgb, vec3<f32>(0.4122214708, 0.5363325363, 0.0514459929)),
    dot(rgb, vec3<f32>(0.2119034982, 0.6806995451, 0.1073969566)),
    dot(rgb, vec3<f32>(0.0883024619, 0.2817188376, 0.6299787005)));
  v = sign(v) * pow(abs(v), vec3<f32>(1.0 / 3.0));
  return vec3<f32>(
    dot(v, vec3<f32>(0.2104542553, 0.7936177850, -0.0040720468)),
    dot(v, vec3<f32>(1.9779984951, -2.4285922050, 0.4505937099)),
    dot(v, vec3<f32>(0.0259040371, 0.7827717662, -0.8086757660)));
}

fn toLinearSrgb(lab: vec3<f32>) -> vec3<f32> {
  var v = vec3<f32>(lab.x) + vec3<f32>(
    dot(lab.yz, vec2<f32>(0.3963377774, 0.2158037573)),
    dot(lab.yz, vec2<f32>(-0.1055613458, -0.0638541728)),
    dot(lab.yz, vec2<f32>(-0.0894841775, -1.2914855480)));
  v = v * v * v;
  return vec3<f32>(
    dot(v, vec3<f32>(4.0767416621, -3.3077115913, 0.2309699292)),
    dot(v, vec3<f32>(-1.2684380046, 2.6097574011, -0.3413193965)),
    dot(v, vec3<f32>(-0.0041960863, -0.7034186147, 1.7076147010)));
}

fn correctionAt(row: i32, x: f32) -> f32 {
  let sampleAt = clamp(x, 0.0, 1.0) * ${htmlRgbCurveSamples - 1}.0;
  let i = i32(sampleAt);
  let i1 = min(i + 1, ${htmlRgbCurveSamples - 1});
  return mix(
    textureLoad(correctionRows, vec2<i32>(i, row), 0).r,
    textureLoad(correctionRows, vec2<i32>(i1, row), 0).r,
    fract(sampleAt),
  );
}

const fullTurn: f32 = 6.283185307179586;

fn hueOf(lab: vec3<f32>) -> f32 {
  return select(fract(atan2(lab.z, lab.y) / fullTurn + 1.0), 0.0, length(lab.yz) < 0.00001);
}

fn relativeSaturation(lightness: f32, hue: f32, chroma: f32) -> f32 {
  let p = vec2<f32>(hue * ${hueSamples}.0, clamp(lightness, 0.0, 1.0) * ${lightnessSamples - 1}.0);
  var a = vec2<i32>(floor(p));
  let b = vec2<i32>((a.x + 1) % ${hueSamples}, min(a.y + 1, ${lightnessSamples - 1}));
  a.x = a.x % ${hueSamples};
  let t = fract(p);
  let low = mix(
    textureLoad(saturationBoundary, a, 0).r,
    textureLoad(saturationBoundary, vec2<i32>(b.x, a.y), 0).r,
    t.x,
  );
  let high = mix(
    textureLoad(saturationBoundary, vec2<i32>(a.x, b.y), 0).r,
    textureLoad(saturationBoundary, b, 0).r,
    t.x,
  );
  let limit = mix(low, high, t.y);
  return select(0.0, clamp(chroma / max(limit, 0.00001), 0.0, 1.0), limit > 0.00001);
}

fn inSrgb(rgb: vec3<f32>) -> bool {
  return all(rgb >= vec3<f32>(0.0)) && all(rgb <= vec3<f32>(1.0));
}

fn compressSrgb(lab: vec3<f32>, rgb: vec3<f32>) -> vec3<f32> {
  if (inSrgb(rgb)) { return rgb; }
  if (lab.x <= 0.0) { return vec3<f32>(0.0); }
  if (lab.x >= 1.0) { return vec3<f32>(1.0); }
  var low: f32 = 0.0;
  var high: f32 = 1.0;
  for (var i: i32 = 0; i < 12; i += 1) {
    let scale = (low + high) * 0.5;
    if (inSrgb(toLinearSrgb(vec3<f32>(lab.x, scale * lab.yz)))) { low = scale; }
    else { high = scale; }
  }
  return toLinearSrgb(vec3<f32>(lab.x, low * lab.yz));
}

fn correctSrgb(inputRgb: vec3<f32>) -> vec3<f32> {
  var rgb = decodeSigned(inputRgb);
  let useLinear = u.maxLinear.w > 0.5;
  let pivot = u.colorParams.x;
  let contrast = u.gainsContrast.w;
  let saturation = u.colorParams.y;
  let vibrance = u.corrParams.x;
  if (useLinear) { rgb = vec3<f32>(pivot) + (rgb * u.gainsContrast.xyz - vec3<f32>(pivot)) * contrast; }
  var boost: f32 = 1.0;
  if (vibrance != 0.0) {
    let original = toOklab(rgb);
    boost = boost + vibrance * (1.0 - relativeSaturation(original.x, hueOf(original), length(original.yz)));
  }
  if (useLinear) {
    let y = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
    rgb = vec3<f32>(y) + (rgb - vec3<f32>(y)) * saturation;
  }
  var lab = toOklab(rgb);
  lab = vec3<f32>(lab.x, lab.yz * boost);
  lab.x = lab.x + correctionAt(ROW_tone, lab.x);
  lab.x = lab.x + correctionAt(ROW_luma, lab.x);
  if (u.corrFlags.y > 0.5) {
    var encoded = encodeSigned(toLinearSrgb(lab));
    encoded = encoded + vec3<f32>(
      correctionAt(ROW_red, encoded.r),
      correctionAt(ROW_green, encoded.g),
      correctionAt(ROW_blue, encoded.b),
    );
    lab = toOklab(decodeSigned(encoded));
  }
  let wheelAt = lab.x;
  lab = lab + vec3<f32>(
    correctionAt(ROW_wheelL, wheelAt),
    correctionAt(ROW_wheelA, wheelAt),
    correctionAt(ROW_wheelB, wheelAt),
  );
  if (u.corrFlags.z > 0.5) {
    let hue = hueOf(lab);
    let chroma = length(lab.yz);
    let chromatic = smoothstep(0.015, 0.04, chroma);
    let satAt = select(0.0, relativeSaturation(lab.x, hue, chroma), u.corrFlags.w > 0.5);
    var adjustments = vec3<f32>(0.0);
    let rangeCount = i32(u.grainMeta.y);
    for (var row: i32 = 0; row < rangeCount; row += 1) {
      let selection = textureLoad(colorRanges, vec2<i32>(0, row), 0);
      let delta = textureLoad(colorRanges, vec2<i32>(1, row), 0);
      let radius = abs(selection.w);
      let hueDistance = abs(delta.w - hue);
      let distance = select(length(lab - selection.xyz), min(hueDistance, 1.0 - hueDistance), selection.w > 0.0);
      let weight = (1.0 - smoothstep(0.4 * radius, radius, distance)) * select(1.0, chromatic, selection.w > 0.0);
      adjustments = adjustments + weight * delta.xyz;
    }
    let angle = fullTurn * (adjustments.x + chromatic * correctionAt(ROW_hue, hue));
    let strength = max(0.0, 1.0 + adjustments.y)
      * (1.0 + chromatic * correctionAt(ROW_hueCurveChroma, hue))
      * (1.0 + correctionAt(ROW_lightnessChroma, lab.x))
      * (1.0 + correctionAt(ROW_saturationChroma, satAt));
    let l = lab.x + adjustments.z + chromatic * correctionAt(ROW_hueLightness, hue)
      + correctionAt(ROW_saturationLightness, satAt);
    let c = cos(angle);
    let s = sin(angle);
    lab = vec3<f32>(l, strength * vec2<f32>(c * lab.y - s * lab.z, s * lab.y + c * lab.z));
  }
  return encodeSigned(clamp(compressSrgb(lab, toLinearSrgb(lab)), vec3<f32>(0.0), vec3<f32>(1.0)));
}
`;

export const rgbCorrectionRuntime = String.raw`
const correctionRowNames = ${JSON.stringify(htmlRgbCurveNames)};
const correctionSamples = ${htmlRgbCurveSamples};
const hueSamples = ${hueSamples}, lightnessSamples = ${lightnessSamples};
const fullTurn = Math.PI * 2;
const clampUnit = value => Math.max(0, Math.min(1, value));
const blend = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, value) => {
  const t = clampUnit((value - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const encodeSigned = x => {
  const v = Math.abs(x);
  return Math.sign(x) * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
};

const { decodeSigned, toOklab, toLinearSrgb, inSrgb, chromaScale, getSaturationBoundary, relativeSaturation } =
  (${createOklabMath.toString()})(hueSamples, lightnessSamples);

const preparedCorrections = new WeakMap();
function prepareCorrection(correction) {
  if (!correction) return undefined;
  const cached = preparedCorrections.get(correction);
  if (cached) return cached;
  const { curves, ranges = [] } = correction;
  const packedRanges = new Float32Array(ranges.length * 8);
  for (const [index, { color, range, adjustment }] of ranges.entries()) {
    const rgb = [1, 3, 5].map(offset => decodeSigned(Number.parseInt(color.slice(offset, offset + 2), 16) / 255));
    const [l, a, b] = toOklab(...rgb);
    const hue = (Math.atan2(b, a) / fullTurn + 1) % 1;
    // Two RGBA texels per range: OKLab centre and signed radius, then the deltas and centre hue.
    packedRanges.set([l, a, b, range.kind === 'hue' ? range.radius / 360 : -range.radius, ...adjustment, hue], index * 8);
  }
  const prepared = {
    ...correction,
    packedRanges,
    rangeCount: ranges.length,
    useChannelCurves: Boolean(curves.red || curves.green || curves.blue),
    useSelective: Boolean(ranges.length || curves.hue || curves.hueCurveChroma || curves.hueLightness
      || curves.lightnessChroma || curves.saturationChroma || curves.saturationLightness),
    useSaturationAxis: Boolean(curves.saturationChroma || curves.saturationLightness),
  };
  preparedCorrections.set(correction, prepared);
  return prepared;
}

function createCorrectionTextures(device, deferDestroy) {
  const writeAlignedF32 = (tex, data, width, height, channels) => {
    const rowBytes = width * channels * 4;
    const alignedRowBytes = (rowBytes + 255) & ~255;
    if (alignedRowBytes === rowBytes) {
      device.queue.writeTexture(
        { texture: tex },
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        { bytesPerRow: alignedRowBytes, rowsPerImage: height },
        [width, height],
      );
      return;
    }
    const src = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const dst = new Uint8Array(alignedRowBytes * height);
    for (let y = 0; y < height; y++) {
      dst.set(src.subarray(y * rowBytes, (y + 1) * rowBytes), y * alignedRowBytes);
    }
    device.queue.writeTexture(
      { texture: tex },
      dst,
      { bytesPerRow: alignedRowBytes, rowsPerImage: height },
      [width, height],
    );
  };

  const makeFloatTex = (format, width, height) => {
    const tex = device.createTexture({
      size: [width, height],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    return { tex, view: tex.createView() };
  };

  const emptyRows = makeFloatTex('r32float', 1, 1);
  writeAlignedF32(emptyRows.tex, new Float32Array(1), 1, 1, 1);
  let boundaryEntry = makeFloatTex('r32float', 1, 1);
  writeAlignedF32(boundaryEntry.tex, new Float32Array(1), 1, 1, 1);
  let boundaryReady = false;
  const emptyRanges = makeFloatTex('rgba32float', 2, 1);
  writeAlignedF32(emptyRanges.tex, new Float32Array(8), 2, 1, 4);

  const maxCachedCorrections = 64;
  const rowTexCache = new Map();
  const rangeTexCache = new Map();
  const touchEntry = (cache, key, entry) => {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxCachedCorrections) {
      const oldest = cache.keys().next().value;
      const evicted = cache.get(oldest);
      cache.delete(oldest);
      if (evicted) deferDestroy(evicted.tex);
    }
  };

  const resolve = correction => {
    if (!correction) {
      return {
        rowsView: emptyRows.view,
        boundaryView: boundaryEntry.view,
        rangesView: emptyRanges.view,
        useCorrection: false,
        useChannelCurves: false,
        useSelective: false,
        useSaturationAxis: false,
        vibrance: 0,
        rangeCount: 0,
      };
    }
    let rowsEntry = rowTexCache.get(correction);
    if (!rowsEntry) {
      rowsEntry = makeFloatTex('r32float', correctionSamples, correctionRowNames.length);
      const rows = new Float32Array(correctionRowNames.length * correctionSamples);
      correctionRowNames.forEach((name, index) => {
        const row = correction.curves[name];
        if (row) rows.set(row, index * correctionSamples);
      });
      writeAlignedF32(rowsEntry.tex, rows, correctionSamples, correctionRowNames.length, 1);
      touchEntry(rowTexCache, correction, rowsEntry);
    } else {
      touchEntry(rowTexCache, correction, rowsEntry);
    }
    if ((correction.useSaturationAxis || correction.vibrance) && !boundaryReady) {
      deferDestroy(boundaryEntry.tex);
      boundaryEntry = makeFloatTex('r32float', hueSamples, lightnessSamples);
      writeAlignedF32(boundaryEntry.tex, getSaturationBoundary(), hueSamples, lightnessSamples, 1);
      boundaryReady = true;
    }
    let rangeEntry = rangeTexCache.get(correction);
    if (correction.rangeCount > 0 && !rangeEntry) {
      rangeEntry = makeFloatTex('rgba32float', 2, correction.rangeCount);
      writeAlignedF32(rangeEntry.tex, correction.packedRanges, 2, correction.rangeCount, 4);
      touchEntry(rangeTexCache, correction, rangeEntry);
    } else if (rangeEntry) {
      touchEntry(rangeTexCache, correction, rangeEntry);
    }
    return {
      rowsView: rowsEntry.view,
      boundaryView: boundaryEntry.view,
      rangesView: rangeEntry ? rangeEntry.view : emptyRanges.view,
      useCorrection: true,
      useChannelCurves: correction.useChannelCurves,
      useSelective: correction.useSelective,
      useSaturationAxis: correction.useSaturationAxis,
      vibrance: correction.vibrance ?? 0,
      rangeCount: correction.rangeCount,
    };
  };

  resolve.clear = () => {
    for (const entry of rowTexCache.values()) deferDestroy(entry.tex);
    rowTexCache.clear();
    for (const entry of rangeTexCache.values()) deferDestroy(entry.tex);
    rangeTexCache.clear();
  };

  resolve.dispose = () => {
    resolve.clear();
    try { emptyRows.tex.destroy(); } catch {}
    try { boundaryEntry.tex.destroy(); } catch {}
    try { emptyRanges.tex.destroy(); } catch {}
  };

  return resolve;
}
`;
