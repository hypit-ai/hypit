import { pictureItemClock } from "./transition-picture-time.js";
import { resolvedMediaSource } from "./media.js";
import { sealCompilationGraph } from "./program.js";
import { sealLocalSpatialDomain, sealSpatialMap, type LocalSpatialDomain } from "./spatial.js";
import type { PictureNode, PictureOccurrence, PictureRead } from "./types.js";
import {
  gaussianBlurSupportRadius,
  type PictureAnimatedTrack,
  type PicturePathMaskProgram,
} from "@hypit/picture-program";
import type {
  NlePictureInputPortSpec,
  NlePictureMediaInput,
} from "../render-contribution.js";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  composeTemporalMaps,
  exactTemporalZero,
  scaleExactTemporalValue,
  sealLocalTemporalDomain,
  sealTemporalMap,
  sliceTemporalMapPieces,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type LocalTemporalDomain,
  type TemporalMap,
  type TemporalMapPiece,
  type TemporalRange,
} from "@hypit/temporal/algebra";
import {
  assertIdentity,
  compileNleAnimatedTrack,
  computeCompiledNleNumberBounds,
  computeNleNumberTrackBounds,
  cropNlePictureSource,
  findNleComposition,
  fitNlePictureContent,
  nleItemEnd,
  nlePictureInputSourceMap,
  normalizeNlePictureFrame,
  projectNleTime,
  resolveNleProcessTime,
} from "../../index.js";
import type {
  NleAdjustItem,
  NleAnimationCompileContext,
  NleAnimationMap,
  NleCanvas,
  NleComposition,
  NleEffectMask,
  NleNumberAnimatedTrack,
  NlePictureColorSpace,
  NlePictureCropInsets,
  NlePictureFit,
  NlePictureInput,
  NlePictureInputs,
  NlePictureProcess,
  NleProcessControlTime,
  NleProject,
} from "../../index.js";
import type { NleRenderResolver } from "./resolve.js";
import {
  assert,
  createCompositionAnimationContext,
  describePictureInputs,
  limitProgrammeRange,
  mergeAnimatedControlNames,
  operatorControlMapping,
  processContext,
  type PictureInputLoweringEnv,
  type ProcessContext,
  type ProcessScope,
} from "./lower-animations.js";

export function pictureProcessContext<T extends NlePictureProcess>(
  project: NleProject,
  process: T,
  scope: ProcessScope,
  host: NleRenderResolver,
  compositionCanvas?: NleCanvas,
  animContext?: NleAnimationCompileContext,
): {
  readonly resolved: T;
  readonly context: ProcessContext;
  readonly declaredPorts: readonly NlePictureInputPortSpec[] | undefined;
} {
  const { resolved, context } = processContext(project, process, scope, host, animContext, false);
  const declaredPorts = host.pictureInputPorts("pictureProcess", resolved.operator, `Process ${resolved.id}`);
  const pictureInputs = describePictureInputs(project, resolved.pictureInputs, declaredPorts, host, compositionCanvas);
  return {
    resolved,
    declaredPorts,
    context: pictureInputs === undefined ? context : { ...context, pictureInputs },
  };
}

export function evaluatePictureProcessEffect(
  project: NleProject,
  process: NlePictureProcess,
  scope: ProcessScope,
  host: NleRenderResolver,
  compositionCanvas?: NleCanvas,
  composition?: NleComposition,
): ReturnType<NleRenderResolver["resolvePictureOperator"]> {
  const animContext = composition === undefined
    ? undefined
    : createCompositionAnimationContext(composition, scope.duration);
  const { resolved, context } = pictureProcessContext(project, process, scope, host, compositionCanvas, animContext);
  return host.resolvePictureOperator(resolved, context, context.scope.id);
}

export function mediaInputRate(speed: number | undefined): { readonly numerator: number; readonly denominator: number } {
  if (speed === undefined || speed === 1) return { numerator: 1, denominator: 1 };
  const denominator = 1000;
  const numerator = Math.max(1, Math.round(speed * denominator));
  return { numerator, denominator };
}

export function fitPictureIntoDomain(
  nodes: Record<string, PictureNode>,
  input: string,
  fittedId: string,
  target: LocalSpatialDomain,
  source: LocalSpatialDomain,
  fit: "fill" | "contain" | "cover",
): string {
  const frame = normalizeNlePictureFrame({
    width: target.region.width,
    height: target.region.height,
    fit,
  });
  const content = fitNlePictureContent(frame, source.region);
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
      tx: source.region.x - (target.region.x + content.x) * xx,
      ty: source.region.y - (target.region.y + content.y) * yy,
    },
  });
  nodes[fittedId] = { kind: "remap", input, mapping };
  if (fit !== "cover") return fittedId;
  const clipped = `${fittedId}:clip`;
  nodes[clipped] = { kind: "crop", input: fittedId, region: target.region };
  return clipped;
}

export function lowerMediaInputNode(input: {
  readonly prefix: string;
  readonly mediaInput: NlePictureMediaInput;
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly nodes: Record<string, PictureNode>;
  readonly parent: LocalTemporalDomain;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly scope?: { readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue };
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
    const scope = input.scope ?? { start, duration };
    const sameAsScope = compareExactTemporalValues(start, scope.start) === 0
      && compareExactTemporalValues(duration, scope.duration) === 0;
    const mediaDuration = scope.duration;
    const rawOffset = mediaInput.timing?.offset ?? zero;
    const offset = compareExactTemporalValues(rawOffset, zero) >= 0 && compareExactTemporalValues(rawOffset, srcTime.duration) < 0
      ? rawOffset : zero;
    const mode = mediaInput.timing?.mode ?? "sync";
    const rate = mode === "hold" ? { numerator: 0, denominator: 1 } : mediaInputRate(mediaInput.timing?.speed);
    let pieces: TemporalMapPiece[];
    if (mode === "loop" && compareExactTemporalValues(srcTime.duration, zero) > 0) {
      pieces = [{
        target: { start: zero, end: mediaDuration },
        sourceAtStart: offset,
        rate,
        wrap: { start: zero, end: srcTime.duration },
      }];
    } else if (mode === "hold") {
      pieces = [{
        target: { start: zero, end: mediaDuration },
        sourceAtStart: offset,
        rate,
      }];
    } else {
      const remaining = subtractExactTemporalValues(srcTime.duration, offset);
      const maxSpan = scaleExactTemporalValue(remaining, { numerator: rate.denominator, denominator: rate.numerator });
      const end = compareExactTemporalValues(maxSpan, mediaDuration) < 0 ? maxSpan : mediaDuration;
      pieces = compareExactTemporalValues(end, zero) > 0
        ? [{ target: { start: zero, end }, sourceAtStart: offset, rate }]
        : [];
    }
    let mapping: TemporalMap;
    if (sameAsScope) {
      mapping = sealTemporalMap({ stages: [{ target: localTime, source: srcTime, pieces }] });
    } else {
      const scopeTime = sealLocalTemporalDomain({ id: `${prefix}:scope-time`, duration: scope.duration });
      const localRange: TemporalRange = {
        start: subtractExactTemporalValues(start, scope.start),
        end: subtractExactTemporalValues(addExactTemporalValues(start, duration), scope.start),
      };
      mapping = sealTemporalMap({
        stages: [
          { target: localTime, source: scopeTime, pieces: pictureItemClock(scope.duration, localRange) },
          { target: scopeTime, source: srcTime, pieces },
        ],
      });
    }
    picture = {
      kind: "signal",
      spatialDomain: source.picture.spatialDomain,
      mapping,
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

export function slicePiecesToDuration(
  pieces: readonly TemporalMapPiece[],
  duration: ExactTemporalValue,
): readonly TemporalMapPiece[] {
  const last = pieces.at(-1);
  if (last === undefined || compareExactTemporalValues(last.target.end, duration) <= 0) return pieces;
  return sliceTemporalMapPieces(pieces, { start: exactTemporalZero(), end: duration }, projectNleTime);
}

export function cropAndFitPictureNode(
  nodes: Record<string, PictureNode>,
  input: string,
  prefix: string,
  source: LocalSpatialDomain,
  target: LocalSpatialDomain,
  crop: NlePictureCropInsets | undefined,
  fit: NlePictureFit,
  space: "frame" | "source",
): string {
  const sampled = cropNlePictureSource(source.region, crop);
  const isCropped = sampled !== source.region;
  let root = input;
  if (isCropped) {
    root = `${prefix}:crop`;
    nodes[root] = { kind: "crop", input, region: sampled };
  }
  if (space === "source") {
    if (!isCropped || (sampled.x === 0 && sampled.y === 0)) return root;
    const normalized = sealLocalSpatialDomain({
      id: `${prefix}:source-space`,
      region: { x: 0, y: 0, width: sampled.width, height: sampled.height },
    });
    const shifted = `${prefix}:origin`;
    nodes[shifted] = {
      kind: "remap",
      input: root,
      mapping: sealSpatialMap({
        target: normalized,
        source,
        transform: { kind: "affine", xx: 1, xy: 0, yx: 0, yy: 1, tx: sampled.x, ty: sampled.y },
      }),
    };
    return shifted;
  }
  if (!isCropped && source.id === target.id) {
    return root;
  }
  const frame = normalizeNlePictureFrame({
    width: target.region.width,
    height: target.region.height,
    fit,
  });
  const content = fitNlePictureContent(frame, sampled);
  const xx = sampled.width / content.width;
  const yy = sampled.height / content.height;
  const fittedId = `${prefix}:fit`;
  nodes[fittedId] = {
    kind: "remap",
    input: root,
    mapping: sealSpatialMap({
      target,
      source,
      transform: {
        kind: "affine",
        xx,
        xy: 0,
        yx: 0,
        yy,
        tx: sampled.x - (target.region.x + content.x) * xx,
        ty: sampled.y - (target.region.y + content.y) * yy,
      },
    }),
  };
  if (fit !== "cover") return fittedId;
  const clipped = `${fittedId}:clip`;
  nodes[clipped] = { kind: "crop", input: fittedId, region: target.region };
  return clipped;
}

export function lowerPictureInputNode(input: {
  readonly prefix: string;
  readonly pictureInput: NlePictureInput;
  readonly env: PictureInputLoweringEnv;
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly nodes: Record<string, PictureNode>;
  readonly parent: LocalTemporalDomain;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly scope?: { readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue };
  readonly targetDomain: LocalSpatialDomain;
  readonly defaultFit: NlePictureFit;
  readonly space: "frame" | "source";
}): string {
  const {
    prefix, pictureInput, env, occurrences, nodes, parent, start, duration,
    targetDomain, defaultFit, space,
  } = input;
  const fit = pictureInput.fit ?? defaultFit;
  if (pictureInput.source === "signal") {
    if (env.signalRoots === undefined) {
      const emptyId = `${prefix}:signal-empty`;
      nodes[emptyId] = { kind: "transparent", spatialDomain: targetDomain };
      return emptyId;
    }
    const signalRoot = env.signalRoots.get(pictureInput.signal);
    assert(signalRoot !== undefined, `Picture input ${prefix} references missing signal track "${pictureInput.signal}".`);
    return cropAndFitPictureNode(nodes, signalRoot, prefix, env.pictureDomain, targetDomain, pictureInput, fit, space);
  }

  const zero = exactTemporalZero();
  const scope = input.scope ?? { start, duration };
  const sameAsScope = compareExactTemporalValues(start, scope.start) === 0
    && compareExactTemporalValues(duration, scope.duration) === 0;

  if (pictureInput.source === "composition") {
    const sourceComp = findNleComposition(env.project, pictureInput.composition);
    const key = `${sourceComp.id}:picture`;
    let child = env.children.get(key);
    if (child === undefined) {
      const lowered = env.lowerChildComposition(env.project, sourceComp, env.host, { picture: true, audio: false }, env.children, env.record, env.selection, true);
      child = lowered.picture === undefined ? lowered : sealCompilationGraph(lowered, false);
      env.children.set(key, child);
    }
    if (child.picture === undefined || child.pictureDomain === undefined) {
      const emptyId = `${prefix}:composition-empty`;
      nodes[emptyId] = { kind: "transparent", spatialDomain: targetDomain };
      return emptyId;
    }
    const baseMap = nlePictureInputSourceMap(pictureInput, scope.duration, child.domain, `${prefix}:scope`);
    let mapping: TemporalMap;
    if (sameAsScope) {
      mapping = baseMap;
    } else {
      const localTime = sealLocalTemporalDomain({ id: `${prefix}:time`, duration });
      const localRange: TemporalRange = {
        start: subtractExactTemporalValues(start, scope.start),
        end: subtractExactTemporalValues(addExactTemporalValues(start, duration), scope.start),
      };
      mapping = sealTemporalMap({
        stages: [
          { target: localTime, source: baseMap.stages[0]!.target, pieces: pictureItemClock(scope.duration, localRange) },
          ...baseMap.stages,
        ],
      });
    }
    const compId = `${prefix}:composition`;
    nodes[compId] = { kind: "composition", child, start, mapping };
    const parentCs: NlePictureColorSpace = env.colorSpace ?? "srgb";
    const childCs: NlePictureColorSpace = sourceComp.picture.colorSpace ?? "srgb";
    let compOut = compId;
    if (parentCs !== childCs) {
      compOut = `${prefix}:composition-cs`;
      nodes[compOut] = {
        kind: "color-space-convert",
        input: compId,
        direction: parentCs === "linear-srgb" ? "srgb-to-linear" : "linear-to-srgb",
      };
    }
    return cropAndFitPictureNode(nodes, compOut, prefix, child.pictureDomain, targetDomain, pictureInput, fit, space);
  }

  const media = env.host.resolveMedia(pictureInput.asset);
  const resolved = resolvedMediaSource(`${prefix}:source`, media, pictureInput.asset.path);
  assert(resolved.picture !== undefined, `Picture input ${prefix} requires a Picture stream from Media ${pictureInput.asset.path}.`);
  const localTime = sealLocalTemporalDomain({ id: `${prefix}:time`, duration });
  let picture: PictureRead;
  if (resolved.picture.time === undefined) {
    assert(pictureInput.reconstruction === undefined, `Picture input ${prefix} reconstruction requires a timed Picture.`);
    picture = { kind: "constant", spatialDomain: resolved.picture.spatialDomain };
  } else {
    const scopePieces = slicePiecesToDuration(pictureInput.sourceTime.pieces, scope.duration);
    const reconstruction = pictureInput.reconstruction === undefined
      ? undefined
      : env.host.resolvePictureReconstruction(pictureInput.reconstruction, {});
    let mapping: TemporalMap;
    const posterizePatch = pictureInput.sourceTime.posterize === undefined ? {} : { posterize: pictureInput.sourceTime.posterize };
    if (sameAsScope) {
      mapping = sealTemporalMap({ stages: [{ target: localTime, source: resolved.picture.time, pieces: scopePieces, ...posterizePatch }] });
    } else {
      const scopeTime = sealLocalTemporalDomain({ id: `${prefix}:scope-time`, duration: scope.duration });
      const localRange: TemporalRange = {
        start: subtractExactTemporalValues(start, scope.start),
        end: subtractExactTemporalValues(addExactTemporalValues(start, duration), scope.start),
      };
      mapping = sealTemporalMap({
        stages: [
          { target: localTime, source: scopeTime, pieces: pictureItemClock(scope.duration, localRange) },
          { target: scopeTime, source: resolved.picture.time, pieces: scopePieces, ...posterizePatch },
        ],
      });
    }
    picture = {
      kind: "signal",
      spatialDomain: resolved.picture.spatialDomain,
      mapping,
      ...(reconstruction === undefined ? {} : { reconstruction }),
    };
  }
  const occId = `${prefix}:occ`;
  occurrences[occId] = {
    id: occId,
    content: resolved.content,
    domain: localTime,
    placement: { parent, start, active: { start: zero, end: duration } },
    picture,
  };
  const useId = `${prefix}:use`;
  nodes[useId] = { kind: "use", occurrence: occId };
  return cropAndFitPictureNode(nodes, useId, prefix, resolved.picture.spatialDomain, targetDomain, pictureInput, fit, space);
}

export function lowerNamedPictureInputs(input: {
  readonly prefix: string;
  readonly pictureInputs: NlePictureInputs | undefined;
  readonly declaredPorts?: readonly NlePictureInputPortSpec[];
  readonly env: PictureInputLoweringEnv;
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly nodes: Record<string, PictureNode>;
  readonly parent: LocalTemporalDomain;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly scope?: { readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue };
  readonly targetDomain: LocalSpatialDomain;
}): Record<string, string> {
  const result: Record<string, string> = {};
  if (input.pictureInputs === undefined) return result;
  const specsByName = new Map((input.declaredPorts ?? []).map(port => [port.name, port] as const));
  for (const [name, pictureInput] of Object.entries(input.pictureInputs)) {
    const spec = specsByName.get(name);
    result[name] = lowerPictureInputNode({
      prefix: `${input.prefix}:picture-input:${name}`,
      pictureInput,
      env: input.env,
      occurrences: input.occurrences,
      nodes: input.nodes,
      parent: input.parent,
      start: input.start,
      duration: input.duration,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      targetDomain: input.targetDomain,
      defaultFit: spec?.defaultFit ?? "fill",
      space: spec?.space ?? "frame",
    });
  }
  return result;
}

export function lowerNamedMediaInputs(input: {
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

export type PictureEffect = ReturnType<NleRenderResolver["resolvePictureOperator"]>;

export function withDeclaredShaderInputEncodings(
  shader: import("@hypit/picture-program").PictureShaderProgram,
  declaredPorts: readonly NlePictureInputPortSpec[] | undefined,
  boundLocalToPort?: Readonly<Record<string, string>>,
): import("@hypit/picture-program").PictureShaderProgram {
  if (declaredPorts === undefined || declaredPorts.length === 0) return shader;
  const declaredByName = new Map(declaredPorts.map(port => [port.name, port] as const));
  let merged: Record<string, "color" | "data"> | undefined;
  const recordPort = (localName: string, portName: string): void => {
    const spec = declaredByName.get(portName);
    if (spec?.encoding !== "data") return;
    if (shader.inputEncodings?.[localName] !== undefined) return;
    merged ??= { ...(shader.inputEncodings ?? {}) };
    merged[localName] = "data";
  };
  if (boundLocalToPort !== undefined) {
    for (const [localName, portName] of Object.entries(boundLocalToPort)) {
      recordPort(localName, portName);
    }
  } else {
    for (const port of declaredPorts) {
      recordPort(port.name, port.name);
    }
  }
  return merged === undefined ? shader : { ...shader, inputEncodings: merged };
}

/** Apply one resolved Picture effect whose Control clock follows `controlTime` on its scope. */
export function pictureEffectNode(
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
  loweredPictureInputs: Readonly<Record<string, string>> = {},
  unboundedBlur = false,
  fitBorderToInput = false,
  declaredPorts?: readonly NlePictureInputPortSpec[],
): string {
  const controls = (names: readonly string[] | undefined) => {
    if (names === undefined || names.length === 0) return {};
    assert(Array.isArray(names) && new Set(names).size === names.length,
      `NLE ${id} must declare distinct control names.`);
    const controlMapping = resolveNleProcessTime(controlTime, context.scope.duration);
    const baseScopeMapping = resolveNleProcessTime(undefined, context.scope.duration);
    const scopeMapping = controlTime?.posterize === undefined
      ? baseScopeMapping
      : { ...baseScopeMapping, posterize: controlTime.posterize };
    const compMapping = resolveNleProcessTime(undefined, parent.duration);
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
      if (name === "comp") {
        const control: LocalTemporalDomain = { id: `${id}:comp`, duration: parent.duration };
        return [name, operatorControlMapping(compMapping, exactTemporalZero(), parent, control)];
      }
      const isScopeClock = name === "time";
      const mapping = isScopeClock ? scopeMapping : controlMapping;
      const ctrlDuration = isScopeClock ? context.scope.duration : context.controlDuration;
      const control: LocalTemporalDomain = { id: `${id}:${name}`, duration: ctrlDuration };
      const mapped = itemClock === undefined
        ? operatorControlMapping(mapping, context.scope.start, parent, control)
        : composeTemporalMaps(itemClock, sealTemporalMap({ stages: [{
          target: itemClock.stages[0]!.source,
          source: control,
          pieces: shiftPieces(mapping.pieces),
          ...(mapping.posterize === undefined ? {} : { posterize: mapping.posterize }),
        }] }));
      return [name, mapped];
    }));
  };
  if ("passthrough" in effect && effect.passthrough === true) {
    return input;
  }
  if ("rgbTransfer" in effect) {
    const { linear, correction, lut, detail } = effect.rgbTransfer;
    if (effect.builtinEvaluator === undefined && effect.evaluate === undefined && effect.animatedParams === undefined && linear === undefined && correction === undefined && detail === undefined && (lut === undefined || lut.amount === 0)) {
      return input;
    }
    const controlNames = mergeAnimatedControlNames(effect.controls, effect.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    nodes[id] = {
      kind: "rgb-transfer",
      input,
      transfer: effect.rgbTransfer,
      ...(effect.builtinEvaluator === undefined ? {} : { builtinEvaluator: effect.builtinEvaluator }),
      ...(effect.animatedStages === undefined ? {} : { animatedStages: effect.animatedStages }),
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
      kind: "alpha-mix",
      effect: input,
      matte: maskId,
      mode: "alpha",
      ...(effect.pathMask.invert ? { invert: true } : {}),
    };
  } else if ("mediaMatte" in effect) {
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
    const mattePort = effect.pictureInput ?? "matte";
    const matteId = loweredPictureInputs[mattePort] ?? extraInputs[mattePort];
    assert(matteId !== undefined, `NLE Picture mediaMatte ${id} requires a "${mattePort}" pictureInput or mediaInput.`);
    const controlNames = mergeAnimatedControlNames(effect.controls, effect.mediaMatte.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    nodes[id] = {
      kind: "alpha-mix",
      effect: input,
      matte: matteId,
      ...(effect.mediaMatte.mode === undefined ? {} : { mode: effect.mediaMatte.mode }),
      ...(effect.mediaMatte.invert ? { invert: true } : {}),
      ...(effect.mediaMatte.feather === undefined ? {} : { feather: effect.mediaMatte.feather }),
      ...(effect.mediaMatte.featherParam === undefined ? {} : { featherParam: effect.mediaMatte.featherParam }),
      ...(effect.mediaMatte.opacity === undefined ? {} : { opacity: effect.mediaMatte.opacity }),
      ...(effect.mediaMatte.opacityParam === undefined ? {} : { opacityParam: effect.mediaMatte.opacityParam }),
      ...(effect.mediaMatte.opacityScale === undefined ? {} : { opacityScale: effect.mediaMatte.opacityScale }),
      ...(controlMappings === undefined ? {} : { controlMappings }),
      ...(effect.mediaMatte.animatedParams === undefined ? {} : { animatedParams: effect.mediaMatte.animatedParams }),
    };
  } else if ("blur" in effect) {
    const controlNames = mergeAnimatedControlNames(effect.controls, effect.blur.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    let blurProgram = effect.blur;
    if (unboundedBlur && blurProgram.outset === undefined) {
      const maxRadius = blurProgram.radiusParam !== undefined && blurProgram.animatedParams?.[blurProgram.radiusParam] !== undefined
        ? Math.max(blurProgram.radius, computeCompiledNleNumberBounds(blurProgram.animatedParams[blurProgram.radiusParam] as import("../../index.js").CompiledNleAnimatedTrack<number>).max)
        : blurProgram.radius;
      const pad = gaussianBlurSupportRadius(maxRadius);
      if (pad > 0) blurProgram = { ...blurProgram, outset: { top: pad, right: pad, bottom: pad, left: pad } };
    }
    nodes[id] = {
      kind: "blur",
      input,
      blur: blurProgram,
      ...(controlMappings === undefined ? {} : { controlMappings }),
    };
  } else if ("border" in effect) {
    const controlNames = mergeAnimatedControlNames(effect.controls, effect.border.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    nodes[id] = {
      kind: "border",
      input,
      border: fitBorderToInput ? { ...effect.border, fitToInput: true } : effect.border,
      ...(controlMappings === undefined ? {} : { controlMappings }),
    };
  } else if ("shadow" in effect) {
    const controlNames = mergeAnimatedControlNames(effect.controls, effect.shadow.animatedParams);
    const controlMappings = controlNames === undefined || controlNames.length === 0 ? undefined : controls(controlNames);
    nodes[id] = {
      kind: "shadow",
      input,
      shadow: effect.shadow,
      ...(controlMappings === undefined ? {} : { controlMappings }),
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
    for (const name of Object.keys(loweredPictureInputs)) {
      assert(extraInputs[name] === undefined, `NLE Picture shader ${id} input "${name}" collides between pictureInputs and mediaInputs.`);
    }
    nodes[id] = {
      kind: "shader",
      inputs: { ...extraInputs, ...loweredPictureInputs, signal: input },
      shader: withDeclaredShaderInputEncodings(effect.shader, declaredPorts),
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
    for (const name of Object.keys(loweredPictureInputs)) {
      assert(extraInputs[name] === undefined, `NLE Picture canvas ${id} input "${name}" collides between pictureInputs and mediaInputs.`);
    }
    nodes[id] = {
      kind: "canvas",
      visual: effect.canvas,
      inputs: { ...extraInputs, ...loweredPictureInputs, signal: input },
      controlMappings: controls(mergeAnimatedControlNames(effect.controls, effect.animatedParams)),
      ...(effect.animatedParams === undefined ? {} : { animatedParams: effect.animatedParams }),
      spatialDomain: targetDomain,
    };
  } else {
    throw new Error(`NLE Picture effect ${id} must be a GPU effect (passthrough, rgbTransfer, spatial, blur, border, shadow, mediaMatte, pathMask, shader, canvas, or temporal).`);
  }
  return id;
}

export function compileMaskAnimations(
  animations: NleAnimationMap | undefined,
  duration: ExactTemporalValue,
  animContext?: NleAnimationCompileContext,
): Readonly<Record<string, PictureAnimatedTrack>> | undefined {
  if (animations === undefined) return undefined;
  const entries = Object.entries(animations);
  if (entries.length === 0) return undefined;
  const compiled: Record<string, PictureAnimatedTrack> = {};
  for (const [key, track] of entries) {
    compiled[key] = compileNleAnimatedTrack(track, duration, 0, animContext);
  }
  return compiled;
}

export function scopeAnimatedControlMappings(
  id: string,
  animatedParams: Readonly<Record<string, PictureAnimatedTrack>> | undefined,
  context: ProcessContext,
  parent: LocalTemporalDomain,
  itemClock?: TemporalMap,
): Readonly<Record<string, TemporalMap>> {
  const names = mergeAnimatedControlNames(undefined, animatedParams);
  if (names === undefined || names.length === 0) return {};
  const scopeMapping = resolveNleProcessTime(undefined, context.scope.duration);
  const compMapping = resolveNleProcessTime(undefined, parent.duration);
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
  return Object.fromEntries(names.map(name => {
    if (name === "comp") {
      return [name, operatorControlMapping(compMapping, exactTemporalZero(), parent, { id: `${id}:comp`, duration: parent.duration })];
    }
    const control: LocalTemporalDomain = { id: `${id}:${name}`, duration: context.scope.duration };
    const mapped = itemClock === undefined
      ? operatorControlMapping(scopeMapping, context.scope.start, parent, control)
      : composeTemporalMaps(itemClock, sealTemporalMap({ stages: [{
        target: itemClock.stages[0]!.source, source: control, pieces,
      }] }));
    return [name, mapped];
  }));
}

export function applyEffectMask(
  nodes: Record<string, PictureNode>,
  occurrences: Record<string, PictureOccurrence>,
  input: string,
  effectApplied: string,
  id: string,
  mask: NleEffectMask,
  context: ProcessContext,
  env: PictureInputLoweringEnv,
  parent: LocalTemporalDomain,
  targetDomain: LocalSpatialDomain,
  maskRange: TemporalRange,
  itemClock?: TemporalMap,
  animContext?: NleAnimationCompileContext,
): string {
  const animatedParams = compileMaskAnimations(mask.animations, context.scope.duration, animContext);
  const hasAnim = animatedParams !== undefined && Object.keys(animatedParams).length > 0;

  if (mask.kind === "path") {
    const feather = mask.feather ?? 0;
    const expansion = mask.expansion ?? 0;
    const opacity = mask.opacity ?? 1;
    const maxFeather = mask.animations?.feather !== undefined
      ? computeNleNumberTrackBounds(mask.animations.feather as NleNumberAnimatedTrack, context.scope.duration, animContext).max
      : feather;
    const maxExpansion = mask.animations?.expansion !== undefined
      ? computeNleNumberTrackBounds(mask.animations.expansion as NleNumberAnimatedTrack, context.scope.duration, animContext).max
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
    const pathMask: PicturePathMaskProgram = {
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
      controlMappings: hasAnim ? scopeAnimatedControlMappings(matteId, animatedParams, context, parent, itemClock) : {},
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

  const maskDuration = subtractExactTemporalValues(maskRange.end, maskRange.start);
  const rawMatteId = lowerPictureInputNode({
    prefix: `${id}:picture`,
    pictureInput: mask.input,
    env,
    occurrences,
    nodes,
    parent,
    start: maskRange.start,
    duration: maskDuration,
    scope: { start: context.scope.start, duration: context.scope.duration },
    targetDomain,
    defaultFit: "fill",
    space: "frame",
  });
  const channel = mask.channel ?? "alpha";
  const feather = mask.feather ?? 0;
  const opacity = mask.opacity ?? 1;
  const featherParam = animatedParams?.feather !== undefined ? "feather" : undefined;
  const opacityParam = animatedParams?.opacity !== undefined ? "opacity" : undefined;
  nodes[id] = {
    kind: "alpha-mix",
    input,
    effect: effectApplied,
    matte: rawMatteId,
    ranges: [maskRange],
    mode: channel,
    ...(mask.invert ? { invert: true } : {}),
    ...(feather > 0 || featherParam !== undefined ? { feather } : {}),
    ...(featherParam === undefined ? {} : { featherParam }),
    ...(opacity !== 1 || opacityParam !== undefined ? { opacity } : {}),
    ...(opacityParam === undefined ? {} : { opacityParam }),
    ...(hasAnim ? {
      animatedParams,
      controlMappings: scopeAnimatedControlMappings(id, animatedParams, context, parent, itemClock),
    } : {}),
  };
  return id;
}

export function pictureProcessNode(
  nodes: Record<string, PictureNode>,
  occurrences: Record<string, PictureOccurrence>,
  input: string,
  process: NlePictureProcess,
  context: ProcessContext,
  declaredPorts: readonly NlePictureInputPortSpec[] | undefined,
  env: PictureInputLoweringEnv,
  parent: LocalTemporalDomain,
  targetDomain: LocalSpatialDomain,
  itemClock?: TemporalMap,
  itemActiveRange?: TemporalRange,
  onEffectNode?: (nodeId: string) => void,
  unboundedBlur = false,
  animContext?: NleAnimationCompileContext,
  fitBorderToInput = false,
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
  const maskRange = clampedStart !== undefined && clampedEnd !== undefined
    ? { start: clampedStart, end: clampedEnd }
    : itemActiveRange ?? limitProgrammeRange({
        start: context.scope.start,
        end: addExactTemporalValues(context.scope.start, context.scope.duration),
      }, parent.duration);
  if (compareExactTemporalValues(maskRange.start, maskRange.end) >= 0) return input;
  const effect = env.host.resolvePictureOperator(process, context, context.scope.id);
  const id = `${context.scope.id}:picture-operator:${process.id}`;
  const loweredPictureInputs = lowerNamedPictureInputs({
    prefix: id,
    pictureInputs: process.pictureInputs,
    ...(declaredPorts === undefined ? {} : { declaredPorts }),
    env,
    occurrences,
    nodes,
    parent,
    start: maskRange.start,
    duration: subtractExactTemporalValues(maskRange.end, maskRange.start),
    scope: { start: context.scope.start, duration: context.scope.duration },
    targetDomain,
  });
  const effectApplied = pictureEffectNode(
    nodes, occurrences, input, id, effect, process.controlTime, context, parent, targetDomain, itemClock, loweredPictureInputs, unboundedBlur, fitBorderToInput, declaredPorts,
  );
  if (effectApplied === input) return input;
  onEffectNode?.(effectApplied);
  const applied = process.mask === undefined
    ? effectApplied
    : applyEffectMask(nodes, occurrences, input, effectApplied, `${id}:mask`, process.mask, context, env, parent, targetDomain, maskRange, itemClock, animContext);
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


export function pictureAdjust(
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
export function pictureAdjustRun(
  nodes: Record<string, PictureNode>,
  input: string,
  entries: readonly {
    readonly item: NleAdjustItem;
    readonly applied: string;
    readonly start: ExactTemporalValue;
    readonly end: ExactTemporalValue;
  }[],
  duration: ExactTemporalValue,
): string {
  const effective = entries.filter(entry => entry.applied !== input);
  if (effective.length === 0) return input;
  if (effective.length === 1) {
    return pictureAdjust(nodes, input, effective[0]!.applied, effective[0]!.item, duration);
  }
  const segments: string[] = [];
  const gapPrefix = effective[0]!.item.id;
  let cursor = exactTemporalZero();
  let gapIndex = 0;
  for (const entry of effective) {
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
  const root = `${effective[effective.length - 1]!.item.id}:adjusted-picture`;
  nodes[root] = { kind: "over", inputs: segments };
  return root;
}

