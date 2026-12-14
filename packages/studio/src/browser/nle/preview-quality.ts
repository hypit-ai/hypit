import { useCallback, useEffect, useRef } from "react";
import { previewTierAbove, previewTierBelow, type NleStudioPreviewTier } from "@hypit/nle/session/shared";

/** Automatic monitor quality: measure confirmed presentations, step down first, rebound slowly. */
export type PreviewQualityOptions = {
  readonly auto: boolean;
  readonly playing: boolean;
  readonly tier: NleStudioPreviewTier;
  readonly fps: number;
  /** Session-scoped lock key so only one visible playing window per session reports automatic tier changes. */
  readonly sessionKey?: string;
  readonly onTier: (tier: NleStudioPreviewTier) => void;
};

const windowMs = 2_000;
const tickMs = 500;
const warmupMs = 1_500;
const downgradeRatio = 0.8;
const upgradeRatio = 0.95;
const downgradeWindows = 5;
const upgradeWindows = 20;
const cooldownMs = 5_000;
const changeLimit = 6;
const changeWindowMs = 60_000;

/**
 * Acquires a browser-managed exclusive Web Lock scoped to one NLE session.
 * The browser automatically releases the lock on tab close or crash and never blocks
 * unrelated sessions in other tabs.
 */
function acquireSessionReporterLock(lockName: string, onGranted: (active: boolean) => void): () => void {
  let released = false;
  let releaseHold: (() => void) | undefined;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks === undefined || typeof locks.request !== "function") {
    onGranted(true);
    return () => { onGranted(false); };
  }
  void locks.request(lockName, { ifAvailable: true }, async lock => {
    if (lock === null || released) {
      if (!released) onGranted(false);
      return;
    }
    onGranted(true);
    await new Promise<void>(resolve => {
      if (released) {
        resolve();
        return;
      }
      releaseHold = resolve;
    });
  }).catch(() => {
    if (!released) onGranted(true);
  });
  return () => {
    released = true;
    onGranted(false);
    releaseHold?.();
    releaseHold = undefined;
  };
}

/**
 * Feeds confirmed presentation times into a bounded window and steps the effective tier.
 * The returned callback is the one the programme iframe reports each played frame through.
 */
export function usePreviewQuality(options: PreviewQualityOptions) {
  const current = useRef(options);
  current.current = options;
  const samples = useRef<number[]>([]);
  const startedAt = useRef<number | undefined>(undefined);
  const misses = useRef(0);
  const steady = useRef(0);
  const changedAt = useRef(-Infinity);
  const changes = useRef<number[]>([]);

  const presented = useCallback((_frame: number, at: number) => {
    const list = samples.current;
    const cutoff = at - windowMs;
    list.push(at);
    while (list.length > 0 && list[0]! < cutoff) list.shift();
  }, []);

  useEffect(() => {
    if (!options.auto || !options.playing) {
      samples.current = [];
      misses.current = 0;
      steady.current = 0;
      startedAt.current = undefined;
      return;
    }
    const lockName = `hypit:nle:preview-reporter:${options.sessionKey ?? "default"}`;
    let isReporter = false;
    let releaseLock: (() => void) | undefined;

    const resetWindow = (now = performance.now()) => {
      samples.current = [];
      misses.current = 0;
      steady.current = 0;
      startedAt.current = now;
    };

    const syncLock = () => {
      if (document.visibilityState === "visible") {
        if (releaseLock === undefined) {
          releaseLock = acquireSessionReporterLock(lockName, granted => {
            isReporter = granted;
            if (granted) resetWindow();
          });
        }
      } else {
        releaseLock?.();
        releaseLock = undefined;
        isReporter = false;
        resetWindow();
      }
    };

    resetWindow();
    syncLock();

    const onVisibility = () => { syncLock(); };
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setInterval(() => {
      const now = performance.now();
      const active = current.current;
      if (!active.auto || !active.playing || !(active.fps > 0)) return;
      if (document.visibilityState !== "visible") {
        syncLock();
        return;
      }
      if (!isReporter) {
        // Retry acquiring the session Web Lock if the previous holder stopped playing or closed.
        releaseLock?.();
        releaseLock = undefined;
        syncLock();
        resetWindow(now);
        return;
      }
      const started = startedAt.current ?? now;
      if (now - started < warmupMs) return;
      const cutoff = now - windowMs;
      const list = samples.current;
      while (list.length > 0 && list[0]! < cutoff) list.shift();
      const span = Math.min(windowMs, now - Math.max(started, cutoff)) / 1_000;
      if (span <= 0) return;
      if (now - changedAt.current < cooldownMs) return;
      const recent = changes.current.filter(at => now - at < changeWindowMs);
      changes.current = recent;
      const measured = list.length / span;
      if (measured < active.fps * downgradeRatio) {
        misses.current += 1;
        steady.current = 0;
      } else if (measured > active.fps * upgradeRatio) {
        steady.current += 1;
        misses.current = 0;
      } else {
        misses.current = 0;
        steady.current = 0;
      }
      const next = misses.current >= downgradeWindows ? previewTierBelow(active.tier)
        : steady.current >= upgradeWindows ? previewTierAbove(active.tier) : undefined;
      if (next === undefined || recent.length >= changeLimit) return;
      changedAt.current = now;
      changes.current.push(now);
      resetWindow(now);
      active.onTier(next);
    }, tickMs);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(timer);
      releaseLock?.();
      releaseLock = undefined;
      isReporter = false;
      samples.current = [];
      misses.current = 0;
      steady.current = 0;
      startedAt.current = undefined;
    };
  }, [options.auto, options.playing, options.sessionKey]);

  return presented;
}
