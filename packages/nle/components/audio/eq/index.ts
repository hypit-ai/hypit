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
      "audio.eq.title": "参数均衡器",
      "audio.eq.lowCut": "低切",
      "audio.eq.lowGain": "低频",
      "audio.eq.midFreq": "中频频率",
      "audio.eq.midGain": "中频增益",
      "audio.eq.midQ": "中频 Q 值",
      "audio.eq.highGain": "高频",
    },
    "zh-TW": {
      "audio.eq.title": "參數等化器",
      "audio.eq.lowCut": "低切",
      "audio.eq.lowGain": "低頻",
      "audio.eq.midFreq": "中頻頻率",
      "audio.eq.midGain": "中頻增益",
      "audio.eq.midQ": "中頻 Q 值",
      "audio.eq.highGain": "高頻",
    },
    "en": {
      "audio.eq.title": "Parametric EQ",
      "audio.eq.lowCut": "Low cut",
      "audio.eq.lowGain": "Low shelf",
      "audio.eq.midFreq": "Mid frequency",
      "audio.eq.midGain": "Mid gain",
      "audio.eq.midQ": "Mid Q",
      "audio.eq.highGain": "High shelf",
    },
    "ja": {
      "audio.eq.title": "パラメトリックEQ",
      "audio.eq.lowCut": "ローカット",
      "audio.eq.lowGain": "ローシェルフ",
      "audio.eq.midFreq": "中域周波数",
      "audio.eq.midGain": "中域ゲイン",
      "audio.eq.midQ": "中域Q",
      "audio.eq.highGain": "ハイシェルフ",
    },
    "ko": {
      "audio.eq.title": "파라메트릭 EQ",
      "audio.eq.lowCut": "로우 컷",
      "audio.eq.lowGain": "저음 쉘프",
      "audio.eq.midFreq": "중음 주파수",
      "audio.eq.midGain": "중음 게인",
      "audio.eq.midQ": "중음 Q",
      "audio.eq.highGain": "고음 쉘프",
    },
    "es": {
      "audio.eq.title": "Ecualizador paramétrico",
      "audio.eq.lowCut": "Corte graves",
      "audio.eq.lowGain": "Graves",
      "audio.eq.midFreq": "Frecuencia medios",
      "audio.eq.midGain": "Ganancia medios",
      "audio.eq.midQ": "Q medios",
      "audio.eq.highGain": "Agudos",
    },
    "fr": {
      "audio.eq.title": "Égaliseur paramétrique",
      "audio.eq.lowCut": "Coupe-bas",
      "audio.eq.lowGain": "Basses",
      "audio.eq.midFreq": "Fréquence médiums",
      "audio.eq.midGain": "Gain médiums",
      "audio.eq.midQ": "Q médiums",
      "audio.eq.highGain": "Aigus",
    },
    "de": {
      "audio.eq.title": "Parametrischer EQ",
      "audio.eq.lowCut": "Tiefensperre",
      "audio.eq.lowGain": "Tiefen",
      "audio.eq.midFreq": "Mittenfrequenz",
      "audio.eq.midGain": "Mittenpegel",
      "audio.eq.midQ": "Mitten-Q",
      "audio.eq.highGain": "Höhen",
    },
    "pt": {
      "audio.eq.title": "EQ paramétrico",
      "audio.eq.lowCut": "Corte graves",
      "audio.eq.lowGain": "Graves",
      "audio.eq.midFreq": "Frequência médios",
      "audio.eq.midGain": "Ganho médios",
      "audio.eq.midQ": "Q médios",
      "audio.eq.highGain": "Agudos",
    }
  }
};

export default defineProcess({
  title: msg("audio.eq.title", "Parametric EQ"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      eq: p.group({
        label: msg("audio.eq.title", "Parametric EQ"),
        shared: true,
        flat: true,
        fields: {
          lowCutHz: p.number({ label: msg("audio.eq.lowCut", "Low cut"), default: 80, min: 20, max: 300, step: 5, unit: "Hz", slider: true }),
          lowGainDb: p.number({ label: msg("audio.eq.lowGain", "Low shelf"), default: 0, min: -18, max: 18, step: 0.5, unit: "dB", slider: true }),
          midFreqHz: p.number({ label: msg("audio.eq.midFreq", "Mid frequency"), default: 2500, min: 200, max: 8000, step: 50, unit: "Hz", slider: true }),
          midGainDb: p.number({ label: msg("audio.eq.midGain", "Mid gain"), default: 0, min: -18, max: 18, step: 0.5, unit: "dB", slider: true }),
          midQ: p.number({ label: msg("audio.eq.midQ", "Mid Q"), default: 1.2, min: 0.3, max: 8, step: 0.1, slider: true }),
          highGainDb: p.number({ label: msg("audio.eq.highGain", "High shelf"), default: 0, min: -18, max: 18, step: 0.5, unit: "dB", slider: true }),
        },
      }),
    },
  render: ({ props }) => {
      const { eq } = props;
      const chain: string[] = [];
      if (eq.lowCutHz > 20) chain.push(`highpass=f=${eq.lowCutHz}`);
      if (eq.lowGainDb !== 0) chain.push(`bass=g=${eq.lowGainDb}:f=120:t=q:w=0.7`);
      if (eq.midGainDb !== 0) chain.push(`equalizer=f=${eq.midFreqHz}:t=q:w=${eq.midQ}:g=${eq.midGainDb}`);
      if (eq.highGainDb !== 0) chain.push(`treble=g=${eq.highGainDb}:f=6000:t=q:w=0.7`);
      return {
        controls: [],
        filter: `{{input:signal}}${chain.length === 0 ? "anull" : chain.join(",")}{{output}}`,
      };
    },
});
