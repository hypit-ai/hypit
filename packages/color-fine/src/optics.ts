import { defineProcess, msg, p } from "@hypit/nle/sdk";
import { srgbToLinearScalar, type PictureUniformBinding } from "@hypit/picture-program";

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

// Jimenez 2014 energy-preserving 13-tap box-tent downsample in logical texel space
// (density-invariant across 0.5x preview, 1x export, and 2x HiDPI; zero ringing / zero checkerboard).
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

// 9-tap tent filter upsample in logical texel space accumulating with matching pyramid octave.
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

const halationPrefilterFragment = `
struct Params {
  u_intensity: f32,
  u_threshold: f32,
  u_knee: f32,
  u_spread: f32,
  u_tint: vec3<f32>,
};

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
  let texel = 0.5 / max(b.u_region.zw, vec2<f32>(1.0));
  let c0 = halationExtract(max(sample_u_signal(in.uv + vec2<f32>(-texel.x, -texel.y), 0.0).rgb, vec3<f32>(0.0)), u.u_threshold, u.u_knee);
  let c1 = halationExtract(max(sample_u_signal(in.uv + vec2<f32>( texel.x, -texel.y), 0.0).rgb, vec3<f32>(0.0)), u.u_threshold, u.u_knee);
  let c2 = halationExtract(max(sample_u_signal(in.uv + vec2<f32>(-texel.x,  texel.y), 0.0).rgb, vec3<f32>(0.0)), u.u_threshold, u.u_knee);
  let c3 = halationExtract(max(sample_u_signal(in.uv + vec2<f32>( texel.x,  texel.y), 0.0).rgb, vec3<f32>(0.0)), u.u_threshold, u.u_knee);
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

fn sampleTentInner(uv: vec2<f32>, spread: f32) -> f32 {
  let texel = (1.0 / max(b.u_region.zw * 0.5, vec2<f32>(1.0))) * spread;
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
  let texel = (1.0 / max(b.u_region.zw * 0.25, vec2<f32>(1.0))) * spread;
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
  return vec4<f32>(src.rgb + scatter, src.a);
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
  capabilities: {
    color: {
      amplifiesSuperWhite: ctx =>
        (ctx.numericValues("intensity") ?? [0.7]).some(v => v > 0.01)
        && (ctx.numericValues("radius") ?? [28]).some(v => v > 0)
        && Math.min(...(ctx.numericValues("threshold") ?? [0.95])) - 0.25 < 1.0,
    },
  },
  render: ({ props, animated }) => {
    const maxRadius = Math.max(0, Math.min(100, animated.numberBounds("radius", props.radius).max));
    const maxIntensity = Math.max(0, animated.numberBounds("intensity", props.intensity).max);
    const pad = maxRadius > 0 && maxIntensity > 0 ? Math.min(160, Math.ceil(maxRadius * 1.5)) : 0;
    const marginPx = maxRadius > 0 && maxIntensity > 0
      ? Math.min(256, Math.ceil(16 + 16 * Math.min(3.5, Math.max(0.15, maxRadius / 28))))
      : 0;
    const bindings: Record<string, PictureUniformBinding> = {};
    if (animated.has("intensity")) bindings.u_intensity = "intensity";
    if (animated.has("threshold")) bindings.u_threshold = "threshold";
    if (animated.has("radius")) bindings.u_spread = { param: "radius", scale: 1 / 28 };
    if (animated.has("redShift")) {
      bindings.u_tint = {
        kind: "vec",
        components: [{ param: "redShift", fallback: props.redShift, min: 0, max: 1 }, 0, 0],
      };
    }
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        ...(pad > 0 ? { spatial: { outset: { top: pad, right: pad, bottom: pad, left: pad } } } : {}),
        ...(marginPx > 0 ? { inputMargin: { top: marginPx, right: marginPx, bottom: marginPx, left: marginPx } } : { inputMargin: { top: 0, right: 0, bottom: 0, left: 0 } }),
        precision: "rgba16f",
        passes: [
          { id: "prefilter", scale: 0.5, precision: "rgba16f", fragment: halationPrefilterFragment, inputs: { u_signal: "signal" }, samplers: { u_signal: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "down1", scale: 0.25, precision: "rgba16f", fragment: opticsDownsampleHalf, inputs: { u_prev: "prefilter" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "down2", scale: 0.125, precision: "rgba16f", fragment: opticsDownsampleQuarter, inputs: { u_prev: "down1" }, samplers: { u_prev: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "up1", scale: 0.25, precision: "rgba16f", fragment: opticsUpsampleEighth, inputs: { u_low: "down2", u_high: "down1" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
          { id: "up0", scale: 0.5, precision: "rgba16f", fragment: opticsUpsampleQuarter, inputs: { u_low: "up1", u_high: "prefilter" }, samplers: { u_low: TRANSPARENT_LINEAR_SAMPLER, u_high: TRANSPARENT_LINEAR_SAMPLER } },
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
      },
    };
  },
});
