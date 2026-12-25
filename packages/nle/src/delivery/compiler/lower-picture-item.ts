import { pictureItemClock, selectItemPictureSource } from "./transition-picture-time.js";
import { sealCompilationGraph } from "./program.js";
import { invertSpatialMap, sealLocalSpatialDomain, type LocalSpatialDomain } from "./spatial.js";
import type {
  CompilationGraph,
  NlePicturePlacementPart,
  NleTransitionPictureEdgeRoom,
  PictureNode,
  PictureOccurrence,
} from "./types.js";
import {
  isPictureCanvasVisual,
  isPictureShaderVisual,
  type PictureAnimatedTrack,
} from "@hypit/picture-program";
import { isNleComponentScene } from "../render-contribution.js";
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
  nlePictureTransform4x4,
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
  NlePictureMotionBlur,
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
  lowerNamedMediaInputs,
  lowerNamedPictureInputs,
  pictureProcessContext,
  pictureProcessNode,
} from "./lower-processes.js";
import {
  lowerComponentSceneGraph,
  resolveComponentPicture,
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
    const compiledPosition = animations?.position !== undefined
      ? compileNleAnimatedTrack(animations.position, item.duration, 0, animContext)
      : undefined;
    const hasZ = (transform?.z ?? 0) !== 0 || animations?.z !== undefined || compiledPosition?.type === "vec3";
    const useWorldEvaluator = hasParent || hasZ || hasInherited;
    const has25d = hasNlePicture25d(transform);
    const blendMode = picture.blendMode;
    const motionBlur = picture.motionBlur;
    let composed: string;
    if (!hasSpatialAnim && !hasOpacityAnim && !hasParent && !hasInherited) {
      if (!has25d) {
        pictureNodes[placed] = { kind: "remap", input: root, mapping: placementMap(pictureDomain, localPicture, item) };
        placements.set(placed, { kind: "position", item: id });
        composed = placed;
        if (motionBlur !== undefined) {
          const blurred = `${id}:picture-motion-blur`;
          pictureNodes[blurred] = { kind: "temporal", input: composed, temporal: shutterTemporalProgram(motionBlur) };
          composed = blurred;
        }
        const opacity = picture.opacity;
        if ((opacity !== undefined && opacity < 1) || (blendMode !== undefined && blendMode !== "normal")) {
          const composited = `${id}:picture-composite`;
          pictureNodes[composited] = {
            kind: "composite",
            input: composed,
            ...(opacity !== undefined && opacity < 1 ? { opacity } : {}),
            ...(blendMode !== undefined && blendMode !== "normal" ? { blendMode } : {}),
          };
          placements.set(composited, { kind: "composite", item: id });
          composed = composited;
        }
      } else {
        pictureNodes[placed] = {
          kind: "remap",
          input: root,
          mapping: invertSpatialMap({
            target: localPicture,
            source: pictureDomain,
            transform: { kind: "affine", xx: 1, xy: 0, yx: 0, yy: 1, tx: 0, ty: 0 },
          }),
        };
        const culled = isNlePictureBackfaceCulled(transform, frame, composition.picture.canvas);
        const opacity = picture.opacity;
        const poseId = `${id}:picture-25d`;
        placements.set(poseId, { kind: "position", item: id });
        const transform4x4 = hasZ
          ? nleProject25dAboutCenter(nlePictureModel4x4(frame, transform), composition.picture.canvas, transform?.perspective ?? DEFAULT_NLE_PERSPECTIVE)
          : nlePictureTransform4x4(frame, transform);
        pictureNodes[poseId] = {
          kind: "spatial",
          input: placed,
          controlMappings: {},
          spatial: {
            state: culled
              ? { opacity: 0 }
              : {
                  transform: transform4x4,
                  ...(opacity !== undefined && opacity < 1 ? { opacity } : {}),
                },
          },
        };
        composed = poseId;
        if (!culled && motionBlur !== undefined) {
          const blurred = `${id}:picture-motion-blur`;
          pictureNodes[blurred] = { kind: "temporal", input: composed, temporal: shutterTemporalProgram(motionBlur) };
          composed = blurred;
        }
        if (!culled && blendMode !== undefined && blendMode !== "normal") {
          const blended = `${id}:picture-composite`;
          pictureNodes[blended] = { kind: "composite", input: composed, blendMode };
          placements.set(blended, { kind: "composite", item: id });
          composed = blended;
        }
      }
    } else {
      const makeAnimControls = (params: Readonly<Record<string, PictureAnimatedTrack>>, forceComp: boolean): Readonly<Record<string, TemporalMap>> => {
        const mapped = bindScopeAnimatedControls(`${id}:picture-animate`, params, item.start, item.duration, domain, placementClock) ?? {};
        if (!forceComp || mapped.comp !== undefined) return mapped;
        return {
          ...mapped,
          comp: operatorControlMapping(
            resolveNleProcessTime(undefined, domain.duration),
            exactTemporalZero(),
            domain,
            { id: `${id}:picture-animate:comp`, duration: domain.duration },
          ),
        };
      };
      if (hasSpatialAnim || has25d || hasParent || hasInherited) {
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
        if (compiledPosition !== undefined) animatedParams.position = compiledPosition;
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
        if (animations?.opacity !== undefined) animatedParams.opacity = compileNleAnimatedTrack(animations.opacity, item.duration, 0, animContext);
        const stackBundle = hasInherited ? compileStackTransformChain(inheritedStacks, duration, "s_", animContext) : undefined;
        if (stackBundle !== undefined) Object.assign(animatedParams, stackBundle.animatedParams);
        const rigRoots = [
          ...(hasParent ? [transform!.parent!] : []),
          ...(stackBundle?.parentRigs ?? []),
        ];
        const rigBundle = rigRoots.length > 0 ? compileRigChain(composition, rigRoots, animContext) : undefined;
        if (rigBundle !== undefined) Object.assign(animatedParams, rigBundle.animatedParams);
        const animControls = makeAnimControls(animatedParams, hasParent || hasInherited);
        const animated = `${id}:picture-animate`;
        if (!hasSpatialAnim && !hasParent && !hasInherited) {
          placements.set(animated, { kind: "position", item: id });
        }
        pictureNodes[animated] = {
          kind: "spatial",
          input: placed,
          controlMappings: animControls,
          spatial: {
            builtinEvaluator: useWorldEvaluator ? "nle-world-transform" : "nle-spatial",
            ...(Object.keys(animatedParams).length > 0 ? { animatedParams } : {}),
            data: {
              hasPosition: animations?.position !== undefined,
              hasSize: animations?.size !== undefined,
              hasAnchor: animations?.anchor !== undefined,
              hasScale: animations?.scale !== undefined,
              autoOrient: animations?.position?.autoOrient === true,
              ...(useWorldEvaluator ? {
                canvasCx: composition.picture.canvas.width * 0.5,
                canvasCy: composition.picture.canvas.height * 0.5,
                compDuration: formatExactRationalWire(exactTemporalRational(duration)),
                ...(hasParent ? { parentRig: transform!.parent } : {}),
                ...(rigBundle !== undefined ? { rigs: rigBundle.rigs } : {}),
                ...(stackBundle !== undefined ? { inheritedStacks: stackBundle.stacks } : {}),
              } : {}),
              base: {
                x: transform?.x ?? 0,
                y: transform?.y ?? 0,
                ...(useWorldEvaluator ? { z: transform?.z ?? 0 } : {}),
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
                opacity: picture.opacity ?? 1,
              },
            },
          },
        };
        composed = animated;
      } else {
        pictureNodes[placed] = { kind: "remap", input: root, mapping: placementMap(pictureDomain, localPicture, item) };
        placements.set(placed, { kind: "position", item: id });
        const compiledOpacity = compileNleAnimatedTrack(animations!.opacity!, item.duration, 0, animContext);
        const animated = `${id}:picture-animate`;
        placements.set(animated, { kind: "opacity", item: id });
        pictureNodes[animated] = {
          kind: "spatial",
          input: placed,
          controlMappings: makeAnimControls({ opacity: compiledOpacity }, false),
          spatial: {
            builtinEvaluator: "nle-opacity",
            animatedParams: { opacity: compiledOpacity },
            data: { opacity: picture.opacity ?? 1 },
          },
        };
        composed = animated;
      }
      if (motionBlur !== undefined) {
        const blurred = `${id}:picture-motion-blur`;
        pictureNodes[blurred] = { kind: "temporal", input: composed, temporal: shutterTemporalProgram(motionBlur) };
        composed = blurred;
      }
      if (blendMode !== undefined && blendMode !== "normal") {
        const blended = `${id}:picture-composite`;
        pictureNodes[blended] = { kind: "composite", input: composed, blendMode };
        placements.set(blended, { kind: "composite", item: id });
        composed = blended;
      }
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

  let componentAnimatedParams: Readonly<Record<string, PictureAnimatedTrack>> | undefined;
  let componentMotionBlur: NlePictureMotionBlur | undefined;
  if (item.source === "component") {
    const { picture: compPicture, declaredPorts, duration: compDuration } = resolveComponentPicture(project, item, host, composition.picture.canvas, animContext);
    componentAnimatedParams = compPicture.animatedParams;
    componentMotionBlur = compPicture.motionBlur;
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
        scope: { start: item.start, duration: item.duration },
        item,
        localTime: compTime,
        sourceDuration: compDuration,
        ...(declaredPorts === undefined ? {} : { declaredPorts }),
        env,
        ...(componentAnimatedParams === undefined ? {} : { animatedParams: componentAnimatedParams }),
        ...(placementClock === undefined ? {} : { itemClock: placementClock }),
        ...(compWindow === undefined ? {} : { window: compWindow }),
      });
      let sceneRoot = scene.root;
      if (componentMotionBlur !== undefined) {
        const blurred = `${id}:component-motion-blur`;
        pictureNodes[blurred] = { kind: "temporal", input: sceneRoot, temporal: shutterTemporalProgram(componentMotionBlur) };
        sceneRoot = blurred;
      }
      placePicture(sceneRoot, scene.space);
      return finish();
    }

    const hasMediaInputs = compPicture.mediaInputs !== undefined && Object.keys(compPicture.mediaInputs).length > 0;
    const hasPictureInputs = item.pictureInputs !== undefined && Object.keys(item.pictureInputs).length > 0;
    if ((hasMediaInputs || hasPictureInputs)
      && (isPictureCanvasVisual(compPicture.visual) || isPictureShaderVisual(compPicture.visual))) {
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
      const mediaExtraInputs = lowerNamedMediaInputs({
        prefix: id,
        mediaInputs: compPicture.mediaInputs,
        occurrences,
        nodes: pictureNodes,
        parent: domain,
        start: compStart,
        duration: compTime.duration,
        targetDomain: compSpace,
      });
      const picExtraInputs = lowerNamedPictureInputs({
        prefix: id,
        pictureInputs: item.pictureInputs,
        ...(declaredPorts === undefined ? {} : { declaredPorts }),
        env,
        occurrences,
        nodes: pictureNodes,
        parent: domain,
        start: compStart,
        duration: compTime.duration,
        scope: { start: item.start, duration: item.duration },
        targetDomain: compSpace,
      });
      for (const name of Object.keys(picExtraInputs)) {
        assert(mediaExtraInputs[name] === undefined, `NLE Component ${id} input "${name}" collides between pictureInputs and mediaInputs.`);
      }
      const extraInputs = { ...mediaExtraInputs, ...picExtraInputs };
      const rootNodeId = `${id}:picture`;
      if (isPictureCanvasVisual(compPicture.visual)) {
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
      let compRoot = rootNodeId;
      if (componentMotionBlur !== undefined) {
        const blurred = `${id}:component-motion-blur`;
        pictureNodes[blurred] = { kind: "temporal", input: compRoot, temporal: shutterTemporalProgram(componentMotionBlur) };
        compRoot = blurred;
      }
      placePicture(compRoot, compSpace);
      return finish();
    }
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
  const shaderAnim = resolved.content.kind === "visual" && isPictureShaderVisual(resolved.content.visual)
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
  let sourceRoot = input;
  if (componentMotionBlur !== undefined) {
    const blurred = `${id}:component-motion-blur`;
    pictureNodes[blurred] = { kind: "temporal", input: sourceRoot, temporal: shutterTemporalProgram(componentMotionBlur) };
    sourceRoot = blurred;
  }
  placePicture(sourceRoot, picture.spatialDomain);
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

