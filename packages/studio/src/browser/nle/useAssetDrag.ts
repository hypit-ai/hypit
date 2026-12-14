import type { NleTimelineAppearance } from "@hypit/nle";
import type { NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import { studioGridPosition, studioPositionTime } from "@hypit/nle/session/shared";
import {
  acceptsTimelinePlacement,
  canPlaceInTimelineGap,
  hitTimeline,
  locateTimelineDropInViewport,
  snapTimelineEdges,
  TIMELINE_LABEL_WIDTH,
  TIMELINE_RULER_HEIGHT,
  timelineFrameAtX,
  timelineRowHeight,
  transitionCutAt,
  type TimelineIndex,
  type TimelineSnap,
} from "@hypit/nle/timeline";
import { subtractExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { useState, type PointerEvent as ReactPointerEvent } from "react";
import { catalogDragId, isEdgeTimedProcessBlockedForStack, stockAssetDragPrefix, type StudioCatalogActivation } from "./catalogDrag.js";
import type { MediaDrop, TimelinePlacementPosition } from "./mediaDrag.js";
import type { TimelineInteraction, TimelineInteractiveSurface } from "./timeline-interaction.js";

type AssetDragSource =
  | { readonly kind: "media"; readonly entry: NleStudioMediaEntry }
  | { readonly kind: "catalog"; readonly entry: StudioCatalogActivation };

export function useAssetDrag(
  index: TimelineIndex | undefined,
  interaction: TimelineInteraction,
  frame: number,
  playheadTime: ExactTemporalValue,
  busy: boolean,
  place: (drop: MediaDrop) => void,
  moveToFolder: (asset: string, folder: string | null) => void,
) {
  const scene = index?.scene;
  const [drag, setDrag] = useState<AssetDragSource & {
    x: number;
    y: number;
    appearance: NleTimelineAppearance;
    drop?: MediaDrop;
    folder?: string | null;
    position?: TimelinePlacementPosition;
  }>();

  const start = (event: ReactPointerEvent, source: AssetDragSource, onClick: () => void) => {
    const asset = source.kind === "media" ? source.entry : undefined;
    const offering = source.kind === "catalog" ? source.entry : undefined;
    if (event.button !== 0 || !event.isPrimary || !index || !scene || busy || (asset !== undefined && asset.state !== "available")) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const x = event.clientX;
    const y = event.clientY;
    let moved = false;
    let drop: MediaDrop | undefined;
    let heldSnap: TimelineSnap | undefined;
    let snapDestination: string | undefined;
    let folder: string | null | undefined;
    let pointer = { x, y, alt: event.altKey };
    let viewport: HTMLElement | undefined;
    const boundaries = index.boundaries;
    const id = source.kind === "media" ? source.entry.id : catalogDragId(source.entry);
    const isLut = asset?.kind === "lut";
    const isTimelineMedia = asset !== undefined && (asset.kind === "picture" || asset.kind === "audio" || asset.kind === "audiovisual");
    const canDropOnTimeline = offering !== undefined || isTimelineMedia || isLut;
    const medium: "picture" | "audio" = asset?.kind === "audio" ? "audio" : "picture";
    const gapMediumRequirement: "picture" | "audio" | "audiovisual" = asset?.kind === "audiovisual" ? "audiovisual" : medium;
    const canCreateAdjust = (offering?.kind === "process" && offering.medium === "picture" && offering.scopes.includes("adjust")) || isLut;
    const destinationAppearance: NleTimelineAppearance = offering?.kind === "component"
      ? offering.timeline
      : canCreateAdjust
        ? "bar"
        : "card";
    const fps = scene.editRate.numerator / scene.editRate.denominator;
    const offeringDurationFrames = offering?.kind === "component" || (offering?.kind === "process" && canCreateAdjust)
      ? offering.durationFrames : undefined;
    const duration = asset?.duration === undefined
      ? offeringDurationFrames ?? asset?.durationFrames ?? Math.max(1, Math.round(5 * fps))
      : Number(asset.duration.ticks) * asset.duration.timeBase.numerator / asset.duration.timeBase.denominator * fps;
    const editTime = (position: number) => index.time.at(position, frame, playheadTime);
    let edge: "top" | "bottom" | undefined;

    const locatePlacement = (surface: TimelineInteractiveSurface): TimelinePlacementPosition | undefined => {
      if (!canDropOnTimeline) return undefined;
      const { viewport: scroller, pixels, frameGrid, snap } = surface;
      const bounds = scroller.getBoundingClientRect();
      const localX = pointer.x - bounds.left;
      const localY = pointer.y - bounds.top;
      const tracks = surface.getTracks();
      const location = locateTimelineDropInViewport(tracks, localX, localY, scroller.clientWidth, scroller.clientHeight, scroller.scrollTop, edge);
      edge = location.edge;
      viewport = location.inside ? scroller : undefined;
      const hit = hitTimeline(surface.getHitInput(), localX, localY);
      const isStackProcessCard = offering?.kind === "process"
        && offering.medium === "picture"
        && offering.scopes.includes("item")
        && !isEdgeTimedProcessBlockedForStack(offering);
      if (!location.inside || !(pixels > 0)) {
        heldSnap = undefined;
        snapDestination = undefined;
        if (hit.kind === "track" && !hit.row.track.locked) {
          if (offering?.kind === "process" && offering.medium === "audio"
            && offering.scopes.includes("track") && hit.row.track.kind === "audio") {
            drop = { id, frame: 0, trackProcess: hit.row.track.id };
          } else if (hit.row.track.kind === "stack-open" && hit.row.track.isolate === true
            && (isStackProcessCard || isLut)) {
            drop = { id, frame: 0, stackProcess: hit.row.track.id };
          }
        }
        return undefined;
      }
      const frameAtPointer = timelineFrameAtX(localX, scroller.scrollLeft, pixels);
      if (offering?.kind === "transition") {
        const track = "row" in hit && !hit.row.track.locked ? hit.row.track.id : undefined;
        if (track !== undefined) {
          const transitionCut = transitionCutAt(index, frameAtPointer, track, 12 / pixels);
          if (transitionCut !== undefined) drop = { id, frame: transitionCut.frame, transitionCut };
        }
        return undefined;
      }
      const process = offering?.kind === "process"
        ? (!canCreateAdjust || location.gap === undefined ? offering.medium : undefined)
        : isLut && location.gap === undefined ? "picture" : undefined;
      if (process !== undefined) {
        const allowItem = offering?.kind !== "process" || offering.scopes.includes("item");
        const allowAdjust = process === "picture" && (offering?.kind !== "process" || offering.scopes.includes("adjust"));
        if (hit.kind === "clip" || hit.kind === "trim") {
          const candidate = hit.clip.item;
          const item = candidate.id;
          const matchesPresent = allowItem && candidate.kind === "present" && candidate.signals[process];
          const matchesAdjust = allowAdjust && candidate.kind === "adjust";
          if (!hit.row.track.locked && (matchesPresent || matchesAdjust)) {
            heldSnap = undefined;
            snapDestination = undefined;
            drop = { id, frame: Math.max(0, studioGridPosition(frameAtPointer, scene.editRate, frameGrid)), item };
          }
        }
      }
      if ((offering?.kind === "process" && !canCreateAdjust) || drop !== undefined) return undefined;
      const track = location.track === undefined ? undefined : index.tracks.get(location.track);
      const before = location.gap?.before;
      const gapMedium = location.gap?.medium;
      const gapAllowsPlacement = location.gap !== undefined && canPlaceInTimelineGap(
        tracks,
        index,
        location.gap,
        gapMediumRequirement,
        { adjust: destinationAppearance === "bar" },
      );
      const target = gapAllowsPlacement
        ? { gap: true as const, ...(before === undefined ? {} : { before }), ...(gapMedium === undefined ? {} : { medium: gapMedium }) }
        : track !== undefined && (acceptsTimelinePlacement(track, medium, destinationAppearance)
            || (asset?.kind === "audiovisual" && acceptsTimelinePlacement(track, "audio", "card")))
          ? { track: track.id } : undefined;
      const key = target === undefined ? undefined : "track" in target ? `track:${target.track}` : `gap:${target.medium ?? ""}:${target.before ?? ""}`;
      if (key !== snapDestination) heldSnap = undefined;
      snapDestination = key;
      const raw = Math.max(0, frameAtPointer);
      heldSnap = target !== undefined && snap && !pointer.alt
        ? snapTimelineEdges([raw, raw + duration], frame, boundaries, pixels, {
            held: heldSnap,
            allows: candidate => raw + candidate.correction >= 0,
          })
        : undefined;
      const at = heldSnap === undefined
        ? studioGridPosition(raw, scene.editRate, frameGrid)
        : heldSnap.frame - (heldSnap.movingEdge === 1 ? duration : 0);
      const time = heldSnap === undefined
        ? studioPositionTime(at, scene.editRate)
        : heldSnap.movingEdge === 0
          ? editTime(heldSnap.frame)
          : subtractExactTemporalValues(editTime(heldSnap.frame), asset?.duration ?? studioPositionTime(duration, scene.editRate));
      const position: TimelinePlacementPosition = {
        contentTop: localY + scroller.scrollTop - (timelineRowHeight({ appearance: destinationAppearance }) - 6) / 2,
        pixels,
        frame: at,
        durationFrames: duration,
      };
      if (target !== undefined && ((asset !== undefined && !isLut) || "gap" in target
        || (track !== undefined && index.rows.get(track.id)!.clips(at, at + duration).length === 0))) {
        drop = {
          id,
          frame: at,
          at: time,
          target,
          position,
          ...(heldSnap === undefined ? {} : { snapFrame: heldSnap.frame }),
        };
      }
      return position;
    };

    const locate = () => {
      if (!moved) return;
      drop = undefined;
      folder = undefined;
      viewport = undefined;
      const surface = interaction.surface;
      const position = surface && locatePlacement(surface);
      if (!viewport && !drop) {
        const hit = document.elementFromPoint(pointer.x, pointer.y);
        if (asset && !asset.id.startsWith(stockAssetDragPrefix)) {
          const folderId = hit?.closest<HTMLElement>("[data-media-folder-drop]")?.dataset.mediaFolderDrop;
          folder = folderId === "" ? null : folderId;
        }
        if (offering?.kind === "process" && offering.medium === "audio" && offering.scopes.includes("bus")) {
          const bus = hit?.closest<HTMLElement>("[data-bus-process-drop]")?.dataset.busProcessDrop;
          if (bus) drop = { id, frame: 0, busProcess: bus };
        }
      }
      setDrag({
        ...source,
        x: pointer.x,
        y: pointer.y,
        appearance: destinationAppearance,
        ...(drop === undefined ? {} : { drop }),
        ...(folder === undefined ? {} : { folder }),
        ...(position === undefined ? {} : { position }),
      });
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
    const clean = () => {
      setDrag(undefined);
    };
    const up = (next: PointerEvent) => {
      move(next);
      const accepted = drop;
      clean();
      if (!moved) onClick();
      else if (accepted) place(accepted);
      else if (folder !== undefined) moveToFolder(id, folder);
    };
    interaction.start("placingMedia", handle, event.pointerId, { move, release: up, cancel: clean }, {
      viewport: () => viewport,
      active: () => moved,
      horizontal: { insetStart: TIMELINE_LABEL_WIDTH },
      vertical: { insetStart: TIMELINE_RULER_HEIGHT },
      requireInsideBounds: true,
      onScroll: locate,
    });
  };
  return { drag, start };
}
