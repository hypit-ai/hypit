import { parseNleAddress, type NleAddress } from "./addresses.js";
import {
  flattenNleAllItems,
  isNlePictureSpace,
  isNlePictureStack,
  type NleComposition,
  type NlePictureLayer,
  type NlePictureSpace,
  type NlePictureStack,
  type NlePictureTrack,
  type NleProject,
  type NleTimelineItemBase,
} from "./types.js";

function indexPictureLayers(layers: readonly NlePictureLayer[], out = new Map<string, NlePictureLayer>()): Map<string, NlePictureLayer> {
  for (const layer of layers) {
    out.set(layer.id, layer);
    if (isNlePictureStack(layer)) indexPictureLayers(layer.tracks, out);
    else if (isNlePictureSpace(layer)) indexPictureLayers(layer.tracks, out);
  }
  return out;
}

function mergeKeyedList<T extends { readonly id: string }>(
  nowList: readonly T[],
  thenList: readonly T[],
  addressOf: (id: string) => NleAddress,
  addresses: ReadonlySet<NleAddress>,
  reorderByTarget: boolean,
): readonly T[] {
  const nowById = new Map(nowList.map(entry => [entry.id, entry]));
  const thenById = new Map(thenList.map(entry => [entry.id, entry]));

  if (reorderByTarget) {
    const result: T[] = [];
    const seen = new Set<string>();
    for (const thenEntry of thenList) {
      seen.add(thenEntry.id);
      const addr = addressOf(thenEntry.id);
      if (addresses.has(addr)) {
        result.push(structuredClone(thenEntry));
      } else {
        const current = nowById.get(thenEntry.id);
        result.push(current === undefined ? structuredClone(thenEntry) : current);
      }
    }
    for (const nowEntry of nowList) {
      if (seen.has(nowEntry.id)) continue;
      if (!addresses.has(addressOf(nowEntry.id))) {
        result.push(nowEntry);
      }
    }
    return result;
  }

  const result: T[] = [];
  const seen = new Set<string>();
  for (const nowEntry of nowList) {
    seen.add(nowEntry.id);
    const addr = addressOf(nowEntry.id);
    if (!addresses.has(addr)) {
      result.push(nowEntry);
      continue;
    }
    const thenEntry = thenById.get(nowEntry.id);
    if (thenEntry !== undefined) result.push(structuredClone(thenEntry));
  }
  for (const thenEntry of thenList) {
    if (seen.has(thenEntry.id)) continue;
    if (addresses.has(addressOf(thenEntry.id))) {
      result.push(structuredClone(thenEntry));
    }
  }
  return result;
}

function mergeTrackItems<T extends NleTimelineItemBase>(
  nowItems: readonly T[],
  thenItems: readonly T[],
  layerTouched: boolean,
  addresses: ReadonlySet<NleAddress>,
  currentItemsById: ReadonlyMap<string, NleTimelineItemBase>,
  targetItemsById: ReadonlyMap<string, NleTimelineItemBase>,
): readonly T[] {
  if (layerTouched) {
    return thenItems.map(thenItem => {
      if (!addresses.has(`item/${thenItem.id}`)) {
        const latest = currentItemsById.get(thenItem.id);
        if (latest !== undefined) return latest as T;
      }
      return structuredClone(thenItem);
    });
  }
  let changed = false;
  const merged = nowItems.map(nowItem => {
    if (!addresses.has(`item/${nowItem.id}`)) return nowItem;
    const restored = targetItemsById.get(nowItem.id);
    if (restored === undefined) return nowItem;
    changed = true;
    return structuredClone(restored) as T;
  });
  return changed ? merged : nowItems;
}

function mergePictureLayer(
  nowLayer: NlePictureLayer | undefined,
  thenLayer: NlePictureLayer | undefined,
  compId: string,
  addresses: ReadonlySet<NleAddress>,
  nowLayerById: ReadonlyMap<string, NlePictureLayer>,
  thenLayerById: ReadonlyMap<string, NlePictureLayer>,
  currentItemsById: ReadonlyMap<string, NleTimelineItemBase>,
  targetItemsById: ReadonlyMap<string, NleTimelineItemBase>,
): NlePictureLayer {
  const ref = thenLayer ?? nowLayer!;
  const layerTouched = addresses.has(`layer/${compId}/${ref.id}`);
  const base = layerTouched ? (thenLayer ?? nowLayer!) : (nowLayer ?? thenLayer!);

  if (isNlePictureStack(base)) {
    const nowStack = nowLayer !== undefined && isNlePictureStack(nowLayer) ? nowLayer : undefined;
    const thenStack = thenLayer !== undefined && isNlePictureStack(thenLayer) ? thenLayer : undefined;
    const childTracks = mergePictureLayerList(
      nowStack?.tracks ?? [],
      thenStack?.tracks ?? [],
      layerTouched,
      compId,
      addresses,
      nowLayerById,
      thenLayerById,
      currentItemsById,
      targetItemsById,
    );
    const cloned = structuredClone(base) as NlePictureStack;
    return { ...cloned, tracks: childTracks };
  }

  if (isNlePictureSpace(base)) {
    const nowSpace = nowLayer !== undefined && isNlePictureSpace(nowLayer) ? nowLayer : undefined;
    const thenSpace = thenLayer !== undefined && isNlePictureSpace(thenLayer) ? thenLayer : undefined;
    const childTracks = mergePictureLayerList(
      nowSpace?.tracks ?? [],
      thenSpace?.tracks ?? [],
      layerTouched,
      compId,
      addresses,
      nowLayerById,
      thenLayerById,
      currentItemsById,
      targetItemsById,
    ) as readonly NlePictureTrack[];

    let camera = base.camera;
    const chosenCam = layerTouched ? thenSpace?.camera : (nowSpace?.camera ?? thenSpace?.camera);
    if (chosenCam !== undefined) {
      const camTouched = addresses.has(`layer/${compId}/${chosenCam.id}`);
      const nowCam = nowSpace?.camera?.id === chosenCam.id ? nowSpace.camera : undefined;
      const thenCam = thenSpace?.camera?.id === chosenCam.id ? thenSpace.camera : undefined;
      const camBase = camTouched ? (thenCam ?? chosenCam) : (nowCam ?? chosenCam);
      camera = {
        ...structuredClone(camBase),
        items: mergeTrackItems(
          nowCam?.items ?? [],
          thenCam?.items ?? [],
          camTouched,
          addresses,
          currentItemsById,
          targetItemsById,
        ),
      };
    } else if (layerTouched) {
      camera = undefined;
    }

    const cloned = structuredClone(base) as NlePictureSpace;
    const { camera: _ignored, ...rest } = cloned;
    return {
      ...rest,
      ...(camera === undefined ? {} : { camera }),
      tracks: childTracks,
    };
  }

  const nowTrack = nowLayer !== undefined && !isNlePictureStack(nowLayer) && !isNlePictureSpace(nowLayer) ? nowLayer : undefined;
  const thenTrack = thenLayer !== undefined && !isNlePictureStack(thenLayer) && !isNlePictureSpace(thenLayer) ? thenLayer : undefined;
  return {
    ...structuredClone(base),
    items: mergeTrackItems(
      nowTrack?.items ?? [],
      thenTrack?.items ?? [],
      layerTouched,
      addresses,
      currentItemsById,
      targetItemsById,
    ),
  };
}

function mergePictureLayerList(
  nowLayers: readonly NlePictureLayer[],
  thenLayers: readonly NlePictureLayer[],
  parentTouched: boolean,
  compId: string,
  addresses: ReadonlySet<NleAddress>,
  nowLayerById: ReadonlyMap<string, NlePictureLayer>,
  thenLayerById: ReadonlyMap<string, NlePictureLayer>,
  currentItemsById: ReadonlyMap<string, NleTimelineItemBase>,
  targetItemsById: ReadonlyMap<string, NleTimelineItemBase>,
): readonly NlePictureLayer[] {
  if (parentTouched) {
    const result: NlePictureLayer[] = [];
    const seen = new Set<string>();
    for (const thenLayer of thenLayers) {
      seen.add(thenLayer.id);
      result.push(mergePictureLayer(
        nowLayerById.get(thenLayer.id),
        thenLayer,
        compId,
        addresses,
        nowLayerById,
        thenLayerById,
        currentItemsById,
        targetItemsById,
      ));
    }
    for (const nowLayer of nowLayers) {
      if (seen.has(nowLayer.id)) continue;
      if (!addresses.has(`layer/${compId}/${nowLayer.id}`)) {
        result.push(mergePictureLayer(
          nowLayer,
          thenLayerById.get(nowLayer.id),
          compId,
          addresses,
          nowLayerById,
          thenLayerById,
          currentItemsById,
          targetItemsById,
        ));
      }
    }
    return result;
  }

  return nowLayers.map(nowLayer => mergePictureLayer(
    nowLayer,
    thenLayerById.get(nowLayer.id),
    compId,
    addresses,
    nowLayerById,
    thenLayerById,
    currentItemsById,
    targetItemsById,
  ));
}

function mergeItemBearingTrackList<T extends { readonly id: string; readonly items: readonly I[] }, I extends NleTimelineItemBase>(
  nowList: readonly T[],
  thenList: readonly T[],
  compTouched: boolean,
  compId: string,
  addresses: ReadonlySet<NleAddress>,
  currentItemsById: ReadonlyMap<string, NleTimelineItemBase>,
  targetItemsById: ReadonlyMap<string, NleTimelineItemBase>,
): readonly T[] {
  const nowById = new Map(nowList.map(entry => [entry.id, entry]));
  const thenById = new Map(thenList.map(entry => [entry.id, entry]));

  const mergeOne = (nowTrack: T | undefined, thenTrack: T | undefined): T => {
    const ref = thenTrack ?? nowTrack!;
    const trackTouched = addresses.has(`layer/${compId}/${ref.id}`);
    const base = trackTouched ? (thenTrack ?? nowTrack!) : (nowTrack ?? thenTrack!);
    return {
      ...structuredClone(base),
      items: mergeTrackItems(
        nowTrack?.items ?? [],
        thenTrack?.items ?? [],
        trackTouched,
        addresses,
        currentItemsById,
        targetItemsById,
      ),
    };
  };

  if (compTouched) {
    const result: T[] = [];
    const seen = new Set<string>();
    for (const thenTrack of thenList) {
      seen.add(thenTrack.id);
      result.push(mergeOne(nowById.get(thenTrack.id), thenTrack));
    }
    for (const nowTrack of nowList) {
      if (seen.has(nowTrack.id)) continue;
      if (!addresses.has(`layer/${compId}/${nowTrack.id}`)) {
        result.push(mergeOne(nowTrack, thenById.get(nowTrack.id)));
      }
    }
    return result;
  }

  return nowList.map(nowTrack => mergeOne(nowTrack, thenById.get(nowTrack.id)));
}

function mergeComposition(
  nowComp: NleComposition,
  thenComp: NleComposition,
  addresses: ReadonlySet<NleAddress>,
  currentItemsById: ReadonlyMap<string, NleTimelineItemBase>,
  targetItemsById: ReadonlyMap<string, NleTimelineItemBase>,
): NleComposition {
  const compId = nowComp.id;
  const compTouched = addresses.has(`comp/${compId}`);
  const nowLayerById = indexPictureLayers(nowComp.picture.tracks);
  const thenLayerById = indexPictureLayers(thenComp.picture.tracks);

  const pictureTracks = mergePictureLayerList(
    nowComp.picture.tracks,
    thenComp.picture.tracks,
    compTouched,
    compId,
    addresses,
    nowLayerById,
    thenLayerById,
    currentItemsById,
    targetItemsById,
  );
  const signals = mergeItemBearingTrackList(
    nowComp.picture.signals ?? [],
    thenComp.picture.signals ?? [],
    compTouched,
    compId,
    addresses,
    currentItemsById,
    targetItemsById,
  );
  const rigs = mergeItemBearingTrackList(
    nowComp.picture.rigs ?? [],
    thenComp.picture.rigs ?? [],
    compTouched,
    compId,
    addresses,
    currentItemsById,
    targetItemsById,
  );
  const audioTracks = mergeItemBearingTrackList(
    nowComp.audio.tracks,
    thenComp.audio.tracks,
    compTouched,
    compId,
    addresses,
    currentItemsById,
    targetItemsById,
  );

  const values = mergeKeyedList(
    nowComp.values ?? [],
    thenComp.values ?? [],
    id => `val/${compId}/${id}`,
    addresses,
    compTouched,
  );
  const buses = mergeKeyedList(
    nowComp.audio.buses,
    thenComp.audio.buses,
    id => `bus/${compId}/${id}`,
    addresses,
    compTouched,
  );
  const groups = mergeKeyedList(
    nowComp.groups,
    thenComp.groups,
    id => `group/${compId}/${id}`,
    addresses,
    compTouched,
  );
  const transitions = mergeKeyedList(
    nowComp.picture.transitions,
    thenComp.picture.transitions,
    id => `transition/${compId}/${id}`,
    addresses,
    compTouched,
  );
  const crossfades = mergeKeyedList(
    nowComp.audio.crossfades,
    thenComp.audio.crossfades,
    id => `crossfade/${compId}/${id}`,
    addresses,
    compTouched,
  );

  const metaSource = compTouched ? thenComp : nowComp;
  return {
    id: compId,
    name: metaSource.name,
    ...(values.length === 0 ? {} : { values }),
    picture: {
      canvas: structuredClone(metaSource.picture.canvas),
      ...(metaSource.picture.colorSpace === undefined ? {} : { colorSpace: metaSource.picture.colorSpace }),
      ...(metaSource.picture.displayTransform === undefined ? {} : { displayTransform: metaSource.picture.displayTransform }),
      tracks: pictureTracks,
      ...(signals.length === 0 ? {} : { signals }),
      ...(rigs.length === 0 ? {} : { rigs }),
      transitions,
    },
    audio: {
      tracks: audioTracks,
      buses,
      crossfades,
    },
    groups,
  };
}

/**
 * Pure partial-restore splice: returns a candidate `NleProject` identical to `current`
 * except that every semantic address in `addresses` is restored to its state in `target`.
 * Caller MUST validate the returned project with `assertNleProject` + `validateBindings`.
 */
export function restoreNleAddresses(
  current: NleProject,
  target: NleProject,
  addresses: ReadonlySet<NleAddress>,
): NleProject {
  if (addresses.size === 0) return current;

  const projectTouched = addresses.has("project");
  const touchedComps = new Set<string>();
  const currentItemsById = new Map<string, NleTimelineItemBase>();
  const targetItemsById = new Map<string, NleTimelineItemBase>();
  const itemCompById = new Map<string, string>();

  for (const comp of current.compositions) {
    for (const item of flattenNleAllItems(comp)) {
      currentItemsById.set(item.id, item);
      itemCompById.set(item.id, comp.id);
    }
  }
  for (const comp of target.compositions) {
    for (const item of flattenNleAllItems(comp)) {
      targetItemsById.set(item.id, item);
      if (!itemCompById.has(item.id)) itemCompById.set(item.id, comp.id);
    }
  }

  for (const address of addresses) {
    const parsed = parseNleAddress(address);
    if ("compId" in parsed) touchedComps.add(parsed.compId);
    else if (parsed.kind === "item") {
      const compId = itemCompById.get(parsed.id);
      if (compId !== undefined) touchedComps.add(compId);
    }
  }

  const parameterRecords = mergeKeyedList(
    current.parameterRecords ?? [],
    target.parameterRecords ?? [],
    id => `record/${id}`,
    addresses,
    false,
  );

  const nowCompsById = new Map(current.compositions.map(comp => [comp.id, comp]));
  const thenCompsById = new Map(target.compositions.map(comp => [comp.id, comp]));
  const compositions: NleComposition[] = [];
  const seenComps = new Set<string>();

  const pushMergedComp = (compId: string) => {
    seenComps.add(compId);
    const nowComp = nowCompsById.get(compId);
    const thenComp = thenCompsById.get(compId);
    const compAddr: NleAddress = `comp/${compId}`;
    if (nowComp === undefined && thenComp !== undefined) {
      if (addresses.has(compAddr)) compositions.push(structuredClone(thenComp));
      return;
    }
    if (nowComp !== undefined && thenComp === undefined) {
      if (!addresses.has(compAddr)) compositions.push(nowComp);
      return;
    }
    if (nowComp === undefined || thenComp === undefined) return;
    if (!touchedComps.has(compId)) {
      compositions.push(nowComp);
      return;
    }
    compositions.push(mergeComposition(nowComp, thenComp, addresses, currentItemsById, targetItemsById));
  };

  if (projectTouched) {
    for (const thenComp of target.compositions) pushMergedComp(thenComp.id);
    for (const nowComp of current.compositions) {
      if (!seenComps.has(nowComp.id)) pushMergedComp(nowComp.id);
    }
  } else {
    for (const nowComp of current.compositions) pushMergedComp(nowComp.id);
    for (const thenComp of target.compositions) {
      if (!seenComps.has(thenComp.id)) pushMergedComp(thenComp.id);
    }
  }

  const head = projectTouched ? target : current;
  return {
    format: current.format,
    id: current.id,
    name: head.name,
    rootComposition: head.rootComposition,
    editRate: structuredClone(head.editRate),
    ...(parameterRecords.length === 0 ? {} : { parameterRecords }),
    compositions,
  };
}
