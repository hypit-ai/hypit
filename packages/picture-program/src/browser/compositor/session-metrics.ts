import type { MutableCompositorRenderStats } from "./backend-contract.js";
import type { CompositorRenderStats } from "./types.js";

/**
 * Single Layer 2 owner of per-session compositor telemetry counters and
 * per-frame provisional-media state (`currentFrameProvisional`).
 *
 * Kept out of `CompositorBackend` so Layer 4 GPU drivers hold zero compositor
 * evaluation state or `CompositorHostDeps` references.
 */

export type CompositorSessionMetrics = {
  readonly stats: MutableCompositorRenderStats;
  currentFrameProvisional: boolean;
  reset(): void;
  snapshot(): CompositorRenderStats;
};

export function createCompositorRenderStats(): MutableCompositorRenderStats {
  return {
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
}

export function resetCompositorRenderStats(stats: MutableCompositorRenderStats): void {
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

export function createCompositorSessionMetrics(): CompositorSessionMetrics {
  const stats = createCompositorRenderStats();
  return {
    stats,
    currentFrameProvisional: false,
    reset(): void {
      resetCompositorRenderStats(stats);
    },
    snapshot(): CompositorRenderStats {
      return { ...stats };
    },
  };
}
