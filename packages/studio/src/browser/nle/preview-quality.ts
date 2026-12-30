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

const windowMs = 1_000;
const tickMs = 250;
const warmupMs = 500;
const downgradeRatio = 0.8;
const upgradeRatio = 0.95;
/** Two slow windows after the warm-up lower the quality about a second into playback. */
const downgradeWindows = 2;
const upgradeWindows = 40;
/** Time a new quality gets before it is judged. Raising it again waits longer than lowering it. */
const downgradeCooldownMs = 1_500;
const upgradeCooldownMs = 10_000;
const changeLimit = 6;
const changeWindowMs = 60_000;

/**
 * Feeds confirmed presentation times into a bounded window and steps the effective tier
 * for this Surface. Each NLE browser Surface owns its own preview tier on the Host, so
 * visibility alone gates measurement with no cross-tab lock.
 * The returned callback is the one the programme preview Worker reports each played frame through.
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
    // Frame times of a pause say nothing about speed. The chosen quality and how long it has held stay.
    samples.current = [];
    startedAt.current = undefined;
    if (!options.auto || !options.playing) return;
    startedAt.current = performance.now();
    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        samples.current = [];
        misses.current = 0;
        steady.current = 0;
        startedAt.current = performance.now();
      } else {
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
        samples.current = [];
        misses.current = 0;
        steady.current = 0;
        startedAt.current = now;
        return;
      }
      const started = startedAt.current ?? now;
      if (now - started < warmupMs) return;
      const cutoff = now - windowMs;
      const list = samples.current;
      while (list.length > 0 && list[0]! < cutoff) list.shift();
      const span = Math.min(windowMs, now - Math.max(started, cutoff)) / 1_000;
      if (span <= 0) return;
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
      if (now - changedAt.current < (steady.current >= upgradeWindows ? upgradeCooldownMs : downgradeCooldownMs)) return;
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
    };
  }, [options.auto, options.playing]);

  return presented;
}
