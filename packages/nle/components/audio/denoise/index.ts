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
      "audio.denoise.title": "降噪",
      "audio.denoise.reduction": "降噪强度",
      "audio.denoise.noiseFloor": "底噪阈值",
      "audio.denoise.gate": "噪声门",
    },
    "zh-TW": {
      "audio.denoise.title": "降噪",
      "audio.denoise.reduction": "降噪強度",
      "audio.denoise.noiseFloor": "底噪閾值",
      "audio.denoise.gate": "雜訊門",
    },
    "en": {
      "audio.denoise.title": "Denoise",
      "audio.denoise.reduction": "Reduction",
      "audio.denoise.noiseFloor": "Noise floor",
      "audio.denoise.gate": "Gate threshold",
    },
    "ja": {
      "audio.denoise.title": "ノイズ除去",
      "audio.denoise.reduction": "除去量",
      "audio.denoise.noiseFloor": "ノイズフロア",
      "audio.denoise.gate": "ゲート閾値",
    },
    "ko": {
      "audio.denoise.title": "노이즈 제거",
      "audio.denoise.reduction": "제거 강도",
      "audio.denoise.noiseFloor": "노이즈 플로어",
      "audio.denoise.gate": "게이트 임계값",
    },
    "es": {
      "audio.denoise.title": "Reducción de ruido",
      "audio.denoise.reduction": "Reducción",
      "audio.denoise.noiseFloor": "Piso de ruido",
      "audio.denoise.gate": "Puerta de ruido",
    },
    "fr": {
      "audio.denoise.title": "Réduction de bruit",
      "audio.denoise.reduction": "Réduction",
      "audio.denoise.noiseFloor": "Plancher de bruit",
      "audio.denoise.gate": "Seuil de gate",
    },
    "de": {
      "audio.denoise.title": "Rauschunterdrückung",
      "audio.denoise.reduction": "Reduktion",
      "audio.denoise.noiseFloor": "Grundrauschen",
      "audio.denoise.gate": "Gate-Schwelle",
    },
    "pt": {
      "audio.denoise.title": "Redução de ruído",
      "audio.denoise.reduction": "Redução",
      "audio.denoise.noiseFloor": "Piso de ruído",
      "audio.denoise.gate": "Noise gate",
    }
  }
};

const dbToLinear = (db: number): number => 10 ** (db / 20);

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export default defineProcess({
  title: msg("audio.denoise.title", "Denoise"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      reductionDb: p.number({ label: msg("audio.denoise.reduction", "Reduction"), default: 12, min: 0, max: 40, step: 1, unit: "dB", slider: true }),
      noiseFloorDb: p.number({ label: msg("audio.denoise.noiseFloor", "Noise floor"), default: -45, min: -80, max: -20, step: 1, unit: "dB", slider: true }),
      gateThresholdDb: p.number({ label: msg("audio.denoise.gate", "Gate threshold"), default: -80, min: -80, max: -15, step: 1, unit: "dB", slider: true }),
    },
  render: ({ props }) => {
      const chain: string[] = [];
      if (props.reductionDb > 0) {
        chain.push(`afftdn=nr=${Math.max(0.01, props.reductionDb)}:nf=${props.noiseFloorDb}`);
      }
      if (props.gateThresholdDb > -80) {
        const gate = clamp(dbToLinear(props.gateThresholdDb), 0.0001, 1);
        chain.push(`agate=threshold=${gate.toFixed(6)}:ratio=4:attack=10:release=140:range=0.05`);
      }
      return {
        controls: [],
        filter: `{{input:signal}}${chain.length === 0 ? "anull" : chain.join(",")}{{output}}`,
      };
    },
});
