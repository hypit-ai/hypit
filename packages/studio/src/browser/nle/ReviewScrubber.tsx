import { ArrowUpRight, Brush, SquareDashed, Type } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useNleT } from "./i18n.js";
import { usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import { getTabSurfaceId } from "../api.js";
import {
  FOREGROUND_INTERACTION_COOLDOWN_MS,
  releaseStudioRenderForegroundLease,
  reportStudioRenderForegroundBusy,
} from "../render-worker-host.js";
import { trackPointerGesture } from "./pointer-gesture.js";
import {
  clusterReviewMarkers,
  commentPreviewText,
  reviewTimecode,
  type IndexedReviewComment,
  type ReviewScrubberCluster,
} from "./review-model.js";

const SNAP_THRESHOLD_PX = 6;

function MarkPreviewIcons({ entry }: { readonly entry: IndexedReviewComment }) {
  const marks = entry.comment.marks;
  if (marks === undefined || marks.length === 0) return null;
  const first = marks[0]!.kind;
  return (
    <span className="nle-review-scrubber-tooltip-marks">
      {first === "path" ? <Brush size={11} aria-hidden="true"/>
        : first === "arrow" ? <ArrowUpRight size={11} aria-hidden="true"/>
        : first === "text" ? <Type size={11} aria-hidden="true"/>
        : <SquareDashed size={11} aria-hidden="true"/>}
      {marks.length > 1 && <span>{marks.length}</span>}
    </span>
  );
}

export function ReviewScrubber({
  playheadClock,
  end,
  fps,
  frameGrid,
  canSeek,
  comments,
  selectedCommentId,
  hoveredCommentId,
  draftAnchorFrame,
  onSeek,
  onSelectComment,
  onHoverComment,
}: {
  readonly playheadClock: PlayheadClock;
  readonly end: number;
  readonly fps: number;
  readonly frameGrid: boolean;
  readonly canSeek: boolean;
  readonly comments: readonly IndexedReviewComment[];
  readonly selectedCommentId: string | undefined;
  readonly hoveredCommentId: string | undefined;
  readonly draftAnchorFrame: number | undefined;
  readonly onSeek: (frame: number, phase?: "scrub" | "commit") => void;
  readonly onSelectComment: (entry: IndexedReviewComment) => void;
  readonly onHoverComment: (id: string | undefined) => void;
}) {
  const t = useNleT();
  const trackRef = useRef<HTMLDivElement>(null);
  const [trackWidth, setTrackWidth] = useState(0);
  const [scrubbing, setScrubbing] = useState(false);
  const [snapped, setSnapped] = useState(false);
  const [hoveredClusterKey, setHoveredClusterKey] = useState<string>();
  const cancelDrag = useRef<(() => void) | undefined>(undefined);

  const liveFrame = usePlayheadFrame(playheadClock);
  const clampedFrame = end > 0 ? Math.max(0, Math.min(liveFrame, end)) : 0;
  const progress = end > 0 ? clampedFrame / end : 0;
  const currentLabel = reviewTimecode(Math.floor(clampedFrame), fps, end);

  useLayoutEffect(() => {
    const element = trackRef.current;
    if (element === null) return;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      setTrackWidth(prev => (Math.abs(prev - width) < 0.5 ? prev : width));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const scrubLeaseId = `nle-review-scrubber:${getTabSurfaceId()}`;
  useEffect(() => () => {
    cancelDrag.current?.();
    releaseStudioRenderForegroundLease(scrubLeaseId);
  }, [scrubLeaseId]);

  const clusters = useMemo(
    () => clusterReviewMarkers(comments, end, trackWidth, selectedCommentId, hoveredCommentId),
    [comments, end, trackWidth, selectedCommentId, hoveredCommentId],
  );

  const hoveredCluster = hoveredClusterKey === undefined
    ? undefined
    : clusters.find(cluster => cluster.key === hoveredClusterKey);

  const resolveSeek = (clientX: number, rect: DOMRect, allowSnap: boolean): { readonly frame: number; readonly snapped: boolean } => {
    if (end <= 0 || rect.width <= 0) return { frame: 0, snapped: false };
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const pointerX = ratio * rect.width;

    if (allowSnap && clusters.length > 0) {
      let best: ReviewScrubberCluster | undefined;
      let bestDist = SNAP_THRESHOLD_PX;
      for (const cluster of clusters) {
        const dist = Math.abs(cluster.fraction * rect.width - pointerX);
        if (dist <= bestDist) {
          bestDist = dist;
          best = cluster;
        }
      }
      if (best !== undefined) {
        return { frame: best.frame, snapped: true };
      }
    }

    const raw = ratio * end;
    const target = frameGrid ? Math.round(raw) : raw;
    return { frame: Math.max(0, Math.min(end, target)), snapped: false };
  };

  const handleTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!canSeek || end <= 0 || event.button !== 0 || !event.isPrimary) return;
    const element = trackRef.current;
    if (element === null) return;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0) return;

    event.preventDefault();
    element.focus({ preventScroll: true });
    reportStudioRenderForegroundBusy(scrubLeaseId, true, { pressure: "interactive" });
    setScrubbing(true);

    const apply = (pointer: { readonly clientX: number; readonly altKey: boolean }, phase: "scrub" | "commit") => {
      const next = resolveSeek(pointer.clientX, rect, !pointer.altKey);
      setSnapped(next.snapped);
      onSeek(next.frame, phase);
    };

    const startClientX = event.clientX;
    let dragged = false;
    apply(event, "scrub");
    cancelDrag.current = trackPointerGesture(element, event.pointerId, {
      move: moveEvent => {
        if (!dragged && Math.abs(moveEvent.clientX - startClientX) < 3) return;
        dragged = true;
        apply(moveEvent, "scrub");
      },
      release: releaseEvent => {
        cancelDrag.current = undefined;
        reportStudioRenderForegroundBusy(scrubLeaseId, false, { cooldownMs: FOREGROUND_INTERACTION_COOLDOWN_MS });
        apply(releaseEvent, "commit");
        setScrubbing(false);
        setSnapped(false);
      },
      cancel: () => {
        cancelDrag.current = undefined;
        reportStudioRenderForegroundBusy(scrubLeaseId, false, { cooldownMs: FOREGROUND_INTERACTION_COOLDOWN_MS });
        onSeek(playheadClock.read(), "commit");
        setScrubbing(false);
        setSnapped(false);
      },
    });
  };

  const handleMarkerClick = (cluster: ReviewScrubberCluster) => {
    if (cluster.entries.length === 1) {
      onSelectComment(cluster.entries[0]!);
      return;
    }
    const activeIndex = selectedCommentId === undefined
      ? -1
      : cluster.entries.findIndex(entry => entry.comment.id === selectedCommentId);
    if (activeIndex >= 0) {
      onSelectComment(cluster.entries[(activeIndex + 1) % cluster.entries.length]!);
      return;
    }
    const primary = cluster.entries.find(entry => !entry.comment.resolved) ?? cluster.entries[0]!;
    onSelectComment(primary);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!canSeek || end <= 0) return;
    const step = event.shiftKey ? 10 : 1;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      onSeek(Math.max(0, Math.ceil(clampedFrame) - step));
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      onSeek(Math.min(end, Math.floor(clampedFrame) + step));
    } else if (event.key === "Home") {
      event.preventDefault();
      onSeek(0);
    } else if (event.key === "End") {
      event.preventDefault();
      onSeek(end);
    }
  };

  const draftFraction = draftAnchorFrame !== undefined && end > 0
    ? Math.max(0, Math.min(1, draftAnchorFrame / end))
    : undefined;
  const draftDrifted = draftAnchorFrame !== undefined && Math.floor(clampedFrame) !== draftAnchorFrame;

  const tooltipHalf = Math.min(108, Math.max(4, trackWidth / 2 - 4));
  const tooltipLeftPx = hoveredCluster !== undefined && trackWidth > 0
    ? Math.max(tooltipHalf, Math.min(trackWidth - tooltipHalf, hoveredCluster.fraction * trackWidth))
    : undefined;

  return (
    <div className="nle-review-scrubber" data-disabled={!canSeek || undefined} data-scrubbing={scrubbing || undefined}>
      {hoveredCluster !== undefined && tooltipLeftPx !== undefined && !scrubbing && (
        <div
          className="nle-review-scrubber-tooltip"
          style={{ left: `${tooltipLeftPx}px` }}
          role="tooltip"
        >
          {hoveredCluster.entries.slice(0, 2).map(entry => {
            const preview = commentPreviewText(entry.comment, t("review.marksOnlyLabel"));
            return (
              <div key={entry.comment.id} className="nle-review-scrubber-tooltip-row" data-resolved={entry.comment.resolved || undefined}>
                <div className="nle-review-scrubber-tooltip-meta">
                  <span className="nle-review-scrubber-tooltip-num">#{entry.number}</span>
                  <span className="nle-review-scrubber-tooltip-tc">{reviewTimecode(entry.frame, fps, end)}</span>
                  <MarkPreviewIcons entry={entry}/>
                </div>
                <p className="nle-review-scrubber-tooltip-text" data-from-canvas={preview.fromCanvas || undefined}>{preview.text}</p>
              </div>
            );
          })}
          {hoveredCluster.entries.length > 2 && (
            <div className="nle-review-scrubber-tooltip-more">
              {t("review.scrubberMore", { count: hoveredCluster.entries.length - 2 })}
            </div>
          )}
        </div>
      )}

      <div
        ref={trackRef}
        className="nle-review-scrubber-track"
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label={t("monitor.timelinePlayhead")}
        aria-valuemin={0}
        aria-valuemax={end}
        aria-valuenow={Math.floor(clampedFrame)}
        aria-valuetext={currentLabel}
        aria-disabled={!canSeek}
        onPointerDown={handleTrackPointerDown}
        onKeyDown={handleKeyDown}
      >
        <div className="nle-review-scrubber-rail">
          <div className="nle-review-scrubber-fill" style={{ width: `${progress * 100}%` }}/>
        </div>

        {/* Locked draft/edit anchor pin when playhead drifted away */}
        {draftFraction !== undefined && draftDrifted && (
          <span
            className="nle-review-scrubber-draft-pin"
            style={{ left: `${draftFraction * 100}%` }}
            aria-hidden="true"
          />
        )}

        {/* Comment markers */}
        {clusters.map(cluster => {
          const count = cluster.entries.length;
          const allResolved = cluster.openCount === 0;
          const primary = cluster.entries.find(entry => !entry.comment.resolved) ?? cluster.entries[0]!;
          const primaryPreview = commentPreviewText(primary.comment, t("review.marksOnlyLabel")).text;
          const label = count > 1
            ? t("review.scrubberClusterAria", { count, time: reviewTimecode(cluster.frame, fps, end) })
            : t("review.scrubberItemAria", {
              number: primary.number,
              time: reviewTimecode(primary.frame, fps, end),
              preview: primaryPreview,
            });
          return (
            <button
              key={cluster.key}
              type="button"
              className="nle-review-scrubber-pin"
              style={{ "--pin-x": `${cluster.fraction * 100}%` } as CSSProperties}
              data-resolved={allResolved || undefined}
              data-selected={cluster.hasSelected || undefined}
              data-hovered={cluster.hasHovered || hoveredClusterKey === cluster.key || undefined}
              data-cluster={count > 1 || undefined}
              aria-label={label}
              onPointerDown={event => {
                event.stopPropagation();
              }}
              onClick={event => {
                event.stopPropagation();
                handleMarkerClick(cluster);
              }}
              onPointerEnter={() => {
                setHoveredClusterKey(cluster.key);
                onHoverComment(primary.comment.id);
              }}
              onPointerLeave={() => {
                setHoveredClusterKey(current => (current === cluster.key ? undefined : current));
                onHoverComment(undefined);
              }}
            >
              {count > 1 && <span>{count}</span>}
            </button>
          );
        })}

        {/* Playhead thumb */}
        {canSeek && (
          <span
            className="nle-review-scrubber-thumb"
            data-snapped={snapped || undefined}
            style={{ left: `${progress * 100}%` }}
            aria-hidden="true"
          />
        )}
      </div>
    </div>
  );
}
