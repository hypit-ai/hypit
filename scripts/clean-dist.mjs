// Each build owns just its package's output. TypeScript leaves files from deleted sources behind.
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const repo = dirname(import.meta.dirname);
const cwd = process.cwd();
if (cwd !== repo && dirname(cwd) !== join(repo, "packages")) {
  throw new Error("Run the build from the repository root or a workspace package.");
}

const out = join(cwd, "dist");
const info = lstatSync(out, { throwIfNoEntry: false });
if (info && !info.isDirectory()) throw new Error(`Expected a real build directory at ${out}`);
if (info && cwd === join(repo, "packages", "studio")) {
  // Vite retires the previous page only after writing its replacement.
  for (const entry of readdirSync(out, { withFileTypes: true })) {
    if (entry.name === "browser" && entry.isDirectory()) continue;
    rmSync(join(out, entry.name), { recursive: true, force: true });
  }
} else {
  rmSync(out, { recursive: true, force: true });
}
