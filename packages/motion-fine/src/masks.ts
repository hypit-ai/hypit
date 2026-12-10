import {
  PICTURE_GAUSSIAN_BLUR,
  defineProcess,
  gaussianBlurDownsampleScale,
  gaussianBlurSupportRadius,
  msg,
  p,
  type NleAnimatedPath,
  type NlePictureMediaInput,
} from "@hypit/nle/sdk";

const defaultRectPath: NleAnimatedPath = {
  closed: true,
  points: [
    { p: [0.15, 0.15] },
    { p: [0.85, 0.15] },
    { p: [0.85, 0.85] },
    { p: [0.15, 0.85] },
  ],
};

const ELLIPSE_RADIUS = 0.4;
const KAPPA = ELLIPSE_RADIUS * (4 * (Math.SQRT2 - 1)) / 3;
const defaultEllipsePath: NleAnimatedPath = {
  closed: true,
  points: [
    { p: [0.5, 0.1], in: [-KAPPA, 0], out: [KAPPA, 0] },
    { p: [0.9, 0.5], in: [0, -KAPPA], out: [0, KAPPA] },
    { p: [0.5, 0.9], in: [KAPPA, 0], out: [-KAPPA, 0] },
    { p: [0.1, 0.5], in: [0, KAPPA], out: [0, -KAPPA] },
  ],
};

export const vectorMaskProcess = defineProcess({
  id: "mask",
  title: msg("mask.title", "Vector Mask"),
  processTiming: false,
  props: {
    masks: p.list({
      label: msg("mask.paths", "Paths"),
      minItems: 1,
      default: [{ mode: "add", path: defaultRectPath, opacity: 100, invert: false }],
      item: {
        mode: p.select({
          label: msg("mask.mode", "Mode"),
          default: "add",
          display: "segments",
          options: [
            { value: "add", label: msg("mask.mode.add", "Add") },
            { value: "subtract", label: msg("mask.mode.subtract", "Subtract") },
            { value: "intersect", label: msg("mask.mode.intersect", "Intersect") },
          ],
        }),
        path: p.path({
          label: msg("mask.path", "Path"),
          default: defaultRectPath,
          animatable: true,
        }),
        opacity: p.number({
          label: msg("common.opacity", "Opacity"),
          default: 100,
          min: 0,
          max: 100,
          step: 1,
          unit: "%",
          slider: true,
          animatable: true,
        }),
        invert: p.boolean({
          label: msg("mask.invert", "Invert"),
          default: false,
        }),
      },
    }),
    feather: p.number({
      label: msg("mask.feather", "Feather"),
      default: 0,
      min: 0,
      max: 256,
      step: 1,
      unit: "px",
      slider: true,
      animatable: true,
    }),
    expansion: p.number({
      label: msg("mask.expansion", "Expansion"),
      default: 0,
      min: -256,
      max: 256,
      step: 1,
      unit: "px",
      slider: true,
      animatable: true,
    }),
    opacity: p.number({
      label: msg("common.opacity", "Opacity"),
      default: 100,
      min: 0,
      max: 100,
      step: 1,
      unit: "%",
      slider: true,
      animatable: true,
    }),
    invert: p.boolean({
      label: msg("mask.invert", "Invert"),
      default: false,
    }),
  },
  presets: [
    {
      id: "mask",
      title: msg("mask.preset.rect", "Rectangle Mask"),
      props: { masks: [{ mode: "add", path: defaultRectPath, opacity: 100, invert: false }] },
    },
    {
      id: "mask-ellipse",
      title: msg("mask.preset.ellipse", "Ellipse Mask"),
      props: { masks: [{ mode: "add", path: defaultEllipsePath, opacity: 100, invert: false }] },
    },
  ],
  render: ({ props, animated }) => {
    const shapes = props.masks.map(row => {
      const pathKey = `masks.${row.id}.path`;
      const opacityKey = `masks.${row.id}.opacity`;
      return {
        path: row.path,
        mode: row.mode,
        ...(animated.has(pathKey) ? { pathParam: pathKey } : {}),
        opacity: row.opacity / 100,
        ...(animated.has(opacityKey) ? { opacityParam: opacityKey, opacityScale: 0.01 } : {}),
        ...(row.invert ? { invert: true } : {}),
      };
    });
    const maxExpansion = animated.numberBounds("expansion", props.expansion).max;
    const maxFeather = animated.numberBounds("feather", props.feather).max;
    const pad = Math.max(0, maxExpansion) + gaussianBlurSupportRadius(maxFeather);
    const outset = pad > 0 ? { top: pad, right: pad, bottom: pad, left: pad } : undefined;
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      pathMask: {
        shapes,
        expansion: props.expansion,
        ...(animated.has("expansion") ? { expansionParam: "expansion" } : {}),
        feather: props.feather,
        ...(animated.has("feather") ? { featherParam: "feather" } : {}),
        opacity: props.opacity / 100,
        ...(animated.has("opacity") ? { opacityParam: "opacity", opacityScale: 0.01 } : {}),
        ...(props.invert ? { invert: true } : {}),
        ...(outset === undefined ? {} : { outset }),
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
      },
    };
  },
});

const mediaMatteDirectFragment = `
uniform sampler2D u_signal;
uniform sampler2D u_matte;
uniform float u_channel;
uniform float u_invert;
uniform float u_opacity;
void main() {
  vec4 content = texture(u_signal, v_uv);
  vec4 matte = texture(u_matte, v_uv);
  float m = matte.a;
  if (u_channel > 0.5) {
    vec3 rgb = matte.a > 1e-6 ? matte.rgb / matte.a : vec3(0.0);
    m = dot(rgb, vec3(0.2126, 0.7152, 0.0722)) * matte.a;
  }
  m = clamp(m * u_opacity, 0.0, 1.0);
  if (u_invert > 0.5) m = 1.0 - m;
  fragColor = content * m;
}`;

const mediaMatteBlurXFragment = `
uniform sampler2D u_matte;
uniform float u_channel;
uniform float u_feather;
float sampleMatte(vec2 uv) {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
  vec4 px = texture(u_matte, uv);
  if (u_channel > 0.5) {
    vec3 rgb = px.a > 1e-6 ? px.rgb / px.a : vec3(0.0);
    return dot(rgb, vec3(0.2126, 0.7152, 0.0722)) * px.a;
  }
  return px.a;
}
void main() {
  if (u_feather <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
    float a = sampleMatte(v_uv);
    fragColor = vec4(a, a, a, a);
    return;
  }
  float sigma = max(u_feather * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio}, ${PICTURE_GAUSSIAN_BLUR.minSigma});
  float maxRadius = sigma * ${PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier}.0;
  int taps = clamp(int(ceil(maxRadius * max(u_density, ${PICTURE_GAUSSIAN_BLUR.minDensity}))), 1, ${PICTURE_GAUSSIAN_BLUR.maxTaps});
  float stepPx = maxRadius / float(taps);
  float invSigma2 = 1.0 / (sigma * sigma);
  float acc = sampleMatte(v_uv);
  float wSum = 1.0;
  for (int i = 1; i <= ${PICTURE_GAUSSIAN_BLUR.maxTaps}; i++) {
    if (i > taps) break;
    float d = stepPx * float(i);
    float w = exp(-0.5 * (d * d) * invSigma2);
    float off = d / max(u_region.z, 1.0);
    acc += (sampleMatte(vec2(v_uv.x + off, v_uv.y)) + sampleMatte(vec2(v_uv.x - off, v_uv.y))) * w;
    wSum += 2.0 * w;
  }
  float a = clamp(acc / wSum, 0.0, 1.0);
  fragColor = vec4(a, a, a, a);
}`;

const mediaMatteBlurYFragment = `
uniform sampler2D u_blurX;
uniform float u_feather;
void main() {
  if (u_feather <= ${PICTURE_GAUSSIAN_BLUR.zeroEpsilon}) {
    fragColor = texture(u_blurX, v_uv);
    return;
  }
  float sigma = max(u_feather * ${PICTURE_GAUSSIAN_BLUR.sigmaRatio}, ${PICTURE_GAUSSIAN_BLUR.minSigma});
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
  float a = clamp(acc / wSum, 0.0, 1.0);
  fragColor = vec4(a, a, a, a);
}`;

const mediaMatteFeatheredCompositeFragment = `
uniform sampler2D u_signal;
uniform sampler2D u_blurY;
uniform float u_invert;
uniform float u_opacity;
void main() {
  vec4 content = texture(u_signal, v_uv);
  float m = clamp(texture(u_blurY, v_uv).a * u_opacity, 0.0, 1.0);
  if (u_invert > 0.5) m = 1.0 - m;
  fragColor = content * m;
}`;

export const mediaMatteProcess = defineProcess({
  id: "media-matte",
  title: msg("mediaMatte.title", "Media Matte"),
  processTiming: false,
  props: {
    channel: p.select({
      label: msg("mediaMatte.channel", "Channel"),
      default: "alpha",
      display: "segments",
      options: [
        { value: "alpha", label: msg("mediaMatte.channel.alpha", "Alpha") },
        { value: "luma", label: msg("mediaMatte.channel.luma", "Luma") },
      ],
    }),
    invert: p.boolean({
      label: msg("mask.invert", "Invert"),
      default: false,
    }),
    feather: p.number({
      label: msg("mask.feather", "Feather"),
      default: 0,
      min: 0,
      max: 256,
      step: 1,
      unit: "px",
      slider: true,
      animatable: true,
    }),
    opacity: p.number({
      label: msg("common.opacity", "Opacity"),
      default: 100,
      min: 0,
      max: 100,
      step: 1,
      unit: "%",
      slider: true,
      animatable: true,
    }),
    fit: p.select({
      label: msg("mediaMatte.fit", "Fit"),
      default: "fill",
      display: "segments",
      options: [
        { value: "fill", label: msg("mediaMatte.fit.fill", "Fill") },
        { value: "contain", label: msg("mediaMatte.fit.contain", "Contain") },
        { value: "cover", label: msg("mediaMatte.fit.cover", "Cover") },
      ],
    }),
    timing: p.group({
      label: msg("mediaMatte.timing", "Timing"),
      collapsed: true,
      fields: {
        mode: p.select({
          label: msg("mediaMatte.timing.mode", "Playback"),
          default: "sync",
          display: "segments",
          options: [
            { value: "sync", label: msg("mediaMatte.timing.sync", "Sync") },
            { value: "loop", label: msg("mediaMatte.timing.loop", "Loop") },
            { value: "hold", label: msg("mediaMatte.timing.hold", "Hold") },
          ],
        }),
        speed: p.number({
          label: msg("mediaMatte.timing.speed", "Speed"),
          default: 1,
          min: 0.1,
          max: 10,
          step: 0.05,
        }),
      },
    }),
  },
  render: ({ props, animated, resources }) => {
    const matteMedia = resources?.media.matte;
    if (matteMedia === undefined) {
      return { rgbTransfer: {} };
    }
    if (matteMedia.interpretation.picture === undefined) {
      throw new Error(`Process media-matte requires a video or image asset bound to asset-input "matte".`);
    }
    const matteInput: NlePictureMediaInput = {
      media: matteMedia,
      ...(resources?.assets?.matte === undefined ? {} : { assetPath: resources.assets.matte.reference.path }),
      fit: props.fit,
      timing: {
        mode: props.timing.mode,
        speed: props.timing.speed,
      },
    };
    const channelInt = props.channel === "luma" ? 1 : 0;
    const invertInt = props.invert ? 1 : 0;
    const maxFeather = animated.numberBounds("feather", props.feather).max;
    const bindings: Record<string, string | { readonly param: string; readonly scale?: number }> = {};
    if (animated.has("opacity")) bindings.u_opacity = { param: "opacity", scale: 0.01 };

    if (maxFeather <= PICTURE_GAUSSIAN_BLUR.zeroEpsilon) {
      return {
        ...(animated.any ? { controls: ["time"] } : {}),
        mediaInputs: { matte: matteInput },
        shader: {
          passes: [{
            id: "matte",
            fragment: mediaMatteDirectFragment,
            inputs: { u_signal: "signal", u_matte: "matte" },
          }],
          uniforms: {
            u_channel: channelInt,
            u_invert: invertInt,
            u_opacity: props.opacity / 100,
          },
          ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
          ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
        },
      };
    }

    if (animated.has("feather")) bindings.u_feather = "feather";
    const blurScale = gaussianBlurDownsampleScale(maxFeather);
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      mediaInputs: { matte: matteInput },
      shader: {
        passes: [
          {
            id: "blurX",
            fragment: mediaMatteBlurXFragment,
            inputs: { u_matte: "matte" },
            ...(blurScale < 1 ? { scale: blurScale } : {}),
          },
          {
            id: "blurY",
            fragment: mediaMatteBlurYFragment,
            inputs: { u_blurX: "blurX" },
            ...(blurScale < 1 ? { scale: blurScale } : {}),
          },
          {
            id: "composite",
            fragment: mediaMatteFeatheredCompositeFragment,
            inputs: { u_signal: "signal", u_blurY: "blurY" },
          },
        ],
        uniforms: {
          u_channel: channelInt,
          u_invert: invertInt,
          u_feather: props.feather,
          u_opacity: props.opacity / 100,
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
      },
    };
  },
});

export const maskEntries = [vectorMaskProcess, mediaMatteProcess] as const;
