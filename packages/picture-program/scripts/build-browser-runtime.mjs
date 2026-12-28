import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "../..");
const rootRequire = createRequire(resolve(repoRoot, "package.json"));
const pkgRequire = createRequire(resolve(pkgRoot, "package.json"));
const esbuild = rootRequire("esbuild");

const mainEntryPoint = resolve(pkgRoot, "src/browser/entry.ts");
const webgl2EntryPoint = resolve(pkgRoot, "src/browser/compositor/backends/webgl2/index.ts");
const distDir = resolve(pkgRoot, "dist");
const outFile = resolve(distDir, "picture-runtime.js");
const outMap = resolve(distDir, "picture-runtime.js.map");
const outWasm = resolve(distDir, "naga_bg.wasm");

/**
 * Split-bundle plugin: keeps `import("./backends/webgl2/index.js")` strictly typechecked in TS
 * while rewriting it to a lazy external runtime chunk `./picture-webgl2-backend.js` in the
 * main Worker bundle so WebGPU users never download `backends/webgl2/` or `naga-wasm`.
 */
const externalizeWebGl2BackendPlugin = {
  name: "hypit-externalize-webgl2-backend",
  setup(build) {
    build.onResolve({ filter: /backends\/webgl2\/index\.js$/ }, () => ({
      path: "./picture-webgl2-backend.js",
      external: true,
    }));
  },
};

const nagaWasmSrc = pkgRequire.resolve("naga-wasm/naga_bg.wasm");
const nagaWasmHash = createHash("sha256").update(readFileSync(nagaWasmSrc)).digest("hex").slice(0, 12);

const [mainResult, webgl2Result] = await Promise.all([
  esbuild.build({
    entryPoints: [mainEntryPoint],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    treeShaking: true,
    minifySyntax: true,
    metafile: true,
    write: false,
    logLevel: "error",
    plugins: [externalizeWebGl2BackendPlugin],
  }),
  esbuild.build({
    entryPoints: [webgl2EntryPoint],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    treeShaking: true,
    minifySyntax: true,
    metafile: true,
    write: false,
    logLevel: "error",
    define: {
      __HYPIT_NAGA_WASM_HASH__: JSON.stringify(nagaWasmHash),
    },
  }),
]);

const mainBundled = mainResult.outputFiles?.[0]?.text;
if (!mainBundled || mainBundled.length === 0) {
  throw new Error("esbuild produced an empty Worker picture runtime bundle.");
}
const webgl2Bundled = webgl2Result.outputFiles?.[0]?.text;
if (!webgl2Bundled || webgl2Bundled.length === 0) {
  throw new Error("esbuild produced an empty lazy WebGL 2 backend runtime bundle.");
}

// Build-time bundle isolation assertions (enforced via esbuild metafile inputs)
const mainInputs = Object.keys(mainResult.metafile?.inputs ?? {});
const forbiddenInMain = mainInputs.filter(p => /(?:^|\/)backends\/webgl2\/|naga-wasm/.test(p));
if (forbiddenInMain.length > 0) {
  throw new Error(
    `Main picture-worker.js bundle must not include WebGL 2 or naga-wasm modules: ${forbiddenInMain.join(", ")}`,
  );
}

const webgl2Inputs = Object.keys(webgl2Result.metafile?.inputs ?? {});
const forbiddenInWebGl2 = webgl2Inputs.filter(p => /(?:^|\/)backends\/webgpu\/|webgpu-types\.ts$/.test(p));
if (forbiddenInWebGl2.length > 0) {
  throw new Error(
    `Lazy picture-webgl2-backend.js bundle must not include WebGPU modules: ${forbiddenInWebGl2.join(", ")}`,
  );
}

mkdirSync(distDir, { recursive: true });
writeFileSync(
  outFile,
  `export const pictureWorkerRuntime = ${JSON.stringify(mainBundled)};\nexport const pictureWebGl2BackendRuntime = ${JSON.stringify(webgl2Bundled)};\nexport const nagaWasmHash = ${JSON.stringify(nagaWasmHash)};\n`,
  "utf8",
);
copyFileSync(nagaWasmSrc, outWasm);
rmSync(outMap, { force: true });
