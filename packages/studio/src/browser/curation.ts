import type { WorkspaceMode } from "./api.js";

export type CurationItem = {
  readonly id: string;
  readonly source: "official" | "community";
  readonly title: string;
  readonly titleEn: string;
  readonly description: string;
  readonly descriptionEn: string;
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
    title: "产品发布会开场短片",
    titleEn: "Product Keynote / Opener",
    description: "多时间线节奏、标题动效与转场基线，一键新建直接进入时间线开剪。",
    descriptionEn: "Multi-composition pacing, kinetic titles and transitions ready to edit.",
    spec: "16:9 / 60fps",
    aspectRatio: "16 / 9",
    imageUrl: new URL("./assets/curation/01-keynote-opener.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "kinetic-ranking",
    source: "official",
    title: "动态梯度排行榜组件",
    titleEn: "Kinetic Tier Leaderboard",
    description: "数据驱动的 S/A/B/C 榜单动画，直接拖入时间线编辑条目与节奏。",
    descriptionEn: "Data-driven tier ranking motion component for NLE timelines.",
    spec: "4:3 / 60fps",
    aspectRatio: "4 / 3",
    imageUrl: new URL("./assets/curation/03-kinetic-ranking.webp", import.meta.url).href,
    defaultMode: "timeline",
  },

  // Column 2 (3:4 -> 16:9 -> 1:1)
  {
    id: "fashion-lookbook",
    source: "community",
    title: "胶片质感先锋画册",
    titleEn: "Film Lookbook Edit",
    description: "杂志排版字卡、定格闪切与高反差胶片颗粒节奏，适配时尚与视觉短片。",
    descriptionEn: "Editorial typography cards, freeze-frame cuts and tactile film grain.",
    spec: "3:4 / 24fps",
    aspectRatio: "3 / 4",
    imageUrl: new URL("./assets/curation/06-fashion-lookbook.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "aigc-shot-board",
    source: "official",
    title: "概念图到视频画布配方",
    titleEn: "Concept-to-Video / Canvas Recipe",
    description: "文生图、图生视频与音色设计串联的 AIGC 探索画布，适合快速试镜。",
    descriptionEn: "Chained image generation, video motion and voice design board.",
    spec: "Canvas / 4 Nodes",
    aspectRatio: "16 / 9",
    imageUrl: new URL("./assets/curation/07-aigc-shot-board.webp", import.meta.url).href,
    defaultMode: "canvas",
  },
  {
    id: "product-macro-film",
    source: "official",
    title: "工业设计微距宣传片",
    titleEn: "Industrial Macro Film",
    description: "低照度质感打光与精密镜头推拉节奏，适合硬件产品与光学器材短片。",
    descriptionEn: "Low-key macro product cinematography and crisp camera push timing.",
    spec: "1:1 / 60fps",
    aspectRatio: "1 / 1",
    imageUrl: new URL("./assets/curation/04-product-macro-film.webp", import.meta.url).href,
    defaultMode: "timeline",
  },

  // Column 3 (1:1 -> 21:9 -> 4:5)
  {
    id: "brand-motion-system",
    source: "official",
    title: "品牌视觉动效规范包",
    titleEn: "Brand Motion System",
    description: "方形社媒海报、品牌图形演绎与统一缓动曲线模板。",
    descriptionEn: "Square identity motion kit with unified easing and graphic motifs.",
    spec: "1:1 / Pack",
    aspectRatio: "1 / 1",
    imageUrl: new URL("./assets/curation/08-brand-motion-system.webp", import.meta.url).href,
    defaultMode: "canvas",
  },
  {
    id: "anamorphic-reel",
    source: "community",
    title: "变形宽银幕剪辑样片",
    titleEn: "Anamorphic Showreel",
    description: "2.39:1 宽画幅电影比例、胶片暗部层次与长镜头呼吸感转场。",
    descriptionEn: "2.39:1 widescreen cinema framing with filmic tonal pacing.",
    spec: "2.39:1 / 24fps",
    aspectRatio: "21 / 9",
    imageUrl: new URL("./assets/curation/05-anamorphic-reel.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "neon-street-grade",
    source: "community",
    title: "城市夜景调色样片",
    titleEn: "Urban Night Color Grade",
    description: "冷暖霓虹对比与夜景高光滚落，适合旅拍、街头纪录与情绪短片。",
    descriptionEn: "High-contrast night grade and highlight rolloff for street films.",
    spec: "4:5 / 24fps",
    aspectRatio: "4 / 5",
    imageUrl: new URL("./assets/curation/10-neon-street-grade.webp", import.meta.url).href,
    defaultMode: "timeline",
  },

  // Column 4 (4:5 -> 16:10 -> 4:3)
  {
    id: "sound-reactive-cut",
    source: "community",
    title: "鼓点卡点视觉混剪",
    titleEn: "Beat-Synced Montage",
    description: "基于音频节拍标记的快速剪辑序列，配合灯光频闪与速度曲线。",
    descriptionEn: "Marker-driven rhythmic montage synced to percussion and light bursts.",
    spec: "4:5 / 60fps",
    aspectRatio: "4 / 5",
    imageUrl: new URL("./assets/curation/12-sound-reactive-cut.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "spline-chart-reveal",
    source: "community",
    title: "曲线数据揭示动效",
    titleEn: "Spline Chart Reveal",
    description: "可调关键帧的增长曲线与实时浮标，适合科技解读与数据叙事。",
    descriptionEn: "Keyframeable spline chart and floating metric callout component.",
    spec: "16:10 / GPU",
    aspectRatio: "16 / 10",
    imageUrl: new URL("./assets/curation/09-spline-chart-reveal.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "architectural-timelapse",
    source: "official",
    title: "建筑光影延时短片",
    titleEn: "Architectural Timelapse",
    description: "4:3 经典画幅、空间几何构图与平滑延时调速曲线。",
    descriptionEn: "Classic 4:3 spatial geometry framing with smooth timelapse ramps.",
    spec: "4:3 / 60fps",
    aspectRatio: "4 / 3",
    imageUrl: new URL("./assets/curation/15-architectural-timelapse.webp", import.meta.url).href,
    defaultMode: "timeline",
  },

  // Column 5 (21:9 -> 3:4 -> 16:9)
  {
    id: "editorial-title-pack",
    source: "official",
    title: "纪录片极简片头字卡",
    titleEn: "Documentary Title Pack",
    description: "克制留白的宽画幅章节字卡与缓慢渐显节奏，适合纪实影像。",
    descriptionEn: "Restrained widescreen chapter titles crafted for documentary storytelling.",
    spec: "2.39:1 / 24fps",
    aspectRatio: "21 / 9",
    imageUrl: new URL("./assets/curation/11-editorial-title-pack.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "portrait-cinema-lut",
    source: "community",
    title: "人物访谈光影构图",
    titleEn: "Interview Lighting Study",
    description: "竖幅人物专访剪辑框架、双机位切换与柔和肤色还原。",
    descriptionEn: "Vertical interview cut template with natural skin tones and A/B angles.",
    spec: "3:4 / 24fps",
    aspectRatio: "3 / 4",
    imageUrl: new URL("./assets/curation/14-portrait-cinema-lut.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
  {
    id: "whiteboard-explainer",
    source: "official",
    title: "知识讲解章节白板",
    titleEn: "Explainer / Chapter Whiteboard",
    description: "章节卡、动态箭头标注与清晰讲解节拍，适配课程与技术演示。",
    descriptionEn: "Chapter cards, animated callout arrows and structured pacing.",
    spec: "16:9 / 30fps",
    aspectRatio: "16 / 9",
    imageUrl: new URL("./assets/curation/13-whiteboard-explainer.webp", import.meta.url).href,
    defaultMode: "timeline",
  },
];
