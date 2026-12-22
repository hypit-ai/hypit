import { HypitError } from "@hypit/project";

export type JsonSchema = Readonly<Record<string, unknown>>;

export type ObjectSchemaProperties = Readonly<Record<string, JsonSchema>>;

export const s = {
  string(options: {
    readonly description?: string;
    readonly minLength?: number;
    readonly pattern?: string;
    readonly enum?: readonly string[];
  } = {}): JsonSchema {
    return {
      type: "string",
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(options.minLength === undefined ? {} : { minLength: options.minLength }),
      ...(options.pattern === undefined ? {} : { pattern: options.pattern }),
      ...(options.enum === undefined ? {} : { enum: [...options.enum] }),
    };
  },

  id(description?: string): JsonSchema {
    return s.string({ minLength: 1, ...(description === undefined ? {} : { description }) });
  },

  enum(values: readonly string[], description?: string): JsonSchema {
    return {
      type: "string",
      enum: [...values],
      ...(description === undefined ? {} : { description }),
    };
  },

  literal(value: string | number | boolean, description?: string): JsonSchema {
    return {
      const: value,
      ...(description === undefined ? {} : { description }),
    };
  },

  boolean(description?: string): JsonSchema {
    return {
      type: "boolean",
      ...(description === undefined ? {} : { description }),
    };
  },

  number(options: {
    readonly description?: string;
    readonly minimum?: number;
    readonly maximum?: number;
    readonly exclusiveMinimum?: number;
    readonly exclusiveMaximum?: number;
  } = {}): JsonSchema {
    return {
      type: "number",
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(options.minimum === undefined ? {} : { minimum: options.minimum }),
      ...(options.maximum === undefined ? {} : { maximum: options.maximum }),
      ...(options.exclusiveMinimum === undefined ? {} : { exclusiveMinimum: options.exclusiveMinimum }),
      ...(options.exclusiveMaximum === undefined ? {} : { exclusiveMaximum: options.exclusiveMaximum }),
    };
  },

  integer(options: {
    readonly description?: string;
    readonly minimum?: number;
    readonly maximum?: number;
  } = {}): JsonSchema {
    return {
      type: "integer",
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(options.minimum === undefined ? {} : { minimum: options.minimum }),
      ...(options.maximum === undefined ? {} : { maximum: options.maximum }),
    };
  },

  time(description = 'Exact time: seconds number (1.5), rational string ("3/2"), or frame string ("f:45").'): JsonSchema {
    return {
      description,
      anyOf: [
        { type: "number" },
        { type: "string", minLength: 1 },
      ],
    };
  },

  rate(description = 'Exact rational rate: number (24, 0.5) or rational string ("24000/1001", "1/2").'): JsonSchema {
    return {
      description,
      anyOf: [
        { type: "number" },
        { type: "string", minLength: 1 },
      ],
    };
  },

  nullable(inner: JsonSchema, description?: string): JsonSchema {
    return {
      ...(description === undefined ? {} : { description }),
      anyOf: [inner, { type: "null" }],
    };
  },

  anyOf(branches: readonly JsonSchema[], description?: string): JsonSchema {
    return {
      ...(description === undefined ? {} : { description }),
      anyOf: [...branches],
    };
  },

  array(
    items: JsonSchema,
    options: {
      readonly description?: string;
      readonly minItems?: number;
      readonly maxItems?: number;
      readonly uniqueItems?: boolean;
    } = {},
  ): JsonSchema {
    return {
      type: "array",
      items,
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(options.minItems === undefined ? {} : { minItems: options.minItems }),
      ...(options.maxItems === undefined ? {} : { maxItems: options.maxItems }),
      ...(options.uniqueItems === undefined ? {} : { uniqueItems: options.uniqueItems }),
    };
  },

  object(
    properties: ObjectSchemaProperties,
    options: {
      readonly required?: readonly string[];
      readonly description?: string;
      readonly additionalProperties?: boolean | JsonSchema;
    } = {},
  ): JsonSchema {
    return {
      type: "object",
      properties,
      ...(options.required !== undefined && options.required.length > 0 ? { required: [...options.required] } : {}),
      additionalProperties: options.additionalProperties ?? false,
      ...(options.description === undefined ? {} : { description: options.description }),
    };
  },

  record(
    valueSchema: JsonSchema,
    options: { readonly description?: string; readonly minProperties?: number } = {},
  ): JsonSchema {
    return {
      type: "object",
      additionalProperties: valueSchema,
      ...(options.minProperties === undefined ? {} : { minProperties: options.minProperties }),
      ...(options.description === undefined ? {} : { description: options.description }),
    };
  },

  jsonObject(description?: string): JsonSchema {
    return {
      type: "object",
      additionalProperties: true,
      ...(description === undefined ? {} : { description }),
    };
  },

  jsonValue(description?: string): JsonSchema {
    return {
      ...(description === undefined ? {} : { description }),
      anyOf: [
        { type: "string" },
        { type: "number" },
        { type: "boolean" },
        { type: "null" },
        { type: "array", items: {} },
        { type: "object", additionalProperties: true },
      ],
    };
  },
} as const;

function validateValue(
  schema: JsonSchema,
  value: unknown,
  pointer: string,
  defs?: Readonly<Record<string, JsonSchema>>,
): string | undefined {
  if (Object.keys(schema).length === 0) return undefined;

  if (typeof schema.$ref === "string") {
    const prefix = "#/$defs/";
    if (schema.$ref.startsWith(prefix) && defs !== undefined) {
      const target = defs[schema.$ref.slice(prefix.length)];
      if (target !== undefined) {
        return validateValue(target, value, pointer, defs);
      }
    }
    return `${pointer || "/"} references unknown schema ${schema.$ref}.`;
  }

  const activeDefs = (schema.$defs as Readonly<Record<string, JsonSchema>> | undefined) ?? defs;

  if ("const" in schema) {
    if (value !== schema.const) {
      return `${pointer || "/"} must equal ${JSON.stringify(schema.const)}.`;
    }
    return undefined;
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(value)) {
      return `${pointer || "/"} must be one of: ${schema.enum.join(", ")}.`;
    }
  }

  if (Array.isArray(schema.anyOf)) {
    let candidates = schema.anyOf as readonly JsonSchema[];
    let firstError: string | undefined;
    // Narrow discriminated unions progressively across discriminator keys for accurate diagnostics.
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      for (const discriminator of ["kind", "action", "mode", "source", "trackKind", "containerKind", "edge"]) {
        if (typeof obj[discriminator] === "string") {
          const matched = candidates.filter(b => {
            const props = b.properties as Record<string, JsonSchema> | undefined;
            return props?.[discriminator]?.const === obj[discriminator];
          });
          if (matched.length === 1) {
            return validateValue(matched[0]!, value, pointer, activeDefs);
          }
          if (matched.length > 1) {
            candidates = matched;
          }
        }
      }
    }
    for (const branch of candidates) {
      const issue = validateValue(branch, value, pointer, activeDefs);
      if (issue === undefined) return undefined;
      firstError ??= issue;
    }
    return firstError ?? `${pointer || "/"} does not match any allowed schema variant.`;
  }

  const expectedType = schema.type;
  if (expectedType === "null") {
    return value === null ? undefined : `${pointer || "/"} must be null.`;
  }
  if (expectedType === "boolean") {
    return typeof value === "boolean" ? undefined : `${pointer || "/"} must be a boolean.`;
  }
  if (expectedType === "string") {
    if (typeof value !== "string") return `${pointer || "/"} must be a string.`;
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${pointer || "/"} must have length >= ${schema.minLength}.`;
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return `${pointer || "/"} must be one of: ${schema.enum.join(", ")}.`;
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
      return `${pointer || "/"} does not match required pattern ${schema.pattern}.`;
    }
    return undefined;
  }
  if (expectedType === "number" || expectedType === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `${pointer || "/"} must be a finite ${expectedType}.`;
    }
    if (expectedType === "integer" && !Number.isSafeInteger(value)) {
      return `${pointer || "/"} must be a safe integer.`;
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${pointer || "/"} must be >= ${schema.minimum}.`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${pointer || "/"} must be <= ${schema.maximum}.`;
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      return `${pointer || "/"} must be > ${schema.exclusiveMinimum}.`;
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      return `${pointer || "/"} must be < ${schema.exclusiveMaximum}.`;
    }
    return undefined;
  }
  if (expectedType === "array") {
    if (!Array.isArray(value)) return `${pointer || "/"} must be an array.`;
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${pointer || "/"} must contain at least ${schema.minItems} item(s).`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${pointer || "/"} must contain at most ${schema.maxItems} item(s).`;
    }
    if (schema.uniqueItems === true) {
      const seen = new Set<string>();
      for (const item of value) {
        const key = JSON.stringify(item);
        if (seen.has(key)) return `${pointer || "/"} must not contain duplicate items.`;
        seen.add(key);
      }
    }
    const itemSchema = schema.items as JsonSchema | undefined;
    if (itemSchema !== undefined) {
      for (let i = 0; i < value.length; i += 1) {
        const issue = validateValue(itemSchema, value[i], `${pointer}/${i}`, activeDefs);
        if (issue !== undefined) return issue;
      }
    }
    return undefined;
  }
  if (expectedType === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return `${pointer || "/"} must be an object.`;
    }
    const obj = value as Record<string, unknown>;
    const required = schema.required as readonly string[] | undefined;
    if (required !== undefined) {
      for (const key of required) {
        if (!Object.hasOwn(obj, key) || obj[key] === undefined) {
          return `${pointer}/${key} is required.`;
        }
      }
    }
    const keys = Object.keys(obj).filter(k => obj[k] !== undefined);
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) {
      return `${pointer || "/"} must have at least ${schema.minProperties} property.`;
    }
    const props = schema.properties as ObjectSchemaProperties | undefined;
    const extra = schema.additionalProperties;
    for (const key of keys) {
      const childPointer = `${pointer}/${key}`;
      if (props !== undefined && Object.hasOwn(props, key)) {
        const issue = validateValue(props[key]!, obj[key], childPointer, activeDefs);
        if (issue !== undefined) return issue;
      } else if (extra === false) {
        return `${childPointer} is not an allowed field.`;
      } else if (extra !== undefined && extra !== true) {
        const issue = validateValue(extra as JsonSchema, obj[key], childPointer, activeDefs);
        if (issue !== undefined) return issue;
      }
    }
    return undefined;
  }
  return undefined;
}

export function assertActionInput(actionId: string, schema: JsonSchema, raw: unknown): Readonly<Record<string, unknown>> {
  const input = raw === undefined ? {} : raw;
  const defs = schema.$defs as Readonly<Record<string, JsonSchema>> | undefined;
  const issue = validateValue(schema, input, "", defs);
  if (issue !== undefined) {
    throw new HypitError("invalid-request", "invalid-action-input", `${actionId}: ${issue}`);
  }
  return input as Readonly<Record<string, unknown>>;
}
