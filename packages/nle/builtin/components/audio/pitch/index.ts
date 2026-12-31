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
      "audio.pitch.title": "变调",
      "audio.pitch.semitones": "半音",
      "audio.pitch.cents": "微调",
    },
    "zh-TW": {
      "audio.pitch.title": "變調",
      "audio.pitch.semitones": "半音",
      "audio.pitch.cents": "微調",
    },
    "en": {
      "audio.pitch.title": "Pitch Shift",
      "audio.pitch.semitones": "Semitones",
      "audio.pitch.cents": "Fine tune",
    },
    "ja": {
      "audio.pitch.title": "ピッチシフト",
      "audio.pitch.semitones": "半音",
      "audio.pitch.cents": "微調整",
    },
    "ko": {
      "audio.pitch.title": "피치 시프트",
      "audio.pitch.semitones": "반음",
      "audio.pitch.cents": "미세 조정",
    },
    "es": {
      "audio.pitch.title": "Cambio de tono",
      "audio.pitch.semitones": "Semitonos",
      "audio.pitch.cents": "Ajuste fino",
    },
    "fr": {
      "audio.pitch.title": "Transposition",
      "audio.pitch.semitones": "Demi-tons",
      "audio.pitch.cents": "Accord fin",
    },
    "de": {
      "audio.pitch.title": "Tonhöhe",
      "audio.pitch.semitones": "Halbtöne",
      "audio.pitch.cents": "Feinabstimmung",
    },
    "pt": {
      "audio.pitch.title": "Mudança de tom",
      "audio.pitch.semitones": "Semitons",
      "audio.pitch.cents": "Ajuste fino",
    }
  }
};

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

function atempoExpressionChain(targetExpr: string, approxFactor: number): string {
  const filters: string[] = [];
  let remaining = approxFactor;
  let scale = 1;
  while (remaining > 2) {
    filters.push("atempo=2");
    remaining /= 2;
    scale *= 0.5;
  }
  while (remaining < 0.5) {
    filters.push("atempo=0.5");
    remaining /= 0.5;
    scale *= 2;
  }
  const expr = scale === 1 ? targetExpr : `(${targetExpr})*${scale}`;
  filters.push(`atempo=${expr}`);
  return filters.join(",");
}

export default defineProcess({
  title: msg("audio.pitch.title", "Pitch Shift"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      semitones: p.number({ label: msg("audio.pitch.semitones", "Semitones"), default: 0, min: -12, max: 12, step: 0.5, slider: true }),
      cents: p.number({ label: msg("audio.pitch.cents", "Fine tune"), default: 0, min: -50, max: 50, step: 1, slider: true }),
    },
  render: ({ props }) => {
      const totalSemitones = clamp(props.semitones + props.cents / 100, -12.5, 12.5);
      if (Math.abs(totalSemitones) < 1e-4) {
        return { controls: [], filter: "{{input:signal}}anull{{output}}" };
      }
      const ratio = 2 ** (totalSemitones / 12);
      const rateExpr = `round({{sampleRate}}*${ratio.toFixed(8)})`;
      const tempoExpr = `{{sampleRate}}/${rateExpr}`;
      return {
        controls: [],
        filter: `{{input:signal}}asetrate=${rateExpr},aresample={{sampleRate}}:first_pts=0,${atempoExpressionChain(tempoExpr, 1 / ratio)},asetpts=PTS-STARTPTS{{output}}`,
      };
    },
});
