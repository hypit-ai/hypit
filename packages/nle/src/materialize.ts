import type { NleGrade } from "./grade.js";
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
  NleAudioAppearance,
  NleComponentItem,
  NleComposition,
  NleMediaInterpretation,
  NleMediaReference,
  NleMediaPictureAppearance,
  NlePictureCrop,
  NlePictureLayout,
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

/** Plan adoption of one accepted Media Asset as an ordinary Present Item. */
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
  const role = interpretation.picture === undefined ? "audio" : "picture";
  assert(destination.role === role,
    `NLE Media Asset ${input.asset.path} requires a ${role} role Track.`);
  assert(input.audio === undefined || interpretation.audio !== undefined,
    `NLE Media Asset ${input.asset.path} cannot include missing Audio.`);

  const crop = input.picture?.crop;
  if (crop !== undefined) assertNlePictureCrop(crop);
  let picture: NleMediaPictureAppearance | undefined;
  if (destination.kind === "picture") {
    const { widthPx, heightPx } = mediaPictureExtent(interpretation.picture!);
    picture = { ...input.picture, layout: input.picture?.layout
      ?? centeredNlePictureLayout(location.composition.canvas, { width: widthPx, height: heightPx }, crop) };
  }
  return { commands: [{
    kind: "item.add",
    track: destination.id,
    item: {
      id: input.itemId,
      kind: "present",
      source: "media",
      asset: structuredClone(input.asset),
      start: structuredClone(input.at),
      duration: structuredClone(duration),
      sourceTime: interpretation.domain === undefined
        ? nleLinearTimeMapping(duration, exactTemporalZero(), { numerator: 0, denominator: 1 })
        : nleLinearTimeMapping(duration),
      enabled: true,
      ...(interpretation.audio === undefined ? {} : { audio: structuredClone(input.audio ?? {}) }),
      ...(picture === undefined ? {} : { picture: structuredClone(picture) }),
    },
  }] };
}

/** Plan one package Component occurrence without evaluating the Component Source. */
export function createComponentMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly name?: string;
  readonly track: string;
  readonly component: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly media?: Readonly<Record<string, NleMediaReference>>;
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
      ...(input.media === undefined ? {} : { media: structuredClone(input.media) }),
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

/** Plan one independently timed Adjust: a first-class grade or one package Operator over the Picture below. */
export function createAdjustMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly name?: string;
  readonly track: string;
  readonly at: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
} & ({ readonly grade: NleGrade } | {
  readonly operator: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly controlTime?: NleTimeMapping;
})): NleTransaction {
  assertNleProject(project);
  track(project, input.track);
  const base = {
    id: input.id,
    kind: "adjust" as const,
    ...(input.name === undefined ? {} : { name: input.name }),
    start: structuredClone(input.at),
    duration: structuredClone(input.duration),
    enabled: true,
  };
  const item: NleAdjustItem = "grade" in input ? { ...base, grade: structuredClone(input.grade) } : {
    ...base,
    operator: structuredClone(input.operator),
    parameters: structuredClone(input.parameters),
    controlTime: structuredClone(input.controlTime ?? nleLinearTimeMapping(input.duration)),
  };
  return { commands: [{ kind: "item.add", track: input.track, item }] };
}

/** Place one package Transition at an adjacent Picture cut. */
export function createTransitionMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly name?: string;
  readonly composition: string;
  readonly outgoing: string;
  readonly incoming: string;
  readonly operator: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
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
  assert(outgoing.track.id === incoming.track.id && outgoing.track.kind === "picture",
    "NLE Transition Items must belong to one Picture Track.");
  assert(isNlePicturePresent(outgoing.item) && isNlePicturePresent(incoming.item),
    "NLE Transition requires Present Items with Picture output.");
  assert(outgoing.item.enabled && incoming.item.enabled, "NLE Transition cannot use a disabled Item.");
  assert(nleDirectTransitionCuts(composition, outgoing.track).some(cut =>
    cut.outgoing === input.outgoing && cut.incoming === input.incoming),
  "NLE Transition materialization requires a unique direct Picture cut.");
  assertImplementationBinding({ implementation: input.operator, parameters: input.parameters },
    `NLE Transition ${input.id}`);
  return { commands: [{
    kind: "transition.add",
    composition: composition.id,
    transition: {
      id: input.id,
      ...(input.name === undefined ? {} : { name: input.name }),
      outgoing: input.outgoing,
      incoming: input.incoming,
      duration: structuredClone(input.duration),
      operator: structuredClone(input.operator),
      parameters: structuredClone(input.parameters),
    },
  }] };
}

/** Plan an occurrence of a Project Composition or a definition being added in the same transaction. */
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
  assert(acceptsNleMediaTrackRole(location.track.role),
    `NLE Composition ${source.id} requires a picture or sticker Track.`);
  assert(source.tracks.some(candidate => candidate.items.some(item => item.kind === "present" && item.enabled)),
    `NLE Composition ${source.id} requires an enabled Present to materialize.`);
  if (input.crop !== undefined) assertNlePictureCrop(input.crop);
  return { commands: [{
    kind: "item.add",
    track: location.track.id,
    item: {
      id: input.id,
      kind: "present",
      source: "composition",
      composition: source.id,
      start: structuredClone(input.at),
      duration: structuredClone(duration),
      sourceTime: nleLinearTimeMapping(duration),
      enabled: true,
      picture: {
        layout: structuredClone(input.layout ?? centeredNlePictureLayout(location.composition.canvas, source.canvas, input.crop)),
        ...(input.crop === undefined ? {} : { crop: structuredClone(input.crop) }),
      },
      audio: structuredClone(input.audio ?? {}),
    },
  }] };
}
