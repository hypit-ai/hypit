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
      "common.direction": "方向",
      "common.direction.right": "向右",
      "common.direction.left": "向左",
      "common.direction.down": "向下",
      "common.direction.up": "向上",
      "transition.wipe.title": "擦除转场",
      "transition.wipe.softness": "边缘羽化"
    },
    "zh-TW": {
      "common.easing": "緩動",
      "common.easing.linear": "線性",
      "common.easing.easeIn": "緩入",
      "common.easing.easeOut": "緩出",
      "common.easing.easeInOut": "緩入緩出",
      "common.direction": "方向",
      "common.direction.right": "向右",
      "common.direction.left": "向左",
      "common.direction.down": "向下",
      "common.direction.up": "向上",
      "transition.wipe.title": "擦除轉場",
      "transition.wipe.softness": "邊緣羽化"
    },
    "en": {
      "common.easing": "Easing",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Ease in",
      "common.easing.easeOut": "Ease out",
      "common.easing.easeInOut": "Ease in-out",
      "common.direction": "Direction",
      "common.direction.right": "Right",
      "common.direction.left": "Left",
      "common.direction.down": "Down",
      "common.direction.up": "Up",
      "transition.wipe.title": "Wipe",
      "transition.wipe.softness": "Edge feather"
    },
    "ja": {
      "common.easing": "イージング",
      "common.easing.linear": "リニア",
      "common.easing.easeIn": "イーズイン",
      "common.easing.easeOut": "イーズアウト",
      "common.easing.easeInOut": "イーズインアウト",
      "common.direction": "方向",
      "common.direction.right": "右",
      "common.direction.left": "左",
      "common.direction.down": "下",
      "common.direction.up": "上",
      "transition.wipe.title": "ワイプ",
      "transition.wipe.softness": "境界ぼかし"
    },
    "ko": {
      "common.easing": "이징",
      "common.easing.linear": "선형",
      "common.easing.easeIn": "이지 인",
      "common.easing.easeOut": "이지 아웃",
      "common.easing.easeInOut": "이지 인아웃",
      "common.direction": "방향",
      "common.direction.right": "오른쪽",
      "common.direction.left": "왼쪽",
      "common.direction.down": "아래쪽",
      "common.direction.up": "위쪽",
      "transition.wipe.title": "와이프 전환",
      "transition.wipe.softness": "가장자리 페더"
    },
    "es": {
      "common.easing": "Curva de velocidad",
      "common.easing.linear": "Lineal",
      "common.easing.easeIn": "Entrada suave",
      "common.easing.easeOut": "Salida suave",
      "common.easing.easeInOut": "Entrada y salida suave",
      "common.direction": "Dirección",
      "common.direction.right": "Derecha",
      "common.direction.left": "Izquierda",
      "common.direction.down": "Abajo",
      "common.direction.up": "Arriba",
      "transition.wipe.title": "Barrido",
      "transition.wipe.softness": "Suavizado de borde"
    },
    "fr": {
      "common.easing": "Lissage",
      "common.easing.linear": "Linéaire",
      "common.easing.easeIn": "Accélération",
      "common.easing.easeOut": "Décélération",
      "common.easing.easeInOut": "Accélération-décélération",
      "common.direction": "Direction",
      "common.direction.right": "Droite",
      "common.direction.left": "Gauche",
      "common.direction.down": "Bas",
      "common.direction.up": "Haut",
      "transition.wipe.title": "Volet",
      "transition.wipe.softness": "Contour progressif"
    },
    "de": {
      "common.easing": "Easing",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Ease-In",
      "common.easing.easeOut": "Ease-Out",
      "common.easing.easeInOut": "Ease-In-Out",
      "common.direction": "Richtung",
      "common.direction.right": "Rechts",
      "common.direction.left": "Links",
      "common.direction.down": "Unten",
      "common.direction.up": "Oben",
      "transition.wipe.title": "Wischübergang",
      "transition.wipe.softness": "Kantenweichheit"
    },
    "pt": {
      "common.easing": "Suavização",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Entrada suave",
      "common.easing.easeOut": "Saída suave",
      "common.easing.easeInOut": "Entrada e saída suave",
      "common.direction": "Direção",
      "common.direction.right": "Direita",
      "common.direction.left": "Esquerda",
      "common.direction.down": "Baixo",
      "common.direction.up": "Cima",
      "transition.wipe.title": "Varredura",
      "transition.wipe.softness": "Suavização de borda"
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

const wipeDirectionField = p.select({
  label: msg("common.direction", "Direction"),
  default: "right",
  display: "segments",
  options: [
    { value: "right", label: msg("common.direction.right", "Right"), icon: "arrow-right" },
    { value: "left", label: msg("common.direction.left", "Left"), icon: "arrow-left" },
    { value: "down", label: msg("common.direction.down", "Down"), icon: "arrow-down" },
    { value: "up", label: msg("common.direction.up", "Up"), icon: "arrow-up" },
  ],
});

const wipeFragment = `
struct Params {
  u_axis: vec2<f32>,
  u_progress: f32,
  u_softness: f32,
  u_reverse: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let outPx = textureSampleLevel(u_outgoing, samp, in.uv, 0.0);
  let inPx = textureSampleLevel(u_incoming, samp, in.uv, 0.0);
  let refUv = (b.u_region.xy + in.uv * b.u_region.zw - b.u_reference.xy) / max(b.u_reference.zw, vec2<f32>(1.0));
  var coord = dot(refUv, u.u_axis);
  if (u.u_reverse > 0.5) { coord = 1.0 - coord; }
  let soft = max(0.001, u.u_softness);
  let edge = u.u_progress * (1.0 + soft) - soft * 0.5;
  let mixAmount = 1.0 - smoothstep(edge - soft * 0.5, edge + soft * 0.5, coord);
  return mix(outPx, inPx, clamp(mixAmount, 0.0, 1.0));
}`;

export default defineTransition({
  title: msg("transition.wipe.title", "Wipe"),
  localization,
  duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
  props: {
      direction: wipeDirectionField,
      softness: p.number({ label: msg("transition.wipe.softness", "Edge feather"), default: 8, min: 0, max: 50, step: 1, unit: "%", slider: true }),
      easing: easingField,
    },
  render: ({ props, domain }) => {
      const axis: readonly [number, number] = props.direction === "up" || props.direction === "down" ? [0, 1] : [1, 0];
      const reverse = props.direction === "left" || props.direction === "up" ? 1 : 0;
      return {
        controls: ["progress"],
        shader: {
          inputMargin: { top: 0, right: 0, bottom: 0, left: 0 },
          passes: [{ id: "wipe", fragment: wipeFragment, inputs: { u_outgoing: "outgoing", u_incoming: "incoming" } }],
          uniforms: {
            u_progress: 0,
            u_softness: props.softness / 100,
            u_axis: axis,
            u_reverse: reverse,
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
