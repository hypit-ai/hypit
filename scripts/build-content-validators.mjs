#!/usr/bin/env node
/**
 * Builds `scripts/dist/hypit-content-validators.mjs` as a self-contained, zero-third-party-dep
 * Node 24 ESM validator bundle for `hypit-content` CI and local verification.
 *
 * Loads and verifies all flat built-in components under `packages/nle/components/` through the
 * real Node ProjectComponentService + NLE component bridge, injects the verified `builtinComponentIds`
 * list statically into the bundle, and immediately imports the emitted bundle to confirm ESM health.
 */
import { build as esbuild } from "esbuild";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const outDir = join(here, "dist");
const outFile = join(outDir, "hypit-content-validators.mjs");

await mkdir(outDir, { recursive: true });

let builtinComponentIds;
let offeringCount = 0;
const tempDir = await mkdtemp(join(tmpdir(), "hypit-validators-builtins-"));
try {
  const { seedBuiltinComponents } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/node/index.js")).href);
  const { createProjectManifest } = await import(pathToFileURL(join(repoRoot, "packages/project/dist/index.js")).href);
  const { openNodeProjectComponentService } = await import(pathToFileURL(join(repoRoot, "packages/project/dist/node/index.js")).href);
  const { createNleStudioComponentBridge } = await import(pathToFileURL(join(repoRoot, "packages/nle/dist/session/components.js")).href);

  const seeded = await seedBuiltinComponents(tempDir);
  const manifest = createProjectManifest({ name: "Hypit Validator" });
  const service = await openNodeProjectComponentService({
    root: tempDir,
    manifest,
    watch: false,
  });
  try {
    const diagnostics = service.diagnostics();
    if (diagnostics.length > 0) {
      throw new Error(
        `Built-in components produced ${diagnostics.length} diagnostic(s): ${diagnostics.map(d => `${d.component} (${d.path}): ${d.message}`).join("; ")}`,
      );
    }
    const bridge = createNleStudioComponentBridge(service.environment);
    offeringCount = bridge.components.length + bridge.processes.length + bridge.transitions.length;
    builtinComponentIds = [...service.environment.components()].sort();
    if (builtinComponentIds.length !== seeded.length) {
      throw new Error(`Seeded ${seeded.length} built-in components, but loaded ${builtinComponentIds.length}.`);
    }
  } finally {
    await service.close();
  }
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
}

const virtualPlugin = {
  name: "hypit-builtin-components",
  setup(build) {
    build.onResolve({ filter: /^virtual:builtin-components$/ }, args => ({
      path: args.path,
      namespace: "hypit-virtual",
    }));
    build.onLoad({ filter: /.*/, namespace: "hypit-virtual" }, () => ({
      contents: `export const builtinComponentIds = Object.freeze(${JSON.stringify(builtinComponentIds, null, 2)});`,
      loader: "js",
    }));
  },
};

await esbuild({
  entryPoints: [join(here, "content-validators.mjs")],
  bundle: true,
  conditions: ["hypit-source"],
  platform: "node",
  format: "esm",
  target: "node24",
  plugins: [virtualPlugin],
  outfile: outFile,
});

const bundled = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
if (!Array.isArray(bundled.builtinComponentIds) || bundled.builtinComponentIds.length !== builtinComponentIds.length) {
  throw new Error("Emitted content-validators bundle missing builtinComponentIds.");
}
const info = await stat(outFile);
console.log(
  `Built ${outFile} (${(info.size / 1024).toFixed(1)} KB) · verified ${bundled.builtinComponentIds.length} built-in components (${offeringCount} offerings).`,
);
