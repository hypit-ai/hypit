import {
  defineProcess,
  msg,
  p,
} from "@hypit/nle/sdk";

type CinemaUniformBinding =
  | string
  | {
      readonly param: string;
      readonly fallback?: number;
      readonly scale?: number;
      readonly offset?: number;
      readonly min?: number;
      readonly max?: number;
    }
  | {
      readonly kind: "vec";
      readonly components: readonly (
        | number
        | {
            readonly param: string;
            readonly fallback?: number;
            readonly scale?: number;
            readonly offset?: number;
            readonly min?: number;
            readonly max?: number;
          }
      )[];
    }
  | {
      readonly kind: "polar";
      readonly angleParam?: string;
      readonly angleFallback?: number;
      readonly angleUnit?: "deg" | "rad";
      readonly radiusParam?: string;
      readonly radiusFallback?: number;
      readonly radiusScale?: number;
      readonly minRadius?: number;
      readonly maxRadius?: number;
    };

const directionalBlurFragment = `
struct Params {
  u_dir: vec2<f32>,
  u_length: f32,
  u_samples: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let len = max(0.0, u.u_length);
  if (len <= 0.05) { return sample_u_signal(in.uv, 0.0); }
  let count = clamp(i32(round(u.u_samples)), 5, 33);
  let regionSize = max(b.u_region.zw, vec2<f32>(1.0));
  let halfSpanUv = (u.u_dir * (len * 0.5)) / regionSize;
  let physStep = (len * max(b.u_density, 0.25)) / f32(count);
  let lod = clamp(log2(max(1.0, physStep * 0.85)), 0.0, 5.0);
  let jitter = hypitIgn(in.pos.xy) - 0.5;
  let invCount = 1.0 / f32(count);
  var acc = vec4<f32>(0.0);
  for (var i: i32 = 0; i < 33; i = i + 1) {
    if (i >= count) { break; }
    let t = ((f32(i) + 0.5 + jitter) * invCount) * 2.0 - 1.0;
    acc += sample_u_signal(in.uv + halfSpanUv * t, lod);
  }
  return acc * invCount;
}
`;

const zoomBlurFragment = `
struct Params {
  u_center: vec2<f32>,
  u_amount: f32,
  u_focusRadius: f32,
  u_direction: f32,
  u_samples: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let amount = max(0.0, u.u_amount);
  if (amount <= 0.001) { return sample_u_signal(in.uv, 0.0); }
  let count = clamp(i32(round(u.u_samples)), 5, 33);
  let regionSize = max(b.u_region.zw, vec2<f32>(1.0));
  let refSize = max(b.u_reference.zw, vec2<f32>(1.0));
  let centerUv = (b.u_reference.xy + u.u_center * refSize - b.u_region.xy) / regionSize;
  let delta = in.uv - centerUv;
  let deltaPx = delta * regionSize;
  let minDim = max(min(refSize.x, refSize.y), 1.0);
  let radialNorm = length(deltaPx) / (minDim * 0.5);
  let focusMask = select(1.0, smoothstep(u.u_focusRadius, u.u_focusRadius + 0.30, radialNorm), u.u_focusRadius > 1e-4);
  let strength = amount * 0.0065 * focusMask;
  if (strength <= 1e-4) { return sample_u_signal(in.uv, 0.0); }

  let pxSpan = length(deltaPx) * max(b.u_density, 0.25);
  let invCount = 1.0 / f32(count);
  let stepPx = (pxSpan * strength) * invCount;
  let lod = clamp(log2(max(1.0, stepPx * 0.80)), 0.0, 5.0);
  let jitter = hypitIgn(in.pos.xy) - 0.5;

  var acc = vec4<f32>(0.0);
  var wSum = 0.0;
  for (var i: i32 = 0; i < 33; i = i + 1) {
    if (i >= count) { break; }
    let t = clamp((f32(i) + 0.5 + jitter) * invCount, 0.0, 1.0);
    var scale = 1.0;
    var w = 1.0;
    if (u.u_direction < 0.5) {
      scale = 1.0 - strength * t;
      w = 1.0 - 0.40 * t;
    } else if (u.u_direction < 1.5) {
      scale = 1.0 + strength * t;
      w = 1.0 - 0.40 * t;
    } else {
      let s = t * 2.0 - 1.0;
      scale = 1.0 + strength * 0.5 * s;
      w = 1.0 - 0.35 * abs(s);
    }
    let tapUv = centerUv + delta * scale;
    acc += sample_u_signal(tapUv, lod) * w;
    wSum += w;
  }
  return acc / max(wSum, 1e-6);
}
`;

const lensDistortionFragment = `
struct Params {
  u_k1: f32,
  u_k2: f32,
  u_scale: f32,
  u_dispersion: f32,
};

fn distortRefUv(p: vec2<f32>, r2: f32, k1: f32, k2: f32, invScale: f32, refMin: vec2<f32>, refSize: vec2<f32>, regMin: vec2<f32>, regSize: vec2<f32>) -> vec2<f32> {
  let factor = max(0.05, 1.0 + k1 * r2 + k2 * r2 * r2) * invScale;
  let srcRefUv = (p * factor + vec2<f32>(1.0)) * 0.5;
  return (refMin + srcRefUv * refSize - regMin) / regSize;
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let invScale = 1.0 / max(u.u_scale, 0.1);
  if (abs(u.u_k1) < 1e-5 && abs(u.u_k2) < 1e-5 && abs(invScale - 1.0) < 1e-5 && u.u_dispersion < 1e-5) {
    return sample_u_signal(in.uv, 0.0);
  }
  let regMin = b.u_region.xy;
  let regSize = max(b.u_region.zw, vec2<f32>(1.0));
  let refMin = b.u_reference.xy;
  let refSize = max(b.u_reference.zw, vec2<f32>(1.0));
  let refUv = (regMin + in.uv * regSize - refMin) / refSize;
  let p = refUv * 2.0 - vec2<f32>(1.0);
  let halfRef = refSize * 0.5;
  let diag = max(length(halfRef), 1.0);
  let iso = (p * halfRef) / diag;
  let r2 = dot(iso, iso);

  let deriv = abs(1.0 + 3.0 * u.u_k1 * r2 + 5.0 * u.u_k2 * r2 * r2) * invScale;
  let lod = clamp(log2(max(1.0, deriv)), 0.0, 5.0);

  let uvG = distortRefUv(p, r2, u.u_k1, u.u_k2, invScale, refMin, refSize, regMin, regSize);
  let cG = sample_u_signal(uvG, lod);
  if (u.u_dispersion <= 1e-4) {
    return cG;
  }
  let disp = u.u_dispersion * 0.04;
  let uvR = distortRefUv(p, r2, u.u_k1 + disp, u.u_k2, invScale, refMin, refSize, regMin, regSize);
  let uvB = distortRefUv(p, r2, u.u_k1 - disp, u.u_k2, invScale, refMin, refSize, regMin, regSize);
  let cR = sample_u_signal(uvR, lod);
  let cB = sample_u_signal(uvB, lod);
  let outA = clamp(cR.a * 0.2126 + cG.a * 0.7152 + cB.a * 0.0722, 0.0, 1.0);
  return vec4<f32>(cR.r, cG.g, cB.b, outA);
}
`;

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

/** Linear directional motion blur with density-invariant mipmap LOD and directional bounding outset. */
export const directionalBlurEffect = defineProcess({
  id: "directional-blur",
  title: msg("effect.directionalBlur.title", "Directional Blur"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    length: p.number({ label: msg("effect.directionalBlur.length", "Blur length"), default: 24, min: 0, max: 200, step: 0.5, unit: "px", slider: true, animatable: true }),
    angle: p.number({ label: msg("effect.directionalBlur.angle", "Angle"), default: 0, min: -180, max: 180, step: 1, unit: "°", slider: true, animatable: true }),
    samples: p.number({ label: msg("effect.directionalBlur.samples", "Samples"), default: 17, min: 5, max: 33, step: 2, slider: true }),
    edgeMode: p.select({
      label: msg("effect.motionTile.edgeMode", "Edge mode"),
      default: "transparent-border",
      options: [
        { value: "transparent-border", label: msg("effect.motionTile.edgeMode.transparent", "Transparent") },
        { value: "clamp-to-edge", label: msg("effect.motionTile.edgeMode.clamp", "Clamp") },
      ],
    }),
  },
  render: ({ props, animated }) => {
    const rad = (props.angle * Math.PI) / 180;
    const animLen = animated.has("length");
    const animAng = animated.has("angle");
    const maxLen = Math.max(0, Math.min(200, animated.numberBounds("length", props.length).max));
    const padX = animAng ? Math.ceil(maxLen * 0.5) : Math.ceil(Math.abs(Math.cos(rad)) * maxLen * 0.5);
    const padY = animAng ? Math.ceil(maxLen * 0.5) : Math.ceil(Math.abs(Math.sin(rad)) * maxLen * 0.5);
    const expandOutset = props.edgeMode === "transparent-border" && (padX > 0 || padY > 0);
    const bindings: Record<string, CinemaUniformBinding> = {};
    if (animLen) bindings.u_length = { param: "length", fallback: props.length, min: 0, max: 200 };
    if (animAng) {
      bindings.u_dir = {
        kind: "polar",
        angleParam: "angle",
        angleFallback: props.angle,
        angleUnit: "deg",
        radiusFallback: 1,
      };
    }
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        precision: "rgba16f",
        bypassWhen: [{ uniform: "u_length", threshold: 0.05 }],
        ...(expandOutset
          ? { spatial: { outset: { top: padY, right: padX, bottom: padY, left: padX } } }
          : { spatial: { includeReference: true } }),
        inputMargin: { top: padY, right: padX, bottom: padY, left: padX },
        passes: [{
          id: "directional-blur",
          fragment: directionalBlurFragment,
          inputs: { u_signal: "signal" },
          samplers: { u_signal: { addressMode: props.edgeMode, filter: "mipmap-linear" } },
        }],
        uniforms: {
          u_dir: [Math.cos(rad), Math.sin(rad)],
          u_length: props.length,
          u_samples: Math.max(5, Math.min(33, Math.round(props.samples))),
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
      },
    };
  },
});

/** Cinema focal-protected zoom blur with outward/inward/centered streaking and mipmap LOD anti-aliasing. */
export const zoomBlurEffect = defineProcess({
  id: "zoom-blur",
  title: msg("effect.zoomBlur.title", "Zoom Blur"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    amount: p.number({ label: msg("effect.zoomBlur.amount", "Strength"), default: 28, min: 0, max: 100, step: 1, slider: true, animatable: true }),
    centerX: p.number({ label: msg("effect.radialBlur.centerX", "Center X"), default: 50, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
    centerY: p.number({ label: msg("effect.radialBlur.centerY", "Center Y"), default: 50, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
    focusRadius: p.number({ label: msg("effect.zoomBlur.focusRadius", "Focus zone"), default: 15, min: 0, max: 80, step: 1, unit: "%", slider: true, animatable: true }),
    direction: p.select({
      label: msg("common.direction", "Direction"),
      default: "outward",
      display: "segments",
      options: [
        { value: "outward", label: msg("effect.zoomBlur.direction.outward", "Outward") },
        { value: "inward", label: msg("effect.zoomBlur.direction.inward", "Inward") },
        { value: "centered", label: msg("effect.zoomBlur.direction.centered", "Centered") },
      ],
    }),
    samples: p.number({ label: msg("effect.radialBlur.samples", "Samples"), default: 19, min: 5, max: 33, step: 2, slider: true }),
  },
  render: ({ props, animated }) => {
    const dirVal = props.direction === "inward" ? 1 : props.direction === "centered" ? 2 : 0;
    const animCx = animated.has("centerX");
    const animCy = animated.has("centerY");
    const animCenter = animCx || animCy;
    const animAmount = animated.has("amount");
    const animFocus = animated.has("focusRadius");
    const maxAmount = Math.max(0, animated.numberBounds("amount", props.amount).max);
    const marginPad = maxAmount <= 0.001 ? 0 : Math.min(512, Math.ceil(maxAmount * 4));
    const bindings: Record<string, CinemaUniformBinding> = {};
    if (animAmount) bindings.u_amount = { param: "amount", fallback: props.amount, min: 0, max: 100 };
    if (animFocus) bindings.u_focusRadius = { param: "focusRadius", fallback: props.focusRadius, scale: 0.01, min: 0, max: 0.8 };
    if (animCenter) {
      bindings.u_center = {
        kind: "vec",
        components: [
          animCx ? { param: "centerX", fallback: props.centerX, scale: 0.01 } : props.centerX / 100,
          animCy ? { param: "centerY", fallback: props.centerY, scale: 0.01 } : props.centerY / 100,
        ],
      };
    }
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        precision: "rgba16f",
        bypassWhen: [{ uniform: "u_amount", threshold: 0.001 }],
        spatial: { includeReference: true },
        inputMargin: { top: marginPad, right: marginPad, bottom: marginPad, left: marginPad },
        passes: [{
          id: "zoom-blur",
          fragment: zoomBlurFragment,
          inputs: { u_signal: "signal" },
          samplers: { u_signal: { addressMode: "clamp-to-edge", filter: "mipmap-linear" } },
        }],
        uniforms: {
          u_center: [props.centerX / 100, props.centerY / 100],
          u_amount: props.amount,
          u_focusRadius: props.focusRadius / 100,
          u_direction: dirVal,
          u_samples: Math.max(5, Math.min(33, Math.round(props.samples))),
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
      },
    };
  },
});

/** Physical Brown-Conrady radial barrel/pincushion lens distortion with optional lateral optical dispersion. */
export const lensDistortionEffect = defineProcess({
  id: "lens-distortion",
  title: msg("effect.lensDistortion.title", "Lens Distortion"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    curvature: p.number({ label: msg("effect.lensDistortion.curvature", "Curvature"), default: -25, min: -100, max: 100, step: 0.5, slider: true, animatable: true }),
    edgeCurvature: p.number({ label: msg("effect.lensDistortion.edgeCurvature", "Edge curvature"), default: 0, min: -50, max: 50, step: 0.5, slider: true, animatable: true }),
    scale: p.number({ label: msg("common.scale", "Scale"), default: 100, min: 50, max: 200, step: 0.5, unit: "%", slider: true, animatable: true }),
    dispersion: p.number({ label: msg("effect.lensDistortion.dispersion", "Dispersion"), default: 0, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
    edgeMode: p.select({
      label: msg("effect.motionTile.edgeMode", "Edge mode"),
      default: "transparent-border",
      options: [
        { value: "transparent-border", label: msg("effect.motionTile.edgeMode.transparent", "Transparent") },
        { value: "clamp-to-edge", label: msg("effect.motionTile.edgeMode.clamp", "Clamp") },
        { value: "mirror-repeat", label: msg("effect.motionTile.edgeMode.mirror", "Mirror") },
      ],
    }),
  },
  render: ({ props, animated }) => {
    const isStaticIdentity = !animated.any
      && Math.abs(props.curvature) < 1e-3
      && Math.abs(props.edgeCurvature) < 1e-3
      && Math.abs(props.scale - 100) < 1e-3
      && props.dispersion < 1e-3;
    if (isStaticIdentity) {
      return { passthrough: true };
    }
    const bindings: Record<string, CinemaUniformBinding> = {};
    if (animated.has("curvature")) bindings.u_k1 = { param: "curvature", fallback: props.curvature, scale: -0.006 };
    if (animated.has("edgeCurvature")) bindings.u_k2 = { param: "edgeCurvature", fallback: props.edgeCurvature, scale: -0.004 };
    if (animated.has("scale")) bindings.u_scale = { param: "scale", fallback: props.scale, scale: 0.01, min: 0.1, max: 4 };
    if (animated.has("dispersion")) bindings.u_dispersion = { param: "dispersion", fallback: props.dispersion, scale: 0.01, min: 0, max: 1 };
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        precision: "rgba16f",
        spatial: { includeReference: true },
        passes: [{
          id: "lens-distortion",
          fragment: lensDistortionFragment,
          inputs: { u_signal: "signal" },
          samplers: { u_signal: { addressMode: props.edgeMode, filter: "mipmap-linear" } },
        }],
        uniforms: {
          u_k1: -props.curvature * 0.006,
          u_k2: -props.edgeCurvature * 0.004,
          u_scale: props.scale / 100,
          u_dispersion: props.dispersion / 100,
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
      },
    };
  },
});

/** Deterministic stateless 16mm/35mm projector & camera film gate weave driven by `WGSL_NOISE_HELPERS` + `b.u_time`. */
export const filmGateWeaveEffect = defineProcess({
  id: "film-gate-weave",
  title: msg("effect.filmGateWeave.title", "Film Gate Weave"),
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
    const bindings: Record<string, CinemaUniformBinding> = {};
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

const depthDecodeWgslHelper = `
fn decodeDepthMapSample(sample: vec4<f32>, encoding: f32, invert: f32) -> f32 {
  let rgb = clamp(select(vec3<f32>(0.0), sample.rgb / max(sample.a, 1e-4), sample.a > 1e-4), vec3<f32>(0.0), vec3<f32>(1.0));
  let luma = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  var raw = luma;
  if (encoding < 1.5) {
    // 17-point matplotlib inferno colormap polyline in normalized sRGB (empirically verified against lucataco/depth-anything-video).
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
`;

const depthMedian9Helper = `
fn median9(v0: f32, v1: f32, v2: f32, v3: f32, v4: f32, v5: f32, v6: f32, v7: f32, v8: f32) -> f32 {
  var a = array<f32, 9>(v0, v1, v2, v3, v4, v5, v6, v7, v8);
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
  return a[4];
}
`;

const anisotropicDepthDecodeFragment = `
struct Params {
  u_focusDepth: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_squeeze: f32,
  u_bladeAngle: f32,
  u_blades: f32,
  u_highlightBoost: f32,
  u_samples: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
};
${depthDecodeWgslHelper}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  if (u.u_hasDepthMap > 0.5) {
    let dm = sample_u_depthMap(in.uv, 0.0);
    if (dm.a > 0.001) {
      return vec4<f32>(decodeDepthMapSample(dm, u.u_depthEncoding, u.u_invertDepth), 1.0, 0.0, 1.0);
    }
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let d3 = sample_u_depth3d(in.uv, 0.0);
  if (d3.z >= 0.5) {
    let nearness = clamp(1.0 - d3.y, 0.0, 1.0);
    return vec4<f32>(select(nearness, 1.0 - nearness, u.u_invertDepth > 0.5), 1.0, 0.0, 1.0);
  }
  return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
`;

const anisotropicDepthCleanFragment = `
struct Params {
  u_focusDepth: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_squeeze: f32,
  u_bladeAngle: f32,
  u_blades: f32,
  u_highlightBoost: f32,
  u_samples: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
};
${depthMedian9Helper}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let c = sample_u_rawDepth(in.uv, 0.0);
  if (u.u_hasDepthMap <= 0.5 || c.y < 0.5) { return c; }
  let stepUv = vec2<f32>(1.0) / max(b.u_resolution, vec2<f32>(1.0));
  let s0 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>(-1.0, -1.0), 0.0).x;
  let s1 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 0.0, -1.0), 0.0).x;
  let s2 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 1.0, -1.0), 0.0).x;
  let s3 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>(-1.0,  0.0), 0.0).x;
  let s4 = c.x;
  let s5 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 1.0,  0.0), 0.0).x;
  let s6 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>(-1.0,  1.0), 0.0).x;
  let s7 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 0.0,  1.0), 0.0).x;
  let s8 = sample_u_rawDepth(in.uv + stepUv * vec2<f32>( 1.0,  1.0), 0.0).x;
  return vec4<f32>(median9(s0, s1, s2, s3, s4, s5, s6, s7, s8), c.y, 0.0, 1.0);
}
`;

const anisotropicBokehCocDilateFragment = `
struct Params {
  u_focusDepth: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_squeeze: f32,
  u_bladeAngle: f32,
  u_blades: f32,
  u_highlightBoost: f32,
  u_samples: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
};

fn anisoCocPx(nearness: f32, valid: f32, maxR: f32) -> f32 {
  if (valid < 0.5) { return maxR; }
  let excess = max(abs(nearness - u.u_focusDepth) - u.u_focusRange, 0.0);
  let denom = max(0.32, u.u_focusRange * 1.4);
  return clamp(excess / denom, 0.0, 1.0) * maxR;
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let maxR = clamp(u.u_maxRadius, 0.0, 64.0);
  let cd = sample_u_depth(in.uv, 0.0).xy;
  let centerCoc = anisoCocPx(cd.x, cd.y, maxR);
  var gatherR = centerCoc;
  if (maxR > 0.15 && cd.y >= 0.5) {
    let invRegion = vec2<f32>(1.0) / max(b.u_region.zw, vec2<f32>(1.0));
    let sq = clamp(u.u_squeeze, 0.25, 4.0);
    let sx = 1.0 / sqrt(sq);
    let sy = sqrt(sq);
    let ca = cos(u.u_bladeAngle);
    let sa = sin(u.u_bladeAngle);
    var dirs = array<vec2<f32>, 8>(
      vec2<f32>(1.0, 0.0), vec2<f32>(-1.0, 0.0),
      vec2<f32>(0.0, 1.0), vec2<f32>(0.0, -1.0),
      vec2<f32>(0.70710678, 0.70710678), vec2<f32>(-0.70710678, 0.70710678),
      vec2<f32>(0.70710678, -0.70710678), vec2<f32>(-0.70710678, -0.70710678)
    );
    for (var k: i32 = 0; k < 8; k = k + 1) {
      let ell = vec2<f32>(dirs[k].x * sx, dirs[k].y * sy);
      let rot = vec2<f32>(ell.x * ca - ell.y * sa, ell.x * sa + ell.y * ca);
      let offIn = rot * (maxR * 0.5) * invRegion;
      let offOut = rot * maxR * invRegion;
      let dIn = sample_u_depth(clamp(in.uv + offIn, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
      if (dIn.y >= 0.5 && dIn.x > cd.x + 0.03) {
        gatherR = max(gatherR, anisoCocPx(dIn.x, dIn.y, maxR));
      }
      let dOut = sample_u_depth(clamp(in.uv + offOut, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
      if (dOut.y >= 0.5 && dOut.x > cd.x + 0.03) {
        gatherR = max(gatherR, anisoCocPx(dOut.x, dOut.y, maxR));
      }
    }
  }
  return vec4<f32>(centerCoc, gatherR, cd.x, cd.y);
}
`;

const anisotropicBokehFragment = `
struct Params {
  u_focusDepth: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_squeeze: f32,
  u_bladeAngle: f32,
  u_blades: f32,
  u_highlightBoost: f32,
  u_samples: f32,
  u_hasDepthMap: f32,
  u_depthEncoding: f32,
  u_invertDepth: f32,
};

fn anisoCocPx(nearness: f32, valid: f32, maxR: f32) -> f32 {
  if (valid < 0.5) { return maxR; }
  let excess = max(abs(nearness - u.u_focusDepth) - u.u_focusRange, 0.0);
  let denom = max(0.32, u.u_focusRange * 1.4);
  return clamp(excess / denom, 0.0, 1.0) * maxR;
}

fn polygonApertureScale(ang: f32, blades: f32) -> f32 {
  if (blades < 3.0) { return 1.0; }
  let n = floor(blades + 0.5);
  let sector = 6.2831853 / n;
  let halfSector = sector * 0.5;
  let wrapped = ang - sector * floor(ang / sector);
  let local = abs(wrapped - halfSector);
  return cos(halfSector) / max(cos(local), 0.25);
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let maxR = clamp(u.u_maxRadius, 0.0, 64.0);
  let centerCol = sample_u_signal(in.uv, 0.0);
  if (maxR <= 0.15) { return centerCol; }

  let cd = sample_u_depth(in.uv, 0.0).xy;
  let hasCenterDepth = cd.y >= 0.5;
  let centerCoc = anisoCocPx(cd.x, cd.y, maxR);
  let dilated = sample_u_coc(in.uv, 0.0);
  let gatherR = max(centerCoc, dilated.y);
  if (gatherR <= 0.15) { return centerCol; }

  let invRegion = vec2<f32>(1.0) / max(b.u_region.zw, vec2<f32>(1.0));
  let sq = clamp(u.u_squeeze, 0.25, 4.0);
  let sx = 1.0 / sqrt(sq);
  let sy = sqrt(sq);
  let ca = cos(u.u_bladeAngle);
  let sa = sin(u.u_bladeAngle);
  let requestedCount = clamp(i32(round(u.u_samples)), 16, 64);
  let qualityCap = select(select(40, 64, b.u_quality > 1.5), 24, b.u_quality < 0.5);
  let count = min(requestedCount, qualityCap);
  let goldenAngle = 2.39996323;
  let baseAngle = hypitIgn(in.pos.xy) * 6.2831853;
  let physRadius = gatherR * max(b.u_density, 0.25);
  let lod = clamp(log2(max(1.0, (physRadius / sqrt(f32(count))) * 1.35)), 0.0, 3.0);
  let hiStrength = max(0.0, u.u_highlightBoost);

  let centerStraight = select(vec3<f32>(0.0), max(centerCol.rgb, vec3<f32>(0.0)) / max(centerCol.a, 1e-4), centerCol.a > 1e-4);
  let centerLuma = min(dot(centerStraight, vec3<f32>(0.2126, 0.7152, 0.0722)), 32.0);
  let centerHi = 1.0 + hiStrength * smoothstep(0.65, 1.5, centerLuma) * centerLuma * clamp(centerCol.a, 0.0, 1.0);
  var acc = centerCol * centerHi;
  var wSum = centerHi;

  for (var i: i32 = 1; i < 64; i = i + 1) {
    if (i >= count) { break; }
    let frac = sqrt((f32(i) + 0.5) / f32(count));
    let ang = baseAngle + f32(i) * goldenAngle;
    let polyR = polygonApertureScale(ang, u.u_blades);
    let distPx = frac * gatherR;
    let localDisc = vec2<f32>(cos(ang) * sx, sin(ang) * sy) * (distPx * polyR);
    let rotPx = vec2<f32>(localDisc.x * ca - localDisc.y * sa, localDisc.x * sa + localDisc.y * ca);
    let tapUv = clamp(in.uv + rotPx * invRegion, vec2<f32>(0.0), vec2<f32>(1.0));
    let td = sample_u_depth(tapUv, 0.0).xy;
    let tapHasDepth = td.y >= 0.5;
    let tapCoc = anisoCocPx(td.x, td.y, maxR);

    var cov = 1.0;
    if (hasCenterDepth) {
      if (tapHasDepth && td.x > cd.x + 0.03) {
        cov = smoothstep(distPx - 1.0, distPx + 1.0, tapCoc);
      } else {
        cov = smoothstep(distPx - 1.0, distPx + 1.0, centerCoc);
      }
    } else if (tapHasDepth) {
      cov = smoothstep(distPx - 1.0, distPx + 1.0, tapCoc);
    }

    if (cov > 0.001) {
      let tapCol = sample_u_signal(tapUv, lod);
      let tapStraight = select(vec3<f32>(0.0), max(tapCol.rgb, vec3<f32>(0.0)) / max(tapCol.a, 1e-4), tapCol.a > 1e-4);
      let luma = min(dot(tapStraight, vec3<f32>(0.2126, 0.7152, 0.0722)), 32.0);
      let hi = 1.0 + hiStrength * smoothstep(0.65, 1.5, luma) * luma * clamp(tapCol.a, 0.0, 1.0);
      let w = cov * hi;
      acc += tapCol * w;
      wSum += w;
    }
  }
  return acc / max(wSum, 1e-5);
}
`;

/** Anamorphic & polygonal cinema bokeh supporting optional `<signal>` depth maps (`inferno` / `grayscale` / `auto`) and 3D depth AOVs. */
export const anisotropicBokehEffect = defineProcess({
  id: "anisotropic-bokeh",
  title: msg("effect.anisotropicBokeh.title", "Anisotropic Bokeh"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    depthMap: p.picture({
      label: msg("effect.depth.depthMap", "Depth map"),
      required: false,
      defaultFit: "fill",
      encoding: "data",
    }),
    depthEncoding: p.select({
      label: msg("effect.depth.encoding", "Depth encoding"),
      default: "auto",
      options: [
        { value: "auto", label: msg("effect.depth.encoding.auto", "Auto") },
        { value: "inferno", label: msg("effect.depth.encoding.inferno", "Inferno colormap") },
        { value: "grayscale", label: msg("effect.depth.encoding.grayscale", "Grayscale") },
      ],
    }),
    invertDepth: p.boolean({ label: msg("effect.depth.invert", "Invert depth"), default: false }),
    focusDepth: p.number({ label: msg("effect.anisotropicBokeh.focusDepth", "Focus plane"), default: 75, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
    focusRange: p.number({ label: msg("effect.bokehBlur.focusRange", "Depth of field"), default: 15, min: 0, max: 80, step: 0.5, unit: "%", slider: true, animatable: true }),
    maxRadius: p.number({ label: msg("effect.bokehBlur.maxRadius", "Max bokeh radius"), default: 18, min: 0, max: 48, step: 0.5, unit: "px", slider: true, animatable: true }),
    squeeze: p.number({ label: msg("effect.anisotropicBokeh.squeeze", "Anamorphic squeeze"), default: 2.0, min: 0.25, max: 4.0, step: 0.05, slider: true, animatable: true }),
    bladeAngle: p.number({ label: msg("effect.anisotropicBokeh.bladeAngle", "Aperture angle"), default: 0, min: -90, max: 90, step: 1, unit: "°", slider: true, animatable: true }),
    blades: p.number({ label: msg("effect.anisotropicBokeh.blades", "Iris blades"), default: 0, min: 0, max: 9, step: 1, slider: true }),
    highlightBoost: p.number({ label: msg("effect.bokehBlur.highlightBoost", "Highlight bokeh"), default: 0.6, min: 0, max: 3, step: 0.05, slider: true, animatable: true }),
    samples: p.number({ label: msg("effect.bokehBlur.samples", "Aperture samples"), default: 40, min: 16, max: 64, step: 4, slider: true }),
  },
  render: ({ props, pictures, animated }) => {
    const encVal = props.depthEncoding === "inferno" ? 1 : props.depthEncoding === "grayscale" ? 2 : 0;
    const maxR = Math.max(0, Math.min(64, animated.numberBounds("maxRadius", props.maxRadius).max));
    const sqBounds = animated.numberBounds("squeeze", props.squeeze);
    const maxStretch = Math.max(Math.sqrt(Math.max(0.25, sqBounds.max)), 1 / Math.sqrt(Math.max(0.25, sqBounds.min)));
    const pad = Math.min(128, Math.ceil(maxR * maxStretch));
    const bindings: Record<string, CinemaUniformBinding> = {};
    if (animated.has("focusDepth")) bindings.u_focusDepth = { param: "focusDepth", fallback: props.focusDepth, scale: 0.01, min: 0, max: 1 };
    if (animated.has("focusRange")) bindings.u_focusRange = { param: "focusRange", fallback: props.focusRange, scale: 0.01, min: 0, max: 0.8 };
    if (animated.has("maxRadius")) bindings.u_maxRadius = { param: "maxRadius", fallback: props.maxRadius, min: 0, max: 64 };
    if (animated.has("squeeze")) bindings.u_squeeze = { param: "squeeze", fallback: props.squeeze, min: 0.25, max: 4 };
    if (animated.has("bladeAngle")) bindings.u_bladeAngle = { param: "bladeAngle", fallback: props.bladeAngle, scale: Math.PI / 180 };
    if (animated.has("highlightBoost")) bindings.u_highlightBoost = { param: "highlightBoost", fallback: props.highlightBoost, min: 0, max: 3 };
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        precision: "rgba16f",
        spatial: { includeReference: true },
        inputMargin: { top: pad, right: pad, bottom: pad, left: pad },
        bypassWhen: [{ uniform: "u_maxRadius", threshold: 0.15 }],
        optionalInputs: ["depthMap"],
        inputEncodings: { depthMap: "data" },
        aovInputs: {
          depth3d: { kind: "depth", input: "signal" },
        },
        passes: [
          {
            id: "depth-decode",
            fragment: anisotropicDepthDecodeFragment,
            inputs: { u_depthMap: "depthMap", u_depth3d: "depth3d" },
            samplers: {
              u_depthMap: { addressMode: "clamp-to-edge", filter: "nearest" },
              u_depth3d: { addressMode: "clamp-to-edge", filter: "nearest" },
            },
            precision: "rgba16f",
          },
          {
            id: "depth-clean",
            fragment: anisotropicDepthCleanFragment,
            inputs: { u_rawDepth: "depth-decode" },
            samplers: {
              u_rawDepth: { addressMode: "clamp-to-edge", filter: "nearest" },
            },
            precision: "rgba16f",
          },
          {
            id: "coc-dilate",
            fragment: anisotropicBokehCocDilateFragment,
            inputs: { u_depth: "depth-clean" },
            samplers: {
              u_depth: { addressMode: "clamp-to-edge", filter: "nearest" },
            },
            scale: 0.5,
            precision: "rgba16f",
          },
          {
            id: "anisotropic-bokeh",
            fragment: anisotropicBokehFragment,
            inputs: { u_signal: "signal", u_depth: "depth-clean", u_coc: "coc-dilate" },
            samplers: {
              u_signal: { addressMode: "clamp-to-edge", filter: "mipmap-linear" },
              u_depth: { addressMode: "clamp-to-edge", filter: "nearest" },
              u_coc: { addressMode: "clamp-to-edge", filter: "nearest" },
            },
            precision: "rgba16f",
          },
        ],
        uniforms: {
          u_focusDepth: props.focusDepth / 100,
          u_focusRange: props.focusRange / 100,
          u_maxRadius: props.maxRadius,
          u_squeeze: props.squeeze,
          u_bladeAngle: (props.bladeAngle * Math.PI) / 180,
          u_blades: Math.max(0, Math.min(9, Math.round(props.blades))),
          u_highlightBoost: props.highlightBoost,
          u_samples: Math.max(16, Math.min(64, Math.round(props.samples))),
          u_hasDepthMap: pictures.depthMap.bound ? 1 : 0,
          u_depthEncoding: encVal,
          u_invertDepth: props.invertDepth ? 1 : 0,
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
      },
    };
  },
});

export const cinemaEffectEntries = [
  directionalBlurEffect,
  zoomBlurEffect,
  anisotropicBokehEffect,
  lensDistortionEffect,
  filmGateWeaveEffect,
] as const;
