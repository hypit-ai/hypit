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
      "audio.compressor.title": "动态压缩器",
      "audio.compressor.threshold": "阈值",
      "audio.compressor.ratio": "压缩比",
      "audio.compressor.attack": "起始",
      "audio.compressor.release": "释放",
      "audio.compressor.makeup": "增益补偿",
      "audio.compressor.mix": "混合",
    },
    "zh-TW": {
      "audio.compressor.title": "動態壓縮器",
      "audio.compressor.threshold": "閾值",
      "audio.compressor.ratio": "壓縮比",
      "audio.compressor.attack": "起始",
      "audio.compressor.release": "釋放",
      "audio.compressor.makeup": "增益補償",
      "audio.compressor.mix": "混合",
    },
    "en": {
      "audio.compressor.title": "Compressor",
      "audio.compressor.threshold": "Threshold",
      "audio.compressor.ratio": "Ratio",
      "audio.compressor.attack": "Attack",
      "audio.compressor.release": "Release",
      "audio.compressor.makeup": "Makeup gain",
      "audio.compressor.mix": "Mix",
    },
    "ja": {
      "audio.compressor.title": "コンプレッサー",
      "audio.compressor.threshold": "スレッショルド",
      "audio.compressor.ratio": "レシオ",
      "audio.compressor.attack": "アタック",
      "audio.compressor.release": "リリース",
      "audio.compressor.makeup": "メイクアップ",
      "audio.compressor.mix": "ミックス",
    },
    "ko": {
      "audio.compressor.title": "컴프레서",
      "audio.compressor.threshold": "임계값",
      "audio.compressor.ratio": "압축비",
      "audio.compressor.attack": "어택",
      "audio.compressor.release": "릴리즈",
      "audio.compressor.makeup": "메이크업 게인",
      "audio.compressor.mix": "믹스",
    },
    "es": {
      "audio.compressor.title": "Compresor",
      "audio.compressor.threshold": "Umbral",
      "audio.compressor.ratio": "Relación",
      "audio.compressor.attack": "Ataque",
      "audio.compressor.release": "Liberación",
      "audio.compressor.makeup": "Compensación",
      "audio.compressor.mix": "Mezcla",
    },
    "fr": {
      "audio.compressor.title": "Compresseur",
      "audio.compressor.threshold": "Seuil",
      "audio.compressor.ratio": "Ratio",
      "audio.compressor.attack": "Attaque",
      "audio.compressor.release": "Relâchement",
      "audio.compressor.makeup": "Compensation",
      "audio.compressor.mix": "Mix",
    },
    "de": {
      "audio.compressor.title": "Kompressor",
      "audio.compressor.threshold": "Schwellenwert",
      "audio.compressor.ratio": "Verhältnis",
      "audio.compressor.attack": "Attack",
      "audio.compressor.release": "Release",
      "audio.compressor.makeup": "Makeup-Gain",
      "audio.compressor.mix": "Mix",
    },
    "pt": {
      "audio.compressor.title": "Compressor",
      "audio.compressor.threshold": "Limiar",
      "audio.compressor.ratio": "Taxa",
      "audio.compressor.attack": "Ataque",
      "audio.compressor.release": "Liberação",
      "audio.compressor.makeup": "Compensação",
      "audio.compressor.mix": "Mix",
    }
  }
};

const dbToLinear = (db: number): number => 10 ** (db / 20);

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export default defineProcess({
  title: msg("audio.compressor.title", "Compressor"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      compressor: p.group({
        label: msg("audio.compressor.title", "Compressor"),
        shared: true,
        flat: true,
        fields: {
          thresholdDb: p.number({ label: msg("audio.compressor.threshold", "Threshold"), default: -18, min: -60, max: 0, step: 0.5, unit: "dB", slider: true }),
          ratio: p.number({ label: msg("audio.compressor.ratio", "Ratio"), default: 4, min: 1, max: 20, step: 0.5, unit: ":1", slider: true }),
          attackMs: p.number({ label: msg("audio.compressor.attack", "Attack"), default: 15, min: 1, max: 500, step: 1, unit: "ms", slider: true }),
          releaseMs: p.number({ label: msg("audio.compressor.release", "Release"), default: 200, min: 20, max: 2000, step: 10, unit: "ms", slider: true }),
          makeupDb: p.number({ label: msg("audio.compressor.makeup", "Makeup gain"), default: 3, min: 0, max: 24, step: 0.5, unit: "dB", slider: true }),
          mix: p.number({ label: msg("audio.compressor.mix", "Mix"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true }),
        },
      }),
    },
  render: ({ props }) => {
      const { compressor } = props;
      const threshold = clamp(dbToLinear(compressor.thresholdDb), 0.001, 1);
      const makeup = clamp(dbToLinear(compressor.makeupDb), 1, 64);
      const mix = clamp(compressor.mix / 100, 0, 1);
      return {
        controls: [],
        filter: `{{input:signal}}acompressor=threshold=${threshold.toFixed(6)}:ratio=${compressor.ratio}:attack=${compressor.attackMs}:release=${compressor.releaseMs}:makeup=${makeup.toFixed(4)}:knee=2.8:mix=${mix.toFixed(4)}{{output}}`,
      };
    },
});
