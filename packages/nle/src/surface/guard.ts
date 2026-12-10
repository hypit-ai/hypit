import type { NleEditingContext } from "./types.js";
import type { NleCommand, NleTransaction } from "../transaction.js";
import { applyNleTransaction } from "../transaction.js";
import type { NleComposition, NleItem, NleProject, NleTrack } from "../types.js";
import type { NleTimelineItemCapabilities } from "./projection-types.js";

type LocatedTrack = {
  readonly composition: NleComposition;
  readonly track: NleTrack;
};

type LocatedItem = LocatedTrack & {
  readonly item: NleItem;
};

function findTrack(project: NleProject, id: string): LocatedTrack | undefined {
  for (const composition of project.compositions) {
    const pictureTrack = composition.picture.tracks.find((candidate) => candidate.id === id);
    if (pictureTrack !== undefined) return { composition, track: pictureTrack };
    const audioTrack = composition.audio.tracks.find((candidate) => candidate.id === id);
    if (audioTrack !== undefined) return { composition, track: audioTrack };
  }
  return undefined;
}

function findItem(project: NleProject, id: string): LocatedItem | undefined {
  for (const composition of project.compositions) {
    for (const track of composition.picture.tracks) {
      const item = track.items.find((candidate) => candidate.id === id);
      if (item !== undefined) return { composition, track, item };
    }
    for (const track of composition.audio.tracks) {
      const item = track.items.find((candidate) => candidate.id === id);
      if (item !== undefined) return { composition, track, item };
    }
  }
  return undefined;
}

function parameterRecordTracks(project: NleProject, id: string): readonly LocatedTrack[] {
  const result: LocatedTrack[] = [];
  for (const composition of project.compositions) {
    for (const track of composition.picture.tracks) {
      if (track.items.some(item => {
        if (item.kind === "adjust") return item.parameterRefs?.includes(id) === true;
        if (item.source === "component" && item.parameterRefs?.includes(id) === true) return true;
        return (item.picture.processes ?? []).some(process => process.parameterRefs?.includes(id) === true);
      })) {
        result.push({ composition, track });
      }
    }
    for (const track of composition.audio.tracks) {
      if ((track.processes ?? []).some(process => process.parameterRefs?.includes(id) === true)
        || track.items.some(item => (item.processes ?? []).some(process => process.parameterRefs?.includes(id) === true))) {
        result.push({ composition, track });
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
    case "picture-track.add":
    case "audio-track.add":
    case "audio-bus.add":
    case "audio-bus.replace":
    case "audio-bus.remove":
      return [];
    case "composition.remove": {
      const composition = project.compositions.find((candidate) => candidate.id === command.id);
      return composition === undefined
        ? []
        : [...composition.picture.tracks, ...composition.audio.tracks].map((track) => ({ composition, track }));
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
    default:
      throw new Error(`Unknown NLE command: ${String((command as { readonly kind?: unknown }).kind)}.`);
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
    if (command.kind === "picture-item.add" || command.kind === "audio-item.add") {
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
    const seen = new Set<string>();
    for (const { composition, track } of touched) {
      const key = `${composition.id}\0${track.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (editing.lockedTracks.has(track.id)) {
        throw new Error(
          `NLE Track ${track.id} in Composition ${composition.id} is locked for ${command.kind}.`,
        );
      }
    }
  }
  return completed;
}
