import { createHash } from "node:crypto";
import type { ProjectMediaCatalog } from "@hypit/media/asset/service";
import { acceptsNleMediaTrackRole, isNleVisualComponentTrackRole, nleCompositionSourceMap, nleItemEnd, nleTimeMappingRequiredDuration, resolveNleCompositionSignals, selectNleCompositionOutputs,
  type NleComposition, type NlePresentItem, type NleProject } from "../index.js";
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

/** Snapshot freshness. Sample reuse is decided using the compiled program. */
export function renderedPreviewVersion(revision: number, generation: number, files: number, target: NleStudioRenderedPictureTarget): string {
  return createHash("sha256").update(JSON.stringify([revision, generation, files, target])).digest("hex");
}

export function timelinePreviewSources(
  project: NleProject,
  composition: NleComposition,
  catalog: ProjectMediaCatalog,
  options: {
    readonly media: boolean; readonly renderedPicture: boolean; readonly renderedAudio: boolean; readonly revision: number; readonly fileGeneration: number;
  },
): Readonly<Record<string, NleStudioTimelinePreview>> {
  const entries = new Map(catalog.entries.map(entry => [entry.reference.path, entry]));
  const children = new Map(project.compositions.map(child => [child.id, child]));
  const versions = new Map<string, string>();
  const audioOutputs = new Map<string, boolean>();
  const hasAudio = (child: NleComposition): boolean => {
    const cached = audioOutputs.get(child.id);
    if (cached !== undefined) return cached;
    const { audioOrder, located } = selectNleCompositionOutputs(project, child, { audio: true, picture: false });
    const audible = audioOrder.some(id => {
      const { item } = located.get(id)!;
      return item.kind !== "present" || item.source !== "composition" || hasAudio(children.get(item.composition)!)
        || item.audio?.processes?.some(process => process.enabled) === true;
    });
    audioOutputs.set(child.id, audible);
    return audible;
  };
  const result: [string, NleStudioTimelinePreview][] = [];
  for (const track of composition.tracks) {
    const pictureMediaRole = acceptsNleMediaTrackRole(track.role);
    const visualComponentRole = isNleVisualComponentTrackRole(track.role);
    if (!pictureMediaRole && !visualComponentRole && track.role !== "audio") continue;
    for (const item of track.items) {
      if (item.kind !== "present") continue;
      if (item.source === "composition") {
        const child = children.get(item.composition)!;
        const { programmeEnd, sourceEnd } = resolveNleCompositionSignals(project, child);
        if (programmeEnd.ticks === "0") continue;
        const target = { kind: "composition", composition: child.id } as const;
        const version = versions.get(child.id) ?? renderedPreviewVersion(options.revision, catalog.generation, options.fileGeneration, target);
        versions.set(child.id, version);
        const clock = { duration: sourceEnd, sourceTime: sourceClock(item, sourceEnd) };
        const picture = options.renderedPicture && item.picture !== undefined
          ? { target, version, ...clock, displayAspectRatio: child.canvas.width / child.canvas.height } : undefined;
        const audio = options.renderedAudio && item.audio !== undefined && hasAudio(child)
          ? { target, version, ...clock } : undefined;
        if (picture !== undefined || audio !== undefined) result.push([item.id, {
          start: item.start,
          ...(picture === undefined ? {} : { picture }), ...(audio === undefined ? {} : { audio }),
        }]);
        continue;
      }
      if (item.source === "component" && options.renderedPicture && visualComponentRole && item.picture !== undefined) {
        const target = { kind: "component", composition: composition.id, item: item.id } as const;
        result.push([item.id, { start: item.start, picture: { target,
          version: renderedPreviewVersion(options.revision, catalog.generation, options.fileGeneration, target),
          range: { start: item.start, end: nleItemEnd(item) } } }]);
        continue;
      }
      if (!options.media || !("asset" in item)) continue;
      const media = item.asset.path;
      const entry = entries.get(media);
      if (entry?.state !== "available" || entry.family === undefined) continue;
      const { picture, duration } = entry;
      const clock = duration === undefined ? undefined : { duration, sourceTime: sourceClock(item, duration) };
      const picturePreview = item.picture !== undefined && picture !== undefined && (picture.kind === "constant" || clock !== undefined)
        ? { media, displayAspectRatio: picture.displayAspectRatio,
          ...(picture.version === undefined ? {} : { version: picture.version }),
          ...(picture.kind === "constant" ? {} : clock) }
        : undefined;
      const audioPreview = item.audio !== undefined && entry.audio && clock !== undefined ? {
        media, ...clock, ...(entry.audioVersion === undefined ? {} : { version: entry.audioVersion }),
      } : undefined;
      if (picturePreview !== undefined || audioPreview !== undefined) result.push([item.id, {
        start: item.start,
        ...(picturePreview === undefined ? {} : { picture: picturePreview }),
        ...(audioPreview === undefined ? {} : { audio: audioPreview }),
      }]);
    }
  }
  return Object.fromEntries(result);
}
