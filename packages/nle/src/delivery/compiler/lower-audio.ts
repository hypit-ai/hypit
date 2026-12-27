import { resolveMediaAudioStream } from "@hypit/media";
import { resolvedMediaSource } from "./media.js";
import { sealCompilationGraph } from "./program.js";
import type {
  AudioGraph,
  AudioNode,
  AudioOccurrence,
  CompilationGraph,
} from "./types.js";
import type { AudioAutomationTrack } from "@hypit/picture-program/audio";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  exactTemporalRational,
  exactTemporalZero,
  formatExactRationalWire,
  isAffineTemporalMapPiece,
  scaleExactTemporalValue,
  sealLocalTemporalDomain,
  sealTemporalMap,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type LocalTemporalDomain,
  type TemporalMapPiece,
  type TemporalRange,
} from "@hypit/temporal/algebra";
import {
  assertIdentity,
  bakeCompiledNleNumberTrack,
  compileNleAnimatedTrack,
  defaultNleAudioBusId,
  findNleComposition,
  isNleValueChannelRefTrack,
  nleCompositionSourceMap,
  nleItemEnd,
  nleTransitionWindow,
  resolveNleProcessTime,
  selectNleCompositionOutputs,
} from "../../index.js";
import type {
  NleAnimationCompileContext,
  NleAudioCrossfade,
  NleAudioItem,
  NleAudioProcess,
  NleComposition,
  NleNumberAnimatedTrack,
  NleProject,
  NleTimeMapping,
} from "../../index.js";
import type { NleRenderResolver } from "./resolve.js";
import {
  assert,
  createCompositionAnimationContext,
  limitProgrammeRange,
  operatorControlMapping,
  processContext,
  sourceMap,
  type LowerCompositionFn,
  type ProcessContext,
} from "./lower-animations.js";

function compileNleAudioAutomationTrack(
  track: NleNumberAnimatedTrack,
  scopeDuration: ExactTemporalValue,
  timeOffset: number | ExactTemporalValue = 0,
  animContext?: NleAnimationCompileContext,
): AudioAutomationTrack {
  const rawCompiled = isNleValueChannelRefTrack(track)
    ? compileNleAnimatedTrack<number>(track, scopeDuration, 0, animContext)
    : compileNleAnimatedTrack<number>(track, scopeDuration, timeOffset, animContext);
  if (rawCompiled.project3d !== undefined) {
    throw new Error("3D point projection tracks cannot drive Audio parameters.");
  }
  const compiled = isNleValueChannelRefTrack(track)
    ? bakeCompiledNleNumberTrack(rawCompiled, 0)
    : rawCompiled;
  return {
    ...(compiled.loop === undefined ? {} : { loop: compiled.loop }),
    ...(compiled.min === undefined ? {} : { min: compiled.min }),
    ...(compiled.max === undefined ? {} : { max: compiled.max }),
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
  timeOffset: number | ExactTemporalValue = 0,
  animContext?: NleAnimationCompileContext,
): string {
  const resolvedGain: number | AudioAutomationTrack | undefined = animations?.gain !== undefined
    ? compileNleAudioAutomationTrack(animations.gain, scopeDuration, timeOffset, animContext)
    : (gain !== undefined && gain !== 1 ? gain : undefined);
  const resolvedPan: number | AudioAutomationTrack | undefined = animations?.pan !== undefined
    ? compileNleAudioAutomationTrack(animations.pan, scopeDuration, timeOffset, animContext)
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
  const baseScopeMapping = resolveNleProcessTime(undefined, context.scope.duration);
  const scopeMapping = process.controlTime?.posterize === undefined
    ? baseScopeMapping
    : { ...baseScopeMapping, posterize: process.controlTime.posterize };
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
  if (effect.staticGain !== undefined) {
    assert(typeof effect.staticGain === "number" && Number.isFinite(effect.staticGain) && effect.staticGain >= 0,
      `NLE ${id} staticGain must be a finite number >= 0.`);
  }
  nodes[id] = {
    kind: "apply",
    filter: effect.filter,
    inputs,
    controlMappings,
    ...(effect.staticGain === undefined ? {} : { staticGain: effect.staticGain }),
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
  animContext?: NleAnimationCompileContext,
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
          nodes, signal, `${composition.id}:audio-bus:${from}:send:${id}`, gain, undefined, animations, duration, 0, animContext,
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
          const { resolved, context } = processContext(project, process, scope, host, animContext, true);
          root = audioProcessNode(nodes, root, resolved, context, host, domain, whole, { auxiliary, fallbackSilentInputs: true });
        }
        root = applyAudioAutomation(nodes, root, `${prefix}:automation`, bus?.gain, bus?.pan, bus?.animations, duration, 0, animContext);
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
  if (
    compareExactTemporalValues(lead, zero) > 0
    && first !== undefined
    && compareExactTemporalValues(first.target.start, zero) === 0
    && isAffineTemporalMapPiece(first)
    && first.rate.numerator > 0
    && first.wrap === undefined
  ) {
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
  if (
    compareExactTemporalValues(tail, zero) > 0
    && last !== undefined
    && compareExactTemporalValues(last.target.end, itemDuration) === 0
    && isAffineTemporalMapPiece(last)
    && last.rate.numerator > 0
    && last.wrap === undefined
  ) {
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
    const extendedLead = isFirst && compareExactTemporalValues(actualLead, zero) > 0;
    const startTarget = extendedLead ? zero : addExactTemporalValues(piece.target.start, actualLead);
    const endTarget = addExactTemporalValues(addExactTemporalValues(piece.target.end, actualLead), isLast ? actualTail : zero);
    if (isAffineTemporalMapPiece(piece) && extendedLead) {
      const newSourceStart = subtractExactTemporalValues(piece.sourceAtStart, scaleExactTemporalValue(actualLead, piece.rate));
      return { ...structuredClone(piece), target: { start: startTarget, end: endTarget }, sourceAtStart: newSourceStart };
    }
    return { ...structuredClone(piece), target: { start: startTarget, end: endTarget } };
  });
  const start = subtractExactTemporalValues(itemStart, actualLead);
  const totalDuration = addExactTemporalValues(addExactTemporalValues(actualLead, itemDuration), actualTail);
  return { start, duration: totalDuration, pieces: shiftedPieces };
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
    readonly animContext?: NleAnimationCompileContext;
  },
  audioNodes: Record<string, AudioNode>,
  occurrences: Record<string, AudioOccurrence>,
  lowerChildComposition: LowerCompositionFn,
): { readonly root: string; readonly coverage: TemporalRange } {
  const { duration, domain, audioWindow, animContext } = context;
  const id = item.id;
  const range = { start: item.start, end: nleItemEnd(item) };
  const audioRange = limitProgrammeRange(audioWindow ?? range, duration);

  const finalizeAudio = (rawInput: string, coverage: TemporalRange): { readonly root: string; readonly coverage: TemporalRange } => {
    let root = rawInput;
    for (const process of item.processes ?? []) {
      if (!process.enabled) continue;
      const { resolved, context: procCtx } = processContext(project, process, item, host, animContext, true);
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
      item.start,
      animContext,
    );
    const restricted = `${id}:audio-range`;
    audioNodes[restricted] = { kind: "restrict", input: root, range: audioRange };
    return { root: restricted, coverage: limitProgrammeRange(coverage, duration) };
  };

  if (item.source === "composition") {
    const source = findNleComposition(project, item.composition);
    const key = `${source.id}:audio`;
    let child = children.get(key);
    if (child === undefined) {
      const lowered = lowerChildComposition(project, source, host, { picture: false, audio: true }, children, undefined, undefined, true);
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
    return finalizeAudio(input, range);
  }

  const rawMedia = host.resolveMedia(item.asset);
  let media = rawMedia;
  if (item.audioStream !== undefined) {
    const selectedStream = resolveMediaAudioStream(rawMedia.interpretation, item.audioStream);
    assert(selectedStream !== undefined,
      `NLE Audio Item ${id} references absent audio stream ${item.audioStream} in Media Asset ${item.asset.path}.`);
    media = {
      resource: rawMedia.resource,
      interpretation: { ...rawMedia.interpretation, audio: selectedStream },
    };
  }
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
    : sealTemporalMap({
        stages: [{
          target: occDomain,
          source: audio,
          pieces: audioExtended.pieces,
          ...(item.sourceTime.posterize === undefined ? {} : { posterize: item.sourceTime.posterize }),
        }],
      });
  const occStart = audioExtended === undefined ? item.start : audioExtended.start;
  occurrences[audioId] = {
    id: audioId,
    content: resolved.content,
    domain: occDomain,
    placement: {
      parent: domain,
      start: occStart,
      active: { start: exactTemporalZero(), end: occDomain.duration },
    },
    audio: audioRead,
  };
  const input = `${id}:audio`;
  audioNodes[input] = { kind: "use", occurrence: audioId };
  const coverage = audioExtended === undefined
    ? range
    : { start: occStart, end: addExactTemporalValues(occStart, occDomain.duration) };
  return finalizeAudio(input, coverage);
}


export function lowerAudioComposition(
  project: NleProject,
  composition: NleComposition,
  duration: ExactTemporalValue,
  domain: LocalTemporalDomain,
  selected: ReturnType<typeof selectNleCompositionOutputs>,
  host: NleRenderResolver,
  children: Map<string, CompilationGraph>,
  lowerChildComposition: LowerCompositionFn,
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

  const animContext = createCompositionAnimationContext(composition, duration);
  const itemAudioRoots = new Map<string, { readonly root: string; readonly coverage: TemporalRange }>();
  for (const id of requiredAudio) {
    const { item } = audioItems.get(id)!;
    const audioWindow = audioWindows.get(id);
    const lowered = lowerAudioPresent(project, item, host, children, {
      duration,
      domain,
      animContext,
      ...(audioWindow === undefined ? {} : { audioWindow }),
    }, audioNodes, occurrences, lowerChildComposition);
    itemAudioRoots.set(id, lowered);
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
    const linear = value.curve === "linear";
    // Clamp each side's fade endpoint to its actual available audio coverage so zero/partial handles
    // fade smoothly to/from 0.0 at the true media boundary instead of clicking at the cut.
    const outEnd = compareExactTemporalValues(outgoing.coverage.end, clamped.end) < 0
      ? outgoing.coverage.end : clamped.end;
    const inStart = compareExactTemporalValues(incoming.coverage.start, clamped.start) > 0
      ? incoming.coverage.start : clamped.start;
    const exactTimeWire = (t: ExactTemporalValue) => formatExactRationalWire(exactTemporalRational(t));
    const inputs: string[] = [];
    if (compareExactTemporalValues(clamped.start, outEnd) < 0 && compareExactTemporalValues(window.start, outEnd) < 0) {
      const outGain: AudioAutomationTrack = {
        keyframes: [
          { time: exactTimeWire(window.start), value: 1, easing: linear ? "linear" : "equal-power-out" },
          { time: exactTimeWire(outEnd), value: 0 },
        ],
      };
      const outFaded = `${value.id}:out-fade`;
      const outRestricted = `${value.id}:out-range`;
      audioNodes[outFaded] = { kind: "automation", input: outgoing.root, gain: outGain };
      audioNodes[outRestricted] = { kind: "restrict", input: outFaded, range: { start: structuredClone(clamped.start), end: structuredClone(outEnd) } };
      inputs.push(outRestricted);
    }
    if (compareExactTemporalValues(inStart, clamped.end) < 0 && compareExactTemporalValues(inStart, window.end) < 0) {
      const inGain: AudioAutomationTrack = {
        keyframes: [
          { time: exactTimeWire(inStart), value: 0, easing: linear ? "linear" : "equal-power-in" },
          { time: exactTimeWire(window.end), value: 1 },
        ],
      };
      const inFaded = `${value.id}:in-fade`;
      const inRestricted = `${value.id}:in-range`;
      audioNodes[inFaded] = { kind: "automation", input: incoming.root, gain: inGain };
      audioNodes[inRestricted] = { kind: "restrict", input: inFaded, range: { start: structuredClone(inStart), end: structuredClone(clamped.end) } };
      inputs.push(inRestricted);
    }
    if (inputs.length === 0) {
      const silent = `${value.id}:silence`;
      audioNodes[silent] = { kind: "silence" };
      return silent;
    }
    if (inputs.length === 1) return inputs[0]!;
    const mixed = `${value.id}:mix`;
    audioNodes[mixed] = { kind: "mix", inputs };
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
        const sourceRoot = itemAudioRoots.get(current)?.root;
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
    const contribution = chain?.root ?? itemAudioRoots.get(id)?.root;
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
      const { resolved, context } = processContext(project, process, trackScope, host, animContext, true);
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
      animContext,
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
        animContext,
      );
      busSends.set(send.to, [...(busSends.get(send.to) ?? []), signal]);
    }
  }
  if (busSends.size === 0) return undefined;
  const buses = lowerAudioBuses(project, composition, busSends, audioNodes, host, domain, duration, animContext);
  return { nodes: audioNodes, occurrences, ...buses };
}

