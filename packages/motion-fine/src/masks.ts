import {
  defineProcess,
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
    const maxFeather = animated.numberBounds("feather", props.feather).max;
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      mediaMatte: {
        matte: matteInput,
        mode: props.channel,
        ...(props.invert ? { invert: true } : {}),
        feather: props.feather,
        ...(animated.has("feather") ? { featherParam: "feather" } : {}),
        maxFeather,
        opacity: props.opacity / 100,
        ...(animated.has("opacity") ? { opacityParam: "opacity", opacityScale: 0.01 } : {}),
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
      },
    };
  },
});

export const maskEntries = [vectorMaskProcess, mediaMatteProcess] as const;
