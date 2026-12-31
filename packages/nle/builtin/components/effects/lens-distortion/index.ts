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
      "common.scale": "缩放",
      "effect.motionTile.edgeMode": "边缘模式",
      "effect.motionTile.edgeMode.mirror": "镜像重复",
      "effect.motionTile.edgeMode.clamp": "边缘拉伸",
      "effect.motionTile.edgeMode.transparent": "透明边界",
      "effect.lensDistortion.title": "镜头畸变",
      "effect.lensDistortion.curvature": "桶形/枕形曲率",
      "effect.lensDistortion.edgeCurvature": "边缘曲率",
      "effect.lensDistortion.dispersion": "边缘色散"
    },
    "zh-TW": {
      "common.scale": "縮放",
      "effect.motionTile.edgeMode": "邊緣模式",
      "effect.motionTile.edgeMode.mirror": "鏡像重複",
      "effect.motionTile.edgeMode.clamp": "邊緣拉伸",
      "effect.motionTile.edgeMode.transparent": "透明邊界",
      "effect.lensDistortion.title": "鏡頭畸變",
      "effect.lensDistortion.curvature": "桶形/枕形曲率",
      "effect.lensDistortion.edgeCurvature": "邊緣曲率",
      "effect.lensDistortion.dispersion": "邊緣色散"
    },
    "en": {
      "common.scale": "Scale",
      "effect.motionTile.edgeMode": "Edge mode",
      "effect.motionTile.edgeMode.mirror": "Mirror",
      "effect.motionTile.edgeMode.clamp": "Clamp",
      "effect.motionTile.edgeMode.transparent": "Transparent",
      "effect.lensDistortion.title": "Lens Distortion",
      "effect.lensDistortion.curvature": "Curvature",
      "effect.lensDistortion.edgeCurvature": "Edge curvature",
      "effect.lensDistortion.dispersion": "Dispersion"
    },
    "ja": {
      "common.scale": "スケール",
      "effect.motionTile.edgeMode": "エッジモード",
      "effect.motionTile.edgeMode.mirror": "ミラー繰り返し",
      "effect.motionTile.edgeMode.clamp": "エッジ引き伸ばし",
      "effect.motionTile.edgeMode.transparent": "透明境界",
      "effect.lensDistortion.title": "レンズ歪み",
      "effect.lensDistortion.curvature": "曲率",
      "effect.lensDistortion.edgeCurvature": "周辺曲率",
      "effect.lensDistortion.dispersion": "色分散"
    },
    "ko": {
      "common.scale": "크기",
      "effect.motionTile.edgeMode": "가장자리 모드",
      "effect.motionTile.edgeMode.mirror": "미러 반복",
      "effect.motionTile.edgeMode.clamp": "가장자리 늘리기",
      "effect.motionTile.edgeMode.transparent": "투명 경계",
      "effect.lensDistortion.title": "렌즈 왜곡",
      "effect.lensDistortion.curvature": "곡률",
      "effect.lensDistortion.edgeCurvature": "가장자리 곡률",
      "effect.lensDistortion.dispersion": "색 분산"
    },
    "es": {
      "common.scale": "Escala",
      "effect.motionTile.edgeMode": "Modo de borde",
      "effect.motionTile.edgeMode.mirror": "Reflejar",
      "effect.motionTile.edgeMode.clamp": "Extender borde",
      "effect.motionTile.edgeMode.transparent": "Transparente",
      "effect.lensDistortion.title": "Distorsión de lente",
      "effect.lensDistortion.curvature": "Curvatura",
      "effect.lensDistortion.edgeCurvature": "Curvatura de borde",
      "effect.lensDistortion.dispersion": "Dispersión"
    },
    "fr": {
      "common.scale": "Échelle",
      "effect.motionTile.edgeMode": "Mode de bord",
      "effect.motionTile.edgeMode.mirror": "Miroir",
      "effect.motionTile.edgeMode.clamp": "Étirer les bords",
      "effect.motionTile.edgeMode.transparent": "Transparent",
      "effect.lensDistortion.title": "Distorsion d’objectif",
      "effect.lensDistortion.curvature": "Courbure",
      "effect.lensDistortion.edgeCurvature": "Courbure des bords",
      "effect.lensDistortion.dispersion": "Dispersion"
    },
    "de": {
      "common.scale": "Skalierung",
      "effect.motionTile.edgeMode": "Kantenmodus",
      "effect.motionTile.edgeMode.mirror": "Spiegeln",
      "effect.motionTile.edgeMode.clamp": "Kante strecken",
      "effect.motionTile.edgeMode.transparent": "Transparent",
      "effect.lensDistortion.title": "Objektivverzerrung",
      "effect.lensDistortion.curvature": "Krümmung",
      "effect.lensDistortion.edgeCurvature": "Randkrümmung",
      "effect.lensDistortion.dispersion": "Dispersion"
    },
    "pt": {
      "common.scale": "Escala",
      "effect.motionTile.edgeMode": "Modo de borda",
      "effect.motionTile.edgeMode.mirror": "Espelhar",
      "effect.motionTile.edgeMode.clamp": "Estender borda",
      "effect.motionTile.edgeMode.transparent": "Transparente",
      "effect.lensDistortion.title": "Distorção de lente",
      "effect.lensDistortion.curvature": "Curvatura",
      "effect.lensDistortion.edgeCurvature": "Curvatura de borda",
      "effect.lensDistortion.dispersion": "Dispersão"
    }
  }
};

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
  let outA = clamp(cR.a * hypitRec709Weights.r + cG.a * hypitRec709Weights.g + cB.a * hypitRec709Weights.b, 0.0, 1.0);
  return vec4<f32>(cR.r, cG.g, cB.b, outA);
}
`;

export default defineProcess({
  title: msg("effect.lensDistortion.title", "Lens Distortion"),
  localization,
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
      const bindings: Record<string, PictureUniformBinding> = {};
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
