import type { PictureSamplerSpec } from "../../../../gpu-compositor.js";
import { createFatalGpuRenderError } from "../../../../wgsl-params.js";
import {
  isOpaqueVideoSource,
  type BackendRuntimeDeps,
  type BackendTexture,
  type BackendTextureFormat,
  type BackendTextureView,
  type CreatePersistentTextureInput,
  type CreateSurfaceTextureInput,
} from "../../backend-contract.js";
import {
  estimateTextureBytes,
  type GpuTextureLedger,
  type TextureLedgerHandle,
} from "../../gpu-ledger.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorSurface,
  type PlanarYuvFrame,
  type RenderTarget,
  type VideoSourceLike,
} from "../../types.js";

/**
 * Sole tracked WebGL 2 GPU resource allocator and state owner.
 *
 * Every raw `gl.createTexture` and `gl.createBuffer` call in the WebGL 2 backend
 * lives in this module and registers its memory footprint in the Layer 2-owned `GpuTextureLedger`.
 * Surface pooling is owned by Layer 2 (`backend-factory.ts`).
 */

type GlFormatSpec = {
  readonly internalFormat: number;
  readonly format: number;
  readonly type: number;
  readonly filterable: boolean;
  readonly unpackAlignment: 1 | 2 | 4;
};

export type WebGl2BackendTexture = BackendTexture & {
  readonly raw: WebGLTexture;
  readonly glTarget: number;
  readonly dimension: "2d" | "3d";
  readonly filterable: boolean;
  fb: WebGLFramebuffer | null;
  destroyed: boolean;
};

export type WebGl2TextureView = BackendTextureView & {
  readonly tex: WebGl2BackendTexture;
};

export type TrackedGlPbo = {
  readonly buffer: WebGLBuffer;
  readonly byteLength: number;
  readonly ledger: TextureLedgerHandle;
  destroy(): void;
};

export type WebGl2MakeTextureInput = {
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
};

export type WebGl2Resources = {
  readonly maxTexSize: number;
  readonly maxCubeSize: number;
  readonly hasFloat16Render: boolean;
  readonly textureLedger: GpuTextureLedger;
  readonly empty2dView: BackendTextureView;
  readonly emptyLutView: BackendTextureView;
  readonly emptyU16View: BackendTextureView;
  createSurfaceTexture(input: CreateSurfaceTextureInput): BackendTexture;
  onBeforeSurfaceRelease(surface: CompositorSurface): void;
  onBeforeSurfacePoolClear(): void;
  onDriverEndFrame(): void;
  getActiveFramebufferCount(): number;
  getGlSampler(spec: PictureSamplerSpec | "linear" | "nearest" | "mip"): WebGLSampler;
  makeTrackedTexture(input: WebGl2MakeTextureInput): WebGl2BackendTexture;
  createPersistentTexture(input: CreatePersistentTextureInput): BackendTexture;
  createTrackedPbo(byteLength: number, evict: () => void): TrackedGlPbo;
  getFramebuffer(texHandle: WebGl2BackendTexture): WebGLFramebuffer;
  bindUbo(slot: 0 | 1, data: Float32Array | Uint8Array, minBytes: number): void;
  uploadPoly3dVertices(vertBytes: Uint8Array): WebGLBuffer;
  consumePendingClear(texHandle: WebGl2BackendTexture): readonly [number, number, number, number] | null;
  deletePendingClear(texHandle: WebGl2BackendTexture): void;
  flushPendingClearHandle(texHandle: WebGl2BackendTexture | null | undefined): void;
  flushPendingClear(view: BackendTextureView | null | undefined): void;
  flushAllPendingClears(): void;
  clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void;
  markIfScreenTarget(texHandle: WebGl2BackendTexture): void;
  acquireScreenTarget(pixelW: number, pixelH: number): RenderTarget | null;
  presentScreenBackbuffer(): void;
  flush(): void;
  discardPendingWork(): void;
  uploadExternalVideoToScratch(vf: VideoFrame): WebGl2BackendTexture;
  uploadPlanarYuv(yuv: PlanarYuvFrame): {
    readonly yView: BackendTextureView;
    readonly uView: BackendTextureView;
    readonly vView: BackendTextureView;
  };
  uploadImage(
    tex: BackendTexture,
    source: VideoSourceLike,
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void;
  uploadFloatData(tex: BackendTexture, data: Float32Array): void;
  uploadRgba16Data(tex: BackendTexture, data: Uint16Array): void;
  uploadLut3dData(tex: BackendTexture, size: number, rgba16fData: Uint16Array): void;
  generateMipmaps(target: CompositorSurface | BackendTexture): void;
  copySurface(src: CompositorSurface | BackendTexture, dst: CompositorSurface | BackendTexture): void;
  dispose(): void;
};

export function unwrapTex(tex: BackendTexture): WebGl2BackendTexture {
  return tex as WebGl2BackendTexture;
}

export function unwrapView(view: BackendTextureView): WebGl2TextureView {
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
    case "rgba32uint":
      return { internalFormat: gl.RGBA32UI, format: gl.RGBA_INTEGER, type: gl.UNSIGNED_INT, filterable: false, unpackAlignment: 4 };
    case "rgba8unorm":
    default:
      return { internalFormat: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE, filterable: true, unpackAlignment: 4 };
  }
}

export function createWebGl2Resources(deps: {
  readonly gl: WebGL2RenderingContext;
  readonly canvas: OffscreenCanvas;
  readonly hasFloat16Render: boolean;
  readonly extAniso: EXT_texture_filter_anisotropic | null;
  readonly maxAniso: number;
  readonly requiresCpuReadbackPresentation: boolean;
  readonly runtime: BackendRuntimeDeps;
}): WebGl2Resources {
  const {
    gl,
    canvas,
    hasFloat16Render,
    extAniso,
    maxAniso,
    requiresCpuReadbackPresentation,
    runtime,
  } = deps;
  const { textureLedger } = runtime;

  const maxTexSize = Math.min(8192, Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096);
  const maxCubeSize = Math.min(256, Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE)) || 64);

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

  // Pending lazy clears & live FBO tracking
  const pendingClears = new Map<WebGl2BackendTexture, readonly [number, number, number, number]>();
  let activeFramebufferCount = 0;
  let warnedFloat16Downgrade = false;

  function makeTrackedTexture(input: WebGl2MakeTextureInput): WebGl2BackendTexture {
    const dimension = input.dimension ?? "2d";
    const w = Math.max(1, Math.min(maxTexSize, input.width | 0));
    const h = Math.max(1, Math.min(maxTexSize, input.height | 0));
    const depth = Math.max(1, (input.depthOrArrayLayers ?? 1) | 0);
    const mipLevelCount = dimension === "3d" ? 1 : Math.max(1, (input.mipLevelCount ?? 1) | 0);
    const downgradedFloat16 = input.format === FLOAT16_FORMAT && Boolean(input.renderable) && !hasFloat16Render;
    if (downgradedFloat16 && !warnedFloat16Downgrade) {
      warnedFloat16Downgrade = true;
      console.warn("[hypit:webgl2] EXT_color_buffer_float/EXT_color_buffer_half_float unavailable; renderable rgba16float surfaces downgrade to rgba8unorm.");
    }
    const effectiveFmt: BackendTextureFormat = downgradedFloat16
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
          activeFramebufferCount = Math.max(0, activeFramebufferCount - 1);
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

  function createTrackedPbo(byteLength: number, evict: () => void): TrackedGlPbo {
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error("Failed to create WebGL 2 PIXEL_PACK_BUFFER.");
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    let destroyed = false;
    const ledger = textureLedger.register({
      bytes: byteLength,
      pinned: true,
      evict,
    });
    textureLedger.enforceBudget(ledger);
    return {
      buffer,
      byteLength,
      ledger,
      destroy(): void {
        if (destroyed) return;
        destroyed = true;
        ledger.remove();
        try { gl.deleteBuffer(buffer); } catch {}
      },
    };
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
      activeFramebufferCount += 1;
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

  // Reusable native VBO for poly3d (tracked in GpuTextureLedger)
  let poly3dVbo: WebGLBuffer | null = null;
  let poly3dVboSize = 0;
  let poly3dVboLedger: TextureLedgerHandle | null = null;

  function uploadPoly3dVertices(vertBytes: Uint8Array): WebGLBuffer {
    if (!poly3dVbo || poly3dVboSize < vertBytes.byteLength) {
      if (poly3dVbo) {
        poly3dVboLedger?.remove();
        poly3dVboLedger = null;
        try { gl.deleteBuffer(poly3dVbo); } catch {}
      }
      poly3dVboSize = Math.max(4096, Math.ceil(vertBytes.byteLength / 4096) * 4096);
      poly3dVbo = gl.createBuffer();
      if (!poly3dVbo) throw new Error("Failed to allocate WebGL 2 poly3d VBO.");
      gl.bindBuffer(gl.ARRAY_BUFFER, poly3dVbo);
      gl.bufferData(gl.ARRAY_BUFFER, poly3dVboSize, gl.STREAM_DRAW);
      poly3dVboLedger = textureLedger.register({ bytes: poly3dVboSize, pinned: true, evict: () => {} });
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, poly3dVbo);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertBytes);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return poly3dVbo;
  }

  function consumePendingClear(texHandle: WebGl2BackendTexture): readonly [number, number, number, number] | null {
    const rgba = pendingClears.get(texHandle);
    if (!rgba) return null;
    pendingClears.delete(texHandle);
    runtime.onFusedClear?.();
    return rgba;
  }

  function deletePendingClear(texHandle: WebGl2BackendTexture): void {
    pendingClears.delete(texHandle);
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

  // Top-down screen backbuffer FBO (Y-flipped to default GL backbuffer strictly on commitScreenPresentation)
  let screenBackbuffer: WebGl2BackendTexture | null = null;
  let screenDirty = false;

  function markIfScreenTarget(texHandle: WebGl2BackendTexture): void {
    if (texHandle === screenBackbuffer) screenDirty = true;
  }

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
    flushAllPendingClears();
    screenDirty = false;
    const w = screenBackbuffer.width;
    const h = screenBackbuffer.height;
    const srcFb = getFramebuffer(screenBackbuffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.blitFramebuffer(0, h, w, 0, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.flush();
  }

  function flush(): void {
    flushAllPendingClears();
    gl.flush();
  }

  function discardPendingWork(): void {
    pendingClears.clear();
    screenDirty = false;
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

  // 3-slot YUV scratch ring (native WebGL 2 integer textures)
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
    if (!texHandle || texHandle.mipLevelCount <= 1 || gl.isContextLost()) return;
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

  function createSurfaceTexture(input: CreateSurfaceTextureInput): BackendTexture {
    return makeTrackedTexture({
      width: input.width,
      height: input.height,
      format: input.format,
      mipLevelCount: input.mipLevelCount,
      renderable: true,
      pinned: true,
      evict: input.evict,
    });
  }

  function onBeforeSurfaceRelease(surface: CompositorSurface): void {
    if (surface.tex) pendingClears.delete(unwrapTex(surface.tex));
  }

  function onBeforeSurfacePoolClear(): void {
    pendingClears.clear();
  }

  function onDriverEndFrame(): void {
    lastExtVideoRef = null;
    lastExtVideoTs = null;
  }

  function dispose(): void {
    pendingClears.clear();
    if (screenBackbuffer) { screenBackbuffer.destroy(); screenBackbuffer = null; }
    if (externalVideoScratch) { externalVideoScratch.destroy(); externalVideoScratch = null; }
    for (const slot of yuvScratchRing) {
      if (slot.y) { slot.y.destroy(); slot.y = null; }
      if (slot.u) { slot.u.destroy(); slot.u = null; }
      if (slot.v) { slot.v.destroy(); slot.v = null; }
    }
    emptyLutTex.destroy();
    empty2dTex.destroy();
    emptyU16Tex.destroy();
    for (const samp of glSamplerCache.values()) {
      try { gl.deleteSampler(samp); } catch {}
    }
    glSamplerCache.clear();
    lastExtVideoRef = null;
    lastExtVideoTs = null;
    if (poly3dVbo) {
      poly3dVboLedger?.remove();
      poly3dVboLedger = null;
      try { gl.deleteBuffer(poly3dVbo); } catch {}
      poly3dVbo = null;
      poly3dVboSize = 0;
    }
    uboGroup0Ledger.remove();
    uboGroup1Ledger.remove();
    try { gl.deleteBuffer(uboGroup0); } catch {}
    try { gl.deleteBuffer(uboGroup1); } catch {}
    yuvUnalignedScratch = null;
  }

  return {
    maxTexSize,
    maxCubeSize,
    hasFloat16Render,
    textureLedger,
    empty2dView: empty2dTex.view,
    emptyLutView: emptyLutTex.view,
    emptyU16View: emptyU16Tex.view,
    createSurfaceTexture,
    onBeforeSurfaceRelease,
    onBeforeSurfacePoolClear,
    onDriverEndFrame,
    getActiveFramebufferCount: () => activeFramebufferCount,
    getGlSampler,
    makeTrackedTexture,
    createPersistentTexture,
    createTrackedPbo,
    getFramebuffer,
    bindUbo,
    uploadPoly3dVertices,
    consumePendingClear,
    deletePendingClear,
    flushPendingClearHandle,
    flushPendingClear,
    flushAllPendingClears,
    clearTarget,
    markIfScreenTarget,
    acquireScreenTarget,
    presentScreenBackbuffer,
    flush,
    discardPendingWork,
    uploadExternalVideoToScratch,
    uploadPlanarYuv,
    uploadImage,
    uploadFloatData,
    uploadRgba16Data,
    uploadLut3dData,
    generateMipmaps,
    copySurface,
    dispose,
  };
}
