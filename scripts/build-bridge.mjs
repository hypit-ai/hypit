#!/usr/bin/env node
/**
 * Builds standalone zero-dependency Host Bridge v1 contract artifacts under `dist/bridge/`:
 *   - `dist/bridge/host-bridge.v1.mjs` (browser/Electron/Node ESM, zero imports)
 *   - `dist/bridge/host-bridge.v1.d.ts` (standalone TypeScript declarations, zero `@hypit/*` imports)
 *   - `dist/bridge/host-bridge.v1.schema.json` (Draft 2020-12 JSON Schema for Go control plane & CI)
 */
import { build as esbuild } from "esbuild";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const outDir = join(repoRoot, "dist", "bridge");
const mjsOut = join(outDir, "host-bridge.v1.mjs");
const dtsOut = join(outDir, "host-bridge.v1.d.ts");
const schemaOut = join(outDir, "host-bridge.v1.schema.json");
const sourceEntry = join(repoRoot, "packages", "application", "src", "bridge", "index.ts");
const builtDts = join(repoRoot, "packages", "application", "dist", "bridge", "index.d.ts");

await mkdir(outDir, { recursive: true });

await esbuild({
  entryPoints: [sourceEntry],
  bundle: true,
  platform: "neutral",
  format: "esm",
  target: "es2023",
  outfile: mjsOut,
});

const dtsExists = await stat(builtDts).then(s => s.isFile(), () => false);
if (!dtsExists) {
  throw new Error(`Expected built declaration file at ${builtDts}. Run \`pnpm -r run build\` first.`);
}
const dtsText = await readFile(builtDts, "utf8");
if (/from\s+["']@hypit\//u.test(dtsText) || /from\s+["']node:/u.test(dtsText)) {
  throw new Error("Host Bridge v1 declaration artifact must be self-contained with zero @hypit/* or node:* imports.");
}
await copyFile(builtDts, dtsOut);

const bundled = await import(`${pathToFileURL(mjsOut).href}?t=${Date.now()}`);
if (bundled.SURFACE_BRIDGE_PROTOCOL !== "hypit.surface.v1") {
  throw new Error(`Unexpected SURFACE_BRIDGE_PROTOCOL: ${String(bundled.SURFACE_BRIDGE_PROTOCOL)}`);
}

const schemaJson = `${JSON.stringify(bundled.hostBridgeJsonSchema, null, 2)}\n`;
await writeFile(schemaOut, schemaJson, "utf8");

const [mjsStat, dtsStat, schemaStat] = await Promise.all([stat(mjsOut), stat(dtsOut), stat(schemaOut)]);
console.log(
  `Built Host Bridge v1 artifacts: ${mjsOut} (${(mjsStat.size / 1024).toFixed(1)} KB), `
  + `${dtsOut} (${(dtsStat.size / 1024).toFixed(1)} KB), `
  + `${schemaOut} (${(schemaStat.size / 1024).toFixed(1)} KB).`,
);
