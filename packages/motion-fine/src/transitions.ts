import { defineTransition, msg, p } from "@hypit/nle/sdk";

const easingField = p.select({
  label: msg("common.easing", "Easing"),
  default: "ease-in-out",
  options: [
    { value: "linear", label: msg("common.easing.linear", "Linear") },
    { value: "ease-in", label: msg("common.easing.easeIn", "Ease in") },
    { value: "ease-out", label: msg("common.easing.easeOut", "Ease out") },
    { value: "ease-in-out", label: msg("common.easing.easeInOut", "Ease in-out") },
  ],
});

const wipeDirectionField = p.select({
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

const wipeFragment = `
struct Params {
  u_axis: vec2<f32>,
  u_progress: f32,
  u_softness: f32,
  u_reverse: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let outPx = textureSampleLevel(u_outgoing, samp, in.uv, 0.0);
  let inPx = textureSampleLevel(u_incoming, samp, in.uv, 0.0);
  var coord = dot(in.uv, u.u_axis);
  if (u.u_reverse > 0.5) { coord = 1.0 - coord; }
  let soft = max(0.001, u.u_softness);
  let edge = u.u_progress * (1.0 + soft) - soft * 0.5;
  let mixAmount = 1.0 - smoothstep(edge - soft * 0.5, edge + soft * 0.5, coord);
  return mix(outPx, inPx, clamp(mixAmount, 0.0, 1.0));
}`;

const opticalMorphFragment = `
struct Params {
  u_progress: f32,
  u_useCutFallback: f32,
};

fn morphToPerceptual(c: vec4<f32>, isLinear: f32) -> vec4<f32> {
  let a = clamp(c.a, 0.0, 1.0);
  var rgb = select(vec3<f32>(0.0), c.rgb / max(a, 1e-4), a > 1e-4);
  if (isLinear > 0.5) {
    let pos = max(rgb, vec3<f32>(0.0));
    rgb = sqrt(pos / (vec3<f32>(1.0) + pos));
  } else {
    rgb = clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  return vec4<f32>(rgb * a, a);
}

fn morphEvalCandidate(uv: vec2<f32>, v: vec2<f32>, alpha: f32, isLinear: f32, flowDims: vec2<f32>) -> f32 {
  let p0 = clamp(uv - alpha * v, vec2<f32>(0.0), vec2<f32>(1.0));
  let p1 = clamp(uv + (1.0 - alpha) * v, vec2<f32>(0.0), vec2<f32>(1.0));
  let c0 = morphToPerceptual(textureSampleLevel(u_outgoing, samp, p0, 0.0), isLinear);
  let c1 = morphToPerceptual(textureSampleLevel(u_incoming, samp, p1, 0.0), isLinear);
  let d = abs(c0 - c1);
  let fgBias = select(0.0, -0.004, length(v * flowDims) > 0.75);
  return d.r * 0.35 + d.g * 0.45 + d.b * 0.20 + d.a * 0.5 + fgBias;
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let alpha = clamp(u.u_progress, 0.0, 1.0);
  if (alpha <= 0.0005) { return textureSampleLevel(u_outgoing, samp, uv, 0.0); }
  if (alpha >= 0.9995) { return textureSampleLevel(u_incoming, samp, uv, 0.0); }

  let cutInfo = textureSampleLevel(u_cut, samp, vec2<f32>(0.5), 0.0);
  let cutFallback = select(0.0, smoothstep(0.25, 0.75, cutInfo.x), u.u_useCutFallback > 0.5);
  if (cutFallback >= 0.999) {
    let rawOut = textureSampleLevel(u_outgoing, samp, uv, 0.0);
    let rawIn = textureSampleLevel(u_incoming, samp, uv, 0.0);
    return mix(rawOut, rawIn, alpha);
  }

  let flowDims = max(vec2<f32>(textureDimensions(u_flow, 0)), vec2<f32>(1.0));
  let isLinear = b.u_is_linear;
  let fHere = textureSampleLevel(u_flow, samp, uv, 0.0);
  var v1 = fHere.xy;
  v1 = textureSampleLevel(u_flow, samp, clamp(uv - alpha * v1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  v1 = textureSampleLevel(u_flow, samp, clamp(uv - alpha * v1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;

  var v2 = -fHere.zw;
  v2 = -textureSampleLevel(u_flow, samp, clamp(uv + (1.0 - alpha) * v2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  v2 = -textureSampleLevel(u_flow, samp, clamp(uv + (1.0 - alpha) * v2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;

  let v3 = 0.5 * (v1 + v2);
  let v4 = textureSampleLevel(u_flow, samp, clamp(uv - alpha * v2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  let v5 = -textureSampleLevel(u_flow, samp, clamp(uv + (1.0 - alpha) * v1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  let v6 = vec2<f32>(0.0);

  var bestV = v1;
  var bestErr = morphEvalCandidate(uv, v1, alpha, isLinear, flowDims);
  let e2 = morphEvalCandidate(uv, v2, alpha, isLinear, flowDims);
  if (e2 < bestErr) { bestErr = e2; bestV = v2; }
  let e3 = morphEvalCandidate(uv, v3, alpha, isLinear, flowDims);
  if (e3 < bestErr) { bestErr = e3; bestV = v3; }
  let e4 = morphEvalCandidate(uv, v4, alpha, isLinear, flowDims);
  if (e4 < bestErr) { bestErr = e4; bestV = v4; }
  let e5 = morphEvalCandidate(uv, v5, alpha, isLinear, flowDims);
  if (e5 < bestErr) { bestErr = e5; bestV = v5; }
  let e6 = morphEvalCandidate(uv, v6, alpha, isLinear, flowDims);
  if (e6 < bestErr) { bestErr = e6; bestV = v6; }

  let p0 = clamp(uv - alpha * bestV, vec2<f32>(0.0), vec2<f32>(1.0));
  let p1 = clamp(uv + (1.0 - alpha) * bestV, vec2<f32>(0.0), vec2<f32>(1.0));
  let c0 = textureSampleLevel(u_outgoing, samp, p0, 0.0);
  let c1 = textureSampleLevel(u_incoming, samp, p1, 0.0);

  let f0 = textureSampleLevel(u_flow, samp, p0, 0.0).xy;
  let bAt0 = textureSampleLevel(u_flow, samp, clamp(p0 + f0, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  let f0Px = f0 * flowDims;
  let bAt0Px = bAt0 * flowDims;
  let occ0 = smoothstep(0.35, 1.15, length(f0Px + bAt0Px) / max(length(f0Px), 2.0));

  let b1 = textureSampleLevel(u_flow, samp, p1, 0.0).zw;
  let fAt1 = textureSampleLevel(u_flow, samp, clamp(p1 + b1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  let b1Px = b1 * flowDims;
  let fAt1Px = fAt1 * flowDims;
  let occ1 = smoothstep(0.35, 1.15, length(b1Px + fAt1Px) / max(length(b1Px), 2.0));

  let w0 = (1.0 - alpha) * (1.0 - occ0 * 0.92);
  let w1 = alpha * (1.0 - occ1 * 0.92);
  let morphed = (c0 * w0 + c1 * w1) / max(w0 + w1, 1e-5);
  if (cutFallback <= 0.001) { return morphed; }
  let rawOut = textureSampleLevel(u_outgoing, samp, uv, 0.0);
  let rawIn = textureSampleLevel(u_incoming, samp, uv, 0.0);
  return mix(morphed, mix(rawOut, rawIn, alpha), cutFallback);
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
  title: msg("transition.dissolve.title", "Cross Dissolve"),
  duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
  props: {
    easing: easingField,
  },
  render: ({ props, domain }) => ({
    controls: ["progress"],
    dissolve: {
      easing: props.easing,
      duration: { ticks: domain.duration.ticks, timeBase: { ...domain.duration.timeBase } },
      progressControl: "progress",
    },
  }),
});

export const wipeTransition = defineTransition({
  id: "wipe",
  title: msg("transition.wipe.title", "Wipe"),
  duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
  props: {
    direction: wipeDirectionField,
    softness: p.number({ label: msg("transition.wipe.softness", "Edge feather"), default: 8, min: 0, max: 50, step: 1, unit: "%", slider: true }),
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

/** Bidirectional optical-flow morph transition built on declarative `motion-pair` AOVs with automatic cut fallback. */
export const opticalMorphTransition = defineTransition({
  id: "optical-morph",
  title: msg("transition.opticalMorph.title", "Optical Morph"),
  duration: { ticks: "1", timeBase: { numerator: 1, denominator: 2 } },
  props: {
    easing: easingField,
    cutFallback: p.select({
      label: msg("transition.opticalMorph.cutFallback", "Scene cut fallback"),
      default: "dissolve",
      options: [
        { value: "dissolve", label: msg("transition.opticalMorph.cutFallback.dissolve", "Smooth dissolve") },
        { value: "off", label: msg("transition.opticalMorph.cutFallback.off", "Force warp") },
      ],
    }),
  },
  render: ({ props, domain }) => {
    const useCutFallback = props.cutFallback === "off" ? 0 : 1;
    return {
      controls: ["progress"],
      shader: {
        aovInputs: {
          flow: { kind: "motion-pair", from: "outgoing", to: "incoming", cut: "cut" },
        },
        passes: [{
          id: "morph",
          fragment: opticalMorphFragment,
          inputs: {
            u_outgoing: "outgoing",
            u_incoming: "incoming",
            u_flow: "flow",
            u_cut: "cut",
          },
        }],
        data: { easing: props.easing, domainDuration: domain.duration, useCutFallback },
        evaluate: `${transitionHelpers}
const duration = Math.max(1e-6, seconds(data.domainDuration));
return frame => {
  const p = ease(Math.max(0, Math.min(1, control('progress', frame) / duration)), data.easing);
  return {
    uniforms: {
      u_progress: p,
      u_useCutFallback: data.useCutFallback,
    },
  };
};`,
      },
    };
  },
});

export const transitionEntries = [dissolveTransition, wipeTransition, opticalMorphTransition] as const;
