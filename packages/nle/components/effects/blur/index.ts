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
      "effect.blur.title": "高斯模糊",
      "effect.blur.radius": "模糊半径"
    },
    "zh-TW": {
      "effect.blur.title": "高斯模糊",
      "effect.blur.radius": "模糊半徑"
    },
    "en": {
      "effect.blur.title": "Gaussian Blur",
      "effect.blur.radius": "Blur radius"
    },
    "ja": {
      "effect.blur.title": "ガウスぼかし",
      "effect.blur.radius": "ぼかし半径"
    },
    "ko": {
      "effect.blur.title": "가우시안 흐림",
      "effect.blur.radius": "흐림 반경"
    },
    "es": {
      "effect.blur.title": "Desenfoque gaussiano",
      "effect.blur.radius": "Radio de desenfoque"
    },
    "fr": {
      "effect.blur.title": "Flou gaussien",
      "effect.blur.radius": "Rayon de flou"
    },
    "de": {
      "effect.blur.title": "Gaußscher Weichzeichner",
      "effect.blur.radius": "Weichzeichner-Radius"
    },
    "pt": {
      "effect.blur.title": "Desfoque gaussiano",
      "effect.blur.radius": "Raio de desfoque"
    }
  }
};

export default defineProcess({
  title: msg("effect.blur.title", "Gaussian Blur"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      radius: p.number({ label: msg("effect.blur.radius", "Blur radius"), default: 16, min: 0, max: 120, step: 0.5, unit: "px", slider: true, animatable: true }),
    },
  render: ({ props, animated }) => {
      const isAnimated = animated.has("radius");
      return {
        ...(isAnimated ? { controls: ["time"] } : {}),
        blur: {
          radius: props.radius,
          ...(isAnimated ? {
            radiusParam: "radius",
            animatedParams: animated.compilePictureParams(["radius"]),
          } : {}),
        },
      };
    },
});
