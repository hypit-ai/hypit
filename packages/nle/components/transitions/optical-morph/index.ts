import {
  defineTransition,
  msg,
  p,
  type HypitComponentLocalization,
} from "@hypit/sdk";

const localization: HypitComponentLocalization = {
  "defaultLocale": "en",
  "messages": {
    "zh-CN": {
      "common.easing": "缓动",
      "common.easing.linear": "线性",
      "common.easing.easeIn": "缓入",
      "common.easing.easeOut": "缓出",
      "common.easing.easeInOut": "缓入缓出",
      "transition.opticalMorph.title": "光流形变转场",
      "transition.opticalMorph.warpStrength": "形变强度",
      "transition.opticalMorph.cutFallback": "切镜保护",
      "transition.opticalMorph.cutFallback.dissolve": "平滑叠化",
      "transition.opticalMorph.cutFallback.off": "强制形变",
      "transition.opticalMorph.cutSensitivity": "切镜灵敏度",
      "transition.opticalMorph.occlusionFeather": "遮挡羽化"
    },
    "zh-TW": {
      "common.easing": "緩動",
      "common.easing.linear": "線性",
      "common.easing.easeIn": "緩入",
      "common.easing.easeOut": "緩出",
      "common.easing.easeInOut": "緩入緩出",
      "transition.opticalMorph.title": "光流形變轉場",
      "transition.opticalMorph.warpStrength": "形變強度",
      "transition.opticalMorph.cutFallback": "切鏡保護",
      "transition.opticalMorph.cutFallback.dissolve": "平滑疊化",
      "transition.opticalMorph.cutFallback.off": "強制形變",
      "transition.opticalMorph.cutSensitivity": "切鏡靈敏度",
      "transition.opticalMorph.occlusionFeather": "遮擋羽化"
    },
    "en": {
      "common.easing": "Easing",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Ease in",
      "common.easing.easeOut": "Ease out",
      "common.easing.easeInOut": "Ease in-out",
      "transition.opticalMorph.title": "Optical Morph",
      "transition.opticalMorph.warpStrength": "Warp strength",
      "transition.opticalMorph.cutFallback": "Scene cut fallback",
      "transition.opticalMorph.cutFallback.dissolve": "Smooth dissolve",
      "transition.opticalMorph.cutFallback.off": "Force warp",
      "transition.opticalMorph.cutSensitivity": "Cut sensitivity",
      "transition.opticalMorph.occlusionFeather": "Occlusion feather"
    },
    "ja": {
      "common.easing": "イージング",
      "common.easing.linear": "リニア",
      "common.easing.easeIn": "イーズイン",
      "common.easing.easeOut": "イーズアウト",
      "common.easing.easeInOut": "イーズインアウト",
      "transition.opticalMorph.title": "オプティカルモーフ",
      "transition.opticalMorph.warpStrength": "ワープ強度",
      "transition.opticalMorph.cutFallback": "シーンカット保護",
      "transition.opticalMorph.cutFallback.dissolve": "スムーズディゾルブ",
      "transition.opticalMorph.cutFallback.off": "強制ワープ",
      "transition.opticalMorph.cutSensitivity": "カット感度",
      "transition.opticalMorph.occlusionFeather": "オクルージョンぼかし"
    },
    "ko": {
      "common.easing": "이징",
      "common.easing.linear": "선형",
      "common.easing.easeIn": "이지 인",
      "common.easing.easeOut": "이지 아웃",
      "common.easing.easeInOut": "이지 인아웃",
      "transition.opticalMorph.title": "옵티컬 모프",
      "transition.opticalMorph.warpStrength": "변형 강도",
      "transition.opticalMorph.cutFallback": "장면 전환 보호",
      "transition.opticalMorph.cutFallback.dissolve": "부드러운 디졸브",
      "transition.opticalMorph.cutFallback.off": "강제 변형",
      "transition.opticalMorph.cutSensitivity": "컷 감도",
      "transition.opticalMorph.occlusionFeather": "가림 페더"
    },
    "es": {
      "common.easing": "Curva de velocidad",
      "common.easing.linear": "Lineal",
      "common.easing.easeIn": "Entrada suave",
      "common.easing.easeOut": "Salida suave",
      "common.easing.easeInOut": "Entrada y salida suave",
      "transition.opticalMorph.title": "Morfing óptico",
      "transition.opticalMorph.warpStrength": "Intensidad de deformación",
      "transition.opticalMorph.cutFallback": "Protección de corte",
      "transition.opticalMorph.cutFallback.dissolve": "Disolución suave",
      "transition.opticalMorph.cutFallback.off": "Forzar deformación",
      "transition.opticalMorph.cutSensitivity": "Sensibilidad de corte",
      "transition.opticalMorph.occlusionFeather": "Suavizado de oclusión"
    },
    "fr": {
      "common.easing": "Lissage",
      "common.easing.linear": "Linéaire",
      "common.easing.easeIn": "Accélération",
      "common.easing.easeOut": "Décélération",
      "common.easing.easeInOut": "Accélération-décélération",
      "transition.opticalMorph.title": "Morphing optique",
      "transition.opticalMorph.warpStrength": "Intensité de déformation",
      "transition.opticalMorph.cutFallback": "Protection de coupe",
      "transition.opticalMorph.cutFallback.dissolve": "Fondu fluide",
      "transition.opticalMorph.cutFallback.off": "Forcer la déformation",
      "transition.opticalMorph.cutSensitivity": "Sensibilité de coupe",
      "transition.opticalMorph.occlusionFeather": "Lissage d’occlusion"
    },
    "de": {
      "common.easing": "Easing",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Ease-In",
      "common.easing.easeOut": "Ease-Out",
      "common.easing.easeInOut": "Ease-In-Out",
      "transition.opticalMorph.title": "Optischer Morph",
      "transition.opticalMorph.warpStrength": "Verformungsstärke",
      "transition.opticalMorph.cutFallback": "Schnitt-Schutz",
      "transition.opticalMorph.cutFallback.dissolve": "Weiche Überblendung",
      "transition.opticalMorph.cutFallback.off": "Verformung erzwingen",
      "transition.opticalMorph.cutSensitivity": "Schnitt-Empfindlichkeit",
      "transition.opticalMorph.occlusionFeather": "Verdeckungs-Weichheit"
    },
    "pt": {
      "common.easing": "Suavização",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Entrada suave",
      "common.easing.easeOut": "Saída suave",
      "common.easing.easeInOut": "Entrada e saída suave",
      "transition.opticalMorph.title": "Morfing óptico",
      "transition.opticalMorph.warpStrength": "Intensidade da deformação",
      "transition.opticalMorph.cutFallback": "Proteção de corte",
      "transition.opticalMorph.cutFallback.dissolve": "Dissolução suave",
      "transition.opticalMorph.cutFallback.off": "Forçar deformação",
      "transition.opticalMorph.cutSensitivity": "Sensibilidade de corte",
      "transition.opticalMorph.occlusionFeather": "Suavização de oclusão"
    }
  }
};

const easingField = p.select({
  label: msg("common.easing", "Easing"),
  default: "ease-in-out",
  options: [
    { value: "linear", label: msg("common.easing.linear", "Linear") },
    { value: "ease-in", label: msg("common.easing.easeIn", "Ease in") },
    { value: "ease-out", label: msg("common.easing.easeOut", "Ease out") },
    { value: "ease-in-out", label: msg("common.easing.easeInOut", "Ease in-out") },
  ],
});

const opticalMorphFragment = `
struct Params {
  u_progress: f32,
  u_useCutFallback: f32,
  u_warpStrength: f32,
  u_cutSensitivity: f32,
  u_occlusionFeather: f32,
};

fn morphToPerceptual(c: vec4<f32>) -> vec4<f32> {
  let a = clamp(c.a, 0.0, 1.0);
  let raw = select(vec3<f32>(0.0), c.rgb / max(a, 1e-4), a > 1e-4);
  let pos = max(raw, vec3<f32>(0.0));
  let rgb = sqrt(pos / (vec3<f32>(1.0) + pos));
  return vec4<f32>(rgb * a, a);
}

fn morphEvalCandidate(uv: vec2<f32>, v: vec2<f32>, alpha: f32, flowDims: vec2<f32>) -> f32 {
  let p0 = clamp(uv - alpha * v, vec2<f32>(0.0), vec2<f32>(1.0));
  let p1 = clamp(uv + (1.0 - alpha) * v, vec2<f32>(0.0), vec2<f32>(1.0));
  let c0 = morphToPerceptual(textureSampleLevel(u_outgoing, samp, p0, 0.0));
  let c1 = morphToPerceptual(textureSampleLevel(u_incoming, samp, p1, 0.0));
  let d = abs(c0 - c1);
  let fgBias = select(0.0, -0.004, length(v * flowDims) > 0.75);
  return d.r * 0.35 + d.g * 0.45 + d.b * 0.20 + d.a * 0.5 + fgBias;
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let alpha = clamp(u.u_progress, 0.0, 1.0);
  if (alpha <= 0.0005) { return textureSampleLevel(u_outgoing, samp, uv, 0.0); }
  if (alpha >= 0.9995) { return textureSampleLevel(u_incoming, samp, uv, 0.0); }

  let warpStrength = clamp(u.u_warpStrength, 0.0, 1.5);
  if (warpStrength <= 0.001) {
    let rawOut = textureSampleLevel(u_outgoing, samp, uv, 0.0);
    let rawIn = textureSampleLevel(u_incoming, samp, uv, 0.0);
    return mix(rawOut, rawIn, alpha);
  }

  let cutInfo = textureSampleLevel(u_cut, samp, vec2<f32>(0.5), 0.0);
  let cutCenter = mix(0.85, 0.15, clamp(u.u_cutSensitivity, 0.0, 1.0));
  let cutLo = max(0.02, cutCenter - 0.25);
  let cutHi = min(0.98, cutCenter + 0.25);
  let cutFallback = select(0.0, smoothstep(cutLo, cutHi, cutInfo.x), u.u_useCutFallback > 0.5);
  if (cutFallback >= 0.999) {
    let rawOut = textureSampleLevel(u_outgoing, samp, uv, 0.0);
    let rawIn = textureSampleLevel(u_incoming, samp, uv, 0.0);
    return mix(rawOut, rawIn, alpha);
  }

  let flowDims = max(vec2<f32>(textureDimensions(u_flow, 0)), vec2<f32>(1.0));
  let fHere = textureSampleLevel(u_flow, samp, uv, 0.0);
  var v1 = fHere.xy;
  v1 = textureSampleLevel(u_flow, samp, clamp(uv - alpha * v1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  v1 = textureSampleLevel(u_flow, samp, clamp(uv - alpha * v1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;

  var v2 = -fHere.zw;
  v2 = -textureSampleLevel(u_flow, samp, clamp(uv + (1.0 - alpha) * v2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  v2 = -textureSampleLevel(u_flow, samp, clamp(uv + (1.0 - alpha) * v2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;

  let v3 = 0.5 * (v1 + v2);
  let v4 = textureSampleLevel(u_flow, samp, clamp(uv - alpha * v2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  let v5 = -textureSampleLevel(u_flow, samp, clamp(uv + (1.0 - alpha) * v1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  let v6 = vec2<f32>(0.0);

  var bestV = v1;
  var bestErr = morphEvalCandidate(uv, v1, alpha, flowDims);
  let e2 = morphEvalCandidate(uv, v2, alpha, flowDims);
  if (e2 < bestErr) { bestErr = e2; bestV = v2; }
  let e3 = morphEvalCandidate(uv, v3, alpha, flowDims);
  if (e3 < bestErr) { bestErr = e3; bestV = v3; }
  let e4 = morphEvalCandidate(uv, v4, alpha, flowDims);
  if (e4 < bestErr) { bestErr = e4; bestV = v4; }
  let e5 = morphEvalCandidate(uv, v5, alpha, flowDims);
  if (e5 < bestErr) { bestErr = e5; bestV = v5; }
  let e6 = morphEvalCandidate(uv, v6, alpha, flowDims);
  if (e6 < bestErr) { bestErr = e6; bestV = v6; }

  let effV = bestV * warpStrength;
  let p0 = clamp(uv - alpha * effV, vec2<f32>(0.0), vec2<f32>(1.0));
  let p1 = clamp(uv + (1.0 - alpha) * effV, vec2<f32>(0.0), vec2<f32>(1.0));
  let c0 = textureSampleLevel(u_outgoing, samp, p0, 0.0);
  let c1 = textureSampleLevel(u_incoming, samp, p1, 0.0);

  let f0 = textureSampleLevel(u_flow, samp, p0, 0.0).xy;
  let bAt0 = textureSampleLevel(u_flow, samp, clamp(p0 + f0, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  let f0Px = f0 * flowDims;
  let bAt0Px = bAt0 * flowDims;
  let occFeather = clamp(u.u_occlusionFeather, 0.0, 1.0);
  let occLo = mix(0.20, 0.50, occFeather);
  let occHi = mix(0.75, 1.55, occFeather);
  let occ0 = smoothstep(occLo, occHi, length(f0Px + bAt0Px) / max(length(f0Px), 2.0));

  let b1 = textureSampleLevel(u_flow, samp, p1, 0.0).zw;
  let fAt1 = textureSampleLevel(u_flow, samp, clamp(p1 + b1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  let b1Px = b1 * flowDims;
  let fAt1Px = fAt1 * flowDims;
  let occ1 = smoothstep(occLo, occHi, length(b1Px + fAt1Px) / max(length(b1Px), 2.0));

  let occPenalty = mix(0.96, 0.88, occFeather);
  let w0 = (1.0 - alpha) * (1.0 - occ0 * occPenalty);
  let w1 = alpha * (1.0 - occ1 * occPenalty);
  let morphed = (c0 * w0 + c1 * w1) / max(w0 + w1, 1e-5);
  if (cutFallback <= 0.001) { return morphed; }
  let rawOut = textureSampleLevel(u_outgoing, samp, uv, 0.0);
  let rawIn = textureSampleLevel(u_incoming, samp, uv, 0.0);
  return mix(morphed, mix(rawOut, rawIn, alpha), cutFallback);
}`;

export default defineTransition({
  title: msg("transition.opticalMorph.title", "Optical Morph"),
  localization,
  duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
  props: {
      easing: easingField,
      warpStrength: p.number({
        label: msg("transition.opticalMorph.warpStrength", "Warp strength"),
        default: 100,
        min: 0,
        max: 150,
        step: 1,
        unit: "%",
        slider: true,
      }),
      cutFallback: p.select({
        label: msg("transition.opticalMorph.cutFallback", "Scene cut fallback"),
        default: "dissolve",
        options: [
          { value: "dissolve", label: msg("transition.opticalMorph.cutFallback.dissolve", "Smooth dissolve") },
          { value: "off", label: msg("transition.opticalMorph.cutFallback.off", "Force warp") },
        ],
      }),
      cutSensitivity: p.number({
        label: msg("transition.opticalMorph.cutSensitivity", "Cut sensitivity"),
        default: 50,
        min: 0,
        max: 100,
        step: 1,
        unit: "%",
        slider: true,
      }),
      occlusionFeather: p.number({
        label: msg("transition.opticalMorph.occlusionFeather", "Occlusion feather"),
        default: 50,
        min: 0,
        max: 100,
        step: 1,
        unit: "%",
        slider: true,
      }),
    },
  render: ({ props, domain }) => {
      const useCutFallback = props.cutFallback === "off" ? 0 : 1;
      return {
        controls: ["progress"],
        shader: {
          workingColorSpace: "linear-srgb",
          precision: "rgba16f",
          aovInputs: {
            flow: { kind: "motion-pair", from: "outgoing", to: "incoming", cut: "cut" },
          },
          passes: [{
            id: "morph",
            fragment: opticalMorphFragment,
            inputs: {
              u_outgoing: "outgoing",
              u_incoming: "incoming",
              u_flow: "flow",
              u_cut: "cut",
            },
          }],
          uniforms: {
            u_progress: 0,
            u_useCutFallback: useCutFallback,
            u_warpStrength: props.warpStrength / 100,
            u_cutSensitivity: props.cutSensitivity / 100,
            u_occlusionFeather: props.occlusionFeather / 100,
          },
          uniformBindings: {
            u_progress: {
              kind: "control-progress",
              control: "progress",
              duration: { ticks: domain.duration.ticks, timeBase: { ...domain.duration.timeBase } },
              easing: props.easing,
            },
          },
        },
      };
    },
});
