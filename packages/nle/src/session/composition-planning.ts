import { randomUUID } from "node:crypto";
import {
  applyNleTransaction, createCompositionMaterialization, enumerateNleCompositionDependencies, findNlePictureTrack,
  flattenNlePictureSpaces, flattenNlePictureTrackEntries, flattenNlePictureTracks,
  indexNleComposition, isNleKeyframeAnimatedTrack, isNlePictureSpace, isNlePictureStack,
  nleCompositionDuration, nleCompositionSourceMap, defaultNleAudioBusId, nleItemEnd, nleVisibleCompositionTime,
  projectCompositionParents, resolveNleCompositionSignals, rewriteNleAudioBusReferences, rewriteNleAudioTrackReferences,
  rewriteNlePictureItemReferences, rewriteNlePictureLayerReferences, rewriteNleRigTrackReferences, rewriteNleTransitionReferences,
  sliceNleAnimatedTrack, sliceNleCompositionTime, sliceNleItemDependencies, sliceNleTimeMapping,
  type NleAnimatedTrack, type NleAudioBus, type NleAudioTrack, type NleCommand, type NleComposition, type NleCompositionItem, type NleItem,
  type NleKeyframeAnimatedTrack, type NlePictureInput, type NlePictureInputs, type NlePictureItem, type NlePictureLayer,
  type NlePicturePresentItem, type NlePictureRigItem, type NlePictureRigTrack, type NlePictureSignalTrack, type NlePictureSpace,
  type NlePictureStack, type NlePictureTrack, type NlePictureTransition, type NleProject, type NleReferenceRewriteMaps,
  type NleTrack, type NleValueChannel,
} from "../index.js";
import { resolveEffectiveLockedTracks } from "../surface/index.js";
import {
  addExactTemporalValues, compareExactTemporalValues, createRationalTemporalMapEvaluator, exactTemporalRational,
  exactTemporalZero, subtractExactTemporalValues, type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import { nleSessionMessage, type NleSessionMessageKey } from "./messages.js";

export function projectCompositionTabs(project: NleProject, active: string) {
  const parents = projectCompositionParents(project);
  // Inserting an ancestor into the active Composition would close a reference cycle.
  const blocked = new Set<string>();
  const visit = (id: string) => {
    if (blocked.has(id)) return;
    blocked.add(id);
    for (const parent of parents.get(id) ?? []) visit(parent);
  };
  visit(active);
  return project.compositions.map(composition => ({
    id: composition.id,
    name: composition.name,
    canvas: composition.picture.canvas,
    colorSpace: composition.picture.colorSpace ?? "srgb",
    displayTransform: composition.picture.displayTransform ?? "standard",
    referenced: parents.has(composition.id),
    canInsert: !blocked.has(composition.id)
      && compareExactTemporalValues(nleCompositionDuration(project, composition), exactTemporalZero()) > 0,
  }));
}

function copyDefinition(
  source: NleComposition,
  id: string,
  definitions?: ReadonlyMap<string, string>,
  valIds?: ReadonlyMap<string, string>,
): NleComposition {
  const flatPictureTracks = flattenNlePictureTracks(source.picture.tracks);
  const flatSpaces = flattenNlePictureSpaces(source.picture.tracks);
  const ids = new Map<string, string>([
    ...flatPictureTracks.flatMap(track => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
    ...flatSpaces.flatMap(space => (space.camera?.items ?? []).map(shot => [shot.id, `shot-${randomUUID()}`] as const)),
    ...(source.picture.signals ?? []).flatMap(signal => signal.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
    ...(source.picture.rigs ?? []).flatMap(rig => rig.items.map(item => [item.id, `xform-${randomUUID()}`] as const)),
    ...source.audio.tracks.flatMap(track => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
  ]);
  const spaceIds = new Map(flatSpaces.map(space => [space.id, `space-${randomUUID()}`] as const));
  const signalIds = new Map((source.picture.signals ?? []).map(signal => [signal.id, `signal-${randomUUID()}`] as const));
  const rigIds = new Map((source.picture.rigs ?? []).map(rig => [rig.id, `rig-${randomUUID()}`] as const));
  const remapRef: NleReferenceRewriteMaps = {
    ...(definitions === undefined ? {} : { compositions: definitions }),
    ...(signalIds.size === 0 ? {} : { signals: signalIds }),
    ...(rigIds.size === 0 ? {} : { rigs: rigIds }),
    ...(spaceIds.size === 0 ? {} : { spaces: spaceIds }),
    ...(ids.size === 0 ? {} : { items: ids }),
    ...(valIds === undefined || valIds.size === 0 ? {} : { vals: valIds }),
  };
  const copyLayer = (layer: NlePictureLayer): NlePictureLayer => {
    const rewritten = rewriteNlePictureLayerReferences(structuredClone(layer), remapRef);
    if (isNlePictureStack(rewritten)) {
      return { ...rewritten, id: `stack-${randomUUID()}`, tracks: rewritten.tracks.map(copyLayer) };
    }
    if (isNlePictureSpace(rewritten)) {
      return {
        ...rewritten,
        id: spaceIds.get(rewritten.id)!,
        ...(rewritten.camera === undefined ? {} : {
          camera: {
            ...rewritten.camera,
            id: `camera-${randomUUID()}`,
            items: rewritten.camera.items.map(shot => ({ ...shot, id: ids.get(shot.id)! })),
          },
        }),
        tracks: rewritten.tracks.map(track => ({
          ...track,
          id: `track-${randomUUID()}`,
          items: track.items.map(item => ({ ...item, id: ids.get(item.id)! })),
        })),
      };
    }
    return {
      ...rewritten,
      id: `track-${randomUUID()}`,
      items: rewritten.items.map(item => ({ ...item, id: ids.get(item.id)! })),
    };
  };
  const copySignals = source.picture.signals === undefined ? undefined : source.picture.signals.map(signal => ({
    ...structuredClone(signal),
    id: signalIds.get(signal.id)!,
    items: signal.items.map(item => ({
      ...rewriteNlePictureItemReferences(structuredClone(item), remapRef) as NlePicturePresentItem,
      id: ids.get(item.id)!,
    })),
  }));
  const copyRigs = source.picture.rigs === undefined ? undefined : source.picture.rigs.map(rig => {
    const rewritten = rewriteNleRigTrackReferences(structuredClone(rig), remapRef);
    return {
      ...rewritten,
      id: rigIds.get(rig.id)!,
      items: rewritten.items.map(item => ({ ...item, id: ids.get(item.id)! })),
    };
  });
  const copyValues = source.values === undefined ? undefined : source.values.map(val => ({
    ...structuredClone(val),
    id: valIds?.get(val.id) ?? val.id,
  }));
  return {
    ...structuredClone(source),
    id,
    ...(copyValues === undefined ? {} : { values: copyValues }),
    picture: {
      canvas: structuredClone(source.picture.canvas),
      ...(source.picture.colorSpace === undefined ? {} : { colorSpace: source.picture.colorSpace }),
      ...(source.picture.displayTransform === undefined ? {} : { displayTransform: source.picture.displayTransform }),
      tracks: source.picture.tracks.map(copyLayer),
      ...(copySignals === undefined ? {} : { signals: copySignals }),
      ...(copyRigs === undefined ? {} : { rigs: copyRigs }),
      transitions: source.picture.transitions.map(relation => {
        const rewritten = rewriteNleTransitionReferences(structuredClone(relation), remapRef);
        return {
          ...rewritten,
          id: `transition-${randomUUID()}`,
          outgoing: ids.get(relation.outgoing)!,
          incoming: ids.get(relation.incoming)!,
        };
      }),
    },
    audio: {
      tracks: source.audio.tracks.map(track => {
        const rewritten = rewriteNleAudioTrackReferences(structuredClone(track), remapRef);
        return {
          ...rewritten,
          id: `track-${randomUUID()}`,
          items: rewritten.items.map(item => ({ ...item, id: ids.get(item.id)! })),
        };
      }),
      buses: source.audio.buses.map(bus => rewriteNleAudioBusReferences(structuredClone(bus), remapRef)),
      crossfades: source.audio.crossfades.map(relation => ({
        ...structuredClone(relation), id: `crossfade-${randomUUID()}`,
        outgoing: ids.get(relation.outgoing)!, incoming: ids.get(relation.incoming)!,
      })),
    },
    groups: source.groups.map(group => ({
      id: `group-${randomUUID()}`, items: group.items.map(item => ids.get(item)!),
    })),
  };
}

const compare = compareExactTemporalValues;
const label = (item: NleItem) => item.name ?? item.id;

function assertWritable(track: NleTrack | NlePictureSignalTrack, locks: ReadonlySet<string>, locale?: string) {
  if (locks.has(track.id)) throw new Error(nleSessionMessage(locale, "trackLocked", { name: track.name ?? track.id }));
}

type ReplacementSlot =
  | { readonly kind: "item"; readonly track: string; readonly before: string | undefined }
  | { readonly kind: "tracks"; readonly beforeTrack: string | undefined };

function replacementSlot(parent: NleComposition, replaced: ReadonlySet<string>, preferredTrack: NlePictureTrack, reuse: boolean, locale?: string): ReplacementSlot {
  const flatParentTracks = flattenNlePictureTracks(parent.picture.tracks);
  const entries = flatParentTracks.flatMap(track => track.items.map(item => ({ track, item })));
  const selected = entries.flatMap((entry, order) => replaced.has(entry.item.id) ? [{ ...entry, order }] : []);
  let minimum = 0, maximum = entries.length;
  let lower: NlePictureItem | undefined, upper: NlePictureItem | undefined;
  // Each overlapping stationary contribution constrains the replacement to the original side of that contribution.
  for (const { item, track, order } of selected) {
    if (!item.enabled || item.kind !== "present" || !track.enabled) continue;
    const end = nleItemEnd(item);
    for (const [index, other] of entries.entries()) {
      if (replaced.has(other.item.id) || !other.item.enabled || !other.track.enabled
        || compare(item.start, nleItemEnd(other.item)) >= 0 || compare(other.item.start, end) >= 0) continue;
      if (index < order && index + 1 > minimum) {
        minimum = index + 1;
        lower = other.item;
      }
      if (index > order && index < maximum) {
        maximum = index;
        upper = other.item;
      }
    }
  }
  const allowed = (position: number) => minimum <= position && position <= maximum;
  const anchor = selected.find(entry => entry.track.id === preferredTrack.id)!.order;
  const closest = <T extends { readonly position: number }>(choices: readonly T[]) =>
    choices.filter(choice => allowed(choice.position)).reduce<T | undefined>((best, choice) =>
      best === undefined || Math.abs(choice.position - anchor) < Math.abs(best.position - anchor) ? choice : best, undefined);
  let offset = 0;
  const gaps: { position: number; before?: string }[] = [];
  for (const layer of parent.picture.tracks) {
    gaps.push({ position: offset, before: layer.id });
    if (!isNlePictureStack(layer) && !isNlePictureSpace(layer)) {
      if (reuse && layer.id === preferredTrack.id) {
        const slots = Array.from({ length: layer.items.length + 1 }, (_, index) => ({ position: offset + index, index }));
        const slot = closest(slots);
        if (slot !== undefined) {
          return { kind: "item", track: layer.id, before: layer.items.slice(slot.index).find(item => !replaced.has(item.id))?.id };
        }
      }
      offset += layer.items.length;
    } else {
      offset += flattenNlePictureTracks(layer.tracks).reduce((sum, track) => sum + track.items.length, 0);
    }
  }
  gaps.push({ position: offset });
  const gap = closest(gaps);
  if (gap !== undefined) return { kind: "tracks", beforeTrack: gap.before };
  const names = [...new Set([lower, upper].filter(item => item !== undefined).map(label))];
  throw new Error(names.length === 0
    ? nleSessionMessage(locale, "orderConflict")
    : nleSessionMessage(locale, "orderConflictItems", { names: names.join(", ") }));
}

function addPictureTrackBlock(parent: NleComposition, tracks: readonly NlePictureTrack[], before: string | undefined): NleCommand[] {
  return tracks.map(track => ({ kind: "picture-track.add", composition: parent.id, track, ...(before === undefined ? {} : { before }) }));
}

function addAudioTrackBlock(parent: NleComposition, tracks: readonly NleAudioTrack[], before: string | undefined): NleCommand[] {
  return tracks.map(track => ({ kind: "audio-track.add", composition: parent.id, track, ...(before === undefined ? {} : { before }) }));
}

function collectReferencedBuses(parent: NleComposition, tracks: readonly NleAudioTrack[]): readonly NleAudioBus[] {
  const declared = new Map(parent.audio.buses.map(bus => [bus.id, bus] as const));
  const needed = new Set<string>();
  const add = (id: string | undefined) => {
    if (id === undefined || id === defaultNleAudioBusId || needed.has(id) || !declared.has(id)) return;
    needed.add(id);
    const bus = declared.get(id)!;
    add(bus.output);
    for (const send of bus.sends ?? []) add(send.to);
    for (const process of bus.processes ?? []) {
      for (const source of Object.values(process.busInputs ?? {})) add(source);
    }
  };
  for (const track of tracks) {
    add(track.audioBus);
    for (const send of track.sends ?? []) add(send.to);
  }
  return parent.audio.buses.filter(bus => needed.has(bus.id)).map(bus => structuredClone(bus));
}

function visitAnimationMap(
  animations: Readonly<Record<string, NleAnimatedTrack | undefined>> | undefined,
  visit: (track: NleAnimatedTrack) => void,
): void {
  if (animations === undefined) return;
  for (const track of Object.values(animations)) {
    if (track !== undefined) visit(track);
  }
}

function visitItemAnimations(item: NleItem, visit: (track: NleAnimatedTrack) => void): void {
  if (item.kind === "adjust") {
    visitAnimationMap(item.animations, visit);
    visitAnimationMap(item.mask?.animations, visit);
    for (const proc of item.processes) {
      visitAnimationMap(proc.animations, visit);
      visitAnimationMap(proc.mask?.animations, visit);
    }
    return;
  }
  if ("picture" in item) {
    visitAnimationMap(item.picture.animations, visit);
    if (item.source === "component") visitAnimationMap(item.animations, visit);
    for (const proc of item.picture.processes ?? []) {
      visitAnimationMap(proc.animations, visit);
      visitAnimationMap(proc.mask?.animations, visit);
    }
    return;
  }
  visitAnimationMap(item.animations, visit);
  for (const proc of item.processes ?? []) visitAnimationMap(proc.animations, visit);
}

function collectReferencedRigs(
  parent: NleComposition,
  tracks: readonly NlePictureTrack[],
  signals: readonly NlePictureSignalTrack[],
  transitions: readonly NlePictureTransition[],
  start: ExactTemporalValue,
): readonly NlePictureRigTrack[] {
  const declared = new Map((parent.picture.rigs ?? []).map(rig => [rig.id, rig] as const));
  if (declared.size === 0) return [];
  const needed = new Set<string>();
  const add = (rigId: string | undefined) => {
    if (rigId === undefined || needed.has(rigId)) return;
    const rig = declared.get(rigId);
    if (rig === undefined) return;
    needed.add(rigId);
    for (const item of rig.items) {
      add(item.transform.parent);
      visitAnimationMap(item.animations, track => {
        if ("projectSpace" in track && track.projectRig !== undefined) add(track.projectRig);
      });
    }
  };
  const checkItem = (item: NlePictureItem) => {
    if (item.kind === "present") add(item.picture.transform?.parent);
    visitItemAnimations(item, track => {
      if ("projectSpace" in track && track.projectRig !== undefined) add(track.projectRig);
    });
  };
  for (const track of tracks) for (const item of track.items) checkItem(item);
  for (const signal of signals) for (const item of signal.items) checkItem(item);
  for (const transition of transitions) {
    visitAnimationMap(transition.animations, track => {
      if ("projectSpace" in track && track.projectRig !== undefined) add(track.projectRig);
    });
  }
  if (needed.size === 0) return [];
  const copied: NlePictureRigTrack[] = [];
  for (const rig of parent.picture.rigs ?? []) {
    if (!needed.has(rig.id)) continue;
    const shiftedItems: NlePictureRigItem[] = [];
    for (const item of rig.items) {
      const itemEnd = nleItemEnd(item);
      if (compare(itemEnd, start) <= 0) continue;
      const newId = `xform-${randomUUID()}`;
      if (compare(item.start, start) >= 0) {
        shiftedItems.push({
          ...structuredClone(item),
          id: newId,
          start: subtractExactTemporalValues(item.start, start),
        });
      } else {
        const cutOffset = subtractExactTemporalValues(start, item.start);
        const newDuration = subtractExactTemporalValues(item.duration, cutOffset);
        const sliced = sliceNleItemDependencies(item, item.duration, { start: cutOffset, end: item.duration }, "end");
        shiftedItems.push({
          ...sliced,
          id: newId,
          start: exactTemporalZero(),
          duration: newDuration,
        });
      }
    }
    copied.push({ ...structuredClone(rig), items: shiftedItems });
  }
  return copied;
}

function shiftCompClockTrackForward<T extends NleAnimatedTrack>(track: T, offset: ExactTemporalValue): T {
  if (!isNleKeyframeAnimatedTrack(track) || compare(offset, exactTemporalZero()) === 0) {
    return structuredClone(track);
  }
  return {
    ...structuredClone(track),
    keyframes: track.keyframes.map(kf => {
      if ("roving" in kf && kf.roving === true) return structuredClone(kf);
      const anchor = kf as { readonly at: ExactTemporalValue };
      return { ...structuredClone(kf), at: addExactTemporalValues(anchor.at, offset) };
    }),
  } as unknown as T;
}

function shiftCompClockAnimationMap<M extends Readonly<Record<string, NleAnimatedTrack | undefined>>>(
  animations: M | undefined,
  offset: ExactTemporalValue,
): M | undefined {
  if (animations === undefined || compare(offset, exactTemporalZero()) === 0) return animations;
  return Object.fromEntries(
    Object.entries(animations).flatMap(([k, v]) => v === undefined ? [] : [[k, shiftCompClockTrackForward(v, offset)]]),
  ) as M;
}

function collectReferencedVals(
  parent: NleComposition,
  pictureTracks: readonly NlePictureTrack[],
  signals: readonly NlePictureSignalTrack[],
  rigs: readonly NlePictureRigTrack[],
  transitions: readonly NlePictureTransition[],
  audioTracks: readonly NleAudioTrack[],
  audioBuses: readonly NleAudioBus[],
  start: ExactTemporalValue,
): readonly NleValueChannel[] {
  const declared = new Map((parent.values ?? []).map(val => [val.id, val] as const));
  if (declared.size === 0) return [];
  const needed = new Set<string>();
  const onTrack = (track: NleAnimatedTrack) => {
    if ("ref" in track && declared.has(track.ref)) needed.add(track.ref);
  };
  for (const track of pictureTracks) for (const item of track.items) visitItemAnimations(item, onTrack);
  for (const signal of signals) for (const item of signal.items) visitItemAnimations(item, onTrack);
  for (const rig of rigs) for (const item of rig.items) visitAnimationMap(item.animations, onTrack);
  for (const tr of transitions) visitAnimationMap(tr.animations, onTrack);
  for (const track of audioTracks) {
    visitAnimationMap(track.animations, onTrack);
    for (const send of track.sends ?? []) visitAnimationMap(send.animations, onTrack);
    for (const proc of track.processes ?? []) visitAnimationMap(proc.animations, onTrack);
    for (const item of track.items) visitItemAnimations(item, onTrack);
  }
  for (const bus of audioBuses) {
    visitAnimationMap(bus.animations, onTrack);
    for (const send of bus.sends ?? []) visitAnimationMap(send.animations, onTrack);
    for (const proc of bus.processes ?? []) visitAnimationMap(proc.animations, onTrack);
  }
  if (needed.size === 0) return [];
  const isZero = compare(start, exactTemporalZero()) === 0;
  const result: NleValueChannel[] = [];
  for (const val of parent.values ?? []) {
    if (!needed.has(val.id)) continue;
    if (isZero) {
      result.push(structuredClone(val));
      continue;
    }
    if (val.track.loop !== undefined) {
      throw new Error(`Cannot compound Items referencing looping <val id="${val.id}"> starting after 0s.`);
    }
    const maxAt = val.track.keyframes.reduce((max, kf) => {
      if ("roving" in kf && kf.roving === true) return max;
      const at = (kf as { readonly at: ExactTemporalValue }).at;
      return compare(at, max) > 0 ? at : max;
    }, start);
    const oldDuration = compare(maxAt, start) > 0 ? maxAt : addExactTemporalValues(start, { ticks: "1", timeBase: { numerator: 1, denominator: 1 } });
    const slicedTrack = sliceNleAnimatedTrack(val.track, oldDuration, { start, end: oldDuration }, "end") as NleKeyframeAnimatedTrack;
    result.push({ ...structuredClone(val), track: slicedTrack });
  }
  return result;
}

function collectReferencedSignals(
  parent: NleComposition,
  tracks: readonly NlePictureTrack[],
  transitions: readonly NlePictureTransition[],
  start: ExactTemporalValue,
): { readonly signals: readonly NlePictureSignalTrack[]; readonly transitions: readonly NlePictureTransition[] } {
  const declared = new Map((parent.picture.signals ?? []).map(signal => [signal.id, signal] as const));
  if (declared.size === 0) return { signals: [], transitions: [] };
  const needed = new Set<string>();
  const addInput = (input: NlePictureInput | undefined) => {
    if (input?.source === "signal") add(input.signal);
  };
  const addInputs = (inputs: NlePictureInputs | undefined) => {
    if (inputs === undefined) return;
    for (const input of Object.values(inputs)) addInput(input);
  };
  const addItem = (item: NlePictureItem) => {
    if (item.kind === "adjust") {
      for (const process of item.processes) {
        addInputs(process.pictureInputs);
        if (process.mask?.kind === "picture") addInput(process.mask.input);
      }
      if (item.mask?.kind === "picture") addInput(item.mask.input);
      return;
    }
    if (item.source === "component") addInputs(item.pictureInputs);
    for (const process of item.picture.processes ?? []) {
      addInputs(process.pictureInputs);
      if (process.mask?.kind === "picture") addInput(process.mask.input);
    }
  };
  const add = (signalId: string) => {
    if (needed.has(signalId)) return;
    const signal = declared.get(signalId);
    if (signal === undefined) return;
    needed.add(signalId);
    const sigItemIds = new Set(signal.items.map(item => item.id));
    for (const item of signal.items) addItem(item);
    for (const transition of parent.picture.transitions) {
      if (sigItemIds.has(transition.outgoing) && sigItemIds.has(transition.incoming)) {
        addInputs(transition.pictureInputs);
      }
    }
  };
  for (const track of tracks) for (const item of track.items) addItem(item);
  for (const transition of transitions) addInputs(transition.pictureInputs);
  if (needed.size === 0) return { signals: [], transitions: [] };

  const itemIdMap = new Map<string, string>();
  const copiedSignals: NlePictureSignalTrack[] = [];
  for (const signal of parent.picture.signals ?? []) {
    if (!needed.has(signal.id)) continue;
    const shiftedItems: NlePicturePresentItem[] = [];
    for (const item of signal.items) {
      const itemEnd = nleItemEnd(item);
      if (compare(itemEnd, start) <= 0) continue;
      const newId = `item-${randomUUID()}`;
      itemIdMap.set(item.id, newId);
      if (compare(item.start, start) >= 0) {
        shiftedItems.push({
          ...structuredClone(item),
          id: newId,
          start: subtractExactTemporalValues(item.start, start),
        });
      } else {
        const cutOffset = subtractExactTemporalValues(start, item.start);
        const newDuration = subtractExactTemporalValues(item.duration, cutOffset);
        const sliceRange = { start: cutOffset, end: item.duration };
        const slicedDeps = sliceNleItemDependencies(item, item.duration, sliceRange, "end");
        if (slicedDeps.source === "composition") {
          const slicedComp = sliceNleCompositionTime(slicedDeps, sliceRange);
          shiftedItems.push({
            ...slicedDeps,
            id: newId,
            start: exactTemporalZero(),
            duration: newDuration,
            sourceTime: slicedComp.sourceTime,
            sourceWindow: slicedComp.sourceWindow,
          });
        } else {
          shiftedItems.push({
            ...slicedDeps,
            id: newId,
            start: exactTemporalZero(),
            duration: newDuration,
            sourceTime: sliceNleTimeMapping(slicedDeps.sourceTime, item.duration, sliceRange),
          });
        }
      }
    }
    copiedSignals.push({
      ...structuredClone(signal),
      items: shiftedItems,
    });
  }
  const signalTransitions: NlePictureTransition[] = parent.picture.transitions
    .filter(relation => itemIdMap.has(relation.outgoing) && itemIdMap.has(relation.incoming))
    .map(relation => ({
      ...structuredClone(relation),
      id: `transition-${randomUUID()}`,
      outgoing: itemIdMap.get(relation.outgoing)!,
      incoming: itemIdMap.get(relation.incoming)!,
    }));
  return { signals: copiedSignals, transitions: signalTransitions };
}

export function planCompound(
  project: NleProject,
  parent: NleComposition,
  ids: readonly string[],
  name: string,
  locks: ReadonlySet<string>,
  locale?: string,
  options?: { readonly id?: string; readonly itemId?: string; readonly audioItemId?: string; readonly groupId?: string },
) {
  const effectiveLocks = resolveEffectiveLockedTracks(parent, locks).effective;
  const selected = new Set(ids);
  const pictureEntries = flattenNlePictureTrackEntries(parent.picture.tracks)
    .map(entry => ({ ...entry, track: { ...entry.track, items: entry.track.items.filter(item => selected.has(item.id)) } }))
    .filter(entry => entry.track.items.length > 0);
  const pictureTracks: readonly NlePictureTrack[] = pictureEntries.map(entry => entry.track);
  const audioTracks: readonly NleAudioTrack[] = parent.audio.tracks
    .map(track => ({ ...track, items: track.items.filter(item => selected.has(item.id)) }))
    .filter(track => track.items.length > 0);
  const items: readonly NleItem[] = [
    ...pictureTracks.flatMap(track => track.items),
    ...audioTracks.flatMap(track => track.items),
  ];
  if (items.length === 0 || items.length !== selected.size) throw new Error(nleSessionMessage(locale, "compoundSelectClips"));
  for (const entry of pictureEntries) {
    if (entry.inSpace || entry.parentStackIds.length > 0) {
      throw new Error(`Cannot compound Items inside Picture Container ${entry.spaceId ?? entry.parentStackIds.at(-1)!}; move them to top-level Tracks first.`);
    }
  }
  for (const track of [...pictureTracks, ...audioTracks]) assertWritable(track, effectiveLocks, locale);
  const adjust = pictureTracks.flatMap(track => track.items).find(item => item.kind === "adjust");
  if (adjust !== undefined) throw new Error(nleSessionMessage(locale, "compoundAdjustScope", { name: label(adjust) }));
  for (const item of items) {
    visitItemAnimations(item, track => {
      if ("projectSpace" in track) {
        throw new Error(`Cannot compound Item ${label(item)}: references 3D Space ${track.projectSpace} in parent Composition.`);
      }
    });
  }
  const hasEnabled = pictureTracks.some(track => track.enabled && track.items.some(item => item.kind === "present" && item.enabled))
    || audioTracks.some(track => track.enabled && track.items.some(item => item.enabled));
  if (!hasEnabled) throw new Error(nleSessionMessage(locale, "compoundNeedEnabled"));
  const index = indexNleComposition(parent);
  const requireAll = (members: readonly string[], key: NleSessionMessageKey) => {
    if (!members.some(id => selected.has(id))) return;
    const missing = members.find(id => !selected.has(id));
    if (missing !== undefined) throw new Error(nleSessionMessage(locale, key, { name: label(index.item(missing)!.item) }));
  };
  for (const relation of parent.picture.transitions) requireAll([relation.outgoing, relation.incoming], "compoundRequireTransition");
  for (const relation of parent.audio.crossfades) requireAll([relation.outgoing, relation.incoming], "compoundRequireTransition");
  for (const group of parent.groups) requireAll(group.items, "compoundRequireGroup");
  const transitions = parent.picture.transitions.filter(relation => selected.has(relation.outgoing));
  const crossfades = parent.audio.crossfades.filter(relation => selected.has(relation.outgoing));
  const groups = parent.groups.filter(group => group.items.some(item => selected.has(item)));
  const start = items.reduce((earliest, item) =>
    compareExactTemporalValues(item.start, earliest) < 0 ? item.start : earliest, items[0]!.start);
  const audioBuses = collectReferencedBuses(parent, audioTracks);
  const referencedSignals = collectReferencedSignals(parent, pictureTracks, transitions, start);
  const referencedRigs = collectReferencedRigs(parent, pictureTracks, referencedSignals.signals, [...transitions, ...referencedSignals.transitions], start);
  const referencedVals = collectReferencedVals(
    parent, pictureTracks, referencedSignals.signals, referencedRigs,
    [...transitions, ...referencedSignals.transitions], audioTracks, audioBuses, start,
  );
  const child: NleComposition = {
    id: options?.id ?? `composition-${randomUUID()}`, name,
    ...(referencedVals.length === 0 ? {} : { values: [...referencedVals] }),
    picture: {
      canvas: structuredClone(parent.picture.canvas),
      ...(parent.picture.colorSpace === undefined ? {} : { colorSpace: parent.picture.colorSpace }),
      ...(parent.picture.displayTransform === undefined ? {} : { displayTransform: parent.picture.displayTransform }),
      tracks: pictureTracks.map(track => ({
        ...structuredClone(track), id: `track-${randomUUID()}`, items: track.items.map(item => ({
          ...structuredClone(item), start: subtractExactTemporalValues(item.start, start),
        })),
      })),
      ...(referencedSignals.signals.length === 0 ? {} : { signals: [...referencedSignals.signals] }),
      ...(referencedRigs.length === 0 ? {} : { rigs: [...referencedRigs] }),
      transitions: [...structuredClone(transitions), ...referencedSignals.transitions],
    },
    audio: {
      tracks: audioTracks.map(track => ({
        ...structuredClone(track), id: `track-${randomUUID()}`, items: track.items.map(item => ({
          ...structuredClone(item), start: subtractExactTemporalValues(item.start, start),
        })),
      })),
      buses: [...audioBuses],
      crossfades: structuredClone(crossfades),
    },
    groups: structuredClone(groups),
  };
  const childDuration = nleCompositionDuration(project, child);
  if (compare(childDuration, exactTemporalZero()) <= 0) throw new Error(nleSessionMessage(locale, "compoundNeedEnabled"));
  const end = addExactTemporalValues(start, childDuration);
  const hasFreeSpan = (full: NleTrack) =>
    full.items.every(item => selected.has(item.id) || compare(nleItemEnd(item), start) <= 0 || compare(end, item.start) <= 0);
  const placement: NleCommand[] = [];
  let pictureSlot: ReplacementSlot | undefined;
  let outerPictureTrack: NlePictureTrack | undefined;
  if (pictureTracks.length > 0) {
    const preferredPicture = pictureTracks[0]!;
    const fullPicture = findNlePictureTrack(parent.picture.tracks, preferredPicture.id)!;
    const reusePicture = pictureTracks.length === 1
      && preferredPicture.enabled && hasFreeSpan(fullPicture);
    const pictureIds = new Set(pictureTracks.flatMap(track => track.items.map(item => item.id)));
    pictureSlot = replacementSlot(parent, pictureIds, preferredPicture, reusePicture, locale);
    if (pictureSlot.kind === "tracks") {
      outerPictureTrack = { kind: "picture", id: `track-${randomUUID()}`, name, enabled: true, items: [] };
      placement.push(...addPictureTrackBlock(parent, [outerPictureTrack], pictureSlot.beforeTrack));
    }
  }
  let audioTargetTrackId: string | undefined;
  let audioBefore: string | undefined;
  if (audioTracks.length > 0) {
    const preferredAudio = audioTracks[0]!;
    const fullAudio = parent.audio.tracks.find(track => track.id === preferredAudio.id)!;
    const reuseAudio = audioTracks.length === 1 && preferredAudio.enabled && hasFreeSpan(fullAudio)
      && (preferredAudio.processes?.length ?? 0) === 0 && (preferredAudio.sends?.length ?? 0) === 0
      && preferredAudio.audioBus === undefined;
    if (reuseAudio) {
      audioTargetTrackId = preferredAudio.id;
      audioBefore = fullAudio.items.find(item => !selected.has(item.id) && compare(item.start, start) >= 0)?.id;
    } else {
      const outerAudioTrack: NleAudioTrack = { kind: "audio", id: `track-${randomUUID()}`, name, enabled: true, items: [] };
      placement.push({ kind: "audio-track.add", composition: parent.id, track: outerAudioTrack });
      audioTargetTrackId = outerAudioTrack.id;
    }
  }
  const commands: NleCommand[] = [
    ...placement,
    ...transitions.map(relation => ({ kind: "picture-transition.remove" as const, id: relation.id })),
    ...crossfades.map(relation => ({ kind: "audio-crossfade.remove" as const, id: relation.id })),
    { kind: "item.remove", ids: [...selected] },
    { kind: "composition.add", composition: child },
  ];
  const prepared = placement.length === 0 ? project : applyNleTransaction(project, { commands: placement });
  let pictureItemId: string | undefined;
  let audioItemId: string | undefined;
  if (pictureSlot !== undefined) {
    pictureItemId = options?.itemId ?? `compound-${randomUUID()}`;
    const trackId = pictureSlot.kind === "item" ? pictureSlot.track : outerPictureTrack!.id;
    const before = pictureSlot.kind === "item" ? pictureSlot.before : undefined;
    const materialized = createCompositionMaterialization(prepared, {
      id: pictureItemId, track: trackId, composition: child, at: start,
    });
    for (const command of materialized.commands) {
      commands.push(command.kind === "picture-item.add"
        ? { ...command, item: { ...command.item, name }, ...(before === undefined ? {} : { before }) }
        : command);
    }
  }
  if (audioTargetTrackId !== undefined) {
    audioItemId = options?.audioItemId ?? (pictureSlot === undefined ? options?.itemId : undefined) ?? `compound-${randomUUID()}`;
    const materialized = createCompositionMaterialization(prepared, {
      id: audioItemId, track: audioTargetTrackId, composition: child, at: start,
    });
    for (const command of materialized.commands) {
      commands.push(command.kind === "audio-item.add"
        ? { ...command, item: { ...command.item, name }, ...(audioBefore === undefined ? {} : { before: audioBefore }) }
        : command);
    }
  }
  if (pictureItemId !== undefined && audioItemId !== undefined) {
    commands.push({
      kind: "group.add",
      composition: parent.id,
      group: { id: options?.groupId ?? `group-${randomUUID()}`, items: [pictureItemId, audioItemId] },
    });
  }
  return { commands, item: (pictureItemId ?? audioItemId)!, composition: child.id,
    ...(pictureItemId !== undefined && audioItemId !== undefined ? { audioItem: audioItemId } : {}) };
}

function nestedItem(parent: NleComposition, id: string) {
  const located = indexNleComposition(parent).item(id);
  if (located === undefined || located.item.kind !== "present" || located.item.source !== "composition") {
    throw new Error(`NLE Item ${id} is not a Composition Present in ${parent.id}.`);
  }
  return located as
    | { readonly medium: "picture"; readonly composition: NleComposition; readonly track: NlePictureTrack; readonly item: Extract<NleCompositionItem, { readonly picture: unknown }> }
    | { readonly medium: "signal"; readonly composition: NleComposition; readonly track: NlePictureSignalTrack; readonly item: Extract<NleCompositionItem, { readonly picture: unknown }> }
    | { readonly medium: "audio"; readonly composition: NleComposition; readonly track: NleAudioTrack; readonly item: Exclude<NleCompositionItem, { readonly picture: unknown }> };
}

export function planCopyComposition(project: NleProject, id: string, copyId?: string) {
  const sources = new Map(project.compositions.map(composition => [composition.id, composition] as const));
  if (!sources.has(id)) throw new Error(`Unknown NLE Composition ${id}.`);
  const ids = new Map<string, string>();
  const collect = (source: string) => {
    if (ids.has(source)) return;
    ids.set(source, source === id && copyId !== undefined ? copyId : `composition-${randomUUID()}`);
    const comp = sources.get(source)!;
    for (const dep of enumerateNleCompositionDependencies(comp)) collect(dep.target);
  };
  collect(id);
  const composition = ids.get(id)!;
  const names = new Set(project.compositions.map(entry => entry.name));
  const commands: NleCommand[] = [...ids].map(([source, copy]) => {
    const definition = copyDefinition(sources.get(source)!, copy, ids);
    // A language-neutral ordinal keeps persisted names out of any one locale.
    let name = `${definition.name} 2`;
    for (let number = 3; names.has(name); number++) name = `${definition.name} ${number}`;
    names.add(name);
    return { kind: "composition.add", composition: { ...definition, name } };
  });
  return { commands, composition };
}

export function planUniqueComposition(project: NleProject, parent: NleComposition, id: string, locks: ReadonlySet<string>, locale?: string) {
  const effectiveLocks = resolveEffectiveLockedTracks(parent, locks).effective;
  const located = nestedItem(parent, id);
  assertWritable(located.track, effectiveLocks, locale);
  const { commands, composition } = planCopyComposition(project, located.item.composition);
  const replace: NleCommand = located.medium === "picture" || located.medium === "signal"
    ? { kind: "picture-item.replace", item: { ...structuredClone(located.item), composition } }
    : { kind: "audio-item.replace", item: { ...structuredClone(located.item), composition } };
  return { commands: [...commands, replace], composition, item: located.item.id };
}

export function compositionEntry(project: NleProject, parent: NleComposition, id: string, at: ExactTemporalValue) {
  const { item } = nestedItem(parent, id);
  const source = project.compositions.find(composition => composition.id === item.composition)!;
  const duration = resolveNleCompositionSignals(project, source).sourceEnd;
  const zero = exactTemporalZero();
  if (compare(duration, zero) <= 0) return { composition: source.id, frame: 0 };
  const first = nleVisibleCompositionTime(item).pieces[0]?.target.start ?? zero;
  const offset = subtractExactTemporalValues(at, item.start);
  const local = compare(offset, zero) >= 0 && compare(offset, item.duration) < 0 ? offset : first;
  const evaluate = createRationalTemporalMapEvaluator(nleCompositionSourceMap(item, { id: source.id, duration }));
  const sample = evaluate(exactTemporalRational(local), "after") ?? evaluate(exactTemporalRational(first), "after");
  if (sample === undefined) return { composition: source.id, frame: 0 };
  const position = sample.position;
  const frames = position.numerator * BigInt(project.editRate.numerator);
  const unit = position.denominator * BigInt(project.editRate.denominator);
  const frame = frames / unit - (sample.sourceSide === "before" && frames % unit === 0n ? 1n : 0n);
  return { composition: source.id, frame: Math.max(0, Number(frame)) };
}

function identityPlacement(project: NleProject, item: NleCompositionItem, parent: NleComposition, source: NleComposition): boolean {
  const { pieces } = nleVisibleCompositionTime(item);
  const only = pieces[0];
  const zero = exactTemporalZero();
  const compare = compareExactTemporalValues;
  if (pieces.length !== 1 || only === undefined || !("rate" in only)
    || only.wrap !== undefined || only.rate.numerator !== only.rate.denominator
    || compare(only.sourceAtStart, zero) !== 0 || compare(only.target.start, zero) !== 0
    || compare(only.target.end, item.duration) !== 0 || compare(item.duration, resolveNleCompositionSignals(project, source).sourceEnd) !== 0) {
    return false;
  }
  if (!("picture" in item)) return true;
  const { frame, transform } = item.picture;
  return (frame.cropLeft ?? 0) === 0 && (frame.cropTop ?? 0) === 0
    && (frame.cropRight ?? 0) === 0 && (frame.cropBottom ?? 0) === 0
    && (frame.contentX ?? 0.5) === 0.5 && (frame.contentY ?? 0.5) === 0.5
    && (transform?.x ?? 0) === 0 && (transform?.y ?? 0) === 0 && (transform?.z ?? 0) === 0
    && (transform?.scaleX ?? 1) === 1 && (transform?.scaleY ?? 1) === 1
    && (transform?.rotationX ?? 0) === 0 && (transform?.rotationY ?? 0) === 0
    && (transform?.rotationZ ?? 0) % 360 === 0
    && transform?.backfaceVisible !== false && transform?.mirrored !== true
    && transform?.parent === undefined
    && frame.width === parent.picture.canvas.width && frame.height === parent.picture.canvas.height
    && frame.width === source.picture.canvas.width && frame.height === source.picture.canvas.height;
}

function shiftPictureLayersForExplode(
  layers: readonly NlePictureLayer[],
  offset: ExactTemporalValue,
  hostEnabled: boolean,
): readonly NlePictureLayer[] {
  const walk = (entries: readonly NlePictureLayer[]): NlePictureLayer[] => {
    const out: NlePictureLayer[] = [];
    for (const layer of entries) {
      if (isNlePictureStack(layer)) {
        const tracks = walk(layer.tracks);
        if (tracks.length === 0) continue;
        const animations = shiftCompClockAnimationMap(layer.animations, offset);
        if (layer.isolate) {
          const processes = layer.processes?.map(proc => {
            const procAnims = shiftCompClockAnimationMap(proc.animations, offset);
            const procMaskAnims = proc.mask === undefined ? undefined : shiftCompClockAnimationMap(proc.mask.animations, offset);
            const procMask = proc.mask === undefined
              ? undefined
              : procMaskAnims === undefined
                ? proc.mask
                : { ...proc.mask, animations: procMaskAnims };
            return {
              ...proc,
              ...(proc.activeRange === undefined ? {} : {
                activeRange: {
                  start: addExactTemporalValues(proc.activeRange.start, offset),
                  end: addExactTemporalValues(proc.activeRange.end, offset),
                },
              }),
              ...(procAnims === undefined ? {} : { animations: procAnims }),
              ...(procMask === undefined ? {} : { mask: procMask }),
            };
          });
          const layerMaskAnims = layer.mask === undefined ? undefined : shiftCompClockAnimationMap(layer.mask.animations, offset);
          const mask = layer.mask === undefined
            ? undefined
            : layerMaskAnims === undefined
              ? layer.mask
              : { ...layer.mask, animations: layerMaskAnims };
          out.push({
            ...layer,
            enabled: hostEnabled && layer.enabled,
            ...(animations === undefined ? {} : { animations }),
            ...(processes === undefined ? {} : { processes }),
            ...(mask === undefined ? {} : { mask }),
            tracks,
          });
        } else {
          out.push({
            ...layer,
            enabled: hostEnabled && layer.enabled,
            ...(animations === undefined ? {} : { animations }),
            tracks,
          });
        }
        continue;
      }
      if (isNlePictureSpace(layer)) {
        const tracks = layer.tracks
          .filter(track => track.items.length > 0)
          .map(track => ({
            ...track,
            enabled: hostEnabled && track.enabled,
            items: track.items.map(member => ({ ...member, start: addExactTemporalValues(member.start, offset) })),
          }));
        if (tracks.length === 0) continue;
        const animations = shiftCompClockAnimationMap(layer.animations, offset);
        const spaceMaskAnims = layer.mask === undefined ? undefined : shiftCompClockAnimationMap(layer.mask.animations, offset);
        const mask = layer.mask === undefined
          ? undefined
          : spaceMaskAnims === undefined
            ? layer.mask
            : { ...layer.mask, animations: spaceMaskAnims };
        const camera = layer.camera === undefined
          ? undefined
          : {
              ...layer.camera,
              items: layer.camera.items.map(shot => ({ ...shot, start: addExactTemporalValues(shot.start, offset) })),
            };
        out.push({
          ...layer,
          enabled: hostEnabled && layer.enabled,
          ...(camera === undefined ? {} : { camera }),
          ...(animations === undefined ? {} : { animations }),
          ...(mask === undefined ? {} : { mask }),
          tracks,
        });
        continue;
      }
      if (layer.items.length === 0) continue;
      out.push({
        ...layer,
        enabled: hostEnabled && layer.enabled,
        items: layer.items.map(member => ({ ...member, start: addExactTemporalValues(member.start, offset) })),
      });
    }
    return out;
  };
  return walk(layers);
}

function addPictureLayerBlock(parent: NleComposition, layers: readonly NlePictureLayer[], before: string | undefined): NleCommand[] {
  return layers.map(layer => {
    if (isNlePictureStack(layer)) {
      return { kind: "picture-stack.add", composition: parent.id, stack: layer as NlePictureStack, ...(before === undefined ? {} : { before }) };
    }
    if (isNlePictureSpace(layer)) {
      return { kind: "picture-space.add", composition: parent.id, space: layer as NlePictureSpace, ...(before === undefined ? {} : { before }) };
    }
    return { kind: "picture-track.add", composition: parent.id, track: layer, ...(before === undefined ? {} : { before }) };
  });
}

export function planExplodeComposition(project: NleProject, parent: NleComposition, id: string, locks: ReadonlySet<string>, locale?: string) {
  const effectiveLocks = resolveEffectiveLockedTracks(parent, locks).effective;
  const located = nestedItem(parent, id);
  const { item, track } = located;
  assertWritable(track, effectiveLocks, locale);
  const source = project.compositions.find(composition => composition.id === item.composition)!;
  if (!item.enabled) throw new Error(nleSessionMessage(locale, "explodeEnableFirst"));
  const index = indexNleComposition(parent);
  const group = parent.groups.find(group => group.items.includes(item.id));
  const partner = group !== undefined && group.items.length === 2
    ? (() => {
        const otherId = group.items.find(member => member !== item.id)!;
        const other = index.item(otherId);
        if (other === undefined || other.item.kind !== "present" || other.item.source !== "composition"
          || other.item.composition !== item.composition || other.medium === located.medium
          || compare(other.item.start, item.start) !== 0 || compare(other.item.duration, item.duration) !== 0) {
          return undefined;
        }
        return other as ReturnType<typeof nestedItem>;
      })()
    : undefined;
  const targets = partner === undefined ? [located] : [located, partner];
  const pictureTarget = targets.find((entry): entry is Extract<typeof entry, { readonly medium: "picture" | "signal" }> =>
    entry.medium === "picture" || entry.medium === "signal");
  const audioTarget = targets.find((entry): entry is Extract<typeof entry, { readonly medium: "audio" }> => entry.medium === "audio");
  for (const entry of targets) {
    assertWritable(entry.track, effectiveLocks, locale);
    if (!entry.item.enabled) throw new Error(nleSessionMessage(locale, "explodeEnableFirst"));
    if ((entry.medium === "picture" || entry.medium === "signal") && entry.item.picture.processes?.some(process => process.enabled)) {
      throw new Error(nleSessionMessage(locale, "explodeDisableOuter"));
    }
    if (entry.medium === "audio" && entry.item.processes?.some(process => process.enabled)) {
      throw new Error(nleSessionMessage(locale, "explodeDisableOuter"));
    }
    if (!identityPlacement(project, entry.item, parent, source)) throw new Error(nleSessionMessage(locale, "explodeIdentityRequired"));
    if (index.transitionParticipants(entry.item.id).length > 0 || index.crossfadeParticipants(entry.item.id).length > 0) {
      throw new Error(nleSessionMessage(locale, "explodeRemoveTransition"));
    }
  }
  if (pictureTarget !== undefined && (source.picture.colorSpace ?? "srgb") !== (parent.picture.colorSpace ?? "srgb")) {
    throw new Error(
      `Cannot explode Composition ${source.id}: working colorSpace "${source.picture.colorSpace ?? "srgb"}" differs from parent "${parent.picture.colorSpace ?? "srgb"}".`,
    );
  }
  const childPictureTracks = pictureTarget === undefined ? [] : flattenNlePictureTracks(source.picture.tracks).filter(t => t.items.length > 0);
  const childAudioTracks = audioTarget === undefined ? [] : source.audio.tracks.filter(t => t.items.length > 0);
  const childItems: readonly NleItem[] = [
    ...childPictureTracks.flatMap(t => t.items),
    ...childAudioTracks.flatMap(t => t.items),
  ];
  if (childItems.length === 0) throw new Error(nleSessionMessage(locale, "explodeEmpty"));
  const adjust = childPictureTracks.flatMap(t => t.items).find(member => member.kind === "adjust");
  if (adjust !== undefined) throw new Error(nleSessionMessage(locale, "explodeAdjustScope", { name: label(adjust) }));
  if (pictureTarget?.medium === "signal") {
    const hasContainers = source.picture.tracks.some(layer => isNlePictureStack(layer) || isNlePictureSpace(layer));
    if (hasContainers || childPictureTracks.length > 1) {
      throw new Error(`Cannot explode multi-layer or container Composition ${source.id} into Signal Track ${pictureTarget.track.id}.`);
    }
  }
  if (audioTarget !== undefined) {
    const bus = source.audio.buses[0];
    if (bus !== undefined) throw new Error(nleSessionMessage(locale, "explodeBusScope", { name: bus.name }));
  }
  if (group !== undefined && partner === undefined) {
    for (const member of group.items) {
      const memberItem = index.item(member);
      if (memberItem !== undefined) assertWritable(memberItem.track, effectiveLocks, locale);
      else {
        const rigItem = index.rigItem(member);
        if (rigItem !== undefined) assertWritable(rigItem.rig as unknown as NlePictureSignalTrack, effectiveLocks, locale);
        const camItem = index.cameraItem(member);
        if (camItem !== undefined) assertWritable(camItem.camera as unknown as NlePictureSignalTrack, effectiveLocks, locale);
      }
    }
  }
  const existingValIds = new Set((parent.values ?? []).map(val => val.id));
  const valIds = new Map<string, string>();
  for (const val of source.values ?? []) {
    if (existingValIds.has(val.id)) {
      const remapped = `val-${randomUUID()}`;
      valIds.set(val.id, remapped);
      existingValIds.add(remapped);
    } else {
      valIds.set(val.id, val.id);
      existingValIds.add(val.id);
    }
  }
  const copy = copyDefinition(source, source.id, undefined, valIds);
  const expandedLayers: readonly NlePictureLayer[] = pictureTarget === undefined
    ? []
    : shiftPictureLayersForExplode(copy.picture.tracks, item.start, pictureTarget.track.enabled);
  const expandedPictureTracks = flattenNlePictureTracks(expandedLayers);
  const expandedAudio: readonly NleAudioTrack[] = audioTarget === undefined ? [] : copy.audio.tracks
    .filter(childTrack => childTrack.items.length > 0)
    .map(childTrack => {
      const trackAnims = shiftCompClockAnimationMap(childTrack.animations, item.start);
      const sends = childTrack.sends?.map(send => {
        const sendAnims = shiftCompClockAnimationMap(send.animations, item.start);
        return sendAnims === undefined ? send : { ...send, animations: sendAnims };
      });
      return {
        ...childTrack,
        enabled: audioTarget.track.enabled && childTrack.enabled,
        ...(audioTarget.track.audioBus === undefined ? {} : { audioBus: audioTarget.track.audioBus }),
        ...(trackAnims === undefined ? {} : { animations: trackAnims }),
        ...(sends === undefined ? {} : { sends }),
        items: childTrack.items.map(member => ({ ...member, start: addExactTemporalValues(member.start, item.start) })),
      };
    });
  const expandedSignals: readonly NlePictureSignalTrack[] = pictureTarget === undefined ? [] : (copy.picture.signals ?? []).map(signal => ({
    ...signal,
    enabled: pictureTarget.track.enabled && signal.enabled,
    items: signal.items.map(member => ({ ...member, start: addExactTemporalValues(member.start, item.start) })),
  }));
  const expandedRigs: readonly NlePictureRigTrack[] = pictureTarget === undefined ? [] : (copy.picture.rigs ?? []).map(rig => ({
    ...rig,
    enabled: pictureTarget.track.enabled && rig.enabled,
    items: rig.items.map(member => ({ ...member, start: addExactTemporalValues(member.start, item.start) })),
  }));
  const expandedVals: readonly NleValueChannel[] = (copy.values ?? []).map(val => ({
    ...val,
    track: shiftCompClockTrackForward(val.track, item.start),
  }));
  const keptIds = new Set([
    ...expandedPictureTracks.flatMap(childTrack => childTrack.items.map(member => member.id)),
    ...flattenNlePictureSpaces(expandedLayers).flatMap(space => (space.camera?.items ?? []).map(shot => shot.id)),
    ...expandedSignals.flatMap(signal => signal.items.map(member => member.id)),
    ...expandedRigs.flatMap(rig => rig.items.map(member => member.id)),
    ...expandedAudio.flatMap(childTrack => childTrack.items.map(member => member.id)),
  ]);
  const commands: NleCommand[] = [];
  for (const val of expandedVals) {
    commands.push({ kind: "val.add", composition: parent.id, val });
  }
  for (const rig of expandedRigs) {
    commands.push({ kind: "picture-rig.add", composition: parent.id, rig });
  }
  for (const signal of expandedSignals) {
    commands.push({ kind: "picture-signal.add", composition: parent.id, signal });
  }
  if (pictureTarget !== undefined && expandedLayers.length > 0) {
    if (pictureTarget.medium === "signal") {
      const onlyTrack = expandedLayers[0] as NlePictureTrack;
      const before = pictureTarget.track.items.find(member => member.id !== pictureTarget.item.id && compare(member.start, item.start) >= 0)?.id;
      for (const member of onlyTrack.items) {
        commands.push({ kind: "picture-item.add", track: pictureTarget.track.id, item: member, ...(before === undefined ? {} : { before }) });
      }
    } else {
      const onlyLayer = expandedLayers.length === 1 ? expandedLayers[0] : undefined;
      const reuse = onlyLayer !== undefined && !isNlePictureStack(onlyLayer) && !isNlePictureSpace(onlyLayer)
        && onlyLayer.enabled === pictureTarget.track.enabled;
      const slot = replacementSlot(parent, new Set([pictureTarget.item.id]), pictureTarget.track, reuse, locale);
      commands.push(...(slot.kind === "item" && onlyLayer !== undefined && !isNlePictureStack(onlyLayer) && !isNlePictureSpace(onlyLayer)
        ? onlyLayer.items.map(member => ({ kind: "picture-item.add" as const, track: slot.track, item: member, ...(slot.before === undefined ? {} : { before: slot.before }) }))
        : addPictureLayerBlock(parent, expandedLayers, slot.kind === "tracks" ? slot.beforeTrack : undefined)));
    }
  }
  if (audioTarget !== undefined && expandedAudio.length > 0) {
    const [first] = expandedAudio;
    const hostAudio = audioTarget.track;
    const reuse = expandedAudio.length === 1 && first !== undefined
      && first.enabled === hostAudio.enabled
      && (first.processes?.length ?? 0) === 0 && (first.sends?.length ?? 0) === 0
      && (first.audioBus ?? defaultNleAudioBusId) === (hostAudio.audioBus ?? defaultNleAudioBusId);
    if (reuse) {
      const before = hostAudio.items.find(member => member.id !== audioTarget.item.id && compare(member.start, item.start) >= 0)?.id;
      for (const member of first!.items) {
        commands.push({ kind: "audio-item.add", track: hostAudio.id, item: member, ...(before === undefined ? {} : { before }) });
      }
    } else {
      commands.push(...addAudioTrackBlock(parent, expandedAudio, undefined));
    }
  }
  const items: readonly NleItem[] = [
    ...expandedPictureTracks.flatMap(childTrack => childTrack.items),
    ...expandedAudio.flatMap(childTrack => childTrack.items),
  ];
  if (group !== undefined && partner === undefined) {
    commands.push({ kind: "group.replace", composition: parent.id, group: {
      ...group, items: group.items.flatMap(member => member === item.id ? items.map(value => value.id) : [member]),
    } });
  } else {
    for (const childGroup of copy.groups) {
      const members = childGroup.items.filter(member => keptIds.has(member));
      if (members.length >= 2) commands.push({ kind: "group.add", composition: parent.id, group: { ...childGroup, items: members } });
    }
  }
  commands.push(
    { kind: "item.remove", ids: targets.map(entry => entry.item.id) },
    ...copy.picture.transitions.filter(transition => keptIds.has(transition.outgoing) && keptIds.has(transition.incoming))
      .map(transition => ({ kind: "picture-transition.add" as const, composition: parent.id, transition })),
    ...copy.audio.crossfades.filter(crossfade => keptIds.has(crossfade.outgoing) && keptIds.has(crossfade.incoming))
      .map(crossfade => ({ kind: "audio-crossfade.add" as const, composition: parent.id, crossfade })),
  );
  return { commands, item: items[0]!.id, count: items.length };
}
