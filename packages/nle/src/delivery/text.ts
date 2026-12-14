import { readProjectFontSource } from "@hypit/project";
import type { PictureVisualDependency } from "@hypit/picture-program";

export type NleTextTypography = {
  /** Ordered system families, project-relative files prefixed with ./, or installed Fontsource packages. */
  readonly fonts?: readonly string[];
  readonly fontSizePx?: number;
  readonly fontWeight?: number;
  readonly fontStyle?: "normal" | "italic" | "oblique";
  readonly lineHeight?: number;
  readonly letterSpacingPx?: number;
  readonly wordSpacingPx?: number;
  readonly language?: string;
  readonly direction?: "auto" | "ltr" | "rtl";
  readonly writingMode?: "horizontal-tb" | "vertical-rl" | "vertical-lr";
  readonly textTransform?: "none" | "uppercase" | "lowercase" | "capitalize";
  readonly variantCaps?: "normal" | "small-caps" | "all-small-caps";
  readonly kerning?: "auto" | "normal" | "none";
};

export type ResolveNleTextFont = (
  source: string,
  weight: number,
  style: NonNullable<NleTextTypography["fontStyle"]>,
) => {
  readonly family: string;
  readonly dependencies: readonly Extract<PictureVisualDependency, { kind: "font" }>[];
};

export { readProjectFontSource as readNleTextFontSource } from "@hypit/project";

const typographyKeys = new Set([
  "fonts", "fontSizePx", "fontWeight", "fontStyle", "lineHeight", "letterSpacingPx", "wordSpacingPx",
  "language", "direction", "writingMode", "textTransform", "variantCaps", "kerning",
]);

export function assertNleTextTypography(value: unknown): asserts value is NleTextTypography {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Text typography requires an object.");
  for (const name of Object.keys(value)) {
    if (!typographyKeys.has(name)) throw new Error(`Unknown typography field ${name}.`);
  }
  const typography = value as NleTextTypography;
  const { fonts, fontSizePx, fontWeight, lineHeight, letterSpacingPx, wordSpacingPx, language } = typography;
  if (fontSizePx !== undefined && (!Number.isFinite(fontSizePx) || fontSizePx <= 0)
    || fontWeight !== undefined && (!Number.isSafeInteger(fontWeight) || fontWeight < 1 || fontWeight > 1000)
    || lineHeight !== undefined && (!Number.isFinite(lineHeight) || lineHeight <= 0)
    || letterSpacingPx !== undefined && !Number.isFinite(letterSpacingPx)
    || wordSpacingPx !== undefined && !Number.isFinite(wordSpacingPx)
    || language !== undefined && (typeof language !== "string" || !/^[A-Za-z0-9]{1,8}(?:-[A-Za-z0-9]{1,8})*$/u.test(language))) {
    throw new Error("Text typography contains an invalid size, weight, spacing or language.");
  }
  const options = {
    fontStyle: ["normal", "italic", "oblique"], direction: ["auto", "ltr", "rtl"],
    writingMode: ["horizontal-tb", "vertical-rl", "vertical-lr"],
    textTransform: ["none", "uppercase", "lowercase", "capitalize"],
    variantCaps: ["normal", "small-caps", "all-small-caps"], kerning: ["auto", "normal", "none"],
  } as const;
  for (const key of Object.keys(options) as (keyof typeof options)[]) {
    const selected = typography[key];
    if (selected !== undefined && !(options[key] as readonly string[]).includes(selected)) {
      throw new Error(`Text typography ${key} is invalid.`);
    }
  }
  if (fonts === undefined) return;
  if (!Array.isArray(fonts) || fonts.length === 0) throw new Error("Text fonts requires a nonempty ordered array.");
  fonts.forEach(readProjectFontSource);
}
