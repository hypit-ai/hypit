/**
 * Mock curation for the New Tab.
 *
 * This is a frontend fixture, not a published contract. It exists so the Surface can be
 * designed and reviewed before the Distribution Index supplies real entries. Every field
 * here is expected to be replaced by a projected Distribution entry.
 */

export type CurationUnit = "template" | "component" | "media";
export type CurationSource = "official" | "community";
export type CurationArtwork = "template" | "component" | "media";

export type CurationEntry = {
  readonly id: string;
  readonly unit: CurationUnit;
  readonly source: CurationSource;
  readonly title: string;
  readonly description: string;
  readonly artwork: CurationArtwork;
  readonly tone: 0 | 1 | 2;
  readonly action: string;
};

export type CurationSection = {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly entries: readonly CurationEntry[];
};

export const CURATION_UNIT_LABEL: Readonly<Record<CurationUnit, string>> = {
  template: "模板",
  component: "组件",
  media: "媒体",
};

export const CURATION_SOURCE_LABEL: Readonly<Record<CurationSource, string>> = {
  official: "官方策展",
  community: "社区精选",
};

export const MOCK_CURATION: readonly CurationSection[] = [
  {
    id: "brand",
    title: "品牌与营销",
    subtitle: "发布会、产品广告与品牌片",
    entries: [
      {
        id: "launch-opening",
        unit: "template",
        source: "official",
        title: "产品发布会 · 开场",
        description: "3 个时间线、2 个画布，含标题、转场与音效。",
        artwork: "template",
        tone: 0,
        action: "从模板创建",
      },
      {
        id: "ranking",
        unit: "component",
        source: "official",
        title: "动态排行榜",
        description: "数据驱动的榜单与动画，放进时间线即可使用。",
        artwork: "component",
        tone: 0,
        action: "在项目中使用",
      },
      {
        id: "aerial",
        unit: "media",
        source: "community",
        title: "城市航拍 · 4K",
        description: "社区创作者发布的航拍素材，采用后进入项目 Media。",
        artwork: "media",
        tone: 0,
        action: "在项目中使用",
      },
    ],
  },
  {
    id: "social",
    title: "社交短视频",
    subtitle: "口播、切片与竖屏内容",
    entries: [
      {
        id: "talking-head",
        unit: "template",
        source: "official",
        title: "口播切片 · 9:16",
        description: "自动字幕、停顿剪除与竖屏构图。",
        artwork: "template",
        tone: 1,
        action: "从模板创建",
      },
      {
        id: "captions",
        unit: "component",
        source: "official",
        title: "自动字幕",
        description: "按语音转写生成可编辑字幕轨道。",
        artwork: "component",
        tone: 1,
        action: "在项目中使用",
      },
      {
        id: "handwriting",
        unit: "component",
        source: "community",
        title: "手写标题动画",
        description: "社区组件，适合开场与章节标题。",
        artwork: "template",
        tone: 2,
        action: "在项目中使用",
      },
    ],
  },
  {
    id: "learning",
    title: "教育与讲解",
    subtitle: "课程、白板与知识内容",
    entries: [
      {
        id: "whiteboard-course",
        unit: "template",
        source: "official",
        title: "课程讲解 · 白板",
        description: "白板、章节卡与讲解节奏。",
        artwork: "template",
        tone: 2,
        action: "从模板创建",
      },
      {
        id: "chart-motion",
        unit: "component",
        source: "official",
        title: "图表动画",
        description: "数据图表与逐步揭示动画。",
        artwork: "component",
        tone: 2,
        action: "在项目中使用",
      },
      {
        id: "lab-footage",
        unit: "media",
        source: "official",
        title: "实验室素材",
        description: "教学用实验室镜头与示意图。",
        artwork: "media",
        tone: 1,
        action: "在项目中使用",
      },
    ],
  },
];
