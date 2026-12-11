import { randomUUID } from "node:crypto";
import {
  acceptsNleMediaTrackRole,
  applyNleTransaction,
  createAudioCrossfadeMaterialization,
  createMediaAssetMaterialization,
  createPictureTransitionMaterialization,
  indexNleComposition,
  nleDirectAudioCrossfadeCuts,
  nleDirectPictureTransitionCuts,
  nleItemEnd,
  nleLinearTimeMapping,
  nleLinkedItems,
  nleSplitTransitionBlocker,
  nleTransitionMaximumDuration,
  nleVisibleCompositionTime,
  type NleAudioTrack,
  type NleCommand,
  type NleComposition,
  type NleIndexedItem,
  type NleItem,
  type NlePictureItem,
  type NlePictureTrack,
  type NlePictureTrackRole,
  type NleProject,
  type NleTrack,
} from "../index.js";
import { orderNleTimelineTracks, resolveNleTimelineItemCapabilities, type NleOrderedTimelineTrack } from "../surface/index.js";
import {
  addExactTemporalValues,
  compareExactTemporalValues,
  exactTemporalZero,
  extrapolateTemporalAffineMapPiece,
  isAffineTemporalMapPiece,
  scaleExactTemporalValue,
  subtractExactTemporalValues,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import type { NleStudioDropDestination, NleStudioTimelineDrop, NleStudioTimelineEdit } from "./protocol.js";
import { equalSpeed, materializeSpeedCurve, projectSpeedCurve } from "./speed-curve.js";
import { studioFrameTime } from "./timeline-time.js";
import { nleSessionMessage } from "./messages.js";

function overlapsAfterMove(item: NleItem, other: NleItem, delta: ExactTemporalValue): boolean {
  return compareExactTemporalValues(addExactTemporalValues(item.start, delta), nleItemEnd(other)) < 0
    && compareExactTemporalValues(other.start, addExactTemporalValues(nleItemEnd(item), delta)) < 0;
}

type ActiveTimeline = { readonly project: NleProject; readonly composition: NleComposition; readonly lockedTracks: ReadonlySet<string> };

export function resolvePictureTransitionCut(
  composition: NleComposition,
  trackId: string,
  at: ExactTemporalValue,
) {
  const track = composition.picture.tracks.find(candidate => candidate.id === trackId);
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

/** Locate all open, aligned Audio cuts on active unlocked tracks whose endpoints are group-linked to a Picture Transition cut. */
export function findLinkedAudioCrossfadeCuts(
  composition: NleComposition,
  outgoingPictureId: string,
  incomingPictureId: string,
  lockedTracks: ReadonlySet<string>,
): readonly { readonly track: string; readonly outgoing: string; readonly incoming: string }[] {
  const incomingPicture = composition.picture.tracks.flatMap(track => track.items).find(item => item.id === incomingPictureId);
  if (incomingPicture === undefined) return [];
  const pictureCut = incomingPicture.start;
  const outgoingMates = new Set(composition.groups.filter(g => g.items.includes(outgoingPictureId)).flatMap(g => g.items));
  const incomingMates = new Set(composition.groups.filter(g => g.items.includes(incomingPictureId)).flatMap(g => g.items));
  if (outgoingMates.size === 0 || incomingMates.size === 0) return [];
  const matches: { readonly track: string; readonly outgoing: string; readonly incoming: string }[] = [];
  for (const track of composition.audio.tracks) {
    if (!track.enabled || lockedTracks.has(track.id)) continue;
    for (const cut of nleDirectAudioCrossfadeCuts(composition, track)) {
      if (outgoingMates.has(cut.outgoing)
        && incomingMates.has(cut.incoming)
        && compareExactTemporalValues(cut.at, pictureCut) === 0) {
        matches.push({ track: track.id, outgoing: cut.outgoing, incoming: cut.incoming });
      }
    }
  }
  return matches;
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
  source: Extract<NleIndexedItem, { readonly medium: "picture" }>,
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
  const slicedTrack = slicedComposition.picture.tracks.find(entry => entry.id === track.id)!;
  const following = slicedTrack.items.filter(member => compareExactTemporalValues(member.start, at) >= 0);
  const moving = nleLinkedItems(slicedComposition, following.map(member => member.id));
  const fixed = slicedTrack.items.find(member => moving.has(member.id) && compareExactTemporalValues(member.start, at) < 0);
  if (fixed !== undefined) throw new Error(`NLE Studio Freeze cannot move Item ${fixed.name ?? fixed.id} before the cut.`);
  const locked = [...slicedComposition.picture.tracks, ...slicedComposition.audio.tracks]
    .find(row => lockedTracks.has(row.id) && row.items.some(member => moving.has(member.id)));
  if (locked !== undefined) throw new Error(`NLE Studio Freeze would move Items on locked Track ${locked.name ?? locked.id}.`);
  const commands: NleCommand[] = [
    ...splits,
    { kind: "item.move", ids: [...moving], delta: hold.duration },
    { kind: "picture-item.add", track: track.id, item: hold },
  ];
  applyNleTransaction(project, { commands });
  return commands;
}

function timelineScope(composition: NleComposition, tracks: readonly string[]): readonly NleTrack[] {
  const ids = new Set(tracks);
  const selected = [...composition.picture.tracks, ...composition.audio.tracks].filter(track => ids.has(track.id));
  if (selected.length === 0 || selected.length !== tracks.length) {
    throw new Error(`NLE Studio scoped edit requires distinct Tracks in Composition ${composition.id}.`);
  }
  return selected;
}

function scopedTail(
  { composition }: ActiveTimeline,
  tracks: readonly NleTrack[],
  start: ExactTemporalValue,
  boundary: ExactTemporalValue,
  excluded: ReadonlySet<string>,
) {
  const candidates = tracks.flatMap<NleItem>(track => track.items).filter(item => !excluded.has(item.id));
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
  return [...composition.picture.tracks, ...composition.audio.tracks].flatMap(track => track.items
    .filter(item => selected.has(item.id)
      && compareExactTemporalValues(item.start, at) < 0 && compareExactTemporalValues(at, nleItemEnd(item)) < 0)
    .map(item => item.id));
}

function planTimelineSplits(context: ActiveTimeline, ids: readonly string[], at: ExactTemporalValue): Extract<NleCommand, { kind: "item.split" }>[] {
  const { project, composition, lockedTracks } = context;
  const available = new Set(resolveNleTimelineItemCapabilities(project, { activeComposition: composition.id, lockedTracks })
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
    const { medium, item, track } = index.item(id)!;
    if (lockedTracks.has(track.id)) throw new Error(`NLE Studio cannot split Item ${id} on a locked Track.`);
    if (!available.has(id)) throw new Error(`NLE Studio cannot split Item ${id}.`);
    const blocker = nleSplitTransitionBlocker(composition, item, at);
    if (blocker !== undefined) throw new Error(`NLE Studio split intersects ${medium === "picture" ? "Transition" : "Crossfade"} ${blocker.id} on Item ${id}.`);
    const rightGroupId = rightGroupByItem.get(id);
    return { kind: "item.split", id, at, rightId: `split-${randomUUID()}`,
      ...(rightGroupId === undefined ? {} : { rightGroupId }) };
  });
}

export function planTimelineEdit(context: ActiveTimeline, edit: NleStudioTimelineEdit) {
  const { composition } = context;
  const entries: readonly { readonly medium: "picture" | "audio"; readonly track: NleTrack; readonly item: NleItem }[] = [
    ...composition.picture.tracks.flatMap(track => track.items.map(item => ({ medium: "picture" as const, track, item }))),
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
  const close = (tracks: readonly NleTrack[], start: ExactTemporalValue, end: ExactTemporalValue, removed = new Set<string>()) => {
    const next = scopedTail(context, tracks, start, end, removed);
    if (next.length > 0) commands.push({ kind: "item.move", ids: next, delta: subtractExactTemporalValues(start, end) });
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
      const { item } = selection([edit.item])[0]!;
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
      const { medium, item } = selection([edit.item])[0]!;
      const piece = nleRetimeWindow(item);
      if (item.kind !== "present" || piece === undefined) {
        throw new Error(`NLE Item ${item.id} retime requires one affine source window on a Media or Composition Present.`);
      }
      if (medium === "audio" && edit.rate.numerator <= 0) {
        throw new Error(`NLE Item ${item.id} Audio retime requires a positive rate.`);
      }
      if (edit.rate.numerator === 0) throw new Error("NLE Studio speed rate must be nonzero.");
      if (equalSpeed(piece.rate, edit.rate)) break;
      const sourceLength = scaleExactTemporalValue(item.duration, {
        numerator: Math.abs(piece.rate.numerator), denominator: piece.rate.denominator,
      });
      const duration = scaleExactTemporalValue(sourceLength, {
        numerator: edit.rate.denominator, denominator: Math.abs(edit.rate.numerator),
      });
      if (compare(duration, exactTemporalZero()) <= 0) {
        throw new Error(`NLE Item ${item.id} speed must keep a positive duration.`);
      }
      const anchor = Math.sign(piece.rate.numerator) === Math.sign(edit.rate.numerator)
        ? piece.sourceAtStart : extrapolateTemporalAffineMapPiece(piece, item.duration);
      commands.push({ kind: "item.retime", id: item.id, duration, time: nleLinearTimeMapping(duration, anchor, edit.rate) });
      count = 1;
      break;
    }
    case "timeline.speed-curve": {
      const { item } = selection([edit.item])[0]!;
      const curve = projectSpeedCurve(item);
      if (curve === undefined) throw new Error(`NLE Item ${item.id} requires continuous forward Media or Composition time for a speed curve.`);
      const first = edit.points[0], last = edit.points.at(-1);
      if (first === undefined || last === undefined || compare(first.source, curve.points[0]!.source) !== 0
          || compare(last.source, curve.points.at(-1)!.source) !== 0) {
        throw new Error(`NLE Item ${item.id} speed curve must preserve both source edges.`);
      }
      if (edit.points.length === curve.points.length && edit.points.every((point, index) => {
        const current = curve.points[index]!;
        return compare(point.source, current.source) === 0 && equalSpeed(point.rate, current.rate);
      })) break;
      const resized = materializeSpeedCurve(edit.points);
      if (compare(resized.duration, exactTemporalZero()) <= 0) throw new Error(`NLE Item ${item.id} speed must keep a positive duration.`);
      commands.push({ kind: "item.retime", id: item.id, ...resized });
      count = 1;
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
      if (!tracks.includes(track)) throw new Error("NLE Studio ripple trim scope must include its Item's Track.");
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
    case "timeline.remove":
      remove(new Set(selection(edit.items).map(({ item }) => item.id)));
      break;
    case "timeline.ripple-remove": {
      const tracks = timelineScope(composition, edit.tracks);
      const selected = selection(edit.items).sort((left, right) => compare(left.item.start, right.item.start));
      if (selected.some(({ track }) => !tracks.includes(track))) {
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
      const at = edit.at;
      let start = exactTemporalZero();
      let end: ExactTemporalValue | undefined;
      for (const { track, item } of entries) {
        if (!tracks.includes(track)) continue;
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

function authoredBeforeForZoneGap(zoneRows: readonly NleOrderedTimelineTrack[], medium: "picture" | "audio", index: number): string | undefined {
  return medium === "picture" ? zoneRows[index - 1]?.track.id : zoneRows[index]?.track.id;
}

export function allocateTimelinePlacement(context: ActiveTimeline, input: ({
  readonly medium: "picture";
  readonly role: NlePictureTrackRole;
  /** A Media or Composition Present on a picture Track. */
  readonly media?: boolean;
  readonly adjust?: boolean;
} | {
  readonly medium: "audio";
}) & {
  readonly target: NleStudioDropDestination | undefined;
  readonly start: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
}) {
  const { project, composition, lockedTracks } = context;
  const { medium, start, duration, target } = input;
  let before: string | undefined;
  if (target !== undefined && "gap" in target) {
    const rows = orderNleTimelineTracks(composition);
    const index = target.before === undefined ? rows.length : rows.findIndex(entry => entry.track.id === target.before);
    if (index < 0) throw new Error(`Unknown NLE Studio drop boundary ${target.before}.`);
    const zoneRows = rows.filter(entry => entry.medium === medium);
    const zoneIndex = rows.slice(0, index).filter(entry => entry.medium === medium).length;
    before = authoredBeforeForZoneGap(zoneRows, medium, zoneIndex);
  }
  const locked = (track: NleTrack) => lockedTracks.has(track.id);
  const end = addExactTemporalValues(start, duration);
  const hasSpace = (track: NleTrack) => track.items.every(item =>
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
      { kind: "audio-track.add", composition: composition.id, track, ...(before === undefined ? {} : { before }) },
    ];
    return { project: applyNleTransaction(project, { commands }), track: track.id, commands };
  }

  const tracks = composition.picture.tracks;
  let selected: NlePictureTrack | undefined;
  if (target !== undefined && "track" in target) {
    selected = tracks.find(track => track.id === target.track);
    if (selected === undefined) throw new Error(`NLE Studio placement requires a picture Track in ${composition.id}.`);
    if (selected.role !== input.role && !(input.media === true && acceptsNleMediaTrackRole(selected.role))) {
      throw new Error(`NLE Studio placement requires Track role ${input.role}.`);
    }
    if (locked(selected)) throw new Error(`NLE Studio placement Track ${target.track} is locked.`);
  } else if (target === undefined) {
    const candidates = input.adjust ? tracks.slice(-1) : [...tracks].reverse();
    selected = candidates.find(track => track.role === input.role && !locked(track) && hasSpace(track));
  }
  if (selected !== undefined) return { project, track: selected.id, commands: [] as readonly NleCommand[] };
  const track = makePictureTrack(input.role);
  const commands: readonly NleCommand[] = [
    { kind: "picture-track.add", composition: composition.id, track, ...(before === undefined ? {} : { before }) },
  ];
  return { project: applyNleTransaction(project, { commands }), track: track.id, commands };
}

function makePictureTrack(role: NlePictureTrackRole): NlePictureTrack {
  return { id: `track-${randomUUID()}`, role, enabled: true, items: [] };
}

function makeAudioTrack(): NleAudioTrack {
  return { id: `track-${randomUUID()}`, enabled: true, items: [] };
}

type MediaPlacementSource = Pick<Parameters<typeof createMediaAssetMaterialization>[1], "asset" | "interpretation">;

export function defaultMediaPlacementDuration(project: NleProject, interpretation: MediaPlacementSource["interpretation"]) {
  const { numerator, denominator } = project.editRate;
  return interpretation.domain?.duration ?? studioFrameTime(Math.max(1, Math.round(5 * numerator / denominator)), project.editRate);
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
    const track = makePictureTrack("picture");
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
    ? allocateTimelinePlacement(context, { medium: "picture", role: "picture", target, start, duration, media: true })
    : allocateTimelinePlacement(context, { medium: "audio", target, start, duration });
  if ("gap" in target) return { ...placement, shifted: [] as readonly string[] };
  const track = medium === "picture"
    ? context.composition.picture.tracks.find(entry => entry.id === target.track)!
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

function planZoneTrackArrangement(zoneRows: readonly NleOrderedTimelineTrack[], medium: "picture" | "audio", block: readonly NleOrderedTimelineTrack[], gap: number): readonly NleCommand[] {
  const moved = new Set(block);
  const ordered = zoneRows.filter(entry => !moved.has(entry));
  const index = zoneRows.slice(0, gap).filter(entry => !moved.has(entry)).length;
  ordered.splice(index, 0, ...block);
  if (ordered.every((entry, position) => entry === zoneRows[position])) return [];

  if (medium === "picture") {
    return ordered.flatMap((entry, position): NleCommand[] => {
      const before = ordered[position - 1]?.track.id;
      return moved.has(entry) ? [{ kind: "picture-track.move", id: entry.track.id, ...(before === undefined ? {} : { before }) }] : [];
    });
  }
  const commands: NleCommand[] = [];
  for (let position = ordered.length - 1; position >= 0; position -= 1) {
    const entry = ordered[position]!;
    if (!moved.has(entry)) continue;
    const before = ordered[position + 1]?.track.id;
    commands.push({ kind: "audio-track.move", id: entry.track.id, ...(before === undefined ? {} : { before }) });
  }
  return commands;
}

export function planTimelineTrackReorder(composition: NleComposition, lockedTracks: ReadonlySet<string>, track: string,
  before: string | undefined): readonly NleCommand[] {
  const rows = orderNleTimelineTracks(composition);
  const moved = rows.find(row => row.track.id === track);
  if (moved === undefined) throw new Error(`NLE Studio cannot reorder unknown Track ${track}.`);
  if (lockedTracks.has(track)) throw new Error(`NLE Studio cannot reorder locked Track ${track}.`);
  const target = before === undefined ? rows.length : rows.findIndex(row => row.track.id === before);
  if (target < 0) throw new Error(`NLE Studio reorder targets unknown Track ${before}.`);
  const zoneRows = rows.filter(row => row.medium === moved.medium);
  const zoneGap = rows.slice(0, target).filter(row => row.medium === moved.medium).length;
  return planZoneTrackArrangement(zoneRows, moved.medium, [moved], zoneGap);
}

function compatibleLane(candidate: NleOrderedTimelineTrack, source: NleOrderedTimelineTrack): boolean {
  if (candidate.medium !== source.medium) return false;
  return candidate.medium === "audio" || (source.medium === "picture" && candidate.track.role === source.track.role);
}

/** Studio Timeline allocation policy over current Project and session locks. */
export function planTimelineDrop(context: ActiveTimeline, drop: NleStudioTimelineDrop): {
  readonly commands: readonly NleCommand[];
  readonly anchorTrack: string;
  readonly destination: NleStudioDropDestination;
} {
  const { composition, lockedTracks } = context;
  const rows = [...orderNleTimelineTracks(composition)];
  const ids = nleLinkedItems(composition, drop.items);
  const entries = rows.flatMap(entry => entry.track.items.filter(item => ids.has(item.id)).map(item => ({ row: entry, item })));
  if (!drop.items.includes(drop.anchor) || entries.length !== ids.size) {
    throw new Error("NLE Studio drop requires an anchor and selected Items in the active Composition.");
  }
  const anchorRow = entries.find(entry => entry.item.id === drop.anchor)!.row;
  const locked = (entry: NleOrderedTimelineTrack) => lockedTracks.has(entry.track.id);
  for (const { row } of entries) {
    if (locked(row)) throw new Error(`NLE Studio drop includes locked Track ${row.track.id}.`);
  }
  const targetTrack = drop.target.kind === "track" ? drop.target.track : drop.target.before;
  const target = targetTrack === undefined ? rows.length : rows.findIndex(entry => entry.track.id === targetTrack);
  if (target < 0) throw new Error(`NLE Studio drop targets unknown Track ${targetTrack}.`);
  let delta = drop.delta;
  if (drop.alignment !== undefined) {
    const { item, edge, neighbor } = drop.alignment;
    const moving = anchorRow.track.items.find(candidate => candidate.id === item && ids.has(candidate.id));
    const stationary = drop.target.kind === "track" && !ids.has(neighbor)
      ? rows[target]?.track.items.find(candidate => candidate.id === neighbor) : undefined;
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
  const currentTrack = { track: anchorRow.track.id };
  const commands: NleCommand[] = [];
  if (drop.target.kind === "gap") {
    const selectedRows = new Set(entries.map(({ row }) => row));
    const block = rows.filter(row => selectedRows.has(row));
    const singleMedium = block.every(row => row.medium === anchorRow.medium);
    const zoneRows = rows.filter(row => row.medium === anchorRow.medium);
    const first = zoneRows.indexOf(block[0]!);
    const end = first + block.length;
    if (singleMedium && zoneRows[end - 1] === block.at(-1) && block.every(row => row.track.items.every(item => ids.has(item.id)))) {
      const zoneGap = rows.slice(0, target).filter(row => row.medium === anchorRow.medium).length;
      const trackMoves = planZoneTrackArrangement(zoneRows, anchorRow.medium, block, zoneGap);
      let destination: NleStudioDropDestination = currentTrack;
      if (trackMoves.length > 0) {
        const before = rows[target]?.track.id;
        destination = { gap: true, ...(before === undefined ? {} : { before }) };
      }
      commands.push(...trackMoves);
      if (changesTime) commands.push({ kind: "item.move", ids: [...ids], delta });
      return { commands, anchorTrack: anchorRow.track.id, destination };
    }
  } else {
    const lane = rows[target]!;
    if (!compatibleLane(lane, anchorRow) || locked(lane)
      || (lane.track.id === anchorRow.track.id && !changesTime)) {
      return { commands, anchorTrack: anchorRow.track.id, destination: currentTrack };
    }
  }
  const destinations: { item: string; track: string }[] = [];
  const sourceRows = [...rows];
  const sourceIndex = sourceRows.indexOf(anchorRow);
  const membersByRow = new Map<NleOrderedTimelineTrack, NleItem[]>();
  for (const { row, item } of entries) {
    const members = membersByRow.get(row) ?? [];
    members.push(item);
    membersByRow.set(row, members);
  }
  const placeLane = (source: NleOrderedTimelineTrack, desired: number, minimum: number, maximum: number, forceNew = false): NleOrderedTimelineTrack => {
    const members = membersByRow.get(source)!;
    const split = rows.filter(row => row.medium === "picture").length;
    const zoneMin = source.medium === "picture" ? 0 : split;
    const zoneMax = source.medium === "picture" ? split : rows.length;
    const low = Math.max(minimum, zoneMin);
    const high = Math.min(maximum, zoneMax);
    const candidates = rows.map((row, index) => ({ row, index }))
      .filter(({ row, index }) => index >= low && index < high
        && compatibleLane(row, source) && !locked(row)
        && row.track.items.every(other => ids.has(other.id)
          || members.every(item => !overlapsAfterMove(item, other, delta))))
      .sort((left, right) => Math.abs(left.index - desired) - Math.abs(right.index - desired));
    let destination = forceNew ? undefined : candidates[0]?.row;
    if (destination === undefined) {
      const clampedMin = Math.max(zoneMin, Math.min(zoneMax, minimum));
      const clampedMax = Math.max(clampedMin, Math.min(zoneMax, maximum));
      const index = Math.max(clampedMin, Math.min(clampedMax, desired));
      const zoneRows = rows.filter(row => row.medium === source.medium);
      const before = authoredBeforeForZoneGap(zoneRows, source.medium, index - zoneMin);
      if (source.medium === "audio") {
        const audioTrack: NleAudioTrack = {
          ...makeAudioTrack(),
          enabled: source.track.enabled,
          ...(source.track.audioBus === undefined ? {} : { audioBus: source.track.audioBus }),
          ...(source.track.gain === undefined ? {} : { gain: source.track.gain }),
          ...(source.track.pan === undefined ? {} : { pan: source.track.pan }),
          ...(source.track.animations === undefined ? {} : { animations: structuredClone(source.track.animations) }),
          ...(source.track.sends === undefined ? {} : { sends: structuredClone(source.track.sends) }),
          ...(source.track.processes === undefined ? {} : { processes: structuredClone(source.track.processes) }),
        };
        destination = { medium: "audio", track: audioTrack };
        commands.push({ kind: "audio-track.add", composition: composition.id, track: audioTrack, ...(before === undefined ? {} : { before }) });
      } else {
        const pictureTrack: NlePictureTrack = { ...makePictureTrack(source.track.role), enabled: source.track.enabled };
        destination = { medium: "picture", track: pictureTrack };
        commands.push({ kind: "picture-track.add", composition: composition.id, track: pictureTrack, ...(before === undefined ? {} : { before }) });
      }
      rows.splice(index, 0, destination);
    }
    if (destination.track.id !== source.track.id) {
      for (const item of members) destinations.push({ item: item.id, track: destination.track.id });
    }
    return destination;
  };
  const anchor = placeLane(anchorRow, target, 0, rows.length, drop.target.kind === "gap");
  let neighbor = anchor;
  for (let index = sourceIndex - 1; index >= 0; index -= 1) {
    const source = sourceRows[index]!;
    if (!source.track.items.some(item => ids.has(item.id))) continue;
    const limit = rows.indexOf(neighbor);
    const desired = rows.indexOf(anchor) + index - sourceIndex;
    neighbor = placeLane(source, desired, 0, limit);
  }
  neighbor = anchor;
  for (let index = sourceIndex + 1; index < sourceRows.length; index += 1) {
    const source = sourceRows[index]!;
    if (!source.track.items.some(item => ids.has(item.id))) continue;
    const limit = rows.indexOf(neighbor) + 1;
    const desired = rows.indexOf(anchor) + index - sourceIndex;
    neighbor = placeLane(source, desired, limit, rows.length);
  }
  if (destinations.length > 0 || changesTime) {
    commands.push({ kind: "item.move", ids: entries.map(({ item }) => item.id), delta, destinations });
  }
  if (sourceRows.includes(anchor)) return { commands, anchorTrack: anchor.track.id, destination: { track: anchor.track.id } };
  const before = rows.slice(rows.indexOf(anchor) + 1).find(row => sourceRows.includes(row))?.track.id;
  return { commands, anchorTrack: anchor.track.id, destination: { gap: true, ...(before === undefined ? {} : { before }) } };
}
