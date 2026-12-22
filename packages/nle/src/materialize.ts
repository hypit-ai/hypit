import { assertImplementationBinding, type PackageSymbol } from "./implementation.js";
import { mediaPictureExtent, sealMediaInterpretation } from "@hypit/media";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  exactTemporalZero,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import {
  assertNleProject,
  findNleComposition,
  isNlePicturePresent,
  nleCompositionDuration,
} from "./project.js";
import { centeredNlePicturePlacement, normalizeNlePictureFrame, normalizeNlePictureTransform } from "./picture.js";
import {
  findNlePictureTrack,
  flattenNlePictureTracks,
  isNlePictureSpace,
  isNlePictureStack,
  type NlePictureLayer,
} from "./types.js";
import { nleLinearTimeMapping } from "./source-time.js";
import { nleDirectAudioCrossfadeCuts, nleDirectPictureTransitionCuts } from "./transition-cut.js";
import type { NleTransaction } from "./transaction.js";
import type {
  NleAdjustItem,
  NleAssetReference,
  NleAudioCrossfadeCurve,
  NleAudioItemAppearance,
  NleAudioTrack,
  NleCanvas,
  NleComposition,
  NleEffectMask,
  NleMediaInterpretation,
  NleMediaReference,
  NlePictureAppearance,
  NlePictureFrame,
  NlePictureInputs,
  NlePictureReconstruction,
  NlePictureSignalTrack,
  NlePictureTrack,
  NlePictureTransform,
  NleProcessControlTime,
  NleProject,
  NleTimeMapping,
} from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type TrackLocation =
  | { readonly medium: "picture"; readonly composition: NleComposition; readonly track: NlePictureTrack }
  | { readonly medium: "signal"; readonly composition: NleComposition; readonly track: NlePictureSignalTrack }
  | { readonly medium: "audio"; readonly composition: NleComposition; readonly track: NleAudioTrack };

function locateTrack(project: NleProject, id: string): TrackLocation {
  for (const composition of project.compositions) {
    const pictureTrack = findNlePictureTrack(composition.picture.tracks, id);
    if (pictureTrack !== undefined) return { medium: "picture", composition, track: pictureTrack };
    const signalTrack = composition.picture.signals?.find(candidate => candidate.id === id);
    if (signalTrack !== undefined) return { medium: "signal", composition, track: signalTrack };
    const audioTrack = composition.audio.tracks.find(candidate => candidate.id === id);
    if (audioTrack !== undefined) return { medium: "audio", composition, track: audioTrack };
  }
  throw new Error(`Unknown NLE Track: ${id}.`);
}

function fullCanvasFrame(composition: NleComposition): NlePictureFrame {
  return {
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
  readonly sourceStart?: ExactTemporalValue;
  readonly audioStream?: number;
  readonly audio?: NleAudioItemAppearance;
  readonly posterize?: TemporalRate;
  readonly reconstruction?: NlePictureReconstruction;
  readonly picture?: Partial<NlePictureAppearance>;
}): NleTransaction {
  assertNleProject(project);
  const interpretation = sealMediaInterpretation(input.interpretation);
  const location = locateTrack(project, input.track);
  const sourceStart = input.sourceStart ?? exactTemporalZero();
  if (input.sourceStart !== undefined) {
    assert(interpretation.domain !== undefined,
      `Constant NLE Media Asset ${input.asset.path} does not support sourceStart.`);
    assert(compareExactTemporalValues(sourceStart, exactTemporalZero()) >= 0,
      `NLE Media Asset ${input.asset.path} sourceStart cannot be negative.`);
  }
  if (interpretation.domain !== undefined) {
    assert(compareExactTemporalValues(sourceStart, interpretation.domain.duration) < 0,
      `NLE Media Asset ${input.asset.path} sourceStart reaches or exceeds source duration.`);
  }
  const duration = input.duration ?? (interpretation.domain === undefined
    ? undefined
    : subtractExactTemporalValues(interpretation.domain.duration, sourceStart));
  assert(duration !== undefined,
    `Constant NLE Media Asset ${input.asset.path} requires an explicit occurrence duration.`);
  if (interpretation.domain !== undefined) {
    assert(compareExactTemporalValues(addExactTemporalValues(sourceStart, duration), interpretation.domain.duration) <= 0,
      `NLE Media Asset ${input.asset.path} sourceStart + duration exceeds source duration.`);
  }
  const rawSourceTime = interpretation.domain === undefined
    ? nleLinearTimeMapping(duration, exactTemporalZero(), { numerator: 0, denominator: 1 })
    : nleLinearTimeMapping(duration, sourceStart);
  const base = {
    id: input.itemId,
    kind: "present" as const,
    source: "media" as const,
    asset: structuredClone(input.asset),
    start: structuredClone(input.at),
    duration: structuredClone(duration),
    sourceTime: input.posterize === undefined
      ? rawSourceTime
      : { ...rawSourceTime, posterize: structuredClone(input.posterize) },
    enabled: true,
  };
  if (location.medium === "picture" || location.medium === "signal") {
    assert(interpretation.picture !== undefined,
      `NLE Media Asset ${input.asset.path} has no Picture signal for Picture Track ${location.track.id}.`);
    assert(input.audio === undefined && input.audioStream === undefined,
      `NLE Media Asset ${input.asset.path} on Picture Track ${location.track.id} cannot include Audio.`);
    const { widthPx, heightPx } = mediaPictureExtent(interpretation.picture);
    const defaultPlacement = centeredNlePicturePlacement(location.composition.picture.canvas, { width: widthPx, height: heightPx });
    const frame = normalizeNlePictureFrame(input.picture?.frame ?? defaultPlacement.frame);
    const transform = normalizeNlePictureTransform(
      input.picture?.transform !== undefined
        ? input.picture.transform
        : input.picture?.frame === undefined
          ? defaultPlacement.transform
          : undefined,
    );
    const { frame: _f, transform: _t, ...restPicture } = input.picture ?? {};
    const picture: NlePictureAppearance = {
      ...restPicture,
      frame,
      ...(transform === undefined ? {} : { transform }),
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
  assert(input.picture === undefined && input.reconstruction === undefined && input.posterize === undefined,
    `NLE Media Asset ${input.asset.path} on Audio Track ${location.track.id} cannot include Picture.`);
  if (input.audioStream !== undefined) {
    assert(Number.isSafeInteger(input.audioStream) && input.audioStream >= 0,
      `NLE Media Asset ${input.asset.path} audioStream must be a non-negative integer.`);
  }
  return {
    commands: [{
      kind: "audio-item.add",
      track: location.track.id,
      item: {
        ...base,
        ...(input.audioStream === undefined ? {} : { audioStream: input.audioStream }),
        ...(input.audio === undefined ? {} : structuredClone(input.audio)),
      },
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
  readonly pictureInputs?: NlePictureInputs;
  readonly at: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly sourceTime?: NleTimeMapping;
  readonly sourceSize?: NleCanvas;
  readonly sourceDuration?: ExactTemporalValue;
  readonly frame?: NlePictureFrame;
  readonly transform?: NlePictureTransform;
}): NleTransaction {
  assertNleProject(project);
  const location = locateTrack(project, input.track);
  assert(location.medium === "picture" || location.medium === "signal", `NLE Component ${input.id} requires a Picture or Signal Track.`);
  const frame = normalizeNlePictureFrame(input.frame ?? fullCanvasFrame(location.composition));
  const transform = normalizeNlePictureTransform(input.transform);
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
        ...(input.pictureInputs === undefined || Object.keys(input.pictureInputs).length === 0 ? {} : { pictureInputs: structuredClone(input.pictureInputs) }),
        start: structuredClone(input.at),
        duration: structuredClone(input.duration),
        sourceTime: structuredClone(input.sourceTime ?? nleLinearTimeMapping(input.duration)),
        ...(input.sourceSize === undefined ? {} : { sourceSize: structuredClone(input.sourceSize) }),
        ...(input.sourceDuration === undefined ? {} : { sourceDuration: structuredClone(input.sourceDuration) }),
        enabled: true,
        picture: {
          frame: structuredClone(frame),
          ...(transform === undefined ? {} : { transform: structuredClone(transform) }),
        },
      },
    }],
  };
}

/** Plan one independently timed Adjust stack over the Picture below. */
export function createAdjustMaterialization(project: NleProject, input: {
  readonly id: string;
  readonly name?: string;
  readonly track: string;
  readonly at: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly processes?: readonly import("./types.js").NlePictureProcess[];
  readonly processId?: string;
  readonly operator?: PackageSymbol;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly parameterRefs?: readonly string[];
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  readonly pictureInputs?: NlePictureInputs;
  readonly controlTime?: NleProcessControlTime;
  readonly opacity?: number;
  readonly blendMode?: import("./types.js").NlePictureBlendMode;
  readonly mask?: NleEffectMask;
}): NleTransaction {
  assertNleProject(project);
  const location = locateTrack(project, input.track);
  assert(location.medium === "picture", `NLE Adjust ${input.id} requires a Picture Track.`);
  const processes: import("./types.js").NlePictureProcess[] = input.processes !== undefined
    ? structuredClone(input.processes) as import("./types.js").NlePictureProcess[]
    : input.operator === undefined
      ? []
      : [{
          id: input.processId ?? `${input.id}-p1`,
          operator: structuredClone(input.operator),
          enabled: true,
          parameters: structuredClone(input.parameters ?? {}),
          ...(input.parameterRefs === undefined || input.parameterRefs.length === 0 ? {} : { parameterRefs: [...input.parameterRefs] }),
          ...(input.assets === undefined ? {} : { assets: structuredClone(input.assets) }),
          ...(input.pictureInputs === undefined || Object.keys(input.pictureInputs).length === 0 ? {} : { pictureInputs: structuredClone(input.pictureInputs) }),
          controlTime: structuredClone(input.controlTime ?? nleLinearTimeMapping(input.duration)),
        }];
  const item: NleAdjustItem = {
    id: input.id,
    kind: "adjust",
    ...(input.name === undefined ? {} : { name: input.name }),
    start: structuredClone(input.at),
    duration: structuredClone(input.duration),
    enabled: true,
    processes,
    ...(input.opacity === undefined ? {} : { opacity: input.opacity }),
    ...(input.blendMode === undefined ? {} : { blendMode: input.blendMode }),
    ...(input.mask === undefined ? {} : { mask: structuredClone(input.mask) }),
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
  readonly parameterRefs?: readonly string[];
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  readonly pictureInputs?: NlePictureInputs;
  readonly duration: ExactTemporalValue;
}): NleTransaction {
  assertNleProject(project);
  const composition = findNleComposition(project, input.composition);
  const located = [
    ...flattenNlePictureTracks(composition.picture.tracks).flatMap(candidate => candidate.items.map(item => ({ track: candidate as NlePictureTrack | NlePictureSignalTrack, item }))),
    ...(composition.picture.signals ?? []).flatMap(candidate => candidate.items.map(item => ({ track: candidate as NlePictureTrack | NlePictureSignalTrack, item }))),
  ];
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
        ...(input.parameterRefs === undefined || input.parameterRefs.length === 0 ? {} : { parameterRefs: [...input.parameterRefs] }),
        ...(input.assets === undefined ? {} : { assets: structuredClone(input.assets) }),
        ...(input.pictureInputs === undefined || Object.keys(input.pictureInputs).length === 0 ? {} : { pictureInputs: structuredClone(input.pictureInputs) }),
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
  readonly frame?: NlePictureFrame;
  readonly transform?: NlePictureTransform;
  readonly audio?: NleAudioItemAppearance;
}): NleTransaction {
  assertNleProject(project);
  const source = typeof input.composition === "string" ? findNleComposition(project, input.composition) : input.composition;
  const location = locateTrack(project, input.track);
  const duration = nleCompositionDuration(project, source);
  assert(compareExactTemporalValues(duration, exactTemporalZero()) > 0,
    `NLE Composition ${source.id} has no enabled duration to materialize.`);
  const hasEnabledLayer = (layers: readonly NlePictureLayer[]): boolean => layers.some(layer => {
    if (!layer.enabled) return false;
    return isNlePictureStack(layer) || isNlePictureSpace(layer) ? hasEnabledLayer(layer.tracks) : layer.items.some(i => i.kind === "present" && i.enabled);
  });
  const hasAnyEnabled = hasEnabledLayer(source.picture.tracks)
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
  if (location.medium === "picture" || location.medium === "signal") {
    assert(input.audio === undefined, `NLE Composition ${source.id} on Picture Track ${location.track.id} cannot include Audio.`);
    const defaultPlacement = centeredNlePicturePlacement(location.composition.picture.canvas, source.picture.canvas);
    const frame = normalizeNlePictureFrame(input.frame ?? defaultPlacement.frame);
    const transform = normalizeNlePictureTransform(
      input.transform !== undefined
        ? input.transform
        : input.frame === undefined
          ? defaultPlacement.transform
          : undefined,
    );
    return {
      commands: [{
        kind: "picture-item.add",
        track: location.track.id,
        item: {
          ...base,
          picture: {
            frame: structuredClone(frame),
            ...(transform === undefined ? {} : { transform: structuredClone(transform) }),
          },
        },
      }],
    };
  }
  assert(input.frame === undefined && input.transform === undefined,
    `NLE Composition ${source.id} on Audio Track ${location.track.id} cannot include Picture frame or transform.`);
  return {
    commands: [{
      kind: "audio-item.add",
      track: location.track.id,
      item: { ...base, ...(input.audio === undefined ? {} : structuredClone(input.audio)) },
    }],
  };
}
