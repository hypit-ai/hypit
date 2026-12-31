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
      "audio.reverb.title": "空间混响",
      "audio.reverb.size": "空间大小",
      "audio.reverb.decay": "衰减",
      "audio.reverb.damping": "高频阻尼",
      "audio.reverb.mix": "干湿比",
    },
    "zh-TW": {
      "audio.reverb.title": "空間殘響",
      "audio.reverb.size": "空間大小",
      "audio.reverb.decay": "衰減",
      "audio.reverb.damping": "高頻阻尼",
      "audio.reverb.mix": "乾濕比",
    },
    "en": {
      "audio.reverb.title": "Reverb",
      "audio.reverb.size": "Room size",
      "audio.reverb.decay": "Decay",
      "audio.reverb.damping": "Damping",
      "audio.reverb.mix": "Mix",
    },
    "ja": {
      "audio.reverb.title": "リバーブ",
      "audio.reverb.size": "ルームサイズ",
      "audio.reverb.decay": "ディケイ",
      "audio.reverb.damping": "高域ダンピング",
      "audio.reverb.mix": "ミックス",
    },
    "ko": {
      "audio.reverb.title": "리버브",
      "audio.reverb.size": "공간 크기",
      "audio.reverb.decay": "감쇠",
      "audio.reverb.damping": "고역 댐핑",
      "audio.reverb.mix": "믹스",
    },
    "es": {
      "audio.reverb.title": "Reverberación",
      "audio.reverb.size": "Tamaño de sala",
      "audio.reverb.decay": "Decaimiento",
      "audio.reverb.damping": "Amortiguación",
      "audio.reverb.mix": "Mezcla",
    },
    "fr": {
      "audio.reverb.title": "Réverbération",
      "audio.reverb.size": "Taille de salle",
      "audio.reverb.decay": "Déclin",
      "audio.reverb.damping": "Amortissement",
      "audio.reverb.mix": "Mix",
    },
    "de": {
      "audio.reverb.title": "Hall",
      "audio.reverb.size": "Raumgröße",
      "audio.reverb.decay": "Abklingzeit",
      "audio.reverb.damping": "Dämpfung",
      "audio.reverb.mix": "Mix",
    },
    "pt": {
      "audio.reverb.title": "Reverb",
      "audio.reverb.size": "Tamanho da sala",
      "audio.reverb.decay": "Decaimento",
      "audio.reverb.damping": "Amortecimento",
      "audio.reverb.mix": "Mix",
    }
  }
};

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export default defineProcess({
  title: msg("audio.reverb.title", "Reverb"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      size: p.number({ label: msg("audio.reverb.size", "Room size"), default: 45, min: 10, max: 100, step: 1, unit: "%", slider: true }),
      decay: p.number({ label: msg("audio.reverb.decay", "Decay"), default: 45, min: 10, max: 90, step: 1, unit: "%", slider: true }),
      damping: p.number({ label: msg("audio.reverb.damping", "Damping"), default: 6000, min: 1000, max: 16000, step: 250, unit: "Hz", slider: true }),
      mix: p.number({ label: msg("audio.reverb.mix", "Mix"), default: 30, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
    },
  render: ({ props, animated }) => {
      const animMix = animated.has("mix");
      if (!animMix && props.mix <= 0) {
        return { controls: [], filter: "{{input:signal}}anull{{output}}" };
      }
      const scale = props.size / 50;
      const preDelay = Math.max(5, Math.round(14 * scale));
      const d1 = Math.max(11, Math.round(29 * scale));
      const d2 = Math.max(19, Math.round(53 * scale));
      const d3 = Math.max(31, Math.round(89 * scale));
      const d4 = Math.max(23, Math.round(41 * scale));
      const d5 = Math.max(37, Math.round(73 * scale));
      const df = clamp(props.decay / 100, 0.1, 0.9);
      const g1 = (0.58 * df).toFixed(3);
      const g2 = (0.42 * df).toFixed(3);
      const g3 = (0.28 * df).toFixed(3);
      const g4 = (0.48 * df).toFixed(3);
      const g5 = (0.31 * df).toFixed(3);
      const wetChain = `adelay=${preDelay}:all=1,aecho=0.75:0.78:${d1}|${d2}|${d3}:${g1}|${g2}|${g3},aecho=0.65:0.72:${d4}|${d5}:${g4}|${g5},lowpass=f=${props.damping}`;
      if (animMix) {
        const mixExpr = animated.audioExpression("mix", props.mix);
        const wetExpr = `clip((${mixExpr})/100\\,0\\,1)`;
        const dryExpr = `(1-clip((${mixExpr})/100\\,0\\,1))`;
        return {
          controls: ["time"],
          filter: `{{input:signal}}asplit=2{{local:dry_in}}{{local:wet_in}};{{local:dry_in}}volume='${dryExpr}':eval=frame{{local:dry}};{{local:wet_in}}${wetChain},volume='${wetExpr}':eval=frame{{local:wet}};{{local:dry}}{{local:wet}}amix=inputs=2:duration=longest:dropout_transition=0:normalize=0{{output}}`,
        };
      }
      if (props.mix >= 100) {
        return { controls: [], filter: `{{input:signal}}${wetChain}{{output}}` };
      }
      const wet = (props.mix / 100).toFixed(4);
      const dry = (1 - props.mix / 100).toFixed(4);
      return {
        controls: [],
        filter: `{{input:signal}}asplit=2{{local:dry_in}}{{local:wet_in}};{{local:dry_in}}volume=${dry}{{local:dry}};{{local:wet_in}}${wetChain},volume=${wet}{{local:wet}};{{local:dry}}{{local:wet}}amix=inputs=2:duration=longest:dropout_transition=0:normalize=0{{output}}`,
      };
    },
});
