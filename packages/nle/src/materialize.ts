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
import { nleDirectAudioCrossfadeCuts, nleDirectPictureTransitionCuts } from "./transition-cut.js";
import type { NleTransaction } from "./transaction.js";
import type {
  NleAdjustItem,
  NleAssetReference,
  NleAudioCrossfadeCurve,
  NleAudioItemAppearance,
  NleAudioTrack,
  NleComposition,
  NleEffectMask,
  NleMediaInterpretation,
  NleMediaReference,
  NlePictureAppearance,
  NlePictureCrop,
  NlePictureLayout,
  NlePictureReconstruction,
  NlePictureTrack,
  NleProcessControlTime,
  NleProject,
  NleTimeMapping,
} from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type TrackLocation =
  | { readonly medium: "picture"; readonly composition: NleComposition; readonly track: NlePictureTrack }
  | { readonly medium: "audio"; readonly composition: NleComposition; readonly track: NleAudioTrack };

function locateTrack(project: NleProject, id: string): TrackLocation {
  for (const composition of project.compositions) {
    const pictureTrack = composition.picture.tracks.find(candidate => candidate.id === id);
    if (pictureTrack !== undefined) return { medium: "picture", composition, track: pictureTrack };
    const audioTrack = composition.audio.tracks.find(candidate => candidate.id === id);
    if (audioTrack !== undefined) return { medium: "audio", composition, track: audioTrack };
  }
  throw new Error(`Unknown NLE Track: ${id}.`);
}

function fullCanvas(composition: NleComposition): NlePictureLayout {
  return {
    x: 0,
    y: 0,
    width: composition.picture.canvas.width,
    height: composition.picture.canvas.height,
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
  readonly audio?: NleAudioItemAppearance;
  readonly reconstruction?: NlePictureReconstruction;
  readonly picture?: Partial<NlePictureAppearance> & { readonly layout?: NlePictureLayout };
}): NleTransaction {
  assertNleProject(project);
  const interpretation = sealMediaInterpretation(input.interpretation);
  const location = locateTrack(project, input.track);
  const duration = input.duration ?? interpretation.domain?.duration;
  assert(duration !== undefined,
    `Constant NLE Media Asset ${input.asset.path} requires an explicit occurrence duration.`);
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
  if (location.medium === "picture") {
    assert(acceptsNleMediaTrackRole(location.track.role),
      `NLE Media Asset ${input.asset.path} requires a picture role Track.`);
    assert(interpretation.picture !== undefined,
      `NLE Media Asset ${input.asset.path} has no Picture signal for Picture Track ${location.track.id}.`);
    assert(input.audio === undefined,
      `NLE Media Asset ${input.asset.path} on Picture Track ${location.track.id} cannot include Audio.`);
    const crop = input.picture?.crop;
    if (crop !== undefined) assertNlePictureCrop(crop);
    const { widthPx, heightPx } = mediaPictureExtent(interpretation.picture);
    const picture: NlePictureAppearance = {
      ...input.picture,
      layout: input.picture?.layout
        ?? centeredNlePictureLayout(location.composition.picture.canvas, { width: widthPx, height: heightPx }, crop),
    };
    return {
      commands: [{
        kind: "picture-item.add",
        track: location.track.id,
        item: {
          ...base,
          ...(input.reconstruction === undefined ? {} : { reconstruction: structuredClone(input.reconstruction) }),
          picture: structuredClone(picture),
        },
      }],
    };
  }
  assert(interpretation.audio !== undefined,
    `NLE Media Asset ${input.asset.path} has no Audio signal for Audio Track ${location.track.id}.`);
  assert(input.picture === undefined && input.reconstruction === undefined,
    `NLE Media Asset ${input.asset.path} on Audio Track ${location.track.id} cannot include Picture.`);
  return {
    commands: [{
      kind: "audio-item.add",
      track: location.track.id,
      item: { ...base, ...(input.audio === undefined ? {} : structuredClone(input.audio)) },
    }],
  };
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
  const location = locateTrack(project, input.track);
  assert(location.medium === "picture", `NLE Component ${input.id} requires a Picture Track.`);
  if (input.crop !== undefined) assertNlePictureCrop(input.crop);
  return {
    commands: [{
      kind: "picture-item.add",
      track: location.track.id,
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
    }],
  };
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
  readonly mask?: NleEffectMask;
  readonly controlTime?: NleProcessControlTime;
}): NleTransaction {
  assertNleProject(project);
  const location = locateTrack(project, input.track);
  assert(location.medium === "picture", `NLE Adjust ${input.id} requires a Picture Track.`);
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
    ...(input.mask === undefined ? {} : { mask: structuredClone(input.mask) }),
    controlTime: structuredClone(input.controlTime ?? nleLinearTimeMapping(input.duration)),
  };
  return { commands: [{ kind: "picture-item.add", track: input.track, item }] };
}

/** Place one open-operator Picture Transition at an adjacent cut on a Picture Track. */
export function createPictureTransitionMaterialization(project: NleProject, input: {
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
  const located = composition.picture.tracks.flatMap(candidate => candidate.items.map(item => ({ track: candidate, item })));
  const outgoing = located.find(candidate => candidate.item.id === input.outgoing);
  const incoming = located.find(candidate => candidate.item.id === input.incoming);
  assert(outgoing !== undefined, `NLE Transition outgoing Item ${input.outgoing} is not in ${composition.id}.`);
  assert(incoming !== undefined, `NLE Transition incoming Item ${input.incoming} is not in ${composition.id}.`);
  assert(input.outgoing !== input.incoming, "NLE Transition requires two different Items.");
  assert(outgoing.track.id === incoming.track.id, "NLE Transition Items must belong to one Picture Track.");
  assert(isNlePicturePresent(outgoing.item) && isNlePicturePresent(incoming.item),
    "NLE Transition requires Picture Present Items.");
  assert(outgoing.item.enabled && incoming.item.enabled, "NLE Transition cannot use a disabled Item.");
  assert(nleDirectPictureTransitionCuts(composition, outgoing.track).some(cut =>
    cut.outgoing === input.outgoing && cut.incoming === input.incoming),
  `NLE Transition materialization requires a unique direct picture cut.`);
  assertImplementationBinding({ implementation: input.operator, parameters: input.parameters },
    `NLE Transition ${input.id}`);
  return {
    commands: [{
      kind: "picture-transition.add",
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
    }],
  };
}

/** Place one first-class acoustic Audio Crossfade at an adjacent cut on an Audio Track. */
export function createAudioCrossfadeMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly enabled?: boolean;
  readonly composition: string;
  readonly outgoing: string;
  readonly incoming: string;
  readonly duration: ExactTemporalValue;
  readonly curve?: NleAudioCrossfadeCurve;
}): NleTransaction {
  assertNleProject(project);
  const composition = findNleComposition(project, input.composition);
  const located = composition.audio.tracks.flatMap(candidate => candidate.items.map(item => ({ track: candidate, item })));
  const outgoing = located.find(candidate => candidate.item.id === input.outgoing);
  const incoming = located.find(candidate => candidate.item.id === input.incoming);
  assert(outgoing !== undefined, `NLE Audio Crossfade outgoing Item ${input.outgoing} is not in ${composition.id}.`);
  assert(incoming !== undefined, `NLE Audio Crossfade incoming Item ${input.incoming} is not in ${composition.id}.`);
  assert(input.outgoing !== input.incoming, "NLE Audio Crossfade requires two different Items.");
  assert(outgoing.track.id === incoming.track.id, "NLE Audio Crossfade Items must belong to one Audio Track.");
  assert(outgoing.item.enabled && incoming.item.enabled, "NLE Audio Crossfade cannot use a disabled Item.");
  assert(nleDirectAudioCrossfadeCuts(composition, outgoing.track).some(cut =>
    cut.outgoing === input.outgoing && cut.incoming === input.incoming),
  `NLE Audio Crossfade requires a unique direct audio cut.`);
  return {
    commands: [{
      kind: "audio-crossfade.add",
      composition: composition.id,
      crossfade: {
        id: input.id,
        ...(input.enabled === false ? { enabled: false } : {}),
        outgoing: input.outgoing,
        incoming: input.incoming,
        duration: structuredClone(input.duration),
        ...(input.curve === undefined || input.curve === "equal-power" ? {} : { curve: input.curve }),
      },
    }],
  };
}

/** Plan a single-medium occurrence of a Project Composition on a Picture or Audio Track. */
export function createCompositionMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly track: string;
  readonly composition: string | NleComposition;
  readonly at: ExactTemporalValue;
  readonly layout?: NlePictureLayout;
  readonly crop?: NlePictureCrop;
  readonly audio?: NleAudioItemAppearance;
}): NleTransaction {
  assertNleProject(project);
  const source = typeof input.composition === "string" ? findNleComposition(project, input.composition) : input.composition;
  const location = locateTrack(project, input.track);
  const duration = nleCompositionDuration(project, source);
  assert(compareExactTemporalValues(duration, exactTemporalZero()) > 0,
    `NLE Composition ${source.id} has no enabled duration to materialize.`);
  const hasAnyEnabled = source.picture.tracks.some(t => t.enabled && t.items.some(i => i.kind === "present" && i.enabled))
    || source.audio.tracks.some(t => t.enabled && t.items.some(i => i.enabled));
  assert(hasAnyEnabled, `NLE Composition ${source.id} requires an enabled Present to materialize.`);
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
  if (location.medium === "picture") {
    assert(acceptsNleMediaTrackRole(location.track.role),
      `NLE Composition ${source.id} requires a picture Track.`);
    assert(input.audio === undefined, `NLE Composition ${source.id} on Picture Track ${location.track.id} cannot include Audio.`);
    if (input.crop !== undefined) assertNlePictureCrop(input.crop);
    return {
      commands: [{
        kind: "picture-item.add",
        track: location.track.id,
        item: {
          ...base,
          picture: {
            layout: structuredClone(input.layout ?? centeredNlePictureLayout(location.composition.picture.canvas, source.picture.canvas, input.crop)),
            ...(input.crop === undefined ? {} : { crop: structuredClone(input.crop) }),
          },
        },
      }],
    };
  }
  assert(input.layout === undefined && input.crop === undefined,
    `NLE Composition ${source.id} on Audio Track ${location.track.id} cannot include Picture layout or crop.`);
  return {
    commands: [{
      kind: "audio-item.add",
      track: location.track.id,
      item: { ...base, ...(input.audio === undefined ? {} : structuredClone(input.audio)) },
    }],
  };
}
