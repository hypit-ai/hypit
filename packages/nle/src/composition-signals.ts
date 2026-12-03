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
  const visiting = new Set<string>();

  function placesAudio(item: NlePresentItem): boolean {
    if (item.audio === undefined) return false;
    if (item.source !== "composition" || (item.audio.processes?.length ?? 0) > 0) return true;
    const id = item.composition;
    const cached = audioByComposition.get(id);
    if (cached !== undefined) return cached;
    const child = definitions.get(id);
    if (child === undefined || visiting.has(id)) throw new Error(`NLE Item ${item.id} has an unresolved Audio source in Composition ${id}.`);
    visiting.add(id);
    const audible = child.tracks.some(track => track.items.some(member => member.kind === "present" && placesAudio(member)));
    visiting.delete(id);
    audioByComposition.set(id, audible);
    return audible;
  }

  const matteSources = new Set(composition.mattes.map(relation => relation.matte));
  const located = new Map<string, ItemSignals>();
  let programmeEnd = exactTemporalZero();
  let editEnd = exactTemporalZero();
  for (const track of composition.tracks) for (const item of track.items) {
    const picture = item.kind === "present" && item.picture !== undefined
      ? (matteSources.has(item.id) ? "matte" : "present")
      : item.kind === "adjust" && track.kind === "picture" ? "adjust" : undefined;
    const audio = item.kind === "present" && placesAudio(item)
      ? "present" : item.kind === "adjust" && track.kind === "audio" ? "adjust" : undefined;
    located.set(item.id, { item, track, picture, audio });

    const end = addExactTemporalValues(item.start, item.duration);
    if (compareExactTemporalValues(end, editEnd) > 0) editEnd = end;
    if ((picture === "present" || audio === "present") && compareExactTemporalValues(end, programmeEnd) > 0) {
      programmeEnd = end;
    }
  }
  return { located, programmeEnd, editEnd };
}

/** Select the ordered, enabled signals and their required Picture inputs for one compilation. */
export function selectNleCompositionOutputs(project: NleProject, composition: NleComposition, outputs: NleCompositionOutputs) {
  const { located, programmeEnd } = resolveNleCompositionSignals(project, composition);
  const pictureOrder: string[] = [];
  const audioOrder: string[] = [];
  const requiredPicture = new Set<string>();
  const requiredAudio = new Set<string>();
  for (const [id, { item, track, picture, audio }] of located) {
    if (!item.enabled || compareExactTemporalValues(item.start, programmeEnd) >= 0) continue;
    if (outputs.picture && track.pictureEnabled && (picture === "present" || picture === "adjust")) {
      pictureOrder.push(id);
      if (picture === "present") requiredPicture.add(id);
    }
    if (outputs.audio && track.audioEnabled && audio !== undefined) {
      audioOrder.push(id);
      if (audio === "present") requiredAudio.add(id);
    }
  }
  const matteByContent = new Map(composition.mattes.flatMap(relation => {
    if (relation.enabled === false) return [];
    const source = located.get(relation.matte)!;
    return source.track.pictureEnabled && source.item.enabled ? [[relation.content, relation] as const] : [];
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
