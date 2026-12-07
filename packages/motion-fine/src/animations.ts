import { defineProcess, p } from "@hypit/nle/sdk";

const easingField = p.select({
  label: "缓动",
  default: "ease-out",
  options: [
    { value: "linear", label: "线性" },
    { value: "ease-in", label: "缓入" },
    { value: "ease-out", label: "缓出" },
    { value: "ease-in-out", label: "缓入缓出" },
  ],
});

const directionField = p.select({
  label: "方向",
  default: "right",
  display: "segments",
  options: [
    { value: "right", label: "向右", icon: "arrow-right" },
    { value: "left", label: "向左", icon: "arrow-left" },
    { value: "down", label: "向下", icon: "arrow-down" },
    { value: "up", label: "向上", icon: "arrow-up" },
  ],
});

const quarterSecond = { ticks: "1", timeBase: { numerator: 1, denominator: 4 } } as const;
const halfSecond = { ticks: "1", timeBase: { numerator: 1, denominator: 2 } } as const;
const oneSecond = { ticks: "1", timeBase: { numerator: 1, denominator: 1 } } as const;

const edgeTiming = (edge: "start" | "end", duration: { readonly ticks: string; readonly timeBase: { readonly numerator: number; readonly denominator: number } } = quarterSecond) =>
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

export const fadeAnimation = defineProcess({
  id: "fade",
  title: "淡变",
  category: "animation",
  props: {
    from: p.number({ label: "起点", default: 0, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    to: p.number({ label: "终点", default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    easing: easingField,
  },
  presets: [
    { id: "fade-in", title: "淡入", subcategory: "entrance", timing: edgeTiming("start"), props: { from: 0, to: 100, easing: "ease-out" } },
    { id: "fade-out", title: "淡出", subcategory: "exit", timing: edgeTiming("end"), props: { from: 100, to: 0, easing: "ease-in" } },
  ],
  render: ({ props, controlDuration }) => ({
    controls: ["control"],
    spatial: {
      data: { ...props, controlDuration },
      evaluate: `${spatialProgressSetup}
return frame => {
  const p = ease(progressAt(frame), data.easing);
  return { opacity: Math.max(0, Math.min(1, mix(data.from, data.to, p) / 100)) };
};`,
    },
  }),
});

export const slideAnimation = defineProcess({
  id: "slide",
  title: "滑动",
  category: "animation",
  props: {
    from: p.vec2({ label: "起点偏移", default: [-120, 0], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
    to: p.vec2({ label: "终点偏移", default: [0, 0], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
    easing: easingField,
  },
  presets: [
    { id: "slide-in", title: "滑入", subcategory: "entrance", timing: edgeTiming("start"), props: { from: [-120, 0], to: [0, 0], easing: "ease-out" } },
    { id: "slide-out", title: "滑出", subcategory: "exit", timing: edgeTiming("end"), props: { from: [0, 0], to: [120, 0], easing: "ease-in" } },
  ],
  render: ({ props, controlDuration }) => ({
    controls: ["control"],
    spatial: {
      data: { ...props, controlDuration },
      evaluate: `${spatialProgressSetup}
return frame => {
  const p = ease(progressAt(frame), data.easing);
  const dx = mix(data.from[0], data.to[0], p);
  const dy = mix(data.from[1], data.to[1], p);
  return { transform: Array.from(new DOMMatrix().translate(dx, dy).toFloat64Array()) };
};`,
    },
  }),
});

export const scaleAnimation = defineProcess({
  id: "scale",
  title: "缩放",
  category: "animation",
  props: {
    from: p.number({ label: "起点", default: 70, min: 0, max: 400, step: 1, unit: "%", slider: true }),
    to: p.number({ label: "终点", default: 100, min: 0, max: 400, step: 1, unit: "%", slider: true }),
    easing: easingField,
  },
  presets: [
    { id: "scale-in", title: "缩放入场", subcategory: "entrance", timing: edgeTiming("start"), props: { from: 70, to: 100, easing: "ease-out" } },
    { id: "scale-out", title: "缩放出场", subcategory: "exit", timing: edgeTiming("end"), props: { from: 100, to: 70, easing: "ease-in" } },
  ],
  render: ({ props, controlDuration }) => ({
    controls: ["control"],
    spatial: {
      data: { ...props, controlDuration },
      evaluate: `${spatialProgressSetup}
return frame => {
  const p = ease(progressAt(frame), data.easing);
  const s = mix(data.from, data.to, p) / 100;
  const cx = context.reference.width / 2;
  const cy = context.reference.height / 2;
  return { transform: Array.from(new DOMMatrix().translate(cx, cy).scale(s).translate(-cx, -cy).toFloat64Array()) };
};`,
    },
  }),
});

export const wipeAnimation = defineProcess({
  id: "wipe",
  title: "擦拭",
  category: "animation",
  props: {
    direction: directionField,
    from: p.number({ label: "起点", default: 0, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    to: p.number({ label: "终点", default: 100, min: 0, max: 100, step: 1, unit: "%", slider: true }),
    easing: easingField,
  },
  presets: [
    { id: "wipe-in", title: "擦入", subcategory: "entrance", timing: edgeTiming("start", halfSecond), props: { direction: "right", from: 0, to: 100, easing: "ease-out" } },
    { id: "wipe-out", title: "擦出", subcategory: "exit", timing: edgeTiming("end", halfSecond), props: { direction: "right", from: 100, to: 0, easing: "ease-in" } },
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

export const motionPathAnimation = defineProcess({
  id: "motion-path",
  title: "运动轨迹",
  category: "animation",
  subcategory: "entrance",
  timing: edgeTiming("start", oneSecond),
  props: {
    from: p.vec2({ label: "起点", default: [-240, 80], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
    c1: p.vec2({ label: "控制点 1", default: [-180, -160], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
    c2: p.vec2({ label: "控制点 2", default: [-40, -120], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
    to: p.vec2({ label: "终点", default: [0, 0], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
    orientToPath: p.boolean({ label: "沿轨迹切线转向", default: false }),
    easing: easingField,
  },
  render: ({ props, controlDuration }) => ({
    controls: ["control"],
    spatial: {
      data: { ...props, controlDuration },
      evaluate: `${spatialProgressSetup}
return frame => {
  const q = cubicEase(progressAt(frame), data.easing);
  const u = 1 - q;
  const coord = i => u * u * u * data.from[i] + 3 * u * u * q * data.c1[i] + 3 * u * q * q * data.c2[i] + q * q * q * data.to[i];
  const tangent = i => 3 * u * u * (data.c1[i] - data.from[i]) + 6 * u * q * (data.c2[i] - data.c1[i]) + 3 * q * q * (data.to[i] - data.c2[i]);
  const dx = tangent(0), dy = tangent(1);
  const angle = data.orientToPath && Math.hypot(dx, dy) > 1e-9 ? Math.atan2(dy, dx) * 180 / Math.PI : 0;
  const ox = context.reference.width / 2;
  const oy = context.reference.height / 2;
  return { transform: Array.from(new DOMMatrix().translate(coord(0) + ox, coord(1) + oy).rotate(angle).translate(-ox, -oy).toFloat64Array()) };
};`,
    },
  }),
});

export const perspectiveFlightAnimation = defineProcess({
  id: "perspective-flight",
  title: "透视飞入",
  category: "animation",
  subcategory: "entrance",
  timing: edgeTiming("start", oneSecond),
  props: {
    perspective: p.number({ label: "透视距离", default: 1200, min: 100, max: 8000, step: 10, unit: "px" }),
    origin: p.vec2({ label: "透视中心", default: [50, 50], prefixes: ["X", "Y"], min: 0, max: 100, step: 1, unit: "%" }),
    easing: easingField,
    from: p.group({
      label: "起始姿态",
      fields: {
        offset: p.vec2({ label: "平面位移", default: [-160, 60], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
        z: p.number({ label: "纵深位移", default: -900, min: -4096, max: 4096, step: 10, unit: "px" }),
        rotateX: p.number({ label: "X 轴倾斜", default: -15, min: -360, max: 360, step: 1, unit: "°" }),
        rotateY: p.number({ label: "Y 轴倾斜", default: 65, min: -360, max: 360, step: 1, unit: "°" }),
        rotateZ: p.number({ label: "平面旋转", default: -12, min: -360, max: 360, step: 1, unit: "°" }),
        scale: p.number({ label: "缩放", default: 100, min: 0, max: 400, step: 1, unit: "%" }),
      },
    }),
    to: p.group({
      label: "终点姿态",
      collapsed: true,
      fields: {
        offset: p.vec2({ label: "平面位移", default: [0, 0], prefixes: ["X", "Y"], min: -4096, max: 4096, step: 1, unit: "px" }),
        z: p.number({ label: "纵深位移", default: 0, min: -4096, max: 4096, step: 10, unit: "px" }),
        rotateX: p.number({ label: "X 轴倾斜", default: 0, min: -360, max: 360, step: 1, unit: "°" }),
        rotateY: p.number({ label: "Y 轴倾斜", default: 0, min: -360, max: 360, step: 1, unit: "°" }),
        rotateZ: p.number({ label: "平面旋转", default: 0, min: -360, max: 360, step: 1, unit: "°" }),
        scale: p.number({ label: "缩放", default: 100, min: 0, max: 400, step: 1, unit: "%" }),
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
  fadeAnimation,
  slideAnimation,
  scaleAnimation,
  wipeAnimation,
  motionPathAnimation,
  perspectiveFlightAnimation,
] as const;
