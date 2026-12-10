import { nleCompositionSourceMap, nleItemEnd, nleTransitionWindow, selectNleCompositionOutputs, type NleComposition, type NleProject } from "../../index.js";
import { compareRational, createRationalTemporalMapEvaluator, exactTemporalRational, sealLocalTemporalDomain, subtractRational, type RationalTemporalMapEvaluation } from '@hypit/temporal/algebra';
import type { HtmlFrameRate } from '@hypit/picture-program';
export type NlePictureDemand = {
  readonly frameRate: HtmlFrameRate;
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
/** Close a finite request over transitions, matte inputs and nested source clocks before preparing components. */
export type NlePictureDemandIndex = Map<string, {
  full: ReturnType<NlePictureSelection>;
  lookup: ReturnType<typeof intervalLookup>;
  links: Map<string, Set<string>>;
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
  const index = (composition: NleComposition) => {
    let value = indices.get(composition.id);
    if (value !== undefined)
      return value;
    const full = selectNleCompositionOutputs(project, composition, { picture: true, audio: false });
    const links = new Map<string, Set<string>>();
    const intervals: Interval[] = full.pictureOrder.map(id => {
      const item = full.located.get(id)!.item;
      return { id, start: exactTemporalRational(item.start), end: exactTemporalRational(nleItemEnd(item)) };
    });
    const available = new Set(full.pictureOrder);
    for (const transition of composition.transitions) {
      if (transition.enabled === false)
        continue;
      if (!available.has(transition.incoming) || !available.has(transition.outgoing))
        continue;
      for (const [a, b] of [[transition.incoming, transition.outgoing], [transition.outgoing, transition.incoming]] as const) {
        const members = links.get(a) ?? new Set();
        members.add(b);
        links.set(a, members);
      }
      const range = nleTransitionWindow(full.located.get(transition.incoming)!.item.start, transition.duration);
      for (const id of [transition.incoming, transition.outgoing])
        intervals.push({ id, start: exactTemporalRational(range.start), end: exactTemporalRational(range.end) });
    }
    value = { full, links, lookup: intervalLookup(intervals) };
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
      const { full, lookup, links } = index(composition);
      const found = new Set<string>();
      if (samples === undefined)
        for (const id of full.pictureOrder)
          found.add(id);
      else
        for (const sample of samples)
          lookup(sample, found);
      // Keep a selected transition chain connected; each member retains its original visibility windows.
      for (const id of found)
        for (const member of links.get(id) ?? [])
          found.add(member);
      for (const id of found) {
        const matte = full.matteByContent.get(id);
        if (matte !== undefined)
          found.add(matte.matte);
      }
      const handles = new Set([...found].filter(id => links.has(id)));
      for (const id of handles) {
        const matte = full.matteByContent.get(id);
        if (matte !== undefined)
          handles.add(matte.matte);
      }
      const accumulated = selected.get(composition.id) ?? new Set<string>();
      for (const id of found)
        accumulated.add(id);
      selected.set(composition.id, accumulated);
      for (const id of found) {
        const item = full.located.get(id)!.item;
        if (item.kind !== 'present' || item.source !== 'composition')
          continue;
        const child = compositions.get(item.composition)!;
        // Transition handles can read outside the authored placement. Preserve their full child dependency closure.
        if (samples === undefined || handles.has(id)) {
          visit(child, undefined);
          continue;
        }
        const duration = index(child).full.programmeEnd;
        const evaluate = createRationalTemporalMapEvaluator(nleCompositionSourceMap(item, sealLocalTemporalDomain({ id: `${child.id}:time`, duration })));
        const start = exactTemporalRational(item.start), end = exactTemporalRational(nleItemEnd(item));
        const mapped = samples.flatMap(sample => {
          const a = compareRational(sample.position, start), b = compareRational(sample.position, end);
          if (sample.sourceSide === 'before' ? a <= 0 || b > 0 : a < 0 || b >= 0)
            return [];
          const value = evaluate(subtractRational(sample.position, start), sample.sourceSide);
          return value === undefined ? [] : [value];
        });
        visit(child, mapped);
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
    const { full } = index(composition), wanted = selected.get(composition.id) ?? new Set<string>();
    return { ...full, pictureOrder: full.pictureOrder.filter(id => wanted.has(id)),
      requiredPicture: new Set([...full.requiredPicture].filter(id => wanted.has(id))) };
  };
}
