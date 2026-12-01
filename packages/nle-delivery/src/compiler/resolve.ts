import { assertHtmlPictureReconstruction, assertHtmlRgbTransfer, assertHtmlVisual, type HtmlLut3d } from "@hypit/html-program";
import {
  assertPackageSymbol,
  type NleLayoutSource, type NleComponentItem, type NleProcess, type NlePictureReconstruction,
  type NleTransition, type PackageSymbol,
} from "@hypit/nle";
import type {
  NleComponentPicture, NleComponentRenderContext, NlePictureReconstructionContext, NleProcessRenderContext,
  NleRenderContribution, NleTransitionRenderContext, ResolveNleMedia, SelectedNleRenderContribution,
} from "../render-contribution.js";
import type { ResolveNleTextFont } from "../text.js";
import type { NleComponentDefinitions } from "@hypit/nle/surface";
function select<T extends { readonly symbol: string; readonly render: unknown }>(
  contributions: readonly SelectedNleRenderContribution[],
  implementations: (value: NleRenderContribution) => readonly T[] | undefined,
  role: string,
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
      if (typeof implementation.render !== "function") {
        throw new Error(`NLE ${role} ${owner}#${binding.symbol} has no render function.`);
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
  resolveLut: (path: string) => HtmlLut3d,
  resolveLayout: (path: string) => NleLayoutSource,
) {
  const component = select(contributions, value => value.components, "Component");
  const pictureProcess = select(contributions, value => value.pictureProcesses, "Picture Process");
  const audioProcess = select(contributions, value => value.audioProcesses, "Audio Process");
  const transition = select(contributions, value => value.transitions, "Transition");
  const pictureReconstruction = select(contributions, value => value.pictureReconstructions, "Picture Reconstruction");
  const rendered = new Map<string, NleComponentPicture>();

  return {
    componentDefinitions,
    resolveMedia,
    resolveLayout,
    resolveComponent(item: NleComponentItem, context: Omit<NleComponentRenderContext, "resolveTextFont">) {
      const cached = rendered.get(item.id);
      if (cached !== undefined) return cached;
      const picture = component(item.component, `Item ${item.id}`).render(item, {
        ...context,
        resolveTextFont(source, weight, style) {
          try { return resolveTextFont(source, weight, style); }
          catch (cause) {
            throw new Error("NLE Item " + item.id + ": " + (cause instanceof Error ? cause.message : String(cause)), { cause });
          }
        },
      });
      if (Object.keys(picture).some(key => key !== "region" && key !== "visual")) {
        throw new Error(`NLE Item ${item.id} Component Picture has unknown fields.`);
      }
      assertHtmlVisual(picture.visual);
      rendered.set(item.id, picture);
      return picture;
    },
    closeComponentRegion(item: string, extent: { readonly width: number; readonly height: number }) {
      const picture = rendered.get(item);
      if (picture?.region !== "intrinsic") throw new Error(`NLE Item ${item} has no intrinsic Picture to close.`);
      rendered.set(item, { ...picture, region: { x: 0, y: 0, ...extent } });
    },
    resolvePictureOperator(process: NleProcess, context: NleProcessRenderContext) {
      const implementation = pictureProcess(process.operator, `Process ${process.id}`);
      try {
        const effect = implementation.render(process, context);
        if (!("rgbTransfer" in effect)) return effect;
        const { lut, ...stages } = effect.rgbTransfer;
        const rgbTransfer = {
          ...stages,
          ...(lut === undefined ? {} : { lut: { table: resolveLut(lut.path), amount: lut.amount } }),
        };
        assertHtmlRgbTransfer(rgbTransfer);
        return { rgbTransfer };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        const subject = `${context.scope.kind === "adjust" ? "Adjust" : "Item"} ${context.scope.item.id}`;
        throw new Error(`NLE ${subject} (${process.operator.package}#${process.operator.symbol}): ${message}`, { cause });
      }
    },
    resolveAudioOperator(process: NleProcess, context: NleProcessRenderContext) {
      const effect = audioProcess(process.operator, `Process ${process.id}`).render(process, context);
      if (typeof effect.filter !== "string" || effect.filter.trim().length === 0) {
        throw new Error(`NLE Audio Process ${process.id} requires a filter expression.`);
      }
      return effect;
    },
    resolveTransition(value: NleTransition, context: NleTransitionRenderContext) {
      return transition(value.operator, `Transition ${value.id}`).render(value, context);
    },
    resolvePictureReconstruction(value: NlePictureReconstruction,
      context: NlePictureReconstructionContext) {
      const output = pictureReconstruction(value.using, `Item ${context.item.id}`).render(value, context);
      assertHtmlPictureReconstruction(output);
      return output;
    },
  };
}

export type NleRenderResolver = ReturnType<typeof createNleRenderResolver>;
