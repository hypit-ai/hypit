import { defineProcess, msg, p } from "@hypit/nle/sdk";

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

const directionField = p.select({
  label: msg("common.direction", "Direction"),
  default: "right",
  display: "segments",
  options: [
    { value: "right", label: msg("common.direction.right", "Right"), icon: "arrow-right" },
    { value: "left", label: msg("common.direction.left", "Left"), icon: "arrow-left" },
    { value: "down", label: msg("common.direction.down", "Down"), icon: "arrow-down" },
    { value: "up", label: msg("common.direction.up", "Up"), icon: "arrow-up" },
  ],
});

const halfSecond = { ticks: "1", timeBase: { numerator: 1, denominator: 2 } } as const;
const oneSecond = { ticks: "1", timeBase: { numerator: 1, denominator: 1 } } as const;

const edgeTiming = (edge: "start" | "end", duration: { readonly ticks: string; readonly timeBase: { readonly numerator: number; readonly denominator: number } } = halfSecond) =>
  ({ edge, duration, controlDuration: duration }) as const;

const spatialProgressSetup = `
const seconds = t => t === undefined ? 0 : Number(t.ticks) * t.timeBase.numerator / t.timeBase.denominator;
const duration = seconds(data.controlDuration);
const mix = (a, b, t) => a + (b - a) * t;
const ease = (t, kind) => kind === 'ease-in' ? t * t
  : kind === 'ease-out' ? 1 - (1 - t) * (1 - t)
  : kind === 'ease-in-out' ? (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)
  : t;
const cubicEase = (t, kind) => kind === 'ease-in' ? t * t * t
  : kind === 'ease-out' ? 1 - Math.pow(1 - t, 3)
  : kind === 'ease-in-out' ? (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
  : t;
const progressAt = frame => duration > 0
  ? Math.min(1, Math.max(0, seconds(context.controlPosition('control', frame)) / duration))
  : 1;
`;

export const wipeAnimation = defineProcess({
  id: "wipe",
  title: msg("anim.wipe.title", "Wipe"),
  props: {
    direction: directionField,
    from: p.number({ label: msg("common.from", "Start"), default: 0, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    to: p.number({ label: msg("common.to", "End"), default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    easing: easingField,
  },
  presets: [
    { id: "wipe-in", title: msg("anim.wipe.preset.in", "Wipe in"), timing: edgeTiming("start", halfSecond), props: { direction: "right", from: 0, to: 100, easing: "ease-out" } },
    { id: "wipe-out", title: msg("anim.wipe.preset.out", "Wipe out"), timing: edgeTiming("end", halfSecond), props: { direction: "right", from: 100, to: 0, easing: "ease-in" } },
  ],
  render: ({ props, controlDuration }) => ({
    controls: ["control"],
    spatial: {
      data: { ...props, controlDuration },
      evaluate: `${spatialProgressSetup}
return frame => {
  const p = ease(progressAt(frame), data.easing);
  const hidden = Math.max(0, Math.min(1, (100 - mix(data.from, data.to, p)) / 100));
  const side = { right: 1, left: 3, down: 2, up: 0 }[data.direction] ?? 1;
  const edges = [0, 0, 0, 0];
  edges[side] = hidden;
  return { clipInset: edges };
};`,
    },
  }),
});

export const perspectiveFlightAnimation = defineProcess({
  id: "perspective-flight",
  title: msg("anim.perspectiveFlight.title", "Perspective Fly-In"),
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
      data: { ...props, controlDuration },
      evaluate: `${spatialProgressSetup}
const projection = new DOMMatrix();
projection.m34 = -1 / Math.max(1, data.perspective);
return frame => {
  const t = cubicEase(progressAt(frame), data.easing);
  const x = mix(data.from.offset[0], data.to.offset[0], t);
  const y = mix(data.from.offset[1], data.to.offset[1], t);
  const z = mix(data.from.z, data.to.z, t);
  const rx = mix(data.from.rotateX, data.to.rotateX, t);
  const ry = mix(data.from.rotateY, data.to.rotateY, t);
  const rz = mix(data.from.rotateZ, data.to.rotateZ, t);
  const s = mix(data.from.scale, data.to.scale, t) / 100;
  const ox = context.reference.width * (data.origin[0] / 100);
  const oy = context.reference.height * (data.origin[1] / 100);
  return {
    transform: Array.from(
      new DOMMatrix()
        .translate(ox, oy)
        .multiply(projection)
        .translate(x, y, z)
        .rotate(rx, ry, rz)
        .scale(s, s, s)
        .translate(-ox, -oy)
        .toFloat64Array(),
    ),
  };
};`,
    },
  }),
});

export const animationEntries = [
  wipeAnimation,
  perspectiveFlightAnimation,
] as const;
