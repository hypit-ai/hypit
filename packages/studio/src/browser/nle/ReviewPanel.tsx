import { studioText as localize } from "./studio-locale.js";
import type { FeedbackComment, FeedbackEdit } from "@hypit/project/comments";
import { compareExactTemporalValues, exactTemporalRational, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { ArrowUp, CircleCheck, Clock3, MessageSquareText, Pencil, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { request } from "./api.js";
import { IconButton } from "./common.js";

const filters = [
  { id: "all", zh: "全部", en: "All" },
  { id: "open", zh: "待处理", en: "Open" },
  { id: "done", zh: "已完成", en: "Resolved" },
] as const;
const empty: readonly FeedbackComment[] = [];

export function useReviewComments(composition: string | undefined) {
  const [result, setResult] = useState<{ composition: string; comments: readonly FeedbackComment[] }>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const writing = useRef(false);
  const resource = composition === undefined ? undefined : `api/feedback?composition=${encodeURIComponent(composition)}`;

  const refresh = useCallback(async () => {
    if (composition === undefined || resource === undefined || writing.current) return;
    const key = ++sequence.current;
    try {
      const comments = await request<readonly FeedbackComment[]>(resource);
      if (key === sequence.current) { setResult({ composition, comments }); setFailure(""); }
    } catch (error) {
      if (key === sequence.current) setFailure(error instanceof Error ? error.message : String(error));
    }
  }, [composition, resource]);

  useEffect(() => {
    setFailure("");
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { sequence.current++; window.removeEventListener("focus", refresh); };
  }, [refresh]);

  const edit = async (operation: FeedbackEdit): Promise<boolean> => {
    if (composition === undefined || resource === undefined || writing.current) return false;
    const key = ++sequence.current;
    writing.current = true;
    setBusy(true);
    setFailure("");
    try {
      const comments = await request<readonly FeedbackComment[]>(resource, operation);
      if (key === sequence.current) setResult({ composition, comments });
      return true;
    } catch (error) {
      if (key === sequence.current) setFailure(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      writing.current = false;
      setBusy(false);
      if (key !== sequence.current) void latestRefresh.current();
    }
  };
  const latestRefresh = useRef(refresh);
  useEffect(() => { latestRefresh.current = refresh; }, [refresh]);

  return { comments: result?.composition === composition ? result?.comments ?? empty : empty,
    loaded: result !== undefined && result.composition === composition, failure, busy, refresh, edit };
}

function commentTime(at: ExactTemporalValue): string {
  const { numerator, denominator } = exactTemporalRational(at);
  const centiseconds = (numerator * 200n + denominator) / (denominator * 2n);
  const two = (value: bigint) => String(value).padStart(2, "0");
  return `${two(centiseconds / 6000n)}:${two(centiseconds / 100n % 60n)}.${two(centiseconds % 100n)}`;
}

export function ReviewPanel({ review, at, capture, jump, hasProgramme }: {
  readonly review: ReturnType<typeof useReviewComments>;
  readonly at: ExactTemporalValue;
  readonly capture: () => ExactTemporalValue;
  readonly jump: (at: ExactTemporalValue) => void;
  readonly hasProgramme: boolean;
}) {
  const [filter, setFilter] = useState<typeof filters[number]["id"]>("all");
  const [draft, setDraft] = useState("");
  const [anchor, setAnchor] = useState<ExactTemporalValue>();
  const [editing, setEditing] = useState<{ before: FeedbackComment; text: string }>();
  const { comments, loaded, busy, failure, refresh, edit } = review;
  const shown = comments.map((comment, index) => ({ comment, number: index + 1 }))
    .filter(({ comment }) => filter === "all" || comment.resolved === (filter === "done"))
    .sort((left, right) => compareExactTemporalValues(left.comment.at, right.comment.at));
  const submit = async () => {
    if (!loaded || busy || !hasProgramme || !draft.trim()) return;
    if (await edit({ kind: "add", at: anchor ?? capture(), text: draft })) {
      setDraft("");
      setAnchor(undefined);
    }
  };
  return <section className="nle-review" aria-label={localize("评论", "Comments")}>
    <header className="nle-panel-header nle-review-header">
      <MessageSquareText size={16}/><span>{localize("评论", "Comments")}</span><small>{comments.length}</small>
      <IconButton label={localize("刷新评论", "Refresh comments")} disabled={busy} onClick={() => void refresh()}><RefreshCw size={14}/></IconButton>
    </header>
    <div className="nle-review-filters" role="group" aria-label={localize("筛选评论", "Filter comments")}>
      {filters.map(value => <button type="button" key={value.id} className="button" aria-pressed={value.id === filter}
        onClick={() => setFilter(value.id)}>{localize(value.zh, value.en)}</button>)}
    </div>
    {failure && <p className="nle-review-error" role="alert">{failure}</p>}
    {shown.length === 0 ? <p className="nle-review-empty">{!loaded ? (failure ? localize("无法读取评论", "Unable to load comments") : localize("正在读取评论…", "Loading comments…"))
      : filter === "open" ? localize("没有待处理的评论", "No open comments") : filter === "done" ? localize("没有已完成的评论", "No resolved comments") : localize("还没有评论", "No comments yet")}</p>
      : <ol className="nle-review-list">{shown.map(({ comment, number }) => <li key={comment.id} data-resolved={comment.resolved || undefined}
        onClick={event => {
          const target = event.target;
          if (!(target instanceof Element) || target.closest("button, form") || window.getSelection()?.isCollapsed === false) return;
          jump(comment.at);
        }}>
        <div className="nle-review-card-head">
          <button className="nle-review-time" type="button" onClick={() => jump(comment.at)}>{commentTime(comment.at)}</button>
          <small>#{number}</small>
          <IconButton label={comment.resolved ? localize("标记为待处理", "Mark open") : localize("标记为已完成", "Mark resolved")} aria-pressed={comment.resolved}
            disabled={busy} onClick={() => void edit({ kind: "update", before: comment, text: comment.text, resolved: !comment.resolved })}>
            <CircleCheck size={16}/>
          </IconButton>
          <IconButton label={localize("编辑评论", "Edit comment")} disabled={busy} onClick={() => setEditing({ before: comment, text: comment.text })}><Pencil size={14}/></IconButton>
          <IconButton label={localize("删除评论", "Delete comment")} disabled={busy} onClick={() => void edit({ kind: "remove", before: comment })}><Trash2 size={14}/></IconButton>
        </div>
        {editing?.before.id === comment.id ? <form className="nle-review-edit" onSubmit={async event => {
          event.preventDefault();
          if (await edit({ kind: "update", before: editing.before, text: editing.text, resolved: editing.before.resolved })) setEditing(undefined);
        }}>
          <textarea className="nle-multiline-input" aria-label={localize("修改评论", "Edit comment")} rows={3} value={editing.text} onChange={event => setEditing({ ...editing, text: event.target.value })}/>
          <div><button className="button" type="button" onClick={() => setEditing(undefined)}>{localize("取消", "Cancel")}</button>
            <button className="button primary" type="submit" disabled={busy || !editing.text.trim()}>{localize("保存", "Save")}</button></div>
        </form> : <p className="nle-review-text">{comment.text}</p>}
      </li>)}</ol>}
    <form className="nle-review-compose" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <button className="nle-review-time" type="button" aria-label={localize("把评论锚定到当前画面", "Anchor comment to the current frame")} disabled={!hasProgramme || busy}
        onClick={() => setAnchor(capture())}><Clock3 size={13}/>{commentTime(anchor ?? at)}</button>
      <div className="nle-review-input">
        <textarea className="nle-multiline-input" rows={3} aria-label={localize("评论正文", "Comment text")} placeholder={localize("想调整哪里？", "What should change?")} value={draft} disabled={!hasProgramme || busy}
          onFocus={() => { if (anchor === undefined) setAnchor(capture()); }}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            void submit();
          }}/>
        <IconButton label={localize("发送评论", "Send comment")} disabled={busy || !loaded || !hasProgramme || !draft.trim()}
          onClick={() => void submit()}><ArrowUp size={14}/></IconButton>
      </div>
    </form>
  </section>;
}
