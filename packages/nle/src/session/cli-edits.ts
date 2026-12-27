import { isSubtreePath, sharedParameterSource } from "../managed-parameters.js";
import type { NleAuthoringHost } from "../surface/authoring.js";
import { inputField, NleOperationError } from "./input-error.js";
import type { DefinedOperation, DefinedResult } from "./operations.js";
import { randomUUID } from "node:crypto";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  exactTemporalRational,
  exactTemporalZero,
  rational,
  rationalToNumber,
  scaleExactTemporalValue,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import {
  applyNleTransaction,
  assertNlePictureFrame,
  assertNlePictureMotionBlur,
  assertNlePictureTransform,
  defaultNleAudioBusId,
  DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE,
  findNlePictureSpace,
  findNlePictureStack,
  indexNleComposition,
  nleAnimatedTrackType,
  nleItemEnd,
  nleLinearTimeMapping,
  normalizeNlePictureFrame,
  normalizeNlePictureTransform,
  sliceNleItemDependencies,
  type NleAdjustItem,
  type NleComponentItem,
  type NlePictureTransition,
  type NleProcess,
  type NleAnimatedTrack,
  type NleAnimationMap,
  type NleAssetReference,
  type NleAudioBus,
  type NleAudioItem,
  type NleAudioItemProcess,
  type NleAudioSend,
  type NleCanvas,
  type NleMediaAudioItem,
  type NleCommand,
  type NleComposition,
  type NleEffectMask,
  type NleMediaPictureItem,
  type NleMediaInterpretation,
  type NleMediaReference,
  type NlePictureBlendMode,
  type NlePictureFrame,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureItem,
  type NlePictureMotionBlur,
  type NlePictureProcess,
  type NlePictureReconstruction,
  type NlePictureTransform,
  type NleProcessControlTime,
  type NleProject,
  type NleTimeMapping,
  type PackageSymbol,
} from "../index.js";
import type { NlePictureFramePatch, NlePictureTransformPatch, NleStudioAnimateTarget, NleStudioAttributeField } from "./protocol.js";
import { nleRetimeWindow } from "./timeline-planning.js";
import { prepareOrdinaryTrims } from "./trim-planning.js";

type ActiveTimeline = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly lockedTracks: ReadonlySet<string>;
};

type TrimSourceLookup = Parameters<typeof prepareOrdinaryTrims>[3];

/** Reject static edits to fields currently driven by an animation track (including compound vec2/vec3 tracks). */
export function assertNleFieldNotDriven(
  animations: Readonly<Record<string, NleAnimatedTrack | undefined>> | undefined,
  field: string,
  label: string,
): void {
  if (animations === undefined) return;
  if (animations[field] !== undefined) {
    throw new Error(`${label}.${field} is driven by animation; remove its animation before editing.`);
  }
  const compoundMap: Readonly<Record<string, { readonly track: string; readonly needsVec3?: boolean }>> = {
    x: { track: "position" },
    y: { track: "position" },
    z: { track: "position", needsVec3: true },
    width: { track: "size" },
    height: { track: "size" },
    contentX: { track: "content" },
    contentY: { track: "content" },
    anchorX: { track: "anchor" },
    anchorY: { track: "anchor" },
    scaleX: { track: "scale" },
    scaleY: { track: "scale" },
    scaleZ: { track: "scale", needsVec3: true },
    targetX: { track: "target" },
    targetY: { track: "target" },
    targetZ: { track: "target", needsVec3: true },
  };
  const compound = compoundMap[field];
  if (compound !== undefined) {
    const track = animations[compound.track];
    if (track !== undefined && (!compound.needsVec3 || nleAnimatedTrackType(track) === "vec3")) {
      throw new Error(`${label}.${field} is driven by "${compound.track}" animation; remove its animation before editing.`);
    }
  }
}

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
    const ratio = rationalToNumber(rational(num, den));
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
  input: DefinedOperation<"timeline.rate-stretch">,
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
    if (entry.medium === "audio" && sign < 0) {
      throw new Error(`NLE Audio Item ${item.id} rate-stretch requires a positive speed rate.`);
    }
    const sourceSpan = scaleExactTemporalValue(item.duration, {
      numerator: Math.abs(piece.rate.numerator),
      denominator: piece.rate.denominator,
    });
    const rate = computeExactRate(sourceSpan, newDuration, sign);
    if (item.id === anchorItem.id) primaryRate = rate;
    const rawNextTime = nleLinearTimeMapping(newDuration, piece.sourceAtStart, rate);
    const nextTime: NleTimeMapping = item.kind === "present" && item.sourceTime.posterize !== undefined
      ? { ...rawNextTime, posterize: structuredClone(item.sourceTime.posterize) }
      : rawNextTime;
    if (input.edge === "start" && compareExactTemporalValues(newStart, item.start) !== 0) {
      const durationChanged = compareExactTemporalValues(newDuration, item.duration) !== 0;
      if (entry.medium !== "audio") {
        let updated: NlePictureItem = entry.item.kind === "present" && (entry.item.source === "media" || entry.item.source === "composition")
          ? { ...structuredClone(entry.item), start: structuredClone(newStart), duration: structuredClone(newDuration), sourceTime: nextTime }
          : { ...structuredClone(entry.item), start: structuredClone(newStart), duration: structuredClone(newDuration) };
        if (updated.kind === "present" && updated.source === "composition") {
          delete (updated as { sourceWindow?: unknown }).sourceWindow;
        }
        if (durationChanged) {
          updated = sliceNleItemDependencies(updated, item.duration, { start: exactTemporalZero(), end: newDuration });
        }
        commands.push({ kind: "picture-item.replace", item: updated });
      } else {
        let updated: NleAudioItem = { ...structuredClone(entry.item), start: structuredClone(newStart), duration: structuredClone(newDuration), sourceTime: nextTime };
        if (updated.source === "composition") {
          delete (updated as { sourceWindow?: unknown }).sourceWindow;
        }
        if (durationChanged) {
          updated = sliceNleItemDependencies(updated, item.duration, { start: exactTemporalZero(), end: newDuration });
        }
        commands.push({ kind: "audio-item.replace", item: updated });
      }
    } else {
      commands.push({ kind: "item.retime", id: item.id, duration: newDuration, time: nextTime });
    }
  }
  return { commands, count: targets.length, rate: primaryRate! };
}

export function planTimelineSlide(
  context: ActiveTimeline,
  input: DefinedOperation<"timeline.slide">,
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

function buildReplacedMediaTiming(
  item: NlePictureItem | NleAudioItem,
  asset: NleMediaReference,
  interpretation: NleMediaInterpretation,
  fit: "trim" | "stretch" | "error",
  sourceStartMode: "zero" | "preserve",
) {
  const existingPiece = item.kind === "present" && item.source === "media" ? nleRetimeWindow(item) : undefined;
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
  const posterize = item.kind === "present" ? item.sourceTime.posterize : undefined;
  return {
    duration,
    sourceTime: posterize === undefined ? sourceTime : { ...sourceTime, posterize: structuredClone(posterize) },
  };
}

function buildReplacedPictureMedia(
  item: NlePictureItem,
  asset: NleMediaReference,
  interpretation: NleMediaInterpretation,
  fit: "trim" | "stretch" | "error",
  sourceStartMode: "zero" | "preserve",
): NleMediaPictureItem {
  if (item.kind !== "present" || item.source !== "media") {
    throw new Error(`NLE Item ${item.id} is not a Media Present and cannot replace media.`);
  }
  if (interpretation.picture === undefined) {
    throw new Error(`Replacement Media ${asset.path} has no Picture stream for Picture Item ${item.id}.`);
  }
  const { duration, sourceTime } = buildReplacedMediaTiming(item, asset, interpretation, fit, sourceStartMode);
  const replaced: NleMediaPictureItem = {
    id: item.id,
    kind: "present",
    source: "media",
    asset: structuredClone(asset),
    start: structuredClone(item.start),
    duration,
    sourceTime,
    enabled: item.enabled,
    ...(item.name === undefined ? {} : { name: item.name }),
    ...(interpretation.domain !== undefined && item.reconstruction !== undefined ? { reconstruction: structuredClone(item.reconstruction) } : {}),
    picture: structuredClone(item.picture),
  };
  return compareExactTemporalValues(duration, item.duration) === 0
    ? replaced
    : sliceNleItemDependencies(replaced, item.duration, { start: exactTemporalZero(), end: duration });
}

function buildReplacedAudioMedia(
  item: NleAudioItem,
  asset: NleMediaReference,
  interpretation: NleMediaInterpretation,
  fit: "trim" | "stretch" | "error",
  sourceStartMode: "zero" | "preserve",
): NleMediaAudioItem {
  if (item.source !== "media") {
    throw new Error(`NLE Item ${item.id} is not a Media Present and cannot replace media.`);
  }
  if (interpretation.audio === undefined) {
    throw new Error(`Replacement Media ${asset.path} has no Audio stream for Audio Item ${item.id}.`);
  }
  const { duration, sourceTime } = buildReplacedMediaTiming(item, asset, interpretation, fit, sourceStartMode);
  const replaced: NleMediaAudioItem = {
    id: item.id,
    kind: "present",
    source: "media",
    asset: structuredClone(asset),
    start: structuredClone(item.start),
    duration,
    sourceTime,
    enabled: item.enabled,
    ...(item.name === undefined ? {} : { name: item.name }),
    ...(item.gain === undefined ? {} : { gain: item.gain }),
    ...(item.pan === undefined ? {} : { pan: item.pan }),
    ...(item.animations === undefined ? {} : { animations: structuredClone(item.animations) }),
    ...(item.processes === undefined ? {} : { processes: structuredClone(item.processes) }),
  };
  return compareExactTemporalValues(duration, item.duration) === 0
    ? replaced
    : sliceNleItemDependencies(replaced, item.duration, { start: exactTemporalZero(), end: duration });
}

export function planMediaReplace(
  context: ActiveTimeline,
  input: Omit<DefinedOperation<"media.replace">, "media"> & {
    readonly asset: NleMediaReference;
    readonly interpretation: NleMediaInterpretation;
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
  if (located.item.kind !== "present" || located.item.source !== "media") {
    throw new Error(`NLE Item ${located.item.id} must be a Media Present for media.replace.`);
  }
  const fit = input.fit ?? "trim";
  const sourceStart = input.sourceStart ?? "zero";
  const oldAssetPath = located.item.asset.path;
  const commands: NleCommand[] = [];
  const replaced: string[] = [];

  if (located.medium !== "audio") {
    const primary = buildReplacedPictureMedia(located.item, input.asset, input.interpretation, fit, sourceStart);
    commands.push({ kind: "picture-item.replace", item: primary });
    replaced.push(primary.id);
  } else {
    const primary = buildReplacedAudioMedia(located.item, input.asset, input.interpretation, fit, sourceStart);
    commands.push({ kind: "audio-item.replace", item: primary });
    replaced.push(primary.id);
  }

  if (input.includeGroup !== false) {
    for (const mateId of groupMates(composition, located.item.id)) {
      if (mateId === located.item.id) continue;
      const mate = index.item(mateId);
      if (mate === undefined || lockedTracks.has(mate.track.id)) continue;
      if (mate.item.kind !== "present" || mate.item.source !== "media") continue;
      if (mate.item.asset.path !== oldAssetPath) continue;
      if (mate.medium !== "audio") {
        if (input.interpretation.picture === undefined) continue;
        const nextMate = buildReplacedPictureMedia(mate.item, input.asset, input.interpretation, fit, sourceStart);
        commands.push({ kind: "picture-item.replace", item: nextMate });
        replaced.push(nextMate.id);
      } else {
        if (input.interpretation.audio === undefined) continue;
        const nextMate = buildReplacedAudioMedia(mate.item, input.asset, input.interpretation, fit, sourceStart);
        commands.push({ kind: "audio-item.replace", item: nextMate });
        replaced.push(nextMate.id);
      }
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

function cloneProcessesForTarget<P extends NlePictureProcess | NleAudioItemProcess>(
  processes: readonly P[] | undefined,
  targetDuration: ExactTemporalValue,
): P[] {
  return (processes ?? []).map(process => {
    const adapted = adaptProcessControlTime(process.controlTime, targetDuration);
    const { activeRange: _dropRange, controlTime: _dropTime, ...rest } = structuredClone(process);
    return {
      ...rest,
      id: `process-${randomUUID()}`,
      ...(adapted === undefined ? {} : { controlTime: adapted }),
    } as P;
  });
}

export function planAttributesPaste(
  context: ActiveTimeline,
  input: DefinedOperation<"attributes.paste">,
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
  const sourcePiece = fields.has("retime") ? nleRetimeWindow(sourceLoc.item) : undefined;
  if (fields.has("retime") && sourcePiece === undefined) {
    throw new Error(`Source NLE Item ${input.source} has no uniform affine retime rate to paste.`);
  }
  const commands: NleCommand[] = [];
  const wantsPicture = fields.has("frame") || fields.has("transform") || fields.has("motionBlur")
    || fields.has("opacity") || fields.has("blendMode") || fields.has("pictureProcesses");
  for (const targetId of targetIds) {
    const targetLoc = index.item(targetId);
    if (targetLoc === undefined) {
      throw new Error(`Target NLE Item ${targetId} was not found in Composition ${composition.id}.`);
    }
    if (lockedTracks.has(targetLoc.track.id)) {
      throw new Error(`Target Track ${targetLoc.track.name ?? targetLoc.track.id} is locked.`);
    }
    if (targetLoc.medium !== "audio") {
      if (fields.has("audioProcesses")) {
        throw new Error(`Target NLE Item ${targetId} is not an Audio Present.`);
      }
      let clone: NlePictureItem = structuredClone(targetLoc.item);
      if (fields.has("retime") && sourcePiece !== undefined) {
        const targetPiece = nleRetimeWindow(clone);
        if (clone.kind !== "present" || targetPiece === undefined) {
          throw new Error(`Target NLE Item ${targetId} requires an affine source window to paste retime.`);
        }
        const sourceSpan = scaleExactTemporalValue(clone.duration, {
          numerator: Math.abs(targetPiece.rate.numerator),
          denominator: targetPiece.rate.denominator,
        });
        const newDuration = scaleExactTemporalValue(sourceSpan, {
          numerator: sourcePiece.rate.denominator,
          denominator: Math.abs(sourcePiece.rate.numerator),
        });
        const rawSourceTime = nleLinearTimeMapping(newDuration, targetPiece.sourceAtStart, sourcePiece.rate);
        const nextSourceTime: NleTimeMapping = clone.sourceTime.posterize === undefined
          ? rawSourceTime
          : { ...rawSourceTime, posterize: structuredClone(clone.sourceTime.posterize) };
        const oldDuration = clone.duration;
        clone = clone.source === "media" || clone.source === "composition"
          ? { ...clone, duration: newDuration, sourceTime: nextSourceTime }
          : { ...clone, duration: newDuration };
        if (clone.source === "composition") {
          delete (clone as { sourceWindow?: unknown }).sourceWindow;
        }
        if (compareExactTemporalValues(newDuration, oldDuration) !== 0) {
          clone = sliceNleItemDependencies(clone, oldDuration, { start: exactTemporalZero(), end: newDuration });
        }
      }
      if (wantsPicture) {
        if (sourceLoc.medium === "audio" || sourceLoc.item.kind !== "present") {
          throw new Error(`Source NLE Item ${input.source} has no Picture attributes to paste.`);
        }
        if (clone.kind !== "present") {
          throw new Error(`Target NLE Item ${targetId} is not a Picture Present.`);
        }
        const nextPic = { ...clone.picture };
        if (fields.has("frame")) nextPic.frame = structuredClone(sourceLoc.item.picture.frame);
        if (fields.has("transform")) {
          if (sourceLoc.item.picture.transform !== undefined) {
            (nextPic as { transform?: NlePictureTransform }).transform = structuredClone(sourceLoc.item.picture.transform);
          } else {
            delete (nextPic as { transform?: NlePictureTransform }).transform;
          }
        }
        if (fields.has("motionBlur")) {
          if (sourceLoc.item.picture.motionBlur !== undefined) {
            (nextPic as { motionBlur?: NlePictureMotionBlur }).motionBlur = structuredClone(sourceLoc.item.picture.motionBlur);
          } else {
            delete (nextPic as { motionBlur?: NlePictureMotionBlur }).motionBlur;
          }
        }
        if (fields.has("opacity")) {
          if (sourceLoc.item.picture.opacity !== undefined) nextPic.opacity = sourceLoc.item.picture.opacity;
          else delete (nextPic as { opacity?: number }).opacity;
        }
        if (fields.has("blendMode")) {
          if (sourceLoc.item.picture.blendMode !== undefined) nextPic.blendMode = sourceLoc.item.picture.blendMode;
          else delete (nextPic as { blendMode?: NlePictureBlendMode }).blendMode;
        }
        if (fields.has("pictureProcesses")) {
          const copied = cloneProcessesForTarget(sourceLoc.item.picture.processes, clone.duration);
          const combined = mode === "append" ? [...(nextPic.processes ?? []), ...copied] : copied;
          if (combined.length > 0) nextPic.processes = combined;
          else delete (nextPic as { processes?: readonly NlePictureProcess[] }).processes;
        }
        (clone as { picture: typeof nextPic }).picture = nextPic;
      }
      commands.push({ kind: "picture-item.replace", item: clone });
      continue;
    }

    if (wantsPicture) {
      throw new Error(`Target NLE Item ${targetId} is not a Picture Present.`);
    }
    let clone: NleAudioItem = structuredClone(targetLoc.item);
    if (fields.has("retime") && sourcePiece !== undefined) {
      const targetPiece = nleRetimeWindow(clone);
      if (targetPiece === undefined) {
        throw new Error(`Target NLE Item ${targetId} requires an affine source window to paste retime.`);
      }
      if (sourcePiece.rate.numerator <= 0) {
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
      const oldDuration = clone.duration;
      clone = { ...clone, duration: newDuration, sourceTime: nleLinearTimeMapping(newDuration, targetPiece.sourceAtStart, sourcePiece.rate) };
      if (clone.source === "composition") {
        delete (clone as { sourceWindow?: unknown }).sourceWindow;
      }
      if (compareExactTemporalValues(newDuration, oldDuration) !== 0) {
        clone = sliceNleItemDependencies(clone, oldDuration, { start: exactTemporalZero(), end: newDuration });
      }
    }
    if (fields.has("audioProcesses")) {
      if (sourceLoc.medium !== "audio") {
        throw new Error(`Source NLE Item ${input.source} has no Audio processes to paste.`);
      }
      const copied = cloneProcessesForTarget(sourceLoc.item.processes, clone.duration);
      const combined = mode === "append" ? [...(clone.processes ?? []), ...copied] : copied;
      if (combined.length > 0) (clone as { processes?: readonly NleAudioItemProcess[] }).processes = combined;
      else delete (clone as { processes?: readonly NleAudioItemProcess[] }).processes;
    }
    commands.push({ kind: "audio-item.replace", item: clone });
  }
  return { commands, count: commands.length };
}

export function mergePictureFramePatch(
  base: NlePictureFrame,
  patch: NlePictureFramePatch,
  label = "NLE Picture frame",
): NlePictureFrame {
  const next: Record<string, unknown> = { ...structuredClone(base) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  assertNlePictureFrame(next, label);
  return normalizeNlePictureFrame(next);
}

export function mergePictureTransformPatch(
  base: NlePictureTransform | undefined,
  patch: NlePictureTransformPatch,
  label = "NLE Picture transform",
): NlePictureTransform | undefined {
  const next: Record<string, unknown> = base === undefined ? {} : { ...structuredClone(base) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  assertNlePictureTransform(next, label);
  return normalizeNlePictureTransform(next);
}

export function resolveParameterRefUpdate(options: {
  readonly groups: ReturnType<NleAuthoringHost["parameterGroups"]>;
  readonly project: NleProject;
  readonly target: "component" | "operator";
  readonly symbol: PackageSymbol;
  readonly label: string;
  readonly currentParameters: Readonly<Record<string, unknown>>;
  readonly currentAssets?: Readonly<Record<string, NleAssetReference>> | undefined;
  readonly currentRefs?: readonly string[] | undefined;
  readonly parametersPatch?: Readonly<Record<string, unknown>>;
  readonly assetsPatch?: Readonly<Record<string, NleAssetReference | null>>;
  readonly replaceParameters?: boolean;
  readonly nextRefs?: readonly string[] | null;
}): {
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  readonly parameterRefs?: readonly string[];
} {
  const {
    project, target, symbol, label, currentParameters, currentAssets, currentRefs,
    parametersPatch, assetsPatch, replaceParameters, nextRefs,
  } = options;
  const byId = new Map((project.parameterRecords ?? []).map(rec => [rec.id, rec] as const));
  const checkRecord = (id: string) => {
    const rec = byId.get(id);
    if (rec === undefined || (rec.target ?? "component") !== target
      || rec.component.package !== symbol.package || rec.component.symbol !== symbol.symbol) {
      throw new Error(`${label} requires ${target} parameter record ${id} for ${symbol.package}#${symbol.symbol}.`);
    }
    return rec;
  };

  let baseParams: Record<string, unknown> = replaceParameters === true
    ? {}
    : { ...structuredClone(currentParameters) };
  const baseAssets: Record<string, NleAssetReference> = { ...structuredClone(currentAssets ?? {}) };

  const effectiveRefs = nextRefs === undefined
    ? (currentRefs === undefined ? [] : [...currentRefs])
    : nextRefs === null
      ? []
      : [...nextRefs];

  if (nextRefs !== undefined && replaceParameters !== true) {
    const kept = new Set(effectiveRefs);
    for (const prevId of currentRefs ?? []) {
      if (kept.has(prevId)) continue;
      const prevRec = byId.get(prevId);
      if (prevRec !== undefined) {
        if (!Object.hasOwn(baseParams, prevRec.group)) {
          baseParams[prevRec.group] = structuredClone(prevRec.parameters);
        }
        for (const [subSlot, ref] of Object.entries(prevRec.assets ?? {})) {
          const fullSlot = `${prevRec.group}.${subSlot}`;
          if (!Object.hasOwn(baseAssets, fullSlot)) {
            baseAssets[fullSlot] = structuredClone(ref);
          }
        }
      }
    }
  }

  if (parametersPatch !== undefined) {
    baseParams = replaceParameters === true
      ? { ...structuredClone(parametersPatch) }
      : { ...mergeParameterPatch(baseParams, parametersPatch) };
  }

  if (assetsPatch !== undefined) {
    for (const [slot, ref] of Object.entries(assetsPatch)) {
      if (ref === null) delete baseAssets[slot];
      else baseAssets[slot] = structuredClone(ref);
    }
  }

  // A record atomically owns its Layer-2 subtree `S` (parameters[S] and assets["S.*"]).
  for (const refId of effectiveRefs) {
    const rec = checkRecord(refId);
    if (parametersPatch && Object.hasOwn(parametersPatch, rec.group)) {
      throw new NleOperationError("invalid-request", "shared-parameter",
        `${label} reads ${rec.group} from parameter record ${rec.id}. Edit that record or detach the group.`,
        { record: rec.id, group: rec.group, pointer: `/parameters${inputField(rec.group)}` });
    }
    delete baseParams[rec.group];
    for (const slot of Object.keys(assetsPatch ?? {})) {
      if (isSubtreePath(slot, rec.group)) {
        throw new NleOperationError("invalid-request", "shared-parameter",
          `${label} reads asset slot "${slot}" from parameter record ${rec.id}. Edit that record or detach the group.`,
          { record: rec.id, group: rec.group, pointer: `/assets${inputField(slot)}` });
      }
    }
    for (const slot of Object.keys(baseAssets)) {
      if (isSubtreePath(slot, rec.group)) {
        delete baseAssets[slot];
      }
    }
  }

  return {
    parameters: baseParams,
    ...(Object.keys(baseAssets).length > 0 ? { assets: baseAssets } : {}),
    ...(effectiveRefs.length > 0 ? { parameterRefs: effectiveRefs } : {}),
  };
}

export function planItemPatch(
  context: ActiveTimeline,
  authoring: NleAuthoringHost,
  input: Omit<DefinedOperation<"item.patch">, "assets" | "pictureInputs" | "mask"> & {
    readonly resolvedAssets?: Readonly<Record<string, NleAssetReference | null>>;
    readonly resolvedPictureInputs?: Readonly<Record<string, NlePictureInput | null>>;
    readonly resolvedMask?: NleEffectMask | null;
    readonly mediaIsStill?: boolean;
  },
): { readonly commands: readonly NleCommand[] } {
  const { project, composition, lockedTracks } = context;
  const located = indexNleComposition(composition).item(input.item);
  if (located === undefined) {
    throw new Error(`NLE Item ${input.item} was not found in Composition ${composition.id}.`);
  }
  if (lockedTracks.has(located.track.id)) {
    throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
  }
  const hasPictureEdit = input.frame !== undefined || input.transform !== undefined || input.motionBlur !== undefined
    || input.opacity !== undefined || input.blendMode !== undefined;
  const hasPictureMetaEdit = input.posterize !== undefined || input.reconstruction !== undefined
    || input.sourceSize !== undefined || input.sourceDuration !== undefined;
  const hasAudioEdit = input.gain !== undefined || input.pan !== undefined || input.audioStream !== undefined;

  if (located.medium === "audio") {
    if (hasPictureEdit || hasPictureMetaEdit) throw new Error(`NLE Audio Item ${input.item} has no Picture appearance to patch.`);
    if (input.parameters !== undefined || input.parameterRefs !== undefined) {
      throw new Error(`NLE Audio Item ${input.item} does not support parameters.`);
    }
    if (input.resolvedAssets !== undefined) throw new Error(`NLE Audio Item ${input.item} does not support asset inputs.`);
    if (input.resolvedPictureInputs !== undefined) throw new Error(`NLE Audio Item ${input.item} does not support picture inputs.`);
    if (input.resolvedMask !== undefined) throw new Error(`NLE Audio Item ${input.item} does not support an Item-level effect mask.`);
    const clone = structuredClone(located.item);
    if (input.name !== undefined) {
      if (input.name === null || input.name.trim().length === 0) delete (clone as { name?: string }).name;
      else (clone as { name?: string }).name = input.name.trim();
    }
    if (input.enabled !== undefined) (clone as { enabled: boolean }).enabled = input.enabled;
    if (input.sourceTime !== undefined) {
      (clone as { sourceTime: NleTimeMapping }).sourceTime = structuredClone(input.sourceTime);
    }
    if (input.sourceWindow !== undefined) {
      if (clone.source !== "composition") {
        throw new Error(`NLE Audio Item ${input.item} must be a Composition Present to patch sourceWindow.`);
      }
      if (input.sourceWindow === null) delete (clone as { sourceWindow?: unknown }).sourceWindow;
      else (clone as { sourceWindow?: unknown }).sourceWindow = structuredClone(input.sourceWindow);
    }
    if (input.gain !== undefined) {
      assertNleFieldNotDriven(clone.animations, "gain", `NLE Audio Item ${input.item}`);
      if (input.gain === null || input.gain === 1) delete (clone as { gain?: number }).gain;
      else (clone as { gain?: number }).gain = input.gain;
    }
    if (input.pan !== undefined) {
      assertNleFieldNotDriven(clone.animations, "pan", `NLE Audio Item ${input.item}`);
      if (input.pan === null || input.pan === 0) delete (clone as { pan?: number }).pan;
      else (clone as { pan?: number }).pan = input.pan;
    }
    if (input.audioStream !== undefined) {
      if (clone.source !== "media") {
        throw new Error(`NLE Audio Item ${input.item} must be a Media item to patch audioStream.`);
      }
      if (input.audioStream === null) {
        delete (clone as { audioStream?: number }).audioStream;
      } else {
        if (!Number.isSafeInteger(input.audioStream) || input.audioStream < 0) {
          throw new Error(`NLE Audio Item ${input.item} audioStream must be a non-negative integer.`);
        }
        (clone as { audioStream?: number }).audioStream = input.audioStream;
      }
    }
    return { commands: [{ kind: "audio-item.replace", item: clone }] };
  }

  if (hasAudioEdit) throw new Error(`NLE Picture Item ${input.item} does not support Audio gain, pan, or audioStream.`);
  const clone = structuredClone(located.item);
  if (input.name !== undefined) {
    if (input.name === null || input.name.trim().length === 0) delete (clone as { name?: string }).name;
    else (clone as { name?: string }).name = input.name.trim();
  }
  if (input.enabled !== undefined) (clone as { enabled: boolean }).enabled = input.enabled;

  if (hasPictureEdit) {
    if (clone.kind === "adjust") {
      if (input.frame !== undefined || input.transform !== undefined || input.motionBlur !== undefined) {
        throw new Error(`NLE Adjust Item ${input.item} does not support frame, transform, or motionBlur.`);
      }
      if (input.opacity !== undefined) {
        assertNleFieldNotDriven(clone.animations, "opacity", `NLE Adjust Item ${input.item}`);
        if (input.opacity === null || input.opacity === 1) delete (clone as { opacity?: number }).opacity;
        else (clone as { opacity?: number }).opacity = input.opacity;
      }
      if (input.blendMode !== undefined) {
        if (input.blendMode === null || input.blendMode === "normal") delete (clone as { blendMode?: NlePictureBlendMode }).blendMode;
        else (clone as { blendMode?: NlePictureBlendMode }).blendMode = input.blendMode;
      }
    } else {
      const nextPic = { ...clone.picture };
      if (input.frame !== undefined) {
        for (const [key, value] of Object.entries(input.frame)) {
          if (value !== undefined) assertNleFieldNotDriven(clone.picture.animations, key, `NLE Item ${input.item}.frame`);
        }
        nextPic.frame = mergePictureFramePatch(clone.picture.frame, input.frame, `NLE Item ${input.item} frame`);
      }
      if (input.transform !== undefined) {
        if (input.transform === null) {
          for (const key of ["x", "y", "z", "scaleX", "scaleY", "rotationX", "rotationY", "rotationZ", "perspective", "anchorX", "anchorY"] as const) {
            assertNleFieldNotDriven(clone.picture.animations, key, `NLE Item ${input.item}.transform`);
          }
          delete (nextPic as { transform?: NlePictureTransform }).transform;
        } else {
          for (const [key, value] of Object.entries(input.transform)) {
            if (value !== undefined) assertNleFieldNotDriven(clone.picture.animations, key, `NLE Item ${input.item}.transform`);
          }
          const merged = mergePictureTransformPatch(clone.picture.transform, input.transform, `NLE Item ${input.item} transform`);
          if (merged === undefined) delete (nextPic as { transform?: NlePictureTransform }).transform;
          else (nextPic as { transform?: NlePictureTransform }).transform = merged;
        }
      }
      if (input.motionBlur !== undefined) {
        if (input.motionBlur === null) {
          delete (nextPic as { motionBlur?: NlePictureMotionBlur }).motionBlur;
        } else {
          assertNlePictureMotionBlur(input.motionBlur, `NLE Item ${input.item} motionBlur`);
          const normalized: NlePictureMotionBlur = {
            ...(input.motionBlur.shutterAngle === undefined || input.motionBlur.shutterAngle === DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE
              ? {} : { shutterAngle: input.motionBlur.shutterAngle }),
            ...(input.motionBlur.anchor === undefined || input.motionBlur.anchor === "centered"
              ? {} : { anchor: input.motionBlur.anchor }),
          };
          (nextPic as { motionBlur?: NlePictureMotionBlur }).motionBlur = normalized;
        }
      }
      if (input.opacity !== undefined) {
        assertNleFieldNotDriven(clone.picture.animations, "opacity", `NLE Item ${input.item}`);
        if (input.opacity === null || input.opacity === 1) delete (nextPic as { opacity?: number }).opacity;
        else nextPic.opacity = input.opacity;
      }
      if (input.blendMode !== undefined) {
        if (input.blendMode === null || input.blendMode === "normal") delete (nextPic as { blendMode?: NlePictureBlendMode }).blendMode;
        else nextPic.blendMode = input.blendMode;
      }
      (clone as { picture: typeof nextPic }).picture = nextPic;
    }
  }

  if (input.sourceTime !== undefined) {
    if (clone.kind !== "present") {
      throw new Error(`NLE Adjust Item ${input.item} does not support sourceTime.`);
    }
    (clone as { sourceTime: NleTimeMapping }).sourceTime = structuredClone(input.sourceTime);
  }

  if (input.sourceWindow !== undefined) {
    if (clone.kind !== "present" || clone.source !== "composition") {
      throw new Error(`NLE Item ${input.item} must be a Composition Present to patch sourceWindow.`);
    }
    if (input.sourceWindow === null) {
      delete (clone as { sourceWindow?: unknown }).sourceWindow;
    } else {
      (clone as { sourceWindow?: unknown }).sourceWindow = structuredClone(input.sourceWindow);
    }
  }

  if (input.posterize !== undefined) {
    if (clone.kind !== "present") {
      throw new Error(`NLE Adjust Item ${input.item} does not support posterize.`);
    }
    const nextSourceTime: NleTimeMapping = {
      pieces: structuredClone(clone.sourceTime.pieces),
      ...(input.posterize === null ? {} : { posterize: structuredClone(input.posterize) }),
    };
    (clone as { sourceTime: NleTimeMapping }).sourceTime = nextSourceTime;
  }

  if (input.reconstruction !== undefined) {
    if (clone.kind !== "present" || clone.source !== "media") {
      throw new Error(`NLE Item ${input.item} must be a Media Picture Present to patch reconstruction.`);
    }
    if (input.reconstruction === null) {
      delete (clone as { reconstruction?: NlePictureReconstruction }).reconstruction;
    } else {
      if (input.mediaIsStill === true) {
        throw new Error(`NLE Media Item ${input.item} is a still image and does not support frame reconstruction.`);
      }
      (clone as { reconstruction?: NlePictureReconstruction }).reconstruction = {
        using: structuredClone(input.reconstruction.using),
        parameters: structuredClone(input.reconstruction.parameters ?? {}),
      };
    }
  }

  if (input.sourceSize !== undefined) {
    if (clone.kind !== "present" || clone.source !== "component") {
      throw new Error(`NLE Item ${input.item} must be a Picture Component to patch sourceSize.`);
    }
    if (input.sourceSize === null) {
      delete (clone as { sourceSize?: NleCanvas }).sourceSize;
    } else {
      (clone as { sourceSize?: NleCanvas }).sourceSize = structuredClone(input.sourceSize);
    }
  }

  if (input.sourceDuration !== undefined) {
    if (clone.kind !== "present" || clone.source !== "component") {
      throw new Error(`NLE Item ${input.item} must be a Picture Component to patch sourceDuration.`);
    }
    if (input.sourceDuration === null) {
      delete (clone as { sourceDuration?: ExactTemporalValue }).sourceDuration;
    } else {
      (clone as { sourceDuration?: ExactTemporalValue }).sourceDuration = structuredClone(input.sourceDuration);
    }
  }

  if (input.parameters !== undefined || input.parameterRefs !== undefined || input.resolvedAssets !== undefined) {
    if (clone.kind === "present" && clone.source === "component") {
      const resolved = resolveParameterRefUpdate({
        project,
        groups: authoring.parameterGroups("component", clone.component),
        target: "component",
        symbol: clone.component,
        label: `NLE Item ${input.item}`,
        currentParameters: clone.parameters,
        currentAssets: clone.assets,
        currentRefs: clone.parameterRefs,
        ...(input.parameters === undefined ? {} : { parametersPatch: input.parameters }),
        ...(input.resolvedAssets === undefined ? {} : { assetsPatch: input.resolvedAssets }),
        ...(input.parameterRefs === undefined ? {} : { nextRefs: input.parameterRefs }),
      });
      (clone as { parameters: Readonly<Record<string, unknown>> }).parameters = resolved.parameters;
      if (resolved.assets !== undefined) {
        (clone as { assets?: Readonly<Record<string, NleAssetReference>> }).assets = resolved.assets;
      } else {
        delete (clone as { assets?: Readonly<Record<string, NleAssetReference>> }).assets;
      }
      if (resolved.parameterRefs !== undefined) {
        (clone as { parameterRefs?: readonly string[] }).parameterRefs = resolved.parameterRefs;
      } else {
        delete (clone as { parameterRefs?: readonly string[] }).parameterRefs;
      }
    } else {
      throw new Error(`NLE Item ${input.item} does not support parameters, parameterRefs, or asset inputs.`);
    }
  }

  if (input.resolvedPictureInputs !== undefined) {
    if (clone.kind === "present" && clone.source === "component") {
      const nextInputs: Record<string, NlePictureInput> = { ...(clone.pictureInputs ?? {}) };
      for (const [port, value] of Object.entries(input.resolvedPictureInputs)) {
        if (value === null) delete nextInputs[port];
        else nextInputs[port] = structuredClone(value);
      }
      if (Object.keys(nextInputs).length > 0) (clone as { pictureInputs?: NlePictureInputs }).pictureInputs = nextInputs;
      else delete (clone as { pictureInputs?: NlePictureInputs }).pictureInputs;
    } else {
      throw new Error(`NLE Item ${input.item} does not support picture inputs.`);
    }
  }

  if (input.resolvedMask !== undefined) {
    if (clone.kind !== "adjust") {
      throw new Error(`NLE Item ${input.item} does not support an Item-level effect mask.`);
    }
    if (input.resolvedMask === null) delete (clone as { mask?: NleEffectMask }).mask;
    else (clone as { mask?: NleEffectMask }).mask = structuredClone(input.resolvedMask);
  }

  return { commands: [{ kind: "picture-item.replace", item: clone }] };
}

function mutateAnimationMap(
  current: Readonly<Record<string, NleAnimatedTrack | undefined>> | undefined,
  mode: { readonly kind: "set"; readonly property: string; readonly track: NleAnimatedTrack }
    | { readonly kind: "remove"; readonly property?: string },
): NleAnimationMap | undefined {
  if (mode.kind === "remove" && mode.property === undefined) return undefined;
  const next: Record<string, NleAnimatedTrack> = {};
  for (const [k, v] of Object.entries(current ?? {})) {
    if (v !== undefined) next[k] = structuredClone(v);
  }
  if (mode.kind === "set") {
    next[mode.property] = structuredClone(mode.track);
  } else if (mode.property !== undefined) {
    delete next[mode.property];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function buildAnimatedTrack(input: DefinedOperation<"animate.set">): NleAnimatedTrack {
  const { target, property } = input;
  const hasRef = input.ref !== undefined;
  const hasProject = input.projectSpace !== undefined;
  const hasKeyframes = input.keyframes !== undefined;
  const modes = Number(hasRef) + Number(hasProject) + Number(hasKeyframes);
  if (modes !== 1) {
    throw new NleOperationError("invalid-request", "invalid-animation",
      "animate.set requires exactly one of keyframes, ref, or projectSpace.", { pointer: "/keyframes" });
  }
  if (hasRef) {
    return {
      ref: input.ref!,
      ...(input.type === undefined ? {} : { type: input.type }),
      ...(input.component === undefined ? {} : { component: input.component }),
      ...(input.scale === undefined ? {} : { scale: structuredClone(input.scale) }),
      ...(input.offset === undefined ? {} : { offset: structuredClone(input.offset) }),
      ...(input.min === undefined ? {} : { min: input.min }),
      ...(input.max === undefined ? {} : { max: input.max }),
      ...(input.autoOrient === undefined ? {} : { autoOrient: input.autoOrient }),
    } as NleAnimatedTrack;
  }
  if (hasProject) {
    return {
      projectSpace: input.projectSpace!,
      ...(input.projectTarget === undefined ? {} : { projectTarget: input.projectTarget }),
      ...(input.projectRig === undefined ? {} : { projectRig: input.projectRig }),
      ...(input.projectPoint === undefined ? {} : { projectPoint: structuredClone(input.projectPoint) }),
      ...(input.type === undefined ? {} : { type: input.type }),
      ...(input.component === undefined ? {} : { component: input.component }),
      ...(input.scale === undefined ? {} : { scale: structuredClone(input.scale) }),
      ...(input.offset === undefined ? {} : { offset: structuredClone(input.offset) }),
      ...(input.min === undefined ? {} : { min: input.min }),
      ...(input.max === undefined ? {} : { max: input.max }),
      ...(input.autoOrient === undefined ? {} : { autoOrient: input.autoOrient }),
    } as NleAnimatedTrack;
  }
  let type = input.type;
  if (type === undefined) {
    if ((target.kind === "item" || target.kind === "stack")
      && (property === "position" || property === "scale" || property === "target"
        || property === "size" || property === "content" || property === "anchor")) {
      const firstVal = input.keyframes![0]?.value;
      type = Array.isArray(firstVal) && firstVal.length === 3 ? "vec3" : "vec2";
    } else if ((target.kind === "mask" || target.kind === "stack-mask" || target.kind === "space-mask")
      && /^paths\.[^.]+\.path$/u.test(property)) {
      type = "path";
    }
  }
  const track: Record<string, unknown> = {
    ...(type === undefined || type === "number" ? {} : { type }),
    ...(input.loop === undefined ? {} : { loop: input.loop }),
    ...(input.autoOrient === undefined ? {} : { autoOrient: input.autoOrient }),
    keyframes: structuredClone(input.keyframes),
  };
  return track as NleAnimatedTrack;
}

function applyAnimateTargetEdit(
  context: ActiveTimeline,
  authoring: NleAuthoringHost,
  target: NleStudioAnimateTarget,
  mode: { readonly kind: "set"; readonly property: string; readonly track: NleAnimatedTrack }
    | { readonly kind: "remove"; readonly property?: string },
): { readonly commands: readonly NleCommand[]; readonly result: DefinedResult<"animate.set" | "animate.remove"> } {
  const { composition, lockedTracks } = context;
  const index = indexNleComposition(composition);

  function editParameterAnimations(subject: NleComponentItem | NleProcess | NlePictureTransition) {
    if (mode.kind === "set" && subject.parameterRefs?.length) {
      const groups = "component" in subject ? authoring.parameterGroups("component", subject.component)
        : authoring.parameterGroups(target.kind === "transition" ? "transition" : "operator", subject.operator);
      const shared = sharedParameterSource(context.project, subject.parameterRefs, groups, mode.property);
      if (shared) {
        throw new NleOperationError("invalid-request", "shared-parameter",
          "Detach parameter record " + shared.id + " before animating " + mode.property + ".",
          { record: shared.id, group: shared.group, property: mode.property, pointer: "/property" });
      }
    }
    return mutateAnimationMap(subject.animations, mode);
  }

  switch (target.kind) {
    case "item": {
      const located = index.item(target.item);
      if (located === undefined) {
        const rigLocated = index.rigItem(target.item);
        if (rigLocated !== undefined) {
          if (lockedTracks.has(rigLocated.rig.id)) throw new Error(`NLE Track ${rigLocated.rig.name ?? rigLocated.rig.id} is locked.`);
          const clone = structuredClone(rigLocated.item);
          const nextAnims = mutateAnimationMap(clone.animations, mode);
          if (nextAnims !== undefined) (clone as { animations?: unknown }).animations = nextAnims;
          else delete (clone as { animations?: unknown }).animations;
          return {
            commands: [{ kind: "rig-item.replace", item: clone }],
            result: { target: "item", item: clone.id, ...(mode.property ? { property: mode.property } : {}) },
          };
        }
        const camLocated = index.cameraItem(target.item);
        if (camLocated !== undefined) {
          if (lockedTracks.has(camLocated.camera.id)) throw new Error(`NLE Track ${camLocated.camera.name ?? camLocated.camera.id} is locked.`);
          const clone = structuredClone(camLocated.item);
          const nextAnims = mutateAnimationMap(clone.animations, mode);
          if (nextAnims !== undefined) (clone as { animations?: unknown }).animations = nextAnims;
          else delete (clone as { animations?: unknown }).animations;
          return {
            commands: [{ kind: "camera-shot.replace", item: clone }],
            result: { target: "item", item: clone.id, ...(mode.property ? { property: mode.property } : {}) },
          };
        }
        throw new Error(`NLE Item ${target.item} was not found in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(located.track.id)) throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
      if (located.medium === "audio") {
        const clone = structuredClone(located.item);
        const nextAnims = mutateAnimationMap(clone.animations, mode);
        if (nextAnims !== undefined) (clone as { animations?: unknown }).animations = nextAnims;
        else delete (clone as { animations?: unknown }).animations;
        return {
          commands: [{ kind: "audio-item.replace", item: clone }],
          result: { target: "item", item: clone.id, ...(mode.property ? { property: mode.property } : {}) },
        };
      }
      if (located.item.kind === "adjust") {
        const clone = structuredClone(located.item);
        const nextAnims = mutateAnimationMap(clone.animations, mode);
        if (nextAnims !== undefined) (clone as { animations?: unknown }).animations = nextAnims;
        else delete (clone as { animations?: unknown }).animations;
        return {
          commands: [{ kind: "picture-item.replace", item: clone }],
          result: { target: "item", item: clone.id, ...(mode.property ? { property: mode.property } : {}) },
        };
      }
      const clone = structuredClone(located.item);
      const nextPic = { ...clone.picture };
      const nextAnims = mutateAnimationMap(clone.picture.animations, mode);
      if (nextAnims !== undefined) (nextPic as { animations?: unknown }).animations = nextAnims;
      else delete (nextPic as { animations?: unknown }).animations;
      (clone as { picture: typeof nextPic }).picture = nextPic;
      return {
        commands: [{ kind: "picture-item.replace", item: clone }],
        result: { target: "item", item: clone.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "component": {
      const located = index.item(target.item);
      if (located === undefined || (located.medium !== "picture" && located.medium !== "signal") || located.item.kind !== "present" || located.item.source !== "component") {
        throw new Error(`NLE Item ${target.item} is not a Picture Component in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(located.track.id)) throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
      const clone = structuredClone(located.item);
      const nextAnims = editParameterAnimations(clone);
      if (nextAnims !== undefined) (clone as { animations?: NleAnimationMap }).animations = nextAnims;
      else delete (clone as { animations?: NleAnimationMap }).animations;
      return {
        commands: [{ kind: "picture-item.replace", item: clone }],
        result: { target: "component", item: clone.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "process": {
      const located = index.item(target.item);
      if (located === undefined) throw new Error(`NLE Item ${target.item} was not found in Composition ${composition.id}.`);
      if (lockedTracks.has(located.track.id)) throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
      if (target.medium === "picture") {
        if (located.medium !== "picture" && located.medium !== "signal") {
          throw new Error(`NLE Item ${target.item} has no picture Process ${target.process}.`);
        }
        const processes = located.item.kind === "adjust" ? located.item.processes : located.item.picture.processes;
        const proc = processes?.find(entry => entry.id === target.process);
        if (proc === undefined) throw new Error(`NLE Item ${target.item} has no picture Process ${target.process}.`);
        const nextProc = structuredClone(proc);
        const nextAnims = editParameterAnimations(nextProc);
        if (nextAnims !== undefined) (nextProc as { animations?: NleAnimationMap }).animations = nextAnims;
        else delete (nextProc as { animations?: NleAnimationMap }).animations;
        return {
          commands: [{ kind: "picture-process.replace", item: target.item, process: nextProc }],
          result: { target: "process", item: target.item, process: target.process, ...(mode.property ? { property: mode.property } : {}) },
        };
      }
      if (located.medium !== "audio") {
        throw new Error(`NLE Item ${target.item} has no audio Process ${target.process}.`);
      }
      const proc = located.item.processes?.find(entry => entry.id === target.process);
      if (proc === undefined) throw new Error(`NLE Item ${target.item} has no audio Process ${target.process}.`);
      const nextProc = structuredClone(proc);
      const nextAnims = editParameterAnimations(nextProc);
      if (nextAnims !== undefined) (nextProc as { animations?: NleAnimationMap }).animations = nextAnims;
      else delete (nextProc as { animations?: NleAnimationMap }).animations;
      return {
        commands: [{ kind: "audio-item-process.replace", item: target.item, process: nextProc }],
        result: { target: "process", item: target.item, process: target.process, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "mask": {
      const located = index.item(target.item);
      if (located === undefined || (located.medium !== "picture" && located.medium !== "signal")) {
        throw new Error(`NLE Picture Item ${target.item} was not found in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(located.track.id)) throw new Error(`NLE Track ${located.track.name ?? located.track.id} is locked.`);
      if (target.process === undefined) {
        if (located.item.kind !== "adjust" || located.item.mask === undefined) {
          throw new Error(`NLE Adjust Item ${target.item} has no effect mask to animate.`);
        }
        const clone = structuredClone(located.item);
        const nextMask = structuredClone(clone.mask!);
        const nextAnims = mutateAnimationMap(nextMask.animations, mode);
        if (nextAnims !== undefined) (nextMask as { animations?: NleAnimationMap }).animations = nextAnims;
        else delete (nextMask as { animations?: NleAnimationMap }).animations;
        (clone as { mask: NleEffectMask }).mask = nextMask;
        return {
          commands: [{ kind: "picture-item.replace", item: clone }],
          result: { target: "mask", item: clone.id, ...(mode.property ? { property: mode.property } : {}) },
        };
      }
      const processes = located.item.kind === "adjust" ? located.item.processes : located.item.picture.processes;
      const proc = processes?.find(entry => entry.id === target.process);
      if (proc === undefined || proc.mask === undefined) {
        throw new Error(`NLE Picture Process ${target.item}/${target.process} has no effect mask to animate.`);
      }
      const nextProc = structuredClone(proc);
      const nextMask = structuredClone(nextProc.mask!);
      const nextAnims = mutateAnimationMap(nextMask.animations, mode);
      if (nextAnims !== undefined) (nextMask as { animations?: NleAnimationMap }).animations = nextAnims;
      else delete (nextMask as { animations?: NleAnimationMap }).animations;
      (nextProc as { mask: NleEffectMask }).mask = nextMask;
      return {
        commands: [{ kind: "picture-process.replace", item: target.item, process: nextProc }],
        result: { target: "mask", item: target.item, process: target.process, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "stack": {
      const stack = findNlePictureStack(composition.picture.tracks, target.stack);
      if (stack === undefined) {
        throw new Error(`Unknown NLE Picture Stack ${target.stack} in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(stack.id)) throw new Error(`NLE Picture Stack ${stack.name ?? stack.id} is locked.`);
      const clone = structuredClone(stack);
      const nextAnims = mutateAnimationMap(clone.animations, mode);
      if (nextAnims !== undefined) (clone as { animations?: unknown }).animations = nextAnims;
      else delete (clone as { animations?: unknown }).animations;
      return {
        commands: [{ kind: "picture-stack.replace", stack: clone }],
        result: { target: "stack", stack: clone.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "stack-process": {
      const stack = findNlePictureStack(composition.picture.tracks, target.stack);
      if (stack === undefined) {
        throw new Error(`Unknown NLE Picture Stack ${target.stack} in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(stack.id)) throw new Error(`NLE Picture Stack ${stack.name ?? stack.id} is locked.`);
      if (!stack.isolate) {
        throw new Error(`Non-isolated NLE Picture Stack ${stack.id} does not support Processes.`);
      }
      const proc = stack.processes?.find(entry => entry.id === target.process);
      if (proc === undefined) {
        throw new Error(`NLE Picture Stack ${stack.id} has no Process ${target.process}.`);
      }
      const nextProc = structuredClone(proc);
      const nextAnims = editParameterAnimations(nextProc);
      if (nextAnims !== undefined) (nextProc as { animations?: NleAnimationMap }).animations = nextAnims;
      else delete (nextProc as { animations?: NleAnimationMap }).animations;
      return {
        commands: [{ kind: "picture-stack-process.replace", stack: stack.id, process: nextProc }],
        result: { target: "stack-process", stack: stack.id, process: proc.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "stack-mask": {
      const stack = findNlePictureStack(composition.picture.tracks, target.stack);
      if (stack === undefined) {
        throw new Error(`Unknown NLE Picture Stack ${target.stack} in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(stack.id)) throw new Error(`NLE Picture Stack ${stack.name ?? stack.id} is locked.`);
      if (!stack.isolate) {
        throw new Error(`Non-isolated NLE Picture Stack ${stack.id} does not support effect masks.`);
      }
      if (target.process === undefined) {
        if (stack.mask === undefined) {
          throw new Error(`NLE Picture Stack ${stack.id} has no effect mask to animate.`);
        }
        const clone = structuredClone(stack);
        const nextMask = structuredClone(clone.mask!);
        const nextAnims = mutateAnimationMap(nextMask.animations, mode);
        if (nextAnims !== undefined) (nextMask as { animations?: NleAnimationMap }).animations = nextAnims;
        else delete (nextMask as { animations?: NleAnimationMap }).animations;
        (clone as { mask: NleEffectMask }).mask = nextMask;
        return {
          commands: [{ kind: "picture-stack.replace", stack: clone }],
          result: { target: "stack-mask", stack: clone.id, ...(mode.property ? { property: mode.property } : {}) },
        };
      }
      const proc = stack.processes?.find(entry => entry.id === target.process);
      if (proc === undefined || proc.mask === undefined) {
        throw new Error(`NLE Picture Stack Process ${stack.id}/${target.process} has no effect mask to animate.`);
      }
      const nextProc = structuredClone(proc);
      const nextMask = structuredClone(nextProc.mask!);
      const nextAnims = mutateAnimationMap(nextMask.animations, mode);
      if (nextAnims !== undefined) (nextMask as { animations?: NleAnimationMap }).animations = nextAnims;
      else delete (nextMask as { animations?: NleAnimationMap }).animations;
      (nextProc as { mask: NleEffectMask }).mask = nextMask;
      return {
        commands: [{ kind: "picture-stack-process.replace", stack: stack.id, process: nextProc }],
        result: { target: "stack-mask", stack: stack.id, process: proc.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "space": {
      const space = findNlePictureSpace(composition.picture.tracks, target.space);
      if (space === undefined) {
        throw new Error(`Unknown NLE Picture Space ${target.space} in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(space.id)) throw new Error(`NLE Picture Space ${space.name ?? space.id} is locked.`);
      const clone = structuredClone(space);
      const nextAnims = mutateAnimationMap(clone.animations, mode);
      if (nextAnims !== undefined) (clone as { animations?: unknown }).animations = nextAnims;
      else delete (clone as { animations?: unknown }).animations;
      return {
        commands: [{ kind: "picture-space.replace", space: clone }],
        result: { target: "space", space: clone.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "space-mask": {
      const space = findNlePictureSpace(composition.picture.tracks, target.space);
      if (space === undefined) {
        throw new Error(`Unknown NLE Picture Space ${target.space} in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(space.id)) throw new Error(`NLE Picture Space ${space.name ?? space.id} is locked.`);
      if (space.mask === undefined) {
        throw new Error(`NLE Picture Space ${space.id} has no effect mask to animate.`);
      }
      const clone = structuredClone(space);
      const nextMask = structuredClone(clone.mask!);
      const nextAnims = mutateAnimationMap(nextMask.animations, mode);
      if (nextAnims !== undefined) (nextMask as { animations?: NleAnimationMap }).animations = nextAnims;
      else delete (nextMask as { animations?: NleAnimationMap }).animations;
      (clone as { mask: NleEffectMask }).mask = nextMask;
      return {
        commands: [{ kind: "picture-space.replace", space: clone }],
        result: { target: "space-mask", space: clone.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "transition": {
      const transition = composition.picture.transitions.find(entry => entry.id === target.transition);
      if (transition === undefined) {
        throw new Error(`Unknown NLE Transition ${target.transition} in Composition ${composition.id}.`);
      }
      const transitionTrack = index.item(transition.outgoing)?.track;
      if (transitionTrack !== undefined && lockedTracks.has(transitionTrack.id)) {
        throw new Error(`NLE Track ${transitionTrack.name ?? transitionTrack.id} is locked.`);
      }
      const clone = structuredClone(transition);
      const nextAnims = editParameterAnimations(clone);
      if (nextAnims !== undefined) (clone as { animations?: NleAnimationMap }).animations = nextAnims;
      else delete (clone as { animations?: NleAnimationMap }).animations;
      return {
        commands: [{ kind: "picture-transition.replace", transition: clone }],
        result: { target: "transition", transition: clone.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "track": {
      const audioTrack = composition.audio.tracks.find(entry => entry.id === target.track);
      if (audioTrack === undefined) {
        throw new Error(`NLE Track ${target.track} is not an Audio Track in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(audioTrack.id)) throw new Error(`NLE Track ${audioTrack.name ?? audioTrack.id} is locked.`);
      const nextAnims = mutateAnimationMap(audioTrack.animations, mode);
      return {
        commands: [{ kind: "audio-track.update", id: audioTrack.id, animations: (nextAnims ?? null) as never }],
        result: { target: "track", track: audioTrack.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "track-process": {
      const audioTrack = composition.audio.tracks.find(entry => entry.id === target.track);
      const proc = audioTrack?.processes?.find(entry => entry.id === target.process);
      if (audioTrack === undefined || proc === undefined) {
        throw new Error(`NLE Audio Track ${target.track} has no Process ${target.process}.`);
      }
      if (lockedTracks.has(audioTrack.id)) throw new Error(`NLE Track ${audioTrack.name ?? audioTrack.id} is locked.`);
      const nextProc = structuredClone(proc);
      const nextAnims = editParameterAnimations(nextProc);
      if (nextAnims !== undefined) (nextProc as { animations?: NleAnimationMap }).animations = nextAnims;
      else delete (nextProc as { animations?: NleAnimationMap }).animations;
      return {
        commands: [{ kind: "audio-track-process.replace", track: audioTrack.id, process: nextProc }],
        result: { target: "track-process", track: audioTrack.id, process: proc.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "track-send": {
      const audioTrack = composition.audio.tracks.find(entry => entry.id === target.track);
      if (audioTrack === undefined) {
        throw new Error(`NLE Track ${target.track} is not an Audio Track in Composition ${composition.id}.`);
      }
      if (lockedTracks.has(audioTrack.id)) throw new Error(`NLE Track ${audioTrack.name ?? audioTrack.id} is locked.`);
      const sends = audioTrack.sends ?? [];
      const sendIdx = sends.findIndex(entry => entry.to === target.to);
      if (sendIdx < 0) throw new Error(`NLE Audio Track ${target.track} has no send to Bus ${target.to}.`);
      const nextSends: NleAudioSend[] = sends.map((send, idx) => {
        if (idx !== sendIdx) return structuredClone(send);
        const clone = structuredClone(send);
        const nextAnims = mutateAnimationMap(clone.animations, mode);
        if (nextAnims !== undefined) (clone as { animations?: unknown }).animations = nextAnims;
        else delete (clone as { animations?: unknown }).animations;
        return clone;
      });
      return {
        commands: [{ kind: "audio-track.update", id: audioTrack.id, sends: nextSends }],
        result: { target: "track-send", track: audioTrack.id, to: target.to, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "bus": {
      const existing = composition.audio.buses.find(entry => entry.id === target.bus);
      if (existing === undefined && target.bus !== defaultNleAudioBusId) {
        throw new Error(`Unknown NLE Audio Bus ${target.bus} in Composition ${composition.id}.`);
      }
      const base: NleAudioBus = existing ?? { id: defaultNleAudioBusId, name: "Master", enabled: true };
      const clone = structuredClone(base);
      const nextAnims = mutateAnimationMap(clone.animations, mode);
      if (nextAnims !== undefined) (clone as { animations?: unknown }).animations = nextAnims;
      else delete (clone as { animations?: unknown }).animations;
      if (existing === undefined) {
        if (mode.kind === "remove") return { commands: [], result: { target: "bus", bus: base.id } };
        const first = composition.audio.buses[0]?.id;
        return {
          commands: [{ kind: "audio-bus.add", composition: composition.id, bus: clone, ...(first === undefined ? {} : { before: first }) }],
          result: { target: "bus", bus: base.id, ...(mode.property ? { property: mode.property } : {}) },
        };
      }
      return {
        commands: [{ kind: "audio-bus.replace", composition: composition.id, bus: clone }],
        result: { target: "bus", bus: base.id, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "bus-process": {
      const bus = composition.audio.buses.find(entry => entry.id === target.bus);
      const processes = bus?.processes ?? [];
      const procIdx = processes.findIndex(entry => entry.id === target.process);
      if (bus === undefined || procIdx < 0) {
        throw new Error(`NLE Audio Bus ${target.bus} has no Process ${target.process}.`);
      }
      const nextProcesses = processes.map((proc, idx) => {
        if (idx !== procIdx) return structuredClone(proc);
        const clone = structuredClone(proc);
        const nextAnims = editParameterAnimations(clone);
        if (nextAnims !== undefined) (clone as { animations?: NleAnimationMap }).animations = nextAnims;
        else delete (clone as { animations?: NleAnimationMap }).animations;
        return clone;
      });
      return {
        commands: [{ kind: "audio-bus.replace", composition: composition.id, bus: { ...structuredClone(bus), processes: nextProcesses } }],
        result: { target: "bus-process", bus: bus.id, process: target.process, ...(mode.property ? { property: mode.property } : {}) },
      };
    }

    case "bus-send": {
      const bus = composition.audio.buses.find(entry => entry.id === target.bus);
      const sends = bus?.sends ?? [];
      const sendIdx = sends.findIndex(entry => entry.to === target.to);
      if (bus === undefined || sendIdx < 0) {
        throw new Error(`NLE Audio Bus ${target.bus} has no send to Bus ${target.to}.`);
      }
      const nextSends: NleAudioSend[] = sends.map((send, idx) => {
        if (idx !== sendIdx) return structuredClone(send);
        const clone = structuredClone(send);
        const nextAnims = mutateAnimationMap(clone.animations, mode);
        if (nextAnims !== undefined) (clone as { animations?: unknown }).animations = nextAnims;
        else delete (clone as { animations?: unknown }).animations;
        return clone;
      });
      return {
        commands: [{ kind: "audio-bus.replace", composition: composition.id, bus: { ...structuredClone(bus), sends: nextSends } }],
        result: { target: "bus-send", bus: bus.id, to: target.to, ...(mode.property ? { property: mode.property } : {}) },
      };
    }
  }
}

export function planAnimateSet(
  context: ActiveTimeline,
  authoring: NleAuthoringHost,
  input: DefinedOperation<"animate.set">,
): { readonly commands: readonly NleCommand[]; readonly result: DefinedResult<"animate.set" | "animate.remove"> } {
  const track = buildAnimatedTrack(input);
  return applyAnimateTargetEdit(context, authoring, input.target, { kind: "set", property: input.property, track });
}

export function planAnimateRemove(
  context: ActiveTimeline,
  authoring: NleAuthoringHost,
  input: DefinedOperation<"animate.remove">,
): { readonly commands: readonly NleCommand[]; readonly result: DefinedResult<"animate.set" | "animate.remove"> } {
  return applyAnimateTargetEdit(context, authoring, input.target, {
    kind: "remove",
    ...(input.property === undefined ? {} : { property: input.property }),
  });
}
