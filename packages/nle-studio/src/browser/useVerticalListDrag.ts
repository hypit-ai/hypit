import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { blurPointerEditFocus, trackPointerGesture } from "./pointer-gesture.js";

type DragPreview = { place(top: number): void; remove(): void };

export function useVerticalListDrag<T extends HTMLElement>({ enabled, order, rowSelector, scrollSelector, previewRow, onMove }: {
  readonly enabled: boolean;
  readonly order: string;
  readonly rowSelector: string;
  readonly scrollSelector?: string;
  readonly previewRow?: (row: HTMLElement) => DragPreview;
  readonly onMove: (from: number, to: number) => void;
}) {
  const list = useRef<T>(null);
  const cancel = useRef<() => void>(undefined);
  useLayoutEffect(() => () => cancel.current?.(), [enabled, order]);

  function startDrag(event: ReactPointerEvent<HTMLButtonElement>, from: number) {
    const stack = list.current;
    if (!enabled || stack === null || event.button !== 0 || !event.isPrimary) return;
    cancel.current?.();
    const rows = Array.from(stack.querySelectorAll<HTMLElement>(rowSelector));
    const row = rows[from];
    if (row === undefined || rows.length < 2) return;
    const viewport = (scrollSelector === undefined ? stack : stack.closest<HTMLElement>(scrollSelector)) ?? stack;
    const handle = event.currentTarget;
    event.preventDefault();
    blurPointerEditFocus(handle);
    const listTop = stack.getBoundingClientRect().top;
    const scrollTop = viewport === stack ? stack.scrollTop : 0;
    const boxes = rows.map(entry => entry.getBoundingClientRect());
    const selected = boxes[from]!;
    const centers = boxes.filter((_, index) => index !== from).map(box => box.top + box.height / 2);
    const precedingGap = from > 0 ? selected.top - boxes[from - 1]!.bottom : 0;
    const followingGap = from < rows.length - 1 ? boxes[from + 1]!.top - selected.bottom : 0;
    const minOffset = boxes[0]!.top - selected.top;
    const maxOffset = boxes.at(-1)!.bottom - selected.bottom;
    const startY = event.clientY;
    let clientX = event.clientX;
    let clientY = startY;
    let destination = from;
    let dragging = false;
    let animation = 0;
    let preview: DragPreview | undefined;

    const locate = () => {
      if (!dragging) return;
      const stackShift = listTop - stack.getBoundingClientRect().top + (viewport === stack ? stack.scrollTop - scrollTop : 0);
      const pointerOffset = clientY - startY + stackShift;
      const offset = Math.max(minOffset, Math.min(maxOffset, pointerOffset));
      const center = selected.top + pointerOffset + selected.height / 2;
      preview?.place(selected.top + clientY - startY);
      while (destination > 0 && center < centers[destination - 1]! - 4) destination--;
      while (destination < centers.length && center > centers[destination]! + 4) destination++;
      for (const [index, entry] of rows.entries()) {
        const shift = index === from ? offset
          : from < index && index <= destination ? -(selected.height + followingGap)
          : destination <= index && index < from ? selected.height + precedingGap : 0;
        entry.style.setProperty("--nle-order-offset", `${shift}px`);
      }
    };
    const scroll = () => {
      const rect = viewport.getBoundingClientRect();
      const distance = clientY < rect.top + 22 ? clientY - rect.top - 22
        : clientY > rect.bottom - 22 ? clientY - rect.bottom + 22 : 0;
      if (clientX >= rect.left && clientX <= rect.right && distance !== 0) {
        viewport.scrollTop += Math.sign(distance) * Math.min(10, Math.abs(distance) / 3);
      }
      animation = requestAnimationFrame(scroll);
    };
    const move = (next: PointerEvent) => {
      clientX = next.clientX;
      clientY = next.clientY;
      if (!dragging && Math.abs(clientY - startY) > 4) {
        dragging = true;
        preview = previewRow?.(row);
        stack.setAttribute("data-reordering", "");
        row.setAttribute("data-dragged", "");
        animation = requestAnimationFrame(scroll);
      }
      locate();
    };
    const cleanup = () => {
      cancelAnimationFrame(animation);
      viewport.removeEventListener("scroll", locate);
      preview?.remove();
      stack.removeAttribute("data-reordering");
      row.removeAttribute("data-dragged");
      rows.forEach(entry => entry.style.removeProperty("--nle-order-offset"));
      cancel.current = undefined;
    };
    cancel.current = trackPointerGesture(handle, event.pointerId, {
      move,
      release: next => {
        move(next);
        const bounds = stack.getBoundingClientRect(), visible = viewport.getBoundingClientRect();
        const inside = clientX >= bounds.left - 6 && clientX <= bounds.right + 6
          && clientY >= Math.max(bounds.top, visible.top) - 6 && clientY <= Math.min(bounds.bottom, visible.bottom) + 6;
        cleanup();
        if (dragging && inside && destination !== from) onMove(from, destination);
      },
      cancel: cleanup,
    });
    viewport.addEventListener("scroll", locate, { passive: true });
  }
  return { list, startDrag };
}
