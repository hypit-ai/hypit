import type { NleTimelineScene, NleTimelineSceneItem } from "@hypit/nle/surface";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { enterMotion } from "./motion.js";
import { timecode } from "./timecode.js";
import { timelineItemLabel } from "./timelineGeometry.js";

export function TimelineCaptionList({ scene, selection, onSelect }: {
  readonly scene: NleTimelineScene;
  readonly selection: readonly string[];
  readonly onSelect: (item: NleTimelineSceneItem) => void;
}) {
  const reduced = useReducedMotion();
  const fps = scene.editRate.numerator / scene.editRate.denominator;
  const entries = scene.tracks.filter(track => track.role === "subtitle")
    .flatMap(track => track.items.map(item => ({ item, label: timelineItemLabel(item, track.role) })))
    .sort((a, b) => a.item.startFrame - b.item.startFrame);
  if (!entries.length) return <p className="nle-empty">当前时间线暂无字幕</p>;
  return <ol className="nle-caption-list"><AnimatePresence initial={false}>
    {entries.map(({ item, label }) => <motion.li key={item.id} {...enterMotion(reduced)} className={selection.includes(item.id) ? "selected" : undefined}>
      <button type="button" className="nle-caption-entry" aria-current={selection.includes(item.id) || undefined} onClick={() => onSelect(item)}>
        <time>{timecode(item.startFrame, fps)}</time>
        <span className="nle-caption-entry-content">{label}</span>
      </button>
    </motion.li>)}
  </AnimatePresence></ol>;
}
