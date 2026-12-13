import type { NlePictureSelection } from "./picture-demand.js";
import { pictureItemClock, selectItemPictureSource } from "./transition-picture-time.js";
import { resolvedMediaSource } from "./media.js";
import { sealCompilationGraph } from "./program.js";
import { invertSpatialMap, sealLocalSpatialDomain, sealSpatialMap, type LocalSpatialDomain, type SpatialMap } from "./spatial.js";
import type {
  AudioGraph,
  AudioNode,
  AudioOccurrence,
  CompilationGraph,
  NlePicturePlacementPart,
  NleTransitionPictureEdgeRoom,
  PictureGraph,
  PictureNode,
  PictureOccurrence,
  PictureRead,
  ResolvedSource,
} from "./types.js";
import type { AudioAutomationTrack } from "@hypit/picture-program/audio";
import {
  PICTURE_GAUSSIAN_BLUR,
  gaussianBlurDownsampleScale,
  gaussianBlurSupportRadius,
  isHtmlCanvasVisual,
  isHtmlShaderVisual,
  type HtmlPictureAnimatedTrack,
  type HtmlPicturePathMaskProgram,
  type HtmlPictureReconstruction,
} from "@hypit/picture-program";
import { isNleComponentScene, type NleComponentScene, type NlePictureMediaInput } from "../render-contribution.js";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  composeTemporalMaps,
  evaluateTemporalMap,
  exactTemporalRational,
  exactTemporalZero,
  isAffineTemporalMapPiece,
  preimageTemporalMapRegions,
  scaleExactTemporalValue,
  sealLocalTemporalDomain,
  sealTemporalMap,
  sliceTemporalMapPieces,
  subtractExactTemporalValues,
  temporalRangeRegionSet,
  type ExactTemporalValue,
  type LocalTemporalDomain,
  type TemporalMap,
  type TemporalMapPiece,
  type TemporalRange,
} from "@hypit/temporal/algebra";
import {
  compileNleAnimatedTrack,
  computeNleNumberTrackBounds,
  cropNlePictureSource,
  fitNlePictureContent,
  assertIdentity,
  assertNleProject,
  findNleComposition,
  selectNleCompositionOutputs,
  nleItemEnd,
  nleCompositionSourceMap,
  nleVisibleCompositionTime,
  nleLinearTimeMapping,
  nlePicturePlacement,
  nleTransitionWindow,
  nleTimeMappingRequiredDuration,
  resolveNlePictureLayout,
  resolveNleComponentItem,
  resolveNleProcess,
  resolveNleTransition,
  nleProcessControlDuration,
  projectNleTime,
  resolveNleProcessTime,
  defaultNleAudioBusId,
} from "../../index.js";
import type {
  NleAdjustItem,
  NleAnimationMap,
  NleAssetReference,
  NleAudioCrossfade,
  NleAudioItem,
  NleAudioProcess,
  NleComponentItem,
  NleComposition,
  NleCompositionOutputs,
  NleEffectMask,
  NleNumberAnimatedTrack,
  NleOperatorAdjustItem,
  NlePictureItem,
  NlePictureLayout,
  NlePicturePresentItem,
  NlePictureProcess,
  NlePictureTrack,
  NlePictureTransition,
  NleProcessControlTime,
  NleProject,
  NleTimeMapping,
} from "../../index.js";
import type { NleProcessRenderContext } from "../render-contribution.js";
import type { NleRenderResolver } from "./resolve.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const exactSeconds = (value: ExactTemporalValue): number =>
  (Number(BigInt(value.ticks)) * value.timeBase.numerator) / value.timeBase.denominator;

function compileNleAudioAutomationTrack(
  track: NleNumberAnimatedTrack,
  scopeDuration: ExactTemporalValue,
  timeOffsetSeconds = 0,
): AudioAutomationTrack {
  const compiled = compileNleAnimatedTrack(track, scopeDuration, timeOffsetSeconds);
  return {
    ...(compiled.loop === undefined ? {} : { loop: compiled.loop }),
    keyframes: compiled.keyframes.map(kf => ({
      time: kf.t,
      value: kf.v,
      ...(kf.e === undefined ? {} : {
        easing: typeof kf.e === "string" ? kf.e : kf.e.cubicBezier,
      }),
    })),
  };
}

function applyAudioAutomation(
  nodes: Record<string, AudioNode>,
  input: string,
  id: string,
  gain: number | undefined,
  pan: number | undefined,
  animations: { readonly gain?: NleNumberAnimatedTrack; readonly pan?: NleNumberAnimatedTrack } | undefined,
  scopeDuration: ExactTemporalValue,
  timeOffsetSeconds = 0,
): string {
  const resolvedGain: number | AudioAutomationTrack | undefined = animations?.gain !== undefined
    ? compileNleAudioAutomationTrack(animations.gain, scopeDuration, timeOffsetSeconds)
    : (gain !== undefined && gain !== 1 ? gain : undefined);
  const resolvedPan: number | AudioAutomationTrack | undefined = animations?.pan !== undefined
    ? compileNleAudioAutomationTrack(animations.pan, scopeDuration, timeOffsetSeconds)
    : (pan !== undefined && pan !== 0 ? pan : undefined);
  if (resolvedGain === undefined && resolvedPan === undefined) return input;
  nodes[id] = {
    kind: "automation",
    input,
    ...(resolvedGain === undefined ? {} : { gain: resolvedGain }),
    ...(resolvedPan === undefined ? {} : { pan: resolvedPan }),
  };
  return id;
}

function mergeAnimatedControlNames(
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

function bindScopeAnimatedControls(
  id: string,
  animatedParams: Readonly<Record<string, HtmlPictureAnimatedTrack>> | undefined,
  start: ExactTemporalValue,
  duration: ExactTemporalValue,
  parent: LocalTemporalDomain,
  itemClock?: TemporalMap,
): Readonly<Record<string, TemporalMap>> | undefined {
  const names = mergeAnimatedControlNames(undefined, animatedParams);
  if (names === undefined || names.length === 0) return undefined;
  const mapping = resolveNleProcessTime(undefined, duration);
  return bindControls(id, names, duration, control => itemClock === undefined
    ? operatorControlMapping(mapping, start, parent, control)
    : composeTemporalMaps(itemClock, sealTemporalMap({ stages: [{
      target: itemClock.stages[0]!.source, source: control, pieces: mapping.pieces,
    }] })));
}

const pictureOpacityAnimationEvaluator = `return (frame) => {
  const opacity = Math.max(0, Math.min(1, context.param("opacity", frame, data.opacity)));
  return { opacity };
};`;

const pictureSpatialAnimationEvaluator = `return (frame) => {
  const b = data.base;
  const pos = data.hasPosition ? context.param("position", frame, [b.x, b.y]) : null;
  const x = pos ? pos[0] : context.param("x", frame, b.x);
  const y = pos ? pos[1] : context.param("y", frame, b.y);
  const sc = data.hasScale ? context.param("scale", frame, [b.scaleX, b.scaleY]) : null;
  const sx = Math.max(0, sc ? sc[0] : context.param("scaleX", frame, b.scaleX));
  const sy = Math.max(0, sc ? sc[1] : context.param("scaleY", frame, b.scaleY));
  let deg = context.param("rotationDegrees", frame, b.rotationDegrees);
  if (data.autoOrient) {
    const tan = context.paramTangent("position", frame);
    if (tan && (tan[0] !== 0 || tan[1] !== 0)) {
      deg += (Math.atan2(tan[1], tan[0]) * 180) / Math.PI;
    }
  }
  const opacity = Math.max(0, Math.min(1, context.param("opacity", frame, b.opacity)));
  const rad = ((deg % 360) * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const a = (b.mirrored ? -cos : cos) * sx, m_b = (b.mirrored ? -sin : sin) * sx;
  const c = -sin * sy, d = cos * sy;
  const px = b.width * b.anchorX, py = b.height * b.anchorY;
  const tx = x + px - a * px - c * py;
  const ty = y + py - m_b * px - d * py;
  return {
    transform: [a, m_b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1],
    opacity,
  };
};`;

function programmeSpace(composition: NleComposition): LocalSpatialDomain {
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

function itemSpace(item: NlePicturePresentItem, layout: NlePictureLayout): LocalSpatialDomain {
  return sealLocalSpatialDomain({
    id: `${item.id}:picture-space`,
    region: { x: 0, y: 0, width: layout.width, height: layout.height },
  });
}

function fitItemPicture(nodes: Record<string, PictureNode>, placements: Map<string, NlePicturePlacementPart>,
  item: NlePicturePresentItem,
  input: string, fitted: string, target: LocalSpatialDomain, source: LocalSpatialDomain): string {
  const { crop, layout: declaredLayout } = item.picture;
  const layout = resolveNlePictureLayout(declaredLayout);
  const sampled = cropNlePictureSource(source.region, crop);
  let root = input;
  if (sampled !== source.region) {
    root = `${fitted}:source-crop`;
    nodes[root] = { kind: "crop", input, region: sampled };
  }
  const content = fitNlePictureContent({ ...layout, x: 0, y: 0 }, sampled);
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
  if (layout.fit !== "cover") return fitted;
  const frameClip = `${fitted}:frame-clip`;
  nodes[frameClip] = { kind: "crop", input: fitted, region: target.region };
  placements.set(frameClip, { kind: "bounds", item: item.id });
  return frameClip;
}

function placementMap(
  projectDomain: LocalSpatialDomain,
  itemDomain: LocalSpatialDomain,
  item: NlePicturePresentItem,
): SpatialMap {
  const layout = resolveNlePictureLayout(item.picture.layout);
  const [xx, yx, xy, yy, tx, ty] = nlePicturePlacement(layout);
  return invertSpatialMap({
    target: itemDomain,
    source: projectDomain,
    transform: { kind: "affine", xx, xy, yx, yy, tx, ty },
  });
}

function resolveAssetResources(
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

export function resolveComponentPicture(project: NleProject, track: NlePictureTrack,
  item: NleComponentItem, host: NleRenderResolver) {
  const resources = resolveAssetResources(item.assets, host) ?? { media: {}, assets: {} };
  const bounds = host.componentDefinitions.resolve(project, item, track);
  const requested = nleTimeMappingRequiredDuration(item.sourceTime);
  const declared = item.sourceDuration;
  const requiredBase = declared !== undefined && compareExactTemporalValues(declared, requested) > 0 ? declared : requested;
  const requiredDuration = compareExactTemporalValues(requiredBase, exactTemporalZero()) > 0
    ? requiredBase : bounds.kind === "timed" && bounds.duration !== undefined ? bounds.duration : item.duration;
  const resolved = resolveNleComponentItem(project, item);
  return {
    picture: host.resolveComponent(resolved, resources),
    duration: bounds.kind === "timed" ? bounds.duration ?? requiredDuration : undefined,
  };
}

function resolvePictureItem(
  project: NleProject,
  track: NlePictureTrack,
  item: NlePicturePresentItem,
  host: NleRenderResolver,
): ResolvedSource {
  if (item.source === "media" || item.source === "media-frame") {
    const media = host.resolveMedia(item.asset);
    if (item.source === "media-frame") {
      const picture = media.interpretation.picture;
      assert(picture?.kind === "signal"
        && evaluateTemporalMap(picture.map, item.sourceTime.pieces[0]!.sourceAtStart, "after") !== undefined,
      `NLE Item ${item.id} requires a readable video sample from Media ${item.asset.path}.`);
    }
    return resolvedMediaSource(`${item.id}:source`, media, item.asset.path);
  }
  assert(item.source === "component", `NLE Item ${item.id} is not a resolvable Media or Component source.`);
  const { picture: { region, visual }, duration } = resolveComponentPicture(project, track, item, host);
  assert(region !== "intrinsic", `NLE Item ${item.id} requires a measured Picture extent.`);
  assert(!isNleComponentScene(visual), `NLE Item ${item.id} scene Component must be lowered via lowerComponentScene.`);
  return {
    content: { kind: "visual", visual },
    picture: {
      spatialDomain: { id: `${item.id}:source-space`, region },
      ...(duration === undefined ? {} : { time: { id: `${item.id}:source-time`, duration } }),
    },
  };
}

function lowerComponentSceneGraph(input: {
  readonly id: string;
  readonly region: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly scene: NleComponentScene;
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly nodes: Record<string, PictureNode>;
  readonly parent: LocalTemporalDomain;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly item: NleComponentItem;
  readonly localTime: LocalTemporalDomain;
  readonly sourceDuration: ExactTemporalValue | undefined;
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
  readonly itemClock?: TemporalMap;
  readonly window?: NleTimeMapping;
}): { readonly root: string; readonly space: LocalSpatialDomain } {
  const {
    id, region, scene, occurrences, nodes, parent, start, duration,
    item, localTime, sourceDuration, animatedParams, itemClock, window,
  } = input;
  const zero = exactTemporalZero();
  const sceneSpace = sealLocalSpatialDomain({ id: `${id}:source-space`, region });
  const layerRoots: string[] = [];
  const layerSourceTime = sourceDuration === undefined ? undefined : sealLocalTemporalDomain({ id: `${id}:scene-time`, duration: sourceDuration });
  const sceneScopeContext: ProcessContext = {
    scope: { id, start, duration },
    parameters: {},
    controlDuration: duration,
  };

  for (const layer of scene.layers) {
    const layerPrefix = `${id}:layer:${layer.id}`;
    const rect = layer.rect ?? region;
    const sameRect = rect.x === region.x && rect.y === region.y && rect.width === region.width && rect.height === region.height;
    const layerSpace = sameRect
      ? sceneSpace
      : sealLocalSpatialDomain({ id: `${layerPrefix}:space`, region: { x: 0, y: 0, width: rect.width, height: rect.height } });

    let nodeRoot: string;
    if (layer.content.kind === "media") {
      nodeRoot = lowerMediaInputNode({
        prefix: layerPrefix,
        mediaInput: {
          ...layer.content.input,
          fit: layer.fit ?? layer.content.input.fit ?? "cover",
        },
        occurrences,
        nodes,
        parent,
        start,
        duration,
        targetDomain: layerSpace,
        defaultFit: "cover",
      });
    } else if (layer.content.kind === "html") {
      const occId = `${layerPrefix}:occ`;
      const read: PictureRead = layerSourceTime === undefined || layer.content.visual.setup === undefined
        ? { kind: "constant", spatialDomain: layerSpace }
        : pictureRead(item, localTime, { spatialDomain: layerSpace, time: layerSourceTime }, undefined, window);
      occurrences[occId] = {
        id: occId,
        content: { kind: "visual", visual: layer.content.visual },
        domain: localTime,
        placement: { parent, start, active: { start: zero, end: duration } },
        picture: read,
      };
      nodeRoot = `${layerPrefix}:use`;
      const layerControls = bindScopeAnimatedControls(nodeRoot, animatedParams, start, duration, parent, itemClock);
      nodes[nodeRoot] = {
        kind: "use",
        occurrence: occId,
        ...(layerControls === undefined ? {} : { controlMappings: layerControls }),
        ...(animatedParams === undefined ? {} : { animatedParams }),
      };
    } else if (layer.content.kind === "canvas") {
      const occId = `${layerPrefix}:occ`;
      const read: PictureRead = layerSourceTime === undefined
        ? { kind: "constant", spatialDomain: layerSpace }
        : pictureRead(item, localTime, { spatialDomain: layerSpace, time: layerSourceTime }, undefined, window);
      occurrences[occId] = {
        id: occId,
        content: { kind: "visual", visual: layer.content.visual },
        domain: localTime,
        placement: { parent, start, active: { start: zero, end: duration } },
        picture: read,
      };
      const extraInputs = lowerNamedMediaInputs({
        prefix: layerPrefix,
        mediaInputs: layer.content.mediaInputs,
        occurrences,
        nodes,
        parent,
        start,
        duration,
        targetDomain: layerSpace,
      });
      if (Object.keys(extraInputs).length === 0) {
        nodeRoot = `${layerPrefix}:use`;
        const layerControls = bindScopeAnimatedControls(nodeRoot, animatedParams, start, duration, parent, itemClock);
        nodes[nodeRoot] = {
          kind: "use",
          occurrence: occId,
          ...(layerControls === undefined ? {} : { controlMappings: layerControls }),
          ...(animatedParams === undefined ? {} : { animatedParams }),
        };
      } else {
        nodeRoot = `${layerPrefix}:canvas`;
        const layerControls = bindScopeAnimatedControls(nodeRoot, animatedParams, start, duration, parent, itemClock);
        nodes[nodeRoot] = {
          kind: "canvas",
          visual: layer.content.visual,
          inputs: extraInputs,
          controlMappings: layerControls ?? {},
          ...(animatedParams === undefined ? {} : { animatedParams }),
          spatialDomain: layerSpace,
          sourceOccurrence: occId,
        };
      }
    } else {
      const occId = `${layerPrefix}:occ`;
      const read: PictureRead = layerSourceTime === undefined
        ? { kind: "constant", spatialDomain: layerSpace }
        : pictureRead(item, localTime, { spatialDomain: layerSpace, time: layerSourceTime }, undefined, window);
      occurrences[occId] = {
        id: occId,
        content: { kind: "visual", visual: layer.content.visual },
        domain: localTime,
        placement: { parent, start, active: { start: zero, end: duration } },
        picture: read,
      };
      const extraInputs = lowerNamedMediaInputs({
        prefix: layerPrefix,
        mediaInputs: layer.content.mediaInputs,
        occurrences,
        nodes,
        parent,
        start,
        duration,
        targetDomain: layerSpace,
      });
      if (Object.keys(extraInputs).length === 0) {
        nodeRoot = `${layerPrefix}:use`;
        const mergedAnim = animatedParams === undefined && layer.content.visual.shader.animatedParams === undefined
          ? undefined
          : { ...(animatedParams ?? {}), ...(layer.content.visual.shader.animatedParams ?? {}) };
        const layerControls = bindScopeAnimatedControls(nodeRoot, mergedAnim, start, duration, parent, itemClock);
        nodes[nodeRoot] = {
          kind: "use",
          occurrence: occId,
          ...(layerControls === undefined ? {} : { controlMappings: layerControls }),
          ...(animatedParams === undefined ? {} : { animatedParams }),
        };
      } else {
        nodeRoot = `${layerPrefix}:shader`;
        const mergedAnim = animatedParams === undefined && layer.content.visual.shader.animatedParams === undefined
          ? undefined
          : { ...(animatedParams ?? {}), ...(layer.content.visual.shader.animatedParams ?? {}) };
        const layerControls = bindScopeAnimatedControls(nodeRoot, mergedAnim, start, duration, parent, itemClock);
        const shader = mergedAnim === undefined
          ? layer.content.visual.shader
          : { ...layer.content.visual.shader, animatedParams: mergedAnim };
        nodes[nodeRoot] = {
          kind: "shader",
          shader,
          inputs: extraInputs,
          controlMappings: layerControls ?? {},
          spatialDomain: layerSpace,
          sourceOccurrence: occId,
          ...(layer.content.visual.dependencies === undefined ? {} : { dependencies: layer.content.visual.dependencies }),
        };
      }
    }

    for (const [procIndex, procEffect] of (layer.processes ?? []).entries()) {
      nodeRoot = pictureEffectNode(
        nodes,
        occurrences,
        nodeRoot,
        `${layerPrefix}:proc:${procIndex}`,
        procEffect as PictureEffect,
        undefined,
        sceneScopeContext,
        parent,
        layerSpace,
        itemClock,
      );
    }

    if (layer.spatial !== undefined) {
      const spatialId = `${layerPrefix}:spatial`;
      const controlNames = layer.controls ?? ["time"];
      const mapping = resolveNleProcessTime(undefined, duration);
      const controlMappings = bindControls(spatialId, controlNames, duration,
        control => itemClock === undefined
          ? operatorControlMapping(mapping, start, parent, control)
          : composeTemporalMaps(itemClock, sealTemporalMap({ stages: [{
            target: itemClock.stages[0]!.source, source: control, pieces: mapping.pieces,
          }] })));
      nodes[spatialId] = {
        kind: "spatial",
        input: nodeRoot,
        spatial: layer.spatial,
        controlMappings,
      };
      nodeRoot = spatialId;
    }

    if (!sameRect) {
      const placedId = `${layerPrefix}:place`;
      nodes[placedId] = {
        kind: "remap",
        input: nodeRoot,
        mapping: invertSpatialMap({
          target: layerSpace,
          source: sceneSpace,
          transform: { kind: "affine", xx: 1, xy: 0, yx: 0, yy: 1, tx: rect.x, ty: rect.y },
        }),
      };
      nodeRoot = placedId;
    }

    if (layer.clip === true) {
      const clipId = `${layerPrefix}:clip`;
      nodes[clipId] = { kind: "crop", input: nodeRoot, region: rect };
      nodeRoot = clipId;
    }

    if ((layer.opacity !== undefined && layer.opacity < 1) || (layer.blendMode !== undefined && layer.blendMode !== "normal")) {
      const compId = `${layerPrefix}:composite`;
      nodes[compId] = {
        kind: "composite",
        input: nodeRoot,
        ...(layer.opacity !== undefined && layer.opacity < 1 ? { opacity: layer.opacity } : {}),
        ...(layer.blendMode !== undefined && layer.blendMode !== "normal" ? { blendMode: layer.blendMode } : {}),
      };
      nodeRoot = compId;
    }

    layerRoots.push(nodeRoot);
  }

  if (layerRoots.length === 0) {
    const emptyId = `${id}:scene-empty`;
    nodes[emptyId] = { kind: "transparent", spatialDomain: sceneSpace };
    return { root: emptyId, space: sceneSpace };
  }
  if (layerRoots.length === 1) {
    return { root: layerRoots[0]!, space: sceneSpace };
  }
  const overId = `${id}:scene-over`;
  nodes[overId] = { kind: "over", inputs: layerRoots, isolate: true };
  return { root: overId, space: sceneSpace };
}

function sourceMap(item: Pick<NlePicturePresentItem | NleAudioItem, "sourceTime">, local: LocalTemporalDomain, source: LocalTemporalDomain): TemporalMap {
  return sealTemporalMap({ stages: [{ target: local, source, pieces: item.sourceTime.pieces }] });
}

function pictureRead(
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
      stages: [{ target: domain, source: picture.time, pieces: window.pieces }],
    }),
    ...(reconstruction === undefined ? {} : { reconstruction }),
  };
}

function bindControls(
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

function operatorControlMapping(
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
  }] });
}

/** The timed owner (or active-range window) of a Process: an Item, an Adjust or a Composition-wide Audio Track/Bus. */
type ProcessScope = {
  readonly id: string;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  /** Offset from the enclosing Item's start when activeRange narrows the Process clock window. */
  readonly localOffset?: ExactTemporalValue;
};

type ProcessContext = NleProcessRenderContext & { readonly scope: ProcessScope };

function processContext<T extends NlePictureProcess | NleAudioProcess | NleOperatorAdjustItem>(
  project: NleProject,
  process: T,
  scope: ProcessScope,
  host: NleRenderResolver,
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
  return {
    resolved,
    context: {
      parameters: resolved.parameters,
      scope: effectiveScope,
      scopeDuration: effectiveScope.duration,
      controlDuration: nleProcessControlDuration(resolved.controlTime, effectiveScope.duration),
      ...(resolved.animations === undefined ? {} : { animations: resolved.animations }),
      ...(resources === undefined ? {} : { resources }),
    },
  };
}

function mediaInputRate(speed: number | undefined): { readonly numerator: number; readonly denominator: number } {
  if (speed === undefined || speed === 1) return { numerator: 1, denominator: 1 };
  const denominator = 1000;
  const numerator = Math.max(1, Math.round(speed * denominator));
  return { numerator, denominator };
}

function fitPictureIntoDomain(
  nodes: Record<string, PictureNode>,
  input: string,
  fittedId: string,
  target: LocalSpatialDomain,
  source: LocalSpatialDomain,
  fit: "fill" | "contain" | "cover",
): string {
  const layout = resolveNlePictureLayout({
    x: target.region.x,
    y: target.region.y,
    width: target.region.width,
    height: target.region.height,
    fit,
  });
  const content = fitNlePictureContent(layout, source.region);
  const xx = source.region.width / content.width;
  const yy = source.region.height / content.height;
  const mapping = sealSpatialMap({
    target,
    source,
    transform: {
      kind: "affine",
      xx,
      xy: 0,
      yx: 0,
      yy,
      tx: source.region.x - content.x * xx,
      ty: source.region.y - content.y * yy,
    },
  });
  nodes[fittedId] = { kind: "remap", input, mapping };
  if (fit !== "cover") return fittedId;
  const clipped = `${fittedId}:clip`;
  nodes[clipped] = { kind: "crop", input: fittedId, region: target.region };
  return clipped;
}

function lowerMediaInputNode(input: {
  readonly prefix: string;
  readonly mediaInput: NlePictureMediaInput;
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly nodes: Record<string, PictureNode>;
  readonly parent: LocalTemporalDomain;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly targetDomain: LocalSpatialDomain;
  readonly defaultFit: "fill" | "contain" | "cover";
}): string {
  const { prefix, mediaInput, occurrences, nodes, parent, start, duration, targetDomain, defaultFit } = input;
  const source = resolvedMediaSource(`${prefix}:source`, mediaInput.media, mediaInput.assetPath);
  assert(source.picture !== undefined, `Media input ${prefix} requires a Picture stream.`);
  const zero = exactTemporalZero();
  const localTime = sealLocalTemporalDomain({ id: `${prefix}:time`, duration });
  let picture: PictureRead;
  if (source.picture.time === undefined) {
    picture = { kind: "constant", spatialDomain: source.picture.spatialDomain };
  } else {
    const srcTime = source.picture.time;
    const rawOffset = mediaInput.timing?.offset ?? zero;
    const offset = compareExactTemporalValues(rawOffset, zero) >= 0 && compareExactTemporalValues(rawOffset, srcTime.duration) < 0
      ? rawOffset : zero;
    const mode = mediaInput.timing?.mode ?? "sync";
    const rate = mode === "hold" ? { numerator: 0, denominator: 1 } : mediaInputRate(mediaInput.timing?.speed);
    let pieces: TemporalMapPiece[];
    if (mode === "loop" && compareExactTemporalValues(srcTime.duration, zero) > 0) {
      pieces = [{
        target: { start: zero, end: duration },
        sourceAtStart: offset,
        rate,
        wrap: { start: zero, end: srcTime.duration },
      }];
    } else if (mode === "hold") {
      pieces = [{
        target: { start: zero, end: duration },
        sourceAtStart: offset,
        rate,
      }];
    } else {
      const remaining = subtractExactTemporalValues(srcTime.duration, offset);
      const maxSpan = scaleExactTemporalValue(remaining, { numerator: rate.denominator, denominator: rate.numerator });
      const end = compareExactTemporalValues(maxSpan, duration) < 0 ? maxSpan : duration;
      pieces = compareExactTemporalValues(end, zero) > 0
        ? [{ target: { start: zero, end }, sourceAtStart: offset, rate }]
        : [];
    }
    picture = {
      kind: "signal",
      spatialDomain: source.picture.spatialDomain,
      mapping: sealTemporalMap({ stages: [{ target: localTime, source: srcTime, pieces }] }),
    };
  }
  const occId = `${prefix}:occ`;
  occurrences[occId] = {
    id: occId,
    content: source.content,
    domain: localTime,
    placement: { parent, start, active: { start: zero, end: duration } },
    picture,
  };
  const useId = `${prefix}:use`;
  nodes[useId] = { kind: "use", occurrence: occId };
  return fitPictureIntoDomain(nodes, useId, `${prefix}:fit`, targetDomain, source.picture.spatialDomain, mediaInput.fit ?? defaultFit);
}

function lowerNamedMediaInputs(input: {
  readonly prefix: string;
  readonly mediaInputs: Readonly<Record<string, NlePictureMediaInput>> | undefined;
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly nodes: Record<string, PictureNode>;
  readonly parent: LocalTemporalDomain;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly targetDomain: LocalSpatialDomain;
}): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, mediaInput] of Object.entries(input.mediaInputs ?? {})) {
    result[name] = lowerMediaInputNode({
      prefix: `${input.prefix}:media:${name}`,
      mediaInput,
      occurrences: input.occurrences,
      nodes: input.nodes,
      parent: input.parent,
      start: input.start,
      duration: input.duration,
      targetDomain: input.targetDomain,
      defaultFit: "fill",
    });
  }
  return result;
}

type PictureEffect = ReturnType<NleRenderResolver["resolvePictureOperator"]>;

/** Apply one resolved Picture effect whose Control clock follows `controlTime` on its scope. */
function pictureEffectNode(
  nodes: Record<string, PictureNode>,
  occurrences: Record<string, PictureOccurrence>,
  input: string,
  id: string,
  effect: PictureEffect,
  controlTime: NleProcessControlTime | undefined,
  context: ProcessContext,
  parent: LocalTemporalDomain,
  targetDomain: LocalSpatialDomain,
  itemClock?: TemporalMap,
): string {
  const controls = (names: readonly string[] | undefined) => {
    if (names === undefined || names.length === 0) return {};
    assert(Array.isArray(names) && new Set(names).size === names.length,
      `NLE ${id} must declare distinct control names.`);
    const controlMapping = resolveNleProcessTime(controlTime, context.scope.duration);
    const scopeMapping = resolveNleProcessTime(undefined, context.scope.duration);
    const offset = context.scope.localOffset;
    const shiftPieces = (pieces: readonly TemporalMapPiece[]) =>
      offset === undefined || compareExactTemporalValues(offset, exactTemporalZero()) === 0
        ? pieces
        : pieces.map(piece => ({
            ...structuredClone(piece),
            target: {
              start: addExactTemporalValues(offset, piece.target.start),
              end: addExactTemporalValues(offset, piece.target.end),
            },
          }));
    return Object.fromEntries(names.map(name => {
      assertIdentity(name, `NLE ${id} control name`);
      const isScopeClock = name === "time";
      const mapping = isScopeClock ? scopeMapping : controlMapping;
      const ctrlDuration = isScopeClock ? context.scope.duration : context.controlDuration;
      const control: LocalTemporalDomain = { id: `${id}:${name}`, duration: ctrlDuration };
      const mapped = itemClock === undefined
        ? operatorControlMapping(mapping, context.scope.start, parent, control)
        : composeTemporalMaps(itemClock, sealTemporalMap({ stages: [{
          target: itemClock.stages[0]!.source, source: control, pieces: shiftPieces(mapping.pieces),
        }] }));
      return [name, mapped];
    }));
  };
  if ("rgbTransfer" in effect) {
    const { linear, correction, lut, detail } = effect.rgbTransfer;
    if (effect.evaluate === undefined && effect.animatedParams === undefined && linear === undefined && correction === undefined && detail === undefined && (lut === undefined || lut.amount === 0)) {
      return input;
    }
    const controlNames = mergeAnimatedControlNames(effect.controls, effect.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    nodes[id] = {
      kind: "rgb-transfer",
      input,
      transfer: effect.rgbTransfer,
      ...(effect.evaluate === undefined ? {} : { evaluate: effect.evaluate }),
      ...(effect.data === undefined ? {} : { data: effect.data }),
      ...(controlMappings === undefined ? {} : { controlMappings }),
      ...(effect.animatedParams === undefined ? {} : { animatedParams: effect.animatedParams }),
    };
  } else if ("spatial" in effect) {
    nodes[id] = {
      kind: "spatial",
      input,
      spatial: effect.spatial,
      controlMappings: controls(mergeAnimatedControlNames(effect.controls, effect.spatial.animatedParams)),
    };
  } else if ("temporal" in effect) {
    nodes[id] = { kind: "temporal", input, temporal: effect.temporal };
  } else if ("pathMask" in effect) {
    const maskId = `${id}:path-mask`;
    nodes[maskId] = {
      kind: "path-mask",
      pathMask: effect.pathMask,
      controlMappings: controls(mergeAnimatedControlNames(effect.controls, effect.pathMask.animatedParams)),
      spatialDomain: targetDomain,
    };
    nodes[id] = {
      kind: "alpha-mask",
      content: input,
      matte: maskId,
      mode: "alpha",
      ...(effect.pathMask.invert ? { invert: true } : {}),
    };
  } else if ("gaussianBlur" in effect) {
    const controlNames = mergeAnimatedControlNames(effect.controls, effect.gaussianBlur.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    nodes[id] = {
      kind: "gaussian-blur",
      input,
      blur: effect.gaussianBlur,
      ...(controlMappings === undefined ? {} : { controlMappings }),
    };
  } else if ("dropShadow" in effect) {
    const controlNames = mergeAnimatedControlNames(effect.controls, effect.dropShadow.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    nodes[id] = {
      kind: "drop-shadow",
      input,
      shadow: effect.dropShadow,
      ...(controlMappings === undefined ? {} : { controlMappings }),
    };
  } else if ("border" in effect) {
    const controlNames = mergeAnimatedControlNames(effect.controls, effect.border.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    nodes[id] = {
      kind: "border",
      input,
      border: effect.border,
      ...(controlMappings === undefined ? {} : { controlMappings }),
    };
  } else if ("mediaMatte" in effect) {
    const mm = effect.mediaMatte;
    const rawMatteId = lowerMediaInputNode({
      prefix: `${id}:matte`,
      mediaInput: mm.matte,
      occurrences,
      nodes,
      parent,
      start: context.scope.start,
      duration: context.scope.duration,
      targetDomain,
      defaultFit: "fill",
    });
    const maxFeather = mm.maxFeather ?? mm.feather ?? 0;
    const controlNames = mergeAnimatedControlNames(effect.controls, mm.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    let matteId = rawMatteId;
    let mode: "alpha" | "luma" = mm.mode ?? "alpha";
    if (maxFeather > PICTURE_GAUSSIAN_BLUR.zeroEpsilon) {
      matteId = `${id}:matte-blur`;
      const blurScale = gaussianBlurDownsampleScale(maxFeather);
      nodes[matteId] = {
        kind: "gaussian-blur",
        input: rawMatteId,
        blur: {
          radius: mm.feather ?? 0,
          ...(mm.featherParam === undefined ? {} : { radiusParam: mm.featherParam }),
          channel: mode,
          edgeMode: "zero",
          ...(blurScale < 1 ? { scale: blurScale } : {}),
          ...(mm.animatedParams === undefined ? {} : { animatedParams: mm.animatedParams }),
        },
        ...(controlMappings === undefined ? {} : { controlMappings }),
      };
      mode = "alpha";
    }
    nodes[id] = {
      kind: "alpha-mask",
      content: input,
      matte: matteId,
      mode,
      ...(mm.invert ? { invert: true } : {}),
      ...(mm.opacity === undefined ? {} : { opacity: mm.opacity }),
      ...(mm.opacityParam === undefined ? {} : { opacityParam: mm.opacityParam }),
      ...(mm.opacityScale === undefined ? {} : { opacityScale: mm.opacityScale }),
      ...(controlMappings === undefined ? {} : { controlMappings }),
      ...(mm.animatedParams === undefined ? {} : { animatedParams: mm.animatedParams }),
    };
  } else if ("shader" in effect) {
    const extraInputs = lowerNamedMediaInputs({
      prefix: id,
      mediaInputs: effect.mediaInputs,
      occurrences,
      nodes,
      parent,
      start: context.scope.start,
      duration: context.scope.duration,
      targetDomain,
    });
    nodes[id] = {
      kind: "shader",
      inputs: { ...extraInputs, signal: input },
      shader: effect.shader,
      controlMappings: controls(mergeAnimatedControlNames(effect.controls, effect.shader.animatedParams)),
    };
  } else if ("canvas" in effect) {
    const extraInputs = lowerNamedMediaInputs({
      prefix: id,
      mediaInputs: effect.mediaInputs,
      occurrences,
      nodes,
      parent,
      start: context.scope.start,
      duration: context.scope.duration,
      targetDomain,
    });
    nodes[id] = {
      kind: "canvas",
      visual: effect.canvas,
      inputs: { ...extraInputs, signal: input },
      controlMappings: controls(mergeAnimatedControlNames(effect.controls, effect.animatedParams)),
      ...(effect.animatedParams === undefined ? {} : { animatedParams: effect.animatedParams }),
      spatialDomain: targetDomain,
    };
  } else {
    throw new Error(`NLE Picture effect ${id} must be a GPU effect (rgbTransfer, spatial, shader, canvas, temporal, pathMask, gaussianBlur, dropShadow, border, or mediaMatte).`);
  }
  return id;
}

const EFFECT_MASK_OPACITY_EPSILON = 1e-6;

function compileMaskAnimations(
  animations: NleAnimationMap | undefined,
  duration: ExactTemporalValue,
): Readonly<Record<string, HtmlPictureAnimatedTrack>> | undefined {
  if (animations === undefined) return undefined;
  const entries = Object.entries(animations);
  if (entries.length === 0) return undefined;
  const compiled: Record<string, HtmlPictureAnimatedTrack> = {};
  for (const [key, track] of entries) {
    compiled[key] = compileNleAnimatedTrack(track, duration);
  }
  return compiled;
}

function scopeTimeControlMapping(
  id: string,
  context: ProcessContext,
  parent: LocalTemporalDomain,
  itemClock?: TemporalMap,
): Readonly<Record<string, TemporalMap>> {
  const scopeMapping = resolveNleProcessTime(undefined, context.scope.duration);
  const offset = context.scope.localOffset;
  const pieces = offset === undefined || compareExactTemporalValues(offset, exactTemporalZero()) === 0
    ? scopeMapping.pieces
    : scopeMapping.pieces.map(piece => ({
        ...structuredClone(piece),
        target: {
          start: addExactTemporalValues(offset, piece.target.start),
          end: addExactTemporalValues(offset, piece.target.end),
        },
      }));
  const control: LocalTemporalDomain = { id: `${id}:time`, duration: context.scope.duration };
  const mapped = itemClock === undefined
    ? operatorControlMapping(scopeMapping, context.scope.start, parent, control)
    : composeTemporalMaps(itemClock, sealTemporalMap({ stages: [{
        target: itemClock.stages[0]!.source, source: control, pieces,
      }] }));
  return { time: mapped };
}

function applyEffectMask(
  nodes: Record<string, PictureNode>,
  occurrences: Record<string, PictureOccurrence>,
  input: string,
  effectApplied: string,
  id: string,
  mask: NleEffectMask,
  context: ProcessContext,
  host: NleRenderResolver,
  parent: LocalTemporalDomain,
  targetDomain: LocalSpatialDomain,
  maskRange: TemporalRange,
  itemClock?: TemporalMap,
): string {
  const animatedParams = compileMaskAnimations(mask.animations, context.scope.duration);
  const hasAnim = animatedParams !== undefined && Object.keys(animatedParams).length > 0;

  if (mask.kind === "path") {
    const feather = mask.feather ?? 0;
    const expansion = mask.expansion ?? 0;
    const opacity = mask.opacity ?? 1;
    const maxFeather = mask.animations?.feather !== undefined
      ? computeNleNumberTrackBounds(mask.animations.feather as NleNumberAnimatedTrack, context.scope.duration).max
      : feather;
    const maxExpansion = mask.animations?.expansion !== undefined
      ? computeNleNumberTrackBounds(mask.animations.expansion as NleNumberAnimatedTrack, context.scope.duration).max
      : expansion;
    const pad = Math.max(0, maxExpansion) + gaussianBlurSupportRadius(maxFeather);
    const outset = pad > 0 ? { top: pad, right: pad, bottom: pad, left: pad } : undefined;
    const shapes = mask.paths.map(entry => {
      const pathKey = `paths.${entry.id}.path`;
      const opacityKey = `paths.${entry.id}.opacity`;
      return {
        path: entry.path,
        mode: entry.mode ?? "add",
        ...(animatedParams?.[pathKey] === undefined ? {} : { pathParam: pathKey }),
        opacity: entry.opacity ?? 1,
        ...(animatedParams?.[opacityKey] === undefined ? {} : { opacityParam: opacityKey }),
        ...(entry.invert ? { invert: true } : {}),
      };
    });
    const pathMask: HtmlPicturePathMaskProgram = {
      shapes,
      ...(expansion !== 0 ? { expansion } : {}),
      ...(animatedParams?.expansion === undefined ? {} : { expansionParam: "expansion" }),
      ...(feather > 0 ? { feather } : {}),
      ...(animatedParams?.feather === undefined ? {} : { featherParam: "feather" }),
      ...(opacity !== 1 ? { opacity } : {}),
      ...(animatedParams?.opacity === undefined ? {} : { opacityParam: "opacity" }),
      ...(mask.invert ? { invert: true } : {}),
      ...(outset === undefined ? {} : { outset }),
      ...(hasAnim ? { animatedParams } : {}),
    };
    const matteId = `${id}:path-mask`;
    nodes[matteId] = {
      kind: "path-mask",
      pathMask,
      controlMappings: hasAnim ? scopeTimeControlMapping(matteId, context, parent, itemClock) : {},
      spatialDomain: targetDomain,
    };
    nodes[id] = {
      kind: "alpha-mix",
      input,
      effect: effectApplied,
      matte: matteId,
      ranges: [maskRange],
      mode: "alpha",
      ...(mask.invert ? { invert: true } : {}),
    };
    return id;
  }

  const media = host.resolveMedia(mask.asset);
  assert(media.interpretation.picture !== undefined, `Effect mask ${id} requires a video or image Media asset.`);
  const mediaDuration = subtractExactTemporalValues(maskRange.end, maskRange.start);
  const rawMatteId = lowerMediaInputNode({
    prefix: `${id}:media`,
    mediaInput: {
      media,
      assetPath: mask.asset.path,
      ...(mask.fit === undefined ? {} : { fit: mask.fit }),
      ...(mask.timing === undefined ? {} : { timing: mask.timing }),
    },
    occurrences,
    nodes,
    parent,
    start: maskRange.start,
    duration: mediaDuration,
    targetDomain,
    defaultFit: "fill",
  });
  const channel = mask.channel ?? "alpha";
  const feather = mask.feather ?? 0;
  const opacity = mask.opacity ?? 1;
  const maxFeather = mask.animations?.feather !== undefined
    ? computeNleNumberTrackBounds(mask.animations.feather as NleNumberAnimatedTrack, context.scope.duration).max
    : feather;
  const hasOpacity = Math.abs(opacity - 1) > EFFECT_MASK_OPACITY_EPSILON || animatedParams?.opacity !== undefined;
  const controlMappings = hasAnim ? scopeTimeControlMapping(id, context, parent, itemClock) : undefined;
  if (maxFeather <= PICTURE_GAUSSIAN_BLUR.zeroEpsilon) {
    nodes[id] = {
      kind: "alpha-mix",
      input,
      effect: effectApplied,
      matte: rawMatteId,
      ranges: [maskRange],
      mode: channel,
      ...(mask.invert ? { invert: true } : {}),
      ...(hasOpacity ? { opacity } : {}),
      ...(animatedParams?.opacity === undefined ? {} : { opacityParam: "opacity" }),
      ...(hasAnim ? { animatedParams } : {}),
      ...(controlMappings === undefined ? {} : { controlMappings }),
    };
    return id;
  }

  const filterId = `${id}:media-blur`;
  const blurScale = gaussianBlurDownsampleScale(maxFeather);
  const pad = gaussianBlurSupportRadius(maxFeather);
  const outset = pad > 0 ? { top: pad, right: pad, bottom: pad, left: pad } : undefined;
  nodes[filterId] = {
    kind: "gaussian-blur",
    input: rawMatteId,
    blur: {
      radius: feather,
      ...(animatedParams?.feather === undefined ? {} : { radiusParam: "feather" }),
      channel,
      edgeMode: "zero",
      ...(hasOpacity ? { opacity } : {}),
      ...(animatedParams?.opacity === undefined ? {} : { opacityParam: "opacity" }),
      ...(blurScale < 1 ? { scale: blurScale } : {}),
      ...(outset === undefined ? {} : { outset }),
      ...(hasAnim ? { animatedParams } : {}),
    },
    ...(hasAnim ? { controlMappings: scopeTimeControlMapping(filterId, context, parent, itemClock) } : {}),
  };
  nodes[id] = {
    kind: "alpha-mix",
    input,
    effect: effectApplied,
    matte: filterId,
    ranges: [maskRange],
    mode: "alpha",
    ...(mask.invert ? { invert: true } : {}),
  };
  return id;
}

function pictureProcessNode(
  nodes: Record<string, PictureNode>,
  occurrences: Record<string, PictureOccurrence>,
  input: string,
  process: NlePictureProcess | NleOperatorAdjustItem,
  context: ProcessContext,
  host: NleRenderResolver,
  parent: LocalTemporalDomain,
  targetDomain: LocalSpatialDomain,
  itemClock?: TemporalMap,
  itemActiveRange?: TemporalRange,
): string {
  const activeRange = "activeRange" in process ? process.activeRange : undefined;
  let clampedStart: ExactTemporalValue | undefined;
  let clampedEnd: ExactTemporalValue | undefined;
  if (activeRange !== undefined && itemActiveRange !== undefined) {
    const start = context.scope.start;
    const end = addExactTemporalValues(context.scope.start, context.scope.duration);
    clampedStart = compareExactTemporalValues(start, itemActiveRange.start) > 0 ? start : itemActiveRange.start;
    clampedEnd = compareExactTemporalValues(end, itemActiveRange.end) < 0 ? end : itemActiveRange.end;
    if (compareExactTemporalValues(clampedStart, clampedEnd) >= 0) return input;
  }
  const effect = host.resolvePictureOperator(process, context, context.scope.id);
  const id = `${context.scope.id}:picture-operator:${process.id}`;
  const effectApplied = pictureEffectNode(nodes, occurrences, input, id, effect, process.controlTime, context, parent, targetDomain, itemClock);
  if (effectApplied === input) return input;
  const maskRange = clampedStart !== undefined && clampedEnd !== undefined
    ? { start: clampedStart, end: clampedEnd }
    : itemActiveRange ?? limitProgrammeRange({
        start: context.scope.start,
        end: addExactTemporalValues(context.scope.start, context.scope.duration),
      }, parent.duration);
  const applied = process.mask === undefined
    ? effectApplied
    : applyEffectMask(nodes, occurrences, input, effectApplied, `${id}:mask`, process.mask, context, host, parent, targetDomain, maskRange, itemClock);
  if (activeRange === undefined || itemActiveRange === undefined || clampedStart === undefined || clampedEnd === undefined) {
    return applied;
  }
  if (compareExactTemporalValues(clampedStart, itemActiveRange.start) <= 0
    && compareExactTemporalValues(clampedEnd, itemActiveRange.end) >= 0) return applied;
  const segments: string[] = [];
  if (compareExactTemporalValues(clampedStart, itemActiveRange.start) > 0) {
    const beforeId = `${id}:active-before`;
    nodes[beforeId] = { kind: "restrict", input, range: { start: itemActiveRange.start, end: clampedStart } };
    segments.push(beforeId);
  }
  const midId = `${id}:active-mid`;
  nodes[midId] = { kind: "restrict", input: applied, range: { start: clampedStart, end: clampedEnd } };
  segments.push(midId);
  if (compareExactTemporalValues(clampedEnd, itemActiveRange.end) < 0) {
    const afterId = `${id}:active-after`;
    nodes[afterId] = { kind: "restrict", input, range: { start: clampedEnd, end: itemActiveRange.end } };
    segments.push(afterId);
  }
  const windowed = `${id}:active-window`;
  nodes[windowed] = { kind: "over", inputs: segments };
  return windowed;
}

function audioProcessNode(
  nodes: Record<string, AudioNode>,
  input: string,
  process: NleAudioProcess,
  context: ProcessContext,
  host: NleRenderResolver,
  parent: LocalTemporalDomain,
  itemActiveRange?: TemporalRange,
  options: { readonly auxiliary?: Readonly<Record<string, string>>; readonly prefix?: string; readonly fallbackSilentInputs?: boolean } = {},
): string {
  const effect = host.resolveAudioOperator(process, context, context.scope.id);
  const controlMapping = resolveNleProcessTime(process.controlTime, context.scope.duration);
  const scopeMapping = resolveNleProcessTime(undefined, context.scope.duration);
  const id = `${options.prefix ?? context.scope.id}:audio-operator:${process.id}`;
  const inputs: Record<string, string> = { ...options.auxiliary, signal: input };
  if (options.fallbackSilentInputs) {
    for (const match of effect.filter.matchAll(/\{\{input:([A-Za-z0-9_-]+)\}\}/gu)) {
      const port = match[1]!;
      if (inputs[port] !== undefined) continue;
      const silent = `${id}:${port}:silence`;
      nodes[silent] = { kind: "silence" };
      inputs[port] = silent;
    }
  }
  const controlNames = effect.controls ?? [];
  assert(Array.isArray(controlNames) && new Set(controlNames).size === controlNames.length,
    `NLE ${id} must declare distinct control names.`);
  const controlMappings = Object.fromEntries(controlNames.map(name => {
    assertIdentity(name, `NLE ${id} control name`);
    const isScopeClock = name === "time";
    const mapping = isScopeClock ? scopeMapping : controlMapping;
    const ctrlDuration = isScopeClock ? context.scope.duration : context.controlDuration;
    return [name, operatorControlMapping(mapping, context.scope.start, parent, { id: `${id}:${name}`, duration: ctrlDuration })];
  }));
  nodes[id] = {
    kind: "apply",
    filter: effect.filter,
    inputs,
    controlMappings,
  };
  const activeRange = process.activeRange;
  if (activeRange === undefined || itemActiveRange === undefined) return id;
  const start = context.scope.start;
  const end = addExactTemporalValues(context.scope.start, context.scope.duration);
  const clampedStart = compareExactTemporalValues(start, itemActiveRange.start) > 0 ? start : itemActiveRange.start;
  const clampedEnd = compareExactTemporalValues(end, itemActiveRange.end) < 0 ? end : itemActiveRange.end;
  if (compareExactTemporalValues(clampedStart, clampedEnd) >= 0) return input;
  if (compareExactTemporalValues(clampedStart, itemActiveRange.start) <= 0
    && compareExactTemporalValues(clampedEnd, itemActiveRange.end) >= 0) return id;
  const segments: string[] = [];
  if (compareExactTemporalValues(clampedStart, itemActiveRange.start) > 0) {
    const beforeId = `${id}:active-before`;
    nodes[beforeId] = { kind: "restrict", input, range: { start: itemActiveRange.start, end: clampedStart } };
    segments.push(beforeId);
  }
  const midId = `${id}:active-mid`;
  nodes[midId] = { kind: "restrict", input: id, range: { start: clampedStart, end: clampedEnd } };
  segments.push(midId);
  if (compareExactTemporalValues(clampedEnd, itemActiveRange.end) < 0) {
    const afterId = `${id}:active-after`;
    nodes[afterId] = { kind: "restrict", input, range: { start: clampedEnd, end: itemActiveRange.end } };
    segments.push(afterId);
  }
  const windowed = `${id}:active-window`;
  nodes[windowed] = { kind: "mix", inputs: segments };
  return windowed;
}

function limitProgrammeRange(range: TemporalRange, duration: ExactTemporalValue): TemporalRange {
  return compareExactTemporalValues(range.end, duration) > 0 ? { start: range.start, end: duration } : range;
}

function pictureAdjust(
  nodes: Record<string, PictureNode>,
  input: string,
  applied: string,
  item: NleAdjustItem,
  duration: ExactTemporalValue,
): string {
  if (input === applied) return input;
  const { start, end } = limitProgrammeRange({ start: item.start, end: nleItemEnd(item) }, duration);
  if (compareExactTemporalValues(start, exactTemporalZero()) === 0
    && compareExactTemporalValues(end, duration) === 0) return applied;
  const segments: string[] = [];
  if (compareExactTemporalValues(start, exactTemporalZero()) > 0) {
    const id = `${item.id}:picture-before`;
    nodes[id] = { kind: "restrict", input, range: { start: exactTemporalZero(), end: start } };
    segments.push(id);
  }
  const active = `${item.id}:picture-active`;
  nodes[active] = { kind: "restrict", input: applied, range: { start, end } };
  segments.push(active);
  if (compareExactTemporalValues(end, duration) < 0) {
    const id = `${item.id}:picture-after`;
    nodes[id] = { kind: "restrict", input, range: { start: end, end: structuredClone(duration) } };
    segments.push(id);
  }
  const root = `${item.id}:adjusted-picture`;
  nodes[root] = { kind: "over", inputs: segments };
  return root;
}

/**
 * Flatten a non-overlapping run of Adjust items from the same track into a single 1-level
 * time-partitioned `over` node over their shared `input`, avoiding O(N)-deep diamond DAGs
 * when an adjustment track is split into many sequential clips.
 */
function pictureAdjustRun(
  nodes: Record<string, PictureNode>,
  input: string,
  entries: readonly { readonly item: NleAdjustItem; readonly applied: string; readonly start: ExactTemporalValue; readonly end: ExactTemporalValue }[],
  duration: ExactTemporalValue,
): string {
  const segments: string[] = [];
  const gapPrefix = entries[0]!.item.id;
  let cursor = exactTemporalZero();
  let gapIndex = 0;
  for (const entry of entries) {
    if (compareExactTemporalValues(entry.start, cursor) > 0) {
      const gapId = `${gapPrefix}:picture-gap:${gapIndex++}`;
      nodes[gapId] = { kind: "restrict", input, range: { start: structuredClone(cursor), end: structuredClone(entry.start) } };
      segments.push(gapId);
    }
    const activeId = `${entry.item.id}:picture-active`;
    nodes[activeId] = {
      kind: "restrict",
      input: entry.applied,
      range: { start: structuredClone(entry.start), end: structuredClone(entry.end) },
    };
    segments.push(activeId);
    cursor = entry.end;
  }
  if (compareExactTemporalValues(cursor, duration) < 0) {
    const gapId = `${gapPrefix}:picture-gap:${gapIndex++}`;
    nodes[gapId] = { kind: "restrict", input, range: { start: structuredClone(cursor), end: structuredClone(duration) } };
    segments.push(gapId);
  }
  const root = `${entries[entries.length - 1]!.item.id}:adjusted-picture`;
  nodes[root] = { kind: "over", inputs: segments };
  return root;
}

/**
 * Lower one Composition's closed Audio Bus stage. Every non-master Bus routes to its `output` (defaulting to "master")
 * and may send in parallel into other declared Buses; the Composition outputs one mixed signal from "master".
 */
function lowerAudioBuses(
  project: NleProject,
  composition: NleComposition,
  sends: ReadonlyMap<string, readonly string[]>,
  nodes: Record<string, AudioNode>,
  host: NleRenderResolver,
  domain: LocalTemporalDomain,
  duration: ExactTemporalValue,
): { readonly root: string; readonly buses: Readonly<Record<string, string>> } {
  const declared = new Map(composition.audio.buses.map(bus => [bus.id, bus] as const));
  const routed = new Map<string, string[]>();
  const auxSends = new Map<string, {
    readonly from: string;
    readonly gain: number | undefined;
    readonly animations: { readonly gain?: NleNumberAnimatedTrack } | undefined;
  }[]>();
  for (const bus of declared.values()) {
    if (bus.id !== defaultNleAudioBusId) {
      const target = bus.output ?? defaultNleAudioBusId;
      routed.set(target, [...(routed.get(target) ?? []), bus.id]);
    }
    for (const send of bus.sends ?? []) {
      auxSends.set(send.to, [...(auxSends.get(send.to) ?? []), { from: bus.id, gain: send.gain, animations: send.animations }]);
    }
  }
  const whole = { start: exactTemporalZero(), end: duration };
  const lowered = new Map<string, string | undefined>();
  const lower = (id: string): string | undefined => {
    if (lowered.has(id)) return lowered.get(id);
    const bus = declared.get(id);
    const prefix = `${composition.id}:audio-bus:${id}`;
    let root: string | undefined;
    if (bus?.enabled !== false) {
      const auxInputs = (auxSends.get(id) ?? []).flatMap(({ from, gain, animations }) => {
        if (gain === 0 && animations?.gain === undefined) return [];
        const signal = lower(from);
        if (signal === undefined) return [];
        const scaled = applyAudioAutomation(
          nodes, signal, `${composition.id}:audio-bus:${from}:send:${id}`, gain, undefined, animations, duration, 0,
        );
        return [scaled];
      });
      const inputs = [
        ...(sends.get(id) ?? []),
        ...(routed.get(id) ?? []).flatMap(source => lower(source) ?? []),
        ...auxInputs,
      ];
      if (inputs.length > 0) {
        root = inputs.length === 1 ? inputs[0]! : `${prefix}:sum`;
        if (inputs.length > 1) nodes[root] = { kind: "mix", inputs };
        const scope = { id: prefix, start: exactTemporalZero(), duration };
        for (const process of bus?.processes ?? []) {
          if (!process.enabled) continue;
          const auxiliary = Object.fromEntries(Object.entries(process.busInputs ?? {}).map(([port, source]) => {
            const signal = lower(source);
            if (signal !== undefined) return [port, signal];
            const silent = `${prefix}:${process.id}:${port}:silence`;
            nodes[silent] = { kind: "silence" };
            return [port, silent];
          }));
          const { resolved, context } = processContext(project, process, scope, host);
          root = audioProcessNode(nodes, root, resolved, context, host, domain, whole, { auxiliary, fallbackSilentInputs: true });
        }
        root = applyAudioAutomation(nodes, root, `${prefix}:automation`, bus?.gain, bus?.pan, bus?.animations, duration, 0);
      }
    }
    lowered.set(id, root);
    return root;
  };
  const buses: Record<string, string> = {};
  const busIds = new Set<string>([defaultNleAudioBusId, ...declared.keys()]);
  for (const id of busIds) {
    const busRoot = lower(id);
    if (busRoot !== undefined) {
      buses[id] = busRoot;
    } else {
      const silent = `${composition.id}:audio-bus:${id}:silence`;
      nodes[silent] = { kind: "silence" };
      buses[id] = silent;
    }
  }
  return { root: buses[defaultNleAudioBusId]!, buses };
}

function preimageRanges(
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
  readonly selection?: NlePictureSelection;
  readonly processInput?: string;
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

/** Extend an affine Audio source read cleanly within [0, source.duration] without ever producing 0/1 hold rates. */
function extendAudioSourceWindow(
  mapping: NleTimeMapping,
  itemStart: ExactTemporalValue,
  itemDuration: ExactTemporalValue,
  source: LocalTemporalDomain,
  audioRange: TemporalRange,
): { readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue; readonly pieces: readonly TemporalMapPiece[] } {
  const zero = exactTemporalZero();
  const lead = compareExactTemporalValues(audioRange.start, itemStart) < 0
    ? subtractExactTemporalValues(itemStart, audioRange.start) : zero;
  const itemEnd = addExactTemporalValues(itemStart, itemDuration);
  const tail = compareExactTemporalValues(audioRange.end, itemEnd) > 0
    ? subtractExactTemporalValues(audioRange.end, itemEnd) : zero;
  const first = mapping.pieces[0];
  const last = mapping.pieces.at(-1);
  let actualLead = zero;
  if (compareExactTemporalValues(lead, zero) > 0 && first !== undefined && isAffineTemporalMapPiece(first) && first.rate.numerator > 0 && first.wrap === undefined) {
    const rate = first.rate;
    const maxLeadSrc = first.sourceAtStart;
    const reqLeadSrc = scaleExactTemporalValue(lead, rate);
    if (compareExactTemporalValues(reqLeadSrc, maxLeadSrc) <= 0) {
      actualLead = lead;
    } else if (compareExactTemporalValues(maxLeadSrc, zero) > 0) {
      const invRate = { numerator: rate.denominator, denominator: rate.numerator };
      actualLead = scaleExactTemporalValue(maxLeadSrc, invRate);
    }
  }
  let actualTail = zero;
  if (compareExactTemporalValues(tail, zero) > 0 && last !== undefined && isAffineTemporalMapPiece(last) && last.rate.numerator > 0 && last.wrap === undefined) {
    const rate = last.rate;
    const lastSpan = subtractExactTemporalValues(last.target.end, last.target.start);
    const sourceAtEnd = addExactTemporalValues(last.sourceAtStart, scaleExactTemporalValue(lastSpan, rate));
    const maxTailSrc = compareExactTemporalValues(source.duration, sourceAtEnd) > 0
      ? subtractExactTemporalValues(source.duration, sourceAtEnd) : zero;
    const reqTailSrc = scaleExactTemporalValue(tail, rate);
    if (compareExactTemporalValues(reqTailSrc, maxTailSrc) <= 0) {
      actualTail = tail;
    } else if (compareExactTemporalValues(maxTailSrc, zero) > 0) {
      const invRate = { numerator: rate.denominator, denominator: rate.numerator };
      actualTail = scaleExactTemporalValue(maxTailSrc, invRate);
    }
  }
  const shiftedPieces = mapping.pieces.map((piece, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === mapping.pieces.length - 1;
    const startTarget = isFirst ? zero : addExactTemporalValues(piece.target.start, actualLead);
    const endTarget = addExactTemporalValues(addExactTemporalValues(piece.target.end, actualLead), isLast ? actualTail : zero);
    if (isAffineTemporalMapPiece(piece) && isFirst && compareExactTemporalValues(actualLead, zero) > 0) {
      const newSourceStart = subtractExactTemporalValues(piece.sourceAtStart, scaleExactTemporalValue(actualLead, piece.rate));
      return { ...structuredClone(piece), target: { start: startTarget, end: endTarget }, sourceAtStart: newSourceStart };
    }
    return { ...structuredClone(piece), target: { start: startTarget, end: endTarget } };
  });
  const start = subtractExactTemporalValues(itemStart, actualLead);
  const totalDuration = addExactTemporalValues(addExactTemporalValues(actualLead, itemDuration), actualTail);
  return { start, duration: totalDuration, pieces: shiftedPieces };
}

export function lowerPicturePresent(
  project: NleProject,
  composition: NleComposition,
  track: NlePictureTrack,
  item: NlePicturePresentItem,
  host: NleRenderResolver,
  children: Map<string, CompilationGraph>,
  context: NlePictureItemLoweringContext,
  record?: RecordPictureItemLowering,
): NlePictureItemLoweringResult {
  const { duration, domain, pictureDomain, pictureWindow } = context;
  const id = item.id;
  const occurrences: Record<string, PictureOccurrence> = {};
  const pictureNodes: Record<string, PictureNode> = {};
  const itemPictureRoots = new Map<string, string>();
  const placements = new Map<string, NlePicturePlacementPart>();
  const movingRoom = new Map<string, Partial<Record<"start" | "end", NleTransitionPictureEdgeRoom>>>();
  const finish = (): NlePictureItemLoweringResult => ({ occurrences, pictureNodes, itemPictureRoots, placements, movingRoom });
  const range = { start: item.start, end: nleItemEnd(item) };
  const pictureRange = limitProgrammeRange(pictureWindow ?? range, duration);
  if (compareExactTemporalValues(pictureRange.start, pictureRange.end) >= 0) {
    pictureNodes[id] = { kind: "transparent", spatialDomain: pictureDomain };
    itemPictureRoots.set(id, id);
    return finish();
  }
  const authoredTime = sealLocalTemporalDomain({ id: `${id}:time`, duration: item.duration });
  const localRange = pictureRange === range ? undefined : {
    start: subtractExactTemporalValues(pictureRange.start, item.start),
    end: subtractExactTemporalValues(pictureRange.end, item.start),
  };
  const pictureTime = localRange === undefined ? authoredTime : sealLocalTemporalDomain({
    id: `${id}:picture-time`, duration: subtractExactTemporalValues(pictureRange.end, pictureRange.start),
  });
  const itemClock = localRange === undefined ? undefined : { pieces: pictureItemClock(item.duration, localRange) };
  const placementClock = itemClock === undefined ? undefined
    : operatorControlMapping(itemClock, pictureRange.start, domain, authoredTime);
  const layout = resolveNlePictureLayout(item.picture.layout);
  const extendedSource = (source: LocalTemporalDomain, readable?: readonly TemporalRange[]) => localRange === undefined
    ? item.sourceTime : selectItemPictureSource(item.sourceTime, authoredTime, source, localRange, readable, (edge, observation) => {
      const room = movingRoom.get(id) ?? {};
      room[edge] = item.source === "component" ? { duration: observation.duration } : observation;
      movingRoom.set(id, room);
    });

  const placePicture = (input: string, space: LocalSpatialDomain) => {
    const picture = item.picture;
    const localPicture = itemSpace(item, layout);
    const fitted = `${id}:picture-fitted`;
    const placed = `${id}:picture-placed`;
    const restricted = `${id}:picture-range`;
    let root = fitItemPicture(pictureNodes, placements, item, input, fitted, localPicture, space);
    for (const process of picture.processes ?? []) {
      if (!process.enabled) continue;
      const { resolved, context: procCtx } = processContext(project, process, item, host);
      const applied = pictureProcessNode(pictureNodes, occurrences, root, resolved, procCtx, host, domain, localPicture, placementClock, pictureRange);
      if (applied !== root) placements.set(applied, { kind: "bounds", item: id });
      root = applied;
    }
    const animations = picture.animations;
    const hasSpatialAnim = animations !== undefined && (
      animations.position !== undefined || animations.x !== undefined || animations.y !== undefined
      || animations.scale !== undefined || animations.scaleX !== undefined || animations.scaleY !== undefined
      || animations.rotationDegrees !== undefined
    );
    const hasOpacityAnim = animations?.opacity !== undefined;
    const blendMode = picture.blendMode;
    let composed: string;
    if (!hasSpatialAnim && !hasOpacityAnim) {
      pictureNodes[placed] = { kind: "remap", input: root, mapping: placementMap(pictureDomain, localPicture, item) };
      placements.set(placed, { kind: "position", item: id });
      composed = placed;
      const opacity = picture.opacity;
      if ((opacity !== undefined && opacity < 1) || (blendMode !== undefined && blendMode !== "normal")) {
        composed = `${id}:picture-composite`;
        pictureNodes[composed] = {
          kind: "composite",
          input: placed,
          ...(opacity !== undefined && opacity < 1 ? { opacity } : {}),
          ...(blendMode !== undefined && blendMode !== "normal" ? { blendMode } : {}),
        };
      }
    } else {
      const animMapping = resolveNleProcessTime(undefined, item.duration);
      const animControls = bindControls(`${id}:picture-animate`, ["time"], item.duration,
        control => placementClock === undefined
          ? operatorControlMapping(animMapping, item.start, domain, control)
          : composeTemporalMaps(placementClock, sealTemporalMap({ stages: [{
            target: placementClock.stages[0]!.source, source: control, pieces: animMapping.pieces,
          }] })));
      if (hasSpatialAnim) {
        pictureNodes[placed] = {
          kind: "remap",
          input: root,
          mapping: invertSpatialMap({
            target: localPicture,
            source: pictureDomain,
            transform: { kind: "affine", xx: 1, xy: 0, yx: 0, yy: 1, tx: 0, ty: 0 },
          }),
        };
        placements.set(placed, { kind: "position", item: id });
        const animatedParams: Record<string, HtmlPictureAnimatedTrack> = {};
        if (animations?.position !== undefined) animatedParams.position = compileNleAnimatedTrack(animations.position, item.duration);
        if (animations?.x !== undefined) animatedParams.x = compileNleAnimatedTrack(animations.x, item.duration);
        if (animations?.y !== undefined) animatedParams.y = compileNleAnimatedTrack(animations.y, item.duration);
        if (animations?.scale !== undefined) animatedParams.scale = compileNleAnimatedTrack(animations.scale, item.duration);
        if (animations?.scaleX !== undefined) animatedParams.scaleX = compileNleAnimatedTrack(animations.scaleX, item.duration);
        if (animations?.scaleY !== undefined) animatedParams.scaleY = compileNleAnimatedTrack(animations.scaleY, item.duration);
        if (animations?.rotationDegrees !== undefined) animatedParams.rotationDegrees = compileNleAnimatedTrack(animations.rotationDegrees, item.duration);
        if (animations?.opacity !== undefined) animatedParams.opacity = compileNleAnimatedTrack(animations.opacity, item.duration);
        const animated = `${id}:picture-animate`;
        pictureNodes[animated] = {
          kind: "spatial",
          input: placed,
          controlMappings: animControls,
          spatial: {
            evaluate: pictureSpatialAnimationEvaluator,
            animatedParams,
            data: {
              hasPosition: animations?.position !== undefined,
              hasScale: animations?.scale !== undefined,
              autoOrient: animations?.position?.autoOrient === true,
              base: {
                x: layout.x,
                y: layout.y,
                width: layout.width,
                height: layout.height,
                scaleX: layout.scaleX ?? 1,
                scaleY: layout.scaleY ?? 1,
                rotationDegrees: layout.rotationDegrees ?? 0,
                mirrored: layout.mirrored === true,
                anchorX: layout.anchorX ?? 0.5,
                anchorY: layout.anchorY ?? 0.5,
                opacity: picture.opacity ?? 1,
              },
            },
          },
        };
        composed = animated;
      } else {
        pictureNodes[placed] = { kind: "remap", input: root, mapping: placementMap(pictureDomain, localPicture, item) };
        placements.set(placed, { kind: "position", item: id });
        const animated = `${id}:picture-animate`;
        pictureNodes[animated] = {
          kind: "spatial",
          input: placed,
          controlMappings: animControls,
          spatial: {
            evaluate: pictureOpacityAnimationEvaluator,
            animatedParams: { opacity: compileNleAnimatedTrack(animations!.opacity!, item.duration) },
            data: { opacity: picture.opacity ?? 1 },
          },
        };
        composed = animated;
      }
      if (blendMode !== undefined && blendMode !== "normal") {
        const blended = `${id}:picture-composite`;
        pictureNodes[blended] = { kind: "composite", input: composed, blendMode };
        composed = blended;
      }
    }
    pictureNodes[restricted] = { kind: "restrict", input: composed, range: pictureRange };
    placements.set(restricted, { kind: "root", item: id });
    itemPictureRoots.set(id, restricted);
  };

  if (item.source === "composition") {
    const source = findNleComposition(project, item.composition);
    const key = `${source.id}:picture`;
    let child = children.get(key);
    if (child === undefined) {
      const lowered = lowerComposition(project, source, host, { picture: true, audio: false }, children, record, context.selection, true);
      child = lowered.picture === undefined ? lowered : sealCompilationGraph(lowered, false);
      children.set(key, child);
    }
    const mapping = nleCompositionSourceMap(item, child.domain);
    const body = `${id}:composition-picture`;
    pictureNodes[body] = { kind: "composition", child, start: item.start, mapping };
    let input = body;
    if (localRange !== undefined) {
      const visible = nleVisibleCompositionTime(item);
      const handles = selectItemPictureSource(visible, authoredTime, child.domain, localRange, undefined, (edge, observation) => {
        const room = movingRoom.get(id) ?? {};
        room[edge] = observation;
        movingRoom.set(id, room);
      });
      const nodes = [body];
      const extended = `${id}:composition-handles`;
      for (const [edge, start, end] of [["start", pictureRange.start, range.start], ["end", range.end, pictureRange.end]] as const) {
        if (compareExactTemporalValues(start, end) >= 0) continue;
        const restricted = `${extended}:${edge}`;
        pictureNodes[restricted] = { kind: "restrict", input: extended, range: { start, end } };
        nodes.push(restricted);
      }
      if (nodes.length > 1) {
        pictureNodes[extended] = { kind: "composition", child, start: pictureRange.start,
          mapping: sealTemporalMap({ stages: [{ target: pictureTime, source: child.domain, pieces: handles.pieces }] }) };
        input = `${id}:composition-picture-with-handles`;
        pictureNodes[input] = { kind: "over", inputs: nodes };
      }
    }
    placePicture(input, child.pictureDomain!);
    return finish();
  }

  let componentAnimatedParams: Readonly<Record<string, HtmlPictureAnimatedTrack>> | undefined;
  if (item.source === "component") {
    const { picture: compPicture, duration: compDuration } = resolveComponentPicture(project, track, item, host);
    assert(compPicture.region !== "intrinsic", `NLE Item ${id} requires a measured Picture extent.`);
    componentAnimatedParams = compPicture.animatedParams;
    const compStart = localRange === undefined ? item.start : pictureRange.start;
    const compTime = localRange === undefined ? authoredTime : pictureTime;
    const compWindow = itemClock === undefined || compDuration === undefined
      ? undefined
      : extendedSource(sealLocalTemporalDomain({ id: `${id}:source-time`, duration: compDuration }));

    if (isNleComponentScene(compPicture.visual)) {
      const scene = lowerComponentSceneGraph({
        id,
        region: compPicture.region,
        scene: compPicture.visual,
        occurrences,
        nodes: pictureNodes,
        parent: domain,
        start: compStart,
        duration: compTime.duration,
        item,
        localTime: compTime,
        sourceDuration: compDuration,
        ...(componentAnimatedParams === undefined ? {} : { animatedParams: componentAnimatedParams }),
        ...(placementClock === undefined ? {} : { itemClock: placementClock }),
        ...(compWindow === undefined ? {} : { window: compWindow }),
      });
      placePicture(scene.root, scene.space);
      return finish();
    }

    if (compPicture.mediaInputs !== undefined && Object.keys(compPicture.mediaInputs).length > 0
      && (isHtmlCanvasVisual(compPicture.visual) || isHtmlShaderVisual(compPicture.visual))) {
      const compSpace = sealLocalSpatialDomain({ id: `${id}:source-space`, region: compPicture.region });
      const compSourceTime = compDuration === undefined ? undefined : sealLocalTemporalDomain({ id: `${id}:source-time`, duration: compDuration });
      const occId = localRange === undefined ? id : `${id}:picture-read`;
      occurrences[occId] = {
        id: occId,
        content: { kind: "visual", visual: compPicture.visual },
        domain: compTime,
        placement: { parent: domain, start: compStart, active: { start: exactTemporalZero(), end: compTime.duration } },
        picture: pictureRead(item, compTime, {
          spatialDomain: compSpace,
          ...(compSourceTime === undefined ? {} : { time: compSourceTime }),
        }, undefined, compWindow),
      };
      const extraInputs = lowerNamedMediaInputs({
        prefix: id,
        mediaInputs: compPicture.mediaInputs,
        occurrences,
        nodes: pictureNodes,
        parent: domain,
        start: compStart,
        duration: compTime.duration,
        targetDomain: compSpace,
      });
      const rootNodeId = `${id}:picture`;
      if (isHtmlCanvasVisual(compPicture.visual)) {
        const compControls = bindScopeAnimatedControls(rootNodeId, componentAnimatedParams, item.start, item.duration, domain, placementClock);
        pictureNodes[rootNodeId] = {
          kind: "canvas",
          visual: compPicture.visual,
          inputs: extraInputs,
          controlMappings: compControls ?? {},
          ...(componentAnimatedParams === undefined ? {} : { animatedParams: componentAnimatedParams }),
          spatialDomain: compSpace,
          sourceOccurrence: occId,
        };
      } else {
        const mergedAnim = componentAnimatedParams === undefined && compPicture.visual.shader.animatedParams === undefined
          ? undefined
          : { ...(componentAnimatedParams ?? {}), ...(compPicture.visual.shader.animatedParams ?? {}) };
        const compControls = bindScopeAnimatedControls(rootNodeId, mergedAnim, item.start, item.duration, domain, placementClock);
        const shader = mergedAnim === undefined
          ? compPicture.visual.shader
          : { ...compPicture.visual.shader, animatedParams: mergedAnim };
        pictureNodes[rootNodeId] = {
          kind: "shader",
          shader,
          inputs: extraInputs,
          controlMappings: compControls ?? {},
          spatialDomain: compSpace,
          sourceOccurrence: occId,
          ...(compPicture.visual.dependencies === undefined ? {} : { dependencies: compPicture.visual.dependencies }),
        };
      }
      placePicture(rootNodeId, compSpace);
      return finish();
    }
  }

  const resolved = resolvePictureItem(project, track, item, host);
  const picture = resolved.picture;
  assert(picture !== undefined, `NLE Item ${id} requires a Picture source.`);
  const reconstruction = item.source === "media" || item.source === "media-frame" ? item.reconstruction : undefined;
  const member = resolved.content.kind === "media" ? resolved.content.media.interpretation.picture : undefined;
  const readable = localRange !== undefined && member?.kind === "signal" ? (() => {
    const source = member.map.stages.at(-1)!.source;
    return preimageRanges(member.map, source, { start: exactTemporalZero(), end: source.duration });
  })() : undefined;
  const pictureReadValue = pictureRead(
    item,
    pictureTime,
    picture,
    reconstruction === undefined ? undefined : host.resolvePictureReconstruction(reconstruction, {}),
    itemClock === undefined || picture.time === undefined ? undefined : extendedSource(picture.time, readable),
  );
  const pictureId = localRange === undefined ? id : `${id}:picture-read`;
  occurrences[pictureId] = {
    id: pictureId,
    content: resolved.content,
    domain: pictureTime,
    placement: { parent: domain, start: localRange === undefined ? item.start : pictureRange.start, active: { start: exactTemporalZero(), end: pictureTime.duration } },
    picture: pictureReadValue,
  };
  const input = `${id}:picture`;
  const shaderAnim = resolved.content.kind === "visual" && isHtmlShaderVisual(resolved.content.visual)
    ? resolved.content.visual.shader.animatedParams
    : undefined;
  const mergedAnim = componentAnimatedParams === undefined && shaderAnim === undefined
    ? undefined
    : { ...(componentAnimatedParams ?? {}), ...(shaderAnim ?? {}) };
  const useControls = bindScopeAnimatedControls(input, mergedAnim, item.start, item.duration, domain, placementClock);
  pictureNodes[input] = {
    kind: "use",
    occurrence: pictureId,
    ...(useControls === undefined ? {} : { controlMappings: useControls }),
    ...(componentAnimatedParams === undefined ? {} : { animatedParams: componentAnimatedParams }),
  };
  placePicture(input, picture.spatialDomain);
  return finish();
}

export function lowerPictureItem(
  project: NleProject,
  composition: NleComposition,
  track: NlePictureTrack,
  item: NlePictureItem,
  host: NleRenderResolver,
  children: Map<string, CompilationGraph>,
  context: NlePictureItemLoweringContext,
  record?: RecordPictureItemLowering,
): NlePictureItemLoweringResult {
  if (item.kind === "present") return lowerPicturePresent(project, composition, track, item, host, children, context, record);
  if (context.processInput === undefined) throw new Error(`NLE Adjust ${item.id} has no bound Picture input.`);
  const occurrences: Record<string, PictureOccurrence> = {};
  const pictureNodes: Record<string, PictureNode> = {};
  const { resolved, context: procCtx } = processContext(project, item, item, host);
  const root = pictureProcessNode(pictureNodes, occurrences, context.processInput, resolved, procCtx, host, context.domain, context.pictureDomain);
  return {
    occurrences,
    pictureNodes,
    itemPictureRoots: new Map([[item.id, root]]),
    placements: new Map(),
    movingRoom: new Map(),
  };
}

function lowerAudioPresent(
  project: NleProject,
  item: NleAudioItem,
  host: NleRenderResolver,
  children: Map<string, CompilationGraph>,
  context: {
    readonly duration: ExactTemporalValue;
    readonly domain: LocalTemporalDomain;
    readonly audioWindow?: TemporalRange;
  },
  audioNodes: Record<string, AudioNode>,
  occurrences: Record<string, AudioOccurrence>,
): string {
  const { duration, domain, audioWindow } = context;
  const id = item.id;
  const range = { start: item.start, end: nleItemEnd(item) };
  const audioRange = limitProgrammeRange(audioWindow ?? range, duration);

  const finalizeAudio = (rawInput: string): string => {
    let root = rawInput;
    for (const process of item.processes ?? []) {
      if (!process.enabled) continue;
      const { resolved, context: procCtx } = processContext(project, process, item, host);
      root = audioProcessNode(audioNodes, root, resolved, procCtx, host, domain, audioRange);
    }
    root = applyAudioAutomation(
      audioNodes,
      root,
      `${id}:audio-automation`,
      item.gain,
      item.pan,
      item.animations,
      item.duration,
      exactSeconds(item.start),
    );
    const restricted = `${id}:audio-range`;
    audioNodes[restricted] = { kind: "restrict", input: root, range: audioRange };
    return restricted;
  };

  if (item.source === "composition") {
    const source = findNleComposition(project, item.composition);
    const key = `${source.id}:audio`;
    let child = children.get(key);
    if (child === undefined) {
      const lowered = lowerComposition(project, source, host, { picture: false, audio: true }, children, undefined, undefined, true);
      child = lowered.audio === undefined ? lowered : sealCompilationGraph(lowered, false);
      children.set(key, child);
    }
    const mapping = nleCompositionSourceMap(item, child.domain);
    const boundaries = item.sourceWindow?.boundaries;
    const input = `${id}:composition-audio`;
    if (child.audio === undefined) {
      audioNodes[input] = { kind: "silence" };
    } else {
      audioNodes[input] = {
        kind: "composition",
        child,
        start: item.start,
        mapping,
        ...(boundaries === undefined ? {} : { boundaries }),
      };
    }
    return finalizeAudio(input);
  }

  const media = host.resolveMedia(item.asset);
  const resolved = resolvedMediaSource(`${id}:source`, media, item.asset.path);
  const audio = resolved.audio;
  assert(audio !== undefined && resolved.content.kind === "media", `NLE Audio Item ${id} requires an Audio source.`);
  const authoredTime = sealLocalTemporalDomain({ id: `${id}:time`, duration: item.duration });
  const audioExtended = audioWindow !== undefined
    && (compareExactTemporalValues(audioRange.start, item.start) < 0 || compareExactTemporalValues(audioRange.end, nleItemEnd(item)) > 0)
    ? extendAudioSourceWindow(item.sourceTime, item.start, item.duration, audio, audioRange) : undefined;
  const audioId = audioExtended === undefined ? id : `${id}:audio-read`;
  const occDomain = audioExtended === undefined
    ? authoredTime
    : sealLocalTemporalDomain({ id: `${id}:audio-time`, duration: audioExtended.duration });
  const audioRead = audioExtended === undefined
    ? sourceMap(item, authoredTime, audio)
    : sealTemporalMap({ stages: [{ target: occDomain, source: audio, pieces: audioExtended.pieces }] });
  occurrences[audioId] = {
    id: audioId,
    content: resolved.content,
    domain: occDomain,
    placement: {
      parent: domain,
      start: audioExtended === undefined ? item.start : audioExtended.start,
      active: { start: exactTemporalZero(), end: occDomain.duration },
    },
    audio: audioRead,
  };
  const input = `${id}:audio`;
  audioNodes[input] = { kind: "use", occurrence: audioId };
  return finalizeAudio(input);
}

function lowerPictureComposition(
  project: NleProject,
  composition: NleComposition,
  duration: ExactTemporalValue,
  domain: LocalTemporalDomain,
  selected: ReturnType<typeof selectNleCompositionOutputs>,
  host: NleRenderResolver,
  children: Map<string, CompilationGraph>,
  record?: RecordPictureItemLowering,
  selection?: NlePictureSelection,
): {
  readonly pictureDomain: LocalSpatialDomain;
  readonly picture: PictureGraph;
  readonly transitionPictureRoom: NonNullable<CompilationGraph["transitionPictureRoom"]>;
} {
  const { pictureItems, pictureOrder, requiredPicture } = selected;
  const pictureDomain = programmeSpace(composition);
  const occurrences: Record<string, PictureOccurrence> = {};
  const pictureNodes: Record<string, PictureNode> = {};

  const activeTransitions = composition.picture.transitions.filter(value => value.enabled !== false
    && requiredPicture.has(value.outgoing) && requiredPicture.has(value.incoming));
  const transitionWindows = new Map(activeTransitions.map(value => [
    value.id, nleTransitionWindow(pictureItems.get(value.incoming)!.item.start, value.duration),
  ]));
  const pictureWindows = new Map<string, TemporalRange>();
  const extendPicture = (id: string, requested: TemporalRange): void => {
    const item = pictureItems.get(id)!.item;
    const current = pictureWindows.get(id) ?? { start: item.start, end: nleItemEnd(item) };
    const start = compareExactTemporalValues(requested.start, current.start) < 0 ? requested.start : current.start;
    const end = compareExactTemporalValues(requested.end, current.end) > 0 ? requested.end : current.end;
    if (start === current.start && end === current.end) return;
    pictureWindows.set(id, { start, end });
  };
  for (const value of activeTransitions) {
    const window = transitionWindows.get(value.id)!;
    extendPicture(value.outgoing, window);
    extendPicture(value.incoming, window);
  }

  const itemPictureRoots = new Map<string, string>();
  const placements = new Map<string, NlePicturePlacementPart>();
  const movingRoom = new Map<string, Partial<Record<"start" | "end", NleTransitionPictureEdgeRoom>>>();
  for (const id of requiredPicture) {
    const { item, track } = pictureItems.get(id)!;
    assert(item.kind === "present", `NLE Picture source Item ${item.id} is not a Present.`);
    const context: NlePictureItemLoweringContext = {
      duration,
      domain,
      pictureDomain,
      pictureWindow: pictureWindows.get(id),
      ...(selection === undefined ? {} : { selection }),
    };
    const unit = lowerPicturePresent(project, composition, track, item, host, children, context, record);
    record?.(composition, track, item, context, unit);
    Object.assign(occurrences, unit.occurrences);
    Object.assign(pictureNodes, unit.pictureNodes);
    for (const [key, value] of unit.itemPictureRoots) itemPictureRoots.set(key, value);
    for (const [key, value] of unit.placements) placements.set(key, value);
    for (const [key, value] of unit.movingRoom) movingRoom.set(key, value);
  }

  const linearControlMappings = (
    id: string,
    names: readonly string[] | undefined,
    start: ExactTemporalValue,
    spanDuration: ExactTemporalValue,
  ) => bindControls(id, names, spanDuration, control => sealTemporalMap({ stages: [{
    target: domain,
    source: control,
    pieces: [{
      target: { start, end: addExactTemporalValues(start, spanDuration) },
      sourceAtStart: exactTemporalZero(),
      rate: { numerator: 1, denominator: 1 },
    }],
  }] }));

  const pictureRootOf = (id: string): string => {
    const root = itemPictureRoots.get(id);
    assert(root !== undefined, `NLE Present ${id} has no Picture root.`);
    return root;
  };

  const transitionByOutgoing = new Map(activeTransitions.map(value => [value.outgoing, value] as const));
  const transitionByIncoming = new Map([...transitionByOutgoing.values()]
    .map(value => [value.incoming, value] as const));
  const transitionRoot = (value: NlePictureTransition): string => {
    const { start, end } = transitionWindows.get(value.id)!;
    const transitionDomain = sealLocalTemporalDomain({
      id: `${value.id}:time`,
      duration: value.duration,
    });
    const resolved = resolveNleTransition(project, value);
    const resources = resolveAssetResources(resolved.assets, host);
    const effect = host.resolveTransition(resolved, {
      domain: transitionDomain,
      ...(resolved.animations === undefined ? {} : { animations: resolved.animations }),
      ...(resources === undefined ? {} : { resources }),
    });
    const applied = `${value.id}:apply`;
    const restricted = `${value.id}:range`;
    const inputs = {
      outgoing: pictureRootOf(value.outgoing),
      incoming: pictureRootOf(value.incoming),
    };
    if ("dissolve" in effect) {
      const controlMappings = linearControlMappings(value.id, effect.controls ?? [effect.dissolve.control ?? "progress"], start, transitionDomain.duration);
      pictureNodes[applied] = {
        kind: "dissolve",
        outgoing: inputs.outgoing,
        incoming: inputs.incoming,
        dissolve: effect.dissolve,
        controlMappings,
      };
    } else {
      const extraInputs = lowerNamedMediaInputs({
        prefix: applied,
        mediaInputs: effect.mediaInputs,
        occurrences,
        nodes: pictureNodes,
        parent: domain,
        start,
        duration: value.duration,
        targetDomain: pictureDomain,
      });
      const allInputs = { ...extraInputs, ...inputs };
      const animParams = "shader" in effect ? effect.shader.animatedParams : effect.animatedParams;
      const controlMappings = linearControlMappings(value.id, mergeAnimatedControlNames(effect.controls, animParams), start, transitionDomain.duration);
      pictureNodes[applied] = "shader" in effect
        ? { kind: "shader", shader: effect.shader, inputs: allInputs, controlMappings }
        : {
            kind: "canvas",
            visual: effect.canvas,
            inputs: allInputs,
            controlMappings,
            ...(effect.animatedParams === undefined ? {} : { animatedParams: effect.animatedParams }),
            spatialDomain: pictureDomain,
          };
    }
    pictureNodes[restricted] = {
      kind: "restrict",
      input: applied,
      range: { start: structuredClone(start), end: structuredClone(end) },
    };
    return restricted;
  };

  const chainByMember = new Map<string, { readonly root: string; readonly emit: string }>();
  for (const first of pictureOrder) {
    if (pictureItems.get(first)!.item.kind !== "present") continue;
    if (transitionByIncoming.has(first) || !transitionByOutgoing.has(first)) continue;
    const members: string[] = [];
    const segments: string[] = [];
    let current: string | undefined = first;
    let previous: NlePictureTransition | undefined;
    while (current !== undefined) {
      members.push(current);
      const item = pictureItems.get(current)!.item;
      const next = transitionByOutgoing.get(current);
      const visibleStart = previous === undefined ? item.start : transitionWindows.get(previous.id)!.end;
      const visibleEnd = next === undefined ? nleItemEnd(item) : transitionWindows.get(next.id)!.start;
      assert(compareExactTemporalValues(visibleStart, visibleEnd) <= 0,
        `NLE Transition chain has intersecting windows at Item ${current}.`);
      if (compareExactTemporalValues(visibleStart, visibleEnd) < 0) {
        const restricted = `${current}:transition-visible:${segments.length}`;
        pictureNodes[restricted] = {
          kind: "restrict",
          input: pictureRootOf(current),
          range: { start: structuredClone(visibleStart), end: structuredClone(visibleEnd) },
        };
        segments.push(restricted);
      }
      if (next === undefined) break;
      segments.push(transitionRoot(next));
      previous = next;
      current = next.incoming;
    }
    const root = `${first}:transition-chain`;
    pictureNodes[root] = { kind: "over", inputs: segments };
    const emit = members.reduce((latest, member) =>
      pictureOrder.indexOf(member) > pictureOrder.indexOf(latest) ? member : latest, members[0]!);
    for (const member of members) chainByMember.set(member, { root, emit });
  }

  let pictureRoot: string | undefined;
  for (let orderIndex = 0; orderIndex < pictureOrder.length; orderIndex += 1) {
    const id = pictureOrder[orderIndex]!;
    const { item, track } = pictureItems.get(id)!;
    if (item.kind === "present") {
      const chain = chainByMember.get(id);
      if (chain !== undefined && chain.emit !== id) continue;
      const contribution = chain?.root ?? pictureRootOf(id);
      if (pictureRoot === undefined) pictureRoot = contribution;
      else {
        const over = `${id}:over`;
        pictureNodes[over] = { kind: "over", inputs: [pictureRoot, contribution] };
        pictureRoot = over;
      }
      continue;
    }

    // Collect maximal contiguous run of adjust items on this track.
    const run: NleAdjustItem[] = [item];
    while (orderIndex + 1 < pictureOrder.length) {
      const nextEntry = pictureItems.get(pictureOrder[orderIndex + 1]!)!;
      if (nextEntry.item.kind !== "adjust" || nextEntry.track.id !== track.id) break;
      run.push(nextEntry.item);
      orderIndex += 1;
    }

    const baseInput = pictureRoot ?? `${composition.id}:transparent`;
    if (pictureRoot === undefined) pictureNodes[baseInput] = { kind: "transparent", spatialDomain: pictureDomain };

    // Sort by clamped start and check whether all items in the track run are non-overlapping.
    const ranged = run
      .map(adjustItem => {
        const { start, end } = limitProgrammeRange({ start: adjustItem.start, end: nleItemEnd(adjustItem) }, duration);
        return { item: adjustItem, start, end };
      })
      .filter(entry => compareExactTemporalValues(entry.start, entry.end) < 0)
      .sort((a, b) => compareExactTemporalValues(a.start, b.start));

    let nonOverlapping = ranged.length >= 2;
    for (let i = 1; nonOverlapping && i < ranged.length; i += 1) {
      if (compareExactTemporalValues(ranged[i - 1]!.end, ranged[i]!.start) > 0) nonOverlapping = false;
    }

    if (nonOverlapping) {
      const lowered: { readonly item: NleAdjustItem; readonly applied: string; readonly start: ExactTemporalValue; readonly end: ExactTemporalValue }[] = [];
      for (const entry of ranged) {
        const context: NlePictureItemLoweringContext = {
          duration,
          domain,
          pictureDomain,
          pictureWindow: undefined,
          processInput: baseInput,
        };
        const unit = lowerPictureItem(project, composition, track, entry.item, host, children, context);
        record?.(composition, track, entry.item, context, unit);
        Object.assign(occurrences, unit.occurrences);
        Object.assign(pictureNodes, unit.pictureNodes);
        lowered.push({
          item: entry.item,
          applied: unit.itemPictureRoots.get(entry.item.id)!,
          start: entry.start,
          end: entry.end,
        });
      }
      pictureRoot = pictureAdjustRun(pictureNodes, baseInput, lowered, duration);
      continue;
    }

    let currentInput = baseInput;
    for (const adjustItem of run) {
      const context: NlePictureItemLoweringContext = {
        duration,
        domain,
        pictureDomain,
        pictureWindow: undefined,
        processInput: currentInput,
      };
      const unit = lowerPictureItem(project, composition, track, adjustItem, host, children, context);
      record?.(composition, track, adjustItem, context, unit);
      Object.assign(occurrences, unit.occurrences);
      Object.assign(pictureNodes, unit.pictureNodes);
      const applied = unit.itemPictureRoots.get(adjustItem.id)!;
      currentInput = pictureAdjust(pictureNodes, currentInput, applied, adjustItem, duration);
    }
    pictureRoot = currentInput;
  }

  if (pictureRoot === undefined) {
    pictureRoot = `${composition.id}:transparent`;
    pictureNodes[pictureRoot] = { kind: "transparent", spatialDomain: pictureDomain };
  }

  return {
    pictureDomain,
    picture: { nodes: pictureNodes, root: pictureRoot, occurrences, placements: Object.fromEntries(placements) },
    transitionPictureRoom: Object.fromEntries(activeTransitions.flatMap(value => {
      const outgoing = movingRoom.get(value.outgoing)?.end;
      const incoming = movingRoom.get(value.incoming)?.start;
      if (outgoing === undefined && incoming === undefined) return [];
      return [[value.id, { ...(outgoing === undefined ? {} : { outgoing }), ...(incoming === undefined ? {} : { incoming }) }]];
    })),
  };
}

function lowerAudioComposition(
  project: NleProject,
  composition: NleComposition,
  duration: ExactTemporalValue,
  domain: LocalTemporalDomain,
  selected: ReturnType<typeof selectNleCompositionOutputs>,
  host: NleRenderResolver,
  children: Map<string, CompilationGraph>,
): AudioGraph | undefined {
  const { audioItems, audioOrder, requiredAudio } = selected;
  if (requiredAudio.size === 0) return undefined;

  const occurrences: Record<string, AudioOccurrence> = {};
  const audioNodes: Record<string, AudioNode> = {};

  const activeCrossfades = composition.audio.crossfades.filter(value => value.enabled !== false
    && requiredAudio.has(value.outgoing) && requiredAudio.has(value.incoming));
  const crossfadeWindows = new Map(activeCrossfades.map(value => [
    value.id, nleTransitionWindow(audioItems.get(value.incoming)!.item.start, value.duration),
  ]));
  const audioWindows = new Map<string, TemporalRange>();
  const extendAudio = (id: string, requested: TemporalRange): void => {
    const item = audioItems.get(id)!.item;
    const current = audioWindows.get(id) ?? { start: item.start, end: nleItemEnd(item) };
    const start = compareExactTemporalValues(requested.start, current.start) < 0 ? requested.start : current.start;
    const end = compareExactTemporalValues(requested.end, current.end) > 0 ? requested.end : current.end;
    if (start === current.start && end === current.end) return;
    audioWindows.set(id, { start, end });
  };
  for (const value of activeCrossfades) {
    const window = crossfadeWindows.get(value.id)!;
    extendAudio(value.outgoing, window);
    extendAudio(value.incoming, window);
  }

  const itemAudioRoots = new Map<string, string>();
  for (const id of requiredAudio) {
    const { item } = audioItems.get(id)!;
    const audioWindow = audioWindows.get(id);
    const root = lowerAudioPresent(project, item, host, children, {
      duration,
      domain,
      ...(audioWindow === undefined ? {} : { audioWindow }),
    }, audioNodes, occurrences);
    itemAudioRoots.set(id, root);
  }

  const crossfadeByOutgoing = new Map(activeCrossfades.map(value => [value.outgoing, value] as const));
  const crossfadeByIncoming = new Map(activeCrossfades.map(value => [value.incoming, value] as const));

  /** Lower an acoustic Crossfade directly to complementary automation envelopes + mix (native in both FFmpeg & WebAudio). */
  const crossfadeRoot = (value: NleAudioCrossfade): string => {
    const outgoing = itemAudioRoots.get(value.outgoing);
    const incoming = itemAudioRoots.get(value.incoming);
    assert(outgoing !== undefined && incoming !== undefined, `NLE Audio Crossfade ${value.id} requires Audio Present Items.`);
    const window = crossfadeWindows.get(value.id)!;
    const clamped = limitProgrammeRange(window, duration);
    const t0 = exactSeconds(window.start);
    const t1 = exactSeconds(window.end);
    const linear = value.curve === "linear";
    const outGain: AudioAutomationTrack = {
      keyframes: [
        { time: t0, value: 1, easing: linear ? "linear" : "equal-power-out" },
        { time: t1, value: 0 },
      ],
    };
    const inGain: AudioAutomationTrack = {
      keyframes: [
        { time: t0, value: 0, easing: linear ? "linear" : "equal-power-in" },
        { time: t1, value: 1 },
      ],
    };
    const outFaded = `${value.id}:out-fade`;
    const outRestricted = `${value.id}:out-range`;
    const inFaded = `${value.id}:in-fade`;
    const inRestricted = `${value.id}:in-range`;
    const mixed = `${value.id}:mix`;
    audioNodes[outFaded] = { kind: "automation", input: outgoing, gain: outGain };
    audioNodes[outRestricted] = { kind: "restrict", input: outFaded, range: { start: structuredClone(clamped.start), end: structuredClone(clamped.end) } };
    audioNodes[inFaded] = { kind: "automation", input: incoming, gain: inGain };
    audioNodes[inRestricted] = { kind: "restrict", input: inFaded, range: { start: structuredClone(clamped.start), end: structuredClone(clamped.end) } };
    audioNodes[mixed] = { kind: "mix", inputs: [outRestricted, inRestricted] };
    return mixed;
  };

  const audioChainByMember = new Map<string, { readonly root: string; readonly emit: string }>();
  for (const first of audioOrder) {
    if (crossfadeByIncoming.has(first) || !crossfadeByOutgoing.has(first)) continue;
    const members: string[] = [];
    const segments: string[] = [];
    let current: string | undefined = first;
    let previous: NleAudioCrossfade | undefined;
    while (current !== undefined) {
      members.push(current);
      const item = audioItems.get(current)!.item;
      const next = crossfadeByOutgoing.get(current);
      const visibleStart = previous === undefined ? item.start : crossfadeWindows.get(previous.id)!.end;
      const visibleEnd = next === undefined ? nleItemEnd(item) : crossfadeWindows.get(next.id)!.start;
      assert(compareExactTemporalValues(visibleStart, visibleEnd) <= 0,
        `NLE Audio Crossfade chain has intersecting windows at Item ${current}.`);
      const clampedVisible = limitProgrammeRange({ start: visibleStart, end: visibleEnd }, duration);
      if (compareExactTemporalValues(clampedVisible.start, clampedVisible.end) < 0) {
        const sourceRoot = itemAudioRoots.get(current);
        if (sourceRoot !== undefined) {
          const restricted = `${current}:crossfade-visible:${segments.length}`;
          audioNodes[restricted] = {
            kind: "restrict",
            input: sourceRoot,
            range: { start: structuredClone(clampedVisible.start), end: structuredClone(clampedVisible.end) },
          };
          segments.push(restricted);
        }
      }
      if (next === undefined) break;
      segments.push(crossfadeRoot(next));
      previous = next;
      current = next.incoming;
    }
    const root = `${first}:crossfade-chain`;
    audioNodes[root] = { kind: "mix", inputs: segments };
    const emit = members.reduce((latest, member) =>
      audioOrder.indexOf(member) > audioOrder.indexOf(latest) ? member : latest, members[0]!);
    for (const member of members) audioChainByMember.set(member, { root, emit });
  }

  const trackAudioInputs = new Map<string, string[]>();
  for (const id of audioOrder) {
    const chain = audioChainByMember.get(id);
    if (chain !== undefined && chain.emit !== id) continue;
    const contribution = chain?.root ?? itemAudioRoots.get(id);
    if (contribution === undefined) continue;
    const trackId = audioItems.get(id)!.track.id;
    trackAudioInputs.set(trackId, [...(trackAudioInputs.get(trackId) ?? []), contribution]);
  }

  const busSends = new Map<string, string[]>();
  const whole = { start: exactTemporalZero(), end: duration };
  for (const track of composition.audio.tracks) {
    if (!track.enabled) continue;
    const inputs = trackAudioInputs.get(track.id);
    if (inputs === undefined || inputs.length === 0) continue;
    let trackRoot = inputs.length === 1 ? inputs[0]! : `${composition.id}:track:${track.id}:sum`;
    if (inputs.length > 1) audioNodes[trackRoot] = { kind: "mix", inputs };
    const trackScope = { id: `${composition.id}:track:${track.id}`, start: exactTemporalZero(), duration };
    for (const process of track.processes ?? []) {
      if (!process.enabled) continue;
      const { resolved, context } = processContext(project, process, trackScope, host);
      trackRoot = audioProcessNode(audioNodes, trackRoot, resolved, context, host, domain, whole);
    }
    if (track.gain === 0 && track.animations?.gain === undefined) continue;
    trackRoot = applyAudioAutomation(
      audioNodes,
      trackRoot,
      `${composition.id}:track:${track.id}:automation`,
      track.gain,
      track.pan,
      track.animations,
      duration,
      0,
    );
    const primaryBus = track.audioBus ?? defaultNleAudioBusId;
    busSends.set(primaryBus, [...(busSends.get(primaryBus) ?? []), trackRoot]);
    for (const send of track.sends ?? []) {
      if (send.gain === 0 && send.animations?.gain === undefined) continue;
      const signal = applyAudioAutomation(
        audioNodes,
        trackRoot,
        `${composition.id}:track:${track.id}:send:${send.to}`,
        send.gain,
        undefined,
        send.animations,
        duration,
        0,
      );
      busSends.set(send.to, [...(busSends.get(send.to) ?? []), signal]);
    }
  }
  if (busSends.size === 0) return undefined;
  const buses = lowerAudioBuses(project, composition, busSends, audioNodes, host, domain, duration);
  return { nodes: audioNodes, occurrences, ...buses };
}

function lowerComposition(
  project: NleProject,
  composition: NleComposition,
  host: NleRenderResolver,
  outputs: NleCompositionOutputs,
  children: Map<string, CompilationGraph>,
  record?: RecordPictureItemLowering,
  selection?: NlePictureSelection,
  asChild = false,
): CompilationGraph {
  const selected = selection?.(composition) ?? selectNleCompositionOutputs(project, composition, outputs);
  const duration = asChild ? selected.sourceEnd : selected.programmeEnd;
  assert(compareExactTemporalValues(duration, exactTemporalZero()) > 0,
    `NLE Composition ${composition.id} has no active Picture or Audio placements in its programme.`);
  const domain = sealLocalTemporalDomain({ id: `${composition.id}:time`, duration });

  const pictureResult = outputs.picture
    ? lowerPictureComposition(project, composition, duration, domain, selected, host, children, record, selection)
    : undefined;
  const audio = outputs.audio
    ? lowerAudioComposition(project, composition, duration, domain, selected, host, children)
    : undefined;

  return {
    id: `${project.id}:${composition.id}`,
    domain,
    ...(pictureResult === undefined ? {} : pictureResult),
    ...(audio === undefined ? {} : { audio }),
  };
}

/** Deterministically project the selected Composition into one closed compilation graph. */
export function lowerNleProject(
  project: NleProject,
  host: NleRenderResolver,
  entry: NleComposition,
  outputs: NleCompositionOutputs,
  record?: RecordPictureItemLowering,
  selection?: NlePictureSelection,
): CompilationGraph {
  assertNleProject(project);
  return sealCompilationGraph(lowerComposition(project, entry, host, outputs, new Map(), record, selection));
}

/** Read one Component Picture on its item-local [0, duration) clock, inside its own Picture extent. */
export function lowerNleComponentPicture(
  project: NleProject,
  composition: NleComposition,
  track: NlePictureTrack,
  item: NleComponentItem,
  host: NleRenderResolver,
): CompilationGraph {
  const { picture: compPicture, duration: compDuration } = resolveComponentPicture(project, track, item, host);
  assert(compPicture.region !== "intrinsic", `NLE Component ${item.id} requires a measured Picture extent.`);
  const zero = exactTemporalZero();
  const domain = sealLocalTemporalDomain({ id: `${composition.id}:${item.id}:preview`, duration: item.duration });
  const localTime = sealLocalTemporalDomain({ id: `${item.id}:time`, duration: item.duration });
  const occurrences: Record<string, PictureOccurrence> = {};
  const pictureNodes: Record<string, PictureNode> = {};

  if (isNleComponentScene(compPicture.visual)) {
    const scene = lowerComponentSceneGraph({
      id: item.id,
      region: compPicture.region,
      scene: compPicture.visual,
      occurrences,
      nodes: pictureNodes,
      parent: domain,
      start: zero,
      duration: item.duration,
      item,
      localTime,
      sourceDuration: compDuration,
      ...(compPicture.animatedParams === undefined ? {} : { animatedParams: compPicture.animatedParams }),
    });
    return sealCompilationGraph({
      id: `${project.id}:${composition.id}:${item.id}`,
      domain,
      pictureDomain: scene.space,
      picture: { root: scene.root, nodes: pictureNodes, occurrences },
    });
  }

  const source = resolvePictureItem(project, track, item, host);
  assert(source.picture !== undefined, `NLE Component ${item.id} requires a Picture source.`);
  const occurrence: PictureOccurrence = {
    id: item.id,
    domain: localTime,
    content: source.content,
    placement: { parent: domain, start: zero, active: { start: zero, end: item.duration } },
    picture: pictureRead(item, localTime, source.picture, undefined),
  };
  occurrences[item.id] = occurrence;
  const compAnim = compPicture.animatedParams;
  if (compPicture.mediaInputs !== undefined && Object.keys(compPicture.mediaInputs).length > 0
    && (isHtmlCanvasVisual(compPicture.visual) || isHtmlShaderVisual(compPicture.visual))) {
    const extraInputs = lowerNamedMediaInputs({
      prefix: item.id,
      mediaInputs: compPicture.mediaInputs,
      occurrences,
      nodes: pictureNodes,
      parent: domain,
      start: zero,
      duration: item.duration,
      targetDomain: source.picture.spatialDomain,
    });
    if (isHtmlCanvasVisual(compPicture.visual)) {
      const compControls = bindScopeAnimatedControls("component-picture", compAnim, zero, item.duration, domain);
      pictureNodes["component-picture"] = {
        kind: "canvas",
        visual: compPicture.visual,
        inputs: extraInputs,
        controlMappings: compControls ?? {},
        ...(compAnim === undefined ? {} : { animatedParams: compAnim }),
        spatialDomain: source.picture.spatialDomain,
        sourceOccurrence: item.id,
      };
    } else {
      const mergedAnim = compAnim === undefined && compPicture.visual.shader.animatedParams === undefined
        ? undefined
        : { ...(compAnim ?? {}), ...(compPicture.visual.shader.animatedParams ?? {}) };
      const compControls = bindScopeAnimatedControls("component-picture", mergedAnim, zero, item.duration, domain);
      const shader = mergedAnim === undefined
        ? compPicture.visual.shader
        : { ...compPicture.visual.shader, animatedParams: mergedAnim };
      pictureNodes["component-picture"] = {
        kind: "shader",
        shader,
        inputs: extraInputs,
        controlMappings: compControls ?? {},
        spatialDomain: source.picture.spatialDomain,
        sourceOccurrence: item.id,
        ...(compPicture.visual.dependencies === undefined ? {} : { dependencies: compPicture.visual.dependencies }),
      };
    }
  } else {
    const shaderAnim = isHtmlShaderVisual(compPicture.visual) ? compPicture.visual.shader.animatedParams : undefined;
    const mergedAnim = compAnim === undefined && shaderAnim === undefined
      ? undefined
      : { ...(compAnim ?? {}), ...(shaderAnim ?? {}) };
    const compControls = bindScopeAnimatedControls("component-picture", mergedAnim, zero, item.duration, domain);
    pictureNodes["component-picture"] = {
      kind: "use",
      occurrence: item.id,
      ...(compControls === undefined ? {} : { controlMappings: compControls }),
      ...(compAnim === undefined ? {} : { animatedParams: compAnim }),
    };
  }
  return sealCompilationGraph({
    id: `${project.id}:${composition.id}:${item.id}`,
    domain,
    pictureDomain: source.picture.spatialDomain,
    picture: { root: "component-picture", nodes: pictureNodes, occurrences },
  });
}
