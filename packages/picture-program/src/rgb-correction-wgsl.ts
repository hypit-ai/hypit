import { oklabHueSamples as hueSamples, oklabLightnessSamples as lightnessSamples } from "./oklab.js";
import { pictureRgbCurveNames, pictureRgbCurveSamples } from "./rgb-transfer.js";

const shaderRows = pictureRgbCurveNames.map((name, index) => `const ROW_${name}: i32 = ${index};`).join("\n");

export const rgbCorrectionWgsl = `
${shaderRows}

fn corrDecodeSigned(rgb: vec3<f32>) -> vec3<f32> {
  let v = abs(rgb);
  return sign(rgb) * select(pow((v + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), v / 12.92, v <= vec3<f32>(0.04045));
}

fn corrEncodeSigned(rgb: vec3<f32>) -> vec3<f32> {
  let v = abs(rgb);
  return sign(rgb) * select(1.055 * pow(v, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), v * 12.92, v <= vec3<f32>(0.0031308));
}

fn corrToOklab(rgb: vec3<f32>) -> vec3<f32> {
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

fn corrToLinearSrgb(lab: vec3<f32>) -> vec3<f32> {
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
    if (corrInSrgb(corrToLinearSrgb(vec3<f32>(lab.x, scale * lab.yz)))) {
      low = scale;
    } else {
      high = scale;
    }
  }
  return corrToLinearSrgb(vec3<f32>(lab.x, low * lab.yz));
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

fn correctSrgb(inputRgb: vec3<f32>, inIsLinear: bool, preserveHdrLinear: bool) -> vec3<f32> {
  var rgb = select(corrDecodeSigned(inputRgb), inputRgb, inIsLinear);
  if (u.useLinear != 0) {
    rgb = vec3<f32>(u.pivot) + (rgb * u.gains - vec3<f32>(u.pivot)) * u.contrast;
  }
  let hdrPeak = max(rgb.r, max(rgb.g, rgb.b));
  let hdrScale = select(1.0, max(1.0, hdrPeak), preserveHdrLinear);
  if (hdrScale > 1.0) {
    rgb = rgb / hdrScale;
  }
  var boost: f32 = 1.0;
  if (u.vibrance != 0.0) {
    let original = corrToOklab(rgb);
    boost = boost + u.vibrance * (1.0 - corrRelativeSaturation(original.x, corrHueOf(original), length(original.yz)));
  }
  if (u.useLinear != 0) {
    let y = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
    rgb = vec3<f32>(y) + (rgb - vec3<f32>(y)) * u.saturation;
  }
  if (u.highlightRolloff > 0.0) {
    rgb = applyHighlightRolloff(rgb, u.highlightRolloff);
  }
  var lab = corrToOklab(rgb);
  lab = vec3<f32>(lab.x, lab.yz * boost);
  lab.x = lab.x + correctionAt(ROW_tone, lab.x);
  lab.x = lab.x + correctionAt(ROW_luma, lab.x);
  if (u.useChannelCurves != 0) {
    var encoded = corrEncodeSigned(corrToLinearSrgb(lab));
    encoded = encoded + vec3<f32>(
      correctionAt(ROW_red, encoded.r),
      correctionAt(ROW_green, encoded.g),
      correctionAt(ROW_blue, encoded.b),
    );
    lab = corrToOklab(corrDecodeSigned(encoded));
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
  let outLinear = clamp(corrCompressSrgb(lab, corrToLinearSrgb(lab)), vec3<f32>(0.0), vec3<f32>(1.0));
  if (preserveHdrLinear) {
    return outLinear * hdrScale;
  }
  return corrEncodeSigned(outLinear);
}
`;
