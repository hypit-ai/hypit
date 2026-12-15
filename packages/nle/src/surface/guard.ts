import type { NleEditingContext } from "./types.js";
import type { NleCommand, NleTransaction } from "../transaction.js";
import { applyNleTransaction } from "../transaction.js";
import { indexNleComposition } from "../indexing.js";
import {
  findNlePictureSpace,
  findNlePictureStack,
  findNlePictureTrack,
  flattenNlePictureSpaces,
  flattenNlePictureStacks,
  flattenNlePictureTracks,
  type NleComposition,
  type NleProject,
} from "../types.js";
import { collectNleLockableTrackIds, resolveEffectiveLockedTracks } from "./projection.js";
import type { NleTimelineItemCapabilities } from "./projection-types.js";

type LocatedTrack = {
  readonly composition: NleComposition;
  readonly trackId: string;
};

function findTrack(project: NleProject, id: string): LocatedTrack | undefined {
  for (const composition of project.compositions) {
    if (findNlePictureTrack(composition.picture.tracks, id) !== undefined) return { composition, trackId: id };
    if (findNlePictureStack(composition.picture.tracks, id) !== undefined) return { composition, trackId: id };
    if (findNlePictureSpace(composition.picture.tracks, id) !== undefined) return { composition, trackId: id };
    for (const space of flattenNlePictureSpaces(composition.picture.tracks)) {
      if (space.camera?.id === id) return { composition, trackId: id };
    }
    if ((composition.picture.signals ?? []).some(candidate => candidate.id === id)) return { composition, trackId: id };
    if ((composition.picture.rigs ?? []).some(candidate => candidate.id === id)) return { composition, trackId: id };
    if (composition.audio.tracks.some(candidate => candidate.id === id)) return { composition, trackId: id };
  }
  return undefined;
}

function findItem(project: NleProject, id: string): LocatedTrack | undefined {
  for (const composition of project.compositions) {
    for (const track of flattenNlePictureTracks(composition.picture.tracks)) {
      if (track.items.some((candidate) => candidate.id === id)) return { composition, trackId: track.id };
    }
    for (const space of flattenNlePictureSpaces(composition.picture.tracks)) {
      if (space.camera?.items.some((candidate) => candidate.id === id)) return { composition, trackId: space.camera.id };
    }
    for (const signal of composition.picture.signals ?? []) {
      if (signal.items.some((candidate) => candidate.id === id)) return { composition, trackId: signal.id };
    }
    for (const rig of composition.picture.rigs ?? []) {
      if (rig.items.some((candidate) => candidate.id === id)) return { composition, trackId: rig.id };
    }
    for (const track of composition.audio.tracks) {
      if (track.items.some((candidate) => candidate.id === id)) return { composition, trackId: track.id };
    }
  }
  return undefined;
}

function parameterRecordTracks(project: NleProject, id: string): readonly LocatedTrack[] {
  const result: LocatedTrack[] = [];
  for (const composition of project.compositions) {
    for (const track of flattenNlePictureTracks(composition.picture.tracks)) {
      if (track.items.some(item => {
        if (item.kind === "adjust") return item.processes.some(process => process.parameterRefs?.includes(id) === true);
        if (item.source === "component" && item.parameterRefs?.includes(id) === true) return true;
        return (item.picture.processes ?? []).some(process => process.parameterRefs?.includes(id) === true);
      })) {
        result.push({ composition, trackId: track.id });
      }
    }
    for (const signal of composition.picture.signals ?? []) {
      if (signal.items.some(item =>
        (item.source === "component" && item.parameterRefs?.includes(id) === true)
        || (item.picture.processes ?? []).some(process => process.parameterRefs?.includes(id) === true))) {
        result.push({ composition, trackId: signal.id });
      }
    }
    for (const stack of flattenNlePictureStacks(composition.picture.tracks)) {
      if (stack.isolate && (stack.processes ?? []).some(process => process.parameterRefs?.includes(id) === true)) {
        result.push({ composition, trackId: stack.id });
      }
    }
    for (const transition of composition.picture.transitions) {
      if (transition.parameterRefs?.includes(id) === true) {
        for (const itemId of [transition.outgoing, transition.incoming]) {
          const located = findItem(project, itemId);
          if (located !== undefined) result.push(located);
        }
      }
    }
    for (const track of composition.audio.tracks) {
      if ((track.processes ?? []).some(process => process.parameterRefs?.includes(id) === true)
        || track.items.some(item => (item.processes ?? []).some(process => process.parameterRefs?.includes(id) === true))) {
        result.push({ composition, trackId: track.id });
      }
    }
  }
  return result;
}

function transitionItems(project: NleProject, id: string): readonly string[] {
  for (const composition of project.compositions) {
    const relation = composition.picture.transitions.find((candidate) => candidate.id === id);
    if (relation !== undefined) return [relation.outgoing, relation.incoming];
  }
  return [];
}

function crossfadeItems(project: NleProject, id: string): readonly string[] {
  for (const composition of project.compositions) {
    const relation = composition.audio.crossfades.find((candidate) => candidate.id === id);
    if (relation !== undefined) return [relation.outgoing, relation.incoming];
  }
  return [];
}

function valUserTracks(project: NleProject, compositionId: string, valId: string): readonly LocatedTrack[] {
  const composition = project.compositions.find(candidate => candidate.id === compositionId);
  if (composition === undefined) return [];
  const result: LocatedTrack[] = [];
  for (const owner of indexNleComposition(composition).valUsers(valId)) {
    switch (owner.kind) {
      case "picture-item":
        result.push({ composition, trackId: owner.container.kind === "track" ? owner.container.track.id : owner.container.signal.id });
        break;
      case "stack":
        result.push({ composition, trackId: owner.stack.id });
        break;
      case "space":
        result.push({ composition, trackId: owner.space.id });
        break;
      case "camera":
        result.push({ composition, trackId: owner.cameraTrack.id });
        break;
      case "rig":
        result.push({ composition, trackId: owner.rigTrack.id });
        break;
      case "transition": {
        const located = findItem(project, owner.transition.outgoing);
        if (located !== undefined) result.push(located);
        break;
      }
      case "audio-item":
      case "audio-track":
        result.push({ composition, trackId: owner.audioTrack.id });
        break;
      case "audio-bus":
        break;
    }
  }
  return result;
}

function commandTracks(project: NleProject, command: NleCommand): readonly LocatedTrack[] {
  const items = (ids: readonly string[]) => ids.flatMap((id) => {
    const found = findItem(project, id);
    return found === undefined ? [] : [found];
  });
  const tracks = (ids: readonly string[]) => ids.flatMap((id) => {
    const found = findTrack(project, id);
    return found === undefined ? [] : [found];
  });
  switch (command.kind) {
    case "parameter-record.add":
    case "parameter-record.remove":
      return [];
    case "parameter-record.update":
    case "parameter-record.rename":
      return parameterRecordTracks(project, command.id);
    case "project.update":
    case "composition.add":
    case "composition.move":
    case "composition.update":
    case "val.add":
    case "picture-signal.add":
    case "picture-rig.add":
    case "audio-track.add":
    case "audio-bus.add":
    case "audio-bus.replace":
    case "audio-bus.remove":
      return [];
    case "val.replace":
      return valUserTracks(project, command.composition, command.val.id);
    case "val.remove":
      return valUserTracks(project, command.composition, command.id);
    case "picture-track.add":
      return tracks([
        ...(command.parentStack === undefined ? [] : [command.parentStack]),
        ...(command.parentSpace === undefined ? [] : [command.parentSpace]),
      ]);
    case "picture-stack.add":
    case "picture-space.add":
      return command.parentStack === undefined ? [] : tracks([command.parentStack]);
    case "picture-stack.move":
    case "picture-stack.remove":
    case "picture-space.move":
    case "picture-space.remove":
    case "picture-signal.move":
    case "picture-signal.update":
    case "picture-signal.remove":
    case "picture-rig.move":
    case "picture-rig.update":
    case "picture-rig.remove":
      return tracks([command.id]);
    case "picture-stack.replace":
      return tracks([command.stack.id]);
    case "picture-stack-process.add":
    case "picture-stack-process.move":
    case "picture-stack-process.replace":
    case "picture-stack-process.retime":
    case "picture-stack-process.remove":
      return tracks([command.stack]);
    case "picture-space.replace":
      return tracks([command.space.id]);
    case "camera-shot.add": {
      const existingCameraId = project.compositions
        .map(comp => findNlePictureSpace(comp.picture.tracks, command.space)?.camera?.id)
        .find((id): id is string => id !== undefined);
      return tracks([
        command.space,
        ...(command.cameraTrackId === undefined ? [] : [command.cameraTrackId]),
        ...(existingCameraId === undefined ? [] : [existingCameraId]),
      ]);
    }
    case "camera-shot.replace":
    case "rig-item.replace":
      return items([command.item.id]);
    case "rig-item.add":
      return tracks([command.rig]);
    case "composition.remove": {
      const composition = project.compositions.find((candidate) => candidate.id === command.id);
      return composition === undefined
        ? []
        : collectNleLockableTrackIds(composition).map((trackId) => ({ composition, trackId }));
    }
    case "picture-track.move":
    case "picture-track.update":
    case "picture-track.remove":
    case "audio-track.move":
    case "audio-track.update":
    case "audio-track.remove":
      return tracks([command.id]);
    case "audio-track-process.add":
    case "audio-track-process.move":
    case "audio-track-process.replace":
    case "audio-track-process.retime":
    case "audio-track-process.remove":
      return tracks([command.track]);
    case "picture-item.add":
    case "audio-item.add":
      return tracks([command.track]);
    case "picture-item.replace":
    case "audio-item.replace":
      return items([command.item.id]);
    case "item.update":
    case "item.trim":
    case "item.slip":
    case "item.retime":
      return items([command.id]);
    case "item.move":
      return [
        ...items(command.ids),
        ...tracks((command.destinations ?? []).map((destination) => destination.track)),
      ];
    case "item.roll":
      return items([command.left, command.right]);
    case "item.ripple-trim":
      return items([command.id, ...command.scope]);
    case "item.split":
      return items([command.id]);
    case "picture-process.add":
    case "picture-process.move":
    case "picture-process.replace":
    case "picture-process.retime":
    case "picture-process.remove":
    case "audio-item-process.add":
    case "audio-item-process.move":
    case "audio-item-process.replace":
    case "audio-item-process.retime":
    case "audio-item-process.remove":
      return items([command.item]);
    case "picture-transition.add":
      return items([command.transition.outgoing, command.transition.incoming]);
    case "picture-transition.replace":
      return items([
        ...transitionItems(project, command.transition.id),
        command.transition.outgoing,
        command.transition.incoming,
      ]);
    case "picture-transition.remove":
      return items(transitionItems(project, command.id));
    case "audio-crossfade.add":
      return items([command.crossfade.outgoing, command.crossfade.incoming]);
    case "audio-crossfade.replace":
      return items([
        ...crossfadeItems(project, command.crossfade.id),
        command.crossfade.outgoing,
        command.crossfade.incoming,
      ]);
    case "audio-crossfade.remove":
      return items(crossfadeItems(project, command.id));
    case "group.add":
    case "group.link":
      return items(command.group.items);
    case "group.replace":
    case "group.unlink":
    case "group.remove": {
      const id = command.kind === "group.replace" ? command.group.id : command.id;
      const group = project.compositions.find(value => value.id === command.composition)?.groups.find(value => value.id === id);
      return group === undefined ? [] : items(group.items);
    }
    case "item.remove":
      return items(command.ids);
    default: {
      const exhaustive: never = command;
      throw new Error(`Unknown NLE command: ${String((exhaustive as { readonly kind?: unknown }).kind)}.`);
    }
  }
}

/**
 * Check a completed Project transaction against the current session locks.
 * The Project Service remains authoritative and can still be called by another explicit caller.
 */
export function assertNleProjectEditAllowed(
  editing: NleEditingContext,
  project: NleProject,
  transaction: NleTransaction,
  capabilities?: readonly NleTimelineItemCapabilities[],
): NleProject {
  const capabilityByItem = capabilities === undefined
    ? undefined
    : new Map(capabilities.map((value) => [value.item, value] as const));
  const requireCapability = (
    ids: readonly string[],
    capability: "move" | "trimStart" | "trimEnd" | "split",
  ): void => {
    if (capabilityByItem === undefined) return;
    for (const id of new Set(ids)) {
      if (capabilityByItem.get(id)?.[capability] !== true) {
        throw new Error(`NLE Timeline Item ${id} does not offer ${capability}.`);
      }
    }
  };
  const completed = applyNleTransaction(project, transaction);
  for (const command of transaction.commands) {
    if (command.kind === "picture-item.add" || command.kind === "audio-item.add"
      || command.kind === "camera-shot.add" || command.kind === "rig-item.add") {
      capabilityByItem?.set(command.item.id, { item: command.item.id, move: true, trimStart: true, trimEnd: true, split: true });
    } else if (command.kind === "item.move") requireCapability(command.ids, "move");
    else if (command.kind === "item.trim" || command.kind === "item.ripple-trim") {
      requireCapability([command.id], command.edge === "start" ? "trimStart" : "trimEnd");
      if (command.kind === "item.ripple-trim") requireCapability(command.scope, "move");
    } else if (command.kind === "item.roll") {
      requireCapability([command.left], "trimEnd");
      requireCapability([command.right], "trimStart");
    } else if (command.kind === "item.split") {
      requireCapability([command.id], "split");
      const source = capabilityByItem?.get(command.id);
      if (source !== undefined) capabilityByItem?.set(command.rightId, { ...source, item: command.rightId });
    }
    const touched: LocatedTrack[] = [];
    for (const snapshot of [project, completed]) {
      touched.push(...commandTracks(snapshot, command));
    }
    const effectiveByComp = new Map<NleComposition, ReadonlySet<string>>();
    const seen = new Set<string>();
    for (const { composition, trackId } of touched) {
      const key = `${composition.id}\0${trackId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let effective = effectiveByComp.get(composition);
      if (effective === undefined) {
        effective = resolveEffectiveLockedTracks(composition, editing.lockedTracks).effective;
        effectiveByComp.set(composition, effective);
      }
      if (effective.has(trackId)) {
        throw new Error(
          `NLE Track ${trackId} in Composition ${composition.id} is locked for ${command.kind}.`,
        );
      }
    }
  }
  return completed;
}
