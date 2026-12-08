import type { ProjectFileReads } from "@hypit/project";
import type { NleCompilationCache } from "../compilation-cache.js";
import {
  assertHtmlCanvasVisual,
  assertHtmlContentVisual,
  assertHtmlPictureReconstruction,
  assertHtmlPictureShaderProgram,
  assertHtmlPictureSpatialProgram,
  assertHtmlPictureTemporalProgram,
  assertHtmlRgbTransfer,
  assertHtmlShaderVisual,
  assertHtmlVisual,
  isHtmlCanvasVisual,
  isHtmlShaderVisual,
  type HtmlLut3d,
} from "@hypit/picture-program";
import {
  assertPackageSymbol,
  type NleComponentItem, type NleProcess, type NlePictureReconstruction,
  type NleTransition, type PackageSymbol,
} from "../../index.js";
import {
  isNleComponentScene,
  type NleComponentPicture, type NleComponentPreparation, type NleComponentScene,
  type NlePictureMediaInput, type NlePictureProcessEffect, type NlePictureReconstructionContext,
  type NleProcessRenderContext, type NleRenderContribution, type NleTransitionRenderContext,
  type ResolveNleMedia, type SelectedNleRenderContribution,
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
  resolveTextFont: ResolveNleTextFont,
  resolveLut: (path: string, ownerPackage?: string) => HtmlLut3d,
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
  const audioTransition = select(contributions, value => value.audioTransitions, "Audio Transition");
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
    assertHtmlRgbTransfer(rgbTransfer);
    if (effect.evaluate !== undefined && (typeof effect.evaluate !== "string" || effect.evaluate.trim().length === 0)) {
      throw new Error(`Picture RGB transfer evaluator must be a non-empty string.`);
    }
    return {
      rgbTransfer,
      ...(effect.controls === undefined ? {} : { controls: effect.controls }),
      ...(effect.evaluate === undefined ? {} : { evaluate: effect.evaluate }),
      ...(effect.data === undefined ? {} : { data: effect.data }),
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
    if ("rgbTransfer" in effect) return resolveRgbTransfer(effect, ownerPackage);
    if ("spatial" in effect) {
      assertHtmlPictureSpatialProgram(effect.spatial);
      return effect;
    }
    if ("shader" in effect) {
      assertHtmlPictureShaderProgram(effect.shader);
      assertMediaInputs(effect.mediaInputs, label);
      return effect;
    }
    if ("canvas" in effect) {
      assertHtmlCanvasVisual(effect.canvas);
      assertMediaInputs(effect.mediaInputs, label);
      return effect;
    }
    if ("temporal" in effect) {
      assertHtmlPictureTemporalProgram(effect.temporal);
      return effect;
    }
    throw new Error(`${label} returned an unsupported GPU picture effect.`);
  };
  const resolveScene = (scene: NleComponentScene, ownerPackage: string, itemId: string): NleComponentScene => {
    if (!Array.isArray(scene.layers)) throw new Error(`NLE Item ${itemId} scene requires layers.`);
    const seen = new Set<string>();
    const layers = scene.layers.map((layer, index) => {
      if (typeof layer.id !== "string" || layer.id.length === 0 || seen.has(layer.id)) {
        throw new Error(`NLE Item ${itemId} scene layer ${index} requires a unique non-empty id.`);
      }
      seen.add(layer.id);
      if (layer.content.kind === "html") assertHtmlVisual(layer.content.visual);
      else if (layer.content.kind === "canvas") {
        assertHtmlCanvasVisual(layer.content.visual);
        assertMediaInputs(layer.content.mediaInputs, `NLE Item ${itemId} scene layer ${layer.id}`);
      } else if (layer.content.kind === "shader") {
        assertHtmlShaderVisual(layer.content.visual);
        assertMediaInputs(layer.content.mediaInputs, `NLE Item ${itemId} scene layer ${layer.id}`);
      } else if (layer.content.kind === "media") {
        assertMediaInputs({ media: layer.content.input }, `NLE Item ${itemId} scene layer ${layer.id}`);
      } else {
        throw new Error(`NLE Item ${itemId} scene layer ${layer.id} has an unsupported content kind.`);
      }
      if (layer.spatial !== undefined) assertHtmlPictureSpatialProgram(layer.spatial);
      const processes = layer.processes?.map((proc: NlePictureProcessEffect, pIdx: number) =>
        validatePictureEffect(proc, ownerPackage, `NLE Item ${itemId} scene layer ${layer.id} process ${pIdx}`),
      );
      return processes === undefined ? layer : { ...layer, processes: processes as unknown as readonly NlePictureProcessEffect[] };
    });
    return { kind: "scene", layers };
  };

  return {
    componentDefinitions,
    resolveMedia,
    resolveComponent(item: NleComponentItem, context: {
      readonly media: NleComponentPreparation["resources"]["media"];
    }) {
      const cached = rendered.get(item.id);
      if (cached !== undefined) return cached;
      const implementation = component(item.component, `Item ${item.id}`);
      const inputs = {
        id: item.id, parameters: structuredClone(item.parameters),
        ...(item.sourceSize === undefined ? {} : { sourceSize: structuredClone(item.sourceSize) }),
        ...(item.sourceDuration === undefined ? {} : { sourceDuration: structuredClone(item.sourceDuration) }),
        resources: { media: structuredClone(context.media) },
      };
      const picture = evaluate(`component:${item.id}`, implementation.prepare, [item.component, inputs], () => implementation.prepare({
        ...inputs,
        resources: {
          ...inputs.resources,
          resolveTextFont(source, weight, style) {
            try { return resolveTextFont(source, weight, style); }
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
      if (Object.keys(picture).some(key => key !== "region" && key !== "visual" && key !== "mediaInputs")) {
        throw new Error(`NLE Item ${item.id} Component Picture has unknown fields.`);
      }
      assertMediaInputs(picture.mediaInputs, `NLE Item ${item.id}`);
      if (isNleComponentScene(picture.visual)) {
        if (picture.region === "intrinsic") {
          throw new Error(`NLE Item ${item.id} scene Component requires an explicit region.`);
        }
        const resolvedPicture: NleComponentPicture = {
          ...picture,
          visual: resolveScene(picture.visual, item.component.package, item.id),
        };
        rendered.set(item.id, resolvedPicture);
        return resolvedPicture;
      }
      assertHtmlContentVisual(picture.visual);
      if (picture.region === "intrinsic" && (isHtmlCanvasVisual(picture.visual) || isHtmlShaderVisual(picture.visual))) {
        throw new Error(`NLE Item ${item.id} ${picture.visual.kind} Component requires an explicit region.`);
      }
      rendered.set(item.id, picture);
      return picture;
    },
    closeComponentRegion(item: string, extent: { readonly width: number; readonly height: number }) {
      const picture = rendered.get(item);
      if (picture?.region !== "intrinsic") throw new Error(`NLE Item ${item} has no intrinsic Picture to close.`);
      rendered.set(item, { ...picture, region: { x: 0, y: 0, ...extent } });
    },
    resolvePictureOperator(process: NleProcess, context: NleProcessRenderContext, scopeId = "") {
      const implementation = pictureProcess(process.operator, `Process ${process.id}`);
      try {
        const effect = evaluate(`picture:${scopeId}:${process.id}`, implementation.render, [process.operator, process.parameters, context.controlDuration, context.resources], () => {
          const rendered = implementation.render(
            { id: process.id, parameters: structuredClone(process.parameters) },
            {
              parameters: structuredClone(context.parameters),
              controlDuration: structuredClone(context.controlDuration),
              resources: {
                media: structuredClone(context.resources?.media ?? {}),
                ...(resolvePackageResource === undefined ? {} : {
                  resolvePackageResource: (path: string, mediaType?: string) =>
                    resolvePackageResource(process.operator.package, path, mediaType),
                }),
              },
            },
          );
          if ("spatial" in rendered) {
            assertHtmlPictureSpatialProgram(rendered.spatial);
            return rendered;
          }
          if ("shader" in rendered) {
            assertHtmlPictureShaderProgram(rendered.shader);
            assertMediaInputs(rendered.mediaInputs, `Process ${process.id}`);
            return rendered;
          }
          if ("canvas" in rendered) {
            assertHtmlCanvasVisual(rendered.canvas);
            assertMediaInputs(rendered.mediaInputs, `Process ${process.id}`);
            return rendered;
          }
          if ("temporal" in rendered) {
            assertHtmlPictureTemporalProgram(rendered.temporal);
            return rendered;
          }
          if ("rgbTransfer" in rendered) return rendered;
          throw new Error(`Process ${process.id} must return a GPU picture effect (rgbTransfer, spatial, shader, canvas, or temporal).`);
        });
        return "rgbTransfer" in effect ? resolveRgbTransfer(effect, process.operator.package) : effect;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        const subject = `Process ${process.id}`;
        throw new Error(`NLE ${subject} (${process.operator.package}#${process.operator.symbol}): ${message}`, { cause });
      }
    },
    resolveAudioOperator(process: NleProcess, context: NleProcessRenderContext, scopeId = "") {
      const implementation = audioProcess(process.operator, `Process ${process.id}`);
      const effect = evaluate(`audio:${scopeId}:${process.id}`, implementation.render, [process.operator, process.parameters, context.controlDuration, context.resources], () => implementation.render(
        { id: process.id, parameters: structuredClone(process.parameters) },
        {
          parameters: structuredClone(context.parameters),
          controlDuration: structuredClone(context.controlDuration),
          ...(context.resources === undefined ? {} : { resources: structuredClone(context.resources) }),
        },
      ));
      if (typeof effect.filter !== "string" || effect.filter.trim().length === 0) {
        throw new Error(`NLE Audio Process ${process.id} requires a filter expression.`);
      }
      return effect;
    },
    resolveTransition(value: NleTransition, context: NleTransitionRenderContext) {
      const implementation = transition(value.operator, `Transition ${value.id}`);
      return evaluate(`transition:${value.id}`, implementation.render, [value.operator, value.parameters, context], () => {
        const effect = implementation.render({ id: value.id, parameters: structuredClone(value.parameters) }, structuredClone(context));
        if ("shader" in effect) {
          assertHtmlPictureShaderProgram(effect.shader);
          assertMediaInputs(effect.mediaInputs, `Transition ${value.id}`);
          return effect;
        }
        if ("canvas" in effect) {
          assertHtmlCanvasVisual(effect.canvas);
          assertMediaInputs(effect.mediaInputs, `Transition ${value.id}`);
          return effect;
        }
        throw new Error(`Transition ${value.id} must return a GPU shader or canvas effect.`);
      });
    },
    resolveAudioTransition(value: NleTransition, context: NleTransitionRenderContext) {
      const implementation = audioTransition(value.operator, `Audio Transition ${value.id}`);
      const effect = evaluate(`audio-transition:${value.id}`, implementation.render, [value.operator, value.parameters, context],
        () => implementation.render({ id: value.id, parameters: structuredClone(value.parameters) }, structuredClone(context)));
      if (typeof effect.filter !== "string" || effect.filter.trim().length === 0) {
        throw new Error(`NLE Audio Transition ${value.id} requires a filter expression.`);
      }
      return effect;
    },
    resolvePictureReconstruction(value: NlePictureReconstruction,
      context: NlePictureReconstructionContext) {
      const output = pictureReconstruction(value.using, "Picture Reconstruction").render(value, context);
      assertHtmlPictureReconstruction(output);
      return output;
    },
  };
}

export type NleRenderResolver = ReturnType<typeof createNleRenderResolver>;
