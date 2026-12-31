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
      "audio.deesser.title": "去齿音",
      "audio.deesser.intensity": "强度",
      "audio.deesser.maxReduction": "最大衰减",
      "audio.deesser.frequency": "频段聚焦",
      "audio.deesser.listen": "监听齿音",
    },
    "zh-TW": {
      "audio.deesser.title": "去齒音",
      "audio.deesser.intensity": "強度",
      "audio.deesser.maxReduction": "最大衰減",
      "audio.deesser.frequency": "頻段聚焦",
      "audio.deesser.listen": "監聽齒音",
    },
    "en": {
      "audio.deesser.title": "De-esser",
      "audio.deesser.intensity": "Intensity",
      "audio.deesser.maxReduction": "Max reduction",
      "audio.deesser.frequency": "Band focus",
      "audio.deesser.listen": "Listen sibilance",
    },
    "ja": {
      "audio.deesser.title": "ディエッサー",
      "audio.deesser.intensity": "強度",
      "audio.deesser.maxReduction": "最大減衰",
      "audio.deesser.frequency": "帯域フォーカス",
      "audio.deesser.listen": "歯擦音のみ試聴",
    },
    "ko": {
      "audio.deesser.title": "디에서",
      "audio.deesser.intensity": "강도",
      "audio.deesser.maxReduction": "최대 감쇠",
      "audio.deesser.frequency": "대역 초점",
      "audio.deesser.listen": "치찰음만 듣기",
    },
    "es": {
      "audio.deesser.title": "De-esser",
      "audio.deesser.intensity": "Intensidad",
      "audio.deesser.maxReduction": "Reducción máx.",
      "audio.deesser.frequency": "Enfoque de banda",
      "audio.deesser.listen": "Escuchar sibilancia",
    },
    "fr": {
      "audio.deesser.title": "Dé-esseur",
      "audio.deesser.intensity": "Intensité",
      "audio.deesser.maxReduction": "Réduction max.",
      "audio.deesser.frequency": "Bande cible",
      "audio.deesser.listen": "Écouter sibilance",
    },
    "de": {
      "audio.deesser.title": "De-Esser",
      "audio.deesser.intensity": "Intensität",
      "audio.deesser.maxReduction": "Max. Absenkung",
      "audio.deesser.frequency": "Bandfokus",
      "audio.deesser.listen": "Zischlaute vorhören",
    },
    "pt": {
      "audio.deesser.title": "De-esser",
      "audio.deesser.intensity": "Intensidade",
      "audio.deesser.maxReduction": "Redução máx.",
      "audio.deesser.frequency": "Foco da banda",
      "audio.deesser.listen": "Ouvir sibilância",
    }
  }
};

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export default defineProcess({
  title: msg("audio.deesser.title", "De-esser"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      intensity: p.number({ label: msg("audio.deesser.intensity", "Intensity"), default: 50, min: 0, max: 100, step: 1, unit: "%", slider: true }),
      maxReduction: p.number({ label: msg("audio.deesser.maxReduction", "Max reduction"), default: 50, min: 0, max: 100, step: 1, unit: "%", slider: true }),
      frequency: p.number({ label: msg("audio.deesser.frequency", "Band focus"), default: 50, min: 0, max: 100, step: 1, unit: "%", slider: true }),
      listenSibilance: p.boolean({ label: msg("audio.deesser.listen", "Listen sibilance"), default: false }),
    },
  render: ({ props }) => {
      if (props.intensity <= 0 && !props.listenSibilance) {
        return { controls: [], filter: "{{input:signal}}anull{{output}}" };
      }
      const i = clamp(props.intensity / 100, 0, 1).toFixed(4);
      const m = clamp(props.maxReduction / 100, 0, 1).toFixed(4);
      const f = clamp(props.frequency / 100, 0, 1).toFixed(4);
      const s = props.listenSibilance ? "e" : "o";
      return {
        controls: [],
        filter: `{{input:signal}}deesser=i=${i}:m=${m}:f=${f}:s=${s}{{output}}`,
      };
    },
});
