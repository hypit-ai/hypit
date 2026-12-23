import type { FeedbackComment, FeedbackMark } from "@hypit/project/comments";
import type { TemporalRate } from "@hypit/temporal";
import { studioFramePosition, studioFrameTime } from "@hypit/nle/session/shared";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useProjectComments, type ProjectCommentsState } from "../shared/comments.js";
import type { PlayheadClock } from "./playhead-clock.js";
import {
  DEFAULT_REVIEW_MARK_COLOR,
  indexReviewComments,
  initialReviewState,
  resolveMarkColor,
  withOptionalMarkColor,
  type IndexedReviewComment,
  type ReviewAnnotationTool,
  type ReviewFilter,
  type ReviewInteractionState,
} from "./review-model.js";

const reviewColorKey = "hypit:nle:review-color";

function readReviewColor(): string {
  try {
    const saved = localStorage.getItem(reviewColorKey);
    if (saved !== null && /^#[0-9a-f]{6}$/i.test(saved)) return saved.toLowerCase();
  } catch { /* Preference can remain session-local. */ }
  return DEFAULT_REVIEW_MARK_COLOR;
}

export type ReviewControllerOptions = {
  readonly reviewing: boolean;
  readonly projectId: string;
  readonly document: string | undefined;
  readonly composition: string | undefined;
  readonly editRate: TemporalRate | undefined;
  readonly playbackEnd: number;
  readonly frame: number;
  readonly frameRef: RefObject<number>;
  readonly playheadClock: PlayheadClock;
  readonly seekProgramme: (value: number, reveal?: boolean, phase?: "scrub" | "commit") => void;
  readonly setPlaying: (playing: boolean) => void;
  readonly stopPlayback: () => void;
  readonly onExitReview: () => void;
};

export type ReviewController = {
  readonly comments: ProjectCommentsState;
  readonly filter: ReviewFilter;
  readonly setFilter: (filter: ReviewFilter) => void;
  readonly state: ReviewInteractionState;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly indexedComments: readonly IndexedReviewComment[];
  readonly visibleComments: readonly IndexedReviewComment[];
  readonly activeTool: ReviewAnnotationTool;
  readonly activeColor: string;
  readonly activeSelectedId: string | undefined;
  readonly activeHoveredId: string | undefined;
  readonly revealComment: { readonly id: string; readonly token: number } | undefined;
  readonly activeMarksCount: number;
  readonly activeDraftAnchorFrame: number | undefined;
  readonly effectiveIndex: number;
  readonly previousEntry: IndexedReviewComment | undefined;
  readonly nextEntry: IndexedReviewComment | undefined;
  readonly editingNumber: number | undefined;
  readonly seekPlayhead: (targetFrame: number, phase?: "scrub" | "commit") => void;
  readonly selectComment: (entry: IndexedReviewComment) => void;
  readonly hoverComment: (id: string | undefined) => void;
  readonly selectColor: (nextColor: string) => void;
  readonly selectTool: (next: ReviewAnnotationTool) => void;
  readonly changeDraftText: (text: string) => void;
  readonly createMark: (mark: FeedbackMark) => void;
  readonly updateMark: (index: number, mark: FeedbackMark) => void;
  readonly deleteMark: (index: number) => void;
  readonly undoMark: () => void;
  readonly clearMarks: () => void;
  readonly selectMark: (index: number | undefined) => void;
  readonly hoverMark: (index: number | undefined) => void;
  readonly jumpToAnchor: () => void;
  readonly moveAnchorToCurrentFrame: () => void;
  readonly submitCompose: () => void;
  readonly cancelCompose: () => void;
  readonly startEdit: (entry: IndexedReviewComment) => void;
  readonly changeEditText: (text: string) => void;
  readonly saveEdit: () => void;
  readonly cancelEdit: () => void;
  readonly toggleResolved: (comment: FeedbackComment) => void;
  readonly deleteComment: (comment: FeedbackComment) => void;
  readonly locateInTimeline: (entry: IndexedReviewComment) => void;
  readonly resetSelection: () => void;
};

/**
 * Self-contained review/feedback interaction controller built directly over `useProjectComments`
 * (`GET/POST /api/projects/:id/comments` + ApplicationHost WS). Decoupled from NLE editing state
 * so the same controller can power both embedded Comments mode and future standalone review shells.
 */
export function useReviewController({
  reviewing,
  projectId,
  document,
  composition,
  editRate,
  playbackEnd,
  frame,
  frameRef,
  playheadClock,
  seekProgramme,
  setPlaying,
  stopPlayback,
  onExitReview,
}: ReviewControllerOptions): ReviewController {
  const subject = useMemo(
    () => (reviewing && document !== undefined && composition !== undefined
      ? { document, composition }
      : undefined),
    [reviewing, document, composition],
  );
  const comments = useProjectComments(subject === undefined ? undefined : projectId, subject);
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [state, setState] = useState<ReviewInteractionState>(initialReviewState);
  const [revealComment, setRevealComment] = useState<{ readonly id: string; readonly token: number }>();
  const revealTokenRef = useRef(0);
  const stateRef = useRef<ReviewInteractionState>(initialReviewState);
  const [color, setColor] = useState<string>(readReviewColor);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  const applyState = (
    next: ReviewInteractionState | ((current: ReviewInteractionState) => ReviewInteractionState),
  ) => {
    const resolved = typeof next === "function" ? next(stateRef.current) : next;
    stateRef.current = resolved;
    setState(resolved);
  };

  const liveDepsRef = useRef({
    reviewing,
    commentsLoaded: comments.loaded,
    comments: comments.comments,
    playbackEnd,
    edit: comments.edit,
  });
  liveDepsRef.current = {
    reviewing,
    commentsLoaded: comments.loaded,
    comments: comments.comments,
    playbackEnd,
    edit: comments.edit,
  };

  const commitComposeDraft = (
    draft: Extract<ReviewInteractionState, { readonly kind: "compose" }>,
    options?: { readonly reveal?: boolean },
  ) => {
    const { commentsLoaded, comments: beforeComments, playbackEnd: end, edit } = liveDepsRef.current;
    if (!commentsLoaded || end <= 0) return;
    if (draft.text.trim().length === 0 && draft.marks.length === 0) return;
    const reveal = options?.reveal === true;
    const beforeIds = new Set(beforeComments.map(entry => entry.id));
    if (reveal) {
      setFilter(current => (current === "done" ? "all" : current));
    }
    applyState(initialReviewState);
    void edit({
      kind: "add",
      at: draft.anchor,
      text: draft.text,
      ...(draft.marks.length > 0 ? { marks: draft.marks } : {}),
    }).then(updated => {
      if (updated === undefined) {
        applyState(current => (current.kind === "review" ? draft : current));
        return;
      }
      if (!reveal) return;
      const created = updated.findLast(entry => !beforeIds.has(entry.id)) ?? updated.at(-1);
      if (created === undefined) return;
      setRevealComment({ id: created.id, token: ++revealTokenRef.current });
      applyState(current => (current.kind === "review" && current.selectedId === undefined
        ? { kind: "review", selectedId: created.id, hoveredId: undefined }
        : current));
    });
  };

  useEffect(() => {
    setFilter("all");
    setRevealComment(undefined);
    applyState(initialReviewState);
  }, [composition, reviewing]);

  // Auto-submit pending screen marks as a single comment the instant playhead leaves the anchored frame.
  useEffect(() => playheadClock.subscribe(() => {
    if (!liveDepsRef.current.reviewing) return;
    const current = stateRef.current;
    if (current.kind !== "compose" || current.marks.length === 0) return;
    if (Math.floor(playheadClock.read()) === current.anchorFrame) return;
    commitComposeDraft(current);
  }), [playheadClock]);

  const reviewFrame = (at: Parameters<typeof studioFramePosition>[0]) => editRate === undefined
    ? 0
    : Math.max(0, Math.min(Math.max(0, playbackEnd - 1), Math.floor(studioFramePosition(at, editRate) + 1e-9)));
  const commentAnchor = (at: number) => studioFrameTime(
    Math.max(0, Math.min(Math.floor(at), Math.max(0, playbackEnd - 1))),
    editRate ?? { numerator: 30, denominator: 1 },
  );

  const indexedComments = indexReviewComments(comments.comments, reviewFrame);
  const visibleComments = indexedComments.filter(
    ({ comment }) => filter === "all" || comment.resolved === (filter === "done"),
  );

  const activeTool: ReviewAnnotationTool = state.kind === "review" ? "select" : state.tool;
  const activeColor = state.kind !== "review"
    && state.selectedMark !== undefined
    && state.marks[state.selectedMark] !== undefined
    ? resolveMarkColor(state.marks[state.selectedMark]!)
    : color;
  const activeSelectedId = state.kind === "review"
    ? state.selectedId
    : state.kind === "edit"
      ? state.target.id
      : undefined;
  const activeHoveredId = state.kind === "review" ? state.hoveredId : undefined;
  const activeMarksCount = state.kind === "review" ? 0 : state.marks.length;
  const activeDraftAnchorFrame = state.kind === "compose"
    ? state.anchorFrame
    : state.kind === "edit"
      ? state.targetFrame
      : undefined;

  const playheadFrame = Math.floor(frame);
  const selectedVisibleIndex = activeSelectedId === undefined
    ? -1
    : visibleComments.findIndex(entry => entry.comment.id === activeSelectedId);
  const effectiveIndex = selectedVisibleIndex >= 0
    && visibleComments[selectedVisibleIndex]!.frame === playheadFrame
    ? selectedVisibleIndex
    : visibleComments.findIndex(entry => entry.frame === playheadFrame);

  const previousEntry = (() => {
    if (visibleComments.length === 0) return undefined;
    if (effectiveIndex >= 0) {
      return effectiveIndex > 0 ? visibleComments[effectiveIndex - 1] : undefined;
    }
    return visibleComments.findLast(entry => entry.frame < playheadFrame);
  })();
  const nextEntry = (() => {
    if (visibleComments.length === 0) return undefined;
    if (effectiveIndex >= 0) {
      return effectiveIndex < visibleComments.length - 1
        ? visibleComments[effectiveIndex + 1]
        : undefined;
    }
    return visibleComments.find(entry => entry.frame > playheadFrame);
  })();

  const editingNumber = state.kind === "edit"
    ? indexedComments.find(entry => entry.comment.id === state.target.id)?.number
    : undefined;

  const seekPlayhead = (targetFrame: number, phase: "scrub" | "commit" = "commit") => {
    seekProgramme(targetFrame, phase === "commit", phase);
    if (phase === "scrub") return;
    const flooredTarget = Math.floor(Math.max(0, Math.min(playbackEnd, targetFrame)));
    applyState(current => {
      if (current.kind !== "review" || current.selectedId === undefined) return current;
      const selected = indexedComments.find(entry => entry.comment.id === current.selectedId);
      if (selected !== undefined && selected.frame === flooredTarget) return current;
      return { ...current, selectedId: undefined };
    });
  };

  const selectComment = (entry: IndexedReviewComment) => {
    seekProgramme(entry.frame);
    applyState(current => {
      if (current.kind === "edit") return current;
      if (current.kind === "compose" && (current.text.length > 0 || current.marks.length > 0)) {
        return current;
      }
      return { kind: "review", selectedId: entry.comment.id, hoveredId: undefined };
    });
  };

  const hoverComment = (id: string | undefined) => {
    applyState(current => (current.kind === "review" && current.hoveredId !== id
      ? { ...current, hoveredId: id }
      : current));
  };

  const selectColor = (nextColor: string) => {
    const normalized = nextColor.trim().toLowerCase();
    setColor(normalized);
    try { localStorage.setItem(reviewColorKey, normalized); } catch { /* Preference can remain session-local. */ }
    applyState(current => {
      if (current.kind === "review" || current.selectedMark === undefined) return current;
      const targetMark = current.marks[current.selectedMark];
      if (targetMark === undefined) return current;
      const updated = withOptionalMarkColor(targetMark, normalized);
      return {
        ...current,
        marks: current.marks.map((entry, i) => (i === current.selectedMark ? updated : entry)),
      };
    });
  };

  const selectTool = (next: ReviewAnnotationTool) => {
    if (next !== "select") {
      setPlaying(false);
      if (stateRef.current.kind === "edit") seekProgramme(stateRef.current.targetFrame);
    }
    applyState(current => {
      if (current.kind === "edit") return { ...current, tool: next };
      if (current.kind === "compose") {
        if (next === "select" && current.text.length === 0 && current.marks.length === 0) {
          return initialReviewState;
        }
        return { ...current, tool: next };
      }
      if (next === "select") return current;
      const anchor = commentAnchor(frameRef.current);
      return {
        kind: "compose",
        anchor,
        anchorFrame: reviewFrame(anchor),
        tool: next,
        marks: [],
        selectedMark: undefined,
        hoveredMark: undefined,
        text: "",
      };
    });
  };

  const changeDraftText = (text: string) => {
    if (stateRef.current.kind === "review" && text.length > 0) stopPlayback();
    applyState(current => {
      if (current.kind === "edit") return current;
      if (current.kind === "review") {
        if (text.length === 0) return current;
        const anchor = commentAnchor(frameRef.current);
        return {
          kind: "compose",
          anchor,
          anchorFrame: reviewFrame(anchor),
          tool: "select",
          marks: [],
          selectedMark: undefined,
          hoveredMark: undefined,
          text,
        };
      }
      if (text.length === 0 && current.marks.length === 0 && current.tool === "select") {
        return initialReviewState;
      }
      return { ...current, text };
    });
  };

  const createMark = (mark: FeedbackMark) => {
    setPlaying(false);
    applyState(current => {
      if (current.kind === "edit") {
        const marks = [...current.marks, mark];
        return { ...current, marks, selectedMark: marks.length - 1 };
      }
      if (current.kind === "compose") {
        const anchor = current.marks.length === 0 ? commentAnchor(frameRef.current) : current.anchor;
        const anchorFrame = current.marks.length === 0 ? reviewFrame(anchor) : current.anchorFrame;
        const marks = [...current.marks, mark];
        return { ...current, anchor, anchorFrame, marks, selectedMark: marks.length - 1 };
      }
      const anchor = commentAnchor(frameRef.current);
      return {
        kind: "compose",
        anchor,
        anchorFrame: reviewFrame(anchor),
        tool: "select",
        marks: [mark],
        selectedMark: 0,
        hoveredMark: undefined,
        text: "",
      };
    });
  };

  const updateMark = (index: number, mark: FeedbackMark) => {
    applyState(current => {
      if (current.kind === "review") return current;
      return { ...current, marks: current.marks.map((entry, i) => (i === index ? mark : entry)) };
    });
  };

  const deleteMark = (index: number) => {
    applyState(current => {
      if (current.kind === "review") return current;
      const marks = current.marks.filter((_, i) => i !== index);
      const selectedMark = current.selectedMark === undefined
        ? undefined
        : current.selectedMark === index
          ? undefined
          : current.selectedMark > index
            ? current.selectedMark - 1
            : current.selectedMark;
      const hoveredMark = current.hoveredMark === undefined
        ? undefined
        : current.hoveredMark === index
          ? undefined
          : current.hoveredMark > index
            ? current.hoveredMark - 1
            : current.hoveredMark;
      if (current.kind === "compose" && marks.length === 0 && current.text.length === 0 && current.tool === "select") {
        return initialReviewState;
      }
      return { ...current, marks, selectedMark, hoveredMark };
    });
  };

  const undoMark = () => {
    applyState(current => {
      if (current.kind === "review" || current.marks.length === 0) return current;
      const marks = current.marks.slice(0, -1);
      const selectedMark = current.selectedMark !== undefined && current.selectedMark >= marks.length
        ? (marks.length > 0 ? marks.length - 1 : undefined)
        : current.selectedMark;
      if (current.kind === "compose" && marks.length === 0 && current.text.length === 0 && current.tool === "select") {
        return initialReviewState;
      }
      return { ...current, marks, selectedMark, hoveredMark: undefined };
    });
  };

  const clearMarks = () => {
    applyState(current => {
      if (current.kind === "review") return current;
      if (current.kind === "compose" && current.text.length === 0 && current.tool === "select") {
        return initialReviewState;
      }
      return { ...current, marks: [], selectedMark: undefined, hoveredMark: undefined };
    });
  };

  const selectMark = (index: number | undefined) => {
    applyState(current => (current.kind === "review" ? current : { ...current, selectedMark: index }));
  };

  const hoverMark = (index: number | undefined) => {
    applyState(current => (current.kind === "review" || current.hoveredMark === index
      ? current
      : { ...current, hoveredMark: index }));
  };

  const jumpToAnchor = () => {
    const current = stateRef.current;
    if (current.kind === "compose") seekProgramme(current.anchorFrame);
    else if (current.kind === "edit") seekProgramme(current.targetFrame);
  };

  const moveAnchorToCurrentFrame = () => {
    applyState(current => {
      if (current.kind !== "compose") return current;
      const anchor = commentAnchor(frameRef.current);
      const anchorFrame = reviewFrame(anchor);
      const marks = anchorFrame === current.anchorFrame ? current.marks : [];
      return { ...current, anchor, anchorFrame, marks, selectedMark: undefined, hoveredMark: undefined };
    });
  };

  const submitCompose = () => {
    const current = stateRef.current;
    if (current.kind !== "compose") return;
    commitComposeDraft(current, { reveal: true });
  };

  const cancelCompose = () => {
    applyState(initialReviewState);
  };

  const startEdit = (entry: IndexedReviewComment) => {
    setPlaying(false);
    seekProgramme(entry.frame);
    applyState({
      kind: "edit",
      target: entry.comment,
      targetFrame: entry.frame,
      tool: "select",
      marks: entry.comment.marks ?? [],
      selectedMark: undefined,
      hoveredMark: undefined,
      text: entry.comment.text,
    });
  };

  const changeEditText = (text: string) => {
    applyState(current => (current.kind === "edit" ? { ...current, text } : current));
  };

  const saveEdit = () => {
    const current = stateRef.current;
    if (current.kind !== "edit" || comments.busy) return;
    if (current.text.trim().length === 0 && current.marks.length === 0) return;
    const { target, text, marks } = current;
    void comments.edit({
      kind: "update",
      before: target,
      text,
      resolved: target.resolved,
      marks,
    }).then(updated => {
      if (updated !== undefined) applyState({ kind: "review", selectedId: target.id, hoveredId: undefined });
    });
  };

  const cancelEdit = () => {
    applyState(current => (current.kind === "edit"
      ? { kind: "review", selectedId: current.target.id, hoveredId: undefined }
      : initialReviewState));
  };

  const toggleResolved = (comment: FeedbackComment) => {
    void comments.edit({
      kind: "update",
      before: comment,
      text: comment.text,
      resolved: !comment.resolved,
    });
  };

  const deleteComment = (comment: FeedbackComment) => {
    void comments.edit({ kind: "remove", before: comment }).then(updated => {
      if (updated === undefined) return;
      applyState(current => {
        if (current.kind === "review" && current.selectedId === comment.id) {
          return { ...current, selectedId: undefined };
        }
        if (current.kind === "edit" && current.target.id === comment.id) {
          return initialReviewState;
        }
        return current;
      });
    });
  };

  const locateInTimeline = (entry: IndexedReviewComment) => {
    seekProgramme(entry.frame, true);
    onExitReview();
  };

  const resetSelection = () => {
    applyState(initialReviewState);
  };

  return {
    comments,
    filter,
    setFilter,
    state,
    composerRef,
    indexedComments,
    visibleComments,
    activeTool,
    activeColor,
    activeSelectedId,
    activeHoveredId,
    revealComment,
    activeMarksCount,
    activeDraftAnchorFrame,
    effectiveIndex,
    previousEntry,
    nextEntry,
    editingNumber,
    seekPlayhead,
    selectComment,
    hoverComment,
    selectColor,
    selectTool,
    changeDraftText,
    createMark,
    updateMark,
    deleteMark,
    undoMark,
    clearMarks,
    selectMark,
    hoverMark,
    jumpToAnchor,
    moveAnchorToCurrentFrame,
    submitCompose,
    cancelCompose,
    startEdit,
    changeEditText,
    saveEdit,
    cancelEdit,
    toggleResolved,
    deleteComment,
    locateInTimeline,
    resetSelection,
  };
}
