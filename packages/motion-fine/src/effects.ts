import {
  definePictureReconstruction,
  defineProcess,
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
struct Params {
  u_cellSize: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  if (u.u_cellSize <= 1.0) { return textureSampleLevel(u_signal, samp, in.uv, 0.0); }
  let cells = max(vec2<f32>(1.0), b.u_region.zw / u.u_cellSize);
  let snapped = (floor(in.uv * cells) + vec2<f32>(0.5)) / cells;
  return textureSampleLevel(u_signal, samp, clamp(snapped, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
}`;

/** Kernel separable Gaussian blur supporting both items and adjust layers. */
export const blurEffect = defineProcess({
  id: "blur",
  title: msg("effect.blur.title", "Gaussian Blur"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    radius: p.number({ label: msg("effect.blur.radius", "Blur radius"), default: 16, min: 0, max: 120, step: 0.5, unit: "px", slider: true, animatable: true }),
  },
  render: ({ props, animated }) => {
    const isAnimated = animated.has("radius");
    return {
      ...(isAnimated ? { controls: ["time"] } : {}),
      blur: {
        radius: props.radius,
        ...(isAnimated ? {
          radiusParam: "radius",
          animatedParams: animated.compilePictureParams(["radius"]),
        } : {}),
      },
    };
  },
});

/** RGB chromatic aberration split supporting both items and adjust layers. */
export const chromaticEffect = defineProcess({
  id: "chromatic",
  title: msg("effect.chromatic.title", "Chromatic Aberration"),
  scopes: ["item", "adjust"],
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

/** Mosaic / pixelation supporting both items and adjust layers. */
export const pixelateEffect = defineProcess({
  id: "pixelate",
  title: msg("effect.pixelate.title", "Pixelate"),
  scopes: ["item", "adjust"],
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

/** Temporal echo / motion trail effect supporting both items and adjust layers. */
export const echoEffect = defineProcess({
  id: "echo",
  title: msg("effect.echo.title", "Echo Trail"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    samples: p.number({ label: msg("effect.echo.samples", "Echo samples"), default: 5, min: 2, max: 32, step: 1, slider: true }),
    spanFrames: p.number({ label: msg("effect.echo.spanFrames", "Trail span"), default: 6, min: 0.25, max: 30, step: 0.25, unit: "f", slider: true }),
    decay: p.number({ label: msg("effect.echo.decay", "Decay"), default: 0.75, min: 0.05, max: 1, step: 0.05, slider: true }),
    anchor: p.select({
      label: msg("effect.echo.anchor", "Anchor"),
      default: "trailing",
      options: [
        { value: "trailing", label: msg("effect.echo.anchor.trailing", "Trailing") },
        { value: "centered", label: msg("effect.echo.anchor.centered", "Centered") },
        { value: "leading", label: msg("effect.echo.anchor.leading", "Leading") },
      ],
    }),
    mode: p.select({
      label: msg("effect.echo.mode", "Combine"),
      default: "average",
      options: [
        { value: "average", label: msg("effect.echo.mode.average", "Average") },
        { value: "max", label: msg("effect.echo.mode.max", "Lighten Max") },
      ],
    }),
  },
  render: ({ props }) => ({
    temporal: {
      semantics: "echo",
      samples: Math.max(2, Math.min(32, Math.round(props.samples))),
      shutter: Math.max(0.1, props.spanFrames),
      anchor: props.anchor,
      decay: Math.max(0.01, Math.min(1, props.decay)),
      mode: props.mode,
    },
  }),
});

export const nearestReconstruction = definePictureReconstruction({
  id: "nearest",
  kind: "nearest",
});

export const frameBlendReconstruction = definePictureReconstruction({
  id: "frame-blend",
  kind: "frame-blend",
});

export const effectEntries = [
  blurEffect,
  chromaticEffect,
  pixelateEffect,
  echoEffect,
  nearestReconstruction,
  frameBlendReconstruction,
] as const;
