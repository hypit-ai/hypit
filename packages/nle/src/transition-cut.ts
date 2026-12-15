import {
  addExactTemporalValues, compareExactTemporalValues, exactTemporalZero, scaleExactTemporalValue, subtractExactTemporalValues,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import { isNlePicturePresent, nleItemEnd } from "./project.js";
import {
  flattenNlePictureSpaces,
  type NleAudioCrossfade,
  type NleAudioItem,
  type NleAudioTrack,
  type NleComposition,
  type NleItem,
  type NlePictureItem,
  type NlePictureSignalTrack,
  type NlePictureTrack,
  type NlePictureTransition,
} from "./types.js";

type CutRelation = Pick<NlePictureTransition | NleAudioCrossfade, "id" | "outgoing" | "incoming" | "duration">;

/** A Transition or Crossfade owns a centered window on the cut between its Items. */
export function nleTransitionWindow(cut: ExactTemporalValue, duration: ExactTemporalValue) {
  const half = scaleExactTemporalValue(duration, { numerator: 1, denominator: 2 });
  return { start: subtractExactTemporalValues(cut, half), end: addExactTemporalValues(cut, half) };
}

function cutRelationsForItem(composition: NleComposition, item: NleItem): readonly CutRelation[] {
  return item.kind === "adjust" || "picture" in item
    ? composition.picture.transitions
    : composition.audio.crossfades;
}

/** A split may touch a Transition/Crossfade window's boundary while preserving its entire half on the edge fragment. */
export function nleSplitTransitionBlocker(composition: NleComposition, item: NleItem, at: ExactTemporalValue) {
  return cutRelationsForItem(composition, item).find(value => {
    if (value.outgoing === item.id) {
      return compareExactTemporalValues(at, nleTransitionWindow(nleItemEnd(item), value.duration).start) > 0;
    }
    if (value.incoming === item.id) {
      return compareExactTemporalValues(at, nleTransitionWindow(item.start, value.duration).end) < 0;
    }
    return false;
  });
}

/** Available centered window after reserving each endpoint's other Transition or Crossfade. */
export function nleTransitionMaximumDuration(
  composition: NleComposition,
  outgoing: NleItem,
  incoming: NleItem,
) {
  const relations = cutRelationsForItem(composition, outgoing);
  const twice = { numerator: 2, denominator: 1 };
  const before = relations.find(value => value.incoming === outgoing.id);
  const after = relations.find(value => value.outgoing === incoming.id);
  const left = scaleExactTemporalValue(outgoing.duration, twice);
  const right = scaleExactTemporalValue(incoming.duration, twice);
  const availableLeft = before === undefined ? left : subtractExactTemporalValues(left, before.duration);
  const availableRight = after === undefined ? right : subtractExactTemporalValues(right, after.duration);
  return compareExactTemporalValues(availableLeft, availableRight) <= 0 ? availableLeft : availableRight;
}

/** Direct cuts available for placing a Picture Transition on the given Picture Track. */
export function nleDirectPictureTransitionCuts(
  composition: NleComposition,
  track: NlePictureTrack | NlePictureSignalTrack,
): readonly {
  readonly at: ExactTemporalValue;
  readonly outgoing: string;
  readonly incoming: string;
}[] {
  if (flattenNlePictureSpaces(composition.picture.tracks).some(space => space.tracks.some(entry => entry.id === track.id))) {
    return [];
  }
  const outgoingUsed = new Set(composition.picture.transitions.map(relation => relation.outgoing));
  const incomingUsed = new Set(composition.picture.transitions.map(relation => relation.incoming));
  const items: readonly NlePictureItem[] = track.items.toSorted((left, right) => compareExactTemporalValues(left.start, right.start));
  return items.slice(1).flatMap((incoming, index) => {
    const outgoing = items[index]!;
    if (!isNlePicturePresent(outgoing) || !outgoing.enabled || !isNlePicturePresent(incoming) || !incoming.enabled
      || outgoingUsed.has(outgoing.id) || incomingUsed.has(incoming.id)) {
      return [];
    }
    return compareExactTemporalValues(nleItemEnd(outgoing), incoming.start) === 0
      && compareExactTemporalValues(nleTransitionMaximumDuration(composition, outgoing, incoming), exactTemporalZero()) > 0
      ? [{ at: incoming.start, outgoing: outgoing.id, incoming: incoming.id }] : [];
  });
}

/** Direct cuts available for placing an Audio Crossfade on the given Audio Track. */
export function nleDirectAudioCrossfadeCuts(
  composition: NleComposition,
  track: NleAudioTrack,
): readonly {
  readonly at: ExactTemporalValue;
  readonly outgoing: string;
  readonly incoming: string;
}[] {
  const outgoingUsed = new Set(composition.audio.crossfades.map(relation => relation.outgoing));
  const incomingUsed = new Set(composition.audio.crossfades.map(relation => relation.incoming));
  const items: readonly NleAudioItem[] = track.items.toSorted((left, right) => compareExactTemporalValues(left.start, right.start));
  return items.slice(1).flatMap((incoming, index) => {
    const outgoing = items[index]!;
    if (!outgoing.enabled || !incoming.enabled
      || outgoingUsed.has(outgoing.id) || incomingUsed.has(incoming.id)) {
      return [];
    }
    return compareExactTemporalValues(nleItemEnd(outgoing), incoming.start) === 0
      && compareExactTemporalValues(nleTransitionMaximumDuration(composition, outgoing, incoming), exactTemporalZero()) > 0
      ? [{ at: incoming.start, outgoing: outgoing.id, incoming: incoming.id }] : [];
  });
}
