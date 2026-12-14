import type { FeedbackComment, FeedbackEdit, FeedbackMark } from "@hypit/project/comments";
import {
  ArrowUp,
  ArrowUpRight,
  Brush,
  Check,
  CircleCheck,
  Clock3,
  Copy,
  LocateFixed,
  Lock,
  MessageSquareText,
  Pencil,
  RefreshCw,
  SquareDashed,
  Trash2,
  Type,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { editProjectComments, fetchProjectComments } from "../api.js";
import { studioProjectId } from "./api.js";
import { IconButton } from "./common.js";
import { useNleT } from "./i18n.js";
import {
  REVIEW_COMMENT_RESOLVE_COMMAND,
  buildReviewCommentsListCommand,
  commentPreviewText,
  resolveMarkColor,
  reviewTimecode,
  summarizeMarks,
  type IndexedReviewComment,
  type ReviewFilter,
  type ReviewInteractionState,
} from "./review-model.js";

const filters = [
  { id: "all", labelKey: "review.filter.all" },
  { id: "open", labelKey: "review.filter.open" },
  { id: "done", labelKey: "review.filter.done" },
] as const;

const empty: readonly FeedbackComment[] = [];

function MarkKindIcon({ kind, size = 12 }: { readonly kind: FeedbackMark["kind"]; readonly size?: number }) {
  if (kind === "path") return <Brush size={size} aria-hidden="true"/>;
  if (kind === "arrow") return <ArrowUpRight size={size} aria-hidden="true"/>;
  if (kind === "text") return <Type size={size} aria-hidden="true"/>;
  return <SquareDashed size={size} aria-hidden="true"/>;
}

function MarkBreakdownBadge({ marks, title }: {
  readonly marks: readonly FeedbackMark[];
  readonly title: string;
}) {
  const summary = summarizeMarks(marks);
  if (summary.total === 0) return null;
  return (
    <span className="nle-review-card-marks" title={title}>
      {summary.path > 0 && <Brush size={11} aria-hidden="true"/>}
      {summary.box > 0 && <SquareDashed size={11} aria-hidden="true"/>}
      {summary.arrow > 0 && <ArrowUpRight size={11} aria-hidden="true"/>}
      {summary.text > 0 && <Type size={11} aria-hidden="true"/>}
      <span>{summary.total}</span>
    </span>
  );
}

function InteractiveMarkChips({
  marks,
  selectedIndex,
  hoveredIndex,
  onHoverMark,
  onDeleteMark,
  onClearMarks,
}: {
  readonly marks: readonly FeedbackMark[];
  readonly selectedIndex: number | undefined;
  readonly hoveredIndex: number | undefined;
  readonly onHoverMark: (index: number | undefined) => void;
  readonly onDeleteMark: (index: number) => void;
  readonly onClearMarks: () => void;
}) {
  const t = useNleT();
  if (marks.length === 0) return null;
  if (marks.length <= 3) {
    return (
      <div className="nle-review-mark-chips">
        {marks.map((mark, index) => (
          <span
            key={index}
            className="nle-review-marks-chip"
            data-active={(selectedIndex === index || hoveredIndex === index) || undefined}
            onMouseEnter={() => onHoverMark(index)}
            onMouseLeave={() => onHoverMark(undefined)}
          >
            <span className="nle-review-marks-chip-main">
              <span className="nle-review-marks-color-dot" style={{ backgroundColor: resolveMarkColor(mark) }} aria-hidden="true"/>
              <MarkKindIcon kind={mark.kind} size={11}/>
              <span>{t(`review.markShort.${mark.kind}`)}</span>
            </span>
            <button
              type="button"
              className="nle-review-marks-clear"
              aria-label={t("review.deleteMark")}
              title={t("review.deleteMark")}
              onClick={() => onDeleteMark(index)}
            >
              <X size={10}/>
            </button>
          </span>
        ))}
      </div>
    );
  }
  return (
    <span className="nle-review-marks-chip">
      <span className="nle-review-marks-chip-main">
        <MarkKindIcon kind={marks[0]!.kind} size={11}/>
        <span>{t("review.marksShort", { count: marks.length })}</span>
      </span>
      <button
        type="button"
        className="nle-review-marks-clear"
        aria-label={t("review.clearMarks")}
        title={t("review.clearMarks")}
        onClick={onClearMarks}
      >
        <X size={10}/>
      </button>
    </span>
  );
}

export function useReviewComments(document: string | undefined, composition: string | undefined) {
  const [result, setResult] = useState<{ key: string; comments: readonly FeedbackComment[] }>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const pendingWrites = useRef(0);
  const deferredRefresh = useRef(false);
  const writeQueue = useRef<Promise<void>>(Promise.resolve());
  const activeKey = useRef<string | undefined>(undefined);
  const projectId = studioProjectId();
  const resourceKey = projectId !== undefined && document !== undefined && composition !== undefined
    ? `${projectId}\0${document}\0${composition}`
    : undefined;
  activeKey.current = resourceKey;

  const refresh = useCallback(async () => {
    if (projectId === undefined || document === undefined || composition === undefined || resourceKey === undefined) return;
    if (pendingWrites.current > 0) {
      deferredRefresh.current = true;
      return;
    }
    const key = ++sequence.current;
    try {
      const comments = await fetchProjectComments(projectId, { document, composition });
      if (key === sequence.current && activeKey.current === resourceKey) {
        setResult({ key: resourceKey, comments });
        setFailure("");
      }
    } catch (error) {
      if (key === sequence.current && activeKey.current === resourceKey) {
        setFailure(error instanceof Error ? error.message : String(error));
      }
    }
  }, [projectId, document, composition, resourceKey]);

  useEffect(() => {
    setFailure("");
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { sequence.current++; window.removeEventListener("focus", refresh); };
  }, [refresh]);

  const edit = (operation: FeedbackEdit): Promise<boolean> => {
    if (projectId === undefined || document === undefined || composition === undefined || resourceKey === undefined) {
      return Promise.resolve(false);
    }
    const targetProjectId = projectId;
    const targetDocument = document;
    const targetComposition = composition;
    const targetKey = resourceKey;
    pendingWrites.current += 1;
    setBusy(true);

    let settle!: (ok: boolean) => void;
    const outcome = new Promise<boolean>(resolve => { settle = resolve; });

    writeQueue.current = writeQueue.current.then(async () => {
      const key = ++sequence.current;
      if (activeKey.current === targetKey) setFailure("");
      try {
        const comments = await editProjectComments(targetProjectId, {
          document: targetDocument,
          composition: targetComposition,
          edit: operation,
        });
        if (activeKey.current === targetKey && key === sequence.current) {
          setResult({ key: targetKey, comments });
        }
        settle(true);
      } catch (error) {
        if (activeKey.current === targetKey && key === sequence.current) {
          setFailure(error instanceof Error ? error.message : String(error));
        }
        settle(false);
      } finally {
        pendingWrites.current -= 1;
        if (pendingWrites.current === 0) {
          setBusy(false);
          if (deferredRefresh.current) {
            deferredRefresh.current = false;
            void latestRefresh.current();
          }
        }
      }
    });

    return outcome;
  };
  const latestRefresh = useRef(refresh);
  useEffect(() => { latestRefresh.current = refresh; }, [refresh]);

  return {
    comments: resourceKey !== undefined && result?.key === resourceKey ? result.comments : empty,
    loaded: resourceKey !== undefined && result !== undefined && result.key === resourceKey,
    failure,
    busy,
    refresh,
    edit,
  };
}

export function ReviewPanel({
  review,
  document,
  composition,
  indexedComments,
  visibleComments,
  currentFrame,
  fps,
  endFrame,
  hasProgramme,
  filter,
  onFilterChange,
  state,
  composerRef,
  onSelectComment,
  onHoverComment,
  onLocateInTimeline,
  onToggleResolved,
  onDeleteComment,
  onStartEdit,
  onChangeDraftText,
  onSubmitCompose,
  onCancelCompose,
  onJumpToAnchor,
  onMoveAnchorToCurrentFrame,
  onToggleAnnotateFromComposer,
  onHoverMark,
  onDeleteMark,
  onClearMarks,
  onChangeEditText,
  onSaveEdit,
  onCancelEdit,
}: {
  readonly review: ReturnType<typeof useReviewComments>;
  readonly document: string;
  readonly composition: string;
  readonly indexedComments: readonly IndexedReviewComment[];
  readonly visibleComments: readonly IndexedReviewComment[];
  readonly currentFrame: number;
  readonly fps: number;
  readonly endFrame: number;
  readonly hasProgramme: boolean;
  readonly filter: ReviewFilter;
  readonly onFilterChange: (filter: ReviewFilter) => void;
  readonly state: ReviewInteractionState;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly onSelectComment: (entry: IndexedReviewComment) => void;
  readonly onHoverComment: (id: string | undefined) => void;
  readonly onLocateInTimeline: (entry: IndexedReviewComment) => void;
  readonly onToggleResolved: (comment: FeedbackComment) => void;
  readonly onDeleteComment: (comment: FeedbackComment) => void;
  readonly onStartEdit: (entry: IndexedReviewComment) => void;
  readonly onChangeDraftText: (text: string) => void;
  readonly onSubmitCompose: () => void;
  readonly onCancelCompose: () => void;
  readonly onJumpToAnchor: () => void;
  readonly onMoveAnchorToCurrentFrame: () => void;
  readonly onToggleAnnotateFromComposer: () => void;
  readonly onHoverMark: (index: number | undefined) => void;
  readonly onDeleteMark: (index: number) => void;
  readonly onClearMarks: () => void;
  readonly onChangeEditText: (text: string) => void;
  readonly onSaveEdit: () => void;
  readonly onCancelEdit: () => void;
}) {
  const t = useNleT();
  const itemRefs = useRef(new Map<string, HTMLLIElement>());
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string>();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const { loaded, busy, failure, refresh } = review;

  const selectedId = state.kind === "review" ? state.selectedId : state.kind === "edit" ? state.target.id : undefined;
  const hoveredId = state.kind === "review" ? state.hoveredId : undefined;
  const composeText = state.kind === "compose" ? state.text : "";
  const composeMarks = state.kind === "compose" ? state.marks : [];
  const composeDrifted = state.kind === "compose" && state.anchorFrame !== currentFrame;
  const editDrifted = state.kind === "edit" && state.targetFrame !== currentFrame;

  const openCount = indexedComments.filter(entry => !entry.comment.resolved).length;
  const doneCount = indexedComments.length - openCount;
  const filterCounts: Record<ReviewFilter, number> = {
    all: indexedComments.length,
    open: openCount,
    done: doneCount,
  };

  useEffect(() => {
    if (selectedId === undefined) return;
    itemRefs.current.get(selectedId)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedId]);

  useEffect(() => {
    if (state.kind !== "edit") return;
    const input = editTextareaRef.current;
    if (input !== null) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }, [state.kind === "edit" ? state.target.id : undefined]);

  useEffect(() => {
    setConfirmDeleteId(undefined);
  }, [selectedId, state.kind]);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
  }, []);

  // Auto-size compose textarea cleanly between 2 and 5 lines.
  useLayoutEffect(() => {
    const textarea = composerRef.current;
    if (textarea === null) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(128, Math.max(44, textarea.scrollHeight))}px`;
  }, [composeText, composerRef]);

  const handleCopyPrompt = () => {
    if (openCount === 0) return;
    const text = t("review.agentPrompt", {
      listCommand: buildReviewCommentsListCommand(document, composition),
      resolveCommand: REVIEW_COMMENT_RESOLVE_COMMAND,
      composition,
    });
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    }).catch(() => undefined);
  };

  const canSubmitCompose = loaded && hasProgramme && state.kind === "compose"
    && (composeText.trim().length > 0 || composeMarks.length > 0);
  const hasComposeDraft = state.kind === "compose" && (composeText.length > 0 || composeMarks.length > 0);
  const composeAnnotating = state.kind === "compose" && state.tool !== "select";

  return (
    <section className="nle-review" aria-label={t("review.title")}>
      <header className="nle-panel-header nle-review-header">
        <MessageSquareText size={15} strokeWidth={1.8} aria-hidden="true"/>
        <span className="nle-review-header-title">{t("review.title")}</span>
        {openCount > 0 ? (
          <span className="nle-review-header-badge">{t("review.openBadge", { count: openCount })}</span>
        ) : (
          <small>{indexedComments.length}</small>
        )}
        <div className="nle-review-header-actions">
          <button
            type="button"
            className="nle-review-copy-prompt"
            disabled={openCount === 0}
            onClick={handleCopyPrompt}
            title={copied ? t("review.copied") : t("review.copyPrompt")}
          >
            {copied ? <Check size={13} className="nle-review-copied-icon" aria-hidden="true"/> : <Copy size={13} aria-hidden="true"/>}
            <span>{copied ? t("review.copied") : t("review.copyPrompt")}</span>
          </button>
          <IconButton label={t("review.refresh")} disabled={busy} onClick={() => void refresh()}>
            <RefreshCw size={14} className={busy ? "nle-spin" : undefined}/>
          </IconButton>
        </div>
      </header>

      <div className="nle-review-filters">
        <div className="nle-review-segmented" role="group" aria-label={t("review.filterAria")}>
          {filters.map(value => (
            <button
              type="button"
              key={value.id}
              aria-pressed={value.id === filter}
              onClick={() => onFilterChange(value.id)}
            >
              <span>{t(value.labelKey)}</span>
              <small>{filterCounts[value.id]}</small>
            </button>
          ))}
        </div>
      </div>

      {failure && <p className="nle-review-error" role="alert">{failure}</p>}

      {visibleComments.length === 0 ? (
        <div className="nle-review-empty">
          <p>
            {!loaded
              ? (failure ? t("review.loadFailed") : t("review.loading"))
              : filter === "open"
                ? t("review.emptyOpen")
                : filter === "done"
                  ? t("review.emptyDone")
                  : t("review.emptyAll")}
          </p>
          {loaded && filter === "all" && hasProgramme && (
            <small>{t("review.emptyHint")}</small>
          )}
        </div>
      ) : (
        <ol className="nle-review-list">
          {visibleComments.map(entry => {
            const { comment, number, frame } = entry;
            const isEditing = state.kind === "edit" && state.target.id === comment.id;
            const isSelected = selectedId === comment.id;
            const isHovered = hoveredId === comment.id;
            const isAtFrame = frame === currentFrame;
            const isConfirmingDelete = confirmDeleteId === comment.id;
            const marks = comment.marks;
            const preview = commentPreviewText(comment, t("review.marksOnlyLabel"));

            return (
              <li
                key={comment.id}
                ref={node => {
                  if (node === null) itemRefs.current.delete(comment.id);
                  else itemRefs.current.set(comment.id, node);
                }}
                className="nle-review-card"
                data-selected={isSelected || undefined}
                data-hovered={isHovered || undefined}
                data-at-frame={isAtFrame || undefined}
                data-resolved={comment.resolved || undefined}
                data-editing={isEditing || undefined}
                onMouseEnter={() => {
                  if (state.kind === "review") onHoverComment(comment.id);
                }}
                onMouseLeave={() => {
                  if (state.kind === "review") onHoverComment(undefined);
                }}
                onClick={event => {
                  const target = event.target;
                  if (isEditing || !(target instanceof Element) || target.closest("button, form") || window.getSelection()?.isCollapsed === false) return;
                  onSelectComment(entry);
                }}
              >
                <div className="nle-review-card-head">
                  <span className="nle-review-card-num">#{number}</span>
                  <button
                    className="nle-review-time"
                    type="button"
                    data-active={(isAtFrame || isSelected) || undefined}
                    onClick={() => onSelectComment(entry)}
                  >
                    {reviewTimecode(frame, fps, endFrame)}
                  </button>
                  {marks !== undefined && marks.length > 0 && (
                    <MarkBreakdownBadge marks={marks} title={t("review.marksCount", { count: marks.length })}/>
                  )}

                  <div className="nle-review-card-actions">
                    {!isEditing && (
                      <div className="nle-review-card-secondary" data-visible={(isSelected || isConfirmingDelete) || undefined}>
                        <IconButton
                          label={t("review.locateInTimeline")}
                          disabled={busy}
                          onClick={() => onLocateInTimeline(entry)}
                        >
                          <LocateFixed size={13}/>
                        </IconButton>
                        <IconButton
                          label={t("review.edit")}
                          disabled={busy}
                          onClick={() => onStartEdit(entry)}
                        >
                          <Pencil size={13}/>
                        </IconButton>
                        <IconButton
                          label={t("review.delete")}
                          disabled={busy}
                          aria-expanded={isConfirmingDelete}
                          onClick={() => setConfirmDeleteId(current => (current === comment.id ? undefined : comment.id))}
                        >
                          <Trash2 size={13}/>
                        </IconButton>
                      </div>
                    )}
                    <IconButton
                      className="nle-review-resolve-btn"
                      label={comment.resolved ? t("review.markOpen") : t("review.markResolved")}
                      aria-pressed={comment.resolved}
                      disabled={busy}
                      onClick={() => onToggleResolved(comment)}
                    >
                      <CircleCheck size={15}/>
                    </IconButton>
                  </div>
                </div>

                {isEditing ? (
                  <form
                    className="nle-review-edit"
                    onSubmit={event => {
                      event.preventDefault();
                      onSaveEdit();
                    }}
                  >
                    {editDrifted && (
                      <div className="nle-review-drift-inline">
                        <span>{t("review.driftedBanner", { time: reviewTimecode(state.targetFrame, fps, endFrame) })}</span>
                        <button type="button" onClick={onJumpToAnchor}>{t("review.returnToFrame")}</button>
                      </div>
                    )}
                    <textarea
                      ref={editTextareaRef}
                      className="nle-multiline-input"
                      aria-label={t("review.editAria")}
                      rows={3}
                      value={state.text}
                      disabled={busy}
                      onChange={event => onChangeEditText(event.target.value)}
                      onKeyDown={event => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          onCancelEdit();
                        } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                          event.preventDefault();
                          onSaveEdit();
                        }
                      }}
                    />
                    <div className="nle-review-edit-footer">
                      <div className="nle-review-edit-marks">
                        {state.marks.length > 0 ? (
                          <InteractiveMarkChips
                            marks={state.marks}
                            selectedIndex={state.selectedMark}
                            hoveredIndex={state.hoveredMark}
                            onHoverMark={onHoverMark}
                            onDeleteMark={onDeleteMark}
                            onClearMarks={onClearMarks}
                          />
                        ) : (
                          <span className="nle-review-edit-hint">{t("review.editMarksHint")}</span>
                        )}
                      </div>
                      <div className="nle-review-edit-actions">
                        <button className="button small" type="button" onClick={onCancelEdit}>{t("common.cancel")}</button>
                        <button
                          className="button primary small"
                          type="submit"
                          disabled={busy || (state.text.trim().length === 0 && state.marks.length === 0)}
                        >
                          {t("common.save")}
                        </button>
                      </div>
                    </div>
                  </form>
                ) : (
                  <>
                    <p className="nle-review-text" data-from-canvas={preview.fromCanvas || undefined}>{preview.text}</p>
                    {isConfirmingDelete && (
                      <div className="nle-review-delete-confirm">
                        <span>{t("review.confirmDelete")}</span>
                        <div className="nle-review-delete-confirm-actions">
                          <button type="button" className="nle-review-inline-btn" onClick={() => setConfirmDeleteId(undefined)}>
                            {t("common.cancel")}
                          </button>
                          <button
                            type="button"
                            className="nle-review-inline-btn is-danger"
                            disabled={busy}
                            onClick={() => {
                              setConfirmDeleteId(undefined);
                              onDeleteComment(comment);
                            }}
                          >
                            {t("common.delete")}
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ol>
      )}

      <form
        className="nle-review-compose"
        data-dimmed={(state.kind === "edit") || undefined}
        onSubmit={event => {
          event.preventDefault();
          if (canSubmitCompose) onSubmitCompose();
        }}
      >
        <div
          className="nle-review-composer-box"
          data-locked={(state.kind === "compose") || undefined}
          data-drifted={composeDrifted || undefined}
        >
          <div className="nle-review-composer-head">
            {state.kind === "compose" ? (
              composeDrifted ? (
                <div className="nle-review-drift-bar">
                  <span className="nle-review-anchor-pill" data-drifted="true">
                    <Lock size={11} aria-hidden="true"/>
                    <span>{reviewTimecode(state.anchorFrame, fps, endFrame)}</span>
                  </span>
                  <div className="nle-review-drift-actions">
                    <button type="button" onClick={onJumpToAnchor}>{t("review.returnToFrame")}</button>
                    <button type="button" onClick={onMoveAnchorToCurrentFrame}>{t("review.moveAnchorHere")}</button>
                  </div>
                </div>
              ) : (
                <span className="nle-review-anchor-pill" data-locked="true">
                  <Lock size={11} aria-hidden="true"/>
                  <span>{reviewTimecode(state.anchorFrame, fps, endFrame)}</span>
                </span>
              )
            ) : (
              <span className="nle-review-anchor-pill" data-live="true">
                <Clock3 size={11} aria-hidden="true"/>
                <span>{reviewTimecode(currentFrame, fps, endFrame)}</span>
                <small>{t("review.currentFrame")}</small>
              </span>
            )}
          </div>

          <textarea
            ref={composerRef}
            className="nle-review-composer-textarea"
            rows={2}
            aria-label={t("review.textAria")}
            placeholder={t("review.placeholder")}
            value={composeText}
            disabled={!hasProgramme || state.kind === "edit"}
            onChange={event => onChangeDraftText(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && (!event.shiftKey || event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                if (canSubmitCompose) onSubmitCompose();
              } else if (event.key === "Escape" && state.kind === "compose" && !hasComposeDraft) {
                event.preventDefault();
                onCancelCompose();
                event.currentTarget.blur();
              }
            }}
          />

          <div className="nle-review-composer-foot">
            <div className="nle-review-composer-foot-left">
              <IconButton
                className="nle-review-composer-mark-trigger"
                label={t("review.quickAnnotate")}
                aria-pressed={composeAnnotating}
                disabled={!hasProgramme || state.kind === "edit"}
                onClick={onToggleAnnotateFromComposer}
              >
                <Brush size={14}/>
              </IconButton>
              {state.kind === "compose" && composeMarks.length > 0 && (
                <InteractiveMarkChips
                  marks={composeMarks}
                  selectedIndex={state.selectedMark}
                  hoveredIndex={state.hoveredMark}
                  onHoverMark={onHoverMark}
                  onDeleteMark={onDeleteMark}
                  onClearMarks={onClearMarks}
                />
              )}
            </div>

            <div className="nle-review-composer-foot-right">
              {hasComposeDraft && (
                <button type="button" className="nle-review-composer-cancel" onClick={onCancelCompose}>
                  {t("common.cancel")}
                </button>
              )}
              <button
                type="submit"
                className="nle-review-send-btn"
                aria-label={t("review.send")}
                title={t("review.send")}
                disabled={!canSubmitCompose}
                data-ready={canSubmitCompose || undefined}
              >
                <ArrowUp size={14} strokeWidth={2.2}/>
              </button>
            </div>
          </div>
        </div>
      </form>
    </section>
  );
}
