import { oklabHueSamples as hueSamples, oklabLightnessSamples as lightnessSamples } from "./oklab.js";
import { pictureRgbCurveNames, pictureRgbCurveSamples } from "./rgb-transfer.js";
import { WGSL_OKLAB_HELPERS } from "./wgsl-common.js";

const shaderRows = pictureRgbCurveNames.map((name, index) => `const ROW_${name}: i32 = ${index};`).join("\n");

export const rgbCorrectionWgsl = `
${shaderRows}
${WGSL_OKLAB_HELPERS}

fn correctionAt(row: i32, x: f32) -> f32 {
  let sampleAt = clamp(x, 0.0, 1.0) * ${pictureRgbCurveSamples - 1}.0;
  let i = i32(sampleAt);
  let iNext = min(i + 1, ${pictureRgbCurveSamples - 1});
  return mix(
    textureLoad(correctionRows, vec2<i32>(i, row), 0).r,
    textureLoad(correctionRows, vec2<i32>(iNext, row), 0).r,
    fract(sampleAt),
  );
}

const CORR_FULL_TURN: f32 = 6.283185307179586;

fn corrHueOf(lab: vec3<f32>) -> f32 {
  return select(fract(atan2(lab.z, lab.y) / CORR_FULL_TURN + 1.0), 0.0, length(lab.yz) < 0.00001);
}

fn corrRelativeSaturation(lightness: f32, hue: f32, chroma: f32) -> f32 {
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
  return select(0.0, clamp(chroma / limit, 0.0, 1.0), limit > 0.00001);
}

fn corrInSrgb(rgb: vec3<f32>) -> bool {
  return all(rgb >= vec3<f32>(0.0)) && all(rgb <= vec3<f32>(1.0));
}

fn corrCompressSrgb(lab: vec3<f32>, rgb: vec3<f32>) -> vec3<f32> {
  if (corrInSrgb(rgb)) { return rgb; }
  if (lab.x <= 0.0) { return vec3<f32>(0.0); }
  if (lab.x >= 1.0) { return vec3<f32>(1.0); }
  var low: f32 = 0.0;
  var high: f32 = 1.0;
  for (var i: i32 = 0; i < 12; i = i + 1) {
    let scale = (low + high) * 0.5;
    if (corrInSrgb(hypitOklabToLinearSrgb(vec3<f32>(lab.x, scale * lab.yz)))) {
      low = scale;
    } else {
      high = scale;
    }
  }
  return hypitOklabToLinearSrgb(vec3<f32>(lab.x, low * lab.yz));
}

fn applyHighlightRolloff(rgbIn: vec3<f32>, rolloff: f32) -> vec3<f32> {
  if (rolloff <= 0.0) { return rgbIn; }
  let rgb = max(rgbIn, vec3<f32>(0.0));
  let m = max(rgb.r, max(rgb.g, rgb.b));
  let t = mix(0.95, 0.72, clamp(rolloff, 0.0, 1.0));
  if (m <= t) { return rgb; }
  let headroom = 1.0 - t;
  let excess = m - t;
  let compressed = t + headroom * (excess / (excess + headroom));
  let scaled = rgb * (compressed / m);
  let desat = clamp((m - 1.0) / (m + 1.5), 0.0, 0.55) * rolloff;
  return mix(scaled, vec3<f32>(compressed), desat);
}

fn correctSrgb(inputRgb: vec3<f32>, inIsLinear: bool, preserveHdrLinear: bool, useHdrScale: bool) -> vec3<f32> {
  var rgb = select(hypitSrgbToLinearSigned(inputRgb), inputRgb, inIsLinear);
  if (u.useLinear != 0) {
    rgb = vec3<f32>(u.pivot) + (rgb * u.gains - vec3<f32>(u.pivot)) * u.contrast;
  }
  let origRgb = rgb;
  let hdrPeak = max(rgb.r, max(rgb.g, rgb.b));
  let hdrScale = select(1.0, max(1.0, hdrPeak), preserveHdrLinear || useHdrScale);
  if (hdrScale > 1.0) {
    rgb = rgb / hdrScale;
  }
  var boost: f32 = 1.0;
  if (u.vibrance != 0.0) {
    let original = hypitLinearSrgbToOklab(rgb);
    boost = boost + u.vibrance * (1.0 - corrRelativeSaturation(original.x, corrHueOf(original), length(original.yz)));
  }
  if (u.useLinear != 0) {
    let y = hypitRec709Luma(rgb);
    rgb = vec3<f32>(y) + (rgb - vec3<f32>(y)) * u.saturation;
  }
  if (u.highlightRolloff > 0.0) {
    rgb = applyHighlightRolloff(rgb, u.highlightRolloff);
  }
  var lab = hypitLinearSrgbToOklab(rgb);
  lab = vec3<f32>(lab.x, lab.yz * boost);
  lab.x = lab.x + correctionAt(ROW_tone, lab.x);
  lab.x = lab.x + correctionAt(ROW_luma, lab.x);
  if (u.useChannelCurves != 0) {
    var encoded = hypitLinearToSrgbSigned(hypitOklabToLinearSrgb(lab));
    encoded = encoded + vec3<f32>(
      correctionAt(ROW_red, encoded.r),
      correctionAt(ROW_green, encoded.g),
      correctionAt(ROW_blue, encoded.b),
    );
    lab = hypitLinearSrgbToOklab(hypitSrgbToLinearSigned(encoded));
  }

  let wheelAt = lab.x;
  lab = lab + vec3<f32>(
    correctionAt(ROW_wheelL, wheelAt),
    correctionAt(ROW_wheelA, wheelAt),
    correctionAt(ROW_wheelB, wheelAt),
  );
  if (u.useSelective != 0) {
    let hue = corrHueOf(lab);
    let chroma = length(lab.yz);
    let chromatic = smoothstep(0.015, 0.04, chroma);
    let satAt = select(0.0, corrRelativeSaturation(lab.x, hue, chroma), u.useSaturationAxis != 0);
    var adjustments = vec3<f32>(0.0);
    for (var row: i32 = 0; row < u.colorRangeCount; row = row + 1) {
      let selection = textureLoad(colorRanges, vec2<i32>(0, row), 0);
      let delta = textureLoad(colorRanges, vec2<i32>(1, row), 0);
      let radius = abs(selection.w);
      let hueDistance = abs(delta.w - hue);
      let distance = select(length(lab - selection.xyz), min(hueDistance, 1.0 - hueDistance), selection.w > 0.0);
      let weight = (1.0 - smoothstep(0.4 * radius, radius, distance)) * select(1.0, chromatic, selection.w > 0.0);
      adjustments = adjustments + weight * delta.xyz;
    }
    let angle = CORR_FULL_TURN * (adjustments.x + chromatic * correctionAt(ROW_hue, hue));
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
  let outLinear = clamp(corrCompressSrgb(lab, hypitOklabToLinearSrgb(lab)), vec3<f32>(0.0), vec3<f32>(1.0));
  var restoredLinear = outLinear;
  if (hdrScale > 1.0) {
    // Restore super-white headroom without multiplying black-floor lifts (fade/blacks/shadow wheels)
    // on zero or dark channels of saturated HDR pixels.
    let delta = outLinear - rgb;
    let upScale = mix(vec3<f32>(1.0), vec3<f32>(hdrScale), clamp(origRgb, vec3<f32>(0.0), vec3<f32>(1.0)));
    let effScale = select(vec3<f32>(hdrScale), upScale, delta > vec3<f32>(0.0));
    restoredLinear = max(origRgb + delta * effScale, vec3<f32>(0.0));
  }
  if (preserveHdrLinear) {
    return restoredLinear;
  }
  return hypitLinearToSrgbSigned(clamp(restoredLinear, vec3<f32>(0.0), vec3<f32>(1.0)));
}
`;
