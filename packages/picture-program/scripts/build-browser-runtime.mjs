import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "../..");
const require = createRequire(resolve(repoRoot, "package.json"));
const esbuild = require("esbuild");

const entryPoint = resolve(pkgRoot, "src/browser/entry.ts");
const distDir = resolve(pkgRoot, "dist");
const outFile = resolve(distDir, "picture-runtime.js");
const outMap = resolve(distDir, "picture-runtime.js.map");

const result = await esbuild.build({
  entryPoints: [entryPoint],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  treeShaking: true,
  minifySyntax: true,
  write: false,
  logLevel: "error",
});

const bundled = result.outputFiles?.[0]?.text;
if (!bundled || bundled.length === 0) {
  throw new Error("esbuild produced an empty Worker picture runtime bundle.");
}

mkdirSync(distDir, { recursive: true });
writeFileSync(outFile, `export const pictureWorkerRuntime = ${JSON.stringify(bundled)};\n`, "utf8");
rmSync(outMap, { force: true });
