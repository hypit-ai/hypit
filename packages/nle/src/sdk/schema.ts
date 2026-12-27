import { assertSystemFontFamily, isSystemFontFamily, resolveLocalizedLabel, type LocalizedLabel, type SupportedLocale } from "@hypit/project";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { fontAssetSlotName } from "../delivery/text.js";
import { assertIdentity } from "../implementation.js";
import { assertNleParameterGroups } from "../managed-parameters.js";
import type { NleCanvas, NleParameterGroup, NlePictureFit } from "../types.js";
import {
  assertNlePath,
  computeCompiledNleNumberBounds,
  computeCompiledNleSpatialBounds,
  formatNlePathString,
  isNleKeyframeAnimatedTrack,
  isNlePointProjection3dTrack,
  isNleValueChannelRefTrack,
  nleAnimatedTrackType,
  normalizeNlePath,
  parseNlePathString,
  type CompiledNleAnimatedTrack,
  type NleAnimatedPath,
  type NleAnimatedTrack,
  type NleAnimatedValue,
  type NleAnimatedValueType,
  type NleAnimatedVec2,
  type NleAnimationMap,
} from "../animated.js";
import type {
  DescribeNleParameters,
  NleDeclaredAssetSlot,
  NleParameterField,
  NleParameterFields,
  NlePictureInputPortDescription,
  NleInspectorAssetKind,
  NleInspectorButtonIcon,
  NleInspectorCollectionDraft,
  NleInspectorFieldDraft,
  NleInspectorFormDraft,
  NleInspectorListEdit,
  NleInspectorSlider,
  NleInspectorTextEdit,
  NleInspectorTimeRange,
} from "../surface/index.js";

export type SdkTextField = {
  readonly kind: "text";
  readonly label: LocalizedLabel;
  readonly default: string;
  readonly size?: "short" | "long";
};

export type SdkMultilineField = {
  readonly kind: "multiline";
  readonly label: LocalizedLabel;
  readonly default: string;
};

export type SdkNumberField = {
  readonly kind: "number";
  readonly label: LocalizedLabel;
  readonly default: number;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly slider?: boolean | NleInspectorSlider;
  readonly animatable?: true;
};

export type SdkBooleanField = {
  readonly kind: "boolean";
  readonly label: LocalizedLabel;
  readonly default: boolean;
  readonly animatable?: true;
};

export type SdkSelectOption<T extends string = string> = {
  readonly value: T;
  readonly label: LocalizedLabel;
  readonly icon?: NleInspectorButtonIcon;
};

export type SdkSelectField<T extends string = string> = {
  readonly kind: "select";
  readonly label: LocalizedLabel;
  readonly default: T;
  readonly options: readonly SdkSelectOption<T>[];
  readonly display?: "segments";
  readonly animatable?: true;
};

export type SdkColorField = {
  readonly kind: "color";
  readonly label: LocalizedLabel;
  readonly default: string;
  readonly animatable?: true;
};

export type SdkFontField = {
  readonly kind: "font";
  readonly label: LocalizedLabel;
  readonly defaultAssets?: readonly string[];
  readonly fallback: readonly string[];
};

export type SdkTimeField = {
  readonly kind: "time";
  readonly label: LocalizedLabel;
  readonly default: ExactTemporalValue;
  readonly unit?: "frames";
  readonly positive?: true;
};

export type SdkTimeRangeField = {
  readonly kind: "timeRange";
  readonly label: LocalizedLabel;
  readonly default: NleInspectorTimeRange | null;
};

export type SdkAssetField = {
  readonly kind: "asset";
  readonly label: LocalizedLabel;
  readonly kinds?: readonly NleInspectorAssetKind[];
  readonly required?: boolean;
  readonly defaultAsset?: string;
};

export type SdkPictureField = {
  readonly kind: "picture";
  readonly label: LocalizedLabel;
  readonly required?: boolean;
  readonly defaultFit?: NlePictureFit;
  readonly space?: "frame" | "source";
  readonly encoding?: "color" | "data";
};

export type SdkPicturePortInfo = {
  readonly bound: boolean;
  readonly defaultFit: NlePictureFit;
  readonly space: "frame" | "source";
  readonly encoding: "color" | "data";
  readonly sourceSize?: NleCanvas;
};

export type SdkVec2Field = {
  readonly kind: "vec2";
  readonly label: LocalizedLabel;
  readonly default: readonly [number, number];
  readonly prefixes: readonly [LocalizedLabel, LocalizedLabel];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly animatable?: true;
};

export type SdkPathField = {
  readonly kind: "path";
  readonly label: LocalizedLabel;
  readonly default: NleAnimatedPath;
  readonly animatable?: true;
};

export type SdkLeafField =
  | SdkTextField
  | SdkMultilineField
  | SdkNumberField
  | SdkBooleanField
  | SdkSelectField<string>
  | SdkColorField
  | SdkFontField
  | SdkTimeField
  | SdkTimeRangeField
  | SdkAssetField
  | SdkVec2Field
  | SdkPathField;

export type SdkSharedGroupOption =
  | true
  | {
      readonly label?: LocalizedLabel;
    };

export type ResolvedSdkSharedGroups = {
  readonly parameterGroups: readonly NleParameterGroup[];
  readonly byGroupKey: ReadonlyMap<string, { readonly group: NleParameterGroup; readonly label: LocalizedLabel }>;
};

const sdkDefaultSharedLabel: Readonly<Record<SupportedLocale, string>> = {
  en: "Preset",
  "zh-CN": "预设",
  "zh-TW": "預設",
  ja: "プリセット",
  ko: "프리셋",
  es: "Preajuste",
  fr: "Préréglage",
  de: "Voreinstellung",
  pt: "Predefinição",
};

export type SdkGroupField<Fields extends SdkSchemaShape = SdkSchemaShape> = {
  readonly kind: "group";
  readonly label: LocalizedLabel;
  readonly collapsed?: true;
  readonly flat?: true;
  readonly shared?: SdkSharedGroupOption;
  readonly fields: Fields;
};

export type SdkListItemField = SdkLeafField | SdkVariantField;

export type SdkListField<Item extends Record<string, SdkListItemField> = Record<string, SdkListItemField>> = {
  readonly kind: "list";
  readonly label: LocalizedLabel;
  readonly item: Item;
  readonly default?: readonly Record<string, unknown>[];
  readonly minItems?: number;
};

export type SdkVariantBranch<Fields extends Record<string, SdkLeafField> = Record<string, SdkLeafField>> = {
  readonly label: LocalizedLabel;
  readonly icon?: NleInspectorButtonIcon;
  readonly fields?: Fields;
};

export type SdkVariantField<
  Branches extends Record<string, SdkVariantBranch> = Record<string, SdkVariantBranch>,
> = {
  readonly kind: "variant";
  readonly label: LocalizedLabel;
  readonly default: Extract<keyof Branches, string>;
  readonly options: Branches;
  readonly display?: "segments";
};

export type SdkField =
  | SdkLeafField
  | SdkPictureField
  | SdkGroupField
  | SdkListField
  | SdkVariantField;

export interface SdkSchemaShape {
  readonly [key: string]: SdkField;
}

export type InferFieldValue<F> =
  F extends SdkTextField ? string :
  F extends SdkMultilineField ? string :
  F extends SdkNumberField ? number :
  F extends SdkBooleanField ? boolean :
  F extends SdkSelectField<infer T> ? T :
  F extends SdkColorField ? string :
  F extends SdkFontField ? readonly string[] :
  F extends SdkTimeField ? ExactTemporalValue :
  F extends SdkTimeRangeField ? NleInspectorTimeRange | null :
  F extends SdkAssetField ? never :
  F extends SdkVec2Field ? readonly [number, number] :
  F extends SdkPathField ? NleAnimatedPath :
  F extends SdkGroupField<infer Fields> ? InferSchema<Fields> :
  F extends SdkListField<infer Item> ? readonly (InferListItemRecord<Item> & { readonly id: string })[] :
  F extends SdkVariantField<infer Branches> ? {
    [K in Extract<keyof Branches, string>]: Branches[K] extends { readonly fields: infer Fields extends Record<string, SdkLeafField> }
      ? { readonly kind: K } & InferLeafRecord<Fields>
      : { readonly kind: K };
  }[Extract<keyof Branches, string>] :
  unknown;

type InferLeafRecord<R extends Record<string, SdkLeafField>> = {
  readonly [K in keyof R as R[K] extends SdkAssetField ? never : K]: InferFieldValue<R[K]>;
};

type InferListItemRecord<R extends Record<string, SdkListItemField>> = {
  readonly [K in keyof R as R[K] extends SdkAssetField ? never : K]: InferFieldValue<R[K]>;
};

export type InferSchema<S extends SdkSchemaShape> = {
  readonly [K in keyof S as S[K] extends SdkPictureField | SdkAssetField ? never : K]: InferFieldValue<S[K]>;
};

export type InferPicturePorts<S extends SdkSchemaShape> = {
  readonly [K in keyof S as S[K] extends SdkPictureField ? K : never]: SdkPicturePortInfo;
};

/** Declarative parameter schema builders for `@hypit/sdk`. */
export const p = {
  text(options: { readonly label: LocalizedLabel; readonly default?: string; readonly size?: "short" | "long" }): SdkTextField {
    return {
      kind: "text",
      label: options.label,
      default: options.default ?? "",
      ...(options.size === undefined ? {} : { size: options.size }),
    };
  },
  multiline(options: { readonly label: LocalizedLabel; readonly default?: string }): SdkMultilineField {
    return { kind: "multiline", label: options.label, default: options.default ?? "" };
  },
  number(options: {
    readonly label: LocalizedLabel;
    readonly default: number;
    readonly min?: number;
    readonly max?: number;
    readonly step?: number;
    readonly unit?: string;
    readonly slider?: boolean | NleInspectorSlider;
    readonly animatable?: true;
  }): SdkNumberField {
    return {
      kind: "number",
      label: options.label,
      default: options.default,
      ...(options.min === undefined ? {} : { min: options.min }),
      ...(options.max === undefined ? {} : { max: options.max }),
      ...(options.step === undefined ? {} : { step: options.step }),
      ...(options.unit === undefined ? {} : { unit: options.unit }),
      ...(options.slider === undefined ? {} : { slider: options.slider }),
      ...(options.animatable === true ? { animatable: true } : {}),
    };
  },
  boolean(options: { readonly label: LocalizedLabel; readonly default: boolean; readonly animatable?: true }): SdkBooleanField {
    return { kind: "boolean", label: options.label, default: options.default, ...(options.animatable === true ? { animatable: true } : {}) };
  },
  select<const T extends string>(options: {
    readonly label: LocalizedLabel;
    readonly default: T;
    readonly options: readonly SdkSelectOption<T>[];
    readonly display?: "segments";
    readonly animatable?: true;
  }): SdkSelectField<T> {
    return {
      kind: "select",
      label: options.label,
      default: options.default,
      options: options.options,
      ...(options.display === undefined ? {} : { display: options.display }),
      ...(options.animatable === true ? { animatable: true } : {}),
    };
  },
  color(options: { readonly label: LocalizedLabel; readonly default: string; readonly animatable?: true }): SdkColorField {
    return { kind: "color", label: options.label, default: options.default, ...(options.animatable === true ? { animatable: true } : {}) };
  },
  font(options: {
    readonly label: LocalizedLabel;
    readonly defaultAssets?: readonly string[];
    readonly fallback?: readonly string[];
  }): SdkFontField {
    const fallback = options.fallback ?? ["system-ui", "sans-serif"];
    for (const family of fallback) {
      assertSystemFontFamily(family, "SDK font field fallback");
    }
    if (options.defaultAssets !== undefined) {
      for (const rel of options.defaultAssets) {
        assertCleanDefaultAssetPath(rel, "SDK font field defaultAssets");
      }
    }
    return {
      kind: "font",
      label: options.label,
      fallback: [...fallback],
      ...(options.defaultAssets === undefined || options.defaultAssets.length === 0
        ? {}
        : { defaultAssets: [...options.defaultAssets] }),
    };
  },
  time(options: {
    readonly label: LocalizedLabel;
    readonly default: ExactTemporalValue;
    readonly unit?: "frames";
    readonly positive?: true;
  }): SdkTimeField {
    return {
      kind: "time",
      label: options.label,
      default: options.default,
      ...(options.unit === undefined ? {} : { unit: options.unit }),
      ...(options.positive === undefined ? {} : { positive: options.positive }),
    };
  },
  timeRange(options: { readonly label: LocalizedLabel; readonly default?: NleInspectorTimeRange | null }): SdkTimeRangeField {
    return { kind: "timeRange", label: options.label, default: options.default ?? null };
  },
  asset<const Required extends boolean = false>(options: {
    readonly label: LocalizedLabel;
    readonly kinds?: readonly NleInspectorAssetKind[];
    readonly required?: Required;
    readonly defaultAsset?: string;
  }): SdkAssetField & (Required extends true ? { readonly required: true } : { readonly required?: Required }) {
    if (options.defaultAsset !== undefined) {
      assertCleanDefaultAssetPath(options.defaultAsset, "SDK asset field defaultAsset");
    }
    return {
      kind: "asset",
      label: options.label,
      ...(options.kinds === undefined ? {} : { kinds: options.kinds }),
      ...(options.required === undefined ? {} : { required: options.required }),
      ...(options.defaultAsset === undefined ? {} : { defaultAsset: options.defaultAsset }),
    } as SdkAssetField & (Required extends true ? { readonly required: true } : { readonly required?: Required });
  },
  picture(options: {
    readonly label: LocalizedLabel;
    readonly required?: boolean;
    readonly defaultFit?: NlePictureFit;
    readonly space?: "frame" | "source";
    readonly encoding?: "color" | "data";
  }): SdkPictureField {
    return {
      kind: "picture",
      label: options.label,
      ...(options.required === undefined ? {} : { required: options.required }),
      ...(options.defaultFit === undefined ? {} : { defaultFit: options.defaultFit }),
      ...(options.space === undefined ? {} : { space: options.space }),
      ...(options.encoding === undefined ? {} : { encoding: options.encoding }),
    };
  },
  vec2(options: {
    readonly label: LocalizedLabel;
    readonly default: readonly [number, number];
    readonly prefixes?: readonly [LocalizedLabel, LocalizedLabel];
    readonly min?: number;
    readonly max?: number;
    readonly step?: number;
    readonly unit?: string;
    readonly animatable?: true;
  }): SdkVec2Field {
    return {
      kind: "vec2",
      label: options.label,
      default: options.default,
      prefixes: options.prefixes ?? ["X", "Y"],
      ...(options.min === undefined ? {} : { min: options.min }),
      ...(options.max === undefined ? {} : { max: options.max }),
      ...(options.step === undefined ? {} : { step: options.step }),
      ...(options.unit === undefined ? {} : { unit: options.unit }),
      ...(options.animatable === true ? { animatable: true } : {}),
    };
  },
  path(options: {
    readonly label: LocalizedLabel;
    readonly default: NleAnimatedPath;
    readonly animatable?: true;
  }): SdkPathField {
    assertNlePath(options.default, "SDK path field default");
    return {
      kind: "path",
      label: options.label,
      default: normalizeNlePath(options.default),
      ...(options.animatable === true ? { animatable: true } : {}),
    };
  },
  group<Fields extends SdkSchemaShape>(options: {
    readonly label: LocalizedLabel;
    readonly collapsed?: true;
    readonly flat?: true;
    readonly shared?: SdkSharedGroupOption;
    readonly fields: Fields;
  }): SdkGroupField<Fields> {
    for (const [key, field] of Object.entries(options.fields)) {
      if (field.kind === "group") {
        throw new Error(`SDK p.group cannot nest another p.group ("${key}"); Hypit parameter trees are strictly two-layer.`);
      }
    }
    return {
      kind: "group",
      label: options.label,
      ...(options.collapsed === undefined ? {} : { collapsed: options.collapsed }),
      ...(options.flat === undefined ? {} : { flat: options.flat }),
      ...(options.shared === undefined ? {} : { shared: options.shared }),
      fields: options.fields,
    };
  },
  list<Item extends Record<string, SdkListItemField>>(options: {
    readonly label: LocalizedLabel;
    readonly item: Item;
    readonly default?: readonly Partial<InferListItemRecord<Item>>[];
    readonly minItems?: number;
  }): SdkListField<Item> {
    return {
      kind: "list",
      label: options.label,
      item: options.item,
      ...(options.default === undefined ? {} : { default: options.default as readonly Record<string, unknown>[] }),
      ...(options.minItems === undefined ? {} : { minItems: options.minItems }),
    };
  },
  variant<Branches extends Record<string, SdkVariantBranch>>(options: {
    readonly label: LocalizedLabel;
    readonly default: Extract<keyof Branches, string>;
    readonly options: Branches;
    readonly display?: "segments";
  }): SdkVariantField<Branches> {
    return {
      kind: "variant",
      label: options.label,
      default: options.default,
      options: options.options,
      ...(options.display === undefined ? {} : { display: options.display }),
    };
  },
} as const;

const hexColorPattern = /^#[\da-f]{6}$/iu;

function assertCleanDefaultAssetPath(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()
    || value.startsWith("/") || value.startsWith("assets/")
    || value.includes("..") || value.includes(":") || value.includes("\\")) {
    throw new Error(`${label} must be a clean Pack/project relative asset path (got ${JSON.stringify(value)}).`);
  }
}

function clampNumber(value: number, field: { readonly min?: number; readonly max?: number }): number {
  let result = value;
  if (field.min !== undefined && result < field.min) result = field.min;
  if (field.max !== undefined && result > field.max) result = field.max;
  return result;
}

function defaultLeafValue(field: Exclude<SdkLeafField, SdkAssetField>): unknown {
  switch (field.kind) {
    case "font": return [...field.fallback];
    case "vec2": return [field.default[0], field.default[1]];
    case "path": return structuredClone(field.default);
    case "time": return structuredClone(field.default);
    case "timeRange": return field.default === null ? null : structuredClone(field.default);
    default: return field.default;
  }
}

function readLeafValue(field: Exclude<SdkLeafField, SdkAssetField>, raw: unknown): unknown {
  if (raw === undefined) return defaultLeafValue(field);
  switch (field.kind) {
    case "text":
    case "multiline":
      return typeof raw === "string" ? raw : field.default;
    case "number":
      return typeof raw === "number" && Number.isFinite(raw) ? clampNumber(raw, field) : field.default;
    case "boolean":
      return typeof raw === "boolean" ? raw : field.default;
    case "select":
      return typeof raw === "string" && field.options.some(option => option.value === raw) ? raw : field.default;
    case "color":
      return typeof raw === "string" && hexColorPattern.test(raw) ? raw.toLowerCase() : field.default;
    case "font":
      return Array.isArray(raw) && raw.every(item => isSystemFontFamily(item))
        ? [...(raw as readonly string[])] : [...field.fallback];
    case "time":
      return raw !== null && typeof raw === "object" && "ticks" in raw && "timeBase" in raw
        ? structuredClone(raw) : structuredClone(field.default);
    case "timeRange":
      if (raw === null) return null;
      return raw !== null && typeof raw === "object" && "start" in raw && "end" in raw
        ? structuredClone(raw) : (field.default === null ? null : structuredClone(field.default));
    case "vec2":
      if (Array.isArray(raw) && raw.length === 2
        && typeof raw[0] === "number" && Number.isFinite(raw[0])
        && typeof raw[1] === "number" && Number.isFinite(raw[1])) {
        return [clampNumber(raw[0], field), clampNumber(raw[1], field)];
      }
      return [field.default[0], field.default[1]];
    case "path":
      if (typeof raw === "string") {
        try {
          return normalizeNlePath(parseNlePathString(raw));
        } catch {
          return structuredClone(field.default);
        }
      }
      try {
        assertNlePath(raw, "path");
        return normalizeNlePath(raw);
      } catch {
        return structuredClone(field.default);
      }
  }
}

function readLeafRecord(shape: Record<string, SdkLeafField>, raw: unknown): Record<string, unknown> {
  const source = raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(shape)) {
    if (field.kind === "asset") continue;
    result[key] = readLeafValue(field, source[key]);
  }
  return result;
}

function readVariantValue(field: SdkVariantField, raw: unknown): Record<string, unknown> {
  const record = raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const activeKind = typeof record.kind === "string" && Object.hasOwn(field.options, record.kind)
    ? record.kind
    : field.default;
  const branch = field.options[activeKind]!;
  return { kind: activeKind, ...readLeafRecord(branch.fields ?? {}, record) };
}

function readListItemRecord(shape: Record<string, SdkListItemField>, raw: unknown): Record<string, unknown> {
  const source = raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(shape)) {
    if (field.kind === "asset") continue;
    result[key] = field.kind === "variant"
      ? readVariantValue(field, source[key])
      : readLeafValue(field, source[key]);
  }
  return result;
}

function defaultListRow(field: SdkListField, index: number, seed?: Record<string, unknown>): Record<string, unknown> {
  const id = typeof seed?.id === "string" && seed.id.trim().length > 0 ? seed.id : `item-${index + 1}`;
  return { id, ...readListItemRecord(field.item, seed) };
}

function nextRowId(existing: readonly Record<string, unknown>[]): string {
  const used = new Set(existing.map(row => String(row.id)));
  let candidate = existing.length + 1;
  while (used.has(`item-${candidate}`)) candidate += 1;
  return `item-${candidate}`;
}

export function defaultSchemaValues<S extends SdkSchemaShape>(schema: S): InferSchema<S> {
  return readSchemaValues(schema, {});
}

export function readSchemaValues<S extends SdkSchemaShape>(
  schema: S,
  raw: Readonly<Record<string, unknown>> | undefined,
): InferSchema<S> {
  const source = raw ?? {};
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema)) {
    if (field.kind === "picture" || field.kind === "asset") continue;
    const value = source[key];
    if (field.kind === "group") {
      const nested = value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
      result[key] = readSchemaValues(field.fields, nested);
    } else if (field.kind === "list") {
      const minItems = Math.max(field.minItems ?? 1, 1);
      const rawRows = Array.isArray(value) ? value : (field.default ?? [{}]);
      const normalized = rawRows.map((row, index) =>
        defaultListRow(field, index, row !== null && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : undefined));
      while (normalized.length < minItems) normalized.push(defaultListRow(field, normalized.length));
      result[key] = normalized;
    } else if (field.kind === "variant") {
      result[key] = readVariantValue(field, value);
    } else {
      result[key] = readLeafValue(field, value);
    }
  }
  return result as InferSchema<S>;
}

type ResolvedSchemaAnimTarget = {
  readonly field: SdkNumberField | SdkVec2Field | SdkColorField | SdkBooleanField | SdkSelectField<string> | SdkPathField;
  readonly component?: 0 | 1;
};

function resolveSchemaAnimatableField(
  schema: SdkSchemaShape,
  values: Readonly<Record<string, unknown>>,
  segments: readonly string[],
): ResolvedSchemaAnimTarget | undefined {
  if (segments.length === 0) return undefined;
  const [head, ...rest] = segments;
  const field = schema[head!];
  if (field === undefined || field.kind === "picture") return undefined;
  if (field.kind === "group") {
    const nested = values[head!];
    return resolveSchemaAnimatableField(
      field.fields,
      nested !== null && typeof nested === "object" && !Array.isArray(nested) ? nested as Record<string, unknown> : {},
      rest,
    );
  }
  if (field.kind === "list") {
    if (rest.length < 2) return undefined;
    const [rowId, rowFieldKey, ...tail] = rest;
    const rows = Array.isArray(values[head!]) ? values[head!] as readonly Record<string, unknown>[] : [];
    const row = rows.find(entry => entry.id === rowId);
    if (row === undefined) return undefined;
    const itemField = field.item[rowFieldKey!];
    if (itemField === undefined) return undefined;
    if (itemField.kind === "variant") {
      const rowVal = row[rowFieldKey!];
      const activeKind = rowVal !== null && typeof rowVal === "object" && typeof (rowVal as { kind?: unknown }).kind === "string"
        ? (rowVal as { kind: string }).kind
        : itemField.default;
      const branch = itemField.options[activeKind];
      if (branch?.fields === undefined || tail.length === 0) return undefined;
      return resolveSchemaAnimatableField(branch.fields, (rowVal as Record<string, unknown>) ?? {}, tail);
    }
    return resolveLeafTarget(itemField, tail);
  }
  if (field.kind === "variant") {
    if (rest.length === 0) return undefined;
    const val = values[head!];
    const activeKind = val !== null && typeof val === "object" && typeof (val as { kind?: unknown }).kind === "string"
      ? (val as { kind: string }).kind
      : field.default;
    const branch = field.options[activeKind];
    if (branch?.fields === undefined) return undefined;
    return resolveSchemaAnimatableField(branch.fields, (val as Record<string, unknown>) ?? {}, rest);
  }
  return resolveLeafTarget(field, rest);
}

function resolveLeafTarget(field: SdkLeafField, rest: readonly string[]): ResolvedSchemaAnimTarget | undefined {
  if (field.kind === "vec2") {
    if (rest.length === 0) return { field };
    if (rest.length === 1 && (rest[0] === "0" || rest[0] === "1")) {
      return { field, component: rest[0] === "0" ? 0 : 1 };
    }
    return undefined;
  }
  if (rest.length !== 0) return undefined;
  if (field.kind === "number" || field.kind === "color" || field.kind === "boolean" || field.kind === "select" || field.kind === "path") {
    return { field };
  }
  return undefined;
}

/** Describe the same value domain used by the SDK reader, independently of custom Inspector controls. */
function parameterFields(shape: SdkSchemaShape): NleParameterFields {
  function describe(field: SdkField): NleParameterField {
    switch (field.kind) {
      case "group": return { kind: field.kind, fields: parameterFields(field.fields) };
      case "list": return { kind: field.kind, minItems: Math.max(1, field.minItems ?? 1), item: parameterFields(field.item) };
      case "variant": return {
        kind: field.kind, default: field.default,
        options: Object.fromEntries(Object.entries(field.options).map(([key, branch]) => [key, parameterFields(branch.fields ?? {})])),
      };
      case "select": return {
        kind: field.kind, default: field.default, options: field.options.map(option => option.value),
        ...(field.animatable ? { animatable: true } : {}),
      };
      case "number":
      case "vec2": return {
        kind: field.kind, default: defaultLeafValue(field),
        ...(field.min === undefined ? {} : { min: field.min }),
        ...(field.max === undefined ? {} : { max: field.max }),
        ...(field.step === undefined ? {} : { step: field.step }),
        ...(field.unit === undefined ? {} : { unit: field.unit }),
        ...(field.animatable ? { animatable: true } : {}),
      };
      case "time": return { kind: field.kind, default: field.default,
        ...(field.positive ? { positive: true } : {}), ...(field.unit ? { unit: field.unit } : {}) };
      case "asset": return {
        kind: field.kind,
        ...(field.kinds === undefined ? {} : { kinds: field.kinds }),
        ...(field.required === undefined ? {} : { required: field.required }),
        ...(field.defaultAsset === undefined ? {} : { defaultAsset: field.defaultAsset }),
      };
      case "picture": return {
        kind: field.kind,
        ...(field.required === undefined ? {} : { required: field.required }),
        ...(field.defaultFit === undefined ? {} : { defaultFit: field.defaultFit }),
        ...(field.space === undefined ? {} : { space: field.space }),
      };
      default: return { kind: field.kind, default: defaultLeafValue(field),
        ...("animatable" in field && field.animatable ? { animatable: true } : {}) };
    }
  }
  return Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, describe(field)]));
}

export type SdkDeclaredPictureInput = NlePictureInputPortDescription & {
  readonly label: LocalizedLabel;
};

/** Validate and extract top-level `p.picture()` ports from an SDK schema. */
export function extractSchemaPictureInputs(
  schema: SdkSchemaShape,
  label: string,
  options?: { readonly forbiddenPorts?: readonly string[] },
): readonly SdkDeclaredPictureInput[] {
  const forbidden = new Set(["signal", ...(options?.forbiddenPorts ?? [])]);
  const ports: SdkDeclaredPictureInput[] = [];
  const visit = (shape: SdkSchemaShape, depth: number) => {
    for (const [key, field] of Object.entries(shape)) {
      if (field.kind === "picture") {
        if (depth > 0) {
          throw new Error(`${label} picture input "${key}" must be a top-level prop.`);
        }
        assertIdentity(key, `${label} picture input name`);
        if (forbidden.has(key)) {
          throw new Error(`${label} cannot declare reserved picture input "${key}".`);
        }
        ports.push({
          name: key,
          label: field.label,
          ...(field.required === undefined ? {} : { required: field.required }),
          ...(field.defaultFit === undefined ? {} : { defaultFit: field.defaultFit }),
          ...(field.space === undefined ? {} : { space: field.space }),
          ...(field.encoding === undefined ? {} : { encoding: field.encoding }),
        });
      } else if (field.kind === "group") {
        visit(field.fields, depth + 1);
      }
    }
  };
  visit(schema, 0);
  return ports;
}

export function extractSchemaDeclaredAssetSlots(schema: SdkSchemaShape): readonly NleDeclaredAssetSlot[] {
  const bySlot = new Map<string, NleDeclaredAssetSlot>();
  const addSlot = (entry: NleDeclaredAssetSlot) => {
    if (!bySlot.has(entry.slot)) bySlot.set(entry.slot, entry);
  };
  const visitLeaf = (field: SdkLeafField, prefix: readonly string[]) => {
    const slot = prefix.join(".");
    if (field.kind === "asset") {
      addSlot({
        slot,
        ...(field.kinds === undefined ? {} : { kinds: field.kinds }),
        ...(field.required === undefined ? {} : { required: field.required }),
        ...(field.defaultAsset === undefined ? {} : { defaultAsset: field.defaultAsset }),
      });
    } else if (field.kind === "font") {
      if (field.defaultAssets !== undefined && field.defaultAssets.length > 0) {
        for (let i = 0; i < field.defaultAssets.length; i += 1) {
          addSlot({
            slot: fontAssetSlotName(slot, i),
            kinds: ["font"],
            defaultAsset: field.defaultAssets[i]!,
          });
        }
      } else {
        addSlot({ slot, kinds: ["font"] });
      }
    }
  };
  const visitShape = (shape: SdkSchemaShape, prefix: readonly string[]) => {
    for (const [key, field] of Object.entries(shape)) {
      if (field.kind === "picture" || field.kind === "list") continue;
      if (field.kind === "group") {
        visitShape(field.fields, [...prefix, key]);
      } else if (field.kind === "variant") {
        for (const branch of Object.values(field.options)) {
          if (branch.fields === undefined) continue;
          for (const [branchKey, branchField] of Object.entries(branch.fields)) {
            visitLeaf(branchField, [...prefix, key, branchKey]);
          }
        }
      } else {
        visitLeaf(field, [...prefix, key]);
      }
    }
  };
  visitShape(schema, []);
  return [...bySlot.values()];
}

export function schemaParameterDescription(schema: SdkSchemaShape): DescribeNleParameters {
  const declaredPictureInputs: readonly NlePictureInputPortDescription[] = Object.entries(schema)
    .filter((entry): entry is [string, SdkPictureField] => entry[1].kind === "picture")
    .map(([name, field]) => ({
      name,
      ...(field.required === undefined ? {} : { required: field.required }),
      ...(field.defaultFit === undefined ? {} : { defaultFit: field.defaultFit }),
      ...(field.space === undefined ? {} : { space: field.space }),
      ...(field.encoding === undefined ? {} : { encoding: field.encoding }),
    }));
  const declaredAssetSlots = extractSchemaDeclaredAssetSlots(schema);
  return parameters => {
    const values = readSchemaValues(schema, parameters);
    return {
      fields: parameterFields(schema),
      values,
      assetSlots: resolvedAssetSlots(schema, values),
      ...(declaredAssetSlots.length === 0 ? {} : { declaredAssetSlots }),
      ...(declaredPictureInputs.length === 0 ? {} : { pictureInputs: declaredPictureInputs }),
    };
  };
}

/** Extract declared animatable parameter paths and value types from an SDK schema. */
export function extractSchemaAnimatablePaths(
  schema: SdkSchemaShape,
): readonly { readonly path: string; readonly type: NleAnimatedValueType }[] {
  const result: { readonly path: string; readonly type: NleAnimatedValueType }[] = [];
  const seen = new Set<string>();
  const add = (path: string, type: NleAnimatedValueType) => {
    if (seen.has(path)) return;
    seen.add(path);
    result.push({ path, type });
  };
  const visitLeaf = (field: SdkLeafField, prefix: readonly string[]) => {
    if (!("animatable" in field) || field.animatable !== true) return;
    const path = prefix.join(".");
    switch (field.kind) {
      case "number": add(path, "number"); break;
      case "boolean": add(path, "boolean"); break;
      case "select": add(path, "string"); break;
      case "color": add(path, "color"); break;
      case "vec2": add(path, "vec2"); break;
      case "path": add(path, "path"); break;
    }
  };
  const visitVariant = (field: SdkVariantField, prefix: readonly string[]) => {
    for (const branch of Object.values(field.options)) {
      if (branch.fields === undefined) continue;
      for (const [subKey, subField] of Object.entries(branch.fields)) {
        visitLeaf(subField, [...prefix, subKey]);
      }
    }
  };
  const visitShape = (shape: SdkSchemaShape, prefix: readonly string[]) => {
    for (const [key, field] of Object.entries(shape)) {
      if (field.kind === "picture") continue;
      if (field.kind === "group") {
        visitShape(field.fields, [...prefix, key]);
      } else if (field.kind === "variant") {
        visitVariant(field, [...prefix, key]);
      } else if (field.kind === "list") {
        for (const [itemKey, itemField] of Object.entries(field.item)) {
          if (itemField.kind === "variant") visitVariant(itemField, [...prefix, key, "<id>", itemKey]);
          else visitLeaf(itemField, [...prefix, key, "<id>", itemKey]);
        }
      } else {
        visitLeaf(field, [...prefix, key]);
      }
    }
  };
  visitShape(schema, []);
  return result;
}

/** Expand list ids and resolve only the active variant using the same field lookup as animation validation. */
export function schemaAnimationAuthoring(schema: SdkSchemaShape, label: string): import("../surface/index.js").NleAnimationAuthoring {
  const paths = extractSchemaAnimatablePaths(schema);
  return {
    properties(parameters) {
      const values = readSchemaValues(schema, parameters);
      const result: import("../surface/index.js").NleAnimationProperty[] = [];
      for (const entry of paths) {
        const segments = entry.path.split(".");
        const placeholder = segments.indexOf("<id>");
        let pathsForInstance = [entry.path];
        if (placeholder !== -1) {
          let rows: unknown = values;
          for (const part of segments.slice(0, placeholder)) rows = (rows as Record<string, unknown> | undefined)?.[part];
          pathsForInstance = Array.isArray(rows)
            ? rows.map(row => [...segments.slice(0, placeholder), row.id, ...segments.slice(placeholder + 1)].join("."))
            : [];
        }
        for (const path of pathsForInstance) {
          const target = resolveSchemaAnimatableField(schema, values, path.split("."));
          if (!target || !target.field.animatable) continue;
          const field = target.field;
          const range = field.kind === "number" || field.kind === "vec2" ? field : undefined;
          const bounds = {
            ...(range?.min === undefined ? {} : { min: range.min }),
            ...(range?.max === undefined ? {} : { max: range.max }),
          };
          result.push({
            path, type: field.kind === "select" ? "string" : field.kind, ...bounds,
            ...(field.kind === "select" ? { options: field.options.map(option => option.value) } : {}),
          });
          if (field.kind === "vec2") {
            for (const index of [0, 1]) result.push({ path: path + "." + index, type: "number", ...bounds });
          }
        }
      }
      return result;
    },
    validate(parameters, animations) {
      validateSchemaAnimations(schema, readSchemaValues(schema, parameters), animations, label);
    },
  };
}

/** Validate authored or pre-compiled SVML `<animate>` tracks against a package's declared SDK schema (Stage 2 validation). */
export function validateSchemaAnimations<S extends SdkSchemaShape>(
  schema: S,
  resolvedProps: Readonly<Record<string, unknown>>,
  animations: NleAnimationMap | Readonly<Record<string, CompiledNleAnimatedTrack>> | undefined,
  label: string,
): void {
  if (animations === undefined) return;
  for (const [path, track] of Object.entries(animations)) {
    if (track === undefined) continue;
    const target = resolveSchemaAnimatableField(schema, resolvedProps, path.split("."));
    if (target === undefined) {
      throw new Error(`${label} cannot animate unknown parameter "${path}".`);
    }
    const { field, component } = target;
    if (field.animatable !== true) {
      throw new Error(`${label} parameter "${path}" is not declared animatable.`);
    }
    const isCompiled = "keyframes" in track && (
      ("project3d" in track && (track as CompiledNleAnimatedTrack).project3d !== undefined)
      || (track.keyframes.length > 0 && "v" in track.keyframes[0]!)
    );
    if (!isCompiled && isNleValueChannelRefTrack(track)) {
      const explicitType = track.component !== undefined ? "number" : track.type;
      if (explicitType !== undefined) {
        if ((field.kind === "number" || (field.kind === "vec2" && component !== undefined)) && explicitType !== "number") {
          throw new Error(`${label} animation "${path}" requires type="number".`);
        }
        if (field.kind === "vec2" && component === undefined && explicitType !== "vec2") {
          throw new Error(`${label} animation "${path}" requires type="vec2".`);
        }
        if (field.kind === "color" && explicitType !== "color") {
          throw new Error(`${label} animation "${path}" requires type="color".`);
        }
        if (field.kind === "boolean" && explicitType !== "boolean") {
          throw new Error(`${label} animation "${path}" requires type="boolean".`);
        }
        if (field.kind === "select" && explicitType !== "string") {
          throw new Error(`${label} animation "${path}" requires type="string".`);
        }
        if (field.kind === "path" && explicitType !== "path") {
          throw new Error(`${label} animation "${path}" requires type="path".`);
        }
      }
      continue;
    }
    if (!isCompiled && isNlePointProjection3dTrack(track)) {
      const projType = track.component !== undefined ? "number" : "vec2";
      if ((field.kind === "number" || (field.kind === "vec2" && component !== undefined)) && projType !== "number") {
        throw new Error(`${label} animation "${path}" requires type="number".`);
      }
      if (field.kind === "vec2" && component === undefined && projType !== "vec2") {
        throw new Error(`${label} animation "${path}" requires type="vec2".`);
      }
      if (field.kind !== "number" && field.kind !== "vec2") {
        throw new Error(`${label} animation "${path}" cannot use 3D point projection on a ${field.kind} parameter.`);
      }
      continue;
    }
    const trackType = isCompiled
      ? (track as CompiledNleAnimatedTrack).type
      : nleAnimatedTrackType(track as NleAnimatedTrack);
    if (field.kind === "number" || (field.kind === "vec2" && component !== undefined)) {
      if (trackType !== "number") {
        throw new Error(`${label} animation "${path}" requires type="number".`);
      }
      if (isCompiled) {
        const compiledTrack = track as CompiledNleAnimatedTrack<number>;
        if (compiledTrack.project3d === undefined && (field.min !== undefined || field.max !== undefined)) {
          const bounds = computeCompiledNleNumberBounds(compiledTrack);
          if (field.min !== undefined && bounds.min < field.min - 1e-9) {
            throw new Error(`${label} animation "${path}" value ${bounds.min} is below minimum ${field.min}.`);
          }
          if (field.max !== undefined && bounds.max > field.max + 1e-9) {
            throw new Error(`${label} animation "${path}" value ${bounds.max} exceeds maximum ${field.max}.`);
          }
        }
      } else if (isNleKeyframeAnimatedTrack(track)) {
        for (const value of track.keyframes.map(kf => kf.value) as readonly number[]) {
          if (field.min !== undefined && value < field.min) {
            throw new Error(`${label} animation "${path}" value ${value} is below minimum ${field.min}.`);
          }
          if (field.max !== undefined && value > field.max) {
            throw new Error(`${label} animation "${path}" value ${value} exceeds maximum ${field.max}.`);
          }
        }
      }
    } else if (field.kind === "vec2") {
      if (trackType !== "vec2") {
        throw new Error(`${label} animation "${path}" requires type="vec2".`);
      }
      if (isCompiled) {
        const compiledTrack = track as CompiledNleAnimatedTrack<NleAnimatedVec2>;
        if (compiledTrack.project3d === undefined && (field.min !== undefined || field.max !== undefined)) {
          const ranges = computeCompiledNleSpatialBounds(compiledTrack);
          for (const range of ranges) {
            if (field.min !== undefined && range.min < field.min - 1e-9) {
              throw new Error(`${label} animation "${path}" coordinate ${range.min} is below minimum ${field.min}.`);
            }
            if (field.max !== undefined && range.max > field.max + 1e-9) {
              throw new Error(`${label} animation "${path}" coordinate ${range.max} exceeds maximum ${field.max}.`);
            }
          }
        }
      } else if (isNleKeyframeAnimatedTrack(track)) {
        for (const vec of track.keyframes.map(kf => kf.value) as readonly (readonly [number, number])[]) {
          for (const coord of vec) {
            if (field.min !== undefined && coord < field.min) {
              throw new Error(`${label} animation "${path}" coordinate ${coord} is below minimum ${field.min}.`);
            }
            if (field.max !== undefined && coord > field.max) {
              throw new Error(`${label} animation "${path}" coordinate ${coord} exceeds maximum ${field.max}.`);
            }
          }
        }
      }
    } else if (field.kind === "color") {
      if (trackType !== "color") {
        throw new Error(`${label} animation "${path}" requires type="color".`);
      }
    } else if (field.kind === "boolean") {
      if (trackType !== "boolean") {
        throw new Error(`${label} animation "${path}" requires type="boolean".`);
      }
    } else if (field.kind === "select") {
      if (trackType !== "string") {
        throw new Error(`${label} animation "${path}" requires type="string".`);
      }
      const values: readonly string[] = isCompiled
        ? (track as CompiledNleAnimatedTrack<string>).keyframes.map(kf => kf.v)
        : isNleKeyframeAnimatedTrack(track)
          ? (track.keyframes.map(kf => kf.value) as readonly string[])
          : [];
      for (const value of values) {
        if (!field.options.some(option => option.value === value)) {
          throw new Error(`${label} animation "${path}" has unsupported option "${value}".`);
        }
      }
    } else if (field.kind === "path") {
      if (trackType !== "path") {
        throw new Error(`${label} animation "${path}" requires type="path".`);
      }
    }
  }
}

function applyTextReplacements(text: string, edit: NleInspectorTextEdit): string {
  let next = text;
  for (const replacement of edit.replacements) {
    next = next.slice(0, replacement.start) + replacement.text + next.slice(replacement.end);
  }
  return next;
}

type SdkOp =
  | { readonly kind: "set"; readonly path: readonly string[]; readonly value: unknown }
  | { readonly kind: "text"; readonly path: readonly string[]; readonly edit: NleInspectorTextEdit }
  | { readonly kind: "vec2"; readonly path: readonly string[]; readonly index: 0 | 1; readonly value: number }
  | { readonly kind: "variant"; readonly path: readonly string[]; readonly variant: string }
  | { readonly kind: "list"; readonly path: readonly string[]; readonly edit: NleInspectorListEdit }
  | { readonly kind: "list-set"; readonly path: readonly string[]; readonly rowId: string; readonly field: string; readonly value: unknown }
  | { readonly kind: "list-text"; readonly path: readonly string[]; readonly rowId: string; readonly field: string; readonly edit: NleInspectorTextEdit }
  | { readonly kind: "list-vec2"; readonly path: readonly string[]; readonly rowId: string; readonly field: string; readonly index: 0 | 1; readonly value: number }
  | { readonly kind: "list-variant"; readonly path: readonly string[]; readonly rowId: string; readonly field: string; readonly variant: string }
  | { readonly kind: "list-variant-set"; readonly path: readonly string[]; readonly rowId: string; readonly field: string; readonly branchField: string; readonly value: unknown }
  | { readonly kind: "list-variant-text"; readonly path: readonly string[]; readonly rowId: string; readonly field: string; readonly branchField: string; readonly edit: NleInspectorTextEdit }
  | { readonly kind: "list-variant-vec2"; readonly path: readonly string[]; readonly rowId: string; readonly field: string; readonly branchField: string; readonly index: 0 | 1; readonly value: number };

export type SdkLabelResolver = (label: LocalizedLabel) => string;

function projectLeafField(
  id: string,
  field: SdkLeafField,
  value: unknown,
  path: readonly string[],
  resolveLabel: SdkLabelResolver,
  listRow?: { readonly rowId: string; readonly fieldKey: string; readonly branchField?: string },
  assetSlotId?: string,
): {
  readonly fields: readonly NleInspectorFieldDraft[];
  readonly pair?: { readonly label: string; readonly fields: readonly [string, string]; readonly prefixes: readonly [string, string] };
} {
  const fieldLabel = resolveLabel(field.label);
  const setOp = (next: unknown): SdkOp => listRow === undefined
    ? { kind: "set", path, value: next }
    : listRow.branchField !== undefined
      ? { kind: "list-variant-set", path, rowId: listRow.rowId, field: listRow.fieldKey, branchField: listRow.branchField, value: next }
      : { kind: "list-set", path, rowId: listRow.rowId, field: listRow.fieldKey, value: next };

  switch (field.kind) {
    case "text":
      return {
        fields: [{
          id, label: fieldLabel, control: "text", value: String(value),
          ...(field.size === undefined ? {} : { textSize: field.size }),
          operation: next => setOp(String(next)),
        }],
      };
    case "multiline":
      return {
        fields: [{
          id, label: fieldLabel, control: "multiline", value: String(value),
          textOperation: edit => listRow === undefined
            ? { kind: "text", path, edit }
            : listRow.branchField !== undefined
              ? { kind: "list-variant-text", path, rowId: listRow.rowId, field: listRow.fieldKey, branchField: listRow.branchField, edit }
              : { kind: "list-text", path, rowId: listRow.rowId, field: listRow.fieldKey, edit },
        }],
      };
    case "number": {
      const hasBounds = field.min !== undefined && field.max !== undefined && field.max > field.min;
      const step = field.step ?? (hasBounds ? Math.max((field.max! - field.min!) / 100, 0.01) : 1);
      const slider: NleInspectorSlider | undefined = field.slider === true
        ? (hasBounds ? {} : undefined)
        : (typeof field.slider === "object" ? field.slider : undefined);
      return {
        fields: [{
          id, label: fieldLabel, control: "number", value: Number(value),
          ...(field.min === undefined ? {} : { minimum: field.min }),
          ...(field.max === undefined ? {} : { maximum: field.max }),
          step,
          ...(field.unit === undefined ? {} : { unit: field.unit }),
          ...(slider === undefined || !hasBounds ? {} : { slider }),
          operation: next => setOp(Number(next)),
        }],
      };
    }
    case "boolean":
      return {
        fields: [{
          id, label: fieldLabel, control: "boolean", value: Boolean(value),
          operation: next => setOp(Boolean(next)),
        }],
      };
    case "select":
      return {
        fields: [{
          id, label: fieldLabel, control: "select", value: String(value),
          options: field.options.map(option => ({
            value: option.value,
            label: resolveLabel(option.label),
            ...(option.icon === undefined ? {} : { icon: option.icon }),
          })),
          ...(field.display === undefined ? {} : { display: field.display }),
          operation: next => setOp(String(next)),
        }],
      };
    case "color":
      return {
        fields: [{
          id, label: fieldLabel, control: "color", value: String(value),
          operation: next => setOp(String(next)),
        }],
      };
    case "font":
      return {
        fields: [{
          id,
          label: fieldLabel,
          control: "font-stack",
          fontAssetSlot: assetSlotId ?? path.join("."),
          value: { assets: [], families: value as readonly string[] },
          fontOperation: families => setOp([...families]),
        }],
      };
    case "time":
      return {
        fields: [{
          id, label: fieldLabel, control: "exact-time", value: value as ExactTemporalValue,
          ...(field.unit === undefined ? {} : { timeUnit: field.unit }),
          ...(field.positive === undefined ? {} : { positiveTime: field.positive }),
          timeOperation: next => setOp(next),
        }],
      };
    case "timeRange":
      return {
        fields: [{
          id, label: fieldLabel, control: "exact-time-range", value: value as NleInspectorTimeRange | null,
          timeRangeOperation: next => setOp(next),
        }],
      };
    case "asset":
      return {
        fields: [{
          id, label: fieldLabel, control: "asset-input", value: "",
          assetSlot: assetSlotId ?? path.join("."),
          ...(field.kinds === undefined ? {} : { assetKinds: field.kinds }),
        }],
      };
    case "vec2": {
      const tuple = value as readonly [number, number];
      const firstId = `${id}.0`;
      const secondId = `${id}.1`;
      const prefix0 = resolveLabel(field.prefixes[0]);
      const prefix1 = resolveLabel(field.prefixes[1]);
      const vecOp = (index: 0 | 1) => (next: string | number | boolean): SdkOp =>
        listRow === undefined
          ? { kind: "vec2", path, index, value: Number(next) }
          : listRow.branchField !== undefined
            ? { kind: "list-variant-vec2", path, rowId: listRow.rowId, field: listRow.fieldKey, branchField: listRow.branchField, index, value: Number(next) }
            : { kind: "list-vec2", path, rowId: listRow.rowId, field: listRow.fieldKey, index, value: Number(next) };
      return {
        fields: [
          {
            id: firstId, label: `${fieldLabel} ${prefix0}`, control: "number", value: tuple[0],
            ...(field.min === undefined ? {} : { minimum: field.min }),
            ...(field.max === undefined ? {} : { maximum: field.max }),
            ...(field.step === undefined ? {} : { step: field.step }),
            ...(field.unit === undefined ? {} : { unit: field.unit }),
            operation: vecOp(0),
          },
          {
            id: secondId, label: `${fieldLabel} ${prefix1}`, control: "number", value: tuple[1],
            ...(field.min === undefined ? {} : { minimum: field.min }),
            ...(field.max === undefined ? {} : { maximum: field.max }),
            ...(field.step === undefined ? {} : { step: field.step }),
            ...(field.unit === undefined ? {} : { unit: field.unit }),
            operation: vecOp(1),
          },
        ],
        pair: { label: fieldLabel, fields: [firstId, secondId], prefixes: [prefix0, prefix1] },
      };
    }
    case "path":
      return {
        fields: [{
          id,
          label: fieldLabel,
          control: "text",
          textSize: "long",
          value: formatNlePathString(value as NleAnimatedPath),
          operation: next => setOp(parseNlePathString(String(next), id)),
        }],
      };
  }
}

export function resolveSchemaParameterGroups<S extends SdkSchemaShape>(
  schema: S,
  label: string,
): ResolvedSdkSharedGroups {
  for (const [propKey, field] of Object.entries(schema)) {
    if (field.kind === "group") {
      for (const [innerKey, innerField] of Object.entries(field.fields)) {
        if (innerField.kind === "group") {
          throw new Error(`${label} p.group("${propKey}") cannot nest p.group("${innerKey}"); Hypit parameter trees are strictly two-layer.`);
        }
      }
    }
  }

  const allGroups: NleParameterGroup[] = [];
  const byGroupKey = new Map<string, { readonly group: NleParameterGroup; readonly label: LocalizedLabel }>();

  for (const [propKey, field] of Object.entries(schema)) {
    if (field.kind !== "group" || field.shared === undefined) continue;
    const option = field.shared;
    const groupLabel = typeof option === "object" && option.label !== undefined ? option.label : sdkDefaultSharedLabel;
    const group: NleParameterGroup = { id: propKey };
    byGroupKey.set(propKey, { group, label: groupLabel });
    allGroups.push(group);
  }

  if (allGroups.length > 0) {
    assertNleParameterGroups(allGroups, label);
  }
  return { parameterGroups: allGroups, byGroupKey };
}

export function projectSchemaForm<S extends SdkSchemaShape>(
  schema: S,
  raw: Readonly<Record<string, unknown>>,
  resolveLabel: SdkLabelResolver = (label) => resolveLocalizedLabel(label, undefined),
  shared?: ResolvedSdkSharedGroups,
): NleInspectorFormDraft | undefined {
  const resolvedShared = shared ?? resolveSchemaParameterGroups(schema, "SDK schema");
  const values = readSchemaValues(schema, raw) as Record<string, unknown>;
  const fields: NleInspectorFieldDraft[] = [];
  const pairs: { readonly label: string; readonly fields: readonly [string, string]; readonly prefixes: readonly [string, string] }[] = [];
  const groups: { readonly id: string; readonly label: string; readonly fields: readonly string[]; readonly collapsed?: true }[] = [];
  const collections: NleInspectorCollectionDraft[] = [];

  const visit = (shape: SdkSchemaShape, data: Record<string, unknown>, prefix: readonly string[]) => {
    for (const [key, field] of Object.entries(shape)) {
      if (field.kind === "picture") {
        fields.push({
          id: key,
          label: resolveLabel(field.label),
          control: "picture-input",
          picturePort: key,
          value: "",
        });
        continue;
      }
      const path = [...prefix, key];
      const fieldId = path.join(".");
      const value = data[key];
      if (field.kind === "group") {
        const before = fields.length;
        const groupShared = prefix.length === 0 ? resolvedShared.byGroupKey.get(key) : undefined;
        if (groupShared !== undefined) {
          fields.push({
            id: `${fieldId}._source`,
            label: resolveLabel(groupShared.label),
            control: "managed-parameter",
            value: "",
            parameterGroup: groupShared.group,
          });
        }
        visit(field.fields, (value ?? {}) as Record<string, unknown>, path);
        const groupFieldIds = fields.slice(before).map(entry => entry.id);
        if (field.flat !== true && groupFieldIds.length > 0) {
          groups.push({
            id: fieldId,
            label: resolveLabel(field.label),
            fields: groupFieldIds,
            ...(field.collapsed === true ? { collapsed: true as const } : {}),
          });
        }
      } else if (field.kind === "list") {
        const rows = (value as readonly Record<string, unknown>[]) ?? [];
        collections.push({
          id: fieldId,
          label: resolveLabel(field.label),
          display: "disclosures",
          listEdits: {
            operation: edit => ({ kind: "list", path, edit } satisfies SdkOp),
          },
          rows: rows.map(row => {
            const rowId = String(row.id);
            const rowFields: NleInspectorFieldDraft[] = [];
            for (const [itemKey, itemField] of Object.entries(field.item)) {
              if (itemField.kind === "variant") {
                const record = (row[itemKey] ?? {}) as Record<string, unknown>;
                const activeKind = String(record.kind ?? itemField.default);
                rowFields.push({
                  id: `${fieldId}.${rowId}.${itemKey}.kind`,
                  label: resolveLabel(itemField.label),
                  control: "select",
                  value: activeKind,
                  options: Object.entries(itemField.options).map(([variantKey, branch]) => ({
                    value: variantKey,
                    label: resolveLabel(branch.label),
                    ...(branch.icon === undefined ? {} : { icon: branch.icon }),
                  })),
                  ...(itemField.display === undefined ? {} : { display: itemField.display }),
                  operation: next => ({ kind: "list-variant", path, rowId, field: itemKey, variant: String(next) } satisfies SdkOp),
                });
                const branch = itemField.options[activeKind];
                if (branch?.fields !== undefined) {
                  for (const [branchKey, branchField] of Object.entries(branch.fields)) {
                    const projected = projectLeafField(
                      `${fieldId}.${rowId}.${itemKey}.${branchKey}`,
                      branchField,
                      record[branchKey],
                      path,
                      resolveLabel,
                      { rowId, fieldKey: itemKey, branchField: branchKey },
                      `${fieldId}.${rowId}.${itemKey}.${branchKey}`,
                    );
                    rowFields.push(...projected.fields);
                  }
                }
              } else {
                const projected = projectLeafField(
                  `${fieldId}.${rowId}.${itemKey}`,
                  itemField,
                  row[itemKey],
                  path,
                  resolveLabel,
                  { rowId, fieldKey: itemKey },
                  `${fieldId}.${rowId}.${itemKey}`,
                );
                rowFields.push(...projected.fields);
              }
            }
            return { id: rowId, fields: rowFields };
          }),
        });
      } else if (field.kind === "variant") {
        const record = (value ?? {}) as Record<string, unknown>;
        const activeKind = String(record.kind);
        fields.push({
          id: `${fieldId}.kind`,
          label: resolveLabel(field.label),
          control: "select",
          value: activeKind,
          options: Object.entries(field.options).map(([variantKey, branch]) => ({
            value: variantKey,
            label: resolveLabel(branch.label),
            ...(branch.icon === undefined ? {} : { icon: branch.icon }),
          })),
          ...(field.display === undefined ? {} : { display: field.display }),
          operation: next => ({ kind: "variant", path, variant: String(next) } satisfies SdkOp),
        });
        const branch = field.options[activeKind];
        if (branch?.fields !== undefined) {
          for (const [branchKey, branchField] of Object.entries(branch.fields)) {
            const projected = projectLeafField(
              `${fieldId}.${branchKey}`,
              branchField,
              record[branchKey],
              [...path, branchKey],
              resolveLabel,
            );
            fields.push(...projected.fields);
            if (projected.pair !== undefined) pairs.push(projected.pair);
          }
        }
      } else {
        const projected = projectLeafField(fieldId, field, value, path, resolveLabel);
        fields.push(...projected.fields);
        if (projected.pair !== undefined) pairs.push(projected.pair);
      }
    }
  };

  visit(schema, values, []);
  if (fields.length === 0 && collections.length === 0) return undefined;
  return {
    fields,
    ...(pairs.length === 0 ? {} : { pairs }),
    ...(groups.length === 0 ? {} : { groups }),
    ...(collections.length === 0 ? {} : { collections }),
  };
}

function locateField(schema: SdkSchemaShape, path: readonly string[]): SdkField | undefined {
  let current: SdkSchemaShape = schema;
  for (let i = 0; i < path.length; i += 1) {
    const key = path[i]!;
    const field = current[key];
    if (field === undefined) return undefined;
    if (i === path.length - 1) return field;
    if (field.kind === "group") {
      current = field.fields;
      continue;
    }
    if (field.kind === "variant") {
      // Variant branch field path is [...variantPath, branchFieldKey]
      const branchKey = path[i + 1];
      if (branchKey === undefined) return undefined;
      for (const branch of Object.values(field.options)) {
        if (branch.fields !== undefined && Object.hasOwn(branch.fields, branchKey)) {
          return branch.fields[branchKey];
        }
      }
      return undefined;
    }
    return undefined;
  }
  return undefined;
}

function setAtPath(target: Record<string, unknown>, path: readonly string[], updater: (current: unknown) => unknown): void {
  let cursor = target;
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i]!;
    const next = cursor[key];
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      throw new Error(`SDK parameter path ${path.join(".")} is invalid.`);
    }
    cursor = next as Record<string, unknown>;
  }
  const leafKey = path[path.length - 1]!;
  cursor[leafKey] = updater(cursor[leafKey]);
}

export function applySchemaOperation<S extends SdkSchemaShape>(
  schema: S,
  raw: Readonly<Record<string, unknown>>,
  operation: unknown,
): Readonly<Record<string, unknown>> {
  if (operation === null || typeof operation !== "object" || !("kind" in operation) || !("path" in operation)) {
    throw new Error("SDK parameter edit operation is invalid.");
  }
  const op = operation as SdkOp;
  const next = structuredClone(readSchemaValues(schema, raw)) as Record<string, unknown>;
  const field = locateField(schema, op.path);
  if (field === undefined) throw new Error(`Unknown SDK parameter path ${op.path.join(".")}.`);
  if (field.kind === "picture" || field.kind === "asset") {
    throw new Error(`Cannot edit ${field.kind} input "${op.path.join(".")}" through parameter operations.`);
  }

  switch (op.kind) {
    case "set":
      if (field.kind === "group" || field.kind === "list" || field.kind === "variant") {
        throw new Error(`Cannot assign scalar value to ${op.path.join(".")}.`);
      }
      setAtPath(next, op.path, () => readLeafValue(field, op.value));
      return readSchemaValues(schema, next) as Record<string, unknown>;
    case "text":
      if (field.kind !== "multiline") throw new Error(`Text edit requires multiline field at ${op.path.join(".")}.`);
      setAtPath(next, op.path, current => applyTextReplacements(String(current ?? ""), op.edit));
      return readSchemaValues(schema, next) as Record<string, unknown>;
    case "vec2":
      if (field.kind !== "vec2") throw new Error(`Vec2 edit requires vec2 field at ${op.path.join(".")}.`);
      setAtPath(next, op.path, current => {
        const tuple = Array.isArray(current) && current.length === 2 ? [...current] : [...field.default];
        tuple[op.index] = clampNumber(op.value, field);
        return tuple;
      });
      return readSchemaValues(schema, next) as Record<string, unknown>;
    case "variant":
      if (field.kind !== "variant" || !Object.hasOwn(field.options, op.variant)) {
        throw new Error(`Unknown variant ${op.variant} at ${op.path.join(".")}.`);
      }
      setAtPath(next, op.path, current => {
        const prev = current !== null && typeof current === "object" && !Array.isArray(current)
          ? current as Record<string, unknown>
          : {};
        const branch = field.options[op.variant]!;
        return { kind: op.variant, ...readLeafRecord(branch.fields ?? {}, prev) };
      });
      return readSchemaValues(schema, next) as Record<string, unknown>;
    case "list": {
      if (field.kind !== "list") throw new Error(`List edit requires list field at ${op.path.join(".")}.`);
      const listEdit = op.edit;
      setAtPath(next, op.path, current => {
        const rows = Array.isArray(current) ? [...(current as Record<string, unknown>[])] : [];
        const minItems = Math.max(field.minItems ?? 1, 1);
        if (listEdit.kind === "append") {
          rows.push({ id: nextRowId(rows), ...readListItemRecord(field.item, {}) });
        } else if (listEdit.kind === "remove") {
          if (rows.length <= minItems) return rows;
          const idx = rows.findIndex(row => row.id === listEdit.row);
          if (idx >= 0) rows.splice(idx, 1);
        } else if (listEdit.kind === "move") {
          const from = rows.findIndex(row => row.id === listEdit.row);
          if (from >= 0) {
            const [moved] = rows.splice(from, 1);
            if (listEdit.before === null) rows.push(moved!);
            else {
              const target = rows.findIndex(row => row.id === listEdit.before);
              if (target >= 0) rows.splice(target, 0, moved!);
              else rows.push(moved!);
            }
          }
        }
        return rows;
      });
      return readSchemaValues(schema, next) as Record<string, unknown>;
    }
    case "list-set":
    case "list-text":
    case "list-vec2": {
      if (field.kind !== "list") throw new Error(`List row edit requires list field at ${op.path.join(".")}.`);
      const itemField = field.item[op.field];
      if (itemField === undefined || itemField.kind === "variant" || itemField.kind === "asset") throw new Error(`Unknown list row field ${op.field}.`);
      setAtPath(next, op.path, current => {
        const rows = Array.isArray(current) ? [...(current as Record<string, unknown>[])] : [];
        return rows.map(row => {
          if (row.id !== op.rowId) return row;
          if (op.kind === "list-set") {
            return { ...row, [op.field]: readLeafValue(itemField, op.value) };
          }
          if (op.kind === "list-text") {
            return { ...row, [op.field]: applyTextReplacements(String(row[op.field] ?? ""), op.edit) };
          }
          if (itemField.kind !== "vec2") throw new Error(`List row vec2 edit requires vec2 field at ${op.field}.`);
          const tuple = Array.isArray(row[op.field]) && (row[op.field] as unknown[]).length === 2
            ? [...(row[op.field] as number[])]
            : [...itemField.default];
          tuple[op.index] = clampNumber(op.value, itemField);
          return { ...row, [op.field]: tuple };
        });
      });
      return readSchemaValues(schema, next) as Record<string, unknown>;
    }
    case "list-variant": {
      if (field.kind !== "list") throw new Error(`List variant edit requires list field at ${op.path.join(".")}.`);
      const itemField = field.item[op.field];
      if (itemField?.kind !== "variant" || !Object.hasOwn(itemField.options, op.variant)) {
        throw new Error(`Unknown list row variant ${op.variant} at ${op.field}.`);
      }
      const branch = itemField.options[op.variant]!;
      setAtPath(next, op.path, current => {
        const rows = Array.isArray(current) ? [...(current as Record<string, unknown>[])] : [];
        return rows.map(row => {
          if (row.id !== op.rowId) return row;
          const prev = row[op.field] !== null && typeof row[op.field] === "object" && !Array.isArray(row[op.field])
            ? row[op.field] as Record<string, unknown>
            : {};
          return { ...row, [op.field]: { kind: op.variant, ...readLeafRecord(branch.fields ?? {}, prev) } };
        });
      });
      return readSchemaValues(schema, next) as Record<string, unknown>;
    }
    case "list-variant-set":
    case "list-variant-text":
    case "list-variant-vec2": {
      if (field.kind !== "list") throw new Error(`List variant field edit requires list field at ${op.path.join(".")}.`);
      const itemField = field.item[op.field];
      if (itemField?.kind !== "variant") throw new Error(`List variant field edit requires variant field at ${op.field}.`);
      setAtPath(next, op.path, current => {
        const rows = Array.isArray(current) ? [...(current as Record<string, unknown>[])] : [];
        return rows.map(row => {
          if (row.id !== op.rowId) return row;
          const prev = row[op.field] !== null && typeof row[op.field] === "object" && !Array.isArray(row[op.field])
            ? row[op.field] as Record<string, unknown>
            : { kind: itemField.default };
          const activeKind = typeof prev.kind === "string" && Object.hasOwn(itemField.options, prev.kind)
            ? prev.kind
            : itemField.default;
          const branchField = itemField.options[activeKind]?.fields?.[op.branchField];
          if (branchField === undefined || branchField.kind === "asset") throw new Error(`Unknown variant branch field ${op.branchField}.`);
          if (op.kind === "list-variant-set") {
            return { ...row, [op.field]: { ...prev, [op.branchField]: readLeafValue(branchField, op.value) } };
          }
          if (op.kind === "list-variant-text") {
            return { ...row, [op.field]: { ...prev, [op.branchField]: applyTextReplacements(String(prev[op.branchField] ?? ""), op.edit) } };
          }
          if (branchField.kind !== "vec2") throw new Error(`List variant vec2 edit requires vec2 field ${op.branchField}.`);
          const tuple = Array.isArray(prev[op.branchField]) && (prev[op.branchField] as unknown[]).length === 2
            ? [...(prev[op.branchField] as number[])]
            : [...branchField.default];
          tuple[op.index] = clampNumber(op.value, branchField);
          return { ...row, [op.field]: { ...prev, [op.branchField]: tuple } };
        });
      });
      return readSchemaValues(schema, next) as Record<string, unknown>;
    }
  }
}

export function extractSchemaAssetSlots<S extends SdkSchemaShape>(
  schema: S,
  raw: Readonly<Record<string, unknown>>,
): readonly string[] {
  return resolvedAssetSlots(schema, readSchemaValues(schema, raw));
}

function resolvedAssetSlots(schema: SdkSchemaShape, values: Record<string, unknown>): readonly string[] {
  const slots: string[] = [];

  const visit = (shape: SdkSchemaShape, data: Record<string, unknown>, prefix: readonly string[]) => {
    for (const [key, field] of Object.entries(shape)) {
      if (field.kind === "picture") continue;
      const path = [...prefix, key];
      const value = data[key];
      if (field.kind === "group") {
        visit(field.fields, (value ?? {}) as Record<string, unknown>, path);
      } else if (field.kind === "asset" || field.kind === "font") {
        slots.push(path.join("."));
      } else if (field.kind === "variant") {
        const record = (value ?? {}) as Record<string, unknown>;
        const branch = field.options[String(record.kind)];
        if (branch?.fields !== undefined) {
          for (const [branchKey, branchField] of Object.entries(branch.fields)) {
            if (branchField.kind === "asset" || branchField.kind === "font") {
              slots.push([...path, branchKey].join("."));
            }
          }
        }
      } else if (field.kind === "list") {
        const rows = (value as readonly Record<string, unknown>[]) ?? [];
        for (const row of rows) {
          const rowId = String(row.id);
          for (const [itemKey, itemField] of Object.entries(field.item)) {
            if (itemField.kind === "asset" || itemField.kind === "font") {
              slots.push(`${path.join(".")}.${rowId}.${itemKey}`);
            } else if (itemField.kind === "variant") {
              const record = (row[itemKey] ?? {}) as Record<string, unknown>;
              const branch = itemField.options[String(record.kind)];
              if (branch?.fields !== undefined) {
                for (const [branchKey, branchField] of Object.entries(branch.fields)) {
                  if (branchField.kind === "asset" || branchField.kind === "font") {
                    slots.push(`${path.join(".")}.${rowId}.${itemKey}.${branchKey}`);
                  }
                }
              }
            }
          }
        }
      }
    }
  };

  visit(schema, values, []);
  return slots;
}
