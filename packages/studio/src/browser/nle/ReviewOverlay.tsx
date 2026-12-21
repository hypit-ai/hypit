import type {
  FeedbackArrowMark,
  FeedbackBoxMark,
  FeedbackMark,
  FeedbackPathMark,
  FeedbackPointTuple,
  FeedbackTextMark,
} from "@hypit/project/comments";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useNleT } from "./i18n.js";
import { usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import { blurPointerEditFocus, trackPointerGesture } from "./pointer-gesture.js";
import {
  DEFAULT_REVIEW_TEXT_SIZE,
  MAX_REVIEW_TEXT_SIZE,
  MIN_REVIEW_TEXT_SIZE,
  isLightHex,
  pathBounds,
  resolveMarkColor,
  reviewTimecode,
  simplifyPathPoints,
  smoothSvgPath,
  withOptionalMarkColor,
  type IndexedReviewComment,
  type ReviewAnnotationTool,
  type ReviewInteractionState,
} from "./review-model.js";

type Point2D = { readonly x: number; readonly y: number };
type BoxCorner = "nw" | "ne" | "sw" | "se";

type ActiveTextDraft =
  | {
      readonly mode: "new";
      readonly x: number;
      readonly y: number;
      readonly size: number;
      readonly color: string;
      readonly text: string;
    }
  | {
      readonly mode: "edit";
      readonly index: number;
      readonly x: number;
      readonly y: number;
      readonly size: number;
      readonly color: string;
      readonly text: string;
    };

const DRAG_THRESHOLD_PX = 5;
const MIN_BOX_PX = 8;
const MIN_ARROW_PX = 8;
const MIN_PATH_PX = 6;
const PATH_SAMPLE_PX = 2.5;
const MAX_TEXT_MARK_COORD = 0.88;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function clampTextCoord(value: number): number {
  return Math.max(0, Math.min(MAX_TEXT_MARK_COORD, value));
}

function roundCoord(value: number): number {
  return Math.round(clamp01(value) * 10000) / 10000;
}

function roundSize(value: number): number {
  const clamped = Math.max(MIN_REVIEW_TEXT_SIZE, Math.min(MAX_REVIEW_TEXT_SIZE, value));
  return Math.round(clamped * 10000) / 10000;
}

function makeBox(a: Point2D, b: Point2D, color: string): FeedbackBoxMark {
  const x1 = roundCoord(Math.min(a.x, b.x));
  const y1 = roundCoord(Math.min(a.y, b.y));
  const x2 = roundCoord(Math.max(a.x, b.x));
  const y2 = roundCoord(Math.max(a.y, b.y));
  const width = Math.max(0.001, Math.round((x2 - x1) * 10000) / 10000);
  const height = Math.max(0.001, Math.round((y2 - y1) * 10000) / 10000);
  const x = Math.min(x1, Math.max(0, Math.round((1 - width) * 10000) / 10000));
  const y = Math.min(y1, Math.max(0, Math.round((1 - height) * 10000) / 10000));
  return withOptionalMarkColor({ kind: "box", x, y, width: Math.min(width, 1 - x), height: Math.min(height, 1 - y) }, color);
}

function makeArrow(a: Point2D, b: Point2D, color: string): FeedbackArrowMark {
  return withOptionalMarkColor({
    kind: "arrow",
    x1: roundCoord(a.x),
    y1: roundCoord(a.y),
    x2: roundCoord(b.x),
    y2: roundCoord(b.y),
  }, color);
}

function makePath(points: readonly FeedbackPointTuple[], color: string): FeedbackPathMark {
  return withOptionalMarkColor({ kind: "path", points }, color);
}

function makeTextMark(x: number, y: number, text: string, size: number, color: string): FeedbackTextMark {
  const normalizedSize = roundSize(size);
  return withOptionalMarkColor({
    kind: "text",
    x: roundCoord(clampTextCoord(x)),
    y: roundCoord(clampTextCoord(y)),
    text: text.trim(),
    ...(Math.abs(normalizedSize - DEFAULT_REVIEW_TEXT_SIZE) < 0.0005 ? {} : { size: normalizedSize }),
  }, color);
}

function arrowHeadPoints(x1: number, y1: number, x2: number, y2: number, length = 12, halfWidth = 5): string {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-3) return "";
  const ux = dx / dist;
  const uy = dy / dist;
  const bx = x2 - ux * length;
  const by = y2 - uy * length;
  const px = -uy * halfWidth;
  const py = ux * halfWidth;
  return `${x2},${y2} ${bx + px},${by + py} ${bx - px},${by - py}`;
}

function badgePosition(mark: FeedbackMark, width: number, height: number): Point2D {
  if (mark.kind === "box") {
    const x = mark.x * width;
    const y = mark.y * height;
    return { x: Math.max(4, Math.min(width - 34, x)), y: y >= 24 ? y - 22 : Math.min(height - 22, y + 5) };
  }
  if (mark.kind === "path") {
    const bounds = pathBounds(mark.points);
    const x = bounds.minX * width;
    const y = bounds.minY * height;
    return { x: Math.max(4, Math.min(width - 34, x)), y: y >= 24 ? y - 22 : Math.min(height - 22, y + 5) };
  }
  if (mark.kind === "text") {
    const x = mark.x * width;
    const y = mark.y * height;
    return { x: Math.max(4, Math.min(width - 34, x)), y: y >= 24 ? y - 22 : Math.min(height - 22, y + 5) };
  }
  const x = mark.x1 * width + 7;
  const y = mark.y1 * height - 20;
  return { x: Math.max(4, Math.min(width - 34, x)), y: Math.max(4, Math.min(height - 22, y)) };
}

/** Positioned clear of all resize handles and endpoints so controls never collide. */
function deleteButtonPosition(mark: Exclude<FeedbackMark, FeedbackTextMark>, width: number, height: number): Point2D {
  if (mark.kind === "box") {
    const cx = (mark.x + mark.width / 2) * width;
    const topY = mark.y * height;
    const bottomY = (mark.y + mark.height) * height;
    const cy = topY >= 24 ? topY - 14 : bottomY <= height - 24 ? bottomY + 14 : topY + 14;
    return { x: Math.max(12, Math.min(width - 12, cx)), y: Math.max(12, Math.min(height - 12, cy)) };
  }
  if (mark.kind === "path") {
    const bounds = pathBounds(mark.points);
    const cx = ((bounds.minX + bounds.maxX) / 2) * width;
    const topY = bounds.minY * height;
    const bottomY = bounds.maxY * height;
    const cy = topY >= 24 ? topY - 14 : bottomY <= height - 24 ? bottomY + 14 : topY + 14;
    return { x: Math.max(12, Math.min(width - 12, cx)), y: Math.max(12, Math.min(height - 12, cy)) };
  }
  const x1 = mark.x1 * width;
  const y1 = mark.y1 * height;
  const x2 = mark.x2 * width;
  const y2 = mark.y2 * height;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const dist = Math.hypot(x2 - x1, y2 - y1);
  if (dist < 1e-3) return { x: Math.max(12, Math.min(width - 12, mx)), y: Math.max(12, Math.min(height - 12, my - 16)) };
  let nx = -(y2 - y1) / dist;
  let ny = (x2 - x1) / dist;
  if (ny > 0) { nx = -nx; ny = -ny; }
  return {
    x: Math.max(12, Math.min(width - 12, mx + nx * 16)),
    y: Math.max(12, Math.min(height - 12, my + ny * 16)),
  };
}

function RenderSvgMarkShape({ mark, width, height, interactive }: {
  readonly mark: Exclude<FeedbackMark, FeedbackTextMark>;
  readonly width: number;
  readonly height: number;
  readonly interactive?: boolean;
}) {
  if (mark.kind === "path") {
    const d = smoothSvgPath(mark.points, width, height);
    return <>
      {interactive && <path className="nle-review-mark-hit-line" d={d}/>}
      <path className="nle-review-path-casing" d={d}/>
      <path className="nle-review-path-stroke" d={d}/>
    </>;
  }
  if (mark.kind === "box") {
    const x = mark.x * width;
    const y = mark.y * height;
    const w = mark.width * width;
    const h = mark.height * height;
    return <>
      <rect className="nle-review-mark-fill" x={x} y={y} width={w} height={h} rx={3}/>
      <rect className="nle-review-mark-casing" x={x} y={y} width={w} height={h} rx={3}/>
      <rect className="nle-review-mark-stroke" x={x} y={y} width={w} height={h} rx={3}/>
      {interactive && <rect className="nle-review-mark-hit" x={x} y={y} width={w} height={h} rx={3}/>}
    </>;
  }
  const x1 = mark.x1 * width;
  const y1 = mark.y1 * height;
  const x2 = mark.x2 * width;
  const y2 = mark.y2 * height;
  const dist = Math.hypot(x2 - x1, y2 - y1);
  const shorten = Math.min(dist * 0.45, 7.5);
  const sx2 = dist > 1e-3 ? x2 - ((x2 - x1) / dist) * shorten : x2;
  const sy2 = dist > 1e-3 ? y2 - ((y2 - y1) / dist) * shorten : y2;
  const head = arrowHeadPoints(x1, y1, x2, y2);
  return <>
    {interactive && <line className="nle-review-mark-hit-line" x1={x1} y1={y1} x2={x2} y2={y2}/>}
    <line className="nle-review-arrow-casing" x1={x1} y1={y1} x2={sx2} y2={sy2}/>
    <polygon className="nle-review-arrow-head-casing" points={head}/>
    <line className="nle-review-arrow-shaft" x1={x1} y1={y1} x2={sx2} y2={sy2}/>
    <polygon className="nle-review-arrow-head" points={head}/>
  </>;
}

function textChipStyle(mark: { readonly x: number; readonly y: number; readonly size?: number; readonly color?: string }, color: string, height: number): CSSProperties {
  const fontSize = Math.max(11, Math.round((mark.size ?? DEFAULT_REVIEW_TEXT_SIZE) * height));
  return {
    left: `${mark.x * 100}%`,
    top: `${mark.y * 100}%`,
    fontSize: `${fontSize}px`,
    "--mark-color": color,
    "--mark-ink": isLightHex(color) ? "#141213" : "#ffffff",
  } as CSSProperties;
}

export function ReviewOverlay({
  playheadClock,
  fps,
  end,
  playing,
  canPlay,
  disabled,
  state,
  activeColor,
  comments,
  editingNumber,
  onSelectComment,
  onHoverComment,
  onSelectMark,
  onHoverMark,
  onCreateMark,
  onUpdateMark,
  onDeleteMark,
  onTogglePlayback,
  onBeginDraw,
  onJumpToAnchor,
  onMoveAnchorToCurrentFrame,
  onSaveEdit,
  onCancelEdit,
}: {
  readonly playheadClock: PlayheadClock;
  readonly fps: number;
  readonly end: number;
  readonly playing: boolean;
  readonly canPlay: boolean;
  readonly disabled: boolean;
  readonly state: ReviewInteractionState;
  readonly activeColor: string;
  readonly comments: readonly IndexedReviewComment[];
  readonly editingNumber?: number | undefined;
  readonly onSelectComment: (entry: IndexedReviewComment) => void;
  readonly onHoverComment: (id: string | undefined) => void;
  readonly onSelectMark: (index: number | undefined) => void;
  readonly onHoverMark: (index: number | undefined) => void;
  readonly onCreateMark: (mark: FeedbackMark) => void;
  readonly onUpdateMark: (index: number, mark: FeedbackMark) => void;
  readonly onDeleteMark: (index: number) => void;
  readonly onTogglePlayback: () => void;
  readonly onBeginDraw: () => void;
  readonly onJumpToAnchor: () => void;
  readonly onMoveAnchorToCurrentFrame: () => void;
  readonly onSaveEdit: () => void;
  readonly onCancelEdit: () => void;
}) {
  const t = useNleT();
  const filterId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const textInputRef = useRef<HTMLTextAreaElement>(null);
  const [size, setSize] = useState<{ readonly width: number; readonly height: number }>({ width: 0, height: 0 });
  const [liveDraw, setLiveDraw] = useState<Exclude<FeedbackMark, FeedbackTextMark>>();
  const [liveEdit, setLiveEdit] = useState<{ readonly index: number; readonly mark: FeedbackMark }>();
  const [activeTextDraft, setActiveTextDraft] = useState<ActiveTextDraft>();
  const [bannerAttention, setBannerAttention] = useState(0);
  const cancelGesture = useRef<(() => void) | undefined>(undefined);
  const textDraftCommittedRef = useRef(false);
  const callbacksRef = useRef({ onCreateMark, onUpdateMark, onBeginDraw });
  callbacksRef.current = { onCreateMark, onUpdateMark, onBeginDraw };

  const liveFrame = usePlayheadFrame(playheadClock);
  const currentFrame = Math.floor(liveFrame);

  const tool: ReviewAnnotationTool = state.kind === "review" ? "select" : state.tool;
  const canEditMarks = tool === "select";
  const editableMarks = state.kind === "review" ? [] : state.marks;
  const editableFrame = state.kind === "compose" ? state.anchorFrame : state.kind === "edit" ? state.targetFrame : undefined;
  const selectedMarkIndex = state.kind === "review" ? undefined : state.selectedMark;
  const hoveredMarkIndex = state.kind === "review" ? undefined : state.hoveredMark;

  const drifted = state.kind !== "review" && editableFrame !== undefined && currentFrame !== editableFrame;
  const blockedByDriftedMarks = drifted && editableMarks.length > 0;
  const exclusiveStage = state.kind === "edit"
    || (state.kind === "compose" && (editableMarks.length > 0 || tool !== "select" || activeTextDraft !== undefined));

  useLayoutEffect(() => {
    const element = rootRef.current;
    if (element === null) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      setSize(prev => (Math.abs(prev.width - rect.width) < 0.5 && Math.abs(prev.height - rect.height) < 0.5
        ? prev : { width: rect.width, height: rect.height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => cancelGesture.current?.(), [disabled]);

  // Keep active text draft color synchronized when user picks a color from the toolbar while typing.
  useEffect(() => {
    setActiveTextDraft(current => (current === undefined || current.color === activeColor
      ? current
      : { ...current, color: activeColor }));
  }, [activeColor]);

  // Commit inline text when playback starts on the anchored frame; clear when exiting or already drifted.
  useEffect(() => {
    if (state.kind === "review" || drifted) {
      setActiveTextDraft(undefined);
    } else if (playing) {
      commitActiveTextDraft();
    }
  }, [state.kind, playing, drifted]);

  useEffect(() => {
    if (activeTextDraft === undefined) return;
    textDraftCommittedRef.current = false;
    const input = textInputRef.current;
    if (input !== null) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }, [activeTextDraft?.mode, activeTextDraft?.mode === "edit" ? activeTextDraft.index : undefined, activeTextDraft?.x, activeTextDraft?.y]);

  const commitActiveTextDraft = (draft: ActiveTextDraft | undefined = activeTextDraft) => {
    if (draft === undefined || textDraftCommittedRef.current) return;
    textDraftCommittedRef.current = true;
    setActiveTextDraft(undefined);
    const trimmed = draft.text.trim();
    if (trimmed.length === 0) {
      if (draft.mode === "edit") onDeleteMark(draft.index);
      return;
    }
    const nextMark = makeTextMark(draft.x, draft.y, trimmed, draft.size, draft.color);
    if (draft.mode === "edit") onUpdateMark(draft.index, nextMark);
    else onCreateMark(nextMark);
  };

  const toNormalized = (event: { readonly clientX: number; readonly clientY: number }, rect: DOMRect): Point2D => ({
    x: clamp01((event.clientX - rect.left) / Math.max(1, rect.width)),
    y: clamp01((event.clientY - rect.top) / Math.max(1, rect.height)),
  });

  const startBackdropGesture = (event: React.PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const element = rootRef.current;
    if (element === null) return;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    if (activeTextDraft !== undefined) {
      commitActiveTextDraft(activeTextDraft);
      return;
    }

    if (disabled) return;

    if (tool === "select") {
      if (state.kind !== "review" && selectedMarkIndex !== undefined) {
        onSelectMark(undefined);
        return;
      }
      if (canPlay || playing) onTogglePlayback();
      return;
    }

    if (blockedByDriftedMarks) {
      setBannerAttention(count => count + 1);
      return;
    }

    const startNorm = toNormalized(event, rect);

    if (tool === "text") {
      event.preventDefault();
      onBeginDraw();
      setActiveTextDraft({
        mode: "new",
        x: clampTextCoord(startNorm.x),
        y: clampTextCoord(startNorm.y),
        size: DEFAULT_REVIEW_TEXT_SIZE,
        color: activeColor,
        text: "",
      });
      return;
    }

    blurPointerEditFocus(element);
    event.preventDefault();
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    let moved = false;
    let drawNotified = false;
    const rawPath: FeedbackPointTuple[] = [[roundCoord(startNorm.x), roundCoord(startNorm.y)]];
    let lastClientX = startClientX;
    let lastClientY = startClientY;
    let pathSpan = 0;

    const readLiveRect = (): DOMRect | undefined => {
      const liveRect = element.getBoundingClientRect();
      return liveRect.width > 0 && liveRect.height > 0 ? liveRect : undefined;
    };

    const ensureDrawStarted = () => {
      if (drawNotified) return;
      drawNotified = true;
      callbacksRef.current.onBeginDraw();
    };

    const samplePathPoint = (pointEvent: { readonly clientX: number; readonly clientY: number }) => {
      const stepDist = Math.hypot(pointEvent.clientX - lastClientX, pointEvent.clientY - lastClientY);
      if (stepDist < PATH_SAMPLE_PX) return false;
      const liveRect = readLiveRect();
      if (liveRect === undefined) return false;
      const pointNorm = toNormalized(pointEvent, liveRect);
      lastClientX = pointEvent.clientX;
      lastClientY = pointEvent.clientY;
      pathSpan += stepDist;
      moved = true;
      ensureDrawStarted();
      rawPath.push([roundCoord(pointNorm.x), roundCoord(pointNorm.y)]);
      return true;
    };

    cancelGesture.current = trackPointerGesture(element, event.pointerId, {
      move: moveEvent => {
        if (tool === "path") {
          const samples = moveEvent.getCoalescedEvents?.();
          const points = samples !== undefined && samples.length > 0 ? samples : [moveEvent];
          let added = false;
          for (const sample of points) {
            if (samplePathPoint(sample)) added = true;
          }
          if (added) setLiveDraw(makePath([...rawPath], activeColor));
          return;
        }
        const liveRect = readLiveRect();
        if (liveRect === undefined) return;
        const currentNorm = toNormalized(moveEvent, liveRect);
        const distance = Math.hypot(moveEvent.clientX - startClientX, moveEvent.clientY - startClientY);
        if (!moved && distance < DRAG_THRESHOLD_PX) return;
        moved = true;
        ensureDrawStarted();
        setLiveDraw(tool === "arrow"
          ? makeArrow(startNorm, currentNorm, activeColor)
          : makeBox(startNorm, currentNorm, activeColor));
      },
      release: releaseEvent => {
        cancelGesture.current = undefined;
        setLiveDraw(undefined);
        const liveRect = readLiveRect();
        if (liveRect === undefined) return;
        const endNorm = toNormalized(releaseEvent, liveRect);
        if (tool === "path") {
          rawPath.push([roundCoord(endNorm.x), roundCoord(endNorm.y)]);
          const totalDist = Math.max(pathSpan, Math.hypot(releaseEvent.clientX - startClientX, releaseEvent.clientY - startClientY));
          if (totalDist < MIN_PATH_PX) return;
          const simplified = simplifyPathPoints(rawPath);
          const first = simplified[0];
          if (first !== undefined && simplified.length >= 2 && simplified.some(([px, py]) => px !== first[0] || py !== first[1])) {
            callbacksRef.current.onCreateMark(makePath(simplified, activeColor));
          }
          return;
        }
        const distance = Math.hypot(releaseEvent.clientX - startClientX, releaseEvent.clientY - startClientY);
        if (!moved && distance < DRAG_THRESHOLD_PX) return;
        if (tool === "arrow") {
          if (distance >= MIN_ARROW_PX) {
            const arrow = makeArrow(startNorm, endNorm, activeColor);
            if (Math.hypot(arrow.x2 - arrow.x1, arrow.y2 - arrow.y1) > 0) {
              callbacksRef.current.onCreateMark(arrow);
            }
          }
          return;
        }
        const wPx = Math.abs(endNorm.x - startNorm.x) * liveRect.width;
        const hPx = Math.abs(endNorm.y - startNorm.y) * liveRect.height;
        if (Math.max(wPx, hPx) >= MIN_BOX_PX && wPx >= 2 && hPx >= 2) {
          callbacksRef.current.onCreateMark(makeBox(startNorm, endNorm, activeColor));
        }
      },
      cancel: () => {
        cancelGesture.current = undefined;
        setLiveDraw(undefined);
      },
    });
  };

  const startMarkDrag = (
    event: React.PointerEvent<Element>,
    index: number,
    mark: FeedbackMark,
    mode: "move" | BoxCorner | "arrow-start" | "arrow-end" | "text-scale",
  ) => {
    if (disabled || !canEditMarks || event.button !== 0 || !event.isPrimary) return;
    const element = rootRef.current;
    if (element === null) return;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    blurPointerEditFocus(element);
    event.preventDefault();
    event.stopPropagation();
    onSelectMark(index);

    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const color = resolveMarkColor(mark);
    let latest: FeedbackMark | undefined;

    const computeNext = (moveEvent: PointerEvent): FeedbackMark => {
      const liveRect = element.getBoundingClientRect();
      if (liveRect.width <= 0 || liveRect.height <= 0) return mark;
      const dx = (moveEvent.clientX - startClientX) / liveRect.width;
      const dy = (moveEvent.clientY - startClientY) / liveRect.height;
      const cursor = toNormalized(moveEvent, liveRect);

      if (mark.kind === "path") {
        const bounds = pathBounds(mark.points);
        const cdx = Math.max(-bounds.minX, Math.min(1 - bounds.maxX, dx));
        const cdy = Math.max(-bounds.minY, Math.min(1 - bounds.maxY, dy));
        return makePath(
          mark.points.map(([px, py]) => [roundCoord(px + cdx), roundCoord(py + cdy)] as const),
          color,
        );
      }

      if (mark.kind === "text") {
        if (mode === "text-scale") {
          const baseSize = mark.size ?? DEFAULT_REVIEW_TEXT_SIZE;
          const delta = ((moveEvent.clientY - startClientY) + (moveEvent.clientX - startClientX) * 0.35) / Math.max(120, liveRect.height * 2.2);
          return makeTextMark(mark.x, mark.y, mark.text, baseSize + delta, color);
        }
        return makeTextMark(clampTextCoord(mark.x + dx), clampTextCoord(mark.y + dy), mark.text, mark.size ?? DEFAULT_REVIEW_TEXT_SIZE, color);
      }

      if (mark.kind === "box") {
        if (mode === "move") {
          const nx = roundCoord(Math.max(0, Math.min(1 - mark.width, mark.x + dx)));
          const ny = roundCoord(Math.max(0, Math.min(1 - mark.height, mark.y + dy)));
          return withOptionalMarkColor({ ...mark, x: nx, y: ny, width: Math.min(mark.width, 1 - nx), height: Math.min(mark.height, 1 - ny) }, color);
        }
        const anchorX = mode.includes("w") ? mark.x + mark.width : mark.x;
        const anchorY = mode.includes("n") ? mark.y + mark.height : mark.y;
        return makeBox({ x: anchorX, y: anchorY }, cursor, color);
      }

      if (mode === "arrow-start") {
        const next = makeArrow(cursor, { x: mark.x2, y: mark.y2 }, color);
        return Math.hypot((next.x2 - next.x1) * liveRect.width, (next.y2 - next.y1) * liveRect.height) >= MIN_ARROW_PX ? next : mark;
      }
      if (mode === "arrow-end") {
        const next = makeArrow({ x: mark.x1, y: mark.y1 }, cursor, color);
        return Math.hypot((next.x2 - next.x1) * liveRect.width, (next.y2 - next.y1) * liveRect.height) >= MIN_ARROW_PX ? next : mark;
      }
      const minX = Math.min(mark.x1, mark.x2);
      const maxX = Math.max(mark.x1, mark.x2);
      const minY = Math.min(mark.y1, mark.y2);
      const maxY = Math.max(mark.y1, mark.y2);
      const cdx = Math.max(-minX, Math.min(1 - maxX, dx));
      const cdy = Math.max(-minY, Math.min(1 - maxY, dy));
      return makeArrow({ x: mark.x1 + cdx, y: mark.y1 + cdy }, { x: mark.x2 + cdx, y: mark.y2 + cdy }, color);
    };

    cancelGesture.current = trackPointerGesture(element, event.pointerId, {
      move: moveEvent => {
        latest = computeNext(moveEvent);
        setLiveEdit({ index, mark: latest });
      },
      release: releaseEvent => {
        cancelGesture.current = undefined;
        setLiveEdit(undefined);
        const movedOnRelease = Math.hypot(releaseEvent.clientX - startClientX, releaseEvent.clientY - startClientY) >= 2;
        const finalMark = movedOnRelease ? computeNext(releaseEvent) : latest;
        if (finalMark !== undefined) callbacksRef.current.onUpdateMark(index, finalMark);
      },
      cancel: () => {
        cancelGesture.current = undefined;
        setLiveEdit(undefined);
      },
    });
  };

  const showEditableMarks = !playing
    && state.kind !== "review"
    && editableFrame !== undefined
    && currentFrame === editableFrame;

  const selectedCommentId = state.kind === "review" ? state.selectedId : undefined;
  const hoveredCommentId = state.kind === "review" ? state.hoveredId : undefined;

  const rawFrameComments = !playing && !exclusiveStage
    ? comments.filter(entry => entry.frame === currentFrame && (entry.comment.marks?.length ?? 0) > 0)
    : [];

  const activeFocusedId = hoveredCommentId !== undefined && rawFrameComments.some(entry => entry.comment.id === hoveredCommentId)
    ? hoveredCommentId
    : selectedCommentId !== undefined && rawFrameComments.some(entry => entry.comment.id === selectedCommentId)
      ? selectedCommentId
      : undefined;

  const frameComments = activeFocusedId === undefined
    ? rawFrameComments
    : [
        ...rawFrameComments.filter(entry => entry.comment.id !== activeFocusedId),
        ...rawFrameComments.filter(entry => entry.comment.id === activeFocusedId),
      ];

  const resolvedEditingNumber = editingNumber ?? (state.kind === "edit"
    ? comments.find(entry => entry.comment.id === state.target.id)?.number
    : undefined);

  const showStageBanner = state.kind === "edit" || (state.kind === "compose" && drifted);
  const anchorLabel = editableFrame !== undefined ? reviewTimecode(editableFrame, fps, end) : "";
  const canSubmitEdit = state.kind === "edit" && (state.text.trim().length > 0 || state.marks.length > 0);

  const { width, height } = size;
  const cursorLabel = tool === "select"
    ? (playing ? t("studio.clickToPause") : t("studio.clickToPlay"))
    : t(`review.tool.${tool}`);

  return (
    <div
      ref={rootRef}
      className="nle-review-overlay"
      data-tool={tool}
      data-playing={playing || undefined}
      data-disabled={disabled || undefined}
      data-authoring={(state.kind !== "review") || undefined}
    >
      {showStageBanner && (
        <div
          key={bannerAttention}
          className={`nle-review-stage-banner${bannerAttention > 0 ? " is-attention" : ""}`}
          data-mode={state.kind}
          data-drifted={drifted || undefined}
          onPointerDown={event => event.stopPropagation()}
        >
          {state.kind === "edit" ? (
            <>
              <span className="nle-review-stage-banner-text">
                {t("review.editingBanner", { number: resolvedEditingNumber ?? "" })}
              </span>
              <span className="nle-review-stage-banner-time">{anchorLabel}</span>
              {drifted && (
                <button type="button" className="nle-review-banner-btn" onClick={onJumpToAnchor}>
                  {t("review.returnToFrame")}
                </button>
              )}
              <button type="button" className="nle-review-banner-btn" onClick={onCancelEdit}>
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="nle-review-banner-btn is-primary"
                disabled={disabled || !canSubmitEdit}
                onClick={onSaveEdit}
              >
                {t("common.save")}
              </button>
            </>
          ) : (
            <>
              <span className="nle-review-stage-banner-text">
                {editableMarks.length > 0
                  ? t("review.driftedWithMarks", { time: anchorLabel, count: editableMarks.length })
                  : t("review.driftedBanner", { time: anchorLabel })}
              </span>
              <button type="button" className="nle-review-banner-btn is-primary" onClick={onJumpToAnchor}>
                {t("review.returnToFrame")}
              </button>
              <button type="button" className="nle-review-banner-btn" onClick={onMoveAnchorToCurrentFrame}>
                {editableMarks.length > 0 ? t("review.moveAnchorClearMarks") : t("review.moveAnchorHere")}
              </button>
            </>
          )}
        </div>
      )}

      {/* SVG layer: path, box, arrow, and #N comment badges */}
      <svg
        className="nle-review-overlay-svg"
        width={width}
        height={height}
        viewBox={`0 0 ${Math.max(1, width)} ${Math.max(1, height)}`}
        role="application"
        aria-label={cursorLabel}
        onPointerDown={startBackdropGesture}
      >
        <defs>
          <filter id={filterId} x="-25%" y="-25%" width="150%" height="150%">
            <feDropShadow dx="0" dy="1" stdDeviation="1.4" floodColor="#000000" floodOpacity="0.52"/>
          </filter>
        </defs>

        {/* Saved SVG marks + comment #N badge */}
        {width > 0 && height > 0 && frameComments.map(entry => {
          const marks = entry.comment.marks!;
          const isFocused = activeFocusedId === entry.comment.id;
          const isDimmed = (activeFocusedId !== undefined && !isFocused) || state.kind === "compose";
          const firstColor = resolveMarkColor(marks[0]!);
          const badge = badgePosition(marks[0]!, width, height);
          const label = entry.comment.resolved ? `#${entry.number} ✓` : `#${entry.number}`;
          const pillWidth = Math.max(24, label.length * 6.8 + 10);
          return (
            <g
              key={entry.comment.id}
              className="nle-review-saved-group"
              data-focused={isFocused || undefined}
              data-dimmed={isDimmed || undefined}
              data-resolved={entry.comment.resolved || undefined}
              filter={`url(#${filterId})`}
              onPointerEnter={() => {
                if (state.kind === "review") onHoverComment(entry.comment.id);
              }}
              onPointerLeave={() => {
                if (state.kind === "review") onHoverComment(undefined);
              }}
              onPointerDown={event => {
                if (tool !== "select") return;
                event.stopPropagation();
                onSelectComment(entry);
              }}
            >
              {marks.map((mark, index) => {
                if (mark.kind === "text") return null;
                return (
                  <g
                    key={index}
                    className="nle-review-mark"
                    style={{ "--mark-color": resolveMarkColor(mark) } as CSSProperties}
                  >
                    <RenderSvgMarkShape mark={mark} width={width} height={height} interactive={tool === "select"}/>
                  </g>
                );
              })}
              <g
                className="nle-review-badge"
                transform={`translate(${badge.x}, ${badge.y})`}
                style={{
                  "--badge-bg": entry.comment.resolved ? "#262324" : firstColor,
                  "--badge-ink": entry.comment.resolved ? "#e5e0e2" : (isLightHex(firstColor) ? "#141213" : "#ffffff"),
                } as CSSProperties}
              >
                <rect width={pillWidth} height={18} rx={5}/>
                <text x={pillWidth / 2} y={12} textAnchor="middle">{label}</text>
              </g>
            </g>
          );
        })}

        {/* Editable SVG marks (path, box, arrow) */}
        {width > 0 && height > 0 && showEditableMarks && editableMarks.map((sourceMark, index) => {
          const mark = liveEdit?.index === index ? liveEdit.mark : sourceMark;
          if (mark.kind === "text") return null;
          const color = resolveMarkColor(mark);
          const selected = selectedMarkIndex === index;
          const hovered = hoveredMarkIndex === index;
          const showControls = canEditMarks && (selected || hovered);
          const del = deleteButtonPosition(mark, width, height);
          const bounds = mark.kind === "path" ? pathBounds(mark.points) : undefined;
          return (
            <g
              key={index}
              className="nle-review-draft-group"
              style={{ "--mark-color": color } as CSSProperties}
              data-selected={(canEditMarks && selected) || undefined}
              data-hovered={(canEditMarks && hovered) || undefined}
              filter={`url(#${filterId})`}
              onPointerEnter={() => { if (canEditMarks) onHoverMark(index); }}
              onPointerLeave={() => { if (canEditMarks) onHoverMark(hoveredMarkIndex === index ? undefined : hoveredMarkIndex); }}
              onPointerDown={event => startMarkDrag(event, index, mark, "move")}
            >
              {bounds !== undefined && showControls && (
                <rect
                  className="nle-review-path-bounds"
                  x={bounds.minX * width - 4}
                  y={bounds.minY * height - 4}
                  width={Math.max(8, (bounds.maxX - bounds.minX) * width + 8)}
                  height={Math.max(8, (bounds.maxY - bounds.minY) * height + 8)}
                  rx={4}
                />
              )}
              <RenderSvgMarkShape mark={mark} width={width} height={height} interactive={tool === "select"}/>
              {mark.kind === "box" && showControls && (["nw", "ne", "sw", "se"] as const).map(corner => {
                const hx = (corner.includes("w") ? mark.x : mark.x + mark.width) * width;
                const hy = (corner.includes("n") ? mark.y : mark.y + mark.height) * height;
                return (
                  <rect
                    key={corner}
                    className="nle-review-handle"
                    data-corner={corner}
                    x={hx - 4.5}
                    y={hy - 4.5}
                    width={9}
                    height={9}
                    rx={2}
                    onPointerDown={event => startMarkDrag(event, index, mark, corner)}
                  />
                );
              })}
              {mark.kind === "arrow" && showControls && (
                <>
                  <circle
                    className="nle-review-handle-point"
                    cx={mark.x1 * width}
                    cy={mark.y1 * height}
                    r={5}
                    onPointerDown={event => startMarkDrag(event, index, mark, "arrow-start")}
                  />
                  <circle
                    className="nle-review-handle-point"
                    cx={mark.x2 * width}
                    cy={mark.y2 * height}
                    r={5}
                    onPointerDown={event => startMarkDrag(event, index, mark, "arrow-end")}
                  />
                </>
              )}
              {showControls && (
                <g
                  className="nle-review-mark-delete"
                  transform={`translate(${del.x}, ${del.y})`}
                  role="button"
                  aria-label={t("review.deleteMark")}
                  onPointerDown={event => {
                    event.preventDefault();
                    event.stopPropagation();
                    onDeleteMark(index);
                  }}
                >
                  <circle r={9}/>
                  <path d="M -3 -3 L 3 3 M 3 -3 L -3 3"/>
                </g>
              )}
            </g>
          );
        })}

        {/* Live drag preview while drawing path / box / arrow */}
        {width > 0 && height > 0 && liveDraw !== undefined && (
          <g
            className="nle-review-draft-group is-drawing"
            style={{ "--mark-color": resolveMarkColor(liveDraw) } as CSSProperties}
            filter={`url(#${filterId})`}
          >
            <RenderSvgMarkShape mark={liveDraw} width={width} height={height}/>
          </g>
        )}
      </svg>

      {/* HTML text callout layer: crisp CJK/Latin font stack, inline editing, drag move & corner scale */}
      {width > 0 && height > 0 && (
        <div className="nle-review-text-layer">
          {/* Saved text callouts */}
          {frameComments.map(entry => {
            const isFocused = activeFocusedId === entry.comment.id;
            const isDimmed = (activeFocusedId !== undefined && !isFocused) || state.kind === "compose";
            return entry.comment.marks!.map((mark, index) => {
              if (mark.kind !== "text") return null;
              const color = resolveMarkColor(mark);
              return (
                <div
                  key={`${entry.comment.id}:${index}`}
                  className="nle-review-text-mark is-saved"
                  style={textChipStyle(mark, color, height)}
                  data-focused={isFocused || undefined}
                  data-dimmed={isDimmed || undefined}
                  data-resolved={entry.comment.resolved || undefined}
                  onPointerEnter={() => {
                    if (state.kind === "review") onHoverComment(entry.comment.id);
                  }}
                  onPointerLeave={() => {
                    if (state.kind === "review") onHoverComment(undefined);
                  }}
                  onPointerDown={event => {
                    if (tool !== "select") return;
                    event.stopPropagation();
                    onSelectComment(entry);
                  }}
                >
                  <span>{mark.text}</span>
                </div>
              );
            });
          })}

          {/* Editable text callouts */}
          {showEditableMarks && editableMarks.map((sourceMark, index) => {
            const mark = liveEdit?.index === index ? liveEdit.mark : sourceMark;
            if (mark.kind !== "text") return null;
            if (activeTextDraft?.mode === "edit" && activeTextDraft.index === index) return null;
            const color = resolveMarkColor(mark);
            const selected = selectedMarkIndex === index;
            const hovered = hoveredMarkIndex === index;
            const showControls = canEditMarks && (selected || hovered);
            return (
              <div
                key={`draft-text:${index}`}
                className="nle-review-text-mark is-editable"
                style={textChipStyle(mark, color, height)}
                data-selected={(canEditMarks && selected) || undefined}
                data-hovered={(canEditMarks && hovered) || undefined}
                data-movable={canEditMarks || undefined}
                onPointerEnter={() => { if (canEditMarks) onHoverMark(index); }}
                onPointerLeave={() => { if (canEditMarks) onHoverMark(hoveredMarkIndex === index ? undefined : hoveredMarkIndex); }}
                onPointerDown={event => startMarkDrag(event, index, mark, "move")}
                onDoubleClick={event => {
                  if (!canEditMarks) return;
                  event.stopPropagation();
                  onSelectMark(index);
                  setActiveTextDraft({
                    mode: "edit",
                    index,
                    x: mark.x,
                    y: mark.y,
                    size: mark.size ?? DEFAULT_REVIEW_TEXT_SIZE,
                    color,
                    text: mark.text,
                  });
                }}
              >
                <span>{mark.text}</span>
                {showControls && (
                  <>
                    <button
                      type="button"
                      className="nle-review-text-delete"
                      aria-label={t("review.deleteMark")}
                      onPointerDown={event => {
                        event.preventDefault();
                        event.stopPropagation();
                        onDeleteMark(index);
                      }}
                    >
                      ×
                    </button>
                    <span
                      className="nle-review-text-scale"
                      aria-hidden="true"
                      onPointerDown={event => startMarkDrag(event, index, mark, "text-scale")}
                    />
                  </>
                )}
              </div>
            );
          })}

          {/* Active inline text editor */}
          {activeTextDraft !== undefined && (
            <div
              className="nle-review-text-editor"
              style={textChipStyle(activeTextDraft, activeTextDraft.color, height)}
              onPointerDown={event => event.stopPropagation()}
            >
              <textarea
                ref={textInputRef}
                rows={1}
                aria-label={t("review.tool.text")}
                placeholder={t("review.textMarkPlaceholder")}
                value={activeTextDraft.text}
                onChange={event => {
                  const nextText = event.target.value;
                  setActiveTextDraft(current => (current === undefined ? undefined : { ...current, text: nextText }));
                }}
                onBlur={() => commitActiveTextDraft()}
                onKeyDown={event => {
                  event.stopPropagation();
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    textDraftCommittedRef.current = true;
                    setActiveTextDraft(undefined);
                  } else if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    commitActiveTextDraft();
                  }
                }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
