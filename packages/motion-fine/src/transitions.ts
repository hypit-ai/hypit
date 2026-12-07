import { defineTransition, p } from "@hypit/nle/sdk";

const easingField = p.select({
  label: "缓动",
  default: "ease-in-out",
  options: [
    { value: "linear", label: "线性" },
    { value: "ease-in", label: "缓入" },
    { value: "ease-out", label: "缓出" },
    { value: "ease-in-out", label: "缓入缓出" },
  ],
});

const wipeDirectionField = p.select({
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

const dissolveFragment = `
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
void main() {
  vec4 outPx = texture(u_outgoing, v_uv);
  vec4 inPx = texture(u_incoming, v_uv);
  fragColor = outPx * (1.0 - u_progress) + inPx * u_progress;
}`;

const wipeFragment = `
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_softness;
uniform vec2 u_axis;
uniform float u_reverse;
void main() {
  vec4 outPx = texture(u_outgoing, v_uv);
  vec4 inPx = texture(u_incoming, v_uv);
  float coord = dot(v_uv, u_axis);
  if (u_reverse > 0.5) coord = 1.0 - coord;
  float soft = max(0.001, u_softness);
  float edge = u_progress * (1.0 + soft) - soft * 0.5;
  float mixAmount = 1.0 - smoothstep(edge - soft * 0.5, edge + soft * 0.5, coord);
  fragColor = mix(outPx, inPx, clamp(mixAmount, 0.0, 1.0));
}`;

const transitionHelpers = `
const seconds = v => Number(v.ticks) * v.timeBase.numerator / v.timeBase.denominator;
const control = (name, frame) => seconds(context.controlPosition(name, frame) || { ticks: '0', timeBase: { numerator: 1, denominator: 1 } });
const ease = (x, kind) => kind === 'ease-in' ? x * x
  : kind === 'ease-out' ? 1 - (1 - x) * (1 - x)
  : kind === 'ease-in-out' ? (x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2)
  : x;
`;

export const dissolveTransition = defineTransition({
  id: "dissolve",
  title: "叠化",
  subcategory: "dissolve",
  duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
  props: {
    easing: easingField,
  },
  render: ({ props, domain }) => ({
    controls: ["progress"],
    shader: {
      passes: [{ id: "dissolve", fragment: dissolveFragment, inputs: { u_outgoing: "outgoing", u_incoming: "incoming" } }],
      data: { easing: props.easing, domainDuration: domain.duration },
      evaluate: `${transitionHelpers}
const duration = Math.max(1e-6, seconds(data.domainDuration));
return frame => {
  const p = ease(Math.max(0, Math.min(1, control('progress', frame) / duration)), data.easing);
  return { uniforms: { u_progress: p } };
};`,
    },
  }),
});

export const wipeTransition = defineTransition({
  id: "wipe",
  title: "擦除转场",
  subcategory: "wipe",
  duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
  props: {
    direction: wipeDirectionField,
    softness: p.number({ label: "边缘羽化", default: 8, min: 0, max: 50, step: 1, unit: "%", slider: true }),
    easing: easingField,
  },
  render: ({ props, domain }) => {
    const axis = props.direction === "up" || props.direction === "down" ? [0, 1] : [1, 0];
    const reverse = props.direction === "left" || props.direction === "up" ? 1 : 0;
    return {
      controls: ["progress"],
      shader: {
        passes: [{ id: "wipe", fragment: wipeFragment, inputs: { u_outgoing: "outgoing", u_incoming: "incoming" } }],
        data: { easing: props.easing, domainDuration: domain.duration, softness: props.softness / 100, axis, reverse },
        evaluate: `${transitionHelpers}
const duration = Math.max(1e-6, seconds(data.domainDuration));
return frame => {
  const p = ease(Math.max(0, Math.min(1, control('progress', frame) / duration)), data.easing);
  return {
    uniforms: {
      u_progress: p,
      u_softness: data.softness,
      u_axis: data.axis,
      u_reverse: data.reverse,
    },
  };
};`,
      },
    };
  },
});

export const transitionEntries = [dissolveTransition, wipeTransition] as const;
