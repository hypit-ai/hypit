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
      "audio.delay.title": "延迟回声",
      "audio.delay.time": "延迟时间",
      "audio.delay.feedback": "反馈",
      "audio.delay.damping": "高频阻尼",
      "audio.delay.pingPong": "乒乓立体声",
      "audio.delay.mix": "干湿比",
    },
    "zh-TW": {
      "audio.delay.title": "延遲回聲",
      "audio.delay.time": "延遲時間",
      "audio.delay.feedback": "回饋",
      "audio.delay.damping": "高頻阻尼",
      "audio.delay.pingPong": "乒乓立體聲",
      "audio.delay.mix": "乾濕比",
    },
    "en": {
      "audio.delay.title": "Delay",
      "audio.delay.time": "Delay time",
      "audio.delay.feedback": "Feedback",
      "audio.delay.damping": "Tone damping",
      "audio.delay.pingPong": "Ping-pong stereo",
      "audio.delay.mix": "Mix",
    },
    "ja": {
      "audio.delay.title": "ディレイ",
      "audio.delay.time": "ディレイ時間",
      "audio.delay.feedback": "フィードバック",
      "audio.delay.damping": "高域ダンピング",
      "audio.delay.pingPong": "ピンポンステレオ",
      "audio.delay.mix": "ミックス",
    },
    "ko": {
      "audio.delay.title": "딜레이",
      "audio.delay.time": "지연 시간",
      "audio.delay.feedback": "피드백",
      "audio.delay.damping": "고역 감쇠",
      "audio.delay.pingPong": "핑퐁 스테레오",
      "audio.delay.mix": "믹스",
    },
    "es": {
      "audio.delay.title": "Retardo",
      "audio.delay.time": "Tiempo",
      "audio.delay.feedback": "Realimentación",
      "audio.delay.damping": "Amortiguación",
      "audio.delay.pingPong": "Ping-pong estéreo",
      "audio.delay.mix": "Mezcla",
    },
    "fr": {
      "audio.delay.title": "Délai",
      "audio.delay.time": "Temps",
      "audio.delay.feedback": "Rétroaction",
      "audio.delay.damping": "Amortissement",
      "audio.delay.pingPong": "Ping-pong stéréo",
      "audio.delay.mix": "Mix",
    },
    "de": {
      "audio.delay.title": "Delay",
      "audio.delay.time": "Verzögerung",
      "audio.delay.feedback": "Feedback",
      "audio.delay.damping": "Höhendämpfung",
      "audio.delay.pingPong": "Ping-Pong Stereo",
      "audio.delay.mix": "Mix",
    },
    "pt": {
      "audio.delay.title": "Delay",
      "audio.delay.time": "Tempo",
      "audio.delay.feedback": "Feedback",
      "audio.delay.damping": "Amortecimento",
      "audio.delay.pingPong": "Ping-pong estéreo",
      "audio.delay.mix": "Mix",
    }
  }
};

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export default defineProcess({
  title: msg("audio.delay.title", "Delay"),
  localization,
  medium: "audio",
  scopes: ["item", "track", "bus"],
  processTiming: false,
  props: {
      timeMs: p.number({ label: msg("audio.delay.time", "Delay time"), default: 250, min: 20, max: 2000, step: 10, unit: "ms", slider: true }),
      feedback: p.number({ label: msg("audio.delay.feedback", "Feedback"), default: 35, min: 0, max: 85, step: 1, unit: "%", slider: true }),
      dampingHz: p.number({ label: msg("audio.delay.damping", "Tone damping"), default: 5500, min: 800, max: 16000, step: 100, unit: "Hz", slider: true }),
      pingPong: p.boolean({ label: msg("audio.delay.pingPong", "Ping-pong stereo"), default: false }),
      mix: p.number({ label: msg("audio.delay.mix", "Mix"), default: 25, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
    },
  render: ({ props, animated }) => {
      const animMix = animated.has("mix");
      if (!animMix && props.mix <= 0) {
        return { controls: [], filter: "{{input:signal}}anull{{output}}" };
      }
      const timeMs = Math.round(clamp(props.timeMs, 20, 2000));
      const fb = clamp(props.feedback / 100, 0, 0.85);
      const damping = clamp(props.dampingHz, 800, 16000);
      const wetStages: string[] = [];
      if (props.pingPong) {
        // Mono-sum then alternate L (1T, 3T, 5T...) and R (2T, 4T, 6T...) with exact geometric decay.
        const rightHalf = (Math.max(0.05, fb) * 0.5).toFixed(4);
        wetStages.push(`aformat=channel_layouts=stereo`, `pan=stereo|c0=0.5*c0+0.5*c1|c1=${rightHalf}*c0+${rightHalf}*c1`);
        wetStages.push(`adelay=${timeMs}|${timeMs * 2}`);
        const delays: number[] = [];
        const decays: string[] = [];
        let gain = fb * fb;
        for (let step = 1; step <= 4 && gain >= 0.02; step += 1) {
          delays.push(timeMs * 2 * step);
          decays.push(gain.toFixed(4));
          gain *= fb * fb;
        }
        if (delays.length > 0) {
          wetStages.push(`aecho=1.0:1.0:${delays.join("|")}:${decays.join("|")}`);
        }
      } else {
        wetStages.push(`adelay=${timeMs}:all=1`);
        const delays: number[] = [];
        const decays: string[] = [];
        let gain = fb;
        for (let step = 1; step <= 6 && gain >= 0.02; step += 1) {
          delays.push(timeMs * step);
          decays.push(gain.toFixed(4));
          gain *= fb;
        }
        if (delays.length > 0) {
          wetStages.push(`aecho=1.0:1.0:${delays.join("|")}:${decays.join("|")}`);
        }
      }
      if (damping < 16000) wetStages.push(`lowpass=f=${damping}`);
      const wetChain = wetStages.join(",");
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
