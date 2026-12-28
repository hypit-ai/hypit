import type { CompositorBackend } from "./backend-contract.js";
import { createBuiltinPasses, type BuiltinPasses } from "./builtin-passes.js";
import {
  createCustomShaderRegistry,
  type CustomPipelineEntry,
  type CustomPipelineMeta,
  type CustomShaderRegistry,
} from "./custom-shaders.js";
import type { CompositorSessionMetrics } from "./session-metrics.js";
import type { CompositorHostDeps } from "./types.js";

export type { CustomPipelineEntry, CustomPipelineMeta };

/**
 * Facade composing declarative built-in fragment passes (`./builtin-passes.ts`)
 * and custom WGSL shader / evaluator management (`./custom-shaders.ts`).
 */
export type ShaderAndGradePasses = Omit<BuiltinPasses, "dispose"> & Omit<CustomShaderRegistry, "dispose"> & {
  dispose(): void;
};

export function createShaderAndGradePasses(
  gpu: CompositorBackend,
  host: CompositorHostDeps,
  metrics: CompositorSessionMetrics,
): ShaderAndGradePasses {
  const builtin = createBuiltinPasses(gpu, host);
  const custom = createCustomShaderRegistry(gpu, host, metrics);

  return {
    ensureCustomPipeline: custom.ensureCustomPipeline,
    packCustomParamsBytes: custom.packCustomParamsBytes,
    precompileShaders: custom.precompileShaders,
    getEvaluator: custom.getEvaluator,
    runColorSpaceConvert: builtin.runColorSpaceConvert,
    runGaussianBlur: builtin.runGaussianBlur,
    runBorder: builtin.runBorder,
    runShadowComp: builtin.runShadowComp,
    runDissolve: builtin.runDissolve,
    runAlphaMix: builtin.runAlphaMix,
    runBlend: builtin.runBlend,
    runVideoNorm: builtin.runVideoNorm,
    runVideoNormYuv: builtin.runVideoNormYuv,
    runImageNorm16: builtin.runImageNorm16,
    runRgbTransfer: builtin.runRgbTransfer,
    invalidateNode: custom.invalidateNode,
    clearTables: builtin.clearTables,
    pruneLive: custom.pruneLive,
    dispose(): void {
      builtin.dispose();
      custom.dispose();
    },
  };
}
