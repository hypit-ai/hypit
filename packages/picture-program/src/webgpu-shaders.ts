import { VIDEO_CST_WGSL_HELPERS } from "@hypit/media";
import { PICTURE_GAUSSIAN_BLUR } from "./gpu-compositor.js";
import { rgbCorrectionWgsl } from "./rgb-correction-wgsl.js";

export const wgslFullscreenVertex = `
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

const wgslBlitCommon = `
struct BlitUniforms {
  mvp: mat4x4<f32>,
  quadRect: vec4<f32>,
  uvRect: vec4<f32>,
  clipRect: vec4<f32>,
  params: vec4<f32>,
  clipExtra: vec4<f32>,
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
  let pad = u.clipExtra.yz;
  let ext = (c * 2.0 - vec2<f32>(1.0)) * pad;
  let pos = u.quadRect.xy + c * u.quadRect.zw + ext;
  let cNorm = (pos - u.quadRect.xy) / max(u.quadRect.zw, vec2<f32>(1e-6));
  var rc = cNorm;
  let rot = i32(round(u.params.y));
  if (rot == 1) { rc = vec2<f32>(cNorm.y, 1.0 - cNorm.x); }
  else if (rot == 2) { rc = vec2<f32>(1.0 - cNorm.x, 1.0 - cNorm.y); }
  else if (rot == 3) { rc = vec2<f32>(1.0 - cNorm.y, cNorm.x); }
  let clip = u.mvp * vec4<f32>(pos, 0.0, 1.0);
  var out: BlitOut;
  // Keep clip z strictly inside WebGPU [0, w] so perspective transforms never clip on z without a depth buffer.
  out.pos = vec4<f32>(clip.x, clip.y, clip.w * 0.5, clip.w);
  out.uv = mix(u.uvRect.xy, u.uvRect.zw, rc);
  out.localPos = pos;
  return out;
}

fn evalRectMask(localPos: vec2<f32>, rMin: vec2<f32>, rMax: vec2<f32>, fw: vec2<f32>) -> f32 {
  if (rMin.x >= rMax.x || rMin.y >= rMax.y) { return 0.0; }
  let dist = min(localPos - rMin, rMax - localPos);
  let halfPx = max(fw * 0.5, vec2<f32>(1e-4));
  let cov = smoothstep(-halfPx, halfPx, dist);
  return cov.x * cov.y;
}

fn evalBlitMask(localPos: vec2<f32>, pxWidth: f32, fw: vec2<f32>) -> f32 {
  let hasClip = u.params.z > 0.5;
  let edgeAa = u.clipExtra.w > 0.5;
  let quadMin = u.quadRect.xy;
  let quadMax = u.quadRect.xy + u.quadRect.zw;
  if (hasClip && u.clipExtra.x > 0.0) {
    let halfSize = (u.clipRect.zw - u.clipRect.xy) * 0.5;
    let center = u.clipRect.xy + halfSize;
    let r = clamp(u.clipExtra.x, 0.0, min(halfSize.x, halfSize.y));
    let q = abs(localPos - center) - (halfSize - vec2<f32>(r));
    let d = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - r;
    let halfPx = max(pxWidth * 0.5, 1e-4);
    let clipCov = 1.0 - smoothstep(-halfPx, halfPx, d);
    if (edgeAa) {
      return min(clipCov, evalRectMask(localPos, quadMin, quadMax, fw));
    }
    return clipCov;
  }
  if (edgeAa) {
    let rMin = select(quadMin, max(quadMin, u.clipRect.xy), hasClip);
    let rMax = select(quadMax, min(quadMax, u.clipRect.zw), hasClip);
    return evalRectMask(localPos, rMin, rMax, fw);
  }
  if (hasClip) {
    if (localPos.x < u.clipRect.x || localPos.y < u.clipRect.y
      || localPos.x > u.clipRect.z || localPos.y > u.clipRect.w) {
      return 0.0;
    }
  }
  return 1.0;
}
`;

export const wgslBlit2dSource = `${wgslBlitCommon}
@group(0) @binding(2) var tex: texture_2d<f32>;

@fragment fn fs_blit(in: BlitOut) -> @location(0) vec4<f32> {
  let dx = dpdx(in.localPos);
  let dy = dpdy(in.localPos);
  let fw = vec2<f32>(length(vec2<f32>(dx.x, dy.x)), length(vec2<f32>(dx.y, dy.y)));
  let pxWidth = max(length(dx), length(dy));
  let uvMin = min(u.uvRect.xy, u.uvRect.zw);
  let uvMax = max(u.uvRect.xy, u.uvRect.zw);
  // Sample in uniform control flow so hardware mipmap + anisotropic derivatives remain valid.
  let px = textureSample(tex, samp, clamp(in.uv, uvMin, uvMax));
  let mask = evalBlitMask(in.localPos, pxWidth, fw);
  if (mask <= 0.0) { discard; }
  return px * (u.params.x * mask);
}
`;

export const wgslMipDownsampleSource = `${wgslFullscreenVertex}
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var srcTex: texture_2d<f32>;

@fragment fn fs_mip_downsample(in: FullOut) -> @location(0) vec4<f32> {
  return textureSampleLevel(srcTex, samp, in.uv, 0.0);
}
`;

export const wgslPoly3dSource = `
struct Poly3dUniforms {
  viewProj: mat4x4<f32>,
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Poly3dUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var tex: texture_2d<f32>;

struct Poly3dIn {
  @location(0) pos: vec3<f32>,
  @location(1) uv: vec2<f32>,
};

struct Poly3dOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex fn vs_poly3d(in: Poly3dIn) -> Poly3dOut {
  let clip = u.viewProj * vec4<f32>(in.pos, 1.0);
  var out: Poly3dOut;
  // View-space near/far clipping guarantees clip.w >= near > 0; hardware divides pos.xy and interpolates uv perspective-correctly.
  out.pos = vec4<f32>(clip.x, clip.y, clip.w * 0.5, clip.w);
  out.uv = in.uv;
  return out;
}

@fragment fn fs_poly3d(in: Poly3dOut) -> @location(0) vec4<f32> {
  let dx = dpdx(in.uv);
  let dy = dpdy(in.uv);
  // Sample in uniform control flow so hardware mipmaps + anisotropic filtering stay active.
  let px = textureSample(tex, samp, clamp(in.uv, vec2<f32>(0.0), vec2<f32>(1.0)));
  var edgeCov = 1.0;
  if (u.params.y > 0.5) {
    // Analytical 1px edge AA only on the original outer [0, 1]^2 card border; interior BSP split lines stay hard and seam-free.
    let fw = vec2<f32>(length(vec2<f32>(dx.x, dy.x)), length(vec2<f32>(dx.y, dy.y)));
    let dist = min(in.uv, vec2<f32>(1.0) - in.uv);
    let halfPx = max(fw * 0.5, vec2<f32>(1e-5));
    let cov = smoothstep(-halfPx, halfPx, dist);
    edgeCov = cov.x * cov.y;
  }
  if (edgeCov <= 0.0) { discard; }
  return px * (u.params.x * edgeCov);
}
`;

export const wgslBlitExternalSource = `${wgslBlitCommon}
@group(0) @binding(2) var tex: texture_external;

fn srgbToLinearExt(c: vec3<f32>) -> vec3<f32> {
  return select(pow((c + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), c / 12.92, c <= vec3<f32>(0.04045));
}

@fragment fn fs_blit(in: BlitOut) -> @location(0) vec4<f32> {
  let dx = dpdx(in.localPos);
  let dy = dpdy(in.localPos);
  let fw = vec2<f32>(length(vec2<f32>(dx.x, dy.x)), length(vec2<f32>(dx.y, dy.y)));
  let pxWidth = max(length(dx), length(dy));
  let mask = evalBlitMask(in.localPos, pxWidth, fw);
  if (mask <= 0.0) { discard; }
  let uvMin = min(u.uvRect.xy, u.uvRect.zw);
  let uvMax = max(u.uvRect.xy, u.uvRect.zw);
  var px = textureSampleBaseClampToEdge(tex, samp, clamp(in.uv, uvMin, uvMax));
  if (u.params.w > 0.5) {
    let lin = srgbToLinearExt(clamp(px.rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
    px = vec4<f32>(pow(max(lin, vec3<f32>(0.0)), vec3<f32>(1.0 / 1.9609375)), px.a);
  }
  return px * (u.params.x * mask);
}
`;

const wgslVideoNormCommon = `${wgslFullscreenVertex}
struct VideoNormUniforms {
  colMat0: vec4<f32>,
  colMat1: vec4<f32>,
  colMat2: vec4<f32>,
  colOffset: vec4<f32>,
  cstMat0: vec4<f32>,
  cstMat1: vec4<f32>,
  cstMat2: vec4<f32>,
  flags: vec4<f32>,
  extra: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: VideoNormUniforms;
@group(0) @binding(1) var samp: sampler;
${VIDEO_CST_WGSL_HELPERS}

fn srgbToLinearNorm(c: vec3<f32>) -> vec3<f32> {
  return select(pow((c + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), c / 12.92, c <= vec3<f32>(0.04045));
}

fn rotateNormUv(v_uv: vec2<f32>, rotDeg: i32) -> vec2<f32> {
  if (rotDeg == 90) { return vec2<f32>(v_uv.y, 1.0 - v_uv.x); }
  if (rotDeg == 180) { return vec2<f32>(1.0 - v_uv.x, 1.0 - v_uv.y); }
  if (rotDeg == 270) { return vec2<f32>(1.0 - v_uv.y, v_uv.x); }
  return v_uv;
}

fn undoBt709AppleRgb(rgb: vec3<f32>) -> vec3<f32> {
  let lin = srgbToLinearNorm(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
  return pow(max(lin, vec3<f32>(0.0)), vec3<f32>(1.0 / 1.9609375));
}

fn finishVideoNorm(pxIn: vec4<f32>, alreadyPremulPacked: bool, alreadyStraightPacked: bool) -> vec4<f32> {
  var px = pxIn;
  if (!alreadyPremulPacked && !alreadyStraightPacked && u.extra.x > 0.5) {
    px = vec4<f32>(undoBt709AppleRgb(px.rgb), px.a);
  }
  let colMat = mat3x3<f32>(u.colMat0.xyz, u.colMat1.xyz, u.colMat2.xyz);
  let cstMat = mat3x3<f32>(u.cstMat0.xyz, u.cstMat1.xyz, u.cstMat2.xyz);
  let useColorRemap = u.colOffset.w > 0.5;
  let useCst = u.flags.y > 0.5;
  let cstTransfer = i32(round(u.flags.z));
  let forceOpaque = u.flags.w > 0.5;
  let outputLinear = u.extra.y > 0.5;
  if (forceOpaque) {
    var rgb = px.rgb;
    if (useColorRemap) {
      rgb = clamp(colMat * rgb + u.colOffset.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
    }
    if (useCst) {
      rgb = cstApply(rgb, cstTransfer, cstMat);
    }
    if (outputLinear) {
      rgb = srgbToLinearNorm(max(rgb, vec3<f32>(0.0)));
    }
    return vec4<f32>(rgb, 1.0);
  }
  let a = clamp(px.a, 0.0, 1.0);
  if (alreadyPremulPacked && !useColorRemap && !useCst && !outputLinear) {
    return vec4<f32>(clamp(px.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), a);
  }
  var straight: vec3<f32>;
  if (alreadyStraightPacked) {
    straight = clamp(px.rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  } else {
    straight = select(vec3<f32>(0.0), clamp(px.rgb / max(a, 1e-6), vec3<f32>(0.0), vec3<f32>(1.0)), a > 1e-6);
  }
  if (useColorRemap) {
    straight = clamp(colMat * straight + u.colOffset.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  if (useCst) {
    straight = cstApply(straight, cstTransfer, cstMat);
  }
  if (outputLinear) {
    straight = srgbToLinearNorm(max(straight, vec3<f32>(0.0)));
  }
  return vec4<f32>(straight * a, a);
}
`;

export const wgslVideoNorm2dSource = `${wgslVideoNormCommon}
@group(0) @binding(2) var u_tex: texture_2d<f32>;

@fragment fn fs_video_norm(in: FullOut) -> @location(0) vec4<f32> {
  let uv = rotateNormUv(in.uv, i32(round(u.flags.x)));
  let packedMode = i32(round(u.extra.z));
  if (packedMode > 0) {
    let inset = u.extra.w;
    let uvTop = vec2<f32>(uv.x, clamp(uv.y * 0.5, inset, 0.5 - inset));
    let uvBot = vec2<f32>(uv.x, clamp(0.5 + uv.y * 0.5, 0.5 + inset, 1.0 - inset));
    var rgb = textureSampleLevel(u_tex, samp, uvTop, 0.0).rgb;
    var aPx = textureSampleLevel(u_tex, samp, uvBot, 0.0).rgb;
    if (u.extra.x > 0.5) {
      rgb = undoBt709AppleRgb(rgb);
      aPx = undoBt709AppleRgb(aPx);
    }
    return finishVideoNorm(vec4<f32>(rgb, aPx.g), packedMode == 2, packedMode == 1);
  }
  let px = textureSampleLevel(u_tex, samp, uv, 0.0);
  return finishVideoNorm(px, false, false);
}
`;

export const wgslVideoNormExternalSource = `${wgslVideoNormCommon}
@group(0) @binding(2) var u_tex: texture_external;

@fragment fn fs_video_norm(in: FullOut) -> @location(0) vec4<f32> {
  let uv = rotateNormUv(in.uv, i32(round(u.flags.x)));
  let packedMode = i32(round(u.extra.z));
  if (packedMode > 0) {
    let inset = u.extra.w;
    let uvTop = vec2<f32>(uv.x, clamp(uv.y * 0.5, inset, 0.5 - inset));
    let uvBot = vec2<f32>(uv.x, clamp(0.5 + uv.y * 0.5, 0.5 + inset, 1.0 - inset));
    var rgb = textureSampleBaseClampToEdge(u_tex, samp, uvTop).rgb;
    var aPx = textureSampleBaseClampToEdge(u_tex, samp, uvBot).rgb;
    if (u.extra.x > 0.5) {
      rgb = undoBt709AppleRgb(rgb);
      aPx = undoBt709AppleRgb(aPx);
    }
    return finishVideoNorm(vec4<f32>(rgb, aPx.g), packedMode == 2, packedMode == 1);
  }
  let px = textureSampleBaseClampToEdge(u_tex, samp, uv);
  return finishVideoNorm(px, false, false);
}
`;

export const wgslRgbaPackSource = `${wgslFullscreenVertex}
struct PackUniforms {
  bgRgba: vec4<f32>,
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: PackUniforms;
@group(0) @binding(1) var u_tex: texture_2d<f32>;

fn linearToSrgbPack(c: vec3<f32>) -> vec3<f32> {
  let p = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

@fragment fn fs_pack(in: FullOut) -> @location(0) vec4<f32> {
  let alphaMode = i32(round(u.params.x));
  let encodeSrgb = u.params.y > 0.5;
  let p = vec2<i32>(in.pos.xy);
  let fg = textureLoad(u_tex, p, 0);
  let comp = fg + u.bgRgba * (1.0 - fg.a);
  if (alphaMode <= 0) {
    var rgb = clamp(comp.rgb, vec3<f32>(0.0), vec3<f32>(1.0));
    if (encodeSrgb) { rgb = linearToSrgbPack(rgb); }
    return vec4<f32>(rgb, 1.0);
  }
  let a = clamp(comp.a, 0.0, 1.0);
  var straight = select(vec3<f32>(0.0), clamp(comp.rgb / max(a, 1e-6), vec3<f32>(0.0), vec3<f32>(1.0)), a > 1e-6);
  if (encodeSrgb) { straight = linearToSrgbPack(straight); }
  if (alphaMode == 2) {
    return vec4<f32>(straight * a, a);
  }
  return vec4<f32>(straight, a);
}
`;

export const wgslNv12YPackSource = `${wgslFullscreenVertex}
struct PackUniforms {
  bgRgba: vec4<f32>,
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: PackUniforms;
@group(0) @binding(1) var u_tex: texture_2d<f32>;

fn linearToSrgbPack(c: vec3<f32>) -> vec3<f32> {
  let p = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

@fragment fn fs_nv12_y(in: FullOut) -> @location(0) vec4<f32> {
  let encodeSrgb = u.params.y > 0.5;
  let p = vec2<i32>(in.pos.xy);
  let fg = textureLoad(u_tex, p, 0);
  var rgb = clamp((fg + u.bgRgba * (1.0 - fg.a)).rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  if (encodeSrgb) { rgb = linearToSrgbPack(rgb); }
  // ITU-R BT.709 limited-range (16..235) luma
  let y = (16.0 + 219.0 * (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b)) / 255.0;
  return vec4<f32>(y, 0.0, 0.0, 1.0);
}
`;

export const wgslNv12UvPackSource = `${wgslFullscreenVertex}
struct PackUniforms {
  bgRgba: vec4<f32>,
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: PackUniforms;
@group(0) @binding(1) var u_tex: texture_2d<f32>;

fn linearToSrgbPack(c: vec3<f32>) -> vec3<f32> {
  let p = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

fn evalMattedRgb(p: vec2<i32>, encodeSrgb: bool) -> vec3<f32> {
  let fg = textureLoad(u_tex, p, 0);
  var rgb = clamp((fg + u.bgRgba * (1.0 - fg.a)).rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  if (encodeSrgb) { rgb = linearToSrgbPack(rgb); }
  return rgb;
}

@fragment fn fs_nv12_uv(in: FullOut) -> @location(0) vec4<f32> {
  let encodeSrgb = u.params.y > 0.5;
  let maxCoord = vec2<i32>(textureDimensions(u_tex, 0)) - vec2<i32>(1);
  let base = vec2<i32>(in.pos.xy) * 2;
  let rgb = (
    evalMattedRgb(min(base, maxCoord), encodeSrgb)
    + evalMattedRgb(min(base + vec2<i32>(1, 0), maxCoord), encodeSrgb)
    + evalMattedRgb(min(base + vec2<i32>(0, 1), maxCoord), encodeSrgb)
    + evalMattedRgb(min(base + vec2<i32>(1, 1), maxCoord), encodeSrgb)
  ) * 0.25;
  // ITU-R BT.709 limited-range (16..240) chroma
  let cb = (128.0 + 224.0 * (-0.114572106 * rgb.r - 0.385427894 * rgb.g + 0.5 * rgb.b)) / 255.0;
  let cr = (128.0 + 224.0 * ( 0.5 * rgb.r - 0.454152908 * rgb.g - 0.045847092 * rgb.b)) / 255.0;
  return vec4<f32>(cb, cr, 0.0, 1.0);
}
`;

export const wgslColorSpaceConvertSource = `${wgslFullscreenVertex}
struct CsConvertUniforms {
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: CsConvertUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_src: texture_2d<f32>;

fn srgbToLinearCs(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(pow((p + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), p / 12.92, p <= vec3<f32>(0.04045));
}

fn linearToSrgbCs(c: vec3<f32>) -> vec3<f32> {
  let p = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

@fragment fn fs_cs_convert(in: FullOut) -> @location(0) vec4<f32> {
  let px = textureSampleLevel(u_src, samp, in.uv, 0.0);
  let a = clamp(px.a, 0.0, 1.0);
  if (a <= 1e-6) { return vec4<f32>(0.0); }
  let straight = px.rgb / a;
  var outRgb: vec3<f32>;
  if (u.params.x < 0.5) {
    outRgb = srgbToLinearCs(straight);
  } else {
    outRgb = linearToSrgbCs(straight);
  }
  return vec4<f32>(outRgb * a, a);
}
`;

export const wgslBlendSource = `${wgslFullscreenVertex}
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
  let d = select(sqrt(max(b, vec3<f32>(0.0))), ((16.0 * b - vec3<f32>(12.0)) * b + vec3<f32>(4.0)) * b, b <= vec3<f32>(0.25));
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
  let sa = clamp(src.a, 0.0, 1.0);
  let da = clamp(dst.a, 0.0, 1.0);
  let mode = i32(round(u.params.x));
  let unclamped = u.params.z > 0.5;

  if (mode == 14) {
    let r = src * da + dst * (1.0 - sa);
    return vec4<f32>(select(clamp(r.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(r.rgb, vec3<f32>(0.0)), unclamped), clamp(r.a, 0.0, 1.0));
  }
  if (mode == 15) {
    let r = dst * sa;
    return vec4<f32>(select(clamp(r.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(r.rgb, vec3<f32>(0.0)), unclamped), clamp(r.a, 0.0, 1.0));
  }
  if (mode == 16) {
    let r = dst * (1.0 - sa);
    return vec4<f32>(select(clamp(r.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(r.rgb, vec3<f32>(0.0)), unclamped), clamp(r.a, 0.0, 1.0));
  }
  if (mode == 17) {
    let m = clamp(dot(src.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    let r = dst * m;
    return vec4<f32>(select(clamp(r.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(r.rgb, vec3<f32>(0.0)), unclamped), clamp(r.a, 0.0, 1.0));
  }
  if (mode == 18) {
    let m = clamp(dot(src.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    let r = dst * (1.0 - m);
    return vec4<f32>(select(clamp(r.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(r.rgb, vec3<f32>(0.0)), unclamped), clamp(r.a, 0.0, 1.0));
  }

  if (sa <= 0.0) { return dst; }
  if (mode == 6) {
    let added = dst.rgb + src.rgb;
    return vec4<f32>(select(clamp(added, vec3<f32>(0.0), vec3<f32>(1.0)), max(added, vec3<f32>(0.0)), unclamped), clamp(da + sa - da * sa, 0.0, 1.0));
  }
  let rawS = src.rgb / max(sa, 1e-6);
  let rawD = select(vec3<f32>(0.0), dst.rgb / max(da, 1e-6), da > 0.0);
  let sRgb = select(clamp(rawS, vec3<f32>(0.0), vec3<f32>(1.0)), max(rawS, vec3<f32>(0.0)), unclamped && (mode == 1 || mode == 4 || mode == 5 || mode == 7));
  let dRgb = select(clamp(rawD, vec3<f32>(0.0), vec3<f32>(1.0)), max(rawD, vec3<f32>(0.0)), unclamped && (mode == 1 || mode == 4 || mode == 5 || mode == 7));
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
  return vec4<f32>(select(clamp(outRgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(outRgb, vec3<f32>(0.0)), unclamped), clamp(outA, 0.0, 1.0));
}
`;

export const wgslAlphaMixSource = `${wgslFullscreenVertex}
struct MatteUniforms {
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: MatteUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_content: texture_2d<f32>;
@group(0) @binding(3) var u_effect: texture_2d<f32>;
@group(0) @binding(4) var u_matte: texture_2d<f32>;

@fragment fn fs_alpha_mix(in: FullOut) -> @location(0) vec4<f32> {
  let effect = textureSampleLevel(u_effect, samp, in.uv, 0.0);
  let matte = textureSampleLevel(u_matte, samp, in.uv, 0.0);
  var m = matte.a;
  if (u.params.x > 0.5) {
    let rgb = select(vec3<f32>(0.0), matte.rgb / max(matte.a, 1e-6), matte.a > 1e-6);
    m = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722)) * matte.a;
  }
  m = clamp(m * u.params.z, 0.0, 1.0);
  if (u.params.y > 0.5) { m = 1.0 - m; }
  if (u.params.w > 0.5) {
    let content = textureSampleLevel(u_content, samp, in.uv, 0.0);
    return mix(content, effect, m);
  }
  return effect * m;
}
`;

export const wgslGaussianBlurSource = `${wgslFullscreenVertex}
struct BlurUniforms {
  dirAndSize: vec4<f32>,
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: BlurUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_src: texture_2d<f32>;

fn sampleScalarChannel(uv: vec2<f32>, isLuma: bool) -> f32 {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { return 0.0; }
  let px = textureSampleLevel(u_src, samp, uv, 0.0);
  if (isLuma) {
    let rgb = select(vec3<f32>(0.0), px.rgb / max(px.a, 1e-6), px.a > 1e-6);
    return dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722)) * px.a;
  }
  return px.a;
}

@fragment fn fs_blur(in: FullOut) -> @location(0) vec4<f32> {
  let radius = u.params.x;
  let density = u.params.y;
  let opacity = u.params.z;
  let mode = i32(round(u.params.w));
  let isLuma = mode == 2;

  if (radius <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
    if (mode == 0) {
      return textureSampleLevel(u_src, samp, in.uv, 0.0);
    }
    let a = clamp(sampleScalarChannel(in.uv, isLuma) * opacity, 0.0, 1.0);
    if (mode == 3) {
      return vec4<f32>(0.0, 0.0, 0.0, a);
    }
    return vec4<f32>(a, a, a, a);
  }

  let sigma = max(radius * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio}, ${PICTURE_GAUSSIAN_BLUR.minSigma});
  let maxRadius = sigma * ${PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier}.0;
  let taps = clamp(i32(ceil(maxRadius * max(density, ${PICTURE_GAUSSIAN_BLUR.minDensity}))), 1, ${PICTURE_GAUSSIAN_BLUR.maxTaps});
  let stepPx = maxRadius / f32(taps);
  let invSigma2 = 1.0 / (sigma * sigma);
  let axisScale = u.dirAndSize.xy / max(u.dirAndSize.zw, vec2<f32>(1.0));

  if (mode == 0) {
    // Bilinear tap-paired Gaussian blur with zero exp() inside loop.
    var g: f32 = 1.0;
    var gStep: f32 = exp(-0.5 * stepPx * stepPx * invSigma2);
    let gStep2 = gStep * gStep;
    var acc = textureSampleLevel(u_src, samp, in.uv, 0.0);
    var wSum: f32 = 1.0;
    for (var i: i32 = 1; i <= ${PICTURE_GAUSSIAN_BLUR.maxTaps}; i = i + 2) {
      if (i > taps) { break; }
      g = g * gStep;
      gStep = gStep * gStep2;
      let w1 = g;
      let d1 = stepPx * f32(i);
      if (i + 1 <= taps) {
        g = g * gStep;
        gStep = gStep * gStep2;
        let w2 = g;
        let d2 = stepPx * f32(i + 1);
        let wPair = w1 + w2;
        let off = axisScale * ((d1 * w1 + d2 * w2) / max(wPair, 1e-6));
        let s1 = textureSampleLevel(u_src, samp, clamp(in.uv + off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
        let s2 = textureSampleLevel(u_src, samp, clamp(in.uv - off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
        acc = acc + (s1 + s2) * wPair;
        wSum = wSum + 2.0 * wPair;
      } else {
        let off = axisScale * d1;
        let s1 = textureSampleLevel(u_src, samp, clamp(in.uv + off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
        let s2 = textureSampleLevel(u_src, samp, clamp(in.uv - off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
        acc = acc + (s1 + s2) * w1;
        wSum = wSum + 2.0 * w1;
      }
    }
    return acc / wSum;
  }

  var accA = sampleScalarChannel(in.uv, isLuma);
  var wSumA: f32 = 1.0;
  for (var i: i32 = 1; i <= ${PICTURE_GAUSSIAN_BLUR.maxTaps}; i = i + 1) {
    if (i > taps) { break; }
    let d = stepPx * f32(i);
    let w = exp(-0.5 * (d * d) * invSigma2);
    let off = axisScale * d;
    let a1 = sampleScalarChannel(in.uv + off, isLuma);
    let a2 = sampleScalarChannel(in.uv - off, isLuma);
    accA = accA + (a1 + a2) * w;
    wSumA = wSumA + 2.0 * w;
  }
  let a = clamp((accA / wSumA) * opacity, 0.0, 1.0);
  if (mode == 3) {
    return vec4<f32>(0.0, 0.0, 0.0, a);
  }
  return vec4<f32>(a, a, a, a);
}
`;

export const wgslBorderSource = `${wgslFullscreenVertex}
struct BorderUniforms {
  region: vec4<f32>,
  reference: vec4<f32>,
  colorAndWidth: vec4<f32>,
  resolution: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: BorderUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_signal: texture_2d<f32>;

@fragment fn fs_border(in: FullOut) -> @location(0) vec4<f32> {
  let base = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  let width = u.colorAndWidth.w;
  if (width <= 0.0) { return base; }
  let pos = u.region.xy + in.uv * u.region.zw;
  let rel = pos - u.reference.xy;
  let inRef = step(0.0, rel.x) * step(0.0, rel.y) * step(rel.x, u.reference.z) * step(rel.y, u.reference.w);
  let edgeDist = min(min(rel.x, u.reference.z - rel.x), min(rel.y, u.reference.w - rel.y));
  let px = max(u.region.z / max(u.resolution.x, 1.0), u.region.w / max(u.resolution.y, 1.0));
  let borderAlpha = inRef * (1.0 - smoothstep(width - 0.5 * px, width + 0.5 * px, edgeDist));
  let border = vec4<f32>(u.colorAndWidth.xyz * borderAlpha, borderAlpha);
  return border + base * (1.0 - borderAlpha);
}
`;

export const wgslShadowCompositeSource = `${wgslFullscreenVertex}
struct ShadowCompUniforms {
  region: vec4<f32>,
  colorAndOpacity: vec4<f32>,
  offset: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: ShadowCompUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_signal: texture_2d<f32>;
@group(0) @binding(3) var u_blurY: texture_2d<f32>;

@fragment fn fs_shadow_comp(in: FullOut) -> @location(0) vec4<f32> {
  let src = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  let uv = in.uv - u.offset.xy / max(u.region.zw, vec2<f32>(1.0));
  var sa: f32 = 0.0;
  if (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
    sa = textureSampleLevel(u_blurY, samp, uv, 0.0).a * u.colorAndOpacity.w;
  }
  let shadow = vec4<f32>(u.colorAndOpacity.xyz * sa, sa);
  return src + shadow * (1.0 - src.a);
}
`;

export const wgslDissolveSource = `${wgslFullscreenVertex}
struct DissolveUniforms {
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: DissolveUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var u_outgoing: texture_2d<f32>;
@group(0) @binding(3) var u_incoming: texture_2d<f32>;

@fragment fn fs_dissolve(in: FullOut) -> @location(0) vec4<f32> {
  let outPx = textureSampleLevel(u_outgoing, samp, in.uv, 0.0);
  let inPx = textureSampleLevel(u_incoming, samp, in.uv, 0.0);
  let p = clamp(u.params.x, 0.0, 1.0);
  return outPx * (1.0 - p) + inPx * p;
}
`;

export const wgslRgbTransferSource = `${wgslFullscreenVertex}
struct RgbTransferUniforms {
  minimum: vec3<f32>,
  amount: f32,
  maximum: vec3<f32>,
  useLinear: i32,
  gains: vec3<f32>,
  contrast: f32,
  pivot: f32,
  saturation: f32,
  useInlineDetail: i32,
  vibrance: f32,
  vignetteAmount: f32,
  vignetteTarget: f32,
  grainAmount: f32,
  grainScale: f32,
  detailRegion: vec4<f32>,
  detailReference: vec4<f32>,
  useCorrection: i32,
  useChannelCurves: i32,
  useSelective: i32,
  useSaturationAxis: i32,
  colorRangeCount: i32,
  grainSeed: u32,
  hdrInput: u32,
  hdrOutput: u32,
  highlightRolloff: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
};
@group(0) @binding(0) var<uniform> u: RgbTransferUniforms;
@group(0) @binding(1) var lutSamp: sampler;
@group(0) @binding(2) var picture: texture_2d<f32>;
@group(0) @binding(3) var lut: texture_3d<f32>;
@group(0) @binding(4) var correctionRows: texture_2d<f32>;
@group(0) @binding(5) var saturationBoundary: texture_2d<f32>;
@group(0) @binding(6) var colorRanges: texture_2d<f32>;

${rgbCorrectionWgsl}

fn sampleLut(rgb: vec3<f32>) -> vec3<f32> {
  let size = vec3<f32>(textureDimensions(lut));
  let p = clamp((rgb - u.minimum) / (u.maximum - u.minimum), vec3<f32>(0.0), vec3<f32>(1.0));
  let uvw = (p * (size - vec3<f32>(1.0)) + vec3<f32>(0.5)) / size;
  return textureSampleLevel(lut, lutSamp, uvw, 0.0).rgb;
}

fn hashGrainInline(x: u32, seed: u32) -> f32 {
  var h = (x * 0x1f123bb5u) ^ seed;
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  h = h ^ (h >> 16u);
  return (f32(h) / 4294967295.0) * 2.0 - 1.0;
}

fn srgbToLinearTr(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(pow((p + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), p / 12.92, p <= vec3<f32>(0.04045));
}

fn linearToSrgbTr(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

fn transferLinear(rgbIn: vec3<f32>, inIsLinear: bool, outIsLinear: bool, allowHdrOut: bool) -> vec3<f32> {
  let posIn = max(rgbIn, vec3<f32>(0.0));
  var rgb = select(srgbToLinearTr(posIn), posIn, inIsLinear);
  rgb = vec3<f32>(u.pivot) + (rgb * u.gains - vec3<f32>(u.pivot)) * u.contrast;
  let luminance = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let satRgb = vec3<f32>(luminance) + (rgb - vec3<f32>(luminance)) * u.saturation;
  var graded = max(satRgb, vec3<f32>(0.0));
  if (u.highlightRolloff > 0.0) {
    graded = applyHighlightRolloff(graded, u.highlightRolloff);
  }
  rgb = select(clamp(graded, vec3<f32>(0.0), vec3<f32>(1.0)), graded, allowHdrOut);
  return select(linearToSrgbTr(rgb), rgb, outIsLinear);
}

@fragment fn fs_rgb_transfer(in: FullOut) -> @location(0) vec4<f32> {
  let pos = vec2<i32>(in.pos.xy);
  let px = textureLoad(picture, pos, 0);
  if (px.a <= 1e-6) { return vec4<f32>(0.0); }
  let allowHdrIn = (u.hdrInput & 1u) != 0u;
  let inIsLinear = (u.hdrInput & 2u) != 0u;
  let allowHdrOut = (u.hdrOutput & 1u) != 0u;
  let outIsLinear = (u.hdrOutput & 2u) != 0u;
  let rawStraight = px.rgb / px.a;
  let straight = select(clamp(rawStraight, vec3<f32>(0.0), vec3<f32>(1.0)), max(rawStraight, vec3<f32>(0.0)), allowHdrIn);
  var rgb = straight;
  if (u.useCorrection != 0) {
    let corrIn = select(
      clamp(straight, vec3<f32>(0.0), vec3<f32>(1.0)),
      select(clamp(straight, vec3<f32>(0.0), vec3<f32>(1.0)), straight, u.highlightRolloff > 0.0),
      inIsLinear,
    );
    let corrOut = correctSrgb(corrIn, inIsLinear);
    rgb = select(corrOut, srgbToLinearTr(corrOut), outIsLinear);
  } else if (u.useLinear != 0) {
    rgb = transferLinear(straight, inIsLinear, outIsLinear, allowHdrOut);
  } else if (inIsLinear != outIsLinear) {
    rgb = select(linearToSrgbTr(rgb), srgbToLinearTr(rgb), outIsLinear);
  }
  if (u.amount > 0.0) {
    if (outIsLinear) {
      let srgb = linearToSrgbTr(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
      rgb = mix(rgb, srgbToLinearTr(sampleLut(srgb)), u.amount);
    } else {
      rgb = mix(rgb, sampleLut(rgb), u.amount);
    }
  }
  if (u.useInlineDetail != 0) {
    let texSize = vec2<f32>(textureDimensions(picture));
    let sigPos = u.detailRegion.xy + (vec2<f32>(pos) + vec2<f32>(0.5)) * (u.detailRegion.zw / texSize);
    if (u.vignetteAmount > 0.0) {
      let norm = 2.0 * (sigPos - u.detailReference.xy) / u.detailReference.zw - vec2<f32>(1.0);
      let dist = length(norm) * 0.7071067811865476;
      let blend = u.vignetteAmount * smoothstep(0.4, 1.0, dist);
      rgb = mix(rgb, vec3<f32>(u.vignetteTarget), blend);
    }
    if (u.grainAmount > 0.0) {
      let rowSeed = u.grainSeed ^ (u32(i32(floor(sigPos.y * u.grainScale))) * 0x94d049bbu);
      let noise = u.grainAmount * hashGrainInline(u32(i32(floor(sigPos.x * u.grainScale))), rowSeed);
      rgb = rgb + vec3<f32>(noise);
    }
  }
  let outRgb = select(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(rgb, vec3<f32>(0.0)), allowHdrOut);
  return vec4<f32>(outRgb * px.a, px.a);
}
`;

export const wgslDetailBlurSource = `${wgslFullscreenVertex}
struct DetailBlurUniforms {
  texelStep: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: DetailBlurUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var sourceTex: texture_2d<f32>;

@fragment fn fs_detail_blur(in: FullOut) -> @location(0) vec4<f32> {
  let weights = array<f32, 5>(0.22702703, 0.19459459, 0.12162162, 0.05405405, 0.01621622);
  let uv = in.uv;
  let center = textureSampleLevel(sourceTex, samp, uv, 0.0);
  var acc = center.rgb * weights[0];
  var wSum = center.a * weights[0];
  for (var i: i32 = 1; i < 5; i = i + 1) {
    let off = u.texelStep.xy * f32(i);
    let s1 = textureSampleLevel(sourceTex, samp, clamp(uv + off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
    let s2 = textureSampleLevel(sourceTex, samp, clamp(uv - off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
    acc = acc + (s1.rgb + s2.rgb) * weights[i];
    wSum = wSum + (s1.a + s2.a) * weights[i];
  }
  let fallback = select(vec3<f32>(0.0), center.rgb / max(center.a, 1e-6), center.a > 1e-6);
  let straight = select(fallback, acc / max(wSum, 1e-5), wSum > 1e-5);
  let outStraight = select(clamp(straight, vec3<f32>(0.0), vec3<f32>(1.0)), max(straight, vec3<f32>(0.0)), u.texelStep.z > 0.5);
  return vec4<f32>(outStraight * center.a, center.a);
}
`;

export const wgslDetailSource = `${wgslFullscreenVertex}
struct DetailUniforms {
  sharpen: f32,
  clarity: f32,
  vignetteAmount: f32,
  vignetteTarget: f32,
  grainAmount: f32,
  grainScale: f32,
  grainSeed: u32,
  hdrFlags: u32,
  region: vec4<f32>,
  reference: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: DetailUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var picture: texture_2d<f32>;
@group(0) @binding(3) var fineBlur: texture_2d<f32>;
@group(0) @binding(4) var coarseBlur: texture_2d<f32>;

fn detailLuma(rgb: vec3<f32>) -> f32 {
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
  let texSize = vec2<f32>(textureDimensions(picture));
  let pos = vec2<i32>(in.pos.xy);
  let base = textureLoad(picture, pos, 0);
  if (base.a <= 1e-6) { return vec4<f32>(0.0); }
  let rawBase = base.rgb / base.a;
  var rgb = select(clamp(rawBase, vec3<f32>(0.0), vec3<f32>(1.0)), max(rawBase, vec3<f32>(0.0)), (u.hdrFlags & 1u) != 0u);
  if (u.sharpen != 0.0 || u.clarity != 0.0) {
    let y = detailLuma(rgb);
    let fb = textureLoad(fineBlur, pos, 0);
    let cb = textureSampleLevel(coarseBlur, samp, (vec2<f32>(pos) + vec2<f32>(0.5)) / texSize, 0.0);
    let fineRgb = select(rgb, fb.rgb / max(fb.a, 1e-6), fb.a > 1e-6);
    let coarseRgb = select(rgb, cb.rgb / max(cb.a, 1e-6), cb.a > 1e-6);
    let edge = select(u.sharpen * (y - detailLuma(fineRgb)), 0.0, u.sharpen == 0.0);
    let local = select(u.clarity * (y - detailLuma(coarseRgb)), 0.0, u.clarity == 0.0);
    rgb = rgb + vec3<f32>(edge + local);
  }
  let sigPos = u.region.xy + (vec2<f32>(pos) + vec2<f32>(0.5)) * (u.region.zw / texSize);
  if (u.vignetteAmount > 0.0) {
    let norm = 2.0 * (sigPos - u.reference.xy) / u.reference.zw - vec2<f32>(1.0);
    let dist = length(norm) * 0.7071067811865476;
    let blend = u.vignetteAmount * smoothstep(0.4, 1.0, dist);
    rgb = mix(rgb, vec3<f32>(u.vignetteTarget), blend);
  }
  if (u.grainAmount > 0.0) {
    let rowSeed = u.grainSeed ^ (u32(i32(floor(sigPos.y * u.grainScale))) * 0x94d049bbu);
    let noise = u.grainAmount * hashGrain(u32(i32(floor(sigPos.x * u.grainScale))), rowSeed);
    rgb = rgb + vec3<f32>(noise);
  }
  let outRgb = select(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(rgb, vec3<f32>(0.0)), (u.hdrFlags & 2u) != 0u);
  return vec4<f32>(outRgb * base.a, base.a);
}
`;

export const wgslCustomShaderHeader = `${wgslFullscreenVertex}
struct Builtins {
  u_region: vec4<f32>,
  u_reference: vec4<f32>,
  u_resolution: vec2<f32>,
  u_density: f32,
  u_time: f32,
  u_frame: f32,
  u_source_time: f32,
  _pad0: f32,
  _pad1: f32,
};
@group(0) @binding(0) var<uniform> b: Builtins;
@group(0) @binding(1) var samp: sampler;
`;
