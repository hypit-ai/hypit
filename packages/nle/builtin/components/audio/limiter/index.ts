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
      "audio.limiter.title": "限制器",
      "audio.limiter.inputGain": "输入推升",
      "audio.limiter.ceiling": "峰值上限",
      "audio.limiter.attack": "起始",
      "audio.limiter.release": "释放",
    },
    "zh-TW": {
      "audio.limiter.title": "限制器",
      "audio.limiter.inputGain": "輸入推升",
      "audio.limiter.ceiling": "峰值上限",
      "audio.limiter.attack": "起始",
      "audio.limiter.release": "釋放",
    },
    "en": {
      "audio.limiter.title": "Limiter",
      "audio.limiter.inputGain": "Input boost",
      "audio.limiter.ceiling": "Ceiling",
      "audio.limiter.attack": "Attack",
      "audio.limiter.release": "Release",
    },
    "ja": {
      "audio.limiter.title": "リミッター",
      "audio.limiter.inputGain": "入力ブースト",
      "audio.limiter.ceiling": "シーリング",
      "audio.limiter.attack": "アタック",
      "audio.limiter.release": "リリース",
    },
    "ko": {
      "audio.limiter.title": "리미터",
      "audio.limiter.inputGain": "입력 부스트",
      "audio.limiter.ceiling": "상한선",
      "audio.limiter.attack": "어택",
      "audio.limiter.release": "릴리즈",
    },
    "es": {
      "audio.limiter.title": "Limitador",
      "audio.limiter.inputGain": "Impulso de entrada",
      "audio.limiter.ceiling": "Techo",
      "audio.limiter.attack": "Ataque",
      "audio.limiter.release": "Liberación",
    },
    "fr": {
      "audio.limiter.title": "Limiteur",
      "audio.limiter.inputGain": "Gain d'entrée",
      "audio.limiter.ceiling": "Plafond",
      "audio.limiter.attack": "Attaque",
      "audio.limiter.release": "Relâchement",
    },
    "de": {
      "audio.limiter.title": "Limiter",
      "audio.limiter.inputGain": "Eingangsboost",
      "audio.limiter.ceiling": "Obergrenze",
      "audio.limiter.attack": "Attack",
      "audio.limiter.release": "Release",
    },
    "pt": {
      "audio.limiter.title": "Limitador",
      "audio.limiter.inputGain": "Ganho de entrada",
      "audio.limiter.ceiling": "Teto",
      "audio.limiter.attack": "Ataque",
      "audio.limiter.release": "Liberação",
    }
  }
};

const dbToLinear = (db: number): number => 10 ** (db / 20);

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export default defineProcess({
  title: msg("audio.limiter.title", "Limiter"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      inputGainDb: p.number({ label: msg("audio.limiter.inputGain", "Input boost"), default: 0, min: 0, max: 24, step: 0.5, unit: "dB", slider: true }),
      ceilingDb: p.number({ label: msg("audio.limiter.ceiling", "Ceiling"), default: -1, min: -18, max: 0, step: 0.1, unit: "dB", slider: true }),
      attackMs: p.number({ label: msg("audio.limiter.attack", "Attack"), default: 5, min: 0.5, max: 50, step: 0.5, unit: "ms" }),
      releaseMs: p.number({ label: msg("audio.limiter.release", "Release"), default: 50, min: 10, max: 500, step: 5, unit: "ms" }),
    },
  render: ({ props }) => {
      const levelIn = clamp(dbToLinear(props.inputGainDb), 0.015625, 64);
      const limit = clamp(dbToLinear(props.ceilingDb), 0.0625, 1);
      return {
        controls: [],
        filter: `{{input:signal}}alimiter=level_in=${levelIn.toFixed(4)}:limit=${limit.toFixed(6)}:attack=${props.attackMs}:release=${props.releaseMs}:level=false:latency=true{{output}}`,
      };
    },
});
