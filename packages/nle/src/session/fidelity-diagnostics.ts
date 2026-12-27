import { isHdrOrLogColorTransfer } from "@hypit/media";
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
import type { NleOperatorCapabilitiesRegistry, NlePictureColorCapabilityContext } from "../delivery/render-contribution.js";
import { resolveNleProcess } from "../managed-parameters.js";
import { nleCompositionDuration, nleItemEnd } from "../project.js";
import type {
  NleComposition,
  NleMediaPictureItem,
  NlePictureLayer,
  NlePictureProcess,
  NleProject,
  NleValueChannel,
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

function hasAnimatedTracks(
  animations: Readonly<Record<string, unknown>> | undefined,
  valueChannelsById?: ReadonlyMap<string, NleValueChannel>,
): boolean {
  if (animations === undefined) return false;
  for (const track of Object.values(animations)) {
    if (track === null || typeof track !== "object") continue;
    const candidate = track as { readonly keyframes?: readonly unknown[]; readonly projectSpace?: unknown; readonly ref?: string };
    if (candidate.projectSpace !== undefined) return true;
    if (Array.isArray(candidate.keyframes) && candidate.keyframes.length >= 2) return true;
    if (typeof candidate.ref === "string" && valueChannelsById !== undefined) {
      const ch = valueChannelsById.get(candidate.ref);
      if (ch !== undefined && Array.isArray(ch.track.keyframes) && ch.track.keyframes.length >= 2) return true;
    }
  }
  return false;
}

function formatRateNumber(value: number): string {
  return Number(value.toFixed(3)).toString();
}

function resolveReconstructionKind(
  item: NleMediaPictureItem,
  capabilities: NleOperatorCapabilitiesRegistry | undefined,
): "nearest" | "frame-blend" | "optical-flow" | undefined {
  if (item.reconstruction === undefined) return "nearest";
  return capabilities?.reconstructionKind(item.reconstruction.using);
}

function isNearestReconstruction(
  item: NleMediaPictureItem,
  capabilities: NleOperatorCapabilitiesRegistry | undefined,
): boolean {
  return resolveReconstructionKind(item, capabilities) === "nearest";
}

function hasAnimatedProcesses(
  project: NleProject,
  processes: readonly NlePictureProcess[] | undefined,
  valueChannelsById: ReadonlyMap<string, NleValueChannel>,
): boolean {
  for (const process of processes ?? []) {
    if (!process.enabled) continue;
    const resolved = resolveNleProcess(project, process);
    if (hasAnimatedTracks(resolved.animations as Readonly<Record<string, unknown>> | undefined, valueChannelsById)) return true;
    if (process.mask !== undefined && hasAnimatedTracks(process.mask.animations as Readonly<Record<string, unknown>> | undefined, valueChannelsById)) {
      return true;
    }
    if (process.activeRange !== undefined) return true;
  }
  return false;
}

function numericTrackValues(
  animations: Readonly<Record<string, unknown>> | undefined,
  key: string,
  valueChannelsById: ReadonlyMap<string, NleValueChannel>,
): readonly number[] | undefined {
  const track = animations?.[key];
  if (track === null || typeof track !== "object") return undefined;
  const candidate = track as {
    readonly keyframes?: readonly { readonly value?: unknown }[];
    readonly ref?: string;
    readonly component?: "x" | "y" | "z";
    readonly scale?: number | readonly number[];
    readonly offset?: number | readonly number[];
    readonly min?: number;
    readonly max?: number;
  };
  let keyframes = candidate.keyframes;
  let scale = 1;
  let offset = 0;
  let componentIdx: number | undefined;
  let minBound: number | undefined;
  let maxBound: number | undefined;
  if ((!Array.isArray(keyframes) || keyframes.length === 0) && typeof candidate.ref === "string") {
    const channel = valueChannelsById.get(candidate.ref);
    if (channel !== undefined) {
      keyframes = channel.track.keyframes as readonly { readonly value?: unknown }[];
      if (candidate.component !== undefined) {
        componentIdx = candidate.component === "x" ? 0 : candidate.component === "y" ? 1 : 2;
      }
      const rawScale = Array.isArray(candidate.scale) ? candidate.scale[componentIdx ?? 0] : candidate.scale;
      const rawOffset = Array.isArray(candidate.offset) ? candidate.offset[componentIdx ?? 0] : candidate.offset;
      if (typeof rawScale === "number" && Number.isFinite(rawScale)) scale = rawScale;
      if (typeof rawOffset === "number" && Number.isFinite(rawOffset)) offset = rawOffset;
      if (typeof candidate.min === "number" && Number.isFinite(candidate.min)) minBound = candidate.min;
      if (typeof candidate.max === "number" && Number.isFinite(candidate.max)) maxBound = candidate.max;
    }
  }
  if (!Array.isArray(keyframes) || keyframes.length === 0) return undefined;
  const values: number[] = [];
  for (const kf of keyframes) {
    const raw = componentIdx !== undefined && Array.isArray(kf?.value)
      ? kf.value[componentIdx]
      : kf?.value;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      let v = raw * scale + offset;
      if (minBound !== undefined && v < minBound) v = minBound;
      if (maxBound !== undefined && v > maxBound) v = maxBound;
      values.push(v);
    }
  }
  return values.length > 0 ? values : undefined;
}

function readNestedNumericParameter(parameters: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const direct = parameters[key];
  if (typeof direct === "number" && Number.isFinite(direct)) return direct;
  if (!key.includes(".")) return undefined;
  let current: unknown = parameters;
  for (const segment of key.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Readonly<Record<string, unknown>>)[segment];
  }
  return typeof current === "number" && Number.isFinite(current) ? current : undefined;
}

function makeColorCapabilityContext(
  project: NleProject,
  process: NlePictureProcess,
  valueChannelsById: ReadonlyMap<string, NleValueChannel>,
): NlePictureColorCapabilityContext {
  const resolved = resolveNleProcess(project, process);
  const parameters = (resolved.parameters as Readonly<Record<string, unknown>> | undefined) ?? {};
  const animations = resolved.animations as Readonly<Record<string, unknown>> | undefined;
  return {
    parameters,
    ...(animations === undefined ? {} : { animations }),
    ...(resolved.assets === undefined ? {} : { assets: resolved.assets as Readonly<Record<string, unknown>> }),
    numericValues(key: string): readonly number[] | undefined {
      const animated = numericTrackValues(animations, key, valueChannelsById);
      if (animated !== undefined) return animated;
      const raw = readNestedNumericParameter(parameters, key);
      if (raw !== undefined) return [raw];
      return undefined;
    },
  };
}

function applyProcessesLinearHighlightState(
  project: NleProject,
  initialSuperWhite: boolean,
  processes: readonly NlePictureProcess[] | undefined,
  capabilities: NleOperatorCapabilitiesRegistry | undefined,
  valueChannelsById: ReadonlyMap<string, NleValueChannel>,
  allowFullFrameRolloff = true,
): boolean {
  let superWhite = initialSuperWhite;
  if (processes === undefined) return superWhite;
  for (const proc of processes) {
    if (!proc.enabled) continue;
    const colorCap = capabilities?.process(proc.operator)?.color;
    if (colorCap === undefined) continue;
    const ctx = makeColorCapabilityContext(project, proc, valueChannelsById);
    if (colorCap.amplifiesSuperWhite?.(ctx) === true) superWhite = true;
    if (
      allowFullFrameRolloff
      && proc.mask === undefined
      && proc.activeRange === undefined
      && colorCap.appliesDisplayRolloff?.(ctx) === true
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
  readonly capabilities?: NleOperatorCapabilitiesRegistry;
  readonly frameRate?: PictureFrameRate;
}): readonly NleRenderFidelityWarning[] {
  const { project, composition, assetsByPath, capabilities } = input;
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
  const recommended = capabilities?.recommended;
  const slowMoSuggestion = (() => {
    const parts: string[] = [];
    if (recommended?.opticalFlow !== undefined) parts.push(`${recommended.opticalFlow} reconstruction`);
    if (recommended?.frameBlend !== undefined) parts.push(`${recommended.frameBlend} reconstruction`);
    if (parts.length === 0) parts.push("optical-flow or frame-blend reconstruction");
    return `Use ${parts.join(", ")}, or higher-fps footage for smooth slow motion.`;
  })();
  const inFrameMotionBlurHint = recommended?.inFrameMotionBlur !== undefined
    ? `add ${recommended.inFrameMotionBlur}.`
    : "add a pixel-motion-blur operator.";
  const rolloffHint = recommended?.displayRolloff !== undefined
    ? `or add ${recommended.displayRolloff} with rolloff > 0.`
    : "or add a highlight rolloff / tone-mapping grade operator.";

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
      const valueChannelsById = new Map<string, NleValueChannel>((comp.values ?? []).map(ch => [ch.id, ch] as const));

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
              || hasAnimatedTracks(layer.animations as Readonly<Record<string, unknown>> | undefined, valueChannelsById)
              || layer.transform?.parent !== undefined
              || (layer.isolate === true && hasAnimatedProcesses(project, layer.processes, valueChannelsById));
            const stackMotionBlur = ancestorMotionBlur || (layer.isolate === true && layer.motionBlur !== undefined);
            if (layer.isolate === true) {
              let stackSuperWhite = inspectLayers(layer.tracks, false, stackAnimated, stackMotionBlur);
              if (isLinearComp) {
                stackSuperWhite = applyProcessesLinearHighlightState(project, stackSuperWhite, layer.processes, capabilities, valueChannelsById);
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
                && (hasAnimatedTracks(shot.animations as Readonly<Record<string, unknown>> | undefined, valueChannelsById)
                  || shot.camera.parent !== undefined));
            const spaceAnimated = ancestorAnimated || cameraAnimated
              || hasAnimatedTracks(layer.animations as Readonly<Record<string, unknown>> | undefined, valueChannelsById);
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
                  capabilities,
                  valueChannelsById,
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
                  || hasAnimatedTracks(item.picture.animations as Readonly<Record<string, unknown>> | undefined, valueChannelsById)
                  || item.picture.transform?.parent !== undefined
                  || hasAnimatedProcesses(project, item.picture.processes, valueChannelsById);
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
              if (isLinearComp && isHdrOrLogColorTransfer(transfer)) {
                itemSuperWhite = true;
              }
              if (picture?.kind === "signal") {
                const avg = picture.averageFrameRate;
                const sourceFps = avg !== undefined && avg.denominator > 0 ? avg.numerator / avg.denominator : undefined;
                const stages: readonly PictureTimeMapStage[] = [...parentTimeStages, item.sourceTime];
                const speed = pictureTimeMapSpeedBounds({ stages });
                const isFrozen = speed.max <= 1e-4;
                // 1. Slow-motion repeated frames with default/nearest reconstruction.
                if (!speed.hasPosterize && isNearestReconstruction(item, capabilities)) {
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
                            + `with nearest-frame reconstruction, which will repeat source frames. ${slowMoSuggestion}`,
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
                          + `which may repeat source frames. ${slowMoSuggestion}`,
                      });
                    }
                  }
                }

                // 2. Rotary shutter <motion-blur> (item-level or enclosing stack/space-level) on stationary/frozen video.
                if (item.picture.motionBlur !== undefined || ancestorMotionBlur) {
                  const hasOwnMotion = hasAnimatedTracks(item.picture.animations as Readonly<Record<string, unknown>> | undefined, valueChannelsById)
                    || item.picture.transform?.parent !== undefined;
                  const reconKind = resolveReconstructionKind(item, capabilities);
                  const maxSpeed = isFrozen ? 0 : speed.max;
                  const effectiveMaxFps = (sourceFps ?? editFps) * maxSpeed;
                  const hasMultiFrameShutterVideo = !isFrozen && (
                    effectiveMaxFps > editFps * 1.01
                    || reconKind === "optical-flow"
                    || reconKind === "frame-blend"
                  );
                  if (!hasOwnMotion && !ancestorAnimated && !hasAnimatedProcesses(project, item.picture.processes, valueChannelsById) && !hasMultiFrameShutterVideo) {
                    pushWarning({
                      owner: "nle",
                      code: "motion-blur-static-video",
                      compositionId: comp.id,
                      itemId: item.id,
                      message:
                        `Item "${item.id}" enables <motion-blur> on a stationary video layer without layer/camera/process motion or accelerated/high-fps/continuous video time. `
                        + `Rotary shutter <motion-blur> integrates layer/camera motion and multi-frame high-fps/accelerated video across shutter sub-samples; for in-frame subject motion blur at 1x, ${inFrameMotionBlurHint}`,
                    });
                  }
                }
              }
            }

            if (isLinearComp) {
              itemSuperWhite = applyProcessesLinearHighlightState(project, itemSuperWhite, item.picture.processes, capabilities, valueChannelsById);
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
            + `values above 1.0 will hard-clip on SDR encode. Set display-transform="agx" or "filmic" on <picture>, ${rolloffHint}`,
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
