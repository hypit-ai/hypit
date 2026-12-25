import { wgslFullscreenVertex } from "./webgpu-shaders.js";

/**
 * Pure WebGPU WGSL kernels for R2/R3.1 multi-scale pyramidal bidirectional optical flow,
 * GPU-resident workgroup-reduced scene-cut detection, occlusion-aware motion-compensated
 * interpolation, and McGuire workgroup-reduced tile-max / neighbor-max velocity AOV dilation.
 *
 * Heavy intermediate kernels (`feat`, `pyrDown`, `coarse`, `median`, `refine`, `smooth`,
 * `cutMetric`, `cutCombine`, `velCombine`, `velTileMax`, `velNeighborMax`) execute as `@compute`
 * passes writing directly to `rgba16float` storage textures inside batched `GPUComputePassEncoder`s.
 */

/**
 * Extract perceptual opponent-color + alpha feature pyramid base `(Y, R-G, B-Y, A)`.
 * Applies a 2x2 anti-aliased prefilter box when downsampling high-resolution inputs (`src > 1.5x dst`).
 * Opponent chroma channels preserve strong tracking contrast even on isoluminant colors.
 */
export const wgslFlowFeatureSource = `
struct FlowFeatU {
  flags: vec4<f32>, // x = isLinear (0|1), y = srcW, z = srcH, w = unused
};
@group(0) @binding(0) var<uniform> u: FlowFeatU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var srcTex: texture_2d<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_flow_feat(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(dstTex));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dims.x || coord.y >= dims.y) { return; }
  let dstDims = vec2<f32>(dims);
  let uv = (vec2<f32>(coord) + vec2<f32>(0.5)) / dstDims;
  var c: vec4<f32>;
  if (u.flags.y > dstDims.x * 1.5 || u.flags.z > dstDims.y * 1.5) {
    let q = vec2<f32>(0.25) / dstDims;
    let c00 = textureSampleLevel(srcTex, samp, clamp(uv + vec2<f32>(-q.x, -q.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
    let c10 = textureSampleLevel(srcTex, samp, clamp(uv + vec2<f32>( q.x, -q.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
    let c01 = textureSampleLevel(srcTex, samp, clamp(uv + vec2<f32>(-q.x,  q.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
    let c11 = textureSampleLevel(srcTex, samp, clamp(uv + vec2<f32>( q.x,  q.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
    c = (c00 + c10 + c01 + c11) * 0.25;
  } else {
    c = textureSampleLevel(srcTex, samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  }
  let a = clamp(c.a, 0.0, 1.0);
  var rgb = select(vec3<f32>(0.0), c.rgb / max(a, 1e-4), a > 1e-4);
  if (u.flags.x > 0.5) {
    // Perceptual compression for linear-light HDR inputs so dark/mid tones track evenly.
    let pos = max(rgb, vec3<f32>(0.0));
    rgb = sqrt(pos / (vec3<f32>(1.0) + pos));
  } else {
    rgb = clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let y = dot(rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let c1 = (rgb.r - rgb.g) * 0.5;
  let c2 = (rgb.b - y) * 0.5;
  textureStore(dstTex, coord, vec4<f32>(y * a, c1 * a, c2 * a, a));
}
`;

/** 2x Gaussian-weighted pyramid downsample for `(Y, C1, C2, A)` feature textures. */
export const wgslFlowPyrDownSource = `
struct FlowDownU {
  srcTexel: vec4<f32>, // xy = 1 / srcDims
};
@group(0) @binding(0) var<uniform> u: FlowDownU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var srcTex: texture_2d<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_flow_pyr_down(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(dstTex));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dims.x || coord.y >= dims.y) { return; }
  let uv = (vec2<f32>(coord) + vec2<f32>(0.5)) / vec2<f32>(dims);
  let t = u.srcTexel.xy;
  let c00 = textureSampleLevel(srcTex, samp, clamp(uv + vec2<f32>(-t.x, -t.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  let c10 = textureSampleLevel(srcTex, samp, clamp(uv + vec2<f32>( t.x, -t.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  let c01 = textureSampleLevel(srcTex, samp, clamp(uv + vec2<f32>(-t.x,  t.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  let c11 = textureSampleLevel(srcTex, samp, clamp(uv + vec2<f32>( t.x,  t.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  let cc  = textureSampleLevel(srcTex, samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  textureStore(dstTex, coord, cc * 0.36 + (c00 + c10 + c01 + c11) * 0.16);
}
`;

/**
 * Coarsest-level bidirectional patch matching (`[-5..5] x [-5..5]` over 3x3 patches) with
 * illumination-resilient zero-mean + raw cost and sub-pixel parabolic refinement.
 * Outputs `(fwdU, fwdV, bwdU, bwdV)` in normalized UV units.
 */
export const wgslFlowCoarseSearchSource = `
struct FlowCoarseU {
  texel: vec4<f32>, // xy = 1 / levelDims, z = searchRadius (integer <= 5)
};
@group(0) @binding(0) var<uniform> u: FlowCoarseU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var featA: texture_2d<f32>;
@group(0) @binding(4) var featB: texture_2d<f32>;

fn patchCost(
  srcTex: texture_2d<f32>,
  dstTexIn: texture_2d<f32>,
  uv: vec2<f32>,
  shiftUv: vec2<f32>,
  px: vec2<f32>,
) -> f32 {
  var pa: array<vec4<f32>, 9>;
  var pb: array<vec4<f32>, 9>;
  var meanA = 0.0;
  var meanB = 0.0;
  var k: i32 = 0;
  for (var oy: i32 = -1; oy <= 1; oy = oy + 1) {
    for (var ox: i32 = -1; ox <= 1; ox = ox + 1) {
      let off = vec2<f32>(f32(ox), f32(oy)) * px;
      let a = textureSampleLevel(srcTex, samp, clamp(uv + off, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
      let b = textureSampleLevel(dstTexIn, samp, clamp(uv + off + shiftUv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
      pa[k] = a;
      pb[k] = b;
      meanA = meanA + a.x;
      meanB = meanB + b.x;
      k = k + 1;
    }
  }
  meanA = meanA / 9.0;
  meanB = meanB / 9.0;
  var cost = 0.0;
  for (var i: i32 = 0; i < 9; i = i + 1) {
    let a = pa[i];
    let b = pb[i];
    let d = abs(a - b);
    let zmY = abs((a.x - meanA) - (b.x - meanB));
    cost = cost + (d.x * 0.55 + zmY * 0.85) + d.y * 0.9 + d.z * 0.9 + d.w * 0.8;
  }
  return cost / 9.0;
}

fn parabolicSubpixel(cNeg: f32, cMid: f32, cPos: f32) -> f32 {
  let denom = cNeg - 2.0 * cMid + cPos;
  if (denom <= 1e-5) { return 0.0; }
  return clamp(0.5 * (cNeg - cPos) / denom, -0.5, 0.5);
}

@compute @workgroup_size(8, 8, 1)
fn cs_flow_coarse(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(dstTex));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dims.x || coord.y >= dims.y) { return; }
  let uv = (vec2<f32>(coord) + vec2<f32>(0.5)) / vec2<f32>(dims);
  let px = u.texel.xy;
  let r = i32(clamp(round(u.texel.z), 1.0, 5.0));

  var bestFwd = vec2<i32>(0, 0);
  var bestFwdCost = 1e9;
  for (var dy: i32 = -5; dy <= 5; dy = dy + 1) {
    if (abs(dy) > r) { continue; }
    for (var dx: i32 = -5; dx <= 5; dx = dx + 1) {
      if (abs(dx) > r) { continue; }
      let shift = vec2<f32>(f32(dx), f32(dy)) * px;
      let tie = 0.0020 * length(vec2<f32>(f32(dx), f32(dy)));
      let c = patchCost(featA, featB, uv, shift, px) + tie;
      if (c < bestFwdCost) {
        bestFwdCost = c;
        bestFwd = vec2<i32>(dx, dy);
      }
    }
  }
  let fBase = vec2<f32>(f32(bestFwd.x), f32(bestFwd.y));
  let fMid = patchCost(featA, featB, uv, fBase * px, px);
  let fSubX = parabolicSubpixel(
    patchCost(featA, featB, uv, (fBase + vec2<f32>(-1.0, 0.0)) * px, px),
    fMid,
    patchCost(featA, featB, uv, (fBase + vec2<f32>( 1.0, 0.0)) * px, px),
  );
  let fSubY = parabolicSubpixel(
    patchCost(featA, featB, uv, (fBase + vec2<f32>(0.0, -1.0)) * px, px),
    fMid,
    patchCost(featA, featB, uv, (fBase + vec2<f32>(0.0,  1.0)) * px, px),
  );
  let fwdUv = (fBase + vec2<f32>(fSubX, fSubY)) * px;

  var bestBwd = vec2<i32>(0, 0);
  var bestBwdCost = 1e9;
  for (var dy: i32 = -5; dy <= 5; dy = dy + 1) {
    if (abs(dy) > r) { continue; }
    for (var dx: i32 = -5; dx <= 5; dx = dx + 1) {
      if (abs(dx) > r) { continue; }
      let shift = vec2<f32>(f32(dx), f32(dy)) * px;
      let tie = 0.0020 * length(vec2<f32>(f32(dx), f32(dy)));
      let c = patchCost(featB, featA, uv, shift, px) + tie;
      if (c < bestBwdCost) {
        bestBwdCost = c;
        bestBwd = vec2<i32>(dx, dy);
      }
    }
  }
  let bBase = vec2<f32>(f32(bestBwd.x), f32(bestBwd.y));
  let bMid = patchCost(featB, featA, uv, bBase * px, px);
  let bSubX = parabolicSubpixel(
    patchCost(featB, featA, uv, (bBase + vec2<f32>(-1.0, 0.0)) * px, px),
    bMid,
    patchCost(featB, featA, uv, (bBase + vec2<f32>( 1.0, 0.0)) * px, px),
  );
  let bSubY = parabolicSubpixel(
    patchCost(featB, featA, uv, (bBase + vec2<f32>(0.0, -1.0)) * px, px),
    bMid,
    patchCost(featB, featA, uv, (bBase + vec2<f32>(0.0,  1.0)) * px, px),
  );
  let bwdUv = (bBase + vec2<f32>(bSubX, bSubY)) * px;

  textureStore(dstTex, coord, vec4<f32>(fwdUv, bwdUv));
}
`;

/**
 * 3x3 component-wise integer median filter on `(fwdU, fwdV, bwdU, bwdV)` flow fields.
 * Crushes isolated coarse-level flow outliers without blurring sharp motion boundaries.
 */
export const wgslFlowMedianSource = `
struct FlowMedU {
  params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: FlowMedU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var rawFlow: texture_2d<f32>;

fn median9(arr: array<f32, 9>) -> f32 {
  var v = arr;
  for (var i: i32 = 0; i < 5; i = i + 1) {
    var minIdx = i;
    for (var j: i32 = i + 1; j < 9; j = j + 1) {
      if (v[j] < v[minIdx]) { minIdx = j; }
    }
    let tmp = v[i];
    v[i] = v[minIdx];
    v[minIdx] = tmp;
  }
  return v[4];
}

@compute @workgroup_size(8, 8, 1)
fn cs_flow_median(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dstDims = vec2<i32>(textureDimensions(dstTex));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dstDims.x || coord.y >= dstDims.y) { return; }
  let dims = vec2<i32>(textureDimensions(rawFlow, 0));
  let maxC = max(dims - vec2<i32>(1), vec2<i32>(0));
  let c = clamp(coord, vec2<i32>(0), maxC);
  var fx: array<f32, 9>;
  var fy: array<f32, 9>;
  var bx: array<f32, 9>;
  var by: array<f32, 9>;
  var k: i32 = 0;
  for (var oy: i32 = -1; oy <= 1; oy = oy + 1) {
    for (var ox: i32 = -1; ox <= 1; ox = ox + 1) {
      let s = textureLoad(rawFlow, clamp(c + vec2<i32>(ox, oy), vec2<i32>(0), maxC), 0);
      fx[k] = s.x;
      fy[k] = s.y;
      bx[k] = s.z;
      by[k] = s.w;
      k = k + 1;
    }
  }
  textureStore(dstTex, coord, vec4<f32>(median9(fx), median9(fy), median9(bx), median9(by)));
}
`;

/**
 * Edge-aware bidirectional Lucas-Kanade warping refinement step.
 * Refines both forward (`featA -> featB`) and backward (`featB -> featA`) UV flows simultaneously.
 */
export const wgslFlowRefineSource = `
struct FlowRefineU {
  texel: vec4<f32>, // xy = 1 / levelDims, z = maxStepPx, w = tikhonovLambda
};
@group(0) @binding(0) var<uniform> u: FlowRefineU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var featA: texture_2d<f32>;
@group(0) @binding(4) var featB: texture_2d<f32>;
@group(0) @binding(5) var prevFlow: texture_2d<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_flow_refine(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(dstTex));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dims.x || coord.y >= dims.y) { return; }
  let uv = (vec2<f32>(coord) + vec2<f32>(0.5)) / vec2<f32>(dims);
  let px = u.texel.xy;
  let maxStep = u.texel.z;
  let reg = u.texel.w;

  let init = textureSampleLevel(prevFlow, samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  let f0 = init.xy;
  let b0 = init.zw;
  let centerA = textureSampleLevel(featA, samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  let centerB = textureSampleLevel(featB, samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);

  // Forward refinement (A -> B)
  var fA00 = reg;
  var fA01 = 0.0;
  var fA11 = reg;
  var fB0 = 0.0;
  var fB1 = 0.0;
  for (var oy: i32 = -2; oy <= 2; oy = oy + 1) {
    for (var ox: i32 = -2; ox <= 2; ox = ox + 1) {
      let off = vec2<f32>(f32(ox), f32(oy)) * px;
      let pA = clamp(uv + off, vec2<f32>(0.0), vec2<f32>(1.0));
      let a = textureSampleLevel(featA, samp, pA, 0.0);
      let diffC = a - centerA;
      let w = exp(-dot(diffC, diffC) * 16.0 - f32(ox * ox + oy * oy) * 0.12);
      let pB = uv + off + f0;
      let b = textureSampleLevel(featB, samp, clamp(pB, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
      let gx = (
        textureSampleLevel(featB, samp, clamp(pB + vec2<f32>(px.x, 0.0), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0)
        - textureSampleLevel(featB, samp, clamp(pB - vec2<f32>(px.x, 0.0), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0)
      ) * 0.5;
      let gy = (
        textureSampleLevel(featB, samp, clamp(pB + vec2<f32>(0.0, px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0)
        - textureSampleLevel(featB, samp, clamp(pB - vec2<f32>(0.0, px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0)
      ) * 0.5;
      let dt = b - a;
      // Charbonnier robust downweighting suppresses outlier occlusions.
      let rob = w / sqrt(dot(dt, dt) + 0.0025);
      fA00 = fA00 + rob * dot(gx, gx);
      fA01 = fA01 + rob * dot(gx, gy);
      fA11 = fA11 + rob * dot(gy, gy);
      fB0 = fB0 - rob * dot(gx, dt);
      fB1 = fB1 - rob * dot(gy, dt);
    }
  }
  let fDet = fA00 * fA11 - fA01 * fA01;
  var fDelta = vec2<f32>(0.0);
  if (fDet > 1e-8) {
    let invDet = 1.0 / fDet;
    fDelta = vec2<f32>(
      (fA11 * fB0 - fA01 * fB1) * invDet,
      (-fA01 * fB0 + fA00 * fB1) * invDet,
    );
    let len = length(fDelta);
    if (len > maxStep) { fDelta = fDelta * (maxStep / len); }
  }
  let nextFwd = clamp(f0 + fDelta * px, vec2<f32>(-0.45), vec2<f32>(0.45));

  // Backward refinement (B -> A)
  var bA00 = reg;
  var bA01 = 0.0;
  var bA11 = reg;
  var bB0 = 0.0;
  var bB1 = 0.0;
  for (var oy: i32 = -2; oy <= 2; oy = oy + 1) {
    for (var ox: i32 = -2; ox <= 2; ox = ox + 1) {
      let off = vec2<f32>(f32(ox), f32(oy)) * px;
      let pB = clamp(uv + off, vec2<f32>(0.0), vec2<f32>(1.0));
      let b = textureSampleLevel(featB, samp, pB, 0.0);
      let diffC = b - centerB;
      let w = exp(-dot(diffC, diffC) * 16.0 - f32(ox * ox + oy * oy) * 0.12);
      let pA = uv + off + b0;
      let a = textureSampleLevel(featA, samp, clamp(pA, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
      let gx = (
        textureSampleLevel(featA, samp, clamp(pA + vec2<f32>(px.x, 0.0), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0)
        - textureSampleLevel(featA, samp, clamp(pA - vec2<f32>(px.x, 0.0), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0)
      ) * 0.5;
      let gy = (
        textureSampleLevel(featA, samp, clamp(pA + vec2<f32>(0.0, px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0)
        - textureSampleLevel(featA, samp, clamp(pA - vec2<f32>(0.0, px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0)
      ) * 0.5;
      let dt = a - b;
      let rob = w / sqrt(dot(dt, dt) + 0.0025);
      bA00 = bA00 + rob * dot(gx, gx);
      bA01 = bA01 + rob * dot(gx, gy);
      bA11 = bA11 + rob * dot(gy, gy);
      bB0 = bB0 - rob * dot(gx, dt);
      bB1 = bB1 - rob * dot(gy, dt);
    }
  }
  let bDet = bA00 * bA11 - bA01 * bA01;
  var bDelta = vec2<f32>(0.0);
  if (bDet > 1e-8) {
    let invDet = 1.0 / bDet;
    bDelta = vec2<f32>(
      (bA11 * bB0 - bA01 * bB1) * invDet,
      (-bA01 * bB0 + bA00 * bB1) * invDet,
    );
    let len = length(bDelta);
    if (len > maxStep) { bDelta = bDelta * (maxStep / len); }
  }
  let nextBwd = clamp(b0 + bDelta * px, vec2<f32>(-0.45), vec2<f32>(0.45));

  textureStore(dstTex, coord, vec4<f32>(nextFwd, nextBwd));
}
`;

/**
 * Joint bilateral edge-preserving flow smoothing.
 * Propagates accurate edge motion into flat object interiors without bleeding across silhouettes.
 */
export const wgslFlowSmoothSource = `
struct FlowSmoothU {
  texel: vec4<f32>, // xy = 1 / levelDims, z = colorSigmaInv, w = spatialSigmaInv
};
@group(0) @binding(0) var<uniform> u: FlowSmoothU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var featA: texture_2d<f32>;
@group(0) @binding(4) var featB: texture_2d<f32>;
@group(0) @binding(5) var rawFlow: texture_2d<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_flow_smooth(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(dstTex));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dims.x || coord.y >= dims.y) { return; }
  let uv = (vec2<f32>(coord) + vec2<f32>(0.5)) / vec2<f32>(dims);
  let px = u.texel.xy;
  let cInv = u.texel.z;
  let sInv = u.texel.w;

  let centerA = textureSampleLevel(featA, samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
  let centerB = textureSampleLevel(featB, samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);

  var sumFwd = vec2<f32>(0.0);
  var wFwd = 0.0;
  var sumBwd = vec2<f32>(0.0);
  var wBwd = 0.0;

  for (var oy: i32 = -2; oy <= 2; oy = oy + 1) {
    for (var ox: i32 = -2; ox <= 2; ox = ox + 1) {
      let qUv = clamp(uv + vec2<f32>(f32(ox), f32(oy)) * px, vec2<f32>(0.0), vec2<f32>(1.0));
      let f = textureSampleLevel(rawFlow, samp, qUv, 0.0);
      let dA = textureSampleLevel(featA, samp, qUv, 0.0) - centerA;
      let dB = textureSampleLevel(featB, samp, qUv, 0.0) - centerB;
      let sp = f32(ox * ox + oy * oy) * sInv;
      let wa = exp(-dot(dA, dA) * cInv - sp);
      let wb = exp(-dot(dB, dB) * cInv - sp);
      sumFwd = sumFwd + f.xy * wa;
      wFwd = wFwd + wa;
      sumBwd = sumBwd + f.zw * wb;
      wBwd = wBwd + wb;
    }
  }
  textureStore(dstTex, coord, vec4<f32>(sumFwd / max(wFwd, 1e-5), sumBwd / max(wBwd, 1e-5)));
}
`;

/**
 * 1x1 GPU-resident scene-cut metric pass using an 8x8 workgroup parallel tree reduction
 * (zero CPU readback, 64 parallel threads, single-fetch NCC + warping gain + FB consistency).
 * Output at (0, 0): `(cutFlag, meanWarpedErr, meanRawErr, meanFbErr)`.
 */
export const wgslFlowCutMetricSource = `
struct FlowCutU {
  params: vec4<f32>, // x = lowCutThreshold, y = highCutThreshold, z = flowW, w = flowH
};
@group(0) @binding(0) var<uniform> u: FlowCutU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var featA: texture_2d<f32>;
@group(0) @binding(4) var featB: texture_2d<f32>;
@group(0) @binding(5) var flowTex: texture_2d<f32>;

var<workgroup> shMetrics: array<vec4<f32>, 64>; // (warpErr, rawErr, fbErr, mag) * visW
var<workgroup> shSumA: array<vec4<f32>, 64>;    // (a.xyz * visW, visW)
var<workgroup> shSumBW: array<vec3<f32>, 64>;   // (bWarp.xyz * visW)
var<workgroup> shStats: array<vec3<f32>, 64>;   // (varA, varB, cov) * visW

@compute @workgroup_size(8, 8, 1)
fn cs_flow_cut(@builtin(local_invocation_id) lid: vec3<u32>) {
  let idx = lid.y * 8u + lid.x;
  let uv = (vec2<f32>(f32(lid.x), f32(lid.y)) + vec2<f32>(0.5)) / 8.0;
  let a = textureSampleLevel(featA, samp, uv, 0.0);
  let f = textureSampleLevel(flowTex, samp, uv, 0.0);
  let bRaw = textureSampleLevel(featB, samp, uv, 0.0);
  let wUv = clamp(uv + f.xy, vec2<f32>(0.0), vec2<f32>(1.0));
  let bWarp = textureSampleLevel(featB, samp, wUv, 0.0);
  let bFlow = textureSampleLevel(flowTex, samp, wUv, 0.0).zw;

  let visW = clamp(max(max(a.w, bWarp.w), bRaw.w), 0.0, 1.0);
  let dw = abs(a - bWarp);
  let dr = abs(a - bRaw);
  let warpErr = dw.x + (dw.y + dw.z) * 1.2 + dw.w * 0.5;
  let rawErr = dr.x + (dr.y + dr.z) * 1.2 + dr.w * 0.5;
  let flowDims = max(vec2<f32>(u.params.z, u.params.w), vec2<f32>(1.0));
  let fPx = f.xy * flowDims;
  let bPx = bFlow * flowDims;
  let fbErr = length(fPx + bPx) / max(length(fPx), 2.5);
  let mag = (length(a.xyz) + length(bWarp.xyz)) * 0.5;

  shMetrics[idx] = vec4<f32>(warpErr, rawErr, fbErr, mag) * visW;
  shSumA[idx] = vec4<f32>(a.xyz * visW, visW);
  shSumBW[idx] = bWarp.xyz * visW;
  workgroupBarrier();

  for (var stride: u32 = 32u; stride > 0u; stride = stride >> 1u) {
    if (idx < stride) {
      shMetrics[idx] = shMetrics[idx] + shMetrics[idx + stride];
      shSumA[idx] = shSumA[idx] + shSumA[idx + stride];
      shSumBW[idx] = shSumBW[idx] + shSumBW[idx + stride];
    }
    workgroupBarrier();
  }

  let totalW = shSumA[0].w;
  let safeW = max(totalW, 1e-4);
  let meanA = shSumA[0].xyz / safeW;
  let meanBW = shSumBW[0] / safeW;
  let da = a.xyz - meanA;
  let db = bWarp.xyz - meanBW;
  shStats[idx] = vec3<f32>(dot(da, da), dot(db, db), dot(da, db)) * visW;
  workgroupBarrier();

  for (var stride: u32 = 32u; stride > 0u; stride = stride >> 1u) {
    if (idx < stride) {
      shStats[idx] = shStats[idx] + shStats[idx + stride];
    }
    workgroupBarrier();
  }

  if (idx == 0u) {
    if (totalW <= 1e-4) {
      textureStore(dstTex, vec2<i32>(0, 0), vec4<f32>(0.0));
      return;
    }
    let totals = shMetrics[0];
    let mWarp = totals.x / safeW;
    let mRaw = totals.y / safeW;
    let mFb = totals.z / safeW;
    let meanMag = totals.w / safeW;
    let varA = shStats[0].x;
    let varB = shStats[0].y;
    let cov = shStats[0].z;
    let stdA = sqrt(varA / safeW);
    let stdB = sqrt(varB / safeW);
    let minStd = min(stdA, stdB);
    let maxStd = max(stdA, stdB);
    let hasTexture = minStd > 0.010;
    let ncc = select(0.0, clamp(cov / max(sqrt(varA * varB), 1e-5), -1.0, 1.0), hasTexture);
    let structErr = 1.0 - max(ncc, 0.0);
    let relGain = mWarp / max(mRaw, 0.015);
    // Textured scenes: require structural mismatch + poor warping gain (global flashes have high NCC -> ~0 cut).
    let texCut = select(0.0, smoothstep(0.42, 0.70, structErr) * smoothstep(0.55, 0.85, relGain), hasTexture);
    // High absolute error with structural/FB breakdown.
    let rawCut = smoothstep(u.params.x, u.params.y, mWarp) * smoothstep(0.35, 0.75, max(structErr, mFb * 0.55));
    // Textured-to-flat (e.g. cut to dark/black) or flat-to-flat hard color cut.
    let texToFlatCut = select(
      0.0,
      smoothstep(0.45, 0.85, mWarp / max(meanMag, 0.04)) * smoothstep(0.010, 0.025, maxStd),
      !hasTexture && maxStd > 0.010,
    );
    let flatCut = select(0.0, smoothstep(0.12, 0.25, mWarp), !hasTexture && maxStd <= 0.010);
    let cutFlag = clamp(max(max(texCut, rawCut), max(texToFlatCut, flatCut)), 0.0, 1.0);
    textureStore(dstTex, vec2<i32>(0, 0), vec4<f32>(cutFlag, mWarp, mRaw, mFb));
  }
}
`;

/**
 * Combine `cutPrev` and `cutNext` 1x1 scene-cut metrics for centered velocity AOVs inside the
 * same GPUComputePassEncoder so both adjacent boundaries are reflected accurately.
 */
export const wgslCutCombineSource = `
struct CutCombineU {
  flags: vec4<f32>, // x = hasPrev (0|1), y = hasNext (0|1)
};
@group(0) @binding(0) var<uniform> u: CutCombineU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var cutPrevTex: texture_2d<f32>;
@group(0) @binding(4) var cutNextTex: texture_2d<f32>;

@compute @workgroup_size(1, 1, 1)
fn cs_cut_combine() {
  let hasPrev = u.flags.x > 0.5;
  let hasNext = u.flags.y > 0.5;
  var out = vec4<f32>(0.0);
  if (hasPrev && hasNext) {
    let cp = textureLoad(cutPrevTex, vec2<i32>(0, 0), 0);
    let cn = textureLoad(cutNextTex, vec2<i32>(0, 0), 0);
    out = max(cp, cn);
  } else if (hasNext) {
    out = textureLoad(cutNextTex, vec2<i32>(0, 0), 0);
  } else if (hasPrev) {
    out = textureLoad(cutPrevTex, vec2<i32>(0, 0), 0);
  }
  textureStore(dstTex, vec2<i32>(0, 0), out);
}
`;

/**
 * Bidirectional occlusion-aware motion-compensated frame synthesis (`optical-flow` reconstruction).
 * Evaluates fixed-point midpoint trajectories in the NF-3 perceptual domain (matching flow features)
 * while blending the untouched source radiometry (sRGB or linear HDR) with occlusion weighting.
 */
export const wgslOpticalFlowInterpSource = `${wgslFullscreenVertex}
struct FlowInterpU {
  params: vec4<f32>, // x = alpha in (0, 1), y = flowTexelX, z = flowTexelY, w = isLinear (0|1)
};
@group(0) @binding(0) var<uniform> u: FlowInterpU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var texA: texture_2d<f32>;
@group(0) @binding(3) var texB: texture_2d<f32>;
@group(0) @binding(4) var flowTex: texture_2d<f32>;
@group(0) @binding(5) var cutTex: texture_2d<f32>;

fn toPerceptual(c: vec4<f32>, isLinear: f32) -> vec4<f32> {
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

fn evalCandidate(uv: vec2<f32>, v: vec2<f32>, alpha: f32, isLinear: f32, flowDims: vec2<f32>) -> f32 {
  let p0 = clamp(uv - alpha * v, vec2<f32>(0.0), vec2<f32>(1.0));
  let p1 = clamp(uv + (1.0 - alpha) * v, vec2<f32>(0.0), vec2<f32>(1.0));
  let c0 = toPerceptual(textureSampleLevel(texA, samp, p0, 0.0), isLinear);
  let c1 = toPerceptual(textureSampleLevel(texB, samp, p1, 0.0), isLinear);
  let d = abs(c0 - c1);
  // Subtle preference for moving foreground when perceptual photometric error is near-identical (isotropic flow pixels).
  let fgBias = select(0.0, -0.004, length(v * flowDims) > 0.75);
  return d.r * 0.35 + d.g * 0.45 + d.b * 0.20 + d.a * 0.5 + fgBias;
}

@fragment fn fs_flow_interp(in: FullOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let alpha = clamp(u.params.x, 0.0, 1.0);
  let isLinear = u.params.w;
  let flowDims = vec2<f32>(1.0) / max(u.params.yz, vec2<f32>(1e-5));
  let cutInfo = textureSampleLevel(cutTex, samp, vec2<f32>(0.5), 0.0);
  if (cutInfo.x > 0.5) {
    if (alpha < 0.5) { return textureSampleLevel(texA, samp, uv, 0.0); }
    return textureSampleLevel(texB, samp, uv, 0.0);
  }

  let fHere = textureSampleLevel(flowTex, samp, uv, 0.0);
  // Trace candidate 1: forward flow from frame A landing on (uv, alpha)
  var v1 = fHere.xy;
  v1 = textureSampleLevel(flowTex, samp, clamp(uv - alpha * v1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  v1 = textureSampleLevel(flowTex, samp, clamp(uv - alpha * v1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;

  // Trace candidate 2: backward flow from frame B passing through (uv, alpha)
  var v2 = -fHere.zw;
  v2 = -textureSampleLevel(flowTex, samp, clamp(uv + (1.0 - alpha) * v2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  v2 = -textureSampleLevel(flowTex, samp, clamp(uv + (1.0 - alpha) * v2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;

  // Cross-traced and static background candidates cover leading/trailing disocclusion zones
  let v3 = 0.5 * (v1 + v2);
  let v4 = textureSampleLevel(flowTex, samp, clamp(uv - alpha * v2, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  let v5 = -textureSampleLevel(flowTex, samp, clamp(uv + (1.0 - alpha) * v1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  let v6 = vec2<f32>(0.0);

  var bestV = v1;
  var bestErr = evalCandidate(uv, v1, alpha, isLinear, flowDims);

  let e2 = evalCandidate(uv, v2, alpha, isLinear, flowDims);
  if (e2 < bestErr) { bestErr = e2; bestV = v2; }
  let e3 = evalCandidate(uv, v3, alpha, isLinear, flowDims);
  if (e3 < bestErr) { bestErr = e3; bestV = v3; }
  let e4 = evalCandidate(uv, v4, alpha, isLinear, flowDims);
  if (e4 < bestErr) { bestErr = e4; bestV = v4; }
  let e5 = evalCandidate(uv, v5, alpha, isLinear, flowDims);
  if (e5 < bestErr) { bestErr = e5; bestV = v5; }
  let e6 = evalCandidate(uv, v6, alpha, isLinear, flowDims);
  if (e6 < bestErr) { bestErr = e6; bestV = v6; }

  let p0 = clamp(uv - alpha * bestV, vec2<f32>(0.0), vec2<f32>(1.0));
  let p1 = clamp(uv + (1.0 - alpha) * bestV, vec2<f32>(0.0), vec2<f32>(1.0));
  let c0 = textureSampleLevel(texA, samp, p0, 0.0);
  let c1 = textureSampleLevel(texB, samp, p1, 0.0);

  // Forward-backward consistency at warped endpoints in isotropic pixel space detects occlusion vs disocclusion.
  let f0 = textureSampleLevel(flowTex, samp, p0, 0.0).xy;
  let bAt0 = textureSampleLevel(flowTex, samp, clamp(p0 + f0, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).zw;
  let f0Px = f0 * flowDims;
  let bAt0Px = bAt0 * flowDims;
  let occ0 = smoothstep(0.35, 1.15, length(f0Px + bAt0Px) / max(length(f0Px), 2.0));

  let b1 = textureSampleLevel(flowTex, samp, p1, 0.0).zw;
  let fAt1 = textureSampleLevel(flowTex, samp, clamp(p1 + b1, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).xy;
  let b1Px = b1 * flowDims;
  let fAt1Px = fAt1 * flowDims;
  let occ1 = smoothstep(0.35, 1.15, length(b1Px + fAt1Px) / max(length(b1Px), 2.0));

  let vis0 = 1.0 - occ0 * 0.92;
  let vis1 = 1.0 - occ1 * 0.92;
  let w0 = (1.0 - alpha) * vis0;
  let w1 = alpha * vis1;
  let wSum = max(w0 + w1, 1e-5);
  return (c0 * w0 + c1 * w1) / wSum;
}
`;

/**
 * Combine centered velocity from `(prev -> curr)` and `(curr -> next)` optical flow fields
 * with scene-cut protection and aspect-accurate logical-pixel `maxRadius` clamping.
 * Output: `(halfVelU, halfVelV, speedFlowPx, valid)`.
 */
export const wgslVelCombineSource = `
struct VelCombineU {
  params: vec4<f32>, // x = halfExposureScale, y = maxRadiusLogicalPx, z = flowW, w = flowH
  flags: vec4<f32>,  // x = hasPrev (0|1), y = hasNext (0|1), z = regionW, w = regionH
};
@group(0) @binding(0) var<uniform> u: VelCombineU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var flowPrevTex: texture_2d<f32>; // prev -> curr (zw = curr -> prev)
@group(0) @binding(4) var flowNextTex: texture_2d<f32>; // curr -> next (xy = curr -> next)
@group(0) @binding(5) var cutPrevTex: texture_2d<f32>;
@group(0) @binding(6) var cutNextTex: texture_2d<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_vel_combine(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(dstTex));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dims.x || coord.y >= dims.y) { return; }
  let uv = clamp((vec2<f32>(coord) + vec2<f32>(0.5)) / vec2<f32>(dims), vec2<f32>(0.0), vec2<f32>(1.0));
  let hasPrev = u.flags.x > 0.5 && textureSampleLevel(cutPrevTex, samp, vec2<f32>(0.5), 0.0).x < 0.5;
  let hasNext = u.flags.y > 0.5 && textureSampleLevel(cutNextTex, samp, vec2<f32>(0.5), 0.0).x < 0.5;

  var vel = vec2<f32>(0.0);
  if (hasPrev && hasNext) {
    // flowPrevTex.zw is curr->prev, so -flowPrevTex.zw is forward motion into curr; flowNextTex.xy is motion out of curr.
    let vIn = -textureSampleLevel(flowPrevTex, samp, uv, 0.0).zw;
    let vOut = textureSampleLevel(flowNextTex, samp, uv, 0.0).xy;
    vel = 0.5 * (vIn + vOut);
  } else if (hasNext) {
    vel = textureSampleLevel(flowNextTex, samp, uv, 0.0).xy;
  } else if (hasPrev) {
    vel = -textureSampleLevel(flowPrevTex, samp, uv, 0.0).zw;
  }

  let halfVelUv = vel * u.params.x;
  let flowDims = vec2<f32>(u.params.z, u.params.w);
  let regionDims = max(vec2<f32>(u.flags.z, u.flags.w), vec2<f32>(1.0));
  let logicalSpeed = length(halfVelUv * regionDims);
  let maxR = max(u.params.y, 0.0);
  var clampedUv = halfVelUv;
  if (maxR <= 0.001) {
    clampedUv = vec2<f32>(0.0);
  } else if (logicalSpeed > maxR) {
    clampedUv = halfVelUv * (maxR / logicalSpeed);
  }
  let clampedFlowSpeed = length(clampedUv * flowDims);
  textureStore(dstTex, coord, vec4<f32>(clampedUv, clampedFlowSpeed, select(0.0, 1.0, hasPrev || hasNext)));
}
`;

/**
 * McGuire tile-max velocity reduction using a 16x16 (256-thread) workgroup parallel tree reduction
 * with exact integer `textureLoad` (zero linear vector cancellation, full-tile coverage).
 */
export const wgslVelTileMaxSource = `
struct VelTileU {
  params: vec4<f32>, // xy = 1 / flowDims, z = tileSize (<= 16), w = unused
};
@group(0) @binding(0) var<uniform> u: VelTileU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var velTex: texture_2d<f32>;

var<workgroup> shBest: array<vec4<f32>, 256>;

@compute @workgroup_size(16, 16, 1)
fn cs_vel_tile_max(
  @builtin(workgroup_id) wgId: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let idx = lid.y * 16u + lid.x;
  let tile = i32(clamp(round(u.params.z), 1.0, 16.0));
  let velDims = vec2<i32>(textureDimensions(velTex, 0));
  let maxC = max(velDims - vec2<i32>(1), vec2<i32>(0));
  let basePx = vec2<i32>(wgId.xy) * tile;
  let lx = i32(lid.x);
  let ly = i32(lid.y);
  var val = vec4<f32>(0.0);
  if (lx < tile && ly < tile) {
    let c = clamp(basePx + vec2<i32>(lx, ly), vec2<i32>(0), maxC);
    val = textureLoad(velTex, c, 0);
  }
  shBest[idx] = val;
  workgroupBarrier();

  for (var stride: u32 = 128u; stride > 0u; stride = stride >> 1u) {
    if (idx < stride) {
      let cand = shBest[idx + stride];
      if (cand.z > shBest[idx].z) {
        shBest[idx] = cand;
      }
    }
    workgroupBarrier();
  }

  if (idx == 0u) {
    let dstDims = vec2<i32>(textureDimensions(dstTex));
    let outCoord = vec2<i32>(wgId.xy);
    if (outCoord.x < dstDims.x && outCoord.y < dstDims.y) {
      textureStore(dstTex, outCoord, shBest[0]);
    }
  }
}
`;

/** McGuire neighbor-max velocity dilation using integer textureLoad (zero linear vector cancellation). */
export const wgslVelNeighborMaxSource = `
struct VelNeighU {
  params: vec4<f32>, // xy = 1 / tileDims, z = tileRadius (1..8)
};
@group(0) @binding(0) var<uniform> u: VelNeighU;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var dstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var tileTex: texture_2d<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_vel_neighbor_max(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dstDims = vec2<i32>(textureDimensions(dstTex));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dstDims.x || coord.y >= dstDims.y) { return; }
  let tileDims = vec2<i32>(textureDimensions(tileTex, 0));
  let maxC = max(tileDims - vec2<i32>(1), vec2<i32>(0));
  let tc = clamp(coord, vec2<i32>(0), maxC);
  let r = i32(clamp(round(u.params.z), 1.0, 8.0));
  var best = vec4<f32>(0.0);
  for (var dy: i32 = -r; dy <= r; dy = dy + 1) {
    for (var dx: i32 = -r; dx <= r; dx = dx + 1) {
      let s = textureLoad(tileTex, clamp(tc + vec2<i32>(dx, dy), vec2<i32>(0), maxC), 0);
      if (s.z > best.z) { best = s; }
    }
  }
  textureStore(dstTex, coord, best);
}
`;
