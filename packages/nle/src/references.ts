import {
  isNlePointProjection3dTrack,
  isNleValueChannelRefTrack,
  type NleAnimatedTrack,
  type NlePointProjection3dTrack,
  type NleValueChannelRefTrack,
} from "./animated.js";
import {
  addExactTemporalValues,
  exactTemporalZero,
  subtractExactTemporalValues,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import { nleTransitionWindow } from "./transition-cut.js";
import {
  flattenNlePictureTracks,
  isNlePictureSpace,
  isNlePictureStack,
  type NleAudioBus,
  type NleAudioBusProcess,
  type NleAudioItem,
  type NleAudioItemProcess,
  type NleAudioTrack,
  type NleAudioTrackProcess,
  type NleComponentItem,
  type NleComposition,
  type NleEffectMask,
  type NleIsolatedPictureStack,
  type NlePictureCameraItem,
  type NlePictureCameraTrack,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePicturePresentItem,
  type NlePictureProcess,
  type NlePictureReconstruction,
  type NlePictureRigItem,
  type NlePictureRigTrack,
  type NlePictureSignalTrack,
  type NlePictureSpace,
  type NlePictureStack,
  type NlePictureTrack,
  type NlePictureTransition,
  type NleProject,
} from "./types.js";

export type NlePictureInputOwner =
  | {
      readonly kind: "component";
      readonly composition: NleComposition;
      readonly container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack };
      readonly item: NleComponentItem;
      readonly port: string;
      readonly input: NlePictureInput;
      readonly scopeStart: ExactTemporalValue;
      readonly scopeDuration: ExactTemporalValue;
    }
  | {
      readonly kind: "process";
      readonly composition: NleComposition;
      readonly container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack };
      readonly item: NlePictureItem;
      readonly process: NlePictureProcess;
      readonly slot: "picture-input" | "mask";
      readonly port?: string;
      readonly input: NlePictureInput;
      readonly scopeStart: ExactTemporalValue;
      readonly scopeDuration: ExactTemporalValue;
    }
  | {
      readonly kind: "adjust";
      readonly composition: NleComposition;
      readonly container: { readonly kind: "track"; readonly track: NlePictureTrack };
      readonly item: Extract<NlePictureItem, { readonly kind: "adjust" }>;
      readonly slot: "mask";
      readonly input: NlePictureInput;
      readonly scopeStart: ExactTemporalValue;
      readonly scopeDuration: ExactTemporalValue;
    }
  | {
      readonly kind: "stack";
      readonly composition: NleComposition;
      readonly container: undefined;
      readonly stack: NleIsolatedPictureStack;
      readonly process?: NlePictureProcess;
      readonly slot: "picture-input" | "mask";
      readonly port?: string;
      readonly input: NlePictureInput;
      readonly scopeStart: ExactTemporalValue;
      readonly scopeDuration: ExactTemporalValue | undefined;
    }
  | {
      readonly kind: "space";
      readonly composition: NleComposition;
      readonly container: undefined;
      readonly space: NlePictureSpace;
      readonly slot: "mask";
      readonly input: NlePictureInput;
      readonly scopeStart: ExactTemporalValue;
      readonly scopeDuration: undefined;
    }
  | {
      readonly kind: "transition";
      readonly composition: NleComposition;
      readonly container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack } | undefined;
      readonly transition: NlePictureTransition;
      readonly port: string;
      readonly input: NlePictureInput;
      readonly scopeStart: ExactTemporalValue | undefined;
      readonly scopeDuration: ExactTemporalValue;
    };

/**
 * Single authoritative traversal of every authored `NlePictureInput` in one Composition
 * (covering main Picture Tracks, offscreen Picture Signal Tracks, Processes, Adjusts, Masks, and Transitions).
 */
export function forEachNlePictureInput(
  composition: NleComposition,
  visit: (entry: NlePictureInputOwner) => void,
): void {
  const locatedByItem = new Map<
    string,
    {
      readonly container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack };
      readonly item: NlePictureItem;
    }
  >();

  const visitProcesses = (
    container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack },
    item: NlePictureItem,
    processes: readonly NlePictureProcess[] | undefined,
  ): void => {
    for (const process of processes ?? []) {
      const scopeStart = process.activeRange === undefined
        ? item.start
        : addExactTemporalValues(item.start, process.activeRange.start);
      const scopeDuration = process.activeRange === undefined
        ? item.duration
        : subtractExactTemporalValues(process.activeRange.end, process.activeRange.start);
      for (const [port, input] of Object.entries(process.pictureInputs ?? {})) {
        visit({
          kind: "process",
          composition,
          container,
          item,
          process,
          slot: "picture-input",
          port,
          input,
          scopeStart,
          scopeDuration,
        });
      }
      if (process.mask?.kind === "picture") {
        visit({
          kind: "process",
          composition,
          container,
          item,
          process,
          slot: "mask",
          input: process.mask.input,
          scopeStart,
          scopeDuration,
        });
      }
    }
  };

  const visitPresent = (
    container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack },
    item: NlePicturePresentItem,
  ): void => {
    locatedByItem.set(item.id, { container, item });
    if (item.source === "component") {
      for (const [port, input] of Object.entries(item.pictureInputs ?? {})) {
        visit({
          kind: "component",
          composition,
          container,
          item,
          port,
          input,
          scopeStart: item.start,
          scopeDuration: item.duration,
        });
      }
    }
    visitProcesses(container, item, item.picture.processes);
  };

  const walkLayers = (layers: readonly NlePictureLayer[]): void => {
    for (const layer of layers) {
      if (isNlePictureStack(layer)) {
        if (layer.isolate) {
          for (const process of layer.processes ?? []) {
            const scopeStart = process.activeRange?.start ?? exactTemporalZero();
            const scopeDuration = process.activeRange === undefined
              ? undefined
              : subtractExactTemporalValues(process.activeRange.end, process.activeRange.start);
            for (const [port, input] of Object.entries(process.pictureInputs ?? {})) {
              visit({
                kind: "stack",
                composition,
                container: undefined,
                stack: layer,
                process,
                slot: "picture-input",
                port,
                input,
                scopeStart,
                scopeDuration,
              });
            }
            if (process.mask?.kind === "picture") {
              visit({
                kind: "stack",
                composition,
                container: undefined,
                stack: layer,
                process,
                slot: "mask",
                input: process.mask.input,
                scopeStart,
                scopeDuration,
              });
            }
          }
          if (layer.mask?.kind === "picture") {
            visit({
              kind: "stack",
              composition,
              container: undefined,
              stack: layer,
              slot: "mask",
              input: layer.mask.input,
              scopeStart: exactTemporalZero(),
              scopeDuration: undefined,
            });
          }
        }
        walkLayers(layer.tracks);
        continue;
      }
      if (isNlePictureSpace(layer)) {
        if (layer.mask?.kind === "picture") {
          visit({
            kind: "space",
            composition,
            container: undefined,
            space: layer,
            slot: "mask",
            input: layer.mask.input,
            scopeStart: exactTemporalZero(),
            scopeDuration: undefined,
          });
        }
        walkLayers(layer.tracks);
        continue;
      }
      const container = { kind: "track" as const, track: layer };
      for (const item of layer.items) {
        if (item.kind === "adjust") {
          locatedByItem.set(item.id, { container, item });
          visitProcesses(container, item, item.processes);
          if (item.mask?.kind === "picture") {
            visit({
              kind: "adjust",
              composition,
              container,
              item,
              slot: "mask",
              input: item.mask.input,
              scopeStart: item.start,
              scopeDuration: item.duration,
            });
          }
          continue;
        }
        visitPresent(container, item);
      }
    }
  };
  walkLayers(composition.picture.tracks);

  for (const signal of composition.picture.signals ?? []) {
    const container = { kind: "signal" as const, signal };
    for (const item of signal.items) {
      visitPresent(container, item);
    }
  }

  for (const transition of composition.picture.transitions) {
    const incoming = locatedByItem.get(transition.incoming);
    const scopeStart = incoming === undefined ? undefined : nleTransitionWindow(incoming.item.start, transition.duration).start;
    for (const [port, input] of Object.entries(transition.pictureInputs ?? {})) {
      visit({
        kind: "transition",
        composition,
        container: incoming?.container,
        transition,
        port,
        input,
        scopeStart,
        scopeDuration: transition.duration,
      });
    }
  }
}

export type NleCompositionDependency = {
  readonly target: string;
  readonly label: string;
  readonly composition: NleComposition;
};

/** Enumerate every outgoing Composition reference from one Composition (tracks, signals, inputs, masks, transitions, audio). */
export function enumerateNleCompositionDependencies(composition: NleComposition): readonly NleCompositionDependency[] {
  const result: NleCompositionDependency[] = [];
  for (const track of flattenNlePictureTracks(composition.picture.tracks)) {
    for (const item of track.items) {
      if (item.kind === "present" && item.source === "composition") {
        result.push({
          target: item.composition,
          label: `${composition.id} -> ${item.composition} (Track ${track.id} Item ${item.id})`,
          composition,
        });
      }
    }
  }
  for (const signal of composition.picture.signals ?? []) {
    for (const item of signal.items) {
      if (item.source === "composition") {
        result.push({
          target: item.composition,
          label: `${composition.id} -> ${item.composition} (Signal ${signal.id} Item ${item.id})`,
          composition,
        });
      }
    }
  }
  forEachNlePictureInput(composition, (entry) => {
    if (entry.input.source !== "composition") return;
    const where = entry.kind === "component"
      ? `Item ${entry.item.id} pictureInput ${entry.port}`
      : entry.kind === "process"
        ? `Item ${entry.item.id} Process ${entry.process.id} ${entry.slot === "mask" ? "mask" : `pictureInput ${entry.port}`}`
        : entry.kind === "adjust"
          ? `Adjust ${entry.item.id} mask`
          : entry.kind === "stack"
            ? (entry.process !== undefined
              ? `Stack ${entry.stack.id} Process ${entry.process.id} ${entry.slot === "mask" ? "mask" : `pictureInput ${entry.port}`}`
              : `Stack ${entry.stack.id} mask`)
            : entry.kind === "space"
              ? `Space ${entry.space.id} mask`
              : `Transition ${entry.transition.id} pictureInput ${entry.port}`;
    result.push({
      target: entry.input.composition,
      label: `${composition.id} -> ${entry.input.composition} (${where})`,
      composition,
    });
  });
  for (const track of composition.audio.tracks) {
    for (const item of track.items) {
      if (item.source === "composition") {
        result.push({
          target: item.composition,
          label: `${composition.id} -> ${item.composition} (Audio Track ${track.id} Item ${item.id})`,
          composition,
        });
      }
    }
  }
  return result;
}

/** Enumerate every Picture Signal Track ID referenced anywhere inside `composition`. */
export function enumerateNleCompositionSignalRefs(composition: NleComposition): readonly {
  readonly signal: string;
  readonly owner: NlePictureInputOwner;
}[] {
  const result: { readonly signal: string; readonly owner: NlePictureInputOwner }[] = [];
  forEachNlePictureInput(composition, (entry) => {
    if (entry.input.source === "signal") {
      result.push({ signal: entry.input.signal, owner: entry });
    }
  });
  return result;
}

/** Enumerate every Project Asset / Media path referenced inside `item` (or its processes/masks/pictureInputs). */
export function enumerateNlePictureItemAssetPaths(item: NlePictureItem): readonly string[] {
  const paths: string[] = [];
  const collectInput = (input: NlePictureInput): void => {
    if (input.source === "media") paths.push(input.asset.path);
  };
  if (item.kind === "adjust") {
    for (const process of item.processes) {
      for (const asset of Object.values(process.assets ?? {})) paths.push(asset.path);
      for (const input of Object.values(process.pictureInputs ?? {})) collectInput(input);
      if (process.mask?.kind === "picture") collectInput(process.mask.input);
    }
    if (item.mask?.kind === "picture") collectInput(item.mask.input);
    return paths;
  }
  if (item.source === "media") {
    paths.push(item.asset.path);
  } else if (item.source === "component") {
    for (const asset of Object.values(item.assets ?? {})) paths.push(asset.path);
    for (const input of Object.values(item.pictureInputs ?? {})) collectInput(input);
  }
  for (const process of item.picture.processes ?? []) {
    for (const asset of Object.values(process.assets ?? {})) paths.push(asset.path);
    for (const input of Object.values(process.pictureInputs ?? {})) collectInput(input);
    if (process.mask?.kind === "picture") collectInput(process.mask.input);
  }
  return paths;
}

/** Rewrite `composition` and/or `signal` references inside one `NlePictureInput` (pure immutable transform). */
export function rewriteNlePictureInput(
  input: NlePictureInput,
  maps: {
    readonly compositions?: ReadonlyMap<string, string>;
    readonly signals?: ReadonlyMap<string, string>;
  },
): NlePictureInput {
  if (input.source === "signal") {
    const next = maps.signals?.get(input.signal);
    return next === undefined || next === input.signal ? input : { ...input, signal: next };
  }
  if (input.source === "composition") {
    const next = maps.compositions?.get(input.composition);
    return next === undefined || next === input.composition ? input : { ...input, composition: next };
  }
  return input;
}

export function rewriteNlePictureInputs(
  inputs: NlePictureInputs | undefined,
  maps: {
    readonly compositions?: ReadonlyMap<string, string>;
    readonly signals?: ReadonlyMap<string, string>;
  },
): NlePictureInputs | undefined {
  if (inputs === undefined) return undefined;
  let changed = false;
  const entries = Object.entries(inputs).map(([port, value]) => {
    const next = rewriteNlePictureInput(value, maps);
    if (next !== value) changed = true;
    return [port, next] as const;
  });
  return changed ? Object.fromEntries(entries) : inputs;
}

export type NleReferenceRewriteMaps = {
  readonly compositions?: ReadonlyMap<string, string>;
  readonly signals?: ReadonlyMap<string, string>;
  readonly rigs?: ReadonlyMap<string, string>;
  readonly spaces?: ReadonlyMap<string, string>;
  readonly items?: ReadonlyMap<string, string>;
  readonly vals?: ReadonlyMap<string, string>;
};

export function rewriteNleAnimatedTrackReferences<T extends NleAnimatedTrack>(
  track: T,
  maps: NleReferenceRewriteMaps,
): T {
  if (isNleValueChannelRefTrack(track)) {
    const nextRef = maps.vals?.get(track.ref);
    return nextRef === undefined || nextRef === track.ref ? track : { ...track, ref: nextRef };
  }
  if (isNlePointProjection3dTrack(track)) {
    const nextSpace = maps.spaces?.get(track.projectSpace) ?? track.projectSpace;
    const nextTarget = track.projectTarget === undefined
      ? undefined
      : (maps.items?.get(track.projectTarget) ?? track.projectTarget);
    const nextRig = track.projectRig === undefined
      ? undefined
      : (maps.rigs?.get(track.projectRig) ?? track.projectRig);
    if (nextSpace === track.projectSpace && nextTarget === track.projectTarget && nextRig === track.projectRig) {
      return track;
    }
    return {
      ...track,
      projectSpace: nextSpace,
      ...(nextTarget === undefined ? {} : { projectTarget: nextTarget }),
      ...(nextRig === undefined ? {} : { projectRig: nextRig }),
    };
  }
  return track;
}

export function rewriteNleAnimationMapReferences<M extends Readonly<Record<string, NleAnimatedTrack | undefined>>>(
  animations: M | undefined,
  maps: NleReferenceRewriteMaps,
): M | undefined {
  if (animations === undefined) return undefined;
  let changed = false;
  const entries = Object.entries(animations).map(([prop, track]) => {
    if (track === undefined) return [prop, undefined] as const;
    const next = rewriteNleAnimatedTrackReferences(track, maps);
    if (next !== track) changed = true;
    return [prop, next] as const;
  });
  return changed ? Object.fromEntries(entries.filter(([, value]) => value !== undefined)) as M : animations;
}

export function rewriteNleEffectMask(
  mask: NleEffectMask | undefined,
  maps: NleReferenceRewriteMaps,
): NleEffectMask | undefined {
  if (mask === undefined) return mask;
  const animations = rewriteNleAnimationMapReferences(mask.animations, maps);
  if (mask.kind === "picture") {
    const nextInput = rewriteNlePictureInput(mask.input, maps);
    if (nextInput === mask.input && animations === mask.animations) return mask;
    return {
      ...mask,
      input: nextInput,
      ...(animations === undefined ? {} : { animations }),
    };
  }
  if (animations === mask.animations) return mask;
  return {
    ...mask,
    ...(animations === undefined ? {} : { animations }),
  };
}

export type NlePictureRigRefOwner =
  | {
      readonly kind: "present";
      readonly composition: NleComposition;
      readonly container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack };
      readonly item: NlePicturePresentItem;
      readonly rig: string;
    }
  | {
      readonly kind: "stack";
      readonly composition: NleComposition;
      readonly stack: NlePictureStack;
      readonly rig: string;
    }
  | {
      readonly kind: "camera";
      readonly composition: NleComposition;
      readonly space: NlePictureSpace;
      readonly cameraTrack: NlePictureCameraTrack;
      readonly item: NlePictureCameraItem;
      readonly rig: string;
    }
  | {
      readonly kind: "rig";
      readonly composition: NleComposition;
      readonly rigTrack: NlePictureRigTrack;
      readonly item: NlePictureRigItem;
      readonly rig: string;
    };

/** Single authoritative traversal of every authored `<rig>` parent reference in one Composition. */
export function forEachNlePictureRigRef(
  composition: NleComposition,
  visit: (entry: NlePictureRigRefOwner) => void,
): void {
  const walkLayers = (layers: readonly NlePictureLayer[]): void => {
    for (const layer of layers) {
      if (isNlePictureStack(layer)) {
        if (layer.transform?.parent !== undefined) {
          visit({ kind: "stack", composition, stack: layer, rig: layer.transform.parent });
        }
        walkLayers(layer.tracks);
        continue;
      }
      if (isNlePictureSpace(layer)) {
        if (layer.camera !== undefined) {
          for (const item of layer.camera.items) {
            if (item.camera.parent !== undefined) {
              visit({ kind: "camera", composition, space: layer, cameraTrack: layer.camera, item, rig: item.camera.parent });
            }
          }
        }
        walkLayers(layer.tracks);
        continue;
      }
      const container = { kind: "track" as const, track: layer };
      for (const item of layer.items) {
        if (item.kind === "present" && item.picture.transform?.parent !== undefined) {
          visit({ kind: "present", composition, container, item, rig: item.picture.transform.parent });
        }
      }
    }
  };
  walkLayers(composition.picture.tracks);
  for (const signal of composition.picture.signals ?? []) {
    const container = { kind: "signal" as const, signal };
    for (const item of signal.items) {
      if (item.picture.transform?.parent !== undefined) {
        visit({ kind: "present", composition, container, item, rig: item.picture.transform.parent });
      }
    }
  }
  for (const rigTrack of composition.picture.rigs ?? []) {
    for (const item of rigTrack.items) {
      if (item.transform.parent !== undefined) {
        visit({ kind: "rig", composition, rigTrack, item, rig: item.transform.parent });
      }
    }
  }
}

export function enumerateNleCompositionRigRefs(composition: NleComposition): readonly NlePictureRigRefOwner[] {
  const result: NlePictureRigRefOwner[] = [];
  forEachNlePictureRigRef(composition, entry => result.push(entry));
  return result;
}

export function rewriteNleRigTrackReferences(
  rig: NlePictureRigTrack,
  rigsOrMaps: ReadonlyMap<string, string> | NleReferenceRewriteMaps,
): NlePictureRigTrack {
  const maps: NleReferenceRewriteMaps = rigsOrMaps instanceof Map
    ? { rigs: rigsOrMaps as ReadonlyMap<string, string> }
    : rigsOrMaps as NleReferenceRewriteMaps;
  let changed = false;
  const items = rig.items.map((item) => {
    const parent = item.transform.parent;
    const mapped = parent === undefined ? undefined : (maps.rigs?.get(parent) ?? parent);
    const animations = rewriteNleAnimationMapReferences(item.animations, maps);
    if (mapped === parent && animations === item.animations) return item;
    changed = true;
    return {
      ...item,
      ...(mapped === parent ? {} : { transform: { ...item.transform, parent: mapped! } }),
      ...(animations === undefined ? {} : { animations }),
    };
  });
  return changed ? { ...rig, items } : rig;
}

/** Rewrite all composition, signal, rig, space, item, and val references inside one Picture Item (pure immutable transform). */
export function rewriteNlePictureItemReferences<T extends NlePictureItem>(
  item: T,
  maps: NleReferenceRewriteMaps,
): T {
  const rewriteProcesses = (list: readonly NlePictureProcess[]): readonly NlePictureProcess[] => {
    let procChanged = false;
    const nextList = list.map(process => {
      const pictureInputs = rewriteNlePictureInputs(process.pictureInputs, maps);
      const mask = rewriteNleEffectMask(process.mask, maps);
      const animations = rewriteNleAnimationMapReferences(process.animations, maps);
      if (pictureInputs === process.pictureInputs && mask === process.mask && animations === process.animations) {
        return process;
      }
      procChanged = true;
      return {
        ...process,
        ...(pictureInputs === undefined ? {} : { pictureInputs }),
        ...(mask === undefined ? {} : { mask }),
        ...(animations === undefined ? {} : { animations }),
      };
    });
    return procChanged ? nextList : list;
  };
  if (item.kind === "adjust") {
    const processes = rewriteProcesses(item.processes);
    const mask = rewriteNleEffectMask(item.mask, maps);
    const animations = rewriteNleAnimationMapReferences(item.animations, maps);
    if (processes === item.processes && mask === item.mask && animations === item.animations) return item;
    return {
      ...item,
      processes,
      ...(mask === undefined ? {} : { mask }),
      ...(animations === undefined ? {} : { animations }),
    };
  }
  const processes = item.picture.processes === undefined ? undefined : rewriteProcesses(item.picture.processes);
  const currentParent = item.picture.transform?.parent;
  const nextParent = currentParent === undefined ? undefined : (maps.rigs?.get(currentParent) ?? currentParent);
  const nextTransform = item.picture.transform === undefined || nextParent === undefined || nextParent === currentParent
    ? item.picture.transform
    : { ...item.picture.transform, parent: nextParent };
  const pictureAnimations = rewriteNleAnimationMapReferences(item.picture.animations, maps);
  const nextPicture = processes === item.picture.processes
    && nextTransform === item.picture.transform
    && pictureAnimations === item.picture.animations
    ? item.picture
    : {
        ...item.picture,
        ...(nextTransform === undefined ? {} : { transform: nextTransform }),
        ...(processes === undefined ? {} : { processes }),
        ...(pictureAnimations === undefined ? {} : { animations: pictureAnimations }),
      };
  if (item.source === "composition") {
    const nextComp = maps.compositions?.get(item.composition) ?? item.composition;
    if (nextComp === item.composition && nextPicture === item.picture) return item;
    return { ...item, composition: nextComp, picture: nextPicture };
  }
  if (item.source === "component") {
    const pictureInputs = rewriteNlePictureInputs(item.pictureInputs, maps);
    const componentAnimations = rewriteNleAnimationMapReferences(item.animations, maps);
    if (pictureInputs === item.pictureInputs && componentAnimations === item.animations && nextPicture === item.picture) {
      return item;
    }
    return {
      ...item,
      ...(pictureInputs === undefined ? {} : { pictureInputs }),
      ...(componentAnimations === undefined ? {} : { animations: componentAnimations }),
      picture: nextPicture,
    };
  }
  return nextPicture === item.picture ? item : { ...item, picture: nextPicture };
}

/** Rewrite all composition, signal, rig, space, item, and val references inside a Picture Layer tree (Track, Stack, or Space). */
export function rewriteNlePictureLayerReferences(
  layer: NlePictureLayer,
  maps: NleReferenceRewriteMaps,
): NlePictureLayer {
  if (isNlePictureSpace(layer)) {
    const mask = rewriteNleEffectMask(layer.mask, maps);
    const spaceAnimations = rewriteNleAnimationMapReferences(layer.animations, maps);
    const camera = layer.camera === undefined
      ? undefined
      : {
          ...layer.camera,
          items: layer.camera.items.map(item => {
            const currentParent = item.camera.parent;
            const nextParent = currentParent === undefined ? undefined : (maps.rigs?.get(currentParent) ?? currentParent);
            const animations = rewriteNleAnimationMapReferences(item.animations, maps);
            if (nextParent === currentParent && animations === item.animations) return item;
            return {
              ...item,
              ...(nextParent === currentParent ? {} : { camera: { ...item.camera, parent: nextParent! } }),
              ...(animations === undefined ? {} : { animations }),
            };
          }),
        };
    const tracks = layer.tracks.map(track => ({
      ...track,
      items: track.items.map(item => rewriteNlePictureItemReferences(item, maps)),
    }));
    return {
      ...layer,
      ...(camera === undefined ? {} : { camera }),
      ...(mask === undefined ? {} : { mask }),
      ...(spaceAnimations === undefined ? {} : { animations: spaceAnimations }),
      tracks,
    };
  }
  if (!isNlePictureStack(layer)) {
    const items = layer.items.map(item => rewriteNlePictureItemReferences(item, maps));
    return { ...layer, items };
  }
  const currentParent = layer.transform?.parent;
  const nextParent = currentParent === undefined ? undefined : (maps.rigs?.get(currentParent) ?? currentParent);
  const nextTransform = layer.transform === undefined || nextParent === undefined || nextParent === currentParent
    ? layer.transform
    : { ...layer.transform, parent: nextParent };
  const stackAnimations = rewriteNleAnimationMapReferences(layer.animations, maps);
  const tracks = layer.tracks.map(child => rewriteNlePictureLayerReferences(child, maps));
  if (!layer.isolate) {
    return {
      ...layer,
      ...(nextTransform === undefined ? {} : { transform: nextTransform }),
      ...(stackAnimations === undefined ? {} : { animations: stackAnimations }),
      tracks,
    };
  }
  const processes = layer.processes?.map(process => {
    const pictureInputs = rewriteNlePictureInputs(process.pictureInputs, maps);
    const mask = rewriteNleEffectMask(process.mask, maps);
    const animations = rewriteNleAnimationMapReferences(process.animations, maps);
    return {
      ...process,
      ...(pictureInputs === undefined ? {} : { pictureInputs }),
      ...(mask === undefined ? {} : { mask }),
      ...(animations === undefined ? {} : { animations }),
    };
  });
  const mask = rewriteNleEffectMask(layer.mask, maps);
  return {
    ...layer,
    ...(nextTransform === undefined ? {} : { transform: nextTransform }),
    ...(stackAnimations === undefined ? {} : { animations: stackAnimations }),
    ...(processes === undefined ? {} : { processes }),
    ...(mask === undefined ? {} : { mask }),
    tracks,
  };
}

export function rewriteNleTransitionReferences(
  transition: NlePictureTransition,
  maps: NleReferenceRewriteMaps,
): NlePictureTransition {
  const pictureInputs = rewriteNlePictureInputs(transition.pictureInputs, maps);
  const animations = rewriteNleAnimationMapReferences(transition.animations, maps);
  if (pictureInputs === transition.pictureInputs && animations === transition.animations) return transition;
  return {
    ...transition,
    ...(pictureInputs === undefined ? {} : { pictureInputs }),
    ...(animations === undefined ? {} : { animations }),
  };
}

export function rewriteNleAudioItemReferences(
  item: NleAudioItem,
  maps: NleReferenceRewriteMaps,
): NleAudioItem {
  const animations = rewriteNleAnimationMapReferences(item.animations, maps);
  const processes = item.processes?.map(process => {
    const procAnims = rewriteNleAnimationMapReferences(process.animations, maps);
    return procAnims === process.animations ? process : { ...process, ...(procAnims === undefined ? {} : { animations: procAnims }) };
  });
  const nextComp = item.source === "composition"
    ? (maps.compositions?.get(item.composition) ?? item.composition)
    : undefined;
  return {
    ...item,
    ...(nextComp !== undefined ? { composition: nextComp } : {}),
    ...(animations === undefined ? {} : { animations }),
    ...(processes === undefined ? {} : { processes }),
  };
}

export function rewriteNleAudioTrackReferences(
  track: NleAudioTrack,
  maps: NleReferenceRewriteMaps,
): NleAudioTrack {
  const animations = rewriteNleAnimationMapReferences(track.animations, maps);
  const sends = track.sends?.map(send => {
    const sendAnims = rewriteNleAnimationMapReferences(send.animations, maps);
    return sendAnims === send.animations ? send : { ...send, ...(sendAnims === undefined ? {} : { animations: sendAnims }) };
  });
  const processes = track.processes?.map(process => {
    const procAnims = rewriteNleAnimationMapReferences(process.animations, maps);
    return procAnims === process.animations ? process : { ...process, ...(procAnims === undefined ? {} : { animations: procAnims }) };
  });
  return {
    ...track,
    ...(animations === undefined ? {} : { animations }),
    ...(sends === undefined ? {} : { sends }),
    ...(processes === undefined ? {} : { processes }),
    items: track.items.map(item => rewriteNleAudioItemReferences(item, maps)),
  };
}

export function rewriteNleAudioBusReferences(
  bus: NleAudioBus,
  maps: NleReferenceRewriteMaps,
): NleAudioBus {
  const animations = rewriteNleAnimationMapReferences(bus.animations, maps);
  const sends = bus.sends?.map(send => {
    const sendAnims = rewriteNleAnimationMapReferences(send.animations, maps);
    return sendAnims === send.animations ? send : { ...send, ...(sendAnims === undefined ? {} : { animations: sendAnims }) };
  });
  const processes = bus.processes?.map(process => {
    const procAnims = rewriteNleAnimationMapReferences(process.animations, maps);
    return procAnims === process.animations ? process : { ...process, ...(procAnims === undefined ? {} : { animations: procAnims }) };
  });
  return {
    ...bus,
    ...(animations === undefined ? {} : { animations }),
    ...(sends === undefined ? {} : { sends }),
    ...(processes === undefined ? {} : { processes }),
  };
}

/** Collect every Composition ID referenced transitively from `project` with parent -> children map. */
export function projectCompositionParents(project: NleProject): ReadonlyMap<string, ReadonlySet<string>> {
  const parents = new Map<string, Set<string>>();
  for (const composition of project.compositions) {
    for (const dep of enumerateNleCompositionDependencies(composition)) {
      const set = parents.get(dep.target) ?? new Set<string>();
      set.add(composition.id);
      parents.set(dep.target, set);
    }
  }
  return parents;
}

export type NleEnumeratedAudioAssetUser =
  | { readonly kind: "audio-track"; readonly composition: NleComposition; readonly track: NleAudioTrack; readonly process: NleAudioTrackProcess }
  | { readonly kind: "audio-bus"; readonly composition: NleComposition; readonly bus: NleAudioBus; readonly process: NleAudioBusProcess }
  | { readonly kind: "audio-item"; readonly composition: NleComposition; readonly track: NleAudioTrack; readonly item: NleAudioItem };

export type NleAnimatedTrackHost =
  | {
      readonly kind: "picture-item";
      readonly medium: "picture";
      readonly composition: NleComposition;
      readonly container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack };
      readonly item: NlePictureItem;
      readonly slot: "appearance" | "component" | "process" | "mask";
      readonly process?: NlePictureProcess;
      readonly enclosingSpace?: string;
      readonly property: string;
      readonly track: NleAnimatedTrack;
      readonly label: string;
    }
  | {
      readonly kind: "stack";
      readonly medium: "picture";
      readonly composition: NleComposition;
      readonly stack: NlePictureStack;
      readonly slot: "layout" | "process" | "mask";
      readonly process?: NlePictureProcess;
      readonly property: string;
      readonly track: NleAnimatedTrack;
      readonly label: string;
    }
  | {
      readonly kind: "space";
      readonly medium: "picture";
      readonly composition: NleComposition;
      readonly space: NlePictureSpace;
      readonly slot: "appearance" | "mask";
      readonly enclosingSpace: string;
      readonly property: string;
      readonly track: NleAnimatedTrack;
      readonly label: string;
    }
  | {
      readonly kind: "camera";
      readonly medium: "picture";
      readonly composition: NleComposition;
      readonly space: NlePictureSpace;
      readonly cameraTrack: NlePictureCameraTrack;
      readonly item: NlePictureCameraItem;
      readonly enclosingSpace: string;
      readonly property: string;
      readonly track: NleAnimatedTrack;
      readonly label: string;
    }
  | {
      readonly kind: "rig";
      readonly medium: "picture";
      readonly composition: NleComposition;
      readonly rigTrack: NlePictureRigTrack;
      readonly item: NlePictureRigItem;
      readonly property: string;
      readonly track: NleAnimatedTrack;
      readonly label: string;
    }
  | {
      readonly kind: "transition";
      readonly medium: "picture";
      readonly composition: NleComposition;
      readonly transition: NlePictureTransition;
      readonly property: string;
      readonly track: NleAnimatedTrack;
      readonly label: string;
    }
  | {
      readonly kind: "audio-item";
      readonly medium: "audio";
      readonly composition: NleComposition;
      readonly audioTrack: NleAudioTrack;
      readonly item: NleAudioItem;
      readonly slot: "appearance" | "process";
      readonly process?: NleAudioItemProcess;
      readonly property: string;
      readonly track: NleAnimatedTrack;
      readonly label: string;
    }
  | {
      readonly kind: "audio-track";
      readonly medium: "audio";
      readonly composition: NleComposition;
      readonly audioTrack: NleAudioTrack;
      readonly slot: "appearance" | "send" | "process";
      readonly sendTo?: string;
      readonly process?: NleAudioTrackProcess;
      readonly property: string;
      readonly track: NleAnimatedTrack;
      readonly label: string;
    }
  | {
      readonly kind: "audio-bus";
      readonly medium: "audio";
      readonly composition: NleComposition;
      readonly bus: NleAudioBus;
      readonly slot: "appearance" | "send" | "process";
      readonly sendTo?: string;
      readonly process?: NleAudioBusProcess;
      readonly property: string;
      readonly track: NleAnimatedTrack;
      readonly label: string;
    };

/** Single authoritative traversal of every authored `<animate>` track in one Composition (Picture & Audio). */
export function forEachNleCompositionAnimation(
  composition: NleComposition,
  visit: (entry: NleAnimatedTrackHost) => void,
): void {
  const visitMap = (
    map: Readonly<Record<string, NleAnimatedTrack | undefined>> | undefined,
    emit: (property: string, track: NleAnimatedTrack) => void,
  ): void => {
    if (map === undefined) return;
    for (const [property, track] of Object.entries(map)) {
      if (track !== undefined) emit(property, track);
    }
  };

  const visitPictureProcesses = (
    processes: readonly NlePictureProcess[] | undefined,
    container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack },
    item: NlePictureItem,
    enclosingSpace?: string,
  ): void => {
    for (const process of processes ?? []) {
      visitMap(process.animations, (property, track) => visit({
        kind: "picture-item",
        medium: "picture",
        composition,
        container,
        item,
        slot: "process",
        process,
        ...(enclosingSpace === undefined ? {} : { enclosingSpace }),
        property,
        track,
        label: `Item ${item.id} Process ${process.id} animation "${property}"`,
      }));
      visitMap(process.mask?.animations, (property, track) => visit({
        kind: "picture-item",
        medium: "picture",
        composition,
        container,
        item,
        slot: "mask",
        process,
        ...(enclosingSpace === undefined ? {} : { enclosingSpace }),
        property,
        track,
        label: `Item ${item.id} Process ${process.id} mask animation "${property}"`,
      }));
    }
  };

  const visitPictureItem = (
    container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack },
    item: NlePictureItem,
    enclosingSpace?: string,
  ): void => {
    if (item.kind === "adjust") {
      visitMap(item.animations, (property, track) => visit({
        kind: "picture-item",
        medium: "picture",
        composition,
        container,
        item,
        slot: "appearance",
        ...(enclosingSpace === undefined ? {} : { enclosingSpace }),
        property,
        track,
        label: `Adjust ${item.id} animation "${property}"`,
      }));
      visitMap(item.mask?.animations, (property, track) => visit({
        kind: "picture-item",
        medium: "picture",
        composition,
        container,
        item,
        slot: "mask",
        ...(enclosingSpace === undefined ? {} : { enclosingSpace }),
        property,
        track,
        label: `Adjust ${item.id} mask animation "${property}"`,
      }));
      visitPictureProcesses(item.processes, container, item, enclosingSpace);
      return;
    }
    visitMap(item.picture.animations, (property, track) => visit({
      kind: "picture-item",
      medium: "picture",
      composition,
      container,
      item,
      slot: "appearance",
      ...(enclosingSpace === undefined ? {} : { enclosingSpace }),
      property,
      track,
      label: `Item ${item.id} animation "${property}"`,
    }));
    if (item.source === "component") {
      visitMap(item.animations, (property, track) => visit({
        kind: "picture-item",
        medium: "picture",
        composition,
        container,
        item,
        slot: "component",
        ...(enclosingSpace === undefined ? {} : { enclosingSpace }),
        property,
        track,
        label: `Component Item ${item.id} animation "${property}"`,
      }));
    }
    visitPictureProcesses(item.picture.processes, container, item, enclosingSpace);
  };

  const walkLayers = (layers: readonly NlePictureLayer[], enclosingSpace?: string): void => {
    for (const layer of layers) {
      if (isNlePictureStack(layer)) {
        visitMap(layer.animations, (property, track) => visit({
          kind: "stack",
          medium: "picture",
          composition,
          stack: layer,
          slot: "layout",
          property,
          track,
          label: `Stack ${layer.id} animation "${property}"`,
        }));
        if (layer.isolate) {
          for (const process of layer.processes ?? []) {
            visitMap(process.animations, (property, track) => visit({
              kind: "stack",
              medium: "picture",
              composition,
              stack: layer,
              slot: "process",
              process,
              property,
              track,
              label: `Stack ${layer.id} Process ${process.id} animation "${property}"`,
            }));
            visitMap(process.mask?.animations, (property, track) => visit({
              kind: "stack",
              medium: "picture",
              composition,
              stack: layer,
              slot: "mask",
              process,
              property,
              track,
              label: `Stack ${layer.id} Process ${process.id} mask animation "${property}"`,
            }));
          }
          visitMap(layer.mask?.animations, (property, track) => visit({
            kind: "stack",
            medium: "picture",
            composition,
            stack: layer,
            slot: "mask",
            property,
            track,
            label: `Stack ${layer.id} mask animation "${property}"`,
          }));
        }
        walkLayers(layer.tracks, enclosingSpace);
        continue;
      }
      if (isNlePictureSpace(layer)) {
        visitMap(layer.animations, (property, track) => visit({
          kind: "space",
          medium: "picture",
          composition,
          space: layer,
          slot: "appearance",
          enclosingSpace: layer.id,
          property,
          track,
          label: `Space ${layer.id} animation "${property}"`,
        }));
        visitMap(layer.mask?.animations, (property, track) => visit({
          kind: "space",
          medium: "picture",
          composition,
          space: layer,
          slot: "mask",
          enclosingSpace: layer.id,
          property,
          track,
          label: `Space ${layer.id} mask animation "${property}"`,
        }));
        if (layer.camera !== undefined) {
          for (const shot of layer.camera.items) {
            visitMap(shot.animations, (property, track) => visit({
              kind: "camera",
              medium: "picture",
              composition,
              space: layer,
              cameraTrack: layer.camera!,
              item: shot,
              enclosingSpace: layer.id,
              property,
              track,
              label: `Space ${layer.id} Camera Shot ${shot.id} animation "${property}"`,
            }));
          }
        }
        walkLayers(layer.tracks, layer.id);
        continue;
      }
      const container = { kind: "track" as const, track: layer };
      for (const item of layer.items) {
        visitPictureItem(container, item, enclosingSpace);
      }
    }
  };
  walkLayers(composition.picture.tracks);

  for (const signal of composition.picture.signals ?? []) {
    const container = { kind: "signal" as const, signal };
    for (const item of signal.items) {
      visitPictureItem(container, item);
    }
  }
  for (const rigTrack of composition.picture.rigs ?? []) {
    for (const item of rigTrack.items) {
      visitMap(item.animations, (property, track) => visit({
        kind: "rig",
        medium: "picture",
        composition,
        rigTrack,
        item,
        property,
        track,
        label: `Rig ${rigTrack.id} Xform ${item.id} animation "${property}"`,
      }));
    }
  }
  for (const transition of composition.picture.transitions) {
    visitMap(transition.animations, (property, track) => visit({
      kind: "transition",
      medium: "picture",
      composition,
      transition,
      property,
      track,
      label: `Transition ${transition.id} animation "${property}"`,
    }));
  }
  for (const audioTrack of composition.audio.tracks) {
    visitMap(audioTrack.animations, (property, track) => visit({
      kind: "audio-track",
      medium: "audio",
      composition,
      audioTrack,
      slot: "appearance",
      property,
      track,
      label: `Audio Track ${audioTrack.id} animation "${property}"`,
    }));
    for (const send of audioTrack.sends ?? []) {
      visitMap(send.animations, (property, track) => visit({
        kind: "audio-track",
        medium: "audio",
        composition,
        audioTrack,
        slot: "send",
        sendTo: send.to,
        property,
        track,
        label: `Audio Track ${audioTrack.id} Send to ${send.to} animation "${property}"`,
      }));
    }
    for (const process of audioTrack.processes ?? []) {
      visitMap(process.animations, (property, track) => visit({
        kind: "audio-track",
        medium: "audio",
        composition,
        audioTrack,
        slot: "process",
        process,
        property,
        track,
        label: `Audio Track ${audioTrack.id} Process ${process.id} animation "${property}"`,
      }));
    }
    for (const item of audioTrack.items) {
      visitMap(item.animations, (property, track) => visit({
        kind: "audio-item",
        medium: "audio",
        composition,
        audioTrack,
        item,
        slot: "appearance",
        property,
        track,
        label: `Audio Item ${item.id} animation "${property}"`,
      }));
      for (const process of item.processes ?? []) {
        visitMap(process.animations, (property, track) => visit({
          kind: "audio-item",
          medium: "audio",
          composition,
          audioTrack,
          item,
          slot: "process",
          process,
          property,
          track,
          label: `Audio Item ${item.id} Process ${process.id} animation "${property}"`,
        }));
      }
    }
  }
  for (const bus of composition.audio.buses) {
    visitMap(bus.animations, (property, track) => visit({
      kind: "audio-bus",
      medium: "audio",
      composition,
      bus,
      slot: "appearance",
      property,
      track,
      label: `Audio Bus ${bus.id} animation "${property}"`,
    }));
    for (const send of bus.sends ?? []) {
      visitMap(send.animations, (property, track) => visit({
        kind: "audio-bus",
        medium: "audio",
        composition,
        bus,
        slot: "send",
        sendTo: send.to,
        property,
        track,
        label: `Audio Bus ${bus.id} Send to ${send.to} animation "${property}"`,
      }));
    }
    for (const process of bus.processes ?? []) {
      visitMap(process.animations, (property, track) => visit({
        kind: "audio-bus",
        medium: "audio",
        composition,
        bus,
        slot: "process",
        process,
        property,
        track,
        label: `Audio Bus ${bus.id} Process ${process.id} animation "${property}"`,
      }));
    }
  }
}

export type NleValRefOwner = NleAnimatedTrackHost & {
  readonly ref: string;
  readonly track: NleValueChannelRefTrack;
};

export function forEachNleValRef(
  composition: NleComposition,
  visit: (entry: NleValRefOwner) => void,
): void {
  forEachNleCompositionAnimation(composition, (entry) => {
    if (isNleValueChannelRefTrack(entry.track)) {
      visit({ ...entry, ref: entry.track.ref, track: entry.track });
    }
  });
}

export type NlePointProjectionRefOwner = NleAnimatedTrackHost & {
  readonly projectSpace: string;
  readonly projectTarget?: string;
  readonly projectRig?: string;
  readonly track: NlePointProjection3dTrack;
};

export function forEachNlePointProjectionRef(
  composition: NleComposition,
  visit: (entry: NlePointProjectionRefOwner) => void,
): void {
  forEachNleCompositionAnimation(composition, (entry) => {
    if (isNlePointProjection3dTrack(entry.track)) {
      visit({
        ...entry,
        projectSpace: entry.track.projectSpace,
        ...(entry.track.projectTarget === undefined ? {} : { projectTarget: entry.track.projectTarget }),
        ...(entry.track.projectRig === undefined ? {} : { projectRig: entry.track.projectRig }),
        track: entry.track,
      });
    }
  });
}
