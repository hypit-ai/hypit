import { HypitError } from "./errors.js";
import { projectManifestFormat, type ProjectManifest } from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new HypitError("invalid-request", "invalid-project-manifest", message);
}

function record(value: unknown, label: string): asserts value is Readonly<Record<string, unknown>> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
}

const componentSegmentPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
export const maxComponentIdDepth = 6 as const;
export const maxComponentIdLength = 256 as const;

export function isValidComponentSegment(value: string): boolean {
  return componentSegmentPattern.test(value);
}

/**
 * Valid component ID: 1–6 `/`-separated portable relative path segments under `components/`
 * (for example `"my-badge"`, `"color/grade"`, `"alice.cyberpunk/titles/neon"`).
 */
export function isValidComponentId(value: string): boolean {
  if (value.length === 0 || value.length > maxComponentIdLength) return false;
  const segments = value.split("/");
  if (segments.length === 0 || segments.length > maxComponentIdDepth) return false;
  return segments.every(segment => componentSegmentPattern.test(segment));
}

export function assertComponentId(value: unknown, label = "Component name"): asserts value is string {
  assert(typeof value === "string" && isValidComponentId(value), `${label} is invalid.`);
}

export function isValidOfferingId(value: string): boolean {
  return componentSegmentPattern.test(value);
}

export function assertOfferingId(value: unknown, label = "Offering id"): asserts value is string {
  assert(typeof value === "string" && isValidOfferingId(value), `${label} is invalid.`);
}

export function assertProjectIdentity(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u.test(value), `${label} is invalid.`);
}

export function assertProjectManifest(value: unknown): asserts value is ProjectManifest {
  record(value, "Project manifest");
  const required = ["format", "name"];
  const allowed = new Set(required);
  const unknown = Object.keys(value).filter((field) => !allowed.has(field));
  const missing = required.filter((field) => !Object.hasOwn(value, field));
  assert(unknown.length === 0, `Project manifest has unknown fields: ${unknown.join(", ")}.`);
  assert(missing.length === 0, `Project manifest is missing fields: ${missing.join(", ")}.`);
  assert(value.format === projectManifestFormat, `Project manifest format must be ${projectManifestFormat}.`);
  assert(typeof value.name === "string" && value.name.trim().length > 0,
    "Project manifest name must be non-empty text.");
}

export function sealProjectManifest(value: ProjectManifest): ProjectManifest {
  assertProjectManifest(value);
  return structuredClone(value);
}

export function createProjectManifest(value: {
  readonly name: string;
}): ProjectManifest {
  return sealProjectManifest({
    format: projectManifestFormat,
    name: value.name,
  });
}

export function parseProjectManifest(text: string): ProjectManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new HypitError("invalid-request", "invalid-project-manifest", "Project manifest must be valid JSON.", { cause });
  }
  return sealProjectManifest(value as ProjectManifest);
}

export function serializeProjectManifest(value: ProjectManifest): string {
  assertProjectManifest(value);
  return `${JSON.stringify(value, undefined, 2)}\n`;
}
