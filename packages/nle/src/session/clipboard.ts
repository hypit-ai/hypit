import { randomUUID } from "node:crypto";
import { defaultNleAudioBusId, flattenNlePictureTracks, nleItemEnd, type NleAudioBus, type NleAudioCrossfade, type NleAudioTrack, type NleCommand, type NleComposition, type NleEditGroup, type NleItem, type NleParameterRecord, type NlePictureTrack, type NlePictureTransition, type NleProject } from "../index.js";
import { addExactTemporalValues, compareExactTemporalValues, subtractExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";

export type StudioClipboard = {
  readonly pictureTracks: readonly NlePictureTrack[];
  readonly audioTracks: readonly NleAudioTrack[];
  readonly audioBuses: readonly NleAudioBus[];
  readonly transitions: readonly NlePictureTransition[];
  readonly crossfades: readonly NleAudioCrossfade[];
  readonly groups: readonly NleEditGroup[];
  readonly parameterRecords: readonly NleParameterRecord[];
  readonly origin: ExactTemporalValue;
  readonly count: number;
};

export function captureStudioClipboard(project: NleProject, composition: NleComposition, items: readonly string[]): StudioClipboard {
  const ids = new Set(items);
  const pictureTracks = flattenNlePictureTracks(composition.picture.tracks).flatMap(track => {
    const selected = track.items.filter(item => ids.has(item.id));
    return selected.length === 0 ? [] : [{ ...track, items: selected }];
  });
  const audioTracks = composition.audio.tracks.flatMap(track => {
    const selected = track.items.filter(item => ids.has(item.id));
    return selected.length === 0 ? [] : [{ ...track, items: selected }];
  });
  const selection: readonly NleItem[] = [
    ...pictureTracks.flatMap(track => track.items),
    ...audioTracks.flatMap(track => track.items),
  ];
  if (selection.length === 0 || selection.length !== ids.size) {
    throw new Error(`NLE Studio clipboard requires existing Items in Composition ${composition.id}.`);
  }
  const origin = selection.reduce((earliest, item) =>
    compareExactTemporalValues(item.start, earliest) < 0 ? item.start : earliest, selection[0]!.start);
  const transitions = composition.picture.transitions.filter(relation => ids.has(relation.outgoing) && ids.has(relation.incoming));
  const crossfades = composition.audio.crossfades.filter(relation => ids.has(relation.outgoing) && ids.has(relation.incoming));
  const declaredBuses = new Map(composition.audio.buses.map(bus => [bus.id, bus] as const));
  const neededBuses = new Set<string>();
  const addBus = (id: string | undefined) => {
    if (id === undefined || id === defaultNleAudioBusId || neededBuses.has(id) || !declaredBuses.has(id)) return;
    neededBuses.add(id);
    const bus = declaredBuses.get(id)!;
    addBus(bus.output);
    for (const send of bus.sends ?? []) addBus(send.to);
    for (const process of bus.processes ?? []) {
      for (const source of Object.values(process.busInputs ?? {})) addBus(source);
    }
  };
  for (const track of audioTracks) {
    addBus(track.audioBus);
    for (const send of track.sends ?? []) addBus(send.to);
  }
  const audioBuses = composition.audio.buses.filter(bus => neededBuses.has(bus.id));
  const refs = new Set([
    ...audioTracks.flatMap(track => (track.processes ?? []).flatMap(p => p.parameterRefs ?? [])),
    ...audioBuses.flatMap(bus => (bus.processes ?? []).flatMap(p => p.parameterRefs ?? [])),
    ...pictureTracks.flatMap(track => track.items.flatMap(item => {
      if (item.kind === "adjust") return item.processes.flatMap(p => p.parameterRefs ?? []);
      return [
        ...(item.source === "component" ? item.parameterRefs ?? [] : []),
        ...(item.picture.processes ?? []).flatMap(p => p.parameterRefs ?? []),
      ];
    })),
    ...audioTracks.flatMap(track => track.items.flatMap(item => (item.processes ?? []).flatMap(p => p.parameterRefs ?? []))),
    ...transitions.flatMap(transition => transition.parameterRefs ?? []),
  ]);
  return structuredClone({
    pictureTracks, audioTracks, audioBuses, origin, count: selection.length,
    parameterRecords: (project.parameterRecords ?? []).filter(record => refs.has(record.id)),
    transitions,
    crossfades,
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
  const ids = new Map([
    ...clipboard.pictureTracks.flatMap(track => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
    ...clipboard.audioTracks.flatMap(track => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
  ]);
  const inlineMissing = <T extends { readonly parameters: Readonly<Record<string, unknown>>; readonly parameterRefs?: readonly string[] }>(value: T): T => {
    if (!value.parameterRefs?.some(id => missing.has(id))) return value;
    const { parameterRefs, ...rest } = value;
    const retained = parameterRefs.filter(id => records.has(id));
    const values = parameterRefs.flatMap(id => Object.entries(missing.get(id) ?? {}));
    return { ...rest, parameters: { ...rest.parameters, ...Object.fromEntries(values) }, ...(retained.length === 0 ? {} : { parameterRefs: retained }) } as unknown as T;
  };
  const shiftedPicture = clipboard.pictureTracks.map(track => ({
    ...track,
    items: track.items.map(item => {
      let copy = { ...structuredClone(item), id: ids.get(item.id)!, start: addExactTemporalValues(item.start, delta) };
      if (copy.kind === "adjust") {
        if (copy.processes.length > 0) {
          copy = { ...copy, processes: copy.processes.map(inlineMissing) };
        }
      } else {
        if (copy.source === "component") copy = inlineMissing(copy);
        if (copy.picture.processes?.length) {
          copy = { ...copy, picture: { ...copy.picture, processes: copy.picture.processes.map(inlineMissing) } } as typeof copy;
        }
      }
      return copy;
    }),
  }));
  const shiftedAudio = clipboard.audioTracks.map(track => ({
    ...track,
    ...(track.processes?.length ? { processes: track.processes.map(inlineMissing) } : {}),
    items: track.items.map(item => {
      const copy = { ...structuredClone(item), id: ids.get(item.id)!, start: addExactTemporalValues(item.start, delta) };
      return copy.processes?.length
        ? { ...copy, processes: copy.processes.map(inlineMissing) }
        : copy;
    }),
  }));
  const originalPicture = new Map(flattenNlePictureTracks(destination.picture.tracks).map((track, index) => [track.id, { track, index }] as const));
  const matchedPicture = shiftedPicture.map(source => originalPicture.get(source.id));
  const reusablePicture = shiftedPicture.every((source, index) => {
    const current = matchedPicture[index];
    if (current === undefined || current.track.enabled !== source.enabled || lockedTracks.has(current.track.id)) return false;
    if (index > 0 && (matchedPicture[index - 1]?.index ?? Infinity) >= current.index) return false;
    if (source.items.some(item => item.kind === "adjust") || current.track.items.some(item => item.kind === "adjust")) return false;
    return source.items.every(item => current.track.items.every(other => !overlaps(item, other)));
  });
  const originalAudio = new Map(destination.audio.tracks.map((track, index) => [track.id, { track, index }] as const));
  const matchedAudio = shiftedAudio.map(source => originalAudio.get(source.id));
  const reusableAudio = shiftedAudio.every((source, index) => {
    const current = matchedAudio[index];
    if (current === undefined || current.track.enabled !== source.enabled || lockedTracks.has(current.track.id)) return false;
    if (current.track.audioBus !== source.audioBus
      || JSON.stringify(current.track.sends ?? []) !== JSON.stringify(source.sends ?? [])
      || JSON.stringify(current.track.processes ?? []) !== JSON.stringify(source.processes ?? [])) {
      return false;
    }
    if (index > 0 && (matchedAudio[index - 1]?.index ?? Infinity) >= current.index) return false;
    return source.items.every(item => current.track.items.every(other => !overlaps(item, other)));
  });
  const commands: NleCommand[] = [];
  const existingBusIds = new Set(destination.audio.buses.map(bus => bus.id));
  for (const bus of clipboard.audioBuses) {
    if (existingBusIds.has(bus.id)) continue;
    const copy = bus.processes?.length
      ? { ...structuredClone(bus), processes: bus.processes.map(inlineMissing) }
      : structuredClone(bus);
    commands.push({ kind: "audio-bus.add", composition: destination.id, bus: copy });
    existingBusIds.add(bus.id);
  }
  for (const source of shiftedPicture) {
    const track = reusablePicture ? source.id : `track-${randomUUID()}`;
    if (!reusablePicture) commands.push({ kind: "picture-track.add", composition: destination.id, track: { ...source, id: track, items: [] } });
    for (const item of source.items) commands.push({ kind: "picture-item.add", track, item });
  }
  for (const source of shiftedAudio) {
    const track = reusableAudio ? source.id : `track-${randomUUID()}`;
    if (!reusableAudio) commands.push({ kind: "audio-track.add", composition: destination.id, track: { ...source, id: track, items: [] } });
    for (const item of source.items) commands.push({ kind: "audio-item.add", track, item });
  }
  for (const transition of clipboard.transitions) {
    const pasted = inlineMissing({
      ...structuredClone(transition), id: `transition-${randomUUID()}`,
      outgoing: ids.get(transition.outgoing)!, incoming: ids.get(transition.incoming)!,
    });
    commands.push({ kind: "picture-transition.add", composition: destination.id, transition: pasted });
  }
  for (const crossfade of clipboard.crossfades) {
    commands.push({
      kind: "audio-crossfade.add",
      composition: destination.id,
      crossfade: {
        ...structuredClone(crossfade),
        id: `crossfade-${randomUUID()}`,
        outgoing: ids.get(crossfade.outgoing)!,
        incoming: ids.get(crossfade.incoming)!,
      },
    });
  }
  for (const group of clipboard.groups) {
    commands.push({ kind: "group.add", composition: destination.id,
      group: { id: `group-${randomUUID()}`, items: group.items.map(item => ids.get(item)!) } });
  }
  return { commands, items: [...ids.values()] };
}
