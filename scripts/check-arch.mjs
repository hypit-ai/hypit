#!/usr/bin/env node
/**
 * Static architectural boundary verification for live Hypit invariants.
 *
 * Uses TypeScript's AST parser to enforce package, four-layer compositor isolation,
 * single-owner backend policy/probe boundaries, single-source portable shaders,
 * allocator discipline, runtime dependency-cycle, process-environment, port-isolation,
 * and verification-matrix invariants across the repository.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** @type {{ rule: string; file: string; detail: string }[]} */
const violations = [];

function fail(rule, file, detail) {
  violations.push({
    rule,
    file: file ? relative(ROOT, file).replace(/\\/g, "/") : "<repo>",
    detail,
  });
}

function walkFiles(dir, exts) {
  /** @type {string[]} */
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (entry.isFile() && exts.has(extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function relPosix(file) {
  return relative(ROOT, file).replace(/\\/g, "/");
}

/** @type {Map<string, ts.SourceFile>} */
const astCache = new Map();

function parseTs(file) {
  let sf = astCache.get(file);
  if (!sf) {
    const source = readFileSync(file, "utf8");
    const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kind);
    astCache.set(file, sf);
  }
  return sf;
}

function unwrapExpr(expr) {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function walkAst(sf, fn) {
  function visit(node) {
    fn(node);
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

function collectStringTexts(sf) {
  /** @type {string[]} */
  const texts = [];
  walkAst(sf, node => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      texts.push(node.text);
    }
  });
  return texts;
}

function extractModuleSpecifiers(sf, { runtimeOnly = false } = {}) {
  /** @type {string[]} */
  const specs = [];

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (runtimeOnly) {
        const clause = node.importClause;
        if (clause?.isTypeOnly) return;
        if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          const hasValueBinding = clause.namedBindings.elements.some(el => !el.isTypeOnly);
          if (!hasValueBinding) return;
        }
      }
      specs.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (runtimeOnly) {
        if (node.isTypeOnly) return;
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          const hasValueBinding = node.exportClause.elements.some(el => !el.isTypeOnly);
          if (!hasValueBinding) return;
        }
      }
      specs.push(node.moduleSpecifier.text);
      return;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return specs;
}

function findIdentifierInSet(sf, forbidden) {
  let found = null;
  function visit(node) {
    if (found) return;
    if (ts.isIdentifier(node) && forbidden.has(node.text)) {
      found = node.text;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

const TS_EXTS = new Set([".ts", ".tsx", ".mts"]);

// ---------------------------------------------------------------------------
// 1. core-no-component-pkg: core packages never reference external component packages
// ---------------------------------------------------------------------------
{
  const corePackages = ["temporal", "media", "project", "picture-program", "render-local", "nle"];
  const componentPkgRe = /@hypit\/ranking-board\b/;
  for (const pkg of corePackages) {
    for (const file of walkFiles(join(ROOT, "packages", pkg, "src"), TS_EXTS)) {
      const sf = parseTs(file);
      for (const text of collectStringTexts(sf)) {
        const m = text.match(componentPkgRe);
        if (m) {
          fail("core-no-component-pkg", file, `Core package references ${m[0]}`);
          break;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. media-no-wgsl: @hypit/media stays shader-agnostic
// ---------------------------------------------------------------------------
{
  const wgslStageRe = /@(?:fragment|compute|vertex)\b/;
  for (const file of walkFiles(join(ROOT, "packages/media/src"), TS_EXTS)) {
    const sf = parseTs(file);
    for (const text of collectStringTexts(sf)) {
      const m = text.match(wgslStageRe);
      if (m) {
        fail("media-no-wgsl", file, `WGSL stage attribute ${m[0]} found in @hypit/media`);
        break;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. builtin-components-sdk-only: built-in components import only @hypit/sdk (or sibling files) and never use dynamic Function
// ---------------------------------------------------------------------------
{
  const nleRoot = join(ROOT, "packages/nle");
  const builtinRoot = join(nleRoot, "builtin/components");
  const distribution = JSON.parse(readFileSync(join(nleRoot, "package.json"), "utf8"));
  if (!distribution.files.includes("builtin") || !readdirSync(join(nleRoot, "builtin")).includes("pack.json")) {
    fail("builtin-components-sdk-only", builtinRoot, "Ship the complete builtin Pack with @hypit/nle.");
  }
  const files = walkFiles(builtinRoot, TS_EXTS);
  if (files.length === 0) {
    fail("builtin-components-sdk-only", builtinRoot, "No built-in component TypeScript files found under packages/nle/builtin/components/");
  }
  for (const file of files) {
    const sf = parseTs(file);
    for (const spec of extractModuleSpecifiers(sf)) {
      if (spec !== "@hypit/sdk" && !spec.startsWith("./")) {
        fail("builtin-components-sdk-only", file, `Built-in component may only import "@hypit/sdk" or "./..." siblings, found "${spec}"`);
      }
    }
    let hit = false;
    walkAst(sf, node => {
      if (hit) return;
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function") {
        hit = true;
        fail("builtin-components-sdk-only", file, "Dynamic Function constructor is forbidden in built-in components");
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 4. picture-program-layer-boundaries: 4-layer unidirectional isolation
// ---------------------------------------------------------------------------
{
  const picSrc = join(ROOT, "packages/picture-program/src");
  const concreteGpuTypes = new Set([
    "GPUDevice",
    "GPUAdapter",
    "GPUTexture",
    "GPUCanvasContext",
    "GPURenderPipeline",
    "GPUBindGroup",
    "GPUCommandEncoder",
    "GPUExternalTexture",
    "WebGL2RenderingContext",
    "WebGLTexture",
    "WebGLFramebuffer",
    "WebGLProgram",
  ]);
  const webgl2OnlyTypes = new Set(["WebGL2RenderingContext", "WebGLTexture", "WebGLFramebuffer", "WebGLProgram"]);
  const webgpuOnlyTypes = new Set(["GPUDevice", "GPUAdapter", "GPUTexture", "GPUCanvasContext", "GPUExternalTexture"]);
  const allowedRootBrowserExports = new Set(["./browser/opfs-cache.js", "./browser/webgl2-probe.js"]);

  function hasNavigatorGpuAccess(sf) {
    let found = false;
    walkAst(sf, node => {
      if (found) return;
      if (ts.isPropertyAccessExpression(node) && node.name.text === "gpu") {
        const recv = unwrapExpr(node.expression);
        if (ts.isIdentifier(recv) && recv.text === "navigator") found = true;
      }
    });
    return found;
  }

  for (const file of walkFiles(picSrc, TS_EXTS)) {
    const rel = relPosix(file);
    const sf = parseTs(file);
    const specs = extractModuleSpecifiers(sf);

    // Layer 1: top-level browser-agnostic contracts (src/*.ts)
    const isTopLevel = dirname(file) === picSrc;
    if (isTopLevel) {
      for (const spec of specs) {
        if (rel === "packages/picture-program/src/index.ts" && allowedRootBrowserExports.has(spec)) continue;
        if (spec.startsWith("./browser/") || spec.includes("/browser/")) {
          fail("picture-program-layer-boundaries", file, `Layer 1 imports browser module "${spec}"`);
        }
      }
      continue;
    }

    // Layer 3: thin backend-agnostic hardware-primitive contract
    if (rel === "packages/picture-program/src/browser/compositor/backend-contract.ts") {
      for (const spec of specs) {
        if (spec.includes("webgpu-types") || spec.includes("backends/") || spec.includes("naga-wasm")) {
          fail("picture-program-layer-boundaries", file, `Layer 3 backend-contract imports "${spec}"`);
        }
      }
      const badType = findIdentifierInSet(sf, concreteGpuTypes);
      if (badType) fail("picture-program-layer-boundaries", file, `Layer 3 backend-contract references concrete API type ${badType}`);
      if (hasNavigatorGpuAccess(sf)) fail("picture-program-layer-boundaries", file, "Layer 3 backend-contract accesses navigator.gpu");
      continue;
    }

    // Layer 4: isolated WebGPU & WebGL 2 backend drivers
    if (rel.startsWith("packages/picture-program/src/browser/compositor/backends/webgpu/")) {
      for (const spec of specs) {
        if (spec.includes("backends/webgl2") || spec.includes("naga-wasm")) {
          fail("picture-program-layer-boundaries", file, `WebGPU backend imports "${spec}"`);
        }
      }
      const badType = findIdentifierInSet(sf, webgl2OnlyTypes);
      if (badType) fail("picture-program-layer-boundaries", file, `WebGPU backend references ${badType}`);
      continue;
    }

    if (rel.startsWith("packages/picture-program/src/browser/compositor/backends/webgl2/")) {
      for (const spec of specs) {
        if (spec.includes("backends/webgpu") || spec.includes("webgpu-types") || spec.includes("@luma.gl")) {
          fail("picture-program-layer-boundaries", file, `WebGL 2 backend imports "${spec}"`);
        }
      }
      const badType = findIdentifierInSet(sf, webgpuOnlyTypes);
      if (badType) fail("picture-program-layer-boundaries", file, `WebGL 2 backend references ${badType}`);
      if (hasNavigatorGpuAccess(sf)) fail("picture-program-layer-boundaries", file, "WebGL 2 backend accesses navigator.gpu");
      continue;
    }

    // Composition & probe boundary exemptions
    if (
      rel === "packages/picture-program/src/browser/webgpu-types.ts" ||
      rel === "packages/picture-program/src/browser/webgl2-probe.ts" ||
      rel === "packages/picture-program/src/browser/compositor/backend-factory.ts"
    ) {
      continue;
    }

    // Layer 2: shared backend-agnostic compositor core & browser runtime
    if (rel.startsWith("packages/picture-program/src/browser/")) {
      for (const spec of specs) {
        if (spec.includes("webgpu-types") || spec.includes("backends/") || spec.includes("naga-wasm")) {
          fail("picture-program-layer-boundaries", file, `Layer 2 imports backend-specific module "${spec}"`);
        }
      }
      const badType = findIdentifierInSet(sf, concreteGpuTypes);
      if (badType) fail("picture-program-layer-boundaries", file, `Layer 2 references concrete API type ${badType}`);
      if (hasNavigatorGpuAccess(sf)) fail("picture-program-layer-boundaries", file, "Layer 2 accesses navigator.gpu directly");
    }
  }
}

// ---------------------------------------------------------------------------
// 5. single-gpu-allocator: raw GPU texture/buffer creation stays inside tracked allocators
// ---------------------------------------------------------------------------
{
  const browserSrc = join(ROOT, "packages/picture-program/src/browser");
  const webgpuResources = "packages/picture-program/src/browser/compositor/backends/webgpu/resources.ts";
  const webgl2Resources = "packages/picture-program/src/browser/compositor/backends/webgl2/resources.ts";

  for (const file of walkFiles(browserSrc, TS_EXTS)) {
    const rel = relPosix(file);
    const sf = parseTs(file);
    let reportedDevice = false;
    let reportedGl = false;

    walkAst(sf, node => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const method = node.expression.name.text;
      const recv = unwrapExpr(node.expression.expression);
      if (!ts.isIdentifier(recv)) return;

      if (!reportedDevice && rel !== webgpuResources && recv.text === "device" && (method === "createTexture" || method === "createBuffer")) {
        reportedDevice = true;
        fail("single-gpu-allocator", file, "Raw WebGPU device.createTexture/createBuffer is allowed only in backends/webgpu/resources.ts");
      }
      if (!reportedGl && rel !== webgl2Resources && recv.text === "gl" && (method === "createTexture" || method === "createBuffer")) {
        reportedGl = true;
        fail("single-gpu-allocator", file, "Raw gl.createTexture/createBuffer is allowed only in backends/webgl2/resources.ts");
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 6. picture-program-no-cycles & render-local-no-cycles: acyclic runtime graphs
// ---------------------------------------------------------------------------
function assertNoRuntimeImportCycles(ruleName, rootSrcDir) {
  const files = walkFiles(rootSrcDir, TS_EXTS);
  const fileSet = new Set(files);
  /** @type {Map<string, string[]>} */
  const graph = new Map();

  function resolveRelativeImport(fromFile, spec) {
    if (!spec.startsWith(".")) return null;
    const base = resolve(dirname(fromFile), spec);
    const candidates = [
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.mjs$/, ".mts"),
      base + ".ts",
      join(base, "index.ts"),
    ];
    for (const c of candidates) {
      if (fileSet.has(c)) return c;
    }
    return null;
  }

  for (const file of files) {
    const sf = parseTs(file);
    const deps = [];
    for (const spec of extractModuleSpecifiers(sf, { runtimeOnly: true })) {
      const target = resolveRelativeImport(file, spec);
      if (target) deps.push(target);
    }
    graph.set(file, deps);
  }

  /** @type {Map<string, 0 | 1 | 2>} */
  const state = new Map();
  /** @type {string[]} */
  const stack = [];
  const reportedCycles = new Set();

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const st = state.get(next) ?? 0;
      if (st === 1) {
        const idx = stack.indexOf(next);
        const cycle = [...stack.slice(idx), next].map(relPosix);
        const key = cycle.join(" -> ");
        if (!reportedCycles.has(key)) {
          reportedCycles.add(key);
          fail(ruleName, next, `Runtime import cycle: ${key}`);
        }
      } else if (st === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const file of files) {
    if ((state.get(file) ?? 0) === 0) dfs(file);
  }
}

assertNoRuntimeImportCycles("picture-program-no-cycles", join(ROOT, "packages/picture-program/src"));
assertNoRuntimeImportCycles("render-local-no-cycles", join(ROOT, "packages/render-local/src"));

// ---------------------------------------------------------------------------
// 7. render-local-media-process-env: FFmpeg/media child processes use mediaProcessEnv()
// ---------------------------------------------------------------------------
{
  const spawnFns = new Set(["spawn", "execFile", "spawnSync", "execFileSync"]);
  for (const file of walkFiles(join(ROOT, "packages/render-local/src"), TS_EXTS)) {
    const rel = relPosix(file);
    if (
      rel === "packages/render-local/src/media/process.ts" ||
      rel === "packages/render-local/src/process-tree.ts" ||
      rel.startsWith("packages/render-local/src/chromium/")
    ) {
      continue;
    }
    const sf = parseTs(file);
    let callsSpawn = false;
    let callsMediaProcessEnv = false;
    walkAst(sf, node => {
      if (!ts.isCallExpression(node)) return;
      const callee = unwrapExpr(node.expression);
      if (ts.isIdentifier(callee)) {
        if (spawnFns.has(callee.text)) callsSpawn = true;
        if (callee.text === "mediaProcessEnv") callsMediaProcessEnv = true;
      }
    });
    if (callsSpawn && !callsMediaProcessEnv) {
      fail("render-local-media-process-env", file, "Child process spawn must pass mediaProcessEnv()");
    }
  }
}

// ---------------------------------------------------------------------------
// 8. render-local-port-isolation: pure host CPU ports never pull Chromium/remote workers
// ---------------------------------------------------------------------------
{
  const purePorts = [
    join(ROOT, "packages/render-local/src/ports/media-port.ts"),
    join(ROOT, "packages/render-local/src/ports/audio-port.ts"),
  ];
  for (const file of purePorts) {
    const sf = parseTs(file);
    for (const spec of extractModuleSpecifiers(sf)) {
      if (spec.includes("chromium") || spec.includes("remote-backend") || spec.includes("warm-worker")) {
        fail("render-local-port-isolation", file, `Pure CPU port imports "${spec}"`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 9. single-srgb-authority: sRGB transfer functions live only in @hypit/media
// ---------------------------------------------------------------------------
{
  const srgbFnRe = /^(?:srgbToLinear|linearToSrgb)/;
  for (const rootDir of [join(ROOT, "packages"), join(ROOT, "src")]) {
    for (const file of walkFiles(rootDir, TS_EXTS)) {
      const rel = relPosix(file);
      if (rel.startsWith("packages/media/src/")) continue;
      const sf = parseTs(file);
      walkAst(sf, node => {
        if (ts.isFunctionDeclaration(node) && node.name && srgbFnRe.test(node.name.text)) {
          fail("single-srgb-authority", file, `Duplicate sRGB transfer function "${node.name.text}" outside @hypit/media`);
        }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// 10. application-product-agnostic: @hypit/application stays product-neutral
// ---------------------------------------------------------------------------
{
  const productLeakRe = /^(?:hypit\.(?:nle|canvas)-|@hypit\/(?:nle|canvas)\b)/;
  for (const file of walkFiles(join(ROOT, "packages/application/src"), TS_EXTS)) {
    const sf = parseTs(file);
    for (const text of collectStringTexts(sf)) {
      if (productLeakRe.test(text)) {
        fail("application-product-agnostic", file, `Product-specific reference "${text}" inside @hypit/application`);
        break;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 11. studio-no-window-open: Studio browser UI never calls window.open()
// ---------------------------------------------------------------------------
{
  for (const file of walkFiles(join(ROOT, "packages/studio/src/browser"), TS_EXTS)) {
    const sf = parseTs(file);
    let hit = false;
    walkAst(sf, node => {
      if (hit || !ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const recv = unwrapExpr(node.expression.expression);
      if (ts.isIdentifier(recv) && recv.text === "window" && node.expression.name.text === "open") {
        hit = true;
        fail("studio-no-window-open", file, "Direct window.open() call in Studio browser UI");
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 12. verify-matrix-complete: every DIMENSION_CATALOG entry & check is wired
// ---------------------------------------------------------------------------
{
  const matrixPath = join(ROOT, "scripts/verify-render.mjs");
  const matrixSource = readFileSync(matrixPath, "utf8");
  const dimFileRe = /file:\s*["']([^"']+\.mjs)["']/g;
  const dimFiles = [...matrixSource.matchAll(dimFileRe)].map(m => m[1]);
  if (dimFiles.length === 0) {
    fail("verify-matrix-complete", matrixPath, "No dimension files found in DIMENSION_CATALOG");
  }
  for (const dimFile of dimFiles) {
    const full = join(ROOT, "scripts/verify-render", dimFile);
    let st;
    try {
      st = statSync(full);
    } catch {
      fail("verify-matrix-complete", matrixPath, `Missing dimension module scripts/verify-render/${dimFile}`);
      continue;
    }
    if (!st.isFile()) {
      fail("verify-matrix-complete", matrixPath, `scripts/verify-render/${dimFile} is not a file`);
      continue;
    }
    const mod = await import(pathToFileURL(full).href);
    const dim = mod.DIMENSION;
    if (!dim || typeof dim.id !== "string" || !Array.isArray(dim.checks) || dim.checks.length === 0) {
      fail("verify-matrix-complete", full, "Missing or empty exported DIMENSION { id, checks }");
      continue;
    }
    const source = readFileSync(full, "utf8");
    for (const check of dim.checks) {
      const gatePattern = new RegExp(`shouldRunCheck\\(\\s*["']${dim.id}["']\\s*,\\s*["']${check}["']\\s*\\)`);
      const recordPattern = new RegExp(`recordResult\\(\\s*["']${dim.id}\\.${check}["']`);
      if (!gatePattern.test(source)) {
        fail("verify-matrix-complete", full, `Check "${dim.id}.${check}" is missing shouldRunCheck("${dim.id}", "${check}")`);
      }
      if (!recordPattern.test(source)) {
        fail("verify-matrix-complete", full, `Check "${dim.id}.${check}" is missing recordResult("${dim.id}.${check}", ...)`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 13. single-backend-policy-and-probe-owner: single WebGL 2 probe & requestAdapter authority
// ---------------------------------------------------------------------------
{
  const allowedWebGl2ContextFiles = new Set([
    "packages/picture-program/src/browser/webgl2-probe.ts",
    "packages/picture-program/src/browser/compositor/backends/webgl2/index.ts",
  ]);
  const requestAdapterOwner = "packages/picture-program/src/browser/compositor/backend-factory.ts";
  for (const file of walkFiles(join(ROOT, "packages"), TS_EXTS)) {
    const rel = relPosix(file);
    const sf = parseTs(file);
    let hitWebGl2 = false;
    let hitRequestAdapter = false;
    walkAst(sf, node => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const method = node.expression.name.text;
      if (
        !hitWebGl2
        && method === "getContext"
        && node.arguments.length >= 1
        && ts.isStringLiteral(node.arguments[0])
        && node.arguments[0].text === "webgl2"
        && !allowedWebGl2ContextFiles.has(rel)
      ) {
        hitWebGl2 = true;
        fail("single-backend-policy-and-probe-owner", file, 'Direct getContext("webgl2") is allowed only in webgl2-probe.ts and backends/webgl2/index.ts');
      }
      if (!hitRequestAdapter && method === "requestAdapter" && rel !== requestAdapterOwner) {
        hitRequestAdapter = true;
        fail("single-backend-policy-and-probe-owner", file, "requestAdapter() is allowed only in backend-factory.ts");
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 14. single-source-portable-shaders: optical flow uses single-source @fragment WGSL only
// ---------------------------------------------------------------------------
{
  const flowFile = join(ROOT, "packages/picture-program/src/optical-flow-shaders.ts");
  const sf = parseTs(flowFile);
  for (const text of collectStringTexts(sf)) {
    if (/@compute\b/u.test(text) || /\bvar<workgroup>/u.test(text)) {
      fail("single-source-portable-shaders", flowFile, "optical-flow-shaders.ts must stay single-source @fragment WGSL (no @compute or var<workgroup>)");
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// 15. no-layer2-backend-kind-branch: Layer 2 never branches on gpu.kind / gpuInfo.backend
// ---------------------------------------------------------------------------
{
  const backendKindLiterals = new Set(["webgpu", "webgl2"]);
  const equalityOps = new Set([
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken,
  ]);
  const isBackendSelectorPropAccess = (expr, checkBackendProp) => {
    const u = unwrapExpr(expr);
    if (!ts.isPropertyAccessExpression(u)) return false;
    return u.name.text === "kind" || (checkBackendProp && u.name.text === "backend");
  };
  const isBackendKindLiteral = (expr) => {
    const u = unwrapExpr(expr);
    return ts.isStringLiteral(u) && backendKindLiterals.has(u.text);
  };

  for (const file of walkFiles(join(ROOT, "packages/picture-program/src/browser"), TS_EXTS)) {
    const rel = relPosix(file);
    if (
      rel.startsWith("packages/picture-program/src/browser/compositor/backends/")
      || rel === "packages/picture-program/src/browser/compositor/backend-factory.ts"
      || rel === "packages/picture-program/src/browser/webgl2-probe.ts"
      || rel === "packages/picture-program/src/browser/webgpu-types.ts"
    ) {
      continue;
    }
    const checkBackendProp = true;
    const sf = parseTs(file);
    let hit = false;
    walkAst(sf, node => {
      if (hit) return;
      if (ts.isIdentifier(node) && node.text === "needsUndoBt709Apple") {
        hit = true;
        fail("no-layer2-backend-kind-branch", file, "Layer 2 must not call needsUndoBt709Apple directly; use gpu.needsExternalVideoBt709AppleUndo()");
        return;
      }
      if (
        ts.isPropertyAccessExpression(node)
        && node.name.text === "kind"
        && ts.isIdentifier(unwrapExpr(node.expression))
        && unwrapExpr(node.expression).text === "gpu"
      ) {
        hit = true;
        fail("no-layer2-backend-kind-branch", file, "Layer 2 must not read gpu.kind; use explicit orthogonal capability properties/methods on CompositorBackend");
        return;
      }
      if (ts.isBinaryExpression(node) && equalityOps.has(node.operatorToken.kind)) {
        if (
          (isBackendSelectorPropAccess(node.left, checkBackendProp) && isBackendKindLiteral(node.right))
          || (isBackendSelectorPropAccess(node.right, checkBackendProp) && isBackendKindLiteral(node.left))
        ) {
          hit = true;
          fail("no-layer2-backend-kind-branch", file, "Layer 2 must not branch directly on backend kind/name (\"webgpu\" / \"webgl2\")");
        }
      } else if (ts.isSwitchStatement(node) && isBackendSelectorPropAccess(node.expression, checkBackendProp)) {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause) && isBackendKindLiteral(clause.expression)) {
            hit = true;
            fail("no-layer2-backend-kind-branch", file, "Layer 2 must not switch directly on backend kind/name (\"webgpu\" / \"webgl2\")");
            break;
          }
        }
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 16. layer4-no-host-deps: Layer 4 backends and backend-factory never depend on CompositorHostDeps
// ---------------------------------------------------------------------------
{
  const forbidden = new Set(["CompositorHostDeps"]);
  const targets = [
    ...walkFiles(join(ROOT, "packages/picture-program/src/browser/compositor/backends"), TS_EXTS),
    join(ROOT, "packages/picture-program/src/browser/compositor/backend-factory.ts"),
  ];
  for (const file of targets) {
    const sf = parseTs(file);
    const bad = findIdentifierInSet(sf, forbidden);
    if (bad) {
      fail("layer4-no-host-deps", file, `Layer 4 must not reference ${bad}; pass narrow BackendRuntimeDeps instead`);
    }
  }
}

// ---------------------------------------------------------------------------
// 17. layer2-owns-ledger-and-pool: Layer 4 drivers never instantiate TextureLedger or SurfacePool
// ---------------------------------------------------------------------------
{
  const forbidden = new Set([
    "createSurfacePool",
    "createTextureLedgerController",
    "computeGpuCacheBudgetBytes",
  ]);
  for (const file of walkFiles(join(ROOT, "packages/picture-program/src/browser/compositor/backends"), TS_EXTS)) {
    const sf = parseTs(file);
    const bad = findIdentifierInSet(sf, forbidden);
    if (bad) {
      fail("layer2-owns-ledger-and-pool", file, `Layer 4 backend must not reference ${bad}; Layer 2 backend-factory owns GpuTextureLedger and SurfacePool`);
    }
  }
}

// ---------------------------------------------------------------------------
// 18. webgl2-lazy-literal-import: backend-factory loads WebGL 2 only via literal dynamic import
// ---------------------------------------------------------------------------
{
  const factoryFile = join(ROOT, "packages/picture-program/src/browser/compositor/backend-factory.ts");
  const sf = parseTs(factoryFile);
  let hasLiteralDynamicWebGl2Import = false;
  walkAst(sf, node => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.includes("backends/webgl2")) {
        const clause = node.importClause;
        const isTypeOnly = Boolean(clause?.isTypeOnly)
          || Boolean(clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every(el => el.isTypeOnly));
        if (!isTypeOnly) {
          fail("webgl2-lazy-literal-import", factoryFile, `Static runtime import "${spec}" breaks esbuild WebGL 2 lazy chunk isolation`);
        }
      }
      return;
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg) && arg.text === "./backends/webgl2/index.js") {
        hasLiteralDynamicWebGl2Import = true;
      } else if (arg && (!ts.isStringLiteral(arg) || arg.text.includes("webgl2"))) {
        fail("webgl2-lazy-literal-import", factoryFile, 'Dynamic import for WebGL 2 backend must use the exact literal "./backends/webgl2/index.js" for externalizeWebGl2BackendPlugin');
      }
    }
  });
  if (!hasLiteralDynamicWebGl2Import) {
    fail("webgl2-lazy-literal-import", factoryFile, 'Missing literal dynamic import("./backends/webgl2/index.js") required for esbuild lazy WebGL 2 chunking');
  }
}

if (violations.length > 0) {
  console.error(`\n[check-arch] FAILED with ${violations.length} violation(s):\n`);
  for (const v of violations) {
    console.error(`  - [${v.rule}] ${v.file}: ${v.detail}`);
  }
  console.error("");
  process.exit(1);
}

console.log("[check-arch] PASS (19 live architectural invariants verified)");
