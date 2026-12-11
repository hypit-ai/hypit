import { createHash } from "node:crypto";
import type { ProjectMediaCatalog } from "@hypit/media/asset/service";
import { acceptsNleMediaTrackRole, isNleVisualComponentTrackRole, nleCompositionSourceMap, nleItemEnd, nleTimeMappingRequiredDuration, resolveNleCompositionSignals, selectNleCompositionOutputs,
  type NleComposition, type NleItem, type NleParameterRecord, type NlePresentItem, type NleProject } from "../index.js";
import { compareExactTemporalValues, type ExactTemporalValue, type TemporalMap } from "@hypit/temporal/algebra";
import type { NleStudioRenderedPictureTarget, NleStudioTimelinePreview } from "./protocol.js";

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
): readonly NleParameterRecord[] {
  if (refs.size === 0 || project.parameterRecords === undefined || project.parameterRecords.length === 0) return [];
  return project.parameterRecords.filter(record => refs.has(record.id));
}

function collectItemParameterRefs(item: NleItem, into: Set<string>): void {
  if ("parameterRefs" in item && item.parameterRefs !== undefined) {
    for (const ref of item.parameterRefs) into.add(ref);
  }
  const processes = "picture" in item ? item.picture.processes : "processes" in item ? item.processes : undefined;
  if (processes !== undefined) {
    for (const process of processes) {
      if (process.parameterRefs !== undefined) {
        for (const ref of process.parameterRefs) into.add(ref);
      }
    }
  }
}

function collectCompositionGraph(
  project: NleProject,
  rootId: string,
): { readonly compositions: readonly NleComposition[]; readonly parameterRecords: readonly NleParameterRecord[] } {
  const byId = new Map(project.compositions.map(comp => [comp.id, comp] as const));
  const visited = new Set<string>();
  const ordered: NleComposition[] = [];
  const paramRefs = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const comp = byId.get(id);
    if (comp === undefined) return;
    ordered.push(comp);
    for (const track of comp.picture.tracks) {
      for (const item of track.items) {
        collectItemParameterRefs(item, paramRefs);
        if (item.kind === "present" && item.source === "composition") visit(item.composition);
      }
    }
    for (const track of comp.audio.tracks) {
      if (track.processes !== undefined) {
        for (const process of track.processes) {
          if (process.parameterRefs !== undefined) {
            for (const ref of process.parameterRefs) paramRefs.add(ref);
          }
        }
      }
      for (const item of track.items) {
        collectItemParameterRefs(item, paramRefs);
        if (item.source === "composition") visit(item.composition);
      }
    }
    for (const transition of comp.picture.transitions) {
      if (transition.parameterRefs !== undefined) {
        for (const ref of transition.parameterRefs) paramRefs.add(ref);
      }
    }
    for (const bus of comp.audio.buses) {
      if (bus.processes !== undefined) {
        for (const process of bus.processes) {
          if (process.parameterRefs !== undefined) {
            for (const ref of process.parameterRefs) paramRefs.add(ref);
          }
        }
      }
    }
  };
  visit(rootId);
  return { compositions: ordered, parameterRecords: collectReferencedParameterRecords(project, paramRefs) };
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
  generation: number,
  files: number,
  target: NleStudioRenderedPictureTarget,
): string {
  if (target.kind === "component") {
    const composition = project.compositions.find(entry => entry.id === target.composition);
    const track = composition?.picture.tracks.find(entry => entry.items.some(item => item.id === target.item));
    const item = track?.items.find(entry => entry.id === target.item);
    const paramRefs = new Set<string>();
    if (item !== undefined) collectItemParameterRefs(item, paramRefs);
    return createHash("sha256").update(canonicalJson([
      "component",
      project.id,
      project.editRate,
      generation,
      files,
      target,
      composition?.picture.canvas ?? null,
      track?.id ?? null,
      track?.role ?? null,
      item ?? null,
      collectReferencedParameterRecords(project, paramRefs),
    ])).digest("hex");
  }
  const graph = collectCompositionGraph(project, target.composition);
  return createHash("sha256").update(canonicalJson([
    "composition",
    project.id,
    project.editRate,
    generation,
    files,
    target,
    graph.compositions,
    graph.parameterRecords,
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
  const versions = new Map<string, string>();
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
        const version = versions.get(child.id) ?? renderedPreviewVersion(project, catalog.generation, options.fileGeneration, target);
        versions.set(child.id, version);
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
          version: renderedPreviewVersion(project, catalog.generation, options.fileGeneration, target),
          range: { start: item.start, end: nleItemEnd(item) } } }]);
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
        const version = versions.get(child.id) ?? renderedPreviewVersion(project, catalog.generation, options.fileGeneration, target);
        versions.set(child.id, version);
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
