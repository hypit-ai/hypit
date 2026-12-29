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

// Empirically verified decoder for `<signal>` depth maps (`lucataco/depth-anything-video` matplotlib inferno
// colormap, grayscale inverse-depth maps, or auto-detected per pixel) and 3D `<space>` depth AOVs.
// Returns `vec2(nearness, valid)` where `nearness = 1.0` is nearest foreground and `0.0` is farthest background.
const depthSignalDecodeWgsl = `
fn decodeDepthMapSample(sample: vec4<f32>, encoding: f32, invert: f32) -> f32 {
  let rgb = clamp(select(vec3<f32>(0.0), sample.rgb / max(sample.a, 1e-4), sample.a > 1e-4), vec3<f32>(0.0), vec3<f32>(1.0));
  let luma = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  var raw = luma;
  if (encoding < 1.5) {
    var lut = array<vec3<f32>, 17>(
      vec3<f32>(0.001462, 0.000466, 0.013866),
      vec3<f32>(0.050383, 0.029803, 0.162165),
      vec3<f32>(0.145759, 0.044576, 0.330378),
      vec3<f32>(0.258234, 0.038571, 0.406485),
      vec3<f32>(0.362553, 0.070677, 0.431954),
      vec3<f32>(0.467199, 0.111200, 0.427254),
      vec3<f32>(0.573107, 0.145912, 0.402904),
      vec3<f32>(0.678489, 0.184611, 0.360000),
      vec3<f32>(0.777967, 0.236712, 0.300592),
      vec3<f32>(0.865006, 0.316822, 0.226055),
      vec3<f32>(0.931797, 0.415006, 0.142290),
      vec3<f32>(0.972153, 0.528416, 0.053863),
      vec3<f32>(0.987622, 0.645320, 0.039886),
      vec3<f32>(0.980032, 0.766402, 0.159254),
      vec3<f32>(0.952995, 0.881010, 0.349120),
      vec3<f32>(0.956052, 0.967262, 0.548400),
      vec3<f32>(0.988362, 0.998364, 0.644924)
    );
    var bestD2 = 1e9;
    var bestT = 0.0;
    for (var i: i32 = 0; i < 16; i = i + 1) {
      let a = lut[i];
      let b1 = lut[i + 1];
      let ab = b1 - a;
      let ap = rgb - a;
      let denom = max(dot(ab, ab), 1e-6);
      let f = clamp(dot(ap, ab) / denom, 0.0, 1.0);
      let diff = ap - ab * f;
      let d2 = dot(diff, diff);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestT = (f32(i) + f) * 0.0625;
      }
    }
    if (encoding > 0.5) {
      raw = bestT;
    } else {
      let chroma = max(rgb.r, max(rgb.g, rgb.b)) - min(rgb.r, min(rgb.g, rgb.b));
      let useInf = smoothstep(0.025, 0.08, chroma);
      raw = mix(luma, bestT, useInf);
    }
  }
  return select(raw, 1.0 - raw, invert > 0.5);
}

fn sampleDepthNearness(uv: vec2<f32>, hasDepthMap: f32, encoding: f32, invert: f32) -> vec2<f32> {
  if (hasDepthMap > 0.5) {
    let dm = sample_u_depthMap(uv, 0.0);
    if (dm.a > 0.001) {
      return vec2<f32>(decodeDepthMapSample(dm, encoding, invert), 1.0);
    }
    return vec2<f32>(0.0, 0.0);
  }
  let d3 = sample_u_depth3d(uv, 0.0);
  if (d3.z >= 0.5) {
    let nearness = clamp(1.0 - d3.y, 0.0, 1.0);
    return vec2<f32>(select(nearness, 1.0 - nearness, invert > 0.5), 1.0);
  }
  return vec2<f32>(0.0, 0.0);
}
`;

const depthMedian9Wgsl = `
fn median9Depth(uv: vec2<f32>, hasDepthMap: f32) -> vec2<f32> {
  let c = sample_u_depth(uv, 0.0);
  if (hasDepthMap <= 0.5 || c.y < 0.5) { return c.xy; }
  let stepUv = vec2<f32>(1.0) / max(b.u_resolution, vec2<f32>(1.0));
  var a = array<f32, 9>(
    sample_u_depth(uv + stepUv * vec2<f32>(-1.0, -1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>( 0.0, -1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>( 1.0, -1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>(-1.0,  0.0), 0.0).x,
    c.x,
    sample_u_depth(uv + stepUv * vec2<f32>( 1.0,  0.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>(-1.0,  1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>( 0.0,  1.0), 0.0).x,
    sample_u_depth(uv + stepUv * vec2<f32>( 1.0,  1.0), 0.0).x
  );
  for (var i: i32 = 1; i < 9; i = i + 1) {
    let key = a[i];
    var j = i - 1;
    loop {
      if (j < 0 || a[j] <= key) { break; }
      a[j + 1] = a[j];
      j = j - 1;
    }
    a[j + 1] = key;
  }
  return vec2<f32>(a[4], c.y);
}
`;

const depthFogDecodeFragment = `
struct Params {
  u_density: f32,
  u_startDepth: f32,
  u_endDepth: f32,
  u_falloff: f32,
  u_heightFalloff: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
  u_fogColor: vec3<f32>,
};
${depthSignalDecodeWgsl}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let d = sampleDepthNearness(in.uv, u.u_hasDepthMap, u.u_depthEncoding, u.u_invertDepth);
  return vec4<f32>(d.x, d.y, 0.0, 1.0);
}
`;

const depthFogFragment = `
struct Params {
  u_density: f32,
  u_startDepth: f32,
  u_endDepth: f32,
  u_falloff: f32,
  u_heightFalloff: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
  u_fogColor: vec3<f32>,
};
${depthMedian9Wgsl}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let src = sample_u_signal(in.uv, 0.0);
  let density = clamp(u.u_density, 0.0, 1.0);
  if (density <= 1e-4 || src.a <= 1e-5) { return src; }

  let d = median9Depth(in.uv, u.u_hasDepthMap);
  if (d.y < 0.5) { return src; }

  let distance = clamp(1.0 - d.x, 0.0, 1.0);
  let span = max(u.u_endDepth - u.u_startDepth, 0.005);
  let t = clamp((distance - u.u_startDepth) / span, 0.0, 1.0);
  var curve = t;
  if (u.u_falloff > 0.5 && u.u_falloff < 1.5) {
    // Normalized Beer-Lambert exponential atmospheric haze.
    curve = (1.0 - exp(-t * 3.0)) / 0.95021293;
  } else if (u.u_falloff >= 1.5) {
    curve = t * t * (3.0 - 2.0 * t);
  }
  let refUv = clamp((b.u_region.xy + in.uv * b.u_region.zw - b.u_reference.xy) / max(b.u_reference.zw, vec2<f32>(1.0)), vec2<f32>(0.0), vec2<f32>(1.0));
  let heightMod = mix(1.0, smoothstep(0.0, 1.0, refUv.y), clamp(u.u_heightFalloff, 0.0, 1.0));
  let fogMix = clamp(curve * heightMod * density, 0.0, 1.0);

  let straight = max(src.rgb / max(src.a, 1e-4), vec3<f32>(0.0));
  let mixed = mix(straight, u.u_fogColor, fogMix);
  return vec4<f32>(mixed * src.a, src.a);
}
`;

const depthGradeDecodeFragment = `
struct Params {
  u_amount: f32,
  u_splitDepth: f32,
  u_feather: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
  u_fgExposure: f32,
  u_fgContrast: f32,
  u_fgSaturation: f32,
  u_fgWarmth: f32,
  u_bgExposure: f32,
  u_bgContrast: f32,
  u_bgSaturation: f32,
  u_bgWarmth: f32,
};
${depthSignalDecodeWgsl}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let d = sampleDepthNearness(in.uv, u.u_hasDepthMap, u.u_depthEncoding, u.u_invertDepth);
  return vec4<f32>(d.x, d.y, 0.0, 1.0);
}
`;

const depthGradeFragment = `
struct Params {
  u_amount: f32,
  u_splitDepth: f32,
  u_feather: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
  u_fgExposure: f32,
  u_fgContrast: f32,
  u_fgSaturation: f32,
  u_fgWarmth: f32,
  u_bgExposure: f32,
  u_bgContrast: f32,
  u_bgSaturation: f32,
  u_bgWarmth: f32,
};
${depthMedian9Wgsl}

fn applyLinearRegionGrade(rgb: vec3<f32>, exposure: f32, contrast: f32, sat: f32, warmth: f32) -> vec3<f32> {
  var c = max(rgb, vec3<f32>(0.0)) * exp2(exposure);
  if (abs(warmth) > 1e-4) {
    let w = clamp(warmth, -1.0, 1.0);
    let wb = vec3<f32>(1.0 + w * 0.24, 1.0, 1.0 - w * 0.24);
    let norm = 1.0 / max(dot(wb, vec3<f32>(0.2126, 0.7152, 0.0722)), 1e-4);
    c = max(c * (wb * norm), vec3<f32>(0.0));
  }
  if (abs(contrast) > 1e-4) {
    let pivot = 0.18;
    let power = exp2(clamp(contrast, -1.0, 1.0) * 0.85);
    c = vec3<f32>(pivot) * pow(max(c / pivot, vec3<f32>(1e-6)), vec3<f32>(power));
  }
  if (abs(sat) > 1e-4) {
    let luma = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
    c = max(mix(vec3<f32>(luma), c, max(0.0, 1.0 + sat)), vec3<f32>(0.0));
  }
  return c;
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let src = sample_u_signal(in.uv, 0.0);
  let amount = clamp(u.u_amount, 0.0, 1.0);
  if (amount <= 1e-4 || src.a <= 1e-5) { return src; }

  let d = median9Depth(in.uv, u.u_hasDepthMap);
  if (d.y < 0.5) { return src; }

  let distance = clamp(1.0 - d.x, 0.0, 1.0);
  let halfFeather = max(u.u_feather * 0.5, 0.005);
  let bgWeight = smoothstep(u.u_splitDepth - halfFeather, u.u_splitDepth + halfFeather, distance);

  let straight = max(src.rgb / max(src.a, 1e-4), vec3<f32>(0.0));
  let fgRgb = applyLinearRegionGrade(straight, u.u_fgExposure, u.u_fgContrast, u.u_fgSaturation, u.u_fgWarmth);
  let bgRgb = applyLinearRegionGrade(straight, u.u_bgExposure, u.u_bgContrast, u.u_bgSaturation, u.u_bgWarmth);
  let graded = mix(fgRgb, bgRgb, bgWeight);
  let outRgb = mix(straight, graded, amount);
  return vec4<f32>(outRgb * src.a, src.a);
}
`;

const CLAMP_NEAREST = { addressMode: "clamp-to-edge", filter: "nearest" } as const;
const CLAMP_LINEAR = { addressMode: "clamp-to-edge", filter: "linear" } as const;

const depthEncodingField = p.select({
  label: msg("depth.encoding", "Depth encoding"),
  default: "auto",
  options: [
    { value: "auto", label: msg("depth.encoding.auto", "Auto") },
    { value: "inferno", label: msg("depth.encoding.inferno", "Inferno colormap") },
    { value: "grayscale", label: msg("depth.encoding.grayscale", "Grayscale") },
  ],
});

/** Scene-linear atmospheric depth fog consuming `<signal>` depth maps (`encoding: "data"`) or 3D `<space>` depth AOVs. */
export const depthFogEffect = defineProcess({
  id: "depth-fog",
  title: msg("depthFog.title", "Depth Fog"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 5,
  props: {
    depthMap: p.picture({
      label: msg("depth.depthMap", "Depth map"),
      required: false,
      defaultFit: "fill",
      encoding: "data",
    }),
    depthEncoding: depthEncodingField,
    invertDepth: p.boolean({ label: msg("depth.invert", "Invert depth"), default: false }),
    density: p.number({ label: msg("depthFog.density", "Density"), default: 55, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
    startDepth: p.number({ label: msg("depthFog.startDepth", "Start distance"), default: 20, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
    endDepth: p.number({ label: msg("depthFog.endDepth", "End distance"), default: 95, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
    falloff: p.select({
      label: msg("depthFog.falloff", "Falloff"),
      default: "exponential",
      display: "segments",
      options: [
        { value: "linear", label: msg("depthFog.falloff.linear", "Linear") },
        { value: "exponential", label: msg("depthFog.falloff.exponential", "Exponential") },
        { value: "smooth", label: msg("depthFog.falloff.smooth", "Smooth") },
      ],
    }),
    color: p.color({ label: msg("depthFog.color", "Fog color"), default: "#b8c8dc", animatable: true }),
    heightFalloff: p.number({ label: msg("depthFog.heightFalloff", "Ground mist"), default: 0, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
  },
  render: ({ props, pictures, animated }) => {
    const encVal = props.depthEncoding === "inferno" ? 1 : props.depthEncoding === "grayscale" ? 2 : 0;
    const falloffVal = props.falloff === "exponential" ? 1 : props.falloff === "smooth" ? 2 : 0;
    const bindings: Record<string, PictureUniformBinding> = {};
    if (animated.has("density")) bindings.u_density = { param: "density", fallback: props.density, scale: 0.01, min: 0, max: 1 };
    if (animated.has("startDepth")) bindings.u_startDepth = { param: "startDepth", fallback: props.startDepth, scale: 0.01, min: 0, max: 1 };
    if (animated.has("endDepth")) bindings.u_endDepth = { param: "endDepth", fallback: props.endDepth, scale: 0.01, min: 0, max: 1 };
    if (animated.has("heightFalloff")) bindings.u_heightFalloff = { param: "heightFalloff", fallback: props.heightFalloff, scale: 0.01, min: 0, max: 1 };
    if (animated.has("color")) bindings.u_fogColor = { param: "color", colorFormat: "linear-rgb" };
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        precision: "rgba16f",
        bypassWhen: [{ uniform: "u_density", threshold: 1e-4 }],
        inputMargin: { top: 0, right: 0, bottom: 0, left: 0 },
        optionalInputs: ["depthMap"],
        inputEncodings: { depthMap: "data" },
        aovInputs: {
          depth3d: { kind: "depth", input: "signal" },
        },
        passes: [
          {
            id: "depth-decode",
            fragment: depthFogDecodeFragment,
            inputs: { u_depthMap: "depthMap", u_depth3d: "depth3d" },
            samplers: {
              u_depthMap: CLAMP_NEAREST,
              u_depth3d: CLAMP_NEAREST,
            },
            precision: "rgba16f",
          },
          {
            id: "depth-fog",
            fragment: depthFogFragment,
            inputs: { u_signal: "signal", u_depth: "depth-decode" },
            samplers: {
              u_signal: CLAMP_LINEAR,
              u_depth: CLAMP_NEAREST,
            },
            precision: "rgba16f",
          },
        ],
        uniforms: {
          u_density: props.density / 100,
          u_startDepth: props.startDepth / 100,
          u_endDepth: props.endDepth / 100,
          u_falloff: falloffVal,
          u_heightFalloff: props.heightFalloff / 100,
          u_hasDepthMap: pictures.depthMap.bound ? 1 : 0,
          u_depthEncoding: encVal,
          u_invertDepth: props.invertDepth ? 1 : 0,
          u_fogColor: [...hexToLinearRgb(props.color)],
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
      },
    };
  },
});

/** Scene-linear foreground/background depth-split color grading driven by `<signal>` depth maps or 3D `<space>` depth AOVs. */
export const depthGradeEffect = defineProcess({
  id: "depth-grade",
  title: msg("depthGrade.title", "Depth Split Grade"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 5,
  props: {
    depthMap: p.picture({
      label: msg("depth.depthMap", "Depth map"),
      required: false,
      defaultFit: "fill",
      encoding: "data",
    }),
    depthEncoding: depthEncodingField,
    invertDepth: p.boolean({ label: msg("depth.invert", "Invert depth"), default: false }),
    splitDepth: p.number({ label: msg("depthGrade.splitDepth", "Split distance"), default: 50, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
    feather: p.number({ label: msg("depthGrade.feather", "Transition feather"), default: 20, min: 1, max: 80, step: 0.5, unit: "%", slider: true, animatable: true }),
    amount: p.number({ label: msg("grade.lut.amount", "Amount"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
    foreground: p.group({
      label: msg("depthGrade.foreground", "Foreground"),
      fields: {
        exposure: p.number({ label: msg("grade.exposure", "Exposure"), default: 0, min: -3, max: 3, step: 0.05, slider: true, animatable: true }),
        contrast: p.number({ label: msg("grade.contrast", "Contrast"), default: 0, min: -100, max: 100, step: 1, slider: true, animatable: true }),
        saturation: p.number({ label: msg("grade.saturation", "Saturation"), default: 0, min: -100, max: 100, step: 1, slider: true, animatable: true }),
        warmth: p.number({ label: msg("grade.temperature", "Temperature"), default: 0, min: -100, max: 100, step: 1, slider: true, animatable: true }),
      },
    }),
    background: p.group({
      label: msg("depthGrade.background", "Background"),
      fields: {
        exposure: p.number({ label: msg("grade.exposure", "Exposure"), default: -0.5, min: -3, max: 3, step: 0.05, slider: true, animatable: true }),
        contrast: p.number({ label: msg("grade.contrast", "Contrast"), default: 0, min: -100, max: 100, step: 1, slider: true, animatable: true }),
        saturation: p.number({ label: msg("grade.saturation", "Saturation"), default: -30, min: -100, max: 100, step: 1, slider: true, animatable: true }),
        warmth: p.number({ label: msg("grade.temperature", "Temperature"), default: -20, min: -100, max: 100, step: 1, slider: true, animatable: true }),
      },
    }),
  },
  capabilities: {
    color: {
      amplifiesSuperWhite: ctx =>
        (ctx.numericValues("amount") ?? [100]).some(v => v > 0.1)
        && (
          (ctx.numericValues("foreground.exposure") ?? [0]).some(v => v > 0.05)
          || (ctx.numericValues("background.exposure") ?? [-0.5]).some(v => v > 0.05)
        ),
    },
  },
  render: ({ props, pictures, animated }) => {
    const encVal = props.depthEncoding === "inferno" ? 1 : props.depthEncoding === "grayscale" ? 2 : 0;
    const bindings: Record<string, PictureUniformBinding> = {};
    if (animated.has("amount")) bindings.u_amount = { param: "amount", fallback: props.amount, scale: 0.01, min: 0, max: 1 };
    if (animated.has("splitDepth")) bindings.u_splitDepth = { param: "splitDepth", fallback: props.splitDepth, scale: 0.01, min: 0, max: 1 };
    if (animated.has("feather")) bindings.u_feather = { param: "feather", fallback: props.feather, scale: 0.01, min: 0.01, max: 0.8 };
    if (animated.has("foreground.exposure")) bindings.u_fgExposure = { param: "foreground.exposure", fallback: props.foreground.exposure, min: -3, max: 3 };
    if (animated.has("foreground.contrast")) bindings.u_fgContrast = { param: "foreground.contrast", fallback: props.foreground.contrast, scale: 0.01, min: -1, max: 1 };
    if (animated.has("foreground.saturation")) bindings.u_fgSaturation = { param: "foreground.saturation", fallback: props.foreground.saturation, scale: 0.01, min: -1, max: 1 };
    if (animated.has("foreground.warmth")) bindings.u_fgWarmth = { param: "foreground.warmth", fallback: props.foreground.warmth, scale: 0.01, min: -1, max: 1 };
    if (animated.has("background.exposure")) bindings.u_bgExposure = { param: "background.exposure", fallback: props.background.exposure, min: -3, max: 3 };
    if (animated.has("background.contrast")) bindings.u_bgContrast = { param: "background.contrast", fallback: props.background.contrast, scale: 0.01, min: -1, max: 1 };
    if (animated.has("background.saturation")) bindings.u_bgSaturation = { param: "background.saturation", fallback: props.background.saturation, scale: 0.01, min: -1, max: 1 };
    if (animated.has("background.warmth")) bindings.u_bgWarmth = { param: "background.warmth", fallback: props.background.warmth, scale: 0.01, min: -1, max: 1 };
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        precision: "rgba16f",
        bypassWhen: [{ uniform: "u_amount", threshold: 1e-4 }],
        inputMargin: { top: 0, right: 0, bottom: 0, left: 0 },
        optionalInputs: ["depthMap"],
        inputEncodings: { depthMap: "data" },
        aovInputs: {
          depth3d: { kind: "depth", input: "signal" },
        },
        passes: [
          {
            id: "depth-decode",
            fragment: depthGradeDecodeFragment,
            inputs: { u_depthMap: "depthMap", u_depth3d: "depth3d" },
            samplers: {
              u_depthMap: CLAMP_NEAREST,
              u_depth3d: CLAMP_NEAREST,
            },
            precision: "rgba16f",
          },
          {
            id: "depth-grade",
            fragment: depthGradeFragment,
            inputs: { u_signal: "signal", u_depth: "depth-decode" },
            samplers: {
              u_signal: CLAMP_LINEAR,
              u_depth: CLAMP_NEAREST,
            },
            precision: "rgba16f",
          },
        ],
        uniforms: {
          u_amount: props.amount / 100,
          u_splitDepth: props.splitDepth / 100,
          u_feather: props.feather / 100,
          u_hasDepthMap: pictures.depthMap.bound ? 1 : 0,
          u_depthEncoding: encVal,
          u_invertDepth: props.invertDepth ? 1 : 0,
          u_fgExposure: props.foreground.exposure,
          u_fgContrast: props.foreground.contrast / 100,
          u_fgSaturation: props.foreground.saturation / 100,
          u_fgWarmth: props.foreground.warmth / 100,
          u_bgExposure: props.background.exposure,
          u_bgContrast: props.background.contrast / 100,
          u_bgSaturation: props.background.saturation / 100,
          u_bgWarmth: props.background.warmth / 100,
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
      },
    };
  },
});
