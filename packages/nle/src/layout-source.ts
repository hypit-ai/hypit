import type { ProjectFiles } from "@hypit/project";
import {
  compareExactTemporalValues, compareRational, createRationalTemporalMapEvaluator, exactTemporalRational, rational,
  sealLocalTemporalDomain, sealTemporalMap, subtractRational,
  type ExactTemporalValue, type Rational, type TemporalRate,
} from "@hypit/temporal/algebra";
import { normalizeNlePictureLayout } from "./picture.js";
import { assertNlePictureLayout, nleItemEnd, resolveNlePictureLayout } from "./project.js";
import type { NleComposition, NleLayoutItem, NlePictureLayout, NlePictureLayoutBinding } from "./types.js";

export type NleLayoutSource = {
  readonly format: "hypit.layout-source";
  readonly sampleRate: TemporalRate;
  readonly samples: readonly NlePictureLayout[];
};

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readNleLayoutSource(value: unknown): NleLayoutSource {
  if (!object(value) || value.format !== "hypit.layout-source"
    || Object.keys(value).some(key => !["format", "sampleRate", "samples"].includes(key))) {
    throw new Error("Expected a hypit.layout-source object.");
  }
  const rate = value.sampleRate;
  if (!object(rate) || Object.keys(rate).length !== 2
    || typeof rate.numerator !== "number" || !Number.isSafeInteger(rate.numerator) || rate.numerator <= 0
    || typeof rate.denominator !== "number" || !Number.isSafeInteger(rate.denominator) || rate.denominator <= 0) {
    throw new Error("Layout source requires a positive rational sampleRate.");
  }
  if (!Array.isArray(value.samples) || value.samples.length === 0) {
    throw new Error("Layout source requires at least one complete sample.");
  }
  return {
    format: value.format,
    sampleRate: { numerator: rate.numerator, denominator: rate.denominator },
    samples: value.samples.map((sample: unknown, index) => {
      assertNlePictureLayout(sample, `Layout source samples[${index}]`);
      return normalizeNlePictureLayout(sample);
    }),
  };
}

export function nleLayoutSourceDuration(source: NleLayoutSource): ExactTemporalValue {
  return { ticks: String(source.samples.length), timeBase: {
    numerator: source.sampleRate.denominator, denominator: source.sampleRate.numerator,
  } };
}

/** Hold each sample until the next. At a cut, the evaluation side selects the adjacent sample. */
export function sampleNleLayoutSource(source: NleLayoutSource, at: Rational, side: "before" | "after"): NlePictureLayout {
  const { numerator, denominator } = at;
  const ticks = numerator * BigInt(source.sampleRate.numerator);
  const units = denominator * BigInt(source.sampleRate.denominator);
  const count = BigInt(source.samples.length);
  if (ticks < 0n || ticks > count * units) throw new Error("Layout source time lies outside its samples.");
  const index = ticks / units;
  const selected = index === count || (side === "before" && index > 0n && ticks % units === 0n) ? index - 1n : index;
  return source.samples[Number(selected)]!;
}

export function findNleLayoutItem(composition: NleComposition, id: string): NleLayoutItem {
  for (const track of composition.tracks) {
    if (track.kind !== "layout") continue;
    const item = track.items.find(item => item.id === id);
    if (item?.kind === "layout" && item.enabled) return item;
  }
  throw new Error(`NLE Composition ${composition.id} requires an enabled Layout Item ${id}.`);
}

export function nleLayoutItemSourceMap(item: NleLayoutItem, source: NleLayoutSource) {
  try {
    return sealTemporalMap({ stages: [{
      target: sealLocalTemporalDomain({ id: `${item.id}:time`, duration: item.duration }),
      source: sealLocalTemporalDomain({ id: `${item.id}:source`, duration: nleLayoutSourceDuration(source) }),
      pieces: item.sourceTime.pieces,
    }] });
  } catch (cause) {
    throw new Error(`NLE Layout Item ${item.id} (${item.path}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

export function resolveNlePictureLayoutAt(composition: NleComposition,
  binding: NlePictureLayoutBinding, at: ExactTemporalValue, read: (path: string) => NleLayoutSource,
  side: "before" | "after" = "after"): NlePictureLayout {
  if (!("item" in binding)) return resolveNlePictureLayout(binding);
  const item = findNleLayoutItem(composition, binding.item);
  const source = read(item.path);
  const local = subtractRational(exactTemporalRational(at), exactTemporalRational(item.start));
  if (compareRational(local, rational(0n, 1n)) < 0 || compareRational(local, exactTemporalRational(item.duration)) > 0) {
    throw new Error(`Composition time lies outside NLE Layout Item ${item.id}.`);
  }
  const evaluate = createRationalTemporalMapEvaluator(nleLayoutItemSourceMap(item, source));
  const sample = evaluate(local, side);
  if (sample === undefined) throw new Error(`NLE Layout Item ${item.id} has no sample at the requested time.`);
  return sampleNleLayoutSource(source, sample.position, sample.sourceSide);
}


export function createNleLayoutSourceReader(files: ProjectFiles) {
  const sources = new Map<string, NleLayoutSource>();
  return (path: string): NleLayoutSource => {
    const cached = sources.get(path);
    if (cached !== undefined) return cached;
    try {
      if (!path.endsWith(".layout.json")) throw new Error("Expected a .layout.json file.");
      const source = readNleLayoutSource(JSON.parse(new TextDecoder().decode(files.read(path).bytes)));
      sources.set(path, source);
      return source;
    } catch (cause) {
      throw new Error(`NLE Layout source "${path}": ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  };
}

export function observeNleItemLayoutAt(composition: NleComposition,
  id: string, at: ExactTemporalValue, read: (path: string) => NleLayoutSource) {
  const item = composition.tracks.flatMap(track => track.items).find(candidate => candidate.id === id);
  const binding = item?.kind === "present" ? item.picture?.layout : item?.kind === "layout" ? { item: id } : undefined;
  if (item === undefined || binding === undefined || compareExactTemporalValues(at, item.start) < 0
    || compareExactTemporalValues(at, nleItemEnd(item)) >= 0) {
    throw new Error(`NLE Item ${id} has no layout at the requested Composition time.`);
  }
  return { layout: resolveNlePictureLayoutAt(composition, binding, at, read),
    ...("item" in binding ? { layoutItem: binding.item } : {}) };
}
