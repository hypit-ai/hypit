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
      "effect.motionTile.title": "动态平铺",
      "effect.motionTile.tileWidth": "平铺宽度",
      "effect.motionTile.tileHeight": "平铺高度",
      "effect.motionTile.offsetX": "水平偏移",
      "effect.motionTile.offsetY": "垂直偏移",
      "effect.motionTile.edgeMode": "边缘模式",
      "effect.motionTile.edgeMode.mirror": "镜像重复",
      "effect.motionTile.edgeMode.repeat": "直接重复",
      "effect.motionTile.edgeMode.clamp": "边缘拉伸",
      "effect.motionTile.edgeMode.transparent": "透明边界"
    },
    "zh-TW": {
      "effect.motionTile.title": "動態平鋪",
      "effect.motionTile.tileWidth": "平鋪寬度",
      "effect.motionTile.tileHeight": "平鋪高度",
      "effect.motionTile.offsetX": "水平偏移",
      "effect.motionTile.offsetY": "垂直偏移",
      "effect.motionTile.edgeMode": "邊緣模式",
      "effect.motionTile.edgeMode.mirror": "鏡像重複",
      "effect.motionTile.edgeMode.repeat": "直接重複",
      "effect.motionTile.edgeMode.clamp": "邊緣拉伸",
      "effect.motionTile.edgeMode.transparent": "透明邊界"
    },
    "en": {
      "effect.motionTile.title": "Motion Tile",
      "effect.motionTile.tileWidth": "Tile width",
      "effect.motionTile.tileHeight": "Tile height",
      "effect.motionTile.offsetX": "Offset X",
      "effect.motionTile.offsetY": "Offset Y",
      "effect.motionTile.edgeMode": "Edge mode",
      "effect.motionTile.edgeMode.mirror": "Mirror",
      "effect.motionTile.edgeMode.repeat": "Repeat",
      "effect.motionTile.edgeMode.clamp": "Clamp",
      "effect.motionTile.edgeMode.transparent": "Transparent"
    },
    "ja": {
      "effect.motionTile.title": "モーションタイル",
      "effect.motionTile.tileWidth": "タイル幅",
      "effect.motionTile.tileHeight": "タイル高さ",
      "effect.motionTile.offsetX": "水平オフセット",
      "effect.motionTile.offsetY": "垂直オフセット",
      "effect.motionTile.edgeMode": "エッジモード",
      "effect.motionTile.edgeMode.mirror": "ミラー繰り返し",
      "effect.motionTile.edgeMode.repeat": "直接繰り返し",
      "effect.motionTile.edgeMode.clamp": "エッジ引き伸ばし",
      "effect.motionTile.edgeMode.transparent": "透明境界"
    },
    "ko": {
      "effect.motionTile.title": "모션 타일",
      "effect.motionTile.tileWidth": "타일 너비",
      "effect.motionTile.tileHeight": "타일 높이",
      "effect.motionTile.offsetX": "가로 오프셋",
      "effect.motionTile.offsetY": "세로 오프셋",
      "effect.motionTile.edgeMode": "가장자리 모드",
      "effect.motionTile.edgeMode.mirror": "미러 반복",
      "effect.motionTile.edgeMode.repeat": "직접 반복",
      "effect.motionTile.edgeMode.clamp": "가장자리 늘리기",
      "effect.motionTile.edgeMode.transparent": "투명 경계"
    },
    "es": {
      "effect.motionTile.title": "Mosaico en movimiento",
      "effect.motionTile.tileWidth": "Ancho de mosaico",
      "effect.motionTile.tileHeight": "Alto de mosaico",
      "effect.motionTile.offsetX": "Desplazamiento X",
      "effect.motionTile.offsetY": "Desplazamiento Y",
      "effect.motionTile.edgeMode": "Modo de borde",
      "effect.motionTile.edgeMode.mirror": "Reflejar",
      "effect.motionTile.edgeMode.repeat": "Repetir",
      "effect.motionTile.edgeMode.clamp": "Extender borde",
      "effect.motionTile.edgeMode.transparent": "Transparente"
    },
    "fr": {
      "effect.motionTile.title": "Mosaïque animée",
      "effect.motionTile.tileWidth": "Largeur de tuile",
      "effect.motionTile.tileHeight": "Hauteur de tuile",
      "effect.motionTile.offsetX": "Décalage X",
      "effect.motionTile.offsetY": "Décalage Y",
      "effect.motionTile.edgeMode": "Mode de bord",
      "effect.motionTile.edgeMode.mirror": "Miroir",
      "effect.motionTile.edgeMode.repeat": "Répéter",
      "effect.motionTile.edgeMode.clamp": "Étirer les bords",
      "effect.motionTile.edgeMode.transparent": "Transparent"
    },
    "de": {
      "effect.motionTile.title": "Bewegungskachel",
      "effect.motionTile.tileWidth": "Kachelbreite",
      "effect.motionTile.tileHeight": "Kachelhöhe",
      "effect.motionTile.offsetX": "Versatz X",
      "effect.motionTile.offsetY": "Versatz Y",
      "effect.motionTile.edgeMode": "Kantenmodus",
      "effect.motionTile.edgeMode.mirror": "Spiegeln",
      "effect.motionTile.edgeMode.repeat": "Wiederholen",
      "effect.motionTile.edgeMode.clamp": "Kante strecken",
      "effect.motionTile.edgeMode.transparent": "Transparent"
    },
    "pt": {
      "effect.motionTile.title": "Mosaico em movimento",
      "effect.motionTile.tileWidth": "Largura do bloco",
      "effect.motionTile.tileHeight": "Altura do bloco",
      "effect.motionTile.offsetX": "Deslocamento X",
      "effect.motionTile.offsetY": "Deslocamento Y",
      "effect.motionTile.edgeMode": "Modo de borda",
      "effect.motionTile.edgeMode.mirror": "Espelhar",
      "effect.motionTile.edgeMode.repeat": "Repetir",
      "effect.motionTile.edgeMode.clamp": "Estender borda",
      "effect.motionTile.edgeMode.transparent": "Transparente"
    }
  }
};

const motionTileFragment = `
struct Params {
  u_scale: vec2<f32>,
  u_offset: vec2<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let tileSize = max(u.u_scale, vec2<f32>(0.05));
  let uv = (in.uv - vec2<f32>(0.5)) / tileSize + vec2<f32>(0.5) - u.u_offset;
  let lod = clamp(log2(max(1.0, max(1.0 / tileSize.x, 1.0 / tileSize.y))), 0.0, 6.0);
  return sample_u_signal(uv, lod);
}`;

export default defineProcess({
  title: msg("effect.motionTile.title", "Motion Tile"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      tileWidth: p.number({ label: msg("effect.motionTile.tileWidth", "Tile width"), default: 100, min: 10, max: 200, step: 1, unit: "%", slider: true, animatable: true }),
      tileHeight: p.number({ label: msg("effect.motionTile.tileHeight", "Tile height"), default: 100, min: 10, max: 200, step: 1, unit: "%", slider: true, animatable: true }),
      offsetX: p.number({ label: msg("effect.motionTile.offsetX", "Offset X"), default: 0, min: -200, max: 200, step: 1, unit: "%", slider: true, animatable: true }),
      offsetY: p.number({ label: msg("effect.motionTile.offsetY", "Offset Y"), default: 0, min: -200, max: 200, step: 1, unit: "%", slider: true, animatable: true }),
      edgeMode: p.select({
        label: msg("effect.motionTile.edgeMode", "Edge mode"),
        default: "mirror-repeat",
        options: [
          { value: "mirror-repeat", label: msg("effect.motionTile.edgeMode.mirror", "Mirror") },
          { value: "repeat", label: msg("effect.motionTile.edgeMode.repeat", "Repeat") },
          { value: "clamp-to-edge", label: msg("effect.motionTile.edgeMode.clamp", "Clamp") },
          { value: "transparent-border", label: msg("effect.motionTile.edgeMode.transparent", "Transparent") },
        ],
      }),
    },
  render: ({ props, animated }) => {
      const animW = animated.has("tileWidth");
      const animH = animated.has("tileHeight");
      const animX = animated.has("offsetX");
      const animY = animated.has("offsetY");
      const animScale = animW || animH;
      const animOffset = animX || animY;
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        shader: {
          spatial: { includeReference: true },
          passes: [{
            id: "motion-tile",
            fragment: motionTileFragment,
            inputs: { u_signal: "signal" },
            samplers: { u_signal: { addressMode: props.edgeMode, filter: "mipmap-linear" } },
          }],
          uniforms: {
            u_scale: [props.tileWidth / 100, props.tileHeight / 100],
            u_offset: [props.offsetX / 100, props.offsetY / 100],
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(animScale || animOffset ? {
            uniformBindings: {
              ...(animScale ? {
                u_scale: {
                  kind: "vec" as const,
                  components: [
                    animW ? { param: "tileWidth", fallback: props.tileWidth, scale: 0.01, min: 0.05 } : Math.max(0.05, props.tileWidth / 100),
                    animH ? { param: "tileHeight", fallback: props.tileHeight, scale: 0.01, min: 0.05 } : Math.max(0.05, props.tileHeight / 100),
                  ],
                },
              } : {}),
              ...(animOffset ? {
                u_offset: {
                  kind: "vec" as const,
                  components: [
                    animX ? { param: "offsetX", fallback: props.offsetX, scale: 0.01 } : props.offsetX / 100,
                    animY ? { param: "offsetY", fallback: props.offsetY, scale: 0.01 } : props.offsetY / 100,
                  ],
                },
              } : {}),
            },
          } : {}),
        },
      };
    },
});
