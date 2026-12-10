import {
  PICTURE_GAUSSIAN_BLUR,
  defineProcess,
  gaussianBlurDownsampleScale,
  msg,
  p,
} from "@hypit/nle/sdk";

function hexRgb(hex: string): readonly [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16) / 255,
    Number.parseInt(hex.slice(3, 5), 16) / 255,
    Number.parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

const roundingFragment = `
uniform sampler2D u_signal;
uniform float u_radius;
void main() {
  vec2 pos = u_region.xy + v_uv * u_region.zw;
  vec2 halfSize = u_reference.zw * 0.5;
  vec2 center = u_reference.xy + halfSize;
  float r = clamp(u_radius, 0.0, min(halfSize.x, halfSize.y));
  vec2 q = abs(pos - center) - (halfSize - vec2(r));
  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
  float px = max(u_region.z / u_resolution.x, u_region.w / u_resolution.y);
  float mask = 1.0 - smoothstep(-0.5 * px, 0.5 * px, d);
  fragColor = texture(u_signal, v_uv) * mask;
}`;

const borderFragment = `
uniform sampler2D u_signal;
uniform vec3 u_color;
uniform float u_width;
void main() {
  vec4 base = texture(u_signal, v_uv);
  if (u_width <= 0.0) { fragColor = base; return; }
  vec2 pos = u_region.xy + v_uv * u_region.zw;
  vec2 rel = pos - u_reference.xy;
  float inRef = step(0.0, rel.x) * step(0.0, rel.y) * step(rel.x, u_reference.z) * step(rel.y, u_reference.w);
  float edgeDist = min(min(rel.x, u_reference.z - rel.x), min(rel.y, u_reference.w - rel.y));
  float px = max(u_region.z / u_resolution.x, u_region.w / u_resolution.y);
  float borderAlpha = inRef * (1.0 - smoothstep(u_width - 0.5 * px, u_width + 0.5 * px, edgeDist));
  vec4 border = vec4(u_color * borderAlpha, borderAlpha);
  fragColor = border + base * (1.0 - borderAlpha);
}`;

const shadowBlurXFragment = `
uniform sampler2D u_signal;
uniform float u_blur;
void main() {
  if (u_blur <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) { fragColor = vec4(0.0, 0.0, 0.0, texture(u_signal, v_uv).a); return; }
  float sigma = max(u_blur * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio}, ${PICTURE_GAUSSIAN_BLUR.minSigma});
  float maxRadius = sigma * ${PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier}.0;
  int taps = clamp(int(ceil(maxRadius * max(u_density, ${PICTURE_GAUSSIAN_BLUR.minDensity}))), 1, ${PICTURE_GAUSSIAN_BLUR.maxTaps});
  float stepPx = maxRadius / float(taps);
  float invSigma2 = 1.0 / (sigma * sigma);
  float acc = texture(u_signal, v_uv).a;
  float wSum = 1.0;
  for (int i = 1; i <= ${PICTURE_GAUSSIAN_BLUR.maxTaps}; i++) {
    if (i > taps) break;
    float d = stepPx * float(i);
    float w = exp(-0.5 * (d * d) * invSigma2);
    float off = d / max(u_region.z, 1.0);
    float a1 = (v_uv.x + off <= 1.0) ? texture(u_signal, vec2(v_uv.x + off, v_uv.y)).a : 0.0;
    float a2 = (v_uv.x - off >= 0.0) ? texture(u_signal, vec2(v_uv.x - off, v_uv.y)).a : 0.0;
    acc += (a1 + a2) * w;
    wSum += 2.0 * w;
  }
  fragColor = vec4(0.0, 0.0, 0.0, acc / wSum);
}`;

const shadowBlurYFragment = `
uniform sampler2D u_blurX;
uniform float u_blur;
void main() {
  if (u_blur <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) { fragColor = texture(u_blurX, v_uv); return; }
  float sigma = max(u_blur * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio}, ${PICTURE_GAUSSIAN_BLUR.minSigma});
  float maxRadius = sigma * ${PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier}.0;
  int taps = clamp(int(ceil(maxRadius * max(u_density, ${PICTURE_GAUSSIAN_BLUR.minDensity}))), 1, ${PICTURE_GAUSSIAN_BLUR.maxTaps});
  float stepPx = maxRadius / float(taps);
  float invSigma2 = 1.0 / (sigma * sigma);
  float acc = texture(u_blurX, v_uv).a;
  float wSum = 1.0;
  for (int i = 1; i <= ${PICTURE_GAUSSIAN_BLUR.maxTaps}; i++) {
    if (i > taps) break;
    float d = stepPx * float(i);
    float w = exp(-0.5 * (d * d) * invSigma2);
    float off = d / max(u_region.w, 1.0);
    float a1 = (v_uv.y + off <= 1.0) ? texture(u_blurX, vec2(v_uv.x, v_uv.y + off)).a : 0.0;
    float a2 = (v_uv.y - off >= 0.0) ? texture(u_blurX, vec2(v_uv.x, v_uv.y - off)).a : 0.0;
    acc += (a1 + a2) * w;
    wSum += 2.0 * w;
  }
  fragColor = vec4(0.0, 0.0, 0.0, acc / wSum);
}`;

const shadowCompositeFragment = `
uniform sampler2D u_signal;
uniform sampler2D u_blurY;
uniform vec3 u_color;
uniform float u_opacity;
uniform vec2 u_offset;
void main() {
  vec4 src = texture(u_signal, v_uv);
  vec2 uv = v_uv - u_offset / u_region.zw;
  float sa = (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) ? texture(u_blurY, uv).a * u_opacity : 0.0;
  vec4 shadow = vec4(u_color * sa, sa);
  fragColor = src + shadow * (1.0 - src.a);
}`;

export const roundingStyle = defineProcess({
  id: "rounding",
  title: msg("style.rounding.title", "Rounded Corners"),
  processTiming: false,
  props: {
    radius: p.number({ label: msg("style.rounding.radius", "Radius"), default: 24, min: 0, max: 2048, step: 1, unit: "px", slider: true, animatable: true }),
  },
  render: ({ props, animated }) => {
    const isAnimated = animated.has("radius");
    return {
      ...(isAnimated ? { controls: ["time"] } : {}),
      shader: {
        passes: [{ id: "round", fragment: roundingFragment, inputs: { u_signal: "signal" } }],
        uniforms: { u_radius: props.radius },
        ...(isAnimated ? {
          animatedParams: animated.compilePictureParams(["radius"]),
          uniformBindings: { u_radius: "radius" },
        } : {}),
        spatial: { clip: "reference" },
      },
    };
  },
});

export const borderStyle = defineProcess({
  id: "border",
  title: msg("style.border.title", "Border"),
  processTiming: false,
  props: {
    color: p.color({ label: msg("common.color", "Color"), default: "#ffffff", animatable: true }),
    width: p.number({ label: msg("common.width", "Width"), default: 4, min: 0, max: 128, step: 0.5, unit: "px", slider: true, animatable: true }),
  },
  render: ({ props, animated }) => {
    const bindings: Record<string, string | { readonly param: string; readonly colorFormat: "rgb" }> = {};
    if (animated.has("color")) bindings.u_color = { param: "color", colorFormat: "rgb" };
    if (animated.has("width")) bindings.u_width = "width";
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        passes: [{ id: "border", fragment: borderFragment, inputs: { u_signal: "signal" } }],
        uniforms: { u_color: hexRgb(props.color), u_width: props.width },
        ...(animated.any ? {
          animatedParams: animated.compilePictureParams(),
          uniformBindings: bindings,
        } : {}),
        spatial: { includeReference: true },
      },
    };
  },
});

export const shadowStyle = defineProcess({
  id: "shadow",
  title: msg("style.shadow.title", "Drop Shadow"),
  processTiming: false,
  props: {
    color: p.color({ label: msg("common.color", "Color"), default: "#000000", animatable: true }),
    opacity: p.number({ label: msg("common.opacity", "Opacity"), default: 75, min: 0, max: 100, step: 1, unit: "%", slider: true, animatable: true }),
    offset: p.vec2({ label: msg("common.offset", "Offset"), default: [0, 18], prefixes: ["X", "Y"], min: -512, max: 512, step: 1, unit: "px", animatable: true }),
    blur: p.number({ label: msg("common.blur", "Blur"), default: 34, min: 0, max: 256, step: 1, unit: "px", slider: true, animatable: true }),
  },
  render: ({ props, animated }) => {
    const [x, y] = props.offset;
    const blur = props.blur;
    const maxBlur = animated.numberBounds("blur", blur).max;
    const [xBounds, yBounds] = animated.vec2Bounds("offset", props.offset);
    const outset = {
      left: Math.max(0, 3 * maxBlur - xBounds.min),
      right: Math.max(0, 3 * maxBlur + xBounds.max),
      top: Math.max(0, 3 * maxBlur - yBounds.min),
      bottom: Math.max(0, 3 * maxBlur + yBounds.max),
    };
    const blurScale = gaussianBlurDownsampleScale(maxBlur);
    const bindings: Record<string, string | { readonly param: string; readonly scale?: number; readonly colorFormat?: "rgb" }> = {};
    if (animated.has("color")) bindings.u_color = { param: "color", colorFormat: "rgb" };
    if (animated.has("opacity")) bindings.u_opacity = { param: "opacity", scale: 0.01 };
    if (animated.has("blur")) bindings.u_blur = "blur";
    if (animated.has("offset")) bindings.u_offset = "offset";
    const splitOffset = animated.has("offset.0") || animated.has("offset.1");
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        passes: [
          { id: "blurX", fragment: shadowBlurXFragment, inputs: { u_signal: "signal" }, outset, ...(blurScale < 1 ? { scale: blurScale } : {}) },
          { id: "blurY", fragment: shadowBlurYFragment, inputs: { u_blurX: "blurX" }, ...(blurScale < 1 ? { scale: blurScale } : {}) },
          { id: "composite", fragment: shadowCompositeFragment, inputs: { u_signal: "signal", u_blurY: "blurY" } },
        ],
        uniforms: {
          u_color: hexRgb(props.color),
          u_opacity: props.opacity / 100,
          u_offset: [x, y],
          u_blur: blur,
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        ...(splitOffset ? {
          evaluate: `return (frame) => ({
            uniforms: {
              u_offset: [
                context.param("offset.0", frame, data.offset[0]),
                context.param("offset.1", frame, data.offset[1]),
              ],
            },
          });`,
          data: { offset: [x, y] },
        } : {}),
      },
    };
  },
});

export const styleEntries = [roundingStyle, borderStyle, shadowStyle] as const;
