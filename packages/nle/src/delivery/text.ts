import { assertSystemFontFamily, formatSystemFontFamilyCss } from "@hypit/project";
import type { ResolvedProjectAsset } from "@hypit/media/asset/service";
import type { PictureVisualDependency } from "@hypit/picture-program";

export type NleTextTypography = {
  /** Ordered pure system or CSS generic fallback font family names (never file paths or package refs). */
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

export type ResolveNleFontAsset = (
  asset: ResolvedProjectAsset,
  weight: number,
  style: NonNullable<NleTextTypography["fontStyle"]>,
) => {
  readonly family: string;
  readonly dependencies: readonly Extract<PictureVisualDependency, { kind: "font" }>[];
};

/** Ordered `<asset-input>` slot name for multi-script font stacks: `baseSlot`, `baseSlot.1`, `baseSlot.2`, ... */
export function fontAssetSlotName(baseSlot: string, index: number): string {
  return index === 0 ? baseSlot : `${baseSlot}.${index}`;
}

/** Collect ordered bound font assets for a base slot (`baseSlot`, `baseSlot.1`, `baseSlot.2`, ...). */
export function collectFontSlotAssets(
  assets: Readonly<Record<string, ResolvedProjectAsset>> | undefined,
  baseSlot: string,
): readonly ResolvedProjectAsset[] {
  if (assets === undefined) return [];
  const indexed: { readonly index: number; readonly asset: ResolvedProjectAsset }[] = [];
  const prefix = `${baseSlot}.`;
  for (const [slot, asset] of Object.entries(assets)) {
    if (slot === baseSlot) {
      indexed.push({ index: 0, asset });
    } else if (slot.startsWith(prefix)) {
      const tail = slot.slice(prefix.length);
      if (/^[1-9]\d*$/u.test(tail)) {
        indexed.push({ index: Number(tail), asset });
      }
    }
  }
  indexed.sort((a, b) => a.index - b.index);
  return indexed.map(entry => {
    if (entry.asset.kind !== "font") {
      throw new Error(`Asset input "${fontAssetSlotName(baseSlot, entry.index)}" (${entry.asset.reference.path}) requires a font asset, got ${entry.asset.kind}.`);
    }
    return entry.asset;
  });
}

/** Collect ordered font asset paths from raw `<asset-input>` reference map for Inspector/Authoring. */
export function collectFontSlotPaths(
  assets: Readonly<Record<string, { readonly path: string }>> | undefined,
  baseSlot: string,
): readonly string[] {
  if (assets === undefined) return [];
  const indexed: { readonly index: number; readonly path: string }[] = [];
  const prefix = `${baseSlot}.`;
  for (const [slot, ref] of Object.entries(assets)) {
    if (slot === baseSlot) {
      indexed.push({ index: 0, path: ref.path });
    } else if (slot.startsWith(prefix)) {
      const tail = slot.slice(prefix.length);
      if (/^[1-9]\d*$/u.test(tail)) {
        indexed.push({ index: Number(tail), path: ref.path });
      }
    }
  }
  indexed.sort((a, b) => a.index - b.index);
  return indexed.map(entry => entry.path);
}

/**
 * Resolve a unified font stack: bound `<asset-input>` project font assets FIRST (highest priority),
 * followed by pure system / CSS generic fallback families.
 */
export function resolveFontStack(options: {
  readonly baseSlot: string;
  readonly assets: Readonly<Record<string, ResolvedProjectAsset>> | undefined;
  readonly fallbackFamilies?: readonly string[];
  readonly weight?: number;
  readonly style?: NonNullable<NleTextTypography["fontStyle"]>;
  readonly resolveFontAsset: ResolveNleFontAsset;
}): {
  readonly fontFamily: string;
  readonly dependencies: readonly Extract<PictureVisualDependency, { readonly kind: "font" }>[];
  readonly usesFontFiles: boolean;
} {
  const weight = options.weight ?? 400;
  const style = options.style ?? "normal";
  const fontAssets = collectFontSlotAssets(options.assets, options.baseSlot);
  const families: string[] = [];
  const dependencies = new Map<string, Extract<PictureVisualDependency, { readonly kind: "font" }>>();
  for (const asset of fontAssets) {
    const resolved = options.resolveFontAsset(asset, weight, style);
    families.push(resolved.family);
    for (const dep of resolved.dependencies) dependencies.set(dep.id, dep);
  }
  const fallback = options.fallbackFamilies ?? (fontAssets.length === 0 ? ["system-ui", "sans-serif"] : ["system-ui", "sans-serif"]);
  for (const name of fallback) {
    families.push(formatSystemFontFamilyCss(name));
  }
  return {
    fontFamily: families.join(","),
    dependencies: [...dependencies.values()],
    usesFontFiles: fontAssets.length > 0,
  };
}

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
  for (const family of fonts) assertSystemFontFamily(family, "Text typography font");
}
