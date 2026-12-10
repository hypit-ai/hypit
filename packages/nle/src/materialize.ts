import { assertImplementationBinding, type PackageSymbol } from "./implementation.js";
import { mediaPictureExtent, sealMediaInterpretation } from "@hypit/media";
import {
  compareExactTemporalValues,
  exactTemporalZero,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  assertNleProject,
  assertNlePictureCrop,
  findNleComposition,
  isNleAudioPresent,
  isNlePicturePresent,
  nleCompositionDuration,
} from "./project.js";
import { centeredNlePictureLayout } from "./picture.js";
import { acceptsNleMediaTrackRole } from "./types.js";
import { nleLinearTimeMapping } from "./source-time.js";
import { nleDirectTransitionCuts } from "./transition-cut.js";
import type { NleTransaction } from "./transaction.js";
import type {
  NleAdjustItem,
  NleAssetReference,
  NleAudioAppearance,
  NleComposition,
  NleMediaInterpretation,
  NleMediaReference,
  NleMediaPictureAppearance,
  NlePictureCrop,
  NlePictureLayout,
  NleProcessControlTime,
  NleProject,
  NleTimeMapping,
  NleTrack,
} from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function track(project: NleProject, id: string): { readonly composition: NleComposition; readonly track: NleTrack } {
  for (const composition of project.compositions) {
    const value = composition.tracks.find((candidate) => candidate.id === id);
    if (value !== undefined) return { composition, track: value };
  }
  throw new Error(`Unknown NLE Track: ${id}.`);
}

function fullCanvas(composition: NleComposition): NlePictureLayout {
  return {
    x: 0,
    y: 0,
    width: composition.canvas.width,
    height: composition.canvas.height,
    fit: "contain",
  };
}

/** Plan adoption of one accepted Media Asset as a single-medium Present Item on a Picture or Audio Track. */
export function createMediaAssetMaterialization(project: NleProject, input: {
  readonly itemId: string;
  readonly asset: NleMediaReference;
  readonly interpretation: NleMediaInterpretation;
  readonly track: string;
  readonly at: ExactTemporalValue;
  readonly duration?: ExactTemporalValue;
  readonly audio?: NleAudioAppearance;
  readonly picture?: Partial<NleMediaPictureAppearance> & { readonly layout?: NlePictureLayout };
}): NleTransaction {
  assertNleProject(project);
  const interpretation = sealMediaInterpretation(input.interpretation);
  const location = track(project, input.track);
  const destination = location.track;
  const duration = input.duration ?? interpretation.domain?.duration;
  assert(duration !== undefined,
    `Constant NLE Media Asset ${input.asset.path} requires an explicit occurrence duration.`);
  assert(destination.role === "picture" || destination.role === "audio",
    `NLE Media Asset ${input.asset.path} requires a picture or audio role Track.`);
  const base = {
    id: input.itemId,
    kind: "present" as const,
    source: "media" as const,
    asset: structuredClone(input.asset),
    start: structuredClone(input.at),
    duration: structuredClone(duration),
    sourceTime: interpretation.domain === undefined
      ? nleLinearTimeMapping(duration, exactTemporalZero(), { numerator: 0, denominator: 1 })
      : nleLinearTimeMapping(duration),
    enabled: true,
  };
  if (destination.kind === "picture") {
    assert(interpretation.picture !== undefined,
      `NLE Media Asset ${input.asset.path} has no Picture signal for Picture Track ${destination.id}.`);
    assert(input.audio === undefined,
      `NLE Media Asset ${input.asset.path} on Picture Track ${destination.id} cannot include Audio.`);
    const crop = input.picture?.crop;
    if (crop !== undefined) assertNlePictureCrop(crop);
    const { widthPx, heightPx } = mediaPictureExtent(interpretation.picture);
    const picture: NleMediaPictureAppearance = {
      ...input.picture,
      layout: input.picture?.layout
        ?? centeredNlePictureLayout(location.composition.canvas, { width: widthPx, height: heightPx }, crop),
    };
    return { commands: [{ kind: "item.add", track: destination.id, item: { ...base, picture: structuredClone(picture) } }] };
  }
  assert(interpretation.audio !== undefined,
    `NLE Media Asset ${input.asset.path} has no Audio signal for Audio Track ${destination.id}.`);
  assert(input.picture === undefined,
    `NLE Media Asset ${input.asset.path} on Audio Track ${destination.id} cannot include Picture.`);
  return { commands: [{
    kind: "item.add",
    track: destination.id,
    item: { ...base, audio: structuredClone(input.audio ?? {}) },
  }] };
}

/** Plan one package Component occurrence without evaluating the Component Source. */
export function createComponentMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly name?: string;
  readonly track: string;
  readonly component: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parameterRefs?: readonly string[];
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  readonly at: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly sourceTime?: NleTimeMapping;
  readonly layout?: NlePictureLayout;
  readonly crop?: NlePictureCrop;
}): NleTransaction {
  assertNleProject(project);
  const location = track(project, input.track);
  const destination = location.track;
  assert(destination.kind === "picture",
    `NLE Component ${input.id} requires a Picture Track.`);
  if (input.crop !== undefined) assertNlePictureCrop(input.crop);
  return { commands: [{
    kind: "item.add",
    track: destination.id,
    item: {
      id: input.id,
      ...(input.name === undefined ? {} : { name: input.name }),
      kind: "present",
      source: "component",
      component: structuredClone(input.component),
      parameters: structuredClone(input.parameters),
      ...(input.parameterRefs === undefined || input.parameterRefs.length === 0 ? {} : { parameterRefs: [...input.parameterRefs] }),
      ...(input.assets === undefined ? {} : { assets: structuredClone(input.assets) }),
      start: structuredClone(input.at),
      duration: structuredClone(input.duration),
      sourceTime: structuredClone(input.sourceTime ?? nleLinearTimeMapping(input.duration)),
      enabled: true,
      picture: {
        layout: structuredClone(input.layout ?? fullCanvas(location.composition)),
        ...(input.crop === undefined ? {} : { crop: structuredClone(input.crop) }),
      },
    },
  }] };
}

/** Plan one independently timed Adjust operator over the Picture below. */
export function createAdjustMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly name?: string;
  readonly track: string;
  readonly at: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly operator: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  readonly controlTime?: NleProcessControlTime;
}): NleTransaction {
  assertNleProject(project);
  track(project, input.track);
  const item: NleAdjustItem = {
    id: input.id,
    kind: "adjust",
    ...(input.name === undefined ? {} : { name: input.name }),
    start: structuredClone(input.at),
    duration: structuredClone(input.duration),
    enabled: true,
    operator: structuredClone(input.operator),
    parameters: structuredClone(input.parameters),
    ...(input.assets === undefined ? {} : { assets: structuredClone(input.assets) }),
    controlTime: structuredClone(input.controlTime ?? nleLinearTimeMapping(input.duration)),
  };
  return { commands: [{ kind: "item.add", track: input.track, item }] };
}

/** Place one package Transition at an adjacent cut on a Picture or Audio Track. */
export function createTransitionMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly composition: string;
  readonly outgoing: string;
  readonly incoming: string;
  readonly operator: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  readonly duration: ExactTemporalValue;
}): NleTransaction {
  assertNleProject(project);
  const composition = findNleComposition(project, input.composition);
  const located = composition.tracks.flatMap((candidate) => candidate.items.map((item) => ({ track: candidate, item })));
  const outgoing = located.find((candidate) => candidate.item.id === input.outgoing);
  const incoming = located.find((candidate) => candidate.item.id === input.incoming);
  assert(outgoing !== undefined, `NLE Transition outgoing Item ${input.outgoing} is not in ${composition.id}.`);
  assert(incoming !== undefined, `NLE Transition incoming Item ${input.incoming} is not in ${composition.id}.`);
  assert(input.outgoing !== input.incoming, "NLE Transition requires two different Items.");
  assert(outgoing.track.id === incoming.track.id, "NLE Transition Items must belong to one Track.");
  if (outgoing.track.kind === "picture") {
    assert(isNlePicturePresent(outgoing.item) && isNlePicturePresent(incoming.item),
      "NLE Transition requires Present Items with Picture output.");
  } else {
    assert(isNleAudioPresent(outgoing.item) && isNleAudioPresent(incoming.item),
      "NLE Audio Transition requires Present Items with Audio output.");
  }
  assert(outgoing.item.enabled && incoming.item.enabled, "NLE Transition cannot use a disabled Item.");
  assert(nleDirectTransitionCuts(composition, outgoing.track).some(cut =>
    cut.outgoing === input.outgoing && cut.incoming === input.incoming),
  `NLE Transition materialization requires a unique direct ${outgoing.track.kind} cut.`);
  assertImplementationBinding({ implementation: input.operator, parameters: input.parameters },
    `NLE Transition ${input.id}`);
  return { commands: [{
    kind: "transition.add",
    composition: composition.id,
    transition: {
      id: input.id,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.enabled === false ? { enabled: false } : {}),
      outgoing: input.outgoing,
      incoming: input.incoming,
      duration: structuredClone(input.duration),
      operator: structuredClone(input.operator),
      parameters: structuredClone(input.parameters),
      ...(input.assets === undefined ? {} : { assets: structuredClone(input.assets) }),
    },
  }] };
}

/** Plan a single-medium occurrence of a Project Composition on a Picture or Audio Track. */
export function createCompositionMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly track: string;
  readonly composition: string | NleComposition;
  readonly at: ExactTemporalValue;
  readonly layout?: NlePictureLayout;
  readonly crop?: NlePictureCrop;
  readonly audio?: NleAudioAppearance;
}): NleTransaction {
  assertNleProject(project);
  const source = typeof input.composition === "string" ? findNleComposition(project, input.composition) : input.composition;
  const location = track(project, input.track);
  const duration = nleCompositionDuration(project, source);
  assert(compareExactTemporalValues(duration, exactTemporalZero()) > 0,
    `NLE Composition ${source.id} has no enabled duration to materialize.`);
  assert(acceptsNleMediaTrackRole(location.track.role) || location.track.role === "audio",
    `NLE Composition ${source.id} requires a picture or audio Track.`);
  assert(source.tracks.some(candidate => candidate.enabled && candidate.items.some(item => item.kind === "present" && item.enabled)),
    `NLE Composition ${source.id} requires an enabled Present to materialize.`);
  const base = {
    id: input.id,
    kind: "present" as const,
    source: "composition" as const,
    composition: source.id,
    start: structuredClone(input.at),
    duration: structuredClone(duration),
    sourceTime: nleLinearTimeMapping(duration),
    enabled: true,
  };
  if (location.track.kind === "picture") {
    assert(input.audio === undefined, `NLE Composition ${source.id} on Picture Track ${location.track.id} cannot include Audio.`);
    if (input.crop !== undefined) assertNlePictureCrop(input.crop);
    return { commands: [{
      kind: "item.add",
      track: location.track.id,
      item: {
        ...base,
        picture: {
          layout: structuredClone(input.layout ?? centeredNlePictureLayout(location.composition.canvas, source.canvas, input.crop)),
          ...(input.crop === undefined ? {} : { crop: structuredClone(input.crop) }),
        },
      },
    }] };
  }
  assert(input.layout === undefined && input.crop === undefined,
    `NLE Composition ${source.id} on Audio Track ${location.track.id} cannot include Picture layout or crop.`);
  return { commands: [{
    kind: "item.add",
    track: location.track.id,
    item: {
      ...base,
      audio: structuredClone(input.audio ?? {}),
    },
  }] };
}
