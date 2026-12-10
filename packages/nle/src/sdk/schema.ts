import { resolveLocalizedLabel, type LocalizedLabel } from "@hypit/project";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  assertNlePath,
  formatNlePathString,
  nleAnimatedTrackType,
  normalizeNlePath,
  parseNlePathString,
  type CompiledNleAnimatedTrack,
  type NleAnimatedPath,
  type NleAnimatedTrack,
  type NleAnimatedValue,
  type NleAnimationMap,
} from "../animated.js";
import type {
  NleComponentMediaInput,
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
  readonly default: readonly string[];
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
  readonly default: string;
  readonly kinds?: readonly NleInspectorAssetKind[];
  readonly mediaSlot?: boolean;
  readonly required?: boolean;
  readonly picture?: "any" | "constant" | "signal";
  readonly audio?: true;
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

export type SdkGroupField<Fields extends SdkSchemaShape = SdkSchemaShape> = {
  readonly kind: "group";
  readonly label: LocalizedLabel;
  readonly collapsed?: true;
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
  F extends SdkAssetField ? string :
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
  readonly [K in keyof R]: InferFieldValue<R[K]>;
};

type InferListItemRecord<R extends Record<string, SdkListItemField>> = {
  readonly [K in keyof R]: InferFieldValue<R[K]>;
};

export type InferSchema<S extends SdkSchemaShape> = {
  readonly [K in keyof S]: InferFieldValue<S[K]>;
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
  font(options: { readonly label: LocalizedLabel; readonly default?: readonly string[] }): SdkFontField {
    return { kind: "font", label: options.label, default: options.default ?? ["sans-serif"] };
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
  asset(options: {
    readonly label: LocalizedLabel;
    readonly default?: string;
    readonly kinds?: readonly NleInspectorAssetKind[];
    readonly mediaSlot?: boolean;
    readonly required?: boolean;
    readonly picture?: "any" | "constant" | "signal";
    readonly audio?: true;
  }): SdkAssetField {
    return {
      kind: "asset",
      label: options.label,
      default: options.default ?? "",
      ...(options.kinds === undefined ? {} : { kinds: options.kinds }),
      ...(options.mediaSlot === undefined ? {} : { mediaSlot: options.mediaSlot }),
      ...(options.required === undefined ? {} : { required: options.required }),
      ...(options.picture === undefined ? {} : { picture: options.picture }),
      ...(options.audio === undefined ? {} : { audio: options.audio }),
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
    readonly fields: Fields;
  }): SdkGroupField<Fields> {
    return {
      kind: "group",
      label: options.label,
      ...(options.collapsed === undefined ? {} : { collapsed: options.collapsed }),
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

function clampNumber(value: number, field: { readonly min?: number; readonly max?: number }): number {
  let result = value;
  if (field.min !== undefined && result < field.min) result = field.min;
  if (field.max !== undefined && result > field.max) result = field.max;
  return result;
}

function defaultLeafValue(field: SdkLeafField): unknown {
  switch (field.kind) {
    case "font": return [...field.default];
    case "vec2": return [field.default[0], field.default[1]];
    case "path": return structuredClone(field.default);
    case "time": return structuredClone(field.default);
    case "timeRange": return field.default === null ? null : structuredClone(field.default);
    default: return field.default;
  }
}

function readLeafValue(field: SdkLeafField, raw: unknown): unknown {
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
      return Array.isArray(raw) && raw.every(item => typeof item === "string" && item.trim().length > 0)
        ? [...raw] : [...field.default];
    case "time":
      return raw !== null && typeof raw === "object" && "ticks" in raw && "timeBase" in raw
        ? structuredClone(raw) : structuredClone(field.default);
    case "timeRange":
      if (raw === null) return null;
      return raw !== null && typeof raw === "object" && "start" in raw && "end" in raw
        ? structuredClone(raw) : (field.default === null ? null : structuredClone(field.default));
    case "asset":
      return typeof raw === "string" ? raw : field.default;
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
  if (field === undefined) return undefined;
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
    const isCompiled = track.keyframes.length > 0 && "v" in track.keyframes[0]!;
    const trackType = isCompiled
      ? (track as CompiledNleAnimatedTrack).type
      : nleAnimatedTrackType(track as NleAnimatedTrack);
    const values: readonly NleAnimatedValue[] = isCompiled
      ? (track as CompiledNleAnimatedTrack).keyframes.map(kf => kf.v)
      : (track as NleAnimatedTrack).keyframes.map(kf => kf.value);
    if (field.kind === "number" || (field.kind === "vec2" && component !== undefined)) {
      if (trackType !== "number") {
        throw new Error(`${label} animation "${path}" requires type="number".`);
      }
      for (const value of values as readonly number[]) {
        if (field.min !== undefined && value < field.min) {
          throw new Error(`${label} animation "${path}" value ${value} is below minimum ${field.min}.`);
        }
        if (field.max !== undefined && value > field.max) {
          throw new Error(`${label} animation "${path}" value ${value} exceeds maximum ${field.max}.`);
        }
      }
    } else if (field.kind === "vec2") {
      if (trackType !== "vec2") {
        throw new Error(`${label} animation "${path}" requires type="vec2".`);
      }
      for (const vec of values as readonly (readonly [number, number])[]) {
        for (const coord of vec) {
          if (field.min !== undefined && coord < field.min) {
            throw new Error(`${label} animation "${path}" coordinate ${coord} is below minimum ${field.min}.`);
          }
          if (field.max !== undefined && coord > field.max) {
            throw new Error(`${label} animation "${path}" coordinate ${coord} exceeds maximum ${field.max}.`);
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
      for (const value of values as readonly string[]) {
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
  mediaSlotId?: string,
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
          id, label: fieldLabel, control: "font-stack", value: value as readonly string[],
          fontOperation: sources => setOp([...sources]),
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
      if (field.mediaSlot === true) {
        return {
          fields: [{
            id, label: fieldLabel, control: "media-input", value: "",
            mediaSlot: mediaSlotId ?? path.join("."),
          }],
        };
      }
      return {
        fields: [{
          id, label: fieldLabel, control: "asset-input", value: "",
          assetSlot: mediaSlotId ?? path.join("."),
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

export function projectSchemaForm<S extends SdkSchemaShape>(
  schema: S,
  raw: Readonly<Record<string, unknown>>,
  resolveLabel: SdkLabelResolver = (label) => resolveLocalizedLabel(label, undefined),
): NleInspectorFormDraft | undefined {
  const values = readSchemaValues(schema, raw) as Record<string, unknown>;
  const fields: NleInspectorFieldDraft[] = [];
  const pairs: { readonly label: string; readonly fields: readonly [string, string]; readonly prefixes: readonly [string, string] }[] = [];
  const groups: { readonly id: string; readonly label: string; readonly fields: readonly string[]; readonly collapsed?: true }[] = [];
  const collections: NleInspectorCollectionDraft[] = [];

  const visit = (shape: SdkSchemaShape, data: Record<string, unknown>, prefix: readonly string[]) => {
    for (const [key, field] of Object.entries(shape)) {
      const path = [...prefix, key];
      const fieldId = path.join(".");
      const value = data[key];
      if (field.kind === "group") {
        const before = fields.length;
        visit(field.fields, (value ?? {}) as Record<string, unknown>, path);
        const groupFieldIds = fields.slice(before).map(entry => entry.id);
        if (groupFieldIds.length > 0) {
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
      if (itemField === undefined || itemField.kind === "variant") throw new Error(`Unknown list row field ${op.field}.`);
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
          if (branchField === undefined) throw new Error(`Unknown variant branch field ${op.branchField}.`);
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

export function extractSchemaMediaInputs<S extends SdkSchemaShape>(
  schema: S,
  raw: Readonly<Record<string, unknown>>,
): readonly NleComponentMediaInput[] {
  const values = readSchemaValues(schema, raw) as Record<string, unknown>;
  const inputs: NleComponentMediaInput[] = [];

  const toMediaInput = (slot: string, field: SdkAssetField): NleComponentMediaInput => ({
    slot,
    label: resolveLocalizedLabel(field.label, undefined),
    required: field.required ?? false,
    ...(field.picture === undefined && field.audio === undefined
      ? { picture: "any" as const }
      : {
          ...(field.picture === undefined ? {} : { picture: field.picture }),
          ...(field.audio === true ? { audio: true as const } : {}),
        }),
  });

  const visit = (shape: SdkSchemaShape, data: Record<string, unknown>, prefix: readonly string[]) => {
    for (const [key, field] of Object.entries(shape)) {
      const path = [...prefix, key];
      const value = data[key];
      if (field.kind === "group") {
        visit(field.fields, (value ?? {}) as Record<string, unknown>, path);
      } else if (field.kind === "asset" && field.mediaSlot === true) {
        inputs.push(toMediaInput(path.join("."), field));
      } else if (field.kind === "variant") {
        const record = (value ?? {}) as Record<string, unknown>;
        const branch = field.options[String(record.kind)];
        if (branch?.fields !== undefined) {
          for (const [branchKey, branchField] of Object.entries(branch.fields)) {
            if (branchField.kind === "asset" && branchField.mediaSlot === true) {
              inputs.push(toMediaInput([...path, branchKey].join("."), branchField));
            }
          }
        }
      } else if (field.kind === "list") {
        const rows = (value as readonly Record<string, unknown>[]) ?? [];
        for (const row of rows) {
          const rowId = String(row.id);
          for (const [itemKey, itemField] of Object.entries(field.item)) {
            if (itemField.kind === "asset" && itemField.mediaSlot === true) {
              inputs.push(toMediaInput(`${path.join(".")}.${rowId}.${itemKey}`, itemField));
            } else if (itemField.kind === "variant") {
              const record = (row[itemKey] ?? {}) as Record<string, unknown>;
              const branch = itemField.options[String(record.kind)];
              if (branch?.fields !== undefined) {
                for (const [branchKey, branchField] of Object.entries(branch.fields)) {
                  if (branchField.kind === "asset" && branchField.mediaSlot === true) {
                    inputs.push(toMediaInput(`${path.join(".")}.${rowId}.${itemKey}.${branchKey}`, branchField));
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
  return inputs;
}
