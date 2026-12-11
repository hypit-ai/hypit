import { trackPointerGesture } from "./pointer-gesture.js";
import type { NleTimelineSceneTrack } from "@hypit/nle/surface";
import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { useGestureOrder } from "./useGestureOrder.js";
import { labelWidth, rulerHeight, timelineStartPadding } from "./timelineGeometry.js";

type DropPosition = { readonly trackId: string; readonly top?: number };

function makeTrackGhost(source: HTMLElement, viewport: HTMLDivElement, host: HTMLElement) {
  const clip = document.createElement("div");
  clip.className = "nle-track-ghost-viewport";
  clip.setAttribute("aria-hidden", "true");
  clip.inert = true;
  clip.style.setProperty("--nle-timeline-label-width", `${labelWidth}px`);
  clip.style.setProperty("--nle-timeline-start-padding", `${timelineStartPadding}px`);

  const row = source.cloneNode(true) as HTMLElement;
  row.classList.add("nle-track-ghost");
  row.removeAttribute("data-track-id");
  row.style.width = `${source.offsetWidth}px`;
  row.style.transform = "none";
  row.style.removeProperty("opacity");
  row.querySelectorAll("[id]").forEach(element => element.removeAttribute("id"));
  // Snapshot the track band from the single timeline Canvas into the ghost's content slot.
  const timelineCanvas = viewport.querySelector<HTMLCanvasElement>("canvas.nle-timeline-canvas");
  const contentSlot = row.querySelector<HTMLElement>(".nle-track-content");
  if (timelineCanvas !== null && contentSlot !== null && timelineCanvas.width > 0 && timelineCanvas.height > 0) {
    const sourceRect = source.getBoundingClientRect();
    const canvasRect = timelineCanvas.getBoundingClientRect();
    if (canvasRect.width > 0 && canvasRect.height > 0 && sourceRect.height > 0) {
      const dprX = timelineCanvas.width / canvasRect.width;
      const dprY = timelineCanvas.height / canvasRect.height;
      const visibleTop = Math.max(canvasRect.top, sourceRect.top);
      const visibleBottom = Math.min(canvasRect.bottom, sourceRect.bottom);
      const visibleH = visibleBottom - visibleTop;
      if (visibleH > 0) {
        const sy = Math.max(0, Math.round((visibleTop - canvasRect.top) * dprY));
        const sh = Math.min(timelineCanvas.height - sy, Math.round(visibleH * dprY));
        const sw = timelineCanvas.width;
        if (sw > 0 && sh > 0) {
          const snapshot = document.createElement("canvas");
          snapshot.width = sw;
          snapshot.height = sh;
          snapshot.getContext("2d")?.drawImage(timelineCanvas, 0, sy, sw, sh, 0, 0, sw, sh);
          Object.assign(snapshot.style, {
            position: "absolute",
            left: `${viewport.scrollLeft - timelineStartPadding}px`,
            top: `${visibleTop - sourceRect.top - 3}px`,
            width: `${sw / dprX}px`,
            height: `${sh / dprY}px`,
            pointerEvents: "none",
          });
          contentSlot.append(snapshot);
        }
      }
    }
  }
  clip.append(row);
  host.append(clip);
  return {
    remove: () => clip.remove(),
    place(viewport: HTMLDivElement, top: number) {
      const bounds = viewport.getBoundingClientRect();
      const clipTop = bounds.top + rulerHeight;
      clip.style.left = `${bounds.left}px`;
      clip.style.top = `${clipTop}px`;
      clip.style.width = `${viewport.clientWidth}px`;
      clip.style.height = `${Math.max(0, viewport.clientHeight - rulerHeight)}px`;
      clip.style.setProperty("--nle-track-ghost-scroll", `${viewport.scrollLeft}px`);
      row.style.top = `${top - clipTop}px`;
    },
  };
}

export function useTrackReorder(
  scroller: RefObject<HTMLDivElement | null>,
  displayRows: readonly NleTimelineSceneTrack[],
  busy: boolean,
  editVersion: number,
  onMove: (track: string, before: string | undefined) => Promise<void>,
) {
  const [position, setPosition] = useState<DropPosition>();
  const cancel = useRef<() => void>(() => {});
  const { ordered, order, pending, submit } = useGestureOrder(displayRows, onMove);
  useLayoutEffect(() => () => cancel.current(), [busy, order, editVersion]);

  const start = (event: PointerEvent<HTMLDivElement>, track: NleTimelineSceneTrack) => {
    const viewport = scroller.current;
    const host = viewport?.parentElement;
    const handle = event.currentTarget;
    const source = handle.closest<HTMLElement>(".nle-track");
    const zoneTracks = ordered.filter(row => row.kind === track.kind);
    if (event.button !== 0 || !event.isPrimary || (event.target as Element).closest("button")) return;
    if (!viewport || !host || !source || zoneTracks.length < 2 || track.locked || busy) return;
    const rows = new Map(Array.from(viewport.querySelectorAll<HTMLElement>(".nle-track[data-track-id]"),
      row => [row.dataset.trackId, row]));
    const originalIndex = ordered.findIndex(row => row.id === track.id);
    const remainingTracks = ordered.filter(row => row.id !== track.id);
    const remaining = remainingTracks.map(row => rows.get(row.id));
    if (originalIndex < 0 || remaining.some(row => row === undefined)) return;
    const pictureCount = remainingTracks.filter(row => row.kind === "picture").length;
    const minDestination = track.kind === "picture" ? 0 : pictureCount;
    const maxDestination = track.kind === "picture" ? pictureCount : remaining.length;

    cancel.current();
    event.preventDefault();
    event.stopPropagation();
    const { clientY: startY } = event;
    const bounds = source.getBoundingClientRect();
    const grabOffset = startY - bounds.top;
    let pointerY = startY, destination = originalIndex, animation = 0;
    let ghost: ReturnType<typeof makeTrackGhost> | undefined;
    const insideDrop = () => {
      const rect = viewport.getBoundingClientRect();
      return pointerY >= rect.top + rulerHeight && pointerY < rect.top + viewport.clientHeight;
    };

    const locate = () => {
      if (ghost === undefined) return;
      const top = pointerY - grabOffset;
      ghost.place(viewport, top);
      const center = top + bounds.height / 2;
      const centerOf = (row: HTMLElement) => {
        const rect = row.getBoundingClientRect();
        return rect.top + rect.height / 2;
      };
      const deadband = 4;
      while (destination > minDestination && center < centerOf(remaining[destination - 1]!) - deadband) destination--;
      while (destination < maxDestination && center > centerOf(remaining[destination]!) + deadband) destination++;
      const target = remaining[destination];
      const last = remaining[maxDestination - 1]!;
      const insertion = destination === originalIndex || !insideDrop() ? undefined
        : target !== undefined && destination < maxDestination ? target.offsetTop : last.offsetTop + last.offsetHeight;
      setPosition(old => old?.trackId === track.id && old.top === insertion ? old : {
        trackId: track.id, ...(insertion === undefined ? {} : { top: insertion }),
      });
    };
    const move = (next: globalThis.PointerEvent) => {
      pointerY = next.clientY;
      if (ghost === undefined && Math.abs(pointerY - startY) > 4) ghost = makeTrackGhost(source, viewport, host);
      locate();
    };
    const scroll = () => {
      if (ghost !== undefined) {
        const rect = viewport.getBoundingClientRect();
        const upper = rect.top + rulerHeight + 24;
        const lower = rect.top + viewport.clientHeight - 24;
        const delta = pointerY < upper ? -Math.min(12, (upper - pointerY) / 4)
          : pointerY > lower ? Math.min(12, (pointerY - lower) / 4) : 0;
        if (delta !== 0) viewport.scrollTop += delta;
      }
      animation = requestAnimationFrame(scroll);
    };
    const cleanup = () => {
      cancelAnimationFrame(animation);
      viewport.removeEventListener("scroll", locate);
      ghost?.remove();
      setPosition(undefined);
      cancel.current = () => {};
    };
    const finish = (next: globalThis.PointerEvent) => {
      move(next);
      const moved = ghost !== undefined;
      const moveTrack = moved && destination !== originalIndex && insideDrop();
      const before = remaining[destination]?.dataset.trackId;
      cleanup();
      if (moveTrack) submit(track.id, before);
    };
    cancel.current = trackPointerGesture(handle, event.pointerId, { move, release: finish, cancel: cleanup });
    viewport.addEventListener("scroll", locate);
    animation = requestAnimationFrame(scroll);
  };
  return { position, ordered, pending, start };
}
