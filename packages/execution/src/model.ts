import type { JsonValue, PublicationResource } from "./index.js";
import type { CapabilityDescriptor } from "./descriptor.js";
import type { CapabilityProtocol, MediaKind } from "./protocol.js";

export type CapabilityOutput<Value extends JsonValue = JsonValue> = {
  readonly type: string;
  readonly media?: MediaKind;
  read(value: unknown, resources: Readonly<Record<string, PublicationResource>>): Value;
};

export type ResourceMetadata = { readonly mediaType: string; readonly size?: number };
export type InvocationInputs = Readonly<Record<string, ResourceMetadata>>;

/** Declarative condition evaluated against resolved scalar input values. */
export type FieldCondition = {
  readonly field: string;
  readonly equals?: JsonValue;
  readonly in?: readonly JsonValue[];
  /** Additional conditions that must also hold (logical AND). */
  readonly and?: readonly FieldCondition[];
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

/** Standard semantic role for media inputs used when adapting bindings across modes or models. */
export type ModelMediaRole = "reference" | "frame" | "mask" | "source";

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
  readonly media?: MediaKind;
  readonly role?: ModelMediaRole;
  readonly maxItems?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly mediaTypes?: readonly string[];
  readonly maxBytes?: number;
  readonly when?: FieldCondition;
  readonly disabledWhen?: FieldCondition;
  readonly overrides?: readonly FieldOverride[];
};

/**
 * One live limit reported for a model field. Restrictions only narrow what the model descriptor allows:
 * they intersect choices and ranges, lower list sizes, or withdraw an optional field.
 */
export type FieldRestriction = {
  readonly field: string;
  readonly when?: FieldCondition;
  readonly unavailable?: true;
  readonly choices?: readonly string[];
  readonly numberChoices?: readonly number[];
  readonly range?: readonly [min: number, max: number];
  readonly maxItems?: number;
};

export type EffectiveModelField<Field extends ModelField = ModelField> = Omit<Field, "when" | "disabledWhen" | "overrides"> & {
  readonly disabled?: boolean;
};

function sameJsonValue(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

export function conditionFields(condition: FieldCondition): readonly string[] {
  const fields = new Set<string>();
  const visit = (node: FieldCondition) => {
    fields.add(node.field);
    if (node.and !== undefined) {
      for (const child of node.and) visit(child);
    }
  };
  visit(condition);
  return [...fields];
}

export function matchesFieldCondition(
  condition: FieldCondition,
  values: Readonly<Record<string, JsonValue | undefined>>,
): boolean {
  const actual = Object.hasOwn(values, condition.field) ? values[condition.field] : undefined;
  if (condition.equals !== undefined && !sameJsonValue(actual, condition.equals)) return false;
  if (condition.in !== undefined && !condition.in.some(candidate => sameJsonValue(actual, candidate))) return false;
  if (condition.equals === undefined && condition.in === undefined) return false;
  if (condition.and !== undefined && !condition.and.every(child => matchesFieldCondition(child, values))) return false;
  return true;
}

type Narrowable = {
  readonly kind: ModelField["kind"];
  readonly choices?: readonly string[];
  readonly numberChoices?: readonly number[];
  readonly range?: readonly [min: number, max: number];
  readonly step?: number;
  readonly maxItems?: number;
  readonly default?: JsonValue;
};

/** Apply one restriction to a field; `undefined` means the field is withdrawn. */
function narrow<Field extends Narrowable>(field: Field, restriction: FieldRestriction): Field | undefined {
  if (restriction.unavailable) return undefined;
  let next: Field = field;
  if (restriction.choices !== undefined && next.choices !== undefined) {
    const allowed = new Set(restriction.choices.map(value => value.toLowerCase()));
    next = { ...next, choices: next.choices.filter(value => allowed.has(value.toLowerCase())) };
  }
  if (restriction.numberChoices !== undefined) {
    const allowed = new Set(restriction.numberChoices);
    if (next.numberChoices !== undefined) {
      next = { ...next, numberChoices: next.numberChoices.filter(value => allowed.has(value)) };
    } else if (next.kind === "number") {
      const bounded = next.range === undefined
        ? [...restriction.numberChoices]
        : restriction.numberChoices.filter(value => value >= next.range![0] && value <= next.range![1]);
      next = { ...next, numberChoices: bounded };
    }
  }
  if (restriction.range !== undefined) {
    const [min, max] = restriction.range;
    if (next.numberChoices !== undefined) {
      next = { ...next, numberChoices: next.numberChoices.filter(value => value >= min && value <= max) };
    }
    if (next.range !== undefined) {
      next = { ...next, range: [Math.max(next.range[0], min), Math.min(next.range[1], max)] };
    } else if (next.kind === "number" && next.numberChoices === undefined) {
      next = { ...next, range: [min, max] };
    }
  }
  if (restriction.maxItems !== undefined) {
    if (restriction.maxItems < 1) return undefined;
    next = { ...next, maxItems: Math.min(next.maxItems ?? restriction.maxItems, restriction.maxItems) };
  }
  if (next.choices?.length === 0 || next.numberChoices?.length === 0
    || next.range !== undefined && next.range[0] > next.range[1]) return undefined;
  if (next.default !== undefined) {
    if (next.choices !== undefined && !next.choices.includes(next.default as string)) next = { ...next, default: next.choices[0] };
    if (next.numberChoices !== undefined && !next.numberChoices.includes(next.default as number)) {
      next = { ...next, default: next.numberChoices[0] };
    }
    if (next.range !== undefined && next.numberChoices === undefined && typeof next.default === "number") {
      const [min, max] = next.range;
      if (next.default < min || next.default > max) {
        let clamped = Math.min(max, Math.max(min, next.default));
        const whole = next.step === undefined || Number.isInteger(next.step);
        if (whole && !Number.isInteger(clamped)) {
          const rounded = next.default < min ? Math.ceil(min) : Math.floor(max);
          if (rounded >= min && rounded <= max) clamped = rounded;
        }
        next = { ...next, default: clamped };
      }
    }
  }
  return next;
}

/**
 * Evaluates a model's declarative field schema against current literal input values.
 * Resolves defaults first, applies conditional overrides and live backend restrictions,
 * filters inactive fields (`when`) and marks conditionally disabled fields (`disabledWhen`).
 */
export function evaluateModelFields<Field extends ModelField>(
  authoring: readonly Field[] | undefined,
  inputs: Readonly<Record<string, JsonValue | undefined>>,
  restrictions: readonly FieldRestriction[] = [],
): readonly EffectiveModelField<Field>[] {
  if (!authoring || authoring.length === 0) return [];
  const unconditional = (name: string) => restrictions.filter(item => item.field === name && item.when === undefined);
  const evaluateField = (
    field: Field,
    resolved: Readonly<Record<string, JsonValue | undefined>>,
  ): Omit<Field, "when" | "disabledWhen" | "overrides"> | undefined => {
    if (field.when !== undefined && !matchesFieldCondition(field.when, resolved)) return undefined;
    const { when: _when, disabledWhen: _disabledWhen, overrides, ...base } = field;
    let effective: Omit<Field, "when" | "disabledWhen" | "overrides"> | undefined = base;
    if (overrides !== undefined) {
      for (const override of overrides) {
        if (!matchesFieldCondition(override.when, resolved)) continue;
        const { when: _overrideWhen, ...patch } = override;
        const { default: _prevDefault, ...withoutDefault } = effective!;
        effective = { ...withoutDefault, ...patch } as Omit<Field, "when" | "disabledWhen" | "overrides">;
      }
    }
    for (const restriction of restrictions) {
      if (effective === undefined) break;
      if (restriction.field !== field.name || restriction.when !== undefined && !matchesFieldCondition(restriction.when, resolved)) continue;
      effective = narrow(effective as Narrowable, restriction) as typeof effective;
    }
    if (effective === undefined
      || effective.kind === "choice" && effective.choices?.length === 0
      || effective.kind === "number" && effective.numberChoices?.length === 0) return undefined;
    return effective;
  };

  const resolved: Record<string, JsonValue | undefined> = {};
  const explicit = new Set<string>();
  for (const field of authoring) {
    if (Object.hasOwn(inputs, field.name) && inputs[field.name] !== undefined) {
      resolved[field.name] = inputs[field.name];
      explicit.add(field.name);
      continue;
    }
    let base: Field | undefined = field;
    for (const restriction of unconditional(field.name)) base = base && narrow(base as Narrowable, restriction) as Field | undefined;
    if (base?.default !== undefined) resolved[field.name] = base.default;
  }

  // Converge conditional override defaults and inactive fields across multi-hop dependencies.
  for (let pass = 0; pass < authoring.length; pass += 1) {
    let changed = false;
    for (const field of authoring) {
      if (explicit.has(field.name)) continue;
      const nextDefault = evaluateField(field, resolved)?.default;
      if (!sameJsonValue(resolved[field.name], nextDefault)) {
        resolved[field.name] = nextDefault;
        changed = true;
      }
    }
    if (!changed) break;
  }

  const active: EffectiveModelField<Field>[] = [];
  for (const field of authoring) {
    const effective = evaluateField(field, resolved);
    if (effective === undefined) continue;
    const disabled = field.disabledWhen !== undefined && matchesFieldCondition(field.disabledWhen, resolved);
    active.push(disabled ? { ...effective, disabled: true } : effective);
  }
  return active;
}

/** A model compiled from its Capability Descriptor: portable request values and typed outputs. */
export type Capability<Request extends JsonValue = JsonValue> = {
  readonly id: string;
  readonly title: string;
  readonly descriptor: CapabilityDescriptor;
  readonly protocol: CapabilityProtocol;
  readonly authoring: readonly ModelField[];
  readRequest(value: unknown): Request;
  checkInputs(request: Request, inputs: InvocationInputs): void;
  readonly outputs: Readonly<Record<string, CapabilityOutput>>;
};

export * from "./model-media.js";
export * from "./protocol.js";
export * from "./descriptor.js";
