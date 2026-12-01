type CurvePoint = { readonly x: number; readonly y: number };

function weightedTangent(left: number, right: number, leftWidth: number, rightWidth: number): number {
  if (left * right <= 0) return 0;
  const a = 2 * rightWidth + leftWidth, b = rightWidth + 2 * leftWidth;
  return (a + b) / (a / left + b / right);
}

/** Shape-preserving cubic interpolation for a strictly ordered sequence of at least two points. */
export function evaluateShapePreservingCurve(points: readonly CurvePoint[], circular = false): (x: number) => number {
  const widths = points.slice(1).map((next, index) => next.x - points[index]!.x);
  const slopes = widths.map((width, index) => (points[index + 1]!.y - points[index]!.y) / width);
  const first = slopes[0]!, last = slopes.at(-1)!;
  const boundary = circular ? weightedTangent(last, first, widths.at(-1)!, widths[0]!) : undefined;
  const tangents = points.map((_, index) => {
    if (index === 0) return boundary ?? first;
    if (index === points.length - 1) return boundary ?? last;
    return weightedTangent(slopes[index - 1]!, slopes[index]!, widths[index - 1]!, widths[index]!);
  });
  return x => {
    const right = points.findIndex(point => point.x > x);
    if (right <= 0) return right === 0 ? points[0]!.y : points.at(-1)!.y;
    const left = right - 1;
    const width = widths[left]!;
    const t = (x - points[left]!.x) / width;
    const y0 = points[left]!.y, y1 = points[right]!.y;
    const m0 = tangents[left]! * width, m1 = tangents[right]! * width;
    return y0 + t * (m0 + t * (3 * (y1 - y0) - 2 * m0 - m1 + t * (2 * (y0 - y1) + m0 + m1)));
  };
}
