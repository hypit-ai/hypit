import type { Plugin } from "esbuild";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function discoverDefaultHypitModuleBridge(): Record<string, string> {
  const bridge: Record<string, string> = {};
  const here = dirname(fileURLToPath(import.meta.url));
  // Monorepo layout: packages/project/dist/node/module-bridge.js -> packages/
  const monorepoPackages = resolve(here, "../../..");
  const candidates: readonly [string, string][] = [
    ["@hypit/sdk", join(monorepoPackages, "nle/dist/sdk/index.js")],
    ["@hypit/hypit/sdk", join(monorepoPackages, "nle/dist/sdk/index.js")],
    ["@hypit/nle/sdk", join(monorepoPackages, "nle/dist/sdk/index.js")],
  ];
  for (const [specifier, filePath] of candidates) {
    if (existsSync(filePath)) bridge[specifier] = filePath;
  }
  const resolvers = [createRequire(import.meta.url), createRequire(resolve(process.cwd(), "package.json"))];
  const tryResolve = (specifier: string): string | undefined => {
    for (const req of resolvers) {
      try { return req.resolve(specifier); } catch { /* try next resolver */ }
    }
    return undefined;
  };
  if (bridge["@hypit/sdk"] === undefined) {
    const resolved = tryResolve("@hypit/hypit/sdk") ?? tryResolve("@hypit/nle/sdk");
    if (resolved !== undefined) {
      bridge["@hypit/sdk"] = resolved;
      bridge["@hypit/hypit/sdk"] = resolved;
      bridge["@hypit/nle/sdk"] = resolved;
    }
  }
  return bridge;
}

export function createHypitModuleBridgePlugin(bridge: Readonly<Record<string, string>>): Plugin {
  return {
    name: "hypit-sdk-bridge",
    setup(build) {
      build.onResolve({ filter: /^@hypit\// }, args => {
        const target = bridge[args.path];
        if (target === undefined) return undefined;
        return { path: pathToFileURL(target).href, external: true };
      });
    },
  };
}
