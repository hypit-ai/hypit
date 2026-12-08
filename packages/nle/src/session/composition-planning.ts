import { randomUUID } from "node:crypto";
import {
  applyNleTransaction, createCompositionMaterialization, indexNleComposition, nleCompositionDuration, nleCompositionSourceMap,
  defaultNleAudioBusId, nleItemEnd, nleVisibleCompositionTime, resolveNleItemAudioBus,
  type NleCommand, type NleComposition, type NleCompositionItem, type NleItem, type NlePresentItem, type NleProject, type NleTrack,
} from "../index.js";
import {
  addExactTemporalValues, compareExactTemporalValues, createRationalTemporalMapEvaluator, exactTemporalRational,
  exactTemporalZero, subtractExactTemporalValues, type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import { nleSessionMessage, type NleSessionMessageKey } from "./messages.js";

export function projectCompositionTabs(project: NleProject, active: string) {
  const parents = new Map<string, Set<string>>();
  for (const composition of project.compositions) for (const track of composition.tracks) for (const item of track.items) {
    if (item.kind !== "present" || item.source !== "composition") continue;
    const sources = parents.get(item.composition) ?? new Set<string>();
    sources.add(composition.id);
    parents.set(item.composition, sources);
  }
  // Inserting an ancestor into the active Composition would close a reference cycle.
  const blocked = new Set<string>();
  const visit = (id: string) => {
    if (blocked.has(id)) return;
    blocked.add(id);
    for (const parent of parents.get(id) ?? []) visit(parent);
  };
  visit(active);
  return project.compositions.map(({ id, name, canvas, tracks }) => ({
    id, name, canvas, referenced: parents.has(id),
    canInsert: !blocked.has(id) && tracks.some(track => track.items.some(item =>
      item.kind === "present" && item.enabled && (item.picture !== undefined || item.audio !== undefined))),
  }));
}

function copyDefinition(source: NleComposition, id: string, definitions?: ReadonlyMap<string, string>): NleComposition {
  const ids = new Map(source.tracks.flatMap(track => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)));
  return {
    ...structuredClone(source), id,
    tracks: source.tracks.map(track => ({
      ...structuredClone(track), id: `track-${randomUUID()}`, items: track.items.map(item => ({
        ...structuredClone(item),
        id: ids.get(item.id)!,
        ...(definitions !== undefined && item.kind === "present" && item.source === "composition"
          ? { composition: definitions.get(item.composition)! } : {}),
      })),
    })),
    transitions: source.transitions.map(relation => ({
      ...structuredClone(relation), id: `transition-${randomUUID()}`,
      outgoing: ids.get(relation.outgoing)!, incoming: ids.get(relation.incoming)!,
    })),
    mattes: source.mattes.map(relation => ({
      ...structuredClone(relation), id: `matte-${randomUUID()}`,
      content: ids.get(relation.content)!, matte: ids.get(relation.matte)!,
    })),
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

function replacementSlot(parent: NleComposition, replaced: ReadonlySet<string>, preferredTrack: NleTrack, reuse: boolean, locale?: string): ReplacementSlot {
  const entries = parent.tracks.flatMap(track => track.items.map(item => ({ track, item })));
  const selected = entries.flatMap((entry, order) => replaced.has(entry.item.id) ? [{ ...entry, order }] : []);
  const matteSources = new Set(parent.mattes.map(relation => relation.matte));
  let minimum = 0, maximum = entries.length;
  let lower: NleItem | undefined, upper: NleItem | undefined;
  // Each overlapping stationary contribution constrains the replacement to the original side of that contribution.
  for (const { item, track, order } of selected) {
    if (!item.enabled || item.kind !== "present") continue;
    const picture = track.pictureEnabled && item.picture !== undefined && !matteSources.has(item.id);
    const end = nleItemEnd(item);
    for (const [index, other] of entries.entries()) {
      if (replaced.has(other.item.id) || !other.item.enabled
        || compare(item.start, nleItemEnd(other.item)) >= 0 || compare(other.item.start, end) >= 0) continue;
      const sharesPicture = picture && other.track.pictureEnabled && (other.item.kind === "adjust"
        || (other.item.kind === "present" && other.item.picture !== undefined && !matteSources.has(other.item.id)));
      if (!sharesPicture) continue;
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
  for (const track of parent.tracks) {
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

function addTrackBlock(parent: NleComposition, tracks: readonly NleTrack[], before: string | undefined): NleCommand[] {
  return tracks.map(track => ({ kind: "track.add", composition: parent.id, track, ...(before === undefined ? {} : { before }) }));
}

export function planCompound(project: NleProject, parent: NleComposition, ids: readonly string[], name: string, locks: ReadonlySet<string>, locale?: string) {
  const selected = new Set(ids);
  const tracks = parent.tracks.map(track => ({ ...track, items: track.items.filter(item => selected.has(item.id)) }))
    .filter(track => track.items.length > 0);
  const items = tracks.flatMap(track => track.items);
  if (items.length === 0 || items.length !== selected.size) throw new Error(nleSessionMessage(locale, "compoundSelectClips"));
  for (const track of tracks) assertWritable(track, locks, locale);
  const adjust = items.find(item => item.kind === "adjust");
  if (adjust !== undefined) throw new Error(nleSessionMessage(locale, "compoundAdjustScope", { name: label(adjust) }));
  const active = items.filter((item): item is NlePresentItem => item.kind === "present" && item.enabled);
  if (active.length === 0) throw new Error(nleSessionMessage(locale, "compoundNeedEnabled"));
  const index = indexNleComposition(parent);
  const requireAll = (members: readonly string[], key: NleSessionMessageKey) => {
    if (!members.some(id => selected.has(id))) return;
    const missing = members.find(id => !selected.has(id));
    if (missing !== undefined) throw new Error(nleSessionMessage(locale, key, { name: label(index.item(missing)!.item) }));
  };
  for (const relation of parent.transitions) requireAll([relation.outgoing, relation.incoming], "compoundRequireTransition");
  for (const relation of parent.mattes) requireAll([relation.content, relation.matte], "compoundRequireMatte");
  for (const group of parent.groups) requireAll(group.items, "compoundRequireGroup");
  const transitions = parent.transitions.filter(relation => selected.has(relation.outgoing));
  const mattes = parent.mattes.filter(relation => selected.has(relation.content));
  const groups = parent.groups.filter(group => group.items.some(item => selected.has(item)));
  const start = items.reduce((earliest, item) =>
    compareExactTemporalValues(item.start, earliest) < 0 ? item.start : earliest, items[0]!.start);
  const child: NleComposition = {
    id: `composition-${randomUUID()}`, name, canvas: structuredClone(parent.canvas),
    tracks: tracks.map(track => ({
      ...structuredClone(track), id: `track-${randomUUID()}`, items: track.items.map(item => ({
        ...structuredClone(item), start: subtractExactTemporalValues(item.start, start),
      })),
    })),
    transitions: structuredClone(transitions),
    mattes: structuredClone(mattes),
    groups: structuredClone(groups),
  };
  const preferred = tracks.find(track => track.kind === "picture") ?? tracks[0]!;
  const end = addExactTemporalValues(start, nleCompositionDuration(project, child));
  const reuse = tracks.length === 1 && preferred.role === "picture"
    && preferred.pictureEnabled
    && (preferred.audioEnabled || active.every(item => item.audio === undefined))
    && preferred.items.every(item => selected.has(item.id) || compare(nleItemEnd(item), start) <= 0
      || compare(end, item.start) <= 0);
  const slot = replacementSlot(parent, selected, preferred, reuse, locale);
  const outerTrack: NleTrack = { id: `track-${randomUUID()}`, name, kind: "picture", role: "picture", pictureEnabled: true, audioEnabled: true, items: [] };
  const placement = slot.kind === "item" ? [] : addTrackBlock(parent, [outerTrack], slot.beforeTrack);
  const commands: NleCommand[] = [
    ...placement,
    ...transitions.map(relation => ({ kind: "transition.remove" as const, id: relation.id })),
    ...mattes.map(relation => ({ kind: "matte.remove" as const, id: relation.id })),
    { kind: "item.remove", ids: [...selected] },
    { kind: "composition.add", composition: child },
  ];
  const prepared = placement.length === 0 ? project : applyNleTransaction(project, { commands: placement });
  const item = `compound-${randomUUID()}`;
  const materialized = createCompositionMaterialization(prepared, {
    id: item, track: slot.kind === "item" ? slot.track : outerTrack.id, composition: child, at: start,
  });
  const before = slot.kind === "item" ? slot.before : undefined;
  for (const command of materialized.commands) {
    commands.push(command.kind === "item.add"
      ? { ...command, item: { ...command.item, name }, ...(before === undefined ? {} : { before }) }
      : command);
  }
  return { commands, item, composition: child.id };
}

function nestedItem(parent: NleComposition, id: string) {
  const located = indexNleComposition(parent).item(id);
  if (located === undefined || located.item.kind !== "present" || located.item.source !== "composition") {
    throw new Error(`NLE Item ${id} is not a Composition Present in ${parent.id}.`);
  }
  return { ...located, item: located.item };
}

export function planCopyComposition(project: NleProject, id: string) {
  const sources = new Map(project.compositions.map(composition => [composition.id, composition] as const));
  if (!sources.has(id)) throw new Error(`Unknown NLE Composition ${id}.`);
  const ids = new Map<string, string>();
  const collect = (source: string) => {
    if (ids.has(source)) return;
    ids.set(source, `composition-${randomUUID()}`);
    for (const track of sources.get(source)!.tracks) {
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
  const { item, track } = nestedItem(parent, id);
  assertWritable(track, locks, locale);
  const { commands, composition } = planCopyComposition(project, item.composition);
  return { commands: [...commands, { kind: "item.replace" as const, item: { ...structuredClone(item), composition } }],
    composition, item: item.id };
}

export function compositionEntry(project: NleProject, parent: NleComposition, id: string, at: ExactTemporalValue) {
  const { item } = nestedItem(parent, id);
  const source = project.compositions.find(composition => composition.id === item.composition)!;
  const duration = nleCompositionDuration(project, source);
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
    || compare(only.target.end, item.duration) !== 0 || compare(item.duration, nleCompositionDuration(project, source)) !== 0) {
    return false;
  }
  const { crop, layout } = item.picture;
  return !Object.values(crop ?? {}).some(inset => (inset ?? 0) > 0)
    && layout.x === 0 && layout.y === 0 && (layout.rotationDegrees ?? 0) % 360 === 0 && layout.mirrored !== true
    && layout.width === parent.canvas.width && layout.height === parent.canvas.height
    && layout.width === source.canvas.width && layout.height === source.canvas.height;
}

export function planExplodeComposition(project: NleProject, parent: NleComposition, id: string, locks: ReadonlySet<string>, locale?: string) {
  const located = nestedItem(parent, id);
  const { item, track } = located;
  assertWritable(track, locks, locale);
  const source = project.compositions.find(composition => composition.id === item.composition)!;
  if (!item.enabled) throw new Error(nleSessionMessage(locale, "explodeEnableFirst"));
  const childItems = source.tracks.flatMap(childTrack => childTrack.items);
  if (childItems.length === 0) throw new Error(nleSessionMessage(locale, "explodeEmpty"));
  const adjust = childItems.find(member => member.kind === "adjust");
  if (adjust !== undefined) throw new Error(nleSessionMessage(locale, "explodeAdjustScope", { name: label(adjust) }));
  const bus = source.audioBuses?.[0];
  if (bus !== undefined) throw new Error(nleSessionMessage(locale, "explodeBusScope", { name: bus.name }));
  if (item.audio.processes?.some(process => process.enabled) || item.picture.processes?.some(process => process.enabled)) {
    throw new Error(nleSessionMessage(locale, "explodeDisableOuter"));
  }
  if (!identityPlacement(project, item, parent, source)) throw new Error(nleSessionMessage(locale, "explodeIdentityRequired"));
  const index = indexNleComposition(parent);
  if (index.transitionParticipants(id).length > 0) throw new Error(nleSessionMessage(locale, "explodeRemoveTransition"));
  if (index.matteParticipants(id).length > 0) throw new Error(nleSessionMessage(locale, "explodeRemoveMatte"));
  const copy = copyDefinition(source, source.id);
  // Expanded sound keeps its Bus: the nested `master` stem followed this occurrence's route.
  const route = resolveNleItemAudioBus(track, item);
  const parentBus = (bus: string) => bus === defaultNleAudioBusId ? route : bus;
  const expanded = copy.tracks.filter(childTrack => childTrack.items.length > 0).map(childTrack => ({
    ...childTrack,
    pictureEnabled: track.pictureEnabled && childTrack.pictureEnabled,
    audioEnabled: track.audioEnabled && childTrack.audioEnabled,
    items: childTrack.items.map(member => ({ ...member, start: addExactTemporalValues(member.start, item.start) })),
  }));
  const [first] = expanded;
  const reuse = expanded.length === 1 && first !== undefined && first.kind === track.kind && first.role === track.role
    && first.pictureEnabled === track.pictureEnabled && first.audioEnabled === track.audioEnabled;
  const routeTo = (childTrack: NleTrack, destination: string | undefined): NleTrack => ({
    ...childTrack,
    items: childTrack.items.map(member => {
      if (member.kind !== "present" || member.audio === undefined) return member;
      const target = parentBus(resolveNleItemAudioBus(childTrack, member));
      const { bus: _bus, ...audio } = member.audio;
      return { ...member, audio: target === (destination ?? defaultNleAudioBusId) ? audio : { ...audio, bus: target } };
    }),
  });
  const tracks = expanded.map((childTrack): NleTrack => {
    const { audioBus: _audioBus, ...rest } = childTrack;
    if (reuse) return { ...rest, items: routeTo(childTrack, track.audioBus).items };
    const destination = parentBus(childTrack.audioBus ?? defaultNleAudioBusId);
    const { items } = routeTo(childTrack, destination);
    return destination === defaultNleAudioBusId ? { ...rest, items } : { ...rest, audioBus: destination, items };
  });
  const items = tracks.flatMap(childTrack => childTrack.items);
  const group = parent.groups.find(group => group.items.includes(item.id));
  if (group !== undefined) for (const member of group.items) assertWritable(index.item(member)!.track, locks, locale);
  const slot = replacementSlot(parent, new Set([item.id]), track, reuse, locale);
  const commands: NleCommand[] = slot.kind === "item"
    ? items.map(member => ({ kind: "item.add", track: slot.track, item: member, ...(slot.before === undefined ? {} : { before: slot.before }) }))
    : addTrackBlock(parent, tracks, slot.beforeTrack);
  if (group !== undefined) {
    commands.push({ kind: "group.replace", composition: parent.id, group: {
      ...group, items: group.items.flatMap(member => member === item.id ? items.map(value => value.id) : [member]),
    } });
  } else {
    for (const childGroup of copy.groups) commands.push({ kind: "group.add", composition: parent.id, group: childGroup });
  }
  commands.push(
    { kind: "item.remove", ids: [item.id] },
    ...copy.transitions.map(transition => ({ kind: "transition.add" as const, composition: parent.id, transition })),
    ...copy.mattes.map(matte => ({ kind: "matte.add" as const, composition: parent.id, matte })),
  );
  return { commands, item: items[0]!.id, count: items.length };
}
