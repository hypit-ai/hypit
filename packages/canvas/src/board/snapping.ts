/**
 * Alignment snapping while nodes move: start, centre, and end of each moving card snap to other
 * cards within 5 screen pixels, holding active alignment until 8 screen pixels away.
 */

export type SnapBox = { readonly id: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number };
export type SnapAnchor = "start" | "center" | "end";
export type SnapAxis = "x" | "y";
export type SnapRelation = {
  readonly axis: SnapAxis;
  readonly subjectId: string;
  readonly subjectAnchor: SnapAnchor;
  readonly targetId: string;
  readonly targetAnchor: SnapAnchor;
  readonly offset: number;
};
export type SnapGuide = { readonly id: string; readonly axis: SnapAxis; readonly coordinate: number; readonly start: number; readonly end: number };
export type SnapState = { readonly x?: SnapRelation | undefined; readonly y?: SnapRelation | undefined };

const anchors: readonly SnapAnchor[] = ["start", "center", "end"];
const enterTolerance = 5;
const releaseTolerance = 8;

function anchorValue(box: SnapBox, axis: SnapAxis, anchor: SnapAnchor): number {
  const start = axis === "x" ? box.x : box.y;
  const size = axis === "x" ? box.width : box.height;
  return anchor === "start" ? start : anchor === "center" ? start + size / 2 : start + size;
}

function relationsAt(subjects: readonly SnapBox[], targets: readonly SnapBox[], axis: SnapAxis, offset: number): SnapRelation[] {
  const found: SnapRelation[] = [];
  for (const subject of subjects) {
    for (const subjectAnchor of anchors) {
      const value = anchorValue(subject, axis, subjectAnchor) + offset;
      for (const target of targets) {
        for (const targetAnchor of anchors) {
          if (Math.abs(anchorValue(target, axis, targetAnchor) - value) <= 1e-6) {
            found.push({ axis, subjectId: subject.id, subjectAnchor, targetId: target.id, targetAnchor, offset });
          }
        }
      }
    }
  }
  return found;
}

function resolveAxis(
  subjects: readonly SnapBox[],
  targets: readonly SnapBox[],
  axis: SnapAxis,
  zoom: number,
  active?: SnapRelation,
): SnapRelation | undefined {
  if (active) {
    const subject = subjects.find(box => box.id === active.subjectId);
    const target = targets.find(box => box.id === active.targetId);
    if (subject && target) {
      const offset = anchorValue(target, axis, active.targetAnchor) - anchorValue(subject, axis, active.subjectAnchor);
      if (Math.abs(offset) <= releaseTolerance / zoom) return { ...active, offset };
    }
  }
  let best: SnapRelation | undefined;
  for (const subject of subjects) {
    for (const subjectAnchor of anchors) {
      const value = anchorValue(subject, axis, subjectAnchor);
      for (const target of targets) {
        for (const targetAnchor of anchors) {
          const offset = anchorValue(target, axis, targetAnchor) - value;
          const rank = Math.abs(offset) + (subjectAnchor === targetAnchor ? 0 : 1e-6);
          if (
            Math.abs(offset) <= enterTolerance / zoom
            && (!best || rank < Math.abs(best.offset) + (best.subjectAnchor === best.targetAnchor ? 0 : 1e-6))
          ) {
            best = { axis, subjectId: subject.id, subjectAnchor, targetId: target.id, targetAnchor, offset };
          }
        }
      }
    }
  }
  return best;
}

function guideFor(relation: SnapRelation, subject: SnapBox, target: SnapBox): SnapGuide {
  const across: SnapAxis = relation.axis === "x" ? "y" : "x";
  const coordinate = anchorValue(target, relation.axis, relation.targetAnchor);
  const start = Math.min(anchorValue(subject, across, "start"), anchorValue(target, across, "start"));
  const end = Math.max(anchorValue(subject, across, "end"), anchorValue(target, across, "end"));
  return { id: `${relation.axis}:${coordinate}:${start}:${end}`, axis: relation.axis, coordinate, start, end };
}

export function resolveSnap(
  subjects: readonly SnapBox[],
  targets: readonly SnapBox[],
  zoom: number,
  state: SnapState,
): { readonly offset: { readonly x: number; readonly y: number }; readonly guides: readonly SnapGuide[]; readonly state: SnapState } {
  const x = resolveAxis(subjects, targets, "x", zoom, state.x);
  const y = resolveAxis(subjects, targets, "y", zoom, state.y);
  const offset = { x: x?.offset ?? 0, y: y?.offset ?? 0 };
  const moved = subjects.map(box => ({ ...box, x: box.x + offset.x, y: box.y + offset.y }));
  const guides = new Map<string, SnapGuide>();
  for (const active of [x, y]) {
    if (!active) continue;
    const activeTarget = targets.find(box => box.id === active.targetId);
    if (!activeTarget) continue;
    const coordinate = anchorValue(activeTarget, active.axis, active.targetAnchor);
    for (const relation of relationsAt(subjects, targets, active.axis, active.offset)) {
      const subject = moved.find(box => box.id === relation.subjectId);
      const target = targets.find(box => box.id === relation.targetId);
      if (!subject || !target) continue;
      const guide = guideFor(relation, subject, target);
      if (Math.abs(guide.coordinate - coordinate) > 1e-6) continue;
      const key = `${guide.axis}:${coordinate.toFixed(6)}`;
      const same = guides.get(key);
      guides.set(key, {
        ...guide,
        coordinate,
        id: key,
        start: Math.min(same?.start ?? guide.start, guide.start),
        end: Math.max(same?.end ?? guide.end, guide.end),
      });
    }
  }
  return { offset, guides: [...guides.values()], state: { x, y } };
}
