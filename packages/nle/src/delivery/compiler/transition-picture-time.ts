import {
  addExactTemporalValues, addRational, compareExactTemporalValues, compareRational, divideRational,
  evaluateTemporalMap, exactTemporalRational, exactTemporalZero, extrapolateTemporalMapPieceRange,
  isAffineTemporalMapPiece, multiplyRational, rational, scaleExactTemporalValue, sliceTemporalMapPieces,
  subtractExactTemporalValues, subtractRational,
  type ExactTemporalValue, type LocalTemporalDomain, type TemporalCubicMapPiece, type TemporalMapPiece,
  type TemporalMapSide, type TemporalRange,
} from "@hypit/temporal/algebra";
import { projectNleTime, type NleTimeMapping } from "../../index.js";
import type { NleTransitionPictureEdgeRoom } from "./types.js";

const zero = exactTemporalZero();
const forward = { numerator: 1, denominator: 1 };
const stopped = { numerator: 0, denominator: 1 };

function minimum(left: ExactTemporalValue, right: ExactTemporalValue): ExactTemporalValue {
  return compareExactTemporalValues(left, right) <= 0 ? left : right;
}

function maximum(left: ExactTemporalValue, right: ExactTemporalValue): ExactTemporalValue {
  return compareExactTemporalValues(left, right) >= 0 ? left : right;
}

function sideAt(edge: "start" | "end"): TemporalMapSide {
  return edge === "start" ? "after" : "before";
}

/** Select the Item's clock over a Picture window, holding at either authored edge. */
export function pictureItemClock(itemDuration: ExactTemporalValue, range: TemporalRange): readonly TemporalMapPiece[] {
  const pieces: TemporalMapPiece[] = [];
  const first = compareExactTemporalValues(range.start, zero) < 0 ? zero : range.start;
  const last = minimum(itemDuration, range.end);
  const bodyStart = subtractExactTemporalValues(first, range.start);
  const bodyEnd = subtractExactTemporalValues(last, range.start);
  const duration = subtractExactTemporalValues(range.end, range.start);
  if (compareExactTemporalValues(bodyStart, zero) > 0) {
    pieces.push({ target: { start: zero, end: bodyStart }, sourceAtStart: zero, rate: stopped });
  }
  pieces.push({ target: { start: bodyStart, end: bodyEnd }, sourceAtStart: first, rate: forward });
  if (compareExactTemporalValues(bodyEnd, duration) < 0) {
    pieces.push({
      target: { start: bodyEnd, end: duration }, sourceAtStart: itemDuration, rate: stopped, holdSide: "before",
    });
  }
  return pieces;
}

/** Continue the edge tangent as a straight cubic with bounded, explicitly encoded endpoints. */
function extendCubicPicture(
  piece: TemporalCubicMapPiece,
  edge: "start" | "end",
  target: TemporalRange,
  available: TemporalRange,
  sampleSide: TemporalMapSide,
  reportMovingRoom?: (edge: "start" | "end", room: NleTransitionPictureEdgeRoom) => void,
): TemporalMapPiece[] {
  const before = edge === "start";
  const sample = before ? piece.sourceAtStart : piece.sourceAtEnd;
  const sampleTime = exactTemporalRational(sample);
  const control = exactTemporalRational(before ? piece.sourceControl1 : piece.sourceControl2);
  const delta = subtractRational(sampleTime, control);
  const length = subtractRational(exactTemporalRational(piece.target.end), exactTemporalRational(piece.target.start));
  const slope = divideRational(multiplyRational(delta, rational(3n)), length);
  if (slope.numerator === 0n) {
    reportMovingRoom?.(edge, { duration: zero });
    return [{ target, sourceAtStart: sample, rate: stopped, holdSide: sampleSide }];
  }
  const positive = slope.numerator > 0n;
  const limit = positive ? available.end : available.start;
  const movingRoom = divideRational(subtractRational(exactTemporalRational(limit), sampleTime), slope);
  reportMovingRoom?.(edge, { duration: projectNleTime(movingRoom) });
  const start = exactTemporalRational(target.start);
  const end = exactTemporalRational(target.end);
  const amount = subtractRational(end, start);
  const needsHold = compareRational(amount, movingRoom) > 0;
  const edgeAt = !needsHold ? (before ? target.start : target.end)
    : projectNleTime(before ? subtractRational(end, movingRoom) : addRational(start, movingRoom));
  const moving = before ? { start: edgeAt, end: target.end } : { start: target.start, end: edgeAt };
  if (compareExactTemporalValues(moving.start, moving.end) >= 0) {
    return [{ target, sourceAtStart: sample, rate: stopped, holdSide: sampleSide }];
  }
  const projected = needsHold ? limit : projectNleTime(addRational(sampleTime, multiplyRational(amount, slope)));
  const extreme = positive ? maximum(sample, minimum(projected, limit)) : minimum(sample, maximum(projected, limit));
  const sourceAtStart = before ? extreme : sample;
  const sourceAtEnd = before ? sample : extreme;
  const from = exactTemporalRational(sourceAtStart);
  const third = divideRational(subtractRational(exactTemporalRational(sourceAtEnd), from), rational(3n));
  const low = minimum(sourceAtStart, sourceAtEnd);
  const high = maximum(sourceAtStart, sourceAtEnd);
  const clamp = (value: ExactTemporalValue) => maximum(low, minimum(value, high));
  const control1 = clamp(projectNleTime(addRational(from, third)));
  const control2 = clamp(projectNleTime(addRational(from, multiplyRational(third, rational(2n)))));
  const result: TemporalMapPiece[] = [{
    target: moving,
    sourceAtStart,
    sourceAtEnd,
    sourceControl1: control1,
    sourceControl2: third.numerator < 0n ? minimum(control1, control2) : maximum(control1, control2),
  }];
  const hold = before ? { start: target.start, end: edgeAt } : { start: edgeAt, end: target.end };
  if (compareExactTemporalValues(hold.start, hold.end) < 0) {
    result.push({ target: hold, sourceAtStart: extreme, rate: stopped, holdSide: positive ? "before" : "after" });
  }
  return result;
}

/** Select the Picture window, extending the source motion at either edge and holding its last readable side. */
export function selectItemPictureSource(
  mapping: NleTimeMapping, local: LocalTemporalDomain, source: LocalTemporalDomain, range: TemporalRange,
  readable: readonly TemporalRange[] = [{ start: zero, end: source.duration }],
  reportMovingRoom?: (edge: "start" | "end", room: NleTransitionPictureEdgeRoom) => void,
): NleTimeMapping {
  const extensions = (edge: "start" | "end", outside: ExactTemporalValue): TemporalMapPiece[] => {
    const before = edge === "start";
    const boundary = before ? zero : local.duration;
    const amount = before ? subtractExactTemporalValues(boundary, outside) : subtractExactTemporalValues(outside, boundary);
    if (compareExactTemporalValues(amount, zero) <= 0) return [];
    const piece = before ? mapping.pieces[0] : mapping.pieces.at(-1);
    if (piece === undefined) return [];
    const sample = evaluateTemporalMap({ stages: [{ target: local, source, pieces: mapping.pieces }] }, boundary, sideAt(edge));
    if (sample === undefined) return [];
    const available = readable.find(window => {
      const start = compareExactTemporalValues(sample.position, window.start);
      const end = compareExactTemporalValues(sample.position, window.end);
      return sample.sourceSide === "before" ? start > 0 && end <= 0 : start >= 0 && end < 0;
    });
    if (available === undefined) return [];
    if (!isAffineTemporalMapPiece(piece)) {
      const start = before ? outside : boundary;
      const end = before ? boundary : outside;
      return extendCubicPicture(piece, edge, {
        start: subtractExactTemporalValues(start, range.start),
        end: subtractExactTemporalValues(end, range.start),
      }, available, sample.sourceSide, reportMovingRoom);
    }
    const rate = piece.rate;
    const result: TemporalMapPiece[] = [];
    if (piece.wrap !== undefined && rate.numerator !== 0) {
      result.push(extrapolateTemporalMapPieceRange(piece, before ? { start: outside, end: boundary } : { start: boundary, end: outside }));
    } else if (rate.numerator === 0) {
      reportMovingRoom?.(edge, { duration: zero });
      result.push({
        target: before ? { start: outside, end: boundary } : { start: boundary, end: outside },
        sourceAtStart: sample.position, rate: stopped, holdSide: sample.sourceSide,
      });
    } else {
      const towardSourceEnd = before ? rate.numerator < 0 : rate.numerator > 0;
      const room = towardSourceEnd ? subtractExactTemporalValues(available.end, sample.position)
        : subtractExactTemporalValues(sample.position, available.start);
      const sourceToTarget = {
        numerator: rate.denominator, denominator: Math.abs(rate.numerator),
      };
      const movingRoom = scaleExactTemporalValue(room, sourceToTarget);
      const totalRoom = scaleExactTemporalValue(subtractExactTemporalValues(available.end, available.start), sourceToTarget);
      const oppositeRoom = subtractExactTemporalValues(totalRoom, movingRoom);
      // A Roll may extend this affine piece toward its source limit, or shorten it as far as its other edge.
      const roll = before ? {
        start: subtractExactTemporalValues(zero, movingRoom),
        end: minimum(oppositeRoom, subtractExactTemporalValues(piece.target.end, boundary)),
      } : {
        start: subtractExactTemporalValues(zero, minimum(oppositeRoom, subtractExactTemporalValues(boundary, piece.target.start))),
        end: movingRoom,
      };
      reportMovingRoom?.(edge, { duration: movingRoom, roll });
      const readable = minimum(amount, movingRoom);
      const edgeAt = before ? subtractExactTemporalValues(boundary, readable) : addExactTemporalValues(boundary, readable);
      const edgeSource = addExactTemporalValues(sample.position, scaleExactTemporalValue(
        subtractExactTemporalValues(edgeAt, boundary), rate,
      ));
      if (compareExactTemporalValues(readable, zero) > 0) {
        result.push({
          target: before ? { start: edgeAt, end: boundary } : { start: boundary, end: edgeAt },
          sourceAtStart: before ? edgeSource : sample.position,
          rate,
        });
      }
      if (compareExactTemporalValues(readable, amount) < 0) {
        result.push({
          target: before ? { start: outside, end: edgeAt } : { start: edgeAt, end: outside },
          sourceAtStart: edgeSource, rate: stopped, holdSide: towardSourceEnd ? "before" : "after",
        });
      }
    }
    return result.map(value => ({
      ...value,
      target: {
        start: subtractExactTemporalValues(value.target.start, range.start),
        end: subtractExactTemporalValues(value.target.end, range.start),
      },
    }));
  };
  return {
    pieces: [
      ...extensions("start", range.start),
      ...sliceTemporalMapPieces(mapping.pieces, range, projectNleTime),
      ...extensions("end", range.end),
    ].sort((a, b) => compareExactTemporalValues(a.target.start, b.target.start)),
    ...(mapping.posterize === undefined ? {} : { posterize: structuredClone(mapping.posterize) }),
  };
}
