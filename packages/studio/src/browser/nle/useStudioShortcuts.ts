import { boundaryIndex, canSplitAt, timelineEdits, type TimelineIndex } from "@hypit/nle/timeline";
import { useEffect, type RefObject } from "react";
import { selectionAtFrame } from "./selection.js";
import { isLibraryGridTarget, isNleShortcutBlocked, releasePointerControlFocus } from "./shortcuts.js";
import type { ReviewController } from "./useReviewController.js";

const EMPTY_SHIFTED: ReadonlySet<string> = new Set();

export type StudioShortcutsInput = {
  readonly reviewing: boolean;
  readonly review: ReviewController;
  readonly hasSourcePreview: boolean;
  readonly previewExpanded: boolean;
  readonly timelineIndex: TimelineIndex;
  readonly selection: readonly string[];
  readonly activeTransition: string | undefined;
  readonly activeCrossfade: string | undefined;
  readonly selectedTrack: string | undefined;
  readonly frame: number;
  readonly frameRef: RefObject<number>;
  readonly playbackEnd: number;
  readonly editEnd: number;
  readonly onExitReview: () => void;
  readonly onShowProgramme: () => void;
  readonly onCollapsePreview: () => void;
  readonly onSelect: (ids: readonly string[]) => void;
  readonly canReplay: (direction: "undo" | "redo") => boolean;
  readonly onReplay: (direction: "undo" | "redo") => void;
  readonly onSplit: (items: readonly string[], position: number) => void;
  readonly onEditGroup: (items: readonly string[], intent?: "link" | "unlink") => void;
  readonly onTogglePlayback: () => void;
  readonly onStopPlayback: () => void;
  readonly onRevealFrame: (frame: number) => void;
  readonly onRemoveSelection: () => void;
};

/**
 * Global NLE Studio keyboard shortcut router and pointer-focus release guards.
 * Attaches DOM listeners once and reads the latest controller snapshot through refs.
 */
export function useStudioShortcuts(
  activeRef: RefObject<boolean>,
  busyRef: RefObject<boolean>,
  inputRef: RefObject<StudioShortcutsInput | undefined>,
): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!activeRef.current || busyRef.current) return;
      const current = inputRef.current;
      if (current === undefined) return;
      if (isNleShortcutBlocked(event)) return;
      const { review, reviewing, timelineIndex } = current;

      if (event.key === "Escape") {
        if (event.repeat) return;
        if (reviewing) {
          event.preventDefault();
          if (review.activeTool !== "select") { review.selectTool("select"); return; }
          if (review.state.kind !== "review" && review.state.selectedMark !== undefined) {
            review.selectMark(undefined);
            return;
          }
          if (review.state.kind === "edit") { review.cancelEdit(); return; }
          if (review.state.kind === "compose") {
            if (review.state.text.length === 0 && review.state.marks.length === 0) {
              review.cancelCompose();
            }
            return;
          }
          if (review.state.selectedId !== undefined) {
            review.resetSelection();
            return;
          }
          current.onExitReview();
          return;
        }
        if (current.hasSourcePreview) { event.preventDefault(); current.onShowProgramme(); return; }
        if (current.previewExpanded) { event.preventDefault(); current.onCollapsePreview(); return; }
        if (current.selection.length > 0 || current.activeTransition !== undefined || current.activeCrossfade !== undefined || current.selectedTrack !== undefined) {
          current.onSelect([]);
        }
        return;
      }

      if (current.hasSourcePreview) return;
      const inLibraryGrid = isLibraryGridTarget(event.target);

      if (event.metaKey || event.ctrlKey) {
        if (reviewing) {
          if (!event.altKey && !event.repeat && event.code === "KeyZ" && review.state.kind !== "review" && review.state.marks.length > 0) {
            event.preventDefault();
            review.undoMark();
          } else if (!event.altKey && !event.repeat && event.key === "Enter") {
            if (review.state.kind === "compose") {
              event.preventDefault();
              review.submitCompose();
            } else if (review.state.kind === "edit") {
              event.preventDefault();
              review.saveEdit();
            }
          }
          return;
        }
        if (event.altKey || event.repeat) return;
        if (event.code === "KeyS") event.preventDefault();
        if (event.code === "KeyZ") {
          event.preventDefault();
          const direction = event.shiftKey ? "redo" : "undo";
          if (current.canReplay(direction)) current.onReplay(direction);
        } else if (!inLibraryGrid && event.code === "KeyA") {
          event.preventDefault();
          current.onSelect(timelineIndex.editable([...timelineIndex.items.keys()]));
        } else if (!inLibraryGrid && event.code === "KeyB") {
          event.preventDefault();
          const at = current.frameRef.current;
          const edits = timelineEdits(timelineIndex, [], undefined, EMPTY_SHIFTED, 0);
          const items = selectionAtFrame(timelineIndex, current.selection, at);
          if (items.length > 0 && items.every(item => canSplitAt(item, at, edits.adjacent(item.id)))) {
            current.onSplit(items.map(item => item.id), at);
          }
        } else if (!inLibraryGrid && event.code === "KeyG") {
          event.preventDefault();
          current.onEditGroup(current.selection, event.shiftKey ? "unlink" : "link");
        }
        return;
      }

      if (event.altKey) return;
      if (event.code === "Space") {
        event.preventDefault();
        if (!event.repeat) current.onTogglePlayback();
        return;
      }
      if (inLibraryGrid) return;

      if (reviewing && !event.repeat) {
        if (event.code === "KeyV") { event.preventDefault(); review.selectTool("select"); return; }
        if (event.code === "KeyB" && current.playbackEnd > 0 && !review.comments.busy) {
          event.preventDefault();
          review.selectTool(review.activeTool === "path" ? "select" : "path");
          return;
        }
        if (event.code === "KeyR" && current.playbackEnd > 0 && !review.comments.busy) {
          event.preventDefault();
          review.selectTool(review.activeTool === "box" ? "select" : "box");
          return;
        }
        if (event.code === "KeyA" && current.playbackEnd > 0 && !review.comments.busy) {
          event.preventDefault();
          review.selectTool(review.activeTool === "arrow" ? "select" : "arrow");
          return;
        }
        if (event.code === "KeyT" && current.playbackEnd > 0 && !review.comments.busy) {
          event.preventDefault();
          review.selectTool(review.activeTool === "text" ? "select" : "text");
          return;
        }
        if ((event.code === "KeyC" || (event.key === "Enter" && review.state.kind === "compose"))
          && review.state.kind !== "edit" && current.playbackEnd > 0) {
          event.preventDefault();
          review.composerRef.current?.focus({ preventScroll: true });
          return;
        }
      }

      if (["ArrowLeft", "ArrowRight", "Home", "End", "ArrowUp", "ArrowDown"].includes(event.key)) {
        event.preventDefault();
        current.onStopPlayback();
        const at = current.frameRef.current;
        const maximum = reviewing ? current.playbackEnd : current.editEnd;
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          if (reviewing) {
            const target = event.key === "ArrowUp" ? review.previousEntry : review.nextEntry;
            if (target !== undefined) review.selectComment(target);
            return;
          }
          const edges = timelineIndex.boundaries;
          current.onRevealFrame(event.key === "ArrowUp"
            ? edges[boundaryIndex(edges, at) - 1]?.frame ?? 0
            : edges[boundaryIndex(edges, at, true)]?.frame ?? maximum);
        } else {
          const target = event.key === "Home" ? 0 : event.key === "End" ? maximum
            : Math.max(0, Math.min(maximum, (event.key === "ArrowRight" ? Math.floor(at) : Math.ceil(at))
              + (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 10 : 1)));
          if (reviewing) review.seekPlayhead(target);
          else current.onRevealFrame(target);
        }
      }

      if (reviewing && (event.key === "Delete" || event.key === "Backspace")
        && review.state.kind !== "review" && review.state.selectedMark !== undefined) {
        event.preventDefault();
        review.deleteMark(review.state.selectedMark);
        return;
      }
      if (!reviewing && (event.key === "Delete" || event.key === "Backspace")
        && (current.selection.length > 0 || current.activeTransition || current.activeCrossfade)) {
        event.preventDefault();
        current.onRemoveSelection();
      }
    };

    const releaseOnClick = (event: MouseEvent) => {
      if (!activeRef.current || event.detail === 0) return;
      releasePointerControlFocus(event.target);
    };
    const releaseOnPointerUp = (event: PointerEvent) => {
      if (!activeRef.current) return;
      if (event.target instanceof HTMLInputElement && event.target.type === "range") {
        releasePointerControlFocus(event.target);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("click", releaseOnClick);
    document.addEventListener("pointerup", releaseOnPointerUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("click", releaseOnClick);
      document.removeEventListener("pointerup", releaseOnPointerUp);
    };
  }, [activeRef, busyRef, inputRef]);
}
