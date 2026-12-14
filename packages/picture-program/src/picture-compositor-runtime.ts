import { PICTURE_GAUSSIAN_BLUR } from "./gpu-compositor.js";
import { rgbCorrectionRuntime, rgbCorrectionShader } from "./rgb-correction-runtime.js";

const PATH_MASK_AA_MARGIN_PX = 2;
const PATH_MASK_EXPANSION_EPSILON_PX = 0.05;
const PATH_MASK_OPACITY_EPSILON = 1e-4;

const wgslBlitCommon = `
struct BlitUniforms {
  mvp: mat4x4<f32>,
  quadRect: vec4<f32>,
  uvRect: vec4<f32>,
  clipRect: vec4<f32>,
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: BlitUniforms;
@group(0) @binding(1) var samp: sampler;

struct BlitOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) localPos: vec2<f32>,
};

@vertex fn vs_blit(@builtin(vertex_index) vid: u32) -> BlitOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0)
  );
  let c = corners[vid];
  let pos = u.quadRect.xy + c * u.quadRect.zw;
  var rc = c;
  let rot = i32(round(u.params.y));
  if (rot == 1) { rc = vec2<f32>(c.y, 1.0 - c.x); }
  else if (rot == 2) { rc = vec2<f32>(1.0 - c.x, 1.0 - c.y); }
  else if (rot == 3) { rc = vec2<f32>(1.0 - c.y, c.x); }
  var out: BlitOut;
  out.pos = u.mvp * vec4<f32>(pos, 0.0, 1.0);
  out.uv = mix(u.uvRect.xy, u.uvRect.zw, rc);
  out.localPos = pos;
  return out;
}
`;

const wgslBlit2dSource = `${wgslBlitCommon}
@group(0) @binding(2) var tex: texture_2d<f32>;

@fragment fn fs_blit(in: BlitOut) -> @location(0) vec4<f32> {
  var mask = 1.0;
  if (u.params.z > 0.5) {
    if (u.params.w > 0.0) {
      let halfSize = (u.clipRect.zw - u.clipRect.xy) * 0.5;
      let center = (u.clipRect.xy + u.clipRect.zw) * 0.5;
      let r = clamp(u.params.w, 0.0, min(halfSize.x, halfSize.y));
      let q = abs(in.localPos - center) - (halfSize - vec2<f32>(r));
      let d = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - r;
      let px = max(1e-6, max(fwidth(in.localPos.x), fwidth(in.localPos.y)));
      mask = 1.0 - smoothstep(-0.5 * px, 0.5 * px, d);
    } else if (in.localPos.x < u.clipRect.x || in.localPos.y < u.clipRect.y
      || in.localPos.x > u.clipRect.z || in.localPos.y > u.clipRect.w) {
      discard;
    }
  }
  if (mask <= 0.0) { discard; }
  return textureSampleLevel(tex, samp, in.uv, 0.0) * (u.params.x * mask);
}
`;

const wgslFullscreenVertex = `
struct FullOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex fn vs_full(@builtin(vertex_index) vid: u32) -> FullOut {
  let corner = vec2<f32>(f32((vid << 1u) & 2u), f32(vid & 2u));
  var out: FullOut;
  out.pos = vec4<f32>(corner.x * 2.0 - 1.0, 1.0 - corner.y * 2.0, 0.0, 1.0);
  out.uv = corner;
  return out;
}
`;

const wgslVideoNormCommon = `${wgslFullscreenVertex}
struct VideoNormUniforms {
  row0: vec4<f32>,
  row1: vec4<f32>,
  row2: vec4<f32>,
  offset: vec4<f32>,
  params: vec4<f32>, // x: rotDeg (0/90/180/270), y: useColorRemap, z: forceOpaque, w: undoBt709Apple
};
@group(0) @binding(0) var<uniform> u: VideoNormUniforms;
@group(0) @binding(1) var samp: sampler;

fn rotatedVideoUv(v_uv: vec2<f32>, rotDeg: i32) -> vec2<f32> {
  if (rotDeg == 90) { return vec2<f32>(v_uv.y, 1.0 - v_uv.x); }
  if (rotDeg == 180) { return vec2<f32>(1.0 - v_uv.x, 1.0 - v_uv.y); }
  if (rotDeg == 270) { return vec2<f32>(1.0 - v_uv.y, v_uv.x); }
  return v_uv;
}

fn applyVideoColorRemap(rgb: vec3<f32>) -> vec3<f32> {
  let mapped = vec3<f32>(dot(u.row0.xyz, rgb), dot(u.row1.xyz, rgb), dot(u.row2.xyz, rgb)) + u.offset.xyz;
  return clamp(mapped, vec3<f32>(0.0), vec3<f32>(1.0));
}
`;

const wgslVideoNorm2dSource = `${wgslVideoNormCommon}
@group(0) @binding(2) var tex: texture_2d<f32>;

@fragment fn fs_video_norm(in: FullOut) -> @location(0) vec4<f32> {
  let uv = rotatedVideoUv(in.uv, i32(round(u.params.x)));
  let px = textureSampleLevel(tex, samp, uv, 0.0);
  if (u.params.z > 0.5) {
    var rgb = px.rgb;
    if (u.params.y > 0.5) { rgb = applyVideoColorRemap(rgb); }
    return vec4<f32>(rgb, 1.0);
  }
  let a = px.a;
  var straight = select(vec3<f32>(0.0), clamp(px.rgb / max(a, 1e-6), vec3<f32>(0.0), vec3<f32>(1.0)), a > 1e-6);
  if (u.params.y > 0.5) { straight = applyVideoColorRemap(straight); }
  return vec4<f32>(straight * a, a);
}
`;

const wgslBlendSource = `${wgslFullscreenVertex}
struct BlendUniforms {
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: BlendUniforms;
@group(0) @binding(1) var u_dst: texture_2d<f32>;
@group(0) @binding(2) var u_src: texture_2d<f32>;

fn blendHardLight(b: vec3<f32>, s: vec3<f32>) -> vec3<f32> {
  return mix(2.0 * b * s, vec3<f32>(1.0) - 2.0 * (vec3<f32>(1.0) - b) * (vec3<f32>(1.0) - s), step(vec3<f32>(0.5), s));
}

fn blendSoftLight(b: vec3<f32>, s: vec3<f32>) -> vec3<f32> {
  let d = select(sqrt(max(b, vec3<f32>(0.0))), ((16.0 * b - 12.0) * b + 4.0) * b, b <= vec3<f32>(0.25));
  return mix(b - (vec3<f32>(1.0) - 2.0 * s) * b * (vec3<f32>(1.0) - b), b + (2.0 * s - vec3<f32>(1.0)) * (d - b), step(vec3<f32>(0.5), s));
}

fn hslLum(c: vec3<f32>) -> f32 { return dot(c, vec3<f32>(0.3, 0.59, 0.11)); }
fn hslSat(c: vec3<f32>) -> f32 { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
fn hslClipColor(cIn: vec3<f32>) -> vec3<f32> {
  var c = cIn;
  let l = hslLum(c);
  let n = min(c.r, min(c.g, c.b));
  let x = max(c.r, max(c.g, c.b));
  if (n < 0.0) { c = vec3<f32>(l) + ((c - vec3<f32>(l)) * l) / max(l - n, 1e-6); }
  if (x > 1.0) { c = vec3<f32>(l) + ((c - vec3<f32>(l)) * (1.0 - l)) / max(x - l, 1e-6); }
  return clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
}
fn hslSetLum(c: vec3<f32>, l: f32) -> vec3<f32> {
  return hslClipColor(c + vec3<f32>(l - hslLum(c)));
}
fn hslSetSat(c: vec3<f32>, s: f32) -> vec3<f32> {
  let cMin = min(c.r, min(c.g, c.b));
  let cMax = max(c.r, max(c.g, c.b));
  let delta = cMax - cMin;
  if (delta <= 1e-6) { return vec3<f32>(0.0); }
  return ((c - vec3<f32>(cMin)) * s) / delta;
}

@fragment fn fs_blend(in: FullOut) -> @location(0) vec4<f32> {
  let p = vec2<i32>(in.pos.xy);
  let dst = textureLoad(u_dst, p, 0);
  let src = textureLoad(u_src, p, 0) * u.params.y;
  let sa = src.a;
  let da = dst.a;
  let mode = i32(round(u.params.x));

  if (mode == 14) {
    return clamp(src * da + dst * (1.0 - sa), vec4<f32>(0.0), vec4<f32>(1.0));
  }
  if (mode == 15) {
    return clamp(dst * sa, vec4<f32>(0.0), vec4<f32>(1.0));
  }
  if (mode == 16) {
    return clamp(dst * (1.0 - sa), vec4<f32>(0.0), vec4<f32>(1.0));
  }
  if (mode == 17) {
    let m = clamp(dot(src.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    return clamp(dst * m, vec4<f32>(0.0), vec4<f32>(1.0));
  }
  if (mode == 18) {
    let m = clamp(dot(src.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    return clamp(dst * (1.0 - m), vec4<f32>(0.0), vec4<f32>(1.0));
  }

  if (sa <= 0.0) { return dst; }
  if (mode == 6) {
    return vec4<f32>(clamp(dst.rgb + src.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(da + sa - da * sa, 0.0, 1.0));
  }
  let sRgb = clamp(src.rgb / max(sa, 1e-6), vec3<f32>(0.0), vec3<f32>(1.0));
  let dRgb = select(vec3<f32>(0.0), clamp(dst.rgb / max(da, 1e-6), vec3<f32>(0.0), vec3<f32>(1.0)), da > 0.0);
  var b = sRgb;
  if (mode == 1) { b = dRgb * sRgb; }
  else if (mode == 2) { b = dRgb + sRgb - dRgb * sRgb; }
  else if (mode == 3) { b = blendHardLight(sRgb, dRgb); }
  else if (mode == 4) { b = min(dRgb, sRgb); }
  else if (mode == 5) { b = max(dRgb, sRgb); }
  else if (mode == 7) { b = abs(dRgb - sRgb); }
  else if (mode == 8) { b = blendSoftLight(dRgb, sRgb); }
  else if (mode == 9) { b = blendHardLight(dRgb, sRgb); }
  else if (mode == 10) { b = hslSetLum(hslSetSat(sRgb, hslSat(dRgb)), hslLum(dRgb)); }
  else if (mode == 11) { b = hslSetLum(hslSetSat(dRgb, hslSat(sRgb)), hslLum(dRgb)); }
  else if (mode == 12) { b = hslSetLum(sRgb, hslLum(dRgb)); }
  else if (mode == 13) { b = hslSetLum(dRgb, hslLum(sRgb)); }
  let outA = sa + da * (1.0 - sa);
  let outRgb = (1.0 - da) * src.rgb + (1.0 - sa) * dst.rgb + sa * da * b;
  return vec4<f32>(clamp(outRgb, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(outA, 0.0, 1.0));
}
`;

const wgslMatteSource = `${wgslFullscreenVertex}
struct MatteUniforms {
  params: vec4<f32>, // x: mode (1=luma), y: invert, z: opacity, w: 0
};
@group(0) @binding(0) var<uniform> u: MatteUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_content: texture_2d<f32>;
@group(0) @binding(3) var u_matte: texture_2d<f32>;

@fragment fn fs_matte(in: FullOut) -> @location(0) vec4<f32> {
  let content = textureSampleLevel(u_content, samp, in.uv, 0.0);
  let matte = textureSampleLevel(u_matte, samp, in.uv, 0.0);
  var m = matte.a;
  if (u.params.x > 0.5) {
    let rgb = select(vec3<f32>(0.0), matte.rgb / max(matte.a, 1e-6), matte.a > 1e-6);
    m = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722)) * matte.a;
  }
  m = clamp(m * u.params.z, 0.0, 1.0);
  if (u.params.y > 0.5) { m = 1.0 - m; }
  return content * m;
}
`;

const wgslAlphaMixSource = `${wgslFullscreenVertex}
struct MatteUniforms {
  params: vec4<f32>, // x: mode (1=luma), y: invert, z: opacity, w: 0
};
@group(0) @binding(0) var<uniform> u: MatteUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_content: texture_2d<f32>;
@group(0) @binding(3) var u_effect: texture_2d<f32>;
@group(0) @binding(4) var u_matte: texture_2d<f32>;

@fragment fn fs_alpha_mix(in: FullOut) -> @location(0) vec4<f32> {
  let content = textureSampleLevel(u_content, samp, in.uv, 0.0);
  let effect = textureSampleLevel(u_effect, samp, in.uv, 0.0);
  let matte = textureSampleLevel(u_matte, samp, in.uv, 0.0);
  var m = matte.a;
  if (u.params.x > 0.5) {
    let rgb = select(vec3<f32>(0.0), matte.rgb / max(matte.a, 1e-6), matte.a > 1e-6);
    m = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722)) * matte.a;
  }
  m = clamp(m * u.params.z, 0.0, 1.0);
  if (u.params.y > 0.5) { m = 1.0 - m; }
  return mix(content, effect, m);
}
`;

const wgslGaussianBlurSource = `${wgslFullscreenVertex}
struct GaussianBlurUniforms {
  dirSigmaDensity: vec4<f32>, // xy: dir, z: sigma, w: density
  regionOpacityMode: vec4<f32>, // xy: regionSize, z: opacity, w: channelMode (0=rgba, 1=alpha, 2=luma) + edgeZero*4
};
@group(0) @binding(0) var<uniform> u: GaussianBlurUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_src: texture_2d<f32>;

fn sampleScalarBlur(uv: vec2<f32>, channelMode: i32, edgeZero: bool) -> f32 {
  if (edgeZero && (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0)) { return 0.0; }
  let px = textureSampleLevel(u_src, samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  if (channelMode == 2) {
    let rgb = select(vec3<f32>(0.0), px.rgb / max(px.a, 1e-6), px.a > 1e-6);
    return dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722)) * px.a;
  }
  return px.a;
}

@fragment fn fs_gaussian_blur(in: FullOut) -> @location(0) vec4<f32> {
  let sigma = u.dirSigmaDensity.z;
  let opacity = u.regionOpacityMode.z;
  let modeBits = i32(round(u.regionOpacityMode.w));
  let channelMode = modeBits & 3;
  let edgeZero = (modeBits & 4) != 0;

  if (channelMode == 0) {
    if (sigma <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
      return textureSampleLevel(u_src, samp, in.uv, 0.0) * opacity;
    }
    let maxRadius = sigma * ${PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier}.0;
    let taps = clamp(i32(ceil(maxRadius * max(u.dirSigmaDensity.w, ${PICTURE_GAUSSIAN_BLUR.minDensity}))), 1, ${PICTURE_GAUSSIAN_BLUR.maxTaps});
    let stepPx = maxRadius / f32(taps);
    let invSigma2 = 1.0 / (sigma * sigma);
    let axisScale = u.dirSigmaDensity.xy / max(u.regionOpacityMode.xy, vec2<f32>(1.0));
    var acc = textureSampleLevel(u_src, samp, in.uv, 0.0);
    var wSum = 1.0;
    if (!edgeZero) {
      var g = 1.0;
      var gStep = exp(-0.5 * stepPx * stepPx * invSigma2);
      let gStep2 = gStep * gStep;
      for (var i: i32 = 1; i <= ${PICTURE_GAUSSIAN_BLUR.maxTaps}; i += 2) {
        if (i > taps) { break; }
        g *= gStep; gStep *= gStep2;
        let w1 = g;
        let d1 = stepPx * f32(i);
        if (i + 1 <= taps) {
          g *= gStep; gStep *= gStep2;
          let w2 = g;
          let d2 = stepPx * f32(i + 1);
          let wPair = w1 + w2;
          let off = axisScale * ((d1 * w1 + d2 * w2) / max(wPair, 1e-6));
          let s1 = textureSampleLevel(u_src, samp, clamp(in.uv + off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
          let s2 = textureSampleLevel(u_src, samp, clamp(in.uv - off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
          acc += (s1 + s2) * wPair;
          wSum += 2.0 * wPair;
        } else {
          let off = axisScale * d1;
          let s1 = textureSampleLevel(u_src, samp, clamp(in.uv + off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
          let s2 = textureSampleLevel(u_src, samp, clamp(in.uv - off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
          acc += (s1 + s2) * w1;
          wSum += 2.0 * w1;
        }
      }
    } else {
      for (var i: i32 = 1; i <= ${PICTURE_GAUSSIAN_BLUR.maxTaps}; i += 1) {
        if (i > taps) { break; }
        let d = stepPx * f32(i);
        let w = exp(-0.5 * (d * d) * invSigma2);
        let off = axisScale * d;
        let uv1 = in.uv + off;
        let uv2 = in.uv - off;
        let in1 = uv1.x >= 0.0 && uv1.x <= 1.0 && uv1.y >= 0.0 && uv1.y <= 1.0;
        let in2 = uv2.x >= 0.0 && uv2.x <= 1.0 && uv2.y >= 0.0 && uv2.y <= 1.0;
        let s1 = select(vec4<f32>(0.0), textureSampleLevel(u_src, samp, clamp(uv1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0), in1);
        let s2 = select(vec4<f32>(0.0), textureSampleLevel(u_src, samp, clamp(uv2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0), in2);
        acc += (s1 + s2) * w;
        wSum += 2.0 * w;
      }
    }
    return (acc / wSum) * opacity;
  }

  if (sigma <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
    let a = clamp(sampleScalarBlur(in.uv, channelMode, edgeZero) * opacity, 0.0, 1.0);
    return vec4<f32>(a, a, a, a);
  }
  let maxRadius = sigma * ${PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier}.0;
  let taps = clamp(i32(ceil(maxRadius * max(u.dirSigmaDensity.w, ${PICTURE_GAUSSIAN_BLUR.minDensity}))), 1, ${PICTURE_GAUSSIAN_BLUR.maxTaps});
  let stepPx = maxRadius / f32(taps);
  let invSigma2 = 1.0 / (sigma * sigma);
  var acc = sampleScalarBlur(in.uv, channelMode, edgeZero);
  var wSum = 1.0;
  let axisScale = u.dirSigmaDensity.xy / max(u.regionOpacityMode.xy, vec2<f32>(1.0));
  for (var i: i32 = 1; i <= ${PICTURE_GAUSSIAN_BLUR.maxTaps}; i += 1) {
    if (i > taps) { break; }
    let d = stepPx * f32(i);
    let w = exp(-0.5 * (d * d) * invSigma2);
    let off = axisScale * d;
    let a1 = sampleScalarBlur(in.uv + off, channelMode, edgeZero);
    let a2 = sampleScalarBlur(in.uv - off, channelMode, edgeZero);
    acc += (a1 + a2) * w;
    wSum += 2.0 * w;
  }
  let a = clamp((acc / wSum) * opacity, 0.0, 1.0);
  return vec4<f32>(a, a, a, a);
}
`;

const wgslDropShadowCompositeSource = `${wgslFullscreenVertex}
struct DropShadowUniforms {
  colorOpacity: vec4<f32>, // xyz: straight rgb, w: opacity
  offsetRegion: vec4<f32>, // xy: offset, zw: regionSize
};
@group(0) @binding(0) var<uniform> u: DropShadowUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_signal: texture_2d<f32>;
@group(0) @binding(3) var u_blurY: texture_2d<f32>;

@fragment fn fs_drop_shadow_composite(in: FullOut) -> @location(0) vec4<f32> {
  let src = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  let uv = in.uv - u.offsetRegion.xy / max(u.offsetRegion.zw, vec2<f32>(1.0));
  let inBounds = uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0;
  let sa = select(0.0, textureSampleLevel(u_blurY, samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).a * u.colorOpacity.w, inBounds);
  let shadow = vec4<f32>(u.colorOpacity.xyz * sa, sa);
  return src + shadow * (1.0 - src.a);
}
`;

const wgslBorderSource = `${wgslFullscreenVertex}
struct BorderUniforms {
  colorWidth: vec4<f32>,  // xyz: straight rgb, w: width
  region: vec4<f32>,      // xywh
  reference: vec4<f32>,   // xywh
  resolution: vec4<f32>,  // xy: pixel resolution, zw: 0
};
@group(0) @binding(0) var<uniform> u: BorderUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_signal: texture_2d<f32>;

@fragment fn fs_border(in: FullOut) -> @location(0) vec4<f32> {
  let base = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  if (u.colorWidth.w <= 0.0) { return base; }
  let pos = u.region.xy + in.uv * u.region.zw;
  let rel = pos - u.reference.xy;
  let inRef = step(0.0, rel.x) * step(0.0, rel.y) * step(rel.x, u.reference.z) * step(rel.y, u.reference.w);
  let edgeDist = min(min(rel.x, u.reference.z - rel.x), min(rel.y, u.reference.w - rel.y));
  let px = max(u.region.z / max(u.resolution.x, 1.0), u.region.w / max(u.resolution.y, 1.0));
  let borderAlpha = inRef * (1.0 - smoothstep(u.colorWidth.w - 0.5 * px, u.colorWidth.w + 0.5 * px, edgeDist));
  let border = vec4<f32>(u.colorWidth.xyz * borderAlpha, borderAlpha);
  return border + base * (1.0 - borderAlpha);
}
`;

const wgslDissolveSource = `${wgslFullscreenVertex}
struct DissolveUniforms {
  params: vec4<f32>, // x: progress, yzw: 0
};
@group(0) @binding(0) var<uniform> u: DissolveUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_outgoing: texture_2d<f32>;
@group(0) @binding(3) var u_incoming: texture_2d<f32>;

@fragment fn fs_dissolve(in: FullOut) -> @location(0) vec4<f32> {
  let outPx = textureSampleLevel(u_outgoing, samp, in.uv, 0.0);
  let inPx = textureSampleLevel(u_incoming, samp, in.uv, 0.0);
  let p = u.params.x;
  return outPx * (1.0 - p) + inPx * p;
}
`;

const wgslRgbTransferSource = `${wgslFullscreenVertex}
struct RgbUniforms {
  minAmount: vec4<f32>,
  maxLinear: vec4<f32>,
  gainsContrast: vec4<f32>,
  colorParams: vec4<f32>,   // x: pivot, y: saturation, z: vignetteAmount, w: vignetteTarget
  grainParams: vec4<f32>,   // x: grainAmount, y: grainScale, z: useInlineDetail, w: 0
  grainMeta: vec4<u32>,     // x: grainSeed, y: colorRangeCount, z: 0, w: 0
  region: vec4<f32>,
  reference: vec4<f32>,
  corrFlags: vec4<f32>,     // x: useCorrection, y: useChannelCurves, z: useSelective, w: useSaturationAxis
  corrParams: vec4<f32>,    // x: vibrance, yzw: 0
};
@group(0) @binding(0) var<uniform> u: RgbUniforms;
@group(0) @binding(1) var lutSamp: sampler;
@group(0) @binding(2) var picture: texture_2d<f32>;
@group(0) @binding(3) var lut: texture_3d<f32>;
@group(0) @binding(4) var correctionRows: texture_2d<f32>;
@group(0) @binding(5) var saturationBoundary: texture_2d<f32>;
@group(0) @binding(6) var colorRanges: texture_2d<f32>;
${rgbCorrectionShader}

fn hashGrainRgb(x: u32, seed: u32) -> f32 {
  var h = (x * 0x1f123bb5u) ^ seed;
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  h = h ^ (h >> 16u);
  return (f32(h) / 4294967295.0) * 2.0 - 1.0;
}

fn transferLinear(rgbIn: vec3<f32>) -> vec3<f32> {
  var rgb = select(pow((rgbIn + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), rgbIn / 12.92, rgbIn <= vec3<f32>(0.04045));
  let pivot = u.colorParams.x;
  let contrast = u.gainsContrast.w;
  let saturation = u.colorParams.y;
  rgb = vec3<f32>(pivot) + (rgb * u.gainsContrast.xyz - vec3<f32>(pivot)) * contrast;
  let luminance = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  rgb = clamp(vec3<f32>(luminance) + (rgb - vec3<f32>(luminance)) * saturation, vec3<f32>(0.0), vec3<f32>(1.0));
  return select(1.055 * pow(rgb, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), rgb * 12.92, rgb <= vec3<f32>(0.0031308));
}

fn sampleLut(rgb: vec3<f32>) -> vec3<f32> {
  let sz = vec3<f32>(textureDimensions(lut, 0));
  let clamped = clamp((rgb - u.minAmount.xyz) / max(u.maxLinear.xyz - u.minAmount.xyz, vec3<f32>(1e-5)), vec3<f32>(0.0), vec3<f32>(1.0));
  let uvw = (clamped * (sz - vec3<f32>(1.0)) + vec3<f32>(0.5)) / sz;
  return textureSampleLevel(lut, lutSamp, uvw, 0.0).rgb;
}

@fragment fn fs_rgb(in: FullOut) -> @location(0) vec4<f32> {
  let pos = vec2<i32>(in.pos.xy);
  let px = textureLoad(picture, pos, 0);
  if (px.a <= 1e-6) { return vec4<f32>(0.0); }
  let straight = clamp(px.rgb / px.a, vec3<f32>(0.0), vec3<f32>(1.0));
  var rgb = straight;
  if (u.corrFlags.x > 0.5) {
    rgb = correctSrgb(straight);
  } else if (u.maxLinear.w > 0.5) {
    rgb = transferLinear(straight);
  }
  let amount = u.minAmount.w;
  if (amount > 0.0) {
    rgb = mix(rgb, sampleLut(rgb), amount);
  }
  if (u.grainParams.z > 0.5) {
    let texSize = vec2<f32>(textureDimensions(picture, 0));
    let sigPos = u.region.xy + (vec2<f32>(pos) + 0.5) * (u.region.zw / texSize);
    let vignetteAmount = u.colorParams.z;
    let vignetteTarget = u.colorParams.w;
    if (vignetteAmount > 0.0) {
      let norm = 2.0 * (sigPos - u.reference.xy) / u.reference.zw - 1.0;
      let dist = length(norm) * 0.7071067811865476;
      let blend = vignetteAmount * smoothstep(0.4, 1.0, dist);
      rgb = mix(rgb, vec3<f32>(vignetteTarget), blend);
    }
    let grainAmount = u.grainParams.x;
    let grainScale = u.grainParams.y;
    if (grainAmount > 0.0) {
      let rowSeed = u.grainMeta.x ^ (bitcast<u32>(i32(floor(sigPos.y * grainScale))) * 0x94d049bbu);
      let noise = grainAmount * hashGrainRgb(bitcast<u32>(i32(floor(sigPos.x * grainScale))), rowSeed);
      rgb = rgb + vec3<f32>(noise);
    }
  }
  return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)) * px.a, px.a);
}
`;

const wgslDetailBlurSource = `${wgslFullscreenVertex}
struct BlurUniforms {
  params: vec4<f32>, // xy: texelStep, zw: targetSize
};
@group(0) @binding(0) var<uniform> u: BlurUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var sourceTex: texture_2d<f32>;

@fragment fn fs_blur(in: FullOut) -> @location(0) vec4<f32> {
  let uv = in.pos.xy / u.params.zw;
  var weights = array<f32, 5>(0.22702703, 0.19459459, 0.12162162, 0.05405405, 0.01621622);
  let center = textureSampleLevel(sourceTex, samp, uv, 0.0);
  var acc = center.rgb * weights[0];
  var wSum = center.a * weights[0];
  for (var i: i32 = 1; i < 5; i += 1) {
    let off = u.params.xy * f32(i);
    let s1 = textureSampleLevel(sourceTex, samp, clamp(uv + off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
    let s2 = textureSampleLevel(sourceTex, samp, clamp(uv - off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
    acc = acc + (s1.rgb + s2.rgb) * weights[i];
    wSum = wSum + (s1.a + s2.a) * weights[i];
  }
  let fallback = select(vec3<f32>(0.0), center.rgb / max(center.a, 1e-6), center.a > 1e-6);
  let straight = select(fallback, acc / max(wSum, 1e-5), wSum > 1e-5);
  return vec4<f32>(clamp(straight, vec3<f32>(0.0), vec3<f32>(1.0)) * center.a, center.a);
}
`;

const wgslDetailSource = `${wgslFullscreenVertex}
struct DetailUniforms {
  params0: vec4<f32>, // x: sharpen, y: clarity, z: vignetteAmount, w: vignetteTarget
  params1: vec4<f32>, // x: grainAmount, y: grainScale, zw: 0
  grainMeta: vec4<u32>,
  region: vec4<f32>,
  reference: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: DetailUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var picture: texture_2d<f32>;
@group(0) @binding(3) var fineBlur: texture_2d<f32>;
@group(0) @binding(4) var coarseBlur: texture_2d<f32>;

fn luma(rgb: vec3<f32>) -> f32 {
  return dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn hashGrain(x: u32, seed: u32) -> f32 {
  var h = (x * 0x1f123bb5u) ^ seed;
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  h = h ^ (h >> 16u);
  return (f32(h) / 4294967295.0) * 2.0 - 1.0;
}

@fragment fn fs_detail(in: FullOut) -> @location(0) vec4<f32> {
  let texSize = vec2<f32>(textureDimensions(picture, 0));
  let pos = vec2<i32>(in.pos.xy);
  let base = textureLoad(picture, pos, 0);
  if (base.a <= 1e-6) { return vec4<f32>(0.0); }
  var rgb = clamp(base.rgb / base.a, vec3<f32>(0.0), vec3<f32>(1.0));
  let sharpen = u.params0.x;
  let clarity = u.params0.y;
  let uv = (vec2<f32>(pos) + 0.5) / texSize;
  let cb = textureSampleLevel(coarseBlur, samp, uv, 0.0);
  if (sharpen != 0.0 || clarity != 0.0) {
    let y = luma(rgb);
    let fb = textureLoad(fineBlur, pos, 0);
    let fineRgb = select(rgb, fb.rgb / max(fb.a, 1e-6), fb.a > 1e-6);
    let coarseRgb = select(rgb, cb.rgb / max(cb.a, 1e-6), cb.a > 1e-6);
    let edge = select(sharpen * (y - luma(fineRgb)), 0.0, sharpen == 0.0);
    let local = select(clarity * (y - luma(coarseRgb)), 0.0, clarity == 0.0);
    rgb = rgb + vec3<f32>(edge + local);
  }
  let sigPos = u.region.xy + (vec2<f32>(pos) + 0.5) * (u.region.zw / texSize);
  let vignetteAmount = u.params0.z;
  let vignetteTarget = u.params0.w;
  if (vignetteAmount > 0.0) {
    let norm = 2.0 * (sigPos - u.reference.xy) / u.reference.zw - 1.0;
    let dist = length(norm) * 0.7071067811865476;
    let blend = vignetteAmount * smoothstep(0.4, 1.0, dist);
    rgb = mix(rgb, vec3<f32>(vignetteTarget), blend);
  }
  let grainAmount = u.params1.x;
  let grainScale = u.params1.y;
  if (grainAmount > 0.0) {
    let rowSeed = u.grainMeta.x ^ (bitcast<u32>(i32(floor(sigPos.y * grainScale))) * 0x94d049bbu);
    let noise = grainAmount * hashGrain(bitcast<u32>(i32(floor(sigPos.x * grainScale))), rowSeed);
    rgb = rgb + vec3<f32>(noise);
  }
  return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)) * base.a, base.a);
}
`;

export const pictureCompositorRuntime = String.raw`
${rgbCorrectionRuntime}

const BLEND_MODES = {
  normal: 0, multiply: 1, screen: 2, overlay: 3, darken: 4,
  lighten: 5, add: 6, difference: 7, 'soft-light': 8, 'hard-light': 9,
  hue: 10, saturation: 11, color: 12, luminosity: 13,
  'source-atop': 14, 'stencil-alpha': 15, 'silhouette-alpha': 16,
  'stencil-luma': 17, 'silhouette-luma': 18,
};

const ANIM_EASING_PRESETS = {
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1],
};
function animSampleBezier(p1, p2, u) {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}
function animSampleBezierDeriv(p1, p2, u) {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
}
function animSolveBezier(x1, y1, x2, y2, t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (x1 === y1 && x2 === y2) return t;
  let u = t;
  for (let i = 0; i < 6; i++) {
    const err = animSampleBezier(x1, x2, u) - t;
    if (Math.abs(err) < 1e-6) return animSampleBezier(y1, y2, u);
    const d = animSampleBezierDeriv(x1, x2, u);
    if (Math.abs(d) < 1e-6) break;
    u = Math.max(0, Math.min(1, u - err / d));
  }
  let lo = 0, hi = 1;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) * 0.5;
    const x = animSampleBezier(x1, x2, mid);
    if (Math.abs(x - t) < 1e-6) return animSampleBezier(y1, y2, mid);
    if (x < t) lo = mid; else hi = mid;
  }
  return animSampleBezier(y1, y2, (lo + hi) * 0.5);
}
function animEvalEasing(e, t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (!e || e === 'linear') return t;
  if (e === 'hold') return 0;
  const p = typeof e === 'string' ? ANIM_EASING_PRESETS[e] : e.cubicBezier;
  return p ? animSolveBezier(p[0], p[1], p[2], p[3], t) : t;
}
function animEndSlope(e) {
  if (!e || e === 'linear') return 1;
  if (e === 'hold') return 0;
  const p = typeof e === 'string' ? ANIM_EASING_PRESETS[e] : e.cubicBezier;
  if (!p) return 1;
  if (1 - p[2] > 1e-4) return (1 - p[3]) / (1 - p[2]);
  return (1 - animSolveBezier(p[0], p[1], p[2], p[3], 1 - 1e-4)) / 1e-4;
}
function animSrgbToLin(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
function animLinToSrgb(c) { const x = Math.max(0, Math.min(1, c)); return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055; }
function animParseHex(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const a = hex.length === 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1;
  return [r, g, b, a];
}
function animRgbToOklab(r, g, b) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}
function animOklabToRgb(L, a, b) {
  const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s = Math.pow(L - 0.0894841775 * a - 1.2914855480 * b, 3);
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}
function animByteHex(v) { return Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0'); }
function animInterpColor(c0, c1, p) {
  const a0 = animParseHex(c0), a1 = animParseHex(c1);
  const o0 = animRgbToOklab(animSrgbToLin(a0[0]), animSrgbToLin(a0[1]), animSrgbToLin(a0[2]));
  const o1 = animRgbToOklab(animSrgbToLin(a1[0]), animSrgbToLin(a1[1]), animSrgbToLin(a1[2]));
  const rgb = animOklabToRgb(o0[0] + (o1[0] - o0[0]) * p, o0[1] + (o1[1] - o0[1]) * p, o0[2] + (o1[2] - o0[2]) * p);
  const incA = c0.length === 9 || c1.length === 9;
  return '#' + animByteHex(animLinToSrgb(rgb[0])) + animByteHex(animLinToSrgb(rgb[1])) + animByteHex(animLinToSrgb(rgb[2])) + (incA ? animByteHex(a0[3] + (a1[3] - a0[3]) * p) : '');
}
function animSubdividePathOnce(pts, closed) {
  const segCount = closed ? pts.length : pts.length - 1;
  if (segCount <= 0) return pts;
  let bestIdx = 0, bestDistSq = -1;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i].p, b = pts[(i + 1) % pts.length].p;
    const dx = b[0] - a[0], dy = b[1] - a[1], d2 = dx * dx + dy * dy;
    if (d2 > bestDistSq) { bestDistSq = d2; bestIdx = i; }
  }
  const i0 = bestIdx, i1 = (bestIdx + 1) % pts.length;
  const a = pts[i0], b = pts[i1];
  const p0 = a.p, p3 = b.p;
  const aOut = a.out || [0, 0], bIn = b.in || [0, 0];
  const c1x = p0[0] + aOut[0], c1y = p0[1] + aOut[1];
  const c2x = p3[0] + bIn[0], c2y = p3[1] + bIn[1];
  const m01x = (p0[0] + c1x) * 0.5, m01y = (p0[1] + c1y) * 0.5;
  const m12x = (c1x + c2x) * 0.5, m12y = (c1y + c2y) * 0.5;
  const m23x = (c2x + p3[0]) * 0.5, m23y = (c2y + p3[1]) * 0.5;
  const m012x = (m01x + m12x) * 0.5, m012y = (m01y + m12y) * 0.5;
  const m123x = (m12x + m23x) * 0.5, m123y = (m12y + m23y) * 0.5;
  const mx = (m012x + m123x) * 0.5, my = (m012y + m123y) * 0.5;
  const out = pts.slice();
  out[i0] = { p: p0, ...(a.in ? { in: a.in } : {}), out: [m01x - p0[0], m01y - p0[1]] };
  out[i1] = { p: p3, in: [m23x - p3[0], m23y - p3[1]], ...(b.out ? { out: b.out } : {}) };
  out.splice(i0 + 1, 0, { p: [mx, my], in: [m012x - mx, m012y - my], out: [m123x - mx, m123y - my] });
  return out;
}
function animInterpPath(a, b, p) {
  if (p <= 0) return a;
  if (p >= 1) return b;
  if (a.closed !== b.closed) return p >= 1 ? b : a;
  let ptsA = a.points.slice(), ptsB = b.points.slice();
  while (ptsA.length < ptsB.length) ptsA = animSubdividePathOnce(ptsA, a.closed);
  while (ptsB.length < ptsA.length) ptsB = animSubdividePathOnce(ptsB, b.closed);
  const points = new Array(ptsA.length);
  for (let i = 0; i < ptsA.length; i++) {
    const pa = ptsA[i], pb = ptsB[i];
    const aIn = pa.in || [0, 0], bIn = pb.in || [0, 0];
    const aOut = pa.out || [0, 0], bOut = pb.out || [0, 0];
    const ix = aIn[0] + (bIn[0] - aIn[0]) * p, iy = aIn[1] + (bIn[1] - aIn[1]) * p;
    const ox = aOut[0] + (bOut[0] - aOut[0]) * p, oy = aOut[1] + (bOut[1] - aOut[1]) * p;
    const pt = { p: [pa.p[0] + (pb.p[0] - pa.p[0]) * p, pa.p[1] + (pb.p[1] - pa.p[1]) * p] };
    if (ix !== 0 || iy !== 0) pt.in = [ix, iy];
    if (ox !== 0 || oy !== 0) pt.out = [ox, oy];
    points[i] = pt;
  }
  return { closed: a.closed, points };
}
function animInterp(type, a, b, p) {
  if (type === 'number') return a + (b - a) * p;
  if (type === 'vec2') return [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p];
  if (type === 'vec3') return [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p, a[2] + (b[2] - a[2]) * p];
  if (type === 'color') return animInterpColor(a, b, p);
  if (type === 'path') return animInterpPath(a, b, p);
  return p >= 1 ? b : a;
}
function animAddDelta(type, base, from, to, f) {
  if (type === 'number') return base + (to - from) * f;
  if (type === 'vec2') return [base[0] + (to[0] - from[0]) * f, base[1] + (to[1] - from[1]) * f];
  if (type === 'vec3') return [base[0] + (to[0] - from[0]) * f, base[1] + (to[1] - from[1]) * f, base[2] + (to[2] - from[2]) * f];
  return base;
}
function animEvalKeyframes(type, kfs, t) {
  const first = kfs[0];
  if (t <= first.t) return first.v;
  const last = kfs[kfs.length - 1];
  if (t >= last.t) return last.v;
  const discrete = type === 'boolean' || type === 'string';
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i], b = kfs[i + 1];
    if (t < b.t) {
      const span = b.t - a.t;
      if (span <= 0) return b.v;
      if (discrete || a.e === 'hold') return a.v;
      return animInterp(type, a.v, b.v, animEvalEasing(a.e, (t - a.t) / span));
    }
  }
  return last.v;
}
const ANIM_SPATIAL_STEPS = 64;
const animSpatialPlanCache = new WeakMap();
function animZeroVec(v) { return !v || v.every(n => n === 0); }
function animVecAdd(a, b) { return a.length === 2 ? [a[0] + b[0], a[1] + b[1]] : [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function animVecSub(a, b) { return a.length === 2 ? [a[0] - b[0], a[1] - b[1]] : [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function animVecLerp(a, b, u) { return a.length === 2 ? [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u] : [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u]; }
function animVecAddScaled(a, b, s) { return a.length === 2 ? [a[0] + b[0] * s, a[1] + b[1] * s] : [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s]; }
function animVecNeg(a) { return a.length === 2 ? [-a[0], -a[1]] : [-a[0], -a[1], -a[2]]; }
function animVecLenSq(a) { return a.length === 2 ? a[0] * a[0] + a[1] * a[1] : a[0] * a[0] + a[1] * a[1] + a[2] * a[2]; }
function animVecUnit(a) {
  if (!a) return null;
  const len = Math.sqrt(animVecLenSq(a));
  if (len <= 1e-9) return null;
  const inv = 1 / len;
  return a.length === 2 ? [a[0] * inv, a[1] * inv] : [a[0] * inv, a[1] * inv, a[2] * inv];
}
function animCubicPt(p0, c1, c2, p3, u) {
  const inv = 1 - u, w0 = inv * inv * inv, w1 = 3 * inv * inv * u, w2 = 3 * inv * u * u, w3 = u * u * u;
  return p0.length === 2
    ? [w0 * p0[0] + w1 * c1[0] + w2 * c2[0] + w3 * p3[0], w0 * p0[1] + w1 * c1[1] + w2 * c2[1] + w3 * p3[1]]
    : [w0 * p0[0] + w1 * c1[0] + w2 * c2[0] + w3 * p3[0], w0 * p0[1] + w1 * c1[1] + w2 * c2[1] + w3 * p3[1], w0 * p0[2] + w1 * c1[2] + w2 * c2[2] + w3 * p3[2]];
}
function animCubicDeriv(p0, c1, c2, p3, u) {
  const inv = 1 - u, w0 = 3 * inv * inv, w1 = 6 * inv * u, w2 = 3 * u * u;
  return p0.length === 2
    ? [w0 * (c1[0] - p0[0]) + w1 * (c2[0] - c1[0]) + w2 * (p3[0] - c2[0]), w0 * (c1[1] - p0[1]) + w1 * (c2[1] - c1[1]) + w2 * (p3[1] - c2[1])]
    : [w0 * (c1[0] - p0[0]) + w1 * (c2[0] - c1[0]) + w2 * (p3[0] - c2[0]), w0 * (c1[1] - p0[1]) + w1 * (c2[1] - c1[1]) + w2 * (p3[1] - c2[1]), w0 * (c1[2] - p0[2]) + w1 * (c2[2] - c1[2]) + w2 * (p3[2] - c2[2])];
}
function animBuildArcLut(p0, c1, c2, p3) {
  const lut = new Float64Array(ANIM_SPATIAL_STEPS + 1);
  let prev = p0, total = 0;
  for (let i = 1; i <= ANIM_SPATIAL_STEPS; i++) {
    const pt = animCubicPt(p0, c1, c2, p3, i / ANIM_SPATIAL_STEPS);
    total += Math.sqrt(animVecLenSq(animVecSub(pt, prev)));
    lut[i] = total;
    prev = pt;
  }
  return lut;
}
function animInvertArcLut(lut, target) {
  const total = lut[ANIM_SPATIAL_STEPS];
  if (total <= 1e-12 || target <= 0) return 0;
  if (target >= total) return 1;
  let lo = 0, hi = ANIM_SPATIAL_STEPS;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (lut[mid] <= target) lo = mid; else hi = mid;
  }
  const d0 = lut[lo], d1 = lut[hi];
  const frac = d1 > d0 ? (target - d0) / (d1 - d0) : 0;
  return (lo + frac) / ANIM_SPATIAL_STEPS;
}
function animSubTangent(sub, u) {
  if (!sub.curved) {
    const d = animVecSub(sub.p3, sub.p0);
    return animVecLenSq(d) > 1e-12 ? d : null;
  }
  const d = animCubicDeriv(sub.p0, sub.c1, sub.c2, sub.p3, u);
  if (animVecLenSq(d) > 1e-10) return d;
  const u0 = Math.max(0, u - 1e-3), u1 = Math.min(1, u + 1e-3);
  if (u1 > u0) {
    const ch = animVecSub(animCubicPt(sub.p0, sub.c1, sub.c2, sub.p3, u1), animCubicPt(sub.p0, sub.c1, sub.c2, sub.p3, u0));
    if (animVecLenSq(ch) > 1e-12) return ch;
  }
  const fb = animVecSub(sub.p3, sub.p0);
  return animVecLenSq(fb) > 1e-12 ? fb : null;
}
function animGetSpatialPlan(track) {
  let plan = animSpatialPlanCache.get(track);
  if (plan) return plan;
  const kfs = track.keyframes;
  const spans = [];
  let startIdx = 0;
  while (startIdx < kfs.length - 1) {
    let endIdx = startIdx + 1;
    while (endIdx < kfs.length - 1 && kfs[endIdx].rv === true) endIdx++;
    const segments = [];
    let cum = 0;
    for (let j = startIdx; j < endIdx; j++) {
      const a = kfs[j], b = kfs[j + 1];
      const p0 = a.v, p3 = b.v;
      const curved = !animZeroVec(a.ot) || !animZeroVec(b.it);
      const c1 = animZeroVec(a.ot) ? p0 : animVecAdd(p0, a.ot);
      const c2 = animZeroVec(b.it) ? p3 : animVecAdd(p3, b.it);
      if (!curved) {
        const len = Math.sqrt(animVecLenSq(animVecSub(p3, p0)));
        segments.push({ p0, c1, c2, p3, curved: false, len, cumStart: cum, cumEnd: cum + len });
        cum += len;
      } else {
        const lut = animBuildArcLut(p0, c1, c2, p3);
        const len = lut[ANIM_SPATIAL_STEPS];
        segments.push({ p0, c1, c2, p3, curved: true, len, cumStart: cum, cumEnd: cum + len, lut });
        cum += len;
      }
    }
    spans.push({ startIdx, endIdx, t0: kfs[startIdx].t, t1: kfs[endIdx].t, e: kfs[startIdx].e, segments, totalLen: cum });
    startIdx = endIdx;
  }
  let firstTangent = null;
  for (const span of spans) {
    for (const sub of span.segments) {
      const tan = animSubTangent(sub, 0);
      if (tan) { firstTangent = tan; break; }
    }
    if (firstTangent) break;
  }
  let lastTangent = null;
  for (let s = spans.length - 1; s >= 0; s--) {
    const segs = spans[s].segments;
    for (let j = segs.length - 1; j >= 0; j--) {
      const tan = animSubTangent(segs[j], 1);
      if (tan) { lastTangent = tan; break; }
    }
    if (lastTangent) break;
  }
  plan = { spans, firstTangent, lastTangent };
  animSpatialPlanCache.set(track, plan);
  return plan;
}
function animEvalSpatialSpan(span, p) {
  const firstSub = span.segments[0];
  const lastSub = span.segments[span.segments.length - 1];
  if (span.segments.length === 1 && !firstSub.curved) {
    return { value: animVecLerp(firstSub.p0, firstSub.p3, p), tangent: animSubTangent(firstSub, p) };
  }
  if (span.totalLen <= 1e-9) return { value: firstSub.p0, tangent: null };
  if (p < 0) {
    const dir = animVecUnit(animSubTangent(firstSub, 0));
    return { value: dir ? animVecAddScaled(firstSub.p0, dir, p * span.totalLen) : firstSub.p0, tangent: dir };
  }
  if (p > 1) {
    const dir = animVecUnit(animSubTangent(lastSub, 1));
    return { value: dir ? animVecAddScaled(lastSub.p3, dir, (p - 1) * span.totalLen) : lastSub.p3, tangent: dir };
  }
  const target = p * span.totalLen;
  let chosen = lastSub;
  for (const sub of span.segments) {
    if (target <= sub.cumEnd || sub === lastSub) { chosen = sub; break; }
  }
  const localDist = target - chosen.cumStart;
  const u = chosen.curved
    ? animInvertArcLut(chosen.lut, localDist)
    : (chosen.len > 1e-12 ? Math.max(0, Math.min(1, localDist / chosen.len)) : 0);
  const value = chosen.curved ? animCubicPt(chosen.p0, chosen.c1, chosen.c2, chosen.p3, u) : animVecLerp(chosen.p0, chosen.p3, u);
  return { value, tangent: animSubTangent(chosen, u) };
}
function animEvalSpatialPlanAt(track, plan, t) {
  const kfs = track.keyframes;
  const first = kfs[0];
  if (t <= first.t || plan.spans.length === 0) return { value: first.v, tangent: plan.firstTangent };
  const last = kfs[kfs.length - 1];
  if (t >= last.t) return { value: last.v, tangent: plan.lastTangent };
  for (const span of plan.spans) {
    if (t < span.t1) {
      const dt = span.t1 - span.t0;
      if (dt <= 0) return { value: kfs[span.endIdx].v, tangent: animSubTangent(span.segments[span.segments.length - 1], 1) };
      if (span.e === 'hold') return { value: kfs[span.startIdx].v, tangent: animSubTangent(span.segments[0], 0) ?? plan.firstTangent };
      const p = animEvalEasing(span.e, (t - span.t0) / dt);
      const res = animEvalSpatialSpan(span, p);
      return { value: res.value, tangent: res.tangent ?? plan.firstTangent };
    }
  }
  return { value: last.v, tangent: plan.lastTangent };
}
function evalCompiledSpatialWithTangent(track, t) {
  const kfs = track.keyframes;
  const first = kfs[0];
  const plan = animGetSpatialPlan(track);
  if (kfs.length === 1 || t <= first.t) return { value: first.v, tangent: plan.firstTangent };
  const last = kfs[kfs.length - 1];
  if (t < last.t || !track.loop) return animEvalSpatialPlanAt(track, plan, t);
  const totalSpan = last.t - first.t;
  if (totalSpan <= 0) return { value: last.v, tangent: plan.lastTangent };
  const elapsed = t - first.t;
  if (track.loop === 'cycle') {
    const local = ((elapsed % totalSpan) + totalSpan) % totalSpan;
    return animEvalSpatialPlanAt(track, plan, first.t + local);
  }
  if (track.loop === 'pingpong') {
    const cycle = Math.floor(elapsed / totalSpan);
    const rem = elapsed - cycle * totalSpan;
    const rev = cycle % 2 === 1;
    const res = animEvalSpatialPlanAt(track, plan, rev ? (last.t - rem) : (first.t + rem));
    return { value: res.value, tangent: rev && res.tangent ? animVecNeg(res.tangent) : res.tangent };
  }
  if (track.loop === 'offset') {
    const cycle = Math.floor(elapsed / totalSpan);
    const rem = elapsed - cycle * totalSpan;
    const res = animEvalSpatialPlanAt(track, plan, first.t + rem);
    return { value: animAddDelta(track.type, res.value, first.v, last.v, cycle), tangent: res.tangent };
  }
  for (let s = plan.spans.length - 1; s >= 0; s--) {
    const span = plan.spans[s];
    const dt = span.t1 - span.t0;
    if (dt > 0) {
      const slope = animEndSlope(span.e);
      const lastSub = span.segments[span.segments.length - 1];
      const dir = animVecUnit(animSubTangent(lastSub, 1));
      if (slope === 0 || !dir || span.totalLen <= 1e-9) return { value: last.v, tangent: dir };
      const speed = slope * (span.totalLen / dt);
      return { value: animVecAddScaled(last.v, dir, speed * (t - last.t)), tangent: dir };
    }
  }
  return { value: last.v, tangent: plan.lastTangent };
}
function evalCompiledAnimatedTrack(track, t) {
  if (track.type === 'vec2' || track.type === 'vec3') {
    return evalCompiledSpatialWithTangent(track, t).value;
  }
  const kfs = track.keyframes;
  const first = kfs[0];
  if (kfs.length === 1 || t <= first.t) return first.v;
  const last = kfs[kfs.length - 1];
  if (t < last.t || !track.loop) return animEvalKeyframes(track.type, kfs, t);
  const span = last.t - first.t;
  if (span <= 0) return last.v;
  const elapsed = t - first.t;
  if (track.loop === 'cycle') {
    const local = ((elapsed % span) + span) % span;
    return animEvalKeyframes(track.type, kfs, first.t + local);
  }
  if (track.loop === 'pingpong') {
    const cycle = Math.floor(elapsed / span);
    const rem = elapsed - cycle * span;
    return animEvalKeyframes(track.type, kfs, (cycle % 2 === 1) ? (last.t - rem) : (first.t + rem));
  }
  if (track.loop === 'offset') {
    const cycle = Math.floor(elapsed / span);
    const rem = elapsed - cycle * span;
    const base = animEvalKeyframes(track.type, kfs, first.t + rem);
    return animAddDelta(track.type, base, first.v, last.v, cycle);
  }
  for (let i = kfs.length - 2; i >= 0; i--) {
    const left = kfs[i];
    const segSpan = last.t - left.t;
    if (segSpan > 0) {
      const slope = animEndSlope(left.e);
      if (slope === 0) return last.v;
      return animAddDelta(track.type, last.v, left.v, last.v, slope * ((t - last.t) / segSpan));
    }
  }
  return last.v;
}
function evalCompiledAnimatedTangent(track, t) {
  if (track.type !== 'vec2' && track.type !== 'vec3') return null;
  return evalCompiledSpatialWithTangent(track, t).tangent;
}
function readControlTimeSec(controls, name, frame) {
  const indexInPlans = controls?.[name];
  const values = indexInPlans === undefined ? undefined : controlPlans[indexInPlans];
  if (values === undefined) {
    return frame * state.frameRate.denominator / state.frameRate.numerator;
  }
  if (sampleIndices === null) {
    const clamped = Math.max(0, Math.min(values.length - 1, frame));
    const f0 = Math.floor(clamped);
    const f1 = Math.min(values.length - 1, Math.ceil(clamped));
    const v0 = values[f0], v1 = values[f1];
    if (f0 === f1 || !v0 || !v1) return v0 ? seconds(v0) : 0;
    const frac = clamped - f0;
    const s0 = seconds(v0), s1 = seconds(v1);
    return s0 + (s1 - s0) * frac;
  }
  const f0 = Math.floor(frame), f1 = Math.ceil(frame);
  const i0 = sampleIndices.get(f0);
  if (i0 === undefined) return 0;
  const v0 = values[i0];
  if (f0 === f1 || !v0) return v0 ? seconds(v0) : 0;
  const i1 = sampleIndices.get(f1);
  const v1 = i1 === undefined ? undefined : values[i1];
  if (!v1) return seconds(v0);
  const s0 = seconds(v0), s1 = seconds(v1);
  return s0 + (s1 - s0) * (frame - f0);
}
function evalAnimatedParamOn(host, name, frame, fallback) {
  const track = host?.animatedParams?.[name];
  if (!track) return fallback;
  const resolvedFrame = typeof frame === 'number' ? frame : (host.__currentFrame ?? 0);
  const t = readControlTimeSec(host.controls, track.control ?? 'time', resolvedFrame);
  return evalCompiledAnimatedTrack(track, t);
}
function evalAnimatedParamTangentOn(host, name, frame) {
  const track = host?.animatedParams?.[name];
  if (!track) return null;
  const resolvedFrame = typeof frame === 'number' ? frame : (host.__currentFrame ?? 0);
  const t = readControlTimeSec(host.controls, track.control ?? 'time', resolvedFrame);
  return evalCompiledAnimatedTangent(track, t);
}
function evalUniformBindings(node, frame) {
  const bindings = node.uniformBindings;
  if (!bindings) return null;
  const out = {};
  for (const [uName, spec] of Object.entries(bindings)) {
    const paramName = typeof spec === 'string' ? spec : spec.param;
    const track = node.animatedParams?.[paramName];
    if (!track) continue;
    const val = evalAnimatedParamOn(node, paramName, frame);
    if (val === undefined) continue;
    const scale = typeof spec === 'object' && spec.scale !== undefined ? spec.scale : 1;
    const offset = typeof spec === 'object' && spec.offset !== undefined ? spec.offset : 0;
    if (track.type === 'number') {
      out[uName] = val * scale + offset;
    } else if (track.type === 'vec2' || track.type === 'vec3') {
      out[uName] = val.map(v => v * scale + offset);
    } else if (track.type === 'color') {
      const rgba = animParseHex(val);
      out[uName] = (typeof spec === 'object' && spec.colorFormat === 'rgba') ? rgba : [rgba[0], rgba[1], rgba[2]];
    } else if (track.type === 'boolean') {
      out[uName] = val ? 1 : 0;
    }
  }
  return out;
}

function parseCssColor(value) {
  if (!value || value === 'transparent') return [0, 0, 0, 0];
  const s = value.trim().toLowerCase();
  if (s === 'black') return [0, 0, 0, 1];
  if (s === 'white') return [1, 1, 1, 1];
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16) / 255;
      const g = parseInt(hex[1] + hex[1], 16) / 255;
      const b = parseInt(hex[2] + hex[2], 16) / 255;
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return [r * a, g * a, b * a, a];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16) / 255;
      const g = parseInt(hex.slice(2, 4), 16) / 255;
      const b = parseInt(hex.slice(4, 6), 16) / 255;
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return [r * a, g * a, b * a, a];
    }
  }
  const rgba = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
  if (rgba) {
    const r = Number(rgba[1]) / 255, g = Number(rgba[2]) / 255, b = Number(rgba[3]) / 255;
    const a = rgba[4] !== undefined ? Number(rgba[4]) : 1;
    return [r * a, g * a, b * a, a];
  }
  return [0, 0, 0, 1];
}

const mat4Identity = () => [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
function mat4Multiply(a, b) {
  const out = new Array(16);
  for (let col = 0; col < 4; col++) {
    const c = col * 4;
    const b0 = b[c], b1 = b[c + 1], b2 = b[c + 2], b3 = b[c + 3];
    out[c]     = a[0]*b0 + a[4]*b1 + a[8]*b2  + a[12]*b3;
    out[c + 1] = a[1]*b0 + a[5]*b1 + a[9]*b2  + a[13]*b3;
    out[c + 2] = a[2]*b0 + a[6]*b1 + a[10]*b2 + a[14]*b3;
    out[c + 3] = a[3]*b0 + a[7]*b1 + a[11]*b2 + a[15]*b3;
  }
  return out;
}
const mat4TranslateScale = (tx, ty, sx, sy) => [sx,0,0,0, 0,sy,0,0, 0,0,1,0, tx,ty,0,1];
function mat4Ortho(rx, ry, rw, rh) {
  const sx = 2 / rw;
  const sy = -2 / rh;
  const tx = -1 - (2 * rx) / rw;
  const ty = 1 + (2 * ry) / rh;
  return [sx,0,0,0, 0,sy,0,0, 0,0,0,0, tx,ty,0,1];
}
function isAxisAligned2d(m) {
  return Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6 && Math.abs(m[3]) < 1e-6
    && Math.abs(m[4]) < 1e-6 && Math.abs(m[6]) < 1e-6 && Math.abs(m[7]) < 1e-6
    && Math.abs(m[15] - 1) < 1e-6 && m[0] > 0 && m[5] > 0;
}
function isUniformAxisAligned2d(m) {
  return isAxisAligned2d(m) && Math.abs(m[0] - m[5]) <= Math.max(1e-4, Math.abs(m[0]) * 1e-4);
}
function canPropagateClip(clipRect, m) {
  if (!clipRect) return true;
  return clipRect.radius > 0 ? isUniformAxisAligned2d(m) : isAxisAligned2d(m);
}
function mapAxisAlignedRect(rect, m) {
  return { x: rect.x * m[0] + m[12], y: rect.y * m[5] + m[13], width: rect.width * m[0], height: rect.height * m[5] };
}
function unmapAxisAlignedRect(rect, m) {
  const out = { x: (rect.x - m[12]) / m[0], y: (rect.y - m[13]) / m[5], width: rect.width / m[0], height: rect.height / m[5] };
  if (rect.radius > 0) out.radius = rect.radius / m[0];
  return out;
}
function rectContains(outer, inner) {
  return inner.x >= outer.x - 1e-4 && inner.y >= outer.y - 1e-4
    && inner.x + inner.width <= outer.x + outer.width + 1e-4
    && inner.y + inner.height <= outer.y + outer.height + 1e-4;
}
const rectEmpty = () => ({ x: 0, y: 0, width: 0, height: 0 });
function rectUnion(rects) {
  const valid = rects.filter(r => r && r.width > 0 && r.height > 0);
  if (!valid.length) return rectEmpty();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of valid) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
function rectIntersect(a, b) {
  if (!a || !b || a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return rectEmpty();
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.width, b.x + b.width) - x;
  const h = Math.min(a.y + a.height, b.y + b.height) - y;
  return w > 0 && h > 0 ? { x, y, width: w, height: h } : rectEmpty();
}
function rectExpand(rect, outset) {
  if (!outset || rect.width <= 0 || rect.height <= 0) return rect;
  return {
    x: rect.x - (outset.left || 0),
    y: rect.y - (outset.top || 0),
    width: rect.width + (outset.left || 0) + (outset.right || 0),
    height: rect.height + (outset.top || 0) + (outset.bottom || 0),
  };
}
function rectApproxEqual(a, b) {
  return Math.abs(a.x - b.x) < 1e-3 && Math.abs(a.y - b.y) < 1e-3
    && Math.abs(a.width - b.width) < 1e-3 && Math.abs(a.height - b.height) < 1e-3;
}

function createContextLostError(stage) {
  const err = new Error('WebGPU device lost' + (stage ? ' (' + stage + ')' : '') + '.');
  err.code = 'GPU_DEVICE_LOST';
  return err;
}

// Shared pure-WebGPU device manager (hardware adapter -> software Fallback Adapter, zero WebGL fallback).
let sharedWebGpuState = { status: 'idle', device: null, info: null, format: 'bgra8unorm', error: null };
let sharedWebGpuInitPromise = null;

function isWebGpuDeviceReady() {
  return sharedWebGpuState.status === 'ready' && sharedWebGpuState.device !== null;
}

function ensureWebGpuDevice(signal) {
  if (isWebGpuDeviceReady()) return Promise.resolve(sharedWebGpuState);
  if (!sharedWebGpuInitPromise) {
    sharedWebGpuInitPromise = (async () => {
      if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') {
        const err = new Error('WebGPU is required for Picture compositing.');
        sharedWebGpuState = { status: 'unavailable', device: null, info: null, format: 'bgra8unorm', error: err };
        sharedWebGpuInitPromise = null;
        throw err;
      }
      let adapter = null;
      const forceFallback = Boolean(typeof window !== 'undefined' && window.__hypitForceWebGpuFallbackAdapter === true);
      if (!forceFallback) {
        try { adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); } catch {}
      }
      let usedFallback = false;
      if (!adapter) {
        try {
          adapter = await navigator.gpu.requestAdapter({ forceFallbackAdapter: true });
          if (adapter) usedFallback = true;
        } catch {}
      }
      if (!adapter) {
        const err = new Error('WebGPU adapter unavailable (neither hardware nor fallback adapter could be created).');
        sharedWebGpuState = { status: 'unavailable', device: null, info: null, format: 'bgra8unorm', error: err };
        sharedWebGpuInitPromise = null;
        throw err;
      }
      const device = await adapter.requestDevice();
      const adapterInfo = adapter.info || {};
      const vendor = String(adapterInfo.vendor || '');
      const arch = String(adapterInfo.architecture || '');
      const desc = String(adapterInfo.description || adapterInfo.device || '');
      const isFallback = usedFallback || adapter.isFallbackAdapter === true || adapterInfo.isFallbackAdapter === true;
      const rendererLabel = 'WebGPU (' + ([vendor, desc || arch].filter(Boolean).join(' ') || (isFallback ? 'Software Fallback' : 'GPU')) + ')';
      const isSoftware = isFallback || /(swiftshader|llvmpipe|softpipe|basic render driver|software|warp|subzero)/i.test(rendererLabel);
      const format = typeof navigator.gpu.getPreferredCanvasFormat === 'function'
        ? navigator.gpu.getPreferredCanvasFormat()
        : 'bgra8unorm';
      const isLinux = typeof navigator !== 'undefined' && /linux/i.test(navigator.userAgent || '');
      const forceOffscreen = Boolean(typeof window !== 'undefined' && window.__hypitForceWebGpuOffscreenReadback === true);
      // On bare-headless Linux SwiftShader (no display/DRM GPU), WebGPU canvas swapchain and
      // Skia<->Vulkan SharedImage interop (copyExternalImageToTexture / VideoFrame(webgpuCanvas))
      // produce zero frames or lose the Vulkan device. Keep all rendering in pure offscreen
      // GPUTextures with writeTexture upload and copyTextureToBuffer -> 2D canvas presentation.
      const brokenCanvasSwapchain = forceOffscreen || (isSoftware && isLinux);
      const brokenCopyExternalImage = forceOffscreen || (isSoftware && isLinux);
      sharedWebGpuState = {
        status: 'ready',
        device,
        format,
        error: null,
        info: {
          vendor,
          renderer: rendererLabel,
          hardwareAccelerated: !isSoftware,
          backend: 'webgpu',
          fallbackAdapter: isFallback,
          brokenCanvasSwapchain,
          brokenCopyExternalImage,
        },
      };
      device.lost.then((lostInfo) => {
        if (sharedWebGpuState.device === device) {
          sharedWebGpuState = { status: 'lost', device: null, info: null, format, error: null };
          sharedWebGpuInitPromise = null;
          try { gpuDevice?.markLost?.('webgpu-lost:' + (lostInfo?.reason || 'unknown')); } catch {}
        }
      });
      if (typeof device.addEventListener === 'function') {
        device.addEventListener('uncapturederror', (event) => {
          if (sharedWebGpuState.device === device) {
            const msg = event?.error?.message || 'validation';
            if (typeof console !== 'undefined' && console.error) {
              console.error('[hypit:webgpu] uncaptured error:', msg);
            }
          }
        });
      }
      return sharedWebGpuState;
    })().catch((err) => {
      sharedWebGpuInitPromise = null;
      throw err;
    });
  }
  return signal ? waitForFrame(sharedWebGpuInitPromise, signal) : sharedWebGpuInitPromise;
}

function createPictureCompositor(canvas, epoch = 0) {
  if (!isWebGpuDeviceReady()) throw createContextLostError('webgpu-not-ready');
  const device = sharedWebGpuState.device;
  const gpuInfoObj = sharedWebGpuState.info;
  const fmt = sharedWebGpuState.format || 'bgra8unorm';
  const offscreenFmt = 'rgba8unorm';

  const brokenCanvasSwapchain = Boolean(gpuInfoObj?.brokenCanvasSwapchain);
  const brokenCopyExternalImage = Boolean(gpuInfoObj?.brokenCopyExternalImage);
  const ctx = brokenCanvasSwapchain ? null : canvas.getContext('webgpu');
  if (!brokenCanvasSwapchain) {
    if (!ctx) throw new Error('WebGPU canvas context unavailable.');
    ctx.configure({
      device,
      format: fmt,
      alphaMode: 'premultiplied',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
  }

  let disposed = false;
  let lost = false;
  device.lost.then(() => { lost = true; });
  function isAlive() {
    return !disposed && !lost && sharedWebGpuState.device === device;
  }
  function assertAlive(stage) {
    if (!isAlive()) throw createContextLostError('webgpu:' + stage);
  }

  const maxTexSize = Math.min(8192, device.limits?.maxTextureDimension2D || 4096);
  const maxCubeSize = Math.min(256, device.limits?.maxTextureDimension3D || 256);
  const uniformAlign = Math.max(256, device.limits?.minUniformBufferOffsetAlignment || 256);

  const linearSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  });

  // Compile built-in WGSL modules once per compositor
  const modBlit2d = device.createShaderModule({ label: 'blit2d', code: ${JSON.stringify(wgslBlit2dSource)} });
  const modVideoNorm2d = device.createShaderModule({ label: 'videoNorm2d', code: ${JSON.stringify(wgslVideoNorm2dSource)} });
  const modBlend = device.createShaderModule({ label: 'blend', code: ${JSON.stringify(wgslBlendSource)} });
  const modMatte = device.createShaderModule({ label: 'matte', code: ${JSON.stringify(wgslMatteSource)} });
  const modAlphaMix = device.createShaderModule({ label: 'alphaMix', code: ${JSON.stringify(wgslAlphaMixSource)} });
  const modGaussianBlur = device.createShaderModule({ label: 'gaussianBlur', code: ${JSON.stringify(wgslGaussianBlurSource)} });
  const modDropShadow = device.createShaderModule({ label: 'dropShadow', code: ${JSON.stringify(wgslDropShadowCompositeSource)} });
  const modBorder = device.createShaderModule({ label: 'border', code: ${JSON.stringify(wgslBorderSource)} });
  const modDissolve = device.createShaderModule({ label: 'dissolve', code: ${JSON.stringify(wgslDissolveSource)} });
  const modRgb = device.createShaderModule({ label: 'rgbTransfer', code: ${JSON.stringify(wgslRgbTransferSource)} });
  const modBlur = device.createShaderModule({ label: 'detailBlur', code: ${JSON.stringify(wgslDetailBlurSource)} });
  const modDetail = device.createShaderModule({ label: 'detail', code: ${JSON.stringify(wgslDetailSource)} });

  const BLEND_STATE_OVER = {
    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  };
  const BLEND_STATE_ADD = {
    color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
  };
  const BLEND_STATE_MAX = {
    color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
    alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
  };

  function makeBlitPipeline(module, targetFmt, blendMode) {
    const blend = blendMode === 'none'
      ? undefined
      : (blendMode === 'add' ? BLEND_STATE_ADD : (blendMode === 'max' ? BLEND_STATE_MAX : BLEND_STATE_OVER));
    return device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs_blit' },
      fragment: { module, entryPoint: 'fs_blit', targets: [{ format: targetFmt, ...(blend ? { blend } : {}) }] },
    });
  }

  const blit2dPipes = {
    [offscreenFmt]: {
      over: makeBlitPipeline(modBlit2d, offscreenFmt, 'over'),
      add: makeBlitPipeline(modBlit2d, offscreenFmt, 'add'),
      max: makeBlitPipeline(modBlit2d, offscreenFmt, 'max'),
      none: makeBlitPipeline(modBlit2d, offscreenFmt, 'none'),
    },
  };
  if (fmt !== offscreenFmt) {
    blit2dPipes[fmt] = {
      over: makeBlitPipeline(modBlit2d, fmt, 'over'),
      add: makeBlitPipeline(modBlit2d, fmt, 'add'),
      max: makeBlitPipeline(modBlit2d, fmt, 'max'),
      none: makeBlitPipeline(modBlit2d, fmt, 'none'),
    };
  }

  const makeFullPipeline = (module, entryPoint, layout = 'auto') => device.createRenderPipeline({
    layout,
    vertex: { module, entryPoint: 'vs_full' },
    fragment: { module, entryPoint, targets: [{ format: offscreenFmt }] },
  });

  const videoNorm2dPipe = makeFullPipeline(modVideoNorm2d, 'fs_video_norm');
  const blendPipe = makeFullPipeline(modBlend, 'fs_blend');
  const mattePipe = makeFullPipeline(modMatte, 'fs_matte');
  const alphaMixPipe = makeFullPipeline(modAlphaMix, 'fs_alpha_mix');
  const gaussianBlurPipe = makeFullPipeline(modGaussianBlur, 'fs_gaussian_blur');
  const dropShadowPipe = makeFullPipeline(modDropShadow, 'fs_drop_shadow_composite');
  const borderPipe = makeFullPipeline(modBorder, 'fs_border');
  const dissolvePipe = makeFullPipeline(modDissolve, 'fs_dissolve');
  const blurPipe = makeFullPipeline(modBlur, 'fs_blur');
  const detailPipe = makeFullPipeline(modDetail, 'fs_detail');

  // Explicit layout for rgbTransfer so unfilterable r32float/rgba32float correction textures bind cleanly everywhere.
  const rgbBindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
    ],
  });
  const rgbPipe = makeFullPipeline(
    modRgb,
    'fs_rgb',
    device.createPipelineLayout({ bindGroupLayouts: [rgbBindGroupLayout] }),
  );

  // IEEE-754 float32 -> float16 converter for hardware-filterable rgba16float 3D LUTs
  const f32Buf = new Float32Array(1);
  const u32Buf = new Uint32Array(f32Buf.buffer);
  const float32ToHalf = (val) => {
    f32Buf[0] = val;
    const x = u32Buf[0];
    const sign = (x >> 16) & 0x8000;
    const exp = ((x >> 23) & 0xff) - 127 + 15;
    const mant = x & 0x7fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      const m = (mant | 0x800000) >> (1 - exp);
      return sign | ((m + 0x1000) >> 13);
    }
    if (exp >= 31) return sign | 0x7c00;
    return sign | (exp << 10) | ((mant + 0x1000) >> 13);
  };
  const rgbFloatToRgbaHalf = (rgb) => {
    const voxels = (rgb.length / 3) | 0;
    const half = new Uint16Array(voxels * 4);
    for (let i = 0, s = 0, d = 0; i < voxels; i++, s += 3, d += 4) {
      half[d] = float32ToHalf(rgb[s]);
      half[d + 1] = float32ToHalf(rgb[s + 1]);
      half[d + 2] = float32ToHalf(rgb[s + 2]);
      half[d + 3] = 0x3c00;
    }
    return half;
  };
  const decodeBase64ToFloat32 = (b64) => {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    const view = new DataView(bytes.buffer);
    const rgb = new Float32Array(len >> 2);
    for (let i = 0; i < rgb.length; i++) rgb[i] = view.getFloat32(i * 4, true);
    return rgb;
  };

  // Dummy 1x1x1 rgba16float 3D LUT & 1x1 transparent 2D texture
  const emptyLutTex = device.createTexture({
    size: [1, 1, 1],
    dimension: '3d',
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: emptyLutTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1]);
  const emptyLutView = emptyLutTex.createView({ dimension: '3d' });

  const emptyTex2d = device.createTexture({
    size: [1, 1],
    format: offscreenFmt,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: emptyTex2d }, new Uint8Array([0, 0, 0, 0]), { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1]);
  const emptyTex2dView = emptyTex2d.createView();

  // Command encoder, render-pass batching, and 512 KB uniform ring buffer
  const UNIFORM_POOL_SIZE = 512 * 1024;
  const uniformPoolBuf = device.createBuffer({
    size: UNIFORM_POOL_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  let uniformCursor = 0;
  let activeEncoder = null;
  let activePass = null;
  let activePassView = null;
  let activePassW = 0;
  let activePassH = 0;
  let pendingTexturesToDestroy = [];

  function deferDestroy(tex) {
    if (tex) pendingTexturesToDestroy.push(tex);
  }

  function endActivePass() {
    if (activePass) {
      activePass.end();
      activePass = null;
      activePassView = null;
      activePassW = 0;
      activePassH = 0;
    }
  }

  function ensureEncoder() {
    if (!activeEncoder) activeEncoder = device.createCommandEncoder();
    return activeEncoder;
  }

  function flushEncoder() {
    endActivePass();
    if (activeEncoder) {
      device.queue.submit([activeEncoder.finish()]);
      activeEncoder = null;
    }
    uniformCursor = 0;
    if (pendingTexturesToDestroy.length > 0) {
      const toDestroy = pendingTexturesToDestroy;
      pendingTexturesToDestroy = [];
      for (const t of toDestroy) { try { t.destroy(); } catch {} }
    }
  }

  function writeUniformSlot(dataView) {
    const byteLen = dataView.byteLength;
    const aligned = Math.ceil(byteLen / uniformAlign) * uniformAlign;
    if (uniformCursor + aligned > UNIFORM_POOL_SIZE) {
      flushEncoder();
    }
    const offset = uniformCursor;
    uniformCursor += aligned;
    device.queue.writeBuffer(uniformPoolBuf, offset, dataView.buffer, dataView.byteOffset, byteLen);
    return { buffer: uniformPoolBuf, offset, size: byteLen };
  }

  const resolveCorrection = createCorrectionTextures(device, deferDestroy);
  const lutTexCache = new Map();

  // Offscreen render target pool (LRU, rgba8unorm)
  const texPoolBuckets = new Map();
  const texPoolLru = [];
  let texPoolBytes = 0;
  const maxTexPoolBytes = 192 * 1024 * 1024;

  function acquireSurface(width, height, region) {
    assertAlive('acquireSurface');
    const w = Math.max(1, Math.min(maxTexSize, Math.round(width)));
    const h = Math.max(1, Math.min(maxTexSize, Math.round(height)));
    const key = w + 'x' + h;
    const bucket = texPoolBuckets.get(key);
    if (bucket && bucket.length > 0) {
      const surf = bucket.pop();
      const idx = texPoolLru.indexOf(surf);
      if (idx >= 0) texPoolLru.splice(idx, 1);
      texPoolBytes -= surf.bytes;
      surf.region = region;
      return surf;
    }
    const tex = device.createTexture({
      size: [w, h],
      format: offscreenFmt,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    });
    const view = tex.createView();
    return { tex, view, format: offscreenFmt, width: w, height: h, region, bytes: w * h * 4, pooled: true };
  }

  function releaseSurface(surface) {
    if (!surface) return;
    if (typeof surface.__consumeDag === 'function') {
      surface.__consumeDag();
      return;
    }
    if (!surface.pooled) return;
    if (activePassView === surface.view) endActivePass();
    const key = surface.width + 'x' + surface.height;
    let bucket = texPoolBuckets.get(key);
    if (!bucket) { bucket = []; texPoolBuckets.set(key, bucket); }
    bucket.push(surface);
    texPoolLru.push(surface);
    texPoolBytes += surface.bytes;
    while (texPoolBytes > maxTexPoolBytes && texPoolLru.length > 0) {
      const old = texPoolLru.shift();
      const b = texPoolBuckets.get(old.width + 'x' + old.height);
      if (b) {
        const i = b.indexOf(old);
        if (i >= 0) b.splice(i, 1);
        if (b.length === 0) texPoolBuckets.delete(old.width + 'x' + old.height);
      }
      texPoolBytes -= old.bytes;
      deferDestroy(old.tex);
    }
  }

  function clearFboPool() {
    flushEncoder();
    for (const s of texPoolLru) { try { s.tex.destroy(); } catch {} }
    texPoolLru.length = 0;
    texPoolBuckets.clear();
    texPoolBytes = 0;
  }

  // Media & leaf texture caches
  const imageTextures = new Map();
  const videoTextures = new Map();
  const spriteAtlasCache = new Map();
  const canvasTextures = new Map();
  const pathMaskTextures = new Map();
  let pathMaskCanvasA = null;
  let pathMaskCanvasB = null;
  let svgRasterCanvas = null;
  let svgRasterCtx = null;
  let externalUploadTex = null;
  let statHtmlLeafRasterizations = 0;
  const canUseHtmlInCanvas = !brokenCopyExternalImage
    && typeof supportsHtmlInCanvas !== 'undefined'
    && supportsHtmlInCanvas
    && typeof device.queue.drawElementImageToTexture === 'function';
  const canvasCheckpoints = new Map();
  const maxCheckpointsPerNode = 64;
  const customPrograms = new Map();
  const evaluatorCache = new Map();
  let currentFrameProvisional = false;

  function createUploadTexture(w, h) {
    const tex = device.createTexture({
      size: [w, h],
      format: offscreenFmt,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    return { tex, view: tex.createView(), width: w, height: h };
  }

  let rgbaUploadScratch = null;
  function uploadRgbaToTexture(entry, src) {
    const w = src.width, h = src.height;
    const raw = src.pixels;
    const bytesPerRow = (w * 4 + 255) & ~255;
    const needed = bytesPerRow * h;
    if (!rgbaUploadScratch || rgbaUploadScratch.byteLength < needed) {
      rgbaUploadScratch = new Uint8Array(needed);
    }
    const dst = rgbaUploadScratch;
    for (let y = 0; y < h; y++) {
      let sOff = y * w * 4;
      let dOff = y * bytesPerRow;
      for (let x = 0; x < w; x++, sOff += 4, dOff += 4) {
        const a = raw[sOff + 3];
        if (a === 255) {
          dst[dOff] = raw[sOff];
          dst[dOff + 1] = raw[sOff + 1];
          dst[dOff + 2] = raw[sOff + 2];
          dst[dOff + 3] = 255;
        } else if (a === 0) {
          dst[dOff] = 0; dst[dOff + 1] = 0; dst[dOff + 2] = 0; dst[dOff + 3] = 0;
        } else {
          const f = a / 255;
          dst[dOff] = Math.round(raw[sOff] * f);
          dst[dOff + 1] = Math.round(raw[sOff + 1] * f);
          dst[dOff + 2] = Math.round(raw[sOff + 2] * f);
          dst[dOff + 3] = a;
        }
      }
    }
    device.queue.writeTexture(
      { texture: entry.tex },
      dst.subarray(0, needed),
      { bytesPerRow, rowsPerImage: h },
      [w, h],
    );
  }

  let videoUploadCanvas = null;
  let videoUploadCtx = null;
  function uploadCanvasViaWriteTexture(entry, srcCanvas) {
    const w = entry.width, h = entry.height;
    let ctx2d = null;
    if (srcCanvas === videoUploadCanvas && videoUploadCtx) {
      ctx2d = videoUploadCtx;
    } else {
      if (!videoUploadCanvas) {
        videoUploadCanvas = document.createElement('canvas');
        videoUploadCtx = videoUploadCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (videoUploadCanvas.width !== w) videoUploadCanvas.width = w;
      if (videoUploadCanvas.height !== h) videoUploadCanvas.height = h;
      videoUploadCtx.globalCompositeOperation = 'copy';
      videoUploadCtx.drawImage(srcCanvas, 0, 0, w, h);
      ctx2d = videoUploadCtx;
    }
    let imgData;
    try {
      imgData = ctx2d.getImageData(0, 0, w, h);
    } catch (error) {
      if (error && error.name === 'SecurityError') {
        throw new Error('Canvas visual was tainted by a cross-origin image; use context.loadImage(id) or set image.crossOrigin = "anonymous".', { cause: error });
      }
      throw error;
    }
    uploadRgbaToTexture(entry, { width: w, height: h, pixels: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength) });
  }
  function uploadDomTexture(entry, source, opaque = false) {
    if (source && source.kind === 'rgba' && source.pixels instanceof Uint8Array) {
      uploadRgbaToTexture(entry, source);
      return;
    }
    const isVideoSrc = (typeof VideoFrame === 'function' && source instanceof VideoFrame)
      || (typeof HTMLVideoElement === 'function' && source instanceof HTMLVideoElement);
    if (isVideoSrc) {
      if (!videoUploadCanvas) {
        videoUploadCanvas = document.createElement('canvas');
        videoUploadCtx = videoUploadCanvas.getContext('2d', { willReadFrequently: brokenCopyExternalImage });
      }
      if (videoUploadCanvas.width !== entry.width) videoUploadCanvas.width = entry.width;
      if (videoUploadCanvas.height !== entry.height) videoUploadCanvas.height = entry.height;
      videoUploadCtx.globalCompositeOperation = 'copy';
      videoUploadCtx.drawImage(source, 0, 0, entry.width, entry.height);
      if (brokenCopyExternalImage) {
        uploadCanvasViaWriteTexture(entry, videoUploadCanvas);
        return;
      }
      device.queue.copyExternalImageToTexture(
        { source: videoUploadCanvas, flipY: false },
        { texture: entry.tex, premultipliedAlpha: true },
        [entry.width, entry.height],
      );
      return;
    }
    if (brokenCopyExternalImage) {
      uploadCanvasViaWriteTexture(entry, source);
      return;
    }
    try {
      device.queue.copyExternalImageToTexture(
        { source, flipY: false },
        { texture: entry.tex, premultipliedAlpha: !opaque },
        [entry.width, entry.height],
      );
    } catch (error) {
      if (error && error.name === 'SecurityError') {
        throw new Error('Canvas visual was tainted by a cross-origin image; use context.loadImage(id) or set image.crossOrigin = "anonymous".', { cause: error });
      }
      throw error;
    }
  }

  function drawSvgImgToCanvas(img, w, h) {
    if (!svgRasterCanvas) {
      svgRasterCanvas = document.createElement('canvas');
      svgRasterCtx = svgRasterCanvas.getContext('2d');
    }
    if (svgRasterCanvas.width !== w) svgRasterCanvas.width = w;
    if (svgRasterCanvas.height !== h) svgRasterCanvas.height = h;
    svgRasterCtx.clearRect(0, 0, w, h);
    svgRasterCtx.drawImage(img, 0, 0, w, h);
    return svgRasterCanvas;
  }

  function cloneCheckpointSnapshot(value) {
    try { return structuredClone(value); } catch { return value; }
  }
  function findNearestCheckpoint(cpKey, targetSec) {
    const store = canvasCheckpoints.get(cpKey);
    if (!store || store.size === 0) return null;
    let best = null;
    for (const entry of store.values()) {
      if (entry.timeSec <= targetSec + 1e-6 && (best === null || entry.timeSec > best.timeSec)) {
        best = entry;
      }
    }
    return best;
  }
  function saveCheckpoint(cpKey, frameIdx, timeSec, snapshot) {
    let store = canvasCheckpoints.get(cpKey);
    if (!store) {
      store = new Map();
      canvasCheckpoints.set(cpKey, store);
    }
    store.delete(frameIdx);
    store.set(frameIdx, { frame: frameIdx, timeSec, snapshot: cloneCheckpointSnapshot(snapshot) });
    while (store.size > maxCheckpointsPerNode) {
      let evictKey;
      for (const k of store.keys()) {
        if (k !== 0) { evictKey = k; break; }
      }
      if (evictKey === undefined) evictKey = store.keys().next().value;
      store.delete(evictKey);
    }
  }

  function segmentAt(frame) {
    const segs = state.document.segments;
    if (!segs || segs.length === 0) return null;
    let lo = 0, hi = segs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const seg = segs[mid];
      if (frame < seg.startFrame) hi = mid - 1;
      else if (frame >= seg.endFrameExclusive) lo = mid + 1;
      else return seg;
    }
    return null;
  }

  function staticSignatureAt(frame) {
    const seg = segmentAt(frame);
    return seg && seg.temporal === 'static' ? seg.signature : null;
  }

  function isOpaqueVideoSource(source) {
    if (!source) return false;
    if (typeof source.format === 'string') return !source.format.includes('A');
    return false;
  }

  function getGpuInfo() {
    return {
      ...gpuInfoObj,
      backend: 'webgpu',
      htmlRasterizer: canUseHtmlInCanvas ? 'html-in-canvas' : 'svg-foreign-object',
    };
  }

  // Scratch uniform typed arrays
  const blitU = new Float32Array(32);
  const videoNormU = new Float32Array(20);
  const blendU = new Float32Array(4);
  const matteU = new Float32Array(4);
  const gaussianBlurU = new Float32Array(8);
  const dropShadowU = new Float32Array(8);
  const borderU = new Float32Array(16);
  const dissolveU = new Float32Array(4);
  const rgbBuf = new ArrayBuffer(160);
  const rgbF32 = new Float32Array(rgbBuf);
  const rgbU32 = new Uint32Array(rgbBuf);
  const blurU = new Float32Array(4);
  const detailBuf = new ArrayBuffer(80);
  const detailF32 = new Float32Array(detailBuf);
  const detailU32 = new Uint32Array(detailBuf);

  function clearTarget(targetView, w, h, rgba) {
    endActivePass();
    const enc = ensureEncoder();
    activePass = enc.beginRenderPass({
      colorAttachments: [{
        view: targetView,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3] },
      }],
    });
    activePass.setViewport(0, 0, w, h, 0, 1);
    activePassView = targetView;
    activePassW = w;
    activePassH = h;
  }

  function drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, texView, quadRect, worldMatrix, opacity, clipRect, blendMode, uvRect = null, uvRot = 0) {
    const ortho = mat4Ortho(targetRegion.x, targetRegion.y, targetRegion.width, targetRegion.height);
    const mvp = mat4Multiply(ortho, worldMatrix);
    for (let i = 0; i < 16; i++) blitU[i] = mvp[i];
    blitU[16] = quadRect.x; blitU[17] = quadRect.y; blitU[18] = quadRect.width; blitU[19] = quadRect.height;
    if (uvRect) {
      blitU[20] = uvRect[0]; blitU[21] = uvRect[1]; blitU[22] = uvRect[2]; blitU[23] = uvRect[3];
    } else {
      blitU[20] = 0; blitU[21] = 0; blitU[22] = 1; blitU[23] = 1;
    }
    if (clipRect) {
      blitU[24] = clipRect.x; blitU[25] = clipRect.y;
      blitU[26] = clipRect.x + clipRect.width; blitU[27] = clipRect.y + clipRect.height;
    } else {
      blitU[24] = 0; blitU[25] = 0; blitU[26] = 0; blitU[27] = 0;
    }
    blitU[28] = opacity;
    blitU[29] = uvRot || 0;
    blitU[30] = clipRect ? 1 : 0;
    blitU[31] = clipRect && clipRect.radius > 0 ? clipRect.radius : 0;

    // Ensure uniform slot fits before reusing/opening a render pass
    const aligned = Math.ceil(blitU.byteLength / uniformAlign) * uniformAlign;
    if (uniformCursor + aligned > UNIFORM_POOL_SIZE) {
      flushEncoder();
    }
    const uBinding = writeUniformSlot(blitU);
    const pipeKey = blendMode === 'none' ? 'none' : (blendMode === 'add' ? 'add' : (blendMode === 'max' ? 'max' : 'over'));
    const pipe = blit2dPipes[targetFmt][pipeKey];
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: texView },
      ],
    });
    if (activePassView !== targetView || activePassW !== targetW || activePassH !== targetH) {
      endActivePass();
      const enc = ensureEncoder();
      activePass = enc.beginRenderPass({
        colorAttachments: [{ view: targetView, loadOp: 'load', storeOp: 'store' }],
      });
      activePass.setViewport(0, 0, targetW, targetH, 0, 1);
      activePassView = targetView;
      activePassW = targetW;
      activePassH = targetH;
    }
    activePass.setPipeline(pipe);
    activePass.setBindGroup(0, bg);
    activePass.draw(6);
  }

  function runFullPass(targetView, w, h, pipe, bindGroup) {
    endActivePass();
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: targetView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    });
    pass.setViewport(0, 0, w, h, 0, 1);
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
  }

  function presentExternalSource(source, outputDensity = 1) {
    assertAlive('presentExternalSource-enter');
    if (!source) return false;
    const srcW = source.displayWidth || source.codedWidth || source.videoWidth || source.naturalWidth || source.width || 0;
    const srcH = source.displayHeight || source.codedHeight || source.videoHeight || source.naturalHeight || source.height || 0;
    if (srcW <= 0 || srcH <= 0) return false;
    const { width: canvasW, height: canvasH } = state.canvas;
    const requestedDensity = (typeof outputDensity === 'number' && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    if (brokenCanvasSwapchain) {
      ensureReadbackCanvas(pixelW, pixelH);
      readbackCtx.globalCompositeOperation = 'copy';
      readbackCtx.drawImage(source, 0, 0, pixelW, pixelH);
      return true;
    }
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    const screenView = ctx.getCurrentTexture().createView();
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    clearTarget(screenView, pixelW, pixelH, [0, 0, 0, 0]);
    if (!externalUploadTex || externalUploadTex.width !== srcW || externalUploadTex.height !== srcH) {
      if (externalUploadTex) deferDestroy(externalUploadTex.tex);
      externalUploadTex = createUploadTexture(srcW, srcH);
    }
    uploadDomTexture(externalUploadTex, source, isOpaqueVideoSource(source));
    drawQuad(screenView, fmt, canvasRegion, pixelW, pixelH, externalUploadTex.view, canvasRegion, mat4Identity(), 1, null, 'none', null, 0);
    flushEncoder();
    assertAlive('presentExternalSource-commit');
    return true;
  }

  function getImageSurface(nodeId, node) {
    const img = document.getElementById(nodeId);
    if (!img || !img.complete || img.naturalWidth === 0) {
      currentFrameProvisional = true;
      return null;
    }
    const key = img.currentSrc || img.src;
    let entry = imageTextures.get(nodeId);
    if (!entry || entry.key !== key || entry.width !== img.naturalWidth || entry.height !== img.naturalHeight) {
      if (entry && (entry.width !== img.naturalWidth || entry.height !== img.naturalHeight)) {
        deferDestroy(entry.tex);
        entry = null;
      }
      if (!entry) entry = createUploadTexture(img.naturalWidth, img.naturalHeight);
      uploadDomTexture(entry, img, false);
      entry.key = key;
      imageTextures.set(nodeId, entry);
    }
    return { tex: entry.tex, view: entry.view, width: entry.width, height: entry.height, region: node.reference, pooled: false };
  }

  const videoColorRemapCache = new Map();
  function yuvColorParams(matrix, fullRange) {
    const kr = matrix === 'bt601' ? 0.299 : 0.2126;
    const kb = matrix === 'bt601' ? 0.114 : 0.0722;
    const kg = 1 - kr - kb;
    const sY = fullRange ? 1 : 219 / 255;
    const oY = fullRange ? 0 : 16 / 255;
    const sC = fullRange ? 1 : 224 / 255;
    const oC = 128 / 255;
    return { kr, kg, kb, sY, oY, sC, oC };
  }
  function computeVideoColorRemap(srcColorSpace, expectedPicture) {
    if (!expectedPicture || expectedPicture.colorMatrix === 'rgb') return null;
    const expectedMatrix = expectedPicture.colorMatrix === 'bt601' ? 'bt601' : 'bt709';
    const rawMat = srcColorSpace?.matrix;
    const actualMatrix = (rawMat === 'smpte170m' || rawMat === 'bt470bg') ? 'bt601' : (rawMat === 'rgb' ? 'rgb' : 'bt709');
    if (actualMatrix === 'rgb' || actualMatrix === expectedMatrix) return null;
    const full = expectedPicture.colorRange === 'full';
    const key = actualMatrix + '->' + expectedMatrix + ':' + (full ? '1' : '0');
    let cached = videoColorRemapCache.get(key);
    if (cached) return cached;
    const a = yuvColorParams(actualMatrix, full);
    const e = yuvColorParams(expectedMatrix, full);
    const aCb = 2 * (1 - a.kb), aCr = 2 * (1 - a.kr);
    const AM = [
      [a.sY * a.kr, a.sY * a.kg, a.sY * a.kb],
      [-a.sC * a.kr / aCb, -a.sC * a.kg / aCb, a.sC * (1 - a.kb) / aCb],
      [a.sC * (1 - a.kr) / aCr, -a.sC * a.kg / aCr, -a.sC * a.kb / aCr],
    ];
    const Ab = [a.oY, a.oC, a.oC];
    const invSY = 1 / e.sY, invSC = 1 / e.sC;
    const rCr = 2 * (1 - e.kr), bCb = 2 * (1 - e.kb);
    const gCb = -2 * e.kb * (1 - e.kb) / e.kg, gCr = -2 * e.kr * (1 - e.kr) / e.kg;
    const EM = [
      [invSY, 0, rCr * invSC],
      [invSY, gCb * invSC, gCr * invSC],
      [invSY, bCb * invSC, 0],
    ];
    const Eb = [
      -(EM[0][0] * e.oY + EM[0][1] * e.oC + EM[0][2] * e.oC),
      -(EM[1][0] * e.oY + EM[1][1] * e.oC + EM[1][2] * e.oC),
      -(EM[2][0] * e.oY + EM[2][1] * e.oC + EM[2][2] * e.oC),
    ];
    const M = [0, 1, 2].map(r => [0, 1, 2].map(c => EM[r][0] * AM[0][c] + EM[r][1] * AM[1][c] + EM[r][2] * AM[2][c]));
    const rows = [
      [M[0][0], M[0][1], M[0][2]],
      [M[1][0], M[1][1], M[1][2]],
      [M[2][0], M[2][1], M[2][2]],
    ];
    const offset = [
      EM[0][0] * Ab[0] + EM[0][1] * Ab[1] + EM[0][2] * Ab[2] + Eb[0],
      EM[1][0] * Ab[0] + EM[1][1] * Ab[1] + EM[1][2] * Ab[2] + Eb[1],
      EM[2][0] * Ab[0] + EM[2][1] * Ab[1] + EM[2][2] * Ab[2] + Eb[2],
    ];
    cached = { rows, offset };
    videoColorRemapCache.set(key, cached);
    return cached;
  }

  function videoNormalizationPlan(videoEntry, src) {
    if (videoEntry.currentFrameOrigin !== 'coded') return null;
    const interp = videoEntry.activeInterpretation ?? videoEntry.interpretation;
    if (!interp) return null;
    const rot = interp.rotationDegrees || 0;
    const sar = interp.sampleAspectRatio;
    const nonSquareSar = Boolean(sar && sar.numerator > 0 && sar.denominator > 0 && sar.numerator !== sar.denominator);
    const colorRemap = computeVideoColorRemap(src.colorSpace, interp.picture);
    const forceOpaque = interp.picture?.alphaMode === 'opaque';
    if (rot === 0 && !nonSquareSar && colorRemap === null) return null;
    return { rot, sar, nonSquareSar, colorRemap, forceOpaque };
  }

  function getVideoSurface(nodeId, node, f) {
    const videoEntry = videosById.get(node.sourceId);
    if (!videoEntry) return null;
    const expectedVideoFrame = videoEntry.frames?.[f] != null;
    const src = videoEntry.currentFrameSource;
    let w, h, norm, entry;
    if (!src) {
      entry = videoTextures.get(node.sourceId);
      if (!entry || entry.frame !== f) {
        if (expectedVideoFrame) currentFrameProvisional = true;
        return null;
      }
      w = entry.width;
      h = entry.height;
      norm = entry.norm ?? null;
    } else {
      const isCoded = videoEntry.currentFrameOrigin === 'coded';
      w = isCoded
        ? (src.visibleRect?.width || src.codedWidth || src.displayWidth || src.width || 0)
        : (src.displayWidth || src.codedWidth || src.naturalWidth || src.width || 0);
      h = isCoded
        ? (src.visibleRect?.height || src.codedHeight || src.displayHeight || src.height || 0)
        : (src.displayHeight || src.codedHeight || src.naturalHeight || src.height || 0);
      if (w <= 0 || h <= 0) {
        if (expectedVideoFrame) currentFrameProvisional = true;
        return null;
      }
      const opaque = isOpaqueVideoSource(src);
      norm = videoNormalizationPlan(videoEntry, src);

      entry = videoTextures.get(node.sourceId);
      if (!entry || entry.width !== w || entry.height !== h) {
        if (entry) deferDestroy(entry.tex);
        entry = createUploadTexture(w, h);
        videoTextures.set(node.sourceId, entry);
      }
      uploadDomTexture(entry, src, opaque);
      entry.frame = f;
      entry.norm = norm;
    }

    if (norm === null) {
      return { tex: entry.tex, view: entry.view, width: w, height: h, region: node.reference, pooled: false };
    }

    const sarRatio = norm.nonSquareSar ? (norm.sar.numerator / norm.sar.denominator) : 1;
    const rawW = w * sarRatio;
    const rawH = h;
    const rotated = norm.rot === 90 || norm.rot === 270;
    const outW = Math.max(1, Math.min(maxTexSize, Math.round(rotated ? rawH : rawW)));
    const outH = Math.max(1, Math.min(maxTexSize, Math.round(rotated ? rawW : rawH)));
    const out = acquireSurface(outW, outH, node.reference);

    if (norm.colorRemap !== null) {
      const r = norm.colorRemap.rows, o = norm.colorRemap.offset;
      videoNormU[0] = r[0][0]; videoNormU[1] = r[0][1]; videoNormU[2] = r[0][2]; videoNormU[3] = 0;
      videoNormU[4] = r[1][0]; videoNormU[5] = r[1][1]; videoNormU[6] = r[1][2]; videoNormU[7] = 0;
      videoNormU[8] = r[2][0]; videoNormU[9] = r[2][1]; videoNormU[10] = r[2][2]; videoNormU[11] = 0;
      videoNormU[12] = o[0]; videoNormU[13] = o[1]; videoNormU[14] = o[2]; videoNormU[15] = 0;
    } else {
      videoNormU.fill(0, 0, 16);
    }
    videoNormU[16] = norm.rot;
    videoNormU[17] = norm.colorRemap !== null ? 1 : 0;
    videoNormU[18] = norm.forceOpaque ? 1 : 0;
    videoNormU[19] = 0;

    const uSlot = writeUniformSlot(videoNormU);
    const bg = device.createBindGroup({
      layout: videoNorm2dPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: uSlot },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: entry.view },
      ],
    });
    runFullPass(out.view, out.width, out.height, videoNorm2dPipe, bg);
    return out;
  }

  // Wire modular html-leaf-rasterizer to pure WebGPU texture handles ({ gpuTex, view, width, height })
  const htmlLeafRasterizer = createHtmlLeafRasterizer({
    getState: () => state,
    getCanvas: () => canvas,
    getMaxTexSize: () => maxTexSize,
    assertAlive,
    createContextLostError,
    waitForFrame: (p, sig) => { flushEncoder(); return waitForFrame(p, sig); },
    canUseHtmlInCanvas,
    ensureDrawableTarget: (nodeId, el, refW, refH, padL, padT, padR, padB) =>
      ensureDrawableTarget(nodeId, el, refW, refH, padL, padT, padR, padB),
    waitDrawablePaint: (frameToken, layoutChanged, signal) => {
      flushEncoder();
      return waitDrawablePaint(canvas, frameToken, layoutChanged, signal);
    },
    createTexture: () => ({ gpuTex: null, view: null, width: 0, height: 0 }),
    deleteTexture: (handle) => {
      if (handle && handle.gpuTex) {
        deferDestroy(handle.gpuTex);
        handle.gpuTex = null;
        handle.view = null;
        handle.width = 0;
        handle.height = 0;
      }
    },
    uploadDomImage: (handle, img) => {
      const w = Math.max(1, img.naturalWidth || img.width || 1);
      const h = Math.max(1, img.naturalHeight || img.height || 1);
      const c = drawSvgImgToCanvas(img, w, h);
      if (!handle.gpuTex || handle.width !== w || handle.height !== h) {
        if (handle.gpuTex) deferDestroy(handle.gpuTex);
        const created = createUploadTexture(w, h);
        handle.gpuTex = created.tex;
        handle.view = created.view;
        handle.width = w;
        handle.height = h;
      }
      if (brokenCopyExternalImage) {
        uploadCanvasViaWriteTexture({ tex: handle.gpuTex, width: w, height: h }, c);
      } else {
        device.queue.copyExternalImageToTexture(
          { source: c, flipY: false },
          { texture: handle.gpuTex, premultipliedAlpha: true },
          [w, h],
        );
      }
    },
    uploadHtmlElement: (handle, targetEl, width, height, _needsAlloc, useExplicitSize, probeExplicit) => {
      flushEncoder();
      if (!handle.gpuTex || handle.width !== width || handle.height !== height) {
        if (handle.gpuTex) deferDestroy(handle.gpuTex);
        const created = createUploadTexture(width, height);
        handle.gpuTex = created.tex;
        handle.view = created.view;
        handle.width = width;
        handle.height = height;
      }
      clearTarget(handle.view, width, height, [0, 0, 0, 0]);
      flushEncoder();
      let readSize = false;
      if (useExplicitSize) {
        if (probeExplicit) {
          const dst = {
            texture: handle.gpuTex,
            premultipliedAlpha: true,
            get size() { readSize = true; return [width, height]; },
          };
          device.queue.drawElementImageToTexture({ source: targetEl }, dst);
        } else {
          device.queue.drawElementImageToTexture(
            { source: targetEl },
            { texture: handle.gpuTex, premultipliedAlpha: true, size: [width, height] },
          );
        }
      } else {
        device.queue.drawElementImageToTexture(
          { source: targetEl },
          { texture: handle.gpuTex, premultipliedAlpha: true },
        );
      }
      return probeExplicit ? readSize : useExplicitSize;
    },
    onRasterized: () => { statHtmlLeafRasterizations += 1; },
  });

  function resolveSurfView(surf) {
    if (!surf) return null;
    if (surf.view) return surf.view;
    if (surf.tex && surf.tex.view) return surf.tex.view;
    return null;
  }

  const rgbaScratchCanvases = new Map();
  function rgbaToCanvas(key, src) {
    let entry = rgbaScratchCanvases.get(key);
    if (!entry) {
      const c = document.createElement('canvas');
      entry = { canvas: c, ctx: c.getContext('2d') };
      rgbaScratchCanvases.set(key, entry);
    }
    if (entry.canvas.width !== src.width) entry.canvas.width = src.width;
    if (entry.canvas.height !== src.height) entry.canvas.height = src.height;
    entry.ctx.putImageData(new ImageData(new Uint8ClampedArray(src.pixels.buffer, src.pixels.byteOffset, src.pixels.byteLength), src.width, src.height), 0, 0);
    return entry.canvas;
  }

  const canvasInputCanvases = new Map();
  async function surfaceToInputCanvas(key, surface) {
    assertAlive('surfaceToInputCanvas-enter');
    const { width, height } = surface;
    const gpuTex = surface.tex?.gpuTex ?? surface.tex;
    const bytesPerRow = (width * 4 + 255) & ~255;
    const readBuf = device.createBuffer({
      size: bytesPerRow * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      endActivePass();
      const enc = ensureEncoder();
      enc.copyTextureToBuffer({ texture: gpuTex }, { buffer: readBuf, bytesPerRow, rowsPerImage: height }, [width, height]);
      flushEncoder();
      await readBuf.mapAsync(GPUMapMode.READ);
      assertAlive('surfaceToInputCanvas-readback');
      const mapped = new Uint8Array(readBuf.getMappedRange());
      const pixels = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        let sOff = y * bytesPerRow;
        let dOff = y * width * 4;
        for (let x = 0; x < width; x++, sOff += 4, dOff += 4) {
          const a = mapped[sOff + 3];
          if (a === 255) {
            pixels[dOff] = mapped[sOff];
            pixels[dOff + 1] = mapped[sOff + 1];
            pixels[dOff + 2] = mapped[sOff + 2];
            pixels[dOff + 3] = 255;
          } else if (a > 0) {
            const inv = 255 / a;
            pixels[dOff] = Math.min(255, Math.round(mapped[sOff] * inv));
            pixels[dOff + 1] = Math.min(255, Math.round(mapped[sOff + 1] * inv));
            pixels[dOff + 2] = Math.min(255, Math.round(mapped[sOff + 2] * inv));
            pixels[dOff + 3] = a;
          }
        }
      }
      readBuf.unmap();
      let entry = canvasInputCanvases.get(key);
      if (!entry) {
        const c = document.createElement('canvas');
        entry = { canvas: c, ctx: c.getContext('2d') };
        canvasInputCanvases.set(key, entry);
      }
      if (entry.canvas.width !== width) entry.canvas.width = width;
      if (entry.canvas.height !== height) entry.canvas.height = height;
      entry.ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
      return entry.canvas;
    } finally {
      try { readBuf.destroy(); } catch {}
    }
  }

  function deleteSpriteAtlas(nodeId) {
    const existing = spriteAtlasCache.get(nodeId);
    if (!existing) return;
    for (const page of existing.pages) deferDestroy(page.tex);
    spriteAtlasCache.delete(nodeId);
  }

  function spriteAffineMat4(spec, ox, oy) {
    const tx = spec.tx || 0, ty = spec.ty || 0;
    const sx = spec.sx ?? 1, sy = spec.sy ?? 1;
    const rot = (spec.rotateDeg || 0) * Math.PI / 180;
    const kx = spec.skewXDeg ? Math.tan(spec.skewXDeg * Math.PI / 180) : 0;
    const ky = spec.skewYDeg ? Math.tan(spec.skewYDeg * Math.PI / 180) : 0;
    if (tx === 0 && ty === 0 && sx === 1 && sy === 1 && rot === 0 && kx === 0 && ky === 0) return mat4Identity();
    const cos = Math.cos(rot), sin = Math.sin(rot);
    const a = sx * (cos - sin * ky);
    const b = sy * (sin + cos * ky);
    const c = sx * (cos * kx - sin);
    const d = sy * (sin * kx + cos);
    const e = ox + tx - (a * ox + c * oy);
    const f = oy + ty - (b * ox + d * oy);
    return [a, b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, e, f, 0, 1];
  }

  function uniquifySvgIds(rootEl, suffix) {
    const idNodes = rootEl.querySelectorAll('[id]');
    if (idNodes.length === 0) return;
    const map = new Map();
    for (const n of idNodes) {
      const oldId = n.getAttribute('id');
      if (!oldId) continue;
      const nextId = oldId + suffix;
      map.set(oldId, nextId);
      n.setAttribute('id', nextId);
    }
    if (map.size === 0) return;
    const rewriteRef = (value) => value.replace(/url\(#([^)]+)\)/g, (m, id) => (map.has(id) ? 'url(#' + map.get(id) + ')' : m));
    for (const n of rootEl.querySelectorAll('*')) {
      for (const attr of Array.from(n.attributes)) {
        if (attr.value.includes('url(#')) {
          n.setAttribute(attr.name, rewriteRef(attr.value));
        } else if ((attr.name === 'href' || attr.name === 'xlink:href') && attr.value.startsWith('#')) {
          const mapped = map.get(attr.value.slice(1));
          if (mapped) n.setAttribute(attr.name, '#' + mapped);
        }
      }
    }
  }

  async function ensureSpriteAtlas(nodeId, node, leaf, density, signal) {
    const el = document.getElementById(nodeId);
    if (!el) return null;
    const plan = leaf.atlas();
    if (!plan || !Array.isArray(plan.items) || plan.items.length === 0) return null;
    const fontKey = htmlLeafRasterizer.fontCatalogMeta();
    const rawLeafCss = state.document.styles[nodeId] || '';
    const refW = node.reference.width, refH = node.reference.height;
    const qDensity = Math.max(0.1, Math.min(4, Math.round(density * 100) / 100));
    const atlasKey = plan.key + '|' + refW + 'x' + refH + '|' + qDensity + '|' + fontKey + '|' + rawLeafCss;
    const existing = spriteAtlasCache.get(nodeId);
    if (existing && existing.key === atlasKey) return existing;

    flushEncoder();
    const fontCssOrPromise = htmlLeafRasterizer.getInlinedFontCssForLeaf(el, rawLeafCss, signal);
    const fontCss = typeof fontCssOrPromise === 'string' ? fontCssOrPromise : await fontCssOrPromise;
    const inlinedLeafCss = await htmlLeafRasterizer.inlineCssUrls(rawLeafCss, signal);
    const scopedCss = inlinedLeafCss.replaceAll('@scope (#' + nodeId + ')', '@scope ([data-hypit-atlas-root])')
      .replaceAll('#' + nodeId, '[data-hypit-atlas-root]');
    const safeCss = ('*{box-sizing:border-box}html,body{margin:0;padding:0;background:transparent}' + fontCss + '\n' + scopedCss).replaceAll(']]>', ']]]]><![CDATA[>');

    const gutter = 2;
    const maxLogicalDim = Math.max(256, Math.floor(Math.min(maxTexSize, 4096) / qDensity));
    const pages = [];
    const itemsMap = new Map();
    let curPage = null;
    const openPage = () => {
      curPage = { width: 0, height: 0, shelfX: gutter, shelfY: gutter, shelfH: 0, entries: [] };
      pages.push(curPage);
    };
    openPage();

    for (let idx = 0; idx < plan.items.length; idx++) {
      const item = plan.items[idx];
      const padL = Math.max(0, Math.ceil(item.pad?.left ?? 0));
      const padT = Math.max(0, Math.ceil(item.pad?.top ?? 0));
      const padR = Math.max(0, Math.ceil(item.pad?.right ?? 0));
      const padB = Math.max(0, Math.ceil(item.pad?.bottom ?? 0));
      const rx = item.rect.x, ry = item.rect.y;
      const rw = Math.max(1, item.rect.width), rh = Math.max(1, item.rect.height);
      const cellW = Math.min(maxLogicalDim - gutter * 2, Math.max(1, Math.ceil(rw + padL + padR)));
      const cellH = Math.min(maxLogicalDim - gutter * 2, Math.max(1, Math.ceil(rh + padT + padB)));
      if (curPage.shelfX + cellW + gutter > maxLogicalDim) {
        curPage.shelfY += curPage.shelfH + gutter;
        curPage.shelfX = gutter;
        curPage.shelfH = 0;
      }
      if (curPage.shelfY + cellH + gutter > maxLogicalDim && curPage.entries.length > 0) {
        openPage();
      }
      const cell = { x: curPage.shelfX, y: curPage.shelfY, w: cellW, h: cellH };
      curPage.shelfX += cellW + gutter;
      if (cellH > curPage.shelfH) curPage.shelfH = cellH;
      curPage.width = Math.max(curPage.width, curPage.shelfX);
      curPage.height = Math.max(curPage.height, curPage.shelfY + curPage.shelfH + gutter);
      const pad = { left: padL, top: padT, right: padR, bottom: padB };
      const entry = { item, idx, cell, rect: { x: rx, y: ry, width: rw, height: rh }, pad, pageIndex: pages.length - 1 };
      curPage.entries.push(entry);
      itemsMap.set(item.id, entry);
    }

    const builtPages = [];
    try {
      for (const page of pages) {
        signal?.throwIfAborted();
        const pageW = Math.max(2, Math.ceil(page.width));
        const pageH = Math.max(2, Math.ceil(page.height));
        let pw = Math.max(1, Math.round(pageW * qDensity));
        let ph = Math.max(1, Math.round(pageH * qDensity));
        if (pw > maxTexSize || ph > maxTexSize) {
          const k = Math.min(maxTexSize / pw, maxTexSize / ph);
          pw = Math.max(1, Math.floor(pw * k));
          ph = Math.max(1, Math.floor(ph * k));
        }
        let body = '';
        for (const entry of page.entries) {
          const clone = el.cloneNode(true);
          clone.removeAttribute('id');
          clone.removeAttribute('drawable');
          clone.setAttribute('data-hypit-atlas-root', '');
          clone.style.display = '';
          clone.style.visibility = 'visible';
          clone.style.position = 'relative';
          clone.style.left = '0';
          clone.style.top = '0';
          clone.style.width = refW + 'px';
          clone.style.height = refH + 'px';
          clone.style.transform = '';
          clone.style.opacity = '1';
          if (typeof entry.item.isolate === 'function') entry.item.isolate(clone);
          uniquifySvgIds(clone, '-s' + entry.idx);
          const xhtml = htmlLeafRasterizer.serializeXml(clone);
          const offX = (entry.pad.left - entry.rect.x).toFixed(3);
          const offY = (entry.pad.top - entry.rect.y).toFixed(3);
          body += '<div style="position:absolute;left:' + entry.cell.x + 'px;top:' + entry.cell.y + 'px;width:' + entry.cell.w + 'px;height:' + entry.cell.h + 'px;overflow:hidden">'
            + '<div style="position:absolute;left:' + offX + 'px;top:' + offY + 'px;width:' + refW + 'px;height:' + refH + 'px">'
            + xhtml + '</div></div>';
        }
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + pw + '" height="' + ph + '" viewBox="0 0 ' + pageW + ' ' + pageH + '">'
          + '<foreignObject x="0" y="0" width="' + pageW + '" height="' + pageH + '">'
          + '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' + pageW + 'px;height:' + pageH + 'px;margin:0;position:relative;overflow:hidden">'
          + '<style><![CDATA[' + safeCss + ']]></style>'
          + body
          + '</div></foreignObject></svg>';
        const svgDataUrl = 'data:image/svg+xml;charset=utf-8,' + svg.replace(/[%#\r\n]/g, ch =>
          ch === '%' ? '%25' : ch === '#' ? '%23' : ch === '\r' ? '%0D' : '%0A'
        );
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.src = svgDataUrl;
        await waitForFrame(img.decode(), signal);
        signal?.throwIfAborted();
        assertAlive('sprite-atlas-upload');
        const created = createUploadTexture(pw, ph);
        const c = drawSvgImgToCanvas(img, pw, ph);
        uploadDomTexture(created, c, false);
        statHtmlLeafRasterizations += 1;
        builtPages.push({ tex: created.tex, view: created.view, width: pageW, height: pageH, pixelW: pw, pixelH: ph });
      }
    } catch (err) {
      for (const p of builtPages) deferDestroy(p.tex);
      throw err;
    }

    deleteSpriteAtlas(nodeId);
    const built = { key: atlasKey, pages: builtPages, items: itemsMap };
    spriteAtlasCache.set(nodeId, built);
    return built;
  }

  async function renderHtmlSpriteLeaf(nodeId, node, leaf, density, signal) {
    const active = leaf.activeSprites;
    if (!active) return null;
    const atlas = await ensureSpriteAtlas(nodeId, node, leaf, density, signal);
    if (!atlas) return null;
    const refW = node.reference.width, refH = node.reference.height;
    const padL = Math.max(0, Math.ceil(node.outset?.left ?? 0));
    const padR = Math.max(0, Math.ceil(node.outset?.right ?? 0));
    const padT = Math.max(0, Math.ceil(node.outset?.top ?? 0));
    const padB = Math.max(0, Math.ceil(node.outset?.bottom ?? 0));
    const totalW = refW + padL + padR;
    const totalH = refH + padT + padB;
    const region = (padL || padR || padT || padB)
      ? { x: node.reference.x - padL, y: node.reference.y - padT, width: totalW, height: totalH }
      : node.reference;
    let pw = Math.max(1, Math.round(totalW * density));
    let ph = Math.max(1, Math.round(totalH * density));
    if (pw > maxTexSize || ph > maxTexSize) {
      const k = Math.min(maxTexSize / pw, maxTexSize / ph);
      pw = Math.max(1, Math.floor(pw * k));
      ph = Math.max(1, Math.floor(ph * k));
    }
    const commands = Array.isArray(active) ? active : (active.sprites ?? []);
    const rootOpacity = Array.isArray(active) ? 1 : (active.opacity ?? 1);
    const rootMat = (!Array.isArray(active) && active.transform)
      ? spriteAffineMat4(
          active.transform,
          node.reference.x + (active.transform.originX ?? refW / 2),
          node.reference.y + (active.transform.originY ?? refH / 2),
        )
      : mat4Identity();

    const surf = acquireSurface(pw, ph, region);
    try {
      clearTarget(surf.view, pw, ph, [0, 0, 0, 0]);
      if (rootOpacity > 1e-5) {
        for (const cmd of commands) {
          const op = (cmd.opacity ?? 1) * rootOpacity;
          if (op <= 1e-5) continue;
          const entry = atlas.items.get(cmd.id);
          if (!entry) continue;
          const page = atlas.pages[entry.pageIndex];
          const r = entry.rect;
          const pad = entry.pad;
          const quadRect = {
            x: node.reference.x + r.x - pad.left,
            y: node.reference.y + r.y - pad.top,
            width: r.width + pad.left + pad.right,
            height: r.height + pad.top + pad.bottom,
          };
          const uvRect = [
            entry.cell.x / page.width,
            entry.cell.y / page.height,
            (entry.cell.x + entry.cell.w) / page.width,
            (entry.cell.y + entry.cell.h) / page.height,
          ];
          const ox = node.reference.x + r.x + (cmd.originX ?? r.width / 2);
          const oy = node.reference.y + r.y + (cmd.originY ?? r.height / 2);
          const localMat = spriteAffineMat4(cmd, ox, oy);
          const worldMat = mat4Multiply(rootMat, localMat);
          let spriteClip = null;
          if (cmd.clipInset) {
            const [ct, cr, cb, cl] = cmd.clipInset;
            const x0 = node.reference.x + r.x + cl * r.width - (cl <= 1e-6 ? pad.left : 0);
            const y0 = node.reference.y + r.y + ct * r.height - (ct <= 1e-6 ? pad.top : 0);
            const x1 = node.reference.x + r.x + (1 - cr) * r.width + (cr <= 1e-6 ? pad.right : 0);
            const y1 = node.reference.y + r.y + (1 - cb) * r.height + (cb <= 1e-6 ? pad.bottom : 0);
            if (x1 <= x0 || y1 <= y0) continue;
            spriteClip = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
          }
          drawQuad(surf.view, offscreenFmt, region, pw, ph, page.view, quadRect, worldMat, op, spriteClip, 'over', uvRect);
        }
      }
      endActivePass();
      return surf;
    } catch (err) {
      releaseSurface(surf);
      throw err;
    }
  }

  function exactTimeFromSeconds(sec) {
    const base = 1000000;
    return Object.freeze({ ticks: String(Math.round(Math.max(0, sec) * base)), timeBase: Object.freeze({ numerator: 1, denominator: base }) });
  }

  function renderCanvasLeaf(nodeId, node, frame, density, signal, resolvedInputs) {
    const leaf = rendersById.get(nodeId);
    const cached = canvasTextures.get(nodeId);
    if (leaf && leaf.state === 'failed') {
      throw leaf.error;
    }
    if (!leaf || !leaf.ready) {
      currentFrameProvisional = true;
      if (cached) return { tex: cached.tex, view: cached.view, width: cached.width, height: cached.height, region: node.reference, pooled: false };
      return null;
    }
    const refW = node.reference.width, refH = node.reference.height;
    let pw = Math.max(1, Math.round(refW * density));
    let ph = Math.max(1, Math.round(refH * density));
    if (pw > maxTexSize || ph > maxTexSize) {
      const k = Math.min(maxTexSize / pw, maxTexSize / ph);
      pw = Math.max(1, Math.floor(pw * k));
      ph = Math.max(1, Math.floor(ph * k));
    }
    const effectiveDensity = pw / refW;
    const df = Math.max(0, Math.min(Math.max(0, state.frameCount - 1), Math.round(frame)));
    const dt = state.frameRate.denominator / state.frameRate.numerator;
    const baseTime = leaf.sourceTimes?.[df] ?? {
      ticks: String(BigInt(programmeFrameAt(df)) * BigInt(state.frameRate.denominator)),
      timeBase: { numerator: 1, denominator: state.frameRate.numerator },
    };
    const rawTime = Math.abs(frame - df) > 1e-6
      ? exactTimeFromSeconds(Math.max(0, seconds(baseTime) + (frame - df) * dt))
      : baseTime;
    const tSec = seconds(rawTime);
    const timeKey = rawTime.ticks + '/' + rawTime.timeBase.numerator + '/' + rawTime.timeBase.denominator;
    const temporal = leaf.temporal ?? node.temporal ?? { mode: 'pure' };
    const hasLiveInputs = Boolean(resolvedInputs && resolvedInputs.size > 0);
    const pf = programmeFrameAt(df) + (frame - df);
    const hasAnimParams = Boolean(leaf.animatedParams && Object.keys(leaf.animatedParams).length > 0);
    const cacheKey = (hasAnimParams ? ('pf=' + pf.toFixed(4) + '|') : '') + timeKey + '|' + pw + 'x' + ph;
    if (!hasLiveInputs && cached && cached.key === cacheKey && (
      temporal.mode === 'pure'
      || (temporal.mode === 'sequential' && leaf.lastTimeSec !== undefined && Math.abs(tSec - leaf.lastTimeSec) <= 1e-6)
    )) {
      return { tex: cached.tex, view: cached.view, width: pw, height: ph, region: node.reference, pooled: false };
    }
    const c = leaf.canvas;
    if (c.width !== pw) c.width = pw;
    if (c.height !== ph) c.height = ph;
    leaf.currentInputs = resolvedInputs ?? null;
    leaf.currentFrame = pf;
    const renderCtx = {
      frame: pf,
      density: effectiveDensity,
      input: name => resolvedInputs?.get(name) ?? null,
      param: (name, fallback) => evalAnimatedParamOn(leaf, name, pf, fallback),
      paramTangent: (name) => evalAnimatedParamTangentOn(leaf, name, pf),
    };
    const canCheckpoint = typeof leaf.captureState === 'function' && typeof leaf.restoreState === 'function';
    const cpKey = state.document.compositor?.subtreeSignatures?.[nodeId] ?? nodeId;
    const cpInterval = Math.max(1, Math.round((state.frameRate.numerator / state.frameRate.denominator) / 2));
    try {
      if (temporal.mode === 'seekable') {
        if (leaf.lastTimeSec === undefined || tSec < leaf.lastTimeSec - 1e-6 || tSec - leaf.lastTimeSec > dt * 1.5) {
          leaf.seek?.(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }));
        }
        leaf.render(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }), effectiveDensity, renderCtx);
      } else if (temporal.mode === 'sequential') {
        const needsPreroll = leaf.lastTimeSec === undefined || tSec < leaf.lastTimeSec - 1e-6 || tSec - leaf.lastTimeSec > dt * 1.5;
        let fullHistoryValid = !needsPreroll || leaf.lastTimeSec === undefined && tSec <= 1e-6;
        if (needsPreroll) {
          const restored = canCheckpoint ? findNearestCheckpoint(cpKey, tSec) : null;
          if (restored !== null) {
            fullHistoryValid = true;
            leaf.restoreState(cloneCheckpointSnapshot(restored.snapshot));
            const steps = dt > 0 ? Math.min(600, Math.max(0, Math.round((tSec - restored.timeSec) / dt))) : 0;
            for (let i = 0; i < steps; i++) {
              signal?.throwIfAborted();
              const stepFrame = restored.frame + i;
              const stepSec = restored.timeSec + i * dt;
              if (i > 0 && stepFrame % cpInterval === 0) {
                saveCheckpoint(cpKey, stepFrame, stepSec, leaf.captureState());
              }
              leaf.render(exactTimeFromSeconds(stepSec), effectiveDensity, renderCtx);
            }
          } else {
            const prerollSec = Math.max(0, seconds(temporal.preroll));
            const startSec = Math.max(0, tSec - prerollSec);
            fullHistoryValid = startSec <= 1e-6;
            leaf.seek?.(exactTimeFromSeconds(startSec));
            const steps = dt > 0 ? Math.min(600, Math.floor((tSec - startSec) / dt)) : 0;
            for (let i = 0; i < steps; i++) {
              signal?.throwIfAborted();
              const stepSec = startSec + i * dt;
              if (canCheckpoint && fullHistoryValid && (i === 0 || i % cpInterval === 0)) {
                saveCheckpoint(cpKey, i, stepSec, leaf.captureState());
              }
              leaf.render(exactTimeFromSeconds(stepSec), effectiveDensity, renderCtx);
            }
          }
        }
        if (canCheckpoint && fullHistoryValid && (df === 0 || df % cpInterval === 0)) {
          saveCheckpoint(cpKey, df, tSec, leaf.captureState());
        }
        signal?.throwIfAborted();
        leaf.render(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }), effectiveDensity, renderCtx);
      } else {
        leaf.render(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }), effectiveDensity, renderCtx);
      }
    } catch (err) {
      throw formatComponentError(leaf, 'render', err, pf);
    } finally {
      leaf.currentInputs = null;
    }
    leaf.lastTimeSec = tSec;
    let entry = cached;
    if (!entry || entry.width !== pw || entry.height !== ph) {
      if (entry) deferDestroy(entry.tex);
      entry = createUploadTexture(pw, ph);
      canvasTextures.set(nodeId, entry);
    }
    uploadDomTexture(entry, c, false);
    entry.key = cacheKey;
    return { tex: entry.tex, view: entry.view, width: pw, height: ph, region: node.reference, pooled: false };
  }

  function evalPathMaskState(node, f) {
    const shapes = node.shapes.map(sh => {
      const path = sh.pathParam ? (evalAnimatedParamOn(node, sh.pathParam, f, sh.path) || sh.path) : sh.path;
      const rawOp = sh.opacityParam
        ? evalAnimatedParamOn(node, sh.opacityParam, f, sh.opacity ?? 1) * (sh.opacityScale ?? 1)
        : (sh.opacity ?? 1);
      return {
        path,
        mode: sh.mode ?? 'add',
        opacity: Math.max(0, Math.min(1, rawOp)),
        invert: sh.invert === true,
      };
    });
    const expansion = node.expansionParam
      ? evalAnimatedParamOn(node, node.expansionParam, f, node.expansion ?? 0)
      : (node.expansion ?? 0);
    const feather = Math.max(0, node.featherParam
      ? evalAnimatedParamOn(node, node.featherParam, f, node.feather ?? 0)
      : (node.feather ?? 0));
    const rawOpacity = node.opacityParam
      ? evalAnimatedParamOn(node, node.opacityParam, f, node.opacity ?? 1) * (node.opacityScale ?? 1)
      : (node.opacity ?? 1);
    return {
      shapes,
      expansion,
      feather,
      opacity: Math.max(0, Math.min(1, rawOpacity)),
    };
  }

  function buildPathMaskPath2D(path, ref, region, w, h) {
    const p2d = new Path2D();
    const pts = path.points;
    if (!pts || pts.length < 2) return p2d;
    const sx = w / Math.max(region.width, 1e-6);
    const sy = h / Math.max(region.height, 1e-6);
    const mapX = nx => ((ref.x + nx * ref.width) - region.x) * sx;
    const mapY = ny => ((ref.y + ny * ref.height) - region.y) * sy;
    const scaleDx = dx => dx * ref.width * sx;
    const scaleDy = dy => dy * ref.height * sy;
    p2d.moveTo(mapX(pts[0].p[0]), mapY(pts[0].p[1]));
    const segCount = path.closed ? pts.length : pts.length - 1;
    for (let i = 0; i < segCount; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const x1 = mapX(a.p[0]), y1 = mapY(a.p[1]);
      const x2 = mapX(b.p[0]), y2 = mapY(b.p[1]);
      const aOut = a.out, bIn = b.in;
      const hasHandles = (aOut && (aOut[0] !== 0 || aOut[1] !== 0)) || (bIn && (bIn[0] !== 0 || bIn[1] !== 0));
      if (hasHandles) {
        const cx1 = x1 + (aOut ? scaleDx(aOut[0]) : 0);
        const cy1 = y1 + (aOut ? scaleDy(aOut[1]) : 0);
        const cx2 = x2 + (bIn ? scaleDx(bIn[0]) : 0);
        const cy2 = y2 + (bIn ? scaleDy(bIn[1]) : 0);
        p2d.bezierCurveTo(cx1, cy1, cx2, cy2, x2, y2);
      } else {
        p2d.lineTo(x2, y2);
      }
    }
    if (path.closed) p2d.closePath();
    return p2d;
  }

  function rasterizePathMask(nodeId, node, q, density, pf) {
    const st = evalPathMaskState(node, pf);
    if (st.opacity <= 0 || st.shapes.length === 0) return null;
    const pw = q.width, ph = q.height;
    const isStatic = node.contract?.temporal === 'static';
    const cached = pathMaskTextures.get(nodeId);
    const staticKey = isStatic ? (pw + 'x' + ph + '@' + q.region.x.toFixed(2) + ',' + q.region.y.toFixed(2) + ',' + q.region.width.toFixed(2) + ',' + q.region.height.toFixed(2)) : null;

    let entry;
    if (isStatic && cached && cached.key === staticKey) {
      entry = cached;
    } else {
      if (!pathMaskCanvasA) pathMaskCanvasA = document.createElement('canvas');
      if (pathMaskCanvasA.width !== pw || pathMaskCanvasA.height !== ph) {
        pathMaskCanvasA.width = pw;
        pathMaskCanvasA.height = ph;
      }
      const mctx = pathMaskCanvasA.getContext('2d');
      mctx.setTransform(1, 0, 0, 1, 0, 0);
      mctx.globalCompositeOperation = 'source-over';
      mctx.globalAlpha = 1;
      mctx.clearRect(0, 0, pw, ph);

      const pxPerUnit = Math.min(pw / Math.max(q.region.width, 1e-6), ph / Math.max(q.region.height, 1e-6));
      const expPx = st.expansion * pxPerUnit;
      const needShapeCanvas = st.shapes.length > 1 || Math.abs(expPx) > ${PATH_MASK_EXPANSION_EPSILON_PX} || st.shapes.some(sh => sh.invert || sh.opacity < 1 || sh.mode !== 'add');

      if (!needShapeCanvas && st.shapes.length === 1) {
        const p2d = buildPathMaskPath2D(st.shapes[0].path, node.reference, q.region, pw, ph);
        mctx.fillStyle = '#ffffff';
        mctx.fill(p2d);
      } else {
        if (!pathMaskCanvasB) pathMaskCanvasB = document.createElement('canvas');
        if (pathMaskCanvasB.width !== pw || pathMaskCanvasB.height !== ph) {
          pathMaskCanvasB.width = pw;
          pathMaskCanvasB.height = ph;
        }
        const sctx = pathMaskCanvasB.getContext('2d');
        for (const sh of st.shapes) {
          const p2d = buildPathMaskPath2D(sh.path, node.reference, q.region, pw, ph);
          sctx.setTransform(1, 0, 0, 1, 0, 0);
          sctx.globalCompositeOperation = 'source-over';
          sctx.globalAlpha = 1;
          sctx.clearRect(0, 0, pw, ph);
          sctx.fillStyle = '#ffffff';
          sctx.fill(p2d);

          const signedExp = sh.mode === 'subtract'
            ? (sh.invert ? expPx : -expPx)
            : (sh.invert ? -expPx : expPx);
          if (signedExp > ${PATH_MASK_EXPANSION_EPSILON_PX}) {
            sctx.globalCompositeOperation = 'source-over';
            sctx.strokeStyle = '#ffffff';
            sctx.lineWidth = signedExp * 2;
            sctx.lineJoin = 'round';
            sctx.lineCap = 'round';
            sctx.stroke(p2d);
          } else if (signedExp < -${PATH_MASK_EXPANSION_EPSILON_PX}) {
            sctx.globalCompositeOperation = 'destination-out';
            sctx.strokeStyle = '#ffffff';
            sctx.lineWidth = (-signedExp) * 2;
            sctx.lineJoin = 'round';
            sctx.lineCap = 'round';
            sctx.stroke(p2d);
          }
          if (sh.invert) {
            sctx.globalCompositeOperation = 'source-out';
            sctx.fillStyle = '#ffffff';
            sctx.fillRect(0, 0, pw, ph);
          }

          mctx.globalAlpha = sh.opacity;
          mctx.globalCompositeOperation = sh.mode === 'subtract'
            ? 'destination-out'
            : sh.mode === 'intersect'
              ? 'destination-in'
              : 'lighter';
          mctx.drawImage(pathMaskCanvasB, 0, 0);
        }
        mctx.globalAlpha = 1;
        mctx.globalCompositeOperation = 'source-over';
      }

      entry = cached;
      if (!entry || entry.width !== pw || entry.height !== ph) {
        if (entry) deferDestroy(entry.tex);
        entry = createUploadTexture(pw, ph);
        pathMaskTextures.set(nodeId, entry);
      }
      uploadDomTexture(entry, pathMaskCanvasA, false);
      entry.key = staticKey;
    }

    if (st.feather <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon} && Math.abs(st.opacity - 1) <= ${PATH_MASK_OPACITY_EPSILON}) {
      return { tex: entry.tex, view: entry.view, width: pw, height: ph, region: q.region, pooled: false };
    }

    const sigma = st.feather * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio};
    const runPathBlurPass = (srcView, dstSurf, dx, dy, passSigma, passDensity, passOpacity) => {
      runGaussianBlur1d(srcView, dstSurf, q.region, dx, dy, passSigma, passDensity, passOpacity, 1, true);
    };

    if (st.feather <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
      const out = acquireSurface(pw, ph, q.region);
      runPathBlurPass(entry.view, out, 1, 0, 0, density, st.opacity);
      return out;
    }

    const blurScale = st.feather > ${PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx} ? 0.25 : st.feather > ${PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx} ? 0.5 : 1;
    const bw = Math.max(1, Math.min(maxTexSize, Math.round(pw * blurScale)));
    const bh = Math.max(1, Math.min(maxTexSize, Math.round(ph * blurScale)));
    const blurX = acquireSurface(bw, bh, q.region);
    const out = acquireSurface(bw, bh, q.region);
    try {
      runPathBlurPass(entry.view, blurX, 1, 0, sigma, density * blurScale, 1);
      runPathBlurPass(blurX.view, out, 0, 1, sigma, density * blurScale, st.opacity);
      return out;
    } finally {
      releaseSurface(blurX);
    }
  }

  function runGaussianBlur1d(srcView, dstSurf, region, dx, dy, sigma, passDensity, passOpacity, channelCode, edgeZero) {
    gaussianBlurU[0] = dx;
    gaussianBlurU[1] = dy;
    gaussianBlurU[2] = sigma;
    gaussianBlurU[3] = passDensity;
    gaussianBlurU[4] = region.width;
    gaussianBlurU[5] = region.height;
    gaussianBlurU[6] = passOpacity;
    gaussianBlurU[7] = (channelCode & 3) | (edgeZero ? 4 : 0);
    const uSlot = writeUniformSlot(gaussianBlurU);
    const bg = device.createBindGroup({
      layout: gaussianBlurPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: uSlot },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: srcView },
      ],
    });
    runFullPass(dstSurf.view, dstSurf.width, dstSurf.height, gaussianBlurPipe, bg);
  }

  function evalColorRgbParam(node, paramName, f, fallbackRgb) {
    if (!paramName) return fallbackRgb;
    const raw = evalAnimatedParamOn(node, paramName, f, null);
    if (typeof raw === 'string' && raw.startsWith('#')) {
      const parsed = animParseHex(raw);
      return [parsed[0], parsed[1], parsed[2]];
    }
    if (Array.isArray(raw) && raw.length >= 3) return [raw[0], raw[1], raw[2]];
    return fallbackRgb;
  }

  function evalDissolveEasing(x, kind) {
    if (kind === 'ease-in') return x * x;
    if (kind === 'ease-out') return 1 - (1 - x) * (1 - x);
    if (kind === 'ease-in-out') return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
    return x;
  }

  const wgslCustomHeaderBase = ${JSON.stringify(`${wgslFullscreenVertex}
struct HypitBuiltins {
  u_reference: vec4<f32>,
  u_region: vec4<f32>,
  u_resolution: vec2<f32>,
  u_frame: f32,
  u_time: f32,
  u_source_time: f32,
  u_density: f32,
  _pad0: vec2<f32>,
};
@group(0) @binding(0) var<uniform> b: HypitBuiltins;
`)};

  const WGSL_PARAM_LAYOUT = {
    f32: { align: 4, size: 4, kind: 'f32' },
    i32: { align: 4, size: 4, kind: 'i32' },
    u32: { align: 4, size: 4, kind: 'u32' },
    'vec2<f32>': { align: 8, size: 8, kind: 'vec2' },
    'vec3<f32>': { align: 16, size: 12, kind: 'vec3' },
    'vec4<f32>': { align: 16, size: 16, kind: 'vec4' },
    'vec2<i32>': { align: 8, size: 8, kind: 'ivec2' },
    'vec4<i32>': { align: 16, size: 16, kind: 'ivec4' },
    'mat4x4<f32>': { align: 16, size: 64, kind: 'mat4' },
  };

  function parseWgslParamsStruct(src) {
    const cleaned = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    const match = /\bstruct\s+Params\s*\{([^}]*)\}/.exec(cleaned);
    if (!match) return { hasParams: false, fields: [], byteLength: 0 };
    const fields = [];
    let offset = 0;
    for (const rawEntry of match[1].split(',')) {
      const part = rawEntry.trim();
      if (!part) continue;
      const m = /^([A-Za-z_]\w*)\s*:\s*([A-Za-z0-9_<>]+)$/.exec(part);
      if (!m) throw new Error('Invalid WGSL Params field: ' + part);
      const info = WGSL_PARAM_LAYOUT[m[2]];
      if (!info) throw new Error('Unsupported WGSL Params field type: ' + m[2]);
      offset = Math.ceil(offset / info.align) * info.align;
      fields.push({ name: m[1], type: info.kind, offset, size: info.size });
      offset += info.size;
    }
    return { hasParams: true, fields, byteLength: Math.max(16, Math.ceil(offset / 16) * 16) };
  }

  function precompileShaders() {
    if (!isAlive()) return;
    const comp = state.document.compositor;
    if (!comp || !comp.nodes) return;
    for (const node of Object.values(comp.nodes)) {
      if (node.kind !== 'shader') continue;
      for (const pass of node.passes) {
        try { getCustomProgram(pass.shader, Object.keys(pass.inputs)); } catch { /* defer diagnostics to draw */ }
      }
    }
  }

  const customBuiltinsF32 = new Float32Array(16);

  function getCustomProgram(shaderIndex, samplerNames) {
    const src = state.document.compositor.shaders[shaderIndex];
    const key = src + '\0' + samplerNames.join(',');
    let entry = customPrograms.get(key);
    if (!entry) {
      const parsed = parseWgslParamsStruct(src);
      const bindingDecls = [];
      const layoutEntries = [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ];
      if (parsed.hasParams) {
        bindingDecls.push('@group(0) @binding(1) var<uniform> u: Params;');
        layoutEntries.push({ binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } });
      }
      if (samplerNames.length > 0) {
        bindingDecls.push('@group(0) @binding(2) var samp: sampler;');
        layoutEntries.push({ binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } });
        for (let i = 0; i < samplerNames.length; i++) {
          bindingDecls.push('@group(0) @binding(' + (3 + i) + ') var ' + samplerNames[i] + ': texture_2d<f32>;');
          layoutEntries.push({
            binding: 3 + i,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          });
        }
      }
      const code = wgslCustomHeaderBase + '\n' + src + '\n' + bindingDecls.join('\n') + '\n';
      const module = device.createShaderModule({ label: 'custom-wgsl-' + shaderIndex, code });
      const bindGroupLayout = device.createBindGroupLayout({ entries: layoutEntries });
      const pipeline = device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
        vertex: { module, entryPoint: 'vs_full' },
        fragment: { module, entryPoint: 'main', targets: [{ format: offscreenFmt }] },
      });
      const paramBuf = parsed.hasParams ? new ArrayBuffer(parsed.byteLength) : null;
      entry = {
        pipeline,
        bindGroupLayout,
        samplers: samplerNames.slice(),
        hasParams: parsed.hasParams,
        fields: parsed.fields,
        paramBuf,
        paramView: paramBuf ? new DataView(paramBuf) : null,
        paramF32: paramBuf ? new Float32Array(paramBuf) : null,
      };
      customPrograms.set(key, entry);
    }
    return entry;
  }

  function writeCustomParams(entry, userValues) {
    const f = entry.paramF32;
    const dv = entry.paramView;
    f.fill(0);
    if (userValues) {
      for (const field of entry.fields) {
        const val = userValues[field.name];
        if (val === undefined) continue;
        const off = field.offset;
        if (field.type === 'f32') {
          dv.setFloat32(off, typeof val === 'number' ? val : val[0], true);
        } else if (field.type === 'i32') {
          dv.setInt32(off, Math.round(typeof val === 'number' ? val : val[0]), true);
        } else if (field.type === 'u32') {
          dv.setUint32(off, (typeof val === 'number' ? val : val[0]) >>> 0, true);
        } else if (field.type === 'vec2') {
          dv.setFloat32(off, val[0] ?? 0, true);
          dv.setFloat32(off + 4, val[1] ?? 0, true);
        } else if (field.type === 'vec3') {
          dv.setFloat32(off, val[0] ?? 0, true);
          dv.setFloat32(off + 4, val[1] ?? 0, true);
          dv.setFloat32(off + 8, val[2] ?? 0, true);
        } else if (field.type === 'vec4') {
          dv.setFloat32(off, val[0] ?? 0, true);
          dv.setFloat32(off + 4, val[1] ?? 0, true);
          dv.setFloat32(off + 8, val[2] ?? 0, true);
          dv.setFloat32(off + 12, val[3] ?? 0, true);
        } else if (field.type === 'ivec2') {
          dv.setInt32(off, Math.round(val[0] ?? 0), true);
          dv.setInt32(off + 4, Math.round(val[1] ?? 0), true);
        } else if (field.type === 'ivec4') {
          for (let i = 0; i < 4; i++) dv.setInt32(off + i * 4, Math.round(val[i] ?? 0), true);
        } else if (field.type === 'mat4') {
          for (let i = 0; i < 16; i++) dv.setFloat32(off + i * 4, val[i] ?? 0, true);
        }
      }
    }
    return writeUniformSlot(f);
  }

  function getEvaluator(nodeId, node) {
    if (node.evaluate === undefined) return null;
    const script = state.document.compositor.evaluators[node.evaluate];
    const cached = evaluatorCache.get(nodeId);
    if (cached && cached.script === script && cached.data === node.data
      && cached.controls === node.controls && cached.animatedParams === node.animatedParams
      && cached.reference === node.reference) {
      return cached.fn;
    }
    const context = Object.freeze({
      reference: Object.freeze({ ...node.reference }),
      frameRate: state.frameRate.numerator / state.frameRate.denominator,
      resource(id) { return node.resources?.[id]; },
      param(name, frame, fallback) { return evalAnimatedParamOn(node, name, frame, fallback); },
      paramTangent(name, frame) { return evalAnimatedParamTangentOn(node, name, frame); },
      controlPosition(name, frame) {
        const indexInPlans = node.controls?.[name];
        const values = indexInPlans === undefined ? undefined : controlPlans[indexInPlans];
        if (values === undefined) throw new Error('Undeclared Control ' + name);
        if (sampleIndices === null) {
          const clamped = Math.max(0, Math.min(values.length - 1, frame));
          const f0 = Math.floor(clamped);
          const f1 = Math.min(values.length - 1, Math.ceil(clamped));
          const v0 = values[f0];
          const v1 = values[f1];
          if (f0 === f1 || !v0 || !v1) return v0 ?? undefined;
          const frac = clamped - f0;
          const s0 = seconds(v0), s1 = seconds(v1);
          return exactTimeFromSeconds(s0 + (s1 - s0) * frac);
        }
        const f0 = Math.floor(frame), f1 = Math.ceil(frame);
        const i0 = sampleIndices.get(f0);
        if (i0 === undefined) return undefined;
        const v0 = values[i0];
        if (f0 === f1 || !v0) return v0 ?? undefined;
        const i1 = sampleIndices.get(f1);
        const v1 = i1 === undefined ? undefined : values[i1];
        if (!v1) return v0;
        const frac = frame - f0;
        const s0 = seconds(v0), s1 = seconds(v1);
        return exactTimeFromSeconds(s0 + (s1 - s0) * frac);
      },
    });
    const factory = new Function('data', 'context', script);
    const fn = factory(structuredClone(node.data), context);
    if (typeof fn !== 'function') throw new Error('Picture compositor evaluator must return a function.');
    evaluatorCache.set(nodeId, { script, data: node.data, controls: node.controls, animatedParams: node.animatedParams, reference: node.reference, fn });
    return fn;
  }

  function runRgbTransfer(rawInputSurf, transferIndex, frame, reference, override) {
    const base = rgbTransfers[transferIndex];
    const linear = override && Object.prototype.hasOwnProperty.call(override, 'linear') ? override.linear : base.linear;
    const correction = base.correction;
    const lut = base.lut;
    const detail = override && Object.prototype.hasOwnProperty.call(override, 'detail') ? override.detail : base.detail;
    const prepared = prepareCorrection(correction);
    const amount = override && override.lutAmount !== undefined
      ? Math.max(0, Math.min(1, override.lutAmount))
      : (lut?.amount ?? 0);
    const table = amount > 0 && lut ? lutTables[lut.table] : undefined;
    if (typeof table?.rgb === 'string') table.rgb = decodeBase64ToFloat32(table.rgb);
    if (!linear && !prepared && !table && !detail) return rawInputSurf;

    const inputSurf = rawInputSurf;
    const { width, height, region } = inputSurf;
    const graded = acquireSurface(width, height, region);
    const hasValidLut = Boolean(table && table.size <= maxCubeSize);
    let lutView = emptyLutView;
    if (hasValidLut) {
      let lutEntry = lutTexCache.get(table);
      if (!lutEntry) {
        const sz = table.size;
        const tex = device.createTexture({
          size: [sz, sz, sz],
          dimension: '3d',
          format: 'rgba16float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        const halfData = table.halfRgba ?? (table.halfRgba = rgbFloatToRgbaHalf(table.rgb));
        const rowBytes = sz * 8;
        const alignedRowBytes = (rowBytes + 255) & ~255;
        let uploadBytes;
        if (alignedRowBytes === rowBytes) {
          uploadBytes = new Uint8Array(halfData.buffer, halfData.byteOffset, halfData.byteLength);
        } else {
          const srcBytes = new Uint8Array(halfData.buffer, halfData.byteOffset, halfData.byteLength);
          uploadBytes = new Uint8Array(alignedRowBytes * sz * sz);
          const totalRows = sz * sz;
          for (let r = 0; r < totalRows; r++) {
            uploadBytes.set(srcBytes.subarray(r * rowBytes, (r + 1) * rowBytes), r * alignedRowBytes);
          }
        }
        device.queue.writeTexture(
          { texture: tex },
          uploadBytes,
          { bytesPerRow: alignedRowBytes, rowsPerImage: sz },
          [sz, sz, sz],
        );
        lutEntry = { tex, view: tex.createView({ dimension: '3d' }) };
        lutTexCache.set(table, lutEntry);
      }
      lutView = lutEntry.view;
      rgbF32[0] = table.minimum[0]; rgbF32[1] = table.minimum[1]; rgbF32[2] = table.minimum[2];
      rgbF32[4] = table.maximum[0]; rgbF32[5] = table.maximum[1]; rgbF32[6] = table.maximum[2];
    } else {
      rgbF32[0] = 0; rgbF32[1] = 0; rgbF32[2] = 0;
      rgbF32[4] = 1; rgbF32[5] = 1; rgbF32[6] = 1;
    }
    const sharpen = detail?.sharpen ?? 0, clarity = detail?.clarity ?? 0;
    const vignette = detail?.vignette ?? 0, grain = detail?.grain ?? 0;
    const inlineDetail = sharpen === 0 && clarity === 0 && (vignette !== 0 || grain !== 0);
    const corr = resolveCorrection(prepared);

    rgbF32[3] = hasValidLut ? amount : 0;
    rgbF32[7] = linear ? 1 : 0;
    if (linear) {
      rgbF32[8] = linear.gains[0]; rgbF32[9] = linear.gains[1]; rgbF32[10] = linear.gains[2];
      rgbF32[11] = linear.contrast;
      rgbF32[12] = linear.pivot;
      rgbF32[13] = linear.saturation;
    } else {
      rgbF32[8] = 1; rgbF32[9] = 1; rgbF32[10] = 1; rgbF32[11] = 1; rgbF32[12] = 0.18; rgbF32[13] = 1;
    }
    if (inlineDetail) {
      rgbF32[14] = 0.75 * Math.abs(vignette);
      rgbF32[15] = vignette < 0 ? 1.0 : 0.0;
      rgbF32[16] = (16 / 255) * grain;
      rgbF32[17] = 1080 / Math.min(reference.width, reference.height);
      rgbF32[18] = 1; rgbF32[19] = 0;
      rgbU32[20] = Math.imul((grain ? grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0;
      rgbU32[21] = corr.rangeCount >>> 0; rgbU32[22] = 0; rgbU32[23] = 0;
      rgbF32[24] = region.x; rgbF32[25] = region.y; rgbF32[26] = region.width; rgbF32[27] = region.height;
      rgbF32[28] = reference.x; rgbF32[29] = reference.y; rgbF32[30] = reference.width; rgbF32[31] = reference.height;
    } else {
      rgbF32[14] = 0; rgbF32[15] = 0; rgbF32[16] = 0; rgbF32[17] = 1;
      rgbF32[18] = 0; rgbF32[19] = 0;
      rgbU32[20] = 0; rgbU32[21] = corr.rangeCount >>> 0; rgbU32[22] = 0; rgbU32[23] = 0;
      rgbF32[24] = 0; rgbF32[25] = 0; rgbF32[26] = 1; rgbF32[27] = 1;
      rgbF32[28] = 0; rgbF32[29] = 0; rgbF32[30] = 1; rgbF32[31] = 1;
    }
    rgbF32[32] = corr.useCorrection ? 1 : 0;
    rgbF32[33] = corr.useChannelCurves ? 1 : 0;
    rgbF32[34] = corr.useSelective ? 1 : 0;
    rgbF32[35] = corr.useSaturationAxis ? 1 : 0;
    rgbF32[36] = corr.vibrance;
    rgbF32[37] = 0; rgbF32[38] = 0; rgbF32[39] = 0;

    const uRgb = writeUniformSlot(rgbF32);
    const bgRgb = device.createBindGroup({
      layout: rgbBindGroupLayout,
      entries: [
        { binding: 0, resource: uRgb },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: resolveSurfView(inputSurf) },
        { binding: 3, resource: lutView },
        { binding: 4, resource: corr.rowsView },
        { binding: 5, resource: corr.boundaryView },
        { binding: 6, resource: corr.rangesView },
      ],
    });
    runFullPass(graded.view, width, height, rgbPipe, bgRgb);

    if (sharpen === 0 && clarity === 0) {
      releaseSurface(inputSurf);
      return graded;
    }

    const sx = width / region.width, sy = height / region.height;
    const fineRadius = Math.max(0.75, Math.min(reference.width * sx, reference.height * sy) / 720);

    const runBlur = (srcView, radius, scale = 1) => {
      const bw = scale < 1 ? Math.max(2, Math.round(width * scale)) : width;
      const bh = scale < 1 ? Math.max(2, Math.round(height * scale)) : height;
      const effRadius = radius * (bw / width);
      let inputView = srcView;
      let downSurf = null;
      if (bw !== width || bh !== height) {
        downSurf = acquireSurface(bw, bh, region);
        clearTarget(downSurf.view, bw, bh, [0, 0, 0, 0]);
        drawQuad(downSurf.view, offscreenFmt, region, bw, bh, srcView, region, mat4Identity(), 1, null, 'none');
        endActivePass();
        inputView = downSurf.view;
      }
      const tmp = acquireSurface(bw, bh, region);
      const dst = acquireSurface(bw, bh, region);

      blurU[0] = effRadius / bw; blurU[1] = 0; blurU[2] = bw; blurU[3] = bh;
      const uH = writeUniformSlot(blurU);
      const bgH = device.createBindGroup({
        layout: blurPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: uH }, { binding: 1, resource: linearSampler }, { binding: 2, resource: inputView }],
      });
      runFullPass(tmp.view, bw, bh, blurPipe, bgH);

      blurU[0] = 0; blurU[1] = effRadius / bh; blurU[2] = bw; blurU[3] = bh;
      const uV = writeUniformSlot(blurU);
      const bgV = device.createBindGroup({
        layout: blurPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: uV }, { binding: 1, resource: linearSampler }, { binding: 2, resource: tmp.view }],
      });
      runFullPass(dst.view, bw, bh, blurPipe, bgV);

      releaseSurface(tmp);
      if (downSurf) releaseSurface(downSurf);
      return dst;
    };

    const coarseScale = (width >= 320 && height >= 180) ? (fineRadius * 4 >= 6 ? 0.25 : 0.5) : 1;
    const fineSurf = sharpen !== 0 ? runBlur(graded.view, fineRadius, 1) : null;
    const coarseSurf = clarity !== 0 ? runBlur(graded.view, fineRadius * 4, coarseScale) : null;
    const out = acquireSurface(width, height, region);

    detailF32[0] = sharpen; detailF32[1] = clarity;
    detailF32[2] = 0.75 * Math.abs(vignette); detailF32[3] = vignette < 0 ? 1.0 : 0.0;
    detailF32[4] = (16 / 255) * grain; detailF32[5] = 1080 / Math.min(reference.width, reference.height);
    detailF32[6] = 0; detailF32[7] = 0;
    detailU32[8] = Math.imul((grain ? grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0;
    detailU32[9] = 0; detailU32[10] = 0; detailU32[11] = 0;
    detailF32[12] = region.x; detailF32[13] = region.y; detailF32[14] = region.width; detailF32[15] = region.height;
    detailF32[16] = reference.x; detailF32[17] = reference.y; detailF32[18] = reference.width; detailF32[19] = reference.height;

    const uDet = writeUniformSlot(detailF32);
    const bgDet = device.createBindGroup({
      layout: detailPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: uDet },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: graded.view },
        { binding: 3, resource: fineSurf ? fineSurf.view : graded.view },
        { binding: 4, resource: coarseSurf ? coarseSurf.view : graded.view },
      ],
    });
    runFullPass(out.view, width, height, detailPipe, bgDet);

    releaseSurface(inputSurf);
    releaseSurface(graded);
    if (fineSurf) releaseSurface(fineSurf);
    if (coarseSurf) releaseSurface(coarseSurf);
    return out;
  }

  function isNodeActive(nodeId, frame) {
    const s = state.document.spans[nodeId];
    if (!s || s.length === 0) return false;
    for (let i = 0; i < s.length; i++) {
      const span = s[i];
      if (frame >= span.startFrame && frame < span.endFrameExclusive) return true;
    }
    return false;
  }

  function computeSpatialClip(ref, clip, clipInset, clipRadius) {
    let rect = (clip === 'reference' || (clipRadius !== undefined && clipRadius > 0)) ? { ...ref } : null;
    if (clipInset) {
      const [t, r, b, l] = clipInset;
      const insetRect = {
        x: ref.x + ref.width * l,
        y: ref.y + ref.height * t,
        width: Math.max(0, ref.width * (1 - l - r)),
        height: Math.max(0, ref.height * (1 - t - b)),
      };
      rect = rect ? rectIntersect(rect, insetRect) : insetRect;
    }
    if (rect && clipRadius !== undefined && clipRadius > 0) {
      rect = { ...rect, radius: clipRadius };
    }
    return rect;
  }

  function temporalSampleSchedule(node, centerFrame) {
    const count = node.samples;
    const shutter = node.shutter;
    const anchor = node.anchor ?? 'centered';
    const offsets = [];
    for (let i = 0; i < count; i++) {
      const u = count === 1 ? 0 : i / (count - 1);
      if (anchor === 'trailing') offsets.push(-shutter * (1 - u));
      else if (anchor === 'leading') offsets.push(shutter * u);
      else offsets.push((u - 0.5) * shutter);
    }
    let weights;
    if (Array.isArray(node.weights) && node.weights.length === count) {
      const sum = node.weights.reduce((a, b) => a + b, 0) || 1;
      weights = node.weights.map(w => w / sum);
    } else if (node.decay !== undefined && node.decay < 1) {
      const raw = offsets.map(off => Math.pow(node.decay, Math.abs(off)));
      const sum = raw.reduce((a, b) => a + b, 0) || 1;
      weights = raw.map(w => w / sum);
    } else {
      weights = new Array(count).fill(1 / count);
    }
    return offsets.map((off, i) => ({
      sampleFrame: Math.max(0, Math.min(state.frameCount - 1, centerFrame + off)),
      weight: weights[i],
    }));
  }

  function compositorChildIds(node) {
    if (!node) return [];
    switch (node.kind) {
      case 'box': return node.children;
      case 'crop':
      case 'remap':
      case 'rgb-transfer':
      case 'gaussian-blur':
      case 'drop-shadow':
      case 'border':
      case 'spatial':
      case 'temporal': return [node.input];
      case 'dissolve': return [node.outgoing, node.incoming];
      case 'alpha-mask': return [node.content, node.matte];
      case 'alpha-mix': return [node.content, node.effect, node.matte];
      case 'shader': return Object.values(node.inputs);
      case 'canvas-leaf': return node.inputs ? Object.values(node.inputs) : [];
      default: return [];
    }
  }

  const liveTransforms = new Map();
  function setLiveTransforms(entries) {
    liveTransforms.clear();
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && Array.isArray(entry[1]) && entry[1].length === 16) {
        liveTransforms.set(entry[0], entry[1]);
      }
    }
  }

  async function renderFrame(frame, signal, outputDensity = 1, policy = null, presentToScreen = true, overrideTargetSurf = null, overrideBgRgba = null) {
    assertAlive('renderFrame-enter');
    const comp = state.document.compositor;
    if (!comp) throw new Error('Missing Picture compositor document.');
    currentFrameProvisional = false;
    const liveUnwrapped = new Set();
    const { width: canvasW, height: canvasH, background, alpha } = state.canvas;
    const requestedDensity = (typeof outputDensity === 'number' && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    const rootDensity = pixelW / canvasW;
    const frameToken = typeof getHicFrameToken === 'function' ? getHicFrameToken() : 0;
    const frameHtmlLeafSurfaces = new Map();

    const pFrameAt = f => {
      if (outputFrames === null) return f;
      const clamped = Math.max(0, Math.min(outputFrames.length - 1, f));
      const f0 = Math.floor(clamped), f1 = Math.min(outputFrames.length - 1, Math.ceil(clamped));
      return f0 === f1 ? outputFrames[f0] : outputFrames[f0] + (outputFrames[f1] - outputFrames[f0]) * (clamped - f0);
    };
    const nearestDiscrete = f => Math.max(0, Math.min(state.frameCount - 1, Math.round(f)));
    const timeSecAt = f => pFrameAt(f) * state.frameRate.denominator / state.frameRate.numerator;
    const evalCache = new Map();
    const supportCache = new Map();
    const dagCountsByFrame = new Map();
    const dagSurfaceCache = new Map();

    function dagUseCountsFor(df) {
      let counts = dagCountsByFrame.get(df);
      if (counts) return counts;
      counts = new Map();
      const expanded = new Set();
      const visit = id => {
        const node = comp.nodes[id];
        if (!node || !isNodeActive(id, df)) return;
        counts.set(id, (counts.get(id) || 0) + 1);
        if (expanded.has(id)) return;
        expanded.add(id);
        for (const childId of compositorChildIds(node)) visit(childId);
      };
      visit(comp.root);
      dagCountsByFrame.set(df, counts);
      return counts;
    }

    async function acquireSharedSurface(nodeId, density, f) {
      const df = nearestDiscrete(f);
      const useCount = dagUseCountsFor(df).get(nodeId) || 1;
      const key = nodeId + '@' + f + '@' + Math.round(density * 1000);
      let entry = dagSurfaceCache.get(key);
      if (!entry) {
        let surf = await evalToSurface(nodeId, density, null, f, true);
        if (!surf) return null;
        entry = { key, surf, remaining: useCount, released: false };
        dagSurfaceCache.set(key, entry);
      }
      return entry;
    }

    function consumeDagEntry(entry) {
      if (!entry || entry.released) return;
      entry.remaining -= 1;
      if (entry.remaining <= 0) {
        entry.released = true;
        dagSurfaceCache.delete(entry.key);
        releaseSurface(entry.surf);
      }
    }

    function releaseDagCache() {
      for (const entry of dagSurfaceCache.values()) {
        if (!entry.released) {
          entry.released = true;
          releaseSurface(entry.surf);
        }
      }
      dagSurfaceCache.clear();
    }

    function evalDynamic(nodeId, node, f = frame) {
      const cacheKey = f === frame ? nodeId : nodeId + '@' + f;
      if (evalCache.has(cacheKey)) return evalCache.get(cacheKey);
      const pf = pFrameAt(f);
      node.__currentFrame = pf;
      let result = null;
      if (node.kind === 'spatial') {
        const fn = getEvaluator(nodeId, node);
        result = fn ? fn(pf) : (node.state ?? {});
      } else if (node.kind === 'shader') {
        const fn = getEvaluator(nodeId, node);
        const df = nearestDiscrete(f);
        const sourceTime = node.sourceTimes?.[df];
        const bound = evalUniformBindings(node, pf);
        const dyn = fn ? fn(sourceTime !== undefined ? exactTimeFromSeconds(seconds(sourceTime) + (f - df) * state.frameRate.denominator / state.frameRate.numerator) : pf, rootDensity) : {};
        result = {
          uniforms: { ...(node.uniforms ?? {}), ...(bound ?? {}), ...(dyn?.uniforms ?? {}) },
          spatial: dyn?.spatial ?? (node.spatial && node.spatial !== 'render' ? node.spatial : undefined),
        };
      } else if (node.kind === 'rgb-transfer') {
        const fn = getEvaluator(nodeId, node);
        result = fn ? fn(pf) : null;
      } else if (node.kind === 'html-leaf' && node.spatial === 'render') {
        const record = pictureGeometry.get(nodeId);
        result = record?.state ?? {};
      }
      evalCache.set(cacheKey, result);
      return result;
    }

    function nodeSupport(nodeId, f = frame) {
      const unwrapped = liveUnwrapped.has(nodeId);
      const cacheKey = (unwrapped ? '~' : '') + (f === frame ? nodeId : nodeId + '@' + f);
      if (supportCache.has(cacheKey)) return supportCache.get(cacheKey);
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) { const e = rectEmpty(); supportCache.set(cacheKey, e); return e; }
      let rect;
      if (node.kind === 'image' || node.kind === 'video' || node.kind === 'canvas-leaf') {
        rect = node.reference;
      } else if (node.kind === 'html-leaf') {
        rect = node.outset ? rectExpand(node.reference, node.outset) : node.reference;
      } else if (node.kind === 'crop') {
        rect = rectIntersect(nodeSupport(node.input, f), node.rect);
      } else if (node.kind === 'remap') {
        rect = projectPicture(nodeSupport(node.input, f), node.matrix);
      } else if (node.kind === 'rgb-transfer') {
        rect = nodeSupport(node.input, f);
      } else if (node.kind === 'gaussian-blur') {
        const base = nodeSupport(node.input, f);
        rect = node.outset ? rectExpand(base, node.outset) : base;
      } else if (node.kind === 'drop-shadow') {
        const base = nodeSupport(node.input, f);
        rect = node.outset ? rectExpand(base, node.outset) : base;
      } else if (node.kind === 'border') {
        rect = rectUnion([nodeSupport(node.input, f), node.reference]);
      } else if (node.kind === 'dissolve') {
        rect = rectUnion([nodeSupport(node.outgoing, f), nodeSupport(node.incoming, f)]);
      } else if (node.kind === 'temporal') {
        const schedule = temporalSampleSchedule(node, f);
        rect = rectUnion(schedule.map(s => nodeSupport(node.input, s.sampleFrame)));
      } else if (node.kind === 'alpha-mask') {
        rect = node.invert ? nodeSupport(node.content, f) : rectIntersect(nodeSupport(node.content, f), nodeSupport(node.matte, f));
      } else if (node.kind === 'alpha-mix') {
        rect = rectUnion([nodeSupport(node.content, f), nodeSupport(node.effect, f)]);
      } else if (node.kind === 'path-mask') {
        const st = evalPathMaskState(node, pFrameAt(f));
        if (st.opacity <= 0 || st.shapes.length === 0) {
          rect = rectEmpty();
        } else {
          const ref = node.reference;
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          let hasInvertedShape = false;
          for (const sh of st.shapes) {
            if (sh.invert) hasInvertedShape = true;
            for (const pt of sh.path.points) {
              const px = ref.x + pt.p[0] * ref.width;
              const py = ref.y + pt.p[1] * ref.height;
              if (px < minX) minX = px;
              if (py < minY) minY = py;
              if (px > maxX) maxX = px;
              if (py > maxY) maxY = py;
              if (pt.in) {
                const ix = px + pt.in[0] * ref.width, iy = py + pt.in[1] * ref.height;
                if (ix < minX) minX = ix;
                if (iy < minY) minY = iy;
                if (ix > maxX) maxX = ix;
                if (iy > maxY) maxY = iy;
              }
              if (pt.out) {
                const ox = px + pt.out[0] * ref.width, oy = py + pt.out[1] * ref.height;
                if (ox < minX) minX = ox;
                if (oy < minY) minY = oy;
                if (ox > maxX) maxX = ox;
                if (oy > maxY) maxY = oy;
              }
            }
          }
          if (!Number.isFinite(minX)) {
            rect = rectEmpty();
          } else {
            rect = { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) };
            if (hasInvertedShape) rect = rectUnion([rect, ref]);
            const pad = Math.max(0, st.expansion) + Math.max(0, st.feather) * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio * PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier} + ${PATH_MASK_AA_MARGIN_PX};
            rect = rectExpand(rect, { top: pad, right: pad, bottom: pad, left: pad });
            if (node.outset) rect = rectUnion([rect, rectExpand(ref, node.outset)]);
          }
        }
      } else if (node.kind === 'box') {
        if (node.opacity !== undefined && node.opacity <= 0) rect = rectEmpty();
        else {
          rect = rectUnion(node.children.map(cid => nodeSupport(cid, f)));
          if (node.clip) rect = rectIntersect(rect, node.reference);
          if (node.matrix) rect = projectPicture(rect, node.matrix);
          else if (node.scale !== undefined || node.offset !== undefined) {
            const s = node.scale ?? 1;
            const [ox, oy] = node.offset ?? [0, 0];
            rect = mapAxisAlignedRect(rect, mat4TranslateScale(ox, oy, s, s));
          }
        }
      } else if (node.kind === 'spatial') {
        const ev = evalDynamic(nodeId, node, f) ?? {};
        if (ev.opacity !== undefined && ev.opacity <= 0) rect = rectEmpty();
        else {
          rect = nodeSupport(node.input, f);
          if (ev.includeReference) rect = rectUnion([rect, node.reference]);
          if (ev.outset) rect = rectExpand(rect, ev.outset);
          const clipRect = computeSpatialClip(node.reference, ev.clip, ev.clipInset, ev.clipRadius);
          if (clipRect) rect = rectIntersect(rect, clipRect);
          if (ev.transform) rect = projectPicture(rect, ev.transform);
        }
      } else if (node.kind === 'shader') {
        const ev = evalDynamic(nodeId, node, f);
        const sp = ev?.spatial ?? {};
        const inputIds = Object.values(node.inputs);
        rect = inputIds.length === 0 ? node.reference : rectUnion(inputIds.map(cid => nodeSupport(cid, f)));
        if (sp.includeReference) rect = rectUnion([rect, node.reference]);
        for (const pass of node.passes) if (pass.outset) rect = rectExpand(rect, pass.outset);
        if (sp.outset) rect = rectExpand(rect, sp.outset);
        const clipRect = computeSpatialClip(node.reference, sp.clip, sp.clipInset);
        if (clipRect) rect = rectIntersect(rect, clipRect);
        if (sp.transform) rect = projectPicture(rect, sp.transform);
      } else {
        rect = rectEmpty();
      }
      if (!unwrapped) {
        const liveM = liveTransforms.get(nodeId);
        if (liveM) rect = projectPicture(rect, liveM);
      }
      supportCache.set(cacheKey, rect);
      return rect;
    }

    function quantizeRegion(rect, density) {
      const d = Math.max(1e-3, density);
      const x = Math.floor(rect.x * d) / d;
      const y = Math.floor(rect.y * d) / d;
      let w = Math.max(1, Math.ceil((rect.x + rect.width - x) * d));
      let h = Math.max(1, Math.ceil((rect.y + rect.height - y) * d));
      if (w > maxTexSize || h > maxTexSize) {
        const k = Math.min(maxTexSize / w, maxTexSize / h);
        w = Math.max(1, Math.floor(w * k));
        h = Math.max(1, Math.floor(h * k));
      }
      return { region: { x, y, width: w / d, height: h / d }, width: w, height: h };
    }

    async function evalToSurface(nodeId, density, requestedRegion, f = frame, bypassShared = false) {
      signal?.throwIfAborted();
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) return null;
      const sup = nodeSupport(nodeId, f);
      if (sup.width <= 0 || sup.height <= 0) return null;
      const target = requestedRegion ? rectIntersect(sup, requestedRegion) : sup;
      if (target.width <= 0 || target.height <= 0) return null;
      if (!bypassShared && (dagUseCountsFor(df).get(nodeId) || 0) > 1) {
        const entry = await acquireSharedSurface(nodeId, density, f);
        if (!entry) return null;
        let consumed = false;
        return {
          ...entry.surf,
          pooled: false,
          __consumeDag() {
            if (consumed) return;
            consumed = true;
            consumeDagEntry(entry);
          },
        };
      }

      async function resolveCanvasInputSource(childId, inputKey, inputDensity, sampleFrame) {
        let curId = childId;
        let curNode = comp.nodes[curId];
        while (curNode && curNode.kind === 'box' && curNode.children.length === 1
          && curNode.opacity === undefined && (curNode.blendMode === undefined || curNode.blendMode === 'normal')
          && !curNode.clip && !curNode.matrix && curNode.scale === undefined && curNode.offset === undefined) {
          curId = curNode.children[0];
          curNode = comp.nodes[curId];
        }
        if (!curNode || !isNodeActive(curId, nearestDiscrete(sampleFrame))) return null;
        if (curNode.kind === 'image') {
          const img = document.getElementById(curId);
          return img && img.complete && img.naturalWidth > 0 ? img : null;
        }
        if (curNode.kind === 'video') {
          const videoEntry = videosById.get(curNode.sourceId);
          const src = videoEntry?.currentFrameSource ?? null;
          if (!src) return null;
          if (videoNormalizationPlan(videoEntry, src) === null) {
            if (src.kind === 'rgba' && src.pixels instanceof Uint8Array) return rgbaToCanvas(inputKey, src);
            return src;
          }
        }
        const surf = await evalToSurface(childId, inputDensity, null, sampleFrame);
        if (!surf) return null;
        try {
          return await surfaceToInputCanvas(inputKey, surf);
        } finally {
          releaseSurface(surf);
        }
      }

      if (!liveUnwrapped.has(nodeId) && liveTransforms.has(nodeId)) {
        const q = quantizeRegion(target, density);
        const out = acquireSurface(q.width, q.height, q.region);
        try {
          clearTarget(out.view, q.width, q.height, [0, 0, 0, 0]);
          await renderIntoTarget(nodeId, out.tex, out.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, density, f, true);
          endActivePass();
          return out;
        } catch (err) {
          releaseSurface(out);
          throw err;
        }
      }

      if (node.kind === 'image') return getImageSurface(nodeId, node);
      if (node.kind === 'video') return getVideoSurface(nodeId, node, df);
      if (node.kind === 'canvas-leaf') {
        let resolvedInputs = null;
        if (node.inputs && Object.keys(node.inputs).length > 0) {
          resolvedInputs = new Map();
          for (const [name, childId] of Object.entries(node.inputs)) {
            const src = await resolveCanvasInputSource(childId, nodeId + ':' + name, density, f);
            if (src !== null) resolvedInputs.set(name, src);
          }
        }
        return renderCanvasLeaf(nodeId, node, f, density, signal, resolvedInputs);
      }
      if (node.kind === 'temporal') {
        const schedule = temporalSampleSchedule(node, f);
        const q = quantizeRegion(target, density);
        const acc = acquireSurface(q.width, q.height, q.region);
        const sampleSurf = acquireSurface(q.width, q.height, q.region);
        const blend = node.mode === 'max' ? 'max' : 'add';
        try {
          clearTarget(acc.view, q.width, q.height, [0, 0, 0, 0]);
          endActivePass();
          for (const { sampleFrame, weight } of schedule) {
            signal?.throwIfAborted();
            if (weight <= 0) continue;
            clearTarget(sampleSurf.view, q.width, q.height, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sampleSurf.tex, sampleSurf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, density, sampleFrame);
            endActivePass();
            drawQuad(acc.view, offscreenFmt, q.region, q.width, q.height, sampleSurf.view, q.region, mat4Identity(), node.mode === 'max' ? 1 : weight, null, blend);
            flushEncoder();
          }
          return acc;
        } catch (err) {
          releaseSurface(acc);
          throw err;
        } finally {
          releaseSurface(sampleSurf);
        }
      }
      if (node.kind === 'html-leaf') {
        const leaf = rendersById.get(nodeId);
        if (leaf && leaf.activeSprites !== null && typeof leaf.atlas === 'function') {
          const spriteSurf = await renderHtmlSpriteLeaf(nodeId, node, leaf, density, signal);
          if (spriteSurf !== null) return spriteSurf;
        }
        const pre = frameHtmlLeafSurfaces.get(nodeId);
        if (pre && pre.density >= density - 1e-6) return pre.surf;
        flushEncoder();
        return await htmlLeafRasterizer.rasterize(nodeId, node, density, signal, frameToken);
      }
      if (node.kind === 'rgb-transfer') {
        const q = quantizeRegion(target, density);
        const inp = acquireSurface(q.width, q.height, q.region);
        try {
          clearTarget(inp.view, inp.width, inp.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, inp.tex, inp.view, offscreenFmt, inp.region, inp.width, inp.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          const override = node.evaluate !== undefined ? (evalDynamic(nodeId, node, f) ?? null) : null;
          return runRgbTransfer(inp, node.transfer, df, node.reference, override);
        } catch (err) {
          releaseSurface(inp);
          throw err;
        }
      }
      if (node.kind === 'alpha-mask') {
        const q = quantizeRegion(target, density);
        const contentSurf = acquireSurface(q.width, q.height, q.region);
        const matteSurf = acquireSurface(q.width, q.height, q.region);
        try {
          clearTarget(contentSurf.view, q.width, q.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.content, contentSurf.tex, contentSurf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          clearTarget(matteSurf.view, q.width, q.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.matte, matteSurf.tex, matteSurf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          const out = acquireSurface(q.width, q.height, q.region);
          const rawOp = node.opacityParam
            ? evalAnimatedParamOn(node, node.opacityParam, pFrameAt(f), node.opacity ?? 1) * (node.opacityScale ?? 1)
            : (node.opacity ?? 1);
          matteU[0] = node.mode === 'luma' ? 1 : 0;
          matteU[1] = node.invert ? 1 : 0;
          matteU[2] = Math.max(0, Math.min(1, rawOp));
          matteU[3] = 0;
          const uSlot = writeUniformSlot(matteU);
          const bg = device.createBindGroup({
            layout: mattePipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: uSlot },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: contentSurf.view },
              { binding: 3, resource: matteSurf.view },
            ],
          });
          runFullPass(out.view, q.width, q.height, mattePipe, bg);
          return out;
        } finally {
          releaseSurface(contentSurf);
          releaseSurface(matteSurf);
        }
      }
      if (node.kind === 'alpha-mix') {
        const q = quantizeRegion(target, density);
        const contentSurf = acquireSurface(q.width, q.height, q.region);
        let effectSurf = null;
        let matteSurf = null;
        try {
          clearTarget(contentSurf.view, q.width, q.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.content, contentSurf.tex, contentSurf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          effectSurf = acquireSurface(q.width, q.height, q.region);
          matteSurf = acquireSurface(q.width, q.height, q.region);
          clearTarget(effectSurf.view, q.width, q.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.effect, effectSurf.tex, effectSurf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          clearTarget(matteSurf.view, q.width, q.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.matte, matteSurf.tex, matteSurf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          const out = acquireSurface(q.width, q.height, q.region);
          const rawOp = node.opacityParam
            ? evalAnimatedParamOn(node, node.opacityParam, pFrameAt(f), node.opacity ?? 1) * (node.opacityScale ?? 1)
            : (node.opacity ?? 1);
          matteU[0] = node.mode === 'luma' ? 1 : 0;
          matteU[1] = node.invert ? 1 : 0;
          matteU[2] = Math.max(0, Math.min(1, rawOp));
          matteU[3] = 0;
          const uSlot = writeUniformSlot(matteU);
          const bg = device.createBindGroup({
            layout: alphaMixPipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: uSlot },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: contentSurf.view },
              { binding: 3, resource: effectSurf.view },
              { binding: 4, resource: matteSurf.view },
            ],
          });
          runFullPass(out.view, q.width, q.height, alphaMixPipe, bg);
          return out;
        } finally {
          releaseSurface(contentSurf);
          if (effectSurf) releaseSurface(effectSurf);
          if (matteSurf) releaseSurface(matteSurf);
        }
      }
      if (node.kind === 'path-mask') {
        return rasterizePathMask(nodeId, node, quantizeRegion(target, density), density, pFrameAt(f));
      }
      if (node.kind === 'gaussian-blur') {
        const pf = pFrameAt(f);
        const radius = Math.max(0, node.radiusParam ? evalAnimatedParamOn(node, node.radiusParam, pf, node.radius) : node.radius);
        const rawOp = node.opacityParam
          ? evalAnimatedParamOn(node, node.opacityParam, pf, node.opacity ?? 1) * (node.opacityScale ?? 1)
          : (node.opacity ?? 1);
        const op = Math.max(0, Math.min(1, rawOp));
        const channelCode = node.channel === 'luma' ? 2 : (node.channel === 'alpha' ? 1 : 0);
        const edgeZero = node.edgeMode === 'zero';
        const qFull = quantizeRegion(sup, density);
        const srcSurf = acquireSurface(qFull.width, qFull.height, qFull.region);
        try {
          clearTarget(srcSurf.view, qFull.width, qFull.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, srcSurf.tex, srcSurf.view, offscreenFmt, qFull.region, qFull.width, qFull.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          if (radius <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon} && channelCode === 0 && Math.abs(op - 1) <= 1e-6) {
            return srcSurf;
          }
          const sigma = radius <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}
            ? 0
            : Math.max(radius * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio}, ${PICTURE_GAUSSIAN_BLUR.minSigma});
          const blurScale = node.scale ?? (radius > ${PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx} ? 0.25 : radius > ${PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx} ? 0.5 : 1);
          const bw = Math.max(1, Math.min(maxTexSize, Math.round(qFull.width * blurScale)));
          const bh = Math.max(1, Math.min(maxTexSize, Math.round(qFull.height * blurScale)));
          const passDensity = density * blurScale;
          const blurX = acquireSurface(bw, bh, qFull.region);
          const out = acquireSurface(bw, bh, qFull.region);
          try {
            runGaussianBlur1d(srcSurf.view, blurX, qFull.region, 1, 0, sigma, passDensity, 1, channelCode, edgeZero);
            runGaussianBlur1d(blurX.view, out, qFull.region, 0, 1, sigma, passDensity, op, channelCode === 0 ? 0 : 1, edgeZero);
            return out;
          } finally {
            releaseSurface(blurX);
          }
        } finally {
          if (radius > ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon} || channelCode !== 0 || Math.abs(op - 1) > 1e-6) {
            releaseSurface(srcSurf);
          }
        }
      }
      if (node.kind === 'drop-shadow') {
        const pf = pFrameAt(f);
        const blur = Math.max(0, node.blurParam ? evalAnimatedParamOn(node, node.blurParam, pf, node.blur) : node.blur);
        const rawOp = node.opacityParam
          ? evalAnimatedParamOn(node, node.opacityParam, pf, node.opacity) * (node.opacityScale ?? 1)
          : node.opacity;
        const op = Math.max(0, Math.min(1, rawOp));
        const color = evalColorRgbParam(node, node.colorParam, pf, node.color);
        let offset = node.offset;
        if (node.offsetParam) {
          const v = evalAnimatedParamOn(node, node.offsetParam, pf, node.offset);
          if (Array.isArray(v) && v.length >= 2) offset = [v[0], v[1]];
        } else if (node.offsetXParam || node.offsetYParam) {
          offset = [
            node.offsetXParam ? evalAnimatedParamOn(node, node.offsetXParam, pf, node.offset[0]) : node.offset[0],
            node.offsetYParam ? evalAnimatedParamOn(node, node.offsetYParam, pf, node.offset[1]) : node.offset[1],
          ];
        }
        const qFull = quantizeRegion(sup, density);
        const srcSurf = acquireSurface(qFull.width, qFull.height, qFull.region);
        let blurX = null;
        let blurY = null;
        try {
          clearTarget(srcSurf.view, qFull.width, qFull.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, srcSurf.tex, srcSurf.view, offscreenFmt, qFull.region, qFull.width, qFull.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          const sigma = blur <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}
            ? 0
            : Math.max(blur * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio}, ${PICTURE_GAUSSIAN_BLUR.minSigma});
          const blurScale = node.scale ?? (blur > ${PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx} ? 0.25 : blur > ${PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx} ? 0.5 : 1);
          const bw = Math.max(1, Math.min(maxTexSize, Math.round(qFull.width * blurScale)));
          const bh = Math.max(1, Math.min(maxTexSize, Math.round(qFull.height * blurScale)));
          const passDensity = density * blurScale;
          blurX = acquireSurface(bw, bh, qFull.region);
          blurY = acquireSurface(bw, bh, qFull.region);
          runGaussianBlur1d(srcSurf.view, blurX, qFull.region, 1, 0, sigma, passDensity, 1, 1, true);
          runGaussianBlur1d(blurX.view, blurY, qFull.region, 0, 1, sigma, passDensity, 1, 1, true);
          const out = acquireSurface(qFull.width, qFull.height, qFull.region);
          dropShadowU[0] = color[0]; dropShadowU[1] = color[1]; dropShadowU[2] = color[2]; dropShadowU[3] = op;
          dropShadowU[4] = offset[0]; dropShadowU[5] = offset[1]; dropShadowU[6] = qFull.region.width; dropShadowU[7] = qFull.region.height;
          const uSlot = writeUniformSlot(dropShadowU);
          const bg = device.createBindGroup({
            layout: dropShadowPipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: uSlot },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: srcSurf.view },
              { binding: 3, resource: blurY.view },
            ],
          });
          runFullPass(out.view, qFull.width, qFull.height, dropShadowPipe, bg);
          return out;
        } finally {
          releaseSurface(srcSurf);
          if (blurX) releaseSurface(blurX);
          if (blurY) releaseSurface(blurY);
        }
      }
      if (node.kind === 'border') {
        const pf = pFrameAt(f);
        const width = Math.max(0, node.widthParam ? evalAnimatedParamOn(node, node.widthParam, pf, node.width) : node.width);
        const color = evalColorRgbParam(node, node.colorParam, pf, node.color);
        const qFull = quantizeRegion(sup, density);
        const srcSurf = acquireSurface(qFull.width, qFull.height, qFull.region);
        try {
          clearTarget(srcSurf.view, qFull.width, qFull.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, srcSurf.tex, srcSurf.view, offscreenFmt, qFull.region, qFull.width, qFull.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          const out = acquireSurface(qFull.width, qFull.height, qFull.region);
          borderU[0] = color[0]; borderU[1] = color[1]; borderU[2] = color[2]; borderU[3] = width;
          borderU[4] = qFull.region.x; borderU[5] = qFull.region.y; borderU[6] = qFull.region.width; borderU[7] = qFull.region.height;
          borderU[8] = node.reference.x; borderU[9] = node.reference.y; borderU[10] = node.reference.width; borderU[11] = node.reference.height;
          borderU[12] = qFull.width; borderU[13] = qFull.height; borderU[14] = 0; borderU[15] = 0;
          const uSlot = writeUniformSlot(borderU);
          const bg = device.createBindGroup({
            layout: borderPipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: uSlot },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: srcSurf.view },
            ],
          });
          runFullPass(out.view, qFull.width, qFull.height, borderPipe, bg);
          return out;
        } finally {
          releaseSurface(srcSurf);
        }
      }
      if (node.kind === 'dissolve') {
        const pf = pFrameAt(f);
        const ctrlName = node.control ?? 'progress';
        const ctrlSec = readControlTimeSec(node.controls, ctrlName, pf);
        const rawP = Math.max(0, Math.min(1, ctrlSec / Math.max(1e-6, node.durationSeconds)));
        const progress = evalDissolveEasing(rawP, node.easing ?? 'linear');
        const qFull = quantizeRegion(sup, density);
        const outSurf = acquireSurface(qFull.width, qFull.height, qFull.region);
        const inSurf = acquireSurface(qFull.width, qFull.height, qFull.region);
        try {
          clearTarget(outSurf.view, qFull.width, qFull.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.outgoing, outSurf.tex, outSurf.view, offscreenFmt, qFull.region, qFull.width, qFull.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          clearTarget(inSurf.view, qFull.width, qFull.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.incoming, inSurf.tex, inSurf.view, offscreenFmt, qFull.region, qFull.width, qFull.height, mat4Identity(), 1, null, density, f);
          endActivePass();
          const out = acquireSurface(qFull.width, qFull.height, qFull.region);
          dissolveU[0] = progress; dissolveU[1] = 0; dissolveU[2] = 0; dissolveU[3] = 0;
          const uSlot = writeUniformSlot(dissolveU);
          const bg = device.createBindGroup({
            layout: dissolvePipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: uSlot },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: outSurf.view },
              { binding: 3, resource: inSurf.view },
            ],
          });
          runFullPass(out.view, qFull.width, qFull.height, dissolvePipe, bg);
          return out;
        } finally {
          releaseSurface(outSurf);
          releaseSurface(inSurf);
        }
      }
      if (node.kind === 'shader') {
        const ev = evalDynamic(nodeId, node, f);
        const sp = ev?.spatial ?? {};
        const inputIds = Object.values(node.inputs);
        let baseRegion = inputIds.length === 0 ? node.reference : rectUnion(inputIds.map(cid => nodeSupport(cid, f)));
        if (sp.includeReference) baseRegion = rectUnion([baseRegion, node.reference]);
        if (baseRegion.width <= 0 || baseRegion.height <= 0) return null;
        let currentRegion = baseRegion;
        for (const pass of node.passes) if (pass.outset) currentRegion = rectExpand(currentRegion, pass.outset);
        if (sp.outset) currentRegion = rectExpand(currentRegion, sp.outset);
        const clipRect = computeSpatialClip(node.reference, sp.clip, sp.clipInset);
        if (clipRect) currentRegion = rectIntersect(currentRegion, clipRect);
        if (currentRegion.width <= 0 || currentRegion.height <= 0) return null;
        const pf = pFrameAt(f);
        const tSec = timeSecAt(f);
        const sourceTime = node.sourceTimes?.[df];
        const sourceTimeSec = sourceTime !== undefined ? (seconds(sourceTime) + (f - df) * state.frameRate.denominator / state.frameRate.numerator) : tSec;

        const qFull = quantizeRegion(currentRegion, density);
        const buffers = new Map();
        const ownedBuffers = [];
        try {
          for (const [inputName, childId] of Object.entries(node.inputs)) {
            const surf = acquireSurface(qFull.width, qFull.height, qFull.region);
            clearTarget(surf.view, surf.width, surf.height, [0, 0, 0, 0]);
            await renderIntoTarget(childId, surf.tex, surf.view, offscreenFmt, qFull.region, qFull.width, qFull.height, mat4Identity(), 1, null, density, f);
            endActivePass();
            buffers.set(inputName, surf);
            ownedBuffers.push(surf);
          }

          let lastSurf = null;
          for (const pass of node.passes) {
            const passScale = pass.scale ?? 1;
            const passW = Math.max(1, Math.min(maxTexSize, Math.round(qFull.width * passScale)));
            const passH = Math.max(1, Math.min(maxTexSize, Math.round(qFull.height * passScale)));
            const outSurf = acquireSurface(passW, passH, qFull.region);
            const samplerNames = Object.keys(pass.inputs);
            const entry = getCustomProgram(pass.shader, samplerNames);
            customBuiltinsF32[0] = node.reference.x; customBuiltinsF32[1] = node.reference.y;
            customBuiltinsF32[2] = node.reference.width; customBuiltinsF32[3] = node.reference.height;
            customBuiltinsF32[4] = qFull.region.x; customBuiltinsF32[5] = qFull.region.y;
            customBuiltinsF32[6] = qFull.region.width; customBuiltinsF32[7] = qFull.region.height;
            customBuiltinsF32[8] = passW; customBuiltinsF32[9] = passH;
            customBuiltinsF32[10] = pf;
            customBuiltinsF32[11] = inputIds.length === 0 ? sourceTimeSec : tSec;
            customBuiltinsF32[12] = sourceTimeSec;
            customBuiltinsF32[13] = density * passScale;
            customBuiltinsF32[14] = 0; customBuiltinsF32[15] = 0;
            const bSlot = writeUniformSlot(customBuiltinsF32);
            const bgEntries = [{ binding: 0, resource: bSlot }];
            if (entry.hasParams) {
              bgEntries.push({ binding: 1, resource: writeCustomParams(entry, ev?.uniforms) });
            }
            if (entry.samplers.length > 0) {
              bgEntries.push({ binding: 2, resource: linearSampler });
              for (let i = 0; i < entry.samplers.length; i++) {
                const samplerName = entry.samplers[i];
                const sourceKey = pass.inputs[samplerName];
                const src = sourceKey !== undefined ? buffers.get(sourceKey) : null;
                if (sourceKey !== undefined && !src) throw new Error('Missing shader pass input ' + sourceKey);
                bgEntries.push({ binding: 3 + i, resource: src ? src.view : emptyTex2dView });
              }
            }
            const bg = device.createBindGroup({ layout: entry.bindGroupLayout, entries: bgEntries });
            runFullPass(outSurf.view, passW, passH, entry.pipeline, bg);
            buffers.set(pass.id, outSurf);
            ownedBuffers.push(outSurf);
            lastSurf = outSurf;
          }
          for (const s of ownedBuffers) if (s !== lastSurf) releaseSurface(s);
          return lastSurf;
        } catch (err) {
          for (const s of ownedBuffers) releaseSurface(s);
          throw err;
        }
      }

      // General fallback: render node into a tight pooled surface
      const q = quantizeRegion(target, density);
      const out = acquireSurface(q.width, q.height, q.region);
      try {
        clearTarget(out.view, q.width, q.height, [0, 0, 0, 0]);
        await renderIntoTarget(nodeId, out.tex, out.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, density, f, true);
        endActivePass();
        return out;
      } catch (err) {
        releaseSurface(out);
        throw err;
      }
    }

    async function renderIntoTarget(nodeId, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, density, f = frame, bypassShared = false) {
      signal?.throwIfAborted();
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) return;
      const isDestructiveStencil = node.kind === 'box' && (node.blendMode === 'stencil-alpha' || node.blendMode === 'stencil-luma');
      if (opacity <= 0) {
        if (isDestructiveStencil && targetTex !== null) {
          clearTarget(targetView, targetW, targetH, [0, 0, 0, 0]);
        }
        return;
      }
      const sup = nodeSupport(nodeId, f);
      if (sup.width <= 0 || sup.height <= 0) {
        if (isDestructiveStencil && targetTex !== null) {
          clearTarget(targetView, targetW, targetH, [0, 0, 0, 0]);
        }
        return;
      }

      const worldSup = projectPicture(sup, worldMatrix);
      const visibleWorld = rectIntersect(worldSup, targetRegion);
      if (visibleWorld.width <= 0 || visibleWorld.height <= 0) {
        if (isDestructiveStencil && targetTex !== null) {
          clearTarget(targetView, targetW, targetH, [0, 0, 0, 0]);
        }
        return;
      }

      const liveM = !liveUnwrapped.has(nodeId) ? liveTransforms.get(nodeId) : undefined;
      if (liveM) {
        const nextWorld = mat4Multiply(worldMatrix, liveM);
        liveUnwrapped.add(nodeId);
        try {
          if (clipRect) {
            if (canPropagateClip(clipRect, liveM)) {
              await renderIntoTarget(nodeId, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, nextWorld, opacity, unmapAxisAlignedRect(clipRect, liveM), density, f, bypassShared);
            } else {
              const q = quantizeRegion(sup, density);
              const surf = acquireSurface(q.width, q.height, q.region);
              try {
                clearTarget(surf.view, q.width, q.height, [0, 0, 0, 0]);
                await renderIntoTarget(nodeId, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, liveM, 1, null, density, f, bypassShared);
                endActivePass();
                drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity, clipRect, 'over');
              } finally {
                releaseSurface(surf);
              }
            }
          } else {
            await renderIntoTarget(nodeId, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, nextWorld, opacity, null, density, f, bypassShared);
          }
        } finally {
          liveUnwrapped.delete(nodeId);
        }
        return;
      }

      if (!bypassShared && node.kind !== 'shader' && (dagUseCountsFor(df).get(nodeId) || 0) > 1) {
        const entry = await acquireSharedSurface(nodeId, density, f);
        if (!entry) return;
        try {
          drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, resolveSurfView(entry.surf), entry.surf.region, worldMatrix, opacity, clipRect, 'over');
        } finally {
          consumeDagEntry(entry);
        }
        return;
      }

      if (node.kind === 'box') {
        const boxOpacity = node.opacity ?? 1;
        const blendMode = node.blendMode ?? 'normal';
        if (boxOpacity <= 0) {
          if (isDestructiveStencil && targetTex !== null) {
            clearTarget(targetView, targetW, targetH, [0, 0, 0, 0]);
          }
          return;
        }
        let localMatrix = mat4Identity();
        let childDensity = density;
        if (node.matrix) {
          localMatrix = node.matrix;
          childDensity = density * pictureMagnification(sup, node.matrix);
        } else if (node.scale !== undefined || node.offset !== undefined) {
          const s = node.scale ?? 1;
          const [ox, oy] = node.offset ?? [0, 0];
          localMatrix = mat4TranslateScale(ox, oy, s, s);
          childDensity = density * Math.abs(s);
        }
        const nextWorld = mat4Multiply(worldMatrix, localMatrix);

        if (blendMode !== 'normal' && targetTex !== null && targetFmt === offscreenFmt) {
          const layer = acquireSurface(targetW, targetH, targetRegion);
          const backdrop = acquireSurface(targetW, targetH, targetRegion);
          try {
            clearTarget(layer.view, targetW, targetH, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, layer.tex, layer.view, offscreenFmt, targetRegion, targetW, targetH, nextWorld, 1, node.clip ? node.reference : null, childDensity, f);
            }
            endActivePass();
            const enc = ensureEncoder();
            enc.copyTextureToTexture({ texture: targetTex }, { texture: backdrop.tex }, [targetW, targetH]);
            blendU[0] = BLEND_MODES[blendMode] ?? 0;
            blendU[1] = opacity * boxOpacity;
            blendU[2] = 0; blendU[3] = 0;
            const uBl = writeUniformSlot(blendU);
            const bg = device.createBindGroup({
              layout: blendPipe.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: uBl },
                { binding: 1, resource: backdrop.view },
                { binding: 2, resource: layer.view },
              ],
            });
            runFullPass(targetView, targetW, targetH, blendPipe, bg);
          } finally {
            releaseSurface(layer);
            releaseSurface(backdrop);
          }
          return;
        }

        const needIsolation = node.isolate === true
          || (opacity * boxOpacity < 1 && node.children.length > 1)
          || (node.clip && !isAxisAligned2d(nextWorld));
        if (needIsolation) {
          const childRect = node.clip ? rectIntersect(rectUnion(node.children.map(cid => nodeSupport(cid, f))), node.reference) : rectUnion(node.children.map(cid => nodeSupport(cid, f)));
          if (childRect.width <= 0 || childRect.height <= 0) return;
          const q = quantizeRegion(childRect, childDensity);
          const surf = acquireSurface(q.width, q.height, q.region);
          try {
            clearTarget(surf.view, q.width, q.height, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, childDensity, f);
            }
            endActivePass();
            drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, nextWorld, opacity * boxOpacity, clipRect, 'over');
          } finally {
            releaseSurface(surf);
          }
          return;
        }

        let childClip = clipRect;
        const canPropBoxClip = canPropagateClip(childClip, localMatrix);
        if (node.clip && isAxisAligned2d(nextWorld) && !(childClip && childClip.radius > 0)) {
          if (childClip && canPropBoxClip) {
            childClip = rectIntersect(unmapAxisAlignedRect(childClip, localMatrix), node.reference);
          } else {
            childClip = node.reference;
          }
        } else if (childClip && canPropBoxClip && !(childClip.radius > 0 && (node.clip || node.children.length > 1))) {
          childClip = unmapAxisAlignedRect(childClip, localMatrix);
        } else if (childClip) {
          const q = quantizeRegion(sup, density);
          const surf = acquireSurface(q.width, q.height, q.region);
          try {
            clearTarget(surf.view, q.width, q.height, [0, 0, 0, 0]);
            const innerClip = node.clip ? node.reference : null;
            for (const childId of node.children) {
              await renderIntoTarget(childId, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, localMatrix, 1, innerClip, childDensity, f);
            }
            endActivePass();
            drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity * boxOpacity, clipRect, 'over');
          } finally {
            releaseSurface(surf);
          }
          return;
        }
        for (const childId of node.children) {
          await renderIntoTarget(childId, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, nextWorld, opacity * boxOpacity, childClip, childDensity, f);
        }
        return;
      }

      if (node.kind === 'remap') {
        const nextWorld = mat4Multiply(worldMatrix, node.matrix);
        const childDensity = density * pictureMagnification(nodeSupport(node.input, f), node.matrix);
        if (clipRect) {
          if (canPropagateClip(clipRect, node.matrix)) {
            await renderIntoTarget(node.input, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, nextWorld, opacity, unmapAxisAlignedRect(clipRect, node.matrix), childDensity, f);
          } else {
            const q = quantizeRegion(sup, density);
            const surf = acquireSurface(q.width, q.height, q.region);
            try {
              clearTarget(surf.view, q.width, q.height, [0, 0, 0, 0]);
              await renderIntoTarget(node.input, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, node.matrix, 1, null, childDensity, f);
              endActivePass();
              drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity, clipRect, 'over');
            } finally {
              releaseSurface(surf);
            }
          }
          return;
        }
        await renderIntoTarget(node.input, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, nextWorld, opacity, null, childDensity, f);
        return;
      }

      if (node.kind === 'crop') {
        if (clipRect && clipRect.radius > 0 && !rectContains(node.rect, clipRect)) {
          const q = quantizeRegion(sup, density);
          const surf = acquireSurface(q.width, q.height, q.region);
          try {
            clearTarget(surf.view, q.width, q.height, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, node.rect, density, f);
            endActivePass();
            drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity, clipRect, 'over');
          } finally {
            releaseSurface(surf);
          }
          return;
        }
        const nextClip = clipRect
          ? (clipRect.radius > 0 ? clipRect : rectIntersect(clipRect, node.rect))
          : node.rect;
        if (nextClip.width <= 0 || nextClip.height <= 0) return;
        await renderIntoTarget(node.input, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, worldMatrix, opacity, nextClip, density, f);
        return;
      }

      if (node.kind === 'spatial') {
        const ev = evalDynamic(nodeId, node, f) ?? {};
        const op = ev.opacity ?? 1;
        if (op <= 0) return;
        const m = ev.transform ?? mat4Identity();
        const nextWorld = mat4Multiply(worldMatrix, m);
        const childDensity = ev.transform ? density * pictureMagnification(nodeSupport(node.input, f), m) : density;
        const localClip = computeSpatialClip(node.reference, ev.clip, ev.clipInset, ev.clipRadius);
        const inputNode = comp.nodes[node.input];
        const isGroup = inputNode?.kind === 'box' && inputNode.children.length > 1;
        const hasRadiusConflict = Boolean(
          (localClip && localClip.radius > 0 && clipRect !== null)
          || (clipRect && clipRect.radius > 0 && localClip !== null)
          || (localClip && localClip.radius > 0 && isGroup),
        );
        const needIsolation = (opacity * op < 1 && isGroup) || (clipRect !== null && !canPropagateClip(clipRect, m)) || hasRadiusConflict;
        if (needIsolation) {
          let inputRect = nodeSupport(node.input, f);
          if (localClip) inputRect = rectIntersect(inputRect, localClip);
          if (inputRect.width <= 0 || inputRect.height <= 0) return;
          const q = quantizeRegion(inputRect, childDensity);
          const surf = acquireSurface(q.width, q.height, q.region);
          try {
            clearTarget(surf.view, q.width, q.height, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, localClip, childDensity, f);
            endActivePass();
            if (clipRect && (!canPropagateClip(clipRect, m) || (localClip && localClip.radius > 0) || clipRect.radius > 0)) {
              const q2 = quantizeRegion(sup, density);
              const surf2 = acquireSurface(q2.width, q2.height, q2.region);
              try {
                clearTarget(surf2.view, q2.width, q2.height, [0, 0, 0, 0]);
                drawQuad(surf2.view, offscreenFmt, q2.region, q2.width, q2.height, surf.view, surf.region, m, op, null, 'over');
                endActivePass();
                drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf2.view, surf2.region, worldMatrix, opacity, clipRect, 'over');
              } finally { releaseSurface(surf2); }
            } else {
              drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, nextWorld, opacity * op, clipRect ? unmapAxisAlignedRect(clipRect, m) : null, 'over');
            }
          } finally {
            releaseSurface(surf);
          }
          return;
        }
        let nextClip = localClip;
        if (clipRect) {
          const mappedClip = unmapAxisAlignedRect(clipRect, m);
          nextClip = nextClip ? rectIntersect(nextClip, mappedClip) : mappedClip;
        }
        await renderIntoTarget(node.input, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, nextWorld, opacity * op, nextClip, childDensity, f);
        return;
      }

      if (node.kind === 'shader') {
        const ev = evalDynamic(nodeId, node, f);
        const sp = ev?.spatial ?? {};
        const m = sp.transform ?? mat4Identity();
        const nextWorld = mat4Multiply(worldMatrix, m);
        const childDensity = sp.transform ? density * pictureMagnification(sup, m) : density;
        const surf = await evalToSurface(nodeId, childDensity, null, f);
        if (!surf) return;
        try {
          if (clipRect && !canPropagateClip(clipRect, m)) {
            const q = quantizeRegion(sup, density);
            const clipped = acquireSurface(q.width, q.height, q.region);
            try {
              clearTarget(clipped.view, q.width, q.height, [0, 0, 0, 0]);
              drawQuad(clipped.view, offscreenFmt, q.region, q.width, q.height, surf.view, surf.region, m, 1, null, 'over');
              endActivePass();
              drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, clipped.view, clipped.region, worldMatrix, opacity, clipRect, 'over');
            } finally { releaseSurface(clipped); }
          } else {
            const nextClip = clipRect ? unmapAxisAlignedRect(clipRect, m) : null;
            drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, nextWorld, opacity, nextClip, 'over');
          }
        } finally {
          releaseSurface(surf);
        }
        return;
      }

      let requestedRegion = null;
      if (isAxisAligned2d(worldMatrix)) {
        requestedRegion = unmapAxisAlignedRect(targetRegion, worldMatrix);
        if (clipRect) requestedRegion = rectIntersect(requestedRegion, clipRect);
      } else if (clipRect) {
        requestedRegion = clipRect;
      }
      const surf = await evalToSurface(nodeId, density, requestedRegion, f);
      if (!surf) return;
      try {
        drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, resolveSurfView(surf), surf.region, worldMatrix, opacity, clipRect, 'over', null, surf.uvRot || 0);
      } finally {
        releaseSurface(surf);
      }
    }

    async function preRasterizeHtmlLeaves(rootId, targetRegion, density) {
      const pending = new Map();
      const collect = (nodeId, curRegion, worldMatrix, opacity, clipRect, curDensity, f) => {
        if (opacity <= 0) return;
        const node = comp.nodes[nodeId];
        const df = nearestDiscrete(f);
        if (!node || !isNodeActive(nodeId, df)) return;
        const sup = nodeSupport(nodeId, f);
        if (sup.width <= 0 || sup.height <= 0) return;
        const worldSup = projectPicture(sup, worldMatrix);
        const visibleWorld = rectIntersect(worldSup, curRegion);
        if (visibleWorld.width <= 0 || visibleWorld.height <= 0) return;
        const liveM = !liveUnwrapped.has(nodeId) ? liveTransforms.get(nodeId) : undefined;
        if (liveM) {
          const nextWorld = mat4Multiply(worldMatrix, liveM);
          const nextClip = clipRect && isAxisAligned2d(liveM) ? unmapAxisAlignedRect(clipRect, liveM) : null;
          liveUnwrapped.add(nodeId);
          try {
            collect(nodeId, curRegion, nextWorld, opacity, nextClip, curDensity, f);
          } finally {
            liveUnwrapped.delete(nodeId);
          }
          return;
        }
        if (node.kind === 'html-leaf') {
          if (clipRect) {
            const clipped = rectIntersect(sup, clipRect);
            if (clipped.width <= 0 || clipped.height <= 0) return;
          }
          const leaf = rendersById.get(nodeId);
          if (leaf && leaf.activeSprites !== null && typeof leaf.atlas === 'function') return;
          const prev = pending.get(nodeId);
          if (prev === undefined || curDensity > prev) pending.set(nodeId, curDensity);
          return;
        }
        if (node.kind === 'path-mask' || node.kind === 'image' || node.kind === 'video') {
          return;
        }
        if (node.kind === 'canvas-leaf') {
          if (node.inputs) {
            for (const cid of Object.values(node.inputs)) {
              collect(cid, nodeSupport(cid, f), mat4Identity(), 1, null, curDensity, f);
            }
          }
          return;
        }
        if (node.kind === 'box') {
          const boxOpacity = node.opacity ?? 1;
          if (boxOpacity <= 0) return;
          let localMatrix = mat4Identity();
          let childDensity = curDensity;
          if (node.matrix) {
            localMatrix = node.matrix;
            childDensity = curDensity * pictureMagnification(sup, node.matrix);
          } else if (node.scale !== undefined || node.offset !== undefined) {
            const s = node.scale ?? 1;
            const [ox, oy] = node.offset ?? [0, 0];
            localMatrix = mat4TranslateScale(ox, oy, s, s);
            childDensity = curDensity * Math.abs(s);
          }
          const nextWorld = mat4Multiply(worldMatrix, localMatrix);
          let childClip = clipRect;
          if (node.clip && isAxisAligned2d(nextWorld)) {
            childClip = (childClip && isAxisAligned2d(localMatrix))
              ? rectIntersect(unmapAxisAlignedRect(childClip, localMatrix), node.reference)
              : node.reference;
          } else if (childClip && isAxisAligned2d(localMatrix)) {
            childClip = unmapAxisAlignedRect(childClip, localMatrix);
          }
          for (const cid of node.children) collect(cid, curRegion, nextWorld, opacity * boxOpacity, childClip, childDensity, f);
          return;
        }
        if (node.kind === 'remap') {
          const nextWorld = mat4Multiply(worldMatrix, node.matrix);
          const childDensity = curDensity * pictureMagnification(nodeSupport(node.input, f), node.matrix);
          const nextClip = clipRect && isAxisAligned2d(node.matrix) ? unmapAxisAlignedRect(clipRect, node.matrix) : null;
          collect(node.input, curRegion, nextWorld, opacity, nextClip, childDensity, f);
          return;
        }
        if (node.kind === 'crop') {
          const nextClip = clipRect ? rectIntersect(clipRect, node.rect) : node.rect;
          if (nextClip.width <= 0 || nextClip.height <= 0) return;
          collect(node.input, curRegion, worldMatrix, opacity, nextClip, curDensity, f);
          return;
        }
        if (node.kind === 'spatial') {
          const ev = evalDynamic(nodeId, node, f) ?? {};
          const op = ev.opacity ?? 1;
          if (op <= 0) return;
          const m = ev.transform ?? mat4Identity();
          const nextWorld = mat4Multiply(worldMatrix, m);
          const childDensity = ev.transform ? curDensity * pictureMagnification(nodeSupport(node.input, f), m) : curDensity;
          let nextClip = computeSpatialClip(node.reference, ev.clip, ev.clipInset, ev.clipRadius);
          if (clipRect && isAxisAligned2d(m)) {
            const mappedClip = unmapAxisAlignedRect(clipRect, m);
            nextClip = nextClip ? rectIntersect(nextClip, mappedClip) : mappedClip;
          }
          collect(node.input, curRegion, nextWorld, opacity * op, nextClip, childDensity, f);
          return;
        }
        if (node.kind === 'rgb-transfer' || node.kind === 'gaussian-blur' || node.kind === 'drop-shadow' || node.kind === 'border') {
          collect(node.input, sup, mat4Identity(), 1, null, curDensity, f);
          return;
        }
        if (node.kind === 'dissolve') {
          collect(node.outgoing, sup, mat4Identity(), 1, null, curDensity, f);
          collect(node.incoming, sup, mat4Identity(), 1, null, curDensity, f);
          return;
        }
        if (node.kind === 'alpha-mask') {
          collect(node.content, sup, mat4Identity(), 1, null, curDensity, f);
          collect(node.matte, sup, mat4Identity(), 1, null, curDensity, f);
          return;
        }
        if (node.kind === 'alpha-mix') {
          collect(node.content, sup, mat4Identity(), 1, null, curDensity, f);
          collect(node.effect, sup, mat4Identity(), 1, null, curDensity, f);
          collect(node.matte, sup, mat4Identity(), 1, null, curDensity, f);
          return;
        }
        if (node.kind === 'shader') {
          const ev = evalDynamic(nodeId, node, f);
          const sp = ev?.spatial ?? {};
          const m = sp.transform ?? mat4Identity();
          const childDensity = sp.transform ? curDensity * pictureMagnification(sup, m) : curDensity;
          for (const cid of Object.values(node.inputs)) {
            collect(cid, nodeSupport(cid, f), mat4Identity(), 1, null, childDensity, f);
          }
          return;
        }
        if (node.kind === 'temporal') {
          collect(node.input, sup, mat4Identity(), 1, null, curDensity, f);
        }
      };
      collect(rootId, targetRegion, mat4Identity(), 1, null, density, frame);
      if (pending.size === 0) return;
      const entries = [...pending.entries()];
      if (canUseHtmlInCanvas) {
        const dirtyPlans = [];
        let anyLayoutChanged = false;
        for (let i = 0; i < entries.length; i++) {
          const [id, d] = entries[i];
          const plan = htmlLeafRasterizer.preparePlan(id, comp.nodes[id], d);
          if (!plan) continue;
          if (plan.hit) {
            frameHtmlLeafSurfaces.set(id, { density: d, surf: plan.hit });
            continue;
          }
          if (htmlLeafRasterizer.prepareDrawableTarget(plan)) anyLayoutChanged = true;
          dirtyPlans.push(plan);
        }
        if (dirtyPlans.length > 0) {
          flushEncoder();
          await waitDrawablePaint(canvas, frameToken, anyLayoutChanged, signal);
          signal?.throwIfAborted();
          for (let i = 0; i < dirtyPlans.length; i++) {
            const p = dirtyPlans[i];
            const res = await htmlLeafRasterizer.rasterizePrepared(p, signal, frameToken);
            if (res) frameHtmlLeafSurfaces.set(p.nodeId, { density: p.density, surf: res });
          }
        }
        return;
      }
      if (entries.length <= 1) return;
      flushEncoder();
      for (let off = 0; off < entries.length; off += 8) {
        const batch = entries.slice(off, off + 8);
        const results = await Promise.all(batch.map(([id, d]) => htmlLeafRasterizer.rasterize(id, comp.nodes[id], d, signal, frameToken)));
        for (let i = 0; i < batch.length; i++) {
          if (results[i]) frameHtmlLeafSurfaces.set(batch[i][0], { density: batch[i][1], surf: results[i] });
        }
      }
    }

    const bgRgba = overrideBgRgba ?? (alpha === 'straight' ? [0, 0, 0, 0] : parseCssColor(background));
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    await preRasterizeHtmlLeaves(comp.root, canvasRegion, rootDensity);
    try {
      if (overrideTargetSurf !== null) {
        clearTarget(overrideTargetSurf.view, pixelW, pixelH, bgRgba);
        await renderIntoTarget(comp.root, overrideTargetSurf.tex, overrideTargetSurf.view, offscreenFmt, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity);
        flushEncoder();
        signal?.throwIfAborted();
        assertAlive('renderFrame-override-commit');
        return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
      }
      const atomicPresent = Boolean(policy?.atomicPresent || policy?.holdOnProvisional);
      if (presentToScreen && !brokenCanvasSwapchain && !atomicPresent && comp.canRenderDirectToScreen === true) {
        if (canvas.width !== pixelW) canvas.width = pixelW;
        if (canvas.height !== pixelH) canvas.height = pixelH;
        const screenView = ctx.getCurrentTexture().createView();
        clearTarget(screenView, pixelW, pixelH, bgRgba);
        await renderIntoTarget(comp.root, null, screenView, fmt, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity);
        flushEncoder();
        signal?.throwIfAborted();
        assertAlive('renderFrame-direct-commit');
      } else {
        const rootSurf = acquireSurface(pixelW, pixelH, canvasRegion);
        try {
          clearTarget(rootSurf.view, pixelW, pixelH, [0, 0, 0, 0]);
          await renderIntoTarget(comp.root, rootSurf.tex, rootSurf.view, offscreenFmt, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity);
          endActivePass();
          signal?.throwIfAborted();
          assertAlive('renderFrame-post-render');
          if (presentToScreen) {
            if (currentFrameProvisional && policy?.holdOnProvisional) {
              return { hit: 'hold', provisional: true, cached: false, presented: false };
            }
            if (brokenCanvasSwapchain) {
              const presentSurf = acquireSurface(pixelW, pixelH, canvasRegion);
              try {
                clearTarget(presentSurf.view, pixelW, pixelH, bgRgba);
                drawQuad(presentSurf.view, offscreenFmt, canvasRegion, pixelW, pixelH, rootSurf.view, canvasRegion, mat4Identity(), 1, null, 'over');
                endActivePass();
                await presentTextureViaReadback(presentSurf.tex, pixelW, pixelH, alpha === 'straight');
              } finally {
                releaseSurface(presentSurf);
              }
            } else {
              if (canvas.width !== pixelW) canvas.width = pixelW;
              if (canvas.height !== pixelH) canvas.height = pixelH;
              const screenView = ctx.getCurrentTexture().createView();
              clearTarget(screenView, pixelW, pixelH, bgRgba);
              drawQuad(screenView, fmt, canvasRegion, pixelW, pixelH, rootSurf.view, canvasRegion, mat4Identity(), 1, null, 'over');
              flushEncoder();
            }
          } else {
            flushEncoder();
          }
        } finally {
          releaseSurface(rootSurf);
        }
      }
    } finally {
      releaseDagCache();
    }
    assertAlive('renderFrame-commit');
    return { hit: 'miss', provisional: currentFrameProvisional, cached: false, presented: Boolean(presentToScreen) };
  }

  function invalidateLeaf(nodeId) {
    htmlLeafRasterizer.invalidateNode(nodeId);
    deleteSpriteAtlas(nodeId);
    const canvasEntry = canvasTextures.get(nodeId);
    if (canvasEntry) { deferDestroy(canvasEntry.tex); canvasTextures.delete(nodeId); }
    const maskEntry = pathMaskTextures.get(nodeId);
    if (maskEntry) { deferDestroy(maskEntry.tex); pathMaskTextures.delete(nodeId); }
    const img = imageTextures.get(nodeId);
    if (img) { deferDestroy(img.tex); imageTextures.delete(nodeId); }
    evaluatorCache.delete(nodeId);
  }

  function invalidateAllLeaves() {
    htmlLeafRasterizer.invalidateAll();
    for (const id of [...spriteAtlasCache.keys()]) deleteSpriteAtlas(id);
    for (const entry of canvasTextures.values()) deferDestroy(entry.tex);
    canvasTextures.clear();
    for (const entry of pathMaskTextures.values()) deferDestroy(entry.tex);
    pathMaskTextures.clear();
    canvasCheckpoints.clear();
  }

  function clearTables() {
    for (const entry of lutTexCache.values()) deferDestroy(entry.tex);
    lutTexCache.clear();
    resolveCorrection.clear();
  }

  function pruneLive(liveNodeIds, liveSourceIds) {
    htmlLeafRasterizer.prune(liveNodeIds);
    for (const id of [...spriteAtlasCache.keys()]) if (!liveNodeIds.has(id)) deleteSpriteAtlas(id);
    for (const [id, entry] of canvasTextures) if (!liveNodeIds.has(id)) { deferDestroy(entry.tex); canvasTextures.delete(id); }
    for (const [id, entry] of pathMaskTextures) if (!liveNodeIds.has(id)) { deferDestroy(entry.tex); pathMaskTextures.delete(id); }
    const liveSigs = new Set(Object.values(state.document.compositor?.subtreeSignatures ?? {}));
    for (const key of canvasCheckpoints.keys()) {
      if (!liveNodeIds.has(key) && !liveSigs.has(key)) canvasCheckpoints.delete(key);
    }
    for (const [id, entry] of imageTextures) if (!liveNodeIds.has(id)) { deferDestroy(entry.tex); imageTextures.delete(id); }
    for (const [id, entry] of videoTextures) if (!liveSourceIds.has(id)) { deferDestroy(entry.tex); videoTextures.delete(id); }
    for (const id of evaluatorCache.keys()) if (!liveNodeIds.has(id)) evaluatorCache.delete(id);
  }

  let readbackCanvas = null;
  let readbackCtx = null;
  let readbackImageData = null;
  let readbackBuffer = null;
  let readbackBufferSize = 0;

  function ensureReadbackCanvas(w, h) {
    if (!readbackCanvas) {
      readbackCanvas = document.getElementById('hypit-readback-2d');
      if (!readbackCanvas) {
        readbackCanvas = document.createElement('canvas');
        readbackCanvas.id = 'hypit-readback-2d';
        readbackCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none;z-index:1;';
        const host = canvas.parentElement || document.getElementById('hypit-program');
        if (host) host.appendChild(readbackCanvas);
      }
      readbackCtx = readbackCanvas.getContext('2d');
    }
    if (readbackCanvas.width !== w || readbackCanvas.height !== h) {
      readbackCanvas.width = w;
      readbackCanvas.height = h;
      readbackImageData = null;
    }
    if (!readbackImageData) {
      readbackImageData = readbackCtx.createImageData(w, h);
    }
    return readbackCanvas;
  }

  async function presentTextureViaReadback(tex, w, h, unpremultiply) {
    const bytesPerRow = (w * 4 + 255) & ~255;
    const needed = bytesPerRow * h;
    if (!readbackBuffer || readbackBufferSize < needed) {
      if (readbackBuffer) { try { readbackBuffer.destroy(); } catch {} }
      readbackBuffer = device.createBuffer({
        size: needed,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      readbackBufferSize = needed;
    }
    const enc = ensureEncoder();
    enc.copyTextureToBuffer({ texture: tex }, { buffer: readbackBuffer, bytesPerRow, rowsPerImage: h }, [w, h]);
    flushEncoder();
    await readbackBuffer.mapAsync(GPUMapMode.READ);
    try {
      const mapped = new Uint8Array(readbackBuffer.getMappedRange(), 0, needed);
      ensureReadbackCanvas(w, h);
      const out = readbackImageData.data;
      const rowBytes = w * 4;
      if (!unpremultiply) {
        for (let y = 0; y < h; y++) {
          out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + rowBytes), y * rowBytes);
        }
      } else {
        for (let y = 0; y < h; y++) {
          let sOff = y * bytesPerRow;
          let dOff = y * rowBytes;
          for (let x = 0; x < w; x++, sOff += 4, dOff += 4) {
            const a = mapped[sOff + 3];
            if (a === 255) {
              out[dOff] = mapped[sOff]; out[dOff + 1] = mapped[sOff + 1]; out[dOff + 2] = mapped[sOff + 2]; out[dOff + 3] = 255;
            } else if (a === 0) {
              out[dOff] = 0; out[dOff + 1] = 0; out[dOff + 2] = 0; out[dOff + 3] = 0;
            } else {
              const inv = 255 / a;
              out[dOff] = Math.min(255, Math.round(mapped[sOff] * inv));
              out[dOff + 1] = Math.min(255, Math.round(mapped[sOff + 1] * inv));
              out[dOff + 2] = Math.min(255, Math.round(mapped[sOff + 2] * inv));
              out[dOff + 3] = a;
            }
          }
        }
      }
      readbackCtx.putImageData(readbackImageData, 0, 0);
    } finally {
      try { readbackBuffer.unmap(); } catch {}
    }
  }

  function getOutputCanvas() {
    return brokenCanvasSwapchain && readbackCanvas ? readbackCanvas : canvas;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    flushEncoder();
    if (readbackBuffer) { try { readbackBuffer.destroy(); } catch {} readbackBuffer = null; readbackBufferSize = 0; }
    readbackImageData = null;
    try { ctx?.unconfigure(); } catch {}
    htmlLeafRasterizer.dispose(true);
    if (externalUploadTex) { try { externalUploadTex.tex.destroy(); } catch {} externalUploadTex = null; }
    for (const entry of spriteAtlasCache.values()) for (const page of entry.pages) { try { page.tex.destroy(); } catch {} }
    for (const entry of canvasTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of pathMaskTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of imageTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of videoTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of lutTexCache.values()) { try { entry.tex.destroy(); } catch {} }
    for (const s of texPoolLru) { try { s.tex.destroy(); } catch {} }
    resolveCorrection.dispose();
    try { emptyLutTex.destroy(); } catch {}
    try { emptyTex2d.destroy(); } catch {}
    try { uniformPoolBuf.destroy(); } catch {}
    for (const t of pendingTexturesToDestroy) { try { t.destroy(); } catch {} }
    pendingTexturesToDestroy = [];
    spriteAtlasCache.clear();
    canvasTextures.clear();
    pathMaskTextures.clear();
    pathMaskCanvasA = null;
    pathMaskCanvasB = null;
    svgRasterCanvas = null;
    svgRasterCtx = null;
    videoUploadCanvas = null;
    videoUploadCtx = null;
    canvasCheckpoints.clear();
    imageTextures.clear();
    videoTextures.clear();
    lutTexCache.clear();
    texPoolLru.length = 0;
    texPoolBuckets.clear();
    texPoolBytes = 0;
    customPrograms.clear();
    evaluatorCache.clear();
    canvasInputCanvases.clear();
    rgbaScratchCanvases.clear();
    liveTransforms.clear();
  }

  function resetRenderStats() {
    statHtmlLeafRasterizations = 0;
  }

  function getRenderStats() {
    return { htmlLeafRasterizations: statHtmlLeafRasterizations };
  }

  async function waitSubmittedWorkDone() {
    flushEncoder();
    if (typeof device?.queue?.onSubmittedWorkDone === 'function') {
      await device.queue.onSubmittedWorkDone();
    }
  }

  return {
    epoch, backend: 'webgpu', isAlive, dispose,
    renderFrame, getGpuInfo, staticSignatureAt,
    presentExternalSource, precompileShaders, waitSubmittedWorkDone, getOutputCanvas,
    invalidateLeaf, invalidateAllLeaves, clearTables, pruneLive, clearFboPool,
    setLiveTransforms,
    resetRenderStats, getRenderStats,
  };
}
`;
