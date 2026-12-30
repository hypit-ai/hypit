#!/usr/bin/env node
/**
 * Bundles `scripts/dist/hypit-models-validators.mjs`: the checks for the `models/v1` channel as one
 * Node ESM file without dependencies, used here by `sync-models.mjs` and by `hypit-content` for its
 * `models/` directory.
 */
import { build as esbuild } from "esbuild";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outFile = join(here, "dist", "hypit-models-validators.mjs");

await mkdir(dirname(outFile), { recursive: true });
await esbuild({
  entryPoints: [join(here, "models-validators.mjs")],
  bundle: true,
  conditions: ["hypit-source"],
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: outFile,
});

// Load the bundle the way its users do and check the snapshot that ships with Hypit.
const { validateModelsSnapshot } = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
const snapshot = validateModelsSnapshot(JSON.parse(await readFile(resolve(here, "../models/snapshot.json"), "utf8")));
const { size } = await stat(outFile);
console.log(`Built ${outFile} (${(size / 1024).toFixed(1)} KB), checked ${snapshot.models.length} bundled models.`);
