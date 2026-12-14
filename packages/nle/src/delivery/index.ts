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
import { createHash, randomUUID } from "node:crypto";
import type { AudioProgram } from "@hypit/picture-program/audio";
import { isHtmlCanvasVisual, isHtmlShaderVisual, type HtmlCanvas, type HtmlFrameRate, type HtmlFrameRequest, type HtmlVisual } from "@hypit/picture-program";
import { exactTemporalRational, type ExactTemporalValue, type TemporalRange } from "@hypit/temporal/algebra";
import { compileAudio } from "./compiler/compile-audio.js";
import { compilePicture, expandTemporalSupportFrames } from "./compiler/compile-picture.js";
import type { NlePicturePlacementPart, NleTransitionPictureRoom } from "./compiler/types.js";
export type { NlePicturePlacementPart, NleTransitionPictureEdgeRoom, NleTransitionPictureRoom } from "./compiler/types.js";
import { lowerNleComponentPicture, lowerNleProject, resolveComponentPicture } from "./compiler/lower.js";
import { createNleRenderResolver } from "./compiler/resolve.js";
import { createProjectFontResolver } from "./project-fonts.js";
import { createProjectLutResolver } from "./project-lut.js";
export { assertNleTextFragment, assertNleTextTypography, nleTextFragment, readNleTextFontSource } from "./text.js";
export type { NleTextNode, NleTextTypography, ResolveNleTextFont } from "./text.js";
import { isNleComponentScene, nleRenderContributionKind, type NleRenderContribution } from "./render-contribution.js";
export { isNleComponentScene, nleRenderContributionKind } from "./render-contribution.js";
export type {
  NleAudioEffect, NleComponentPicture, NleComponentPreparation, NleComponentScene, NleComponentSceneLayer, NleComponentVisual,
  NlePictureCanvasEffect, NlePictureMediaInput, NlePictureMediaInputTiming, NlePicturePathMaskEffect, NlePictureProcessEffect,
  NlePictureReconstructionContext, NlePictureShaderEffect, NlePictureSpatialEffect, NlePictureTemporalEffect,
  NlePictureTransitionEffect, NleProcessRenderContext, NleRenderContribution,
  NleRenderValue, NleTransitionRenderContext,
} from "./render-contribution.js";
import {
  type HtmlAudioDeliveryPlan,
  type HtmlAudioDeliveryProfile,
  type HtmlAudioStemEntry,
  type HtmlAudioStemsDeliveryPlan,
  type HtmlAudioStemsDeliveryProfile,
  type HtmlDeliveryProfile,
  type HtmlVideoCapabilities,
  type HtmlVideoDeliveryPlan,
  type HtmlVideoDeliveryProfile,
  type HtmlVideoExecutionProgress,
  type HtmlVideoExecutionResult,
  type HtmlVideoExecutor,
  type HtmlVideoRenderer,
  type MeasureHtmlPictures,
} from "@hypit/picture-program/video";
import {
  defaultNleAudioBusId,
  snapshotNleProject,
  readNleProject,
  selectNleCompositionOutputs,
  type NleAssetReference,
  type NleCompositionOutputs,
  type NleComponentItem,
  type NleComposition,
  type NleMediaReference,
  type NlePictureTrack,
  type NleProject,
} from "../index.js";
import type { ResolvedMedia } from "@hypit/media";
import type { ResolvedProjectAsset } from "@hypit/media/asset/service";
import { resolveNleComponentDefinitions } from "../surface/index.js";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import { prepareNodeProjectDirectory, prepareNodeProjectFile, resolveNodeProjectFile } from "@hypit/project/node";

type ComponentInput = { readonly composition: NleComposition; readonly track: NlePictureTrack; readonly item: NleComponentItem };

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
    const { pictureItems, audioItems, pictureOrder, requiredPicture, requiredAudio } =
      selection?.(composition) ?? selectNleCompositionOutputs(project, composition, { picture, audio });
    if (picture) {
      const activePicture = new Set(pictureOrder);
      for (const { item, track } of pictureItems.values()) {
        if (item.kind === "adjust") {
          if (activePicture.has(item.id)) {
            assetReferences.push(...Object.values(item.assets ?? {}));
            if (item.mask?.kind === "media") mediaReferences.push(item.mask.asset);
          }
          continue;
        }
        if (!requiredPicture.has(item.id)) continue;
        if (item.source === "media" || item.source === "media-frame") {
          mediaReferences.push(item.asset);
        } else if (item.source === "component") {
          assetReferences.push(...Object.values(item.assets ?? {}));
          components.set(item.id, { composition, track, item });
        } else {
          visit(item.composition, { picture: true, audio: false });
        }
        for (const process of item.picture.processes ?? []) {
          if (!process.enabled) continue;
          assetReferences.push(...Object.values(process.assets ?? {}));
          if (process.mask?.kind === "media") mediaReferences.push(process.mask.asset);
        }
      }
      for (const transition of composition.picture.transitions) {
        if (transition.enabled === false) continue;
        if (requiredPicture.has(transition.outgoing) && requiredPicture.has(transition.incoming)) {
          assetReferences.push(...Object.values(transition.assets ?? {}));
        }
      }
    }
    if (audio) {
      for (const { item } of audioItems.values()) {
        if (!requiredAudio.has(item.id)) continue;
        if (item.source === "media") mediaReferences.push(item.asset);
        else visit(item.composition, { picture: false, audio: true });
        for (const process of item.processes ?? []) {
          if (process.enabled) assetReferences.push(...Object.values(process.assets ?? {}));
        }
      }
      for (const track of composition.audio.tracks) {
        if (!track.enabled) continue;
        for (const process of track.processes ?? []) if (process.enabled) assetReferences.push(...Object.values(process.assets ?? {}));
      }
      for (const bus of composition.audio.buses) {
        if (!bus.enabled) continue;
        for (const process of bus.processes ?? []) if (process.enabled) assetReferences.push(...Object.values(process.assets ?? {}));
      }
    }
  };
  visit(entry, outputs);
  return { mediaReferences, assetReferences, components: [...components.values()] };
}

export type PreparedNleCompilation = {
  readonly duration: ExactTemporalValue;
  readonly transitionPictureRoom: NleTransitionPictureRoom;
  planSegments(options: Omit<PlanNleRenderSegmentsOptions, "composition"> & { readonly composition?: string }): NleRenderSegmentPlan;
  expandTemporalFrames(frameRate: HtmlFrameRate, frames: readonly number[]): readonly number[];
  compilePicture(output: { readonly canvas: HtmlCanvas; readonly frameRate: HtmlFrameRate;
    readonly frames?: readonly number[];
    readonly onItemPlacement?: (part: NlePicturePlacementPart, element: string) => void }): HtmlFrameRequest["program"];
  compileFrame(output: { readonly canvas: HtmlCanvas; readonly frameRate: HtmlFrameRate; readonly range: TemporalRange }): HtmlFrameRequest;
  compileAudio(profile?: HtmlVideoDeliveryProfile["audio"]): AudioProgram | undefined;
  compileVideo(profile: HtmlVideoDeliveryProfile, range?: TemporalRange, validateAudio?: HtmlVideoExecutor["validateAudio"]): HtmlVideoDeliveryPlan;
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
  readonly measurePictures?: MeasureHtmlPictures | undefined;
  readonly segmentScope?: string;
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
  const definitions = resolveNleComponentDefinitions(input.host.packages);
  if (validateProject) definitions.assertProject(project);
  else {
    const referenced = new Set(components.flatMap(({ item }) => item.parameterRefs ?? []));
    for (const record of project.parameterRecords ?? []) {
      if (referenced.has(record.id)) definitions.assertParameterRecord(record);
    }
  }
  const resolvedMedia = new Map<string, ResolvedMedia>();
  for (const reference of [...mediaReferences, ...assetReferences.filter(entry => entry.path.endsWith(".media.json"))]) {
    input.signal?.throwIfAborted();
    if (!resolvedMedia.has(reference.path)) resolvedMedia.set(reference.path, await input.host.assets.resolveMedia(reference, files));
  }
  const resolvedAssets = new Map<string, ResolvedProjectAsset>();
  for (const reference of assetReferences) {
    input.signal?.throwIfAborted();
    if (!resolvedAssets.has(reference.path)) resolvedAssets.set(reference.path, await input.host.assets.resolveAsset(reference, files));
  }
  const contributions = input.host.packages.contributions(nleRenderContributionKind).map(entry => {
    if (entry.value === null || typeof entry.value !== "object" || Array.isArray(entry.value)) {
      throw new Error(`Project package ${entry.package} has an invalid NLE render contribution.`);
    }
    return { package: entry.package, value: entry.value as NleRenderContribution };
  });
  input.signal?.throwIfAborted();
  const assetCatalog = await input.host.assets.observe();
  const packageMediaType = (path: string, explicit?: string): string => {
    if (explicit !== undefined && explicit.length > 0) return explicit;
    const dot = path.lastIndexOf(".");
    const ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
    switch (ext) {
      case ".png": return "image/png";
      case ".jpg":
      case ".jpeg": return "image/jpeg";
      case ".webp": return "image/webp";
      case ".gif": return "image/gif";
      case ".svg": return "image/svg+xml";
      case ".json": return "application/json";
      case ".cube": return "text/plain";
      case ".js":
      case ".mjs": return "text/javascript";
      case ".wasm": return "application/wasm";
      case ".woff2": return "font/woff2";
      case ".woff": return "font/woff";
      case ".ttf": return "font/ttf";
      case ".otf": return "font/otf";
      case ".glb": return "model/gltf-binary";
      default: return "application/octet-stream";
    }
  };
  const resolvePackageResource = (packageName: string, path: string, mediaType?: string) => {
    const { address, size } = input.host.resources.resolvePackageFilePath(packageName, path);
    return { address, size, mediaType: packageMediaType(path, mediaType) };
  };
  const resolveFont = createProjectFontResolver(input.host.boundary.root, files, resolvePackageResource);
  const resolveLut = createProjectLutResolver(files, input.cache, assetCatalog, resolvePackageResource);
  const resolver = createNleRenderResolver(contributions, definitions, reference => {
    const value = resolvedMedia.get(reference.path);
    if (value === undefined) throw new Error(`NLE delivery did not resolve Media ${reference.path}.`);
    return structuredClone(value);
  }, reference => {
    const value = resolvedAssets.get(reference.path);
    if (value === undefined) throw new Error(`NLE delivery did not resolve Asset ${reference.path}.`);
    return structuredClone(value);
  }, resolveFont, resolveLut, files, input.cache, resolvePackageResource);
  const intrinsic = components.flatMap(({ track, item }) => {
    const { value: { picture }, dependencies } = files.capture(() => resolveComponentPicture(project, track, item, resolver));
    return picture.region === "intrinsic" && !isNleComponentScene(picture.visual)
      && !isHtmlCanvasVisual(picture.visual) && !isHtmlShaderVisual(picture.visual)
      ? [{ id: item.id, visual: picture.visual, dependencies }] : [];
  });
  if (intrinsic.length === 0) return resolver;
  const pending: { readonly id: string; readonly visual: HtmlVisual; readonly key: string;
    readonly dependencies: ReadonlyMap<string, string | undefined> }[] = [];
  for (const entry of intrinsic) {
    const key = JSON.stringify(entry.visual);
    const cached = input.cache?.readMeasurement(key, files);
    if (cached !== undefined) resolver.closeComponentRegion(entry.id, cached);
    else pending.push({ ...entry, key });
  }
  if (pending.length === 0) return resolver;
  if (input.measurePictures === undefined) throw new Error(`NLE Item ${pending[0]!.id} requires an HTML picture layout executor.`);
  const extents = await input.measurePictures(pending.map(({ visual }) => visual), input.signal);
  if (extents.length !== pending.length || !extents.every(({ width, height }) =>
    Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) {
    throw new Error("NLE picture measurement returned invalid dimensions.");
  }
  pending.forEach(({ id, key, dependencies }, index) => {
    const extent = extents[index]!;
    input.cache?.writeMeasurement(key, dependencies, extent);
    resolver.closeComponentRegion(id, extent);
  });
  return resolver;
}

export async function prepareNleComponentPicture(input: NleCompilationInput & {
  readonly composition: string;
  readonly item: string;
}): Promise<{ readonly region: { readonly width: number; readonly height: number };
  readonly constant: boolean; readonly expandTemporalFrames: PreparedNleCompilation["expandTemporalFrames"]; readonly compilePicture: PreparedNleCompilation["compilePicture"] }> {
  const files = input.fileReads ?? new ProjectFileReads(input.host.files);
  const project = readCompilationProject(input, files);
  const composition = project.compositions.find(value => value.id === input.composition);
  const track = composition?.picture.tracks.find(value => value.items.some(item => item.id === input.item));
  const item = track?.items.find(value => value.id === input.item);
  if (composition === undefined || track === undefined || item?.kind !== "present" || item.source !== "component") {
    throw new Error(`NLE Composition ${input.composition} has no Picture Component ${input.item}.`);
  }
  const resolver = await prepareRenderResolver(input, files, project, [], Object.values(item.assets ?? {}), [{ composition, track, item }]);
  const program = lowerNleComponentPicture(project, composition, track, item, resolver);
  if (!files.isCurrent()) throw new Error("Project inputs changed during NLE preparation.");
  const pictureOccurrences = program.picture?.occurrences ?? {};
  const occurrence = pictureOccurrences[item.id];
  const isStaticVisual = occurrence !== undefined
    && occurrence.content.kind === "visual"
    && !isHtmlCanvasVisual(occurrence.content.visual)
    && !isHtmlShaderVisual(occurrence.content.visual)
    && occurrence.content.visual.setup === undefined
    && Object.keys(pictureOccurrences).length === 1;
  return {
    region: program.pictureDomain!.region,
    constant: occurrence?.picture.kind === "constant" && isStaticVisual,
    expandTemporalFrames: (frameRate: HtmlFrameRate, frames: readonly number[]) => expandTemporalSupportFrames(program, frameRate, frames),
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
      const components = located.filter((value): value is ComponentInput =>
        value.item.kind === "present" && value.item.source === "component");
      const mediaReferences = located.flatMap(({ item }) => {
        if (item.kind === "adjust") return item.mask?.kind === "media" ? [item.mask.asset] : [];
        const base = item.source === "media" || item.source === "media-frame" ? [item.asset] : [];
        const maskMedia = (item.picture.processes ?? []).flatMap(p => p.enabled && p.mask?.kind === "media" ? [p.mask.asset] : []);
        return [...base, ...maskMedia];
      });
      const assetReferences = located.flatMap(({ item }) => {
        if (item.kind === "adjust") return Object.values(item.assets ?? {});
        const base = item.source === "component" ? Object.values(item.assets ?? {}) : [];
        const procAssets = (item.picture.processes ?? []).flatMap(process => Object.values(process.assets ?? {}));
        return [...base, ...procAssets];
      });
      const resolver = await prepareRenderResolver(input, files, project, mediaReferences, assetReferences, components, false);
      const lowering = previous.lowering.update(project, affected, resolver);
      input.signal?.throwIfAborted();
      if (lowering !== undefined && files.isCurrent()) {
        input.cache!.preparations.delete(key);
        input.cache!.preparations.set(key, { environment: input.host, files, lowering });
        return { program: lowering.graph };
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
  const resolver = await prepareRenderResolver(input, files, project, mediaReferences, assetReferences, components);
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
    input.cache.preparations.set(key, { environment: input.host, files, lowering });
    while (input.cache.preparations.size > 8) input.cache.preparations.delete(input.cache.preparations.keys().next().value!);
  }
  return { program };
}

/** Compile a Composition's mix independently of its Picture programme. */
export async function prepareNleCompositionAudio(input: Omit<NleCompilationInput, "pictureOnly"> & {
  readonly profile: NonNullable<HtmlVideoDeliveryProfile["audio"]>;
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
  readonly profile: HtmlAudioDeliveryProfile;
  readonly range?: TemporalRange;
  readonly validateAudio?: NonNullable<HtmlVideoExecutor["validateAudio"]>;
}): Promise<HtmlAudioDeliveryPlan> {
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
    ...(input.profile.audio.bitrateKbps === undefined ? {} : { bitrateKbps: input.profile.audio.bitrateKbps }),
    ...(input.range === undefined ? {} : { range: input.range }),
  };
}

/** Prepare one sample-aligned Audio Program per selected Composition Audio Bus. */
export async function prepareNleAudioStemsDelivery(input: Omit<NleCompilationInput, "pictureOnly" | "pictureDemand"> & {
  readonly profile: HtmlAudioStemsDeliveryProfile;
  readonly range?: TemporalRange;
  readonly validateAudio?: NonNullable<HtmlVideoExecutor["validateAudio"]>;
}): Promise<HtmlAudioStemsDeliveryPlan> {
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
  const stems: HtmlAudioStemEntry[] = requestedIds.map(busId => {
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
    ...(input.profile.audio.bitrateKbps === undefined ? {} : { bitrateKbps: input.profile.audio.bitrateKbps }),
    ...(input.range === undefined ? {} : { range: input.range }),
  };
}

/** Content-stable host RenderCache scope identifier for a ProjectHost boundary. */
export function projectRenderCacheScope(host: ProjectHost): string {
  return createHash("sha256").update(host.boundary.root).digest("hex").slice(0, 16);
}

function exactStartFrameOffset(range: TemporalRange | undefined, frameRate: HtmlFrameRate): number | undefined {
  if (range === undefined) return 0;
  const start = exactTemporalRational(range.start);
  const num = start.numerator * BigInt(frameRate.numerator);
  const den = start.denominator * BigInt(frameRate.denominator);
  if (den <= 0n || num < 0n || num % den !== 0n) return undefined;
  return Number(num / den);
}

export async function prepareNleCompilation(input: NleCompilationInput): Promise<PreparedNleCompilation> {
  const { program } = await prepareCompositionGraph(input, { picture: true, audio: input.pictureOnly !== true });
  function audioProgram(profile?: HtmlVideoDeliveryProfile["audio"]): AudioProgram | undefined {
    return program.audio === undefined ? undefined : compileAudio({
      program,
      sampleRate: profile?.sampleRate ?? 48_000,
      channels: profile?.channels ?? 2,
    });
  }
  return {
    duration: structuredClone(program.domain.duration),
    transitionPictureRoom: program.transitionPictureRoom ?? {},
    planSegments(options) {
      return planNleRenderSegments(program, {
        ...options,
        composition: options.composition ?? input.composition ?? program.id,
      });
    },
    expandTemporalFrames(frameRate, frames) {
      return expandTemporalSupportFrames(program, frameRate, frames);
    },
    compilePicture(output) {
      if (input.pictureDemand !== undefined && (JSON.stringify(output.frameRate) !== JSON.stringify(input.pictureDemand.frameRate)
        || JSON.stringify(output.frames) !== JSON.stringify(input.pictureDemand.frames))) throw new Error("Picture output must match the prepared demand.");
      return compilePicture(program, output, input.cache?.picture);
    },
    compileFrame(output) {
      if (input.pictureDemand !== undefined) throw new Error("Finite Picture demand is consumed through compilePicture.");
      return {
        program: compilePicture(program, output, input.cache?.picture),
        frames: [0],
        picture: { alpha: "opaque", matte: output.canvas.background },
      };
    },
    compileAudio: audioProgram,
    compileVideo(profile, range, validateAudio) {
      if (input.pictureDemand !== undefined) throw new Error("Video delivery requires complete preparation.");
      const format = profile.picture.format ?? "mp4";
      const alpha = profile.picture.alpha ?? "opaque";
      if (alpha === "straight" && format === "mp4") {
        throw new Error('MP4 (H.264) delivery does not support straight alpha; choose "mov-prores4444" or "webm-vp9".');
      }
      const audio = audioProgram(profile.audio);
      if (audio !== undefined) validateAudio?.(audio, range);
      const { width, height, background, frameRate, quality } = profile.picture;
      const visual = compilePicture(program, {
        frameRate, canvas: { width, height, background, alpha }, ...(range === undefined ? {} : { range }),
      });
      const scope = input.segmentScope ?? projectRenderCacheScope(input.host);
      let cacheSegments: readonly { readonly startFrame: number; readonly endFrameExclusive: number; readonly signature: string }[] = [];
      if (format === "mp4" && alpha === "opaque") {
        const startOffset = exactStartFrameOffset(range, frameRate);
        if (startOffset !== undefined) {
          const segmentPlan = planNleRenderSegments(program, {
            composition: input.composition ?? program.id,
            frameRate,
            canvas: { width, height, background, alpha },
            quality,
          });
          cacheSegments = segmentPlan.segments
            .filter(seg => seg.startFrame >= startOffset && seg.endFrameExclusive <= startOffset + visual.frameCount)
            .map(seg => ({
              startFrame: seg.startFrame - startOffset,
              endFrameExclusive: seg.endFrameExclusive - startOffset,
              signature: seg.signature,
            }));
        }
      }
      return {
        visual: {
          program: visual,
          picture: alpha === "straight" ? { alpha: "straight" } : { alpha: "opaque", matte: background },
          quality,
        },
        cache: { scope, segments: cacheSegments },
        ...(profile.picture.smartRender === undefined ? {} : { smartRender: profile.picture.smartRender }),
        ...(format === "mp4" ? {} : { format }),
        ...(audio === undefined ? {} : { audio }),
        ...(range === undefined ? {} : { range }),
      };
    },
  };
}

export async function prepareNleDelivery(input: {
  readonly host: ProjectHost;
  readonly document: string;
  readonly profile: HtmlVideoDeliveryProfile;
  readonly composition?: string;
  readonly range?: TemporalRange;
  readonly snapshot?: NleProject;
  readonly signal?: AbortSignal;
  readonly validateAudio?: NonNullable<HtmlVideoExecutor["validateAudio"]>;
  readonly measurePictures?: MeasureHtmlPictures | undefined;
  readonly segmentScope?: string;
}): Promise<HtmlVideoDeliveryPlan> {
  const compilation = await prepareNleCompilation(input);
  return compilation.compileVideo(input.profile, input.range, input.validateAudio);
}

export type NleDeliveryActionHandle = string;
export type NleDeliveryProgress = { readonly phase: "prepare" } | HtmlVideoExecutionProgress;
export type NleDeliveryActionObservation = { readonly handle: NleDeliveryActionHandle } & (
  | { readonly state: "queued" }
  | { readonly state: "running"; readonly progress: NleDeliveryProgress }
  | { readonly state: "complete"; readonly result: HtmlVideoExecutionResult }
  | { readonly state: "failed"; readonly diagnostic: string }
  | { readonly state: "cancelled" }
);
export type NleDeliveryActionListener = (observation: NleDeliveryActionObservation) => void;

export type NleDeliveryRequest = {
  readonly document: string;
  readonly destination: string;
  readonly profile: HtmlDeliveryProfile;
  readonly composition?: string;
  readonly range?: TemporalRange;
  readonly renderer?: HtmlVideoRenderer;
  readonly snapshot?: NleProject;
};

export interface NleDeliveryService {
  observeCapabilities(): Promise<HtmlVideoCapabilities>;
  start(request: NleDeliveryRequest): Promise<NleDeliveryActionHandle>;
  observe(handle: NleDeliveryActionHandle): NleDeliveryActionObservation;
  subscribe(handle: NleDeliveryActionHandle, listener: NleDeliveryActionListener): () => void;
  cancel(handle: NleDeliveryActionHandle): NleDeliveryActionObservation;
  close(): void;
}

type Action = {
  observation: NleDeliveryActionObservation;
  readonly abort: AbortController;
  readonly listeners: Set<NleDeliveryActionListener>;
};

class ProjectNleDeliveryService implements NleDeliveryService {
  readonly #host: ProjectHost;
  readonly #executor: HtmlVideoExecutor;
  readonly #segmentScope: string | undefined;
  readonly #actions = new Map<string, Action>();
  #closed = false;

  constructor(host: ProjectHost, executor: HtmlVideoExecutor, segmentScope?: string) {
    this.#host = host;
    this.#executor = executor;
    this.#segmentScope = segmentScope;
  }

  observeCapabilities(): Promise<HtmlVideoCapabilities> {
    return this.#executor.observeCapabilities();
  }

  async start(request: NleDeliveryRequest): Promise<string> {
    if (this.#closed) throw new Error("NLE Delivery Service is closed.");
    const root = this.#host.boundary.root;
    const { path: document } = await resolveNodeProjectFile(root, request.document, "NLE delivery document");
    const isStems = !("picture" in request.profile) && "stems" in request.profile && request.profile.stems;
    const { address: destination } = isStems
      ? await prepareNodeProjectDirectory(root, request.destination, "NLE delivery destination")
      : await prepareNodeProjectFile(root, request.destination, {
          label: "NLE delivery destination", createDirectories: true,
        });
    if (this.#closed) throw new Error("NLE Delivery Service is closed.");
    const handle = randomUUID();
    const action: Action = {
      observation: { handle, state: "queued" },
      abort: new AbortController(),
      listeners: new Set(),
    };
    this.#actions.set(handle, action);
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
    if (action.observation.state === "queued" || action.observation.state === "running") action.abort.abort();
    return structuredClone(action.observation);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const action of this.#actions.values()) {
      if (action.observation.state === "queued" || action.observation.state === "running") action.abort.abort();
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

  async #run(action: Action, request: NleDeliveryRequest, destination: string): Promise<void> {
    const handle = action.observation.handle;
    const onProgress = (progress: HtmlVideoExecutionProgress) => {
      if (!action.abort.signal.aborted && action.observation.state === "running") {
        this.#publish(action, { handle, state: "running", progress });
      }
    };
    try {
      this.#publish(action, { handle, state: "running", progress: { phase: "prepare" } });
      if (!("picture" in request.profile)) {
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
          const result = await this.#executor.executeAudioStems(plan, { destination, signal: action.abort.signal, onProgress });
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
        const result = await this.#executor.executeAudio(plan, { destination, signal: action.abort.signal, onProgress });
        this.#publish(action, { handle, state: "complete", result });
        return;
      }
      const execution = await this.#executor.prepare(request.renderer, action.abort.signal);
      const compilation = await prepareNleCompilation({
        host: this.#host, document: request.document, signal: action.abort.signal,
        measurePictures: execution.measurePictures?.bind(execution),
        ...(this.#segmentScope === undefined ? {} : { segmentScope: this.#segmentScope }),
        ...(request.composition === undefined ? {} : { composition: request.composition }),
        ...(request.snapshot === undefined ? {} : { snapshot: request.snapshot }),
      });
      const plan = compilation.compileVideo(
        request.profile,
        request.range,
        this.#executor.validateAudio?.bind(this.#executor),
      );
      action.abort.signal.throwIfAborted();
      const result = await execution.execute(plan, {
        destination,
        signal: action.abort.signal,
        onProgress,
      });
      this.#publish(action, { handle, state: "complete", result });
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
  readonly executor: HtmlVideoExecutor;
  readonly segmentScope?: string;
}): NleDeliveryService {
  return new ProjectNleDeliveryService(input.host, input.executor, input.segmentScope);
}
