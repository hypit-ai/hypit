import {
  defineProcess,
  gaussianBlurSupportRadius,
  msg,
  p,
  type HypitComponentLocalization,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "common.color": "颜色",
      "common.opacity": "不透明度",
      "common.offset": "偏移",
      "common.blur": "模糊",
      "style.shadow.title": "阴影"
    },
    "zh-TW": {
      "common.color": "顏色",
      "common.opacity": "不透明度",
      "common.offset": "偏移",
      "common.blur": "模糊",
      "style.shadow.title": "陰影"
    },
    "en": {
      "common.color": "Color",
      "common.opacity": "Opacity",
      "common.offset": "Offset",
      "common.blur": "Blur",
      "style.shadow.title": "Drop Shadow"
    },
    "ja": {
      "common.color": "カラー",
      "common.opacity": "不透明度",
      "common.offset": "オフセット",
      "common.blur": "ぼかし",
      "style.shadow.title": "ドロップシャドウ"
    },
    "ko": {
      "common.color": "색상",
      "common.opacity": "불투명도",
      "common.offset": "오프셋",
      "common.blur": "흐림",
      "style.shadow.title": "그림자"
    },
    "es": {
      "common.color": "Color",
      "common.opacity": "Opacidad",
      "common.offset": "Desplazamiento",
      "common.blur": "Desenfoque",
      "style.shadow.title": "Sombra paralela"
    },
    "fr": {
      "common.color": "Couleur",
      "common.opacity": "Opacité",
      "common.offset": "Décalage",
      "common.blur": "Flou",
      "style.shadow.title": "Ombre portée"
    },
    "de": {
      "common.color": "Farbe",
      "common.opacity": "Deckkraft",
      "common.offset": "Versatz",
      "common.blur": "Weichzeichner",
      "style.shadow.title": "Schlagschatten"
    },
    "pt": {
      "common.color": "Cor",
      "common.opacity": "Opacidade",
      "common.offset": "Deslocamento",
      "common.blur": "Desfoque",
      "style.shadow.title": "Sombra projetada"
    }
  }
};

function hexRgb(hex: string): readonly [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16) / 255,
    Number.parseInt(hex.slice(3, 5), 16) / 255,
    Number.parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

export default defineProcess({
  title: msg("style.shadow.title", "Drop Shadow"),
  localization,
  processTiming: false,
  props: {
      color: p.color({ label: msg("common.color", "Color"), default: "#000000", animatable: true }),
      opacity: p.number({ label: msg("common.opacity", "Opacity"), default: 75, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
      offset: p.vec2({ label: msg("common.offset", "Offset"), default: [0, 18], prefixes: ["X", "Y"], min: -512, max: 512, step: 1, unit: "px", animatable: true }),
      blur: p.number({ label: msg("common.blur", "Blur"), default: 34, min: 0, max: 256, step: 1, unit: "px", slider: true, animatable: true }),
    },
  render: ({ props, animated }) => {
      const [x, y] = props.offset;
      const maxBlur = animated.numberBounds("blur", props.blur).max;
      const [xBounds, yBounds] = animated.vec2Bounds("offset", props.offset);
      const blurSupport = gaussianBlurSupportRadius(maxBlur);
      const outset = {
        left: Math.max(0, blurSupport - xBounds.min),
        right: Math.max(0, blurSupport + xBounds.max),
        top: Math.max(0, blurSupport - yBounds.min),
        bottom: Math.max(0, blurSupport + yBounds.max),
      };
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shadow: {
          color: hexRgb(props.color),
          ...(animated.has("color") ? { colorParam: "color" } : {}),
          opacity: props.opacity / 100,
          ...(animated.has("opacity") ? { opacityParam: "opacity", opacityScale: 0.01 } : {}),
          offset: [x, y],
          ...(animated.has("offset") ? { offsetParam: "offset" } : {}),
          ...(animated.has("offset.0") ? { offsetXParam: "offset.0" } : {}),
          ...(animated.has("offset.1") ? { offsetYParam: "offset.1" } : {}),
          blur: props.blur,
          ...(animated.has("blur") ? { blurParam: "blur" } : {}),
          outset,
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        },
      };
    },
});
