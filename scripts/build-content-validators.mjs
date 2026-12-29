#!/usr/bin/env node
/**
 * Builds `scripts/dist/hypit-content-validators.mjs` as a self-contained, zero-third-party-dep
 * Node 24 ESM validator bundle for `hypit-content` CI and local verification.
 *
 * Pre-extracts `bundledPackOfferings` (package -> Offering IDs) and `bundledPackIds` from the
 * live bundled official TypeScript packages so the emitted bundle never drags in delivery/render/esbuild
 * internals, then immediately imports the emitted bundle to verify Node ESM compatibility and
 * `packages/nle/shelf/default.json` parity.
 */
import { build as esbuild } from "esbuild";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const outDir = join(here, "dist");
const outFile = join(outDir, "hypit-content-validators.mjs");
const extractFile = join(outDir, `.extract-bundled-offerings.${process.pid}.mjs`);

await mkdir(outDir, { recursive: true });

let bundledPackOfferings;
let bundledPackIds;
try {
  // 1. Extract the Offering ID table from the live bundled official packages and verify bridge health.
  await esbuild({
    stdin: {
      contents: `
        import { createProjectManifest } from "./packages/project/src/manifest.ts";
        import { parsePackPackageName } from "./packages/project/src/packs.ts";
        import { createProjectPackageEnvironment } from "./packages/project/src/package-environment.ts";
        import { createNleStudioPackageBridge } from "./packages/nle/src/session/packages.ts";
        import { hypitPackage as textFine } from "./packages/text-fine/src/hypit.ts";
        import { hypitPackage as pictureElements } from "./packages/picture-elements/src/hypit.ts";
        import { hypitPackage as colorFine } from "./packages/color-fine/src/hypit.ts";
        import { hypitPackage as motionFine } from "./packages/motion-fine/src/hypit.ts";
        import { hypitPackage as audioFine } from "./packages/audio-fine/src/hypit.ts";

        const validatorManifest = createProjectManifest({ name: "Hypit Validator" });
        const packages = [textFine, pictureElements, colorFine, motionFine, audioFine];

        const packIds = [];
        for (const pkg of packages) {
          const parsed = parsePackPackageName(pkg.package);
          if (!parsed) throw new Error(\`Invalid bundled package name: \${pkg.package}\`);
          if (!packIds.includes(parsed.packId)) packIds.push(parsed.packId);
        }
        const allowedDependencyPackIds = new Set(packIds);

        function extract(pkgModule) {
          const env = createProjectPackageEnvironment(validatorManifest, [pkgModule]);
          createNleStudioPackageBridge(env, { allowedDependencyPackIds });
          return pkgModule.catalog.map(entry => entry.id);
        }

        export const bundledPackIds = packIds;
        export const bundledPackOfferings = Object.fromEntries(
          packages.map(pkg => [pkg.package, extract(pkg)]),
        );
      `,
      resolveDir: repoRoot,
      loader: "ts",
    },
    bundle: true,
    conditions: ["hypit-source"],
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["esbuild", "fflate"],
    outfile: extractFile,
  });

  const extracted = await import(`${pathToFileURL(extractFile).href}?t=${Date.now()}`);
  bundledPackOfferings = extracted.bundledPackOfferings;
  bundledPackIds = extracted.bundledPackIds;
} finally {
  await rm(extractFile, { force: true }).catch(() => undefined);
}

// 2. Bundle pure contract validators with the pre-extracted bundled offerings table injected statically.
const virtualPlugin = {
  name: "hypit-bundled-pack-offerings",
  setup(build) {
    build.onResolve({ filter: /^virtual:bundled-pack-offerings$/ }, args => ({
      path: args.path,
      namespace: "hypit-virtual",
    }));
    build.onLoad({ filter: /.*/, namespace: "hypit-virtual" }, () => ({
      contents: [
        `export const bundledPackIds = Object.freeze(${JSON.stringify(bundledPackIds, null, 2)});`,
        `export const bundledPackOfferings = Object.freeze(${JSON.stringify(bundledPackOfferings, null, 2)});`,
      ].join("\n"),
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

// 3. Self-verify: load the emitted standalone bundle in pure Node ESM and cross-check default.json.
const bundled = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
const defaultShelfRaw = JSON.parse(
  await readFile(join(repoRoot, "packages", "nle", "shelf", "default.json"), "utf8"),
);
const checkedShelf = bundled.validateShelfCrossReferences(defaultShelfRaw, {
  knownPackIds: bundled.bundledPackIds,
  requirePublicBlobPaths: true,
});
if (checkedShelf.updatedAt === undefined) {
  throw new Error("Bundled packages/nle/shelf/default.json requires a canonical ISO-8601 UTC updatedAt timestamp.");
}
const info = await stat(outFile);
console.log(
  `Built ${outFile} (${(info.size / 1024).toFixed(1)} KB) · verified ${bundled.bundledPackIds.length} bundled Packs (${Object.keys(bundled.bundledPackOfferings).length} packages) and ${checkedShelf.cards.length} default Shelf cards.`,
);
