import type { NleAssetReference } from "../../../index.js";
import { assertNleTextTypography, collectFontSlotPaths } from "../../../delivery/index.js";
import type {
  NleInspectorFieldDraft,
  NleInspectorFormDraft,
  NleInspectorText,
} from "../../../surface/index.js";
import { captionMotionRate, captionTypographyDefaults, oneShotMotions } from "./component.js";

type NleInspectorFieldPair = NonNullable<NleInspectorFormDraft["pairs"]>[number];
type NleInspectorToggleRow = NonNullable<NleInspectorFormDraft["toggleRows"]>[number];

type StyleRecord = Record<string, any>;

type LabelRef = {
  readonly key: string;
  readonly fallback: string;
};

type NumberSpec = {
  readonly key: string;
  readonly fallback: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly slider?: Record<string, never>;
};

const styleButtons: NleInspectorToggleRow["buttons"] = [
  { field: "bold", icon: "bold" },
  { field: "italic", icon: "italic" },
  { field: "underline", icon: "underline" },
  { field: "strikethrough", icon: "strikethrough" },
];
const alignments = [
  { value: "left", key: "text.align.left", fallback: "Align left", icon: "align-left" as const },
  { value: "center", key: "text.align.center", fallback: "Center", icon: "align-center" as const },
  { value: "right", key: "text.align.right", fallback: "Align right", icon: "align-right" as const },
];
const karaokeModes = [
  { value: "off", key: "caption.mode.off", fallback: "Off" },
  { value: "current", key: "caption.mode.current", fallback: "Current" },
  { value: "trail", key: "caption.mode.trail", fallback: "Spoken" },
];
const karaokeTransitions = [
  { value: "step", key: "caption.karaoke.transition.step", fallback: "Step" },
  { value: "wipe", key: "caption.karaoke.transition.wipe", fallback: "Wipe" },
];
const revealModes = [
  { value: "all", key: "caption.reveal.all", fallback: "Whole cue" },
  { value: "on-start", key: "caption.reveal.onStart", fallback: "Per segment" },
  { value: "typewriter", key: "caption.reveal.typewriter", fallback: "Typewriter" },
];
const boxContinuity = [
  { value: "isolated", key: "caption.wordBox.continuity.isolated", fallback: "Per segment" },
  { value: "joined", key: "caption.wordBox.continuity.joined", fallback: "Joined" },
];
const underlineWidth: NumberSpec = { key: "caption.activeUnderline.width", fallback: "Line width", minimum: 0, maximum: 40, step: 0.1 };
const boxNumbers: Record<string, NumberSpec> = {
  paddingX: { key: "backdrop.paddingX", fallback: "Horizontal padding", minimum: 0, maximum: 200, step: 1 },
  paddingY: { key: "backdrop.paddingY", fallback: "Vertical padding", minimum: 0, maximum: 200, step: 1 },
  borderRadius: { key: "backdrop.radius", fallback: "Corner radius", minimum: 0, maximum: 200, step: 1 },
};
const motionLabels: Record<string, LabelRef> = {
  none: { key: "motion.none", fallback: "None" },
  fade: { key: "motion.fade", fallback: "Fade" },
  pop: { key: "motion.pop", fallback: "Pop" },
  scale: { key: "motion.scale", fallback: "Scale" },
  spring: { key: "motion.spring", fallback: "Spring" },
  bounce: { key: "motion.bounce", fallback: "Bounce" },
  elastic: { key: "motion.elastic", fallback: "Elastic" },
  stamp: { key: "motion.stamp", fallback: "Stamp" },
  tilt: { key: "motion.tilt", fallback: "Tilt" },
  "zoom-blur": { key: "motion.zoom-blur", fallback: "Zoom blur" },
  "flip-x": { key: "motion.flip-x", fallback: "Flip X" },
  "flip-y": { key: "motion.flip-y", fallback: "Flip Y" },
  spin: { key: "motion.spin", fallback: "Spin" },
  squash: { key: "motion.squash", fallback: "Squash" },
  stretch: { key: "motion.stretch", fallback: "Stretch" },
  "slide-left": { key: "motion.slide-left", fallback: "Slide left" },
  "slide-right": { key: "motion.slide-right", fallback: "Slide right" },
  "slide-up": { key: "motion.slide-up", fallback: "Slide up" },
  "slide-down": { key: "motion.slide-down", fallback: "Slide down" },
  "blur-in": { key: "motion.blur-in", fallback: "Blur in" },
  "wipe-left": { key: "motion.wipe-left", fallback: "Wipe left" },
  "wipe-right": { key: "motion.wipe-right", fallback: "Wipe right" },
  "wipe-up": { key: "motion.wipe-up", fallback: "Wipe up" },
  "wipe-down": { key: "motion.wipe-down", fallback: "Wipe down" },
};
const cueMotions = ["none", "fade", "scale", "slide-left", "slide-right", "slide-up", "slide-down"];
const enterLabels: Record<string, LabelRef> = {
  fade: { key: "motion.enter.fade", fallback: "Fade in" },
  "slide-left": { key: "motion.enter.slide-left", fallback: "Slide in from left" },
  "slide-right": { key: "motion.enter.slide-right", fallback: "Slide in from right" },
  "slide-up": { key: "motion.enter.slide-up", fallback: "Slide in from top" },
  "slide-down": { key: "motion.enter.slide-down", fallback: "Slide in from bottom" },
};
const exitLabels: Record<string, LabelRef> = {
  fade: { key: "motion.exit.fade", fallback: "Fade out" },
  "slide-left": { key: "motion.exit.slide-left", fallback: "Slide out left" },
  "slide-right": { key: "motion.exit.slide-right", fallback: "Slide out right" },
  "slide-up": { key: "motion.exit.slide-up", fallback: "Slide out up" },
  "slide-down": { key: "motion.exit.slide-down", fallback: "Slide out down" },
};
type MotionSpec = {
  readonly label: LabelRef;
  readonly durationLabel: LabelRef;
  readonly choices: readonly string[];
  readonly initialFrames: number;
  readonly labels?: Record<string, LabelRef>;
  readonly styleKey?: string;
  readonly kindKey?: string;
  readonly framesKey?: string;
};
const motions: Record<string, MotionSpec> = {
  activeResponse: {
    label: { key: "caption.motion.activeResponse", fallback: "Emphasis" },
    durationLabel: { key: "caption.motion.activeResponse.duration", fallback: "Emphasis duration" },
    choices: ["none", "pop", "scale", "spring"], initialFrames: 6,
  },
  segmentEntry: {
    label: { key: "caption.motion.segmentEntry", fallback: "Entrance" },
    durationLabel: { key: "caption.motion.segmentEntry.duration", fallback: "Entrance duration" },
    choices: cueMotions, initialFrames: 4, labels: enterLabels,
    styleKey: "atom", kindKey: "enter", framesKey: "enterFrames",
  },
  segmentExit: {
    label: { key: "caption.motion.segmentExit", fallback: "Exit" },
    durationLabel: { key: "caption.motion.segmentExit.duration", fallback: "Exit duration" },
    choices: cueMotions, initialFrames: 4, labels: exitLabels,
    styleKey: "atom", kindKey: "exit", framesKey: "exitFrames",
  },
};
const motionFrames = { minimum: 0, maximum: 120, step: 1, unit: "f" };
const responseScale: NumberSpec = { key: "caption.motion.activeResponse.scale", fallback: "Scale", minimum: 1, maximum: 1000, step: 1, unit: "%" };
const typographyFields: Record<string, NumberSpec> = {
  fontSizePx: { key: "text.fontSize", fallback: "Font size", minimum: 1, step: 1 },
  fontWeight: { key: "text.fontWeight", fallback: "Weight", minimum: 1, maximum: 1000, step: 1 },
  letterSpacingPx: { key: "text.letterSpacing", fallback: "Letter spacing", step: 0.1 },
  wordSpacingPx: { key: "text.wordSpacing", fallback: "Word spacing", step: 0.1 },
  lineHeight: { key: "text.lineHeight", fallback: "Line height", minimum: 0.01, step: 0.01 },
};

const diffusionFields: Record<string, NumberSpec> = {
  blur: { key: "paint.blur", fallback: "Blur", minimum: 0, maximum: 100, slider: {} },
  spread: { key: "paint.spread", fallback: "Spread", minimum: 0, maximum: 100, slider: {} },
};
const shadowFields: Record<string, NumberSpec> = {
  shadowBlur: diffusionFields.blur!,
  shadowSpread: diffusionFields.spread!,
  shadowOffsetX: { key: "paint.offsetX", fallback: "Offset X", minimum: -100, maximum: 100 },
  shadowOffsetY: { key: "paint.offsetY", fallback: "Offset Y", minimum: -100, maximum: 100 },
};
const appearanceFields: Record<string, NumberSpec> = {
  outlineWidth: { key: "paint.strokeWidth", fallback: "Width", minimum: 0, maximum: 40, slider: {} },
  ...shadowFields,
};

type PairSpec = {
  readonly label: LabelRef;
  readonly fields: readonly [string, string];
  readonly prefixes: readonly [string, string];
};

type SoftEffectDescriptor = {
  readonly label: LabelRef;
  readonly numbers: Record<string, NumberSpec>;
  readonly starter: Record<string, number>;
  readonly pairs?: readonly PairSpec[];
};

const softEffects: Record<string, SoftEffectDescriptor> = {
  glow: {
    label: { key: "paint.glow", fallback: "Outer glow" },
    numbers: { ...diffusionFields, blur: { ...diffusionFields.blur!, maximum: 200 } },
    starter: { blur: 8, spread: 1, opacity: 0 },
  },
  longShadow: {
    label: { key: "paint.longShadow", fallback: "Long shadow" },
    numbers: {
      distance: { key: "paint.distance", fallback: "Distance", minimum: 0, maximum: 500 },
      angleDeg: { key: "paint.angle", fallback: "Angle", minimum: -3600, maximum: 3600, unit: "°" },
    },
    starter: { distance: 12, angleDeg: 45, opacity: 0 },
    pairs: [{ label: { key: "paint.extension", fallback: "Extension" }, fields: ["distance", "angleDeg"], prefixes: ["D", "∠"] }],
  },
};

const shadowPair: PairSpec = { label: { key: "paint.offset", fallback: "Offset" }, fields: ["shadowOffsetX", "shadowOffsetY"], prefixes: ["X", "Y"] };
const hexPattern = /^#[\da-f]{6}$/iu;
const rgb = (color: string) => color.slice(0, 7);
const alpha = (color: string) => color.length === 7 ? 255 : Number.parseInt(color.slice(7), 16);
const rgba = (color: string, opacity: number) => opacity === 255 ? rgb(color) : rgb(color) + opacity.toString(16).padStart(2, "0");
const pct = (fraction: number) => Number((fraction * 100).toFixed(1));
const isNumber = (value: unknown, bounds: { readonly minimum?: number; readonly maximum?: number }): value is number =>
  typeof value === "number" && Number.isFinite(value)
    && value >= (bounds.minimum ?? -Infinity) && value <= (bounds.maximum ?? Infinity);

function resolveLabel(ref: LabelRef, text: NleInspectorText): string {
  return text(ref.key, ref.fallback);
}

function resolveOptions<T extends { readonly value: string; readonly key: string; readonly fallback: string }>(
  options: readonly T[],
  text: NleInspectorText,
) {
  return options.map(({ key, fallback, ...rest }) => ({ ...rest, label: text(key, fallback) }));
}

function numberField(id: string, spec: NumberSpec, value: number, operation: (next: unknown) => unknown, text: NleInspectorText): NleInspectorFieldDraft {
  const { key, fallback, ...options } = spec;
  return { id, ...options, label: text(key, fallback), value, control: "number", operation };
}

function rgbaColorField(id: string, label: string, color: string, operation: (next: unknown) => unknown): NleInspectorFieldDraft {
  return { id, label, value: rgb(color), control: "color", operation };
}

const opacityBounds = { minimum: 0, maximum: 100 };

function opacityField(value: number, operation: (next: unknown) => unknown, text: NleInspectorText, id = "opacity"): NleInspectorFieldDraft {
  return numberField(id, { key: "paint.opacity", fallback: "Opacity", ...opacityBounds, step: 1, unit: "%", slider: {} }, value, operation, text);
}

function shadowDefaults(style: StyleRecord) {
  const authored = style.shadowColor !== undefined || Object.keys(shadowFields).some(field => style[field] !== undefined);
  return {
    shadowColor: (style.shadowColor as string | undefined) ?? "#00000000",
    shadowOffsetX: (style.shadowOffsetX as number | undefined) ?? (authored ? 0 : 4),
    shadowOffsetY: (style.shadowOffsetY as number | undefined) ?? (authored ? 0 : 4),
    shadowBlur: (style.shadowBlur as number | undefined) ?? (authored ? 0 : 6),
    shadowSpread: (style.shadowSpread as number | undefined) ?? 0,
  };
}

function effectDefaults(style: StyleRecord, kind: string): Record<string, any> {
  const color = kind === "glow" ? (style.color ?? "#ffffff") : "#000000";
  const authored = style[kind];
  return authored === undefined ? { ...softEffects[kind]!.starter, color }
    : { blur: 0, spread: 0, distance: 0, angleDeg: 45, opacity: 0, color, ...authored };
}

function motionFields(style: StyleRecord, target: string, text: NleInspectorText): NleInspectorFieldDraft[] {
  const spec = motions[target]!;
  const { label, durationLabel, choices, labels, styleKey = target, kindKey = "kind", framesKey = "frames" } = spec;
  const motion = style[styleKey] ?? {};
  const kind = (motion[kindKey] as string | undefined) ?? "none";
  const options = [...new Set([...choices, kind])].map(value => {
    const ref = labels?.[value] ?? motionLabels[value];
    return { value, label: ref === undefined ? value : resolveLabel(ref, text) };
  });
  const operation = (field: string) => (value: unknown) => ({ kind: "motion.set", target, field, value });
  const fields: NleInspectorFieldDraft[] = [
    { id: `${target}:kind`, label: resolveLabel(label, text), control: "select", value: kind, options, operation: operation("kind") },
  ];
  if (kind === "none") return fields;
  const response = target === "activeResponse";
  if (!response || kind !== "scale") {
    fields.push(numberField(`${target}:frames`, { ...motionFrames, ...durationLabel },
      motion[framesKey] ?? (response ? motions.activeResponse!.initialFrames : 0), operation("frames"), text));
  }
  if (response && ["pop", "scale", "spring"].includes(kind)) {
    fields.push(numberField(`${target}:scale`, responseScale, pct(motion.scale ?? 1.08), operation("scale"), text));
  }
  return fields;
}

function captionReveal(style: StyleRecord): string {
  const reveal = (style.atom?.reveal as string | undefined) ?? "all";
  return reveal === "all" && (style.atom?.enter ?? "none") !== "none" ? "on-start" : reveal;
}

function segmentMotionFields(style: StyleRecord, text: NleInspectorText): NleInspectorFieldDraft[] {
  const reveal = captionReveal(style);
  const fields: NleInspectorFieldDraft[] = [{
    id: "atom:reveal", label: text("caption.reveal", "Reveal"), control: "select", value: reveal,
    options: resolveOptions(revealModes, text), operation: value => ({ kind: "reveal.set", value }),
  }];
  if (reveal !== "all") fields.push(...motionFields(style, "segmentEntry", text));
  fields.push(...motionFields(style, "activeResponse", text), ...motionFields(style, "segmentExit", text));
  return fields;
}

function highlightFields(style: StyleRecord, text: NleInspectorText): NleInspectorFieldDraft[] {
  const karaoke = style.karaoke ?? {};
  const line = style.activeUnderline ?? {};
  const operation = (field: string) => (value: unknown) => ({ kind: "karaoke.set", field, value });
  const lineOperation = (field: string) => (value: unknown) => ({ kind: "active-underline.set", field, value });
  const modeOptions = resolveOptions(karaokeModes, text);
  const fields: NleInspectorFieldDraft[] = [{
    id: "karaoke:mode", label: text("caption.karaoke.mode", "Color highlight"), control: "select", value: karaoke.mode ?? "off",
    options: modeOptions, operation: operation("mode"),
  }];
  if (karaoke.mode !== undefined && karaoke.mode !== "off") {
    fields.push({
      id: "karaoke:transition", label: text("caption.karaoke.transition", "Transition"), control: "select", value: karaoke.transition ?? "step",
      options: resolveOptions(karaokeTransitions, text), operation: operation("transition"),
    });
    if (style.activePaint?.gradient == null) {
      fields.push(rgbaColorField("karaoke:activeColor", text("paint.color", "Color"), style.activePaint?.color ?? karaoke.activeColor ?? "#ffd54a",
        operation("activeColor")));
    }
  }
  fields.push({
    id: "activeUnderline:mode", label: text("caption.activeUnderline.mode", "Underline"), control: "select", value: line.mode ?? "off",
    options: modeOptions, operation: lineOperation("mode"),
  });
  if (line.mode !== undefined && line.mode !== "off") {
    fields.push(
      rgbaColorField("activeUnderline:color", text("caption.activeUnderline.color", "Line color"), line.color ?? karaoke.activeColor ?? "#ffd54a", lineOperation("color")),
      numberField("activeUnderline:thickness", underlineWidth, line.thickness ?? 3, lineOperation("thickness"), text),
    );
  }
  return fields;
}

function boxPaintFields(
  id: string,
  box: StyleRecord,
  backgroundDefault: string,
  radiusDefault: number,
  operation: (field: string) => (value: unknown) => unknown,
  text: NleInspectorText,
): { readonly fields: NleInspectorFieldDraft[]; readonly pairs: readonly NleInspectorFieldPair[] } {
  const fieldId = (field: string) => `${id}:${field}`;
  const background = (box.background as string | undefined) ?? backgroundDefault;
  return {
    fields: [
      rgbaColorField(fieldId("background"), text("backdrop.color", "Background"), background, operation("background")),
      opacityField(Math.round(alpha(background) * 100 / 255), operation("opacity"), text, fieldId("opacity")),
      ...Object.entries(boxNumbers).map(([field, options]) => numberField(fieldId(field), options,
        box[field] ?? (field === "borderRadius" ? radiusDefault : 0), operation(field), text)),
    ],
    pairs: [{ label: text("backdrop.padding", "Padding"), fields: [fieldId("paddingX"), fieldId("paddingY")], prefixes: ["X", "Y"] }],
  };
}

function wordBoxFields(style: StyleRecord, text: NleInspectorText): { readonly fields: NleInspectorFieldDraft[]; readonly pairs: readonly NleInspectorFieldPair[] } {
  const box = style.activeBox ?? {};
  const mode = (box.mode as string | undefined) ?? "off";
  const operation = (field: string) => (value: unknown) => ({ kind: "active-box.set", field, value });
  const fields: NleInspectorFieldDraft[] = [{
    id: "activeBox:mode", label: text("caption.wordBox.scope", "Scope"), control: "select", value: mode,
    options: resolveOptions(karaokeModes, text), operation: operation("mode"),
  }];
  if (mode === "off") return { fields, pairs: [] };
  if (mode === "trail") {
    fields.push({
      id: "activeBox:continuity", label: text("caption.wordBox.continuity", "Continuity"), control: "select", value: box.continuity ?? "isolated",
      options: resolveOptions(boxContinuity, text), operation: operation("continuity"),
    });
  }
  const paint = boxPaintFields("activeBox", box, "#ffd54a", 8, operation, text);
  return { fields: [...fields, ...paint.fields], pairs: paint.pairs };
}

export function styleInspector(
  style: StyleRecord,
  text: NleInspectorText,
  assets?: Readonly<Record<string, NleAssetReference>>,
): NleInspectorFormDraft {
  const motionRate = captionMotionRate(style.motionRate);
  const typography: Record<string, any> = { ...captionTypographyDefaults, ...style.typography };
  assertNleTextTypography(style.typography ?? {});
  const typographyOperation = (field: string) => (value: unknown) => ({ kind: "typography.set", field, value });
  const metric = (id: string) => numberField(id, typographyFields[id]!, typography[id], typographyOperation(id), text);
  const fields: NleInspectorFieldDraft[] = [
    {
      id: "fonts",
      label: text("text.fonts", "Font"),
      control: "font-stack",
      fontAssetSlot: "style.font",
      value: {
        assets: collectFontSlotPaths(assets, "style.font"),
        families: (style.typography?.fonts as readonly string[] | undefined) ?? typography.fonts,
      },
      fontOperation: families => ({ kind: "fonts.set", value: families }),
    },
    metric("fontSizePx"), metric("fontWeight"),
    { id: "bold", label: text("text.bold", "Bold"), control: "boolean", value: typography.fontWeight >= 700,
      operation: value => typographyOperation("fontWeight")(value === true ? 700 : 400) },
    { id: "italic", label: text("text.italic", "Italic"), control: "boolean", value: typography.fontStyle !== "normal",
      operation: value => ({ kind: "italic.set", value }) },
    { id: "underline", label: text("text.underline", "Underline"), control: "boolean", value: style.underline?.mode === "always",
      operation: value => ({ kind: "underline.set", value }) },
    { id: "strikethrough", label: text("text.strikethrough", "Strikethrough"), control: "boolean", value: style.strikethrough === true,
      operation: value => ({ kind: "strikethrough.set", value }) },
    { id: "text-align", label: text("text.align", "Alignment"), control: "select", display: "segments", value: style.textAlign ?? "center",
      options: resolveOptions(alignments, text), operation: value => ({ kind: "alignment.set", value }) },
  ];
  const spacing: NleInspectorFieldDraft[] = [
    metric("letterSpacingPx"),
    metric("wordSpacingPx"),
    metric("lineHeight"),
  ];
  const flatPaint = (field: string) => (value: unknown) => ({ kind: "paint.set", field, value });
  const outlineColor = (style.outlineColor as string | undefined) ?? "#000000";
  const outlineWidth = (style.outlineWidth as number | undefined) ?? 0;
  const fill = (style.color as string | undefined) ?? "#ffffff";
  const shadow = shadowDefaults(style);
  const resolvePair = (pair: PairSpec): NleInspectorFieldPair => ({
    label: resolveLabel(pair.label, text),
    fields: pair.fields,
    prefixes: pair.prefixes,
  });
  const softEffect = (id: string) => {
    const descriptor = softEffects[id]!;
    const effect = effectDefaults(style, id);
    const editEffect = (field: string) => (value: unknown) => ({ kind: "effect.set", effect: id, field, value });
    return {
      id, label: resolveLabel(descriptor.label, text),
      ...(descriptor.pairs === undefined ? {} : { pairs: descriptor.pairs.map(resolvePair) }),
      fields: [
        rgbaColorField("color", text("paint.color", "Color"), effect.color, editEffect("color")),
        opacityField(pct(effect.opacity * alpha(effect.color) / 255), editEffect("opacity"), text),
        ...Object.entries(descriptor.numbers).map(([field, options]) =>
          numberField(field, { ...options, step: 0.1 }, effect[field], editEffect(field), text)),
      ],
    };
  };
  const fillFields: NleInspectorFieldDraft[] = style.gradient === undefined ? [
    rgbaColorField("color", text("paint.textColor", "Text color"), fill, flatPaint("color")),
    opacityField(Math.round(alpha(fill) * 100 / 255), flatPaint("fillOpacity"), text),
  ] : [{ id: "color", label: text("paint.textColor", "Text color"), control: "readout", value: text("paint.gradient", "Gradient") }];
  const highlights = highlightFields(style, text);
  const backdrop = boxPaintFields("cueBox", style.cueBox ?? {}, "#00000000", 0,
    field => value => ({ kind: "cue-box.set", field, value }), text);
  const wordBox = wordBoxFields(style, text);
  const segmentMotion: NleInspectorFieldDraft[] = [
    numberField("motionRate", { key: "caption.motionRate", fallback: "Animation FPS", minimum: 1, maximum: 240, step: 1 },
      motionRate.numerator / motionRate.denominator,
      value => ({ kind: "motion-rate.set", value }), text),
    ...segmentMotionFields(style, text),
  ];
  const effects: { readonly id: string; readonly label: string; readonly pairs?: readonly NleInspectorFieldPair[]; readonly fields: NleInspectorFieldDraft[] }[] = [{
    id: "stroke", label: text("paint.stroke", "Stroke"),
    fields: [
      rgbaColorField("outlineColor", text("paint.color", "Color"), outlineColor, flatPaint("outlineColor")),
      opacityField(pct(alpha(outlineColor) / 255), flatPaint("outlineOpacity"), text),
      numberField("outlineWidth", { ...appearanceFields.outlineWidth!, step: 0.1 }, outlineWidth, flatPaint("outlineWidth"), text),
    ],
  }, softEffect("glow"), {
    id: "shadow", label: text("paint.shadow", "Shadow"), pairs: [resolvePair(shadowPair)],
    fields: [
      rgbaColorField("shadowColor", text("paint.color", "Color"), shadow.shadowColor, flatPaint("shadowColor")),
      opacityField(pct(alpha(shadow.shadowColor) / 255), flatPaint("shadowOpacity"), text),
      ...Object.entries(shadowFields).map(([id, options]) =>
        numberField(id, { ...options, step: 0.1 }, shadow[id as keyof typeof shadow] as number, flatPaint(id), text)),
    ],
  }, softEffect("longShadow")];
  const localId = (effect: string, field: string) => `${effect}:${field}`;
  return {
    fields: [
      ...fields, ...fillFields, ...spacing, ...backdrop.fields,
      ...effects.flatMap(effect => effect.fields.map(field => ({ ...field, id: localId(effect.id, field.id) }))),
      ...highlights, ...wordBox.fields, ...segmentMotion,
    ],
    toggleRows: [{ label: text("text.fontStyle", "Style"), buttons: styleButtons }],
    groups: [
      { id: "spacing", label: text("text.spacing", "Spacing"), fields: spacing.map(field => field.id), collapsed: true as const },
      { id: "backdrop", label: text("backdrop.group", "Backdrop"), fields: backdrop.fields.map(field => field.id), collapsed: true as const },
      ...effects.map(effect => ({
        id: effect.id, label: effect.label, collapsed: true as const,
        fields: effect.fields.map(field => localId(effect.id, field.id)),
      })),
      { id: "highlight", label: text("caption.group.highlight", "Highlight"), fields: highlights.map(field => field.id), collapsed: true as const },
      { id: "word-box", label: text("caption.group.wordBox", "Word box"), fields: wordBox.fields.map(field => field.id), collapsed: true as const },
      { id: "segment-motion", label: text("caption.group.segmentMotion", "Segment animation"), fields: segmentMotion.map(field => field.id), collapsed: true as const },
    ],
    pairs: [
      ...backdrop.pairs, ...wordBox.pairs,
      ...effects.flatMap(effect => (effect.pairs ?? []).map(pair => ({
        ...pair,
        fields: [localId(effect.id, pair.fields[0]), localId(effect.id, pair.fields[1])] as readonly [string, string],
      }))),
    ],
  };
}

function editPaint(style: StyleRecord, field: string, value: unknown): StyleRecord | undefined {
  const shadow = shadowDefaults(style);
  if (field === "shadowOpacity" && isNumber(value, { minimum: 0, maximum: 100 })) {
    return { ...style, ...shadow, shadowColor: rgba(shadow.shadowColor, Math.round(value * 255 / 100)) };
  }
  if (field === "shadowColor" && typeof value === "string" && hexPattern.test(value)) {
    return { ...style, ...shadow, shadowColor: rgba(value, alpha(shadow.shadowColor)) };
  }
  if (field === "fillOpacity" && style.gradient === undefined && isNumber(value, { minimum: 0, maximum: 100 })) {
    return { ...style, color: rgba(style.color ?? "#ffffff", Math.round(value * 255 / 100)) };
  }
  if (field === "outlineOpacity" && isNumber(value, { minimum: 0, maximum: 100 })) {
    return { ...style, outlineColor: rgba(style.outlineColor ?? "#000000", Math.round(value * 255 / 100)) };
  }
  if ((field === "outlineColor" || (field === "color" && style.gradient === undefined))
    && typeof value === "string" && hexPattern.test(value)) {
    return { ...style, [field]: rgba(value, alpha(style[field] ?? "#ffffff")) };
  }
  if (Object.hasOwn(appearanceFields, field) && isNumber(value, appearanceFields[field]!)) {
    return { ...style, ...(Object.hasOwn(shadowFields, field) ? shadow : {}), [field]: value };
  }
  return undefined;
}

function editEffect(style: StyleRecord, kind: string, field: string, value: unknown): StyleRecord | undefined {
  if (!Object.hasOwn(softEffects, kind)) return undefined;
  const defaults = effectDefaults(style, kind);
  const { color, opacity, ...rest } = defaults;
  const properties = softEffects[kind]!.numbers;
  const effect = Object.fromEntries(Object.entries(rest).filter(([key]) =>
    Object.hasOwn(properties, key) || (kind === "longShadow" && key === "steps")));
  const current = { ...effect, color, opacity };
  if (field === "opacity" && isNumber(value, { minimum: 0, maximum: 100 })) {
    return { ...style, [kind]: { ...current, color: rgb(color), opacity: value / 100 } };
  }
  if (field === "color" && typeof value === "string" && hexPattern.test(value)) {
    return { ...style, [kind]: { ...current, color: rgba(value, alpha(color)) } };
  }
  if (Object.hasOwn(properties, field) && isNumber(value, properties[field]!)) {
    return { ...style, [kind]: { ...current, [field]: value } };
  }
  return undefined;
}

function editMotion(style: StyleRecord, target: string, field: string, value: unknown): StyleRecord | undefined {
  if (!Object.hasOwn(motions, target)) return undefined;
  const { styleKey = target, kindKey = "kind", framesKey = "frames", initialFrames } = motions[target]!;
  const motion = style[styleKey] ?? {};
  if (field === "kind" && typeof value === "string" && (oneShotMotions as readonly string[]).includes(value)) {
    const frames = value !== "none" && (motion[kindKey] ?? "none") === "none" && !motion[framesKey]
      ? { [framesKey]: initialFrames } : {};
    return { ...style, [styleKey]: { ...motion, ...frames, [kindKey]: value } };
  }
  if (field === "frames" && typeof value === "number" && Number.isSafeInteger(value) && isNumber(value, motionFrames)) {
    return { ...style, [styleKey]: { ...motion, [framesKey]: value } };
  }
  if (field === "scale" && target === "activeResponse" && isNumber(value, responseScale)) {
    return { ...style, activeResponse: { ...motion, scale: value / 100 } };
  }
  return undefined;
}

function editBoxPaint(box: StyleRecord, field: string, value: unknown, backgroundDefault: string): StyleRecord | undefined {
  if (Object.hasOwn(boxNumbers, field) && isNumber(value, boxNumbers[field]!)) return { ...box, [field]: value };
  const background = (box.background as string | undefined) ?? backgroundDefault;
  if (field === "background" && typeof value === "string" && hexPattern.test(value)) {
    return { ...box, background: rgba(value, alpha(background)) };
  }
  if (field === "opacity" && isNumber(value, opacityBounds)) {
    return { ...box, background: rgba(background, Math.round(value * 255 / 100)) };
  }
  return undefined;
}

export function editStyle(edit: StyleRecord, style: StyleRecord, item: string): StyleRecord {
  const { value, field } = edit;
  const typography = style.typography ?? {};
  let next: StyleRecord | undefined;
  switch (edit.kind) {
    case "typography.set":
      if (typeof field !== "string" || !Object.hasOwn(typographyFields, field) || !isNumber(value, typographyFields[field]!)
        || (field === "fontWeight" && !Number.isInteger(value))) break;
      next = { ...typography, [field]: value };
      assertNleTextTypography(next);
      return { ...style, typography: next };
    case "italic.set":
      if (typeof value === "boolean") return { ...style, typography: { ...typography, fontStyle: value ? "italic" : "normal" } };
      break;
    case "fonts.set": {
      if (!Array.isArray(value)) break;
      const { fonts: _fonts, ...rest } = typography;
      next = value.length === 0 ? rest : { ...rest, fonts: [...value] };
      assertNleTextTypography(next);
      return { ...style, typography: next };
    }
    case "alignment.set":
      if (alignments.some(option => option.value === value)) return { ...style, textAlign: value };
      break;
    case "underline.set":
      if (typeof value === "boolean") return { ...style, underline: { ...style.underline, mode: value ? "always" : "off" } };
      break;
    case "strikethrough.set": {
      if (typeof value !== "boolean") break;
      const { strikethrough: _strikethrough, ...rest } = style;
      return value ? { ...rest, strikethrough: true } : rest;
    }
    case "karaoke.set":
      if ((field === "mode" && karaokeModes.some(option => option.value === value))
        || (field === "transition" && karaokeTransitions.some(option => option.value === value))) {
        return { ...style, karaoke: { ...style.karaoke, [field]: value } };
      }
      if (field === "activeColor" && typeof value === "string" && hexPattern.test(value) && style.activePaint?.gradient == null) {
        if (style.activePaint?.color !== undefined) {
          return { ...style, activePaint: { ...style.activePaint, color: rgba(value, alpha(style.activePaint.color)) } };
        }
        return { ...style, karaoke: { ...style.karaoke, activeColor: rgba(value, alpha(style.karaoke?.activeColor ?? "#ffd54a")) } };
      }
      break;
    case "cue-box.set": {
      const box = typeof field === "string" ? editBoxPaint(style.cueBox ?? {}, field, value, "#00000000") : undefined;
      if (box !== undefined) return { ...style, cueBox: box };
      break;
    }
    case "active-box.set": {
      const box = style.activeBox ?? {};
      if ((field === "mode" && karaokeModes.some(option => option.value === value))
        || (field === "continuity" && boxContinuity.some(option => option.value === value))) {
        return { ...style, activeBox: { ...box, [field]: value } };
      }
      const paint = typeof field === "string" ? editBoxPaint(box, field, value, "#ffd54a") : undefined;
      if (paint !== undefined) return { ...style, activeBox: paint };
      break;
    }
    case "active-underline.set": {
      const line = style.activeUnderline ?? {};
      if ((field === "mode" && karaokeModes.some(option => option.value === value))
        || (field === "thickness" && isNumber(value, underlineWidth))) {
        return { ...style, activeUnderline: { ...line, [field]: value } };
      }
      if (field === "color" && typeof value === "string" && hexPattern.test(value)) {
        return { ...style, activeUnderline: { ...line, color: rgba(value, alpha(line.color ?? style.karaoke?.activeColor ?? "#ffd54a")) } };
      }
      break;
    }
    case "reveal.set":
      if (revealModes.some(option => option.value === value)) {
        const atom = { ...style.atom, reveal: value };
        if (value === "all" && atom.enter !== undefined) atom.enter = "none";
        return { ...style, atom };
      }
      break;
    case "motion-rate.set": {
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const rate = value as { numerator?: unknown; denominator?: unknown };
        if (typeof rate.numerator === "number" && Number.isSafeInteger(rate.numerator) && rate.numerator > 0
          && typeof rate.denominator === "number" && Number.isSafeInteger(rate.denominator) && rate.denominator > 0) {
          const fps = rate.numerator / rate.denominator;
          if (fps >= 1 && fps <= 240) {
            return { ...style, motionRate: { numerator: rate.numerator, denominator: rate.denominator } };
          }
        }
        break;
      }
      if (typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= 240) {
        if (Number.isSafeInteger(value)) {
          return { ...style, motionRate: { numerator: value, denominator: 1 } };
        }
        for (const [num, den] of [[24000, 1001], [30000, 1001], [60000, 1001], [48000, 1001], [120000, 1001]] as const) {
          if (Math.abs(value - num / den) <= 0.005) {
            return { ...style, motionRate: { numerator: num, denominator: den } };
          }
        }
        const scale = 1000;
        let num = Math.round(value * scale);
        let den = scale;
        let a = num;
        let b = den;
        while (b !== 0) {
          const r = a % b;
          a = b;
          b = r;
        }
        return { ...style, motionRate: { numerator: num / a, denominator: den / a } };
      }
      break;
    }
    case "motion.set":
      next = typeof edit.target === "string" && typeof field === "string" ? editMotion(style, edit.target, field, value) : undefined;
      if (next !== undefined) return next;
      break;
    case "paint.set":
      next = typeof field === "string" ? editPaint(style, field, value) : undefined;
      if (next !== undefined) return next;
      break;
    case "effect.set":
      next = typeof edit.effect === "string" && typeof field === "string" ? editEffect(style, edit.effect, field, value) : undefined;
      if (next !== undefined) return next;
      break;
  }
  throw new Error(`Caption ${item} style operation is invalid.`);
}
