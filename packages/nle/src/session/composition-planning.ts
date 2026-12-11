import { randomUUID } from "node:crypto";
import {
  applyNleTransaction, createCompositionMaterialization, indexNleComposition, nleCompositionDuration, nleCompositionSourceMap,
  defaultNleAudioBusId, nleItemEnd, nleVisibleCompositionTime, resolveNleCompositionSignals,
  type NleAudioBus, type NleAudioTrack, type NleCommand, type NleComposition, type NleCompositionItem, type NleItem,
  type NlePictureItem, type NlePictureTrack, type NleProject, type NleTrack,
} from "../index.js";
import {
  addExactTemporalValues, compareExactTemporalValues, createRationalTemporalMapEvaluator, exactTemporalRational,
  exactTemporalZero, subtractExactTemporalValues, type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import { nleSessionMessage, type NleSessionMessageKey } from "./messages.js";

export function projectCompositionTabs(project: NleProject, active: string) {
  const parents = new Map<string, Set<string>>();
  for (const composition of project.compositions) {
    for (const track of [...composition.picture.tracks, ...composition.audio.tracks]) {
      for (const item of track.items) {
        if (item.kind !== "present" || item.source !== "composition") continue;
        const sources = parents.get(item.composition) ?? new Set<string>();
        sources.add(composition.id);
        parents.set(item.composition, sources);
      }
    }
  }
  // Inserting an ancestor into the active Composition would close a reference cycle.
  const blocked = new Set<string>();
  const visit = (id: string) => {
    if (blocked.has(id)) return;
    blocked.add(id);
    for (const parent of parents.get(id) ?? []) visit(parent);
  };
  visit(active);
  return project.compositions.map(composition => ({
    id: composition.id, name: composition.name, canvas: composition.picture.canvas, referenced: parents.has(composition.id),
    canInsert: !blocked.has(composition.id)
      && compareExactTemporalValues(nleCompositionDuration(project, composition), exactTemporalZero()) > 0,
  }));
}

function copyDefinition(source: NleComposition, id: string, definitions?: ReadonlyMap<string, string>): NleComposition {
  const ids = new Map([
    ...source.picture.tracks.flatMap(track => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
    ...source.audio.tracks.flatMap(track => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
  ]);
  return {
    ...structuredClone(source), id,
    picture: {
      canvas: structuredClone(source.picture.canvas),
      tracks: source.picture.tracks.map(track => ({
        ...structuredClone(track), id: `track-${randomUUID()}`, items: track.items.map(item => ({
          ...structuredClone(item),
          id: ids.get(item.id)!,
          ...(definitions !== undefined && item.kind === "present" && item.source === "composition"
            ? { composition: definitions.get(item.composition)! } : {}),
        })),
      })),
      transitions: source.picture.transitions.map(relation => ({
        ...structuredClone(relation), id: `transition-${randomUUID()}`,
        outgoing: ids.get(relation.outgoing)!, incoming: ids.get(relation.incoming)!,
      })),
    },
    audio: {
      tracks: source.audio.tracks.map(track => ({
        ...structuredClone(track), id: `track-${randomUUID()}`, items: track.items.map(item => ({
          ...structuredClone(item),
          id: ids.get(item.id)!,
          ...(definitions !== undefined && item.source === "composition"
            ? { composition: definitions.get(item.composition)! } : {}),
        })),
      })),
      buses: structuredClone(source.audio.buses),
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

function assertWritable(track: NleTrack, locks: ReadonlySet<string>, locale?: string) {
  if (locks.has(track.id)) throw new Error(nleSessionMessage(locale, "trackLocked", { name: track.name ?? track.id }));
}

type ReplacementSlot =
  | { readonly kind: "item"; readonly track: string; readonly before: string | undefined }
  | { readonly kind: "tracks"; readonly beforeTrack: string | undefined };

function replacementSlot(parent: NleComposition, replaced: ReadonlySet<string>, preferredTrack: NlePictureTrack, reuse: boolean, locale?: string): ReplacementSlot {
  const entries = parent.picture.tracks.flatMap(track => track.items.map(item => ({ track, item })));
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
  for (const track of parent.picture.tracks) {
    gaps.push({ position: offset, before: track.id });
    if (reuse && track.id === preferredTrack.id) {
      const slots = Array.from({ length: track.items.length + 1 }, (_, index) => ({ position: offset + index, index }));
      const slot = closest(slots);
      if (slot !== undefined) {
        return { kind: "item", track: track.id, before: track.items.slice(slot.index).find(item => !replaced.has(item.id))?.id };
      }
    }
    offset += track.items.length;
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

export function planCompound(project: NleProject, parent: NleComposition, ids: readonly string[], name: string, locks: ReadonlySet<string>, locale?: string) {
  const selected = new Set(ids);
  const pictureTracks: readonly NlePictureTrack[] = parent.picture.tracks
    .map(track => ({ ...track, items: track.items.filter(item => selected.has(item.id)) }))
    .filter(track => track.items.length > 0);
  const audioTracks: readonly NleAudioTrack[] = parent.audio.tracks
    .map(track => ({ ...track, items: track.items.filter(item => selected.has(item.id)) }))
    .filter(track => track.items.length > 0);
  const items: readonly NleItem[] = [
    ...pictureTracks.flatMap(track => track.items),
    ...audioTracks.flatMap(track => track.items),
  ];
  if (items.length === 0 || items.length !== selected.size) throw new Error(nleSessionMessage(locale, "compoundSelectClips"));
  for (const track of [...pictureTracks, ...audioTracks]) assertWritable(track, locks, locale);
  const adjust = pictureTracks.flatMap(track => track.items).find(item => item.kind === "adjust");
  if (adjust !== undefined) throw new Error(nleSessionMessage(locale, "compoundAdjustScope", { name: label(adjust) }));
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
  const child: NleComposition = {
    id: `composition-${randomUUID()}`, name,
    picture: {
      canvas: structuredClone(parent.picture.canvas),
      tracks: pictureTracks.map(track => ({
        ...structuredClone(track), id: `track-${randomUUID()}`, items: track.items.map(item => ({
          ...structuredClone(item), start: subtractExactTemporalValues(item.start, start),
        })),
      })),
      transitions: structuredClone(transitions),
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
    const fullPicture = parent.picture.tracks.find(track => track.id === preferredPicture.id)!;
    const reusePicture = pictureTracks.length === 1 && preferredPicture.role === "picture"
      && preferredPicture.enabled && hasFreeSpan(fullPicture);
    const pictureIds = new Set(pictureTracks.flatMap(track => track.items.map(item => item.id)));
    pictureSlot = replacementSlot(parent, pictureIds, preferredPicture, reusePicture, locale);
    if (pictureSlot.kind === "tracks") {
      outerPictureTrack = { id: `track-${randomUUID()}`, name, role: "picture", enabled: true, items: [] };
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
      const outerAudioTrack: NleAudioTrack = { id: `track-${randomUUID()}`, name, enabled: true, items: [] };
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
    pictureItemId = `compound-${randomUUID()}`;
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
    audioItemId = `compound-${randomUUID()}`;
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
      group: { id: `group-${randomUUID()}`, items: [pictureItemId, audioItemId] },
    });
  }
  return { commands, item: (pictureItemId ?? audioItemId)!, composition: child.id };
}

function nestedItem(parent: NleComposition, id: string) {
  const located = indexNleComposition(parent).item(id);
  if (located === undefined || located.item.kind !== "present" || located.item.source !== "composition") {
    throw new Error(`NLE Item ${id} is not a Composition Present in ${parent.id}.`);
  }
  return located as
    | { readonly medium: "picture"; readonly composition: NleComposition; readonly track: NlePictureTrack; readonly item: Extract<NleCompositionItem, { readonly picture: unknown }> }
    | { readonly medium: "audio"; readonly composition: NleComposition; readonly track: NleAudioTrack; readonly item: Exclude<NleCompositionItem, { readonly picture: unknown }> };
}

export function planCopyComposition(project: NleProject, id: string) {
  const sources = new Map(project.compositions.map(composition => [composition.id, composition] as const));
  if (!sources.has(id)) throw new Error(`Unknown NLE Composition ${id}.`);
  const ids = new Map<string, string>();
  const collect = (source: string) => {
    if (ids.has(source)) return;
    ids.set(source, `composition-${randomUUID()}`);
    const comp = sources.get(source)!;
    for (const track of [...comp.picture.tracks, ...comp.audio.tracks]) {
      for (const member of track.items) {
        if (member.kind === "present" && member.source === "composition") collect(member.composition);
      }
    }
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
  const located = nestedItem(parent, id);
  assertWritable(located.track, locks, locale);
  const { commands, composition } = planCopyComposition(project, located.item.composition);
  const replace: NleCommand = located.medium === "picture"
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
  const { crop, layout } = item.picture;
  return !Object.values(crop ?? {}).some(inset => (inset ?? 0) > 0)
    && layout.x === 0 && layout.y === 0
    && (layout.rotationX ?? 0) === 0 && (layout.rotationY ?? 0) === 0
    && (layout.rotationZ ?? 0) % 360 === 0 && layout.backfaceVisible !== false && layout.mirrored !== true
    && layout.width === parent.picture.canvas.width && layout.height === parent.picture.canvas.height
    && layout.width === source.picture.canvas.width && layout.height === source.picture.canvas.height;
}

export function planExplodeComposition(project: NleProject, parent: NleComposition, id: string, locks: ReadonlySet<string>, locale?: string) {
  const located = nestedItem(parent, id);
  const { item, track } = located;
  assertWritable(track, locks, locale);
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
  const pictureTarget = targets.find((entry): entry is Extract<typeof entry, { readonly medium: "picture" }> => entry.medium === "picture");
  const audioTarget = targets.find((entry): entry is Extract<typeof entry, { readonly medium: "audio" }> => entry.medium === "audio");
  for (const entry of targets) {
    assertWritable(entry.track, locks, locale);
    if (!entry.item.enabled) throw new Error(nleSessionMessage(locale, "explodeEnableFirst"));
    if (entry.medium === "picture" && entry.item.picture.processes?.some(process => process.enabled)) {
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
  const childPictureTracks = pictureTarget === undefined ? [] : source.picture.tracks.filter(t => t.items.length > 0);
  const childAudioTracks = audioTarget === undefined ? [] : source.audio.tracks.filter(t => t.items.length > 0);
  const childItems: readonly NleItem[] = [
    ...childPictureTracks.flatMap(t => t.items),
    ...childAudioTracks.flatMap(t => t.items),
  ];
  if (childItems.length === 0) throw new Error(nleSessionMessage(locale, "explodeEmpty"));
  const adjust = childPictureTracks.flatMap(t => t.items).find(member => member.kind === "adjust");
  if (adjust !== undefined) throw new Error(nleSessionMessage(locale, "explodeAdjustScope", { name: label(adjust) }));
  if (audioTarget !== undefined) {
    const bus = source.audio.buses[0];
    if (bus !== undefined) throw new Error(nleSessionMessage(locale, "explodeBusScope", { name: bus.name }));
  }
  if (group !== undefined && partner === undefined) {
    for (const member of group.items) assertWritable(index.item(member)!.track, locks, locale);
  }
  const copy = copyDefinition(source, source.id);
  const expandedPicture: readonly NlePictureTrack[] = pictureTarget === undefined ? [] : copy.picture.tracks
    .filter(childTrack => childTrack.items.length > 0)
    .map(childTrack => ({
      ...childTrack,
      enabled: pictureTarget.track.enabled && childTrack.enabled,
      items: childTrack.items.map(member => ({ ...member, start: addExactTemporalValues(member.start, item.start) })),
    }));
  const expandedAudio: readonly NleAudioTrack[] = audioTarget === undefined ? [] : copy.audio.tracks
    .filter(childTrack => childTrack.items.length > 0)
    .map(childTrack => ({
      ...childTrack,
      enabled: audioTarget.track.enabled && childTrack.enabled,
      ...(audioTarget.track.audioBus === undefined ? {} : { audioBus: audioTarget.track.audioBus }),
      items: childTrack.items.map(member => ({ ...member, start: addExactTemporalValues(member.start, item.start) })),
    }));
  const keptIds = new Set([
    ...expandedPicture.flatMap(childTrack => childTrack.items.map(member => member.id)),
    ...expandedAudio.flatMap(childTrack => childTrack.items.map(member => member.id)),
  ]);
  const commands: NleCommand[] = [];
  if (pictureTarget !== undefined && expandedPicture.length > 0) {
    const [first] = expandedPicture;
    const reuse = expandedPicture.length === 1 && first !== undefined && first.role === pictureTarget.track.role
      && first.enabled === pictureTarget.track.enabled;
    const slot = replacementSlot(parent, new Set([pictureTarget.item.id]), pictureTarget.track, reuse, locale);
    commands.push(...(slot.kind === "item"
      ? first!.items.map(member => ({ kind: "picture-item.add" as const, track: slot.track, item: member, ...(slot.before === undefined ? {} : { before: slot.before }) }))
      : addPictureTrackBlock(parent, expandedPicture, slot.beforeTrack)));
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
    ...expandedPicture.flatMap(childTrack => childTrack.items),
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
