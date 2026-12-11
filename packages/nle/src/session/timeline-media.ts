import { createHash } from "node:crypto";
import type { ProjectMediaCatalog, ProjectMediaCatalogEntry } from "@hypit/media/asset/service";
import {
  acceptsNleMediaTrackRole,
  isNleVisualComponentTrackRole,
  nleCompositionDuration,
  nleCompositionSourceMap,
  nleTimeMappingRequiredDuration,
  resolveNleCompositionSignals,
  selectNleCompositionOutputs,
  type NleAssetReference,
  type NleAudioBus,
  type NleAudioItem,
  type NleAudioTrack,
  type NleComponentItem,
  type NleComposition,
  type NleEffectMask,
  type NleParameterRecord,
  type NlePictureItem,
  type NlePictureTrack,
  type NlePictureTransition,
  type NlePresentItem,
  type NleProcess,
  type NleProject,
} from "../index.js";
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
  }] };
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

function collectAssetRefs(assets: Readonly<Record<string, NleAssetReference>> | undefined, into: Set<string>): void {
  if (assets === undefined) return;
  for (const ref of Object.values(assets)) into.add(ref.path);
}

function collectMaskAssetRef(mask: NleEffectMask | undefined, into: Set<string>): void {
  if (mask?.kind === "media") into.add(mask.asset.path);
}

function collectProcessRefs(
  processes: readonly NleProcess[] | undefined,
  paramRefs: Set<string>,
  assetPaths: Set<string>,
): void {
  if (processes === undefined) return;
  for (const process of processes) {
    if (process.parameterRefs !== undefined) {
      for (const ref of process.parameterRefs) paramRefs.add(ref);
    }
    collectAssetRefs(process.assets, assetPaths);
    if ("mask" in process) collectMaskAssetRef(process.mask, assetPaths);
  }
}

function catalogEntryFingerprint(entry: ProjectMediaCatalogEntry | undefined, medium: RenderedPreviewMedium): unknown {
  if (entry === undefined) return null;
  if (entry.state === "invalid") return ["invalid", entry.diagnostic];
  if (entry.family !== undefined) {
    return medium === "audio"
      ? [entry.state, entry.family, entry.duration ?? null, entry.audio, entry.audioVersion ?? null]
      : [entry.state, entry.family, entry.duration ?? null, entry.picture?.version ?? null, entry.picture?.displayAspectRatio ?? null];
  }
  return [entry.state, entry.kind, entry.mediaType, entry.size ?? null];
}

function referencedAssetVersions(
  catalog: ProjectMediaCatalog,
  paths: ReadonlySet<string>,
  medium: RenderedPreviewMedium,
): readonly unknown[] {
  if (paths.size === 0) return [];
  const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry]));
  return [...paths].sort().map(path => [path, catalogEntryFingerprint(entries.get(path), medium)]);
}

function stripItemName<T extends { readonly name?: string }>(item: T): Omit<T, "name"> {
  const { name: _name, ...rest } = item;
  return rest;
}

function stripPictureTrackForHash(track: NlePictureTrack) {
  const { name: _name, items, ...rest } = track;
  return { ...rest, items: items.map(stripItemName) };
}

function stripPictureTransitionForHash(transition: NlePictureTransition) {
  const { name: _name, ...rest } = transition;
  return rest;
}

function stripAudioTrackForHash(track: NleAudioTrack) {
  const { name: _name, items, ...rest } = track;
  return { ...rest, items: items.map(stripItemName) };
}

function stripAudioBusForHash(bus: NleAudioBus) {
  const { name: _name, ...rest } = bus;
  return rest;
}

function componentPreviewItemSlice(item: NleComponentItem) {
  return {
    id: item.id,
    component: item.component,
    parameters: item.parameters,
    ...(item.parameterRefs === undefined ? {} : { parameterRefs: item.parameterRefs }),
    ...(item.assets === undefined ? {} : { assets: item.assets }),
    ...(item.animations === undefined ? {} : { animations: item.animations }),
    ...(item.sourceSize === undefined ? {} : { sourceSize: item.sourceSize }),
    ...(item.sourceDuration === undefined ? {} : { sourceDuration: item.sourceDuration }),
    sourceTime: item.sourceTime,
    duration: item.duration,
  };
}

function collectPictureItemDeps(item: NlePictureItem, paramRefs: Set<string>, assetPaths: Set<string>): void {
  if (item.kind === "adjust") {
    if (item.parameterRefs !== undefined) {
      for (const ref of item.parameterRefs) paramRefs.add(ref);
    }
    collectAssetRefs(item.assets, assetPaths);
    collectMaskAssetRef(item.mask, assetPaths);
    return;
  }
  if (item.source === "media" || item.source === "media-frame") {
    assetPaths.add(item.asset.path);
  } else if (item.source === "component") {
    if (item.parameterRefs !== undefined) {
      for (const ref of item.parameterRefs) paramRefs.add(ref);
    }
    collectAssetRefs(item.assets, assetPaths);
  }
  collectProcessRefs(item.picture.processes, paramRefs, assetPaths);
}

function collectAudioItemDeps(item: NleAudioItem, paramRefs: Set<string>, assetPaths: Set<string>): void {
  if (item.source === "media") assetPaths.add(item.asset.path);
  collectProcessRefs(item.processes, paramRefs, assetPaths);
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
        canvas: comp.picture.canvas,
        tracks: comp.picture.tracks.map(stripPictureTrackForHash),
        transitions: comp.picture.transitions.map(stripPictureTransitionForHash),
      });
      for (const track of comp.picture.tracks) {
        for (const item of track.items) {
          collectPictureItemDeps(item, paramRefs, assetPaths);
          if (item.kind === "present" && item.source === "composition") visit(item.composition);
        }
      }
      for (const transition of comp.picture.transitions) {
        if (transition.parameterRefs !== undefined) {
          for (const ref of transition.parameterRefs) paramRefs.add(ref);
        }
        collectAssetRefs(transition.assets, assetPaths);
      }
    } else {
      ordered.push({
        id: comp.id,
        duration,
        tracks: comp.audio.tracks.map(stripAudioTrackForHash),
        buses: comp.audio.buses.map(stripAudioBusForHash),
        crossfades: comp.audio.crossfades,
      });
      for (const track of comp.audio.tracks) {
        collectProcessRefs(track.processes, paramRefs, assetPaths);
        for (const item of track.items) {
          collectAudioItemDeps(item, paramRefs, assetPaths);
          if (item.source === "composition") visit(item.composition);
        }
      }
      for (const bus of comp.audio.buses) {
        collectProcessRefs(bus.processes, paramRefs, assetPaths);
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
    const track = composition?.picture.tracks.find(entry => entry.items.some(item => item.id === target.item));
    const item = track?.items.find(entry => entry.id === target.item);
    const componentItem = item?.kind === "present" && item.source === "component" ? item : undefined;
    const paramRefs = new Set<string>();
    const assetPaths = new Set<string>();
    if (componentItem !== undefined) {
      if (componentItem.parameterRefs !== undefined) {
        for (const ref of componentItem.parameterRefs) paramRefs.add(ref);
      }
      collectAssetRefs(componentItem.assets, assetPaths);
    }
    return createHash("sha256").update(canonicalJson([
      "component",
      project.id,
      project.editRate,
      files,
      target,
      track?.role ?? null,
      componentItem === undefined ? null : componentPreviewItemSlice(componentItem),
      collectReferencedParameterRecords(project, paramRefs),
      referencedAssetVersions(catalog, assetPaths, "picture"),
    ])).digest("hex");
  }
  const graph = collectScopedCompositionGraph(project, target.composition, medium);
  return createHash("sha256").update(canonicalJson([
    `composition:${medium}`,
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
    readonly media: boolean; readonly renderedPicture: boolean; readonly renderedAudio: boolean; readonly fileGeneration: number;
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
  for (const track of composition.picture.tracks) {
    const pictureMediaRole = acceptsNleMediaTrackRole(track.role);
    const visualComponentRole = isNleVisualComponentTrackRole(track.role);
    if (!pictureMediaRole && !visualComponentRole) continue;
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
        if (!options.renderedPicture || !visualComponentRole) continue;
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
            media, ...clock, ...(entry.audioVersion === undefined ? {} : { version: entry.audioVersion }),
          },
        }]);
      }
    }
  }
  return Object.fromEntries(result);
}
