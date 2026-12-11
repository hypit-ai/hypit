import {
  PICTURE_COLOR_PRIMARIES,
  PICTURE_CST_TRANSFER_ID,
  picturePrimariesToBt709ColumnMajor,
} from "@hypit/media";
import { PICTURE_GAUSSIAN_BLUR } from "./gpu-compositor.js";
import { pictureCompositorHelpers } from "./picture-compositor-helpers.js";
import { rgbCorrectionRuntime } from "./rgb-correction-runtime.js";
import {
  wgslAlphaMixSource,
  wgslBlendSource,
  wgslBlit2dSource,
  wgslBlitExternalSource,
  wgslBorderSource,
  wgslCustomShaderHeader,
  wgslDetailBlurSource,
  wgslDetailSource,
  wgslDissolveSource,
  wgslGaussianBlurSource,
  wgslMatteSource,
  wgslRgbTransferSource,
  wgslRgbaPackSource,
  wgslShadowCompositeSource,
  wgslVideoNorm2dSource,
  wgslVideoNormExternalSource,
} from "./webgpu-shaders.js";

const CST_GAMUT_MATRICES: Readonly<Record<string, readonly number[]>> = Object.fromEntries(
  PICTURE_COLOR_PRIMARIES.map(primaries => [primaries, picturePrimariesToBt709ColumnMajor(primaries)]),
);

const PATH_MASK_AA_MARGIN_PX = 2;
const PATH_MASK_EXPANSION_EPSILON_PX = 0.05;
const PATH_MASK_OPACITY_EPSILON = 1e-4;

export const pictureCompositorRuntime = String.raw`
${rgbCorrectionRuntime}
${pictureCompositorHelpers}

function createDeviceLostError(stage) {
  const err = new Error('WebGPU device lost' + (stage ? ' (' + stage + ')' : '') + '.');
  err.code = 'GPU_DEVICE_LOST';
  return err;
}

async function createPictureCompositor(canvas, epoch = 0, onDeviceLost = null) {
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    throw new Error('WebGPU (navigator.gpu) is unavailable in this browser context (requires a Secure Context and WebGPU-capable browser).');
  }
  let adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  let usedFallbackRequest = false;
  if (!adapter) {
    adapter = await navigator.gpu.requestAdapter({ forceFallbackAdapter: true });
    usedFallbackRequest = true;
  }
  if (!adapter) {
    throw new Error('Failed to acquire a WebGPU adapter.');
  }
  const adapterInfo = adapter.info || {};
  const desc = [adapterInfo.description, adapterInfo.device, adapterInfo.architecture, adapterInfo.vendor].filter(Boolean).join(' ');
  const isFallback = Boolean(
    usedFallbackRequest
    || adapter.isFallbackAdapter
    || /swiftshader|llvmpipe|softpipe|basic render|warp|cpu/i.test(desc),
  );
  const vendor = adapterInfo.vendor || '';
  const renderer = adapterInfo.description || adapterInfo.device || adapterInfo.architecture || adapterInfo.vendor || 'WebGPU';

  const desiredLimits = {};
  if (adapter.limits) {
    if (adapter.limits.maxTextureDimension2D) {
      desiredLimits.maxTextureDimension2D = Math.min(8192, adapter.limits.maxTextureDimension2D);
    }
    if (adapter.limits.maxBufferSize) {
      desiredLimits.maxBufferSize = Math.min(256 * 1024 * 1024, adapter.limits.maxBufferSize);
    }
  }
  let device;
  try {
    device = await adapter.requestDevice({ requiredLimits: desiredLimits });
  } catch {
    device = await adapter.requestDevice();
  }
  const isLinux = typeof navigator !== 'undefined' && /linux/i.test(navigator.userAgent || '');
  const forceOffscreen = Boolean(typeof window !== 'undefined' && window.__hypitForceWebGpuOffscreenReadback === true);
  // On bare-headless Linux SwiftShader (no display/DRM GPU), WebGPU canvas swapchain and
  // Skia<->Vulkan SharedImage interop (copyExternalImageToTexture / importExternalTexture)
  // can produce blank frames or lose the Vulkan device. Keep all rendering in pure offscreen
  // GPUTextures with writeTexture upload and copyTextureToBuffer -> 2D canvas presentation.
  const brokenCanvasSwapchain = forceOffscreen || (isFallback && isLinux);
  const brokenCopyExternalImage = brokenCanvasSwapchain;

  const presentationFormat = typeof navigator.gpu.getPreferredCanvasFormat === 'function'
    ? navigator.gpu.getPreferredCanvasFormat()
    : 'bgra8unorm';
  const OFFSCREEN_FORMAT = 'rgba8unorm';
  const FLOAT16_FORMAT = 'rgba16float';
  const ctx = brokenCanvasSwapchain ? null : canvas.getContext('webgpu');
  if (!brokenCanvasSwapchain) {
    if (!ctx) {
      try { device.destroy(); } catch {}
      throw new Error('Failed to acquire WebGPU canvas context.');
    }
    ctx.configure({
      device,
      format: presentationFormat,
      alphaMode: 'premultiplied',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
  }

  let disposed = false;
  let deviceLost = false;
  let currentFrameProvisional = false;
  if (typeof device.addEventListener === 'function') {
    device.addEventListener('uncapturederror', event => {
      try {
        console.error('[hypit:webgpu] uncaptured error:', event?.error?.message || String(event?.error || event));
      } catch {}
    });
  }
  device.lost.then(info => {
    deviceLost = true;
    if (!disposed && typeof onDeviceLost === 'function') {
      onDeviceLost(info?.message || info?.reason || 'device-lost');
    }
  });

  const maxTexSize = Math.min(8192, device.limits?.maxTextureDimension2D || 4096);
  const maxCubeSize = Math.min(256, device.limits?.maxTextureDimension3D || 64);
  const uniformAlign = Math.max(256, device.limits?.minUniformBufferOffsetAlignment || 256);

  const hasWebGpuHicDraw = typeof GPUQueue !== 'undefined' && typeof GPUQueue.prototype.drawElementImageToTexture === 'function';
  const hasWebGpuHicCopy = typeof GPUQueue !== 'undefined' && typeof GPUQueue.prototype.copyElementImageToTexture === 'function';
  let canUseHtmlInCanvas = !brokenCopyExternalImage
    && typeof supportsHtmlInCanvas === 'boolean'
    && supportsHtmlInCanvas
    && (hasWebGpuHicDraw || hasWebGpuHicCopy);
  let statHtmlLeafRasterizations = 0;
  let statFloat16Surfaces = 0;
  let statCanvasInputCpuReadbacks = 0;

  function isAlive() {
    return !disposed && !deviceLost;
  }
  function assertAlive(stage) {
    if (!isAlive()) throw createDeviceLostError(stage);
  }

  // Float32 -> IEEE-754 binary16 helper for WebGPU core rgba16float 3D LUT upload
  const f32Tmp = new Float32Array(1);
  const u32Tmp = new Uint32Array(f32Tmp.buffer);
  function floatToHalf(val) {
    f32Tmp[0] = val;
    const x = u32Tmp[0];
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 112;
    const mant = x & 0x007fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      const m = (mant | 0x00800000) >>> (1 - exp);
      return sign | ((m + 0x00001000) >>> 13);
    }
    if (exp >= 31) return sign | 0x7c00;
    return sign | (exp << 10) | ((mant + 0x00001000) >>> 13);
  }
  function packLutRgba16f(rgb) {
    const texels = (rgb.length / 3) | 0;
    const out = new Uint16Array(texels * 4);
    const oneHalf = 0x3c00;
    for (let i = 0, s = 0, d = 0; i < texels; i++, s += 3, d += 4) {
      out[d] = floatToHalf(rgb[s]);
      out[d + 1] = floatToHalf(rgb[s + 1]);
      out[d + 2] = floatToHalf(rgb[s + 2]);
      out[d + 3] = oneHalf;
    }
    return out;
  }

  const linearSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  });

  // Deferred destruction list flushed right after queue.submit so in-flight GPU passes remain valid
  const pendingDestroy = [];
  function destroyResource(res) {
    if (!res) return;
    if (currentEncoder) pendingDestroy.push(res);
    else { try { res.destroy(); } catch {} }
  }

  // Batched CPU-staged uniform ring uploaded once per command encoder flush
  const UNIFORM_CHUNK_SIZE = 256 * 1024;
  const uniformChunks = [];
  let activeChunkIdx = 0;
  function allocUniformChunk() {
    const gpuBuf = device.createBuffer({
      size: UNIFORM_CHUNK_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    return { gpuBuf, cpu: new Uint8Array(UNIFORM_CHUNK_SIZE), offset: 0 };
  }
  uniformChunks.push(allocUniformChunk());

  function writeUniformBytes(bytes) {
    const len = bytes.byteLength;
    const aligned = Math.ceil(Math.max(16, len) / uniformAlign) * uniformAlign;
    let chunk = uniformChunks[activeChunkIdx];
    if (chunk.offset + aligned > UNIFORM_CHUNK_SIZE) {
      activeChunkIdx += 1;
      if (activeChunkIdx >= uniformChunks.length) uniformChunks.push(allocUniformChunk());
      chunk = uniformChunks[activeChunkIdx];
      chunk.offset = 0;
    }
    const off = chunk.offset;
    chunk.cpu.set(bytes, off);
    chunk.offset += aligned;
    return { buffer: chunk.gpuBuf, offset: off, size: Math.max(16, Math.ceil(len / 16) * 16) };
  }
  function writeUniformFloats(f32) {
    return writeUniformBytes(new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength));
  }

  let currentEncoder = null;
  let activePass = null;
  let activePassView = null;
  let activePassW = -1;
  let activePassH = -1;
  function endActivePass() {
    if (activePass) {
      try { activePass.end(); } catch {}
      activePass = null;
      activePassView = null;
      activePassW = -1;
      activePassH = -1;
    }
  }
  function ensureRawEncoder() {
    if (!currentEncoder) currentEncoder = device.createCommandEncoder();
    return currentEncoder;
  }
  function ensureEncoder() {
    endActivePass();
    return ensureRawEncoder();
  }
  function flushEncoder() {
    endActivePass();
    let uploaded = false;
    for (let i = 0; i <= activeChunkIdx && i < uniformChunks.length; i++) {
      const ch = uniformChunks[i];
      if (ch.offset > 0) {
        device.queue.writeBuffer(ch.gpuBuf, 0, ch.cpu, 0, ch.offset);
        ch.offset = 0;
        uploaded = true;
      }
    }
    activeChunkIdx = 0;
    if (currentEncoder) {
      const cmd = currentEncoder.finish();
      currentEncoder = null;
      device.queue.submit([cmd]);
    } else if (uploaded) {
      // Uniforms written without draw passes (should not happen)
    }
    if (pendingDestroy.length > 0) {
      const list = pendingDestroy.splice(0);
      for (const res of list) { try { res.destroy(); } catch {} }
    }
  }

  // Compile built-in WGSL shader modules once
  const modBlit2d = device.createShaderModule({ label: 'blit2d', code: ${JSON.stringify(wgslBlit2dSource)} });
  const modBlitExt = device.createShaderModule({ label: 'blitExt', code: ${JSON.stringify(wgslBlitExternalSource)} });
  const modVideoNorm2d = device.createShaderModule({ label: 'videoNorm2d', code: ${JSON.stringify(wgslVideoNorm2dSource)} });
  const modVideoNormExt = device.createShaderModule({ label: 'videoNormExt', code: ${JSON.stringify(wgslVideoNormExternalSource)} });
  const modRgbaPack = device.createShaderModule({ label: 'rgbaPack', code: ${JSON.stringify(wgslRgbaPackSource)} });
  const modBlend = device.createShaderModule({ label: 'blend', code: ${JSON.stringify(wgslBlendSource)} });
  const modMatte = device.createShaderModule({ label: 'matte', code: ${JSON.stringify(wgslMatteSource)} });
  const modAlphaMix = device.createShaderModule({ label: 'alphaMix', code: ${JSON.stringify(wgslAlphaMixSource)} });
  const modGaussianBlur = device.createShaderModule({ label: 'gaussianBlur', code: ${JSON.stringify(wgslGaussianBlurSource)} });
  const modBorder = device.createShaderModule({ label: 'border', code: ${JSON.stringify(wgslBorderSource)} });
  const modShadowComp = device.createShaderModule({ label: 'shadowComp', code: ${JSON.stringify(wgslShadowCompositeSource)} });
  const modDissolve = device.createShaderModule({ label: 'dissolve', code: ${JSON.stringify(wgslDissolveSource)} });
  const modRgbTransfer = device.createShaderModule({ label: 'rgbTransfer', code: ${JSON.stringify(wgslRgbTransferSource)} });
  const modDetailBlur = device.createShaderModule({ label: 'detailBlur', code: ${JSON.stringify(wgslDetailBlurSource)} });
  const modDetail = device.createShaderModule({ label: 'detail', code: ${JSON.stringify(wgslDetailSource)} });

  // Explicit BindGroupLayouts (avoids auto-layout validation failures when bindings are unused)
  const bglBlit2d = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 144 } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    ],
  });
  const bglBlitExt = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, externalTexture: {} },
    ],
  });
  const bglU1Tex1Samp = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    ],
  });
  const bglU1ExtSamp = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, externalTexture: {} },
    ],
  });
  const bglU1Tex2Samp = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    ],
  });
  const bglU1Tex3Samp = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    ],
  });
  const bglPack = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
    ],
  });
  const bglBlend = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
    ],
  });
  const bglRgbTransfer = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
    ],
  });

  const createPipeAsync = typeof device.createRenderPipelineAsync === 'function'
    ? (desc) => device.createRenderPipelineAsync(desc)
    : (desc) => Promise.resolve(device.createRenderPipeline(desc));

  function makeFullPipelineDesc(label, module, fsEntry, bgl, format = OFFSCREEN_FORMAT) {
    return {
      label,
      layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      vertex: { module, entryPoint: 'vs_full' },
      fragment: { module, entryPoint: fsEntry, targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    };
  }
  const fullPipeSpecs = {
    videoNorm2d: { module: modVideoNorm2d, entry: 'fs_video_norm', bgl: bglU1Tex1Samp },
    videoNormExt: { module: modVideoNormExt, entry: 'fs_video_norm', bgl: bglU1ExtSamp },
    rgbaPack: { module: modRgbaPack, entry: 'fs_pack', bgl: bglPack },
    blend: { module: modBlend, entry: 'fs_blend', bgl: bglBlend },
    matte: { module: modMatte, entry: 'fs_matte', bgl: bglU1Tex2Samp },
    alphaMix: { module: modAlphaMix, entry: 'fs_alpha_mix', bgl: bglU1Tex3Samp },
    gaussianBlur: { module: modGaussianBlur, entry: 'fs_blur', bgl: bglU1Tex1Samp },
    border: { module: modBorder, entry: 'fs_border', bgl: bglU1Tex1Samp },
    shadowComp: { module: modShadowComp, entry: 'fs_shadow_comp', bgl: bglU1Tex2Samp },
    dissolve: { module: modDissolve, entry: 'fs_dissolve', bgl: bglU1Tex2Samp },
    rgbTransfer: { module: modRgbTransfer, entry: 'fs_rgb_transfer', bgl: bglRgbTransfer },
    detailBlur: { module: modDetailBlur, entry: 'fs_detail_blur', bgl: bglU1Tex1Samp },
    detail: { module: modDetail, entry: 'fs_detail', bgl: bglU1Tex3Samp },
  };
  const fullPipeNames = Object.keys(fullPipeSpecs);
  const fullPipeCache = new Map();
  function getFullPipeline(name, format = OFFSCREEN_FORMAT) {
    const fmt = format || OFFSCREEN_FORMAT;
    const key = name + ':' + fmt;
    let pipe = fullPipeCache.get(key);
    if (!pipe) {
      const spec = fullPipeSpecs[name];
      pipe = device.createRenderPipeline(makeFullPipelineDesc(key, spec.module, spec.entry, spec.bgl, fmt));
      fullPipeCache.set(key, pipe);
    }
    return pipe;
  }

  const blitBlendStates = {
    over: {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    },
    add: {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    },
    max: {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
    },
    none: undefined,
  };
  const plBlit2d = device.createPipelineLayout({ bindGroupLayouts: [bglBlit2d] });
  const plBlitExt = device.createPipelineLayout({ bindGroupLayouts: [bglBlitExt] });
  const blitPipeCache = new Map();
  function makeBlitPipelineDesc(isExternal, targetFmt, blendMode) {
    const mode = blendMode || 'over';
    const key = (isExternal ? 'ext:' : '2d:') + targetFmt + ':' + mode;
    const module = isExternal ? modBlitExt : modBlit2d;
    const blend = blitBlendStates[mode];
    return {
      key,
      desc: {
        label: 'blit-' + key,
        layout: isExternal ? plBlitExt : plBlit2d,
        vertex: { module, entryPoint: 'vs_blit' },
        fragment: {
          module,
          entryPoint: 'fs_blit',
          targets: [{ format: targetFmt, ...(blend ? { blend } : {}) }],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
      },
    };
  }
  function getBlitPipeline(isExternal, targetFmt, blendMode) {
    const mode = blendMode || 'over';
    const key = (isExternal ? 'ext:' : '2d:') + targetFmt + ':' + mode;
    let pipe = blitPipeCache.get(key);
    if (!pipe) {
      pipe = device.createRenderPipeline(makeBlitPipelineDesc(isExternal, targetFmt, mode).desc);
      blitPipeCache.set(key, pipe);
    }
    return pipe;
  }

  // Compile all built-in fullscreen pipelines and hot blit variants in parallel (critical for D3D12 cold-start)
  const hotBlitSpecs = [
    makeBlitPipelineDesc(false, OFFSCREEN_FORMAT, 'over'),
    makeBlitPipelineDesc(false, OFFSCREEN_FORMAT, 'none'),
    makeBlitPipelineDesc(true, OFFSCREEN_FORMAT, 'over'),
    ...(presentationFormat !== OFFSCREEN_FORMAT ? [
      makeBlitPipelineDesc(false, presentationFormat, 'over'),
      makeBlitPipelineDesc(true, presentationFormat, 'none'),
    ] : []),
  ];
  const [
    ...compiledStartupPipes
  ] = await Promise.all([
    ...fullPipeNames.map(name => {
      const spec = fullPipeSpecs[name];
      return createPipeAsync(makeFullPipelineDesc(name + ':' + OFFSCREEN_FORMAT, spec.module, spec.entry, spec.bgl, OFFSCREEN_FORMAT));
    }),
    ...hotBlitSpecs.map(spec => createPipeAsync(spec.desc)),
  ]);
  for (let i = 0; i < fullPipeNames.length; i++) {
    fullPipeCache.set(fullPipeNames[i] + ':' + OFFSCREEN_FORMAT, compiledStartupPipes[i]);
  }
  const pipeVideoNorm2d = fullPipeCache.get('videoNorm2d:' + OFFSCREEN_FORMAT);
  const pipeVideoNormExt = fullPipeCache.get('videoNormExt:' + OFFSCREEN_FORMAT);
  const pipeRgbaPack = fullPipeCache.get('rgbaPack:' + OFFSCREEN_FORMAT);
  for (let i = 0; i < hotBlitSpecs.length; i++) {
    blitPipeCache.set(hotBlitSpecs[i].key, compiledStartupPipes[fullPipeNames.length + i]);
  }
  const blitBindGroupCache = new WeakMap();
  function getBlit2dBindGroup(buf, srcView) {
    let byBuf = blitBindGroupCache.get(srcView);
    if (!byBuf) {
      byBuf = new Map();
      blitBindGroupCache.set(srcView, byBuf);
    }
    let bg = byBuf.get(buf);
    if (!bg) {
      bg = device.createBindGroup({
        layout: bglBlit2d,
        entries: [
          { binding: 0, resource: { buffer: buf, offset: 0, size: 144 } },
          { binding: 1, resource: linearSampler },
          { binding: 2, resource: srcView },
        ],
      });
      byBuf.set(buf, bg);
    }
    return bg;
  }

  // Reusable scratch uniform views (avoid per-draw TypedArray allocations)
  const blitU = new Float32Array(36);
  const videoNormU = new Float32Array(36);
  const packU = new Float32Array(8);
  const blendU = new Float32Array(4);
  const matteU = new Float32Array(4);
  const blurU = new Float32Array(8);
  const borderU = new Float32Array(16);
  const shadowCompU = new Float32Array(12);
  const dissolveU = new Float32Array(4);
  const rgbTransferBuf = new ArrayBuffer(144);
  const rgbTransferF32 = new Float32Array(rgbTransferBuf);
  const rgbTransferI32 = new Int32Array(rgbTransferBuf);
  const rgbTransferU32 = new Uint32Array(rgbTransferBuf);
  const detailBlurU = new Float32Array(4);
  const detailBuf = new ArrayBuffer(64);
  const detailF32 = new Float32Array(detailBuf);
  const detailU32 = new Uint32Array(detailBuf);
  const customBuiltinsU = new Float32Array(16);

  // 1x1x1 dummy 3D LUT texture for rgbTransfer when LUT is inactive
  const emptyLutTex = device.createTexture({
    size: [1, 1, 1],
    dimension: '3d',
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: emptyLutTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1]);
  const emptyLutView = emptyLutTex.createView({ dimension: '3d' });
  const resolveCorrection = createCorrectionTextures(device, destroyResource);

  // Double-buffered Sink B readback slots (copyTextureToBuffer + mapAsync)
  let packSurf = null;
  const readbackSlots = [
    { buf: null, byteLength: 0, bytesPerRow: 0, width: 0, height: 0, mapPromise: null },
    { buf: null, byteLength: 0, bytesPerRow: 0, width: 0, height: 0, mapPromise: null },
  ];
  function ensurePackSurface(width, height) {
    if (packSurf && packSurf.width === width && packSurf.height === height) return packSurf;
    if (packSurf) { destroyResource(packSurf.tex); packSurf = null; }
    const tex = device.createTexture({
      size: [width, height, 1],
      format: OFFSCREEN_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    packSurf = { tex, view: tex.createView(), width, height };
    return packSurf;
  }
  function startReadbackSlot(slotIndex, srcTex, width, height) {
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error('Invalid readback slot ' + slotIndex);
    if (slot.mapPromise) discardPackedSlot(slotIndex);
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const byteLength = bytesPerRow * height;
    if (!slot.buf || slot.byteLength < byteLength) {
      if (slot.buf) { try { slot.buf.destroy(); } catch {} }
      slot.buf = device.createBuffer({
        size: byteLength,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      slot.byteLength = byteLength;
    }
    slot.bytesPerRow = bytesPerRow;
    slot.width = width;
    slot.height = height;
    const enc = ensureEncoder();
    enc.copyTextureToBuffer(
      { texture: srcTex },
      { buffer: slot.buf, bytesPerRow, rowsPerImage: height },
      [width, height, 1],
    );
    flushEncoder();
    const p = slot.buf.mapAsync(GPUMapMode.READ, 0, byteLength);
    p.catch(() => {});
    slot.mapPromise = p;
    assertAlive('startReadbackSlot');
  }
  async function readPackedSlot(slotIndex, dst, signal) {
    const slot = readbackSlots[slotIndex];
    if (!slot || !slot.buf || !slot.mapPromise) throw new Error('Readback slot ' + slotIndex + ' has no pending readback.');
    const p = slot.mapPromise;
    const width = slot.width, height = slot.height, bytesPerRow = slot.bytesPerRow;
    const needed = bytesPerRow * height;
    const tightRow = width * 4;
    const tightTotal = tightRow * height;
    if (dst.byteLength < tightTotal) throw new Error('Readback destination buffer too small.');
    try {
      await waitForFrame(p, signal);
    } catch (err) {
      slot.mapPromise = null;
      p.then(() => { try { slot.buf?.unmap(); } catch {} }, () => {});
      throw err;
    }
    slot.mapPromise = null;
    assertAlive('readPackedSlot');
    const mapped = new Uint8Array(slot.buf.getMappedRange(0, needed));
    if (bytesPerRow === tightRow) {
      dst.set(mapped.subarray(0, tightTotal));
    } else {
      for (let y = 0; y < height; y++) {
        dst.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + tightRow), y * tightRow);
      }
    }
    slot.buf.unmap();
    return tightTotal;
  }
  function discardPackedSlot(slotIndex) {
    const slot = readbackSlots[slotIndex];
    if (!slot) return;
    const p = slot.mapPromise;
    slot.mapPromise = null;
    if (p) {
      const buf = slot.buf;
      p.then(() => { try { buf?.unmap(); } catch {} }, () => {});
    }
  }

  // Pooled offscreen GPUTexture surfaces (LRU capped at 256 MiB / 48 surfaces)
  const surfaceBuckets = new Map();
  const surfaceLru = [];
  let surfacePoolBytes = 0;
  const maxSurfacePoolBytes = 256 * 1024 * 1024;
  const maxSurfacePoolCount = 48;

  function surfView(s) {
    return s?.view ?? s?.tex?.view ?? null;
  }
  function surfTex(s) {
    return s?.tex?.tex ?? s?.tex ?? null;
  }
  function surfTarget(s) {
    return { tex: surfTex(s), view: surfView(s), format: s?.format || OFFSCREEN_FORMAT, isScreen: false };
  }

  function acquireSurface(width, height, region, format = OFFSCREEN_FORMAT) {
    assertAlive('acquireSurface');
    const w = Math.max(1, Math.min(maxTexSize, width | 0));
    const h = Math.max(1, Math.min(maxTexSize, height | 0));
    const fmt = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    if (fmt === FLOAT16_FORMAT) statFloat16Surfaces += 1;
    const key = fmt + ':' + w + 'x' + h;
    const bucket = surfaceBuckets.get(key);
    if (bucket && bucket.length > 0) {
      const s = bucket.pop();
      const idx = surfaceLru.indexOf(s);
      if (idx >= 0) surfaceLru.splice(idx, 1);
      surfacePoolBytes -= s.bytes;
      s.region = region;
      return s;
    }
    const bpp = fmt === FLOAT16_FORMAT ? 8 : 4;
    const tex = device.createTexture({
      size: [w, h, 1],
      format: fmt,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    });
    return { tex, view: tex.createView(), width: w, height: h, format: fmt, bytes: w * h * bpp, region, pooled: true };
  }

  function releaseSurface(surface) {
    if (!surface) return;
    if (activePassView !== null && activePassView === surface.view) endActivePass();
    if (typeof surface.__consumeDag === 'function') {
      surface.__consumeDag();
      return;
    }
    if (!surface.pooled) return;
    if (disposed || deviceLost) {
      destroyResource(surface.tex);
      return;
    }
    const fmt = surface.format || OFFSCREEN_FORMAT;
    const key = fmt + ':' + surface.width + 'x' + surface.height;
    let bucket = surfaceBuckets.get(key);
    if (!bucket) { bucket = []; surfaceBuckets.set(key, bucket); }
    bucket.push(surface);
    surfaceLru.push(surface);
    surfacePoolBytes += surface.bytes;
    while ((surfacePoolBytes > maxSurfacePoolBytes || surfaceLru.length > maxSurfacePoolCount) && surfaceLru.length > 0) {
      const old = surfaceLru.shift();
      const oldKey = (old.format || OFFSCREEN_FORMAT) + ':' + old.width + 'x' + old.height;
      const ob = surfaceBuckets.get(oldKey);
      if (ob) {
        const idx = ob.indexOf(old);
        if (idx >= 0) ob.splice(idx, 1);
      }
      surfacePoolBytes -= old.bytes;
      destroyResource(old.tex);
    }
  }

  function clearSurfacePool() {
    for (const s of surfaceLru) destroyResource(s.tex);
    surfaceLru.length = 0;
    surfaceBuckets.clear();
    surfacePoolBytes = 0;
  }

  const imageTextures = new Map();
  const videoTextures = new Map();
  const canvasTextures = new Map();
  const pathMaskTextures = new Map();
  const spriteAtlasCache = new Map();
  const canvasCheckpoints = new Map();
  const maxCheckpointsPerNode = 64;
  let pathMaskCanvasA = null;
  let pathMaskCanvasB = null;
  const lutTexCache = new Map();
  const evaluatorCache = new Map();
  const customPipelineCache = new Map();
  const customGroup0BglCache = new Map();
  const customGroup1Bgl = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
  });
  let externalUploadTex = null;

  function cloneCheckpointSnapshot(value) {
    try { return structuredClone(value); } catch { return value; }
  }
  function findNearestCheckpoint(cpKey, targetSec) {
    const list = canvasCheckpoints.get(cpKey);
    if (!list || list.length === 0) return null;
    let best = null;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (item.timeSec <= targetSec + 1e-6 && (!best || item.timeSec > best.timeSec)) best = item;
    }
    return best;
  }
  function saveCheckpoint(cpKey, frameIdx, timeSec, snapshot) {
    if (snapshot === undefined) return;
    let list = canvasCheckpoints.get(cpKey);
    if (!list) { list = []; canvasCheckpoints.set(cpKey, list); }
    const cloned = cloneCheckpointSnapshot(snapshot);
    const existing = list.findIndex(item => item.frame === frameIdx);
    if (existing >= 0) {
      list[existing] = { frame: frameIdx, timeSec, snapshot: cloned };
      return;
    }
    list.push({ frame: frameIdx, timeSec, snapshot: cloned });
    if (list.length > maxCheckpointsPerNode) {
      list.sort((a, b) => a.frame - b.frame);
      while (list.length > maxCheckpointsPerNode) {
        const dropIdx = list.length > 2 ? 1 : 0;
        list.splice(dropIdx, 1);
      }
    }
  }

  function segmentAt(frame) {
    const segs = state.document.segments;
    if (!Array.isArray(segs) || segs.length === 0) return null;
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

  function getGpuInfo() {
    return {
      backend: 'webgpu',
      vendor,
      renderer,
      hardwareAccelerated: !isFallback,
      htmlRasterizer: canUseHtmlInCanvas ? 'html-in-canvas' : 'svg-foreign-object',
      brokenCanvasSwapchain,
      brokenCopyExternalImage,
    };
  }

  const isMacPlatform = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '');
  function needsUndoBt709Apple(source) {
    if (!isMacPlatform || !source) return false;
    if (source.format !== 'NV12') return false;
    const tr = source.colorSpace?.transfer;
    const mat = source.colorSpace?.matrix;
    if (mat === 'smpte170m' || mat === 'bt470bg') return false;
    return tr === 'bt709';
  }
  function isOpaqueVideoSource(source) {
    if (!source) return false;
    if (typeof source.format === 'string') return !source.format.includes('A');
    return false;
  }

  function createUploadTexture(w, h) {
    const tex = device.createTexture({
      size: [Math.max(1, w), Math.max(1, h), 1],
      format: OFFSCREEN_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    return { tex, view: tex.createView(), width: w, height: h };
  }

  let rgbaUploadScratch = null;
  function uploadRgbaToTexture(entry, src, opts) {
    const w = src.width, h = src.height;
    const raw = src.pixels;
    const skipPremul = opts?.opaque === true || opts?.premultiplied === true;
    const rowBytes = w * 4;
    if (skipPremul) {
      device.queue.writeTexture(
        { texture: entry.tex },
        raw,
        { bytesPerRow: rowBytes, rowsPerImage: h },
        [w, h, 1],
      );
      return;
    }
    const needed = rowBytes * h;
    if (!rgbaUploadScratch || rgbaUploadScratch.byteLength < needed) {
      rgbaUploadScratch = new Uint8Array(needed);
    }
    const dst = rgbaUploadScratch;
    for (let i = 0; i < needed; i += 4) {
      const a = raw[i + 3];
      if (a === 255) {
        dst[i] = raw[i]; dst[i + 1] = raw[i + 1]; dst[i + 2] = raw[i + 2]; dst[i + 3] = 255;
      } else if (a === 0) {
        dst[i] = 0; dst[i + 1] = 0; dst[i + 2] = 0; dst[i + 3] = 0;
      } else {
        const f = a / 255;
        dst[i] = Math.round(raw[i] * f);
        dst[i + 1] = Math.round(raw[i + 1] * f);
        dst[i + 2] = Math.round(raw[i + 2] * f);
        dst[i + 3] = a;
      }
    }
    device.queue.writeTexture(
      { texture: entry.tex },
      dst.subarray(0, needed),
      { bytesPerRow: rowBytes, rowsPerImage: h },
      [w, h, 1],
    );
  }

  let svgUploadCanvas = null;
  let uploadScratchCanvas = null;
  let uploadScratchCtx = null;
  function uploadDomTexture(entry, source, opts) {
    // Flush any pending draw referencing old contents before overwriting the same texture
    if (currentEncoder) flushEncoder();
    const opaque = opts?.opaque === true;
    const premultiplied = opts?.premultiplied === true;
    if (source && source.kind === 'rgba' && source.pixels instanceof Uint8Array) {
      uploadRgbaToTexture(entry, source, { opaque, premultiplied });
      return;
    }
    if (brokenCopyExternalImage) {
      const w = entry.width, h = entry.height;
      if (!uploadScratchCanvas) {
        uploadScratchCanvas = document.createElement('canvas');
        uploadScratchCtx = uploadScratchCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (uploadScratchCanvas.width !== w) uploadScratchCanvas.width = w;
      if (uploadScratchCanvas.height !== h) uploadScratchCanvas.height = h;
      uploadScratchCtx.globalCompositeOperation = 'copy';
      uploadScratchCtx.drawImage(source, 0, 0, w, h);
      const imgData = uploadScratchCtx.getImageData(0, 0, w, h);
      uploadRgbaToTexture(
        entry,
        { width: w, height: h, pixels: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength) },
        { opaque, premultiplied },
      );
      return;
    }
    let uploadSrc = source;
    if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
      const srcUrl = source.currentSrc || source.src || '';
      if (srcUrl.startsWith('data:image/svg+xml')) {
        if (!svgUploadCanvas) svgUploadCanvas = document.createElement('canvas');
        if (svgUploadCanvas.width !== entry.width) svgUploadCanvas.width = entry.width;
        if (svgUploadCanvas.height !== entry.height) svgUploadCanvas.height = entry.height;
        const c2 = svgUploadCanvas.getContext('2d');
        c2.clearRect(0, 0, entry.width, entry.height);
        c2.drawImage(source, 0, 0, entry.width, entry.height);
        uploadSrc = svgUploadCanvas;
      }
    }
    device.queue.copyExternalImageToTexture(
      { source: uploadSrc, flipY: false },
      { texture: entry.tex, premultipliedAlpha: !opaque && !premultiplied },
      [entry.width, entry.height],
    );
  }

  function clearTarget(target, rgba) {
    endActivePass();
    const enc = ensureRawEncoder();
    activePass = enc.beginRenderPass({
      colorAttachments: [{
        view: target.view,
        clearValue: { r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3] },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    activePassView = target.view;
    activePassW = -1;
    activePassH = -1;
  }

  function drawQuad(target, targetRegion, targetW, targetH, srcView, quadRect, worldMatrix, opacity, clipRect, clipRadius = 0, blendMode = 'over', uvRect = null, uvRot = 0, externalSource = null) {
    const isExternal = externalSource !== null;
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
    blitU[31] = (isExternal && needsUndoBt709Apple(externalSource)) ? 1 : 0;
    blitU[32] = clipRect && clipRadius > 0 ? clipRadius : 0;
    blitU[33] = 0; blitU[34] = 0; blitU[35] = 0;

    const uBinding = writeUniformFloats(blitU);
    const pipe = getBlitPipeline(isExternal, target.format, blendMode);
    const bg = isExternal
      ? device.createBindGroup({
          layout: bglBlitExt,
          entries: [
            { binding: 0, resource: uBinding },
            { binding: 1, resource: linearSampler },
            { binding: 2, resource: device.importExternalTexture({ source: externalSource }) },
          ],
        })
      : getBlit2dBindGroup(uBinding.buffer, srcView);
    if (!activePass || activePassView !== target.view) {
      endActivePass();
      const enc = ensureRawEncoder();
      activePass = enc.beginRenderPass({
        colorAttachments: [{
          view: target.view,
          loadOp: 'load',
          storeOp: 'store',
        }],
      });
      activePassView = target.view;
      activePassW = -1;
      activePassH = -1;
    }
    if (activePassW !== targetW || activePassH !== targetH) {
      activePass.setViewport(0, 0, targetW, targetH, 0, 1);
      activePassW = targetW;
      activePassH = targetH;
    }
    activePass.setPipeline(pipe);
    if (isExternal) {
      activePass.setBindGroup(0, bg);
    } else {
      activePass.setBindGroup(0, bg, [uBinding.offset]);
    }
    activePass.draw(6);
    // Flush external texture immediately so GPUExternalTexture never expires across a subsequent await.
    if (isExternal) flushEncoder();
  }

  function runVideoNormPass(outSurf, srcRes, isExternal, rotDeg, colorRemap, cst, forceOpaque, undoBt709Apple) {
    if (colorRemap) {
      const m = colorRemap.matrix;
      videoNormU[0] = m[0]; videoNormU[1] = m[1]; videoNormU[2] = m[2]; videoNormU[3] = 0;
      videoNormU[4] = m[3]; videoNormU[5] = m[4]; videoNormU[6] = m[5]; videoNormU[7] = 0;
      videoNormU[8] = m[6]; videoNormU[9] = m[7]; videoNormU[10] = m[8]; videoNormU[11] = 0;
      videoNormU[12] = colorRemap.offset[0]; videoNormU[13] = colorRemap.offset[1]; videoNormU[14] = colorRemap.offset[2]; videoNormU[15] = 1;
    } else {
      videoNormU[0] = 1; videoNormU[1] = 0; videoNormU[2] = 0; videoNormU[3] = 0;
      videoNormU[4] = 0; videoNormU[5] = 1; videoNormU[6] = 0; videoNormU[7] = 0;
      videoNormU[8] = 0; videoNormU[9] = 0; videoNormU[10] = 1; videoNormU[11] = 0;
      videoNormU[12] = 0; videoNormU[13] = 0; videoNormU[14] = 0; videoNormU[15] = 0;
    }
    if (cst) {
      const m = cst.gamutMatrix;
      videoNormU[16] = m[0]; videoNormU[17] = m[1]; videoNormU[18] = m[2]; videoNormU[19] = 0;
      videoNormU[20] = m[3]; videoNormU[21] = m[4]; videoNormU[22] = m[5]; videoNormU[23] = 0;
      videoNormU[24] = m[6]; videoNormU[25] = m[7]; videoNormU[26] = m[8]; videoNormU[27] = 0;
      videoNormU[28] = rotDeg || 0;
      videoNormU[29] = 1;
      videoNormU[30] = cst.transferId;
      videoNormU[31] = forceOpaque ? 1 : 0;
    } else {
      videoNormU[16] = 1; videoNormU[17] = 0; videoNormU[18] = 0; videoNormU[19] = 0;
      videoNormU[20] = 0; videoNormU[21] = 1; videoNormU[22] = 0; videoNormU[23] = 0;
      videoNormU[24] = 0; videoNormU[25] = 0; videoNormU[26] = 1; videoNormU[27] = 0;
      videoNormU[28] = rotDeg || 0;
      videoNormU[29] = 0;
      videoNormU[30] = 0;
      videoNormU[31] = forceOpaque ? 1 : 0;
    }
    videoNormU[32] = undoBt709Apple ? 1 : 0;
    videoNormU[33] = 0; videoNormU[34] = 0; videoNormU[35] = 0;

    const uBinding = writeUniformFloats(videoNormU);
    const bg = device.createBindGroup({
      layout: isExternal ? bglU1ExtSamp : bglU1Tex1Samp,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: srcRes },
      ],
    });
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: outSurf.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }],
    });
    pass.setViewport(0, 0, outSurf.width, outSurf.height, 0, 1);
    pass.setPipeline(isExternal ? pipeVideoNormExt : pipeVideoNorm2d);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    if (isExternal) flushEncoder();
  }

  function runGaussianBlurPass(outSurf, srcView, dirX, dirY, regionW, regionH, radius, density, opacity, mode) {
    blurU[0] = dirX; blurU[1] = dirY; blurU[2] = regionW; blurU[3] = regionH;
    blurU[4] = radius; blurU[5] = density; blurU[6] = opacity; blurU[7] = mode;
    const uBinding = writeUniformFloats(blurU);
    const bg = device.createBindGroup({
      layout: bglU1Tex1Samp,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: srcView },
      ],
    });
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: outSurf.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }],
    });
    pass.setViewport(0, 0, outSurf.width, outSurf.height, 0, 1);
    pass.setPipeline(getFullPipeline('gaussianBlur', outSurf.format));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  function presentExternalSource(source, outputDensity = 1) {
    assertAlive('presentExternalSource-enter');
    if (!source) return false;
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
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
    const screenTex = ctx.getCurrentTexture();
    const screenTarget = { tex: screenTex, view: screenTex.createView(), format: presentationFormat, isScreen: true };
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    clearTarget(screenTarget, [0, 0, 0, 0]);
    const canImportExt = typeof VideoFrame === 'function' && source instanceof VideoFrame && isOpaqueVideoSource(source);
    if (canImportExt) {
      drawQuad(screenTarget, canvasRegion, pixelW, pixelH, null, canvasRegion, mat4Identity(), 1, null, 0, 'none', null, 0, source);
    } else {
      const srcW = source.displayWidth || source.codedWidth || source.videoWidth || source.naturalWidth || source.width || 0;
      const srcH = source.displayHeight || source.codedHeight || source.videoHeight || source.naturalHeight || source.height || 0;
      if (srcW <= 0 || srcH <= 0) return false;
      if (!externalUploadTex || externalUploadTex.width !== srcW || externalUploadTex.height !== srcH) {
        if (externalUploadTex) destroyResource(externalUploadTex.tex);
        externalUploadTex = createUploadTexture(srcW, srcH);
      }
      uploadDomTexture(externalUploadTex, source, { opaque: isOpaqueVideoSource(source) });
      drawQuad(screenTarget, canvasRegion, pixelW, pixelH, externalUploadTex.view, canvasRegion, mat4Identity(), 1, null, 0, 'none');
      flushEncoder();
    }
    assertAlive('presentExternalSource-commit');
    return true;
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
      if (entry) destroyResource(entry.tex);
      if (cst !== null) {
        const raw = createUploadTexture(img.naturalWidth, img.naturalHeight);
        uploadDomTexture(raw, img, { opaque, premultiplied });
        const dstTex = device.createTexture({
          size: [img.naturalWidth, img.naturalHeight, 1],
          format: OFFSCREEN_FORMAT,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
        });
        const dstView = dstTex.createView();
        runVideoNormPass({ view: dstView, width: img.naturalWidth, height: img.naturalHeight }, raw.view, false, 0, null, cst, opaque, false);
        flushEncoder();
        destroyResource(raw.tex);
        entry = { tex: dstTex, view: dstView, key, width: img.naturalWidth, height: img.naturalHeight };
        imageTextures.set(nodeId, entry);
      } else {
        const created = createUploadTexture(img.naturalWidth, img.naturalHeight);
        uploadDomTexture(created, img, { opaque, premultiplied });
        entry = { ...created, key };
        imageTextures.set(nodeId, entry);
      }
    }
    return { tex: entry.tex, view: entry.view, width: entry.width, height: entry.height, region: node.reference, pooled: false };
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

  function materializeExternalSurface(surf) {
    if (!surf || !surf.externalSource) return surf;
    const out = acquireSurface(surf.width, surf.height, surf.region);
    const rotDeg = surf.uvRot === 1 ? 90 : surf.uvRot === 2 ? 180 : surf.uvRot === 3 ? 270 : 0;
    const ext = device.importExternalTexture({ source: surf.externalSource });
    runVideoNormPass(out, ext, true, rotDeg, null, null, true, needsUndoBt709Apple(surf.externalSource));
    return out;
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

    const activeInterp = videoEntry.activeInterpretation ?? videoEntry.interpretation;
    const opaque = activeInterp?.picture?.alphaMode === 'opaque' || isOpaqueVideoSource(src);
    const premultiplied = activeInterp?.picture?.alphaMode === 'premultiplied'
      && (isCoded || (src && src.kind === 'rgba'));
    const norm = videoNormalizationPlan(videoEntry, src);
    const isExternalVf = !brokenCopyExternalImage && typeof VideoFrame === 'function' && src instanceof VideoFrame && opaque;

    if (isExternalVf) {
      if (norm === null) {
        return { tex: null, view: null, externalSource: src, uvRot: 0, width: w, height: h, region: node.reference, pooled: false };
      }
      if (!norm.nonSquareSar && norm.colorRemap === null && norm.cst === null) {
        const uvRot = norm.rot === 90 ? 1 : norm.rot === 180 ? 2 : norm.rot === 270 ? 3 : 0;
        const dw = (uvRot === 1 || uvRot === 3) ? h : w;
        const dh = (uvRot === 1 || uvRot === 3) ? w : h;
        return { tex: null, view: null, externalSource: src, uvRot, width: dw, height: dh, region: node.reference, pooled: false };
      }
      const sarRatio = norm.nonSquareSar ? (norm.sar.numerator / norm.sar.denominator) : 1;
      const rawW = w * sarRatio;
      const rawH = h;
      const rotated = norm.rot === 90 || norm.rot === 270;
      const outW = Math.max(1, Math.min(maxTexSize, Math.round(rotated ? rawH : rawW)));
      const outH = Math.max(1, Math.min(maxTexSize, Math.round(rotated ? rawW : rawH)));
      const out = acquireSurface(outW, outH, node.reference);
      const ext = device.importExternalTexture({ source: src });
      runVideoNormPass(out, ext, true, norm.rot, norm.colorRemap, norm.cst, norm.forceOpaque, needsUndoBt709Apple(src));
      return out;
    }

    let entry = videoTextures.get(node.sourceId);
    if (!entry || entry.width !== w || entry.height !== h) {
      if (entry) destroyResource(entry.tex);
      entry = createUploadTexture(w, h);
      videoTextures.set(node.sourceId, entry);
    }
    uploadDomTexture(entry, src, { opaque, premultiplied });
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
    runVideoNormPass(out, entry.view, false, norm.rot, norm.colorRemap, norm.cst, norm.forceOpaque, false);
    return out;
  }

  // Modular HTML leaf rasterizer backed by thin mutable texture slot wrappers
  const htmlLeafRasterizer = createHtmlLeafRasterizer({
    getState: () => state,
    getCanvas: () => canvas,
    getMaxTexSize: () => maxTexSize,
    assertAlive,
    createContextLostError: createDeviceLostError,
    waitForFrame,
    get canUseHtmlInCanvas() { return canUseHtmlInCanvas; },
    ensureDrawableTarget: (nodeId, el, refW, refH, padL, padT, padR, padB) =>
      ensureDrawableTarget(nodeId, el, refW, refH, padL, padT, padR, padB),
    waitDrawablePaint: (frameToken, layoutChanged, signal) =>
      waitDrawablePaint(canvas, frameToken, layoutChanged, signal),
    createTexture: () => ({ tex: null, view: null, width: 0, height: 0 }),
    deleteTexture: (slot) => {
      if (slot && slot.tex) {
        destroyResource(slot.tex);
        slot.tex = null;
        slot.view = null;
        slot.width = 0;
        slot.height = 0;
      }
    },
    uploadDomImage: (slot, img) => {
      const w = Math.max(1, img.naturalWidth || img.width || 1);
      const h = Math.max(1, img.naturalHeight || img.height || 1);
      if (!slot.tex || slot.width !== w || slot.height !== h) {
        if (slot.tex) destroyResource(slot.tex);
        const created = createUploadTexture(w, h);
        slot.tex = created.tex;
        slot.view = created.view;
        slot.width = w;
        slot.height = h;
      }
      uploadDomTexture(slot, img, { opaque: false, premultiplied: false });
    },
    uploadHtmlElement: (slot, targetEl, width, height, needsAlloc, useExplicitSize, probeExplicit) => {
      if (currentEncoder) flushEncoder();
      if (needsAlloc || !slot.tex || slot.width !== width || slot.height !== height) {
        if (slot.tex) destroyResource(slot.tex);
        const created = createUploadTexture(width, height);
        slot.tex = created.tex;
        slot.view = created.view;
        slot.width = width;
        slot.height = height;
      }
      // Clear target texture before uploading drawable element so transparent margins never carry stale pixels.
      clearTarget({ tex: slot.tex, view: slot.view, format: OFFSCREEN_FORMAT, isScreen: false }, [0, 0, 0, 0]);
      flushEncoder();
      let readWidth = false;
      try {
        if (hasWebGpuHicDraw) {
          if (useExplicitSize) {
            const sizeObj = probeExplicit
              ? { get width() { readWidth = true; return width; }, height }
              : { width, height };
            device.queue.drawElementImageToTexture(
              { source: targetEl },
              { texture: slot.tex, premultipliedAlpha: true, size: sizeObj },
            );
          } else {
            device.queue.drawElementImageToTexture(
              { source: targetEl },
              { texture: slot.tex, premultipliedAlpha: true },
            );
          }
        } else if (hasWebGpuHicCopy) {
          if (useExplicitSize) {
            const dstObj = probeExplicit
              ? { destination: { texture: slot.tex, premultipliedAlpha: true }, get width() { readWidth = true; return width; }, height }
              : { destination: { texture: slot.tex, premultipliedAlpha: true }, width, height };
            device.queue.copyElementImageToTexture({ source: targetEl }, dstObj);
          } else {
            device.queue.copyElementImageToTexture(
              { source: targetEl },
              { destination: { texture: slot.tex, premultipliedAlpha: true } },
            );
          }
        } else {
          throw new Error('WebGPU HTML-in-Canvas queue upload unavailable.');
        }
      } catch (err) {
        // Disable HIC fast path if this browser build rejects the WebGPU HTML-in-Canvas call shape.
        canUseHtmlInCanvas = false;
        throw err;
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

  const canvasInputCanvases = new Map();
  function disposeCanvasInputEntry(entry) {
    if (!entry) return;
    if (entry.mode === 'webgpu') {
      try { entry.ctx?.unconfigure(); } catch {}
    }
    if (entry.staging) {
      try { entry.staging.destroy(); } catch {}
      entry.staging = null;
      entry.stagingBytes = 0;
    }
  }
  function pruneCanvasInputsForOwner(ownerNodeId) {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (entry.ownerNodeId === ownerNodeId) {
        disposeCanvasInputEntry(entry);
        canvasInputCanvases.delete(k);
      }
    }
  }
  async function surfaceToInputCanvas(ownerNodeId, key, surface, signal) {
    assertAlive('surfaceToInputCanvas-enter');
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);
    // Hardware WebGPU fast path: GPU-to-GPU blit into a per-input WebGPU-configured <canvas>
    // (handles rgba8unorm, rgba16float, and external VideoFrame sources with zero CPU readback).
    if (!brokenCanvasSwapchain) {
      let entry = canvasInputCanvases.get(key);
      if (!entry || entry.mode !== 'webgpu') {
        if (entry) disposeCanvasInputEntry(entry);
        const c = document.createElement('canvas');
        c.width = width;
        c.height = height;
        const wgpuCtx = c.getContext('webgpu');
        if (wgpuCtx) {
          wgpuCtx.configure({
            device,
            format: presentationFormat,
            alphaMode: 'premultiplied',
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
          });
          entry = { mode: 'webgpu', ownerNodeId, canvas: c, ctx: wgpuCtx, width, height };
          canvasInputCanvases.set(key, entry);
        }
      }
      if (entry && entry.mode === 'webgpu') {
        entry.ownerNodeId = ownerNodeId;
        if (entry.width !== width || entry.height !== height) {
          entry.canvas.width = width;
          entry.canvas.height = height;
          entry.width = width;
          entry.height = height;
        }
        const dstTex = entry.ctx.getCurrentTexture();
        const dstTarget = { tex: dstTex, view: dstTex.createView(), format: presentationFormat, isScreen: false };
        const r = surface.region || { x: 0, y: 0, width, height };
        clearTarget(dstTarget, [0, 0, 0, 0]);
        if (surface.externalSource) {
          drawQuad(dstTarget, r, width, height, null, r, mat4Identity(), 1, null, 0, 'none', null, surface.uvRot || 0, surface.externalSource);
        } else {
          drawQuad(dstTarget, r, width, height, surfView(surface), r, mat4Identity(), 1, null, 0, 'none');
        }
        flushEncoder();
        return entry.canvas;
      }
    }

    // Software / brokenCanvasSwapchain fallback: GPU unpremultiply pack + pooled staging buffer readback.
    statCanvasInputCpuReadbacks += 1;
    let owned = null;
    const srcSurf = surface.externalSource ? (owned = materializeExternalSurface(surface)) : surface;
    const unpacked = acquireSurface(width, height, srcSurf.region, OFFSCREEN_FORMAT);
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const byteLength = bytesPerRow * height;
    let entry = canvasInputCanvases.get(key);
    if (!entry || entry.mode !== '2d') {
      if (entry) disposeCanvasInputEntry(entry);
      const c = document.createElement('canvas');
      entry = { mode: '2d', ownerNodeId, canvas: c, ctx: c.getContext('2d'), staging: null, stagingBytes: 0, imageData: null, width: 0, height: 0 };
      canvasInputCanvases.set(key, entry);
    }
    entry.ownerNodeId = ownerNodeId;
    if (!entry.staging || entry.stagingBytes < byteLength || entry.staging.mapState !== 'unmapped') {
      if (entry.staging) { try { entry.staging.destroy(); } catch {} }
      entry.staging = device.createBuffer({
        size: byteLength,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      entry.stagingBytes = byteLength;
    }
    const staging = entry.staging;
    let isMapped = false;
    let mapP = null;
    try {
      packU[0] = 0; packU[1] = 0; packU[2] = 0; packU[3] = 0;
      packU[4] = 1; packU[5] = 0; packU[6] = 0; packU[7] = 0;
      const uBinding = writeUniformFloats(packU);
      const bg = device.createBindGroup({
        layout: bglPack,
        entries: [
          { binding: 0, resource: uBinding },
          { binding: 1, resource: surfView(srcSurf) },
        ],
      });
      const enc = ensureEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: unpacked.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }],
      });
      pass.setViewport(0, 0, width, height, 0, 1);
      pass.setPipeline(pipeRgbaPack);
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      enc.copyTextureToBuffer(
        { texture: unpacked.tex },
        { buffer: staging, bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
      flushEncoder();
      mapP = staging.mapAsync(GPUMapMode.READ, 0, byteLength);
      mapP.catch(() => {});
      await waitForFrame(mapP, signal);
      isMapped = true;
      assertAlive('surfaceToInputCanvas-readback');
      const mapped = new Uint8Array(staging.getMappedRange(0, byteLength));
      if (entry.width !== width || entry.height !== height || !entry.imageData) {
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.width = width;
        entry.height = height;
        entry.imageData = entry.ctx.createImageData(width, height);
      }
      const pixels = entry.imageData.data;
      const tightRow = width * 4;
      if (bytesPerRow === tightRow) {
        pixels.set(mapped.subarray(0, tightRow * height));
      } else {
        for (let y = 0; y < height; y++) {
          pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + tightRow), y * tightRow);
        }
      }
      entry.ctx.putImageData(entry.imageData, 0, 0);
      return entry.canvas;
    } finally {
      if (isMapped) {
        try { staging.unmap(); } catch {}
      } else if (mapP) {
        mapP.then(() => { try { staging.unmap(); } catch {} }, () => {});
      }
      releaseSurface(unpacked);
      if (owned) releaseSurface(owned);
    }
  }

  function deleteSpriteAtlas(nodeId) {
    const existing = spriteAtlasCache.get(nodeId);
    if (!existing) return;
    for (const page of existing.pages) destroyResource(page.tex);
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
        uploadDomTexture(created, img, { opaque: false, premultiplied: false });
        statHtmlLeafRasterizations += 1;
        builtPages.push({ tex: created.tex, view: created.view, width: pageW, height: pageH, pixelW: pw, pixelH: ph });
      }
    } catch (err) {
      for (const p of builtPages) destroyResource(p.tex);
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
    const dstTarget = surfTarget(surf);
    try {
      clearTarget(dstTarget, [0, 0, 0, 0]);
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
          drawQuad(dstTarget, region, pw, ph, page.view, quadRect, worldMat, op, spriteClip, 0, 'over', uvRect);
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
    } finally {
      leaf.currentInputs = null;
    }
    leaf.lastTimeSec = tSec;
    let entry = cached;
    if (!entry || entry.width !== pw || entry.height !== ph) {
      if (entry) destroyResource(entry.tex);
      entry = createUploadTexture(pw, ph);
    }
    uploadDomTexture(entry, c, { opaque: false, premultiplied: false });
    entry.key = cacheKey;
    canvasTextures.set(nodeId, entry);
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

    let rawEntry;
    if (isStatic && cached && cached.key === staticKey) {
      rawEntry = cached;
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

      rawEntry = cached;
      if (!rawEntry || rawEntry.width !== pw || rawEntry.height !== ph) {
        if (rawEntry) destroyResource(rawEntry.tex);
        rawEntry = createUploadTexture(pw, ph);
      }
      uploadDomTexture(rawEntry, pathMaskCanvasA, { opaque: false, premultiplied: false });
      rawEntry.key = staticKey;
      pathMaskTextures.set(nodeId, rawEntry);
    }

    if (st.feather <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon} && Math.abs(st.opacity - 1) <= ${PATH_MASK_OPACITY_EPSILON}) {
      return { tex: rawEntry.tex, view: rawEntry.view, width: pw, height: ph, region: q.region, pooled: false };
    }
    if (st.feather <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
      const out = acquireSurface(pw, ph, q.region);
      runGaussianBlurPass(out, rawEntry.view, 1, 0, q.region.width, q.region.height, 0, density, st.opacity, 1);
      return out;
    }

    const blurScale = st.feather > ${PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx} ? 0.25 : st.feather > ${PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx} ? 0.5 : 1;
    const bw = Math.max(1, Math.min(maxTexSize, Math.round(pw * blurScale)));
    const bh = Math.max(1, Math.min(maxTexSize, Math.round(ph * blurScale)));
    const blurX = acquireSurface(bw, bh, q.region);
    const out = acquireSurface(bw, bh, q.region);
    try {
      runGaussianBlurPass(blurX, rawEntry.view, 1, 0, q.region.width, q.region.height, st.feather, density * blurScale, 1, 1);
      runGaussianBlurPass(out, blurX.view, 0, 1, q.region.width, q.region.height, st.feather, density * blurScale, st.opacity, 1);
      return out;
    } finally {
      releaseSurface(blurX);
    }
  }

  function getCustomGroup0Layout(texCount) {
    let bgl = customGroup0BglCache.get(texCount);
    if (!bgl) {
      const entries = [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ];
      for (let i = 0; i < texCount; i++) {
        entries.push({ binding: 2 + i, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } });
      }
      bgl = device.createBindGroupLayout({ entries });
      customGroup0BglCache.set(texCount, bgl);
    }
    return bgl;
  }

  const customPipelinePending = new Set();
  function prepareCustomPipelineDesc(shaderIndex, passInputs, format = OFFSCREEN_FORMAT) {
    const src = state.document.compositor.shaders[shaderIndex];
    const layout = state.document.compositor.shaderLayouts?.[shaderIndex] ?? null;
    const sortedNames = Object.keys(passInputs).sort();
    const fmt = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const key = src + '\0' + sortedNames.join(',') + '\0' + (layout ? '1' : '0') + '\0' + fmt;
    const texDecls = sortedNames.map((name, idx) => '@group(0) @binding(' + (2 + idx) + ') var ' + name + ': texture_2d<f32>;').join('\n');
    const paramsDecl = layout ? '\n@group(1) @binding(0) var<uniform> u: Params;\n' : '\n';
    const code = ${JSON.stringify(wgslCustomShaderHeader)} + texDecls + paramsDecl + src;
    const bgl0 = getCustomGroup0Layout(sortedNames.length);
    const bgls = layout ? [bgl0, customGroup1Bgl] : [bgl0];
    return { key, code, bgl0, bgls, sortedNames, layout, format: fmt };
  }

  function getCustomPipeline(shaderIndex, passInputs, format = OFFSCREEN_FORMAT) {
    const src = state.document.compositor.shaders[shaderIndex];
    const layout = state.document.compositor.shaderLayouts?.[shaderIndex] ?? null;
    const sortedNames = Object.keys(passInputs).sort();
    const fmt = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const key = src + '\0' + sortedNames.join(',') + '\0' + (layout ? '1' : '0') + '\0' + fmt;
    let entry = customPipelineCache.get(key);
    if (!entry) {
      const prep = prepareCustomPipelineDesc(shaderIndex, passInputs, fmt);
      const module = device.createShaderModule({ label: 'custom-shader-' + shaderIndex, code: prep.code });
      const pipeline = device.createRenderPipeline({
        label: 'custom-pipe-' + shaderIndex + ':' + fmt,
        layout: device.createPipelineLayout({ bindGroupLayouts: prep.bgls }),
        vertex: { module, entryPoint: 'vs_full' },
        fragment: { module, entryPoint: 'main', targets: [{ format: fmt }] },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
      });
      entry = { pipeline, bgl0: prep.bgl0, sortedNames: prep.sortedNames, layout: prep.layout, scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null };
      customPipelineCache.set(key, entry);
      customPipelinePending.delete(key);
    }
    return entry;
  }

  function packCustomParams(entry, uniforms) {
    const layout = entry.layout;
    const buf = entry.scratchBuf;
    const u8 = new Uint8Array(buf);
    u8.fill(0);
    if (uniforms) {
      const f32 = new Float32Array(buf);
      const i32 = new Int32Array(buf);
      const u32 = new Uint32Array(buf);
      for (const field of layout.fields) {
        const val = uniforms[field.name];
        if (val === undefined) continue;
        const idx = field.offset >> 2;
        if (field.type === 'f32') {
          f32[idx] = typeof val === 'number' ? val : (val[0] ?? 0);
        } else if (field.type === 'i32') {
          i32[idx] = Math.trunc(typeof val === 'number' ? val : (val[0] ?? 0));
        } else if (field.type === 'u32') {
          u32[idx] = (typeof val === 'number' ? val : (val[0] ?? 0)) >>> 0;
        } else if (field.type === 'vec2f') {
          f32[idx] = val[0] ?? 0; f32[idx + 1] = val[1] ?? 0;
        } else if (field.type === 'vec3f') {
          f32[idx] = val[0] ?? 0; f32[idx + 1] = val[1] ?? 0; f32[idx + 2] = val[2] ?? 0;
        } else if (field.type === 'vec4f') {
          f32[idx] = val[0] ?? 0; f32[idx + 1] = val[1] ?? 0; f32[idx + 2] = val[2] ?? 0; f32[idx + 3] = val[3] ?? 0;
        } else if (field.type === 'mat3x3f') {
          f32[idx] = val[0] ?? 0; f32[idx + 1] = val[1] ?? 0; f32[idx + 2] = val[2] ?? 0;
          f32[idx + 4] = val[3] ?? 0; f32[idx + 5] = val[4] ?? 0; f32[idx + 6] = val[5] ?? 0;
          f32[idx + 8] = val[6] ?? 0; f32[idx + 9] = val[7] ?? 0; f32[idx + 10] = val[8] ?? 0;
        } else if (field.type === 'mat4x4f') {
          for (let k = 0; k < 16; k++) f32[idx + k] = val[k] ?? 0;
        }
      }
    }
    return writeUniformBytes(u8);
  }

  function precompileShaders() {
    if (!isAlive()) return;
    const comp = state.document.compositor;
    if (!comp || !comp.nodes) return;
    const formats = computeNodeSurfaceFormats(comp);
    for (const [nodeId, node] of Object.entries(comp.nodes)) {
      if (node.kind === 'shader') {
        const nodeFmt = formats.get(nodeId) || OFFSCREEN_FORMAT;
        const lastIdx = node.passes.length - 1;
        for (let i = 0; i < node.passes.length; i++) {
          const pass = node.passes[i];
          const passFmt = pass.precision === 'rgba16f'
            ? FLOAT16_FORMAT
            : pass.precision === 'rgba8'
              ? OFFSCREEN_FORMAT
              : (node.precision === 'rgba16f' || (i === lastIdx && nodeFmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
          try {
            const prep = prepareCustomPipelineDesc(pass.shader, pass.inputs, passFmt);
            if (customPipelineCache.has(prep.key) || customPipelinePending.has(prep.key)) continue;
            customPipelinePending.add(prep.key);
            const module = device.createShaderModule({ label: 'custom-shader-' + pass.shader, code: prep.code });
            const desc = {
              label: 'custom-pipe-' + pass.shader + ':' + prep.format,
              layout: device.createPipelineLayout({ bindGroupLayouts: prep.bgls }),
              vertex: { module, entryPoint: 'vs_full' },
              fragment: { module, entryPoint: 'main', targets: [{ format: prep.format }] },
              primitive: { topology: 'triangle-list', cullMode: 'none' },
            };
            void createPipeAsync(desc).then(pipeline => {
              customPipelinePending.delete(prep.key);
              if (!isAlive() || customPipelineCache.has(prep.key)) return;
              customPipelineCache.set(prep.key, {
                pipeline,
                bgl0: prep.bgl0,
                sortedNames: prep.sortedNames,
                layout: prep.layout,
                scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null,
              });
            }, () => {
              customPipelinePending.delete(prep.key);
            });
          } catch {}
        }
      }
    }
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

  function runRgbTransfer(inputSurf, transferIndex, frame, reference, override, outputFormat = OFFSCREEN_FORMAT) {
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
    const sharpen = detail?.sharpen ?? 0, clarity = detail?.clarity ?? 0;
    const vignette = detail?.vignette ?? 0, grain = detail?.grain ?? 0;
    const inlineDetail = sharpen === 0 && clarity === 0 && (vignette !== 0 || grain !== 0);
    const outFmt = outputFormat === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const gradedFmt = (outFmt === FLOAT16_FORMAT || sharpen !== 0 || clarity !== 0) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const graded = acquireSurface(width, height, region, gradedFmt);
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
        device.queue.writeTexture(
          { texture: tex },
          packLutRgba16f(table.rgb),
          { bytesPerRow: table.size * 8, rowsPerImage: table.size },
          [table.size, table.size, table.size],
        );
        lutEntry = { tex, view: tex.createView({ dimension: '3d' }) };
        lutTexCache.set(table, lutEntry);
      }
      lutView = lutEntry.view;
    }

    const corr = resolveCorrection(prepared);

    rgbTransferF32.fill(0);
    if (hasValidLut) {
      rgbTransferF32[0] = table.minimum[0]; rgbTransferF32[1] = table.minimum[1]; rgbTransferF32[2] = table.minimum[2];
      rgbTransferF32[3] = amount;
      rgbTransferF32[4] = table.maximum[0]; rgbTransferF32[5] = table.maximum[1]; rgbTransferF32[6] = table.maximum[2];
    } else {
      rgbTransferF32[3] = 0;
      rgbTransferF32[4] = 1; rgbTransferF32[5] = 1; rgbTransferF32[6] = 1;
    }
    rgbTransferI32[7] = linear ? 1 : 0;
    if (linear) {
      rgbTransferF32[8] = linear.gains[0]; rgbTransferF32[9] = linear.gains[1]; rgbTransferF32[10] = linear.gains[2];
      rgbTransferF32[11] = linear.contrast;
      rgbTransferF32[12] = linear.pivot;
      rgbTransferF32[13] = linear.saturation;
    } else {
      rgbTransferF32[8] = 1; rgbTransferF32[9] = 1; rgbTransferF32[10] = 1;
      rgbTransferF32[11] = 1; rgbTransferF32[12] = 0; rgbTransferF32[13] = 1;
    }
    rgbTransferI32[14] = inlineDetail ? 1 : 0;
    rgbTransferF32[15] = corr.vibrance;
    if (inlineDetail) {
      rgbTransferF32[16] = 0.75 * Math.abs(vignette);
      rgbTransferF32[17] = vignette < 0 ? 1.0 : 0.0;
      rgbTransferF32[18] = (16 / 255) * grain;
      rgbTransferF32[19] = 1080 / Math.min(reference.width, reference.height);
      rgbTransferF32[20] = region.x; rgbTransferF32[21] = region.y; rgbTransferF32[22] = region.width; rgbTransferF32[23] = region.height;
      rgbTransferF32[24] = reference.x; rgbTransferF32[25] = reference.y; rgbTransferF32[26] = reference.width; rgbTransferF32[27] = reference.height;
    }
    rgbTransferI32[28] = corr.useCorrection;
    rgbTransferI32[29] = corr.useChannelCurves;
    rgbTransferI32[30] = corr.useSelective;
    rgbTransferI32[31] = corr.useSaturationAxis;
    rgbTransferI32[32] = corr.colorRangeCount;
    rgbTransferU32[33] = inlineDetail ? (Math.imul((grain ? grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0) : 0;
    rgbTransferU32[34] = inputSurf.format === FLOAT16_FORMAT ? 1 : 0;
    rgbTransferU32[35] = gradedFmt === FLOAT16_FORMAT ? 1 : 0;

    const uBinding = writeUniformBytes(new Uint8Array(rgbTransferBuf));
    const bg = device.createBindGroup({
      layout: bglRgbTransfer,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: surfView(inputSurf) },
        { binding: 3, resource: lutView },
        { binding: 4, resource: corr.rowsView },
        { binding: 5, resource: corr.boundaryView },
        { binding: 6, resource: corr.rangesView },
      ],
    });
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: graded.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }],
    });
    pass.setViewport(0, 0, width, height, 0, 1);
    pass.setPipeline(getFullPipeline('rgbTransfer', gradedFmt));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();

    if (sharpen === 0 && clarity === 0) {
      releaseSurface(inputSurf);
      return graded;
    }

    const sx = width / region.width, sy = height / region.height;
    const fineRadius = Math.max(0.75, Math.min(reference.width * sx, reference.height * sy) / 720);

    const runDetailBlur = (srcView, radius, scale = 1) => {
      const bw = scale < 1 ? Math.max(2, Math.round(width * scale)) : width;
      const bh = scale < 1 ? Math.max(2, Math.round(height * scale)) : height;
      const effRadius = radius * (bw / width);
      let inView = srcView;
      let downSurf = null;
      if (bw !== width || bh !== height) {
        downSurf = acquireSurface(bw, bh, region, gradedFmt);
        const downTarget = surfTarget(downSurf);
        clearTarget(downTarget, [0, 0, 0, 0]);
        drawQuad(downTarget, region, bw, bh, srcView, region, mat4Identity(), 1, null, 0, 'none');
        inView = downSurf.view;
      }
      const tmp = acquireSurface(bw, bh, region, gradedFmt);
      const dst = acquireSurface(bw, bh, region, gradedFmt);
      const detailBlurPipe = getFullPipeline('detailBlur', gradedFmt);
      const unclampedFlag = gradedFmt === FLOAT16_FORMAT ? 1 : 0;
      detailBlurU[0] = effRadius / bw; detailBlurU[1] = 0; detailBlurU[2] = unclampedFlag; detailBlurU[3] = 0;
      const uX = writeUniformFloats(detailBlurU);
      const bgX = device.createBindGroup({
        layout: bglU1Tex1Samp,
        entries: [{ binding: 0, resource: uX }, { binding: 1, resource: linearSampler }, { binding: 2, resource: inView }],
      });
      let pEnc = ensureEncoder();
      let p1 = pEnc.beginRenderPass({ colorAttachments: [{ view: tmp.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }] });
      p1.setViewport(0, 0, bw, bh, 0, 1); p1.setPipeline(detailBlurPipe); p1.setBindGroup(0, bgX); p1.draw(3); p1.end();

      detailBlurU[0] = 0; detailBlurU[1] = effRadius / bh; detailBlurU[2] = unclampedFlag; detailBlurU[3] = 0;
      const uY = writeUniformFloats(detailBlurU);
      const bgY = device.createBindGroup({
        layout: bglU1Tex1Samp,
        entries: [{ binding: 0, resource: uY }, { binding: 1, resource: linearSampler }, { binding: 2, resource: tmp.view }],
      });
      pEnc = ensureEncoder();
      let p2 = pEnc.beginRenderPass({ colorAttachments: [{ view: dst.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }] });
      p2.setViewport(0, 0, bw, bh, 0, 1); p2.setPipeline(detailBlurPipe); p2.setBindGroup(0, bgY); p2.draw(3); p2.end();

      releaseSurface(tmp);
      if (downSurf) releaseSurface(downSurf);
      return dst;
    };

    const coarseScale = (width >= 320 && height >= 180) ? (fineRadius * 4 >= 6 ? 0.25 : 0.5) : 1;
    const fineSurf = sharpen !== 0 ? runDetailBlur(graded.view, fineRadius, 1) : null;
    const coarseSurf = clarity !== 0 ? runDetailBlur(graded.view, fineRadius * 4, coarseScale) : null;
    const out = acquireSurface(width, height, region, outFmt);
    detailF32[0] = sharpen;
    detailF32[1] = clarity;
    detailF32[2] = 0.75 * Math.abs(vignette);
    detailF32[3] = vignette < 0 ? 1.0 : 0.0;
    detailF32[4] = (16 / 255) * grain;
    detailF32[5] = 1080 / Math.min(reference.width, reference.height);
    detailU32[6] = Math.imul((grain ? grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0;
    detailU32[7] = (gradedFmt === FLOAT16_FORMAT ? 1 : 0) | (outFmt === FLOAT16_FORMAT ? 2 : 0);
    detailF32[8] = region.x; detailF32[9] = region.y; detailF32[10] = region.width; detailF32[11] = region.height;
    detailF32[12] = reference.x; detailF32[13] = reference.y; detailF32[14] = reference.width; detailF32[15] = reference.height;
    const uDetail = writeUniformBytes(new Uint8Array(detailBuf));
    const bgDetail = device.createBindGroup({
      layout: bglU1Tex3Samp,
      entries: [
        { binding: 0, resource: uDetail },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: graded.view },
        { binding: 3, resource: fineSurf ? fineSurf.view : graded.view },
        { binding: 4, resource: coarseSurf ? coarseSurf.view : graded.view },
      ],
    });
    const dEnc = ensureEncoder();
    const dPass = dEnc.beginRenderPass({
      colorAttachments: [{ view: out.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }],
    });
    dPass.setViewport(0, 0, width, height, 0, 1);
    dPass.setPipeline(getFullPipeline('detail', outFmt));
    dPass.setBindGroup(0, bgDetail);
    dPass.draw(3);
    dPass.end();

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

  function evalDissolveEasing(x, kind) {
    if (kind === 'ease-in') return x * x;
    if (kind === 'ease-out') return 1 - (1 - x) * (1 - x);
    if (kind === 'ease-in-out') return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
    return x;
  }

  function compositorChildIds(node) {
    if (!node) return [];
    switch (node.kind) {
      case 'box': return node.children;
      case 'crop':
      case 'remap':
      case 'rgb-transfer':
      case 'spatial':
      case 'temporal':
      case 'blur':
      case 'border':
      case 'shadow': return [node.input];
      case 'dissolve': return [node.outgoing, node.incoming];
      case 'alpha-mask': return [node.content, node.matte];
      case 'alpha-mix': return [node.content, node.effect, node.matte];
      case 'shader': return Object.values(node.inputs);
      case 'canvas-leaf': return node.inputs ? Object.values(node.inputs) : [];
      default: return [];
    }
  }

  let cachedFormatComp = null;
  let cachedFormatMap = null;
  function computeNodeSurfaceFormats(comp) {
    if (!comp || !comp.nodes) return new Map();
    if (cachedFormatComp === comp && cachedFormatMap) return cachedFormatMap;
    const nodes = comp.nodes;
    const hasF16SourceCache = new Map();
    const visiting = new Set();
    const contentChildren = (node) => {
      if (!node) return [];
      switch (node.kind) {
        case 'box': return node.children;
        case 'crop':
        case 'remap':
        case 'spatial':
        case 'blur':
        case 'border':
        case 'shadow':
        case 'rgb-transfer':
        case 'temporal': return [node.input];
        case 'dissolve': return [node.outgoing, node.incoming];
        case 'alpha-mask': return [node.content];
        case 'alpha-mix': return [node.content, node.effect];
        case 'shader': return Object.values(node.inputs);
        default: return [];
      }
    };
    const hasF16Source = (id) => {
      if (hasF16SourceCache.has(id)) return hasF16SourceCache.get(id);
      if (visiting.has(id)) return false;
      const node = nodes[id];
      if (!node) { hasF16SourceCache.set(id, false); return false; }
      visiting.add(id);
      let res = false;
      if (node.kind === 'temporal' || node.kind === 'rgb-transfer') {
        res = true;
      } else if (node.kind === 'shader') {
        if (node.precision === 'rgba16f') res = true;
        else if (node.precision === 'rgba8') res = false;
        else res = Object.values(node.inputs).some(cid => hasF16Source(cid));
      } else if (node.kind === 'image' || node.kind === 'video' || node.kind === 'html-leaf' || node.kind === 'canvas-leaf' || node.kind === 'path-mask') {
        res = false;
      } else {
        res = contentChildren(node).some(cid => hasF16Source(cid));
      }
      visiting.delete(id);
      hasF16SourceCache.set(id, res);
      return res;
    };

    const feedsF16Consumer = new Set();
    const queue = [];
    const enqueue = (id) => {
      if (!id || feedsF16Consumer.has(id)) return;
      feedsF16Consumer.add(id);
      queue.push(id);
    };
    for (const node of Object.values(nodes)) {
      if (!node) continue;
      if (node.kind === 'rgb-transfer' || node.kind === 'temporal') {
        enqueue(node.input);
      } else if (node.kind === 'shader') {
        for (const cid of Object.values(node.inputs)) enqueue(cid);
      }
    }
    while (queue.length > 0) {
      const id = queue.pop();
      const node = nodes[id];
      if (!node) continue;
      if (node.kind === 'rgb-transfer' || node.kind === 'temporal' || node.kind === 'shader') continue;
      for (const cid of contentChildren(node)) enqueue(cid);
    }

    const formats = new Map();
    for (const [id, node] of Object.entries(nodes)) {
      if (!node) continue;
      if (node.kind === 'temporal') {
        formats.set(id, FLOAT16_FORMAT);
      } else if (node.kind === 'shader' && node.precision === 'rgba16f') {
        formats.set(id, FLOAT16_FORMAT);
      } else if (node.kind === 'shader' && node.precision === 'rgba8') {
        formats.set(id, OFFSCREEN_FORMAT);
      } else if (hasF16Source(id) && feedsF16Consumer.has(id)) {
        formats.set(id, FLOAT16_FORMAT);
      } else {
        formats.set(id, OFFSCREEN_FORMAT);
      }
    }
    cachedFormatComp = comp;
    cachedFormatMap = formats;
    return formats;
  }

  async function renderFrame(frame, signal, outputDensity = 1, policy = null, presentToScreen = true, overrideTargetSurf = null, overrideBgRgba = null, packOutput = null) {
    assertAlive('renderFrame-enter');
    const comp = state.document.compositor;
    if (!comp) throw new Error('Missing Picture compositor document.');
    const nodeFormats = computeNodeSurfaceFormats(comp);
    const surfaceFormatFor = id => nodeFormats.get(id) || OFFSCREEN_FORMAT;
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
        let surf = await evalToSurface(nodeId, density, null, f, true);
        if (!surf) return null;
        if (surf.externalSource) surf = materializeExternalSurface(surf);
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
      } else if (node.kind === 'rgb-transfer' || node.kind === 'blur') {
        rect = nodeSupport(node.input, f);
      } else if (node.kind === 'border') {
        rect = rectUnion([nodeSupport(node.input, f), node.reference]);
      } else if (node.kind === 'shadow') {
        const base = nodeSupport(node.input, f);
        rect = node.outset ? rectExpand(base, node.outset) : base;
      } else if (node.kind === 'dissolve') {
        rect = rectUnion([nodeSupport(node.outgoing, f), nodeSupport(node.incoming, f)]);
      } else if (node.kind === 'temporal') {
        const schedule = temporalSampleSchedule(node, f);
        rect = rectUnion(schedule.map(s => nodeSupport(node.input, s.sampleFrame)));
      } else if (node.kind === 'alpha-mask') {
        const hasFeather = (node.feather ?? 0) > ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon} || node.featherParam !== undefined;
        rect = (node.invert || hasFeather) ? nodeSupport(node.content, f) : rectIntersect(nodeSupport(node.content, f), nodeSupport(node.matte, f));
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

    function evalMatteControl(node, pf) {
      const feather = Math.max(0, node.featherParam
        ? evalAnimatedParamOn(node, node.featherParam, pf, node.feather ?? 0)
        : (node.feather ?? 0));
      const rawOpacity = node.opacityParam
        ? evalAnimatedParamOn(node, node.opacityParam, pf, node.opacity ?? 1) * (node.opacityScale ?? 1)
        : (node.opacity ?? 1);
      return { feather, opacity: Math.max(0, Math.min(1, rawOpacity)) };
    }

    function prepareMatteSurface(rawMatteSurf, mode, feather, opacity, q, density) {
      if (feather <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
        return { surf: rawMatteSurf, owned: false, effectiveMode: mode === 'luma' ? 1 : 0, effectiveOpacity: opacity };
      }
      const blurScale = feather > ${PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx} ? 0.25 : feather > ${PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx} ? 0.5 : 1;
      const bw = Math.max(1, Math.min(maxTexSize, Math.round(q.width * blurScale)));
      const bh = Math.max(1, Math.min(maxTexSize, Math.round(q.height * blurScale)));
      const blurX = acquireSurface(bw, bh, q.region);
      const blurY = acquireSurface(bw, bh, q.region);
      try {
        runGaussianBlurPass(blurX, rawMatteSurf.view, 1, 0, q.region.width, q.region.height, feather, density * blurScale, 1, mode === 'luma' ? 2 : 1);
        runGaussianBlurPass(blurY, blurX.view, 0, 1, q.region.width, q.region.height, feather, density * blurScale, opacity, 1);
        return { surf: blurY, owned: true, effectiveMode: 0, effectiveOpacity: 1 };
      } finally {
        releaseSurface(blurX);
      }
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

      async function resolveCanvasInputSource(ownerNodeId, childId, inputKey, inputDensity, sampleFrame) {
        let curId = childId;
        let curNode = comp.nodes[curId];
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
          return await surfaceToInputCanvas(ownerNodeId, inputKey, surf, signal);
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
            const src = await resolveCanvasInputSource(nodeId, childId, nodeId + ':' + name, density, f);
            if (src !== null) resolvedInputs.set(name, src);
          }
        }
        return renderCanvasLeaf(nodeId, node, f, density, signal, resolvedInputs);
      }
      if (node.kind === 'temporal') {
        const schedule = temporalSampleSchedule(node, f);
        const q = quantizeRegion(target, density);
        const acc = acquireSurface(q.width, q.height, q.region, surfaceFormatFor(nodeId));
        const sampleSurf = acquireSurface(q.width, q.height, q.region, surfaceFormatFor(node.input));
        const accTarget = surfTarget(acc);
        const sampleTarget = surfTarget(sampleSurf);
        const blend = node.mode === 'max' ? 'max' : 'add';
        try {
          clearTarget(accTarget, [0, 0, 0, 0]);
          for (const { sampleFrame, weight } of schedule) {
            signal?.throwIfAborted();
            if (weight <= 0) continue;
            clearTarget(sampleTarget, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sampleTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, sampleFrame);
            drawQuad(accTarget, q.region, q.width, q.height, sampleSurf.view, q.region, mat4Identity(), node.mode === 'max' ? 1 : weight, null, 0, blend);
            // Submit intermediate work so heavy multi-sample temporal nodes never hit Windows WDDM 2s TDR on iGPUs.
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
        return await htmlLeafRasterizer.rasterize(nodeId, node, density, signal, frameToken);
      }
      if (node.kind === 'rgb-transfer') {
        const q = quantizeRegion(target, density);
        const inp = acquireSurface(q.width, q.height, q.region, surfaceFormatFor(node.input));
        try {
          const inpTarget = surfTarget(inp);
          clearTarget(inpTarget, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, inpTarget, inp.region, inp.width, inp.height, mat4Identity(), 1, null, 0, density, f);
          const override = node.evaluate !== undefined ? (evalDynamic(nodeId, node, f) ?? null) : null;
          return runRgbTransfer(inp, node.transfer, df, node.reference, override, surfaceFormatFor(nodeId));
        } catch (err) {
          releaseSurface(inp);
          throw err;
        }
      }
      if (node.kind === 'blur') {
        const pf = pFrameAt(f);
        const radius = Math.max(0, node.radiusParam ? evalAnimatedParamOn(node, node.radiusParam, pf, node.radius) : node.radius);
        const q = quantizeRegion(target, density);
        const fmt = surfaceFormatFor(nodeId);
        const inpFmt = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inp = acquireSurface(q.width, q.height, q.region, inpFmt);
        try {
          const inpTarget = surfTarget(inp);
          clearTarget(inpTarget, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, inpTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          if (radius <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) return inp;
          const blurScale = radius > ${PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx} ? 0.25 : radius > ${PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx} ? 0.5 : 1;
          const bw = Math.max(1, Math.min(maxTexSize, Math.round(q.width * blurScale)));
          const bh = Math.max(1, Math.min(maxTexSize, Math.round(q.height * blurScale)));
          const blurX = acquireSurface(bw, bh, q.region, fmt);
          const out = acquireSurface(bw, bh, q.region, fmt);
          try {
            runGaussianBlurPass(blurX, inp.view, 1, 0, q.region.width, q.region.height, radius, density * blurScale, 1, 0);
            runGaussianBlurPass(out, blurX.view, 0, 1, q.region.width, q.region.height, radius, density * blurScale, 1, 0);
            releaseSurface(inp);
            return out;
          } catch (err) {
            releaseSurface(out);
            throw err;
          } finally {
            releaseSurface(blurX);
          }
        } catch (err) {
          releaseSurface(inp);
          throw err;
        }
      }
      if (node.kind === 'border') {
        const pf = pFrameAt(f);
        const width = Math.max(0, node.widthParam ? evalAnimatedParamOn(node, node.widthParam, pf, node.width) : node.width);
        const color = node.colorParam ? parseColorRgb(evalAnimatedParamOn(node, node.colorParam, pf, null), node.color) : node.color;
        const q = quantizeRegion(target, density);
        const fmt = surfaceFormatFor(nodeId);
        const inpFmt = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inp = acquireSurface(q.width, q.height, q.region, inpFmt);
        const out = acquireSurface(q.width, q.height, q.region, fmt);
        try {
          const inpTarget = surfTarget(inp);
          clearTarget(inpTarget, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, inpTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          borderU[0] = q.region.x; borderU[1] = q.region.y; borderU[2] = q.region.width; borderU[3] = q.region.height;
          borderU[4] = node.reference.x; borderU[5] = node.reference.y; borderU[6] = node.reference.width; borderU[7] = node.reference.height;
          borderU[8] = color[0]; borderU[9] = color[1]; borderU[10] = color[2]; borderU[11] = width;
          borderU[12] = q.width; borderU[13] = q.height; borderU[14] = 0; borderU[15] = 0;
          const uBinding = writeUniformFloats(borderU);
          const bg = device.createBindGroup({
            layout: bglU1Tex1Samp,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: inp.view },
            ],
          });
          const enc = ensureEncoder();
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }] });
          pass.setViewport(0, 0, q.width, q.height, 0, 1);
          pass.setPipeline(getFullPipeline('border', fmt));
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          return out;
        } catch (err) {
          releaseSurface(out);
          throw err;
        } finally {
          releaseSurface(inp);
        }
      }
      if (node.kind === 'shadow') {
        const pf = pFrameAt(f);
        const color = node.colorParam ? parseColorRgb(evalAnimatedParamOn(node, node.colorParam, pf, null), node.color) : node.color;
        const rawOp = node.opacityParam ? evalAnimatedParamOn(node, node.opacityParam, pf, node.opacity) * (node.opacityScale ?? 1) : node.opacity;
        const shadowOpacity = Math.max(0, Math.min(1, rawOp));
        let ox = node.offset[0], oy = node.offset[1];
        if (node.offsetParam) {
          const v = evalAnimatedParamOn(node, node.offsetParam, pf, node.offset);
          if (Array.isArray(v)) { ox = v[0]; oy = v[1]; }
        }
        if (node.offsetXParam) ox = evalAnimatedParamOn(node, node.offsetXParam, pf, ox);
        if (node.offsetYParam) oy = evalAnimatedParamOn(node, node.offsetYParam, pf, oy);
        const blur = Math.max(0, node.blurParam ? evalAnimatedParamOn(node, node.blurParam, pf, node.blur) : node.blur);
        const q = quantizeRegion(target, density);
        const blurScale = blur > ${PICTURE_GAUSSIAN_BLUR.quarterScaleThresholdPx} ? 0.25 : blur > ${PICTURE_GAUSSIAN_BLUR.halfScaleThresholdPx} ? 0.5 : 1;
        const bw = Math.max(1, Math.min(maxTexSize, Math.round(q.width * blurScale)));
        const bh = Math.max(1, Math.min(maxTexSize, Math.round(q.height * blurScale)));
        const fmt = surfaceFormatFor(nodeId);
        const inpFmt = (surfaceFormatFor(node.input) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inp = acquireSurface(q.width, q.height, q.region, inpFmt);
        const blurX = acquireSurface(bw, bh, q.region);
        const blurY = acquireSurface(bw, bh, q.region);
        const out = acquireSurface(q.width, q.height, q.region, fmt);
        try {
          const inpTarget = surfTarget(inp);
          clearTarget(inpTarget, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, inpTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          runGaussianBlurPass(blurX, inp.view, 1, 0, q.region.width, q.region.height, blur, density * blurScale, 1, 3);
          runGaussianBlurPass(blurY, blurX.view, 0, 1, q.region.width, q.region.height, blur, density * blurScale, 1, 3);
          shadowCompU[0] = q.region.x; shadowCompU[1] = q.region.y; shadowCompU[2] = q.region.width; shadowCompU[3] = q.region.height;
          shadowCompU[4] = color[0]; shadowCompU[5] = color[1]; shadowCompU[6] = color[2]; shadowCompU[7] = shadowOpacity;
          shadowCompU[8] = ox; shadowCompU[9] = oy; shadowCompU[10] = 0; shadowCompU[11] = 0;
          const uBinding = writeUniformFloats(shadowCompU);
          const bg = device.createBindGroup({
            layout: bglU1Tex2Samp,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: inp.view },
              { binding: 3, resource: blurY.view },
            ],
          });
          const enc = ensureEncoder();
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }] });
          pass.setViewport(0, 0, q.width, q.height, 0, 1);
          pass.setPipeline(getFullPipeline('shadowComp', fmt));
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          return out;
        } catch (err) {
          releaseSurface(out);
          throw err;
        } finally {
          releaseSurface(inp);
          releaseSurface(blurX);
          releaseSurface(blurY);
        }
      }
      if (node.kind === 'dissolve') {
        const pf = pFrameAt(f);
        const ctrlName = node.progressControl ?? 'progress';
        const tSec = readControlTimeSec(node.controls, ctrlName, pf);
        const rawP = Math.max(0, Math.min(1, tSec / Math.max(1e-6, node.durationSeconds)));
        const progress = evalDissolveEasing(rawP, node.easing ?? 'linear');
        const q = quantizeRegion(target, density);
        const fmt = surfaceFormatFor(nodeId);
        const outFmt = (surfaceFormatFor(node.outgoing) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const inFmt = (surfaceFormatFor(node.incoming) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const outSurf = acquireSurface(q.width, q.height, q.region, outFmt);
        const inSurf = acquireSurface(q.width, q.height, q.region, inFmt);
        const res = acquireSurface(q.width, q.height, q.region, fmt);
        try {
          const outT = surfTarget(outSurf);
          const inT = surfTarget(inSurf);
          clearTarget(outT, [0, 0, 0, 0]);
          clearTarget(inT, [0, 0, 0, 0]);
          await renderIntoTarget(node.outgoing, outT, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          await renderIntoTarget(node.incoming, inT, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          dissolveU[0] = progress; dissolveU[1] = 0; dissolveU[2] = 0; dissolveU[3] = 0;
          const uBinding = writeUniformFloats(dissolveU);
          const bg = device.createBindGroup({
            layout: bglU1Tex2Samp,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: outSurf.view },
              { binding: 3, resource: inSurf.view },
            ],
          });
          const enc = ensureEncoder();
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: res.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }] });
          pass.setViewport(0, 0, q.width, q.height, 0, 1);
          pass.setPipeline(getFullPipeline('dissolve', fmt));
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          return res;
        } catch (err) {
          releaseSurface(res);
          throw err;
        } finally {
          releaseSurface(outSurf);
          releaseSurface(inSurf);
        }
      }
      if (node.kind === 'alpha-mask') {
        const pf = pFrameAt(f);
        const { feather, opacity: matteOp } = evalMatteControl(node, pf);
        const q = quantizeRegion(target, density);
        const fmt = surfaceFormatFor(nodeId);
        const contentFmt = (surfaceFormatFor(node.content) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const contentSurf = acquireSurface(q.width, q.height, q.region, contentFmt);
        const rawMatteSurf = acquireSurface(q.width, q.height, q.region);
        let preparedMatte = null;
        try {
          const cTarget = surfTarget(contentSurf);
          const mTarget = surfTarget(rawMatteSurf);
          clearTarget(cTarget, [0, 0, 0, 0]);
          clearTarget(mTarget, [0, 0, 0, 0]);
          await renderIntoTarget(node.content, cTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          await renderIntoTarget(node.matte, mTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          preparedMatte = prepareMatteSurface(rawMatteSurf, node.mode, feather, matteOp, q, density);
          const out = acquireSurface(q.width, q.height, q.region, fmt);
          matteU[0] = preparedMatte.effectiveMode;
          matteU[1] = node.invert ? 1 : 0;
          matteU[2] = preparedMatte.effectiveOpacity;
          matteU[3] = 0;
          const uBinding = writeUniformFloats(matteU);
          const bg = device.createBindGroup({
            layout: bglU1Tex2Samp,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: contentSurf.view },
              { binding: 3, resource: preparedMatte.surf.view },
            ],
          });
          const enc = ensureEncoder();
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }] });
          pass.setViewport(0, 0, q.width, q.height, 0, 1);
          pass.setPipeline(getFullPipeline('matte', fmt));
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          return out;
        } finally {
          if (preparedMatte && preparedMatte.owned) releaseSurface(preparedMatte.surf);
          releaseSurface(contentSurf);
          releaseSurface(rawMatteSurf);
        }
      }
      if (node.kind === 'alpha-mix') {
        const pf = pFrameAt(f);
        const { feather, opacity: matteOp } = evalMatteControl(node, pf);
        const q = quantizeRegion(target, density);
        const fmt = surfaceFormatFor(nodeId);
        const contentFmt = (surfaceFormatFor(node.content) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const effectFmt = (surfaceFormatFor(node.effect) === FLOAT16_FORMAT || fmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const contentSurf = acquireSurface(q.width, q.height, q.region, contentFmt);
        let effectSurf = null;
        let rawMatteSurf = null;
        let preparedMatte = null;
        try {
          const cTarget = surfTarget(contentSurf);
          clearTarget(cTarget, [0, 0, 0, 0]);
          await renderIntoTarget(node.content, cTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          effectSurf = acquireSurface(q.width, q.height, q.region, effectFmt);
          rawMatteSurf = acquireSurface(q.width, q.height, q.region);
          const eTarget = surfTarget(effectSurf);
          const mTarget = surfTarget(rawMatteSurf);
          clearTarget(eTarget, [0, 0, 0, 0]);
          clearTarget(mTarget, [0, 0, 0, 0]);
          await renderIntoTarget(node.effect, eTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          await renderIntoTarget(node.matte, mTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f);
          preparedMatte = prepareMatteSurface(rawMatteSurf, node.mode, feather, matteOp, q, density);
          const out = acquireSurface(q.width, q.height, q.region, fmt);
          matteU[0] = preparedMatte.effectiveMode;
          matteU[1] = node.invert ? 1 : 0;
          matteU[2] = preparedMatte.effectiveOpacity;
          matteU[3] = 0;
          const uBinding = writeUniformFloats(matteU);
          const bg = device.createBindGroup({
            layout: bglU1Tex3Samp,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: contentSurf.view },
              { binding: 3, resource: effectSurf.view },
              { binding: 4, resource: preparedMatte.surf.view },
            ],
          });
          const enc = ensureEncoder();
          const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }] });
          pass.setViewport(0, 0, q.width, q.height, 0, 1);
          pass.setPipeline(getFullPipeline('alphaMix', fmt));
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          return out;
        } finally {
          if (preparedMatte && preparedMatte.owned) releaseSurface(preparedMatte.surf);
          releaseSurface(contentSurf);
          if (effectSurf) releaseSurface(effectSurf);
          if (rawMatteSurf) releaseSurface(rawMatteSurf);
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
        const nodeFmt = surfaceFormatFor(nodeId);
        const buffers = new Map();
        const ownedBuffers = [];
        try {
          for (const [inputName, childId] of Object.entries(node.inputs)) {
            const surf = acquireSurface(qFull.width, qFull.height, qFull.region, surfaceFormatFor(childId));
            const t = surfTarget(surf);
            clearTarget(t, [0, 0, 0, 0]);
            await renderIntoTarget(childId, t, qFull.region, qFull.width, qFull.height, mat4Identity(), 1, null, 0, density, f);
            buffers.set(inputName, surf);
            ownedBuffers.push(surf);
          }

          let lastSurf = null;
          const lastPassIdx = node.passes.length - 1;
          for (let pIdx = 0; pIdx < node.passes.length; pIdx++) {
            const pass = node.passes[pIdx];
            const passScale = pass.scale ?? 1;
            const passW = Math.max(1, Math.min(maxTexSize, Math.round(qFull.width * passScale)));
            const passH = Math.max(1, Math.min(maxTexSize, Math.round(qFull.height * passScale)));
            const passFmt = pass.precision === 'rgba16f'
              ? FLOAT16_FORMAT
              : pass.precision === 'rgba8'
                ? OFFSCREEN_FORMAT
                : (node.precision === 'rgba16f' || (pIdx === lastPassIdx && nodeFmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
            const outSurf = acquireSurface(passW, passH, qFull.region, passFmt);
            const entry = getCustomPipeline(pass.shader, pass.inputs, passFmt);

            customBuiltinsU[0] = qFull.region.x; customBuiltinsU[1] = qFull.region.y;
            customBuiltinsU[2] = qFull.region.width; customBuiltinsU[3] = qFull.region.height;
            customBuiltinsU[4] = node.reference.x; customBuiltinsU[5] = node.reference.y;
            customBuiltinsU[6] = node.reference.width; customBuiltinsU[7] = node.reference.height;
            customBuiltinsU[8] = passW; customBuiltinsU[9] = passH;
            customBuiltinsU[10] = density * passScale;
            customBuiltinsU[11] = inputIds.length === 0 ? sourceTimeSec : tSec;
            customBuiltinsU[12] = pf;
            customBuiltinsU[13] = sourceTimeSec;
            customBuiltinsU[14] = 0; customBuiltinsU[15] = 0;

            const bBinding = writeUniformFloats(customBuiltinsU);
            const bg0Entries = [
              { binding: 0, resource: bBinding },
              { binding: 1, resource: linearSampler },
            ];
            for (let idx = 0; idx < entry.sortedNames.length; idx++) {
              const bindingName = entry.sortedNames[idx];
              const sourceKey = pass.inputs[bindingName];
              const src = buffers.get(sourceKey);
              if (!src) throw new Error('Missing shader pass input ' + sourceKey);
              bg0Entries.push({ binding: 2 + idx, resource: src.view });
            }
            const bg0 = device.createBindGroup({ layout: entry.bgl0, entries: bg0Entries });
            let bg1 = null;
            if (entry.layout) {
              const uBinding = packCustomParams(entry, ev?.uniforms);
              bg1 = device.createBindGroup({ layout: customGroup1Bgl, entries: [{ binding: 0, resource: uBinding }] });
            }

            const enc = ensureEncoder();
            const rPass = enc.beginRenderPass({
              colorAttachments: [{ view: outSurf.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }],
            });
            rPass.setViewport(0, 0, passW, passH, 0, 1);
            rPass.setPipeline(entry.pipeline);
            rPass.setBindGroup(0, bg0);
            if (bg1) rPass.setBindGroup(1, bg1);
            rPass.draw(3);
            rPass.end();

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
      const out = acquireSurface(q.width, q.height, q.region, surfaceFormatFor(nodeId));
      try {
        const t = surfTarget(out);
        clearTarget(t, [0, 0, 0, 0]);
        await renderIntoTarget(nodeId, t, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, f, true);
        return out;
      } catch (err) {
        releaseSurface(out);
        throw err;
      }
    }

    async function renderIntoTarget(nodeId, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, f = frame, bypassShared = false) {
      signal?.throwIfAborted();
      const node = comp.nodes[nodeId];
      const df = nearestDiscrete(f);
      if (!node || !isNodeActive(nodeId, df)) return;
      const isDestructiveStencil = node.kind === 'box' && (node.blendMode === 'stencil-alpha' || node.blendMode === 'stencil-luma');
      if (opacity <= 0) {
        if (isDestructiveStencil && !target.isScreen) clearTarget(target, [0, 0, 0, 0]);
        return;
      }
      const sup = nodeSupport(nodeId, f);
      if (sup.width <= 0 || sup.height <= 0) {
        if (isDestructiveStencil && !target.isScreen) clearTarget(target, [0, 0, 0, 0]);
        return;
      }

      const worldSup = projectPicture(sup, worldMatrix);
      const visibleWorld = rectIntersect(worldSup, targetRegion);
      if (visibleWorld.width <= 0 || visibleWorld.height <= 0) {
        if (isDestructiveStencil && !target.isScreen) clearTarget(target, [0, 0, 0, 0]);
        return;
      }

      if (!bypassShared && node.kind !== 'shader' && (dagUseCountsFor(df).get(nodeId) || 0) > 1) {
        const entry = await acquireSharedSurface(nodeId, density, f);
        if (!entry) return;
        try {
          drawQuad(target, targetRegion, targetW, targetH, surfView(entry.surf), entry.surf.region, worldMatrix, opacity, clipRect, clipRadius);
        } finally {
          consumeDagEntry(entry);
        }
        return;
      }

      if (node.kind === 'box') {
        const boxOpacity = node.opacity ?? 1;
        const blendMode = node.blendMode ?? 'normal';
        if (boxOpacity <= 0) {
          if (isDestructiveStencil && !target.isScreen) clearTarget(target, [0, 0, 0, 0]);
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

        if (blendMode !== 'normal' && !target.isScreen) {
          const blendFmt = target.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const layer = acquireSurface(targetW, targetH, targetRegion, blendFmt);
          const backdrop = acquireSurface(targetW, targetH, targetRegion, blendFmt);
          try {
            const layerT = surfTarget(layer);
            clearTarget(layerT, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, layerT, targetRegion, targetW, targetH, nextWorld, 1, node.clip ? node.reference : null, 0, childDensity, f);
            }
            const enc = ensureEncoder();
            enc.copyTextureToTexture({ texture: target.tex }, { texture: backdrop.tex }, [targetW, targetH, 1]);
            blendU[0] = BLEND_MODES[blendMode] ?? 0;
            blendU[1] = opacity * boxOpacity;
            blendU[2] = 0; blendU[3] = 0;
            const uBinding = writeUniformFloats(blendU);
            const bg = device.createBindGroup({
              layout: bglBlend,
              entries: [
                { binding: 0, resource: uBinding },
                { binding: 1, resource: backdrop.view },
                { binding: 2, resource: layer.view },
              ],
            });
            const pass = enc.beginRenderPass({
              colorAttachments: [{ view: target.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }],
            });
            pass.setViewport(0, 0, targetW, targetH, 0, 1);
            pass.setPipeline(getFullPipeline('blend', blendFmt));
            pass.setBindGroup(0, bg);
            pass.draw(3);
            pass.end();
          } finally {
            releaseSurface(layer);
            releaseSurface(backdrop);
          }
          return;
        }

        const uniformBoxMatrix = isUniformAxisAligned2d(localMatrix);
        const needIsolation = node.isolate === true
          || (opacity * boxOpacity < 1 && node.children.length > 1)
          || (node.clip && (!isAxisAligned2d(nextWorld) || clipRadius > 0));
        const isoFmt = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        if (needIsolation) {
          const childRect = node.clip ? rectIntersect(rectUnion(node.children.map(cid => nodeSupport(cid, f))), node.reference) : rectUnion(node.children.map(cid => nodeSupport(cid, f)));
          if (childRect.width <= 0 || childRect.height <= 0) return;
          const q = quantizeRegion(childRect, childDensity);
          const surf = acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            clearTarget(sTarget, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, sTarget, q.region, q.width, q.height, mat4Identity(), 1, null, 0, childDensity, f);
            }
            if (clipRect && (!isAxisAligned2d(localMatrix) || (clipRadius > 0 && !uniformBoxMatrix))) {
              const q2 = quantizeRegion(sup, density);
              const surf2 = acquireSurface(q2.width, q2.height, q2.region, isoFmt);
              try {
                const s2Target = surfTarget(surf2);
                clearTarget(s2Target, [0, 0, 0, 0]);
                drawQuad(s2Target, q2.region, q2.width, q2.height, surf.view, surf.region, localMatrix, boxOpacity, null, 0);
                drawQuad(target, targetRegion, targetW, targetH, surf2.view, surf2.region, worldMatrix, opacity, clipRect, clipRadius);
              } finally { releaseSurface(surf2); }
            } else {
              const mappedClip = clipRect ? unmapAxisAlignedRect(clipRect, localMatrix) : null;
              const mappedRadius = (clipRect && clipRadius > 0) ? (clipRadius / localMatrix[0]) : 0;
              drawQuad(target, targetRegion, targetW, targetH, surf.view, surf.region, nextWorld, opacity * boxOpacity, mappedClip, mappedRadius);
            }
          } finally {
            releaseSurface(surf);
          }
          return;
        }

        let childClip = clipRect;
        let childClipRadius = clipRadius;
        if (node.clip && isAxisAligned2d(nextWorld)) {
          childClipRadius = 0;
          if (childClip && isAxisAligned2d(localMatrix)) {
            childClip = rectIntersect(unmapAxisAlignedRect(childClip, localMatrix), node.reference);
          } else {
            childClip = node.reference;
          }
        } else if (childClip && isAxisAligned2d(localMatrix) && (childClipRadius === 0 || uniformBoxMatrix)) {
          childClip = unmapAxisAlignedRect(childClip, localMatrix);
          childClipRadius = childClipRadius > 0 ? (childClipRadius / localMatrix[0]) : 0;
        } else if (childClip) {
          const q = quantizeRegion(sup, density);
          const surf = acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            clearTarget(sTarget, [0, 0, 0, 0]);
            for (const childId of node.children) {
              await renderIntoTarget(childId, sTarget, q.region, q.width, q.height, localMatrix, 1, null, 0, childDensity, f);
            }
            drawQuad(target, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity * boxOpacity, clipRect, clipRadius);
          } finally {
            releaseSurface(surf);
          }
          return;
        }
        for (const childId of node.children) {
          await renderIntoTarget(childId, target, targetRegion, targetW, targetH, nextWorld, opacity * boxOpacity, childClip, childClipRadius, childDensity, f);
        }
        return;
      }

      if (node.kind === 'remap') {
        const nextWorld = mat4Multiply(worldMatrix, node.matrix);
        const childDensity = density * pictureMagnification(nodeSupport(node.input, f), node.matrix);
        if (clipRect) {
          const canPassThroughClip = isAxisAligned2d(node.matrix)
            && (clipRadius === 0 || isUniformAxisAligned2d(node.matrix));
          if (canPassThroughClip) {
            const scaledRadius = clipRadius > 0 ? (clipRadius / node.matrix[0]) : 0;
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, opacity, unmapAxisAlignedRect(clipRect, node.matrix), scaledRadius, childDensity, f);
          } else {
            const q = quantizeRegion(sup, density);
            const isoFmt = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
            const surf = acquireSurface(q.width, q.height, q.region, isoFmt);
            try {
              const sTarget = surfTarget(surf);
              clearTarget(sTarget, [0, 0, 0, 0]);
              await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, node.matrix, 1, null, 0, childDensity, f);
              drawQuad(target, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity, clipRect, clipRadius);
            } finally {
              releaseSurface(surf);
            }
          }
          return;
        }
        await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, opacity, null, 0, childDensity, f);
        return;
      }

      if (node.kind === 'crop') {
        if (clipRadius > 0 && clipRect) {
          if (rectContains(node.rect, clipRect)) {
            await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, clipRect, clipRadius, density, f);
            return;
          }
          const q = quantizeRegion(sup, density);
          const isoFmt = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const surf = acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            clearTarget(sTarget, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, mat4Identity(), 1, node.rect, 0, density, f);
            drawQuad(target, targetRegion, targetW, targetH, surf.view, surf.region, worldMatrix, opacity, clipRect, clipRadius);
          } finally {
            releaseSurface(surf);
          }
          return;
        }
        const nextClip = clipRect ? rectIntersect(clipRect, node.rect) : node.rect;
        if (nextClip.width <= 0 || nextClip.height <= 0) return;
        await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, worldMatrix, opacity, nextClip, 0, density, f);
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
        const localClipRadius = (localClip && ev.clipRadius > 0) ? ev.clipRadius : 0;
        const inputNode = comp.nodes[node.input];
        const isGroup = inputNode?.kind === 'box' && inputNode.children.length > 1;
        const uniformAxisAligned = isUniformAxisAligned2d(m);
        const needIsolation = (opacity * op < 1 && isGroup)
          || (clipRect !== null && (!isAxisAligned2d(m) || localClipRadius > 0 || (clipRadius > 0 && (localClip !== null || !uniformAxisAligned))))
          || (localClipRadius > 0 && (isGroup || clipRadius > 0));
        if (needIsolation) {
          let inputRect = nodeSupport(node.input, f);
          if (localClip) inputRect = rectIntersect(inputRect, localClip);
          if (inputRect.width <= 0 || inputRect.height <= 0) return;
          const q = quantizeRegion(inputRect, childDensity);
          const isoFmt = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
          const surf = acquireSurface(q.width, q.height, q.region, isoFmt);
          try {
            const sTarget = surfTarget(surf);
            clearTarget(sTarget, [0, 0, 0, 0]);
            await renderIntoTarget(node.input, sTarget, q.region, q.width, q.height, mat4Identity(), 1, localClip, localClipRadius, childDensity, f);
            if (clipRect && (!isAxisAligned2d(m) || (clipRadius > 0 && !uniformAxisAligned))) {
              const q2 = quantizeRegion(sup, density);
              const surf2 = acquireSurface(q2.width, q2.height, q2.region, isoFmt);
              try {
                const s2Target = surfTarget(surf2);
                clearTarget(s2Target, [0, 0, 0, 0]);
                drawQuad(s2Target, q2.region, q2.width, q2.height, surf.view, surf.region, m, op, null, 0);
                drawQuad(target, targetRegion, targetW, targetH, surf2.view, surf2.region, worldMatrix, opacity, clipRect, clipRadius);
              } finally { releaseSurface(surf2); }
            } else {
              const mappedClip = clipRect ? unmapAxisAlignedRect(clipRect, m) : null;
              const mappedRadius = (clipRect && clipRadius > 0) ? (clipRadius / m[0]) : 0;
              drawQuad(target, targetRegion, targetW, targetH, surf.view, surf.region, nextWorld, opacity * op, mappedClip, mappedRadius);
            }
          } finally {
            releaseSurface(surf);
          }
          return;
        }
        let nextClip = localClip;
        let nextClipRadius = localClipRadius;
        if (clipRect) {
          const mappedClip = unmapAxisAlignedRect(clipRect, m);
          if (nextClip) {
            nextClip = rectIntersect(nextClip, mappedClip);
            nextClipRadius = 0;
          } else {
            nextClip = mappedClip;
            nextClipRadius = clipRadius > 0 ? (clipRadius / m[0]) : 0;
          }
        }
        await renderIntoTarget(node.input, target, targetRegion, targetW, targetH, nextWorld, opacity * op, nextClip, nextClipRadius, childDensity, f);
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
          if (clipRect && (!isAxisAligned2d(m) || (clipRadius > 0 && !isUniformAxisAligned2d(m)))) {
            const q = quantizeRegion(sup, density);
            const isoFmt = (target.format === FLOAT16_FORMAT || surfaceFormatFor(nodeId) === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
            const clipped = acquireSurface(q.width, q.height, q.region, isoFmt);
            try {
              const cTarget = surfTarget(clipped);
              clearTarget(cTarget, [0, 0, 0, 0]);
              drawQuad(cTarget, q.region, q.width, q.height, surf.view, surf.region, m, 1, null, 0);
              drawQuad(target, targetRegion, targetW, targetH, clipped.view, clipped.region, worldMatrix, opacity, clipRect, clipRadius);
            } finally { releaseSurface(clipped); }
          } else {
            const nextClip = clipRect ? unmapAxisAlignedRect(clipRect, m) : null;
            const nextRadius = (clipRect && clipRadius > 0) ? (clipRadius / m[0]) : 0;
            drawQuad(target, targetRegion, targetW, targetH, surf.view, surf.region, nextWorld, opacity, nextClip, nextRadius);
          }
        } finally {
          releaseSurface(surf);
        }
        return;
      }

      // Leaf or rasterizing node (image, video, html-leaf, canvas-leaf, temporal, rgb-transfer, blur, border, shadow, dissolve, alpha-mask, alpha-mix)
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
        drawQuad(
          target, targetRegion, targetW, targetH,
          surf.externalSource ? null : surfView(surf),
          surf.region, worldMatrix, opacity, clipRect, clipRadius,
          'over', null, surf.uvRot || 0, surf.externalSource || null,
        );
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
        if (node.kind === 'rgb-transfer' || node.kind === 'blur' || node.kind === 'border' || node.kind === 'shadow') {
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

    const effectiveAlpha = packOutput ? packOutput.alpha : alpha;
    const effectiveBackground = packOutput?.background ?? background;
    const bgRgba = overrideBgRgba ?? (effectiveAlpha === 'straight' ? [0, 0, 0, 0] : parseCssColor(effectiveBackground));
    const canvasRegion = { x: 0, y: 0, width: canvasW, height: canvasH };
    // Sync presentation canvas backing-store dimensions BEFORE HTML-in-Canvas pre-rasterization:
    // Blink derives drawElementImageToTexture scale from the host canvas's backing-store-to-CSS
    // ratio, so resizing after preRasterizeHtmlLeaves rasterizes frame 0 after a warm-worker
    // resolution change (e.g. 480x270 -> 1280x720) at the stale previous scale.
    if (overrideTargetSurf === null && !brokenCanvasSwapchain) {
      let canvasResized = false;
      if (canvas.width !== pixelW) { canvas.width = pixelW; canvasResized = true; }
      if (canvas.height !== pixelH) { canvas.height = pixelH; canvasResized = true; }
      if (canvasResized && typeof bumpHicPaintEpoch === 'function') bumpHicPaintEpoch();
    }
    await preRasterizeHtmlLeaves(comp.root, canvasRegion, rootDensity);
    try {
      if (overrideTargetSurf !== null) {
        const oTarget = surfTarget(overrideTargetSurf);
        clearTarget(oTarget, bgRgba);
        await renderIntoTarget(comp.root, oTarget, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
        flushEncoder();
        signal?.throwIfAborted();
        assertAlive('renderFrame-override-commit');
        return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
      }
      if (packOutput !== null) {
        const rootSurf = acquireSurface(pixelW, pixelH, canvasRegion);
        try {
          const rootT = surfTarget(rootSurf);
          clearTarget(rootT, [0, 0, 0, 0]);
          await renderIntoTarget(comp.root, rootT, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
          signal?.throwIfAborted();
          assertAlive('renderFrame-pack-post-render');
          const pack = ensurePackSurface(pixelW, pixelH);
          packU[0] = bgRgba[0]; packU[1] = bgRgba[1]; packU[2] = bgRgba[2]; packU[3] = bgRgba[3];
          packU[4] = effectiveAlpha === 'straight' ? 1 : 0; packU[5] = 0; packU[6] = 0; packU[7] = 0;
          const uBinding = writeUniformFloats(packU);
          const bg = device.createBindGroup({
            layout: bglPack,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: rootSurf.view },
            ],
          });
          const enc = ensureEncoder();
          const pass = enc.beginRenderPass({
            colorAttachments: [{ view: pack.view, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }],
          });
          pass.setViewport(0, 0, pixelW, pixelH, 0, 1);
          pass.setPipeline(pipeRgbaPack);
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          startReadbackSlot(packOutput.readbackSlot, pack.tex, pixelW, pixelH);
        } finally {
          releaseSurface(rootSurf);
        }
        return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
      }
      if (presentToScreen && !brokenCanvasSwapchain && comp.canRenderDirectToScreen === true) {
        if (canvas.width !== pixelW) canvas.width = pixelW;
        if (canvas.height !== pixelH) canvas.height = pixelH;
        const screenTex = ctx.getCurrentTexture();
        const screenTarget = { tex: screenTex, view: screenTex.createView(), format: presentationFormat, isScreen: true };
        clearTarget(screenTarget, bgRgba);
        await renderIntoTarget(comp.root, screenTarget, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
        flushEncoder();
        signal?.throwIfAborted();
        assertAlive('renderFrame-direct-commit');
      } else {
        const rootSurf = acquireSurface(pixelW, pixelH, canvasRegion);
        try {
          const rootT = surfTarget(rootSurf);
          clearTarget(rootT, [0, 0, 0, 0]);
          await renderIntoTarget(comp.root, rootT, canvasRegion, pixelW, pixelH, mat4Identity(), 1, null, 0, rootDensity);
          signal?.throwIfAborted();
          assertAlive('renderFrame-post-render');
          if (presentToScreen) {
            if (brokenCanvasSwapchain) {
              const presentSurf = acquireSurface(pixelW, pixelH, canvasRegion);
              try {
                const presentT = surfTarget(presentSurf);
                clearTarget(presentT, bgRgba);
                drawQuad(presentT, canvasRegion, pixelW, pixelH, rootSurf.view, canvasRegion, mat4Identity(), 1, null, 0);
                await presentTextureViaReadback(presentSurf.tex, pixelW, pixelH, alpha === 'straight', signal);
              } finally {
                releaseSurface(presentSurf);
              }
            } else {
              if (canvas.width !== pixelW) canvas.width = pixelW;
              if (canvas.height !== pixelH) canvas.height = pixelH;
              const screenTex = ctx.getCurrentTexture();
              const screenTarget = { tex: screenTex, view: screenTex.createView(), format: presentationFormat, isScreen: true };
              clearTarget(screenTarget, bgRgba);
              drawQuad(screenTarget, canvasRegion, pixelW, pixelH, rootSurf.view, canvasRegion, mat4Identity(), 1, null, 0);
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
      endActivePass();
      if (currentEncoder) {
        currentEncoder = null;
        for (let i = 0; i <= activeChunkIdx && i < uniformChunks.length; i++) uniformChunks[i].offset = 0;
        activeChunkIdx = 0;
        for (const res of pendingDestroy.splice(0)) { try { res.destroy(); } catch {} }
      }
      releaseDagCache();
    }
    assertAlive('renderFrame-commit');
    return { hit: 'miss', provisional: currentFrameProvisional, cached: false };
  }

  function invalidateLeaf(nodeId) {
    htmlLeafRasterizer.invalidateNode(nodeId);
    deleteSpriteAtlas(nodeId);
    const canvasEntry = canvasTextures.get(nodeId);
    if (canvasEntry) { destroyResource(canvasEntry.tex); canvasTextures.delete(nodeId); }
    pruneCanvasInputsForOwner(nodeId);
    const maskEntry = pathMaskTextures.get(nodeId);
    if (maskEntry) { destroyResource(maskEntry.tex); pathMaskTextures.delete(nodeId); }
    const img = imageTextures.get(nodeId);
    if (img) { destroyResource(img.tex); imageTextures.delete(nodeId); }
    evaluatorCache.delete(nodeId);
  }

  function invalidateAllLeaves() {
    htmlLeafRasterizer.invalidateAll();
    for (const id of [...spriteAtlasCache.keys()]) deleteSpriteAtlas(id);
    for (const entry of canvasTextures.values()) destroyResource(entry.tex);
    canvasTextures.clear();
    for (const entry of canvasInputCanvases.values()) disposeCanvasInputEntry(entry);
    canvasInputCanvases.clear();
    for (const entry of pathMaskTextures.values()) destroyResource(entry.tex);
    pathMaskTextures.clear();
    canvasCheckpoints.clear();
  }

  function saveCanvasCheckpoint(nodeId, leaf) {
    if (!leaf || typeof leaf.captureState !== 'function' || leaf.lastTimeSec === undefined) return;
    try {
      const cpKey = state.document.compositor?.subtreeSignatures?.[nodeId] ?? nodeId;
      const dt = state.frameRate.denominator / state.frameRate.numerator;
      const frameIdx = typeof leaf.currentFrame === 'number' ? Math.round(leaf.currentFrame) : 0;
      // State captured after render(frameIdx) represents the pre-render state of frameIdx + 1.
      saveCheckpoint(cpKey, frameIdx + 1, leaf.lastTimeSec + dt, leaf.captureState());
    } catch {}
  }

  function clearTables() {
    for (const entry of lutTexCache.values()) destroyResource(entry.tex);
    lutTexCache.clear();
    resolveCorrection.clear();
  }

  function pruneLive(liveNodeIds, liveSourceIds) {
    htmlLeafRasterizer.prune(liveNodeIds);
    for (const id of [...spriteAtlasCache.keys()]) if (!liveNodeIds.has(id)) deleteSpriteAtlas(id);
    for (const [id, entry] of canvasTextures) if (!liveNodeIds.has(id)) { destroyResource(entry.tex); canvasTextures.delete(id); }
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (!liveNodeIds.has(entry.ownerNodeId)) {
        disposeCanvasInputEntry(entry);
        canvasInputCanvases.delete(k);
      }
    }
    for (const [id, entry] of pathMaskTextures) if (!liveNodeIds.has(id)) { destroyResource(entry.tex); pathMaskTextures.delete(id); }
    const liveSigs = new Set(Object.values(state.document.compositor?.subtreeSignatures ?? {}));
    for (const key of canvasCheckpoints.keys()) {
      if (!liveNodeIds.has(key) && !liveSigs.has(key)) canvasCheckpoints.delete(key);
    }
    for (const [id, entry] of imageTextures) if (!liveNodeIds.has(id)) { destroyResource(entry.tex); imageTextures.delete(id); }
    for (const [id, entry] of videoTextures) if (!liveSourceIds.has(id)) { destroyResource(entry.tex); videoTextures.delete(id); }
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
      readbackCtx = readbackCanvas.getContext('2d', { willReadFrequently: true });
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

  async function presentTextureViaReadback(tex, w, h, unpremultiply, signal) {
    const bytesPerRow = (w * 4 + 255) & ~255;
    const needed = bytesPerRow * h;
    if (!readbackBuffer || readbackBufferSize < needed || readbackBuffer.mapState !== 'unmapped') {
      if (readbackBuffer) { try { readbackBuffer.destroy(); } catch {} }
      readbackBuffer = device.createBuffer({
        size: needed,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      readbackBufferSize = needed;
    }
    const buf = readbackBuffer;
    const enc = ensureEncoder();
    enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow, rowsPerImage: h }, [w, h, 1]);
    flushEncoder();
    const mapP = buf.mapAsync(GPUMapMode.READ, 0, needed);
    mapP.catch(() => {});
    let isMapped = false;
    try {
      await waitForFrame(mapP, signal);
      isMapped = true;
      assertAlive('presentTextureViaReadback');
      const mapped = new Uint8Array(buf.getMappedRange(0, needed));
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
      if (isMapped) {
        try { buf.unmap(); } catch {}
      } else {
        mapP.then(() => { try { buf.unmap(); } catch {} }, () => {});
      }
    }
  }

  function getOutputCanvas() {
    return brokenCanvasSwapchain && readbackCanvas ? readbackCanvas : canvas;
  }

  async function waitSubmittedWorkDone() {
    flushEncoder();
    if (typeof device?.queue?.onSubmittedWorkDone === 'function') {
      await device.queue.onSubmittedWorkDone();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    endActivePass();
    currentEncoder = null;
    if (readbackBuffer) { try { readbackBuffer.destroy(); } catch {} readbackBuffer = null; readbackBufferSize = 0; }
    readbackImageData = null;
    htmlLeafRasterizer.dispose(true);
    if (externalUploadTex) { try { externalUploadTex.tex.destroy(); } catch {} externalUploadTex = null; }
    for (const entry of spriteAtlasCache.values()) for (const page of entry.pages) { try { page.tex.destroy(); } catch {} }
    for (const entry of canvasTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of pathMaskTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of imageTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of videoTextures.values()) { try { entry.tex.destroy(); } catch {} }
    for (const entry of lutTexCache.values()) { try { entry.tex.destroy(); } catch {} }
    for (const s of surfaceLru) { try { s.tex.destroy(); } catch {} }
    for (const res of pendingDestroy.splice(0)) { try { res.destroy(); } catch {} }
    if (packSurf) { try { packSurf.tex.destroy(); } catch {} packSurf = null; }
    for (const slot of readbackSlots) {
      slot.mapPromise = null;
      if (slot.buf) { try { slot.buf.destroy(); } catch {} slot.buf = null; }
      slot.byteLength = 0;
    }
    for (const ch of uniformChunks) { try { ch.gpuBuf.destroy(); } catch {} }
    uniformChunks.length = 0;
    try { emptyLutTex.destroy(); } catch {}
    resolveCorrection.dispose();
    spriteAtlasCache.clear();
    canvasTextures.clear();
    pathMaskTextures.clear();
    pathMaskCanvasA = null;
    pathMaskCanvasB = null;
    canvasCheckpoints.clear();
    imageTextures.clear();
    videoTextures.clear();
    lutTexCache.clear();
    surfaceLru.length = 0;
    surfaceBuckets.clear();
    customPipelineCache.clear();
    customPipelinePending.clear();
    customGroup0BglCache.clear();
    fullPipeCache.clear();
    blitPipeCache.clear();
    evaluatorCache.clear();
    for (const entry of canvasInputCanvases.values()) disposeCanvasInputEntry(entry);
    canvasInputCanvases.clear();
    cachedFormatComp = null;
    cachedFormatMap = null;
    rgbaScratchCanvases.clear();
    svgUploadCanvas = null;
    uploadScratchCanvas = null;
    uploadScratchCtx = null;
    try { ctx?.unconfigure(); } catch {}
    try { device.destroy(); } catch {}
  }

  function resetRenderStats() {
    statHtmlLeafRasterizations = 0;
    statFloat16Surfaces = 0;
    statCanvasInputCpuReadbacks = 0;
  }

  function getRenderStats() {
    return {
      htmlLeafRasterizations: statHtmlLeafRasterizations,
      float16Surfaces: statFloat16Surfaces,
      canvasInputCpuReadbacks: statCanvasInputCpuReadbacks,
    };
  }

  return {
    epoch, isAlive, dispose,
    renderFrame, readPackedSlot, discardPackedSlot, getGpuInfo, staticSignatureAt,
    presentExternalSource, precompileShaders, waitSubmittedWorkDone, getOutputCanvas,
    invalidateLeaf, invalidateAllLeaves, saveCanvasCheckpoint, clearTables, pruneLive, clearSurfacePool,
    resetRenderStats, getRenderStats,
  };
}
`;
