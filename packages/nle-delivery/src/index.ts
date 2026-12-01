import { randomUUID } from "node:crypto";
import type { AudioProgram } from "@hypit/audio-program";
import { compileHtmlPictureProgram, type HtmlCanvas, type HtmlFrameRate, type HtmlFrameRequest, type HtmlPictureElement } from "@hypit/html-program";
export type { HtmlComponentSample as NleComponentSample } from "@hypit/html-program";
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
  NleAudioEffect, NleComponentPicture, NleComponentRenderContext,
  NlePictureEffect, NlePictureProcessEffect, NlePictureReconstructionContext, NleProcessRenderContext, NleRenderContribution,
  NleRenderContext, NleTransitionRenderContext,
} from "./render-contribution.js";
import {
  type HtmlVideoCapabilities,
  type HtmlVideoDeliveryPlan,
  type HtmlVideoDeliveryProfile,
  type HtmlVideoExecutionProgress,
  type HtmlVideoExecutionResult,
  type HtmlVideoExecutor,
  type HtmlVideoRenderer,
  type MeasureHtmlPictures,
} from "@hypit/html-video";
import {
  createNleLayoutSourceReader,
  observeNleItemLayoutAt,
  readNleProject,
  selectNleCompositionOutputs,
  type NleCompositionOutputs,
  type NleComponentItem,
  type NleComposition,
  type NleMediaReference,
  type NleProject,
  type NleTrack,
} from "@hypit/nle";
import type { ResolvedMedia } from "@hypit/media";
import { resolveNleComponentDefinitions } from "@hypit/nle/surface";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import { prepareNodeProjectFile, resolveNodeProjectFile } from "@hypit/project/node";

type ComponentInput = { readonly composition: NleComposition; readonly track: NleTrack; readonly item: NleComponentItem };

function compositionInputs(project: NleProject, entry: string, outputs: NleCompositionOutputs) {
  const compositions = new Map(project.compositions.map(value => [value.id, value] as const));
  const visited = new Set<string>();
  const references: NleMediaReference[] = [];
  const components = new Map<string, ComponentInput>();
  const visit = (id: string, { picture, audio }: NleCompositionOutputs) => {
    const key = JSON.stringify([id, picture, audio]);
    if (visited.has(key)) return;
    visited.add(key);
    const composition = compositions.get(id)!;
    const { located, requiredPicture, requiredAudio } = selectNleCompositionOutputs(project, composition, { picture, audio });
    for (const { item, track } of located.values()) {
      if (item.kind !== "present") continue;
      const needsPicture = requiredPicture.has(item.id);
      const needsAudio = requiredAudio.has(item.id);
      if (!needsPicture && !needsAudio) continue;
      if ("asset" in item) references.push(item.asset);
      else if (item.source === "component") {
        references.push(...Object.values(item.media ?? {}));
        if (needsPicture) components.set(item.id, { composition, track, item });
      } else visit(item.composition, { picture: needsPicture, audio: needsAudio });
    }
  };
  visit(entry, outputs);
  return { references, components: [...components.values()] };
}

export type PreparedNleCompilation = {
  readonly duration: ExactTemporalValue;
  readonly transitionPictureRoom: NleTransitionPictureRoom;
  layoutAt(item: string, at: ExactTemporalValue): ReturnType<typeof observeNleItemLayoutAt>;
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
  readonly fileReads?: ProjectFileReads;
  readonly signal?: AbortSignal;
  readonly measurePictures?: MeasureHtmlPictures | undefined;
};

function readCompilationProject(input: NleCompilationInput, files: ProjectFileReads): NleProject {
  input.signal?.throwIfAborted();
  return input.snapshot === undefined
    ? readNleProject(new TextDecoder().decode(files.read(input.document).bytes))
    : structuredClone(input.snapshot);
}

async function prepareRenderResolver(input: NleCompilationInput, files: ProjectFileReads, project: NleProject,
  references: readonly NleMediaReference[], components: readonly ComponentInput[]) {
  const definitions = resolveNleComponentDefinitions(input.host.packages);
  definitions.assertProject(project);
  const resolved = new Map<string, ResolvedMedia>();
  for (const reference of references) {
    input.signal?.throwIfAborted();
    if (!resolved.has(reference.path)) resolved.set(reference.path, await input.host.media.resolveMedia(reference, files));
  }
  const contributions = input.host.packages.contributions(nleRenderContributionKind).map(entry => {
    if (entry.value === null || typeof entry.value !== "object" || Array.isArray(entry.value)) {
      throw new Error(`Project package ${entry.package} has an invalid NLE render contribution.`);
    }
    return { package: entry.package, value: entry.value as NleRenderContribution };
  });
  input.signal?.throwIfAborted();
  const resolver = createNleRenderResolver(contributions, definitions, reference => {
    const value = resolved.get(reference.path);
    if (value === undefined) throw new Error(`NLE delivery did not resolve Media ${reference.path}.`);
    return structuredClone(value);
  }, createProjectFontResolver(input.host.boundary.root, files), createProjectLutResolver(files), createNleLayoutSourceReader(files));
  const intrinsic = components.flatMap(({ composition, track, item }) => {
    const { picture } = resolveComponentPicture(project, composition, track, item, resolver);
    return picture.region === "intrinsic" ? [{ id: item.id, visual: picture.visual }] : [];
  });
  if (intrinsic.length === 0) return resolver;
  if (input.measurePictures === undefined) throw new Error(`NLE Item ${intrinsic[0]!.id} requires an HTML picture layout executor.`);
  const spans = [{ startFrame: 0, endFrameExclusive: 1 }];
  const children: HtmlPictureElement[] = intrinsic.map(({ visual }, index) => {
    const { setup: _setup, ...program } = visual;
    return { id: `measure-${index}`, kind: "program", spans, slots: [], program, style: [
      { name: "display", value: "flow-root" }, { name: "width", value: "max-content" },
      { name: "height", value: "max-content" }, { name: "min-width", value: "1px" }, { name: "min-height", value: "1px" },
    ] };
  });
  const program = compileHtmlPictureProgram({ id: "component-measurement", frameCount: 1, frameRate: { numerator: 1, denominator: 1 },
    canvas: { width: 256, height: 256, background: "transparent" },
    root: { id: "measure-root", kind: "box", spans, style: [], children } });
  const extents = await input.measurePictures(program, children.map(child => child.id), input.signal);
  if (extents.length !== intrinsic.length || !extents.every(({ width, height }) =>
    Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) {
    throw new Error("NLE picture measurement returned invalid dimensions.");
  }
  intrinsic.forEach(({ id }, index) => resolver.closeComponentRegion(id, extents[index]!));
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
  return {
    region: program.pictureDomain!.region,
    constant: occurrence.picture?.kind === "constant" && occurrence.content.kind === "visual"
      && occurrence.content.visual.setup === undefined,
    compilePicture: output => compilePicture(program, output),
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
  const { references, components } = compositionInputs(project, selected, outputs);
  const resolver = await prepareRenderResolver(input, files, project, references, components);
  const program = lowerNleProject(project, resolver, composition, outputs);
  if (!files.isCurrent()) throw new Error("Project inputs changed during NLE preparation.");
  return { program, layoutAt: (item: string, at: ExactTemporalValue) =>
    observeNleItemLayoutAt(composition, item, at, resolver.resolveLayout) };
}

/** Compile a Composition's mix independently of its Picture programme. */
export async function prepareNleCompositionAudio(input: Omit<NleCompilationInput, "pictureOnly"> & {
  readonly profile: NonNullable<HtmlVideoDeliveryProfile["audio"]>;
}): Promise<AudioProgram | undefined> {
  const { program } = await prepareCompositionGraph(input, { picture: false, audio: true });
  return program.audio === undefined ? undefined : compileAudio({ program, ...input.profile });
}

export async function prepareNleCompilation(input: NleCompilationInput): Promise<PreparedNleCompilation> {
  const { program, layoutAt } = await prepareCompositionGraph(input, { picture: true, audio: input.pictureOnly !== true });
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
    layoutAt,
    compilePicture(output) {
      return compilePicture(program, output);
    },
    compileFrame(output) {
      return {
        program: compilePicture(program, output),
        frames: [0],
        picture: { alpha: "opaque", matte: output.canvas.background },
      };
    },
    compileAudio: audioProgram,
    compileVideo(profile, range, validateAudio) {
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
  readonly #actions = new Map<string, Action>();
  #closed = false;

  constructor(host: ProjectHost, executor: HtmlVideoExecutor) {
    this.#host = host;
    this.#executor = executor;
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
      const plan = await prepareNleDelivery({
        host: this.#host, document: request.document, profile: request.profile, signal: action.abort.signal,
        measurePictures: execution.measurePictures?.bind(execution),
        ...(request.snapshot === undefined ? {} : { snapshot: request.snapshot }),
        ...(this.#executor.validateAudio === undefined ? {} : { validateAudio: this.#executor.validateAudio.bind(this.#executor) }),
      });
      action.abort.signal.throwIfAborted();
      const result = await execution.execute(plan, {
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
}

export function openNleDeliveryService(input: {
  readonly host: ProjectHost;
  readonly executor: HtmlVideoExecutor;
}): NleDeliveryService {
  return new ProjectNleDeliveryService(input.host, input.executor);
}
