import { readProjectFontSource, type ProjectFileReads } from "@hypit/project";
import type { NleCompilationCache } from "../compilation-cache.js";
import {
  assertPictureCanvasVisual,
  assertPictureContentVisual,
  assertPictureAnimatedParams,
  assertPictureBlurProgram,
  assertPictureBorderProgram,
  assertPictureDissolveProgram,
  assertPictureMediaMatteProgram,
  assertPicturePathMaskProgram,
  assertPictureReconstruction,
  assertPictureShaderProgram,
  assertPictureShadowProgram,
  assertPictureSpatialProgram,
  assertPictureTemporalProgram,
  assertPictureRgbTransfer,
  assertPictureRgbTransferAnimatedStages,
  assertPictureBuiltinEvaluatorId,
  assertPictureShaderVisual,
  type PictureLut3d,
} from "@hypit/picture-program";
import {
  assertIdentity,
  assertNlePictureMotionBlur,
  assertPackageSymbol,
  compileNleAnimatedTrack,
  normalizeNlePictureFrame,
  type CompiledNleAnimatedTrack,
  type NleAudioProcess,
  type NleComponentItem,
  type NlePictureProcess,
  type NlePictureReconstruction,
  type NlePictureTransition,
  type PackageSymbol,
} from "../../index.js";
import {
  isNleComponentScene,
  type NleComponentPicture, type NleComponentPreparation, type NleComponentScene,
  type NlePictureInputPortSpec, type NlePictureMediaInput, type NlePictureProcessEffect,
  type NlePictureReconstructionContext, type NleProcessRenderContext, type NleRenderContribution,
  type NleResolvedPictureInputInfo, type NleTransitionRenderContext,
  type ResolveNleAsset, type ResolveNleMedia, type SelectedNleRenderContribution,
} from "../render-contribution.js";
import type { ResolveNleTextFont } from "../text.js";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
type NleRgbTransferEffect = Extract<NlePictureProcessEffect, { readonly rgbTransfer: unknown }>;
import type { NleComponentDefinitions } from "../../surface/index.js";
function select<T extends { readonly symbol: string }>(
  contributions: readonly SelectedNleRenderContribution[],
  implementations: (value: NleRenderContribution) => readonly T[] | undefined,
  role: string,
  method: "render" | "prepare" = "render",
): (binding: PackageSymbol, subject: string) => T {
  const index = new Map<string, T>();
  const key = (binding: PackageSymbol) => `${binding.package}\u0000${binding.symbol}`;
  for (const { package: owner, value } of contributions) {
    const selected = implementations(value);
    if (selected === undefined) continue;
    if (!Array.isArray(selected)) throw new Error(`NLE render contribution ${owner} must list ${role} implementations.`);
    for (const implementation of selected) {
      if (implementation === null || typeof implementation !== "object") {
        throw new Error(`NLE render contribution ${owner} has an invalid ${role} implementation.`);
      }
      const binding = { package: owner, symbol: implementation.symbol };
      assertPackageSymbol(binding, `NLE ${role}`);
      if (typeof (implementation as Record<string, unknown>)[method] !== "function") {
        throw new Error(`NLE ${role} ${owner}#${binding.symbol} has no ${method} function.`);
      }
      const declaredPictureInputs = (implementation as { readonly pictureInputs?: readonly NlePictureInputPortSpec[] }).pictureInputs;
      if (declaredPictureInputs !== undefined) {
        if (!Array.isArray(declaredPictureInputs)) {
          throw new Error(`NLE ${role} ${owner}#${binding.symbol} pictureInputs must be an array.`);
        }
        const seenPorts = new Set<string>();
        const forbidden = role === "Transition" ? new Set(["signal", "outgoing", "incoming"]) : new Set(["signal"]);
        for (const port of declaredPictureInputs) {
          if (port === null || typeof port !== "object") {
            throw new Error(`NLE ${role} ${owner}#${binding.symbol} has an invalid pictureInput port declaration.`);
          }
          assertIdentity(port.name, `NLE ${role} ${owner}#${binding.symbol} pictureInput`);
          if (forbidden.has(port.name)) {
            throw new Error(`NLE ${role} ${owner}#${binding.symbol} cannot declare reserved pictureInput "${port.name}".`);
          }
          if (seenPorts.has(port.name)) {
            throw new Error(`NLE ${role} ${owner}#${binding.symbol} repeats pictureInput "${port.name}".`);
          }
          seenPorts.add(port.name);
        }
      }
      if (index.has(key(binding))) {
        throw new Error(`NLE render contributions repeat ${role} ${owner}#${binding.symbol}.`);
      }
      index.set(key(binding), implementation);
    }
  }
  return (binding, subject) => {
    const found = index.get(key(binding));
    if (found === undefined) {
      throw new Error(`NLE ${subject} requires ${role} ${binding.package}#${binding.symbol}.`);
    }
    return found;
  };
}

export function createNleRenderResolver(
  contributions: readonly SelectedNleRenderContribution[],
  componentDefinitions: NleComponentDefinitions,
  resolveMedia: ResolveNleMedia,
  resolveAsset: ResolveNleAsset,
  resolveTextFont: ResolveNleTextFont,
  resolveLut: (path: string, ownerPackage?: string) => PictureLut3d,
  files: ProjectFileReads,
  cache?: NleCompilationCache,
  resolvePackageResource?: (packageName: string, path: string, mediaType?: string) => {
    readonly address: string;
    readonly mediaType: string;
    readonly size?: number;
  },
) {
  const component = select(contributions, value => value.components, "Component", "prepare");
  const pictureProcess = select(contributions, value => value.pictureProcesses, "Picture Process");
  const audioProcess = select(contributions, value => value.audioProcesses, "Audio Process");
  const transition = select(contributions, value => value.transitions, "Transition");
  const pictureReconstruction = select(contributions, value => value.pictureReconstructions, "Picture Reconstruction");
  const evaluate = <T>(key: string, implementation: object, inputs: unknown, operation: () => T): T =>
    cache === undefined ? operation() : cache.evaluate(key, implementation, inputs, files, operation);
  const rendered = new Map<string, NleComponentPicture>();
  const resolveRgbTransfer = (effect: NleRgbTransferEffect, ownerPackage: string) => {
    const { lut, ...stages } = effect.rgbTransfer;
    const rgbTransfer = {
      ...stages,
      ...(lut === undefined ? {} : {
        lut: {
          table: resolveLut(lut.path, lut.source === "package" ? ownerPackage : undefined),
          amount: lut.amount,
        },
      }),
    };
    assertPictureRgbTransfer(rgbTransfer);
    if (effect.builtinEvaluator !== undefined) {
      assertPictureBuiltinEvaluatorId(effect.builtinEvaluator, "Picture RGB transfer builtinEvaluator");
    }
    if (effect.animatedStages !== undefined) {
      assertPictureRgbTransferAnimatedStages(effect.animatedStages, "Picture RGB transfer animatedStages");
    }
    if (effect.evaluate !== undefined && (typeof effect.evaluate !== "string" || effect.evaluate.trim().length === 0)) {
      throw new Error(`Picture RGB transfer evaluator must be a non-empty string.`);
    }
    if (effect.animatedParams !== undefined) {
      assertPictureAnimatedParams(effect.animatedParams, "Picture RGB transfer animatedParams");
    }
    return {
      rgbTransfer,
      ...(effect.controls === undefined ? {} : { controls: effect.controls }),
      ...(effect.builtinEvaluator === undefined ? {} : { builtinEvaluator: effect.builtinEvaluator }),
      ...(effect.animatedStages === undefined ? {} : { animatedStages: effect.animatedStages }),
      ...(effect.evaluate === undefined ? {} : { evaluate: effect.evaluate }),
      ...(effect.data === undefined ? {} : { data: effect.data }),
      ...(effect.animatedParams === undefined ? {} : { animatedParams: effect.animatedParams }),
    };
  };
  const assertMediaInputs = (inputs: Readonly<Record<string, NlePictureMediaInput>> | undefined, label: string): void => {
    if (inputs === undefined) return;
    if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) {
      throw new Error(`${label} mediaInputs must be an object.`);
    }
    for (const [name, entry] of Object.entries(inputs)) {
      if (name.length === 0) throw new Error(`${label} media input name cannot be empty.`);
      if (entry === null || typeof entry !== "object" || entry.media?.interpretation?.picture === undefined) {
        throw new Error(`${label} media input ${name} requires a resolved Picture media asset.`);
      }
      if (entry.timing?.mode !== undefined && !["sync", "loop", "hold"].includes(entry.timing.mode)) {
        throw new Error(`${label} media input ${name} has invalid timing mode.`);
      }
      if (entry.timing?.speed !== undefined && (!Number.isFinite(entry.timing.speed) || entry.timing.speed <= 0)) {
        throw new Error(`${label} media input ${name} speed must be positive.`);
      }
    }
  };
  const validatePictureEffect = (effect: NlePictureProcessEffect, ownerPackage: string, label: string) => {
    if ("passthrough" in effect && effect.passthrough === true) return effect;
    if ("rgbTransfer" in effect) return resolveRgbTransfer(effect, ownerPackage);
    if ("spatial" in effect) {
      assertPictureSpatialProgram(effect.spatial);
      return effect;
    }
    if ("shader" in effect) {
      assertMediaInputs(effect.mediaInputs, label);
      assertPictureShaderProgram(effect.shader, ["signal", ...Object.keys(effect.mediaInputs ?? {})]);
      return effect;
    }
    if ("canvas" in effect) {
      assertPictureCanvasVisual(effect.canvas);
      assertMediaInputs(effect.mediaInputs, label);
      if (effect.animatedParams !== undefined) assertPictureAnimatedParams(effect.animatedParams, `${label} animatedParams`);
      return effect;
    }
    if ("temporal" in effect) {
      assertPictureTemporalProgram(effect.temporal);
      return effect;
    }
    if ("pathMask" in effect) {
      assertPicturePathMaskProgram(effect.pathMask, `${label} pathMask`);
      return effect;
    }
    if ("mediaMatte" in effect) {
      assertPictureMediaMatteProgram(effect.mediaMatte, `${label} mediaMatte`);
      assertMediaInputs(effect.mediaInputs, label);
      if (effect.pictureInput !== undefined && (typeof effect.pictureInput !== "string" || effect.pictureInput.length === 0)) {
        throw new Error(`${label} mediaMatte pictureInput must be a non-empty string.`);
      }
      return effect;
    }
    if ("blur" in effect) {
      assertPictureBlurProgram(effect.blur, `${label} blur`);
      return effect;
    }
    if ("border" in effect) {
      assertPictureBorderProgram(effect.border, `${label} border`);
      return effect;
    }
    if ("shadow" in effect) {
      assertPictureShadowProgram(effect.shadow, `${label} shadow`);
      return effect;
    }
    throw new Error(`${label} returned an unsupported GPU picture effect.`);
  };
  const resolveScene = (scene: NleComponentScene, ownerPackage: string, itemId: string): NleComponentScene => {
    if (!Array.isArray(scene.layers)) throw new Error(`NLE Item ${itemId} scene requires layers.`);
    const seen = new Set<string>();
    const available = new Set<string>();
    const assertLayerInputs = (
      layerInputs: Readonly<Record<string, string>> | undefined,
      mediaInputs: Readonly<Record<string, NlePictureMediaInput>> | undefined,
      pictureInputs: Readonly<Record<string, string>> | undefined,
      label: string,
    ): void => {
      if (layerInputs !== undefined) {
        if (layerInputs === null || typeof layerInputs !== "object" || Array.isArray(layerInputs)) {
          throw new Error(`${label} layerInputs must be a record of layer ids.`);
        }
        for (const [name, targetId] of Object.entries(layerInputs)) {
          if (name.length === 0) throw new Error(`${label} layerInputs requires non-empty input names.`);
          if (mediaInputs !== undefined && Object.prototype.hasOwnProperty.call(mediaInputs, name)) {
            throw new Error(`${label} input "${name}" cannot be declared in both mediaInputs and layerInputs.`);
          }
          if (typeof targetId !== "string" || targetId.length === 0 || !available.has(targetId)) {
            throw new Error(`${label} layerInput "${name}" references unknown or non-preceding scene layer "${String(targetId)}".`);
          }
        }
      }
      if (pictureInputs !== undefined) {
        if (pictureInputs === null || typeof pictureInputs !== "object" || Array.isArray(pictureInputs)) {
          throw new Error(`${label} pictureInputs must be a record of picture input port names.`);
        }
        for (const [name, portName] of Object.entries(pictureInputs)) {
          if (name.length === 0) throw new Error(`${label} pictureInputs requires non-empty input names.`);
          if (mediaInputs !== undefined && Object.prototype.hasOwnProperty.call(mediaInputs, name)) {
            throw new Error(`${label} input "${name}" cannot be declared in both mediaInputs and pictureInputs.`);
          }
          if (layerInputs !== undefined && Object.prototype.hasOwnProperty.call(layerInputs, name)) {
            throw new Error(`${label} input "${name}" cannot be declared in both layerInputs and pictureInputs.`);
          }
          if (typeof portName !== "string" || portName.length === 0) {
            throw new Error(`${label} pictureInput "${name}" must name a non-empty picture input port.`);
          }
        }
      }
    };
    const resolveLayers = (rawLayers: readonly NleComponentScene["layers"][number][]): readonly NleComponentScene["layers"][number][] =>
      rawLayers.map((layer, index) => {
        if (typeof layer.id !== "string" || layer.id.length === 0 || seen.has(layer.id)) {
          throw new Error(`NLE Item ${itemId} scene layer ${index} requires a unique non-empty id.`);
        }
        seen.add(layer.id);
        const label = `NLE Item ${itemId} scene layer ${layer.id}`;
        if (layer.offscreen !== undefined && typeof layer.offscreen !== "boolean") {
          throw new Error(`${label} offscreen must be a boolean.`);
        }
        let resolvedContent = layer.content;
        if (layer.content.kind === "canvas") {
          assertPictureCanvasVisual(layer.content.visual);
          assertMediaInputs(layer.content.mediaInputs, label);
          assertLayerInputs(layer.content.layerInputs, layer.content.mediaInputs, layer.content.pictureInputs, label);
        } else if (layer.content.kind === "shader") {
          assertMediaInputs(layer.content.mediaInputs, label);
          assertLayerInputs(layer.content.layerInputs, layer.content.mediaInputs, layer.content.pictureInputs, label);
          assertPictureShaderVisual(layer.content.visual, [
            ...Object.keys(layer.content.mediaInputs ?? {}),
            ...Object.keys(layer.content.layerInputs ?? {}),
            ...Object.keys(layer.content.pictureInputs ?? {}),
          ]);
        } else if (layer.content.kind === "media") {
          assertMediaInputs({ media: layer.content.input }, label);
        } else if (layer.content.kind === "picture-input") {
          if (typeof layer.content.input !== "string" || layer.content.input.length === 0) {
            throw new Error(`${label} picture-input requires a non-empty port name.`);
          }
          if (layer.content.fit !== undefined && layer.content.fit !== "fill" && layer.content.fit !== "contain" && layer.content.fit !== "cover") {
            throw new Error(`${label} picture-input has invalid fit "${String(layer.content.fit)}".`);
          }
        } else if (layer.content.kind === "group") {
          if (!Array.isArray(layer.content.layers)) throw new Error(`${label} group requires layers.`);
          if (layer.content.isolate !== undefined && typeof layer.content.isolate !== "boolean") {
            throw new Error(`${label} group isolate must be a boolean.`);
          }
          const childLayers = resolveLayers(layer.content.layers);
          resolvedContent = { ...layer.content, layers: childLayers };
        } else {
          throw new Error(`${label} has an unsupported content kind.`);
        }
        if (layer.spatial !== undefined) assertPictureSpatialProgram(layer.spatial);
        if (layer.motionBlur !== undefined) assertNlePictureMotionBlur(layer.motionBlur, `${label} motionBlur`);
        const processes = layer.processes?.map((proc: NlePictureProcessEffect, pIdx: number) =>
          validatePictureEffect(proc, ownerPackage, `${label} process ${pIdx}`),
        );
        available.add(layer.id);
        return processes === undefined && resolvedContent === layer.content
          ? layer
          : {
              ...layer,
              content: resolvedContent,
              ...(processes === undefined ? {} : { processes: processes as unknown as readonly NlePictureProcessEffect[] }),
            };
      });
    return { kind: "scene", layers: resolveLayers(scene.layers) };
  };

  const assertPictureInputBindings = (
    declared: readonly NlePictureInputPortSpec[] | undefined,
    provided: Readonly<Record<string, NleResolvedPictureInputInfo>> | undefined,
    label: string,
  ): void => {
    if (declared === undefined) return;
    const allowed = new Set(declared.map(port => port.name));
    for (const [name, info] of Object.entries(provided ?? {})) {
      if (info.bound && !allowed.has(name)) {
        throw new Error(`${label} does not declare picture input "${name}".`);
      }
    }
    for (const port of declared) {
      if (port.required === true && provided?.[port.name]?.bound !== true) {
        throw new Error(`${label} requires <picture-input name="${port.name}" />.`);
      }
    }
  };

  return {
    componentDefinitions,
    resolveMedia,
    resolveAsset,
    pictureInputPorts(
      kind: "component" | "pictureProcess" | "transition",
      symbol: PackageSymbol,
      subject?: string,
    ): readonly NlePictureInputPortSpec[] | undefined {
      if (kind === "component") return component(symbol, subject ?? `${symbol.package}#${symbol.symbol}`).pictureInputs;
      if (kind === "pictureProcess") return pictureProcess(symbol, subject ?? `${symbol.package}#${symbol.symbol}`).pictureInputs;
      return transition(symbol, subject ?? `${symbol.package}#${symbol.symbol}`).pictureInputs;
    },
    resolveComponent(item: NleComponentItem, context: {
      readonly media: NleComponentPreparation["resources"]["media"];
      readonly assets?: NleComponentPreparation["resources"]["assets"];
      readonly pictureInputs?: Readonly<Record<string, NleResolvedPictureInputInfo>>;
      readonly compiledAnimations?: Readonly<Record<string, CompiledNleAnimatedTrack>>;
    }) {
      const cached = rendered.get(item.id);
      if (cached !== undefined) return cached;
      const implementation = component(item.component, `Item ${item.id}`);
      assertPictureInputBindings(
        implementation.pictureInputs,
        context.pictureInputs,
        `NLE Item ${item.id} (${item.component.package}#${item.component.symbol})`,
      );
      const compiledAnimations = context.compiledAnimations !== undefined
        ? context.compiledAnimations
        : item.animations === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(item.animations)
                .filter((entry): entry is [string, NonNullable<typeof entry[1]>] => entry[1] !== undefined)
                .map(([path, track]) => [path, compileNleAnimatedTrack(track, item.duration)]),
            ) as Readonly<Record<string, CompiledNleAnimatedTrack>>;
      const frame = normalizeNlePictureFrame(item.picture.frame);
      const inputs = {
        id: item.id, parameters: structuredClone(item.parameters),
        frame,
        ...(compiledAnimations === undefined || Object.keys(compiledAnimations).length === 0 ? {} : {
          compiledAnimations,
        }),
        ...(item.sourceSize === undefined ? {} : { sourceSize: structuredClone(item.sourceSize) }),
        ...(item.sourceDuration === undefined ? {} : { sourceDuration: structuredClone(item.sourceDuration) }),
        ...(context.pictureInputs === undefined || Object.keys(context.pictureInputs).length === 0 ? {} : {
          pictureInputs: structuredClone(context.pictureInputs),
        }),
        resources: {
          media: structuredClone(context.media),
          ...(context.assets === undefined ? {} : { assets: structuredClone(context.assets) }),
        },
      };
      const picture = evaluate(`component:${item.id}`, implementation.prepare, [item.component, inputs], () => implementation.prepare({
        ...inputs,
        resources: {
          ...inputs.resources,
          resolveTextFont(source, weight, style) {
            try {
              const parsed = readProjectFontSource(source);
              if (parsed.kind === "asset") {
                const bound = context.assets?.[parsed.slot];
                if (bound === undefined) {
                  throw new Error(`Font source ${source} requires <asset-input name="${parsed.slot}" />.`);
                }
                if (bound.kind !== "font") {
                  throw new Error(`Asset input "${parsed.slot}" (${bound.reference.path}) is a ${bound.kind} asset, not a font.`);
                }
                return resolveTextFont(`./${bound.reference.path}`, weight, style);
              }
              return resolveTextFont(source, weight, style);
            }
            catch (cause) {
              throw new Error("NLE Item " + item.id + ": " + (cause instanceof Error ? cause.message : String(cause)), { cause });
            }
          },
          ...(resolvePackageResource === undefined ? {} : {
            resolvePackageResource: (path: string, mediaType?: string) =>
              resolvePackageResource(item.component.package, path, mediaType),
          }),
        },
      }));
      if (Object.keys(picture).some(key => key !== "region" && key !== "visual" && key !== "mediaInputs" && key !== "animatedParams" && key !== "motionBlur")) {
        throw new Error(`NLE Item ${item.id} Component Picture has unknown fields.`);
      }
      if (picture.motionBlur !== undefined) {
        assertNlePictureMotionBlur(picture.motionBlur, `NLE Item ${item.id} motionBlur`);
      }
      if (picture.animatedParams !== undefined) {
        assertPictureAnimatedParams(picture.animatedParams, `NLE Item ${item.id} animatedParams`);
      }
      assertMediaInputs(picture.mediaInputs, `NLE Item ${item.id}`);
      if (
        picture.region === null || typeof picture.region !== "object"
        || ![picture.region.x, picture.region.y, picture.region.width, picture.region.height].every(Number.isFinite)
        || picture.region.width <= 0 || picture.region.height <= 0
      ) {
        throw new Error(`NLE Item ${item.id} Component Picture requires a finite positive region.`);
      }
      if (isNleComponentScene(picture.visual)) {
        const resolvedPicture: NleComponentPicture = {
          ...picture,
          visual: resolveScene(picture.visual, item.component.package, item.id),
        };
        rendered.set(item.id, resolvedPicture);
        return resolvedPicture;
      }
      const boundPictureInputs = Object.entries(context.pictureInputs ?? {})
        .filter(([, info]) => info.bound)
        .map(([name]) => name);
      assertPictureContentVisual(picture.visual, [
        ...Object.keys(picture.mediaInputs ?? {}),
        ...boundPictureInputs,
      ]);
      rendered.set(item.id, picture);
      return picture;
    },
    resolvePictureOperator(process: NlePictureProcess, context: NleProcessRenderContext, scopeId = "") {
      const implementation = pictureProcess(process.operator, `Process ${process.id}`);
      try {
        assertPictureInputBindings(
          implementation.pictureInputs,
          context.pictureInputs,
          `Process ${process.id}`,
        );
        const effect = evaluate(`picture:${scopeId}:${process.id}`, implementation.render, [
          process.operator,
          process.parameters,
          context.controlDuration,
          context.resources,
          ...(context.pictureInputs === undefined || Object.keys(context.pictureInputs).length === 0 ? [] : [context.pictureInputs]),
          ...(context.compiledAnimations === undefined ? [] : [context.compiledAnimations]),
          ...(context.animations === undefined ? [] : [context.animations, context.scopeDuration]),
        ], () => {
          const rendered = implementation.render(
            { id: process.id, parameters: structuredClone(process.parameters) },
            {
              parameters: structuredClone(context.parameters),
              controlDuration: structuredClone(context.controlDuration),
              ...(context.scopeDuration === undefined ? {} : { scopeDuration: structuredClone(context.scopeDuration) }),
              ...(context.animations === undefined ? {} : { animations: structuredClone(context.animations) }),
              ...(context.compiledAnimations === undefined ? {} : { compiledAnimations: structuredClone(context.compiledAnimations) }),
              ...(context.pictureInputs === undefined ? {} : { pictureInputs: structuredClone(context.pictureInputs) }),
              resources: {
                media: structuredClone(context.resources?.media ?? {}),
                ...(context.resources?.assets === undefined ? {} : { assets: structuredClone(context.resources.assets) }),
                ...(resolvePackageResource === undefined ? {} : {
                  resolvePackageResource: (path: string, mediaType?: string) =>
                    resolvePackageResource(process.operator.package, path, mediaType),
                }),
              },
            },
          );
          if ("spatial" in rendered) {
            assertPictureSpatialProgram(rendered.spatial);
            return rendered;
          }
          if ("shader" in rendered) {
            assertMediaInputs(rendered.mediaInputs, `Process ${process.id}`);
            assertPictureShaderProgram(rendered.shader, [
              "signal",
              ...Object.keys(rendered.mediaInputs ?? {}),
              ...Object.entries(context.pictureInputs ?? {}).filter(([, info]) => info.bound).map(([name]) => name),
            ]);
            return rendered;
          }
          if ("canvas" in rendered) {
            assertPictureCanvasVisual(rendered.canvas);
            assertMediaInputs(rendered.mediaInputs, `Process ${process.id}`);
            if (rendered.animatedParams !== undefined) {
              assertPictureAnimatedParams(rendered.animatedParams, `Process ${process.id} animatedParams`);
            }
            return rendered;
          }
          if ("temporal" in rendered) {
            assertPictureTemporalProgram(rendered.temporal);
            return rendered;
          }
          if ("pathMask" in rendered) {
            assertPicturePathMaskProgram(rendered.pathMask, `Process ${process.id} pathMask`);
            return rendered;
          }
          if ("mediaMatte" in rendered) {
            assertPictureMediaMatteProgram(rendered.mediaMatte, `Process ${process.id} mediaMatte`);
            assertMediaInputs(rendered.mediaInputs, `Process ${process.id}`);
            if (rendered.pictureInput !== undefined && (typeof rendered.pictureInput !== "string" || rendered.pictureInput.length === 0)) {
              throw new Error(`Process ${process.id} mediaMatte pictureInput must be a non-empty string.`);
            }
            return rendered;
          }
          if ("blur" in rendered) {
            assertPictureBlurProgram(rendered.blur, `Process ${process.id} blur`);
            return rendered;
          }
          if ("border" in rendered) {
            assertPictureBorderProgram(rendered.border, `Process ${process.id} border`);
            return rendered;
          }
          if ("shadow" in rendered) {
            assertPictureShadowProgram(rendered.shadow, `Process ${process.id} shadow`);
            return rendered;
          }
          if ("passthrough" in rendered && rendered.passthrough === true) return rendered;
          if ("rgbTransfer" in rendered) return rendered;
          throw new Error(`Process ${process.id} must return a GPU picture effect (passthrough, rgbTransfer, spatial, blur, border, shadow, mediaMatte, pathMask, shader, canvas, or temporal).`);
        });
        return "rgbTransfer" in effect ? resolveRgbTransfer(effect, process.operator.package) : effect;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        const subject = `Process ${process.id}`;
        throw new Error(`NLE ${subject} (${process.operator.package}#${process.operator.symbol}): ${message}`, { cause });
      }
    },
    resolveAudioOperator(process: NleAudioProcess, context: NleProcessRenderContext, scopeId = "") {
      const implementation = audioProcess(process.operator, `Process ${process.id}`);
      const effect = evaluate(`audio:${scopeId}:${process.id}`, implementation.render, [
        process.operator,
        process.parameters,
        context.controlDuration,
        context.resources,
        ...(context.compiledAnimations === undefined ? [] : [context.compiledAnimations]),
        ...(context.animations === undefined ? [] : [context.animations, context.scopeDuration]),
      ], () => implementation.render(
        { id: process.id, parameters: structuredClone(process.parameters) },
        {
          parameters: structuredClone(context.parameters),
          controlDuration: structuredClone(context.controlDuration),
          ...(context.scopeDuration === undefined ? {} : { scopeDuration: structuredClone(context.scopeDuration) }),
          ...(context.animations === undefined ? {} : { animations: structuredClone(context.animations) }),
          ...(context.compiledAnimations === undefined ? {} : { compiledAnimations: structuredClone(context.compiledAnimations) }),
          ...(context.resources === undefined && resolvePackageResource === undefined ? {} : {
            resources: {
              media: structuredClone(context.resources?.media ?? {}),
              ...(context.resources?.assets === undefined ? {} : { assets: structuredClone(context.resources.assets) }),
              ...(resolvePackageResource === undefined ? {} : {
                resolvePackageResource: (path: string, mediaType?: string) =>
                  resolvePackageResource(process.operator.package, path, mediaType),
              }),
            },
          }),
        },
      ));
      if (typeof effect.filter !== "string" || effect.filter.trim().length === 0) {
        throw new Error(`NLE Audio Process ${process.id} requires a filter expression.`);
      }
      return effect;
    },
    resolveTransition(value: NlePictureTransition, context: NleTransitionRenderContext) {
      const implementation = transition(value.operator, `Transition ${value.id}`);
      assertPictureInputBindings(
        implementation.pictureInputs,
        context.pictureInputs,
        `NLE Transition ${value.id} (${value.operator.package}#${value.operator.symbol})`,
      );
      return evaluate(`transition:${value.id}`, implementation.render, [value.operator, value.parameters, context], () => {
        const effect = implementation.render({ id: value.id, parameters: structuredClone(value.parameters) }, {
          domain: structuredClone(context.domain),
          ...(context.animations === undefined ? {} : { animations: structuredClone(context.animations) }),
          ...(context.compiledAnimations === undefined ? {} : { compiledAnimations: structuredClone(context.compiledAnimations) }),
          ...(context.pictureInputs === undefined ? {} : { pictureInputs: structuredClone(context.pictureInputs) }),
          ...(context.resources === undefined && resolvePackageResource === undefined ? {} : {
            resources: {
              media: structuredClone(context.resources?.media ?? {}),
              ...(context.resources?.assets === undefined ? {} : { assets: structuredClone(context.resources.assets) }),
              ...(resolvePackageResource === undefined ? {} : {
                resolvePackageResource: (path: string, mediaType?: string) =>
                  resolvePackageResource(value.operator.package, path, mediaType),
              }),
            },
          }),
        });
        if ("shader" in effect) {
          assertMediaInputs(effect.mediaInputs, `Transition ${value.id}`);
          assertPictureShaderProgram(effect.shader, [
            "outgoing",
            "incoming",
            ...Object.keys(effect.mediaInputs ?? {}),
            ...Object.entries(context.pictureInputs ?? {}).filter(([, info]) => info.bound).map(([name]) => name),
          ]);
          return effect;
        }
        if ("canvas" in effect) {
          assertPictureCanvasVisual(effect.canvas);
          assertMediaInputs(effect.mediaInputs, `Transition ${value.id}`);
          if (effect.animatedParams !== undefined) {
            assertPictureAnimatedParams(effect.animatedParams, `Transition ${value.id} animatedParams`);
          }
          return effect;
        }
        if ("dissolve" in effect) {
          assertPictureDissolveProgram(effect.dissolve, `Transition ${value.id} dissolve`);
          assertMediaInputs(effect.mediaInputs, `Transition ${value.id}`);
          return effect;
        }
        throw new Error(`Transition ${value.id} must return a GPU dissolve, shader, or canvas effect.`);
      });
    },
    resolvePictureReconstruction(value: NlePictureReconstruction,
      context: NlePictureReconstructionContext) {
      const output = pictureReconstruction(value.using, "Picture Reconstruction").render(value, context);
      assertPictureReconstruction(output);
      return output;
    },
  };
}

export type NleRenderResolver = ReturnType<typeof createNleRenderResolver>;
