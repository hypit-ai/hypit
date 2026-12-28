import type { CanvasNode } from "@hypit/canvas";
import { activeFields, type CanvasBoardCatalog, type CanvasModelField as Field } from "@hypit/canvas/board";
import type { CanvasModel } from "@hypit/canvas/session/protocol";
import { conditionFields } from "@hypit/execution/model";
import { canvasT } from "./i18n.js";

export type SettingControlKind = "select" | "number" | "text" | "color";

export type ResolvedContentBlock = {
  readonly field: Field;
  readonly emphasis: "primary" | "secondary";
  readonly toggleField?: Field;
};

export type ResolvedSettingField = {
  readonly field: Field;
  readonly control: SettingControlKind;
  readonly randomizable?: boolean;
  readonly locked?: boolean;
};

export type ResolvedModelLayout = {
  readonly media: readonly Field[];
  readonly content: readonly ResolvedContentBlock[];
  readonly bar: readonly ResolvedSettingField[];
  readonly extra: readonly ResolvedSettingField[];
};

const contentTextNames = new Set(["prompt", "negativePrompt", "description", "text", "lyrics", "lyricsPrompt"]);

function isDegenerate(field: Field): boolean {
  if (field.kind === "choice") return (field.choices?.length ?? 0) <= 1;
  if (field.kind === "number") {
    if (field.numberChoices !== undefined) return field.numberChoices.length <= 1;
    if (field.range !== undefined && field.range[0] === field.range[1]) return true;
  }
  return false;
}

function controlForField(field: Field): { readonly control: SettingControlKind; readonly randomizable?: boolean } {
  if (field.kind === "choice" || field.kind === "boolean") return { control: "select" };
  if (field.kind === "color") return { control: "color" };
  if (field.kind === "text") return { control: "text" };
  if (field.kind === "number") {
    if (field.numberChoices !== undefined) return { control: "select" };
    if (field.name === "seed") return { control: "number", randomizable: true };
    if (field.range !== undefined
      && (field.step === undefined || Number.isInteger(field.step))
      && field.range[1] - field.range[0] <= 30) {
      return { control: "select" };
    }
    return { control: "number" };
  }
  return { control: "text" };
}

/**
 * Pure frontend field-to-UI resolver.
 * Keeps primary creative parameters as quiet dropdowns on the main footer row and places
 * low-frequency parameters (with curated defaults) into a collapsible second row of identical controls.
 */
export function resolveModelLayout(model: CanvasModel | undefined, activeFields: readonly Field[]): ResolvedModelLayout {
  if (!model) return { media: [], content: [], bar: [], extra: [] };

  const activeByName = new Map(activeFields.map(field => [field.name, field]));
  const authoringByName = new Map(model.authoring.map(field => [field.name, field]));
  const claimed = new Set<string>();

  // 1. Media slots in authoring declaration order.
  const media = activeFields.filter(field => field.kind === "resource" || field.kind === "resources");
  for (const field of media) claimed.add(field.name);

  // 2. Content text blocks: primary = first required text, else largest maxLength.
  const textFields = activeFields.filter(field => field.kind === "text");
  let primaryText: Field | undefined = textFields.find(field => field.required);
  if (primaryText === undefined && textFields.length > 0) {
    primaryText = textFields.reduce((best, candidate) =>
      (candidate.maxLength ?? 20_000) > (best.maxLength ?? 20_000) ? candidate : best);
  }

  const contentFields: Field[] = [];
  if (primaryText !== undefined) {
    contentFields.push(primaryText);
    for (const candidate of textFields) {
      if (candidate.name === primaryText.name) continue;
      const raw = authoringByName.get(candidate.name);
      const isLongContent = contentTextNames.has(candidate.name)
        || raw?.disabledWhen !== undefined
        || (candidate.maxLength !== undefined && candidate.maxLength > 500);
      if (isLongContent) contentFields.push(candidate);
    }
  }

  const content: ResolvedContentBlock[] = contentFields.map((field, index) => {
    claimed.add(field.name);
    const raw = authoringByName.get(field.name);
    let toggleField: Field | undefined;
    if (raw?.disabledWhen !== undefined) {
      const target = activeByName.get(raw.disabledWhen.field);
      if (target?.kind === "boolean" && !claimed.has(target.name)) {
        toggleField = target;
        claimed.add(target.name);
      }
    }
    return {
      field,
      emphasis: index === 0 ? "primary" : "secondary",
      ...(toggleField === undefined ? {} : { toggleField }),
    };
  });

  // Primary creative specs shown on the quiet footer bar.
  // Music duration stays in "More" because lyrics and musical structure drive length by default.
  const barSpecKeys = new Set(
    model.protocol === "music-generation.v1"
      ? ["aspectRatio", "resolution", "size"]
      : ["aspectRatio", "duration", "resolution", "size"],
  );

  // 3. Controlling fields that govern primary structure (media slots, content blocks, or bar specs).
  // Fields that only govern secondary parameters inside "More" (e.g. `outputFormat` -> `sampleRate`/`bitrate`)
  // remain in "More" beside their dependents instead of leaking onto the primary bar.
  const barControllingFields = new Set<string>();
  const isPrimarySubject = (field: CanvasModel["authoring"][number]) =>
    field.kind === "resource"
    || field.kind === "resources"
    || field.kind === "text"
    || barSpecKeys.has(field.name);
  for (const field of model.authoring) {
    if (!isPrimarySubject(field)) continue;
    if (field.when !== undefined) for (const name of conditionFields(field.when)) barControllingFields.add(name);
    for (const override of field.overrides ?? []) {
      for (const name of conditionFields(override.when)) barControllingFields.add(name);
    }
  }

  // `quality` acts as the resolution tier when a model has no `resolution` field (e.g. Seedream 5 Lite 2K/3K/4K).
  const hasResolution = activeByName.has("resolution");

  // 4. Split remaining scalar fields into primary bar vs collapsible extra row.
  // Primary creative specs stay visible in a locked/disabled state when narrowed to a single value or
  // withdrawn by a mode gate/override (e.g. frames mode following first frame, or video edit following
  // source video duration), rather than vanishing and making the bar jump.
  const bar: ResolvedSettingField[] = [];
  const extra: ResolvedSettingField[] = [];

  for (const raw of model.authoring) {
    const active = activeByName.get(raw.name);
    if (active === undefined) {
      if (barSpecKeys.has(raw.name)) {
        if (raw.kind === "choice" && raw.overrides?.some(item => item.choices?.length === 0)) {
          const { when: _when, disabledWhen: _disabledWhen, overrides: _overrides, ...base } = raw;
          const lockedField: Field = {
            ...base,
            choices: ["adaptive"],
            default: "adaptive",
            choiceLabels: { ...(base.choiceLabels ?? {}), adaptive: base.choiceLabels?.adaptive ?? canvasT("setting.adaptive") },
          };
          bar.push({ field: lockedField, control: "select", locked: true });
        } else if (raw.name === "duration" && raw.when !== undefined) {
          const { when: _when, disabledWhen: _disabledWhen, overrides: _overrides, ...base } = raw;
          const lockedField: Field = {
            ...base,
            kind: "choice",
            choices: ["follow"],
            default: "follow",
            choiceLabels: { follow: canvasT("composer.followVideo") },
          };
          bar.push({ field: lockedField, control: "select", locked: true });
        }
      }
      continue;
    }
    if (claimed.has(active.name)) continue;
    const degenerate = isDegenerate(active);
    if (degenerate && !barSpecKeys.has(active.name)) continue;
    const resolved: ResolvedSettingField = {
      field: active,
      ...controlForField(active),
      ...(degenerate ? { locked: true } : {}),
    };
    const goesToBar = active.name === "mode"
      || barControllingFields.has(active.name)
      || (active.required === true && (active.kind === "choice" || active.kind === "number"))
      || barSpecKeys.has(active.name)
      || (active.name === "quality" && !hasResolution);
    if (goesToBar) bar.push(resolved);
    else extra.push(resolved);
  }

  return { media, content, bar, extra };
}

export function nodeSpecHint(node: CanvasNode, catalog: CanvasBoardCatalog): string | undefined {
  if (!("recipe" in node)) return undefined;
  const model = catalog.models.find(item => item.id === node.recipe.model);
  if (!model) return undefined;
  const fields = activeFields(node, model);
  const layout = resolveModelLayout(model, fields);
  const parts: string[] = [model.title];
  let specs = 0;
  for (const { field } of layout.bar) {
    if (specs >= 2) break;
    if (field.kind === "boolean" || (field.name === "mode" && node.media !== "audio")) continue;
    const binding = node.recipe.inputs[field.name];
    const raw = binding && "value" in binding ? binding.value : field.default;
    if (raw === undefined || raw === null || raw === "") continue;
    const str = String(raw);
    const formatted = field.choiceLabels?.[str]
      ?? (field.name === "outputFormat" ? str.toUpperCase() : field.unit ? `${str} ${field.unit}` : str);
    parts.push(formatted);
    specs += 1;
  }
  return parts.join(" / ");
}

export function nodeAudioCaption(node: CanvasNode, catalog: CanvasBoardCatalog): string | undefined {
  if (!("recipe" in node) || node.media !== "audio") return undefined;
  const model = catalog.models.find(item => item.id === node.recipe.model);
  const fields = model ? activeFields(node, model) : [];
  const layout = resolveModelLayout(model, fields);
  const contentFields = layout.content.map(block => block.field);
  const preferred = [
    ...contentFields.filter(field => field.name === "text" || field.name === "prompt"),
    ...contentFields.filter(field => field.name !== "text" && field.name !== "prompt"),
  ];
  for (const field of preferred) {
    if (field.disabled) continue;
    const binding = node.recipe.inputs[field.name];
    if (binding && "value" in binding && typeof binding.value === "string") {
      const cleaned = binding.value.replace(/\s+/gu, " ").trim();
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}
