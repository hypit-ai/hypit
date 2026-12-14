import { resolvedMediaSource } from "./media.js";
import { invertSpatialMap, sealLocalSpatialDomain, type LocalSpatialDomain } from "./spatial.js";
import type {
  PictureNode,
  PictureOccurrence,
  PictureRead,
  ResolvedSource,
} from "./types.js";
import type { HtmlPictureAnimatedTrack } from "@hypit/picture-program";
import {
  isNleComponentScene,
  type NleComponentScene,
  type NlePictureInputPortSpec,
} from "../render-contribution.js";
import {
  compareExactTemporalValues,
  composeTemporalMaps,
  exactTemporalZero,
  sealLocalTemporalDomain,
  sealTemporalMap,
  type ExactTemporalValue,
  type LocalTemporalDomain,
  type TemporalMap,
} from "@hypit/temporal/algebra";
import {
  nleTimeMappingRequiredDuration,
  resolveNleComponentItem,
  resolveNleProcessTime,
} from "../../index.js";
import type {
  NleAnimationCompileContext,
  NleCanvas,
  NleComponentItem,
  NlePictureFit,
  NlePicturePresentItem,
  NlePictureTrack,
  NleProject,
  NleTimeMapping,
} from "../../index.js";
import type { NleRenderResolver } from "./resolve.js";
import {
  assert,
  bindScopeAnimatedControls,
  compileAnimationMap,
  describePictureInputs,
  mergeAnimatedControlNames,
  operatorControlMapping,
  pictureRead,
  resolveAssetResources,
  shutterTemporalProgram,
  type PictureInputLoweringEnv,
  type ProcessContext,
} from "./lower-animations.js";
import {
  lowerMediaInputNode,
  lowerNamedMediaInputs,
  lowerPictureInputNode,
  pictureEffectNode,
  type PictureEffect,
} from "./lower-processes.js";

export function resolveComponentPicture(project: NleProject, track: NlePictureTrack | undefined,
  item: NleComponentItem, host: NleRenderResolver, compositionCanvas?: NleCanvas, animContext?: NleAnimationCompileContext) {
  const resources = resolveAssetResources(item.assets, host) ?? { media: {}, assets: {} };
  const bounds = host.componentDefinitions.resolve(project, item);
  const requested = nleTimeMappingRequiredDuration(item.sourceTime);
  const declared = item.sourceDuration;
  const requiredBase = declared !== undefined && compareExactTemporalValues(declared, requested) > 0 ? declared : requested;
  const requiredDuration = compareExactTemporalValues(requiredBase, exactTemporalZero()) > 0
    ? requiredBase : bounds.kind === "timed" && bounds.duration !== undefined ? bounds.duration : item.duration;
  const resolved = resolveNleComponentItem(project, item);
  const declaredPorts = host.pictureInputPorts("component", resolved.component, `Item ${resolved.id}`);
  const pictureInputs = describePictureInputs(project, resolved.pictureInputs, declaredPorts, host, compositionCanvas);
  const compiledAnimations = compileAnimationMap(resolved.animations, resolved.duration, animContext);
  return {
    picture: host.resolveComponent(resolved, {
      ...resources,
      ...(pictureInputs === undefined ? {} : { pictureInputs }),
      ...(compiledAnimations === undefined ? {} : { compiledAnimations }),
    }),
    declaredPorts,
    duration: bounds.kind === "timed" ? bounds.duration ?? requiredDuration : undefined,
  };
}

export function resolvePictureItem(
  project: NleProject,
  track: NlePictureTrack | undefined,
  item: NlePicturePresentItem,
  host: NleRenderResolver,
  compositionCanvas?: NleCanvas,
  animContext?: NleAnimationCompileContext,
): ResolvedSource {
  if (item.source === "media") {
    const media = host.resolveMedia(item.asset);
    return resolvedMediaSource(`${item.id}:source`, media, item.asset.path);
  }
  assert(item.source === "component", `NLE Item ${item.id} is not a resolvable Media or Component source.`);
  const { picture: { region, visual }, duration } = resolveComponentPicture(project, track, item, host, compositionCanvas, animContext);
  assert(!isNleComponentScene(visual), `NLE Item ${item.id} scene Component must be lowered via lowerComponentScene.`);
  return {
    content: { kind: "visual", visual },
    picture: {
      spatialDomain: { id: `${item.id}:source-space`, region },
      ...(duration === undefined ? {} : { time: { id: `${item.id}:source-time`, duration } }),
    },
  };
}


export function lowerComponentSceneGraph(input: {
  readonly id: string;
  readonly region: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly scene: NleComponentScene;
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly nodes: Record<string, PictureNode>;
  readonly parent: LocalTemporalDomain;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly scope: { readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue };
  readonly item: NleComponentItem;
  readonly localTime: LocalTemporalDomain;
  readonly sourceDuration: ExactTemporalValue | undefined;
  readonly declaredPorts?: readonly NlePictureInputPortSpec[];
  readonly env: PictureInputLoweringEnv;
  readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
  readonly itemClock?: TemporalMap;
  readonly window?: NleTimeMapping;
  readonly compScope?: { readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue };
}): { readonly root: string; readonly space: LocalSpatialDomain } {
  const {
    id, region, scene, occurrences, nodes, parent, start, duration, scope,
    item, localTime, sourceDuration, declaredPorts, env, animatedParams, itemClock, window, compScope,
  } = input;
  const zero = exactTemporalZero();
  const sceneSpace = sealLocalSpatialDomain({ id: `${id}:source-space`, region });
  const layerSourceTime = sourceDuration === undefined ? undefined : sealLocalTemporalDomain({ id: `${id}:scene-time`, duration: sourceDuration });
  const sceneScopeContext: ProcessContext = {
    scope: { id, start, duration },
    parameters: {},
    controlDuration: duration,
  };
  const layerOutputsById = new Map<string, string>();
  const portSpecsByName = new Map((declaredPorts ?? []).map(port => [port.name, port] as const));

  const lowerScenePicturePort = (
    prefix: string,
    portName: string,
    targetDomain: LocalSpatialDomain,
    fitOverride?: NlePictureFit,
  ): string => {
    const bound = item.pictureInputs?.[portName];
    if (bound === undefined) {
      const emptyId = `${prefix}:unbound`;
      nodes[emptyId] = { kind: "transparent", spatialDomain: targetDomain };
      return emptyId;
    }
    const portSpec = portSpecsByName.get(portName);
    return lowerPictureInputNode({
      prefix,
      pictureInput: bound,
      env,
      occurrences,
      nodes,
      parent,
      start,
      duration,
      scope,
      targetDomain,
      defaultFit: fitOverride ?? portSpec?.defaultFit ?? "fill",
      space: portSpec?.space ?? "frame",
    });
  };

  const resolveLayerPictureInputs = (
    layerPrefix: string,
    bindings: Readonly<Record<string, string>> | undefined,
    targetDomain: LocalSpatialDomain,
  ): Record<string, string> => {
    const resolved: Record<string, string> = {};
    if (bindings === undefined) return resolved;
    for (const [localName, portName] of Object.entries(bindings)) {
      resolved[localName] = lowerScenePicturePort(`${layerPrefix}:pic-in:${localName}`, portName, targetDomain);
    }
    return resolved;
  };

  const resolveLayerInputs = (
    layerInputs: Readonly<Record<string, string>> | undefined,
    label: string,
  ): Record<string, string> => {
    const resolved: Record<string, string> = {};
    if (layerInputs === undefined) return resolved;
    for (const [name, targetLayerId] of Object.entries(layerInputs)) {
      const targetNode = layerOutputsById.get(targetLayerId);
      assert(targetNode !== undefined, `${label} layerInput "${name}" references unknown or non-preceding scene layer "${targetLayerId}".`);
      resolved[name] = targetNode;
    }
    return resolved;
  };

  const lowerLayers = (
    layers: readonly NleComponentScene["layers"][number][],
    containerSpace: LocalSpatialDomain,
    containerPrefix: string,
    isolate: boolean,
  ): string => {
    const containerRect = containerSpace.region;
    const visibleRoots: string[] = [];

    for (const layer of layers) {
      const layerPrefix = `${id}:layer:${layer.id}`;
      const rect = layer.rect ?? containerRect;
      const sameRect = rect.x === containerRect.x && rect.y === containerRect.y
        && rect.width === containerRect.width && rect.height === containerRect.height;
      const layerSpace = sameRect
        ? containerSpace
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
      } else if (layer.content.kind === "picture-input") {
        nodeRoot = lowerScenePicturePort(
          `${layerPrefix}:pic-in`,
          layer.content.input,
          layerSpace,
          layer.fit ?? layer.content.fit,
        );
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
        const mediaExtraInputs = lowerNamedMediaInputs({
          prefix: layerPrefix,
          mediaInputs: layer.content.mediaInputs,
          occurrences,
          nodes,
          parent,
          start,
          duration,
          targetDomain: layerSpace,
        });
        const layerExtraInputs = resolveLayerInputs(layer.content.layerInputs, `NLE Item ${item.id} scene layer ${layer.id}`);
        const picExtraInputs = resolveLayerPictureInputs(layerPrefix, layer.content.pictureInputs, layerSpace);
        const extraInputs = { ...mediaExtraInputs, ...layerExtraInputs, ...picExtraInputs };
        if (Object.keys(extraInputs).length === 0) {
          nodeRoot = `${layerPrefix}:use`;
          const layerControls = bindScopeAnimatedControls(nodeRoot, animatedParams, start, duration, parent, itemClock, compScope);
          nodes[nodeRoot] = {
            kind: "use",
            occurrence: occId,
            ...(layerControls === undefined ? {} : { controlMappings: layerControls }),
            ...(animatedParams === undefined ? {} : { animatedParams }),
          };
        } else {
          nodeRoot = `${layerPrefix}:canvas`;
          const layerControls = bindScopeAnimatedControls(nodeRoot, animatedParams, start, duration, parent, itemClock, compScope);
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
      } else if (layer.content.kind === "shader") {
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
        const mediaExtraInputs = lowerNamedMediaInputs({
          prefix: layerPrefix,
          mediaInputs: layer.content.mediaInputs,
          occurrences,
          nodes,
          parent,
          start,
          duration,
          targetDomain: layerSpace,
        });
        const layerExtraInputs = resolveLayerInputs(layer.content.layerInputs, `NLE Item ${item.id} scene layer ${layer.id}`);
        const picExtraInputs = resolveLayerPictureInputs(layerPrefix, layer.content.pictureInputs, layerSpace);
        const extraInputs = { ...mediaExtraInputs, ...layerExtraInputs, ...picExtraInputs };
        if (Object.keys(extraInputs).length === 0) {
          nodeRoot = `${layerPrefix}:use`;
          const mergedAnim = animatedParams === undefined && layer.content.visual.shader.animatedParams === undefined
            ? undefined
            : { ...(animatedParams ?? {}), ...(layer.content.visual.shader.animatedParams ?? {}) };
          const layerControls = bindScopeAnimatedControls(nodeRoot, mergedAnim, start, duration, parent, itemClock, compScope);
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
          const layerControls = bindScopeAnimatedControls(nodeRoot, mergedAnim, start, duration, parent, itemClock, compScope);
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
      } else {
        nodeRoot = lowerLayers(layer.content.layers, layerSpace, `${layerPrefix}:group`, layer.content.isolate !== false);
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
        const controlNames = mergeAnimatedControlNames(layer.controls ?? ["time"], layer.spatial.animatedParams) ?? ["time"];
        const mapping = resolveNleProcessTime(undefined, duration);
        const compMapping = resolveNleProcessTime(undefined, parent.duration);
        const controlMappings = Object.fromEntries(controlNames.map(name => {
          if (name === "comp") {
            return [name, operatorControlMapping(compMapping, exactTemporalZero(), parent, { id: `${spatialId}:comp`, duration: parent.duration })];
          }
          const control: LocalTemporalDomain = { id: `${spatialId}:${name}`, duration };
          const mapped = itemClock === undefined
            ? operatorControlMapping(mapping, start, parent, control)
            : composeTemporalMaps(itemClock, sealTemporalMap({ stages: [{
              target: itemClock.stages[0]!.source, source: control, pieces: mapping.pieces,
            }] }));
          return [name, mapped];
        }));
        nodes[spatialId] = {
          kind: "spatial",
          input: nodeRoot,
          spatial: layer.spatial,
          controlMappings,
        };
        nodeRoot = spatialId;
      }

      if (layer.clip === true) {
        const clipId = `${layerPrefix}:clip`;
        nodes[clipId] = { kind: "crop", input: nodeRoot, region: layerSpace.region };
        nodeRoot = clipId;
      }

      if (layer.opacity !== undefined && layer.opacity < 1) {
        const opacityId = `${layerPrefix}:opacity`;
        nodes[opacityId] = {
          kind: "composite",
          input: nodeRoot,
          opacity: layer.opacity,
        };
        nodeRoot = opacityId;
      }

      if (layer.motionBlur !== undefined) {
        const blurId = `${layerPrefix}:motion-blur`;
        nodes[blurId] = {
          kind: "temporal",
          input: nodeRoot,
          temporal: shutterTemporalProgram(layer.motionBlur),
        };
        nodeRoot = blurId;
      }

      // Register the local-space DAG output before parent placement and parent blendMode.
      layerOutputsById.set(layer.id, nodeRoot);

      if (layer.offscreen === true) continue;

      if (!sameRect) {
        const placedId = `${layerPrefix}:place`;
        nodes[placedId] = {
          kind: "remap",
          input: nodeRoot,
          mapping: invertSpatialMap({
            target: layerSpace,
            source: containerSpace,
            transform: { kind: "affine", xx: 1, xy: 0, yx: 0, yy: 1, tx: rect.x, ty: rect.y },
          }),
        };
        nodeRoot = placedId;
      }

      if (layer.blendMode !== undefined && layer.blendMode !== "normal") {
        const blendId = `${layerPrefix}:blend`;
        nodes[blendId] = {
          kind: "composite",
          input: nodeRoot,
          blendMode: layer.blendMode,
        };
        nodeRoot = blendId;
      }

      visibleRoots.push(nodeRoot);
    }

    if (visibleRoots.length === 0) {
      const emptyId = `${containerPrefix}-empty`;
      nodes[emptyId] = { kind: "transparent", spatialDomain: containerSpace };
      return emptyId;
    }
    if (visibleRoots.length === 1) {
      const singleId = visibleRoots[0]!;
      const singleNode = nodes[singleId];
      if (!isolate || singleNode?.kind !== "composite" || singleNode.blendMode === undefined) {
        return singleId;
      }
    }
    const overId = `${containerPrefix}-over`;
    nodes[overId] = {
      kind: "over",
      inputs: visibleRoots,
      ...(isolate ? { isolate: true } : {}),
    };
    return overId;
  };

  return { root: lowerLayers(scene.layers, sceneSpace, `${id}:scene`, true), space: sceneSpace };
}

