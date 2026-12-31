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
      "effect.pixelate.title": "像素马赛克",
      "effect.pixelate.cellSize": "块大小"
    },
    "zh-TW": {
      "effect.pixelate.title": "像素馬賽克",
      "effect.pixelate.cellSize": "格塊大小"
    },
    "en": {
      "effect.pixelate.title": "Pixelate",
      "effect.pixelate.cellSize": "Block size"
    },
    "ja": {
      "effect.pixelate.title": "モザイク",
      "effect.pixelate.cellSize": "ブロックサイズ"
    },
    "ko": {
      "effect.pixelate.title": "픽셀 모자이크",
      "effect.pixelate.cellSize": "블록 크기"
    },
    "es": {
      "effect.pixelate.title": "Mosaico de píxeles",
      "effect.pixelate.cellSize": "Tamaño de bloque"
    },
    "fr": {
      "effect.pixelate.title": "Mosaïque",
      "effect.pixelate.cellSize": "Taille des blocs"
    },
    "de": {
      "effect.pixelate.title": "Mosaik",
      "effect.pixelate.cellSize": "Blockgröße"
    },
    "pt": {
      "effect.pixelate.title": "Mosaico de pixels",
      "effect.pixelate.cellSize": "Tamanho do bloco"
    }
  }
};

const pixelateFragment = `
struct Params {
  u_cellSize: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  if (u.u_cellSize <= 1.0) { return textureSampleLevel(u_signal, samp, in.uv, 0.0); }
  let worldPos = b.u_region.xy + in.uv * b.u_region.zw;
  let snappedWorld = b.u_reference.xy + (floor((worldPos - b.u_reference.xy) / u.u_cellSize) + vec2<f32>(0.5)) * u.u_cellSize;
  let snapped = (snappedWorld - b.u_region.xy) / max(b.u_region.zw, vec2<f32>(1.0));
  return textureSampleLevel(u_signal, samp, clamp(snapped, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
}`;

export default defineProcess({
  title: msg("effect.pixelate.title", "Pixelate"),
  localization,
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
      cellSize: p.number({ label: msg("effect.pixelate.cellSize", "Block size"), default: 16, min: 1, max: 128, step: 1, unit: "px", slider: true, animatable: true }),
    },
  render: ({ props, animated }) => {
      const isAnimated = animated.has("cellSize");
      const maxCell = Math.max(1, Math.min(128, animated.numberBounds("cellSize", props.cellSize).max));
      const pad = maxCell > 1 ? Math.ceil(maxCell) : 0;
      return {
        ...(isAnimated ? { controls: ["time"] } : {}),
        shader: {
          inputMargin: { top: pad, right: pad, bottom: pad, left: pad },
          passes: [{ id: "pixelate", fragment: pixelateFragment, inputs: { u_signal: "signal" } }],
          uniforms: { u_cellSize: props.cellSize },
          ...(isAnimated ? {
            animatedParams: animated.compilePictureParams(["cellSize"]),
            uniformBindings: { u_cellSize: "cellSize" },
          } : {}),
        },
      };
    },
});
