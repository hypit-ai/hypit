import type { PackageSymbol } from "./implementation.js";
import {
  forEachNlePictureInput,
  forEachNlePictureRigRef,
  forEachNlePointProjectionRef,
  forEachNleValRef,
  type NlePointProjectionRefOwner,
  type NleValRefOwner,
} from "./references.js";
import {
  isNlePictureSpace,
  isNlePictureStack,
  type NleAudioBus,
  type NleAudioBusProcess,
  type NleAudioItem,
  type NleAudioTrack,
  type NleAudioTrackProcess,
  type NleComponentItem,
  type NleComposition,
  type NleIsolatedPictureStack,
  type NleParameterRecord,
  type NlePictureCameraItem,
  type NlePictureCameraTrack,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePicturePresentItem,
  type NlePictureProcess,
  type NlePictureRigItem,
  type NlePictureRigTrack,
  type NlePictureSignalTrack,
  type NlePictureSpace,
  type NlePictureStack,
  type NlePictureTrack,
  type NlePictureTransition,
  type NleProject,
} from "./types.js";

export type NleIndexedPictureItem = {
  readonly medium: "picture";
  readonly composition: NleComposition;
  readonly track: NlePictureTrack;
  readonly item: NlePictureItem;
};

export type NleIndexedSignalItem = {
  readonly medium: "signal";
  readonly composition: NleComposition;
  readonly track: NlePictureSignalTrack;
  readonly item: NlePicturePresentItem;
};

export type NleIndexedAudioItem = {
  readonly medium: "audio";
  readonly composition: NleComposition;
  readonly track: NleAudioTrack;
  readonly item: NleAudioItem;
};

export type NleIndexedRigItem = {
  readonly medium: "rig";
  readonly composition: NleComposition;
  readonly rig: NlePictureRigTrack;
  readonly item: NlePictureRigItem;
};

export type NleIndexedCameraItem = {
  readonly medium: "camera";
  readonly composition: NleComposition;
  readonly space: NlePictureSpace;
  readonly camera: NlePictureCameraTrack;
  readonly item: NlePictureCameraItem;
};

export type NleIndexedItem = NleIndexedPictureItem | NleIndexedSignalItem | NleIndexedAudioItem;

export type NleAssetUser =
  | ({ readonly kind: "item" } & NleIndexedItem)
  | { readonly kind: "picture-stack"; readonly composition: NleComposition; readonly stack: NleIsolatedPictureStack; readonly process?: NlePictureProcess }
  | { readonly kind: "picture-space"; readonly composition: NleComposition; readonly space: NlePictureSpace }
  | { readonly kind: "audio-track"; readonly composition: NleComposition; readonly track: NleAudioTrack; readonly process: NleAudioTrackProcess }
  | { readonly kind: "audio-bus"; readonly composition: NleComposition; readonly bus: NleAudioBus; readonly process: NleAudioBusProcess }
  | { readonly kind: "transition"; readonly composition: NleComposition; readonly transition: NlePictureTransition }
  | { readonly kind: "parameter-record"; readonly record: NleParameterRecord };

export type NleCompositionUser =
  | ({ readonly kind: "item" } & NleIndexedItem)
  | { readonly kind: "picture-stack"; readonly composition: NleComposition; readonly stack: NleIsolatedPictureStack; readonly process?: NlePictureProcess }
  | { readonly kind: "picture-space"; readonly composition: NleComposition; readonly space: NlePictureSpace }
  | { readonly kind: "transition"; readonly composition: NleComposition; readonly transition: NlePictureTransition };

export type NleSignalUser =
  | ({ readonly kind: "item" } & (NleIndexedPictureItem | NleIndexedSignalItem))
  | { readonly kind: "picture-stack"; readonly composition: NleComposition; readonly stack: NleIsolatedPictureStack; readonly process?: NlePictureProcess }
  | { readonly kind: "picture-space"; readonly composition: NleComposition; readonly space: NlePictureSpace }
  | { readonly kind: "transition"; readonly composition: NleComposition; readonly transition: NlePictureTransition };

export type NleRigUser =
  | ({ readonly kind: "item" } & (NleIndexedPictureItem | NleIndexedSignalItem))
  | { readonly kind: "picture-stack"; readonly composition: NleComposition; readonly stack: NlePictureStack }
  | ({ readonly kind: "camera-item" } & NleIndexedCameraItem)
  | ({ readonly kind: "rig-item" } & NleIndexedRigItem)
  | { readonly kind: "projection"; readonly owner: NlePointProjectionRefOwner };

/** Disposable reverse projection of one exact Composition snapshot. It is never serialized. */
export type NleCompositionIndex = {
  readonly item: (id: string) => NleIndexedItem | undefined;
  readonly rigItem: (id: string) => NleIndexedRigItem | undefined;
  readonly cameraItem: (id: string) => NleIndexedCameraItem | undefined;
  readonly assetPaths: () => readonly string[];
  readonly assetUsers: (path: string) => readonly NleAssetUser[];
  readonly componentUsers: (component: NleComponentItem["component"]) => readonly (NleIndexedPictureItem | NleIndexedSignalItem)[];
  readonly signalUsers: (signal: string) => readonly NleSignalUser[];
  readonly rigUsers: (rig: string) => readonly NleRigUser[];
  readonly valUsers: (id: string) => readonly NleValRefOwner[];
  readonly projectionSpaceUsers: (space: string) => readonly NlePointProjectionRefOwner[];
  readonly projectionTargetUsers: (item: string) => readonly NlePointProjectionRefOwner[];
  readonly transitionParticipants: (item: string) => readonly string[];
  readonly crossfadeParticipants: (item: string) => readonly string[];
};

export type NleProjectIndex = NleCompositionIndex & {
  readonly composition: (id: string) => NleComposition | undefined;
  readonly compositionUsers: (id: string) => readonly NleCompositionUser[];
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
  rigItems: Map<string, NleIndexedRigItem>,
  cameraItems: Map<string, NleIndexedCameraItem>,
  assets: Map<string, NleAssetUser[]>,
  components: Map<string, (NleIndexedPictureItem | NleIndexedSignalItem)[]>,
  signalUsers: Map<string, NleSignalUser[]>,
  rigUsers: Map<string, NleRigUser[]>,
  valUsers: Map<string, NleValRefOwner[]>,
  projectionSpaceUsers: Map<string, NlePointProjectionRefOwner[]>,
  projectionTargetUsers: Map<string, NlePointProjectionRefOwner[]>,
  transitions: Map<string, string[]>,
  crossfades: Map<string, string[]>,
  compositionUsers?: Map<string, NleCompositionUser[]>,
): void {
  const walkLayers = (layers: readonly NlePictureLayer[]): void => {
    for (const layer of layers) {
      if (isNlePictureStack(layer)) {
        if (layer.isolate) {
          for (const process of layer.processes ?? []) {
            const stackUser: NleAssetUser = { kind: "picture-stack", composition, stack: layer, process };
            for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, stackUser);
          }
        }
        walkLayers(layer.tracks);
        continue;
      }
      if (isNlePictureSpace(layer)) {
        if (layer.camera !== undefined) {
          for (const item of layer.camera.items) {
            cameraItems.set(item.id, { medium: "camera", composition, space: layer, camera: layer.camera, item });
          }
        }
        walkLayers(layer.tracks);
        continue;
      }
      for (const item of layer.items) {
        const indexed: NleIndexedPictureItem = { medium: "picture", composition, track: layer, item };
        const assetUser: NleAssetUser = { kind: "item", ...indexed };
        items.set(item.id, indexed);
        if (item.kind === "adjust") {
          for (const process of item.processes) {
            for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
          }
          continue;
        }
        if (item.source === "media") {
          append(assets, item.asset.path, assetUser);
        } else if (item.source === "component") {
          append(components, symbolKey(item.component), indexed);
          for (const asset of Object.values(item.assets ?? {})) append(assets, asset.path, assetUser);
        } else if (compositionUsers !== undefined) {
          append(compositionUsers, item.composition, assetUser);
        }
        for (const process of item.picture.processes ?? []) {
          for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
        }
      }
    }
  };
  walkLayers(composition.picture.tracks);
  for (const signal of composition.picture.signals ?? []) {
    for (const item of signal.items) {
      const indexed: NleIndexedSignalItem = { medium: "signal", composition, track: signal, item };
      const assetUser: NleAssetUser = { kind: "item", ...indexed };
      items.set(item.id, indexed);
      if (item.source === "media") {
        append(assets, item.asset.path, assetUser);
      } else if (item.source === "component") {
        append(components, symbolKey(item.component), indexed);
        for (const asset of Object.values(item.assets ?? {})) append(assets, asset.path, assetUser);
      } else if (compositionUsers !== undefined) {
        append(compositionUsers, item.composition, assetUser);
      }
      for (const process of item.picture.processes ?? []) {
        for (const asset of Object.values(process.assets ?? {})) append(assets, asset.path, assetUser);
      }
    }
  }
  for (const rig of composition.picture.rigs ?? []) {
    for (const item of rig.items) {
      rigItems.set(item.id, { medium: "rig", composition, rig, item });
    }
  }
  forEachNlePictureRigRef(composition, (owner) => {
    const user: NleRigUser = owner.kind === "rig"
      ? { kind: "rig-item", medium: "rig", composition, rig: owner.rigTrack, item: owner.item }
      : owner.kind === "stack"
        ? { kind: "picture-stack", composition, stack: owner.stack }
        : owner.kind === "camera"
          ? { kind: "camera-item", medium: "camera", composition, space: owner.space, camera: owner.cameraTrack, item: owner.item }
          : owner.container.kind === "track"
            ? { kind: "item", medium: "picture", composition, track: owner.container.track, item: owner.item }
            : { kind: "item", medium: "signal", composition, track: owner.container.signal, item: owner.item };
    append(rigUsers, owner.rig, user);
  });
  for (const relation of composition.picture.transitions) {
    append(transitions, relation.outgoing, relation.id);
    append(transitions, relation.incoming, relation.id);
    const assetUser: NleAssetUser = { kind: "transition", composition, transition: relation };
    for (const asset of Object.values(relation.assets ?? {})) append(assets, asset.path, assetUser);
  }
  forEachNlePictureInput(composition, (entry) => {
    const user: NleSignalUser = entry.kind === "transition"
      ? { kind: "transition", composition, transition: entry.transition }
      : entry.kind === "stack"
        ? { kind: "picture-stack", composition, stack: entry.stack, ...(entry.process === undefined ? {} : { process: entry.process }) }
        : entry.kind === "space"
          ? { kind: "picture-space", composition, space: entry.space }
          : entry.container.kind === "track"
            ? { kind: "item", medium: "picture", composition, track: entry.container.track, item: entry.item }
            : { kind: "item", medium: "signal", composition, track: entry.container.signal, item: entry.item as NlePicturePresentItem };
    if (entry.input.source === "signal") {
      append(signalUsers, entry.input.signal, user);
    } else if (entry.input.source === "media") {
      append(assets, entry.input.asset.path, user);
    } else if (compositionUsers !== undefined) {
      append(compositionUsers, entry.input.composition, user);
    }
  });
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
      else if (compositionUsers !== undefined) append(compositionUsers, item.composition, assetUser);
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
  forEachNleValRef(composition, (entry) => {
    append(valUsers, entry.ref, entry);
  });
  forEachNlePointProjectionRef(composition, (entry) => {
    append(projectionSpaceUsers, entry.projectSpace, entry);
    if (entry.projectTarget !== undefined) append(projectionTargetUsers, entry.projectTarget, entry);
    if (entry.projectRig !== undefined) append(rigUsers, entry.projectRig, { kind: "projection", owner: entry });
  });
}

/** Build reverse lookup from canonical forward references without creating another owner fact. */
export function indexNleComposition(composition: NleComposition): NleCompositionIndex {
  const items = new Map<string, NleIndexedItem>();
  const rigItems = new Map<string, NleIndexedRigItem>();
  const cameraItems = new Map<string, NleIndexedCameraItem>();
  const assets = new Map<string, NleAssetUser[]>();
  const components = new Map<string, (NleIndexedPictureItem | NleIndexedSignalItem)[]>();
  const signalUsers = new Map<string, NleSignalUser[]>();
  const rigUsers = new Map<string, NleRigUser[]>();
  const valUsers = new Map<string, NleValRefOwner[]>();
  const projectionSpaceUsers = new Map<string, NlePointProjectionRefOwner[]>();
  const projectionTargetUsers = new Map<string, NlePointProjectionRefOwner[]>();
  const transitions = new Map<string, string[]>();
  const crossfades = new Map<string, string[]>();
  indexCompositionInto(
    composition, items, rigItems, cameraItems, assets, components, signalUsers, rigUsers,
    valUsers, projectionSpaceUsers, projectionTargetUsers, transitions, crossfades,
  );

  const values = <T>(map: ReadonlyMap<string, readonly T[]>, key: string): readonly T[] => map.get(key) ?? [];
  return {
    item: (id) => items.get(id),
    rigItem: (id) => rigItems.get(id),
    cameraItem: (id) => cameraItems.get(id),
    assetPaths: () => [...assets.keys()],
    assetUsers: (path) => values(assets, path),
    componentUsers: (component) => values(components, symbolKey(component)),
    signalUsers: (signal) => values(signalUsers, signal),
    rigUsers: (rig) => values(rigUsers, rig),
    valUsers: (id) => values(valUsers, id),
    projectionSpaceUsers: (space) => values(projectionSpaceUsers, space),
    projectionTargetUsers: (item) => values(projectionTargetUsers, item),
    transitionParticipants: (item) => values(transitions, item),
    crossfadeParticipants: (item) => values(crossfades, item),
  };
}

/** Build one disposable reverse index across every Composition in one exact Project snapshot. */
export function indexNleProject(project: NleProject): NleProjectIndex {
  const compositions = new Map(project.compositions.map((composition) => [composition.id, composition] as const));
  const items = new Map<string, NleIndexedItem>();
  const rigItems = new Map<string, NleIndexedRigItem>();
  const cameraItems = new Map<string, NleIndexedCameraItem>();
  const assets = new Map<string, NleAssetUser[]>();
  const components = new Map<string, (NleIndexedPictureItem | NleIndexedSignalItem)[]>();
  const signalUsers = new Map<string, NleSignalUser[]>();
  const rigUsers = new Map<string, NleRigUser[]>();
  const valUsers = new Map<string, NleValRefOwner[]>();
  const projectionSpaceUsers = new Map<string, NlePointProjectionRefOwner[]>();
  const projectionTargetUsers = new Map<string, NlePointProjectionRefOwner[]>();
  const compositionUsers = new Map<string, NleCompositionUser[]>();
  const transitions = new Map<string, string[]>();
  const crossfades = new Map<string, string[]>();
  for (const record of project.parameterRecords ?? []) {
    const user: NleAssetUser = { kind: "parameter-record", record };
    for (const asset of Object.values(record.assets ?? {})) append(assets, asset.path, user);
  }
  for (const composition of project.compositions) {
    indexCompositionInto(
      composition, items, rigItems, cameraItems, assets, components, signalUsers, rigUsers,
      valUsers, projectionSpaceUsers, projectionTargetUsers, transitions, crossfades, compositionUsers,
    );
  }
  const values = <T>(map: ReadonlyMap<string, readonly T[]>, key: string): readonly T[] => map.get(key) ?? [];
  return {
    composition: (id) => compositions.get(id),
    item: (id) => items.get(id),
    rigItem: (id) => rigItems.get(id),
    cameraItem: (id) => cameraItems.get(id),
    assetPaths: () => [...assets.keys()],
    assetUsers: (path) => values(assets, path),
    componentUsers: (component) => values(components, symbolKey(component)),
    signalUsers: (signal) => values(signalUsers, signal),
    rigUsers: (rig) => values(rigUsers, rig),
    valUsers: (id) => values(valUsers, id),
    projectionSpaceUsers: (space) => values(projectionSpaceUsers, space),
    projectionTargetUsers: (item) => values(projectionTargetUsers, item),
    compositionUsers: (id) => values(compositionUsers, id),
    transitionParticipants: (item) => values(transitions, item),
    crossfadeParticipants: (item) => values(crossfades, item),
  };
}
