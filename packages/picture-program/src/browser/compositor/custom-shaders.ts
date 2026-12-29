import {
  decimalToRational,
  rational,
} from "@hypit/temporal/algebra";
import type {
  PictureSamplerSpec,
  PictureUniformValue,
} from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { makeSampleInstant, type SampleInstant } from "../../temporal-footprint.js";
import { wgslCustomShaderHeader } from "../../builtin-shaders.js";
import { wgslCommonPreludeForSource } from "../../wgsl-common.js";
import {
  wgslShaderUsesSpatialVelocity,
  type WgslParamsLayout,
} from "../../wgsl-params.js";
import {
  evalAnimatedParamOn,
  evalAnimatedParamTangentOn,
  evalAnimatedParamVisibleOn,
} from "../animation-eval.js";
import { createBuiltinEvaluator } from "../builtin-evaluators.js";
import type {
  BackendFragmentProgram,
  CompositorBackend,
} from "./backend-contract.js";
import type { CompositorSessionMetrics } from "./session-metrics.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorHostDeps,
  type OffscreenSurfaceFormat,
  type RuntimeCompositorNode,
} from "./types.js";

/**
 * Single Layer 2 owner of custom WGSL shader preparation, bounded compiled pipeline caching,
 * uniform buffer packing, startup precompilation, and builtin/script evaluator caching.
 */

export type CustomPipelineMeta = {
  readonly nodeId?: string;
  readonly passId?: string;
};

export type CustomPipelineEntry = {
  readonly program: BackendFragmentProgram;
  readonly sortedNames: readonly string[];
  readonly sortedSamplerNames: readonly string[];
  readonly samplerSpecs: readonly PictureSamplerSpec[];
  readonly usesSpatialVelocity: boolean;
  readonly layout: WgslParamsLayout | null;
  readonly scratchBuf: ArrayBuffer | null;
  validatedDraw: boolean;
};

type EvaluatorAnimHost = {
  readonly animatedParams?: unknown;
  readonly controls?: unknown;
};

type EvaluatorCacheEntry = {
  readonly key: string;
  readonly frameRateKey: string;
  readonly data: unknown;
  readonly resources: unknown;
  readonly controls: unknown;
  readonly animatedParams: unknown;
  readonly reference: PictureRect;
  readonly hostRef: { current: EvaluatorAnimHost };
  readonly fn: (inst: SampleInstant, ...scriptArgs: unknown[]) => unknown;
};

export type CustomShaderRegistry = {
  ensureCustomPipeline(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format?: OffscreenSurfaceFormat,
    meta?: CustomPipelineMeta,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
  ): Promise<CustomPipelineEntry>;
  packCustomParamsBytes(
    entry: { readonly layout: WgslParamsLayout | null; readonly scratchBuf: ArrayBuffer | null },
    uniforms: Readonly<Record<string, PictureUniformValue>> | undefined,
  ): Uint8Array;
  precompileShaders(): Promise<void>;
  getEvaluator(nodeId: string, node: RuntimeCompositorNode): ((inst: SampleInstant, ...scriptArgs: unknown[]) => unknown) | null;
  invalidateNode(nodeId: string): void;
  pruneLive(liveNodeIds: ReadonlySet<string>): void;
  dispose(): void;
};

export function createCustomShaderRegistry(
  gpu: CompositorBackend,
  host: CompositorHostDeps,
  metrics: CompositorSessionMetrics,
): CustomShaderRegistry {
  const evaluatorCache = new Map<string, EvaluatorCacheEntry>();
  const customPipelineCache = new Map<string, CustomPipelineEntry>();
  const customPipelinePromises = new Map<string, Promise<CustomPipelineEntry>>();
  const customPipelineErrors = new Map<string, Error>();

  function formatCustomPipelineLabel(shaderIndex: number, meta?: CustomPipelineMeta): string {
    if (meta?.nodeId && meta?.passId) return `Shader "${meta.nodeId}" pass "${meta.passId}"`;
    if (meta?.passId) return `Shader pass "${meta.passId}"`;
    if (meta?.nodeId) return `Shader "${meta.nodeId}"`;
    return `Shader #${shaderIndex}`;
  }

  function prepareCustomPipelineDesc(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
  ) {
    const comp = host.getState().document.compositor;
    const src = comp.shaders[shaderIndex]!;
    const layout = comp.shaderLayouts?.[shaderIndex] ?? null;
    const sortedNames = Object.keys(passInputs).sort();
    const sortedSamplerNames = passSamplers ? Object.keys(passSamplers).sort() : [];
    const samplerSpecs = sortedSamplerNames.map(name => passSamplers![name]!);
    const samplerSig = sortedSamplerNames.map((name, i) => {
      const s = samplerSpecs[i]!;
      const u = s.addressModeU ?? s.addressMode ?? "clamp-to-edge";
      const v = s.addressModeV ?? s.addressMode ?? "clamp-to-edge";
      const f = s.filter ?? "linear";
      return `${name}:${u}:${v}:${f}`;
    }).join(",");
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const cacheFmt = gpu.formatSpecificPrograms ? fmt : "any";
    const key = src + "\0" + sortedNames.join(",") + "\0" + samplerSig + "\0" + (layout ? "1" : "0") + "\0" + cacheFmt;
    const texDecls = sortedNames.map((name, idx) => "@group(0) @binding(" + (2 + idx) + ") var " + name + ": texture_2d<f32>;").join("\n");
    const samplerDecls = sortedSamplerNames.map((name, sIdx) => {
      const s = samplerSpecs[sIdx]!;
      const u = s.addressModeU ?? s.addressMode ?? "clamp-to-edge";
      const v = s.addressModeV ?? s.addressMode ?? "clamp-to-edge";
      const bindingIdx = 2 + sortedNames.length + sIdx;
      const decl = `@group(0) @binding(${bindingIdx}) var samp_${name}: sampler;`;
      const conds: string[] = [];
      if (u === "transparent-border") conds.push("uv.x >= 0.0 && uv.x <= 1.0");
      if (v === "transparent-border") conds.push("uv.y >= 0.0 && uv.y <= 1.0");
      const helper = conds.length > 0
        ? `fn sample_${name}(uv: vec2<f32>, lod: f32) -> vec4<f32> { let c = textureSampleLevel(${name}, samp_${name}, uv, lod); return select(vec4<f32>(0.0), c, ${conds.join(" && ")}); }`
        : `fn sample_${name}(uv: vec2<f32>, lod: f32) -> vec4<f32> { return textureSampleLevel(${name}, samp_${name}, uv, lod); }`;
      return `${decl}\n${helper}`;
    }).join("\n");
    const paramsDecl = layout ? "\n@group(1) @binding(0) var<uniform> u: Params;\n" : "\n";
    const commonPrelude = wgslCommonPreludeForSource(src);
    const header = wgslCustomShaderHeader + commonPrelude + texDecls + (samplerDecls.length > 0 ? "\n" + samplerDecls : "") + paramsDecl;
    const headerLineCount = header.split("\n").length - 1;
    const code = header + src;
    const usesSpatialVelocity = wgslShaderUsesSpatialVelocity(src);
    return { key, code, headerLineCount, sortedNames, sortedSamplerNames, samplerSpecs, usesSpatialVelocity, layout, format: fmt };
  }

  function ensureCustomPipeline(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    meta?: CustomPipelineMeta,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
  ): Promise<CustomPipelineEntry> {
    const prep = prepareCustomPipelineDesc(shaderIndex, passInputs, format, passSamplers);
    const cached = customPipelineCache.get(prep.key);
    if (cached !== undefined) {
      // Promote to MRU so hot R5.2 shaders stay resident under bounded cache eviction.
      customPipelineCache.delete(prep.key);
      customPipelineCache.set(prep.key, cached);
      return Promise.resolve(cached);
    }
    const cachedError = customPipelineErrors.get(prep.key);
    if (cachedError !== undefined) return Promise.reject(cachedError);
    const inflight = customPipelinePromises.get(prep.key);
    if (inflight !== undefined) return inflight;

    const label = formatCustomPipelineLabel(shaderIndex, meta);
    const compilePromise = (async (): Promise<CustomPipelineEntry> => {
      gpu.assertAlive(`compile-shader:${label}`);
      const textures = prep.sortedNames.map((_, idx) => ({
        binding: 2 + idx,
        sampleType: "float" as const,
        dimension: "2d" as const,
      }));
      const samplers: { readonly binding: number; readonly spec: PictureSamplerSpec | "linear" }[] = [
        { binding: 1, spec: "linear" },
        ...prep.samplerSpecs.map((spec, sIdx) => ({
          binding: 2 + prep.sortedNames.length + sIdx,
          spec,
        })),
      ];
      const program = await gpu.compileFragmentProgramAsync({
        label,
        wgsl: prep.code,
        vsEntry: "vs_full",
        fsEntry: "main",
        format: prep.format,
        hasUniform0: true,
        hasUniform1: prep.layout !== null,
        textures,
        samplers,
        blend: "none",
        headerLineCount: prep.headerLineCount,
      });
      gpu.assertAlive(`compile-shader-complete:${label}`);
      const entry: CustomPipelineEntry = {
        program,
        sortedNames: prep.sortedNames,
        sortedSamplerNames: prep.sortedSamplerNames,
        samplerSpecs: prep.samplerSpecs,
        usesSpatialVelocity: prep.usesSpatialVelocity,
        layout: prep.layout,
        scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null,
        validatedDraw: false,
      };
      if (customPipelineCache.size >= 128) {
        const oldestKey = customPipelineCache.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = customPipelineCache.get(oldestKey);
          customPipelineCache.delete(oldestKey);
          oldest?.program.destroy?.();
        }
      }
      customPipelineCache.set(prep.key, entry);
      return entry;
    })().catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      if (gpu.isAlive()) {
        if (customPipelineErrors.size >= 64) customPipelineErrors.clear();
        customPipelineErrors.set(prep.key, error);
      }
      throw error;
    }).finally(() => {
      customPipelinePromises.delete(prep.key);
    });

    customPipelinePromises.set(prep.key, compilePromise);
    return compilePromise;
  }

  function packCustomParamsBytes(
    entry: { readonly layout: WgslParamsLayout | null; readonly scratchBuf: ArrayBuffer | null },
    uniforms: Readonly<Record<string, PictureUniformValue>> | undefined,
  ): Uint8Array {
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
    return u8;
  }

  async function precompileShaders(): Promise<void> {
    if (!gpu.isAlive()) return;
    const comp = host.getState().document.compositor;
    if (!comp || !comp.nodes) return;
    const precomputedFormats = comp.nodeSurfaceFormats;
    const descriptors: {
      readonly shaderIndex: number;
      readonly inputs: Readonly<Record<string, string>>;
      readonly format: OffscreenSurfaceFormat;
      readonly meta: CustomPipelineMeta;
      readonly samplers: Readonly<Record<string, PictureSamplerSpec>> | undefined;
    }[] = [];
    for (const [nodeId, node] of Object.entries(comp.nodes)) {
      if (node.kind === "shader") {
        const nodeFmt: OffscreenSurfaceFormat = precomputedFormats?.[nodeId] === "rgba16f" ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const feedbackSourcePrec = new Map<string, OffscreenSurfaceFormat>();
        if (node.feedback !== undefined) {
          for (const spec of Object.values(node.feedback.buffers)) {
            const want = spec.precision === "rgba8" ? OFFSCREEN_FORMAT : FLOAT16_FORMAT;
            if (feedbackSourcePrec.get(spec.source) !== FLOAT16_FORMAT) {
              feedbackSourcePrec.set(spec.source, want);
            }
          }
        }
        const lastIdx = node.passes.length - 1;
        for (let i = 0; i < node.passes.length; i++) {
          const pass = node.passes[i]!;
          const fbFmt = feedbackSourcePrec.get(pass.id);
          const passFmt: OffscreenSurfaceFormat = pass.precision === "rgba16f"
            ? FLOAT16_FORMAT
            : pass.precision === "rgba8"
              ? OFFSCREEN_FORMAT
              : fbFmt !== undefined
                ? fbFmt
                : (node.precision === "rgba16f" || (i === lastIdx && nodeFmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
          descriptors.push({
            shaderIndex: pass.shader,
            inputs: pass.inputs,
            format: passFmt,
            meta: { nodeId, passId: pass.id },
            samplers: pass.samplers,
          });
        }
      }
    }
    // Compile in bounded chunks and yield between batches so heavy R5.2 timelines do not starve worker RPC.
    const BATCH_SIZE = 4;
    for (let i = 0; i < descriptors.length; i += BATCH_SIZE) {
      if (!gpu.isAlive() || host.getState().document.compositor !== comp) return;
      const chunk = descriptors.slice(i, i + BATCH_SIZE);
      await Promise.all(
        chunk.map(d => ensureCustomPipeline(d.shaderIndex, d.inputs, d.format, d.meta, d.samplers)),
      );
      if (i + BATCH_SIZE < descriptors.length) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    }
  }

  function getEvaluator(nodeId: string, node: RuntimeCompositorNode): ((inst: SampleInstant, ...scriptArgs: unknown[]) => unknown) | null {
    const builtinId = "builtinEvaluator" in node ? node.builtinEvaluator : undefined;
    const evalIdx = "evaluate" in node ? node.evaluate : undefined;
    if (builtinId === undefined && evalIdx === undefined) return null;
    const state = host.getState();
    const cacheKey = builtinId !== undefined
      ? `builtin:${builtinId}`
      : `script:${state.document.compositor.evaluators[evalIdx!]!}`;
    const frameRateKey = `${state.frameRate.numerator}/${state.frameRate.denominator}`;
    const nodeControls = "controls" in node ? node.controls : undefined;
    const nodeAnimParams = "animatedParams" in node ? node.animatedParams : undefined;
    const nodeData = "data" in node ? node.data : undefined;
    const nodeResources = "resources" in node ? node.resources : undefined;
    const animHost = node as EvaluatorAnimHost;
    const cached = evaluatorCache.get(nodeId);
    if (
      cached && cached.key === cacheKey && cached.frameRateKey === frameRateKey && cached.data === nodeData
      && cached.resources === nodeResources
      && cached.controls === nodeControls && cached.animatedParams === nodeAnimParams
      && cached.reference === node.reference
    ) {
      cached.hostRef.current = animHost;
      return cached.fn;
    }
    const hostRef: { current: EvaluatorAnimHost } = { current: animHost };
    let typedFn: (inst: SampleInstant, ...scriptArgs: unknown[]) => unknown;
    if (builtinId !== undefined) {
      const builtinContext = Object.freeze({
        reference: Object.freeze({ ...node.reference }),
        frameRate: state.frameRate.numerator / state.frameRate.denominator,
        resource(id: string) {
          return nodeResources?.[id];
        },
        param<T = unknown>(name: string, inst: SampleInstant, fallback?: T): T {
          return evalAnimatedParamOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamOn>[1], name, inst, fallback) as T;
        },
        paramTangent(name: string, inst: SampleInstant) {
          return evalAnimatedParamTangentOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamTangentOn>[1], name, inst);
        },
        paramVisible(name: string, inst: SampleInstant) {
          return evalAnimatedParamVisibleOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamVisibleOn>[1], name, inst);
        },
        controlTimeRat(name: string, inst: SampleInstant) {
          return host.timeEval.readControlTimeRat(nodeControls, name, inst);
        },
      });
      const nativeFn = createBuiltinEvaluator(builtinId, nodeData, builtinContext);
      typedFn = (inst: SampleInstant) => {
        metrics.stats.builtinEvaluatorCalls += 1;
        return nativeFn(inst);
      };
    } else {
      let activeInstant: SampleInstant | undefined;
      const resolveScriptInstant = (frame?: number): SampleInstant => {
        if (activeInstant !== undefined && (frame === undefined || frame === activeInstant.progFrame)) {
          return activeInstant;
        }
        const curState = host.getState();
        const pfRat = frame === undefined ? rational(0n) : (Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame));
        return makeSampleInstant(pfRat, { frameRate: curState.frameRate });
      };
      const scriptContext = Object.freeze({
        reference: Object.freeze({ ...node.reference }),
        frameRate: state.frameRate.numerator / state.frameRate.denominator,
        resource(id: string) {
          return nodeResources?.[id];
        },
        param<T = unknown>(name: string, frame?: number, fallback?: T): T {
          return evalAnimatedParamOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamOn>[1], name, resolveScriptInstant(frame), fallback) as T;
        },
        paramTangent(name: string, frame?: number) {
          return evalAnimatedParamTangentOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamTangentOn>[1], name, resolveScriptInstant(frame));
        },
        paramVisible(name: string, frame?: number) {
          return evalAnimatedParamVisibleOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamVisibleOn>[1], name, resolveScriptInstant(frame));
        },
        controlPosition(name: string, frame?: number) {
          return host.timeEval.controlPosition(nodeControls, name, resolveScriptInstant(frame));
        },
      });
      const script = state.document.compositor.evaluators[evalIdx!]!;
      const factory = new Function("data", "context", script) as (data: unknown, ctx: unknown) => unknown;
      const fn = factory(structuredClone(nodeData), scriptContext);
      if (typeof fn !== "function") throw new Error("Picture compositor evaluator must return a function.");
      const scriptFn = fn as (...args: unknown[]) => unknown;
      typedFn = (inst: SampleInstant, ...scriptArgs: unknown[]) => {
        const prev = activeInstant;
        activeInstant = inst;
        try {
          return scriptArgs.length > 0 ? scriptFn(...scriptArgs) : scriptFn(inst.progFrame);
        } finally {
          activeInstant = prev;
        }
      };
    }
    evaluatorCache.set(nodeId, {
      key: cacheKey,
      frameRateKey,
      data: nodeData,
      resources: nodeResources,
      controls: nodeControls,
      animatedParams: nodeAnimParams,
      reference: node.reference,
      hostRef,
      fn: typedFn,
    });
    return typedFn;
  }

  return {
    ensureCustomPipeline,
    packCustomParamsBytes,
    precompileShaders,
    getEvaluator,
    invalidateNode(nodeId: string): void {
      evaluatorCache.delete(nodeId);
    },
    pruneLive(liveNodeIds: ReadonlySet<string>): void {
      for (const id of [...evaluatorCache.keys()]) if (!liveNodeIds.has(id)) evaluatorCache.delete(id);
    },
    dispose(): void {
      for (const entry of customPipelineCache.values()) entry.program.destroy?.();
      customPipelineCache.clear();
      customPipelinePromises.clear();
      customPipelineErrors.clear();
      evaluatorCache.clear();
    },
  };
}
