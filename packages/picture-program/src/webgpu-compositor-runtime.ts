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
  if (u.params.z > 0.5) {
    if (in.localPos.x < u.clipRect.x || in.localPos.y < u.clipRect.y
      || in.localPos.x > u.clipRect.z || in.localPos.y > u.clipRect.w) {
      discard;
    }
  }
  return textureSampleLevel(tex, samp, in.uv, 0.0) * u.params.x;
}
`;

const wgslBlitExternalSource = `${wgslBlitCommon}
@group(0) @binding(2) var tex: texture_external;

fn srgbToLinearExt(c: vec3<f32>) -> vec3<f32> {
  return select(pow((c + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), c / 12.92, c <= vec3<f32>(0.04045));
}

@fragment fn fs_blit(in: BlitOut) -> @location(0) vec4<f32> {
  if (u.params.z > 0.5) {
    if (in.localPos.x < u.clipRect.x || in.localPos.y < u.clipRect.y
      || in.localPos.x > u.clipRect.z || in.localPos.y > u.clipRect.w) {
      discard;
    }
  }
  var px = textureSampleBaseClampToEdge(tex, samp, in.uv);
  if (u.params.w > 0.5) {
    // Invert Chromium Dawn macOS BT709_APPLE (gamma 1.9609375) -> sRGB conversion so
    // WebGPU zero-copy VideoFrame sampling matches WebGL2 UNPACK_COLORSPACE_CONVERSION_NONE & FFmpeg BT.709.
    let lin = srgbToLinearExt(clamp(px.rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
    px = vec4<f32>(pow(max(lin, vec3<f32>(0.0)), vec3<f32>(1.0 / 1.9609375)), px.a);
  }
  return px * u.params.x;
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

@fragment fn fs_blend(in: FullOut) -> @location(0) vec4<f32> {
  let p = vec2<i32>(in.pos.xy);
  let dst = textureLoad(u_dst, p, 0);
  let src = textureLoad(u_src, p, 0) * u.params.y;
  let sa = src.a;
  let da = dst.a;
  if (sa <= 0.0) { return dst; }
  let mode = i32(round(u.params.x));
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
  let outA = sa + da * (1.0 - sa);
  let outRgb = (1.0 - da) * src.rgb + (1.0 - sa) * dst.rgb + sa * da * b;
  return vec4<f32>(clamp(outRgb, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(outA, 0.0, 1.0));
}
`;

const wgslMatteSource = `${wgslFullscreenVertex}
struct MatteUniforms {
  params: vec4<f32>,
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
  if (u.params.y > 0.5) { m = 1.0 - m; }
  return content * clamp(m, 0.0, 1.0);
}
`;

const wgslAlphaMixSource = `${wgslFullscreenVertex}
struct MatteUniforms {
  params: vec4<f32>,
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
  if (u.params.y > 0.5) { m = 1.0 - m; }
  return mix(content, effect, clamp(m, 0.0, 1.0));
}
`;

const wgslRgbTransferSource = `${wgslFullscreenVertex}
struct RgbUniforms {
  minAmount: vec4<f32>,
  maxLinear: vec4<f32>,
  gainsContrast: vec4<f32>,
  colorParams: vec4<f32>,
  grainParams: vec4<f32>,
  grainMeta: vec4<u32>,
  region: vec4<f32>,
  reference: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: RgbUniforms;
@group(0) @binding(1) var lutSamp: sampler;
@group(0) @binding(2) var picture: texture_2d<f32>;
@group(0) @binding(3) var lut: texture_3d<f32>;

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
  let clamped = clamp((rgb - u.minAmount.xyz) / max(u.maxLinear.xyz - u.minAmount.xyz, vec3<f32>(1e-5)), vec3<f32>(0.0), vec3<f32>(1.0));
  let sz = f32(textureDimensions(lut, 0).x);
  let uvw = (clamped * (sz - 1.0) + 0.5) / sz;
  return textureSampleLevel(lut, lutSamp, uvw, 0.0).rgb;
}

@fragment fn fs_rgb(in: FullOut) -> @location(0) vec4<f32> {
  let pos = vec2<i32>(in.pos.xy);
  let px = textureLoad(picture, pos, 0);
  if (px.a <= 1e-6) { return vec4<f32>(0.0); }
  let straight = clamp(px.rgb / px.a, vec3<f32>(0.0), vec3<f32>(1.0));
  var rgb = select(straight, transferLinear(straight), u.maxLinear.w > 0.5);
  let amount = u.minAmount.w;
  if (amount > 0.0) {
    rgb = mix(rgb, sampleLut(rgb), amount);
  }
  let vignetteAmount = u.colorParams.z;
  let vignetteTarget = u.colorParams.w;
  let grainAmount = u.grainParams.x;
  let grainScale = u.grainParams.y;
  if (vignetteAmount > 0.0 || grainAmount > 0.0) {
    let texSize = vec2<f32>(textureDimensions(picture, 0));
    let sigPos = u.region.xy + (vec2<f32>(pos) + 0.5) * (u.region.zw / texSize);
    if (vignetteAmount > 0.0) {
      let norm = 2.0 * (sigPos - u.reference.xy) / u.reference.zw - 1.0;
      let dist = length(norm) * 0.7071067811865476;
      let blend = vignetteAmount * smoothstep(0.4, 1.0, dist);
      rgb = mix(rgb, vec3<f32>(vignetteTarget), blend);
    }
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
  params: vec4<f32>,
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
  for (var i: i32 = 1; i < 5; i = i + 1) {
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
  params0: vec4<f32>,
  params1: vec4<f32>,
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

export const webgpuCompositorRuntime = String.raw`
let sharedWebGpuState = { status: 'idle', device: null, info: null, format: 'bgra8unorm', disabled: false };
let sharedWebGpuInitPromise = null;

function initWebGpuDevice() {
  if (sharedWebGpuInitPromise) return sharedWebGpuInitPromise;
  sharedWebGpuInitPromise = (async () => {
    try {
      if (window.__hypitCompositorBackendPreference === 'webgl2') {
        sharedWebGpuState = { status: 'disabled', device: null, info: null, format: 'bgra8unorm', disabled: true };
        return sharedWebGpuState;
      }
      if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') {
        sharedWebGpuState = { status: 'unavailable', device: null, info: null, format: 'bgra8unorm', disabled: true };
        return sharedWebGpuState;
      }
      const adapter = await Promise.race([
        navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }),
        new Promise(resolve => setTimeout(() => resolve(null), 5000)),
      ]);
      if (!adapter) {
        sharedWebGpuState = { status: 'unavailable', device: null, info: null, format: 'bgra8unorm', disabled: true };
        return sharedWebGpuState;
      }
      const adapterInfo = adapter.info || {};
      const vendor = String(adapterInfo.vendor || '');
      const arch = String(adapterInfo.architecture || '');
      const desc = String(adapterInfo.description || adapterInfo.device || '');
      const rendererLabel = 'WebGPU (' + [vendor, desc || arch].filter(Boolean).join(' ') + ')';
      const isSoftware = /(swiftshader|llvmpipe|softpipe|basic render driver|software|warp)/i.test(rendererLabel) || adapter.isFallbackAdapter === true;
      if (isSoftware && window.__hypitCompositorBackendPreference !== 'webgpu') {
        sharedWebGpuState = { status: 'software-skip', device: null, info: null, format: 'bgra8unorm', disabled: true };
        return sharedWebGpuState;
      }
      const device = await adapter.requestDevice();
      const format = navigator.gpu.getPreferredCanvasFormat ? navigator.gpu.getPreferredCanvasFormat() : 'bgra8unorm';
      sharedWebGpuState = {
        status: 'ready',
        device,
        format,
        disabled: false,
        info: { vendor, renderer: rendererLabel, hardwareAccelerated: !isSoftware, backend: 'webgpu' },
      };
      device.lost.then((lostInfo) => {
        if (sharedWebGpuState.device === device) {
          sharedWebGpuState = { status: 'lost', device: null, info: null, format, disabled: true };
          try { gpuDevice?.markLost?.('webgpu-lost:' + (lostInfo?.reason || 'unknown')); } catch {}
        }
      });
      if (typeof device.addEventListener === 'function') {
        device.addEventListener('uncapturederror', (event) => {
          if (sharedWebGpuState.device === device) {
            sharedWebGpuState = { status: 'error', device: null, info: null, format, disabled: true };
            const msg = event?.error?.message || 'validation';
            try { gpuDevice?.markLost?.('webgpu-uncaptured:' + msg); } catch {}
          }
        });
      }
      return sharedWebGpuState;
    } catch {
      sharedWebGpuState = { status: 'failed', device: null, info: null, format: 'bgra8unorm', disabled: true };
      return sharedWebGpuState;
    }
  })();
  return sharedWebGpuInitPromise;
}

function createWebGpuPictureCompositor(canvas, epoch, device, gpuInfoObj, presentationFormat) {
  const ctx = canvas.getContext('webgpu');
  if (!ctx) throw new Error('WebGPU canvas context unavailable.');
  const fmt = presentationFormat || 'bgra8unorm';
  const offscreenFmt = 'rgba8unorm';
  ctx.configure({
    device,
    format: fmt,
    alphaMode: 'premultiplied',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });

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

  // Compile WGSL shader modules once per compositor
  const modBlit2d = device.createShaderModule({ label: 'blit2d', code: ${JSON.stringify(wgslBlit2dSource)} });
  const modBlitExt = device.createShaderModule({ label: 'blitExt', code: ${JSON.stringify(wgslBlitExternalSource)} });
  const modBlend = device.createShaderModule({ label: 'blend', code: ${JSON.stringify(wgslBlendSource)} });
  const modMatte = device.createShaderModule({ label: 'matte', code: ${JSON.stringify(wgslMatteSource)} });
  const modAlphaMix = device.createShaderModule({ label: 'alphaMix', code: ${JSON.stringify(wgslAlphaMixSource)} });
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

  function makeBlitPipeline(module, targetFmt, blendMode) {
    const blend = blendMode === 'none' ? undefined : (blendMode === 'add' ? BLEND_STATE_ADD : BLEND_STATE_OVER);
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
      none: makeBlitPipeline(modBlit2d, offscreenFmt, 'none'),
    },
  };
  const blitExtPipes = {
    [offscreenFmt]: {
      over: makeBlitPipeline(modBlitExt, offscreenFmt, 'over'),
      add: makeBlitPipeline(modBlitExt, offscreenFmt, 'add'),
      none: makeBlitPipeline(modBlitExt, offscreenFmt, 'none'),
    },
  };
  if (fmt !== offscreenFmt) {
    blit2dPipes[fmt] = {
      over: makeBlitPipeline(modBlit2d, fmt, 'over'),
      add: makeBlitPipeline(modBlit2d, fmt, 'add'),
      none: makeBlitPipeline(modBlit2d, fmt, 'none'),
    };
    blitExtPipes[fmt] = {
      over: makeBlitPipeline(modBlitExt, fmt, 'over'),
      add: makeBlitPipeline(modBlitExt, fmt, 'add'),
      none: makeBlitPipeline(modBlitExt, fmt, 'none'),
    };
  }

  const makeFullPipeline = (module, entryPoint) => device.createRenderPipeline({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs_full' },
    fragment: { module, entryPoint, targets: [{ format: offscreenFmt }] },
  });
  const blendPipe = makeFullPipeline(modBlend, 'fs_blend');
  const mattePipe = makeFullPipeline(modMatte, 'fs_matte');
  const alphaMixPipe = makeFullPipeline(modAlphaMix, 'fs_alpha_mix');
  const rgbPipe = makeFullPipeline(modRgb, 'fs_rgb');
  const blurPipe = makeFullPipeline(modBlur, 'fs_blur');
  const detailPipe = makeFullPipeline(modDetail, 'fs_detail');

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

  // Dummy 1x1x1 rgba16float 3D LUT for rgbTransfer when amount === 0
  const emptyLutTex = device.createTexture({
    size: [1, 1, 1],
    dimension: '3d',
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: emptyLutTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1]);
  const emptyLutView = emptyLutTex.createView({ dimension: '3d' });

  // Uniform ring buffer (256 KB, aligned slots) so all draws in one command encoder have distinct offsets
  const UNIFORM_POOL_SIZE = 256 * 1024;
  const uniformPoolBuf = device.createBuffer({
    size: UNIFORM_POOL_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  let uniformCursor = 0;
  let activeEncoder = null;
  let pendingTexturesToDestroy = [];

  function ensureEncoder() {
    if (!activeEncoder) activeEncoder = device.createCommandEncoder();
    return activeEncoder;
  }

  function flushEncoder() {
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

  // Offscreen render target pool (LRU, rgba8unorm)
  const texPoolBuckets = new Map();
  const texPoolLru = [];
  let texPoolBytes = 0;
  const maxTexPoolBytes = 192 * 1024 * 1024;

  function acquireSurface(w, h, region) {
    assertAlive('acquireSurface');
    w = Math.max(1, Math.min(maxTexSize, Math.round(w)));
    h = Math.max(1, Math.min(maxTexSize, Math.round(h)));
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

  function releaseSurface(surf) {
    if (!surf || !surf.pooled) return;
    const key = surf.width + 'x' + surf.height;
    let bucket = texPoolBuckets.get(key);
    if (!bucket) { bucket = []; texPoolBuckets.set(key, bucket); }
    bucket.push(surf);
    texPoolLru.push(surf);
    texPoolBytes += surf.bytes;
    while (texPoolBytes > maxTexPoolBytes && texPoolLru.length > 0) {
      const old = texPoolLru.shift();
      const b = texPoolBuckets.get(old.width + 'x' + old.height);
      if (b) {
        const i = b.indexOf(old);
        if (i >= 0) b.splice(i, 1);
        if (b.length === 0) texPoolBuckets.delete(old.width + 'x' + old.height);
      }
      texPoolBytes -= old.bytes;
      pendingTexturesToDestroy.push(old.tex);
    }
  }

  function clearFboPool() {
    flushEncoder();
    for (const s of texPoolLru) { try { s.tex.destroy(); } catch {} }
    texPoolLru.length = 0;
    texPoolBuckets.clear();
    texPoolBytes = 0;
  }

  // Texture caches
  const imageTextures = new Map();
  const videoTextures = new Map();
  const leafTextureLru = new Map();
  const dynamicLeafTextures = new Map();
  const staticLeafKeyCache = new Map();
  const canvasTextures = new Map();
  const lutTexCache = new Map();
  const evaluatorCache = new Map();
  let leafTextureBytes = 0;
  const maxLeafTextureBytes = 96 * 1024 * 1024;
  let externalUploadTex = null;

  function touchLeafCache(key, pw, ph) {
    const entry = leafTextureLru.get(key);
    if (!entry) return null;
    if (entry.width < pw || entry.height < ph) return null;
    leafTextureLru.delete(key);
    leafTextureLru.set(key, entry);
    return entry;
  }

  function putLeafCache(key, nodeId, tex, view, width, height) {
    const old = leafTextureLru.get(key);
    if (old) {
      pendingTexturesToDestroy.push(old.tex);
      leafTextureBytes -= old.bytes;
      leafTextureLru.delete(key);
    }
    const bytes = width * height * 4;
    leafTextureLru.set(key, { nodeId, tex, view, width, height, bytes });
    leafTextureBytes += bytes;
    while (leafTextureBytes > maxLeafTextureBytes && leafTextureLru.size > 1) {
      const oldestKey = leafTextureLru.keys().next().value;
      const oldest = leafTextureLru.get(oldestKey);
      pendingTexturesToDestroy.push(oldest.tex);
      leafTextureBytes -= oldest.bytes;
      leafTextureLru.delete(oldestKey);
    }
  }

  function createUploadTexture(w, h) {
    const tex = device.createTexture({
      size: [w, h],
      format: offscreenFmt,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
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
    // Premultiply straight RGBA from Tier C FFmpeg frames so all compositor textures stay premultiplied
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

  function uploadExternalToTexture(entry, source, opaque) {
    if (source && source.kind === 'rgba' && source.pixels instanceof Uint8Array) {
      uploadRgbaToTexture(entry, source);
      return;
    }
    device.queue.copyExternalImageToTexture(
      { source, flipY: false },
      { texture: entry.tex, premultipliedAlpha: !opaque },
      [entry.width, entry.height],
    );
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

  function segmentAt(frame) {
    const segs = state.document.segments;
    if (!segs || !segs.length) return null;
    for (let i = 0; i < segs.length; i++) {
      if (frame >= segs[i].startFrame && frame < segs[i].endFrameExclusive) return segs[i];
    }
    return null;
  }

  function staticSignatureAt(frame) {
    const seg = segmentAt(frame);
    return seg && (seg.temporal === 'static' || seg.static === true) ? seg.signature : null;
  }

  // Scratch typed arrays for uniforms
  const blitU = new Float32Array(32);
  const blendU = new Float32Array(4);
  const matteU = new Float32Array(4);
  const rgbBuf = new ArrayBuffer(128);
  const rgbF32 = new Float32Array(rgbBuf);
  const rgbU32 = new Uint32Array(rgbBuf);
  const blurU = new Float32Array(4);
  const detailBuf = new ArrayBuffer(80);
  const detailF32 = new Float32Array(detailBuf);
  const detailU32 = new Uint32Array(detailBuf);

  function clearTarget(targetView, rgba) {
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: targetView,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3] },
      }],
    });
    pass.end();
  }

  const isMacPlatform = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '');
  function needsUndoBt709Apple(source) {
    if (!isMacPlatform || !source) return false;
    // VideoToolbox hardware-decoded NV12 CVPixelBuffer with BT.709 transfer is converted by Dawn
    // from BT709_APPLE (1.9609375) to sRGB; invert to preserve exact BT.709 code values.
    if (source.format !== 'NV12') return false;
    const tr = source.colorSpace?.transfer;
    return tr === 'bt709' || tr === 'smpte170m';
  }

  function drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, texView, quadRect, worldMatrix, opacity, clipRect, blendMode, uvRot = 0, isExternal = false, externalSource = null) {
    const ortho = mat4Ortho(targetRegion.x, targetRegion.y, targetRegion.width, targetRegion.height, true);
    const mvp = mat4Multiply(ortho, worldMatrix);
    for (let i = 0; i < 16; i++) blitU[i] = mvp[i];
    blitU[16] = quadRect.x; blitU[17] = quadRect.y; blitU[18] = quadRect.width; blitU[19] = quadRect.height;
    blitU[20] = 0; blitU[21] = 0; blitU[22] = 1; blitU[23] = 1;
    if (clipRect) {
      blitU[24] = clipRect.x; blitU[25] = clipRect.y;
      blitU[26] = clipRect.x + clipRect.width; blitU[27] = clipRect.y + clipRect.height;
    } else {
      blitU[24] = 0; blitU[25] = 0; blitU[26] = 0; blitU[27] = 0;
    }
    blitU[28] = opacity;
    blitU[29] = uvRot || 0;
    blitU[30] = clipRect ? 1 : 0;
    blitU[31] = (isExternal && needsUndoBt709Apple(externalSource)) ? 1 : 0;

    const uBinding = writeUniformSlot(blitU);
    const enc = ensureEncoder();
    const pipeKey = blendMode === 'none' ? 'none' : (blendMode === 'add' ? 'add' : 'over');
    const pipe = isExternal ? blitExtPipes[targetFmt][pipeKey] : blit2dPipes[targetFmt][pipeKey];
    const texResource = isExternal ? device.importExternalTexture({ source: externalSource }) : texView;
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: texResource },
      ],
    });
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: targetView,
        loadOp: 'load',
        storeOp: 'store',
      }],
    });
    pass.setViewport(0, 0, targetW, targetH, 0, 1);
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.draw(6);
    pass.end();
  }

  function presentExternalSource(source, outputDensity) {
    assertAlive('presentExternalSource-enter');
    if (!source) return false;
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
    const requestedDensity = (typeof outputDensity === 'number' && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    const screenView = ctx.getCurrentTexture().createView();
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    clearTarget(screenView, [0, 0, 0, 0]);
    const canImportExt = typeof VideoFrame === 'function' && source instanceof VideoFrame && isOpaqueVideoSource(source);
    if (canImportExt) {
      drawQuad(screenView, fmt, canvasRegion, pixelW, pixelH, null, canvasRegion, mat4Identity(), 1, null, 'none', 0, true, source);
    } else {
      const srcW = source.displayWidth || source.codedWidth || source.videoWidth || source.naturalWidth || source.width || 0;
      const srcH = source.displayHeight || source.codedHeight || source.videoHeight || source.naturalHeight || source.height || 0;
      if (srcW <= 0 || srcH <= 0) return false;
      if (!externalUploadTex || externalUploadTex.width !== srcW || externalUploadTex.height !== srcH) {
        if (externalUploadTex) pendingTexturesToDestroy.push(externalUploadTex.tex);
        externalUploadTex = createUploadTexture(srcW, srcH);
      }
      uploadExternalToTexture(externalUploadTex, source, isOpaqueVideoSource(source));
      drawQuad(screenView, fmt, canvasRegion, pixelW, pixelH, externalUploadTex.view, canvasRegion, mat4Identity(), 1, null, 'none', 0, false, null);
    }
    flushEncoder();
    assertAlive('presentExternalSource-commit');
    return true;
  }

  function getImageSurface(nodeId, node) {
    const img = document.getElementById(nodeId);
    if (!img || !img.complete || img.naturalWidth === 0) return null;
    const key = img.currentSrc || img.src;
    let entry = imageTextures.get(nodeId);
    if (!entry || entry.key !== key || entry.width !== img.naturalWidth || entry.height !== img.naturalHeight) {
      if (entry && (entry.width !== img.naturalWidth || entry.height !== img.naturalHeight)) {
        pendingTexturesToDestroy.push(entry.tex);
        entry = null;
      }
      if (!entry) entry = createUploadTexture(img.naturalWidth, img.naturalHeight);
      uploadExternalToTexture(entry, img, false);
      entry.key = key;
      imageTextures.set(nodeId, entry);
    }
    return { tex: entry.tex, view: entry.view, width: entry.width, height: entry.height, region: node.reference, pooled: false, uvRot: 0 };
  }

  function isSafeWebGpuExternalColorSpace(source) {
    const cs = source?.colorSpace;
    if (!cs) return true;
    if (cs.transfer === 'pq' || cs.transfer === 'hlg') return false;
    if (cs.primaries === 'bt2020' || cs.primaries === 'smpte432') return false;
    if (cs.fullRange === true && cs.transfer && cs.transfer !== 'iec61966-2-1') return false;
    return true;
  }

  function getVideoSurface(nodeId, node) {
    const videoEntry = videosById.get(node.sourceId);
    if (!videoEntry) return null;
    const src = videoEntry.currentFrameSource;
    if (!src) return null;
    const isCoded = videoEntry.currentFrameOrigin === 'coded';
    const w = isCoded
      ? (src.visibleRect?.width || src.codedWidth || src.displayWidth || src.width || 0)
      : (src.displayWidth || src.codedWidth || src.videoWidth || src.naturalWidth || src.width || 0);
    const h = isCoded
      ? (src.visibleRect?.height || src.codedHeight || src.displayHeight || src.height || 0)
      : (src.displayHeight || src.codedHeight || src.videoHeight || src.naturalHeight || src.height || 0);
    if (w <= 0 || h <= 0) return null;
    const interp = videoEntry.activeInterpretation ?? videoEntry.interpretation;
    const rotDeg = isCoded ? (interp?.rotationDegrees || 0) : 0;
    const rot = rotDeg === 90 ? 1 : rotDeg === 180 ? 2 : rotDeg === 270 ? 3 : 0;
    const dw = (rot === 1 || rot === 3) ? h : w;
    const dh = (rot === 1 || rot === 3) ? w : h;
    const opaque = isOpaqueVideoSource(src);
    // True zero-copy path: hardware VideoFrame sampled directly via GPUExternalTexture!
    if (typeof VideoFrame === 'function' && src instanceof VideoFrame && opaque && isSafeWebGpuExternalColorSpace(src)) {
      return {
        tex: null, view: null, externalSource: src,
        width: dw, height: dh, region: node.reference, pooled: false, uvRot: rot,
      };
    }
    let entry = videoTextures.get(node.sourceId);
    if (!entry || entry.width !== w || entry.height !== h) {
      if (entry) pendingTexturesToDestroy.push(entry.tex);
      entry = createUploadTexture(w, h);
      videoTextures.set(node.sourceId, entry);
    }
    uploadExternalToTexture(entry, src, opaque);
    return { tex: entry.tex, view: entry.view, width: dw, height: dh, region: node.reference, pooled: false, uvRot: rot };
  }

  function materializeExternalSurface(surf) {
    if (!surf || !surf.externalSource) return surf;
    const out = acquireSurface(surf.width, surf.height, surf.region);
    clearTarget(out.view, [0, 0, 0, 0]);
    drawQuad(out.view, offscreenFmt, surf.region, out.width, out.height, null, surf.region, mat4Identity(), 1, null, 'none', surf.uvRot || 0, true, surf.externalSource);
    return out;
  }

  // HTML Leaf Rasterizer (SVG foreignObject -> WebGPU copyExternalImageToTexture)
  const dataUrlCache = new Map();
  const resolvedDataUrls = new Map();
  const resolvedInlineCss = new Map();
  const maxResolvedInlineCssEntries = 256;
  const scaledImgDataUrlCache = new Map();
  const imageBlobCache = new Map();
  const svgPadCache = new Map();
  let statHtmlLeafRasterizations = 0;
  const maxScaledImgCacheEntries = 64;
  const TRANSPARENT_1X1 = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  let imgScaleCanvas = null;
  let svgRasterCanvas = null;
  let svgRasterCtx = null;
  const canUseHtmlInCanvas = typeof supportsHtmlInCanvas !== 'undefined' && supportsHtmlInCanvas && typeof device.queue.drawElementImageToTexture === 'function';
  let cachedFontCatalogStylesRef = null;
  let cachedFontCatalogKey = '';
  let cachedFontFaces = [];
  let cachedFontFamilies = [];
  let cachedFontHasItalic = false;
  let cachedFontExtraCss = '';
  let cachedFontExtraInlined = null;
  let cachedFontExtraInlinedValue = null;
  const xmlSerializer = new XMLSerializer();

  function parseUnicodeRange(spec) {
    if (!spec) return null;
    const ranges = [];
    for (const raw of spec.split(',')) {
      const part = raw.trim().toUpperCase();
      if (!part.startsWith('U+')) continue;
      const body = part.slice(2);
      if (body.includes('-')) {
        const [a, b] = body.split('-');
        const start = parseInt(a, 16), end = parseInt(b, 16);
        if (Number.isFinite(start) && Number.isFinite(end)) ranges.push([start, end]);
      } else if (body.includes('?')) {
        const start = parseInt(body.replaceAll('?', '0'), 16);
        const end = parseInt(body.replaceAll('?', 'F'), 16);
        if (Number.isFinite(start) && Number.isFinite(end)) ranges.push([start, end]);
      } else {
        const cp = parseInt(body, 16);
        if (Number.isFinite(cp)) ranges.push([cp, cp]);
      }
    }
    return ranges.length > 0 ? ranges : null;
  }

  function fontCatalogMeta() {
    const styles = state.document.styles;
    if (styles === cachedFontCatalogStylesRef) return cachedFontCatalogKey;
    cachedFontCatalogStylesRef = styles;
    const fontEntries = Object.entries(styles)
      .filter(([id, css]) => !state.document.nodes[id] && css.includes('@font-face'));
    const key = fontEntries.map(([id, css]) => id + ':' + css).join('\n');
    if (key !== cachedFontCatalogKey) {
      cachedFontCatalogKey = key;
      const raw = fontEntries.map(([, css]) => css).join('\n');
      const faces = [];
      let extra = '';
      let lastIndex = 0;
      const re = /@font-face\s*\{[^}]*\}/gu;
      let match;
      while ((match = re.exec(raw)) !== null) {
        if (match.index > lastIndex) extra += raw.slice(lastIndex, match.index);
        const rule = match[0];
        const famMatch = /font-family\s*:\s*(?:"([^"]+)"|'([^']+)'|([^;}\s]+))/iu.exec(rule);
        const family = (famMatch ? (famMatch[1] ?? famMatch[2] ?? famMatch[3] ?? '') : '').trim().toLowerCase();
        const styleMatch = /font-style\s*:\s*([^;}\s]+)/iu.exec(rule);
        const style = (styleMatch ? styleMatch[1] : 'normal').trim().toLowerCase();
        const rangeMatch = /unicode-range\s*:\s*([^;}]+)/iu.exec(rule);
        const ranges = parseUnicodeRange(rangeMatch ? rangeMatch[1] : '');
        faces.push({ rawRule: rule, family, style, ranges, inlined: null, inlinedValue: null });
        lastIndex = match.index + rule.length;
      }
      if (lastIndex < raw.length) extra += raw.slice(lastIndex);
      cachedFontFaces = faces;
      cachedFontFamilies = [...new Set(faces.map(f => f.family).filter(Boolean))];
      cachedFontHasItalic = faces.some(f => f.style === 'italic' || f.style === 'oblique');
      cachedFontExtraCss = extra.trim();
      cachedFontExtraInlined = null;
      cachedFontExtraInlinedValue = cachedFontExtraCss ? null : '';
    }
    return cachedFontCatalogKey;
  }

  function rangesMatchCodePoints(ranges, codePoints) {
    if (!ranges) return true;
    for (const cp of codePoints) {
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i];
        if (cp >= r[0] && cp <= r[1]) return true;
      }
    }
    return false;
  }

  async function toDataUrl(url, signal) {
    if (!url || url.startsWith('data:')) return url;
    const done = resolvedDataUrls.get(url);
    if (done !== undefined) return done;
    let promise = dataUrlCache.get(url);
    if (!promise) {
      promise = fetch(url).then(res => {
        if (!res.ok) throw new Error('Cannot inline asset ' + url);
        return res.blob();
      }).then(blob => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const value = String(reader.result);
          resolvedDataUrls.set(url, value);
          resolve(value);
        };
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
    const cached = resolvedInlineCss.get(css);
    if (cached !== undefined) return cached;
    const matches = [...css.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gu)];
    if (!matches.length) return css;
    const urls = [...new Set(matches.map(m => m[1] ?? m[2] ?? m[3]).filter(u => u && !u.startsWith('data:') && !u.startsWith('#')))];
    if (!urls.length) return css;
    const resolved = new Map();
    const missing = [];
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i];
      const done = resolvedDataUrls.get(u);
      if (done !== undefined) resolved.set(u, done);
      else missing.push(u);
    }
    if (missing.length > 0) {
      await Promise.all(missing.map(async u => { resolved.set(u, await toDataUrl(u, signal)); }));
    }
    const out = css.replace(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gu, (full, a, b, c) => {
      const u = a ?? b ?? c;
      const rep = resolved.get(u);
      return rep ? 'url(' + JSON.stringify(rep) + ')' : full;
    });
    resolvedInlineCss.set(css, out);
    while (resolvedInlineCss.size > maxResolvedInlineCssEntries) {
      resolvedInlineCss.delete(resolvedInlineCss.keys().next().value);
    }
    return out;
  }

  function getInlinedFontCssForLeaf(el, rawLeafCss, signal) {
    fontCatalogMeta();
    if (cachedFontFaces.length === 0 && !cachedFontExtraCss) return '';
    const text = el.textContent || '';
    if (text.trim().length === 0) return '';
    const codePoints = new Set();
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined && cp > 0x20) codePoints.add(cp);
    }
    if (codePoints.size === 0) return '';
    let hasItalic = false;
    let matchedFamilies = null;
    if (cachedFontFamilies.length > 1 || cachedFontHasItalic) {
      let styleBlob = (rawLeafCss || '').toLowerCase();
      if (el.hasAttribute('style')) styleBlob += ' ' + (el.getAttribute('style') || '').toLowerCase();
      for (const styled of el.querySelectorAll('[style]')) styleBlob += ' ' + (styled.getAttribute('style') || '').toLowerCase();
      try {
        const rootComputed = getComputedStyle(el);
        if (rootComputed?.fontFamily) styleBlob += ' ' + rootComputed.fontFamily.toLowerCase();
      } catch {}
      if (cachedFontHasItalic) {
        hasItalic = styleBlob.includes('italic') || styleBlob.includes('oblique') || el.querySelector('i,em') !== null;
      }
      if (cachedFontFamilies.length > 1) {
        matchedFamilies = new Set();
        for (let i = 0; i < cachedFontFamilies.length; i++) {
          const fam = cachedFontFamilies[i];
          if (styleBlob.includes(fam)) matchedFamilies.add(fam);
        }
      }
    }
    const selected = [];
    let allSync = cachedFontExtraInlinedValue !== null;
    for (let i = 0; i < cachedFontFaces.length; i++) {
      const face = cachedFontFaces[i];
      if (face.family && matchedFamilies !== null && matchedFamilies.size > 0 && !matchedFamilies.has(face.family)) continue;
      if (!hasItalic && (face.style === 'italic' || face.style === 'oblique')) continue;
      if (!rangesMatchCodePoints(face.ranges, codePoints)) continue;
      selected.push(face);
      if (face.inlinedValue === null) allSync = false;
    }
    if (selected.length === 0 && !cachedFontExtraCss) return '';
    if (allSync) {
      let out = '';
      for (let i = 0; i < selected.length; i++) {
        if (i > 0) out += '\n';
        out += selected[i].inlinedValue;
      }
      if (cachedFontExtraInlinedValue) out += (out ? '\n' : '') + cachedFontExtraInlinedValue;
      return out;
    }
    return (async () => {
      const parts = await Promise.all(selected.map(face => {
        if (face.inlinedValue !== null) return face.inlinedValue;
        if (!face.inlined) {
          face.inlined = inlineCssUrls(face.rawRule, undefined).then(val => {
            face.inlinedValue = val;
            return val;
          }).catch(err => { face.inlined = null; throw err; });
        }
        return waitForFrame(face.inlined, signal);
      }));
      if (cachedFontExtraCss) {
        if (cachedFontExtraInlinedValue !== null) {
          parts.push(cachedFontExtraInlinedValue);
        } else {
          if (!cachedFontExtraInlined) {
            cachedFontExtraInlined = inlineCssUrls(cachedFontExtraCss, undefined).then(val => {
              cachedFontExtraInlinedValue = val;
              return val;
            }).catch(err => { cachedFontExtraInlined = null; throw err; });
          }
          parts.push(await waitForFrame(cachedFontExtraInlined, signal));
        }
      }
      return parts.join('\n');
    })();
  }

  async function fetchAssetBlob(url, signal) {
    let promise = imageBlobCache.get(url);
    if (!promise) {
      promise = fetch(url).then(res => { if (!res.ok) throw new Error('Cannot inline asset ' + url); return res.blob(); });
      imageBlobCache.set(url, promise);
      promise.catch(() => { if (imageBlobCache.get(url) === promise) imageBlobCache.delete(url); });
    }
    return waitForFrame(promise, signal);
  }

  async function getScaledImgDataUrl(origImg, rawUrl, needW, needH, signal) {
    const natW = origImg.naturalWidth, natH = origImg.naturalHeight;
    const qW = Math.min(natW, Math.max(32, Math.ceil(needW / 32) * 32));
    const qH = Math.min(natH, Math.max(32, Math.ceil(needH / 32) * 32));
    if (natW <= qW * 1.15 && natH <= qH * 1.15 && natW * natH <= 65536) return null;
    const key = rawUrl + '|' + qW + 'x' + qH;
    const cached = scaledImgDataUrlCache.get(key);
    if (cached) {
      scaledImgDataUrlCache.delete(key);
      scaledImgDataUrlCache.set(key, cached);
      return await waitForFrame(cached, signal);
    }
    const pending = (async () => {
      const blob = await fetchAssetBlob(rawUrl, signal);
      const bitmap = await createImageBitmap(blob, { resizeWidth: qW, resizeHeight: qH, resizeQuality: 'high' });
      try {
        if (!imgScaleCanvas) imgScaleCanvas = document.createElement('canvas');
        if (imgScaleCanvas.width !== qW) imgScaleCanvas.width = qW;
        if (imgScaleCanvas.height !== qH) imgScaleCanvas.height = qH;
        const c2d = imgScaleCanvas.getContext('2d');
        if (!c2d) return null;
        c2d.clearRect(0, 0, qW, qH);
        c2d.drawImage(bitmap, 0, 0, qW, qH);
        return imgScaleCanvas.toDataURL('image/webp', 0.9);
      } finally { bitmap.close(); }
    })();
    scaledImgDataUrlCache.set(key, pending);
    pending.catch(() => { if (scaledImgDataUrlCache.get(key) === pending) scaledImgDataUrlCache.delete(key); });
    while (scaledImgDataUrlCache.size > maxScaledImgCacheEntries) scaledImgDataUrlCache.delete(scaledImgDataUrlCache.keys().next().value);
    return await waitForFrame(pending, signal);
  }

  function isElementHiddenInLeaf(node, root) {
    for (let cur = node; cur && cur !== root; cur = cur.parentElement) {
      const st = cur.style;
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return true;
    }
    try {
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.001) return true;
    } catch {}
    return false;
  }

  const leafObservers = new Map(); // nodeId -> { el, observer, dirty }
  function isRealMutationRecord(rec) {
    if (rec.type === 'attributes') {
      return rec.target.getAttribute(rec.attributeName) !== rec.oldValue;
    }
    if (rec.type === 'characterData') {
      return rec.target.data !== rec.oldValue;
    }
    if (rec.type === 'childList') {
      if (rec.removedNodes.length === 1 && rec.addedNodes.length === 1) {
        const rem = rec.removedNodes[0];
        const add = rec.addedNodes[0];
        if (rem.nodeType === 3 && add.nodeType === 3 && rem.data === add.data) return false;
      }
      return true;
    }
    return true;
  }

  function ensureLeafObserver(nodeId, el) {
    let entry = leafObservers.get(nodeId);
    if (entry && entry.el === el) {
      const records = entry.observer.takeRecords();
      if (!entry.dirty && (entry.liveCanvases.length > 0 || entry.liveVideos.length > 0)) {
        entry.dirty = true;
      } else if (!entry.dirty && records.length > 0) {
        for (let i = 0; i < records.length; i++) {
          if (isRealMutationRecord(records[i])) { entry.dirty = true; break; }
        }
      }
      return entry;
    }
    if (entry) {
      try { entry.observer.disconnect(); } catch {}
    }
    const created = {
      el,
      observer: null,
      dirty: true,
      liveCanvases: el.getElementsByTagName('canvas'),
      liveVideos: el.getElementsByTagName('video'),
    };
    const observer = new MutationObserver(records => {
      if (created.dirty) return;
      for (let i = 0; i < records.length; i++) {
        if (isRealMutationRecord(records[i])) { created.dirty = true; break; }
      }
    });
    observer.observe(el, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeOldValue: true,
      characterData: true,
      characterDataOldValue: true,
    });
    created.observer = observer;
    leafObservers.set(nodeId, created);
    return created;
  }

  function resetLeafObserverDirty(entry) {
    if (!entry) return;
    entry.observer.takeRecords();
    entry.dirty = false;
  }

  function disconnectLeafObserver(nodeId) {
    const entry = leafObservers.get(nodeId);
    if (!entry) return;
    try { entry.observer.disconnect(); } catch {}
    leafObservers.delete(nodeId);
  }

  function clearLeafObservers() {
    for (const entry of leafObservers.values()) {
      try { entry.observer.disconnect(); } catch {}
    }
    leafObservers.clear();
  }

  function prepareHtmlLeafPlan(nodeId, node, density) {
    const el = document.getElementById(nodeId);
    if (!el) return null;
    const leafObs = node.hasSetup ? ensureLeafObserver(nodeId, el) : null;
    const refW = node.reference.width, refH = node.reference.height;
    let padL = Math.max(0, Math.ceil(node.outset?.left ?? 0));
    let padR = Math.max(0, Math.ceil(node.outset?.right ?? 0));
    let padT = Math.max(0, Math.ceil(node.outset?.top ?? 0));
    let padB = Math.max(0, Math.ceil(node.outset?.bottom ?? 0));
    const canReuseSvgPad = !node.hasSetup || (!leafObs.dirty && state.document.styles === cachedFontCatalogStylesRef);
    const cachedSvgPad = canReuseSvgPad ? svgPadCache.get(nodeId) : undefined;
    if (cachedSvgPad !== undefined) {
      if (cachedSvgPad !== null) {
        padL = Math.max(padL, cachedSvgPad[0]); padT = Math.max(padT, cachedSvgPad[1]);
        padR = Math.max(padR, cachedSvgPad[2]); padB = Math.max(padB, cachedSvgPad[3]);
      }
    } else if (el.querySelector('svg') !== null) {
      let svgL = 0, svgT = 0, svgR = 0, svgB = 0;
      try {
        for (const svgEl of el.querySelectorAll('svg')) {
          const b = svgEl.getBBox();
          if (b.width > 0 && b.height > 0) {
            if (b.x < 0) svgL = Math.max(svgL, Math.ceil(-b.x));
            if (b.y < 0) svgT = Math.max(svgT, Math.ceil(-b.y));
            if (b.x + b.width > refW) svgR = Math.max(svgR, Math.ceil(b.x + b.width - refW));
            if (b.y + b.height > refH) svgB = Math.max(svgB, Math.ceil(b.y + b.height - refH));
          }
        }
      } catch {}
      padL = Math.max(padL, svgL); padT = Math.max(padT, svgT);
      padR = Math.max(padR, svgR); padB = Math.max(padB, svgB);
      svgPadCache.set(nodeId, [svgL, svgT, svgR, svgB]);
    } else {
      svgPadCache.set(nodeId, null);
    }
    const totalW = refW + padL + padR, totalH = refH + padT + padB;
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
    const fontKey = fontCatalogMeta();
    const rawLeafCss = state.document.styles[nodeId] || '';
    const padKey = padL + ',' + padT + ',' + padR + ',' + padB;
    const metaKey = nodeId + '|' + refW + 'x' + refH + '|' + padKey + '|' + fontKey + '|' + rawLeafCss;
    let staticCacheKey = null;
    if (!node.hasSetup) {
      const refKey = refW + 'x' + refH + '|' + padKey + '|' + fontKey;
      const cachedKey = staticLeafKeyCache.get(nodeId);
      if (cachedKey && cachedKey.refKey === refKey) staticCacheKey = cachedKey.key;
      else {
        staticCacheKey = metaKey + '|' + (state.document.nodes[nodeId]?.html || '');
        staticLeafKeyCache.set(nodeId, { refKey, key: staticCacheKey });
      }
      const hit = touchLeafCache(staticCacheKey, pw, ph);
      if (hit) return { hit: { tex: hit.tex, view: hit.view, width: hit.width, height: hit.height, region, pooled: false } };
    } else {
      const dyn = dynamicLeafTextures.get(nodeId);
      if (!leafObs.dirty && dyn && dyn.metaKey === metaKey && dyn.width >= pw && dyn.height >= ph) {
        return { hit: { tex: dyn.tex, view: dyn.view, width: dyn.width, height: dyn.height, region, pooled: false } };
      }
    }
    return {
      hit: null,
      nodeId,
      node,
      density,
      el,
      leafObs,
      refW,
      refH,
      padL,
      padT,
      padR,
      padB,
      totalW,
      totalH,
      region,
      pw,
      ph,
      rawLeafCss,
      metaKey,
      staticCacheKey,
      targetEl: null,
    };
  }

  async function rasterizePreparedHtmlLeaf(plan, signal) {
    if (plan.hit) return plan.hit;
    const {
      nodeId, node, el, leafObs, refW, refH, padL, padT, padR, padB,
      totalW, totalH, region, pw, ph, rawLeafCss, metaKey, staticCacheKey,
    } = plan;
    // Flush any pending command encoder BEFORE awaiting async paint/decode so GPUExternalTexture never expires!
    flushEncoder();
    if (canUseHtmlInCanvas) {
      try {
        const targetEl = plan.targetEl || ensureDrawableTarget(nodeId, el, refW, refH, padL, padT, padR, padB);
        await waitDrawablePaint(canvas, signal);
        signal?.throwIfAborted();
        assertAlive('hic-upload');
        let entry;
        const isDynamic = node.hasSetup;
        if (isDynamic) {
          entry = dynamicLeafTextures.get(nodeId);
          if (!entry || entry.width !== pw || entry.height !== ph) {
            if (entry) pendingTexturesToDestroy.push(entry.tex);
            entry = createUploadTexture(pw, ph);
            dynamicLeafTextures.set(nodeId, entry);
          }
          entry.metaKey = metaKey;
          entry.key = null;
          entry.hic = true;
        } else {
          entry = createUploadTexture(pw, ph);
        }
        clearTarget(entry.view, [0, 0, 0, 0]);
        flushEncoder();
        device.queue.drawElementImageToTexture(
          { source: targetEl },
          { texture: entry.tex, premultipliedAlpha: true, size: [pw, ph] },
        );
        statHtmlLeafRasterizations += 1;
        if (!isDynamic) {
          putLeafCache(staticCacheKey, nodeId, entry.tex, entry.view, pw, ph);
        } else {
          resetLeafObserverDirty(leafObs);
        }
        return { tex: entry.tex, view: entry.view, width: pw, height: ph, region, pooled: false };
      } catch (err) {
        if (signal?.aborted) throw err;
        // Fallback to foreignObject path if HTML-in-Canvas fails for an exotic element.
      }
    }
    const fontCssOrPromise = getInlinedFontCssForLeaf(el, rawLeafCss, signal);
    const fontCss = typeof fontCssOrPromise === 'string' ? fontCssOrPromise : await fontCssOrPromise;
    const clone = el.cloneNode(true);
    clone.style.display = ''; clone.style.visibility = 'visible'; clone.style.position = 'relative';
    clone.style.left = '0'; clone.style.top = '0'; clone.style.width = refW + 'px'; clone.style.height = refH + 'px';
    if (el.getElementsByTagName('canvas').length > 0) {
      const origCanvases = el.querySelectorAll('canvas');
      const cloneCanvases = clone.querySelectorAll('canvas');
      for (let idx = 0; idx < origCanvases.length && idx < cloneCanvases.length; idx++) {
        const c = origCanvases[idx];
        if (c.width > 0 && c.height > 0) {
          const snapImg = document.createElement('img');
          snapImg.src = c.toDataURL('image/png');
          snapImg.className = c.className;
          snapImg.style.cssText = c.style.cssText;
          cloneCanvases[idx].replaceWith(snapImg);
        }
      }
    }
    const origImgs = el.querySelectorAll('img[src]');
    if (origImgs.length > 0) {
      const cloneImgs = clone.querySelectorAll('img[src]');
      const scaleX = pw / Math.max(1, totalW), scaleY = ph / Math.max(1, totalH);
      const imgTasks = [];
      for (let idx = 0; idx < cloneImgs.length; idx++) {
        const img = cloneImgs[idx];
        const raw = img.getAttribute('src');
        if (!raw || raw.startsWith('data:')) continue;
        const orig = origImgs[idx];
        imgTasks.push((async () => {
          if (orig) {
            if (isElementHiddenInLeaf(orig, el)) { img.setAttribute('src', TRANSPARENT_1X1); return; }
            if (orig.complete && orig.naturalWidth > 0) {
              const rect = orig.getBoundingClientRect();
              if (rect.width < 0.5 || rect.height < 0.5) { img.setAttribute('src', TRANSPARENT_1X1); return; }
              const needW = Math.min(orig.naturalWidth, pw, Math.max(16, Math.ceil(rect.width * scaleX * 1.5)));
              const needH = Math.min(orig.naturalHeight, ph, Math.max(16, Math.ceil(rect.height * scaleY * 1.5)));
              const scaled = await getScaledImgDataUrl(orig, raw, needW, needH, signal);
              if (scaled) { img.setAttribute('src', scaled); return; }
            }
          }
          const done = resolvedDataUrls.get(raw);
          img.setAttribute('src', done !== undefined ? done : await toDataUrl(raw, signal));
        })());
      }
      if (imgTasks.length > 0) await Promise.all(imgTasks);
    }
    const urlStyledEls = [];
    const rootStyle = clone.getAttribute('style');
    if (rootStyle && rootStyle.includes('url(')) urlStyledEls.push([clone, rootStyle]);
    const styledChildren = clone.querySelectorAll('[style]');
    for (let i = 0; i < styledChildren.length; i++) {
      const item = styledChildren[i];
      const st = item.getAttribute('style');
      if (st && st.includes('url(')) urlStyledEls.push([item, st]);
    }
    if (urlStyledEls.length > 0) {
      await Promise.all(urlStyledEls.map(async ([item, st]) => {
        item.setAttribute('style', await inlineCssUrls(st, signal));
      }));
    }
    const leafCss = !rawLeafCss || !rawLeafCss.includes('url(')
      ? rawLeafCss
      : (resolvedInlineCss.get(rawLeafCss) ?? await inlineCssUrls(rawLeafCss, signal));
    const xhtml = xmlSerializer.serializeToString(clone);
    const dynamicContentKey = node.hasSetup ? (metaKey + '|' + xhtml) : null;
    if (node.hasSetup) {
      const dyn = dynamicLeafTextures.get(nodeId);
      if (dyn && !dyn.hic && dyn.key === dynamicContentKey && dyn.width >= pw && dyn.height >= ph) {
        dyn.metaKey = metaKey;
        resetLeafObserverDirty(leafObs);
        return { tex: dyn.tex, view: dyn.view, width: dyn.width, height: dyn.height, region, pooled: false };
      }
    }

    const safeCss = ('*{box-sizing:border-box}html,body{margin:0;padding:0;background:transparent}' + fontCss + '\n' + leafCss).replaceAll(']]>', ']]]]><![CDATA[>');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + pw + '" height="' + ph + '" viewBox="0 0 ' + totalW + ' ' + totalH + '">'
      + '<foreignObject x="0" y="0" width="' + totalW + '" height="' + totalH + '">'
      + '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' + totalW + 'px;height:' + totalH + 'px;padding:' + padT + 'px ' + padR + 'px ' + padB + 'px ' + padL + 'px;margin:0;position:relative;overflow:visible">'
      + '<style><![CDATA[' + safeCss + ']]></style>'
      + xhtml
      + '</div></foreignObject></svg>';
    const svgDataUrl = 'data:image/svg+xml;charset=utf-8,' + svg.replace(/[%#\r\n]/g, ch =>
      ch === '%' ? '%25' : ch === '#' ? '%23' : ch === '\r' ? '%0D' : '%0A'
    );
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = svgDataUrl;
    await waitForFrame(img.decode(), signal);
    signal?.throwIfAborted();
    assertAlive('rasterize-upload');
    statHtmlLeafRasterizations += 1;
    // Draw decoded SVG foreignObject onto a clean 2D scratch canvas before copyExternalImageToTexture
    // so Chromium WebGPU never treats data:image/svg+xml HTMLImageElement as cross-origin tainted.
    if (!svgRasterCanvas) {
      svgRasterCanvas = document.createElement('canvas');
      svgRasterCtx = svgRasterCanvas.getContext('2d');
    }
    if (svgRasterCanvas.width !== pw) svgRasterCanvas.width = pw;
    if (svgRasterCanvas.height !== ph) svgRasterCanvas.height = ph;
    svgRasterCtx.clearRect(0, 0, pw, ph);
    svgRasterCtx.drawImage(img, 0, 0, pw, ph);
    if (node.hasSetup) {
      let dyn = dynamicLeafTextures.get(nodeId);
      if (dyn && dyn.width === pw && dyn.height === ph) {
        uploadExternalToTexture(dyn, svgRasterCanvas, false);
        dyn.metaKey = metaKey;
        dyn.key = dynamicContentKey;
        dyn.hic = false;
        resetLeafObserverDirty(leafObs);
        return { tex: dyn.tex, view: dyn.view, width: pw, height: ph, region, pooled: false };
      }
      if (dyn) pendingTexturesToDestroy.push(dyn.tex);
      const entry = createUploadTexture(pw, ph);
      uploadExternalToTexture(entry, svgRasterCanvas, false);
      entry.metaKey = metaKey;
      entry.key = dynamicContentKey;
      entry.hic = false;
      dynamicLeafTextures.set(nodeId, entry);
      resetLeafObserverDirty(leafObs);
      return { tex: entry.tex, view: entry.view, width: pw, height: ph, region, pooled: false };
    }
    const entry = createUploadTexture(pw, ph);
    uploadExternalToTexture(entry, svgRasterCanvas, false);
    putLeafCache(staticCacheKey, nodeId, entry.tex, entry.view, pw, ph);
    return { tex: entry.tex, view: entry.view, width: pw, height: ph, region, pooled: false };
  }

  async function rasterizeHtmlLeaf(nodeId, node, density, signal) {
    const plan = prepareHtmlLeafPlan(nodeId, node, density);
    if (!plan) return null;
    if (plan.hit) return plan.hit;
    return await rasterizePreparedHtmlLeaf(plan, signal);
  }

  function exactTimeFromSeconds(sec) {
    const base = 1000000;
    return Object.freeze({ ticks: String(Math.round(Math.max(0, sec) * base)), timeBase: Object.freeze({ numerator: 1, denominator: base }) });
  }

  let currentFrameProvisional = false;
  function renderCanvasLeaf(nodeId, node, frame, density, signal) {
    const leaf = rendersById.get(nodeId);
    const cached = canvasTextures.get(nodeId);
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
    const rawTime = Math.abs(frame - df) > 1e-6 ? exactTimeFromSeconds(Math.max(0, seconds(baseTime) + (frame - df) * dt)) : baseTime;
    const tSec = seconds(rawTime);
    const timeKey = rawTime.ticks + '/' + rawTime.timeBase.numerator + '/' + rawTime.timeBase.denominator;
    const temporal = leaf.temporal ?? node.temporal ?? { mode: 'pure' };
    const cacheKey = timeKey + '|' + pw + 'x' + ph;
    if (temporal.mode === 'pure' && cached && cached.key === cacheKey) {
      return { tex: cached.tex, view: cached.view, width: pw, height: ph, region: node.reference, pooled: false };
    }
    const c = leaf.canvas;
    if (c.width !== pw) c.width = pw;
    if (c.height !== ph) c.height = ph;
    leaf.currentInputs = null;
    leaf.currentFrame = programmeFrameAt(df);
    const renderCtx = { frame: programmeFrameAt(df), density: effectiveDensity, input: () => null };
    try {
      if (temporal.mode === 'seekable') {
        if (leaf.lastTimeSec === undefined || tSec < leaf.lastTimeSec - 1e-6 || tSec - leaf.lastTimeSec > dt * 1.5) {
          leaf.seek?.(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }));
        }
        leaf.render(readTime({ ticks: rawTime.ticks, timeBase: { ...rawTime.timeBase } }), effectiveDensity, renderCtx);
      } else if (temporal.mode === 'sequential') {
        const needsPreroll = leaf.lastTimeSec === undefined || tSec < leaf.lastTimeSec - 1e-6 || tSec - leaf.lastTimeSec > dt * 1.5;
        if (needsPreroll) {
          const prerollSec = Math.max(0, seconds(temporal.preroll));
          const startSec = Math.max(0, tSec - prerollSec);
          leaf.seek?.(exactTimeFromSeconds(startSec));
          const steps = dt > 0 ? Math.min(600, Math.floor((tSec - startSec) / dt)) : 0;
          for (let i = 0; i < steps; i++) {
            signal?.throwIfAborted();
            leaf.render(exactTimeFromSeconds(startSec + i * dt), effectiveDensity, renderCtx);
          }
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
    let entry = cached;
    if (!entry || entry.width !== pw || entry.height !== ph) {
      if (entry) pendingTexturesToDestroy.push(entry.tex);
      entry = createUploadTexture(pw, ph);
      canvasTextures.set(nodeId, entry);
    }
    uploadExternalToTexture(entry, c, false);
    entry.key = cacheKey;
    return { tex: entry.tex, view: entry.view, width: pw, height: ph, region: node.reference, pooled: false };
  }

  function getEvaluator(nodeId, node) {
    if (node.evaluate === undefined) return null;
    const script = setups[node.evaluate];
    const cached = evaluatorCache.get(nodeId);
    if (cached && cached.script === script && cached.data === node.data && cached.controls === node.controls && cached.reference === node.reference) {
      return cached.fn;
    }
    const context = Object.freeze({
      reference: Object.freeze({ ...node.reference }),
      frameRate: state.frameRate.numerator / state.frameRate.denominator,
      controlPosition(name, frame) {
        const indexInPlans = node.controls?.[name];
        const values = indexInPlans === undefined ? undefined : controlPlans[indexInPlans];
        if (values === undefined) throw new Error('Undeclared Control ' + name);
        if (sampleIndices === null) {
          const clamped = Math.max(0, Math.min(values.length - 1, frame));
          const f0 = Math.floor(clamped), f1 = Math.min(values.length - 1, Math.ceil(clamped));
          const v0 = values[f0], v1 = values[f1];
          if (f0 === f1 || !v0 || !v1) return v0 ?? undefined;
          const s0 = seconds(v0), s1 = seconds(v1);
          return exactTimeFromSeconds(s0 + (s1 - s0) * (clamped - f0));
        }
        const f0 = Math.floor(frame), f1 = Math.ceil(frame);
        const i0 = sampleIndices.get(f0);
        if (i0 === undefined) return undefined;
        const v0 = values[i0];
        if (f0 === f1 || !v0) return v0 ?? undefined;
        const i1 = sampleIndices.get(f1);
        const v1 = i1 === undefined ? undefined : values[i1];
        if (!v1) return v0;
        const s0 = seconds(v0), s1 = seconds(v1);
        return exactTimeFromSeconds(s0 + (s1 - s0) * (frame - f0));
      },
    });
    const fn = new Function('data', 'context', script)(structuredClone(node.data), context);
    if (typeof fn !== 'function') throw new Error('Picture compositor evaluator must return a function.');
    evaluatorCache.set(nodeId, { script, data: node.data, controls: node.controls, reference: node.reference, fn });
    return fn;
  }

  function runRgbTransfer(rawInputSurf, transferIndex, frame, reference, override) {
    const base = rgbTransfers[transferIndex];
    const linear = override && Object.prototype.hasOwnProperty.call(override, 'linear') ? override.linear : base.linear;
    const lut = base.lut;
    const detail = override && Object.prototype.hasOwnProperty.call(override, 'detail') ? override.detail : base.detail;
    const amount = override && override.lutAmount !== undefined
      ? Math.max(0, Math.min(1, override.lutAmount))
      : (lut?.amount ?? 0);
    const table = amount > 0 && lut ? lutTables[lut.table] : undefined;
    if (typeof table?.rgb === 'string') table.rgb = decodeBase64ToFloat32(table.rgb);
    if (!linear && !table && !detail) return rawInputSurf;

    const inputSurf = rawInputSurf.externalSource ? materializeExternalSurface(rawInputSurf) : rawInputSurf;
    const sharpen = detail?.sharpen ?? 0;
    const clarity = detail?.clarity ?? 0;
    const vignette = detail?.vignette ?? 0;
    const grain = detail?.grain ?? 0;
    const needsDetailBlur = sharpen !== 0 || clarity !== 0;
    const inlineVignetteGrain = !needsDetailBlur && (vignette !== 0 || grain !== 0);

    const { width, height, region } = inputSurf;
    const graded = acquireSurface(width, height, region);
    const hasValidLut = Boolean(table && table.size <= maxCubeSize);
    let lutView = emptyLutView;
    if (hasValidLut) {
      let lutEntry = lutTexCache.get(table);
      if (!lutEntry) {
        const tex = device.createTexture({
          size: [table.size, table.size, table.size],
          dimension: '3d',
          format: 'rgba16float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        const halfData = table.halfRgba ?? (table.halfRgba = rgbFloatToRgbaHalf(table.rgb));
        const sz = table.size;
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
    if (inlineVignetteGrain) {
      rgbF32[14] = 0.75 * Math.abs(vignette);
      rgbF32[15] = vignette < 0 ? 1.0 : 0.0;
      rgbF32[16] = (16 / 255) * grain;
      rgbF32[17] = 1080 / Math.min(reference.width, reference.height);
      rgbF32[18] = 0; rgbF32[19] = 0;
      rgbU32[20] = Math.imul((grain ? grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0;
      rgbU32[21] = 0; rgbU32[22] = 0; rgbU32[23] = 0;
      rgbF32[24] = region.x; rgbF32[25] = region.y; rgbF32[26] = region.width; rgbF32[27] = region.height;
      rgbF32[28] = reference.x; rgbF32[29] = reference.y; rgbF32[30] = reference.width; rgbF32[31] = reference.height;
    } else {
      rgbF32[14] = 0; rgbF32[15] = 0; rgbF32[16] = 0; rgbF32[17] = 1;
      rgbF32[18] = 0; rgbF32[19] = 0;
      rgbU32[20] = 0; rgbU32[21] = 0; rgbU32[22] = 0; rgbU32[23] = 0;
      rgbF32[24] = 0; rgbF32[25] = 0; rgbF32[26] = 1; rgbF32[27] = 1;
      rgbF32[28] = 0; rgbF32[29] = 0; rgbF32[30] = 1; rgbF32[31] = 1;
    }

    const uRgb = writeUniformSlot(rgbF32);
    const enc = ensureEncoder();
    const bgRgb = device.createBindGroup({
      layout: rgbPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: uRgb },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: inputSurf.view },
        { binding: 3, resource: lutView },
      ],
    });
    const passRgb = enc.beginRenderPass({
      colorAttachments: [{ view: graded.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    });
    passRgb.setViewport(0, 0, width, height, 0, 1);
    passRgb.setPipeline(rgbPipe);
    passRgb.setBindGroup(0, bgRgb);
    passRgb.draw(3);
    passRgb.end();

    if (!needsDetailBlur) {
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
        clearTarget(downSurf.view, [0, 0, 0, 0]);
        drawQuad(downSurf.view, offscreenFmt, region, bw, bh, srcView, region, mat4Identity(), 1, null, 'none');
        inputView = downSurf.view;
      }
      const tmp = acquireSurface(bw, bh, region);
      const dst = acquireSurface(bw, bh, region);
      blurU[0] = effRadius / bw; blurU[1] = 0; blurU[2] = bw; blurU[3] = bh;
      const uH = writeUniformSlot(blurU);
      const encB = ensureEncoder();
      const bgH = device.createBindGroup({
        layout: blurPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: uH }, { binding: 1, resource: linearSampler }, { binding: 2, resource: inputView }],
      });
      const pH = encB.beginRenderPass({ colorAttachments: [{ view: tmp.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] });
      pH.setViewport(0, 0, bw, bh, 0, 1); pH.setPipeline(blurPipe); pH.setBindGroup(0, bgH); pH.draw(3); pH.end();

      blurU[0] = 0; blurU[1] = effRadius / bh; blurU[2] = bw; blurU[3] = bh;
      const uV = writeUniformSlot(blurU);
      const encV = ensureEncoder();
      const bgV = device.createBindGroup({
        layout: blurPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: uV }, { binding: 1, resource: linearSampler }, { binding: 2, resource: tmp.view }],
      });
      const pV = encV.beginRenderPass({ colorAttachments: [{ view: dst.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] });
      pV.setViewport(0, 0, bw, bh, 0, 1); pV.setPipeline(blurPipe); pV.setBindGroup(0, bgV); pV.draw(3); pV.end();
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
    const encD = ensureEncoder();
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
    const pDet = encD.beginRenderPass({ colorAttachments: [{ view: out.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] });
    pDet.setViewport(0, 0, width, height, 0, 1); pDet.setPipeline(detailPipe); pDet.setBindGroup(0, bgDet); pDet.draw(3); pDet.end();

    releaseSurface(inputSurf);
    releaseSurface(graded);
    if (fineSurf) releaseSurface(fineSurf);
    if (coarseSurf) releaseSurface(coarseSurf);
    return out;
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

  async function renderFrame(frame, signal, outputDensity, policy, presentToScreen = true) {
    assertAlive('renderFrame-enter');
    currentFrameProvisional = false;
    const comp = state.document.compositor;
    if (!comp) throw new Error('Missing GPU compositor graph in HTML Program.');
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
    const background = state.canvas.background ?? '#000000';
    const alpha = state.canvas.alpha ?? 'opaque';
    const requestedDensity = (typeof outputDensity === 'number' && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    const rootDensity = pixelW / canvasW;

    const supportMemo = new Map();
    const evalMemo = new Map();
    const nearestDiscrete = f => Math.max(0, Math.min(Math.max(0, state.frameCount - 1), Math.round(f)));

    function evalDynamic(nodeId, node, f = frame) {
      const key = nodeId + '@' + f;
      if (evalMemo.has(key)) return evalMemo.get(key);
      let result = null;
      const fn = getEvaluator(nodeId, node);
      const pf = outputFrames === null ? f : (programmeFrameAt(nearestDiscrete(f)) + (f - nearestDiscrete(f)));
      if (node.kind === 'spatial') {
        result = fn ? fn(pf) : (node.state ?? null);
      } else if (node.kind === 'rgb-transfer') {
        result = fn ? fn(pf) : null;
      } else if (node.kind === 'html-leaf' && node.spatial === 'render') {
        const record = pictureGeometry.get(nodeId);
        result = record?.state ?? {};
      }
      evalMemo.set(key, result);
      return result;
    }

    function nodeSupport(nodeId, f = frame) {
      const key = nodeId + '@' + f;
      if (supportMemo.has(key)) return supportMemo.get(key);
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) { supportMemo.set(key, rectEmpty()); return rectEmpty(); }
      let rect = rectEmpty();
      if (node.kind === 'image' || node.kind === 'video' || node.kind === 'canvas-leaf') {
        rect = node.reference;
      } else if (node.kind === 'html-leaf') {
        rect = rectExpand(node.reference, node.outset);
      } else if (node.kind === 'crop') {
        rect = rectIntersect(nodeSupport(node.input, f), node.rect);
      } else if (node.kind === 'remap') {
        rect = projectPicture(nodeSupport(node.input, f), node.matrix);
      } else if (node.kind === 'rgb-transfer') {
        rect = nodeSupport(node.input, f);
      } else if (node.kind === 'alpha-mask') {
        rect = node.invert ? nodeSupport(node.content, f) : rectIntersect(nodeSupport(node.content, f), nodeSupport(node.matte, f));
      } else if (node.kind === 'alpha-mix') {
        rect = rectUnion([nodeSupport(node.content, f), nodeSupport(node.effect, f)]);
      } else if (node.kind === 'box') {
        if (node.opacity !== undefined && node.opacity <= 0) {
          rect = rectEmpty();
        } else {
          const union = rectUnion(node.children.map(cid => nodeSupport(cid, f)));
          const clipped = node.clip ? rectIntersect(union, node.reference) : union;
          if (node.matrix) rect = projectPicture(clipped, node.matrix);
          else if (node.scale !== undefined || node.offset !== undefined) {
            const s = node.scale ?? 1;
            const [ox, oy] = node.offset ?? [0, 0];
            rect = { x: clipped.x * s + ox, y: clipped.y * s + oy, width: clipped.width * s, height: clipped.height * s };
          } else rect = clipped;
        }
      } else if (node.kind === 'spatial') {
        const ev = evalDynamic(nodeId, node, f);
        let child = nodeSupport(node.input, f);
        if (ev) {
          const cl = computeSpatialClip(node.reference, ev.clip, ev.clipInset);
          if (cl) child = rectIntersect(child, cl);
          if (ev.transform) child = projectPicture(child, ev.transform);
        }
        rect = child;
      }
      supportMemo.set(key, rect);
      return rect;
    }

    function quantizeRegion(region, density) {
      const clampedDensity = Math.max(0.125, Math.min(4, density));
      const x0 = Math.floor(region.x * clampedDensity);
      const y0 = Math.floor(region.y * clampedDensity);
      const x1 = Math.ceil((region.x + region.width) * clampedDensity);
      const y1 = Math.ceil((region.y + region.height) * clampedDensity);
      let w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
      let effDensity = clampedDensity;
      if (w > maxTexSize || h > maxTexSize) {
        const k = Math.min(maxTexSize / w, maxTexSize / h);
        w = Math.max(1, Math.floor(w * k));
        h = Math.max(1, Math.floor(h * k));
        effDensity = clampedDensity * k;
      }
      return { width: w, height: h, region: { x: x0 / clampedDensity, y: y0 / clampedDensity, width: (x1 - x0) / clampedDensity, height: (y1 - y0) / clampedDensity }, density: effDensity };
    }

    async function evalToSurface(nodeId, density, requestedRegion, f = frame) {
      signal?.throwIfAborted();
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) return null;
      if (node.kind === 'image') return getImageSurface(nodeId, node);
      if (node.kind === 'video') return getVideoSurface(nodeId, node);
      if (node.kind === 'canvas-leaf') return renderCanvasLeaf(nodeId, node, f, density, signal);
      if (node.kind === 'html-leaf') {
        const pre = frameHtmlLeafSurfaces.get(nodeId);
        if (pre && pre.density >= density - 1e-6) return pre.surf;
        return await rasterizeHtmlLeaf(nodeId, node, density, signal);
      }
      if (node.kind === 'rgb-transfer') {
        const ev = evalDynamic(nodeId, node, f);
        const inp = await evalToSurface(node.input, density, requestedRegion, f);
        if (!inp) return null;
        try {
          return runRgbTransfer(inp, node.transfer, df, node.reference, ev);
        } catch (err) {
          releaseSurface(inp);
          throw err;
        }
      }
      if (node.kind === 'alpha-mask') {
        const rawC = await evalToSurface(node.content, density, requestedRegion, f);
        if (!rawC) return null;
        const rawM = await evalToSurface(node.matte, density, rawC.region, f);
        if (!rawM) { releaseSurface(rawC); return null; }
        const contentSurf = rawC.externalSource ? materializeExternalSurface(rawC) : rawC;
        const matteSurf = rawM.externalSource ? materializeExternalSurface(rawM) : rawM;
        const q = quantizeRegion(contentSurf.region, density);
        const out = acquireSurface(q.width, q.height, q.region);
        let alignedMatte = matteSurf;
        let matteOwned = false;
        if (!rectApproxEqual(matteSurf.region, q.region) || matteSurf.width !== q.width || matteSurf.height !== q.height) {
          alignedMatte = acquireSurface(q.width, q.height, q.region);
          clearTarget(alignedMatte.view, [0, 0, 0, 0]);
          drawQuad(alignedMatte.view, offscreenFmt, q.region, q.width, q.height, matteSurf.view, matteSurf.region, mat4Identity(), 1, null, 'none', matteSurf.uvRot || 0);
          matteOwned = true;
        }
        matteU[0] = node.mode === 'luma' ? 1 : 0;
        matteU[1] = node.invert ? 1 : 0;
        matteU[2] = 0; matteU[3] = 0;
        const uM = writeUniformSlot(matteU);
        const enc = ensureEncoder();
        const bg = device.createBindGroup({
          layout: mattePipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: uM },
            { binding: 1, resource: linearSampler },
            { binding: 2, resource: contentSurf.view },
            { binding: 3, resource: alignedMatte.view },
          ],
        });
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] });
        pass.setViewport(0, 0, q.width, q.height, 0, 1); pass.setPipeline(mattePipe); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
        releaseSurface(contentSurf);
        releaseSurface(matteSurf);
        if (matteOwned) releaseSurface(alignedMatte);
        return out;
      }
      if (node.kind === 'alpha-mix') {
        const rawC = await evalToSurface(node.content, density, requestedRegion, f);
        const rawE = await evalToSurface(node.effect, density, requestedRegion, f);
        if (!rawC && !rawE) return null;
        const contentSurf = rawC?.externalSource ? materializeExternalSurface(rawC) : rawC;
        const effectSurf = rawE?.externalSource ? materializeExternalSurface(rawE) : rawE;
        const union = rectUnion([contentSurf?.region, effectSurf?.region]);
        const q = quantizeRegion(union, density);
        const rawM = await evalToSurface(node.matte, density, q.region, f);
        const matteSurf = rawM?.externalSource ? materializeExternalSurface(rawM) : rawM;
        const alignSurf = (s) => {
          if (s && rectApproxEqual(s.region, q.region) && s.width === q.width && s.height === q.height) return { surf: s, owned: false };
          const a = acquireSurface(q.width, q.height, q.region);
          clearTarget(a.view, [0, 0, 0, 0]);
          if (s) drawQuad(a.view, offscreenFmt, q.region, q.width, q.height, s.view, s.region, mat4Identity(), 1, null, 'none', s.uvRot || 0);
          return { surf: a, owned: true };
        };
        const cA = alignSurf(contentSurf), eA = alignSurf(effectSurf), mA = alignSurf(matteSurf);
        const out = acquireSurface(q.width, q.height, q.region);
        matteU[0] = node.mode === 'luma' ? 1 : 0;
        matteU[1] = node.invert ? 1 : 0;
        matteU[2] = 0; matteU[3] = 0;
        const uM = writeUniformSlot(matteU);
        const enc = ensureEncoder();
        const bg = device.createBindGroup({
          layout: alphaMixPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: uM },
            { binding: 1, resource: linearSampler },
            { binding: 2, resource: cA.surf.view },
            { binding: 3, resource: eA.surf.view },
            { binding: 4, resource: mA.surf.view },
          ],
        });
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] });
        pass.setViewport(0, 0, q.width, q.height, 0, 1); pass.setPipeline(alphaMixPipe); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
        if (contentSurf) releaseSurface(contentSurf);
        if (effectSurf) releaseSurface(effectSurf);
        if (matteSurf) releaseSurface(matteSurf);
        if (cA.owned) releaseSurface(cA.surf);
        if (eA.owned) releaseSurface(eA.surf);
        if (mA.owned) releaseSurface(mA.surf);
        return out;
      }
      const sup = nodeSupport(nodeId, f);
      const target = requestedRegion ? rectIntersect(sup, requestedRegion) : sup;
      if (target.width <= 0 || target.height <= 0) return null;
      const q = quantizeRegion(target, density);
      const out = acquireSurface(q.width, q.height, q.region);
      try {
        clearTarget(out.view, [0, 0, 0, 0]);
        await renderIntoTarget(nodeId, out.tex, out.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, density, f);
        return out;
      } catch (err) {
        releaseSurface(out);
        throw err;
      }
    }

    async function renderIntoTarget(nodeId, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, density, f = frame) {
      signal?.throwIfAborted();
      if (opacity <= 0) return;
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) return;
      const sup = nodeSupport(nodeId, f);
      if (sup.width <= 0 || sup.height <= 0) return;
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

        if (blendMode !== 'normal' && targetTex !== null && targetFmt === offscreenFmt) {
          const layer = acquireSurface(targetW, targetH, targetRegion);
          const backdrop = acquireSurface(targetW, targetH, targetRegion);
          try {
            clearTarget(layer.view, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, layer.tex, layer.view, offscreenFmt, targetRegion, targetW, targetH, nextWorld, 1, node.clip ? node.reference : null, childDensity, f);
            }
            const enc = ensureEncoder();
            enc.copyTextureToTexture({ texture: targetTex }, { texture: backdrop.tex }, [targetW, targetH]);
            blendU[0] = BLEND_MODES[blendMode] ?? 0;
            blendU[1] = opacity * boxOpacity;
            blendU[2] = 0; blendU[3] = 0;
            const uBl = writeUniformSlot(blendU);
            const encB = ensureEncoder();
            const bg = device.createBindGroup({
              layout: blendPipe.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: uBl },
                { binding: 1, resource: backdrop.view },
                { binding: 2, resource: layer.view },
              ],
            });
            const pass = encB.beginRenderPass({ colorAttachments: [{ view: targetView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] });
            pass.setViewport(0, 0, targetW, targetH, 0, 1); pass.setPipeline(blendPipe); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
          } finally {
            releaseSurface(layer);
            releaseSurface(backdrop);
          }
          return;
        }

        const needIsolation = (opacity * boxOpacity < 1 && node.children.length > 1) || (node.clip && !isAxisAligned2d(nextWorld));
        if (needIsolation) {
          const childRect = node.clip ? rectIntersect(rectUnion(node.children.map(cid => nodeSupport(cid, f))), node.reference) : rectUnion(node.children.map(cid => nodeSupport(cid, f)));
          if (childRect.width <= 0 || childRect.height <= 0) return;
          const q = quantizeRegion(childRect, childDensity);
          const surf = acquireSurface(q.width, q.height, q.region);
          try {
            clearTarget(surf.view, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, null, childDensity, f);
            }
            drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, nextWorld, opacity * boxOpacity, clipRect, 'over');
          } finally { releaseSurface(surf); }
          return;
        }

        let childClip = clipRect;
        if (node.clip && isAxisAligned2d(nextWorld)) {
          if (childClip && isAxisAligned2d(localMatrix)) childClip = rectIntersect(unmapAxisAlignedRect(childClip, localMatrix), node.reference);
          else childClip = node.reference;
        } else if (childClip && isAxisAligned2d(localMatrix)) {
          childClip = unmapAxisAlignedRect(childClip, localMatrix);
        } else if (childClip) {
          const q = quantizeRegion(sup, density);
          const surf = acquireSurface(q.width, q.height, q.region);
          try {
            clearTarget(surf.view, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, localMatrix, 1, null, childDensity, f);
            }
            drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity * boxOpacity, clipRect, 'over');
          } finally { releaseSurface(surf); }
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
          if (isAxisAligned2d(node.matrix)) {
            await renderIntoTarget(node.input, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, nextWorld, opacity, unmapAxisAlignedRect(clipRect, node.matrix), childDensity, f);
          } else {
            const q = quantizeRegion(sup, density);
            const surf = acquireSurface(q.width, q.height, q.region);
            try {
              clearTarget(surf.view, [0, 0, 0, 0]);
              await renderIntoTarget(node.input, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, node.matrix, 1, null, childDensity, f);
              drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity, clipRect, 'over');
            } finally { releaseSurface(surf); }
          }
          return;
        }
        await renderIntoTarget(node.input, targetTex, targetView, targetFmt, targetRegion, targetW, targetH, nextWorld, opacity, null, childDensity, f);
        return;
      }

      if (node.kind === 'crop') {
        const nextClip = clipRect ? rectIntersect(clipRect, node.rect) : node.rect;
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
            clearTarget(surf.view, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, surf.tex, surf.view, offscreenFmt, q.region, q.width, q.height, mat4Identity(), 1, localClip, childDensity, f);
            if (clipRect && !isAxisAligned2d(m)) {
              const q2 = quantizeRegion(sup, density);
              const surf2 = acquireSurface(q2.width, q2.height, q2.region);
              try {
                clearTarget(surf2.view, [0, 0, 0, 0]);
                drawQuad(surf2.view, offscreenFmt, q2.region, q2.width, q2.height, surf.view, surf.region, m, op, null, 'over');
                drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf2.view, surf2.region, worldMatrix, opacity, clipRect, 'over');
              } finally { releaseSurface(surf2); }
            } else {
              drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, nextWorld, opacity * op, null, 'over');
            }
          } finally { releaseSurface(surf); }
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

      // Leaf or rasterizing node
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
        if (surf.externalSource) {
          drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, null, surf.region, worldMatrix, opacity, clipRect, 'over', surf.uvRot || 0, true, surf.externalSource);
        } else {
          drawQuad(targetView, targetFmt, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity, clipRect, 'over', surf.uvRot || 0, false, null);
        }
      } finally {
        releaseSurface(surf);
      }
    }

    const subtreeNeedsOffscreenRoot = (nid, f = frame) => {
      if (!isNodeActive(nid, nearestDiscrete(f))) return false;
      const n = comp.nodes[nid];
      if (!n) return false;
      if (n.kind === 'html-leaf') return true;
      if (n.kind === 'box') {
        if (n.blendMode && n.blendMode !== 'normal') return true;
        for (const cid of n.children) if (subtreeNeedsOffscreenRoot(cid, f)) return true;
        return false;
      }
      if (n.kind === 'remap' || n.kind === 'crop' || n.kind === 'spatial' || n.kind === 'rgb-transfer') {
        return subtreeNeedsOffscreenRoot(n.input, f);
      }
      if (n.kind === 'alpha-mask') return subtreeNeedsOffscreenRoot(n.content, f) || subtreeNeedsOffscreenRoot(n.matte, f);
      if (n.kind === 'alpha-mix') return subtreeNeedsOffscreenRoot(n.content, f) || subtreeNeedsOffscreenRoot(n.effect, f) || subtreeNeedsOffscreenRoot(n.matte, f);
      return false;
    };

    const frameHtmlLeafSurfaces = new Map();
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
          const prev = pending.get(nodeId);
          if (prev === undefined || curDensity > prev) pending.set(nodeId, curDensity);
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
        }
      };
      collect(rootId, targetRegion, mat4Identity(), 1, null, density, frame);
      if (pending.size === 0) return;
      const entries = [...pending.entries()];
      if (canUseHtmlInCanvas) {
        const plans = [];
        for (let i = 0; i < entries.length; i++) {
          const [id, d] = entries[i];
          const plan = prepareHtmlLeafPlan(id, comp.nodes[id], d);
          if (!plan) continue;
          if (plan.hit) {
            frameHtmlLeafSurfaces.set(id, { density: d, surf: plan.hit });
            continue;
          }
          plan.targetEl = ensureDrawableTarget(id, plan.el, plan.refW, plan.refH, plan.padL, plan.padT, plan.padR, plan.padB);
          plans.push(plan);
        }
        if (plans.length > 0) {
          flushEncoder();
          await waitDrawablePaint(canvas, signal);
          signal?.throwIfAborted();
          for (let i = 0; i < plans.length; i++) {
            const p = plans[i];
            const res = await rasterizePreparedHtmlLeaf(p, signal);
            if (res) frameHtmlLeafSurfaces.set(p.nodeId, { density: p.density, surf: res });
          }
        }
        return;
      }
      for (let off = 0; off < entries.length; off += 8) {
        const batch = entries.slice(off, off + 8);
        const results = await Promise.all(batch.map(([id, d]) => rasterizeHtmlLeaf(id, comp.nodes[id], d, signal)));
        for (let i = 0; i < batch.length; i++) {
          if (results[i]) frameHtmlLeafSurfaces.set(batch[i][0], { density: batch[i][1], surf: results[i] });
        }
      }
    }

    const bgRgba = alpha === 'straight' ? [0, 0, 0, 0] : parseCssColor(background);
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    await preRasterizeHtmlLeaves(comp.root, canvasRegion, rootDensity);
    const useDirectScreen = presentToScreen && !subtreeNeedsOffscreenRoot(comp.root, frame);

    if (useDirectScreen) {
      if (canvas.width !== pixelW) canvas.width = pixelW;
      if (canvas.height !== pixelH) canvas.height = pixelH;
      const screenView = ctx.getCurrentTexture().createView();
      clearTarget(screenView, bgRgba);
      await renderIntoTarget(comp.root, null, screenView, fmt, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity);
      flushEncoder();
      signal?.throwIfAborted();
      assertAlive('renderFrame-direct-commit');
      return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
    }

    const rootSurf = acquireSurface(pixelW, pixelH, canvasRegion);
    try {
      clearTarget(rootSurf.view, bgRgba);
      await renderIntoTarget(comp.root, rootSurf.tex, rootSurf.view, offscreenFmt, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, rootDensity);
      signal?.throwIfAborted();
      assertAlive('renderFrame-post-render');
      if (presentToScreen) {
        if (canvas.width !== pixelW) canvas.width = pixelW;
        if (canvas.height !== pixelH) canvas.height = pixelH;
        const screenView = ctx.getCurrentTexture().createView();
        clearTarget(screenView, [0, 0, 0, 0]);
        drawQuad(screenView, fmt, canvasRegion, pixelW, pixelH, rootSurf.view, canvasRegion, mat4Identity(), 1, null, 'none', 0, false, null);
      }
      flushEncoder();
    } finally {
      releaseSurface(rootSurf);
    }
    assertAlive('renderFrame-commit');
    return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
  }

  function invalidateLeaf(nodeId) {
    for (const [key, entry] of [...leafTextureLru]) {
      if (entry.nodeId === nodeId) {
        pendingTexturesToDestroy.push(entry.tex);
        leafTextureBytes -= entry.bytes;
        leafTextureLru.delete(key);
      }
    }
    const dyn = dynamicLeafTextures.get(nodeId);
    if (dyn) { pendingTexturesToDestroy.push(dyn.tex); dynamicLeafTextures.delete(nodeId); }
    staticLeafKeyCache.delete(nodeId);
    disconnectLeafObserver(nodeId);
    const canvasEntry = canvasTextures.get(nodeId);
    if (canvasEntry) { pendingTexturesToDestroy.push(canvasEntry.tex); canvasTextures.delete(nodeId); }
    const img = imageTextures.get(nodeId);
    if (img) { pendingTexturesToDestroy.push(img.tex); imageTextures.delete(nodeId); }
    svgPadCache.delete(nodeId);
    evaluatorCache.delete(nodeId);
  }

  function invalidateAllLeaves() {
    for (const entry of leafTextureLru.values()) pendingTexturesToDestroy.push(entry.tex);
    leafTextureLru.clear();
    for (const entry of dynamicLeafTextures.values()) pendingTexturesToDestroy.push(entry.tex);
    dynamicLeafTextures.clear();
    staticLeafKeyCache.clear();
    clearLeafObservers();
    cachedFontCatalogStylesRef = null;
    leafTextureBytes = 0;
    svgPadCache.clear();
    for (const entry of canvasTextures.values()) pendingTexturesToDestroy.push(entry.tex);
    canvasTextures.clear();
  }

  function clearTables() {
    for (const entry of lutTexCache.values()) pendingTexturesToDestroy.push(entry.tex);
    lutTexCache.clear();
  }

  function pruneLive(liveNodeIds, liveSourceIds) {
    for (const [key, entry] of [...leafTextureLru]) {
      if (!liveNodeIds.has(entry.nodeId)) {
        pendingTexturesToDestroy.push(entry.tex);
        leafTextureBytes -= entry.bytes;
        leafTextureLru.delete(key);
      }
    }
    for (const [id, entry] of dynamicLeafTextures) if (!liveNodeIds.has(id)) { pendingTexturesToDestroy.push(entry.tex); dynamicLeafTextures.delete(id); }
    for (const id of staticLeafKeyCache.keys()) if (!liveNodeIds.has(id)) staticLeafKeyCache.delete(id);
    for (const id of [...leafObservers.keys()]) if (!liveNodeIds.has(id)) disconnectLeafObserver(id);
    for (const [id, entry] of canvasTextures) if (!liveNodeIds.has(id)) { pendingTexturesToDestroy.push(entry.tex); canvasTextures.delete(id); }
    for (const [id, entry] of imageTextures) if (!liveNodeIds.has(id)) { pendingTexturesToDestroy.push(entry.tex); imageTextures.delete(id); }
    for (const [id, entry] of videoTextures) if (!liveSourceIds.has(id)) { pendingTexturesToDestroy.push(entry.tex); videoTextures.delete(id); }
    for (const id of svgPadCache.keys()) if (!liveNodeIds.has(id)) svgPadCache.delete(id);
    for (const id of evaluatorCache.keys()) if (!liveNodeIds.has(id)) evaluatorCache.delete(id);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    flushEncoder();
    try { ctx.unconfigure(); } catch {}
    if (externalUploadTex) { try { externalUploadTex.tex.destroy(); } catch {} externalUploadTex = null; }
    for (const entry of leafTextureLru.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of dynamicLeafTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of canvasTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of imageTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of videoTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of lutTexCache.values()) { try { entry.tex.destroy(); } catch {} }
    for (const s of texPoolLru) { try { s.tex.destroy(); } catch {} }
    try { emptyLutTex.destroy(); } catch {}
    try { uniformPoolBuf.destroy(); } catch {}
    leafTextureLru.clear();
    dynamicLeafTextures.clear();
    staticLeafKeyCache.clear();
    clearLeafObservers();
    cachedFontCatalogStylesRef = null;
    resolvedInlineCss.clear();
    leafTextureBytes = 0;
    canvasTextures.clear();
    imageTextures.clear();
    videoTextures.clear();
    lutTexCache.clear();
    texPoolLru.length = 0;
    texPoolBuckets.clear();
    texPoolBytes = 0;
    svgPadCache.clear();
    evaluatorCache.clear();
  }

  function precompileShaders() {}
  function resetRenderStats() { statHtmlLeafRasterizations = 0; }
  function getRenderStats() { return { htmlLeafRasterizations: statHtmlLeafRasterizations }; }

  return {
    epoch, backend: 'webgpu', isAlive, dispose,
    renderFrame, getGpuInfo, staticSignatureAt,
    presentExternalSource, precompileShaders,
    invalidateLeaf, invalidateAllLeaves, clearTables, pruneLive, clearFboPool,
    resetRenderStats, getRenderStats,
  };
}
`;
