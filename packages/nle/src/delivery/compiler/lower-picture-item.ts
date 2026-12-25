import { pictureItemClock, selectItemPictureSource } from "./transition-picture-time.js";
import { sealCompilationGraph } from "./program.js";
import { invertSpatialMap, type LocalSpatialDomain } from "./spatial.js";
import type {
  CompilationGraph,
  NlePicturePlacementPart,
  NleTransitionPictureEdgeRoom,
  PictureNode,
  PictureOccurrence,
} from "./types.js";
import type { PictureAnimatedTrack } from "@hypit/picture-program";
import {
  compareExactTemporalValues,
  exactTemporalRational,
  exactTemporalZero,
  formatExactRationalWire,
  sealLocalTemporalDomain,
  sealTemporalMap,
  subtractExactTemporalValues,
  type LocalTemporalDomain,
  type TemporalMap,
  type TemporalRange,
} from "@hypit/temporal/algebra";
import {
  DEFAULT_NLE_PERSPECTIVE,
  compileNleAnimatedTrack,
  findNleComposition,
  hasNlePicture25d,
  isNlePictureBackfaceCulled,
  nleCompositionSourceMap,
  nleItemEnd,
  nlePictureModel4x4,
  nleProject25dAboutCenter,
  nleVisibleCompositionTime,
  normalizeNlePictureFrame,
  normalizeNlePictureTransform,
  resolveNleProcessTime,
} from "../../index.js";
import type {
  NleComposition,
  NlePictureColorSpace,
  NlePictureItem,
  NlePicturePresentItem,
  NlePictureTrack,
  NleProject,
} from "../../index.js";
import type { NleRenderResolver } from "./resolve.js";
import {
  assert,
  bindScopeAnimatedControls,
  compileRigChain,
  compileStackTransformChain,
  createCompositionAnimationContext,
  fitItemPicture,
  hasStackTransform,
  itemSpace,
  limitProgrammeRange,
  operatorControlMapping,
  pictureRead,
  placementMap,
  preimageRanges,
  shutterTemporalProgram,
  type LowerCompositionFn,
  type NlePictureItemLoweringContext,
  type NlePictureItemLoweringResult,
  type PictureInputLoweringEnv,
  type RecordPictureItemLowering,
} from "./lower-animations.js";
import {
  applyEffectMask,
  pictureProcessContext,
  pictureProcessNode,
} from "./lower-processes.js";
import {
  lowerComponentPictureSource,
  resolvePictureItem,
} from "./lower-component-scene.js";

export function lowerPicturePresentWithLower(
  project: NleProject,
  composition: NleComposition,
  track: NlePictureTrack | undefined,
  item: NlePicturePresentItem,
  host: NleRenderResolver,
  children: Map<string, CompilationGraph>,
  context: NlePictureItemLoweringContext,
  record: RecordPictureItemLowering | undefined,
  lowerChildComposition: LowerCompositionFn,
): NlePictureItemLoweringResult {
  const { duration, domain, pictureDomain, pictureWindow } = context;
  const animContext = createCompositionAnimationContext(composition, duration);
  const env: PictureInputLoweringEnv = {
    project,
    host,
    children,
    pictureDomain,
    lowerChildComposition,
    ...(composition.picture.colorSpace === undefined ? {} : { colorSpace: composition.picture.colorSpace }),
    ...(context.signalRoots === undefined ? {} : { signalRoots: context.signalRoots }),
    ...(record === undefined ? {} : { record }),
    ...(context.selection === undefined ? {} : { selection: context.selection }),
  };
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
  const frame = normalizeNlePictureFrame(item.picture.frame);
  const transform = normalizeNlePictureTransform(item.picture.transform);
  const extendedSource = (source: LocalTemporalDomain, readable?: readonly TemporalRange[]) => localRange === undefined
    ? item.sourceTime : selectItemPictureSource(item.sourceTime, authoredTime, source, localRange, readable, (edge, observation) => {
      const room = movingRoom.get(id) ?? {};
      room[edge] = item.source === "component" ? { duration: observation.duration } : observation;
      movingRoom.set(id, room);
    });

  const placePicture = (input: string, space: LocalSpatialDomain) => {
    const picture = item.picture;
    const animations = picture.animations;
    const localPicture = itemSpace(item, frame);
    const fitted = `${id}:picture-fitted`;
    const placed = `${id}:picture-placed`;
    const restricted = `${id}:picture-range`;
    const hasSizeAnim = animations !== undefined && (
      animations.size !== undefined || animations.width !== undefined || animations.height !== undefined
    );
    const hasFramingAnim = animations !== undefined && (
      hasSizeAnim
      || animations.content !== undefined || animations.contentX !== undefined || animations.contentY !== undefined
      || animations.cropLeft !== undefined || animations.cropTop !== undefined
      || animations.cropRight !== undefined || animations.cropBottom !== undefined
    );
    const hasAnchorAnim = animations !== undefined && (
      animations.anchor !== undefined || animations.anchorX !== undefined || animations.anchorY !== undefined
    );
    let root: string;
    if (!hasFramingAnim) {
      root = fitItemPicture(pictureNodes, placements, item, input, fitted, localPicture, space);
    } else {
      const toLocal = `${fitted}:to-local`;
      pictureNodes[toLocal] = {
        kind: "remap",
        input,
        mapping: invertSpatialMap({
          target: space,
          source: localPicture,
          transform: { kind: "affine", xx: 1, xy: 0, yx: 0, yy: 1, tx: 0, ty: 0 },
        }),
      };
      const framingParams: Record<string, PictureAnimatedTrack> = {};
      if (animations?.size !== undefined) framingParams.size = compileNleAnimatedTrack(animations.size, item.duration, 0, animContext);
      if (animations?.width !== undefined) framingParams.width = compileNleAnimatedTrack(animations.width, item.duration, 0, animContext);
      if (animations?.height !== undefined) framingParams.height = compileNleAnimatedTrack(animations.height, item.duration, 0, animContext);
      if (animations?.content !== undefined) framingParams.content = compileNleAnimatedTrack(animations.content, item.duration, 0, animContext);
      if (animations?.contentX !== undefined) framingParams.contentX = compileNleAnimatedTrack(animations.contentX, item.duration, 0, animContext);
      if (animations?.contentY !== undefined) framingParams.contentY = compileNleAnimatedTrack(animations.contentY, item.duration, 0, animContext);
      if (animations?.cropLeft !== undefined) framingParams.cropLeft = compileNleAnimatedTrack(animations.cropLeft, item.duration, 0, animContext);
      if (animations?.cropTop !== undefined) framingParams.cropTop = compileNleAnimatedTrack(animations.cropTop, item.duration, 0, animContext);
      if (animations?.cropRight !== undefined) framingParams.cropRight = compileNleAnimatedTrack(animations.cropRight, item.duration, 0, animContext);
      if (animations?.cropBottom !== undefined) framingParams.cropBottom = compileNleAnimatedTrack(animations.cropBottom, item.duration, 0, animContext);
      const framingControls = bindScopeAnimatedControls(fitted, framingParams, item.start, item.duration, domain, placementClock) ?? {};
      pictureNodes[fitted] = {
        kind: "spatial",
        input: toLocal,
        controlMappings: framingControls,
        spatial: {
          builtinEvaluator: "nle-framing",
          animatedParams: framingParams,
          data: {
            hasSize: animations?.size !== undefined,
            hasContent: animations?.content !== undefined,
            base: {
              srcX: space.region.x,
              srcY: space.region.y,
              srcW: space.region.width,
              srcH: space.region.height,
              fit: frame.fit,
              width: frame.width,
              height: frame.height,
              contentX: frame.contentX ?? 0.5,
              contentY: frame.contentY ?? 0.5,
              cropLeft: frame.cropLeft ?? 0,
              cropTop: frame.cropTop ?? 0,
              cropRight: frame.cropRight ?? 0,
              cropBottom: frame.cropBottom ?? 0,
            },
          },
        },
      };
      root = fitted;
    }
    for (const process of picture.processes ?? []) {
      if (!process.enabled) continue;
      const { resolved, context: procCtx, declaredPorts } = pictureProcessContext(project, process, item, host, composition.picture.canvas, animContext);
      const applied = pictureProcessNode(
        pictureNodes, occurrences, root, resolved, procCtx, declaredPorts, env, domain, localPicture, placementClock, pictureRange,
        effectNode => placements.set(effectNode, { kind: "process", item: id, process: process.id }),
        false,
        animContext,
        hasSizeAnim,
      );
      root = applied;
    }
    if (context.inSpace3d === true) {
      pictureNodes[restricted] = { kind: "restrict", input: root, range: pictureRange };
      itemPictureRoots.set(id, restricted);
      return;
    }
    const hasSpatialAnim = animations !== undefined && (
      animations.position !== undefined || animations.x !== undefined || animations.y !== undefined || animations.z !== undefined
      || hasSizeAnim || hasAnchorAnim
      || animations.scale !== undefined || animations.scaleX !== undefined || animations.scaleY !== undefined
      || animations.rotationX !== undefined || animations.rotationY !== undefined
      || animations.rotationZ !== undefined || animations.perspective !== undefined
    );
    const hasOpacityAnim = animations?.opacity !== undefined;
    const hasParent = transform?.parent !== undefined;
    const inheritedStacks = (context.inheritedStacks ?? []).filter(hasStackTransform);
    const hasInherited = inheritedStacks.length > 0;
    const has25d = hasNlePicture25d(transform);
    const blendMode = picture.blendMode;
    const motionBlur = picture.motionBlur;

    const makeAnimControls = (
      controlPrefix: string,
      params: Readonly<Record<string, PictureAnimatedTrack>>,
      forceComp: boolean,
    ): Readonly<Record<string, TemporalMap>> => {
      const mapped = bindScopeAnimatedControls(controlPrefix, params, item.start, item.duration, domain, placementClock) ?? {};
      if (!forceComp || mapped.comp !== undefined) return mapped;
      return {
        ...mapped,
        comp: operatorControlMapping(
          resolveNleProcessTime(undefined, domain.duration),
          exactTemporalZero(),
          domain,
          { id: `${controlPrefix}:comp`, duration: domain.duration },
        ),
      };
    };

    // Stage 3 (Spatial pose): strictly orthogonal to opacity and blendMode.
    let composed: string;
    let staticCulled = false;
    if (hasSpatialAnim || hasParent || hasInherited) {
      pictureNodes[placed] = {
        kind: "remap",
        input: root,
        mapping: invertSpatialMap({
          target: localPicture,
          source: pictureDomain,
          transform: { kind: "affine", xx: 1, xy: 0, yx: 0, yy: 1, tx: 0, ty: 0 },
        }),
      };
      const animatedParams: Record<string, PictureAnimatedTrack> = {};
      if (animations?.position !== undefined) animatedParams.position = compileNleAnimatedTrack(animations.position, item.duration, 0, animContext);
      if (animations?.x !== undefined) animatedParams.x = compileNleAnimatedTrack(animations.x, item.duration, 0, animContext);
      if (animations?.y !== undefined) animatedParams.y = compileNleAnimatedTrack(animations.y, item.duration, 0, animContext);
      if (animations?.z !== undefined) animatedParams.z = compileNleAnimatedTrack(animations.z, item.duration, 0, animContext);
      if (animations?.size !== undefined) animatedParams.size = compileNleAnimatedTrack(animations.size, item.duration, 0, animContext);
      if (animations?.width !== undefined) animatedParams.width = compileNleAnimatedTrack(animations.width, item.duration, 0, animContext);
      if (animations?.height !== undefined) animatedParams.height = compileNleAnimatedTrack(animations.height, item.duration, 0, animContext);
      if (animations?.anchor !== undefined) animatedParams.anchor = compileNleAnimatedTrack(animations.anchor, item.duration, 0, animContext);
      if (animations?.anchorX !== undefined) animatedParams.anchorX = compileNleAnimatedTrack(animations.anchorX, item.duration, 0, animContext);
      if (animations?.anchorY !== undefined) animatedParams.anchorY = compileNleAnimatedTrack(animations.anchorY, item.duration, 0, animContext);
      if (animations?.scale !== undefined) animatedParams.scale = compileNleAnimatedTrack(animations.scale, item.duration, 0, animContext);
      if (animations?.scaleX !== undefined) animatedParams.scaleX = compileNleAnimatedTrack(animations.scaleX, item.duration, 0, animContext);
      if (animations?.scaleY !== undefined) animatedParams.scaleY = compileNleAnimatedTrack(animations.scaleY, item.duration, 0, animContext);
      if (animations?.rotationX !== undefined) animatedParams.rotationX = compileNleAnimatedTrack(animations.rotationX, item.duration, 0, animContext);
      if (animations?.rotationY !== undefined) animatedParams.rotationY = compileNleAnimatedTrack(animations.rotationY, item.duration, 0, animContext);
      if (animations?.rotationZ !== undefined) animatedParams.rotationZ = compileNleAnimatedTrack(animations.rotationZ, item.duration, 0, animContext);
      if (animations?.perspective !== undefined) animatedParams.perspective = compileNleAnimatedTrack(animations.perspective, item.duration, 0, animContext);
      const stackBundle = hasInherited ? compileStackTransformChain(inheritedStacks, duration, "s_", animContext) : undefined;
      if (stackBundle !== undefined) Object.assign(animatedParams, stackBundle.animatedParams);
      const rigRoots = [
        ...(hasParent ? [transform!.parent!] : []),
        ...(stackBundle?.parentRigs ?? []),
      ];
      const rigBundle = rigRoots.length > 0 ? compileRigChain(composition, rigRoots, animContext) : undefined;
      if (rigBundle !== undefined) Object.assign(animatedParams, rigBundle.animatedParams);
      const animated = `${id}:picture-animate`;
      pictureNodes[animated] = {
        kind: "spatial",
        input: placed,
        controlMappings: makeAnimControls(animated, animatedParams, hasParent || hasInherited),
        spatial: {
          builtinEvaluator: "nle-world-transform",
          ...(Object.keys(animatedParams).length > 0 ? { animatedParams } : {}),
          data: {
            hasPosition: animations?.position !== undefined,
            hasSize: animations?.size !== undefined,
            hasAnchor: animations?.anchor !== undefined,
            hasScale: animations?.scale !== undefined,
            autoOrient: animations?.position?.autoOrient === true,
            canvasCx: composition.picture.canvas.width * 0.5,
            canvasCy: composition.picture.canvas.height * 0.5,
            compDuration: formatExactRationalWire(exactTemporalRational(duration)),
            ...(hasParent ? { parentRig: transform!.parent } : {}),
            ...(rigBundle !== undefined ? { rigs: rigBundle.rigs } : {}),
            ...(stackBundle !== undefined ? { inheritedStacks: stackBundle.stacks } : {}),
            base: {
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
              perspective: transform?.perspective ?? DEFAULT_NLE_PERSPECTIVE,
              backfaceVisible: transform?.backfaceVisible !== false,
              mirrored: transform?.mirrored === true,
              anchorX: transform?.anchorX ?? 0.5,
              anchorY: transform?.anchorY ?? 0.5,
            },
          },
        },
      };
      composed = animated;
    } else if (has25d) {
      pictureNodes[placed] = {
        kind: "remap",
        input: root,
        mapping: invertSpatialMap({
          target: localPicture,
          source: pictureDomain,
          transform: { kind: "affine", xx: 1, xy: 0, yx: 0, yy: 1, tx: 0, ty: 0 },
        }),
      };
      staticCulled = isNlePictureBackfaceCulled(transform, frame, composition.picture.canvas);
      const poseId = `${id}:picture-25d`;
      placements.set(poseId, { kind: "position", item: id });
      const transform4x4 = nleProject25dAboutCenter(
        nlePictureModel4x4(frame, transform),
        composition.picture.canvas,
        transform?.perspective ?? DEFAULT_NLE_PERSPECTIVE,
      );
      pictureNodes[poseId] = {
        kind: "spatial",
        input: placed,
        controlMappings: {},
        spatial: {
          state: staticCulled ? { opacity: 0 } : { transform: transform4x4 },
        },
      };
      composed = poseId;
    } else {
      pictureNodes[placed] = { kind: "remap", input: root, mapping: placementMap(pictureDomain, localPicture, item) };
      placements.set(placed, { kind: "position", item: id });
      composed = placed;
    }

    // Optional shutter motion blur wraps the spatial pose before opacity / blend compositing.
    if (!staticCulled && motionBlur !== undefined) {
      const blurred = `${id}:picture-motion-blur`;
      pictureNodes[blurred] = { kind: "temporal", input: composed, temporal: shutterTemporalProgram(motionBlur) };
      composed = blurred;
    }

    // Stage 4 (Opacity + Blend): identical across static 2D, static 2.5D, and animated spatial items.
    if (hasOpacityAnim) {
      const compiledOpacity = compileNleAnimatedTrack(animations!.opacity!, item.duration, 0, animContext);
      const opacityId = `${id}:picture-opacity`;
      placements.set(opacityId, { kind: "opacity", item: id });
      pictureNodes[opacityId] = {
        kind: "spatial",
        input: composed,
        controlMappings: makeAnimControls(opacityId, { opacity: compiledOpacity }, false),
        spatial: {
          builtinEvaluator: "nle-opacity",
          animatedParams: { opacity: compiledOpacity },
          data: { opacity: picture.opacity ?? 1 },
        },
      };
      composed = opacityId;
    }
    const opacity = picture.opacity;
    const needStaticOpacity = !hasOpacityAnim && opacity !== undefined && opacity < 1;
    const needBlend = !staticCulled && blendMode !== undefined && blendMode !== "normal";
    if (needStaticOpacity || needBlend) {
      const composited = `${id}:picture-composite`;
      pictureNodes[composited] = {
        kind: "composite",
        input: composed,
        ...(needStaticOpacity ? { opacity } : {}),
        ...(needBlend ? { blendMode } : {}),
      };
      placements.set(composited, { kind: "composite", item: id });
      composed = composited;
    }
    pictureNodes[restricted] = { kind: "restrict", input: composed, range: pictureRange };
    itemPictureRoots.set(id, restricted);
  };

  if (item.source === "composition") {
    const source = findNleComposition(project, item.composition);
    const key = `${source.id}:picture`;
    let child = children.get(key);
    if (child === undefined) {
      const lowered = lowerChildComposition(project, source, host, { picture: true, audio: false }, children, record, context.selection, true);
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
          mapping: sealTemporalMap({
            stages: [{
              target: pictureTime,
              source: child.domain,
              pieces: handles.pieces,
              ...(handles.posterize === undefined ? {} : { posterize: handles.posterize }),
            }],
          }) };
        input = `${id}:composition-picture-with-handles`;
        pictureNodes[input] = { kind: "over", inputs: nodes };
      }
    }
    const parentCs: NlePictureColorSpace = composition.picture.colorSpace ?? "srgb";
    const childCs: NlePictureColorSpace = source.picture.colorSpace ?? "srgb";
    if (parentCs !== childCs) {
      const converted = `${id}:composition-cs`;
      pictureNodes[converted] = {
        kind: "color-space-convert",
        input,
        direction: parentCs === "linear-srgb" ? "srgb-to-linear" : "linear-to-srgb",
      };
      input = converted;
    }
    placePicture(input, child.pictureDomain!);
    return finish();
  }

  if (item.source === "component") {
    const compStart = localRange === undefined ? item.start : pictureRange.start;
    const compTime = localRange === undefined ? authoredTime : pictureTime;
    const bounds = host.componentDefinitions.resolve(project, item);
    const compDuration = bounds.kind === "timed" ? (bounds.duration ?? item.duration) : undefined;
    const compWindow = itemClock === undefined || compDuration === undefined
      ? undefined
      : extendedSource(sealLocalTemporalDomain({ id: `${id}:source-time`, duration: compDuration }));
    const lowered = lowerComponentPictureSource({
      project,
      item,
      host,
      compositionCanvas: composition.picture.canvas,
      animContext,
      occurrences,
      nodes: pictureNodes,
      domain,
      localTime: compTime,
      start: compStart,
      scope: { start: item.start, duration: item.duration },
      env,
      occurrenceId: localRange === undefined ? id : `${id}:picture-read`,
      rootNodeId: `${id}:picture`,
      blurNodeId: `${id}:component-motion-blur`,
      ...(placementClock === undefined ? {} : { placementClock }),
      ...(compWindow === undefined ? {} : { window: compWindow }),
    });
    placePicture(lowered.root, lowered.space);
    return finish();
  }

  const resolved = resolvePictureItem(project, track, item, host, composition.picture.canvas, animContext);
  const picture = resolved.picture;
  assert(picture !== undefined, `NLE Item ${id} requires a Picture source.`);
  const reconstruction = item.source === "media" ? item.reconstruction : undefined;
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
  pictureNodes[input] = {
    kind: "use",
    occurrence: pictureId,
  };
  placePicture(input, picture.spatialDomain);
  return finish();
}

export function lowerPictureItemWithLower(
  project: NleProject,
  composition: NleComposition,
  track: NlePictureTrack,
  item: NlePictureItem,
  host: NleRenderResolver,
  children: Map<string, CompilationGraph>,
  context: NlePictureItemLoweringContext,
  record: RecordPictureItemLowering | undefined,
  lowerChildComposition: LowerCompositionFn,
): NlePictureItemLoweringResult {
  if (item.kind === "present") return lowerPicturePresentWithLower(project, composition, track, item, host, children, context, record, lowerChildComposition);
  if (context.processInput === undefined) throw new Error(`NLE Adjust ${item.id} has no bound Picture input.`);
  const occurrences: Record<string, PictureOccurrence> = {};
  const pictureNodes: Record<string, PictureNode> = {};
  const placements = new Map<string, NlePicturePlacementPart>();
  const background = context.processInput;
  const itemRange = limitProgrammeRange({ start: item.start, end: nleItemEnd(item) }, context.domain.duration);
  if (compareExactTemporalValues(itemRange.start, itemRange.end) >= 0
    || (item.opacity === 0 && item.animations?.opacity === undefined)) {
    return {
      occurrences,
      pictureNodes,
      itemPictureRoots: new Map([[item.id, background]]),
      placements,
      movingRoom: new Map(),
    };
  }
  const env: PictureInputLoweringEnv = {
    project,
    host,
    children,
    pictureDomain: context.pictureDomain,
    lowerChildComposition,
    ...(composition.picture.colorSpace === undefined ? {} : { colorSpace: composition.picture.colorSpace }),
    ...(context.signalRoots === undefined ? {} : { signalRoots: context.signalRoots }),
    ...(record === undefined ? {} : { record }),
    ...(context.selection === undefined ? {} : { selection: context.selection }),
  };
  const animContext = createCompositionAnimationContext(composition, context.duration);
  let processed = background;
  for (const process of item.processes) {
    if (!process.enabled) continue;
    const { resolved, context: procCtx, declaredPorts } = pictureProcessContext(project, process, item, host, composition.picture.canvas, animContext);
    processed = pictureProcessNode(
      pictureNodes, occurrences, processed, resolved, procCtx, declaredPorts, env, context.domain, context.pictureDomain,
      undefined, itemRange,
      effectNode => placements.set(effectNode, { kind: "process", item: item.id, process: process.id }),
      true,
      animContext,
    );
  }
  let root = processed;
  if (processed !== background) {
    const blendMode = item.blendMode ?? "normal";
    const opacity = item.opacity ?? 1;
    const opacityTrack = item.animations?.opacity;
    let blended = processed;
    if (blendMode !== "normal") {
      const compId = `${item.id}:adjust-blend-input`;
      pictureNodes[compId] = { kind: "composite", input: processed, blendMode };
      blended = `${item.id}:adjust-blend`;
      pictureNodes[blended] = { kind: "over", inputs: [background, compId] };
    }
    let weighted = blended;
    if (opacityTrack !== undefined || opacity < 1) {
      const dissolveId = `${item.id}:adjust-opacity`;
      const compiledOpacity = opacityTrack === undefined ? undefined : compileNleAnimatedTrack(opacityTrack, item.duration, 0, animContext);
      const controlMappings = compiledOpacity === undefined
        ? {}
        : (bindScopeAnimatedControls(dissolveId, { opacity: compiledOpacity }, item.start, item.duration, context.domain) ?? {});
      pictureNodes[dissolveId] = {
        kind: "dissolve",
        outgoing: background,
        incoming: blended,
        dissolve: {
          progress: opacity,
          ...(compiledOpacity === undefined ? {} : {
            progressParam: "opacity",
            animatedParams: { opacity: compiledOpacity },
          }),
        },
        controlMappings,
      };
      weighted = dissolveId;
    }
    root = item.mask === undefined
      ? weighted
      : applyEffectMask(
          pictureNodes, occurrences, background, weighted, `${item.id}:adjust-mask`, item.mask,
          {
            parameters: {},
            scope: item,
            scopeDuration: item.duration,
            controlDuration: item.duration,
          },
          env, context.domain, context.pictureDomain, itemRange, undefined, animContext,
        );
  }
  return {
    occurrences,
    pictureNodes,
    itemPictureRoots: new Map([[item.id, root]]),
    placements,
    movingRoom: new Map(),
  };
}

