import type { JsonValue } from "./index.js";
import {
  evaluateModelFields, matchesFieldCondition,
  type Capability, type FieldCondition, type FieldRestriction, type InvocationInputs, type ModelField, type ModelMediaRole,
} from "./model.js";
import {
  modelBoolean, modelNumber, modelObject, modelOption, modelText,
  readModelReference, readModelReferences, requireModelInputs, type ModelReference,
} from "./model-media.js";
import { capabilityProtocols, type CapabilityProtocol } from "./protocol.js";

export type CapabilityStatus = "active" | "deprecated" | "retired";

export type CapabilityRequireAnyOfConstraint = {
  readonly fields: readonly string[];
  readonly when?: FieldCondition;
  readonly message?: string;
};

export type CapabilityRequiresOtherConstraint = {
  readonly field: string;
  readonly anyOf: readonly string[];
  readonly message?: string;
};

export type CapabilityMaxSumConstraint = {
  readonly fields: readonly string[];
  readonly limit: number;
  readonly message?: string;
};

export type CapabilityRequiredUnlessPresentConstraint = {
  readonly field: string;
  readonly unlessPresent: string;
  readonly forbidWhenPresent?: boolean;
  readonly message?: string;
};

export type CapabilityConstraints = {
  readonly requireAnyOf?: readonly CapabilityRequireAnyOfConstraint[];
  readonly requiresOther?: readonly CapabilityRequiresOtherConstraint[];
  readonly maxSum?: readonly CapabilityMaxSumConstraint[];
  readonly requiredUnlessPresent?: readonly CapabilityRequiredUnlessPresentConstraint[];
};

/**
 * Declarative description of one model: its identity, the protocol its requests follow and the values it accepts.
 * It names no UI control, layout, account, route or price; authoring surfaces project UI from the fields,
 * and the live HypiHub catalogue states separately what the current account can run.
 */
export type CapabilityDescriptor = {
  readonly id: string;
  readonly title: string;
  readonly protocol: string;
  readonly status: CapabilityStatus;
  readonly authoring: readonly ModelField[];
  readonly constraints?: CapabilityConstraints;
  readonly messages?: Readonly<Record<string, Readonly<Record<string, string>>>>;
};

const validStatuses = new Set<CapabilityStatus>(["active", "deprecated", "retired"]);
const validFieldKinds = new Set<ModelField["kind"]>(["text", "number", "boolean", "choice", "color", "resource", "resources"]);
const validMediaKinds = new Set(["image", "video", "audio"]);
const validRoles = new Set<ModelMediaRole>(["reference", "frame", "mask", "source"]);

function plainObject(value: unknown, subject: string, allowed?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`${subject} must be a plain object.`);
  }
  const obj = value as Record<string, unknown>;
  if (allowed !== undefined) {
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key)) throw new Error(`${subject} has unknown field ${key}.`);
    }
  }
  return obj;
}

function nonEmptyString(value: unknown, subject: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${subject} must be non-empty text.`);
  return value;
}

function readJsonValue(value: unknown, subject: string): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item, i) => readJsonValue(item, `${subject}[${i}]`));
  const obj = plainObject(value, subject);
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, readJsonValue(v, `${subject}.${k}`)]));
}

function readCondition(value: unknown, subject: string): FieldCondition {
  const obj = plainObject(value, subject, ["field", "equals", "in", "and"]);
  const field = nonEmptyString(obj.field, `${subject}.field`);
  const equals = obj.equals === undefined ? undefined : readJsonValue(obj.equals, `${subject}.equals`);
  let list: readonly JsonValue[] | undefined;
  if (obj.in !== undefined) {
    if (!Array.isArray(obj.in)) throw new Error(`${subject}.in must be an array.`);
    list = obj.in.map((item, i) => readJsonValue(item, `${subject}.in[${i}]`));
  }
  let and: readonly FieldCondition[] | undefined;
  if (obj.and !== undefined) {
    if (!Array.isArray(obj.and) || obj.and.length === 0) throw new Error(`${subject}.and must be a non-empty array.`);
    and = obj.and.map((item, i) => readCondition(item, `${subject}.and[${i}]`));
  }
  if (equals === undefined && list === undefined) throw new Error(`${subject} requires equals or in.`);
  return {
    field,
    ...(equals === undefined ? {} : { equals }),
    ...(list === undefined ? {} : { in: list }),
    ...(and === undefined ? {} : { and }),
  };
}

function readStringArray(value: unknown, subject: string): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`${subject} must be an array of strings.`);
  return value.map((item, i) => nonEmptyString(item, `${subject}[${i}]`));
}

function readNumberArray(value: unknown, subject: string): readonly number[] {
  if (!Array.isArray(value)) throw new Error(`${subject} must be an array of numbers.`);
  return value.map((item, i) => {
    if (typeof item !== "number" || !Number.isFinite(item)) throw new Error(`${subject}[${i}] must be a finite number.`);
    return item;
  });
}

function readRange(value: unknown, subject: string): readonly [number, number] {
  if (!Array.isArray(value) || value.length !== 2
    || typeof value[0] !== "number" || !Number.isFinite(value[0])
    || typeof value[1] !== "number" || !Number.isFinite(value[1])
    || value[0] > value[1]) {
    throw new Error(`${subject} must be a [min, max] numeric range.`);
  }
  return [value[0], value[1]];
}

function readField(value: unknown, subject: string): ModelField {
  const obj = plainObject(value, subject, [
    "name", "kind", "choices", "numberChoices", "choiceLabels", "range", "step", "unit",
    "default", "required", "media", "role", "maxItems", "minLength", "maxLength", "mediaTypes", "maxBytes",
    "when", "disabledWhen", "overrides",
  ]);
  const name = nonEmptyString(obj.name, `${subject}.name`);
  const kind = obj.kind as ModelField["kind"];
  if (!validFieldKinds.has(kind)) throw new Error(`${subject}.kind is invalid.`);
  const choices = obj.choices === undefined ? undefined : readStringArray(obj.choices, `${subject}.choices`);
  const numberChoices = obj.numberChoices === undefined ? undefined : readNumberArray(obj.numberChoices, `${subject}.numberChoices`);
  let choiceLabels: Readonly<Record<string, string>> | undefined;
  if (obj.choiceLabels !== undefined) {
    const labels = plainObject(obj.choiceLabels, `${subject}.choiceLabels`);
    choiceLabels = Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, nonEmptyString(v, `${subject}.choiceLabels.${k}`)]));
  }
  const range = obj.range === undefined ? undefined : readRange(obj.range, `${subject}.range`);
  if (obj.step !== undefined && (typeof obj.step !== "number" || !Number.isFinite(obj.step) || obj.step <= 0)) {
    throw new Error(`${subject}.step must be a positive number.`);
  }
  const unit = obj.unit === undefined ? undefined : nonEmptyString(obj.unit, `${subject}.unit`);
  const def = obj.default === undefined ? undefined : readJsonValue(obj.default, `${subject}.default`);
  if (obj.required !== undefined && typeof obj.required !== "boolean") throw new Error(`${subject}.required must be a boolean.`);
  const media = obj.media === undefined ? undefined : (validMediaKinds.has(String(obj.media)) ? obj.media as "image" | "video" | "audio" : (() => { throw new Error(`${subject}.media is invalid.`); })());
  const role = obj.role === undefined ? undefined : (validRoles.has(obj.role as ModelMediaRole) ? obj.role as ModelMediaRole : (() => { throw new Error(`${subject}.role is invalid.`); })());
  if (obj.maxItems !== undefined && (typeof obj.maxItems !== "number" || !Number.isInteger(obj.maxItems) || obj.maxItems < 1)) {
    throw new Error(`${subject}.maxItems must be a positive integer.`);
  }
  if (obj.minLength !== undefined && (typeof obj.minLength !== "number" || !Number.isInteger(obj.minLength) || obj.minLength < 0)) {
    throw new Error(`${subject}.minLength must be a non-negative integer.`);
  }
  if (obj.maxLength !== undefined && (typeof obj.maxLength !== "number" || !Number.isInteger(obj.maxLength) || obj.maxLength < 1)) {
    throw new Error(`${subject}.maxLength must be a positive integer.`);
  }
  const mediaTypes = obj.mediaTypes === undefined ? undefined : readStringArray(obj.mediaTypes, `${subject}.mediaTypes`);
  if (obj.maxBytes !== undefined && (typeof obj.maxBytes !== "number" || !Number.isInteger(obj.maxBytes) || obj.maxBytes < 1)) {
    throw new Error(`${subject}.maxBytes must be a positive integer.`);
  }
  const when = obj.when === undefined ? undefined : readCondition(obj.when, `${subject}.when`);
  const disabledWhen = obj.disabledWhen === undefined ? undefined : readCondition(obj.disabledWhen, `${subject}.disabledWhen`);
  const overrides = obj.overrides === undefined ? undefined : (() => {
    if (!Array.isArray(obj.overrides)) throw new Error(`${subject}.overrides must be an array.`);
    return obj.overrides.map((item, i) => {
      const ov = plainObject(item, `${subject}.overrides[${i}]`, ["when", "choices", "numberChoices", "range", "step", "default", "required"]);
      return {
        when: readCondition(ov.when, `${subject}.overrides[${i}].when`),
        ...(ov.choices === undefined ? {} : { choices: readStringArray(ov.choices, `${subject}.overrides[${i}].choices`) }),
        ...(ov.numberChoices === undefined ? {} : { numberChoices: readNumberArray(ov.numberChoices, `${subject}.overrides[${i}].numberChoices`) }),
        ...(ov.range === undefined ? {} : { range: readRange(ov.range, `${subject}.overrides[${i}].range`) }),
        ...(ov.step === undefined ? {} : { step: typeof ov.step === "number" && Number.isFinite(ov.step) && ov.step > 0 ? ov.step : (() => { throw new Error("Invalid override step."); })() }),
        ...(ov.default === undefined ? {} : { default: readJsonValue(ov.default, `${subject}.overrides[${i}].default`) }),
        ...(ov.required === undefined ? {} : { required: typeof ov.required === "boolean" ? ov.required : (() => { throw new Error("Invalid override required."); })() }),
      };
    });
  })();
  return {
    name,
    kind,
    ...(choices === undefined ? {} : { choices }),
    ...(numberChoices === undefined ? {} : { numberChoices }),
    ...(choiceLabels === undefined ? {} : { choiceLabels }),
    ...(range === undefined ? {} : { range }),
    ...(obj.step === undefined ? {} : { step: obj.step as number }),
    ...(unit === undefined ? {} : { unit }),
    ...(def === undefined ? {} : { default: def }),
    ...(obj.required === undefined ? {} : { required: obj.required as boolean }),
    ...(media === undefined ? {} : { media }),
    ...(role === undefined ? {} : { role }),
    ...(obj.maxItems === undefined ? {} : { maxItems: obj.maxItems as number }),
    ...(obj.minLength === undefined ? {} : { minLength: obj.minLength as number }),
    ...(obj.maxLength === undefined ? {} : { maxLength: obj.maxLength as number }),
    ...(mediaTypes === undefined ? {} : { mediaTypes }),
    ...(obj.maxBytes === undefined ? {} : { maxBytes: obj.maxBytes as number }),
    ...(when === undefined ? {} : { when }),
    ...(disabledWhen === undefined ? {} : { disabledWhen }),
    ...(overrides === undefined ? {} : { overrides }),
  };
}

function readConstraints(value: unknown, subject: string): CapabilityConstraints {
  const obj = plainObject(value, subject, ["requireAnyOf", "requiresOther", "maxSum", "requiredUnlessPresent"]);
  const requireAnyOf = obj.requireAnyOf === undefined ? undefined : (() => {
    if (!Array.isArray(obj.requireAnyOf)) throw new Error(`${subject}.requireAnyOf must be an array.`);
    return obj.requireAnyOf.map((item, i) => {
      const r = plainObject(item, `${subject}.requireAnyOf[${i}]`, ["fields", "when", "message"]);
      return {
        fields: readStringArray(r.fields, `${subject}.requireAnyOf[${i}].fields`),
        ...(r.when === undefined ? {} : { when: readCondition(r.when, `${subject}.requireAnyOf[${i}].when`) }),
        ...(r.message === undefined ? {} : { message: nonEmptyString(r.message, `${subject}.requireAnyOf[${i}].message`) }),
      };
    });
  })();
  const requiresOther = obj.requiresOther === undefined ? undefined : (() => {
    if (!Array.isArray(obj.requiresOther)) throw new Error(`${subject}.requiresOther must be an array.`);
    return obj.requiresOther.map((item, i) => {
      const r = plainObject(item, `${subject}.requiresOther[${i}]`, ["field", "anyOf", "message"]);
      return {
        field: nonEmptyString(r.field, `${subject}.requiresOther[${i}].field`),
        anyOf: readStringArray(r.anyOf, `${subject}.requiresOther[${i}].anyOf`),
        ...(r.message === undefined ? {} : { message: nonEmptyString(r.message, `${subject}.requiresOther[${i}].message`) }),
      };
    });
  })();
  const maxSum = obj.maxSum === undefined ? undefined : (() => {
    if (!Array.isArray(obj.maxSum)) throw new Error(`${subject}.maxSum must be an array.`);
    return obj.maxSum.map((item, i) => {
      const r = plainObject(item, `${subject}.maxSum[${i}]`, ["fields", "limit", "message"]);
      if (typeof r.limit !== "number" || !Number.isInteger(r.limit) || r.limit < 1) {
        throw new Error(`${subject}.maxSum[${i}].limit must be a positive integer.`);
      }
      return {
        fields: readStringArray(r.fields, `${subject}.maxSum[${i}].fields`),
        limit: r.limit,
        ...(r.message === undefined ? {} : { message: nonEmptyString(r.message, `${subject}.maxSum[${i}].message`) }),
      };
    });
  })();
  const requiredUnlessPresent = obj.requiredUnlessPresent === undefined ? undefined : (() => {
    if (!Array.isArray(obj.requiredUnlessPresent)) throw new Error(`${subject}.requiredUnlessPresent must be an array.`);
    return obj.requiredUnlessPresent.map((item, i) => {
      const r = plainObject(item, `${subject}.requiredUnlessPresent[${i}]`, ["field", "unlessPresent", "forbidWhenPresent", "message"]);
      if (r.forbidWhenPresent !== undefined && typeof r.forbidWhenPresent !== "boolean") {
        throw new Error(`${subject}.requiredUnlessPresent[${i}].forbidWhenPresent must be a boolean.`);
      }
      return {
        field: nonEmptyString(r.field, `${subject}.requiredUnlessPresent[${i}].field`),
        unlessPresent: nonEmptyString(r.unlessPresent, `${subject}.requiredUnlessPresent[${i}].unlessPresent`),
        ...(r.forbidWhenPresent === undefined ? {} : { forbidWhenPresent: r.forbidWhenPresent }),
        ...(r.message === undefined ? {} : { message: nonEmptyString(r.message, `${subject}.requiredUnlessPresent[${i}].message`) }),
      };
    });
  })();
  return {
    ...(requireAnyOf === undefined ? {} : { requireAnyOf }),
    ...(requiresOther === undefined ? {} : { requiresOther }),
    ...(maxSum === undefined ? {} : { maxSum }),
    ...(requiredUnlessPresent === undefined ? {} : { requiredUnlessPresent }),
  };
}

/** A Catalog model id: `vendor/model`. */
export function isCapabilityId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/u.test(value);
}

export function readCapabilityDescriptor(value: unknown): CapabilityDescriptor {
  const obj = plainObject(value, "Capability Descriptor", [
    "id", "title", "protocol", "status", "authoring", "constraints", "messages",
  ]);
  const id = nonEmptyString(obj.id, "Capability Descriptor id");
  if (!isCapabilityId(id)) {
    throw new Error(`Capability Descriptor id "${id}" must be a vendor/model identifier.`);
  }
  const subject = `Capability Descriptor ${id}`;
  const title = nonEmptyString(obj.title, `${subject} title`);
  const protocolId = nonEmptyString(obj.protocol, `${subject} protocol`);
  const protocol = Object.hasOwn(capabilityProtocols, protocolId) ? capabilityProtocols[protocolId]! : undefined;
  if (protocol === undefined) throw new Error(`${subject} uses protocol ${protocolId}, which this Hypit release does not implement.`);
  const status = obj.status as CapabilityStatus;
  if (!validStatuses.has(status)) throw new Error(`${subject} status must be active, deprecated or retired.`);
  if (!Array.isArray(obj.authoring)) throw new Error(`${subject} authoring must be an array.`);
  const authoring = obj.authoring.map((field, i) => readField(field, `${subject} authoring[${i}]`));
  const fieldByName = new Map<string, ModelField>();
  for (const field of authoring) {
    if (fieldByName.has(field.name)) throw new Error(`${subject} repeats authoring field ${field.name}.`);
    fieldByName.set(field.name, field);
    const defined = Object.hasOwn(protocol.fields, field.name) ? protocol.fields[field.name]! : undefined;
    if (defined === undefined || defined.kind !== field.kind || defined.media !== field.media) {
      throw new Error(`${subject} field ${field.name} is not a ${field.kind} field of ${protocol.id}.`);
    }
    if (field.minLength !== undefined && field.maxLength !== undefined && field.minLength > field.maxLength) {
      throw new Error(`${subject} field ${field.name} minLength (${field.minLength}) exceeds maxLength (${field.maxLength}).`);
    }
    const allowed = defined.choices;
    if (allowed !== undefined) {
      const used = [...field.choices ?? [], ...(field.overrides ?? []).flatMap(override => override.choices ?? [])];
      const unknown = used.find(choice => !allowed.includes(choice));
      if (unknown !== undefined) throw new Error(`${subject} field ${field.name} offers ${unknown}, which ${protocol.id} does not define.`);
    }
  }
  const missing = protocol.required.find(name => !fieldByName.has(name));
  if (missing !== undefined) throw new Error(`${subject} must declare ${protocol.id} field ${missing}.`);

  const validateCondition = (condition: FieldCondition, location: string): void => {
    if (!fieldByName.has(condition.field)) {
      throw new Error(`${subject} ${location} references undeclared field ${condition.field}.`);
    }
    if (condition.and !== undefined) {
      for (let i = 0; i < condition.and.length; i += 1) {
        validateCondition(condition.and[i]!, `${location}.and[${i}]`);
      }
    }
  };
  const validateDefault = (
    field: ModelField,
    def: JsonValue | undefined,
    bounds: {
      readonly choices?: readonly string[];
      readonly numberChoices?: readonly number[];
      readonly range?: readonly [number, number];
    },
    location: string,
  ): void => {
    if (def === undefined) return;
    if (field.kind === "resource" || field.kind === "resources") {
      throw new Error(`${subject} ${location} cannot set a default on ${field.kind} field ${field.name}.`);
    }
    if (field.kind === "boolean") {
      if (typeof def !== "boolean") throw new Error(`${subject} ${location} default must be a boolean.`);
      return;
    }
    if (field.kind === "text" || field.kind === "color") {
      if (typeof def !== "string") throw new Error(`${subject} ${location} default must be a string.`);
      return;
    }
    if (field.kind === "choice") {
      if (typeof def !== "string") throw new Error(`${subject} ${location} default must be a string.`);
      if (bounds.choices !== undefined && !bounds.choices.includes(def)) {
        throw new Error(`${subject} ${location} default "${def}" is not in choices.`);
      }
      return;
    }
    if (field.kind === "number") {
      if (typeof def !== "number" || !Number.isFinite(def)) {
        throw new Error(`${subject} ${location} default must be a finite number.`);
      }
      if (bounds.numberChoices !== undefined) {
        if (!bounds.numberChoices.includes(def)) {
          throw new Error(`${subject} ${location} default ${def} is not in numberChoices.`);
        }
      } else if (bounds.range !== undefined && (def < bounds.range[0] || def > bounds.range[1])) {
        throw new Error(`${subject} ${location} default ${def} is outside range [${bounds.range[0]}, ${bounds.range[1]}].`);
      }
    }
  };

  for (const field of authoring) {
    if (field.when !== undefined) validateCondition(field.when, `field ${field.name}.when`);
    if (field.disabledWhen !== undefined) validateCondition(field.disabledWhen, `field ${field.name}.disabledWhen`);
    validateDefault(field, field.default, field, `field ${field.name}`);
    for (let i = 0; i < (field.overrides?.length ?? 0); i += 1) {
      const override = field.overrides![i]!;
      validateCondition(override.when, `field ${field.name}.overrides[${i}].when`);
      validateDefault(field, override.default, {
        ...(override.choices !== undefined
          ? { choices: override.choices }
          : field.choices === undefined ? {} : { choices: field.choices }),
        ...(override.numberChoices !== undefined
          ? { numberChoices: override.numberChoices }
          : override.range === undefined && field.numberChoices !== undefined ? { numberChoices: field.numberChoices } : {}),
        ...(override.range !== undefined
          ? { range: override.range }
          : override.numberChoices === undefined && field.range !== undefined ? { range: field.range } : {}),
      }, `field ${field.name}.overrides[${i}]`);
    }
  }

  const constraints = obj.constraints === undefined ? undefined : readConstraints(obj.constraints, `${subject} constraints`);
  if (constraints !== undefined) {
    for (let i = 0; i < (constraints.requireAnyOf?.length ?? 0); i += 1) {
      const rule = constraints.requireAnyOf![i]!;
      if (rule.fields.length === 0) throw new Error(`${subject} constraints.requireAnyOf[${i}].fields must be non-empty.`);
      for (const name of rule.fields) {
        if (!fieldByName.has(name)) {
          throw new Error(`${subject} constraints.requireAnyOf[${i}] references undeclared field ${name}.`);
        }
      }
      if (rule.when !== undefined) validateCondition(rule.when, `constraints.requireAnyOf[${i}].when`);
    }
    for (let i = 0; i < (constraints.requiresOther?.length ?? 0); i += 1) {
      const rule = constraints.requiresOther![i]!;
      if (!fieldByName.has(rule.field)) {
        throw new Error(`${subject} constraints.requiresOther[${i}].field references undeclared field ${rule.field}.`);
      }
      if (rule.anyOf.length === 0) throw new Error(`${subject} constraints.requiresOther[${i}].anyOf must be non-empty.`);
      for (const name of rule.anyOf) {
        if (!fieldByName.has(name)) {
          throw new Error(`${subject} constraints.requiresOther[${i}].anyOf references undeclared field ${name}.`);
        }
      }
    }
    for (let i = 0; i < (constraints.maxSum?.length ?? 0); i += 1) {
      const rule = constraints.maxSum![i]!;
      if (rule.fields.length === 0) throw new Error(`${subject} constraints.maxSum[${i}].fields must be non-empty.`);
      for (const name of rule.fields) {
        if (!fieldByName.has(name)) {
          throw new Error(`${subject} constraints.maxSum[${i}] references undeclared field ${name}.`);
        }
      }
    }
    for (let i = 0; i < (constraints.requiredUnlessPresent?.length ?? 0); i += 1) {
      const rule = constraints.requiredUnlessPresent![i]!;
      if (!fieldByName.has(rule.field)) {
        throw new Error(`${subject} constraints.requiredUnlessPresent[${i}].field references undeclared field ${rule.field}.`);
      }
      if (!fieldByName.has(rule.unlessPresent)) {
        throw new Error(`${subject} constraints.requiredUnlessPresent[${i}].unlessPresent references undeclared field ${rule.unlessPresent}.`);
      }
    }
  }
  let messages: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined;
  if (obj.messages !== undefined) {
    const rawMessages = plainObject(obj.messages, `${subject} messages`);
    messages = Object.fromEntries(Object.entries(rawMessages).map(([locale, entries]) => {
      const table = plainObject(entries, `${subject} messages.${locale}`);
      return [locale, Object.fromEntries(Object.entries(table).map(([k, v]) => [k, nonEmptyString(v, `${subject} messages.${locale}.${k}`)]))];
    }));
  }
  return {
    id,
    title,
    protocol: protocol.id,
    status,
    authoring,
    ...(constraints === undefined ? {} : { constraints }),
    ...(messages === undefined ? {} : { messages }),
  };
}

/** The protocol a descriptor declares. Readers have already rejected descriptors with an unknown protocol. */
export function descriptorProtocol(descriptor: CapabilityDescriptor): CapabilityProtocol {
  const protocol = Object.hasOwn(capabilityProtocols, descriptor.protocol) ? capabilityProtocols[descriptor.protocol] : undefined;
  if (protocol === undefined) throw new Error(`Capability ${descriptor.id} uses unknown protocol ${descriptor.protocol}.`);
  return protocol;
}

function isValuePresent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function buildCompiledCapability<Request extends JsonValue = JsonValue>(
  validated: CapabilityDescriptor,
  protocol: CapabilityProtocol,
  restrictions: readonly FieldRestriction[],
): Capability<Request> {
  const allFieldNames = validated.authoring.map(field => field.name);
  const fieldByName = new Map(validated.authoring.map(field => [field.name, field]));

  return {
    id: validated.id,
    title: validated.title,
    descriptor: validated,
    protocol,
    authoring: validated.authoring,
    outputs: protocol.outputs,
    readRequest(value): Request {
      const input = modelObject(value, validated.title, allFieldNames);
      const scalarInputs: Record<string, JsonValue | undefined> = {};
      for (const field of validated.authoring) {
        if (field.kind === "resource" || field.kind === "resources") continue;
        if (Object.hasOwn(input, field.name) && input[field.name] !== undefined) {
          scalarInputs[field.name] = input[field.name] as JsonValue;
        }
      }
      const activeFields = evaluateModelFields(validated.authoring, scalarInputs, restrictions);
      const activeNames = new Set(activeFields.map(field => field.name));
      for (const key of Object.keys(input)) {
        if (input[key] !== undefined && !activeNames.has(key)) {
          throw new Error(`${key} is not available for ${validated.title} with the selected options.`);
        }
      }

      const normalized: Record<string, JsonValue> = {};
      const resolvedScalars: Record<string, JsonValue | undefined> = {};

      for (const field of activeFields) {
        const raw = Object.hasOwn(input, field.name) ? input[field.name] : undefined;
        if (field.kind === "resource") {
          if (raw === undefined) {
            if (field.required && !field.disabled) throw new Error(`${field.name} is required.`);
            continue;
          }
          normalized[field.name] = readModelReference(raw, field.name);
          continue;
        }
        if (field.kind === "resources") {
          const refs = readModelReferences(raw, field.name, field.maxItems ?? 64);
          if (refs.length === 0) {
            if (field.required && !field.disabled) throw new Error(`${field.name} requires at least one reference.`);
            continue;
          }
          normalized[field.name] = refs;
          continue;
        }

        const suppressedByRule = raw === undefined && (validated.constraints?.requiredUnlessPresent ?? []).some(
          rule => rule.field === field.name && rule.forbidWhenPresent && isValuePresent(input[rule.unlessPresent]),
        );
        const effective = raw !== undefined ? raw : suppressedByRule ? undefined : field.default;
        if (effective === undefined) {
          if (field.required && !field.disabled) throw new Error(`${field.name} is required.`);
          continue;
        }

        if (field.kind === "text") {
          const max = field.maxLength ?? 20_000;
          const textValue = modelText(effective, field.name, max);
          if (field.minLength !== undefined && [...textValue].length < field.minLength) {
            throw new Error(`${field.name} must contain at least ${field.minLength} characters.`);
          }
          normalized[field.name] = textValue;
          resolvedScalars[field.name] = textValue;
        } else if (field.kind === "color") {
          const colorValue = modelText(effective, field.name, field.maxLength ?? 64);
          normalized[field.name] = colorValue;
          resolvedScalars[field.name] = colorValue;
        } else if (field.kind === "boolean") {
          const boolValue = modelBoolean(effective, field.name);
          normalized[field.name] = boolValue;
          resolvedScalars[field.name] = boolValue;
        } else if (field.kind === "choice") {
          const choices = field.choices ?? [];
          const choiceValue = modelOption(effective, field.name, choices);
          normalized[field.name] = choiceValue;
          resolvedScalars[field.name] = choiceValue;
        } else if (field.kind === "number") {
          let numValue: number;
          if (field.numberChoices !== undefined) {
            if (typeof effective !== "number" || !Number.isFinite(effective) || !field.numberChoices.includes(effective)) {
              throw new Error(`${field.name} must be one of ${field.numberChoices.join(", ")}.`);
            }
            numValue = effective;
          } else if (field.range !== undefined) {
            const whole = field.step === undefined || Number.isInteger(field.step);
            numValue = modelNumber(effective, field.name, field.range[0], field.range[1], whole);
          } else {
            if (typeof effective !== "number" || !Number.isFinite(effective)) {
              throw new Error(`${field.name} must be a finite number.`);
            }
            numValue = effective;
          }
          normalized[field.name] = numValue;
          resolvedScalars[field.name] = numValue;
        }
      }

      const constraints = validated.constraints;
      if (constraints !== undefined) {
        for (const rule of constraints.requireAnyOf ?? []) {
          if (rule.when !== undefined && !matchesFieldCondition(rule.when, resolvedScalars)) continue;
          if (!rule.fields.some(name => isValuePresent(normalized[name]))) {
            throw new Error(rule.message ?? `Provide at least one of: ${rule.fields.join(", ")}.`);
          }
        }
        for (const rule of constraints.requiresOther ?? []) {
          if (!isValuePresent(normalized[rule.field])) continue;
          if (!rule.anyOf.some(name => isValuePresent(normalized[name]))) {
            throw new Error(rule.message ?? `${rule.field} requires at least one of: ${rule.anyOf.join(", ")}.`);
          }
        }
        for (const rule of constraints.maxSum ?? []) {
          let total = 0;
          for (const name of rule.fields) {
            const val = normalized[name];
            if (Array.isArray(val)) total += val.length;
            else if (typeof val === "number") total += val;
            else if (val !== undefined) total += 1;
            else {
              const def = fieldByName.get(name)?.default;
              if (typeof def === "number") total += def;
            }
          }
          if (total > rule.limit) {
            throw new Error(rule.message ?? `Combined count of ${rule.fields.join(" + ")} may not exceed ${rule.limit}.`);
          }
        }
        for (const rule of constraints.requiredUnlessPresent ?? []) {
          const present = isValuePresent(normalized[rule.unlessPresent]);
          if (present) {
            if (rule.forbidWhenPresent && normalized[rule.field] !== undefined) {
              throw new Error(rule.message ?? `${rule.field} must be omitted when ${rule.unlessPresent} is provided.`);
            }
          } else if (!isValuePresent(normalized[rule.field])) {
            throw new Error(rule.message ?? `${rule.field} is required unless ${rule.unlessPresent} is provided.`);
          }
        }
      }

      return normalized as Request;
    },
    checkInputs(request, inputs: InvocationInputs) {
      const record = request as Readonly<Record<string, unknown>>;
      const checks: (readonly [ModelReference, "image" | "video" | "audio", (readonly string[])?])[] = [];
      const maxByteChecks: { readonly ref: ModelReference; readonly maxBytes: number }[] = [];
      for (const field of validated.authoring) {
        if (field.kind !== "resource" && field.kind !== "resources") continue;
        if (field.media === undefined) continue;
        const val = record[field.name];
        if (val === undefined) continue;
        const refs = field.kind === "resource" ? [val as ModelReference] : (val as readonly ModelReference[]);
        for (const ref of refs) {
          checks.push(field.mediaTypes === undefined ? [ref, field.media] : [ref, field.media, field.mediaTypes]);
          if (field.maxBytes !== undefined) maxByteChecks.push({ ref, maxBytes: field.maxBytes });
        }
      }
      requireModelInputs(inputs, checks);
      for (const { ref, maxBytes } of maxByteChecks) {
        const meta = inputs[ref.resource];
        if (meta?.size !== undefined && meta.size > maxBytes) {
          throw new Error(`Invocation input ${ref.resource} exceeds the ${maxBytes}-byte limit.`);
        }
      }
    },
  };
}

/**
 * Compile a Capability Descriptor into the runtime Capability that validates requests. Restrictions are the
 * live limits reported for this capability; the compiled Capability then accepts only the narrowed values.
 */
export function compileCapability<Request extends JsonValue = JsonValue>(
  descriptor: CapabilityDescriptor,
  restrictions: readonly FieldRestriction[] = [],
): Capability<Request> {
  const validated = readCapabilityDescriptor(descriptor);
  const protocol = descriptorProtocol(validated);
  return buildCompiledCapability<Request>(validated, protocol, restrictions);
}

/**
 * Bind live backend restrictions onto an already-validated Capability without re-running static
 * descriptor validation on every quote or admission.
 */
export function constrainCapability<Request extends JsonValue = JsonValue>(
  capability: Capability<Request>,
  restrictions: readonly FieldRestriction[],
): Capability<Request> {
  if (restrictions.length === 0) return capability;
  return buildCompiledCapability<Request>(capability.descriptor, capability.protocol, restrictions);
}
