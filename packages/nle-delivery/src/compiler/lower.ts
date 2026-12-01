import { pictureItemClock, selectItemPictureSource } from "./transition-picture-time.js";
import { resolvedMediaSource } from "./media.js";
import { sealCompilationGraph } from "./program.js";
import { invertSpatialMap, sealLocalSpatialDomain, sealSpatialMap, type LocalSpatialDomain, type SpatialMap } from "./spatial.js";
import type {
  AudioNode, CompilationGraph, NlePicturePlacementPart, NleTransitionPictureEdgeRoom, Occurrence, PictureLayoutRead, PictureNode, PictureRead, ResolvedSource,
} from "./types.js";
import type { HtmlPictureReconstruction } from "@hypit/html-program";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  composeTemporalMaps,
  evaluateTemporalMap,
  exactTemporalZero,
  preimageTemporalMapRegions,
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
  cropNlePictureSource,
  fitNlePictureContent,
  assertIdentity,
  assertNleProject,
  findNleComposition,
  findNleLayoutItem,
  nleLayoutItemSourceMap,
  resolveNlePictureLayoutAt,
  sliceNleTimeMapping,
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
  nleProcessControlDuration,
  projectNleTime,
  resolveNleProcessTime,
} from "@hypit/nle";
import type {
  NleAdjustItem,
  NleComponentItem,
  NleComposition,
  NleCompositionOutputs,
  NleProcess,
  NlePresentItem,
  NlePictureLayout,
  NleProject,
  NleTimeMapping,
  NleTrack,
  NleTransition,
} from "@hypit/nle";
import type { NleProcessRenderContext } from "../render-contribution.js";
import type { NleRenderResolver } from "./resolve.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function programmeSpace(composition: NleComposition): LocalSpatialDomain {
  return sealLocalSpatialDomain({
    id: `${composition.id}:picture-space`,
    region: {
      x: 0,
      y: 0,
      width: composition.canvas.width,
      height: composition.canvas.height,
    },
  });
}

function itemSpace(item: NlePresentItem, layout: NlePictureLayout): LocalSpatialDomain {
  return sealLocalSpatialDomain({
    id: `${item.id}:picture-space`,
    region: { x: 0, y: 0, width: layout.width, height: layout.height },
  });
}

function fitItemPicture(nodes: Record<string, PictureNode>, placements: Map<string, NlePicturePlacementPart>,
  item: NlePresentItem,
  input: string, fitted: string, target: LocalSpatialDomain, source: LocalSpatialDomain): string {
  const { crop, layout: declaredLayout } = item.picture!;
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
  item: NlePresentItem,
): SpatialMap {
  const layout = resolveNlePictureLayout(item.picture!.layout);
  const [xx, yx, xy, yy, tx, ty] = nlePicturePlacement(layout);
  return invertSpatialMap({
    target: itemDomain,
    source: projectDomain,
    transform: { kind: "affine", xx, xy, yx, yy, tx, ty },
  });
}

export function resolveComponentPicture(project: NleProject, composition: NleComposition, track: NleTrack,
  item: NleComponentItem, host: NleRenderResolver) {
  const media = Object.fromEntries(Object.entries(item.media ?? {}).map(([input, asset]) => [input, host.resolveMedia(asset)]));
  const bounds = host.componentDefinitions.resolve(project, item, track);
  const requested = nleTimeMappingRequiredDuration(item.sourceTime);
  const requestedSourceDuration = compareExactTemporalValues(requested, exactTemporalZero()) > 0
    ? requested : bounds.kind === "timed" && bounds.duration !== undefined ? bounds.duration : item.duration;
  const { width, height } = resolveNlePictureLayoutAt(composition, item.picture.layout, item.start, host.resolveLayout);
  const space = { frame: { width, height } };
  const resolved = resolveNleComponentItem(project, item);
  return {
    picture: host.resolveComponent(resolved, { project, composition, track, item: resolved, media, requestedSourceDuration, space }),
    duration: bounds.kind === "timed" ? bounds.duration ?? requestedSourceDuration : undefined,
  };
}

function resolveItem(
  project: NleProject,
  composition: NleComposition,
  track: NleTrack,
  item: NlePresentItem,
  host: NleRenderResolver,
): ResolvedSource {
  if ("asset" in item) {
    const media = host.resolveMedia(item.asset);
    if (item.source === "media-frame") {
      const picture = media.interpretation.picture;
      assert(picture?.kind === "signal"
        && evaluateTemporalMap(picture.map, item.sourceTime.pieces[0]!.sourceAtStart, "after") !== undefined,
      `NLE Item ${item.id} requires a readable video sample from Media ${item.asset.path}.`);
    }
    return resolvedMediaSource(`${item.id}:source`, media);
  }
  assert(item.source === "component", `NLE Item ${item.id} is not a resolvable Media or Component source.`);
  const { picture: { region, visual }, duration } = resolveComponentPicture(project, composition, track, item, host);
  assert(region !== "intrinsic", `NLE Item ${item.id} requires a measured Picture extent.`);
  return {
    content: { kind: "visual", visual },
    picture: {
      spatialDomain: { id: `${item.id}:source-space`, region },
      ...(duration === undefined ? {} : { time: { id: `${item.id}:source-time`, duration } }),
    },
  };
}

function sourceMap(item: NlePresentItem, local: LocalTemporalDomain, source: LocalTemporalDomain): TemporalMap {
  return sealTemporalMap({ stages: [{ target: local, source, pieces: item.sourceTime.pieces }] });
}

function pictureRead(
  item: NlePresentItem,
  domain: LocalTemporalDomain,
  picture: NonNullable<ResolvedSource["picture"]>,
  reconstruction: HtmlPictureReconstruction | undefined,
  window?: NleTimeMapping,
  component?: PictureRead["component"],
): PictureRead {
  if (picture.time === undefined) {
    assert(reconstruction === undefined, `NLE Item ${item.id} reconstruction requires a timed Picture.`);
    return { kind: "constant", spatialDomain: picture.spatialDomain, ...(component === undefined ? {} : { component }) };
  }
  return {
    kind: "signal",
    spatialDomain: picture.spatialDomain,
    mapping: window === undefined ? sourceMap(item, domain, picture.time) : sealTemporalMap({
      stages: [{ target: domain, source: picture.time, pieces: window.pieces }],
    }),
    ...(component === undefined ? {} : { component }),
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

function pictureLayoutRead(composition: NleComposition, item: NlePresentItem, host: NleRenderResolver,
  domain: LocalTemporalDomain, authoredTime: LocalTemporalDomain, placementClock?: TemporalMap,
): PictureLayoutRead | undefined {
  const binding = item.picture!.layout;
  if (!("item" in binding)) return undefined;
  const provider = findNleLayoutItem(composition, binding.item);
  const source = host.resolveLayout(provider.path);
  const sourceDomain = nleLayoutItemSourceMap(provider, source).stages[0]!.source;
  const selected = sliceNleTimeMapping(provider.sourceTime, provider.duration, {
    start: subtractExactTemporalValues(item.start, provider.start),
    end: subtractExactTemporalValues(nleItemEnd(item), provider.start),
  });
  const mapping = placementClock === undefined ? operatorControlMapping(selected, item.start, domain, sourceDomain)
    : composeTemporalMaps(placementClock, sealTemporalMap({ stages: [{
      target: authoredTime, source: sourceDomain, pieces: selected.pieces,
    }] }));
  return { source, mapping };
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

function processContext(
  project: NleProject,
  composition: NleComposition,
  track: NleTrack,
  process: NleProcess,
  scope: NleProcessRenderContext["scope"],
): NleProcessRenderContext {
  return {
    project,
    composition,
    track,
    process,
    parameters: process.parameters,
    scope,
    controlDuration: nleProcessControlDuration(process.controlTime),
  };
}

function pictureProcessNode(
  nodes: Record<string, PictureNode>,
  input: string,
  process: NleProcess,
  context: NleProcessRenderContext,
  host: NleRenderResolver,
  parent: LocalTemporalDomain,
  itemClock?: TemporalMap,
): string {
  const effect = host.resolvePictureOperator(process, context);
  const id = `${context.scope.item.id}:picture-operator:${process.id}`;
  if ("rgbTransfer" in effect) {
    const { linear, correction, lut, detail } = effect.rgbTransfer;
    if (linear === undefined && correction === undefined && detail === undefined && (lut === undefined || lut.amount === 0)) return input;
    nodes[id] = { kind: "rgb-transfer", input, transfer: effect.rgbTransfer };
    return id;
  }
  const mapping = resolveNleProcessTime(process.controlTime, context.scope.item.duration);
  nodes[id] = {
    kind: "apply",
    visual: effect.visual,
    inputs: { signal: input },
    controlMappings: bindControls(process.id, effect.controls, context.controlDuration,
      control => itemClock === undefined
        ? operatorControlMapping(mapping, context.scope.item.start, parent, control)
        : composeTemporalMaps(itemClock, sealTemporalMap({ stages: [{
          target: itemClock.stages[0]!.source, source: control, pieces: mapping.pieces,
        }] }))),
  };
  return id;
}

function audioProcessNode(
  nodes: Record<string, AudioNode>,
  input: string,
  process: NleProcess,
  context: NleProcessRenderContext,
  host: NleRenderResolver,
  parent: LocalTemporalDomain,
): string {
  const effect = host.resolveAudioOperator(process, context);
  const mapping = resolveNleProcessTime(process.controlTime, context.scope.item.duration);
  const id = `${context.scope.item.id}:audio-operator:${process.id}`;
  nodes[id] = {
    kind: "apply",
    filter: effect.filter,
    input,
    controlMappings: bindControls(process.id, effect.controls, context.controlDuration,
      control => operatorControlMapping(mapping, context.scope.item.start, parent, control)),
  };
  return id;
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

function audioAdjust(
  nodes: Record<string, AudioNode>,
  input: string,
  applied: string,
  item: NleAdjustItem,
  duration: ExactTemporalValue,
): string {
  const { start, end } = limitProgrammeRange({ start: item.start, end: nleItemEnd(item) }, duration);
  if (compareExactTemporalValues(start, exactTemporalZero()) === 0
    && compareExactTemporalValues(end, duration) === 0) return applied;
  const segments: string[] = [];
  if (compareExactTemporalValues(start, exactTemporalZero()) > 0) {
    const id = `${item.id}:audio-before`;
    nodes[id] = { kind: "restrict", input, range: { start: exactTemporalZero(), end: start } };
    segments.push(id);
  }
  const active = `${item.id}:audio-active`;
  nodes[active] = { kind: "restrict", input: applied, range: { start, end } };
  segments.push(active);
  if (compareExactTemporalValues(end, duration) < 0) {
    const id = `${item.id}:audio-after`;
    nodes[id] = { kind: "restrict", input, range: { start: end, end: structuredClone(duration) } };
    segments.push(id);
  }
  const root = `${item.id}:adjusted-audio`;
  nodes[root] = { kind: "mix", inputs: segments };
  return root;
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

function lowerComposition(
  project: NleProject,
  composition: NleComposition,
  host: NleRenderResolver,
  outputs: NleCompositionOutputs,
  children: Map<string, CompilationGraph>,
): CompilationGraph {
  const { programmeEnd: duration, located, matteByContent, pictureOrder, audioOrder, requiredPicture, requiredAudio } =
    selectNleCompositionOutputs(project, composition, outputs);
  assert(compareExactTemporalValues(duration, exactTemporalZero()) > 0,
    `NLE Composition ${composition.id} has no Picture or Audio placements in its programme.`);
  const domain = sealLocalTemporalDomain({ id: `${composition.id}:time`, duration });
  const pictureDomain = programmeSpace(composition);
  const occurrences: Record<string, Occurrence> = {};
  const pictureNodes: Record<string, PictureNode> = {};
  const audioNodes: Record<string, AudioNode> = {};

  const activeTransitions = composition.transitions.filter(value => requiredPicture.has(value.outgoing) && requiredPicture.has(value.incoming));
  const transitionWindows = new Map(activeTransitions.map(value => [
    value.id, nleTransitionWindow(located.get(value.incoming)!.item.start, value.duration),
  ]));
  const pictureWindows = new Map<string, TemporalRange>();
  const extendPicture = (id: string, requested: TemporalRange): void => {
    const item = located.get(id)!.item;
    const current = pictureWindows.get(id) ?? { start: item.start, end: nleItemEnd(item) };
    const start = compareExactTemporalValues(requested.start, current.start) < 0 ? requested.start : current.start;
    const end = compareExactTemporalValues(requested.end, current.end) > 0 ? requested.end : current.end;
    if (start === current.start && end === current.end) return;
    pictureWindows.set(id, { start, end });
    const matte = matteByContent.get(id);
    if (matte !== undefined) extendPicture(matte.matte, { start, end });
  };
  for (const value of activeTransitions) {
    const window = transitionWindows.get(value.id)!;
    extendPicture(value.outgoing, window);
    extendPicture(value.incoming, window);
  }

  const itemPictureRoots = new Map<string, string>();
  const itemAudioRoots = new Map<string, string>();
  const placements = new Map<string, NlePicturePlacementPart>();
  const movingRoom = new Map<string, Partial<Record<"start" | "end", NleTransitionPictureEdgeRoom>>>();
  for (const [id, { item, track }] of located) {
    const needsPicture = requiredPicture.has(id);
    const needsAudio = requiredAudio.has(id);
    if (!needsPicture && !needsAudio) continue;
    assert(item.kind === "present", `NLE source Item ${item.id} is not a Present.`);
    const range = { start: item.start, end: nleItemEnd(item) };
    const pictureRange = limitProgrammeRange(pictureWindows.get(id) ?? range, duration);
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
    const layout = needsPicture ? resolveNlePictureLayoutAt(composition, item.picture!.layout, item.start, host.resolveLayout) : undefined;
    const layoutRead = needsPicture ? pictureLayoutRead(composition, item, host, domain, authoredTime, placementClock) : undefined;
    const extendedSource = (source: LocalTemporalDomain, readable?: readonly TemporalRange[]) => localRange === undefined
      ? item.sourceTime : selectItemPictureSource(item.sourceTime, authoredTime, source, localRange, readable, (edge, observation) => {
        const room = movingRoom.get(id) ?? {};
        // A Component can resolve a different source duration after an Item edit.
        room[edge] = item.source === "component" ? { duration: observation.duration } : observation;
        movingRoom.set(id, room);
      });
    const placePicture = (input: string, space: LocalSpatialDomain) => {
      const picture = item.picture!;
      const localPicture = itemSpace(item, layout!);
      const fitted = `${id}:picture-fitted`;
      const placed = `${id}:picture-placed`;
      const restricted = `${id}:picture-range`;
      const read = layoutRead;
      let root: string;
      if (read !== undefined) {
        const sampled = cropNlePictureSource(space.region, picture.crop);
        const cropped = sampled === space.region ? input : `${fitted}:source-crop`;
        if (cropped !== input) pictureNodes[cropped] = { kind: "crop", input, region: sampled };
        pictureNodes[fitted] = { kind: "layout-fit", input: cropped, target: localPicture, read, sample: sampled };
        root = fitted;
      } else {
        root = fitItemPicture(pictureNodes, placements, item, input, fitted, localPicture, space);
      }
      for (const process of item.picture!.processes ?? []) {
        if (!process.enabled) continue;
        const applied = pictureProcessNode(pictureNodes, root, process,
          processContext(project, composition, track, process, { kind: "occurrence", item }), host, domain, placementClock);
        if (read === undefined && applied !== root) placements.set(applied, { kind: "bounds", item: id });
        root = applied;
      }
      pictureNodes[placed] = read === undefined
        ? { kind: "remap", input: root, mapping: placementMap(pictureDomain, localPicture, item) }
        : { kind: "layout-place", input: root, target: pictureDomain, read };
      if (read === undefined) placements.set(placed, { kind: "position", item: id });
      pictureNodes[restricted] = { kind: "restrict", input: placed, range: pictureRange };
      itemPictureRoots.set(id, restricted);
    };
    const placeAudio = (input: string) => {
      let root = input;
      for (const process of item.audio!.processes ?? []) {
        if (!process.enabled) continue;
        root = audioProcessNode(audioNodes, root, process,
          processContext(project, composition, track, process, { kind: "occurrence", item }), host, domain);
      }
      const restricted = `${id}:audio-range`;
      audioNodes[restricted] = { kind: "restrict", input: root, range };
      itemAudioRoots.set(id, restricted);
    };

    if (item.source === "composition") {
      const source = findNleComposition(project, item.composition);
      const key = JSON.stringify([source.id, needsPicture, needsAudio]);
      let child = children.get(key);
      if (child === undefined) {
        const lowered = lowerComposition(project, source, host, { picture: needsPicture, audio: needsAudio }, children);
        child = lowered.picture === undefined && lowered.audio === undefined ? lowered : sealCompilationGraph(lowered, false);
        children.set(key, child);
      }
      const mapping = nleCompositionSourceMap(item, child.domain);
      if (needsPicture) {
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
      }
      if (needsAudio) {
        const input = `${id}:composition-audio`;
        const boundaries = item.sourceWindow?.boundaries;
        audioNodes[input] = child.audio === undefined ? { kind: "silence" } : { kind: "composition", child, start: item.start, mapping,
          ...(boundaries === undefined ? {} : { boundaries }) };
        placeAudio(input);
      }
      continue;
    }

    const resolved = resolveItem(project, composition, track, item, host);
    const picture = needsPicture ? resolved.picture : undefined;
    const audio = needsAudio ? resolved.audio : undefined;
    assert(!needsPicture || picture !== undefined, `NLE Item ${id} requires a Picture source.`);
    assert(!needsAudio || audio !== undefined, `NLE Item ${id} requires an Audio source.`);
    const reconstruction = "asset" in item ? item.picture?.reconstruction : undefined;
    const member = resolved.content.kind === "media" ? resolved.content.media.interpretation.picture : undefined;
    const readable = localRange !== undefined && member?.kind === "signal" ? (() => {
      const source = member.map.stages.at(-1)!.source;
      return preimageRanges(member.map, source, { start: exactTemporalZero(), end: source.duration });
    })() : undefined;
    const occurrence = (occurrenceId: string, time: LocalTemporalDomain, start: ExactTemporalValue,
      picture?: PictureRead, audio?: TemporalMap) => {
      occurrences[occurrenceId] = {
        id: occurrenceId, content: resolved.content, domain: time,
        placement: { parent: domain, start, active: { start: exactTemporalZero(), end: time.duration } },
        ...(picture === undefined ? {} : { picture }),
        ...(audio === undefined ? {} : { audio }),
      };
    };
    const pictureReadValue = picture === undefined ? undefined : pictureRead(item, pictureTime, picture,
      reconstruction === undefined ? undefined : host.resolvePictureReconstruction(reconstruction, { project, composition, track, item }),
      itemClock === undefined || picture.time === undefined ? undefined : extendedSource(picture.time, readable),
      resolved.content.kind !== "visual" ? undefined : {
        itemDuration: item.duration,
        frame: { width: layout!.width, height: layout!.height },
        ...(itemClock === undefined ? {} : { clock: sealTemporalMap({
          stages: [{ target: pictureTime, source: authoredTime, pieces: itemClock.pieces }],
        }) }),
        ...(layoutRead === undefined ? {} : { layout: layoutRead }),
      });
    const pictureId = localRange === undefined ? id : `${id}:picture-read`;
    const audioRead = audio === undefined ? undefined : sourceMap(item, authoredTime, audio);
    if (localRange === undefined) occurrence(id, authoredTime, item.start, pictureReadValue, audioRead);
    else {
      occurrence(pictureId, pictureTime, pictureRange.start, pictureReadValue);
      if (audioRead !== undefined) occurrence(id, authoredTime, item.start, undefined, audioRead);
    }
    if (picture !== undefined) {
      const input = `${id}:picture`;
      pictureNodes[input] = { kind: "use", occurrence: pictureId };
      placePicture(input, picture.spatialDomain);
    }
    if (audio !== undefined) {
      const input = `${id}:audio`;
      audioNodes[input] = { kind: "use", occurrence: id };
      placeAudio(input);
    }
  }

  const linearControlMappings = (
    id: string,
    names: readonly string[] | undefined,
    start: ExactTemporalValue,
    duration: ExactTemporalValue,
  ) => bindControls(id, names, duration, control => sealTemporalMap({ stages: [{
    target: domain,
    source: control,
    pieces: [{
      target: { start, end: addExactTemporalValues(start, duration) },
      sourceAtStart: exactTemporalZero(),
      rate: { numerator: 1, denominator: 1 },
    }],
  }] }));

  const matteRoots = new Map<string, string>();
  const resolveMatteRoot = (id: string): string => {
    const cached = matteRoots.get(id);
    if (cached !== undefined) return cached;
    const input = itemPictureRoots.get(id);
    assert(input !== undefined, `NLE Matte content ${id} has no Picture root.`);
    const relation = matteByContent.get(id);
    if (relation === undefined) {
      matteRoots.set(id, input);
      return input;
    }
    const source = resolveMatteRoot(relation.matte);
    const content = located.get(id)!;
    const node = `${relation.content}:matte:${relation.id}`;
    const masked = `${node}:alpha`;
    pictureNodes[masked] = { kind: "alpha-mask", content: input, matte: source };
    pictureNodes[node] = {
      kind: "restrict",
      input: masked,
      range: limitProgrammeRange(pictureWindows.get(id) ?? { start: content.item.start, end: nleItemEnd(content.item) }, duration),
    };
    matteRoots.set(id, node);
    return node;
  };
  for (const id of requiredPicture) resolveMatteRoot(id);

  const transitionByOutgoing = new Map(activeTransitions.map(value => [value.outgoing, value] as const));
  const transitionByIncoming = new Map([...transitionByOutgoing.values()]
    .map((value) => [value.incoming, value] as const));
  const transitionRoot = (value: NleTransition): string => {
    const outgoing = located.get(value.outgoing)!;
    const incoming = located.get(value.incoming)!;
    assert(outgoing.item.kind === "present" && incoming.item.kind === "present",
      `NLE Transition ${value.id} requires Present Items.`);
    const { start, end } = transitionWindows.get(value.id)!;
    const transitionDomain = sealLocalTemporalDomain({
      id: `${value.id}:time`,
      duration: value.duration,
    });
    const effect = host.resolveTransition(value, {
      project,
      composition,
      track: outgoing.track,
      outgoing: outgoing.item,
      incoming: incoming.item,
      domain: transitionDomain,
    });
    const applied = `${value.id}:apply`;
    const restricted = `${value.id}:range`;
    pictureNodes[applied] = {
      kind: "apply",
      visual: effect.visual,
      inputs: {
        outgoing: resolveMatteRoot(value.outgoing),
        incoming: resolveMatteRoot(value.incoming),
      },
      controlMappings: linearControlMappings(value.id, effect.controls, start, transitionDomain.duration),
    };
    pictureNodes[restricted] = {
      kind: "restrict",
      input: applied,
      range: { start: structuredClone(start), end: structuredClone(end) },
    };
    return restricted;
  };

  const chainByMember = new Map<string, { readonly root: string; readonly emit: string }>();
  for (const first of pictureOrder) {
    if (located.get(first)!.item.kind !== "present") continue;
    if (transitionByIncoming.has(first) || !transitionByOutgoing.has(first)) continue;
    const members: string[] = [];
    const segments: string[] = [];
    let current: string | undefined = first;
    let previous: NleTransition | undefined;
    while (current !== undefined) {
      members.push(current);
      const item = located.get(current)!.item;
      const next = transitionByOutgoing.get(current);
      const visibleStart = previous === undefined ? item.start : transitionWindows.get(previous.id)!.end;
      const visibleEnd = next === undefined ? nleItemEnd(item) : transitionWindows.get(next.id)!.start;
      assert(compareExactTemporalValues(visibleStart, visibleEnd) <= 0,
        `NLE Transition chain has intersecting windows at Item ${current}.`);
      if (compareExactTemporalValues(visibleStart, visibleEnd) < 0) {
        const restricted = `${current}:transition-visible:${segments.length}`;
        pictureNodes[restricted] = {
          kind: "restrict",
          input: resolveMatteRoot(current),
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
  for (const id of pictureOrder) {
    const { item, track } = located.get(id)!;
    if (item.kind === "layout") continue;
    if (item.kind === "present") {
      const chain = chainByMember.get(id);
      if (chain !== undefined && chain.emit !== id) continue;
      const contribution = chain?.root ?? resolveMatteRoot(id);
      if (pictureRoot === undefined) pictureRoot = contribution;
      else {
        const over = `${id}:over`;
        pictureNodes[over] = { kind: "over", inputs: [pictureRoot, contribution] };
        pictureRoot = over;
      }
      continue;
    }
    const input = pictureRoot ?? `${composition.id}:transparent`;
    if (pictureRoot === undefined) pictureNodes[input] = { kind: "transparent", spatialDomain: pictureDomain };
    const applied = pictureProcessNode(
      pictureNodes,
      input,
      item,
      processContext(project, composition, track, item, { kind: "adjust", item }),
      host,
      domain,
    );
    const matte = matteByContent.get(id);
    if (matte !== undefined && input !== applied) {
      pictureRoot = `${id}:adjusted-picture`;
      pictureNodes[pictureRoot] = {
        kind: "alpha-mix", input, effect: applied, matte: resolveMatteRoot(matte.matte),
        ranges: [limitProgrammeRange({ start: item.start, end: nleItemEnd(item) }, duration)],
      };
    } else pictureRoot = pictureAdjust(pictureNodes, input, applied, item, duration);
  }

  let audioRoot: string | undefined;
  for (const id of audioOrder) {
    const { item, track } = located.get(id)!;
    if (item.kind === "layout") continue;
    if (item.kind === "present") {
      const contribution = itemAudioRoots.get(id);
      if (contribution === undefined) continue;
      if (audioRoot === undefined) audioRoot = contribution;
      else {
        const mix = `${id}:mix`;
        audioNodes[mix] = { kind: "mix", inputs: [audioRoot, contribution] };
        audioRoot = mix;
      }
      continue;
    }
    const input = audioRoot ?? `${composition.id}:silence`;
    if (audioRoot === undefined) audioNodes[input] = { kind: "silence" };
    const applied = audioProcessNode(
      audioNodes,
      input,
      item,
      processContext(project, composition, track, item, { kind: "adjust", item }),
      host,
      domain,
    );
    audioRoot = audioAdjust(audioNodes, input, applied, item, duration);
  }

  if (outputs.picture && pictureRoot === undefined) {
    pictureRoot = `${composition.id}:transparent`;
    pictureNodes[pictureRoot] = { kind: "transparent", spatialDomain: pictureDomain };
  }
  return {
    id: `${project.id}:${composition.id}`,
    domain,
    occurrences,
    transitionPictureRoom: Object.fromEntries(activeTransitions.flatMap(value => {
      const outgoing = movingRoom.get(value.outgoing)?.end;
      const incoming = movingRoom.get(value.incoming)?.start;
      if (outgoing === undefined && incoming === undefined) return [];
      return [[value.id, { ...(outgoing === undefined ? {} : { outgoing }), ...(incoming === undefined ? {} : { incoming }) }]];
    })),
    ...(pictureRoot === undefined ? {} : {
      pictureDomain,
      picture: { nodes: pictureNodes, root: pictureRoot, placements: Object.fromEntries(placements) },
    }),
    ...(audioRoot === undefined ? {} : { audio: { nodes: audioNodes, root: audioRoot } }),
  };
}

/** Deterministically project the selected Composition into one closed compilation graph. */
export function lowerNleProject(project: NleProject, host: NleRenderResolver,
  entry: NleComposition, outputs: NleCompositionOutputs): CompilationGraph {
  assertNleProject(project);
  return sealCompilationGraph(lowerComposition(project, entry, host, outputs, new Map()));
}

/** Read one Component Picture on the owning Composition's clock, inside its own Picture extent. */
export function lowerNleComponentPicture(project: NleProject, composition: NleComposition, track: NleTrack,
  item: NleComponentItem, host: NleRenderResolver): CompilationGraph {
  const source = resolveItem(project, composition, track, item, host);
  assert(source.picture !== undefined, `NLE Component ${item.id} requires a Picture source.`);
  const domain = sealLocalTemporalDomain({ id: `${composition.id}:time`, duration: nleItemEnd(item) });
  const localTime = sealLocalTemporalDomain({ id: `${item.id}:time`, duration: item.duration });
  const { width, height } = resolveNlePictureLayoutAt(composition, item.picture.layout, item.start, host.resolveLayout);
  const layout = pictureLayoutRead(composition, item, host, domain, localTime);
  const occurrence = {
    id: item.id, domain: localTime, content: source.content,
    placement: { parent: domain, start: item.start, active: { start: exactTemporalZero(), end: item.duration } },
    picture: pictureRead(item, localTime, source.picture, undefined, undefined, {
      itemDuration: item.duration, frame: { width, height }, ...(layout === undefined ? {} : { layout }),
    }),
  };
  return sealCompilationGraph({
    id: `${project.id}:${composition.id}:${item.id}`,
    domain, pictureDomain: source.picture.spatialDomain, occurrences: { [item.id]: occurrence },
    picture: { root: "component-picture", nodes: { "component-picture": { kind: "use", occurrence: item.id } } },
  });
}
