import { mediaPictureExtent } from "@hypit/media";
import type { NlePictureSelection } from "./picture-demand.js";
import { invertSpatialMap, sealLocalSpatialDomain, sealSpatialMap, type LocalSpatialDomain, type SpatialMap } from "./spatial.js";
import type {
  CompilationGraph,
  NlePicturePlacementPart,
  NleTransitionPictureEdgeRoom,
  PictureNode,
  PictureOccurrence,
  PictureRead,
  ResolvedSource,
} from "./types.js";
import type {
  HtmlPictureAnimatedTrack,
  HtmlPicturePointProjection3d,
  HtmlPictureReconstruction,
} from "@hypit/picture-program";
import type {
  NlePictureInputPortSpec,
  NleProcessRenderContext,
  NleResolvedPictureInputInfo,
} from "../render-contribution.js";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  composeTemporalMaps,
  exactTemporalZero,
  preimageTemporalMapRegions,
  sealTemporalMap,
  sliceTemporalMapPieces,
  subtractExactTemporalValues,
  temporalRangeRegionSet,
  type ExactTemporalValue,
  type LocalTemporalDomain,
  type TemporalMap,
  type TemporalRange,
} from "@hypit/temporal/algebra";
import {
  DEFAULT_NLE_CAMERA_FAR,
  DEFAULT_NLE_CAMERA_NEAR,
  DEFAULT_NLE_PERSPECTIVE,
  assertIdentity,
  bakeCompiledNleNumberTrack,
  compileNleAnimatedTrack,
  cropNlePictureSource,
  defaultNleCameraFov,
  findNleComposition,
  fitNlePictureContent,
  isNlePictureSpace,
  isNlePictureStack,
  nleItemEnd,
  nlePicturePlacement,
  nleProcessControlDuration,
  normalizeNleCameraTransform,
  normalizeNlePictureFrame,
  normalizeNlePictureTransform,
  normalizeNleRigTransform,
  normalizeNleStackTransform,
  projectNleTime,
  resolveNlePictureMotionBlur,
  resolveNleProcess,
  resolveNleProcessTime,
} from "../../index.js";
import type {
  CompiledNleAnimatedTrack,
  NleAnimatedTrack,
  NleAnimationCompileContext,
  NleAnimationMap,
  NleAssetReference,
  NleAudioItem,
  NleAudioProcess,
  NleCanvas,
  NleComposition,
  NleCompositionOutputs,
  NleKeyframeAnimatedTrack,
  NleNonIsolatedPictureStack,
  NlePictureColorSpace,
  NlePictureFrame,
  NlePictureInputs,
  NlePictureItem,
  NlePictureLayer,
  NlePictureMotionBlur,
  NlePicturePresentItem,
  NlePictureProcess,
  NlePictureSpace,
  NlePictureStack,
  NlePictureTrack,
  NlePointProjection3dTrack,
  NleProject,
  NleTimeMapping,
} from "../../index.js";
import type { NleRenderResolver } from "./resolve.js";

export type LowerCompositionFn = (
  project: NleProject,
  composition: NleComposition,
  host: NleRenderResolver,
  outputs: NleCompositionOutputs,
  children: Map<string, CompilationGraph>,
  record?: RecordPictureItemLowering,
  selection?: NlePictureSelection,
  asChild?: boolean,
) => CompilationGraph;

export function shutterTemporalProgram(motionBlur: NlePictureMotionBlur) {
  const { shutterAngle, anchor } = resolveNlePictureMotionBlur(motionBlur);
  return {
    semantics: "shutter" as const,
    shutterAngle,
    ...(anchor === "centered" ? {} : { anchor }),
  };
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export const exactSeconds = (value: ExactTemporalValue): number =>
  (Number(BigInt(value.ticks)) * value.timeBase.numerator) / value.timeBase.denominator;


export function compileAnimationMap(
  animations: NleAnimationMap | undefined,
  scopeDuration: ExactTemporalValue,
  animContext?: NleAnimationCompileContext,
  options?: { readonly audioScopeStartSeconds?: number },
): Readonly<Record<string, CompiledNleAnimatedTrack>> | undefined {
  if (animations === undefined) return undefined;
  const entries = Object.entries(animations).filter((entry): entry is [string, NleAnimatedTrack] => entry[1] !== undefined);
  if (entries.length === 0) return undefined;
  const result: Record<string, CompiledNleAnimatedTrack> = {};
  for (const [path, track] of entries) {
    const compiled = compileNleAnimatedTrack(track, scopeDuration, 0, animContext);
    if (options?.audioScopeStartSeconds !== undefined && compiled.type === "number" && compiled.control === "comp") {
      result[path] = bakeCompiledNleNumberTrack(compiled as CompiledNleAnimatedTrack<number>, -options.audioScopeStartSeconds);
    } else {
      result[path] = compiled;
    }
  }
  return result;
}

export function mergeAnimatedControlNames(
  declared: readonly string[] | undefined,
  animatedParams: Readonly<Record<string, HtmlPictureAnimatedTrack>> | undefined,
): readonly string[] | undefined {
  if (animatedParams === undefined || Object.keys(animatedParams).length === 0) return declared;
  const names = new Set(declared ?? []);
  for (const track of Object.values(animatedParams)) {
    names.add(track.control ?? "time");
  }
  return [...names];
}

export function bindScopeAnimatedControls(
  id: string,
  animatedParams: Readonly<Record<string, HtmlPictureAnimatedTrack>> | undefined,
  start: ExactTemporalValue,
  duration: ExactTemporalValue,
  parent: LocalTemporalDomain,
  itemClock?: TemporalMap,
  compScope?: { readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue },
): Readonly<Record<string, TemporalMap>> | undefined {
  const names = mergeAnimatedControlNames(undefined, animatedParams);
  if (names === undefined || names.length === 0) return undefined;
  const mapping = resolveNleProcessTime(undefined, duration);
  const compMapping = resolveNleProcessTime(undefined, parent.duration);
  return Object.fromEntries(names.map(name => {
    if (name === "comp") {
      if (compScope !== undefined) {
        const control: LocalTemporalDomain = { id: `${id}:comp`, duration: compScope.duration };
        return [name, sealTemporalMap({ stages: [{
          target: parent,
          source: control,
          pieces: [{
            target: { start: exactTemporalZero(), end: parent.duration },
            sourceAtStart: compScope.start,
            rate: { numerator: 1, denominator: 1 },
          }],
        }] })];
      }
      const control: LocalTemporalDomain = { id: `${id}:comp`, duration: parent.duration };
      return [name, operatorControlMapping(compMapping, exactTemporalZero(), parent, control)];
    }
    const control: LocalTemporalDomain = { id: `${id}:${name}`, duration };
    const mapped = itemClock === undefined
      ? operatorControlMapping(mapping, start, parent, control)
      : composeTemporalMaps(itemClock, sealTemporalMap({ stages: [{
        target: itemClock.stages[0]!.source, source: control, pieces: mapping.pieces,
      }] }));
    return [name, mapped];
  }));
}

export type CompiledRigItemData = {
  readonly start: number;
  readonly end: number;
  readonly prefix: string;
  readonly hasPosition: boolean;
  readonly hasScale: boolean;
  readonly autoOrient: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly scaleZ: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly parent?: string;
};

export function compileRigChain(
  composition: NleComposition,
  rootRigIds: readonly string[],
  animContext?: NleAnimationCompileContext,
): {
  readonly rigs: Readonly<Record<string, readonly CompiledRigItemData[]>>;
  readonly animatedParams: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
} {
  const byId = new Map((composition.picture.rigs ?? []).map(rig => [rig.id, rig] as const));
  const rigs: Record<string, CompiledRigItemData[]> = {};
  const animatedParams: Record<string, HtmlPictureAnimatedTrack> = {};
  let rigCounter = 0;

  const visit = (rigId: string): void => {
    if (Object.hasOwn(rigs, rigId)) return;
    const track = byId.get(rigId);
    if (track === undefined || !track.enabled) {
      rigs[rigId] = [];
      return;
    }
    const rigIndex = rigCounter++;
    const compiledItems: CompiledRigItemData[] = [];
    rigs[rigId] = compiledItems;
    const ordered = track.items
      .filter(item => item.enabled)
      .toSorted((left, right) => compareExactTemporalValues(left.start, right.start));
    for (let i = 0; i < ordered.length; i++) {
      const xf = ordered[i]!;
      const t = normalizeNleRigTransform(xf.transform);
      const startSec = exactSeconds(xf.start);
      const endSec = exactSeconds(nleItemEnd(xf));
      const prefix = `r_${rigIndex}_${i}_`;
      const anims = xf.animations;
      if (anims !== undefined) {
        for (const [prop, animTrack] of Object.entries(anims)) {
          if (animTrack === undefined) continue;
          animatedParams[`${prefix}${prop}`] = {
            ...compileNleAnimatedTrack(animTrack, xf.duration, startSec, animContext),
            control: "comp",
          };
        }
      }
      compiledItems.push({
        start: startSec,
        end: endSec,
        prefix,
        hasPosition: anims?.position !== undefined,
        hasScale: anims?.scale !== undefined,
        autoOrient: anims?.position?.autoOrient === true,
        x: t.x,
        y: t.y,
        z: t.z ?? 0,
        scaleX: t.scaleX ?? 1,
        scaleY: t.scaleY ?? 1,
        scaleZ: t.scaleZ ?? 1,
        rotationX: t.rotationX ?? 0,
        rotationY: t.rotationY ?? 0,
        rotationZ: t.rotationZ ?? 0,
        anchorX: t.anchorX ?? 0,
        anchorY: t.anchorY ?? 0,
        ...(t.parent === undefined ? {} : { parent: t.parent }),
      });
      if (t.parent !== undefined) visit(t.parent);
    }
  };
  for (const id of rootRigIds) visit(id);
  return { rigs, animatedParams };
}

export type CompiledStackTransformData = {
  readonly prefix: string;
  readonly hasPosition: boolean;
  readonly hasScale: boolean;
  readonly autoOrient: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly scaleZ: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly perspective: number;
  readonly parent?: string;
};

export function hasStackTransform(stack: NlePictureStack): boolean {
  const anims = stack.animations as Readonly<Record<string, unknown>> | undefined;
  if (anims !== undefined) {
    for (const key of Object.keys(anims)) {
      if (key !== "opacity" && anims[key] !== undefined) return true;
    }
  }
  const t = stack.transform;
  if (t === undefined) return false;
  return (t.x ?? 0) !== 0 || (t.y ?? 0) !== 0 || (t.z ?? 0) !== 0
    || (t.scaleX ?? 1) !== 1 || (t.scaleY ?? 1) !== 1 || (t.scaleZ ?? 1) !== 1
    || (t.rotationX ?? 0) !== 0 || (t.rotationY ?? 0) !== 0 || (t.rotationZ ?? 0) !== 0
    || t.parent !== undefined;
}

export function compileStackTransformChain(
  stacks: readonly NlePictureStack[],
  duration: ExactTemporalValue,
  prefixBase = "s_",
  animContext?: NleAnimationCompileContext,
): {
  readonly stacks: readonly CompiledStackTransformData[];
  readonly animatedParams: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
  readonly parentRigs: readonly string[];
} {
  const compiled: CompiledStackTransformData[] = [];
  const animatedParams: Record<string, HtmlPictureAnimatedTrack> = {};
  const parentRigs: string[] = [];
  for (let i = 0; i < stacks.length; i++) {
    const stk = stacks[i]!;
    const prefix = `${prefixBase}${i}_`;
    const transform = normalizeNleStackTransform(stk.transform);
    const anims = stk.animations as Readonly<Record<string, import("../../index.js").NleAnimatedTrack | undefined>> | undefined;
    if (anims !== undefined) {
      for (const [prop, animTrack] of Object.entries(anims)) {
        if (animTrack === undefined || prop === "opacity") continue;
        animatedParams[`${prefix}${prop}`] = {
          ...compileNleAnimatedTrack(animTrack, duration, 0, animContext),
          control: "comp",
        };
      }
    }
    if (transform?.parent !== undefined) parentRigs.push(transform.parent);
    compiled.push({
      prefix,
      hasPosition: anims?.position !== undefined,
      hasScale: anims?.scale !== undefined,
      autoOrient: (anims?.position as { readonly autoOrient?: boolean } | undefined)?.autoOrient === true,
      x: transform?.x ?? 0,
      y: transform?.y ?? 0,
      z: transform?.z ?? 0,
      scaleX: transform?.scaleX ?? 1,
      scaleY: transform?.scaleY ?? 1,
      scaleZ: transform?.scaleZ ?? 1,
      rotationX: transform?.rotationX ?? 0,
      rotationY: transform?.rotationY ?? 0,
      rotationZ: transform?.rotationZ ?? 0,
      anchorX: transform?.anchorX ?? 0,
      anchorY: transform?.anchorY ?? 0,
      perspective: transform?.perspective ?? DEFAULT_NLE_PERSPECTIVE,
      ...(transform?.parent === undefined ? {} : { parent: transform.parent }),
    });
  }
  return { stacks: compiled, animatedParams, parentRigs };
}

export function findSpaceWithOuterStacks(
  layers: readonly NlePictureLayer[],
  spaceId: string,
  ancestors: readonly NleNonIsolatedPictureStack[] = [],
): { readonly space: NlePictureSpace; readonly outerStacks: readonly NleNonIsolatedPictureStack[] } | undefined {
  for (const layer of layers) {
    if (isNlePictureSpace(layer)) {
      if (layer.id === spaceId) return { space: layer, outerStacks: ancestors };
    } else if (isNlePictureStack(layer)) {
      const nextAncestors = layer.isolate ? [] : [layer, ...ancestors];
      const found = findSpaceWithOuterStacks(layer.tracks, spaceId, nextAncestors);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

export function createCompositionAnimationContext(
  composition: NleComposition,
  compDuration: ExactTemporalValue,
): NleAnimationCompileContext {
  const valsById = new Map<string, NleKeyframeAnimatedTrack>(
    (composition.values ?? []).map(val => [val.id, val.track] as const),
  );
  const ctx: NleAnimationCompileContext = {
    compDuration,
    resolveVal: (id) => valsById.get(id),
    resolveProject3d: (track: NlePointProjection3dTrack): HtmlPicturePointProjection3d => {
      const located = findSpaceWithOuterStacks(composition.picture.tracks, track.projectSpace);
      assert(located !== undefined, `Unknown Picture Space "${track.projectSpace}" for 3D point projection.`);
      const { space, outerStacks } = located;
      const projAnimParams: Record<string, HtmlPictureAnimatedTrack> = {};
      const rigRoots: string[] = [];
      const defaultFov = defaultNleCameraFov(composition.picture.canvas.height);
      const cameraShots: Record<string, unknown>[] = [];
      if (space.camera !== undefined && space.camera.enabled) {
        const orderedShots = space.camera.items
          .filter(shot => shot.enabled)
          .toSorted((a, b) => compareExactTemporalValues(a.start, b.start));
        for (let i = 0; i < orderedShots.length; i++) {
          const shot = orderedShots[i]!;
          const c = normalizeNleCameraTransform(shot.camera);
          const startSec = exactSeconds(shot.start);
          const endSec = exactSeconds(nleItemEnd(shot));
          const prefix = `cam_${i}_`;
          const anims = shot.animations;
          if (anims !== undefined) {
            for (const [prop, animTrack] of Object.entries(anims)) {
              if (animTrack === undefined) continue;
              projAnimParams[`${prefix}${prop}`] = {
                ...compileNleAnimatedTrack(animTrack, shot.duration, startSec, ctx),
                control: "comp",
              };
            }
          }
          if (c.parent !== undefined) rigRoots.push(c.parent);
          const hasLookAt = c.targetX !== undefined || c.targetY !== undefined || c.targetZ !== undefined
            || anims?.target !== undefined || anims?.targetX !== undefined || anims?.targetY !== undefined || anims?.targetZ !== undefined;
          cameraShots.push({
            prefix,
            start: startSec,
            end: endSec,
            hasPosition: anims?.position !== undefined,
            hasTarget: anims?.target !== undefined,
            hasLookAt,
            x: c.x,
            y: c.y,
            z: c.z,
            targetX: c.targetX ?? composition.picture.canvas.width * 0.5,
            targetY: c.targetY ?? composition.picture.canvas.height * 0.5,
            targetZ: c.targetZ ?? 0,
            fov: c.fov ?? defaultFov,
            near: c.near ?? DEFAULT_NLE_CAMERA_NEAR,
            far: c.far ?? DEFAULT_NLE_CAMERA_FAR,
            roll: c.roll ?? 0,
            rotationX: c.rotationX ?? 0,
            rotationY: c.rotationY ?? 0,
            rotationZ: c.rotationZ ?? 0,
            ...(c.parent === undefined ? {} : { parent: c.parent }),
          });
        }
      }

      let target: HtmlPicturePointProjection3d["target"];
      if (track.projectRig !== undefined) {
        rigRoots.push(track.projectRig);
        target = { kind: "rig", rig: track.projectRig };
      } else {
        let foundItem: NlePicturePresentItem | undefined;
        for (const childTrack of space.tracks) {
          for (const candidate of childTrack.items) {
            if (candidate.kind === "present" && candidate.id === track.projectTarget) {
              foundItem = candidate;
              break;
            }
          }
          if (foundItem !== undefined) break;
        }
        assert(foundItem !== undefined,
          `Unknown 3D projection target "${track.projectTarget}" inside Space "${track.projectSpace}".`);
        const frame = normalizeNlePictureFrame(foundItem.picture.frame);
        const transform = normalizeNlePictureTransform(foundItem.picture.transform);
        const startSec = exactSeconds(foundItem.start);
        const prefix = "tgt_";
        const anims = foundItem.picture.animations;
        if (anims !== undefined) {
          for (const [prop, animTrack] of Object.entries(anims)) {
            if (animTrack === undefined) continue;
            projAnimParams[`${prefix}${prop}`] = {
              ...compileNleAnimatedTrack(animTrack, foundItem.duration, startSec, ctx),
              control: "comp",
            };
          }
        }
        if (transform?.parent !== undefined) rigRoots.push(transform.parent);
        target = {
          kind: "surface",
          spec: {
            prefix,
            hasPosition: anims?.position !== undefined,
            hasSize: anims?.size !== undefined,
            hasAnchor: anims?.anchor !== undefined,
            hasScale: anims?.scale !== undefined,
            autoOrient: anims?.position?.autoOrient === true,
            x: transform?.x ?? 0,
            y: transform?.y ?? 0,
            z: transform?.z ?? 0,
            width: frame.width,
            height: frame.height,
            scaleX: transform?.scaleX ?? 1,
            scaleY: transform?.scaleY ?? 1,
            rotationX: transform?.rotationX ?? 0,
            rotationY: transform?.rotationY ?? 0,
            rotationZ: transform?.rotationZ ?? 0,
            mirrored: transform?.mirrored === true,
            anchorX: transform?.anchorX ?? 0.5,
            anchorY: transform?.anchorY ?? 0.5,
            ...(transform?.parent === undefined ? {} : { parentRig: transform.parent }),
          },
        };
      }

      const activeOuterStacks = outerStacks.filter(hasStackTransform);
      const outerStackBundle = activeOuterStacks.length > 0
        ? compileStackTransformChain(activeOuterStacks, compDuration, "os_", ctx)
        : undefined;
      if (outerStackBundle !== undefined) {
        Object.assign(projAnimParams, outerStackBundle.animatedParams);
        rigRoots.push(...outerStackBundle.parentRigs);
      }
      const rigBundle = rigRoots.length > 0 ? compileRigChain(composition, rigRoots, ctx) : undefined;
      if (rigBundle !== undefined) Object.assign(projAnimParams, rigBundle.animatedParams);

      return {
        canvasW: composition.picture.canvas.width,
        canvasH: composition.picture.canvas.height,
        canvasCx: composition.picture.canvas.width * 0.5,
        canvasCy: composition.picture.canvas.height * 0.5,
        compDuration: exactSeconds(compDuration),
        defaultPersp: DEFAULT_NLE_PERSPECTIVE,
        defaultFov,
        defaultNear: DEFAULT_NLE_CAMERA_NEAR,
        defaultFar: DEFAULT_NLE_CAMERA_FAR,
        cameraShots,
        target,
        point: track.projectPoint ?? [0, 0, 0],
        ...(rigBundle !== undefined ? { rigs: rigBundle.rigs } : {}),
        ...(outerStackBundle !== undefined && outerStackBundle.stacks.length > 0 ? { outerStacks: outerStackBundle.stacks } : {}),
        ...(Object.keys(projAnimParams).length > 0 ? { animatedParams: projAnimParams } : {}),
      };
    },
  };
  return ctx;
}

export function programmeSpace(composition: NleComposition): LocalSpatialDomain {
  return sealLocalSpatialDomain({
    id: `${composition.id}:picture-space`,
    region: {
      x: 0,
      y: 0,
      width: composition.picture.canvas.width,
      height: composition.picture.canvas.height,
    },
  });
}

export function itemSpace(item: NlePicturePresentItem, frame: NlePictureFrame): LocalSpatialDomain {
  return sealLocalSpatialDomain({
    id: `${item.id}:picture-space`,
    region: { x: 0, y: 0, width: frame.width, height: frame.height },
  });
}

export function fitItemPicture(nodes: Record<string, PictureNode>, placements: Map<string, NlePicturePlacementPart>,
  item: NlePicturePresentItem,
  input: string, fitted: string, target: LocalSpatialDomain, source: LocalSpatialDomain): string {
  const frame = normalizeNlePictureFrame(item.picture.frame);
  const sampled = cropNlePictureSource(source.region, frame);
  let root = input;
  if (sampled !== source.region) {
    root = `${fitted}:source-crop`;
    nodes[root] = { kind: "crop", input, region: sampled };
  }
  const content = fitNlePictureContent(frame, sampled);
  const xx = sampled.width / content.width;
  const yy = sampled.height / content.height;
  const mapping = sealSpatialMap({
    target,
    source,
    transform: {
      kind: "affine",
      xx,
      xy: 0,
      yx: 0,
      yy,
      tx: sampled.x - content.x * xx,
      ty: sampled.y - content.y * yy,
    },
  });
  nodes[fitted] = { kind: "remap", input: root, mapping };
  placements.set(fitted, { kind: "fit", item: item.id, sample: {
    ...sampled, x: sampled.x - source.region.x, y: sampled.y - source.region.y,
  } });
  if (frame.fit !== "cover") return fitted;
  const frameClip = `${fitted}:frame-clip`;
  nodes[frameClip] = { kind: "crop", input: fitted, region: target.region };
  placements.set(frameClip, { kind: "crop", item: item.id });
  return frameClip;
}

export function placementMap(
  projectDomain: LocalSpatialDomain,
  itemDomain: LocalSpatialDomain,
  item: NlePicturePresentItem,
): SpatialMap {
  const frame = normalizeNlePictureFrame(item.picture.frame);
  const transform = normalizeNlePictureTransform(item.picture.transform);
  const [xx, yx, xy, yy, tx, ty] = nlePicturePlacement(frame, transform);
  return invertSpatialMap({
    target: itemDomain,
    source: projectDomain,
    transform: { kind: "affine", xx, xy, yx, yy, tx, ty },
  });
}

export function resolveAssetResources(
  references: Readonly<Record<string, NleAssetReference>> | undefined,
  host: NleRenderResolver,
) {
  if (references === undefined) return undefined;
  const entries = Object.entries(references);
  const assets = Object.fromEntries(entries.map(([slot, ref]) => [slot, host.resolveAsset(ref)]));
  const media = Object.fromEntries(entries
    .filter(([, ref]) => ref.path.endsWith(".media.json"))
    .map(([slot, ref]) => [slot, host.resolveMedia(ref)]));
  return { media, assets };
}

export function describePictureInputs(
  project: NleProject,
  pictureInputs: NlePictureInputs | undefined,
  declaredPorts: readonly NlePictureInputPortSpec[] | undefined,
  host: NleRenderResolver,
  compositionCanvas: NleCanvas | undefined,
): Readonly<Record<string, NleResolvedPictureInputInfo>> | undefined {
  if ((pictureInputs === undefined || Object.keys(pictureInputs).length === 0)
    && (declaredPorts === undefined || declaredPorts.length === 0)) {
    return undefined;
  }
  const info: Record<string, NleResolvedPictureInputInfo> = {};
  for (const port of declaredPorts ?? []) {
    info[port.name] = { bound: false };
  }
  for (const [name, input] of Object.entries(pictureInputs ?? {})) {
    let sourceSize: NleCanvas | undefined;
    if (input.source === "signal") {
      sourceSize = compositionCanvas === undefined ? undefined : { ...compositionCanvas };
    } else if (input.source === "composition") {
      const child = findNleComposition(project, input.composition);
      sourceSize = { ...child.picture.canvas };
    } else {
      const media = host.resolveMedia(input.asset);
      const pic = media.interpretation.picture;
      if (pic !== undefined) {
        const { widthPx, heightPx } = mediaPictureExtent(pic);
        sourceSize = { width: widthPx, height: heightPx };
      }
    }
    if (sourceSize !== undefined) {
      const rect = { x: 0, y: 0, width: sourceSize.width, height: sourceSize.height };
      const cropped = cropNlePictureSource(rect, input);
      if (cropped !== rect) sourceSize = { width: cropped.width, height: cropped.height };
    }
    info[name] = {
      bound: true,
      ...(sourceSize === undefined ? {} : { sourceSize }),
    };
  }
  return info;
}


export function sourceMap(item: Pick<NlePicturePresentItem | NleAudioItem, "sourceTime">, local: LocalTemporalDomain, source: LocalTemporalDomain): TemporalMap {
  return sealTemporalMap({
    stages: [{
      target: local,
      source,
      pieces: item.sourceTime.pieces,
      ...(item.sourceTime.posterize === undefined ? {} : { posterize: item.sourceTime.posterize }),
    }],
  });
}

export function pictureRead(
  item: NlePicturePresentItem,
  domain: LocalTemporalDomain,
  picture: NonNullable<ResolvedSource["picture"]>,
  reconstruction: HtmlPictureReconstruction | undefined,
  window?: NleTimeMapping,
): PictureRead {
  if (picture.time === undefined) {
    assert(reconstruction === undefined, `NLE Item ${item.id} reconstruction requires a timed Picture.`);
    return { kind: "constant", spatialDomain: picture.spatialDomain };
  }
  return {
    kind: "signal",
    spatialDomain: picture.spatialDomain,
    mapping: window === undefined ? sourceMap(item, domain, picture.time) : sealTemporalMap({
      stages: [{
        target: domain,
        source: picture.time,
        pieces: window.pieces,
        ...(window.posterize === undefined ? {} : { posterize: window.posterize }),
      }],
    }),
    ...(reconstruction === undefined ? {} : { reconstruction }),
  };
}

export function bindControls(
  id: string,
  names: readonly string[] | undefined,
  duration: ExactTemporalValue,
  mapping: (domain: LocalTemporalDomain) => TemporalMap,
): Readonly<Record<string, TemporalMap>> {
  assert(names === undefined || (Array.isArray(names) && new Set(names).size === names.length),
    `NLE ${id} must declare distinct control names.`);
  return Object.fromEntries((names ?? []).map(name => {
    assertIdentity(name, `NLE ${id} control name`);
    return [name, mapping({ id: `${id}:${name}`, duration })];
  }));
}

export function operatorControlMapping(
  mapping: NleTimeMapping,
  start: ExactTemporalValue,
  parent: LocalTemporalDomain,
  control: LocalTemporalDomain,
) {
  const available = subtractExactTemporalValues(parent.duration, start);
  const last = mapping.pieces.at(-1);
  const pieces = last !== undefined && compareExactTemporalValues(last.target.end, available) > 0
    ? sliceTemporalMapPieces(mapping.pieces, { start: exactTemporalZero(), end: available }, projectNleTime) : mapping.pieces;
  return sealTemporalMap({ stages: [{
    target: parent,
    source: control,
    pieces: pieces.map((piece) => ({
      ...structuredClone(piece),
      target: {
        start: addExactTemporalValues(start, piece.target.start),
        end: addExactTemporalValues(start, piece.target.end),
      },
    })),
    ...(mapping.posterize === undefined ? {} : { posterize: mapping.posterize }),
  }] });
}

/** The timed owner (or active-range window) of a Process: an Item, an Adjust or a Composition-wide Audio Track/Bus. */
export type ProcessScope = {
  readonly id: string;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  /** Offset from the enclosing Item's start when activeRange narrows the Process clock window. */
  readonly localOffset?: ExactTemporalValue;
};

export type ProcessContext = NleProcessRenderContext & { readonly scope: ProcessScope };

export function processContext<T extends NlePictureProcess | NleAudioProcess>(
  project: NleProject,
  process: T,
  scope: ProcessScope,
  host: NleRenderResolver,
  animContext?: NleAnimationCompileContext,
  isAudio = false,
): { readonly resolved: T; readonly context: ProcessContext } {
  const resolved = resolveNleProcess(project, process);
  const resources = resolveAssetResources(resolved.assets, host);
  const activeRange = "activeRange" in resolved ? resolved.activeRange : undefined;
  const effectiveScope: ProcessScope = activeRange === undefined
    ? scope
    : {
        id: scope.id,
        start: addExactTemporalValues(scope.start, activeRange.start),
        duration: subtractExactTemporalValues(activeRange.end, activeRange.start),
        localOffset: activeRange.start,
      };
  const compiledAnimations = compileAnimationMap(
    resolved.animations,
    effectiveScope.duration,
    animContext,
    isAudio ? { audioScopeStartSeconds: exactSeconds(effectiveScope.start) } : undefined,
  );
  return {
    resolved,
    context: {
      parameters: resolved.parameters,
      scope: effectiveScope,
      scopeDuration: effectiveScope.duration,
      controlDuration: nleProcessControlDuration(resolved.controlTime, effectiveScope.duration),
      ...(resolved.animations === undefined ? {} : { animations: resolved.animations }),
      ...(compiledAnimations === undefined ? {} : { compiledAnimations }),
      ...(resources === undefined ? {} : { resources }),
    },
  };
}


export function limitProgrammeRange(range: TemporalRange, duration: ExactTemporalValue): TemporalRange {
  return compareExactTemporalValues(range.end, duration) > 0 ? { start: range.start, end: duration } : range;
}


export function preimageRanges(
  map: TemporalMap,
  source: LocalTemporalDomain,
  range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue },
): readonly { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue }[] {
  return preimageTemporalMapRegions(map, temporalRangeRegionSet(source, range)).regions.flatMap((region) =>
    compareExactTemporalValues(region.start.position, region.end.position) < 0
      ? [{ start: region.start.position, end: region.end.position }]
      : []);
}

export type NlePictureItemLoweringContext = {
  readonly duration: ExactTemporalValue;
  readonly domain: LocalTemporalDomain;
  readonly pictureDomain: LocalSpatialDomain;
  readonly pictureWindow: TemporalRange | undefined;
  readonly signalRoots?: ReadonlyMap<string, string>;
  readonly selection?: NlePictureSelection;
  readonly processInput?: string;
  readonly inheritedStacks?: readonly NleNonIsolatedPictureStack[];
  readonly inSpace3d?: boolean;
};

export type NlePictureItemLoweringResult = {
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly pictureNodes: Record<string, PictureNode>;
  readonly itemPictureRoots: Map<string, string>;
  readonly placements: Map<string, NlePicturePlacementPart>;
  readonly movingRoom: Map<string, Partial<Record<"start" | "end", NleTransitionPictureEdgeRoom>>>;
};

export type RecordPictureItemLowering = (
  composition: NleComposition,
  track: NlePictureTrack,
  item: NlePictureItem,
  context: NlePictureItemLoweringContext,
  value: NlePictureItemLoweringResult,
) => void;


export type PictureInputLoweringEnv = {
  readonly project: NleProject;
  readonly host: NleRenderResolver;
  readonly children: Map<string, CompilationGraph>;
  readonly pictureDomain: LocalSpatialDomain;
  readonly lowerChildComposition: LowerCompositionFn;
  readonly colorSpace?: NlePictureColorSpace;
  readonly signalRoots?: ReadonlyMap<string, string>;
  readonly record?: RecordPictureItemLowering;
  readonly selection?: NlePictureSelection;
};
