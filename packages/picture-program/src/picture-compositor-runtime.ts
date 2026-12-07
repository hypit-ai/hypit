import { rgbCorrectionRuntime, rgbCorrectionShader } from "./rgb-correction-runtime.js";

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

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 dst = texelFetch(u_dst, p, 0);
  vec4 src = texelFetch(u_src, p, 0) * u_opacity;
  float sa = src.a, da = dst.a;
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
out vec4 color;
${rgbCorrectionShader}

vec3 sampleLut(vec3 rgb) {
  ivec3 limit = textureSize(lut, 0) - 1;
  vec3 p = clamp((rgb - minimum) / (maximum - minimum), 0.0, 1.0) * vec3(limit);
  ivec3 a = ivec3(p);
  ivec3 b = min(a + 1, limit);
  vec3 t = fract(p);
  vec3 x00 = mix(texelFetch(lut, a, 0).rgb, texelFetch(lut, ivec3(b.x, a.yz), 0).rgb, t.x);
  vec3 x10 = mix(texelFetch(lut, ivec3(a.x, b.y, a.z), 0).rgb, texelFetch(lut, ivec3(b.xy, a.z), 0).rgb, t.x);
  vec3 x01 = mix(texelFetch(lut, ivec3(a.xy, b.z), 0).rgb, texelFetch(lut, ivec3(b.x, a.y, b.z), 0).rgb, t.x);
  vec3 x11 = mix(texelFetch(lut, ivec3(a.x, b.yz), 0).rgb, texelFetch(lut, b, 0).rgb, t.x);
  return mix(mix(x00, x10, t.y), mix(x01, x11, t.y), t.z);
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
    vec4 cb = texelFetch(coarseBlur, pos, 0);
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
};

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

function createPictureCompositor(canvas) {
  const gl = canvas.getContext('webgl2', {
    alpha: true, premultipliedAlpha: true, depth: false, stencil: false,
    antialias: false, preserveDrawingBuffer: true,
  });
  if (!gl) throw new Error('WebGL2 is required for Picture compositing.');

  const maxTexSize = Math.min(8192, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
  const maxCubeSize = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) || 256;

  function compileProgram(vSrc, fSrc, label) {
    const p = gl.createProgram();
    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, vSrc);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(vs);
      gl.deleteShader(vs); gl.deleteProgram(p);
      throw new Error('WebGL2 vertex shader error (' + label + '): ' + log);
    }
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fSrc);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(fs);
      gl.deleteShader(vs); gl.deleteShader(fs); gl.deleteProgram(p);
      throw new Error('WebGL2 fragment shader error (' + label + '): ' + log);
    }
    gl.attachShader(p, vs); gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(p);
      gl.deleteProgram(p);
      throw new Error('WebGL2 link error (' + label + '): ' + log);
    }
    return p;
  }

  const blitProg = compileProgram('#version 300 es\n' + ${JSON.stringify(blitVertexSource)}, '#version 300 es\n' + ${JSON.stringify(blitFragmentSource)}, 'blit');
  const blendProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(blendFragmentSource)}, 'blend');
  const matteProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(matteFragmentSource)}, 'matte');
  const alphaMixProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(alphaMixFragmentSource)}, 'alpha-mix');
  const rgbProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(rgbTransferFragmentSource)}, 'rgb-transfer');
  const blurProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(detailBlurFragmentSource)}, 'detail-blur');
  const detailProg = compileProgram('#version 300 es\n' + ${JSON.stringify(fullscreenVertexSource)}, '#version 300 es\n' + ${JSON.stringify(detailFragmentSource)}, 'detail');

  const loc = (p, names) => Object.fromEntries(names.map(n => [n, gl.getUniformLocation(p, n)]));
  const blitLoc = loc(blitProg, ['u_mvp', 'u_quadRect', 'u_uvRect', 'u_tex', 'u_opacity', 'u_useClip', 'u_clipRect']);
  const blendLoc = loc(blendProg, ['u_dst', 'u_src', 'u_mode', 'u_opacity']);
  const matteLoc = loc(matteProg, ['u_content', 'u_matte', 'u_mode', 'u_invert']);
  const alphaMixLoc = loc(alphaMixProg, ['u_content', 'u_effect', 'u_matte', 'u_mode', 'u_invert']);
  const rgbLoc = loc(rgbProg, ['picture', 'lut', 'minimum', 'maximum', 'amount', 'useLinear', 'gains', 'contrast', 'pivot', 'saturation']);
  const blurLoc = loc(blurProg, ['sourceTex', 'texelStep']);
  const detailLoc = loc(detailProg, ['picture', 'fineBlur', 'coarseBlur', 'sharpen', 'clarity', 'vignetteAmount', 'vignetteTarget', 'grainAmount', 'grainScale', 'grainSeed', 'region', 'reference']);

  const setTexParams = (target, filter = gl.LINEAR) => {
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  };

  gl.useProgram(rgbProg);
  gl.uniform1i(rgbLoc.picture, 0);
  gl.uniform1i(rgbLoc.lut, 1);
  const emptyLut = gl.createTexture();
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_3D, emptyLut);
  setTexParams(gl.TEXTURE_3D, gl.NEAREST);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, 1, 1, 1, 0, gl.RGB, gl.FLOAT, null);
  const bindCorrection = createCorrectionTextures(gl, rgbProg);
  const lutTexCache = new Map();

  // FBO Pool (LRU-bounded across sizes so animated dimensions never pin stale slots)
  const fboBuckets = new Map();
  const fboLru = [];
  const fboPoolMax = 24;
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
    if (!surface || !surface.pooled) return;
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
  const leafTextureLru = new Map(); // key -> { tex, nodeId, width, height, bytes }
  let leafTextureBytes = 0;
  const maxLeafTextureBytes = 96 * 1024 * 1024;
  const maxLeafTextureCount = 64;
  const canvasTextures = new Map();
  const customPrograms = new Map();
  const evaluatorCache = new Map();

  function touchLeafCache(key) {
    const entry = leafTextureLru.get(key);
    if (!entry) return null;
    leafTextureLru.delete(key);
    leafTextureLru.set(key, entry);
    return entry;
  }
  function putLeafCache(key, nodeId, tex, width, height) {
    const existing = leafTextureLru.get(key);
    if (existing) {
      if (existing.tex !== tex) gl.deleteTexture(existing.tex);
      leafTextureBytes -= existing.bytes;
      leafTextureLru.delete(key);
    }
    const bytes = width * height * 4;
    leafTextureLru.set(key, { tex, nodeId, width, height, bytes });
    leafTextureBytes += bytes;
    while ((leafTextureBytes > maxLeafTextureBytes || leafTextureLru.size > maxLeafTextureCount) && leafTextureLru.size > 1) {
      const [oldKey, oldEntry] = leafTextureLru.entries().next().value;
      leafTextureLru.delete(oldKey);
      leafTextureBytes -= oldEntry.bytes;
      gl.deleteTexture(oldEntry.tex);
    }
  }

  // L1 RAM FrameCache (GPU texture LRU indexed by SegmentSignature + reduced rational time t + density)
  const frameCacheLru = new Map(); // id -> entry
  const frameCacheByBucket = new Map(); // bucketKey -> entry[] (sorted by timeSec)
  let frameCacheBytes = 0;
  let frameCacheSeq = 0;
  const maxFrameCacheBytes = 256 * 1024 * 1024;
  let cacheWriteFbo = null;
  let encodeCanvas = null;
  let currentFrameProvisional = false;

  function bigGcd(a, b) {
    a = a < 0n ? -a : a;
    b = b < 0n ? -b : b;
    while (b !== 0n) { const t = a % b; a = b; b = t; }
    return a === 0n ? 1n : a;
  }

  function rationalFrameTime(frame) {
    const pf = BigInt(programmeFrameAt(frame));
    const num = pf * BigInt(state.frameRate.denominator);
    const den = BigInt(state.frameRate.numerator);
    const g = bigGcd(num, den);
    const rn = num / g;
    const rd = den / g;
    return { num: rn.toString(), den: rd.toString(), sec: Number(rn) / Number(rd) };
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

  function removeFrameCacheEntry(entry) {
    frameCacheLru.delete(entry.id);
    frameCacheBytes -= entry.bytes;
    const list = frameCacheByBucket.get(entry.bucketKey);
    if (list) {
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) frameCacheByBucket.delete(entry.bucketKey);
    }
    gl.deleteTexture(entry.tex);
  }

  function insertFrameCacheEntry(bucketKey, seg, reqTime, density, tex, width, height) {
    const list = frameCacheByBucket.get(bucketKey) ?? [];
    if (!frameCacheByBucket.has(bucketKey)) frameCacheByBucket.set(bucketKey, list);
    // Replace existing entry at identical (time, density) or static+density
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      const sameTime = seg.static ? e.isStatic : (e.timeNum === reqTime.num && e.timeDen === reqTime.den);
      if (sameTime && Math.abs(e.density - density) < 1e-4) {
        removeFrameCacheEntry(e);
      }
    }
    const bytes = width * height * 4;
    const entry = {
      id: ++frameCacheSeq,
      bucketKey,
      isStatic: seg.static,
      timeNum: seg.static ? 'static' : reqTime.num,
      timeDen: seg.static ? '1' : reqTime.den,
      timeSec: seg.static ? 0 : reqTime.sec,
      density,
      tex,
      width,
      height,
      bytes,
    };
    // Insert sorted by timeSec
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].timeSec < entry.timeSec) lo = mid + 1;
      else hi = mid;
    }
    list.splice(lo, 0, entry);
    frameCacheLru.set(entry.id, entry);
    frameCacheBytes += bytes;
    while (frameCacheBytes > maxFrameCacheBytes && frameCacheLru.size > 1) {
      const oldest = frameCacheLru.values().next().value;
      if (!oldest || oldest === entry) break;
      removeFrameCacheEntry(oldest);
    }
  }

  function lookupFrameCache(frame, requestedDensity, policy, touchLru = true) {
    if (!policy || policy.mode === 'draft' || policy.mode === 'delivery') return null;
    const seg = segmentAt(frame);
    if (!seg) return null;
    const alpha = state.canvas.alpha ?? 'opaque';
    const bucketKey = seg.signature + '|' + (policy.renditionKey ?? '') + '|' + alpha;
    const list = frameCacheByBucket.get(bucketKey);
    if (!list || list.length === 0) return null;

    const reqDensity = (typeof requestedDensity === 'number' && Number.isFinite(requestedDensity) && requestedDensity > 0)
      ? Math.max(0.05, Math.min(4, requestedDensity)) : 1;
    const tol = typeof policy.temporalToleranceSec === 'number' && policy.temporalToleranceSec > 0 ? policy.temporalToleranceSec : 0;
    const allowLower = policy.allowLowerDensityFallback === true;

    let hit = null;
    let kind = null;

    if (seg.static) {
      // Static segment: any cached entry with density >= reqDensity is an exact hit
      for (const e of list) {
        if (e.density >= reqDensity - 1e-4) {
          if (!hit || e.density < hit.density) { hit = e; kind = 'exact'; }
        }
      }
      if (!hit && allowLower) {
        for (const e of list) {
          if (!hit || e.density > hit.density) { hit = e; kind = 'approx'; }
        }
      }
    } else {
      const reqTime = rationalFrameTime(frame);
      // Binary search neighborhood around reqTime.sec
      let lo = 0, hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid].timeSec < reqTime.sec - tol - 1e-7) lo = mid + 1;
        else hi = mid;
      }
      let bestExact = null;
      let bestNearHigh = null;
      let bestNearHighDist = Infinity;
      let bestLowerExact = null;
      let bestLowerNear = null;
      let bestLowerNearDist = Infinity;

      for (let i = lo; i < list.length; i++) {
        const e = list[i];
        if (e.timeSec > reqTime.sec + tol + 1e-7) break;
        const isExactTime = e.timeNum === reqTime.num && e.timeDen === reqTime.den;
        const dist = isExactTime ? 0 : Math.abs(e.timeSec - reqTime.sec);
        if (e.density >= reqDensity - 1e-4) {
          if (isExactTime) {
            if (!bestExact || e.density < bestExact.density) bestExact = e;
          } else if (dist <= tol + 1e-9) {
            if (dist < bestNearHighDist - 1e-9 || (Math.abs(dist - bestNearHighDist) <= 1e-9 && (!bestNearHigh || e.density < bestNearHigh.density))) {
              bestNearHigh = e;
              bestNearHighDist = dist;
            }
          }
        } else if (allowLower) {
          if (isExactTime) {
            if (!bestLowerExact || e.density > bestLowerExact.density) bestLowerExact = e;
          } else if (dist <= tol + 1e-9) {
            if (!bestLowerNear || e.density > bestLowerNear.density || (e.density === bestLowerNear.density && dist < bestLowerNearDist)) {
              bestLowerNear = e;
              bestLowerNearDist = dist;
            }
          }
        }
      }
      if (bestExact) { hit = bestExact; kind = 'exact'; }
      else if (bestNearHigh) { hit = bestNearHigh; kind = 'approx'; }
      else if (bestLowerExact) { hit = bestLowerExact; kind = 'approx'; }
      else if (bestLowerNear) { hit = bestLowerNear; kind = 'approx'; }
    }

    if (!hit) return null;
    if (touchLru) {
      frameCacheLru.delete(hit.id);
      frameCacheLru.set(hit.id, hit);
    }
    return { kind, entry: hit };
  }

  function hasExactCached(frame, outputDensity = 1, policy = null) {
    const res = lookupFrameCache(frame, outputDensity, policy, false);
    return res !== null && res.kind === 'exact';
  }

  function tryPresentCached(frame, outputDensity = 1, policy = null) {
    const res = lookupFrameCache(frame, outputDensity, policy, true);
    if (!res) return null;
    const { width: canvasW, height: canvasH } = state.canvas;
    const requestedDensity = (typeof outputDensity === 'number' && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    clearTarget(null, pixelW, pixelH, [0, 0, 0, 0]);
    drawQuad(null, canvasRegion, pixelW, pixelH, res.entry.tex, canvasRegion, mat4Identity(), 1, null, true);
    gl.flush();
    return { hit: res.kind, cachedDensity: res.entry.density, provisional: false };
  }

  function getCacheCoverage(outputDensity = 1, policy = null) {
    const exact = [];
    const approx = [];
    const checkPolicy = {
      mode: 'realtime',
      renditionKey: policy?.renditionKey ?? '',
      temporalToleranceSec: policy?.temporalToleranceSec ?? Math.min(0.25 * state.frameRate.denominator / state.frameRate.numerator, 0.010),
      allowLowerDensityFallback: true,
    };
    const pushSpan = (arr, f) => {
      const prev = arr.length > 0 ? arr[arr.length - 1] : null;
      if (prev && prev[1] === f) prev[1] = f + 1;
      else arr.push([f, f + 1]);
    };
    for (let f = 0; f < state.frameCount; f++) {
      const res = lookupFrameCache(f, outputDensity, checkPolicy, false);
      if (!res) continue;
      if (res.kind === 'exact') pushSpan(exact, f);
      else pushSpan(approx, f);
    }
    return { exact, approx, bytes: frameCacheBytes, count: frameCacheLru.size };
  }

  function getCacheKeyMeta(frame, outputDensity = 1, policy = null) {
    const seg = segmentAt(frame);
    if (!seg) return null;
    const { width: canvasW, height: canvasH, alpha } = state.canvas;
    const requestedDensity = (typeof outputDensity === 'number' && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    const rootDensity = pixelW / canvasW;
    const reqTime = rationalFrameTime(frame);
    const bucketKey = seg.signature + '|' + (policy?.renditionKey ?? '') + '|' + (alpha ?? 'opaque');
    return {
      bucketKey,
      isStatic: seg.static,
      timeNum: seg.static ? 'static' : reqTime.num,
      timeDen: seg.static ? '1' : reqTime.den,
      timeSec: seg.static ? 0 : reqTime.sec,
      density: rootDensity,
      width: pixelW,
      height: pixelH,
    };
  }

  function hydrateCachedFrame(meta, source, outputDensity = 1, presentToScreen = true) {
    const tex = gl.createTexture();
    uploadDomTexture(tex, source);
    const fakeSeg = { static: meta.isStatic };
    const reqTime = { num: meta.timeNum, den: meta.timeDen, sec: meta.timeSec };
    insertFrameCacheEntry(meta.bucketKey, fakeSeg, reqTime, meta.density, tex, meta.width, meta.height);
    if (presentToScreen) {
      const { width: canvasW, height: canvasH } = state.canvas;
      const requestedDensity = (typeof outputDensity === 'number' && Number.isFinite(outputDensity) && outputDensity > 0)
        ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
      const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
      const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
      const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
      if (canvas.width !== pixelW) canvas.width = pixelW;
      if (canvas.height !== pixelH) canvas.height = pixelH;
      clearTarget(null, pixelW, pixelH, [0, 0, 0, 0]);
      drawQuad(null, canvasRegion, pixelW, pixelH, tex, canvasRegion, mat4Identity(), 1, null, true);
      gl.flush();
    }
  }

  function encodeCachedBlob(tex, width, height, fromVisibleCanvas) {
    if (!encodeCanvas) encodeCanvas = document.createElement('canvas');
    if (encodeCanvas.width !== width) encodeCanvas.width = width;
    if (encodeCanvas.height !== height) encodeCanvas.height = height;
    const ctx = encodeCanvas.getContext('2d');
    if (!ctx) return null;
    if (fromVisibleCanvas && canvas.width === width && canvas.height === height) {
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(canvas, 0, 0);
    } else {
      const pixels = new Uint8Array(width * height * 4);
      if (!readbackFbo) readbackFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, readbackFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      // Unpremultiply straight alpha for WebP/PNG encoding
      for (let i = 0; i < pixels.length; i += 4) {
        const a = pixels[i + 3];
        if (a > 0 && a < 255) {
          const inv = 255 / a;
          pixels[i] = Math.min(255, Math.round(pixels[i] * inv));
          pixels[i + 1] = Math.min(255, Math.round(pixels[i + 1] * inv));
          pixels[i + 2] = Math.min(255, Math.round(pixels[i + 2] * inv));
        }
      }
      ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height), 0, 0);
    }
    return new Promise(resolve => {
      encodeCanvas.toBlob(blob => resolve(blob), 'image/webp', 0.92);
    });
  }

  function clearFrameCache() {
    for (const entry of frameCacheLru.values()) gl.deleteTexture(entry.tex);
    frameCacheLru.clear();
    frameCacheByBucket.clear();
    frameCacheBytes = 0;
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
    return { vendor, renderer, hardwareAccelerated: renderer.length > 0 && !software };
  }

  function staticSignatureAt(frame) {
    const seg = segmentAt(frame);
    return seg && seg.static ? seg.signature : null;
  }

  function uploadDomTexture(tex, source) {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    setTexParams(gl.TEXTURE_2D, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    if (source && source.kind === 'rgba' && source.pixels instanceof Uint8Array) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, source.width, source.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, source.pixels);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }

  function getImageSurface(nodeId, node) {
    const img = document.getElementById(nodeId);
    if (!img || !img.complete || img.naturalWidth === 0) return null;
    const key = img.currentSrc || img.src;
    let entry = imageTextures.get(nodeId);
    if (!entry || entry.key !== key || entry.width !== img.naturalWidth || entry.height !== img.naturalHeight) {
      const tex = entry ? entry.tex : gl.createTexture();
      uploadDomTexture(tex, img);
      entry = { tex, key, width: img.naturalWidth, height: img.naturalHeight };
      imageTextures.set(nodeId, entry);
    }
    return { fbo: null, tex: entry.tex, width: entry.width, height: entry.height, region: node.reference, pooled: false };
  }

  function getVideoSurface(nodeId, node) {
    const videoEntry = videosById.get(node.sourceId);
    if (!videoEntry) return null;
    const src = videoEntry.currentFrameSource;
    if (!src) return null;
    const w = src.videoWidth || src.naturalWidth || src.width || 0;
    const h = src.videoHeight || src.naturalHeight || src.height || 0;
    if (w <= 0 || h <= 0) return null;
    let tex = videoTextures.get(node.sourceId);
    if (!tex) { tex = gl.createTexture(); videoTextures.set(node.sourceId, tex); }
    uploadDomTexture(tex, src);
    return { fbo: null, tex, width: w, height: h, region: node.reference, pooled: false };
  }

  // HTML Leaf Rasterizer (SVG foreignObject -> WebGL2 texture, cached by markup+size)
  const dataUrlCache = new Map();
  let cachedFontCssKey = '';
  let cachedFontCss = '';
  const xmlSerializer = new XMLSerializer();

  async function toDataUrl(url, signal) {
    if (!url || url.startsWith('data:')) return url;
    let promise = dataUrlCache.get(url);
    if (!promise) {
      promise = fetch(url).then(res => {
        if (!res.ok) throw new Error('Cannot inline asset ' + url);
        return res.blob();
      }).then(blob => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error || new Error('Cannot read asset ' + url));
        reader.readAsDataURL(blob);
      }));
      dataUrlCache.set(url, promise);
      promise.catch(() => { if (dataUrlCache.get(url) === promise) dataUrlCache.delete(url); });
    }
    return waitForFrame(promise, signal);
  }

  async function inlineCssUrls(css, signal) {
    if (!css || !css.includes('url(')) return css || '';
    const matches = [...css.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gu)];
    if (!matches.length) return css;
    const urls = [...new Set(matches.map(m => m[1] ?? m[2] ?? m[3]).filter(u => u && !u.startsWith('data:') && !u.startsWith('#')))];
    const resolved = new Map();
    await Promise.all(urls.map(async u => { resolved.set(u, await toDataUrl(u, signal)); }));
    return css.replace(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gu, (full, a, b, c) => {
      const u = a ?? b ?? c;
      const rep = resolved.get(u);
      return rep ? 'url(' + JSON.stringify(rep) + ')' : full;
    });
  }

  async function getInlinedFontCss(signal) {
    const fontEntries = Object.entries(state.document.styles)
      .filter(([id, css]) => !state.document.nodes[id] && css.includes('@font-face'));
    const key = fontEntries.map(([id, css]) => id + ':' + css).join('\n');
    if (key === cachedFontCssKey) return cachedFontCss;
    const raw = fontEntries.map(([, css]) => css).join('\n');
    cachedFontCss = await inlineCssUrls(raw, signal);
    cachedFontCssKey = key;
    return cachedFontCss;
  }

  const readbackCanvas = document.createElement('canvas');
  let readbackFbo = null;
  function surfaceToDataUrl(surface) {
    const { width, height, fbo, tex } = surface;
    const pixels = new Uint8Array(width * height * 4);
    if (fbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    } else {
      if (!readbackFbo) readbackFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, readbackFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    if (!fbo) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (let i = 0; i < pixels.length; i += 4) {
      const a = pixels[i + 3];
      if (a > 0 && a < 255) {
        const inv = 255 / a;
        pixels[i] = Math.min(255, Math.round(pixels[i] * inv));
        pixels[i + 1] = Math.min(255, Math.round(pixels[i + 1] * inv));
        pixels[i + 2] = Math.min(255, Math.round(pixels[i + 2] * inv));
      }
    }
    if (readbackCanvas.width !== width) readbackCanvas.width = width;
    if (readbackCanvas.height !== height) readbackCanvas.height = height;
    const ctx = readbackCanvas.getContext('2d');
    ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height), 0, 0);
    return readbackCanvas.toDataURL('image/png');
  }

  async function rasterizeHtmlLeaf(nodeId, node, targetW, targetH, slotSurfaces, signal) {
    const el = document.getElementById(nodeId);
    if (!el) return null;
    const refW = node.reference.width, refH = node.reference.height;
    let pw = Math.max(1, Math.round(targetW));
    let ph = Math.max(1, Math.round(targetH));
    if (pw > maxTexSize || ph > maxTexSize) {
      const k = Math.min(maxTexSize / pw, maxTexSize / ph);
      pw = Math.max(1, Math.floor(pw * k));
      ph = Math.max(1, Math.floor(ph * k));
    }
    const fontCss = await getInlinedFontCss(signal);
    const rawLeafCss = state.document.styles[nodeId] || '';
    const hasSlots = Boolean(slotSurfaces && slotSurfaces.size > 0);
    const hasNestedCanvas = el.querySelector('canvas') !== null;
    const fastKey = !hasSlots && !hasNestedCanvas
      ? nodeId + '|' + pw + 'x' + ph + '|' + refW + 'x' + refH + '|' + cachedFontCssKey + '|' + rawLeafCss + '|'
        + (!node.hasSetup ? (state.document.nodes[nodeId]?.html || '') : (el.getAttribute('style') || '') + '|' + el.innerHTML)
      : null;
    if (fastKey !== null) {
      const hit = touchLeafCache(fastKey);
      if (hit) {
        return { fbo: null, tex: hit.tex, width: hit.width, height: hit.height, region: node.reference, pooled: false };
      }
    }

    const clone = el.cloneNode(true);
    clone.style.display = '';
    clone.style.visibility = 'visible';
    clone.style.position = 'relative';
    clone.style.left = '0';
    clone.style.top = '0';
    clone.style.width = refW + 'px';
    clone.style.height = refH + 'px';

    if (hasSlots) {
      for (const [childId, surf] of slotSurfaces) {
        const slotEl = clone.querySelector('#' + CSS.escape(childId));
        if (!slotEl) continue;
        const img = document.createElement('img');
        img.src = surfaceToDataUrl(surf);
        img.style.cssText = 'position:absolute;left:' + surf.region.x + 'px;top:' + surf.region.y + 'px;width:' + surf.region.width + 'px;height:' + surf.region.height + 'px;display:block;pointer-events:none';
        slotEl.replaceChildren(img);
      }
    }

    // Inline any nested canvases from component DOM
    if (hasNestedCanvas) {
      const origCanvases = el.querySelectorAll('canvas');
      const cloneCanvases = clone.querySelectorAll('canvas');
      for (let i = 0; i < origCanvases.length && i < cloneCanvases.length; i++) {
        const c = origCanvases[i];
        if (c.width > 0 && c.height > 0) {
          const img = document.createElement('img');
          img.src = c.toDataURL('image/png');
          img.className = c.className;
          img.style.cssText = c.style.cssText;
          cloneCanvases[i].replaceWith(img);
        }
      }
    }

    // Inline external <img> src and inline style url(...)
    const imgs = [...clone.querySelectorAll('img[src]')];
    await Promise.all(imgs.map(async img => {
      const raw = img.getAttribute('src');
      if (raw && !raw.startsWith('data:')) {
        img.setAttribute('src', await toDataUrl(raw, signal));
      }
    }));
    const styledEls = [clone, ...clone.querySelectorAll('[style]')];
    await Promise.all(styledEls.map(async item => {
      const st = item.getAttribute('style');
      if (st && st.includes('url(')) {
        item.setAttribute('style', await inlineCssUrls(st, signal));
      }
    }));

    const leafCss = await inlineCssUrls(rawLeafCss, signal);
    const xhtml = xmlSerializer.serializeToString(clone);
    const cacheKey = fastKey ?? (nodeId + '|' + pw + 'x' + ph + '|' + refW + 'x' + refH + '|' + cachedFontCssKey + '|' + leafCss + '|' + xhtml);
    const slowHit = fastKey === null ? touchLeafCache(cacheKey) : null;
    if (slowHit) {
      return { fbo: null, tex: slowHit.tex, width: slowHit.width, height: slowHit.height, region: node.reference, pooled: false };
    }

    const safeCss = ('*{box-sizing:border-box}html,body{margin:0;padding:0;background:transparent}' + fontCss + '\n' + leafCss).replaceAll(']]>', ']]]]><![CDATA[>');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + pw + '" height="' + ph + '" viewBox="0 0 ' + refW + ' ' + refH + '">'
      + '<foreignObject x="0" y="0" width="' + refW + '" height="' + refH + '">'
      + '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' + refW + 'px;height:' + refH + 'px;margin:0;padding:0;position:relative;overflow:visible">'
      + '<style><![CDATA[' + safeCss + ']]></style>'
      + xhtml
      + '</div></foreignObject></svg>';
    const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = svgUrl;
    await waitForFrame(img.decode(), signal);
    signal?.throwIfAborted();
    const tex = gl.createTexture();
    uploadDomTexture(tex, img);
    putLeafCache(cacheKey, nodeId, tex, pw, ph);
    return { fbo: null, tex, width: pw, height: ph, region: node.reference, pooled: false };
  }

  function exactTimeFromSeconds(sec) {
    const base = 1000000;
    return Object.freeze({ ticks: String(Math.round(Math.max(0, sec) * base)), timeBase: Object.freeze({ numerator: 1, denominator: base }) });
  }

  function renderCanvasLeaf(nodeId, node, frame, density, signal) {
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
    const cacheKey = timeKey + '|' + pw + 'x' + ph;
    if (temporal.mode === 'pure' && cached && cached.key === cacheKey) {
      return { fbo: null, tex: cached.tex, width: pw, height: ph, region: node.reference, pooled: false };
    }
    const c = leaf.canvas;
    if (c.width !== pw) c.width = pw;
    if (c.height !== ph) c.height = ph;
    if (temporal.mode === 'seekable') {
      if (leaf.lastTimeSec === undefined || tSec < leaf.lastTimeSec - 1e-6 || tSec - leaf.lastTimeSec > dt * 1.5) {
        leaf.seek?.(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }));
      }
      leaf.render(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }), effectiveDensity);
    } else if (temporal.mode === 'sequential') {
      const needsPreroll = leaf.lastTimeSec === undefined || tSec < leaf.lastTimeSec - 1e-6 || tSec - leaf.lastTimeSec > dt * 1.5;
      if (needsPreroll) {
        const prerollSec = Math.max(0, seconds(temporal.preroll));
        const startSec = Math.max(0, tSec - prerollSec);
        leaf.seek?.(exactTimeFromSeconds(startSec));
        const steps = dt > 0 ? Math.min(600, Math.floor((tSec - startSec) / dt)) : 0;
        for (let i = 0; i < steps; i++) {
          signal?.throwIfAborted();
          leaf.render(exactTimeFromSeconds(startSec + i * dt), effectiveDensity);
        }
      }
      signal?.throwIfAborted();
      leaf.render(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }), effectiveDensity);
    } else {
      leaf.render(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }), effectiveDensity);
    }
    leaf.lastTimeSec = tSec;
    const tex = cached ? cached.tex : gl.createTexture();
    uploadDomTexture(tex, c);
    canvasTextures.set(nodeId, { tex, key: cacheKey, width: pw, height: ph });
    return { fbo: null, tex, width: pw, height: ph, region: node.reference, pooled: false };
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
      && cached.controls === node.controls && cached.reference === node.reference) {
      return cached.fn;
    }
    const context = Object.freeze({
      reference: Object.freeze({ ...node.reference }),
      frameRate: state.frameRate.numerator / state.frameRate.denominator,
      resource(id) {
        return node.resources?.[id];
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
    evaluatorCache.set(nodeId, { script, data: node.data, controls: node.controls, reference: node.reference, fn });
    return fn;
  }

  // Drawing primitives
  function drawQuad(targetFbo, targetRegion, targetW, targetH, tex, quadRect, worldMatrix, opacity, clipRect, toScreen, blendMode) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, targetW, targetH);
    gl.useProgram(blitProg);
    const ortho = mat4Ortho(targetRegion.x, targetRegion.y, targetRegion.width, targetRegion.height, toScreen);
    const mvp = mat4Multiply(ortho, worldMatrix);
    gl.uniformMatrix4fv(blitLoc.u_mvp, false, mvp);
    gl.uniform4f(blitLoc.u_quadRect, quadRect.x, quadRect.y, quadRect.width, quadRect.height);
    gl.uniform4f(blitLoc.u_uvRect, 0, 0, 1, 1);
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
        setTexParams(gl.TEXTURE_3D, gl.NEAREST);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, table.size, table.size, table.size, 0, gl.RGB, gl.FLOAT, table.rgb);
        lutTexCache.set(table, lutTex);
      } else gl.bindTexture(gl.TEXTURE_3D, lutTex);
      gl.uniform3fv(rgbLoc.minimum, table.minimum);
      gl.uniform3fv(rgbLoc.maximum, table.maximum);
    } else {
      gl.bindTexture(gl.TEXTURE_3D, emptyLut);
    }
    gl.uniform1i(rgbLoc.useLinear, linear ? 1 : 0);
    if (linear) {
      gl.uniform3fv(rgbLoc.gains, linear.gains);
      gl.uniform1f(rgbLoc.contrast, linear.contrast);
      gl.uniform1f(rgbLoc.pivot, linear.pivot);
      gl.uniform1f(rgbLoc.saturation, linear.saturation);
    }
    gl.uniform1f(rgbLoc.amount, hasValidLut ? amount : 0);
    bindCorrection(prepared);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (!detail || ((detail.sharpen ?? 0) === 0 && (detail.clarity ?? 0) === 0 && (detail.vignette ?? 0) === 0 && (detail.grain ?? 0) === 0)) {
      releaseSurface(inputSurf);
      return graded;
    }

    const sharpen = detail.sharpen ?? 0, clarity = detail.clarity ?? 0;
    const vignette = detail.vignette ?? 0, grain = detail.grain ?? 0;
    const sx = width / region.width, sy = height / region.height;
    const fineRadius = Math.max(0.75, Math.min(reference.width * sx, reference.height * sy) / 720);

    const runBlur = (srcTex, radius) => {
      const tmp = acquireSurface(width, height, region);
      const dst = acquireSurface(width, height, region);
      gl.useProgram(blurProg);
      gl.uniform1i(blurLoc.sourceTex, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      gl.bindFramebuffer(gl.FRAMEBUFFER, tmp.fbo);
      gl.viewport(0, 0, width, height);
      gl.uniform2f(blurLoc.texelStep, radius / width, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindTexture(gl.TEXTURE_2D, tmp.tex);
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.uniform2f(blurLoc.texelStep, 0, radius / height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      releaseSurface(tmp);
      return dst;
    };

    const fineSurf = sharpen !== 0 ? runBlur(graded.tex, fineRadius) : null;
    const coarseSurf = clarity !== 0 ? runBlur(graded.tex, fineRadius * 4) : null;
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

    releaseSurface(inputSurf);
    releaseSurface(graded);
    if (fineSurf) releaseSurface(fineSurf);
    if (coarseSurf) releaseSurface(coarseSurf);
    return out;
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
    return inFrame(s.map(span => ({ start: span.startFrame, end: span.endFrameExclusive })), frame);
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

  async function renderFrame(frame, signal, outputDensity = 1, policy = null, presentToScreen = true, overrideTargetSurf = null, overrideBgRgba = null) {
    const comp = state.document.compositor;
    if (!comp) throw new Error('Missing Picture compositor document.');
    currentFrameProvisional = false;
    const { width: canvasW, height: canvasH, background, alpha } = state.canvas;
    const requestedDensity = (typeof outputDensity === 'number' && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    const rootDensity = pixelW / canvasW;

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
    const activeSnapshots = new Map();

    function evalDynamic(nodeId, node, f = frame) {
      const cacheKey = f === frame ? nodeId : nodeId + '@' + f;
      if (evalCache.has(cacheKey)) return evalCache.get(cacheKey);
      const pf = pFrameAt(f);
      let result = null;
      if (node.kind === 'spatial') {
        const fn = getEvaluator(nodeId, node);
        result = fn ? fn(pf) : (node.state ?? {});
      } else if (node.kind === 'shader') {
        const fn = getEvaluator(nodeId, node);
        const df = nearestDiscrete(f);
        const sourceTime = node.sourceTimes?.[df];
        const dyn = fn ? fn(sourceTime !== undefined ? exactTimeFromSeconds(seconds(sourceTime) + (f - df) * state.frameRate.denominator / state.frameRate.numerator) : pf, rootDensity) : {};
        result = {
          uniforms: { ...(node.uniforms ?? {}), ...(dyn?.uniforms ?? {}) },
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
        if (node.slots && Object.keys(node.slots).length > 0) {
          rect = rectUnion(Object.values(node.slots).map(cid => nodeSupport(cid, f)));
          const sp = node.spatial === 'render' ? evalDynamic(nodeId, node, f) : (node.spatial ?? {});
          if (sp?.includeReference) rect = rectUnion([rect, node.reference]);
          if (sp?.outset) rect = rectExpand(rect, sp.outset);
          if (sp?.clip === 'reference') rect = rectIntersect(rect, node.reference);
          if (sp?.transform) rect = projectPicture(rect, sp.transform);
        } else {
          rect = node.reference;
        }
      } else if (node.kind === 'raster-reference') {
        const mix = comp.nodes[node.snapshot];
        rect = mix && mix.kind === 'alpha-mix' ? nodeSupport(mix.content, f) : rectEmpty();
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

    async function evalToSurface(nodeId, density, requestedRegion, f = frame) {
      signal?.throwIfAborted();
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) return null;
      const sup = nodeSupport(nodeId, f);
      if (sup.width <= 0 || sup.height <= 0) return null;
      const target = requestedRegion ? rectIntersect(sup, requestedRegion) : sup;
      if (target.width <= 0 || target.height <= 0) return null;

      if (node.kind === 'image') return getImageSurface(nodeId, node);
      if (node.kind === 'video') return getVideoSurface(nodeId, node);
      if (node.kind === 'canvas-leaf') return renderCanvasLeaf(nodeId, node, f, density, signal);
      if (node.kind === 'raster-reference') return activeSnapshots.get(node.snapshot) ?? null;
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
        let slotSurfaces = null;
        if (node.slots && Object.keys(node.slots).length > 0) {
          slotSurfaces = new Map();
          for (const [, childId] of Object.entries(node.slots)) {
            const s = await evalToSurface(childId, density, null, f);
            if (s) slotSurfaces.set(childId, s);
          }
        }
        try {
          const pw = Math.max(1, Math.round(node.reference.width * density));
          const ph = Math.max(1, Math.round(node.reference.height * density));
          return await rasterizeHtmlLeaf(nodeId, node, pw, ph, slotSurfaces, signal);
        } finally {
          if (slotSurfaces) for (const s of slotSurfaces.values()) releaseSurface(s);
        }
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
          activeSnapshots.set(nodeId, { ...contentSurf, pooled: false });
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
          return out;
        } finally {
          activeSnapshots.delete(nodeId);
          releaseSurface(contentSurf);
          if (effectSurf) releaseSurface(effectSurf);
          if (matteSurf) releaseSurface(matteSurf);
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
        await renderIntoTarget(nodeId, out.fbo, q.region, q.width, q.height, mat4Identity(), 1, null, density, false, f);
        return out;
      } catch (err) {
        releaseSurface(out);
        throw err;
      }
    }

    async function renderIntoTarget(nodeId, targetFbo, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, density, toScreen, f = frame) {
      signal?.throwIfAborted();
      if (opacity <= 0) return;
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) return;
      const sup = nodeSupport(nodeId, f);
      if (sup.width <= 0 || sup.height <= 0) return;

      // Viewport culling in target space
      const worldSup = projectPicture(sup, worldMatrix);
      const visibleWorld = rectIntersect(worldSup, targetRegion);
      if (visibleWorld.width <= 0 || visibleWorld.height <= 0) return;

      if (node.kind === 'box') {
        const boxOpacity = node.opacity ?? 1;
        if (boxOpacity <= 0) return;
        const blendMode = node.blendMode ?? 'normal';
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
          } finally {
            releaseSurface(layer);
            releaseSurface(backdrop);
          }
          return;
        }

        // Group isolation needed if effective opacity < 1 with multiple children, or non-axis-aligned clip
        const needIsolation = (opacity * boxOpacity < 1 && node.children.length > 1)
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

      // Leaf or rasterizing node (image, video, html-leaf, canvas-leaf, temporal, rgb-transfer, alpha-mask, alpha-mix, raster-reference)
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

    // Compose the whole frame offscreen at requested outputDensity, then present it with one synchronous blit.
    // When L1 caching is enabled for this policy, render directly into a fresh cache texture to avoid extra GPU copies.
    const bgRgba = overrideBgRgba ?? (alpha === 'straight' ? [0, 0, 0, 0] : parseCssColor(background));
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    if (overrideTargetSurf !== null) {
      clearTarget(overrideTargetSurf.fbo, pixelW, pixelH, bgRgba);
      await renderIntoTarget(comp.root, overrideTargetSurf.fbo, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity, false);
      signal?.throwIfAborted();
      return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
    }
    const seg = policy?.writeBackL1 === true ? segmentAt(frame) : null;
    if (seg !== null) {
      if (!cacheWriteFbo) cacheWriteFbo = gl.createFramebuffer();
      const cacheTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, cacheTex);
      setTexParams(gl.TEXTURE_2D, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, pixelW, pixelH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, cacheWriteFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cacheTex, 0);
      let stored = false;
      let l2Meta = null;
      let l2BlobPromise = null;
      try {
        clearTarget(cacheWriteFbo, pixelW, pixelH, bgRgba);
        await renderIntoTarget(comp.root, cacheWriteFbo, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity, false);
        signal?.throwIfAborted();
        gl.bindFramebuffer(gl.FRAMEBUFFER, cacheWriteFbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
        if (presentToScreen) {
          if (canvas.width !== pixelW) canvas.width = pixelW;
          if (canvas.height !== pixelH) canvas.height = pixelH;
          clearTarget(null, pixelW, pixelH, [0, 0, 0, 0]);
          drawQuad(null, canvasRegion, pixelW, pixelH, cacheTex, canvasRegion, mat4Identity(), 1, null, true);
        }
        if (!currentFrameProvisional) {
          const reqTime = rationalFrameTime(frame);
          const bucketKey = seg.signature + '|' + (policy?.renditionKey ?? '') + '|' + (alpha ?? 'opaque');
          insertFrameCacheEntry(bucketKey, seg, reqTime, rootDensity, cacheTex, pixelW, pixelH);
          stored = true;
          if (policy?.writeBackL2 === true) {
            l2Meta = {
              bucketKey,
              isStatic: seg.static,
              timeNum: seg.static ? 'static' : reqTime.num,
              timeDen: seg.static ? '1' : reqTime.den,
              timeSec: seg.static ? 0 : reqTime.sec,
              density: rootDensity,
              width: pixelW,
              height: pixelH,
            };
            l2BlobPromise = encodeCachedBlob(cacheTex, pixelW, pixelH, presentToScreen);
          }
        }
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, cacheWriteFbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!stored) gl.deleteTexture(cacheTex);
      }
      gl.flush();
      return { hit: 'miss', provisional: currentFrameProvisional, cached: stored, l2Meta, l2BlobPromise };
    }
    const rootSurf = acquireSurface(pixelW, pixelH, canvasRegion);
    try {
      clearTarget(rootSurf.fbo, pixelW, pixelH, bgRgba);
      await renderIntoTarget(comp.root, rootSurf.fbo, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity, false);
      signal?.throwIfAborted();
      if (presentToScreen) {
        if (canvas.width !== pixelW) canvas.width = pixelW;
        if (canvas.height !== pixelH) canvas.height = pixelH;
        clearTarget(null, pixelW, pixelH, [0, 0, 0, 0]);
        drawQuad(null, canvasRegion, pixelW, pixelH, rootSurf.tex, canvasRegion, mat4Identity(), 1, null, true);
      }
    } finally {
      releaseSurface(rootSurf);
    }
    gl.flush();
    return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
  }

  function invalidateLeaf(nodeId) {
    for (const [key, entry] of [...leafTextureLru]) {
      if (entry.nodeId === nodeId) {
        gl.deleteTexture(entry.tex);
        leafTextureBytes -= entry.bytes;
        leafTextureLru.delete(key);
      }
    }
    const canvasEntry = canvasTextures.get(nodeId);
    if (canvasEntry) { gl.deleteTexture(canvasEntry.tex); canvasTextures.delete(nodeId); }
    const img = imageTextures.get(nodeId);
    if (img) { gl.deleteTexture(img.tex); imageTextures.delete(nodeId); }
    evaluatorCache.delete(nodeId);
  }

  function invalidateAllLeaves() {
    for (const entry of leafTextureLru.values()) gl.deleteTexture(entry.tex);
    leafTextureLru.clear();
    leafTextureBytes = 0;
    for (const entry of canvasTextures.values()) gl.deleteTexture(entry.tex);
    canvasTextures.clear();
  }

  function clearTables() {
    for (const tex of lutTexCache.values()) gl.deleteTexture(tex);
    lutTexCache.clear();
    bindCorrection.clear();
  }

  function pruneLive(liveNodeIds, liveSourceIds) {
    for (const [key, entry] of [...leafTextureLru]) {
      if (!liveNodeIds.has(entry.nodeId)) {
        gl.deleteTexture(entry.tex);
        leafTextureBytes -= entry.bytes;
        leafTextureLru.delete(key);
      }
    }
    for (const [id, entry] of canvasTextures) if (!liveNodeIds.has(id)) { gl.deleteTexture(entry.tex); canvasTextures.delete(id); }
    for (const [id, entry] of imageTextures) if (!liveNodeIds.has(id)) { gl.deleteTexture(entry.tex); imageTextures.delete(id); }
    for (const [id, tex] of videoTextures) if (!liveSourceIds.has(id)) { gl.deleteTexture(tex); videoTextures.delete(id); }
    for (const id of evaluatorCache.keys()) if (!liveNodeIds.has(id)) evaluatorCache.delete(id);
  }

  let rawReadbackBuffer = null;

  async function renderFrameRgba(frame, signal, transparent) {
    const comp = state.document.compositor;
    if (!comp || !comp.root) throw new Error('Picture compositor document is missing.');
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
    const pixelW = Math.max(1, Math.round(canvasW));
    const pixelH = Math.max(1, Math.round(canvasH));
    const bgRgba = transparent ? [0, 0, 0, 0] : parseCssColor(state.canvas.background);
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    const rootSurf = acquireSurface(pixelW, pixelH, canvasRegion);
    try {
      await renderFrame(frame, signal, 1, null, false, rootSurf, bgRgba);
      const byteLength = pixelW * pixelH * 4;
      if (!rawReadbackBuffer || rawReadbackBuffer.byteLength !== byteLength) {
        rawReadbackBuffer = new Uint8Array(byteLength);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, rootSurf.fbo);
      gl.readPixels(0, 0, pixelW, pixelH, gl.RGBA, gl.UNSIGNED_BYTE, rawReadbackBuffer);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (transparent) {
        for (let i = 0; i < byteLength; i += 4) {
          const a = rawReadbackBuffer[i + 3];
          if (a > 0 && a < 255) {
            const inv = 255 / a;
            rawReadbackBuffer[i] = Math.min(255, Math.round(rawReadbackBuffer[i] * inv));
            rawReadbackBuffer[i + 1] = Math.min(255, Math.round(rawReadbackBuffer[i + 1] * inv));
            rawReadbackBuffer[i + 2] = Math.min(255, Math.round(rawReadbackBuffer[i + 2] * inv));
          }
        }
      }
      return { pixels: rawReadbackBuffer, width: pixelW, height: pixelH };
    } finally {
      releaseSurface(rootSurf);
    }
  }

  return {
    renderFrame, renderFrameRgba, getGpuInfo, staticSignatureAt,
    tryPresentCached, hasExactCached, getCacheKeyMeta, hydrateCachedFrame, getCacheCoverage, clearFrameCache,
    invalidateLeaf, invalidateAllLeaves, clearTables, pruneLive, clearFboPool,
  };
}
`;
