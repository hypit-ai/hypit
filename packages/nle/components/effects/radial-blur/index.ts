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
      "effect.radialBlur.title": "径向模糊",
      "effect.radialBlur.mode": "模式",
      "effect.radialBlur.mode.zoom": "缩放",
      "effect.radialBlur.mode.spin": "旋转",
      "effect.radialBlur.amount": "强度",
      "effect.radialBlur.centerX": "中心 X",
      "effect.radialBlur.centerY": "中心 Y",
      "effect.radialBlur.samples": "采样数"
    },
    "zh-TW": {
      "effect.radialBlur.title": "徑向模糊",
      "effect.radialBlur.mode": "模式",
      "effect.radialBlur.mode.zoom": "縮放",
      "effect.radialBlur.mode.spin": "旋轉",
      "effect.radialBlur.amount": "強度",
      "effect.radialBlur.centerX": "中心 X",
      "effect.radialBlur.centerY": "中心 Y",
      "effect.radialBlur.samples": "取樣數"
    },
    "en": {
      "effect.radialBlur.title": "Radial Blur",
      "effect.radialBlur.mode": "Mode",
      "effect.radialBlur.mode.zoom": "Zoom",
      "effect.radialBlur.mode.spin": "Spin",
      "effect.radialBlur.amount": "Amount",
      "effect.radialBlur.centerX": "Center X",
      "effect.radialBlur.centerY": "Center Y",
      "effect.radialBlur.samples": "Samples"
    },
    "ja": {
      "effect.radialBlur.title": "放射状ぼかし",
      "effect.radialBlur.mode": "モード",
      "effect.radialBlur.mode.zoom": "ズーム",
      "effect.radialBlur.mode.spin": "回転",
      "effect.radialBlur.amount": "強さ",
      "effect.radialBlur.centerX": "中心 X",
      "effect.radialBlur.centerY": "中心 Y",
      "effect.radialBlur.samples": "サンプル数"
    },
    "ko": {
      "effect.radialBlur.title": "방사형 흐림",
      "effect.radialBlur.mode": "모드",
      "effect.radialBlur.mode.zoom": "확대/축소",
      "effect.radialBlur.mode.spin": "회전",
      "effect.radialBlur.amount": "강도",
      "effect.radialBlur.centerX": "중심 X",
      "effect.radialBlur.centerY": "중심 Y",
      "effect.radialBlur.samples": "샘플 수"
    },
    "es": {
      "effect.radialBlur.title": "Desenfoque radial",
      "effect.radialBlur.mode": "Modo",
      "effect.radialBlur.mode.zoom": "Zoom",
      "effect.radialBlur.mode.spin": "Giro",
      "effect.radialBlur.amount": "Intensidad",
      "effect.radialBlur.centerX": "Centro X",
      "effect.radialBlur.centerY": "Centro Y",
      "effect.radialBlur.samples": "Muestras"
    },
    "fr": {
      "effect.radialBlur.title": "Flou radial",
      "effect.radialBlur.mode": "Mode",
      "effect.radialBlur.mode.zoom": "Zoom",
      "effect.radialBlur.mode.spin": "Rotation",
      "effect.radialBlur.amount": "Intensité",
      "effect.radialBlur.centerX": "Centre X",
      "effect.radialBlur.centerY": "Centre Y",
      "effect.radialBlur.samples": "Échantillons"
    },
    "de": {
      "effect.radialBlur.title": "Radialer Weichzeichner",
      "effect.radialBlur.mode": "Modus",
      "effect.radialBlur.mode.zoom": "Zoom",
      "effect.radialBlur.mode.spin": "Drehung",
      "effect.radialBlur.amount": "Stärke",
      "effect.radialBlur.centerX": "Zentrum X",
      "effect.radialBlur.centerY": "Zentrum Y",
      "effect.radialBlur.samples": "Abtastungen"
    },
    "pt": {
      "effect.radialBlur.title": "Desfoque radial",
      "effect.radialBlur.mode": "Modo",
      "effect.radialBlur.mode.zoom": "Zoom",
      "effect.radialBlur.mode.spin": "Giro",
      "effect.radialBlur.amount": "Intensidade",
      "effect.radialBlur.centerX": "Centro X",
      "effect.radialBlur.centerY": "Centro Y",
      "effect.radialBlur.samples": "Amostras"
    }
  }
};

const radialBlurFragment = `
struct Params {
  u_center: vec2<f32>,
  u_amount: f32,
  u_mode: f32,
  u_samples: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let amount = max(0.0, u.u_amount);
  let count = clamp(i32(round(u.u_samples)), 3, 33);
  if (amount <= 0.001) {
    return sample_u_signal(in.uv, 0.0);
  }
  let regionSize = max(b.u_region.zw, vec2<f32>(1.0));
  let centerUv = (b.u_reference.xy + u.u_center * b.u_reference.zw - b.u_region.xy) / regionSize;
  let delta = in.uv - centerUv;
  let physDensity = max(b.u_density, 0.25);
  let pxSpan = length(delta * regionSize) * physDensity;
  var acc = vec4<f32>(0.0);
  var wSum = 0.0;
  let invCount = 1.0 / f32(max(count - 1, 1));
  if (u.u_mode < 0.5) {
    // Zoom blur: radial stretch from center with density-normalized LOD anti-aliasing.
    let strength = amount * 0.0065;
    let stepPx = (pxSpan * strength) * invCount;
    let lod = clamp(log2(max(1.0, stepPx * 0.75)), 0.0, 5.0);
    for (var i: i32 = 0; i < 33; i = i + 1) {
      if (i >= count) { break; }
      let t = f32(i) * invCount;
      let scale = 1.0 - strength * t;
      let tapUv = centerUv + delta * scale;
      let w = 1.0 - 0.35 * t;
      acc = acc + sample_u_signal(tapUv, lod) * w;
      wSum = wSum + w;
    }
  } else {
    // Spin blur: symmetric angular integration around center in logical aspect space.
    let maxAngle = amount * 0.008;
    let aspect = regionSize.x / max(regionSize.y, 1.0);
    let p = vec2<f32>(delta.x * aspect, delta.y);
    let stepPx = (pxSpan * maxAngle) * invCount;
    let lod = clamp(log2(max(1.0, stepPx * 0.75)), 0.0, 5.0);
    for (var i: i32 = 0; i < 33; i = i + 1) {
      if (i >= count) { break; }
      let s = f32(i) * invCount - 0.5;
      let ang = s * maxAngle;
      let c = cos(ang);
      let sn = sin(ang);
      let rot = vec2<f32>(p.x * c - p.y * sn, p.x * sn + p.y * c);
      let tapUv = centerUv + vec2<f32>(rot.x / aspect, rot.y);
      acc = acc + sample_u_signal(tapUv, lod);
      wSum = wSum + 1.0;
    }
  }
  return acc / max(wSum, 1e-6);
}`;

export default defineProcess({
  title: msg("effect.radialBlur.title", "Radial Blur"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      mode: p.select({
        label: msg("effect.radialBlur.mode", "Mode"),
        default: "zoom",
        display: "segments",
        options: [
          { value: "zoom", label: msg("effect.radialBlur.mode.zoom", "Zoom") },
          { value: "spin", label: msg("effect.radialBlur.mode.spin", "Spin") },
        ],
      }),
      amount: p.number({ label: msg("effect.radialBlur.amount", "Amount"), default: 24, min: 0, max: 100, step: 1, slider: true, animatable: true }),
      centerX: p.number({ label: msg("effect.radialBlur.centerX", "Center X"), default: 50, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
      centerY: p.number({ label: msg("effect.radialBlur.centerY", "Center Y"), default: 50, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
      samples: p.number({ label: msg("effect.radialBlur.samples", "Samples"), default: 17, min: 5, max: 33, step: 2, slider: true }),
    },
  render: ({ props, animated }) => {
      const modeVal = props.mode === "spin" ? 1 : 0;
      const animCx = animated.has("centerX");
      const animCy = animated.has("centerY");
      const animCenter = animCx || animCy;
      const animAmount = animated.has("amount");
      const maxAmount = Math.max(0, animated.numberBounds("amount", props.amount).max);
      const marginPad = maxAmount <= 0.001 ? 0 : Math.min(512, Math.ceil(maxAmount * 4));
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          workingColorSpace: "linear-srgb",
          precision: "rgba16f",
          bypassWhen: [{ uniform: "u_amount", threshold: 0.001 }],
          spatial: { includeReference: true },
          inputMargin: { top: marginPad, right: marginPad, bottom: marginPad, left: marginPad },
          passes: [{
            id: "radial-blur",
            fragment: radialBlurFragment,
            inputs: { u_signal: "signal" },
            samplers: { u_signal: { addressMode: "clamp-to-edge", filter: "mipmap-linear" } },
          }],
          uniforms: {
            u_center: [props.centerX / 100, props.centerY / 100],
            u_amount: props.amount,
            u_mode: modeVal,
            u_samples: Math.max(3, Math.min(33, Math.round(props.samples))),
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(animAmount || animCenter ? {
            uniformBindings: {
              ...(animAmount ? { u_amount: { param: "amount", fallback: props.amount, min: 0 } } : {}),
              ...(animCenter ? {
                u_center: {
                  kind: "vec" as const,
                  components: [
                    animCx ? { param: "centerX", fallback: props.centerX, scale: 0.01 } : props.centerX / 100,
                    animCy ? { param: "centerY", fallback: props.centerY, scale: 0.01 } : props.centerY / 100,
                  ],
                },
              } : {}),
            },
          } : {}),
        },
      };
    },
});
