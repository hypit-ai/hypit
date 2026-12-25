import { defineProcess, msg, p } from "@hypit/nle/sdk";

function hexToLinearRgb(hex: string): readonly [number, number, number] {
  const clean = hex.trim().replace(/^#/u, "");
  const full = clean.length === 3
    ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
    : clean;
  if (!/^[0-9a-fA-F]{6}$/u.test(full)) return [1, 1, 1];
  const s2l = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [
    s2l(parseInt(full.slice(0, 2), 16) / 255),
    s2l(parseInt(full.slice(2, 4), 16) / 255),
    s2l(parseInt(full.slice(4, 6), 16) / 255),
  ];
}

const opticsColorHelpers = `
fn optSrgbToLinear(c: vec3<f32>) -> vec3<f32> {
  let p = max(c, vec3<f32>(0.0));
  return select(pow((p + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), p / 12.92, p <= vec3<f32>(0.04045));
}
fn optLinearToSrgb(c: vec3<f32>) -> vec3<f32> {
  let p = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
  return select(1.055 * pow(p, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), p * 12.92, p <= vec3<f32>(0.0031308));
}
fn optDecodeSampleLinear(px: vec4<f32>, isLinear: bool) -> vec3<f32> {
  if (isLinear) { return max(px.rgb, vec3<f32>(0.0)); }
  let a = clamp(px.a, 0.0, 1.0);
  if (a <= 1e-5) { return vec3<f32>(0.0); }
  return optSrgbToLinear(px.rgb / a) * a;
}
fn optSoftThreshold(rgb: vec3<f32>, thresh: f32, knee: f32) -> vec3<f32> {
  let br = max(rgb.r, max(rgb.g, rgb.b));
  let k = max(knee, 1e-4);
  let soft = clamp(br - thresh + k, 0.0, 2.0 * k);
  let contrib = max(br - thresh, (soft * soft) / (4.0 * k));
  let scale = select(0.0, contrib / max(br, 1e-5), br > 1e-5);
  return rgb * scale;
}
`;

// Jimenez 2014 energy-preserving 13-tap box-tent downsample (zero ringing / zero checkerboard).
const opticsDownsampleFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_spread: f32,
  u_tint: vec3<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let texel = 1.0 / max(vec2<f32>(textureDimensions(u_prev, 0)), vec2<f32>(1.0));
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

// 9-tap tent filter upsample accumulating with matching pyramid octave.
const opticsUpsampleFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_spread: f32,
  u_tint: vec3<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let texel = (1.0 / max(vec2<f32>(textureDimensions(u_low, 0)), vec2<f32>(1.0))) * clamp(u.u_spread, 0.15, 3.5);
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
  let texel = 0.5 / max(vec2<f32>(textureDimensions(u_signal, 0)), vec2<f32>(1.0));
  let isLin = b.u_is_linear > 0.5;
  let c0 = optSoftThreshold(optDecodeSampleLinear(sample_u_signal(in.uv + vec2<f32>(-texel.x, -texel.y), 0.0), isLin), u.u_threshold, u.u_knee);
  let c1 = optSoftThreshold(optDecodeSampleLinear(sample_u_signal(in.uv + vec2<f32>( texel.x, -texel.y), 0.0), isLin), u.u_threshold, u.u_knee);
  let c2 = optSoftThreshold(optDecodeSampleLinear(sample_u_signal(in.uv + vec2<f32>(-texel.x,  texel.y), 0.0), isLin), u.u_threshold, u.u_knee);
  let c3 = optSoftThreshold(optDecodeSampleLinear(sample_u_signal(in.uv + vec2<f32>( texel.x,  texel.y), 0.0), isLin), u.u_threshold, u.u_knee);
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
${opticsColorHelpers}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let src = sample_u_signal(in.uv, 0.0);
  if (u.u_intensity <= 1e-4 || u.u_spread <= 1e-4) { return src; }
  let texel = (1.0 / max(vec2<f32>(textureDimensions(u_bloom, 0)), vec2<f32>(1.0))) * clamp(u.u_spread, 0.15, 3.5);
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
  if (b.u_is_linear > 0.5) {
    return vec4<f32>(src.rgb + glow, src.a);
  }
  let srcLin = optDecodeSampleLinear(src, false);
  let outLin = srcLin + glow;
  let glowPeak = max(glow.r, max(glow.g, glow.b));
  let glowSrgbA = optLinearToSrgb(vec3<f32>(glowPeak)).r;
  let outA = clamp(src.a + glowSrgbA * (1.0 - src.a), 0.0, 1.0);
  if (outA <= 1e-5) { return vec4<f32>(0.0); }
  return vec4<f32>(optLinearToSrgb(outLin / outA) * outA, outA);
}
`;

const halationPrefilterFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_spread: f32,
  u_tint: vec3<f32>,
};
${opticsColorHelpers}

fn halationExtract(rgb: vec3<f32>, thresh: f32, knee: f32) -> vec3<f32> {
  // Film emulsion backscatter: long-wavelength red/green penetrate through the emulsion
  // and reflect off the film base while short-wavelength blue is largely absorbed.
  let energy = dot(rgb, vec3<f32>(0.50, 0.38, 0.12));
  let k = max(knee, 1e-4);
  let soft = clamp(energy - thresh + k, 0.0, 2.0 * k);
  let contrib = max(energy - thresh, (soft * soft) / (4.0 * k));
  return vec3<f32>(contrib, contrib, contrib);
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  if (u.u_intensity <= 1e-4 || u.u_spread <= 1e-4) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let texel = 0.5 / max(vec2<f32>(textureDimensions(u_signal, 0)), vec2<f32>(1.0));
  let isLin = b.u_is_linear > 0.5;
  let c0 = halationExtract(optDecodeSampleLinear(sample_u_signal(in.uv + vec2<f32>(-texel.x, -texel.y), 0.0), isLin), u.u_threshold, u.u_knee);
  let c1 = halationExtract(optDecodeSampleLinear(sample_u_signal(in.uv + vec2<f32>( texel.x, -texel.y), 0.0), isLin), u.u_threshold, u.u_knee);
  let c2 = halationExtract(optDecodeSampleLinear(sample_u_signal(in.uv + vec2<f32>(-texel.x,  texel.y), 0.0), isLin), u.u_threshold, u.u_knee);
  let c3 = halationExtract(optDecodeSampleLinear(sample_u_signal(in.uv + vec2<f32>( texel.x,  texel.y), 0.0), isLin), u.u_threshold, u.u_knee);
  return vec4<f32>((c0 + c1 + c2 + c3) * 0.25, 1.0);
}
`;

const halationCompositeFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_spread: f32,
  u_tint: vec3<f32>,
};
${opticsColorHelpers}

fn sampleTentInner(uv: vec2<f32>, spread: f32) -> f32 {
  let texel = (1.0 / max(vec2<f32>(textureDimensions(u_inner, 0)), vec2<f32>(1.0))) * spread;
  var acc = sample_u_inner(uv, 0.0).r * 4.0;
  acc += (
    sample_u_inner(uv + vec2<f32>(-texel.x, 0.0), 0.0).r
    + sample_u_inner(uv + vec2<f32>( texel.x, 0.0), 0.0).r
    + sample_u_inner(uv + vec2<f32>(0.0, -texel.y), 0.0).r
    + sample_u_inner(uv + vec2<f32>(0.0,  texel.y), 0.0).r
  ) * 2.0;
  acc += (
    sample_u_inner(uv + vec2<f32>(-texel.x, -texel.y), 0.0).r
    + sample_u_inner(uv + vec2<f32>( texel.x, -texel.y), 0.0).r
    + sample_u_inner(uv + vec2<f32>(-texel.x,  texel.y), 0.0).r
    + sample_u_inner(uv + vec2<f32>( texel.x,  texel.y), 0.0).r
  );
  return acc * (1.0 / 16.0);
}

fn sampleTentOuter(uv: vec2<f32>, spread: f32) -> f32 {
  let texel = (1.0 / max(vec2<f32>(textureDimensions(u_outer, 0)), vec2<f32>(1.0))) * spread;
  var acc = sample_u_outer(uv, 0.0).r * 4.0;
  acc += (
    sample_u_outer(uv + vec2<f32>(-texel.x, 0.0), 0.0).r
    + sample_u_outer(uv + vec2<f32>( texel.x, 0.0), 0.0).r
    + sample_u_outer(uv + vec2<f32>(0.0, -texel.y), 0.0).r
    + sample_u_outer(uv + vec2<f32>(0.0,  texel.y), 0.0).r
  ) * 2.0;
  acc += (
    sample_u_outer(uv + vec2<f32>(-texel.x, -texel.y), 0.0).r
    + sample_u_outer(uv + vec2<f32>( texel.x, -texel.y), 0.0).r
    + sample_u_outer(uv + vec2<f32>(-texel.x,  texel.y), 0.0).r
    + sample_u_outer(uv + vec2<f32>( texel.x,  texel.y), 0.0).r
  );
  return acc * (1.0 / 16.0);
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let src = sample_u_signal(in.uv, 0.0);
  if (u.u_intensity <= 1e-4 || u.u_spread <= 1e-4) { return src; }
  let spread = clamp(u.u_spread, 0.15, 3.5);
  let innerE = sampleTentInner(in.uv, spread);
  let outerE = sampleTentOuter(in.uv, spread);
  // u.u_tint.x carries redShift in [0, 1] (0 = warm amber-orange, 1 = deep Vision3 crimson).
  let redShift = clamp(u.u_tint.x, 0.0, 1.0);
  let innerTint = mix(vec3<f32>(1.0, 0.44, 0.06), vec3<f32>(1.0, 0.22, 0.02), redShift);
  let outerTint = mix(vec3<f32>(1.0, 0.20, 0.02), vec3<f32>(1.0, 0.06, 0.006), redShift);
  let scatter = (innerE * innerTint * 0.45 + outerE * outerTint * 0.55) * (u.u_intensity * 0.35);
  if (b.u_is_linear > 0.5) {
    return vec4<f32>(src.rgb + scatter, src.a);
  }
  let srcLin = optDecodeSampleLinear(src, false);
  let outLin = srcLin + scatter;
  let peak = max(scatter.r, max(scatter.g, scatter.b));
  let srgbA = optLinearToSrgb(vec3<f32>(peak)).r;
  let outA = clamp(src.a + srgbA * (1.0 - src.a), 0.0, 1.0);
  if (outA <= 1e-5) { return vec4<f32>(0.0); }
  return vec4<f32>(optLinearToSrgb(outLin / outA) * outA, outA);
}
`;

const TRANSPARENT_LINEAR_SAMPLER = { addressMode: "transparent-border", filter: "linear" } as const;

/** Physical multi-scale linear optical lens bloom built purely on NF-4 `shader` primitives. */
export const bloomEffect = defineProcess({
  id: "bloom",
  title: msg("bloom.title", "Optical Bloom"),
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
  render: ({ props, animated }) => {
    const maxRadius = Math.max(0, Math.min(120, animated.numberBounds("radius", props.radius).max));
    const maxIntensity = Math.max(0, animated.numberBounds("intensity", props.intensity).max);
    const pad = maxRadius > 0 && maxIntensity > 0 ? Math.min(192, Math.ceil(maxRadius * 1.5)) : 0;
    const bindings: Record<string, string | { readonly param: string; readonly scale: number }> = {};
    if (animated.has("intensity")) bindings.u_intensity = "intensity";
    if (animated.has("threshold")) bindings.u_threshold = "threshold";
    if (animated.has("knee")) bindings.u_knee = "knee";
    if (animated.has("radius")) bindings.u_spread = { param: "radius", scale: 1 / 36 };
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        ...(pad > 0 ? { spatial: { outset: { top: pad, right: pad, bottom: pad, left: pad } } } : {}),
        precision: "rgba16f",
        passes: [
          { id: "prefilter", scale: 0.5, precision: "rgba16f", fragment: bloomPrefilterFragment, inputs: { u_signal: "signal" }, samplers: { u_signal: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "down1", scale: 0.25, precision: "rgba16f", fragment: opticsDownsampleFragment, inputs: { u_prev: "prefilter" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "down2", scale: 0.125, precision: "rgba16f", fragment: opticsDownsampleFragment, inputs: { u_prev: "down1" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "down3", scale: 0.0625, precision: "rgba16f", fragment: opticsDownsampleFragment, inputs: { u_prev: "down2" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "up2", scale: 0.125, precision: "rgba16f", fragment: opticsUpsampleFragment, inputs: { u_low: "down3", u_high: "down2" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "up1", scale: 0.25, precision: "rgba16f", fragment: opticsUpsampleFragment, inputs: { u_low: "up2", u_high: "down1" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "up0", scale: 0.5, precision: "rgba16f", fragment: opticsUpsampleFragment, inputs: { u_low: "up1", u_high: "prefilter" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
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

/** Physical 35mm film emulsion halation (crimson/orange backscatter around intense highlights) built purely on NF-4 `shader`. */
export const halationEffect = defineProcess({
  id: "halation",
  title: msg("halation.title", "Film Halation"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 5,
  props: {
    intensity: p.number({ label: msg("halation.intensity", "Intensity"), default: 0.7, min: 0, max: 3, step: 0.02, slider: true, animatable: true }),
    threshold: p.number({ label: msg("halation.threshold", "Threshold"), default: 0.95, min: 0, max: 6, step: 0.05, slider: true, animatable: true }),
    radius: p.number({ label: msg("halation.radius", "Scatter radius"), default: 28, min: 0, max: 100, step: 1, unit: "px", slider: true, animatable: true }),
    redShift: p.number({ label: msg("halation.redShift", "Crimson shift"), default: 0.75, min: 0, max: 1, step: 0.02, slider: true, animatable: true }),
  },
  render: ({ props, animated }) => {
    const maxRadius = Math.max(0, Math.min(100, animated.numberBounds("radius", props.radius).max));
    const maxIntensity = Math.max(0, animated.numberBounds("intensity", props.intensity).max);
    const pad = maxRadius > 0 && maxIntensity > 0 ? Math.min(160, Math.ceil(maxRadius * 1.5)) : 0;
    const bindings: Record<string, string | { readonly param: string; readonly scale: number }> = {};
    if (animated.has("intensity")) bindings.u_intensity = "intensity";
    if (animated.has("threshold")) bindings.u_threshold = "threshold";
    if (animated.has("radius")) bindings.u_spread = { param: "radius", scale: 1 / 28 };
    const animRedShift = animated.has("redShift");
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        ...(pad > 0 ? { spatial: { outset: { top: pad, right: pad, bottom: pad, left: pad } } } : {}),
        precision: "rgba16f",
        passes: [
          { id: "prefilter", scale: 0.5, precision: "rgba16f", fragment: halationPrefilterFragment, inputs: { u_signal: "signal" }, samplers: { u_signal: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "down1", scale: 0.25, precision: "rgba16f", fragment: opticsDownsampleFragment, inputs: { u_prev: "prefilter" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "down2", scale: 0.125, precision: "rgba16f", fragment: opticsDownsampleFragment, inputs: { u_prev: "down1" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "up1", scale: 0.25, precision: "rgba16f", fragment: opticsUpsampleFragment, inputs: { u_low: "down2", u_high: "down1" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "up0", scale: 0.5, precision: "rgba16f", fragment: opticsUpsampleFragment, inputs: { u_low: "up1", u_high: "prefilter" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "composite", scale: 1, precision: "rgba16f", fragment: halationCompositeFragment, inputs: { u_signal: "signal", u_inner: "up0", u_outer: "up1" }, samplers: { u_signal: TRANSPARENT_LINEAR_SAMPLER, u_inner: TRANSPARENT_LINEAR_SAMPLER, u_outer: TRANSPARENT_LINEAR_SAMPLER } },
        ],
        uniforms: {
          u_intensity: props.intensity,
          u_threshold: props.threshold,
          u_knee: 0.25,
          u_spread: props.radius > 0 ? props.radius / 28 : 0,
          u_tint: [props.redShift, 0, 0],
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        ...(animRedShift ? {
          evaluate: `return (frame) => {
            const rs = Math.max(0, Math.min(1, context.param("redShift", frame, data.redShift)));
            return { uniforms: { u_tint: [rs, 0, 0] } };
          };`,
          data: { redShift: props.redShift },
        } : {}),
      },
    };
  },
});
