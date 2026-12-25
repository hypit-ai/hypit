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

export const wgslPoly3dDepthSource = `
struct Poly3dDepthUniforms {
  viewProj: mat4x4<f32>,
  camPosNear: vec4<f32>,
  camFwdFar: vec4<f32>,
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Poly3dDepthUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var tex: texture_2d<f32>;

struct Poly3dDepthIn {
  @location(0) pos: vec3<f32>,
  @location(1) uv: vec2<f32>,
};

struct Poly3dDepthOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) viewZ: f32,
};

@vertex fn vs_poly3d_depth(in: Poly3dDepthIn) -> Poly3dDepthOut {
  let clip = u.viewProj * vec4<f32>(in.pos, 1.0);
  var out: Poly3dDepthOut;
  out.pos = vec4<f32>(clip.x, clip.y, clip.w * 0.5, clip.w);
  out.uv = in.uv;
  out.viewZ = dot(in.pos - u.camPosNear.xyz, u.camFwdFar.xyz);
  return out;
}

@fragment fn fs_poly3d_depth(in: Poly3dDepthOut) -> @location(0) vec4<f32> {
  let dx = dpdx(in.uv);
  let dy = dpdy(in.uv);
  let px = textureSample(tex, samp, clamp(in.uv, vec2<f32>(0.0), vec2<f32>(1.0)));
  var edgeCov = 1.0;
  if (u.params.y > 0.5) {
    let fw = vec2<f32>(length(vec2<f32>(dx.x, dy.x)), length(vec2<f32>(dx.y, dy.y)));
    let dist = min(in.uv, vec2<f32>(1.0) - in.uv);
    let halfPx = max(fw * 0.5, vec2<f32>(1e-5));
    let cov = smoothstep(-halfPx, halfPx, dist);
    edgeCov = cov.x * cov.y;
  }
  let alpha = px.a * u.params.x * edgeCov;
  if (alpha < 0.5) { discard; }
  let nearZ = u.camPosNear.w;
  let farZ = max(u.camFwdFar.w, nearZ + 1e-4);
  let vz = clamp(in.viewZ, nearZ, min(farZ, 65000.0));
  let normDepth = clamp((vz - nearZ) / (farZ - nearZ), 0.0, 1.0);
  return vec4<f32>(vz, normDepth, 1.0, 1.0);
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

const wgslVideoNormHelpers = `${wgslFullscreenVertex}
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

fn finishVideoNormCore(
  pxIn: vec4<f32>,
  alreadyPremulPacked: bool,
  alreadyStraightPacked: bool,
  colMat0: vec4<f32>,
  colMat1: vec4<f32>,
  colMat2: vec4<f32>,
  colOffset: vec4<f32>,
  cstMat0: vec4<f32>,
  cstMat1: vec4<f32>,
  cstMat2: vec4<f32>,
  flags: vec4<f32>,
  extra: vec4<f32>,
) -> vec4<f32> {
  var px = pxIn;
  if (!alreadyPremulPacked && !alreadyStraightPacked && extra.x > 0.5) {
    px = vec4<f32>(undoBt709AppleRgb(px.rgb), px.a);
  }
  let colMat = mat3x3<f32>(colMat0.xyz, colMat1.xyz, colMat2.xyz);
  let cstMat = mat3x3<f32>(cstMat0.xyz, cstMat1.xyz, cstMat2.xyz);
  let useColorRemap = colOffset.w > 0.5;
  let useCst = flags.y > 0.5;
  let cstTransfer = i32(round(flags.z));
  let forceOpaque = flags.w > 0.5;
  let outputLinear = extra.y > 0.5;
  if (forceOpaque) {
    var rgb = px.rgb;
    if (useColorRemap) {
      rgb = clamp(colMat * rgb + colOffset.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
    }
    if (useCst) {
      if (outputLinear) {
        rgb = cstDecodeToLinear(rgb, cstTransfer, cstMat);
      } else {
        rgb = cstApply(rgb, cstTransfer, cstMat);
      }
    } else if (outputLinear) {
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
    straight = clamp(colMat * straight + colOffset.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  if (useCst) {
    if (outputLinear) {
      straight = cstDecodeToLinear(straight, cstTransfer, cstMat);
    } else {
      straight = cstApply(straight, cstTransfer, cstMat);
    }
  } else if (outputLinear) {
    straight = srgbToLinearNorm(max(straight, vec3<f32>(0.0)));
  }
  return vec4<f32>(straight * a, a);
}
`;

const wgslVideoNormCommon = `${wgslVideoNormHelpers}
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

fn finishVideoNorm(pxIn: vec4<f32>, alreadyPremulPacked: bool, alreadyStraightPacked: bool) -> vec4<f32> {
  return finishVideoNormCore(
    pxIn,
    alreadyPremulPacked,
    alreadyStraightPacked,
    u.colMat0,
    u.colMat1,
    u.colMat2,
    u.colOffset,
    u.cstMat0,
    u.cstMat1,
    u.cstMat2,
    u.flags,
    u.extra,
  );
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

/**
 * Deterministic planar 8/10/12-bit YUV ingestion shader (`r16uint`/`rg16uint`/`r8uint`/`rg8uint`):
 * decodes untouched integer Y/Cb/Cr planes via exact ITU-R BT.601 / BT.709 / BT.2020nc math and
 * feeds directly into `finishVideoNormCore` (`cstDecodeToLinear` -> `rgba16float`), completely
 * immune to OS / ColorSync / Skia HDR-to-SDR tone-mapping and bit-depth truncation.
 */
export const wgslVideoNormYuvSource = `${wgslVideoNormHelpers}
struct VideoNormYuvUniforms {
  colMat0: vec4<f32>,
  colMat1: vec4<f32>,
  colMat2: vec4<f32>,
  colOffset: vec4<f32>,
  cstMat0: vec4<f32>,
  cstMat1: vec4<f32>,
  cstMat2: vec4<f32>,
  flags: vec4<f32>,
  extra: vec4<f32>,
  yuvDims: vec4<f32>,
  yuvScale: vec4<f32>,
  yuvFlags: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: VideoNormYuvUniforms;
@group(0) @binding(1) var u_tex_y: texture_2d<u32>;
@group(0) @binding(2) var u_tex_u: texture_2d<u32>;
@group(0) @binding(3) var u_tex_v: texture_2d<u32>;

fn sampleU32BilinearR(tex: texture_2d<u32>, uv: vec2<f32>, dims: vec2<f32>, shift: u32) -> f32 {
  let maxCoord = max(dims - vec2<f32>(1.0), vec2<f32>(0.0));
  let p = clamp(uv * dims - vec2<f32>(0.5), vec2<f32>(0.0), maxCoord);
  let i0 = vec2<i32>(floor(p));
  let i1 = min(i0 + vec2<i32>(1, 1), vec2<i32>(maxCoord));
  let f = p - floor(p);
  let v00 = f32(textureLoad(tex, i0, 0).r >> shift);
  let v10 = f32(textureLoad(tex, vec2<i32>(i1.x, i0.y), 0).r >> shift);
  let v01 = f32(textureLoad(tex, vec2<i32>(i0.x, i1.y), 0).r >> shift);
  let v11 = f32(textureLoad(tex, i1, 0).r >> shift);
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}

fn sampleU32BilinearRG(tex: texture_2d<u32>, uv: vec2<f32>, dims: vec2<f32>, shift: u32) -> vec2<f32> {
  let maxCoord = max(dims - vec2<f32>(1.0), vec2<f32>(0.0));
  let p = clamp(uv * dims - vec2<f32>(0.5), vec2<f32>(0.0), maxCoord);
  let i0 = vec2<i32>(floor(p));
  let i1 = min(i0 + vec2<i32>(1, 1), vec2<i32>(maxCoord));
  let f = p - floor(p);
  let s = vec2<u32>(shift);
  let v00 = vec2<f32>(textureLoad(tex, i0, 0).rg >> s);
  let v10 = vec2<f32>(textureLoad(tex, vec2<i32>(i1.x, i0.y), 0).rg >> s);
  let v01 = vec2<f32>(textureLoad(tex, vec2<i32>(i0.x, i1.y), 0).rg >> s);
  let v11 = vec2<f32>(textureLoad(tex, i1, 0).rg >> s);
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}

fn sampleYuvRgb(uv: vec2<f32>) -> vec3<f32> {
  let shift = u32(round(u.yuvFlags.x));
  let yRaw = sampleU32BilinearR(u_tex_y, uv, u.yuvDims.xy, shift);
  var cbRaw: f32;
  var crRaw: f32;
  if (u.yuvFlags.y > 0.5) {
    let c = sampleU32BilinearRG(u_tex_u, uv, u.yuvDims.zw, shift);
    cbRaw = c.x;
    crRaw = c.y;
  } else {
    cbRaw = sampleU32BilinearR(u_tex_u, uv, u.yuvDims.zw, shift);
    crRaw = sampleU32BilinearR(u_tex_v, uv, u.yuvDims.zw, shift);
  }
  let y = (yRaw - u.yuvScale.x) * u.yuvScale.y;
  let cb = (cbRaw - u.yuvScale.z) * u.yuvScale.w;
  let cr = (crRaw - u.yuvScale.z) * u.yuvScale.w;
  let kr = u.yuvFlags.z;
  let kb = u.yuvFlags.w;
  let kg = max(1.0 - kr - kb, 1e-6);
  let r = y + 2.0 * (1.0 - kr) * cr;
  let g = y - (2.0 * kb * (1.0 - kb) / kg) * cb - (2.0 * kr * (1.0 - kr) / kg) * cr;
  let b = y + 2.0 * (1.0 - kb) * cb;
  return clamp(vec3<f32>(r, g, b), vec3<f32>(0.0), vec3<f32>(1.0));
}

@fragment fn fs_video_norm_yuv(in: FullOut) -> @location(0) vec4<f32> {
  let uv = rotateNormUv(in.uv, i32(round(u.flags.x)));
  let packedMode = i32(round(u.extra.z));
  if (packedMode > 0) {
    let inset = u.extra.w;
    let uvTop = vec2<f32>(uv.x, clamp(uv.y * 0.5, inset, 0.5 - inset));
    let uvBot = vec2<f32>(uv.x, clamp(0.5 + uv.y * 0.5, 0.5 + inset, 1.0 - inset));
    let rgb = sampleYuvRgb(uvTop);
    let shift = u32(round(u.yuvFlags.x));
    let aRaw = sampleU32BilinearR(u_tex_y, uvBot, u.yuvDims.xy, shift);
    let a = clamp((aRaw - u.yuvScale.x) * u.yuvScale.y, 0.0, 1.0);
    return finishVideoNormCore(
      vec4<f32>(rgb, a),
      packedMode == 2,
      packedMode == 1,
      u.colMat0, u.colMat1, u.colMat2, u.colOffset,
      u.cstMat0, u.cstMat1, u.cstMat2,
      u.flags, u.extra,
    );
  }
  let rgb = sampleYuvRgb(uv);
  return finishVideoNormCore(
    vec4<f32>(rgb, 1.0),
    false,
    false,
    u.colMat0, u.colMat1, u.colMat2, u.colOffset,
    u.cstMat0, u.cstMat1, u.cstMat2,
    u.flags, u.extra,
  );
}
`;

/** True 16-bit integer RGBA still image ingestion (`rgba16uint` -> `finishVideoNormCore` -> `rgba16float`). */
export const wgslImageNorm16Source = `${wgslVideoNormHelpers}
struct ImageNorm16Uniforms {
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
@group(0) @binding(0) var<uniform> u: ImageNorm16Uniforms;
@group(0) @binding(1) var u_tex: texture_2d<u32>;

@fragment fn fs_image_norm16(in: FullOut) -> @location(0) vec4<f32> {
  let dims = vec2<f32>(textureDimensions(u_tex, 0));
  let coord = clamp(vec2<i32>(floor(in.uv * dims)), vec2<i32>(0), vec2<i32>(max(dims - vec2<f32>(1.0), vec2<f32>(0.0))));
  let px = vec4<f32>(textureLoad(u_tex, coord, 0)) / 65535.0;
  return finishVideoNormCore(
    px,
    false,
    true,
    u.colMat0, u.colMat1, u.colMat2, u.colOffset,
    u.cstMat0, u.cstMat1, u.cstMat2,
    u.flags, u.extra,
  );
}
`;

/**
 * Single authoritative WGSL Output Finishing library (`Display Transform -> OETF -> Spatial TPDF Dither`).
 * Shared across all display, WebCodecs canvas, still, and Sink B output pack paths.
 */
export const wgslOutputFinishLib = `
fn finishLinearToSrgb(c: vec3<f32>) -> vec3<f32> {
  let p = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}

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
    rgb = finishLinearToSrgb(rgb);
  } else {
    rgb = clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  return finishDither(rgb, pos, ditherStep);
}
`;

export const wgslRgbaPackSource = `${wgslFullscreenVertex}${wgslOutputFinishLib}
struct PackUniforms {
  bgRgba: vec4<f32>,
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: PackUniforms;
@group(0) @binding(1) var u_tex: texture_2d<f32>;

@fragment fn fs_pack(in: FullOut) -> @location(0) vec4<f32> {
  let alphaMode = i32(round(u.params.x));
  let encodeSrgb = u.params.y > 0.5;
  let displayTransform = i32(round(u.params.z));
  let ditherStep = u.params.w;
  let p = vec2<i32>(in.pos.xy);
  let fg = textureLoad(u_tex, p, 0);
  let comp = fg + u.bgRgba * (1.0 - fg.a);
  if (alphaMode <= 0) {
    let rgb = finishDisplayOutput(comp.rgb, encodeSrgb, displayTransform, in.pos.xy, ditherStep);
    return vec4<f32>(rgb, 1.0);
  }
  let a = clamp(comp.a, 0.0, 1.0);
  let rawStraight = select(vec3<f32>(0.0), comp.rgb / max(a, 1e-6), a > 1e-6);
  let straight = finishDisplayOutput(rawStraight, encodeSrgb, displayTransform, in.pos.xy, ditherStep);
  if (alphaMode == 2) {
    return vec4<f32>(straight * a, a);
  }
  return vec4<f32>(straight, a);
}
`;

/**
 * Single authoritative Sink B Compute Buffer Pack kernel.
 * Shares `wgslOutputFinishLib` verbatim and writes tightly-packed little-endian `rgba` (8-bit, 4 B/px)
 * or `rgba64le` (16-bit, 8 B/px) straight into a storage buffer with zero row-stride padding.
 */
export const wgslPackBufferComputeSource = `${wgslOutputFinishLib}
struct PackBufferUniforms {
  bgRgba: vec4<f32>,
  params: vec4<f32>,
  dims: vec4<u32>,
};
@group(0) @binding(0) var<uniform> u: PackBufferUniforms;
@group(0) @binding(1) var u_tex: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> u_out: array<u32>;

@compute @workgroup_size(16, 16)
fn cs_pack_buffer(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= u.dims.x || gid.y >= u.dims.y) { return; }
  let p = vec2<i32>(i32(gid.x), i32(gid.y));
  let pos = vec2<f32>(f32(gid.x) + 0.5, f32(gid.y) + 0.5);
  let fg = textureLoad(u_tex, p, 0);
  let comp = fg + u.bgRgba * (1.0 - fg.a);
  let alphaMode = i32(round(u.params.x));
  let encodeSrgb = u.params.y > 0.5;
  let displayTransform = i32(round(u.params.z));
  let ditherStep = u.params.w;

  var outRgba: vec4<f32>;
  if (alphaMode <= 0) {
    let rgb = finishDisplayOutput(comp.rgb, encodeSrgb, displayTransform, pos, ditherStep);
    outRgba = vec4<f32>(rgb, 1.0);
  } else {
    let a = clamp(comp.a, 0.0, 1.0);
    let rawStraight = select(vec3<f32>(0.0), comp.rgb / max(a, 1e-6), a > 1e-6);
    let straight = finishDisplayOutput(rawStraight, encodeSrgb, displayTransform, pos, ditherStep);
    outRgba = select(vec4<f32>(straight, a), vec4<f32>(straight * a, a), alphaMode == 2);
  }

  let idx = gid.y * u.dims.x + gid.x;
  if (u.dims.z >= 16u) {
    let r = u32(round(clamp(outRgba.r, 0.0, 1.0) * 65535.0));
    let g = u32(round(clamp(outRgba.g, 0.0, 1.0) * 65535.0));
    let b = u32(round(clamp(outRgba.b, 0.0, 1.0) * 65535.0));
    let a = u32(round(clamp(outRgba.a, 0.0, 1.0) * 65535.0));
    u_out[idx * 2u] = (r & 0xffffu) | ((g & 0xffffu) << 16u);
    u_out[idx * 2u + 1u] = (b & 0xffffu) | ((a & 0xffffu) << 16u);
  } else {
    let r = u32(round(clamp(outRgba.r, 0.0, 1.0) * 255.0));
    let g = u32(round(clamp(outRgba.g, 0.0, 1.0) * 255.0));
    let b = u32(round(clamp(outRgba.b, 0.0, 1.0) * 255.0));
    let a = u32(round(clamp(outRgba.a, 0.0, 1.0) * 255.0));
    u_out[idx] = (r & 0xffu) | ((g & 0xffu) << 8u) | ((b & 0xffu) << 16u) | ((a & 0xffu) << 24u);
  }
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

fn blendHardLightHdr(b: vec3<f32>, s: vec3<f32>, unclamped: bool) -> vec3<f32> {
  if (!unclamped) { return blendHardLight(b, s); }
  let bc = min(b, vec3<f32>(1.0));
  let sc = min(s, vec3<f32>(1.0));
  let bEx = max(b - vec3<f32>(1.0), vec3<f32>(0.0));
  let sEx = max(s - vec3<f32>(1.0), vec3<f32>(0.0));
  let bScale = select(2.0 * sc, vec3<f32>(1.0), sc > vec3<f32>(0.5));
  return blendHardLight(bc, sc) + bEx * bScale + sEx;
}

fn blendSoftLightHdr(b: vec3<f32>, s: vec3<f32>, unclamped: bool) -> vec3<f32> {
  if (!unclamped) { return blendSoftLight(b, s); }
  let bc = min(b, vec3<f32>(1.0));
  let sc = min(s, vec3<f32>(1.0));
  let bEx = max(b - vec3<f32>(1.0), vec3<f32>(0.0));
  let sEx = max(s - vec3<f32>(1.0), vec3<f32>(0.0));
  return blendSoftLight(bc, sc) + bEx + sEx * bc;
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

  if (mode == 6) {
    let added = dst.rgb + src.rgb;
    return vec4<f32>(select(clamp(added, vec3<f32>(0.0), vec3<f32>(1.0)), max(added, vec3<f32>(0.0)), unclamped), clamp(da + sa - da * sa, 0.0, 1.0));
  }
  if (sa <= 0.0) { return dst; }
  let rawS = src.rgb / max(sa, 1e-6);
  let rawD = select(vec3<f32>(0.0), dst.rgb / max(da, 1e-6), da > 0.0);
  let sRgb = select(clamp(rawS, vec3<f32>(0.0), vec3<f32>(1.0)), max(rawS, vec3<f32>(0.0)), unclamped);
  let dRgb = select(clamp(rawD, vec3<f32>(0.0), vec3<f32>(1.0)), max(rawD, vec3<f32>(0.0)), unclamped);
  var b = sRgb;
  if (mode == 1) { b = dRgb * sRgb; }
  else if (mode == 2) {
    // Monotonic HDR-safe Screen: exact classical Screen on [0, 1]^2 and never darkens above 1.0.
    b = select(dRgb + sRgb - dRgb * sRgb, dRgb + sRgb - min(dRgb, vec3<f32>(1.0)) * min(sRgb, vec3<f32>(1.0)), unclamped);
  }
  else if (mode == 3) { b = blendHardLightHdr(sRgb, dRgb, unclamped); }
  else if (mode == 4) { b = min(dRgb, sRgb); }
  else if (mode == 5) { b = max(dRgb, sRgb); }
  else if (mode == 7) { b = abs(dRgb - sRgb); }
  else if (mode == 8) { b = blendSoftLightHdr(dRgb, sRgb, unclamped); }
  else if (mode == 9) { b = blendHardLightHdr(dRgb, sRgb, unclamped); }
  else if (mode >= 10 && mode <= 13) {
    let dScale = select(1.0, max(1.0, max(dRgb.r, max(dRgb.g, dRgb.b))), unclamped);
    let sScale = select(1.0, max(1.0, max(sRgb.r, max(sRgb.g, sRgb.b))), unclamped);
    let dN = dRgb / dScale;
    let sN = sRgb / sScale;
    if (mode == 10) { b = hslSetLum(hslSetSat(sN, hslSat(dN)), hslLum(dN)) * dScale; }
    else if (mode == 11) { b = hslSetLum(hslSetSat(dN, hslSat(sN)), hslLum(dN)) * dScale; }
    else if (mode == 12) { b = hslSetLum(sN, hslLum(dN)) * dScale; }
    else { b = hslSetLum(dN, hslLum(sN)) * sScale; }
  }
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

const wgslFilmGrainLib = `
fn grainSrgbToLinear(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(pow((p + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), p / 12.92, p <= vec3<f32>(0.04045));
}

fn grainLinearToSrgb(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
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
    let sdrSrgb = grainLinearToSrgb(clamped);
    let y = dot(sdrSrgb, vec3<f32>(0.2126, 0.7152, 0.0722));
    // Luminance-responsive filmic envelope: peaks in shadows/midtones, tapers smoothly at pure black & HDR speculars.
    let peak = max(rgb.r, max(rgb.g, rgb.b));
    let hdrTaper = 1.0 / (1.0 + max(peak - 1.0, 0.0) * 2.0);
    let env = smoothstep(0.0, 0.10, y) * (1.0 - 0.85 * smoothstep(0.75, 1.0, y)) * hdrTaper;
    let grained = clamp(sdrSrgb + vec3<f32>(amount * env * sampleNoise), vec3<f32>(0.0), vec3<f32>(1.0));
    return grainSrgbToLinear(grained) + hdrExcess;
  }
  let y = dot(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(0.2126, 0.7152, 0.0722));
  let env = smoothstep(0.0, 0.10, y) * (1.0 - 0.85 * smoothstep(0.75, 1.0, y));
  return rgb + vec3<f32>(amount * env * sampleNoise);
}
`;

export const wgslRgbTransferSource = `${wgslFullscreenVertex}${wgslFilmGrainLib}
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

fn transferLinear(rgbIn: vec3<f32>, inIsLinear: bool, outIsLinear: bool, allowHdrOut: bool) -> vec3<f32> {
  let posIn = max(rgbIn, vec3<f32>(0.0));
  var rgb = select(grainSrgbToLinear(posIn), posIn, inIsLinear);
  rgb = vec3<f32>(u.pivot) + (rgb * u.gains - vec3<f32>(u.pivot)) * u.contrast;
  let luminance = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let satRgb = vec3<f32>(luminance) + (rgb - vec3<f32>(luminance)) * u.saturation;
  var graded = max(satRgb, vec3<f32>(0.0));
  if (u.highlightRolloff > 0.0) {
    graded = applyHighlightRolloff(graded, u.highlightRolloff);
  }
  rgb = select(clamp(graded, vec3<f32>(0.0), vec3<f32>(1.0)), graded, allowHdrOut);
  return select(grainLinearToSrgb(rgb), rgb, outIsLinear);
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
    let preserveHdr = inIsLinear && outIsLinear && allowHdrOut && u.highlightRolloff <= 0.0;
    let corrIn = select(
      clamp(straight, vec3<f32>(0.0), vec3<f32>(1.0)),
      select(clamp(straight, vec3<f32>(0.0), vec3<f32>(1.0)), straight, preserveHdr || u.highlightRolloff > 0.0),
      inIsLinear,
    );
    let corrOut = correctSrgb(corrIn, inIsLinear, preserveHdr);
    rgb = select(select(corrOut, grainSrgbToLinear(corrOut), outIsLinear), corrOut, preserveHdr);
  } else if (u.useLinear != 0) {
    rgb = transferLinear(straight, inIsLinear, outIsLinear, allowHdrOut);
  } else if (inIsLinear != outIsLinear) {
    rgb = select(grainLinearToSrgb(rgb), grainSrgbToLinear(rgb), outIsLinear);
  }
  if (u.amount > 0.0) {
    if (outIsLinear) {
      let srgb = grainLinearToSrgb(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
      rgb = mix(rgb, grainSrgbToLinear(sampleLut(srgb)), u.amount);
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
      rgb = applyFilmGrain(rgb, u.grainAmount, sigPos, u.grainScale, u.grainSeed, outIsLinear);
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

export const wgslDetailSource = `${wgslFullscreenVertex}${wgslFilmGrainLib}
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
    rgb = applyFilmGrain(rgb, u.grainAmount, sigPos, u.grainScale, u.grainSeed, (u.hdrFlags & 4u) != 0u);
  }
  let outRgb = select(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(rgb, vec3<f32>(0.0)), (u.hdrFlags & 2u) != 0u);
  return vec4<f32>(outRgb * base.a, base.a);
}
`;

const wgslCustomBuiltins = `
struct Builtins {
  u_region: vec4<f32>,
  u_reference: vec4<f32>,
  u_resolution: vec2<f32>,
  u_density: f32,
  u_time: f32,
  u_frame: f32,
  u_source_time: f32,
  u_source_velocity: f32,
  u_frame_duration: f32,
  u_spatial_velocity: vec2<f32>,
  u_is_linear: f32,
  u_quality: f32,
};
@group(0) @binding(0) var<uniform> b: Builtins;
@group(0) @binding(1) var samp: sampler;
`;

export const wgslCustomShaderHeader = `${wgslFullscreenVertex}${wgslCustomBuiltins}`;

export function wgslComputeShaderHeader(storageFormat: "rgba8unorm" | "rgba16float"): string {
  return `${wgslCustomBuiltins}@group(0) @binding(2) var u_out: texture_storage_2d<${storageFormat}, write>;\n`;
}
