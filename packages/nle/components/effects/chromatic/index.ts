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
      "effect.chromatic.title": "色差故障",
      "effect.chromatic.offset": "分离距离",
      "effect.chromatic.angle": "方向角度",
      "effect.chromatic.intensity": "强度"
    },
    "zh-TW": {
      "effect.chromatic.title": "色差故障",
      "effect.chromatic.offset": "分離距離",
      "effect.chromatic.angle": "方向角度",
      "effect.chromatic.intensity": "強度"
    },
    "en": {
      "effect.chromatic.title": "Chromatic Aberration",
      "effect.chromatic.offset": "Split distance",
      "effect.chromatic.angle": "Angle",
      "effect.chromatic.intensity": "Intensity"
    },
    "ja": {
      "effect.chromatic.title": "色収差グリッチ",
      "effect.chromatic.offset": "分離距離",
      "effect.chromatic.angle": "角度",
      "effect.chromatic.intensity": "強さ"
    },
    "ko": {
      "effect.chromatic.title": "색수차 글리치",
      "effect.chromatic.offset": "분리 거리",
      "effect.chromatic.angle": "각도",
      "effect.chromatic.intensity": "강도"
    },
    "es": {
      "effect.chromatic.title": "Aberración cromática",
      "effect.chromatic.offset": "Distancia de separación",
      "effect.chromatic.angle": "Ángulo",
      "effect.chromatic.intensity": "Intensidad"
    },
    "fr": {
      "effect.chromatic.title": "Aberration chromatique",
      "effect.chromatic.offset": "Écart de séparation",
      "effect.chromatic.angle": "Angle",
      "effect.chromatic.intensity": "Intensité"
    },
    "de": {
      "effect.chromatic.title": "Chromatische Aberration",
      "effect.chromatic.offset": "Trennungsabstand",
      "effect.chromatic.angle": "Winkel",
      "effect.chromatic.intensity": "Stärke"
    },
    "pt": {
      "effect.chromatic.title": "Aberração cromática",
      "effect.chromatic.offset": "Distância de separação",
      "effect.chromatic.angle": "Ângulo",
      "effect.chromatic.intensity": "Intensidade"
    }
  }
};

const chromaticFragment = `
struct Params {
  u_shift: vec2<f32>,
  u_intensity: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let center = sample_u_signal(in.uv, 0.0);
  if (u.u_intensity <= 0.001) { return center; }
  let delta = u.u_shift / max(b.u_region.zw, vec2<f32>(1.0));
  // Physical 9-tap continuous spectral prism dispersion in scene-linear light:
  // normalized overlapping RGB spectral sensitivity bands preserve flat-field neutrality
  // while rendering smooth red-orange-yellow-green-cyan-blue optical fringes on HDR edges.
  var accRgb = vec3<f32>(0.0);
  var accAlpha = vec3<f32>(0.0);
  var wSum = vec3<f32>(0.0);
  for (var i: i32 = 0; i < 9; i = i + 1) {
    let t = (f32(i) * 0.25) - 1.0;
    let tap = sample_u_signal(in.uv + delta * t, 0.0);
    let wR = max(0.0, cos(clamp((t - 0.65) * 1.45, -1.5707963, 1.5707963)));
    let wG = max(0.0, cos(clamp(t * 1.65, -1.5707963, 1.5707963)));
    let wB = max(0.0, cos(clamp((t + 0.65) * 1.45, -1.5707963, 1.5707963)));
    let w = vec3<f32>(wR, wG, wB);
    accRgb += tap.rgb * w;
    accAlpha += vec3<f32>(tap.a) * w;
    wSum += w;
  }
  let invW = max(wSum, vec3<f32>(1e-5));
  let aRgb = accAlpha / invW;
  let outA = clamp(hypitRec709Luma(aRgb), 0.0, 1.0);
  let dispersed = vec4<f32>(accRgb / invW, outA);
  return mix(center, dispersed, clamp(u.u_intensity, 0.0, 1.0));
}`;

export default defineProcess({
  title: msg("effect.chromatic.title", "Chromatic Aberration"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      offset: p.number({ label: msg("effect.chromatic.offset", "Split distance"), default: 8, min: 0, max: 80, step: 0.5, unit: "px", slider: true, animatable: true }),
      angle: p.number({ label: msg("effect.chromatic.angle", "Angle"), default: 0, min: -180, max: 180, step: 1, unit: "°", slider: true, animatable: true }),
      intensity: p.number({ label: msg("effect.chromatic.intensity", "Intensity"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
    },
  render: ({ props, animated }) => {
      const rad = (props.angle * Math.PI) / 180;
      const animOffset = animated.has("offset");
      const animAngle = animated.has("angle");
      const animShift = animOffset || animAngle;
      const animIntensity = animated.has("intensity");
      const maxOffset = Math.max(0, Math.min(80, animated.numberBounds("offset", props.offset).max));
      const maxIntensity = Math.max(0, animated.numberBounds("intensity", props.intensity).max);
      const pad = maxIntensity > 0.1 ? Math.ceil(maxOffset) : 0;
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          workingColorSpace: "linear-srgb",
          precision: "rgba16f",
          bypassWhen: [{ uniform: "u_intensity", threshold: 0.001 }],
          ...(pad > 0 ? { spatial: { outset: { top: pad, right: pad, bottom: pad, left: pad } } } : {}),
          inputMargin: { top: pad, right: pad, bottom: pad, left: pad },
          passes: [{
            id: "chromatic",
            fragment: chromaticFragment,
            inputs: { u_signal: "signal" },
            samplers: { u_signal: { addressMode: "transparent-border", filter: "linear" } },
          }],
          uniforms: {
            u_shift: [Math.cos(rad) * props.offset, Math.sin(rad) * props.offset],
            u_intensity: props.intensity / 100,
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(animIntensity || animShift ? {
            uniformBindings: {
              ...(animIntensity ? { u_intensity: { param: "intensity", scale: 0.01 } } : {}),
              ...(animShift ? {
                u_shift: {
                  kind: "polar" as const,
                  ...(animAngle ? { angleParam: "angle" } : {}),
                  angleFallback: props.angle,
                  angleUnit: "deg" as const,
                  ...(animOffset ? { radiusParam: "offset" } : {}),
                  radiusFallback: props.offset,
                  minRadius: 0,
                  maxRadius: 80,
                },
              } : {}),
            },
          } : {}),
        },
      };
    },
});
