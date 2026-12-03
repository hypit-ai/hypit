import type { JsonValue, PublicationResource } from "./index.js";

export type CapabilityOutput<Value extends JsonValue = JsonValue> = {
  readonly type: string;
  readonly media?: "image" | "video" | "audio";
  read(value: unknown, resources: Readonly<Record<string, PublicationResource>>): Value;
};

export type ResourceMetadata = { readonly mediaType: string; readonly size?: number };
export type InvocationInputs = Readonly<Record<string, ResourceMetadata>>;

/** Declarative condition evaluated against resolved scalar input values. */
export type FieldCondition = {
  readonly field: string;
  readonly equals?: JsonValue;
  readonly in?: readonly JsonValue[];
};

/** Conditional constraint/default override applied when its condition holds. */
export type FieldOverride = {
  readonly when: FieldCondition;
  readonly choices?: readonly string[];
  readonly numberChoices?: readonly number[];
  readonly range?: readonly [min: number, max: number];
  readonly step?: number;
  readonly default?: JsonValue;
  readonly required?: boolean;
};

export type ModelField = {
  readonly name: string;
  readonly kind: "text" | "number" | "boolean" | "choice" | "color" | "resource" | "resources";
  readonly choices?: readonly string[];
  readonly numberChoices?: readonly number[];
  readonly choiceLabels?: Readonly<Record<string, string>>;
  readonly range?: readonly [min: number, max: number];
  readonly step?: number;
  readonly unit?: string;
  readonly default?: JsonValue;
  readonly required?: boolean;
  readonly media?: "image" | "video" | "audio";
  readonly maxItems?: number;
  readonly when?: FieldCondition;
  readonly disabledWhen?: FieldCondition;
  readonly overrides?: readonly FieldOverride[];
};

export type EffectiveModelField<Field extends ModelField = ModelField> = Omit<Field, "when" | "disabledWhen" | "overrides"> & {
  readonly disabled?: boolean;
};

function sameJsonValue(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

export function matchesFieldCondition(
  condition: FieldCondition,
  values: Readonly<Record<string, JsonValue | undefined>>,
): boolean {
  const actual = Object.hasOwn(values, condition.field) ? values[condition.field] : undefined;
  if (condition.equals !== undefined && !sameJsonValue(actual, condition.equals)) return false;
  if (condition.in !== undefined && !condition.in.some(candidate => sameJsonValue(actual, candidate))) return false;
  return condition.equals !== undefined || condition.in !== undefined;
}

/**
 * Evaluates a model's declarative field schema against current literal input values.
 * Resolves defaults first, applies conditional overrides, filters inactive fields (`when`),
 * and marks conditionally disabled fields (`disabledWhen`).
 */
export function evaluateModelFields<Field extends ModelField>(
  authoring: readonly Field[] | undefined,
  inputs: Readonly<Record<string, JsonValue | undefined>>,
): readonly EffectiveModelField<Field>[] {
  if (!authoring || authoring.length === 0) return [];
  const resolved: Record<string, JsonValue | undefined> = {};
  for (const field of authoring) {
    if (Object.hasOwn(inputs, field.name) && inputs[field.name] !== undefined) {
      resolved[field.name] = inputs[field.name];
    } else if (field.default !== undefined) {
      resolved[field.name] = field.default;
    }
  }
  const active: EffectiveModelField<Field>[] = [];
  for (const field of authoring) {
    if (field.when !== undefined && !matchesFieldCondition(field.when, resolved)) continue;
    const { when: _when, disabledWhen, overrides, ...base } = field;
    let effective = base as Omit<Field, "when" | "disabledWhen" | "overrides">;
    if (overrides !== undefined) {
      for (const override of overrides) {
        if (!matchesFieldCondition(override.when, resolved)) continue;
        const { when: _overrideWhen, ...patch } = override;
        const { default: _prevDefault, ...withoutDefault } = effective;
        effective = { ...withoutDefault, ...patch } as Omit<Field, "when" | "disabledWhen" | "overrides">;
      }
    }
    if (effective.kind === "choice" && effective.choices?.length === 0) continue;
    const disabled = disabledWhen !== undefined && matchesFieldCondition(disabledWhen, resolved);
    active.push(disabled ? { ...effective, disabled: true } : effective);
  }
  return active;
}

/** A model owns portable request values and the meaning of each named input and output. */
export type Capability<Request extends JsonValue = JsonValue> = {
  readonly id: string;
  readonly title: string;
  readonly authoring?: readonly ModelField[];
  readRequest(value: unknown): Request;
  checkInputs?(request: Request, inputs: InvocationInputs): void;
  readonly outputs: Readonly<Record<string, CapabilityOutput>>;
};

export * from "./model-media.js";
