import { randomUUID } from "node:crypto";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  exactTemporalRational,
  exactTemporalZero,
  scaleExactTemporalValue,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import {
  applyNleTransaction,
  assertNlePictureCrop,
  assertNlePictureLayout,
  indexNleComposition,
  nleItemEnd,
  nleLinearTimeMapping,
  type NleAssetReference,
  type NleCommand,
  type NleComposition,
  type NleItem,
  type NleMediaInterpretation,
  type NleMediaReference,
  type NlePictureBlendMode,
  type NlePictureCrop,
  type NlePictureLayout,
  type NleProcess,
  type NleProcessControlTime,
  type NleProject,
} from "../index.js";
import type { NleStudioAttributeField } from "./protocol.js";
import { nleRetimeWindow } from "./timeline-planning.js";
import { prepareOrdinaryTrims } from "./trim-planning.js";

type ActiveTimeline = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly lockedTracks: ReadonlySet<string>;
};

type TrimSourceLookup = Parameters<typeof prepareOrdinaryTrims>[3];

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

/** Exact reduced rational rate `sourceSpan / targetDuration`, preserving sign. */
export function computeExactRate(
  sourceSpan: ExactTemporalValue,
  targetDuration: ExactTemporalValue,
  sign: 1 | -1 = 1,
): TemporalRate {
  const s = exactTemporalRational(sourceSpan);
  const d = exactTemporalRational(targetDuration);
  if (d.numerator <= 0n) throw new Error("Rate stretch target duration must be positive.");
  if (s.numerator <= 0n) throw new Error("Rate stretch source span must be positive.");
  let num = s.numerator * d.denominator;
  let den = s.denominator * d.numerator;
  const g = gcdBigInt(num, den);
  num /= g;
  den /= g;
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  if (num > maxSafe || den > maxSafe) {
    // Bound to microsecond precision while remaining strictly exact rational.
    const ratio = Number(num) / Number(den);
    const scaled = Math.max(1, Math.round(ratio * 1_000_000));
    const g2 = gcdBigInt(BigInt(scaled), 1_000_000n);
    return {
      numerator: sign * Number(BigInt(scaled) / g2),
      denominator: Number(1_000_000n / g2),
    };
  }
  return { numerator: sign * Number(num), denominator: Number(den) };
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Deep-merge a JSON patch object onto existing component/operator parameters. */
export function mergeParameterPatch(
  base: Readonly<Record<string, unknown>> | undefined,
  patch: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const result: Record<string, unknown> = structuredClone(base ?? {});
  for (const [key, value] of Object.entries(patch)) {
    const existing = result[key];
    if (isPlainRecord(existing) && isPlainRecord(value)) {
      result[key] = mergeParameterPatch(existing, value);
    } else {
      result[key] = structuredClone(value);
    }
  }
  return result;
}

function groupMates(composition: NleComposition, itemId: string): readonly string[] {
  const result = new Set<string>([itemId]);
  let size = 0;
  while (result.size !== size) {
    size = result.size;
    for (const group of composition.groups) {
      if (group.items.some(id => result.has(id))) {
        for (const id of group.items) result.add(id);
      }
    }
  }
  return [...result];
}

export function planTimelineRateStretch(
  context: ActiveTimeline,
  input: {
    readonly item: string;
    readonly edge: "start" | "end";
    readonly at: ExactTemporalValue;
    readonly includeGroup?: boolean;
  },
): { readonly commands: readonly NleCommand[]; readonly count: number; readonly rate: TemporalRate } {
  const { composition, lockedTracks } = context;
  const index = indexNleComposition(composition);
  const located = index.item(input.item);
  if (located === undefined) {
    throw new Error(`NLE Item ${input.item} was not found in Composition ${composition.id}.`);
  }
  if (lockedTracks.has(located.track.id)) {
    throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
  }
  const anchorItem = located.item;
  const anchorPiece = nleRetimeWindow(anchorItem);
  if (anchorItem.kind !== "present" || anchorPiece === undefined) {
    throw new Error(`NLE Item ${anchorItem.id} rate-stretch requires one affine source window on a Media or Composition Present.`);
  }
  const newStart = input.edge === "start" ? input.at : anchorItem.start;
  const newEnd = input.edge === "end" ? input.at : nleItemEnd(anchorItem);
  if (compareExactTemporalValues(newStart, exactTemporalZero()) < 0) {
    throw new Error("Rate stretch start position cannot be negative.");
  }
  if (compareExactTemporalValues(newEnd, newStart) <= 0) {
    throw new Error("Rate stretch must preserve a positive Item duration.");
  }
  const newDuration = subtractExactTemporalValues(newEnd, newStart);
  const targets = [located];
  if (input.includeGroup !== false) {
    for (const mateId of groupMates(composition, anchorItem.id)) {
      if (mateId === anchorItem.id) continue;
      const mate = index.item(mateId);
      if (mate === undefined || lockedTracks.has(mate.track.id)) continue;
      if (compareExactTemporalValues(mate.item.start, anchorItem.start) !== 0
        || compareExactTemporalValues(mate.item.duration, anchorItem.duration) !== 0) continue;
      if (nleRetimeWindow(mate.item) === undefined) continue;
      targets.push(mate);
    }
  }
  const commands: NleCommand[] = [];
  let primaryRate: TemporalRate | undefined;
  for (const entry of targets) {
    const item = entry.item;
    const piece = nleRetimeWindow(item)!;
    const sign: 1 | -1 = piece.rate.numerator < 0 ? -1 : 1;
    if (entry.track.kind === "audio" && sign < 0) {
      throw new Error(`NLE Audio Item ${item.id} rate-stretch requires a positive speed rate.`);
    }
    const sourceSpan = scaleExactTemporalValue(item.duration, {
      numerator: Math.abs(piece.rate.numerator),
      denominator: piece.rate.denominator,
    });
    const rate = computeExactRate(sourceSpan, newDuration, sign);
    if (item.id === anchorItem.id) primaryRate = rate;
    const nextTime = nleLinearTimeMapping(newDuration, piece.sourceAtStart, rate);
    if (input.edge === "start" && compareExactTemporalValues(newStart, item.start) !== 0) {
      const updated = item.kind === "present" && (item.source === "media" || item.source === "composition")
        ? { ...structuredClone(item), start: structuredClone(newStart), duration: structuredClone(newDuration), sourceTime: nextTime }
        : { ...structuredClone(item), start: structuredClone(newStart), duration: structuredClone(newDuration) };
      commands.push({ kind: "item.replace", item: updated });
    } else {
      commands.push({ kind: "item.retime", id: item.id, duration: newDuration, time: nextTime });
    }
  }
  return { commands, count: targets.length, rate: primaryRate! };
}

export function planTimelineSlide(
  context: ActiveTimeline,
  input: { readonly item: string; readonly delta: ExactTemporalValue },
  trimSource: TrimSourceLookup,
): { readonly commands: readonly NleCommand[]; readonly count: number } {
  const { composition, lockedTracks } = context;
  const index = indexNleComposition(composition);
  const located = index.item(input.item);
  if (located === undefined) {
    throw new Error(`NLE Item ${input.item} was not found in Composition ${composition.id}.`);
  }
  if (compareExactTemporalValues(input.delta, exactTemporalZero()) === 0) {
    return { commands: [], count: 0 };
  }
  const movingIds = [...groupMates(composition, located.item.id)];
  const movingSet = new Set(movingIds);
  const trims: Extract<NleCommand, { kind: "item.trim" }>[] = [];
  for (const id of movingIds) {
    const entry = index.item(id);
    if (entry === undefined) throw new Error(`NLE Item ${id} was not found in Composition ${composition.id}.`);
    if (lockedTracks.has(entry.track.id)) {
      throw new Error(`NLE Track ${entry.track.name ?? entry.track.id} is locked.`);
    }
    const item = entry.item;
    const nextStart = addExactTemporalValues(item.start, input.delta);
    const nextEnd = addExactTemporalValues(nleItemEnd(item), input.delta);
    if (compareExactTemporalValues(nextStart, exactTemporalZero()) < 0) {
      throw new Error(`Sliding NLE Item ${item.id} would move its start before 0.`);
    }
    const left = entry.track.items.find(other =>
      !movingSet.has(other.id) && compareExactTemporalValues(nleItemEnd(other), item.start) === 0);
    const right = entry.track.items.find(other =>
      !movingSet.has(other.id) && compareExactTemporalValues(other.start, nleItemEnd(item)) === 0);
    if (left !== undefined) {
      if (compareExactTemporalValues(nextStart, left.start) <= 0) {
        throw new Error(`Sliding NLE Item ${item.id} collapses left neighbor ${left.id}.`);
      }
      trims.push({ kind: "item.trim", id: left.id, edge: "end", at: nextStart });
    }
    if (right !== undefined) {
      if (compareExactTemporalValues(nextEnd, nleItemEnd(right)) >= 0) {
        throw new Error(`Sliding NLE Item ${item.id} collapses right neighbor ${right.id}.`);
      }
      trims.push({ kind: "item.trim", id: right.id, edge: "start", at: nextEnd });
    }
  }
  if (trims.length === 0) {
    throw new Error(`NLE Item ${input.item} has no directly adjacent neighbor to slide against.`);
  }
  // Apply shrinking trims BEFORE moving, and prepare/apply expanding trims AFTER moving so freed space is visible.
  const shrinking: Extract<NleCommand, { kind: "item.trim" }>[] = [];
  const expanding: Extract<NleCommand, { kind: "item.trim" }>[] = [];
  for (const trim of trims) {
    const neighbor = index.item(trim.id)!.item;
    const currentEdge = trim.edge === "start" ? neighbor.start : nleItemEnd(neighbor);
    const shrinks = trim.edge === "end"
      ? compareExactTemporalValues(trim.at, currentEdge) < 0
      : compareExactTemporalValues(trim.at, currentEdge) > 0;
    if (shrinks) shrinking.push(trim);
    else expanding.push(trim);
  }
  const prepShrink = shrinking.length === 0 ? [] : prepareOrdinaryTrims(composition, lockedTracks, shrinking, trimSource);
  const moveStep: NleCommand[] = [
    ...prepShrink,
    ...shrinking,
    { kind: "item.move", ids: movingIds, delta: input.delta },
  ];
  let prepExpand: readonly NleCommand[] = [];
  if (expanding.length > 0) {
    const afterMove = applyNleTransaction(context.project, { commands: moveStep });
    const afterComp = afterMove.compositions.find(entry => entry.id === composition.id)!;
    prepExpand = prepareOrdinaryTrims(afterComp, lockedTracks, expanding, trimSource);
  }
  const commands: NleCommand[] = [
    ...moveStep,
    ...prepExpand,
    ...expanding,
  ];
  return { commands, count: movingIds.length + trims.length };
}

function buildReplacedMediaItem(
  item: NleItem,
  medium: "picture" | "audio",
  asset: NleMediaReference,
  interpretation: NleMediaInterpretation,
  fit: "trim" | "stretch" | "error",
  sourceStartMode: "zero" | "preserve",
): NleItem {
  if (item.kind !== "present" || (item.source !== "media" && item.source !== "media-frame")) {
    throw new Error(`NLE Item ${item.id} is not a Media Present and cannot replace media.`);
  }
  if (medium === "picture" && interpretation.picture === undefined) {
    throw new Error(`Replacement Media ${asset.path} has no Picture stream for Picture Item ${item.id}.`);
  }
  if (medium === "audio" && interpretation.audio === undefined) {
    throw new Error(`Replacement Media ${asset.path} has no Audio stream for Audio Item ${item.id}.`);
  }
  const existingPiece = item.source === "media" ? nleRetimeWindow(item) : undefined;
  let duration = structuredClone(item.duration);
  let sourceTime = nleLinearTimeMapping(duration, exactTemporalZero(), { numerator: 0, denominator: 1 });

  if (interpretation.domain !== undefined) {
    const mediaDuration = interpretation.domain.duration;
    let startOffset = exactTemporalZero();
    if (sourceStartMode === "preserve" && existingPiece !== undefined
      && compareExactTemporalValues(existingPiece.sourceAtStart, exactTemporalZero()) >= 0
      && compareExactTemporalValues(existingPiece.sourceAtStart, mediaDuration) < 0) {
      startOffset = structuredClone(existingPiece.sourceAtStart);
    }
    const available = subtractExactTemporalValues(mediaDuration, startOffset);
    if (compareExactTemporalValues(available, duration) >= 0) {
      sourceTime = nleLinearTimeMapping(duration, startOffset, { numerator: 1, denominator: 1 });
    } else if (fit === "error") {
      throw new Error(`Replacement Media ${asset.path} is shorter than NLE Item ${item.id}.`);
    } else if (fit === "trim") {
      duration = available;
      sourceTime = nleLinearTimeMapping(duration, startOffset, { numerator: 1, denominator: 1 });
    } else {
      const rate = computeExactRate(available, duration, 1);
      sourceTime = nleLinearTimeMapping(duration, startOffset, rate);
    }
  }

  const base = {
    id: item.id,
    kind: "present" as const,
    source: "media" as const,
    asset: structuredClone(asset),
    start: structuredClone(item.start),
    duration,
    sourceTime,
    enabled: item.enabled,
    ...(item.name === undefined ? {} : { name: item.name }),
  };
  if (medium === "picture") {
    return {
      ...base,
      picture: structuredClone(item.picture!),
    };
  }
  return {
    ...base,
    audio: structuredClone(item.audio!),
  };
}

export function planMediaReplace(
  context: ActiveTimeline,
  input: {
    readonly item: string;
    readonly asset: NleMediaReference;
    readonly interpretation: NleMediaInterpretation;
    readonly fit?: "trim" | "stretch" | "error";
    readonly sourceStart?: "zero" | "preserve";
    readonly includeGroup?: boolean;
  },
): { readonly commands: readonly NleCommand[]; readonly replaced: readonly string[] } {
  const { composition, lockedTracks } = context;
  const index = indexNleComposition(composition);
  const located = index.item(input.item);
  if (located === undefined) {
    throw new Error(`NLE Item ${input.item} was not found in Composition ${composition.id}.`);
  }
  if (lockedTracks.has(located.track.id)) {
    throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
  }
  const item = located.item;
  if (item.kind !== "present" || (item.source !== "media" && item.source !== "media-frame")) {
    throw new Error(`NLE Item ${item.id} must be a Media Present for media.replace.`);
  }
  const fit = input.fit ?? "trim";
  const sourceStart = input.sourceStart ?? "zero";
  const oldAssetPath = item.asset.path;
  const commands: NleCommand[] = [];
  const replaced: string[] = [];

  const primary = buildReplacedMediaItem(item, located.track.kind, input.asset, input.interpretation, fit, sourceStart);
  commands.push({ kind: "item.replace", item: primary });
  replaced.push(primary.id);

  if (input.includeGroup !== false) {
    for (const mateId of groupMates(composition, item.id)) {
      if (mateId === item.id) continue;
      const mate = index.item(mateId);
      if (mate === undefined || lockedTracks.has(mate.track.id)) continue;
      if (mate.item.kind !== "present" || (mate.item.source !== "media" && mate.item.source !== "media-frame")) continue;
      if (mate.item.asset.path !== oldAssetPath) continue;
      const mateHasStream = mate.track.kind === "picture"
        ? input.interpretation.picture !== undefined
        : input.interpretation.audio !== undefined;
      if (!mateHasStream) continue;
      const nextMate = buildReplacedMediaItem(mate.item, mate.track.kind, input.asset, input.interpretation, fit, sourceStart);
      commands.push({ kind: "item.replace", item: nextMate });
      replaced.push(nextMate.id);
    }
  }
  return { commands, replaced };
}

function adaptProcessControlTime(
  controlTime: NleProcessControlTime | undefined,
  targetDuration: ExactTemporalValue,
): NleProcessControlTime | undefined {
  if (controlTime === undefined) return undefined;
  if ("edge" in controlTime) return structuredClone(controlTime);
  return {
    ...nleLinearTimeMapping(targetDuration),
    ...(controlTime.controlDuration === undefined ? {} : { controlDuration: structuredClone(controlTime.controlDuration) }),
  };
}

function cloneProcessesForTarget(
  processes: readonly NleProcess[] | undefined,
  targetDuration: ExactTemporalValue,
): NleProcess[] {
  return (processes ?? []).map(process => {
    const adapted = adaptProcessControlTime(process.controlTime, targetDuration);
    const { activeRange: _dropRange, controlTime: _dropTime, ...rest } = structuredClone(process);
    return {
      ...rest,
      id: `process-${randomUUID()}`,
      ...(adapted === undefined ? {} : { controlTime: adapted }),
    };
  });
}

export function planAttributesPaste(
  context: ActiveTimeline,
  input: {
    readonly source: string;
    readonly targets: readonly string[];
    readonly fields: readonly NleStudioAttributeField[];
    readonly processMode?: "replace" | "append";
  },
): { readonly commands: readonly NleCommand[]; readonly count: number } {
  const { composition, lockedTracks } = context;
  const index = indexNleComposition(composition);
  const sourceLoc = index.item(input.source);
  if (sourceLoc === undefined) {
    throw new Error(`Source NLE Item ${input.source} was not found in Composition ${composition.id}.`);
  }
  if (input.fields.length === 0) throw new Error("attributes.paste requires at least one field.");
  const targetIds = [...new Set(input.targets)].filter(id => id !== input.source);
  if (targetIds.length === 0) throw new Error("attributes.paste requires at least one target Item distinct from source.");
  const fields = new Set<NleStudioAttributeField>(input.fields);
  const mode = input.processMode ?? "replace";
  const sourceItem = sourceLoc.item;
  const sourcePiece = fields.has("retime") ? nleRetimeWindow(sourceItem) : undefined;
  if (fields.has("retime") && sourcePiece === undefined) {
    throw new Error(`Source NLE Item ${input.source} has no uniform affine retime rate to paste.`);
  }
  const commands: NleCommand[] = [];
  for (const targetId of targetIds) {
    const targetLoc = index.item(targetId);
    if (targetLoc === undefined) {
      throw new Error(`Target NLE Item ${targetId} was not found in Composition ${composition.id}.`);
    }
    if (lockedTracks.has(targetLoc.track.id)) {
      throw new Error(`Target Track ${targetLoc.track.name ?? targetLoc.track.id} is locked.`);
    }
    const clone = structuredClone(targetLoc.item);
    const wantsPicture = fields.has("layout") || fields.has("crop") || fields.has("opacity")
      || fields.has("blendMode") || fields.has("pictureProcesses");
    if (wantsPicture) {
      if (sourceItem.kind !== "present" || sourceItem.picture === undefined) {
        throw new Error(`Source NLE Item ${input.source} has no Picture attributes to paste.`);
      }
      if (clone.kind !== "present" || clone.picture === undefined) {
        throw new Error(`Target NLE Item ${targetId} is not a Picture Present.`);
      }
      const nextPic = { ...clone.picture };
      if (fields.has("layout")) nextPic.layout = structuredClone(sourceItem.picture.layout);
      if (fields.has("crop")) {
        if ("crop" in sourceItem.picture && sourceItem.picture.crop !== undefined) {
          (nextPic as { crop?: NlePictureCrop }).crop = structuredClone(sourceItem.picture.crop);
        } else {
          delete (nextPic as { crop?: NlePictureCrop }).crop;
        }
      }
      if (fields.has("opacity")) {
        if (sourceItem.picture.opacity !== undefined) nextPic.opacity = sourceItem.picture.opacity;
        else delete (nextPic as { opacity?: number }).opacity;
      }
      if (fields.has("blendMode")) {
        if (sourceItem.picture.blendMode !== undefined) nextPic.blendMode = sourceItem.picture.blendMode;
        else delete (nextPic as { blendMode?: NlePictureBlendMode }).blendMode;
      }
      if (fields.has("pictureProcesses")) {
        const copied = cloneProcessesForTarget(sourceItem.picture.processes, clone.duration);
        const combined = mode === "append" ? [...(nextPic.processes ?? []), ...copied] : copied;
        if (combined.length > 0) nextPic.processes = combined;
        else delete (nextPic as { processes?: readonly NleProcess[] }).processes;
      }
      (clone as { picture: typeof nextPic }).picture = nextPic;
    }
    if (fields.has("audioProcesses")) {
      if (sourceItem.kind !== "present" || sourceItem.audio === undefined) {
        throw new Error(`Source NLE Item ${input.source} has no Audio processes to paste.`);
      }
      if (clone.kind !== "present" || clone.audio === undefined) {
        throw new Error(`Target NLE Item ${targetId} is not an Audio Present.`);
      }
      const copied = cloneProcessesForTarget(sourceItem.audio.processes, clone.duration);
      const combined = mode === "append" ? [...(clone.audio.processes ?? []), ...copied] : copied;
      const nextAudio = { ...clone.audio };
      if (combined.length > 0) (nextAudio as { processes?: readonly NleProcess[] }).processes = combined;
      else delete (nextAudio as { processes?: readonly NleProcess[] }).processes;
      (clone as { audio: typeof nextAudio }).audio = nextAudio;
    }
    let finalItem: NleItem = clone;
    if (fields.has("retime") && sourcePiece !== undefined) {
      const targetPiece = nleRetimeWindow(clone);
      if (clone.kind !== "present" || targetPiece === undefined) {
        throw new Error(`Target NLE Item ${targetId} requires an affine source window to paste retime.`);
      }
      if (targetLoc.track.kind === "audio" && sourcePiece.rate.numerator <= 0) {
        throw new Error(`Cannot paste negative retime rate onto Audio Item ${targetId}.`);
      }
      const sourceSpan = scaleExactTemporalValue(clone.duration, {
        numerator: Math.abs(targetPiece.rate.numerator),
        denominator: targetPiece.rate.denominator,
      });
      const newDuration = scaleExactTemporalValue(sourceSpan, {
        numerator: sourcePiece.rate.denominator,
        denominator: Math.abs(sourcePiece.rate.numerator),
      });
      finalItem = clone.source === "media" || clone.source === "composition"
        ? { ...clone, duration: newDuration, sourceTime: nleLinearTimeMapping(newDuration, targetPiece.sourceAtStart, sourcePiece.rate) }
        : { ...clone, duration: newDuration };
    }
    commands.push({ kind: "item.replace", item: finalItem });
  }
  return { commands, count: commands.length };
}

export function planItemPatch(
  context: ActiveTimeline,
  input: {
    readonly item: string;
    readonly name?: string | null;
    readonly enabled?: boolean;
    readonly layout?: NlePictureLayout;
    readonly crop?: NlePictureCrop | null;
    readonly opacity?: number | null;
    readonly blendMode?: NlePictureBlendMode | null;
    readonly parameters?: Readonly<Record<string, unknown>>;
    readonly resolvedAssets?: Readonly<Record<string, NleAssetReference | null>>;
  },
): { readonly commands: readonly NleCommand[] } {
  const { composition, lockedTracks } = context;
  const located = indexNleComposition(composition).item(input.item);
  if (located === undefined) {
    throw new Error(`NLE Item ${input.item} was not found in Composition ${composition.id}.`);
  }
  if (lockedTracks.has(located.track.id)) {
    throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
  }
  const clone = structuredClone(located.item);
  if (input.name !== undefined) {
    if (input.name === null || input.name.trim().length === 0) delete (clone as { name?: string }).name;
    else (clone as { name?: string }).name = input.name.trim();
  }
  if (input.enabled !== undefined) (clone as { enabled: boolean }).enabled = input.enabled;

  const hasPictureEdit = input.layout !== undefined || input.crop !== undefined
    || input.opacity !== undefined || input.blendMode !== undefined;
  if (hasPictureEdit) {
    if (clone.kind !== "present" || clone.picture === undefined) {
      throw new Error(`NLE Item ${input.item} has no Picture appearance to patch.`);
    }
    const nextPic = { ...clone.picture };
    if (input.layout !== undefined) {
      assertNlePictureLayout(input.layout, `NLE Item ${input.item} layout`);
      nextPic.layout = structuredClone(input.layout);
    }
    if (input.crop !== undefined) {
      if (input.crop === null) {
        delete (nextPic as { crop?: NlePictureCrop }).crop;
      } else {
        assertNlePictureCrop(input.crop, `NLE Item ${input.item} crop`);
        (nextPic as { crop?: NlePictureCrop }).crop = structuredClone(input.crop);
      }
    }
    if (input.opacity !== undefined) {
      if (input.opacity === null || input.opacity === 1) delete (nextPic as { opacity?: number }).opacity;
      else nextPic.opacity = input.opacity;
    }
    if (input.blendMode !== undefined) {
      if (input.blendMode === null || input.blendMode === "normal") delete (nextPic as { blendMode?: NlePictureBlendMode }).blendMode;
      else nextPic.blendMode = input.blendMode;
    }
    (clone as { picture: typeof nextPic }).picture = nextPic;
  }

  if (input.parameters !== undefined) {
    if (clone.kind === "adjust" || (clone.kind === "present" && clone.source === "component")) {
      (clone as { parameters: Readonly<Record<string, unknown>> }).parameters = mergeParameterPatch(clone.parameters, input.parameters);
    } else {
      throw new Error(`NLE Item ${input.item} does not support parameters.`);
    }
  }

  if (input.resolvedAssets !== undefined) {
    if (clone.kind === "adjust" || (clone.kind === "present" && clone.source === "component")) {
      const nextAssets: Record<string, NleAssetReference> = { ...(clone.assets ?? {}) };
      for (const [slot, ref] of Object.entries(input.resolvedAssets)) {
        if (ref === null) delete nextAssets[slot];
        else nextAssets[slot] = ref;
      }
      if (Object.keys(nextAssets).length > 0) (clone as { assets?: Readonly<Record<string, NleAssetReference>> }).assets = nextAssets;
      else delete (clone as { assets?: Readonly<Record<string, NleAssetReference>> }).assets;
    } else {
      throw new Error(`NLE Item ${input.item} does not support asset inputs.`);
    }
  }

  return { commands: [{ kind: "item.replace", item: clone }] };
}
