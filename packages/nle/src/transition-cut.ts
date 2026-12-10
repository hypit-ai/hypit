import {
  addExactTemporalValues, compareExactTemporalValues, exactTemporalZero, scaleExactTemporalValue, subtractExactTemporalValues,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import { isNleAudioPresent, isNlePicturePresent, nleItemEnd } from "./project.js";
import type { NleComposition, NleItem, NleTrack } from "./types.js";

/** A Transition owns a centered window on the cut between its Items. */
export function nleTransitionWindow(cut: ExactTemporalValue, duration: ExactTemporalValue) {
  const half = scaleExactTemporalValue(duration, { numerator: 1, denominator: 2 });
  return { start: subtractExactTemporalValues(cut, half), end: addExactTemporalValues(cut, half) };
}

/** A split may touch a Transition window's boundary while preserving its entire half on the edge fragment. */
export function nleSplitTransitionBlocker(composition: NleComposition, item: NleItem, at: ExactTemporalValue) {
  return composition.transitions.find(value => {
    if (value.outgoing === item.id) {
      return compareExactTemporalValues(at, nleTransitionWindow(nleItemEnd(item), value.duration).start) > 0;
    }
    if (value.incoming === item.id) {
      return compareExactTemporalValues(at, nleTransitionWindow(item.start, value.duration).end) < 0;
    }
    return false;
  });
}

/** Available centered window after reserving each endpoint's other Transition. */
export function nleTransitionMaximumDuration(
  composition: NleComposition,
  outgoing: NleItem,
  incoming: NleItem,
) {
  const twice = { numerator: 2, denominator: 1 };
  const before = composition.transitions.find(value => value.incoming === outgoing.id);
  const after = composition.transitions.find(value => value.outgoing === incoming.id);
  const left = scaleExactTemporalValue(outgoing.duration, twice);
  const right = scaleExactTemporalValue(incoming.duration, twice);
  const availableLeft = before === undefined ? left : subtractExactTemporalValues(left, before.duration);
  const availableRight = after === undefined ? right : subtractExactTemporalValues(right, after.duration);
  return compareExactTemporalValues(availableLeft, availableRight) <= 0 ? availableLeft : availableRight;
}

/** Cuts available for creating a Transition on the given Track. */
export function nleDirectTransitionCuts(
  composition: NleComposition,
  track: NleTrack,
): readonly {
  readonly at: ExactTemporalValue;
  readonly medium: "picture" | "audio";
  readonly outgoing: string;
  readonly incoming: string;
}[] {
  const medium = track.kind;
  const matteSources = medium === "picture"
    ? new Set(composition.mattes.map(relation => relation.matte))
    : undefined;
  const outgoingUsed = new Set(composition.transitions.map(relation => relation.outgoing));
  const incomingUsed = new Set(composition.transitions.map(relation => relation.incoming));
  const items = track.items.toSorted((left, right) => compareExactTemporalValues(left.start, right.start));
  const eligible = (item: NleItem) => medium === "picture"
    ? isNlePicturePresent(item) && item.enabled && !matteSources!.has(item.id)
    : isNleAudioPresent(item) && item.enabled;
  return items.slice(1).flatMap((incoming, index) => {
    const outgoing = items[index]!;
    if (!eligible(outgoing) || !eligible(incoming) || outgoingUsed.has(outgoing.id) || incomingUsed.has(incoming.id)) {
      return [];
    }
    return compareExactTemporalValues(nleItemEnd(outgoing), incoming.start) === 0
      && compareExactTemporalValues(nleTransitionMaximumDuration(composition, outgoing, incoming), exactTemporalZero()) > 0
      ? [{ at: incoming.start, medium, outgoing: outgoing.id, incoming: incoming.id }] : [];
  });
}
