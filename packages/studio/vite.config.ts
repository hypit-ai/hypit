import { readdir, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Keep dist/browser/index.html present across rebuilds (emptyOutDir: false)
 * and prune unreferenced files in dist/browser/assets/ only after the new
 * bundle has been written.
 */
function pruneStaleAssets(): Plugin {
  return {
    name: "hypit-prune-stale-assets",
    async writeBundle(options, bundle) {
      const outDir = options.dir ? resolve(options.dir) : resolve("dist/browser");
      const assetsDir = resolve(outDir, "assets");
      const emitted = new Set(Object.keys(bundle));
      const existing = await readdir(assetsDir).catch(() => [] as string[]);
      await Promise.all(
        existing
          .filter((name) => !emitted.has(`assets/${name}`))
          .map((name) => unlink(resolve(assetsDir, name)).catch(() => undefined)),
      );
    },
  };
}

export default defineConfig({
  root: "src/browser",
  base: "/",
  plugins: [react(), pruneStaleAssets()],
  build: {
    outDir: "../../dist/browser",
    emptyOutDir: false,
    sourcemap: false,
  },
});
