import type { ModelField } from "@hypit/execution/model";
import type { CanvasMedia } from "./document.js";

/** One model input field projected with localized display labels and optional input placeholder. */
export type CanvasField = ModelField & {
  readonly label?: string;
  readonly placeholder?: string;
};

const sharedTerms: Readonly<Record<string, readonly [zh: string, en: string]>> = {
  prompt: ["提示词", "Prompt"],
  negativePrompt: ["负面提示词", "Negative prompt"],
  text: ["试读台词", "Speech text"],
  description: ["音色描述", "Voice description"],
  autoGenerateText: ["自动生成台词", "Auto-generate text"],
  mode: ["模式", "Mode"],
  aspectRatio: ["画面比例", "Aspect ratio"],
  duration: ["时长", "Duration"],
  resolution: ["分辨率", "Resolution"],
  quality: ["画质", "Quality"],
  size: ["尺寸", "Size"],
  background: ["背景", "Background"],
  outputFormat: ["输出格式", "Output format"],
  format: ["输出格式", "Format"],
  n: ["组图张数", "Group images"],
  seed: ["随机种子", "Seed"],
  webSearch: ["联网搜索", "Web search"],
  generateAudio: ["生成音频", "Generate audio"],
  watermark: ["水印", "Watermark"],
  nsfwCheck: ["内容审核", "Safety check"],
  firstFrame: ["首帧", "First frame"],
  lastFrame: ["尾帧", "Last frame"],
  images: ["参考图", "Reference images"],
  mask: ["蒙版", "Mask"],
  source: ["源视频", "Source video"],
  reference: ["参考音频", "Reference audio"],
  references: ["参考素材", "References"],
  referenceImages: ["参考图", "Reference images"],
  referenceVideos: ["参考视频", "Reference videos"],
  referenceAudios: ["参考音频", "Reference audios"],
  language: ["语言", "Language"],
  title: ["音色名称", "Voice title"],
  voice: ["音色 ID", "Voice ID"],
  backgroundColor: ["背景色", "Background color"],
};

const sharedOptions: Readonly<Record<string, readonly [zh: string, en: string]>> = {
  text: ["文本生成", "Text"],
  edit: ["参考图编辑", "Edit"],
  frames: ["首尾帧", "Frames"],
  references: ["参考素材", "References"],
  auto: ["自动", "Auto"],
  adaptive: ["自适应", "Adaptive"],
  transparent: ["透明", "Transparent"],
  opaque: ["不透明", "Opaque"],
  black: ["黑色", "Black"],
  white: ["白色", "White"],
  green: ["绿幕", "Green"],
  low: ["低", "Low"],
  medium: ["中", "Medium"],
  high: ["高", "High"],
};

function sharedPlaceholder(field: string, media: CanvasMedia, zh: boolean): string | undefined {
  if (field === "description") return zh ? "描述想要的音色特征、年龄、语气或情绪风格" : "Describe voice timbre, age, emotion, or speaking style";
  if (field === "text") return zh ? "输入要合成或试读的台词内容" : "Enter the speech script to synthesize";
  if (field === "prompt") {
    if (media === "image") return zh ? "描述你想生成的图片画面、风格与构图" : "Describe the image you want to create";
    if (media === "video") return zh ? "描述镜头运动、场景变化与画面氛围" : "Describe the video motion and scene";
    return zh ? "描述你想生成的内容" : "Describe what you want to create";
  }
  if (field === "seed") return zh ? "留空则随机" : "Random if empty";
  if (field === "language") return zh ? "如 zh / en（可选）" : "e.g. en / zh (optional)";
  if (field === "voice") return zh ? "填写已保存的音色 ID" : "Enter a stored voice ID";
  if (field === "title") return zh ? "给克隆音色命名" : "Name this cloned voice";
  return undefined;
}

function humanize(name: string): string {
  return name.replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/[-_]/gu, " ").replace(/^\w/u, c => c.toUpperCase());
}

function get<T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
}

/** Localizes a model's request fields with display labels, option labels, and placeholders for the active locale. */
export function localizeModelFields(
  authoring: readonly ModelField[],
  media: CanvasMedia,
  message: (key: string, fallback?: string) => string,
  locale?: string,
): readonly CanvasField[] {
  const zh = !locale || locale.toLowerCase().startsWith("zh");
  const term = (name: string) => {
    const shared = get(sharedTerms, name);
    return message(`field.${name}`, shared ? (zh ? shared[0] : shared[1]) : humanize(name));
  };
  const optionTerm = (fieldName: string, value: string, explicit?: string) => {
    const shared = get(sharedOptions, explicit ?? value);
    const fallback = explicit !== undefined && !get(sharedOptions, explicit)
      ? explicit
      : (shared ? (zh ? shared[0] : shared[1]) : undefined);
    return message(`field.${fieldName}.option.${value}`, fallback ?? "");
  };

  return authoring.map(field => {
    const label = term(field.name);
    const placeholder = message(`field.${field.name}.placeholder`, sharedPlaceholder(field.name, media, zh) ?? "");
    const choiceSet = new Set<string>([
      ...(field.choices ?? []),
      ...(field.numberChoices ?? []).map(String),
      ...(field.overrides ?? []).flatMap(item => [...(item.choices ?? []), ...(item.numberChoices ?? []).map(String)]),
    ]);
    const choiceLabels = Object.fromEntries([...choiceSet].flatMap(value => {
      const translated = optionTerm(field.name, value, get(field.choiceLabels, value));
      return translated === "" ? [] : [[value, translated]];
    }));
    return {
      ...field,
      label,
      ...(placeholder ? { placeholder } : {}),
      ...(Object.keys(choiceLabels).length > 0 ? { choiceLabels } : {}),
    };
  });
}
