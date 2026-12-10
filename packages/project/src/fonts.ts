export type ProjectFontSource =
  | { readonly kind: "asset"; readonly slot: string }
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "package"; readonly package: string; readonly path: string }
  | { readonly kind: "fontsource"; readonly package: string }
  | { readonly kind: "family"; readonly name: string };

const assetFontPattern = /^asset:([A-Za-z][A-Za-z0-9_.:#-]{0,191})$/u;
const packageFontPattern = /^package:((?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|local\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)):((?:[^/]+\/)*[^/]+\.(?:woff2?|otf|ttf))$/iu;

export function readProjectFontSource(value: unknown): ProjectFontSource {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    throw new Error("Font source requires a family name, asset-input slot, project-relative font file, component-bundled font, or Fontsource package.");
  }
  const assetSlot = assetFontPattern.exec(value);
  if (assetSlot !== null) {
    return { kind: "asset", slot: assetSlot[1]! };
  }
  const bundled = packageFontPattern.exec(value);
  if (bundled !== null) {
    const rel = bundled[2]!;
    if (!/[;<>:"'{}\\\u0000-\u001f\u007f]/u.test(rel)
      && rel.split("/").every(part => part !== "" && part !== "." && part !== "..")) {
      return { kind: "package", package: bundled[1]!, path: rel };
    }
    throw new Error(`Invalid bundled font source ${value}.`);
  }
  if (/[;<>:"'{}\\\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error("Font source requires a family name, asset-input slot, project-relative font file, component-bundled font, or Fontsource package.");
  }
  if (/^@fontsource(?:-variable)?\/[a-z0-9][a-z0-9-]*$/u.test(value)) return { kind: "fontsource", package: value };
  if (/^\.\/(?:[^/]+\/)*[^/]+\.(?:woff2?|otf|ttf)$/iu.test(value)
    && value.slice(2).split("/").every(part => part !== "." && part !== "..")) {
    return { kind: "file", path: value.slice(2) };
  }
  if (/[\/@,]/u.test(value)) throw new Error(`Invalid font source ${value}.`);
  return { kind: "family", name: value };
}

export type ProjectFontEntry = {
  readonly source: string;
  readonly label: string;
  readonly kind: "file" | "fontsource" | "family";
  /** An authored source can remain in a stack after its file or package becomes unavailable. */
  readonly availability: "available" | "missing" | "unverified";
};

export const projectFontExtensions = [".woff2", ".woff", ".ttf", ".otf"] as const;

export const genericFontFamilies = [
  "system-ui", "sans-serif", "serif", "monospace", "cursive", "fantasy", "ui-serif", "ui-sans-serif",
  "ui-monospace", "ui-rounded", "math", "emoji", "fangsong",
] as const;
