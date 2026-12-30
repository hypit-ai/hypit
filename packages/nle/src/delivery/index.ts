import { pictureDemandSelection, type NlePictureDemand, type NlePictureSelection } from "./compiler/picture-demand.js";
export type { NlePictureDemand } from "./compiler/picture-demand.js";
import { NleIncrementalLowering, type NleLoweringUnit } from "./compiler/incremental-lowering.js";
import { NleCompilationCache } from "./compilation-cache.js";
export { NleCompilationCache } from "./compilation-cache.js";
import { planNleRenderSegments, type NleRenderSegmentPlan, type PlanNleRenderSegmentsOptions } from "./segment-plan.js";
export {
  planNleRenderSegments,
  type NleRenderSegmentDescriptor,
  type NleRenderSegmentKind,
  type NleRenderSegmentPlan,
  type PlanNleRenderSegmentsOptions,
} from "./segment-plan.js";
export {
  nleCoverCanvasExtent,
  planNleCoverFrame,
  prepareNleCoverFrame,
  type NleCoverCanvasExtent,
  type NleCoverFramePlan,
  type PreparedNleCoverFrame,
} from "./cover.js";
import { createHash, randomUUID } from "node:crypto";
import type { AudioProgram } from "@hypit/picture-program/audio";
import { isPictureCanvasVisual, isPictureShaderVisual, shaderUsesTimeUniforms, type PictureCanvas, type PictureFrameRate, type PictureFrameRequest } from "@hypit/picture-program";
import { exactTemporalRational, multiplyRational, rational, rationalToNumber, type ExactTemporalValue, type TemporalRange } from "@hypit/temporal/algebra";
import { compileAudio } from "./compiler/compile-audio.js";
import { compilePicture, expandTemporalSupportFrames, temporalSupportFrameRadius } from "./compiler/compile-picture.js";
import { pictureRangeFrameSpan } from "./compiler/output.js";
import type { NlePicturePlacementPart, NleTransitionPictureRoom } from "./compiler/types.js";
export type { NlePicturePlacementPart, NleTransitionPictureEdgeRoom, NleTransitionPictureRoom } from "./compiler/types.js";
import { evaluatePictureProcessEffect, lowerNleComponentPicture, lowerNleProject } from "./compiler/lower.js";
import { createNleRenderResolver, type NleRenderResolver } from "./compiler/resolve.js";
export type NleResolvedPictureProcessEffect = ReturnType<NleRenderResolver["resolvePictureOperator"]>;
import { createProjectFontAssetResolver } from "./project-fonts.js";
import { createProjectLutResolver } from "./project-lut.js";
export {
  assertNleTextTypography,
  collectFontSlotAssets,
  collectFontSlotPaths,
  fontAssetSlotName,
  resolveFontStack,
} from "./text.js";
export type { NleTextTypography, ResolveNleFontAsset } from "./text.js";
import { collectNleOperatorCapabilities, nleRenderContributionKind, type NlePictureProcessEffect, type NleRenderContribution } from "./render-contribution.js";
export { collectNleOperatorCapabilities, isNleComponentScene, nleRenderContributionKind } from "./render-contribution.js";
export type {
  NleAudioEffect, NleComponentPicture, NleComponentPreparation, NleComponentScene, NleComponentSceneLayer, NleComponentVisual,
  NleOperatorCapabilitiesRegistry, NlePictureCanvasEffect, NlePictureColorCapabilities, NlePictureColorCapabilityContext,
  NlePictureInputPortSpec, NlePictureMediaInput, NlePictureMediaInputTiming, NlePicturePathMaskEffect, NlePictureProcessCapabilities,
  NlePictureProcessEffect, NlePictureShaderEffect, NlePictureSpatialEffect, NlePictureTemporalEffect,
  NlePictureTransitionEffect, NleProcessRenderContext, NleRenderContribution, NleRenderResources,
  NleRenderValue, NleResolvedPictureInputInfo, NleTransitionRenderContext,
} from "./render-contribution.js";
import {
  videoDeliveryFormatSpec,
  type PictureAudioDeliveryPlan,
  type PictureAudioDeliveryProfile,
  type PictureAudioStemEntry,
  type PictureAudioStemsDeliveryPlan,
  type PictureAudioStemsDeliveryProfile,
  type PictureBrowserDelivery,
  type PictureBrowserDeliveryHandle,
  type PictureSegmentSpan,
  type PictureDeliveryProfile,
  type PictureStillFrameMetadata,
  type PictureVideoCapabilities,
  type PictureVideoDeliveryPlan,
  type PictureVideoDeliveryProfile,
  type PictureVideoExecutionProgress,
  type PictureVideoExecutionResult,
  type PictureVideoExecutor,
  type PictureVideoRenderer,
} from "@hypit/picture-program/video";
import {
  defaultNleAudioBusId,
  snapshotNleProject,
  flattenNlePictureTracks,
  isNlePictureSpace,
  isNlePictureStack,
  readNleProject,
  selectNleCompositionOutputs,
  type NleAdjustItem,
  type NleAssetReference,
  type NleCompositionOutputs,
  type NleComponentItem,
  type NleComposition,
  type NleMediaReference,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureLayer,
  type NlePicturePresentItem,
  type NlePictureProcess,
  type NlePictureTrack,
  type NleProject,
} from "../index.js";
import type { ResolvedMedia } from "@hypit/media";
import type { ResolvedProjectAsset } from "@hypit/media/asset/service";
import { resolveNleComponentDefinitions } from "../surface/index.js";
import { collectNleRenderFidelityWarnings, type NleRenderFidelityWarning } from "../session/fidelity-diagnostics.js";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import { prepareNodeProjectDirectory, prepareNodeProjectFile, resolveNodeProjectFile } from "@hypit/project/node";

type ComponentInput = { readonly composition: NleComposition; readonly track: NlePictureTrack | undefined; readonly item: NleComponentItem };

function collectHostAssets(
  project: NleProject,
  host: { readonly assets?: Readonly<Record<string, NleAssetReference>>; readonly parameterRefs?: readonly string[] },
  into: NleAssetReference[],
): void {
  if (host.assets !== undefined) into.push(...Object.values(host.assets));
  if (host.parameterRefs !== undefined && project.parameterRecords !== undefined) {
    for (const ref of host.parameterRefs) {
      const record = project.parameterRecords.find(candidate => candidate.id === ref);
      if (record?.assets !== undefined) into.push(...Object.values(record.assets));
    }
  }
}

function compositionInputs(project: NleProject, entry: string, outputs: NleCompositionOutputs, selection?: NlePictureSelection) {
  const compositions = new Map(project.compositions.map(value => [value.id, value] as const));
  const visited = new Set<string>();
  const mediaReferences: NleMediaReference[] = [];
  const assetReferences: NleAssetReference[] = [];
  const components = new Map<string, ComponentInput>();
  const visit = (id: string, { picture, audio }: NleCompositionOutputs) => {
    const key = JSON.stringify([id, picture, audio]);
    if (visited.has(key)) return;
    visited.add(key);
    const composition = compositions.get(id)!;
    const collectPictureInput = (input: NlePictureInput) => {
      if (input.source === "media") {
        mediaReferences.push(input.asset);
      } else if (input.source === "composition") {
        visit(input.composition, { picture: true, audio: false });
      }
    };
    const collectPictureInputs = (inputs: NlePictureInputs | undefined) => {
      if (inputs === undefined) return;
      for (const input of Object.values(inputs)) collectPictureInput(input);
    };
    const collectPresent = (item: NlePicturePresentItem, track: NlePictureTrack | undefined) => {
      if (item.source === "media") {
        mediaReferences.push(item.asset);
      } else if (item.source === "component") {
        collectHostAssets(project, item, assetReferences);
        collectPictureInputs(item.pictureInputs);
        components.set(item.id, { composition, track, item });
      } else {
        visit(item.composition, { picture: true, audio: false });
      }
      for (const process of item.picture.processes ?? []) {
        if (!process.enabled) continue;
        collectHostAssets(project, process, assetReferences);
        collectPictureInputs(process.pictureInputs);
        if (process.mask?.kind === "picture") collectPictureInput(process.mask.input);
      }
    };
    const { pictureItems, audioItems, pictureOrder, requiredPicture, signalItems, requiredSignals, requiredAudio } =
      selection?.(composition) ?? selectNleCompositionOutputs(project, composition, { picture, audio });
    if (picture) {
      const activePicture = new Set(pictureOrder);
      for (const { item, track } of pictureItems.values()) {
        if (item.kind === "adjust") {
          if (activePicture.has(item.id)) {
            for (const process of item.processes) {
              if (!process.enabled) continue;
              collectHostAssets(project, process, assetReferences);
              collectPictureInputs(process.pictureInputs);
              if (process.mask?.kind === "picture") collectPictureInput(process.mask.input);
            }
            if (item.mask?.kind === "picture") collectPictureInput(item.mask.input);
          }
          continue;
        }
        if (!requiredPicture.has(item.id)) continue;
        collectPresent(item, track);
      }
      for (const { item } of signalItems.values()) {
        if (!requiredSignals.has(item.id)) continue;
        collectPresent(item, undefined);
      }
      const collectStacks = (layers: readonly NlePictureLayer[]) => {
        for (const layer of layers) {
          if (!layer.enabled) continue;
          if (isNlePictureSpace(layer)) {
            if (layer.mask?.kind === "picture") collectPictureInput(layer.mask.input);
            continue;
          }
          if (!isNlePictureStack(layer)) continue;
          if (layer.isolate) {
            for (const process of layer.processes ?? []) {
              if (!process.enabled) continue;
              collectHostAssets(project, process, assetReferences);
              collectPictureInputs(process.pictureInputs);
              if (process.mask?.kind === "picture") collectPictureInput(process.mask.input);
            }
            if (layer.mask?.kind === "picture") collectPictureInput(layer.mask.input);
          }
          collectStacks(layer.tracks);
        }
      };
      collectStacks(composition.picture.tracks);
      for (const transition of composition.picture.transitions) {
        if (transition.enabled === false) continue;
        const active = (requiredPicture.has(transition.outgoing) && requiredPicture.has(transition.incoming))
          || (requiredSignals.has(transition.outgoing) && requiredSignals.has(transition.incoming));
        if (active) {
          collectHostAssets(project, transition, assetReferences);
          collectPictureInputs(transition.pictureInputs);
        }
      }
    }
    if (audio) {
      for (const { item } of audioItems.values()) {
        if (!requiredAudio.has(item.id)) continue;
        if (item.source === "media") mediaReferences.push(item.asset);
        else visit(item.composition, { picture: false, audio: true });
        for (const process of item.processes ?? []) {
          if (process.enabled) collectHostAssets(project, process, assetReferences);
        }
      }
      for (const track of composition.audio.tracks) {
        if (!track.enabled) continue;
        for (const process of track.processes ?? []) if (process.enabled) collectHostAssets(project, process, assetReferences);
      }
      for (const bus of composition.audio.buses) {
        if (!bus.enabled) continue;
        for (const process of bus.processes ?? []) if (process.enabled) collectHostAssets(project, process, assetReferences);
      }
    }
  };
  visit(entry, outputs);
  return { mediaReferences, assetReferences, components: [...components.values()] };
}

export type PreparedNleCompilation = {
  readonly duration: ExactTemporalValue;
  readonly transitionPictureRoom: NleTransitionPictureRoom;
  readonly warnings: readonly NleRenderFidelityWarning[];
  evaluatePictureOperator(
    project: NleProject,
    scope: { readonly id: string; readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue },
    process: NlePictureProcess,
  ): NleResolvedPictureProcessEffect;
  planSegments(options: Omit<PlanNleRenderSegmentsOptions, "composition" | "resourceVersion"> & {
    readonly composition?: string;
    readonly resourceVersion?: PlanNleRenderSegmentsOptions["resourceVersion"];
  }): NleRenderSegmentPlan;
  expandTemporalFrames(frameRate: PictureFrameRate, frames: readonly number[]): readonly number[];
  temporalSupportRadius(frameRate: PictureFrameRate): { readonly back: number; readonly fwd: number };
  compilePicture(output: { readonly canvas: PictureCanvas; readonly frameRate: PictureFrameRate;
    readonly quality?: import("@hypit/picture-program").PictureRasterRequest["quality"];
    readonly frames?: readonly number[];
    readonly onItemPlacement?: (part: NlePicturePlacementPart, element: string) => void }): PictureFrameRequest["program"];
  compileFrame(output: { readonly canvas: PictureCanvas; readonly frameRate: PictureFrameRate; readonly range: TemporalRange;
    readonly quality?: import("@hypit/picture-program").PictureRasterRequest["quality"] }): PictureFrameRequest;
  compileAudio(profile?: PictureVideoDeliveryProfile["audio"]): AudioProgram | undefined;
  compileVideo(profile: PictureVideoDeliveryProfile, range?: TemporalRange, validateAudio?: PictureVideoExecutor["validateAudio"]): PictureVideoDeliveryPlan;
};

type NleCompilationInput = {
  readonly host: ProjectHost;
  readonly document: string;
  readonly snapshot?: NleProject;
  readonly composition?: string;
  readonly pictureOnly?: boolean;
  readonly pictureDemand?: NlePictureDemand;
  readonly fileReads?: ProjectFileReads;
  readonly cache?: NleCompilationCache;
  readonly signal?: AbortSignal;
  /** Compute non-fatal render fidelity warnings (defaults to `true`). */
  readonly includeWarnings?: boolean;
  /** Delivery frame rate used when computing render fidelity warnings (defaults to `project.editRate`). */
  readonly frameRate?: PictureFrameRate;
};

function readCompilationProject(input: NleCompilationInput, files: ProjectFileReads): NleProject {
  input.signal?.throwIfAborted();
  return input.snapshot === undefined
    ? readNleProject(new TextDecoder().decode(files.read(input.document).bytes))
    : snapshotNleProject(input.snapshot);
}

async function prepareRenderResolver(input: NleCompilationInput, files: ProjectFileReads, project: NleProject,
  mediaReferences: readonly NleMediaReference[], assetReferences: readonly NleAssetReference[],
  components: readonly ComponentInput[], validateProject = true) {
  const definitions = resolveNleComponentDefinitions(input.host.componentEnvironment);
  if (validateProject) definitions.assertProject(project);
  else {
    const referenced = new Set(components.flatMap(({ item }) => item.parameterRefs ?? []));
    for (const record of project.parameterRecords ?? []) {
      if (referenced.has(record.id)) definitions.assertParameterRecord(record);
    }
  }
  const resolvedMedia = new Map<string, ResolvedMedia>();
  for (const reference of mediaReferences) {
    input.signal?.throwIfAborted();
    if (!resolvedMedia.has(reference.path)) resolvedMedia.set(reference.path, await input.host.assets.resolveMedia(reference, files));
  }
  const resolvedAssets = new Map<string, ResolvedProjectAsset>();
  for (const reference of assetReferences) {
    input.signal?.throwIfAborted();
    if (!resolvedAssets.has(reference.path)) resolvedAssets.set(reference.path, await input.host.assets.resolveAsset(reference, files));
  }
  const contributions = input.host.componentEnvironment.contributions(nleRenderContributionKind).map(entry => {
    if (entry.value === null || typeof entry.value !== "object" || Array.isArray(entry.value)) {
      throw new Error(`Project component ${entry.component} has an invalid NLE render contribution.`);
    }
    return { component: entry.component, value: entry.value as NleRenderContribution };
  });
  input.signal?.throwIfAborted();
  const assetCatalog = await input.host.assets.observe();
  const resolveClientModule = (componentName: string) => {
    const { address, size } = input.host.resources.resolveComponentFilePath(componentName, "client.mjs");
    return { address, size, mediaType: "text/javascript" };
  };
  const resolveFontAsset = createProjectFontAssetResolver(files);
  const resolveLut = createProjectLutResolver(files, input.cache);
  const resolver = createNleRenderResolver(contributions, definitions, reference => {
    const value = resolvedMedia.get(reference.path);
    if (value === undefined) throw new Error(`NLE delivery did not resolve Media ${reference.path}.`);
    return structuredClone(value);
  }, reference => {
    const value = resolvedAssets.get(reference.path);
    if (value === undefined) throw new Error(`NLE delivery did not resolve Asset ${reference.path}.`);
    return structuredClone(value);
  }, resolveFontAsset, resolveLut, files, input.cache, resolveClientModule);
  return { resolver, assetCatalog };
}

export async function prepareNleComponentPicture(input: NleCompilationInput & {
  readonly composition: string;
  readonly item: string;
}): Promise<{
  readonly region: { readonly width: number; readonly height: number };
  readonly constant: boolean;
  readonly expandTemporalFrames: PreparedNleCompilation["expandTemporalFrames"];
  readonly compilePicture: PreparedNleCompilation["compilePicture"];
}> {
  const files = input.fileReads ?? new ProjectFileReads(input.host.files);
  const project = readCompilationProject(input, files);
  const composition = project.compositions.find(value => value.id === input.composition);
  const track = composition === undefined
    ? undefined
    : flattenNlePictureTracks(composition.picture.tracks).find(value => value.items.some(item => item.id === input.item));
  const signal = track === undefined
    ? composition?.picture.signals?.find(value => value.items.some(item => item.id === input.item))
    : undefined;
  const item = track?.items.find(value => value.id === input.item)
    ?? signal?.items.find(value => value.id === input.item);
  if (composition === undefined || item?.kind !== "present" || item.source !== "component") {
    throw new Error(`NLE Composition ${input.composition} has no Picture Component ${input.item}.`);
  }
  const mediaRefs: NleMediaReference[] = [];
  const assetRefs: NleAssetReference[] = [];
  collectHostAssets(project, item, assetRefs);
  const compInputs: ComponentInput[] = [{ composition, track, item }];
  const visitedSignals = new Set<string>();
  const signalById = new Map((composition.picture.signals ?? []).map(entry => [entry.id, entry] as const));
  const collectPictureInputRef = (pictureInput: NlePictureInput): void => {
    if (pictureInput.source === "media") {
      mediaRefs.push(pictureInput.asset);
    } else if (pictureInput.source === "composition") {
      const childInputs = compositionInputs(project, pictureInput.composition, { picture: true, audio: false });
      mediaRefs.push(...childInputs.mediaReferences);
      assetRefs.push(...childInputs.assetReferences);
      compInputs.push(...childInputs.components);
    } else if (pictureInput.source === "signal") {
      collectSignal(pictureInput.signal);
    }
  };
  const collectSignal = (signalId: string): void => {
    if (visitedSignals.has(signalId)) return;
    visitedSignals.add(signalId);
    const sigTrack = signalById.get(signalId);
    if (sigTrack === undefined || !sigTrack.enabled) return;
    const activeIds = new Set<string>();
    for (const sigItem of sigTrack.items) {
      if (!sigItem.enabled) continue;
      activeIds.add(sigItem.id);
      if (sigItem.source === "media") {
        mediaRefs.push(sigItem.asset);
      } else if (sigItem.source === "component") {
        collectHostAssets(project, sigItem, assetRefs);
        compInputs.push({ composition, track: undefined, item: sigItem });
        for (const nested of Object.values(sigItem.pictureInputs ?? {})) collectPictureInputRef(nested);
      } else {
        const childInputs = compositionInputs(project, sigItem.composition, { picture: true, audio: false });
        mediaRefs.push(...childInputs.mediaReferences);
        assetRefs.push(...childInputs.assetReferences);
        compInputs.push(...childInputs.components);
      }
      for (const process of sigItem.picture.processes ?? []) {
        if (!process.enabled) continue;
        collectHostAssets(project, process, assetRefs);
        for (const nested of Object.values(process.pictureInputs ?? {})) collectPictureInputRef(nested);
        if (process.mask?.kind === "picture") collectPictureInputRef(process.mask.input);
      }
    }
    for (const transition of composition.picture.transitions) {
      if (transition.enabled === false) continue;
      if (activeIds.has(transition.outgoing) && activeIds.has(transition.incoming)) {
        collectHostAssets(project, transition, assetRefs);
        for (const nested of Object.values(transition.pictureInputs ?? {})) collectPictureInputRef(nested);
      }
    }
  };
  for (const pictureInput of Object.values(item.pictureInputs ?? {})) {
    collectPictureInputRef(pictureInput);
  }
  const { resolver } = await prepareRenderResolver(input, files, project, mediaRefs, assetRefs, compInputs);
  const program = lowerNleComponentPicture(project, composition, track, item, resolver);
  if (!files.isCurrent()) throw new Error("Project inputs changed during NLE preparation.");
  const pictureOccurrences = program.picture?.occurrences ?? {};
  const occurrence = pictureOccurrences[item.id];
  const isStaticVisual = occurrence !== undefined
    && occurrence.content.kind === "visual"
    && (isPictureCanvasVisual(occurrence.content.visual)
      ? occurrence.content.visual.temporal?.mode === "static"
      : isPictureShaderVisual(occurrence.content.visual)
        ? (() => {
            const sh = occurrence.content.visual.shader;
            return sh.evaluate === undefined
              && (sh.uniformBindings === undefined || Object.keys(sh.uniformBindings).length === 0)
              && (sh.animatedParams === undefined || Object.keys(sh.animatedParams).length === 0)
              && sh.feedback === undefined
              && (sh.temporalInputs === undefined || Object.keys(sh.temporalInputs).length === 0)
              && (sh.aovInputs === undefined || Object.keys(sh.aovInputs).length === 0)
              && !shaderUsesTimeUniforms(sh.passes);
          })()
        : false)
    && Object.keys(pictureOccurrences).length === 1;
  return {
    region: program.pictureDomain!.region,
    constant: occurrence?.picture.kind === "constant" && isStaticVisual,
    expandTemporalFrames: (frameRate: PictureFrameRate, frames: readonly number[]) => expandTemporalSupportFrames(program, frameRate, frames),
    compilePicture: output => compilePicture(program, output, input.cache?.picture),
  };
}

async function prepareCompositionGraph(input: NleCompilationInput, outputs: NleCompositionOutputs) {
  const files = input.fileReads ?? new ProjectFileReads(input.host.files);
  const project = readCompilationProject(input, files);
  const selected = input.composition ?? project.rootComposition;
  const composition = project.compositions.find(value => value.id === selected);
  if (composition === undefined) {
    throw new Error(`NLE Project ${project.id} has no Composition ${selected}.`);
  }
  if (input.pictureDemand !== undefined && (!outputs.picture || outputs.audio)) throw new Error("Picture demand requires Picture-only preparation.");
  const key = JSON.stringify([input.document, selected, outputs, input.pictureDemand]);
  const previous = input.cache?.preparations.get(key);
  if (previous?.environment === input.host && files.inherit(previous.files)) {
    const affected = previous.lowering.affected(project);
    if (affected !== undefined) {
      const located = affected.map(id => previous.lowering.input(project, id));
      const components: ComponentInput[] = located.flatMap(value =>
        value.item.kind === "present" && value.item.source === "component"
          ? [{ composition: value.composition, track: value.track, item: value.item }]
          : []);
      const mediaFromInput = (value: NlePictureInput | undefined): NleMediaReference[] =>
        value !== undefined && value.source === "media" ? [value.asset] : [];
      const mediaFromInputs = (values: NlePictureInputs | undefined): NleMediaReference[] =>
        values === undefined ? [] : Object.values(values).flatMap(mediaFromInput);
      const mediaReferences = located.flatMap(({ item }) => {
        if (item.kind === "adjust") {
          const procMedia = item.processes.flatMap(p => !p.enabled ? [] : [
            ...mediaFromInputs(p.pictureInputs),
            ...(p.mask?.kind === "picture" ? mediaFromInput(p.mask.input) : []),
          ]);
          return [
            ...procMedia,
            ...(item.mask?.kind === "picture" ? mediaFromInput(item.mask.input) : []),
          ];
        }
        const base = item.source === "media"
          ? [item.asset]
          : item.source === "component"
            ? mediaFromInputs(item.pictureInputs)
            : [];
        const procMedia = (item.picture.processes ?? []).flatMap(p => !p.enabled ? [] : [
          ...mediaFromInputs(p.pictureInputs),
          ...(p.mask?.kind === "picture" ? mediaFromInput(p.mask.input) : []),
        ]);
        return [...base, ...procMedia];
      });
      const assetReferences = located.flatMap(({ item }) => {
        if (item.kind === "adjust") return item.processes.flatMap(process => !process.enabled ? [] : Object.values(process.assets ?? {}));
        const base = item.source === "component" ? Object.values(item.assets ?? {}) : [];
        const procAssets = (item.picture.processes ?? []).flatMap(process => !process.enabled ? [] : Object.values(process.assets ?? {}));
        return [...base, ...procAssets];
      });
      const { resolver, assetCatalog } = await prepareRenderResolver(input, files, project, mediaReferences, assetReferences, components, false);
      const mergedResolver: typeof resolver = {
        ...resolver,
        resolveMedia(reference) {
          try { return resolver.resolveMedia(reference); }
          catch { return previous.resolver.resolveMedia(reference); }
        },
        resolveAsset(reference) {
          try { return resolver.resolveAsset(reference); }
          catch { return previous.resolver.resolveAsset(reference); }
        },
      };
      const lowering = previous.lowering.update(project, affected, mergedResolver);
      input.signal?.throwIfAborted();
      if (lowering !== undefined && files.isCurrent()) {
        input.cache!.preparations.delete(key);
        input.cache!.preparations.set(key, { environment: input.host, files, lowering, resolver: mergedResolver });
        return { program: lowering.graph, resolver: mergedResolver, project, composition, assetCatalog };
      }
    }
  }
  let selection: NlePictureSelection | undefined;
  if (input.pictureDemand !== undefined) {
    const indices = input.cache?.pictureDemandIndices.get(project) ?? new Map();
    input.cache?.pictureDemandIndices.set(project, indices);
    selection = pictureDemandSelection(project, composition, input.pictureDemand, indices);
  }
  const { mediaReferences, assetReferences, components } = compositionInputs(project, selected, outputs, selection);
  const { resolver, assetCatalog } = await prepareRenderResolver(input, files, project, mediaReferences, assetReferences, components);
  const units = new Map<string, NleLoweringUnit>();
  const program = lowerNleProject(project, resolver, composition, outputs, (composition, track, item, context, value) => {
    units.set(item.id, { composition, track, item, context, value });
  }, selection);
  if (!files.isCurrent()) throw new Error("Project inputs changed during NLE preparation.");
  input.signal?.throwIfAborted();
  if (input.cache !== undefined && outputs.audio === false) {
    const lowering = new NleIncrementalLowering(project, program);
    lowering.install(units);
    input.cache.preparations.delete(key);
    input.cache.preparations.set(key, { environment: input.host, files, lowering, resolver });
    while (input.cache.preparations.size > 8) input.cache.preparations.delete(input.cache.preparations.keys().next().value!);
  }
  return { program, resolver, project, composition, assetCatalog };
}

/** Compile a Composition's mix independently of its Picture programme. */
export async function prepareNleCompositionAudio(input: Omit<NleCompilationInput, "pictureOnly"> & {
  readonly profile: NonNullable<PictureVideoDeliveryProfile["audio"]>;
}): Promise<AudioProgram | undefined> {
  input.signal?.throwIfAborted();
  const files = input.fileReads ?? new ProjectFileReads(input.host.files);
  const project = readCompilationProject(input, files);
  const selected = input.composition ?? project.rootComposition;
  const composition = project.compositions.find(value => value.id === selected);
  if (composition === undefined) throw new Error(`NLE Project ${project.id} has no Composition ${selected}.`);
  // An absent mix is a valid observation, not an empty executable Programme.
  if (selectNleCompositionOutputs(project, composition, { picture: false, audio: true }).audioOrder.length === 0) return undefined;
  const { program } = await prepareCompositionGraph({ ...input, snapshot: project, fileReads: files }, { picture: false, audio: true });
  return program.audio === undefined ? undefined : compileAudio({ program, ...input.profile });
}

/** Prepare a pure-audio delivery plan without lowering or measuring Picture tracks. */
export async function prepareNleAudioDelivery(input: Omit<NleCompilationInput, "pictureOnly" | "pictureDemand"> & {
  readonly profile: PictureAudioDeliveryProfile;
  readonly range?: TemporalRange;
  readonly validateAudio?: NonNullable<PictureVideoExecutor["validateAudio"]>;
}): Promise<PictureAudioDeliveryPlan> {
  const audio = await prepareNleCompositionAudio({
    ...input,
    profile: { sampleRate: input.profile.audio.sampleRate, channels: input.profile.audio.channels },
  });
  if (audio === undefined) {
    throw new Error(`NLE Composition ${input.composition ?? "root"} has no Audio output to deliver.`);
  }
  input.validateAudio?.(audio, input.range);
  return {
    audio,
    format: input.profile.audio.format,
    cache: { scope: projectRenderCacheScope(input.host) },
    ...(input.profile.audio.bitrateKbps === undefined ? {} : { bitrateKbps: input.profile.audio.bitrateKbps }),
    ...(input.range === undefined ? {} : { range: input.range }),
  };
}

/** Prepare one sample-aligned Audio Program per selected Composition Audio Bus. */
export async function prepareNleAudioStemsDelivery(input: Omit<NleCompilationInput, "pictureOnly" | "pictureDemand"> & {
  readonly profile: PictureAudioStemsDeliveryProfile;
  readonly range?: TemporalRange;
  readonly validateAudio?: NonNullable<PictureVideoExecutor["validateAudio"]>;
}): Promise<PictureAudioStemsDeliveryPlan> {
  input.signal?.throwIfAborted();
  const files = input.fileReads ?? new ProjectFileReads(input.host.files);
  const project = readCompilationProject(input, files);
  const selected = input.composition ?? project.rootComposition;
  const composition = project.compositions.find(value => value.id === selected);
  if (composition === undefined) throw new Error(`NLE Project ${project.id} has no Composition ${selected}.`);
  if (selectNleCompositionOutputs(project, composition, { picture: false, audio: true }).audioOrder.length === 0) {
    throw new Error(`NLE Composition ${selected} has no Audio output to deliver as stems.`);
  }
  const { program } = await prepareCompositionGraph(
    { ...input, composition: selected, snapshot: project, fileReads: files },
    { picture: false, audio: true },
  );
  if (program.audio === undefined) {
    throw new Error(`NLE Composition ${selected} has no Audio output to deliver as stems.`);
  }
  const declared = new Map(composition.audio.buses.map(bus => [bus.id, bus] as const));
  const orderedIds: string[] = [];
  for (const bus of composition.audio.buses) orderedIds.push(bus.id);
  if (!declared.has(defaultNleAudioBusId)) orderedIds.push(defaultNleAudioBusId);
  const requestedIds = input.profile.buses !== undefined && input.profile.buses.length > 0
    ? [...new Set(input.profile.buses)]
    : orderedIds;
  const stems: PictureAudioStemEntry[] = requestedIds.map(busId => {
    const stemProgram = compileAudio({
      program,
      sampleRate: input.profile.audio.sampleRate,
      channels: input.profile.audio.channels,
      bus: busId,
    });
    input.validateAudio?.(stemProgram, input.range);
    const name = declared.get(busId)?.name ?? (busId === defaultNleAudioBusId ? "Master" : busId);
    return { bus: busId, name, program: stemProgram };
  });
  return {
    stems,
    format: input.profile.audio.format,
    cache: { scope: projectRenderCacheScope(input.host) },
    ...(input.profile.audio.bitrateKbps === undefined ? {} : { bitrateKbps: input.profile.audio.bitrateKbps }),
    ...(input.range === undefined ? {} : { range: input.range }),
  };
}

/** Content-stable host RenderCache scope identifier for a ProjectHost boundary. */
export function projectRenderCacheScope(host: ProjectHost): string {
  return host.cacheScope ?? createHash("sha256").update(host.boundary.root).digest("hex").slice(0, 16);
}

export async function prepareNleCompilation(input: NleCompilationInput): Promise<PreparedNleCompilation> {
  const { program, resolver, project, composition, assetCatalog } = await prepareCompositionGraph(input, { picture: true, audio: input.pictureOnly !== true });
  const shouldCollectWarnings = input.includeWarnings ?? true;
  const renderContributions = input.host.componentEnvironment.contributions(nleRenderContributionKind).map(entry => ({
    component: entry.component,
    value: entry.value as NleRenderContribution,
  }));
  const capabilities = collectNleOperatorCapabilities(renderContributions);
  const warnings = shouldCollectWarnings
    ? collectNleRenderFidelityWarnings({
        project,
        composition,
        assetsByPath: new Map(assetCatalog.entries.map(entry => [entry.reference.path, entry] as const)),
        capabilities,
        ...(input.frameRate === undefined ? {} : { frameRate: input.frameRate }),
      })
    : [];
  function audioProgram(profile?: PictureVideoDeliveryProfile["audio"]): AudioProgram | undefined {
    return program.audio === undefined ? undefined : compileAudio({
      program,
      sampleRate: profile?.sampleRate ?? 48_000,
      channels: profile?.channels ?? 2,
    });
  }
  return {
    duration: structuredClone(program.domain.duration),
    transitionPictureRoom: program.transitionPictureRoom ?? {},
    warnings,
    evaluatePictureOperator(project, scope, process) {
      const comp = project.compositions.find(entry => entry.id === (input.composition ?? project.rootComposition));
      return evaluatePictureProcessEffect(project, process, scope, resolver, comp?.picture.canvas, comp);
    },
    planSegments(options) {
      return planNleRenderSegments(program, {
        ...options,
        composition: options.composition ?? input.composition ?? program.id,
        resourceVersion: options.resourceVersion ?? (address => input.host.files.resourceVersion(address)),
      });
    },
    expandTemporalFrames(frameRate, frames) {
      return expandTemporalSupportFrames(program, frameRate, frames);
    },
    temporalSupportRadius(frameRate) {
      const r = temporalSupportFrameRadius(program, frameRate);
      return { back: Math.ceil(r.back), fwd: Math.ceil(r.fwd) };
    },
    compilePicture(output) {
      if (input.pictureDemand !== undefined) {
        if (JSON.stringify(output.frameRate) !== JSON.stringify(input.pictureDemand.frameRate)) {
          throw new Error("Picture output must match the prepared demand.");
        }
        const demandedFrames = input.pictureDemand.frames;
        const win = input.pictureDemand.window;
        if (win === undefined) {
          if (JSON.stringify(output.frames) !== JSON.stringify(demandedFrames)) {
            throw new Error("Picture output must match the prepared demand.");
          }
        } else {
          if (output.frames === undefined || output.frames.length === 0) {
            throw new Error("Picture output must match the prepared demand.");
          }
          const minAllowed = Math.max(0, demandedFrames[0]! - win.beforeFrames);
          const maxAllowed = demandedFrames[demandedFrames.length - 1]! + win.afterFrames;
          if (output.frames[0]! < minAllowed || output.frames[output.frames.length - 1]! > maxAllowed) {
            throw new Error("Picture output exceeds the prepared temporal demand window.");
          }
        }
      }
      return compilePicture(program, output, input.cache?.picture);
    },
    compileFrame(output) {
      if (input.pictureDemand !== undefined) throw new Error("Finite Picture demand is consumed through compilePicture.");
      const span = pictureRangeFrameSpan(program, output.frameRate, output.range);
      const frame = span.startFrame;
      const supportFrames = expandTemporalSupportFrames(program, output.frameRate, [frame]);
      return {
        program: compilePicture(program, { ...output, frames: supportFrames }, input.cache?.picture),
        frames: [frame],
        picture: { alpha: "opaque", matte: output.canvas.background },
      };
    },
    compileAudio: audioProgram,
    compileVideo(profile, range, validateAudio): PictureVideoDeliveryPlan {
      if (input.pictureDemand !== undefined) throw new Error("Video delivery requires complete preparation.");
      const format = profile.picture.format ?? "mp4";
      const spec = videoDeliveryFormatSpec(format);
      const alpha = profile.picture.alpha ?? "opaque";
      if (alpha === "straight" && !spec.supportsAlpha) {
        throw new Error(`Delivery format "${format}" does not support straight alpha; choose "mov-prores4444", "webm-vp9", "gif", "webp", or "png".`);
      }
      if (profile.picture.loop !== undefined && (!Number.isSafeInteger(profile.picture.loop) || profile.picture.loop < 0)) {
        throw new Error("Delivery picture loop count must be a non-negative integer.");
      }
      if ((profile.picture.frames !== undefined || profile.picture.sheet !== undefined) && spec.kind !== "still-image") {
        throw new Error(`Discrete frames and contact sheets require a still-image format ("png" or "jpg"), not "${format}".`);
      }
      if (profile.picture.frames !== undefined) {
        if (profile.picture.frames.length === 0 || profile.picture.frames.length > 2048) {
          throw new Error("Still-image delivery frames must contain between 1 and 2048 frame indices.");
        }
        for (let i = 0; i < profile.picture.frames.length; i += 1) {
          const frame = profile.picture.frames[i]!;
          if (!Number.isSafeInteger(frame) || frame < 0 || (i > 0 && frame <= profile.picture.frames[i - 1]!)) {
            throw new Error("Still-image delivery frames must be strictly increasing non-negative integers.");
          }
        }
      }
      const sheet = profile.picture.sheet;
      if (sheet !== undefined) {
        if (!Number.isSafeInteger(sheet.columns) || sheet.columns < 1 || sheet.columns > 32
          || !Number.isSafeInteger(sheet.rows) || sheet.rows < 1 || sheet.rows > 32) {
          throw new Error("Contact sheet columns and rows must be integers from 1 through 32.");
        }
        if (sheet.cellWidth !== undefined && (!Number.isSafeInteger(sheet.cellWidth) || sheet.cellWidth < 16)) {
          throw new Error("Contact sheet cellWidth must be an integer >= 16.");
        }
        if (sheet.cellHeight !== undefined && (!Number.isSafeInteger(sheet.cellHeight) || sheet.cellHeight < 16)) {
          throw new Error("Contact sheet cellHeight must be an integer >= 16.");
        }
      }
      const audio = spec.supportsAudio ? audioProgram(profile.audio) : undefined;
      if (audio !== undefined) validateAudio?.(audio, range);
      const { width, height, background, frameRate, quality } = profile.picture;
      const renderWidth = sheet?.cellWidth ?? width;
      const renderHeight = sheet?.cellHeight ?? height;
      const rangeSpan = pictureRangeFrameSpan(program, frameRate, range);
      const requestedStillFrames = spec.kind === "still-image"
        ? (profile.picture.frames ?? [rangeSpan.startFrame])
        : undefined;
      let stillFrames: readonly PictureStillFrameMetadata[] | undefined;
      if (requestedStillFrames !== undefined) {
        for (const frame of requestedStillFrames) {
          if (frame < rangeSpan.startFrame || frame >= rangeSpan.endFrameExclusive) {
            throw new Error("Still-image delivery frames must lie inside the selected Programme range.");
          }
        }
        const dtRat = rational(BigInt(frameRate.denominator), BigInt(frameRate.numerator));
        stillFrames = requestedStillFrames.map((frame) => {
          const seconds = rationalToNumber(multiplyRational(rational(BigInt(frame)), dtRat));
          return { frame, seconds: Number(seconds.toFixed(6)) };
        });
      }
      const compiledStillFrames = requestedStillFrames === undefined
        ? undefined
        : expandTemporalSupportFrames(program, frameRate, requestedStillFrames);
      const visual = compilePicture(program, {
        frameRate,
        canvas: { width: renderWidth, height: renderHeight, background, alpha },
        quality,
        ...(compiledStillFrames !== undefined
          ? { frames: compiledStillFrames }
          : range !== undefined
            ? { range }
            : {}),
      }, input.cache?.picture);
      const scope = projectRenderCacheScope(input.host);
      let cacheSegments: readonly PictureSegmentSpan[] = [];
      if (format === "mp4" && alpha === "opaque") {
        const { segments } = planNleRenderSegments(program, {
          composition: input.composition ?? program.id,
          frameRate,
          canvas: { width: renderWidth, height: renderHeight, background, alpha },
          quality,
          resourceVersion: address => input.host.files.resourceVersion(address),
        });
        cacheSegments = segments.flatMap((segment): readonly PictureSegmentSpan[] => {
          const startFrame = Math.max(segment.startFrame, rangeSpan.startFrame);
          const endFrameExclusive = Math.min(segment.endFrameExclusive, rangeSpan.endFrameExclusive);
          if (startFrame >= endFrameExclusive) return [];
          const whole = startFrame === segment.startFrame && endFrameExclusive === segment.endFrameExclusive;
          return [{
            startFrame,
            endFrameExclusive,
            // A range that ends inside a segment stores its partial segment under the exact frames it holds.
            signature: whole ? segment.signature
              : createHash("sha256").update(`${segment.signature}:${startFrame}:${endFrameExclusive}`).digest("hex").slice(0, 32),
            kind: segment.kind,
            spanKey: segment.spanKey,
            hasSequential: segment.hasSequential,
          }];
        });
      }
      return {
        visual: {
          program: visual,
          picture: alpha === "straight" ? { alpha: "straight" } : { alpha: "opaque", matte: background },
          quality,
          ...(range === undefined ? {} : { range: rangeSpan }),
          ...(requestedStillFrames === undefined ? {} : { frames: requestedStillFrames }),
        },
        cache: { scope, segments: cacheSegments },
        ...(profile.picture.smartRender === undefined ? {} : { smartRender: profile.picture.smartRender }),
        ...(format === "mp4" ? {} : { format }),
        ...(profile.picture.loop === undefined ? {} : { loop: profile.picture.loop }),
        ...(stillFrames === undefined ? {} : { stillFrames }),
        ...(sheet === undefined ? {} : { sheet }),
        ...(audio === undefined ? {} : { audio }),
        ...(range === undefined ? {} : { range }),
      };
    },
  };
}

export async function prepareNleDelivery(input: {
  readonly host: ProjectHost;
  readonly document: string;
  readonly profile: PictureVideoDeliveryProfile;
  readonly composition?: string;
  readonly range?: TemporalRange;
  readonly snapshot?: NleProject;
  readonly signal?: AbortSignal;
  readonly validateAudio?: NonNullable<PictureVideoExecutor["validateAudio"]>;
}): Promise<PictureVideoDeliveryPlan> {
  const compilation = await prepareNleCompilation({
    ...input,
    frameRate: input.profile.picture.frameRate,
  });
  return compilation.compileVideo(input.profile, input.range, input.validateAudio);
}

export type NleDeliveryActionHandle = string;
export type NleDeliveryProgress = { readonly phase: "prepare" } | PictureVideoExecutionProgress;
export type NleDeliveryActionObservation = { readonly handle: NleDeliveryActionHandle } & (
  | { readonly state: "queued"; readonly cancelling?: true }
  | { readonly state: "running"; readonly progress: NleDeliveryProgress; readonly cancelling?: true }
  | { readonly state: "complete"; readonly result: PictureVideoExecutionResult; readonly warnings?: readonly NleRenderFidelityWarning[] }
  /** Rendered in the requesting remote browser, which joins the pieces into the finished file. */
  | { readonly state: "ready"; readonly browser: PictureBrowserDelivery; readonly warnings?: readonly NleRenderFidelityWarning[] }
  | { readonly state: "failed"; readonly diagnostic: string }
  | { readonly state: "cancelled" }
);
export type NleDeliveryActionListener = (observation: NleDeliveryActionObservation) => void;

export type NleDeliveryRequest = {
  readonly document: string;
  /** Project-relative output path, or a file that the requesting remote browser saves itself. */
  readonly destination: string | { readonly kind: "browser" };
  readonly profile: PictureDeliveryProfile;
  /** Browser tab that asked for the delivery. Absent for CLI and Agent requests. */
  readonly clientId?: string;
  readonly composition?: string;
  readonly range?: TemporalRange;
  readonly renderer?: PictureVideoRenderer;
  readonly overwrite?: boolean;
  readonly snapshot?: NleProject;
};

export type NleDeliveryStartHook = (entry: {
  readonly projectRoot: string;
  readonly handle: NleDeliveryActionHandle;
  readonly title: string;
  readonly service: NleDeliveryService;
}) => Promise<void> | void;

export interface NleDeliveryService {
  observeCapabilities(): Promise<PictureVideoCapabilities>;
  subscribeCapabilities?(listener: () => void): () => void;
  start(request: NleDeliveryRequest): Promise<NleDeliveryActionHandle>;
  has(handle: NleDeliveryActionHandle): boolean;
  observe(handle: NleDeliveryActionHandle): NleDeliveryActionObservation;
  subscribe(handle: NleDeliveryActionHandle, listener: NleDeliveryActionListener): () => void;
  /**
   * Deliveries that have not finished, oldest first. A file that a browser saves itself is only
   * reported to the tab that asked for it, until that tab has taken it over.
   */
  active(clientId?: string): readonly NleDeliveryActionObservation[];
  /** Stop a running delivery, or release the files a finished browser delivery still holds. */
  cancel(handle: NleDeliveryActionHandle): NleDeliveryActionObservation;
  close(): void;
}

type Action = {
  observation: NleDeliveryActionObservation;
  readonly abort: AbortController;
  readonly listeners: Set<NleDeliveryActionListener>;
  /** Tab that saves the file itself. */
  readonly savedBy?: string;
  /** Host files a finished browser delivery is still reading. */
  release?: () => void;
};

/** How long a finished browser delivery keeps its Host files after the browser last read one. */
const BROWSER_DELIVERY_IDLE_MS = 5 * 60_000;

class ProjectNleDeliveryService implements NleDeliveryService {
  readonly #host: ProjectHost;
  readonly #executor: PictureVideoExecutor;
  readonly #onStart: NleDeliveryStartHook | undefined;
  readonly #actions = new Map<string, Action>();
  #closed = false;

  constructor(host: ProjectHost, executor: PictureVideoExecutor, onStart?: NleDeliveryStartHook) {
    this.#host = host;
    this.#executor = executor;
    this.#onStart = onStart;
  }

  has(handle: string): boolean {
    return this.#actions.has(handle);
  }

  observeCapabilities(): Promise<PictureVideoCapabilities> {
    return this.#executor.observeCapabilities();
  }

  subscribeCapabilities(listener: () => void): () => void {
    return this.#executor.subscribeCapabilities?.(listener) ?? (() => {});
  }

  async start(request: NleDeliveryRequest): Promise<string> {
    if (this.#closed) throw new Error("NLE Delivery Service is closed.");
    const root = this.#host.boundary.root;
    const { path: document } = await resolveNodeProjectFile(root, request.document, "NLE delivery document");
    const isStems = !("picture" in request.profile) && "stems" in request.profile && request.profile.stems;
    const isStill = "picture" in request.profile
      && videoDeliveryFormatSpec(request.profile.picture.format ?? "mp4").kind === "still-image";
    const isStillDirectory = isStill && typeof request.destination === "string" && !/\.(?:png|jpe?g)$/iu.test(request.destination);
    const destination = typeof request.destination !== "string" ? undefined : (isStems || isStillDirectory
      ? await prepareNodeProjectDirectory(root, request.destination, "NLE delivery destination")
      : await prepareNodeProjectFile(root, request.destination, {
          label: "NLE delivery destination", createDirectories: true,
        })).address;
    if (this.#closed) throw new Error("NLE Delivery Service is closed.");
    const handle = randomUUID();
    const action: Action = {
      observation: { handle, state: "queued" },
      abort: new AbortController(),
      listeners: new Set(),
      ...(typeof request.destination === "string" || request.clientId === undefined ? {} : { savedBy: request.clientId }),
    };
    this.#actions.set(handle, action);
    if (this.#onStart !== undefined) {
      await this.#onStart({
        projectRoot: root,
        handle,
        title: typeof request.destination === "string" ? `Exporting ${request.destination}` : "Exporting for download",
        service: this,
      });
    }
    void this.#run(action, { ...request, document }, destination);
    return handle;
  }

  observe(handle: string): NleDeliveryActionObservation {
    const action = this.#require(handle);
    return structuredClone(action.observation);
  }

  subscribe(handle: string, listener: NleDeliveryActionListener): () => void {
    const action = this.#require(handle);
    action.listeners.add(listener);
    listener(structuredClone(action.observation));
    return () => action.listeners.delete(listener);
  }

  cancel(handle: string): NleDeliveryActionObservation {
    const action = this.#require(handle);
    if (action.observation.state === "queued" || action.observation.state === "running") {
      action.abort.abort();
      if (action.observation.cancelling !== true) {
        this.#publish(action, { ...action.observation, cancelling: true });
      }
    }
    action.release?.();
    return structuredClone(action.observation);
  }

  active(clientId?: string): readonly NleDeliveryActionObservation[] {
    return [...this.#actions.values()]
      .filter(({ observation, savedBy, release }) => (savedBy === undefined || savedBy === clientId)
        && (observation.state === "queued" || observation.state === "running" || release !== undefined))
      .map(({ observation }) => structuredClone(observation));
  }

  /** Hold the Host files of a finished browser delivery until it is released or stops reading them. */
  #lease(action: Action, delivery: PictureBrowserDeliveryHandle): void {
    const release = () => {
      clearTimeout(timer);
      unsubscribe();
      delete action.release;
      void delivery.close().catch(() => undefined);
    };
    let timer = setTimeout(release, BROWSER_DELIVERY_IDLE_MS).unref();
    const unsubscribe = delivery.onActivity(() => {
      clearTimeout(timer);
      timer = setTimeout(release, BROWSER_DELIVERY_IDLE_MS).unref();
    });
    action.release = release;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const action of this.#actions.values()) {
      if (action.observation.state === "queued" || action.observation.state === "running") action.abort.abort();
      action.release?.();
    }
  }

  #require(handle: string): Action {
    const action = this.#actions.get(handle);
    if (action === undefined) throw new Error(`Unknown NLE Delivery Action ${handle}.`);
    return action;
  }

  #publish(action: Action, observation: NleDeliveryActionObservation): void {
    action.observation = observation;
    for (const listener of action.listeners) listener(structuredClone(observation));
  }

  async #run(action: Action, request: NleDeliveryRequest, destination: string | undefined): Promise<void> {
    const handle = action.observation.handle;
    const onProgress = (progress: PictureVideoExecutionProgress) => {
      if (!action.abort.signal.aborted && action.observation.state === "running") {
        this.#publish(action, { handle, state: "running", progress });
      }
    };
    try {
      if (action.abort.signal.aborted) {
        this.#publish(action, { handle, state: "cancelled" });
        return;
      }
      this.#publish(action, { handle, state: "running", progress: { phase: "prepare" } });
      if (!("picture" in request.profile)) {
        if (destination === undefined) throw new Error("Audio deliveries are saved to the project.");
        if ("stems" in request.profile && request.profile.stems) {
          if (this.#executor.executeAudioStems === undefined) {
            throw new Error("Audio Bus Stems delivery is unavailable on this executor.");
          }
          const plan = await prepareNleAudioStemsDelivery({
            host: this.#host,
            document: request.document,
            profile: request.profile,
            signal: action.abort.signal,
            ...(request.composition === undefined ? {} : { composition: request.composition }),
            ...(request.range === undefined ? {} : { range: request.range }),
            ...(request.snapshot === undefined ? {} : { snapshot: request.snapshot }),
            ...(this.#executor.validateAudio === undefined ? {} : { validateAudio: this.#executor.validateAudio.bind(this.#executor) }),
          });
          action.abort.signal.throwIfAborted();
          const result = await this.#executor.executeAudioStems(plan, {
            destination,
            ...(request.overwrite === true ? { overwrite: true } : {}),
            signal: action.abort.signal,
            onProgress,
          });
          this.#publish(action, { handle, state: "complete", result });
          return;
        }
        if (this.#executor.executeAudio === undefined) {
          throw new Error("Audio-only delivery is unavailable on this executor.");
        }
        const plan = await prepareNleAudioDelivery({
          host: this.#host,
          document: request.document,
          profile: request.profile,
          signal: action.abort.signal,
          ...(request.composition === undefined ? {} : { composition: request.composition }),
          ...(request.range === undefined ? {} : { range: request.range }),
          ...(request.snapshot === undefined ? {} : { snapshot: request.snapshot }),
          ...(this.#executor.validateAudio === undefined ? {} : { validateAudio: this.#executor.validateAudio.bind(this.#executor) }),
        });
        action.abort.signal.throwIfAborted();
        const result = await this.#executor.executeAudio(plan, {
          destination,
          ...(request.overwrite === true ? { overwrite: true } : {}),
          signal: action.abort.signal,
          onProgress,
        });
        this.#publish(action, { handle, state: "complete", result });
        return;
      }
      const { clientId } = request;
      const execution = destination === undefined ? undefined
        : await this.#executor.prepare(request.renderer, action.abort.signal);
      const compilation = await prepareNleCompilation({
        host: this.#host, document: request.document, signal: action.abort.signal,
        frameRate: request.profile.picture.frameRate,
        ...(request.composition === undefined ? {} : { composition: request.composition }),
        ...(request.snapshot === undefined ? {} : { snapshot: request.snapshot }),
      });
      const plan = compilation.compileVideo(
        request.profile,
        request.range,
        this.#executor.validateAudio?.bind(this.#executor),
      );
      action.abort.signal.throwIfAborted();
      const warnings = compilation.warnings.length > 0 ? { warnings: compilation.warnings } : {};
      if (execution === undefined || destination === undefined) {
        if (this.#executor.executeForBrowser === undefined || clientId === undefined) {
          throw new Error("A browser delivery requires a connected remote browser.");
        }
        const delivery = await this.#executor.executeForBrowser(plan, { clientId, signal: action.abort.signal, onProgress });
        if (action.abort.signal.aborted) {
          await delivery.close();
          action.abort.signal.throwIfAborted();
        }
        this.#lease(action, delivery);
        this.#publish(action, { handle, state: "ready", browser: delivery.delivery, ...warnings });
        return;
      }
      const result = await execution.execute(plan, {
        destination,
        ...(clientId === undefined ? {} : { clientId }),
        ...(request.overwrite === true ? { overwrite: true } : {}),
        signal: action.abort.signal,
        onProgress,
      });
      this.#publish(action, {
        handle,
        state: "complete",
        result,
        ...warnings,
      });
    } catch (error) {
      this.#publish(action, action.abort.signal.aborted
        ? { handle, state: "cancelled" }
        : { handle, state: "failed",
          diagnostic: error instanceof Error ? error.message : String(error) });
    }
  }
}

export function openNleDeliveryService(input: {
  readonly host: ProjectHost;
  readonly executor: PictureVideoExecutor;
  readonly onStart?: NleDeliveryStartHook;
}): NleDeliveryService {
  return new ProjectNleDeliveryService(input.host, input.executor, input.onStart);
}
