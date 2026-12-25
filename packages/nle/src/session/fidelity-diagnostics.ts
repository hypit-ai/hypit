import type { ProjectAssetCatalogEntry } from "@hypit/media/asset/service";
import {
  pictureTimeMapSpeedBounds,
  type PictureFrameRate,
  type PictureTimeMapStage,
} from "@hypit/picture-program";
import {
  compareExactTemporalValues,
  exactTemporalZero,
} from "@hypit/temporal/algebra";
import { resolveNleProcess } from "../managed-parameters.js";
import { nleCompositionDuration, nleItemEnd } from "../project.js";
import type {
  NleComposition,
  NleMediaPictureItem,
  NlePictureLayer,
  NlePictureProcess,
  NleProject,
} from "../types.js";
import { isNlePictureSpace, isNlePictureStack } from "../types.js";

export type NleRenderFidelityWarningCode =
  | "slow-motion-frame-repeat"
  | "motion-blur-static-video"
  | "linear-highlight-clipping";

export type NleRenderFidelityWarning = {
  readonly owner: "nle";
  readonly code: NleRenderFidelityWarningCode;
  readonly message: string;
  readonly compositionId: string;
  readonly itemId: string;
};

export type NleFidelityAssetInfo = ProjectAssetCatalogEntry;

const HDR_OR_LOG_TRANSFERS = new Set([
  "pq",
  "smpte2084",
  "hlg",
  "arib-std-b67",
  "apple-log",
  "d-log-m",
  "n-log",
  "s-log2",
  "s-log3",
  "slog3",
  "logc3",
  "logc4",
  "arri-logc",
  "red-log3g10",
  "v-log",
  "f-log",
  "f-log2",
  "c-log2",
  "c-log3",
]);

function hasAnimatedTracks(animations: Readonly<Record<string, unknown>> | undefined): boolean {
  if (animations === undefined) return false;
  for (const track of Object.values(animations)) {
    if (track === null || typeof track !== "object") continue;
    const candidate = track as { readonly keyframes?: readonly unknown[]; readonly project3d?: unknown };
    if (candidate.project3d !== undefined) return true;
    if (Array.isArray(candidate.keyframes) && candidate.keyframes.length >= 2) return true;
  }
  return false;
}

function formatRateNumber(value: number): string {
  return Number(value.toFixed(3)).toString();
}

function isNearestReconstruction(item: NleMediaPictureItem): boolean {
  return item.reconstruction === undefined || item.reconstruction.using.symbol === "nearest";
}

function hasAnimatedProcesses(project: NleProject, processes: readonly NlePictureProcess[] | undefined): boolean {
  for (const process of processes ?? []) {
    if (!process.enabled) continue;
    const resolved = resolveNleProcess(project, process);
    if (hasAnimatedTracks(resolved.animations as Readonly<Record<string, unknown>> | undefined)) return true;
    if (process.mask?.kind === "path" && hasAnimatedTracks(process.mask.animations as Readonly<Record<string, unknown>> | undefined)) {
      return true;
    }
    if (process.activeRange !== undefined) return true;
  }
  return false;
}

function numericTrackValues(
  animations: Readonly<Record<string, unknown>> | undefined,
  key: string,
): readonly number[] | undefined {
  const track = animations?.[key];
  if (track === null || typeof track !== "object") return undefined;
  const keyframes = (track as { readonly keyframes?: readonly { readonly value?: unknown }[] }).keyframes;
  if (!Array.isArray(keyframes) || keyframes.length === 0) return undefined;
  const values: number[] = [];
  for (const kf of keyframes) {
    if (typeof kf?.value === "number" && Number.isFinite(kf.value)) values.push(kf.value);
  }
  return values.length > 0 ? values : undefined;
}

function processHasDisplayRolloff(project: NleProject, process: NlePictureProcess): boolean {
  if (!process.enabled) return false;
  const resolved = resolveNleProcess(project, process);
  const params = resolved.parameters as Readonly<Record<string, unknown>> | undefined;
  const animations = resolved.animations as Readonly<Record<string, unknown>> | undefined;
  if (params !== undefined) {
    const rolloffAnim = numericTrackValues(animations, "rolloff");
    if (rolloffAnim !== undefined) {
      if (rolloffAnim.every(v => v > 1e-4)) return true;
    } else {
      const rolloff = Number(params.rolloff ?? 0);
      if (Number.isFinite(rolloff) && rolloff > 1e-4) return true;
    }
    if (params.lut !== undefined && params.lut !== "" && params.lut !== null) return true;
    if (params.displayTransform !== undefined && params.displayTransform !== "none") return true;
  }
  if (process.assets !== undefined && Object.keys(process.assets).some(k => /lut/iu.test(k))) return true;
  return /tonemap|tone-map|rolloff|aces|agx|display-transform/iu.test(process.operator.symbol);
}

function processCanAmplifySuperWhite(project: NleProject, process: NlePictureProcess): boolean {
  if (!process.enabled) return false;
  const resolved = resolveNleProcess(project, process);
  const params = resolved.parameters as Readonly<Record<string, unknown>> | undefined;
  const animations = resolved.animations as Readonly<Record<string, unknown>> | undefined;
  if (params !== undefined) {
    const exposure = Number(params.exposure ?? 0);
    if (Number.isFinite(exposure) && exposure > 0.05) return true;
    const gain = Number(params.gain ?? 1);
    if (Number.isFinite(gain) && gain > 1.05) return true;
    const brightness = Number(params.brightness ?? 0);
    if (Number.isFinite(brightness) && brightness > 0.05) return true;
  }
  if (animations !== undefined) {
    const exposureVals = numericTrackValues(animations, "exposure");
    if (exposureVals?.some(v => v > 0.05)) return true;
    const gainVals = numericTrackValues(animations, "gain");
    if (gainVals?.some(v => v > 1.05)) return true;
    const brightnessVals = numericTrackValues(animations, "brightness");
    if (brightnessVals?.some(v => v > 0.05)) return true;
  }
  return false;
}

function applyProcessesLinearHighlightState(
  project: NleProject,
  initialSuperWhite: boolean,
  processes: readonly NlePictureProcess[] | undefined,
  allowFullFrameRolloff = true,
): boolean {
  let superWhite = initialSuperWhite;
  if (processes === undefined) return superWhite;
  for (const proc of processes) {
    if (!proc.enabled) continue;
    if (processCanAmplifySuperWhite(project, proc)) superWhite = true;
    if (
      allowFullFrameRolloff
      && proc.mask === undefined
      && proc.activeRange === undefined
      && processHasDisplayRolloff(project, proc)
    ) {
      superWhite = false;
    }
  }
  return superWhite;
}

/**
 * Inspect a Composition (and any enabled nested Compositions) for objective non-fatal render
 * fidelity hazards: nearest-frame slow-motion repetition, rotary-shutter motion blur on stationary
 * video (including stack/space-level `<motion-blur>`), and unclamped linear-sRGB highlight clipping.
 */
export function collectNleRenderFidelityWarnings(input: {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly assetsByPath: ReadonlyMap<string, NleFidelityAssetInfo>;
  readonly frameRate?: PictureFrameRate;
}): readonly NleRenderFidelityWarning[] {
  const { project, composition, assetsByPath } = input;
  const targetRate = input.frameRate ?? project.editRate;
  const editFps = targetRate.numerator / targetRate.denominator;
  const compositionsById = new Map(project.compositions.map(comp => [comp.id, comp] as const));
  const activeStack = new Set<string>();
  const emittedKeys = new Set<string>();
  const warnings: NleRenderFidelityWarning[] = [];
  const pushWarning = (warning: NleRenderFidelityWarning): void => {
    const key = `${warning.code}\u0000${warning.compositionId}\u0000${warning.itemId}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    warnings.push(warning);
  };

  const inspectComposition = (
    comp: NleComposition,
    parentAncestorAnimated: boolean,
    parentAncestorMotionBlur: boolean,
    parentIsLinear: boolean,
    parentTimeStages: readonly PictureTimeMapStage[],
  ): boolean => {
    if (activeStack.has(comp.id)) return false;
    activeStack.add(comp.id);
    try {
      const isLinearComp = comp.picture.colorSpace === "linear-srgb";
      const compDuration = nleCompositionDuration(project, comp);
      const zero = exactTemporalZero();

      const inspectLayers = (
        layers: readonly NlePictureLayer[],
        initialSuperWhite: boolean,
        ancestorAnimated: boolean,
        ancestorMotionBlur: boolean,
      ): boolean => {
        let unprotectedSuperWhite = initialSuperWhite;
        for (const layer of layers) {
          if (!layer.enabled) continue;
          if (isNlePictureStack(layer)) {
            const stackAnimated = ancestorAnimated
              || hasAnimatedTracks(layer.animations as Readonly<Record<string, unknown>> | undefined)
              || layer.transform?.parent !== undefined
              || (layer.isolate === true && hasAnimatedProcesses(project, layer.processes));
            const stackMotionBlur = ancestorMotionBlur || (layer.isolate === true && layer.motionBlur !== undefined);
            if (layer.isolate === true) {
              let stackSuperWhite = inspectLayers(layer.tracks, false, stackAnimated, stackMotionBlur);
              if (isLinearComp) {
                stackSuperWhite = applyProcessesLinearHighlightState(project, stackSuperWhite, layer.processes);
                if (layer.blendMode === "add") unprotectedSuperWhite = true;
                else if (stackSuperWhite) unprotectedSuperWhite = true;
              }
            } else {
              unprotectedSuperWhite = inspectLayers(layer.tracks, unprotectedSuperWhite, stackAnimated, stackMotionBlur);
            }
            continue;
          }
          if (isNlePictureSpace(layer)) {
            const cameraAnimated = layer.camera?.enabled === true
              && layer.camera.items.some(shot =>
                shot.enabled
                && (hasAnimatedTracks(shot.animations as Readonly<Record<string, unknown>> | undefined)
                  || shot.camera.parent !== undefined));
            const spaceAnimated = ancestorAnimated || cameraAnimated
              || hasAnimatedTracks(layer.animations as Readonly<Record<string, unknown>> | undefined);
            const spaceMotionBlur = ancestorMotionBlur || layer.motionBlur !== undefined;
            const spaceSuperWhite = inspectLayers(layer.tracks, false, spaceAnimated, spaceMotionBlur);
            if (isLinearComp && (layer.blendMode === "add" || spaceSuperWhite)) {
              unprotectedSuperWhite = true;
            }
            continue;
          }

          for (const item of layer.items) {
            if (!item.enabled) continue;
            if (item.kind === "adjust") {
              if (isLinearComp) {
                const coversFullComp = compareExactTemporalValues(item.start, zero) <= 0
                  && compareExactTemporalValues(nleItemEnd(item), compDuration) >= 0;
                unprotectedSuperWhite = applyProcessesLinearHighlightState(
                  project,
                  unprotectedSuperWhite,
                  item.processes,
                  item.mask === undefined && coversFullComp,
                );
              }
              continue;
            }
            if (item.kind !== "present") continue;

            let itemSuperWhite = false;
            if (item.source === "composition") {
              const nested = compositionsById.get(item.composition);
              if (nested !== undefined) {
                const nestedAnimated = ancestorAnimated
                  || hasAnimatedTracks(item.picture.animations as Readonly<Record<string, unknown>> | undefined)
                  || item.picture.transform?.parent !== undefined
                  || hasAnimatedProcesses(project, item.picture.processes);
                const nestedMotionBlur = ancestorMotionBlur || item.picture.motionBlur !== undefined;
                const nestedStages: readonly PictureTimeMapStage[] = [...parentTimeStages, item.sourceTime];
                const nestedSuperWhite = inspectComposition(nested, nestedAnimated, nestedMotionBlur, isLinearComp, nestedStages);
                if (isLinearComp && nested.picture.colorSpace === "linear-srgb" && nestedSuperWhite) {
                  itemSuperWhite = true;
                }
              }
            } else if (item.source === "media") {
              const asset = assetsByPath.get(item.asset.path);
              const picture = asset !== undefined && "picture" in asset ? asset.picture : undefined;
              const transfer = picture?.picture?.colorTransfer;
              if (isLinearComp && transfer !== undefined && HDR_OR_LOG_TRANSFERS.has(transfer.toLowerCase())) {
                itemSuperWhite = true;
              }
              if (picture?.kind === "signal") {
                const avg = picture.averageFrameRate;
                const sourceFps = avg !== undefined && avg.denominator > 0 ? avg.numerator / avg.denominator : undefined;
                const stages: readonly PictureTimeMapStage[] = [...parentTimeStages, item.sourceTime];
                const speed = pictureTimeMapSpeedBounds({ stages });
                const isFrozen = speed.max <= 1e-4;
                // 1. Slow-motion repeated frames with default/nearest reconstruction.
                if (!speed.hasPosterize && isNearestReconstruction(item)) {
                  if (!isFrozen && speed.minPositive !== undefined && speed.minPositive < 0.99) {
                    const minRate = speed.minPositive;
                    if (sourceFps !== undefined) {
                      const effectiveFps = sourceFps * minRate;
                      if (effectiveFps < editFps * 0.95) {
                        pushWarning({
                          owner: "nle",
                          code: "slow-motion-frame-repeat",
                          compositionId: comp.id,
                          itemId: item.id,
                          message:
                            `Item "${item.id}" slows ${formatRateNumber(sourceFps)}fps video to ${formatRateNumber(minRate)}x `
                            + `(~${effectiveFps.toFixed(1)} unique source fps in a ${formatRateNumber(editFps)}fps composition) `
                            + `with nearest-frame reconstruction, which will repeat source frames. `
                            + `Use @hypit/motion-fine#optical-flow reconstruction, frame-blend reconstruction, or higher-fps footage for smooth slow motion.`,
                        });
                      }
                    } else if (minRate < 0.95) {
                      pushWarning({
                        owner: "nle",
                        code: "slow-motion-frame-repeat",
                        compositionId: comp.id,
                        itemId: item.id,
                        message:
                          `Item "${item.id}" slows video to ${formatRateNumber(minRate)}x with nearest-frame reconstruction, `
                          + `which may repeat source frames. Use @hypit/motion-fine#optical-flow reconstruction, frame-blend reconstruction, or higher-fps footage for smooth slow motion.`,
                      });
                    }
                  }
                }

                // 2. Rotary shutter <motion-blur> (item-level or enclosing stack/space-level) on stationary/frozen video.
                if (item.picture.motionBlur !== undefined || ancestorMotionBlur) {
                  const hasOwnMotion = hasAnimatedTracks(item.picture.animations as Readonly<Record<string, unknown>> | undefined)
                    || item.picture.transform?.parent !== undefined;
                  const reconSym = item.reconstruction?.using.symbol;
                  const maxSpeed = isFrozen ? 0 : speed.max;
                  const effectiveMaxFps = (sourceFps ?? editFps) * maxSpeed;
                  const hasMultiFrameShutterVideo = !isFrozen && (
                    effectiveMaxFps > editFps * 1.01
                    || reconSym === "optical-flow"
                    || reconSym === "frame-blend"
                  );
                  if (!hasOwnMotion && !ancestorAnimated && !hasAnimatedProcesses(project, item.picture.processes) && !hasMultiFrameShutterVideo) {
                    pushWarning({
                      owner: "nle",
                      code: "motion-blur-static-video",
                      compositionId: comp.id,
                      itemId: item.id,
                      message:
                        `Item "${item.id}" enables <motion-blur> on a stationary video layer without layer/camera/process motion or accelerated/high-fps/continuous video time. `
                        + `Rotary shutter <motion-blur> integrates layer/camera motion and multi-frame high-fps/accelerated video across shutter sub-samples; for in-frame subject motion blur at 1x, add @hypit/motion-fine#pixel-motion-blur.`,
                    });
                  }
                }
              }
            }

            if (isLinearComp) {
              itemSuperWhite = applyProcessesLinearHighlightState(project, itemSuperWhite, item.picture.processes);
              if (item.picture.blendMode === "add" || itemSuperWhite) {
                unprotectedSuperWhite = true;
              }
            }
          }
        }
        return unprotectedSuperWhite;
      };

      const unprotectedSuperWhite = inspectLayers(
        comp.picture.tracks,
        false,
        parentAncestorAnimated,
        parentAncestorMotionBlur,
      );

      // 3. Linear-sRGB composition with unprotected HDR/additive/amplified highlights and no root display transform, rolloff, or display LUT.
      // When embedded inside a parent linear-srgb composition, propagate the super-white state upward so a parent display transform or rolloff can protect it.
      const hasRootDisplayTransform = comp.picture.displayTransform === "filmic" || comp.picture.displayTransform === "agx";
      if (isLinearComp && unprotectedSuperWhite && !parentIsLinear && !hasRootDisplayTransform) {
        pushWarning({
          owner: "nle",
          code: "linear-highlight-clipping",
          compositionId: comp.id,
          itemId: comp.id,
          message:
            `Composition "${comp.id}" composites in linear-srgb with HDR/additive/amplified highlights but no highlight rolloff or display transform; `
            + `values above 1.0 will hard-clip on SDR encode. Set display-transform="agx" or "filmic" on <picture>, or add @hypit/color-fine#grade with rolloff > 0.`,
        });
      }
      return isLinearComp && unprotectedSuperWhite;
    } finally {
      activeStack.delete(comp.id);
    }
  };

  inspectComposition(composition, false, false, false, []);
  return warnings;
}
