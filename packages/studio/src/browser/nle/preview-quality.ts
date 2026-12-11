import { useCallback, useEffect, useRef } from "react";
import { nleStudioPreviewTierScale, previewTierAbove, previewTierBelow, type NleStudioPreviewTier } from "@hypit/nle/session/shared";

/** Automatic monitor quality: measure confirmed presentations, step down first, rebound slowly. */
export type PreviewQualityOptions = {
  readonly auto: boolean;
  readonly playing: boolean;
  readonly tier: NleStudioPreviewTier;
  readonly maxTier?: NleStudioPreviewTier;
  readonly fps: number;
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
const reporterKey = "hypit:nle:preview-reporter";
const reporterLifetimeMs = 8_000;

const reporterId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** One visible, playing window at a time measures the session's automatic tier. */
function claimReporter(wallNow = Date.now(), force = false): boolean {
  try {
    if (!force) {
      const raw = localStorage.getItem(reporterKey);
      if (raw !== null) {
        const value = JSON.parse(raw) as { readonly id?: unknown; readonly at?: unknown };
        if (typeof value.id === "string" && typeof value.at === "number"
          && wallNow - value.at >= 0 && wallNow - value.at < reporterLifetimeMs && value.id !== reporterId) {
          return false;
        }
      }
    }
    localStorage.setItem(reporterKey, JSON.stringify({ id: reporterId, at: wallNow }));
    return true;
  } catch { return true; }
}

function releaseReporter(): void {
  try {
    const raw = localStorage.getItem(reporterKey);
    if (raw === null) return;
    const value = JSON.parse(raw) as { readonly id?: unknown };
    if (value.id === reporterId) localStorage.removeItem(reporterKey);
  } catch { /* The measurement has stopped either way. */ }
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
      releaseReporter();
      samples.current = [];
      misses.current = 0;
      steady.current = 0;
      startedAt.current = undefined;
      return;
    }
    samples.current = [];
    misses.current = 0;
    steady.current = 0;
    startedAt.current = performance.now();
    if (document.visibilityState === "visible") claimReporter(Date.now(), true);
    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        releaseReporter();
        samples.current = [];
        misses.current = 0;
        steady.current = 0;
        startedAt.current = performance.now();
      } else {
        claimReporter(Date.now(), true);
        samples.current = [];
        startedAt.current = performance.now();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setInterval(() => {
      const now = performance.now();
      const active = current.current;
      if (!active.auto || !active.playing || !(active.fps > 0)) return;
      if (document.visibilityState !== "visible") {
        releaseReporter();
        samples.current = [];
        misses.current = 0;
        steady.current = 0;
        startedAt.current = now;
        return;
      }
      if (!claimReporter(Date.now())) {
        samples.current = [];
        misses.current = 0;
        steady.current = 0;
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
      const candidate = misses.current >= downgradeWindows ? previewTierBelow(active.tier)
        : steady.current >= upgradeWindows ? previewTierAbove(active.tier) : undefined;
      const maxScale = active.maxTier === undefined ? Infinity : nleStudioPreviewTierScale[active.maxTier];
      const next = candidate !== undefined && nleStudioPreviewTierScale[candidate] <= maxScale ? candidate : undefined;
      if (next === undefined || recent.length >= changeLimit) return;
      changedAt.current = now;
      changes.current.push(now);
      misses.current = 0;
      steady.current = 0;
      samples.current = [];
      startedAt.current = now;
      active.onTier(next);
    }, tickMs);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(timer);
      releaseReporter();
      samples.current = [];
      misses.current = 0;
      steady.current = 0;
      startedAt.current = undefined;
    };
  }, [options.auto, options.playing]);

  return presented;
}
