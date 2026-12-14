import { resolveNleItemTitle } from "./item-title.js";
import { findNleComposition, isNlePicturePresent, nleItemEnd } from "../project.js";
import { resolveNleCompositionSignals } from "../composition-signals.js";
import { indexNleComposition } from "../indexing.js";
import { enumerateNleCompositionSignalRefs } from "../references.js";
import { nleDirectAudioCrossfadeCuts, nleDirectPictureTransitionCuts, nleTransitionWindow } from "../transition-cut.js";
import type { NleComponentDefinitions } from "./component-definition.js";
import type { NleEditingContext } from "./types.js";
import { exactTemporalFrameCount, exactTemporalRational, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import {
  isNlePictureSpace,
  isNlePictureStack,
  type NleAudioTrack,
  type NleComposition,
  type NleItem,
  type NlePictureCameraItem,
  type NlePictureCameraTrack,
  type NlePictureLayer,
  type NlePictureRigItem,
  type NlePictureRigTrack,
  type NlePictureSignalTrack,
  type NlePictureSpace,
  type NlePictureStack,
  type NlePictureTrack,
  type NleProject,
  type NleTimelineAppearance,
} from "../types.js";
import {
  timelineBracketCloseId,
  type NleTimelineAffordancePolicy,
  type NleTimelineItemCapabilities,
  type NleTimelineItemObservation,
  type NleTimelineScene,
  type NleTimelineSceneItem,
  type NleTimelineSceneTrack,
} from "./projection-types.js";

function frames(value: ExactTemporalValue, rate: TemporalRate): number {
  const exact = exactTemporalRational(value);
  const result = Number(exact.numerator * BigInt(rate.numerator)) / Number(exact.denominator * BigInt(rate.denominator));
  if (!Number.isFinite(result)) throw new Error("NLE Timeline frame projection exceeds finite UI coordinates.");
  return result;
}

function source(item: NleItem): NleTimelineSceneItem["source"] {
  return item.kind === "present" ? item.source : item.kind;
}

/** Resolve one Item's timeline visual archetype from its structural kind and installed Component definitions. */
export function resolveNleItemAppearance(
  item: NleItem,
  componentDefinitions?: NleComponentDefinitions,
): NleTimelineAppearance {
  if (item.kind === "adjust") return "bar";
  if (item.source === "component") return componentDefinitions?.find(item.component)?.timeline ?? "card";
  return "card";
}

function assertObservation(observation: NleTimelineItemObservation): void {
  if (observation === null || typeof observation !== "object" || typeof observation.item !== "string"
    || Object.keys(observation).some(key => key !== "item" && key !== "title" && key !== "text" && key !== "picture" && key !== "audioStreams")) {
    throw new Error("NLE Timeline observation is invalid.");
  }
  if (observation.title !== undefined
    && (typeof observation.title !== "string" || observation.title.trim().length === 0)) {
    throw new Error(`NLE Timeline observation ${observation.item} title is invalid.`);
  }
  if (observation.text !== undefined && typeof observation.text !== "string") {
    throw new Error(`NLE Timeline observation ${observation.item} text is invalid.`);
  }
  if (observation.picture !== undefined && (!Number.isFinite(observation.picture.sourceExtent.width)
    || observation.picture.sourceExtent.width <= 0
    || !Number.isFinite(observation.picture.sourceExtent.height)
    || observation.picture.sourceExtent.height <= 0)) {
    throw new Error(`NLE Timeline observation ${observation.item} Picture extent is invalid.`);
  }
  if (observation.audioStreams !== undefined) {
    if (!Array.isArray(observation.audioStreams) || observation.audioStreams.some(stream =>
      stream === null || typeof stream !== "object"
      || !Number.isSafeInteger(stream.streamIndex) || stream.streamIndex < 0
      || (stream.channels !== undefined && (!Number.isSafeInteger(stream.channels) || stream.channels < 1))
      || (stream.language !== undefined && typeof stream.language !== "string")
      || (stream.title !== undefined && typeof stream.title !== "string")
      || (stream.selected !== undefined && typeof stream.selected !== "boolean"))) {
      throw new Error(`NLE Timeline observation ${observation.item} audioStreams is invalid.`);
    }
  }
}

/** Compose orthogonal package and Host observations for the same exact Item. */
export function mergeNleTimelineItemObservations(
  observations: readonly NleTimelineItemObservation[],
): readonly NleTimelineItemObservation[] {
  const merged = new Map<string, NleTimelineItemObservation>();
  for (const observation of observations) {
    assertObservation(observation);
    const current = merged.get(observation.item);
    if (current === undefined) {
      merged.set(observation.item, structuredClone(observation));
      continue;
    }
    if (current.title !== undefined && observation.title !== undefined
      && current.title !== observation.title) {
      throw new Error(`NLE Timeline observations conflict on Item ${observation.item} title.`);
    }
    if (current.text !== undefined && observation.text !== undefined && current.text !== observation.text) {
      throw new Error(`NLE Timeline observations conflict on Item ${observation.item} text.`);
    }
    if (current.picture !== undefined && observation.picture !== undefined
      && (current.picture.sourceExtent.width !== observation.picture.sourceExtent.width
        || current.picture.sourceExtent.height !== observation.picture.sourceExtent.height)) {
      throw new Error(`NLE Timeline observations conflict on Item ${observation.item} Picture extent.`);
    }
    if (current.audioStreams !== undefined && observation.audioStreams !== undefined
      && JSON.stringify(current.audioStreams) !== JSON.stringify(observation.audioStreams)) {
      throw new Error(`NLE Timeline observations conflict on Item ${observation.item} audioStreams.`);
    }
    merged.set(observation.item, {
      item: observation.item,
      ...(current.title === undefined && observation.title === undefined
        ? {} : { title: current.title ?? observation.title }),
      ...(current.text === undefined && observation.text === undefined
        ? {} : { text: current.text ?? observation.text }),
      ...(current.picture === undefined && observation.picture === undefined
        ? {} : { picture: current.picture ?? observation.picture }),
      ...(current.audioStreams === undefined && observation.audioStreams === undefined
        ? {} : { audioStreams: structuredClone(current.audioStreams ?? observation.audioStreams!) }),
    });
  }
  return [...merged.values()];
}

export type NleOrderedTimelineRow =
  | {
      readonly kind: "picture";
      readonly zone: "picture";
      readonly id: string;
      readonly depth: number;
      readonly parentContainer?: { readonly kind: "stack" | "space"; readonly id: string };
      readonly inSpace: boolean;
      readonly ancestorDisabled: boolean;
      readonly track: NlePictureTrack;
    }
  | {
      readonly kind: "stack-open" | "stack-close";
      readonly zone: "picture";
      readonly id: string;
      readonly depth: number;
      readonly parentContainer?: { readonly kind: "stack" | "space"; readonly id: string };
      readonly ancestorDisabled: boolean;
      readonly stack: NlePictureStack;
    }
  | {
      readonly kind: "space-open" | "space-close";
      readonly zone: "picture";
      readonly id: string;
      readonly depth: number;
      readonly parentContainer?: { readonly kind: "stack" | "space"; readonly id: string };
      readonly ancestorDisabled: boolean;
      readonly space: NlePictureSpace;
    }
  | {
      readonly kind: "camera";
      readonly zone: "picture";
      readonly id: string;
      readonly depth: number;
      readonly parentContainer: { readonly kind: "space"; readonly id: string };
      readonly ancestorDisabled: boolean;
      readonly space: NlePictureSpace;
      readonly camera: NlePictureCameraTrack;
    }
  | {
      readonly kind: "signal";
      readonly zone: "offscreen";
      readonly id: string;
      readonly depth: 0;
      readonly ancestorDisabled: false;
      readonly signal: NlePictureSignalTrack;
    }
  | {
      readonly kind: "rig";
      readonly zone: "offscreen";
      readonly id: string;
      readonly depth: 0;
      readonly ancestorDisabled: false;
      readonly rig: NlePictureRigTrack;
    }
  | {
      readonly kind: "audio";
      readonly zone: "audio";
      readonly id: string;
      readonly depth: 0;
      readonly ancestorDisabled: false;
      readonly track: NleAudioTrack;
    };

/** Collect all lockable track and container IDs in a Composition. */
export function collectNleLockableTrackIds(composition: NleComposition): readonly string[] {
  const ids: string[] = [];
  const walk = (layers: readonly NlePictureLayer[]): void => {
    for (const layer of layers) {
      ids.push(layer.id);
      if (isNlePictureStack(layer)) {
        walk(layer.tracks);
      } else if (isNlePictureSpace(layer)) {
        if (layer.camera !== undefined) ids.push(layer.camera.id);
        for (const child of layer.tracks) ids.push(child.id);
      }
    }
  };
  walk(composition.picture.tracks);
  for (const signal of composition.picture.signals ?? []) ids.push(signal.id);
  for (const rig of composition.picture.rigs ?? []) ids.push(rig.id);
  for (const audio of composition.audio.tracks) ids.push(audio.id);
  return ids;
}

/** Expand explicit container locks (`<stack>` / `<space>`) down to all descendant tracks and containers. */
export function resolveEffectiveLockedTracks(
  composition: NleComposition,
  lockedTracks: ReadonlySet<string>,
): { readonly effective: ReadonlySet<string>; readonly inherited: ReadonlySet<string> } {
  const effective = new Set<string>();
  const inherited = new Set<string>();
  const walk = (layers: readonly NlePictureLayer[], ancestorLocked: boolean): void => {
    for (const layer of layers) {
      const ownLocked = lockedTracks.has(layer.id);
      const locked = ancestorLocked || ownLocked;
      if (locked) effective.add(layer.id);
      if (ancestorLocked && !ownLocked) inherited.add(layer.id);
      if (isNlePictureStack(layer)) {
        walk(layer.tracks, locked);
      } else if (isNlePictureSpace(layer)) {
        if (layer.camera !== undefined) {
          const camOwn = lockedTracks.has(layer.camera.id);
          if (locked || camOwn) effective.add(layer.camera.id);
          if (locked && !camOwn) inherited.add(layer.camera.id);
        }
        walk(layer.tracks, locked);
      }
    }
  };
  walk(composition.picture.tracks, false);
  for (const signal of composition.picture.signals ?? []) {
    if (lockedTracks.has(signal.id)) effective.add(signal.id);
  }
  for (const rig of composition.picture.rigs ?? []) {
    if (lockedTracks.has(rig.id)) effective.add(rig.id);
  }
  for (const audio of composition.audio.tracks) {
    if (lockedTracks.has(audio.id)) effective.add(audio.id);
  }
  return { effective, inherited };
}

/**
 * Project the Composition into its canonical top-to-bottom visual Dyck row sequence:
 * Picture layers (reversed from bottom-to-top SVML, with `<stack>` / `<space>` bracket pairs
 * and `<camera>` pinned at the top inside `<space>`), optional offscreen `<signal>` / `<rig>` band,
 * and Audio tracks in authored order.
 */
export function orderNleTimelineRows(composition: NleComposition): readonly NleOrderedTimelineRow[] {
  const rows: NleOrderedTimelineRow[] = [];
  const walk = (
    layers: readonly NlePictureLayer[],
    depth: number,
    parentContainer: { readonly kind: "stack" | "space"; readonly id: string } | undefined,
    inSpace: boolean,
    ancestorDisabled: boolean,
  ): void => {
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      const layer = layers[i]!;
      if (isNlePictureStack(layer)) {
        const disabled = ancestorDisabled || !layer.enabled;
        rows.push({
          kind: "stack-open",
          zone: "picture",
          id: layer.id,
          depth,
          ...(parentContainer === undefined ? {} : { parentContainer }),
          ancestorDisabled,
          stack: layer,
        });
        walk(layer.tracks, depth + 1, { kind: "stack", id: layer.id }, inSpace, disabled);
        rows.push({
          kind: "stack-close",
          zone: "picture",
          id: timelineBracketCloseId(layer.id),
          depth,
          ...(parentContainer === undefined ? {} : { parentContainer }),
          ancestorDisabled,
          stack: layer,
        });
        continue;
      }
      if (isNlePictureSpace(layer)) {
        const disabled = ancestorDisabled || !layer.enabled;
        rows.push({
          kind: "space-open",
          zone: "picture",
          id: layer.id,
          depth,
          ...(parentContainer === undefined ? {} : { parentContainer }),
          ancestorDisabled,
          space: layer,
        });
        if (layer.camera !== undefined) {
          rows.push({
            kind: "camera",
            zone: "picture",
            id: layer.camera.id,
            depth: depth + 1,
            parentContainer: { kind: "space", id: layer.id },
            ancestorDisabled: disabled,
            space: layer,
            camera: layer.camera,
          });
        }
        walk(layer.tracks, depth + 1, { kind: "space", id: layer.id }, true, disabled);
        rows.push({
          kind: "space-close",
          zone: "picture",
          id: timelineBracketCloseId(layer.id),
          depth,
          ...(parentContainer === undefined ? {} : { parentContainer }),
          ancestorDisabled,
          space: layer,
        });
        continue;
      }
      rows.push({
        kind: "picture",
        zone: "picture",
        id: layer.id,
        depth,
        ...(parentContainer === undefined ? {} : { parentContainer }),
        inSpace,
        ancestorDisabled,
        track: layer,
      });
    }
  };
  walk(composition.picture.tracks, 0, undefined, false, false);
  for (const signal of composition.picture.signals ?? []) {
    rows.push({
      kind: "signal",
      zone: "offscreen",
      id: signal.id,
      depth: 0,
      ancestorDisabled: false,
      signal,
    });
  }
  for (const rig of composition.picture.rigs ?? []) {
    rows.push({
      kind: "rig",
      zone: "offscreen",
      id: rig.id,
      depth: 0,
      ancestorDisabled: false,
      rig,
    });
  }
  for (const track of composition.audio.tracks) {
    rows.push({
      kind: "audio",
      zone: "audio",
      id: track.id,
      depth: 0,
      ancestorDisabled: false,
      track,
    });
  }
  return rows;
}

/** Join the active Composition, session state and finite invocation-local observations. */
export function projectNleTimeline(
  project: NleProject,
  editing: NleEditingContext,
  observations: readonly NleTimelineItemObservation[] = [],
  capabilities: readonly NleTimelineItemCapabilities[] = [],
  policy: NleTimelineAffordancePolicy = {
    move: false, trimStart: false, trimEnd: false, split: false,
  },
  componentDefinitions?: NleComponentDefinitions,
): NleTimelineScene {
  const composition = findNleComposition(project, editing.activeComposition);
  const orderedRows = orderNleTimelineRows(composition);
  const { effective: effectiveLocked, inherited: inheritedLocked } = resolveEffectiveLockedTracks(composition, editing.lockedTracks);

  const itemIds = new Set<string>();
  const pictureItemById = new Map<string, NleItem>();
  const audioItemById = new Map<string, NleItem>();
  for (const row of orderedRows) {
    if (row.kind === "picture") {
      for (const item of row.track.items) {
        itemIds.add(item.id);
        pictureItemById.set(item.id, item);
      }
    } else if (row.kind === "signal") {
      for (const item of row.signal.items) {
        itemIds.add(item.id);
        pictureItemById.set(item.id, item);
      }
    } else if (row.kind === "camera") {
      for (const item of row.camera.items) itemIds.add(item.id);
    } else if (row.kind === "rig") {
      for (const item of row.rig.items) itemIds.add(item.id);
    } else if (row.kind === "audio") {
      for (const item of row.track.items) {
        itemIds.add(item.id);
        audioItemById.set(item.id, item);
      }
    }
  }

  const byItem = new Map<string, NleTimelineItemObservation>();
  for (const observation of mergeNleTimelineItemObservations(observations)) {
    if (!itemIds.has(observation.item)) {
      throw new Error(
        `NLE Timeline observation references Item ${observation.item} outside active Composition ${composition.id}.`,
      );
    }
    byItem.set(observation.item, observation);
  }
  const groupByItem = new Map<string, string>();
  for (const group of composition.groups) {
    for (const item of group.items) groupByItem.set(item, group.id);
  }
  const capabilitiesByItem = new Map<string, NleTimelineItemCapabilities>();
  for (const capability of capabilities) {
    if (!itemIds.has(capability.item)) {
      throw new Error(
        `NLE Timeline capability references Item ${capability.item} outside active Composition ${composition.id}.`,
      );
    }
    if (capabilitiesByItem.has(capability.item)) {
      throw new Error(`NLE Timeline capabilities repeat Item ${capability.item}.`);
    }
    capabilitiesByItem.set(capability.item, capability);
  }

  const compIndex = indexNleComposition(composition);
  const signalRefCounts = new Map<string, number>();
  for (const ref of enumerateNleCompositionSignalRefs(composition)) {
    signalRefCounts.set(ref.signal, (signalRefCounts.get(ref.signal) ?? 0) + 1);
  }
  const rigRefCounts = new Map<string, number>();
  for (const rig of composition.picture.rigs ?? []) {
    const count = compIndex.rigUsers(rig.id).length;
    if (count > 0) rigRefCounts.set(rig.id, count);
  }

  const projectStandardItem = (
    trackId: string,
    medium: "picture" | "audio",
    locked: boolean,
    item: NleItem,
  ): NleTimelineSceneItem => {
    const startFrame = frames(item.start, project.editRate);
    const durationFrames = frames(item.duration, project.editRate);
    const observation = byItem.get(item.id);
    const group = groupByItem.get(item.id);
    const capability = capabilitiesByItem.get(item.id);
    return {
      id: item.id,
      track: trackId,
      kind: item.kind,
      source: source(item),
      appearance: resolveNleItemAppearance(item, componentDefinitions),
      signals: {
        picture: medium === "picture" && isNlePicturePresent(item),
        audio: medium === "audio",
      },
      ...(item.kind === "present" && item.source === "composition"
        ? { nestedComposition: item.composition }
        : {}),
      enabled: item.enabled,
      start: structuredClone(item.start),
      end: nleItemEnd(item),
      startFrame,
      durationFrames,
      ...(group === undefined ? {} : { group }),
      display: {
        title: resolveNleItemTitle(project, item, observation?.title),
        ...(observation?.text === undefined ? {} : { text: observation.text }),
      },
      affordances: {
        select: true,
        setEnabled: !locked,
        move: capability?.move === true && policy.move,
        trimStart: capability?.trimStart === true && policy.trimStart,
        trimEnd: capability?.trimEnd === true && policy.trimEnd,
        split: capability?.split === true && policy.split,
      },
    };
  };

  const projectControlItem = (
    trackId: string,
    locked: boolean,
    item: NlePictureCameraItem | NlePictureRigItem,
  ): NleTimelineSceneItem => {
    const startFrame = frames(item.start, project.editRate);
    const durationFrames = frames(item.duration, project.editRate);
    const capability = capabilitiesByItem.get(item.id);
    const group = groupByItem.get(item.id);
    const fallbackTitle = item.kind === "camera" ? "Shot" : "Transform";
    return {
      id: item.id,
      track: trackId,
      kind: item.kind,
      source: item.kind,
      appearance: "bar",
      signals: { picture: false, audio: false },
      enabled: item.enabled,
      start: structuredClone(item.start),
      end: nleItemEnd(item),
      startFrame,
      durationFrames,
      ...(group === undefined ? {} : { group }),
      display: { title: item.name?.trim() || fallbackTitle },
      affordances: {
        select: true,
        setEnabled: !locked,
        move: capability?.move === true && policy.move,
        trimStart: capability?.trimStart === true && policy.trimStart,
        trimEnd: capability?.trimEnd === true && policy.trimEnd,
        split: capability?.split === true && policy.split,
      },
    };
  };

  const { programmeEnd, editEnd } = resolveNleCompositionSignals(project, composition);
  const tracks: NleTimelineSceneTrack[] = orderedRows.map((entry): NleTimelineSceneTrack => {
    switch (entry.kind) {
      case "stack-open":
      case "stack-close": {
        const { stack } = entry;
        const locked = effectiveLocked.has(stack.id);
        const lockedByAncestor = inheritedLocked.has(stack.id);
        return {
          id: entry.id,
          ...(stack.name === undefined ? {} : { name: stack.name }),
          kind: entry.kind,
          zone: "picture",
          depth: entry.depth,
          ...(entry.parentContainer === undefined ? {} : { parentContainer: entry.parentContainer.id }),
          containerId: stack.id,
          enabled: stack.enabled,
          ...(entry.ancestorDisabled ? { disabledByAncestor: true } : {}),
          ...(entry.kind === "stack-open" ? {
            isolate: stack.isolate === true,
            ...(stack.isolate && (stack.processes?.length ?? 0) > 0 ? { stackProcessCount: stack.processes!.length } : {}),
            ...(stack.isolate && stack.mask !== undefined ? { hasMask: true } : {}),
          } : {}),
          locked,
          ...(lockedByAncestor ? { lockedByAncestor: true } : {}),
          layoutCount: 0,
          layoutLinked: false,
          items: [],
        };
      }
      case "space-open":
      case "space-close": {
        const { space } = entry;
        const locked = effectiveLocked.has(space.id);
        const lockedByAncestor = inheritedLocked.has(space.id);
        return {
          id: entry.id,
          ...(space.name === undefined ? {} : { name: space.name }),
          kind: entry.kind,
          zone: "picture",
          depth: entry.depth,
          ...(entry.parentContainer === undefined ? {} : { parentContainer: entry.parentContainer.id }),
          containerId: space.id,
          enabled: space.enabled,
          ...(entry.ancestorDisabled ? { disabledByAncestor: true } : {}),
          ...(entry.kind === "space-open" && space.mask !== undefined ? { hasMask: true } : {}),
          locked,
          ...(lockedByAncestor ? { lockedByAncestor: true } : {}),
          layoutCount: 0,
          layoutLinked: false,
          items: [],
        };
      }
      case "camera": {
        const locked = effectiveLocked.has(entry.camera.id);
        const lockedByAncestor = inheritedLocked.has(entry.camera.id);
        return {
          id: entry.camera.id,
          ...(entry.camera.name === undefined ? {} : { name: entry.camera.name }),
          kind: "camera",
          zone: "picture",
          depth: entry.depth,
          parentContainer: entry.parentContainer.id,
          inSpace: true,
          enabled: entry.camera.enabled,
          ...(entry.ancestorDisabled ? { disabledByAncestor: true } : {}),
          locked,
          ...(lockedByAncestor ? { lockedByAncestor: true } : {}),
          layoutCount: 0,
          layoutLinked: false,
          items: entry.camera.items.map(item => projectControlItem(entry.camera.id, locked, item)),
        };
      }
      case "signal": {
        const locked = effectiveLocked.has(entry.signal.id);
        const refCount = signalRefCounts.get(entry.signal.id) ?? 0;
        return {
          id: entry.signal.id,
          ...(entry.signal.name === undefined ? {} : { name: entry.signal.name }),
          kind: "signal",
          zone: "offscreen",
          depth: 0,
          enabled: entry.signal.enabled,
          ...(refCount > 0 ? { referenceCount: refCount } : {}),
          locked,
          layoutCount: entry.signal.items.length,
          layoutLinked: editing.layoutLinkedTracks?.has(entry.signal.id) === true,
          items: entry.signal.items.map(item => projectStandardItem(entry.signal.id, "picture", locked, item)),
        };
      }
      case "rig": {
        const locked = effectiveLocked.has(entry.rig.id);
        const refCount = rigRefCounts.get(entry.rig.id) ?? 0;
        return {
          id: entry.rig.id,
          ...(entry.rig.name === undefined ? {} : { name: entry.rig.name }),
          kind: "rig",
          zone: "offscreen",
          depth: 0,
          enabled: entry.rig.enabled,
          ...(refCount > 0 ? { referenceCount: refCount } : {}),
          locked,
          layoutCount: 0,
          layoutLinked: false,
          items: entry.rig.items.map(item => projectControlItem(entry.rig.id, locked, item)),
        };
      }
      case "audio": {
        const audioTrack = entry.track;
        const locked = effectiveLocked.has(audioTrack.id);
        return {
          id: audioTrack.id,
          ...(audioTrack.name === undefined ? {} : { name: audioTrack.name }),
          kind: "audio",
          zone: "audio",
          depth: 0,
          enabled: audioTrack.enabled,
          ...(audioTrack.audioBus === undefined ? {} : { audioBus: audioTrack.audioBus }),
          ...(audioTrack.gain === undefined ? {} : { audioGain: audioTrack.gain }),
          ...(audioTrack.sends?.length ? { audioSendCount: audioTrack.sends.length } : {}),
          ...(audioTrack.processes?.length ? { audioProcessCount: audioTrack.processes.length } : {}),
          locked,
          layoutCount: 0,
          layoutLinked: false,
          items: audioTrack.items.map(item => projectStandardItem(audioTrack.id, "audio", locked, item)),
        };
      }
      case "picture": {
        const pictureTrack = entry.track;
        const locked = effectiveLocked.has(pictureTrack.id);
        const lockedByAncestor = inheritedLocked.has(pictureTrack.id);
        return {
          id: pictureTrack.id,
          ...(pictureTrack.name === undefined ? {} : { name: pictureTrack.name }),
          kind: "picture",
          zone: "picture",
          depth: entry.depth,
          ...(entry.parentContainer === undefined ? {} : { parentContainer: entry.parentContainer.id }),
          enabled: pictureTrack.enabled,
          ...(entry.ancestorDisabled ? { disabledByAncestor: true } : {}),
          ...(entry.inSpace ? { inSpace: true as const } : {}),
          locked,
          ...(lockedByAncestor ? { lockedByAncestor: true } : {}),
          layoutCount: pictureTrack.items.filter(isNlePicturePresent).length,
          layoutLinked: editing.layoutLinkedTracks?.has(pictureTrack.id) === true,
          items: pictureTrack.items.map(item => projectStandardItem(pictureTrack.id, "picture", locked, item)),
        };
      }
    }
  });

  return {
    composition: composition.id,
    editRate: structuredClone(project.editRate),
    groups: structuredClone(composition.groups),
    audioBuses: structuredClone(composition.audio.buses),
    transitions: composition.picture.transitions.flatMap(value => {
      const outgoing = pictureItemById.get(value.outgoing);
      const incoming = pictureItemById.get(value.incoming);
      if (outgoing === undefined || incoming === undefined) return [];
      const cut = nleItemEnd(outgoing);
      const window = nleTransitionWindow(cut, value.duration);
      return [{
        id: value.id,
        enabled: value.enabled !== false,
        outgoing: value.outgoing,
        incoming: value.incoming,
        operator: structuredClone(value.operator),
        duration: structuredClone(value.duration),
        cutFrame: frames(cut, project.editRate),
        durationFrames: frames(value.duration, project.editRate),
        startFrame: frames(window.start, project.editRate),
        endFrame: frames(window.end, project.editRate),
      }];
    }),
    transitionCuts: orderedRows.flatMap(entry => {
      if (entry.kind === "picture" && !entry.inSpace && !effectiveLocked.has(entry.track.id)) {
        return nleDirectPictureTransitionCuts(composition, entry.track).map(({ at, outgoing, incoming }) => ({
          frame: frames(at, project.editRate), track: entry.track.id, outgoing, incoming,
        }));
      }
      if (entry.kind === "signal" && !effectiveLocked.has(entry.signal.id)) {
        return nleDirectPictureTransitionCuts(composition, entry.signal).map(({ at, outgoing, incoming }) => ({
          frame: frames(at, project.editRate), track: entry.signal.id, outgoing, incoming,
        }));
      }
      return [];
    }),
    crossfades: composition.audio.crossfades.map(value => {
      const cut = nleItemEnd(audioItemById.get(value.outgoing)!);
      const window = nleTransitionWindow(cut, value.duration);
      return {
        id: value.id,
        enabled: value.enabled !== false,
        outgoing: value.outgoing,
        incoming: value.incoming,
        curve: value.curve ?? "equal-power",
        duration: structuredClone(value.duration),
        cutFrame: frames(cut, project.editRate),
        durationFrames: frames(value.duration, project.editRate),
        startFrame: frames(window.start, project.editRate),
        endFrame: frames(window.end, project.editRate),
      };
    }),
    crossfadeCuts: orderedRows.flatMap(entry => entry.kind !== "audio" || effectiveLocked.has(entry.track.id) ? []
      : nleDirectAudioCrossfadeCuts(composition, entry.track).map(({ at, outgoing, incoming }) => ({
        frame: frames(at, project.editRate), track: entry.track.id, outgoing, incoming,
      }))),
    tracks,
    programmeEndFrame: exactTemporalFrameCount(programmeEnd, project.editRate),
    editEndFrame: frames(editEnd, project.editRate),
  };
}
