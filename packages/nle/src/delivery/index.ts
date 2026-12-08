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
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concatLocalVideoSegments, muxLocalVideo, renderAudioProgramLocally, type LocalMediaToolchainOptions } from "@hypit/render-local/media";
import type { AudioProgram } from "@hypit/picture-program/audio";
import { isHtmlCanvasVisual, isHtmlShaderVisual, type HtmlCanvas, type HtmlFrameRate, type HtmlFrameRequest, type HtmlVisual } from "@hypit/picture-program";
import type { ExactTemporalValue, TemporalRange } from "@hypit/temporal/algebra";
import { compileAudio } from "./compiler/compile-audio.js";
import { compilePicture } from "./compiler/compile-picture.js";
import type { NlePicturePlacementPart, NleTransitionPictureRoom } from "./compiler/types.js";
export type { NlePicturePlacementPart, NleTransitionPictureEdgeRoom, NleTransitionPictureRoom } from "./compiler/types.js";
import { lowerNleComponentPicture, lowerNleProject, resolveComponentPicture } from "./compiler/lower.js";
import { createNleRenderResolver } from "./compiler/resolve.js";
import { createProjectFontResolver } from "./project-fonts.js";
import { createProjectLutResolver } from "./project-lut.js";
export { assertNleTextFragment, assertNleTextTypography, nleTextFragment, readNleTextFontSource } from "./text.js";
export type { NleTextNode, NleTextTypography, ResolveNleTextFont } from "./text.js";
import { nleRenderContributionKind, type NleRenderContribution } from "./render-contribution.js";
export { nleRenderContributionKind } from "./render-contribution.js";
export type {
  NleAudioEffect, NleComponentPicture, NleComponentPreparation, NleComponentVisual,
  NlePictureEffect, NlePictureProcessEffect, NlePictureReconstructionContext, NlePictureTemporalEffect,
  NleProcessRenderContext, NleRenderContribution,
  NleRenderValue, NleTransitionRenderContext,
} from "./render-contribution.js";
import {
  type HtmlRenderSegmentArtifact,
  type HtmlRenderSegmentStore,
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
  snapshotNleProject,
  readNleProject,
  selectNleCompositionOutputs,
  type NleCompositionOutputs,
  type NleComponentItem,
  type NleComposition,
  type NleMediaReference,
  type NleProject,
  type NleTrack,
} from "../index.js";
import type { ResolvedMedia } from "@hypit/media";
import { resolveNleComponentDefinitions } from "../surface/index.js";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import { prepareNodeProjectFile, resolveNodeProjectFile } from "@hypit/project/node";

type ComponentInput = { readonly composition: NleComposition; readonly track: NleTrack; readonly item: NleComponentItem };

function compositionInputs(project: NleProject, entry: string, outputs: NleCompositionOutputs, selection?: NlePictureSelection) {
  const compositions = new Map(project.compositions.map(value => [value.id, value] as const));
  const visited = new Set<string>();
  const references: NleMediaReference[] = [];
  const components = new Map<string, ComponentInput>();
  const visit = (id: string, { picture, audio }: NleCompositionOutputs) => {
    const key = JSON.stringify([id, picture, audio]);
    if (visited.has(key)) return;
    visited.add(key);
    const composition = compositions.get(id)!;
    const { located, requiredPicture, requiredAudio } = selection?.(composition) ?? selectNleCompositionOutputs(project, composition, { picture, audio });
    for (const { item, track } of located.values()) {
      if (item.kind === "adjust") {
        references.push(...Object.values(item.media ?? {}));
        continue;
      }
      if (item.kind !== "present") continue;
      const needsPicture = requiredPicture.has(item.id);
      const needsAudio = requiredAudio.has(item.id);
      if (!needsPicture && !needsAudio) continue;
      if ("asset" in item) references.push(item.asset);
      else if (item.source === "component") {
        references.push(...Object.values(item.media ?? {}));
        if (needsPicture) components.set(item.id, { composition, track, item });
      } else visit(item.composition, { picture: needsPicture, audio: needsAudio });
      if (needsPicture) for (const process of item.picture?.processes ?? []) references.push(...Object.values(process.media ?? {}));
      if (needsAudio) for (const process of item.audio?.processes ?? []) references.push(...Object.values(process.media ?? {}));
    }
    if (audio) {
      for (const bus of composition.audioBuses ?? []) {
        if (!bus.enabled) continue;
        for (const process of bus.processes ?? []) if (process.enabled) references.push(...Object.values(process.media ?? {}));
      }
    }
  };
  visit(entry, outputs);
  return { references, components: [...components.values()] };
}

export type PreparedNleCompilation = {
  readonly duration: ExactTemporalValue;
  readonly transitionPictureRoom: NleTransitionPictureRoom;
  planSegments(options: Omit<PlanNleRenderSegmentsOptions, "composition"> & { readonly composition?: string }): NleRenderSegmentPlan;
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
};

function readCompilationProject(input: NleCompilationInput, files: ProjectFileReads): NleProject {
  input.signal?.throwIfAborted();
  return input.snapshot === undefined
    ? readNleProject(new TextDecoder().decode(files.read(input.document).bytes))
    : snapshotNleProject(input.snapshot);
}

async function prepareRenderResolver(input: NleCompilationInput, files: ProjectFileReads, project: NleProject,
  references: readonly NleMediaReference[], components: readonly ComponentInput[], validateProject = true) {
  const definitions = resolveNleComponentDefinitions(input.host.packages);
  if (validateProject) definitions.assertProject(project);
  else {
    const referenced = new Set(components.flatMap(({ item }) => item.parameterRefs ?? []));
    for (const record of project.parameterRecords ?? []) {
      if (referenced.has(record.id)) definitions.assertParameterRecord(record);
    }
  }
  const resolved = new Map<string, ResolvedMedia>();
  for (const reference of references) {
    input.signal?.throwIfAborted();
    if (!resolved.has(reference.path)) resolved.set(reference.path, await input.host.assets.resolveMedia(reference, files));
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
    const value = resolved.get(reference.path);
    if (value === undefined) throw new Error(`NLE delivery did not resolve Media ${reference.path}.`);
    return structuredClone(value);
  }, resolveFont, resolveLut, files, input.cache, resolvePackageResource);
  const intrinsic = components.flatMap(({ track, item }) => {
    const { value: { picture }, dependencies } = files.capture(() => resolveComponentPicture(project, track, item, resolver));
    return picture.region === "intrinsic" && !isHtmlCanvasVisual(picture.visual) && !isHtmlShaderVisual(picture.visual)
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
  readonly constant: boolean; readonly compilePicture: PreparedNleCompilation["compilePicture"] }> {
  const files = input.fileReads ?? new ProjectFileReads(input.host.files);
  const project = readCompilationProject(input, files);
  const composition = project.compositions.find(value => value.id === input.composition);
  const track = composition?.tracks.find(value => value.items.some(item => item.id === input.item));
  const item = track?.items.find(value => value.id === input.item);
  if (composition === undefined || track === undefined || item?.kind !== "present" || item.source !== "component"
    || item.picture === undefined) throw new Error(`NLE Composition ${input.composition} has no Picture Component ${input.item}.`);
  const resolver = await prepareRenderResolver(input, files, project, Object.values(item.media ?? {}), [{ composition, track, item }]);
  const program = lowerNleComponentPicture(project, composition, track, item, resolver);
  if (!files.isCurrent()) throw new Error("Project inputs changed during NLE preparation.");
  const occurrence = program.occurrences[item.id]!;
  const isStaticVisual = occurrence.content.kind === "visual"
    && !isHtmlCanvasVisual(occurrence.content.visual)
    && !isHtmlShaderVisual(occurrence.content.visual)
    && occurrence.content.visual.setup === undefined;
  return {
    region: program.pictureDomain!.region,
    constant: occurrence.picture?.kind === "constant" && isStaticVisual,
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
      const references = located.flatMap(({ item }) => {
        if (item.kind === "adjust") return Object.values(item.media ?? {});
        const base = "asset" in item ? [item.asset] : item.source === "component" ? Object.values(item.media ?? {}) : [];
        const procMedia = [...(item.picture?.processes ?? []), ...(item.audio?.processes ?? [])]
          .flatMap(process => Object.values(process.media ?? {}));
        return [...base, ...procMedia];
      });
      const resolver = await prepareRenderResolver(input, files, project, references, components, false);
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
  const { references, components } = compositionInputs(project, selected, outputs, selection);
  const resolver = await prepareRenderResolver(input, files, project, references, components);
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
      const audio = audioProgram(profile.audio);
      if (audio !== undefined) validateAudio?.(audio, range);
      const { width, height, background, frameRate, quality } = profile.picture;
      const visual = compilePicture(program, {
        frameRate, canvas: { width, height, background }, ...(range === undefined ? {} : { range }),
      });
      return {
        visual: { program: visual, picture: { alpha: "opaque", matte: background }, quality },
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
  readonly snapshot?: NleProject;
  readonly signal?: AbortSignal;
  readonly validateAudio?: NonNullable<HtmlVideoExecutor["validateAudio"]>;
  readonly measurePictures?: MeasureHtmlPictures | undefined;
}): Promise<HtmlVideoDeliveryPlan> {
  const compilation = await prepareNleCompilation(input);
  return compilation.compileVideo(input.profile, undefined, input.validateAudio);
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
  readonly profile: HtmlVideoDeliveryProfile;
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
  readonly #segmentStore: HtmlRenderSegmentStore | undefined;
  readonly #segmentScope: string | undefined;
  readonly #mediaTools: LocalMediaToolchainOptions | undefined;
  readonly #actions = new Map<string, Action>();
  #closed = false;

  constructor(
    host: ProjectHost,
    executor: HtmlVideoExecutor,
    segmentStore?: HtmlRenderSegmentStore,
    segmentScope?: string,
    mediaTools?: LocalMediaToolchainOptions,
  ) {
    this.#host = host;
    this.#executor = executor;
    this.#segmentStore = segmentStore;
    this.#segmentScope = segmentScope;
    this.#mediaTools = mediaTools;
  }

  observeCapabilities(): Promise<HtmlVideoCapabilities> {
    return this.#executor.observeCapabilities();
  }

  async start(request: NleDeliveryRequest): Promise<string> {
    if (this.#closed) throw new Error("NLE Delivery Service is closed.");
    const root = this.#host.boundary.root;
    const { path: document } = await resolveNodeProjectFile(root, request.document, "NLE delivery document");
    const { address: destination } = await prepareNodeProjectFile(root, request.destination, {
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
    try {
      this.#publish(action, { handle, state: "running", progress: { phase: "prepare" } });
      const execution = await this.#executor.prepare(request.renderer, action.abort.signal);
      const compilation = await prepareNleCompilation({
        host: this.#host, document: request.document, signal: action.abort.signal,
        measurePictures: execution.measurePictures?.bind(execution),
        ...(request.snapshot === undefined ? {} : { snapshot: request.snapshot }),
      });
      const plan = compilation.compileVideo(
        request.profile,
        undefined,
        this.#executor.validateAudio?.bind(this.#executor),
      );
      action.abort.signal.throwIfAborted();
      const smartResult = await this.#tryPartialSmartExport(action, request, compilation, plan, destination);
      const result = smartResult ?? await execution.execute(plan, {
        destination,
        signal: action.abort.signal,
        onProgress: progress => {
          if (!action.abort.signal.aborted && action.observation.state === "running") {
            this.#publish(action, { handle, state: "running", progress });
          }
        },
      });
      this.#publish(action, { handle, state: "complete", result });
    } catch (error) {
      this.#publish(action, action.abort.signal.aborted
        ? { handle, state: "cancelled" }
        : { handle, state: "failed",
          diagnostic: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Partial Smart Export: checks SegmentDiskStore per cut-aligned segment, reuses every hit
   * with zero re-encoding, renders only missing segments (persisting them back atomically),
   * stream-copy concatenates all segments, and muxes audio.
   */
  async #tryPartialSmartExport(
    action: Action,
    request: NleDeliveryRequest,
    compilation: PreparedNleCompilation,
    plan: HtmlVideoDeliveryPlan,
    destination: string,
  ): Promise<HtmlVideoExecutionResult | undefined> {
    if (this.#segmentStore === undefined || this.#segmentScope === undefined) return undefined;
    if (plan.range !== undefined) return undefined;
    const pic = request.profile.picture;
    const segmentPlan = compilation.planSegments({
      frameRate: pic.frameRate,
      canvas: { width: pic.width, height: pic.height, background: pic.background },
      quality: pic.quality,
    });
    if (segmentPlan.segments.length === 0) return undefined;

    const handle = action.observation.handle;
    const preChecked: { readonly seg: typeof segmentPlan.segments[number]; hit: HtmlRenderSegmentArtifact | undefined }[] =
      segmentPlan.segments.map(seg => ({ seg, hit: undefined }));

    // Bounded disk lookup (concurrency = 16) for cacheable (non-light) segments only.
    const lookupCandidates = preChecked.filter(entry => entry.seg.kind !== "light");
    const lookupConcurrency = Math.min(16, lookupCandidates.length);
    let lookupCursor = 0;
    await Promise.all(Array.from({ length: lookupConcurrency }, async () => {
      while (!action.abort.signal.aborted) {
        const entry = lookupCandidates[lookupCursor++];
        if (entry === undefined) break;
        const hit = await this.#segmentStore!.lookup(this.#segmentScope!, entry.seg.signature);
        if (
          hit !== undefined
          && hit.width === pic.width
          && hit.height === pic.height
          && hit.frameCount === entry.seg.frameCount
          && hit.frameRate.numerator === pic.frameRate.numerator
          && hit.frameRate.denominator === pic.frameRate.denominator
          && hit.quality === pic.quality
        ) {
          entry.hit = hit;
        }
      }
    }));
    action.abort.signal.throwIfAborted();

    const hitFrames = preChecked.reduce((sum, entry) => sum + (entry.hit === undefined ? 0 : entry.seg.frameCount), 0);
    // Industry-standard fast path: when zero cached segments hit (e.g. a 1-hour plain video or fresh project),
    // fall back to single-pass continuous delivery (1 encoder, 0 concat, 0 preview cache writes, Electron eligible).
    if (hitFrames === 0) return undefined;
    // If the caller explicitly requested Electron zero-copy delivery and segments still need rendering,
    // let Electron render the full timeline continuously.
    if (request.renderer === "electron" && hitFrames < segmentPlan.totalFrames) {
      return undefined;
    }

    const endExport = this.#segmentStore.beginExport?.();
    const workDir = await mkdtemp(join(tmpdir(), "hypit-smart-export-"));
    const artifacts: HtmlRenderSegmentArtifact[] = [];
    let completedFrames = 0;
    let runIndex = 0;

    try {
      for (let i = 0; i < preChecked.length; i += 1) {
        action.abort.signal.throwIfAborted();
        const entry = preChecked[i]!;
        if (entry.hit !== undefined) {
          artifacts.push(entry.hit);
          completedFrames += entry.seg.frameCount;
          this.#publish(action, {
            handle,
            state: "running",
            progress: { phase: "visual", attempt: "initial", completedFrames, totalFrames: segmentPlan.totalFrames },
          });
          continue;
        }

        // Missing `heavy` segment: render into the shared segment store so subsequent exports reuse it too.
        if (entry.seg.kind === "heavy") {
          const seg = entry.seg;
          const frames = Array.from({ length: seg.frameCount }, (_, idx) => seg.startFrame + idx);
          const rendered = await this.#segmentStore.renderImmediate({
            scope: this.#segmentScope,
            signature: seg.signature,
            kind: "video",
            width: pic.width,
            height: pic.height,
            frameCount: seg.frameCount,
            frameRate: pic.frameRate,
            quality: pic.quality,
            spanKey: seg.spanKey,
            compileProgram: async signal => {
              signal.throwIfAborted();
              return compilation.compilePicture({
                frameRate: pic.frameRate,
                frames,
                canvas: { width: pic.width, height: pic.height, background: pic.background },
              });
            },
          }, action.abort.signal);
          artifacts.push(rendered);
          completedFrames += seg.frameCount;
          this.#publish(action, {
            handle,
            state: "running",
            progress: { phase: "visual", attempt: "initial", completedFrames, totalFrames: segmentPlan.totalFrames },
          });
          continue;
        }

        // Missing `light` / `still` span(s): coalesce adjacent non-heavy misses into ONE contiguous run and render
        // straight to an ephemeral file in `workDir` — never fragmenting long plain videos or polluting the 4GB cache.
        const runStart = entry.seg.startFrame;
        let runEnd = entry.seg.endFrameExclusive;
        let runAllStill = entry.seg.kind === "still";
        while (i + 1 < preChecked.length && preChecked[i + 1]!.hit === undefined && preChecked[i + 1]!.seg.kind !== "heavy") {
          i += 1;
          runEnd = preChecked[i]!.seg.endFrameExclusive;
          if (preChecked[i]!.seg.kind !== "still") runAllStill = false;
        }
        const runFrameCount = runEnd - runStart;
        const baseCompleted = completedFrames;
        const runPath = join(workDir, `run-${runIndex++}.mp4`);
        const runJob = {
          scope: this.#segmentScope,
          signature: `ephemeral-${runStart}-${runEnd}`,
          kind: (runAllStill ? "still" : "video") as "still" | "video",
          width: pic.width,
          height: pic.height,
          frameCount: runFrameCount,
          frameRate: pic.frameRate,
          quality: pic.quality,
          compileProgram: async (signal: AbortSignal) => {
            signal.throwIfAborted();
            const frames = Array.from({ length: runFrameCount }, (_, idx) => runStart + idx);
            return compilation.compilePicture({
              frameRate: pic.frameRate,
              frames,
              canvas: { width: pic.width, height: pic.height, background: pic.background },
            });
          },
        };
        let lastProgressAt = 0;
        const rendered = this.#segmentStore.renderToFile !== undefined
          ? await this.#segmentStore.renderToFile(runJob, runPath, {
            signal: action.abort.signal,
            onProgress: (doneInRun) => {
              const now = performance.now();
              if (doneInRun < runFrameCount && now - lastProgressAt < 200) return;
              lastProgressAt = now;
              this.#publish(action, {
                handle,
                state: "running",
                progress: {
                  phase: "visual",
                  attempt: "initial",
                  completedFrames: baseCompleted + doneInRun,
                  totalFrames: segmentPlan.totalFrames,
                },
              });
            },
          })
          : await this.#segmentStore.renderImmediate(runJob, action.abort.signal);
        artifacts.push(rendered);
        completedFrames = baseCompleted + runFrameCount;
        this.#publish(action, {
          handle,
          state: "running",
          progress: { phase: "visual", attempt: "initial", completedFrames, totalFrames: segmentPlan.totalFrames },
        });
      }

      action.abort.signal.throwIfAborted();
      const visualPath = plan.audio === undefined ? destination : join(workDir, "visual.mp4");
      const visualResource = await concatLocalVideoSegments({
        segments: artifacts.map(a => a.resource.address),
        destination: visualPath,
        ...(this.#mediaTools?.ffmpegPath === undefined ? {} : { ffmpegPath: this.#mediaTools.ffmpegPath }),
        signal: action.abort.signal,
      });
      let finalResource = visualResource;
      if (plan.audio !== undefined) {
        this.#publish(action, { handle, state: "running", progress: { phase: "audio" } });
        const audio = await renderAudioProgramLocally({
          program: plan.audio,
          destination: join(workDir, "audio.wav"),
          ...(this.#mediaTools?.ffmpegPath === undefined ? {} : { ffmpegPath: this.#mediaTools.ffmpegPath }),
          signal: action.abort.signal,
        });
        this.#publish(action, { handle, state: "running", progress: { phase: "mux" } });
        finalResource = await muxLocalVideo({
          visual: { resource: visualResource, width: pic.width, height: pic.height, frameCount: segmentPlan.totalFrames, frameRate: pic.frameRate },
          audio,
          destination,
          ...(this.#mediaTools?.ffmpegPath === undefined ? {} : { ffmpegPath: this.#mediaTools.ffmpegPath }),
          signal: action.abort.signal,
        });
      }
      const reportedArtifact = artifacts.find(a => a.encoder !== undefined);
      return {
        resource: finalResource,
        execution: {
          renderer: request.renderer ?? "chromium",
          capture: "raw-rgba",
          encoder: reportedArtifact?.encoder ?? "libx264",
          hardwareEncoder: reportedArtifact?.hardwareEncoder ?? false,
        },
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      endExport?.();
    }
  }
}

export function openNleDeliveryService(input: {
  readonly host: ProjectHost;
  readonly executor: HtmlVideoExecutor;
  readonly segmentStore?: HtmlRenderSegmentStore;
  readonly segmentScope?: string;
  readonly mediaTools?: LocalMediaToolchainOptions;
}): NleDeliveryService {
  return new ProjectNleDeliveryService(input.host, input.executor, input.segmentStore, input.segmentScope, input.mediaTools);
}
