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
      "grade.exposure": "曝光",
      "grade.contrast": "对比度",
      "grade.temperature": "色温",
      "grade.saturation": "饱和度",
      "grade.lut.amount": "强度",
      "depth.depthMap": "深度图",
      "depth.encoding": "深度编码",
      "depth.encoding.auto": "自动识别",
      "depth.encoding.inferno": "Inferno 伪彩色",
      "depth.encoding.grayscale": "灰度深度",
      "depth.invert": "反转深度",
      "depthGrade.title": "景深分层调色",
      "depthGrade.splitDepth": "前后景分界",
      "depthGrade.feather": "过渡羽化",
      "depthGrade.foreground": "前景",
      "depthGrade.background": "背景"
    },
    "zh-TW": {
      "grade.exposure": "曝光",
      "grade.contrast": "對比度",
      "grade.temperature": "色溫",
      "grade.saturation": "飽和度",
      "grade.lut.amount": "強度",
      "depth.depthMap": "深度圖",
      "depth.encoding": "深度編碼",
      "depth.encoding.auto": "自動識別",
      "depth.encoding.inferno": "Inferno 偽彩色",
      "depth.encoding.grayscale": "灰階深度",
      "depth.invert": "反轉深度",
      "depthGrade.title": "景深分層調色",
      "depthGrade.splitDepth": "前後景分界",
      "depthGrade.feather": "過渡羽化",
      "depthGrade.foreground": "前景",
      "depthGrade.background": "背景"
    },
    "en": {
      "grade.exposure": "Exposure",
      "grade.contrast": "Contrast",
      "grade.temperature": "Temperature",
      "grade.saturation": "Saturation",
      "grade.lut.amount": "Amount",
      "depth.depthMap": "Depth map",
      "depth.encoding": "Depth encoding",
      "depth.encoding.auto": "Auto",
      "depth.encoding.inferno": "Inferno colormap",
      "depth.encoding.grayscale": "Grayscale",
      "depth.invert": "Invert depth",
      "depthGrade.title": "Depth Split Grade",
      "depthGrade.splitDepth": "Split distance",
      "depthGrade.feather": "Transition feather",
      "depthGrade.foreground": "Foreground",
      "depthGrade.background": "Background"
    },
    "ja": {
      "grade.exposure": "露光量",
      "grade.contrast": "コントラスト",
      "grade.temperature": "色温度",
      "grade.saturation": "彩度",
      "grade.lut.amount": "適用量",
      "depth.depthMap": "深度マップ",
      "depth.encoding": "深度エンコード",
      "depth.encoding.auto": "自動",
      "depth.encoding.inferno": "Inferno カラーマップ",
      "depth.encoding.grayscale": "グレースケール",
      "depth.invert": "深度を反転",
      "depthGrade.title": "深度分離グレーディング",
      "depthGrade.splitDepth": "分離距離",
      "depthGrade.feather": "境界フェザー",
      "depthGrade.foreground": "前景",
      "depthGrade.background": "背景"
    },
    "ko": {
      "grade.exposure": "노출",
      "grade.contrast": "대비",
      "grade.temperature": "색온도",
      "grade.saturation": "채도",
      "grade.lut.amount": "강도",
      "depth.depthMap": "깊이 맵",
      "depth.encoding": "깊이 인코딩",
      "depth.encoding.auto": "자동",
      "depth.encoding.inferno": "Inferno 컬러맵",
      "depth.encoding.grayscale": "그레이스케일",
      "depth.invert": "깊이 반전",
      "depthGrade.title": "심도 분리 색보정",
      "depthGrade.splitDepth": "분리 거리",
      "depthGrade.feather": "전환 페더",
      "depthGrade.foreground": "전경",
      "depthGrade.background": "배경"
    },
    "es": {
      "grade.exposure": "Exposición",
      "grade.contrast": "Contraste",
      "grade.temperature": "Temperatura",
      "grade.saturation": "Saturación",
      "grade.lut.amount": "Intensidad",
      "depth.depthMap": "Mapa de profundidad",
      "depth.encoding": "Codificación de profundidad",
      "depth.encoding.auto": "Automático",
      "depth.encoding.inferno": "Mapa de color Inferno",
      "depth.encoding.grayscale": "Escala de grises",
      "depth.invert": "Invertir profundidad",
      "depthGrade.title": "Etalonaje por profundidad",
      "depthGrade.splitDepth": "Distancia de corte",
      "depthGrade.feather": "Suavizado",
      "depthGrade.foreground": "Primer plano",
      "depthGrade.background": "Fondo"
    },
    "fr": {
      "grade.exposure": "Exposition",
      "grade.contrast": "Contraste",
      "grade.temperature": "Température",
      "grade.saturation": "Saturation",
      "grade.lut.amount": "Intensité",
      "depth.depthMap": "Carte de profondeur",
      "depth.encoding": "Encodage de profondeur",
      "depth.encoding.auto": "Automatique",
      "depth.encoding.inferno": "Palette Inferno",
      "depth.encoding.grayscale": "Niveaux de gris",
      "depth.invert": "Inverser la profondeur",
      "depthGrade.title": "Étalonnage par profondeur",
      "depthGrade.splitDepth": "Distance de séparation",
      "depthGrade.feather": "Transition douce",
      "depthGrade.foreground": "Premier plan",
      "depthGrade.background": "Arrière-plan"
    },
    "de": {
      "grade.exposure": "Belichtung",
      "grade.contrast": "Kontrast",
      "grade.temperature": "Farbtemperatur",
      "grade.saturation": "Sättigung",
      "grade.lut.amount": "Stärke",
      "depth.depthMap": "Tiefenkarte",
      "depth.encoding": "Tiefenkodierung",
      "depth.encoding.auto": "Automatisch",
      "depth.encoding.inferno": "Inferno-Farbkarte",
      "depth.encoding.grayscale": "Graustufen",
      "depth.invert": "Tiefe umkehren",
      "depthGrade.title": "Tiefen-Farbkorrektur",
      "depthGrade.splitDepth": "Trennungsdistanz",
      "depthGrade.feather": "Übergangsweichheit",
      "depthGrade.foreground": "Vordergrund",
      "depthGrade.background": "Hintergrund"
    },
    "pt": {
      "grade.exposure": "Exposição",
      "grade.contrast": "Contraste",
      "grade.temperature": "Temperatura",
      "grade.saturation": "Saturação",
      "grade.lut.amount": "Intensidade",
      "depth.depthMap": "Mapa de profundidade",
      "depth.encoding": "Codificação de profundidade",
      "depth.encoding.auto": "Automático",
      "depth.encoding.inferno": "Mapa de cores Inferno",
      "depth.encoding.grayscale": "Escala de cinza",
      "depth.invert": "Inverter profundidade",
      "depthGrade.title": "Color Grading por profundidade",
      "depthGrade.splitDepth": "Distância de divisão",
      "depthGrade.feather": "Suavização",
      "depthGrade.foreground": "Primeiro plano",
      "depthGrade.background": "Fundo"
    }
  }
};

const depthSignalDecodeWgsl = `
fn sampleDepthNearness(uv: vec2<f32>, hasDepthMap: f32, encoding: f32, invert: f32) -> vec2<f32> {
  if (hasDepthMap > 0.5) {
    let dm = sample_u_depthMap(uv, 0.0);
    if (dm.a > 0.001) {
      return vec2<f32>(hypitDecodeDepthMap(dm, encoding, invert), 1.0);
    }
    return vec2<f32>(0.0, 0.0);
  }
  return hypitDepthAovNearness(sample_u_depth3d(uv, 0.0), invert);
}
`;

const depthMedian9Wgsl = `
fn median9Depth(uv: vec2<f32>, hasDepthMap: f32) -> vec2<f32> {
  let c = sample_u_depth(uv, 0.0);
  if (hasDepthMap <= 0.5 || c.y < 0.5) { return c.xy; }
  let stepUv = vec2<f32>(1.0) / max(b.u_resolution, vec2<f32>(1.0));
  let taps = array<f32, 9>(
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
  return vec2<f32>(hypitMedian9(taps), c.y);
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
    let norm = 1.0 / max(hypitRec709Luma(wb), 1e-4);
    c = max(c * (wb * norm), vec3<f32>(0.0));
  }
  if (abs(contrast) > 1e-4) {
    let pivot = 0.18;
    let power = exp2(clamp(contrast, -1.0, 1.0) * 0.85);
    c = vec3<f32>(pivot) * pow(max(c / pivot, vec3<f32>(1e-6)), vec3<f32>(power));
  }
  if (abs(sat) > 1e-4) {
    let luma = hypitRec709Luma(c);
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

export default defineProcess({
  title: msg("depthGrade.title", "Depth Split Grade"),
  localization,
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
