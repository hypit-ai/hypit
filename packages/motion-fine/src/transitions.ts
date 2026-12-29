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
  let refUv = (b.u_region.xy + in.uv * b.u_region.zw - b.u_reference.xy) / max(b.u_reference.zw, vec2<f32>(1.0));
  var coord = dot(refUv, u.u_axis);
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
  u_warpStrength: f32,
  u_cutSensitivity: f32,
  u_occlusionFeather: f32,
};

fn morphToPerceptual(c: vec4<f32>) -> vec4<f32> {
  let a = clamp(c.a, 0.0, 1.0);
  let raw = select(vec3<f32>(0.0), c.rgb / max(a, 1e-4), a > 1e-4);
  let pos = max(raw, vec3<f32>(0.0));
  let rgb = sqrt(pos / (vec3<f32>(1.0) + pos));
  return vec4<f32>(rgb * a, a);
}

fn morphEvalCandidate(uv: vec2<f32>, v: vec2<f32>, alpha: f32, flowDims: vec2<f32>) -> f32 {
  let p0 = clamp(uv - alpha * v, vec2<f32>(0.0), vec2<f32>(1.0));
  let p1 = clamp(uv + (1.0 - alpha) * v, vec2<f32>(0.0), vec2<f32>(1.0));
  let c0 = morphToPerceptual(textureSampleLevel(u_outgoing, samp, p0, 0.0));
  let c1 = morphToPerceptual(textureSampleLevel(u_incoming, samp, p1, 0.0));
  let d = abs(c0 - c1);
  let fgBias = select(0.0, -0.004, length(v * flowDims) > 0.75);
  return d.r * 0.35 + d.g * 0.45 + d.b * 0.20 + d.a * 0.5 + fgBias;
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let alpha = clamp(u.u_progress, 0.0, 1.0);
  if (alpha <= 0.0005) { return textureSampleLevel(u_outgoing, samp, uv, 0.0); }
  if (alpha >= 0.9995) { return textureSampleLevel(u_incoming, samp, uv, 0.0); }

  let warpStrength = clamp(u.u_warpStrength, 0.0, 1.5);
  if (warpStrength <= 0.001) {
    let rawOut = textureSampleLevel(u_outgoing, samp, uv, 0.0);
    let rawIn = textureSampleLevel(u_incoming, samp, uv, 0.0);
    return mix(rawOut, rawIn, alpha);
  }

  let cutInfo = textureSampleLevel(u_cut, samp, vec2<f32>(0.5), 0.0);
  let cutCenter = mix(0.85, 0.15, clamp(u.u_cutSensitivity, 0.0, 1.0));
  let cutLo = max(0.02, cutCenter - 0.25);
  let cutHi = min(0.98, cutCenter + 0.25);
  let cutFallback = select(0.0, smoothstep(cutLo, cutHi, cutInfo.x), u.u_useCutFallback > 0.5);
  if (cutFallback >= 0.999) {
    let rawOut = textureSampleLevel(u_outgoing, samp, uv, 0.0);
    let rawIn = textureSampleLevel(u_incoming, samp, uv, 0.0);
    return mix(rawOut, rawIn, alpha);
  }

  let flowDims = max(vec2<f32>(textureDimensions(u_flow, 0)), vec2<f32>(1.0));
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
  var bestErr = morphEvalCandidate(uv, v1, alpha, flowDims);
  let e2 = morphEvalCandidate(uv, v2, alpha, flowDims);
  if (e2 < bestErr) { bestErr = e2; bestV = v2; }
  let e3 = morphEvalCandidate(uv, v3, alpha, flowDims);
  if (e3 < bestErr) { bestErr = e3; bestV = v3; }
  let e4 = morphEvalCandidate(uv, v4, alpha, flowDims);
  if (e4 < bestErr) { bestErr = e4; bestV = v4; }
  let e5 = morphEvalCandidate(uv, v5, alpha, flowDims);
  if (e5 < bestErr) { bestErr = e5; bestV = v5; }
  let e6 = morphEvalCandidate(uv, v6, alpha, flowDims);
  if (e6 < bestErr) { bestErr = e6; bestV = v6; }

  let effV = bestV * warpStrength;
  let p0 = clamp(uv - alpha * effV, vec2<f32>(0.0), vec2<f32>(1.0));
  let p1 = clamp(uv + (1.0 - alpha) * effV, vec2<f32>(0.0), vec2<f32>(1.0));
  let c0 = textureSampleLevel(u_outgoing, samp, p0, 0.0);
  let c1 = textureSampleLevel(u_incoming, samp, p1, 0.0);

  let f0 = textureSampleLevel(u_flow, samp, p0, 0.0).xy;
  let bAt0 = textureSampleLevel(u_flow, samp, clamp(p0 + f0, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  let f0Px = f0 * flowDims;
  let bAt0Px = bAt0 * flowDims;
  let occFeather = clamp(u.u_occlusionFeather, 0.0, 1.0);
  let occLo = mix(0.20, 0.50, occFeather);
  let occHi = mix(0.75, 1.55, occFeather);
  let occ0 = smoothstep(occLo, occHi, length(f0Px + bAt0Px) / max(length(f0Px), 2.0));

  let b1 = textureSampleLevel(u_flow, samp, p1, 0.0).zw;
  let fAt1 = textureSampleLevel(u_flow, samp, clamp(p1 + b1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  let b1Px = b1 * flowDims;
  let fAt1Px = fAt1 * flowDims;
  let occ1 = smoothstep(occLo, occHi, length(b1Px + fAt1Px) / max(length(b1Px), 2.0));

  let occPenalty = mix(0.96, 0.88, occFeather);
  let w0 = (1.0 - alpha) * (1.0 - occ0 * occPenalty);
  let w1 = alpha * (1.0 - occ1 * occPenalty);
  let morphed = (c0 * w0 + c1 * w1) / max(w0 + w1, 1e-5);
  if (cutFallback <= 0.001) { return morphed; }
  let rawOut = textureSampleLevel(u_outgoing, samp, uv, 0.0);
  let rawIn = textureSampleLevel(u_incoming, samp, uv, 0.0);
  return mix(morphed, mix(rawOut, rawIn, alpha), cutFallback);
}`;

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
    const axis: readonly [number, number] = props.direction === "up" || props.direction === "down" ? [0, 1] : [1, 0];
    const reverse = props.direction === "left" || props.direction === "up" ? 1 : 0;
    return {
      controls: ["progress"],
      shader: {
        inputMargin: { top: 0, right: 0, bottom: 0, left: 0 },
        passes: [{ id: "wipe", fragment: wipeFragment, inputs: { u_outgoing: "outgoing", u_incoming: "incoming" } }],
        uniforms: {
          u_progress: 0,
          u_softness: props.softness / 100,
          u_axis: axis,
          u_reverse: reverse,
        },
        uniformBindings: {
          u_progress: {
            kind: "control-progress",
            control: "progress",
            duration: { ticks: domain.duration.ticks, timeBase: { ...domain.duration.timeBase } },
            easing: props.easing,
          },
        },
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
    warpStrength: p.number({
      label: msg("transition.opticalMorph.warpStrength", "Warp strength"),
      default: 100,
      min: 0,
      max: 150,
      step: 1,
      unit: "%",
      slider: true,
    }),
    cutFallback: p.select({
      label: msg("transition.opticalMorph.cutFallback", "Scene cut fallback"),
      default: "dissolve",
      options: [
        { value: "dissolve", label: msg("transition.opticalMorph.cutFallback.dissolve", "Smooth dissolve") },
        { value: "off", label: msg("transition.opticalMorph.cutFallback.off", "Force warp") },
      ],
    }),
    cutSensitivity: p.number({
      label: msg("transition.opticalMorph.cutSensitivity", "Cut sensitivity"),
      default: 50,
      min: 0,
      max: 100,
      step: 1,
      unit: "%",
      slider: true,
    }),
    occlusionFeather: p.number({
      label: msg("transition.opticalMorph.occlusionFeather", "Occlusion feather"),
      default: 50,
      min: 0,
      max: 100,
      step: 1,
      unit: "%",
      slider: true,
    }),
  },
  render: ({ props, domain }) => {
    const useCutFallback = props.cutFallback === "off" ? 0 : 1;
    return {
      controls: ["progress"],
      shader: {
        workingColorSpace: "linear-srgb",
        precision: "rgba16f",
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
        uniforms: {
          u_progress: 0,
          u_useCutFallback: useCutFallback,
          u_warpStrength: props.warpStrength / 100,
          u_cutSensitivity: props.cutSensitivity / 100,
          u_occlusionFeather: props.occlusionFeather / 100,
        },
        uniformBindings: {
          u_progress: {
            kind: "control-progress",
            control: "progress",
            duration: { ticks: domain.duration.ticks, timeBase: { ...domain.duration.timeBase } },
            easing: props.easing,
          },
        },
      },
    };
  },
});

export const transitionEntries = [dissolveTransition, wipeTransition, opticalMorphTransition] as const;
