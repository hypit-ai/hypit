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
import { resolveNleProcessTime, sliceNleActiveRange, sliceNleProcessTime } from "./process-time.js";
import { nleVisibleCompositionTime, shiftNleTimeMapping, sliceNleCompositionTime, sliceNleTimeMapping } from "./source-time.js";
import type {
  NleAudioAnimations,
  NleAudioBus,
  NleAudioSend,
  NleCanvas,
  NleComposition,
  NleEditGroup,
  NleItem,
  NleMatte,
  NlePictureTrackRole,
  NleProcess,
  NleProcessControlTime,
  NlePresentItem,
  NleParameterRecord,
  NleProject,
  NleTimeMapping,
  NleTrack,
  NleTransition,
} from "./types.js";

export type NleCommand =
  | { readonly kind: "project.update"; readonly name?: string; readonly rootComposition?: string; readonly editRate?: TemporalRate }
  | { readonly kind: "parameter-record.add"; readonly record: NleParameterRecord }
  | { readonly kind: "parameter-record.update"; readonly id: string; readonly parameters: NleParameterRecord["parameters"] }
  | { readonly kind: "parameter-record.rename"; readonly id: string; readonly name: string }
  | { readonly kind: "parameter-record.remove"; readonly id: string }
  | { readonly kind: "composition.add"; readonly composition: NleComposition; readonly before?: string }
  | { readonly kind: "composition.move"; readonly id: string; readonly before?: string }
  | {
      readonly kind: "composition.update";
      readonly id: string;
      readonly name?: string;
      readonly canvas?: NleCanvas;
    }
  | { readonly kind: "composition.remove"; readonly id: string }
  | { readonly kind: "track.add"; readonly composition: string; readonly track: NleTrack; readonly before?: string }
  | { readonly kind: "track.move"; readonly id: string; readonly before?: string }
  | {
      readonly kind: "track.update";
      readonly id: string;
      readonly name?: string | null;
      readonly enabled?: boolean;
      readonly audioBus?: string | null;
      readonly gain?: number | null;
      readonly pan?: number | null;
      readonly animations?: NleAudioAnimations | null;
      readonly sends?: readonly NleAudioSend[] | null;
    }
  | { readonly kind: "track.remove"; readonly id: string }
  | { readonly kind: "track-process.add"; readonly track: string; readonly process: NleProcess; readonly before?: string }
  | { readonly kind: "track-process.move"; readonly track: string; readonly id: string; readonly before?: string }
  | { readonly kind: "track-process.replace"; readonly track: string; readonly process: NleProcess }
  | { readonly kind: "track-process.retime"; readonly track: string; readonly id: string; readonly controlTime: NleProcessControlTime | undefined }
  | { readonly kind: "track-process.remove"; readonly track: string; readonly id: string }
  | { readonly kind: "audio-bus.add"; readonly composition: string; readonly bus: NleAudioBus; readonly before?: string }
  | { readonly kind: "audio-bus.replace"; readonly composition: string; readonly bus: NleAudioBus }
  | { readonly kind: "audio-bus.remove"; readonly composition: string; readonly id: string }
  | { readonly kind: "item.add"; readonly track: string; readonly item: NleItem; readonly before?: string }
  | {
      readonly kind: "item.update";
      readonly id: string;
      readonly name?: string | null;
      readonly enabled?: boolean;
    }
  | {
      readonly kind: "item.move";
      readonly ids: readonly string[];
      readonly delta: ExactTemporalValue;
      readonly destinations?: readonly { readonly item: string; readonly track: string }[];
    }
  | {
      readonly kind: "item.trim";
      readonly id: string;
      readonly edge: "start" | "end";
      readonly at: ExactTemporalValue;
    }
  | { readonly kind: "item.slip"; readonly id: string; readonly delta: ExactTemporalValue }
  | {
      readonly kind: "item.retime";
      readonly id: string;
      readonly time: NleTimeMapping;
      readonly duration?: ExactTemporalValue;
    }
  | {
      readonly kind: "item.roll";
      readonly left: string;
      readonly right: string;
      readonly at: ExactTemporalValue;
    }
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
      readonly rightMatteId?: string;
      readonly rightGroupId?: string;
    }
  | {
      readonly kind: "process.add";
      readonly item: string;
      readonly medium: "picture" | "audio";
      readonly process: NleProcess;
      readonly before?: string;
    }
  | {
      readonly kind: "process.move";
      readonly item: string;
      readonly medium: "picture" | "audio";
      readonly id: string;
      readonly before?: string;
    }
  | {
      readonly kind: "process.replace";
      readonly item: string;
      readonly medium: "picture" | "audio";
      readonly process: NleProcess;
    }
  | {
      readonly kind: "process.retime";
      readonly item: string;
      readonly medium: "picture" | "audio";
      readonly id: string;
      readonly controlTime: NleProcessControlTime | undefined;
    }
  | {
      readonly kind: "process.remove";
      readonly item: string;
      readonly medium: "picture" | "audio";
      readonly id: string;
    }
  | { readonly kind: "transition.add"; readonly composition: string; readonly transition: NleTransition }
  | { readonly kind: "transition.replace"; readonly transition: NleTransition }
  | { readonly kind: "transition.remove"; readonly id: string }
  | { readonly kind: "matte.add"; readonly composition: string; readonly matte: NleMatte }
  | { readonly kind: "matte.replace"; readonly matte: NleMatte }
  | { readonly kind: "matte.remove"; readonly id: string }
  | { readonly kind: "group.add"; readonly composition: string; readonly group: NleEditGroup }
  | { readonly kind: "group.replace"; readonly composition: string; readonly group: NleEditGroup }
  | { readonly kind: "group.remove"; readonly composition: string; readonly id: string }
  | { readonly kind: "group.link"; readonly composition: string; readonly group: NleEditGroup }
  | { readonly kind: "group.unlink"; readonly composition: string; readonly id: string; readonly items: readonly string[] }
  | { readonly kind: "item.replace"; readonly item: NleItem }
  | { readonly kind: "item.remove"; readonly ids: readonly string[] };

export type NleTransaction = {
  readonly commands: readonly NleCommand[];
};

type MutableItem = NleItem & {
  name?: string;
  start: ExactTemporalValue;
  duration: ExactTemporalValue;
  enabled: boolean;
};

type MutableTrackBase = {
  readonly id: string;
  name?: string;
  enabled: boolean;
  items: MutableItem[];
};

type MutablePictureTrack = MutableTrackBase & {
  readonly kind: "picture";
  readonly role: NlePictureTrackRole;
};

type MutableAudioTrack = MutableTrackBase & {
  readonly kind: "audio";
  readonly role: "audio";
  audioBus?: string;
  gain?: number;
  pan?: number;
  animations?: NleAudioAnimations;
  sends?: NleAudioSend[];
  processes?: NleProcess[];
};

type MutableTrack = MutablePictureTrack | MutableAudioTrack;

type MutableComposition = Omit<NleComposition, "canvas" | "tracks" | "transitions" | "mattes" | "groups"> & {
  canvas: NleCanvas;
  tracks: MutableTrack[];
  transitions: NleTransition[];
  mattes: NleMatte[];
  groups: NleEditGroup[];
};

type MutableProject = Omit<NleProject,
  "name" | "rootComposition" | "editRate" | "compositions" | "parameterRecords"> & {
  name: string;
  rootComposition: string;
  editRate: TemporalRate;
  compositions: MutableComposition[];
  parameterRecords?: NleParameterRecord[];
};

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

function mutableTrackLocation(project: MutableProject, id: string): {
  composition: MutableComposition;
  track: MutableTrack;
} {
  for (const composition of project.compositions) {
    const track = composition.tracks.find((candidate) => candidate.id === id);
    if (track !== undefined) return { composition, track };
  }
  throw new Error(`Unknown NLE Track: ${id}.`);
}

function mutableTrack(project: MutableProject, id: string): MutableTrack {
  return mutableTrackLocation(project, id).track;
}

function mutableItem(project: MutableProject, id: string): {
  composition: MutableComposition;
  track: MutableTrack;
  item: MutableItem;
} {
  for (const composition of project.compositions) {
    for (const track of composition.tracks) {
      const item = track.items.find((candidate) => candidate.id === id);
      if (item !== undefined) return { composition, track, item };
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
  return item.kind === "adjust" ? resolveNleProcessTime(item.controlTime, item.duration) : item.sourceTime;
}

function setItemTime(item: MutableItem, time: NleTimeMapping): void {
  if (item.kind === "adjust") (item as { controlTime?: NleProcessControlTime }).controlTime = time;
  else (item as { sourceTime: NleTimeMapping }).sourceTime = time;
  if (item.kind === "present" && item.source === "composition") delete (item as { sourceWindow?: unknown }).sourceWindow;
}

function mutableTrackProcesses(project: MutableProject, trackId: string): NleProcess[] {
  const track = mutableTrack(project, trackId);
  if (track.kind !== "audio") throw new Error(`NLE Track ${trackId} is not an Audio Track.`);
  track.processes ??= [];
  return track.processes;
}

function mutableProcesses(
  project: MutableProject,
  itemId: string,
  medium: "picture" | "audio",
): NleProcess[] {
  const { item } = mutableItem(project, itemId);
  if (item.kind !== "present") throw new Error(`NLE Item ${itemId} is not a Present.`);
  const appearance = medium === "picture" ? item.picture : item.audio;
  if (appearance === undefined) throw new Error(`NLE Present Item ${itemId} has no ${medium} appearance.`);
  const mutable = appearance as { processes?: NleProcess[] };
  mutable.processes ??= [];
  return mutable.processes;
}

function sliceOccurrenceOperators(
  item: MutableItem,
  oldDuration: ExactTemporalValue,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
  splitFragment?: "start" | "end",
): void {
  if (item.kind !== "present") return;
  const sliceList = (appearance: { processes?: NleProcess[] } | undefined) => {
    if (appearance?.processes === undefined) return;
    const retained: NleProcess[] = [];
    for (const process of appearance.processes) {
      const mutable = process as {
        controlTime?: NleProcessControlTime;
        activeRange?: NleProcess["activeRange"];
        animations?: Record<string, NleAnimatedTrack | undefined>;
      };
      let procOldDuration = oldDuration;
      let procRange = range;
      let procSplitFragment = splitFragment;
      if (process.activeRange !== undefined) {
        const oldActive = process.activeRange;
        const slicedRange = sliceNleActiveRange(oldActive, range);
        if (slicedRange === undefined) continue;
        const winStart = compareExactTemporalValues(oldActive.start, range.start) > 0 ? oldActive.start : range.start;
        const winEnd = compareExactTemporalValues(oldActive.end, range.end) < 0 ? oldActive.end : range.end;
        procOldDuration = subtractExactTemporalValues(oldActive.end, oldActive.start);
        procRange = {
          start: subtractExactTemporalValues(winStart, oldActive.start),
          end: subtractExactTemporalValues(winEnd, oldActive.start),
        };
        if (splitFragment === "start" && compareExactTemporalValues(winEnd, oldActive.end) === 0) {
          procSplitFragment = undefined;
        } else if (splitFragment === "end" && compareExactTemporalValues(winStart, oldActive.start) === 0) {
          procSplitFragment = undefined;
        }
        mutable.activeRange = slicedRange;
      }
      const slicedTime = sliceNleProcessTime(process.controlTime, procOldDuration, procRange, procSplitFragment);
      if (slicedTime === undefined) delete mutable.controlTime;
      else mutable.controlTime = slicedTime;
      sliceAnimations(mutable.animations, procOldDuration, procRange, procSplitFragment);
      retained.push(process);
    }
    appearance.processes = retained;
  };
  sliceList(item.picture as { processes?: NleProcess[] } | undefined);
  sliceList(item.audio as { processes?: NleProcess[] } | undefined);
  const picture = item.picture as { animations?: Record<string, NleAnimatedTrack | undefined> } | undefined;
  sliceAnimations(picture?.animations, oldDuration, range, splitFragment);
  const audio = item.audio as { animations?: Record<string, NleAnimatedTrack | undefined> } | undefined;
  sliceAnimations(audio?.animations, oldDuration, range, splitFragment);
  if (item.source === "component") {
    const component = item as { animations?: Record<string, NleAnimatedTrack | undefined> };
    sliceAnimations(component.animations, oldDuration, range, splitFragment);
  }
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

function sliceItemTime(
  item: MutableItem,
  oldDuration: ExactTemporalValue,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
  splitFragment?: "start" | "end",
): void {
  if (item.kind === "adjust") {
    const sliced = sliceNleProcessTime(item.controlTime, oldDuration, range, splitFragment);
    if (sliced === undefined) delete (item as { controlTime?: unknown }).controlTime;
    else (item as { controlTime?: NleProcessControlTime }).controlTime = sliced;
    const adjust = item as { animations?: Record<string, NleAnimatedTrack | undefined> };
    sliceAnimations(adjust.animations, oldDuration, range, splitFragment);
    return;
  }
  if (item.source === "composition") {
    Object.assign(item, sliceNleCompositionTime({ ...item, duration: oldDuration }, range));
  } else setItemTime(item, sliceNleTimeMapping(itemTime(item), oldDuration, range));
  sliceOccurrenceOperators(item, oldDuration, range, splitFragment);
}

function trimItem(item: MutableItem, edge: "start" | "end", at: ExactTemporalValue): void {
  const oldDuration = { ...item.duration };
  if (edge === "start") {
    const offset = subtractExactTemporalValues(at, item.start);
    sliceItemTime(item, oldDuration, { start: offset, end: oldDuration });
    item.start = { ...at };
    item.duration = subtractExactTemporalValues(oldDuration, offset);
    return;
  }
  const duration = subtractExactTemporalValues(at, item.start);
  sliceItemTime(item, oldDuration, {
    start: exactTemporalZero(),
    end: duration,
  });
  item.duration = duration;
}

function itemEnd(item: NleItem): ExactTemporalValue {
  return addExactTemporalValues(item.start, item.duration);
}

/** Pure Project transformation. Open-session concurrency belongs to NleProjectService. */
export function applyNleTransaction(project: NleProject, transaction: NleTransaction): NleProject {
  assertNleProject(project);
  if (!Array.isArray(transaction.commands) || transaction.commands.length === 0) {
    throw new Error("NLE Transaction must contain at least one command.");
  }
  const next = structuredClone(project) as MutableProject;
  const occupiedTracks = new Set(next.compositions.flatMap(composition => composition.tracks.filter(track => track.items.length > 0)));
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
        const keys = Object.keys(record.parameters);
        if (Object.keys(command.parameters).length !== keys.length || keys.some(key => !Object.hasOwn(command.parameters, key))) {
          throw new Error(`NLE parameter record ${command.id} requires its declared parameter keys.`);
        }
        records[index] = { ...record, parameters: structuredClone(command.parameters) };
        break;
      }
      case "composition.add":
        next.compositions = insert(next.compositions, structuredClone(command.composition) as MutableComposition,
          command.before);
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
        if (command.name !== undefined) (composition as { name: string }).name = command.name;
        if (command.canvas !== undefined) composition.canvas = structuredClone(command.canvas);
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
      case "track.add":
        mutableComposition(next, command.composition).tracks = insert(
          mutableComposition(next, command.composition).tracks,
          structuredClone(command.track) as MutableTrack,
          command.before,
        );
        break;
      case "track.move": {
        const { composition, track } = mutableTrackLocation(next, command.id);
        if (command.before === track.id) break;
        const remaining = composition.tracks.filter((candidate) => candidate.id !== command.id);
        composition.tracks = insert(remaining, track, command.before);
        break;
      }
      case "track.update": {
        const fields = Object.keys(command).filter(key => !["kind", "id", "name", "enabled", "audioBus", "gain", "pan", "animations", "sends"].includes(key));
        if (fields.length > 0) throw new Error(`NLE Track update contains unknown fields: ${fields.join(", ")}.`);
        const track = mutableTrack(next, command.id);
        if (command.name === null) delete track.name;
        else if (command.name !== undefined) track.name = command.name;
        if (command.enabled !== undefined) track.enabled = command.enabled;
        if (track.kind === "audio") {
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
        } else if (command.audioBus !== undefined || command.gain !== undefined || command.pan !== undefined
          || command.animations !== undefined || command.sends !== undefined) {
          throw new Error(`NLE Picture Track ${track.id} cannot set audioBus, gain, pan, animations or sends.`);
        }
        break;
      }
      case "track.remove": {
        const { composition, track } = mutableTrackLocation(next, command.id);
        if (track.items.length > 0) throw new Error(`NLE Track ${track.id} still contains Items.`);
        composition.tracks.splice(composition.tracks.indexOf(track), 1);
        break;
      }
      case "track-process.add": {
        const processes = mutableTrackProcesses(next, command.track);
        const added = insert(processes, structuredClone(command.process), command.before);
        processes.splice(0, processes.length, ...added);
        break;
      }
      case "track-process.move": {
        const processes = mutableTrackProcesses(next, command.track);
        const process = processes.find((candidate) => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Track Process: ${command.id}.`);
        if (command.before === process.id) break;
        const moved = insert(
          processes.filter((candidate) => candidate.id !== command.id),
          process,
          command.before,
        );
        processes.splice(0, processes.length, ...moved);
        break;
      }
      case "track-process.replace": {
        const processes = mutableTrackProcesses(next, command.track);
        const index = processes.findIndex((candidate) => candidate.id === command.process.id);
        if (index < 0) throw new Error(`Unknown NLE Track Process: ${command.process.id}.`);
        processes.splice(index, 1, structuredClone(command.process));
        break;
      }
      case "track-process.retime": {
        const processes = mutableTrackProcesses(next, command.track);
        const process = processes.find((candidate) => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Track Process: ${command.id}.`);
        if (command.controlTime === undefined) delete (process as { controlTime?: unknown }).controlTime;
        else (process as { controlTime?: NleProcessControlTime }).controlTime = structuredClone(command.controlTime);
        break;
      }
      case "track-process.remove": {
        const processes = mutableTrackProcesses(next, command.track);
        const index = processes.findIndex((candidate) => candidate.id === command.id);
        if (index < 0) throw new Error(`Unknown NLE Track Process: ${command.id}.`);
        processes.splice(index, 1);
        const owner = mutableTrack(next, command.track);
        if (processes.length === 0 && owner.kind === "audio") delete owner.processes;
        break;
      }
      case "audio-bus.add": {
        const composition = mutableComposition(next, command.composition) as MutableComposition & { audioBuses?: NleAudioBus[] };
        composition.audioBuses = insert(composition.audioBuses ?? [], structuredClone(command.bus), command.before);
        break;
      }
      case "audio-bus.replace": {
        const composition = mutableComposition(next, command.composition) as MutableComposition & { audioBuses?: NleAudioBus[] };
        const buses = composition.audioBuses;
        const index = buses?.findIndex(candidate => candidate.id === command.bus.id) ?? -1;
        if (buses === undefined || index < 0) {
          throw new Error(`Unknown NLE Audio Bus ${command.bus.id} in Composition ${composition.id}.`);
        }
        buses[index] = structuredClone(command.bus);
        break;
      }
      case "audio-bus.remove": {
        const composition = mutableComposition(next, command.composition) as MutableComposition & { audioBuses?: NleAudioBus[] };
        const buses = composition.audioBuses;
        const index = buses?.findIndex(candidate => candidate.id === command.id) ?? -1;
        if (buses === undefined || index < 0) {
          throw new Error(`Unknown NLE Audio Bus ${command.id} in Composition ${composition.id}.`);
        }
        buses.splice(index, 1);
        if (buses.length === 0) delete composition.audioBuses;
        break;
      }
      case "item.add": {
        const track = mutableTrack(next, command.track);
        track.items = insert(track.items, structuredClone(command.item) as MutableItem, command.before);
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
        const destinations = new Map<string, { composition: MutableComposition; track: MutableTrack }>();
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
          const { composition, track, item } = mutableItem(next, id);
          item.start = addExactTemporalValues(item.start, command.delta);
          const destination = destinations.get(id);
          if (destination !== undefined && destination.track.id !== track.id) {
            if (destination.composition.id !== composition.id) {
              throw new Error(`NLE Item ${id} cannot move across Compositions.`);
            }
            if (destination.track.kind !== track.kind || destination.track.role !== track.role) {
              throw new Error(`NLE Item ${id} requires a ${track.kind} Track with role ${track.role}.`);
            }
            track.items = track.items.filter((candidate) => candidate.id !== id);
            destination.track.items.push(item);
          }
        }
        break;
      }
      case "item.trim": {
        assertExactTemporalValue(command.at, "NLE Item trim position");
        trimItem(mutableItem(next, command.id).item, command.edge, command.at);
        break;
      }
      case "item.slip": {
        assertExactTemporalValue(command.delta, "NLE Item slip delta");
        const item = mutableItem(next, command.id).item;
        if (item.kind === "present" && item.source === "media-frame") {
          throw new Error(`NLE Item ${item.id} has a fixed source sample.`);
        }
        if (compareExactTemporalValues(command.delta, exactTemporalZero()) === 0) break;
        const time = item.kind === "present" && item.source === "composition" ? nleVisibleCompositionTime(item) : itemTime(item);
        setItemTime(item, shiftNleTimeMapping(time, item.duration, command.delta));
        break;
      }
      case "item.retime": {
        const item = mutableItem(next, command.id).item;
        if (item.kind === "present" && item.source === "media-frame") {
          throw new Error(`NLE Item ${item.id} has a fixed source sample.`);
        }
        if (command.duration !== undefined) {
          assertExactTemporalValue(command.duration, "NLE Item retime duration");
          item.duration = structuredClone(command.duration);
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
        sliceItemTime(left.item, leftOldDuration, {
          start: exactTemporalZero(),
          end: leftDuration,
        });
        sliceItemTime(right.item, rightOldDuration, {
          start: delta,
          end: rightOldDuration,
        });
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
        trimItem(target, command.edge, command.at);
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
        const { composition, track, item } = mutableItem(next, command.id);
        const offset = subtractExactTemporalValues(command.at, item.start);
        const oldDuration = structuredClone(item.duration);
        if (compareExactTemporalValues(offset, exactTemporalZero()) <= 0
          || compareExactTemporalValues(offset, oldDuration) >= 0) {
          throw new Error("NLE split must lie inside the Item.");
        }
        const transition = nleSplitTransitionBlocker(composition, item, command.at);
        if (transition !== undefined) throw new Error(`NLE split intersects Transition ${transition.id} on Item ${item.id}.`);
        if (composition.mattes.some(value => value.matte === item.id)) {
          throw new Error(`NLE Item ${item.id} supplies a Matte and cannot be split.`);
        }
        const matte = composition.mattes.find(value => value.content === item.id);
        if ((matte === undefined) !== (command.rightMatteId === undefined)) {
          throw new Error(`NLE split must supply a right Matte identity exactly when Item ${item.id} has a Matte.`);
        }
        const right = structuredClone(item) as MutableItem;
        (right as { id: string }).id = command.rightId;
        right.start = structuredClone(command.at);
        right.duration = subtractExactTemporalValues(oldDuration, offset);
        sliceItemTime(right, oldDuration, {
          start: offset,
          end: oldDuration,
        }, "end");
        item.duration = offset;
        sliceItemTime(item, oldDuration, {
          start: exactTemporalZero(),
          end: offset,
        }, "start");
        track.items.splice(track.items.indexOf(item) + 1, 0, right);

        composition.transitions = composition.transitions.map(value =>
          value.outgoing === item.id ? { ...value, outgoing: right.id } : value);
        if (matte !== undefined && command.rightMatteId !== undefined) {
          composition.mattes.push({ ...matte, id: command.rightMatteId, content: right.id });
        }
        if (command.rightGroupId !== undefined) {
          const existingIndex = composition.groups.findIndex(group => group.id === command.rightGroupId);
          if (existingIndex >= 0) {
            const existing = composition.groups[existingIndex]!;
            composition.groups[existingIndex] = { ...existing, items: [...existing.items, right.id] };
          } else {
            composition.groups.push({ id: command.rightGroupId, items: [right.id] });
          }
        }
        break;
      }
      case "process.add": {
        const processes = mutableProcesses(next, command.item, command.medium);
        const added = insert(processes, structuredClone(command.process), command.before);
        processes.splice(0, processes.length, ...added);
        break;
      }
      case "process.move": {
        const processes = mutableProcesses(next, command.item, command.medium);
        const process = processes.find((candidate) => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Process: ${command.id}.`);
        if (command.before === process.id) break;
        const moved = insert(
          processes.filter((candidate) => candidate.id !== command.id),
          process,
          command.before,
        );
        processes.splice(0, processes.length, ...moved);
        break;
      }
      case "process.replace": {
        const processes = mutableProcesses(next, command.item, command.medium);
        const index = processes.findIndex((candidate) => candidate.id === command.process.id);
        if (index < 0) throw new Error(`Unknown NLE Process: ${command.process.id}.`);
        processes.splice(index, 1, structuredClone(command.process));
        break;
      }
      case "process.retime": {
        const processes = mutableProcesses(next, command.item, command.medium);
        const process = processes.find((candidate) => candidate.id === command.id);
        if (process === undefined) throw new Error(`Unknown NLE Process: ${command.id}.`);
        if (command.controlTime === undefined) delete (process as { controlTime?: unknown }).controlTime;
        else (process as { controlTime?: NleProcessControlTime }).controlTime = structuredClone(command.controlTime);
        break;
      }
      case "process.remove": {
        const processes = mutableProcesses(next, command.item, command.medium);
        const index = processes.findIndex((candidate) => candidate.id === command.id);
        if (index < 0) throw new Error(`Unknown NLE Process: ${command.id}.`);
        processes.splice(index, 1);
        break;
      }
      case "transition.add":
        mutableComposition(next, command.composition).transitions.push(structuredClone(command.transition));
        break;
      case "transition.replace": {
        const composition = next.compositions.find((candidate) =>
          candidate.transitions.some((value) => value.id === command.transition.id));
        if (composition === undefined) throw new Error(`Unknown NLE Transition: ${command.transition.id}.`);
        const index = composition.transitions.findIndex((value) => value.id === command.transition.id);
        composition.transitions.splice(index, 1, structuredClone(command.transition));
        break;
      }
      case "transition.remove": {
        const composition = next.compositions.find((candidate) =>
          candidate.transitions.some((value) => value.id === command.id));
        if (composition === undefined) throw new Error(`Unknown NLE Transition: ${command.id}.`);
        const index = composition.transitions.findIndex((value) => value.id === command.id);
        composition.transitions.splice(index, 1);
        break;
      }
      case "matte.add":
        mutableComposition(next, command.composition).mattes.push(structuredClone(command.matte));
        break;
      case "matte.replace": {
        const composition = next.compositions.find((candidate) =>
          candidate.mattes.some((value) => value.id === command.matte.id));
        if (composition === undefined) throw new Error(`Unknown NLE Matte: ${command.matte.id}.`);
        const index = composition.mattes.findIndex((value) => value.id === command.matte.id);
        composition.mattes.splice(index, 1, structuredClone(command.matte));
        break;
      }
      case "matte.remove": {
        const composition = next.compositions.find((candidate) =>
          candidate.mattes.some((value) => value.id === command.id));
        if (composition === undefined) throw new Error(`Unknown NLE Matte: ${command.id}.`);
        const index = composition.mattes.findIndex((value) => value.id === command.id);
        composition.mattes.splice(index, 1);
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
      case "item.replace": {
        const { track, item } = mutableItem(next, command.item.id);
        track.items.splice(track.items.indexOf(item), 1, structuredClone(command.item) as MutableItem);
        break;
      }
      case "item.remove": {
        const ids = new Set<string>(command.ids);
        if (ids.size === 0) throw new Error("NLE Item remove requires at least one Item.");
        const affected = new Set<MutableComposition>();
        for (const id of ids) {
          const { composition, track, item } = mutableItem(next, id);
          affected.add(composition);
          track.items.splice(track.items.indexOf(item), 1);
        }
        for (const composition of affected) {
          composition.groups = composition.groups.flatMap(group => removeGroupMembers(group, ids));
        }
        break;
      }
      default:
        throw new Error(`Unknown NLE command: ${String((command as { readonly kind?: unknown }).kind)}.`);
    }
  }
  for (const composition of next.compositions) {
    const retained = composition.tracks.filter(track => track.items.length > 0 || !occupiedTracks.has(track));
    if (retained.length !== composition.tracks.length) composition.tracks = retained;
  }
  assertNleProject(next);
  return recordNleProjectTransaction(project, structuredClone(next), transaction.commands);
}
