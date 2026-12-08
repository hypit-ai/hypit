import type { WorkspaceMode } from "./api.js";
import type { StudioMessageKey } from "./shared/i18n.js";

export type CurationItem = {
  readonly id: string;
  readonly source: "official" | "community";
  readonly titleKey: StudioMessageKey;
  readonly descriptionKey: StudioMessageKey;
  readonly spec: string;
  readonly aspectRatio: string;
  readonly imageUrl: string;
  readonly defaultMode: WorkspaceMode;
};

export const curationItems: readonly CurationItem[] = [
  // Column 1 (16:9 -> 9:14 -> 4:3)
  {
    id: "keynote-opener",
    source: "official",
    titleKey: "curation.keynote-opener.title",
    descriptionKey: "curation.keynote-opener.summary",
    spec: "16:9 / 60fps",
    aspectRatio: "16 / 9",
    imageUrl: new URL("./assets/curation/01-keynote-opener.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "kinetic-ranking",
    source: "official",
    titleKey: "curation.kinetic-ranking.title",
    descriptionKey: "curation.kinetic-ranking.summary",
    spec: "4:3 / 60fps",
    aspectRatio: "4 / 3",
    imageUrl: new URL("./assets/curation/03-kinetic-ranking.webp", import.meta.url).href,
    defaultMode: "timeline",
  },

  // Column 2 (3:4 -> 16:9 -> 1:1)
  {
    id: "fashion-lookbook",
    source: "community",
    titleKey: "curation.fashion-lookbook.title",
    descriptionKey: "curation.fashion-lookbook.summary",
    spec: "3:4 / 24fps",
    aspectRatio: "3 / 4",
    imageUrl: new URL("./assets/curation/06-fashion-lookbook.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "aigc-shot-board",
    source: "official",
    titleKey: "curation.aigc-shot-board.title",
    descriptionKey: "curation.aigc-shot-board.summary",
    spec: "Canvas / 4 Nodes",
    aspectRatio: "16 / 9",
    imageUrl: new URL("./assets/curation/07-aigc-shot-board.webp", import.meta.url).href,
    defaultMode: "canvas",
  },
  {
    id: "product-macro-film",
    source: "official",
    titleKey: "curation.product-macro-film.title",
    descriptionKey: "curation.product-macro-film.summary",
    spec: "1:1 / 60fps",
    aspectRatio: "1 / 1",
    imageUrl: new URL("./assets/curation/04-product-macro-film.webp", import.meta.url).href,
    defaultMode: "timeline",
  },

  // Column 3 (1:1 -> 21:9 -> 4:5)
  {
    id: "brand-motion-system",
    source: "official",
    titleKey: "curation.brand-motion-system.title",
    descriptionKey: "curation.brand-motion-system.summary",
    spec: "1:1 / Pack",
    aspectRatio: "1 / 1",
    imageUrl: new URL("./assets/curation/08-brand-motion-system.webp", import.meta.url).href,
    defaultMode: "canvas",
  },
  {
    id: "anamorphic-reel",
    source: "community",
    titleKey: "curation.anamorphic-reel.title",
    descriptionKey: "curation.anamorphic-reel.summary",
    spec: "2.39:1 / 24fps",
    aspectRatio: "21 / 9",
    imageUrl: new URL("./assets/curation/05-anamorphic-reel.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "neon-street-grade",
    source: "community",
    titleKey: "curation.neon-street-grade.title",
    descriptionKey: "curation.neon-street-grade.summary",
    spec: "4:5 / 24fps",
    aspectRatio: "4 / 5",
    imageUrl: new URL("./assets/curation/10-neon-street-grade.webp", import.meta.url).href,
    defaultMode: "timeline",
  },

  // Column 4 (4:5 -> 16:10 -> 4:3)
  {
    id: "sound-reactive-cut",
    source: "community",
    titleKey: "curation.sound-reactive-cut.title",
    descriptionKey: "curation.sound-reactive-cut.summary",
    spec: "4:5 / 60fps",
    aspectRatio: "4 / 5",
    imageUrl: new URL("./assets/curation/12-sound-reactive-cut.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "spline-chart-reveal",
    source: "community",
    titleKey: "curation.spline-chart-reveal.title",
    descriptionKey: "curation.spline-chart-reveal.summary",
    spec: "16:10 / GPU",
    aspectRatio: "16 / 10",
    imageUrl: new URL("./assets/curation/09-spline-chart-reveal.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "architectural-timelapse",
    source: "official",
    titleKey: "curation.architectural-timelapse.title",
    descriptionKey: "curation.architectural-timelapse.summary",
    spec: "4:3 / 60fps",
    aspectRatio: "4 / 3",
    imageUrl: new URL("./assets/curation/15-architectural-timelapse.webp", import.meta.url).href,
    defaultMode: "timeline",
  },

  // Column 5 (21:9 -> 3:4 -> 16:9)
  {
    id: "editorial-title-pack",
    source: "official",
    titleKey: "curation.editorial-title-pack.title",
    descriptionKey: "curation.editorial-title-pack.summary",
    spec: "2.39:1 / 24fps",
    aspectRatio: "21 / 9",
    imageUrl: new URL("./assets/curation/11-editorial-title-pack.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "portrait-cinema-lut",
    source: "community",
    titleKey: "curation.portrait-cinema-lut.title",
    descriptionKey: "curation.portrait-cinema-lut.summary",
    spec: "3:4 / 24fps",
    aspectRatio: "3 / 4",
    imageUrl: new URL("./assets/curation/14-portrait-cinema-lut.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "whiteboard-explainer",
    source: "official",
    titleKey: "curation.whiteboard-explainer.title",
    descriptionKey: "curation.whiteboard-explainer.summary",
    spec: "16:9 / 30fps",
    aspectRatio: "16 / 9",
    imageUrl: new URL("./assets/curation/13-whiteboard-explainer.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
];
