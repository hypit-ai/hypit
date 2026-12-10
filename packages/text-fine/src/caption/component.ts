import { htmlLineUnionRuntime, htmlTextBackdropCss, type HtmlPictureOutset, type HtmlTextDecoration, type HtmlTextPaintLayer, type HtmlVisual } from "@hypit/picture-program";
import { assertNleTextTypography, nleTextFragment, type NleTextNode, type NleTextTypography, type ResolveNleTextFont } from "@hypit/nle/delivery";
import { captionFineHtmlRuntime } from "./runtime.js";
import { readCaptionContent, type CaptionPart, type CaptionSegment } from "./content.js";
import { captionSegmentsInPlaybackOrder } from "./timing.js";

export const oneShotMotions = [
  "none", "fade", "pop", "scale", "spring", "bounce", "elastic", "stamp", "tilt", "zoom-blur",
  "flip-x", "flip-y", "spin", "squash", "stretch", "slide-left", "slide-right", "slide-up",
  "slide-down", "blur-in", "wipe-left", "wipe-right", "wipe-up", "wipe-down",
] as const;

export type CaptionOneShotMotion = typeof oneShotMotions[number];

export type CaptionMotionRate = {
  readonly numerator: number;
  readonly denominator: number;
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be a record.`);
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const allowed = new Set(keys);
  for (const name of Object.keys(value)) {
    assert(allowed.has(name), `${label} field ${name} is unknown.`);
  }
}

function optionalNumber(value: unknown, fallback: number, label: string, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  assert(typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum, `${label} is invalid.`);
  return value;
}

function optionalInteger(value: unknown, fallback: number, label: string, minimum: number, maximum: number): number {
  const result = optionalNumber(value, fallback, label, minimum, maximum);
  assert(Number.isSafeInteger(result), `${label} must be an integer.`);
  return result;
}

function optionalColor(value: unknown, fallback: string, label: string): string {
  if (value === undefined) return fallback;
  assert(typeof value === "string" && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/iu.test(value), `${label} is invalid.`);
  return value;
}

function alphaHex(value: string, opacity: number): string {
  const authored = value.length === 9 ? Number.parseInt(value.slice(7, 9), 16) / 255 : 1;
  const alpha = Math.round(Math.max(0, Math.min(1, authored * opacity)) * 255)
    .toString(16).padStart(2, "0");
  return `${value.slice(0, 7)}${alpha}`;
}

function optionalChoice<T extends string>(value: unknown, fallback: T, choices: readonly T[], label: string): T {
  if (value === undefined) return fallback;
  assert(typeof value === "string" && (choices as readonly string[]).includes(value), `${label} is invalid.`);
  return value as T;
}

function box(value: unknown, active: boolean) {
  const input = value === undefined ? {} : record(value, active ? "Fine Caption activeBox" : "Fine Caption cueBox");
  exactKeys(input, active
    ? ["mode", "continuity", "background", "borderColor", "borderWidth", "borderRadius", "paddingX", "paddingY",
      "shadow", "enter", "exit", "transitionFrames"]
    : ["continuity", "background", "borderColor", "borderWidth", "borderRadius", "paddingX", "paddingY", "shadow"],
  active ? "Fine Caption activeBox" : "Fine Caption cueBox");
  const shadowInput = input.shadow === undefined ? {} : record(input.shadow, active ? "Fine Caption activeBox shadow" : "Fine Caption cueBox shadow");
  exactKeys(shadowInput, ["blur", "color", "offsetX", "offsetY", "opacity", "spread"], active ? "Fine Caption activeBox shadow" : "Fine Caption cueBox shadow");
  return {
    ...(active ? {
      mode: optionalChoice(input.mode, "off", ["off", "current", "trail"] as const, "Fine Caption activeBox mode"),
      enter: optionalChoice(input.enter, "none", oneShotMotions, "Fine Caption activeBox enter"),
      exit: optionalChoice(input.exit, "none", oneShotMotions, "Fine Caption activeBox exit"),
      transitionFrames: optionalInteger(input.transitionFrames, 0, "Fine Caption activeBox transitionFrames", 0, 120),
    } : {}),
    continuity: optionalChoice(input.continuity, "isolated", ["isolated", "joined"] as const, "Fine Caption box continuity"),
    background: optionalColor(input.background, active ? "#ffd54a" : "#00000000", active ? "Fine Caption activeBox background" : "Fine Caption cueBox background"),
    borderColor: optionalColor(input.borderColor, "#00000000", active ? "Fine Caption activeBox borderColor" : "Fine Caption cueBox borderColor"),
    borderWidth: optionalNumber(input.borderWidth, 0, "Fine Caption box borderWidth", 0, 40),
    borderRadius: optionalNumber(input.borderRadius, active ? 8 : 0, "Fine Caption box borderRadius", 0, 200),
    paddingX: optionalNumber(input.paddingX, 0, "Fine Caption box paddingX", 0, 200),
    paddingY: optionalNumber(input.paddingY, 0, "Fine Caption box paddingY", 0, 200),
    shadow: {
      color: optionalColor(shadowInput.color, "#000000", "Fine Caption box shadow color"),
      opacity: optionalNumber(shadowInput.opacity, 0, "Fine Caption box shadow opacity", 0, 1),
      blur: optionalNumber(shadowInput.blur, 0, "Fine Caption box shadow blur", 0, 200),
      offsetX: optionalNumber(shadowInput.offsetX, 0, "Fine Caption box shadow offsetX", -200, 200),
      offsetY: optionalNumber(shadowInput.offsetY, 0, "Fine Caption box shadow offsetY", -200, 200),
      spread: optionalNumber(shadowInput.spread, 0, "Fine Caption box shadow spread", 0, 100),
    },
  };
}

type CaptionUnderlineStyle = {
  readonly mode: "off" | "always" | "current" | "trail";
  readonly color: string;
  readonly thickness: number;
  readonly offset: number;
  readonly style: "solid" | "double" | "dotted" | "dashed" | "wavy";
};

function underline(value: unknown, active: boolean, fallbackColor: string): CaptionUnderlineStyle {
  const label = active ? "Fine Caption activeUnderline" : "Fine Caption underline";
  const input = value === undefined ? {} : record(value, label);
  exactKeys(input, ["color", "mode", "offset", "style", "thickness"], label);
  return {
    mode: active
      ? optionalChoice(input.mode, "off", ["off", "current", "trail"] as const, `${label} mode`)
      : optionalChoice(input.mode, "off", ["off", "always"] as const, `${label} mode`),
    color: optionalColor(input.color, fallbackColor, `${label} color`),
    thickness: optionalNumber(input.thickness, active ? 3 : 2, `${label} thickness`, 0, 40),
    offset: optionalNumber(input.offset, 4, `${label} offset`, -100, 100),
    style: optionalChoice(input.style, "solid", ["solid", "double", "dotted", "dashed", "wavy"] as const, `${label} style`),
  };
}

type AttributeFace = {
  readonly attribute: string;
  readonly value: string | number | boolean;
  readonly typography: NleTextTypography;
};

function attributes(value: unknown): readonly AttributeFace[] {
  if (value === undefined) return [];
  assert(Array.isArray(value), "Fine Caption attributeFaces must be an array.");
  return value.map((item, index) => {
    const input = record(item, `Fine Caption attributeFaces.${index}`);
    exactKeys(input, ["attribute", "value", "typography"], `Fine Caption attributeFaces.${index}`);
    assert(typeof input.attribute === "string" && input.attribute.trim().length > 0, `Fine Caption attributeFaces.${index}.attribute is invalid.`);
    assert(typeof input.value === "string" || typeof input.value === "number" || typeof input.value === "boolean", `Fine Caption attributeFaces.${index}.value is invalid.`);
    assertNleTextTypography(input.typography);
    return { attribute: input.attribute, value: input.value, typography: input.typography };
  });
}

function wordTypography(word: CaptionPart, faces: readonly AttributeFace[]): NleTextTypography | undefined {
  let typography: NleTextTypography = {};
  for (const face of faces) {
    if (!(word.attributes ?? []).some(attribute => attribute.name === face.attribute && attribute.value === face.value)) continue;
    typography = { ...typography, ...face.typography };
  }
  return Object.keys(typography).length === 0 ? undefined : typography;
}

function captionTextNodes(
  parts: readonly CaptionPart[],
  faces: readonly AttributeFace[],
  segments: readonly CaptionSegment[] = [],
) {
  const nodes: NleTextNode[] = [];
  const paintRuns = new Map<string, { readonly id: string; readonly text: string }[]>();
  const underlineSpaces = new Map<string, string[]>();
  let lineCount = 1;
  const breakLine = () => {
    nodes.push({ kind: "break", id: `caption-newline-${nodes.length}` });
    lineCount++;
  };
  const lineBreak = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/u;
  const segmentForIntraSpace = (partIndex: number): string | undefined => {
    for (const seg of segments) {
      if (partIndex > seg.start && partIndex < seg.end) return seg.id;
    }
    return undefined;
  };
  for (const [partIndex, part] of parts.entries()) {
    const { segment, text } = part;
    const typography = wordTypography(part, faces);
    if (segment === undefined) {
      const ownerSegment = segmentForIntraSpace(partIndex);
      for (const space of text.split(/(\r\n|[\r\n\v\f\u0085\u2028\u2029])/u).filter(Boolean)) {
        if (lineBreak.test(space)) breakLine();
        else {
          const id = `caption-space-${nodes.length}`;
          nodes.push({
            kind: "text", id, text: space,
            style: { paints: [], ...(typography === undefined ? {} : { typography }) },
          });
          if (ownerSegment !== undefined) {
            let owned = underlineSpaces.get(ownerSegment);
            if (owned === undefined) {
              owned = [];
              underlineSpaces.set(ownerSegment, owned);
            }
            owned.push(id);
          }
        }
      }
      continue;
    }
    const id = `caption-run-${nodes.length}`;
    nodes.push({ kind: "text", id, text, ...(typography === undefined ? {} : { style: { typography } }) });
    let runs = paintRuns.get(segment);
    if (runs === undefined) {
      runs = [];
      paintRuns.set(segment, runs);
    }
    runs.push({ id, text });
  }
  return { nodes, paintRuns, underlineSpaces, lineCount };
}

function assertCaptionLineCount(lineCount: number, maxLines?: number): void {
  assert(maxLines === undefined || lineCount <= maxLines,
    `Fine Caption constructs ${lineCount} structural lines but maxLines is ${maxLines}.`);
}

export function validateCaptionLineLimit(parts: readonly CaptionPart[], style: Record<string, unknown>): void {
  if (style.maxLines !== undefined) {
    const maxLines = typeof style.maxLines === "number" ? style.maxLines : undefined;
    assertCaptionLineCount(captionTextNodes(parts, []).lineCount, maxLines);
  }
}

export const captionTypographyDefaults = {
  fonts: ["system-ui", "sans-serif"],
  fontSizePx: 58, fontWeight: 800, fontStyle: "normal" as const, lineHeight: 1.05,
  letterSpacingPx: 0, wordSpacingPx: 0, direction: "ltr" as const, writingMode: "horizontal-tb" as const,
  textTransform: "none" as const, variantCaps: "normal" as const, kerning: "auto" as const,
};

export function captionMotionRate(value: unknown): CaptionMotionRate {
  const rate = record(value, "Fine Caption motionRate");
  exactKeys(rate, ["numerator", "denominator"], "Fine Caption motionRate");
  assert(typeof rate.numerator === "number" && Number.isSafeInteger(rate.numerator) && rate.numerator > 0
    && typeof rate.denominator === "number" && Number.isSafeInteger(rate.denominator) && rate.denominator > 0,
  "Fine Caption motionRate requires positive integer numerator and denominator.");
  return { numerator: rate.numerator, denominator: rate.denominator };
}

type PaintInput = {
  readonly color: string;
  readonly opacity: number;
  readonly gradient?: { readonly from: string; readonly to: string; readonly angleDeg: number };
  readonly outline: { readonly color: string; readonly width: number };
  readonly shadow: { readonly color: string; readonly blur: number; readonly offsetX: number; readonly offsetY: number; readonly spread: number };
  readonly glow: { readonly color: string; readonly opacity: number; readonly blur: number; readonly spread: number };
  readonly longShadow: { readonly color: string; readonly opacity: number; readonly distance: number; readonly angleDeg: number; readonly steps: number };
};

export function compileCaptionFine(
  source: { readonly id: string; readonly parameters: unknown },
  resolveTextFont: ResolveNleTextFont,
): HtmlVisual {
  const parameters = record(source.parameters, `Fine Caption ${source.id} parameters`);
  exactKeys(parameters, ["caption", "style"], `Fine Caption ${source.id} parameters`);
  const { parts, segments } = readCaptionContent(parameters.caption, `Fine Caption ${source.id}`);
  const timed = captionSegmentsInPlaybackOrder(segments);
  const style = record(parameters.style, `Fine Caption ${source.id} style`);
  const item = { id: source.id };
  exactKeys(style, [
    "color", "typography",
    "textAlign", "maxLines", "outlineColor", "outlineWidth",
    "shadowColor", "shadowBlur", "shadowOffsetX",
    "shadowOffsetY", "shadowSpread", "glow", "longShadow", "gradient", "opacity",
    "cueBox", "activeBox", "karaoke", "activePaint", "motionRate", "atom", "activeResponse", "loop",
    "slideDistance", "attributeFaces",
    "underline", "activeUnderline", "strikethrough",
  ], `NLE Fine Caption ${item.id} style`);
  assert(style.strikethrough === undefined || typeof style.strikethrough === "boolean",
    `Fine Caption ${item.id} strikethrough is invalid.`);
  const color = optionalColor(style.color, "#ffffff", "Fine Caption color");
  const opacity = optionalNumber(style.opacity, 1, "Fine Caption opacity", 0, 1);
  const authoredTypography = style.typography ?? {};
  assertNleTextTypography(authoredTypography);
  const typography: NleTextTypography = { ...captionTypographyDefaults, ...authoredTypography };
  const direction = typography.direction ?? "ltr";
  const textAlign = optionalChoice(style.textAlign, "center", ["left", "center", "right"] as const, "Fine Caption textAlign");
  const maxLines = style.maxLines === undefined ? undefined
    : optionalInteger(style.maxLines, 1, "Fine Caption maxLines", 1, 1_000);
  const outlineColor = optionalColor(style.outlineColor, "#000000", "Fine Caption outlineColor");
  const outlineWidth = optionalNumber(style.outlineWidth, 0, "Fine Caption outlineWidth", 0, 40);
  const shadowColor = optionalColor(style.shadowColor, "#00000000", "Fine Caption shadowColor");
  const shadowBlur = optionalNumber(style.shadowBlur, 0, "Fine Caption shadowBlur", 0, 100);
  const shadowOffsetX = optionalNumber(style.shadowOffsetX, 0, "Fine Caption shadowOffsetX", -100, 100);
  const shadowOffsetY = optionalNumber(style.shadowOffsetY, 0, "Fine Caption shadowOffsetY", -100, 100);
  const shadowSpread = optionalNumber(style.shadowSpread, 0, "Fine Caption shadowSpread", 0, 100);
  const gradientInput = style.gradient === undefined ? undefined : record(style.gradient, "Fine Caption gradient");
  if (gradientInput !== undefined) exactKeys(gradientInput, ["angleDeg", "from", "to"], "Fine Caption gradient");
  const gradient = gradientInput === undefined ? undefined : {
    from: optionalColor(gradientInput.from, color, "Fine Caption gradient.from"),
    to: optionalColor(gradientInput.to, color, "Fine Caption gradient.to"),
    angleDeg: optionalNumber(gradientInput.angleDeg, 90, "Fine Caption gradient.angleDeg", -3600, 3600),
  };
  const glowInput = style.glow === undefined ? {} : record(style.glow, "Fine Caption glow");
  exactKeys(glowInput, ["blur", "color", "opacity", "spread"], "Fine Caption glow");
  const glow = {
    color: optionalColor(glowInput.color, color, "Fine Caption glow.color"),
    opacity: optionalNumber(glowInput.opacity, 0, "Fine Caption glow.opacity", 0, 1),
    blur: optionalNumber(glowInput.blur, 0, "Fine Caption glow.blur", 0, 200),
    spread: optionalNumber(glowInput.spread, 0, "Fine Caption glow.spread", 0, 100),
  };
  const longShadowInput = style.longShadow === undefined ? {} : record(style.longShadow, "Fine Caption longShadow");
  exactKeys(longShadowInput, ["angleDeg", "color", "distance", "opacity", "steps"], "Fine Caption longShadow");
  const longShadowDistance = optionalNumber(longShadowInput.distance, 0, "Fine Caption longShadow.distance", 0, 500);
  const longShadow = {
    color: optionalColor(longShadowInput.color, "#000000", "Fine Caption longShadow.color"),
    opacity: optionalNumber(longShadowInput.opacity, 0, "Fine Caption longShadow.opacity", 0, 1),
    distance: longShadowDistance,
    angleDeg: optionalNumber(longShadowInput.angleDeg, 45, "Fine Caption longShadow.angleDeg", -3600, 3600),
    steps: optionalInteger(longShadowInput.steps, Math.min(32, Math.max(1, Math.ceil(longShadowDistance))), "Fine Caption longShadow.steps", 1, 128),
  };
  const cueBox = box(style.cueBox, false);
  const activeBox = box(style.activeBox, true);
  const karaokeInput = style.karaoke === undefined ? {} : record(style.karaoke, "Fine Caption karaoke");
  exactKeys(karaokeInput, ["mode", "transition", "activeColor"], "Fine Caption karaoke");
  const karaoke = {
    mode: optionalChoice(karaokeInput.mode, "off", ["off", "current", "trail"] as const, "Fine Caption karaoke mode"),
    transition: optionalChoice(karaokeInput.transition, "step", ["step", "wipe"] as const, "Fine Caption karaoke transition"),
    activeColor: optionalColor(karaokeInput.activeColor, "#ffd54a", "Fine Caption activeColor"),
  };
  const activePaintInput = style.activePaint === undefined ? {} : record(style.activePaint, "Fine Caption activePaint");
  exactKeys(activePaintInput, [
    "color", "gradient", "glow", "longShadow", "opacity", "outlineColor", "outlineWidth",
    "shadowBlur", "shadowColor", "shadowOffsetX", "shadowOffsetY", "shadowSpread",
  ], "Fine Caption activePaint");
  const activeColor = optionalColor(activePaintInput.color, karaoke.activeColor, "Fine Caption activePaint.color");
  const activeOpacity = optionalNumber(activePaintInput.opacity, opacity, "Fine Caption activePaint.opacity", 0, 1);
  const activeGradientInput = activePaintInput.gradient === undefined || activePaintInput.gradient === null
    ? undefined : record(activePaintInput.gradient, "Fine Caption activePaint.gradient");
  if (activeGradientInput !== undefined) {
    exactKeys(activeGradientInput, ["angleDeg", "from", "to"], "Fine Caption activePaint.gradient");
  }
  const activeGradient = activeGradientInput === undefined ? undefined : {
    from: optionalColor(activeGradientInput.from, activeColor, "Fine Caption activePaint.gradient.from"),
    to: optionalColor(activeGradientInput.to, activeColor, "Fine Caption activePaint.gradient.to"),
    angleDeg: optionalNumber(activeGradientInput.angleDeg, 90, "Fine Caption activePaint.gradient.angleDeg", -3600, 3600),
  };
  const activeOutlineColor = optionalColor(activePaintInput.outlineColor, outlineColor, "Fine Caption activePaint.outlineColor");
  const activeOutlineWidth = optionalNumber(activePaintInput.outlineWidth, outlineWidth, "Fine Caption activePaint.outlineWidth", 0, 40);
  const activeShadowColor = optionalColor(activePaintInput.shadowColor, shadowColor, "Fine Caption activePaint.shadowColor");
  const activeShadowBlur = optionalNumber(activePaintInput.shadowBlur, shadowBlur, "Fine Caption activePaint.shadowBlur", 0, 100);
  const activeShadowOffsetX = optionalNumber(activePaintInput.shadowOffsetX, shadowOffsetX, "Fine Caption activePaint.shadowOffsetX", -100, 100);
  const activeShadowOffsetY = optionalNumber(activePaintInput.shadowOffsetY, shadowOffsetY, "Fine Caption activePaint.shadowOffsetY", -100, 100);
  const activeShadowSpread = optionalNumber(activePaintInput.shadowSpread, shadowSpread, "Fine Caption activePaint.shadowSpread", 0, 100);
  const activeGlowInput = activePaintInput.glow === undefined ? undefined : record(activePaintInput.glow, "Fine Caption activePaint.glow");
  if (activeGlowInput !== undefined) exactKeys(activeGlowInput, ["blur", "color", "opacity", "spread"], "Fine Caption activePaint.glow");
  const activeGlow = {
    color: optionalColor(activeGlowInput?.color, glow.color, "Fine Caption activePaint.glow.color"),
    opacity: optionalNumber(activeGlowInput?.opacity, glow.opacity, "Fine Caption activePaint.glow.opacity", 0, 1),
    blur: optionalNumber(activeGlowInput?.blur, glow.blur, "Fine Caption activePaint.glow.blur", 0, 200),
    spread: optionalNumber(activeGlowInput?.spread, glow.spread, "Fine Caption activePaint.glow.spread", 0, 100),
  };
  const activeLongShadowInput = activePaintInput.longShadow === undefined
    ? undefined : record(activePaintInput.longShadow, "Fine Caption activePaint.longShadow");
  if (activeLongShadowInput !== undefined) {
    exactKeys(activeLongShadowInput, ["angleDeg", "color", "distance", "opacity", "steps"], "Fine Caption activePaint.longShadow");
  }
  const activeLongShadowDistance = optionalNumber(activeLongShadowInput?.distance, longShadow.distance, "Fine Caption activePaint.longShadow.distance", 0, 500);
  const activeLongShadow = {
    color: optionalColor(activeLongShadowInput?.color, longShadow.color, "Fine Caption activePaint.longShadow.color"),
    opacity: optionalNumber(activeLongShadowInput?.opacity, longShadow.opacity, "Fine Caption activePaint.longShadow.opacity", 0, 1),
    distance: activeLongShadowDistance,
    angleDeg: optionalNumber(activeLongShadowInput?.angleDeg, longShadow.angleDeg, "Fine Caption activePaint.longShadow.angleDeg", -3600, 3600),
    steps: optionalInteger(activeLongShadowInput?.steps, Math.min(32, Math.max(1, Math.ceil(activeLongShadowDistance))), "Fine Caption activePaint.longShadow.steps", 1, 128),
  };
  const motionRate = captionMotionRate(style.motionRate);
  const atomInput = style.atom === undefined ? {} : record(style.atom, "Fine Caption atom");
  exactKeys(atomInput, ["enter", "enterFrames", "exit", "exitFrames", "reveal"], "Fine Caption atom");
  const atom = {
    enter: optionalChoice(atomInput.enter, "none", oneShotMotions, "Fine Caption atom.enter"),
    enterFrames: optionalInteger(atomInput.enterFrames, 0, "Fine Caption atom.enterFrames", 0, 120),
    exit: optionalChoice(atomInput.exit, "none", oneShotMotions, "Fine Caption atom.exit"),
    exitFrames: optionalInteger(atomInput.exitFrames, 0, "Fine Caption atom.exitFrames", 0, 120),
    reveal: optionalChoice(atomInput.reveal, "all", ["all", "on-start", "typewriter"] as const, "Fine Caption atom.reveal"),
  };
  const responseInput = style.activeResponse === undefined ? {} : record(style.activeResponse, "Fine Caption activeResponse");
  exactKeys(responseInput, ["frames", "kind", "scale"], "Fine Caption activeResponse");
  const activeResponse = {
    kind: optionalChoice(responseInput.kind, "none", oneShotMotions, "Fine Caption activeResponse.kind"),
    frames: optionalInteger(responseInput.frames, 6, "Fine Caption activeResponse.frames", 0, 120),
    scale: optionalNumber(responseInput.scale, 1.08, "Fine Caption activeResponse.scale", 0.01, 10),
  };
  const loopInput = style.loop === undefined ? {} : record(style.loop, "Fine Caption loop");
  exactKeys(loopInput, ["intensity", "kind", "periodFrames", "target"], "Fine Caption loop");
  const loop = {
    kind: optionalChoice(loopInput.kind, "none", ["none", "shake", "wobble", "glow-pulse", "breathe", "float", "pulse", "flicker"] as const, "Fine Caption loop.kind"),
    target: optionalChoice(loopInput.target, "cue", ["cue", "active-atom"] as const, "Fine Caption loop.target"),
    periodFrames: optionalInteger(loopInput.periodFrames, 12, "Fine Caption loop.periodFrames", 1, 600),
    intensity: optionalNumber(loopInput.intensity, 1, "Fine Caption loop.intensity", 0, 100),
  };
  const slideDistance = optionalNumber(style.slideDistance, 24, "Fine Caption slideDistance", 0, 1000);
  const attributeFaces = attributes(style.attributeFaces);
  const baseUnderline = underline(style.underline, false, color);
  const activeUnderline = underline(style.activeUnderline, true, karaoke.activeColor);

  const paintLayers = (value: PaintInput): HtmlTextPaintLayer[] => [
    ...(value.longShadow.opacity > 0 && value.longShadow.distance > 0 ? [{
      kind: "long-shadow" as const,
      color: alphaHex(value.longShadow.color, value.longShadow.opacity),
      distancePx: value.longShadow.distance,
      angleDeg: value.longShadow.angleDeg,
      steps: value.longShadow.steps,
    }] : []),
    ...(value.glow.opacity > 0 && (value.glow.blur > 0 || value.glow.spread > 0) ? [{
      kind: "glow" as const,
      color: alphaHex(value.glow.color, value.glow.opacity),
      blurPx: value.glow.blur,
      spreadPx: value.glow.spread,
    }] : []),
    ...(value.shadow.color !== "#00000000"
      && (value.shadow.blur > 0 || value.shadow.offsetX !== 0
        || value.shadow.offsetY !== 0 || value.shadow.spread > 0) ? [{
        kind: "shadow" as const,
        color: value.shadow.color,
        offsetX: value.shadow.offsetX,
        offsetY: value.shadow.offsetY,
        blurPx: value.shadow.blur,
        spreadPx: value.shadow.spread,
      }] : []),
    ...(value.outline.width > 0 ? [{
      kind: "stroke" as const,
      paint: { kind: "solid" as const, color: value.outline.color },
      widthPx: value.outline.width,
      placement: "outside" as const,
    }] : []),
    {
      kind: "fill" as const,
      paint: value.gradient === undefined
        ? { kind: "solid" as const, color: alphaHex(value.color, 1) }
        : {
          kind: "linear-gradient" as const,
          angleDeg: value.gradient.angleDeg,
          stops: [
            { offset: 0, color: value.gradient.from, opacity: 1 },
            { offset: 1, color: value.gradient.to, opacity: 1 },
          ],
        },
    },
  ];

  const basePaints = paintLayers({
    color, opacity, ...(gradient === undefined ? {} : { gradient }),
    outline: { color: outlineColor, width: outlineWidth },
    shadow: { color: shadowColor, blur: shadowBlur, offsetX: shadowOffsetX, offsetY: shadowOffsetY, spread: shadowSpread },
    glow, longShadow,
  });
  const activePaints = paintLayers({
    color: activeColor, opacity: activeOpacity,
    ...(activeGradient === undefined ? {} : { gradient: activeGradient }),
    outline: { color: activeOutlineColor, width: activeOutlineWidth },
    shadow: { color: activeShadowColor, blur: activeShadowBlur, offsetX: activeShadowOffsetX, offsetY: activeShadowOffsetY, spread: activeShadowSpread },
    glow: activeGlow, longShadow: activeLongShadow,
  });

  const { nodes: textNodes, paintRuns, underlineSpaces, lineCount } = captionTextNodes(parts, attributeFaces, segments);
  assertCaptionLineCount(lineCount, maxLines);

  const decoration = (value: CaptionUnderlineStyle): HtmlTextDecoration | undefined => value.mode === "off"
    ? undefined
    : { line: "underline", color: value.color, thicknessPx: value.thickness, offsetPx: value.offset, style: value.style };
  const underlineDecoration = decoration(baseUnderline);
  const baseDecoration: HtmlTextDecoration | undefined = style.strikethrough !== true ? underlineDecoration
    : underlineDecoration === undefined ? { line: "line-through", color, thicknessPx: 2 }
    : { ...underlineDecoration, line: "underline line-through" };

  const text = nleTextFragment({
    id: `${item.id}-text-base`, typography, paints: basePaints,
    ...(baseDecoration === undefined ? {} : { decoration: baseDecoration }),
    children: textNodes,
  }, resolveTextFont);
  const activeText = karaoke.mode === "off" ? undefined : nleTextFragment({
    id: `${item.id}-text-active`, typography, paints: activePaints, children: textNodes,
  }, resolveTextFont);
  const activeUnderlineDecoration = decoration(activeUnderline);
  const activeUnderlineText = activeUnderline.mode === "off" ? undefined : nleTextFragment({
    id: `${item.id}-text-active-underline`, typography,
    paints: [{ kind: "fill", paint: { kind: "solid", color: "#00000000" } }],
    ...(activeUnderlineDecoration === undefined ? {} : { decoration: activeUnderlineDecoration }),
    children: textNodes,
  }, resolveTextFont);

  const layer = (name: string, fragment: { readonly html: string } | undefined, layerOpacity = 1) => fragment === undefined ? ""
    : `<div data-caption-text-layer="${name}" style="opacity:${layerOpacity}">${fragment.html}</div>`;
  const { paddingX, paddingY, borderWidth, borderColor, borderRadius, background, shadow: cueShadow } = cueBox;
  const cueBackdrop = cueBox.continuity === "isolated" ? `
:scope>[data-caption-cue]::before{content:"";z-index:0;${htmlTextBackdropCss({
    fill: { kind: "solid", color: background },
    paddingPx: { top: paddingY, right: paddingX, bottom: paddingY, left: paddingX },
    border: { widthPx: borderWidth, color: borderColor },
    radiusPx: borderRadius,
    shadows: cueShadow.opacity <= 0 ? [] : [{
      color: alphaHex(cueShadow.color, cueShadow.opacity), offsetX: cueShadow.offsetX, offsetY: cueShadow.offsetY,
      blurPx: cueShadow.blur, spreadPx: cueShadow.spread,
    }],
  })}}` : "";
  const trailingLine = textNodes.at(-1)?.kind === "break"
    ? ':scope [data-hypit-text-fragment]::after{content:"\\200b"}' : "";

  let outLeft = 0, outRight = 0, outTop = 0, outBottom = 0;
  const expand = (left: number, right: number, top: number, bottom: number) => {
    outLeft = Math.max(outLeft, Math.max(0, left));
    outRight = Math.max(outRight, Math.max(0, right));
    outTop = Math.max(outTop, Math.max(0, top));
    outBottom = Math.max(outBottom, Math.max(0, bottom));
  };
  const expandBox = (b: typeof cueBox, enabled: boolean, overshootPx = 0) => {
    if (!enabled) return;
    const s = b.shadow.opacity > 0 ? b.shadow : undefined;
    const sb = s ? s.blur * 2 + s.spread : 0;
    const sxL = s ? Math.max(0, sb - s.offsetX) : 0;
    const sxR = s ? Math.max(0, sb + s.offsetX) : 0;
    const syT = s ? Math.max(0, sb - s.offsetY) : 0;
    const syB = s ? Math.max(0, sb + s.offsetY) : 0;
    const bw = b.borderWidth / 2;
    expand(b.paddingX + bw + sxL + overshootPx, b.paddingX + bw + sxR + overshootPx,
      b.paddingY + bw + syT + overshootPx, b.paddingY + bw + syB + overshootPx);
  };
  const fontSizePx = typography.fontSizePx ?? captionTypographyDefaults.fontSizePx;
  const cueVisible = background.slice(7, 9) !== "00" || borderWidth > 0 || cueShadow.opacity > 0;
  expandBox(cueBox, cueVisible);
  const motionOvershoot = (kind: CaptionOneShotMotion) => {
    if (kind === "none" || kind === "fade" || kind.startsWith("wipe-")) return 0;
    if (kind.startsWith("slide-")) return slideDistance;
    if (kind === "blur-in" || kind === "zoom-blur") return 36 + fontSizePx * 0.25;
    if (kind === "stamp" || kind === "stretch" || kind === "squash") return fontSizePx * 0.45;
    return fontSizePx * 0.25;
  };
  expandBox(
    activeBox,
    activeBox.mode !== "off",
    Math.max(motionOvershoot(activeBox.enter ?? "none"), motionOvershoot(activeBox.exit ?? "none")),
  );
  let paintL = 4, paintR = 4, paintT = 4, paintB = 4;
  const expandPaint = (left: number, right: number, top: number, bottom: number) => {
    paintL = Math.max(paintL, Math.max(0, left) + 4);
    paintR = Math.max(paintR, Math.max(0, right) + 4);
    paintT = Math.max(paintT, Math.max(0, top) + 4);
    paintB = Math.max(paintB, Math.max(0, bottom) + 4);
  };
  for (const paint of [...basePaints, ...activePaints]) {
    if (paint.kind === "stroke") {
      expand(paint.widthPx, paint.widthPx, paint.widthPx, paint.widthPx);
      expandPaint(paint.widthPx, paint.widthPx, paint.widthPx, paint.widthPx);
    } else if (paint.kind === "shadow") {
      const r = paint.blurPx * 2 + (paint.spreadPx ?? 0);
      expand(r - paint.offsetX, r + paint.offsetX, r - paint.offsetY, r + paint.offsetY);
      expandPaint(r - paint.offsetX, r + paint.offsetX, r - paint.offsetY, r + paint.offsetY);
    } else if (paint.kind === "glow") {
      const r = paint.blurPx * 2 + (paint.spreadPx ?? 0);
      expand(r, r, r, r);
      expandPaint(r, r, r, r);
    } else if (paint.kind === "long-shadow") {
      const rad = (paint.angleDeg * Math.PI) / 180;
      const dx = Math.cos(rad) * paint.distancePx;
      const dy = Math.sin(rad) * paint.distancePx;
      expand(-dx, dx, -dy, dy);
      expandPaint(-dx, dx, -dy, dy);
    }
  }
  const underlinePad = Math.max(
    baseUnderline.mode === "off" ? 0 : baseUnderline.thickness + Math.max(0, baseUnderline.offset),
    activeUnderline.mode === "off" ? 0 : activeUnderline.thickness + Math.max(0, activeUnderline.offset),
  );
  if (underlinePad > 0) {
    expand(0, 0, 0, underlinePad);
    expandPaint(0, 0, 0, underlinePad + 2);
  }
  const computeBoxPad = (b: typeof cueBox) => {
    const s = b.shadow.opacity > 0 ? b.shadow : undefined;
    const sb = s ? s.blur * 2 + s.spread : 0;
    const bw = b.borderWidth / 2 + 2;
    return {
      left: Math.ceil(b.paddingX + bw + (s ? Math.max(0, sb - s.offsetX) : 0)),
      right: Math.ceil(b.paddingX + bw + (s ? Math.max(0, sb + s.offsetX) : 0)),
      top: Math.ceil(b.paddingY + bw + (s ? Math.max(0, sb - s.offsetY) : 0)),
      bottom: Math.ceil(b.paddingY + bw + (s ? Math.max(0, sb + s.offsetY) : 0)),
    };
  };
  const atomBleed = Math.max(motionOvershoot(atom.enter), motionOvershoot(atom.exit));
  const responseBleed = activeResponse.kind === "none" ? 0
    : Math.max(motionOvershoot(activeResponse.kind), Math.max(0, activeResponse.scale - 1) * fontSizePx);
  const loopBleed = loop.kind === "none" ? 0
    : loop.kind === "glow-pulse" ? Math.max(glow.blur, activeGlow.blur, 8) * 2 * loop.intensity
    : Math.max(8, fontSizePx * 0.15) * loop.intensity;
  const extraBleed = Math.max(atomBleed, responseBleed, loopBleed);
  if (extraBleed > 0) expand(extraBleed, extraBleed, extraBleed, extraBleed);
  const outset: HtmlPictureOutset | undefined = (outLeft > 0 || outRight > 0 || outTop > 0 || outBottom > 0)
    ? { top: Math.ceil(outTop), right: Math.ceil(outRight), bottom: Math.ceil(outBottom), left: Math.ceil(outLeft) }
    : undefined;

  return {
    dependencies: text.dependencies,
    ...(outset === undefined ? {} : { outset }),
    data: {
      timed: timed.map(({ id, timing }) => ({
        timing,
        runs: paintRuns.get(id) ?? [],
        underlineSpaces: underlineSpaces.get(id) ?? [],
      })),
      language: typography.language ?? "und",
      karaoke, cueBox, activeBox, motionRate, atom,
      activeResponse, loop, slideDistance, direction,
      loopPaint: {
        base: { fill: color, glow: { color: glow.color, opacity: glow.opacity, blur: glow.blur } },
        active: { fill: activeColor, glow: { color: activeGlow.color, opacity: activeGlow.opacity, blur: activeGlow.blur } },
      },
      underline: baseUnderline, activeUnderline,
      cueVisible,
      paintPad: { left: Math.ceil(paintL), top: Math.ceil(paintT), right: Math.ceil(paintR), bottom: Math.ceil(paintB) },
      cueBoxPad: computeBoxPad(cueBox),
      activeBoxPad: computeBoxPad(activeBox),
    },
    html: `<div data-hypit-caption-fine data-caption-cue><svg data-caption-cue-union aria-hidden="true"><path></path></svg><svg data-caption-active-union aria-hidden="true"><path></path></svg><svg data-caption-isolated-boxes aria-hidden="true"></svg><div data-caption-text-stack>${layer("base", text, opacity)}${layer("active", activeText, activeOpacity)}${layer("active-underline", activeUnderlineText)}</div></div>`,
    css: `
:scope>[data-caption-cue]{position:relative;width:max-content;white-space:pre-wrap;text-align:${textAlign}}
:scope>[data-caption-cue][data-hypit-hide-cue-backdrop]::before{display:none!important}
${cueBackdrop}
:scope [data-hypit-text-fragment]{display:block}
${trailingLine}
:scope [data-caption-cue-union],:scope [data-caption-active-union],:scope [data-caption-isolated-boxes]{position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none}
:scope [data-caption-cue-union]{z-index:0}
:scope [data-caption-active-union],:scope [data-caption-isolated-boxes]{z-index:1}
:scope [data-caption-isolated-boxes] path{transform-box:fill-box}
:scope [data-caption-text-stack]{position:relative;z-index:2}
:scope [data-caption-text-layer="base"]{position:relative;z-index:2}
:scope [data-caption-text-layer="active"],:scope [data-caption-text-layer="active-underline"]{position:absolute;inset:0;z-index:3;pointer-events:none}
:scope [data-caption-text-layer="active-underline"]{z-index:4}
:scope [data-hypit-text-node^="caption-space-"]{display:inline!important}
:scope [data-caption-text-layer="active"] [data-hypit-text-kind="text"],:scope [data-caption-text-layer="active-underline"] [data-hypit-text-kind="text"]{opacity:0}
`,
    setup: `${htmlLineUnionRuntime}\n${captionFineHtmlRuntime}`,
  };
}
