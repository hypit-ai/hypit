/**
 * Lazy target clears shared by both drivers. A clear is recorded, then either fused into the next draw's
 * load operation, discarded because the target is overwritten, or executed before the target is read.
 */

export type ClearColor = readonly [number, number, number, number];

export type PendingClears<K extends object> = {
  record(target: K, rgba: ClearColor): void;
  discard(target: K): void;
  discardAll(): void;
  /** Take the recorded clear so the caller can fuse it into its own draw. */
  consume(target: K): ClearColor | null;
  /** Execute the recorded clear, if any, before `target` is sampled, copied or drawn over. */
  flush(target: K | null | undefined): void;
  flushAll(): void;
  /**
   * Clear color a draw into `target` starts with, or `null` to load existing contents: an explicit `clear`
   * replaces the recorded one, `consumePendingClear` fuses it, and otherwise it executes first.
   */
  resolveForDraw(
    target: K,
    draw: { readonly clear?: ClearColor | null; readonly consumePendingClear?: boolean },
  ): ClearColor | null;
};

export function createPendingClears<K extends object>(driver: {
  execute(clears: readonly (readonly [K, ClearColor])[]): void;
  readonly onFusedClear?: (() => void) | undefined;
}): PendingClears<K> {
  const recorded = new Map<K, ClearColor>();

  function consume(target: K): ClearColor | null {
    const rgba = recorded.get(target);
    if (!rgba) return null;
    recorded.delete(target);
    driver.onFusedClear?.();
    return rgba;
  }

  function flush(target: K | null | undefined): void {
    if (!target || recorded.size === 0) return;
    const rgba = recorded.get(target);
    if (!rgba) return;
    recorded.delete(target);
    driver.execute([[target, rgba]]);
  }

  return {
    record: (target, rgba) => { recorded.set(target, [rgba[0], rgba[1], rgba[2], rgba[3]]); },
    discard: target => { recorded.delete(target); },
    discardAll: () => { recorded.clear(); },
    consume,
    flush,
    flushAll(): void {
      if (recorded.size === 0) return;
      const clears = [...recorded];
      recorded.clear();
      driver.execute(clears);
    },
    resolveForDraw(target, draw): ClearColor | null {
      if (draw.clear) {
        recorded.delete(target);
        return draw.clear;
      }
      if (draw.consumePendingClear) return consume(target);
      flush(target);
      return null;
    },
  };
}
