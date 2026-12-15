import type {
  PictureUniformValue,
} from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { wgslCustomShaderHeader } from "../../webgpu-shaders.js";
import type { WgslParamsLayout } from "../../wgsl-params.js";
import {
  evalAnimatedParamOn,
  evalAnimatedParamTangentOn,
  evalAnimatedParamVisibleOn,
} from "../animation-eval.js";
import { createBuiltinEvaluator } from "../builtin-evaluators.js";
import { prepareCorrection } from "../rgb-correction.js";
import { mat4Identity } from "../../space-math.js";
import {
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  type GpuBindGroupLayout,
  type GpuBindGroupLayoutEntry,
  type GpuBufferBinding,
  type GpuRenderPipeline,
  type GpuRenderPipelineDescriptor,
  type GpuTexture,
  type GpuTextureView,
} from "../webgpu-types.js";
import { surfTarget, surfView, type GpuContext } from "./gpu-context.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorHostDeps,
  type CompositorSurface,
  type LutTableEntry,
  type OffscreenSurfaceFormat,
  type RgbTransferOverride,
  type RuntimeCompositorNode,
} from "./types.js";

/** Custom WGSL shader pipelines, dynamic evaluator cache, and RGB color grading. */

export type CustomPipelineEntry = {
  readonly pipeline: GpuRenderPipeline;
  readonly bgl0: GpuBindGroupLayout;
  readonly sortedNames: readonly string[];
  readonly layout: WgslParamsLayout | null;
  readonly scratchBuf: ArrayBuffer | null;
};

type EvaluatorCacheEntry = {
  readonly key: string;
  readonly data: unknown;
  readonly controls: unknown;
  readonly animatedParams: unknown;
  readonly reference: PictureRect;
  readonly fn: (...args: unknown[]) => unknown;
};

export type ShaderAndGradePasses = {
  getCustomPipeline(shaderIndex: number, passInputs: Readonly<Record<string, string>>, format?: OffscreenSurfaceFormat): CustomPipelineEntry;
  packCustomParams(entry: CustomPipelineEntry, uniforms: Readonly<Record<string, PictureUniformValue>> | undefined): GpuBufferBinding;
  precompileShaders(): void;
  getEvaluator(nodeId: string, node: RuntimeCompositorNode): ((...args: unknown[]) => unknown) | null;
  runRgbTransfer(
    inputSurf: CompositorSurface,
    transferIndex: number,
    frame: number,
    reference: PictureRect,
    override: RgbTransferOverride | null,
    outputFormat?: OffscreenSurfaceFormat,
    isLinearSpace?: boolean,
    inputLinearSpace?: boolean,
  ): CompositorSurface;
  invalidateNode(nodeId: string): void;
  clearTables(): void;
  pruneLive(liveNodeIds: ReadonlySet<string>): void;
  dispose(): void;
};

export function createShaderAndGradePasses(gpu: GpuContext, host: CompositorHostDeps): ShaderAndGradePasses {
  const lutTexCache = new Map<LutTableEntry, { readonly tex: GpuTexture; readonly view: GpuTextureView }>();
  const evaluatorCache = new Map<string, EvaluatorCacheEntry>();
  const customPipelineCache = new Map<string, CustomPipelineEntry>();
  const customPipelinePending = new Set<string>();
  const customGroup0BglCache = new Map<number, GpuBindGroupLayout>();

  function getCustomGroup0Layout(texCount: number): GpuBindGroupLayout {
    let bgl = customGroup0BglCache.get(texCount);
    if (!bgl) {
      const entries: GpuBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      ];
      for (let i = 0; i < texCount; i++) {
        entries.push({ binding: 2 + i, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } });
      }
      bgl = gpu.device.createBindGroupLayout({ entries });
      customGroup0BglCache.set(texCount, bgl);
    }
    return bgl;
  }

  function prepareCustomPipelineDesc(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
  ) {
    const comp = host.getState().document.compositor;
    const src = comp.shaders[shaderIndex]!;
    const layout = comp.shaderLayouts?.[shaderIndex] ?? null;
    const sortedNames = Object.keys(passInputs).sort();
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const key = src + "\0" + sortedNames.join(",") + "\0" + (layout ? "1" : "0") + "\0" + fmt;
    const texDecls = sortedNames.map((name, idx) => "@group(0) @binding(" + (2 + idx) + ") var " + name + ": texture_2d<f32>;").join("\n");
    const paramsDecl = layout ? "\n@group(1) @binding(0) var<uniform> u: Params;\n" : "\n";
    const code = wgslCustomShaderHeader + texDecls + paramsDecl + src;
    const bgl0 = getCustomGroup0Layout(sortedNames.length);
    const bgls = layout ? [bgl0, gpu.customGroup1Bgl] : [bgl0];
    return { key, code, bgl0, bgls, sortedNames, layout, format: fmt };
  }

  function getCustomPipeline(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
  ): CustomPipelineEntry {
    const comp = host.getState().document.compositor;
    const src = comp.shaders[shaderIndex]!;
    const layout = comp.shaderLayouts?.[shaderIndex] ?? null;
    const sortedNames = Object.keys(passInputs).sort();
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const key = src + "\0" + sortedNames.join(",") + "\0" + (layout ? "1" : "0") + "\0" + fmt;
    let entry = customPipelineCache.get(key);
    if (!entry) {
      const prep = prepareCustomPipelineDesc(shaderIndex, passInputs, fmt);
      const module = gpu.device.createShaderModule({ label: "custom-shader-" + shaderIndex, code: prep.code });
      const pipeline = gpu.device.createRenderPipeline({
        label: "custom-pipe-" + shaderIndex + ":" + fmt,
        layout: gpu.device.createPipelineLayout({ bindGroupLayouts: prep.bgls }),
        vertex: { module, entryPoint: "vs_full" },
        fragment: { module, entryPoint: "main", targets: [{ format: fmt }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
      entry = {
        pipeline,
        bgl0: prep.bgl0,
        sortedNames: prep.sortedNames,
        layout: prep.layout,
        scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null,
      };
      customPipelineCache.set(key, entry);
      customPipelinePending.delete(key);
    }
    return entry;
  }

  function packCustomParams(
    entry: CustomPipelineEntry,
    uniforms: Readonly<Record<string, PictureUniformValue>> | undefined,
  ): GpuBufferBinding {
    const layout = entry.layout!;
    const buf = entry.scratchBuf!;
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
        if (field.type === "f32") {
          f32[idx] = typeof val === "number" ? val : (val[0] ?? 0);
        } else if (field.type === "i32") {
          i32[idx] = Math.trunc(typeof val === "number" ? val : (val[0] ?? 0));
        } else if (field.type === "u32") {
          u32[idx] = (typeof val === "number" ? val : (val[0] ?? 0)) >>> 0;
        } else if (field.type === "vec2f") {
          const arr = val as readonly number[];
          f32[idx] = arr[0] ?? 0;
          f32[idx + 1] = arr[1] ?? 0;
        } else if (field.type === "vec3f") {
          const arr = val as readonly number[];
          f32[idx] = arr[0] ?? 0;
          f32[idx + 1] = arr[1] ?? 0;
          f32[idx + 2] = arr[2] ?? 0;
        } else if (field.type === "vec4f") {
          const arr = val as readonly number[];
          f32[idx] = arr[0] ?? 0;
          f32[idx + 1] = arr[1] ?? 0;
          f32[idx + 2] = arr[2] ?? 0;
          f32[idx + 3] = arr[3] ?? 0;
        } else if (field.type === "mat3x3f") {
          const arr = val as readonly number[];
          f32[idx] = arr[0] ?? 0; f32[idx + 1] = arr[1] ?? 0; f32[idx + 2] = arr[2] ?? 0;
          f32[idx + 4] = arr[3] ?? 0; f32[idx + 5] = arr[4] ?? 0; f32[idx + 6] = arr[5] ?? 0;
          f32[idx + 8] = arr[6] ?? 0; f32[idx + 9] = arr[7] ?? 0; f32[idx + 10] = arr[8] ?? 0;
        } else if (field.type === "mat4x4f") {
          const arr = val as readonly number[];
          for (let k = 0; k < 16; k++) f32[idx + k] = arr[k] ?? 0;
        }
      }
    }
    return gpu.writeUniformBytes(u8);
  }

  function precompileShaders(): void {
    if (!gpu.isAlive()) return;
    const comp = host.getState().document.compositor;
    if (!comp || !comp.nodes) return;
    const precomputedFormats = comp.nodeSurfaceFormats;
    for (const [nodeId, node] of Object.entries(comp.nodes)) {
      if (node.kind === "shader") {
        const nodeFmt: OffscreenSurfaceFormat = precomputedFormats?.[nodeId] === "rgba16f" ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const lastIdx = node.passes.length - 1;
        for (let i = 0; i < node.passes.length; i++) {
          const pass = node.passes[i]!;
          const passFmt: OffscreenSurfaceFormat = pass.precision === "rgba16f"
            ? FLOAT16_FORMAT
            : pass.precision === "rgba8"
              ? OFFSCREEN_FORMAT
              : (node.precision === "rgba16f" || (i === lastIdx && nodeFmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
          try {
            const prep = prepareCustomPipelineDesc(pass.shader, pass.inputs, passFmt);
            if (customPipelineCache.has(prep.key) || customPipelinePending.has(prep.key)) continue;
            customPipelinePending.add(prep.key);
            const module = gpu.device.createShaderModule({ label: "custom-shader-" + pass.shader, code: prep.code });
            const desc: GpuRenderPipelineDescriptor = {
              label: "custom-pipe-" + pass.shader + ":" + prep.format,
              layout: gpu.device.createPipelineLayout({ bindGroupLayouts: prep.bgls }),
              vertex: { module, entryPoint: "vs_full" },
              fragment: { module, entryPoint: "main", targets: [{ format: prep.format }] },
              primitive: { topology: "triangle-list", cullMode: "none" },
            };
            void gpu.createPipeAsync(desc).then(pipeline => {
              customPipelinePending.delete(prep.key);
              if (!gpu.isAlive() || customPipelineCache.has(prep.key)) return;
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

  function getEvaluator(nodeId: string, node: RuntimeCompositorNode): ((...args: unknown[]) => unknown) | null {
    const builtinId = "builtinEvaluator" in node ? node.builtinEvaluator : undefined;
    const evalIdx = "evaluate" in node ? node.evaluate : undefined;
    if (builtinId === undefined && evalIdx === undefined) return null;
    const state = host.getState();
    const cacheKey = builtinId !== undefined
      ? `builtin:${builtinId}`
      : `script:${state.document.compositor.evaluators[evalIdx!]!}`;
    const nodeControls = "controls" in node ? node.controls : undefined;
    const nodeAnimParams = "animatedParams" in node ? node.animatedParams : undefined;
    const nodeData = "data" in node ? node.data : undefined;
    const nodeResources = "resources" in node ? node.resources : undefined;
    const cached = evaluatorCache.get(nodeId);
    if (
      cached && cached.key === cacheKey && cached.data === nodeData
      && cached.controls === nodeControls && cached.animatedParams === nodeAnimParams
      && cached.reference === node.reference
    ) {
      return cached.fn;
    }
    const animHost = node as {
      readonly animatedParams?: typeof nodeAnimParams;
      readonly controls?: typeof nodeControls;
      __currentFrame?: number;
    };
    const context = Object.freeze({
      reference: Object.freeze({ ...node.reference }),
      frameRate: state.frameRate.numerator / state.frameRate.denominator,
      resource(id: string) {
        return nodeResources?.[id];
      },
      param<T = unknown>(name: string, frame?: number, fallback?: T): T {
        return evalAnimatedParamOn(host.timeEval, animHost, name, frame, fallback) as T;
      },
      paramTangent(name: string, frame?: number) {
        return evalAnimatedParamTangentOn(host.timeEval, animHost, name, frame);
      },
      paramVisible(name: string, frame?: number) {
        return evalAnimatedParamVisibleOn(host.timeEval, animHost, name, frame);
      },
      controlPosition(name: string, frame: number) {
        return host.timeEval.controlPosition(nodeControls, name, frame);
      },
    });
    let typedFn: (...args: unknown[]) => unknown;
    if (builtinId !== undefined) {
      const nativeFn = createBuiltinEvaluator(builtinId, nodeData, context);
      typedFn = (frame: unknown) => {
        gpu.stats.builtinEvaluatorCalls += 1;
        return nativeFn(frame as number);
      };
    } else {
      const script = state.document.compositor.evaluators[evalIdx!]!;
      const factory = new Function("data", "context", script) as (data: unknown, ctx: unknown) => unknown;
      const fn = factory(structuredClone(nodeData), context);
      if (typeof fn !== "function") throw new Error("Picture compositor evaluator must return a function.");
      typedFn = fn as (...args: unknown[]) => unknown;
    }
    evaluatorCache.set(nodeId, {
      key: cacheKey,
      data: nodeData,
      controls: nodeControls,
      animatedParams: nodeAnimParams,
      reference: node.reference,
      fn: typedFn,
    });
    return typedFn;
  }

  function runRgbTransfer(
    inputSurf: CompositorSurface,
    transferIndex: number,
    frame: number,
    reference: PictureRect,
    override: RgbTransferOverride | null,
    outputFormat: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    isLinearSpace = false,
    inputLinearSpace = isLinearSpace,
  ): CompositorSurface {
    const base = host.getRgbTransfers()[transferIndex]!;
    const linear = override && Object.prototype.hasOwnProperty.call(override, "linear") ? (override.linear ?? undefined) : base.linear;
    const correction = override && Object.prototype.hasOwnProperty.call(override, "correction") ? (override.correction ?? undefined) : base.correction;
    const lut = base.lut;
    const detail = override && Object.prototype.hasOwnProperty.call(override, "detail") ? (override.detail ?? undefined) : base.detail;
    const prepared = prepareCorrection(correction);
    const amount = override && override.lutAmount !== undefined
      ? Math.max(0, Math.min(1, override.lutAmount))
      : (lut?.amount ?? 0);
    const table = amount > 0 && lut ? host.getLutTables()[lut.table] : undefined;
    if (table && typeof table.rgb === "string") {
      const bytes = Uint8Array.from(atob(table.rgb), ch => ch.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      const rgb = new Float32Array(bytes.length / 4);
      for (let i = 0; i < rgb.length; i++) rgb[i] = view.getFloat32(i * 4, true);
      table.rgb = rgb;
    }
    if (!linear && !prepared && !table && !detail && inputLinearSpace === isLinearSpace) return inputSurf;

    const { width, height, region } = inputSurf;
    const sharpen = detail?.sharpen ?? 0;
    const clarity = detail?.clarity ?? 0;
    const vignette = detail?.vignette ?? 0;
    const grain = detail?.grain ?? 0;
    const inlineDetail = sharpen === 0 && clarity === 0 && (vignette !== 0 || grain !== 0);
    const outFmt: OffscreenSurfaceFormat = outputFormat === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const gradedFmt: OffscreenSurfaceFormat = (outFmt === FLOAT16_FORMAT || sharpen !== 0 || clarity !== 0) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const graded = gpu.acquireSurface(width, height, region, gradedFmt);
    const hasValidLut = Boolean(table && table.size <= gpu.maxCubeSize);
    let lutView = gpu.emptyLutView;
    if (hasValidLut && table) {
      let lutEntry = lutTexCache.get(table);
      if (!lutEntry) {
        const tex = gpu.device.createTexture({
          size: [table.size, table.size, table.size],
          dimension: "3d",
          format: "rgba16float",
          usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
        });
        gpu.device.queue.writeTexture(
          { texture: tex },
          gpu.packLutRgba16f(table.rgb as Float32Array),
          { bytesPerRow: table.size * 8, rowsPerImage: table.size },
          [table.size, table.size, table.size],
        );
        lutEntry = { tex, view: tex.createView({ dimension: "3d" }) };
        lutTexCache.set(table, lutEntry);
      }
      lutView = lutEntry.view;
    }

    const corr = gpu.resolveCorrection(prepared);
    const { rgbTransferBuf, rgbTransferF32, rgbTransferI32, rgbTransferU32 } = gpu;

    rgbTransferF32.fill(0);
    if (hasValidLut && table) {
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
    rgbTransferU32[33] = inlineDetail ? (Math.imul((grain ? host.grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0) : 0;
    rgbTransferU32[34] = (inputSurf.format === FLOAT16_FORMAT ? 1 : 0) | (inputLinearSpace ? 2 : 0);
    rgbTransferU32[35] = (gradedFmt === FLOAT16_FORMAT ? 1 : 0) | (isLinearSpace ? 2 : 0);
    rgbTransferF32[36] = linear?.highlightRolloff ?? 0;

    const uBinding = gpu.writeUniformBytes(new Uint8Array(rgbTransferBuf));
    const bg = gpu.device.createBindGroup({
      layout: gpu.bglRgbTransfer,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: gpu.linearSampler },
        { binding: 2, resource: surfView(inputSurf)! },
        { binding: 3, resource: lutView },
        { binding: 4, resource: corr.rowsView },
        { binding: 5, resource: corr.boundaryView },
        { binding: 6, resource: corr.rangesView },
      ],
    });
    gpu.flushPendingClear(inputSurf.view);
    const enc = gpu.ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: graded.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, width, height, 0, 1);
    pass.setPipeline(gpu.getFullPipeline("rgbTransfer", gradedFmt));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();

    if (sharpen === 0 && clarity === 0) {
      gpu.releaseSurface(inputSurf);
      return graded;
    }

    const sx = width / region.width;
    const sy = height / region.height;
    const fineRadius = Math.max(0.75, Math.min(reference.width * sx, reference.height * sy) / 720);

    const runDetailBlur = (srcView: GpuTextureView, radius: number, scale = 1): CompositorSurface => {
      const bw = scale < 1 ? Math.max(2, Math.round(width * scale)) : width;
      const bh = scale < 1 ? Math.max(2, Math.round(height * scale)) : height;
      const effRadius = radius * (bw / width);
      let inView = srcView;
      let downSurf: CompositorSurface | null = null;
      if (bw !== width || bh !== height) {
        downSurf = gpu.acquireSurface(bw, bh, region, gradedFmt);
        const downTarget = surfTarget(downSurf);
        gpu.clearTarget(downTarget, [0, 0, 0, 0]);
        gpu.drawQuad(downTarget, region, bw, bh, srcView, region, mat4Identity(), 1, null, 0, "none");
        inView = downSurf.view!;
      }
      const tmp = gpu.acquireSurface(bw, bh, region, gradedFmt);
      const dst = gpu.acquireSurface(bw, bh, region, gradedFmt);
      const detailBlurPipe = gpu.getFullPipeline("detailBlur", gradedFmt);
      const unclampedFlag = gradedFmt === FLOAT16_FORMAT ? 1 : 0;
      gpu.detailBlurU[0] = effRadius / bw;
      gpu.detailBlurU[1] = 0;
      gpu.detailBlurU[2] = unclampedFlag;
      gpu.detailBlurU[3] = 0;
      const uX = gpu.writeUniformFloats(gpu.detailBlurU);
      const bgX = gpu.device.createBindGroup({
        layout: gpu.bglU1Tex1Samp,
        entries: [{ binding: 0, resource: uX }, { binding: 1, resource: gpu.linearSampler }, { binding: 2, resource: inView }],
      });
      let pEnc = gpu.ensureEncoder();
      const p1 = pEnc.beginRenderPass({ colorAttachments: [{ view: tmp.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
      p1.setViewport(0, 0, bw, bh, 0, 1);
      p1.setPipeline(detailBlurPipe);
      p1.setBindGroup(0, bgX);
      p1.draw(3);
      p1.end();

      gpu.detailBlurU[0] = 0;
      gpu.detailBlurU[1] = effRadius / bh;
      gpu.detailBlurU[2] = unclampedFlag;
      gpu.detailBlurU[3] = 0;
      const uY = gpu.writeUniformFloats(gpu.detailBlurU);
      const bgY = gpu.device.createBindGroup({
        layout: gpu.bglU1Tex1Samp,
        entries: [{ binding: 0, resource: uY }, { binding: 1, resource: gpu.linearSampler }, { binding: 2, resource: tmp.view! }],
      });
      pEnc = gpu.ensureEncoder();
      const p2 = pEnc.beginRenderPass({ colorAttachments: [{ view: dst.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
      p2.setViewport(0, 0, bw, bh, 0, 1);
      p2.setPipeline(detailBlurPipe);
      p2.setBindGroup(0, bgY);
      p2.draw(3);
      p2.end();

      gpu.releaseSurface(tmp);
      if (downSurf) gpu.releaseSurface(downSurf);
      return dst;
    };

    const coarseScale = (width >= 320 && height >= 180) ? (fineRadius * 4 >= 6 ? 0.25 : 0.5) : 1;
    const fineSurf = sharpen !== 0 ? runDetailBlur(graded.view!, fineRadius, 1) : null;
    const coarseSurf = clarity !== 0 ? runDetailBlur(graded.view!, fineRadius * 4, coarseScale) : null;
    const out = gpu.acquireSurface(width, height, region, outFmt);
    const { detailBuf, detailF32, detailU32 } = gpu;
    detailF32[0] = sharpen;
    detailF32[1] = clarity;
    detailF32[2] = 0.75 * Math.abs(vignette);
    detailF32[3] = vignette < 0 ? 1.0 : 0.0;
    detailF32[4] = (16 / 255) * grain;
    detailF32[5] = 1080 / Math.min(reference.width, reference.height);
    detailU32[6] = Math.imul((grain ? host.grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0;
    detailU32[7] = (gradedFmt === FLOAT16_FORMAT ? 1 : 0) | (outFmt === FLOAT16_FORMAT ? 2 : 0);
    detailF32[8] = region.x; detailF32[9] = region.y; detailF32[10] = region.width; detailF32[11] = region.height;
    detailF32[12] = reference.x; detailF32[13] = reference.y; detailF32[14] = reference.width; detailF32[15] = reference.height;
    const uDetail = gpu.writeUniformBytes(new Uint8Array(detailBuf));
    const bgDetail = gpu.device.createBindGroup({
      layout: gpu.bglU1Tex3Samp,
      entries: [
        { binding: 0, resource: uDetail },
        { binding: 1, resource: gpu.linearSampler },
        { binding: 2, resource: graded.view! },
        { binding: 3, resource: fineSurf ? fineSurf.view! : graded.view! },
        { binding: 4, resource: coarseSurf ? coarseSurf.view! : graded.view! },
      ],
    });
    const dEnc = gpu.ensureEncoder();
    const dPass = dEnc.beginRenderPass({
      colorAttachments: [{ view: out.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    dPass.setViewport(0, 0, width, height, 0, 1);
    dPass.setPipeline(gpu.getFullPipeline("detail", outFmt));
    dPass.setBindGroup(0, bgDetail);
    dPass.draw(3);
    dPass.end();

    gpu.releaseSurface(inputSurf);
    gpu.releaseSurface(graded);
    if (fineSurf) gpu.releaseSurface(fineSurf);
    if (coarseSurf) gpu.releaseSurface(coarseSurf);
    return out;
  }

  return {
    getCustomPipeline,
    packCustomParams,
    precompileShaders,
    getEvaluator,
    runRgbTransfer,
    invalidateNode(nodeId: string): void {
      evaluatorCache.delete(nodeId);
    },
    clearTables(): void {
      for (const entry of lutTexCache.values()) gpu.destroyResource(entry.tex);
      lutTexCache.clear();
      gpu.resolveCorrection.clear();
    },
    pruneLive(liveNodeIds: ReadonlySet<string>): void {
      for (const id of [...evaluatorCache.keys()]) if (!liveNodeIds.has(id)) evaluatorCache.delete(id);
    },
    dispose(): void {
      for (const entry of lutTexCache.values()) { try { entry.tex.destroy(); } catch {} }
      lutTexCache.clear();
      customPipelineCache.clear();
      customPipelinePending.clear();
      customGroup0BglCache.clear();
      evaluatorCache.clear();
    },
  };
}
