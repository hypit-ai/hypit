import {
  defineAdjust,
  gaussianBlurDownsampleScale,
  msg,
  p,
} from "@hypit/nle/sdk";

const chromaticFragment = `
struct Params {
  u_shift: vec2<f32>,
  u_intensity: f32,
};
@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let center = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  if (u.u_intensity <= 0.001) { return center; }
  let delta = u.u_shift / max(b.u_region.zw, vec2<f32>(1.0));
  let rSample = textureSampleLevel(u_signal, samp, clamp(in.uv + delta, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  let bSample = textureSampleLevel(u_signal, samp, clamp(in.uv - delta, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  let split = vec4<f32>(rSample.r, center.g, bSample.b, max(center.a, max(rSample.a, bSample.a)));
  return mix(center, split, clamp(u.u_intensity, 0.0, 1.0));
}`;

const pixelateFragment = `
struct Params { u_cellSize: f32, };
@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  if (u.u_cellSize <= 1.0) { return textureSampleLevel(u_signal, samp, in.uv, 0.0); }
  let cells = max(vec2<f32>(1.0), b.u_region.zw / u.u_cellSize);
  let snapped = (floor(in.uv * cells) + 0.5) / cells;
  return textureSampleLevel(u_signal, samp, clamp(snapped, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
}`;

/** Pure adjust effect (no onItem / never Present): 2-pass Gaussian blur across lower tracks. */
export const blurEffect = defineAdjust({
  id: "blur",
  title: msg("effect.blur.title", "Gaussian Blur"),
  role: "effect",
  onItem: false,
  processTiming: false,
  duration: 3,
  props: {
    radius: p.number({ label: msg("effect.blur.radius", "Blur radius"), default: 16, min: 0, max: 120, step: 0.5, unit: "px", slider: true, animatable: true }),
  },
  render: ({ props, animated }) => {
    const maxRadius = animated.numberBounds("radius", props.radius).max;
    const blurScale = gaussianBlurDownsampleScale(maxRadius);
    const isAnimated = animated.has("radius");
    return {
      ...(isAnimated ? { controls: ["time"] } : {}),
      gaussianBlur: {
        radius: props.radius,
        channel: "rgba",
        edgeMode: "clamp",
        ...(blurScale < 1 ? { scale: blurScale } : {}),
        ...(isAnimated ? {
          radiusParam: "radius",
          animatedParams: animated.compilePictureParams(["radius"]),
        } : {}),
      },
    };
  },
});

/** Pure adjust effect (no onItem / never Present): RGB chromatic aberration split. */
export const chromaticEffect = defineAdjust({
  id: "chromatic",
  title: msg("effect.chromatic.title", "Chromatic Aberration"),
  role: "effect",
  onItem: false,
  processTiming: false,
  duration: 3,
  props: {
    offset: p.number({ label: msg("effect.chromatic.offset", "Split distance"), default: 8, min: 0, max: 80, step: 0.5, unit: "px", slider: true, animatable: true }),
    angle: p.number({ label: msg("effect.chromatic.angle", "Angle"), default: 0, min: -180, max: 180, step: 1, unit: "°", slider: true, animatable: true }),
    intensity: p.number({ label: msg("effect.chromatic.intensity", "Intensity"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
  },
  render: ({ props, animated }) => {
    const rad = (props.angle * Math.PI) / 180;
    const animShift = animated.has("offset") || animated.has("angle");
    const animIntensity = animated.has("intensity");
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        passes: [{ id: "chromatic", fragment: chromaticFragment, inputs: { u_signal: "signal" } }],
        uniforms: {
          u_shift: [Math.cos(rad) * props.offset, Math.sin(rad) * props.offset],
          u_intensity: props.intensity / 100,
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(animIntensity ? { uniformBindings: { u_intensity: { param: "intensity", scale: 0.01 } } } : {}),
        ...(animShift ? {
          evaluate: `return (frame) => {
            const off = Math.max(0, Math.min(80, context.param("offset", frame, data.offset)));
            const rad = (context.param("angle", frame, data.angle) * Math.PI) / 180;
            return { uniforms: { u_shift: [Math.cos(rad) * off, Math.sin(rad) * off] } };
          };`,
          data: { offset: props.offset, angle: props.angle },
        } : {}),
      },
    };
  },
});

/** Pure adjust effect (no onItem / never Present): mosaic / pixelation. */
export const pixelateEffect = defineAdjust({
  id: "pixelate",
  title: msg("effect.pixelate.title", "Pixelate"),
  role: "effect",
  onItem: false,
  processTiming: false,
  duration: 3,
  props: {
    cellSize: p.number({ label: msg("effect.pixelate.cellSize", "Block size"), default: 16, min: 1, max: 128, step: 1, unit: "px", slider: true, animatable: true }),
  },
  render: ({ props, animated }) => {
    const isAnimated = animated.has("cellSize");
    return {
      ...(isAnimated ? { controls: ["time"] } : {}),
      shader: {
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

export const effectEntries = [blurEffect, chromaticEffect, pixelateEffect] as const;
