import type { PictureVisualDependency } from "@hypit/picture-program";
import {
  assertNleTextTypography,
  collectFontSlotAssets,
  resolveFontStack,
  type NleRenderResources,
  type NleTextTypography,
  type ResolveNleFontAsset,
} from "../../delivery/index.js";
import {
  textDecorationLines,
  type ClosedTextTypography,
  type ResolvedTextRun,
  type TextBoxDecoration,
  type TextColorPaint,
  type TextDecoration,
  type TextNode,
  type TextPaintLayer,
} from "./types.js";

const COLOR = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\([^;{}<>]+\)|transparent)$/iu;
const IDENTITY = /^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertIdentity(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && IDENTITY.test(value), `${label} is invalid.`);
}

function assertFinite(value: unknown, label: string, min = -Infinity, max = Infinity): asserts value is number {
  assert(typeof value === "number" && Number.isFinite(value) && value >= min && value <= max, `${label} is invalid.`);
}

function assertColor(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && COLOR.test(value.trim()), `${label} is invalid.`);
}

function assertColorPaint(value: unknown, label: string): asserts value is TextColorPaint {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
  const paint = value as Record<string, unknown>;
  if (paint.kind === "solid") {
    assertColor(paint.color, `${label}.color`);
    return;
  }
  if (paint.kind === "linear-gradient") {
    assertFinite(paint.angleDeg, `${label}.angleDeg`);
  } else if (paint.kind === "radial-gradient") {
    const center = paint.center as Record<string, unknown> | undefined;
    assert(center !== null && typeof center === "object" && !Array.isArray(center), `${label}.center is invalid.`);
    assertFinite(center.x, `${label}.center.x`);
    assertFinite(center.y, `${label}.center.y`);
  } else {
    throw new Error(`${label}.kind is invalid.`);
  }
  const stops = paint.stops;
  assert(Array.isArray(stops) && stops.length >= 2, `${label}.stops requires at least two stops.`);
  for (const [index, stop] of stops.entries()) {
    assert(stop !== null && typeof stop === "object" && !Array.isArray(stop), `${label}.stops[${index}] is invalid.`);
    const entry = stop as Record<string, unknown>;
    assertFinite(entry.offset, `${label}.stops[${index}].offset`, 0, 1);
    assertColor(entry.color, `${label}.stops[${index}].color`);
    assertFinite(entry.opacity, `${label}.stops[${index}].opacity`, 0, 1);
  }
}

function assertBoxDecoration(value: unknown, label: string): asserts value is TextBoxDecoration {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
  const box = value as Record<string, unknown>;
  if (box.fill !== undefined) assertColorPaint(box.fill, `${label}.fill`);
  if (box.border !== undefined) {
    assert(box.border !== null && typeof box.border === "object" && !Array.isArray(box.border), `${label}.border is invalid.`);
    const b = box.border as Record<string, unknown>;
    assertColor(b.color, `${label}.border.color`);
    assertFinite(b.widthPx, `${label}.border.widthPx`, 0);
    if (b.style !== undefined) {
      assert(b.style === "solid" || b.style === "dashed" || b.style === "dotted", `${label}.border.style is invalid.`);
    }
  }
  if (box.paddingPx !== undefined) {
    assert(box.paddingPx !== null && typeof box.paddingPx === "object" && !Array.isArray(box.paddingPx), `${label}.paddingPx is invalid.`);
    const p = box.paddingPx as Record<string, unknown>;
    for (const side of ["top", "right", "bottom", "left"]) assertFinite(p[side], `${label}.paddingPx.${side}`, 0);
  }
  if (box.radiusPx !== undefined) assertFinite(box.radiusPx, `${label}.radiusPx`, 0);
  if (box.shadows !== undefined) {
    assert(Array.isArray(box.shadows), `${label}.shadows must be an array.`);
    for (const [index, s] of box.shadows.entries()) {
      assert(s !== null && typeof s === "object" && !Array.isArray(s), `${label}.shadows[${index}] is invalid.`);
      const sh = s as Record<string, unknown>;
      assertColor(sh.color, `${label}.shadows[${index}].color`);
      assertFinite(sh.offsetX, `${label}.shadows[${index}].offsetX`);
      assertFinite(sh.offsetY, `${label}.shadows[${index}].offsetY`);
      assertFinite(sh.blurPx, `${label}.shadows[${index}].blurPx`, 0);
      assertFinite(sh.spreadPx, `${label}.shadows[${index}].spreadPx`, 0);
    }
  }
}

function assertPaintLayers(paints: unknown, label: string): asserts paints is readonly TextPaintLayer[] {
  assert(Array.isArray(paints), `${label} must be an array.`);
  for (const [index, layer] of paints.entries()) {
    const l = `${label}[${index}]`;
    assert(layer !== null && typeof layer === "object" && !Array.isArray(layer), `${l} must be an object.`);
    const entry = layer as Record<string, unknown>;
    if (entry.kind === "fill") {
      assertColorPaint(entry.paint, `${l}.paint`);
    } else if (entry.kind === "stroke") {
      assertColorPaint(entry.paint, `${l}.paint`);
      assertFinite(entry.widthPx, `${l}.widthPx`, 0);
      assert(entry.placement === "center" || entry.placement === "outside", `${l}.placement is invalid.`);
    } else if (entry.kind === "shadow") {
      assertColor(entry.color, `${l}.color`);
      assertFinite(entry.offsetX, `${l}.offsetX`);
      assertFinite(entry.offsetY, `${l}.offsetY`);
      assertFinite(entry.blurPx, `${l}.blurPx`, 0);
      if (entry.spreadPx !== undefined) assertFinite(entry.spreadPx, `${l}.spreadPx`, 0);
    } else if (entry.kind === "glow") {
      assertColor(entry.color, `${l}.color`);
      assertFinite(entry.blurPx, `${l}.blurPx`, 0);
      if (entry.spreadPx !== undefined) assertFinite(entry.spreadPx, `${l}.spreadPx`, 0);
    } else if (entry.kind === "long-shadow") {
      assertColor(entry.color, `${l}.color`);
      assertFinite(entry.distancePx, `${l}.distancePx`, 0);
      assertFinite(entry.angleDeg, `${l}.angleDeg`);
      if (entry.steps !== undefined) {
        assert(typeof entry.steps === "number" && Number.isSafeInteger(entry.steps) && entry.steps >= 1, `${l}.steps is invalid.`);
      }
    } else if (entry.kind === "box") {
      assertBoxDecoration(entry.decoration, `${l}.decoration`);
    } else {
      throw new Error(`${l}.kind is invalid.`);
    }
  }
}

function assertDecoration(value: unknown, label: string): asserts value is TextDecoration | undefined {
  if (value === undefined) return;
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
  const dec = value as Record<string, unknown>;
  assert(typeof dec.line === "string" && (textDecorationLines as readonly string[]).includes(dec.line), `${label}.line is invalid.`);
  assertColor(dec.color, `${label}.color`);
  assertFinite(dec.thicknessPx, `${label}.thicknessPx`, 0);
  if (dec.offsetPx !== undefined) assertFinite(dec.offsetPx, `${label}.offsetPx`);
  if (dec.style !== undefined) {
    assert(
      dec.style === "solid" || dec.style === "double" || dec.style === "dotted" || dec.style === "dashed" || dec.style === "wavy",
      `${label}.style is invalid.`,
    );
  }
}

export type TextDocumentSpec = {
  readonly id: string;
  readonly typography: NleTextTypography;
  readonly paints: readonly TextPaintLayer[];
  readonly decoration?: TextDecoration;
  readonly children: readonly TextNode[];
};

export type ResolvedTextTree = {
  readonly typography: ClosedTextTypography;
  readonly rootBoxes: readonly TextBoxDecoration[];
  readonly runs: readonly ResolvedTextRun[];
  readonly dependencies: readonly Extract<PictureVisualDependency, { readonly kind: "font" }>[];
};

export type ResolveTextFontOptions = {
  readonly assets?: NleRenderResources["assets"];
  readonly resolveFontAsset: ResolveNleFontAsset;
  readonly rootFontSlot?: string;
};

function buildTextTree(spec: TextDocumentSpec, fontOptions?: ResolveTextFontOptions): ResolvedTextTree {
  assertIdentity(spec.id, "Text document id");
  assertNleTextTypography(spec.typography);
  assertPaintLayers(spec.paints, `Text ${spec.id} paints`);
  assertDecoration(spec.decoration, `Text ${spec.id} decoration`);
  assert(Array.isArray(spec.children) && spec.children.length > 0, `Text ${spec.id} children is empty.`);

  const dependencies = new Map<string, Extract<PictureVisualDependency, { readonly kind: "font" }>>();
  const rootSlot = fontOptions?.rootFontSlot ?? "style.font";
  const closeTypography = (typo: NleTextTypography, baseSlot: string | undefined): ClosedTextTypography => {
    const { fonts, ...styles } = typo;
    if (fontOptions === undefined) return styles;
    const hasCustomAssets = baseSlot !== undefined && collectFontSlotAssets(fontOptions.assets, baseSlot).length > 0;
    if (!hasCustomAssets && fonts === undefined) return styles;
    const resolved = resolveFontStack({
      baseSlot: baseSlot ?? "__none__",
      assets: baseSlot === undefined ? undefined : fontOptions.assets,
      ...(fonts === undefined ? {} : { fallbackFamilies: fonts }),
      ...(styles.fontWeight === undefined ? {} : { weight: styles.fontWeight }),
      ...(styles.fontStyle === undefined ? {} : { style: styles.fontStyle }),
      resolveFontAsset: fontOptions.resolveFontAsset,
    });
    for (const entry of resolved.dependencies) dependencies.set(entry.id, entry);
    return {
      ...styles,
      fontFamily: resolved.fontFamily,
      ...(resolved.usesFontFiles ? { fontSynthesis: "none" as const } : {}),
    };
  };

  const rootClosed = closeTypography(spec.typography, rootSlot);
  const rootBoxes = spec.paints.filter((p): p is Extract<TextPaintLayer, { readonly kind: "box" }> => p.kind === "box").map(p => p.decoration);
  const rootGlyphPaints = spec.paints.filter(p => p.kind !== "box");
  const seen = new Set<string>();
  const runs: ResolvedTextRun[] = [];

  const visit = (
    node: TextNode,
    parentTypo: NleTextTypography,
    parentClosed: ClosedTextTypography,
    parentFontSlot: string | undefined,
    parentPaints: readonly TextPaintLayer[],
    parentDecoration: TextDecoration | undefined,
  ): void => {
    assert(node !== null && typeof node === "object" && !Array.isArray(node), `Text node in ${spec.id} must be an object.`);
    assertIdentity(node.id, "Text node id");
    assert(!seen.has(node.id), `Text repeats node ${node.id}.`);
    seen.add(node.id);
    if (node.kind === "break") {
      runs.push({ kind: "break", id: node.id });
      return;
    }
    const style = node.style;
    if (style?.typography !== undefined) assertNleTextTypography(style.typography);
    if (style?.paints !== undefined) assertPaintLayers(style.paints, `Text node ${node.id} paints`);
    if (style?.decoration !== undefined) assertDecoration(style.decoration, `Text node ${node.id} decoration`);
    if (style?.inlineAdvancePx !== undefined) assertFinite(style.inlineAdvancePx, `Text node ${node.id} inlineAdvancePx`, 0);

    const nodeSlot = `nodes.${node.id}.font`;
    const hasNodeFontAssets = fontOptions !== undefined && collectFontSlotAssets(fontOptions.assets, nodeSlot).length > 0;
    const activeFontSlot = hasNodeFontAssets
      ? nodeSlot
      : style?.typography?.fonts !== undefined
        ? undefined
        : parentFontSlot;
    const mergedTypo = style?.typography === undefined ? parentTypo : { ...parentTypo, ...style.typography };
    const closedTypo = (style?.typography === undefined && !hasNodeFontAssets)
      ? parentClosed
      : closeTypography(mergedTypo, activeFontSlot);
    const activePaints = style?.paints ?? parentPaints;
    const activeDecoration = style?.decoration ?? parentDecoration;

    if (node.kind === "group") {
      assert(Array.isArray(node.children) && node.children.length > 0, `Text group ${node.id} is empty.`);
      for (const child of node.children) visit(child, mergedTypo, closedTypo, activeFontSlot, activePaints, activeDecoration);
      return;
    }
    assert(node.kind === "text" && typeof node.text === "string", `Text node ${node.id} requires text.`);
    runs.push({
      kind: "text",
      id: node.id,
      text: node.text,
      typography: closedTypo,
      paints: activePaints,
      ...(activeDecoration === undefined ? {} : { decoration: activeDecoration }),
      ...(style?.inlineAdvancePx === undefined ? {} : { inlineAdvancePx: style.inlineAdvancePx }),
    });
  };

  for (const child of spec.children) {
    visit(child, spec.typography, rootClosed, rootSlot, rootGlyphPaints, spec.decoration);
  }
  return {
    typography: rootClosed,
    rootBoxes,
    runs,
    dependencies: [...dependencies.values()],
  };
}

export function assertTextDocument(spec: TextDocumentSpec): void {
  buildTextTree(spec);
}

export function resolveTextTree(spec: TextDocumentSpec, fontOptions: ResolveTextFontOptions): ResolvedTextTree {
  return buildTextTree(spec, fontOptions);
}
