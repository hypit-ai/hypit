import {
  definePictureReconstruction,
  defineProcess,
  msg,
  p,
  rational,
} from "@hypit/nle/sdk";

const chromaticFragment = `
struct Params {
  u_shift: vec2<f32>,
  u_intensity: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let center = sample_u_signal(in.uv, 0.0);
  if (u.u_intensity <= 0.001) { return center; }
  let delta = u.u_shift / max(b.u_region.zw, vec2<f32>(1.0));
  // Physical 9-tap continuous spectral prism dispersion in scene-linear light:
  // normalized overlapping RGB spectral sensitivity bands preserve flat-field neutrality
  // while rendering smooth red-orange-yellow-green-cyan-blue optical fringes on HDR edges.
  var accRgb = vec3<f32>(0.0);
  var accAlpha = vec3<f32>(0.0);
  var wSum = vec3<f32>(0.0);
  for (var i: i32 = 0; i < 9; i = i + 1) {
    let t = (f32(i) * 0.25) - 1.0;
    let tap = sample_u_signal(in.uv + delta * t, 0.0);
    let wR = max(0.0, cos(clamp((t - 0.65) * 1.45, -1.5707963, 1.5707963)));
    let wG = max(0.0, cos(clamp(t * 1.65, -1.5707963, 1.5707963)));
    let wB = max(0.0, cos(clamp((t + 0.65) * 1.45, -1.5707963, 1.5707963)));
    let w = vec3<f32>(wR, wG, wB);
    accRgb += tap.rgb * w;
    accAlpha += vec3<f32>(tap.a) * w;
    wSum += w;
  }
  let invW = max(wSum, vec3<f32>(1e-5));
  let aRgb = accAlpha / invW;
  let outA = clamp(dot(aRgb, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
  let dispersed = vec4<f32>(accRgb / invW, outA);
  return mix(center, dispersed, clamp(u.u_intensity, 0.0, 1.0));
}`;

const pixelateFragment = `
struct Params {
  u_cellSize: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  if (u.u_cellSize <= 1.0) { return textureSampleLevel(u_signal, samp, in.uv, 0.0); }
  let worldPos = b.u_region.xy + in.uv * b.u_region.zw;
  let snappedWorld = b.u_reference.xy + (floor((worldPos - b.u_reference.xy) / u.u_cellSize) + vec2<f32>(0.5)) * u.u_cellSize;
  let snapped = (snappedWorld - b.u_region.xy) / max(b.u_region.zw, vec2<f32>(1.0));
  return textureSampleLevel(u_signal, samp, clamp(snapped, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
}`;

const motionTileFragment = `
struct Params {
  u_scale: vec2<f32>,
  u_offset: vec2<f32>,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let tileSize = max(u.u_scale, vec2<f32>(0.05));
  let uv = (in.uv - vec2<f32>(0.5)) / tileSize + vec2<f32>(0.5) - u.u_offset;
  let lod = clamp(log2(max(1.0, max(1.0 / tileSize.x, 1.0 / tileSize.y))), 0.0, 6.0);
  return sample_u_signal(uv, lod);
}`;

const radialBlurFragment = `
struct Params {
  u_center: vec2<f32>,
  u_amount: f32,
  u_mode: f32,
  u_samples: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let amount = max(0.0, u.u_amount);
  let count = clamp(i32(round(u.u_samples)), 3, 33);
  if (amount <= 0.001) {
    return sample_u_signal(in.uv, 0.0);
  }
  let regionSize = max(b.u_region.zw, vec2<f32>(1.0));
  let centerUv = (b.u_reference.xy + u.u_center * b.u_reference.zw - b.u_region.xy) / regionSize;
  let delta = in.uv - centerUv;
  let physDensity = max(b.u_density, 0.25);
  let pxSpan = length(delta * regionSize) * physDensity;
  var acc = vec4<f32>(0.0);
  var wSum = 0.0;
  let invCount = 1.0 / f32(max(count - 1, 1));
  if (u.u_mode < 0.5) {
    // Zoom blur: radial stretch from center with density-normalized LOD anti-aliasing.
    let strength = amount * 0.0065;
    let stepPx = (pxSpan * strength) * invCount;
    let lod = clamp(log2(max(1.0, stepPx * 0.75)), 0.0, 5.0);
    for (var i: i32 = 0; i < 33; i = i + 1) {
      if (i >= count) { break; }
      let t = f32(i) * invCount;
      let scale = 1.0 - strength * t;
      let tapUv = centerUv + delta * scale;
      let w = 1.0 - 0.35 * t;
      acc = acc + sample_u_signal(tapUv, lod) * w;
      wSum = wSum + w;
    }
  } else {
    // Spin blur: symmetric angular integration around center in logical aspect space.
    let maxAngle = amount * 0.008;
    let aspect = regionSize.x / max(regionSize.y, 1.0);
    let p = vec2<f32>(delta.x * aspect, delta.y);
    let stepPx = (pxSpan * maxAngle) * invCount;
    let lod = clamp(log2(max(1.0, stepPx * 0.75)), 0.0, 5.0);
    for (var i: i32 = 0; i < 33; i = i + 1) {
      if (i >= count) { break; }
      let s = f32(i) * invCount - 0.5;
      let ang = s * maxAngle;
      let c = cos(ang);
      let sn = sin(ang);
      let rot = vec2<f32>(p.x * c - p.y * sn, p.x * sn + p.y * c);
      let tapUv = centerUv + vec2<f32>(rot.x / aspect, rot.y);
      acc = acc + sample_u_signal(tapUv, lod);
      wSum = wSum + 1.0;
    }
  }
  return acc / max(wSum, 1e-6);
}`;

const trailFeedbackFragment = `
struct Params {
  u_decay: f32,
  u_mode: f32,
};

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let curr = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  let prev = textureSampleLevel(u_prev, samp, in.uv, 0.0);
  let rawDecay = clamp(u.u_decay, 0.0, 0.995);
  let dtScale = max(b.u_frame_duration * 30.0, 1e-4);
  let decay = select(pow(rawDecay, dtScale), 0.0, rawDecay <= 1e-5);
  let faded = prev * decay;
  if (u.u_mode < 0.5) {
    return max(curr, faded);
  }
  let hasPrev = smoothstep(0.0, 1e-4, prev.a);
  return mix(curr, prev, decay * hasPrev);
}
`;

const pixelMotionBlurFragment = `
struct Params {
  u_shutterAngle: f32,
  u_sensitivity: f32,
  u_maxRadius: f32,
};

fn pmbIgnJitter(px: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(px, vec2<f32>(0.06711056, 0.00583715))));
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let centerColor = textureSampleLevel(u_signal, samp, uv, 0.0);
  if (u.u_shutterAngle <= 1e-4 || u.u_sensitivity <= 1e-4 || u.u_maxRadius <= 0.1) {
    return centerColor;
  }
  let tileDims = vec2<i32>(textureDimensions(u_neighborMax, 0));
  let maxTile = max(tileDims - vec2<i32>(1), vec2<i32>(0));
  let vN = textureLoad(u_neighborMax, clamp(vec2<i32>(floor(uv * vec2<f32>(tileDims))), vec2<i32>(0), maxTile), 0);
  if (vN.z < 0.5) {
    return centerColor;
  }

  let velDims = vec2<i32>(textureDimensions(u_velocity, 0));
  let maxVel = max(velDims - vec2<i32>(1), vec2<i32>(0));
  let vC = textureLoad(u_velocity, clamp(vec2<i32>(floor(uv * vec2<f32>(velDims))), vec2<i32>(0), maxVel), 0);
  let flowDims = vec2<f32>(velDims);
  let regionDims = max(b.u_region.zw, vec2<f32>(1.0));
  let sC = vC.z;
  let sMax = vN.z;
  // Walk along local dominant velocity so moving edges smear outward into adjacent background.
  let walkUv = select(vN.xy, vC.xy, sC > sMax * 0.5);
  let walkSpeed = length(walkUv * flowDims);
  if (walkSpeed < 0.5) {
    return centerColor;
  }
  // Compute directions and angular compatibility strictly in isotropic logical pixel space
  // so 16:9 / 9:16 aspect ratios never distort diagonal crossing-object separation.
  let walkPx = walkUv * regionDims;
  let walkDir = walkPx / max(length(walkPx), 1e-6);
  let cPx = vC.xy * regionDims;
  let cLen = length(cPx);
  let cDir = cPx / max(cLen, 1e-6);
  let cIsMoving = smoothstep(0.35, 1.0, sC);

  let nSamples = select(select(13, 19, b.u_quality > 1.5), 9, b.u_quality < 0.5);
  let invN = 1.0 / f32(nSamples);
  let stepPx = (2.0 * walkSpeed) * invN;
  let jitter = pmbIgnJitter(in.pos.xy) - 0.5;
  var accum = vec4<f32>(0.0);
  var totalWeight = 0.0;

  for (var i: i32 = 0; i < 19; i = i + 1) {
    if (i >= nSamples) { break; }
    let t = clamp(((f32(i) + 0.5 + jitter) * invN) * 2.0 - 1.0, -1.0, 1.0);
    let dPx = abs(t) * walkSpeed;
    let yUv = clamp(uv + t * walkUv, vec2<f32>(0.0), vec2<f32>(1.0));
    let cY = textureSampleLevel(u_signal, samp, yUv, 0.0);
    let vY = textureLoad(u_velocity, clamp(vec2<i32>(floor(yUv * vec2<f32>(velDims))), vec2<i32>(0), maxVel), 0);
    let sY = vY.z;
    let yPx = vY.xy * regionDims;
    let yLen = length(yPx);
    let yDir = yPx / max(yLen, 1e-6);
    let yIsMoving = smoothstep(0.35, 1.0, sY);
    let axisMatch = select(1.0, smoothstep(0.20, 0.65, abs(dot(yDir, walkDir))), yLen > 1e-4);
    let signedMatch = select(1.0, smoothstep(-0.15, 0.35, dot(yDir, cDir)), yLen > 1e-4 && cLen > 1e-4);
    let dirCompat = mix(1.0, mix(axisMatch, signedMatch, cIsMoving), yIsMoving);
    let covY = clamp(sY + 0.5 - dPx, 0.0, 1.0) * yIsMoving * dirCompat;
    let covX = clamp(sC + 0.5 - dPx, 0.0, 1.0) * cIsMoving * dirCompat;
    let effSpan = max(max(sY * yIsMoving, sC * cIsMoving), max(stepPx * 0.5, 0.5));
    let w = max(covY, covX) * (stepPx / (2.0 * effSpan));
    accum = accum + cY * w;
    totalWeight = totalWeight + w;
  }
  let bgWeight = max(1.0 - totalWeight, 0.0);
  accum = accum + centerColor * bgWeight;
  totalWeight = totalWeight + bgWeight;
  return accum / max(totalWeight, 1e-5);
}
`;

const bokehCocDilateFragment = `
struct Params {
  u_focusDistance: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_highlightBoost: f32,
  u_samples: f32,
};

fn bokehCocPx(d: vec4<f32>, maxR: f32) -> f32 {
  if (d.z < 0.5) { return maxR; }
  let vz = max(d.x, 1.0);
  let fDist = max(u.u_focusDistance, 1.0);
  let fRange = max(u.u_focusRange, 0.0);
  let excess = max(abs(vz - fDist) - fRange, 0.0);
  let denom = max(min(vz, fDist) * 0.5, max(fRange, 100.0));
  return clamp(excess / denom, 0.0, 1.0) * maxR;
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let maxR = clamp(u.u_maxRadius, 0.0, 64.0);
  let centerDepth = sample_u_depth(in.uv, 0.0);
  let hasCenterDepth = centerDepth.z >= 0.5;
  let centerCoc = bokehCocPx(centerDepth, maxR);
  var gatherR = centerCoc;
  if (maxR > 0.15 && hasCenterDepth) {
    let invRegion = vec2<f32>(1.0) / max(b.u_region.zw, vec2<f32>(1.0));
    var dirs = array<vec2<f32>, 8>(
      vec2<f32>(1.0, 0.0), vec2<f32>(-1.0, 0.0),
      vec2<f32>(0.0, 1.0), vec2<f32>(0.0, -1.0),
      vec2<f32>(0.70710678, 0.70710678), vec2<f32>(-0.70710678, 0.70710678),
      vec2<f32>(0.70710678, -0.70710678), vec2<f32>(-0.70710678, -0.70710678)
    );
    let innerOff = maxR * 0.5 * invRegion;
    let outerOff = maxR * invRegion;
    for (var k: i32 = 0; k < 8; k = k + 1) {
      let pdIn = sample_u_depth(clamp(in.uv + dirs[k] * innerOff, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
      if (pdIn.z >= 0.5 && pdIn.x < centerDepth.x - 1.0) {
        gatherR = max(gatherR, bokehCocPx(pdIn, maxR));
      }
      let pdOut = sample_u_depth(clamp(in.uv + dirs[k] * outerOff, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
      if (pdOut.z >= 0.5 && pdOut.x < centerDepth.x - 1.0) {
        gatherR = max(gatherR, bokehCocPx(pdOut, maxR));
      }
    }
  }
  return vec4<f32>(centerCoc, gatherR, centerDepth.x, centerDepth.z);
}
`;

const bokehBlurFragment = `
struct Params {
  u_focusDistance: f32,
  u_focusRange: f32,
  u_maxRadius: f32,
  u_highlightBoost: f32,
  u_samples: f32,
};

fn bokehCocPx(d: vec4<f32>, maxR: f32) -> f32 {
  if (d.z < 0.5) { return maxR; }
  let vz = max(d.x, 1.0);
  let fDist = max(u.u_focusDistance, 1.0);
  let fRange = max(u.u_focusRange, 0.0);
  let excess = max(abs(vz - fDist) - fRange, 0.0);
  let denom = max(min(vz, fDist) * 0.5, max(fRange, 100.0));
  return clamp(excess / denom, 0.0, 1.0) * maxR;
}

@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let maxR = clamp(u.u_maxRadius, 0.0, 64.0);
  let centerCol = sample_u_signal(in.uv, 0.0);
  if (maxR <= 0.15) { return centerCol; }

  let centerDepth = sample_u_depth(in.uv, 0.0);
  let hasCenterDepth = centerDepth.z >= 0.5;
  let centerCoc = bokehCocPx(centerDepth, maxR);
  let invRegion = vec2<f32>(1.0) / max(b.u_region.zw, vec2<f32>(1.0));
  let dilatedCoc = sample_u_coc(in.uv, 0.0);
  let gatherR = max(centerCoc, dilatedCoc.y);
  if (gatherR <= 0.15) { return centerCol; }

  let requestedCount = clamp(i32(round(u.u_samples)), 16, 64);
  let qualityCap = select(select(40, 64, b.u_quality > 1.5), 24, b.u_quality < 0.5);
  let count = min(requestedCount, qualityCap);
  let goldenAngle = 2.39996323;
  let baseAngle = hypitIgn(in.pos.xy) * 6.2831853;
  let physRadius = gatherR * max(b.u_density, 0.25);
  let lod = clamp(log2(max(1.0, (physRadius / sqrt(f32(count))) * 1.35)), 0.0, 3.0);
  let hiStrength = max(0.0, u.u_highlightBoost);

  let centerStraight = select(vec3<f32>(0.0), max(centerCol.rgb, vec3<f32>(0.0)) / max(centerCol.a, 1e-4), centerCol.a > 1e-4);
  let centerLuma = min(dot(centerStraight, vec3<f32>(0.2126, 0.7152, 0.0722)), 32.0);
  let centerHi = 1.0 + hiStrength * smoothstep(0.65, 1.5, centerLuma) * centerLuma * clamp(centerCol.a, 0.0, 1.0);
  var acc = centerCol * centerHi;
  var wSum = centerHi;

  for (var i: i32 = 1; i < 64; i = i + 1) {
    if (i >= count) { break; }
    let frac = sqrt((f32(i) + 0.5) / f32(count));
    let ang = baseAngle + f32(i) * goldenAngle;
    let distPx = frac * gatherR;
    let offUv = vec2<f32>(cos(ang), sin(ang)) * distPx * invRegion;
    let tapUv = clamp(in.uv + offUv, vec2<f32>(0.0), vec2<f32>(1.0));
    let tapDepth = sample_u_depth(tapUv, 0.0);
    let tapHasDepth = tapDepth.z >= 0.5;
    let tapCoc = bokehCocPx(tapDepth, maxR);

    var cov = 1.0;
    if (hasCenterDepth) {
      if (tapHasDepth && tapDepth.x < centerDepth.x - 1.0) {
        // Nearer foreground tap blooms over background only according to its own CoC.
        cov = smoothstep(distPx - 1.0, distPx + 1.0, tapCoc);
      } else {
        // Same-depth, farther background, or empty background tap never bleeds over sharp foreground.
        cov = smoothstep(distPx - 1.0, distPx + 1.0, centerCoc);
      }
    } else if (tapHasDepth) {
      // Center is empty background: only out-of-focus 3D cards feather outward; sharp edges stay crisp.
      cov = smoothstep(distPx - 1.0, distPx + 1.0, tapCoc);
    }

    if (cov > 0.001) {
      let tapCol = sample_u_signal(tapUv, lod);
      let tapStraight = select(vec3<f32>(0.0), max(tapCol.rgb, vec3<f32>(0.0)) / max(tapCol.a, 1e-4), tapCol.a > 1e-4);
      let luma = min(dot(tapStraight, vec3<f32>(0.2126, 0.7152, 0.0722)), 32.0);
      let hi = 1.0 + hiStrength * smoothstep(0.65, 1.5, luma) * luma * clamp(tapCol.a, 0.0, 1.0);
      let w = cov * hi;
      acc = acc + tapCol * w;
      wSum = wSum + w;
    }
  }
  return acc / max(wSum, 1e-5);
}
`;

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
    const animOffset = animated.has("offset");
    const animAngle = animated.has("angle");
    const animShift = animOffset || animAngle;
    const animIntensity = animated.has("intensity");
    const maxOffset = Math.max(0, Math.min(80, animated.numberBounds("offset", props.offset).max));
    const maxIntensity = Math.max(0, animated.numberBounds("intensity", props.intensity).max);
    const pad = maxIntensity > 0.1 ? Math.ceil(maxOffset) : 0;
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        precision: "rgba16f",
        bypassWhen: [{ uniform: "u_intensity", threshold: 0.001 }],
        ...(pad > 0 ? { spatial: { outset: { top: pad, right: pad, bottom: pad, left: pad } } } : {}),
        inputMargin: { top: pad, right: pad, bottom: pad, left: pad },
        passes: [{
          id: "chromatic",
          fragment: chromaticFragment,
          inputs: { u_signal: "signal" },
          samplers: { u_signal: { addressMode: "transparent-border", filter: "linear" } },
        }],
        uniforms: {
          u_shift: [Math.cos(rad) * props.offset, Math.sin(rad) * props.offset],
          u_intensity: props.intensity / 100,
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(animIntensity || animShift ? {
          uniformBindings: {
            ...(animIntensity ? { u_intensity: { param: "intensity", scale: 0.01 } } : {}),
            ...(animShift ? {
              u_shift: {
                kind: "polar" as const,
                ...(animAngle ? { angleParam: "angle" } : {}),
                angleFallback: props.angle,
                angleUnit: "deg" as const,
                ...(animOffset ? { radiusParam: "offset" } : {}),
                radiusFallback: props.offset,
                minRadius: 0,
                maxRadius: 80,
              },
            } : {}),
          },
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
    const maxCell = Math.max(1, Math.min(128, animated.numberBounds("cellSize", props.cellSize).max));
    const pad = maxCell > 1 ? Math.ceil(maxCell) : 0;
    return {
      ...(isAnimated ? { controls: ["time"] } : {}),
      shader: {
        inputMargin: { top: pad, right: pad, bottom: pad, left: pad },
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

function secondsToExactDuration(seconds: number): {
  readonly ticks: string;
  readonly timeBase: { readonly numerator: number; readonly denominator: number };
} {
  const clamped = Math.max(0.001, Math.min(10, Number.isFinite(seconds) ? seconds : 0.2));
  const reduced = rational(BigInt(Math.max(1, Math.round(clamped * 10_000))), 10_000n);
  return {
    ticks: reduced.numerator.toString(),
    timeBase: { numerator: 1, denominator: Number(reduced.denominator) },
  };
}

function framesToExactWire(frames: number): readonly [string, string] {
  const clamped = Math.max(0.1, Math.min(60, Number.isFinite(frames) ? frames : 6));
  const reduced = rational(BigInt(Math.max(1, Math.round(clamped * 10_000))), 10_000n);
  return [reduced.numerator.toString(), reduced.denominator.toString()];
}

/** Temporal echo / motion trail effect supporting both items and adjust layers. */
export const echoEffect = defineProcess({
  id: "echo",
  title: msg("effect.echo.title", "Echo Trail"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    samples: p.number({ label: msg("effect.echo.samples", "Echo samples"), default: 5, min: 2, max: 32, step: 1, slider: true }),
    spanUnit: p.select({
      label: msg("effect.echo.spanUnit", "Span unit"),
      default: "frames",
      display: "segments",
      options: [
        { value: "frames", label: msg("effect.echo.spanUnit.frames", "Frames") },
        { value: "seconds", label: msg("effect.echo.spanUnit.seconds", "Seconds") },
      ],
    }),
    spanFrames: p.number({ label: msg("effect.echo.spanFrames", "Trail span"), default: 6, min: 0.25, max: 30, step: 0.25, unit: "f", slider: true }),
    spanSeconds: p.number({ label: msg("effect.echo.spanSeconds", "Trail duration"), default: 0.2, min: 0.01, max: 10, step: 0.01, unit: "s", slider: true }),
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
  render: ({ props }) => {
    const samples = Math.max(2, Math.min(32, Math.round(props.samples)));
    const decay = Math.max(0.01, Math.min(1, props.decay));
    if (props.spanUnit === "seconds") {
      return {
        temporal: {
          semantics: "echo",
          samples,
          span: { kind: "time", duration: secondsToExactDuration(props.spanSeconds) },
          anchor: props.anchor,
          decay,
          mode: props.mode,
        },
      };
    }
    const frames = Math.max(0.1, props.spanFrames);
    return {
      temporal: {
        semantics: "echo",
        samples,
        span: { kind: "frame", frames: framesToExactWire(frames) },
        anchor: props.anchor,
        decay,
        mode: props.mode,
      },
    };
  },
});

/** Optical-flow in-frame pixel motion blur (RSMB-style) supporting both items and adjust layers. */
export const pixelMotionBlurEffect = defineProcess({
  id: "pixel-motion-blur",
  title: msg("effect.pixelMotionBlur.title", "Pixel Motion Blur"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    shutterAngle: p.number({
      label: msg("effect.pixelMotionBlur.shutterAngle", "Shutter angle"),
      default: 180,
      min: 0,
      max: 720,
      step: 5,
      unit: "°",
      slider: true,
      animatable: true,
    }),
    sensitivity: p.number({
      label: msg("effect.pixelMotionBlur.sensitivity", "Motion sensitivity"),
      default: 1,
      min: 0,
      max: 4,
      step: 0.05,
      slider: true,
      animatable: true,
    }),
    maxRadius: p.number({
      label: msg("effect.pixelMotionBlur.maxRadius", "Max blur radius"),
      default: 48,
      min: 0,
      max: 192,
      step: 1,
      unit: "px",
      slider: true,
      animatable: true,
    }),
  },
  capabilities: {
    inFrameMotionBlur: true,
  },
  render: ({ props, animated }) => {
    const maxAngle = Math.max(0, Math.min(720, animated.numberBounds("shutterAngle", props.shutterAngle).max));
    const maxSens = Math.max(0, Math.min(4, animated.numberBounds("sensitivity", props.sensitivity).max));
    const maxR = Math.max(0, Math.min(192, animated.numberBounds("maxRadius", props.maxRadius).max));
    const pad = maxAngle > 1e-4 && maxSens > 1e-4 ? Math.ceil(maxR) : 0;
    const outset = pad > 0 ? { top: pad, right: pad, bottom: pad, left: pad } : undefined;
    const bindings: Record<string, string> = {};
    if (animated.has("shutterAngle")) bindings.u_shutterAngle = "shutterAngle";
    if (animated.has("sensitivity")) bindings.u_sensitivity = "sensitivity";
    if (animated.has("maxRadius")) bindings.u_maxRadius = "maxRadius";
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        inputMargin: outset ?? { top: 0, right: 0, bottom: 0, left: 0 },
        bypassWhen: [
          { uniform: "u_shutterAngle", threshold: 1e-4 },
          { uniform: "u_sensitivity", threshold: 1e-4 },
          { uniform: "u_maxRadius", threshold: 0.1 },
        ],
        ...(outset === undefined ? {} : { spatial: { outset } }),
        aovInputs: {
          velocity: {
            kind: "motion",
            input: "signal",
            direction: "centered",
            neighborMax: "neighborMax",
            velocityScaleUniforms: ["u_shutterAngle", "u_sensitivity"],
            velocityScaleMultiplier: 0.5 / 360,
            maxRadiusUniform: "u_maxRadius",
          },
        },
        passes: [{
          id: "pixel-motion-blur",
          fragment: pixelMotionBlurFragment,
          inputs: { u_signal: "signal", u_velocity: "velocity", u_neighborMax: "neighborMax" },
        }],
        uniforms: {
          u_shutterAngle: Math.max(0, Math.min(720, props.shutterAngle)),
          u_sensitivity: Math.max(0, Math.min(4, props.sensitivity)),
          u_maxRadius: Math.max(0, Math.min(192, props.maxRadius)),
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
      },
    };
  },
});

export const nearestReconstruction = definePictureReconstruction({
  id: "nearest",
  kind: "nearest",
});

export const frameBlendReconstruction = definePictureReconstruction({
  id: "frame-blend",
  kind: "frame-blend",
});

export const opticalFlowReconstruction = definePictureReconstruction({
  id: "optical-flow",
  kind: "optical-flow",
});

/** Seamless mirror/repeat motion tiling built on first-class hardware sampler edge modes. */
export const motionTileEffect = defineProcess({
  id: "motion-tile",
  title: msg("effect.motionTile.title", "Motion Tile"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    tileWidth: p.number({ label: msg("effect.motionTile.tileWidth", "Tile width"), default: 100, min: 10, max: 200, step: 1, unit: "%", slider: true, animatable: true }),
    tileHeight: p.number({ label: msg("effect.motionTile.tileHeight", "Tile height"), default: 100, min: 10, max: 200, step: 1, unit: "%", slider: true, animatable: true }),
    offsetX: p.number({ label: msg("effect.motionTile.offsetX", "Offset X"), default: 0, min: -200, max: 200, step: 1, unit: "%", slider: true, animatable: true }),
    offsetY: p.number({ label: msg("effect.motionTile.offsetY", "Offset Y"), default: 0, min: -200, max: 200, step: 1, unit: "%", slider: true, animatable: true }),
    edgeMode: p.select({
      label: msg("effect.motionTile.edgeMode", "Edge mode"),
      default: "mirror-repeat",
      options: [
        { value: "mirror-repeat", label: msg("effect.motionTile.edgeMode.mirror", "Mirror") },
        { value: "repeat", label: msg("effect.motionTile.edgeMode.repeat", "Repeat") },
        { value: "clamp-to-edge", label: msg("effect.motionTile.edgeMode.clamp", "Clamp") },
        { value: "transparent-border", label: msg("effect.motionTile.edgeMode.transparent", "Transparent") },
      ],
    }),
  },
  render: ({ props, animated }) => {
    const animW = animated.has("tileWidth");
    const animH = animated.has("tileHeight");
    const animX = animated.has("offsetX");
    const animY = animated.has("offsetY");
    const animScale = animW || animH;
    const animOffset = animX || animY;
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        spatial: { includeReference: true },
        passes: [{
          id: "motion-tile",
          fragment: motionTileFragment,
          inputs: { u_signal: "signal" },
          samplers: { u_signal: { addressMode: props.edgeMode, filter: "mipmap-linear" } },
        }],
        uniforms: {
          u_scale: [props.tileWidth / 100, props.tileHeight / 100],
          u_offset: [props.offsetX / 100, props.offsetY / 100],
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(animScale || animOffset ? {
          uniformBindings: {
            ...(animScale ? {
              u_scale: {
                kind: "vec" as const,
                components: [
                  animW ? { param: "tileWidth", fallback: props.tileWidth, scale: 0.01, min: 0.05 } : Math.max(0.05, props.tileWidth / 100),
                  animH ? { param: "tileHeight", fallback: props.tileHeight, scale: 0.01, min: 0.05 } : Math.max(0.05, props.tileHeight / 100),
                ],
              },
            } : {}),
            ...(animOffset ? {
              u_offset: {
                kind: "vec" as const,
                components: [
                  animX ? { param: "offsetX", fallback: props.offsetX, scale: 0.01 } : props.offsetX / 100,
                  animY ? { param: "offsetY", fallback: props.offsetY, scale: 0.01 } : props.offsetY / 100,
                ],
              },
            } : {}),
          },
        } : {}),
      },
    };
  },
});

/** LOD-assisted radial zoom/spin blur built on automatic GPU mipmap pyramids. */
export const radialBlurEffect = defineProcess({
  id: "radial-blur",
  title: msg("effect.radialBlur.title", "Radial Blur"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    mode: p.select({
      label: msg("effect.radialBlur.mode", "Mode"),
      default: "zoom",
      display: "segments",
      options: [
        { value: "zoom", label: msg("effect.radialBlur.mode.zoom", "Zoom") },
        { value: "spin", label: msg("effect.radialBlur.mode.spin", "Spin") },
      ],
    }),
    amount: p.number({ label: msg("effect.radialBlur.amount", "Amount"), default: 24, min: 0, max: 100, step: 1, slider: true, animatable: true }),
    centerX: p.number({ label: msg("effect.radialBlur.centerX", "Center X"), default: 50, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
    centerY: p.number({ label: msg("effect.radialBlur.centerY", "Center Y"), default: 50, min: 0, max: 100, step: 0.5, unit: "%", slider: true, animatable: true }),
    samples: p.number({ label: msg("effect.radialBlur.samples", "Samples"), default: 17, min: 5, max: 33, step: 2, slider: true }),
  },
  render: ({ props, animated }) => {
    const modeVal = props.mode === "spin" ? 1 : 0;
    const animCx = animated.has("centerX");
    const animCy = animated.has("centerY");
    const animCenter = animCx || animCy;
    const animAmount = animated.has("amount");
    const maxAmount = Math.max(0, animated.numberBounds("amount", props.amount).max);
    const marginPad = maxAmount <= 0.001 ? 0 : Math.min(512, Math.ceil(maxAmount * 4));
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        precision: "rgba16f",
        bypassWhen: [{ uniform: "u_amount", threshold: 0.001 }],
        spatial: { includeReference: true },
        inputMargin: { top: marginPad, right: marginPad, bottom: marginPad, left: marginPad },
        passes: [{
          id: "radial-blur",
          fragment: radialBlurFragment,
          inputs: { u_signal: "signal" },
          samplers: { u_signal: { addressMode: "clamp-to-edge", filter: "mipmap-linear" } },
        }],
        uniforms: {
          u_center: [props.centerX / 100, props.centerY / 100],
          u_amount: props.amount,
          u_mode: modeVal,
          u_samples: Math.max(3, Math.min(33, Math.round(props.samples))),
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(animAmount || animCenter ? {
          uniformBindings: {
            ...(animAmount ? { u_amount: { param: "amount", fallback: props.amount, min: 0 } } : {}),
            ...(animCenter ? {
              u_center: {
                kind: "vec" as const,
                components: [
                  animCx ? { param: "centerX", fallback: props.centerX, scale: 0.01 } : props.centerX / 100,
                  animCy ? { param: "centerY", fallback: props.centerY, scale: 0.01 } : props.centerY / 100,
                ],
              },
            } : {}),
          },
        } : {}),
      },
    };
  },
});

/** GPU-native rgba16f persistent trail feedback built directly on `PictureShaderProgram.feedback`. */
export const trailFeedbackEffect = defineProcess({
  id: "trail-feedback",
  title: msg("effect.trailFeedback.title", "Trail Feedback"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    decay: p.number({ label: msg("effect.trailFeedback.decay", "Decay"), default: 0.85, min: 0.05, max: 0.98, step: 0.01, slider: true, animatable: true }),
    mixMode: p.select({
      label: msg("effect.trailFeedback.mixMode", "Mix mode"),
      default: "lighten",
      display: "segments",
      options: [
        { value: "lighten", label: msg("effect.trailFeedback.mixMode.lighten", "Lighten") },
        { value: "blend", label: msg("effect.trailFeedback.mixMode.blend", "Blend") },
      ],
    }),
    prerollSeconds: p.number({ label: msg("effect.trailFeedback.prerollSeconds", "Preroll window"), default: 2, min: 0, max: 6, step: 0.25, unit: "s", slider: true }),
  },
  render: ({ props, animated }) => {
    const modeVal = props.mixMode === "blend" ? 1 : 0;
    const prerollMs = Math.max(0, Math.min(10000, Math.round(props.prerollSeconds * 1000)));
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        spatial: { includeReference: true },
        inputMargin: { top: 0, right: 0, bottom: 0, left: 0 },
        precision: "rgba16f",
        feedback: {
          buffers: {
            prev: { source: "accum", precision: "rgba16f" },
          },
          preroll: { ticks: String(prerollMs), timeBase: { numerator: 1, denominator: 1000 } },
        },
        passes: [{
          id: "accum",
          fragment: trailFeedbackFragment,
          inputs: { u_signal: "signal", u_prev: "prev" },
          precision: "rgba16f",
        }],
        uniforms: {
          u_decay: props.decay,
          u_mode: modeVal,
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(animated.has("decay") ? { uniformBindings: { u_decay: "decay" } } : {}),
      },
    };
  },
});

/** Depth-guided cinema bokeh / rack-focus blur driven by on-demand 3D depth AOVs (`rgba16f`). */
export const bokehBlurEffect = defineProcess({
  id: "bokeh-blur",
  title: msg("effect.bokehBlur.title", "Bokeh Depth Blur"),
  scopes: ["item", "adjust"],
  processTiming: false,
  duration: 3,
  props: {
    focusDistance: p.number({ label: msg("effect.bokehBlur.focusDistance", "Focus distance"), default: 1200, min: 10, max: 20000, step: 10, unit: "px", slider: true, animatable: true }),
    focusRange: p.number({ label: msg("effect.bokehBlur.focusRange", "Depth of field"), default: 180, min: 0, max: 5000, step: 10, unit: "px", slider: true, animatable: true }),
    maxRadius: p.number({ label: msg("effect.bokehBlur.maxRadius", "Max bokeh radius"), default: 18, min: 0, max: 48, step: 0.5, unit: "px", slider: true, animatable: true }),
    highlightBoost: p.number({ label: msg("effect.bokehBlur.highlightBoost", "Highlight bokeh"), default: 0.4, min: 0, max: 2, step: 0.05, slider: true, animatable: true }),
    samples: p.number({ label: msg("effect.bokehBlur.samples", "Aperture samples"), default: 40, min: 16, max: 64, step: 4, slider: true }),
  },
  render: ({ props, animated }) => {
    const bindings: Record<string, string> = {};
    if (animated.has("focusDistance")) bindings.u_focusDistance = "focusDistance";
    if (animated.has("focusRange")) bindings.u_focusRange = "focusRange";
    if (animated.has("maxRadius")) bindings.u_maxRadius = "maxRadius";
    if (animated.has("highlightBoost")) bindings.u_highlightBoost = "highlightBoost";
    const maxR = Math.max(0, Math.min(64, animated.numberBounds("maxRadius", props.maxRadius).max));
    const pad = Math.ceil(maxR);
    return {
      ...(animated.any ? { controls: ["time"] } : {}),
      shader: {
        workingColorSpace: "linear-srgb",
        spatial: { includeReference: true },
        inputMargin: { top: pad, right: pad, bottom: pad, left: pad },
        bypassWhen: [{ uniform: "u_maxRadius", threshold: 0.15 }],
        precision: "rgba16f",
        aovInputs: {
          depth: { kind: "depth", input: "signal" },
        },
        passes: [
          {
            id: "coc-dilate",
            fragment: bokehCocDilateFragment,
            inputs: { u_depth: "depth" },
            samplers: {
              u_depth: { addressMode: "clamp-to-edge", filter: "nearest" },
            },
            scale: 0.5,
            precision: "rgba16f",
          },
          {
            id: "bokeh",
            fragment: bokehBlurFragment,
            inputs: { u_signal: "signal", u_depth: "depth", u_coc: "coc-dilate" },
            samplers: {
              u_signal: { addressMode: "clamp-to-edge", filter: "mipmap-linear" },
              u_depth: { addressMode: "clamp-to-edge", filter: "nearest" },
              u_coc: { addressMode: "clamp-to-edge", filter: "nearest" },
            },
            precision: "rgba16f",
          },
        ],
        uniforms: {
          u_focusDistance: props.focusDistance,
          u_focusRange: props.focusRange,
          u_maxRadius: props.maxRadius,
          u_highlightBoost: props.highlightBoost,
          u_samples: Math.max(16, Math.min(64, Math.round(props.samples))),
        },
        ...(animated.any ? { animatedParams: animated.compilePictureParams() } : {}),
        ...(Object.keys(bindings).length > 0 ? { uniformBindings: bindings } : {}),
      },
    };
  },
});

export const effectEntries = [
  blurEffect,
  chromaticEffect,
  pixelateEffect,
  motionTileEffect,
  radialBlurEffect,
  trailFeedbackEffect,
  bokehBlurEffect,
  echoEffect,
  pixelMotionBlurEffect,
  nearestReconstruction,
  frameBlendReconstruction,
  opticalFlowReconstruction,
] as const;
