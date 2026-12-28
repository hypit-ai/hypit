import {
  detectWorkerPlatform,
  isConstrainedGpuDevice,
  isSoftwareGpuText,
  type BackendCapabilities,
} from "../../../../backend-policy.js";
import {
  BUILTIN_BLIT_2D_PIPELINE,
  BUILTIN_FULL_PIPELINE_BY_NAME,
  BUILTIN_POLY_3D_DEPTH_PIPELINE,
  BUILTIN_POLY_3D_PIPELINE,
  type BuiltinFullPipelineName,
} from "../../../../builtin-pipeline-specs.js";
import type { PictureSamplerSpec } from "../../../../gpu-compositor.js";
import {
  createFatalGpuRenderError,
  createUnsupportedGpuCapabilityError,
} from "../../../../wgsl-params.js";
import type {
  BlitBlendMode,
  CompileCustomShaderDesc,
  CompiledCustomShaderHandle,
  CreateGpuTextureDesc,
  GpuDriver,
  GpuRenderTarget,
  GpuTextureHandle,
  Poly3dDrawBatchItem,
} from "../../gpu-driver.js";
import {
  estimateTextureBytes,
  type GpuLedgerController,
  type GpuTextureFormat,
  type TextureLedgerHandle,
} from "../../gpu-ledger.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  createDeviceLostError,
  type CompositorHostDeps,
  type DecodedImage16,
  type GpuInfo,
  type PlanarYuvFrame,
  type VideoSourceLike,
} from "../../types.js";
import { createWebGl2OpticalFlowDriver } from "./optical-flow.js";
import { createWebGl2ReadbackController } from "./readback.js";
import {
  asWebGl2Tex,
  type WebGl2CustomShaderHandle,
  type WebGl2FormatSpec,
  type WebGl2ProgramHandle,
  type WebGl2ProgramTexBinding,
  type WebGl2ProgramUboBinding,
  type WebGl2TextureHandle,
} from "./types.js";
import {
  ensureNagaTranslatorReady,
  formatNagaWgslError,
  translateWgslToGlsl300,
} from "./wgsl-to-glsl.js";

/**
 * Layer 4 isolated native WebGL 2 thin `GpuDriver` implementation.
 *
 * Uses raw `WebGL2RenderingContext` + `naga-wasm` (lazy-loaded external chunk, zero `@luma.gl/core`,
 * zero `webgpu-types.ts`, zero GPU vendor/model/driver routing conditionals).
 *
 * Coordinate invariant: every Naga-translated vertex shader uses `adjustCoordinateSpace: true`,
 * keeping all offscreen FBOs strictly top-down (`row 0 = top`, matching WebGPU). Final screen
 * presentation renders into an internal top-down `screenBackbuffer` FBO and performs one Y-flipped
 * `gl.blitFramebuffer` to the WebGL default framebuffer on `flush()`.
 */

export type CreateWebGl2DriverInput = {
  readonly canvas: OffscreenCanvas;
  readonly onDeviceLost: ((reason: string) => void) | null;
  readonly host: CompositorHostDeps;
  readonly ledger: GpuLedgerController;
  readonly backendReason: string;
};

const PREMUL_VS_GLSL = `#version 300 es
precision highp float;
void main() {
  vec2 c = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(c * 2.0 - 1.0, 0.0, 1.0);
}`;

const PREMUL_FS_GLSL = `#version 300 es
precision highp float;
uniform sampler2D u_src;
layout(location = 0) out vec4 o_color;
void main() {
  vec4 c = texelFetch(u_src, ivec2(gl_FragCoord.xy), 0);
  o_color = vec4(c.rgb * c.a, c.a);
}`;

function getVideoFrameDims(source: VideoSourceLike): { readonly w: number; readonly h: number } {
  const s = source as {
    readonly visibleRect?: { readonly width: number; readonly height: number };
    readonly codedWidth?: number;
    readonly codedHeight?: number;
    readonly displayWidth?: number;
    readonly displayHeight?: number;
    readonly width?: number;
    readonly height?: number;
  };
  return {
    w: s.visibleRect?.width || s.codedWidth || s.displayWidth || s.width || 0,
    h: s.visibleRect?.height || s.codedHeight || s.displayHeight || s.height || 0,
  };
}

export async function createWebGl2Driver(input: CreateWebGl2DriverInput): Promise<GpuDriver> {
  const { canvas, onDeviceLost, host, ledger, backendReason } = input;
  const { textureLedger } = ledger;

  await ensureNagaTranslatorReady();

  const forceOffscreen = Boolean(
    (globalThis as unknown as { readonly __hypitForceWebGpuOffscreenReadback?: boolean }).__hypitForceWebGpuOffscreenReadback === true,
  );
  const glCanvas = forceOffscreen ? new OffscreenCanvas(1, 1) : canvas;
  const gl = glCanvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
  }) as WebGL2RenderingContext | null;
  if (!gl) {
    throw new Error("WebGL 2 is unavailable in this browser context.");
  }

  // Probe extensions and runtime capabilities honestly
  const extColorBufFloat = gl.getExtension("EXT_color_buffer_float");
  const extColorBufHalfFloat = gl.getExtension("EXT_color_buffer_half_float");
  const extFloatBlend = gl.getExtension("EXT_float_blend");
  gl.getExtension("OES_texture_float_linear");
  const extAniso = (
    gl.getExtension("EXT_texture_filter_anisotropic")
    || gl.getExtension("WEBKIT_EXT_texture_filter_anisotropic")
    || gl.getExtension("MOZ_EXT_texture_filter_anisotropic")
  ) as { readonly TEXTURE_MAX_ANISOTROPY_EXT: number; readonly MAX_TEXTURE_MAX_ANISOTROPY_EXT: number } | null;
  const maxAnisotropy = extAniso
    ? Math.min(8, Number(gl.getParameter(extAniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1)
    : 1;

  const debugInfo = gl.getExtension("WEBGL_debug_renderer_info") as {
    readonly UNMASKED_VENDOR_WEBGL: number;
    readonly UNMASKED_RENDERER_WEBGL: number;
  } | null;
  const vendor = String(
    (debugInfo ? gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)) || "",
  ).trim();
  const renderer = String(
    (debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || "WebGL 2",
  ).trim();
  const desc = `${vendor} ${renderer}`.trim();
  const isFallback = isSoftwareGpuText(desc);
  const platform = detectWorkerPlatform();
  const deviceMemoryGiB = typeof navigator !== "undefined"
    ? (navigator as { readonly deviceMemory?: number }).deviceMemory
    : undefined;
  const constrainedGpu = isConstrainedGpuDevice({
    platform,
    rendererText: desc,
    isFallback,
    ...(deviceMemoryGiB === undefined ? {} : { deviceMemoryGiB }),
  });

  const hasFloatRenderTarget = Boolean(extColorBufFloat || extColorBufHalfFloat);
  const capabilities: BackendCapabilities = Object.freeze({
    compute: false,
    floatRenderTarget: hasFloatRenderTarget,
    floatBlend: hasFloatRenderTarget && (Boolean(extFloatBlend) || Boolean(extColorBufFloat) || Boolean(extColorBufHalfFloat)),
    integerTexture: true,
    readback16Bit: true,
    zeroCopyExternalVideo: false,
  });

  const brokenCanvasSwapchain = forceOffscreen;
  const info: GpuInfo = {
    backend: "webgl2",
    backendReason,
    vendor,
    architecture: "",
    renderer,
    hardwareAccelerated: !isFallback,
    isFallbackAdapter: isFallback,
    constrainedGpu,
    brokenCanvasSwapchain,
    brokenCopyExternalImage: false,
    capabilities,
  };

  let disposed = false;
  let contextLost = false;
  let pendingGpuError: string | null = null;

  const onContextLost = (ev: Event): void => {
    try { ev.preventDefault(); } catch {}
    contextLost = true;
    if (!disposed && typeof onDeviceLost === "function") {
      onDeviceLost("webglcontextlost");
    }
  };
  if (typeof glCanvas.addEventListener === "function") {
    glCanvas.addEventListener("webglcontextlost", onContextLost);
  }

  function isAlive(): boolean {
    return !disposed && !contextLost && !gl!.isContextLost();
  }
  function assertAlive(stage: string): void {
    if (!isAlive()) throw createDeviceLostError(stage);
  }
  function reportError(message: string): void {
    if (pendingGpuError === null) pendingGpuError = message;
  }
  function consumeError(stage: string): void {
    if (pendingGpuError !== null) {
      const message = pendingGpuError;
      pendingGpuError = null;
      throw createFatalGpuRenderError(`WebGL 2 error (${stage}): ${message}`);
    }
  }
  async function runValidatedWork(label: string, fn: () => void): Promise<void> {
    assertAlive(label);
    while (gl!.getError() !== gl!.NO_ERROR) {}
    fn();
    const err = gl!.getError();
    if (err !== gl!.NO_ERROR) {
      throw createFatalGpuRenderError(`WebGL 2 validation error (${label}): GL error 0x${err.toString(16)}`);
    }
    consumeError(label);
  }

  const glMaxTexSize = Math.max(2048, Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096);
  const maxTexSize = Math.min(8192, glMaxTexSize);
  const maxCubeSize = Math.min(256, Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE)) || 64);

  // Baseline GL state
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.STENCIL_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.SCISSOR_TEST);
  gl.disable(gl.DITHER);
  gl.colorMask(true, true, true, true);

  // Format mapping
  function mapTextureFormat(format: GpuTextureFormat): WebGl2FormatSpec {
    switch (format) {
      case "rgba8unorm":
      case "bgra8unorm":
        return { internalFormat: gl!.RGBA8, glFormat: gl!.RGBA, glType: gl!.UNSIGNED_BYTE, isInteger: false, bpp: 4 };
      case "rgba16float":
        return { internalFormat: gl!.RGBA16F, glFormat: gl!.RGBA, glType: gl!.HALF_FLOAT, isInteger: false, bpp: 8 };
      case "r16float":
        return { internalFormat: gl!.R16F, glFormat: gl!.RED, glType: gl!.HALF_FLOAT, isInteger: false, bpp: 2 };
      case "r32float":
        return { internalFormat: gl!.R32F, glFormat: gl!.RED, glType: gl!.FLOAT, isInteger: false, bpp: 4 };
      case "rg32float":
        return { internalFormat: gl!.RG32F, glFormat: gl!.RG, glType: gl!.FLOAT, isInteger: false, bpp: 8 };
      case "rgba32float":
        return { internalFormat: gl!.RGBA32F, glFormat: gl!.RGBA, glType: gl!.FLOAT, isInteger: false, bpp: 16 };
      case "r8unorm":
        return { internalFormat: gl!.R8, glFormat: gl!.RED, glType: gl!.UNSIGNED_BYTE, isInteger: false, bpp: 1 };
      case "rg8unorm":
        return { internalFormat: gl!.RG8, glFormat: gl!.RG, glType: gl!.UNSIGNED_BYTE, isInteger: false, bpp: 2 };
      case "r8uint":
        return { internalFormat: gl!.R8UI, glFormat: gl!.RED_INTEGER, glType: gl!.UNSIGNED_BYTE, isInteger: true, bpp: 1 };
      case "rg8uint":
        return { internalFormat: gl!.RG8UI, glFormat: gl!.RG_INTEGER, glType: gl!.UNSIGNED_BYTE, isInteger: true, bpp: 2 };
      case "r16uint":
        return { internalFormat: gl!.R16UI, glFormat: gl!.RED_INTEGER, glType: gl!.UNSIGNED_SHORT, isInteger: true, bpp: 2 };
      case "rg16uint":
        return { internalFormat: gl!.RG16UI, glFormat: gl!.RG_INTEGER, glType: gl!.UNSIGNED_SHORT, isInteger: true, bpp: 4 };
      case "rgba16uint":
        return { internalFormat: gl!.RGBA16UI, glFormat: gl!.RGBA_INTEGER, glType: gl!.UNSIGNED_SHORT, isInteger: true, bpp: 8 };
      default:
        return { internalFormat: gl!.RGBA8, glFormat: gl!.RGBA, glType: gl!.UNSIGNED_BYTE, isInteger: false, bpp: 4 };
    }
  }

  // Samplers
  function mapWrap(mode: string): number {
    if (mode === "repeat") return gl!.REPEAT;
    if (mode === "mirror-repeat") return gl!.MIRRORED_REPEAT;
    return gl!.CLAMP_TO_EDGE;
  }
  function makeSampler(minFilter: number, magFilter: number, wrapS: number, wrapT: number, aniso = 1): WebGLSampler {
    const s = gl!.createSampler()!;
    gl!.samplerParameteri(s, gl!.TEXTURE_MIN_FILTER, minFilter);
    gl!.samplerParameteri(s, gl!.TEXTURE_MAG_FILTER, magFilter);
    gl!.samplerParameteri(s, gl!.TEXTURE_WRAP_S, wrapS);
    gl!.samplerParameteri(s, gl!.TEXTURE_WRAP_T, wrapT);
    gl!.samplerParameteri(s, gl!.TEXTURE_WRAP_R, gl!.CLAMP_TO_EDGE);
    if (extAniso && aniso > 1) {
      gl!.samplerParameterf(s, extAniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(maxAnisotropy, aniso));
    }
    return s;
  }

  const linearSampler = makeSampler(gl.LINEAR, gl.LINEAR, gl.CLAMP_TO_EDGE, gl.CLAMP_TO_EDGE);
  const mipSampler = makeSampler(gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.CLAMP_TO_EDGE, gl.CLAMP_TO_EDGE, maxAnisotropy);
  const nearestSampler = makeSampler(gl.NEAREST, gl.NEAREST, gl.CLAMP_TO_EDGE, gl.CLAMP_TO_EDGE);
  const customSamplerCache = new Map<string, WebGLSampler>();

  function getSampler(spec: PictureSamplerSpec): WebGLSampler {
    const rawU = spec.addressModeU ?? spec.addressMode ?? "clamp-to-edge";
    const rawV = spec.addressModeV ?? spec.addressMode ?? "clamp-to-edge";
    const addressModeU = rawU === "transparent-border" ? "clamp-to-edge" : rawU;
    const addressModeV = rawV === "transparent-border" ? "clamp-to-edge" : rawV;
    const filter = spec.filter ?? "linear";
    if (addressModeU === "clamp-to-edge" && addressModeV === "clamp-to-edge") {
      if (filter === "linear") return linearSampler;
      if (filter === "mipmap-linear") return mipSampler;
      if (filter === "nearest") return nearestSampler;
    }
    const key = `${addressModeU}|${addressModeV}|${filter}`;
    let sampler = customSamplerCache.get(key);
    if (!sampler) {
      const ws = mapWrap(addressModeU);
      const wt = mapWrap(addressModeV);
      sampler = filter === "nearest"
        ? makeSampler(gl!.NEAREST, gl!.NEAREST, ws, wt)
        : filter === "mipmap-linear"
          ? makeSampler(gl!.LINEAR_MIPMAP_LINEAR, gl!.LINEAR, ws, wt, maxAnisotropy)
          : makeSampler(gl!.LINEAR, gl!.LINEAR, ws, wt);
      customSamplerCache.set(key, sampler);
    }
    return sampler;
  }

  // Texture unit tracking to prevent accidental FBO feedback loops
  const MAX_TRACKED_UNITS = 16;
  const boundTexByUnit: (WebGLTexture | null)[] = new Array<WebGLTexture | null>(MAX_TRACKED_UNITS).fill(null);
  const boundTargetByUnit: number[] = new Array<number>(MAX_TRACKED_UNITS).fill(gl.TEXTURE_2D);

  function bindTextureUnit(unit: number, target: number, rawTex: WebGLTexture, sampler: WebGLSampler): void {
    gl!.activeTexture(gl!.TEXTURE0 + unit);
    if (unit < MAX_TRACKED_UNITS && boundTargetByUnit[unit] !== target && boundTexByUnit[unit] !== null) {
      gl!.bindTexture(boundTargetByUnit[unit]!, null);
    }
    gl!.bindTexture(target, rawTex);
    gl!.bindSampler(unit, sampler);
    if (unit < MAX_TRACKED_UNITS) {
      boundTexByUnit[unit] = rawTex;
      boundTargetByUnit[unit] = target;
    }
  }

  function unbindTextureFromAllUnits(rawTex: WebGLTexture): void {
    for (let u = 0; u < MAX_TRACKED_UNITS; u++) {
      if (boundTexByUnit[u] === rawTex) {
        gl!.activeTexture(gl!.TEXTURE0 + u);
        gl!.bindTexture(boundTargetByUnit[u]!, null);
        boundTexByUnit[u] = null;
      }
    }
  }

  // VAOs, VBO, UBOs
  const emptyVao = gl.createVertexArray()!;
  const poly3dVao = gl.createVertexArray()!;
  const poly3dVbo = gl.createBuffer()!;
  let poly3dVboBytes = 0;
  const poly3dVboLedger: TextureLedgerHandle = textureLedger.register({
    bytes: 0,
    pinned: true,
    evict: () => {},
  });
  gl.bindVertexArray(poly3dVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, poly3dVbo);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
  gl.bindVertexArray(emptyVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);

  const uboSlotBuffers: WebGLBuffer[] = [];
  const uboSlotSizes: number[] = [];
  let uboPadScratch = new Uint8Array(256);

  function uploadUboSlot(slot: number, data: Uint8Array | Float32Array, minByteSize: number): void {
    while (uboSlotBuffers.length <= slot) {
      uboSlotBuffers.push(gl!.createBuffer()!);
      uboSlotSizes.push(0);
    }
    const raw = data instanceof Uint8Array
      ? data
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const needed = Math.max(16, Math.ceil(Math.max(raw.byteLength, minByteSize) / 16) * 16);
    let upload: Uint8Array;
    if (raw.byteLength >= needed) {
      upload = raw;
    } else {
      if (uboPadScratch.byteLength < needed) {
        uboPadScratch = new Uint8Array(needed);
      }
      uboPadScratch.fill(0, raw.byteLength, needed);
      uboPadScratch.set(raw, 0);
      upload = uboPadScratch.subarray(0, needed);
    }
    const buf = uboSlotBuffers[slot]!;
    gl!.bindBuffer(gl!.UNIFORM_BUFFER, buf);
    gl!.bufferData(gl!.UNIFORM_BUFFER, upload, gl!.STREAM_DRAW);
    gl!.bindBufferBase(gl!.UNIFORM_BUFFER, slot, buf);
    uboSlotSizes[slot] = upload.byteLength;
  }

  // Texture & FBO management
  const noopEvict = (): void => {};
  let activeDrawFbo: WebGLFramebuffer | null = null;

  function getTextureFbo(tex: WebGl2TextureHandle): WebGLFramebuffer {
    if (tex.fbo !== null) return tex.fbo;
    const fbo = gl!.createFramebuffer();
    if (!fbo) throw new Error("Failed to create WebGL 2 framebuffer.");
    gl!.bindFramebuffer(gl!.FRAMEBUFFER, fbo);
    gl!.framebufferTexture2D(gl!.FRAMEBUFFER, gl!.COLOR_ATTACHMENT0, gl!.TEXTURE_2D, tex.raw, 0);
    gl!.bindFramebuffer(gl!.FRAMEBUFFER, activeDrawFbo);
    tex.fbo = fbo;
    return fbo;
  }

  function createTexture(descTex: CreateGpuTextureDesc): WebGl2TextureHandle {
    const dimension = descTex.dimension ?? "2d";
    const width = Math.max(1, Math.min(glMaxTexSize, descTex.width | 0));
    const height = Math.max(1, Math.min(glMaxTexSize, descTex.height | 0));
    const depthOrArrayLayers = Math.max(1, (descTex.depthOrArrayLayers ?? 1) | 0);
    const mipLevelCount = dimension === "3d" ? 1 : Math.max(1, (descTex.mipLevelCount ?? 1) | 0);
    const spec = mapTextureFormat(descTex.format);
    const glTarget = dimension === "3d" ? gl!.TEXTURE_3D : gl!.TEXTURE_2D;
    const filterable = !spec.isInteger && descTex.filterable !== false;

    const raw = gl!.createTexture();
    if (!raw) throw new Error("Failed to create WebGL 2 texture.");

    gl!.activeTexture(gl!.TEXTURE0);
    gl!.bindTexture(glTarget, raw);
    boundTexByUnit[0] = raw;
    boundTargetByUnit[0] = glTarget;

    if (dimension === "3d") {
      gl!.texStorage3D(gl!.TEXTURE_3D, 1, spec.internalFormat, width, height, depthOrArrayLayers);
      gl!.texParameteri(gl!.TEXTURE_3D, gl!.TEXTURE_WRAP_R, gl!.CLAMP_TO_EDGE);
    } else {
      gl!.texStorage2D(gl!.TEXTURE_2D, mipLevelCount, spec.internalFormat, width, height);
    }
    gl!.texParameteri(glTarget, gl!.TEXTURE_BASE_LEVEL, 0);
    gl!.texParameteri(glTarget, gl!.TEXTURE_MAX_LEVEL, mipLevelCount - 1);
    gl!.texParameteri(glTarget, gl!.TEXTURE_WRAP_S, gl!.CLAMP_TO_EDGE);
    gl!.texParameteri(glTarget, gl!.TEXTURE_WRAP_T, gl!.CLAMP_TO_EDGE);
    if (filterable) {
      gl!.texParameteri(glTarget, gl!.TEXTURE_MIN_FILTER, mipLevelCount > 1 ? gl!.LINEAR_MIPMAP_LINEAR : gl!.LINEAR);
      gl!.texParameteri(glTarget, gl!.TEXTURE_MAG_FILTER, gl!.LINEAR);
    } else {
      gl!.texParameteri(glTarget, gl!.TEXTURE_MIN_FILTER, gl!.NEAREST);
      gl!.texParameteri(glTarget, gl!.TEXTURE_MAG_FILTER, gl!.NEAREST);
    }

    const bytes = estimateTextureBytes(width, height, descTex.format, mipLevelCount, depthOrArrayLayers);
    const ledgerHandle = textureLedger.register({
      bytes,
      ...(descTex.pinned !== undefined ? { pinned: descTex.pinned } : {}),
      evict: descTex.evict ?? noopEvict,
    });

    const handle: WebGl2TextureHandle = {
      raw,
      glTarget,
      spec,
      filterable,
      fbo: null,
      destroyed: false,
      width,
      height,
      depthOrArrayLayers,
      dimension,
      format: descTex.format,
      mipLevelCount,
      storage: false,
      bytes,
      ledger: ledgerHandle,
      destroy(): void {
        if (handle.destroyed) return;
        handle.destroyed = true;
        ledgerHandle.remove();
        if (!isAlive()) {
          handle.fbo = null;
          return;
        }
        unbindTextureFromAllUnits(raw);
        if (handle.fbo !== null) {
          if (activeDrawFbo === handle.fbo) {
            gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, null);
            activeDrawFbo = null;
          }
          try { gl!.deleteFramebuffer(handle.fbo); } catch {}
          handle.fbo = null;
        }
        try { gl!.deleteTexture(raw); } catch {}
      },
    };
    return handle;
  }

  // Raw GLSL program compiler
  function linkRawProgram(label: string, vsSource: string, fsSource: string): WebGLProgram {
    const vs = gl!.createShader(gl!.VERTEX_SHADER)!;
    gl!.shaderSource(vs, vsSource);
    gl!.compileShader(vs);
    const fs = gl!.createShader(gl!.FRAGMENT_SHADER)!;
    gl!.shaderSource(fs, fsSource);
    gl!.compileShader(fs);
    const prog = gl!.createProgram()!;
    gl!.attachShader(prog, vs);
    gl!.attachShader(prog, fs);
    gl!.linkProgram(prog);
    const ok = gl!.getProgramParameter(prog, gl!.LINK_STATUS);
    if (!ok) {
      const vsLog = gl!.getShaderParameter(vs, gl!.COMPILE_STATUS) ? "" : `VS: ${gl!.getShaderInfoLog(vs) || "compile failed"}`;
      const fsLog = gl!.getShaderParameter(fs, gl!.COMPILE_STATUS) ? "" : `FS: ${gl!.getShaderInfoLog(fs) || "compile failed"}`;
      const linkLog = gl!.getProgramInfoLog(prog) || "";
      gl!.deleteShader(vs);
      gl!.deleteShader(fs);
      gl!.deleteProgram(prog);
      const detail = [vsLog, fsLog, linkLog].filter(Boolean).join("\n");
      throw createFatalGpuRenderError(`WebGL 2 shader '${label}' failed compilation/link:\n${detail}`);
    }
    gl!.deleteShader(vs);
    gl!.deleteShader(fs);
    return prog;
  }

  // Internal ImageBitmap premul program
  const premulProgram = linkRawProgram("premul", PREMUL_VS_GLSL, PREMUL_FS_GLSL);
  gl.useProgram(premulProgram);
  gl.uniform1i(gl.getUniformLocation(premulProgram, "u_src"), 0);
  gl.useProgram(null);

  // WGSL -> GLSL program compiler with Naga reflection binding
  function compileWgslProgram(
    label: string,
    wgslSource: string,
    vsEntry: string,
    fsEntry: string,
    customErrorCtx?: { readonly headerLineCount: number; readonly failurePrefix: string },
  ): WebGl2ProgramHandle {
    let translated;
    try {
      translated = translateWgslToGlsl300(wgslSource, vsEntry, fsEntry);
    } catch (err) {
      if (customErrorCtx) {
        throw createFatalGpuRenderError(
          formatNagaWgslError(err, customErrorCtx.headerLineCount, customErrorCtx.failurePrefix),
          { cause: err },
        );
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw createFatalGpuRenderError(`WebGL 2 WGSL->GLSL translation failed for '${label}': ${msg}`, { cause: err });
    }

    const program = linkRawProgram(label, translated.vertexCode, translated.fragmentCode);

    // Assign UBO binding slots by unique (group, binding)
    const uboSlotByKey = new Map<string, { group: number; binding: number; uboSlot: number; minByteSize: number }>();
    let nextExtraUboSlot = 2;
    const assignUboSlot = (group: number, binding: number): number => {
      if (group === 0 && binding === 0) return 0;
      if (group === 1 && binding === 0) return 1;
      return nextExtraUboSlot++;
    };
    const bindUniformsFrom = (uniforms: Record<string, { readonly group: number; readonly binding: number } | undefined>): void => {
      for (const [blockName, rb] of Object.entries(uniforms)) {
        if (!rb) continue;
        const idx = gl!.getUniformBlockIndex(program, blockName);
        if (idx === gl!.INVALID_INDEX) continue;
        const key = `${rb.group}:${rb.binding}`;
        let entry = uboSlotByKey.get(key);
        if (!entry) {
          entry = {
            group: rb.group,
            binding: rb.binding,
            uboSlot: assignUboSlot(rb.group, rb.binding),
            minByteSize: 16,
          };
          uboSlotByKey.set(key, entry);
        }
        gl!.uniformBlockBinding(program, idx, entry.uboSlot);
        const blockSize = Number(gl!.getActiveUniformBlockParameter(program, idx, gl!.UNIFORM_BLOCK_DATA_SIZE)) || 16;
        if (blockSize > entry.minByteSize) entry.minByteSize = blockSize;
      }
    };
    bindUniformsFrom(translated.vertexReflection.uniforms);
    bindUniformsFrom(translated.fragmentReflection.uniforms);

    // Assign texture units & bind sampler uniforms once
    const texBindings: WebGl2ProgramTexBinding[] = [];
    const seenUniforms = new Set<string>();
    let nextUnit = 0;
    gl!.useProgram(program);
    const bindTexturesFrom = (
      textures: Record<string, { readonly texture?: { readonly group: number; readonly binding: number }; readonly sampler?: { readonly group: number; readonly binding: number } }>,
    ): void => {
      for (const [uniformName, infoTex] of Object.entries(textures)) {
        if (!infoTex.texture || seenUniforms.has(uniformName)) continue;
        seenUniforms.add(uniformName);
        const loc = gl!.getUniformLocation(program, uniformName);
        if (loc === null) continue;
        const unit = nextUnit++;
        gl!.uniform1i(loc, unit);
        texBindings.push({
          unit,
          texGroup: infoTex.texture.group,
          texBinding: infoTex.texture.binding,
          samplerBinding: infoTex.sampler ? infoTex.sampler.binding : null,
        });
      }
    };
    bindTexturesFrom(translated.vertexReflection.textures);
    bindTexturesFrom(translated.fragmentReflection.textures);
    gl!.useProgram(null);

    const uboBindings: WebGl2ProgramUboBinding[] = [...uboSlotByKey.values()];
    return {
      label,
      program,
      uboBindings,
      texBindings,
      destroy(): void {
        if (isAlive()) {
          try { gl!.deleteProgram(program); } catch {}
        }
      },
    };
  }

  // Built-in program caches (lazy + eager warm of blit2d & rgbaPack)
  const fullProgramCache = new Map<BuiltinFullPipelineName, WebGl2ProgramHandle>();
  function getFullProgram(name: BuiltinFullPipelineName): WebGl2ProgramHandle {
    let prog = fullProgramCache.get(name);
    if (!prog) {
      const spec = BUILTIN_FULL_PIPELINE_BY_NAME[name];
      prog = compileWgslProgram(spec.name, spec.wgsl, spec.vsEntry, spec.fsEntry);
      fullProgramCache.set(name, prog);
    }
    return prog;
  }

  const progBlit2d = compileWgslProgram(
    BUILTIN_BLIT_2D_PIPELINE.name,
    BUILTIN_BLIT_2D_PIPELINE.wgsl,
    BUILTIN_BLIT_2D_PIPELINE.vsEntry,
    BUILTIN_BLIT_2D_PIPELINE.fsEntry,
  );
  getFullProgram("rgbaPack");
  let progPoly3d: WebGl2ProgramHandle | null = null;
  let progPoly3dDepth: WebGl2ProgramHandle | null = null;
  function getPoly3dProgram(): WebGl2ProgramHandle {
    if (!progPoly3d) {
      progPoly3d = compileWgslProgram(
        BUILTIN_POLY_3D_PIPELINE.name,
        BUILTIN_POLY_3D_PIPELINE.wgsl,
        BUILTIN_POLY_3D_PIPELINE.vsEntry,
        BUILTIN_POLY_3D_PIPELINE.fsEntry,
      );
    }
    return progPoly3d;
  }
  function getPoly3dDepthProgram(): WebGl2ProgramHandle {
    if (!progPoly3dDepth) {
      progPoly3dDepth = compileWgslProgram(
        BUILTIN_POLY_3D_DEPTH_PIPELINE.name,
        BUILTIN_POLY_3D_DEPTH_PIPELINE.wgsl,
        BUILTIN_POLY_3D_DEPTH_PIPELINE.vsEntry,
        BUILTIN_POLY_3D_DEPTH_PIPELINE.fsEntry,
      );
    }
    return progPoly3dDepth;
  }

  // Top-down screen backbuffer FBO (single Y-flip blit to default framebuffer on flush)
  let screenBackbuffer: WebGl2TextureHandle | null = null;
  let screenBackbufferDirty = false;

  function ensureScreenBackbuffer(width: number, height: number): WebGl2TextureHandle {
    if (screenBackbuffer && !screenBackbuffer.destroyed && screenBackbuffer.width === width && screenBackbuffer.height === height) {
      return screenBackbuffer;
    }
    if (screenBackbuffer) {
      screenBackbuffer.destroy(true);
      screenBackbuffer = null;
    }
    screenBackbuffer = createTexture({
      width,
      height,
      format: OFFSCREEN_FORMAT,
      renderTarget: true,
      copySrc: true,
      pinned: true,
    });
    return screenBackbuffer;
  }

  function bindDrawTarget(target: GpuRenderTarget): WebGl2TextureHandle {
    let dstTex: WebGl2TextureHandle;
    if (target.kind === "screen") {
      dstTex = ensureScreenBackbuffer(target.width, target.height);
      screenBackbufferDirty = true;
    } else {
      dstTex = asWebGl2Tex(target.tex);
    }
    unbindTextureFromAllUnits(dstTex.raw);
    const fbo = getTextureFbo(dstTex);
    if (activeDrawFbo !== fbo) {
      gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, fbo);
      activeDrawFbo = fbo;
    }
    gl!.viewport(0, 0, target.width, target.height);
    return dstTex;
  }

  function setBlendMode(mode: BlitBlendMode): void {
    if (mode === "none") {
      gl!.disable(gl!.BLEND);
      return;
    }
    gl!.enable(gl!.BLEND);
    if (mode === "over") {
      gl!.blendEquationSeparate(gl!.FUNC_ADD, gl!.FUNC_ADD);
      gl!.blendFuncSeparate(gl!.ONE, gl!.ONE_MINUS_SRC_ALPHA, gl!.ONE, gl!.ONE_MINUS_SRC_ALPHA);
    } else if (mode === "add") {
      gl!.blendEquationSeparate(gl!.FUNC_ADD, gl!.FUNC_ADD);
      gl!.blendFuncSeparate(gl!.ONE, gl!.ONE, gl!.ONE, gl!.ONE);
    } else {
      gl!.blendEquationSeparate(gl!.MAX, gl!.MAX);
      gl!.blendFuncSeparate(gl!.ONE, gl!.ONE, gl!.ONE, gl!.ONE);
    }
  }

  // Empty sentinel textures (pinned in shared ledger)
  const emptyLutTex = createTexture({
    width: 1,
    height: 1,
    depthOrArrayLayers: 1,
    dimension: "3d",
    format: "rgba16float",
    copyDst: true,
    pinned: true,
  });
  uploadTextureData(emptyLutTex, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 });

  const empty2dTex = createTexture({
    width: 1,
    height: 1,
    format: OFFSCREEN_FORMAT,
    copyDst: true,
    pinned: true,
  });
  uploadTextureData(empty2dTex, new Uint8Array([0, 0, 0, 0]), { bytesPerRow: 4, rowsPerImage: 1 });

  const emptyU16Tex = createTexture({
    width: 1,
    height: 1,
    format: "r16uint",
    copyDst: true,
    pinned: true,
  });
  uploadTextureData(emptyU16Tex, new Uint16Array([0]), { bytesPerRow: 2, rowsPerImage: 1 });

  // TypedArray view coercion for WebGL 2 `texSubImage2D` / `texSubImage3D`
  function viewForGlType(
    data: ArrayBufferView,
    offsetBytes: number,
    byteLength: number,
    glType: number,
  ): ArrayBufferView {
    const absOffset = data.byteOffset + offsetBytes;
    const availBytes = Math.max(0, Math.min(byteLength, data.byteLength - offsetBytes));
    if (glType === gl!.UNSIGNED_BYTE) {
      return new Uint8Array(data.buffer, absOffset, availBytes);
    }
    if (glType === gl!.UNSIGNED_SHORT || glType === gl!.HALF_FLOAT) {
      const count = availBytes >>> 1;
      if ((absOffset & 1) === 0) {
        return new Uint16Array(data.buffer, absOffset, count);
      }
      const copy = new Uint8Array(count * 2);
      copy.set(new Uint8Array(data.buffer, absOffset, count * 2));
      return new Uint16Array(copy.buffer);
    }
    if (glType === gl!.FLOAT) {
      const count = availBytes >>> 2;
      if ((absOffset & 3) === 0) {
        return new Float32Array(data.buffer, absOffset, count);
      }
      const copy = new Uint8Array(count * 4);
      copy.set(new Uint8Array(data.buffer, absOffset, count * 4));
      return new Float32Array(copy.buffer);
    }
    return new Uint8Array(data.buffer, absOffset, availBytes);
  }

  function uploadTextureData(
    tex: GpuTextureHandle,
    data: ArrayBufferView,
    layout: {
      readonly offset?: number;
      readonly bytesPerRow: number;
      readonly rowsPerImage: number;
      readonly width?: number;
      readonly height?: number;
      readonly depthOrArrayLayers?: number;
    },
  ): void {
    const wt = asWebGl2Tex(tex);
    const w = layout.width ?? wt.width;
    const h = layout.height ?? wt.height;
    const d = layout.depthOrArrayLayers ?? wt.depthOrArrayLayers;
    const offset = layout.offset ?? 0;
    const bpp = wt.spec.bpp;
    const tightRowBytes = w * bpp;
    const bytesPerRow = layout.bytesPerRow || tightRowBytes;

    let srcView: ArrayBufferView;
    let rowLengthPx = 0;

    if (bytesPerRow === tightRowBytes) {
      const neededBytes = bytesPerRow * Math.max(1, layout.rowsPerImage) * d;
      srcView = viewForGlType(data, offset, neededBytes, wt.spec.glType);
    } else if (bytesPerRow % bpp === 0) {
      rowLengthPx = bytesPerRow / bpp;
      const neededBytes = bytesPerRow * Math.max(1, layout.rowsPerImage) * d;
      srcView = viewForGlType(data, offset, neededBytes, wt.spec.glType);
    } else {
      // Unaligned row stride: repack tightly row-by-row
      const packed = new Uint8Array(tightRowBytes * h * d);
      const srcU8 = new Uint8Array(data.buffer, data.byteOffset + offset, data.byteLength - offset);
      for (let z = 0; z < d; z++) {
        for (let y = 0; y < h; y++) {
          const sOff = (z * layout.rowsPerImage + y) * bytesPerRow;
          const dOff = (z * h + y) * tightRowBytes;
          packed.set(srcU8.subarray(sOff, sOff + tightRowBytes), dOff);
        }
      }
      srcView = viewForGlType(packed, 0, packed.byteLength, wt.spec.glType);
    }

    gl!.activeTexture(gl!.TEXTURE0);
    gl!.bindTexture(wt.glTarget, wt.raw);
    boundTexByUnit[0] = wt.raw;
    boundTargetByUnit[0] = wt.glTarget;

    gl!.pixelStorei(gl!.UNPACK_ALIGNMENT, 1);
    gl!.pixelStorei(gl!.UNPACK_ROW_LENGTH, rowLengthPx);
    if (wt.dimension === "3d") {
      gl!.pixelStorei(gl!.UNPACK_IMAGE_HEIGHT, layout.rowsPerImage);
    }
    try {
      if (wt.dimension === "3d") {
        gl!.texSubImage3D(
          gl!.TEXTURE_3D,
          0,
          0,
          0,
          0,
          w,
          h,
          d,
          wt.spec.glFormat,
          wt.spec.glType,
          srcView,
        );
      } else {
        gl!.texSubImage2D(
          gl!.TEXTURE_2D,
          0,
          0,
          0,
          w,
          h,
          wt.spec.glFormat,
          wt.spec.glType,
          srcView,
        );
      }
    } finally {
      gl!.pixelStorei(gl!.UNPACK_ROW_LENGTH, 0);
      gl!.pixelStorei(gl!.UNPACK_IMAGE_HEIGHT, 0);
      gl!.pixelStorei(gl!.UNPACK_ALIGNMENT, 4);
    }
  }

  // Scratch textures for ImageBitmap premul & external video fallback
  let premulScratchTex: WebGl2TextureHandle | null = null;
  let extVideoScratchTex: WebGl2TextureHandle | null = null;

  function ensurePremulScratch(w: number, h: number): WebGl2TextureHandle {
    if (premulScratchTex && !premulScratchTex.destroyed && premulScratchTex.width === w && premulScratchTex.height === h) {
      premulScratchTex.ledger.touch();
      textureLedger.pinForFrame(premulScratchTex.ledger);
      return premulScratchTex;
    }
    if (premulScratchTex) {
      const old = premulScratchTex;
      premulScratchTex = null;
      old.destroy(true);
    }
    const created = createTexture({
      width: w,
      height: h,
      format: OFFSCREEN_FORMAT,
      copyDst: true,
      evict: () => {
        if (premulScratchTex === created) {
          premulScratchTex = null;
          created.destroy(true);
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    premulScratchTex = created;
    return created;
  }

  function ensureExtVideoScratch(w: number, h: number): WebGl2TextureHandle {
    if (extVideoScratchTex && !extVideoScratchTex.destroyed && extVideoScratchTex.width === w && extVideoScratchTex.height === h) {
      extVideoScratchTex.ledger.touch();
      textureLedger.pinForFrame(extVideoScratchTex.ledger);
      return extVideoScratchTex;
    }
    if (extVideoScratchTex) {
      const old = extVideoScratchTex;
      extVideoScratchTex = null;
      old.destroy(true);
    }
    const created = createTexture({
      width: w,
      height: h,
      format: OFFSCREEN_FORMAT,
      copyDst: true,
      evict: () => {
        if (extVideoScratchTex === created) {
          extVideoScratchTex = null;
          created.destroy(true);
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    extVideoScratchTex = created;
    return created;
  }

  function uploadExternalImage(
    tex: GpuTextureHandle,
    source: VideoSourceLike,
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void {
    const wt = asWebGl2Tex(tex);
    const opaque = opts?.opaque === true;
    const premultiplied = opts?.premultiplied === true;
    const needsPremul = !opaque && !premultiplied;
    const isImageBitmap = typeof ImageBitmap === "function" && source instanceof ImageBitmap;

    // WebGL 2 ignores `UNPACK_PREMULTIPLY_ALPHA_WEBGL` for `ImageBitmap` (created with `premultiplyAlpha: "none"`).
    // Perform an exact GPU-side premul pass from a scratch texture so semi-transparent PNGs match WebGPU.
    if (isImageBitmap && needsPremul) {
      const scratch = ensurePremulScratch(wt.width, wt.height);
      gl!.activeTexture(gl!.TEXTURE0);
      gl!.bindTexture(gl!.TEXTURE_2D, scratch.raw);
      boundTexByUnit[0] = scratch.raw;
      boundTargetByUnit[0] = gl!.TEXTURE_2D;
      gl!.pixelStorei(gl!.UNPACK_FLIP_Y_WEBGL, 0);
      gl!.pixelStorei(gl!.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      gl!.texSubImage2D(gl!.TEXTURE_2D, 0, 0, 0, wt.width, wt.height, gl!.RGBA, gl!.UNSIGNED_BYTE, source as TexImageSource);

      unbindTextureFromAllUnits(wt.raw);
      const fbo = getTextureFbo(wt);
      if (activeDrawFbo !== fbo) {
        gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, fbo);
        activeDrawFbo = fbo;
      }
      gl!.viewport(0, 0, wt.width, wt.height);
      gl!.disable(gl!.BLEND);
      gl!.useProgram(premulProgram);
      bindTextureUnit(0, gl!.TEXTURE_2D, scratch.raw, nearestSampler);
      gl!.bindVertexArray(emptyVao);
      gl!.drawArrays(gl!.TRIANGLES, 0, 3);
      return;
    }

    gl!.activeTexture(gl!.TEXTURE0);
    gl!.bindTexture(gl!.TEXTURE_2D, wt.raw);
    boundTexByUnit[0] = wt.raw;
    boundTargetByUnit[0] = gl!.TEXTURE_2D;
    gl!.pixelStorei(gl!.UNPACK_FLIP_Y_WEBGL, 0);
    gl!.pixelStorei(gl!.UNPACK_PREMULTIPLY_ALPHA_WEBGL, needsPremul ? 1 : 0);
    try {
      gl!.texSubImage2D(gl!.TEXTURE_2D, 0, 0, 0, wt.width, wt.height, gl!.RGBA, gl!.UNSIGNED_BYTE, source as TexImageSource);
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "SecurityError") {
        throw new Error("Canvas visual was tainted by a cross-origin image; use context.input(name) or context.loadImage(id).", { cause: error });
      }
      throw error;
    } finally {
      gl!.pixelStorei(gl!.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    }
  }

  function copyTexture(src: GpuTextureHandle, dst: GpuTextureHandle): void {
    const s = asWebGl2Tex(src);
    const d = asWebGl2Tex(dst);
    unbindTextureFromAllUnits(d.raw);
    const rFbo = getTextureFbo(s);
    const wFbo = getTextureFbo(d);
    gl!.bindFramebuffer(gl!.READ_FRAMEBUFFER, rFbo);
    gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, wFbo);
    activeDrawFbo = wFbo;
    gl!.blitFramebuffer(0, 0, s.width, s.height, 0, 0, d.width, d.height, gl!.COLOR_BUFFER_BIT, gl!.NEAREST);
    gl!.bindFramebuffer(gl!.READ_FRAMEBUFFER, null);
  }

  function clearTexture(tex: GpuTextureHandle, rgba: readonly [number, number, number, number]): void {
    const wt = asWebGl2Tex(tex);
    unbindTextureFromAllUnits(wt.raw);
    const fbo = getTextureFbo(wt);
    if (activeDrawFbo !== fbo) {
      gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, fbo);
      activeDrawFbo = fbo;
    }
    gl!.clearColor(rgba[0], rgba[1], rgba[2], rgba[3]);
    gl!.clear(gl!.COLOR_BUFFER_BIT);
  }

  function clearScreenTarget(target: GpuRenderTarget, rgba: readonly [number, number, number, number]): void {
    bindDrawTarget(target);
    gl!.clearColor(rgba[0], rgba[1], rgba[2], rgba[3]);
    gl!.clear(gl!.COLOR_BUFFER_BIT);
  }

  function generateMipmaps(tex: GpuTextureHandle): void {
    const wt = asWebGl2Tex(tex);
    if (wt.mipLevelCount <= 1 || wt.dimension !== "2d" || !wt.filterable || !isAlive()) return;
    if (wt.format === FLOAT16_FORMAT && !hasFloatRenderTarget) return;
    if (wt.fbo !== null && activeDrawFbo === wt.fbo) {
      gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, null);
      activeDrawFbo = null;
    }
    gl!.activeTexture(gl!.TEXTURE0);
    gl!.bindTexture(gl!.TEXTURE_2D, wt.raw);
    boundTexByUnit[0] = wt.raw;
    boundTargetByUnit[0] = gl!.TEXTURE_2D;
    gl!.generateMipmap(gl!.TEXTURE_2D);
  }

  // Generic fullscreen program runner (used by built-in pipelines & optical-flow fragment kernels)
  function runFullscreenProgram(
    prog: WebGl2ProgramHandle,
    target: GpuRenderTarget,
    uniformBytes: Uint8Array | Float32Array | null,
    textures: readonly GpuTextureHandle[],
    firstTextureBinding: number,
  ): void {
    bindDrawTarget(target);
    gl!.disable(gl!.BLEND);
    gl!.useProgram(prog.program);
    if (uniformBytes !== null) {
      for (let i = 0; i < prog.uboBindings.length; i++) {
        const ub = prog.uboBindings[i]!;
        if (ub.group === 0 && ub.binding === 0) {
          uploadUboSlot(ub.uboSlot, uniformBytes, ub.minByteSize);
        }
      }
    }
    for (let i = 0; i < prog.texBindings.length; i++) {
      const tb = prog.texBindings[i]!;
      const idx = tb.texBinding - firstTextureBinding;
      const texHandle = asWebGl2Tex(textures[idx] ?? empty2dTex);
      const sampler = tb.samplerBinding === null || !texHandle.filterable ? nearestSampler : linearSampler;
      bindTextureUnit(tb.unit, texHandle.glTarget, texHandle.raw, sampler);
    }
    gl!.bindVertexArray(emptyVao);
    gl!.drawArrays(gl!.TRIANGLES, 0, 3);
  }

  function runBuiltinFullscreenPass(
    name: BuiltinFullPipelineName,
    target: GpuRenderTarget,
    uniformBytes: Uint8Array | Float32Array | null,
    textures: readonly GpuTextureHandle[],
  ): void {
    const spec = BUILTIN_FULL_PIPELINE_BY_NAME[name];
    const prog = getFullProgram(name);
    runFullscreenProgram(prog, target, uniformBytes, textures, spec.firstTextureBinding);
  }

  function drawBlitQuad(
    target: GpuRenderTarget,
    uniformFloats: Float32Array,
    srcTex: GpuTextureHandle | null,
    opts: {
      readonly blendMode: BlitBlendMode;
      readonly nearest: boolean;
      readonly externalVideoFrame: VideoFrame | null;
      readonly pendingClear: readonly [number, number, number, number] | null;
    },
  ): void {
    let resolvedSrc = srcTex ? asWebGl2Tex(srcTex) : null;
    if (!resolvedSrc && opts.externalVideoFrame) {
      const { w, h } = getVideoFrameDims(opts.externalVideoFrame);
      const scratch = ensureExtVideoScratch(Math.max(1, w), Math.max(1, h));
      uploadExternalImage(scratch, opts.externalVideoFrame, { opaque: true });
      resolvedSrc = scratch;
    }
    bindDrawTarget(target);
    if (opts.pendingClear) {
      gl!.clearColor(opts.pendingClear[0], opts.pendingClear[1], opts.pendingClear[2], opts.pendingClear[3]);
      gl!.clear(gl!.COLOR_BUFFER_BIT);
    }
    setBlendMode(opts.blendMode);
    gl!.useProgram(progBlit2d.program);
    for (let i = 0; i < progBlit2d.uboBindings.length; i++) {
      const ub = progBlit2d.uboBindings[i]!;
      uploadUboSlot(ub.uboSlot, uniformFloats, ub.minByteSize);
    }
    const src = resolvedSrc ?? empty2dTex;
    const sampler = opts.nearest || !src.filterable
      ? nearestSampler
      : (src.mipLevelCount > 1 ? mipSampler : linearSampler);
    for (let i = 0; i < progBlit2d.texBindings.length; i++) {
      const tb = progBlit2d.texBindings[i]!;
      bindTextureUnit(tb.unit, src.glTarget, src.raw, tb.samplerBinding === null ? nearestSampler : sampler);
    }
    gl!.bindVertexArray(emptyVao);
    gl!.drawArrays(gl!.TRIANGLES, 0, 6);
  }

  const poly3dU = new Float32Array(20);
  const poly3dDepthU = new Float32Array(28);
  const polyBlendU = new Float32Array(4);

  function uploadPoly3dVertices(vertexFloats: Float32Array): void {
    gl!.bindBuffer(gl!.ARRAY_BUFFER, poly3dVbo);
    gl!.bufferData(gl!.ARRAY_BUFFER, vertexFloats, gl!.STREAM_DRAW);
    if (vertexFloats.byteLength !== poly3dVboBytes) {
      poly3dVboBytes = vertexFloats.byteLength;
      poly3dVboLedger.resize(poly3dVboBytes);
    }
    gl!.bindBuffer(gl!.ARRAY_BUFFER, null);
  }

  function drawPoly3dColorBatch(
    target: GpuRenderTarget,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    items: readonly Poly3dDrawBatchItem[],
    isLinear: boolean,
    pendingClear: readonly [number, number, number, number] | null,
    acquireScratchSurface: () => GpuTextureHandle,
    releaseScratchSurface: (tex: GpuTextureHandle) => void,
  ): void {
    let remainingClear = pendingClear;
    if (items.length === 0) {
      if (remainingClear) clearScreenTarget(target, remainingClear);
      return;
    }
    uploadPoly3dVertices(vertexFloats);
    const prog = getPoly3dProgram();
    for (let i = 0; i < 16; i++) poly3dU[i] = vpMatrix[i]!;

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const itemTex = asWebGl2Tex(item.tex);
      const itemSampler = itemTex.filterable
        ? (itemTex.mipLevelCount > 1 ? mipSampler : linearSampler)
        : nearestSampler;
      if (item.blendModeIndex < 0) {
        bindDrawTarget(target);
        if (remainingClear) {
          gl!.clearColor(remainingClear[0], remainingClear[1], remainingClear[2], remainingClear[3]);
          gl!.clear(gl!.COLOR_BUFFER_BIT);
          remainingClear = null;
        }
        setBlendMode("over");
        gl!.useProgram(prog.program);
        poly3dU[16] = item.opacity;
        poly3dU[17] = item.edgeAa ? 1 : 0;
        poly3dU[18] = 0;
        poly3dU[19] = 0;
        for (let u = 0; u < prog.uboBindings.length; u++) {
          const ub = prog.uboBindings[u]!;
          uploadUboSlot(ub.uboSlot, poly3dU, ub.minByteSize);
        }
        for (let t = 0; t < prog.texBindings.length; t++) {
          const tb = prog.texBindings[t]!;
          bindTextureUnit(tb.unit, itemTex.glTarget, itemTex.raw, tb.samplerBinding === null ? nearestSampler : itemSampler);
        }
        gl!.bindVertexArray(poly3dVao);
        gl!.drawArrays(gl!.TRIANGLES, item.firstVert, item.vertCount);
      } else {
        if (remainingClear) {
          clearScreenTarget(target, remainingClear);
          remainingClear = null;
        }
        const layerTex = acquireScratchSurface();
        const backdropTex = acquireScratchSurface();
        try {
          const layerTarget: GpuRenderTarget = {
            kind: "texture",
            tex: layerTex,
            format: layerTex.format,
            width: target.width,
            height: target.height,
            isScreen: false,
          };
          bindDrawTarget(layerTarget);
          gl!.clearColor(0, 0, 0, 0);
          gl!.clear(gl!.COLOR_BUFFER_BIT);
          setBlendMode("none");
          gl!.useProgram(prog.program);
          poly3dU[16] = 1;
          poly3dU[17] = item.edgeAa ? 1 : 0;
          poly3dU[18] = 0;
          poly3dU[19] = 0;
          for (let u = 0; u < prog.uboBindings.length; u++) {
            const ub = prog.uboBindings[u]!;
            uploadUboSlot(ub.uboSlot, poly3dU, ub.minByteSize);
          }
          for (let t = 0; t < prog.texBindings.length; t++) {
            const tb = prog.texBindings[t]!;
            bindTextureUnit(tb.unit, itemTex.glTarget, itemTex.raw, tb.samplerBinding === null ? nearestSampler : itemSampler);
          }
          gl!.bindVertexArray(poly3dVao);
          gl!.drawArrays(gl!.TRIANGLES, item.firstVert, item.vertCount);

          copyTexture(target.tex!, backdropTex);
          polyBlendU[0] = item.blendModeIndex;
          polyBlendU[1] = item.opacity;
          polyBlendU[2] = target.format === FLOAT16_FORMAT ? 1 : 0;
          polyBlendU[3] = isLinear ? 1 : 0;
          runBuiltinFullscreenPass("blend", target, polyBlendU, [backdropTex, layerTex]);
        } finally {
          releaseScratchSurface(layerTex);
          releaseScratchSurface(backdropTex);
        }
      }
    }
    gl!.bindVertexArray(emptyVao);
  }

  function drawPoly3dDepthBatch(
    target: GpuRenderTarget,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    camPos: readonly [number, number, number],
    near: number,
    forward: readonly [number, number, number],
    far: number,
    items: readonly Poly3dDrawBatchItem[],
    pendingClear: readonly [number, number, number, number] | null,
  ): void {
    if (items.length === 0) {
      if (pendingClear) clearScreenTarget(target, pendingClear);
      return;
    }
    uploadPoly3dVertices(vertexFloats);
    const prog = getPoly3dDepthProgram();
    bindDrawTarget(target);
    if (pendingClear) {
      gl!.clearColor(pendingClear[0], pendingClear[1], pendingClear[2], pendingClear[3]);
      gl!.clear(gl!.COLOR_BUFFER_BIT);
    }
    setBlendMode("none");
    gl!.useProgram(prog.program);
    gl!.bindVertexArray(poly3dVao);
    for (let i = 0; i < 16; i++) poly3dDepthU[i] = vpMatrix[i]!;
    poly3dDepthU[16] = camPos[0];
    poly3dDepthU[17] = camPos[1];
    poly3dDepthU[18] = camPos[2];
    poly3dDepthU[19] = near;
    poly3dDepthU[20] = forward[0];
    poly3dDepthU[21] = forward[1];
    poly3dDepthU[22] = forward[2];
    poly3dDepthU[23] = far;
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const itemTex = asWebGl2Tex(item.tex);
      const itemSampler = itemTex.filterable
        ? (itemTex.mipLevelCount > 1 ? mipSampler : linearSampler)
        : nearestSampler;
      poly3dDepthU[24] = item.opacity;
      poly3dDepthU[25] = item.edgeAa ? 1 : 0;
      poly3dDepthU[26] = 0;
      poly3dDepthU[27] = 0;
      for (let u = 0; u < prog.uboBindings.length; u++) {
        const ub = prog.uboBindings[u]!;
        uploadUboSlot(ub.uboSlot, poly3dDepthU, ub.minByteSize);
      }
      for (let t = 0; t < prog.texBindings.length; t++) {
        const tb = prog.texBindings[t]!;
        bindTextureUnit(tb.unit, itemTex.glTarget, itemTex.raw, tb.samplerBinding === null ? nearestSampler : itemSampler);
      }
      gl!.drawArrays(gl!.TRIANGLES, item.firstVert, item.vertCount);
    }
    gl!.bindVertexArray(emptyVao);
  }

  async function compileCustomShader(cDesc: CompileCustomShaderDesc): Promise<CompiledCustomShaderHandle> {
    assertAlive(`compile-${cDesc.kind}-shader:${cDesc.label}`);
    if (cDesc.kind === "compute") {
      throw createUnsupportedGpuCapabilityError(
        `${cDesc.failurePrefix}: custom WGSL compute shaders require WebGPU and are not supported on the active WebGL 2 backend.`,
      );
    }
    const program = compileWgslProgram(cDesc.label, cDesc.code, "vs_full", "main", {
      headerLineCount: cDesc.headerLineCount,
      failurePrefix: cDesc.failurePrefix,
    });
    const handle: WebGl2CustomShaderHandle = {
      kind: "fragment",
      program,
      sortedNames: cDesc.sortedNames,
      sortedSamplerNames: cDesc.sortedSamplerNames,
      samplerSpecs: cDesc.samplerSpecs,
      usesSpatialVelocity: cDesc.usesSpatialVelocity,
      layout: cDesc.layout,
      scratchBuf: cDesc.layout ? new ArrayBuffer(cDesc.layout.byteLength) : null,
      validatedRun: false,
    };
    return handle;
  }

  function runCustomFragmentPass(
    handle: CompiledCustomShaderHandle,
    target: GpuRenderTarget,
    builtinsF32: Float32Array,
    textures: readonly GpuTextureHandle[],
    paramsBytes: Uint8Array | null,
  ): void {
    const h = handle as WebGl2CustomShaderHandle;
    const prog = h.program;
    bindDrawTarget(target);
    gl!.disable(gl!.BLEND);
    gl!.useProgram(prog.program);
    for (let i = 0; i < prog.uboBindings.length; i++) {
      const ub = prog.uboBindings[i]!;
      if (ub.group === 0 && ub.binding === 0) {
        uploadUboSlot(ub.uboSlot, builtinsF32, ub.minByteSize);
      } else if (ub.group === 1 && ub.binding === 0 && paramsBytes !== null) {
        uploadUboSlot(ub.uboSlot, paramsBytes, ub.minByteSize);
      }
    }
    const extraSamplerBase = 2 + textures.length;
    for (let i = 0; i < prog.texBindings.length; i++) {
      const tb = prog.texBindings[i]!;
      const texIdx = tb.texBinding - 2;
      const texHandle = asWebGl2Tex(textures[texIdx] ?? empty2dTex);
      let sampler: WebGLSampler;
      if (tb.samplerBinding === null || !texHandle.filterable) {
        sampler = nearestSampler;
      } else if (tb.samplerBinding === 1) {
        sampler = linearSampler;
      } else {
        const sSpec = h.samplerSpecs[tb.samplerBinding - extraSamplerBase];
        sampler = sSpec ? getSampler(sSpec) : linearSampler;
      }
      bindTextureUnit(tb.unit, texHandle.glTarget, texHandle.raw, sampler);
    }
    gl!.bindVertexArray(emptyVao);
    gl!.drawArrays(gl!.TRIANGLES, 0, 3);
  }

  function runCustomComputePass(): void {
    throw createUnsupportedGpuCapabilityError(
      "Custom WGSL compute shaders require WebGPU and are not supported on the active WebGL 2 backend.",
    );
  }

  // Video & 16-bit integer ingestion
  type YuvScratchSlot = {
    y: WebGl2TextureHandle | null;
    u: WebGl2TextureHandle | null;
    v: WebGl2TextureHandle | null;
  };
  const YUV_SCRATCH_RING_SIZE = 3;
  const yuvScratchRing: YuvScratchSlot[] = Array.from({ length: YUV_SCRATCH_RING_SIZE }, () => ({
    y: null,
    u: null,
    v: null,
  }));
  let yuvScratchNextSlot = 0;

  function ensureYuvScratchPlane(
    slot: YuvScratchSlot,
    plane: "y" | "u" | "v",
    width: number,
    height: number,
    format: GpuTextureFormat,
  ): WebGl2TextureHandle {
    const current = slot[plane];
    if (current && !current.destroyed && current.width === width && current.height === height && current.format === format) {
      current.ledger.touch();
      textureLedger.pinForFrame(current.ledger);
      return current;
    }
    if (current) {
      current.destroy(true);
      slot[plane] = null;
    }
    const created = createTexture({
      width,
      height,
      format,
      copyDst: true,
      evict: () => {
        if (slot[plane] === created) {
          slot[plane] = null;
          created.destroy(true);
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    slot[plane] = created;
    return created;
  }

  function runExternalVideoNormPass(
    dstTex: GpuTextureHandle,
    videoFrame: VideoFrame,
    uniformFloats: Float32Array,
    deferFlush: boolean,
  ): void {
    const { w, h } = getVideoFrameDims(videoFrame);
    const scratch = ensureExtVideoScratch(Math.max(1, w), Math.max(1, h));
    uploadExternalImage(scratch, videoFrame, { opaque: true });
    const target: GpuRenderTarget = {
      kind: "texture",
      tex: dstTex,
      format: dstTex.format,
      width: dstTex.width,
      height: dstTex.height,
      isScreen: false,
    };
    runBuiltinFullscreenPass("videoNorm2d", target, uniformFloats, [scratch]);
    if (!deferFlush) flush();
  }

  function runPlanarYuvNormPass(
    dstTex: GpuTextureHandle,
    yuv: PlanarYuvFrame,
    uniformFloats: Float32Array,
    _deferFlush: boolean,
  ): void {
    const planeY = yuv.planes[0];
    const planeU = yuv.planes[1];
    if (!planeY || !planeU) return;
    const yFmt: GpuTextureFormat = yuv.bytesPerSample === 2 ? "r16uint" : "r8uint";
    const uFmt: GpuTextureFormat = yuv.biplanar
      ? (yuv.bytesPerSample === 2 ? "rg16uint" : "rg8uint")
      : (yuv.bytesPerSample === 2 ? "r16uint" : "r8uint");
    if (yuvScratchNextSlot >= YUV_SCRATCH_RING_SIZE) yuvScratchNextSlot = 0;
    const slot = yuvScratchRing[yuvScratchNextSlot]!;
    yuvScratchNextSlot += 1;

    const planeTexY = ensureYuvScratchPlane(slot, "y", yuv.width, yuv.height, yFmt);
    const planeTexU = ensureYuvScratchPlane(slot, "u", yuv.chromaWidth, yuv.chromaHeight, uFmt);
    uploadTextureData(planeTexY, yuv.buffer, {
      offset: planeY.offset,
      bytesPerRow: planeY.stride,
      rowsPerImage: yuv.height,
      width: yuv.width,
      height: yuv.height,
    });
    uploadTextureData(planeTexU, yuv.buffer, {
      offset: planeU.offset,
      bytesPerRow: planeU.stride,
      rowsPerImage: yuv.chromaHeight,
      width: yuv.chromaWidth,
      height: yuv.chromaHeight,
    });
    let texV: WebGl2TextureHandle = emptyU16Tex;
    if (!yuv.biplanar) {
      const planeV = yuv.planes[2];
      if (!planeV) return;
      texV = ensureYuvScratchPlane(slot, "v", yuv.chromaWidth, yuv.chromaHeight, yFmt);
      uploadTextureData(texV, yuv.buffer, {
        offset: planeV.offset,
        bytesPerRow: planeV.stride,
        rowsPerImage: yuv.chromaHeight,
        width: yuv.chromaWidth,
        height: yuv.chromaHeight,
      });
    }
    const target: GpuRenderTarget = {
      kind: "texture",
      tex: dstTex,
      format: dstTex.format,
      width: dstTex.width,
      height: dstTex.height,
      isScreen: false,
    };
    runBuiltinFullscreenPass("videoNormYuv", target, uniformFloats, [planeTexY, planeTexU, texV]);
  }

  function runImageNorm16Pass(
    dstTex: GpuTextureHandle,
    image16: DecodedImage16,
    uniformFloats: Float32Array,
  ): void {
    const rawTracked = createTexture({
      width: image16.width,
      height: image16.height,
      format: "rgba16uint",
      copyDst: true,
      pinned: true,
    });
    try {
      uploadTextureData(rawTracked, image16.data, {
        bytesPerRow: image16.width * 8,
        rowsPerImage: image16.height,
        width: image16.width,
        height: image16.height,
      });
      const target: GpuRenderTarget = {
        kind: "texture",
        tex: dstTex,
        format: dstTex.format,
        width: dstTex.width,
        height: dstTex.height,
        isScreen: false,
      };
      runBuiltinFullscreenPass("imageNorm16", target, uniformFloats, [rawTracked]);
    } finally {
      rawTracked.destroy(true);
    }
  }

  const opticalFlow = createWebGl2OpticalFlowDriver({
    gl,
    textureLedger,
    isAlive,
    assertAlive,
    createTexture,
    compileProgram: (label, wgsl, vsEntry, fsEntry) => compileWgslProgram(label, wgsl, vsEntry, fsEntry),
    runFullscreenProgram,
    ensureInterpCompiled: () => { getFullProgram("opticalFlowInterp"); },
  });

  const readback = createWebGl2ReadbackController({
    gl,
    canvas,
    brokenCanvasSwapchain,
    host,
    textureLedger,
    createTexture,
    getTextureFbo,
    runBuiltinFullscreenPass,
    isAlive,
    assertAlive,
  });

  function presentScreenBackbufferIfDirty(): void {
    if (!screenBackbufferDirty || !screenBackbuffer || brokenCanvasSwapchain || !isAlive()) return;
    const w = screenBackbuffer.width;
    const h = screenBackbuffer.height;
    gl!.bindFramebuffer(gl!.READ_FRAMEBUFFER, getTextureFbo(screenBackbuffer));
    gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, null);
    activeDrawFbo = null;
    gl!.blitFramebuffer(0, h, w, 0, 0, 0, w, h, gl!.COLOR_BUFFER_BIT, gl!.NEAREST);
    gl!.bindFramebuffer(gl!.READ_FRAMEBUFFER, null);
    screenBackbufferDirty = false;
  }

  function flush(): void {
    opticalFlow.flushBatch();
    presentScreenBackbufferIfDirty();
    if (isAlive()) gl!.flush();
  }

  function discardPending(): void {
    opticalFlow.flushBatch();
    screenBackbufferDirty = false;
  }

  function prepareScreenCanvas(width: number, height: number): void {
    if (brokenCanvasSwapchain) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
  }

  function acquireScreenTarget(width: number, height: number): GpuRenderTarget {
    prepareScreenCanvas(width, height);
    ensureScreenBackbuffer(width, height);
    return {
      kind: "screen",
      tex: null,
      format: OFFSCREEN_FORMAT,
      width,
      height,
      isScreen: true,
    };
  }

  async function waitSubmittedWorkDone(): Promise<void> {
    flush();
    if (!isAlive()) return;
    const sync = gl!.fenceSync(gl!.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (sync) {
      gl!.flush();
      try {
        await readback.waitFence(sync);
      } finally {
        try { gl!.deleteSync(sync); } catch {}
      }
    }
    consumeError("waitSubmittedWorkDone");
  }

  function notifyTextureReleasing(tex: GpuTextureHandle): void {
    const wt = asWebGl2Tex(tex);
    if (wt.fbo !== null && activeDrawFbo === wt.fbo) {
      gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, null);
      activeDrawFbo = null;
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    screenBackbufferDirty = false;
    if (typeof glCanvas.removeEventListener === "function") {
      glCanvas.removeEventListener("webglcontextlost", onContextLost);
    }
    opticalFlow.dispose();
    readback.dispose();
    for (const slot of yuvScratchRing) {
      slot.y?.destroy(true); slot.y = null;
      slot.u?.destroy(true); slot.u = null;
      slot.v?.destroy(true); slot.v = null;
    }
    if (premulScratchTex) { premulScratchTex.destroy(true); premulScratchTex = null; }
    if (extVideoScratchTex) { extVideoScratchTex.destroy(true); extVideoScratchTex = null; }
    if (screenBackbuffer) { screenBackbuffer.destroy(true); screenBackbuffer = null; }
    emptyLutTex.destroy(true);
    empty2dTex.destroy(true);
    emptyU16Tex.destroy(true);
    poly3dVboLedger.remove();
    if (!contextLost && !gl!.isContextLost()) {
      for (const prog of fullProgramCache.values()) prog.destroy();
      progBlit2d.destroy();
      progPoly3d?.destroy();
      progPoly3dDepth?.destroy();
      try { gl!.deleteProgram(premulProgram); } catch {}
      try { gl!.deleteVertexArray(emptyVao); } catch {}
      try { gl!.deleteVertexArray(poly3dVao); } catch {}
      try { gl!.deleteBuffer(poly3dVbo); } catch {}
      for (const b of uboSlotBuffers) { try { gl!.deleteBuffer(b); } catch {} }
      try { gl!.deleteSampler(linearSampler); } catch {}
      try { gl!.deleteSampler(mipSampler); } catch {}
      try { gl!.deleteSampler(nearestSampler); } catch {}
      for (const s of customSamplerCache.values()) { try { gl!.deleteSampler(s); } catch {} }
      try {
        const lose = gl!.getExtension("WEBGL_lose_context") as { loseContext?: () => void } | null;
        lose?.loseContext?.();
      } catch {}
    }
    fullProgramCache.clear();
    customSamplerCache.clear();
    uboSlotBuffers.length = 0;
  }

  return {
    info,
    maxTexSize,
    maxCubeSize,
    empty2dTex,
    emptyLutTex,
    opticalFlow,
    isAlive,
    assertAlive,
    reportError,
    consumeError,
    runValidatedWork,
    flush,
    discardPending,
    waitSubmittedWorkDone,
    dispose,
    createTexture,
    uploadTextureData,
    uploadExternalImage,
    copyTexture,
    clearTexture,
    clearScreenTarget,
    generateMipmaps,
    runBuiltinFullscreenPass,
    drawBlitQuad,
    drawPoly3dColorBatch,
    drawPoly3dDepthBatch,
    compileCustomShader,
    runCustomFragmentPass,
    runCustomComputePass,
    runExternalVideoNormPass,
    runPlanarYuvNormPass,
    runImageNorm16Pass,
    prepareScreenCanvas,
    acquireScreenTarget,
    presentTextureViaReadback: readback.presentTextureViaReadback,
    presentExternalToReadbackCanvas: readback.presentExternalToReadbackCanvas,
    renderSurfaceToInputCanvas: readback.renderSurfaceToInputCanvas,
    pruneInputCanvases: readback.pruneInputCanvases,
    pruneInputCanvasesNotIn: readback.pruneInputCanvasesNotIn,
    clearInputCanvases: readback.clearInputCanvases,
    startPackedReadback: readback.startPackedReadback,
    readPackedSlot: readback.readPackedSlot,
    discardPackedSlot: readback.discardPackedSlot,
    getOutputCanvas: readback.getOutputCanvas,
    isCpuReadbackOutput: readback.isCpuReadbackOutput,
    notifyTextureReleasing,
  };
}
