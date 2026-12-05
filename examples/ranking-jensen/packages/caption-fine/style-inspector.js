import { assertNleTextTypography } from "@hypit/nle/delivery";
import { captionMotionRate, captionTypographyDefaults, oneShotMotions } from "./component.js";

const styleButtons = [
    { field: "bold", icon: "bold" },
    { field: "italic", icon: "italic" },
    { field: "underline", icon: "underline" },
    { field: "strikethrough", icon: "strikethrough" },
];
const alignments = [{ value: "left", label: "左对齐", icon: "align-left" },
    { value: "center", label: "居中", icon: "align-center" },
    { value: "right", label: "右对齐", icon: "align-right" }];
const karaokeModes = [{ value: "off", label: "关闭" }, { value: "current", label: "当前段" },
    { value: "trail", label: "已读段" }];
const karaokeTransitions = [{ value: "step", label: "切换" }, { value: "wipe", label: "扫过" }];
const revealModes = [{ value: "all", label: "整句" }, { value: "on-start", label: "逐段" },
    { value: "typewriter", label: "逐字" }];
const boxContinuity = [{ value: "isolated", label: "分段" }, { value: "joined", label: "连成一片" }];
const underlineWidth = { label: "线宽", minimum: 0, maximum: 40, step: 0.1 };
const boxNumbers = {
    paddingX: { label: "横向留白", minimum: 0, maximum: 200, step: 1 },
    paddingY: { label: "纵向留白", minimum: 0, maximum: 200, step: 1 },
    borderRadius: { label: "圆角", minimum: 0, maximum: 200, step: 1 },
};
const motionLabels = {
    none: "无", fade: "淡化", pop: "弹跳", scale: "缩放", spring: "回弹", bounce: "反弹", elastic: "弹性",
    stamp: "盖印", tilt: "倾斜", "zoom-blur": "缩放模糊", "flip-x": "横轴翻转", "flip-y": "纵轴翻转",
    spin: "旋转", squash: "挤压", stretch: "拉伸", "slide-left": "左滑", "slide-right": "右滑",
    "slide-up": "上滑", "slide-down": "下滑", "blur-in": "模糊", "wipe-left": "向左擦除",
    "wipe-right": "向右擦除", "wipe-up": "向上擦除", "wipe-down": "向下擦除",
};
const cueMotions = ["none", "fade", "scale", "slide-left", "slide-right", "slide-up", "slide-down"];
const enterLabels = { fade: "淡入", "slide-left": "从左滑入", "slide-right": "从右滑入",
    "slide-up": "从上滑入", "slide-down": "从下滑入" };
const exitLabels = { fade: "淡出", "slide-left": "向左滑出", "slide-right": "向右滑出",
    "slide-up": "向上滑出", "slide-down": "向下滑出" };
const motions = {
    activeResponse: { label: "强调", choices: ["none", "pop", "scale", "spring"], initialFrames: 6 },
    segmentEntry: { label: "入场", choices: cueMotions, initialFrames: 4, labels: enterLabels,
        styleKey: "atom", kindKey: "enter", framesKey: "enterFrames" },
    segmentExit: { label: "出场", choices: cueMotions, initialFrames: 4, labels: exitLabels,
        styleKey: "atom", kindKey: "exit", framesKey: "exitFrames" },
};
const motionFrames = { minimum: 0, maximum: 120, step: 1, unit: "f" };
const responseScale = { label: "缩放", minimum: 1, maximum: 1000, step: 1, unit: "%" };
const typographyFields = {
    fontSizePx: { label: "字号", minimum: 1, step: 1 },
    fontWeight: { label: "字重", minimum: 1, maximum: 1000, step: 1 },
    letterSpacingPx: { label: "字间距", step: 0.1 },
    wordSpacingPx: { label: "词间空格", step: 0.1 },
    lineHeight: { label: "行高", minimum: 0.01, step: 0.01 },
};

const diffusionFields = {
    blur: { label: "模糊", minimum: 0, maximum: 100, slider: {} },
    spread: { label: "扩展", minimum: 0, maximum: 100, slider: {} },
};
const shadowFields = {
    shadowBlur: diffusionFields.blur,
    shadowSpread: diffusionFields.spread,
    shadowOffsetX: { label: "水平偏移", minimum: -100, maximum: 100 },
    shadowOffsetY: { label: "垂直偏移", minimum: -100, maximum: 100 },
};
const appearanceFields = {
    outlineWidth: { label: "宽度", minimum: 0, maximum: 40, slider: {} },
    ...shadowFields,
};

const softEffects = {
    glow: {
        label: "外发光",
        numbers: { ...diffusionFields, blur: { ...diffusionFields.blur, maximum: 200 } },
        starter: { blur: 8, spread: 1, opacity: 0 },
    },
    longShadow: {
        label: "长阴影",
        numbers: { distance: { label: "距离", minimum: 0, maximum: 500 }, angleDeg: { label: "方向", minimum: -3600, maximum: 3600, unit: "°" } },
        starter: { distance: 12, angleDeg: 45, opacity: 0 },
        pairs: [{ label: "延伸", fields: ["distance", "angleDeg"], prefixes: ["D", "∠"] }],
    },
};

const shadowPair = { label: "偏移", fields: ["shadowOffsetX", "shadowOffsetY"], prefixes: ["X", "Y"] };
const hexPattern = /^#[\da-f]{6}$/iu;
const rgb = color => color.slice(0, 7);
const alpha = color => color.length === 7 ? 255 : Number.parseInt(color.slice(7), 16);
const rgba = (color, opacity) => opacity === 255 ? rgb(color) : rgb(color) + opacity.toString(16).padStart(2, "0");
const pct = fraction => Number((fraction * 100).toFixed(1));
const isNumber = (value, bounds) => typeof value === "number" && Number.isFinite(value)
    && value >= (bounds.minimum ?? -Infinity) && value <= (bounds.maximum ?? Infinity);

function numberField(id, options, value, operation) {
    return { id, ...options, value, control: "number", operation };
}

function rgbaColorField(id, label, color, operation) {
    return { id, label, value: rgb(color), control: "color", operation };
}

const opacityBounds = { minimum: 0, maximum: 100 };

function opacityField(value, operation, id = "opacity") {
    return numberField(id, { label: "不透明度", ...opacityBounds, step: 1, unit: "%", slider: {} }, value, operation);
}

function shadowDefaults(style) {
    const authored = style.shadowColor !== undefined || Object.keys(shadowFields).some(field => style[field] !== undefined);
    return {
        shadowColor: style.shadowColor ?? "#00000000",
        shadowOffsetX: style.shadowOffsetX ?? (authored ? 0 : 4),
        shadowOffsetY: style.shadowOffsetY ?? (authored ? 0 : 4),
        shadowBlur: style.shadowBlur ?? (authored ? 0 : 6),
        shadowSpread: style.shadowSpread ?? 0,
    };
}

function effectDefaults(style, kind) {
    const color = kind === "glow" ? style.color ?? "#ffffff" : "#000000";
    const authored = style[kind];
    return authored === undefined ? { ...softEffects[kind].starter, color }
        : { blur: 0, spread: 0, distance: 0, angleDeg: 45, opacity: 0, color, ...authored };
}

function motionFields(style, target) {
    const { label, choices, labels, styleKey = target, kindKey = "kind", framesKey = "frames" } = motions[target];
    const motion = style[styleKey] ?? {};
    const kind = motion[kindKey] ?? "none";
    const options = [...new Set([...choices, kind])].map(value => ({
        value, label: labels?.[value] ?? motionLabels[value],
    }));
    const operation = field => value => ({ kind: "motion.set", target, field, value });
    const fields = [{ id: `${target}:kind`, label, control: "select", value: kind, options, operation: operation("kind") }];
    if (kind === "none") return fields;
    const response = target === "activeResponse";
    if (!response || kind !== "scale") {
        fields.push(numberField(`${target}:frames`, { ...motionFrames, label: `${label}时长` },
            motion[framesKey] ?? (response ? motions.activeResponse.initialFrames : 0), operation("frames")));
    }
    if (response && ["pop", "scale", "spring"].includes(kind)) {
        fields.push(numberField(`${target}:scale`, responseScale, pct(motion.scale ?? 1.08), operation("scale")));
    }
    return fields;
}

function captionReveal(style) {
    const reveal = style.atom?.reveal ?? "all";
    return reveal === "all" && (style.atom?.enter ?? "none") !== "none" ? "on-start" : reveal;
}

function segmentMotionFields(style) {
    const reveal = captionReveal(style);
    const fields = [{ id: "atom:reveal", label: "显现", control: "select", value: reveal,
        options: revealModes, operation: value => ({ kind: "reveal.set", value }) }];
    if (reveal !== "all") fields.push(...motionFields(style, "segmentEntry"));
    fields.push(...motionFields(style, "activeResponse"), ...motionFields(style, "segmentExit"));
    return fields;
}

function highlightFields(style) {
    const karaoke = style.karaoke ?? {};
    const line = style.activeUnderline ?? {};
    const operation = field => value => ({ kind: "karaoke.set", field, value });
    const lineOperation = field => value => ({ kind: "active-underline.set", field, value });
    const fields = [{ id: "karaoke:mode", label: "变色", control: "select", value: karaoke.mode ?? "off",
        options: karaokeModes, operation: operation("mode") }];
    if (karaoke.mode !== undefined && karaoke.mode !== "off") {
        fields.push({ id: "karaoke:transition", label: "方式", control: "select", value: karaoke.transition ?? "step",
            options: karaokeTransitions, operation: operation("transition") });
        if (style.activePaint?.gradient == null) {
            fields.push(rgbaColorField("karaoke:activeColor", "颜色", style.activePaint?.color ?? karaoke.activeColor ?? "#ffd54a",
                operation("activeColor")));
        }
    }
    fields.push({ id: "activeUnderline:mode", label: "下划线", control: "select", value: line.mode ?? "off",
        options: karaokeModes, operation: lineOperation("mode") });
    if (line.mode !== undefined && line.mode !== "off") {
        fields.push(rgbaColorField("activeUnderline:color", "线色", line.color ?? karaoke.activeColor ?? "#ffd54a",
            lineOperation("color")), numberField("activeUnderline:thickness", underlineWidth, line.thickness ?? 3,
            lineOperation("thickness")));
    }
    return fields;
}

function boxPaintFields(id, box, backgroundDefault, radiusDefault, operation) {
    const fieldId = field => `${id}:${field}`;
    const background = box.background ?? backgroundDefault;
    return {
        fields: [
            rgbaColorField(fieldId("background"), "底色", background, operation("background")),
            opacityField(Math.round(alpha(background) * 100 / 255), operation("opacity"), fieldId("opacity")),
            ...Object.entries(boxNumbers).map(([field, options]) => numberField(fieldId(field), options,
                box[field] ?? (field === "borderRadius" ? radiusDefault : 0), operation(field))),
        ],
        pairs: [{ label: "留白", fields: [fieldId("paddingX"), fieldId("paddingY")], prefixes: ["X", "Y"] }],
    };
}

function wordBoxFields(style) {
    const box = style.activeBox ?? {};
    const mode = box.mode ?? "off";
    const operation = field => value => ({ kind: "active-box.set", field, value });
    const fields = [{ id: "activeBox:mode", label: "范围", control: "select", value: mode,
        options: karaokeModes, operation: operation("mode") }];
    if (mode === "off") return { fields, pairs: [] };
    if (mode === "trail") {
        fields.push({ id: "activeBox:continuity", label: "连接", control: "select", value: box.continuity ?? "isolated",
            options: boxContinuity, operation: operation("continuity") });
    }
    const paint = boxPaintFields("activeBox", box, "#ffd54a", 8, operation);
    return { fields: [...fields, ...paint.fields], pairs: paint.pairs };
}

export function styleInspector(style) {
    const motionRate = captionMotionRate(style.motionRate);
    const typography = { ...captionTypographyDefaults, ...style.typography };
    assertNleTextTypography(style.typography ?? {});
    const typographyOperation = field => value => ({ kind: "typography.set", field, value });
    const metric = id => numberField(id, typographyFields[id], typography[id], typographyOperation(id));
    const fields = [
        { id: "fonts", label: "字体", control: "font-stack", value: typography.fonts,
            fontOperation: value => ({ kind: "fonts.set", value }) },
        metric("fontSizePx"), metric("fontWeight"),
        { id: "bold", label: "粗体", control: "boolean", value: typography.fontWeight >= 700,
            operation: value => typographyOperation("fontWeight")(value === true ? 700 : 400) },
        { id: "italic", label: "斜体", control: "boolean", value: typography.fontStyle !== "normal",
            operation: value => ({ kind: "italic.set", value }) },
        { id: "underline", label: "下划线", control: "boolean", value: style.underline?.mode === "always",
            operation: value => ({ kind: "underline.set", value }) },
        { id: "strikethrough", label: "删除线", control: "boolean", value: style.strikethrough === true,
            operation: value => ({ kind: "strikethrough.set", value }) },
        { id: "text-align", label: "文字对齐", control: "select", display: "segments", value: style.textAlign ?? "center",
            options: alignments, operation: value => ({ kind: "alignment.set", value }) },
    ];
    const spacing = [
        metric("letterSpacingPx"),
        metric("wordSpacingPx"),
        metric("lineHeight"),
    ];
    const wordLimit = typeof style.maxWordsPerLine === "number" ? [
        numberField("maxWordsPerLine", { label: "每行词数", minimum: 1, maximum: 10_000, step: 1 },
            style.maxWordsPerLine, value => ({ kind: "words-per-line.set", value })),
    ] : [];
    const flatPaint = field => value => ({ kind: "paint.set", field, value });
    const outlineColor = style.outlineColor ?? "#000000";
    const outlineWidth = style.outlineWidth ?? 0;
    const fill = style.color ?? "#ffffff";
    const shadow = shadowDefaults(style);
    const softEffect = id => {
        const descriptor = softEffects[id];
        const effect = effectDefaults(style, id);
        const editEffect = field => value => ({ kind: "effect.set", effect: id, field, value });
        return {
            id, label: descriptor.label,
            ...(descriptor.pairs === undefined ? {} : { pairs: descriptor.pairs }),
            fields: [
                rgbaColorField("color", "颜色", effect.color, editEffect("color")),
                opacityField(pct(effect.opacity * alpha(effect.color) / 255), editEffect("opacity")),
                ...Object.entries(descriptor.numbers).map(([field, options]) =>
                    numberField(field, { ...options, step: 0.1 }, effect[field], editEffect(field))),
            ],
        };
    };
    const fillFields = style.gradient === undefined ? [
        rgbaColorField("color", "字色", fill, flatPaint("color")),
        opacityField(Math.round(alpha(fill) * 100 / 255), flatPaint("fillOpacity")),
    ] : [{ id: "color", label: "字色", control: "readout", value: "渐变" }];
    const highlights = highlightFields(style);
    const backdrop = boxPaintFields("cueBox", style.cueBox ?? {}, "#00000000", 0,
        field => value => ({ kind: "cue-box.set", field, value }));
    const wordBox = wordBoxFields(style);
    const segmentMotion = [numberField("motionRate", { label: "动画帧率", minimum: 1, maximum: 240, step: 1 },
        motionRate.numerator / motionRate.denominator,
        value => ({ kind: "motion-rate.set", value })), ...segmentMotionFields(style)];
    const effects = [{
        id: "stroke", label: "描边",
        fields: [
            rgbaColorField("outlineColor", "颜色", outlineColor, flatPaint("outlineColor")),
            opacityField(pct(alpha(outlineColor) / 255), flatPaint("outlineOpacity")),
            numberField("outlineWidth", { ...appearanceFields.outlineWidth, step: 0.1 }, outlineWidth, flatPaint("outlineWidth")),
        ],
    }, softEffect("glow"), {
        id: "shadow", label: "阴影", pairs: [shadowPair],
        fields: [
            rgbaColorField("shadowColor", "颜色", shadow.shadowColor, flatPaint("shadowColor")),
            opacityField(pct(alpha(shadow.shadowColor) / 255), flatPaint("shadowOpacity")),
            ...Object.entries(shadowFields).map(([id, options]) =>
                numberField(id, { ...options, step: 0.1 }, shadow[id], flatPaint(id))),
        ],
    }, softEffect("longShadow")];
    const localId = (effect, field) => effect + ":" + field;
    return {
        fields: [...fields, ...fillFields, ...wordLimit, ...spacing, ...backdrop.fields, ...effects.flatMap(effect =>
            effect.fields.map(field => ({ ...field, id: localId(effect.id, field.id) }))),
            ...highlights, ...wordBox.fields, ...segmentMotion],
        toggleRows: [{ label: "字形", buttons: styleButtons }],
        groups: [
            { id: "spacing", label: "间距", fields: spacing.map(field => field.id), collapsed: true },
            { id: "backdrop", label: "底框", fields: backdrop.fields.map(field => field.id), collapsed: true },
            ...effects.map(effect => ({
                id: effect.id, label: effect.label, collapsed: true,
                fields: effect.fields.map(field => localId(effect.id, field.id)),
            })),
            { id: "highlight", label: "高亮", fields: highlights.map(field => field.id), collapsed: true },
            { id: "word-box", label: "词盒", fields: wordBox.fields.map(field => field.id), collapsed: true },
            { id: "segment-motion", label: "逐段动画", fields: segmentMotion.map(field => field.id), collapsed: true },
        ],
        pairs: [...backdrop.pairs, ...wordBox.pairs, ...effects.flatMap(effect => (effect.pairs ?? []).map(pair => ({
            ...pair, fields: pair.fields.map(field => localId(effect.id, field)),
        })))],
    };
}

function editPaint(style, field, value) {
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
    if ((field === "outlineColor" || field === "color" && style.gradient === undefined)
        && typeof value === "string" && hexPattern.test(value)) {
        return { ...style, [field]: rgba(value, alpha(style[field] ?? "#ffffff")) };
    }
    if (Object.hasOwn(appearanceFields, field) && isNumber(value, appearanceFields[field])) {
        return { ...style, ...(Object.hasOwn(shadowFields, field) ? shadow : {}), [field]: value };
    }
}

function editEffect(style, kind, field, value) {
    if (!Object.hasOwn(softEffects, kind)) return;
    const defaults = effectDefaults(style, kind);
    const { color, opacity, ...rest } = defaults;
    const properties = softEffects[kind].numbers;
    const effect = Object.fromEntries(Object.entries(rest).filter(([key]) =>
        Object.hasOwn(properties, key) || kind === "longShadow" && key === "steps"));
    const current = { ...effect, color, opacity };
    if (field === "opacity" && isNumber(value, { minimum: 0, maximum: 100 })) {
        return { ...style, [kind]: { ...current, color: rgb(color), opacity: value / 100 } };
    }
    if (field === "color" && typeof value === "string" && hexPattern.test(value)) {
        return { ...style, [kind]: { ...current, color: rgba(value, alpha(color)) } };
    }
    if (Object.hasOwn(properties, field) && isNumber(value, properties[field])) {
        return { ...style, [kind]: { ...current, [field]: value } };
    }
}

function editMotion(style, target, field, value) {
    if (!Object.hasOwn(motions, target)) return;
    const { styleKey = target, kindKey = "kind", framesKey = "frames", initialFrames } = motions[target];
    const motion = style[styleKey] ?? {};
    if (field === "kind" && oneShotMotions.includes(value)) {
        const frames = value !== "none" && (motion[kindKey] ?? "none") === "none" && !motion[framesKey]
            ? { [framesKey]: initialFrames } : {};
        return { ...style, [styleKey]: { ...motion, ...frames, [kindKey]: value } };
    }
    if (field === "frames" && Number.isSafeInteger(value) && isNumber(value, motionFrames)) {
        return { ...style, [styleKey]: { ...motion, [framesKey]: value } };
    }
    if (field === "scale" && target === "activeResponse" && isNumber(value, responseScale)) {
        return { ...style, activeResponse: { ...motion, scale: value / 100 } };
    }
}

function editBoxPaint(box, field, value, backgroundDefault) {
    if (Object.hasOwn(boxNumbers, field) && isNumber(value, boxNumbers[field])) return { ...box, [field]: value };
    const background = box.background ?? backgroundDefault;
    if (field === "background" && typeof value === "string" && hexPattern.test(value)) {
        return { ...box, background: rgba(value, alpha(background)) };
    }
    if (field === "opacity" && isNumber(value, opacityBounds)) {
        return { ...box, background: rgba(background, Math.round(value * 255 / 100)) };
    }
}

export function editStyle(edit, style, item) {
    const { value, field } = edit;
    const typography = style.typography ?? {};
    let next;
    switch (edit.kind) {
        case "typography.set":
            if (!Object.hasOwn(typographyFields, field) || !isNumber(value, typographyFields[field])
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
            const { strikethrough, ...rest } = style;
            return value ? { ...rest, strikethrough: true } : rest;
        }
        case "words-per-line.set":
            if (Number.isSafeInteger(value) && value >= 1 && value <= 10_000) return { ...style, maxWordsPerLine: value };
            break;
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
            const box = editBoxPaint(style.cueBox ?? {}, field, value, "#00000000");
            if (box !== undefined) return { ...style, cueBox: box };
            break;
        }
        case "active-box.set": {
            const box = style.activeBox ?? {};
            if ((field === "mode" && karaokeModes.some(option => option.value === value))
                || (field === "continuity" && boxContinuity.some(option => option.value === value))) {
                return { ...style, activeBox: { ...box, [field]: value } };
            }
            const paint = editBoxPaint(box, field, value, "#ffd54a");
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
        case "motion-rate.set":
            if (Number.isSafeInteger(value) && value >= 1 && value <= 240) {
                return { ...style, motionRate: { numerator: value, denominator: 1 } };
            }
            break;
        case "motion.set":
            next = editMotion(style, edit.target, field, value);
            if (next !== undefined) return next;
            break;
        case "paint.set":
            next = editPaint(style, field, value);
            if (next !== undefined) return next;
            break;
        case "effect.set":
            next = editEffect(style, edit.effect, field, value);
            if (next !== undefined) return next;
            break;
    }
    throw new Error(`Caption ${item} style operation is invalid.`);
}
