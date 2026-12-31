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
      "effect.motionTile.edgeMode": "边缘模式",
      "effect.motionTile.edgeMode.clamp": "边缘拉伸",
      "effect.motionTile.edgeMode.transparent": "透明边界",
      "effect.directionalBlur.title": "方向模糊",
      "effect.directionalBlur.length": "模糊长度",
      "effect.directionalBlur.angle": "方向角度",
      "effect.directionalBlur.samples": "采样数"
    },
    "zh-TW": {
      "effect.motionTile.edgeMode": "邊緣模式",
      "effect.motionTile.edgeMode.clamp": "邊緣拉伸",
      "effect.motionTile.edgeMode.transparent": "透明邊界",
      "effect.directionalBlur.title": "方向模糊",
      "effect.directionalBlur.length": "模糊長度",
      "effect.directionalBlur.angle": "方向角度",
      "effect.directionalBlur.samples": "取樣數"
    },
    "en": {
      "effect.motionTile.edgeMode": "Edge mode",
      "effect.motionTile.edgeMode.clamp": "Clamp",
      "effect.motionTile.edgeMode.transparent": "Transparent",
      "effect.directionalBlur.title": "Directional Blur",
      "effect.directionalBlur.length": "Blur length",
      "effect.directionalBlur.angle": "Angle",
      "effect.directionalBlur.samples": "Samples"
    },
    "ja": {
      "effect.motionTile.edgeMode": "エッジモード",
      "effect.motionTile.edgeMode.clamp": "エッジ引き伸ばし",
      "effect.motionTile.edgeMode.transparent": "透明境界",
      "effect.directionalBlur.title": "方向ぼかし",
      "effect.directionalBlur.length": "ぼかし距離",
      "effect.directionalBlur.angle": "角度",
      "effect.directionalBlur.samples": "サンプル数"
    },
    "ko": {
      "effect.motionTile.edgeMode": "가장자리 모드",
      "effect.motionTile.edgeMode.clamp": "가장자리 늘리기",
      "effect.motionTile.edgeMode.transparent": "투명 경계",
      "effect.directionalBlur.title": "방향 흐림",
      "effect.directionalBlur.length": "흐림 길이",
      "effect.directionalBlur.angle": "각도",
      "effect.directionalBlur.samples": "샘플 수"
    },
    "es": {
      "effect.motionTile.edgeMode": "Modo de borde",
      "effect.motionTile.edgeMode.clamp": "Extender borde",
      "effect.motionTile.edgeMode.transparent": "Transparente",
      "effect.directionalBlur.title": "Desenfoque direccional",
      "effect.directionalBlur.length": "Longitud",
      "effect.directionalBlur.angle": "Ángulo",
      "effect.directionalBlur.samples": "Muestras"
    },
    "fr": {
      "effect.motionTile.edgeMode": "Mode de bord",
      "effect.motionTile.edgeMode.clamp": "Étirer les bords",
      "effect.motionTile.edgeMode.transparent": "Transparent",
      "effect.directionalBlur.title": "Flou directionnel",
      "effect.directionalBlur.length": "Longueur",
      "effect.directionalBlur.angle": "Angle",
      "effect.directionalBlur.samples": "Échantillons"
    },
    "de": {
      "effect.motionTile.edgeMode": "Kantenmodus",
      "effect.motionTile.edgeMode.clamp": "Kante strecken",
      "effect.motionTile.edgeMode.transparent": "Transparent",
      "effect.directionalBlur.title": "Richtungsunschärfe",
      "effect.directionalBlur.length": "Länge",
      "effect.directionalBlur.angle": "Winkel",
      "effect.directionalBlur.samples": "Abtastungen"
    },
    "pt": {
      "effect.motionTile.edgeMode": "Modo de borda",
      "effect.motionTile.edgeMode.clamp": "Estender borda",
      "effect.motionTile.edgeMode.transparent": "Transparente",
      "effect.directionalBlur.title": "Desfoque direcional",
      "effect.directionalBlur.length": "Comprimento",
      "effect.directionalBlur.angle": "Ângulo",
      "effect.directionalBlur.samples": "Amostras"
    }
  }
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

export default defineProcess({
  title: msg("effect.directionalBlur.title", "Directional Blur"),
  localization,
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
      const bindings: Record<string, PictureUniformBinding> = {};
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
