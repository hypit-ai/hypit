import { Buffer as LumaBuffer, type Bindings, type RenderPipelineParameters, type VertexArray } from "@luma.gl/core/api";
import {
  webgl2Adapter,
  type WEBGLBuffer,
  type WEBGLFramebuffer,
  type WEBGLRenderPipeline,
  type WEBGLTexture,
  type WebGLDevice,
} from "@luma.gl/core/webgl";
import type { PictureRect } from "../../../../picture-space.js";
import { mat4Identity, mat4Multiply, mat4Ortho, type Mat4 } from "../../../../space-math.js";
import { createCorrectionTextures } from "../../../rgb-correction.js";
import {
  computeMipLevelCount,
  isOpaqueVideoSource,
  packLutRgba16f,
  surfTex,
  surfView,
  type BackendCustomPipeline,
  type BackendLut3d,
  type BackendPersistentTexture,
  type BackendResource,
  type BackendTexture,
  type BackendTextureFormat,
  type BackendTextureView,
  type BlitBlendMode,
  type CompositorBackend,
  type CustomShaderPrep,
  type FullPipelineName,
  type PackSurface,
  type PictureCstPlan,
  type Poly3dDrawItem,
  type TextureLedgerHandle,
  type VideoColorRemap,
} from "../../backend-contract.js";
import {
  BUILTIN_BLIT_2D_PIPELINE,
  BUILTIN_FULL_PIPELINE_BY_NAME,
  BUILTIN_POLY_3D_PIPELINE,
  type BuiltinBindLayoutKind,
} from "../../builtin-pipelines.js";
import { createTextureLedger } from "../../texture-ledger.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  createDeviceLostError,
  type CompositorHostDeps,
  type CompositorRenderStats,
  type CompositorSurface,
  type GpuInfo,
  type OffscreenSurfaceFormat,
  type RenderTarget,
  type UploadTextureEntry,
  type VideoSourceLike,
} from "../../types.js";
import { ensureNagaTranslatorReady, translateWgslToGlsl300, type TranslatedGlslProgram } from "./wgsl-to-glsl.js";

/**
 * Completely isolated WebGL 2 compositor backend powered by `@luma.gl/core/webgl` and `naga-wasm`.
 *
 * ZERO WebGPU imports, ZERO `navigator.gpu` access, ZERO hand-rolled shader translation or GL state machine.
 *
 * Coordinate convention:
 * - `naga-wasm` emits `gl_Position.yz = vec2(-gl_Position.y, gl_Position.z * 2.0 - gl_Position.w)`
 *   on every translated vertex shader (`adjustCoordinateSpace: true`).
 * - Consequently, every offscreen FBO and texture lives natively in top-down WebGPU orientation
 *   (`row 0 = top`, `v = 0 = top`, `texelFetch y = 0 = top`, `readPixels row 0 = top`).
 * - Only on final screen canvas flush (`flushEncoder` when `screenDirty`) does a single hardware
 *   Y-flipped `gl.blitFramebuffer` copy the top-down `screenBackbuffer` FBO into the default
 *   bottom-up WebGL 2 backbuffer.
 */

type WebGl2TextureHandle = BackendTexture & {
  readonly lumaTex: WEBGLTexture;
  readonly width: number;
  readonly height: number;
  readonly format: BackendTextureFormat;
  readonly mipLevelCount: number;
  readonly dimension: "2d" | "3d";
  fb: WEBGLFramebuffer | null;
  destroyed: boolean;
  destroy(): void;
};

type WebGl2TextureViewHandle = BackendTextureView & {
  readonly texHandle: WebGl2TextureHandle;
};

type CompiledGlPipeline = {
  readonly pipeline: WEBGLRenderPipeline;
  readonly translated: TranslatedGlslProgram;
  readonly uniformBindings: readonly { readonly name: string; readonly group: number; readonly binding: number }[];
  readonly textureBindings: readonly { readonly name: string; readonly group: number; readonly binding: number }[];
};

type WebGl2CustomPipelineInternal = BackendCustomPipeline & {
  readonly compiled: CompiledGlPipeline;
};

type ReadbackSlot = {
  pbo: WebGLBuffer | null;
  sync: WebGLSync | null;
  byteLength: number;
  width: number;
  height: number;
  pending: boolean;
};

type CanvasInputEntry = {
  ownerNodeId: string;
  readonly canvas: OffscreenCanvas;
  readonly ctx: OffscreenCanvasRenderingContext2D;
  imageData: ImageData | null;
  width: number;
  height: number;
};

export type CreateWebGl2BackendOptions = {
  readonly wasmUrl?: string | URL;
  readonly backendReason?: string;
};

const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|basic render|warp|microsoft basic|cpu/i;

function lumaBlendParameters(mode: BlitBlendMode): RenderPipelineParameters {
  if (mode === "none") {
    return { cullMode: "none", depthWriteEnabled: false, blend: false };
  }
  if (mode === "add") {
    return {
      cullMode: "none",
      depthWriteEnabled: false,
      blend: true,
      blendColorOperation: "add",
      blendColorSrcFactor: "one",
      blendColorDstFactor: "one",
      blendAlphaOperation: "add",
      blendAlphaSrcFactor: "one",
      blendAlphaDstFactor: "one",
    };
  }
  if (mode === "max") {
    return {
      cullMode: "none",
      depthWriteEnabled: false,
      blend: true,
      blendColorOperation: "max",
      blendColorSrcFactor: "one",
      blendColorDstFactor: "one",
      blendAlphaOperation: "max",
      blendAlphaSrcFactor: "one",
      blendAlphaDstFactor: "one",
    };
  }
  // "over" (premultiplied alpha)
  return {
    cullMode: "none",
    depthWriteEnabled: false,
    blend: true,
    blendColorOperation: "add",
    blendColorSrcFactor: "one",
    blendColorDstFactor: "one-minus-src-alpha",
    blendAlphaOperation: "add",
    blendAlphaSrcFactor: "one",
    blendAlphaDstFactor: "one-minus-src-alpha",
  };
}

function collectCompiledBindings(translated: TranslatedGlslProgram): {
  readonly uniformBindings: readonly { readonly name: string; readonly group: number; readonly binding: number }[];
  readonly textureBindings: readonly { readonly name: string; readonly group: number; readonly binding: number }[];
} {
  const uniformBindings: { readonly name: string; readonly group: number; readonly binding: number }[] = [];
  const seenUniforms = new Set<string>();
  for (const refl of [translated.vertexReflection, translated.fragmentReflection]) {
    for (const [name, rb] of Object.entries(refl.uniforms)) {
      if (!rb || seenUniforms.has(name)) continue;
      seenUniforms.add(name);
      uniformBindings.push({ name, group: rb.group, binding: rb.binding });
    }
  }
  const textureBindings: { readonly name: string; readonly group: number; readonly binding: number }[] = [];
  for (const [name, entry] of Object.entries(translated.fragmentReflection.textures)) {
    if (!entry?.texture) continue;
    textureBindings.push({ name, group: entry.texture.group, binding: entry.texture.binding });
  }
  return { uniformBindings, textureBindings };
}

function padTo16Bytes(src: Uint8Array, scratch: Uint8Array): Uint8Array {
  const paddedLen = Math.max(16, Math.ceil(src.byteLength / 16) * 16);
  if (paddedLen === src.byteLength) return src;
  const out = scratch.byteLength >= paddedLen ? scratch.subarray(0, paddedLen) : new Uint8Array(paddedLen);
  out.fill(0);
  out.set(src, 0);
  return out;
}

export async function createWebGl2Backend(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  host: CompositorHostDeps,
  options?: CreateWebGl2BackendOptions,
): Promise<CompositorBackend> {
  await ensureNagaTranslatorReady(options?.wasmUrl);

  const rawGl = canvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
  });
  if (!rawGl) {
    throw new Error("Failed to acquire a WebGL 2 context on OffscreenCanvas.");
  }
  const gl: WebGL2RenderingContext = rawGl;

  // Enable float16 / float32 color buffer and anisotropic extensions up front
  gl.getExtension("EXT_color_buffer_float");
  gl.getExtension("EXT_color_buffer_half_float");
  gl.getExtension("OES_texture_float_linear");
  gl.getExtension("EXT_texture_filter_anisotropic");

  const device: WebGLDevice = await webgl2Adapter.attach(gl);
  const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
  const rawVendor = debugExt ? String(gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) || "") : "";
  const rawRenderer = debugExt ? String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) || "") : "";
  const vendor = rawVendor || device.info.vendor || "";
  const renderer = rawRenderer || device.info.renderer || "WebGL 2";
  const isFallback = SOFTWARE_RENDERER_RE.test(renderer) || SOFTWARE_RENDERER_RE.test(vendor);
  const ua = typeof navigator !== "undefined" ? (navigator.userAgent || "") : "";
  const plat = typeof navigator !== "undefined"
    ? ((navigator as { readonly userAgentData?: { readonly platform?: string }; readonly platform?: string }).userAgentData?.platform ?? navigator.platform ?? "")
    : "";
  const isLinux = /linux/i.test(plat) || /linux/i.test(ua);
  // Headless Linux SwiftShader's software OpenH264 encoder mis-converts opaque WebGL 2 canvas VideoFrames
  // without BT.709 limited-range I420 coefficients; match WebGPU's 2D readback presentation on Linux SwiftShader.
  const brokenCanvasSwapchain = isFallback && isLinux;
  const backendReason = options?.backendReason ?? "webgl2";

  const hasFloat16Render = Boolean(
    device.features.has("float16-renderable-webgl")
    || gl.getExtension("EXT_color_buffer_float")
    || gl.getExtension("EXT_color_buffer_half_float"),
  );
  const maxTexSize = Math.min(8192, device.limits.maxTextureDimension2D || 4096);
  const maxCubeSize = Math.min(256, device.limits.maxTextureDimension3D || 64);

  let disposed = false;
  let contextLost = false;
  const onContextLost = (event: Event): void => {
    try { event.preventDefault(); } catch {}
    contextLost = true;
    if (!disposed && typeof onDeviceLost === "function") {
      onDeviceLost("webglcontextlost");
    }
  };
  canvas.addEventListener("webglcontextlost", onContextLost);

  const stats = {
    leafRasterizations: 0,
    float16Surfaces: 0,
    canvasInputCpuReadbacks: 0,
    temporalShutterFastDraws: 0,
    temporalShutterBypassed: 0,
    temporalInvariantHits: 0,
    space3dFastDraws: 0,
    space3dBspDraws: 0,
    fusedColorTransferPasses: 0,
    fusedClearPasses: 0,
    directSurfaceHandoffs: 0,
    builtinEvaluatorCalls: 0,
  };

  function isAlive(): boolean {
    return !disposed && !contextLost && !gl.isContextLost();
  }
  function assertAlive(stage: string): void {
    if (!isAlive()) throw createDeviceLostError(stage);
  }

  function destroyResource(res: BackendResource | null | undefined): void {
    if (!res) return;
    try { res.destroy(); } catch {}
  }

  function makeTextureHandle(
    lumaTex: WEBGLTexture,
    width: number,
    height: number,
    format: BackendTextureFormat,
    mipLevelCount: number,
    dimension: "2d" | "3d" = "2d",
  ): WebGl2TextureHandle {
    if (dimension === "2d") {
      gl.bindTexture(gl.TEXTURE_2D, lumaTex.handle);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, Math.max(0, mipLevelCount - 1));
    }
    const handle: WebGl2TextureHandle = {
      lumaTex,
      width,
      height,
      format,
      mipLevelCount,
      dimension,
      fb: null,
      destroyed: false,
      destroy(): void {
        if (handle.destroyed) return;
        handle.destroyed = true;
        if (handle.fb) {
          try { handle.fb.destroy(); } catch {}
          handle.fb = null;
        }
        try { handle.lumaTex.destroy(); } catch {}
      },
    };
    return handle;
  }

  function getFramebuffer(texHandle: WebGl2TextureHandle): WEBGLFramebuffer {
    if (!texHandle.fb) {
      texHandle.fb = device.createFramebuffer({
        width: texHandle.width,
        height: texHandle.height,
        colorAttachments: [texHandle.lumaTex],
      });
    }
    return texHandle.fb;
  }

  function makeView(texHandle: WebGl2TextureHandle): WebGl2TextureViewHandle {
    return { texHandle };
  }

  // Reusable UBOs for group 0 (builtin/pass uniforms) and group 1 (custom shader Params)
  let uboGroup0: WEBGLBuffer = device.createBuffer({ usage: LumaBuffer.UNIFORM | LumaBuffer.COPY_DST, byteLength: 256 });
  let uboGroup0Size = 256;
  let uboGroup1: WEBGLBuffer = device.createBuffer({ usage: LumaBuffer.UNIFORM | LumaBuffer.COPY_DST, byteLength: 256 });
  let uboGroup1Size = 256;
  const padScratch = new Uint8Array(1024);

  function writeUbo(slot: 0 | 1, rawBytes: Uint8Array): WEBGLBuffer {
    const bytes = padTo16Bytes(rawBytes, padScratch);
    const needed = bytes.byteLength;
    if (slot === 0) {
      if (needed > uboGroup0Size) {
        uboGroup0.destroy();
        uboGroup0Size = Math.ceil(needed / 256) * 256;
        uboGroup0 = device.createBuffer({ usage: LumaBuffer.UNIFORM | LumaBuffer.COPY_DST, byteLength: uboGroup0Size });
      }
      uboGroup0.write(bytes);
      return uboGroup0;
    }
    if (needed > uboGroup1Size) {
      uboGroup1.destroy();
      uboGroup1Size = Math.ceil(needed / 256) * 256;
      uboGroup1 = device.createBuffer({ usage: LumaBuffer.UNIFORM | LumaBuffer.COPY_DST, byteLength: uboGroup1Size });
    }
    uboGroup1.write(bytes);
    return uboGroup1;
  }

  // Reusable vertex buffer + VAO for poly3d
  let poly3dVbo: WEBGLBuffer | null = null;
  let poly3dVboSize = 0;
  let poly3dVao: VertexArray | null = null;

  // Pending lazy clears (same semantics as WebGPU fused clears)
  const pendingClears = new Map<WebGl2TextureHandle, readonly [number, number, number, number]>();

  function consumePendingClear(texHandle: WebGl2TextureHandle): readonly [number, number, number, number] | null {
    const rgba = pendingClears.get(texHandle);
    if (!rgba) return null;
    pendingClears.delete(texHandle);
    stats.fusedClearPasses += 1;
    return rgba;
  }

  function flushPendingClear(view: BackendTextureView | null | undefined): void {
    const v = view as WebGl2TextureViewHandle | null | undefined;
    if (!v || pendingClears.size === 0) return;
    const rgba = pendingClears.get(v.texHandle);
    if (!rgba) return;
    pendingClears.delete(v.texHandle);
    const fb = getFramebuffer(v.texHandle);
    const pass = device.beginRenderPass({
      framebuffer: fb,
      clearColor: [rgba[0], rgba[1], rgba[2], rgba[3]],
      clearDepth: false,
      clearStencil: false,
    });
    pass.end();
  }

  function flushAllPendingClears(): void {
    if (pendingClears.size === 0) return;
    for (const [texHandle, rgba] of [...pendingClears]) {
      pendingClears.delete(texHandle);
      if (texHandle.destroyed) continue;
      const fb = getFramebuffer(texHandle);
      const pass = device.beginRenderPass({
        framebuffer: fb,
        clearColor: [rgba[0], rgba[1], rgba[2], rgba[3]],
        clearDepth: false,
        clearStencil: false,
      });
      pass.end();
    }
  }

  // Screen backbuffer (top-down RGBA8 FBO blitted with Y-flip onto default canvas on flush)
  let screenBackbuffer: WebGl2TextureHandle | null = null;
  let screenBackbufferView: WebGl2TextureViewHandle | null = null;
  let screenDirty = false;

  function acquireScreenTarget(width: number, height: number): RenderTarget {
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    if (!screenBackbuffer || screenBackbuffer.width !== width || screenBackbuffer.height !== height) {
      if (screenBackbuffer) {
        pendingClears.delete(screenBackbuffer);
        screenBackbuffer.destroy();
      }
      const lumaTex = device.createTexture({
        width,
        height,
        format: "rgba8unorm",
        usage: 0x10 | 0x04 | 0x01 | 0x02,
        sampler: { minFilter: "linear", magFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
      });
      screenBackbuffer = makeTextureHandle(lumaTex, width, height, OFFSCREEN_FORMAT, 1, "2d");
      screenBackbufferView = makeView(screenBackbuffer);
    }
    screenDirty = true;
    return { tex: screenBackbuffer, view: screenBackbufferView!, format: OFFSCREEN_FORMAT, isScreen: true };
  }

  function presentScreenBackbuffer(): void {
    if (!screenDirty || !screenBackbuffer || screenBackbuffer.destroyed) return;
    screenDirty = false;
    const w = screenBackbuffer.width;
    const h = screenBackbuffer.height;
    const srcFb = getFramebuffer(screenBackbuffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFb.handle);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.blitFramebuffer(0, h, w, 0, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  function flushEncoder(): void {
    flushAllPendingClears();
    presentScreenBackbuffer();
    device.submit();
  }

  function discardPendingEncoder(): void {
    pendingClears.clear();
    screenDirty = false;
  }

  // Pipeline compilation & caches (all WGSL -> GLSL ES 300 via naga-wasm)
  const fullPipeCache = new Map<string, CompiledGlPipeline>();
  const blitPipeCache = new Map<string, CompiledGlPipeline>();
  const poly3dPipeCache = new Map<string, CompiledGlPipeline>();

  function compileGlPipeline(
    label: string,
    wgsl: string,
    vsEntry: string,
    fsEntry: string,
    parameters: RenderPipelineParameters,
    bufferLayout?: { readonly name: string; readonly byteStride: number; readonly attributes: { readonly attribute: string; readonly format: "float32x3" | "float32x2"; readonly byteOffset: number }[] }[],
  ): CompiledGlPipeline {
    const translated = translateWgslToGlsl300(wgsl, vsEntry, fsEntry);
    const vs = device.createShader({ id: `${label}:vs`, stage: "vertex", source: translated.vertexCode });
    const fs = device.createShader({ id: `${label}:fs`, stage: "fragment", source: translated.fragmentCode });
    const pipeline = device.createRenderPipeline({
      id: label,
      vs,
      fs,
      topology: "triangle-list",
      parameters,
      ...(bufferLayout ? { bufferLayout } : {}),
    });
    const { uniformBindings, textureBindings } = collectCompiledBindings(translated);
    return { pipeline, translated, uniformBindings, textureBindings };
  }

  function getFullPipeline(name: FullPipelineName): CompiledGlPipeline {
    const resolvedName = name === "videoNormExt" ? "videoNorm2d" : name;
    let compiled = fullPipeCache.get(resolvedName);
    if (!compiled) {
      const spec = BUILTIN_FULL_PIPELINE_BY_NAME[resolvedName];
      compiled = compileGlPipeline(
        `full:${resolvedName}`,
        spec.wgsl,
        spec.vsEntry,
        spec.fsEntry,
        lumaBlendParameters("none"),
      );
      fullPipeCache.set(resolvedName, compiled);
    }
    return compiled;
  }

  function getBlitPipeline(blendMode: BlitBlendMode): CompiledGlPipeline {
    let compiled = blitPipeCache.get(blendMode);
    if (!compiled) {
      compiled = compileGlPipeline(
        `blit:${blendMode}`,
        BUILTIN_BLIT_2D_PIPELINE.wgsl,
        BUILTIN_BLIT_2D_PIPELINE.vsEntry,
        BUILTIN_BLIT_2D_PIPELINE.fsEntry,
        lumaBlendParameters(blendMode),
      );
      blitPipeCache.set(blendMode, compiled);
    }
    return compiled;
  }

  function getPoly3dPipeline(blendMode: BlitBlendMode): CompiledGlPipeline {
    let compiled = poly3dPipeCache.get(blendMode);
    if (!compiled) {
      compiled = compileGlPipeline(
        `poly3d:${blendMode}`,
        BUILTIN_POLY_3D_PIPELINE.wgsl,
        BUILTIN_POLY_3D_PIPELINE.vsEntry,
        BUILTIN_POLY_3D_PIPELINE.fsEntry,
        lumaBlendParameters(blendMode),
        [{
          name: "poly3dVerts",
          byteStride: 20,
          attributes: [
            { attribute: "_p2vs_location0", format: "float32x3", byteOffset: 0 },
            { attribute: "_p2vs_location1", format: "float32x2", byteOffset: 12 },
          ],
        }],
      );
      poly3dPipeCache.set(blendMode, compiled);
    }
    return compiled;
  }

  // Scratch uniform buffers (identical layout to WebGPU)
  const blitU = new Float32Array(36);
  const videoNormU = new Float32Array(36);
  const packU = new Float32Array(8);
  const csConvertU = new Float32Array(4);
  const blendU = new Float32Array(4);
  const matteU = new Float32Array(4);
  const blurU = new Float32Array(8);
  const borderU = new Float32Array(16);
  const shadowCompU = new Float32Array(12);
  const dissolveU = new Float32Array(4);
  const rgbTransferBuf = new ArrayBuffer(160);
  const rgbTransferF32 = new Float32Array(rgbTransferBuf);
  const rgbTransferI32 = new Int32Array(rgbTransferBuf);
  const rgbTransferU32 = new Uint32Array(rgbTransferBuf);
  const detailBlurU = new Float32Array(4);
  const detailBuf = new ArrayBuffer(64);
  const detailF32 = new Float32Array(detailBuf);
  const detailU32 = new Uint32Array(detailBuf);
  const customBuiltinsU = new Float32Array(16);
  const poly3dU = new Float32Array(20);

  function createDataTexture2d(
    width: number,
    height: number,
    format: BackendTextureFormat,
    data: Float32Array | null,
    _bytesPerRow: number,
  ): { readonly tex: BackendTexture; readonly view: BackendTextureView } {
    const lumaFmt = format === "r32float" ? "r32float" : format === "rgba32float" ? "rgba32float" : "rgba8unorm";
    const lumaTex = device.createTexture({
      width,
      height,
      format: lumaFmt,
      ...(data ? { data } : {}),
      // Unfilterable 32-bit float textures MUST use NEAREST in WebGL 2 so texelFetch never returns (0,0,0,1).
      sampler: { minFilter: "nearest", magFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
    });
    const tex = makeTextureHandle(lumaTex, width, height, format, 1, "2d");
    return { tex, view: makeView(tex) };
  }

  function createLut3dTexture(size: number, rgb: Float32Array): BackendLut3d {
    const packed = packLutRgba16f(rgb);
    const lumaTex = device.createTexture({
      dimension: "3d",
      width: size,
      height: size,
      depth: size,
      format: "rgba16float",
      data: packed,
      sampler: {
        minFilter: "linear",
        magFilter: "linear",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
        addressModeW: "clamp-to-edge",
      },
    });
    const tex = makeTextureHandle(lumaTex, size, size, FLOAT16_FORMAT, 1, "3d");
    return { tex, view: makeView(tex) };
  }

  const emptyLutTex = makeTextureHandle(
    device.createTexture({
      dimension: "3d",
      width: 1,
      height: 1,
      depth: 1,
      format: "rgba16float",
      data: new Uint16Array([0, 0, 0, 0x3c00]),
      sampler: { minFilter: "linear", magFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", addressModeW: "clamp-to-edge" },
    }),
    1,
    1,
    FLOAT16_FORMAT,
    1,
    "3d",
  );
  const emptyLutView = makeView(emptyLutTex);

  const empty2dTex = makeTextureHandle(
    device.createTexture({
      width: 1,
      height: 1,
      format: "rgba8unorm",
      data: new Uint8Array([0, 0, 0, 0]),
      sampler: { minFilter: "linear", magFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
    }),
    1,
    1,
    OFFSCREEN_FORMAT,
    1,
    "2d",
  );
  const empty2dView = makeView(empty2dTex);
  const resolveCorrection = createCorrectionTextures({ createDataTexture2d, destroyResource });

  // Double-buffered PBO readback slots
  let packSurf: PackSurface | null = null;
  const readbackSlots: [ReadbackSlot, ReadbackSlot] = [
    { pbo: null, sync: null, byteLength: 0, width: 0, height: 0, pending: false },
    { pbo: null, sync: null, byteLength: 0, width: 0, height: 0, pending: false },
  ];

  function ensurePackSurface(width: number, height: number): PackSurface {
    if (packSurf && packSurf.width === width && packSurf.height === height) return packSurf;
    if (packSurf) {
      destroyResource(packSurf.tex);
      packSurf = null;
    }
    const lumaTex = device.createTexture({
      width,
      height,
      format: "rgba8unorm",
      usage: 0x10 | 0x04 | 0x01,
      sampler: { minFilter: "nearest", magFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
    });
    const tex = makeTextureHandle(lumaTex, width, height, OFFSCREEN_FORMAT, 1, "2d");
    const created: PackSurface = { tex, view: makeView(tex), width, height };
    packSurf = created;
    return created;
  }

  function discardPackedSlot(slotIndex: 0 | 1): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) return;
    if (slot.sync) {
      try { gl.deleteSync(slot.sync); } catch {}
      slot.sync = null;
    }
    slot.pending = false;
  }

  function startReadbackSlot(slotIndex: 0 | 1, srcTex: BackendTexture, width: number, height: number): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error("Invalid readback slot " + slotIndex);
    discardPackedSlot(slotIndex);
    const byteLength = width * height * 4;
    if (!slot.pbo || slot.byteLength < byteLength) {
      if (slot.pbo) { try { gl.deleteBuffer(slot.pbo); } catch {} }
      slot.pbo = gl.createBuffer();
      if (!slot.pbo) throw new Error("Failed to create WebGL 2 PIXEL_PACK_BUFFER.");
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      slot.byteLength = byteLength;
    }
    slot.width = width;
    slot.height = height;
    flushAllPendingClears();
    const fb = getFramebuffer(srcTex as WebGl2TextureHandle);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb.handle);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    slot.pending = true;
    assertAlive("startReadbackSlot");
  }

  async function waitSyncObject(sync: WebGLSync, signal?: AbortSignal): Promise<void> {
    while (true) {
      signal?.throwIfAborted();
      assertAlive("readPackedSlot-wait");
      const status = gl.clientWaitSync(sync, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) return;
      if (status === gl.WAIT_FAILED) return;
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }

  async function readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number> {
    const slot = readbackSlots[slotIndex];
    if (!slot || !slot.pbo || !slot.pending) throw new Error("Readback slot " + slotIndex + " has no pending readback.");
    const tightTotal = slot.width * slot.height * 4;
    if (dst.byteLength < tightTotal) throw new Error("Readback destination buffer too small.");
    const sync = slot.sync;
    try {
      if (sync) {
        await host.waitForFrame(waitSyncObject(sync, signal), signal);
      }
      assertAlive("readPackedSlot");
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst, 0, tightTotal);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return tightTotal;
    } finally {
      discardPackedSlot(slotIndex);
    }
  }

  // Unified texture ledger & surface pool (identical budget semantics to WebGPU)
  let frameSerial = 0;
  let inFrame = false;
  const ledgerController = createTextureLedger(host, () => ({ frameSerial, inFrame }));
  const textureLedger = ledgerController.ledger;

  const surfaceBuckets = new Map<string, CompositorSurface[]>();
  const surfaceLru: CompositorSurface[] = [];
  const surfaceLastUsed = new WeakMap<CompositorSurface, number>();
  const surfaceLedgerHandles = new WeakMap<CompositorSurface, TextureLedgerHandle>();
  const maxSurfacePoolCount = 48;

  function removePooledSurfaceAt(lruIdx: number): void {
    const old = surfaceLru.splice(lruIdx, 1)[0]!;
    const oldMipSuffix = (old.mipLevelCount ?? 1) > 1 ? ":mip" : "";
    const oldKey = (old.format || OFFSCREEN_FORMAT) + ":" + old.width + "x" + old.height + oldMipSuffix;
    const ob = surfaceBuckets.get(oldKey);
    if (ob) {
      const idx = ob.indexOf(old);
      if (idx >= 0) ob.splice(idx, 1);
    }
    surfaceLedgerHandles.get(old)?.remove();
    surfaceLedgerHandles.delete(old);
    destroyResource(surfTex(old));
  }

  function removePooledSurface(target: CompositorSurface): void {
    const idx = surfaceLru.indexOf(target);
    if (idx >= 0) {
      removePooledSurfaceAt(idx);
    } else {
      surfaceLedgerHandles.get(target)?.remove();
      surfaceLedgerHandles.delete(target);
    }
  }

  function evictStaleSurfaces(olderThanFrame: number, onlyWhileOverCount: boolean): void {
    let i = 0;
    while (i < surfaceLru.length) {
      if (onlyWhileOverCount && surfaceLru.length <= maxSurfacePoolCount) break;
      const s = surfaceLru[i]!;
      const used = surfaceLastUsed.get(s) ?? 0;
      if (used < olderThanFrame) removePooledSurfaceAt(i);
      else i += 1;
    }
  }

  function beginFrame(): void {
    frameSerial += 1;
    inFrame = true;
  }

  function endFrame(): void {
    const expiryCutoff = frameSerial - 1;
    if (expiryCutoff > 0) evictStaleSurfaces(expiryCutoff, false);
    evictStaleSurfaces(frameSerial, true);
    textureLedger.enforceBudget(undefined, true);
    inFrame = false;
  }

  function createColorTextureHandle(
    w: number,
    h: number,
    format: OffscreenSurfaceFormat,
    mipLevelCount: number,
  ): WebGl2TextureHandle {
    const effectiveFmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT && hasFloat16Render ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const lumaTex = device.createTexture({
      width: w,
      height: h,
      format: effectiveFmt,
      mipLevels: mipLevelCount,
      usage: 0x10 | 0x04 | 0x01 | 0x02,
      sampler: mipLevelCount > 1
        ? {
            minFilter: "linear",
            magFilter: "linear",
            mipmapFilter: "linear",
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
            maxAnisotropy: 8,
          }
        : {
            minFilter: "linear",
            magFilter: "linear",
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
          },
    });
    return makeTextureHandle(lumaTex, w, h, effectiveFmt, mipLevelCount, "2d");
  }

  function acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    mipmapped = false,
  ): CompositorSurface {
    assertAlive("acquireSurface");
    const w = Math.max(1, Math.min(maxTexSize, width | 0));
    const h = Math.max(1, Math.min(maxTexSize, height | 0));
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT && hasFloat16Render ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const mipLevelCount = mipmapped ? computeMipLevelCount(w, h) : 1;
    if (fmt === FLOAT16_FORMAT) stats.float16Surfaces += 1;
    const key = fmt + ":" + w + "x" + h + (mipLevelCount > 1 ? ":mip" : "");
    const bucket = surfaceBuckets.get(key);
    if (bucket && bucket.length > 0) {
      const s = bucket.pop()!;
      const idx = surfaceLru.indexOf(s);
      if (idx >= 0) surfaceLru.splice(idx, 1);
      surfaceLedgerHandles.get(s)?.remove();
      surfaceLedgerHandles.delete(s);
      s.region = region;
      surfaceLastUsed.set(s, frameSerial);
      return s;
    }
    const bpp = fmt === FLOAT16_FORMAT ? 8 : 4;
    const tex = createColorTextureHandle(w, h, fmt, mipLevelCount);
    const view = makeView(tex);
    const bytes = mipLevelCount > 1 ? Math.ceil((w * h * bpp * 4) / 3) : w * h * bpp;
    const created: CompositorSurface = {
      tex,
      view,
      width: w,
      height: h,
      mipLevelCount,
      format: fmt,
      bytes,
      region,
      pooled: true,
    };
    surfaceLastUsed.set(created, frameSerial);
    return created;
  }

  function releaseSurface(surface: CompositorSurface | null | undefined): void {
    if (!surface) return;
    if (typeof surface.__consumeDag === "function") {
      surface.__consumeDag();
      return;
    }
    if (!surface.pooled) return;
    const rawTex = surfTex(surface) as WebGl2TextureHandle | null;
    if (rawTex) pendingClears.delete(rawTex);
    if (disposed || contextLost) {
      destroyResource(rawTex);
      return;
    }
    const fmt = surface.format || OFFSCREEN_FORMAT;
    const mipSuffix = (surface.mipLevelCount ?? 1) > 1 ? ":mip" : "";
    const key = fmt + ":" + surface.width + "x" + surface.height + mipSuffix;
    let bucket = surfaceBuckets.get(key);
    if (!bucket) {
      bucket = [];
      surfaceBuckets.set(key, bucket);
    }
    surfaceLastUsed.set(surface, frameSerial);
    bucket.push(surface);
    surfaceLru.push(surface);
    const handle = textureLedger.register({
      bytes: surface.bytes ?? 0,
      evict: () => { removePooledSurface(surface); },
    });
    surfaceLedgerHandles.set(surface, handle);
    if (surfaceLru.length > maxSurfacePoolCount) {
      evictStaleSurfaces(frameSerial - 1, true);
      const burstMaxCount = maxSurfacePoolCount * 2;
      while (surfaceLru.length > burstMaxCount) removePooledSurfaceAt(0);
    }
    textureLedger.enforceBudget(handle);
  }

  function clearSurfacePool(): void {
    pendingClears.clear();
    for (const s of surfaceLru) {
      surfaceLedgerHandles.get(s)?.remove();
      surfaceLedgerHandles.delete(s);
      destroyResource(surfTex(s));
    }
    surfaceLru.length = 0;
    surfaceBuckets.clear();
  }

  function createUploadTexture(w: number, h: number, mipLevelCount = 1): UploadTextureEntry {
    const texW = Math.max(1, w);
    const texH = Math.max(1, h);
    const mips = Math.max(1, Math.min(mipLevelCount | 0, computeMipLevelCount(texW, texH)));
    const tex = createColorTextureHandle(texW, texH, OFFSCREEN_FORMAT, mips);
    return { tex, view: makeView(tex), width: texW, height: texH, mipLevelCount: mips };
  }

  function createPersistentRenderTexture(
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    mipLevelCount = 1,
  ): BackendPersistentTexture {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    const mips = Math.max(1, Math.min(mipLevelCount | 0, computeMipLevelCount(w, h)));
    const tex = createColorTextureHandle(w, h, format, mips);
    const view = makeView(tex);
    return { tex, view, renderView: view, width: w, height: h, format: tex.format as OffscreenSurfaceFormat, mipLevelCount: mips };
  }

  function generateMipmaps(
    tex: BackendTexture,
    _width: number,
    _height: number,
    _format: OffscreenSurfaceFormat,
    mipLevelCount: number,
    baseRenderView?: BackendTextureView,
  ): void {
    if (mipLevelCount <= 1 || !isAlive()) return;
    if (baseRenderView) flushPendingClear(baseRenderView);
    const texHandle = tex as WebGl2TextureHandle;
    gl.bindTexture(gl.TEXTURE_2D, texHandle.lumaTex.handle);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, Math.max(0, mipLevelCount - 1));
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  function uploadTexture(
    entry: { readonly tex: BackendTexture; readonly width: number; readonly height: number },
    source: VideoSourceLike,
    opts?: {
      readonly opaque?: boolean;
      readonly premultiplied?: boolean;
    },
  ): void {
    const texHandle = entry.tex as WebGl2TextureHandle;
    const opaque = opts?.opaque === true;
    const premultiplied = opts?.premultiplied === true;
    const needsPremul = !opaque && !premultiplied;
    gl.bindTexture(gl.TEXTURE_2D, texHandle.lumaTex.handle);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, needsPremul ? 1 : 0);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    try {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        entry.width,
        entry.height,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        source as TexImageSource,
      );
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "SecurityError") {
        throw new Error('Canvas visual was tainted by a cross-origin image; use context.input(name) or context.loadImage(id).', { cause: error });
      }
      throw error;
    } finally {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    }
  }

  function clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void {
    const view = target.view as WebGl2TextureViewHandle;
    pendingClears.set(view.texHandle, [rgba[0], rgba[1], rgba[2], rgba[3]]);
  }

  function copySurfaceToSurface(srcTex: BackendTexture, dstTex: BackendTexture, width: number, height: number): void {
    const srcHandle = srcTex as WebGl2TextureHandle;
    const dstHandle = dstTex as WebGl2TextureHandle;
    const srcPending = pendingClears.get(srcHandle);
    if (srcPending) flushPendingClear(makeView(srcHandle));
    pendingClears.delete(dstHandle);
    const srcFb = getFramebuffer(srcHandle);
    const dstFb = getFramebuffer(dstHandle);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFb.handle);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstFb.handle);
    gl.disable(gl.SCISSOR_TEST);
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  }

  function bindCompiledAndDraw(
    compiled: CompiledGlPipeline,
    targetHandle: WebGl2TextureHandle,
    targetW: number,
    targetH: number,
    clearColor: readonly [number, number, number, number] | false,
    ubo0: WEBGLBuffer | null,
    ubo1: WEBGLBuffer | null,
    texturesByBinding: ReadonlyMap<number, WEBGLTexture>,
    vertexCount: number,
    firstVertex = 0,
    vertexArray?: VertexArray,
  ): void {
    const bindings: Bindings = {};
    for (const ub of compiled.uniformBindings) {
      if (ub.group === 0 && ubo0) bindings[ub.name] = ubo0;
      else if (ub.group === 1 && ubo1) bindings[ub.name] = ubo1;
    }
    for (const tb of compiled.textureBindings) {
      const lumaTex = texturesByBinding.get(tb.binding);
      if (!lumaTex) throw new Error(`Missing WebGL2 texture binding @binding(${tb.binding}) for ${tb.name}`);
      bindings[tb.name] = lumaTex;
    }
    const fb = getFramebuffer(targetHandle);
    const pass = device.beginRenderPass({
      framebuffer: fb,
      clearColor: clearColor ? [clearColor[0], clearColor[1], clearColor[2], clearColor[3]] : false,
      clearDepth: false,
      clearStencil: false,
      parameters: { viewport: [0, 0, targetW, targetH] },
    });
    pass.setPipeline(compiled.pipeline);
    pass.setBindings(bindings);
    if (vertexArray) pass.setVertexArray(vertexArray);
    pass.draw({ vertexCount, ...(firstVertex > 0 ? { firstVertex } : {}) });
    pass.end();
  }

  let quadUploadScratch: UploadTextureEntry | null = null;

  function drawQuad(
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    srcView: BackendTextureView | null,
    quadRect: PictureRect,
    worldMatrix: Mat4,
    opacity: number,
    clipRect: PictureRect | null,
    clipRadius = 0,
    blendMode: BlitBlendMode = "over",
    uvRect: readonly [number, number, number, number] | null = null,
    uvRot = 0,
    externalSource: VideoFrame | null = null,
  ): void {
    let resolvedView = srcView as WebGl2TextureViewHandle | null;
    if (externalSource !== null) {
      const vw = externalSource.displayWidth || externalSource.codedWidth || 0;
      const vh = externalSource.displayHeight || externalSource.codedHeight || 0;
      if (vw <= 0 || vh <= 0) return;
      if (!quadUploadScratch || quadUploadScratch.width !== vw || quadUploadScratch.height !== vh) {
        if (quadUploadScratch) destroyResource(quadUploadScratch.tex);
        quadUploadScratch = createUploadTexture(vw, vh);
      }
      uploadTexture(quadUploadScratch, externalSource, { opaque: isOpaqueVideoSource(externalSource) });
      resolvedView = quadUploadScratch.view as WebGl2TextureViewHandle;
    }
    if (!resolvedView) return;

    const ortho = mat4Ortho(targetRegion.x, targetRegion.y, targetRegion.width, targetRegion.height);
    const mvp = mat4Multiply(ortho, worldMatrix);
    for (let i = 0; i < 16; i++) blitU[i] = mvp[i]!;
    blitU[16] = quadRect.x;
    blitU[17] = quadRect.y;
    blitU[18] = quadRect.width;
    blitU[19] = quadRect.height;
    if (uvRect) {
      blitU[20] = uvRect[0];
      blitU[21] = uvRect[1];
      blitU[22] = uvRect[2];
      blitU[23] = uvRect[3];
    } else {
      blitU[20] = 0;
      blitU[21] = 0;
      blitU[22] = 1;
      blitU[23] = 1;
    }
    if (clipRect) {
      blitU[24] = clipRect.x;
      blitU[25] = clipRect.y;
      blitU[26] = clipRect.x + clipRect.width;
      blitU[27] = clipRect.y + clipRect.height;
    } else {
      blitU[24] = 0;
      blitU[25] = 0;
      blitU[26] = 0;
      blitU[27] = 0;
    }
    blitU[28] = opacity;
    blitU[29] = uvRot || 0;
    blitU[30] = clipRect ? 1 : 0;
    blitU[31] = 0;
    const isAxisAlignedOrFlip = Math.abs(worldMatrix[1]!) < 1e-6 && Math.abs(worldMatrix[2]!) < 1e-6 && Math.abs(worldMatrix[3]!) < 1e-6
      && Math.abs(worldMatrix[4]!) < 1e-6 && Math.abs(worldMatrix[6]!) < 1e-6 && Math.abs(worldMatrix[7]!) < 1e-6
      && Math.abs(worldMatrix[15]! - 1) < 1e-6;
    let padX = 0;
    let padY = 0;
    let edgeAa = 0;
    if (blendMode !== "none" && !isAxisAlignedOrFlip && quadRect.width > 0 && quadRect.height > 0) {
      const qx0 = quadRect.x, qy0 = quadRect.y;
      const qx1 = qx0 + quadRect.width, qy1 = qy0 + quadRect.height;
      const halfW = targetW * 0.5;
      const halfH = targetH * 0.5;
      let minScaleX = Infinity;
      let minScaleY = Infinity;
      let minW = Infinity;
      const corners: readonly (readonly [number, number])[] = [
        [qx0, qy0],
        [qx1, qy0],
        [qx1, qy1],
        [qx0, qy1],
      ];
      for (let i = 0; i < 4; i++) {
        const lx = corners[i]![0], ly = corners[i]![1];
        const cx = mvp[0]! * lx + mvp[4]! * ly + mvp[12]!;
        const cy = mvp[1]! * lx + mvp[5]! * ly + mvp[13]!;
        const cw = mvp[3]! * lx + mvp[7]! * ly + mvp[15]!;
        if (cw < minW) minW = cw;
        if (!(cw > 1e-3)) continue;
        const invW2 = 1 / (cw * cw);
        const dxdx = (mvp[0]! * cw - cx * mvp[3]!) * invW2 * halfW;
        const dydx = (mvp[1]! * cw - cy * mvp[3]!) * invW2 * halfH;
        const dxdy = (mvp[4]! * cw - cx * mvp[7]!) * invW2 * halfW;
        const dydy = (mvp[5]! * cw - cy * mvp[7]!) * invW2 * halfH;
        const sx = Math.hypot(dxdx, dydx);
        const sy = Math.hypot(dxdy, dydy);
        if (sx > 1e-5 && sx < minScaleX) minScaleX = sx;
        if (sy > 1e-5 && sy < minScaleY) minScaleY = sy;
      }
      if (minW > 0.05 && Number.isFinite(minScaleX) && Number.isFinite(minScaleY)) {
        const rawPadX = Math.min(quadRect.width * 0.1, 1.5 / minScaleX);
        const rawPadY = Math.min(quadRect.height * 0.1, 1.5 / minScaleY);
        const maxDw = Math.abs(mvp[3]!) * rawPadX + Math.abs(mvp[7]!) * rawPadY;
        if (minW - maxDw > 0.02) {
          padX = rawPadX;
          padY = rawPadY;
          edgeAa = 1;
        }
      }
    }
    blitU[32] = clipRect && clipRadius > 0 ? clipRadius : 0;
    blitU[33] = padX;
    blitU[34] = padY;
    blitU[35] = edgeAa;

    flushPendingClear(resolvedView);
    const targetHandle = (target.view as WebGl2TextureViewHandle).texHandle;
    const pendingClear = consumePendingClear(targetHandle);
    const ubo0 = writeUbo(0, new Uint8Array(blitU.buffer, blitU.byteOffset, blitU.byteLength));
    const texMap = new Map<number, WEBGLTexture>([[2, resolvedView.texHandle.lumaTex]]);
    bindCompiledAndDraw(
      getBlitPipeline(blendMode),
      targetHandle,
      targetW,
      targetH,
      pendingClear ?? false,
      ubo0,
      null,
      texMap,
      6,
    );
  }

  function firstTextureBindingForLayout(layout: BuiltinBindLayoutKind): number {
    if (layout === "pack" || layout === "blend" || layout === "mipDownsample") return 1;
    return 2; // binding 0 = uniform, binding 1 = sampler, binding 2+ = textures
  }

  function runFullPass(
    name: FullPipelineName,
    target: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: BackendTextureFormat },
    uniformBytes: Uint8Array | Float32Array,
    textures: readonly BackendTextureView[],
  ): void {
    const resolvedName = name === "videoNormExt" ? "videoNorm2d" : name;
    const spec = BUILTIN_FULL_PIPELINE_BY_NAME[resolvedName];
    const compiled = getFullPipeline(resolvedName);
    const rawBytes = uniformBytes instanceof Float32Array
      ? new Uint8Array(uniformBytes.buffer, uniformBytes.byteOffset, uniformBytes.byteLength)
      : uniformBytes;
    const ubo0 = writeUbo(0, rawBytes);
    const startBinding = firstTextureBindingForLayout(spec.layout);
    const texMap = new Map<number, WEBGLTexture>();
    for (let i = 0; i < textures.length; i++) {
      const tv = textures[i] as WebGl2TextureViewHandle;
      flushPendingClear(tv);
      texMap.set(startBinding + i, tv.texHandle.lumaTex);
    }
    const targetHandle = (target.view as WebGl2TextureViewHandle).texHandle;
    pendingClears.delete(targetHandle);
    bindCompiledAndDraw(compiled, targetHandle, target.width, target.height, [0, 0, 0, 0], ubo0, null, texMap, 3);
  }

  function compileCustomShader(prep: CustomShaderPrep): BackendCustomPipeline {
    const compiled = compileGlPipeline(
      `${prep.label}:${prep.format}`,
      prep.code,
      "vs_full",
      "main",
      lumaBlendParameters("none"),
    );
    const entry: WebGl2CustomPipelineInternal = {
      compiled,
      sortedNames: prep.sortedNames,
      layout: prep.layout,
      scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null,
    };
    return entry;
  }

  async function compileCustomShaderAsync(prep: CustomShaderPrep): Promise<BackendCustomPipeline> {
    return compileCustomShader(prep);
  }

  function runCustomPass(
    pipelineHandle: BackendCustomPipeline,
    target: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format: OffscreenSurfaceFormat },
    builtinsF32: Float32Array,
    textures: readonly BackendTextureView[],
    paramsBytes: Uint8Array | null,
  ): void {
    const entry = pipelineHandle as WebGl2CustomPipelineInternal;
    const ubo0 = writeUbo(0, new Uint8Array(builtinsF32.buffer, builtinsF32.byteOffset, builtinsF32.byteLength));
    const ubo1 = entry.layout && paramsBytes ? writeUbo(1, paramsBytes) : null;
    const texMap = new Map<number, WEBGLTexture>();
    for (let i = 0; i < textures.length; i++) {
      const tv = textures[i] as WebGl2TextureViewHandle;
      flushPendingClear(tv);
      texMap.set(2 + i, tv.texHandle.lumaTex);
    }
    const targetHandle = (target.view as WebGl2TextureViewHandle).texHandle;
    pendingClears.delete(targetHandle);
    bindCompiledAndDraw(entry.compiled, targetHandle, target.width, target.height, [0, 0, 0, 0], ubo0, ubo1, texMap, 3);
  }

  function ensurePoly3dVertexArray(vertexFloats: Float32Array): VertexArray {
    const bytes = new Uint8Array(vertexFloats.buffer, vertexFloats.byteOffset, vertexFloats.byteLength);
    const needed = Math.max(20, bytes.byteLength);
    if (!poly3dVbo || poly3dVboSize < needed) {
      if (poly3dVao) { try { poly3dVao.destroy(); } catch {} poly3dVao = null; }
      if (poly3dVbo) { try { poly3dVbo.destroy(); } catch {} }
      poly3dVboSize = Math.ceil(needed / 4096) * 4096;
      poly3dVbo = device.createBuffer({ usage: LumaBuffer.VERTEX | LumaBuffer.COPY_DST, byteLength: poly3dVboSize });
    }
    poly3dVbo.write(bytes);
    if (!poly3dVao) {
      const pipe = getPoly3dPipeline("over").pipeline;
      const vao = device.createVertexArray({
        shaderLayout: pipe.shaderLayout,
        bufferLayout: pipe.bufferLayout,
      });
      // Bind every shader attribute location backed by the interleaved `poly3dVerts` buffer (pos @ loc 0, uv @ loc 1).
      vao.setBuffer(0, poly3dVbo);
      vao.setBuffer(1, poly3dVbo);
      poly3dVao = vao;
    }
    return poly3dVao;
  }

  function drawPoly3dBatch(
    outSurf: CompositorSurface,
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    items: readonly Poly3dDrawItem[],
  ): void {
    const vao = ensurePoly3dVertexArray(vertexFloats);
    poly3dU.set(vpMatrix, 0);
    for (let i = 0; i < items.length; i++) {
      flushPendingClear(items[i]!.surfView);
    }
    const outHandle = (outSurf.view as WebGl2TextureViewHandle).texHandle;
    const normalPipe = getPoly3dPipeline("over");
    const replacePipe = getPoly3dPipeline("none");

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const srcHandle = (item.surfView as WebGl2TextureViewHandle).texHandle;
      if (item.blendModeIndex === 0) {
        poly3dU[16] = item.opacity;
        poly3dU[17] = item.edgeAa ? 1 : 0;
        poly3dU[18] = 0;
        poly3dU[19] = 0;
        const ubo0 = writeUbo(0, new Uint8Array(poly3dU.buffer, poly3dU.byteOffset, poly3dU.byteLength));
        const pendingClear = consumePendingClear(outHandle);
        bindCompiledAndDraw(
          normalPipe,
          outHandle,
          width,
          height,
          pendingClear ?? false,
          ubo0,
          null,
          new Map([[2, srcHandle.lumaTex]]),
          item.vertCount,
          item.firstVert,
          vao,
        );
      } else {
        flushPendingClear(outSurf.view);
        const layerSurf = acquireSurface(width, height, outSurf.region, format);
        const backdropSurf = acquireSurface(width, height, outSurf.region, format);
        try {
          poly3dU[16] = 1;
          poly3dU[17] = item.edgeAa ? 1 : 0;
          poly3dU[18] = 0;
          poly3dU[19] = 0;
          const ubo0 = writeUbo(0, new Uint8Array(poly3dU.buffer, poly3dU.byteOffset, poly3dU.byteLength));
          const layerHandle = (layerSurf.view as WebGl2TextureViewHandle).texHandle;
          bindCompiledAndDraw(
            replacePipe,
            layerHandle,
            width,
            height,
            [0, 0, 0, 0],
            ubo0,
            null,
            new Map([[2, srcHandle.lumaTex]]),
            item.vertCount,
            item.firstVert,
            vao,
          );
          copySurfaceToSurface(outSurf.tex!, backdropSurf.tex!, width, height);
          blendU[0] = item.blendModeIndex;
          blendU[1] = item.opacity;
          blendU[2] = format === FLOAT16_FORMAT ? 1 : 0;
          blendU[3] = 0;
          runFullPass("blend", { view: outSurf.view!, width, height, format }, blendU, [backdropSurf.view!, layerSurf.view!]);
        } finally {
          releaseSurface(layerSurf);
          releaseSurface(backdropSurf);
        }
      }
    }
  }

  function runPackPass(
    dstView: BackendTextureView,
    dstFormat: BackendTextureFormat,
    dstW: number,
    dstH: number,
    srcView: BackendTextureView,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
  ): void {
    packU[0] = bgRgba[0];
    packU[1] = bgRgba[1];
    packU[2] = bgRgba[2];
    packU[3] = bgRgba[3];
    packU[4] = alphaMode;
    packU[5] = encodeSrgb ? 1 : 0;
    packU[6] = 0;
    packU[7] = 0;
    runFullPass("rgbaPack", { view: dstView, width: dstW, height: dstH, format: dstFormat || OFFSCREEN_FORMAT }, packU, [srcView]);
  }

  function runColorSpaceConvertPass(
    srcSurf: CompositorSurface,
    direction: "srgb-to-linear" | "linear-to-srgb",
    targetFormat?: OffscreenSurfaceFormat,
  ): CompositorSurface {
    const outFmt: OffscreenSurfaceFormat = targetFormat || (direction === "srgb-to-linear" ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
    const out = acquireSurface(srcSurf.width, srcSurf.height, srcSurf.region, outFmt);
    csConvertU[0] = direction === "linear-to-srgb" ? 1 : 0;
    csConvertU[1] = 0;
    csConvertU[2] = 0;
    csConvertU[3] = 0;
    runFullPass("colorSpaceConvert", { view: out.view!, width: out.width, height: out.height, format: outFmt }, csConvertU, [surfView(srcSurf)!]);
    return out;
  }

  function runVideoNormPass(
    outSurf: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    srcView: BackendTextureView,
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear = false,
    packedAlphaMode: 0 | 1 | 2 = 0,
    halfPixelV = 0,
  ): void {
    if (colorRemap) {
      const m = colorRemap.matrix;
      videoNormU[0] = m[0]!; videoNormU[1] = m[1]!; videoNormU[2] = m[2]!; videoNormU[3] = 0;
      videoNormU[4] = m[3]!; videoNormU[5] = m[4]!; videoNormU[6] = m[5]!; videoNormU[7] = 0;
      videoNormU[8] = m[6]!; videoNormU[9] = m[7]!; videoNormU[10] = m[8]!; videoNormU[11] = 0;
      videoNormU[12] = colorRemap.offset[0]!; videoNormU[13] = colorRemap.offset[1]!; videoNormU[14] = colorRemap.offset[2]!; videoNormU[15] = 1;
    } else {
      videoNormU[0] = 1; videoNormU[1] = 0; videoNormU[2] = 0; videoNormU[3] = 0;
      videoNormU[4] = 0; videoNormU[5] = 1; videoNormU[6] = 0; videoNormU[7] = 0;
      videoNormU[8] = 0; videoNormU[9] = 0; videoNormU[10] = 1; videoNormU[11] = 0;
      videoNormU[12] = 0; videoNormU[13] = 0; videoNormU[14] = 0; videoNormU[15] = 0;
    }
    if (cst) {
      const m = cst.gamutMatrix;
      videoNormU[16] = m[0]!; videoNormU[17] = m[1]!; videoNormU[18] = m[2]!; videoNormU[19] = 0;
      videoNormU[20] = m[3]!; videoNormU[21] = m[4]!; videoNormU[22] = m[5]!; videoNormU[23] = 0;
      videoNormU[24] = m[6]!; videoNormU[25] = m[7]!; videoNormU[26] = m[8]!; videoNormU[27] = 0;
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
    videoNormU[33] = outputLinear ? 1 : 0;
    videoNormU[34] = packedAlphaMode;
    videoNormU[35] = halfPixelV;
    runFullPass("videoNorm2d", outSurf, videoNormU, [srcView]);
  }

  function runExternalVideoNormPass(
    outSurf: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    source: VideoFrame,
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    _undoBt709Apple: boolean,
    outputLinear = false,
    packedAlphaMode: 0 | 1 | 2 = 0,
    halfPixelV = 0,
  ): void {
    const vw = source.displayWidth || source.codedWidth || 0;
    const vh = source.displayHeight || source.codedHeight || 0;
    if (vw <= 0 || vh <= 0) return;
    if (!quadUploadScratch || quadUploadScratch.width !== vw || quadUploadScratch.height !== vh) {
      if (quadUploadScratch) destroyResource(quadUploadScratch.tex);
      quadUploadScratch = createUploadTexture(vw, vh);
    }
    uploadTexture(quadUploadScratch, source, { opaque: isOpaqueVideoSource(source) });
    runVideoNormPass(outSurf, quadUploadScratch.view, rotDeg, colorRemap, cst, forceOpaque, false, outputLinear, packedAlphaMode, halfPixelV);
  }

  function runGaussianBlurPass(
    outSurf: CompositorSurface,
    srcView: BackendTextureView,
    dirX: number,
    dirY: number,
    regionW: number,
    regionH: number,
    radius: number,
    density: number,
    opacity: number,
    mode: number,
  ): void {
    blurU[0] = dirX;
    blurU[1] = dirY;
    blurU[2] = regionW;
    blurU[3] = regionH;
    blurU[4] = radius;
    blurU[5] = density;
    blurU[6] = opacity;
    blurU[7] = mode;
    runFullPass("gaussianBlur", { view: outSurf.view!, width: outSurf.width, height: outSurf.height, format: outSurf.format || OFFSCREEN_FORMAT }, blurU, [srcView]);
  }

  // Canvas-input bridges (`surfaceToInputCanvas`)
  const canvasInputCanvases = new Map<string, CanvasInputEntry>();
  function pruneInputCanvases(ownerNodeId: string): void {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (entry.ownerNodeId === ownerNodeId) canvasInputCanvases.delete(k);
    }
  }
  function pruneInputCanvasesNotIn(liveNodeIds: ReadonlySet<string>): void {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (!liveNodeIds.has(entry.ownerNodeId)) canvasInputCanvases.delete(k);
    }
  }
  function clearInputCanvases(): void {
    canvasInputCanvases.clear();
  }

  async function renderSurfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
    _signal: AbortSignal | undefined,
  ): Promise<OffscreenCanvas> {
    assertAlive("surfaceToInputCanvas-enter");
    stats.canvasInputCpuReadbacks += 1;
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);
    let owned: CompositorSurface | null = null;
    const srcSurf = surface.externalSource ? (owned = materializeExternal(surface)) : surface;
    const unpacked = acquireSurface(width, height, srcSurf.region, OFFSCREEN_FORMAT);
    let entry = canvasInputCanvases.get(key);
    if (!entry) {
      const c = new OffscreenCanvas(width, height);
      entry = { ownerNodeId, canvas: c, ctx: c.getContext("2d", { willReadFrequently: true })!, imageData: null, width: 0, height: 0 };
      canvasInputCanvases.set(key, entry);
    }
    entry.ownerNodeId = ownerNodeId;
    try {
      runPackPass(unpacked.view!, OFFSCREEN_FORMAT, width, height, surfView(srcSurf)!, [0, 0, 0, 0], 1, encodeSrgb);
      flushAllPendingClears();
      if (entry.width !== width || entry.height !== height || !entry.imageData) {
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.width = width;
        entry.height = height;
        entry.imageData = entry.ctx.createImageData(width, height);
      }
      const fb = getFramebuffer(unpacked.tex as WebGl2TextureHandle);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb.handle);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, entry.imageData.data);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      entry.ctx.putImageData(entry.imageData, 0, 0);
      return entry.canvas;
    } finally {
      releaseSurface(unpacked);
      if (owned) releaseSurface(owned);
    }
  }

  // Headless Linux SwiftShader 2D readback OffscreenCanvas presentation (exact parity with WebGPU)
  let readbackCanvas: OffscreenCanvas | null = null;
  let readbackCtx: OffscreenCanvasRenderingContext2D | null = null;
  let readbackImageData: ImageData | null = null;

  function ensureReadbackCanvas(w: number, h: number): OffscreenCanvas {
    if (!readbackCanvas) {
      readbackCanvas = new OffscreenCanvas(w, h);
      readbackCtx = readbackCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (readbackCanvas.width !== w || readbackCanvas.height !== h) {
      readbackCanvas.width = w;
      readbackCanvas.height = h;
      readbackImageData = null;
    }
    if (!readbackImageData) {
      readbackImageData = readbackCtx!.createImageData(w, h);
    }
    return readbackCanvas;
  }

  let externalUploadTex: UploadTextureEntry | null = null;
  function presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity = 1): boolean {
    assertAlive("presentExternalSource-enter");
    if (!source) return false;
    const s = source as {
      readonly displayWidth?: number;
      readonly codedWidth?: number;
      readonly videoWidth?: number;
      readonly naturalWidth?: number;
      readonly width?: number;
      readonly displayHeight?: number;
      readonly codedHeight?: number;
      readonly videoHeight?: number;
      readonly naturalHeight?: number;
      readonly height?: number;
    };
    const srcW = s.displayWidth || s.codedWidth || s.videoWidth || s.naturalWidth || s.width || 0;
    const srcH = s.displayHeight || s.codedHeight || s.videoHeight || s.naturalHeight || s.height || 0;
    if (srcW <= 0 || srcH <= 0) return false;
    const state = host.getState();
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
    const requestedDensity = (typeof outputDensity === "number" && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    if (brokenCanvasSwapchain) {
      ensureReadbackCanvas(pixelW, pixelH);
      readbackCtx!.globalCompositeOperation = "copy";
      readbackCtx!.drawImage(source as CanvasImageSource, 0, 0, pixelW, pixelH);
      return true;
    }
    const screenTarget = acquireScreenTarget(pixelW, pixelH);
    const canvasRegion: PictureRect = { x: 0, y: 0, width: canvasW, height: canvasH };
    clearTarget(screenTarget, [0, 0, 0, 0]);
    if (!externalUploadTex || externalUploadTex.width !== srcW || externalUploadTex.height !== srcH) {
      if (externalUploadTex) destroyResource(externalUploadTex.tex);
      externalUploadTex = createUploadTexture(srcW, srcH);
    }
    uploadTexture(externalUploadTex, source as VideoSourceLike, { opaque: isOpaqueVideoSource(source) });
    drawQuad(screenTarget, canvasRegion, pixelW, pixelH, externalUploadTex.view, canvasRegion, mat4Identity(), 1, null, 0, "none");
    flushEncoder();
    assertAlive("presentExternalSource-commit");
    return true;
  }

  async function presentTextureViaReadback(
    tex: BackendTexture,
    w: number,
    h: number,
    unpremultiply: boolean,
  ): Promise<void> {
    assertAlive("presentTextureViaReadback");
    flushAllPendingClears();
    ensureReadbackCanvas(w, h);
    const out = readbackImageData!.data;
    const fb = getFramebuffer(tex as WebGl2TextureHandle);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb.handle);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    if (unpremultiply) {
      for (let i = 0; i < out.length; i += 4) {
        const a = out[i + 3]!;
        if (a === 0) {
          out[i] = 0;
          out[i + 1] = 0;
          out[i + 2] = 0;
        } else if (a < 255) {
          const inv = 255 / a;
          out[i] = Math.min(255, Math.round(out[i]! * inv));
          out[i + 1] = Math.min(255, Math.round(out[i + 1]! * inv));
          out[i + 2] = Math.min(255, Math.round(out[i + 2]! * inv));
        }
      }
    }
    readbackCtx!.putImageData(readbackImageData!, 0, 0);
  }

  function getOutputCanvas(): OffscreenCanvas {
    return brokenCanvasSwapchain && readbackCanvas ? readbackCanvas : canvas;
  }

  function isCpuReadbackOutput(): boolean {
    return brokenCanvasSwapchain;
  }

  async function waitSubmittedWorkDone(): Promise<void> {
    flushEncoder();
    gl.finish();
  }

  function resetRenderStats(): void {
    stats.leafRasterizations = 0;
    stats.float16Surfaces = 0;
    stats.canvasInputCpuReadbacks = 0;
    stats.temporalShutterFastDraws = 0;
    stats.temporalShutterBypassed = 0;
    stats.temporalInvariantHits = 0;
    stats.space3dFastDraws = 0;
    stats.space3dBspDraws = 0;
    stats.fusedColorTransferPasses = 0;
    stats.fusedClearPasses = 0;
    stats.directSurfaceHandoffs = 0;
    stats.builtinEvaluatorCalls = 0;
  }

  function getRenderStats(): CompositorRenderStats {
    return { ...stats };
  }

  // Pre-warm hot built-in pipelines (non-blocking sync compile on WebGL 2)
  getBlitPipeline("over");
  getBlitPipeline("none");
  getFullPipeline("videoNorm2d");
  getFullPipeline("rgbaPack");

  const backend: CompositorBackend = {
    backendKind: "webgl2",
    canvas,
    presentationFormat: OFFSCREEN_FORMAT,
    brokenCanvasSwapchain,
    brokenCopyExternalImage: false,
    supportsExternalVideoTexture: false,
    maxTexSize,
    maxCubeSize,
    currentFrameProvisional: false,
    emptyLutView,
    empty2dView,
    resolveCorrection,
    blendU,
    matteU,
    borderU,
    shadowCompU,
    dissolveU,
    rgbTransferBuf,
    rgbTransferF32,
    rgbTransferI32,
    rgbTransferU32,
    detailBlurU,
    detailBuf,
    detailF32,
    detailU32,
    customBuiltinsU,
    poly3dU,
    stats,
    isAlive,
    assertAlive,
    destroyResource,
    flushEncoder,
    discardPendingEncoder,
    beginFrame,
    endFrame,
    getFrameSerial: () => frameSerial,
    textureLedger,
    acquireScreenTarget,
    acquireSurface,
    releaseSurface,
    clearSurfacePool,
    createUploadTexture,
    createPersistentRenderTexture,
    createDataTexture2d,
    createLut3dTexture,
    generateMipmaps,
    uploadTexture,
    clearTarget,
    flushPendingClear,
    flushAllPendingClears,
    copySurfaceToSurface,
    drawQuad,
    runFullPass,
    compileCustomShader,
    compileCustomShaderAsync,
    runCustomPass,
    drawPoly3dBatch,
    runPackPass,
    runColorSpaceConvertPass,
    runVideoNormPass,
    runExternalVideoNormPass,
    runGaussianBlurPass,
    renderSurfaceToInputCanvas,
    pruneInputCanvases,
    pruneInputCanvasesNotIn,
    clearInputCanvases,
    ensurePackSurface,
    startReadbackSlot,
    readPackedSlot,
    discardPackedSlot,
    presentExternalSource,
    presentTextureViaReadback,
    getOutputCanvas,
    isCpuReadbackOutput,
    waitSubmittedWorkDone,
    getGpuInfo(): GpuInfo {
      return {
        backend: "webgl2",
        backendReason,
        vendor,
        renderer,
        hardwareAccelerated: !isFallback,
        brokenCanvasSwapchain,
        brokenCopyExternalImage: false,
      };
    },
    resetRenderStats,
    getRenderStats,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener("webglcontextlost", onContextLost);
      pendingClears.clear();
      clearInputCanvases();
      if (externalUploadTex) { destroyResource(externalUploadTex.tex); externalUploadTex = null; }
      if (quadUploadScratch) { destroyResource(quadUploadScratch.tex); quadUploadScratch = null; }
      readbackImageData = null;
      readbackCtx = null;
      readbackCanvas = null;
      if (screenBackbuffer) { screenBackbuffer.destroy(); screenBackbuffer = null; screenBackbufferView = null; }
      for (const s of surfaceLru) { destroyResource(surfTex(s)); }
      if (packSurf) { destroyResource(packSurf.tex); packSurf = null; }
      for (let i = 0; i < 2; i++) {
        discardPackedSlot(i as 0 | 1);
        const slot = readbackSlots[i as 0 | 1]!;
        if (slot.pbo) { try { gl.deleteBuffer(slot.pbo); } catch {} slot.pbo = null; }
        slot.byteLength = 0;
      }
      if (poly3dVao) { try { poly3dVao.destroy(); } catch {} poly3dVao = null; }
      if (poly3dVbo) { try { poly3dVbo.destroy(); } catch {} poly3dVbo = null; }
      try { uboGroup0.destroy(); } catch {}
      try { uboGroup1.destroy(); } catch {}
      emptyLutTex.destroy();
      empty2dTex.destroy();
      resolveCorrection.dispose();
      for (const p of fullPipeCache.values()) { try { p.pipeline.destroy(); } catch {} }
      for (const p of blitPipeCache.values()) { try { p.pipeline.destroy(); } catch {} }
      for (const p of poly3dPipeCache.values()) { try { p.pipeline.destroy(); } catch {} }
      fullPipeCache.clear();
      blitPipeCache.clear();
      poly3dPipeCache.clear();
      surfaceLru.length = 0;
      surfaceBuckets.clear();
      ledgerController.clear();
      try { device.destroy(); } catch {}
    },
  };

  return backend;
}
