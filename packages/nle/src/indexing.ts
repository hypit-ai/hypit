import type { PackageSymbol } from "./implementation.js";
import type {
  NleAudioBus,
  NleAudioBusProcess,
  NleAudioItem,
  NleAudioTrack,
  NleAudioTrackProcess,
  NleComponentItem,
  NleComposition,
  NlePictureItem,
  NlePictureTrack,
  NlePictureTransition,
  NleProject,
} from "./types.js";

export type NleIndexedPictureItem = {
  readonly medium: "picture";
  readonly composition: NleComposition;
  readonly track: NlePictureTrack;
  readonly item: NlePictureItem;
};

export type NleIndexedAudioItem = {
  readonly medium: "audio";
  readonly composition: NleComposition;
  readonly track: NleAudioTrack;
  readonly item: NleAudioItem;
};

export type NleIndexedItem = NleIndexedPictureItem | NleIndexedAudioItem;

export type NleAssetUser =
  | ({ readonly kind: "item" } & NleIndexedItem)
  | { readonly kind: "audio-track"; readonly composition: NleComposition; readonly track: NleAudioTrack; readonly process: NleAudioTrackProcess }
  | { readonly kind: "audio-bus"; readonly composition: NleComposition; readonly bus: NleAudioBus; readonly process: NleAudioBusProcess }
  | { readonly kind: "transition"; readonly composition: NleComposition; readonly transition: NlePictureTransition };

/** Disposable reverse projection of one exact Composition snapshot. It is never serialized. */
export type NleCompositionIndex = {
  readonly item: (id: string) => NleIndexedItem | undefined;
  readonly assetPaths: () => readonly string[];
  readonly assetUsers: (path: string) => readonly NleAssetUser[];
  readonly componentUsers: (component: NleComponentItem["component"]) => readonly NleIndexedPictureItem[];
  readonly transitionParticipants: (item: string) => readonly string[];
  readonly crossfadeParticipants: (item: string) => readonly string[];
};

export type NleProjectIndex = NleCompositionIndex & {
  readonly composition: (id: string) => NleComposition | undefined;
  readonly compositionUsers: (id: string) => readonly NleIndexedItem[];
};

function symbolKey(value: PackageSymbol): string {
  return `${value.package}\0${value.symbol}`;
}

function append<T>(map: Map<string, T[]>, key: string, value: T): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}

function indexCompositionInto(
  composition: NleComposition,
  items: Map<string, NleIndexedItem>,
  assets: Map<string, NleAssetUser[]>,
  components: Map<string, NleIndexedPictureItem[]>,
  transitions: Map<string, string[]>,
  crossfades: Map<string, string[]>,
  compositionUsers?: Map<string, NleIndexedItem[]>,
): void {
  for (const track of composition.picture.tracks) {
    for (const item of track.items) {
      const indexed: NleIndexedPictureItem = { medium: "picture", composition, track, item };
      const assetUser: NleAssetUser = { kind: "item", ...indexed };
      items.set(item.id, indexed);
      if (item.kind === "adjust") {
        for (const asset of Object.values(item.assets ?? {})) append(assets, asset.path, assetUser);
        if (item.mask?.kind === "media") append(assets, item.mask.asset.path, assetUser);
        continue;
      }
      if (item.source === "media" || item.source === "media-frame") {
        append(assets, item.asset.path, assetUser);
      } else if (item.source === "component") {
        append(components, symbolKey(item.component), indexed);
        for (const asset of Object.values(item.assets ?? {})) append(assets, asset.path, assetUser);
      } else if (compositionUsers !== undefined) {
        append(compositionUsers, item.composition, indexed);
      }
      for (const process of item.picture.processes ?? []) {
        for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
        if (process.mask?.kind === "media") append(assets, process.mask.asset.path, assetUser);
      }
    }
  }
  for (const relation of composition.picture.transitions) {
    append(transitions, relation.outgoing, relation.id);
    append(transitions, relation.incoming, relation.id);
    const assetUser: NleAssetUser = { kind: "transition", composition, transition: relation };
    for (const asset of Object.values(relation.assets ?? {})) append(assets, asset.path, assetUser);
  }
  for (const track of composition.audio.tracks) {
    for (const process of track.processes ?? []) {
      const assetUser: NleAssetUser = { kind: "audio-track", composition, track, process };
      for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
    }
    for (const item of track.items) {
      const indexed: NleIndexedAudioItem = { medium: "audio", composition, track, item };
      const assetUser: NleAssetUser = { kind: "item", ...indexed };
      items.set(item.id, indexed);
      if (item.source === "media") append(assets, item.asset.path, assetUser);
      else if (compositionUsers !== undefined) append(compositionUsers, item.composition, indexed);
      for (const process of item.processes ?? []) {
        for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
      }
    }
  }
  for (const bus of composition.audio.buses) {
    for (const process of bus.processes ?? []) {
      const assetUser: NleAssetUser = { kind: "audio-bus", composition, bus, process };
      for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
    }
  }
  for (const crossfade of composition.audio.crossfades) {
    append(crossfades, crossfade.outgoing, crossfade.id);
    append(crossfades, crossfade.incoming, crossfade.id);
  }
}

/** Build reverse lookup from canonical forward references without creating another owner fact. */
export function indexNleComposition(composition: NleComposition): NleCompositionIndex {
  const items = new Map<string, NleIndexedItem>();
  const assets = new Map<string, NleAssetUser[]>();
  const components = new Map<string, NleIndexedPictureItem[]>();
  const transitions = new Map<string, string[]>();
  const crossfades = new Map<string, string[]>();
  indexCompositionInto(composition, items, assets, components, transitions, crossfades);

  const values = <T>(map: ReadonlyMap<string, readonly T[]>, key: string): readonly T[] => map.get(key) ?? [];
  return {
    item: (id) => items.get(id),
    assetPaths: () => [...assets.keys()],
    assetUsers: (path) => values(assets, path),
    componentUsers: (component) => values(components, symbolKey(component)),
    transitionParticipants: (item) => values(transitions, item),
    crossfadeParticipants: (item) => values(crossfades, item),
  };
}

/** Build one disposable reverse index across every Composition in one exact Project snapshot. */
export function indexNleProject(project: NleProject): NleProjectIndex {
  const compositions = new Map(project.compositions.map((composition) => [composition.id, composition] as const));
  const items = new Map<string, NleIndexedItem>();
  const assets = new Map<string, NleAssetUser[]>();
  const components = new Map<string, NleIndexedPictureItem[]>();
  const compositionUsers = new Map<string, NleIndexedItem[]>();
  const transitions = new Map<string, string[]>();
  const crossfades = new Map<string, string[]>();
  for (const composition of project.compositions) {
    indexCompositionInto(composition, items, assets, components, transitions, crossfades, compositionUsers);
  }
  const values = <T>(map: ReadonlyMap<string, readonly T[]>, key: string): readonly T[] => map.get(key) ?? [];
  return {
    composition: (id) => compositions.get(id),
    item: (id) => items.get(id),
    assetPaths: () => [...assets.keys()],
    assetUsers: (path) => values(assets, path),
    componentUsers: (component) => values(components, symbolKey(component)),
    compositionUsers: (id) => values(compositionUsers, id),
    transitionParticipants: (item) => values(transitions, item),
    crossfadeParticipants: (item) => values(crossfades, item),
  };
}
