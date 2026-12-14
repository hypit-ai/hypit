import { createHash } from "node:crypto";
import type { ProjectMediaCatalog, ProjectMediaCatalogEntry } from "@hypit/media/asset/service";
import {
  flattenNlePictureBearingTracks,
  flattenNlePictureTracks,
  isNlePictureSpace,
  isNlePictureStack,
  nleCompositionDuration,
  nleCompositionSourceMap,
  nleTimeMappingRequiredDuration,
  resolveNleCompositionSignals,
  selectNleCompositionOutputs,
  type NleAssetReference,
  type NleAudioItem,
  type NleComponentItem,
  type NleComposition,
  type NleEffectMask,
  type NleParameterRecord,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePresentItem,
  type NleProcess,
  type NleProject,
} from "../index.js";
import { resolveNleItemAppearance, type NleComponentDefinitions } from "../surface/index.js";
import { compareExactTemporalValues, exactTemporalZero, type ExactTemporalValue, type TemporalMap } from "@hypit/temporal/algebra";
import type { NleStudioRenderedPictureTarget, NleStudioTimelinePreview } from "./protocol.js";

export type RenderedPreviewMedium = "picture" | "audio";

function sourceClock(item: NlePresentItem, duration: ExactTemporalValue): TemporalMap {
  if (item.source === "composition") return nleCompositionSourceMap(item, { id: item.composition, duration });
  const required = nleTimeMappingRequiredDuration(item.sourceTime);
  return { stages: [{
    target: { id: "item", duration: item.duration },
    source: { id: "source", duration: compareExactTemporalValues(required, duration) > 0 ? required : duration },
    pieces: item.sourceTime.pieces,
    ...(item.sourceTime.posterize === undefined ? {} : { posterize: item.sourceTime.posterize }),
  }] };
}

function collectAssetRefs(assets: Readonly<Record<string, NleAssetReference>> | undefined, into: Set<string>): void {
  if (assets === undefined) return;
  for (const ref of Object.values(assets)) into.add(ref.path);
}

function collectPictureInputDeps(
  input: NlePictureInput | undefined,
  assetPaths: Set<string>,
  onComposition?: (id: string) => void,
  onSignal?: (id: string) => void,
): void {
  if (input === undefined) return;
  if (input.source === "media") {
    assetPaths.add(input.asset.path);
  } else if (input.source === "composition") {
    onComposition?.(input.composition);
  } else if (input.source === "signal") {
    onSignal?.(input.signal);
  }
}

function collectPictureInputsDeps(
  inputs: NlePictureInputs | undefined,
  assetPaths: Set<string>,
  onComposition?: (id: string) => void,
  onSignal?: (id: string) => void,
): void {
  if (inputs === undefined) return;
  for (const input of Object.values(inputs)) collectPictureInputDeps(input, assetPaths, onComposition, onSignal);
}

function collectMaskAssetRef(
  mask: NleEffectMask | undefined,
  into: Set<string>,
  onComposition?: (id: string) => void,
  onSignal?: (id: string) => void,
): void {
  if (mask?.kind === "picture") collectPictureInputDeps(mask.input, into, onComposition, onSignal);
}

function collectProcessDeps(
  processes: readonly NleProcess[] | undefined,
  paramRefs: Set<string>,
  assetPaths: Set<string>,
  onComposition?: (id: string) => void,
  onSignal?: (id: string) => void,
): void {
  if (processes === undefined) return;
  for (const process of processes) {
    if (process.parameterRefs !== undefined) {
      for (const ref of process.parameterRefs) paramRefs.add(ref);
    }
    collectAssetRefs(process.assets, assetPaths);
    if ("pictureInputs" in process) collectPictureInputsDeps(process.pictureInputs, assetPaths, onComposition, onSignal);
    if ("mask" in process) collectMaskAssetRef(process.mask, assetPaths, onComposition, onSignal);
  }
}

function collectPictureItemDeps(
  item: NlePictureItem,
  paramRefs: Set<string>,
  assetPaths: Set<string>,
  onComposition?: (id: string) => void,
  onSignal?: (id: string) => void,
): void {
  if (item.kind === "adjust") {
    collectProcessDeps(item.processes, paramRefs, assetPaths, onComposition, onSignal);
    collectMaskAssetRef(item.mask, assetPaths, onComposition, onSignal);
    return;
  }
  if (item.source === "media") {
    assetPaths.add(item.asset.path);
  } else if (item.source === "component") {
    if (item.parameterRefs !== undefined) {
      for (const ref of item.parameterRefs) paramRefs.add(ref);
    }
    collectAssetRefs(item.assets, assetPaths);
    collectPictureInputsDeps(item.pictureInputs, assetPaths, onComposition, onSignal);
  } else if (item.source === "composition") {
    onComposition?.(item.composition);
  }
  collectProcessDeps(item.picture.processes, paramRefs, assetPaths, onComposition, onSignal);
}

function collectAudioItemDeps(item: NleAudioItem, paramRefs: Set<string>, assetPaths: Set<string>): void {
  if (item.source === "media") assetPaths.add(item.asset.path);
  collectProcessDeps(item.processes, paramRefs, assetPaths);
}

function catalogEntryFingerprint(entry: ProjectMediaCatalogEntry | undefined, medium: RenderedPreviewMedium): unknown {
  if (entry === undefined) return null;
  if (entry.state !== "available") return [entry.state];
  if (entry.family === undefined) {
    return [entry.state, entry.kind, entry.mediaType, entry.size ?? null, entry.version ?? null];
  }
  if (medium === "picture") {
    return [
      entry.state,
      entry.kind,
      entry.mediaType,
      entry.duration ?? null,
      entry.picture?.kind ?? null,
      entry.picture?.version ?? null,
      entry.picture?.displayAspectRatio ?? null,
    ];
  }
  return [
    entry.state,
    entry.kind,
    entry.mediaType,
    entry.duration ?? null,
    entry.audio,
    entry.audioVersion ?? null,
    entry.audioStreams ?? null,
  ];
}

function referencedAssetVersions(
  catalog: ProjectMediaCatalog,
  paths: ReadonlySet<string>,
  medium: RenderedPreviewMedium,
): readonly unknown[] {
  if (paths.size === 0) return [];
  const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry] as const));
  return [...paths].sort().map(path => [path, catalogEntryFingerprint(entries.get(path), medium)]);
}

function collectReferencedParameterRecords(
  project: NleProject,
  refs: ReadonlySet<string>,
): readonly Pick<NleParameterRecord, "id" | "parameters">[] {
  if (refs.size === 0 || project.parameterRecords === undefined || project.parameterRecords.length === 0) return [];
  return project.parameterRecords
    .filter(record => refs.has(record.id))
    .map(record => ({ id: record.id, parameters: record.parameters }));
}

function omitName<T extends { readonly name?: string }>(value: T): Omit<T, "name"> {
  const { name: _name, ...rest } = value;
  return rest;
}

/**
 * Exclude only parent-timeline placement and UI-label fields so component preview
 * hashing stays automatically schema-safe across 2.5D, shutter, and future fields.
 */
function componentLocalContent(item: NleComponentItem) {
  const { name: _name, start: _start, enabled: _enabled, picture: _picture, ...local } = item;
  return local;
}

function stripPictureLayerNames(layer: NlePictureLayer): unknown {
  return isNlePictureStack(layer)
    ? { ...omitName(layer), tracks: layer.tracks.map(stripPictureLayerNames) }
    : isNlePictureSpace(layer)
      ? {
          ...omitName(layer),
          ...(layer.camera === undefined ? {} : { camera: { ...omitName(layer.camera), items: layer.camera.items.map(omitName) } }),
          tracks: layer.tracks.map(stripPictureLayerNames),
        }
      : { ...omitName(layer), items: layer.items.map(omitName) };
}

function collectPictureSpaceSnapshots(layers: readonly NlePictureLayer[], outerStacks: readonly unknown[] = []): unknown[] {
  const result: unknown[] = [];
  for (const layer of layers) {
    if (isNlePictureSpace(layer)) {
      result.push({
        outerStacks,
        space: stripPictureLayerNames(layer),
      });
      continue;
    }
    if (isNlePictureStack(layer)) {
      const stackCtx = {
        id: layer.id,
        enabled: layer.enabled,
        ...(layer.transform === undefined ? {} : { transform: layer.transform }),
        ...(layer.animations === undefined ? {} : { animations: layer.animations }),
      };
      result.push(...collectPictureSpaceSnapshots(layer.tracks, [...outerStacks, stackCtx]));
    }
  }
  return result;
}

function collectScopedCompositionGraph(
  project: NleProject,
  rootId: string,
  medium: RenderedPreviewMedium,
): {
  readonly compositions: readonly unknown[];
  readonly parameterRecords: readonly Pick<NleParameterRecord, "id" | "parameters">[];
  readonly assetPaths: ReadonlySet<string>;
} {
  const byId = new Map(project.compositions.map(comp => [comp.id, comp] as const));
  const visited = new Set<string>();
  const ordered: unknown[] = [];
  const paramRefs = new Set<string>();
  const assetPaths = new Set<string>();

  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const comp = byId.get(id);
    if (comp === undefined) return;
    const duration = nleCompositionDuration(project, comp);
    if (medium === "picture") {
      ordered.push({
        id: comp.id,
        duration,
        ...(comp.values === undefined ? {} : { values: comp.values.map(omitName) }),
        picture: {
          ...comp.picture,
          tracks: comp.picture.tracks.map(stripPictureLayerNames),
          ...(comp.picture.signals === undefined ? {} : {
            signals: comp.picture.signals.map(signal => ({ ...omitName(signal), items: signal.items.map(omitName) })),
          }),
          ...(comp.picture.rigs === undefined ? {} : {
            rigs: comp.picture.rigs.map(rig => ({ ...omitName(rig), items: rig.items.map(omitName) })),
          }),
          transitions: comp.picture.transitions.map(omitName),
        },
      });
      const walkLayerDeps = (layers: readonly NlePictureLayer[]) => {
        for (const layer of layers) {
          if (isNlePictureSpace(layer)) {
            if (layer.mask?.kind === "picture") collectPictureInputsDeps({ mask: layer.mask.input }, assetPaths, visit);
            walkLayerDeps(layer.tracks);
            continue;
          }
          if (isNlePictureStack(layer)) {
            if (layer.isolate) {
              for (const proc of layer.processes ?? []) {
                if (proc.parameterRefs !== undefined) for (const ref of proc.parameterRefs) paramRefs.add(ref);
                collectAssetRefs(proc.assets, assetPaths);
                collectPictureInputsDeps(proc.pictureInputs, assetPaths, visit);
                if (proc.mask?.kind === "picture") collectPictureInputsDeps({ mask: proc.mask.input }, assetPaths, visit);
              }
              if (layer.mask?.kind === "picture") collectPictureInputsDeps({ mask: layer.mask.input }, assetPaths, visit);
            }
            walkLayerDeps(layer.tracks);
            continue;
          }
          for (const item of layer.items) {
            collectPictureItemDeps(item, paramRefs, assetPaths, visit);
          }
        }
      };
      walkLayerDeps(comp.picture.tracks);
      for (const signal of comp.picture.signals ?? []) {
        for (const item of signal.items) {
          collectPictureItemDeps(item, paramRefs, assetPaths, visit);
        }
      }
      for (const transition of comp.picture.transitions) {
        if (transition.parameterRefs !== undefined) {
          for (const ref of transition.parameterRefs) paramRefs.add(ref);
        }
        collectAssetRefs(transition.assets, assetPaths);
        collectPictureInputsDeps(transition.pictureInputs, assetPaths, visit);
      }
    } else {
      const spaces = collectPictureSpaceSnapshots(comp.picture.tracks);
      ordered.push({
        id: comp.id,
        duration,
        ...(comp.values === undefined ? {} : { values: comp.values.map(omitName) }),
        ...(comp.picture.rigs === undefined || comp.picture.rigs.length === 0 ? {} : {
          rigs: comp.picture.rigs.map(rig => ({ ...omitName(rig), items: rig.items.map(omitName) })),
        }),
        ...(spaces.length === 0 ? {} : { spaces, canvas: comp.picture.canvas }),
        audio: {
          ...comp.audio,
          tracks: comp.audio.tracks.map(track => ({ ...omitName(track), items: track.items.map(omitName) })),
          buses: comp.audio.buses.map(omitName),
        },
      });
      for (const track of comp.audio.tracks) {
        collectProcessDeps(track.processes, paramRefs, assetPaths);
        for (const item of track.items) {
          collectAudioItemDeps(item, paramRefs, assetPaths);
          if (item.source === "composition") visit(item.composition);
        }
      }
      for (const bus of comp.audio.buses) {
        collectProcessDeps(bus.processes, paramRefs, assetPaths);
      }
    }
  };
  visit(rootId);
  return {
    compositions: ordered,
    parameterRecords: collectReferencedParameterRecords(project, paramRefs),
    assetPaths,
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(entry => entry === undefined ? "null" : canonicalJson(entry)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

/** Content-addressed freshness for rendered Timeline previews (component item or nested composition). */
export function renderedPreviewVersion(
  project: NleProject,
  catalog: ProjectMediaCatalog,
  files: number,
  target: NleStudioRenderedPictureTarget,
  medium: RenderedPreviewMedium = "picture",
): string {
  if (target.kind === "component") {
    const composition = project.compositions.find(entry => entry.id === target.composition);
    const track = composition === undefined
      ? undefined
      : flattenNlePictureTracks(composition.picture.tracks).find(entry => entry.items.some(item => item.id === target.item));
    const signal = track === undefined
      ? composition?.picture.signals?.find(entry => entry.items.some(item => item.id === target.item))
      : undefined;
    const item = track?.items.find(entry => entry.id === target.item)
      ?? signal?.items.find(entry => entry.id === target.item);
    const componentItem = item?.kind === "present" && item.source === "component" ? item : undefined;
    const paramRefs = new Set<string>();
    const assetPaths = new Set<string>();
    const childComps: unknown[] = [];
    const referencedSignals: unknown[] = [];
    const seenSignals = new Set<string>();
    const seenChildComps = new Set<string>();
    const visitChildComp = (childId: string) => {
      if (seenChildComps.has(childId)) return;
      seenChildComps.add(childId);
      const sub = collectScopedCompositionGraph(project, childId, "picture");
      childComps.push(sub.compositions);
      for (const path of sub.assetPaths) assetPaths.add(path);
      for (const rec of sub.parameterRecords) paramRefs.add(rec.id);
    };
    const visitSignal = (signalId: string) => {
      if (seenSignals.has(signalId) || composition === undefined) return;
      seenSignals.add(signalId);
      const signalTrack = composition.picture.signals?.find(entry => entry.id === signalId);
      if (signalTrack === undefined) return;
      const signalItemIds = new Set(signalTrack.items.map(entry => entry.id));
      const signalTransitions = composition.picture.transitions.filter(relation =>
        signalItemIds.has(relation.outgoing) && signalItemIds.has(relation.incoming));
      referencedSignals.push({
        signal: { ...omitName(signalTrack), items: signalTrack.items.map(omitName) },
        transitions: signalTransitions.map(omitName),
      });
      for (const sigItem of signalTrack.items) {
        collectPictureItemDeps(sigItem, paramRefs, assetPaths, visitChildComp, visitSignal);
      }
      for (const transition of signalTransitions) {
        if (transition.parameterRefs !== undefined) {
          for (const ref of transition.parameterRefs) paramRefs.add(ref);
        }
        collectAssetRefs(transition.assets, assetPaths);
        collectPictureInputsDeps(transition.pictureInputs, assetPaths, visitChildComp, visitSignal);
      }
    };
    if (componentItem !== undefined) {
      if (componentItem.parameterRefs !== undefined) {
        for (const ref of componentItem.parameterRefs) paramRefs.add(ref);
      }
      collectAssetRefs(componentItem.assets, assetPaths);
      collectPictureInputsDeps(componentItem.pictureInputs, assetPaths, visitChildComp, visitSignal);
    }
    const rigs = composition?.picture.rigs === undefined || composition.picture.rigs.length === 0
      ? null
      : composition.picture.rigs.map(rig => ({ ...omitName(rig), items: rig.items.map(omitName) }));
    const spaces = composition === undefined ? [] : collectPictureSpaceSnapshots(composition.picture.tracks);
    const usesCompClock = referencedSignals.length > 0
      || (composition?.values !== undefined && composition.values.length > 0)
      || rigs !== null
      || spaces.length > 0;
    return createHash("sha256").update(canonicalJson([
      "component-v5",
      project.id,
      project.editRate,
      files,
      target,
      composition?.picture.canvas ?? null,
      composition?.picture.colorSpace ?? "srgb",
      composition?.values?.map(omitName) ?? null,
      rigs,
      spaces.length === 0 ? null : spaces,
      usesCompClock ? (componentItem?.start ?? null) : null,
      usesCompClock && composition !== undefined ? nleCompositionDuration(project, composition) : null,
      track?.id ?? signal?.id ?? null,
      track !== undefined ? "picture" : (signal === undefined ? null : "signal"),
      componentItem === undefined ? null : componentLocalContent(componentItem),
      referencedSignals,
      childComps,
      collectReferencedParameterRecords(project, paramRefs),
      referencedAssetVersions(catalog, assetPaths, "picture"),
    ])).digest("hex");
  }
  const graph = collectScopedCompositionGraph(project, target.composition, medium);
  return createHash("sha256").update(canonicalJson([
    `composition-${medium}-v2`,
    project.id,
    project.editRate,
    files,
    target,
    graph.compositions,
    graph.parameterRecords,
    referencedAssetVersions(catalog, graph.assetPaths, medium),
  ])).digest("hex");
}

export function timelinePreviewSources(
  project: NleProject,
  composition: NleComposition,
  catalog: ProjectMediaCatalog,
  options: {
    readonly media: boolean;
    readonly renderedPicture: boolean;
    readonly renderedAudio: boolean;
    readonly fileGeneration: number;
    readonly componentDefinitions?: NleComponentDefinitions;
  },
): Readonly<Record<string, NleStudioTimelinePreview>> {
  const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry]));
  const children = new Map(project.compositions.map(child => [child.id, child]));
  const pictureVersions = new Map<string, string>();
  const audioVersions = new Map<string, string>();
  const audioOutputs = new Map<string, boolean>();
  const hasAudio = (child: NleComposition): boolean => {
    const cached = audioOutputs.get(child.id);
    if (cached !== undefined) return cached;
    const { audioOrder, audioItems } = selectNleCompositionOutputs(project, child, { audio: true, picture: false });
    const audible = audioOrder.some(id => {
      const { item } = audioItems.get(id)!;
      return item.source !== "composition" || hasAudio(children.get(item.composition)!)
        || item.processes?.some(process => process.enabled) === true;
    });
    audioOutputs.set(child.id, audible);
    return audible;
  };
  const result: [string, NleStudioTimelinePreview][] = [];
  for (const track of flattenNlePictureBearingTracks(composition)) {
    for (const item of track.items) {
      if (item.kind !== "present") continue;
      if (item.source === "composition") {
        if (!options.renderedPicture) continue;
        const child = children.get(item.composition)!;
        const { programmeEnd, sourceEnd } = resolveNleCompositionSignals(project, child);
        if (programmeEnd.ticks === "0") continue;
        const target = { kind: "composition", composition: child.id } as const;
        const version = pictureVersions.get(child.id)
          ?? renderedPreviewVersion(project, catalog, options.fileGeneration, target, "picture");
        pictureVersions.set(child.id, version);
        const clock = { duration: sourceEnd, sourceTime: sourceClock(item, sourceEnd) };
        result.push([item.id, {
          start: item.start,
          picture: { target, version, ...clock, displayAspectRatio: child.picture.canvas.width / child.picture.canvas.height },
        }]);
        continue;
      }
      if (item.source === "component") {
        if (!options.renderedPicture) continue;
        const appearance = resolveNleItemAppearance(item, options.componentDefinitions);
        if (appearance !== "card" && appearance !== "stamp") continue;
        const target = { kind: "component", composition: composition.id, item: item.id } as const;
        result.push([item.id, { start: item.start, picture: { target,
          version: renderedPreviewVersion(project, catalog, options.fileGeneration, target, "picture"),
          range: { start: exactTemporalZero(), end: item.duration } } }]);
        continue;
      }
      if (!options.media) continue;
      const media = item.asset.path;
      const entry = entries.get(media);
      if (entry?.state !== "available" || entry.family === undefined) continue;
      const { picture, duration } = entry;
      const clock = duration === undefined ? undefined : { duration, sourceTime: sourceClock(item, duration) };
      if (picture !== undefined && (picture.kind === "constant" || clock !== undefined)) {
        result.push([item.id, {
          start: item.start,
          picture: {
            media, displayAspectRatio: picture.displayAspectRatio,
            ...(picture.version === undefined ? {} : { version: picture.version }),
            ...(picture.kind === "constant" ? {} : clock),
          },
        }]);
      }
    }
  }
  for (const track of composition.audio.tracks) {
    for (const item of track.items) {
      if (item.source === "composition") {
        if (!options.renderedAudio) continue;
        const child = children.get(item.composition)!;
        const { programmeEnd, sourceEnd } = resolveNleCompositionSignals(project, child);
        if (programmeEnd.ticks === "0" || !hasAudio(child)) continue;
        const target = { kind: "composition", composition: child.id } as const;
        const version = audioVersions.get(child.id)
          ?? renderedPreviewVersion(project, catalog, options.fileGeneration, target, "audio");
        audioVersions.set(child.id, version);
        const clock = { duration: sourceEnd, sourceTime: sourceClock(item, sourceEnd) };
        result.push([item.id, { start: item.start, audio: { target, version, ...clock } }]);
        continue;
      }
      if (!options.media) continue;
      const media = item.asset.path;
      const entry = entries.get(media);
      if (entry?.state !== "available" || entry.family === undefined) continue;
      const { duration } = entry;
      const clock = duration === undefined ? undefined : { duration, sourceTime: sourceClock(item, duration) };
      if (entry.audio && clock !== undefined) {
        result.push([item.id, {
          start: item.start,
          audio: {
            media, ...clock,
            ...(entry.audioVersion === undefined ? {} : { version: entry.audioVersion }),
            ...(item.audioStream === undefined ? {} : { audioStream: item.audioStream }),
          },
        }]);
      }
    }
  }
  return Object.fromEntries(result);
}
