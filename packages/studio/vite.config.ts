import { readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// Keep serving the last build until Vite has written all new assets and index.html.
function pruneStaleAssets(): Plugin {
  const browser = fileURLToPath(new URL("./dist/browser", import.meta.url));
  return {
    name: "hypit-prune-stale-assets",
    async writeBundle(options, bundle) {
      if (!options.dir || resolve(options.dir) !== browser) return;
      const emitted = Object.keys(bundle);
      async function prune(directory: string, prefix: string) {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const name = prefix + entry.name;
          const path = join(directory, entry.name);
          if (entry.isDirectory() && emitted.some(file => file.startsWith(name + "/"))) {
            await prune(path, name + "/");
          } else if (!emitted.includes(name)) {
            await rm(path, { recursive: true, force: true });
          }
        }
      }
      await prune(browser, "");
    },
  };
}

export default defineConfig({
  root: "src/browser",
  base: "/",
  publicDir: false,
  plugins: [react(), pruneStaleAssets()],
  build: {
    outDir: "../../dist/browser",
    emptyOutDir: false,
    sourcemap: false,
  },
});
