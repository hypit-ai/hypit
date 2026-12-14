import {
  isNlePictureSpace,
  isNlePictureStack,
  nleCompositionSourceMap,
  nleItemEnd,
  nlePictureInputSourceMap,
  nleTransitionWindow,
  selectNleCompositionOutputs,
  type NleComposition,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureLayer,
  type NlePictureTransition,
  type NleProject,
} from "../../index.js";
import {
  addExactTemporalValues,
  compareRational,
  createRationalTemporalMapEvaluator,
  exactTemporalRational,
  exactTemporalZero,
  sealLocalTemporalDomain,
  subtractExactTemporalValues,
  subtractRational,
  type ExactTemporalValue,
  type RationalTemporalMapEvaluation,
} from '@hypit/temporal/algebra';
import type { PictureFrameRate } from '@hypit/picture-program';
export type NlePictureDemand = {
  readonly frameRate: PictureFrameRate;
  readonly frames: readonly number[];
  /** Optional multi-frame neighborhood required by temporal operators (e.g. motion blur, echo). */
  readonly window?: { readonly beforeFrames: number; readonly afterFrames: number };
};
export type NlePictureSelection = (composition: NleComposition) => ReturnType<typeof selectNleCompositionOutputs>;
type Sample = Pick<RationalTemporalMapEvaluation, 'position' | 'sourceSide'>;
type Interval = {
  id: string;
  start: Sample['position'];
  end: Sample['position'];
};
/** Exact interval lookup. The index belongs to this preparation, never to an author document. */
function intervalLookup(intervals: readonly Interval[]) {
  type Node = {
    center: Sample['position'];
    starts: Interval[];
    ends: Interval[];
    left: Node | undefined;
    right: Node | undefined;
  };
  const build = (values: readonly Interval[]): Node | undefined => {
    if (!values.length)
      return undefined;
    const starts = [...values].sort((a, b) => compareRational(a.start, b.start));
    const center = starts[Math.floor(starts.length / 2)]!.start;
    const left: Interval[] = [], right: Interval[] = [], overlap: Interval[] = [];
    for (const value of values) {
      if (compareRational(value.end, center) < 0)
        left.push(value);
      else if (compareRational(value.start, center) > 0)
        right.push(value);
      else
        overlap.push(value);
    }
    return { center, starts: overlap.sort((a, b) => compareRational(a.start, b.start)),
      ends: [...overlap].sort((a, b) => compareRational(b.end, a.end)), left: build(left), right: build(right) };
  };
  const root = build(intervals);
  return (sample: Sample, found: Set<string>) => {
    const visit = (node: Node | undefined): void => {
      if (node === undefined)
        return;
      const side = compareRational(sample.position, node.center);
      const candidates = side < 0 ? node.starts : node.ends;
      for (const value of candidates) {
        const start = compareRational(sample.position, value.start), end = compareRational(sample.position, value.end);
        if (side < 0 ? start < 0 : end > 0)
          break;
        if (sample.sourceSide === 'before' ? start > 0 && end <= 0 : start >= 0 && end < 0)
          found.add(value.id);
      }
      if (side <= 0)
        visit(node.left);
      if (side >= 0)
        visit(node.right);
    };
    visit(root);
  };
}
/** Close a finite request over transitions, offscreen signals, and nested source clocks before preparing components. */
export type NlePictureDemandIndex = Map<string, {
  full: ReturnType<NlePictureSelection>;
  lookup: ReturnType<typeof intervalLookup>;
  links: Map<string, Set<string>>;
  signalLookups: Map<string, ReturnType<typeof intervalLookup>>;
  signalLinks: Map<string, Set<string>>;
  activeTransitions: readonly NlePictureTransition[];
}>;
export function pictureDemandSelection(project: NleProject, entry: NleComposition, demand: NlePictureDemand, indices: NlePictureDemandIndex = new Map()): NlePictureSelection {
  const { frameRate: rate, frames, window: demandWindow } = demand;
  if (!Number.isSafeInteger(rate.numerator) || rate.numerator <= 0 || !Number.isSafeInteger(rate.denominator) || rate.denominator <= 0
    || !frames.length || !frames.every((frame, i) => Number.isSafeInteger(frame) && frame >= 0 && (i === 0 || frame > frames[i - 1]!))) {
    throw new Error('NLE Picture demand requires a positive frame rate and increasing nonnegative frames.');
  }
  const beforeFrames = demandWindow?.beforeFrames ?? 0;
  const afterFrames = demandWindow?.afterFrames ?? 0;
  if (!Number.isSafeInteger(beforeFrames) || beforeFrames < 0 || beforeFrames > 120
    || !Number.isSafeInteger(afterFrames) || afterFrames < 0 || afterFrames > 120) {
    throw new Error('NLE Picture demand window requires nonnegative integer frame radii up to 120.');
  }
  const compositions = new Map(project.compositions.map(c => [c.id, c]));
  const selected = new Map<string, Set<string>>();
  const selectedSignals = new Map<string, Set<string>>();
  const index = (composition: NleComposition) => {
    let value = indices.get(composition.id);
    if (value !== undefined)
      return value;
    const full = selectNleCompositionOutputs(project, composition, { picture: true, audio: false });
    const links = new Map<string, Set<string>>();
    const signalLinks = new Map<string, Set<string>>();
    const intervals: Interval[] = full.pictureOrder.map(id => {
      const item = full.pictureItems.get(id)!.item;
      return { id, start: exactTemporalRational(item.start), end: exactTemporalRational(nleItemEnd(item)) };
    });
    const signalIntervals = new Map<string, Interval[]>();
    for (const signal of composition.picture.signals ?? []) {
      if (!signal.enabled) continue;
      signalIntervals.set(signal.id, signal.items
        .filter(item => full.signalItems.has(item.id))
        .map(item => ({ id: item.id, start: exactTemporalRational(item.start), end: exactTemporalRational(nleItemEnd(item)) })));
    }
    const available = new Set(full.pictureOrder);
    const availableSignals = new Set(full.signalOrder);
    const activeTransitions: NlePictureTransition[] = [];
    for (const transition of composition.picture.transitions) {
      if (transition.enabled === false)
        continue;
      if (available.has(transition.incoming) && available.has(transition.outgoing)) {
        activeTransitions.push(transition);
        for (const [a, b] of [[transition.incoming, transition.outgoing], [transition.outgoing, transition.incoming]] as const) {
          const members = links.get(a) ?? new Set();
          members.add(b);
          links.set(a, members);
        }
        const range = nleTransitionWindow(full.pictureItems.get(transition.incoming)!.item.start, transition.duration);
        for (const id of [transition.incoming, transition.outgoing])
          intervals.push({ id, start: exactTemporalRational(range.start), end: exactTemporalRational(range.end) });
      } else if (availableSignals.has(transition.incoming) && availableSignals.has(transition.outgoing)) {
        activeTransitions.push(transition);
        for (const [a, b] of [[transition.incoming, transition.outgoing], [transition.outgoing, transition.incoming]] as const) {
          const members = signalLinks.get(a) ?? new Set();
          members.add(b);
          signalLinks.set(a, members);
        }
        const incomingEntry = full.signalItems.get(transition.incoming)!;
        const range = nleTransitionWindow(incomingEntry.item.start, transition.duration);
        const bucket = signalIntervals.get(incomingEntry.track.id);
        if (bucket !== undefined) {
          for (const id of [transition.incoming, transition.outgoing])
            bucket.push({ id, start: exactTemporalRational(range.start), end: exactTemporalRational(range.end) });
        }
      }
    }
    const signalLookups = new Map<string, ReturnType<typeof intervalLookup>>();
    for (const [signalId, entries] of signalIntervals) {
      signalLookups.set(signalId, intervalLookup(entries));
    }
    value = { full, links, lookup: intervalLookup(intervals), signalLookups, signalLinks, activeTransitions };
    indices.set(composition.id, value);
    return value;
  };
  const fullVisited = new Set<string>();
  const visiting: string[] = [];
  const visit = (composition: NleComposition, samples: readonly Sample[] | undefined): void => {
    const cycleAt = visiting.indexOf(composition.id);
    if (cycleAt >= 0) throw new Error(`NLE Composition reference cycle: ${[...visiting.slice(cycleAt), composition.id].join(" -> ")}.`);
    if (samples === undefined && fullVisited.has(composition.id)) return;
    visiting.push(composition.id);
    try {
      if (samples === undefined) fullVisited.add(composition.id);
      const { full, lookup, links, signalLookups, signalLinks, activeTransitions } = index(composition);
      const foundMain = new Set<string>();
      if (samples === undefined)
        for (const id of full.pictureOrder)
          foundMain.add(id);
      else
        for (const sample of samples)
          lookup(sample, foundMain);
      // Keep a selected transition chain connected; each member retains its original visibility windows.
      for (const id of foundMain)
        for (const member of links.get(id) ?? [])
          foundMain.add(member);
      const mainHandles = new Set([...foundMain].filter(id => links.has(id)));
      const accumulatedMain = selected.get(composition.id) ?? new Set<string>();
      for (const id of foundMain)
        accumulatedMain.add(id);
      selected.set(composition.id, accumulatedMain);

      const accumulatedSignal = selectedSignals.get(composition.id) ?? new Set<string>();
      selectedSignals.set(composition.id, accumulatedSignal);
      const signalById = new Map((composition.picture.signals ?? []).map(signal => [signal.id, signal] as const));
      const fullSignalsSelected = new Set<string>();
      const signalQueue: { readonly id: string; readonly full: boolean; readonly samples: readonly Sample[] | undefined }[] = [];
      const visitedTransitions = new Set<string>();

      const filterSamplesInRange = (
        inputSamples: readonly Sample[],
        start: ExactTemporalValue,
        end: ExactTemporalValue,
      ): Sample[] => {
        const startRat = exactTemporalRational(start);
        const endRat = exactTemporalRational(end);
        return inputSamples.filter(sample => {
          const a = compareRational(sample.position, startRat);
          const b = compareRational(sample.position, endRat);
          return sample.sourceSide === 'before' ? a > 0 && b <= 0 : a >= 0 && b < 0;
        });
      };

      const demandPictureInput = (
        input: NlePictureInput,
        hostStart: ExactTemporalValue,
        hostDuration: ExactTemporalValue,
        inHandle: boolean,
        hostSamples: readonly Sample[] | undefined,
      ): void => {
        if (input.source === 'media') return;
        const hostEnd = addExactTemporalValues(hostStart, hostDuration);
        if (input.source === 'signal') {
          const signal = signalById.get(input.signal);
          if (signal === undefined || !signal.enabled) return;
          if (hostSamples === undefined || inHandle) {
            if (fullSignalsSelected.has(signal.id)) return;
            fullSignalsSelected.add(signal.id);
            for (const item of signal.items) {
              if (!full.signalItems.has(item.id)) continue;
              accumulatedSignal.add(item.id);
              signalQueue.push({ id: item.id, full: true, samples: undefined });
            }
            return;
          }
          const clipped = filterSamplesInRange(hostSamples, hostStart, hostEnd);
          if (clipped.length === 0) return;
          const sigLookup = signalLookups.get(signal.id);
          if (sigLookup === undefined) return;
          const hit = new Set<string>();
          for (const sample of clipped) sigLookup(sample, hit);
          for (const id of hit) {
            for (const member of signalLinks.get(id) ?? []) hit.add(member);
          }
          for (const id of hit) {
            accumulatedSignal.add(id);
            signalQueue.push({ id, full: signalLinks.has(id), samples: signalLinks.has(id) ? undefined : clipped });
          }
          return;
        }
        const child = compositions.get(input.composition)!;
        if (hostSamples === undefined || inHandle) {
          visit(child, undefined);
          return;
        }
        const childDuration = index(child).full.sourceEnd;
        const evaluate = createRationalTemporalMapEvaluator(
          nlePictureInputSourceMap(input, hostDuration, sealLocalTemporalDomain({ id: `${child.id}:time`, duration: childDuration }), `${composition.id}:demand`),
        );
        const startRat = exactTemporalRational(hostStart);
        const mapped = filterSamplesInRange(hostSamples, hostStart, hostEnd).flatMap(sample => {
          const value = evaluate(subtractRational(sample.position, startRat), sample.sourceSide);
          return value === undefined ? [] : [value];
        });
        if (mapped.length > 0) visit(child, mapped);
      };

      const demandPictureInputs = (
        inputs: NlePictureInputs | undefined,
        hostStart: ExactTemporalValue,
        hostDuration: ExactTemporalValue,
        inHandle: boolean,
        hostSamples: readonly Sample[] | undefined,
      ): void => {
        if (inputs === undefined) return;
        for (const input of Object.values(inputs)) {
          demandPictureInput(input, hostStart, hostDuration, inHandle, hostSamples);
        }
      };

      const demandPresentItem = (
        item: Extract<ReturnType<typeof full.pictureItems.get>, object>['item'] & { readonly kind: 'present' },
        inHandle: boolean,
        hostSamples: readonly Sample[] | undefined,
      ): void => {
        if (item.source === 'composition') {
          const child = compositions.get(item.composition)!;
          if (hostSamples === undefined || inHandle) {
            visit(child, undefined);
          } else {
            const duration = index(child).full.sourceEnd;
            const evaluate = createRationalTemporalMapEvaluator(
              nleCompositionSourceMap(item, sealLocalTemporalDomain({ id: `${child.id}:time`, duration })),
            );
            const start = exactTemporalRational(item.start);
            const mapped = filterSamplesInRange(hostSamples, item.start, nleItemEnd(item)).flatMap(sample => {
              const value = evaluate(subtractRational(sample.position, start), sample.sourceSide);
              return value === undefined ? [] : [value];
            });
            visit(child, mapped);
          }
        } else if (item.source === 'component') {
          demandPictureInputs(item.pictureInputs, item.start, item.duration, inHandle, hostSamples);
        }
        for (const process of item.picture.processes ?? []) {
          if (!process.enabled) continue;
          const scopeStart = process.activeRange === undefined
            ? item.start
            : addExactTemporalValues(item.start, process.activeRange.start);
          const scopeDuration = process.activeRange === undefined
            ? item.duration
            : subtractExactTemporalValues(process.activeRange.end, process.activeRange.start);
          demandPictureInputs(process.pictureInputs, scopeStart, scopeDuration, inHandle, hostSamples);
          if (process.mask?.kind === 'picture') {
            demandPictureInput(process.mask.input, scopeStart, scopeDuration, inHandle, hostSamples);
          }
        }
      };

      for (const id of foundMain) {
        const item = full.pictureItems.get(id)!.item;
        if (item.kind === 'adjust') {
          for (const process of item.processes) {
            if (!process.enabled) continue;
            const scopeStart = process.activeRange === undefined
              ? item.start
              : addExactTemporalValues(item.start, process.activeRange.start);
            const scopeDuration = process.activeRange === undefined
              ? item.duration
              : subtractExactTemporalValues(process.activeRange.end, process.activeRange.start);
            demandPictureInputs(process.pictureInputs, scopeStart, scopeDuration, false, samples);
            if (process.mask?.kind === 'picture') {
              demandPictureInput(process.mask.input, scopeStart, scopeDuration, false, samples);
            }
          }
          if (item.mask?.kind === 'picture') {
            demandPictureInput(item.mask.input, item.start, item.duration, false, samples);
          }
          continue;
        }
        demandPresentItem(item, mainHandles.has(id), samples);
      }

      const demandStackLayers = (layers: readonly NlePictureLayer[]): void => {
        for (const layer of layers) {
          if (!layer.enabled) continue;
          if (isNlePictureSpace(layer)) {
            if (layer.mask?.kind === "picture") demandPictureInput(layer.mask.input, exactTemporalZero(), full.programmeEnd, false, samples);
            continue;
          }
          if (!isNlePictureStack(layer)) continue;
          if (layer.isolate) {
            for (const process of layer.processes ?? []) {
              if (!process.enabled) continue;
              const scopeStart = process.activeRange?.start ?? exactTemporalZero();
              const scopeDuration = process.activeRange === undefined
                ? full.programmeEnd
                : subtractExactTemporalValues(process.activeRange.end, process.activeRange.start);
              demandPictureInputs(process.pictureInputs, scopeStart, scopeDuration, false, samples);
              if (process.mask?.kind === 'picture') {
                demandPictureInput(process.mask.input, scopeStart, scopeDuration, false, samples);
              }
            }
            if (layer.mask?.kind === 'picture') {
              demandPictureInput(layer.mask.input, exactTemporalZero(), full.programmeEnd, false, samples);
            }
          }
          demandStackLayers(layer.tracks);
        }
      };
      demandStackLayers(composition.picture.tracks);

      const checkActiveTransitions = () => {
        for (const transition of activeTransitions) {
          if (visitedTransitions.has(transition.id)) continue;
          const mainSelected = foundMain.has(transition.outgoing) && foundMain.has(transition.incoming);
          const signalSelected = accumulatedSignal.has(transition.outgoing) && accumulatedSignal.has(transition.incoming);
          if (!mainSelected && !signalSelected) continue;
          visitedTransitions.add(transition.id);
          if (transition.pictureInputs === undefined) continue;
          const incomingItem = (full.pictureItems.get(transition.incoming) ?? full.signalItems.get(transition.incoming))!.item;
          const window = nleTransitionWindow(incomingItem.start, transition.duration);
          demandPictureInputs(transition.pictureInputs, window.start, transition.duration, true, undefined);
        }
      };

      checkActiveTransitions();
      const processedSignalFull = new Set<string>();
      for (let cursor = 0; cursor < signalQueue.length; cursor += 1) {
        const entry = signalQueue[cursor]!;
        if (entry.full && processedSignalFull.has(entry.id)) continue;
        if (entry.full) processedSignalFull.add(entry.id);
        const sigEntry = full.signalItems.get(entry.id);
        if (sigEntry === undefined) continue;
        demandPresentItem(sigEntry.item, entry.full, entry.samples);
        checkActiveTransitions();
      }
    } finally {
      visiting.pop();
    }
  };
  const expandedFrames = beforeFrames === 0 && afterFrames === 0
    ? frames
    : [...new Set(frames.flatMap(frame => {
      const start = Math.max(0, frame - beforeFrames);
      const end = frame + afterFrames;
      return Array.from({ length: end - start + 1 }, (_, i) => start + i);
    }))].sort((a, b) => a - b);
  visit(entry, expandedFrames.map(frame => ({ position: exactTemporalRational({ ticks: String(BigInt(frame) * BigInt(rate.denominator)), timeBase: { numerator: 1, denominator: rate.numerator } }), sourceSide: 'after' })));
  return composition => {
    const { full } = index(composition);
    const wanted = selected.get(composition.id) ?? new Set<string>();
    const wantedSignals = selectedSignals.get(composition.id) ?? new Set<string>();
    return {
      ...full,
      pictureOrder: full.pictureOrder.filter(id => wanted.has(id)),
      requiredPicture: new Set([...full.requiredPicture].filter(id => wanted.has(id))),
      signalOrder: full.signalOrder.filter(id => wantedSignals.has(id)),
      requiredSignals: new Set([...full.requiredSignals].filter(id => wantedSignals.has(id))),
    };
  };
}
