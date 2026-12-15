import {
  addExactTemporalValues, compareExactTemporalValues, exactTemporalZero,
} from "@hypit/temporal/algebra";
import {
  isNlePictureSpace,
  isNlePictureStack,
  type NleAudioItem,
  type NleAudioTrack,
  type NleComposition,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePicturePresentItem,
  type NlePictureSignalTrack,
  type NlePictureTrack,
  type NleProject,
} from "./types.js";

export type NlePictureSignalEntry = {
  readonly track: NlePictureTrack;
  readonly item: NlePictureItem;
  readonly signal: "present" | "adjust" | undefined;
  readonly ancestorEnabled: boolean;
};

export type NleOffscreenPictureSignalEntry = {
  readonly track: NlePictureSignalTrack;
  readonly item: NlePicturePresentItem;
  readonly produces: boolean;
};

export type NleAudioSignalEntry = {
  readonly track: NleAudioTrack;
  readonly item: NleAudioItem;
  readonly audible: boolean;
};

export type NleCompositionOutputs = { readonly picture: boolean; readonly audio: boolean };

/** Resolve Picture and Audio signal maps independently, sharing only Composition clock bounds. */
export function resolveNleCompositionSignals(project: NleProject, composition: NleComposition) {
  const definitions = new Map(project.compositions.map(value => [value.id, value]));
  const pictureByComposition = new Map<string, boolean>();
  const audioByComposition = new Map<string, boolean>();
  const visitingPicture = new Set<string>();
  const visitingAudio = new Set<string>();

  const hasVisibleLayers = (layers: readonly NlePictureLayer[]): boolean => layers.some(layer => {
    if (!layer.enabled) return false;
    if (isNlePictureStack(layer) || isNlePictureSpace(layer)) return hasVisibleLayers(layer.tracks);
    return layer.items.some(member => member.kind === "present" && member.enabled && placesPicture(member));
  });

  function placesPicture(item: NlePicturePresentItem): boolean {
    if (item.source !== "composition" || (item.picture.processes?.length ?? 0) > 0) return true;
    const id = item.composition;
    const cached = pictureByComposition.get(id);
    if (cached !== undefined) return cached;
    const child = definitions.get(id);
    if (child === undefined || visitingPicture.has(id)) {
      throw new Error(`NLE Item ${item.id} has an unresolved Picture source in Composition ${id}.`);
    }
    visitingPicture.add(id);
    const visible = hasVisibleLayers(child.picture.tracks);
    visitingPicture.delete(id);
    pictureByComposition.set(id, visible);
    return visible;
  }

  function placesAudio(item: NleAudioItem): boolean {
    if (item.source !== "composition" || (item.processes?.length ?? 0) > 0) return true;
    const id = item.composition;
    const cached = audioByComposition.get(id);
    if (cached !== undefined) return cached;
    const child = definitions.get(id);
    if (child === undefined || visitingAudio.has(id)) {
      throw new Error(`NLE Item ${item.id} has an unresolved Audio source in Composition ${id}.`);
    }
    visitingAudio.add(id);
    const audible = child.audio.tracks.some(track => track.enabled
      && track.items.some(member => member.enabled && placesAudio(member)));
    visitingAudio.delete(id);
    audioByComposition.set(id, audible);
    return audible;
  }

  const pictureItems = new Map<string, NlePictureSignalEntry>();
  const signalItems = new Map<string, NleOffscreenPictureSignalEntry>();
  const audioItems = new Map<string, NleAudioSignalEntry>();
  let programmeEnd = exactTemporalZero();
  let sourceEnd = exactTemporalZero();
  let editEnd = exactTemporalZero();
  let hasPicture = false;
  let hasAudio = false;

  const walkPictureLayers = (layers: readonly NlePictureLayer[], ancestorEnabled: boolean): void => {
    for (const layer of layers) {
      const layerEnabled = ancestorEnabled && layer.enabled;
      if (isNlePictureStack(layer) || isNlePictureSpace(layer)) {
        walkPictureLayers(layer.tracks, layerEnabled);
        continue;
      }
      for (const item of layer.items) {
        const signal: "present" | "adjust" | undefined = item.kind === "adjust"
          ? "adjust"
          : (placesPicture(item) ? "present" : undefined);
        const active = layerEnabled && item.enabled;
        pictureItems.set(item.id, { track: layer, item, signal, ancestorEnabled });
        if (active && signal === "present") hasPicture = true;

        const end = addExactTemporalValues(item.start, item.duration);
        if (compareExactTemporalValues(end, editEnd) > 0) editEnd = end;
        if (item.kind === "present" && compareExactTemporalValues(end, sourceEnd) > 0) sourceEnd = end;
        if (active && signal === "present" && compareExactTemporalValues(end, programmeEnd) > 0) programmeEnd = end;
      }
    }
  };
  walkPictureLayers(composition.picture.tracks, true);

  // Offscreen Picture Signal Tracks never enter main Z-order and never extend programmeEnd or sourceEnd.
  for (const signalTrack of composition.picture.signals ?? []) {
    for (const item of signalTrack.items) {
      const produces = placesPicture(item);
      signalItems.set(item.id, { track: signalTrack, item, produces });
      const end = addExactTemporalValues(item.start, item.duration);
      if (compareExactTemporalValues(end, editEnd) > 0) editEnd = end;
    }
  }

  for (const track of composition.audio.tracks) {
    for (const item of track.items) {
      const audible = placesAudio(item);
      const active = track.enabled && item.enabled;
      audioItems.set(item.id, { track, item, audible });
      if (active && audible) hasAudio = true;

      const end = addExactTemporalValues(item.start, item.duration);
      if (compareExactTemporalValues(end, editEnd) > 0) editEnd = end;
      if (compareExactTemporalValues(end, sourceEnd) > 0) sourceEnd = end;
      if (active && audible && compareExactTemporalValues(end, programmeEnd) > 0) programmeEnd = end;
    }
  }

  return { pictureItems, signalItems, audioItems, programmeEnd, sourceEnd, editEnd, hasPicture, hasAudio };
}

/** Select the ordered, enabled Picture and Audio signals for one compilation. */
export function selectNleCompositionOutputs(project: NleProject, composition: NleComposition, outputs: NleCompositionOutputs) {
  const { pictureItems, signalItems, audioItems, programmeEnd, sourceEnd } = resolveNleCompositionSignals(project, composition);
  const pictureOrder: string[] = [];
  const signalOrder: string[] = [];
  const audioOrder: string[] = [];
  const requiredPicture = new Set<string>();
  const requiredSignals = new Set<string>();
  const requiredAudio = new Set<string>();

  if (outputs.picture) {
    for (const [id, { track, item, signal, ancestorEnabled }] of pictureItems) {
      if (!ancestorEnabled || !track.enabled || !item.enabled || compareExactTemporalValues(item.start, programmeEnd) >= 0) continue;
      if (signal === "present" || signal === "adjust") {
        pictureOrder.push(id);
        if (signal === "present") requiredPicture.add(id);
      }
    }
    for (const [id, { track, item, produces }] of signalItems) {
      if (!track.enabled || !item.enabled || !produces || compareExactTemporalValues(item.start, programmeEnd) >= 0) continue;
      signalOrder.push(id);
      requiredSignals.add(id);
    }
  }

  if (outputs.audio) {
    for (const [id, { track, item, audible }] of audioItems) {
      if (!track.enabled || !item.enabled || compareExactTemporalValues(item.start, programmeEnd) >= 0) continue;
      if (audible) {
        audioOrder.push(id);
        requiredAudio.add(id);
      }
    }
  }

  return { programmeEnd, sourceEnd, pictureItems, signalItems, audioItems, pictureOrder, signalOrder, audioOrder, requiredPicture, requiredSignals, requiredAudio };
}
