import { resolveNleItemTitle } from "./item-title.js";
import { findNleComposition } from "../project.js";
import type { NleEditingContext } from "./types.js";
import { isNlePointProjection3dTrack } from "../animated.js";
import { cropNlePictureSource, fitNlePictureContent, normalizeNlePictureFrame, normalizeNlePictureTransform, normalizeNleRotation } from "../picture.js";
import {
  isNlePictureSpace,
  isNlePictureStack,
  type NleItem,
  type NlePictureAnimations,
  type NlePictureLayer,
  type NlePicturePresentItem,
  type NlePictureTrack,
  type NleProject,
  type NleStackAnimations,
} from "../types.js";
import type { NleSpatialEdit } from "../spatial-authoring.js";
import { mergeNleTimelineItemObservations, resolveEffectiveLockedTracks } from "./projection.js";
import type {
  NleCanvasAffordancePolicy,
  NleCanvasNonLocalReason,
  NleCanvasScene,
  NleCanvasSceneLayer,
  NleSpatialItemCapabilities,
  NleTimelineItemObservation,
} from "./projection-types.js";

export const allNleCanvasAffordances: NleCanvasAffordancePolicy = {
  translatePose: true,
  resizePose: true,
  rotatePose: true,
};

function source(item: NleItem): NleCanvasSceneLayer["source"] {
  return item.kind === "adjust" ? "adjust" : item.source;
}

type CanvasTrackContext = {
  readonly track: NlePictureTrack;
  readonly effectiveEnabled: boolean;
  readonly inSpace: boolean;
  readonly hasAncestorStackTransform: boolean;
};

function hasStackSpatialTransform(animations: NleStackAnimations | undefined): boolean {
  if (animations === undefined) return false;
  return Object.keys(animations).some(key => key !== "opacity");
}

function walkCanvasTracks(
  layers: readonly NlePictureLayer[],
  parentEnabled = true,
  inSpace = false,
  hasAncestorStackTransform = false,
  out: CanvasTrackContext[] = [],
): readonly CanvasTrackContext[] {
  for (const layer of layers) {
    if (isNlePictureStack(layer)) {
      const nextStackTransform = hasAncestorStackTransform
        || layer.transform !== undefined
        || hasStackSpatialTransform(layer.animations);
      walkCanvasTracks(layer.tracks, parentEnabled && layer.enabled, inSpace, nextStackTransform, out);
    } else if (isNlePictureSpace(layer)) {
      walkCanvasTracks(layer.tracks, parentEnabled && layer.enabled, true, hasAncestorStackTransform, out);
    } else {
      out.push({
        track: layer,
        effectiveEnabled: parentEnabled && layer.enabled,
        inSpace,
        hasAncestorStackTransform,
      });
    }
  }
  return out;
}

const CANVAS_SPATIAL_ANIM_KEYS = [
  "position", "x", "y", "z",
  "size", "width", "height",
  "content", "contentX", "contentY",
  "cropLeft", "cropTop", "cropRight", "cropBottom",
  "scale", "scaleX", "scaleY",
  "anchor", "anchorX", "anchorY",
  "rotationX", "rotationY", "rotationZ", "perspective",
] as const;

function extractSpatialAnimations(animations: NlePictureAnimations | undefined): NlePictureAnimations | undefined {
  if (animations === undefined) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const key of CANVAS_SPATIAL_ANIM_KEYS) {
    const track = animations[key];
    if (track !== undefined) {
      out[key] = structuredClone(track);
      count += 1;
    }
  }
  return count > 0 ? (out as NlePictureAnimations) : undefined;
}

function resolveSpatialOverlayState(
  item: NlePicturePresentItem,
  trackCtx: Pick<CanvasTrackContext, "inSpace" | "hasAncestorStackTransform">,
): {
  readonly nonLocalReason: NleCanvasNonLocalReason | undefined;
  readonly spatialAnimations: NlePictureAnimations | undefined;
  readonly canTranslate: boolean;
  readonly canResize: boolean;
  readonly canRotate: boolean;
} {
  const anims = item.picture.animations;
  const spatialAnimations = extractSpatialAnimations(anims);
  const hasProjectSpace = spatialAnimations !== undefined
    && Object.values(spatialAnimations).some(track => track !== undefined && isNlePointProjection3dTrack(track));
  const nonLocalReason: NleCanvasNonLocalReason | undefined = trackCtx.inSpace
    ? "space"
    : item.picture.transform?.parent !== undefined
      ? "parent-rig"
      : trackCtx.hasAncestorStackTransform
        ? "stack-transform"
        : hasProjectSpace
          ? "project-space"
          : undefined;
  if (nonLocalReason !== undefined) {
    return {
      nonLocalReason,
      spatialAnimations: undefined,
      canTranslate: false,
      canResize: false,
      canRotate: false,
    };
  }
  const t = item.picture.transform;
  const positionAnimated = anims?.position !== undefined || anims?.x !== undefined || anims?.y !== undefined;
  const sizeAnimated = anims?.size !== undefined || anims?.width !== undefined || anims?.height !== undefined
    || anims?.scale !== undefined || anims?.scaleX !== undefined || anims?.scaleY !== undefined
    || anims?.anchor !== undefined || anims?.anchorX !== undefined || anims?.anchorY !== undefined;
  const rotateAnimated = anims?.rotationZ !== undefined || anims?.position?.autoOrient === true;
  const isStatic25d = (t?.z ?? 0) !== 0 || (t?.rotationX ?? 0) !== 0 || (t?.rotationY ?? 0) !== 0;
  const is25dAnimated = anims?.z !== undefined || anims?.rotationX !== undefined || anims?.rotationY !== undefined
    || anims?.perspective !== undefined || anims?.position?.type === "vec3";
  const is25d = isStatic25d || is25dAnimated;
  return {
    nonLocalReason: undefined,
    spatialAnimations,
    canTranslate: !positionAnimated && !is25d,
    canResize: !positionAnimated && !sizeAnimated && !is25d,
    canRotate: !rotateAnimated && !is25d,
  };
}

function exactSeconds(value: { readonly ticks: string; readonly timeBase: { readonly numerator: number; readonly denominator: number } }): number {
  return Number(BigInt(value.ticks)) * value.timeBase.numerator / value.timeBase.denominator;
}

export function resolveNleSpatialItemCapabilities(
  project: NleProject,
  editing: NleEditingContext,
): readonly NleSpatialItemCapabilities[] {
  const composition = findNleComposition(project, editing.activeComposition);
  const { effective: locked } = resolveEffectiveLockedTracks(composition, editing.lockedTracks);
  const mainTracks = walkCanvasTracks(composition.picture.tracks);
  const signalTracks: readonly CanvasTrackContext[] = (composition.picture.signals ?? []).map(signal => ({
    track: { kind: "picture", id: signal.id, ...(signal.name === undefined ? {} : { name: signal.name }), enabled: signal.enabled, items: signal.items },
    effectiveEnabled: signal.enabled,
    inSpace: false,
    hasAncestorStackTransform: false,
  }));
  return [...mainTracks, ...signalTracks].flatMap((trackCtx) => trackCtx.track.items.flatMap((item) => {
    if (item.kind !== "present") return [];
    const writable = !locked.has(trackCtx.track.id);
    const state = resolveSpatialOverlayState(item, trackCtx);
    return [{
      item: item.id,
      editFrame: writable,
      editTransform: writable,
      translatePose: writable && state.canTranslate,
      resizePose: writable && state.canResize,
      rotatePose: writable && state.canRotate,
      setFit: writable,
      setFocus: writable,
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
  if (edit.kind === "pose.transform") {
    const resized = edit.to.width !== edit.from.width
      || edit.to.height !== edit.from.height
      || Boolean(edit.to.mirrored) !== Boolean(edit.from.mirrored);
    const rotated = normalizeNleRotation(edit.to.rotationZ ?? 0) !== normalizeNleRotation(edit.from.rotationZ ?? 0);
    const translated = edit.to.x !== edit.from.x || edit.to.y !== edit.from.y;
    const allowed = (!resized || capability.resizePose)
      && (!rotated || capability.rotatePose)
      && (!translated || capability.translatePose)
      && (capability.translatePose || capability.resizePose || capability.rotatePose);
    if (!allowed) throw new Error(`NLE Item ${item} does not allow spatial edit ${edit.kind}.`);
    return;
  }
  const field = {
    "frame.replace": "editFrame", "frame.update": "editFrame",
    "transform.replace": "editTransform", "transform.update": "editTransform",
    "pose.translate": "translatePose", "pose.resize": "resizePose",
    "pose.rotate": "rotatePose", "fit.set": "setFit", "focus.set": "setFocus",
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
  policy: NleCanvasAffordancePolicy = { translatePose: false, resizePose: false, rotatePose: false },
): NleCanvasScene {
  const composition = findNleComposition(project, editing.activeComposition);
  const pictureTracks = walkCanvasTracks(composition.picture.tracks);
  const itemIds = new Set([
    ...pictureTracks.flatMap(({ track }) => track.items.map((item) => item.id)),
    ...(composition.picture.signals ?? []).flatMap((signal) => signal.items.map((item) => item.id)),
    ...composition.audio.tracks.flatMap((track) => track.items.map((item) => item.id)),
  ]);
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
  for (const trackCtx of pictureTracks) {
    const { track, effectiveEnabled } = trackCtx;
    for (const item of track.items) {
      const observation = byItem.get(item.id);
      const common = {
        id: item.id,
        track: track.id,
        title: resolveNleItemTitle(project, item, observation?.title),
        kind: item.kind,
        source: source(item),
        enabled: item.enabled,
        trackEnabled: effectiveEnabled,
      } as const;
      if (item.kind === "adjust") {
        layers.push({
          ...common,
          affordances: { select: true, translate: false, resize: false, rotate: false },
        });
        continue;
      }
      const frame = normalizeNlePictureFrame(item.picture.frame);
      const transform = normalizeNlePictureTransform(item.picture.transform);
      const extent = observation?.picture?.sourceExtent;
      const capability = byCapability.get(item.id);
      const overlay = resolveSpatialOverlayState(item, trackCtx);
      layers.push({
        ...common,
        frame,
        ...(transform === undefined ? {} : { transform }),
        ...(extent === undefined ? {} : { content: fitNlePictureContent(frame, cropNlePictureSource({ x: 0, y: 0, ...extent }, frame)) }),
        ...(overlay.nonLocalReason === undefined
          ? {}
          : { overlayMode: "non-local" as const, nonLocalReason: overlay.nonLocalReason }),
        ...(overlay.spatialAnimations === undefined
          ? {}
          : {
              startSeconds: exactSeconds(item.start),
              durationSeconds: exactSeconds(item.duration),
              spatialAnimations: overlay.spatialAnimations,
            }),
        affordances: {
          select: true,
          translate: overlay.nonLocalReason === undefined && overlay.canTranslate && capability?.translatePose === true && policy.translatePose,
          rotate: overlay.nonLocalReason === undefined && overlay.canRotate && capability?.rotatePose === true && policy.rotatePose,
          resize: overlay.nonLocalReason === undefined && overlay.canResize && capability?.resizePose === true && policy.resizePose ? {
            handles: ["n", "e", "s", "w", "nw", "ne", "se", "sw"],
            minimumWidth: 1,
            minimumHeight: 1,
            aspectRatio: frame.width / frame.height,
          } : false,
        },
      });
    }
  }
  return {
    composition: composition.id,
    canvas: structuredClone(composition.picture.canvas),
    layers,
    ...(composition.values !== undefined && composition.values.length > 0
      ? { values: structuredClone(composition.values) }
      : {}),
  };
}
