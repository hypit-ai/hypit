import { useMemo, useState } from "react";
import { flushSync } from "react-dom";

type Move = { readonly id: string; readonly before: string | undefined };

/** Project released moves onto an ordered list until their receipts arrive. */
export function useGestureOrder<T extends { readonly id: string }>(
  entries: readonly T[],
  onMove: (id: string, before?: string) => Promise<void>,
  scope?: string,
  sliceEnd?: (list: readonly T[], index: number) => number,
  groupEnd?: (list: readonly T[], index: number) => number,
) {
  const [moves, setMoves] = useState<readonly Move[]>([]);
  const [owner, setOwner] = useState(scope);
  if (owner !== scope) {
    setOwner(scope);
    setMoves([]);
  }
  const ordered = useMemo(() => {
    if (moves.length === 0) return entries;
    const next = [...entries];
    for (const { id, before } of moves) {
      const from = next.findIndex(entry => entry.id === id);
      if (from < 0) continue;
      const end = sliceEnd ? Math.max(from, sliceEnd(next, from)) : from;
      const count = end - from + 1;
      const to = before === undefined
        ? (groupEnd ? Math.max(0, Math.min(next.length, groupEnd(next, from))) : next.length)
        : next.findIndex(entry => entry.id === before);
      if (to < 0 || (to >= from && to <= end + 1)) continue;
      const block = next.splice(from, count);
      next.splice(to > from ? to - count : to, 0, ...block);
    }
    return next;
  }, [entries, groupEnd, moves, sliceEnd]);

  const submit = (id: string, before: string | undefined) => {
    const move = { id, before };
    flushSync(() => setMoves(previous => [...previous, move]));
    const settle = () => setMoves(previous => previous.filter(pending => pending !== move));
    void onMove(id, before).then(settle, settle);
  };

  return { ordered, order: ordered.map(entry => entry.id).join("\0"), pending: moves.length > 0, submit };
}
