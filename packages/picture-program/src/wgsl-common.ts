import { stripWgslComments } from "./wgsl-params.js";

/**
 * Single authoritative WGSL common utility library for `@hypit/picture-program`, official operator
 * packs, and user custom WGSL shaders:
 * - IEC 61966-2-1 sRGB EOTF/OETF + signed EOTF/OETF + Rec.709 luminance (`WGSL_SRGB_COLOR_HELPERS`)
 * - Analytic HDR/Log/wide-gamut CST decode & SDR roll-off (`VIDEO_CST_WGSL_HELPERS`)
 * - OKLab <-> linear sRGB perceptual color transforms (`WGSL_OKLAB_HELPERS`)
 * - Video UV rotation & Apple BT.709 transfer undo (`WGSL_VIDEO_UV_HELPERS`)
 * - Radial vignette & filmic luminance-responsive grain (`WGSL_VIGNETTE_GRAIN_HELPERS`)
 * - Deterministic stateless IGN & pixel hash helpers (`WGSL_NOISE_HELPERS`)
 * - 9-tap median (`WGSL_MEDIAN_HELPERS`) & depth-map / depth-AOV nearness decode (`WGSL_DEPTH_HELPERS`)
 * - Display finishing (`Filmic` / `AgX` / sRGB OETF / TPDF dither, `WGSL_OUTPUT_FINISH_HELPERS`)
 */

export const WGSL_SRGB_COLOR_HELPERS = `
fn hypitSrgbToLinear(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(pow((p + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), p / 12.92, p <= vec3<f32>(0.04045));
}

fn hypitLinearToSrgb(c: vec3<f32>) -> vec3<f32> {
  let p = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

fn hypitLinearToSrgbUnclamped(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

fn hypitSrgbToLinearSigned(rgb: vec3<f32>) -> vec3<f32> {
  let v = abs(rgb);
  return sign(rgb) * select(pow((v + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), v / 12.92, v <= vec3<f32>(0.04045));
}

fn hypitLinearToSrgbSigned(rgb: vec3<f32>) -> vec3<f32> {
  let v = abs(rgb);
  return sign(rgb) * select(1.055 * pow(v, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), v * 12.92, v <= vec3<f32>(0.0031308));
}

const hypitRec709Weights = vec3<f32>(0.2126, 0.7152, 0.0722);

fn hypitRec709Luma(rgb: vec3<f32>) -> f32 {
  return dot(rgb, hypitRec709Weights);
}
`;

/**
 * WGSL helper matching `@hypit/media`'s `transformPictureColorToSdrBt709` bit-for-bit in the WebGPU `videoNorm` shader.
 * Consumes `transferId` (`PICTURE_CST_TRANSFER_ID`) and `gamutMat` (`picturePrimariesToBt709ColumnMajor`).
 */
export const VIDEO_CST_WGSL_HELPERS = `${WGSL_SRGB_COLOR_HELPERS}
fn cstDecodeBt709(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  return select(pow((x + 0.099) / 1.099, 1.0 / 0.45), x / 4.5, x < 0.081);
}
fn cstDecodeHlg(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  if (x <= 0.5) { return (x * x) / 3.0; }
  return (exp((x - 0.55991073) / 0.17883277) + 0.28466892) / 12.0;
}
fn cstDecodePq(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  let vp = pow(x, 1.0 / 78.84375);
  let num = max(vp - 0.8359375, 0.0);
  let den = max(18.8515625 - 18.6875 * vp, 1e-6);
  return (10000.0 * pow(num / den, 1.0 / 0.1593017578125)) / 203.0;
}
fn cstDecodeAppleLog(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  var lin: f32;
  if (x >= 0.20820686) {
    lin = pow(2.0, (x - 0.69336945) / 0.08550479) - 0.00964052;
  } else if (x > 0.0) {
    lin = sqrt(x / 47.28711236) - 0.05641088;
  } else {
    lin = -0.05641088;
  }
  return max(0.0, lin);
}
fn cstDecodeSLog3(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0) * 1023.0;
  var lin: f32;
  if (x >= 171.2102946929) {
    lin = pow(10.0, (x - 420.0) / 261.5) * 0.19 - 0.01;
  } else {
    lin = ((x - 95.0) * 0.01125) / (171.2102946929 - 95.0);
  }
  return max(0.0, lin);
}
fn cstDecodeDLogM(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  var lin: f32;
  if (x >= 0.14) {
    lin = pow(10.0, (x - 0.398) / 0.256) * 0.18 - 0.009;
  } else {
    lin = max(0.0, (x - 0.073) * 0.125);
  }
  return max(0.0, lin);
}
fn cstDecodeCLog3(v: f32) -> f32 {
  let x = clamp(v, 0.0, 1.0);
  var lin: f32;
  if (x >= 0.15277891) {
    lin = (pow(10.0, (x - 0.12783901) / 0.36726845) - 1.0) / 14.98325;
  } else if (x <= 0.097465473) {
    lin = -((pow(10.0, (0.12783901 - x) / 0.36726845) - 1.0) / 14.98325);
  } else {
    lin = (x - 0.12512219) / 1.9754798;
  }
  return max(0.0, lin);
}
fn cstDecodeToLinear(rgb: vec3<f32>, transferId: i32, gamutMat: mat3x3<f32>) -> vec3<f32> {
  var lin: vec3<f32>;
  if (transferId == 0) {
    lin = hypitSrgbToLinear(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
  } else if (transferId == 1) {
    lin = vec3<f32>(cstDecodeBt709(rgb.r), cstDecodeBt709(rgb.g), cstDecodeBt709(rgb.b));
  } else if (transferId == 2) {
    let e = vec3<f32>(cstDecodeHlg(rgb.r), cstDecodeHlg(rgb.g), cstDecodeHlg(rgb.b));
    let ys = dot(e, vec3<f32>(0.2627, 0.6780, 0.0593));
    lin = e * (4.0 * pow(max(ys, 1e-6), 0.2));
  } else if (transferId == 3) {
    lin = vec3<f32>(cstDecodePq(rgb.r), cstDecodePq(rgb.g), cstDecodePq(rgb.b));
  } else if (transferId == 4) {
    lin = vec3<f32>(cstDecodeAppleLog(rgb.r), cstDecodeAppleLog(rgb.g), cstDecodeAppleLog(rgb.b));
  } else if (transferId == 5) {
    lin = vec3<f32>(cstDecodeSLog3(rgb.r), cstDecodeSLog3(rgb.g), cstDecodeSLog3(rgb.b));
  } else if (transferId == 6) {
    lin = vec3<f32>(cstDecodeDLogM(rgb.r), cstDecodeDLogM(rgb.g), cstDecodeDLogM(rgb.b));
  } else if (transferId == 7) {
    lin = vec3<f32>(cstDecodeCLog3(rgb.r), cstDecodeCLog3(rgb.g), cstDecodeCLog3(rgb.b));
  } else {
    lin = max(rgb, vec3<f32>(0.0));
  }
  var b = gamutMat * lin;
  let y = max(0.0, hypitRec709Luma(b));
  let minC = min(b.r, min(b.g, b.b));
  if (minC < 0.0 && y > 1e-6) {
    let s = y / (y - minC);
    b = vec3<f32>(y) + (b - vec3<f32>(y)) * s;
  }
  return max(b, vec3<f32>(0.0));
}
fn cstApply(rgb: vec3<f32>, transferId: i32, gamutMat: mat3x3<f32>) -> vec3<f32> {
  var b = cstDecodeToLinear(rgb, transferId, gamutMat);
  let y = max(0.0, hypitRec709Luma(b));
  if (transferId >= 2 && transferId <= 7 && y > 0.75) {
    let t = (y - 0.75) / 0.25;
    let yOut = 0.75 + 0.25 * (t / (1.0 + t));
    b = b * (yOut / y);
  }
  let yAfter = clamp(hypitRec709Luma(b), 0.0, 1.0);
  let maxC = max(b.r, max(b.g, b.b));
  if (maxC > 1.0 && maxC > yAfter + 1e-6) {
    let s = (1.0 - yAfter) / (maxC - yAfter);
    b = vec3<f32>(yAfter) + (b - vec3<f32>(yAfter)) * s;
  }
  return hypitLinearToSrgb(b);
}
`;

export const WGSL_OKLAB_HELPERS = `
fn hypitLinearSrgbToOklab(rgb: vec3<f32>) -> vec3<f32> {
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

fn hypitOklabToLinearSrgb(lab: vec3<f32>) -> vec3<f32> {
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
`;

/** Requires `WGSL_SRGB_COLOR_HELPERS` in the same module. */
export const WGSL_VIDEO_UV_HELPERS = `
fn rotateNormUv(v_uv: vec2<f32>, rotDeg: i32) -> vec2<f32> {
  if (rotDeg == 90) { return vec2<f32>(v_uv.y, 1.0 - v_uv.x); }
  if (rotDeg == 180) { return vec2<f32>(1.0 - v_uv.x, 1.0 - v_uv.y); }
  if (rotDeg == 270) { return vec2<f32>(1.0 - v_uv.y, v_uv.x); }
  return v_uv;
}

fn undoBt709AppleRgb(rgb: vec3<f32>) -> vec3<f32> {
  let lin = hypitSrgbToLinear(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
  return pow(max(lin, vec3<f32>(0.0)), vec3<f32>(1.0 / 1.9609375));
}
`;

/** Requires `WGSL_SRGB_COLOR_HELPERS` in the same module. */
export const WGSL_VIGNETTE_GRAIN_HELPERS = `
fn applyVignette(rgb: vec3<f32>, amount: f32, vigTarget: f32, sigPos: vec2<f32>, refRect: vec4<f32>) -> vec3<f32> {
  if (amount <= 0.0) { return rgb; }
  let norm = 2.0 * (sigPos - refRect.xy) / refRect.zw - vec2<f32>(1.0);
  let dist = length(norm) * 0.7071067811865476;
  let blend = amount * smoothstep(0.4, 1.0, dist);
  let mixed = mix(rgb, vec3<f32>(vigTarget), blend);
  return select(mixed, max(rgb, mixed), vigTarget >= 0.5);
}

fn hashFilmGrain(x: u32, seed: u32) -> f32 {
  var h = (x * 0x1f123bb5u) ^ seed;
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  h = h ^ (h >> 16u);
  return (f32(h) / 4294967295.0) * 2.0 - 1.0;
}

fn applyFilmGrain(rgb: vec3<f32>, amount: f32, sigPos: vec2<f32>, grainScale: f32, grainSeed: u32, isLinear: bool) -> vec3<f32> {
  let rowSeed = grainSeed ^ (u32(i32(floor(sigPos.y * grainScale))) * 0x94d049bbu);
  let sampleNoise = hashFilmGrain(u32(i32(floor(sigPos.x * grainScale))), rowSeed);
  if (isLinear) {
    let clamped = min(max(rgb, vec3<f32>(0.0)), vec3<f32>(1.0));
    let hdrExcess = max(rgb - vec3<f32>(1.0), vec3<f32>(0.0));
    let sdrSrgb = hypitLinearToSrgbUnclamped(clamped);
    let y = hypitRec709Luma(sdrSrgb);
    // Luminance-responsive filmic envelope: peaks in shadows/midtones, tapers smoothly at pure black & HDR speculars.
    let peak = max(rgb.r, max(rgb.g, rgb.b));
    let hdrTaper = 1.0 / (1.0 + max(peak - 1.0, 0.0) * 2.0);
    let env = smoothstep(0.0, 0.10, y) * (1.0 - 0.85 * smoothstep(0.75, 1.0, y)) * hdrTaper;
    let grained = clamp(sdrSrgb + vec3<f32>(amount * env * sampleNoise), vec3<f32>(0.0), vec3<f32>(1.0));
    return hypitSrgbToLinear(grained) + hdrExcess;
  }
  let y = hypitRec709Luma(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
  let env = smoothstep(0.0, 0.10, y) * (1.0 - 0.85 * smoothstep(0.75, 1.0, y));
  return rgb + vec3<f32>(amount * env * sampleNoise);
}
`;

/** Interleaved gradient noise shared by display dither and `WGSL_NOISE_HELPERS`. */
const WGSL_IGN_HELPER = `
fn hypitIgn(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}
`;

/**
 * Single authoritative WGSL Output Finishing library (`Display Transform -> OETF -> Spatial TPDF Dither`).
 * Shared across all display, WebCodecs canvas, still, and Sink B output pack paths.
 */
export const WGSL_OUTPUT_FINISH_HELPERS = `${WGSL_SRGB_COLOR_HELPERS}${WGSL_IGN_HELPER}
fn finishFilmic(c: vec3<f32>) -> vec3<f32> {
  // Stephen Hill fitted ACES RRT+ODT anchored at 18% middle gray (0.18 -> ~0.178 linear).
  let acesIn = mat3x3<f32>(
    vec3<f32>(0.59719, 0.07600, 0.02840),
    vec3<f32>(0.35458, 0.90834, 0.13383),
    vec3<f32>(0.04823, 0.01566, 0.83777),
  );
  let acesOut = mat3x3<f32>(
    vec3<f32>( 1.60475, -0.10208, -0.00327),
    vec3<f32>(-0.53108,  1.10813, -0.07276),
    vec3<f32>(-0.07367, -0.00605,  1.07602),
  );
  let v = max(acesIn * (c * 1.45), vec3<f32>(0.0));
  let a = v * (v + vec3<f32>(0.0245786)) - vec3<f32>(0.000090537);
  let b = v * (0.983729 * v + vec3<f32>(0.4329510)) + vec3<f32>(0.238081);
  return clamp(acesOut * (a / b), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn finishAgx(c: vec3<f32>) -> vec3<f32> {
  // Canonical AgX view transform (Blender 4 / Troy Sobotka): inset pulls wide-gamut & bright chroma
  // inward before log2 contrast curve, then outset restores midtone chroma while highlights desaturate cleanly.
  let agxInset = mat3x3<f32>(
    vec3<f32>(0.842479062253094,  0.0423282422610123, 0.0423756549057051),
    vec3<f32>(0.0784335999999992, 0.878468636469772,  0.0784336),
    vec3<f32>(0.0792237451477643, 0.0791661274605434, 0.879142973793104),
  );
  let agxOutset = mat3x3<f32>(
    vec3<f32>( 1.19687900512017,   -0.0528968517574562, -0.0529716355144438),
    vec3<f32>(-0.0980208811401368,  1.15190312990417,   -0.0980434501171241),
    vec3<f32>(-0.0990297440797205, -0.0989611768448433,  1.15107367264116),
  );
  let minEv = -12.47393;
  let maxEv = 4.026069;
  let inset = max(agxInset * c, vec3<f32>(1e-10));
  let x = clamp((log2(inset) - vec3<f32>(minEv)) / (maxEv - minEv), vec3<f32>(0.0), vec3<f32>(1.0));
  let x2 = x * x;
  let x4 = x2 * x2;
  let curved = 15.5 * x4 * x2
    - 40.14 * x4 * x
    + 31.96 * x4
    - 6.868 * x2 * x
    + 0.4298 * x2
    + 0.1191 * x
    - 0.00232;
  let outSrgb22 = clamp(agxOutset * curved, vec3<f32>(0.0), vec3<f32>(1.0));
  return pow(outSrgb22, vec3<f32>(2.2));
}

fn finishDither(encoded: vec3<f32>, pos: vec2<f32>, ditherStep: f32) -> vec3<f32> {
  if (ditherStep <= 0.0) { return encoded; }
  // Zero-mean spatial triangular PDF (TPDF) in [-ditherStep, +ditherStep]; deterministic & static-reuse safe.
  let tpdf = (hypitIgn(pos) - hypitIgn(pos + vec2<f32>(17.0, 31.0))) * ditherStep;
  let mask = step(vec3<f32>(1e-6), encoded) * step(encoded, vec3<f32>(1.0 - 1e-6));
  return clamp(encoded + vec3<f32>(tpdf) * mask, vec3<f32>(0.0), vec3<f32>(1.0));
}

fn finishDisplayOutput(
  rgbIn: vec3<f32>,
  encodeSrgb: bool,
  displayTransform: i32,
  pos: vec2<f32>,
  ditherStep: f32,
) -> vec3<f32> {
  var rgb = rgbIn;
  if (encodeSrgb) {
    if (displayTransform == 1) {
      rgb = finishFilmic(rgb);
    } else if (displayTransform == 2) {
      rgb = finishAgx(rgb);
    } else {
      rgb = clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0));
    }
    rgb = hypitLinearToSrgb(rgb);
  } else {
    rgb = clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  return finishDither(rgb, pos, ditherStep);
}

fn finishPackedRgba(
  fg: vec4<f32>,
  bgRgba: vec4<f32>,
  alphaMode: i32,
  encodeSrgb: bool,
  displayTransform: i32,
  pos: vec2<f32>,
  ditherStep: f32,
) -> vec4<f32> {
  let comp = fg + bgRgba * (1.0 - fg.a);
  if (alphaMode <= 0) {
    let rgb = finishDisplayOutput(comp.rgb, encodeSrgb, displayTransform, pos, ditherStep);
    return vec4<f32>(rgb, 1.0);
  }
  let a = clamp(comp.a, 0.0, 1.0);
  let posRgb = max(comp.rgb, vec3<f32>(0.0));
  let peak = max(posRgb.r, max(posRgb.g, posRgb.b));
  if (peak <= a + 1e-6) {
    let rawStraight = select(vec3<f32>(0.0), posRgb / max(a, 1e-6), a > 1e-6);
    let straight = finishDisplayOutput(rawStraight, encodeSrgb, displayTransform, pos, ditherStep);
    return select(vec4<f32>(straight, a), vec4<f32>(straight * a, a), alphaMode == 2);
  }
  let covSrgb = select(
    vec3<f32>(0.0),
    finishDisplayOutput(min(posRgb, vec3<f32>(a)) / max(a, 1e-6), encodeSrgb, displayTransform, pos, ditherStep) * a,
    a > 1e-6,
  );
  let totalSrgb = finishDisplayOutput(posRgb, encodeSrgb, displayTransform, pos, ditherStep);
  let glowT = clamp((peak - a) / max(peak, 1e-6), 0.0, 1.0);
  let premulOut = covSrgb + max(totalSrgb - covSrgb, vec3<f32>(0.0)) * glowT;
  let outA = clamp(max(a, max(premulOut.r, max(premulOut.g, premulOut.b))), 0.0, 1.0);
  if (alphaMode == 2) {
    return vec4<f32>(min(premulOut, vec3<f32>(outA)), outA);
  }
  let straightOut = select(vec3<f32>(0.0), clamp(premulOut / max(outA, 1e-6), vec3<f32>(0.0), vec3<f32>(1.0)), outA > 1e-6);
  return vec4<f32>(straightOut, outA);
}
`;

export const WGSL_NOISE_HELPERS = `${WGSL_IGN_HELPER}
fn hypitHash12(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += vec3<f32>(dot(p3, p3.yzx + vec3<f32>(33.33)));
  return fract((p3.x + p3.y) * p3.z);
}

fn hypitHash22(p: vec2<f32>) -> vec2<f32> {
  var p3 = fract(vec3<f32>(p.xyx) * vec3<f32>(0.1031, 0.1030, 0.0973));
  p3 += vec3<f32>(dot(p3, p3.yzx + vec3<f32>(33.33)));
  return fract((p3.xx + p3.yz) * p3.zy);
}
`;

/** Median of 9 samples via partial selection sort (optical-flow outlier rejection, depth-map cleanup). */
export const WGSL_MEDIAN_HELPERS = `
fn hypitMedian9(arr: array<f32, 9>) -> f32 {
  var v = arr;
  for (var i: i32 = 0; i < 5; i = i + 1) {
    var minIdx = i;
    for (var j: i32 = i + 1; j < 9; j = j + 1) {
      if (v[j] < v[minIdx]) { minIdx = j; }
    }
    let tmp = v[i];
    v[i] = v[minIdx];
    v[minIdx] = tmp;
  }
  return v[4];
}
`;

/**
 * Depth-map nearness decode (`1.0` nearest foreground, `0.0` farthest background).
 * - `hypitDecodeDepthMap`: `encoding` 0 = auto per pixel, 1 = 17-point matplotlib inferno polyline in
 *   normalized sRGB (verified against `lucataco/depth-anything-video`), 2 = grayscale inverse depth.
 * - `hypitDepthAovNearness`: 3D `<space>` depth AOV sample to `(nearness, valid)`.
 *
 * Requires `WGSL_SRGB_COLOR_HELPERS`.
 */
export const WGSL_DEPTH_HELPERS = `
fn hypitDecodeDepthMap(sample: vec4<f32>, encoding: f32, invert: f32) -> f32 {
  let rgb = clamp(select(vec3<f32>(0.0), sample.rgb / max(sample.a, 1e-4), sample.a > 1e-4), vec3<f32>(0.0), vec3<f32>(1.0));
  let luma = hypitRec709Luma(rgb);
  var raw = luma;
  if (encoding < 1.5) {
    var lut = array<vec3<f32>, 17>(
      vec3<f32>(0.001462, 0.000466, 0.013866),
      vec3<f32>(0.050383, 0.029803, 0.162165),
      vec3<f32>(0.145759, 0.044576, 0.330378),
      vec3<f32>(0.258234, 0.038571, 0.406485),
      vec3<f32>(0.362553, 0.070677, 0.431954),
      vec3<f32>(0.467199, 0.111200, 0.427254),
      vec3<f32>(0.573107, 0.145912, 0.402904),
      vec3<f32>(0.678489, 0.184611, 0.360000),
      vec3<f32>(0.777967, 0.236712, 0.300592),
      vec3<f32>(0.865006, 0.316822, 0.226055),
      vec3<f32>(0.931797, 0.415006, 0.142290),
      vec3<f32>(0.972153, 0.528416, 0.053863),
      vec3<f32>(0.987622, 0.645320, 0.039886),
      vec3<f32>(0.980032, 0.766402, 0.159254),
      vec3<f32>(0.952995, 0.881010, 0.349120),
      vec3<f32>(0.956052, 0.967262, 0.548400),
      vec3<f32>(0.988362, 0.998364, 0.644924)
    );
    var bestD2 = 1e9;
    var bestT = 0.0;
    for (var i: i32 = 0; i < 16; i = i + 1) {
      let a = lut[i];
      let b1 = lut[i + 1];
      let ab = b1 - a;
      let ap = rgb - a;
      let denom = max(dot(ab, ab), 1e-6);
      let f = clamp(dot(ap, ab) / denom, 0.0, 1.0);
      let diff = ap - ab * f;
      let d2 = dot(diff, diff);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestT = (f32(i) + f) * 0.0625;
      }
    }
    if (encoding > 0.5) {
      raw = bestT;
    } else {
      let chroma = max(rgb.r, max(rgb.g, rgb.b)) - min(rgb.r, min(rgb.g, rgb.b));
      let useInf = smoothstep(0.025, 0.08, chroma);
      raw = mix(luma, bestT, useInf);
    }
  }
  return select(raw, 1.0 - raw, invert > 0.5);
}

fn hypitDepthAovNearness(aov: vec4<f32>, invert: f32) -> vec2<f32> {
  if (aov.z < 0.5) { return vec2<f32>(0.0, 0.0); }
  let nearness = clamp(1.0 - aov.y, 0.0, 1.0);
  return vec2<f32>(select(nearness, 1.0 - nearness, invert > 0.5), 1.0);
}
`;

const SRGB_USAGE_RE = /\b(?:hypitSrgbToLinear|hypitLinearToSrgb|hypitLinearToSrgbUnclamped|hypitSrgbToLinearSigned|hypitLinearToSrgbSigned|hypitRec709Luma|hypitRec709Weights)\b/u;
const OKLAB_USAGE_RE = /\b(?:hypitLinearSrgbToOklab|hypitOklabToLinearSrgb)\b/u;
const VIDEO_UV_USAGE_RE = /\b(?:rotateNormUv|undoBt709AppleRgb)\b/u;
const VIGNETTE_GRAIN_USAGE_RE = /\b(?:applyVignette|hashFilmGrain|applyFilmGrain)\b/u;
const NOISE_USAGE_RE = /\b(?:hypitIgn|hypitHash12|hypitHash22)\b/u;
const MEDIAN_USAGE_RE = /\bhypitMedian9\b/u;
const DEPTH_USAGE_RE = /\b(?:hypitDecodeDepthMap|hypitDepthAovNearness)\b/u;

/**
 * On-demand WGSL common prelude injector for official and user-authored custom shaders.
 * Emits only the helper blocks actually referenced by non-comment code in `source`
 * so shader compilation stays minimal.
 */
export function wgslCommonPreludeForSource(source: string): string {
  const stripped = stripWgslComments(source);
  const needsVideoUv = VIDEO_UV_USAGE_RE.test(stripped);
  const needsVignetteGrain = VIGNETTE_GRAIN_USAGE_RE.test(stripped);
  const needsDepth = DEPTH_USAGE_RE.test(stripped);
  const needsSrgb = needsVideoUv || needsVignetteGrain || needsDepth || SRGB_USAGE_RE.test(stripped);
  const needsOklab = OKLAB_USAGE_RE.test(stripped);
  const needsNoise = NOISE_USAGE_RE.test(stripped);
  const needsMedian = MEDIAN_USAGE_RE.test(stripped);
  let prelude = "";
  if (needsSrgb) prelude += WGSL_SRGB_COLOR_HELPERS;
  if (needsOklab) prelude += WGSL_OKLAB_HELPERS;
  if (needsVideoUv) prelude += WGSL_VIDEO_UV_HELPERS;
  if (needsVignetteGrain) prelude += WGSL_VIGNETTE_GRAIN_HELPERS;
  if (needsNoise) prelude += WGSL_NOISE_HELPERS;
  if (needsMedian) prelude += WGSL_MEDIAN_HELPERS;
  if (needsDepth) prelude += WGSL_DEPTH_HELPERS;
  return prelude;
}
