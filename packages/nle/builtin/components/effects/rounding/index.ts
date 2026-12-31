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
      "style.rounding.title": "圆角",
      "style.rounding.radius": "半径"
    },
    "zh-TW": {
      "style.rounding.title": "圓角",
      "style.rounding.radius": "半徑"
    },
    "en": {
      "style.rounding.title": "Rounded Corners",
      "style.rounding.radius": "Radius"
    },
    "ja": {
      "style.rounding.title": "角丸",
      "style.rounding.radius": "半径"
    },
    "ko": {
      "style.rounding.title": "모서리 둥글게",
      "style.rounding.radius": "반경"
    },
    "es": {
      "style.rounding.title": "Esquinas redondeadas",
      "style.rounding.radius": "Radio"
    },
    "fr": {
      "style.rounding.title": "Coins arrondis",
      "style.rounding.radius": "Rayon"
    },
    "de": {
      "style.rounding.title": "Abgerundete Ecken",
      "style.rounding.radius": "Radius"
    },
    "pt": {
      "style.rounding.title": "Cantos arredondados",
      "style.rounding.radius": "Raio"
    }
  }
};

export default defineProcess({
  title: msg("style.rounding.title", "Rounded Corners"),
  localization,
  processTiming: false,
  props: {
      radius: p.number({ label: msg("style.rounding.radius", "Radius"), default: 24, min: 0, max: 2048, step: 1, unit: "px", slider: true, animatable: true }),
    },
  render: ({ props, animated }) => ({
      ...(animated.has("radius") ? { controls: ["time"] } : {}),
      spatial: {
        state: {
          clip: "reference",
          ...(props.radius > 0 ? { clipRadius: props.radius } : {}),
        },
        ...(animated.has("radius") ? {
          clipRadiusParam: "radius",
          animatedParams: animated.compilePictureParams(["radius"]),
        } : {}),
      },
    }),
});
