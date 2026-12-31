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
      "audio.gain.title": "增益",
      "audio.gain.db": "音量"
    },
    "zh-TW": {
      "audio.gain.title": "增益",
      "audio.gain.db": "音量"
    },
    "en": {
      "audio.gain.title": "Gain",
      "audio.gain.db": "Level"
    },
    "ja": {
      "audio.gain.title": "ゲイン",
      "audio.gain.db": "レベル"
    },
    "ko": {
      "audio.gain.title": "게인",
      "audio.gain.db": "레벨"
    },
    "es": {
      "audio.gain.title": "Ganancia",
      "audio.gain.db": "Nivel"
    },
    "fr": {
      "audio.gain.title": "Gain",
      "audio.gain.db": "Niveau"
    },
    "de": {
      "audio.gain.title": "Verstärkung",
      "audio.gain.db": "Pegel"
    },
    "pt": {
      "audio.gain.title": "Ganho",
      "audio.gain.db": "Nível"
    }
  }
};

export default defineProcess({
  title: msg("audio.gain.title", "Gain"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      gainDb: p.number({ label: msg("audio.gain.db", "Level"), default: 0, min: -60, max: 24, step: 0.5, unit: "dB", slider: true, animatable: true }),
    },
  render: ({ props, animated }) => {
      if (animated.has("gainDb")) {
        const dbExpr = animated.audioExpression("gainDb", props.gainDb);
        const expr = `(st(0\\,${dbExpr})*0+if(lte(ld(0)\\,-60)\\,0\\,pow(10\\,ld(0)/20)))`;
        return {
          controls: ["time"],
          filter: `{{input:signal}}volume='${expr}':eval=frame{{output}}`,
        };
      }
      const linear = props.gainDb <= -60 ? 0 : 10 ** (props.gainDb / 20);
      return {
        controls: [],
        filter: `{{input:signal}}volume=${linear.toFixed(6)}{{output}}`,
        staticGain: linear,
      };
    },
});
