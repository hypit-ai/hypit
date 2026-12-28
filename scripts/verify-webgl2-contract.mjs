#!/usr/bin/env node
/**
 * Deterministic WebGL 2 Backend Contract, Bundle Isolation, WGSL Translation & Policy Matrix Gate.
 *
 * Runs in < 3s (zero browser launch; complements AST boundary checks in `scripts/check-arch.mjs`):
 *   1. Single-Owner Regex & Isolation Verification:
 *      - Zero duplicate software-GPU regex outside Layer 1 `packages/picture-program/src/backend-policy.ts`.
 *      - Zero `@luma.gl` imports anywhere in `packages/picture-program/src/`.
 *      - Zero `navigator.gpu.requestAdapter()` in `packages/studio/src/`.
 *   2. Strict Built Bundle & Versioned Asset Isolation:
 *      - `picture-worker.js` contains ZERO WebGL 2 / `naga-wasm` runtime code.
 *      - `picture-webgl2-backend.js` contains ZERO WebGPU / `navigator.gpu` / `GPUExternalTexture` code.
 *      - `naga_bg.wasm` has valid WebAssembly magic bytes and immutable cacheability only for matching `nagaWasmHash`.
 *   3. 100% WGSL -> GLSL ES 300 Translation Contract via Shipped `naga-wasm`:
 *      - All 19 built-in shaders in `builtin-shaders.ts` (including YUV, PNG16, `fs_pack16`, `poly3d_depth`, `rgb_transfer`).
 *      - All 13 `@fragment` optical-flow kernels in `optical-flow-shaders.ts`.
 *      - All `@hypit/motion-fine` and `@hypit/color-fine` WGSL fragment shaders.
 *      - Synthetic custom WGSL shader covering every `wgsl-params.ts` type, custom samplers, and common helpers.
 *   4. Multi-Adapter Backend Policy, Runtime-Config Schema, WARP Host Classifier & VRAM Budget Matrix:
 *      - `compareDriverVersions`, `preselectBackendBeforeWebGpu`, `decideCompositorBackend` (including dual-GPU
 *        Intel + NVIDIA laptops and single-Intel legacy/fixed drivers), `parsePictureRuntimeConfig`,
 *        `needsUndoBt709Apple`, `classifyGpuProfile`, `computeGpuCacheBudgetBytes`, and `isSoftwareOnlyHostGpu`.
 */
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const picPkgRoot = join(repoRoot, "packages/picture-program");
const renderLocalRoot = join(repoRoot, "packages/render-local");

function assert(condition, message) {
  if (!condition) throw new Error(`CONTRACT VIOLATION: ${message}`);
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, "$1");
}

async function listTsFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listTsFiles(full)));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// 1. Single-Owner Regex & Source Hygiene Checks
// ---------------------------------------------------------------------------
console.log("[1/4] Checking single-owner policy regex & zero-luma source hygiene...");

const studioFiles = await listTsFiles(join(repoRoot, "packages/studio/src"));
for (const file of studioFiles) {
  const code = stripComments(await readFile(file, "utf8"));
  const rel = relative(repoRoot, file);
  assert(!/requestAdapter\s*\(/u.test(code), `${rel}: Studio must never call navigator.gpu.requestAdapter()`);
  assert(!/swiftshader\|llvmpipe/iu.test(code), `${rel}: duplicate software GPU regex found; import isSoftwareGpuText from @hypit/picture-program`);
}

const allPicSrcFiles = await listTsFiles(join(picPkgRoot, "src"));
for (const file of allPicSrcFiles) {
  const rel = relative(picPkgRoot, file).replace(/\\/gu, "/");
  const code = stripComments(await readFile(file, "utf8"));
  assert(!/@luma\.gl/u.test(code), `packages/picture-program/${rel}: forbidden @luma.gl reference`);
  if (rel === "src/backend-policy.ts") continue;
  assert(!/swiftshader\|llvmpipe/iu.test(code), `packages/picture-program/${rel}: duplicate software GPU regex found outside src/backend-policy.ts`);
}

console.log(`  PASS source hygiene (${allPicSrcFiles.length} picture-program + ${studioFiles.length} studio files)`);

// ---------------------------------------------------------------------------
// 2. Built Bundle & Versioned WASM Asset Isolation
// ---------------------------------------------------------------------------
console.log("[2/4] Checking built Worker / WebGL 2 bundle & versioned asset isolation...");

const runtimeAssetsMod = await import(pathToFileURL(join(picPkgRoot, "dist/runtime-assets-node.js")).href);
const runtimeMetaMod = await import(pathToFileURL(join(picPkgRoot, "dist/picture-runtime.js")).href);
const workerAsset = runtimeAssetsMod.resolvePictureRuntimeAsset("picture-worker.js");
const webgl2Asset = runtimeAssetsMod.resolvePictureRuntimeAsset("picture-webgl2-backend.js");
const wasmAsset = runtimeAssetsMod.resolvePictureRuntimeAsset("naga_bg.wasm");
const versionedWasmAsset = runtimeAssetsMod.resolvePictureRuntimeAsset("naga_bg.wasm", runtimeMetaMod.nagaWasmHash);
const staleWasmAsset = runtimeAssetsMod.resolvePictureRuntimeAsset("naga_bg.wasm", "000000000000");

assert(workerAsset && workerAsset.body.byteLength > 10_000, "picture-worker.js runtime asset missing or empty");
assert(webgl2Asset && webgl2Asset.body.byteLength > 10_000, "picture-webgl2-backend.js runtime asset missing or empty");
assert(wasmAsset && wasmAsset.body.byteLength > 100_000, "naga_bg.wasm runtime asset missing or empty");
assert(typeof runtimeMetaMod.nagaWasmHash === "string" && /^[0-9a-f]{12}$/u.test(runtimeMetaMod.nagaWasmHash),
  `Invalid nagaWasmHash: ${JSON.stringify(runtimeMetaMod.nagaWasmHash)}`);
assert(wasmAsset.cacheable === false, "Unversioned naga_bg.wasm must not be marked immutable-cacheable");
assert(versionedWasmAsset && versionedWasmAsset.cacheable === true, "Current-hash naga_bg.wasm must be cacheable");
assert(staleWasmAsset && staleWasmAsset.cacheable === false, "Mismatched-hash naga_bg.wasm must not be cacheable");
assert(
  wasmAsset.body[0] === 0x00 && wasmAsset.body[1] === 0x61 && wasmAsset.body[2] === 0x73 && wasmAsset.body[3] === 0x6d,
  "naga_bg.wasm does not start with valid WebAssembly magic bytes",
);

const workerText = workerAsset.body.toString("utf8");
for (const token of ["@luma.gl", "webgl2Adapter", "naga-wasm", "translateWgslToGlsl300", "function createWebGl2Backend(", "ensureNagaTranslatorReady"]) {
  assert(!workerText.includes(token), `picture-worker.js leaked WebGL 2 runtime code (${token})`);
}

const webgl2Text = webgl2Asset.body.toString("utf8");
for (const token of ["navigator.gpu", "createWebGpuBackend", "GPUExternalTexture", "importExternalTexture", "@luma.gl", "webgl2Adapter"]) {
  assert(!webgl2Text.includes(token), `picture-webgl2-backend.js leaked forbidden code (${token})`);
}

console.log(
  `  PASS bundle isolation (worker=${(workerAsset.body.byteLength / 1024).toFixed(1)} KiB, `
  + `webgl2=${(webgl2Asset.body.byteLength / 1024).toFixed(1)} KiB, `
  + `wasm=${(wasmAsset.body.byteLength / 1024).toFixed(1)} KiB, hash=${runtimeMetaMod.nagaWasmHash})`,
);

// ---------------------------------------------------------------------------
// 3. 100% WGSL -> GLSL ES 300 Translation Contract via Shipped naga-wasm
// ---------------------------------------------------------------------------
console.log("[3/4] Translating all built-in, optical-flow, motion-fine, color-fine, and synthetic WGSL via naga-wasm...");

const picRequire = createRequire(join(picPkgRoot, "package.json"));
const naga = await import(pathToFileURL(picRequire.resolve("naga-wasm")).href);
await naga.init({ module_or_path: wasmAsset.body });

function verifyWgslPair(label, wgsl, vsEntry, fsEntry) {
  const vs = naga.translate({
    from: "wgsl",
    to: "glsl",
    source: wgsl,
    writeOptions: { version: "300 es", stage: "vertex", entryPoint: vsEntry, flags: { adjustCoordinateSpace: true } },
  });
  const fs = naga.translate({
    from: "wgsl",
    to: "glsl",
    source: wgsl,
    writeOptions: { version: "300 es", stage: "fragment", entryPoint: fsEntry, flags: { adjustCoordinateSpace: true } },
  });
  assert(vs.code.includes("#version 300 es"), `${label}: vertex GLSL missing #version 300 es`);
  assert(fs.code.includes("#version 300 es"), `${label}: fragment GLSL missing #version 300 es`);
}

const shadersMod = await import(pathToFileURL(join(picPkgRoot, "dist/builtin-shaders.js")).href);
const flowMod = await import(pathToFileURL(join(picPkgRoot, "dist/optical-flow-shaders.js")).href);
const commonMod = await import(pathToFileURL(join(picPkgRoot, "dist/wgsl-common.js")).href);

const builtinShaders = [
  ["blit2d", shadersMod.wgslBlit2dSource, "vs_blit", "fs_blit"],
  ["poly3d", shadersMod.wgslPoly3dSource, "vs_poly3d", "fs_poly3d"],
  ["poly3dDepth", shadersMod.wgslPoly3dDepthSource, "vs_poly3d_depth", "fs_poly3d_depth"],
  ["videoNorm2d", shadersMod.wgslVideoNorm2dSource, "vs_full", "fs_video_norm"],
  ["videoNormYuv", shadersMod.wgslVideoNormYuvSource, "vs_full", "fs_video_norm_yuv"],
  ["imageNorm16", shadersMod.wgslImageNorm16Source, "vs_full", "fs_image_norm16"],
  ["rgbaPack", shadersMod.wgslRgbaPackSource, "vs_full", "fs_pack"],
  ["rgbaPack16", shadersMod.wgslRgbaPack16Source, "vs_full", "fs_pack16"],
  ["colorSpaceConvert", shadersMod.wgslColorSpaceConvertSource, "vs_full", "fs_cs_convert"],
  ["blend", shadersMod.wgslBlendSource, "vs_full", "fs_blend"],
  ["alphaMix", shadersMod.wgslAlphaMixSource, "vs_full", "fs_alpha_mix"],
  ["gaussianBlur", shadersMod.wgslGaussianBlurSource, "vs_full", "fs_blur"],
  ["border", shadersMod.wgslBorderSource, "vs_full", "fs_border"],
  ["shadowComp", shadersMod.wgslShadowCompositeSource, "vs_full", "fs_shadow_comp"],
  ["dissolve", shadersMod.wgslDissolveSource, "vs_full", "fs_dissolve"],
  ["rgbTransfer", shadersMod.wgslRgbTransferSource, "vs_full", "fs_rgb_transfer"],
  ["detailBlur", shadersMod.wgslDetailBlurSource, "vs_full", "fs_detail_blur"],
  ["detail", shadersMod.wgslDetailSource, "vs_full", "fs_detail"],
  ["mipDownsample", shadersMod.wgslMipDownsampleSource, "vs_full", "fs_mip_downsample"],
];

const opticalFlowShaders = [
  ["flow:feature", flowMod.wgslFlowFeatureSource, "vs_full", "fs_flow_feat"],
  ["flow:pyrDown", flowMod.wgslFlowPyrDownSource, "vs_full", "fs_flow_pyr_down"],
  ["flow:coarse", flowMod.wgslFlowCoarseSearchSource, "vs_full", "fs_flow_coarse"],
  ["flow:median", flowMod.wgslFlowMedianSource, "vs_full", "fs_flow_median"],
  ["flow:refine", flowMod.wgslFlowRefineSource, "vs_full", "fs_flow_refine"],
  ["flow:smooth", flowMod.wgslFlowSmoothSource, "vs_full", "fs_flow_smooth"],
  ["flow:cutMetric", flowMod.wgslFlowCutMetricSource, "vs_full", "fs_flow_cut"],
  ["flow:cutCombine", flowMod.wgslCutCombineSource, "vs_full", "fs_cut_combine"],
  ["flow:velCombine", flowMod.wgslVelCombineSource, "vs_full", "fs_vel_combine"],
  ["flow:velTileMaxH", flowMod.wgslVelTileMaxHSource, "vs_full", "fs_vel_tile_max_h"],
  ["flow:velTileMaxV", flowMod.wgslVelTileMaxVSource, "vs_full", "fs_vel_tile_max_v"],
  ["flow:velNeighborMax", flowMod.wgslVelNeighborMaxSource, "vs_full", "fs_vel_neighbor_max"],
  ["flow:interp", flowMod.wgslOpticalFlowInterpSource, "vs_full", "fs_flow_interp"],
];

let translatedCount = 0;
for (const [label, wgsl, vs, fs] of builtinShaders) {
  verifyWgslPair(label, wgsl, vs, fs);
  translatedCount += 1;
}
for (const [key, val] of Object.entries(shadersMod)) {
  if (/^wgsl[A-Z][A-Za-z0-9]+Source$/u.test(key) && typeof val === "string") {
    if (key === "wgslVideoNormExternalSource" || key === "wgslBlitExternalSource" || key === "wgslPackBufferComputeSource") continue;
    assert(builtinShaders.some(([, src]) => src === val), `Unverified builtin-shaders.ts export: ${key}`);
  }
}
for (const [label, wgsl, vs, fs] of opticalFlowShaders) {
  verifyWgslPair(label, wgsl, vs, fs);
  translatedCount += 1;
}
for (const [key, val] of Object.entries(flowMod)) {
  if (/^wgsl[A-Z][A-Za-z0-9]+Source$/u.test(key) && typeof val === "string") {
    assert(opticalFlowShaders.some(([, src]) => src === val), `Unverified optical-flow-shaders.ts export: ${key}`);
  }
}

function wrapCustomFragmentWgsl(body, inputNames, samplerNames = [], hasParams = true) {
  const texDecls = inputNames.map((n, i) => `@group(0) @binding(${2 + i}) var ${n}: texture_2d<f32>;`).join("\n");
  const samplerDecls = samplerNames.map((n, i) => {
    const bIdx = 2 + inputNames.length + i;
    return `@group(0) @binding(${bIdx}) var samp_${n}: sampler;\nfn sample_${n}(uv: vec2<f32>, lod: f32) -> vec4<f32> { return textureSampleLevel(${n}, samp_${n}, uv, lod); }`;
  }).join("\n");
  const paramsDecl = hasParams ? "\n@group(1) @binding(0) var<uniform> u: Params;\n" : "\n";
  return shadersMod.wgslCustomShaderHeader
    + commonMod.wgslCommonPreludeForSource(body)
    + texDecls
    + (samplerDecls ? "\n" + samplerDecls : "")
    + paramsDecl
    + body;
}

const customShaderDirs = [
  join(repoRoot, "packages/motion-fine/src"),
  join(repoRoot, "packages/color-fine/src"),
];
let packageShaderCount = 0;
for (const dir of customShaderDirs) {
  for (const file of await listTsFiles(dir)) {
    const src = await readFile(file, "utf8");
    const stringConsts = new Map();
    for (const cm of src.matchAll(/\bconst\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*`([^`]*)`/gu)) {
      stringConsts.set(cm[1], cm[2]);
    }
    const templateRx = /`([^`]*@fragment\s+fn\s+main[^`]*)`/gu;
    let m;
    let idx = 0;
    while ((m = templateRx.exec(src)) !== null) {
      idx += 1;
      const frag = m[1].replace(/\$\{([^}]+)\}/gu, (_, expr) => stringConsts.get(expr.trim()) ?? "0.5");
      const inputs = new Set();
      const samplers = new Set();
      for (const sm of frag.matchAll(/\b(?:textureSample(?:Level|Bias|Grad)?|textureLoad|textureDimensions)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\b/gu)) {
        inputs.add(sm[1]);
      }
      for (const sm of frag.matchAll(/\bsample_([A-Za-z_][A-Za-z0-9_]*)\s*\(/gu)) {
        inputs.add(sm[1]);
        samplers.add(sm[1]);
      }
      const hasParams = /\bstruct\s+Params\b/u.test(frag);
      const full = wrapCustomFragmentWgsl(frag, [...inputs].sort(), [...samplers].sort(), hasParams);
      verifyWgslPair(`${relative(repoRoot, file)}#${idx}`, full, "vs_full", "main");
      translatedCount += 1;
      packageShaderCount += 1;
    }
  }
}
assert(packageShaderCount >= 10, `Expected >= 10 WGSL fragment shaders in motion-fine/color-fine, found ${packageShaderCount}`);

const syntheticCustom = wrapCustomFragmentWgsl(`
struct Params {
  fVal: f32,
  iVal: i32,
  uVal: u32,
  v2: vec2<f32>,
  v3: vec3<f32>,
  v4: vec4<f32>,
  m3: mat3x3<f32>,
  m4: mat4x4<f32>,
};
@fragment
fn main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let c0 = sample_signal(uv + u.v2 * 0.001, 0.0);
  let c1 = textureSampleLevel(aux, samp, uv, 0.0);
  let rgb = (u.m3 * c0.rgb) * (u.v3 + vec3<f32>(f32(u.iVal) * 0.01 + f32(u.uVal) * 0.01));
  let h = (u.m4 * vec4<f32>(rgb, c1.a)) * u.fVal + u.v4 * 0.01;
  return vec4<f32>(h.rgb, clamp(h.a, 0.0, 1.0));
}
`, ["aux", "signal"], ["signal"], true);
verifyWgslPair("synthetic:all-params-and-custom-sampler", syntheticCustom, "vs_full", "main");
translatedCount += 1;

console.log(`  PASS WGSL -> GLSL ES 300 translation (${translatedCount} shaders translated cleanly via naga-wasm)`);

// ---------------------------------------------------------------------------
// 4. Multi-Adapter Backend Policy, Runtime-Config, WARP Classifier & Budget Tests
// ---------------------------------------------------------------------------
console.log("[4/4] Running multi-adapter backend-policy, WARP classifier & VRAM budget matrix...");

const policyMod = await import(pathToFileURL(join(picPkgRoot, "dist/index.js")).href);
const hardwareMod = await import(pathToFileURL(join(renderLocalRoot, "dist/hardware.js")).href);
const {
  MIN_FIXED_INTEL_WIN_DRIVER,
  classifyGpuProfile,
  compareDriverVersions,
  computeGpuCacheBudgetBytes,
  decideCompositorBackend,
  needsUndoBt709Apple,
  parsePictureRuntimeConfig,
  preselectBackendBeforeWebGpu,
} = policyMod;
const { isSoftwareOnlyHostGpu } = hardwareMod;

assert(MIN_FIXED_INTEL_WIN_DRIVER === "32.0.101.9261", "Unexpected MIN_FIXED_INTEL_WIN_DRIVER");
assert(compareDriverVersions("32.0.101.6554", "32.0.101.9261") < 0, "6554 must be < 9261");
assert(compareDriverVersions("32.0.101.9260", "32.0.101.9261") < 0, "9260 must be < 9261");
assert(compareDriverVersions("32.0.101.9261", "32.0.101.9261") === 0, "9261 must equal 9261");
assert(compareDriverVersions("32.0.101.9300", "32.0.101.9261") > 0, "9300 must be > 9261");
assert(compareDriverVersions("31.0.101.2130", "32.0.101.9261") < 0, "31.x must be < 32.x");
assert(compareDriverVersions("33.0.1.0", "32.0.101.9261") > 0, "33.x must be > 32.x");
assert(compareDriverVersions("", "32.0.101.9261") === null, "empty driver version must return null");
assert(compareDriverVersions("invalid", "32.0.101.9261") === null, "invalid driver version must return null");

const preCases = [
  { label: "explicit-webgpu", input: { preferredBackend: "webgpu", platform: "win32", hasNavigatorGpu: true }, expectBackend: "webgpu" },
  { label: "explicit-webgl2", input: { preferredBackend: "webgl2", platform: "darwin", hasNavigatorGpu: true }, expectBackend: "webgl2" },
  {
    label: "win32-single-intel-legacy-driver",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: {
        adapters: [{ vendor: "Intel Corporation", renderer: "Intel(R) Arc(TM) 130T GPU", driverVersion: "32.0.101.6554" }],
      },
      hasNavigatorGpu: true,
    },
    expectBackend: "webgl2",
  },
  {
    label: "win32-single-intel-fixed-driver-allows-webgpu",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: {
        adapters: [{ vendor: "Intel", renderer: "Intel Arc 130T", driverVersion: "32.0.101.9261" }],
      },
      hasNavigatorGpu: true,
    },
    expectBackend: null,
  },
  {
    label: "win32-single-intel-unknown-driver",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: {
        adapters: [{ vendor: "Intel", renderer: "Intel UHD" }],
      },
      hasNavigatorGpu: true,
    },
    expectBackend: "webgl2",
  },
  {
    label: "win32-dual-gpu-laptop-nvidia-browser-stays-webgpu",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: {
        adapters: [
          { vendor: "Intel Corporation", renderer: "Intel(R) UHD Graphics 770", driverVersion: "31.0.101.2130" },
          { vendor: "NVIDIA", renderer: "NVIDIA GeForce RTX 4070 Laptop GPU", driverVersion: "32.0.15.6614" },
        ],
      },
      webglVendor: "Google Inc. (NVIDIA)",
      webglRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Laptop GPU Direct3D11)",
      hasNavigatorGpu: true,
    },
    expectBackend: null,
  },
  {
    label: "win32-dual-gpu-laptop-intel-bound-browser-routes-webgl2",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: {
        adapters: [
          { vendor: "Intel Corporation", renderer: "Intel(R) UHD Graphics 770", driverVersion: "31.0.101.2130" },
          { vendor: "NVIDIA", renderer: "NVIDIA GeForce RTX 4070 Laptop GPU", driverVersion: "32.0.15.6614" },
        ],
      },
      webglVendor: "Google Inc. (Intel)",
      webglRenderer: "ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11)",
      hasNavigatorGpu: true,
    },
    expectBackend: "webgl2",
  },
  {
    label: "win32-intel-browser-no-host-info",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      webglVendor: "Google Inc. (Intel)",
      webglRenderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0)",
      hasNavigatorGpu: true,
    },
    expectBackend: "webgl2",
  },
  {
    label: "win32-nvidia-allows-webgpu",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      webglVendor: "Google Inc. (NVIDIA)",
      webglRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11)",
      hasNavigatorGpu: true,
    },
    expectBackend: null,
  },
  {
    label: "darwin-intel-allows-webgpu",
    input: {
      preferredBackend: "auto",
      platform: "darwin",
      webglVendor: "Intel Inc.",
      webglRenderer: "Intel Iris Plus Graphics",
      hasNavigatorGpu: true,
    },
    expectBackend: null,
  },
  {
    label: "no-navigator-gpu-forces-webgl2",
    input: { preferredBackend: "auto", platform: "darwin", hasNavigatorGpu: false },
    expectBackend: "webgl2",
  },
];

for (const tc of preCases) {
  const got = preselectBackendBeforeWebGpu(tc.input);
  assert((got?.backend ?? null) === tc.expectBackend,
    `preselectBackendBeforeWebGpu[${tc.label}]: expected ${tc.expectBackend}, got ${JSON.stringify(got)}`);
}

const fullCases = [
  {
    label: "macos-apple-silicon-webgpu",
    input: {
      preferredBackend: "auto",
      platform: "darwin",
      hasNavigatorGpu: true,
      webGpuProbe: { vendor: "apple", architecture: "metal-3", isFallbackAdapter: false },
    },
    expectBackend: "webgpu",
  },
  {
    label: "null-webgpu-adapter-falls-back-webgl2",
    input: { preferredBackend: "auto", platform: "darwin", hasNavigatorGpu: true, webGpuProbe: null },
    expectBackend: "webgl2",
  },
  {
    label: "win32-intel-adapter-without-fixed-driver-routes-webgl2",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hasNavigatorGpu: true,
      webGpuProbe: { vendor: "intel", description: "Intel(R) UHD Graphics 770", isFallbackAdapter: false },
    },
    expectBackend: "webgl2",
  },
  {
    label: "win32-intel-adapter-with-fixed-driver-stays-webgpu",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: {
        adapters: [{ vendor: "Intel", renderer: "Intel Arc", driverVersion: "32.0.101.9261" }],
      },
      hasNavigatorGpu: true,
      webGpuProbe: { vendor: "intel", description: "Intel Arc", isFallbackAdapter: false },
    },
    expectBackend: "webgpu",
  },
  {
    label: "webgpu-software-fallback-with-webgl2-hw-routes-webgl2",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hasNavigatorGpu: true,
      webglRenderer: "ANGLE (NVIDIA, GeForce GTX 1060 Direct3D11)",
      webGpuProbe: { vendor: "google", description: "SwiftShader", isFallbackAdapter: true },
    },
    expectBackend: "webgl2",
  },
  {
    label: "webgpu-software-fallback-with-webgl2-sw-stays-webgpu",
    input: {
      preferredBackend: "auto",
      platform: "linux",
      hasNavigatorGpu: true,
      webglRenderer: "Google SwiftShader",
      webGpuProbe: { vendor: "google", description: "SwiftShader", isFallbackAdapter: true },
    },
    expectBackend: "webgpu",
  },
];

for (const tc of fullCases) {
  const got = decideCompositorBackend(tc.input);
  assert(got.backend === tc.expectBackend,
    `decideCompositorBackend[${tc.label}]: expected ${tc.expectBackend}, got ${JSON.stringify(got)}`);
}

// Runtime-config wire parser (current multi-adapter schema only)
const parsedValid = parsePictureRuntimeConfig({
  preferredBackend: "webgl2",
  hostGpuDriverInfo: {
    adapters: [{ vendor: "Intel", renderer: "Intel UHD", driverVersion: "31.0.101.2130" }],
  },
});
assert(parsedValid.preferredBackend === "webgl2" && parsedValid.hostGpuDriverInfo?.adapters.length === 1,
  `Unexpected parsed runtime-config: ${JSON.stringify(parsedValid)}`);
const parsedInvalidLegacy = parsePictureRuntimeConfig({
  preferredBackend: "unknown",
  hostGpuDriverInfo: { vendor: "Intel", renderer: "Intel UHD", driverVersion: "31.0.101.2130" },
});
assert(parsedInvalidLegacy.preferredBackend === undefined && parsedInvalidLegacy.hostGpuDriverInfo === undefined,
  `Invalid runtime-config payload must be rejected by structural rules: ${JSON.stringify(parsedInvalidLegacy)}`);

// Apple VideoToolbox BT.709 transfer quirk (WebGPU macOS NV12 only)
const nv12Bt709 = { format: "NV12", colorSpace: { transfer: "bt709", matrix: "bt709" } };
assert(needsUndoBt709Apple(nv12Bt709, "webgpu", "darwin") === true, "macOS WebGPU NV12 bt709 must undo BT709_APPLE");
assert(needsUndoBt709Apple(nv12Bt709, "webgl2", "darwin") === false, "macOS WebGL 2 must not undo BT709_APPLE");
assert(needsUndoBt709Apple(nv12Bt709, "webgpu", "win32") === false, "Windows WebGPU must not undo BT709_APPLE");

// Windows software-only VM classifier for WARP launch flags
assert(isSoftwareOnlyHostGpu({ adapters: [{ vendor: "Microsoft", renderer: "Microsoft Hyper-V Video" }] }) === true,
  "Hyper-V only adapter must classify as software-only host");
assert(isSoftwareOnlyHostGpu({ adapters: [{ vendor: "Microsoft", renderer: "Microsoft Basic Display Adapter" }] }) === true,
  "Microsoft Basic Display Adapter only must classify as software-only host");
assert(isSoftwareOnlyHostGpu({
  adapters: [
    { vendor: "Microsoft", renderer: "Microsoft Hyper-V Video" },
    { vendor: "NVIDIA", renderer: "NVIDIA GeForce RTX 4070" },
  ],
}) === false, "Host with hardware GPU alongside virtual adapter must not classify as software-only");
assert(isSoftwareOnlyHostGpu({ adapters: [{ vendor: "Intel", renderer: "Intel(R) UHD Graphics 770" }] }) === false,
  "Intel UHD hardware GPU must not classify as software-only");
assert(isSoftwareOnlyHostGpu(null) === false && isSoftwareOnlyHostGpu({ adapters: [] }) === false,
  "Null/empty host adapter inventory must not classify as software-only");

// R4.8 constrained VRAM budgets (192 / 256 / 320 MiB vs 256 / 384 / 512 MiB) & GPU profile classifier
const uhdProfile = classifyGpuProfile({ platform: "win32", vendor: "Intel", renderer: "Intel(R) UHD Graphics 630" });
assert(uhdProfile.constrainedGpu === true && uhdProfile.hardwareAccelerated === true && uhdProfile.requiresCpuReadbackPresentation === false,
  `Unexpected UHD profile: ${JSON.stringify(uhdProfile)}`);
const linuxSwProfile = classifyGpuProfile({ platform: "linux", vendor: "Google", renderer: "SwiftShader" });
assert(linuxSwProfile.isFallbackAdapter === true && linuxSwProfile.constrainedGpu === true && linuxSwProfile.requiresCpuReadbackPresentation === true,
  `Unexpected Linux SwiftShader profile: ${JSON.stringify(linuxSwProfile)}`);
const macProfile = classifyGpuProfile({ platform: "darwin", vendor: "Apple", renderer: "Apple M3" });
assert(macProfile.constrainedGpu === false && macProfile.hardwareAccelerated === true && macProfile.requiresCpuReadbackPresentation === false,
  `Unexpected macOS profile: ${JSON.stringify(macProfile)}`);

const MiB = 1024 * 1024;
assert(computeGpuCacheBudgetBytes({ width: 1920, height: 1080, linear: false, constrainedGpu: true }) === 192 * MiB, "Constrained 1080p budget must be 192 MiB");
assert(computeGpuCacheBudgetBytes({ width: 3840, height: 2160, linear: false, constrainedGpu: true }) === 256 * MiB, "Constrained 4K budget must be 256 MiB");
assert(computeGpuCacheBudgetBytes({ width: 3840, height: 2160, linear: true, constrainedGpu: true }) === 320 * MiB, "Constrained 4K linear budget must be 320 MiB");
assert(computeGpuCacheBudgetBytes({ width: 1920, height: 1080, linear: false, constrainedGpu: false }) === 256 * MiB, "Normal 1080p budget must be 256 MiB");
assert(computeGpuCacheBudgetBytes({ width: 3840, height: 2160, linear: false, constrainedGpu: false }) === 384 * MiB, "Normal 4K budget must be 384 MiB");
assert(computeGpuCacheBudgetBytes({ width: 3840, height: 2160, linear: true, constrainedGpu: false }) === 512 * MiB, "Normal 4K linear budget must be 512 MiB");

console.log(`  PASS policy, runtime-config, WARP & VRAM budget matrix (${preCases.length} pre-WebGPU + ${fullCases.length} full decision + 8 driver + 19 schema/quirk/WARP/budget assertions)`);
console.log("\nALL WEBGL 2 CONTRACT & SINGLE-OWNER ISOLATION CHECKS PASSED!");
