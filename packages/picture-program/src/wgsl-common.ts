import { WGSL_SRGB_COLOR_HELPERS } from "@hypit/media";

/**
 * Single authoritative WGSL common utility library for `@hypit/picture-program`, official operator
 * packs, and user custom WGSL shaders:
 * - IEC 61966-2-1 sRGB EOTF/OETF + signed EOTF/OETF + Rec.709 luminance (`WGSL_SRGB_COLOR_HELPERS`)
 * - OKLab <-> linear sRGB perceptual color transforms (`WGSL_OKLAB_HELPERS`)
 * - Video UV rotation & Apple BT.709 transfer undo (`WGSL_VIDEO_UV_HELPERS`)
 * - Radial vignette & filmic luminance-responsive grain (`WGSL_VIGNETTE_GRAIN_HELPERS`)
 * - Display finishing (`Filmic` / `AgX` / sRGB OETF / TPDF dither, `WGSL_OUTPUT_FINISH_HELPERS`)
 */

export { WGSL_SRGB_COLOR_HELPERS };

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
  return mix(rgb, vec3<f32>(vigTarget), blend);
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

/**
 * Single authoritative WGSL Output Finishing library (`Display Transform -> OETF -> Spatial TPDF Dither`).
 * Shared across all display, WebCodecs canvas, still, and Sink B output pack paths.
 */
export const WGSL_OUTPUT_FINISH_HELPERS = `${WGSL_SRGB_COLOR_HELPERS}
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

fn finishIgn(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}

fn finishDither(encoded: vec3<f32>, pos: vec2<f32>, ditherStep: f32) -> vec3<f32> {
  if (ditherStep <= 0.0) { return encoded; }
  // Zero-mean spatial triangular PDF (TPDF) in [-ditherStep, +ditherStep]; deterministic & static-reuse safe.
  let tpdf = (finishIgn(pos) - finishIgn(pos + vec2<f32>(17.0, 31.0))) * ditherStep;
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
`;

const SRGB_USAGE_RE = /\b(?:hypitSrgbToLinear|hypitLinearToSrgb|hypitLinearToSrgbUnclamped|hypitSrgbToLinearSigned|hypitLinearToSrgbSigned|hypitRec709Luma)\b/u;
const OKLAB_USAGE_RE = /\b(?:hypitLinearSrgbToOklab|hypitOklabToLinearSrgb)\b/u;
const VIDEO_UV_USAGE_RE = /\b(?:rotateNormUv|undoBt709AppleRgb)\b/u;
const VIGNETTE_GRAIN_USAGE_RE = /\b(?:applyVignette|hashFilmGrain|applyFilmGrain)\b/u;

/**
 * On-demand WGSL common prelude injector for official and user-authored custom shaders.
 * Emits only the helper blocks actually referenced by `source` so shader compilation stays minimal.
 */
export function wgslCommonPreludeForSource(source: string): string {
  const needsVideoUv = VIDEO_UV_USAGE_RE.test(source);
  const needsVignetteGrain = VIGNETTE_GRAIN_USAGE_RE.test(source);
  const needsSrgb = needsVideoUv || needsVignetteGrain || SRGB_USAGE_RE.test(source);
  const needsOklab = OKLAB_USAGE_RE.test(source);
  let prelude = "";
  if (needsSrgb) prelude += WGSL_SRGB_COLOR_HELPERS;
  if (needsOklab) prelude += WGSL_OKLAB_HELPERS;
  if (needsVideoUv) prelude += WGSL_VIDEO_UV_HELPERS;
  if (needsVignetteGrain) prelude += WGSL_VIGNETTE_GRAIN_HELPERS;
  return prelude;
}
