import {
  PICTURE_COLOR_PRIMARIES,
  PICTURE_CST_TRANSFER_ID,
  VIDEO_CST_GLSL_HELPERS,
  picturePrimariesToBt709ColumnMajor,
} from "@hypit/media";
import { PICTURE_GAUSSIAN_BLUR } from "./gpu-compositor.js";
import { rgbCorrectionRuntime, rgbCorrectionShader } from "./rgb-correction-runtime.js";

const CST_GAMUT_MATRICES: Readonly<Record<string, readonly number[]>> = Object.fromEntries(
  PICTURE_COLOR_PRIMARIES.map(primaries => [primaries, picturePrimariesToBt709ColumnMajor(primaries)]),
);

const PATH_MASK_AA_MARGIN_PX = 2;
const PATH_MASK_EXPANSION_EPSILON_PX = 0.05;
const PATH_MASK_OPACITY_EPSILON = 1e-4;

const blitVertexSource = `
precision highp float;
uniform mat4 u_mvp;
uniform vec4 u_quadRect;
uniform vec4 u_uvRect;
out vec2 v_uv;
out vec2 v_localPos;
void main() {
  const vec2 corners[6] = vec2[6](
    vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(0.0, 1.0),
    vec2(1.0, 0.0), vec2(1.0, 1.0), vec2(0.0, 1.0)
  );
  vec2 c = corners[gl_VertexID];
  vec2 pos = u_quadRect.xy + c * u_quadRect.zw;
  v_localPos = pos;
  v_uv = mix(u_uvRect.xy, u_uvRect.zw, c);
  gl_Position = u_mvp * vec4(pos, 0.0, 1.0);
}`;

const blitFragmentSource = `
precision highp float;
uniform sampler2D u_tex;
uniform float u_opacity;
uniform int u_useClip;
uniform vec4 u_clipRect;
in vec2 v_uv;
in vec2 v_localPos;
out vec4 fragColor;
void main() {
  if (u_useClip != 0) {
    if (v_localPos.x < u_clipRect.x || v_localPos.y < u_clipRect.y
      || v_localPos.x > u_clipRect.z || v_localPos.y > u_clipRect.w) discard;
  }
  fragColor = texture(u_tex, v_uv) * u_opacity;
}`;

const fullscreenVertexSource = `
precision highp float;
out vec2 v_uv;
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = corner;
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const rgbaPackFragmentSource = `
precision highp float;
uniform sampler2D u_tex;
uniform vec4 u_bgRgba;
uniform int u_straightAlpha;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 fg = texelFetch(u_tex, p, 0);
  vec4 comp = fg + u_bgRgba * (1.0 - fg.a);
  if (u_straightAlpha == 0) {
    fragColor = vec4(clamp(comp.rgb, 0.0, 1.0), 1.0);
    return;
  }
  float a = clamp(comp.a, 0.0, 1.0);
  vec3 straight = a > 1e-6 ? clamp(comp.rgb / a, 0.0, 1.0) : vec3(0.0);
  fragColor = vec4(straight, a);
}`;

const videoNormFragmentSource = `
precision highp float;
uniform sampler2D u_tex;
uniform int u_rot;
uniform int u_useColorRemap;
uniform mat3 u_colorMatrix;
uniform vec3 u_colorOffset;
uniform int u_useCst;
uniform int u_cstTransfer;
uniform mat3 u_cstGamutMatrix;
uniform int u_forceOpaque;
in vec2 v_uv;
out vec4 fragColor;
${VIDEO_CST_GLSL_HELPERS}
void main() {
  vec2 uv = v_uv;
  if (u_rot == 90) uv = vec2(v_uv.y, 1.0 - v_uv.x);
  else if (u_rot == 180) uv = vec2(1.0 - v_uv.x, 1.0 - v_uv.y);
  else if (u_rot == 270) uv = vec2(1.0 - v_uv.y, v_uv.x);
  vec4 px = texture(u_tex, uv);
  if (u_forceOpaque != 0) {
    vec3 rgb = px.rgb;
    if (u_useColorRemap != 0) {
      rgb = clamp(u_colorMatrix * rgb + u_colorOffset, 0.0, 1.0);
    }
    if (u_useCst != 0) {
      rgb = cstApply(rgb, u_cstTransfer, u_cstGamutMatrix);
    }
    fragColor = vec4(rgb, 1.0);
  } else {
    float a = px.a;
    vec3 straight = a > 1e-6 ? clamp(px.rgb / a, 0.0, 1.0) : vec3(0.0);
    if (u_useColorRemap != 0) {
      straight = clamp(u_colorMatrix * straight + u_colorOffset, 0.0, 1.0);
    }
    if (u_useCst != 0) {
      straight = cstApply(straight, u_cstTransfer, u_cstGamutMatrix);
    }
    fragColor = vec4(straight * a, a);
  }
}`;

const blendFragmentSource = `
precision highp float;
uniform sampler2D u_dst;
uniform sampler2D u_src;
uniform int u_mode;
uniform float u_opacity;
in vec2 v_uv;
out vec4 fragColor;

vec3 blendMultiply(vec3 b, vec3 s) { return b * s; }
vec3 blendScreen(vec3 b, vec3 s) { return b + s - b * s; }
vec3 blendHardLight(vec3 b, vec3 s) {
  return mix(2.0 * b * s, 1.0 - 2.0 * (1.0 - b) * (1.0 - s), step(0.5, s));
}
vec3 blendOverlay(vec3 b, vec3 s) { return blendHardLight(s, b); }
vec3 blendSoftLight(vec3 b, vec3 s) {
  vec3 d = mix(sqrt(max(b, vec3(0.0))), ((16.0 * b - 12.0) * b + 4.0) * b, lessThanEqual(b, vec3(0.25)));
  return mix(b - (1.0 - 2.0 * s) * b * (1.0 - b), b + (2.0 * s - 1.0) * (d - b), step(0.5, s));
}

// W3C Compositing and Blending Level 1 §10.2 non-separable HSL blend helpers
float hslLum(vec3 c) { return dot(c, vec3(0.3, 0.59, 0.11)); }
float hslSat(vec3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
vec3 hslClipColor(vec3 c) {
  float l = hslLum(c);
  float n = min(c.r, min(c.g, c.b));
  float x = max(c.r, max(c.g, c.b));
  if (n < 0.0) c = l + ((c - l) * l) / max(l - n, 1e-6);
  if (x > 1.0) c = l + ((c - l) * (1.0 - l)) / max(x - l, 1e-6);
  return clamp(c, 0.0, 1.0);
}
vec3 hslSetLum(vec3 c, float l) {
  return hslClipColor(c + vec3(l - hslLum(c)));
}
vec3 hslSetSat(vec3 c, float s) {
  float cMin = min(c.r, min(c.g, c.b));
  float cMax = max(c.r, max(c.g, c.b));
  float delta = cMax - cMin;
  if (delta <= 1e-6) return vec3(0.0);
  return ((c - vec3(cMin)) * s) / delta;
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 dst = texelFetch(u_dst, p, 0);
  vec4 src = texelFetch(u_src, p, 0) * u_opacity;
  float sa = src.a, da = dst.a;

  // Porter-Duff clipping & AE stencil/silhouette channels (evaluate before sa <= 0 early-exit)
  if (u_mode == 14) {
    // source-atop (clipping mask / preserve underlying transparency): src * da + dst * (1 - sa)
    fragColor = clamp(src * da + dst * (1.0 - sa), 0.0, 1.0);
    return;
  }
  if (u_mode == 15) {
    // stencil-alpha (dst-in): dst * sa
    fragColor = clamp(dst * sa, 0.0, 1.0);
    return;
  }
  if (u_mode == 16) {
    // silhouette-alpha (dst-out): dst * (1 - sa)
    fragColor = clamp(dst * (1.0 - sa), 0.0, 1.0);
    return;
  }
  if (u_mode == 17) {
    // stencil-luma: premultiplied Rec.709 luminance of src gates dst
    float m = clamp(dot(src.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    fragColor = clamp(dst * m, 0.0, 1.0);
    return;
  }
  if (u_mode == 18) {
    // silhouette-luma: premultiplied Rec.709 luminance of src punches dst
    float m = clamp(dot(src.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    fragColor = clamp(dst * (1.0 - m), 0.0, 1.0);
    return;
  }

  if (sa <= 0.0) { fragColor = dst; return; }
  if (u_mode == 6) {
    fragColor = vec4(clamp(dst.rgb + src.rgb, 0.0, 1.0), clamp(da + sa - da * sa, 0.0, 1.0));
    return;
  }
  vec3 sRgb = clamp(src.rgb / max(sa, 1e-6), 0.0, 1.0);
  vec3 dRgb = da > 0.0 ? clamp(dst.rgb / da, 0.0, 1.0) : vec3(0.0);
  vec3 b = sRgb;
  if (u_mode == 1) b = blendMultiply(dRgb, sRgb);
  else if (u_mode == 2) b = blendScreen(dRgb, sRgb);
  else if (u_mode == 3) b = blendOverlay(dRgb, sRgb);
  else if (u_mode == 4) b = min(dRgb, sRgb);
  else if (u_mode == 5) b = max(dRgb, sRgb);
  else if (u_mode == 7) b = abs(dRgb - sRgb);
  else if (u_mode == 8) b = blendSoftLight(dRgb, sRgb);
  else if (u_mode == 9) b = blendHardLight(dRgb, sRgb);
  else if (u_mode == 10) b = hslSetLum(hslSetSat(sRgb, hslSat(dRgb)), hslLum(dRgb));
  else if (u_mode == 11) b = hslSetLum(hslSetSat(dRgb, hslSat(sRgb)), hslLum(dRgb));
  else if (u_mode == 12) b = hslSetLum(sRgb, hslLum(dRgb));
  else if (u_mode == 13) b = hslSetLum(dRgb, hslLum(sRgb));
  float outA = sa + da * (1.0 - sa);
  vec3 outRgb = (1.0 - da) * src.rgb + (1.0 - sa) * dst.rgb + sa * da * b;
  fragColor = vec4(clamp(outRgb, 0.0, 1.0), clamp(outA, 0.0, 1.0));
}`;

const matteFragmentSource = `
precision highp float;
uniform sampler2D u_content;
uniform sampler2D u_matte;
uniform int u_mode;
uniform int u_invert;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  vec4 content = texture(u_content, v_uv);
  vec4 matte = texture(u_matte, v_uv);
  float m = matte.a;
  if (u_mode == 1) {
    vec3 rgb = matte.a > 1e-6 ? matte.rgb / matte.a : vec3(0.0);
    m = dot(rgb, vec3(0.2126, 0.7152, 0.0722)) * matte.a;
  }
  if (u_invert != 0) m = 1.0 - m;
  fragColor = content * clamp(m, 0.0, 1.0);
}`;

const alphaMixFragmentSource = `
precision highp float;
uniform sampler2D u_content;
uniform sampler2D u_effect;
uniform sampler2D u_matte;
uniform int u_mode;
uniform int u_invert;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  vec4 content = texture(u_content, v_uv);
  vec4 effect = texture(u_effect, v_uv);
  vec4 matte = texture(u_matte, v_uv);
  float m = matte.a;
  if (u_mode == 1) {
    vec3 rgb = matte.a > 1e-6 ? matte.rgb / matte.a : vec3(0.0);
    m = dot(rgb, vec3(0.2126, 0.7152, 0.0722)) * matte.a;
  }
  if (u_invert != 0) m = 1.0 - m;
  fragColor = mix(content, effect, clamp(m, 0.0, 1.0));
}`;

const pathMaskBlurFragmentSource = `
precision highp float;
uniform sampler2D u_src;
uniform vec2 u_dir;
uniform float u_sigma;
uniform float u_density;
uniform vec2 u_regionSize;
uniform float u_opacity;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  if (u_sigma <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
    float a = clamp(texture(u_src, v_uv).a * u_opacity, 0.0, 1.0);
    fragColor = vec4(a, a, a, a);
    return;
  }
  float maxRadius = u_sigma * ${PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier}.0;
  int taps = clamp(int(ceil(maxRadius * max(u_density, ${PICTURE_GAUSSIAN_BLUR.minDensity}))), 1, ${PICTURE_GAUSSIAN_BLUR.maxTaps});
  float stepPx = maxRadius / float(taps);
  float invSigma2 = 1.0 / (u_sigma * u_sigma);
  float acc = texture(u_src, v_uv).a;
  float wSum = 1.0;
  vec2 axisScale = u_dir / max(u_regionSize, vec2(1.0));
  for (int i = 1; i <= ${PICTURE_GAUSSIAN_BLUR.maxTaps}; i++) {
    if (i > taps) break;
    float d = stepPx * float(i);
    float w = exp(-0.5 * (d * d) * invSigma2);
    vec2 off = axisScale * d;
    vec2 uv1 = v_uv + off;
    vec2 uv2 = v_uv - off;
    float a1 = (uv1.x >= 0.0 && uv1.x <= 1.0 && uv1.y >= 0.0 && uv1.y <= 1.0) ? texture(u_src, uv1).a : 0.0;
    float a2 = (uv2.x >= 0.0 && uv2.x <= 1.0 && uv2.y >= 0.0 && uv2.y <= 1.0) ? texture(u_src, uv2).a : 0.0;
    acc += (a1 + a2) * w;
    wSum += 2.0 * w;
  }
  float a = clamp((acc / wSum) * u_opacity, 0.0, 1.0);
  fragColor = vec4(a, a, a, a);
}`;

const rgbTransferFragmentSource = `
precision highp float;
uniform sampler2D picture;
uniform highp sampler3D lut;
uniform vec3 minimum;
uniform vec3 maximum;
uniform float amount;
uniform bool useLinear;
uniform vec3 gains;
uniform float contrast;
uniform float pivot;
uniform float saturation;
uniform bool useInlineDetail;
uniform float vignetteAmount;
uniform float vignetteTarget;
uniform float grainAmount;
uniform float grainScale;
uniform uint grainSeed;
uniform vec4 detailRegion;
uniform vec4 detailReference;
out vec4 color;
${rgbCorrectionShader}

vec3 sampleLut(vec3 rgb) {
  vec3 size = vec3(textureSize(lut, 0));
  vec3 p = clamp((rgb - minimum) / (maximum - minimum), 0.0, 1.0);
  vec3 uvw = (p * (size - 1.0) + 0.5) / size;
  return texture(lut, uvw).rgb;
}

float hashGrainInline(uint x, uint seed) {
  uint h = x * 0x1f123bb5u ^ seed;
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  h = h ^ (h >> 16u);
  return (float(h) / 4294967295.0) * 2.0 - 1.0;
}

vec3 transferLinear(vec3 rgb) {
  rgb = mix(pow((rgb + 0.055) / 1.055, vec3(2.4)), rgb / 12.92, lessThanEqual(rgb, vec3(0.04045)));
  rgb = pivot + (rgb * gains - pivot) * contrast;
  float luminance = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb = clamp(luminance + (rgb - luminance) * saturation, 0.0, 1.0);
  return mix(1.055 * pow(rgb, vec3(1.0 / 2.4)) - 0.055, rgb * 12.92, lessThanEqual(rgb, vec3(0.0031308)));
}

void main() {
  ivec2 pos = ivec2(gl_FragCoord.xy);
  vec4 px = texelFetch(picture, pos, 0);
  if (px.a <= 1e-6) { color = vec4(0.0); return; }
  vec3 straight = clamp(px.rgb / px.a, 0.0, 1.0);
  vec3 rgb = useCorrection ? correctSrgb(straight) : (useLinear ? transferLinear(straight) : straight);
  if (amount > 0.0) rgb = mix(rgb, sampleLut(rgb), amount);
  if (useInlineDetail) {
    ivec2 texSize = textureSize(picture, 0);
    vec2 sigPos = detailRegion.xy + (vec2(pos) + 0.5) * (detailRegion.zw / vec2(texSize));
    if (vignetteAmount > 0.0) {
      vec2 norm = 2.0 * (sigPos - detailReference.xy) / detailReference.zw - 1.0;
      float dist = length(norm) * 0.7071067811865476;
      float blend = vignetteAmount * smoothstep(0.4, 1.0, dist);
      rgb = mix(rgb, vec3(vignetteTarget), blend);
    }
    if (grainAmount > 0.0) {
      uint rowSeed = grainSeed ^ (uint(int(floor(sigPos.y * grainScale))) * 0x94d049bbu);
      float noise = grainAmount * hashGrainInline(uint(int(floor(sigPos.x * grainScale))), rowSeed);
      rgb += vec3(noise);
    }
  }
  color = vec4(clamp(rgb, 0.0, 1.0) * px.a, px.a);
}`;

const detailBlurFragmentSource = `
precision highp float;
uniform sampler2D sourceTex;
uniform vec2 texelStep;
out vec4 color;
void main() {
  vec2 uv = gl_FragCoord.xy / vec2(textureSize(sourceTex, 0));
  float weights[5] = float[](0.22702703, 0.19459459, 0.12162162, 0.05405405, 0.01621622);
  vec4 center = texture(sourceTex, uv);
  vec3 acc = center.rgb * weights[0];
  float wSum = center.a * weights[0];
  for (int i = 1; i < 5; i++) {
    vec2 off = texelStep * float(i);
    vec4 s1 = texture(sourceTex, clamp(uv + off, vec2(0.0), vec2(1.0)));
    vec4 s2 = texture(sourceTex, clamp(uv - off, vec2(0.0), vec2(1.0)));
    acc += (s1.rgb + s2.rgb) * weights[i];
    wSum += (s1.a + s2.a) * weights[i];
  }
  vec3 straight = wSum > 1e-5 ? acc / wSum : (center.a > 1e-6 ? center.rgb / center.a : vec3(0.0));
  color = vec4(clamp(straight, 0.0, 1.0) * center.a, center.a);
}`;

const detailFragmentSource = `
precision highp float;
uniform sampler2D picture;
uniform sampler2D fineBlur;
uniform sampler2D coarseBlur;
uniform float sharpen;
uniform float clarity;
uniform float vignetteAmount;
uniform float vignetteTarget;
uniform float grainAmount;
uniform float grainScale;
uniform uint grainSeed;
uniform vec4 region;
uniform vec4 reference;
out vec4 color;

float luma(vec3 rgb) {
  return dot(rgb, vec3(0.2126, 0.7152, 0.0722));
}

float hashGrain(uint x, uint seed) {
  uint h = x * 0x1f123bb5u ^ seed;
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  h = h ^ (h >> 16u);
  return (float(h) / 4294967295.0) * 2.0 - 1.0;
}

void main() {
  ivec2 texSize = textureSize(picture, 0);
  ivec2 pos = ivec2(gl_FragCoord.xy);
  vec4 base = texelFetch(picture, pos, 0);
  if (base.a <= 1e-6) { color = vec4(0.0); return; }
  vec3 rgb = clamp(base.rgb / base.a, 0.0, 1.0);
  if (sharpen != 0.0 || clarity != 0.0) {
    float y = luma(rgb);
    vec4 fb = texelFetch(fineBlur, pos, 0);
    vec4 cb = texture(coarseBlur, (vec2(pos) + 0.5) / vec2(texSize));
    vec3 fineRgb = fb.a > 1e-6 ? fb.rgb / fb.a : rgb;
    vec3 coarseRgb = cb.a > 1e-6 ? cb.rgb / cb.a : rgb;
    float edge = sharpen == 0.0 ? 0.0 : sharpen * (y - luma(fineRgb));
    float local = clarity == 0.0 ? 0.0 : clarity * (y - luma(coarseRgb));
    rgb += vec3(edge + local);
  }
  vec2 sigPos = region.xy + (vec2(pos) + 0.5) * (region.zw / vec2(texSize));
  if (vignetteAmount > 0.0) {
    vec2 norm = 2.0 * (sigPos - reference.xy) / reference.zw - 1.0;
    float dist = length(norm) * 0.7071067811865476;
    float blend = vignetteAmount * smoothstep(0.4, 1.0, dist);
    rgb = mix(rgb, vec3(vignetteTarget), blend);
  }
  if (grainAmount > 0.0) {
    uint rowSeed = grainSeed ^ (uint(int(floor(sigPos.y * grainScale))) * 0x94d049bbu);
    float noise = grainAmount * hashGrain(uint(int(floor(sigPos.x * grainScale))), rowSeed);
    rgb += vec3(noise);
  }
  color = vec4(clamp(rgb, 0.0, 1.0) * base.a, base.a);
}`;

const customPassHeader = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform vec2 u_resolution;
uniform vec4 u_reference;
uniform vec4 u_region;
uniform float u_frame;
uniform float u_time;
uniform float u_source_time;
uniform float u_density;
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
function mat4Ortho(rx, ry, rw, rh, toScreen) {
  const sx = 2 / rw;
  const sy = toScreen ? -2 / rh : 2 / rh;
  const tx = -1 - (2 * rx) / rw;
  const ty = toScreen ? 1 + (2 * ry) / rh : -1 - (2 * ry) / rh;
  return [sx,0,0,0, 0,sy,0,0, 0,0,0,0, tx,ty,0,1];
}
function isAxisAligned2d(m) {
  return Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6 && Math.abs(m[3]) < 1e-6
    && Math.abs(m[4]) < 1e-6 && Math.abs(m[6]) < 1e-6 && Math.abs(m[7]) < 1e-6
    && Math.abs(m[15] - 1) < 1e-6 && m[0] > 0 && m[5] > 0;
}
function mapAxisAlignedRect(rect, m) {
  return { x: rect.x * m[0] + m[12], y: rect.y * m[5] + m[13], width: rect.width * m[0], height: rect.height * m[5] };
}
function unmapAxisAlignedRect(rect, m) {
  return { x: (rect.x - m[12]) / m[0], y: (rect.y - m[13]) / m[5], width: rect.width / m[0], height: rect.height / m[5] };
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
  const err = new Error('WebGL2 context lost' + (stage ? ' (' + stage + ')' : '') + '.');
  err.code = 'WEBGL_CONTEXT_LOST';
  return err;
}

function createPictureCompositor(canvas, epoch = 0) {
  const gl = canvas.getContext('webgl2', {
    alpha: true, premultipliedAlpha: true, depth: false, stencil: false,
    antialias: false, preserveDrawingBuffer: true, powerPreference: 'high-performance',
  });
  if (!gl) throw new Error('WebGL2 is required for Picture compositing.');
  if (gl.isContextLost()) throw createContextLostError('init');
  gl.getExtension('KHR_parallel_shader_compile');
  const hasFloatLinear = Boolean(gl.getExtension('OES_texture_float_linear'));
  const f32HalfScratch = new Float32Array(1);
  const u32HalfScratch = new Uint32Array(f32HalfScratch.buffer);
  function floatToHalf(val) {
    f32HalfScratch[0] = val;
    const x = u32HalfScratch[0];
    const sign = (x >> 16) & 0x8000;
    const exp = ((x >> 23) & 0xff) - 112;
    let mant = x & 0x007fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      mant = (mant | 0x00800000) >> (1 - exp);
      return sign | ((mant + 0x00001000) >> 13);
    }
    if (exp >= 31) return sign | 0x7c00;
    return sign | (exp << 10) | ((mant + 0x00001000) >> 13);
  }
  function packLutRgba16f(rgb) {
    const texels = Math.floor(rgb.length / 3);
    const out = new Uint16Array(texels * 4);
    for (let i = 0; i < texels; i++) {
      const s = i * 3, d = i * 4;
      out[d] = floatToHalf(rgb[s]);
      out[d + 1] = floatToHalf(rgb[s + 1]);
      out[d + 2] = floatToHalf(rgb[s + 2]);
      out[d + 3] = 0x3c00;
    }
    return out;
  }

  let disposed = false;
  function isAlive() {
    return !disposed && !gl.isContextLost();
  }
  function assertAlive(stage) {
    if (disposed || gl.isContextLost()) throw createContextLostError(stage);
  }
  function sampleCoords(w, h) {
    const xMax = Math.max(0, w - 1);
    const yMax = Math.max(0, h - 1);
    return [[0, 0], [xMax, 0], [0, yMax], [xMax, yMax], [xMax >> 1, yMax >> 1]];
  }
  function checkPixelsOpaque(pixels, w, h) {
    let anyNonZeroAlpha = false;
    let allOpaque = true;
    for (const [x, y] of sampleCoords(w, h)) {
      const a = pixels[(y * w + x) * 4 + 3];
      if (a > 0) anyNonZeroAlpha = true;
      if (a < 250) allOpaque = false;
    }
    return { anyNonZeroAlpha, allOpaque };
  }

  const maxTexSize = Math.min(8192, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
  const maxCubeSize = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) || 256;

  function compileProgram(vSrc, fSrc, label) {
    assertAlive('compile:' + label);
    const p = gl.createProgram();
    const vs = gl.createShader(gl.VERTEX_SHADER);
    if (!p || !vs) {
      if (vs) gl.deleteShader(vs);
      if (p) gl.deleteProgram(p);
      assertAlive('compile-alloc:' + label);
      throw new Error('WebGL2 shader allocation failed (' + label + ').');
    }
    gl.shaderSource(vs, vSrc);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(vs);
      gl.deleteShader(vs); gl.deleteProgram(p);
      assertAlive('compile-vs:' + label);
      throw new Error('WebGL2 vertex shader error (' + label + '): ' + log);
    }
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    if (!fs) {
      gl.deleteShader(vs); gl.deleteProgram(p);
      assertAlive('compile-fs-alloc:' + label);
      throw new Error('WebGL2 fragment shader allocation failed (' + label + ').');
    }
    gl.shaderSource(fs, fSrc);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(fs);
      gl.deleteShader(vs); gl.deleteShader(fs); gl.deleteProgram(p);
      assertAlive('compile-fs:' + label);
      throw new Error('WebGL2 fragment shader error (' + label + '): ' + log);
    }
    gl.attachShader(p, vs); gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(p);
      gl.deleteProgram(p);
      assertAlive('link:' + label);
      throw new Error('WebGL2 link error (' + label + '): ' + log);
    }
    return p;
  }

  const blitProg = compileProgram('#version 300 es\n' + ${JSON.stringify(blitVertexSource)}, '#version 300 es\n' + ${JSON.stringify(blitFragmentSource)}, 'blit');
  const videoNormProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(videoNormFragmentSource)}, 'video-norm');
  const blendProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(blendFragmentSource)}, 'blend');
  const matteProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(matteFragmentSource)}, 'matte');
  const alphaMixProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(alphaMixFragmentSource)}, 'alpha-mix');
  const pathMaskBlurProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(pathMaskBlurFragmentSource)}, 'path-mask-blur');
  const rgbProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(rgbTransferFragmentSource)}, 'rgb-transfer');
  const blurProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(detailBlurFragmentSource)}, 'detail-blur');
  const detailProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(detailFragmentSource)}, 'detail');
  const rgbaPackProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(rgbaPackFragmentSource)}, 'rgba-pack');

  const loc = (p, names) => Object.fromEntries(names.map(n => [n, gl.getUniformLocation(p, n)]));
  const blitLoc = loc(blitProg, ['u_mvp', 'u_quadRect', 'u_uvRect', 'u_tex', 'u_opacity', 'u_useClip', 'u_clipRect']);
  const videoNormLoc = loc(videoNormProg, ['u_tex', 'u_rot', 'u_useColorRemap', 'u_colorMatrix', 'u_colorOffset', 'u_useCst', 'u_cstTransfer', 'u_cstGamutMatrix', 'u_forceOpaque']);
  const blendLoc = loc(blendProg, ['u_dst', 'u_src', 'u_mode', 'u_opacity']);
  const matteLoc = loc(matteProg, ['u_content', 'u_matte', 'u_mode', 'u_invert']);
  const alphaMixLoc = loc(alphaMixProg, ['u_content', 'u_effect', 'u_matte', 'u_mode', 'u_invert']);
  const pathMaskBlurLoc = loc(pathMaskBlurProg, ['u_src', 'u_dir', 'u_sigma', 'u_density', 'u_regionSize', 'u_opacity']);
  const rgbLoc = loc(rgbProg, [
    'picture', 'lut', 'minimum', 'maximum', 'amount', 'useLinear', 'gains', 'contrast', 'pivot', 'saturation',
    'useInlineDetail', 'vignetteAmount', 'vignetteTarget', 'grainAmount', 'grainScale', 'grainSeed', 'detailRegion', 'detailReference',
  ]);
  const blurLoc = loc(blurProg, ['sourceTex', 'texelStep']);
  const detailLoc = loc(detailProg, ['picture', 'fineBlur', 'coarseBlur', 'sharpen', 'clarity', 'vignetteAmount', 'vignetteTarget', 'grainAmount', 'grainScale', 'grainSeed', 'region', 'reference']);
  const rgbaPackLoc = loc(rgbaPackProg, ['u_tex', 'u_bgRgba', 'u_straightAlpha']);

  let packSurf = null;
  const pboSlots = [
    { pbo: null, sync: null, byteLength: 0 },
    { pbo: null, sync: null, byteLength: 0 },
  ];
  let yieldChannel = null;
  const yieldQueue = [];
  function yieldMacrotask(signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      if (disposed || gl.isContextLost()) { reject(createContextLostError('yieldMacrotask')); return; }
      if (!yieldChannel) {
        yieldChannel = new MessageChannel();
        yieldChannel.port1.onmessage = () => {
          const batch = yieldQueue.splice(0);
          for (const fn of batch) fn();
        };
      }
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(signal.reason);
      };
      const onTick = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      yieldQueue.push(onTick);
      if (yieldQueue.length === 1) yieldChannel.port2.postMessage(null);
    });
  }
  function ensurePackSurface(width, height) {
    if (packSurf && packSurf.width === width && packSurf.height === height) return packSurf;
    if (packSurf) {
      gl.deleteFramebuffer(packSurf.fbo);
      gl.deleteTexture(packSurf.tex);
      packSurf = null;
    }
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) {
      if (tex) gl.deleteTexture(tex);
      if (fbo) gl.deleteFramebuffer(fbo);
      throw createContextLostError('pack-surface-alloc');
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    setTexParams(gl.TEXTURE_2D, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    packSurf = { fbo, tex, width, height };
    return packSurf;
  }
  function startPboReadback(slotIndex, fbo, width, height) {
    const slot = pboSlots[slotIndex];
    if (!slot) throw new Error('Invalid PBO readback slot ' + slotIndex);
    if (slot.sync) {
      try { gl.deleteSync(slot.sync); } catch {}
      slot.sync = null;
    }
    const byteLength = width * height * 4;
    if (!slot.pbo) {
      slot.pbo = gl.createBuffer();
      if (!slot.pbo) throw createContextLostError('pbo-alloc');
      slot.byteLength = 0;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.PACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.PACK_SKIP_ROWS, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    if (slot.byteLength !== byteLength) {
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
      slot.byteLength = byteLength;
    }
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    assertAlive('startPboReadback');
  }
  async function readPackedSlot(slotIndex, dst, signal) {
    assertAlive('readPackedSlot-enter');
    const slot = pboSlots[slotIndex];
    if (!slot || !slot.pbo || slot.byteLength <= 0) throw new Error('Missing PBO readback slot ' + slotIndex);
    if (slot.sync) {
      const sync = slot.sync;
      slot.sync = null;
      try {
        while (true) {
          signal?.throwIfAborted();
          assertAlive('waitGlSync');
          const status = gl.clientWaitSync(sync, 0, 0);
          if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) break;
          if (status === gl.WAIT_FAILED) {
            assertAlive('waitGlSync-failed');
            break;
          }
          await yieldMacrotask(signal);
        }
      } finally {
        if (!disposed && !gl.isContextLost()) {
          try { gl.deleteSync(sync); } catch {}
        }
      }
    }
    signal?.throwIfAborted();
    assertAlive('readPackedSlot-before-read');
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst, 0, slot.byteLength);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    assertAlive('readPackedSlot-after-read');
    return slot.byteLength;
  }
  function discardPackedSlot(slotIndex) {
    const slot = pboSlots[slotIndex];
    if (!slot || !slot.sync) return;
    const sync = slot.sync;
    slot.sync = null;
    if (!disposed && !gl.isContextLost()) {
      try { gl.deleteSync(sync); } catch {}
    }
  }

  const setTexParams = (target, filter = gl.LINEAR) => {
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (target === gl.TEXTURE_3D) gl.texParameteri(target, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  };

  gl.useProgram(rgbProg);
  gl.uniform1i(rgbLoc.picture, 0);
  gl.uniform1i(rgbLoc.lut, 1);
  const emptyLut = gl.createTexture();
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_3D, emptyLut);
  setTexParams(gl.TEXTURE_3D, gl.LINEAR);
  if (hasFloatLinear) {
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, 1, 1, 1, 0, gl.RGB, gl.FLOAT, null);
  } else {
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, 1, 1, 1, 0, gl.RGBA, gl.HALF_FLOAT, null);
  }
  const bindCorrection = createCorrectionTextures(gl, rgbProg);
  const lutTexCache = new Map();

  // FBO Pool (LRU-bounded across sizes so animated dimensions never pin stale slots)
  const fboBuckets = new Map();
  const fboLru = [];
  const fboPoolMax = 12;
  function acquireSurface(width, height, region) {
    const w = Math.max(1, Math.min(maxTexSize, Math.round(width)));
    const h = Math.max(1, Math.min(maxTexSize, Math.round(height)));
    const key = w + 'x' + h;
    const bucket = fboBuckets.get(key);
    if (bucket && bucket.length > 0) {
      const entry = bucket.pop();
      const idx = fboLru.indexOf(entry);
      if (idx >= 0) fboLru.splice(idx, 1);
      if (bucket.length === 0) fboBuckets.delete(key);
      entry.region = region;
      return entry;
    }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    setTexParams(gl.TEXTURE_2D, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, tex, width: w, height: h, region, pooled: true };
  }
  function releaseSurface(surface) {
    if (!surface) return;
    if (typeof surface.__consumeDag === 'function') {
      surface.__consumeDag();
      return;
    }
    if (!surface.pooled) return;
    while (fboLru.length >= fboPoolMax) {
      const oldest = fboLru.shift();
      const oldKey = oldest.width + 'x' + oldest.height;
      const oldBucket = fboBuckets.get(oldKey);
      if (oldBucket) {
        const i = oldBucket.indexOf(oldest);
        if (i >= 0) oldBucket.splice(i, 1);
        if (oldBucket.length === 0) fboBuckets.delete(oldKey);
      }
      gl.deleteFramebuffer(oldest.fbo);
      gl.deleteTexture(oldest.tex);
    }
    const key = surface.width + 'x' + surface.height;
    let bucket = fboBuckets.get(key);
    if (!bucket) { bucket = []; fboBuckets.set(key, bucket); }
    bucket.push(surface);
    fboLru.push(surface);
  }
  function clearFboPool() {
    for (const s of fboLru) { gl.deleteFramebuffer(s.fbo); gl.deleteTexture(s.tex); }
    fboLru.length = 0;
    fboBuckets.clear();
  }

  // Media & L0 leaf texture caches
  const imageTextures = new Map();
  const videoTextures = new Map();
  let hicFbo = null;
  let statHtmlLeafRasterizations = 0;
  const canUseHtmlInCanvas = typeof supportsHtmlInCanvas !== 'undefined' && supportsHtmlInCanvas && typeof gl.texElementSubImage2D === 'function';
  const spriteAtlasCache = new Map(); // nodeId -> { key, pages: [{ tex, width, height, pixelW, pixelH }], items: Map<id, { pageIndex, cell, rect, pad }> }
  const canvasTextures = new Map();
  const pathMaskTextures = new Map();
  let pathMaskCanvasA = null;
  let pathMaskCanvasB = null;
  const canvasCheckpoints = new Map(); // checkpointKey -> Map<frame, { timeSec, snapshot }>
  const maxCheckpointsPerNode = 64;
  const customPrograms = new Map();
  const evaluatorCache = new Map();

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
      // Retain frame 0 origin checkpoint whenever possible; evict oldest non-zero checkpoint first.
      let evictKey;
      for (const k of store.keys()) {
        if (k !== 0) { evictKey = k; break; }
      }
      if (evictKey === undefined) evictKey = store.keys().next().value;
      store.delete(evictKey);
    }
  }

  let externalTex = null;
  let externalTexW = 0;
  let externalTexH = 0;
  let currentFrameProvisional = false;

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

  function presentExternalSource(source, outputDensity = 1) {
    assertAlive('presentExternalSource-enter');
    if (!source) return false;
    const { width: canvasW, height: canvasH } = state.canvas;
    const requestedDensity = (typeof outputDensity === 'number' && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    if (!externalTex) { externalTex = gl.createTexture(); externalTexW = 0; externalTexH = 0; }
    if (!externalTex) throw createContextLostError('presentExternalSource-tex');
    const srcW = source.displayWidth || source.codedWidth || source.videoWidth || source.naturalWidth || source.width || 0;
    const srcH = source.displayHeight || source.codedHeight || source.videoHeight || source.naturalHeight || source.height || 0;
    const reuseExternal = srcW > 0 && srcH > 0 && srcW === externalTexW && srcH === externalTexH;
    uploadDomTexture(externalTex, source, { opaque: isOpaqueVideoSource(source), subImage: reuseExternal });
    externalTexW = srcW;
    externalTexH = srcH;
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    clearTarget(null, pixelW, pixelH, [0, 0, 0, 0]);
    drawQuad(null, canvasRegion, pixelW, pixelH, externalTex, canvasRegion, mat4Identity(), 1, null, true);
    gl.flush();
    assertAlive('presentExternalSource-commit');
    return true;
  }

  function getGpuInfo() {
    let vendor = '';
    let renderer = '';
    try {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      vendor = String(ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR) || '');
      renderer = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '');
    } catch {
      renderer = String(gl.getParameter(gl.RENDERER) || '');
    }
    const software = /(swiftshader|llvmpipe|softpipe|basic render driver|software rasterizer|subzero)/i.test(renderer);
    return {
      vendor,
      renderer,
      hardwareAccelerated: renderer.length > 0 && !software,
      htmlRasterizer: canUseHtmlInCanvas ? 'html-in-canvas' : 'svg-foreign-object',
    };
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

  function uploadDomTexture(tex, source, opts) {
    const opaque = opts?.opaque === true;
    const premultiplied = opts?.premultiplied === true;
    const subImage = opts?.subImage === true;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    setTexParams(gl.TEXTURE_2D, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !opaque && !premultiplied);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    if (source && source.kind === 'rgba' && source.pixels instanceof Uint8Array) {
      if (subImage) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, source.width, source.height, gl.RGBA, gl.UNSIGNED_BYTE, source.pixels);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, source.width, source.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, source.pixels);
      }
    } else if (subImage) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }

  const CST_TRANSFER_IDS = ${JSON.stringify(PICTURE_CST_TRANSFER_ID)};
  const CST_GAMUT_MATRICES = ${JSON.stringify(CST_GAMUT_MATRICES)};
  const cstGamutFloatCache = new Map();
  function pictureCstPlan(picture) {
    if (!picture) return null;
    const primaries = picture.colorPrimaries ?? 'bt709';
    const transfer = picture.colorTransfer ?? 'bt709';
    if (primaries === 'bt709' && (transfer === 'bt709' || transfer === 'srgb')) return null;
    const transferId = CST_TRANSFER_IDS[transfer];
    if (transferId === undefined) return null;
    let gamutMatrix = cstGamutFloatCache.get(primaries);
    if (!gamutMatrix) {
      const cols = CST_GAMUT_MATRICES[primaries] ?? CST_GAMUT_MATRICES.bt709;
      gamutMatrix = new Float32Array(cols);
      cstGamutFloatCache.set(primaries, gamutMatrix);
    }
    return { transferId, gamutMatrix };
  }

  function getImageSurface(nodeId, node) {
    const img = document.getElementById(nodeId);
    if (!img || !img.complete || img.naturalWidth === 0) return null;
    const pic = node.picture ?? null;
    const cst = pictureCstPlan(pic);
    const premultiplied = pic?.alphaMode === 'premultiplied';
    const opaque = pic?.alphaMode === 'opaque';
    const key = (img.currentSrc || img.src) + '|' + (pic ? (pic.colorPrimaries + ':' + pic.colorTransfer + ':' + pic.alphaMode) : '');
    let entry = imageTextures.get(nodeId);
    if (!entry || entry.key !== key || entry.width !== img.naturalWidth || entry.height !== img.naturalHeight) {
      if (cst !== null) {
        const rawTex = gl.createTexture();
        uploadDomTexture(rawTex, img, { opaque, premultiplied });
        const normSurf = acquireSurface(img.naturalWidth, img.naturalHeight, node.reference);
        try {
          gl.bindFramebuffer(gl.FRAMEBUFFER, normSurf.fbo);
          gl.viewport(0, 0, normSurf.width, normSurf.height);
          gl.disable(gl.BLEND);
          gl.disable(gl.SCISSOR_TEST);
          gl.useProgram(videoNormProg);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, rawTex);
          gl.uniform1i(videoNormLoc.u_tex, 0);
          gl.uniform1i(videoNormLoc.u_rot, 0);
          gl.uniform1i(videoNormLoc.u_useColorRemap, 0);
          gl.uniform1i(videoNormLoc.u_useCst, 1);
          gl.uniform1i(videoNormLoc.u_cstTransfer, cst.transferId);
          gl.uniformMatrix3fv(videoNormLoc.u_cstGamutMatrix, false, cst.gamutMatrix);
          gl.uniform1i(videoNormLoc.u_forceOpaque, opaque ? 1 : 0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          const tex = entry ? entry.tex : gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          setTexParams(gl.TEXTURE_2D, gl.LINEAR);
          gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 0, 0, normSurf.width, normSurf.height, 0);
          entry = { tex, key, width: img.naturalWidth, height: img.naturalHeight };
          imageTextures.set(nodeId, entry);
        } finally {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.deleteTexture(rawTex);
          releaseSurface(normSurf);
        }
      } else {
        const tex = entry ? entry.tex : gl.createTexture();
        uploadDomTexture(tex, img, { opaque, premultiplied });
        entry = { tex, key, width: img.naturalWidth, height: img.naturalHeight };
        imageTextures.set(nodeId, entry);
      }
    }
    return { fbo: null, tex: entry.tex, width: entry.width, height: entry.height, region: node.reference, pooled: false };
  }

  const videoColorRemapCache = new Map();
  function yuvColorParams(matrix, fullRange) {
    const kr = matrix === 'bt601' ? 0.299 : matrix === 'bt2020nc' ? 0.2627 : 0.2126;
    const kb = matrix === 'bt601' ? 0.114 : matrix === 'bt2020nc' ? 0.0593 : 0.0722;
    const kg = 1 - kr - kb;
    const sY = fullRange ? 1 : 219 / 255;
    const oY = fullRange ? 0 : 16 / 255;
    const sC = fullRange ? 1 : 224 / 255;
    const oC = 128 / 255;
    return { kr, kg, kb, sY, oY, sC, oC };
  }
  function computeVideoColorRemap(srcColorSpace, expectedPicture) {
    if (!expectedPicture || expectedPicture.colorMatrix === 'rgb') return null;
    const expectedMatrix = expectedPicture.colorMatrix === 'bt601' ? 'bt601'
      : expectedPicture.colorMatrix === 'bt2020nc' ? 'bt2020nc' : 'bt709';
    const rawMat = srcColorSpace?.matrix;
    const actualMatrix = (rawMat === 'smpte170m' || rawMat === 'bt470bg') ? 'bt601'
      : (rawMat === 'bt2020-ncl' || rawMat === 'bt2020nc') ? 'bt2020nc'
      : (rawMat === 'rgb' ? 'rgb' : 'bt709');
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
    // Column-major packing for GLSL mat3 uniformMatrix3fv(..., false, ...).
    const matrix = new Float32Array([
      M[0][0], M[1][0], M[2][0],
      M[0][1], M[1][1], M[2][1],
      M[0][2], M[1][2], M[2][2],
    ]);
    const offset = new Float32Array([
      EM[0][0] * Ab[0] + EM[0][1] * Ab[1] + EM[0][2] * Ab[2] + Eb[0],
      EM[1][0] * Ab[0] + EM[1][1] * Ab[1] + EM[1][2] * Ab[2] + Eb[1],
      EM[2][0] * Ab[0] + EM[2][1] * Ab[1] + EM[2][2] * Ab[2] + Eb[2],
    ]);
    cached = { matrix, offset };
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
    const cst = pictureCstPlan(interp.picture);
    const forceOpaque = interp.picture?.alphaMode === 'opaque';
    if (rot === 0 && !nonSquareSar && colorRemap === null && cst === null) return null;
    return { rot, sar, nonSquareSar, colorRemap, cst, forceOpaque };
  }

  function getVideoSurface(nodeId, node) {
    const videoEntry = videosById.get(node.sourceId);
    if (!videoEntry) return null;
    const src = videoEntry.currentFrameSource;
    if (!src) return null;
    const isCoded = videoEntry.currentFrameOrigin === 'coded';
    const w = isCoded
      ? (src.visibleRect?.width || src.codedWidth || src.displayWidth || src.width || 0)
      : (src.displayWidth || src.codedWidth || src.naturalWidth || src.width || 0);
    const h = isCoded
      ? (src.visibleRect?.height || src.codedHeight || src.displayHeight || src.height || 0)
      : (src.displayHeight || src.codedHeight || src.naturalHeight || src.height || 0);
    if (w <= 0 || h <= 0) return null;
    let entry = videoTextures.get(node.sourceId);
    const activeInterp = videoEntry.activeInterpretation ?? videoEntry.interpretation;
    const opaque = activeInterp?.picture?.alphaMode === 'opaque' || isOpaqueVideoSource(src);
    const premultiplied = activeInterp?.picture?.alphaMode === 'premultiplied'
      && (isCoded || (src && src.kind === 'rgba'));
    if (!entry) {
      const tex = gl.createTexture();
      uploadDomTexture(tex, src, { opaque, premultiplied, subImage: false });
      entry = { tex, width: w, height: h };
      videoTextures.set(node.sourceId, entry);
    } else {
      const sameSize = entry.width === w && entry.height === h;
      uploadDomTexture(entry.tex, src, { opaque, premultiplied, subImage: sameSize });
      entry.width = w;
      entry.height = h;
    }
    const norm = videoNormalizationPlan(videoEntry, src);
    if (norm === null) {
      return { fbo: null, tex: entry.tex, width: w, height: h, region: node.reference, pooled: false };
    }
    const sarRatio = norm.nonSquareSar ? (norm.sar.numerator / norm.sar.denominator) : 1;
    const rawW = w * sarRatio;
    const rawH = h;
    const rotated = norm.rot === 90 || norm.rot === 270;
    const outW = Math.max(1, Math.min(maxTexSize, Math.round(rotated ? rawH : rawW)));
    const outH = Math.max(1, Math.min(maxTexSize, Math.round(rotated ? rawW : rawH)));
    const out = acquireSurface(outW, outH, node.reference);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
    gl.viewport(0, 0, out.width, out.height);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(videoNormProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, entry.tex);
    gl.uniform1i(videoNormLoc.u_tex, 0);
    gl.uniform1i(videoNormLoc.u_rot, norm.rot);
    if (norm.colorRemap !== null) {
      gl.uniform1i(videoNormLoc.u_useColorRemap, 1);
      gl.uniformMatrix3fv(videoNormLoc.u_colorMatrix, false, norm.colorRemap.matrix);
      gl.uniform3fv(videoNormLoc.u_colorOffset, norm.colorRemap.offset);
    } else {
      gl.uniform1i(videoNormLoc.u_useColorRemap, 0);
    }
    if (norm.cst !== null) {
      gl.uniform1i(videoNormLoc.u_useCst, 1);
      gl.uniform1i(videoNormLoc.u_cstTransfer, norm.cst.transferId);
      gl.uniformMatrix3fv(videoNormLoc.u_cstGamutMatrix, false, norm.cst.gamutMatrix);
    } else {
      gl.uniform1i(videoNormLoc.u_useCst, 0);
    }
    gl.uniform1i(videoNormLoc.u_forceOpaque, norm.forceOpaque ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return out;
  }

  const htmlLeafRasterizer = createHtmlLeafRasterizer({
    getState: () => state,
    getCanvas: () => canvas,
    getMaxTexSize: () => maxTexSize,
    assertAlive,
    createContextLostError,
    waitForFrame,
    canUseHtmlInCanvas,
    ensureDrawableTarget: (nodeId, el, refW, refH, padL, padT, padR, padB) =>
      ensureDrawableTarget(nodeId, el, refW, refH, padL, padT, padR, padB),
    waitDrawablePaint: (frameToken, layoutChanged, signal) =>
      waitDrawablePaint(canvas, frameToken, layoutChanged, signal),
    createTexture: () => gl.createTexture(),
    deleteTexture: (tex) => gl.deleteTexture(tex),
    uploadDomImage: (tex, img, subImage) => uploadDomTexture(tex, img, { subImage }),
    uploadHtmlElement: (tex, targetEl, width, height, needsAlloc, useExplicitSize, probeExplicit) => {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      setTexParams(gl.TEXTURE_2D, gl.LINEAR);
      if (needsAlloc) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      if (!hicFbo) hicFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, hicFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      clearTarget(hicFbo, width, height, [0, 0, 0, 0]);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      let readWidth = false;
      try {
        if (useExplicitSize) {
          if (probeExplicit) {
            const cfg = {
              get width() { readWidth = true; return width; },
              height,
            };
            gl.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, targetEl, cfg);
          } else {
            gl.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, targetEl, { width, height });
          }
        } else {
          gl.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, targetEl);
        }
      } finally {
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      }
      return probeExplicit ? readWidth : useExplicitSize;
    },
    onRasterized: () => { statHtmlLeafRasterizations += 1; },
  });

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

  let canvasSurfaceFbo = null;
  const canvasInputCanvases = new Map();
  function surfaceToInputCanvas(key, surface) {
    assertAlive('surfaceToInputCanvas-enter');
    const { width, height, fbo, tex } = surface;
    const pixels = new Uint8Array(width * height * 4);
    if (fbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    } else {
      if (!canvasSurfaceFbo) canvasSurfaceFbo = gl.createFramebuffer();
      if (!canvasSurfaceFbo) throw createContextLostError('surfaceToInputCanvas-fbo');
      gl.bindFramebuffer(gl.FRAMEBUFFER, canvasSurfaceFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    if (!fbo) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    assertAlive('surfaceToInputCanvas-readback');
    for (let i = 0; i < pixels.length; i += 4) {
      const a = pixels[i + 3];
      if (a > 0 && a < 255) {
        const inv = 255 / a;
        pixels[i] = Math.min(255, Math.round(pixels[i] * inv));
        pixels[i + 1] = Math.min(255, Math.round(pixels[i + 1] * inv));
        pixels[i + 2] = Math.min(255, Math.round(pixels[i + 2] * inv));
      }
    }
    let entry = canvasInputCanvases.get(key);
    if (!entry) {
      const c = document.createElement('canvas');
      entry = { canvas: c, ctx: c.getContext('2d') };
      canvasInputCanvases.set(key, entry);
    }
    if (entry.canvas.width !== width) entry.canvas.width = width;
    if (entry.canvas.height !== height) entry.canvas.height = height;
    entry.ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height), 0, 0);
    return entry.canvas;
  }

  function deleteSpriteAtlas(nodeId) {
    const existing = spriteAtlasCache.get(nodeId);
    if (!existing) return;
    for (const page of existing.pages) gl.deleteTexture(page.tex);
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

    const fontCssOrPromise = htmlLeafRasterizer.getInlinedFontCssForLeaf(el, rawLeafCss, signal);
    const fontCss = typeof fontCssOrPromise === 'string' ? fontCssOrPromise : await fontCssOrPromise;
    const inlinedLeafCss = await htmlLeafRasterizer.inlineCssUrls(rawLeafCss, signal);
    // Rewrite leaf @scope (#nodeId) to match every isolated cell root cleanly without duplicate XML ids.
    const scopedCss = inlinedLeafCss.replaceAll('@scope (#' + nodeId + ')', '@scope ([data-hypit-atlas-root])')
      .replaceAll('#' + nodeId, '[data-hypit-atlas-root]');
    const safeCss = ('*{box-sizing:border-box}html,body{margin:0;padding:0;background:transparent}' + fontCss + '\n' + scopedCss).replaceAll(']]>', ']]]]><![CDATA[>');

    // Shelf-pack all sprite cells into one (or more, if > maxTexSize) atlas page(s).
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
        const tex = gl.createTexture();
        if (!tex) throw createContextLostError('sprite-atlas-tex');
        uploadDomTexture(tex, img);
        statHtmlLeafRasterizations += 1;
        builtPages.push({ tex, width: pageW, height: pageH, pixelW: pw, pixelH: ph });
      }
    } catch (err) {
      for (const p of builtPages) gl.deleteTexture(p.tex);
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
      clearTarget(surf.fbo, pw, ph, [0, 0, 0, 0]);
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
          drawQuad(surf.fbo, region, pw, ph, page.tex, quadRect, worldMat, op, spriteClip, false, undefined, uvRect);
        }
      }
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
    if (!leaf || !leaf.ready) {
      currentFrameProvisional = true;
      if (cached) return { fbo: null, tex: cached.tex, width: cached.width, height: cached.height, region: node.reference, pooled: false };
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
      return { fbo: null, tex: cached.tex, width: pw, height: ph, region: node.reference, pooled: false };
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
    } finally {
      leaf.currentInputs = null;
    }
    leaf.lastTimeSec = tSec;
    const tex = cached ? cached.tex : gl.createTexture();
    const sameSize = Boolean(cached && cached.width === pw && cached.height === ph);
    uploadDomTexture(tex, c, { subImage: sameSize });
    canvasTextures.set(nodeId, { tex, key: cacheKey, width: pw, height: ph });
    return { fbo: null, tex, width: pw, height: ph, region: node.reference, pooled: false };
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

    let rawTex;
    if (isStatic && cached && cached.key === staticKey) {
      rawTex = cached.tex;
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

      rawTex = cached ? cached.tex : gl.createTexture();
      const sameSize = Boolean(cached && cached.width === pw && cached.height === ph);
      uploadDomTexture(rawTex, pathMaskCanvasA, { subImage: sameSize });
      pathMaskTextures.set(nodeId, { tex: rawTex, key: staticKey, width: pw, height: ph });
    }

    if (st.feather <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon} && Math.abs(st.opacity - 1) <= ${PATH_MASK_OPACITY_EPSILON}) {
      return { fbo: null, tex: rawTex, width: pw, height: ph, region: q.region, pooled: false };
    }

    const sigma = st.feather * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio};
    if (st.feather <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
      const out = acquireSurface(pw, ph, q.region);
      gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
      gl.viewport(0, 0, pw, ph);
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.useProgram(pathMaskBlurProg);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rawTex); gl.uniform1i(pathMaskBlurLoc.u_src, 0);
      gl.uniform2f(pathMaskBlurLoc.u_dir, 1, 0);
      gl.uniform1f(pathMaskBlurLoc.u_sigma, 0);
      gl.uniform1f(pathMaskBlurLoc.u_density, density);
      gl.uniform2f(pathMaskBlurLoc.u_regionSize, q.region.width, q.region.height);
      gl.uniform1f(pathMaskBlurLoc.u_opacity, st.opacity);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      unbindTextureUnits(1);
      return out;
    }

    const blurScale = st.feather > ${PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx} ? 0.25 : st.feather > ${PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx} ? 0.5 : 1;
    const bw = Math.max(1, Math.min(maxTexSize, Math.round(pw * blurScale)));
    const bh = Math.max(1, Math.min(maxTexSize, Math.round(ph * blurScale)));
    const blurX = acquireSurface(bw, bh, q.region);
    const out = acquireSurface(bw, bh, q.region);
    try {
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.useProgram(pathMaskBlurProg);
      gl.uniform1f(pathMaskBlurLoc.u_sigma, sigma);
      gl.uniform1f(pathMaskBlurLoc.u_density, density * blurScale);
      gl.uniform2f(pathMaskBlurLoc.u_regionSize, q.region.width, q.region.height);

      gl.bindFramebuffer(gl.FRAMEBUFFER, blurX.fbo);
      gl.viewport(0, 0, bw, bh);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rawTex); gl.uniform1i(pathMaskBlurLoc.u_src, 0);
      gl.uniform2f(pathMaskBlurLoc.u_dir, 1, 0);
      gl.uniform1f(pathMaskBlurLoc.u_opacity, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
      gl.viewport(0, 0, bw, bh);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, blurX.tex); gl.uniform1i(pathMaskBlurLoc.u_src, 0);
      gl.uniform2f(pathMaskBlurLoc.u_dir, 0, 1);
      gl.uniform1f(pathMaskBlurLoc.u_opacity, st.opacity);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      unbindTextureUnits(1);
      return out;
    } finally {
      releaseSurface(blurX);
    }
  }

  function precompileShaders() {
    if (!isAlive()) return;
    const list = state.document.compositor?.shaders;
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
      try { getCustomProgram(i); } catch { /* defer diagnostics to actual draw */ }
    }
  }

  function getCustomProgram(shaderIndex) {
    const src = state.document.compositor.shaders[shaderIndex];
    let entry = customPrograms.get(src);
    if (!entry) {
      const program = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, ${JSON.stringify(customPassHeader)} + src, 'shader-' + shaderIndex);
      entry = { program, locations: new Map() };
      customPrograms.set(src, entry);
    }
    return entry;
  }

  function getUniformLoc(entry, name) {
    if (!entry.locations.has(name)) entry.locations.set(name, gl.getUniformLocation(entry.program, name));
    return entry.locations.get(name);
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
      resource(id) {
        return node.resources?.[id];
      },
      param(name, frame, fallback) {
        return evalAnimatedParamOn(node, name, frame, fallback);
      },
      paramTangent(name, frame) {
        return evalAnimatedParamTangentOn(node, name, frame);
      },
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

  // Drawing primitives
  function drawQuad(targetFbo, targetRegion, targetW, targetH, tex, quadRect, worldMatrix, opacity, clipRect, toScreen, blendMode, uvRect) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, targetW, targetH);
    gl.useProgram(blitProg);
    const ortho = mat4Ortho(targetRegion.x, targetRegion.y, targetRegion.width, targetRegion.height, toScreen);
    const mvp = mat4Multiply(ortho, worldMatrix);
    gl.uniformMatrix4fv(blitLoc.u_mvp, false, mvp);
    gl.uniform4f(blitLoc.u_quadRect, quadRect.x, quadRect.y, quadRect.width, quadRect.height);
    if (uvRect) gl.uniform4f(blitLoc.u_uvRect, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);
    else gl.uniform4f(blitLoc.u_uvRect, 0, 0, 1, 1);
    gl.uniform1f(blitLoc.u_opacity, opacity);
    if (clipRect) {
      gl.uniform1i(blitLoc.u_useClip, 1);
      gl.uniform4f(blitLoc.u_clipRect, clipRect.x, clipRect.y, clipRect.x + clipRect.width, clipRect.y + clipRect.height);
    } else {
      gl.uniform1i(blitLoc.u_useClip, 0);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(blitLoc.u_tex, 0);
    gl.enable(gl.BLEND);
    if (blendMode === 'add') {
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE);
    } else if (blendMode === 'max') {
      gl.blendEquation(gl.MAX);
      gl.blendFunc(gl.ONE, gl.ONE);
    } else {
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    if (blendMode === 'max') gl.blendEquation(gl.FUNC_ADD);
    gl.disable(gl.BLEND);
  }

  function clearTarget(fbo, w, h, rgba) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(rgba[0], rgba[1], rgba[2], rgba[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  function runRgbTransfer(inputSurf, transferIndex, frame, reference, override) {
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
    if (typeof table?.rgb === 'string') {
      const bytes = Uint8Array.from(atob(table.rgb), ch => ch.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      const rgb = new Float32Array(bytes.length / 4);
      for (let i = 0; i < rgb.length; i++) rgb[i] = view.getFloat32(i * 4, true);
      table.rgb = rgb;
    }
    if (!linear && !prepared && !table && !detail) return inputSurf;

    const { width, height, region } = inputSurf;
    const graded = acquireSurface(width, height, region);
    gl.bindFramebuffer(gl.FRAMEBUFFER, graded.fbo);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(rgbProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, inputSurf.tex);
    gl.activeTexture(gl.TEXTURE1);
    const hasValidLut = Boolean(table && table.size <= maxCubeSize);
    if (hasValidLut) {
      let lutTex = lutTexCache.get(table);
      if (!lutTex) {
        lutTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_3D, lutTex);
        setTexParams(gl.TEXTURE_3D, gl.LINEAR);
        if (hasFloatLinear) {
          gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, table.size, table.size, table.size, 0, gl.RGB, gl.FLOAT, table.rgb);
        } else {
          gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, table.size, table.size, table.size, 0, gl.RGBA, gl.HALF_FLOAT, packLutRgba16f(table.rgb));
        }
        lutTexCache.set(table, lutTex);
      } else gl.bindTexture(gl.TEXTURE_3D, lutTex);
      gl.uniform3fv(rgbLoc.minimum, table.minimum);
      gl.uniform3fv(rgbLoc.maximum, table.maximum);
    } else {
      gl.bindTexture(gl.TEXTURE_3D, emptyLut);
    }
    const sharpen = detail?.sharpen ?? 0, clarity = detail?.clarity ?? 0;
    const vignette = detail?.vignette ?? 0, grain = detail?.grain ?? 0;
    const inlineDetail = sharpen === 0 && clarity === 0 && (vignette !== 0 || grain !== 0);
    gl.uniform1i(rgbLoc.useLinear, linear ? 1 : 0);
    if (linear) {
      gl.uniform3fv(rgbLoc.gains, linear.gains);
      gl.uniform1f(rgbLoc.contrast, linear.contrast);
      gl.uniform1f(rgbLoc.pivot, linear.pivot);
      gl.uniform1f(rgbLoc.saturation, linear.saturation);
    }
    gl.uniform1f(rgbLoc.amount, hasValidLut ? amount : 0);
    gl.uniform1i(rgbLoc.useInlineDetail, inlineDetail ? 1 : 0);
    if (inlineDetail) {
      gl.uniform1f(rgbLoc.vignetteAmount, 0.75 * Math.abs(vignette));
      gl.uniform1f(rgbLoc.vignetteTarget, vignette < 0 ? 1.0 : 0.0);
      gl.uniform1f(rgbLoc.grainAmount, (16 / 255) * grain);
      gl.uniform1f(rgbLoc.grainScale, 1080 / Math.min(reference.width, reference.height));
      gl.uniform1ui(rgbLoc.grainSeed, Math.imul((grain ? grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0);
      gl.uniform4f(rgbLoc.detailRegion, region.x, region.y, region.width, region.height);
      gl.uniform4f(rgbLoc.detailReference, reference.x, reference.y, reference.width, reference.height);
    }
    bindCorrection(prepared);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (sharpen === 0 && clarity === 0) {
      releaseSurface(inputSurf);
      return graded;
    }

    const sx = width / region.width, sy = height / region.height;
    const fineRadius = Math.max(0.75, Math.min(reference.width * sx, reference.height * sy) / 720);

    const runBlur = (srcTex, radius, scale = 1) => {
      const bw = scale < 1 ? Math.max(2, Math.round(width * scale)) : width;
      const bh = scale < 1 ? Math.max(2, Math.round(height * scale)) : height;
      const effRadius = radius * (bw / width);
      let inputTex = srcTex;
      let downSurf = null;
      if (bw !== width || bh !== height) {
        downSurf = acquireSurface(bw, bh, region);
        clearTarget(downSurf.fbo, bw, bh, [0, 0, 0, 0]);
        drawQuad(downSurf.fbo, region, bw, bh, srcTex, region, mat4Identity(), 1, null, false);
        inputTex = downSurf.tex;
      }
      const tmp = acquireSurface(bw, bh, region);
      const dst = acquireSurface(bw, bh, region);
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.useProgram(blurProg);
      gl.uniform1i(blurLoc.sourceTex, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, inputTex);
      gl.bindFramebuffer(gl.FRAMEBUFFER, tmp.fbo);
      gl.viewport(0, 0, bw, bh);
      gl.uniform2f(blurLoc.texelStep, effRadius / bw, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindTexture(gl.TEXTURE_2D, tmp.tex);
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.uniform2f(blurLoc.texelStep, 0, effRadius / bh);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      releaseSurface(tmp);
      if (downSurf) releaseSurface(downSurf);
      return dst;
    };

    const coarseScale = (width >= 320 && height >= 180) ? (fineRadius * 4 >= 6 ? 0.25 : 0.5) : 1;
    const fineSurf = sharpen !== 0 ? runBlur(graded.tex, fineRadius, 1) : null;
    const coarseSurf = clarity !== 0 ? runBlur(graded.tex, fineRadius * 4, coarseScale) : null;
    const out = acquireSurface(width, height, region);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
    gl.viewport(0, 0, width, height);
    gl.useProgram(detailProg);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, graded.tex); gl.uniform1i(detailLoc.picture, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, fineSurf ? fineSurf.tex : graded.tex); gl.uniform1i(detailLoc.fineBlur, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, coarseSurf ? coarseSurf.tex : graded.tex); gl.uniform1i(detailLoc.coarseBlur, 2);
    gl.uniform1f(detailLoc.sharpen, sharpen);
    gl.uniform1f(detailLoc.clarity, clarity);
    gl.uniform1f(detailLoc.vignetteAmount, 0.75 * Math.abs(vignette));
    gl.uniform1f(detailLoc.vignetteTarget, vignette < 0 ? 1.0 : 0.0);
    gl.uniform1f(detailLoc.grainAmount, (16 / 255) * grain);
    gl.uniform1f(detailLoc.grainScale, 1080 / Math.min(reference.width, reference.height));
    gl.uniform1ui(detailLoc.grainSeed, Math.imul((grain ? grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0);
    gl.uniform4f(detailLoc.region, region.x, region.y, region.width, region.height);
    gl.uniform4f(detailLoc.reference, reference.x, reference.y, reference.width, reference.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    unbindTextureUnits(3);

    releaseSurface(inputSurf);
    releaseSurface(graded);
    if (fineSurf) releaseSurface(fineSurf);
    if (coarseSurf) releaseSurface(coarseSurf);
    return out;
  }

  function unbindTextureUnits(count) {
    for (let u = 0; u < count; u++) {
      gl.activeTexture(gl.TEXTURE0 + u);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  function applyUniform(entry, name, value) {
    const u = getUniformLoc(entry, name);
    if (u === null) return;
    if (typeof value === 'number') gl.uniform1f(u, value);
    else if (value.length === 1) gl.uniform1f(u, value[0]);
    else if (value.length === 2) gl.uniform2fv(u, value);
    else if (value.length === 3) gl.uniform3fv(u, value);
    else if (value.length === 4) gl.uniform4fv(u, value);
    else if (value.length === 16) gl.uniformMatrix4fv(u, false, value);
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

  function computeSpatialClip(ref, clip, clipInset) {
    let rect = clip === 'reference' ? { ...ref } : null;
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
      case 'spatial':
      case 'temporal': return [node.input];
      case 'alpha-mask': return [node.content, node.matte];
      case 'alpha-mix': return [node.content, node.effect, node.matte];
      case 'shader': return Object.values(node.inputs);
      case 'canvas-leaf': return node.inputs ? Object.values(node.inputs) : [];
      default: return [];
    }
  }

  async function renderFrame(frame, signal, outputDensity = 1, policy = null, presentToScreen = true, overrideTargetSurf = null, overrideBgRgba = null, packOutput = null) {
    assertAlive('renderFrame-enter');
    const comp = state.document.compositor;
    if (!comp) throw new Error('Missing Picture compositor document.');
    currentFrameProvisional = false;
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
        const surf = await evalToSurface(nodeId, density, null, f, true);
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
      const cacheKey = f === frame ? nodeId : nodeId + '@' + f;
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
          const clipRect = computeSpatialClip(node.reference, ev.clip, ev.clipInset);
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
        // Unwrap pass-through single-child boxes so direct image/video inputs stay 100% zero-copy.
        while (curNode && curNode.kind === 'box' && curNode.children.length === 1
          && curNode.opacity === undefined && (curNode.blendMode === undefined || curNode.blendMode === 'normal')
          && !curNode.clip && !curNode.matrix && curNode.scale === undefined && curNode.offset === undefined) {
          curId = curNode.children[0];
          curNode = comp.nodes[curId];
        }
        if (!curNode || !isNodeActive(curId, nearestDiscrete(sampleFrame))) return null;
        if (curNode.kind === 'image' && !curNode.picture) {
          const img = document.getElementById(curId);
          return img && img.complete && img.naturalWidth > 0 ? img : null;
        }
        if (curNode.kind === 'video') {
          const videoEntry = videosById.get(curNode.sourceId);
          const src = videoEntry?.currentFrameSource ?? null;
          if (!src) return null;
          const activeInterp = videoEntry.activeInterpretation ?? videoEntry.interpretation;
          if (videoNormalizationPlan(videoEntry, src) === null && activeInterp?.picture?.alphaMode !== 'premultiplied') {
            if (src.kind === 'rgba' && src.pixels instanceof Uint8Array) return rgbaToCanvas(inputKey, src);
            return src;
          }
        }
        const surf = await evalToSurface(childId, inputDensity, null, sampleFrame);
        if (!surf) return null;
        try {
          return surfaceToInputCanvas(inputKey, surf);
        } finally {
          releaseSurface(surf);
        }
      }

      if (node.kind === 'image') return getImageSurface(nodeId, node);
      if (node.kind === 'video') return getVideoSurface(nodeId, node);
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
          clearTarget(acc.fbo, q.width, q.height, [0, 0, 0, 0]);
          for (const { sampleFrame, weight } of schedule) {
            signal?.throwIfAborted();
            if (weight <= 0) continue;
            clearTarget(sampleSurf.fbo, q.width, q.height, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sampleSurf.fbo, q.region, q.width, q.height, mat4Identity(), 1, null, density, false, sampleFrame);
            drawQuad(acc.fbo, q.region, q.width, q.height, sampleSurf.tex, q.region, mat4Identity(), node.mode === 'max' ? 1 : weight, null, false, blend);
            // Submit intermediate work so heavy multi-sample temporal nodes never hit Windows WDDM 2s TDR on iGPUs.
            gl.flush();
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
        return await htmlLeafRasterizer.rasterize(nodeId, node, density, signal, frameToken);
      }
      if (node.kind === 'rgb-transfer') {
        const q = quantizeRegion(target, density);
        const inp = acquireSurface(q.width, q.height, q.region);
        try {
          clearTarget(inp.fbo, inp.width, inp.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, inp.fbo, inp.region, inp.width, inp.height, mat4Identity(), 1, null, density, false, f);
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
          clearTarget(contentSurf.fbo, q.width, q.height, [0, 0, 0, 0]);
          clearTarget(matteSurf.fbo, q.width, q.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.content, contentSurf.fbo, q.region, q.width, q.height, mat4Identity(), 1, null, density, false, f);
          await renderIntoTarget(node.matte, matteSurf.fbo, q.region, q.width, q.height, mat4Identity(), 1, null, density, false, f);
          const out = acquireSurface(q.width, q.height, q.region);
          gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
          gl.viewport(0, 0, q.width, q.height);
          gl.disable(gl.BLEND);
          gl.useProgram(matteProg);
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, contentSurf.tex); gl.uniform1i(matteLoc.u_content, 0);
          gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, matteSurf.tex); gl.uniform1i(matteLoc.u_matte, 1);
          gl.uniform1i(matteLoc.u_mode, node.mode === 'luma' ? 1 : 0);
          gl.uniform1i(matteLoc.u_invert, node.invert ? 1 : 0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          unbindTextureUnits(2);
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
          clearTarget(contentSurf.fbo, q.width, q.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.content, contentSurf.fbo, q.region, q.width, q.height, mat4Identity(), 1, null, density, false, f);
          effectSurf = acquireSurface(q.width, q.height, q.region);
          matteSurf = acquireSurface(q.width, q.height, q.region);
          clearTarget(effectSurf.fbo, q.width, q.height, [0, 0, 0, 0]);
          clearTarget(matteSurf.fbo, q.width, q.height, [0, 0, 0, 0]);
          await renderIntoTarget(node.effect, effectSurf.fbo, q.region, q.width, q.height, mat4Identity(), 1, null, density, false, f);
          await renderIntoTarget(node.matte, matteSurf.fbo, q.region, q.width, q.height, mat4Identity(), 1, null, density, false, f);
          const out = acquireSurface(q.width, q.height, q.region);
          gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
          gl.viewport(0, 0, q.width, q.height);
          gl.disable(gl.BLEND);
          gl.useProgram(alphaMixProg);
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, contentSurf.tex); gl.uniform1i(alphaMixLoc.u_content, 0);
          gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, effectSurf.tex); gl.uniform1i(alphaMixLoc.u_effect, 1);
          gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, matteSurf.tex); gl.uniform1i(alphaMixLoc.u_matte, 2);
          gl.uniform1i(alphaMixLoc.u_mode, node.mode === 'luma' ? 1 : 0);
          gl.uniform1i(alphaMixLoc.u_invert, node.invert ? 1 : 0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          unbindTextureUnits(3);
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
            clearTarget(surf.fbo, surf.width, surf.height, [0, 0, 0, 0]);
            await renderIntoTarget(childId, surf.fbo, qFull.region, qFull.width, qFull.height, mat4Identity(), 1, null, density, false, f);
            buffers.set(inputName, surf);
            ownedBuffers.push(surf);
          }

          let lastSurf = null;
          for (const pass of node.passes) {
            const passScale = pass.scale ?? 1;
            const passW = Math.max(1, Math.min(maxTexSize, Math.round(qFull.width * passScale)));
            const passH = Math.max(1, Math.min(maxTexSize, Math.round(qFull.height * passScale)));
            const outSurf = acquireSurface(passW, passH, qFull.region);
            const entry = getCustomProgram(pass.shader);
            gl.bindFramebuffer(gl.FRAMEBUFFER, outSurf.fbo);
            gl.viewport(0, 0, passW, passH);
            gl.disable(gl.BLEND);
            gl.disable(gl.SCISSOR_TEST);
            gl.useProgram(entry.program);

            let unit = 0;
            for (const [samplerName, sourceKey] of Object.entries(pass.inputs)) {
              const src = buffers.get(sourceKey);
              if (!src) throw new Error('Missing shader pass input ' + sourceKey);
              gl.activeTexture(gl.TEXTURE0 + unit);
              gl.bindTexture(gl.TEXTURE_2D, src.tex);
              const u = getUniformLoc(entry, samplerName);
              if (u !== null) gl.uniform1i(u, unit);
              unit++;
            }
            const uRes = getUniformLoc(entry, 'u_resolution');
            if (uRes !== null) gl.uniform2f(uRes, passW, passH);
            const uRef = getUniformLoc(entry, 'u_reference');
            if (uRef !== null) gl.uniform4f(uRef, node.reference.x, node.reference.y, node.reference.width, node.reference.height);
            const uReg = getUniformLoc(entry, 'u_region');
            if (uReg !== null) gl.uniform4f(uReg, qFull.region.x, qFull.region.y, qFull.region.width, qFull.region.height);
            const uFrame = getUniformLoc(entry, 'u_frame');
            if (uFrame !== null) gl.uniform1f(uFrame, pf);
            const uTime = getUniformLoc(entry, 'u_time');
            if (uTime !== null) gl.uniform1f(uTime, inputIds.length === 0 ? sourceTimeSec : tSec);
            const uSourceTime = getUniformLoc(entry, 'u_source_time');
            if (uSourceTime !== null) gl.uniform1f(uSourceTime, sourceTimeSec);
            const uDensity = getUniformLoc(entry, 'u_density');
            if (uDensity !== null) gl.uniform1f(uDensity, density * passScale);
            if (ev?.uniforms) {
              for (const [name, value] of Object.entries(ev.uniforms)) applyUniform(entry, name, value);
            }
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            if (unit > 0) unbindTextureUnits(unit);
            buffers.set(pass.id, outSurf);
            ownedBuffers.push(outSurf);
            lastSurf = outSurf;
          }
          // Retain only lastSurf; release all others
          for (const s of ownedBuffers) if (s !== lastSurf) releaseSurface(s);
          return lastSurf;
        } catch (err) {
          for (const s of ownedBuffers) releaseSurface(s);
          throw err;
        }
      }

      // General fallback: render node into a tight pooled FBO
      const q = quantizeRegion(target, density);
      const out = acquireSurface(q.width, q.height, q.region);
      try {
        clearTarget(out.fbo, q.width, q.height, [0, 0, 0, 0]);
        await renderIntoTarget(nodeId, out.fbo, q.region, q.width, q.height, mat4Identity(), 1, null, density, false, f, true);
        return out;
      } catch (err) {
        releaseSurface(out);
        throw err;
      }
    }

    async function renderIntoTarget(nodeId, targetFbo, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, density, toScreen, f = frame, bypassShared = false) {
      signal?.throwIfAborted();
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) return;
      const isDestructiveStencil = node.kind === 'box' && (node.blendMode === 'stencil-alpha' || node.blendMode === 'stencil-luma');
      if (opacity <= 0) {
        if (isDestructiveStencil && targetFbo !== null) {
          clearTarget(targetFbo, targetW, targetH, [0, 0, 0, 0]);
        }
        return;
      }
      const sup = nodeSupport(nodeId, f);
      if (sup.width <= 0 || sup.height <= 0) {
        if (isDestructiveStencil && targetFbo !== null) {
          clearTarget(targetFbo, targetW, targetH, [0, 0, 0, 0]);
        }
        return;
      }

      // Viewport culling in target space
      const worldSup = projectPicture(sup, worldMatrix);
      const visibleWorld = rectIntersect(worldSup, targetRegion);
      if (visibleWorld.width <= 0 || visibleWorld.height <= 0) {
        if (isDestructiveStencil && targetFbo !== null) {
          clearTarget(targetFbo, targetW, targetH, [0, 0, 0, 0]);
        }
        return;
      }

      if (!bypassShared && node.kind !== 'shader' && (dagUseCountsFor(df).get(nodeId) || 0) > 1) {
        const entry = await acquireSharedSurface(nodeId, density, f);
        if (!entry) return;
        try {
          drawQuad(targetFbo, targetRegion, targetW, targetH, entry.surf.tex, entry.surf.region, worldMatrix, opacity, clipRect, toScreen);
        } finally {
          consumeDagEntry(entry);
        }
        return;
      }

      if (node.kind === 'box') {
        const boxOpacity = node.opacity ?? 1;
        const blendMode = node.blendMode ?? 'normal';
        if (boxOpacity <= 0) {
          if (isDestructiveStencil && targetFbo !== null) {
            clearTarget(targetFbo, targetW, targetH, [0, 0, 0, 0]);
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

        if (blendMode !== 'normal' && targetFbo !== null) {
          // Non-normal blend mode requires reading destination backdrop
          const layer = acquireSurface(targetW, targetH, targetRegion);
          const backdrop = acquireSurface(targetW, targetH, targetRegion);
          try {
            clearTarget(layer.fbo, targetW, targetH, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, layer.fbo, targetRegion, targetW, targetH, nextWorld, 1, node.clip ? node.reference : null, childDensity, false, f);
            }
            // Copy current targetFbo into backdrop
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, targetFbo);
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, backdrop.fbo);
            gl.blitFramebuffer(0, 0, targetW, targetH, 0, 0, targetW, targetH, gl.COLOR_BUFFER_BIT, gl.NEAREST);
            gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
            gl.viewport(0, 0, targetW, targetH);
            gl.disable(gl.BLEND);
            gl.useProgram(blendProg);
            gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, backdrop.tex); gl.uniform1i(blendLoc.u_dst, 0);
            gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, layer.tex); gl.uniform1i(blendLoc.u_src, 1);
            gl.uniform1i(blendLoc.u_mode, BLEND_MODES[blendMode] ?? 0);
            gl.uniform1f(blendLoc.u_opacity, opacity * boxOpacity);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            unbindTextureUnits(2);
          } finally {
            releaseSurface(layer);
            releaseSurface(backdrop);
          }
          return;
        }

        // Group isolation needed for explicit isolated groups (nested compositions / component scenes with backdrop blends),
        // effective opacity < 1 with multiple children, or non-axis-aligned clip
        const needIsolation = node.isolate === true
          || (opacity * boxOpacity < 1 && node.children.length > 1)
          || (node.clip && !isAxisAligned2d(nextWorld));
        if (needIsolation) {
          const childRect = node.clip ? rectIntersect(rectUnion(node.children.map(cid => nodeSupport(cid, f))), node.reference) : rectUnion(node.children.map(cid => nodeSupport(cid, f)));
          if (childRect.width <= 0 || childRect.height <= 0) return;
          const q = quantizeRegion(childRect, childDensity);
          const surf = acquireSurface(q.width, q.height, q.region);
          try {
            clearTarget(surf.fbo, q.width, q.height, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, surf.fbo, q.region, q.width, q.height, mat4Identity(), 1, null, childDensity, false, f);
            }
            drawQuad(targetFbo, targetRegion, targetW, targetH, surf.tex, surf.region, nextWorld, opacity * boxOpacity, clipRect, toScreen);
          } finally {
            releaseSurface(surf);
          }
          return;
        }

        // Direct pass-through (0 FBOs!)
        let childClip = clipRect;
        if (node.clip && isAxisAligned2d(nextWorld)) {
          // Intersect reference clip in child space
          if (childClip && isAxisAligned2d(localMatrix)) {
            childClip = rectIntersect(unmapAxisAlignedRect(childClip, localMatrix), node.reference);
          } else {
            childClip = node.reference;
          }
        } else if (childClip && isAxisAligned2d(localMatrix)) {
          childClip = unmapAxisAlignedRect(childClip, localMatrix);
        } else if (childClip) {
          // Complex matrix under an existing clip: isolate
          const q = quantizeRegion(sup, density);
          const surf = acquireSurface(q.width, q.height, q.region);
          try {
            clearTarget(surf.fbo, q.width, q.height, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, surf.fbo, q.region, q.width, q.height, localMatrix, 1, null, childDensity, false, f);
            }
            drawQuad(targetFbo, targetRegion, targetW, targetH, surf.tex, surf.region, worldMatrix, opacity * boxOpacity, clipRect, toScreen);
          } finally {
            releaseSurface(surf);
          }
          return;
        }
        for (const childId of node.children) {
          await renderIntoTarget(childId, targetFbo, targetRegion, targetW, targetH, nextWorld, opacity * boxOpacity, childClip, childDensity, toScreen, f);
        }
        return;
      }

      if (node.kind === 'remap') {
        const nextWorld = mat4Multiply(worldMatrix, node.matrix);
        const childDensity = density * pictureMagnification(nodeSupport(node.input, f), node.matrix);
        if (clipRect) {
          if (isAxisAligned2d(node.matrix)) {
            await renderIntoTarget(node.input, targetFbo, targetRegion, targetW, targetH, nextWorld, opacity, unmapAxisAlignedRect(clipRect, node.matrix), childDensity, toScreen, f);
          } else {
            const q = quantizeRegion(sup, density);
            const surf = acquireSurface(q.width, q.height, q.region);
            try {
              clearTarget(surf.fbo, q.width, q.height, [0, 0, 0, 0]);
              await renderIntoTarget(node.input, surf.fbo, q.region, q.width, q.height, node.matrix, 1, null, childDensity, false, f);
              drawQuad(targetFbo, targetRegion, targetW, targetH, surf.tex, surf.region, worldMatrix, opacity, clipRect, toScreen);
            } finally {
              releaseSurface(surf);
            }
          }
          return;
        }
        await renderIntoTarget(node.input, targetFbo, targetRegion, targetW, targetH, nextWorld, opacity, null, childDensity, toScreen, f);
        return;
      }

      if (node.kind === 'crop') {
        const nextClip = clipRect ? rectIntersect(clipRect, node.rect) : node.rect;
        if (nextClip.width <= 0 || nextClip.height <= 0) return;
        await renderIntoTarget(node.input, targetFbo, targetRegion, targetW, targetH, worldMatrix, opacity, nextClip, density, toScreen, f);
        return;
      }

      if (node.kind === 'spatial') {
        const ev = evalDynamic(nodeId, node, f) ?? {};
        const op = ev.opacity ?? 1;
        if (op <= 0) return;
        const m = ev.transform ?? mat4Identity();
        const nextWorld = mat4Multiply(worldMatrix, m);
        const childDensity = ev.transform ? density * pictureMagnification(nodeSupport(node.input, f), m) : density;
        const localClip = computeSpatialClip(node.reference, ev.clip, ev.clipInset);
        const inputNode = comp.nodes[node.input];
        const isGroup = inputNode?.kind === 'box' && inputNode.children.length > 1;
        const needIsolation = (opacity * op < 1 && isGroup) || (clipRect !== null && !isAxisAligned2d(m));
        if (needIsolation) {
          let inputRect = nodeSupport(node.input, f);
          if (localClip) inputRect = rectIntersect(inputRect, localClip);
          if (inputRect.width <= 0 || inputRect.height <= 0) return;
          const q = quantizeRegion(inputRect, childDensity);
          const surf = acquireSurface(q.width, q.height, q.region);
          try {
            clearTarget(surf.fbo, q.width, q.height, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, surf.fbo, q.region, q.width, q.height, mat4Identity(), 1, localClip, childDensity, false, f);
            if (clipRect && !isAxisAligned2d(m)) {
              const q2 = quantizeRegion(sup, density);
              const surf2 = acquireSurface(q2.width, q2.height, q2.region);
              try {
                clearTarget(surf2.fbo, q2.width, q2.height, [0, 0, 0, 0]);
                drawQuad(surf2.fbo, q2.region, q2.width, q2.height, surf.tex, surf.region, m, op, null, false);
                drawQuad(targetFbo, targetRegion, targetW, targetH, surf2.tex, surf2.region, worldMatrix, opacity, clipRect, toScreen);
              } finally { releaseSurface(surf2); }
            } else {
              drawQuad(targetFbo, targetRegion, targetW, targetH, surf.tex, surf.region, nextWorld, opacity * op, null, toScreen);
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
        await renderIntoTarget(node.input, targetFbo, targetRegion, targetW, targetH, nextWorld, opacity * op, nextClip, childDensity, toScreen, f);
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
          if (clipRect && !isAxisAligned2d(m)) {
            const q = quantizeRegion(sup, density);
            const clipped = acquireSurface(q.width, q.height, q.region);
            try {
              clearTarget(clipped.fbo, q.width, q.height, [0, 0, 0, 0]);
              drawQuad(clipped.fbo, q.region, q.width, q.height, surf.tex, surf.region, m, 1, null, false);
              drawQuad(targetFbo, targetRegion, targetW, targetH, clipped.tex, clipped.region, worldMatrix, opacity, clipRect, toScreen);
            } finally { releaseSurface(clipped); }
          } else {
            const nextClip = clipRect ? unmapAxisAlignedRect(clipRect, m) : null;
            drawQuad(targetFbo, targetRegion, targetW, targetH, surf.tex, surf.region, nextWorld, opacity, nextClip, toScreen);
          }
        } finally {
          releaseSurface(surf);
        }
        return;
      }

      // Leaf or rasterizing node (image, video, html-leaf, canvas-leaf, temporal, rgb-transfer, alpha-mask, alpha-mix)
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
        drawQuad(targetFbo, targetRegion, targetW, targetH, surf.tex, surf.region, worldMatrix, opacity, clipRect, toScreen);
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
          let nextClip = computeSpatialClip(node.reference, ev.clip, ev.clipInset);
          if (clipRect && isAxisAligned2d(m)) {
            const mappedClip = unmapAxisAlignedRect(clipRect, m);
            nextClip = nextClip ? rectIntersect(nextClip, mappedClip) : mappedClip;
          }
          collect(node.input, curRegion, nextWorld, opacity * op, nextClip, childDensity, f);
          return;
        }
        if (node.kind === 'rgb-transfer') {
          collect(node.input, sup, mat4Identity(), 1, null, curDensity, f);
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
      for (let off = 0; off < entries.length; off += 8) {
        const batch = entries.slice(off, off + 8);
        const results = await Promise.all(batch.map(([id, d]) => htmlLeafRasterizer.rasterize(id, comp.nodes[id], d, signal, frameToken)));
        for (let i = 0; i < batch.length; i++) {
          if (results[i]) frameHtmlLeafSurfaces.set(batch[i][0], { density: batch[i][1], surf: results[i] });
        }
      }
    }

    // Compose directly to the presentation framebuffer when the compiled DAG requires no backdrop blend
    // and no async HTML leaf rasterization; otherwise compose offscreen and blit synchronously.
    const effectiveAlpha = packOutput ? packOutput.alpha : alpha;
    const effectiveBackground = packOutput?.background ?? background;
    const bgRgba = overrideBgRgba ?? (effectiveAlpha === 'straight' ? [0, 0, 0, 0] : parseCssColor(effectiveBackground));
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    await preRasterizeHtmlLeaves(comp.root, canvasRegion, rootDensity);
    try {
      if (overrideTargetSurf !== null) {
        clearTarget(overrideTargetSurf.fbo, pixelW, pixelH, bgRgba);
        await renderIntoTarget(comp.root, overrideTargetSurf.fbo, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity, false);
        signal?.throwIfAborted();
        assertAlive('renderFrame-override-commit');
        return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
      }
      if (packOutput !== null) {
        const rootSurf = acquireSurface(pixelW, pixelH, canvasRegion);
        try {
          // Evaluate over transparent alpha first (preserving source-atop/stencil/HSL semantics),
          // then composite over bgRgba and unpremultiply into top-left origin straight RGBA8 in one pass.
          clearTarget(rootSurf.fbo, pixelW, pixelH, [0, 0, 0, 0]);
          await renderIntoTarget(comp.root, rootSurf.fbo, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity, false);
          signal?.throwIfAborted();
          assertAlive('renderFrame-pack-post-render');
          const pack = ensurePackSurface(pixelW, pixelH);
          gl.bindFramebuffer(gl.FRAMEBUFFER, pack.fbo);
          gl.viewport(0, 0, pixelW, pixelH);
          gl.disable(gl.BLEND);
          gl.disable(gl.SCISSOR_TEST);
          gl.useProgram(rgbaPackProg);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, rootSurf.tex);
          gl.uniform1i(rgbaPackLoc.u_tex, 0);
          gl.uniform4f(rgbaPackLoc.u_bgRgba, bgRgba[0], bgRgba[1], bgRgba[2], bgRgba[3]);
          gl.uniform1i(rgbaPackLoc.u_straightAlpha, effectiveAlpha === 'straight' ? 1 : 0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          startPboReadback(packOutput.pboSlot, pack.fbo, pixelW, pixelH);
        } finally {
          releaseSurface(rootSurf);
        }
        return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
      }
      if (presentToScreen && comp.canRenderDirectToScreen === true) {
        if (canvas.width !== pixelW) canvas.width = pixelW;
        if (canvas.height !== pixelH) canvas.height = pixelH;
        clearTarget(null, pixelW, pixelH, bgRgba);
        await renderIntoTarget(comp.root, null, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity, true);
        signal?.throwIfAborted();
        assertAlive('renderFrame-direct-commit');
      } else {
        const rootSurf = acquireSurface(pixelW, pixelH, canvasRegion);
        try {
          // Always evaluate the root compositing group over transparent alpha so source-atop,
          // stencil/silhouette, and HSL blend modes observe true authored alpha, then composite over bgRgba on commit.
          clearTarget(rootSurf.fbo, pixelW, pixelH, [0, 0, 0, 0]);
          await renderIntoTarget(comp.root, rootSurf.fbo, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity, false);
          signal?.throwIfAborted();
          assertAlive('renderFrame-post-render');
          if (presentToScreen) {
            if (canvas.width !== pixelW) canvas.width = pixelW;
            if (canvas.height !== pixelH) canvas.height = pixelH;
            clearTarget(null, pixelW, pixelH, bgRgba);
            drawQuad(null, canvasRegion, pixelW, pixelH, rootSurf.tex, canvasRegion, mat4Identity(), 1, null, true);
          }
        } finally {
          releaseSurface(rootSurf);
        }
      }
    } finally {
      releaseDagCache();
    }
    gl.flush();
    assertAlive('renderFrame-commit');
    return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
  }

  function invalidateLeaf(nodeId) {
    htmlLeafRasterizer.invalidateNode(nodeId);
    deleteSpriteAtlas(nodeId);
    const canvasEntry = canvasTextures.get(nodeId);
    if (canvasEntry) { gl.deleteTexture(canvasEntry.tex); canvasTextures.delete(nodeId); }
    const maskEntry = pathMaskTextures.get(nodeId);
    if (maskEntry) { gl.deleteTexture(maskEntry.tex); pathMaskTextures.delete(nodeId); }
    const img = imageTextures.get(nodeId);
    if (img) { gl.deleteTexture(img.tex); imageTextures.delete(nodeId); }
    evaluatorCache.delete(nodeId);
  }

  function invalidateAllLeaves() {
    htmlLeafRasterizer.invalidateAll();
    for (const id of [...spriteAtlasCache.keys()]) deleteSpriteAtlas(id);
    for (const entry of canvasTextures.values()) gl.deleteTexture(entry.tex);
    canvasTextures.clear();
    for (const entry of pathMaskTextures.values()) gl.deleteTexture(entry.tex);
    pathMaskTextures.clear();
    canvasCheckpoints.clear();
  }

  function clearTables() {
    for (const tex of lutTexCache.values()) gl.deleteTexture(tex);
    lutTexCache.clear();
    bindCorrection.clear();
  }

  function pruneLive(liveNodeIds, liveSourceIds) {
    htmlLeafRasterizer.prune(liveNodeIds);
    for (const id of [...spriteAtlasCache.keys()]) if (!liveNodeIds.has(id)) deleteSpriteAtlas(id);
    for (const [id, entry] of canvasTextures) if (!liveNodeIds.has(id)) { gl.deleteTexture(entry.tex); canvasTextures.delete(id); }
    for (const [id, entry] of pathMaskTextures) if (!liveNodeIds.has(id)) { gl.deleteTexture(entry.tex); pathMaskTextures.delete(id); }
    const liveSigs = new Set(Object.values(state.document.compositor?.subtreeSignatures ?? {}));
    for (const key of canvasCheckpoints.keys()) {
      if (!liveNodeIds.has(key) && !liveSigs.has(key)) canvasCheckpoints.delete(key);
    }
    for (const [id, entry] of imageTextures) if (!liveNodeIds.has(id)) { gl.deleteTexture(entry.tex); imageTextures.delete(id); }
    for (const [id, entry] of videoTextures) if (!liveSourceIds.has(id)) { gl.deleteTexture(entry.tex); videoTextures.delete(id); }
    for (const id of evaluatorCache.keys()) if (!liveNodeIds.has(id)) evaluatorCache.delete(id);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    const canDelete = !gl.isContextLost();
    htmlLeafRasterizer.dispose(canDelete);
    if (canDelete) {
      if (externalTex) gl.deleteTexture(externalTex);
      for (const entry of spriteAtlasCache.values()) for (const page of entry.pages) gl.deleteTexture(page.tex);
      for (const entry of canvasTextures.values()) gl.deleteTexture(entry.tex);
      for (const entry of pathMaskTextures.values()) gl.deleteTexture(entry.tex);
      for (const entry of imageTextures.values()) gl.deleteTexture(entry.tex);
      for (const entry of videoTextures.values()) gl.deleteTexture(entry.tex);
      for (const tex of lutTexCache.values()) gl.deleteTexture(tex);
      for (const s of fboLru) { gl.deleteFramebuffer(s.fbo); gl.deleteTexture(s.tex); }
      for (const entry of customPrograms.values()) gl.deleteProgram(entry.program);
      if (canvasSurfaceFbo) gl.deleteFramebuffer(canvasSurfaceFbo);
      if (hicFbo) gl.deleteFramebuffer(hicFbo);
      if (packSurf) { gl.deleteFramebuffer(packSurf.fbo); gl.deleteTexture(packSurf.tex); }
      for (const slot of pboSlots) {
        if (slot.sync) { try { gl.deleteSync(slot.sync); } catch {} }
        if (slot.pbo) gl.deleteBuffer(slot.pbo);
      }
      if (emptyLut) gl.deleteTexture(emptyLut);
      for (const p of [blitProg, videoNormProg, blendProg, matteProg, alphaMixProg, pathMaskBlurProg, rgbProg, blurProg, detailProg, rgbaPackProg]) {
        if (p) gl.deleteProgram(p);
      }
      bindCorrection.clear();
    }
    if (yieldChannel) {
      yieldChannel.port1.onmessage = null;
      try { yieldChannel.port1.close(); yieldChannel.port2.close(); } catch {}
      yieldChannel = null;
    }
    const remainingYields = yieldQueue.splice(0);
    for (const fn of remainingYields) fn();
    packSurf = null;
    for (const slot of pboSlots) { slot.pbo = null; slot.sync = null; slot.byteLength = 0; }
    externalTex = null;
    externalTexW = 0;
    externalTexH = 0;
    spriteAtlasCache.clear();
    canvasTextures.clear();
    pathMaskTextures.clear();
    pathMaskCanvasA = null;
    pathMaskCanvasB = null;
    canvasCheckpoints.clear();
    imageTextures.clear();
    videoTextures.clear();
    lutTexCache.clear();
    fboLru.length = 0;
    fboBuckets.clear();
    customPrograms.clear();
    evaluatorCache.clear();
    canvasSurfaceFbo = null;
    hicFbo = null;
    canvasInputCanvases.clear();
    rgbaScratchCanvases.clear();
  }

  function resetRenderStats() {
    statHtmlLeafRasterizations = 0;
  }

  function getRenderStats() {
    return { htmlLeafRasterizations: statHtmlLeafRasterizations };
  }

  return {
    epoch, isAlive, dispose,
    renderFrame, readPackedSlot, discardPackedSlot, getGpuInfo, staticSignatureAt,
    presentExternalSource, precompileShaders,
    invalidateLeaf, invalidateAllLeaves, clearTables, pruneLive, clearFboPool,
    resetRenderStats, getRenderStats,
  };
}
`;
