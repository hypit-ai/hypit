import {
  needsUndoBt709Apple,
  type BackendPolicyPlatform,
} from "../../../../backend-policy.js";
import {
  wgslBlit2dSource,
  wgslRgbaPack16Source,
  wgslRgbaPackSource,
} from "../../../../builtin-shaders.js";
import type { PictureRect } from "../../../../picture-space.js";
import type { Mat4 } from "../../../../space-math.js";
import { createFatalGpuRenderError } from "../../../../wgsl-params.js";
import type {
  BackendFragmentProgram,
  BackendPoly3dProgram,
  BackendTextureView,
  BlitBlendMode,
  DrawPoly3dInput,
  FragmentProgramSpec,
  FragmentSamplerBindingSpec,
  Poly3dProgramSpec,
  RunFragmentPassInput,
} from "../../backend-contract.js";
import { packBlitQuadUniforms, packInternalPackUniforms } from "../../quad-geometry.js";
import type { RenderTarget } from "../../types.js";
import { unwrapView, type WebGl2BackendTexture, type WebGl2Resources } from "./resources.js";
import { translateWgslToGlsl300, type TranslatedGlslProgram } from "./wgsl-to-glsl.js";

/**
 * WebGL 2 shader compilation (WGSL -> GLSL ES 3.00 via `naga-wasm`), VAO/program lifecycle,
 * and drawing primitives (`runFragmentPass`, `drawPoly3d`, `drawQuad`, internal pack for Sink B).
 */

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

export type WebGl2Pipelines = {
  warmStartupPipelines(): void;
  compileFragmentProgram(spec: FragmentProgramSpec): BackendFragmentProgram;
  compileFragmentProgramAsync(spec: FragmentProgramSpec): Promise<BackendFragmentProgram>;
  compileFragmentProgramsAsync<T extends readonly FragmentProgramSpec[]>(
    specs: T,
  ): Promise<{ readonly [K in keyof T]: BackendFragmentProgram }>;
  compilePoly3dProgram(spec: Poly3dProgramSpec): BackendPoly3dProgram;
  compilePoly3dProgramAsync(spec: Poly3dProgramSpec): Promise<BackendPoly3dProgram>;
  runFragmentPass(input: RunFragmentPassInput): void;
  drawPoly3d(input: DrawPoly3dInput): void;
  drawQuad(
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    srcView: BackendTextureView | null,
    quadRect: PictureRect,
    worldMatrix: Mat4,
    opacity: number,
    clipRect: PictureRect | null,
    clipRadius?: number,
    blendMode?: BlitBlendMode,
    uvRect?: readonly [number, number, number, number] | null,
    uvRot?: number,
    externalSource?: VideoFrame | null,
    nearest?: boolean,
  ): void;
  runInternalPack(
    dstHandle: WebGl2BackendTexture,
    dstW: number,
    dstH: number,
    srcHandle: WebGl2BackendTexture,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
    displayTransform: number,
    ditherStep: number,
    bitDepth?: 8 | 16,
  ): void;
  dispose(): void;
};

function vertexAttributeComponentCount(format: Poly3dProgramSpec["attributes"][number]["format"]): number {
  const f: string = format;
  if (f === "float32") return 1;
  if (f === "float32x2") return 2;
  if (f === "float32x3") return 3;
  return 4;
}

export function createWebGl2Pipelines(deps: {
  readonly gl: WebGL2RenderingContext;
  readonly platform: BackendPolicyPlatform;
  readonly resources: WebGl2Resources;
  readonly isAlive: () => boolean;
  readonly assertAlive: (stage?: string) => void;
}): WebGl2Pipelines {
  const { gl, platform, resources, isAlive, assertAlive } = deps;

  // Empty VAO for attribute-less fullscreen & quad draws
  const emptyVao = gl.createVertexArray();
  if (!emptyVao) throw new Error("Failed to allocate WebGL 2 empty VAO.");

  const trackedPrograms: WebGLProgram[] = [];
  const trackedPoly3dVaos: WebGLVertexArrayObject[] = [];
  // Reusable scratch buffers to avoid per-draw Map/array allocation churn.
  const drawTexMap = new Map<number, WebGl2BackendTexture>();
  const boundUnitUnits: number[] = [];
  const boundUnitTargets: number[] = [];
  const boundUnitHasSampler: boolean[] = [];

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

  type CachedGlProgramEntry = {
    readonly key: string;
    readonly compiled: CompiledGlPipeline;
    refCount: number;
  };
  const sharedProgramCache = new Map<string, CachedGlProgramEntry>();

  function acquireCompiledPipeline(
    label: string,
    wgsl: string,
    vsEntry: string,
    fsEntry: string,
    blendMode: BlitBlendMode,
    headerLineCount?: number,
  ): CachedGlProgramEntry {
    const key = `${blendMode}\0${vsEntry}\0${fsEntry}\0${wgsl}`;
    const existing = sharedProgramCache.get(key);
    if (existing !== undefined) {
      existing.refCount += 1;
      return existing;
    }
    const compiled = compileGlPipeline(label, wgsl, vsEntry, fsEntry, blendMode, headerLineCount);
    const entry: CachedGlProgramEntry = { key, compiled, refCount: 1 };
    sharedProgramCache.set(key, entry);
    return entry;
  }

  function releaseCompiledPipeline(entry: CachedGlProgramEntry): void {
    entry.refCount -= 1;
    if (entry.refCount > 0) return;
    if (sharedProgramCache.get(entry.key) === entry) {
      sharedProgramCache.delete(entry.key);
    }
    const idx = trackedPrograms.indexOf(entry.compiled.program);
    if (idx >= 0) trackedPrograms.splice(idx, 1);
    if (isAlive()) {
      try { gl.deleteProgram(entry.compiled.program); } catch {}
    }
  }

  function compileFragmentProgram(spec: FragmentProgramSpec): BackendFragmentProgram {
    const entry = acquireCompiledPipeline(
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
      compiled: entry.compiled,
      samplersByBinding,
      destroy(): void {
        if (progDestroyed) return;
        progDestroyed = true;
        releaseCompiledPipeline(entry);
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
    const entry = acquireCompiledPipeline(
      spec.label,
      spec.wgsl,
      spec.vsEntry,
      spec.fsEntry,
      spec.blend,
    );
    let polyDestroyed = false;
    const prog: WebGl2Poly3dProgram = {
      label: spec.label,
      format: spec.format,
      spec,
      compiled: entry.compiled,
      vao: null,
      vaoVbo: null,
      destroy(): void {
        if (polyDestroyed) return;
        polyDestroyed = true;
        if (prog.vao) {
          const vIdx = trackedPoly3dVaos.indexOf(prog.vao);
          if (vIdx >= 0) trackedPoly3dVaos.splice(vIdx, 1);
          if (isAlive()) { try { gl.deleteVertexArray(prog.vao); } catch {} }
          prog.vao = null;
          prog.vaoVbo = null;
        }
        releaseCompiledPipeline(entry);
      },
    };
    return prog;
  }

  async function compilePoly3dProgramAsync(spec: Poly3dProgramSpec): Promise<BackendPoly3dProgram> {
    assertAlive(`compilePoly3dProgramAsync:${spec.label}`);
    return compilePoly3dProgram(spec);
  }

  // Internal hardware primitive pipelines (blit2d, Sink B pack8/pack16), backed by the shared ref-counted cache
  const blitPipeCache = new Map<BlitBlendMode, CachedGlProgramEntry>();
  function getBlitPipeline(blendMode: BlitBlendMode): CompiledGlPipeline {
    let entry = blitPipeCache.get(blendMode);
    if (!entry) {
      entry = acquireCompiledPipeline(`blit:${blendMode}`, wgslBlit2dSource, "vs_blit", "fs_blit", blendMode);
      blitPipeCache.set(blendMode, entry);
    }
    return entry.compiled;
  }
  let pack8Pipe: CachedGlProgramEntry | null = null;
  function getPack8Pipeline(): CompiledGlPipeline {
    if (!pack8Pipe) {
      pack8Pipe = acquireCompiledPipeline("rgbaPack8", wgslRgbaPackSource, "vs_full", "fs_pack", "none");
    }
    return pack8Pipe.compiled;
  }
  let pack16Pipe: CachedGlProgramEntry | null = null;
  function getPack16Pipeline(): CompiledGlPipeline {
    if (!pack16Pipe) {
      pack16Pipe = acquireCompiledPipeline("rgbaPack16", wgslRgbaPack16Source, "vs_full", "fs_pack16", "none");
    }
    return pack16Pipe.compiled;
  }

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
    resources.markIfScreenTarget(targetHandle);
    const fb = resources.getFramebuffer(targetHandle);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb);
    gl.viewport(0, 0, targetW, targetH);
    if (clearColor) {
      gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    applyBlendMode(compiled.blendMode);
    gl.useProgram(compiled.program);

    if (compiled.group0MinBytes > 0 && uniforms0) {
      resources.bindUbo(0, uniforms0, compiled.group0MinBytes);
    }
    if (compiled.group1MinBytes > 0 && uniforms1) {
      resources.bindUbo(1, uniforms1, compiled.group1MinBytes);
    }

    let boundCount = 0;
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
      boundUnitUnits[boundCount] = tb.textureUnit;
      boundUnitTargets[boundCount] = texHandle.glTarget;
      boundUnitHasSampler[boundCount] = glSamp !== null;
      boundCount += 1;
    }

    try {
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, firstVertex, vertexCount);
    } finally {
      gl.bindVertexArray(null);
      for (let i = 0; i < boundCount; i += 1) {
        const unit = boundUnitUnits[i]!;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(boundUnitTargets[i]!, null);
        if (boundUnitHasSampler[i]) gl.bindSampler(unit, null);
      }
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    }
  }

  function runFragmentPass(input: RunFragmentPassInput): void {
    const prog = input.program as WebGl2FragmentProgram;
    drawTexMap.clear();
    for (const tb of input.textures) {
      if ("externalVideo" in tb) {
        const scratch = resources.uploadExternalVideoToScratch(tb.externalVideo);
        drawTexMap.set(tb.binding, scratch);
      } else {
        const th = unwrapView(tb.view).tex;
        resources.flushPendingClearHandle(th);
        drawTexMap.set(tb.binding, th);
      }
    }
    const u0 = prog.spec.hasUniform0 ? (input.uniforms0 ?? new Float32Array(4)) : null;
    const u1 = prog.spec.hasUniform1 ? (input.uniforms1 ?? new Uint8Array(16)) : null;
    const dstHandle = unwrapView(input.target.view).tex;
    let clearColor: readonly [number, number, number, number] | false = false;
    if (input.clear) {
      resources.deletePendingClear(dstHandle);
      clearColor = input.clear;
    } else if (input.consumePendingClear) {
      clearColor = resources.consumePendingClear(dstHandle) ?? false;
    } else {
      resources.flushPendingClearHandle(dstHandle);
    }
    const samplerForUnit = prog.samplersByBinding.size > 0
      ? (tb: CompiledTextureBinding): WebGLSampler | null => {
          if (tb.samplerBinding === null) return null;
          const spec = prog.samplersByBinding.get(tb.samplerBinding);
          return spec ? resources.getGlSampler(spec) : null;
        }
      : null;
    drawCompiled(prog.compiled, dstHandle, input.width, input.height, clearColor, u0, u1, drawTexMap, samplerForUnit, 3);
  }

  function ensurePoly3dVao(prog: WebGl2Poly3dProgram, vbo: WebGLBuffer): WebGLVertexArrayObject {
    if (prog.vao && prog.vaoVbo === vbo) return prog.vao;
    if (prog.vao) {
      const oldIdx = trackedPoly3dVaos.indexOf(prog.vao);
      if (oldIdx >= 0) trackedPoly3dVaos.splice(oldIdx, 1);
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
      resources.flushPendingClearHandle(unwrapView(item.texture).tex);
    }
    const vertBytes = new Uint8Array(input.vertices.buffer, input.vertices.byteOffset, input.vertices.byteLength);
    const vbo = resources.uploadPoly3dVertices(vertBytes);
    const vao = ensurePoly3dVao(prog, vbo);

    const dstHandle = unwrapView(input.target.view).tex;
    let firstClear: readonly [number, number, number, number] | false = false;
    if (input.clear) {
      resources.deletePendingClear(dstHandle);
      firstClear = input.clear;
    } else if (input.consumePendingClear) {
      firstClear = resources.consumePendingClear(dstHandle) ?? false;
    } else {
      resources.flushPendingClearHandle(dstHandle);
    }
    const mipSamp = resources.getGlSampler("mip");
    const samplerForUnit = (tb: CompiledTextureBinding): WebGLSampler | null =>
      tb.samplerBinding !== null ? mipSamp : null;
    drawTexMap.clear();
    for (let i = 0; i < input.items.length; i += 1) {
      const item = input.items[i]!;
      drawTexMap.set(2, unwrapView(item.texture).tex);
      drawCompiled(
        prog.compiled,
        dstHandle,
        input.width,
        input.height,
        i === 0 ? firstClear : false,
        item.uniforms,
        null,
        drawTexMap,
        samplerForUnit,
        item.vertCount,
        item.firstVert,
        vao,
      );
    }
  }

  const blitU = new Float32Array(36);
  const packU = new Float32Array(8);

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
      undoBt709Apple: externalSource !== null && needsUndoBt709Apple(externalSource, "webgl2", platform),
    });

    let srcHandle: WebGl2BackendTexture;
    if (isExternal) {
      srcHandle = resources.uploadExternalVideoToScratch(externalSource);
    } else {
      srcHandle = unwrapView(srcView!).tex;
      resources.flushPendingClearHandle(srcHandle);
    }
    const dstHandle = unwrapView(target.view).tex;
    const clearColor = resources.consumePendingClear(dstHandle) ?? false;
    const compiled = getBlitPipeline(blendMode);
    drawTexMap.clear();
    drawTexMap.set(2, srcHandle);
    const chosenSampler = nearest
      ? resources.getGlSampler("nearest")
      : (isExternal ? resources.getGlSampler("linear") : resources.getGlSampler("mip"));
    drawCompiled(
      compiled,
      dstHandle,
      targetW,
      targetH,
      clearColor,
      blitU,
      null,
      drawTexMap,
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
    resources.flushPendingClearHandle(srcHandle);
    resources.deletePendingClear(dstHandle);
    const pipe = bitDepth === 16 ? getPack16Pipeline() : getPack8Pipeline();
    drawTexMap.clear();
    drawTexMap.set(1, srcHandle);
    drawCompiled(pipe, dstHandle, dstW, dstH, [0, 0, 0, 0], packU, null, drawTexMap, null, 3);
  }

  function warmStartupPipelines(): void {
    getBlitPipeline("over");
    getBlitPipeline("none");
  }

  function dispose(): void {
    for (const vao of trackedPoly3dVaos.splice(0)) {
      try { gl.deleteVertexArray(vao); } catch {}
    }
    try { gl.deleteVertexArray(emptyVao); } catch {}
    for (const p of trackedPrograms.splice(0)) {
      try { gl.deleteProgram(p); } catch {}
    }
    blitPipeCache.clear();
    sharedProgramCache.clear();
    pack8Pipe = null;
    pack16Pipe = null;
  }

  return {
    warmStartupPipelines,
    compileFragmentProgram,
    compileFragmentProgramAsync,
    compileFragmentProgramsAsync,
    compilePoly3dProgram,
    compilePoly3dProgramAsync,
    runFragmentPass,
    drawPoly3d,
    drawQuad,
    runInternalPack,
    dispose,
  };
}
