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
      "common.direction": "方向",
      "effect.radialBlur.centerX": "中心 X",
      "effect.radialBlur.centerY": "中心 Y",
      "effect.radialBlur.samples": "采样数",
      "effect.zoomBlur.title": "变焦模糊",
      "effect.zoomBlur.amount": "强度",
      "effect.zoomBlur.focusRadius": "清晰焦点区",
      "effect.zoomBlur.direction.outward": "向外扩散",
      "effect.zoomBlur.direction.inward": "向内收缩",
      "effect.zoomBlur.direction.centered": "双向居中"
    },
    "zh-TW": {
      "common.direction": "方向",
      "effect.radialBlur.centerX": "中心 X",
      "effect.radialBlur.centerY": "中心 Y",
      "effect.radialBlur.samples": "取樣數",
      "effect.zoomBlur.title": "變焦模糊",
      "effect.zoomBlur.amount": "強度",
      "effect.zoomBlur.focusRadius": "清晰焦點區",
      "effect.zoomBlur.direction.outward": "向外擴散",
      "effect.zoomBlur.direction.inward": "向內收縮",
      "effect.zoomBlur.direction.centered": "雙向置中"
    },
    "en": {
      "common.direction": "Direction",
      "effect.radialBlur.centerX": "Center X",
      "effect.radialBlur.centerY": "Center Y",
      "effect.radialBlur.samples": "Samples",
      "effect.zoomBlur.title": "Zoom Blur",
      "effect.zoomBlur.amount": "Strength",
      "effect.zoomBlur.focusRadius": "Focus zone",
      "effect.zoomBlur.direction.outward": "Outward",
      "effect.zoomBlur.direction.inward": "Inward",
      "effect.zoomBlur.direction.centered": "Centered"
    },
    "ja": {
      "common.direction": "方向",
      "effect.radialBlur.centerX": "中心 X",
      "effect.radialBlur.centerY": "中心 Y",
      "effect.radialBlur.samples": "サンプル数",
      "effect.zoomBlur.title": "ズームぼかし",
      "effect.zoomBlur.amount": "強さ",
      "effect.zoomBlur.focusRadius": "フォーカス範囲",
      "effect.zoomBlur.direction.outward": "外側へ",
      "effect.zoomBlur.direction.inward": "内側へ",
      "effect.zoomBlur.direction.centered": "両方向"
    },
    "ko": {
      "common.direction": "방향",
      "effect.radialBlur.centerX": "중심 X",
      "effect.radialBlur.centerY": "중심 Y",
      "effect.radialBlur.samples": "샘플 수",
      "effect.zoomBlur.title": "줌 흐림",
      "effect.zoomBlur.amount": "강도",
      "effect.zoomBlur.focusRadius": "초점 영역",
      "effect.zoomBlur.direction.outward": "바깥쪽",
      "effect.zoomBlur.direction.inward": "안쪽",
      "effect.zoomBlur.direction.centered": "양방향"
    },
    "es": {
      "common.direction": "Dirección",
      "effect.radialBlur.centerX": "Centro X",
      "effect.radialBlur.centerY": "Centro Y",
      "effect.radialBlur.samples": "Muestras",
      "effect.zoomBlur.title": "Desenfoque de zoom",
      "effect.zoomBlur.amount": "Intensidad",
      "effect.zoomBlur.focusRadius": "Zona nítida",
      "effect.zoomBlur.direction.outward": "Hacia fuera",
      "effect.zoomBlur.direction.inward": "Hacia dentro",
      "effect.zoomBlur.direction.centered": "Centrado"
    },
    "fr": {
      "common.direction": "Direction",
      "effect.radialBlur.centerX": "Centre X",
      "effect.radialBlur.centerY": "Centre Y",
      "effect.radialBlur.samples": "Échantillons",
      "effect.zoomBlur.title": "Flou de zoom",
      "effect.zoomBlur.amount": "Intensité",
      "effect.zoomBlur.focusRadius": "Zone nette",
      "effect.zoomBlur.direction.outward": "Vers l’extérieur",
      "effect.zoomBlur.direction.inward": "Vers l’intérieur",
      "effect.zoomBlur.direction.centered": "Centré"
    },
    "de": {
      "common.direction": "Richtung",
      "effect.radialBlur.centerX": "Zentrum X",
      "effect.radialBlur.centerY": "Zentrum Y",
      "effect.radialBlur.samples": "Abtastungen",
      "effect.zoomBlur.title": "Zoom-Weichzeichner",
      "effect.zoomBlur.amount": "Stärke",
      "effect.zoomBlur.focusRadius": "Fokusbereich",
      "effect.zoomBlur.direction.outward": "Nach außen",
      "effect.zoomBlur.direction.inward": "Nach innen",
      "effect.zoomBlur.direction.centered": "Zentriert"
    },
    "pt": {
      "common.direction": "Direção",
      "effect.radialBlur.centerX": "Centro X",
      "effect.radialBlur.centerY": "Centro Y",
      "effect.radialBlur.samples": "Amostras",
      "effect.zoomBlur.title": "Desfoque de zoom",
      "effect.zoomBlur.amount": "Intensidade",
      "effect.zoomBlur.focusRadius": "Zona nítida",
      "effect.zoomBlur.direction.outward": "Para fora",
      "effect.zoomBlur.direction.inward": "Para dentro",
      "effect.zoomBlur.direction.centered": "Centralizado"
    }
  }
};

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

export default defineProcess({
  title: msg("effect.zoomBlur.title", "Zoom Blur"),
  localization,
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
      const bindings: Record<string, PictureUniformBinding> = {};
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
