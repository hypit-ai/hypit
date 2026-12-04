import type { JsonValue } from "@hypit/execution";
import type { Capability, ModelField } from "@hypit/execution/model";
import { CanvasError, identity, record, text, type CanvasMedia } from "./document.js";

/** Surface media slot — declares order, label, and optional scalar field activations when media is added/dropped. */
export type CanvasSurfaceMediaItem = {
  readonly field: string;
  readonly label?: string;
  readonly activates?: Readonly<Record<string, JsonValue>>;
};

/** Surface content block — single unlabeled prompt or multi named text blocks with optional inline boolean toggle. */
export type CanvasSurfaceContentItem = {
  readonly field: string;
  readonly control: "textarea";
  readonly label?: string;
  readonly placeholder?: string;
  readonly emphasis?: "primary" | "secondary";
  readonly toggle?: {
    readonly field: string;
    readonly label?: string;
  };
};

export type CanvasSurfaceBarControl = "select" | "segmented" | "toggle" | "number";

/** Surface quick-bar item — compact control placed along the Composer footer. */
export type CanvasSurfaceBarItem = {
  readonly field: string;
  readonly control: CanvasSurfaceBarControl;
  readonly label?: string;
};

export type CanvasExtendedControl =
  | "text"
  | "multiline"
  | "number"
  | "slider"
  | "switch"
  | "select"
  | "segmented"
  | "color"
  | "readout";

/** Single form field inside an extended section. */
export type CanvasExtendedFieldItem = {
  readonly field: string;
  readonly control: CanvasExtendedControl;
  readonly label?: string;
  readonly placeholder?: string;
  readonly randomizable?: boolean;
};

/** Multi-column horizontal row inside an extended section. */
export type CanvasExtendedRowItem = {
  readonly row: readonly CanvasExtendedFieldItem[];
};

export type CanvasExtendedItem = CanvasExtendedFieldItem | CanvasExtendedRowItem;

/** Named collapsible group inside the extended ("More settings") tree. */
export type CanvasExtendedSection = {
  readonly id: string;
  readonly label?: string;
  readonly items: readonly CanvasExtendedItem[];
};

/**
 * Declarative two-tree node UI presentation protocol owned by `@hypit/canvas`:
 * - `surface`: immediately visible authoring tree (`media` slots, `content` blocks, `bar` compact controls)
 * - `extended`: grouped form tree inside the expandable "More settings" drawer
 */
export type ModelPresentation = {
  readonly surface: {
    readonly media: readonly CanvasSurfaceMediaItem[];
    readonly content: readonly CanvasSurfaceContentItem[];
    readonly bar: readonly CanvasSurfaceBarItem[];
  };
  readonly extended: readonly CanvasExtendedSection[];
  readonly labels?: Readonly<Record<string, string>>;
};

export type CanvasField = ModelField & { readonly label?: string };

const barControls = new Set<CanvasSurfaceBarControl>(["select", "segmented", "toggle", "number"]);
const extendedControls = new Set<CanvasExtendedControl>(["text", "multiline", "number", "slider", "switch", "select", "segmented", "color", "readout"]);

function controlAcceptsKind(control: CanvasSurfaceBarControl | CanvasExtendedControl, kind: ModelField["kind"]): boolean {
  switch (control) {
    case "text":
    case "multiline":
      return kind === "text";
    case "number":
    case "slider":
      return kind === "number";
    case "toggle":
    case "switch":
      return kind === "boolean";
    case "select":
    case "segmented":
      return kind === "choice" || kind === "number" || kind === "boolean";
    case "color":
      return kind === "color" || kind === "choice" || kind === "text";
    case "readout":
      return kind !== "resource" && kind !== "resources";
  }
}

function readActivates(value: unknown, subject: string, fields: ReadonlyMap<string, ModelField>): Readonly<Record<string, JsonValue>> {
  const map = record(value, subject);
  const entries = Object.entries(map);
  if (entries.length === 0) throw new CanvasError("invalid-model", `${subject} must specify at least one field activation.`);
  const out: Record<string, JsonValue> = {};
  for (const [name, target] of entries) {
    const field = fields.get(name);
    if (!field || field.kind === "resource" || field.kind === "resources") {
      throw new CanvasError("invalid-model", `${subject} targets invalid scalar field ${name}.`);
    }
    if (typeof target !== "string" && typeof target !== "number" && typeof target !== "boolean") {
      throw new CanvasError("invalid-model", `${subject} activation for ${name} must be a scalar value.`);
    }
    out[name] = target;
  }
  return out;
}

export function readModelPresentation(value: unknown, model: Capability): ModelPresentation {
  const label = `Canvas presentation for ${model.id}`;
  const input = record(value, label, ["surface", "extended", "labels"]);
  const fields = new Map(model.authoring?.map(field => [field.name, field]));
  const used = new Set<string>();

  const claimField = (raw: unknown, accepts: (kind: ModelField["kind"]) => boolean, context: string): string => {
    const name = identity(raw, context);
    const field = fields.get(name);
    if (field === undefined || !accepts(field.kind) || used.has(name)) {
      throw new CanvasError("invalid-model", `${label} has an invalid or repeated field ${name} in ${context}.`);
    }
    used.add(name);
    return name;
  };

  const surfaceRaw = record(input.surface, `${label} surface`, ["media", "content", "bar"]);
  if (!Array.isArray(surfaceRaw.media) || !Array.isArray(surfaceRaw.content) || !Array.isArray(surfaceRaw.bar)) {
    throw new CanvasError("invalid-model", `${label} surface requires media, content and bar arrays.`);
  }

  const media: CanvasSurfaceMediaItem[] = surfaceRaw.media.map(entry => {
    const item = record(entry, `${label} surface media`, ["field", "label", "activates"]);
    const field = claimField(item.field, kind => kind === "resource" || kind === "resources", `${label} surface.media`);
    return {
      field,
      ...(item.label === undefined ? {} : { label: text(item.label, `${label} surface.media label`) }),
      ...(item.activates === undefined ? {} : { activates: readActivates(item.activates, `${label} surface.media activates`, fields) }),
    };
  });

  const content: CanvasSurfaceContentItem[] = surfaceRaw.content.map(entry => {
    const item = record(entry, `${label} surface content`, ["field", "control", "label", "placeholder", "emphasis", "toggle"]);
    if (item.control !== "textarea") {
      throw new CanvasError("invalid-model", `${label} surface.content control must be textarea.`);
    }
    const field = claimField(item.field, kind => kind === "text", `${label} surface.content`);
    const emphasis = item.emphasis === undefined ? undefined
      : item.emphasis === "primary" || item.emphasis === "secondary" ? item.emphasis
      : (() => { throw new CanvasError("invalid-model", `${label} surface.content ${field} has invalid emphasis.`); })();
    let toggle: CanvasSurfaceContentItem["toggle"];
    if (item.toggle !== undefined) {
      const raw = record(item.toggle, `${label} surface content toggle`, ["field", "label"]);
      const toggleField = claimField(raw.field, kind => kind === "boolean", `${label} surface.content toggle`);
      toggle = {
        field: toggleField,
        ...(raw.label === undefined ? {} : { label: text(raw.label, `${label} surface.content toggle label`) }),
      };
    }
    return {
      field,
      control: "textarea",
      ...(item.label === undefined ? {} : { label: text(item.label, `${label} surface.content label`) }),
      ...(item.placeholder === undefined ? {} : { placeholder: text(item.placeholder, `${label} surface.content placeholder`) }),
      ...(emphasis === undefined ? {} : { emphasis }),
      ...(toggle === undefined ? {} : { toggle }),
    };
  });

  const bar: CanvasSurfaceBarItem[] = surfaceRaw.bar.map(entry => {
    const item = record(entry, `${label} surface bar`, ["field", "control", "label"]);
    if (typeof item.control !== "string" || !barControls.has(item.control as CanvasSurfaceBarControl)) {
      throw new CanvasError("invalid-model", `${label} surface.bar has unsupported control ${String(item.control)}.`);
    }
    const control = item.control as CanvasSurfaceBarControl;
    const field = claimField(item.field, kind => controlAcceptsKind(control, kind), `${label} surface.bar`);
    return {
      field,
      control,
      ...(item.label === undefined ? {} : { label: text(item.label, `${label} surface.bar label`) }),
    };
  });

  if (!Array.isArray(input.extended)) {
    throw new CanvasError("invalid-model", `${label} requires an extended sections array.`);
  }

  const readExtendedField = (entry: unknown, context: string): CanvasExtendedFieldItem => {
    const item = record(entry, context, ["field", "control", "label", "placeholder", "randomizable"]);
    if (typeof item.control !== "string" || !extendedControls.has(item.control as CanvasExtendedControl)) {
      throw new CanvasError("invalid-model", `${label} ${context} has unsupported control ${String(item.control)}.`);
    }
    const control = item.control as CanvasExtendedControl;
    const field = claimField(item.field, kind => controlAcceptsKind(control, kind), context);
    if (item.randomizable !== undefined && (typeof item.randomizable !== "boolean" || control !== "number")) {
      throw new CanvasError("invalid-model", `${label} ${context} randomizable requires a boolean on a number control.`);
    }
    return {
      field,
      control,
      ...(item.label === undefined ? {} : { label: text(item.label, `${context} label`) }),
      ...(item.placeholder === undefined ? {} : { placeholder: text(item.placeholder, `${context} placeholder`) }),
      ...(item.randomizable === undefined ? {} : { randomizable: item.randomizable }),
    };
  };

  const sectionIds = new Set<string>();
  const extended: CanvasExtendedSection[] = input.extended.map(entry => {
    const section = record(entry, `${label} extended section`, ["id", "label", "items"]);
    const id = identity(section.id, `${label} extended section ID`);
    if (sectionIds.has(id) || !Array.isArray(section.items) || section.items.length === 0) {
      throw new CanvasError("invalid-model", `${label} has an invalid or repeated extended section ${id}.`);
    }
    sectionIds.add(id);
    const items: CanvasExtendedItem[] = section.items.map(raw => {
      if (raw !== null && typeof raw === "object" && Object.hasOwn(raw, "row")) {
        const container = record(raw, `${label} extended row`, ["row"]);
        if (!Array.isArray(container.row) || container.row.length === 0) {
          throw new CanvasError("invalid-model", `${label} extended section ${id} row must be a non-empty array.`);
        }
        return { row: container.row.map(child => readExtendedField(child, `${label} extended.${id}.row`)) };
      }
      return readExtendedField(raw, `${label} extended.${id}`);
    });
    return {
      id,
      ...(section.label === undefined ? {} : { label: text(section.label, `${label} extended section label`) }),
      items,
    };
  });

  const labels = input.labels === undefined ? undefined : Object.fromEntries(
    Object.entries(record(input.labels, `${label} labels`)).map(([name, fallback]) => {
      if (!fields.has(name)) throw new CanvasError("invalid-model", `${label} labels references unknown field ${name}.`);
      return [name, text(fallback, `${label} field label`)];
    }),
  );

  return {
    surface: { media, content, bar },
    extended,
    ...(labels === undefined ? {} : { labels }),
  };
}

// ============================================================================
// Shared Terminology & Localization (eliminates hardcoded browser dictionaries)
// ============================================================================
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
};

const sharedPlaceholders = (field: string, media: CanvasMedia, zh: boolean): string | undefined => {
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
};

function humanize(name: string): string {
  return name.replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/[-_]/gu, " ").replace(/^\w/u, c => c.toUpperCase());
}

function get<T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
}

export function localizePresentationModel(
  authoring: readonly ModelField[],
  presentation: ModelPresentation,
  media: CanvasMedia,
  message: (key: string, fallback?: string) => string,
  locale?: string,
): { readonly authoring: readonly CanvasField[]; readonly presentation: ModelPresentation } {
  const zh = !locale || locale.toLowerCase().startsWith("zh");
  const term = (name: string, explicit?: string) => {
    const shared = get(sharedTerms, name);
    const fallback = explicit ?? (shared ? (zh ? shared[0] : shared[1]) : humanize(name));
    return message(`field.${name}`, fallback);
  };
  const optionTerm = (fieldName: string, value: string, explicit?: string) => {
    const shared = get(sharedOptions, explicit ?? value);
    const fallback = explicit !== undefined && !get(sharedOptions, explicit) ? explicit : (shared ? (zh ? shared[0] : shared[1]) : undefined);
    return message(`field.${fieldName}.option.${value}`, fallback ?? "");
  };

  const localizedAuthoring: CanvasField[] = authoring.map(field => {
    const label = term(field.name, get(presentation.labels, field.name));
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
      ...(Object.keys(choiceLabels).length > 0 ? { choiceLabels } : {}),
    };
  });

  const fieldLabelMap = new Map(localizedAuthoring.map(f => [f.name, f.label!]));

  const localizeExtendedField = (item: CanvasExtendedFieldItem): CanvasExtendedFieldItem => {
    const label = item.label ? message(`field.${item.field}`, item.label) : fieldLabelMap.get(item.field);
    const placeholder = message(`field.${item.field}.placeholder`, item.placeholder ?? sharedPlaceholders(item.field, media, zh) ?? "");
    return {
      ...item,
      ...(label ? { label } : {}),
      ...(placeholder ? { placeholder } : {}),
    };
  };

  const localizedPresentation: ModelPresentation = {
    surface: {
      media: presentation.surface.media.map(item => {
        const label = item.label ? message(`field.${item.field}`, item.label) : fieldLabelMap.get(item.field);
        return { ...item, ...(label ? { label } : {}) };
      }),
      content: presentation.surface.content.map(item => {
        const label = item.label ? message(`field.${item.field}`, item.label) : fieldLabelMap.get(item.field);
        const placeholder = message(`field.${item.field}.placeholder`, item.placeholder ?? sharedPlaceholders(item.field, media, zh) ?? "");
        const toggle = item.toggle === undefined ? undefined : {
          ...item.toggle,
          label: item.toggle.label ? message(`field.${item.toggle.field}`, item.toggle.label) : (fieldLabelMap.get(item.toggle.field) ?? item.toggle.field),
        };
        return {
          ...item,
          ...(label ? { label } : {}),
          ...(placeholder ? { placeholder } : {}),
          ...(toggle ? { toggle } : {}),
        };
      }),
      bar: presentation.surface.bar.map(item => {
        const label = item.label ? message(`field.${item.field}`, item.label) : fieldLabelMap.get(item.field);
        return { ...item, ...(label ? { label } : {}) };
      }),
    },
    extended: presentation.extended.map(section => {
      const label = section.label ? message(`section.${section.id}`, section.label) : undefined;
      return {
        ...section,
        ...(label ? { label } : {}),
        items: section.items.map(item => "row" in item ? { row: item.row.map(localizeExtendedField) } : localizeExtendedField(item)),
      };
    }),
    ...(presentation.labels === undefined ? {} : { labels: presentation.labels }),
  };

  return { authoring: localizedAuthoring, presentation: localizedPresentation };
}

/** Presentation for a Catalog model whose descriptor states none: media slots, text blocks and a control bar by field kind. */
export function defaultModelPresentation(authoring: readonly ModelField[]): JsonValue {
  const texts = authoring.filter(field => field.kind === "text");
  const colors = authoring.filter(field => field.kind === "color");
  return {
    surface: {
      media: authoring.filter(field => field.kind === "resource" || field.kind === "resources").map(field => ({ field: field.name })),
      content: texts.map((field, index) => ({ field: field.name, control: "textarea", ...(index === 0 ? { emphasis: "primary" } : {}) })),
      bar: authoring.flatMap(field => field.kind === "boolean" ? [{ field: field.name, control: "toggle" }]
        : field.kind === "choice" || field.kind === "number" && field.numberChoices !== undefined ? [{ field: field.name, control: "select" }]
        : field.kind === "number" ? [{ field: field.name, control: "number" }] : []),
    },
    extended: colors.length === 0 ? [] : [{ id: "advanced", items: colors.map(field => ({ field: field.name, control: "color" })) }],
  };
}
