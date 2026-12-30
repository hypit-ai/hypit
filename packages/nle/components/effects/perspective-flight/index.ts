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
      "common.easing": "缓动",
      "common.easing.linear": "线性",
      "common.easing.easeIn": "缓入",
      "common.easing.easeOut": "缓出",
      "common.easing.easeInOut": "缓入缓出",
      "common.scale": "缩放",
      "anim.perspectiveFlight.title": "透视飞入",
      "anim.perspectiveFlight.perspective": "透视距离",
      "anim.perspectiveFlight.origin": "透视中心",
      "anim.perspectiveFlight.fromPose": "起始姿态",
      "anim.perspectiveFlight.toPose": "终点姿态",
      "anim.perspectiveFlight.offsetXY": "平面位移",
      "anim.perspectiveFlight.z": "纵深位移",
      "anim.perspectiveFlight.rotateX": "X 轴倾斜",
      "anim.perspectiveFlight.rotateY": "Y 轴倾斜",
      "anim.perspectiveFlight.rotateZ": "平面旋转"
    },
    "zh-TW": {
      "common.easing": "緩動",
      "common.easing.linear": "線性",
      "common.easing.easeIn": "緩入",
      "common.easing.easeOut": "緩出",
      "common.easing.easeInOut": "緩入緩出",
      "common.scale": "縮放",
      "anim.perspectiveFlight.title": "透視飛入",
      "anim.perspectiveFlight.perspective": "透視距離",
      "anim.perspectiveFlight.origin": "透視中心",
      "anim.perspectiveFlight.fromPose": "起始姿態",
      "anim.perspectiveFlight.toPose": "終點姿態",
      "anim.perspectiveFlight.offsetXY": "平面位移",
      "anim.perspectiveFlight.z": "縱深位移",
      "anim.perspectiveFlight.rotateX": "X 軸傾斜",
      "anim.perspectiveFlight.rotateY": "Y 軸傾斜",
      "anim.perspectiveFlight.rotateZ": "平面旋轉"
    },
    "en": {
      "common.easing": "Easing",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Ease in",
      "common.easing.easeOut": "Ease out",
      "common.easing.easeInOut": "Ease in-out",
      "common.scale": "Scale",
      "anim.perspectiveFlight.title": "Perspective Fly-In",
      "anim.perspectiveFlight.perspective": "Perspective",
      "anim.perspectiveFlight.origin": "Vanishing point",
      "anim.perspectiveFlight.fromPose": "Start pose",
      "anim.perspectiveFlight.toPose": "End pose",
      "anim.perspectiveFlight.offsetXY": "2D offset",
      "anim.perspectiveFlight.z": "Depth (Z)",
      "anim.perspectiveFlight.rotateX": "Rotate X",
      "anim.perspectiveFlight.rotateY": "Rotate Y",
      "anim.perspectiveFlight.rotateZ": "Rotate Z"
    },
    "ja": {
      "common.easing": "イージング",
      "common.easing.linear": "リニア",
      "common.easing.easeIn": "イーズイン",
      "common.easing.easeOut": "イーズアウト",
      "common.easing.easeInOut": "イーズインアウト",
      "common.scale": "スケール",
      "anim.perspectiveFlight.title": "パースペクティブフライイン",
      "anim.perspectiveFlight.perspective": "パース距離",
      "anim.perspectiveFlight.origin": "消失点",
      "anim.perspectiveFlight.fromPose": "開始姿勢",
      "anim.perspectiveFlight.toPose": "終了姿勢",
      "anim.perspectiveFlight.offsetXY": "平面移動",
      "anim.perspectiveFlight.z": "奥行き移動 (Z)",
      "anim.perspectiveFlight.rotateX": "X 軸回転",
      "anim.perspectiveFlight.rotateY": "Y 軸回転",
      "anim.perspectiveFlight.rotateZ": "Z 軸回転"
    },
    "ko": {
      "common.easing": "이징",
      "common.easing.linear": "선형",
      "common.easing.easeIn": "이지 인",
      "common.easing.easeOut": "이지 아웃",
      "common.easing.easeInOut": "이지 인아웃",
      "common.scale": "크기",
      "anim.perspectiveFlight.title": "원근 플라이인",
      "anim.perspectiveFlight.perspective": "원근 거리",
      "anim.perspectiveFlight.origin": "원근 중심",
      "anim.perspectiveFlight.fromPose": "시작 자세",
      "anim.perspectiveFlight.toPose": "끝 자세",
      "anim.perspectiveFlight.offsetXY": "평면 이동",
      "anim.perspectiveFlight.z": "깊이 이동 (Z)",
      "anim.perspectiveFlight.rotateX": "X축 기울기",
      "anim.perspectiveFlight.rotateY": "Y축 기울기",
      "anim.perspectiveFlight.rotateZ": "평면 회전"
    },
    "es": {
      "common.easing": "Curva de velocidad",
      "common.easing.linear": "Lineal",
      "common.easing.easeIn": "Entrada suave",
      "common.easing.easeOut": "Salida suave",
      "common.easing.easeInOut": "Entrada y salida suave",
      "common.scale": "Escala",
      "anim.perspectiveFlight.title": "Vuelo en perspectiva",
      "anim.perspectiveFlight.perspective": "Perspectiva",
      "anim.perspectiveFlight.origin": "Punto de fuga",
      "anim.perspectiveFlight.fromPose": "Pose inicial",
      "anim.perspectiveFlight.toPose": "Pose final",
      "anim.perspectiveFlight.offsetXY": "Desplazamiento 2D",
      "anim.perspectiveFlight.z": "Profundidad (Z)",
      "anim.perspectiveFlight.rotateX": "Rotación X",
      "anim.perspectiveFlight.rotateY": "Rotación Y",
      "anim.perspectiveFlight.rotateZ": "Rotación Z"
    },
    "fr": {
      "common.easing": "Lissage",
      "common.easing.linear": "Linéaire",
      "common.easing.easeIn": "Accélération",
      "common.easing.easeOut": "Décélération",
      "common.easing.easeInOut": "Accélération-décélération",
      "common.scale": "Échelle",
      "anim.perspectiveFlight.title": "Entrée en perspective",
      "anim.perspectiveFlight.perspective": "Perspective",
      "anim.perspectiveFlight.origin": "Point de fuite",
      "anim.perspectiveFlight.fromPose": "Pose initiale",
      "anim.perspectiveFlight.toPose": "Pose finale",
      "anim.perspectiveFlight.offsetXY": "Décalage 2D",
      "anim.perspectiveFlight.z": "Profondeur (Z)",
      "anim.perspectiveFlight.rotateX": "Rotation X",
      "anim.perspectiveFlight.rotateY": "Rotation Y",
      "anim.perspectiveFlight.rotateZ": "Rotation Z"
    },
    "de": {
      "common.easing": "Easing",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Ease-In",
      "common.easing.easeOut": "Ease-Out",
      "common.easing.easeInOut": "Ease-In-Out",
      "common.scale": "Skalierung",
      "anim.perspectiveFlight.title": "Perspektiv-Einflug",
      "anim.perspectiveFlight.perspective": "Perspektive",
      "anim.perspectiveFlight.origin": "Fluchtpunkt",
      "anim.perspectiveFlight.fromPose": "Startpose",
      "anim.perspectiveFlight.toPose": "Endpose",
      "anim.perspectiveFlight.offsetXY": "2D-Versatz",
      "anim.perspectiveFlight.z": "Tiefe (Z)",
      "anim.perspectiveFlight.rotateX": "X-Rotation",
      "anim.perspectiveFlight.rotateY": "Y-Rotation",
      "anim.perspectiveFlight.rotateZ": "Z-Rotation"
    },
    "pt": {
      "common.easing": "Suavização",
      "common.easing.linear": "Linear",
      "common.easing.easeIn": "Entrada suave",
      "common.easing.easeOut": "Saída suave",
      "common.easing.easeInOut": "Entrada e saída suave",
      "common.scale": "Escala",
      "anim.perspectiveFlight.title": "Entrada em perspectiva",
      "anim.perspectiveFlight.perspective": "Perspectiva",
      "anim.perspectiveFlight.origin": "Ponto de fuga",
      "anim.perspectiveFlight.fromPose": "Pose inicial",
      "anim.perspectiveFlight.toPose": "Pose final",
      "anim.perspectiveFlight.offsetXY": "Deslocamento 2D",
      "anim.perspectiveFlight.z": "Profundidade (Z)",
      "anim.perspectiveFlight.rotateX": "Rotação X",
      "anim.perspectiveFlight.rotateY": "Rotação Y",
      "anim.perspectiveFlight.rotateZ": "Rotação Z"
    }
  }
};

const easingField = p.select({
  label: msg("common.easing", "Easing"),
  default: "ease-out",
  options: [
    { value: "linear", label: msg("common.easing.linear", "Linear") },
    { value: "ease-in", label: msg("common.easing.easeIn", "Ease in") },
    { value: "ease-out", label: msg("common.easing.easeOut", "Ease out") },
    { value: "ease-in-out", label: msg("common.easing.easeInOut", "Ease in-out") },
  ],
});

const halfSecond = { ticks: "1", timeBase: { numerator: 1, denominator: 2 } } as const;

const oneSecond = { ticks: "1", timeBase: { numerator: 1, denominator: 1 } } as const;

const edgeTiming = (edge: "start" | "end", duration: { readonly ticks: string; readonly timeBase: { readonly numerator: number; readonly denominator: number } } = halfSecond) =>
  ({ edge, duration, controlDuration: duration }) as const;

export default defineProcess({
  title: msg("anim.perspectiveFlight.title", "Perspective Fly-In"),
  localization,
  timing: edgeTiming("start", oneSecond),
  props: {
      perspective: p.number({ label: msg("anim.perspectiveFlight.perspective", "Perspective"), default: 1200, min: 100, max: 8000, step: 10, unit: "px" }),
      origin: p.vec2({ label: msg("anim.perspectiveFlight.origin", "Vanishing point"), default: [50, 50], prefixes: ["X", "Y"], min: 0, max: 100, step: 1, unit: "%" }),
      easing: easingField,
      from: p.group({
        label: msg("anim.perspectiveFlight.fromPose", "Start pose"),
        fields: {
          offset: p.vec2({ label: msg("anim.perspectiveFlight.offsetXY", "2D offset"), default: [-160, 60], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
          z: p.number({ label: msg("anim.perspectiveFlight.z", "Depth (Z)"), default: -900, min: -4096, max: 4096, step: 10, unit: "px" }),
          rotateX: p.number({ label: msg("anim.perspectiveFlight.rotateX", "Rotate X"), default: -15, min: -360, max: 360, step: 1, unit: "°" }),
          rotateY: p.number({ label: msg("anim.perspectiveFlight.rotateY", "Rotate Y"), default: 65, min: -360, max: 360, step: 1, unit: "°" }),
          rotateZ: p.number({ label: msg("anim.perspectiveFlight.rotateZ", "Rotate Z"), default: -12, min: -360, max: 360, step: 1, unit: "°" }),
          scale: p.number({ label: msg("common.scale", "Scale"), default: 100, min: 0, max: 400, step: 1, unit: "%" }),
        },
      }),
      to: p.group({
        label: msg("anim.perspectiveFlight.toPose", "End pose"),
        collapsed: true,
        fields: {
          offset: p.vec2({ label: msg("anim.perspectiveFlight.offsetXY", "2D offset"), default: [0, 0], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
          z: p.number({ label: msg("anim.perspectiveFlight.z", "Depth (Z)"), default: 0, min: -4096, max: 4096, step: 10, unit: "px" }),
          rotateX: p.number({ label: msg("anim.perspectiveFlight.rotateX", "Rotate X"), default: 0, min: -360, max: 360, step: 1, unit: "°" }),
          rotateY: p.number({ label: msg("anim.perspectiveFlight.rotateY", "Rotate Y"), default: 0, min: -360, max: 360, step: 1, unit: "°" }),
          rotateZ: p.number({ label: msg("anim.perspectiveFlight.rotateZ", "Rotate Z"), default: 0, min: -360, max: 360, step: 1, unit: "°" }),
          scale: p.number({ label: msg("common.scale", "Scale"), default: 100, min: 0, max: 400, step: 1, unit: "%" }),
        },
      }),
    },
  render: ({ props, controlDuration }) => ({
      controls: ["control"],
      spatial: {
        builtinEvaluator: "spatial-perspective-flight",
        data: { ...props, controlDuration },
      },
    }),
});
