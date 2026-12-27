#!/usr/bin/env node
/**
 * Builds `scripts/dist/hypit-content-validators.mjs` as a self-contained, zero-third-party-dep
 * Node 24 ESM validator bundle for `hypit-content` CI and local verification.
 *
 * Pre-computes `corePackOfferingRuntimes` from the 5 live `hypit.core` TypeScript packages so the
 * emitted bundle never drags in delivery/render/esbuild internals, then immediately imports the
 * emitted bundle to verify Node ESM compatibility and `packages/nle/shelf/default.json` parity.
 */
import { build as esbuild } from "esbuild";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const outDir = join(here, "dist");
const outFile = join(outDir, "hypit-content-validators.mjs");
const extractFile = join(outDir, `.extract-core-offerings.${process.pid}.mjs`);

await mkdir(outDir, { recursive: true });

let corePackOfferingRuntimes;
try {
  // 1. Compile a tiny ephemeral extractor against live TypeScript sources (with packages external)
  // so `pnpm content:validators` works identically before or after `pnpm build`.
  await esbuild({
    stdin: {
      contents: `
        import { createProjectManifest } from "./packages/project/src/manifest.ts";
        import { createProjectPackageEnvironment } from "./packages/project/src/package-environment.ts";
        import { createNleStudioPackageBridge } from "./packages/nle/src/session/packages.ts";
        import { hypitPackage as textFine } from "./packages/text-fine/src/hypit.ts";
        import { hypitPackage as pictureElements } from "./packages/picture-elements/src/hypit.ts";
        import { hypitPackage as colorFine } from "./packages/color-fine/src/hypit.ts";
        import { hypitPackage as motionFine } from "./packages/motion-fine/src/hypit.ts";
        import { hypitPackage as audioFine } from "./packages/audio-fine/src/hypit.ts";

        const validatorManifest = createProjectManifest({ name: "Hypit Validator" });

        function extract(pkgModule) {
          const env = createProjectPackageEnvironment(validatorManifest, [pkgModule]);
          const bridge = createNleStudioPackageBridge(env);
          const offerings = {};
          for (const entry of bridge.components) {
            offerings[entry.id] = {
              kind: "component",
              runtime: {
                kind: "component",
                timeline: entry.timeline,
                defaultDuration: structuredClone(entry.value.duration),
              },
              declaredAssetSlots: structuredClone(bridge.authoring.declaredAssetSlots("component", entry.value.component)),
            };
          }
          for (const entry of bridge.processes) {
            offerings[entry.id] = {
              kind: "process",
              runtime: {
                kind: "process",
                medium: entry.value.medium,
                scopes: [...entry.value.scopes],
                temporal: entry.value.temporal,
                ...(entry.value.timing === undefined ? {} : { edgeTimed: true }),
                ...(entry.value.duration === undefined ? {} : { defaultDuration: structuredClone(entry.value.duration) }),
              },
              declaredAssetSlots: structuredClone(bridge.authoring.declaredAssetSlots("operator", entry.value.operator)),
            };
          }
          for (const entry of bridge.transitions) {
            offerings[entry.id] = {
              kind: "transition",
              runtime: {
                kind: "transition",
                defaultDuration: structuredClone(entry.value.duration),
              },
              declaredAssetSlots: structuredClone(bridge.authoring.declaredAssetSlots("transition", entry.value.operator)),
            };
          }
          return offerings;
        }

        export const corePackOfferingRuntimes = {
          [textFine.package]: extract(textFine),
          [pictureElements.package]: extract(pictureElements),
          [colorFine.package]: extract(colorFine),
          [motionFine.package]: extract(motionFine),
          [audioFine.package]: extract(audioFine),
        };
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
  corePackOfferingRuntimes = extracted.corePackOfferingRuntimes;
} finally {
  await rm(extractFile, { force: true }).catch(() => undefined);
}

// 2. Bundle pure contract validators with the pre-extracted core offerings table injected statically.
const virtualPlugin = {
  name: "hypit-core-pack-offering-runtimes",
  setup(build) {
    build.onResolve({ filter: /^virtual:core-pack-offering-runtimes$/ }, args => ({
      path: args.path,
      namespace: "hypit-virtual",
    }));
    build.onLoad({ filter: /.*/, namespace: "hypit-virtual" }, () => ({
      contents: `export const corePackOfferingRuntimes = Object.freeze(${JSON.stringify(corePackOfferingRuntimes, null, 2)});`,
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
  knownPackIds: [bundled.corePackId],
  requirePublicBlobPaths: true,
});
const info = await stat(outFile);
console.log(
  `Built ${outFile} (${(info.size / 1024).toFixed(1)} KB) · verified ${Object.keys(bundled.corePackOfferingRuntimes).length} hypit.core packages and ${checkedShelf.cards.length} default Shelf cards.`,
);
