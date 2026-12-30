import {
  defineProcess,
  msg,
  p,
  type HypitComponentLocalization,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "common.color": "颜色",
      "common.width": "宽度",
      "style.border.title": "描边"
    },
    "zh-TW": {
      "common.color": "顏色",
      "common.width": "寬度",
      "style.border.title": "描邊"
    },
    "en": {
      "common.color": "Color",
      "common.width": "Width",
      "style.border.title": "Border"
    },
    "ja": {
      "common.color": "カラー",
      "common.width": "幅",
      "style.border.title": "枠線"
    },
    "ko": {
      "common.color": "색상",
      "common.width": "두께",
      "style.border.title": "테두리"
    },
    "es": {
      "common.color": "Color",
      "common.width": "Ancho",
      "style.border.title": "Borde"
    },
    "fr": {
      "common.color": "Couleur",
      "common.width": "Épaisseur",
      "style.border.title": "Bordure"
    },
    "de": {
      "common.color": "Farbe",
      "common.width": "Stärke",
      "style.border.title": "Rahmen"
    },
    "pt": {
      "common.color": "Cor",
      "common.width": "Largura",
      "style.border.title": "Borda"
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
  title: msg("style.border.title", "Border"),
  localization,
  processTiming: false,
  props: {
      color: p.color({ label: msg("common.color", "Color"), default: "#ffffff", animatable: true }),
      width: p.number({ label: msg("common.width", "Width"), default: 4, min: 0, max: 128, step: 0.5, unit: "px", slider: true, animatable: true }),
    },
  render: ({ props, animated }) => ({
      ...(animated.any ? { controls: ["time"] } : {}),
      border: {
        color: hexRgb(props.color),
        ...(animated.has("color") ? { colorParam: "color" } : {}),
        width: props.width,
        ...(animated.has("width") ? { widthParam: "width" } : {}),
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
      },
    }),
});
