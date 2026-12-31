import {
  defineProcess,
  gaussianBlurSupportRadius,
  msg,
  p,
  type HypitComponentLocalization,
  type NleAnimatedPath,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "common.opacity": "不透明度",
      "mask.title": "矢量遮罩",
      "mask.paths": "路径",
      "mask.mode": "布尔模式",
      "mask.mode.add": "相加",
      "mask.mode.subtract": "减去",
      "mask.mode.intersect": "相交",
      "mask.path": "路径",
      "mask.feather": "羽化",
      "mask.expansion": "扩展",
      "mask.invert": "反转",
    },
    "zh-TW": {
      "common.opacity": "不透明度",
      "mask.title": "向量遮罩",
      "mask.paths": "路徑",
      "mask.mode": "布林模式",
      "mask.mode.add": "相加",
      "mask.mode.subtract": "減去",
      "mask.mode.intersect": "相交",
      "mask.path": "路徑",
      "mask.feather": "羽化",
      "mask.expansion": "擴展",
      "mask.invert": "反轉",
    },
    "en": {
      "common.opacity": "Opacity",
      "mask.title": "Vector Mask",
      "mask.paths": "Paths",
      "mask.mode": "Mode",
      "mask.mode.add": "Add",
      "mask.mode.subtract": "Subtract",
      "mask.mode.intersect": "Intersect",
      "mask.path": "Path",
      "mask.feather": "Feather",
      "mask.expansion": "Expansion",
      "mask.invert": "Invert",
    },
    "ja": {
      "common.opacity": "不透明度",
      "mask.title": "ベクターマスク",
      "mask.paths": "パス",
      "mask.mode": "モード",
      "mask.mode.add": "加算",
      "mask.mode.subtract": "減算",
      "mask.mode.intersect": "交差",
      "mask.path": "パス",
      "mask.feather": "ぼかし",
      "mask.expansion": "拡張",
      "mask.invert": "反転",
    },
    "ko": {
      "common.opacity": "불투명도",
      "mask.title": "벡터 마스크",
      "mask.paths": "패스",
      "mask.mode": "모드",
      "mask.mode.add": "더하기",
      "mask.mode.subtract": "빼기",
      "mask.mode.intersect": "교차",
      "mask.path": "패스",
      "mask.feather": "페더",
      "mask.expansion": "확장",
      "mask.invert": "반전",
    },
    "es": {
      "common.opacity": "Opacidad",
      "mask.title": "Máscara vectorial",
      "mask.paths": "Trazados",
      "mask.mode": "Modo",
      "mask.mode.add": "Sumar",
      "mask.mode.subtract": "Restar",
      "mask.mode.intersect": "Intersecar",
      "mask.path": "Trazado",
      "mask.feather": "Calado",
      "mask.expansion": "Expansión",
      "mask.invert": "Invertir",
    },
    "fr": {
      "common.opacity": "Opacité",
      "mask.title": "Masque vectoriel",
      "mask.paths": "Tracés",
      "mask.mode": "Mode",
      "mask.mode.add": "Addition",
      "mask.mode.subtract": "Soustraction",
      "mask.mode.intersect": "Intersection",
      "mask.path": "Tracé",
      "mask.feather": "Contour progressif",
      "mask.expansion": "Expansion",
      "mask.invert": "Inverser",
    },
    "de": {
      "common.opacity": "Deckkraft",
      "mask.title": "Vektormaske",
      "mask.paths": "Pfade",
      "mask.mode": "Modus",
      "mask.mode.add": "Addieren",
      "mask.mode.subtract": "Subtrahieren",
      "mask.mode.intersect": "Schnittmenge",
      "mask.path": "Pfad",
      "mask.feather": "Weiche Kante",
      "mask.expansion": "Ausdehnung",
      "mask.invert": "Umkehren",
    },
    "pt": {
      "common.opacity": "Opacidade",
      "mask.title": "Máscara vetorial",
      "mask.paths": "Caminhos",
      "mask.mode": "Modo",
      "mask.mode.add": "Adicionar",
      "mask.mode.subtract": "Subtrair",
      "mask.mode.intersect": "Interseção",
      "mask.path": "Caminho",
      "mask.feather": "Difusão",
      "mask.expansion": "Expansão",
      "mask.invert": "Inverter",
    }
  }
};

const defaultRectPath: NleAnimatedPath = {
  closed: true,
  points: [
    { p: [0.15, 0.15] },
    { p: [0.85, 0.15] },
    { p: [0.85, 0.85] },
    { p: [0.15, 0.85] },
  ],
};

export default defineProcess({
  title: msg("mask.title", "Vector Mask"),
  localization,
  processTiming: false,
  props: {
      masks: p.list({
        label: msg("mask.paths", "Paths"),
        minItems: 1,
        default: [{ mode: "add", path: defaultRectPath, opacity: 100, invert: false }],
        item: {
          mode: p.select({
            label: msg("mask.mode", "Mode"),
            default: "add",
            display: "segments",
            options: [
              { value: "add", label: msg("mask.mode.add", "Add") },
              { value: "subtract", label: msg("mask.mode.subtract", "Subtract") },
              { value: "intersect", label: msg("mask.mode.intersect", "Intersect") },
            ],
          }),
          path: p.path({
            label: msg("mask.path", "Path"),
            default: defaultRectPath,
            animatable: true,
          }),
          opacity: p.number({
            label: msg("common.opacity", "Opacity"),
            default: 100,
            min: 0,
            max: 100,
            step: 1,
            unit: "%",
            slider: true,
            animatable: true,
          }),
          invert: p.boolean({
            label: msg("mask.invert", "Invert"),
            default: false,
          }),
        },
      }),
      feather: p.number({
        label: msg("mask.feather", "Feather"),
        default: 0,
        min: 0,
        max: 256,
        step: 1,
        unit: "px",
        slider: true,
        animatable: true,
      }),
      expansion: p.number({
        label: msg("mask.expansion", "Expansion"),
        default: 0,
        min: -256,
        max: 256,
        step: 1,
        unit: "px",
        slider: true,
        animatable: true,
      }),
      opacity: p.number({
        label: msg("common.opacity", "Opacity"),
        default: 100,
        min: 0,
        max: 100,
        step: 1,
        unit: "%",
        slider: true,
        animatable: true,
      }),
      invert: p.boolean({
        label: msg("mask.invert", "Invert"),
        default: false,
      }),
    },
  render: ({ props, animated }) => {
      const shapes = props.masks.map(row => {
        const pathKey = `masks.${row.id}.path`;
        const opacityKey = `masks.${row.id}.opacity`;
        return {
          path: row.path,
          mode: row.mode,
          ...(animated.has(pathKey) ? { pathParam: pathKey } : {}),
          opacity: row.opacity / 100,
          ...(animated.has(opacityKey) ? { opacityParam: opacityKey, opacityScale: 0.01 } : {}),
          ...(row.invert ? { invert: true } : {}),
        };
      });
      const maxExpansion = animated.numberBounds("expansion", props.expansion).max;
      const maxFeather = animated.numberBounds("feather", props.feather).max;
      const pad = Math.max(0, maxExpansion) + gaussianBlurSupportRadius(maxFeather);
      const outset = pad > 0 ? { top: pad, right: pad, bottom: pad, left: pad } : undefined;
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        pathMask: {
          shapes,
          expansion: props.expansion,
          ...(animated.has("expansion") ? { expansionParam: "expansion" } : {}),
          feather: props.feather,
          ...(animated.has("feather") ? { featherParam: "feather" } : {}),
          opacity: props.opacity / 100,
          ...(animated.has("opacity") ? { opacityParam: "opacity", opacityScale: 0.01 } : {}),
          ...(props.invert ? { invert: true } : {}),
          ...(outset === undefined ? {} : { outset }),
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        },
      };
    },
});
