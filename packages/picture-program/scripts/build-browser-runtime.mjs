import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "../..");
const require = createRequire(resolve(repoRoot, "package.json"));
const pkgRequire = createRequire(resolve(pkgRoot, "package.json"));
const esbuild = require("esbuild");

const entryPoint = resolve(pkgRoot, "src/browser/entry.ts");
const webgl2EntryPoint = resolve(pkgRoot, "src/browser/compositor/backends/webgl2/index.ts");
const distDir = resolve(pkgRoot, "dist");
const outFile = resolve(distDir, "picture-runtime.js");
const outMap = resolve(distDir, "picture-runtime.js.map");
const outWasm = resolve(distDir, "naga_bg.wasm");

// 1. Primary Dedicated Web Worker runtime (externalizes lazy WebGL 2 backend so WebGPU path pays 0 bytes).
const workerResult = await esbuild.build({
  entryPoints: [entryPoint],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  external: ["./picture-webgl2-backend.js"],
  treeShaking: true,
  minifySyntax: true,
  write: false,
  logLevel: "error",
});
const workerBundle = workerResult.outputFiles?.[0]?.text;
if (!workerBundle || workerBundle.length === 0) {
  throw new Error("esbuild produced an empty Worker picture runtime bundle.");
}

// 2. Completely isolated lazy WebGL 2 backend chunk (@luma.gl/core/webgl + naga-wasm, zero WebGPU code).
const webgl2Result = await esbuild.build({
  entryPoints: [webgl2EntryPoint],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  treeShaking: true,
  minifySyntax: true,
  write: false,
  logLevel: "error",
});
const webgl2Bundle = webgl2Result.outputFiles?.[0]?.text;
if (!webgl2Bundle || webgl2Bundle.length === 0) {
  throw new Error("esbuild produced an empty WebGL 2 backend bundle.");
}

// 3. Copy upstream naga-wasm WASM binary alongside dist/ for lazy serving.
const nagaWasmSource = pkgRequire.resolve("naga-wasm/naga_bg.wasm");
mkdirSync(distDir, { recursive: true });
copyFileSync(nagaWasmSource, outWasm);

const generatedModule = `export const pictureWorkerRuntime = ${JSON.stringify(workerBundle)};
export const pictureWebGl2BackendRuntime = ${JSON.stringify(webgl2Bundle)};
`;

writeFileSync(outFile, generatedModule, "utf8");
rmSync(outMap, { force: true });
