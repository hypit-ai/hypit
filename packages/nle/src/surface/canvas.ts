import { resolveNleItemTitle } from "./item-title.js";
import { findNleComposition } from "../project.js";
import type { NleEditingContext } from "./types.js";
import { cropNlePictureSource, fitNlePictureContent } from "../picture.js";
import { resolveNlePictureLayout } from "../project.js";
import type { NleItem, NleProject } from "../types.js";
import type { NleSpatialEdit } from "../spatial-authoring.js";
import { mergeNleTimelineItemObservations } from "./projection.js";
import type {
  NleCanvasAffordancePolicy,
  NleCanvasScene,
  NleCanvasSceneLayer,
  NleSpatialItemCapabilities,
  NleTimelineItemObservation,
} from "./projection-types.js";

export const allNleCanvasAffordances: NleCanvasAffordancePolicy = {
  translateFrame: true,
  resizeFrame: true,
  rotateFrame: true,
};

function source(item: Exclude<NleItem, { kind: "layout" }>): NleCanvasSceneLayer["source"] {
  return item.kind === "adjust" ? "adjust" : item.source;
}

export function resolveNleSpatialItemCapabilities(
  project: NleProject,
  editing: NleEditingContext,
): readonly NleSpatialItemCapabilities[] {
  const composition = findNleComposition(project, editing.activeComposition);
  return composition.tracks.flatMap((track) => track.items.flatMap((item) => {
    if (item.kind !== "present" || item.picture === undefined) return [];
    const timed = "item" in item.picture.layout;
    const writable = !editing.lockedTracks.has(track.id);
    const editsLayout = writable && !timed;
    return [{
      item: item.id,
      replaceLayout: editsLayout,
      translateFrame: editsLayout,
      resizeFrame: editsLayout,
      rotateFrame: editsLayout,
      setFit: editsLayout,
      setFocus: editsLayout,
      setCrop: writable,
      followLayout: writable && !timed,
      unfollowLayout: writable && timed,
    }];
  }));
}

export function assertNleSpatialEditAllowed(
  capabilities: readonly NleSpatialItemCapabilities[],
  item: string,
  edit: NleSpatialEdit,
): void {
  const capability = capabilities.find((candidate) => candidate.item === item);
  if (capability === undefined) throw new Error(`NLE Item ${item} has no spatial authoring capability.`);
  const field = {
    "layout.replace": "replaceLayout", "layout.update": "replaceLayout", "frame.transform": "replaceLayout",
    "frame.translate": "translateFrame", "frame.resize": "resizeFrame",
    "frame.rotate": "rotateFrame", "fit.set": "setFit", "focus.set": "setFocus", "crop.set": "setCrop",
    "layout.follow": "followLayout", "layout.unfollow": "unfollowLayout",
  } as const;
  const allowed = capability[field[edit.kind]];
  if (!allowed) throw new Error(`NLE Item ${item} does not allow spatial edit ${edit.kind}.`);
}

/** Project only Item-level Picture ownership; package-internal visual trees remain private. */
export function projectNleCanvas(
  project: NleProject,
  editing: NleEditingContext,
  observations: readonly NleTimelineItemObservation[] = [],
  capabilities: readonly NleSpatialItemCapabilities[] = [],
  policy: NleCanvasAffordancePolicy = { translateFrame: false, resizeFrame: false, rotateFrame: false },
): NleCanvasScene {
  const composition = findNleComposition(project, editing.activeComposition);
  const itemIds = new Set(composition.tracks.flatMap((track) => track.items.map((item) => item.id)));
  const byItem = new Map<string, NleTimelineItemObservation>();
  for (const observation of mergeNleTimelineItemObservations(observations)) {
    if (!itemIds.has(observation.item)) {
      throw new Error(
        `NLE Canvas observation references Item ${observation.item} outside active Composition ${composition.id}.`,
      );
    }
    byItem.set(observation.item, observation);
  }
  const byCapability = new Map<string, NleSpatialItemCapabilities>();
  for (const capability of capabilities) {
    if (!itemIds.has(capability.item)) {
      throw new Error(
        `NLE Canvas capability references Item ${capability.item} outside active Composition ${composition.id}.`,
      );
    }
    if (byCapability.has(capability.item)) {
      throw new Error(`NLE Canvas capabilities repeat Item ${capability.item}.`);
    }
    byCapability.set(capability.item, capability);
  }
  const layers: NleCanvasSceneLayer[] = [];
  for (const track of composition.tracks) {
    if (track.kind !== "picture") continue;
    for (const item of track.items) {
      if (item.kind === "layout") continue;
      const observation = byItem.get(item.id);
      const common = {
        id: item.id,
        track: track.id,
        title: resolveNleItemTitle(project, item, observation?.title),
        role: item.kind,
        source: source(item),
        enabled: item.enabled,
        trackPictureEnabled: track.pictureEnabled,
      } as const;
      if (item.kind === "adjust") {
        layers.push({
          ...common,
          affordances: { select: true, translate: false, resize: false, rotate: false },
        });
        continue;
      }
      if (item.picture === undefined) continue;
      if ("item" in item.picture.layout) {
        layers.push({ ...common, layoutItem: item.picture.layout.item,
          ...(item.picture.crop === undefined ? {} : { crop: item.picture.crop }),
          affordances: { select: true, translate: false, resize: false, rotate: false } });
        continue;
      }
      const layout = resolveNlePictureLayout(item.picture.layout);
      const crop = item.picture.crop;
      const extent = observation?.picture?.sourceExtent;
      const capability = byCapability.get(item.id);
      layers.push({
        ...common,
        layout,
        ...(crop === undefined ? {} : { crop }),
        ...(extent === undefined ? {} : { content: fitNlePictureContent(layout, cropNlePictureSource({ x: 0, y: 0, ...extent }, crop)) }),
        affordances: {
          select: true,
          translate: capability?.translateFrame === true && policy.translateFrame,
          rotate: capability?.rotateFrame === true && policy.rotateFrame,
          resize: capability?.resizeFrame === true && policy.resizeFrame ? {
            handles: ["n", "e", "s", "w", "nw", "ne", "se", "sw"],
            minimumWidth: 1,
            minimumHeight: 1,
            aspectRatio: layout.width / layout.height,
          } : false,
        },
      });
    }
  }
  return {
    composition: composition.id,
    canvas: structuredClone(composition.canvas),
    layers,
  };
}
