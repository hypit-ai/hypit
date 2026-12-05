import type { WorkspaceMode } from "./api.js";

export type CurationCategory = "all" | "template" | "canvas" | "component";
export type CurationPosterId =
  | "keynote-open"
  | "ranking-bars"
  | "canvas-board"
  | "vertical-cut"
  | "chart-motion"
  | "whiteboard-course";

export type CurationItem = {
  readonly id: string;
  readonly category: Exclude<CurationCategory, "all">;
  readonly source: "official" | "community";
  readonly title: string;
  readonly titleEn: string;
  readonly description: string;
  readonly descriptionEn: string;
  readonly spec: string;
  readonly poster: CurationPosterId;
  readonly defaultMode: WorkspaceMode;
};

export const curationItems: readonly CurationItem[] = [
  {
    id: "keynote-opener",
    category: "template",
    source: "official",
    title: "产品发布会 · 开场短片",
    titleEn: "Product Keynote · Opener",
    description: "多时间线节奏、标题动效与转场基线，一键新建直接进入时间线开剪。",
    descriptionEn: "Multi-composition pacing, kinetic titles and transitions ready to edit.",
    spec: "16:9 · 60fps",
    poster: "keynote-open",
    defaultMode: "timeline",
  },
  {
    id: "aigc-shot-board",
    category: "canvas",
    source: "official",
    title: "概念图到视频 · 画布配方",
    titleEn: "Concept-to-Video · Canvas Recipe",
    description: "文生图、图生视频与音色设计串联的 AIGC 探索画布，适合快速试镜。",
    descriptionEn: "Chained image generation, video motion and voice design board.",
    spec: "Canvas · 4 Nodes",
    poster: "canvas-board",
    defaultMode: "canvas",
  },
  {
    id: "kinetic-ranking",
    category: "component",
    source: "official",
    title: "动态梯度排行榜组件",
    titleEn: "Kinetic Tier Leaderboard",
    description: "数据驱动的 S/A/B/C 榜单动画，直接拖入时间线编辑条目与节奏。",
    descriptionEn: "Data-driven tier ranking motion component for NLE timelines.",
    spec: "TSX · 60fps",
    poster: "ranking-bars",
    defaultMode: "timeline",
  },
  {
    id: "talking-head-916",
    category: "template",
    source: "official",
    title: "口播精剪 · 9:16 竖屏",
    titleEn: "Talking-Head Cut · 9:16",
    description: "竖屏安全区构图、逐词高亮字幕与气口剪辑工作流。",
    descriptionEn: "Vertical framing with word-aligned active captions and crisp cuts.",
    spec: "9:16 · 30fps",
    poster: "vertical-cut",
    defaultMode: "timeline",
  },
  {
    id: "spline-chart-reveal",
    category: "component",
    source: "community",
    title: "曲线数据揭示动效",
    titleEn: "Spline Chart Reveal",
    description: "可调关键帧的增长曲线与实时浮标，适合科技解读与数据叙事。",
    descriptionEn: "Keyframeable spline chart and floating metric callout component.",
    spec: "Vector · GPU",
    poster: "chart-motion",
    defaultMode: "timeline",
  },
  {
    id: "whiteboard-explainer",
    category: "template",
    source: "official",
    title: "知识讲解 · 章节白板",
    titleEn: "Explainer · Chapter Whiteboard",
    description: "章节卡、动态箭头标注与清晰讲解节拍，适配课程与技术演示。",
    descriptionEn: "Chapter cards, animated callout arrows and structured pacing.",
    spec: "16:9 · 30fps",
    poster: "whiteboard-course",
    defaultMode: "timeline",
  },
];
