/**
 * Browser-local helpers for painting one rounded union around laid-out inline rectangles.
 *
 * Components decide which elements participate and when. The terminal helper only measures factual
 * browser layout and traces the exterior; it owns no Caption, NLE or semantic identity.
 */
export const htmlLineUnionRuntime = String.raw`
const hypitMeasureLineUnion = (container, svg, elements) => {
  const screen = svg.getScreenCTM();
  if (screen === null) throw new Error('HTML text geometry requires an attached SVG plane.');
  const { a, b, c, d } = screen;
  const inverse = new DOMMatrix([a, b, c, d, 0, 0]).inverse();
  if (!Number.isFinite(inverse.a)) throw new Error('HTML text geometry requires an invertible SVG plane.');
  const original = container.style.transform;
  const composed = getComputedStyle(container).transform;
  const measurements = new Map();
  // Range rectangles are viewport bounding boxes. Cancel the visual plane's linear
  // transform before measuring so rotation and scale cannot distort local glyph bounds.
  container.style.transform = (composed === 'none' ? '' : composed + ' ') + inverse;
  try {
    const origin = svg.getBoundingClientRect();
    for (const element of elements) {
      const range = document.createRange();
      range.selectNodeContents(element);
      measurements.set(element, Array.from(range.getClientRects())
        .filter(rect => rect.width > 0 && rect.height > 0)
        .map(rect => ({
          left: rect.left - origin.left,
          right: rect.right - origin.left,
          top: rect.top - origin.top,
          bottom: rect.bottom - origin.top,
        })));
    }
  } finally {
    container.style.transform = original;
  }
  return measurements;
};

const hypitLineUnionRectangles = (measurements, elements, paddingX, paddingY, borderWidth) => {
  const collected = [];
  for (const element of elements) {
    for (const rect of measurements.get(element) ?? []) collected.push(rect);
  }
  collected.sort((left, right) => ((left.top + left.bottom) / 2) - ((right.top + right.bottom) / 2));
  const lines = [];
  for (const rect of collected) {
    let matched;
    for (const line of lines) {
      const overlap = Math.min(line.bottom, rect.bottom) - Math.max(line.top, rect.top);
      const minHeight = Math.min(line.bottom - line.top, rect.bottom - rect.top);
      if (minHeight > 0 && overlap > minHeight * 0.45) {
        matched = line;
        break;
      }
    }
    if (matched === undefined) lines.push({ ...rect });
    else {
      matched.left = Math.min(matched.left, rect.left);
      matched.right = Math.max(matched.right, rect.right);
      matched.top = Math.min(matched.top, rect.top);
      matched.bottom = Math.max(matched.bottom, rect.bottom);
    }
  }
  return lines.map(rect => ({
    left: rect.left - paddingX - borderWidth / 2,
    right: rect.right + paddingX + borderWidth / 2,
    top: rect.top - paddingY - borderWidth / 2,
    bottom: rect.bottom + paddingY + borderWidth / 2,
  }));
};

const hypitLineUnionOutline = (rectangles, authoredRadius) => {
  if (rectangles.length === 0) return '';
  const xs = [...new Set(rectangles.flatMap(rect => [rect.left, rect.right]))].sort((left, right) => left - right);
  const ys = [...new Set(rectangles.flatMap(rect => [rect.top, rect.bottom]))].sort((left, right) => left - right);
  const cells = ys.slice(1).map((_, y) => xs.slice(1).map((_, x) => rectangles.some(rect =>
    rect.left <= xs[x] && rect.right >= xs[x + 1] && rect.top <= ys[y] && rect.bottom >= ys[y + 1])));
  const edges = new Map();
  const key = (x, y) => x + ',' + y;
  const add = (x, y, endX, endY) => {
    const id = key(x, y);
    const values = edges.get(id) || [];
    values.push([endX, endY]);
    edges.set(id, values);
  };
  for (let y = 0; y < cells.length; y += 1) for (let x = 0; x < cells[y].length; x += 1) {
    if (!cells[y][x]) continue;
    if (!cells[y - 1]?.[x]) add(x, y, x + 1, y);
    if (!cells[y]?.[x + 1]) add(x + 1, y, x + 1, y + 1);
    if (!cells[y + 1]?.[x]) add(x + 1, y + 1, x, y + 1);
    if (!cells[y]?.[x - 1]) add(x, y + 1, x, y);
  }
  const contours = [];
  while (edges.size > 0) {
    const start = edges.keys().next().value.split(',').map(Number);
    const points = [];
    let current = start;
    let previous;
    do {
      points.push([xs[current[0]], ys[current[1]]]);
      const id = key(...current);
      const next = edges.get(id);
      let index = 0;
      if (next.length > 1 && previous !== undefined) {
        const dx = current[0] - previous[0];
        const dy = current[1] - previous[1];
        index = next.findIndex(point => dx * (point[1] - current[1]) - dy * (point[0] - current[0]) > 0);
        if (index < 0) index = 0;
      }
      const target = next.splice(index, 1)[0];
      if (next.length === 0) edges.delete(id);
      previous = current;
      current = target;
    } while (current[0] !== start[0] || current[1] !== start[1]);
    const corners = points.filter((point, index) => {
      const before = points[(index + points.length - 1) % points.length];
      const after = points[(index + 1) % points.length];
      return (point[0] - before[0]) * (after[1] - point[1])
        !== (point[1] - before[1]) * (after[0] - point[0]);
    });
    const rounded = corners.map((point, index) => {
      const before = corners[(index + corners.length - 1) % corners.length];
      const after = corners[(index + 1) % corners.length];
      const beforeLength = Math.hypot(point[0] - before[0], point[1] - before[1]);
      const afterLength = Math.hypot(after[0] - point[0], after[1] - point[1]);
      const radius = Math.min(authoredRadius, beforeLength / 2, afterLength / 2);
      return {
        start: [point[0] + (before[0] - point[0]) * radius / beforeLength,
          point[1] + (before[1] - point[1]) * radius / beforeLength],
        end: [point[0] + (after[0] - point[0]) * radius / afterLength,
          point[1] + (after[1] - point[1]) * radius / afterLength],
        radius,
        turn: (point[0] - before[0]) * (after[1] - point[1])
          - (point[1] - before[1]) * (after[0] - point[0]),
      };
    });
    contours.push(rounded.map((corner, index) => (index === 0 ? 'M' : 'L') + corner.start.join(' ')
      + (corner.radius > 0 ? 'A' + corner.radius + ' ' + corner.radius + ' 0 0 '
        + (corner.turn > 0 ? 1 : 0) + ' ' + corner.end.join(' ') : '')).join(' ') + 'Z');
  }
  return contours.join(' ');
};

const hypitPaintLineUnion = (path, container, elements, treatment) => {
  const runs = Array.from(elements);
  const measurements = hypitMeasureLineUnion(container, path.ownerSVGElement, runs);
  path.setAttribute('fill', treatment.background);
  path.setAttribute('stroke', treatment.borderColor);
  path.setAttribute('stroke-width', String(treatment.borderWidth));
  path.setAttribute('d', hypitLineUnionOutline(hypitLineUnionRectangles(
    measurements,
    runs,
    treatment.paddingX,
    treatment.paddingY,
    treatment.borderWidth,
  ), treatment.borderRadius));
};
`;
