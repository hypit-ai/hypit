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
      "bloom.title": "光学辉光",
      "bloom.intensity": "强度",
      "bloom.threshold": "阈值",
      "bloom.knee": "柔和过渡",
      "bloom.radius": "扩散半径",
      "bloom.tint": "色调"
    },
    "zh-TW": {
      "bloom.title": "光學輝光",
      "bloom.intensity": "強度",
      "bloom.threshold": "閾值",
      "bloom.knee": "柔和過渡",
      "bloom.radius": "擴散半徑",
      "bloom.tint": "色調"
    },
    "en": {
      "bloom.title": "Optical Bloom",
      "bloom.intensity": "Intensity",
      "bloom.threshold": "Threshold",
      "bloom.knee": "Soft knee",
      "bloom.radius": "Radius",
      "bloom.tint": "Tint"
    },
    "ja": {
      "bloom.title": "光学ブルーム",
      "bloom.intensity": "強さ",
      "bloom.threshold": "しきい値",
      "bloom.knee": "ソフトニー",
      "bloom.radius": "半径",
      "bloom.tint": "ティント"
    },
    "ko": {
      "bloom.title": "광학 블룸",
      "bloom.intensity": "강도",
      "bloom.threshold": "임계값",
      "bloom.knee": "소프트 니",
      "bloom.radius": "반경",
      "bloom.tint": "색조"
    },
    "es": {
      "bloom.title": "Resplandor óptico",
      "bloom.intensity": "Intensidad",
      "bloom.threshold": "Umbral",
      "bloom.knee": "Transición suave",
      "bloom.radius": "Radio",
      "bloom.tint": "Tinte"
    },
    "fr": {
      "bloom.title": "Bloom optique",
      "bloom.intensity": "Intensité",
      "bloom.threshold": "Seuil",
      "bloom.knee": "Transition douce",
      "bloom.radius": "Rayon",
      "bloom.tint": "Teinte"
    },
    "de": {
      "bloom.title": "Optischer Bloom",
      "bloom.intensity": "Stärke",
      "bloom.threshold": "Schwellenwert",
      "bloom.knee": "Weicher Übergang",
      "bloom.radius": "Radius",
      "bloom.tint": "Farbton"
    },
    "pt": {
      "bloom.title": "Bloom óptico",
      "bloom.intensity": "Intensidade",
      "bloom.threshold": "Limiar",
      "bloom.knee": "Transição suave",
      "bloom.radius": "Raio",
      "bloom.tint": "Matiz"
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

function makeOpticsDownsampleFragment(prevScale: number): string {
  return `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_spread: f32,
  u_tint: vec3<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let texel = 1.0 / max(b.u_region.zw * ${prevScale}, vec2<f32>(1.0));
  let uv = in.uv;
  let a = sample_u_prev(uv + texel * vec2<f32>(-2.0, -2.0), 0.0).rgb;
  let b1 = sample_u_prev(uv + texel * vec2<f32>( 0.0, -2.0), 0.0).rgb;
  let c = sample_u_prev(uv + texel * vec2<f32>( 2.0, -2.0), 0.0).rgb;
  let d = sample_u_prev(uv + texel * vec2<f32>(-2.0,  0.0), 0.0).rgb;
  let e = sample_u_prev(uv, 0.0).rgb;
  let f = sample_u_prev(uv + texel * vec2<f32>( 2.0,  0.0), 0.0).rgb;
  let g = sample_u_prev(uv + texel * vec2<f32>(-2.0,  2.0), 0.0).rgb;
  let h = sample_u_prev(uv + texel * vec2<f32>( 0.0,  2.0), 0.0).rgb;
  let i = sample_u_prev(uv + texel * vec2<f32>( 2.0,  2.0), 0.0).rgb;
  let j = sample_u_prev(uv + texel * vec2<f32>(-1.0, -1.0), 0.0).rgb;
  let k = sample_u_prev(uv + texel * vec2<f32>( 1.0, -1.0), 0.0).rgb;
  let l = sample_u_prev(uv + texel * vec2<f32>(-1.0,  1.0), 0.0).rgb;
  let m = sample_u_prev(uv + texel * vec2<f32>( 1.0,  1.0), 0.0).rgb;
  var acc = e * 0.125;
  acc += (a + c + g + i) * 0.03125;
  acc += (b1 + d + f + h) * 0.0625;
  acc += (j + k + l + m) * 0.125;
  return vec4<f32>(max(acc, vec3<f32>(0.0)), 1.0);
}
`;
}

function makeOpticsUpsampleFragment(lowScale: number): string {
  return `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_spread: f32,
  u_tint: vec3<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let texel = (1.0 / max(b.u_region.zw * ${lowScale}, vec2<f32>(1.0))) * clamp(u.u_spread, 0.15, 3.5);
  let uv = in.uv;
  var tent = sample_u_low(uv, 0.0).rgb * 4.0;
  tent += (
    sample_u_low(uv + vec2<f32>(-texel.x, 0.0), 0.0).rgb
    + sample_u_low(uv + vec2<f32>( texel.x, 0.0), 0.0).rgb
    + sample_u_low(uv + vec2<f32>(0.0, -texel.y), 0.0).rgb
    + sample_u_low(uv + vec2<f32>(0.0,  texel.y), 0.0).rgb
  ) * 2.0;
  tent += (
    sample_u_low(uv + vec2<f32>(-texel.x, -texel.y), 0.0).rgb
    + sample_u_low(uv + vec2<f32>( texel.x, -texel.y), 0.0).rgb
    + sample_u_low(uv + vec2<f32>(-texel.x,  texel.y), 0.0).rgb
    + sample_u_low(uv + vec2<f32>( texel.x,  texel.y), 0.0).rgb
  );
  let high = sample_u_high(uv, 0.0).rgb;
  return vec4<f32>(high + tent * (1.0 / 16.0), 1.0);
}
`;
}

const opticsDownsampleHalf = makeOpticsDownsampleFragment(0.5);

const opticsDownsampleQuarter = makeOpticsDownsampleFragment(0.25);

const opticsDownsampleEighth = makeOpticsDownsampleFragment(0.125);

const opticsUpsampleSixteenth = makeOpticsUpsampleFragment(0.0625);

const opticsUpsampleEighth = makeOpticsUpsampleFragment(0.125);

const opticsUpsampleQuarter = makeOpticsUpsampleFragment(0.25);

const bloomPrefilterFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_spread: f32,
  u_tint: vec3<f32>,
};
${opticsColorHelpers}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  if (u.u_intensity <= 1e-4 || u.u_spread <= 1e-4) {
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

const bloomCompositeFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_spread: f32,
  u_tint: vec3<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let src = sample_u_signal(in.uv, 0.0);
  if (u.u_intensity <= 1e-4 || u.u_spread <= 1e-4) { return src; }
  let texel = (1.0 / max(b.u_region.zw * 0.5, vec2<f32>(1.0))) * clamp(u.u_spread, 0.15, 3.5);
  let uv = in.uv;
  var tent = sample_u_bloom(uv, 0.0).rgb * 4.0;
  tent += (
    sample_u_bloom(uv + vec2<f32>(-texel.x, 0.0), 0.0).rgb
    + sample_u_bloom(uv + vec2<f32>( texel.x, 0.0), 0.0).rgb
    + sample_u_bloom(uv + vec2<f32>(0.0, -texel.y), 0.0).rgb
    + sample_u_bloom(uv + vec2<f32>(0.0,  texel.y), 0.0).rgb
  ) * 2.0;
  tent += (
    sample_u_bloom(uv + vec2<f32>(-texel.x, -texel.y), 0.0).rgb
    + sample_u_bloom(uv + vec2<f32>( texel.x, -texel.y), 0.0).rgb
    + sample_u_bloom(uv + vec2<f32>(-texel.x,  texel.y), 0.0).rgb
    + sample_u_bloom(uv + vec2<f32>( texel.x,  texel.y), 0.0).rgb
  );
  let glow = (tent * (1.0 / 16.0)) * (u.u_intensity * 0.25) * u.u_tint;
  return vec4<f32>(src.rgb + glow, src.a);
}
`;

const TRANSPARENT_LINEAR_SAMPLER = { addressMode: "transparent-border", filter: "linear" } as const;

export default defineProcess({
  title: msg("bloom.title", "Optical Bloom"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 5,
  props: {
      intensity: p.number({ label: msg("bloom.intensity", "Intensity"), default: 0.6, min: 0, max: 4, step: 0.02, slider: true, animatable: true }),
      threshold: p.number({ label: msg("bloom.threshold", "Threshold"), default: 1.0, min: 0, max: 8, step: 0.05, slider: true, animatable: true }),
      knee: p.number({ label: msg("bloom.knee", "Soft knee"), default: 0.35, min: 0, max: 2, step: 0.02, slider: true, animatable: true }),
      radius: p.number({ label: msg("bloom.radius", "Radius"), default: 36, min: 0, max: 120, step: 1, unit: "px", slider: true, animatable: true }),
      tint: p.color({ label: msg("bloom.tint", "Tint"), default: "#ffffff" }),
    },
  capabilities: {
      color: {
        amplifiesSuperWhite: ctx => {
          if (!(ctx.numericValues("intensity") ?? [0.6]).some(v => v > 0.01)) return false;
          if (!(ctx.numericValues("radius") ?? [36]).some(v => v > 0)) return false;
          const minThreshold = Math.min(...(ctx.numericValues("threshold") ?? [1.0]));
          const maxKnee = Math.max(...(ctx.numericValues("knee") ?? [0.35]));
          return minThreshold - maxKnee < 1.0;
        },
      },
    },
  render: ({ props, animated }) => {
      const maxRadius = Math.max(0, Math.min(120, animated.numberBounds("radius", props.radius).max));
      const maxIntensity = Math.max(0, animated.numberBounds("intensity", props.intensity).max);
      const pad = maxRadius > 0 && maxIntensity > 0 ? Math.min(192, Math.ceil(maxRadius * 1.5)) : 0;
      const marginPx = maxRadius > 0 && maxIntensity > 0
        ? Math.min(256, Math.ceil(32 + 30 * Math.min(3.5, Math.max(0.15, maxRadius / 36))))
        : 0;
      const bindings: Record<string, PictureUniformBinding> = {};
      if (animated.has("intensity")) bindings.u_intensity = "intensity";
      if (animated.has("threshold")) bindings.u_threshold = "threshold";
      if (animated.has("knee")) bindings.u_knee = "knee";
      if (animated.has("radius")) bindings.u_spread = { param: "radius", scale: 1 / 36 };
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          workingColorSpace: "linear-srgb",
          ...(pad > 0 ? { spatial: { outset: { top: pad, right: pad, bottom: pad, left: pad } } } : {}),
          ...(marginPx > 0 ? { inputMargin: { top: marginPx, right: marginPx, bottom: marginPx, left: marginPx } } : { inputMargin: { top: 0, right: 0, bottom: 0, left: 0 } }),
          precision: "rgba16f",
          passes: [
            { id: "prefilter", scale: 0.5, precision: "rgba16f", fragment: bloomPrefilterFragment, inputs: { u_signal: "signal" }, samplers: { u_signal: TRANSPARENT_LINEAR_SAMPLER } },
            { id: "down1", scale: 0.25, precision: "rgba16f", fragment: opticsDownsampleHalf, inputs: { u_prev: "prefilter" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
            { id: "down2", scale: 0.125, precision: "rgba16f", fragment: opticsDownsampleQuarter, inputs: { u_prev: "down1" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
            { id: "down3", scale: 0.0625, precision: "rgba16f", fragment: opticsDownsampleEighth, inputs: { u_prev: "down2" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
            { id: "up2", scale: 0.125, precision: "rgba16f", fragment: opticsUpsampleSixteenth, inputs: { u_low: "down3", u_high: "down2" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
            { id: "up1", scale: 0.25, precision: "rgba16f", fragment: opticsUpsampleEighth, inputs: { u_low: "up2", u_high: "down1" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
            { id: "up0", scale: 0.5, precision: "rgba16f", fragment: opticsUpsampleQuarter, inputs: { u_low: "up1", u_high: "prefilter" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
            { id: "composite", scale: 1, precision: "rgba16f", fragment: bloomCompositeFragment, inputs: { u_signal: "signal", u_bloom: "up0" }, samplers: { u_signal: TRANSPARENT_LINEAR_SAMPLER, u_bloom: TRANSPARENT_LINEAR_SAMPLER } },
          ],
          uniforms: {
            u_intensity: props.intensity,
            u_threshold: props.threshold,
            u_knee: props.knee,
            u_spread: props.radius > 0 ? props.radius / 36 : 0,
            u_tint: [...hexToLinearRgb(props.tint)],
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        },
      };
    },
});
