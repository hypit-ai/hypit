export const projectFontExtensions = [".woff2", ".woff", ".ttf", ".otf"] as const;

export const genericFontFamilies = [
  "system-ui", "sans-serif", "serif", "monospace", "cursive", "fantasy", "ui-serif", "ui-sans-serif",
  "ui-monospace", "ui-rounded", "math", "emoji", "fangsong",
] as const;

const genericFamilySet = new Set<string>(genericFontFamilies);
const forbiddenFontFamilyChars = /[\/\\.:@,;<>"'{}\u0000-\u001f\u007f]/u;

/**
 * Validate a pure system or CSS generic font family name (never a file path, package reference, or slot syntax).
 * Custom project font files belong strictly to `<asset-input>` bindings.
 */
export function assertSystemFontFamily(value: unknown, label = "Font family"): string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim() || forbiddenFontFamilyChars.test(value)) {
    throw new Error(`${label} requires a pure system or CSS generic font family name (no "/", ".", ":", or "@").`);
  }
  return value;
}

export function isSystemFontFamily(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() && !forbiddenFontFamilyChars.test(value);
}

export function formatSystemFontFamilyCss(family: string): string {
  const checked = assertSystemFontFamily(family);
  return genericFamilySet.has(checked) ? checked : JSON.stringify(checked);
}

export type SystemFontEntry = {
  readonly family: string;
  readonly label: string;
  /** An authored system family may not be installed on the current machine. */
  readonly availability: "available" | "unverified";
};
