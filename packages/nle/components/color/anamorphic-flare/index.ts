import {
  defineProcess,
  msg,
  p,
  srgbToLinearScalar,
  type HypitComponentLocalization,
  type PictureUniformBinding,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "bloom.intensity": "强度",
      "bloom.threshold": "阈值",
      "bloom.knee": "柔和过渡",
      "bloom.tint": "色调",
      "anamorphicFlare.title": "变形镜头拉丝眩光",
      "anamorphicFlare.stretch": "拉丝长度",
      "anamorphicFlare.verticalSpread": "纵向扩散",
      "anamorphicFlare.angle": "拉丝角度"
    },
    "zh-TW": {
      "bloom.intensity": "強度",
      "bloom.threshold": "閾值",
      "bloom.knee": "柔和過渡",
      "bloom.tint": "色調",
      "anamorphicFlare.title": "變形鏡頭拉絲眩光",
      "anamorphicFlare.stretch": "拉絲長度",
      "anamorphicFlare.verticalSpread": "縱向擴散",
      "anamorphicFlare.angle": "拉絲角度"
    },
    "en": {
      "bloom.intensity": "Intensity",
      "bloom.threshold": "Threshold",
      "bloom.knee": "Soft knee",
      "bloom.tint": "Tint",
      "anamorphicFlare.title": "Anamorphic Flare",
      "anamorphicFlare.stretch": "Streak stretch",
      "anamorphicFlare.verticalSpread": "Vertical spread",
      "anamorphicFlare.angle": "Streak angle"
    },
    "ja": {
      "bloom.intensity": "強さ",
      "bloom.threshold": "しきい値",
      "bloom.knee": "ソフトニー",
      "bloom.tint": "ティント",
      "anamorphicFlare.title": "アナモルフィックフレア",
      "anamorphicFlare.stretch": "ストリーク長",
      "anamorphicFlare.verticalSpread": "垂直拡散",
      "anamorphicFlare.angle": "ストリーク角度"
    },
    "ko": {
      "bloom.intensity": "강도",
      "bloom.threshold": "임계값",
      "bloom.knee": "소프트 니",
      "bloom.tint": "색조",
      "anamorphicFlare.title": "아나모픽 플레어",
      "anamorphicFlare.stretch": "스트릭 길이",
      "anamorphicFlare.verticalSpread": "수직 확산",
      "anamorphicFlare.angle": "스트릭 각도"
    },
    "es": {
      "bloom.intensity": "Intensidad",
      "bloom.threshold": "Umbral",
      "bloom.knee": "Transición suave",
      "bloom.tint": "Tinte",
      "anamorphicFlare.title": "Destello anamórfico",
      "anamorphicFlare.stretch": "Extensión de raya",
      "anamorphicFlare.verticalSpread": "Dispersión vertical",
      "anamorphicFlare.angle": "Ángulo"
    },
    "fr": {
      "bloom.intensity": "Intensité",
      "bloom.threshold": "Seuil",
      "bloom.knee": "Transition douce",
      "bloom.tint": "Teinte",
      "anamorphicFlare.title": "Reflet anamorphique",
      "anamorphicFlare.stretch": "Élongation",
      "anamorphicFlare.verticalSpread": "Diffusion verticale",
      "anamorphicFlare.angle": "Angle"
    },
    "de": {
      "bloom.intensity": "Stärke",
      "bloom.threshold": "Schwellenwert",
      "bloom.knee": "Weicher Übergang",
      "bloom.tint": "Farbton",
      "anamorphicFlare.title": "Anamorphotischer Flare",
      "anamorphicFlare.stretch": "Streifenlänge",
      "anamorphicFlare.verticalSpread": "Vertikale Streuung",
      "anamorphicFlare.angle": "Winkel"
    },
    "pt": {
      "bloom.intensity": "Intensidade",
      "bloom.threshold": "Limiar",
      "bloom.knee": "Transição suave",
      "bloom.tint": "Matiz",
      "anamorphicFlare.title": "Reflexo anamórfico",
      "anamorphicFlare.stretch": "Extensão da faixa",
      "anamorphicFlare.verticalSpread": "Dispersão vertical",
      "anamorphicFlare.angle": "Ângulo"
    }
  }
};

function hexToLinearRgb(hex: string): readonly [number, number, number] {
  const clean = hex.trim().replace(/^#/u, "");
  const full = clean.length === 3
    ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
    : clean;
  if (!/^[0-9a-fA-F]{6}$/u.test(full)) return [1, 1, 1];
  return [
    srgbToLinearScalar(parseInt(full.slice(0, 2), 16) / 255),
    srgbToLinearScalar(parseInt(full.slice(2, 4), 16) / 255),
    srgbToLinearScalar(parseInt(full.slice(4, 6), 16) / 255),
  ];
}

const opticsColorHelpers = `
fn optSoftThreshold(rgb: vec3<f32>, thresh: f32, knee: f32) -> vec3<f32> {
  let br = max(rgb.r, max(rgb.g, rgb.b));
  let k = max(knee, 1e-4);
  let soft = clamp(br - thresh + k, 0.0, 2.0 * k);
  let contrib = max(br - thresh, (soft * soft) / (4.0 * k));
  let scale = select(0.0, contrib / max(br, 1e-5), br > 1e-5);
  return rgb * scale;
}
`;

const anamorphicPrefilterFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_stretch: f32,
  u_vSpread: f32,
  u_passStride: f32,
  u_passDecay: f32,
  u_passWeight: f32,
  u_axis: vec2<f32>,
  u_tint: vec3<f32>,
};
${opticsColorHelpers}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  if (u.u_intensity <= 1e-4) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let texel = 0.5 / max(b.u_region.zw, vec2<f32>(1.0));
  let c0 = optSoftThreshold(max(sample_u_signal(in.uv + vec2<f32>(-texel.x, -texel.y), 0.0).rgb, vec3<f32>(0.0)), u.u_threshold, u.u_knee);
  let c1 = optSoftThreshold(max(sample_u_signal(in.uv + vec2<f32>( texel.x, -texel.y), 0.0).rgb, vec3<f32>(0.0)), u.u_threshold, u.u_knee);
  let c2 = optSoftThreshold(max(sample_u_signal(in.uv + vec2<f32>(-texel.x,  texel.y), 0.0).rgb, vec3<f32>(0.0)), u.u_threshold, u.u_knee);
  let c3 = optSoftThreshold(max(sample_u_signal(in.uv + vec2<f32>( texel.x,  texel.y), 0.0).rgb, vec3<f32>(0.0)), u.u_threshold, u.u_knee);
  return vec4<f32>((c0 + c1 + c2 + c3) * 0.25, 1.0);
}
`;

const anamorphicStreakFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_stretch: f32,
  u_vSpread: f32,
  u_passStride: f32,
  u_passDecay: f32,
  u_passWeight: f32,
  u_axis: vec2<f32>,
  u_tint: vec3<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let regionSize = max(b.u_region.zw, vec2<f32>(1.0));
  let stepUv = (u.u_axis * (max(u.u_stretch, 1.0) * 0.015 * u.u_passStride)) / regionSize;
  let decay = clamp(u.u_passDecay, 0.20, 0.99);
  var acc = vec3<f32>(0.0);
  var wSum = 0.0;
  for (var k: i32 = -4; k <= 4; k = k + 1) {
    let fk = f32(k);
    let w = pow(decay, abs(fk));
    let tap = max(sample_u_prev(in.uv + stepUv * fk, 0.0).rgb, vec3<f32>(0.0));
    acc += tap * w;
    wSum += w;
  }
  return vec4<f32>((acc / max(wSum, 1e-5)) * u.u_passWeight, 1.0);
}
`;

const anamorphicVerticalSoftenFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_stretch: f32,
  u_vSpread: f32,
  u_passStride: f32,
  u_passDecay: f32,
  u_passWeight: f32,
  u_axis: vec2<f32>,
  u_tint: vec3<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let regionSize = max(b.u_region.zw, vec2<f32>(1.0));
  let perp = vec2<f32>(-u.u_axis.y, u.u_axis.x);
  let stepUv = (perp * max(u.u_vSpread, 0.0) * 0.35) / regionSize;
  var weights = array<f32, 5>(0.06136, 0.24477, 0.38774, 0.24477, 0.06136);
  var acc = vec3<f32>(0.0);
  for (var k: i32 = -2; k <= 2; k = k + 1) {
    let uv = in.uv + stepUv * f32(k);
    let core = max(sample_u_core(uv, 0.0).rgb, vec3<f32>(0.0));
    let wide = max(sample_u_wide(uv, 0.0).rgb, vec3<f32>(0.0));
    acc += (core * 0.45 + wide * 0.85) * weights[k + 2];
  }
  return vec4<f32>(acc, 1.0);
}
`;

const anamorphicCompositeFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_stretch: f32,
  u_vSpread: f32,
  u_passStride: f32,
  u_passDecay: f32,
  u_passWeight: f32,
  u_axis: vec2<f32>,
  u_tint: vec3<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let src = sample_u_signal(in.uv, 0.0);
  if (u.u_intensity <= 1e-4) { return src; }
  let streak = max(sample_u_flare(in.uv, 0.0).rgb, vec3<f32>(0.0));
  let glow = streak * (u.u_intensity * 1.15) * u.u_tint;
  return vec4<f32>(src.rgb + glow, src.a);
}
`;

const TRANSPARENT_LINEAR_SAMPLER = { addressMode: "transparent-border", filter: "linear" } as const;

export default defineProcess({
  title: msg("anamorphicFlare.title", "Anamorphic Flare"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 5,
  props: {
      intensity: p.number({ label: msg("bloom.intensity", "Intensity"), default: 0.85, min: 0, max: 4, step: 0.02, slider: true, animatable: true }),
      threshold: p.number({ label: msg("bloom.threshold", "Threshold"), default: 1.0, min: 0, max: 8, step: 0.05, slider: true, animatable: true }),
      knee: p.number({ label: msg("bloom.knee", "Soft knee"), default: 0.3, min: 0, max: 2, step: 0.02, slider: true, animatable: true }),
      stretch: p.number({ label: msg("anamorphicFlare.stretch", "Streak stretch"), default: 140, min: 10, max: 400, step: 2, unit: "px", slider: true, animatable: true }),
      verticalSpread: p.number({ label: msg("anamorphicFlare.verticalSpread", "Vertical spread"), default: 3, min: 0, max: 24, step: 0.5, unit: "px", slider: true, animatable: true }),
      angle: p.number({ label: msg("anamorphicFlare.angle", "Streak angle"), default: 0, min: -45, max: 45, step: 0.5, unit: "°", slider: true, animatable: true }),
      tint: p.color({ label: msg("bloom.tint", "Tint"), default: "#4da6ff", animatable: true }),
    },
  capabilities: {
      color: {
        amplifiesSuperWhite: ctx => {
          if (!(ctx.numericValues("intensity") ?? [0.85]).some(v => v > 0.01)) return false;
          const minThreshold = Math.min(...(ctx.numericValues("threshold") ?? [1.0]));
          const maxKnee = Math.max(...(ctx.numericValues("knee") ?? [0.3]));
          return minThreshold - maxKnee < 1.0;
        },
      },
    },
  render: ({ props, animated }) => {
      const rad = (props.angle * Math.PI) / 180;
      const maxIntensity = Math.max(0, animated.numberBounds("intensity", props.intensity).max);
      const maxStretch = Math.max(10, Math.min(400, animated.numberBounds("stretch", props.stretch).max));
      const maxVSpread = Math.max(0, Math.min(24, animated.numberBounds("verticalSpread", props.verticalSpread).max));
      const animAngle = animated.has("angle");
      const reach = maxIntensity > 1e-4 ? Math.min(320, Math.ceil(maxStretch * 0.9)) : 0;
      const vPad = maxIntensity > 1e-4 ? Math.ceil(maxVSpread + 8) : 0;
      const padX = reach === 0 ? 0 : (animAngle ? reach : Math.max(vPad, Math.ceil(Math.abs(Math.cos(rad)) * reach + Math.abs(Math.sin(rad)) * vPad)));
      const padY = reach === 0 ? 0 : (animAngle ? Math.min(320, Math.ceil(reach * 0.75)) : Math.max(vPad, Math.ceil(Math.abs(Math.sin(rad)) * reach + Math.abs(Math.cos(rad)) * vPad)));
      const bindings: Record<string, PictureUniformBinding> = {};
      if (animated.has("intensity")) bindings.u_intensity = { param: "intensity", fallback: props.intensity, min: 0, max: 4 };
      if (animated.has("threshold")) bindings.u_threshold = { param: "threshold", fallback: props.threshold, min: 0, max: 8 };
      if (animated.has("knee")) bindings.u_knee = { param: "knee", fallback: props.knee, min: 0, max: 2 };
      if (animated.has("stretch")) bindings.u_stretch = { param: "stretch", fallback: props.stretch, min: 10, max: 400 };
      if (animated.has("verticalSpread")) bindings.u_vSpread = { param: "verticalSpread", fallback: props.verticalSpread, min: 0, max: 24 };
      if (animAngle) {
        bindings.u_axis = {
          kind: "polar",
          angleParam: "angle",
          angleFallback: props.angle,
          angleUnit: "deg",
          radiusFallback: 1,
        };
      }
      if (animated.has("tint")) bindings.u_tint = { param: "tint", colorFormat: "linear-rgb" };
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          workingColorSpace: "linear-srgb",
          precision: "rgba16f",
          bypassWhen: [{ uniform: "u_intensity", threshold: 1e-4 }],
          ...(padX > 0 || padY > 0 ? { spatial: { outset: { top: padY, right: padX, bottom: padY, left: padX } } } : {}),
          inputMargin: { top: padY, right: padX, bottom: padY, left: padX },
          passes: [
            { id: "prefilter", scale: 0.5, precision: "rgba16f", fragment: anamorphicPrefilterFragment, inputs: { u_signal: "signal" }, samplers: { u_signal: TRANSPARENT_LINEAR_SAMPLER } },
            { id: "streak1", scale: 0.5, precision: "rgba16f", fragment: anamorphicStreakFragment, inputs: { u_prev: "prefilter" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER }, uniforms: { u_passStride: 0.25, u_passDecay: 0.94, u_passWeight: 1.0 } },
            { id: "streak2", scale: 0.5, precision: "rgba16f", fragment: anamorphicStreakFragment, inputs: { u_prev: "streak1" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER }, uniforms: { u_passStride: 1.0, u_passDecay: 0.90, u_passWeight: 1.0 } },
            { id: "streak3", scale: 0.25, precision: "rgba16f", fragment: anamorphicStreakFragment, inputs: { u_prev: "streak2" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER }, uniforms: { u_passStride: 3.5, u_passDecay: 0.86, u_passWeight: 1.0 } },
            { id: "streak4", scale: 0.25, precision: "rgba16f", fragment: anamorphicStreakFragment, inputs: { u_prev: "streak3" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER }, uniforms: { u_passStride: 10.0, u_passDecay: 0.80, u_passWeight: 1.0 } },
            { id: "vsoft", scale: 0.5, precision: "rgba16f", fragment: anamorphicVerticalSoftenFragment, inputs: { u_core: "streak2", u_wide: "streak4" }, samplers: { u_core: TRANSPARENT_LINEAR_SAMPLER, u_wide: TRANSPARENT_LINEAR_SAMPLER } },
            { id: "composite", scale: 1, precision: "rgba16f", fragment: anamorphicCompositeFragment, inputs: { u_signal: "signal", u_flare: "vsoft" }, samplers: { u_signal: TRANSPARENT_LINEAR_SAMPLER, u_flare: TRANSPARENT_LINEAR_SAMPLER } },
          ],
          uniforms: {
            u_intensity: props.intensity,
            u_threshold: props.threshold,
            u_knee: props.knee,
            u_stretch: props.stretch,
            u_vSpread: props.verticalSpread,
            u_passStride: 1.0,
            u_passDecay: 0.9,
            u_passWeight: 1.0,
            u_axis: [Math.cos(rad), Math.sin(rad)],
            u_tint: [...hexToLinearRgb(props.tint)],
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        },
      };
    },
});
