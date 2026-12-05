import type { InvocationInputs } from "./model.js";
import type { MediaKind } from "./protocol.js";
export type ModelReference = { readonly resource: string };

export function modelObject(value: unknown, subject: string, fields: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(name => !fields.includes(name))) {
    throw new Error(`${subject} must be an object with fields ${fields.join(", ")}.`);
  }
  return value as Record<string, unknown>;
}

export function modelText(value: unknown, subject: string, max = 20_000): string {
  if (typeof value !== "string" || value.trim().length === 0 || [...value].length > max) {
    throw new Error(`${subject} must contain 1–${max} characters.`);
  }
  return value;
}

export function modelOption<T extends string>(value: unknown, subject: string, values: readonly T[]): T {
  const found = values.find(item => item === value);
  if (found === undefined) throw new Error(`${subject} must be one of ${values.join(", ")}.`);
  return found;
}

export function modelNumber(value: unknown, subject: string, min: number, max: number, whole = true): number {
  if (typeof value !== "number" || !Number.isFinite(value) || (whole && !Number.isInteger(value))
    || value < min || value > max) throw new Error(`${subject} must be ${whole ? "a whole number" : "a number"} from ${min} to ${max}.`);
  return value;
}

export function modelBoolean(value: unknown, subject: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${subject} must be a boolean.`);
  return value;
}

export function readModelReference(value: unknown, field: string): ModelReference {
  const input = modelObject(value, field, ["resource"]);
  if (typeof input.resource !== "string" || !/^[a-z][a-z0-9.-]{0,191}$/u.test(input.resource)) {
    throw new Error(`${field} must name an Invocation input resource.`);
  }
  return { resource: input.resource };
}

export function readModelReferences(
  value: unknown, field: string, max: number,
): readonly ModelReference[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new Error(`${field} accepts up to ${max} references.`);
  return value.map((item, index) => readModelReference(item, `${field}[${index}]`));
}

export function requireModelInputs(
  inputs: InvocationInputs,
  references: readonly (readonly [ref: ModelReference, media: MediaKind, formats?: readonly string[]])[],
): void {
  const named = new Set<string>();
  for (const [ref, media, formats] of references) {
    const input = Object.hasOwn(inputs, ref.resource) ? inputs[ref.resource] : undefined;
    if (input === undefined || !input.mediaType.startsWith(`${media}/`)
      || (formats !== undefined && !formats.includes(input.mediaType)) || input.size === 0) {
      throw new Error(`Invocation input ${ref.resource} must supply ${formats?.join(" or ") ?? media} bytes.`);
    }
    named.add(ref.resource);
  }
  for (const name of Object.keys(inputs)) {
    if (!named.has(name)) throw new Error(`Unexpected Invocation input ${name}.`);
  }
}
