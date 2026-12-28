import type { PictureSamplerSpec } from "../../../../gpu-compositor.js";
import type { PictureRect } from "../../../../picture-space.js";
import { mat4Identity, type Mat4 } from "../../../../space-math.js";
import {
  wgslBlit2dSource,
  wgslRgbaPack16Source,
  wgslRgbaPackSource,
  wgslVideoNorm2dSource,
} from "../../../../builtin-shaders.js";
import { createFatalGpuRenderError } from "../../../../wgsl-params.js";
import {
  isOpaqueVideoSource,
  surfTarget,
  type BackendFragmentProgram,
  type BackendPoly3dProgram,
  type BackendTexture,
  type BackendTextureFormat,
  type BackendTextureView,
  type BlitBlendMode,
  type CompositorBackend,
  type CreatePersistentTextureInput,
  type DrawPoly3dInput,
  type FragmentProgramSpec,
  type FragmentSamplerBindingSpec,
  type MutableCompositorRenderStats,
  type PackedReadbackParams,
  type Poly3dProgramSpec,
  type PresentSurfaceOptions,
  type RunFragmentPassInput,
} from "../../backend-contract.js";
import {
  classifyGpuProfile,
  computeGpuCacheBudgetBytes,
  detectDeviceMemoryGiB,
  detectWorkerPlatform,
} from "../../../../backend-policy.js";
import { computeRootOutputDimensions } from "../../frame-overrides.js";
import {
  createTextureLedgerController,
  estimateTextureBytes,
  type TextureLedgerHandle,
} from "../../gpu-ledger.js";
import {
  createCompositorRenderStats,
  extractMediaSourceDimensions,
  packBlitQuadUniforms,
  packExternalMaterializeUniforms,
  packInternalPackUniforms,
  resetCompositorRenderStats,
  unpremultiplyRgbaBytesInPlace,
} from "../../quad-geometry.js";
import { createSurfacePool } from "../../surface-pool.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  createDeviceLostError,
  type CompositorHostDeps,
  type CompositorRenderStats,
  type CompositorSurface,
  type GpuInfo,
  type OffscreenSurfaceFormat,
  type PlanarYuvFrame,
  type RenderTarget,
  type VideoSourceLike,
} from "../../types.js";
import { ensureNagaTranslatorReady, translateWgslToGlsl300, type TranslatedGlslProgram } from "./wgsl-to-glsl.js";

/**
 * Completely isolated, zero-framework thin native WebGL 2 implementation of `CompositorBackend`,
 * powered directly by `WebGL2RenderingContext` + `naga-wasm`.
 *
 * Architectural invariants:
 * - ZERO WebGPU imports, ZERO `navigator.gpu` access, ZERO Dawn / D3D12 initialization.
 * - ZERO third-party WebGL wrapper dependencies (`@luma.gl` completely removed).
 * - ZERO business passes (all passes, uniform packing, and WGSL live in upper modules).
 * - ZERO duplicated platform / GPU-classification / budget / surface-pool / quad-geometry rules.
 *
 * Coordinate convention:
 * - `naga-wasm` emits `gl_Position.yz = vec2(-gl_Position.y, gl_Position.z * 2.0 - gl_Position.w)`
 *   on every translated vertex shader (`adjustCoordinateSpace: true`).
 * - Every offscreen FBO and texture lives natively in top-down WebGPU orientation
 *   (`row 0 = top`, `v = 0 = top`, `texelFetch y = 0 = top`, `readPixels row 0 = top`).
 * - Only on final screen presentation does a single hardware Y-flipped `gl.blitFramebuffer` copy
 *   the top-down `screenBackbuffer` FBO into the default bottom-up WebGL 2 backbuffer.
 */

export type CreateWebGl2BackendOptions = {
  readonly wasmUrl?: string | URL;
  readonly backendReason?: string;
};

type GlFormatSpec = {
  readonly internalFormat: number;
  readonly format: number;
  readonly type: number;
  readonly filterable: boolean;
  readonly unpackAlignment: 1 | 2 | 4;
};

type WebGl2BackendTexture = BackendTexture & {
  readonly raw: WebGLTexture;
  readonly glTarget: number;
  readonly dimension: "2d" | "3d";
  readonly filterable: boolean;
  fb: WebGLFramebuffer | null;
  destroyed: boolean;
};

type WebGl2TextureView = BackendTextureView & {
  readonly tex: WebGl2BackendTexture;
};

type CompiledUniformBinding = {
  readonly name: string;
  readonly group: 0 | 1;
  readonly minByteSize: number;
};

type CompiledTextureBinding = {
  readonly name: string;
  readonly binding: number;
  readonly samplerBinding: number | null;
  readonly textureUnit: number;
};

type CompiledGlPipeline = {
  readonly program: WebGLProgram;
  readonly blendMode: BlitBlendMode;
  readonly translated: TranslatedGlslProgram;
  readonly uniformBindings: readonly CompiledUniformBinding[];
  readonly textureBindings: readonly CompiledTextureBinding[];
  readonly group0MinBytes: number;
  readonly group1MinBytes: number;
};

type WebGl2FragmentProgram = BackendFragmentProgram & {
  readonly spec: FragmentProgramSpec;
  readonly compiled: CompiledGlPipeline;
  readonly samplersByBinding: ReadonlyMap<number, FragmentSamplerBindingSpec["spec"]>;
};

type WebGl2Poly3dProgram = BackendPoly3dProgram & {
  readonly spec: Poly3dProgramSpec;
  readonly compiled: CompiledGlPipeline;
  vao: WebGLVertexArrayObject | null;
  vaoVbo: WebGLBuffer | null;
};

type ReadbackSlot = {
  pbo: WebGLBuffer | null;
  sync: WebGLSync | null;
  byteLength: number;
  width: number;
  height: number;
  bitDepth: 8 | 16;
  pending: boolean;
  ledger: TextureLedgerHandle | null;
};

type CanvasInputEntry = {
  ownerNodeId: string;
  readonly canvas: OffscreenCanvas;
  readonly ctx: OffscreenCanvasRenderingContext2D;
  imageData: ImageData | null;
  width: number;
  height: number;
};

function unwrapTex(tex: BackendTexture): WebGl2BackendTexture {
  return tex as WebGl2BackendTexture;
}

function unwrapView(view: BackendTextureView): WebGl2TextureView {
  return view as WebGl2TextureView;
}

function padToBytes(src: Uint8Array, minBytes: number, scratch: Uint8Array): Uint8Array {
  const paddedLen = Math.max(16, minBytes, Math.ceil(src.byteLength / 16) * 16);
  if (paddedLen === src.byteLength) return src;
  const out = scratch.byteLength >= paddedLen ? scratch.subarray(0, paddedLen) : new Uint8Array(paddedLen);
  out.fill(0);
  out.set(src, 0);
  return out;
}

function glWrapMode(gl: WebGL2RenderingContext, mode: string | undefined): number {
  if (mode === "repeat") return gl.REPEAT;
  if (mode === "mirror-repeat") return gl.MIRRORED_REPEAT;
  return gl.CLAMP_TO_EDGE;
}

function mapGlFormat(gl: WebGL2RenderingContext, fmt: BackendTextureFormat): GlFormatSpec {
  switch (fmt) {
    case "rgba16float":
      return { internalFormat: gl.RGBA16F, format: gl.RGBA, type: gl.HALF_FLOAT, filterable: true, unpackAlignment: 2 };
    case "r32float":
      return { internalFormat: gl.R32F, format: gl.RED, type: gl.FLOAT, filterable: false, unpackAlignment: 4 };
    case "rg32float":
      return { internalFormat: gl.RG32F, format: gl.RG, type: gl.FLOAT, filterable: false, unpackAlignment: 4 };
    case "rgba32float":
      return { internalFormat: gl.RGBA32F, format: gl.RGBA, type: gl.FLOAT, filterable: false, unpackAlignment: 4 };
    case "r8uint":
      return { internalFormat: gl.R8UI, format: gl.RED_INTEGER, type: gl.UNSIGNED_BYTE, filterable: false, unpackAlignment: 1 };
    case "rg8uint":
      return { internalFormat: gl.RG8UI, format: gl.RG_INTEGER, type: gl.UNSIGNED_BYTE, filterable: false, unpackAlignment: 1 };
    case "r16uint":
      return { internalFormat: gl.R16UI, format: gl.RED_INTEGER, type: gl.UNSIGNED_SHORT, filterable: false, unpackAlignment: 2 };
    case "rg16uint":
      return { internalFormat: gl.RG16UI, format: gl.RG_INTEGER, type: gl.UNSIGNED_SHORT, filterable: false, unpackAlignment: 2 };
    case "rgba16uint":
      return { internalFormat: gl.RGBA16UI, format: gl.RGBA_INTEGER, type: gl.UNSIGNED_SHORT, filterable: false, unpackAlignment: 2 };
    case "rgba8unorm":
    default:
      return { internalFormat: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE, filterable: true, unpackAlignment: 4 };
  }
}

function vertexAttributeComponentCount(format: Poly3dProgramSpec["attributes"][number]["format"]): number {
  const f: string = format;
  if (f === "float32") return 1;
  if (f === "float32x2") return 2;
  if (f === "float32x3") return 3;
  return 4;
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
    failIfMajorPerformanceCaveat: false,
  });
  if (!rawGl) {
    throw new Error("Failed to acquire a WebGL 2 context on OffscreenCanvas.");
  }
  const gl: WebGL2RenderingContext = rawGl;

  // Enable float16 / float32 color buffer and anisotropic extensions up front
  const extFloatBuf = gl.getExtension("EXT_color_buffer_float");
  const extHalfFloatBuf = gl.getExtension("EXT_color_buffer_half_float");
  gl.getExtension("OES_texture_float_linear");
  const extAniso = gl.getExtension("EXT_texture_filter_anisotropic");
  const maxAniso = extAniso
    ? Math.min(8, Number(gl.getParameter(extAniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1)
    : 1;

  const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
  const rawVendor = debugExt ? String(gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) || "") : "";
  const rawRenderer = debugExt ? String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) || "") : "";
  const vendor = rawVendor || String(gl.getParameter(gl.VENDOR) || "");
  const renderer = rawRenderer || String(gl.getParameter(gl.RENDERER) || "WebGL 2");
  const platform = detectWorkerPlatform();
  const profile = classifyGpuProfile({
    platform,
    vendor,
    architecture: "webgl2",
    renderer,
    deviceMemoryGiB: detectDeviceMemoryGiB(),
  });
  const { isFallbackAdapter, hardwareAccelerated, constrainedGpu, requiresCpuReadbackPresentation } = profile;

  const hasFloat16Render = Boolean(extFloatBuf || extHalfFloatBuf);
  const maxTexSize = Math.min(8192, Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096);
  const maxCubeSize = Math.min(256, Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE)) || 64);

  // Baseline static GL state
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.STENCIL_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.SCISSOR_TEST);
  gl.colorMask(true, true, true, true);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

  let disposed = false;
  let contextLost = false;
  let pendingGpuError: string | null = null;
  const onContextLost = (event: Event): void => {
    try { event.preventDefault(); } catch {}
    contextLost = true;
    if (!disposed && typeof onDeviceLost === "function") {
      onDeviceLost("webglcontextlost");
    }
  };
  canvas.addEventListener("webglcontextlost", onContextLost);

  const stats: MutableCompositorRenderStats = createCompositorRenderStats();

  function isAlive(): boolean {
    return !disposed && !contextLost && !gl.isContextLost();
  }
  function assertAlive(stage?: string): void {
    if (!isAlive()) throw createDeviceLostError(stage);
  }
  function reportGpuError(message: string): void {
    if (pendingGpuError === null) pendingGpuError = message;
  }
  function consumeGpuError(stage = "webgl2"): void {
    if (pendingGpuError !== null) {
      const message = pendingGpuError;
      pendingGpuError = null;
      throw createFatalGpuRenderError(`WebGL 2 error (${stage}): ${message}`);
    }
  }
  async function runValidatedGpuWork<T>(label: string, fn: () => T): Promise<T> {
    assertAlive(label);
    const result = fn();
    consumeGpuError(label);
    return result;
  }

  const ledgerCtrl = createTextureLedgerController({
    getBudgetBytes: () => {
      const st = host.getState();
      return computeGpuCacheBudgetBytes({
        width: st.canvas.width,
        height: st.canvas.height,
        linear: st.document.compositor.workingSpace?.colorSpace === "linear-srgb",
        constrainedGpu,
      });
    },
  });
  const { textureLedger } = ledgerCtrl;

  // Empty VAO for attribute-less fullscreen & quad draws
  const emptyVao = gl.createVertexArray();
  if (!emptyVao) throw new Error("Failed to allocate WebGL 2 empty VAO.");

  // Cached WebGLSampler objects keyed by address modes + filter
  const glSamplerCache = new Map<string, WebGLSampler>();
  function getGlSampler(spec: PictureSamplerSpec | "linear" | "nearest" | "mip"): WebGLSampler {
    let addressModeU = "clamp-to-edge";
    let addressModeV = "clamp-to-edge";
    let filter: "linear" | "nearest" | "mipmap-linear" = "linear";
    if (spec === "nearest") {
      filter = "nearest";
    } else if (spec === "mip") {
      filter = "mipmap-linear";
    } else if (spec !== "linear") {
      const rawU = spec.addressModeU ?? spec.addressMode ?? "clamp-to-edge";
      const rawV = spec.addressModeV ?? spec.addressMode ?? "clamp-to-edge";
      addressModeU = rawU === "transparent-border" ? "clamp-to-edge" : rawU;
      addressModeV = rawV === "transparent-border" ? "clamp-to-edge" : rawV;
      filter = spec.filter ?? "linear";
    }
    const key = `${addressModeU}|${addressModeV}|${filter}`;
    let sampler = glSamplerCache.get(key);
    if (!sampler) {
      sampler = gl.createSampler()!;
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, glWrapMode(gl, addressModeU));
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, glWrapMode(gl, addressModeV));
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
      if (filter === "nearest") {
        gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      } else if (filter === "mipmap-linear") {
        gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        if (extAniso && maxAniso > 1) {
          gl.samplerParameterf(sampler, extAniso.TEXTURE_MAX_ANISOTROPY_EXT, maxAniso);
        }
      } else {
        gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      }
      glSamplerCache.set(key, sampler);
    }
    return sampler;
  }

  function applyBlendMode(mode: BlitBlendMode): void {
    if (mode === "none") {
      gl.disable(gl.BLEND);
      return;
    }
    gl.enable(gl.BLEND);
    if (mode === "add") {
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE);
    } else if (mode === "max") {
      gl.blendEquationSeparate(gl.MAX, gl.MAX);
      gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE);
    } else {
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
  }

  function makeTrackedTexture(input: {
    readonly width: number;
    readonly height: number;
    readonly format: BackendTextureFormat;
    readonly mipLevelCount?: number;
    readonly dimension?: "2d" | "3d";
    readonly depthOrArrayLayers?: number;
    readonly renderable?: boolean;
    readonly pinned?: boolean;
    readonly evict?: () => void;
    readonly data?: Uint8Array | Uint16Array | Float32Array | null;
  }): WebGl2BackendTexture {
    const dimension = input.dimension ?? "2d";
    const w = Math.max(1, Math.min(maxTexSize, input.width | 0));
    const h = Math.max(1, Math.min(maxTexSize, input.height | 0));
    const depth = Math.max(1, (input.depthOrArrayLayers ?? 1) | 0);
    const mipLevelCount = dimension === "3d" ? 1 : Math.max(1, (input.mipLevelCount ?? 1) | 0);
    const effectiveFmt: BackendTextureFormat =
      input.format === FLOAT16_FORMAT && input.renderable && !hasFloat16Render
        ? OFFSCREEN_FORMAT
        : input.format;
    const spec = mapGlFormat(gl, effectiveFmt);
    const glTarget = dimension === "3d" ? gl.TEXTURE_3D : gl.TEXTURE_2D;

    const raw = gl.createTexture();
    if (!raw) throw new Error("Failed to allocate WebGL 2 texture.");

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(glTarget, raw);
    gl.texParameteri(glTarget, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(glTarget, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (dimension === "3d") {
      gl.texParameteri(glTarget, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    }
    gl.texParameteri(
      glTarget,
      gl.TEXTURE_MIN_FILTER,
      !spec.filterable ? gl.NEAREST : (mipLevelCount > 1 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR),
    );
    gl.texParameteri(glTarget, gl.TEXTURE_MAG_FILTER, !spec.filterable ? gl.NEAREST : gl.LINEAR);
    if (spec.filterable && mipLevelCount > 1 && extAniso && maxAniso > 1) {
      gl.texParameterf(glTarget, extAniso.TEXTURE_MAX_ANISOTROPY_EXT, maxAniso);
    }
    gl.texParameteri(glTarget, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(glTarget, gl.TEXTURE_MAX_LEVEL, Math.max(0, mipLevelCount - 1));

    if (dimension === "3d") {
      gl.texStorage3D(gl.TEXTURE_3D, 1, spec.internalFormat, w, h, depth);
      if (input.data) {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, spec.unpackAlignment);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
        try {
          gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, w, h, depth, spec.format, spec.type, input.data);
        } finally {
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        }
      }
    } else {
      gl.texStorage2D(gl.TEXTURE_2D, mipLevelCount, spec.internalFormat, w, h);
      if (input.data) {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, spec.unpackAlignment);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        try {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, spec.format, spec.type, input.data);
        } finally {
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        }
      }
    }
    gl.bindTexture(glTarget, null);

    const bytes = estimateTextureBytes(w, h, effectiveFmt, mipLevelCount, depth);
    let ledger!: TextureLedgerHandle;
    const handle: WebGl2BackendTexture = {
      raw,
      glTarget,
      dimension,
      filterable: spec.filterable,
      width: w,
      height: h,
      format: effectiveFmt,
      mipLevelCount,
      bytes,
      fb: null,
      destroyed: false,
      view: null as unknown as BackendTextureView,
      renderView: null,
      ledger: null as unknown as TextureLedgerHandle,
      destroy(): void {
        if (handle.destroyed) return;
        handle.destroyed = true;
        pendingClears.delete(handle);
        ledger.remove();
        if (handle.fb) {
          try { gl.deleteFramebuffer(handle.fb); } catch {}
          handle.fb = null;
        }
        try { gl.deleteTexture(handle.raw); } catch {}
      },
    };
    const view: WebGl2TextureView = { tex: handle };
    (handle as { view: BackendTextureView }).view = view;
    ledger = textureLedger.register({
      bytes,
      pinned: input.pinned === true,
      evict: () => {
        if (input.evict) input.evict();
        else handle.destroy();
      },
    });
    (handle as { ledger: TextureLedgerHandle }).ledger = ledger;
    textureLedger.enforceBudget(ledger);
    return handle;
  }

  function createPersistentTexture(input: CreatePersistentTextureInput): BackendTexture {
    return makeTrackedTexture({
      width: input.width,
      height: input.height,
      format: input.format,
      ...(input.mipLevelCount !== undefined ? { mipLevelCount: input.mipLevelCount } : {}),
      ...(input.dimension !== undefined ? { dimension: input.dimension } : {}),
      ...(input.depthOrArrayLayers !== undefined ? { depthOrArrayLayers: input.depthOrArrayLayers } : {}),
      ...(input.renderable !== undefined ? { renderable: input.renderable } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.evict !== undefined ? { evict: input.evict } : {}),
    });
  }

  function getFramebuffer(texHandle: WebGl2BackendTexture): WebGLFramebuffer {
    if (!texHandle.fb) {
      const fb = gl.createFramebuffer();
      if (!fb) throw new Error("Failed to allocate WebGL 2 framebuffer.");
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texHandle.raw, 0);
      const status = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        try { gl.deleteFramebuffer(fb); } catch {}
        throw createFatalGpuRenderError(
          `WebGL 2 framebuffer incomplete (status=0x${status.toString(16)}) for format ${texHandle.format} (${texHandle.width}x${texHandle.height}).`,
        );
      }
      texHandle.fb = fb;
    }
    return texHandle.fb;
  }

  // Reusable native UBOs for group 0 and group 1 (tracked in GpuTextureLedger)
  const uboGroup0 = gl.createBuffer();
  const uboGroup1 = gl.createBuffer();
  if (!uboGroup0 || !uboGroup1) throw new Error("Failed to allocate WebGL 2 uniform buffers.");
  let uboGroup0Size = 256;
  let uboGroup1Size = 256;
  gl.bindBuffer(gl.UNIFORM_BUFFER, uboGroup0);
  gl.bufferData(gl.UNIFORM_BUFFER, uboGroup0Size, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.UNIFORM_BUFFER, uboGroup1);
  gl.bufferData(gl.UNIFORM_BUFFER, uboGroup1Size, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.UNIFORM_BUFFER, null);
  const uboGroup0Ledger = textureLedger.register({ bytes: uboGroup0Size, pinned: true, evict: () => {} });
  const uboGroup1Ledger = textureLedger.register({ bytes: uboGroup1Size, pinned: true, evict: () => {} });
  const padScratch = new Uint8Array(1024);

  function bindUbo(slot: 0 | 1, data: Float32Array | Uint8Array, minBytes: number): void {
    const rawBytes = data instanceof Uint8Array
      ? data
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const bytes = padToBytes(rawBytes, minBytes, padScratch);
    const needed = bytes.byteLength;
    const buf = slot === 0 ? uboGroup0 : uboGroup1;
    gl.bindBuffer(gl.UNIFORM_BUFFER, buf);
    if (slot === 0) {
      if (needed > uboGroup0Size) {
        uboGroup0Size = Math.ceil(needed / 256) * 256;
        gl.bufferData(gl.UNIFORM_BUFFER, uboGroup0Size, gl.DYNAMIC_DRAW);
        uboGroup0Ledger.resize(uboGroup0Size);
      }
    } else if (needed > uboGroup1Size) {
      uboGroup1Size = Math.ceil(needed / 256) * 256;
      gl.bufferData(gl.UNIFORM_BUFFER, uboGroup1Size, gl.DYNAMIC_DRAW);
      uboGroup1Ledger.resize(uboGroup1Size);
    }
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, bytes);
    gl.bindBufferRange(gl.UNIFORM_BUFFER, slot, buf, 0, needed);
  }

  // Reusable native VBO for poly3d
  let poly3dVbo: WebGLBuffer | null = null;
  let poly3dVboSize = 0;
  const trackedPrograms: WebGLProgram[] = [];
  const trackedPoly3dVaos: WebGLVertexArrayObject[] = [];

  // Pending lazy clears
  const pendingClears = new Map<WebGl2BackendTexture, readonly [number, number, number, number]>();

  function consumePendingClear(texHandle: WebGl2BackendTexture): readonly [number, number, number, number] | null {
    const rgba = pendingClears.get(texHandle);
    if (!rgba) return null;
    pendingClears.delete(texHandle);
    stats.fusedClearPasses += 1;
    return rgba;
  }

  function clearFramebufferHandle(texHandle: WebGl2BackendTexture, rgba: readonly [number, number, number, number]): void {
    const fb = getFramebuffer(texHandle);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb);
    gl.viewport(0, 0, texHandle.width, texHandle.height);
    gl.clearColor(rgba[0], rgba[1], rgba[2], rgba[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  }

  function flushPendingClearHandle(texHandle: WebGl2BackendTexture | null | undefined): void {
    if (!texHandle || pendingClears.size === 0) return;
    const rgba = pendingClears.get(texHandle);
    if (!rgba) return;
    pendingClears.delete(texHandle);
    if (texHandle.destroyed) return;
    clearFramebufferHandle(texHandle, rgba);
  }

  function flushPendingClear(view: BackendTextureView | null | undefined): void {
    if (view) flushPendingClearHandle(unwrapView(view).tex);
  }

  function flushAllPendingClears(): void {
    if (pendingClears.size === 0) return;
    for (const [texHandle, rgba] of [...pendingClears]) {
      pendingClears.delete(texHandle);
      if (texHandle.destroyed) continue;
      clearFramebufferHandle(texHandle, rgba);
    }
  }

  // Top-down screen backbuffer FBO (Y-flipped to default GL backbuffer on present/flush)
  let screenBackbuffer: WebGl2BackendTexture | null = null;
  let screenDirty = false;

  function acquireScreenTarget(pixelW: number, pixelH: number): RenderTarget | null {
    if (requiresCpuReadbackPresentation) return null;
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    if (!screenBackbuffer || screenBackbuffer.width !== pixelW || screenBackbuffer.height !== pixelH) {
      if (screenBackbuffer) {
        pendingClears.delete(screenBackbuffer);
        screenBackbuffer.destroy();
      }
      screenBackbuffer = makeTrackedTexture({
        width: pixelW,
        height: pixelH,
        format: OFFSCREEN_FORMAT,
        renderable: true,
        pinned: true,
      });
    }
    screenDirty = true;
    return { tex: screenBackbuffer, view: screenBackbuffer.view, format: OFFSCREEN_FORMAT, isScreen: true };
  }

  function presentScreenBackbuffer(): void {
    if (!screenDirty || !screenBackbuffer || screenBackbuffer.destroyed) return;
    screenDirty = false;
    const w = screenBackbuffer.width;
    const h = screenBackbuffer.height;
    const srcFb = getFramebuffer(screenBackbuffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.blitFramebuffer(0, h, w, 0, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  function flush(): void {
    flushAllPendingClears();
    presentScreenBackbuffer();
    gl.flush();
  }

  function discardPendingWork(): void {
    pendingClears.clear();
    screenDirty = false;
  }

  // Generic shader compilation via naga-wasm + native WebGL 2 WebGLProgram
  function compileShaderStage(stage: number, source: string, label: string): WebGLShader {
    const shader = gl.createShader(stage);
    if (!shader) throw createFatalGpuRenderError(`${label}: Failed to allocate WebGL 2 shader.`);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "unknown GLSL compile error";
      gl.deleteShader(shader);
      throw createFatalGpuRenderError(`${label}: GLSL shader compilation failed (${log.trim()})`);
    }
    return shader;
  }

  function compileGlPipeline(
    label: string,
    wgsl: string,
    vsEntry: string,
    fsEntry: string,
    blendMode: BlitBlendMode,
    headerLineCount?: number,
  ): CompiledGlPipeline {
    let translated: TranslatedGlslProgram;
    try {
      translated = translateWgslToGlsl300(wgsl, vsEntry, fsEntry);
    } catch (err) {
      const formatted = typeof (err as { readonly formatted?: unknown })?.formatted === "string"
        ? (err as { readonly formatted: string }).formatted
        : (err instanceof Error ? err.message : String(err));
      const locMatch = /wgsl:(\d+):(\d+)/u.exec(formatted);
      let locPart = "";
      if (locMatch) {
        const rawLine = Number.parseInt(locMatch[1]!, 10);
        const col = Number.parseInt(locMatch[2]!, 10);
        const userLine = headerLineCount !== undefined && rawLine > headerLineCount ? rawLine - headerLineCount : rawLine;
        locPart = `line ${Math.max(1, userLine)}:${col} `;
      }
      throw createFatalGpuRenderError(`${label}: WGSL shader compilation failed (${locPart}${formatted})`, { cause: err });
    }

    const vs = compileShaderStage(gl.VERTEX_SHADER, translated.vertexCode, `${label}:vs`);
    let fs: WebGLShader;
    try {
      fs = compileShaderStage(gl.FRAGMENT_SHADER, translated.fragmentCode, `${label}:fs`);
    } catch (err) {
      gl.deleteShader(vs);
      throw err;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      throw createFatalGpuRenderError(`${label}: Failed to allocate WebGL 2 program.`);
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) || "unknown GLSL link error";
      gl.deleteProgram(program);
      throw createFatalGpuRenderError(`${label}: GLSL program link failed (${log.trim()})`);
    }
    trackedPrograms.push(program);

    const uniformBindings: CompiledUniformBinding[] = [];
    const seenUniforms = new Set<string>();
    let group0MinBytes = 0;
    let group1MinBytes = 0;
    for (const refl of [translated.vertexReflection, translated.fragmentReflection]) {
      for (const [name, rb] of Object.entries(refl.uniforms)) {
        if (!rb || seenUniforms.has(name)) continue;
        seenUniforms.add(name);
        const idx = gl.getUniformBlockIndex(program, name);
        if (idx === gl.INVALID_INDEX) continue;
        const group: 0 | 1 = rb.group === 1 ? 1 : 0;
        gl.uniformBlockBinding(program, idx, group);
        const minByteSize = Number(gl.getActiveUniformBlockParameter(program, idx, gl.UNIFORM_BLOCK_DATA_SIZE)) || 16;
        if (group === 0) group0MinBytes = Math.max(group0MinBytes, minByteSize);
        else group1MinBytes = Math.max(group1MinBytes, minByteSize);
        uniformBindings.push({ name, group, minByteSize });
      }
    }

    const textureBindings: CompiledTextureBinding[] = [];
    gl.useProgram(program);
    let nextUnit = 0;
    for (const [name, entry] of Object.entries(translated.fragmentReflection.textures)) {
      if (!entry?.texture) continue;
      const loc = gl.getUniformLocation(program, name);
      if (loc === null) continue;
      const unit = nextUnit;
      nextUnit += 1;
      gl.uniform1i(loc, unit);
      textureBindings.push({
        name,
        binding: entry.texture.binding,
        samplerBinding: entry.sampler ? entry.sampler.binding : null,
        textureUnit: unit,
      });
    }
    gl.useProgram(null);

    return {
      program,
      blendMode,
      translated,
      uniformBindings,
      textureBindings,
      group0MinBytes,
      group1MinBytes,
    };
  }

  function compileFragmentProgram(spec: FragmentProgramSpec): BackendFragmentProgram {
    const compiled = compileGlPipeline(
      spec.label,
      spec.wgsl,
      spec.vsEntry ?? "vs_full",
      spec.fsEntry,
      spec.blend ?? "none",
      spec.headerLineCount,
    );
    const samplersByBinding = new Map<number, FragmentSamplerBindingSpec["spec"]>();
    if (spec.samplers) {
      for (const s of spec.samplers) samplersByBinding.set(s.binding, s.spec);
    }
    let progDestroyed = false;
    const prog: WebGl2FragmentProgram = {
      label: spec.label,
      format: spec.format,
      spec,
      compiled,
      samplersByBinding,
      destroy(): void {
        if (progDestroyed) return;
        progDestroyed = true;
        const idx = trackedPrograms.indexOf(compiled.program);
        if (idx >= 0) trackedPrograms.splice(idx, 1);
        if (isAlive()) {
          try { gl.deleteProgram(compiled.program); } catch {}
        }
      },
    };
    return prog;
  }

  async function compileFragmentProgramAsync(spec: FragmentProgramSpec): Promise<BackendFragmentProgram> {
    assertAlive(`compileFragmentProgramAsync:${spec.label}`);
    return compileFragmentProgram(spec);
  }

  async function compileFragmentProgramsAsync<T extends readonly FragmentProgramSpec[]>(
    specs: T,
  ): Promise<{ readonly [K in keyof T]: BackendFragmentProgram }> {
    const compiled: BackendFragmentProgram[] = [];
    for (let i = 0; i < specs.length; i += 1) {
      assertAlive("compileFragmentProgramsAsync-step");
      compiled.push(await compileFragmentProgramAsync(specs[i]!));
      if ((i & 1) === 1 && i + 1 < specs.length) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    }
    return compiled as unknown as { readonly [K in keyof T]: BackendFragmentProgram };
  }

  function compilePoly3dProgram(spec: Poly3dProgramSpec): BackendPoly3dProgram {
    const compiled = compileGlPipeline(
      spec.label,
      spec.wgsl,
      spec.vsEntry,
      spec.fsEntry,
      spec.blend,
    );
    const prog: WebGl2Poly3dProgram = {
      label: spec.label,
      format: spec.format,
      spec,
      compiled,
      vao: null,
      vaoVbo: null,
    };
    return prog;
  }

  async function compilePoly3dProgramAsync(spec: Poly3dProgramSpec): Promise<BackendPoly3dProgram> {
    assertAlive(`compilePoly3dProgramAsync:${spec.label}`);
    return compilePoly3dProgram(spec);
  }

  // Internal hardware primitive pipelines (blit2d, pack8, pack16, external video fallback)
  const blitPipeCache = new Map<BlitBlendMode, CompiledGlPipeline>();
  function getBlitPipeline(blendMode: BlitBlendMode): CompiledGlPipeline {
    let compiled = blitPipeCache.get(blendMode);
    if (!compiled) {
      compiled = compileGlPipeline(`blit:${blendMode}`, wgslBlit2dSource, "vs_blit", "fs_blit", blendMode);
      blitPipeCache.set(blendMode, compiled);
    }
    return compiled;
  }
  const pack8Pipe = compileGlPipeline("rgbaPack8", wgslRgbaPackSource, "vs_full", "fs_pack", "none");
  let pack16Pipe: CompiledGlPipeline | null = null;
  function getPack16Pipeline(): CompiledGlPipeline {
    if (!pack16Pipe) {
      pack16Pipe = compileGlPipeline("rgbaPack16", wgslRgbaPack16Source, "vs_full", "fs_pack16", "none");
    }
    return pack16Pipe;
  }
  let videoNorm2dPipe: CompiledGlPipeline | null = null;
  function getVideoNorm2dPipeline(): CompiledGlPipeline {
    if (!videoNorm2dPipe) {
      videoNorm2dPipe = compileGlPipeline("videoNorm2d:internal", wgslVideoNorm2dSource, "vs_full", "fs_video_norm", "none");
    }
    return videoNorm2dPipe;
  }

  // Empty fallback textures
  const emptyLutTex = makeTrackedTexture({
    width: 1,
    height: 1,
    depthOrArrayLayers: 1,
    dimension: "3d",
    format: FLOAT16_FORMAT,
    data: new Uint16Array([0, 0, 0, 0x3c00]),
    pinned: true,
  });
  const empty2dTex = makeTrackedTexture({
    width: 1,
    height: 1,
    format: OFFSCREEN_FORMAT,
    data: new Uint8Array([0, 0, 0, 0]),
    pinned: true,
  });
  const emptyU16Tex = makeTrackedTexture({
    width: 1,
    height: 1,
    format: "r16uint",
    data: new Uint16Array([0]),
    pinned: true,
  });

  // Pooled 2D scratch texture for uploading VideoFrame passed as `{ externalVideo }` with 1-slot intra-frame cache.
  let externalVideoScratch: WebGl2BackendTexture | null = null;
  let lastExtVideoRef: VideoFrame | null = null;
  let lastExtVideoTs: number | null = null;
  function uploadExternalVideoToScratch(vf: VideoFrame): WebGl2BackendTexture {
    const w = Math.max(1, vf.displayWidth || vf.codedWidth || 1);
    const h = Math.max(1, vf.displayHeight || vf.codedHeight || 1);
    const ts = typeof vf.timestamp === "number" ? vf.timestamp : null;
    if (
      externalVideoScratch
      && !externalVideoScratch.destroyed
      && externalVideoScratch.width === w
      && externalVideoScratch.height === h
      && lastExtVideoRef === vf
      && lastExtVideoTs === ts
    ) {
      externalVideoScratch.ledger.touch();
      textureLedger.pinForFrame(externalVideoScratch.ledger);
      return externalVideoScratch;
    }
    if (!externalVideoScratch || externalVideoScratch.width !== w || externalVideoScratch.height !== h || externalVideoScratch.destroyed) {
      if (externalVideoScratch) externalVideoScratch.destroy();
      lastExtVideoRef = null;
      lastExtVideoTs = null;
      externalVideoScratch = makeTrackedTexture({
        width: w,
        height: h,
        format: OFFSCREEN_FORMAT,
        evict: () => {
          lastExtVideoRef = null;
          lastExtVideoTs = null;
          if (externalVideoScratch) {
            const old = externalVideoScratch;
            externalVideoScratch = null;
            old.destroy();
          }
        },
      });
    } else {
      externalVideoScratch.ledger.touch();
    }
    textureLedger.pinForFrame(externalVideoScratch.ledger);
    uploadImage(externalVideoScratch, vf, { opaque: isOpaqueVideoSource(vf) });
    lastExtVideoRef = vf;
    lastExtVideoTs = ts;
    return externalVideoScratch;
  }

  // 3-slot YUV scratch ring (preserves R4.8 optimization with native WebGL 2 integer textures)
  type YuvScratchSlot = {
    y: WebGl2BackendTexture | null;
    u: WebGl2BackendTexture | null;
    v: WebGl2BackendTexture | null;
  };
  const YUV_SCRATCH_RING_SIZE = 3;
  const yuvScratchRing: YuvScratchSlot[] = Array.from({ length: YUV_SCRATCH_RING_SIZE }, () => ({
    y: null,
    u: null,
    v: null,
  }));
  let yuvScratchNextSlot = 0;
  let yuvUnalignedScratch: Uint16Array | null = null;

  function ensureYuvScratchPlane(
    slot: YuvScratchSlot,
    plane: "y" | "u" | "v",
    width: number,
    height: number,
    format: BackendTextureFormat,
  ): WebGl2BackendTexture {
    const current = slot[plane];
    if (current && !current.destroyed && current.width === width && current.height === height && current.format === format) {
      current.ledger.touch();
      textureLedger.pinForFrame(current.ledger);
      return current;
    }
    if (current) {
      current.destroy();
      slot[plane] = null;
    }
    const created = makeTrackedTexture({
      width,
      height,
      format,
      evict: () => {
        if (slot[plane] === created) {
          slot[plane] = null;
          created.destroy();
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    slot[plane] = created;
    return created;
  }

  function uploadYuvPlaneToGl(
    tex: WebGl2BackendTexture,
    buffer: Uint8Array,
    offset: number,
    stride: number,
    width: number,
    height: number,
    bytesPerSample: 1 | 2,
    biplanar: boolean,
  ): void {
    const glFormat = biplanar ? gl.RG_INTEGER : gl.RED_INTEGER;
    const glType = bytesPerSample === 2 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE;
    const pixelBytes = bytesPerSample * (biplanar ? 2 : 1);
    const rowLength = Math.floor(stride / pixelBytes);
    const totalBytes = stride * height;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex.raw);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowLength);
    try {
      if (bytesPerSample === 1) {
        const view = buffer.subarray(offset, offset + totalBytes);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, glFormat, glType, view);
      } else {
        const byteOff = buffer.byteOffset + offset;
        const count = totalBytes >> 1;
        let u16: Uint16Array;
        if ((byteOff & 1) === 0) {
          u16 = new Uint16Array(buffer.buffer, byteOff, count);
        } else {
          if (!yuvUnalignedScratch || yuvUnalignedScratch.length < count) {
            yuvUnalignedScratch = new Uint16Array(count);
          }
          new Uint8Array(yuvUnalignedScratch.buffer, 0, count * 2).set(buffer.subarray(offset, offset + count * 2));
          u16 = yuvUnalignedScratch.subarray(0, count);
        }
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, glFormat, glType, u16);
      }
    } finally {
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }

  function uploadPlanarYuv(yuv: PlanarYuvFrame): {
    readonly yView: BackendTextureView;
    readonly uView: BackendTextureView;
    readonly vView: BackendTextureView;
  } {
    const planeY = yuv.planes[0];
    const planeU = yuv.planes[1];
    if (!planeY || !planeU) {
      return { yView: emptyU16Tex.view, uView: emptyU16Tex.view, vView: emptyU16Tex.view };
    }
    const yFmt: BackendTextureFormat = yuv.bytesPerSample === 2 ? "r16uint" : "r8uint";
    const uFmt: BackendTextureFormat = yuv.biplanar
      ? (yuv.bytesPerSample === 2 ? "rg16uint" : "rg8uint")
      : (yuv.bytesPerSample === 2 ? "r16uint" : "r8uint");
    const slot = yuvScratchRing[yuvScratchNextSlot % YUV_SCRATCH_RING_SIZE]!;
    yuvScratchNextSlot = (yuvScratchNextSlot + 1) % YUV_SCRATCH_RING_SIZE;

    const planeTexY = ensureYuvScratchPlane(slot, "y", yuv.width, yuv.height, yFmt);
    const planeTexU = ensureYuvScratchPlane(slot, "u", yuv.chromaWidth, yuv.chromaHeight, uFmt);
    uploadYuvPlaneToGl(planeTexY, yuv.buffer, planeY.offset, planeY.stride, yuv.width, yuv.height, yuv.bytesPerSample, false);
    uploadYuvPlaneToGl(planeTexU, yuv.buffer, planeU.offset, planeU.stride, yuv.chromaWidth, yuv.chromaHeight, yuv.bytesPerSample, yuv.biplanar);

    let vView = emptyU16Tex.view;
    if (!yuv.biplanar) {
      const planeV = yuv.planes[2];
      if (planeV) {
        const planeTexV = ensureYuvScratchPlane(slot, "v", yuv.chromaWidth, yuv.chromaHeight, yFmt);
        uploadYuvPlaneToGl(planeTexV, yuv.buffer, planeV.offset, planeV.stride, yuv.chromaWidth, yuv.chromaHeight, yuv.bytesPerSample, false);
        vView = planeTexV.view;
      }
    }
    return { yView: planeTexY.view, uView: planeTexU.view, vView };
  }

  function uploadImage(
    tex: BackendTexture,
    source: VideoSourceLike,
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void {
    const texHandle = unwrapTex(tex);
    const opaque = opts?.opaque === true;
    const premultiplied = opts?.premultiplied === true;
    const needsPremul = !opaque && !premultiplied;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texHandle.raw);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, needsPremul ? 1 : 0);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    try {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        tex.width,
        tex.height,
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
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }

  function uploadFloatData(tex: BackendTexture, data: Float32Array): void {
    const texHandle = unwrapTex(tex);
    const glFormat = tex.format === "rgba32float" ? gl.RGBA : tex.format === "rg32float" ? gl.RG : gl.RED;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texHandle.raw);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, tex.width, tex.height, glFormat, gl.FLOAT, data);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  function uploadRgba16Data(tex: BackendTexture, data: Uint16Array): void {
    const texHandle = unwrapTex(tex);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texHandle.raw);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    try {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, tex.width, tex.height, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, data);
    } finally {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }

  function uploadLut3dData(tex: BackendTexture, size: number, rgba16fData: Uint16Array): void {
    const texHandle = unwrapTex(tex);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, texHandle.raw);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
    try {
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, size, size, size, gl.RGBA, gl.HALF_FLOAT, rgba16fData);
    } finally {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.bindTexture(gl.TEXTURE_3D, null);
    }
  }

  function extractTexHandle(target: CompositorSurface | BackendTexture): WebGl2BackendTexture | null {
    if ("tex" in target) return target.tex ? unwrapTex(target.tex) : null;
    return unwrapTex(target);
  }

  function generateMipmaps(target: CompositorSurface | BackendTexture): void {
    const texHandle = extractTexHandle(target);
    if (!texHandle || texHandle.mipLevelCount <= 1 || !isAlive()) return;
    flushPendingClearHandle(texHandle);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texHandle.raw);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, Math.max(0, texHandle.mipLevelCount - 1));
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  function copySurface(src: CompositorSurface | BackendTexture, dst: CompositorSurface | BackendTexture): void {
    const srcHandle = extractTexHandle(src);
    const dstHandle = extractTexHandle(dst);
    if (!srcHandle || !dstHandle) return;
    flushPendingClearHandle(srcHandle);
    pendingClears.delete(dstHandle);
    const w = Math.min(srcHandle.width, dstHandle.width);
    const h = Math.min(srcHandle.height, dstHandle.height);
    const srcFb = getFramebuffer(srcHandle);
    const dstFb = getFramebuffer(dstHandle);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstFb);
    gl.disable(gl.SCISSOR_TEST);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  }

  function clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void {
    const h = unwrapView(target.view).tex;
    if (h === screenBackbuffer) screenDirty = true;
    pendingClears.set(h, [rgba[0], rgba[1], rgba[2], rgba[3]]);
  }

  const surfacePool = createSurfacePool({
    maxTexSize,
    hasFloat16Render,
    textureLedger,
    ledgerCtrl,
    stats,
    isAlive,
    assertAlive,
    createSurfaceTexture: ({ width, height, format, mipLevelCount, evict }) =>
      makeTrackedTexture({
        width,
        height,
        format,
        mipLevelCount,
        renderable: true,
        pinned: true,
        evict,
      }),
    onBeforeRelease: surface => {
      if (surface.tex) pendingClears.delete(unwrapTex(surface.tex));
    },
    onBeforeClear: () => {
      pendingClears.clear();
    },
  });
  const { acquireSurface, releaseSurface, clearSurfacePool, beginFrame, endFrame: endSurfaceFrame } = surfacePool;
  function endFrame(): void {
    lastExtVideoRef = null;
    lastExtVideoTs = null;
    endSurfaceFrame();
  }

  // Core native WebGL 2 draw helper (binds FBO, program, UBOs, textures + samplers, VAO, draws, unbinds)
  function drawCompiled(
    compiled: CompiledGlPipeline,
    targetHandle: WebGl2BackendTexture,
    targetW: number,
    targetH: number,
    clearColor: readonly [number, number, number, number] | false,
    uniforms0: Float32Array | Uint8Array | null,
    uniforms1: Float32Array | Uint8Array | null,
    texturesByBinding: ReadonlyMap<number, WebGl2BackendTexture>,
    samplerForUnit: ((tb: CompiledTextureBinding) => WebGLSampler | null) | null,
    vertexCount: number,
    firstVertex = 0,
    vao: WebGLVertexArrayObject = emptyVao,
  ): void {
    if (targetHandle === screenBackbuffer) screenDirty = true;
    const fb = getFramebuffer(targetHandle);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb);
    gl.viewport(0, 0, targetW, targetH);
    if (clearColor) {
      gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    applyBlendMode(compiled.blendMode);
    gl.useProgram(compiled.program);

    if (compiled.group0MinBytes > 0 && uniforms0) {
      bindUbo(0, uniforms0, compiled.group0MinBytes);
    }
    if (compiled.group1MinBytes > 0 && uniforms1) {
      bindUbo(1, uniforms1, compiled.group1MinBytes);
    }

    const boundUnits: { readonly unit: number; readonly target: number; readonly hadSampler: boolean }[] = [];
    for (let i = 0; i < compiled.textureBindings.length; i += 1) {
      const tb = compiled.textureBindings[i]!;
      const texHandle = texturesByBinding.get(tb.binding);
      if (!texHandle) {
        throw new Error(`Missing WebGL 2 texture binding @binding(${tb.binding}) for ${tb.name}`);
      }
      gl.activeTexture(gl.TEXTURE0 + tb.textureUnit);
      gl.bindTexture(texHandle.glTarget, texHandle.raw);
      const glSamp = samplerForUnit ? samplerForUnit(tb) : null;
      if (glSamp) {
        gl.bindSampler(tb.textureUnit, glSamp);
      }
      boundUnits.push({ unit: tb.textureUnit, target: texHandle.glTarget, hadSampler: glSamp !== null });
    }

    try {
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, firstVertex, vertexCount);
    } finally {
      gl.bindVertexArray(null);
      for (let i = 0; i < boundUnits.length; i += 1) {
        const b = boundUnits[i]!;
        gl.activeTexture(gl.TEXTURE0 + b.unit);
        gl.bindTexture(b.target, null);
        if (b.hadSampler) gl.bindSampler(b.unit, null);
      }
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    }
  }

  function runFragmentPass(input: RunFragmentPassInput): void {
    const prog = input.program as WebGl2FragmentProgram;
    const texMap = new Map<number, WebGl2BackendTexture>();
    for (const tb of input.textures) {
      if ("externalVideo" in tb) {
        const scratch = uploadExternalVideoToScratch(tb.externalVideo);
        texMap.set(tb.binding, scratch);
      } else {
        const th = unwrapView(tb.view).tex;
        flushPendingClearHandle(th);
        texMap.set(tb.binding, th);
      }
    }
    const u0 = prog.spec.hasUniform0 ? (input.uniforms0 ?? new Float32Array(4)) : null;
    const u1 = prog.spec.hasUniform1 ? (input.uniforms1 ?? new Uint8Array(16)) : null;
    const dstHandle = unwrapView(input.target.view).tex;
    let clearColor: readonly [number, number, number, number] | false = false;
    if (input.clear) {
      pendingClears.delete(dstHandle);
      clearColor = input.clear;
    } else if (input.consumePendingClear) {
      clearColor = consumePendingClear(dstHandle) ?? false;
    } else {
      flushPendingClearHandle(dstHandle);
    }
    const samplerForUnit = prog.samplersByBinding.size > 0
      ? (tb: CompiledTextureBinding): WebGLSampler | null => {
          if (tb.samplerBinding === null) return null;
          const spec = prog.samplersByBinding.get(tb.samplerBinding);
          return spec ? getGlSampler(spec) : null;
        }
      : null;
    drawCompiled(prog.compiled, dstHandle, input.width, input.height, clearColor, u0, u1, texMap, samplerForUnit, 3);
  }

  function ensurePoly3dVao(prog: WebGl2Poly3dProgram, vbo: WebGLBuffer): WebGLVertexArrayObject {
    if (prog.vao && prog.vaoVbo === vbo) return prog.vao;
    if (prog.vao) {
      try { gl.deleteVertexArray(prog.vao); } catch {}
      prog.vao = null;
      prog.vaoVbo = null;
    }
    const vao = gl.createVertexArray();
    if (!vao) throw new Error("Failed to allocate WebGL 2 poly3d VAO.");
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    const stride = prog.spec.vertexStrideFloats * 4;
    for (const attr of prog.spec.attributes) {
      gl.enableVertexAttribArray(attr.shaderLocation);
      gl.vertexAttribPointer(
        attr.shaderLocation,
        vertexAttributeComponentCount(attr.format),
        gl.FLOAT,
        false,
        stride,
        attr.offsetFloats * 4,
      );
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    prog.vao = vao;
    prog.vaoVbo = vbo;
    trackedPoly3dVaos.push(vao);
    return vao;
  }

  function drawPoly3d(input: DrawPoly3dInput): void {
    const prog = input.program as WebGl2Poly3dProgram;
    if (input.items.length === 0) return;
    for (const item of input.items) {
      flushPendingClearHandle(unwrapView(item.texture).tex);
    }
    const vertBytes = new Uint8Array(input.vertices.buffer, input.vertices.byteOffset, input.vertices.byteLength);
    if (!poly3dVbo || poly3dVboSize < vertBytes.byteLength) {
      if (poly3dVbo) { try { gl.deleteBuffer(poly3dVbo); } catch {} }
      poly3dVboSize = Math.max(4096, Math.ceil(vertBytes.byteLength / 4096) * 4096);
      poly3dVbo = gl.createBuffer();
      if (!poly3dVbo) throw new Error("Failed to allocate WebGL 2 poly3d VBO.");
      gl.bindBuffer(gl.ARRAY_BUFFER, poly3dVbo);
      gl.bufferData(gl.ARRAY_BUFFER, poly3dVboSize, gl.STREAM_DRAW);
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, poly3dVbo);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertBytes);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    const vao = ensurePoly3dVao(prog, poly3dVbo);

    const dstHandle = unwrapView(input.target.view).tex;
    let firstClear: readonly [number, number, number, number] | false = false;
    if (input.clear) {
      pendingClears.delete(dstHandle);
      firstClear = input.clear;
    } else if (input.consumePendingClear) {
      firstClear = consumePendingClear(dstHandle) ?? false;
    } else {
      flushPendingClearHandle(dstHandle);
    }
    const mipSamp = getGlSampler("mip");
    const samplerForUnit = (tb: CompiledTextureBinding): WebGLSampler | null =>
      tb.samplerBinding !== null ? mipSamp : null;
    const texMap = new Map<number, WebGl2BackendTexture>();
    for (let i = 0; i < input.items.length; i += 1) {
      const item = input.items[i]!;
      texMap.set(2, unwrapView(item.texture).tex);
      drawCompiled(
        prog.compiled,
        dstHandle,
        input.width,
        input.height,
        i === 0 ? firstClear : false,
        item.uniforms,
        null,
        texMap,
        samplerForUnit,
        item.vertCount,
        item.firstVert,
        vao,
      );
    }
  }

  const blitU = new Float32Array(36);
  const packU = new Float32Array(8);
  const extMatU = new Float32Array(36);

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
    nearest = false,
  ): void {
    const isExternal = externalSource !== null;
    packBlitQuadUniforms(blitU, {
      targetRegion,
      targetW,
      targetH,
      quadRect,
      worldMatrix,
      opacity,
      clipRect,
      clipRadius,
      blendMode,
      uvRect,
      uvRot,
      externalSource,
      backendKind: "webgl2",
      platform,
    });

    let srcHandle: WebGl2BackendTexture;
    if (isExternal) {
      srcHandle = uploadExternalVideoToScratch(externalSource);
    } else {
      srcHandle = unwrapView(srcView!).tex;
      flushPendingClearHandle(srcHandle);
    }
    const dstHandle = unwrapView(target.view).tex;
    const clearColor = consumePendingClear(dstHandle) ?? false;
    const compiled = getBlitPipeline(blendMode);
    const texMap = new Map<number, WebGl2BackendTexture>([[2, srcHandle]]);
    const chosenSampler = nearest ? getGlSampler("nearest") : (isExternal ? getGlSampler("linear") : getGlSampler("mip"));
    drawCompiled(
      compiled,
      dstHandle,
      targetW,
      targetH,
      clearColor,
      blitU,
      null,
      texMap,
      tb => (tb.samplerBinding !== null ? chosenSampler : null),
      6,
    );
  }

  function runInternalPack(
    dstHandle: WebGl2BackendTexture,
    dstW: number,
    dstH: number,
    srcHandle: WebGl2BackendTexture,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
    displayTransform: number,
    ditherStep: number,
    bitDepth: 8 | 16 = 8,
  ): void {
    packInternalPackUniforms(packU, bgRgba, alphaMode, encodeSrgb, displayTransform, ditherStep);
    flushPendingClearHandle(srcHandle);
    pendingClears.delete(dstHandle);
    const pipe = bitDepth === 16 ? getPack16Pipeline() : pack8Pipe;
    const texMap = new Map<number, WebGl2BackendTexture>([[1, srcHandle]]);
    drawCompiled(pipe, dstHandle, dstW, dstH, [0, 0, 0, 0], packU, null, texMap, null, 3);
  }

  // Double-buffered PBO readback slots (Sink B: both 8-bit rgba8 and 16-bit rgba64le)
  let packSurf8: WebGl2BackendTexture | null = null;
  let packSurf16: WebGl2BackendTexture | null = null;
  let readbackU32Scratch: Uint32Array | null = null;
  const readbackSlots: [ReadbackSlot, ReadbackSlot] = [
    { pbo: null, sync: null, byteLength: 0, width: 0, height: 0, bitDepth: 8, pending: false, ledger: null },
    { pbo: null, sync: null, byteLength: 0, width: 0, height: 0, bitDepth: 8, pending: false, ledger: null },
  ];

  function ensurePackSurf(width: number, height: number, bitDepth: 8 | 16): WebGl2BackendTexture {
    const cur = bitDepth === 16 ? packSurf16 : packSurf8;
    if (cur && !cur.destroyed && cur.width === width && cur.height === height) {
      cur.ledger.touch();
      textureLedger.pinForFrame(cur.ledger);
      return cur;
    }
    if (cur) cur.destroy();
    const created = makeTrackedTexture({
      width,
      height,
      format: bitDepth === 16 ? "rgba16uint" : OFFSCREEN_FORMAT,
      renderable: true,
      evict: () => {
        if (bitDepth === 16 && packSurf16 === created) {
          packSurf16 = null;
          created.destroy();
        } else if (bitDepth === 8 && packSurf8 === created) {
          packSurf8 = null;
          created.destroy();
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    if (bitDepth === 16) packSurf16 = created;
    else packSurf8 = created;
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
    slot.ledger?.setPinned(false);
  }

  function startPackedReadback(slotIndex: 0 | 1, srcView: BackendTextureView, params: PackedReadbackParams): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error("Invalid readback slot " + slotIndex);
    discardPackedSlot(slotIndex);
    const { width, height, bgRgba, alphaMode, encodeSrgb, displayTransform, bitDepth, ditherStep } = params;
    const packDst = ensurePackSurf(width, height, bitDepth);
    runInternalPack(
      packDst,
      width,
      height,
      unwrapView(srcView).tex,
      bgRgba,
      alphaMode,
      encodeSrgb,
      displayTransform,
      ditherStep,
      bitDepth,
    );
    // OpenGL ES 3.0 / WebGL 2 guarantees `(RGBA_INTEGER, UNSIGNED_INT)` (16 B/px) for integer FBO readPixels.
    const pboBytes = bitDepth === 16 ? width * height * 16 : width * height * 4;
    if (!slot.pbo || slot.byteLength < pboBytes) {
      if (slot.pbo) {
        slot.ledger?.remove();
        slot.ledger = null;
        try { gl.deleteBuffer(slot.pbo); } catch {}
      }
      slot.pbo = gl.createBuffer();
      if (!slot.pbo) throw new Error("Failed to create WebGL 2 PIXEL_PACK_BUFFER.");
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, pboBytes, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      slot.byteLength = pboBytes;
      slot.ledger = textureLedger.register({
        bytes: pboBytes,
        pinned: true,
        evict: () => {
          if (!slot.pending && slot.pbo) {
            try { gl.deleteBuffer(slot.pbo); } catch {}
            slot.pbo = null;
            slot.byteLength = 0;
            slot.ledger = null;
          }
        },
      });
    } else {
      slot.ledger?.setPinned(true);
      slot.ledger?.touch();
    }
    textureLedger.pinForFrame(slot.ledger);
    slot.width = width;
    slot.height = height;
    slot.bitDepth = bitDepth;
    flushAllPendingClears();
    presentScreenBackbuffer();
    const fb = getFramebuffer(packDst);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    if (bitDepth === 16) {
      gl.readPixels(0, 0, width, height, gl.RGBA_INTEGER, gl.UNSIGNED_INT, 0);
    } else {
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    slot.pending = true;
    assertAlive("startPackedReadback");
  }

  let fenceChannel: MessageChannel | null = null;
  let fenceResolve: (() => void) | null = null;
  function yieldFenceMacrotask(fast: boolean): Promise<void> {
    if (fast && typeof MessageChannel === "function") {
      if (!fenceChannel) {
        fenceChannel = new MessageChannel();
        fenceChannel.port1.onmessage = () => {
          const cb = fenceResolve;
          fenceResolve = null;
          cb?.();
        };
      }
      return new Promise<void>(resolve => {
        fenceResolve = resolve;
        fenceChannel!.port2.postMessage(0);
      });
    }
    return new Promise<void>(resolve => setTimeout(resolve, fast ? 0 : 1));
  }

  async function waitSyncObject(sync: WebGLSync, signal?: AbortSignal): Promise<void> {
    let spins = 0;
    while (true) {
      signal?.throwIfAborted();
      assertAlive("readPackedSlot-wait");
      const status = gl.clientWaitSync(sync, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) return;
      if (status === gl.WAIT_FAILED) return;
      spins += 1;
      await yieldFenceMacrotask(spins <= 8);
    }
  }

  async function readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number> {
    const slot = readbackSlots[slotIndex];
    if (!slot || !slot.pbo || !slot.pending) throw new Error("Readback slot " + slotIndex + " has no pending readback.");
    const packedBytes = slot.width * slot.height * (slot.bitDepth === 16 ? 8 : 4);
    if (dst.byteLength < packedBytes) throw new Error("Readback destination buffer too small.");
    const sync = slot.sync;
    try {
      if (sync) {
        await host.waitForFrame(waitSyncObject(sync, signal), signal);
      }
      assertAlive("readPackedSlot");
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
      if (slot.bitDepth === 16) {
        const elemCount = slot.width * slot.height * 4;
        if (!readbackU32Scratch || readbackU32Scratch.length < elemCount) {
          readbackU32Scratch = new Uint32Array(elemCount);
        }
        const u32 = readbackU32Scratch.subarray(0, elemCount);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, u32, 0, elemCount);
        const u16 = new Uint16Array(dst.buffer, dst.byteOffset, elemCount);
        for (let i = 0; i < elemCount; i += 1) {
          u16[i] = u32[i]!;
        }
      } else {
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst, 0, packedBytes);
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return packedBytes;
    } finally {
      discardPackedSlot(slotIndex);
    }
  }

  // Headless Linux SwiftShader 2D readback presentation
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

  function readTexToReadbackCanvas(tex: WebGl2BackendTexture, w: number, h: number, unpremultiply: boolean): void {
    assertAlive("presentTextureViaReadback");
    flushAllPendingClears();
    ensureReadbackCanvas(w, h);
    const out = readbackImageData!.data;
    const fb = getFramebuffer(tex);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    if (unpremultiply) unpremultiplyRgbaBytesInPlace(out);
    readbackCtx!.putImageData(readbackImageData!, 0, 0);
  }

  async function presentSurface(surf: CompositorSurface, opts: PresentSurfaceOptions): Promise<void> {
    const { width, height, region, bgRgba, workingBgRgba, rootIsLinear, straightAlpha, displayTransform, ditherStep8 } = opts;
    const finishToTarget = (destTarget: RenderTarget): void => {
      if (rootIsLinear) {
        runInternalPack(
          unwrapView(destTarget.view).tex,
          width,
          height,
          unwrapView(surf.view!).tex,
          workingBgRgba,
          straightAlpha ? 2 : 0,
          true,
          displayTransform,
          ditherStep8,
          8,
        );
      } else {
        clearTarget(destTarget, bgRgba);
        drawQuad(destTarget, region, width, height, surf.view!, region, mat4Identity(), 1, null, 0);
      }
    };
    if (requiresCpuReadbackPresentation) {
      const presentSurf = acquireSurface(width, height, region);
      try {
        finishToTarget(surfTarget(presentSurf));
        readTexToReadbackCanvas(unwrapTex(presentSurf.tex!), width, height, straightAlpha);
      } finally {
        releaseSurface(presentSurf);
      }
      return;
    }
    const screenTarget = acquireScreenTarget(width, height)!;
    finishToTarget(screenTarget);
    presentScreenBackbuffer();
  }

  let externalUploadTex: WebGl2BackendTexture | null = null;
  function presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity = 1): boolean {
    assertAlive("presentExternalSource-enter");
    if (!source) return false;
    const { width: srcW, height: srcH } = extractMediaSourceDimensions(source);
    if (srcW <= 0 || srcH <= 0) return false;
    const state = host.getState();
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
    const { pixelW, pixelH } = computeRootOutputDimensions(canvasW, canvasH, outputDensity);
    if (requiresCpuReadbackPresentation) {
      ensureReadbackCanvas(pixelW, pixelH);
      readbackCtx!.globalCompositeOperation = "copy";
      readbackCtx!.drawImage(source as CanvasImageSource, 0, 0, pixelW, pixelH);
      return true;
    }
    const screenTarget = acquireScreenTarget(pixelW, pixelH)!;
    const canvasRegion: PictureRect = { x: 0, y: 0, width: canvasW, height: canvasH };
    clearTarget(screenTarget, [0, 0, 0, 0]);
    if (!externalUploadTex || externalUploadTex.width !== srcW || externalUploadTex.height !== srcH || externalUploadTex.destroyed) {
      if (externalUploadTex) externalUploadTex.destroy();
      externalUploadTex = makeTrackedTexture({
        width: srcW,
        height: srcH,
        format: OFFSCREEN_FORMAT,
        evict: () => {
          if (externalUploadTex) {
            const old = externalUploadTex;
            externalUploadTex = null;
            old.destroy();
          }
        },
      });
    } else {
      externalUploadTex.ledger.touch();
    }
    externalUploadTex.ledger.setPinned(true);
    try {
      uploadImage(externalUploadTex, source as VideoSourceLike, { opaque: isOpaqueVideoSource(source) });
      drawQuad(screenTarget, canvasRegion, pixelW, pixelH, externalUploadTex.view, canvasRegion, mat4Identity(), 1, null, 0, "none");
      flush();
    } finally {
      externalUploadTex.ledger.setPinned(false);
    }
    assertAlive("presentExternalSource-commit");
    return true;
  }

  // Canvas-input materialization (`context.input(name)`)
  const canvasInputCanvases = new Map<string, CanvasInputEntry>();
  function invalidateCanvasInputs(ownerNodeId?: string): void {
    if (ownerNodeId === undefined) {
      for (const e of canvasInputCanvases.values()) {
        e.canvas.width = 0;
        e.canvas.height = 0;
      }
      canvasInputCanvases.clear();
      return;
    }
    for (const [k, e] of [...canvasInputCanvases]) {
      if (e.ownerNodeId !== ownerNodeId) continue;
      canvasInputCanvases.delete(k);
      e.canvas.width = 0;
      e.canvas.height = 0;
    }
  }

  function materializeExternalToSurface8(surf: CompositorSurface): CompositorSurface {
    const out = acquireSurface(surf.width, surf.height, surf.region, OFFSCREEN_FORMAT, false);
    const scratch = uploadExternalVideoToScratch(surf.externalSource!);
    packExternalMaterializeUniforms(extMatU, surf.uvRot, surf.externalSource, "webgl2", platform);
    const pipe = getVideoNorm2dPipeline();
    const texMap = new Map<number, WebGl2BackendTexture>([[2, scratch]]);
    const linSamp = getGlSampler("linear");
    drawCompiled(pipe, unwrapTex(out.tex!), out.width, out.height, [0, 0, 0, 0], extMatU, null, texMap, tb => (tb.samplerBinding !== null ? linSamp : null), 3);
    return out;
  }

  let inputPbo: WebGLBuffer | null = null;
  let inputPboBytes = 0;
  let inputPboLedger: TextureLedgerHandle | null = null;

  async function materializeSurfaceToCanvas(
    key: string,
    ownerNodeId: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    signal?: AbortSignal,
  ): Promise<OffscreenCanvas> {
    assertAlive("materializeSurfaceToCanvas-enter");
    stats.canvasInputCpuReadbacks += 1;
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);
    let owned: CompositorSurface | null = null;
    const srcSurf = surface.externalSource ? (owned = materializeExternalToSurface8(surface)) : surface;
    const unpacked = acquireSurface(width, height, srcSurf.region, OFFSCREEN_FORMAT);
    let entry = canvasInputCanvases.get(key);
    if (!entry) {
      const c = new OffscreenCanvas(width, height);
      entry = { ownerNodeId, canvas: c, ctx: c.getContext("2d", { willReadFrequently: true })!, imageData: null, width: 0, height: 0 };
      canvasInputCanvases.set(key, entry);
    }
    entry.ownerNodeId = ownerNodeId;
    const byteLength = width * height * 4;
    if (!inputPbo || inputPboBytes < byteLength) {
      if (inputPbo) {
        inputPboLedger?.remove();
        inputPboLedger = null;
        try { gl.deleteBuffer(inputPbo); } catch {}
      }
      inputPbo = gl.createBuffer();
      if (!inputPbo) throw new Error("Failed to create WebGL 2 canvas-input PIXEL_PACK_BUFFER.");
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, inputPbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      inputPboBytes = byteLength;
      inputPboLedger = textureLedger.register({
        bytes: byteLength,
        pinned: true,
        evict: () => {
          if (inputPbo) {
            try { gl.deleteBuffer(inputPbo); } catch {}
            inputPbo = null;
            inputPboBytes = 0;
            inputPboLedger = null;
          }
        },
      });
    } else {
      inputPboLedger?.setPinned(true);
      inputPboLedger?.touch();
    }
    textureLedger.pinForFrame(inputPboLedger);
    let sync: WebGLSync | null = null;
    try {
      runInternalPack(unwrapTex(unpacked.tex!), width, height, unwrapView(srcSurf.view!).tex, [0, 0, 0, 0], 1, encodeSrgb, 0, 0, 8);
      flushAllPendingClears();
      if (entry.width !== width || entry.height !== height || !entry.imageData) {
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.width = width;
        entry.height = height;
        entry.imageData = entry.ctx.createImageData(width, height);
      }
      const fb = getFramebuffer(unwrapTex(unpacked.tex!));
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, inputPbo);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      if (sync) {
        await host.waitForFrame(waitSyncObject(sync, signal), signal);
      }
      assertAlive("materializeSurfaceToCanvas-readback");
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, inputPbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, entry.imageData.data, 0, byteLength);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      entry.ctx.putImageData(entry.imageData, 0, 0);
      return entry.canvas;
    } finally {
      if (sync) { try { gl.deleteSync(sync); } catch {} }
      inputPboLedger?.setPinned(false);
      releaseSurface(unpacked);
      if (owned) releaseSurface(owned);
    }
  }

  function getOutputCanvas(): OffscreenCanvas {
    return requiresCpuReadbackPresentation && readbackCanvas ? readbackCanvas : canvas;
  }

  function isCpuReadbackOutput(): boolean {
    return Boolean(requiresCpuReadbackPresentation && readbackCanvas);
  }

  async function waitSubmittedWorkDone(): Promise<void> {
    flush();
    gl.finish();
    consumeGpuError("waitSubmittedWorkDone");
  }

  function resetRenderStats(): void {
    resetCompositorRenderStats(stats);
  }

  function getRenderStats(): CompositorRenderStats {
    return { ...stats };
  }

  function getGpuInfo(): GpuInfo {
    return {
      backend: "webgl2",
      ...(options?.backendReason ? { backendReason: options.backendReason } : {}),
      vendor,
      architecture: "webgl2",
      renderer,
      hardwareAccelerated,
      isFallbackAdapter,
      constrainedGpu,
      requiresCpuReadbackPresentation,
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    canvas.removeEventListener("webglcontextlost", onContextLost);
    pendingClears.clear();
    invalidateCanvasInputs();
    for (const slot of readbackSlots) {
      if (slot.sync) { try { gl.deleteSync(slot.sync); } catch {} slot.sync = null; }
      slot.ledger?.remove();
      slot.ledger = null;
      if (slot.pbo) { try { gl.deleteBuffer(slot.pbo); } catch {} slot.pbo = null; }
      slot.pending = false;
      slot.byteLength = 0;
    }
    if (packSurf8) { packSurf8.destroy(); packSurf8 = null; }
    if (packSurf16) { packSurf16.destroy(); packSurf16 = null; }
    if (screenBackbuffer) { screenBackbuffer.destroy(); screenBackbuffer = null; }
    if (externalUploadTex) { externalUploadTex.destroy(); externalUploadTex = null; }
    if (externalVideoScratch) { externalVideoScratch.destroy(); externalVideoScratch = null; }
    for (const slot of yuvScratchRing) {
      if (slot.y) { slot.y.destroy(); slot.y = null; }
      if (slot.u) { slot.u.destroy(); slot.u = null; }
      if (slot.v) { slot.v.destroy(); slot.v = null; }
    }
    surfacePool.dispose();
    emptyLutTex.destroy();
    empty2dTex.destroy();
    emptyU16Tex.destroy();
    for (const samp of glSamplerCache.values()) {
      try { gl.deleteSampler(samp); } catch {}
    }
    glSamplerCache.clear();
    for (const vao of trackedPoly3dVaos.splice(0)) {
      try { gl.deleteVertexArray(vao); } catch {}
    }
    try { gl.deleteVertexArray(emptyVao); } catch {}
    if (fenceChannel) {
      try { fenceChannel.port1.close(); } catch {}
      try { fenceChannel.port2.close(); } catch {}
      fenceChannel = null;
      fenceResolve = null;
    }
    if (inputPbo) {
      inputPboLedger?.remove();
      inputPboLedger = null;
      try { gl.deleteBuffer(inputPbo); } catch {}
      inputPbo = null;
      inputPboBytes = 0;
    }
    lastExtVideoRef = null;
    lastExtVideoTs = null;
    if (poly3dVbo) { try { gl.deleteBuffer(poly3dVbo); } catch {} poly3dVbo = null; }
    uboGroup0Ledger.remove();
    uboGroup1Ledger.remove();
    try { gl.deleteBuffer(uboGroup0); } catch {}
    try { gl.deleteBuffer(uboGroup1); } catch {}
    for (const p of trackedPrograms.splice(0)) {
      try { gl.deleteProgram(p); } catch {}
    }
    blitPipeCache.clear();
    pack16Pipe = null;
    videoNorm2dPipe = null;
    readbackCanvas = null;
    readbackCtx = null;
    readbackImageData = null;
    readbackU32Scratch = null;
    yuvUnalignedScratch = null;
    ledgerCtrl.clearAllLedgerState();
    try {
      const loseExt = gl.getExtension("WEBGL_lose_context");
      loseExt?.loseContext();
    } catch {}
  }

  // Pre-warm hot blit pipelines
  getBlitPipeline("over");
  getBlitPipeline("none");

  const backend: CompositorBackend = {
    kind: "webgl2",
    presentationFormat: OFFSCREEN_FORMAT,
    maxTexSize,
    maxCubeSize,
    hasFloat16Render,
    canRenderDirectToScreen: !requiresCpuReadbackPresentation,
    textureLedger,
    empty2dView: empty2dTex.view,
    emptyLutView: emptyLutTex.view,
    emptyU16View: emptyU16Tex.view,
    stats,
    currentFrameProvisional: false,

    isAlive,
    assertAlive,
    reportGpuError,
    consumeGpuError,
    runValidatedGpuWork,
    beginFrame,
    endFrame,
    flush,
    discardPendingWork,
    waitSubmittedWorkDone,
    getGpuInfo,
    resetRenderStats,
    getRenderStats,
    dispose,

    acquireSurface,
    releaseSurface,
    clearSurfacePool,
    createPersistentTexture,
    uploadImage,
    uploadFloatData,
    uploadRgba16Data,
    uploadLut3dData,
    uploadPlanarYuv,
    generateMipmaps,
    copySurface,
    clearTarget,
    flushPendingClear,

    compileFragmentProgram,
    compileFragmentProgramAsync,
    compileFragmentProgramsAsync,
    compilePoly3dProgram,
    compilePoly3dProgramAsync,
    runFragmentPass,
    drawPoly3d,
    drawQuad,

    acquireScreenTarget,
    presentSurface,
    presentExternalSource,
    materializeSurfaceToCanvas,
    invalidateCanvasInputs,
    getOutputCanvas,
    isCpuReadbackOutput,
    startPackedReadback,
    readPackedSlot,
    discardPackedSlot,
  };

  return backend;
}
