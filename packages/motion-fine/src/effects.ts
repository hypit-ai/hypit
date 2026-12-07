import { defineAdjust, p } from "@hypit/nle/sdk";

const blurXFragment = `
uniform sampler2D u_signal;
uniform float u_blur;
void main() {
  if (u_blur <= 0.01) { fragColor = texture(u_signal, v_uv); return; }
  float stepX = (u_blur * 0.5) / u_region.z;
  float weights[5] = float[](0.22702703, 0.19459459, 0.12162162, 0.05405405, 0.01621622);
  vec4 acc = texture(u_signal, v_uv) * weights[0];
  for (int i = 1; i < 5; i++) {
    float off = stepX * float(i);
    vec4 s1 = texture(u_signal, vec2(clamp(v_uv.x + off, 0.0, 1.0), v_uv.y));
    vec4 s2 = texture(u_signal, vec2(clamp(v_uv.x - off, 0.0, 1.0), v_uv.y));
    acc += (s1 + s2) * weights[i];
  }
  fragColor = acc;
}`;

const blurYFragment = `
uniform sampler2D u_blurX;
uniform float u_blur;
void main() {
  if (u_blur <= 0.01) { fragColor = texture(u_blurX, v_uv); return; }
  float stepY = (u_blur * 0.5) / u_region.w;
  float weights[5] = float[](0.22702703, 0.19459459, 0.12162162, 0.05405405, 0.01621622);
  vec4 acc = texture(u_blurX, v_uv) * weights[0];
  for (int i = 1; i < 5; i++) {
    float off = stepY * float(i);
    vec4 s1 = texture(u_blurX, vec2(v_uv.x, clamp(v_uv.y + off, 0.0, 1.0)));
    vec4 s2 = texture(u_blurX, vec2(v_uv.x, clamp(v_uv.y - off, 0.0, 1.0)));
    acc += (s1 + s2) * weights[i];
  }
  fragColor = acc;
}`;

const chromaticFragment = `
uniform sampler2D u_signal;
uniform vec2 u_shift;
uniform float u_intensity;
void main() {
  vec4 center = texture(u_signal, v_uv);
  if (u_intensity <= 0.001) { fragColor = center; return; }
  vec2 delta = u_shift / max(u_region.zw, vec2(1.0));
  vec4 rSample = texture(u_signal, clamp(v_uv + delta, 0.0, 1.0));
  vec4 bSample = texture(u_signal, clamp(v_uv - delta, 0.0, 1.0));
  vec4 split = vec4(rSample.r, center.g, bSample.b, max(center.a, max(rSample.a, bSample.a)));
  fragColor = mix(center, split, clamp(u_intensity, 0.0, 1.0));
}`;

const pixelateFragment = `
uniform sampler2D u_signal;
uniform float u_cellSize;
void main() {
  if (u_cellSize <= 1.0) { fragColor = texture(u_signal, v_uv); return; }
  vec2 cells = max(vec2(1.0), u_region.zw / u_cellSize);
  vec2 snapped = (floor(v_uv * cells) + 0.5) / cells;
  fragColor = texture(u_signal, clamp(snapped, 0.0, 1.0));
}`;

/** Pure adjust effect (no onItem / never Present): 2-pass Gaussian blur across lower tracks. */
export const blurEffect = defineAdjust({
  id: "blur",
  title: "高斯模糊",
  role: "effect",
  subcategory: "blur",
  onItem: false,
  processTiming: false,
  duration: 3,
  props: {
    radius: p.number({ label: "模糊半径", default: 16, min: 0, max: 120, step: 0.5, unit: "px", slider: true }),
  },
  render: ({ props }) => ({
    shader: {
      passes: [
        { id: "blurX", fragment: blurXFragment, inputs: { u_signal: "signal" } },
        { id: "blurY", fragment: blurYFragment, inputs: { u_blurX: "blurX" } },
      ],
      uniforms: { u_blur: props.radius },
    },
  }),
});

/** Pure adjust effect (no onItem / never Present): RGB chromatic aberration split. */
export const chromaticEffect = defineAdjust({
  id: "chromatic",
  title: "色差故障",
  role: "effect",
  subcategory: "stylize",
  onItem: false,
  processTiming: false,
  duration: 3,
  props: {
    offset: p.number({ label: "分离距离", default: 8, min: 0, max: 80, step: 0.5, unit: "px", slider: true }),
    angle: p.number({ label: "方向角度", default: 0, min: -180, max: 180, step: 1, unit: "°", slider: true }),
    intensity: p.number({ label: "强度", default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true }),
  },
  render: ({ props }) => {
    const rad = (props.angle * Math.PI) / 180;
    return {
      shader: {
        passes: [{ id: "chromatic", fragment: chromaticFragment, inputs: { u_signal: "signal" } }],
        uniforms: {
          u_shift: [Math.cos(rad) * props.offset, Math.sin(rad) * props.offset],
          u_intensity: props.intensity / 100,
        },
      },
    };
  },
});

/** Pure adjust effect (no onItem / never Present): mosaic / pixelation. */
export const pixelateEffect = defineAdjust({
  id: "pixelate",
  title: "像素马赛克",
  role: "effect",
  subcategory: "stylize",
  onItem: false,
  processTiming: false,
  duration: 3,
  props: {
    cellSize: p.number({ label: "块大小", default: 16, min: 1, max: 128, step: 1, unit: "px", slider: true }),
  },
  render: ({ props }) => ({
    shader: {
      passes: [{ id: "pixelate", fragment: pixelateFragment, inputs: { u_signal: "signal" } }],
      uniforms: { u_cellSize: props.cellSize },
    },
  }),
});

export const effectEntries = [blurEffect, chromaticEffect, pixelateEffect] as const;
