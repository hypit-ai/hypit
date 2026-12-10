import { resolveNleItemTitle } from "./item-title.js";
import { findNleComposition, isNleMatteTarget, isNlePicturePresent, nleItemEnd } from "../project.js";
import { resolveNleCompositionSignals } from "../composition-signals.js";
import { nleDirectTransitionCuts, nleTransitionWindow } from "../transition-cut.js";
import type { NleEditingContext } from "./types.js";
import { exactTemporalFrameCount, exactTemporalRational, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import type { NleItem, NleProject, NleTrack } from "../types.js";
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

/** Picture tracks are ordered bottom-to-top in the Project (top-to-bottom in the editor); Audio tracks sit below in authored order. */
export function orderNleTimelineTracks(tracks: readonly NleTrack[]): readonly NleTrack[] {
  const picture = tracks.filter(track => track.kind === "picture").reverse();
  const audio = tracks.filter(track => track.kind === "audio");
  return [...picture, ...audio];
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
  const itemIds = new Set(composition.tracks.flatMap((track) => track.items.map((item) => item.id)));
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
  const matteContents = new Set(composition.mattes.map(({ content }) => content));
  const requiredItems = new Set([
    ...composition.transitions.flatMap(({ outgoing, incoming }) => [outgoing, incoming]),
    ...composition.mattes.flatMap(({ content, matte }) => [content, matte]),
  ]);
  const timelineTracks = orderNleTimelineTracks(composition.tracks);
  const tracks = timelineTracks.map((track) => {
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
          picture: isNlePicturePresent(item),
          audio: item.kind === "present" && item.audio !== undefined,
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
          setEnabled: !locked && !requiredItems.has(item.id),
          bindMatte: !locked && item.enabled && !matteContents.has(item.id) && isNleMatteTarget(item, track),
          move: capability?.move === true && policy.move,
          trimStart: capability?.trimStart === true && policy.trimStart,
          trimEnd: capability?.trimEnd === true && policy.trimEnd,
          split: capability?.split === true && policy.split,
        },
      };
    });
    return {
      id: track.id,
      ...(track.name === undefined ? {} : { name: track.name }),
      layoutCount: track.items.filter(isNlePicturePresent).length,
      layoutLinked: editing.layoutLinkedTracks?.has(track.id) === true,
      kind: track.kind,
      role: track.role,
      enabled: track.enabled,
      ...(track.kind === "audio" ? {
        ...(track.audioBus === undefined ? {} : { audioBus: track.audioBus }),
        ...(track.gain === undefined ? {} : { audioGain: track.gain }),
        ...(track.sends?.length ? { audioSendCount: track.sends.length } : {}),
        ...(track.processes?.length ? { audioProcessCount: track.processes.length } : {}),
      } : {}),
      locked,
      items,
    };
  });
  const trackByItem = new Map(composition.tracks.flatMap(track => track.items.map(item => [item.id, track] as const)));
  const itemById = new Map(composition.tracks.flatMap(track => track.items.map(item => [item.id, item] as const)));
  return {
    composition: composition.id,
    editRate: structuredClone(project.editRate),
    groups: structuredClone(composition.groups),
    audioBuses: structuredClone(composition.audioBuses ?? []),
    transitions: composition.transitions.map(value => {
      const cut = nleItemEnd(itemById.get(value.outgoing)!);
      const window = nleTransitionWindow(cut, value.duration);
      return {
        id: value.id,
        medium: trackByItem.get(value.outgoing)!.kind,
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
    transitionCuts: timelineTracks.flatMap(track => editing.lockedTracks.has(track.id) ? []
      : nleDirectTransitionCuts(composition, track).map(({ at, medium, outgoing, incoming }) => ({
        medium, frame: frames(at, project.editRate), track: track.id, outgoing, incoming,
      }))),
    mattes: composition.mattes.map((value) => ({
      id: value.id,
      content: value.content,
      matte: value.matte,
    })),
    tracks,
    programmeEndFrame: exactTemporalFrameCount(programmeEnd, project.editRate),
    editEndFrame: frames(editEnd, project.editRate),
  };
}
