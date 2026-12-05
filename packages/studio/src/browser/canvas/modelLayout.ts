import type { CanvasModel } from "@hypit/canvas/session/protocol";
import type { Field } from "./wiring.js";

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
};

export type ResolvedModelLayout = {
  readonly media: readonly Field[];
  readonly content: readonly ResolvedContentBlock[];
  readonly bar: readonly ResolvedSettingField[];
  readonly extra: readonly ResolvedSettingField[];
};

const contentTextNames = new Set(["prompt", "negativePrompt", "description", "text", "lyrics", "lyricsPrompt"]);
const primaryBarKeys = new Set(["aspectRatio", "duration", "resolution", "size"]);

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

  // 3. Controlling fields referenced by any field's `when` or `overrides`.
  const controllingFields = new Set<string>();
  for (const field of model.authoring) {
    if (field.when !== undefined) controllingFields.add(field.when.field);
    for (const override of field.overrides ?? []) controllingFields.add(override.when.field);
  }

  // `quality` acts as the resolution tier when a model has no `resolution` field (e.g. Seedream 5 Lite 2K/3K/4K).
  const hasResolution = activeByName.has("resolution") && !isDegenerate(activeByName.get("resolution")!);

  // 4. Split remaining non-degenerate scalar fields into primary bar vs collapsible extra row.
  const bar: ResolvedSettingField[] = [];
  const extra: ResolvedSettingField[] = [];

  for (const field of activeFields) {
    if (claimed.has(field.name) || isDegenerate(field)) continue;
    const resolved: ResolvedSettingField = { field, ...controlForField(field) };
    const goesToBar = field.name === "mode"
      || controllingFields.has(field.name)
      || (field.required === true && (field.kind === "choice" || field.kind === "number"))
      || primaryBarKeys.has(field.name)
      || (field.name === "quality" && !hasResolution);
    if (goesToBar) bar.push(resolved);
    else extra.push(resolved);
  }

  return { media, content, bar, extra };
}
