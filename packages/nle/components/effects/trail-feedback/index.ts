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
      "effect.trailFeedback.title": "光绘残影反馈",
      "effect.trailFeedback.decay": "衰减系数",
      "effect.trailFeedback.mixMode": "混合模式",
      "effect.trailFeedback.mixMode.lighten": "变亮光绘",
      "effect.trailFeedback.mixMode.blend": "叠加混合",
      "effect.trailFeedback.prerollSeconds": "预卷时长"
    },
    "zh-TW": {
      "effect.trailFeedback.title": "光繪殘影回饋",
      "effect.trailFeedback.decay": "衰減係數",
      "effect.trailFeedback.mixMode": "混合模式",
      "effect.trailFeedback.mixMode.lighten": "變亮光繪",
      "effect.trailFeedback.mixMode.blend": "疊加混合",
      "effect.trailFeedback.prerollSeconds": "預捲時長"
    },
    "en": {
      "effect.trailFeedback.title": "Trail Feedback",
      "effect.trailFeedback.decay": "Decay",
      "effect.trailFeedback.mixMode": "Mix mode",
      "effect.trailFeedback.mixMode.lighten": "Lighten",
      "effect.trailFeedback.mixMode.blend": "Blend",
      "effect.trailFeedback.prerollSeconds": "Preroll window"
    },
    "ja": {
      "effect.trailFeedback.title": "トレイルフィードバック",
      "effect.trailFeedback.decay": "減衰",
      "effect.trailFeedback.mixMode": "ブレンドモード",
      "effect.trailFeedback.mixMode.lighten": "比較（明）",
      "effect.trailFeedback.mixMode.blend": "ブレンド",
      "effect.trailFeedback.prerollSeconds": "プリロール時間"
    },
    "ko": {
      "effect.trailFeedback.title": "트레일 피드백",
      "effect.trailFeedback.decay": "감쇠",
      "effect.trailFeedback.mixMode": "혼합 모드",
      "effect.trailFeedback.mixMode.lighten": "밝게",
      "effect.trailFeedback.mixMode.blend": "블렌드",
      "effect.trailFeedback.prerollSeconds": "프리롤 시간"
    },
    "es": {
      "effect.trailFeedback.title": "Estela con realimentación",
      "effect.trailFeedback.decay": "Decaimiento",
      "effect.trailFeedback.mixMode": "Modo de mezcla",
      "effect.trailFeedback.mixMode.lighten": "Aclarar",
      "effect.trailFeedback.mixMode.blend": "Mezclar",
      "effect.trailFeedback.prerollSeconds": "Ventana de prerroll"
    },
    "fr": {
      "effect.trailFeedback.title": "Traînée rétroactive",
      "effect.trailFeedback.decay": "Atténuation",
      "effect.trailFeedback.mixMode": "Mode de fusion",
      "effect.trailFeedback.mixMode.lighten": "Éclaircir",
      "effect.trailFeedback.mixMode.blend": "Mélanger",
      "effect.trailFeedback.prerollSeconds": "Fenêtre de pré-lecture"
    },
    "de": {
      "effect.trailFeedback.title": "Nachleucht-Feedback",
      "effect.trailFeedback.decay": "Abklingen",
      "effect.trailFeedback.mixMode": "Mischmodus",
      "effect.trailFeedback.mixMode.lighten": "Aufhellen",
      "effect.trailFeedback.mixMode.blend": "Überblenden",
      "effect.trailFeedback.prerollSeconds": "Vorlaufzeit"
    },
    "pt": {
      "effect.trailFeedback.title": "Rastro por realimentação",
      "effect.trailFeedback.decay": "Decaimento",
      "effect.trailFeedback.mixMode": "Modo de mistura",
      "effect.trailFeedback.mixMode.lighten": "Clarear",
      "effect.trailFeedback.mixMode.blend": "Mesclar",
      "effect.trailFeedback.prerollSeconds": "Janela de pré-rolagem"
    }
  }
};

const trailFeedbackFragment = `
struct Params {
  u_decay: f32,
  u_mode: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let curr = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  let prev = textureSampleLevel(u_prev, samp, in.uv, 0.0);
  let rawDecay = clamp(u.u_decay, 0.0, 0.995);
  let dtScale = max(b.u_frame_duration * 30.0, 1e-4);
  let decay = select(pow(rawDecay, dtScale), 0.0, rawDecay <= 1e-5);
  let faded = prev * decay;
  if (u.u_mode < 0.5) {
    return max(curr, faded);
  }
  let hasPrev = smoothstep(0.0, 1e-4, prev.a);
  return mix(curr, prev, decay * hasPrev);
}
`;

export default defineProcess({
  title: msg("effect.trailFeedback.title", "Trail Feedback"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      decay: p.number({ label: msg("effect.trailFeedback.decay", "Decay"), default: 0.85, min: 0.05, max: 0.98, step: 0.01, slider: true, animatable: true }),
      mixMode: p.select({
        label: msg("effect.trailFeedback.mixMode", "Mix mode"),
        default: "lighten",
        display: "segments",
        options: [
          { value: "lighten", label: msg("effect.trailFeedback.mixMode.lighten", "Lighten") },
          { value: "blend", label: msg("effect.trailFeedback.mixMode.blend", "Blend") },
        ],
      }),
      prerollSeconds: p.number({ label: msg("effect.trailFeedback.prerollSeconds", "Preroll window"), default: 2, min: 0, max: 6, step: 0.25, unit: "s", slider: true }),
    },
  render: ({ props, animated }) => {
      const modeVal = props.mixMode === "blend" ? 1 : 0;
      const prerollMs = Math.max(0, Math.min(10000, Math.round(props.prerollSeconds * 1000)));
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          spatial: { includeReference: true },
          inputMargin: { top: 0, right: 0, bottom: 0, left: 0 },
          precision: "rgba16f",
          feedback: {
            buffers: {
              prev: { source: "accum", precision: "rgba16f" },
            },
            preroll: { ticks: String(prerollMs), timeBase: { numerator: 1, denominator: 1000 } },
          },
          passes: [{
            id: "accum",
            fragment: trailFeedbackFragment,
            inputs: { u_signal: "signal", u_prev: "prev" },
            precision: "rgba16f",
          }],
          uniforms: {
            u_decay: props.decay,
            u_mode: modeVal,
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(animated.has("decay") ? { uniformBindings: { u_decay: "decay" } } : {}),
        },
      };
    },
});
