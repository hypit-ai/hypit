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
      "audio.loudness.title": "响度标准化",
      "audio.loudness.target": "目标响度",
      "audio.loudness.truePeak": "真峰值",
      "audio.loudness.lra": "响度范围",
    },
    "zh-TW": {
      "audio.loudness.title": "響度標準化",
      "audio.loudness.target": "目標響度",
      "audio.loudness.truePeak": "真峰值",
      "audio.loudness.lra": "響度範圍",
    },
    "en": {
      "audio.loudness.title": "Loudness",
      "audio.loudness.target": "Target",
      "audio.loudness.truePeak": "True peak",
      "audio.loudness.lra": "Loudness range",
    },
    "ja": {
      "audio.loudness.title": "ラウドネス正規化",
      "audio.loudness.target": "目標ラウドネス",
      "audio.loudness.truePeak": "トゥルーピーク",
      "audio.loudness.lra": "ラウドネスレンジ",
    },
    "ko": {
      "audio.loudness.title": "라우든니스 정규화",
      "audio.loudness.target": "목표 음량",
      "audio.loudness.truePeak": "트루 피크",
      "audio.loudness.lra": "음량 범위",
    },
    "es": {
      "audio.loudness.title": "Normalización de sonoridad",
      "audio.loudness.target": "Objetivo",
      "audio.loudness.truePeak": "Pico real",
      "audio.loudness.lra": "Rango dinámico",
    },
    "fr": {
      "audio.loudness.title": "Normalisation de sonie",
      "audio.loudness.target": "Cible",
      "audio.loudness.truePeak": "Crête réelle",
      "audio.loudness.lra": "Plage de sonie",
    },
    "de": {
      "audio.loudness.title": "Lautheit",
      "audio.loudness.target": "Zielwert",
      "audio.loudness.truePeak": "True Peak",
      "audio.loudness.lra": "Lautheitsbereich",
    },
    "pt": {
      "audio.loudness.title": "Normalização de loudness",
      "audio.loudness.target": "Alvo",
      "audio.loudness.truePeak": "True peak",
      "audio.loudness.lra": "Faixa dinâmica",
    }
  }
};

export default defineProcess({
  title: msg("audio.loudness.title", "Loudness"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      targetLufs: p.number({ label: msg("audio.loudness.target", "Target"), default: -14, min: -30, max: -8, step: 0.5, slider: true }),
      truePeakDb: p.number({ label: msg("audio.loudness.truePeak", "True peak"), default: -1, min: -6, max: -0.1, step: 0.1, unit: "dB", slider: true }),
      lra: p.number({ label: msg("audio.loudness.lra", "Loudness range"), default: 11, min: 1, max: 20, step: 1 }),
    },
  render: ({ props }) => ({
      controls: [],
      filter: `{{input:signal}}loudnorm=I=${props.targetLufs}:TP=${props.truePeakDb}:LRA=${props.lra}{{output}}`,
    }),
});
