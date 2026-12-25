import { randomUUID } from "node:crypto";
import {
  applyNleTransaction,
  createAudioCrossfadeMaterialization,
  createMediaAssetMaterialization,
  createPictureTransitionMaterialization,
  findNlePictureBearingTrack,
  findNlePictureSpace,
  findNlePictureStack,
  findNlePictureTrack,
  flattenNleAllTracks,
  flattenNlePictureSpaces,
  flattenNlePictureTracks,
  indexNleComposition,
  isNlePictureTrack,
  nleDirectAudioCrossfadeCuts,
  nleDirectPictureTransitionCuts,
  nleItemEnd,
  nleLinearTimeMapping,
  nleLinkedItems,
  nleSplitTransitionBlocker,
  nleTransitionMaximumDuration,
  nleTransitionWindow,
  nleVisibleCompositionTime,
  type NleAudioTrack,
  type NleCommand,
  type NleComposition,
  type NleIndexedItem,
  type NleItem,
  type NleItemBearingTrack,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePictureRigTrack,
  type NlePictureSignalTrack,
  type NlePictureTrack,
  type NleProject,
  type NleTimelineAppearance,
  type NleTimelineItemBase,
} from "../index.js";
import {
  orderNleTimelineRows,
  resolveEffectiveLockedTracks,
  resolveNleItemAppearance,
  resolveNleTimelineItemCapabilities,
  type NleComponentDefinitions,
  type NleOrderedTimelineRow,
} from "../surface/index.js";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  exactTemporalZero,
  extrapolateTemporalAffineMapPiece,
  isAffineTemporalMapPiece,
  scaleExactTemporalValue,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import type { NleStudioClosableGap, NleStudioDropDestination, NleStudioTimelineDrop, NleStudioTimelineEdit } from "./protocol.js";
import { equalSpeed, materializeSpeedCurve, projectSpeedCurve } from "./speed-curve.js";
import { defaultMediaPlacementTime, studioFramePosition } from "./timeline-time.js";
import { createNestedSourceEndGuard, type NestedSourceEndGuard } from "./trim-planning.js";
import { nleSessionMessage } from "./messages.js";

function overlapsAfterMove(item: NleTimelineItemBase, other: NleTimelineItemBase, delta: ExactTemporalValue): boolean {
  return compareExactTemporalValues(addExactTemporalValues(item.start, delta), nleItemEnd(other)) < 0
    && compareExactTemporalValues(other.start, addExactTemporalValues(nleItemEnd(item), delta)) < 0;
}

type ActiveTimeline = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly lockedTracks: ReadonlySet<string>;
  readonly componentDefinitions?: NleComponentDefinitions;
  readonly locale?: string;
};

function assertRetimeFits(
  composition: NleComposition,
  targets: readonly { readonly track: NleItemBearingTrack; readonly item: NleItem; readonly duration: ExactTemporalValue }[],
  locale?: string,
): void {
  const compare = compareExactTemporalValues;
  const relations = [...composition.picture.transitions, ...composition.audio.crossfades];
  for (const { track, item, duration } of targets) {
    if (compare(duration, item.duration) === 0) continue;
    const newEnd = addExactTemporalValues(item.start, duration);
    for (const relation of relations) {
      if (relation.outgoing === item.id) {
        throw new Error(nleSessionMessage(locale, "retimeBlockedByTransition"));
      }
      if (relation.incoming === item.id) {
        const window = nleTransitionWindow(item.start, relation.duration);
        if (compare(window.end, newEnd) > 0) {
          throw new Error(nleSessionMessage(locale, "retimeBlockedByTransition"));
        }
      }
    }
    if (compare(duration, item.duration) > 0) {
      const collides = track.items.some(other =>
        other.id !== item.id
        && compare(other.start, newEnd) < 0
        && compare(item.start, nleItemEnd(other)) < 0);
      if (collides) {
        throw new Error(nleSessionMessage(locale, "retimeNotEnoughRoom"));
      }
    }
  }
}

export function resolvePictureTransitionCut(
  composition: NleComposition,
  trackId: string,
  at: ExactTemporalValue,
) {
  const track = findNlePictureTrack(composition.picture.tracks, trackId)
    ?? composition.picture.signals?.find(candidate => candidate.id === trackId);
  const cut = track === undefined
    ? undefined
    : nleDirectPictureTransitionCuts(composition, track).find(candidate => compareExactTemporalValues(candidate.at, at) === 0);
  if (cut === undefined) {
    throw new Error(`NLE Studio Transition requires one Picture cut on Track ${trackId} at the selected frame.`);
  }
  return [cut.outgoing, cut.incoming] as const;
}

export function resolveAudioCrossfadeCut(
  composition: NleComposition,
  trackId: string,
  at: ExactTemporalValue,
) {
  const track = composition.audio.tracks.find(candidate => candidate.id === trackId);
  const cut = track === undefined
    ? undefined
    : nleDirectAudioCrossfadeCuts(composition, track).find(candidate => compareExactTemporalValues(candidate.at, at) === 0);
  if (cut === undefined) {
    throw new Error(`NLE Studio Audio Crossfade requires one Audio cut on Track ${trackId} at the selected frame.`);
  }
  return [cut.outgoing, cut.incoming] as const;
}

export function planTimelineTransitionMaterialization(
  context: ActiveTimeline,
  input: Omit<Parameters<typeof createPictureTransitionMaterialization>[1], "composition">,
  preferred: boolean,
): readonly NleCommand[] {
  const { project, composition } = context;
  const index = indexNleComposition(composition);
  const outgoing = index.item(input.outgoing);
  const incoming = index.item(input.incoming);
  if (outgoing === undefined || incoming === undefined) throw new Error("NLE Studio requires both Transition Items.");
  const maximum = nleTransitionMaximumDuration(composition, outgoing.item, incoming.item);
  const duration = preferred && compareExactTemporalValues(input.duration, maximum) > 0 ? maximum : input.duration;
  if (compareExactTemporalValues(duration, exactTemporalZero()) <= 0) {
    throw new Error("NLE Studio Transition requires available time on both sides of the cut.");
  }
  return createPictureTransitionMaterialization(project, { ...input, duration, composition: composition.id }).commands;
}

export function planTimelineCrossfadeMaterialization(
  context: ActiveTimeline,
  input: Omit<Parameters<typeof createAudioCrossfadeMaterialization>[1], "composition">,
  preferred: boolean,
): readonly NleCommand[] {
  const { project, composition } = context;
  const index = indexNleComposition(composition);
  const outgoing = index.item(input.outgoing);
  const incoming = index.item(input.incoming);
  if (outgoing === undefined || incoming === undefined) throw new Error("NLE Studio requires both Audio Crossfade Items.");
  const maximum = nleTransitionMaximumDuration(composition, outgoing.item, incoming.item);
  const duration = preferred && compareExactTemporalValues(input.duration, maximum) > 0 ? maximum : input.duration;
  if (compareExactTemporalValues(duration, exactTemporalZero()) <= 0) {
    throw new Error("NLE Studio Audio Crossfade requires available time on both sides of the cut.");
  }
  return createAudioCrossfadeMaterialization(project, { ...input, duration, composition: composition.id }).commands;
}

export function planFreezeInsertion(
  context: ActiveTimeline,
  source: Extract<NleIndexedItem, { readonly medium: "picture" | "signal" }>,
  hold: NlePictureItem,
): readonly NleCommand[] {
  const { project, composition, lockedTracks } = context;
  const { track, item } = source;
  const at = hold.start;
  const crossing = track.items.find(other => other.id !== item.id && compareExactTemporalValues(other.start, at) < 0
    && compareExactTemporalValues(at, nleItemEnd(other)) < 0);
  if (crossing !== undefined) {
    throw new Error(`NLE Studio Freeze cut crosses Item ${crossing.name ?? crossing.id} on Track ${track.name ?? track.id}.`);
  }
  const splits = compareExactTemporalValues(item.start, at) < 0 ? planTimelineSplits(context, [item.id], at) : [];
  const split = splits[0];
  const sliced = split === undefined ? project : applyNleTransaction(project, { commands: splits });
  const slicedComposition = sliced.compositions.find(entry => entry.id === composition.id)!;
  const slicedTrack = findNlePictureBearingTrack(slicedComposition, track.id)!.track;
  const following = slicedTrack.items.filter(member => compareExactTemporalValues(member.start, at) >= 0);
  const moving = nleLinkedItems(slicedComposition, following.map(member => member.id));
  const fixed = slicedTrack.items.find(member => moving.has(member.id) && compareExactTemporalValues(member.start, at) < 0);
  if (fixed !== undefined) throw new Error(`NLE Studio Freeze cannot move Item ${fixed.name ?? fixed.id} before the cut.`);
  const effectiveLocked = resolveEffectiveLockedTracks(slicedComposition, lockedTracks).effective;
  const locked = flattenNleAllTracks(slicedComposition)
    .find(row => effectiveLocked.has(row.id) && row.items.some(member => moving.has(member.id)));
  if (locked !== undefined) throw new Error(`NLE Studio Freeze would move Items on locked Track ${locked.name ?? locked.id}.`);
  const commands: NleCommand[] = [
    ...splits,
    { kind: "item.move", ids: [...moving], delta: hold.duration },
    { kind: "picture-item.add", track: track.id, item: hold },
  ];
  applyNleTransaction(project, { commands });
  return commands;
}

function timelineScope(composition: NleComposition, tracks: readonly string[]): readonly NleItemBearingTrack[] {
  const ids = new Set(tracks);
  const selected = flattenNleAllTracks(composition).filter(track => ids.has(track.id));
  if (selected.length === 0 || selected.length !== tracks.length) {
    throw new Error(`NLE Studio scoped edit requires distinct Tracks in Composition ${composition.id}.`);
  }
  return selected;
}

function scopedTail(
  { composition }: ActiveTimeline,
  tracks: readonly NleItemBearingTrack[],
  start: ExactTemporalValue,
  boundary: ExactTemporalValue,
  excluded: ReadonlySet<string>,
) {
  const candidates = tracks.flatMap<NleTimelineItemBase>(track => track.items).filter(item => !excluded.has(item.id));
  if (candidates.some(item => compareExactTemporalValues(item.start, boundary) < 0
      && compareExactTemporalValues(start, nleItemEnd(item)) < 0)) {
    throw new Error("NLE Studio scoped edit crosses an Item on the selected Tracks.");
  }
  const next = candidates.filter(item => compareExactTemporalValues(item.start, boundary) >= 0).map(item => item.id);
  const moving = new Set(next);
  for (const linked of nleLinkedItems(composition, next)) {
    if (!moving.has(linked) && !excluded.has(linked)) {
      throw new Error(`NLE Studio scoped edit cannot move linked Item ${linked} within the chosen range and Tracks.`);
    }
  }
  return next;
}

export function planTimelineInsertion(
  context: ActiveTimeline,
  destination: string,
  tracks: readonly string[],
  at: ExactTemporalValue,
  duration: ExactTemporalValue,
) {
  if (!tracks.includes(destination)) throw new Error("NLE Studio insert scope must include its destination Track.");
  const scope = timelineScope(context.composition, tracks);
  const ids = scopedTail(context, scope, at, at, new Set());
  const commands: readonly NleCommand[] = ids.length === 0 ? [] : [{ kind: "item.move", ids, delta: duration }];
  return commands;
}

/** The one source window whose rate the Studio can author directly. */
export function nleRetimeWindow(item: NleItem) {
  if (item.kind !== "present" || (item.source !== "media" && item.source !== "composition")) return undefined;
  const pieces = (item.source === "composition" ? nleVisibleCompositionTime(item) : item.sourceTime).pieces;
  const piece = pieces[0];
  return pieces.length === 1 && piece !== undefined && isAffineTemporalMapPiece(piece)
    && piece.rate.numerator !== 0 && piece.wrap === undefined && compareExactTemporalValues(piece.target.start, exactTemporalZero()) === 0
    && compareExactTemporalValues(piece.target.end, item.duration) === 0 ? piece : undefined;
}

export function timelineCutItems(composition: NleComposition, ids: readonly string[], at: ExactTemporalValue): string[] {
  const selected = new Set(ids);
  const allItems: readonly NleTimelineItemBase[] = [
    ...flattenNlePictureTracks(composition.picture.tracks).flatMap(track => track.items),
    ...flattenNlePictureSpaces(composition.picture.tracks).flatMap(space => space.camera?.items ?? []),
    ...(composition.picture.signals ?? []).flatMap(signal => signal.items),
    ...(composition.picture.rigs ?? []).flatMap(rig => rig.items),
    ...composition.audio.tracks.flatMap(track => track.items),
  ];
  return allItems
    .filter(item => selected.has(item.id)
      && compareExactTemporalValues(item.start, at) < 0 && compareExactTemporalValues(at, nleItemEnd(item)) < 0)
    .map(item => item.id);
}

function planTimelineSplits(context: ActiveTimeline, ids: readonly string[], at: ExactTemporalValue): Extract<NleCommand, { kind: "item.split" }>[] {
  const { project, composition, lockedTracks } = context;
  const effectiveLocked = resolveEffectiveLockedTracks(composition, lockedTracks).effective;
  const available = new Set(resolveNleTimelineItemCapabilities(project, { activeComposition: composition.id, lockedTracks: effectiveLocked })
    .filter(capability => capability.split).map(capability => capability.item));
  const targets = new Set(timelineCutItems(composition, ids, at));
  const index = indexNleComposition(composition);
  const cutSet = new Set(ids.filter(id => targets.has(id)));
  const rightGroupByItem = new Map<string, string>();
  for (const group of composition.groups) {
    const splitMembers = group.items.filter(member => cutSet.has(member));
    if (splitMembers.length >= 2) {
      const rightGroupId = `group-${randomUUID()}`;
      for (const member of splitMembers) rightGroupByItem.set(member, rightGroupId);
    }
  }
  return ids.map(id => {
    if (!targets.has(id)) throw new Error(`NLE Studio split must lie inside Item ${id}.`);
    const standard = index.item(id);
    if (standard === undefined) {
      const control = index.cameraItem(id) ?? index.rigItem(id);
      if (control === undefined) throw new Error(`Unknown NLE Item ${id}.`);
      const trackId = control.medium === "camera" ? control.camera.id : control.rig.id;
      if (effectiveLocked.has(trackId)) throw new Error(`NLE Studio cannot split Item ${id} on a locked Track.`);
      if (!available.has(id)) throw new Error(`NLE Studio cannot split Item ${id}.`);
      const rightGroupId = rightGroupByItem.get(id);
      return {
        kind: "item.split",
        id,
        at,
        rightId: `split-${randomUUID()}`,
        ...(rightGroupId === undefined ? {} : { rightGroupId }),
      };
    }
    const { medium, item, track } = standard;
    if (effectiveLocked.has(track.id)) throw new Error(`NLE Studio cannot split Item ${id} on a locked Track.`);
    if (!available.has(id)) throw new Error(`NLE Studio cannot split Item ${id}.`);
    const blocker = nleSplitTransitionBlocker(composition, item, at);
    if (blocker !== undefined) throw new Error(`NLE Studio split intersects ${medium === "audio" ? "Crossfade" : "Transition"} ${blocker.id} on Item ${id}.`);
    const rightGroupId = rightGroupByItem.get(id);
    return { kind: "item.split", id, at, rightId: `split-${randomUUID()}`,
      ...(rightGroupId === undefined ? {} : { rightGroupId }) };
  });
}

export function planTimelineEdit(context: ActiveTimeline, edit: NleStudioTimelineEdit) {
  const { composition } = context;
  type EditEntry =
    | { readonly medium: "picture" | "signal" | "audio"; readonly track: NleItemBearingTrack; readonly item: NleItem }
    | { readonly medium: "camera" | "rig"; readonly track: NleItemBearingTrack; readonly item: NleTimelineItemBase };
  const entries: readonly EditEntry[] = [
    ...flattenNlePictureTracks(composition.picture.tracks).flatMap(track => track.items.map(item => ({ medium: "picture" as const, track, item }))),
    ...flattenNlePictureSpaces(composition.picture.tracks).flatMap(space =>
      space.camera === undefined ? [] : space.camera.items.map(item => ({ medium: "camera" as const, track: space.camera!, item }))),
    ...(composition.picture.signals ?? []).flatMap(signal => signal.items.map(item => ({ medium: "signal" as const, track: signal, item }))),
    ...(composition.picture.rigs ?? []).flatMap(rig => rig.items.map(item => ({ medium: "rig" as const, track: rig, item }))),
    ...composition.audio.tracks.flatMap(track => track.items.map(item => ({ medium: "audio" as const, track, item }))),
  ];
  const selection = (ids: readonly string[]) => {
    const selected = new Set(ids);
    const found = entries.filter(({ item }) => selected.has(item.id));
    if (found.length === 0 || found.length !== selected.size) {
      throw new Error(`NLE Studio edit requires existing Items in Composition ${composition.id}.`);
    }
    return found;
  };
  const standardSelection = (ids: readonly string[]): readonly Extract<EditEntry, { readonly medium: "picture" | "signal" | "audio" }>[] => {
    const found = selection(ids);
    return found.map(entry => {
      if (entry.medium !== "picture" && entry.medium !== "signal" && entry.medium !== "audio") {
        throw new Error(`NLE Item ${entry.item.id} does not support ${edit.kind}.`);
      }
      return entry;
    });
  };
  const compare = compareExactTemporalValues;
  const commands: NleCommand[] = [];
  let count = 0;
  const remove = (ids: ReadonlySet<string>) => {
    for (const relation of composition.picture.transitions) {
      if (ids.has(relation.outgoing) || ids.has(relation.incoming)) {
        commands.push({ kind: "picture-transition.remove", id: relation.id });
      }
    }
    for (const relation of composition.audio.crossfades) {
      if (ids.has(relation.outgoing) || ids.has(relation.incoming)) {
        commands.push({ kind: "audio-crossfade.remove", id: relation.id });
      }
    }
    commands.push({ kind: "item.remove", ids: [...ids] });
    count = ids.size;
  };
  const effectiveLocked = resolveEffectiveLockedTracks(composition, context.lockedTracks).effective;
  const close = (tracks: readonly NleItemBearingTrack[], start: ExactTemporalValue, end: ExactTemporalValue, removed = new Set<string>()) => {
    const lockedTrack = tracks.find(track => effectiveLocked.has(track.id));
    if (lockedTrack !== undefined) {
      throw new Error(`NLE Studio scoped edit includes locked Track ${lockedTrack.name ?? lockedTrack.id}.`);
    }
    const next = scopedTail(context, tracks, start, end, removed);
    if (next.length > 0) {
      const movedLocked = entries.find(entry => next.includes(entry.item.id) && effectiveLocked.has(entry.track.id));
      if (movedLocked !== undefined) {
        throw new Error(`NLE Studio scoped edit cannot move Item ${movedLocked.item.id} on locked Track ${movedLocked.track.name ?? movedLocked.track.id}.`);
      }
      commands.push({ kind: "item.move", ids: next, delta: subtractExactTemporalValues(start, end) });
    }
    return next.length;
  };
  switch (edit.kind) {
    case "timeline.trim": {
      const at = edit.at;
      for (const { item } of selection(edit.items)) {
        const edge = edit.edge === "start" ? item.start : nleItemEnd(item);
        if (compare(edge, at) !== 0) {
          commands.push({ kind: "item.trim", id: item.id, edge: edit.edge, at });
          count += 1;
        }
      }
      break;
    }
    case "timeline.slip": {
      const { item } = standardSelection([edit.item])[0]!;
      if (item.kind !== "present" || (item.source !== "media" && item.source !== "composition")) {
        throw new Error(`NLE Item ${item.id} requires Media or a Composition for slip.`);
      }
      if (compare(edit.delta, exactTemporalZero()) !== 0) {
        commands.push({ kind: "item.slip", id: item.id, delta: edit.delta });
        count = 1;
      }
      break;
    }
    case "timeline.retime": {
      const anchor = standardSelection([edit.item])[0]!;
      const anchorPiece = nleRetimeWindow(anchor.item);
      if (anchor.item.kind !== "present" || anchorPiece === undefined) {
        throw new Error(`NLE Item ${anchor.item.id} retime requires one affine source window on a Media or Composition Present.`);
      }
      if (anchor.medium === "audio" && edit.rate.numerator <= 0) {
        throw new Error(`NLE Item ${anchor.item.id} Audio retime requires a positive rate.`);
      }
      if (edit.rate.numerator === 0) throw new Error("NLE Studio speed rate must be nonzero.");
      if (equalSpeed(anchorPiece.rate, edit.rate)) break;
      const targets = [anchor];
      for (const mateId of nleLinkedItems(composition, [anchor.item.id])) {
        if (mateId === anchor.item.id) continue;
        const mate = entries.find(entry => entry.item.id === mateId);
        if (mate === undefined || (mate.medium !== "picture" && mate.medium !== "signal" && mate.medium !== "audio")) continue;
        if (effectiveLocked.has(mate.track.id)) continue;
        if (mate.medium === "audio" && edit.rate.numerator <= 0) continue;
        if (compare(mate.item.start, anchor.item.start) !== 0
          || compare(mate.item.duration, anchor.item.duration) !== 0) continue;
        const matePiece = nleRetimeWindow(mate.item);
        if (mate.item.kind !== "present" || matePiece === undefined) continue;
        if (!equalSpeed(matePiece.rate, anchorPiece.rate)) continue;
        targets.push(mate);
      }
      const plannedTargets: { readonly track: NleItemBearingTrack; readonly item: NleItem; readonly duration: ExactTemporalValue; readonly piece: NonNullable<ReturnType<typeof nleRetimeWindow>> }[] = [];
      for (const { track, item } of targets) {
        const piece = nleRetimeWindow(item)!;
        const sourceLength = scaleExactTemporalValue(item.duration, {
          numerator: Math.abs(piece.rate.numerator), denominator: piece.rate.denominator,
        });
        const duration = scaleExactTemporalValue(sourceLength, {
          numerator: edit.rate.denominator, denominator: Math.abs(edit.rate.numerator),
        });
        if (compare(duration, exactTemporalZero()) <= 0) {
          throw new Error(`NLE Item ${item.id} speed must keep a positive duration.`);
        }
        plannedTargets.push({ track, item, duration, piece });
      }
      assertRetimeFits(composition, plannedTargets, context.locale);
      for (const { item, duration, piece } of plannedTargets) {
        const sourceAnchor = Math.sign(piece.rate.numerator) === Math.sign(edit.rate.numerator)
          ? piece.sourceAtStart : extrapolateTemporalAffineMapPiece(piece, item.duration);
        const nextTime = nleLinearTimeMapping(duration, sourceAnchor, edit.rate);
        commands.push({
          kind: "item.retime",
          id: item.id,
          duration,
          time: item.kind === "present" && item.sourceTime.posterize !== undefined
            ? { ...nextTime, posterize: structuredClone(item.sourceTime.posterize) }
            : nextTime,
        });
      }
      count = targets.length;
      break;
    }
    case "timeline.speed-curve": {
      const anchor = standardSelection([edit.item])[0]!;
      const anchorCurve = projectSpeedCurve(anchor.item);
      if (anchorCurve === undefined) throw new Error(`NLE Item ${anchor.item.id} requires continuous forward Media or Composition time for a speed curve.`);
      const first = edit.points[0], last = edit.points.at(-1);
      if (first === undefined || last === undefined || compare(first.source, anchorCurve.points[0]!.source) !== 0
          || compare(last.source, anchorCurve.points.at(-1)!.source) !== 0) {
        throw new Error(`NLE Item ${anchor.item.id} speed curve must preserve both source edges.`);
      }
      if (edit.points.length === anchorCurve.points.length && edit.points.every((point, index) => {
        const current = anchorCurve.points[index]!;
        return compare(point.source, current.source) === 0 && equalSpeed(point.rate, current.rate);
      })) break;
      const resized = materializeSpeedCurve(edit.points);
      if (compare(resized.duration, exactTemporalZero()) <= 0) throw new Error(`NLE Item ${anchor.item.id} speed must keep a positive duration.`);
      const targets = [anchor];
      for (const mateId of nleLinkedItems(composition, [anchor.item.id])) {
        if (mateId === anchor.item.id) continue;
        const mate = entries.find(entry => entry.item.id === mateId);
        if (mate === undefined || (mate.medium !== "picture" && mate.medium !== "signal" && mate.medium !== "audio")) continue;
        if (effectiveLocked.has(mate.track.id)) continue;
        if (compare(mate.item.start, anchor.item.start) !== 0
          || compare(mate.item.duration, anchor.item.duration) !== 0) continue;
        const mateCurve = projectSpeedCurve(mate.item);
        if (mateCurve === undefined) continue;
        if (compare(mateCurve.points[0]!.source, anchorCurve.points[0]!.source) !== 0
          || compare(mateCurve.points.at(-1)!.source, anchorCurve.points.at(-1)!.source) !== 0) continue;
        targets.push(mate);
      }
      assertRetimeFits(
        composition,
        targets.map(({ track, item }) => ({ track, item, duration: resized.duration })),
        context.locale,
      );
      for (const { item } of targets) {
        const posterize = item.kind === "present" ? item.sourceTime.posterize : undefined;
        const nextTime = posterize === undefined
          ? structuredClone(resized.time)
          : { ...structuredClone(resized.time), posterize: structuredClone(posterize) };
        commands.push({ kind: "item.retime", id: item.id, duration: structuredClone(resized.duration), time: nextTime });
      }
      count = targets.length;
      break;
    }
    case "timeline.roll": {
      const items = selection([edit.left, edit.right]);
      const left = items.find(({ item }) => item.id === edit.left)!;
      const right = items.find(({ item }) => item.id === edit.right)!;
      if (left.item.id === right.item.id || left.track.id !== right.track.id
          || compare(nleItemEnd(left.item), right.item.start) !== 0) {
        throw new Error("NLE Studio roll requires two Items at a direct cut on one Track.");
      }
      const at = edit.at;
      if (compare(at, right.item.start) !== 0) {
        commands.push({ kind: "item.roll", left: edit.left, right: edit.right, at });
        count = 2;
      }
      break;
    }
    case "timeline.ripple-trim": {
      const { track, item } = selection([edit.item])[0]!;
      const tracks = timelineScope(composition, edit.tracks);
      const trackIds = new Set(tracks.map(entry => entry.id));
      if (!trackIds.has(track.id)) throw new Error("NLE Studio ripple trim scope must include its Item's Track.");
      const at = edit.at;
      const end = nleItemEnd(item);
      if (compare(at, end) === 0) break;
      const next = scopedTail(context, tracks, compare(at, end) < 0 ? at : end, end, new Set([item.id]));
      commands.push({ kind: "item.ripple-trim", id: item.id, edge: "end", at, scope: next });
      count = next.length + 1;
      break;
    }
    case "timeline.split": {
      commands.push(...planTimelineSplits(context, selection(edit.items).map(({ item }) => item.id), edit.at));
      count = commands.length;
      break;
    }
    case "timeline.remove": {
      const index = indexNleComposition(composition);
      const uniqueIds = new Set(edit.items);
      if (uniqueIds.size === 0 || uniqueIds.size !== edit.items.length) {
        throw new Error(`NLE Studio edit requires distinct existing Items in Composition ${composition.id}.`);
      }
      for (const id of uniqueIds) {
        if (index.item(id) === undefined && index.rigItem(id) === undefined && index.cameraItem(id) === undefined) {
          throw new Error(`NLE Studio edit requires existing Items in Composition ${composition.id}.`);
        }
      }
      remove(uniqueIds);
      break;
    }
    case "timeline.ripple-remove": {
      const tracks = timelineScope(composition, edit.tracks);
      const trackIds = new Set(tracks.map(entry => entry.id));
      const selected = selection(edit.items).sort((left, right) => compare(left.item.start, right.item.start));
      if (selected.some(({ track }) => !trackIds.has(track.id))) {
        throw new Error("NLE Studio ripple removal requires the Tracks of all selected Items.");
      }
      const start = selected[0]!.item.start;
      let end = nleItemEnd(selected[0]!.item);
      for (const { item } of selected.slice(1)) {
        if (compare(item.start, end) > 0) throw new Error("NLE Studio ripple removal requires a continuous range.");
        if (compare(nleItemEnd(item), end) > 0) end = nleItemEnd(item);
      }
      const removed = new Set(selected.map(({ item }) => item.id));
      remove(removed);
      close(tracks, start, end, removed);
      break;
    }
    case "timeline.close-gap": {
      const tracks = timelineScope(composition, edit.tracks);
      const trackIds = new Set(tracks.map(entry => entry.id));
      const at = edit.at;
      let start = exactTemporalZero();
      let end: ExactTemporalValue | undefined;
      for (const { track, item } of entries) {
        if (!trackIds.has(track.id)) continue;
        const itemEnd = nleItemEnd(item);
        if (compare(itemEnd, at) <= 0) {
          if (compare(itemEnd, start) > 0) start = itemEnd;
        } else if (compare(item.start, at) <= 0) {
          throw new Error("NLE Studio playhead must lie in a gap on the chosen Tracks.");
        } else if (end === undefined || compare(item.start, end) < 0) {
          end = item.start;
        }
      }
      if (end === undefined) throw new Error("NLE Studio gap requires a following Item on the chosen Tracks.");
      count = close(tracks, start, end);
      break;
    }
  }
  return { commands, count };
}

/**
 * Single-owner projection of all single-track gaps eligible for `timeline.close-gap`.
 *
 * Semantically identical to running `planTimelineEdit(..., "timeline.close-gap")` +
 * `applyNleTransaction(project, { commands })` per gap on a valid `NleProject`, but evaluates in
 * O(items) without cloning or re-validating the entire project per gap:
 * - A single-track close-gap shifts a suffix `sorted[i..n-1]` left by `gapStart - gapEnd`, which
 *   always keeps `start >= 0`, preserves intra-track disjointness, and preserves cut-window
 *   transitions/crossfades (none can span a strict gap).
 * - The only constraints that can reject it are:
 *   1. `scopedTail` / `assertCompleteGroupMove`: any linked group partially overlapping `sorted[i..n-1]`
 *      (including any group with a member on another track).
 *   2. Nested composition `sourceEnd`: verified via the shared `NestedSourceEndGuard`.
 */
export function projectClosableGaps(
  context: ActiveTimeline,
  rate: TemporalRate,
  nestedSourceEnd?: NestedSourceEndGuard,
): Record<string, readonly NleStudioClosableGap[]> {
  const { project, composition } = context;
  const effectiveLocked = resolveEffectiveLockedTracks(composition, context.lockedTracks).effective;

  const itemTrackId = new Map<string, string>();
  const allTracks = flattenNleAllTracks(composition);
  for (const track of allTracks) {
    for (const item of track.items) itemTrackId.set(item.id, track.id);
  }
  const groupMembersByItem = new Map<string, readonly string[]>();
  for (const group of composition.groups) {
    for (const id of group.items) groupMembersByItem.set(id, group.items);
  }

  const guard = nestedSourceEnd ?? createNestedSourceEndGuard(project, composition);
  const closableGaps: Record<string, readonly NleStudioClosableGap[]> = {};
  for (const track of allTracks) {
    if (effectiveLocked.has(track.id) || track.items.length === 0) continue;
    const sorted = [...track.items].sort((left, right) => compareExactTemporalValues(left.start, right.start));
    const n = sorted.length;
    const indexById = new Map<string, number>();
    for (let i = 0; i < n; i += 1) indexById.set(sorted[i]!.id, i);

    const minRequiredIndex = new Int32Array(n);
    let runningMin = n;
    for (let i = n - 1; i >= 0; i -= 1) {
      const members = groupMembersByItem.get(sorted[i]!.id);
      if (members !== undefined) {
        for (const member of members) {
          if (itemTrackId.get(member) !== track.id) {
            runningMin = -1;
            break;
          }
          const memberIdx = indexById.get(member)!;
          if (memberIdx < runningMin) runningMin = memberIdx;
        }
      }
      minRequiredIndex[i] = runningMin;
    }

    const isSoleTopSourceTrack = guard.isSoleSourceEndTrack(track.id);
    let prefixSourceEnd: ExactTemporalValue[] | undefined;
    let suffixSourceEnd: ExactTemporalValue[] | undefined;
    if (isSoleTopSourceTrack) {
      prefixSourceEnd = new Array<ExactTemporalValue>(n);
      suffixSourceEnd = new Array<ExactTemporalValue>(n);
      let pre = exactTemporalZero();
      for (let i = 0; i < n; i += 1) {
        prefixSourceEnd[i] = pre;
        const item = sorted[i]!;
        if (item.kind !== "adjust") {
          const end = nleItemEnd(item);
          if (compareExactTemporalValues(end, pre) > 0) pre = end;
        }
      }
      let suf = exactTemporalZero();
      for (let i = n - 1; i >= 0; i -= 1) {
        const item = sorted[i]!;
        if (item.kind !== "adjust") {
          const end = nleItemEnd(item);
          if (compareExactTemporalValues(end, suf) > 0) suf = end;
        }
        suffixSourceEnd[i] = suf;
      }
    }

    let cursor = exactTemporalZero();
    const verified: NleStudioClosableGap[] = [];
    for (let i = 0; i < n; i += 1) {
      const item = sorted[i]!;
      if (compareExactTemporalValues(cursor, item.start) < 0) {
        let allowed = minRequiredIndex[i]! >= i;
        if (allowed && isSoleTopSourceTrack && prefixSourceEnd !== undefined && suffixSourceEnd !== undefined) {
          const sufMax = suffixSourceEnd[i]!;
          const shiftedSufMax = compareExactTemporalValues(sufMax, exactTemporalZero()) > 0
            ? addExactTemporalValues(sufMax, subtractExactTemporalValues(cursor, item.start))
            : exactTemporalZero();
          const preMax = prefixSourceEnd[i]!;
          const newTrackEnd = compareExactTemporalValues(preMax, shiftedSufMax) >= 0 ? preMax : shiftedSufMax;
          allowed = guard.acceptsTrackEnd(newTrackEnd);
        }
        if (allowed) {
          verified.push({
            startFrame: studioFramePosition(cursor, rate),
            endFrame: studioFramePosition(item.start, rate),
            at: structuredClone(cursor),
          });
        }
      }
      const itemEnd = nleItemEnd(item);
      if (compareExactTemporalValues(itemEnd, cursor) > 0) cursor = itemEnd;
    }
    if (verified.length > 0) closableGaps[track.id] = verified;
  }
  return closableGaps;
}

function isTrackInsidePictureSpace(composition: NleComposition, trackId: string): boolean {
  return flattenNlePictureSpaces(composition.picture.tracks).some(space =>
    space.tracks.some(track => track.id === trackId));
}

type PictureGapInsertion = {
  readonly parentStack?: string;
  readonly parentSpace?: string;
  readonly before?: string;
};

function resolvePictureGapInsertion(
  composition: NleComposition,
  rows: readonly NleOrderedTimelineRow[],
  beforeRowId: string | undefined,
): PictureGapInsertion {
  const pictureRows = rows.filter(row => row.zone === "picture");
  if (pictureRows.length === 0) return {};
  let gapIndex = pictureRows.length;
  if (beforeRowId !== undefined) {
    const rawIndex = rows.findIndex(row => row.id === beforeRowId);
    if (rawIndex < 0) throw new Error(`Unknown NLE Studio drop boundary ${beforeRowId}.`);
    gapIndex = rows.slice(0, rawIndex).filter(row => row.zone === "picture").length;
  }
  if (gapIndex === 0) return {};
  if (gapIndex >= pictureRows.length) {
    const first = composition.picture.tracks[0];
    return first === undefined ? {} : { before: first.id };
  }
  const above = pictureRows[gapIndex - 1]!;
  const below = pictureRows[gapIndex]!;
  if (above.kind === "stack-open") return { parentStack: above.stack.id };
  if (above.kind === "space-open") return { parentSpace: above.space.id };
  if (above.kind === "camera") return { parentSpace: above.space.id };
  if (below.kind === "stack-close") {
    const first = below.stack.tracks[0];
    return { parentStack: below.stack.id, ...(first === undefined ? {} : { before: first.id }) };
  }
  if (below.kind === "space-close") {
    const first = below.space.tracks[0];
    return { parentSpace: below.space.id, ...(first === undefined ? {} : { before: first.id }) };
  }
  const aboveLayerId = above.kind === "picture"
    ? above.track.id
    : "stack" in above
      ? above.stack.id
      : above.space.id;
  const parent = above.parentContainer;
  return {
    ...(parent?.kind === "stack" ? { parentStack: parent.id } : {}),
    ...(parent?.kind === "space" ? { parentSpace: parent.id } : {}),
    before: aboveLayerId,
  };
}

function resolveAudioGapBefore(
  rows: readonly NleOrderedTimelineRow[],
  beforeRowId: string | undefined,
): string | undefined {
  const audioRows = rows.filter((row): row is Extract<NleOrderedTimelineRow, { readonly kind: "audio" }> => row.kind === "audio");
  if (audioRows.length === 0 || beforeRowId === undefined) return undefined;
  const rawIndex = rows.findIndex(row => row.id === beforeRowId);
  if (rawIndex < 0) throw new Error(`Unknown NLE Studio drop boundary ${beforeRowId}.`);
  const audioIndex = rows.slice(0, rawIndex).filter(row => row.kind === "audio").length;
  return audioRows[audioIndex]?.track.id;
}

export function allocateTimelinePlacement(context: ActiveTimeline, input: ({
  readonly medium: "picture";
  /** Preferred visual archetype when auto-selecting an existing Track (`target === undefined`). */
  readonly appearance?: NleTimelineAppearance;
  readonly adjust?: boolean;
} | {
  readonly medium: "audio";
}) & {
  readonly target: NleStudioDropDestination | undefined;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
}) {
  const { project, composition, lockedTracks, componentDefinitions } = context;
  const effectiveLocked = resolveEffectiveLockedTracks(composition, lockedTracks).effective;
  const { medium, start, duration, target } = input;
  let audioBefore: string | undefined;
  let pictureInsertion: PictureGapInsertion = {};
  if (target !== undefined && "gap" in target) {
    const rows = orderNleTimelineRows(composition);
    if (medium === "audio") {
      audioBefore = resolveAudioGapBefore(rows, target.before);
    } else {
      pictureInsertion = resolvePictureGapInsertion(composition, rows, target.before);
      if (input.adjust && pictureInsertion.parentSpace !== undefined) {
        throw new Error(`NLE Picture Space ${pictureInsertion.parentSpace} cannot contain Adjust Items.`);
      }
      const parentId = pictureInsertion.parentStack ?? pictureInsertion.parentSpace;
      if (parentId !== undefined && effectiveLocked.has(parentId)) {
        throw new Error(`NLE Container ${parentId} is locked.`);
      }
    }
  }
  const locked = (track: { readonly id: string }) => effectiveLocked.has(track.id);
  const end = addExactTemporalValues(start, duration);
  const hasSpace = (track: { readonly items: readonly NleTimelineItemBase[] }) => track.items.every(item =>
    compareExactTemporalValues(end, item.start) <= 0 || compareExactTemporalValues(nleItemEnd(item), start) <= 0);

  if (input.medium === "audio") {
    const tracks = composition.audio.tracks;
    let selected: NleAudioTrack | undefined;
    if (target !== undefined && "track" in target) {
      selected = tracks.find(track => track.id === target.track);
      if (selected === undefined) throw new Error(`NLE Studio placement requires an audio Track in ${composition.id}.`);
      if (locked(selected)) throw new Error(`NLE Studio placement Track ${target.track} is locked.`);
    } else if (target === undefined) {
      selected = tracks.find(track => !locked(track) && hasSpace(track));
    }
    if (selected !== undefined) return { project, track: selected.id, commands: [] as readonly NleCommand[] };
    const track = makeAudioTrack();
    const commands: readonly NleCommand[] = [
      { kind: "audio-track.add", composition: composition.id, track, ...(audioBefore === undefined ? {} : { before: audioBefore }) },
    ];
    return { project: applyNleTransaction(project, { commands }), track: track.id, commands };
  }

  const tracks = flattenNlePictureTracks(composition.picture.tracks);
  let selected: NlePictureTrack | { readonly id: string; readonly items: readonly NlePictureItem[] } | undefined;
  if (target !== undefined && "track" in target) {
    const pictureTrack = tracks.find(track => track.id === target.track);
    const signalTrack = pictureTrack === undefined
      ? (composition.picture.signals ?? []).find(signal => signal.id === target.track)
      : undefined;
    selected = pictureTrack ?? signalTrack;
    if (selected === undefined) throw new Error(`NLE Studio placement requires a picture Track in ${composition.id}.`);
    if (locked(selected)) throw new Error(`NLE Studio placement Track ${target.track} is locked.`);
    if (input.adjust && signalTrack !== undefined) {
      throw new Error(`NLE Signal Track ${signalTrack.id} cannot contain Adjust Items.`);
    }
    const expectedKind = input.adjust ? "adjust" : "present";
    if (selected.items.some(item => item.kind !== expectedKind)) {
      throw new Error(`NLE Picture Track ${selected.id} cannot mix Present and Adjust Items.`);
    }
    if (input.adjust && isTrackInsidePictureSpace(composition, selected.id)) {
      throw new Error(`NLE Picture Track ${selected.id} is inside a 3D Space and cannot contain Adjust Items.`);
    }
  } else if (target === undefined) {
    if (input.adjust) {
      const topLayer = composition.picture.tracks.at(-1);
      if (topLayer !== undefined && isNlePictureTrack(topLayer)
        && !locked(topLayer) && hasSpace(topLayer)
        && topLayer.items.every(item => item.kind === "adjust")) {
        selected = topLayer;
      }
    } else {
      const preferred = input.appearance ?? "card";
      const topTracks = composition.picture.tracks.filter(isNlePictureTrack);
      const presentCandidates = [...topTracks].reverse().filter(track =>
        !locked(track) && hasSpace(track) && track.items.every(item => item.kind === "present"));
      selected = presentCandidates.find(track =>
        track.items.length > 0
        && track.items.every(item => resolveNleItemAppearance(item, componentDefinitions) === preferred))
        ?? presentCandidates.find(track => track.items.length === 0);
    }
  }
  if (selected !== undefined) return { project, track: selected.id, commands: [] as readonly NleCommand[] };
  const track = makePictureTrack();
  const commands: readonly NleCommand[] = [
    {
      kind: "picture-track.add",
      composition: composition.id,
      ...(pictureInsertion.parentStack === undefined ? {} : { parentStack: pictureInsertion.parentStack }),
      ...(pictureInsertion.parentSpace === undefined ? {} : { parentSpace: pictureInsertion.parentSpace }),
      track,
      ...(pictureInsertion.before === undefined ? {} : { before: pictureInsertion.before }),
    },
  ];
  return { project: applyNleTransaction(project, { commands }), track: track.id, commands };
}

function makePictureTrack(): NlePictureTrack {
  return { kind: "picture", id: `track-${randomUUID()}`, enabled: true, items: [] };
}

function makeAudioTrack(): NleAudioTrack {
  return { kind: "audio", id: `track-${randomUUID()}`, enabled: true, items: [] };
}

type MediaPlacementSource = Pick<Parameters<typeof createMediaAssetMaterialization>[1], "asset" | "interpretation">;

export function defaultMediaPlacementDuration(project: NleProject, interpretation: MediaPlacementSource["interpretation"]) {
  return interpretation.domain?.duration ?? defaultMediaPlacementTime(project.editRate);
}

export function planMediaOnNewTracks(project: NleProject, composition: NleComposition,
  media: readonly MediaPlacementSource[], start: ExactTemporalValue) {
  if (media.length === 0) throw new Error("NLE Studio placement requires at least one Media Asset.");
  const needsPicture = media.some(({ interpretation }) => interpretation.picture !== undefined);
  const needsAudio = media.some(({ interpretation }) => interpretation.audio !== undefined);
  const commands: NleCommand[] = [];
  let pictureTrack: string | undefined;
  let audioTrack: string | undefined;
  if (needsPicture) {
    const track = makePictureTrack();
    commands.push({ kind: "picture-track.add", composition: composition.id, track });
    pictureTrack = track.id;
  }
  if (needsAudio) {
    const track = makeAudioTrack();
    commands.push({ kind: "audio-track.add", composition: composition.id, track });
    audioTrack = track.id;
  }
  const withTracks = applyNleTransaction(project, { commands });
  let nextPicture = start;
  let nextAudio = start;
  const items: string[] = [];
  for (const source of media) {
    const duration = defaultMediaPlacementDuration(project, source.interpretation);
    const hasPicture = source.interpretation.picture !== undefined;
    const hasAudio = source.interpretation.audio !== undefined;
    const at = hasPicture && hasAudio
      ? (compareExactTemporalValues(nextPicture, nextAudio) >= 0 ? nextPicture : nextAudio)
      : hasPicture ? nextPicture : nextAudio;
    const end = addExactTemporalValues(at, duration);
    let pictureId: string | undefined;
    let audioId: string | undefined;
    if (hasPicture) {
      pictureId = `media-${randomUUID()}`;
      commands.push(...createMediaAssetMaterialization(withTracks, {
        ...source, itemId: pictureId, track: pictureTrack!, at, duration,
      }).commands);
      items.push(pictureId);
      nextPicture = end;
    }
    if (hasAudio) {
      audioId = `media-${randomUUID()}`;
      commands.push(...createMediaAssetMaterialization(withTracks, {
        ...source, itemId: audioId, track: audioTrack!, at, duration,
      }).commands);
      items.push(audioId);
      nextAudio = end;
    }
    if (pictureId !== undefined && audioId !== undefined) {
      commands.push({
        kind: "group.add",
        composition: composition.id,
        group: { id: `group-${randomUUID()}`, items: [pictureId, audioId] },
      });
    }
  }
  return { commands, item: items[0]!, count: items.length };
}

export function planMediaDropPlacement(context: ActiveTimeline, target: NleStudioDropDestination,
  medium: "picture" | "audio", start: ExactTemporalValue, duration: ExactTemporalValue, locale?: string) {
  const placement = medium === "picture"
    ? allocateTimelinePlacement(context, { medium: "picture", appearance: "card", target, start, duration })
    : allocateTimelinePlacement(context, { medium: "audio", target, start, duration });
  if ("gap" in target) return { ...placement, shifted: [] as readonly string[] };
  const track = medium === "picture"
    ? (findNlePictureTrack(context.composition.picture.tracks, target.track)
        ?? (context.composition.picture.signals ?? []).find(entry => entry.id === target.track))!
    : context.composition.audio.tracks.find(entry => entry.id === target.track)!;
  const compare = compareExactTemporalValues;
  const end = addExactTemporalValues(start, duration);
  const occupied = track.items.some(item => compare(item.start, end) < 0 && compare(start, nleItemEnd(item)) < 0);
  const insert = medium === "picture" && track.items.some(item => compare(item.start, start) === 0);
  if (insert) {
    const commands = planTimelineInsertion(context, track.id, [track.id], start, duration);
    const shifted = commands.flatMap(command => command.kind === "item.move" ? command.ids : []);
    return { ...placement, commands, shifted };
  }
  if (occupied) throw new Error(nleSessionMessage(locale, "dropNotEnoughRoom"));
  return { ...placement, shifted: [] as readonly string[] };
}

export function planTimelineTrackReorder(composition: NleComposition, lockedTracks: ReadonlySet<string>, track: string,
  before: string | undefined): readonly NleCommand[] {
  const effectiveLocked = resolveEffectiveLockedTracks(composition, lockedTracks).effective;
  const rows = orderNleTimelineRows(composition);
  const moved = rows.find(row => row.id === track);
  if (moved === undefined) throw new Error(`NLE Studio cannot reorder unknown Track ${track}.`);
  if (moved.kind === "stack-close" || moved.kind === "space-close" || moved.kind === "camera") {
    throw new Error(`NLE Studio cannot reorder ${moved.kind} row ${track}.`);
  }
  if (effectiveLocked.has(track)) throw new Error(`NLE Studio cannot reorder locked Track ${track}.`);

  const planAuthoredReorder = (
    ids: readonly string[],
    makeMove: (beforeId?: string) => NleCommand,
  ): readonly NleCommand[] => {
    const currentIndex = ids.indexOf(track);
    if (currentIndex < 0) return [];
    const remaining = ids.filter(id => id !== track);
    const targetIndex = before === undefined ? remaining.length : remaining.indexOf(before);
    if (targetIndex < 0) throw new Error(`NLE Studio reorder targets unknown sibling ${before}.`);
    if (targetIndex === currentIndex) return [];
    const nextBefore = remaining[targetIndex];
    return [makeMove(nextBefore)];
  };

  if (moved.kind === "audio") {
    return planAuthoredReorder(
      composition.audio.tracks.map(entry => entry.id),
      beforeId => ({ kind: "audio-track.move", id: track, ...(beforeId === undefined ? {} : { before: beforeId }) }),
    );
  }
  if (moved.kind === "signal") {
    return planAuthoredReorder(
      (composition.picture.signals ?? []).map(entry => entry.id),
      beforeId => ({ kind: "picture-signal.move", id: track, ...(beforeId === undefined ? {} : { before: beforeId }) }),
    );
  }
  if (moved.kind === "rig") {
    return planAuthoredReorder(
      (composition.picture.rigs ?? []).map(entry => entry.id),
      beforeId => ({ kind: "picture-rig.move", id: track, ...(beforeId === undefined ? {} : { before: beforeId }) }),
    );
  }
  // Picture layer (`picture`, `stack-open`, `space-open`): reorder strictly within its direct parent sibling array.
  const parent = moved.parentContainer;
  const siblings: readonly NlePictureLayer[] = parent === undefined
    ? composition.picture.tracks
    : parent.kind === "stack"
      ? (findNlePictureStack(composition.picture.tracks, parent.id)?.tracks ?? [])
      : (findNlePictureSpace(composition.picture.tracks, parent.id)?.tracks ?? []);
  const visualIds = [...siblings].reverse().map(layer => layer.id);
  const currentVisual = visualIds.indexOf(track);
  if (currentVisual < 0) return [];
  const remainingVisual = visualIds.filter(id => id !== track);
  const targetVisual = before === undefined ? remainingVisual.length : remainingVisual.indexOf(before);
  if (targetVisual < 0) throw new Error(`NLE Studio reorder targets unknown sibling ${before}.`);
  if (targetVisual === currentVisual) return [];
  // Visual top-to-bottom is reverse of bottom-to-top SVML: sitting visually after `remainingVisual[targetVisual - 1]` means SVML `before` it.
  const svmlBefore = targetVisual === 0 ? undefined : remainingVisual[targetVisual - 1];
  const kind = moved.kind === "stack-open"
    ? "picture-stack.move"
    : moved.kind === "space-open"
      ? "picture-space.move"
      : "picture-track.move";
  return [{ kind, id: track, ...(svmlBefore === undefined ? {} : { before: svmlBefore }) }];
}

type ItemBearingRow = Extract<NleOrderedTimelineRow, { readonly kind: "picture" | "signal" | "camera" | "rig" | "audio" }>;

function rowItems(row: ItemBearingRow): readonly NleTimelineItemBase[] {
  switch (row.kind) {
    case "picture": return row.track.items;
    case "signal": return row.signal.items;
    case "camera": return row.camera.items;
    case "rig": return row.rig.items;
    case "audio": return row.track.items;
  }
}

function compatibleLane(
  composition: NleComposition,
  candidate: NleOrderedTimelineRow,
  source: ItemBearingRow,
  movingMembers: readonly NleTimelineItemBase[],
  movingIds: ReadonlySet<string>,
  transitionEndpoints: ReadonlySet<string>,
): candidate is ItemBearingRow {
  if (candidate.id === source.id) return true;
  if (candidate.kind === "stack-open" || candidate.kind === "stack-close"
    || candidate.kind === "space-open" || candidate.kind === "space-close") return false;
  if (source.kind === "camera") return false;
  if (source.kind === "rig") return candidate.kind === "rig";
  if (source.kind === "audio") return candidate.kind === "audio";
  if (candidate.kind !== "picture" && candidate.kind !== "signal") return false;
  const movingKinds = new Set((movingMembers as readonly NlePictureItem[]).map(item => item.kind));
  if (movingKinds.size !== 1) return false;
  const [kind] = movingKinds;
  const inSpace = candidate.kind === "picture" && isTrackInsidePictureSpace(composition, candidate.track.id);
  if (kind === "adjust" && (candidate.kind === "signal" || inSpace)) {
    return false;
  }
  if (inSpace && movingMembers.some(item => transitionEndpoints.has(item.id))) {
    return false;
  }
  const existing = candidate.kind === "picture" ? candidate.track.items : candidate.signal.items;
  return existing.every(other => movingIds.has(other.id) || other.kind === kind);
}

function zoneBounds(rows: readonly NleOrderedTimelineRow[], zone: "picture" | "offscreen" | "audio"): readonly [number, number] {
  const first = rows.findIndex(row => row.zone === zone);
  if (first >= 0) {
    let last = first;
    while (last + 1 < rows.length && rows[last + 1]!.zone === zone) last += 1;
    return [first, last + 1];
  }
  if (zone === "picture") return [0, 0];
  if (zone === "audio") return [rows.length, rows.length];
  const firstAudio = rows.findIndex(row => row.zone === "audio");
  const pos = firstAudio < 0 ? rows.length : firstAudio;
  return [pos, pos];
}

function resolveSignalGapBefore(
  rows: readonly NleOrderedTimelineRow[],
  beforeRowId: string | undefined,
): string | undefined {
  const signalRows = rows.filter((row): row is Extract<NleOrderedTimelineRow, { readonly kind: "signal" }> => row.kind === "signal");
  if (signalRows.length === 0 || beforeRowId === undefined) return undefined;
  const rawIndex = rows.findIndex(row => row.id === beforeRowId);
  if (rawIndex < 0) return undefined;
  const signalIndex = rows.slice(0, rawIndex).filter(row => row.kind === "signal").length;
  return signalRows[signalIndex]?.signal.id;
}

function resolveRigGapBefore(
  rows: readonly NleOrderedTimelineRow[],
  beforeRowId: string | undefined,
): string | undefined {
  const rigRows = rows.filter((row): row is Extract<NleOrderedTimelineRow, { readonly kind: "rig" }> => row.kind === "rig");
  if (rigRows.length === 0 || beforeRowId === undefined) return undefined;
  const rawIndex = rows.findIndex(row => row.id === beforeRowId);
  if (rawIndex < 0) return undefined;
  const rigIndex = rows.slice(0, rawIndex).filter(row => row.kind === "rig").length;
  return rigRows[rigIndex]?.rig.id;
}

/** Studio Timeline allocation policy over current Project and session locks. */
export function planTimelineDrop(context: ActiveTimeline, drop: NleStudioTimelineDrop): {
  readonly commands: readonly NleCommand[];
  readonly anchorTrack: string;
  readonly destination: NleStudioDropDestination;
} {
  const { composition, lockedTracks } = context;
  const effectiveLocked = resolveEffectiveLockedTracks(composition, lockedTracks).effective;
  const rows: NleOrderedTimelineRow[] = [...orderNleTimelineRows(composition)];
  const ids = nleLinkedItems(composition, drop.items);
  const itemRows = rows.filter((row): row is ItemBearingRow =>
    row.kind === "picture" || row.kind === "signal" || row.kind === "camera" || row.kind === "rig" || row.kind === "audio");
  const entries = itemRows.flatMap(row => rowItems(row).filter(item => ids.has(item.id)).map(item => ({ row, item })));
  if (!drop.items.includes(drop.anchor) || entries.length !== ids.size) {
    throw new Error("NLE Studio drop requires an anchor and selected Items in the active Composition.");
  }
  const anchorRow = entries.find(entry => entry.item.id === drop.anchor)!.row;
  const locked = (row: NleOrderedTimelineRow) => effectiveLocked.has(row.id);
  for (const { row } of entries) {
    if (locked(row)) throw new Error(`NLE Studio drop includes locked Track ${row.id}.`);
  }
  const targetTrack = drop.target.kind === "track" ? drop.target.track : drop.target.before;
  const target = targetTrack === undefined ? rows.length : rows.findIndex(entry => entry.id === targetTrack);
  if (target < 0) throw new Error(`NLE Studio drop targets unknown Track ${targetTrack}.`);
  let delta = drop.delta;
  if (drop.alignment !== undefined) {
    const { item, edge, neighbor } = drop.alignment;
    const moving = rowItems(anchorRow).find(candidate => candidate.id === item && ids.has(candidate.id));
    const targetRow = rows[target];
    const stationary = drop.target.kind === "track" && !ids.has(neighbor) && targetRow !== undefined
      && (targetRow.kind === "picture" || targetRow.kind === "signal" || targetRow.kind === "camera" || targetRow.kind === "rig" || targetRow.kind === "audio")
      ? rowItems(targetRow).find(candidate => candidate.id === neighbor) : undefined;
    if (!moving || !stationary) throw new Error("NLE Studio edge alignment requires a moved Item and a stationary neighbor on the destination Track.");
    delta = edge === "start" ? subtractExactTemporalValues(nleItemEnd(stationary), moving.start)
      : subtractExactTemporalValues(stationary.start, nleItemEnd(moving));
  }
  const zero = exactTemporalZero();
  for (const { item } of entries) {
    if (compareExactTemporalValues(addExactTemporalValues(item.start, delta), zero) < 0) {
      delta = subtractExactTemporalValues(zero, item.start);
    }
  }
  const changesTime = compareExactTemporalValues(delta, zero) !== 0;
  const currentTrack: NleStudioDropDestination = { track: anchorRow.id };
  const transitionEndpoints = new Set(composition.picture.transitions.flatMap(tr => [tr.outgoing, tr.incoming]));
  const membersByRow = new Map<ItemBearingRow, NleTimelineItemBase[]>();
  for (const { row, item } of entries) {
    const members = membersByRow.get(row) ?? [];
    members.push(item);
    membersByRow.set(row, members);
  }

  if (drop.target.kind === "track") {
    const lane = rows[target]!;
    if (lane.id === anchorRow.id && !changesTime) {
      return { commands: [], anchorTrack: anchorRow.id, destination: currentTrack };
    }
    if (anchorRow.kind === "camera" && (lane.id !== anchorRow.id || locked(lane))) {
      return { commands: [], anchorTrack: anchorRow.id, destination: currentTrack };
    }
  } else if (anchorRow.kind === "camera") {
    return { commands: [], anchorTrack: anchorRow.id, destination: currentTrack };
  }

  const commands: NleCommand[] = [];
  const destinations: { item: string; track: string }[] = [];
  const sourceRows = [...rows];
  const sourceIndex = sourceRows.indexOf(anchorRow);

  const placeLane = (
    source: ItemBearingRow,
    desired: number,
    minimum: number,
    maximum: number,
    forceNew = false,
    explicitBefore?: string,
    explicitLane?: ItemBearingRow,
  ): ItemBearingRow | undefined => {
    const members = membersByRow.get(source)!;
    const fitsWithoutOverlap = (lane: ItemBearingRow): boolean =>
      rowItems(lane).every(other => ids.has(other.id) || members.every(item => !overlapsAfterMove(item, other, delta)));

    if (source.kind === "camera") {
      return !locked(source) && fitsWithoutOverlap(source) ? source : undefined;
    }

    if (explicitLane !== undefined) {
      if (!locked(explicitLane) && compatibleLane(composition, explicitLane, source, members, ids, transitionEndpoints)
        && fitsWithoutOverlap(explicitLane)) {
        if (explicitLane.id !== source.id) {
          for (const item of members) destinations.push({ item: item.id, track: explicitLane.id });
        }
        return explicitLane;
      }
      if (source.kind === "rig") return undefined;
    }

    const targetGapZone: "picture" | "offscreen" | "audio" = (() => {
      if (source.kind === "audio") return "audio";
      if (source.kind === "rig") return "offscreen";
      if (forceNew && explicitBefore !== undefined) {
        const beforeRow = rows.find(row => row.id === explicitBefore);
        if (beforeRow?.zone === "offscreen" && source.kind === "signal") return "offscreen";
        if (beforeRow?.zone === "picture") return "picture";
      }
      if (source.kind === "signal") {
        if (forceNew) {
          const [picStart, picEnd] = zoneBounds(rows, "picture");
          if (desired >= picStart && desired <= picEnd && rows[desired]?.zone === "picture") return "picture";
        }
        return "offscreen";
      }
      return "picture";
    })();

    const [zoneMin, zoneMax] = zoneBounds(rows, targetGapZone);
    const low = Math.max(minimum, zoneMin);
    const high = Math.min(maximum, zoneMax);
    const candidates = forceNew || explicitLane !== undefined
      ? []
      : rows.map((row, index) => ({ row, index }))
          .filter((entry): entry is { readonly row: ItemBearingRow; readonly index: number } =>
            entry.index >= low && entry.index < high
            && compatibleLane(composition, entry.row, source, members, ids, transitionEndpoints)
            && !locked(entry.row)
            && fitsWithoutOverlap(entry.row))
          .sort((left, right) => Math.abs(left.index - desired) - Math.abs(right.index - desired));
    let destination: ItemBearingRow | undefined = candidates[0]?.row;
    if (destination === undefined) {
      const clampedMin = Math.max(zoneMin, Math.min(zoneMax, minimum));
      const clampedMax = Math.max(clampedMin, Math.min(zoneMax, maximum));
      let index = Math.max(clampedMin, Math.min(clampedMax, desired));
      const beforeRowId = explicitBefore ?? rows[index]?.id;
      if (targetGapZone === "audio") {
        const audioSource = source as Extract<ItemBearingRow, { readonly kind: "audio" }>;
        const before = resolveAudioGapBefore(rows, beforeRowId);
        const audioTrack: NleAudioTrack = {
          ...makeAudioTrack(),
          enabled: audioSource.track.enabled,
          ...(audioSource.track.audioBus === undefined ? {} : { audioBus: audioSource.track.audioBus }),
          ...(audioSource.track.gain === undefined ? {} : { gain: audioSource.track.gain }),
          ...(audioSource.track.pan === undefined ? {} : { pan: audioSource.track.pan }),
          ...(audioSource.track.animations === undefined ? {} : { animations: structuredClone(audioSource.track.animations) }),
          ...(audioSource.track.sends === undefined ? {} : { sends: structuredClone(audioSource.track.sends) }),
          ...(audioSource.track.processes === undefined ? {} : { processes: structuredClone(audioSource.track.processes) }),
        };
        destination = { kind: "audio", zone: "audio", id: audioTrack.id, depth: 0, ancestorDisabled: false, track: audioTrack };
        commands.push({ kind: "audio-track.add", composition: composition.id, track: audioTrack, ...(before === undefined ? {} : { before }) });
      } else if (targetGapZone === "offscreen") {
        if (source.kind === "rig") {
          const before = resolveRigGapBefore(rows, beforeRowId);
          const rigTrack: NlePictureRigTrack = { id: `rig-${randomUUID()}`, enabled: source.rig.enabled, items: [] };
          destination = { kind: "rig", zone: "offscreen", id: rigTrack.id, depth: 0, ancestorDisabled: false, rig: rigTrack };
          commands.push({ kind: "picture-rig.add", composition: composition.id, rig: rigTrack, ...(before === undefined ? {} : { before }) });
        } else {
          const before = resolveSignalGapBefore(rows, beforeRowId);
          const enabled = source.kind === "signal" ? source.signal.enabled : source.kind === "picture" ? source.track.enabled : true;
          const signalTrack: NlePictureSignalTrack = { id: `signal-${randomUUID()}`, enabled, items: [] };
          destination = { kind: "signal", zone: "offscreen", id: signalTrack.id, depth: 0, ancestorDisabled: false, signal: signalTrack };
          commands.push({ kind: "picture-signal.add", composition: composition.id, signal: signalTrack, ...(before === undefined ? {} : { before }) });
        }
      } else {
        const hasAdjust = members.some(item => "kind" in item && item.kind === "adjust");
        const hasTransitions = members.some(item => transitionEndpoints.has(item.id));
        const isLegalPictureInsertion = (candidate: PictureGapInsertion): boolean => {
          if ((hasAdjust || hasTransitions) && candidate.parentSpace !== undefined) return false;
          const parentId = candidate.parentStack ?? candidate.parentSpace;
          return parentId === undefined || !effectiveLocked.has(parentId);
        };
        let insertion = resolvePictureGapInsertion(composition, rows, beforeRowId);
        if (explicitBefore === undefined && !isLegalPictureInsertion(insertion)) {
          let bestIdx: number | undefined;
          let bestDist = Infinity;
          let bestInsertion: PictureGapInsertion | undefined;
          for (let candidateIdx = clampedMin; candidateIdx <= clampedMax; candidateIdx += 1) {
            const candidate = resolvePictureGapInsertion(composition, rows, rows[candidateIdx]?.id);
            if (!isLegalPictureInsertion(candidate)) continue;
            const dist = Math.abs(candidateIdx - index);
            if (dist < bestDist) {
              bestDist = dist;
              bestIdx = candidateIdx;
              bestInsertion = candidate;
            }
          }
          if (bestIdx !== undefined && bestInsertion !== undefined) {
            index = bestIdx;
            insertion = bestInsertion;
          }
        }
        if (hasAdjust && insertion.parentSpace !== undefined) {
          throw new Error(`NLE Picture Space ${insertion.parentSpace} cannot contain Adjust Items.`);
        }
        if (insertion.parentSpace !== undefined && hasTransitions) {
          throw new Error(`NLE Picture Space ${insertion.parentSpace} cannot contain Transition endpoints.`);
        }
        const parentId = insertion.parentStack ?? insertion.parentSpace;
        if (parentId !== undefined && effectiveLocked.has(parentId)) {
          throw new Error(`NLE Container ${parentId} is locked.`);
        }
        const enabled = source.kind === "picture" ? source.track.enabled : source.kind === "signal" ? source.signal.enabled : true;
        const pictureTrack: NlePictureTrack = { ...makePictureTrack(), enabled };
        const parentContainer = insertion.parentStack !== undefined
          ? { kind: "stack" as const, id: insertion.parentStack }
          : insertion.parentSpace !== undefined
            ? { kind: "space" as const, id: insertion.parentSpace }
            : undefined;
        destination = {
          kind: "picture",
          zone: "picture",
          id: pictureTrack.id,
          depth: parentContainer === undefined ? 0 : 1,
          ...(parentContainer === undefined ? {} : { parentContainer }),
          inSpace: insertion.parentSpace !== undefined,
          ancestorDisabled: false,
          track: pictureTrack,
        };
        commands.push({
          kind: "picture-track.add",
          composition: composition.id,
          ...(insertion.parentStack === undefined ? {} : { parentStack: insertion.parentStack }),
          ...(insertion.parentSpace === undefined ? {} : { parentSpace: insertion.parentSpace }),
          track: pictureTrack,
          ...(insertion.before === undefined ? {} : { before: insertion.before }),
        });
      }
      rows.splice(index, 0, destination);
    }
    if (destination.id !== source.id) {
      for (const item of members) destinations.push({ item: item.id, track: destination.id });
    }
    return destination;
  };

  const targetRow = drop.target.kind === "track" ? rows[target] : undefined;
  const explicitAnchorLane: ItemBearingRow | undefined = targetRow !== undefined
    && (targetRow.kind === "picture" || targetRow.kind === "signal" || targetRow.kind === "camera" || targetRow.kind === "rig" || targetRow.kind === "audio")
    ? targetRow
    : undefined;
  const anchor = placeLane(
    anchorRow,
    target,
    0,
    rows.length,
    drop.target.kind === "gap" || explicitAnchorLane === undefined,
    drop.target.kind === "gap" ? drop.target.before : undefined,
    explicitAnchorLane,
  );
  if (anchor === undefined) {
    return { commands: [], anchorTrack: anchorRow.id, destination: currentTrack };
  }
  let neighbor: NleOrderedTimelineRow = anchor;
  for (let index = sourceIndex - 1; index >= 0; index -= 1) {
    const source = sourceRows[index]!;
    if (source.kind !== "picture" && source.kind !== "signal" && source.kind !== "camera" && source.kind !== "rig" && source.kind !== "audio") continue;
    if (!membersByRow.has(source)) continue;
    const sameZone = source.zone === neighbor.zone;
    const limit = sameZone ? rows.indexOf(neighbor) : rows.length;
    const desired = sameZone ? rows.indexOf(anchor) + index - sourceIndex : rows.indexOf(source);
    const placed = placeLane(source, desired, 0, limit);
    if (placed === undefined) return { commands: [], anchorTrack: anchorRow.id, destination: currentTrack };
    neighbor = placed;
  }
  neighbor = anchor;
  for (let index = sourceIndex + 1; index < sourceRows.length; index += 1) {
    const source = sourceRows[index]!;
    if (source.kind !== "picture" && source.kind !== "signal" && source.kind !== "camera" && source.kind !== "rig" && source.kind !== "audio") continue;
    if (!membersByRow.has(source)) continue;
    const sameZone = source.zone === neighbor.zone;
    const limit = sameZone ? rows.indexOf(neighbor) + 1 : 0;
    const desired = sameZone ? rows.indexOf(anchor) + index - sourceIndex : rows.indexOf(source);
    const placed = placeLane(source, desired, limit, rows.length);
    if (placed === undefined) return { commands: [], anchorTrack: anchorRow.id, destination: currentTrack };
    neighbor = placed;
  }
  if (destinations.length > 0 || changesTime) {
    commands.push({ kind: "item.move", ids: entries.map(({ item }) => item.id), delta, ...(destinations.length > 0 ? { destinations } : {}) });
  }
  if (sourceRows.includes(anchor)) return { commands, anchorTrack: anchor.id, destination: { track: anchor.id } };
  const before = rows.slice(rows.indexOf(anchor) + 1).find(row => sourceRows.includes(row))?.id;
  return { commands, anchorTrack: anchor.id, destination: { gap: true, ...(before === undefined ? {} : { before }) } };
}
