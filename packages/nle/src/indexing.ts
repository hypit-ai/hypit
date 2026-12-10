import type { PackageSymbol } from "./implementation.js";
import type {
  NleAudioBus,
  NleAudioTrack,
  NleComponentItem,
  NleComposition,
  NleItem,
  NleProcess,
  NleProject,
  NleTrack,
  NleTransition,
} from "./types.js";

export type NleIndexedItem = {
  readonly composition: NleComposition;
  readonly track: NleTrack;
  readonly item: NleItem;
};

export type NleAssetUser =
  | ({ readonly kind: "item" } & NleIndexedItem)
  | { readonly kind: "track"; readonly composition: NleComposition; readonly track: NleAudioTrack; readonly process: NleProcess }
  | { readonly kind: "audio-bus"; readonly composition: NleComposition; readonly bus: NleAudioBus; readonly process: NleProcess }
  | { readonly kind: "transition"; readonly composition: NleComposition; readonly transition: NleTransition };

/** Disposable reverse projection of one exact Composition snapshot. It is never serialized. */
export type NleCompositionIndex = {
  readonly item: (id: string) => NleIndexedItem | undefined;
  readonly assetPaths: () => readonly string[];
  readonly assetUsers: (path: string) => readonly NleAssetUser[];
  readonly componentUsers: (component: NleComponentItem["component"]) => readonly NleIndexedItem[];
  readonly transitionParticipants: (item: string) => readonly string[];
  readonly matteParticipants: (item: string) => readonly string[];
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

/** Build reverse lookup from canonical forward references without creating another owner fact. */
export function indexNleComposition(composition: NleComposition): NleCompositionIndex {
  const items = new Map<string, NleIndexedItem>();
  const assets = new Map<string, NleAssetUser[]>();
  const components = new Map<string, NleIndexedItem[]>();
  const transitions = new Map<string, string[]>();
  const mattes = new Map<string, string[]>();

  for (const track of composition.tracks) {
    if (track.kind === "audio") {
      for (const process of track.processes ?? []) {
        const assetUser: NleAssetUser = { kind: "track", composition, track, process };
        for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
      }
    }
    for (const item of track.items) {
      const indexed = { composition, track, item } as const;
      const assetUser: NleAssetUser = { kind: "item", ...indexed };
      items.set(item.id, indexed);
      if (item.kind === "adjust") {
        for (const asset of Object.values(item.assets ?? {})) append(assets, asset.path, assetUser);
        continue;
      }
      if (item.kind !== "present") continue;
      if ("asset" in item) append(assets, item.asset.path, assetUser);
      else if (item.source === "component") {
        append(components, symbolKey(item.component), indexed);
        for (const asset of Object.values(item.assets ?? {})) append(assets, asset.path, assetUser);
      }
      for (const process of [...(item.picture?.processes ?? []), ...(item.audio?.processes ?? [])]) {
        for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
      }
    }
  }
  for (const bus of composition.audioBuses ?? []) {
    for (const process of bus.processes ?? []) {
      const assetUser: NleAssetUser = { kind: "audio-bus", composition, bus, process };
      for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
    }
  }
  for (const relation of composition.transitions) {
    append(transitions, relation.outgoing, relation.id);
    append(transitions, relation.incoming, relation.id);
    const assetUser: NleAssetUser = { kind: "transition", composition, transition: relation };
    for (const asset of Object.values(relation.assets ?? {})) append(assets, asset.path, assetUser);
  }
  for (const relation of composition.mattes) {
    append(mattes, relation.content, relation.id);
    append(mattes, relation.matte, relation.id);
  }

  const values = <T>(map: ReadonlyMap<string, readonly T[]>, key: string): readonly T[] => map.get(key) ?? [];
  return {
    item: (id) => items.get(id),
    assetPaths: () => [...assets.keys()],
    assetUsers: (path) => values(assets, path),
    componentUsers: (component) => values(components, symbolKey(component)),
    transitionParticipants: (item) => values(transitions, item),
    matteParticipants: (item) => values(mattes, item),
  };
}

/** Build one disposable reverse index across every Composition in one exact Project snapshot. */
export function indexNleProject(project: NleProject): NleProjectIndex {
  const compositions = new Map(project.compositions.map((composition) => [composition.id, composition] as const));
  const items = new Map<string, NleIndexedItem>();
  const assets = new Map<string, NleAssetUser[]>();
  const components = new Map<string, NleIndexedItem[]>();
  const compositionUsers = new Map<string, NleIndexedItem[]>();
  const transitions = new Map<string, string[]>();
  const mattes = new Map<string, string[]>();
  for (const composition of project.compositions) {
    for (const track of composition.tracks) {
      if (track.kind === "audio") {
        for (const process of track.processes ?? []) {
          const assetUser: NleAssetUser = { kind: "track", composition, track, process };
          for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
        }
      }
      for (const item of track.items) {
        const indexed = { composition, track, item } as const;
        const assetUser: NleAssetUser = { kind: "item", ...indexed };
        items.set(item.id, indexed);
        if (item.kind === "adjust") {
          for (const asset of Object.values(item.assets ?? {})) append(assets, asset.path, assetUser);
          continue;
        }
        if (item.kind !== "present") continue;
        if ("asset" in item) append(assets, item.asset.path, assetUser);
        else if (item.source === "component") {
          append(components, symbolKey(item.component), indexed);
          for (const asset of Object.values(item.assets ?? {})) append(assets, asset.path, assetUser);
        } else append(compositionUsers, item.composition, indexed);
        for (const process of [...(item.picture?.processes ?? []), ...(item.audio?.processes ?? [])]) {
          for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
        }
      }
    }
    for (const bus of composition.audioBuses ?? []) {
      for (const process of bus.processes ?? []) {
        const assetUser: NleAssetUser = { kind: "audio-bus", composition, bus, process };
        for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
      }
    }
    for (const relation of composition.transitions) {
      append(transitions, relation.outgoing, relation.id);
      append(transitions, relation.incoming, relation.id);
      const assetUser: NleAssetUser = { kind: "transition", composition, transition: relation };
      for (const asset of Object.values(relation.assets ?? {})) append(assets, asset.path, assetUser);
    }
    for (const relation of composition.mattes) {
      append(mattes, relation.content, relation.id);
      append(mattes, relation.matte, relation.id);
    }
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
    matteParticipants: (item) => values(mattes, item),
  };
}
