import { subtractExactTemporalValues } from "@hypit/temporal/algebra";
import { studioGridPosition, studioPositionTime } from "@hypit/nle/session/shared";
import { createTimelineTimeIndex } from "./timeline-time.js";
import { trackPointerGesture } from "./pointer-gesture.js";
import type { NleTimelineScene, NleTimelineSceneTrack } from "@hypit/nle/surface";
import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import type { NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import { catalogDragId, stockAssetDragPrefix, type StudioCatalogActivation } from "./catalogDrag.js";
import { acceptsTimelinePlacement, trackHasRoom, transitionCutAt, transitionCuts, type MediaDrop, type TimelinePlacementPosition } from "./mediaDrag.js";
import { labelWidth, readTimelineLayout, rowSize, rulerHeight, snapTimelineEdges, timelineFrameAt, timelineOrigin, timelineSnapBoundaries,
  type TimelineSnap } from "./timelineGeometry.js";
import { locateDropInLayout } from "./timeline-layout.js";
import { hitTestTimeline } from "./timeline-hit-test.js";

type AssetDragSource =
  | { readonly kind: "media"; readonly entry: NleStudioMediaEntry }
  | { readonly kind: "catalog"; readonly entry: StudioCatalogActivation };

export function useAssetDrag(scene: NleTimelineScene | undefined, root: RefObject<HTMLElement | null>, frame: number, playheadTime: import("@hypit/temporal/algebra").ExactTemporalValue, busy: boolean, editVersion: number,
  place: (drop: MediaDrop) => void, moveToFolder: (asset: string, folder: string | null) => void) {
  const [drag, setDrag] = useState<AssetDragSource & {
    x: number; y: number;
    role: NleTimelineSceneTrack["role"]; drop?: MediaDrop; folder?: string | null; position?: TimelinePlacementPosition;
  }>();
  const cancel = useRef<() => void>(() => undefined);
  useLayoutEffect(() => () => cancel.current(), [scene?.composition, scene?.editRate.numerator, scene?.editRate.denominator, busy, editVersion]);
  const start = (event: ReactPointerEvent, source: AssetDragSource, onClick: () => void) => {
    const asset = source.kind === "media" ? source.entry : undefined;
    const offering = source.kind === "catalog" ? source.entry : undefined;
    if (event.button !== 0 || !event.isPrimary || !scene || busy || (asset !== undefined && asset.state !== "available")) return;
    cancel.current(); event.preventDefault();
    const handle = event.currentTarget, x = event.clientX, y = event.clientY;
    let moved = false, drop: MediaDrop | undefined, animation = 0;
    let heldSnap: TimelineSnap | undefined, snapDestination: string | undefined;
    let folder: string | null | undefined;
    let pointer = { x, y, alt: event.altKey }, viewport: HTMLElement | undefined;
    const boundaries = timelineSnapBoundaries(scene);
    const id = source.kind === "media" ? source.entry.id : catalogDragId(source.entry);
    const cuts = offering?.kind === "transition" ? transitionCuts(scene) : undefined;
    const medium = asset?.kind === "audio" ? "audio" : "picture";
    const placement = offering?.kind === "component" || offering?.kind === "adjust" ? offering : undefined;
    const destinationRole = placement?.role ?? medium;
    const fps = scene.editRate.numerator / scene.editRate.denominator;
    const duration = asset?.duration === undefined ? placement?.durationFrames ?? asset?.durationFrames ?? Math.max(1, Math.round(5 * fps))
      : Number(asset.duration.ticks) * asset.duration.timeBase.numerator / asset.duration.timeBase.denominator * fps;
    const editTime = createTimelineTimeIndex(scene, [playheadTime]);
    const timeline = root.current?.querySelector<HTMLElement>(".nle-timeline-scroll") ?? undefined;
    let edge: "top" | "bottom" | undefined;
    const locatePlacement = (scroller: HTMLElement): TimelinePlacementPosition | undefined => {
      const layout = readTimelineLayout(scroller);
      if (layout === undefined) {
        viewport = undefined;
        heldSnap = undefined;
        snapDestination = undefined;
        return;
      }
      const bounds = scroller.getBoundingClientRect();
      const liveViewport = {
        left: scroller.scrollLeft,
        top: scroller.scrollTop,
        width: Math.max(0, scroller.clientWidth - labelWidth),
        height: scroller.clientHeight,
      };
      const location = {
        ...locateDropInLayout(
          { viewport: liveViewport, tracks: layout.tracks },
          pointer.x - bounds.left,
          pointer.y - bounds.top,
          { edge },
        ),
        bounds,
      };
      edge = location.edge;
      viewport = location.inside ? scroller : undefined;
      const pixels = Number(scroller.dataset.framePixels);
      if (!location.inside || !(pixels > 0)) {
        heldSnap = undefined;
        snapDestination = undefined;
        return;
      }
      const frameAtPointer = timelineFrameAt(scroller, location.bounds, pointer.x, pixels);
      const pureHit = hitTestTimeline(
        { ...layout, viewport: liveViewport },
        pointer.x - bounds.left,
        pointer.y - bounds.top,
      );
      if (cuts !== undefined) {
        const track = pureHit.kind === "clip" || pureHit.kind === "clip-trim" || pureHit.kind === "transition"
          || pureHit.kind === "transition-trim" || pureHit.kind === "roll-handle"
          || (pureHit.kind === "track-blank" && pureHit.inContent)
          ? pureHit.trackId : undefined;
        if (track !== undefined) {
          const transitionCut = transitionCutAt(cuts, frameAtPointer, track, 12 / pixels);
          if (transitionCut !== undefined) drop = { id, frame: transitionCut.frame, transitionCut };
        }
        return;
      }
      const process = offering?.kind === "process" ? offering.medium
        : offering?.kind === "adjust" && location.gap === undefined ? offering.onItem
        : asset?.kind === "lut" && location.gap === undefined ? "picture" : undefined;
      if (process !== undefined) {
        const allowItem = offering?.kind !== "process" || offering.scopes.includes("item");
        if (allowItem && (pureHit.kind === "clip" || pureHit.kind === "clip-trim" || pureHit.kind === "pending-clip")) {
          const item = pureHit.itemId;
          const track = scene.tracks.find(candidate => candidate.id === pureHit.trackId);
          if (track !== undefined && !track.locked
            && track.items.some(candidate => candidate.id === item && candidate.kind === "present" && candidate.signals[process])) {
            heldSnap = undefined;
            snapDestination = undefined;
            drop = { id, frame: Math.max(0, studioGridPosition(frameAtPointer, scene.editRate, scroller.dataset.frameGrid !== "false")), item };
          }
        }
      }
      if (offering?.kind === "process" || drop !== undefined) return;
      const track = scene.tracks.find(candidate => candidate.id === location.track);
      const before = location.gap?.before;
      const target = location.gap !== undefined
        ? { gap: true as const, ...(before === undefined ? {} : { before }) }
        : track !== undefined && (acceptsTimelinePlacement(track, medium, destinationRole, placement === undefined && medium === "picture")
            || (asset?.kind === "audiovisual" && acceptsTimelinePlacement(track, "audio", "audio", false)))
          ? { track: track.id } : undefined;
      const key = target === undefined ? undefined : "track" in target ? `track:${target.track}` : `gap:${target.before ?? ""}`;
      if (key !== snapDestination) heldSnap = undefined;
      snapDestination = key;
      const raw = Math.max(0, frameAtPointer);
      heldSnap = target !== undefined && scroller.dataset.snap === "true" && !pointer.alt
        ? snapTimelineEdges([raw, raw + duration], frame, boundaries, pixels, { held: heldSnap,
          allows: candidate => {
            const start = raw + candidate.correction;
            return start >= 0;
          } }) : undefined;
      const at = heldSnap === undefined ? studioGridPosition(raw, scene.editRate, scroller.dataset.frameGrid !== "false")
        : heldSnap.frame - (heldSnap.movingEdge === 1 ? duration : 0);
      const time = heldSnap === undefined ? studioPositionTime(at, scene.editRate)
        : heldSnap.movingEdge === 0 ? editTime(heldSnap.frame)
        : subtractExactTemporalValues(editTime(heldSnap.frame), asset?.duration ?? studioPositionTime(duration, scene.editRate));
      const position = {
        left: location.bounds.left + timelineOrigin + at * pixels - scroller.scrollLeft,
        top: pointer.y - (rowSize({ role: destinationRole }) - 6) / 2,
        pixels, frame: at, durationFrames: duration,
      };
      if (target !== undefined && (asset !== undefined || "gap" in target || (track !== undefined && trackHasRoom(track, at, duration)))) {
        drop = { id, frame: at, at: time, target, position,
          ...(heldSnap === undefined ? {} : { snapFrame: heldSnap.frame }) };
      }
      return position;
    };
    const locate = () => {
      if (!moved) return;
      const hit = document.elementFromPoint(pointer.x, pointer.y);
      const folderId = asset !== undefined && !asset.id.startsWith(stockAssetDragPrefix)
        ? hit?.closest<HTMLElement>("[data-media-folder-drop]")?.dataset.mediaFolderDrop
        : undefined;
      folder = folderId === "" ? null : folderId;
      drop = undefined;
      if (offering?.kind === "process" && offering.medium === "audio") {
        if (offering.scopes.includes("bus")) {
          const busId = hit?.closest<HTMLElement>("[data-bus-process-drop]")?.dataset.busProcessDrop;
          if (busId !== undefined && busId.length > 0) {
            drop = { id, frame: 0, busProcess: busId };
          }
        }
        if (drop === undefined && offering.scopes.includes("track")) {
          const trackId = hit?.closest<HTMLElement>("[data-track-process-drop]")?.dataset.trackProcessDrop;
          const track = trackId === undefined ? undefined : scene.tracks.find(candidate => candidate.id === trackId);
          if (track !== undefined && track.kind === "audio" && !track.locked) {
            drop = { id, frame: 0, trackProcess: track.id };
          }
        }
      }
      const position = drop !== undefined || timeline === undefined ? undefined : locatePlacement(timeline);
      setDrag({ ...source, x: pointer.x, y: pointer.y, role: destinationRole,
        ...(drop === undefined ? {} : { drop }), ...(folder === undefined ? {} : { folder }),
        ...(position === undefined ? {} : { position }) });
    };
    const move = (next: PointerEvent) => {
      pointer = { x: next.clientX, y: next.clientY, alt: next.altKey };
      if (!moved && Math.hypot(pointer.x - x, pointer.y - y) > 4) {
        moved = true;
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && (focused === handle || handle.closest(".nle-bin")?.contains(focused))) focused.blur();
      }
      locate();
    };
    const scroll = () => {
      if (viewport) {
        const bounds = viewport.getBoundingClientRect();
        const dx = pointer.x < bounds.left + labelWidth + 24 ? -10 : pointer.x > bounds.right - 24 ? 10 : 0;
        const dy = pointer.y < bounds.top + rulerHeight + 24 ? -8 : pointer.y > bounds.bottom - 24 ? 8 : 0;
        if (dx || dy) { viewport.scrollLeft += dx; viewport.scrollTop += dy; locate(); }
      }
      animation = requestAnimationFrame(scroll);
    };
    const clean = () => {
      cancelAnimationFrame(animation);
      cancel.current = () => undefined; setDrag(undefined);
    };
    const up = (next: PointerEvent) => {
      move(next); const accepted = drop; clean();
      if (!moved) onClick();
      else if (accepted) place(accepted);
      else if (folder !== undefined) moveToFolder(id, folder);
    };
    cancel.current = trackPointerGesture(handle, event.pointerId, { move, release: up, cancel: clean });
    animation = requestAnimationFrame(scroll);
  };
  return { drag, start };
}
