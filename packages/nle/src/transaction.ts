import { sliceNleAnimatedTrack, type NleAnimatedTrack } from "./animated.js";
import { recordNleProjectTransaction } from "./project-changes.js";
import {
  addExactTemporalValues,
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalZero,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { assertNleProject } from "./project.js";
import { parameterRecordUseCounts } from "./managed-parameters.js";
import { nleSplitTransitionBlocker } from "./transition-cut.js";
import { resolveNleProcessTime, sliceNleProcessTime, sliceNleProcessWindow } from "./process-time.js";
import { nleVisibleCompositionTime, shiftNleTimeMapping, sliceNleCompositionTime, sliceNlePictureInput, sliceNleTimeMapping } from "./source-time.js";
import {
  defaultNleAudioBusId,
  type NleAudioAnimations,
  type NleAudioBus,
  type NleAudioCrossfade,
  type NleAudioItem,
  type NleAudioItemProcess,
  type NleAudioSend,
  type NleAudioTrack,
  type NleAudioTrackProcess,
  type NleCanvas,
  type NleComposition,
  type NleEditGroup,
  type NleEffectMask,
  type NleItem,
  type NleParameterRecord,
  type NlePictureCameraItem,
  type NlePictureCameraTrack,
  type NlePictureInput,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePicturePresentItem,
  type NlePictureProcess,
  type NlePictureRigItem,
  type NlePictureRigTrack,
  type NlePictureSignalTrack,
  type NlePictureSpace,
  type NlePictureStack,
  type NlePictureTrack,
  type NlePictureTransition,
  type NleProcessControlTime,
  type NleProject,
  type NleTimeMapping,
  type NleTimelineItemBase,
  type NleValueChannel,
} from "./types.js";

export type NleCommand =
  | { readonly kind: "project.update"; readonly name?: string; readonly rootComposition?: string; readonly editRate?: TemporalRate }
  | { readonly kind: "parameter-record.add"; readonly record: NleParameterRecord }
  | {
      readonly kind: "parameter-record.update";
      readonly id: string;
      readonly parameters?: NleParameterRecord["parameters"];
      readonly assets?: Readonly<Record<string, import("./types.js").NleAssetReference>> | null;
    }
  | { readonly kind: "parameter-record.rename"; readonly id: string; readonly name: string }
  | { readonly kind: "parameter-record.remove"; readonly id: string }
  | { readonly kind: "composition.add"; readonly composition: NleComposition; readonly before?: string }
  | { readonly kind: "composition.move"; readonly id: string; readonly before?: string }
  | { readonly kind: "composition.update"; readonly id: string; readonly name?: string; readonly canvas?: NleCanvas; readonly colorSpace?: "srgb" | "linear-srgb"; readonly displayTransform?: "standard" | "filmic" | "agx" }
  | { readonly kind: "composition.remove"; readonly id: string }
  | { readonly kind: "val.add"; readonly composition: string; readonly val: NleValueChannel; readonly before?: string }
  | { readonly kind: "val.replace"; readonly composition: string; readonly val: NleValueChannel }
  | { readonly kind: "val.remove"; readonly composition: string; readonly id: string }
  | { readonly kind: "picture-track.add"; readonly composition: string; readonly parentStack?: string; readonly parentSpace?: string; readonly track: NlePictureTrack; readonly before?: string }
  | { readonly kind: "picture-track.move"; readonly id: string; readonly before?: string }
  | { readonly kind: "picture-track.update"; readonly id: string; readonly name?: string | null; readonly enabled?: boolean }
  | { readonly kind: "picture-track.remove"; readonly id: string }
  | { readonly kind: "picture-stack.add"; readonly composition: string; readonly parentStack?: string; readonly stack: NlePictureStack; readonly before?: string }
  | { readonly kind: "picture-stack.move"; readonly id: string; readonly before?: string }
  | { readonly kind: "picture-stack.replace"; readonly stack: NlePictureStack }
  | { readonly kind: "picture-stack.remove"; readonly id: string }
  | { readonly kind: "picture-stack-process.add"; readonly stack: string; readonly process: NlePictureProcess; readonly before?: string }
  | { readonly kind: "picture-stack-process.move"; readonly stack: string; readonly id: string; readonly before?: string }
  | { readonly kind: "picture-stack-process.replace"; readonly stack: string; readonly process: NlePictureProcess }
  | { readonly kind: "picture-stack-process.retime"; readonly stack: string; readonly id: string; readonly controlTime: NleProcessControlTime | undefined }
  | { readonly kind: "picture-stack-process.remove"; readonly stack: string; readonly id: string }
  | { readonly kind: "picture-space.add"; readonly composition: string; readonly parentStack?: string; readonly space: NlePictureSpace; readonly before?: string }
  | { readonly kind: "picture-space.move"; readonly id: string; readonly before?: string }
  | { readonly kind: "picture-space.replace"; readonly space: NlePictureSpace }
  | { readonly kind: "picture-space.remove"; readonly id: string }
  | { readonly kind: "camera-shot.add"; readonly space: string; readonly cameraTrackId?: string; readonly item: NlePictureCameraItem; readonly before?: string }
  | { readonly kind: "camera-shot.replace"; readonly item: NlePictureCameraItem }
  | { readonly kind: "picture-signal.add"; readonly composition: string; readonly signal: NlePictureSignalTrack; readonly before?: string }
  | { readonly kind: "picture-signal.move"; readonly id: string; readonly before?: string }
  | { readonly kind: "picture-signal.update"; readonly id: string; readonly name?: string | null; readonly enabled?: boolean }
  | { readonly kind: "picture-signal.remove"; readonly id: string }
  | { readonly kind: "picture-rig.add"; readonly composition: string; readonly rig: NlePictureRigTrack; readonly before?: string }
  | { readonly kind: "picture-rig.move"; readonly id: string; readonly before?: string }
  | { readonly kind: "picture-rig.update"; readonly id: string; readonly name?: string | null; readonly enabled?: boolean }
  | { readonly kind: "picture-rig.remove"; readonly id: string }
  | { readonly kind: "rig-item.add"; readonly rig: string; readonly item: NlePictureRigItem; readonly before?: string }
  | { readonly kind: "rig-item.replace"; readonly item: NlePictureRigItem }
  | { readonly kind: "audio-track.add"; readonly composition: string; readonly track: NleAudioTrack; readonly before?: string }
  | { readonly kind: "audio-track.move"; readonly id: string; readonly before?: string }
  | {
      readonly kind: "audio-track.update";
      readonly id: string;
      readonly name?: string | null;
      readonly enabled?: boolean;
      readonly audioBus?: string | null;
      readonly gain?: number | null;
      readonly pan?: number | null;
      readonly animations?: NleAudioAnimations | null;
      readonly sends?: readonly NleAudioSend[] | null;
    }
  | { readonly kind: "audio-track.remove"; readonly id: string }
  | { readonly kind: "audio-track-process.add"; readonly track: string; readonly process: NleAudioTrackProcess; readonly before?: string }
  | { readonly kind: "audio-track-process.move"; readonly track: string; readonly id: string; readonly before?: string }
  | { readonly kind: "audio-track-process.replace"; readonly track: string; readonly process: NleAudioTrackProcess }
  | { readonly kind: "audio-track-process.retime"; readonly track: string; readonly id: string; readonly controlTime: NleProcessControlTime | undefined }
  | { readonly kind: "audio-track-process.remove"; readonly track: string; readonly id: string }
  | { readonly kind: "audio-bus.add"; readonly composition: string; readonly bus: NleAudioBus; readonly before?: string }
  | { readonly kind: "audio-bus.replace"; readonly composition: string; readonly bus: NleAudioBus }
  | { readonly kind: "audio-bus.remove"; readonly composition: string; readonly id: string }
  | { readonly kind: "picture-item.add"; readonly track: string; readonly item: NlePictureItem; readonly before?: string }
  | { readonly kind: "picture-item.replace"; readonly item: NlePictureItem }
  | { readonly kind: "audio-item.add"; readonly track: string; readonly item: NleAudioItem; readonly before?: string }
  | { readonly kind: "audio-item.replace"; readonly item: NleAudioItem }
  | { readonly kind: "item.update"; readonly id: string; readonly name?: string | null; readonly enabled?: boolean }
  | {
      readonly kind: "item.move";
      readonly ids: readonly string[];
      readonly delta: ExactTemporalValue;
      readonly destinations?: readonly { readonly item: string; readonly track: string }[];
    }
  | { readonly kind: "item.trim"; readonly id: string; readonly edge: "start" | "end"; readonly at: ExactTemporalValue }
  | { readonly kind: "item.slip"; readonly id: string; readonly delta: ExactTemporalValue }
  | { readonly kind: "item.retime"; readonly id: string; readonly time: NleTimeMapping; readonly duration?: ExactTemporalValue }
  | { readonly kind: "item.roll"; readonly left: string; readonly right: string; readonly at: ExactTemporalValue }
  | {
      readonly kind: "item.ripple-trim";
      readonly id: string;
      readonly edge: "start" | "end";
      readonly at: ExactTemporalValue;
      /** Exact Items displaced by this edit; ripple never infers a hidden global scope. */
      readonly scope: readonly string[];
    }
  | {
      readonly kind: "item.split";
      readonly id: string;
      readonly at: ExactTemporalValue;
      readonly rightId: string;
      readonly rightGroupId?: string;
    }
  | { readonly kind: "item.remove"; readonly ids: readonly string[] }
  | { readonly kind: "picture-process.add"; readonly item: string; readonly process: NlePictureProcess; readonly before?: string }
  | { readonly kind: "picture-process.move"; readonly item: string; readonly id: string; readonly before?: string }
  | { readonly kind: "picture-process.replace"; readonly item: string; readonly process: NlePictureProcess }
  | { readonly kind: "picture-process.retime"; readonly item: string; readonly id: string; readonly controlTime: NleProcessControlTime | undefined }
  | { readonly kind: "picture-process.remove"; readonly item: string; readonly id: string }
  | { readonly kind: "audio-item-process.add"; readonly item: string; readonly process: NleAudioItemProcess; readonly before?: string }
  | { readonly kind: "audio-item-process.move"; readonly item: string; readonly id: string; readonly before?: string }
  | { readonly kind: "audio-item-process.replace"; readonly item: string; readonly process: NleAudioItemProcess }
  | { readonly kind: "audio-item-process.retime"; readonly item: string; readonly id: string; readonly controlTime: NleProcessControlTime | undefined }
  | { readonly kind: "audio-item-process.remove"; readonly item: string; readonly id: string }
  | { readonly kind: "picture-transition.add"; readonly composition: string; readonly transition: NlePictureTransition }
  | { readonly kind: "picture-transition.replace"; readonly transition: NlePictureTransition }
  | { readonly kind: "picture-transition.remove"; readonly id: string }
  | { readonly kind: "audio-crossfade.add"; readonly composition: string; readonly crossfade: NleAudioCrossfade }
  | { readonly kind: "audio-crossfade.replace"; readonly crossfade: NleAudioCrossfade }
  | { readonly kind: "audio-crossfade.remove"; readonly id: string }
  | { readonly kind: "group.add"; readonly composition: string; readonly group: NleEditGroup }
  | { readonly kind: "group.replace"; readonly composition: string; readonly group: NleEditGroup }
  | { readonly kind: "group.remove"; readonly composition: string; readonly id: string }
  | { readonly kind: "group.link"; readonly composition: string; readonly group: NleEditGroup }
  | { readonly kind: "group.unlink"; readonly composition: string; readonly id: string; readonly items: readonly string[] };

export type NleTransaction = {
  readonly commands: readonly NleCommand[];
};

type MutablePictureItem = NlePictureItem & {
  name?: string;
  start: ExactTemporalValue;
  duration: ExactTemporalValue;
  enabled: boolean;
};

type MutableAudioItem = NleAudioItem & {
  name?: string;
  start: ExactTemporalValue;
  duration: ExactTemporalValue;
  enabled: boolean;
};

type MutablePictureTrack = Omit<NlePictureTrack, "name" | "enabled" | "items"> & {
  name?: string;
  enabled: boolean;
  items: MutablePictureItem[];
};

type MutablePictureStack = Omit<NlePictureStack, "tracks"> & {
  tracks: MutablePictureLayer[];
  processes?: NlePictureProcess[];
};

type MutablePictureCameraItem = NlePictureCameraItem & {
  name?: string;
  start: ExactTemporalValue;
  duration: ExactTemporalValue;
  enabled: boolean;
};

type MutablePictureCameraTrack = Omit<NlePictureCameraTrack, "name" | "enabled" | "items"> & {
  name?: string;
  enabled: boolean;
  items: MutablePictureCameraItem[];
};

type MutablePictureSpace = Omit<NlePictureSpace, "camera" | "tracks"> & {
  camera?: MutablePictureCameraTrack;
  tracks: MutablePictureTrack[];
};

type MutablePictureLayer = MutablePictureTrack | MutablePictureStack | MutablePictureSpace;

type MutablePictureSignalTrack = Omit<NlePictureSignalTrack, "name" | "enabled" | "items"> & {
  name?: string;
  enabled: boolean;
  items: (NlePicturePresentItem & {
    name?: string;
    start: ExactTemporalValue;
    duration: ExactTemporalValue;
    enabled: boolean;
  })[];
};

type MutablePictureRigItem = NlePictureRigItem & {
  name?: string;
  start: ExactTemporalValue;
  duration: ExactTemporalValue;
  enabled: boolean;
};

type MutablePictureRigTrack = Omit<NlePictureRigTrack, "name" | "enabled" | "items"> & {
  name?: string;
  enabled: boolean;
  items: MutablePictureRigItem[];
};

type MutableAudioTrack = Omit<NleAudioTrack, "name" | "enabled" | "audioBus" | "gain" | "pan" | "animations" | "sends" | "processes" | "items"> & {
  name?: string;
  enabled: boolean;
  audioBus?: string;
  gain?: number;
  pan?: number;
  animations?: NleAudioAnimations;
  sends?: NleAudioSend[];
  processes?: NleAudioTrackProcess[];
  items: MutableAudioItem[];
};

type MutableComposition = {
  readonly id: string;
  name: string;
  values?: NleValueChannel[];
  picture: {
    canvas: NleCanvas;
    colorSpace?: "srgb" | "linear-srgb";
    displayTransform?: "standard" | "filmic" | "agx";
    tracks: MutablePictureLayer[];
    signals?: MutablePictureSignalTrack[];
    rigs?: MutablePictureRigTrack[];
    transitions: NlePictureTransition[];
  };
  audio: {
    tracks: MutableAudioTrack[];
    buses: NleAudioBus[];
    crossfades: NleAudioCrossfade[];
  };
  groups: NleEditGroup[];
};

type MutableProject = Omit<NleProject, "name" | "rootComposition" | "editRate" | "compositions" | "parameterRecords"> & {
  name: string;
  rootComposition: string;
  editRate: TemporalRate;
  compositions: MutableComposition[];
  parameterRecords?: NleParameterRecord[];
};

type MutableItemLocation =
  | { readonly medium: "picture"; readonly composition: MutableComposition; readonly track: MutablePictureTrack; readonly item: MutablePictureItem }
  | { readonly medium: "signal"; readonly composition: MutableComposition; readonly track: MutablePictureSignalTrack; readonly item: MutablePictureSignalTrack["items"][number] }
  | { readonly medium: "rig"; readonly composition: MutableComposition; readonly track: MutablePictureRigTrack; readonly item: MutablePictureRigItem }
  | { readonly medium: "camera"; readonly composition: MutableComposition; readonly space: MutablePictureSpace; readonly track: MutablePictureCameraTrack; readonly item: MutablePictureCameraItem }
  | { readonly medium: "audio"; readonly composition: MutableComposition; readonly track: MutableAudioTrack; readonly item: MutableAudioItem };

type MutableTrackLocation =
  | { readonly medium: "picture"; readonly composition: MutableComposition; readonly track: MutablePictureTrack }
  | { readonly medium: "signal"; readonly composition: MutableComposition; readonly track: MutablePictureSignalTrack }
  | { readonly medium: "rig"; readonly composition: MutableComposition; readonly track: MutablePictureRigTrack }
  | { readonly medium: "camera"; readonly composition: MutableComposition; readonly space: MutablePictureSpace; readonly track: MutablePictureCameraTrack }
  | { readonly medium: "audio"; readonly composition: MutableComposition; readonly track: MutableAudioTrack };

function mutableComposition(project: MutableProject, id: string): MutableComposition {
  const composition = project.compositions.find((candidate) => candidate.id === id);
  if (composition === undefined) throw new Error(`Unknown NLE Composition: ${id}.`);
  return composition;
}

function assertCompleteGroupMove(project: MutableProject, moving: ReadonlySet<string>): void {
  for (const composition of project.compositions) {
    for (const group of composition.groups) {
      if (group.items.some(id => moving.has(id)) && !group.items.every(id => moving.has(id))) {
        throw new Error(`NLE Item move must include all members of Group ${group.id}.`);
      }
    }
  }
}

function removeGroupMembers(group: NleEditGroup, leaving: ReadonlySet<string>): NleEditGroup[] {
  const items = group.items.filter(item => !leaving.has(item));
  if (items.length === group.items.length) return [group];
  return items.length >= 2 ? [{ ...group, items }] : [];
}

function isMutablePictureStack(layer: MutablePictureLayer): layer is MutablePictureStack {
  return "kind" in layer && layer.kind === "stack";
}

function isMutablePictureSpace(layer: MutablePictureLayer): layer is MutablePictureSpace {
  return "kind" in layer && layer.kind === "space";
}

function allMutablePictureTracks(layers: readonly MutablePictureLayer[]): MutablePictureTrack[] {
  const result: MutablePictureTrack[] = [];
  const walk = (entries: readonly MutablePictureLayer[]) => {
    for (const entry of entries) {
      if (isMutablePictureStack(entry)) walk(entry.tracks);
      else if (isMutablePictureSpace(entry)) result.push(...entry.tracks);
      else result.push(entry);
    }
  };
  walk(layers);
  return result;
}

function allMutablePictureSpaces(layers: readonly MutablePictureLayer[]): MutablePictureSpace[] {
  const result: MutablePictureSpace[] = [];
  const walk = (entries: readonly MutablePictureLayer[]) => {
    for (const entry of entries) {
      if (isMutablePictureSpace(entry)) result.push(entry);
      else if (isMutablePictureStack(entry)) walk(entry.tracks);
    }
  };
  walk(layers);
  return result;
}

function findMutablePictureTrackIn(
  layers: MutablePictureLayer[],
  id: string,
): { container: MutablePictureLayer[]; track: MutablePictureTrack } | undefined {
  for (const entry of layers) {
    if (isMutablePictureStack(entry)) {
      const found = findMutablePictureTrackIn(entry.tracks, id);
      if (found !== undefined) return found;
    } else if (isMutablePictureSpace(entry)) {
      const found = entry.tracks.find(track => track.id === id);
      if (found !== undefined) return { container: entry.tracks, track: found };
    } else if (entry.id === id) {
      return { container: layers, track: entry };
    }
  }
  return undefined;
}

function findMutablePictureStackIn(
  layers: MutablePictureLayer[],
  id: string,
): { container: MutablePictureLayer[]; stack: MutablePictureStack } | undefined {
  for (const entry of layers) {
    if (!isMutablePictureStack(entry)) continue;
    if (entry.id === id) return { container: layers, stack: entry };
    const found = findMutablePictureStackIn(entry.tracks, id);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findMutablePictureSpaceIn(
  layers: MutablePictureLayer[],
  id: string,
): { container: MutablePictureLayer[]; space: MutablePictureSpace } | undefined {
  for (const entry of layers) {
    if (isMutablePictureSpace(entry)) {
      if (entry.id === id) return { container: layers, space: entry };
    } else if (isMutablePictureStack(entry)) {
      const found = findMutablePictureSpaceIn(entry.tracks, id);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function mutablePictureSpaceLocation(
  project: MutableProject,
  id: string,
): { composition: MutableComposition; container: MutablePictureLayer[]; space: MutablePictureSpace } {
  for (const composition of project.compositions) {
    const found = findMutablePictureSpaceIn(composition.picture.tracks, id);
    if (found !== undefined) return { composition, ...found };
  }
  throw new Error(`Unknown NLE Picture Space: ${id}.`);
}

function mutablePictureTrackLocation(
  project: MutableProject,
  id: string,
): { composition: MutableComposition; container: MutablePictureLayer[]; track: MutablePictureTrack } {
  for (const composition of project.compositions) {
    const found = findMutablePictureTrackIn(composition.picture.tracks, id);
    if (found !== undefined) return { composition, ...found };
  }
  throw new Error(`Unknown NLE Picture Track: ${id}.`);
}

function mutablePictureStackLocation(
  project: MutableProject,
  id: string,
): { composition: MutableComposition; container: MutablePictureLayer[]; stack: MutablePictureStack } {
  for (const composition of project.compositions) {
    const found = findMutablePictureStackIn(composition.picture.tracks, id);
    if (found !== undefined) return { composition, ...found };
  }
  throw new Error(`Unknown NLE Picture Stack: ${id}.`);
}

function mutablePictureStackProcesses(project: MutableProject, stackId: string): NlePictureProcess[] {
  const { stack } = mutablePictureStackLocation(project, stackId);
  if (!stack.isolate) throw new Error(`NLE Picture Stack ${stackId} must have isolate=true to hold Processes.`);
  stack.processes ??= [];
  return stack.processes;
}

function mutablePictureSignalLocation(project: MutableProject, id: string): { composition: MutableComposition; signal: MutablePictureSignalTrack } {
  for (const composition of project.compositions) {
    const signal = (composition.picture.signals ?? []).find((candidate) => candidate.id === id);
    if (signal !== undefined) return { composition, signal };
  }
  throw new Error(`Unknown NLE Picture Signal Track: ${id}.`);
}

function mutablePictureRigLocation(project: MutableProject, id: string): { composition: MutableComposition; rig: MutablePictureRigTrack } {
  for (const composition of project.compositions) {
    const rig = (composition.picture.rigs ?? []).find((candidate) => candidate.id === id);
    if (rig !== undefined) return { composition, rig };
  }
  throw new Error(`Unknown NLE Picture Rig Track: ${id}.`);
}

function mutableAudioTrackLocation(project: MutableProject, id: string): { composition: MutableComposition; track: MutableAudioTrack } {
  for (const composition of project.compositions) {
    const track = composition.audio.tracks.find((candidate) => candidate.id === id);
    if (track !== undefined) return { composition, track };
  }
  throw new Error(`Unknown NLE Audio Track: ${id}.`);
}

function mutableTrackLocation(project: MutableProject, id: string): MutableTrackLocation {
  for (const composition of project.compositions) {
    const pictureTrack = findMutablePictureTrackIn(composition.picture.tracks, id)?.track;
    if (pictureTrack !== undefined) return { medium: "picture", composition, track: pictureTrack };
    const signalTrack = (composition.picture.signals ?? []).find(candidate => candidate.id === id);
    if (signalTrack !== undefined) return { medium: "signal", composition, track: signalTrack };
    const rigTrack = (composition.picture.rigs ?? []).find(candidate => candidate.id === id);
    if (rigTrack !== undefined) return { medium: "rig", composition, track: rigTrack };
    for (const space of allMutablePictureSpaces(composition.picture.tracks)) {
      if (space.camera?.id === id) return { medium: "camera", composition, space, track: space.camera };
    }
    const audioTrack = composition.audio.tracks.find(candidate => candidate.id === id);
    if (audioTrack !== undefined) return { medium: "audio", composition, track: audioTrack };
  }
  throw new Error(`Unknown NLE Track: ${id}.`);
}

function mutableItem(project: MutableProject, id: string): MutableItemLocation {
  for (const composition of project.compositions) {
    for (const track of allMutablePictureTracks(composition.picture.tracks)) {
      const item = track.items.find(candidate => candidate.id === id);
      if (item !== undefined) return { medium: "picture", composition, track, item };
    }
    for (const signal of composition.picture.signals ?? []) {
      const item = signal.items.find(candidate => candidate.id === id);
      if (item !== undefined) return { medium: "signal", composition, track: signal, item };
    }
    for (const rig of composition.picture.rigs ?? []) {
      const item = rig.items.find(candidate => candidate.id === id);
      if (item !== undefined) return { medium: "rig", composition, track: rig, item };
    }
    for (const space of allMutablePictureSpaces(composition.picture.tracks)) {
      if (space.camera !== undefined) {
        const item = space.camera.items.find(candidate => candidate.id === id);
        if (item !== undefined) return { medium: "camera", composition, space, track: space.camera, item };
      }
    }
    for (const track of composition.audio.tracks) {
      const item = track.items.find(candidate => candidate.id === id);
      if (item !== undefined) return { medium: "audio", composition, track, item };
    }
  }
  throw new Error(`Unknown NLE Item: ${id}.`);
}

function insert<T extends { readonly id: string }>(values: readonly T[], value: T, before?: string): T[] {
  const next = [...values];
  const index = before === undefined ? next.length : next.findIndex((candidate) => candidate.id === before);
  if (index < 0) throw new Error(`Unknown insertion target: ${before}.`);
  next.splice(index, 0, value);
  return next;
}

function itemTime(item: NleItem): NleTimeMapping {
  if (item.kind === "adjust") {
    throw new Error(`NLE Adjust ${item.id} has no source time; retime its processes with picture-process.retime.`);
  }
  return item.sourceTime;
}

function setItemTime(item: MutablePictureItem | MutableAudioItem, time: NleTimeMapping): void {
  if (item.kind === "adjust") {
    throw new Error(`NLE Adjust ${item.id} has no source time; retime its processes with picture-process.retime.`);
  }
  (item as { sourceTime: NleTimeMapping }).sourceTime = time;
  if (item.kind === "present" && item.source === "composition") delete (item as { sourceWindow?: unknown }).sourceWindow;
}

function mutablePictureItemProcesses(project: MutableProject, itemId: string): NlePictureProcess[] {
  const located = mutableItem(project, itemId);
  if (located.medium !== "picture" && located.medium !== "signal") {
    throw new Error(`NLE Item ${itemId} is not a Picture Item.`);
  }
  if (located.item.kind === "adjust") {
    return (located.item as unknown as { processes: NlePictureProcess[] }).processes;
  }
  const picture = located.item.picture as unknown as { processes?: NlePictureProcess[] };
  picture.processes ??= [];
  return picture.processes;
}

function mutableAudioItemProcesses(project: MutableProject, itemId: string): NleAudioItemProcess[] {
  const located = mutableItem(project, itemId);
  if (located.medium !== "audio") {
    throw new Error(`NLE Item ${itemId} is not an Audio Present.`);
  }
  const item = located.item as unknown as { processes?: NleAudioItemProcess[] };
  item.processes ??= [];
  return item.processes;
}

function mutableAudioTrackProcesses(project: MutableProject, trackId: string): NleAudioTrackProcess[] {
  const { track } = mutableAudioTrackLocation(project, trackId);
  track.processes ??= [];
  return track.processes;
}

function sliceAnimations(
  animations: Record<string, NleAnimatedTrack | undefined> | undefined,
  oldDuration: ExactTemporalValue,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
  splitFragment?: "start" | "end",
): void {
  for (const [property, track] of Object.entries(animations ?? {})) {
    if (track !== undefined) animations![property] = sliceNleAnimatedTrack(track, oldDuration, range, splitFragment);
  }
}

function slicePictureInputs(
  inputs: Record<string, NlePictureInput> | undefined,
  oldDuration: ExactTemporalValue,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
  idPrefix: string,
): void {
  if (inputs === undefined) return;
  for (const [port, input] of Object.entries(inputs)) {
    inputs[port] = sliceNlePictureInput(input, oldDuration, range, `${idPrefix}:${port}`);
  }
}

function sliceEffectMask(
  mask: NleEffectMask | undefined,
  oldDuration: ExactTemporalValue,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
  splitFragment: "start" | "end" | undefined,
  idPrefix: string,
): void {
  if (mask === undefined) return;
  const mutable = mask as {
    input?: NlePictureInput;
    animations?: Record<string, NleAnimatedTrack | undefined>;
  };
  if (mask.kind === "picture") {
    mutable.input = sliceNlePictureInput(mask.input, oldDuration, range, `${idPrefix}:mask`);
  }
  sliceAnimations(mutable.animations, oldDuration, range, splitFragment);
}

function sliceProcessList<P extends NlePictureProcess | NleAudioItemProcess>(
  processes: readonly P[] | undefined,
  oldDuration: ExactTemporalValue,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
  splitFragment?: "start" | "end",
): P[] | undefined {
  if (processes === undefined) return undefined;
  const retained: P[] = [];
  for (const process of processes) {
    const mutable = process as {
      controlTime?: NleProcessControlTime;
      activeRange?: P["activeRange"];
      animations?: Record<string, NleAnimatedTrack | undefined>;
      pictureInputs?: Record<string, NlePictureInput>;
      mask?: NleEffectMask;
    };
    const slicedWindow = sliceNleProcessWindow(process.activeRange, oldDuration, range, splitFragment);
    if (slicedWindow === undefined) continue;
    if (slicedWindow.activeRange !== undefined) mutable.activeRange = slicedWindow.activeRange;
    const { oldDuration: procOldDuration, range: procRange, splitFragment: procSplitFragment } = slicedWindow;
    const slicedTime = sliceNleProcessTime(process.controlTime, procOldDuration, procRange, procSplitFragment);
    if (slicedTime === undefined) delete mutable.controlTime;
    else mutable.controlTime = slicedTime;
    slicePictureInputs(mutable.pictureInputs, procOldDuration, procRange, process.id);
    sliceAnimations(mutable.animations, procOldDuration, procRange, procSplitFragment);
    sliceEffectMask(mutable.mask, procOldDuration, procRange, procSplitFragment, process.id);
    retained.push(process);
  }
  return retained;
}

function sliceItemDependenciesMutable(
  item: MutablePictureItem | MutableAudioItem | MutablePictureRigItem | MutablePictureCameraItem,
  oldDuration: ExactTemporalValue,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
  splitFragment?: "start" | "end",
): void {
  if (item.kind === "adjust") {
    const adjust = item as unknown as {
      processes: NlePictureProcess[];
      animations?: Record<string, NleAnimatedTrack | undefined>;
      mask?: NleEffectMask;
    };
    const nextProcesses = sliceProcessList(adjust.processes, oldDuration, range, splitFragment) ?? [];
    if (adjust.processes.length > 0 && nextProcesses.length === 0) {
      throw new Error(`NLE Adjust ${item.id} would have no active processes after slicing.`);
    }
    adjust.processes = nextProcesses;
    sliceAnimations(adjust.animations, oldDuration, range, splitFragment);
    sliceEffectMask(adjust.mask, oldDuration, range, splitFragment, item.id);
    return;
  }
  if (item.kind === "rig" || item.kind === "camera") {
    const timedMutable = item as unknown as {
      animations?: Record<string, NleAnimatedTrack | undefined>;
    };
    sliceAnimations(timedMutable.animations, oldDuration, range, splitFragment);
    return;
  }
  if ("picture" in item) {
    const picture = item.picture as unknown as {
      processes?: NlePictureProcess[];
      animations?: Record<string, NleAnimatedTrack | undefined>;
    };
    const nextProcesses = sliceProcessList(picture.processes, oldDuration, range, splitFragment);
    if (nextProcesses !== undefined) {
      if (nextProcesses.length === 0) delete picture.processes;
      else picture.processes = nextProcesses;
    }
    sliceAnimations(picture.animations, oldDuration, range, splitFragment);
    if (item.source === "component") {
      const componentMutable = item as {
        pictureInputs?: Record<string, NlePictureInput>;
        animations?: Record<string, NleAnimatedTrack | undefined>;
      };
      slicePictureInputs(componentMutable.pictureInputs, oldDuration, range, item.id);
      sliceAnimations(componentMutable.animations, oldDuration, range, splitFragment);
    }
    return;
  }
  const audioMutable = item as unknown as {
    processes?: NleAudioItemProcess[];
    animations?: Record<string, NleAnimatedTrack | undefined>;
  };
  const nextProcesses = sliceProcessList(audioMutable.processes, oldDuration, range, splitFragment);
  if (nextProcesses !== undefined) {
    if (nextProcesses.length === 0) delete audioMutable.processes;
    else audioMutable.processes = nextProcesses;
  }
  sliceAnimations(audioMutable.animations, oldDuration, range, splitFragment);
}

/** Pure helper to slice all time-dependent item attachments (processes, activeRange, controlTime, pictureInputs, masks, animations). */
export function sliceNleItemDependencies<T extends NleItem | NlePictureRigItem | NlePictureCameraItem>(
  item: T,
  oldDuration: ExactTemporalValue,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
  splitFragment?: "start" | "end",
): T {
  const copy = structuredClone(item) as MutablePictureItem | MutableAudioItem | MutablePictureRigItem | MutablePictureCameraItem;
  sliceItemDependenciesMutable(copy, oldDuration, range, splitFragment);
  return copy as unknown as T;
}

function sliceItemTime(
  located: MutableItemLocation,
  oldDuration: ExactTemporalValue,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
  splitFragment?: "start" | "end",
): void {
  if (located.medium === "picture" || located.medium === "signal") {
    const item = located.item;
    if (item.kind !== "adjust") {
      if (item.source === "composition") {
        Object.assign(item, sliceNleCompositionTime({ ...item, duration: oldDuration }, range));
      } else {
        setItemTime(item, sliceNleTimeMapping(itemTime(item), oldDuration, range));
      }
    }
    sliceItemDependenciesMutable(item, oldDuration, range, splitFragment);
    return;
  }

  if (located.medium === "rig" || located.medium === "camera") {
    sliceItemDependenciesMutable(located.item, oldDuration, range, splitFragment);
    return;
  }

  const item = located.item;
  if (item.source === "composition") {
    Object.assign(item, sliceNleCompositionTime({ ...item, duration: oldDuration }, range));
  } else {
    setItemTime(item, sliceNleTimeMapping(itemTime(item), oldDuration, range));
  }
  sliceItemDependenciesMutable(item, oldDuration, range, splitFragment);
}

function trimItem(located: MutableItemLocation, edge: "start" | "end", at: ExactTemporalValue): void {
  const { item } = located;
  const oldDuration = { ...item.duration };
  if (edge === "start") {
    const offset = subtractExactTemporalValues(at, item.start);
    sliceItemTime(located, oldDuration, { start: offset, end: oldDuration });
    item.start = { ...at };
    item.duration = subtractExactTemporalValues(oldDuration, offset);
    return;
  }
  const duration = subtractExactTemporalValues(at, item.start);
  sliceItemTime(located, oldDuration, { start: exactTemporalZero(), end: duration });
  item.duration = duration;
}

function itemEnd(item: NleTimelineItemBase): ExactTemporalValue {
  return addExactTemporalValues(item.start, item.duration);
}

/**
 * Whether a Picture or Audio Track carries persisted author configuration that prevents automatic
 * empty-track pruning (custom name, disabled/hidden state, or non-default audio routing/fader/pan/
 * automation/sends/effects).
 */
export function hasPersistedTrackConfig(track: NlePictureTrack | NleAudioTrack): boolean {
  if ((track.name !== undefined && track.name.trim().length > 0) || !track.enabled) return true;
  if (track.kind === "audio") {
    if (track.audioBus !== undefined && track.audioBus !== defaultNleAudioBusId) return true;
    if (track.gain !== undefined && track.gain !== 1) return true;
    if (track.pan !== undefined && track.pan !== 0) return true;
    if (track.animations !== undefined && Object.keys(track.animations).length > 0) return true;
    if (track.sends !== undefined && track.sends.length > 0) return true;
    if (track.processes !== undefined && track.processes.length > 0) return true;
  }
  return false;
}

/** Pure Project transformation. Open-session concurrency belongs to NleProjectService. */
export function applyNleTransaction(project: NleProject, transaction: NleTransaction): NleProject {
  assertNleProject(project);
  if (!Array.isArray(transaction.commands) || transaction.commands.length === 0) {
    throw new Error("NLE Transaction must contain at least one command.");
  }
  const next = structuredClone(project) as MutableProject;
  const occupiedPictureTracks = new Set(next.compositions.flatMap(c => allMutablePictureTracks(c.picture.tracks).filter(t => t.items.length > 0)));
  const occupiedAudioTracks = new Set(next.compositions.flatMap(c => c.audio.tracks.filter(t => t.items.length > 0)));

  for (const command of transaction.commands) {
    switch (command.kind) {
      case "project.update":
        if (command.name !== undefined) next.name = command.name;
        if (command.rootComposition !== undefined) next.rootComposition = command.rootComposition;
        if (command.editRate !== undefined) next.editRate = structuredClone(command.editRate);
        break;
      case "parameter-record.add":
        (next.parameterRecords ??= []).push(structuredClone(command.record));
        break;
      case "parameter-record.update":
      case "parameter-record.rename":
      case "parameter-record.remove": {
        const records = next.parameterRecords;
        const index = records?.findIndex(record => record.id === command.id) ?? -1;
        if (records === undefined || index < 0) throw new Error(`Unknown NLE parameter record ${command.id}.`);
        const record = records[index]!;
        if (command.kind === "parameter-record.rename") {
          records[index] = { ...record, name: command.name };
          break;
        }
        if (command.kind === "parameter-record.remove") {
          const uses = parameterRecordUseCounts(next).get(command.id) ?? 0;
          if (uses > 0) throw new Error(`NLE parameter record ${command.id} is referenced by ${uses} Items.`);
          records.splice(index, 1);
          if (records.length === 0) delete next.parameterRecords;
          break;
        }
        const nextParameters = command.parameters === undefined
          ? record.parameters
          : structuredClone(command.parameters);
        let nextAssets = record.assets;
        if (command.assets !== undefined) {
          nextAssets = command.assets === null || Object.keys(command.assets).length === 0
            ? undefined
            : structuredClone(command.assets);
        }
        const { assets: _prevAssets, ...recordBase } = record;
        records[index] = {
          ...recordBase,
          parameters: nextParameters,
          ...(nextAssets === undefined ? {} : { assets: nextAssets }),
        };
        break;
      }
      case "composition.add":
        next.compositions = insert(next.compositions, structuredClone(command.composition) as MutableComposition, command.before);
        break;
      case "composition.move": {
        const composition = mutableComposition(next, command.id);
        if (command.before === composition.id) break;
        const remaining = next.compositions.filter(candidate => candidate.id !== composition.id);
        next.compositions = insert(remaining, composition, command.before);
        break;
      }
      case "composition.update": {
        const composition = mutableComposition(next, command.id);
        if (command.name !== undefined) composition.name = command.name;
        if (command.canvas !== undefined) composition.picture.canvas = structuredClone(command.canvas);
        if (command.colorSpace !== undefined) {
          if (command.colorSpace === "srgb") delete composition.picture.colorSpace;
          else composition.picture.colorSpace = command.colorSpace;
        }
        if (command.displayTransform !== undefined) {
          if (command.displayTransform === "standard") delete composition.picture.displayTransform;
          else composition.picture.displayTransform = command.displayTransform;
        }
        break;
      }
      case "composition.remove": {
        if (command.id === next.rootComposition) {
          throw new Error(`Cannot remove root NLE Composition ${command.id}.`);
        }
        const composition = mutableComposition(next, command.id);
        next.compositions.splice(next.compositions.indexOf(composition), 1);
        break;
      }
      case "val.add": {
        const composition = mutableComposition(next, command.composition);
        composition.values = insert(composition.values ?? [], structuredClone(command.val), command.before);
        break;
      }
      case "val.replace": {
        const composition = mutableComposition(next, command.composition);
        const list = composition.values;
        const index = list?.findIndex(candidate => candidate.id === command.val.id) ?? -1;
        if (list === undefined || index < 0) {
          throw new Error(`Unknown NLE <val> channel ${command.val.id} in Composition ${composition.id}.`);
        }
        list[index] = structuredClone(command.val);
        break;
      }
      case "val.remove": {
        const composition = mutableComposition(next, command.composition);
        const list = composition.values;
        const index = list?.findIndex(candidate => candidate.id === command.id) ?? -1;
        if (list === undefined || index < 0) {
          throw new Error(`Unknown NLE <val> channel ${command.id} in Composition ${composition.id}.`);
        }
        list.splice(index, 1);
        if (list.length === 0) delete composition.values;
        break;
      }
      case "picture-track.add": {
        const composition = mutableComposition(next, command.composition);
        if (command.parentStack !== undefined && command.parentSpace !== undefined) {
          throw new Error("NLE Picture Track add cannot specify both parentStack and parentSpace.");
        }
        const container = command.parentSpace !== undefined
          ? (() => {
              const found = findMutablePictureSpaceIn(composition.picture.tracks, command.parentSpace);
              if (found === undefined) throw new Error(`Unknown NLE Picture Space: ${command.parentSpace}.`);
              return found.space.tracks;
            })()
          : command.parentStack === undefined
            ? composition.picture.tracks
            : (() => {
                const found = findMutablePictureStackIn(composition.picture.tracks, command.parentStack);
                if (found === undefined) throw new Error(`Unknown NLE Picture Stack: ${command.parentStack}.`);
                return found.stack.tracks;
              })();
        const nextList = insert(container, structuredClone(command.track) as MutablePictureTrack, command.before);
        container.splice(0, container.length, ...nextList);
        break;
      }
      case "picture-track.move": {
        const { container, track } = mutablePictureTrackLocation(next, command.id);
        if (command.before === track.id) break;
        const remaining = container.filter(candidate => candidate.id !== command.id);
        const nextList = insert(remaining, track, command.before);
        container.splice(0, container.length, ...nextList);
        break;
      }
      case "picture-track.update": {
        const fields = Object.keys(command).filter(key => !["kind", "id", "name", "enabled"].includes(key));
        if (fields.length > 0) throw new Error(`NLE Picture Track update contains unknown fields: ${fields.join(", ")}.`);
        const { track } = mutablePictureTrackLocation(next, command.id);
        if (command.name === null) delete track.name;
        else if (command.name !== undefined) track.name = command.name;
        if (command.enabled !== undefined) track.enabled = command.enabled;
        break;
      }
      case "picture-track.remove": {
        const { container, track } = mutablePictureTrackLocation(next, command.id);
        if (track.items.length > 0) throw new Error(`NLE Picture Track ${track.id} still contains Items.`);
        container.splice(container.indexOf(track), 1);
        break;
      }
      case "picture-stack.add": {
        const composition = mutableComposition(next, command.composition);
        const container = command.parentStack === undefined
          ? composition.picture.tracks
          : (() => {
              const found = findMutablePictureStackIn(composition.picture.tracks, command.parentStack);
              if (found === undefined) throw new Error(`Unknown NLE Picture Stack: ${command.parentStack}.`);
              return found.stack.tracks;
            })();
        const nextList = insert(container, structuredClone(command.stack) as MutablePictureStack, command.before);
        container.splice(0, container.length, ...nextList);
        break;
      }
      case "picture-stack.move": {
        const { container, stack } = mutablePictureStackLocation(next, command.id);
        if (command.before === stack.id) break;
        const remaining = container.filter(candidate => candidate.id !== command.id);
        const nextList = insert(remaining, stack, command.before);
        container.splice(0, container.length, ...nextList);
        break;
      }
      case "picture-stack.replace": {
        const { container, stack } = mutablePictureStackLocation(next, command.stack.id);
        container.splice(container.indexOf(stack), 1, structuredClone(command.stack) as MutablePictureStack);
        break;
      }
      case "picture-stack.remove": {
        const { container, stack } = mutablePictureStackLocation(next, command.id);
        if (stack.tracks.length > 0) throw new Error(`NLE Picture Stack ${stack.id} still contains child tracks or stacks.`);
        container.splice(container.indexOf(stack), 1);
        break;
      }
      case "picture-space.add": {
        const composition = mutableComposition(next, command.composition);
        const container = command.parentStack === undefined
          ? composition.picture.tracks
          : (() => {
              const found = findMutablePictureStackIn(composition.picture.tracks, command.parentStack);
              if (found === undefined) throw new Error(`Unknown NLE Picture Stack: ${command.parentStack}.`);
              return found.stack.tracks;
            })();
        const nextList = insert(container, structuredClone(command.space) as MutablePictureSpace, command.before);
        container.splice(0, container.length, ...nextList);
        break;
      }
      case "picture-space.move": {
        const { container, space } = mutablePictureSpaceLocation(next, command.id);
        if (command.before === space.id) break;
        const remaining = container.filter(candidate => candidate.id !== command.id);
        const nextList = insert(remaining, space, command.before);
        container.splice(0, container.length, ...nextList);
        break;
      }
      case "picture-space.replace": {
        const { container, space } = mutablePictureSpaceLocation(next, command.space.id);
        container.splice(container.indexOf(space), 1, structuredClone(command.space) as MutablePictureSpace);
        break;
      }
      case "picture-space.remove": {
        const { container, space } = mutablePictureSpaceLocation(next, command.id);
        if (space.tracks.length > 0) throw new Error(`NLE Picture Space ${space.id} still contains child tracks.`);
        if ((space.camera?.items.length ?? 0) > 0) throw new Error(`NLE Picture Space ${space.id} still contains camera shots.`);
        container.splice(container.indexOf(space), 1);
        break;
      }
      case "camera-shot.add": {
        const { space } = mutablePictureSpaceLocation(next, command.space);
        space.camera ??= { id: command.cameraTrackId ?? `${space.id}-camera`, enabled: true, items: [] };
        space.camera.items = insert(space.camera.items, structuredClone(command.item) as MutablePictureCameraItem, command.before);
        break;
      }
      case "camera-shot.replace": {
        const located = mutableItem(next, command.item.id);
        if (located.medium !== "camera") throw new Error(`NLE Item ${command.item.id} is not a Camera Shot.`);
        located.track.items.splice(located.track.items.indexOf(located.item), 1, structuredClone(command.item) as MutablePictureCameraItem);
        break;
      }
      case "picture-stack-process.add": {
        const processes = mutablePictureStackProcesses(next, command.stack);
        const added = insert(processes, structuredClone(command.process), command.before);
        processes.splice(0, processes.length, ...added);
        break;
      }
      case "picture-stack-process.move": {
        const processes = mutablePictureStackProcesses(next, command.stack);
        const process = processes.find(candidate => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Picture Stack Process: ${command.id}.`);
        if (command.before === process.id) break;
        const moved = insert(processes.filter(candidate => candidate.id !== command.id), process, command.before);
        processes.splice(0, processes.length, ...moved);
        break;
      }
      case "picture-stack-process.replace": {
        const processes = mutablePictureStackProcesses(next, command.stack);
        const index = processes.findIndex(candidate => candidate.id === command.process.id);
        if (index < 0) throw new Error(`Unknown NLE Picture Stack Process: ${command.process.id}.`);
        processes.splice(index, 1, structuredClone(command.process));
        break;
      }
      case "picture-stack-process.retime": {
        const processes = mutablePictureStackProcesses(next, command.stack);
        const process = processes.find(candidate => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Picture Stack Process: ${command.id}.`);
        if (command.controlTime === undefined) delete (process as { controlTime?: unknown }).controlTime;
        else (process as { controlTime?: NleProcessControlTime }).controlTime = structuredClone(command.controlTime);
        break;
      }
      case "picture-stack-process.remove": {
        const { stack } = mutablePictureStackLocation(next, command.stack);
        if (!stack.isolate) throw new Error(`NLE Picture Stack ${command.stack} is not isolated.`);
        const processes = stack.processes ?? [];
        const index = processes.findIndex(candidate => candidate.id === command.id);
        if (index < 0) throw new Error(`Unknown NLE Picture Stack Process: ${command.id}.`);
        processes.splice(index, 1);
        if (processes.length === 0) delete stack.processes;
        break;
      }
      case "picture-signal.add": {
        const composition = mutableComposition(next, command.composition);
        const existing = composition.picture.signals ?? [];
        composition.picture.signals = insert(
          existing,
          structuredClone(command.signal) as MutablePictureSignalTrack,
          command.before,
        );
        break;
      }
      case "picture-signal.move": {
        const { composition, signal } = mutablePictureSignalLocation(next, command.id);
        if (command.before === signal.id) break;
        const remaining = (composition.picture.signals ?? []).filter(candidate => candidate.id !== command.id);
        composition.picture.signals = insert(remaining, signal, command.before);
        break;
      }
      case "picture-signal.update": {
        const fields = Object.keys(command).filter(key => !["kind", "id", "name", "enabled"].includes(key));
        if (fields.length > 0) throw new Error(`NLE Picture Signal Track update contains unknown fields: ${fields.join(", ")}.`);
        const { signal } = mutablePictureSignalLocation(next, command.id);
        if (command.name === null) delete signal.name;
        else if (command.name !== undefined) signal.name = command.name;
        if (command.enabled !== undefined) signal.enabled = command.enabled;
        break;
      }
      case "picture-signal.remove": {
        const { composition, signal } = mutablePictureSignalLocation(next, command.id);
        if (signal.items.length > 0) throw new Error(`NLE Picture Signal Track ${signal.id} still contains Items.`);
        const signals = composition.picture.signals ?? [];
        signals.splice(signals.indexOf(signal), 1);
        if (signals.length === 0) delete composition.picture.signals;
        break;
      }
      case "picture-rig.add": {
        const composition = mutableComposition(next, command.composition);
        const existing = composition.picture.rigs ?? [];
        composition.picture.rigs = insert(
          existing,
          structuredClone(command.rig) as MutablePictureRigTrack,
          command.before,
        );
        break;
      }
      case "picture-rig.move": {
        const { composition, rig } = mutablePictureRigLocation(next, command.id);
        if (command.before === rig.id) break;
        const remaining = (composition.picture.rigs ?? []).filter(candidate => candidate.id !== command.id);
        composition.picture.rigs = insert(remaining, rig, command.before);
        break;
      }
      case "picture-rig.update": {
        const fields = Object.keys(command).filter(key => !["kind", "id", "name", "enabled"].includes(key));
        if (fields.length > 0) throw new Error(`NLE Picture Rig Track update contains unknown fields: ${fields.join(", ")}.`);
        const { rig } = mutablePictureRigLocation(next, command.id);
        if (command.name === null) delete rig.name;
        else if (command.name !== undefined) rig.name = command.name;
        if (command.enabled !== undefined) rig.enabled = command.enabled;
        break;
      }
      case "picture-rig.remove": {
        const { composition, rig } = mutablePictureRigLocation(next, command.id);
        if (rig.items.length > 0) throw new Error(`NLE Picture Rig Track ${rig.id} still contains Items.`);
        const rigs = composition.picture.rigs ?? [];
        rigs.splice(rigs.indexOf(rig), 1);
        if (rigs.length === 0) delete composition.picture.rigs;
        break;
      }
      case "rig-item.add": {
        const { rig } = mutablePictureRigLocation(next, command.rig);
        rig.items = insert(rig.items, structuredClone(command.item) as MutablePictureRigItem, command.before);
        break;
      }
      case "rig-item.replace": {
        const located = mutableItem(next, command.item.id);
        if (located.medium !== "rig") throw new Error(`NLE Item ${command.item.id} is not a Picture Rig Item.`);
        located.track.items.splice(located.track.items.indexOf(located.item), 1, structuredClone(command.item) as MutablePictureRigItem);
        break;
      }
      case "audio-track.add": {
        const composition = mutableComposition(next, command.composition);
        composition.audio.tracks = insert(
          composition.audio.tracks,
          structuredClone(command.track) as MutableAudioTrack,
          command.before,
        );
        break;
      }
      case "audio-track.move": {
        const { composition, track } = mutableAudioTrackLocation(next, command.id);
        if (command.before === track.id) break;
        const remaining = composition.audio.tracks.filter(candidate => candidate.id !== command.id);
        composition.audio.tracks = insert(remaining, track, command.before);
        break;
      }
      case "audio-track.update": {
        const fields = Object.keys(command).filter(key => !["kind", "id", "name", "enabled", "audioBus", "gain", "pan", "animations", "sends"].includes(key));
        if (fields.length > 0) throw new Error(`NLE Audio Track update contains unknown fields: ${fields.join(", ")}.`);
        const { track } = mutableAudioTrackLocation(next, command.id);
        if (command.name === null) delete track.name;
        else if (command.name !== undefined) track.name = command.name;
        if (command.enabled !== undefined) track.enabled = command.enabled;
        if (command.audioBus === null) delete track.audioBus;
        else if (command.audioBus !== undefined) track.audioBus = command.audioBus;
        if (command.gain === null || command.gain === 1) delete track.gain;
        else if (command.gain !== undefined) track.gain = command.gain;
        if (command.pan === null || command.pan === 0) delete track.pan;
        else if (command.pan !== undefined) track.pan = command.pan;
        if (command.animations === null || (command.animations !== undefined && Object.keys(command.animations).length === 0)) {
          delete track.animations;
        } else if (command.animations !== undefined) {
          track.animations = structuredClone(command.animations);
        }
        if (command.sends === null || (command.sends !== undefined && command.sends.length === 0)) delete track.sends;
        else if (command.sends !== undefined) track.sends = structuredClone(command.sends) as NleAudioSend[];
        break;
      }
      case "audio-track.remove": {
        const { composition, track } = mutableAudioTrackLocation(next, command.id);
        if (track.items.length > 0) throw new Error(`NLE Audio Track ${track.id} still contains Items.`);
        composition.audio.tracks.splice(composition.audio.tracks.indexOf(track), 1);
        break;
      }
      case "audio-track-process.add": {
        const processes = mutableAudioTrackProcesses(next, command.track);
        const added = insert(processes, structuredClone(command.process), command.before);
        processes.splice(0, processes.length, ...added);
        break;
      }
      case "audio-track-process.move": {
        const processes = mutableAudioTrackProcesses(next, command.track);
        const process = processes.find(candidate => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Audio Track Process: ${command.id}.`);
        if (command.before === process.id) break;
        const moved = insert(processes.filter(candidate => candidate.id !== command.id), process, command.before);
        processes.splice(0, processes.length, ...moved);
        break;
      }
      case "audio-track-process.replace": {
        const processes = mutableAudioTrackProcesses(next, command.track);
        const index = processes.findIndex(candidate => candidate.id === command.process.id);
        if (index < 0) throw new Error(`Unknown NLE Audio Track Process: ${command.process.id}.`);
        processes.splice(index, 1, structuredClone(command.process));
        break;
      }
      case "audio-track-process.retime": {
        const processes = mutableAudioTrackProcesses(next, command.track);
        const process = processes.find(candidate => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Audio Track Process: ${command.id}.`);
        if (command.controlTime === undefined) delete (process as { controlTime?: unknown }).controlTime;
        else (process as { controlTime?: NleProcessControlTime }).controlTime = structuredClone(command.controlTime);
        break;
      }
      case "audio-track-process.remove": {
        const { track } = mutableAudioTrackLocation(next, command.track);
        const processes = track.processes ?? [];
        const index = processes.findIndex(candidate => candidate.id === command.id);
        if (index < 0) throw new Error(`Unknown NLE Audio Track Process: ${command.id}.`);
        processes.splice(index, 1);
        if (processes.length === 0) delete track.processes;
        break;
      }
      case "audio-bus.add": {
        const composition = mutableComposition(next, command.composition);
        composition.audio.buses = insert(composition.audio.buses, structuredClone(command.bus), command.before);
        break;
      }
      case "audio-bus.replace": {
        const composition = mutableComposition(next, command.composition);
        const index = composition.audio.buses.findIndex(candidate => candidate.id === command.bus.id);
        if (index < 0) throw new Error(`Unknown NLE Audio Bus ${command.bus.id} in Composition ${composition.id}.`);
        composition.audio.buses[index] = structuredClone(command.bus);
        break;
      }
      case "audio-bus.remove": {
        const composition = mutableComposition(next, command.composition);
        const index = composition.audio.buses.findIndex(candidate => candidate.id === command.id);
        if (index < 0) throw new Error(`Unknown NLE Audio Bus ${command.id} in Composition ${composition.id}.`);
        composition.audio.buses.splice(index, 1);
        break;
      }
      case "picture-item.add": {
        const target = mutableTrackLocation(next, command.track);
        if (target.medium === "picture") {
          target.track.items = insert(target.track.items, structuredClone(command.item) as MutablePictureItem, command.before);
        } else if (target.medium === "signal") {
          if (command.item.kind !== "present") {
            throw new Error(`NLE Signal Track ${target.track.id} only accepts Picture Present Items.`);
          }
          target.track.items = insert(target.track.items, structuredClone(command.item) as MutablePictureSignalTrack["items"][number], command.before);
        } else {
          throw new Error(`Unknown NLE Picture Track: ${command.track}.`);
        }
        break;
      }
      case "picture-item.replace": {
        const located = mutableItem(next, command.item.id);
        if (located.medium === "picture") {
          located.track.items.splice(located.track.items.indexOf(located.item), 1, structuredClone(command.item) as MutablePictureItem);
        } else if (located.medium === "signal") {
          if (command.item.kind !== "present") {
            throw new Error(`NLE Signal Track ${located.track.id} only accepts Picture Present Items.`);
          }
          located.track.items.splice(located.track.items.indexOf(located.item), 1, structuredClone(command.item) as MutablePictureSignalTrack["items"][number]);
        } else {
          throw new Error(`NLE Item ${command.item.id} is not a Picture Item.`);
        }
        break;
      }
      case "audio-item.add": {
        const { track } = mutableAudioTrackLocation(next, command.track);
        track.items = insert(track.items, structuredClone(command.item) as MutableAudioItem, command.before);
        break;
      }
      case "audio-item.replace": {
        const located = mutableItem(next, command.item.id);
        if (located.medium !== "audio") throw new Error(`NLE Item ${command.item.id} is not an Audio Item.`);
        located.track.items.splice(located.track.items.indexOf(located.item), 1, structuredClone(command.item) as MutableAudioItem);
        break;
      }
      case "item.update": {
        const { item } = mutableItem(next, command.id);
        if (command.name === null) delete item.name;
        else if (command.name !== undefined) item.name = command.name;
        if (command.enabled !== undefined) item.enabled = command.enabled;
        break;
      }
      case "item.move": {
        assertExactTemporalValue(command.delta, "NLE Item move delta");
        const ids = [...new Set<string>(command.ids)];
        if (ids.length === 0) throw new Error("NLE Item move requires at least one Item.");
        const selected = new Set(ids);
        assertCompleteGroupMove(next, selected);
        const destinations = new Map<string, MutableTrackLocation>();
        for (const destination of command.destinations ?? []) {
          if (!selected.has(destination.item)) {
            throw new Error(`NLE Item move destination references unselected Item ${destination.item}.`);
          }
          if (destinations.has(destination.item)) {
            throw new Error(`NLE Item move repeats destination for Item ${destination.item}.`);
          }
          destinations.set(destination.item, mutableTrackLocation(next, destination.track));
        }
        for (const id of ids) {
          const located = mutableItem(next, id);
          located.item.start = addExactTemporalValues(located.item.start, command.delta);
          const destination = destinations.get(id);
          if (destination !== undefined && destination.track.id !== located.track.id) {
            if (destination.composition.id !== located.composition.id) {
              throw new Error(`NLE Item ${id} cannot move across Compositions.`);
            }
            if (located.medium === "picture") {
              if (destination.medium === "picture") {
                located.track.items = located.track.items.filter(candidate => candidate.id !== id);
                destination.track.items.push(located.item);
              } else if (destination.medium === "signal" && located.item.kind === "present") {
                located.track.items = located.track.items.filter(candidate => candidate.id !== id);
                destination.track.items.push(located.item as MutablePictureSignalTrack["items"][number]);
              } else {
                throw new Error(`NLE Picture Item ${id} requires a compatible Picture Track.`);
              }
            } else if (located.medium === "signal") {
              if (destination.medium === "signal") {
                located.track.items = located.track.items.filter(candidate => candidate.id !== id);
                destination.track.items.push(located.item);
              } else if (destination.medium === "picture") {
                located.track.items = located.track.items.filter(candidate => candidate.id !== id);
                destination.track.items.push(located.item);
              } else {
                throw new Error(`NLE Signal Item ${id} requires a Picture or Signal Track.`);
              }
            } else if (located.medium === "rig") {
              if (destination.medium !== "rig") {
                throw new Error(`NLE Rig Item ${id} requires a Picture Rig Track.`);
              }
              located.track.items = located.track.items.filter(candidate => candidate.id !== id);
              destination.track.items.push(located.item);
            } else if (located.medium === "camera") {
              if (destination.medium !== "camera") {
                throw new Error(`NLE Camera Shot ${id} requires a Picture Camera Track.`);
              }
              located.track.items = located.track.items.filter(candidate => candidate.id !== id);
              destination.track.items.push(located.item);
            } else {
              if (destination.medium !== "audio") {
                throw new Error(`NLE Audio Item ${id} requires an Audio Track.`);
              }
              located.track.items = located.track.items.filter(candidate => candidate.id !== id);
              destination.track.items.push(located.item);
            }
          }
        }
        break;
      }
      case "item.trim": {
        assertExactTemporalValue(command.at, "NLE Item trim position");
        trimItem(mutableItem(next, command.id), command.edge, command.at);
        break;
      }
      case "item.slip": {
        assertExactTemporalValue(command.delta, "NLE Item slip delta");
        const located = mutableItem(next, command.id);
        if (located.medium === "rig" || located.medium === "camera") {
          throw new Error(`NLE ${located.medium === "rig" ? "Rig Item" : "Camera Shot"} ${located.item.id} has no source time.`);
        }
        const { item } = located;
        if (compareExactTemporalValues(command.delta, exactTemporalZero()) === 0) break;
        const time = item.kind === "present" && item.source === "composition" ? nleVisibleCompositionTime(item) : itemTime(item);
        setItemTime(item, shiftNleTimeMapping(time, item.duration, command.delta));
        break;
      }
      case "item.retime": {
        const located = mutableItem(next, command.id);
        if (located.medium === "rig" || located.medium === "camera") {
          throw new Error(`NLE ${located.medium === "rig" ? "Rig Item" : "Camera Shot"} ${located.item.id} has no source time.`);
        }
        const { item } = located;
        const oldDuration = structuredClone(item.duration);
        if (command.duration !== undefined) {
          assertExactTemporalValue(command.duration, "NLE Item retime duration");
          const nextDuration = structuredClone(command.duration);
          if (compareExactTemporalValues(nextDuration, oldDuration) !== 0) {
            sliceItemDependenciesMutable(item, oldDuration, { start: exactTemporalZero(), end: nextDuration });
          }
          item.duration = nextDuration;
        }
        setItemTime(item, structuredClone(command.time));
        break;
      }
      case "item.roll": {
        if (command.left === command.right) throw new Error("NLE roll Items must be distinct.");
        assertExactTemporalValue(command.at, "NLE roll boundary");
        const left = mutableItem(next, command.left);
        const right = mutableItem(next, command.right);
        if (left.track.id !== right.track.id) {
          throw new Error("NLE roll Items must belong to the same Track.");
        }
        const previousBoundary = itemEnd(left.item);
        if (compareExactTemporalValues(previousBoundary, right.item.start) !== 0) {
          throw new Error("NLE roll Items must share one Programme boundary.");
        }
        const rightEnd = itemEnd(right.item);
        if (compareExactTemporalValues(command.at, left.item.start) <= 0
          || compareExactTemporalValues(command.at, rightEnd) >= 0) {
          throw new Error("NLE roll boundary must remain inside both outer Item edges.");
        }
        const leftDuration = subtractExactTemporalValues(command.at, left.item.start);
        const rightDuration = subtractExactTemporalValues(rightEnd, command.at);
        const leftOldDuration = structuredClone(left.item.duration);
        const rightOldDuration = structuredClone(right.item.duration);
        const delta = subtractExactTemporalValues(command.at, previousBoundary);
        sliceItemTime(left, leftOldDuration, { start: exactTemporalZero(), end: leftDuration });
        sliceItemTime(right, rightOldDuration, { start: delta, end: rightOldDuration });
        left.item.duration = leftDuration;
        right.item.start = structuredClone(command.at);
        right.item.duration = rightDuration;
        break;
      }
      case "item.ripple-trim": {
        assertExactTemporalValue(command.at, "NLE ripple-trim position");
        const targetLocation = mutableItem(next, command.id);
        const scope = new Set<string>();
        for (const id of command.scope) {
          if (id === command.id) throw new Error("NLE ripple-trim scope cannot contain its target Item.");
          if (scope.has(id)) throw new Error(`NLE ripple-trim scope repeats Item ${id}.`);
          const scoped = mutableItem(next, id);
          if (scoped.composition.id !== targetLocation.composition.id) {
            throw new Error(`NLE ripple-trim scope Item ${id} must belong to Composition ${targetLocation.composition.id}.`);
          }
          scope.add(id);
        }
        const target = targetLocation.item;
        const before = command.edge === "start" ? target.start : itemEnd(target);
        trimItem(targetLocation, command.edge, command.at);
        const after = command.edge === "start" ? target.start : itemEnd(target);
        const delta = subtractExactTemporalValues(after, before);
        if (compareExactTemporalValues(after, before) !== 0) assertCompleteGroupMove(next, scope);
        for (const id of scope) {
          const item = mutableItem(next, id).item;
          item.start = addExactTemporalValues(item.start, delta);
        }
        break;
      }
      case "item.split": {
        assertExactTemporalValue(command.at, "NLE Item split position");
        const located = mutableItem(next, command.id);
        const { composition, item } = located;
        const offset = subtractExactTemporalValues(command.at, item.start);
        const oldDuration = structuredClone(item.duration);
        if (compareExactTemporalValues(offset, exactTemporalZero()) <= 0
          || compareExactTemporalValues(offset, oldDuration) >= 0) {
          throw new Error("NLE split must lie inside the Item.");
        }
        if (located.medium !== "rig" && located.medium !== "camera") {
          const blocker = nleSplitTransitionBlocker(composition, located.item, command.at);
          if (blocker !== undefined) throw new Error(`NLE split intersects ${located.medium === "audio" ? "Crossfade" : "Transition"} ${blocker.id} on Item ${item.id}.`);
        }
        if (located.medium === "picture") {
          const right = structuredClone(located.item) as MutablePictureItem;
          (right as { id: string }).id = command.rightId;
          right.start = structuredClone(command.at);
          right.duration = subtractExactTemporalValues(oldDuration, offset);
          sliceItemTime({ medium: "picture", composition, track: located.track, item: right }, oldDuration, { start: offset, end: oldDuration }, "end");
          located.item.duration = offset;
          sliceItemTime(located, oldDuration, { start: exactTemporalZero(), end: offset }, "start");
          located.track.items.splice(located.track.items.indexOf(located.item) + 1, 0, right);
          composition.picture.transitions = composition.picture.transitions.map(value =>
            value.outgoing === item.id ? { ...value, outgoing: right.id } : value);
        } else if (located.medium === "signal") {
          const right = structuredClone(located.item) as MutablePictureSignalTrack["items"][number];
          (right as { id: string }).id = command.rightId;
          right.start = structuredClone(command.at);
          right.duration = subtractExactTemporalValues(oldDuration, offset);
          sliceItemTime({ medium: "signal", composition, track: located.track, item: right }, oldDuration, { start: offset, end: oldDuration }, "end");
          located.item.duration = offset;
          sliceItemTime(located, oldDuration, { start: exactTemporalZero(), end: offset }, "start");
          located.track.items.splice(located.track.items.indexOf(located.item) + 1, 0, right);
          composition.picture.transitions = composition.picture.transitions.map(value =>
            value.outgoing === item.id ? { ...value, outgoing: right.id } : value);
        } else if (located.medium === "rig") {
          const right = structuredClone(located.item) as MutablePictureRigItem;
          (right as { id: string }).id = command.rightId;
          right.start = structuredClone(command.at);
          right.duration = subtractExactTemporalValues(oldDuration, offset);
          sliceItemTime({ medium: "rig", composition, track: located.track, item: right }, oldDuration, { start: offset, end: oldDuration }, "end");
          located.item.duration = offset;
          sliceItemTime(located, oldDuration, { start: exactTemporalZero(), end: offset }, "start");
          located.track.items.splice(located.track.items.indexOf(located.item) + 1, 0, right);
        } else if (located.medium === "camera") {
          const right = structuredClone(located.item) as MutablePictureCameraItem;
          (right as { id: string }).id = command.rightId;
          right.start = structuredClone(command.at);
          right.duration = subtractExactTemporalValues(oldDuration, offset);
          sliceItemTime({ medium: "camera", composition, space: located.space, track: located.track, item: right }, oldDuration, { start: offset, end: oldDuration }, "end");
          located.item.duration = offset;
          sliceItemTime(located, oldDuration, { start: exactTemporalZero(), end: offset }, "start");
          located.track.items.splice(located.track.items.indexOf(located.item) + 1, 0, right);
        } else {
          const right = structuredClone(located.item) as MutableAudioItem;
          (right as { id: string }).id = command.rightId;
          right.start = structuredClone(command.at);
          right.duration = subtractExactTemporalValues(oldDuration, offset);
          sliceItemTime({ medium: "audio", composition, track: located.track, item: right }, oldDuration, { start: offset, end: oldDuration }, "end");
          located.item.duration = offset;
          sliceItemTime(located, oldDuration, { start: exactTemporalZero(), end: offset }, "start");
          located.track.items.splice(located.track.items.indexOf(located.item) + 1, 0, right);
          composition.audio.crossfades = composition.audio.crossfades.map(value =>
            value.outgoing === item.id ? { ...value, outgoing: right.id } : value);
        }
        if (command.rightGroupId !== undefined) {
          const existingIndex = composition.groups.findIndex(group => group.id === command.rightGroupId);
          if (existingIndex >= 0) {
            const existing = composition.groups[existingIndex]!;
            composition.groups[existingIndex] = { ...existing, items: [...existing.items, command.rightId] };
          } else {
            composition.groups.push({ id: command.rightGroupId, items: [command.rightId] });
          }
        }
        break;
      }
      case "item.remove": {
        const ids = new Set<string>(command.ids);
        if (ids.size === 0) throw new Error("NLE Item remove requires at least one Item.");
        const affected = new Set<MutableComposition>();
        for (const id of ids) {
          const located = mutableItem(next, id);
          affected.add(located.composition);
          if (located.medium === "picture") {
            located.track.items.splice(located.track.items.indexOf(located.item), 1);
          } else if (located.medium === "signal") {
            located.track.items.splice(located.track.items.indexOf(located.item), 1);
          } else if (located.medium === "rig") {
            located.track.items.splice(located.track.items.indexOf(located.item), 1);
          } else if (located.medium === "camera") {
            located.track.items.splice(located.track.items.indexOf(located.item), 1);
          } else {
            located.track.items.splice(located.track.items.indexOf(located.item), 1);
          }
        }
        for (const composition of affected) {
          composition.groups = composition.groups.flatMap(group => removeGroupMembers(group, ids));
        }
        break;
      }
      case "picture-process.add": {
        const processes = mutablePictureItemProcesses(next, command.item);
        const added = insert(processes, structuredClone(command.process), command.before);
        processes.splice(0, processes.length, ...added);
        break;
      }
      case "picture-process.move": {
        const processes = mutablePictureItemProcesses(next, command.item);
        const process = processes.find(candidate => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Picture Process: ${command.id}.`);
        if (command.before === process.id) break;
        const moved = insert(processes.filter(candidate => candidate.id !== command.id), process, command.before);
        processes.splice(0, processes.length, ...moved);
        break;
      }
      case "picture-process.replace": {
        const processes = mutablePictureItemProcesses(next, command.item);
        const index = processes.findIndex(candidate => candidate.id === command.process.id);
        if (index < 0) throw new Error(`Unknown NLE Picture Process: ${command.process.id}.`);
        processes.splice(index, 1, structuredClone(command.process));
        break;
      }
      case "picture-process.retime": {
        const processes = mutablePictureItemProcesses(next, command.item);
        const process = processes.find(candidate => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Picture Process: ${command.id}.`);
        if (command.controlTime === undefined) delete (process as { controlTime?: unknown }).controlTime;
        else (process as { controlTime?: NleProcessControlTime }).controlTime = structuredClone(command.controlTime);
        break;
      }
      case "picture-process.remove": {
        const processes = mutablePictureItemProcesses(next, command.item);
        const index = processes.findIndex(candidate => candidate.id === command.id);
        if (index < 0) throw new Error(`Unknown NLE Picture Process: ${command.id}.`);
        processes.splice(index, 1);
        if (processes.length === 0) {
          const located = mutableItem(next, command.item);
          if ((located.medium === "picture" || located.medium === "signal") && located.item.kind === "present") {
            delete (located.item.picture as { processes?: unknown }).processes;
          }
        }
        break;
      }
      case "audio-item-process.add": {
        const processes = mutableAudioItemProcesses(next, command.item);
        const added = insert(processes, structuredClone(command.process), command.before);
        processes.splice(0, processes.length, ...added);
        break;
      }
      case "audio-item-process.move": {
        const processes = mutableAudioItemProcesses(next, command.item);
        const process = processes.find(candidate => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Audio Process: ${command.id}.`);
        if (command.before === process.id) break;
        const moved = insert(processes.filter(candidate => candidate.id !== command.id), process, command.before);
        processes.splice(0, processes.length, ...moved);
        break;
      }
      case "audio-item-process.replace": {
        const processes = mutableAudioItemProcesses(next, command.item);
        const index = processes.findIndex(candidate => candidate.id === command.process.id);
        if (index < 0) throw new Error(`Unknown NLE Audio Process: ${command.process.id}.`);
        processes.splice(index, 1, structuredClone(command.process));
        break;
      }
      case "audio-item-process.retime": {
        const processes = mutableAudioItemProcesses(next, command.item);
        const process = processes.find(candidate => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Audio Process: ${command.id}.`);
        if (command.controlTime === undefined) delete (process as { controlTime?: unknown }).controlTime;
        else (process as { controlTime?: NleProcessControlTime }).controlTime = structuredClone(command.controlTime);
        break;
      }
      case "audio-item-process.remove": {
        const processes = mutableAudioItemProcesses(next, command.item);
        const index = processes.findIndex(candidate => candidate.id === command.id);
        if (index < 0) throw new Error(`Unknown NLE Audio Process: ${command.id}.`);
        processes.splice(index, 1);
        if (processes.length === 0) {
          const located = mutableItem(next, command.item);
          if (located.medium === "audio") delete (located.item as { processes?: unknown }).processes;
        }
        break;
      }
      case "picture-transition.add":
        mutableComposition(next, command.composition).picture.transitions.push(structuredClone(command.transition));
        break;
      case "picture-transition.replace": {
        const composition = next.compositions.find(candidate =>
          candidate.picture.transitions.some(value => value.id === command.transition.id));
        if (composition === undefined) throw new Error(`Unknown NLE Transition: ${command.transition.id}.`);
        const index = composition.picture.transitions.findIndex(value => value.id === command.transition.id);
        composition.picture.transitions.splice(index, 1, structuredClone(command.transition));
        break;
      }
      case "picture-transition.remove": {
        const composition = next.compositions.find(candidate =>
          candidate.picture.transitions.some(value => value.id === command.id));
        if (composition === undefined) throw new Error(`Unknown NLE Transition: ${command.id}.`);
        const index = composition.picture.transitions.findIndex(value => value.id === command.id);
        composition.picture.transitions.splice(index, 1);
        break;
      }
      case "audio-crossfade.add":
        mutableComposition(next, command.composition).audio.crossfades.push(structuredClone(command.crossfade));
        break;
      case "audio-crossfade.replace": {
        const composition = next.compositions.find(candidate =>
          candidate.audio.crossfades.some(value => value.id === command.crossfade.id));
        if (composition === undefined) throw new Error(`Unknown NLE Audio Crossfade: ${command.crossfade.id}.`);
        const index = composition.audio.crossfades.findIndex(value => value.id === command.crossfade.id);
        composition.audio.crossfades.splice(index, 1, structuredClone(command.crossfade));
        break;
      }
      case "audio-crossfade.remove": {
        const composition = next.compositions.find(candidate =>
          candidate.audio.crossfades.some(value => value.id === command.id));
        if (composition === undefined) throw new Error(`Unknown NLE Audio Crossfade: ${command.id}.`);
        const index = composition.audio.crossfades.findIndex(value => value.id === command.id);
        composition.audio.crossfades.splice(index, 1);
        break;
      }
      case "group.add":
        mutableComposition(next, command.composition).groups.push(structuredClone(command.group));
        break;
      case "group.link": {
        const composition = mutableComposition(next, command.composition);
        const requested = command.group.items;
        const items = new Set<string>(Array.isArray(requested) ? requested : []);
        if (items.size < 2 || items.size !== requested.length) {
          throw new Error("NLE Group link requires at least two distinct Items.");
        }
        const affected = composition.groups.filter(group => group.items.some(item => items.has(item)));
        for (const group of affected) {
          if (!group.items.every(item => items.has(item))) {
            throw new Error(`NLE Group link requires all members of Group ${group.id}.`);
          }
        }
        const existing = affected.length === 1 ? affected[0] : undefined;
        if (existing !== undefined) {
          composition.groups[composition.groups.indexOf(existing)] = { ...existing, items: [...items] };
        } else {
          composition.groups = composition.groups.filter(group => !affected.includes(group));
          composition.groups.push(structuredClone(command.group));
        }
        break;
      }
      case "group.replace":
      case "group.remove":
      case "group.unlink": {
        const { groups } = mutableComposition(next, command.composition);
        const id = command.kind === "group.replace" ? command.group.id : command.id;
        const index = groups.findIndex(group => group.id === id);
        if (index < 0) throw new Error(`Unknown NLE Group: ${id}.`);
        const group = groups[index]!;
        if (command.kind === "group.unlink") {
          const requested = command.items;
          const items = new Set<string>(Array.isArray(requested) ? requested : []);
          if (items.size === 0 || items.size !== requested.length || [...items].some(item => !group.items.includes(item))) {
            throw new Error(`NLE Group unlink requires distinct members of Group ${id}.`);
          }
          groups.splice(index, 1, ...removeGroupMembers(group, items));
        } else if (command.kind === "group.replace") groups[index] = structuredClone(command.group);
        else groups.splice(index, 1);
        break;
      }
      default:
        throw new Error(`Unknown NLE command: ${String((command as { readonly kind?: unknown }).kind)}.`);
    }
  }
  const pruneEmptyPictureTracks = (layers: MutablePictureLayer[]): MutablePictureLayer[] =>
    layers.flatMap((layer): MutablePictureLayer[] => {
      if (isMutablePictureStack(layer)) {
        layer.tracks = pruneEmptyPictureTracks(layer.tracks);
        return [layer];
      }
      if (isMutablePictureSpace(layer)) {
        layer.tracks = layer.tracks.filter(
          track => track.items.length > 0 || !occupiedPictureTracks.has(track) || hasPersistedTrackConfig(track),
        );
        return [layer];
      }
      return layer.items.length > 0 || !occupiedPictureTracks.has(layer) || hasPersistedTrackConfig(layer) ? [layer] : [];
    });
  for (const composition of next.compositions) {
    composition.picture.tracks = pruneEmptyPictureTracks(composition.picture.tracks);
    const retainedAudio = composition.audio.tracks.filter(
      track => track.items.length > 0 || !occupiedAudioTracks.has(track) || hasPersistedTrackConfig(track),
    );
    if (retainedAudio.length !== composition.audio.tracks.length) composition.audio.tracks = retainedAudio;
  }
  assertNleProject(next);
  return recordNleProjectTransaction(project, structuredClone(next), transaction.commands);
}
