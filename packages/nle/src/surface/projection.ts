import { resolveNleItemTitle } from "./item-title.js";
import { findNleComposition, isNlePicturePresent, nleItemEnd } from "../project.js";
import { resolveNleCompositionSignals } from "../composition-signals.js";
import { nleDirectAudioCrossfadeCuts, nleDirectPictureTransitionCuts, nleTransitionWindow } from "../transition-cut.js";
import type { NleEditingContext } from "./types.js";
import { exactTemporalFrameCount, exactTemporalRational, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import type { NleAudioTrack, NleComposition, NleItem, NlePictureTrack, NleProject } from "../types.js";
import type {
  NleTimelineAffordancePolicy,
  NleTimelineItemObservation,
  NleTimelineItemCapabilities,
  NleTimelineScene,
  NleTimelineSceneItem,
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

function assertObservation(observation: NleTimelineItemObservation): void {
  if (observation === null || typeof observation !== "object" || typeof observation.item !== "string"
    || Object.keys(observation).some(key => key !== "item" && key !== "title" && key !== "text" && key !== "picture")) {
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
    merged.set(observation.item, {
      item: observation.item,
      ...(current.title === undefined && observation.title === undefined
        ? {} : { title: current.title ?? observation.title }),
      ...(current.text === undefined && observation.text === undefined
        ? {} : { text: current.text ?? observation.text }),
      ...(current.picture === undefined && observation.picture === undefined
        ? {} : { picture: current.picture ?? observation.picture }),
    });
  }
  return [...merged.values()];
}

export type NleOrderedTimelineTrack =
  | { readonly medium: "picture"; readonly track: NlePictureTrack }
  | { readonly medium: "audio"; readonly track: NleAudioTrack };

/** Picture tracks are ordered bottom-to-top in the Project (top-to-bottom in the editor); Audio tracks sit below in authored order. */
export function orderNleTimelineTracks(composition: NleComposition): readonly NleOrderedTimelineTrack[] {
  return [
    ...[...composition.picture.tracks].reverse().map(track => ({ medium: "picture" as const, track })),
    ...composition.audio.tracks.map(track => ({ medium: "audio" as const, track })),
  ];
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
): NleTimelineScene {
  const composition = findNleComposition(project, editing.activeComposition);
  const allTracks = [...composition.picture.tracks, ...composition.audio.tracks];
  const itemIds = new Set(allTracks.flatMap((track) => track.items.map((item) => item.id)));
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

  const { programmeEnd, editEnd } = resolveNleCompositionSignals(project, composition);
  const timelineTracks = orderNleTimelineTracks(composition);
  const tracks = timelineTracks.map((entry) => {
    const { medium, track } = entry;
    const locked = editing.lockedTracks.has(track.id);
    const items = track.items.map((item): NleTimelineSceneItem => {
      const startFrame = frames(item.start, project.editRate);
      const durationFrames = frames(item.duration, project.editRate);
      const observation = byItem.get(item.id);
      const group = groupByItem.get(item.id);
      const capability = capabilitiesByItem.get(item.id);
      return {
        id: item.id,
        track: track.id,
        kind: item.kind,
        source: source(item),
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
    });
    if (entry.medium === "audio") {
      const audioTrack = entry.track;
      return {
        id: audioTrack.id,
        ...(audioTrack.name === undefined ? {} : { name: audioTrack.name }),
        layoutCount: 0,
        layoutLinked: false,
        kind: "audio" as const,
        role: "audio" as const,
        enabled: audioTrack.enabled,
        ...(audioTrack.audioBus === undefined ? {} : { audioBus: audioTrack.audioBus }),
        ...(audioTrack.gain === undefined ? {} : { audioGain: audioTrack.gain }),
        ...(audioTrack.sends?.length ? { audioSendCount: audioTrack.sends.length } : {}),
        ...(audioTrack.processes?.length ? { audioProcessCount: audioTrack.processes.length } : {}),
        locked,
        items,
      };
    }
    const pictureTrack = entry.track;
    return {
      id: pictureTrack.id,
      ...(pictureTrack.name === undefined ? {} : { name: pictureTrack.name }),
      layoutCount: pictureTrack.items.filter(isNlePicturePresent).length,
      layoutLinked: editing.layoutLinkedTracks?.has(pictureTrack.id) === true,
      kind: "picture" as const,
      role: pictureTrack.role,
      enabled: pictureTrack.enabled,
      locked,
      items,
    };
  });
  const pictureItemById = new Map(composition.picture.tracks.flatMap(track => track.items.map(item => [item.id, item] as const)));
  const audioItemById = new Map(composition.audio.tracks.flatMap(track => track.items.map(item => [item.id, item] as const)));
  return {
    composition: composition.id,
    editRate: structuredClone(project.editRate),
    groups: structuredClone(composition.groups),
    audioBuses: structuredClone(composition.audio.buses),
    transitions: composition.picture.transitions.map(value => {
      const cut = nleItemEnd(pictureItemById.get(value.outgoing)!);
      const window = nleTransitionWindow(cut, value.duration);
      return {
        id: value.id,
        enabled: value.enabled !== false,
        outgoing: value.outgoing,
        incoming: value.incoming,
        operator: structuredClone(value.operator),
        cutFrame: frames(cut, project.editRate),
        durationFrames: frames(value.duration, project.editRate),
        startFrame: frames(window.start, project.editRate),
        endFrame: frames(window.end, project.editRate),
      };
    }),
    transitionCuts: timelineTracks.flatMap(entry => entry.medium !== "picture" || editing.lockedTracks.has(entry.track.id) ? []
      : nleDirectPictureTransitionCuts(composition, entry.track).map(({ at, outgoing, incoming }) => ({
        frame: frames(at, project.editRate), track: entry.track.id, outgoing, incoming,
      }))),
    crossfades: composition.audio.crossfades.map(value => {
      const cut = nleItemEnd(audioItemById.get(value.outgoing)!);
      const window = nleTransitionWindow(cut, value.duration);
      return {
        id: value.id,
        enabled: value.enabled !== false,
        outgoing: value.outgoing,
        incoming: value.incoming,
        curve: value.curve ?? "equal-power",
        cutFrame: frames(cut, project.editRate),
        durationFrames: frames(value.duration, project.editRate),
        startFrame: frames(window.start, project.editRate),
        endFrame: frames(window.end, project.editRate),
      };
    }),
    crossfadeCuts: timelineTracks.flatMap(entry => entry.medium !== "audio" || editing.lockedTracks.has(entry.track.id) ? []
      : nleDirectAudioCrossfadeCuts(composition, entry.track).map(({ at, outgoing, incoming }) => ({
        frame: frames(at, project.editRate), track: entry.track.id, outgoing, incoming,
      }))),
    tracks,
    programmeEndFrame: exactTemporalFrameCount(programmeEnd, project.editRate),
    editEndFrame: frames(editEnd, project.editRate),
  };
}
