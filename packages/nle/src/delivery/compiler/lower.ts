import type { NlePictureSelection } from "./picture-demand.js";
import { sealCompilationGraph } from "./program.js";
import type { LocalSpatialDomain } from "./spatial.js";
import type {
  CompilationGraph,
  NlePicturePlacementPart,
  NleTransitionPictureEdgeRoom,
  PictureGraph,
  PictureNode,
  PictureOccurrence,
} from "./types.js";
import {
  isPictureCanvasVisual,
  isPictureShaderVisual,
  type PictureAnimatedTrack,
  type PictureSpace3dSurface,
} from "@hypit/picture-program";
import { isNleComponentScene } from "../render-contribution.js";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  exactTemporalRational,
  exactTemporalZero,
  formatExactRationalWire,
  sealLocalTemporalDomain,
  sealTemporalMap,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type LocalTemporalDomain,
  type TemporalMap,
  type TemporalRange,
} from "@hypit/temporal/algebra";
import {
  DEFAULT_NLE_CAMERA_FAR,
  DEFAULT_NLE_CAMERA_NEAR,
  DEFAULT_NLE_PERSPECTIVE,
  assertNleProject,
  compileNleAnimatedTrack,
  defaultNleCameraFov,
  isNlePictureSpace,
  isNlePictureStack,
  nleItemEnd,
  nleProcessControlDuration,
  nleTransitionWindow,
  normalizeNleCameraTransform,
  normalizeNlePictureFrame,
  normalizeNlePictureTransform,
  resolveNleProcess,
  resolveNleProcessTime,
  resolveNleTransition,
  selectNleCompositionOutputs,
} from "../../index.js";
import type {
  NleAdjustItem,
  NleComponentItem,
  NleComposition,
  NleCompositionOutputs,
  NleNonIsolatedPictureStack,
  NlePictureInput,
  NlePictureItem,
  NlePictureLayer,
  NlePicturePresentItem,
  NlePictureSignalTrack,
  NlePictureStack,
  NlePictureTrack,
  NlePictureTransition,
  NleProject,
} from "../../index.js";
import type { NleRenderResolver } from "./resolve.js";
import {
  assert,
  bindScopeAnimatedControls,
  compileAnimationMap,
  compileRigChain,
  compileStackTransformChain,
  createCompositionAnimationContext,
  describePictureInputs,
  exactSeconds,
  hasStackTransform,
  limitProgrammeRange,
  mergeAnimatedControlNames,
  operatorControlMapping,
  pictureRead,
  programmeSpace,
  resolveAssetResources,
  shutterTemporalProgram,
  type NlePictureItemLoweringContext,
  type NlePictureItemLoweringResult,
  type PictureInputLoweringEnv,
  type ProcessContext,
  type ProcessScope,
  type RecordPictureItemLowering,
} from "./lower-animations.js";
import {
  applyEffectMask,
  evaluatePictureProcessEffect,
  lowerNamedMediaInputs,
  lowerNamedPictureInputs,
  pictureAdjust,
  pictureAdjustRun,
  pictureProcessNode,
} from "./lower-processes.js";
import {
  lowerComponentSceneGraph,
  resolveComponentPicture,
  resolvePictureItem,
} from "./lower-component-scene.js";
import { lowerAudioComposition } from "./lower-audio.js";
import {
  lowerPictureItemWithLower,
  lowerPicturePresentWithLower,
} from "./lower-picture-item.js";

export {
  evaluatePictureProcessEffect,
  resolveComponentPicture,
  type NlePictureItemLoweringContext,
  type NlePictureItemLoweringResult,
  type RecordPictureItemLowering,
};

export function lowerPicturePresent(
  project: NleProject,
  composition: NleComposition,
  track: NlePictureTrack | undefined,
  item: NlePicturePresentItem,
  host: NleRenderResolver,
  children: Map<string, CompilationGraph>,
  context: NlePictureItemLoweringContext,
  record?: RecordPictureItemLowering,
): NlePictureItemLoweringResult {
  return lowerPicturePresentWithLower(project, composition, track, item, host, children, context, record, lowerComposition);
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
  return lowerPictureItemWithLower(project, composition, track, item, host, children, context, record, lowerComposition);
}

function createTransitionChainBuilder(input: {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly host: NleRenderResolver;
  readonly domain: LocalTemporalDomain;
  readonly pictureDomain: LocalSpatialDomain;
  readonly compositionEnv: PictureInputLoweringEnv;
  readonly animContext: ReturnType<typeof createCompositionAnimationContext>;
  readonly itemById: (id: string) => NlePictureItem;
  readonly transitionWindows: ReadonlyMap<string, TemporalRange>;
  readonly itemPictureRoots: ReadonlyMap<string, string>;
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly pictureNodes: Record<string, PictureNode>;
}) {
  const {
    project, composition, host, domain, pictureDomain, compositionEnv, animContext,
    itemById, transitionWindows, itemPictureRoots, occurrences, pictureNodes,
  } = input;

  const linearControlMappings = (
    id: string,
    names: readonly string[] | undefined,
    start: ExactTemporalValue,
    spanDuration: ExactTemporalValue,
  ): Readonly<Record<string, TemporalMap>> => {
    if (names === undefined || names.length === 0) return {};
    const compMapping = resolveNleProcessTime(undefined, domain.duration);
    return Object.fromEntries(names.map(name => {
      if (name === "comp") {
        return [name, operatorControlMapping(compMapping, exactTemporalZero(), domain, { id: `${id}:comp`, duration: domain.duration })];
      }
      const control = sealLocalTemporalDomain({ id: `${id}:${name}`, duration: spanDuration });
      return [name, sealTemporalMap({ stages: [{
        target: domain,
        source: control,
        pieces: [{
          target: { start, end: addExactTemporalValues(start, spanDuration) },
          sourceAtStart: exactTemporalZero(),
          rate: { numerator: 1, denominator: 1 },
        }],
      }] })];
    }));
  };

  const pictureRootOf = (id: string): string => {
    const root = itemPictureRoots.get(id);
    assert(root !== undefined, `NLE Present ${id} has no Picture root.`);
    return root;
  };

  const transitionRoot = (value: NlePictureTransition): string => {
    const { start, end } = transitionWindows.get(value.id)!;
    const transitionDomain = sealLocalTemporalDomain({
      id: `${value.id}:time`,
      duration: value.duration,
    });
    const resolved = resolveNleTransition(project, value);
    const resources = resolveAssetResources(resolved.assets, host);
    const declaredPorts = host.pictureInputPorts("transition", resolved.operator, `Transition ${resolved.id}`);
    const pictureInputInfo = describePictureInputs(project, resolved.pictureInputs, declaredPorts, host, composition.picture.canvas);
    const compiledAnimations = compileAnimationMap(resolved.animations, transitionDomain.duration, animContext);
    const effect = host.resolveTransition(resolved, {
      domain: transitionDomain,
      ...(resolved.animations === undefined ? {} : { animations: resolved.animations }),
      ...(compiledAnimations === undefined ? {} : { compiledAnimations }),
      ...(pictureInputInfo === undefined ? {} : { pictureInputs: pictureInputInfo }),
      ...(resources === undefined ? {} : { resources }),
    });
    const applied = `${value.id}:apply`;
    const restricted = `${value.id}:range`;
    const inputs = {
      outgoing: pictureRootOf(value.outgoing),
      incoming: pictureRootOf(value.incoming),
    };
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
    const loweredPictureInputs = lowerNamedPictureInputs({
      prefix: applied,
      pictureInputs: resolved.pictureInputs,
      ...(declaredPorts === undefined ? {} : { declaredPorts }),
      env: compositionEnv,
      occurrences,
      nodes: pictureNodes,
      parent: domain,
      start,
      duration: value.duration,
      targetDomain: pictureDomain,
    });
    for (const name of Object.keys(loweredPictureInputs)) {
      assert(extraInputs[name] === undefined, `NLE Transition ${value.id} input "${name}" collides between pictureInputs and mediaInputs.`);
    }
    const allInputs = { ...extraInputs, ...loweredPictureInputs, ...inputs };
    const animParams = "shader" in effect ? effect.shader.animatedParams : "canvas" in effect ? effect.animatedParams : undefined;
    const controlMappings = linearControlMappings(value.id, mergeAnimatedControlNames(effect.controls, animParams), start, transitionDomain.duration);
    pictureNodes[applied] = "dissolve" in effect
      ? {
          kind: "dissolve",
          outgoing: inputs.outgoing,
          incoming: inputs.incoming,
          dissolve: effect.dissolve,
          controlMappings,
        }
      : "shader" in effect
        ? { kind: "shader", shader: effect.shader, inputs: allInputs, controlMappings }
        : {
            kind: "canvas",
            visual: effect.canvas,
            inputs: allInputs,
            controlMappings,
            ...(effect.animatedParams === undefined ? {} : { animatedParams: effect.animatedParams }),
            spatialDomain: pictureDomain,
          };
    pictureNodes[restricted] = {
      kind: "restrict",
      input: applied,
      range: { start: structuredClone(start), end: structuredClone(end) },
    };
    return restricted;
  };

  const buildTransitionChains = (
    order: readonly string[],
    transitions: readonly NlePictureTransition[],
  ): Map<string, { readonly root: string; readonly emit: string }> => {
    const byOutgoing = new Map(transitions.map(value => [value.outgoing, value] as const));
    const byIncoming = new Map([...byOutgoing.values()].map(value => [value.incoming, value] as const));
    const chains = new Map<string, { readonly root: string; readonly emit: string }>();
    for (const first of order) {
      if (itemById(first).kind !== "present") continue;
      if (byIncoming.has(first) || !byOutgoing.has(first)) continue;
      const members: string[] = [];
      const segments: string[] = [];
      let current: string | undefined = first;
      let previous: NlePictureTransition | undefined;
      while (current !== undefined) {
        members.push(current);
        const item = itemById(current);
        const next = byOutgoing.get(current);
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
        order.indexOf(member) > order.indexOf(latest) ? member : latest, members[0]!);
      for (const member of members) chains.set(member, { root, emit });
    }
    return chains;
  };

  return { pictureRootOf, buildTransitionChains };
}

function lowerCompositionSignals(input: {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly signalTracks: readonly NlePictureSignalTrack[];
  readonly duration: ExactTemporalValue;
  readonly domain: LocalTemporalDomain;
  readonly pictureDomain: LocalSpatialDomain;
  readonly signalItems: ReadonlyMap<string, { readonly item: NlePicturePresentItem }>;
  readonly requiredSignals: ReadonlySet<string>;
  readonly activeSignalTransitions: readonly NlePictureTransition[];
  readonly pictureWindows: ReadonlyMap<string, TemporalRange>;
  readonly host: NleRenderResolver;
  readonly children: Map<string, CompilationGraph>;
  readonly occurrences: Record<string, PictureOccurrence>;
  readonly pictureNodes: Record<string, PictureNode>;
  readonly itemPictureRoots: Map<string, string>;
  readonly placements: Map<string, NlePicturePlacementPart>;
  readonly movingRoom: Map<string, Partial<Record<"start" | "end", NleTransitionPictureEdgeRoom>>>;
  readonly signalRoots: Map<string, string>;
  readonly pictureRootOf: (id: string) => string;
  readonly buildTransitionChains: (
    order: readonly string[],
    transitions: readonly NlePictureTransition[],
  ) => Map<string, { readonly root: string; readonly emit: string }>;
  readonly record?: RecordPictureItemLowering;
  readonly selection?: NlePictureSelection;
}): void {
  const {
    project, composition, signalTracks, duration, domain, pictureDomain, signalItems, requiredSignals,
    activeSignalTransitions, pictureWindows, host, children, occurrences, pictureNodes, itemPictureRoots,
    placements, movingRoom, signalRoots, pictureRootOf, buildTransitionChains, record, selection,
  } = input;
  if (signalTracks.length === 0) return;
  const signalById = new Map(signalTracks.map(signal => [signal.id, signal] as const));
  const signalOfItem = new Map<string, string>();
  const signalDeps = new Map<string, Set<string>>();
  for (const signal of signalTracks) {
    signalDeps.set(signal.id, new Set());
    for (const item of signal.items) signalOfItem.set(item.id, signal.id);
  }
  const addSignalDep = (ownerSignal: string, picInput: NlePictureInput) => {
    if (picInput.source === "signal") signalDeps.get(ownerSignal)!.add(picInput.signal);
  };
  for (const signal of signalTracks) {
    for (const item of signal.items) {
      if (item.source === "component") {
        for (const picInput of Object.values(item.pictureInputs ?? {})) addSignalDep(signal.id, picInput);
      }
      for (const process of item.picture.processes ?? []) {
        for (const picInput of Object.values(process.pictureInputs ?? {})) addSignalDep(signal.id, picInput);
        if (process.mask?.kind === "picture") addSignalDep(signal.id, process.mask.input);
      }
    }
  }
  for (const transition of composition.picture.transitions) {
    const owner = signalOfItem.get(transition.outgoing);
    if (owner === undefined) continue;
    for (const picInput of Object.values(transition.pictureInputs ?? {})) addSignalDep(owner, picInput);
  }
  const orderedSignals: NlePictureSignalTrack[] = [];
  const visitedSignals = new Set<string>();
  const visitSignal = (signalId: string) => {
    if (visitedSignals.has(signalId)) return;
    visitedSignals.add(signalId);
    for (const dep of signalDeps.get(signalId) ?? []) visitSignal(dep);
    const track = signalById.get(signalId);
    if (track !== undefined) orderedSignals.push(track);
  };
  for (const signal of signalTracks) visitSignal(signal.id);

  for (const signal of orderedSignals) {
    const activeIds = signal.enabled
      ? signal.items.filter(item => requiredSignals.has(item.id)).map(item => item.id)
      : [];
    if (activeIds.length === 0) {
      const emptyId = `${composition.id}:signal:${signal.id}:empty`;
      pictureNodes[emptyId] = { kind: "transparent", spatialDomain: pictureDomain };
      signalRoots.set(signal.id, emptyId);
      continue;
    }
    const activeIdSet = new Set(activeIds);
    for (const id of activeIds) {
      const { item } = signalItems.get(id)!;
      const context: NlePictureItemLoweringContext = {
        duration,
        domain,
        pictureDomain,
        pictureWindow: pictureWindows.get(id),
        signalRoots,
        ...(selection === undefined ? {} : { selection }),
      };
      const unit = lowerPicturePresent(project, composition, undefined, item, host, children, context, record);
      Object.assign(occurrences, unit.occurrences);
      Object.assign(pictureNodes, unit.pictureNodes);
      for (const [key, value] of unit.itemPictureRoots) itemPictureRoots.set(key, value);
      for (const [key, value] of unit.placements) placements.set(key, value);
      for (const [key, value] of unit.movingRoom) movingRoom.set(key, value);
    }
    const trackTransitions = activeSignalTransitions.filter(
      value => activeIdSet.has(value.outgoing) && activeIdSet.has(value.incoming),
    );
    const signalChains = buildTransitionChains(activeIds, trackTransitions);
    const contributions: string[] = [];
    for (const id of activeIds) {
      const chain = signalChains.get(id);
      if (chain !== undefined && chain.emit !== id) continue;
      contributions.push(chain?.root ?? pictureRootOf(id));
    }
    let signalRoot: string;
    if (contributions.length === 0) {
      signalRoot = `${composition.id}:signal:${signal.id}:empty`;
      pictureNodes[signalRoot] = { kind: "transparent", spatialDomain: pictureDomain };
    } else if (contributions.length === 1) {
      signalRoot = contributions[0]!;
    } else {
      signalRoot = `${composition.id}:signal:${signal.id}`;
      pictureNodes[signalRoot] = { kind: "over", inputs: contributions };
    }
    signalRoots.set(signal.id, signalRoot);
  }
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
  const { pictureItems, pictureOrder, requiredPicture, signalItems, requiredSignals } = selected;
  const pictureDomain = programmeSpace(composition);
  const occurrences: Record<string, PictureOccurrence> = {};
  const pictureNodes: Record<string, PictureNode> = {};

  const activeMainTransitions = composition.picture.transitions.filter(value => value.enabled !== false
    && requiredPicture.has(value.outgoing) && requiredPicture.has(value.incoming));
  const activeSignalTransitions = composition.picture.transitions.filter(value => value.enabled !== false
    && requiredSignals.has(value.outgoing) && requiredSignals.has(value.incoming));
  const allActiveTransitions = [...activeSignalTransitions, ...activeMainTransitions];
  const itemById = (id: string): NlePictureItem =>
    (pictureItems.get(id) ?? signalItems.get(id))!.item;
  const transitionWindows = new Map(allActiveTransitions.map(value => [
    value.id, nleTransitionWindow(itemById(value.incoming).start, value.duration),
  ]));
  const pictureWindows = new Map<string, TemporalRange>();
  const extendPicture = (id: string, requested: TemporalRange): void => {
    const item = itemById(id);
    const current = pictureWindows.get(id) ?? { start: item.start, end: nleItemEnd(item) };
    const start = compareExactTemporalValues(requested.start, current.start) < 0 ? requested.start : current.start;
    const end = compareExactTemporalValues(requested.end, current.end) > 0 ? requested.end : current.end;
    if (start === current.start && end === current.end) return;
    pictureWindows.set(id, { start, end });
  };
  for (const value of allActiveTransitions) {
    const window = transitionWindows.get(value.id)!;
    extendPicture(value.outgoing, window);
    extendPicture(value.incoming, window);
  }

  const itemPictureRoots = new Map<string, string>();
  const placements = new Map<string, NlePicturePlacementPart>();
  const movingRoom = new Map<string, Partial<Record<"start" | "end", NleTransitionPictureEdgeRoom>>>();
  const signalRoots = new Map<string, string>();
  const compositionEnv: PictureInputLoweringEnv = {
    project,
    host,
    children,
    pictureDomain,
    lowerChildComposition: lowerComposition,
    ...(composition.picture.colorSpace === undefined ? {} : { colorSpace: composition.picture.colorSpace }),
    signalRoots,
    ...(record === undefined ? {} : { record }),
    ...(selection === undefined ? {} : { selection }),
  };

  const animContext = createCompositionAnimationContext(composition, duration);
  const { pictureRootOf, buildTransitionChains } = createTransitionChainBuilder({
    project,
    composition,
    host,
    domain,
    pictureDomain,
    compositionEnv,
    animContext,
    itemById,
    transitionWindows,
    itemPictureRoots,
    occurrences,
    pictureNodes,
  });

  // Lower offscreen `<signal>` tracks in topological dependency order before main tracks.
  lowerCompositionSignals({
    project,
    composition,
    signalTracks: composition.picture.signals ?? [],
    duration,
    domain,
    pictureDomain,
    signalItems,
    requiredSignals,
    activeSignalTransitions,
    pictureWindows,
    host,
    children,
    occurrences,
    pictureNodes,
    itemPictureRoots,
    placements,
    movingRoom,
    signalRoots,
    pictureRootOf,
    buildTransitionChains,
    ...(record === undefined ? {} : { record }),
    ...(selection === undefined ? {} : { selection }),
  });

  // Map each track to its enclosing non-isolated `<stack isolate="false">` ancestors (innermost first, resetting at any `isolate="true"`),
  // and record which tracks live inside a 3D `<space>`.
  const trackInheritedStacks = new Map<string, readonly NleNonIsolatedPictureStack[]>();
  const spaceTrackIds = new Set<string>();
  const collectInherited = (layers: readonly NlePictureLayer[], ancestors: readonly NleNonIsolatedPictureStack[]) => {
    for (const layer of layers) {
      if (!layer.enabled) continue;
      if (isNlePictureStack(layer)) {
        if (layer.isolate) collectInherited(layer.tracks, []);
        else collectInherited(layer.tracks, [layer, ...ancestors]);
      } else if (isNlePictureSpace(layer)) {
        for (const childTrack of layer.tracks) spaceTrackIds.add(childTrack.id);
      } else {
        trackInheritedStacks.set(layer.id, ancestors);
      }
    }
  };
  collectInherited(composition.picture.tracks, []);

  for (const id of requiredPicture) {
    const { item, track } = pictureItems.get(id)!;
    assert(item.kind === "present", `NLE Picture source Item ${item.id} is not a Present.`);
    const inSpace3d = spaceTrackIds.has(track.id);
    const inheritedStacks = inSpace3d ? undefined : trackInheritedStacks.get(track.id);
    const context: NlePictureItemLoweringContext = {
      duration,
      domain,
      pictureDomain,
      pictureWindow: pictureWindows.get(id),
      signalRoots,
      ...(selection === undefined ? {} : { selection }),
      ...(inheritedStacks !== undefined && inheritedStacks.length > 0 ? { inheritedStacks } : {}),
      ...(inSpace3d ? { inSpace3d: true } : {}),
    };
    const unit = lowerPicturePresent(project, composition, track, item, host, children, context, record);
    record?.(composition, track, item, context, unit);
    Object.assign(occurrences, unit.occurrences);
    Object.assign(pictureNodes, unit.pictureNodes);
    for (const [key, value] of unit.itemPictureRoots) itemPictureRoots.set(key, value);
    for (const [key, value] of unit.placements) placements.set(key, value);
    for (const [key, value] of unit.movingRoom) movingRoom.set(key, value);
  }

  const chainByMember = buildTransitionChains(pictureOrder, activeMainTransitions);
  const pictureOrderSet = new Set(pictureOrder);
  const wholeRange: TemporalRange = { start: exactTemporalZero(), end: duration };

  const makeCompControl = (id: string): Readonly<Record<string, TemporalMap>> => ({
    comp: operatorControlMapping(
      resolveNleProcessTime(undefined, domain.duration),
      exactTemporalZero(),
      domain,
      { id, duration: domain.duration },
    ),
  });

  const lowerLayers = (
    layers: readonly NlePictureLayer[],
    initialRoot: string | undefined,
    inheritedForIsolated: readonly NleNonIsolatedPictureStack[],
  ): string | undefined => {
    let currentRoot = initialRoot;
    for (const layer of layers) {
      if (!layer.enabled) continue;
      if (isNlePictureSpace(layer)) {
        const spaceSurfaces: PictureSpace3dSurface[] = [];
        const spaceInputs: Record<string, string> = {};
        const spaceAnimatedParams: Record<string, PictureAnimatedTrack> = {};
        const spaceRigRoots: string[] = [];
        const surfaceSpecs: Record<string, unknown>[] = [];
        let surfIdx = 0;
        for (const childTrack of layer.tracks) {
          if (!childTrack.enabled) continue;
          for (const item of childTrack.items) {
            if (!pictureOrderSet.has(item.id) || item.kind !== "present") continue;
            const frame = normalizeNlePictureFrame(item.picture.frame);
            const transform = normalizeNlePictureTransform(item.picture.transform);
            const startWire = formatExactRationalWire(exactTemporalRational(item.start));
            const endWire = formatExactRationalWire(exactTemporalRational(nleItemEnd(item)));
            const prefix = `sf_${surfIdx}_`;
            surfIdx += 1;
            const anims = item.picture.animations;
            if (anims !== undefined) {
              for (const [prop, animTrack] of Object.entries(anims)) {
                if (animTrack === undefined) continue;
                spaceAnimatedParams[`${prefix}${prop}`] = {
                  ...compileNleAnimatedTrack(animTrack, item.duration, item.start, animContext),
                  control: "comp",
                };
              }
            }
            if (transform?.parent !== undefined) spaceRigRoots.push(transform.parent);
            spaceInputs[item.id] = pictureRootOf(item.id);
            spaceSurfaces.push({
              id: item.id,
              ...(item.picture.blendMode === undefined || item.picture.blendMode === "normal" ? {} : { blendMode: item.picture.blendMode }),
              ...(transform?.backfaceVisible === false ? { backfaceVisible: false } : {}),
            });
            surfaceSpecs.push({
              prefix,
              start: startWire,
              end: endWire,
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
              opacity: item.picture.opacity ?? 1,
              blendMode: item.picture.blendMode ?? "normal",
              backfaceVisible: transform?.backfaceVisible !== false,
              ...(transform?.parent === undefined ? {} : { parentRig: transform.parent }),
            });
          }
        }
        if (spaceSurfaces.length === 0) continue;

        const defaultFov = defaultNleCameraFov(composition.picture.canvas.height);
        const cameraShots: Record<string, unknown>[] = [];
        if (layer.camera !== undefined && layer.camera.enabled) {
          const orderedShots = layer.camera.items
            .filter(shot => shot.enabled)
            .toSorted((a, b) => compareExactTemporalValues(a.start, b.start));
          for (let i = 0; i < orderedShots.length; i++) {
            const shot = orderedShots[i]!;
            const c = normalizeNleCameraTransform(shot.camera);
            const startWire = formatExactRationalWire(exactTemporalRational(shot.start));
            const endWire = formatExactRationalWire(exactTemporalRational(nleItemEnd(shot)));
            const prefix = `cam_${i}_`;
            const anims = shot.animations;
            if (anims !== undefined) {
              for (const [prop, animTrack] of Object.entries(anims)) {
                if (animTrack === undefined) continue;
                spaceAnimatedParams[`${prefix}${prop}`] = {
                  ...compileNleAnimatedTrack(animTrack, shot.duration, shot.start, animContext),
                  control: "comp",
                };
              }
            }
            if (c.parent !== undefined) spaceRigRoots.push(c.parent);
            const hasLookAt = c.targetX !== undefined || c.targetY !== undefined || c.targetZ !== undefined
              || anims?.target !== undefined || anims?.targetX !== undefined || anims?.targetY !== undefined || anims?.targetZ !== undefined;
            cameraShots.push({
              prefix,
              start: startWire,
              end: endWire,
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

        const rigBundle = spaceRigRoots.length > 0 ? compileRigChain(composition, spaceRigRoots, animContext) : undefined;
        if (rigBundle !== undefined) Object.assign(spaceAnimatedParams, rigBundle.animatedParams);

        const spaceNodeId = `${layer.id}:space-3d`;
        pictureNodes[spaceNodeId] = {
          kind: "space-3d",
          inputs: spaceInputs,
          spatialDomain: pictureDomain,
          controlMappings: makeCompControl(`${spaceNodeId}:comp`),
          space3d: {
            surfaces: spaceSurfaces,
            builtinEvaluator: "nle-space-3d",
            ...(Object.keys(spaceAnimatedParams).length > 0 ? { animatedParams: spaceAnimatedParams } : {}),
            data: {
              canvasW: composition.picture.canvas.width,
              canvasH: composition.picture.canvas.height,
              canvasCx: composition.picture.canvas.width * 0.5,
              canvasCy: composition.picture.canvas.height * 0.5,
              compDuration: formatExactRationalWire(exactTemporalRational(duration)),
              defaultPersp: DEFAULT_NLE_PERSPECTIVE,
              defaultFov,
              defaultNear: DEFAULT_NLE_CAMERA_NEAR,
              defaultFar: DEFAULT_NLE_CAMERA_FAR,
              cameraShots,
              surfaces: surfaceSpecs,
              ...(rigBundle !== undefined ? { rigs: rigBundle.rigs } : {}),
            },
          },
        };
        let spaceRoot: string = spaceNodeId;

        const activeOuterStacks = inheritedForIsolated.filter(hasStackTransform);
        if (activeOuterStacks.length > 0) {
          const xformId = `${layer.id}:space-xform`;
          const stackBundle = compileStackTransformChain(activeOuterStacks, duration, "s_", animContext);
          const outerRigBundle = stackBundle.parentRigs.length > 0
            ? compileRigChain(composition, stackBundle.parentRigs, animContext)
            : undefined;
          const animatedParams: Record<string, PictureAnimatedTrack> = {
            ...stackBundle.animatedParams,
            ...(outerRigBundle?.animatedParams ?? {}),
          };
          pictureNodes[xformId] = {
            kind: "spatial",
            input: spaceRoot,
            controlMappings: makeCompControl(`${xformId}:comp`),
            spatial: {
              builtinEvaluator: "nle-stack-transform",
              ...(Object.keys(animatedParams).length > 0 ? { animatedParams } : {}),
              data: {
                stacks: stackBundle.stacks,
                compDuration: formatExactRationalWire(exactTemporalRational(duration)),
                canvasCx: composition.picture.canvas.width * 0.5,
                canvasCy: composition.picture.canvas.height * 0.5,
                ...(outerRigBundle !== undefined ? { rigs: outerRigBundle.rigs } : {}),
              },
            },
          };
          spaceRoot = xformId;
        }

        if (layer.motionBlur !== undefined) {
          const mbId = `${layer.id}:space-motion-blur`;
          pictureNodes[mbId] = { kind: "temporal", input: spaceRoot, temporal: shutterTemporalProgram(layer.motionBlur) };
          spaceRoot = mbId;
        }

        const hasOpacityAnim = layer.animations?.opacity !== undefined;
        const staticOpacity = layer.opacity ?? 1;
        if (hasOpacityAnim) {
          const opId = `${layer.id}:space-opacity`;
          pictureNodes[opId] = {
            kind: "spatial",
            input: spaceRoot,
            controlMappings: makeCompControl(`${opId}:comp`),
            spatial: {
              builtinEvaluator: "nle-opacity",
              animatedParams: {
                opacity: { ...compileNleAnimatedTrack(layer.animations!.opacity!, duration, 0, animContext), control: "comp" },
              },
              data: { opacity: staticOpacity },
            },
          };
          spaceRoot = opId;
        } else if (staticOpacity < 1) {
          const opId = `${layer.id}:space-opacity`;
          pictureNodes[opId] = { kind: "composite", input: spaceRoot, opacity: staticOpacity };
          spaceRoot = opId;
        }

        if (layer.mask !== undefined) {
          const bg = currentRoot ?? `${layer.id}:space-mask-bg`;
          if (currentRoot === undefined) pictureNodes[bg] = { kind: "transparent", spatialDomain: pictureDomain };
          let layerForOver = spaceRoot;
          if (layer.blendMode !== undefined && layer.blendMode !== "normal") {
            const blendId = `${layer.id}:space-blend`;
            pictureNodes[blendId] = { kind: "composite", input: spaceRoot, blendMode: layer.blendMode };
            layerForOver = blendId;
          }
          const combinedId = `${layer.id}:space-mask-combined`;
          pictureNodes[combinedId] = { kind: "over", inputs: [bg, layerForOver] };
          currentRoot = applyEffectMask(
            pictureNodes,
            occurrences,
            bg,
            combinedId,
            `${layer.id}:space-mask`,
            layer.mask,
            { scope: { id: layer.id, start: exactTemporalZero(), duration }, parameters: {}, controlDuration: duration },
            compositionEnv,
            domain,
            pictureDomain,
            wholeRange,
            undefined,
            animContext,
          );
        } else {
          if (layer.blendMode !== undefined && layer.blendMode !== "normal") {
            const blendId = `${layer.id}:space-blend`;
            pictureNodes[blendId] = { kind: "composite", input: spaceRoot, blendMode: layer.blendMode };
            spaceRoot = blendId;
          }
          if (currentRoot === undefined) {
            currentRoot = spaceRoot;
          } else {
            const overId = `${layer.id}:space-over`;
            pictureNodes[overId] = { kind: "over", inputs: [currentRoot, spaceRoot] };
            currentRoot = overId;
          }
        }
        continue;
      }
      if (!isNlePictureStack(layer)) {
        for (let itemIndex = 0; itemIndex < layer.items.length; itemIndex += 1) {
          const item = layer.items[itemIndex]!;
          if (!pictureOrderSet.has(item.id)) continue;
          if (item.kind === "present") {
            const chain = chainByMember.get(item.id);
            if (chain !== undefined && chain.emit !== item.id) continue;
            const contribution = chain?.root ?? pictureRootOf(item.id);
            if (currentRoot === undefined) currentRoot = contribution;
            else {
              const over = `${item.id}:over`;
              pictureNodes[over] = { kind: "over", inputs: [currentRoot, contribution] };
              currentRoot = over;
            }
            continue;
          }

          // Collect maximal contiguous run of active adjust items on this track.
          const run: NleAdjustItem[] = [item];
          while (itemIndex + 1 < layer.items.length) {
            const nextItem = layer.items[itemIndex + 1]!;
            if (!pictureOrderSet.has(nextItem.id)) {
              itemIndex += 1;
              continue;
            }
            if (nextItem.kind !== "adjust") break;
            run.push(nextItem);
            itemIndex += 1;
          }

          const baseInput = currentRoot ?? `${composition.id}:transparent:${item.id}`;
          if (currentRoot === undefined) pictureNodes[baseInput] = { kind: "transparent", spatialDomain: pictureDomain };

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
            const lowered: {
              readonly item: NleAdjustItem;
              readonly applied: string;
              readonly start: ExactTemporalValue;
              readonly end: ExactTemporalValue;
            }[] = [];
            for (const entry of ranged) {
              const context: NlePictureItemLoweringContext = {
                duration,
                domain,
                pictureDomain,
                pictureWindow: undefined,
                signalRoots,
                processInput: baseInput,
              };
              const unit = lowerPictureItem(project, composition, layer, entry.item, host, children, context);
              record?.(composition, layer, entry.item, context, unit);
              Object.assign(occurrences, unit.occurrences);
              Object.assign(pictureNodes, unit.pictureNodes);
              for (const [key, value] of unit.placements) placements.set(key, value);
              lowered.push({
                item: entry.item,
                applied: unit.itemPictureRoots.get(entry.item.id)!,
                start: entry.start,
                end: entry.end,
              });
            }
            currentRoot = pictureAdjustRun(pictureNodes, baseInput, lowered, duration);
            continue;
          }

          let chainedInput = baseInput;
          for (const adjustItem of run) {
            const context: NlePictureItemLoweringContext = {
              duration,
              domain,
              pictureDomain,
              pictureWindow: undefined,
              signalRoots,
              processInput: chainedInput,
            };
            const unit = lowerPictureItem(project, composition, layer, adjustItem, host, children, context);
            record?.(composition, layer, adjustItem, context, unit);
            Object.assign(occurrences, unit.occurrences);
            Object.assign(pictureNodes, unit.pictureNodes);
            for (const [key, value] of unit.placements) placements.set(key, value);
            const applied = unit.itemPictureRoots.get(adjustItem.id)!;
            chainedInput = pictureAdjust(pictureNodes, chainedInput, applied, adjustItem, duration);
          }
          currentRoot = chainedInput;
        }
        continue;
      }
      if (!layer.isolate) {
        currentRoot = lowerLayers(layer.tracks, currentRoot, [layer, ...inheritedForIsolated]);
        continue;
      }
      const childRoot = lowerLayers(layer.tracks, undefined, []);
      if (childRoot === undefined) continue;
      const isoId = `${layer.id}:stack-isolate`;
      pictureNodes[isoId] = { kind: "over", inputs: [childRoot], isolate: true };
      let stackRoot: string = isoId;

      if (layer.clip !== undefined) {
        const clipId = `${layer.id}:stack-clip`;
        pictureNodes[clipId] = {
          kind: "crop",
          input: stackRoot,
          region: structuredClone(layer.clip),
          unclamped: true,
        };
        stackRoot = clipId;
      }

      const activeStacks: NlePictureStack[] = [
        ...(hasStackTransform(layer) ? [layer] : []),
        ...inheritedForIsolated.filter(hasStackTransform),
      ];
      if (activeStacks.length > 0) {
        const xformId = `${layer.id}:stack-xform`;
        const stackBundle = compileStackTransformChain(activeStacks, duration, "s_", animContext);
        const rigBundle = stackBundle.parentRigs.length > 0
          ? compileRigChain(composition, stackBundle.parentRigs, animContext)
          : undefined;
        const animatedParams: Record<string, PictureAnimatedTrack> = {
          ...stackBundle.animatedParams,
          ...(rigBundle?.animatedParams ?? {}),
        };
        pictureNodes[xformId] = {
          kind: "spatial",
          input: stackRoot,
          controlMappings: makeCompControl(`${xformId}:comp`),
          spatial: {
            builtinEvaluator: "nle-stack-transform",
            ...(Object.keys(animatedParams).length > 0 ? { animatedParams } : {}),
            data: {
              stacks: stackBundle.stacks,
              compDuration: formatExactRationalWire(exactTemporalRational(duration)),
              canvasCx: composition.picture.canvas.width * 0.5,
              canvasCy: composition.picture.canvas.height * 0.5,
              ...(rigBundle !== undefined ? { rigs: rigBundle.rigs } : {}),
            },
          },
        };
        stackRoot = xformId;
      }

      if (layer.motionBlur !== undefined) {
        const mbId = `${layer.id}:stack-motion-blur`;
        pictureNodes[mbId] = { kind: "temporal", input: stackRoot, temporal: shutterTemporalProgram(layer.motionBlur) };
        stackRoot = mbId;
      }

      const stackScope: ProcessScope = { id: layer.id, start: exactTemporalZero(), duration };
      for (const process of layer.processes ?? []) {
        if (!process.enabled) continue;
        const resolvedProc = resolveNleProcess(project, process);
        const resources = resolveAssetResources(resolvedProc.assets, host);
        const declaredPorts = host.pictureInputPorts("pictureProcess", resolvedProc.operator, `Stack ${layer.id} Process ${resolvedProc.id}`);
        const pictureInputsInfo = describePictureInputs(project, resolvedProc.pictureInputs, declaredPorts, host, composition.picture.canvas);
        const activeRange = resolvedProc.activeRange;
        const procScope: ProcessScope = activeRange === undefined
          ? stackScope
          : {
              id: layer.id,
              start: activeRange.start,
              duration: subtractExactTemporalValues(activeRange.end, activeRange.start),
            };
        const compiledAnimations = compileAnimationMap(resolvedProc.animations, procScope.duration, animContext);
        const procCtx: ProcessContext = {
          scope: procScope,
          parameters: resolvedProc.parameters,
          ...(resolvedProc.animations === undefined ? {} : { animations: resolvedProc.animations }),
          ...(compiledAnimations === undefined ? {} : { compiledAnimations }),
          ...(resources === undefined ? {} : { resources }),
          ...(pictureInputsInfo === undefined ? {} : { pictureInputs: pictureInputsInfo }),
          controlDuration: nleProcessControlDuration(resolvedProc.controlTime, procScope.duration),
        };
        stackRoot = pictureProcessNode(
          pictureNodes, occurrences, stackRoot, resolvedProc, procCtx, declaredPorts, compositionEnv, domain, pictureDomain, undefined, wholeRange,
          effectNode => placements.set(effectNode, { kind: "process", item: layer.id, process: process.id }),
          true, animContext,
        );
      }

      const hasOpacityAnim = layer.animations?.opacity !== undefined;
      const staticOpacity = layer.opacity ?? 1;
      if (hasOpacityAnim) {
        const opId = `${layer.id}:stack-opacity`;
        pictureNodes[opId] = {
          kind: "spatial",
          input: stackRoot,
          controlMappings: makeCompControl(`${opId}:comp`),
          spatial: {
            builtinEvaluator: "nle-opacity",
            animatedParams: {
              opacity: { ...compileNleAnimatedTrack(layer.animations!.opacity!, duration, 0, animContext), control: "comp" },
            },
            data: { opacity: staticOpacity },
          },
        };
        stackRoot = opId;
      } else if (staticOpacity < 1) {
        const opId = `${layer.id}:stack-opacity`;
        pictureNodes[opId] = { kind: "composite", input: stackRoot, opacity: staticOpacity };
        stackRoot = opId;
      }

      if (layer.mask !== undefined) {
        const bg = currentRoot ?? `${layer.id}:stack-mask-bg`;
        if (currentRoot === undefined) pictureNodes[bg] = { kind: "transparent", spatialDomain: pictureDomain };
        let layerForOver = stackRoot;
        if (layer.blendMode !== undefined && layer.blendMode !== "normal") {
          const blendId = `${layer.id}:stack-blend`;
          pictureNodes[blendId] = { kind: "composite", input: stackRoot, blendMode: layer.blendMode };
          layerForOver = blendId;
        }
        const combinedId = `${layer.id}:stack-mask-combined`;
        pictureNodes[combinedId] = { kind: "over", inputs: [bg, layerForOver] };
        currentRoot = applyEffectMask(
          pictureNodes,
          occurrences,
          bg,
          combinedId,
          `${layer.id}:stack-mask`,
          layer.mask,
          { scope: stackScope, parameters: {}, controlDuration: duration },
          compositionEnv,
          domain,
          pictureDomain,
          wholeRange,
          undefined,
          animContext,
        );
      } else {
        if (layer.blendMode !== undefined && layer.blendMode !== "normal") {
          const blendId = `${layer.id}:stack-blend`;
          pictureNodes[blendId] = { kind: "composite", input: stackRoot, blendMode: layer.blendMode };
          stackRoot = blendId;
        }
        if (currentRoot === undefined) {
          currentRoot = stackRoot;
        } else {
          const overId = `${layer.id}:stack-over`;
          pictureNodes[overId] = { kind: "over", inputs: [currentRoot, stackRoot] };
          currentRoot = overId;
        }
      }
    }
    return currentRoot;
  };

  let pictureRoot = lowerLayers(composition.picture.tracks, undefined, []);

  if (pictureRoot === undefined) {
    pictureRoot = `${composition.id}:transparent`;
    pictureNodes[pictureRoot] = { kind: "transparent", spatialDomain: pictureDomain };
  }

  return {
    pictureDomain,
    picture: {
      nodes: pictureNodes,
      root: pictureRoot,
      occurrences,
      placements: Object.fromEntries(placements),
      ...(composition.picture.colorSpace === undefined ? {} : { colorSpace: composition.picture.colorSpace }),
      ...(composition.picture.displayTransform === undefined ? {} : { displayTransform: composition.picture.displayTransform }),
    },
    transitionPictureRoom: Object.fromEntries(allActiveTransitions.flatMap(value => {
      const outgoing = movingRoom.get(value.outgoing)?.end;
      const incoming = movingRoom.get(value.incoming)?.start;
      if (outgoing === undefined && incoming === undefined) return [];
      return [[value.id, { ...(outgoing === undefined ? {} : { outgoing }), ...(incoming === undefined ? {} : { incoming }) }]];
    })),
  };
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
    ? lowerAudioComposition(project, composition, duration, domain, selected, host, children, lowerComposition)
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
  track: NlePictureTrack | undefined,
  item: NleComponentItem,
  host: NleRenderResolver,
): CompilationGraph {
  const zero = exactTemporalZero();
  const selected = selectNleCompositionOutputs(project, composition, { picture: true, audio: false });
  let compDuration = nleItemEnd(item);
  if (compareExactTemporalValues(selected.programmeEnd, compDuration) > 0) compDuration = selected.programmeEnd;
  if (compareExactTemporalValues(selected.sourceEnd, compDuration) > 0) compDuration = selected.sourceEnd;
  for (const signal of composition.picture.signals ?? []) {
    for (const sigItem of signal.items) {
      const end = nleItemEnd(sigItem);
      if (compareExactTemporalValues(end, compDuration) > 0) compDuration = end;
    }
  }
  const animContext = createCompositionAnimationContext(composition, compDuration);
  const compScope = { start: item.start, duration: compDuration };
  const colorSpaceField = composition.picture.colorSpace === undefined
    ? {}
    : { colorSpace: composition.picture.colorSpace };

  const { picture: compPicture, declaredPorts, duration: compDurationResolved } = resolveComponentPicture(
    project, item, host, composition.picture.canvas, animContext,
  );
  const domain = sealLocalTemporalDomain({ id: `${composition.id}:${item.id}:preview`, duration: item.duration });
  const localTime = sealLocalTemporalDomain({ id: `${item.id}:time`, duration: item.duration });
  const occurrences: Record<string, PictureOccurrence> = {};
  const pictureNodes: Record<string, PictureNode> = {};
  const children = new Map<string, CompilationGraph>();
  const progDomain = programmeSpace(composition);

  // If this component reads any offscreen `<signal>` tracks, lower the reachable signal subgraph on
  // composition time and mount each requested signal aligned to `[item.start, item.start + item.duration)`.
  const referencedSignals = new Set<string>();
  for (const picInput of Object.values(item.pictureInputs ?? {})) {
    if (picInput.source === "signal") referencedSignals.add(picInput.signal);
  }
  let signalRoots: Map<string, string> | undefined;
  const allSignals = composition.picture.signals ?? [];
  if (referencedSignals.size > 0 && allSignals.length > 0) {
    const signalById = new Map(allSignals.map(signal => [signal.id, signal] as const));
    const neededSignalIds = new Set<string>();
    const collectTransitiveSignals = (signalId: string): void => {
      if (neededSignalIds.has(signalId)) return;
      const sigTrack = signalById.get(signalId);
      if (sigTrack === undefined) return;
      neededSignalIds.add(signalId);
      for (const sigItem of sigTrack.items) {
        if (sigItem.source === "component") {
          for (const picInput of Object.values(sigItem.pictureInputs ?? {})) {
            if (picInput.source === "signal") collectTransitiveSignals(picInput.signal);
          }
        }
        for (const process of sigItem.picture.processes ?? []) {
          for (const picInput of Object.values(process.pictureInputs ?? {})) {
            if (picInput.source === "signal") collectTransitiveSignals(picInput.signal);
          }
          if (process.mask?.kind === "picture" && process.mask.input.source === "signal") {
            collectTransitiveSignals(process.mask.input.signal);
          }
        }
      }
      for (const tr of composition.picture.transitions) {
        if (sigTrack.items.some(sigItem => sigItem.id === tr.outgoing)) {
          for (const picInput of Object.values(tr.pictureInputs ?? {})) {
            if (picInput.source === "signal") collectTransitiveSignals(picInput.signal);
          }
        }
      }
    };
    for (const signalId of referencedSignals) collectTransitiveSignals(signalId);

    const neededSignalTracks = allSignals.filter(signal => neededSignalIds.has(signal.id));
    const sigItems = new Map<string, { readonly item: NlePicturePresentItem }>();
    const requiredSigItems = new Set<string>();
    for (const sigTrack of neededSignalTracks) {
      for (const sigItem of sigTrack.items) {
        sigItems.set(sigItem.id, { item: sigItem });
        if (sigTrack.enabled && sigItem.enabled) requiredSigItems.add(sigItem.id);
      }
    }
    const activeSigTransitions = composition.picture.transitions.filter(value => value.enabled !== false
      && requiredSigItems.has(value.outgoing) && requiredSigItems.has(value.incoming));
    const sigItemById = (id: string): NlePictureItem => sigItems.get(id)!.item;
    const sigTransitionWindows = new Map(activeSigTransitions.map(value => [
      value.id, nleTransitionWindow(sigItemById(value.incoming).start, value.duration),
    ]));
    for (const win of sigTransitionWindows.values()) {
      if (compareExactTemporalValues(win.end, compDuration) > 0) compDuration = win.end;
    }
    const sigPictureWindows = new Map<string, TemporalRange>();
    const extendSig = (id: string, requested: TemporalRange): void => {
      const sigItem = sigItemById(id);
      const current = sigPictureWindows.get(id) ?? { start: sigItem.start, end: nleItemEnd(sigItem) };
      const start = compareExactTemporalValues(requested.start, current.start) < 0 ? requested.start : current.start;
      const end = compareExactTemporalValues(requested.end, current.end) > 0 ? requested.end : current.end;
      if (start === current.start && end === current.end) return;
      sigPictureWindows.set(id, { start, end });
    };
    for (const value of activeSigTransitions) {
      const window = sigTransitionWindows.get(value.id)!;
      extendSig(value.outgoing, window);
      extendSig(value.incoming, window);
    }

    const sigDomain = sealLocalTemporalDomain({ id: `${composition.id}:${item.id}:signals`, duration: compDuration });
    const sigOccurrences: Record<string, PictureOccurrence> = {};
    const sigNodes: Record<string, PictureNode> = {};
    const sigItemRoots = new Map<string, string>();
    const sigPlacements = new Map<string, NlePicturePlacementPart>();
    const sigMovingRoom = new Map<string, Partial<Record<"start" | "end", NleTransitionPictureEdgeRoom>>>();
    const sigRoots = new Map<string, string>();
    const sigEnv: PictureInputLoweringEnv = {
      project,
      host,
      children,
      pictureDomain: progDomain,
      lowerChildComposition: lowerComposition,
      ...colorSpaceField,
      signalRoots: sigRoots,
    };
    const sigAnimContext = createCompositionAnimationContext(composition, compDuration);
    const { pictureRootOf: sigPictureRootOf, buildTransitionChains: sigBuildTransitionChains } = createTransitionChainBuilder({
      project,
      composition,
      host,
      domain: sigDomain,
      pictureDomain: progDomain,
      compositionEnv: sigEnv,
      animContext: sigAnimContext,
      itemById: sigItemById,
      transitionWindows: sigTransitionWindows,
      itemPictureRoots: sigItemRoots,
      occurrences: sigOccurrences,
      pictureNodes: sigNodes,
    });
    lowerCompositionSignals({
      project,
      composition,
      signalTracks: neededSignalTracks,
      duration: compDuration,
      domain: sigDomain,
      pictureDomain: progDomain,
      signalItems: sigItems,
      requiredSignals: requiredSigItems,
      activeSignalTransitions: activeSigTransitions,
      pictureWindows: sigPictureWindows,
      host,
      children,
      occurrences: sigOccurrences,
      pictureNodes: sigNodes,
      itemPictureRoots: sigItemRoots,
      placements: sigPlacements,
      movingRoom: sigMovingRoom,
      signalRoots: sigRoots,
      pictureRootOf: sigPictureRootOf,
      buildTransitionChains: sigBuildTransitionChains,
    });

    signalRoots = new Map<string, string>();
    const itemToCompMap = sealTemporalMap({
      stages: [{
        target: domain,
        source: sigDomain,
        pieces: [{
          target: { start: zero, end: item.duration },
          sourceAtStart: item.start,
          rate: { numerator: 1, denominator: 1 },
        }],
      }],
    });
    for (const signalId of referencedSignals) {
      const loweredRoot = sigRoots.get(signalId);
      const nodeId = `${item.id}:signal:${signalId}`;
      if (loweredRoot === undefined) {
        pictureNodes[nodeId] = { kind: "transparent", spatialDomain: progDomain };
      } else {
        const sigChild = sealCompilationGraph({
          id: `${project.id}:${composition.id}:${item.id}:signal:${signalId}`,
          domain: sigDomain,
          pictureDomain: progDomain,
          picture: {
            root: loweredRoot,
            nodes: sigNodes,
            occurrences: sigOccurrences,
            ...colorSpaceField,
          },
        }, false);
        pictureNodes[nodeId] = {
          kind: "composition",
          child: sigChild,
          start: zero,
          mapping: itemToCompMap,
        };
      }
      signalRoots.set(signalId, nodeId);
    }
  }

  const env: PictureInputLoweringEnv = {
    project,
    host,
    children,
    pictureDomain: progDomain,
    lowerChildComposition: lowerComposition,
    ...colorSpaceField,
    ...(signalRoots === undefined ? {} : { signalRoots }),
  };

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
      scope: { start: zero, duration: item.duration },
      item,
      localTime,
      sourceDuration: compDurationResolved,
      ...(declaredPorts === undefined ? {} : { declaredPorts }),
      env,
      ...(compPicture.animatedParams === undefined ? {} : { animatedParams: compPicture.animatedParams }),
      compScope,
    });
    let sceneRoot = scene.root;
    if (compPicture.motionBlur !== undefined) {
      pictureNodes["component-motion-blur"] = {
        kind: "temporal",
        input: sceneRoot,
        temporal: shutterTemporalProgram(compPicture.motionBlur),
      };
      sceneRoot = "component-motion-blur";
    }
    return sealCompilationGraph({
      id: `${project.id}:${composition.id}:${item.id}`,
      domain,
      pictureDomain: scene.space,
      picture: { root: sceneRoot, nodes: pictureNodes, occurrences, ...colorSpaceField },
    });
  }

  const source = resolvePictureItem(project, track, item, host, composition.picture.canvas, animContext);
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
  const hasMediaInputs = compPicture.mediaInputs !== undefined && Object.keys(compPicture.mediaInputs).length > 0;
  const hasPictureInputs = item.pictureInputs !== undefined && Object.keys(item.pictureInputs).length > 0;
  if ((hasMediaInputs || hasPictureInputs)
    && (isPictureCanvasVisual(compPicture.visual) || isPictureShaderVisual(compPicture.visual))) {
    const mediaExtraInputs = lowerNamedMediaInputs({
      prefix: item.id,
      mediaInputs: compPicture.mediaInputs,
      occurrences,
      nodes: pictureNodes,
      parent: domain,
      start: zero,
      duration: item.duration,
      targetDomain: source.picture.spatialDomain,
    });
    const picExtraInputs = lowerNamedPictureInputs({
      prefix: item.id,
      pictureInputs: item.pictureInputs,
      ...(declaredPorts === undefined ? {} : { declaredPorts }),
      env,
      occurrences,
      nodes: pictureNodes,
      parent: domain,
      start: zero,
      duration: item.duration,
      scope: { start: zero, duration: item.duration },
      targetDomain: source.picture.spatialDomain,
    });
    for (const name of Object.keys(picExtraInputs)) {
      assert(mediaExtraInputs[name] === undefined, `NLE Component ${item.id} input "${name}" collides between pictureInputs and mediaInputs.`);
    }
    const extraInputs = { ...mediaExtraInputs, ...picExtraInputs };
    if (isPictureCanvasVisual(compPicture.visual)) {
      const compControls = bindScopeAnimatedControls("component-picture", compAnim, zero, item.duration, domain, undefined, compScope);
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
      const compControls = bindScopeAnimatedControls("component-picture", mergedAnim, zero, item.duration, domain, undefined, compScope);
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
    const shaderAnim = isPictureShaderVisual(compPicture.visual) ? compPicture.visual.shader.animatedParams : undefined;
    const mergedAnim = compAnim === undefined && shaderAnim === undefined
      ? undefined
      : { ...(compAnim ?? {}), ...(shaderAnim ?? {}) };
    const compControls = bindScopeAnimatedControls("component-picture", mergedAnim, zero, item.duration, domain, undefined, compScope);
    pictureNodes["component-picture"] = {
      kind: "use",
      occurrence: item.id,
      ...(compControls === undefined ? {} : { controlMappings: compControls }),
      ...(compAnim === undefined ? {} : { animatedParams: compAnim }),
    };
  }
  let compRoot = "component-picture";
  if (compPicture.motionBlur !== undefined) {
    pictureNodes["component-motion-blur"] = {
      kind: "temporal",
      input: compRoot,
      temporal: shutterTemporalProgram(compPicture.motionBlur),
    };
    compRoot = "component-motion-blur";
  }
  return sealCompilationGraph({
    id: `${project.id}:${composition.id}:${item.id}`,
    domain,
    pictureDomain: source.picture.spatialDomain,
    picture: { root: compRoot, nodes: pictureNodes, occurrences, ...colorSpaceField },
  });
}

