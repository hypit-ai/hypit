#!/usr/bin/env node
/**
 * Builds `scripts/dist/hypit-content-validators.mjs` as a self-contained, zero-third-party-dep
 * Node 24 ESM validator bundle for `models/v1` snapshot synchronization and `hypit-content` CI.
 */
import { build as esbuild } from "esbuild";
import { mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "dist");
const outFile = join(outDir, "hypit-content-validators.mjs");

await mkdir(outDir, { recursive: true });

await esbuild({
  entryPoints: [join(here, "models-validators.mjs")],
  bundle: true,
  conditions: ["hypit-source"],
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: outFile,
});

const bundled = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
if (typeof bundled.validateModelsSnapshot !== "function" || typeof bundled.validateCdnPointer !== "function") {
  throw new Error("Emitted models validator bundle is missing expected exports.");
}
const info = await stat(outFile);
console.log(`Built ${outFile} (${(info.size / 1024).toFixed(1)} KB).`);
