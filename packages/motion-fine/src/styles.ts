import {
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

export const roundingStyle = defineProcess({
  id: "rounding",
  title: msg("style.rounding.title", "Rounded Corners"),
  processTiming: false,
  props: {
    radius: p.number({ label: msg("style.rounding.radius", "Radius"), default: 24, min: 0, max: 2048, step: 1, unit: "px", slider: true, animatable: true }),
  },
  render: ({ props, animated }) => {
    const isAnimated = animated.has("radius");
    if (!isAnimated) {
      return {
        spatial: {
          state: {
            clip: "reference",
            ...(props.radius > 0 ? { clipRadius: props.radius } : {}),
          },
        },
      };
    }
    return {
      controls: ["time"],
      spatial: {
        animatedParams: animated.compilePictureParams(["radius"]),
        evaluate: `return (frame) => {
          const r = Math.max(0, context.param("radius", frame, data.radius));
          return { clip: "reference", ...(r > 0 ? { clipRadius: r } : {}) };
        };`,
        data: { radius: props.radius },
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
  render: ({ props, animated }) => ({
    ...(animated.any ? { controls: ["time"] } : {}),
    border: {
      color: hexRgb(props.color),
      ...(animated.has("color") ? { colorParam: "color" } : {}),
      width: props.width,
      ...(animated.has("width") ? { widthParam: "width" } : {}),
      ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
    },
  }),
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
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      dropShadow: {
        color: hexRgb(props.color),
        ...(animated.has("color") ? { colorParam: "color" } : {}),
        opacity: props.opacity / 100,
        ...(animated.has("opacity") ? { opacityParam: "opacity", opacityScale: 0.01 } : {}),
        offset: [x, y],
        ...(animated.has("offset") ? { offsetParam: "offset" } : {}),
        ...(animated.has("offset.0") ? { offsetXParam: "offset.0" } : {}),
        ...(animated.has("offset.1") ? { offsetYParam: "offset.1" } : {}),
        blur,
        ...(animated.has("blur") ? { blurParam: "blur" } : {}),
        ...(blurScale < 1 ? { scale: blurScale } : {}),
        outset,
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
      },
    };
  },
});

export const styleEntries = [roundingStyle, borderStyle, shadowStyle] as const;
