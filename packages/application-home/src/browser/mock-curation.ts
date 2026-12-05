/**
 * Curated Discovery fixture for New Tab.
 *
 * Mirrors the Distribution Index presentation model (sections, units, official/community provenance,
 * and poster metadata) until ApplicationHost serves a live Distribution Index Observation.
 */

export type CurationUnit = "template" | "component" | "media";
export type CurationSource = "official" | "community";
export type CurationPosterId =
  | "keynote-open"
  | "ranking-bars"
  | "city-aerial"
  | "vertical-cut"
  | "auto-captions"
  | "brush-title"
  | "whiteboard-course"
  | "chart-motion"
  | "lab-macro";

export type CurationEntry = {
  readonly id: string;
  readonly unit: CurationUnit;
  readonly source: CurationSource;
  readonly title: string;
  readonly titleEn: string;
  readonly description: string;
  readonly descriptionEn: string;
  readonly poster: CurationPosterId;
  readonly spec: string;
  readonly action: string;
  readonly actionEn: string;
};

export type CurationSection = {
  readonly id: string;
  readonly title: string;
  readonly titleEn: string;
  readonly subtitle: string;
  readonly subtitleEn: string;
  readonly entries: readonly CurationEntry[];
};

export const MOCK_CURATION: readonly CurationSection[] = [
  {
    id: "brand",
    title: "品牌与发布",
    titleEn: "Brand & Launch",
    subtitle: "发布会开场、产品广告与数据叙事",
    subtitleEn: "Keynote openers, product films and motion data",
    entries: [
      {
        id: "launch-opening",
        unit: "template",
        source: "official",
        title: "产品发布会 · 开场",
        titleEn: "Product Keynote · Opener",
        description: "3 条时间线、2 张画布，含标题与转场节奏",
        descriptionEn: "3 timelines, 2 canvases with titles & transitions",
        poster: "keynote-open",
        spec: "16:9 · 00:15",
        action: "从模板创建",
        actionEn: "Create from template",
      },
      {
        id: "ranking",
        unit: "component",
        source: "official",
        title: "动态排行榜",
        titleEn: "Kinetic Leaderboard",
        description: "数据驱动榜单动画，拖入时间线即可编辑",
        descriptionEn: "Data-driven bar ranking for NLE timelines",
        poster: "ranking-bars",
        spec: "TSX · 60fps",
        action: "在项目中使用",
        actionEn: "Use in project",
      },
      {
        id: "aerial",
        unit: "media",
        source: "community",
        title: "黄昏城市航拍 · 4K",
        titleEn: "Dusk Skyline Aerial · 4K",
        description: "创作者发布航拍素材，采用后进入项目素材库",
        descriptionEn: "Community footage adopted into Project Media",
        poster: "city-aerial",
        spec: "4K · 24fps",
        action: "在项目中使用",
        actionEn: "Use in project",
      },
    ],
  },
  {
    id: "social",
    title: "社交与口播",
    titleEn: "Social & Talking Head",
    subtitle: "竖屏切片、自动字幕与标题动效",
    subtitleEn: "Vertical cuts, timed captions and title motion",
    entries: [
      {
        id: "talking-head",
        unit: "template",
        source: "official",
        title: "口播精剪 · 9:16",
        titleEn: "Talking-Head Cut · 9:16",
        description: "自动字幕、气口裁剪与竖屏安全区构图",
        descriptionEn: "Timed captions, pause trim and vertical framing",
        poster: "vertical-cut",
        spec: "9:16 · 00:45",
        action: "从模板创建",
        actionEn: "Create from template",
      },
      {
        id: "captions",
        unit: "component",
        source: "official",
        title: "逐词高亮字幕",
        titleEn: "Word-Highlight Captions",
        description: "按语音转写时间轴自动高亮当前朗读词",
        descriptionEn: "Speech-aligned active word highlight captions",
        poster: "auto-captions",
        spec: "Caption · Auto",
        action: "在项目中使用",
        actionEn: "Use in project",
      },
      {
        id: "handwriting",
        unit: "component",
        source: "community",
        title: "手写章节标题",
        titleEn: "Editorial Brush Title",
        description: "社区动效组件，适合开场与章节过场",
        descriptionEn: "Expressive editorial chapter title component",
        poster: "brush-title",
        spec: "Title · SVG",
        action: "在项目中使用",
        actionEn: "Use in project",
      },
    ],
  },
  {
    id: "learning",
    title: "讲解与课程",
    titleEn: "Explainers & Courses",
    subtitle: "白板推演、图表揭示与演示素材",
    subtitleEn: "Whiteboard explainers, animated charts and B-roll",
    entries: [
      {
        id: "whiteboard-course",
        unit: "template",
        source: "official",
        title: "知识讲解 · 白板",
        titleEn: "Whiteboard Explainer",
        description: "章节卡、批注箭头与清晰讲解节奏",
        descriptionEn: "Chapter cards, callout arrows and pacing",
        poster: "whiteboard-course",
        spec: "16:9 · 02:30",
        action: "从模板创建",
        actionEn: "Create from template",
      },
      {
        id: "chart-motion",
        unit: "component",
        source: "official",
        title: "曲线图表揭示",
        titleEn: "Spline Chart Reveal",
        description: "可调关键帧的数据曲线与指标浮标",
        descriptionEn: "Keyframeable spline curves with live callouts",
        poster: "chart-motion",
        spec: "Data · Vector",
        action: "在项目中使用",
        actionEn: "Use in project",
      },
      {
        id: "lab-footage",
        unit: "media",
        source: "official",
        title: "光学实验微距素材",
        titleEn: "Optical Lab Macro",
        description: "官方拍摄的实验微距空镜与科技背景",
        descriptionEn: "Official studio macro B-roll for explainers",
        poster: "lab-macro",
        spec: "4K · 60fps",
        action: "在项目中使用",
        actionEn: "Use in project",
      },
    ],
  },
];
