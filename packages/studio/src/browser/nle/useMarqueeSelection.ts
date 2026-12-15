import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { trackScrollingGesture } from "./pointer-gesture.js";
import { readHorizontalScrollLeft, readVerticalScrollTop, subscribeScrollContainer } from "./timeline-camera.js";

type Point = { readonly x: number; readonly y: number };
type Box = { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
  & Pick<CSSProperties, "borderTopColor" | "borderRightColor" | "borderBottomColor" | "borderLeftColor">;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function useMarqueeSelection({
  selection, onSelect, targetAttribute, exclude, disabled, insetLeft = 0, insetTop = 0,
  filterSelection, onBlankClick, resolveTargetsInRect, capture = trackScrollingGesture,
}: {
  readonly selection: readonly string[];
  readonly onSelect: (ids: readonly string[]) => void;
  readonly exclude?: string;
  readonly capture?: typeof trackScrollingGesture;
  readonly disabled: boolean;
  readonly insetLeft?: number;
  readonly insetTop?: number;
  readonly filterSelection?: (ids: readonly string[]) => readonly string[];
  readonly onBlankClick?: (origin: Point) => void;
} & (
  | { readonly targetAttribute: `data-${string}`; readonly resolveTargetsInRect?: never }
  | { readonly targetAttribute?: never; readonly resolveTargetsInRect: (rect: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }) => readonly string[] }
)) {
  const [box, setBox] = useState<Box>();
  const cleanupGesture = useRef<(() => void) | undefined>(undefined);
  const cancel = useCallback(() => cleanupGesture.current?.(), []);
  useEffect(() => cancel, [cancel, disabled]);

  const start = (event: PointerEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    const target = event.target;
    const candidates = `[${targetAttribute}]`;
    if (disabled || event.defaultPrevented || !event.isPrimary || event.button !== 0
      || !(target instanceof Element) || !element.contains(target)
      || (targetAttribute && target.closest(candidates)) || (exclude !== undefined && target.closest(exclude))) return;

    const viewport = () => {
      const bounds = element.getBoundingClientRect();
      const x = bounds.left + element.clientLeft;
      const y = bounds.top + element.clientTop;
      return { x, y, left: x + insetLeft, top: y + insetTop, right: x + element.clientWidth, bottom: y + element.clientHeight };
    };
    const initial = viewport();
    if (event.clientX < initial.left || event.clientX >= initial.right
      || event.clientY < initial.top || event.clientY >= initial.bottom) return;

    cancel();
    event.preventDefault();
    const additive = event.metaKey || event.ctrlKey;
    const origin = { x: event.clientX - initial.x + readHorizontalScrollLeft(element), y: event.clientY - initial.y + readVerticalScrollTop(element) };
    const startPointer = { x: event.clientX, y: event.clientY };
    let pointer = startPointer;
    let active = false;
    let hitIds: string[] | undefined;

    const locate = () => {
      active ||= Math.abs(pointer.x - startPointer.x) > 3 || Math.abs(pointer.y - startPointer.y) > 3;
      if (!active) return;

      const view = viewport();
      const originX = view.x - readHorizontalScrollLeft(element);
      const originY = view.y - readVerticalScrollTop(element);
      const viewLeft = view.left - originX, viewRight = view.right - originX;
      const viewTop = view.top - originY, viewBottom = view.bottom - originY;
      const pointerX = pointer.x - originX, pointerY = pointer.y - originY;
      const x = clamp(pointerX, viewLeft, viewRight), y = clamp(pointerY, viewTop, viewBottom);

      const left = Math.min(origin.x, x), right = Math.max(origin.x, x);
      const top = Math.min(origin.y, y), bottom = Math.max(origin.y, y);
      const visibleLeft = Math.max(left, viewLeft), visibleTop = Math.max(top, viewTop);
      const width = Math.min(right, viewRight) - visibleLeft;
      const height = Math.min(bottom, viewBottom) - visibleTop;
      // Paint only the real edges of the rectangle where they intersect the viewport.
      setBox(width > 0 && height > 0 ? {
        left: visibleLeft, top: visibleTop, width, height,
        borderTopColor: Math.min(origin.y, pointerY) < viewTop ? "transparent" : undefined,
        borderRightColor: Math.max(origin.x, pointerX) > viewRight ? "transparent" : undefined,
        borderBottomColor: Math.max(origin.y, pointerY) > viewBottom ? "transparent" : undefined,
        borderLeftColor: Math.min(origin.x, pointerX) < viewLeft ? "transparent" : undefined,
      } : undefined);

      const hits = resolveTargetsInRect !== undefined
        ? [...resolveTargetsInRect({ left, top, right, bottom })]
        : Array.from(element.querySelectorAll(candidates)).filter(candidate => {
            const bounds = candidate.getBoundingClientRect();
            return bounds.left - originX < right && bounds.right - originX > left
              && bounds.top - originY < bottom && bounds.bottom - originY > top;
          }).map(candidate => candidate.getAttribute(targetAttribute)!);
      if (hitIds !== undefined && hits.length === hitIds.length && hits.every((id, index) => id === hitIds?.[index])) return;
      hitIds = hits;
      const selected = additive ? [...new Set([...selection, ...hits])] : hits;
      onSelect(filterSelection?.(selected) ?? selected);
    };
    const move = (next: globalThis.PointerEvent) => {
      pointer = { x: next.clientX, y: next.clientY };
      locate();
    };
    let unsubscribeScroll: (() => void) | undefined;
    const cleanup = () => {
      unsubscribeScroll?.();
      unsubscribeScroll = undefined;
      setBox(undefined);
      cleanupGesture.current = undefined;
    };
    const up = (next: globalThis.PointerEvent) => {
      move(next);
      cleanup();
      if (!active && !additive) onBlankClick?.(origin);
    };
    cleanupGesture.current = capture(element, event.pointerId, { move, release: up, cancel: reason => {
      cleanup();
      if (reason !== "scope") onSelect(selection);
    } }, {
      viewport: () => element,
      active: () => active,
      horizontal: { insetStart: insetLeft },
      vertical: { insetStart: insetTop },
    });
    if (!additive) onSelect([]);
    unsubscribeScroll = subscribeScrollContainer(element, locate);
    return true;
  };
  return { box, start, cancel };
}
