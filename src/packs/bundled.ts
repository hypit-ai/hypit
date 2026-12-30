import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { BundledPackSpec } from "@hypit/application/node";
import { packComponentPackageName } from "@hypit/project";

/** The Packs that come with Hypit. A Pack from the community may use their components without containing them. */
export function bundledHypitPacks(): readonly BundledPackSpec[] {
  const resolveDir = (specifier: string) => dirname(dirname(fileURLToPath(import.meta.resolve(specifier))));
  return [
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.text",
        title: { en: "Hypit Text", "zh-CN": "Hypit 文本", "zh-TW": "Hypit 文字", ja: "Hypit テキスト", ko: "Hypit 텍스트" },
        description: { en: "Built-in typography and caption components." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "text-fine", directory: resolveDir("@hypit/text-fine/hypit") }],
    },
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.elements",
        title: { en: "Hypit Elements", "zh-CN": "Hypit 图形元素", "zh-TW": "Hypit 圖形元素", ja: "Hypit エレメント", ko: "Hypit 요소" },
        description: { en: "Built-in vector shapes and brand elements." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "picture-elements", directory: resolveDir("@hypit/picture-elements/hypit") }],
    },
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.color",
        title: { en: "Hypit Color", "zh-CN": "Hypit 调色", "zh-TW": "Hypit 調色", ja: "Hypit カラー", ko: "Hypit 컬러" },
        description: { en: "Built-in color grading, optical bloom, and film halation." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "color-fine", directory: resolveDir("@hypit/color-fine/hypit") }],
    },
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.motion",
        title: { en: "Hypit Motion", "zh-CN": "Hypit 动效与转场", "zh-TW": "Hypit 動效與轉場", ja: "Hypit モーション", ko: "Hypit 모션" },
        description: { en: "Built-in animations, visual effects, masks, and transitions." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "motion-fine", directory: resolveDir("@hypit/motion-fine/hypit") }],
    },
    {
      manifest: {
        format: "hypit.pack.v1",
        id: "hypit.audio",
        title: { en: "Hypit Audio", "zh-CN": "Hypit 音频处理", "zh-TW": "Hypit 音訊處理", ja: "Hypit オーディオ", ko: "Hypit 오디오" },
        description: { en: "Built-in audio mixing and signal processing operators." },
        minEngineVersion: "0.1.0",
      },
      packages: [{ slug: "audio-fine", directory: resolveDir("@hypit/audio-fine/hypit") }],
    },
  ];
}

export function bundledPackageNames(packs: readonly BundledPackSpec[]): ReadonlySet<string> {
  return new Set(packs.flatMap(pack => pack.packages.map(({ slug }) => packComponentPackageName(pack.manifest.id, slug))));
}
