import { wgslCustomShaderHeader } from "./builtin-shaders.js";
import { normalizePictureSampler, type PictureSamplerSpec } from "./gpu-compositor.js";
import { wgslCommonPreludeForSource } from "./wgsl-common.js";

/**
 * Single owner of the WGSL module assembled around a custom fragment body: fullscreen vertex stage,
 * on-demand common helpers, sorted texture bindings from `@binding(2)`, then sorted `samp_*` samplers
 * with their `sample_*` helpers, and the `@group(1)` parameter block.
 */

export type CustomFragmentWgsl = {
  readonly code: string;
  /** Lines emitted before the author's source, used to map compiler errors back to it. */
  readonly headerLineCount: number;
  readonly inputNames: readonly string[];
  readonly samplerNames: readonly string[];
  readonly samplerSpecs: readonly PictureSamplerSpec[];
};

export function buildCustomFragmentWgsl(input: {
  readonly source: string;
  readonly inputNames: Iterable<string>;
  readonly samplers?: Readonly<Record<string, PictureSamplerSpec>> | undefined;
  readonly hasParams: boolean;
}): CustomFragmentWgsl {
  const inputNames = [...input.inputNames].sort();
  const samplers = input.samplers ?? {};
  const samplerNames = Object.keys(samplers).sort();
  const samplerSpecs = samplerNames.map(name => samplers[name]!);
  const texDecls = inputNames
    .map((name, idx) => `@group(0) @binding(${2 + idx}) var ${name}: texture_2d<f32>;`)
    .join("\n");
  const samplerDecls = samplerNames.map((name, idx) => {
    const { transparentU, transparentV } = normalizePictureSampler(samplerSpecs[idx]!);
    const decl = `@group(0) @binding(${2 + inputNames.length + idx}) var samp_${name}: sampler;`;
    const conds = [
      ...(transparentU ? ["uv.x >= 0.0 && uv.x <= 1.0"] : []),
      ...(transparentV ? ["uv.y >= 0.0 && uv.y <= 1.0"] : []),
    ];
    const helper = conds.length > 0
      ? `fn sample_${name}(uv: vec2<f32>, lod: f32) -> vec4<f32> { let c = textureSampleLevel(${name}, samp_${name}, uv, lod); return select(vec4<f32>(0.0), c, ${conds.join(" && ")}); }`
      : `fn sample_${name}(uv: vec2<f32>, lod: f32) -> vec4<f32> { return textureSampleLevel(${name}, samp_${name}, uv, lod); }`;
    return `${decl}\n${helper}`;
  }).join("\n");
  const paramsDecl = input.hasParams ? "\n@group(1) @binding(0) var<uniform> u: Params;\n" : "\n";
  const header = wgslCustomShaderHeader
    + wgslCommonPreludeForSource(input.source)
    + texDecls
    + (samplerDecls.length > 0 ? "\n" + samplerDecls : "")
    + paramsDecl;
  return {
    code: header + input.source,
    headerLineCount: header.split("\n").length - 1,
    inputNames,
    samplerNames,
    samplerSpecs,
  };
}
