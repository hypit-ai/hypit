import { randomUUID } from "node:crypto";
import { nleItemEnd, type NleCommand, type NleComposition, type NleEditGroup, type NleItem, type NleMatte, type NleParameterRecord, type NleProject, type NleTrack, type NleTransition } from "../index.js";
import { addExactTemporalValues, compareExactTemporalValues, subtractExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";

export type StudioClipboard = {
  readonly tracks: readonly NleTrack[];
  readonly transitions: readonly NleTransition[];
  readonly mattes: readonly NleMatte[];
  readonly groups: readonly NleEditGroup[];
  readonly parameterRecords: readonly NleParameterRecord[];
  readonly origin: ExactTemporalValue;
  readonly count: number;
};

export function captureStudioClipboard(project: NleProject, composition: NleComposition, items: readonly string[]): StudioClipboard {
  const ids = new Set(items);
  const tracks = composition.tracks.flatMap(track => {
    const selected = track.items.filter(item => ids.has(item.id));
    return selected.length === 0 ? [] : [{ ...track, items: selected }];
  });
  const selection = tracks.flatMap(track => track.items);
  if (selection.length === 0 || selection.length !== ids.size) {
    throw new Error(`NLE Studio clipboard requires existing Items in Composition ${composition.id}.`);
  }
  const origin = selection.reduce((earliest, item) =>
    compareExactTemporalValues(item.start, earliest) < 0 ? item.start : earliest, selection[0]!.start);
  const refs = new Set(selection.flatMap(item => {
    if (item.kind === "adjust") return item.parameterRefs ?? [];
    return [
      ...(item.source === "component" ? item.parameterRefs ?? [] : []),
      ...[...(item.picture?.processes ?? []), ...(item.audio?.processes ?? [])].flatMap(p => p.parameterRefs ?? []),
    ];
  }));
  return structuredClone({
    tracks, origin, count: selection.length,
    parameterRecords: (project.parameterRecords ?? []).filter(record => refs.has(record.id)),
    transitions: composition.transitions.filter(relation => ids.has(relation.outgoing) && ids.has(relation.incoming)),
    mattes: composition.mattes.filter(relation => ids.has(relation.content) && ids.has(relation.matte)),
    groups: composition.groups.filter(group => group.items.every(item => ids.has(item))),
  });
}

function overlaps(left: NleItem, right: NleItem): boolean {
  return compareExactTemporalValues(left.start, nleItemEnd(right)) < 0
    && compareExactTemporalValues(right.start, nleItemEnd(left)) < 0;
}

export function planStudioPaste(clipboard: StudioClipboard, project: NleProject, destination: NleComposition,
  lockedTracks: ReadonlySet<string>, at: ExactTemporalValue) {
  const delta = subtractExactTemporalValues(at, clipboard.origin);
  const records = new Set((project.parameterRecords ?? []).map(record => record.id));
  // Undo can remove a record created before the copy. Its captured values travel with the pasted Item.
  const missing = new Map(clipboard.parameterRecords.filter(record => !records.has(record.id)).map(record => [record.id, record.parameters]));
  const ids = new Map(clipboard.tracks.flatMap(track => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)));
  const shifted = clipboard.tracks.map(track => ({
    ...track,
    items: track.items.map(item => {
      const inlineMissing = <T extends { readonly parameters: Readonly<Record<string, unknown>>; readonly parameterRefs?: readonly string[] }>(value: T): T => {
        if (!value.parameterRefs?.some(id => missing.has(id))) return value;
        const { parameterRefs, ...rest } = value;
        const retained = parameterRefs.filter(id => records.has(id));
        const values = parameterRefs.flatMap(id => Object.entries(missing.get(id) ?? {}));
        return { ...rest, parameters: { ...rest.parameters, ...Object.fromEntries(values) }, ...(retained.length === 0 ? {} : { parameterRefs: retained }) } as unknown as T;
      };
      let copy = { ...structuredClone(item), id: ids.get(item.id)!, start: addExactTemporalValues(item.start, delta) };
      if (copy.kind === "adjust") {
        if (copy.grade === undefined) copy = inlineMissing(copy);
      } else {
        if (copy.source === "component") copy = inlineMissing(copy);
        if (copy.picture?.processes?.length) {
          copy = { ...copy, picture: { ...copy.picture, processes: copy.picture.processes.map(inlineMissing) } } as typeof copy;
        }
        if (copy.audio?.processes?.length) {
          copy = { ...copy, audio: { ...copy.audio, processes: copy.audio.processes.map(inlineMissing) } } as typeof copy;
        }
      }
      return copy;
    }),
  }));
  const original = new Map(destination.tracks.map((track, index) => [track.id, { track, index }] as const));
  const matched = shifted.map(source => original.get(source.id));
  const reusable = shifted.every((source, index) => {
    const current = matched[index];
    if (current === undefined || current.track.kind !== source.kind || current.track.role !== source.role || current.track.pictureEnabled !== source.pictureEnabled
      || current.track.audioEnabled !== source.audioEnabled
      || lockedTracks.has(current.track.id)) return false;
    if (index > 0 && (matched[index - 1]?.index ?? Infinity) >= current.index) return false;
    if (source.kind === "audio") return true;
    if (source.items.some(item => item.kind === "adjust") || current.track.items.some(item => item.kind === "adjust")) return false;
    return source.items.every(item => current.track.items.every(other => !overlaps(item, other)));
  });
  const commands: NleCommand[] = [];
  for (const source of shifted) {
    const track = reusable ? source.id : `track-${randomUUID()}`;
    if (!reusable) commands.push({ kind: "track.add", composition: destination.id, track: { ...source, id: track, items: [] } });
    for (const item of source.items) commands.push({ kind: "item.add", track, item });
  }
  for (const transition of clipboard.transitions) {
    commands.push({
      kind: "transition.add", composition: destination.id, transition: {
        ...structuredClone(transition), id: `transition-${randomUUID()}`,
        outgoing: ids.get(transition.outgoing)!, incoming: ids.get(transition.incoming)!,
      },
    });
  }
  for (const matte of clipboard.mattes) {
    commands.push({
      kind: "matte.add", composition: destination.id, matte: {
        ...structuredClone(matte), id: `matte-${randomUUID()}`,
        content: ids.get(matte.content)!, matte: ids.get(matte.matte)!,
      },
    });
  }
  for (const group of clipboard.groups) {
    commands.push({ kind: "group.add", composition: destination.id,
      group: { id: `group-${randomUUID()}`, items: group.items.map(item => ids.get(item)!) } });
  }
  return { commands, items: [...ids.values()] };
}
