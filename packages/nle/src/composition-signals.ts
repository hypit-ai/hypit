import {
  addExactTemporalValues, compareExactTemporalValues, exactTemporalZero,
} from "@hypit/temporal/algebra";
import type { NleComposition, NleItem, NlePresentItem, NleProject, NleTrack } from "./types.js";

type SignalUse = "present" | "adjust";
type ItemSignals = {
  readonly item: NleItem;
  readonly track: NleTrack;
  readonly picture: SignalUse | "matte" | undefined;
  readonly audio: SignalUse | undefined;
};

export type NleCompositionOutputs = { readonly picture: boolean; readonly audio: boolean };

/** Describe each authored signal's destination independently of the live switches. */
export function resolveNleCompositionSignals(project: NleProject, composition: NleComposition) {
  const definitions = new Map(project.compositions.map(value => [value.id, value]));
  const audioByComposition = new Map<string, boolean>();
  const pictureByComposition = new Map<string, boolean>();
  const visitingAudio = new Set<string>();
  const visitingPicture = new Set<string>();

  function placesAudio(item: NlePresentItem): boolean {
    if (item.audio === undefined) return false;
    if (item.source !== "composition" || (item.audio.processes?.length ?? 0) > 0) return true;
    const id = item.composition;
    const cached = audioByComposition.get(id);
    if (cached !== undefined) return cached;
    const child = definitions.get(id);
    if (child === undefined || visitingAudio.has(id)) throw new Error(`NLE Item ${item.id} has an unresolved Audio source in Composition ${id}.`);
    visitingAudio.add(id);
    const audible = child.tracks.some(track => track.kind === "audio" && track.items.some(member => member.kind === "present" && placesAudio(member)));
    visitingAudio.delete(id);
    audioByComposition.set(id, audible);
    return audible;
  }

  function placesPicture(item: NlePresentItem): boolean {
    if (item.picture === undefined) return false;
    if (item.source !== "composition" || (item.picture.processes?.length ?? 0) > 0) return true;
    const id = item.composition;
    const cached = pictureByComposition.get(id);
    if (cached !== undefined) return cached;
    const child = definitions.get(id);
    if (child === undefined || visitingPicture.has(id)) throw new Error(`NLE Item ${item.id} has an unresolved Picture source in Composition ${id}.`);
    visitingPicture.add(id);
    const visible = child.tracks.some(track => track.kind === "picture" && track.items.some(member => member.kind === "present" && placesPicture(member)));
    visitingPicture.delete(id);
    pictureByComposition.set(id, visible);
    return visible;
  }

  const matteSources = new Set(composition.mattes.map(relation => relation.matte));
  const located = new Map<string, ItemSignals>();
  let programmeEnd = exactTemporalZero();
  let editEnd = exactTemporalZero();
  let hasPicture = false;
  let hasAudio = false;
  for (const track of composition.tracks) for (const item of track.items) {
    const picture = track.kind === "picture"
      ? (item.kind === "present" && item.picture !== undefined
        ? (matteSources.has(item.id) ? "matte" : "present")
        : item.kind === "adjust" ? "adjust" : undefined)
      : undefined;
    const audio = track.kind === "audio" && item.kind === "present" && placesAudio(item) ? "present" : undefined;
    located.set(item.id, { item, track, picture, audio });
    if (picture === "present" && item.kind === "present" && placesPicture(item)) hasPicture = true;
    if (audio === "present") hasAudio = true;

    const end = addExactTemporalValues(item.start, item.duration);
    if (compareExactTemporalValues(end, editEnd) > 0) editEnd = end;
    if ((picture === "present" || audio === "present") && compareExactTemporalValues(end, programmeEnd) > 0) {
      programmeEnd = end;
    }
  }
  return { located, programmeEnd, editEnd, hasPicture, hasAudio };
}

/** Select the ordered, enabled signals and their required Picture inputs for one compilation. */
export function selectNleCompositionOutputs(project: NleProject, composition: NleComposition, outputs: NleCompositionOutputs) {
  const { located, programmeEnd } = resolveNleCompositionSignals(project, composition);
  const pictureOrder: string[] = [];
  const audioOrder: string[] = [];
  const requiredPicture = new Set<string>();
  const requiredAudio = new Set<string>();
  for (const [id, { item, track, picture, audio }] of located) {
    if (!item.enabled || !track.enabled || compareExactTemporalValues(item.start, programmeEnd) >= 0) continue;
    if (outputs.picture && track.kind === "picture" && (picture === "present" || picture === "adjust")) {
      pictureOrder.push(id);
      if (picture === "present") requiredPicture.add(id);
    }
    if (outputs.audio && track.kind === "audio" && audio !== undefined) {
      audioOrder.push(id);
      if (audio === "present") requiredAudio.add(id);
    }
  }
  const matteByContent = new Map(composition.mattes.flatMap(relation => {
    if (relation.enabled === false) return [];
    const source = located.get(relation.matte)!;
    return source.track.enabled && source.item.enabled ? [[relation.content, relation] as const] : [];
  }));
  for (const id of pictureOrder) {
    const matte = matteByContent.get(id);
    if (matte !== undefined) requiredPicture.add(matte.matte);
  }
  // Newly added Present inputs can have Matte sources of their own.
  for (const id of requiredPicture) {
    const matte = matteByContent.get(id);
    if (matte !== undefined) requiredPicture.add(matte.matte);
  }
  return { programmeEnd, located, matteByContent, pictureOrder, audioOrder, requiredPicture, requiredAudio };
}
