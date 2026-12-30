import {
  defineProcess,
  msg,
  p,
  type HypitComponentLocalization,
  type PictureUniformBinding,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "effect.chromatic.intensity": "强度",
      "effect.filmGateWeave.title": "胶片片门抖动",
      "effect.filmGateWeave.amount": "抖动幅度",
      "effect.filmGateWeave.rotation": "角度微抖",
      "effect.filmGateWeave.speed": "频率速度",
      "effect.filmGateWeave.overscan": "边缘过扫缩放",
      "effect.filmGateWeave.seed": "随机种子"
    },
    "zh-TW": {
      "effect.chromatic.intensity": "強度",
      "effect.filmGateWeave.title": "底片片門抖動",
      "effect.filmGateWeave.amount": "抖動幅度",
      "effect.filmGateWeave.rotation": "角度微抖",
      "effect.filmGateWeave.speed": "頻率速度",
      "effect.filmGateWeave.overscan": "邊緣過掃縮放",
      "effect.filmGateWeave.seed": "隨機種子"
    },
    "en": {
      "effect.chromatic.intensity": "Intensity",
      "effect.filmGateWeave.title": "Film Gate Weave",
      "effect.filmGateWeave.amount": "Weave amplitude",
      "effect.filmGateWeave.rotation": "Angular jitter",
      "effect.filmGateWeave.speed": "Speed",
      "effect.filmGateWeave.overscan": "Edge overscan",
      "effect.filmGateWeave.seed": "Seed"
    },
    "ja": {
      "effect.chromatic.intensity": "強さ",
      "effect.filmGateWeave.title": "フィルムゲートウィーブ",
      "effect.filmGateWeave.amount": "揺れ幅",
      "effect.filmGateWeave.rotation": "回転ジッター",
      "effect.filmGateWeave.speed": "速度",
      "effect.filmGateWeave.overscan": "エッジオーバースキャン",
      "effect.filmGateWeave.seed": "シード"
    },
    "ko": {
      "effect.chromatic.intensity": "강도",
      "effect.filmGateWeave.title": "필름 게이트 위브",
      "effect.filmGateWeave.amount": "흔들림 폭",
      "effect.filmGateWeave.rotation": "회전 지터",
      "effect.filmGateWeave.speed": "속도",
      "effect.filmGateWeave.overscan": "가장자리 오버스캔",
      "effect.filmGateWeave.seed": "시드"
    },
    "es": {
      "effect.chromatic.intensity": "Intensidad",
      "effect.filmGateWeave.title": "Vibración de ventanilla fílmica",
      "effect.filmGateWeave.amount": "Amplitud",
      "effect.filmGateWeave.rotation": "Fluctuación angular",
      "effect.filmGateWeave.speed": "Velocidad",
      "effect.filmGateWeave.overscan": "Sobreescaneo",
      "effect.filmGateWeave.seed": "Semilla"
    },
    "fr": {
      "effect.chromatic.intensity": "Intensité",
      "effect.filmGateWeave.title": "Flottement de fenêtre argentique",
      "effect.filmGateWeave.amount": "Amplitude",
      "effect.filmGateWeave.rotation": "Gigue angulaire",
      "effect.filmGateWeave.speed": "Vitesse",
      "effect.filmGateWeave.overscan": "Surbalayage",
      "effect.filmGateWeave.seed": "Graine"
    },
    "de": {
      "effect.chromatic.intensity": "Stärke",
      "effect.filmGateWeave.title": "Filmbildstand-Schwankung",
      "effect.filmGateWeave.amount": "Amplitude",
      "effect.filmGateWeave.rotation": "Winkelzittern",
      "effect.filmGateWeave.speed": "Geschwindigkeit",
      "effect.filmGateWeave.overscan": "Rand-Overscan",
      "effect.filmGateWeave.seed": "Startwert"
    },
    "pt": {
      "effect.chromatic.intensity": "Intensidade",
      "effect.filmGateWeave.title": "Oscilação de janela de filme",
      "effect.filmGateWeave.amount": "Amplitude",
      "effect.filmGateWeave.rotation": "Tremulação angular",
      "effect.filmGateWeave.speed": "Velocidade",
      "effect.filmGateWeave.overscan": "Overscan de borda",
      "effect.filmGateWeave.seed": "Semente"
    }
  }
};

const filmGateWeaveFragment = `
struct Params {
  u_intensity: f32,
  u_amount: f32,
  u_rotationRad: f32,
  u_speed: f32,
  u_overscan: f32,
  u_seed: f32,
};

fn gateValueNoise(t: f32, ch: f32) -> f32 {
  let i = floor(t);
  let f = t - i;
  let s = f * f * (3.0 - 2.0 * f);
  let a = hypitHash12(vec2<f32>(i, ch)) * 2.0 - 1.0;
  let b1 = hypitHash12(vec2<f32>(i + 1.0, ch)) * 2.0 - 1.0;
  return mix(a, b1, s);
}

fn gateWeaveAxis(t: f32, ch: f32) -> f32 {
  // Multi-band projector gate registration: slow mechanical reel drift + mid wobble + subtle 24fps perforation chatter.
  return gateValueNoise(t * 2.3, ch) * 0.52
    + gateValueNoise(t * 7.7 + 19.3, ch + 7.1) * 0.31
    + gateValueNoise(t * 21.5 + 47.7, ch + 13.7) * 0.17;
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let intensity = clamp(u.u_intensity, 0.0, 1.0);
  if (intensity <= 1e-4) { return sample_u_signal(in.uv, 0.0); }
  let regMin = b.u_region.xy;
  let regSize = max(b.u_region.zw, vec2<f32>(1.0));
  let refMin = b.u_reference.xy;
  let refSize = max(b.u_reference.zw, vec2<f32>(1.0));
  let centerWorld = refMin + refSize * 0.5;
  let worldPos = regMin + in.uv * regSize;

  let t = b.u_time * max(u.u_speed, 0.05);
  let seedBase = u.u_seed * 3.17;
  let dx = gateWeaveAxis(t, seedBase + 1.0) * u.u_amount * intensity;
  let dy = gateWeaveAxis(t, seedBase + 29.0) * (u.u_amount * 0.78) * intensity;
  let ang = gateWeaveAxis(t, seedBase + 71.0) * u.u_rotationRad * intensity;
  let invZoom = 1.0 / (1.0 + max(u.u_overscan, 0.0) * intensity);

  let rel = (worldPos - centerWorld) * invZoom;
  let c = cos(ang);
  let s = sin(ang);
  let rot = vec2<f32>(rel.x * c - rel.y * s, rel.x * s + rel.y * c);
  let srcWorld = centerWorld + rot + vec2<f32>(dx, dy);
  let srcUv = (srcWorld - regMin) / regSize;
  return sample_u_signal(srcUv, 0.0);
}
`;

export default defineProcess({
  title: msg("effect.filmGateWeave.title", "Film Gate Weave"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 5,
  props: {
      intensity: p.number({ label: msg("effect.chromatic.intensity", "Intensity"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
      amount: p.number({ label: msg("effect.filmGateWeave.amount", "Weave amplitude"), default: 2.5, min: 0, max: 20, step: 0.1, unit: "px", slider: true, animatable: true }),
      rotation: p.number({ label: msg("effect.filmGateWeave.rotation", "Angular jitter"), default: 0.18, min: 0, max: 3, step: 0.02, unit: "°", slider: true, animatable: true }),
      speed: p.number({ label: msg("effect.filmGateWeave.speed", "Speed"), default: 1.0, min: 0.1, max: 4, step: 0.05, slider: true, animatable: true }),
      overscan: p.number({ label: msg("effect.filmGateWeave.overscan", "Edge overscan"), default: 1.5, min: 0, max: 10, step: 0.1, unit: "%", slider: true, animatable: true }),
      seed: p.number({ label: msg("effect.filmGateWeave.seed", "Seed"), default: 42, min: 0, max: 999, step: 1, slider: true }),
    },
  render: ({ props, animated }) => {
      const maxAmount = Math.max(0, animated.numberBounds("amount", props.amount).max);
      const maxRot = Math.max(0, animated.numberBounds("rotation", props.rotation).max);
      const marginPad = Math.min(128, Math.ceil(maxAmount * 1.5 + maxRot * 12));
      const bindings: Record<string, PictureUniformBinding> = {};
      if (animated.has("intensity")) bindings.u_intensity = { param: "intensity", fallback: props.intensity, scale: 0.01, min: 0, max: 1 };
      if (animated.has("amount")) bindings.u_amount = { param: "amount", fallback: props.amount, min: 0, max: 20 };
      if (animated.has("rotation")) bindings.u_rotationRad = { param: "rotation", fallback: props.rotation, scale: Math.PI / 180, min: 0, max: (3 * Math.PI) / 180 };
      if (animated.has("speed")) bindings.u_speed = { param: "speed", fallback: props.speed, min: 0.1, max: 4 };
      if (animated.has("overscan")) bindings.u_overscan = { param: "overscan", fallback: props.overscan, scale: 0.01, min: 0, max: 0.1 };
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          workingColorSpace: "linear-srgb",
          precision: "rgba16f",
          bypassWhen: [{ uniform: "u_intensity", threshold: 1e-4 }],
          spatial: { includeReference: true },
          inputMargin: { top: marginPad, right: marginPad, bottom: marginPad, left: marginPad },
          passes: [{
            id: "film-gate-weave",
            fragment: filmGateWeaveFragment,
            inputs: { u_signal: "signal" },
            samplers: { u_signal: { addressMode: "clamp-to-edge", filter: "mipmap-linear" } },
          }],
          uniforms: {
            u_intensity: props.intensity / 100,
            u_amount: props.amount,
            u_rotationRad: (props.rotation * Math.PI) / 180,
            u_speed: props.speed,
            u_overscan: props.overscan / 100,
            u_seed: props.seed,
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        },
      };
    },
});
