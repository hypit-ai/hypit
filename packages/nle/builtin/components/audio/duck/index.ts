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
      "audio.duck.title": "侧链闪避",
      "audio.duck.sidechain": "旁链源",
      "audio.duck.threshold": "阈值",
      "audio.duck.ratio": "压缩比",
      "audio.duck.attack": "起始",
      "audio.duck.release": "释放"
    },
    "zh-TW": {
      "audio.duck.title": "側鏈閃避",
      "audio.duck.sidechain": "旁鏈源",
      "audio.duck.threshold": "閾值",
      "audio.duck.ratio": "壓縮比",
      "audio.duck.attack": "起始",
      "audio.duck.release": "釋放"
    },
    "en": {
      "audio.duck.title": "Sidechain Duck",
      "audio.duck.sidechain": "Sidechain",
      "audio.duck.threshold": "Threshold",
      "audio.duck.ratio": "Ratio",
      "audio.duck.attack": "Attack",
      "audio.duck.release": "Release"
    },
    "ja": {
      "audio.duck.title": "サイドチェインダッキング",
      "audio.duck.sidechain": "サイドチェイン入力",
      "audio.duck.threshold": "スレッショルド",
      "audio.duck.ratio": "レシオ",
      "audio.duck.attack": "アタック",
      "audio.duck.release": "リリース"
    },
    "ko": {
      "audio.duck.title": "사이드체인 더킹",
      "audio.duck.sidechain": "사이드체인 소스",
      "audio.duck.threshold": "임계값",
      "audio.duck.ratio": "압축비",
      "audio.duck.attack": "어택",
      "audio.duck.release": "릴리즈"
    },
    "es": {
      "audio.duck.title": "Atenuación sidechain",
      "audio.duck.sidechain": "Fuente sidechain",
      "audio.duck.threshold": "Umbral",
      "audio.duck.ratio": "Relación",
      "audio.duck.attack": "Ataque",
      "audio.duck.release": "Liberación"
    },
    "fr": {
      "audio.duck.title": "Ducking sidechain",
      "audio.duck.sidechain": "Source sidechain",
      "audio.duck.threshold": "Seuil",
      "audio.duck.ratio": "Ratio",
      "audio.duck.attack": "Attaque",
      "audio.duck.release": "Relâchement"
    },
    "de": {
      "audio.duck.title": "Sidechain-Ducking",
      "audio.duck.sidechain": "Sidechain-Quelle",
      "audio.duck.threshold": "Schwellenwert",
      "audio.duck.ratio": "Verhältnis",
      "audio.duck.attack": "Attack",
      "audio.duck.release": "Release"
    },
    "pt": {
      "audio.duck.title": "Ducking sidechain",
      "audio.duck.sidechain": "Fonte sidechain",
      "audio.duck.threshold": "Limiar",
      "audio.duck.ratio": "Taxa",
      "audio.duck.attack": "Ataque",
      "audio.duck.release": "Liberação"
    }
  }
};

export default defineProcess({
  title: msg("audio.duck.title", "Sidechain Duck"),
  localization,
  medium: "audio",
  scopes: ["bus"],
  busInputs: {
      sidechain: { label: msg("audio.duck.sidechain", "Sidechain") },
    },
  processTiming: false,
  props: {
      thresholdDb: p.number({ label: msg("audio.duck.threshold", "Threshold"), default: -32, min: -60, max: 0, step: 1, unit: "dB", slider: true }),
      ratio: p.number({ label: msg("audio.duck.ratio", "Ratio"), default: 8, min: 1, max: 20, step: 0.5, unit: ":1", slider: true }),
      attackMs: p.number({ label: msg("audio.duck.attack", "Attack"), default: 30, min: 1, max: 2000, step: 1, unit: "ms" }),
      releaseMs: p.number({ label: msg("audio.duck.release", "Release"), default: 400, min: 10, max: 9000, step: 10, unit: "ms" }),
    },
  render: ({ props }) => {
      const threshold = 10 ** (props.thresholdDb / 20);
      return {
        controls: [],
        filter: `{{input:sidechain}}apad{{local:key}};{{input:signal}}{{local:key}}sidechaincompress=threshold=${threshold.toFixed(6)}:ratio=${props.ratio}:attack=${props.attackMs}:release=${props.releaseMs}{{output}}`,
      };
    },
});
