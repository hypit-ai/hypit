import {
  defineTransition,
  msg,
  p,
  type HypitComponentLocalization,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "common.easing": "缓动",
      "common.easing.linear": "线性",
      "common.easing.easeIn": "缓入",
      "common.easing.easeOut": "缓出",
      "common.easing.easeInOut": "缓入缓出",
      "transition.dissolve.title": "叠化"
    },
    "zh-TW": {
      "common.easing": "緩動",
      "common.easing.linear": "線性",
      "common.easing.easeIn": "緩入",
      "common.easing.easeOut": "緩出",
      "common.easing.easeInOut": "緩入緩出",
      "transition.dissolve.title": "疊化"
    },
    "en": {
      "common.easing": "Easing",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Ease in",
      "common.easing.easeOut": "Ease out",
      "common.easing.easeInOut": "Ease in-out",
      "transition.dissolve.title": "Cross Dissolve"
    },
    "ja": {
      "common.easing": "イージング",
      "common.easing.linear": "リニア",
      "common.easing.easeIn": "イーズイン",
      "common.easing.easeOut": "イーズアウト",
      "common.easing.easeInOut": "イーズインアウト",
      "transition.dissolve.title": "クロスディゾルブ"
    },
    "ko": {
      "common.easing": "이징",
      "common.easing.linear": "선형",
      "common.easing.easeIn": "이지 인",
      "common.easing.easeOut": "이지 아웃",
      "common.easing.easeInOut": "이지 인아웃",
      "transition.dissolve.title": "교차 디졸브"
    },
    "es": {
      "common.easing": "Curva de velocidad",
      "common.easing.linear": "Lineal",
      "common.easing.easeIn": "Entrada suave",
      "common.easing.easeOut": "Salida suave",
      "common.easing.easeInOut": "Entrada y salida suave",
      "transition.dissolve.title": "Disolución cruzada"
    },
    "fr": {
      "common.easing": "Lissage",
      "common.easing.linear": "Linéaire",
      "common.easing.easeIn": "Accélération",
      "common.easing.easeOut": "Décélération",
      "common.easing.easeInOut": "Accélération-décélération",
      "transition.dissolve.title": "Fondu enchaîné"
    },
    "de": {
      "common.easing": "Easing",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Ease-In",
      "common.easing.easeOut": "Ease-Out",
      "common.easing.easeInOut": "Ease-In-Out",
      "transition.dissolve.title": "Überblendung"
    },
    "pt": {
      "common.easing": "Suavização",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Entrada suave",
      "common.easing.easeOut": "Saída suave",
      "common.easing.easeInOut": "Entrada e saída suave",
      "transition.dissolve.title": "Dissolução cruzada"
    }
  }
};

const easingField = p.select({
  label: msg("common.easing", "Easing"),
  default: "ease-in-out",
  options: [
    { value: "linear", label: msg("common.easing.linear", "Linear") },
    { value: "ease-in", label: msg("common.easing.easeIn", "Ease in") },
    { value: "ease-out", label: msg("common.easing.easeOut", "Ease out") },
    { value: "ease-in-out", label: msg("common.easing.easeInOut", "Ease in-out") },
  ],
});

export default defineTransition({
  title: msg("transition.dissolve.title", "Cross Dissolve"),
  localization,
  duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
  props: {
      easing: easingField,
    },
  render: ({ props, domain }) => ({
      controls: ["progress"],
      dissolve: {
        easing: props.easing,
        duration: { ticks: domain.duration.ticks, timeBase: { ...domain.duration.timeBase } },
        progressControl: "progress",
      },
    }),
});
