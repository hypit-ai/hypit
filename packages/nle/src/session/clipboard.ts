import { randomUUID } from "node:crypto";
import {
  defaultNleAudioBusId,
  findNlePictureSpace,
  findNlePictureStack,
  flattenNlePictureSpaces,
  flattenNlePictureTrackEntries,
  flattenNlePictureTracks,
  indexNleComposition,
  nleItemEnd,
  rewriteNleAudioTrackReferences,
  rewriteNlePictureItemReferences,
  rewriteNleRigTrackReferences,
  rewriteNleTransitionReferences,
  type NleAnimatedTrack,
  type NleAudioBus,
  type NleAudioCrossfade,
  type NleAudioTrack,
  type NleCommand,
  type NleComposition,
  type NleEditGroup,
  type NleParameterRecord,
  type NlePictureCameraItem,
  type NlePictureCameraTrack,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureItem,
  type NlePicturePresentItem,
  type NlePictureRigItem,
  type NlePictureRigTrack,
  type NlePictureSignalTrack,
  type NlePictureTrack,
  type NlePictureTransition,
  type NleProject,
  type NleReferenceRewriteMaps,
  type NleTimelineItemBase,
  type NleValueChannel,
} from "../index.js";
import { resolveEffectiveLockedTracks } from "../surface/index.js";
import { addExactTemporalValues, compareExactTemporalValues, subtractExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";

type CapturedPictureTrack = {
  readonly track: NlePictureTrack;
  readonly parentStack?: string;
  readonly parentSpace?: string;
};

type CapturedCameraTrack = {
  readonly spaceId: string;
  readonly camera: NlePictureCameraTrack;
};

export type StudioClipboard = {
  readonly sourceCompositionId: string;
  readonly pictureTracks: readonly CapturedPictureTrack[];
  readonly signalTracks: readonly NlePictureSignalTrack[];
  readonly rigTracks: readonly NlePictureRigTrack[];
  readonly cameraTracks: readonly CapturedCameraTrack[];
  readonly audioTracks: readonly NleAudioTrack[];
  readonly audioBuses: readonly NleAudioBus[];
  readonly referencedSignals: readonly NlePictureSignalTrack[];
  readonly referencedSignalTransitions: readonly NlePictureTransition[];
  readonly referencedRigs: readonly NlePictureRigTrack[];
  readonly referencedVals: readonly NleValueChannel[];
  readonly transitions: readonly NlePictureTransition[];
  readonly crossfades: readonly NleAudioCrossfade[];
  readonly groups: readonly NleEditGroup[];
  readonly parameterRecords: readonly NleParameterRecord[];
  readonly origin: ExactTemporalValue;
  readonly count: number;
};

function collectValAndProjectionRefsFromMap(
  animations: Readonly<Record<string, NleAnimatedTrack | undefined>> | undefined,
  onVal: (id: string) => void,
  onRig: (id: string) => void,
): void {
  if (animations === undefined) return;
  for (const track of Object.values(animations)) {
    if (track === undefined) continue;
    if ("ref" in track) onVal(track.ref);
    else if ("projectSpace" in track && track.projectRig !== undefined) onRig(track.projectRig);
  }
}

export function captureStudioClipboard(project: NleProject, composition: NleComposition, items: readonly string[]): StudioClipboard {
  const ids = new Set(items);
  const pictureTracks: CapturedPictureTrack[] = flattenNlePictureTrackEntries(composition.picture.tracks).flatMap(entry => {
    const selected = entry.track.items.filter(item => ids.has(item.id));
    if (selected.length === 0) return [];
    const parentStack = entry.spaceId === undefined ? entry.parentStackIds.at(-1) : undefined;
    return [{
      track: { ...entry.track, items: selected },
      ...(parentStack === undefined ? {} : { parentStack }),
      ...(entry.spaceId === undefined ? {} : { parentSpace: entry.spaceId }),
    }];
  });
  const signalTracks: NlePictureSignalTrack[] = (composition.picture.signals ?? []).flatMap(signal => {
    const selected = signal.items.filter(item => ids.has(item.id));
    return selected.length === 0 ? [] : [{ ...signal, items: selected }];
  });
  const rigTracks: NlePictureRigTrack[] = (composition.picture.rigs ?? []).flatMap(rig => {
    const selected = rig.items.filter(item => ids.has(item.id));
    return selected.length === 0 ? [] : [{ ...rig, items: selected }];
  });
  const cameraTracks: CapturedCameraTrack[] = flattenNlePictureSpaces(composition.picture.tracks).flatMap(space => {
    if (space.camera === undefined) return [];
    const selected = space.camera.items.filter(item => ids.has(item.id));
    return selected.length === 0 ? [] : [{ spaceId: space.id, camera: { ...space.camera, items: selected } }];
  });
  const audioTracks = composition.audio.tracks.flatMap(track => {
    const selected = track.items.filter(item => ids.has(item.id));
    return selected.length === 0 ? [] : [{ ...track, items: selected }];
  });
  const selection: readonly NleTimelineItemBase[] = [
    ...pictureTracks.flatMap(entry => entry.track.items),
    ...signalTracks.flatMap(signal => signal.items),
    ...rigTracks.flatMap(rig => rig.items),
    ...cameraTracks.flatMap(entry => entry.camera.items),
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

  // Collect transitive <signal>, <rig>, and <val> dependencies so cross-composition paste stays self-contained.
  const declaredSignals = new Map((composition.picture.signals ?? []).map(signal => [signal.id, signal] as const));
  const declaredRigs = new Map((composition.picture.rigs ?? []).map(rig => [rig.id, rig] as const));
  const declaredVals = new Map((composition.values ?? []).map(val => [val.id, val] as const));
  const neededSignals = new Set<string>();
  const neededRigs = new Set<string>();
  const neededVals = new Set<string>();

  const addVal = (id: string) => {
    if (declaredVals.has(id)) neededVals.add(id);
  };
  const addRig = (id: string | undefined) => {
    if (id === undefined || neededRigs.has(id)) return;
    const rig = declaredRigs.get(id);
    if (rig === undefined) return;
    neededRigs.add(id);
    for (const item of rig.items) {
      addRig(item.transform.parent);
      collectValAndProjectionRefsFromMap(item.animations, addVal, addRig);
    }
  };
  const addInput = (input: NlePictureInput | undefined) => {
    if (input?.source === "signal") addSignal(input.signal);
  };
  const addInputs = (inputs: NlePictureInputs | undefined) => {
    if (inputs === undefined) return;
    for (const input of Object.values(inputs)) addInput(input);
  };
  const inspectPictureItem = (item: NlePictureItem) => {
    if (item.kind === "adjust") {
      collectValAndProjectionRefsFromMap(item.animations, addVal, addRig);
      if (item.mask?.kind === "picture") addInput(item.mask.input);
      collectValAndProjectionRefsFromMap(item.mask?.animations, addVal, addRig);
      for (const proc of item.processes) {
        addInputs(proc.pictureInputs);
        if (proc.mask?.kind === "picture") addInput(proc.mask.input);
        collectValAndProjectionRefsFromMap(proc.animations, addVal, addRig);
        collectValAndProjectionRefsFromMap(proc.mask?.animations, addVal, addRig);
      }
      return;
    }
    addRig(item.picture.transform?.parent);
    collectValAndProjectionRefsFromMap(item.picture.animations, addVal, addRig);
    if (item.source === "component") {
      addInputs(item.pictureInputs);
      collectValAndProjectionRefsFromMap(item.animations, addVal, addRig);
    }
    for (const proc of item.picture.processes ?? []) {
      addInputs(proc.pictureInputs);
      if (proc.mask?.kind === "picture") addInput(proc.mask.input);
      collectValAndProjectionRefsFromMap(proc.animations, addVal, addRig);
      collectValAndProjectionRefsFromMap(proc.mask?.animations, addVal, addRig);
    }
  };
  const addSignal = (id: string) => {
    if (neededSignals.has(id)) return;
    const signal = declaredSignals.get(id);
    if (signal === undefined) return;
    neededSignals.add(id);
    const sigItems = new Set(signal.items.map(item => item.id));
    for (const item of signal.items) inspectPictureItem(item);
    for (const tr of composition.picture.transitions) {
      if (sigItems.has(tr.outgoing) && sigItems.has(tr.incoming)) {
        addInputs(tr.pictureInputs);
        collectValAndProjectionRefsFromMap(tr.animations, addVal, addRig);
      }
    }
  };

  for (const { track } of pictureTracks) for (const item of track.items) inspectPictureItem(item);
  for (const signal of signalTracks) for (const item of signal.items) inspectPictureItem(item);
  for (const rig of rigTracks) {
    for (const item of rig.items) {
      addRig(item.transform.parent);
      collectValAndProjectionRefsFromMap(item.animations, addVal, addRig);
    }
  }
  for (const { camera } of cameraTracks) {
    for (const shot of camera.items) {
      addRig(shot.camera.parent);
      collectValAndProjectionRefsFromMap(shot.animations, addVal, addRig);
    }
  }
  for (const tr of transitions) {
    addInputs(tr.pictureInputs);
    collectValAndProjectionRefsFromMap(tr.animations, addVal, addRig);
  }
  for (const track of audioTracks) {
    collectValAndProjectionRefsFromMap(track.animations, addVal, addRig);
    for (const send of track.sends ?? []) collectValAndProjectionRefsFromMap(send.animations, addVal, addRig);
    for (const proc of track.processes ?? []) collectValAndProjectionRefsFromMap(proc.animations, addVal, addRig);
    for (const item of track.items) {
      collectValAndProjectionRefsFromMap(item.animations, addVal, addRig);
      for (const proc of item.processes ?? []) collectValAndProjectionRefsFromMap(proc.animations, addVal, addRig);
    }
  }
  for (const bus of audioBuses) {
    collectValAndProjectionRefsFromMap(bus.animations, addVal, addRig);
    for (const send of bus.sends ?? []) collectValAndProjectionRefsFromMap(send.animations, addVal, addRig);
    for (const proc of bus.processes ?? []) collectValAndProjectionRefsFromMap(proc.animations, addVal, addRig);
  }

  const referencedSignals = (composition.picture.signals ?? []).filter(signal => neededSignals.has(signal.id));
  const referencedSignalItemIds = new Set(referencedSignals.flatMap(signal => signal.items.map(item => item.id)));
  const referencedSignalTransitions = composition.picture.transitions.filter(
    tr => referencedSignalItemIds.has(tr.outgoing) && referencedSignalItemIds.has(tr.incoming),
  );
  const referencedRigs = (composition.picture.rigs ?? []).filter(rig => neededRigs.has(rig.id));
  const referencedVals = (composition.values ?? []).filter(val => neededVals.has(val.id));

  const collectPictureParamRefs = (item: NlePictureItem): readonly string[] => {
    if (item.kind === "adjust") return item.processes.flatMap(p => p.parameterRefs ?? []);
    return [
      ...(item.source === "component" ? item.parameterRefs ?? [] : []),
      ...(item.picture.processes ?? []).flatMap(p => p.parameterRefs ?? []),
    ];
  };
  const refs = new Set([
    ...audioTracks.flatMap(track => (track.processes ?? []).flatMap(p => p.parameterRefs ?? [])),
    ...audioBuses.flatMap(bus => (bus.processes ?? []).flatMap(p => p.parameterRefs ?? [])),
    ...pictureTracks.flatMap(({ track }) => track.items.flatMap(collectPictureParamRefs)),
    ...signalTracks.flatMap(signal => signal.items.flatMap(collectPictureParamRefs)),
    ...referencedSignals.flatMap(signal => signal.items.flatMap(collectPictureParamRefs)),
    ...audioTracks.flatMap(track => track.items.flatMap(item => (item.processes ?? []).flatMap(p => p.parameterRefs ?? []))),
    ...transitions.flatMap(transition => transition.parameterRefs ?? []),
    ...referencedSignalTransitions.flatMap(transition => transition.parameterRefs ?? []),
  ]);
  return structuredClone({
    sourceCompositionId: composition.id,
    pictureTracks,
    signalTracks,
    rigTracks,
    cameraTracks,
    audioTracks,
    audioBuses,
    referencedSignals,
    referencedSignalTransitions,
    referencedRigs,
    referencedVals,
    origin,
    count: selection.length,
    parameterRecords: (project.parameterRecords ?? []).filter(record => refs.has(record.id)),
    transitions,
    crossfades,
    groups: composition.groups.filter(group => group.items.every(item => ids.has(item))),
  });
}

function overlaps(left: NleTimelineItemBase, right: NleTimelineItemBase): boolean {
  return compareExactTemporalValues(left.start, nleItemEnd(right)) < 0
    && compareExactTemporalValues(right.start, nleItemEnd(left)) < 0;
}

function collectPastedProjections(
  pictureItems: readonly NlePictureItem[],
  rigItems: readonly NlePictureRigItem[],
  cameraItems: readonly NlePictureCameraItem[],
  audioTracks: readonly NleAudioTrack[],
  transitions: readonly NlePictureTransition[],
): readonly { readonly projectSpace: string; readonly projectTarget?: string; readonly projectRig?: string }[] {
  const results: { readonly projectSpace: string; readonly projectTarget?: string; readonly projectRig?: string }[] = [];
  const visit = (map: Readonly<Record<string, NleAnimatedTrack | undefined>> | undefined) => {
    if (map === undefined) return;
    for (const track of Object.values(map)) {
      if (track !== undefined && "projectSpace" in track) {
        results.push({
          projectSpace: track.projectSpace,
          ...(track.projectTarget === undefined ? {} : { projectTarget: track.projectTarget }),
          ...(track.projectRig === undefined ? {} : { projectRig: track.projectRig }),
        });
      }
    }
  };
  for (const item of pictureItems) {
    if (item.kind === "adjust") {
      visit(item.animations);
      visit(item.mask?.animations);
      for (const p of item.processes) { visit(p.animations); visit(p.mask?.animations); }
    } else {
      visit(item.picture.animations);
      if (item.source === "component") visit(item.animations);
      for (const p of item.picture.processes ?? []) { visit(p.animations); visit(p.mask?.animations); }
    }
  }
  for (const item of rigItems) visit(item.animations);
  for (const item of cameraItems) visit(item.animations);
  for (const tr of transitions) visit(tr.animations);
  for (const track of audioTracks) {
    visit(track.animations);
    for (const s of track.sends ?? []) visit(s.animations);
    for (const p of track.processes ?? []) visit(p.animations);
    for (const item of track.items) {
      visit(item.animations);
      for (const p of item.processes ?? []) visit(p.animations);
    }
  }
  return results;
}

export function planStudioPaste(clipboard: StudioClipboard, project: NleProject, destination: NleComposition,
  lockedTracks: ReadonlySet<string>, at: ExactTemporalValue) {
  const effectiveLocked = resolveEffectiveLockedTracks(destination, lockedTracks).effective;
  const delta = subtractExactTemporalValues(at, clipboard.origin);
  const records = new Set((project.parameterRecords ?? []).map(record => record.id));
  // Undo can remove a record created before the copy. Its captured values travel with the pasted Item.
  const missing = new Map(clipboard.parameterRecords.filter(record => !records.has(record.id)).map(record => [record.id, record.parameters]));
  const ids = new Map<string, string>([
    ...clipboard.pictureTracks.flatMap(({ track }) => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
    ...clipboard.signalTracks.flatMap(signal => signal.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
    ...clipboard.rigTracks.flatMap(rig => rig.items.map(item => [item.id, `xform-${randomUUID()}`] as const)),
    ...clipboard.cameraTracks.flatMap(({ camera }) => camera.items.map(shot => [shot.id, `shot-${randomUUID()}`] as const)),
    ...clipboard.audioTracks.flatMap(track => track.items.map(item => [item.id, `item-${randomUUID()}`] as const)),
  ]);
  const inlineMissing = <T extends { readonly parameters: Readonly<Record<string, unknown>>; readonly parameterRefs?: readonly string[] }>(value: T): T => {
    if (!value.parameterRefs?.some(id => missing.has(id))) return value;
    const { parameterRefs, ...rest } = value;
    const retained = parameterRefs.filter(id => records.has(id));
    const values = parameterRefs.flatMap(id => Object.entries(missing.get(id) ?? {}));
    return { ...rest, parameters: { ...rest.parameters, ...Object.fromEntries(values) }, ...(retained.length === 0 ? {} : { parameterRefs: retained }) } as unknown as T;
  };
  const inlinePictureItem = <T extends NlePictureItem>(item: T): T => {
    if (item.kind === "adjust") {
      return (item.processes.length > 0 ? { ...item, processes: item.processes.map(inlineMissing) } : item) as T;
    }
    let next: NlePicturePresentItem = item;
    if (next.source === "component") next = inlineMissing(next);
    if (next.picture.processes?.length) {
      next = { ...next, picture: { ...next.picture, processes: next.picture.processes.map(inlineMissing) } };
    }
    return next as T;
  };

  // Validate 3D projection targets in destination composition before building commands.
  const destIndex = indexNleComposition(destination);
  const allPastedProjections = collectPastedProjections(
    [
      ...clipboard.pictureTracks.flatMap(({ track }) => track.items),
      ...clipboard.signalTracks.flatMap(signal => signal.items),
    ],
    clipboard.rigTracks.flatMap(rig => rig.items),
    clipboard.cameraTracks.flatMap(({ camera }) => camera.items),
    clipboard.audioTracks,
    clipboard.transitions,
  );
  for (const proj of allPastedProjections) {
    if (findNlePictureSpace(destination.picture.tracks, proj.projectSpace) === undefined) {
      throw new Error(`Cannot paste Items referencing 3D Space ${proj.projectSpace} into Composition ${destination.id}.`);
    }
    if (proj.projectTarget !== undefined && !ids.has(proj.projectTarget) && destIndex.item(proj.projectTarget) === undefined) {
      throw new Error(`Cannot paste Items projecting 3D target ${proj.projectTarget} into Composition ${destination.id}.`);
    }
  }

  const commands: NleCommand[] = [];

  // Carry missing <val> channels into destination.
  const existingValIds = new Set((destination.values ?? []).map(val => val.id));
  for (const val of clipboard.referencedVals) {
    if (existingValIds.has(val.id)) continue;
    commands.push({ kind: "val.add", composition: destination.id, val: structuredClone(val) });
    existingValIds.add(val.id);
  }

  // Carry missing referenced <rig> tracks into destination.
  const existingRigIds = new Set((destination.picture.rigs ?? []).map(rig => rig.id));
  const pastedRigTrackIds = new Set(clipboard.rigTracks.map(rig => rig.id));
  const carriedRigIds = new Map<string, string>();
  const existingProjectTrackIds = new Set([
    ...project.compositions.flatMap(c => [
      ...flattenNlePictureTracks(c.picture.tracks).map(t => t.id),
      ...(c.picture.signals ?? []).map(s => s.id),
      ...(c.picture.rigs ?? []).map(r => r.id),
      ...c.audio.tracks.map(t => t.id),
    ]),
  ]);
  for (const rig of clipboard.referencedRigs) {
    if (existingRigIds.has(rig.id) || pastedRigTrackIds.has(rig.id)) continue;
    const nextRigId = existingProjectTrackIds.has(rig.id) ? `rig-${randomUUID()}` : rig.id;
    carriedRigIds.set(rig.id, nextRigId);
    existingRigIds.add(nextRigId);
    existingProjectTrackIds.add(nextRigId);
  }
  for (const rig of clipboard.referencedRigs) {
    const nextRigId = carriedRigIds.get(rig.id);
    if (nextRigId === undefined) continue;
    const cloned = rewriteNleRigTrackReferences(structuredClone(rig), { rigs: carriedRigIds });
    commands.push({
      kind: "picture-rig.add",
      composition: destination.id,
      rig: {
        ...cloned,
        id: nextRigId,
        items: cloned.items.map(item => ({ ...item, id: `xform-${randomUUID()}` })),
      },
    });
  }

  // Carry missing referenced <signal> tracks into destination.
  const existingSignalIds = new Set((destination.picture.signals ?? []).map(signal => signal.id));
  const pastedSignalTrackIds = new Set(clipboard.signalTracks.map(signal => signal.id));
  const carriedSignalIds = new Map<string, string>();
  for (const signal of clipboard.referencedSignals) {
    if (existingSignalIds.has(signal.id) || pastedSignalTrackIds.has(signal.id)) continue;
    const nextSignalId = existingProjectTrackIds.has(signal.id) ? `signal-${randomUUID()}` : signal.id;
    carriedSignalIds.set(signal.id, nextSignalId);
    existingSignalIds.add(nextSignalId);
    existingProjectTrackIds.add(nextSignalId);
  }
  const carriedSignalItemIds = new Map<string, string>();
  for (const signal of clipboard.referencedSignals) {
    const nextSignalId = carriedSignalIds.get(signal.id);
    if (nextSignalId === undefined) continue;
    const remapCarried: NleReferenceRewriteMaps = {
      ...(carriedSignalIds.size === 0 ? {} : { signals: carriedSignalIds }),
      ...(carriedRigIds.size === 0 ? {} : { rigs: carriedRigIds }),
    };
    const nextItems = signal.items.map(item => {
      const nextId = `item-${randomUUID()}`;
      carriedSignalItemIds.set(item.id, nextId);
      const rewritten = rewriteNlePictureItemReferences(inlinePictureItem(structuredClone(item)), remapCarried);
      return { ...rewritten, id: nextId };
    });
    commands.push({
      kind: "picture-signal.add",
      composition: destination.id,
      signal: { ...structuredClone(signal), id: nextSignalId, items: nextItems },
    });
  }

  // Build paste reference remap (including remapped projectTarget for pasted 3D items + carried signals/rigs).
  const pasteRemap: NleReferenceRewriteMaps = {
    items: ids,
    ...(carriedSignalIds.size === 0 ? {} : { signals: carriedSignalIds }),
    ...(carriedRigIds.size === 0 ? {} : { rigs: carriedRigIds }),
  };

  // Shift & inline pasted picture tracks.
  const shiftedPicture = clipboard.pictureTracks.map(entry => ({
    ...entry,
    track: {
      ...entry.track,
      items: entry.track.items.map(item => {
        const shifted = { ...structuredClone(item), id: ids.get(item.id)!, start: addExactTemporalValues(item.start, delta) };
        return rewriteNlePictureItemReferences(inlinePictureItem(shifted), pasteRemap);
      }),
    },
  }));
  const shiftedSignals = clipboard.signalTracks.map(signal => ({
    ...signal,
    items: signal.items.map(item => {
      const shifted = { ...structuredClone(item), id: ids.get(item.id)!, start: addExactTemporalValues(item.start, delta) };
      return rewriteNlePictureItemReferences(inlinePictureItem(shifted), pasteRemap);
    }),
  }));
  const shiftedRigs = clipboard.rigTracks.map(rig => {
    const shifted = {
      ...structuredClone(rig),
      items: rig.items.map(item => ({
        ...structuredClone(item),
        id: ids.get(item.id)!,
        start: addExactTemporalValues(item.start, delta),
      })),
    };
    return rewriteNleRigTrackReferences(shifted, pasteRemap);
  });
  const shiftedCameras = clipboard.cameraTracks.map(entry => ({
    spaceId: entry.spaceId,
    camera: {
      ...entry.camera,
      items: entry.camera.items.map(shot => {
        const cloned = structuredClone(shot);
        const mappedParent = cloned.camera.parent === undefined
          ? undefined
          : (carriedRigIds.get(cloned.camera.parent) ?? cloned.camera.parent);
        return {
          ...cloned,
          id: ids.get(shot.id)!,
          start: addExactTemporalValues(shot.start, delta),
          ...(mappedParent === cloned.camera.parent ? {} : { camera: { ...cloned.camera, parent: mappedParent! } }),
        };
      }),
    },
  }));
  const shiftedAudio = clipboard.audioTracks.map(track => {
    const base: NleAudioTrack = {
      ...structuredClone(track),
      ...(track.processes?.length ? { processes: track.processes.map(inlineMissing) } : {}),
      items: track.items.map(item => {
        const copy = { ...structuredClone(item), id: ids.get(item.id)!, start: addExactTemporalValues(item.start, delta) };
        return copy.processes?.length
          ? { ...copy, processes: copy.processes.map(inlineMissing) }
          : copy;
      }),
    };
    return rewriteNleAudioTrackReferences(base, pasteRemap);
  });

  // Transition endpoints cannot enter a 3D <space>.
  const transitionEndpointIds = new Set(clipboard.transitions.flatMap(tr => [ids.get(tr.outgoing)!, ids.get(tr.incoming)!]));

  const originalPicture = new Map(flattenNlePictureTracks(destination.picture.tracks).map((track, index) => [track.id, { track, index }] as const));
  const matchedPicture = shiftedPicture.map(entry => originalPicture.get(entry.track.id));
  const reusablePicture = shiftedPicture.every((entry, index) => {
    const source = entry.track;
    const current = matchedPicture[index];
    if (current === undefined || current.track.enabled !== source.enabled || effectiveLocked.has(current.track.id)) return false;
    if (index > 0 && (matchedPicture[index - 1]?.index ?? Infinity) >= current.index) return false;
    if (source.items.some(item => item.kind === "adjust") || current.track.items.some(item => item.kind === "adjust")) return false;
    return source.items.every(item => current.track.items.every(other => !overlaps(item, other)));
  });

  const originalSignals = new Map((destination.picture.signals ?? []).map(signal => [signal.id, signal] as const));
  const reusableSignals = shiftedSignals.every(source => {
    const current = originalSignals.get(source.id);
    if (current === undefined || current.enabled !== source.enabled || effectiveLocked.has(current.id)) return false;
    return source.items.every(item => current.items.every(other => !overlaps(item, other)));
  });

  const originalRigs = new Map((destination.picture.rigs ?? []).map(rig => [rig.id, rig] as const));
  const reusableRigs = shiftedRigs.every(source => {
    const current = originalRigs.get(source.id);
    if (current === undefined || current.enabled !== source.enabled || effectiveLocked.has(current.id)) return false;
    return source.items.every(item => current.items.every(other => !overlaps(item, other)));
  });

  const originalAudio = new Map(destination.audio.tracks.map((track, index) => [track.id, { track, index }] as const));
  const matchedAudio = shiftedAudio.map(source => originalAudio.get(source.id));
  const reusableAudio = shiftedAudio.every((source, index) => {
    const current = matchedAudio[index];
    if (current === undefined || current.track.enabled !== source.enabled || effectiveLocked.has(current.track.id)) return false;
    if (current.track.audioBus !== source.audioBus
      || JSON.stringify(current.track.sends ?? []) !== JSON.stringify(source.sends ?? [])
      || JSON.stringify(current.track.processes ?? []) !== JSON.stringify(source.processes ?? [])) {
      return false;
    }
    if (index > 0 && (matchedAudio[index - 1]?.index ?? Infinity) >= current.index) return false;
    return source.items.every(item => current.track.items.every(other => !overlaps(item, other)));
  });

  const existingBusIds = new Set(destination.audio.buses.map(bus => bus.id));
  for (const bus of clipboard.audioBuses) {
    if (existingBusIds.has(bus.id)) continue;
    const copy = bus.processes?.length
      ? { ...structuredClone(bus), processes: bus.processes.map(inlineMissing) }
      : structuredClone(bus);
    commands.push({ kind: "audio-bus.add", composition: destination.id, bus: copy });
    existingBusIds.add(bus.id);
  }

  for (const entry of shiftedPicture) {
    const source = entry.track;
    const track = reusablePicture ? source.id : `track-${randomUUID()}`;
    if (!reusablePicture) {
      const hasAdjust = source.items.some(item => item.kind === "adjust");
      const hasTransitionEndpoint = source.items.some(item => transitionEndpointIds.has(item.id));
      const parentSpace = entry.parentSpace !== undefined
        && !hasAdjust
        && !hasTransitionEndpoint
        && findNlePictureSpace(destination.picture.tracks, entry.parentSpace) !== undefined
        && !effectiveLocked.has(entry.parentSpace)
        ? entry.parentSpace
        : undefined;
      const parentStack = parentSpace === undefined
        && entry.parentStack !== undefined
        && findNlePictureStack(destination.picture.tracks, entry.parentStack) !== undefined
        && !effectiveLocked.has(entry.parentStack)
        ? entry.parentStack
        : undefined;
      commands.push({
        kind: "picture-track.add",
        composition: destination.id,
        ...(parentSpace !== undefined ? { parentSpace } : parentStack !== undefined ? { parentStack } : {}),
        track: { ...source, id: track, items: [] },
      });
    }
    for (const item of source.items) commands.push({ kind: "picture-item.add", track, item });
  }

  for (const source of shiftedSignals) {
    const track = reusableSignals ? source.id : `signal-${randomUUID()}`;
    if (!reusableSignals) {
      commands.push({ kind: "picture-signal.add", composition: destination.id, signal: { ...source, id: track, items: [] } });
    }
    for (const item of source.items) commands.push({ kind: "picture-item.add", track, item });
  }

  for (const source of shiftedRigs) {
    const rigId = reusableRigs ? source.id : `rig-${randomUUID()}`;
    if (!reusableRigs) {
      commands.push({ kind: "picture-rig.add", composition: destination.id, rig: { ...source, id: rigId, items: [] } });
    }
    for (const item of source.items) commands.push({ kind: "rig-item.add", rig: rigId, item });
  }

  for (const entry of shiftedCameras) {
    const destSpace = findNlePictureSpace(destination.picture.tracks, entry.spaceId);
    if (destSpace === undefined) {
      throw new Error(`Cannot paste Camera Shots into Composition ${destination.id}: 3D Space ${entry.spaceId} does not exist.`);
    }
    if (effectiveLocked.has(destSpace.id) || (destSpace.camera !== undefined && effectiveLocked.has(destSpace.camera.id))) {
      throw new Error(`NLE Camera Track in Space ${destSpace.name ?? destSpace.id} is locked.`);
    }
    const existingShots = destSpace.camera?.items ?? [];
    for (const shot of entry.camera.items) {
      if (existingShots.some(other => overlaps(shot, other))) {
        throw new Error(`Cannot paste Camera Shot ${shot.name ?? shot.id}: target time overlaps an existing shot in Space ${destSpace.id}.`);
      }
    }
    for (const shot of entry.camera.items) {
      commands.push({
        kind: "camera-shot.add",
        space: destSpace.id,
        ...(destSpace.camera === undefined ? { cameraTrackId: `camera-${randomUUID()}` } : {}),
        item: shot,
      });
    }
  }

  for (const source of shiftedAudio) {
    const track = reusableAudio ? source.id : `track-${randomUUID()}`;
    if (!reusableAudio) commands.push({ kind: "audio-track.add", composition: destination.id, track: { ...source, id: track, items: [] } });
    for (const item of source.items) commands.push({ kind: "audio-item.add", track, item });
  }

  for (const transition of clipboard.transitions) {
    const pasted = rewriteNleTransitionReferences(inlineMissing({
      ...structuredClone(transition),
      id: `transition-${randomUUID()}`,
      outgoing: ids.get(transition.outgoing)!,
      incoming: ids.get(transition.incoming)!,
    }), pasteRemap);
    commands.push({ kind: "picture-transition.add", composition: destination.id, transition: pasted });
  }
  for (const transition of clipboard.referencedSignalTransitions) {
    const outgoing = carriedSignalItemIds.get(transition.outgoing);
    const incoming = carriedSignalItemIds.get(transition.incoming);
    if (outgoing === undefined || incoming === undefined) continue;
    const remapCarried: NleReferenceRewriteMaps = {
      ...(carriedSignalIds.size === 0 ? {} : { signals: carriedSignalIds }),
      ...(carriedRigIds.size === 0 ? {} : { rigs: carriedRigIds }),
    };
    const pasted = rewriteNleTransitionReferences(inlineMissing({
      ...structuredClone(transition),
      id: `transition-${randomUUID()}`,
      outgoing,
      incoming,
    }), remapCarried);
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
    commands.push({
      kind: "group.add",
      composition: destination.id,
      group: { id: `group-${randomUUID()}`, items: group.items.map(item => ids.get(item)!) },
    });
  }
  return { commands, items: [...ids.values()] };
}
