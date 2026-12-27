#!/usr/bin/env node
/**
 * Deterministic WebGL 2 Backend Contract & Architectural Isolation Gate.
 *
 * Verifies in < 5s (zero browser launch):
 *   1. Strict bidirectional source isolation:
 *      - Shared compositor core & rgb-correction have ZERO WebGPU / WebGL / luma / naga references.
 *      - Native WebGPU backend (`backends/webgpu`) has ZERO WebGL 2 / luma / naga references.
 *      - Isolated WebGL 2 backend (`backends/webgl2`) has ZERO WebGPU / `navigator.gpu` references.
 *      - Studio client probe respects pre-WebGPU policy before touching `navigator.gpu`.
 *   2. Strict built bundle isolation:
 *      - `picture-worker.js` contains ZERO `@luma.gl` or `naga-wasm` runtime code.
 *      - `picture-webgl2-backend.js` contains ZERO `navigator.gpu` / `createWebGpuBackend` / `GPUExternalTexture`.
 *      - `naga_bg.wasm` exists and is a valid WebAssembly binary.
 *   3. 100% WGSL -> GLSL ES 300 shader translation contract via shipped `naga-wasm`:
 *      - All built-in pipelines (`BUILTIN_FULL_PIPELINE_SPECS` + `blit2d` + `poly3d`).
 *      - All `@hypit/motion-fine` WGSL effects and transitions.
 *      - Synthetic custom WGSL shaders covering every `wgsl-params.ts` type, empty params, multi-input, and multi-pass.
 *   4. Exhaustive unit tests for `backend-policy.ts` (`compareDriverVersions`, `preselectBackendBeforeWebGpu`, `decideCompositorBackend`).
 */
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const picPkgRoot = join(repoRoot, "packages/picture-program");
const compositorDir = join(picPkgRoot, "src/browser/compositor");

function assert(condition, message) {
  if (!condition) throw new Error(`CONTRACT VIOLATION: ${message}`);
}

/** Strip line and block comments so architectural checks validate executable code, not doc comments. */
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
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// 1. Static Source Isolation
// ---------------------------------------------------------------------------
console.log("[1/4] Checking strict bidirectional source isolation...");

const sharedCoreFiles = [
  join(compositorDir, "backend-contract.ts"),
  join(compositorDir, "backend-policy.ts"),
  join(compositorDir, "builtin-pipelines.ts"),
  join(compositorDir, "leaves.ts"),
  join(compositorDir, "media-surfaces.ts"),
  join(compositorDir, "passes.ts"),
  join(compositorDir, "render-frame.ts"),
  join(compositorDir, "space3d-bsp.ts"),
  join(compositorDir, "texture-ledger.ts"),
  join(compositorDir, "types.ts"),
  join(picPkgRoot, "src/browser/rgb-correction.ts"),
];

const forbiddenInSharedCore = [
  /webgpu-types/u,
  /@luma\.gl/u,
  /naga-wasm/u,
  /backends\/webgpu/u,
  /backends\/webgl2/u,
  /\bGPUDevice\b/u,
  /\bGPUAdapter\b/u,
  /\bGPUTexture\b/u,
  /\bGPURenderPipeline\b/u,
  /\bGPUBindGroup\b/u,
  /\bGPUCommandEncoder\b/u,
  /\bGPUExternalTexture\b/u,
  /\bWebGL2RenderingContext\b/u,
  /\bWebGLProgram\b/u,
  /\bWebGLTexture\b/u,
  /navigator\.gpu/u,
];

for (const file of sharedCoreFiles) {
  const code = stripComments(await readFile(file, "utf8"));
  const rel = relative(repoRoot, file);
  for (const rx of forbiddenInSharedCore) {
    assert(!rx.test(code), `${rel}: forbidden backend token ${rx} found in backend-agnostic core`);
  }
}

const webgpuFiles = await listTsFiles(join(compositorDir, "backends/webgpu"));
assert(webgpuFiles.length > 0, "Expected at least one file under backends/webgpu/");
const forbiddenInWebGpu = [
  /backends\/webgl2/u,
  /@luma\.gl/u,
  /naga-wasm/u,
  /naga_bg\.wasm/u,
  /\bWebGL2RenderingContext\b/u,
  /\bcreateWebGl2Backend\b/u,
];
for (const file of webgpuFiles) {
  const code = stripComments(await readFile(file, "utf8"));
  const rel = relative(repoRoot, file);
  for (const rx of forbiddenInWebGpu) {
    assert(!rx.test(code), `${rel}: WebGL 2 token ${rx} leaked into native WebGPU backend`);
  }
}

const webgl2Files = await listTsFiles(join(compositorDir, "backends/webgl2"));
assert(webgl2Files.length > 0, "Expected at least one file under backends/webgl2/");
const forbiddenInWebGl2 = [
  /webgpu-types/u,
  /backends\/webgpu/u,
  /navigator\.gpu/u,
  /\bGPUDevice\b/u,
  /\bGPUAdapter\b/u,
  /\bGPUTexture\b/u,
  /\bGPUExternalTexture\b/u,
  /\bGPURenderPipeline\b/u,
  /\bGPUBindGroup\b/u,
  /\bcreateWebGpuBackend\b/u,
];
for (const file of webgl2Files) {
  const code = stripComments(await readFile(file, "utf8"));
  const rel = relative(repoRoot, file);
  for (const rx of forbiddenInWebGl2) {
    assert(!rx.test(code), `${rel}: WebGPU token ${rx} leaked into isolated WebGL 2 backend`);
  }
}

// Verify Studio browser client profile probe checks preselectBackendBeforeWebGpu before reading navigator.gpu
const studioWorkerHostPath = join(repoRoot, "packages/studio/src/browser/render-worker-host.ts");
const studioWorkerHostCode = stripComments(await readFile(studioWorkerHostPath, "utf8"));
const preselectIdx = studioWorkerHostCode.indexOf("preselectBackendBeforeWebGpu");
const navGpuIdx = studioWorkerHostCode.indexOf("requestAdapter");
assert(preselectIdx !== -1 && navGpuIdx !== -1 && preselectIdx < navGpuIdx,
  "packages/studio/src/browser/render-worker-host.ts must check preselectBackendBeforeWebGpu before calling requestAdapter");

console.log(`  PASS source isolation (${sharedCoreFiles.length} shared core, ${webgpuFiles.length} webgpu, ${webgl2Files.length} webgl2, studio probe)`);

// ---------------------------------------------------------------------------
// 2. Built Runtime Bundle Isolation (via production `resolvePictureRuntimeAsset`)
// ---------------------------------------------------------------------------
console.log("[2/4] Checking built runtime bundle isolation...");

const { resolvePictureRuntimeAsset } = await import(
  pathToFileURL(join(picPkgRoot, "dist/runtime-assets-node.js")).href,
);

const workerAsset = resolvePictureRuntimeAsset("picture-worker.js");
const webgl2Asset = resolvePictureRuntimeAsset("picture-webgl2-backend.js");
const wasmAsset = resolvePictureRuntimeAsset("naga_bg.wasm");

assert(workerAsset !== null && workerAsset.contentType.includes("javascript"), "Missing picture-worker.js runtime asset");
assert(webgl2Asset !== null && webgl2Asset.contentType.includes("javascript"), "Missing picture-webgl2-backend.js runtime asset");
assert(wasmAsset !== null && wasmAsset.contentType === "application/wasm", "Missing naga_bg.wasm runtime asset");
assert(resolvePictureRuntimeAsset("nonexistent.js") === null, "Expected null for unknown runtime asset");

const workerBundle = workerAsset.body.toString("utf8");
const webgl2Bundle = webgl2Asset.body.toString("utf8");
const wasmBytes = wasmAsset.body;

assert(wasmBytes.byteLength > 100_000
  && wasmBytes[0] === 0x00 && wasmBytes[1] === 0x61 && wasmBytes[2] === 0x73 && wasmBytes[3] === 0x6d,
`Invalid naga_bg.wasm binary (${wasmBytes.byteLength} bytes)`);

// WebGPU worker bundle must NEVER bundle @luma.gl, naga-wasm, or the WebGL 2 backend implementation
const forbiddenInWorkerBundle = [
  /webgl2Adapter/u,
  /WEBGLRenderPipeline/u,
  /function\s+createWebGl2Backend/u,
  /translateWgslToGlsl300/u,
  /EXT_color_buffer_float/u,
  /naga_wasm/u,
  /__wbg_translate/u,
];
for (const rx of forbiddenInWorkerBundle) {
  assert(!rx.test(workerBundle), `picture-worker.js leaked WebGL 2 / naga code matching ${rx}`);
}
assert(workerBundle.includes("./picture-webgl2-backend.js"),
  "picture-worker.js must reference lazy external chunk ./picture-webgl2-backend.js");

// WebGL 2 lazy chunk must NEVER contain WebGPU runtime code
const forbiddenInWebGl2Bundle = [
  /navigator\.gpu/u,
  /createWebGpuBackend/u,
  /GPUExternalTexture/u,
  /requestAdapter/u,
  /importExternalTexture/u,
];
for (const rx of forbiddenInWebGl2Bundle) {
  assert(!rx.test(webgl2Bundle), `picture-webgl2-backend.js leaked WebGPU code matching ${rx}`);
}

const workerKb = (workerAsset.body.byteLength / 1024).toFixed(1);
const webgl2Kb = (webgl2Asset.body.byteLength / 1024).toFixed(1);
const wasmKb = (wasmBytes.byteLength / 1024).toFixed(1);
console.log(`  PASS bundle isolation (picture-worker.js=${workerKb}KB [0 luma/naga], picture-webgl2-backend.js=${webgl2Kb}KB [0 WebGPU], naga_bg.wasm=${wasmKb}KB)`);

// ---------------------------------------------------------------------------
// 3. 100% WGSL -> GLSL ES 300 Translation Contract (naga-wasm)
// ---------------------------------------------------------------------------
console.log("[3/4] Translating all built-in, @hypit/motion-fine, and synthetic custom WGSL shaders...");

const webgpuShaders = await import(pathToFileURL(join(picPkgRoot, "dist/webgpu-shaders.js")).href);
const { wgslCustomShaderHeader } = webgpuShaders;
const { parseWgslParamsLayout } = await import(pathToFileURL(join(picPkgRoot, "dist/wgsl-params.js")).href);

const picRequire = createRequire(join(picPkgRoot, "package.json"));
const nagaEntryPath = picRequire.resolve("naga-wasm");
const { init: initNaga, translate: translateNaga } = await import(pathToFileURL(nagaEntryPath).href);
await initNaga({ module_or_path: wasmBytes });

let translatedCount = 0;

function verifyShaderTranslation(label, wgsl, vsEntry, fsEntry) {
  const vsOut = translateNaga({
    from: "wgsl",
    to: "glsl",
    source: wgsl,
    writeOptions: {
      version: "300 es",
      stage: "vertex",
      entryPoint: vsEntry,
      flags: { adjustCoordinateSpace: true },
    },
  });
  const fsOut = translateNaga({
    from: "wgsl",
    to: "glsl",
    source: wgsl,
    writeOptions: {
      version: "300 es",
      stage: "fragment",
      entryPoint: fsEntry,
      flags: { adjustCoordinateSpace: true },
    },
  });
  assert(vsOut.code.startsWith("#version 300 es"), `${label}: vertex GLSL missing #version 300 es`);
  assert(fsOut.code.startsWith("#version 300 es"), `${label}: fragment GLSL missing #version 300 es`);
  assert(vsOut.code.includes("gl_Position.yz ="), `${label}: vertex GLSL missing Naga adjustCoordinateSpace transform`);
  translatedCount += 1;
}

// 3a. Parse single-owner `builtin-pipelines.ts` and ensure every built-in WGSL shader translates
const builtinPipelinesSrc = await readFile(join(compositorDir, "builtin-pipelines.ts"), "utf8");
const builtinSpecRx = /name:\s*"([^"]+)"\s*,\s*wgsl:\s*(wgsl[A-Za-z0-9]+Source)\s*,\s*vsEntry:\s*"([^"]+)"\s*,\s*fsEntry:\s*"([^"]+)"/gu;
const registeredWgslNames = new Set();
let builtinCount = 0;
let bm;
while ((bm = builtinSpecRx.exec(builtinPipelinesSrc)) !== null) {
  const [, name, exportName, vsEntry, fsEntry] = bm;
  const wgsl = webgpuShaders[exportName];
  assert(typeof wgsl === "string" && wgsl.length > 0, `Missing webgpu-shaders export ${exportName} for ${name}`);
  registeredWgslNames.add(exportName);
  verifyShaderTranslation(`builtin:${name}`, wgsl, vsEntry, fsEntry);
  builtinCount += 1;
}
assert(builtinCount >= 15, `Expected >=15 built-in pipelines in builtin-pipelines.ts, found ${builtinCount}`);

// Guard against adding a new built-in WGSL shader to webgpu-shaders.ts without registering it in builtin-pipelines.ts
const WEBGPU_ONLY_EXTERNAL_SHADERS = new Set(["wgslVideoNormExternalSource", "wgslBlitExternalSource"]);
for (const key of Object.keys(webgpuShaders)) {
  if (/^wgsl[A-Z][A-Za-z0-9]+Source$/u.test(key)) {
    if (WEBGPU_ONLY_EXTERNAL_SHADERS.has(key)) {
      assert(String(webgpuShaders[key]).includes("texture_external"),
        `${key} is listed as WebGPU-only external shader but does not use texture_external`);
      continue;
    }
    assert(registeredWgslNames.has(key),
      `webgpu-shaders.ts export "${key}" is not registered in builtin-pipelines.ts (single-owner registry violated)`);
  }
}

/** Assemble a custom fragment shader exactly as the compositor runtime does. */
function wrapCustomFragment(fragmentWgsl, inputNames) {
  const paramsLayout = parseWgslParamsLayout(fragmentWgsl);
  const decls = [];
  if (paramsLayout !== null && paramsLayout.fields.length > 0) {
    decls.push("@group(1) @binding(0) var<uniform> u: Params;");
  }
  inputNames.forEach((name, idx) => {
    decls.push(`@group(1) @binding(${idx + 1}) var ${name}: texture_2d<f32>;`);
  });
  return `${wgslCustomShaderHeader}\n${decls.join("\n")}\n${fragmentWgsl}`;
}

// 3b. All WGSL shaders in @hypit/motion-fine
const motionFineSrcDir = join(repoRoot, "packages/motion-fine/src");
const motionFineFiles = await listTsFiles(motionFineSrcDir);
let motionShaderCount = 0;
for (const file of motionFineFiles) {
  const src = await readFile(file, "utf8");
  const templateRx = /`([^`]*@fragment\s+fn\s+main[^`]*)`/gu;
  let m;
  let idx = 0;
  while ((m = templateRx.exec(src)) !== null) {
    idx += 1;
    const frag = m[1];
    const inputs = new Set();
    for (const texMatch of frag.matchAll(/textureSample(?:Level)?\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,/gu)) {
      inputs.add(texMatch[1]);
    }
    const label = `motion-fine:${relative(motionFineSrcDir, file)}#${idx}`;
    verifyShaderTranslation(label, wrapCustomFragment(frag, [...inputs]), "vs_full", "main");
    motionShaderCount += 1;
  }
}
assert(motionShaderCount >= 3, `Expected >=3 WGSL shaders in @hypit/motion-fine, found ${motionShaderCount}`);

// 3c. Synthetic custom shaders exercising ALL wgsl-params types + edge cases
const syntheticShaders = [
  {
    name: "synthetic:all-8-wgsl-param-types",
    inputs: ["u_signal"],
    fragment: `
struct Params {
  p_f32: f32,
  p_i32: i32,
  p_u32: u32,
  p_vec2: vec2<f32>,
  p_vec3: vec3<f32>,
  p_vec4: vec4<f32>,
  p_mat3: mat3x3<f32>,
  p_mat4: mat4x4<f32>,
};
@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let c = textureSampleLevel(u_signal, samp, in.uv + u.p_vec2 * 0.01, 0.0);
  let m3 = u.p_mat3 * (c.rgb + u.p_vec3 * 0.05);
  let m4 = u.p_mat4 * vec4<f32>(m3 * u.p_f32, c.a);
  let mixAmt = clamp(f32(u.p_i32 + i32(u.p_u32)) * 0.01, 0.0, 1.0);
  return mix(c, clamp(m4 * u.p_vec4, vec4<f32>(0.0), vec4<f32>(1.0)), mixAmt);
}`,
  },
  {
    name: "synthetic:no-params-empty",
    inputs: ["u_signal"],
    fragment: `
@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let c = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  let pulse = 0.5 + 0.5 * sin(b.u_time * 6.283185 + in.uv.x * b.u_resolution.x * 0.01);
  return vec4<f32>(c.rgb * (0.8 + 0.2 * pulse), c.a);
}`,
  },
  {
    name: "synthetic:multi-input-transition",
    inputs: ["u_outgoing", "u_incoming"],
    fragment: `
struct Params { u_progress: f32, u_feather: f32 };
@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let a = textureSampleLevel(u_outgoing, samp, in.uv, 0.0);
  let d = textureSampleLevel(u_incoming, samp, in.uv, 0.0);
  let t = smoothstep(u.u_progress - u.u_feather, u.u_progress + u.u_feather, length(in.uv - vec2<f32>(0.5)));
  return mix(d, a, t);
}`,
  },
  {
    name: "synthetic:multipass-secondary-input",
    inputs: ["u_signal", "u_pass0"],
    fragment: `
struct Params { u_mix: f32 };
@fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
  let base = textureSampleLevel(u_signal, samp, in.uv, 0.0);
  let glow = textureSampleLevel(u_pass0, samp, in.uv, 0.0);
  return mix(base, clamp(base + glow * 0.35, vec4<f32>(0.0), vec4<f32>(1.0)), u.u_mix);
}`,
  },
];

for (const synth of syntheticShaders) {
  verifyShaderTranslation(synth.name, wrapCustomFragment(synth.fragment, synth.inputs), "vs_full", "main");
}

console.log(`  PASS WGSL -> GLSL ES 300 (${translatedCount} shaders: ${builtinCount} built-ins, ${motionShaderCount} motion-fine, ${syntheticShaders.length} synthetic)`);

// ---------------------------------------------------------------------------
// 4. Backend Routing Policy Unit Tests
// ---------------------------------------------------------------------------
console.log("[4/4] Running backend-policy.ts deterministic unit tests...");

const {
  MIN_FIXED_INTEL_WIN_DRIVER,
  compareDriverVersions,
  preselectBackendBeforeWebGpu,
  decideCompositorBackend,
} = await import(pathToFileURL(join(picPkgRoot, "dist/index.js")).href);

assert(MIN_FIXED_INTEL_WIN_DRIVER === "32.0.101.9261", `Unexpected MIN_FIXED_INTEL_WIN_DRIVER=${MIN_FIXED_INTEL_WIN_DRIVER}`);

// compareDriverVersions
assert(compareDriverVersions("31.0.101.5590", MIN_FIXED_INTEL_WIN_DRIVER) < 0, "31.0.101.5590 < 32.0.101.9261");
assert(compareDriverVersions("32.0.101.9260", MIN_FIXED_INTEL_WIN_DRIVER) < 0, "32.0.101.9260 < 32.0.101.9261");
assert(compareDriverVersions("32.0.101.9261", MIN_FIXED_INTEL_WIN_DRIVER) === 0, "32.0.101.9261 === 32.0.101.9261");
assert(compareDriverVersions("32.0.101.10000", MIN_FIXED_INTEL_WIN_DRIVER) > 0, "32.0.101.10000 > 32.0.101.9261");
assert(compareDriverVersions("33.0.101.1", MIN_FIXED_INTEL_WIN_DRIVER) > 0, "33.0.101.1 > 32.0.101.9261");
assert(compareDriverVersions("", MIN_FIXED_INTEL_WIN_DRIVER) === null, "empty version -> null");
assert(compareDriverVersions("unknown", MIN_FIXED_INTEL_WIN_DRIVER) === null, "non-numeric version -> null");
assert(compareDriverVersions(undefined, MIN_FIXED_INTEL_WIN_DRIVER) === null, "undefined -> null");

// preselectBackendBeforeWebGpu (MUST decide webgl2 BEFORE touching navigator.gpu!)
const preCases = [
  {
    label: "explicit-webgpu",
    input: { preferredBackend: "webgpu", platform: "win32", hasNavigatorGpu: true },
    expectBackend: "webgpu",
  },
  {
    label: "explicit-webgl2-overrides-macos",
    input: { preferredBackend: "webgl2", platform: "darwin", hasNavigatorGpu: true },
    expectBackend: "webgl2",
  },
  {
    label: "win32-intel-host-legacy-driver",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: { vendor: "Intel", renderer: "Intel(R) UHD Graphics 630", driverVersion: "31.0.101.2130" },
      hasNavigatorGpu: true,
    },
    expectBackend: "webgl2",
  },
  {
    label: "win32-intel-host-just-below-threshold",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: { vendor: "Intel", renderer: "Intel Iris Xe", driverVersion: "32.0.101.9260" },
      hasNavigatorGpu: true,
    },
    expectBackend: "webgl2",
  },
  {
    label: "win32-intel-host-fixed-driver-allows-webgpu",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: { vendor: "Intel", renderer: "Intel Arc", driverVersion: "32.0.101.9261" },
      hasNavigatorGpu: true,
    },
    expectBackend: null,
  },
  {
    label: "win32-intel-host-unknown-driver",
    input: {
      preferredBackend: "auto",
      platform: "win32",
      hostGpuDriverInfo: { vendor: "Intel", renderer: "Intel UHD" },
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
  const gotBackend = got?.backend ?? null;
  assert(gotBackend === tc.expectBackend,
    `preselectBackendBeforeWebGpu[${tc.label}]: expected ${tc.expectBackend}, got ${JSON.stringify(got)}`);
}

// decideCompositorBackend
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
    input: {
      preferredBackend: "auto",
      platform: "darwin",
      hasNavigatorGpu: true,
      webGpuProbe: null,
    },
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
      hostGpuDriverInfo: { vendor: "Intel", renderer: "Intel Arc", driverVersion: "32.0.101.9261" },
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

console.log(`  PASS policy unit tests (${preCases.length} pre-WebGPU + ${fullCases.length} full decision + 8 driver version assertions)`);
console.log("\nALL WEBGL 2 CONTRACT & ISOLATION CHECKS PASSED!");
