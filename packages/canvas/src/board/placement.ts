/**
 * Obstacle-free node placement rules for Canvas cards.
 * - `placeAround`: centred on a point, stepping outward in 8 directions (24px steps, 12px margin).
 * - `placeRightOf`: 80px right of the source, top-aligned.
 * - `placeLeftOf`: 80px left of the target, vertically centred, stepping up/down/left (80px margin).
 * - `placeRightward`: drops rightward past obstacles with 80px clearance.
 * - `placeFrom`: moves a drop box to the nearest free spot (`before` keeps it left of its target).
 * - `pasteOffset`: offsets pasted copies without overlapping same column/row edges.
 */

export type PlacementBox = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
type Size = { readonly width: number; readonly height: number };
type Step = { readonly x: number; readonly y: number };

export const cardSize = { width: 320, height: 320 } as const;
export const audioCardSize = { width: 320, height: 84 } as const;

const allDirections: readonly Step[] = [
  { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: -1, y: 1 },
  { x: -1, y: 0 }, { x: -1, y: -1 }, { x: 0, y: -1 }, { x: 1, y: -1 },
];

const beforeTargetDirections: readonly Step[] = [
  { x: 0, y: -1 }, { x: 0, y: 1 }, { x: -1, y: 0 }, { x: -1, y: -1 }, { x: -1, y: 1 },
];

const overlaps = (a: PlacementBox, b: PlacementBox) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

const padBoxes = (boxes: readonly PlacementBox[], margin: number): PlacementBox[] =>
  boxes.map(box => ({ x: box.x - margin, y: box.y - margin, width: box.width + 2 * margin, height: box.height + 2 * margin }));

const shiftBox = (box: PlacementBox, dx: number, dy: number): PlacementBox =>
  ({ ...box, x: box.x + dx, y: box.y + dy });

function directional(box: PlacementBox, obstacles: readonly PlacementBox[], step: Step, attempts: number) {
  let current = box;
  let count = 0;
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    const hits = obstacles.filter(obstacle => overlaps(current, obstacle));
    if (!hits.length) return { dx: step.x * count, dy: step.y * count, count };
    if (attempt === attempts) break;
    count += Math.max(...hits.map(obstacle => {
      const along = (span: number, value: number) => (value > 0 ? Math.ceil(span / value) : Infinity);
      const x = step.x > 0
        ? along(obstacle.x + obstacle.width - current.x, step.x)
        : step.x < 0
          ? along(current.x + current.width - obstacle.x, -step.x)
          : Infinity;
      const y = step.y > 0
        ? along(obstacle.y + obstacle.height - current.y, step.y)
        : step.y < 0
          ? along(current.y + current.height - obstacle.y, -step.y)
          : Infinity;
      return Math.max(1, Math.min(x, y));
    }));
    current = shiftBox(box, step.x * count, step.y * count);
  }
  return undefined;
}

function nearestFree(
  box: PlacementBox,
  obstacles: readonly PlacementBox[],
  directions: readonly Step[],
  size = 24,
  attempts = 200,
): PlacementBox {
  if (!obstacles.some(obstacle => overlaps(box, obstacle))) return box;
  const each = Math.floor(attempts / directions.length);
  const extra = attempts % directions.length;
  let best: { dx: number; dy: number; count: number } | undefined;
  directions.forEach((direction, index) => {
    const budget = each + (index < extra ? 1 : 0);
    if (!budget || best?.count === 1) return;
    const found = directional(box, obstacles, { x: direction.x * size, y: direction.y * size }, budget);
    if (found && (!best || found.count < best.count)) best = found;
  });
  return best ? shiftBox(box, best.dx, best.dy) : box;
}

export function placeAround(centre: { readonly x: number; readonly y: number }, size: Size, obstacles: readonly PlacementBox[]): PlacementBox {
  return nearestFree({ x: centre.x - size.width / 2, y: centre.y - size.height / 2, ...size }, padBoxes(obstacles, 12), allDirections);
}

export function placeFrom(box: PlacementBox, obstacles: readonly PlacementBox[], before = false): PlacementBox {
  return before
    ? nearestFree(box, padBoxes(obstacles, 80), beforeTargetDirections)
    : nearestFree(box, padBoxes(obstacles, 12), allDirections);
}

export function placeRightOf(source: PlacementBox, size: Size, obstacles: readonly PlacementBox[]): PlacementBox {
  return nearestFree({ x: source.x + source.width + 80, y: source.y, ...size }, padBoxes(obstacles, 12), allDirections);
}

export function placeLeftOf(target: PlacementBox, size: Size, obstacles: readonly PlacementBox[]): PlacementBox {
  return nearestFree(
    { x: target.x - 80 - size.width, y: target.y + (target.height - size.height) / 2, ...size },
    padBoxes(obstacles, 80),
    beforeTargetDirections,
  );
}

export function placeRightward(at: { readonly x: number; readonly y: number }, size: Size, obstacles: readonly PlacementBox[]): PlacementBox {
  const box: PlacementBox = { ...at, ...size };
  const widened = obstacles.map(obstacle => ({ ...obstacle, width: obstacle.width + 80 }));
  const found = directional(box, widened, { x: 1, y: 0 }, Math.max(1, widened.length));
  return found ? shiftBox(box, found.dx, 0) : box;
}

export function pasteOffset(frame: PlacementBox, obstacles: readonly PlacementBox[]): { readonly x: number; readonly y: number } {
  let dx = 20;
  let dy = 20;
  for (let round = 0; round < 100; round += 1) {
    const box = shiftBox(frame, dx, dy);
    let sameColumn = false;
    let sameRow = false;
    for (const obstacle of obstacles) {
      if (!overlaps(box, obstacle)) continue;
      sameColumn ||= Math.abs(box.x - obstacle.x) < 10 || Math.abs(box.x + box.width - (obstacle.x + obstacle.width)) < 10;
      sameRow ||= Math.abs(box.y - obstacle.y) < 10 || Math.abs(box.y + box.height - (obstacle.y + obstacle.height)) < 10;
    }
    if (!sameColumn && !sameRow) break;
    if (sameColumn) dx += 40;
    if (sameRow) dy += 40;
  }
  return { x: dx, y: dy };
}
